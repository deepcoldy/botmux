import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  createQodercliAdapter,
  forkQoderSession,
} from '../src/adapters/cli/qodercli.js';
import { qoderProjectSlug, qoderResumeTargetExists } from '../src/services/qoder-sessions.js';
import { QoderAcpSession } from '../src/services/qoder-acp.js';
import { isIsolatedResumeImportTargetUnavailable } from '../src/core/command-handler.js';
import type { DaemonSession } from '../src/core/types.js';
import { assistantInitFields, assistantUserHome, assistantWorkDir, resolveNextForkLaunchFacts } from '../src/core/assistant-mode.js';
import { resolveAtomcodeAdoptEnv } from '../src/core/session-env-resolve.js';
import { t } from '../src/i18n/index.js';
import { collectAdoptCandidates } from '../src/services/adopt-picker.js';
import { ProgramStatusFramingStream, type ProgramStatusEvent } from '../src/utils/program-status-parser.js';
import { resolveNodeExecutable, spawnTsScript } from './helpers/ts-runner.js';

const UUID_1 = '11111111-2222-4333-8444-555555555555';
const UUID_2 = '22222222-3333-4444-8555-666666666666';
const UUID_3 = '33333333-4444-4555-8666-777777777777';
const UUID_4 = '44444444-5555-4666-8777-888888888888';
const UUID_5 = '55555555-6666-4777-8888-999999999999';
const UUID_6 = '66666666-7777-4888-9999-aaaaaaaaaaaa';

let root: string;
let configDir: string;
let workDir: string;
let otherDir: string;
let prevQoderConfigDir: string | undefined;
const activeChildren: ChildProcessWithoutNullStreams[] = [];

function writeQoderJsonl(
  baseConfigDir: string,
  slug: string,
  sessionId: string,
  records: ReadonlyArray<Record<string, unknown> | string>,
  mtimeMs?: number,
): string {
  const dir = join(baseConfigDir, 'projects', slug);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}.jsonl`);
  const body = records
    .map((r) => (typeof r === 'string' ? r : JSON.stringify(r)))
    .join('\n');
  writeFileSync(filePath, body.length > 0 ? `${body}\n` : '');
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    utimesSync(filePath, sec, sec);
  }
  return filePath;
}

const FAKE_FORK_ACP = `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.QODER_TEST_LOG;
const mode = process.env.QODER_TEST_MODE || 'ok';
const failOnceMarker = process.env.QODER_TEST_FAIL_ONCE_MARKER;
const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

log({
  type: 'spawn',
  args: process.argv.slice(2),
  cwd: process.cwd(),
  configDirEnv: process.env.QODER_CONFIG_DIR ?? null,
});

let activeSessionId = 'qoder-default-1';
let forkCounter = 0;

function envelope(sid) {
  return {
    sessionId: sid,
    modes: { currentModeId: 'yolo', availableModes: [{ id: 'default', name: 'Default' }, { id: 'yolo', name: 'YOLO' }] },
    models: { currentModelId: 'qoder-pro', availableModels: [{ modelId: 'qoder-pro', name: 'qoder-pro' }] },
    configOptions: [
      { id: 'model', category: 'model', type: 'select', currentValue: 'qoder-pro', options: [{ value: 'qoder-pro', name: 'qoder-pro' }] },
      { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
    ],
  };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ type: 'rpc', method: msg.method, params: msg.params });

  if (msg.method === 'initialize') {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { fork: {}, resume: {}, close: {}, list: {}, delete: {} },
        },
      },
    });
    return;
  }

  if (msg.method === 'session/fork') {
    if (mode === 'hang') return;
    if (mode === 'fail') {
      send({ id: msg.id, error: { code: -32001, message: 'session not found' } });
      return;
    }
    if (mode === 'same_id') {
      send({ id: msg.id, result: envelope(msg.params.sessionId) });
      return;
    }
    if (mode === 'blank_id') {
      send({ id: msg.id, result: envelope('   ') });
      return;
    }
    if (mode === 'delay_fork') {
      forkCounter += 1;
      activeSessionId = 'forked-' + forkCounter + '-' + msg.params.sessionId.slice(0, 8);
      setTimeout(() => {
        send({ id: msg.id, result: envelope(activeSessionId) });
      }, 200);
      return;
    }
    forkCounter += 1;
    activeSessionId = 'forked-' + forkCounter + '-' + msg.params.sessionId.slice(0, 8);
    send({ id: msg.id, result: envelope(activeSessionId) });
    return;
  }

  if (msg.method === 'session/resume') {
    activeSessionId = msg.params.sessionId;
    send({ id: msg.id, result: envelope(activeSessionId) });
    return;
  }

  if (msg.method === 'session/new') {
    activeSessionId = 'new-session-unexpected';
    send({ id: msg.id, result: envelope(activeSessionId) });
    return;
  }

  if (msg.method === 'session/set_model' && mode === 'fail_set_model_once' && failOnceMarker && !existsSync(failOnceMarker)) {
    writeFileSync(failOnceMarker, '1');
    send({ id: msg.id, error: { code: -32002, message: 'transient model error' } });
    return;
  }

  if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    send({ id: msg.id, result: envelope(activeSessionId) });
    return;
  }

  if (msg.method === 'session/prompt') {
    const text = msg.params.prompt?.[0]?.text ?? '';
    send({
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'reply[' + msg.params.sessionId + ']:' + text },
        },
      },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.id !== undefined) {
    send({ id: msg.id, result: {} });
  }
});
`;

function createFakeQoderBin(dir: string): string {
  const nodeBin = resolveNodeExecutable() ?? process.execPath;
  const binPath = join(dir, 'fake-qodercli.mjs');
  writeFileSync(binPath, `#!${nodeBin}\n${FAKE_FORK_ACP}`, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

function readLogEntries(logPath: string): Array<Record<string, any>> {
  try {
    return readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

function parseOsc777Markers(raw: string): Array<{ kind: string; payload: Record<string, any> }> {
  const out: Array<{ kind: string; payload: Record<string, any> }> = [];
  const re = /\x1b\]777;botmux:([a-z][a-z0-9_-]*):([A-Za-z0-9+/=]+)\x07/g;
  for (const match of raw.matchAll(re)) {
    try {
      const payload = JSON.parse(Buffer.from(match[2]!, 'base64').toString('utf8'));
      out.push({ kind: match[1]!, payload });
    } catch { /* ignore */ }
  }
  return out;
}

function parseOsc7501Events(raw: string): ProgramStatusEvent[] {
  const events: ProgramStatusEvent[] = [];
  const stream = new ProgramStatusFramingStream();
  for (const part of stream.feed(raw)) {
    if (part.type === 'status') events.push(part.event);
  }
  return events;
}

function encodeFrame(payload: Record<string, unknown>): string {
  return `::botmux-qodercli:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}\r`;
}

async function waitFor(pred: () => boolean, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

beforeEach(() => {
  prevQoderConfigDir = process.env.QODER_CONFIG_DIR;
  root = mkdtempSync(join(tmpdir(), 'botmux-qodercli-raf-'));
  configDir = join(root, 'qoder-cfg');
  workDir = join(root, 'work-a');
  otherDir = join(root, 'work-b');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  process.env.QODER_CONFIG_DIR = configDir;
});

afterEach(async () => {
  for (const child of activeChildren.splice(0)) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
  if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
  else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
  rmSync(root, { recursive: true, force: true });
});

describe('qodercli adapter: checkResumeTargetExists (Tier-1 preflight)', () => {
  it('verifies existing sessions, symlinked workingDir, explicit dataDir, per-bot env, and rejects missing/wrong-cwd/invalid targets', () => {
    const adapter = createQodercliAdapter('/bin/true');
    const slug = qoderProjectSlug(workDir);
    writeQoderJsonl(configDir, slug, UUID_1, [
      { type: 'workspace-directories', directories: [workDir], timestamp: '2026-12-01T10:00:00.000Z' },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Implement feature A' } },
    ]);

    const workLink = join(root, 'work-a-link');
    symlinkSync(workDir, workLink);

    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'botmux-1',
      cliSessionId: UUID_1,
      workingDir: workDir,
    })).toBe(true);
    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'botmux-1',
      cliSessionId: UUID_1,
      workingDir: `${workDir}/`,
    })).toBe(true);
    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'botmux-1',
      cliSessionId: UUID_1,
      workingDir: workLink,
    })).toBe(true);
    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'botmux-1',
      cliSessionId: UUID_1,
      workingDir: otherDir,
    })).toBe(false);
    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'botmux-1',
      cliSessionId: UUID_2,
      workingDir: workDir,
    })).toBe(false);
    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'botmux-1',
      cliSessionId: '../escape',
      workingDir: workDir,
    })).toBe(false);

    // Explicit per-bot env QODER_CONFIG_DIR and dataDir override the default configDir.
    const isolatedCfg = join(root, 'isolated-cfg');
    writeQoderJsonl(isolatedCfg, slug, UUID_2, [
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Isolated session' } },
    ]);
    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'botmux-2',
      cliSessionId: UUID_2,
      workingDir: workDir,
      env: { ...process.env, QODER_CONFIG_DIR: isolatedCfg },
    })).toBe(true);
    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'botmux-2',
      cliSessionId: UUID_2,
      workingDir: workDir,
      dataDir: isolatedCfg,
    })).toBe(true);
  });

  it('returns undefined in scratchMode so COW overlay transcripts are never falsely blocked', () => {
    const adapter = createQodercliAdapter('/bin/true');
    // Session does NOT exist on host configDir (would live inside scratch COW overlay).
    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'botmux-scratch',
      cliSessionId: UUID_3,
      workingDir: workDir,
      scratchMode: true,
    })).toBeUndefined();
    expect(adapter.checkResumeTargetExists?.({
      sessionId: 'botmux-scratch',
      cliSessionId: UUID_3,
      workingDir: workDir,
      scratchMode: false,
    })).toBe(false);
  });

  it('returns false when cliSessionId is missing or blank (never falls back to Botmux sessionId)', () => {
    const adapter = createQodercliAdapter('/bin/true');
    const slug = qoderProjectSlug(workDir);
    // Even if a JSONL file happens to share Botmux's sessionId, Qoder ACP requires an explicit cliSessionId.
    writeQoderJsonl(configDir, slug, UUID_1, [
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Coincidental filename' } },
    ]);

    expect(adapter.checkResumeTargetExists?.({
      sessionId: UUID_1,
      workingDir: workDir,
    })).toBe(false);
    expect(adapter.checkResumeTargetExists?.({
      sessionId: UUID_1,
      cliSessionId: '   ',
      workingDir: workDir,
    })).toBe(false);
    expect(adapter.checkResumeTargetExists?.({
      sessionId: UUID_1,
      workingDir: workDir,
      scratchMode: true,
    })).toBe(false);
  });
});

describe('qodercli adapter: listResumableSessions (/adopt discovery)', () => {
  it('discovers both interactive TUI and ACP sessions, supports workingDir filter, exclude-before-limit, and targetId fast path', async () => {
    const adapter = createQodercliAdapter('/bin/true');
    const slugA = qoderProjectSlug(workDir);
    const slugB = qoderProjectSlug(otherDir);

    // Interactive TUI session (string user content, customTitle, runtime-config)
    writeQoderJsonl(configDir, slugA, UUID_1, [
      { type: 'runtime-config', model: 'qoder-pro', timestamp: '2026-12-01T09:00:00.000Z' },
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Interactive TUI prompt' }, timestamp: '2026-12-01T09:00:01.000Z' },
      { type: 'custom-title', customTitle: 'TUI Refactor Plan', timestamp: '2026-12-01T09:05:00.000Z' },
    ], 1_796_100_000_000);

    // ACP session (array content blocks, workspace-directories)
    writeQoderJsonl(configDir, slugB, UUID_2, [
      { type: 'workspace-directories', directories: [otherDir], timestamp: '2026-12-01T10:00:00.000Z' },
      { type: 'user', cwd: otherDir, message: { role: 'user', content: [{ type: 'text', text: 'ACP session debugging task' }] }, timestamp: '2026-12-01T10:00:05.000Z' },
    ], 1_796_200_000_000);

    // Older session in workDir (used to test limit + targetId fast path)
    writeQoderJsonl(configDir, slugA, UUID_3, [
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Older archived investigation' }, timestamp: '2026-12-01T08:00:00.000Z' },
    ], 1_796_000_000_000);

    // BotMux-origin session must be filtered out
    writeQoderJsonl(configDir, slugA, UUID_4, [
      { type: 'user', cwd: workDir, message: { role: 'user', content: '<user_message>managed turn</user_message>' }, timestamp: '2026-12-01T11:00:00.000Z' },
    ], 1_796_300_000_000);

    // Full listing discovers both TUI and ACP sessions, newest first, excluding BotMux-origin
    const all = await adapter.listResumableSessions!({ limit: 10 });
    expect(all.map(s => s.cliSessionId)).toEqual([UUID_2, UUID_1, UUID_3]);
    expect(all[0]).toMatchObject({ cliSessionId: UUID_2, cwd: otherDir, title: 'ACP session debugging task' });
    expect(all[1]).toMatchObject({ cliSessionId: UUID_1, cwd: workDir, title: 'TUI Refactor Plan' });

    // Exclusion applies BEFORE limit truncation
    const limitedAfterExclude = await adapter.listResumableSessions!({
      limit: 1,
      exclude: new Set([UUID_2]),
    });
    expect(limitedAfterExclude.map(s => s.cliSessionId)).toEqual([UUID_1]);

    // workingDir filtering returns only matching project sessions
    const workOnly = await adapter.listResumableSessions!({
      limit: 10,
      workingDir: workDir,
    });
    expect(workOnly.map(s => s.cliSessionId)).toEqual([UUID_1, UUID_3]);

    // targetId fast path finds older session beyond a small cap
    const targeted = await adapter.listResumableSessions!({
      limit: 1,
      targetId: UUID_3,
    });
    expect(targeted).toHaveLength(1);
    expect(targeted[0]).toMatchObject({
      cliSessionId: UUID_3,
      cwd: workDir,
      title: 'Older archived investigation',
    });

    // targetId honors exclude and rejects invalid ids
    expect(await adapter.listResumableSessions!({
      limit: 1,
      targetId: UUID_3,
      exclude: new Set([UUID_3]),
    })).toEqual([]);
    expect(await adapter.listResumableSessions!({
      limit: 1,
      targetId: '../bad',
    })).toEqual([]);
  });

  it('forwards per-bot QODER_CONFIG_DIR through resolveAtomcodeAdoptEnv and collectAdoptCandidates', async () => {
    const customCfg = join(root, 'bot-qoder-cfg');
    writeQoderJsonl(customCfg, qoderProjectSlug(workDir), UUID_1, [
      { type: 'user', cwd: workDir, message: { role: 'user', content: 'Per-bot Qoder session' }, timestamp: '2026-12-01T12:00:00.000Z' },
    ]);

    const baseEnv = { ...process.env, QODER_CONFIG_DIR: '/ambient/qoder', SECRET_TOKEN: 'drop' };
    const botCfg = {
      env: { QODER_CONFIG_DIR: customCfg },
      envUnset: ['QODER_CONFIG_DIR'],
      envPolicy: { mode: 'strict' as const, inherit: ['HOME'] },
    };
    const resolvedEnv = resolveAtomcodeAdoptEnv(baseEnv, botCfg);
    expect(resolvedEnv?.QODER_CONFIG_DIR).toBe(customCfg);
    expect(resolvedEnv?.SECRET_TOKEN).toBeUndefined();

    // /cli snapshot skips bot.env while envUnset strips ambient QODER_CONFIG_DIR
    const snapshotEnv = resolveAtomcodeAdoptEnv(baseEnv, botCfg, { cliLaunchSnapshot: { cliId: 'qodercli' } });
    expect(snapshotEnv?.QODER_CONFIG_DIR).toBeUndefined();

    const adapter = createQodercliAdapter('/bin/true');
    const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const candidates = await collectAdoptCandidates(
      'qodercli',
      '/bin/true',
      new Map(),
      async (_cliId, _override, _active, limit, exclude, botEnv) => {
        seenEnvs.push(botEnv);
        return adapter.listResumableSessions!({ limit: limit ?? 20, exclude, env: botEnv });
      },
      20,
      undefined,
      { botEnv: resolvedEnv, enrichLive: async s => s },
    );

    expect(seenEnvs).toHaveLength(1);
    expect(seenEnvs[0]?.QODER_CONFIG_DIR).toBe(customCfg);
    expect(candidates.resumable.map(s => s.cliSessionId)).toEqual([UUID_1]);
  });
});

describe('qodercli adapter: buildResumeCommand / Env / Unset', () => {
  it('builds shell-safe resume command and propagates non-default QODER_CONFIG_DIR only', () => {
    const adapter = createQodercliAdapter('/bin/true');
    delete process.env.QODER_CONFIG_DIR;

    expect(adapter.buildResumeCommand?.({ sessionId: 's1' })).toBeNull();
    expect(adapter.buildResumeCommand?.({ sessionId: 's1', cliSessionId: UUID_1 }))
      .toBe(`qodercli --resume='${UUID_1}'`);
    expect(adapter.buildResumeCommand?.({ sessionId: 's1', cliSessionId: "-tricky'id" }))
      .toBe("qodercli --resume='-tricky'\\''id'");

    expect(adapter.buildResumeCommandEnv?.({})).toBeUndefined();
    expect(adapter.buildResumeCommandEnv?.({ env: { QODER_CONFIG_DIR: configDir, API_KEY: 'secret' } }))
      .toEqual({ QODER_CONFIG_DIR: configDir });
    expect(adapter.buildResumeCommandEnv?.({ env: { QODER_CONFIG_DIR: '   ' } }))
      .toBeUndefined();

    expect(adapter.buildResumeCommandEnvUnset?.({ envUnset: ['QODER_CONFIG_DIR'] }))
      .toEqual(['QODER_CONFIG_DIR']);
    expect(adapter.buildResumeCommandEnvUnset?.({ env: { QODER_CONFIG_DIR: '' } }))
      .toEqual(['QODER_CONFIG_DIR']);
    expect(adapter.buildResumeCommandEnvUnset?.({ env: { QODER_CONFIG_DIR: configDir }, envUnset: ['QODER_CONFIG_DIR'] }))
      .toBeUndefined();
  });
});

describe('qodercli native ACP fork (forkQoderSession, QoderAcpSession, and qoder-runner --fork-session)', () => {
  it('forkQoderSession calls session/fork directly, propagates isolated QODER_CONFIG_DIR, and closes cleanly', async () => {
    const fakeBin = createFakeQoderBin(root);
    const logPath = join(root, 'fork-helper.jsonl');
    const isolatedCfg = join(root, 'isolated-fork-cfg');
    mkdirSync(isolatedCfg, { recursive: true });

    const result = await forkQoderSession({
      sourceSessionId: UUID_1,
      workingDir: workDir,
      configDir: isolatedCfg,
      env: { ...process.env, QODER_TEST_LOG: logPath, QODER_TEST_MODE: 'ok' },
      bin: fakeBin,
      timeoutMs: 5_000,
    });

    expect(result.sessionId).toBe(`forked-1-${UUID_1.slice(0, 8)}`);
    expect(result.state.sessionId).toBe(result.sessionId);
    expect(result.state.currentModelId).toBe('qoder-pro');

    const logs = readLogEntries(logPath);
    const spawn = logs.find(e => e.type === 'spawn');
    expect(spawn).toBeDefined();
    expect(spawn!.configDirEnv).toBe(realpathSync(isolatedCfg));
    expect(spawn!.args).toEqual(['--acp', '--config-dir', realpathSync(isolatedCfg)]);

    const methods = logs.filter(e => e.type === 'rpc').map(e => e.method);
    expect(methods).toContain('initialize');
    expect(methods).toContain('session/fork');
    expect(methods).toContain('session/close');
    expect(methods).not.toContain('session/new');
    expect(methods).not.toContain('session/resume');
  });

  it('forkQoderSession enforces bounded timeout and rejects invalid inputs or unchanged fork IDs', async () => {
    const fakeBin = createFakeQoderBin(root);

    await expect(forkQoderSession({
      sourceSessionId: '../invalid',
      workingDir: workDir,
      bin: fakeBin,
    })).rejects.toThrow(/Invalid Qoder source session ID/);

    await expect(forkQoderSession({
      sourceSessionId: UUID_1,
      workingDir: '   ',
      bin: fakeBin,
    })).rejects.toThrow(/Invalid Qoder working directory/);

    await expect(forkQoderSession({
      sourceSessionId: UUID_1,
      workingDir: workDir,
      env: { ...process.env, QODER_TEST_MODE: 'same_id' },
      bin: fakeBin,
      timeoutMs: 5_000,
    })).rejects.toThrow(/qoder_acp_fork_invalid/);

    await expect(forkQoderSession({
      sourceSessionId: UUID_1,
      workingDir: workDir,
      env: { ...process.env, QODER_TEST_MODE: 'blank_id' },
      bin: fakeBin,
      timeoutMs: 5_000,
    })).rejects.toThrow(/qoder_acp_fork_invalid/);

    await expect(forkQoderSession({
      sourceSessionId: UUID_1,
      workingDir: workDir,
      bin: fakeBin,
      timeoutMs: 2_147_483_648,
    })).rejects.toThrow(/Invalid Qoder fork timeout/);

    await expect(forkQoderSession({
      sourceSessionId: UUID_1,
      workingDir: workDir,
      env: { ...process.env, QODER_TEST_MODE: 'hang' },
      bin: fakeBin,
      timeoutMs: 250,
    })).rejects.toThrow();
  });

  it('QoderAcpSession clears forkPending as soon as session/fork mints a new ID (no double-fork if post-fork setup fails)', async () => {
    const fakeBin = createFakeQoderBin(root);
    const logPath = join(root, 'acp-post-fork-fail.jsonl');
    const failOnceMarker = join(root, 'fail-set-model-once.marker');
    const observedSessions: string[] = [];

    const session = new QoderAcpSession({
      executable: fakeBin,
      cwd: workDir,
      env: {
        ...process.env,
        QODER_TEST_LOG: logPath,
        QODER_TEST_MODE: 'fail_set_model_once',
        QODER_TEST_FAIL_ONCE_MARKER: failOnceMarker,
      },
      nativeSessionId: UUID_1,
      forkSession: true,
      model: 'custom-model',
      idleTimeoutMs: 0,
      onSession: sid => observedSessions.push(sid),
    });

    try {
      // First open forks successfully (minting forkedId) then fails during post-fork setModel.
      await expect(session.open()).rejects.toThrow(/transient model error/);
      const forkedId = `forked-1-${UUID_1.slice(0, 8)}`;
      expect(session.sessionId).toBe(forkedId);

      // Next open/turn MUST resume forkedId (NOT fork a second time!).
      const turn = await session.runTurn({ content: 'after post-fork retry' });
      expect(session.sessionId).toBe(forkedId);
      expect(turn.content).toBe(`reply[${forkedId}]:after post-fork retry`);
      expect(observedSessions).toEqual([forkedId, forkedId]);

      const methods = readLogEntries(logPath).filter(e => e.type === 'rpc').map(e => e.method);
      expect(methods.filter(m => m === 'session/fork')).toHaveLength(1);
      expect(methods.filter(m => m === 'session/resume')).toHaveLength(1);
    } finally {
      await session.close(true);
    }
  });

  it('QoderAcpSession with forkSession=true forks once and reconnects via session/resume on the forked ID', async () => {
    const fakeBin = createFakeQoderBin(root);
    const logPath = join(root, 'acp-session-fork.jsonl');
    const observedSessions: string[] = [];

    const session = new QoderAcpSession({
      executable: fakeBin,
      cwd: workDir,
      env: { ...process.env, QODER_TEST_LOG: logPath, QODER_TEST_MODE: 'ok' },
      nativeSessionId: UUID_1,
      forkSession: true,
      idleTimeoutMs: 0,
      onSession: sid => observedSessions.push(sid),
    });

    try {
      const turn1 = await session.runTurn({ content: 'first on fork' });
      const forkedId = session.sessionId!;
      expect(forkedId).toBe(`forked-1-${UUID_1.slice(0, 8)}`);
      expect(turn1.content).toBe(`reply[${forkedId}]:first on fork`);

      // Second turn spawns a fresh ACP child (idleTimeoutMs: 0) and MUST resume forkedId, not re-fork!
      const turn2 = await session.runTurn({ content: 'second on fork' });
      expect(session.sessionId).toBe(forkedId);
      expect(turn2.content).toBe(`reply[${forkedId}]:second on fork`);
      expect(observedSessions).toEqual([forkedId, forkedId]);

      const methods = readLogEntries(logPath).filter(e => e.type === 'rpc').map(e => e.method);
      expect(methods.filter(m => m === 'session/fork')).toHaveLength(1);
      expect(methods.filter(m => m === 'session/resume')).toHaveLength(1);
      expect(methods.filter(m => m === 'session/new')).toHaveLength(0);
    } finally {
      await session.close(true);
    }
  });

  it('qoder-runner --fork-session emits only the forked thread ID, becomes ready, and runs turns on the forked session', async () => {
    const fakeBin = createFakeQoderBin(root);
    const logPath = join(root, 'runner-fork.jsonl');
    const runnerScript = resolve(process.cwd(), 'src/qoder-runner.ts');

    const child = spawnTsScript(runnerScript, [
      '--qoder-bin', fakeBin,
      '--config-dir', configDir,
      '--cwd', workDir,
      '--native-session-id', UUID_1,
      '--fork-session',
      '--permission-mode', 'yolo',
    ], {
      cwd: process.cwd(),
      env: { ...process.env, QODER_TEST_LOG: logPath, QODER_TEST_MODE: 'ok' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    activeChildren.push(child);

    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });

    await waitFor(() => parseOsc7501Events(stdout).some(e => e.state === 'idle'), 10_000, 'runner ready idle');

    const forkedId = `forked-1-${UUID_1.slice(0, 8)}`;
    const threadMarkers = parseOsc777Markers(stdout).filter(m => m.kind === 'thread');
    expect(threadMarkers.map(m => m.payload.threadId)).toEqual([forkedId]);
    expect(threadMarkers.map(m => m.payload.threadId)).not.toContain(UUID_1);

    // Send a prompt on the forked session and verify the reply carries forkedId
    child.stdin.write(encodeFrame({ type: 'message', content: 'hello forked runner', replyTurnId: 't-fork-1' }));
    await waitFor(
      () => parseOsc777Markers(stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-fork-1'),
      10_000,
      'forked turn final',
    );
    const finalMarker = parseOsc777Markers(stdout).find(m => m.kind === 'final' && m.payload.turnId === 't-fork-1');
    expect(finalMarker?.payload.content).toBe(`reply[${forkedId}]:hello forked runner`);

    child.stdin.end();
    await new Promise<void>(r => child.once('exit', () => r()));
  });

  it('qoder-runner --fork-session fails closed (exit 1) when fork fails and exits 2 without --native-session-id', async () => {
    const fakeBin = createFakeQoderBin(root);
    const runnerScript = resolve(process.cwd(), 'src/qoder-runner.ts');

    // Missing --native-session-id -> exit 2
    const badArgs = spawnTsScript(runnerScript, [
      '--qoder-bin', fakeBin,
      '--config-dir', configDir,
      '--cwd', workDir,
      '--fork-session',
    ], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
    activeChildren.push(badArgs);
    const badArgsExit = await new Promise<number | null>(r => badArgs.once('exit', code => r(code)));
    expect(badArgsExit).toBe(2);

    // Fork RPC failure -> exit 1, never prints ready or idle
    const failing = spawnTsScript(runnerScript, [
      '--qoder-bin', fakeBin,
      '--config-dir', configDir,
      '--cwd', workDir,
      '--native-session-id', UUID_1,
      '--fork-session',
    ], {
      cwd: process.cwd(),
      env: { ...process.env, QODER_TEST_MODE: 'fail' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    activeChildren.push(failing);

    let out = '';
    let err = '';
    failing.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    failing.stderr.on('data', (c: Buffer) => { err += c.toString('utf8'); });
    const failExit = await new Promise<number | null>(r => failing.once('exit', code => r(code)));
    expect(failExit).toBe(1);
    expect(out).not.toContain('Qoder CLI runner ready');
    expect(parseOsc7501Events(out)).toEqual([]);
    expect(err).toContain('session fork failed');
  });

  it('qoder-runner --fork-session buffers early prompt frames until fork finishes, preserving thread-before-final and balanced OSC 7501', async () => {
    const fakeBin = createFakeQoderBin(root);
    const logPath = join(root, 'runner-early-prompt.jsonl');
    const runnerScript = resolve(process.cwd(), 'src/qoder-runner.ts');

    const child = spawnTsScript(runnerScript, [
      '--qoder-bin', fakeBin,
      '--config-dir', configDir,
      '--cwd', workDir,
      '--native-session-id', UUID_1,
      '--fork-session',
      '--permission-mode', 'yolo',
    ], {
      cwd: process.cwd(),
      env: { ...process.env, QODER_TEST_LOG: logPath, QODER_TEST_MODE: 'delay_fork' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    activeChildren.push(child);

    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });

    // Write a prompt frame immediately before delayed session/fork resolves!
    child.stdin.write(encodeFrame({ type: 'prompt', text: 'early queued prompt', replyTurnId: 't-early-1' }));

    await waitFor(
      () => parseOsc777Markers(stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-early-1'),
      10_000,
      'early queued prompt final',
    );
    await waitFor(
      () => parseOsc7501Events(stdout).length >= 3,
      5_000,
      'balanced OSC 7501 idle -> working -> idle',
    );

    const forkedId = `forked-1-${UUID_1.slice(0, 8)}`;
    const markers = parseOsc777Markers(stdout);
    const threadIdx = markers.findIndex(m => m.kind === 'thread' && m.payload.threadId === forkedId);
    const finalIdx = markers.findIndex(m => m.kind === 'final' && m.payload.turnId === 't-early-1');
    expect(threadIdx).toBeGreaterThanOrEqual(0);
    expect(finalIdx).toBeGreaterThan(threadIdx);
    expect(markers[finalIdx]?.payload.content).toBe(`reply[${forkedId}]:early queued prompt`);
    expect(markers.filter(m => m.kind === 'thread').map(m => m.payload.threadId)).toEqual([forkedId]);

    // OSC 7501 must stay strictly balanced: idle (ready) -> working (turn) -> idle (done)
    expect(parseOsc7501Events(stdout).map(e => e.state)).toEqual(['idle', 'working', 'idle']);

    // RPC order on ACP wire: session/fork strictly precedes session/prompt
    const rpcs = readLogEntries(logPath).filter(e => e.type === 'rpc');
    const forkRpcIdx = rpcs.findIndex(e => e.method === 'session/fork');
    const promptRpcIdx = rpcs.findIndex(e => e.method === 'session/prompt');
    expect(forkRpcIdx).toBeGreaterThanOrEqual(0);
    expect(promptRpcIdx).toBeGreaterThan(forkRpcIdx);
    expect(rpcs[promptRpcIdx]?.params?.sessionId).toBe(forkedId);

    child.stdin.end();
    await new Promise<void>(r => child.once('exit', () => r()));
  });

  it('qoder-runner --fork-session times out cleanly (exit 1) without hanging when session/fork hangs', async () => {
    const fakeBin = createFakeQoderBin(root);
    const runnerScript = resolve(process.cwd(), 'src/qoder-runner.ts');

    const hanging = spawnTsScript(runnerScript, [
      '--qoder-bin', fakeBin,
      '--config-dir', configDir,
      '--cwd', workDir,
      '--native-session-id', UUID_1,
      '--fork-session',
      '--turn-timeout-ms', '250',
    ], {
      cwd: process.cwd(),
      env: { ...process.env, QODER_TEST_MODE: 'hang' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    activeChildren.push(hanging);

    let out = '';
    let err = '';
    hanging.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    hanging.stderr.on('data', (c: Buffer) => { err += c.toString('utf8'); });

    const exitCode = await new Promise<number | null>(r => hanging.once('exit', code => r(code)));
    expect(exitCode).toBe(1);
    expect(out).not.toContain('Qoder CLI runner ready');
    expect(parseOsc7501Events(out)).toEqual([]);
    expect(err).toContain('timed out after 250ms');
  });
});

describe('qodercli read-isolation /adopt target guard', () => {
  const LARK_APP_ID = 'cli_qoder_iso_guard';
  const OWNER_OPEN_ID = 'ou_0123456789abcdef0123456789abcdef';

  function makeQoderSession(overrides: Partial<DaemonSession['session']> = {}): DaemonSession['session'] {
    return {
      sessionId: 'sess-qoder-guard',
      chatId: 'oc_qoder_guard',
      rootMessageId: 'om_qoder_guard',
      title: 'Qoder guard',
      status: 'active',
      createdAt: new Date().toISOString(),
      scope: 'thread',
      chatType: 'group',
      larkAppId: LARK_APP_ID,
      workingDir: '/repo',
      cliId: 'qodercli',
      ...overrides,
    } as DaemonSession['session'];
  }

  it.skipIf(process.platform !== 'linux')(
    'rejects host-only ~/.qoder targets and accepts targets verified in <BOT_HOME>/qoder',
    () => {
      const dataDir = join(root, 'guard-data');
      const isolatedQoderDir = join(root, 'bots', LARK_APP_ID, 'qoder');

      // Target exists in host configDir (e.g. ~/.qoder), NOT in <BOT_HOME>/qoder.
      writeQoderJsonl(configDir, qoderProjectSlug(workDir), UUID_1, [
        { type: 'workspace-directories', directories: [workDir] },
        { type: 'user', cwd: workDir, message: { role: 'user', content: 'host only' } },
      ]);

      expect(isIsolatedResumeImportTargetUnavailable({
        larkAppId: LARK_APP_ID,
        session: makeQoderSession(),
        initConfig: { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as DaemonSession['initConfig'],
        botReadIsolation: true,
        sessionDataDir: dataDir,
        envSandbox: '',
        target: { cliSessionId: UUID_1, cwd: workDir },
      })).toBe(true);

      // Once present inside <BOT_HOME>/qoder with matching cwd, it passes.
      writeQoderJsonl(isolatedQoderDir, qoderProjectSlug(workDir), UUID_1, [
        { type: 'workspace-directories', directories: [workDir] },
        { type: 'user', cwd: workDir, message: { role: 'user', content: 'isolated ok' } },
      ]);

      expect(isIsolatedResumeImportTargetUnavailable({
        larkAppId: LARK_APP_ID,
        session: makeQoderSession(),
        initConfig: { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as DaemonSession['initConfig'],
        botReadIsolation: true,
        sessionDataDir: dataDir,
        envSandbox: '',
        target: { cliSessionId: UUID_1, cwd: workDir },
      })).toBe(false);

      // Mismatched cwd inside <BOT_HOME>/qoder is rejected.
      expect(isIsolatedResumeImportTargetUnavailable({
        larkAppId: LARK_APP_ID,
        session: makeQoderSession(),
        initConfig: { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as DaemonSession['initConfig'],
        botReadIsolation: true,
        sessionDataDir: dataDir,
        envSandbox: '',
        target: { cliSessionId: UUID_1, cwd: otherDir },
      })).toBe(true);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'fails closed when <BOT_HOME>/qoder/projects is a symlink to host ~/.qoder/projects',
    () => {
      const dataDir = join(root, 'symlink-data');
      const isolatedQoderDir = join(root, 'bots', LARK_APP_ID, 'qoder');
      writeQoderJsonl(configDir, qoderProjectSlug(workDir), UUID_2, [
        { type: 'workspace-directories', directories: [workDir] },
        { type: 'user', cwd: workDir, message: { role: 'user', content: 'host symlink target' } },
      ]);
      mkdirSync(isolatedQoderDir, { recursive: true });
      symlinkSync(join(configDir, 'projects'), join(isolatedQoderDir, 'projects'));

      expect(isIsolatedResumeImportTargetUnavailable({
        larkAppId: LARK_APP_ID,
        session: makeQoderSession(),
        initConfig: { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as DaemonSession['initConfig'],
        botReadIsolation: true,
        sessionDataDir: dataDir,
        envSandbox: '',
        target: { cliSessionId: UUID_2, cwd: workDir },
      })).toBe(true);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'fails closed when the isolated <BOT_HOME>/qoder root itself is a symlink to a real Qoder dir',
    () => {
      const dataDir = join(root, 'symlink-root-data');
      const botHome = join(root, 'bots', LARK_APP_ID);
      const linkedQoderRoot = join(botHome, 'qoder');
      const realQoderRoot = join(root, 'real-qoder-root');

      // A valid transcript sits behind the symlinked root. The plain target
      // probe follows the link and accepts it (positive control): the gap is
      // the missing no-follow chain gate, not a missing/mismatched target.
      writeQoderJsonl(realQoderRoot, qoderProjectSlug(workDir), UUID_5, [
        { type: 'workspace-directories', directories: [workDir] },
        { type: 'user', cwd: workDir, message: { role: 'user', content: 'behind root symlink' } },
      ]);
      mkdirSync(botHome, { recursive: true });
      symlinkSync(realQoderRoot, linkedQoderRoot);

      expect(qoderResumeTargetExists({
        cliSessionId: UUID_5,
        workingDir: workDir,
        configDir: linkedQoderRoot,
      })).toBe(true);

      // The worker's secureQoderHome rejects this same symlink root, so the
      // import preflight must refuse BEFORE any durable state is rewritten.
      expect(isIsolatedResumeImportTargetUnavailable({
        larkAppId: LARK_APP_ID,
        session: makeQoderSession(),
        initConfig: { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as DaemonSession['initConfig'],
        botReadIsolation: true,
        sessionDataDir: dataDir,
        envSandbox: '',
        target: { cliSessionId: UUID_5, cwd: workDir },
      })).toBe(true);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'fails closed when the assistantMode users/<owner> chain component is a symlink',
    () => {
      const dataDir = join(root, 'assistant-symlink-data');
      const botHome = join(root, 'bots', LARK_APP_ID);
      const usersDir = join(botHome, 'users');
      const ownerLink = join(usersDir, OWNER_OPEN_ID);
      const realOwnerHome = join(root, 'real-owner-home');
      const targetCwd = assistantWorkDir(ownerLink);

      // Valid owner-scoped transcript behind a symlinked users/<owner> component.
      writeQoderJsonl(join(realOwnerHome, 'qoder'), qoderProjectSlug(targetCwd), UUID_6, [
        { type: 'workspace-directories', directories: [targetCwd] },
        { type: 'user', cwd: targetCwd, message: { role: 'user', content: 'behind owner symlink' } },
      ]);
      mkdirSync(usersDir, { recursive: true });
      symlinkSync(realOwnerHome, ownerLink);

      expect(qoderResumeTargetExists({
        cliSessionId: UUID_6,
        workingDir: targetCwd,
        configDir: join(ownerLink, 'qoder'),
      })).toBe(true);

      const assistantSession = makeQoderSession({ assistantOwnerOpenId: OWNER_OPEN_ID });
      const assistantInit = {
        cliId: 'qodercli',
        backendType: 'pty',
        assistantOwnerOpenId: OWNER_OPEN_ID,
      } as DaemonSession['initConfig'];

      expect(isIsolatedResumeImportTargetUnavailable({
        larkAppId: LARK_APP_ID,
        session: assistantSession,
        initConfig: assistantInit,
        botReadIsolation: true,
        botAssistantMode: true,
        sessionDataDir: dataDir,
        envSandbox: '',
        target: { cliSessionId: UUID_6, cwd: targetCwd },
      })).toBe(true);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'validates assistantMode against <BOT_HOME>/users/<owner>/qoder only (ignoring host and shared <BOT_HOME>/qoder)',
    () => {
      const dataDir = join(root, 'assistant-data');
      const sharedQoderDir = join(root, 'bots', LARK_APP_ID, 'qoder');
      const ownerQoderDir = join(root, 'bots', LARK_APP_ID, 'users', OWNER_OPEN_ID, 'qoder');
      const targetCwd = assistantWorkDir(assistantUserHome(join(root, 'bots', LARK_APP_ID), OWNER_OPEN_ID));

      // Present in both host configDir and shared <BOT_HOME>/qoder, absent in owner dir.
      writeQoderJsonl(configDir, qoderProjectSlug(targetCwd), UUID_3, [
        { type: 'workspace-directories', directories: [targetCwd] },
        { type: 'user', cwd: targetCwd, message: { role: 'user', content: 'host copy' } },
      ]);
      writeQoderJsonl(sharedQoderDir, qoderProjectSlug(targetCwd), UUID_3, [
        { type: 'workspace-directories', directories: [targetCwd] },
        { type: 'user', cwd: targetCwd, message: { role: 'user', content: 'shared copy' } },
      ]);
      // Present ONLY in owner-scoped dir.
      writeQoderJsonl(ownerQoderDir, qoderProjectSlug(targetCwd), UUID_4, [
        { type: 'workspace-directories', directories: [targetCwd] },
        { type: 'user', cwd: targetCwd, message: { role: 'user', content: 'owner copy' } },
      ]);

      const assistantSession = makeQoderSession({ assistantOwnerOpenId: OWNER_OPEN_ID });
      const assistantInit = {
        cliId: 'qodercli',
        backendType: 'pty',
        assistantOwnerOpenId: OWNER_OPEN_ID,
      } as DaemonSession['initConfig'];

      expect(isIsolatedResumeImportTargetUnavailable({
        larkAppId: LARK_APP_ID,
        session: assistantSession,
        initConfig: assistantInit,
        botReadIsolation: true,
        botAssistantMode: true,
        sessionDataDir: dataDir,
        envSandbox: '',
        target: { cliSessionId: UUID_3, cwd: targetCwd },
      })).toBe(true);

      expect(isIsolatedResumeImportTargetUnavailable({
        larkAppId: LARK_APP_ID,
        session: assistantSession,
        initConfig: assistantInit,
        botReadIsolation: true,
        botAssistantMode: true,
        sessionDataDir: dataDir,
        envSandbox: '',
        target: { cliSessionId: UUID_4, cwd: targetCwd },
      })).toBe(false);
    },
  );

  it('does not block non-isolated qodercli sessions (readIsolation: false)', () => {
    const dataDir = join(root, 'non-isolated-data');

    expect(isIsolatedResumeImportTargetUnavailable({
      larkAppId: LARK_APP_ID,
      session: makeQoderSession({ sandbox: undefined }),
      initConfig: { cliId: 'qodercli', readIsolation: false, backendType: 'pty' } as DaemonSession['initConfig'],
      botReadIsolation: false,
      sessionDataDir: dataDir,
      envSandbox: '',
      target: { cliSessionId: UUID_1, cwd: workDir },
    })).toBe(false);
  });

  describe('next-fork launch facts contract', () => {
    it('uses live readIsolation rather than stale launch state', () => {
      const session = makeQoderSession({ agentFrozen: true });
      expect(resolveNextForkLaunchFacts({
        session, botConfig: { readIsolation: true },
      }).readIsolation).toBe(true);
      expect(resolveNextForkLaunchFacts({
        session, botConfig: { readIsolation: false },
      }).readIsolation).toBe(false);
    });

    it('preserves frozen, legacy, and /cli-snapshot wrapper selection', () => {
      expect(resolveNextForkLaunchFacts({
        session: makeQoderSession({ agentFrozen: true, wrapperCli: undefined }),
        botConfig: { wrapperCli: 'live-wrapper' },
      }).wrapperCli).toBeUndefined();
      expect(resolveNextForkLaunchFacts({
        session: makeQoderSession({ agentFrozen: undefined, wrapperCli: undefined }),
        botConfig: { wrapperCli: 'live-wrapper' },
      }).wrapperCli).toBe('live-wrapper');
      expect(resolveNextForkLaunchFacts({
        session: makeQoderSession({ agentFrozen: true, wrapperCli: 'frozen-wrapper' }),
        botConfig: { wrapperCli: 'live-wrapper' },
      }).wrapperCli).toBe('frozen-wrapper');
      expect(resolveNextForkLaunchFacts({
        session: makeQoderSession({
          agentFrozen: true,
          wrapperCli: 'frozen-wrapper',
          cliLaunchSnapshot: { wrapperCli: 'snapshot-wrapper' } as any,
        }),
        botConfig: { wrapperCli: 'live-wrapper' },
      }).wrapperCli).toBe('snapshot-wrapper');
    });

    it('gates owner isolation by live assistantMode and a valid owner, matching assistantInitFields', () => {
      const session = makeQoderSession({ assistantOwnerOpenId: OWNER_OPEN_ID });
      const disabled = resolveNextForkLaunchFacts({
        session, botConfig: { assistantMode: false },
      });
      expect(disabled.assistantOwnerOpenId).toBeUndefined();
      expect(assistantInitFields(
        { assistantMode: false }, disabled.assistantOwnerOpenId, undefined,
      )).toEqual({});

      const enabled = resolveNextForkLaunchFacts({
        session, botConfig: { assistantMode: true },
      });
      expect(enabled.assistantOwnerOpenId).toBe(OWNER_OPEN_ID);
      expect(assistantInitFields(
        { assistantMode: true }, enabled.assistantOwnerOpenId, undefined,
      )).toEqual({ assistantOwnerOpenId: OWNER_OPEN_ID });

      expect(resolveNextForkLaunchFacts({
        session: makeQoderSession({ assistantOwnerOpenId: 'invalid-owner' }),
        botConfig: { assistantMode: true },
      }).assistantOwnerOpenId).toBeUndefined();
    });
  });

  it('interpolates cliName cleanly in isolated_resume_unavailable copy for zh and en', () => {
    expect(t('cmd.adopt.isolated_resume_unavailable', { cliName: 'Qoder CLI' }, 'zh')).toContain('Qoder CLI');
    expect(t('cmd.adopt.isolated_resume_unavailable', { cliName: 'Qoder CLI' }, 'zh')).not.toContain('AtomCode');
    expect(t('cmd.adopt.isolated_resume_unavailable', { cliName: 'Qoder CLI' }, 'en')).toContain('Qoder CLI');
    expect(t('cmd.adopt.isolated_resume_unavailable', { cliName: 'Qoder CLI' }, 'en')).not.toContain('AtomCode');
    expect(t('cmd.adopt.isolated_resume_unavailable', { cliName: 'AtomCode' }, 'zh')).toContain('AtomCode');
    expect(t('cmd.adopt.isolated_resume_unavailable', { cliName: 'AtomCode' }, 'en')).toContain('AtomCode');
  });
});
