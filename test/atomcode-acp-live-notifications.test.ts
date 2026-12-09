import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { __resetSessionUsageCachesForTest } from '../src/core/cost-calculator.js';
import { composeRowFromActive } from '../src/core/dashboard-rows.js';
import { dashboardEventBus, type DashboardEvent } from '../src/core/dashboard-events.js';
import { clearRememberedSessionUsage } from '../src/core/dashboard-usage-patch.js';
import { hasManualSessionTitle } from '../src/core/session-title-content.js';
import {
  __testOnly_setupWorkerHandlers,
  getDaemonSessionUsageSnapshot,
  initWorkerPool,
  publishLiveSessionUsagePatch,
} from '../src/core/worker-pool.js';
import {
  AtomcodeAcpSession,
  normalizeAtomcodeAcpSessionInfoUpdate,
  normalizeAtomcodeAcpUsageUpdate,
  type AtomcodeAcpSessionInfo,
  type AtomcodeAcpUsageUpdate,
} from '../src/services/atomcode-acp.js';
import {
  compactAtomcodeSessionInfo,
  compactAtomcodeUsageUpdate,
  mergeAtomcodeLiveUsage,
  mergeAtomcodeLiveUsageWithRowUsage,
  mergeAtomcodeLiveUsageWithSnapshot,
} from '../src/services/atomcode-live-notifications.js';
import { __resetAtomcodeUsageCacheForTest } from '../src/services/atomcode-usage.js';
import { __resetTranscriptResolverCacheForTest } from '../src/services/transcript-resolver.js';
import { isNativeReasoningEffort, isNativeReasoningEffortForCli } from '../src/services/native-reasoning-observation.js';
import { isCodexReasoningEffort } from '../src/services/codex-reasoning-effort.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';

const FAKE_ATOMCODE_LIVE_ACP = `
import { createInterface } from 'node:readline';

const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

let sessionId = process.env.FAKE_ATOMCODE_SESSION_ID || 'acp-768dcd96-0438-470a-a4f8-557d90bf450b';
let mode = 'bypass';
let model = 'atom-pro';
let effort = 'medium';
let resumeAttempts = 0;

function configOptions() {
  return [
    { id: 'model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'atom-pro', name: 'Atom Pro' }] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'bypass', name: 'Bypass' }, { value: 'build', name: 'Build' }] },
    { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: effort, options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
  ];
}

function emitUpdate(update, targetSid = sessionId) {
  send({ method: 'session/update', params: { sessionId: targetSid, update } });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;

  if (method === 'initialize') {
    const canResume = process.env.FAKE_ATOMCODE_LOAD_ONLY !== '1';
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'atomcode', version: '5.2.9' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            ...(canResume ? { resume: {} } : {}),
            close: {},
          },
        },
      },
    });
    return;
  }

  if (method === 'session/new') {
    if (process.env.FAKE_ATOMCODE_EARLY_META === '1') {
      emitUpdate({ sessionUpdate: 'session_info_update', title: 'Early New Title', updatedAt: '2026-12-08T08:00:00Z' });
      emitUpdate({ sessionUpdate: 'usage_update', used: 1200, size: 128000, cost: { amount: 0.05, currency: 'USD' } });
    }
    send({ id, result: { sessionId, configOptions: configOptions() } });
    return;
  }

  if (method === 'session/resume' || method === 'session/load') {
    const reqSid = params.sessionId;
    if (process.env.FAKE_ATOMCODE_LEASE_RETRY === '1') {
      resumeAttempts += 1;
      sessionId = reqSid;
      if (resumeAttempts === 1) {
        // Rejected lease-contention attempt: pre-commit metadata is buffered and
        // must be discarded together with the buffer before the retry.
        emitUpdate({ sessionUpdate: 'session_info_update', title: 'Stale Busy Title' }, reqSid);
        emitUpdate({ sessionUpdate: 'usage_update', used: 77777, size: 200000 }, reqSid);
        send({ id, error: { code: -32602, message: 'Invalid params', data: 'session is active in another atomcode process; close it before resuming' } });
        return;
      }
      // Retry succeeds with NO early metadata: the rejected attempt's frames must
      // not be replayed from the cleared buffer.
      send({ id, result: { sessionId: reqSid, configOptions: configOptions() } });
      return;
    }
    if (process.env.FAKE_ATOMCODE_RESUME_FAIL_AFTER_META === '1') {
      emitUpdate({ sessionUpdate: 'session_info_update', title: 'Leaked Target Title' }, reqSid);
      emitUpdate({ sessionUpdate: 'usage_update', used: 77777, size: 200000 }, reqSid);
      send({ id, error: { code: -32602, message: 'session not found' } });
      return;
    }
    if (process.env.FAKE_ATOMCODE_RESUME_MISMATCH_AFTER_META === '1') {
      emitUpdate({ sessionUpdate: 'session_info_update', title: 'Mismatched Target Title' }, reqSid);
      emitUpdate({ sessionUpdate: 'usage_update', used: 88888, size: 200000 }, reqSid);
      send({ id, result: { sessionId: 'acp-other-session', configOptions: configOptions() } });
      return;
    }
    sessionId = reqSid;
    if (process.env.FAKE_ATOMCODE_EARLY_META === '1') {
      emitUpdate({ sessionUpdate: 'session_info_update', title: 'Resumed Session Title', updatedAt: '2026-12-08T08:05:00Z' }, reqSid);
      emitUpdate({ sessionUpdate: 'usage_update', used: 4000, size: 100000 }, reqSid);
    }
    send({ id, result: { sessionId: reqSid, configOptions: configOptions() } });
    return;
  }

  if (method === 'session/set_config_option') {
    if (params.configId === 'mode') mode = params.value;
    if (params.configId === 'model') model = params.value;
    if (params.configId === 'reasoning_effort') effort = params.value;
    send({ id, result: { configOptions: configOptions() } });
    return;
  }

  if (method === 'session/close') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    const text = (params.prompt || []).filter(b => b.type === 'text').map(b => b.text).join('\\n');

    if (text === 'non-text-chunks') {
      emitUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'before ' } });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' } });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'resource', resource: { uri: 'file:///demo.txt', text: 'embedded' } } });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'resource_link', uri: 'file:///demo.txt', name: 'demo.txt' } });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' } });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'after' } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text === 'malformed-text-chunk') {
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 12345 } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text === 'malformed-null-content') {
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: null });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text === 'malformed-missing-type') {
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'orphan' } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text === 'live-all') {
      emitUpdate({
        sessionUpdate: 'usage_update',
        used: 25000,
        size: 200000,
        cost: { amount: 0.42, currency: 'USD' },
        credits: 2.5,
      });
      // Exact duplicate should deduplicate in runner
      emitUpdate({
        sessionUpdate: 'usage_update',
        used: 25000,
        size: 200000,
        cost: { amount: 0.42, currency: 'USD' },
        credits: 2.5,
      });
      // size === 0 safe (no NaN)
      emitUpdate({
        sessionUpdate: 'usage_update',
        used: 30000,
        size: 0,
      });
      emitUpdate({
        sessionUpdate: 'session_info_update',
        title: 'Live AtomCode Title',
        updatedAt: '2026-12-08T10:30:00Z',
      });
      // Exact duplicate should deduplicate in runner
      emitUpdate({
        sessionUpdate: 'session_info_update',
        title: 'Live AtomCode Title',
        updatedAt: '2026-12-08T10:30:00Z',
      });
      // Also exercise non-text block inside runner turn
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data: 'AAAA' } });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done-live-all' } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text === 'clear-title') {
      emitUpdate({
        sessionUpdate: 'session_info_update',
        title: null,
      });
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done-clear' } });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo:' + text + ':pid=' + process.pid } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`;

interface ParsedMarker {
  kind: string;
  payload: Record<string, unknown>;
}

function makeFakeExecutable(dir: string, source: string): string {
  const jsPath = join(dir, 'fake-atomcode-live.mjs');
  const binPath = join(dir, 'fake-atomcode-live');
  writeFileSync(jsPath, source);
  const prefix = tsRunnerPrefix();
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  writeFileSync(binPath, `#!/bin/sh\nexec ${[prefix.command, jsPath].map(quote).join(' ')} "$@"\n`);
  chmodSync(binPath, 0o755);
  return binPath;
}

function encodeAtomcodeFrame(payload: unknown): string {
  return `::botmux-atomcode:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}\n`;
}

class AtomcodeRunnerHarness {
  readonly markers: ParsedMarker[] = [];
  readonly decoder = new RunnerControlDecoder();
  stderr = '';

  constructor(readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.on('data', chunk => {
      this.decoder.push(chunk.toString('utf8'), true, body => {
        const idx = body.indexOf(':');
        if (idx <= 0) return;
        const kind = body.slice(0, idx);
        const raw = Buffer.from(body.slice(idx + 1), 'base64').toString('utf8');
        this.markers.push({ kind, payload: JSON.parse(raw) });
      });
    });
    child.stderr.on('data', chunk => {
      this.stderr += chunk.toString('utf8');
    });
  }

  sendTurn(content: string, turnId: string): void {
    this.child.stdin.write(encodeAtomcodeFrame({ type: 'message', content, turnId }));
  }

  async waitForMarker(predicate: (m: ParsedMarker) => boolean, timeoutMs = 10_000): Promise<ParsedMarker> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = this.markers.find(predicate);
      if (found) return found;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for marker; seen=${JSON.stringify(this.markers.map(m => m.kind))}; stderr=${this.stderr}`);
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null) return;
    this.child.stdin.end();
    await new Promise<void>(resolveClose => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL');
        resolveClose();
      }, 3_000);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolveClose();
      });
    });
  }
}

describe('AtomCode ACP — non-text agent_message_chunk resilience and live metadata parsing', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('tolerates non-text agent_message_chunk blocks without killing the turn or warm process, and fails closed on malformed blocks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-atomcode-chunk-'));
    dirs.push(dir);
    const fakeBin = makeFakeExecutable(dir, FAKE_ATOMCODE_LIVE_ACP);

    const session = new AtomcodeAcpSession({
      executable: fakeBin,
      cwd: dir,
      env: { ...process.env },
      permission: 'full',
      idleTimeoutMs: 60_000,
    });
    try {
      const r1 = await session.runTurn({
        content: 'non-text-chunks',
        onUserInput: async () => ({ action: 'cancel' }),
      }, new AbortController().signal);
      expect(r1.content).toBe('before after');

      // Warm ACP process must still be alive and reused across subsequent turns
      const r2 = await session.runTurn({
        content: 'follow-up-1',
        onUserInput: async () => ({ action: 'cancel' }),
      }, new AbortController().signal);
      const r3 = await session.runTurn({
        content: 'follow-up-2',
        onUserInput: async () => ({ action: 'cancel' }),
      }, new AbortController().signal);
      const pid2 = r2.content.match(/pid=(\d+)/)?.[1];
      const pid3 = r3.content.match(/pid=(\d+)/)?.[1];
      expect(pid2).toBeDefined();
      expect(pid3).toBe(pid2);
    } finally {
      await session.close(false);
    }

    // Malformed content blocks must still fail closed with atomcode_acp_message_invalid
    for (const badPrompt of ['malformed-text-chunk', 'malformed-null-content', 'malformed-missing-type']) {
      const badSession = new AtomcodeAcpSession({
        executable: fakeBin,
        cwd: dir,
        env: { ...process.env },
        permission: 'full',
        idleTimeoutMs: 0,
      });
      try {
        await expect(badSession.runTurn({
          content: badPrompt,
          onUserInput: async () => ({ action: 'cancel' }),
        }, new AbortController().signal)).rejects.toThrow(/atomcode_acp_message_invalid/);
      } finally {
        await badSession.close(false);
      }
    }
  }, 15_000);

  it('normalizes usage_update and session_info_update with uint64/size=0 safety and ACP v1 null clears', () => {
    expect(normalizeAtomcodeAcpUsageUpdate({
      used: 50_000,
      size: 200_000,
      cost: { amount: 0.75, currency: 'USD' },
      credits: 1.25,
      inputTokens: 1000,
      outputTokens: 250,
    })).toEqual({
      used: 50_000,
      size: 200_000,
      percentUsed: 25,
      costAmount: 0.75,
      costCurrency: 'USD',
      credits: 1.25,
      inputTokens: 1000,
      outputTokens: 250,
    });

    // size === 0 is valid and must NOT produce NaN percentUsed
    expect(normalizeAtomcodeAcpUsageUpdate({ used: 12_345, size: 0 })).toEqual({
      used: 12_345,
      size: 0,
    });

    // Invalid pair values (floats, negatives, half-pair) drop the pair cleanly
    expect(normalizeAtomcodeAcpUsageUpdate({ used: 10.5, size: 100 })).toBeUndefined();
    expect(normalizeAtomcodeAcpUsageUpdate({ used: -1, size: 100 })).toBeUndefined();
    expect(normalizeAtomcodeAcpUsageUpdate({ used: 10 })).toBeUndefined();
    expect(normalizeAtomcodeAcpUsageUpdate({ used: 10, size: 100.2, cost: { amount: 0.2, currency: 'USD' } })).toEqual({
      costAmount: 0.2,
      costCurrency: 'USD',
    });

    // session_info_update preserves explicit null clear markers
    expect(normalizeAtomcodeAcpSessionInfoUpdate({ title: 'Test\nTitle', updatedAt: '2026-12-08T10:00:00Z' })).toEqual({
      title: 'Test Title',
      updatedAt: '2026-12-08T10:00:00Z',
    });
    expect(normalizeAtomcodeAcpSessionInfoUpdate({ title: null })).toEqual({ title: null });
    expect(normalizeAtomcodeAcpSessionInfoUpdate({ title: 'Keep', updatedAt: null })).toEqual({
      title: 'Keep',
      updatedAt: null,
    });
    expect(normalizeAtomcodeAcpSessionInfoUpdate({ title: '   ' })).toBeUndefined();
  });

  it('commits early handshake metadata only on success and isolates failed session/resume & session/load metadata', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-atomcode-twophase-'));
    dirs.push(dir);
    const fakeBin = makeFakeExecutable(dir, FAKE_ATOMCODE_LIVE_ACP);

    // 1. Successful session/new delivers early pre-response metadata after settle
    const earlyUsages: AtomcodeAcpUsageUpdate[] = [];
    const earlyInfos: AtomcodeAcpSessionInfo[] = [];
    const okSession = new AtomcodeAcpSession({
      executable: fakeBin,
      cwd: dir,
      env: { ...process.env, FAKE_ATOMCODE_EARLY_META: '1' },
      permission: 'full',
      idleTimeoutMs: 0,
      onUsageUpdate: u => earlyUsages.push(u),
      onSessionInfo: i => earlyInfos.push(i),
    });
    try {
      const result = await okSession.runTurn({
        content: 'ping',
        onUserInput: async () => ({ action: 'cancel' }),
      }, new AbortController().signal);
      expect(earlyInfos).toEqual([{ title: 'Early New Title', updatedAt: '2026-12-08T08:00:00Z' }]);
      expect(earlyUsages).toHaveLength(1);
      expect(earlyUsages[0]).toMatchObject({ used: 1200, size: 128000, costAmount: 0.05, costCurrency: 'USD' });
      expect(result.sessionInfo).toEqual({ title: 'Early New Title', updatedAt: '2026-12-08T08:00:00Z' });
      expect(result.latestUsage).toMatchObject({ used: 1200, size: 128000 });
    } finally {
      await okSession.close(false);
    }

    // 2. Failed session/resume MUST NOT leak pre-error usage_update or session_info_update
    for (const extraEnv of [
      { FAKE_ATOMCODE_RESUME_FAIL_AFTER_META: '1' },
      { FAKE_ATOMCODE_RESUME_FAIL_AFTER_META: '1', FAKE_ATOMCODE_LOAD_ONLY: '1' },
      { FAKE_ATOMCODE_RESUME_MISMATCH_AFTER_META: '1' },
    ]) {
      const leakedUsages: AtomcodeAcpUsageUpdate[] = [];
      const leakedInfos: AtomcodeAcpSessionInfo[] = [];
      const failSession = new AtomcodeAcpSession({
        executable: fakeBin,
        cwd: dir,
        env: { ...process.env, ...extraEnv },
        nativeSessionId: 'acp-target-session',
        permission: 'full',
        idleTimeoutMs: 0,
        onUsageUpdate: u => leakedUsages.push(u),
        onSessionInfo: i => leakedInfos.push(i),
      });
      try {
        await expect(failSession.runTurn({
          content: 'ping',
          onUserInput: async () => ({ action: 'cancel' }),
        }, new AbortController().signal)).rejects.toThrow();
        expect(leakedUsages).toEqual([]);
        expect(leakedInfos).toEqual([]);
      } finally {
        await failSession.close(false);
      }
    }
  }, 15_000);

  it('discards pre-commit metadata buffered during a rejected lease-busy resume before the retry succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-atomcode-lease-retry-'));
    dirs.push(dir);
    const fakeBin = makeFakeExecutable(dir, FAKE_ATOMCODE_LIVE_ACP);

    const infos: AtomcodeAcpSessionInfo[] = [];
    const usages: AtomcodeAcpUsageUpdate[] = [];
    const session = new AtomcodeAcpSession({
      executable: fakeBin,
      cwd: dir,
      env: { ...process.env, FAKE_ATOMCODE_LEASE_RETRY: '1' },
      nativeSessionId: 'acp-lease-sid',
      permission: 'full',
      idleTimeoutMs: 0,
      onUsageUpdate: u => usages.push(u),
      onSessionInfo: i => infos.push(i),
    });
    try {
      const result = await session.runTurn({
        content: 'ping',
        onUserInput: async () => ({ action: 'cancel' }),
      }, new AbortController().signal);
      // The lease-busy rejection was retried and the turn completed.
      expect(result.content).toContain('echo:ping');
      // The rejected attempt's stale metadata must never be announced or returned:
      // the buffer clear on lease-busy is what makes this hold.
      expect(infos).toEqual([]);
      expect(usages).toEqual([]);
      expect(result.sessionInfo).toBeUndefined();
      expect(result.latestUsage).toBeUndefined();
    } finally {
      await session.close(false);
    }
  }, 20_000);
});

describe('AtomCode ACP live notifications — pure helpers', () => {
  it('handles usage_update with size > 0, size === 0, credits monotonicity, and cost preservation', () => {
    const sid = 'acp-native-1';
    const u1 = mergeAtomcodeLiveUsage(undefined, sid, {
      used: 50_000,
      size: 200_000,
      credits: 3.25,
      costAmount: 0.5,
      costCurrency: 'USD',
    }, 1000);
    expect(u1?.contextUsage).toEqual({
      usedTokens: 50_000,
      windowTokens: 200_000,
      percentUsed: 25,
      compactions: null,
      measuredAt: 1000,
      source: 'atomcode-acp',
    });
    expect(u1?.credits).toBe(3.25);
    expect(u1?.costAmount).toBe(0.5);
    expect(u1?.costCurrency).toBe('USD');

    // size === 0 and omitted credits must preserve credits and set windowTokens: null
    const u2 = mergeAtomcodeLiveUsage(u1, sid, { used: 65_000, size: 0 }, 2000);
    expect(u2?.contextUsage).toEqual({
      usedTokens: 65_000,
      windowTokens: null,
      compactions: null,
      measuredAt: 2000,
      source: 'atomcode-acp',
    });
    expect(u2?.credits).toBe(3.25);
    expect(u2?.costAmount).toBe(0.5);

    // A later frame reporting a LOWER cumulative credits value must not downgrade
    // the monotonic balance (mutation-pins the Math.max merge).
    const u2b = mergeAtomcodeLiveUsage(u2, sid, { used: 68_000, size: 0, credits: 1.0 }, 2500);
    expect(u2b?.credits).toBe(3.25);
    expect(u2b?.contextUsage?.usedTokens).toBe(68_000);

    // Session switch resets state instead of leaking old session usage
    const u3 = mergeAtomcodeLiveUsage(u2, 'acp-native-2', { used: 1000, size: 100_000 }, 3000);
    expect(u3?.nativeSessionId).toBe('acp-native-2');
    expect(u3?.credits).toBeUndefined();
    expect(u3?.contextUsage?.percentUsed).toBe(1);
  });

  it('merges live ACP usage with disk .index row/snapshot while respecting measurement timestamps', () => {
    const sid = 'acp-native-merge';
    const live = mergeAtomcodeLiveUsage(undefined, sid, { used: 40_000, size: 200_000, credits: 4.0 }, 5000)!;

    // Live newer than .index -> live context wins
    const rowMerged = mergeAtomcodeLiveUsageWithRowUsage(
      {
        contextUsage: {
          usedTokens: 20_000,
          windowTokens: 200_000,
          compactions: null,
          measuredAt: 4000,
          source: 'atomcode-index',
        },
        credits: 6.5,
      },
      live,
      sid,
    );
    expect(rowMerged.contextUsage?.usedTokens).toBe(40_000);
    expect(rowMerged.contextUsage?.source).toBe('atomcode-acp');
    expect(rowMerged.credits).toBe(6.5);

    // Disk .index newer than live -> .index context wins
    const newerDisk = mergeAtomcodeLiveUsageWithRowUsage(
      {
        contextUsage: {
          usedTokens: 55_000,
          windowTokens: 200_000,
          compactions: null,
          measuredAt: 9000,
          source: 'atomcode-index',
        },
      },
      live,
      sid,
    );
    expect(newerDisk.contextUsage?.usedTokens).toBe(55_000);
    expect(newerDisk.contextUsage?.source).toBe('atomcode-index');

    // Snapshot merge respects timestamp and nativeSessionId fence
    const snapMerged = mergeAtomcodeLiveUsageWithSnapshot(
      { context: null, tokens: null, turnTokens: null },
      live,
      sid,
      4000,
    );
    expect(snapMerged.context).toEqual({ usedTokens: 40_000, windowTokens: 200_000, percentUsed: 20 });
    expect(snapMerged.credits).toBe(4.0);

    const mismatchedSnap = mergeAtomcodeLiveUsageWithSnapshot(
      { context: null, tokens: null, turnTokens: null },
      live,
      'acp-other-id',
      4000,
    );
    expect(mismatchedSnap.context).toBeNull();
  });

  it('compacts payloads, rejects malformed values, and preserves ACP v1 null clears', () => {
    expect(compactAtomcodeUsageUpdate({ used: -1, size: 100 })).toBeUndefined();
    expect(compactAtomcodeUsageUpdate({ used: 10 })).toBeUndefined();
    expect(compactAtomcodeUsageUpdate({ percentUsed: 101 })).toBeUndefined();
    expect(compactAtomcodeUsageUpdate({ costAmount: 1 })).toBeUndefined();
    expect(compactAtomcodeSessionInfo({})).toBeUndefined();

    expect(compactAtomcodeSessionInfo({ title: null })).toEqual({ title: null });
    expect(compactAtomcodeSessionInfo({ title: 'ok', updatedAt: null })).toEqual({ title: 'ok', updatedAt: null });
    expect(compactAtomcodeSessionInfo({ title: 'bad\x07title' })).toEqual({ title: 'badtitle' });
    expect(compactAtomcodeUsageUpdate({ used: 10, size: 100 })).toMatchObject({ used: 10, size: 100, percentUsed: 10 });
  });
});

describe('AtomCode runner live notifications -> OSC markers', () => {
  const dirs: string[] = [];
  const harnesses: AtomcodeRunnerHarness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) await harnesses.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('emits deduplicated usage_update and session_info markers (including size=0 & null clear) and tolerates non-text chunks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-atomcode-runner-live-'));
    dirs.push(dir);
    const fakeBin = makeFakeExecutable(dir, FAKE_ATOMCODE_LIVE_ACP);
    const runnerPath = resolve('src/atomcode-runner.ts');

    const child = spawnTsScript(runnerPath, [
      '--atomcode-bin', fakeBin,
      '--cwd', dir,
      '--permission', 'full',
    ]);
    const harness = new AtomcodeRunnerHarness(child);
    harnesses.push(harness);

    harness.sendTurn('live-all', 'turn-1');
    const final1 = await harness.waitForMarker(m => m.kind === 'final' && m.payload.turnId === 'turn-1');
    expect(final1.payload.errorCode).toBeUndefined();
    expect(final1.payload.content).toBe('done-live-all');

    const expectedSid = 'acp-768dcd96-0438-470a-a4f8-557d90bf450b';
    const usageMarkers = harness.markers.filter(m => m.kind === 'usage_update');
    expect(usageMarkers).toHaveLength(2);
    expect(usageMarkers[0].payload).toMatchObject({
      threadId: expectedSid,
      used: 25000,
      size: 200000,
      percentUsed: 12.5,
      costAmount: 0.42,
      costCurrency: 'USD',
      credits: 2.5,
    });
    expect(usageMarkers[1].payload).toMatchObject({
      threadId: expectedSid,
      used: 30000,
      size: 0,
    });
    expect(usageMarkers[1].payload.percentUsed).toBeUndefined();

    const infoMarkers = harness.markers.filter(m => m.kind === 'session_info');
    expect(infoMarkers).toHaveLength(1);
    expect(infoMarkers[0].payload).toEqual({
      threadId: expectedSid,
      title: 'Live AtomCode Title',
      updatedAt: '2026-12-08T10:30:00Z',
    });

    // Turn 2: explicit ACP v1 title null clear
    harness.sendTurn('clear-title', 'turn-2');
    await harness.waitForMarker(m => m.kind === 'final' && m.payload.turnId === 'turn-2');

    const infoAfterClear = harness.markers.filter(m => m.kind === 'session_info');
    expect(infoAfterClear).toHaveLength(2);
    expect(infoAfterClear[1].payload).toEqual({
      threadId: expectedSid,
      title: null,
      updatedAt: '2026-12-08T10:30:00Z',
    });
  }, 15_000);
});

describe('Worker handleTrustedCodexAppMarker for AtomCode live notifications', () => {
  function createWorkerScope() {
    const sent: any[] = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'atomcode', cliSessionId: 'acp-atom-sid-1' },
      cliAdapter: { runnerFramedInput: true },
      isNativeReasoningEffort,
      isNativeReasoningEffortForCli,
      isCodexReasoningEffort,
      atomcodeControlRequests: new Map(),
      traexAutoModelRuntimeEligible: () => false,
      traexAutoModelSwitching: false,
      traexAutoModelController: undefined,
      deliveredPluginSkillCatalogFingerprint: undefined,
      activeRuntimePublished: false,
      publishedActiveRuntime: {},
      publishedActiveRuntimeSeeded: false,
      publishedAutoModelVariant: undefined,
      publishedAutoModelStateKey: undefined,
      send: (msg: any) => sent.push(msg),
    };
    scope.publishActiveRuntime = loadWorkerFunction('publishActiveRuntime', scope);
    const handle = loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
      'handleTrustedCodexAppMarker',
      scope,
    );
    return { scope, sent, handle };
  }

  it('validates and forwards AtomCode usage_update and session_info markers fail-closed', async () => {
    const { sent, handle } = createWorkerScope();

    // Valid usage_update
    expect(await handle('usage_update', {
      threadId: 'acp-atom-sid-1',
      used: 12_000,
      size: 200_000,
      percentUsed: 6,
      costAmount: 0.15,
      costCurrency: 'USD',
      credits: 1.5,
    })).toBe(true);
    expect(sent[0]).toEqual({
      type: 'atomcode_usage_update',
      nativeSessionId: 'acp-atom-sid-1',
      usage: {
        used: 12_000,
        size: 200_000,
        percentUsed: 6,
        costAmount: 0.15,
        costCurrency: 'USD',
        credits: 1.5,
      },
    });

    // Valid size === 0 usage_update
    expect(await handle('usage_update', {
      threadId: 'acp-atom-sid-1',
      used: 5_000,
      size: 0,
    })).toBe(true);
    expect(sent[1]).toEqual({
      type: 'atomcode_usage_update',
      nativeSessionId: 'acp-atom-sid-1',
      usage: { used: 5_000, size: 0 },
    });

    // Invalid usage_update payloads fail closed
    expect(await handle('usage_update', { threadId: 'wrong-sid', used: 10, size: 100 })).toBe(false);
    expect(await handle('usage_update', { threadId: 'acp-atom-sid-1', used: 10 })).toBe(false);
    expect(await handle('usage_update', { threadId: 'acp-atom-sid-1', used: -1, size: 100 })).toBe(false);
    expect(await handle('usage_update', { threadId: 'acp-atom-sid-1', percentUsed: 101 })).toBe(false);
    expect(await handle('usage_update', { threadId: 'acp-atom-sid-1', costAmount: 1 })).toBe(false);
    expect(await handle('usage_update', { threadId: 'acp-atom-sid-1' })).toBe(false);

    // Valid session_info set and null clear
    expect(await handle('session_info', {
      threadId: 'acp-atom-sid-1',
      title: 'Fix live usage',
      updatedAt: '2026-12-08T10:35:00Z',
    })).toBe(true);
    expect(sent[2]).toEqual({
      type: 'atomcode_session_info',
      nativeSessionId: 'acp-atom-sid-1',
      info: { title: 'Fix live usage', updatedAt: '2026-12-08T10:35:00Z' },
    });

    expect(await handle('session_info', {
      threadId: 'acp-atom-sid-1',
      title: null,
    })).toBe(true);
    expect(sent[3]).toEqual({
      type: 'atomcode_session_info',
      nativeSessionId: 'acp-atom-sid-1',
      info: { title: null },
    });

    // Invalid session_info fails closed
    expect(await handle('session_info', { threadId: 'wrong-sid', title: 'Should Drop' })).toBe(false);
    expect(await handle('session_info', { threadId: 'acp-atom-sid-1', title: 'bad\x07title' })).toBe(false);
    expect(await handle('session_info', { threadId: 'acp-atom-sid-1', title: '   ' })).toBe(false);
    expect(await handle('session_info', { threadId: 'acp-atom-sid-1' })).toBe(false);

    expect(sent).toHaveLength(4);
  });
});

describe('WorkerPool live AtomCode notifications -> Dashboard SSE, .index merge, title sync, and rotation cleanup', () => {
  const NATIVE_ID = '768dcd96-0438-470a-a4f8-557d90bf450b';
  const WIRE_ID = `acp-${NATIVE_ID}`;
  const BUCKET = '1df654cc66e2728f';

  let root: string;
  let workDir: string;
  let atomcodeHome: string;
  let prevAtomcodeHome: string | undefined;

  beforeEach(() => {
    prevAtomcodeHome = process.env.ATOMCODE_HOME;
    root = mkdtempSync(join(tmpdir(), 'botmux-pool-atomcode-live-'));
    workDir = join(root, 'workspace');
    atomcodeHome = join(root, 'atomcode-home');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(atomcodeHome, { recursive: true });
    process.env.ATOMCODE_HOME = atomcodeHome;
    __resetSessionUsageCachesForTest();
    __resetAtomcodeUsageCacheForTest();
    __resetTranscriptResolverCacheForTest();
    __testOnly_resetBotRegistry();
    registerBot({
      larkAppId: 'cli_atomcode_live_pool',
      larkAppSecret: '',
      apiOnly: true,
      cliId: 'atomcode',
      allowedUsers: [],
    });
  });

  afterEach(() => {
    if (prevAtomcodeHome === undefined) delete process.env.ATOMCODE_HOME;
    else process.env.ATOMCODE_HOME = prevAtomcodeHome;
    __resetSessionUsageCachesForTest();
    __resetAtomcodeUsageCacheForTest();
    __resetTranscriptResolverCacheForTest();
    __testOnly_resetBotRegistry();
    rmSync(root, { recursive: true, force: true });
  });

  function makeDs(overrides: Record<string, unknown> = {}) {
    const { session: sessionOverrides, ...restOverrides } = overrides;
    const worker = { killed: false, pid: 5252 } as any;
    const ds: any = {
      worker,
      workerGeneration: 1,
      workerReady: true,
      larkAppId: 'cli_atomcode_live_pool',
      chatId: 'oc_test_chat',
      chatType: 'group',
      scope: 'thread',
      workingDir: workDir,
      lastScreenStatus: 'working',
      spawnedAt: Date.now(),
      lastMessageAt: Date.now(),
      ...restOverrides,
      session: {
        sessionId: 'sess-atomcode-live-1',
        larkAppId: 'cli_atomcode_live_pool',
        chatId: 'oc_test_chat',
        rootMessageId: 'om_root_1',
        cliId: 'atomcode',
        cliSessionId: WIRE_ID,
        workerGeneration: 1,
        status: 'active',
        workingDir: workDir,
        title: 'Initial auto title',
        titleSource: 'initial',
        createdAt: new Date().toISOString(),
        lastMessageAt: new Date().toISOString(),
        ...(sessionOverrides as Record<string, unknown> | undefined),
      },
    };
    return { ds, worker };
  }

  let sharedPoolScope: Record<string, any> | undefined;
  let sharedPoolHandler: ((msg: any) => unknown) | undefined;

  function createPoolHandler(ds: any, worker: any, extraScope: Record<string, unknown> = {}) {
    const nativeTitles: string[] = [];
    const updatedSessions: any[] = [];
    const titlePatches: number[] = [];
    const nextScope: Record<string, any> = {
      ds,
      worker,
      workerGeneration: ds.workerGeneration,
      effectiveCliId: 'atomcode',
      t: 'test',
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      mergeAtomcodeLiveUsage,
      publishLiveSessionUsagePatch,
      hasManualSessionTitle,
      applyNativeTitle: (title: string) => {
        nativeTitles.push(title);
        if (hasManualSessionTitle(ds.session)) return false;
        ds.session.cliAutoTitle = title;
        ds.session.cliTitleNativeSessionId = ds.session.cliSessionId;
        ds.session.nativeSessionTitle = title;
        if (ds.session.titleSource === 'initial' || ds.session.titleSource === 'cli') {
          ds.session.title = title;
          ds.session.titleSource = 'cli';
        }
        return true;
      },
      sessionStore: { updateSession: (s: any) => updatedSessions.push({ ...s }) },
      scheduleStreamingCardTitlePatch: () => { titlePatches.push(Date.now()); return true; },
      isLocalCliOpenReady: () => false,
      isSharedAdoptSession: () => false,
      sharedResumeImportReceiptAuthorized: () => false,
      clearSharedResumeImportIntent: () => undefined,
      restoreSharedResumeImportIntent: () => {},
      noteProjectAssociationChanged: () => {},
      recordOwnershipForDaemonSession: () => {},
      syncAntigravityGroupTitle: () => {},
      managedAuxUiSuppressed: () => false,
      scheduleLocalCliOpenReadinessPatch: () => {},
      cliAutoTitlePoller: { trigger: () => {} },
      ...extraScope,
    };
    if (!sharedPoolScope || !sharedPoolHandler) {
      sharedPoolScope = { ...nextScope };
      sharedPoolHandler = loadWorkerPoolMessageHandlers(
        ['atomcode_usage_update', 'atomcode_session_info', 'cli_session_id'],
        sharedPoolScope,
      );
    } else {
      Object.assign(sharedPoolScope, nextScope);
    }
    const handler = (msg: any) => {
      Object.assign(sharedPoolScope!, nextScope);
      return sharedPoolHandler!(msg);
    };
    return { handler, nativeTitles, updatedSessions, titlePatches };
  }

  it('ingests live atomcode_usage_update before .index flush, emits Dashboard SSE patches, and merges cleanly with disk .index', () => {
    const { ds, worker } = makeDs();
    clearRememberedSessionUsage(ds);
    const { handler } = createPoolHandler(ds, worker);
    const events: DashboardEvent[] = [];
    const unsub = dashboardEventBus.subscribe(evt => events.push(evt));

    try {
      // Mid-turn usage_update BEFORE any .index file exists on disk
      handler({
        type: 'atomcode_usage_update',
        nativeSessionId: WIRE_ID,
        usage: { used: 40_000, size: 200_000, costAmount: 0.3, costCurrency: 'USD' },
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'session.update',
        body: {
          sessionId: 'sess-atomcode-live-1',
          patch: {
            tokenUsage: null,
            contextUsage: {
              usedTokens: 40_000,
              windowTokens: 200_000,
              percentUsed: 20,
              compactions: null,
              source: 'atomcode-acp',
            },
          },
        },
      });

      // Card snapshot sees live ACP usage before .index exists
      const cardSnap = getDaemonSessionUsageSnapshot(ds, 'atomcode', { fresh: false });
      expect(cardSnap.context).toEqual({ usedTokens: 40_000, windowTokens: 200_000, percentUsed: 20 });

      // Duplicate identical update does NOT emit duplicate SSE frame
      handler({
        type: 'atomcode_usage_update',
        nativeSessionId: WIRE_ID,
        usage: { used: 40_000, size: 200_000 },
      });
      expect(events).toHaveLength(1);

      // Follow-up size === 0 sets windowTokens: null cleanly
      handler({
        type: 'atomcode_usage_update',
        nativeSessionId: WIRE_ID,
        usage: { used: 55_000, size: 0 },
      });
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        type: 'session.update',
        body: {
          sessionId: 'sess-atomcode-live-1',
          patch: {
            contextUsage: {
              usedTokens: 55_000,
              windowTokens: null,
              compactions: null,
              source: 'atomcode-acp',
            },
          },
        },
      });

      // Now disk .index flushes with a newer mtime -> composeRowFromActive & card snapshot pick fresher .index context
      const indexDir = join(atomcodeHome, 'sessions', BUCKET);
      mkdirSync(indexDir, { recursive: true });
      const indexPath = join(indexDir, `${NATIVE_ID}.index`);
      writeFileSync(indexPath, JSON.stringify({
        v: 1,
        id: NATIVE_ID,
        working_dir: workDir,
        turn_count: 1,
        turn_stats: [
          {
            turn_id: 1,
            round_count: 1,
            tool_call_count: 0,
            total_tokens: 72_000,
            errored: false,
            used_tokens: 70_000,
            ctx_window: 200_000,
            model_usage: [
              { model: 'atom-pro', input_tokens: 70_000, output_tokens: 2_000, cached_input_tokens: 0, total_tokens: 72_000 },
            ],
          },
        ],
      }));
      const futureTime = new Date(Date.now() + 10_000);
      utimesSync(indexPath, futureTime, futureTime);

      const rowAfterFlush = composeRowFromActive(ds, { fresh: true });
      expect(rowAfterFlush.contextUsage?.usedTokens).toBe(70_000);
      expect(rowAfterFlush.contextUsage?.windowTokens).toBe(200_000);
      expect(rowAfterFlush.contextUsage?.source).toBe('atomcode-index');

      const snapAfterFlush = getDaemonSessionUsageSnapshot(ds, 'atomcode', { fresh: true });
      expect(snapAfterFlush.context).toEqual({ usedTokens: 70_000, windowTokens: 200_000, percentUsed: 35 });
    } finally {
      unsub();
      clearRememberedSessionUsage(ds);
    }
  });

  it('syncs atomcode_session_info title on automatic sessions, supports null clear, and never clobbers manual titles', () => {
    // 1. Automatic session title sync + null clear
    const { ds, worker } = makeDs();
    const { handler, nativeTitles, titlePatches } = createPoolHandler(ds, worker);

    handler({
      type: 'atomcode_session_info',
      nativeSessionId: WIRE_ID,
      info: { title: 'AtomCode Auto Title', updatedAt: '2026-12-08T10:40:00Z' },
    });
    expect(nativeTitles).toEqual(['AtomCode Auto Title']);
    expect(ds.session.title).toBe('AtomCode Auto Title');
    expect(ds.session.cliAutoTitle).toBe('AtomCode Auto Title');

    handler({
      type: 'atomcode_session_info',
      nativeSessionId: WIRE_ID,
      info: { title: null },
    });
    expect(ds.session.cliAutoTitle).toBeUndefined();
    expect(ds.session.nativeSessionTitle).toBeUndefined();
    expect(ds.session.title).toBe('AtomCode Auto Title');
    expect(titlePatches).toHaveLength(1);

    // 2. Manual user title is NEVER clobbered by set OR null clear
    const manual = makeDs({
      session: {
        title: 'User Pinned Topic',
        titleSource: 'user',
        nativeSessionTitleUserDefined: true,
        nativeSessionTitle: 'User Pinned Topic',
      },
    });
    const manualPool = createPoolHandler(manual.ds, manual.worker);
    manualPool.handler({
      type: 'atomcode_session_info',
      nativeSessionId: WIRE_ID,
      info: { title: 'Should Not Clobber' },
    });
    expect(manual.ds.session.title).toBe('User Pinned Topic');
    expect(manual.ds.session.titleSource).toBe('user');

    manualPool.handler({
      type: 'atomcode_session_info',
      nativeSessionId: WIRE_ID,
      info: { title: null },
    });
    expect(manual.ds.session.title).toBe('User Pinned Topic');
    expect(manual.ds.session.nativeSessionTitle).toBe('User Pinned Topic');
    expect(manualPool.titlePatches).toHaveLength(0);

    // 3. Explicit creation title (titleSource: undefined) is NOT clobbered
    const creationTitle = makeDs({
      session: {
        title: 'Explicit Topic Name',
        titleSource: undefined,
      },
    });
    const creationPool = createPoolHandler(creationTitle.ds, creationTitle.worker);
    creationPool.handler({
      type: 'atomcode_session_info',
      nativeSessionId: WIRE_ID,
      info: { title: 'Auto Summary' },
    });
    expect(creationTitle.ds.session.title).toBe('Explicit Topic Name');
    expect(creationTitle.ds.session.cliAutoTitle).toBe('Auto Summary');
  });

  it('fences by worker generation / cliId / nativeSessionId and clears atomcodeLiveUsage on cli_session_id rotation', () => {
    const { ds, worker } = makeDs();
    const { handler, nativeTitles } = createPoolHandler(ds, worker);

    // Positive control
    handler({
      type: 'atomcode_usage_update',
      nativeSessionId: WIRE_ID,
      usage: { used: 100, size: 200 },
    });
    expect(ds.atomcodeLiveUsage?.nativeSessionId).toBe(WIRE_ID);
    expect(ds.atomcodeLiveUsage?.contextUsage?.usedTokens).toBe(100);

    // Mismatched nativeSessionId dropped
    handler({
      type: 'atomcode_usage_update',
      nativeSessionId: 'acp-other-id',
      usage: { used: 999, size: 1000 },
    });
    expect(ds.atomcodeLiveUsage?.contextUsage?.usedTokens).toBe(100);
    handler({
      type: 'atomcode_session_info',
      nativeSessionId: 'acp-other-id',
      info: { title: 'Wrong Session Title' },
    });
    expect(nativeTitles).toEqual([]);

    // Non-atomcode effectiveCliId dropped
    const wrongCliPool = createPoolHandler(ds, worker, { effectiveCliId: 'qodercli' });
    wrongCliPool.handler({
      type: 'atomcode_usage_update',
      nativeSessionId: WIRE_ID,
      usage: { used: 888, size: 1000 },
    });
    expect(ds.atomcodeLiveUsage?.contextUsage?.usedTokens).toBe(100);

    // Stale worker generation dropped
    const stalePool = createPoolHandler(ds, worker, { workerGeneration: 99 });
    stalePool.handler({
      type: 'atomcode_usage_update',
      nativeSessionId: WIRE_ID,
      usage: { used: 777, size: 1000 },
    });
    expect(ds.atomcodeLiveUsage?.contextUsage?.usedTokens).toBe(100);
    stalePool.handler({
      type: 'atomcode_session_info',
      nativeSessionId: WIRE_ID,
      info: { title: 'Stale Worker Title' },
    });
    expect(stalePool.nativeTitles).toEqual([]);

    // Native cli_session_id rotation clears ds.atomcodeLiveUsage cleanly
    handler({
      type: 'cli_session_id',
      cliSessionId: 'acp-rotated-session-2',
    });
    expect(ds.session.cliSessionId).toBe('acp-rotated-session-2');
    expect(ds.atomcodeLiveUsage).toBeUndefined();
  });

  it('clears atomcodeLiveUsage cleanly on worker swap in setupWorkerHandlers', () => {
    const { ds } = makeDs();
    ds.atomcodeLiveUsage = mergeAtomcodeLiveUsage(undefined, WIRE_ID, { used: 33_000, size: 200_000 }, 5000);
    expect(ds.atomcodeLiveUsage?.contextUsage?.usedTokens).toBe(33_000);

    initWorkerPool({
      onWorkerExit: () => {},
      onSessionReply: async () => undefined,
      onSessionError: async () => {},
    } as any);
    const replacementWorker = Object.assign(new EventEmitter(), {
      killed: false,
      pid: 6262,
      send: vi.fn(),
      kill: vi.fn(),
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    ds.worker = replacementWorker;
    ds.workerGeneration = 2;
    ds.session.workerGeneration = 2;
    __testOnly_setupWorkerHandlers(ds, replacementWorker as any, undefined, 2);

    expect(ds.atomcodeLiveUsage).toBeUndefined();
    replacementWorker.removeAllListeners();
  });
});
