import { EventEmitter } from 'node:events';
import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as registry from '../src/bot-registry.js';
import * as dispatcher from '../src/im/lark/event-dispatcher.js';
import * as store from '../src/services/session-store.js';
import { QoderAcpSession, type QoderAcpModeId } from '../src/services/qoder-acp.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';
import { commandCliIdMatches, commandSpec, DAEMON_COMMANDS } from '../src/core/command-schema.js';
import { classifySlash } from '../src/core/command-router.js';
import { handleCommand } from '../src/core/command-handler.js';
import {
  __testOnly_resetRestartCoordinator,
  __testOnly_setupWorkerHandlers,
  initWorkerPool,
  isSessionEffortChangeInFlight,
  requestSessionRestart,
  restorePersistedQoderModeIfNeeded,
  sessionQoderStartupAuthority,
  stageQoderStartupModeIntent,
  discardQoderStartupModeIntent,
  confirmAdoptedQoderStartupMode,
  setActiveSessionsRegistry,
  updateQoderMode,
} from '../src/core/worker-pool.js';
import { dashboardEventBus } from '../src/core/dashboard-events.js';
import { sessionKey } from '../src/core/types.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

const FAKE_QODER_MODE_ACP = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.QODER_MODE_TEST_LOG;
const delaySetModeMs = Number(process.env.QODER_MODE_DELAY_MS || '0');
const rejectModes = new Set((process.env.QODER_MODE_REJECT || '').split(',').filter(Boolean));
const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

log({ type: 'spawn', pid: process.pid, args: process.argv.slice(2) });

const MODELS = {
  ultimate: {
    name: 'Ultimate',
    efforts: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra High' },
    ],
    defaultEffort: 'xhigh',
  },
  gmodel_latest: {
    name: 'GLM-5.4',
    efforts: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ],
    defaultEffort: 'high',
  },
};

const MODES = [
  { id: 'default', name: 'Default' },
  { id: 'acceptEdits', name: 'Accept Edits' },
  { id: 'auto', name: 'Auto' },
  { id: 'dontAsk', name: 'Dont Ask' },
  { id: 'yolo', name: 'Bypass Permissions' },
];
const VALID_MODE_IDS = new Set(MODES.map(m => m.id));

let sessionId = 'qoder-mode-sess-1';
let mode = 'default';
let model = 'ultimate';
let effort = 'xhigh';
let promptInFlight = false;

function buildConfigOptions() {
  const spec = MODELS[model] ?? { name: model, efforts: [], defaultEffort: undefined };
  const opts = [
    {
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: MODES.map(m => ({ value: m.id, name: m.name })),
    },
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: Object.entries(MODELS).map(([id, info]) => ({ value: id, name: info.name })),
    },
  ];
  if (spec.efforts.length > 0) {
    opts.push({
      id: 'reasoning_effort',
      category: 'thought_level',
      type: 'select',
      currentValue: effort ?? spec.defaultEffort,
      options: spec.efforts,
    });
  }
  return opts;
}

function envelope() {
  return {
    sessionId,
    modes: { currentModeId: mode, availableModes: MODES },
    models: {
      currentModelId: model,
      availableModels: Object.entries(MODELS).map(([id, info]) => ({ modelId: id, name: info.name })),
    },
    configOptions: buildConfigOptions(),
  };
}

function emitModeUpdate() {
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: mode,
      },
    },
  });
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: buildConfigOptions(),
      },
    },
  });
}

function emitConfigUpdate() {
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: buildConfigOptions(),
      },
    },
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ type: 'rpc', msg });
  const { id, method, params } = msg;

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'qoder-cli', version: '1.1.104' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {}, list: {}, delete: {} },
        },
      },
    });
    return;
  }
  if (method === 'session/new') {
    send({ id, result: envelope() });
    return;
  }
  if (method === 'session/resume') {
    sessionId = params.sessionId;
    send({ id, result: envelope() });
    return;
  }
  if (method === 'session/set_mode') {
    if (promptInFlight) log({ type: 'rpc_while_prompt_in_flight', method });
    const target = params.modeId;
    const reply = () => {
      if (!VALID_MODE_IDS.has(target) || rejectModes.has(target)) {
        send({ id, error: { code: -32602, message: 'Invalid mode: ' + target } });
        return;
      }
      mode = target;
      emitModeUpdate();
      send({ id, result: {} });
    };
    if (delaySetModeMs > 0) setTimeout(reply, delaySetModeMs);
    else reply();
    return;
  }
  if (method === 'session/set_model') {
    if (promptInFlight) log({ type: 'rpc_while_prompt_in_flight', method });
    if (!Object.prototype.hasOwnProperty.call(MODELS, params.modelId)) {
      send({ id, error: { code: -32602, message: 'Unknown model: ' + params.modelId } });
      return;
    }
    model = params.modelId;
    effort = MODELS[model].defaultEffort;
    emitConfigUpdate();
    send({ id, result: {} });
    return;
  }
  if (method === 'session/set_config_option') {
    if (promptInFlight) log({ type: 'rpc_while_prompt_in_flight', method });
    if (params.configId === 'reasoning_effort') {
      effort = params.value;
    }
    emitConfigUpdate();
    send({ id, result: { configOptions: buildConfigOptions() } });
    return;
  }
  if (method === 'session/close') {
    send({ id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    const blocks = params.prompt || [];
    const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\\n');
    const finishPrompt = () => {
      promptInFlight = false;
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'reply:' + text + '|model=' + model + '|effort=' + (effort ?? 'null') + '|mode=' + mode,
            },
          },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
    };
    promptInFlight = true;
    if (text === 'slow-turn') {
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'working...' },
          },
        },
      });
      setTimeout(finishPrompt, 260);
    } else {
      finishPrompt();
    }
  }
});
`;

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

function makeTempDir(prefix = 'botmux-qoder-mode-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function createFakeQoderModeFixture() {
  const root = makeTempDir();
  const scriptPath = join(root, 'fake-qoder-mode-acp.mjs');
  writeFileSync(scriptPath, FAKE_QODER_MODE_ACP);
  const executable = join(root, 'qodercli');
  const prefix = tsRunnerPrefix();
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${[prefix.command, scriptPath].map(quote).join(' ')} "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(executable, 0o755);
  return { root, executable, log: join(root, 'calls.jsonl') };
}

function parseOsc777Markers(stdout: string) {
  return [...stdout.matchAll(/\x1b\]777;botmux:([a-z][a-z0-9_-]*):([A-Za-z0-9+/=]+)\x07/g)]
    .map(m => ({ kind: m[1]!, payload: JSON.parse(Buffer.from(m[2]!, 'base64').toString('utf8')) }));
}

function readLog(logPath: string) {
  try {
    return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

async function waitFor(check: () => boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for qoder-runner mode event');
    await new Promise(r => setTimeout(r, 20));
  }
}

function startRunner(
  extra: string[] = [],
  envExtra: Record<string, string> = {},
  existingFixture?: ReturnType<typeof createFakeQoderModeFixture>,
) {
  const f = existingFixture ?? createFakeQoderModeFixture();
  const child = spawnTsScript(
    resolve('src/qoder-runner.ts'),
    [
      '--qoder-bin', f.executable,
      '--cwd', f.root,
      '--config-dir', join(f.root, 'qoder-cfg'),
      ...extra,
    ],
    { env: { ...process.env, QODER_MODE_TEST_LOG: f.log, ...envExtra } },
  ) as ChildProcessWithoutNullStreams;
  children.push(child);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(r =>
    child.once('close', (code, signal) => r({ code, signal })));
  const h = { ...f, child, closed, stdout: '', stderr: '' };
  child.stdout.on('data', chunk => { h.stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { h.stderr += chunk.toString(); });
  const sendFrame = (payload: Record<string, unknown>) => {
    child.stdin.write(`::botmux-qodercli:${Buffer.from(JSON.stringify(payload)).toString('base64')}\n`);
  };
  return { h, sendFrame };
}

function detectRealQoderCli(): { bin: string; authDir: string } | undefined {
  try {
    const bin = execFileSync('which', ['qodercli'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!bin || !existsSync(bin)) return undefined;
    const authDir = process.env.BOTMUX_QODER_REAL_AUTH_DIR?.trim() || join(homedir(), '.qoder', '.auth');
    if (!existsSync(authDir)) return undefined;
    return { bin, authDir };
  } catch {
    return undefined;
  }
}

const realQoder = detectRealQoderCli();

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>(r => child.once('close', () => r()));
      child.kill('SIGTERM');
      await closed;
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('QoderAcpSession desired mode config helpers', () => {
  it('exposes modeId in getDesiredConfig and supports targeted mode reset without breaking 0-arg clearDesiredConfig', () => {
    const session = new QoderAcpSession({
      executable: '/bin/true',
      cwd: process.cwd(),
      model: 'ultimate',
      effort: 'high',
      modeId: 'acceptEdits',
    });
    expect(session.getDesiredConfig()).toEqual({ model: 'ultimate', effort: 'high', modeId: 'acceptEdits' });

    // 0-arg clearDesiredConfig preserves modeId while clearing model/effort
    session.clearDesiredConfig();
    expect(session.getDesiredConfig()).toEqual({ modeId: 'acceptEdits' });

    // setDesiredMode updates and clears modeId cleanly
    session.setDesiredMode('dontAsk');
    expect(session.getDesiredConfig()).toEqual({ modeId: 'dontAsk' });
    session.setDesiredMode(undefined);
    expect(session.getDesiredConfig()).toEqual({});

    // clearDesiredConfig({ mode: true }) clears modeId as well
    session.setDesiredMode('auto');
    session.clearDesiredConfig({ mode: true });
    expect(session.getDesiredConfig()).toEqual({});
  });
});

describe('qoder-runner mid-session mode control & independent deferred slot', () => {
  it('hot-switches all 5 permission modes warm without respawning ACP and rejects invalid modes', async () => {
    const r = startRunner(['--permission-mode', 'default']);
    await waitFor(() => r.h.stdout.includes('Qoder CLI runner ready'));

    // Open warm session with a quick turn
    r.sendFrame({ type: 'prompt', text: 'warmup', turnId: 't-warm' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-warm'));

    // Invalid snake_case mode rejected immediately
    r.sendFrame({ type: 'mode', requestId: 'm-invalid', mode: 'accept_edits' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'mode_result' && m.payload.requestId === 'm-invalid'));
    const invalidRes = parseOsc777Markers(r.h.stdout).find(m => m.kind === 'mode_result' && m.payload.requestId === 'm-invalid');
    expect(invalidRes?.payload).toMatchObject({
      requestId: 'm-invalid',
      status: 'invalid',
      choices: ['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo'],
    });

    const modes: QoderAcpModeId[] = ['acceptEdits', 'auto', 'dontAsk', 'yolo', 'default'];
    for (const target of modes) {
      const reqId = `m-${target}`;
      r.sendFrame({ type: 'mode', requestId: reqId, mode: target });
      await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'mode_result' && m.payload.requestId === reqId));
      const markers = parseOsc777Markers(r.h.stdout);
      expect(markers.find(m => m.kind === 'mode_result' && m.payload.requestId === reqId)?.payload).toMatchObject({
        requestId: reqId,
        status: 'applied',
        mode: target,
        observedMode: target,
      });
      const runtimeModes = markers.filter(m => m.kind === 'runtime').map(m => m.payload.mode);
      expect(runtimeModes.at(-1)).toBe(target);
    }

    // Still a single ACP subprocess (zero restarts!)
    const spawns = readLog(r.h.log).filter((e: any) => e.type === 'spawn');
    expect(spawns).toHaveLength(1);
  });

  it('keeps deferredMode independent from deferredConfig when both are queued while busy (neither clobbers the other)', async () => {
    const r = startRunner(['--permission-mode', 'default']);
    await waitFor(() => r.h.stdout.includes('Qoder CLI runner ready'));

    // Warm up session first
    r.sendFrame({ type: 'prompt', text: 'hello', turnId: 't-1' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-1'));

    // Start a slow turn so runner is busy (processing === true)
    r.sendFrame({ type: 'prompt', text: 'slow-turn', turnId: 't-slow-1' });
    await waitFor(() => r.h.stdout.includes('working...'));

    // Queue config (/modelpin + /effort) FIRST, then mode (/mode) SECOND while busy
    r.sendFrame({ type: 'config', requestId: 'cfg-busy-1', model: 'gmodel_latest', effort: 'low' });
    r.sendFrame({ type: 'mode', requestId: 'mode-busy-1', mode: 'acceptEdits' });

    await waitFor(() => {
      const ms = parseOsc777Markers(r.h.stdout);
      return ms.some(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-busy-1' && m.payload.status === 'future_only')
        && ms.some(m => m.kind === 'mode_result' && m.payload.requestId === 'mode-busy-1' && m.payload.status === 'future_only');
    });

    // Wait for slow-turn to finish and both deferred slots to drain
    await waitFor(() => {
      const ms = parseOsc777Markers(r.h.stdout);
      return ms.some(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-busy-1' && m.payload.deferredFinal === true)
        && ms.some(m => m.kind === 'mode_result' && m.payload.requestId === 'mode-busy-1' && m.payload.deferredFinal === true);
    });

    const markers1 = parseOsc777Markers(r.h.stdout);
    expect(markers1.find(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-busy-1' && m.payload.deferredFinal === true)?.payload)
      .toMatchObject({ status: 'applied', model: 'gmodel_latest', reasoningEffort: 'low', deferredFinal: true });
    expect(markers1.find(m => m.kind === 'mode_result' && m.payload.requestId === 'mode-busy-1' && m.payload.deferredFinal === true)?.payload)
      .toMatchObject({ status: 'applied', mode: 'acceptEdits', observedMode: 'acceptEdits', deferredFinal: true });

    // Confirm no RPC fired while prompt was in flight
    expect(readLog(r.h.log).filter((e: any) => e.type === 'rpc_while_prompt_in_flight')).toEqual([]);

    // Next turn observes BOTH new model/effort AND new mode!
    r.sendFrame({ type: 'prompt', text: 'verify-both-1', turnId: 't-verify-1' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-verify-1'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 't-verify-1')?.payload.content)
      .toBe('reply:verify-both-1|model=gmodel_latest|effort=low|mode=acceptEdits');

    // Now test the REVERSE order while busy: mode FIRST, config SECOND, plus a second mode superseding ONLY the first mode
    r.sendFrame({ type: 'prompt', text: 'slow-turn', turnId: 't-slow-2' });
    await waitFor(() => (r.h.stdout.match(/working\.\.\./g) ?? []).length >= 2);

    r.sendFrame({ type: 'mode', requestId: 'mode-busy-old', mode: 'auto' });
    r.sendFrame({ type: 'config', requestId: 'cfg-busy-2', model: 'ultimate', effort: 'medium' });
    r.sendFrame({ type: 'mode', requestId: 'mode-busy-new', mode: 'dontAsk' });

    await waitFor(() => {
      const ms = parseOsc777Markers(r.h.stdout);
      return ms.some(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-busy-2' && m.payload.deferredFinal === true)
        && ms.some(m => m.kind === 'mode_result' && m.payload.requestId === 'mode-busy-new' && m.payload.deferredFinal === true);
    });

    const markers2 = parseOsc777Markers(r.h.stdout);
    expect(markers2.find(m => m.kind === 'mode_result' && m.payload.requestId === 'mode-busy-old' && m.payload.deferredFinal === true)?.payload)
      .toMatchObject({ status: 'superseded', deferredFinal: true });
    expect(markers2.find(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-busy-2' && m.payload.deferredFinal === true)?.payload)
      .toMatchObject({ status: 'applied', model: 'ultimate', reasoningEffort: 'medium', deferredFinal: true });
    expect(markers2.find(m => m.kind === 'mode_result' && m.payload.requestId === 'mode-busy-new' && m.payload.deferredFinal === true)?.payload)
      .toMatchObject({ status: 'applied', mode: 'dontAsk', observedMode: 'dontAsk', deferredFinal: true });

    r.sendFrame({ type: 'prompt', text: 'verify-both-2', turnId: 't-verify-2' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-verify-2'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 't-verify-2')?.payload.content)
      .toBe('reply:verify-both-2|model=ultimate|effort=medium|mode=dontAsk');
  });

  it('defers cold mode switch without spawning ACP, cancels cleanly, and rolls back previousModeId on late cancel', async () => {
    const r = startRunner(['--permission-mode', 'default']);
    await waitFor(() => r.h.stdout.includes('Qoder CLI runner ready'));

    // Cold mode switch -> future_only, zero ACP spawns
    r.sendFrame({ type: 'mode', requestId: 'cold-cancel-me', mode: 'yolo' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'mode_result' && m.payload.requestId === 'cold-cancel-me'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'mode_result' && m.payload.requestId === 'cold-cancel-me')?.payload)
      .toMatchObject({ status: 'future_only', mode: 'yolo' });
    expect(readLog(r.h.log).filter((e: any) => e.type === 'spawn')).toHaveLength(0);

    // Cancel before any turn runs -> settled as error, next turn stays in default
    r.sendFrame({ type: 'cancel_config', requestId: 'cold-cancel-me' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(
      m => m.kind === 'mode_result' && m.payload.requestId === 'cold-cancel-me' && m.payload.deferredFinal === true,
    ));
    expect(parseOsc777Markers(r.h.stdout).find(
      m => m.kind === 'mode_result' && m.payload.requestId === 'cold-cancel-me' && m.payload.deferredFinal === true,
    )?.payload).toMatchObject({ status: 'error', deferredFinal: true });

    r.sendFrame({ type: 'prompt', text: 'after-cold-cancel', turnId: 't-cold' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-cold'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 't-cold')?.payload.content)
      .toBe('reply:after-cold-cancel|model=ultimate|effort=xhigh|mode=default');

    // Warm switch to acceptEdits, then cancel_config triggers rollback to previousModeId ('default')
    r.sendFrame({ type: 'mode', requestId: 'warm-rollback', mode: 'acceptEdits' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(
      m => m.kind === 'mode_result' && m.payload.requestId === 'warm-rollback' && m.payload.status === 'applied',
    ));
    r.sendFrame({ type: 'cancel_config', requestId: 'warm-rollback' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(
      m => m.kind === 'mode_result' && m.payload.requestId === 'warm-rollback' && m.payload.deferredFinal === true,
    ));
    expect(parseOsc777Markers(r.h.stdout).find(
      m => m.kind === 'mode_result' && m.payload.requestId === 'warm-rollback' && m.payload.deferredFinal === true,
    )?.payload).toMatchObject({
      requestId: 'warm-rollback',
      status: 'error',
      deferredFinal: true,
      rollback: 'succeeded',
      observedMode: 'default',
    });

    r.sendFrame({ type: 'prompt', text: 'after-rollback', turnId: 't-rb' });
    await waitFor(() => parseOsc777Markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-rb'));
    expect(parseOsc777Markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 't-rb')?.payload.content)
      .toBe('reply:after-rollback|model=ultimate|effort=xhigh|mode=default');
  });
});

describe('session-command-gateway & worker.ts qoder_mode IPC', () => {
  it('enforces runtime target fence on qoder_mode in session-command-gateway', () => {
    const rt = { runtimeId: 'rt-1', bindingId: 'b-1', epoch: 1 } as any;
    const other = { runtimeId: 'rt-2', bindingId: 'b-2', epoch: 2 } as any;
    expect(admitSessionCommand('qoder_mode', { version: 2 }, rt)).toEqual({
      allowed: false,
      reason: 'runtime_target_missing',
    });
    expect(admitSessionCommand('qoder_mode', { version: 2, runtime: other }, rt)).toEqual({
      allowed: false,
      reason: 'stale_runtime_target',
    });
    expect(admitSessionCommand('qoder_mode', { version: 2, runtime: rt }, rt)).toEqual({ allowed: true });
  });

  it('bridges qoder_mode frames, mode_result OSC markers, deferred finals, cancel, and exit failure in worker.ts', async () => {
    const sent: any[] = [];
    const written: string[] = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli', adoptMode: false },
      cliAdapter: { runnerFramedInput: true },
      backend: { write: (s: string) => { written.push(s); return true; } },
      isFlushing: false,
      commandLineWritesPending: 0,
      cliRestartInProgress: false,
      pendingQoderEffort: new Map<string, string>(),
      pendingQoderConfig: new Set<string>(),
      pendingQoderMode: new Set<string>(),
      pendingQoderDeferred: new Set<string>(),
      pendingQoderDeferredMode: new Set<string>(),
      send: (msg: any) => sent.push(msg),
    };

    const handleModeIpc = loadWorkerMessageHandler('qoder_mode', scope);
    const handleCancelIpc = loadWorkerMessageHandler('qoder_control_cancel', scope);
    const handleMarker = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker',
      scope,
    );
    const failPending = loadWorkerFunction<(status?: 'error' | 'unavailable') => void>(
      'failPendingQoderControlRequests',
      scope,
    );

    // Send immediate mode request -> writes framed mode input
    await handleModeIpc({ type: 'qoder_mode', requestId: 'wm-1', mode: 'acceptEdits' });
    expect(scope.pendingQoderMode.has('wm-1')).toBe(true);
    const decoded = JSON.parse(Buffer.from(written[0]!.split(':').at(-1)!.trim(), 'base64').toString('utf8'));
    expect(decoded).toEqual({ type: 'mode', requestId: 'wm-1', mode: 'acceptEdits' });

    // Receive immediate applied marker
    expect(await handleMarker('mode_result', {
      requestId: 'wm-1', status: 'applied', mode: 'acceptEdits', observedMode: 'acceptEdits',
    })).toBe(true);
    expect(scope.pendingQoderMode.has('wm-1')).toBe(false);
    expect(sent.at(-1)).toEqual({
      type: 'qoder_mode_result', requestId: 'wm-1', status: 'applied', mode: 'acceptEdits', observedMode: 'acceptEdits',
    });

    // Deferred flow -> future_only moves id to pendingQoderDeferredMode; exit settles it as deferredFinal error
    await handleModeIpc({ type: 'qoder_mode', requestId: 'wm-2', mode: 'auto' });
    expect(await handleMarker('mode_result', { requestId: 'wm-2', status: 'future_only', mode: 'auto' })).toBe(true);
    expect(scope.pendingQoderMode.has('wm-2')).toBe(false);
    expect(scope.pendingQoderDeferredMode.has('wm-2')).toBe(true);
    failPending('error');
    expect(scope.pendingQoderDeferredMode.size).toBe(0);
    expect(sent.at(-1)).toMatchObject({
      type: 'qoder_mode_result', requestId: 'wm-2', status: 'error', deferredFinal: true,
    });

    // Cancel clears both pendingQoderMode and pendingQoderDeferredMode
    scope.pendingQoderMode.add('wm-3');
    scope.pendingQoderDeferredMode.add('wm-3');
    await handleCancelIpc({ type: 'qoder_control_cancel', requestId: 'wm-3' });
    expect(scope.pendingQoderMode.has('wm-3')).toBe(false);
    expect(scope.pendingQoderDeferredMode.has('wm-3')).toBe(false);
  });
});

describe('worker-pool updateQoderMode, persistence, SSE sync, /mode command & /status display', () => {
  const app = 'qoder-mode-app';
  let dataDir: string;
  let prevDataDir: string;
  let bot: Record<string, any>;

  beforeEach(() => {
    dataDir = makeTempDir('qoder-mode-pool-');
    prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    store.init(app);
    __testOnly_resetRestartCoordinator();
    bot = { cliId: 'qodercli', model: 'ultimate', allowedUsers: ['ou_owner'], disableCliBypass: false };
    vi.spyOn(registry, 'getBot').mockImplementation(() => ({ config: bot, allowedUsers: ['ou_owner'] }) as any);
    vi.spyOn(dispatcher, 'canOperate').mockReturnValue(true);
  });

  afterEach(() => {
    __testOnly_resetRestartCoordinator();
    setActiveSessionsRegistry(undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
    config.session.dataDir = prevDataDir;
    store.init(app);
  });

  function makeQoderSession(overrides: {
    disableCliBypass?: boolean;
    qoderMode?: QoderAcpModeId;
    activeRuntimeMode?: string;
    adoptMode?: boolean;
    backendType?: string;
  } = {}) {
    const rootId = `om_${crypto.randomUUID()}`;
    const s = store.createSession('oc_chat', rootId, 'topic');
    Object.assign(s, {
      larkAppId: app,
      cliId: 'qodercli',
      cliSessionId: 'qoder-native-mode-1',
      model: 'ultimate',
      backendType: overrides.backendType ?? 'pty',
      agentFrozen: true,
      workerGeneration: 1,
      ...(overrides.qoderMode ? { qoderMode: overrides.qoderMode } : {}),
    });
    store.updateSession(s);
    const worker: any = Object.assign(new EventEmitter(), {
      killed: false,
      send: vi.fn(),
      kill: vi.fn(),
    });
    const ds: any = {
      session: s,
      worker,
      workerReady: true,
      cliReady: true,
      workerGeneration: 1,
      spawnedAt: Date.now() - 5_000,
      lastMessageAt: Date.now() - 1_000,
      cliVersion: '1.1.104',
      activeModel: 'ultimate',
      activeRuntimeMode: overrides.activeRuntimeMode,
      initConfig: {
        cliId: 'qodercli',
        backendType: overrides.backendType ?? 'pty',
        model: 'ultimate',
        ...(overrides.disableCliBypass !== undefined ? { disableCliBypass: overrides.disableCliBypass } : {}),
        ...(overrides.adoptMode ? { adoptMode: true } : {}),
      },
      larkAppId: app,
      chatId: 'oc_chat',
      lastScreenStatus: 'idle',
      hasHistory: true,
    };
    return { ds, worker, rootId };
  }

  function attachQoderRestartHandler(overrides: Parameters<typeof makeQoderSession>[0] = {}) {
    const { ds, worker, rootId } = makeQoderSession(overrides);
    worker.connected = true;
    worker.pid = 12345;
    worker.stdout = new EventEmitter();
    worker.stderr = new EventEmitter();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);
    setActiveSessionsRegistry(new Map([[sessionKey(rootId, app), ds]]));
    __testOnly_setupWorkerHandlers(ds, worker);
    if (overrides.activeRuntimeMode !== undefined) ds.activeRuntimeMode = overrides.activeRuntimeMode;
    return { ds, worker, rootId };
  }

  function runQoderRestartSequence(worker: any, ds: any, cliGeneration: number) {
    const attempt = requestSessionRestart(ds, { source: 'slash', notify: vi.fn() })!;
    expect(attempt.joined).toBe(false);
    expect(ds.workerReady).toBe(false);
    expect(ds.cliReady).toBe(false);
    worker.emit('message', { type: 'prompt_ready', cliGeneration });
    expect(ds.cliReady).toBe(true);
    expect(ds.workerReady).toBe(false);
    worker.emit('message', {
      type: 'restart_result', attemptId: attempt.attemptId, status: 'succeeded', category: 'prompt_ready',
    });
    return attempt;
  }

  it('registers /mode strictly for qodercli in command-schema and command-router', () => {
    expect(commandSpec('/mode')).toMatchObject({ cliId: 'qodercli', sessionPolicy: 'existingOnly' });
    expect(commandCliIdMatches(commandSpec('/mode')!.cliId!, 'qodercli')).toBe(true);
    expect(commandCliIdMatches(commandSpec('/mode')!.cliId!, 'claude-code')).toBe(false);
    expect(commandCliIdMatches(commandSpec('/mode')!.cliId!, 'codex')).toBe(false);
    expect(DAEMON_COMMANDS.has('/mode')).toBe(false);

    expect(classifySlash({
      text: '/mode acceptEdits',
      cliId: 'qodercli',
      phase: 'ready',
      entry: 'thread',
      passthrough: new Set(),
      coldStartPassthrough: new Set(),
    }).kind).toBe('daemon');
    expect(classifySlash({
      text: '/mode acceptEdits',
      cliId: 'claude-code',
      phase: 'ready',
      entry: 'thread',
      passthrough: new Set(),
      coldStartPassthrough: new Set(),
    }).kind).not.toBe('daemon');
  });

  it('updateQoderMode persists Session.qoderMode, updates activeRuntimeMode, emits SSE session.update, and restores on restart (respecting disableCliBypass)', async () => {
    const { ds, worker } = makeQoderSession({ activeRuntimeMode: 'default' });
    const sseEvents: any[] = [];
    const unsubscribe = dashboardEventBus.subscribe(evt => sseEvents.push(evt));
    try {
      const pending = updateQoderMode(ds, 'acceptEdits', 2_000);
      expect(isSessionEffortChangeInFlight(ds)).toBe(true);
      const sent = worker.send.mock.calls.at(-1)?.[0];
      expect(sent).toMatchObject({ type: 'qoder_mode', mode: 'acceptEdits' });

      worker.emit('message', {
        type: 'qoder_mode_result',
        requestId: sent.requestId,
        status: 'applied',
        mode: 'acceptEdits',
        observedMode: 'acceptEdits',
      });
      expect(await pending).toMatchObject({ status: 'applied', mode: 'acceptEdits' });
      expect(isSessionEffortChangeInFlight(ds)).toBe(false);
      expect(ds.session.qoderMode).toBe('acceptEdits');
      expect(store.getSessionFresh(ds.session.sessionId)?.qoderMode).toBe('acceptEdits');
      expect(ds.activeRuntimeMode).toBe('acceptEdits');
      expect(sseEvents).toContainEqual({
        type: 'session.update',
        body: { sessionId: ds.session.sessionId, patch: { runtimeMode: 'acceptEdits' } },
      });

      // Simulated restart: fresh worker restores persisted 'acceptEdits' once per cliGeneration
      const worker2: any = Object.assign(new EventEmitter(), { killed: false, send: vi.fn(), kill: vi.fn() });
      ds.worker = worker2;
      ds.workerGeneration = 2;
      ds.activeRuntimeMode = undefined;
      worker2.send.mockImplementation((msg: any) => {
        if (msg.type === 'qoder_mode') {
          queueMicrotask(() => worker2.emit('message', {
            type: 'qoder_mode_result', requestId: msg.requestId, status: 'future_only', mode: msg.mode,
          }));
        }
      });
      const restored = await restorePersistedQoderModeIfNeeded(ds, bot, worker2, 2, 1);
      expect(restored).toMatchObject({ status: 'future_only', mode: 'acceptEdits' });
      expect(worker2.send).toHaveBeenCalledTimes(1);
      // Same cliGeneration does not re-send
      expect(await restorePersistedQoderModeIfNeeded(ds, bot, worker2, 2, 1)).toBeUndefined();
      expect(worker2.send).toHaveBeenCalledTimes(1);

      // Restart with persisted 'yolo' when disableCliBypass === true MUST NOT restore 'yolo'
      ds.session.qoderMode = 'yolo';
      store.updateSession(ds.session);
      bot.disableCliBypass = true;
      const worker3: any = Object.assign(new EventEmitter(), { killed: false, send: vi.fn(), kill: vi.fn() });
      ds.worker = worker3;
      ds.workerGeneration = 3;
      ds.activeRuntimeMode = undefined;
      expect(await restorePersistedQoderModeIfNeeded(ds, bot, worker3, 3, 1)).toBeUndefined();
      expect(worker3.send).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('restores the persisted mode after the real in-place restart prompt_ready -> restart_result order', async () => {
    const { ds, worker, rootId } = makeQoderSession({ qoderMode: 'acceptEdits' });
    worker.connected = true;
    worker.pid = 12345;
    worker.stdout = new EventEmitter();
    worker.stderr = new EventEmitter();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);
    setActiveSessionsRegistry(new Map([[sessionKey(rootId, app), ds]]));
    try {
      __testOnly_setupWorkerHandlers(ds, worker);
      const attempt = requestSessionRestart(ds, { source: 'slash', notify: vi.fn() })!;
      expect(attempt.joined).toBe(false);
      expect(ds.workerReady).toBe(false);
      expect(ds.cliReady).toBe(false);

      const modeRequests: any[] = [];
      worker.send.mockImplementation((msg: any) => {
        if (msg.type !== 'qoder_mode') return;
        modeRequests.push(msg);
        queueMicrotask(() => worker.emit('message', {
          type: 'qoder_mode_result',
          requestId: msg.requestId,
          status: 'applied',
          mode: msg.mode,
          observedMode: msg.mode,
        }));
      });

      // This is the worker's real markPromptReady() order: prompt_ready first,
      // then the attempt-correlated success receipt which lifts workerReady.
      worker.emit('message', { type: 'prompt_ready', cliGeneration: 7 });
      expect(ds.cliReady).toBe(true);
      expect(ds.workerReady).toBe(false);
      worker.emit('message', {
        type: 'restart_result', attemptId: attempt.attemptId, status: 'succeeded', category: 'prompt_ready',
      });

      await vi.waitFor(() => expect(modeRequests).toHaveLength(1));
      expect(modeRequests[0]).toMatchObject({ type: 'qoder_mode', mode: 'acceptEdits' });
      await vi.waitFor(() => expect(ds.activeRuntimeMode).toBe('acceptEdits'));
      expect(ds.workerReady).toBe(true);
      expect(store.getSessionFresh(ds.session.sessionId)?.qoderMode).toBe('acceptEdits');

      // A duplicate ready for the same CLI generation must not reapply it.
      worker.emit('message', { type: 'prompt_ready', cliGeneration: 7 });
      await new Promise(resolve => queueMicrotask(resolve));
      expect(modeRequests).toHaveLength(1);
    } finally {
      setActiveSessionsRegistry(undefined);
    }
  });

  it('advances the durable qoderStartupMode at the accepted /restart commit point', () => {
    bot.qoderPermissionMode = 'acceptEdits';
    const { ds, worker, rootId } = makeQoderSession();
    // A stale durable stamp from an earlier unsafe/yolo adoption.
    ds.session.qoderStartupMode = 'yolo';
    store.updateSession(ds.session);
    worker.connected = true;
    worker.pid = 12345;
    worker.stdout = new EventEmitter();
    worker.stderr = new EventEmitter();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);
    setActiveSessionsRegistry(new Map([[sessionKey(rootId, app), ds]]));
    try {
      __testOnly_setupWorkerHandlers(ds, worker);
      const attempt = requestSessionRestart(ds, { source: 'slash', notify: vi.fn() })!;
      expect(attempt.joined).toBe(false);

      const restartCall = worker.send.mock.calls
        .map(call => call[0])
        .find((msg: any) => msg?.type === 'restart');
      expect(restartCall).toMatchObject({ qoderPermissionMode: 'acceptEdits' });
      // In-memory stamp advanced at the accepted send...
      expect(ds.session.qoderStartupMode).toBe('acceptEdits');
      // ...and durably persisted to the real SQLite session row.
      expect(store.getSessionFresh(ds.session.sessionId)?.qoderStartupMode).toBe('acceptEdits');
    } finally {
      setActiveSessionsRegistry(undefined);
    }
  });

  it('a failed confirm write never rolls a safer accepted mode back to old yolo', () => {
    bot.qoderPermissionMode = 'acceptEdits';
    const { ds, worker, rootId } = makeQoderSession();
    ds.session.qoderStartupMode = 'yolo';
    store.updateSession(ds.session);
    worker.connected = true; worker.pid = 12345;
    worker.stdout = new EventEmitter(); worker.stderr = new EventEmitter();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1, closeSession: vi.fn(),
    } as any);
    setActiveSessionsRegistry(new Map([[sessionKey(rootId, app), ds]]));
    const realUpdate = store.updateSession.bind(store);
    vi.spyOn(store, 'updateSession').mockImplementation((s: any) => {
      // Fail only the confirm write that promotes confirmed -> acceptEdits.
      if (s && s.qoderStartupMode === 'acceptEdits' && s.qoderStartupModePending === undefined) {
        throw new Error('injected_sqlite_busy');
      }
      return realUpdate(s);
    });
    try {
      __testOnly_setupWorkerHandlers(ds, worker);
      requestSessionRestart(ds, { source: 'slash', notify: vi.fn() })!;
      // In-memory authority stays the safer mode (no yolo rollback).
      expect(ds.session.qoderStartupMode).toBe('acceptEdits');
      // Simulate daemon restart: reload the row from SQLite and drop initConfig.
      const fresh = store.getSessionFresh(ds.session.sessionId)!;
      expect(sessionQoderStartupAuthority({ session: fresh } as any)).toBe('acceptEdits');
    } finally {
      setActiveSessionsRegistry(undefined);
    }
  });

  it('send()===false backpressure still commits the accepted safer mode', () => {
    bot.qoderPermissionMode = 'acceptEdits';
    const { ds, worker, rootId } = makeQoderSession();
    ds.session.qoderStartupMode = 'yolo';
    store.updateSession(ds.session);
    worker.connected = true; worker.pid = 12345;
    worker.stdout = new EventEmitter(); worker.stderr = new EventEmitter();
    worker.send.mockImplementation(() => false); // backpressure, not rejection
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1, closeSession: vi.fn(),
    } as any);
    setActiveSessionsRegistry(new Map([[sessionKey(rootId, app), ds]]));
    try {
      __testOnly_setupWorkerHandlers(ds, worker);
      requestSessionRestart(ds, { source: 'slash', notify: vi.fn() })!;
      expect(ds.session.qoderStartupMode).toBe('acceptEdits');
      const fresh = store.getSessionFresh(ds.session.sessionId)!;
      expect(fresh.qoderStartupMode).toBe('acceptEdits');
      expect(sessionQoderStartupAuthority({ session: fresh } as any)).toBe('acceptEdits');
    } finally {
      setActiveSessionsRegistry(undefined);
    }
  });

  it('aborts the restart send when the mandatory durable pending write fails', () => {
    bot.qoderPermissionMode = 'acceptEdits';
    const { ds, worker, rootId } = makeQoderSession();
    ds.session.qoderStartupMode = 'yolo';
    store.updateSession(ds.session);
    worker.connected = true; worker.pid = 12345;
    worker.stdout = new EventEmitter(); worker.stderr = new EventEmitter();
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'), getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1, closeSession: vi.fn(),
    } as any);
    setActiveSessionsRegistry(new Map([[sessionKey(rootId, app), ds]]));
    const realUpdate = store.updateSession.bind(store);
    vi.spyOn(store, 'updateSession').mockImplementation((s: any) => {
      // Fail the stage write once the acceptEdits intent is present.
      if (Array.isArray(s?.qoderStartupModeIntents)
        && s.qoderStartupModeIntents.some((i: any) => i.mode === 'acceptEdits')) {
        throw new Error('injected_disk_full');
      }
      return realUpdate(s);
    });
    try {
      __testOnly_setupWorkerHandlers(ds, worker);
      requestSessionRestart(ds, { source: 'slash', notify: vi.fn() })!;
      const restartCalls = worker.send.mock.calls
        .map(call => call[0])
        .filter((msg: any) => msg?.type === 'restart');
      // Mandatory stage failed: the mode-bearing restart must never be sent.
      expect(restartCalls).toHaveLength(0);
      // Intent/counter rolled back; the durable authority stays the old row.
      expect(ds.session.qoderStartupModeIntents ?? []).toEqual([]);
      const fresh = store.getSessionFresh(ds.session.sessionId)!;
      expect(fresh.qoderStartupMode).toBe('yolo');
      expect(fresh.qoderStartupModePending).toBeUndefined();
    } finally {
      setActiveSessionsRegistry(undefined);
    }
  });

  it('keeps overlapping intents across a SQLite reload and settles the older token', () => {
    const { ds } = makeQoderSession();
    ds.session.qoderStartupMode = 'yolo';
    store.updateSession(ds.session);
    const safeId = stageQoderStartupModeIntent(ds, 'acceptEdits');
    const looseId = stageQoderStartupModeIntent(ds, 'yolo');
    // The newer permissive operation is provably never sent.
    discardQoderStartupModeIntent(ds, looseId);

    // Simulate daemon restart: reload the row from SQLite.
    const reloaded = store.getSessionFresh(ds.session.sessionId)!;
    expect(reloaded.qoderStartupModeIntents?.map(i => i.id)).toEqual([safeId]);
    expect(sessionQoderStartupAuthority({ session: reloaded } as any)).toBe('acceptEdits');

    // The older safe init's late receipt settles by its own token after reload.
    const reloadedDs = { ...ds, session: reloaded } as any;
    confirmAdoptedQoderStartupMode(reloadedDs, 'acceptEdits', safeId);
    const settled = store.getSessionFresh(ds.session.sessionId)!;
    expect(settled.qoderStartupMode).toBe('acceptEdits');
    expect(settled.qoderStartupModeIntents ?? []).toEqual([]);
  });

  it.each(['unavailable', 'error'] as const)('retries an immediate %s restore on the next ready of the same CLI generation', async failureStatus => {
    const { ds, worker } = attachQoderRestartHandler({ qoderMode: 'default', activeRuntimeMode: 'yolo' });
    const modeRequests: any[] = [];
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_mode') return;
      modeRequests.push(msg);
      const failed = modeRequests.length === 1;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_mode_result',
        requestId: msg.requestId,
        status: failed ? failureStatus : 'applied',
        ...(!failed ? { mode: msg.mode, observedMode: msg.mode } : {}),
      }));
    });

    runQoderRestartSequence(worker, ds, 7);
    await vi.waitFor(() => expect(modeRequests).toHaveLength(1));
    await vi.waitFor(() => expect(isSessionEffortChangeInFlight(ds)).toBe(false));
    await new Promise(resolve => queueMicrotask(resolve));
    expect(ds.activeRuntimeMode).toBe('yolo');

    // The failed attempt must not consume the generation's successful-restore
    // dedupe: the next ready is allowed to retry the still-persisted default.
    worker.emit('message', { type: 'prompt_ready', cliGeneration: 7 });
    await vi.waitFor(() => expect(modeRequests).toHaveLength(2));
    await vi.waitFor(() => expect(ds.activeRuntimeMode).toBe('default'));
    expect(modeRequests[1]).toMatchObject({ type: 'qoder_mode', mode: 'default' });

    worker.emit('message', { type: 'prompt_ready', cliGeneration: 7 });
    await new Promise(resolve => queueMicrotask(resolve));
    expect(modeRequests).toHaveLength(2);
  });

  it('allows a same-generation retry after a deferred restore reports a terminal error', async () => {
    const { ds, worker } = attachQoderRestartHandler({ qoderMode: 'default', activeRuntimeMode: 'yolo' });
    const modeRequests: any[] = [];
    worker.send.mockImplementation((msg: any) => {
      if (msg.type !== 'qoder_mode') return;
      modeRequests.push(msg);
      const deferred = modeRequests.length === 1;
      queueMicrotask(() => worker.emit('message', {
        type: 'qoder_mode_result',
        requestId: msg.requestId,
        status: deferred ? 'future_only' : 'applied',
        mode: msg.mode,
        ...(!deferred ? { observedMode: msg.mode } : {}),
      }));
    });

    runQoderRestartSequence(worker, ds, 7);
    await vi.waitFor(() => expect(modeRequests).toHaveLength(1));
    await vi.waitFor(() => expect(isSessionEffortChangeInFlight(ds)).toBe(false));

    // While the runner owns the deferred request, duplicate readiness must not
    // open a competing restore. A terminal failure releases that in-flight gate.
    worker.emit('message', { type: 'prompt_ready', cliGeneration: 7 });
    await new Promise(resolve => queueMicrotask(resolve));
    expect(modeRequests).toHaveLength(1);
    worker.emit('message', {
      type: 'qoder_mode_result', requestId: modeRequests[0].requestId, status: 'error', deferredFinal: true,
    });
    await new Promise(resolve => queueMicrotask(resolve));
    await new Promise(resolve => queueMicrotask(resolve));

    worker.emit('message', { type: 'prompt_ready', cliGeneration: 7 });
    await vi.waitFor(() => expect(modeRequests).toHaveLength(2));
    await vi.waitFor(() => expect(ds.activeRuntimeMode).toBe('default'));
    expect(modeRequests[1]).toMatchObject({ type: 'qoder_mode', mode: 'default' });
  });

  it('enforces operator gate, shared adopt refusal, bare /mode inspection, alias normalization, dual disableCliBypass ceiling, and /status Mode display', async () => {
    const { ds, worker, rootId } = makeQoderSession({ activeRuntimeMode: 'default' });
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, app), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
      getActiveCount: () => 1,
    };

    // 1) Operator auth gate
    vi.spyOn(dispatcher, 'canOperate').mockReturnValueOnce(false);
    await handleCommand('/mode', rootId, {
      messageId: 'm-unauth', senderId: 'ou_stranger', content: '/mode acceptEdits', msgType: 'text',
    } as any, deps, app);
    expect(worker.send).not.toHaveBeenCalled();
    expect(replies.at(-1)).toMatch(/allowedUsers|权限|authorized|operator/i);

    // 2) Bare /mode inspection
    await handleCommand('/mode', rootId, {
      messageId: 'm-bare', senderId: 'ou_owner', content: '/mode', msgType: 'text',
    } as any, deps, app);
    expect(replies.at(-1)).toContain('default');
    expect(replies.at(-1)).toContain('acceptEdits');
    expect(replies.at(-1)).toContain('dontAsk');
    expect(replies.at(-1)).toContain('yolo');
    expect(worker.send).not.toHaveBeenCalled();

    // 3) Alias normalization: accept_edits -> acceptEdits, dont_ask -> dontAsk
    worker.send.mockImplementation((msg: any) => {
      if (msg.type === 'qoder_mode') {
        queueMicrotask(() => worker.emit('message', {
          type: 'qoder_mode_result',
          requestId: msg.requestId,
          status: 'applied',
          mode: msg.mode,
          observedMode: msg.mode,
        }));
      }
    });
    await handleCommand('/mode', rootId, {
      messageId: 'm-alias-1', senderId: 'ou_owner', content: '/mode accept_edits', msgType: 'text',
    } as any, deps, app);
    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'qoder_mode', mode: 'acceptEdits' }));
    expect(ds.activeRuntimeMode).toBe('acceptEdits');
    expect(ds.session.qoderMode).toBe('acceptEdits');

    await handleCommand('/mode', rootId, {
      messageId: 'm-alias-2', senderId: 'ou_owner', content: '/mode dont_ask', msgType: 'text',
    } as any, deps, app);
    expect(worker.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'qoder_mode', mode: 'dontAsk' }));
    expect(ds.activeRuntimeMode).toBe('dontAsk');

    // 4) /status displays Mode: dontAsk for qodercli
    await handleCommand('/status', rootId, {
      messageId: 'm-status', senderId: 'ou_owner', content: '/status', msgType: 'text',
    } as any, deps, app);
    expect(replies.at(-1)).toContain('Mode: dontAsk');

    // 5) DUAL disableCliBypass CEILING #1: live botCfg.disableCliBypass === true blocks /mode yolo & bypass_permissions
    worker.send.mockClear();
    bot.disableCliBypass = true;
    ds.initConfig.disableCliBypass = false;
    await handleCommand('/mode', rootId, {
      messageId: 'm-yolo-bot', senderId: 'ou_owner', content: '/mode yolo', msgType: 'text',
    } as any, deps, app);
    expect(worker.send).not.toHaveBeenCalled();
    expect(replies.at(-1)).toContain('disableCliBypass');

    await handleCommand('/mode', rootId, {
      messageId: 'm-yolo-bot-alias', senderId: 'ou_owner', content: '/mode bypass_permissions', msgType: 'text',
    } as any, deps, app);
    expect(worker.send).not.toHaveBeenCalled();
    expect(replies.at(-1)).toContain('disableCliBypass');

    // 6) DUAL disableCliBypass CEILING #2: frozen ds.initConfig.disableCliBypass === true blocks /mode yolo even when live botCfg is false!
    bot.disableCliBypass = false;
    ds.initConfig.disableCliBypass = true;
    await handleCommand('/mode', rootId, {
      messageId: 'm-yolo-frozen', senderId: 'ou_owner', content: '/mode yolo', msgType: 'text',
    } as any, deps, app);
    expect(worker.send).not.toHaveBeenCalled();
    expect(replies.at(-1)).toContain('disableCliBypass');

    // 7) Shared adopt refusal
    const adopted = makeQoderSession({ adoptMode: true, activeRuntimeMode: 'default' });
    const adoptReplies: string[] = [];
    await handleCommand('/mode', adopted.rootId, {
      messageId: 'm-adopt', senderId: 'ou_owner', content: '/mode auto', msgType: 'text',
    } as any, {
      activeSessions: new Map([[sessionKey(adopted.rootId, app), adopted.ds]]),
      sessionReply: async (_r: string, text: string) => { adoptReplies.push(text); },
    } as any, app);
    expect(adopted.worker.send).not.toHaveBeenCalled();
    expect(adoptReplies.at(-1)).toMatch(/共享接管|shared session/i);
  });
});

describe('Real qodercli --acp E2E mid-session /mode switching', () => {
  it.skipIf(!realQoder)(
    'switches default -> acceptEdits -> auto -> dontAsk -> yolo on real qodercli --acp with isolated QODER_CONFIG_DIR',
    async () => {
      const workRoot = makeTempDir('qoder-real-mode-e2e-');
      const isolatedConfigDir = join(workRoot, 'qoder-cfg');
      mkdirSync(isolatedConfigDir, { recursive: true });
      // Read-only copy of .auth into isolated QODER_CONFIG_DIR; NEVER writes to ~/.qoder
      cpSync(realQoder!.authDir, join(isolatedConfigDir, '.auth'), { recursive: true });

      const child = spawnTsScript(
        resolve('src/qoder-runner.ts'),
        [
          '--qoder-bin', realQoder!.bin,
          '--cwd', workRoot,
          '--config-dir', isolatedConfigDir,
          '--permission-mode', 'default',
        ],
        {
          env: {
            ...process.env,
            QODER_CONFIG_DIR: isolatedConfigDir,
          },
        },
      ) as ChildProcessWithoutNullStreams;
      children.push(child);

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      const sendFrame = (payload: Record<string, unknown>) => {
        child.stdin.write(`::botmux-qodercli:${Buffer.from(JSON.stringify(payload)).toString('base64')}\n`);
      };

      await waitFor(() => stdout.includes('Qoder CLI runner ready'), 20_000);

      const sequence: QoderAcpModeId[] = ['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo'];
      for (let idx = 0; idx < sequence.length; idx++) {
        const target = sequence[idx]!;
        const reqId = `real-mode-${idx}-${target}`;
        sendFrame({
          type: 'mode',
          requestId: reqId,
          mode: target,
          ...(idx === 0 ? { awaitApply: true } : {}),
        });
        await waitFor(
          () => parseOsc777Markers(stdout).some(m => m.kind === 'mode_result' && m.payload.requestId === reqId),
          25_000,
        );
        const markers = parseOsc777Markers(stdout);
        const result = markers.find(m => m.kind === 'mode_result' && m.payload.requestId === reqId)?.payload;
        expect(result, `stderr=${stderr}`).toMatchObject({
          requestId: reqId,
          status: 'applied',
          mode: target,
          observedMode: target,
        });
        const runtimeModes = markers.filter(m => m.kind === 'runtime').map(m => m.payload.mode);
        expect(runtimeModes.at(-1), `runtime markers=${JSON.stringify(runtimeModes)}`).toBe(target);
      }

      // Invalid snake_case mode rejected without breaking the warm real ACP session
      sendFrame({ type: 'mode', requestId: 'real-mode-invalid', mode: 'accept_edits' });
      await waitFor(
        () => parseOsc777Markers(stdout).some(m => m.kind === 'mode_result' && m.payload.requestId === 'real-mode-invalid'),
        10_000,
      );
      expect(
        parseOsc777Markers(stdout).find(m => m.kind === 'mode_result' && m.payload.requestId === 'real-mode-invalid')?.payload,
      ).toMatchObject({ status: 'invalid' });
    },
    60_000,
  );
});
