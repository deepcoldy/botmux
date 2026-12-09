import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  getDaemonSessionUsageSnapshot,
  publishLiveSessionUsagePatch,
} from '../src/core/worker-pool.js';
import {
  compactQoderSessionInfo,
  compactQoderUsageUpdate,
  mergeQoderLiveUsage,
  mergeQoderLiveUsageWithRowUsage,
  mergeQoderLiveUsageWithSnapshot,
} from '../src/services/qoder-live-notifications.js';
import { qoderProjectSlug } from '../src/services/qoder-usage.js';
import { isNativeReasoningEffort, isNativeReasoningEffortForCli } from '../src/services/native-reasoning-observation.js';
import { isQoderReasoningEffort } from '../src/services/qoder-models.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';

const FAKE_QODER_LIVE_NOTIFICATIONS_ACP = `
import { createInterface } from 'node:readline';

const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

let sessionId = 'qoder-notif-sess-1';
let mode = 'default';
let model = 'qoder-pro';
let effort = 'medium';

const MODES = [
  { id: 'default', name: 'Default' },
  { id: 'yolo', name: 'YOLO' },
];

function configOptions() {
  return [
    { id: 'model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'qoder-pro', name: 'Qoder Pro' }] },
    { id: 'mode', category: 'mode', type: 'select', currentValue: mode, options: MODES.map(m => ({ value: m.id, name: m.name })) },
    { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: effort, options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
  ];
}

function envelope() {
  return {
    sessionId,
    modes: { currentModeId: mode, availableModes: MODES },
    models: { currentModelId: model, availableModels: [{ modelId: model, name: 'Qoder Pro' }] },
    configOptions: configOptions(),
  };
}

function emitUpdate(update) {
  send({ method: 'session/update', params: { sessionId, update } });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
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
  if (method === 'session/set_mode') {
    mode = params.modeId;
    send({ id, result: envelope() });
    return;
  }
  if (method === 'session/set_model') {
    model = params.modelId;
    send({ id, result: envelope() });
    return;
  }
  if (method === 'session/set_config_option') {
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
    if (text === 'live-all') {
      // Mid-turn usage_update (with credits), duplicate usage_update (should dedup), then size=0 update
      emitUpdate({
        sessionUpdate: 'usage_update',
        used: 25000,
        size: 200000,
        cost: { amount: 0.42, currency: 'USD' },
        credits: 2.5,
      });
      emitUpdate({
        sessionUpdate: 'usage_update',
        used: 25000,
        size: 200000,
        cost: { amount: 0.42, currency: 'USD' },
        credits: 2.5,
      });
      emitUpdate({
        sessionUpdate: 'usage_update',
        used: 30000,
        size: 0,
      });
      emitUpdate({
        sessionUpdate: 'session_info_update',
        title: 'Live ACP Title',
        updatedAt: '2026-12-07T18:30:00Z',
      });
      // Duplicate session_info should dedup
      emitUpdate({
        sessionUpdate: 'session_info_update',
        title: 'Live ACP Title',
        updatedAt: '2026-12-07T18:30:00Z',
      });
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
    emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo:' + text } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`;

interface ParsedMarker {
  kind: string;
  payload: Record<string, unknown>;
}

function makeFakeExecutable(dir: string, source: string): string {
  const jsPath = join(dir, 'fake-qoder-live.mjs');
  const binPath = join(dir, 'fake-qoder-live');
  writeFileSync(jsPath, source);
  const prefix = tsRunnerPrefix();
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  writeFileSync(binPath, `#!/bin/sh\nexec ${[prefix.command, jsPath].map(quote).join(' ')} "$@"\n`);
  chmodSync(binPath, 0o755);
  return binPath;
}

function encodeFrame(payload: unknown): string {
  return `::botmux-qodercli:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}\n`;
}

class RunnerHarness {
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

  sendTurn(text: string, turnId: string): void {
    this.child.stdin.write(encodeFrame({ type: 'prompt', text, turnId }));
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

describe('Qoder ACP live notifications — pure helpers', () => {
  it('handles usage_update with size > 0, size === 0, credits monotonicity, and cost preservation', () => {
    const sid = 'qoder-native-1';
    const u1 = mergeQoderLiveUsage(undefined, sid, {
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
      source: 'qoder-acp',
    });
    expect(u1?.credits).toBe(3.25);
    expect(u1?.costAmount).toBe(0.5);
    expect(u1?.costCurrency).toBe('USD');

    // Follow-up update with size === 0 and NO credits must not divide by 0 or overwrite credits with undefined
    const u2 = mergeQoderLiveUsage(u1, sid, { used: 65_000, size: 0 }, 2000);
    expect(u2?.contextUsage).toEqual({
      usedTokens: 65_000,
      windowTokens: null,
      compactions: null,
      measuredAt: 2000,
      source: 'qoder-acp',
    });
    expect(u2?.credits).toBe(3.25);
    expect(u2?.costAmount).toBe(0.5);

    // Lower credits or zero credits must not downgrade monotonic credits
    const u3 = mergeQoderLiveUsage(u2, sid, { used: 0, size: 0, credits: 1.5 }, 3000);
    expect(u3?.credits).toBe(3.25);
    // used=0, size=0 without percentUsed must preserve prior valid contextUsage
    expect(u3?.contextUsage?.usedTokens).toBe(65_000);

    // Explicit percentUsed with size === 0 is preserved
    const u4 = mergeQoderLiveUsage(u3, sid, { used: 0, size: 0, percentUsed: 42.5, credits: 4.75 }, 4000);
    expect(u4?.contextUsage).toEqual({
      usedTokens: 0,
      windowTokens: null,
      percentUsed: 42.5,
      compactions: null,
      measuredAt: 4000,
      source: 'qoder-acp',
    });
    expect(u4?.credits).toBe(4.75);

    // Native session switch resets state instead of leaking old credits/context
    const u5 = mergeQoderLiveUsage(u4, 'qoder-native-2', { used: 1000, size: 100_000 }, 5000);
    expect(u5?.nativeSessionId).toBe('qoder-native-2');
    expect(u5?.credits).toBeUndefined();
    expect(u5?.contextUsage?.percentUsed).toBe(1);
  });

  it('merges live ACP usage with JSONL row/snapshot while preserving JSONL credits monotonicity', () => {
    const sid = 'qoder-native-merge';
    const live = mergeQoderLiveUsage(undefined, sid, { used: 40_000, size: 200_000 }, 5000)!;

    // Live has NO credits; JSONL has valid credits=6.5 -> credits must stay 6.5!
    const rowMerged = mergeQoderLiveUsageWithRowUsage(
      {
        contextUsage: {
          usedTokens: 20_000,
          windowTokens: 200_000,
          compactions: null,
          measuredAt: 4000,
          source: 'qoder-jsonl',
        },
        credits: 6.5,
      },
      live,
      sid,
    );
    expect(rowMerged.contextUsage?.usedTokens).toBe(40_000);
    expect(rowMerged.contextUsage?.source).toBe('qoder-acp');
    expect(rowMerged.credits).toBe(6.5);

    // When JSONL is newer than live, JSONL context wins while higher live credits still win
    const liveWithHigherCredits = mergeQoderLiveUsage(live, sid, { credits: 8.0 }, 5000)!;
    const newerJsonlMerged = mergeQoderLiveUsageWithRowUsage(
      {
        contextUsage: {
          usedTokens: 55_000,
          windowTokens: 200_000,
          compactions: null,
          measuredAt: 9000,
          source: 'qoder-jsonl',
        },
        credits: 7.0,
      },
      liveWithHigherCredits,
      sid,
    );
    expect(newerJsonlMerged.contextUsage?.usedTokens).toBe(55_000);
    expect(newerJsonlMerged.contextUsage?.source).toBe('qoder-jsonl');
    expect(newerJsonlMerged.credits).toBe(8.0);

    // Snapshot merge follows identical rules
    const snapMerged = mergeQoderLiveUsageWithSnapshot(
      { context: null, tokens: null, turnTokens: null, credits: 9.0 },
      liveWithHigherCredits,
      sid,
      4000,
    );
    expect(snapMerged.context).toEqual({ usedTokens: 40_000, windowTokens: 200_000, percentUsed: 20 });
    expect(snapMerged.credits).toBe(9.0);
  });

  it('compacts usage/session_info payloads, rejects malformed fields, and preserves ACP v1 null clears', () => {
    // Compact rejects invalid/empty usage and session info
    expect(compactQoderUsageUpdate({ used: -1, size: 100 })).toBeUndefined();
    expect(compactQoderUsageUpdate({ used: 10 })).toBeUndefined();
    expect(compactQoderUsageUpdate({ percentUsed: 101 })).toBeUndefined();
    expect(compactQoderUsageUpdate({ costAmount: 1 })).toBeUndefined();
    expect(compactQoderSessionInfo({})).toBeUndefined();

    // ACP v1 explicit null clear markers survive compaction
    expect(compactQoderSessionInfo({ title: null })).toEqual({ title: null });
    expect(compactQoderSessionInfo({ title: 'ok', updatedAt: null })).toEqual({ title: 'ok', updatedAt: null });
    // Control characters are stripped by the single-line sanitizer
    expect(compactQoderSessionInfo({ title: 'bad\x07title' })).toEqual({ title: 'badtitle' });

    // Valid used/size pair derives a rounded percent
    expect(compactQoderUsageUpdate({ used: 10, size: 100 })).toMatchObject({ used: 10, size: 100, percentUsed: 10 });
  });
});

describe('Qoder runner live notifications -> OSC markers', () => {
  const dirs: string[] = [];
  const harnesses: RunnerHarness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) await harnesses.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('emits deduplicated usage_update and session_info markers, including ACP v1 null clear', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-qoder-runner-live-'));
    dirs.push(dir);
    const fakeBin = makeFakeExecutable(dir, FAKE_QODER_LIVE_NOTIFICATIONS_ACP);
    const runnerPath = resolve('src/qoder-runner.ts');

    const child = spawnTsScript(runnerPath, [
      '--qoder-bin', fakeBin,
      '--cwd', dir,
      '--permission-mode', 'yolo',
    ]);
    const harness = new RunnerHarness(child);
    harnesses.push(harness);

    harness.sendTurn('live-all', 'turn-1');
    await harness.waitForMarker(m => m.kind === 'final' && m.payload.turnId === 'turn-1');

    // usage_update deduplicates identical frame, emits size > 0 with percentUsed AND size === 0 without NaN
    const usageMarkers = harness.markers.filter(m => m.kind === 'usage_update');
    expect(usageMarkers).toHaveLength(2);
    expect(usageMarkers[0].payload).toMatchObject({
      threadId: 'qoder-notif-sess-1',
      used: 25000,
      size: 200000,
      percentUsed: 12.5,
      costAmount: 0.42,
      costCurrency: 'USD',
      credits: 2.5,
    });
    expect(usageMarkers[1].payload).toMatchObject({
      threadId: 'qoder-notif-sess-1',
      used: 30000,
      size: 0,
    });
    expect(usageMarkers[1].payload.percentUsed).toBeUndefined();

    // session_info deduplicates identical frame
    const infoMarkers = harness.markers.filter(m => m.kind === 'session_info');
    expect(infoMarkers).toHaveLength(1);
    expect(infoMarkers[0].payload).toEqual({
      threadId: 'qoder-notif-sess-1',
      title: 'Live ACP Title',
      updatedAt: '2026-12-07T18:30:00Z',
    });

    // Turn 2: explicit ACP v1 title null clear is forwarded with the merged
    // snapshot's untouched updatedAt sibling field.
    harness.sendTurn('clear-title', 'turn-2');
    await harness.waitForMarker(m => m.kind === 'final' && m.payload.turnId === 'turn-2');

    const infoAfterClear = harness.markers.filter(m => m.kind === 'session_info');
    expect(infoAfterClear).toHaveLength(2);
    expect(infoAfterClear[1].payload).toEqual({
      threadId: 'qoder-notif-sess-1',
      title: null,
      updatedAt: '2026-12-07T18:30:00Z',
    });
  }, 15_000);
});

describe('Worker handleTrustedCodexAppMarker + publishActiveRuntime for Qoder live notifications', () => {
  function createWorkerScope() {
    const sent: any[] = [];
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'qodercli', cliSessionId: 'qoder-sid-1' },
      cliAdapter: { runnerFramedInput: true },
      isNativeReasoningEffort,
      isNativeReasoningEffortForCli,
      isQoderReasoningEffort,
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

  it('validates and forwards usage_update and session_info markers fail-closed', async () => {
    const { sent, handle } = createWorkerScope();

    // Valid usage_update
    expect(await handle('usage_update', {
      threadId: 'qoder-sid-1',
      used: 12_000,
      size: 200_000,
      percentUsed: 6,
      costAmount: 0.15,
      costCurrency: 'USD',
      credits: 1.5,
    })).toBe(true);
    expect(sent[0]).toEqual({
      type: 'qoder_usage_update',
      nativeSessionId: 'qoder-sid-1',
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
      threadId: 'qoder-sid-1',
      used: 5_000,
      size: 0,
    })).toBe(true);
    expect(sent[1]).toEqual({
      type: 'qoder_usage_update',
      nativeSessionId: 'qoder-sid-1',
      usage: { used: 5_000, size: 0 },
    });

    // Invalid usage_update payloads fail closed
    expect(await handle('usage_update', { threadId: 'wrong-sid', used: 10, size: 100 })).toBe(false);
    expect(await handle('usage_update', { threadId: 'qoder-sid-1', used: 10 })).toBe(false);
    expect(await handle('usage_update', { threadId: 'qoder-sid-1', used: -1, size: 100 })).toBe(false);
    expect(await handle('usage_update', { threadId: 'qoder-sid-1', percentUsed: 101 })).toBe(false);
    expect(await handle('usage_update', { threadId: 'qoder-sid-1', costAmount: 1 })).toBe(false);
    expect(await handle('usage_update', { threadId: 'qoder-sid-1' })).toBe(false);

    // Valid session_info set and null clear
    expect(await handle('session_info', {
      threadId: 'qoder-sid-1',
      title: 'Fix live usage',
      updatedAt: '2026-12-07T18:35:00Z',
    })).toBe(true);
    expect(sent[2]).toEqual({
      type: 'qoder_session_info',
      nativeSessionId: 'qoder-sid-1',
      info: { title: 'Fix live usage', updatedAt: '2026-12-07T18:35:00Z' },
    });

    expect(await handle('session_info', {
      threadId: 'qoder-sid-1',
      title: null,
    })).toBe(true);
    expect(sent[3]).toEqual({
      type: 'qoder_session_info',
      nativeSessionId: 'qoder-sid-1',
      info: { title: null },
    });

    // Invalid session_info fails closed
    expect(await handle('session_info', { threadId: 'qoder-sid-1', title: 'bad\x07title' })).toBe(false);
    expect(await handle('session_info', { threadId: 'qoder-sid-1', title: '   ' })).toBe(false);
    expect(await handle('session_info', { threadId: 'qoder-sid-1' })).toBe(false);

    // Exactly the four valid forwards (usage pair, usage size=0, session set, session null)
    expect(sent).toHaveLength(4);
  });
});

describe('WorkerPool live Qoder notifications -> Dashboard SSE, title sync, and metadata', () => {
  let root: string;
  let workDir: string;
  let qoderConfigDir: string;
  let prevQoderConfigDir: string | undefined;

  beforeEach(() => {
    prevQoderConfigDir = process.env.QODER_CONFIG_DIR;
    root = mkdtempSync(join(tmpdir(), 'botmux-pool-qoder-live-'));
    workDir = join(root, 'workspace');
    qoderConfigDir = join(root, 'qoder-cfg');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(qoderConfigDir, { recursive: true });
    process.env.QODER_CONFIG_DIR = qoderConfigDir;
    __resetSessionUsageCachesForTest();
    __testOnly_resetBotRegistry();
    registerBot({
      larkAppId: 'cli_qoder_live_pool',
      larkAppSecret: '',
      apiOnly: true,
      cliId: 'qodercli',
      allowedUsers: [],
    });
  });

  afterEach(() => {
    if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
    else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
    __resetSessionUsageCachesForTest();
    __testOnly_resetBotRegistry();
    rmSync(root, { recursive: true, force: true });
  });

  function makeDs(overrides: Record<string, unknown> = {}) {
    const { session: sessionOverrides, ...restOverrides } = overrides;
    const worker = { killed: false, pid: 4242 } as any;
    const ds: any = {
      worker,
      workerGeneration: 1,
      workerReady: true,
      larkAppId: 'cli_qoder_live_pool',
      chatId: 'oc_test_chat',
      chatType: 'group',
      scope: 'thread',
      workingDir: workDir,
      lastScreenStatus: 'working',
      spawnedAt: Date.now(),
      lastMessageAt: Date.now(),
      ...restOverrides,
      session: {
        sessionId: 'sess-qoder-live-1',
        larkAppId: 'cli_qoder_live_pool',
        chatId: 'oc_test_chat',
        rootMessageId: 'om_root_1',
        cliId: 'qodercli',
        cliSessionId: 'qoder-native-pool-1',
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
    const runtimePatches: number[] = [];
    const titlePatches: number[] = [];
    const nextScope: Record<string, any> = {
      ds,
      worker,
      workerGeneration: ds.workerGeneration,
      effectiveCliId: 'qodercli',
      t: 'test',
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      mergeQoderLiveUsage,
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
      scheduleActiveRuntimePatch: () => { runtimePatches.push(Date.now()); return true; },
      scheduleStreamingCardTitlePatch: () => { titlePatches.push(Date.now()); return true; },
      ...extraScope,
    };
    if (!sharedPoolScope || !sharedPoolHandler) {
      sharedPoolScope = { ...nextScope };
      sharedPoolHandler = loadWorkerPoolMessageHandlers(
        ['qoder_usage_update', 'qoder_session_info'],
        sharedPoolScope,
      );
    } else {
      Object.assign(sharedPoolScope, nextScope);
    }
    const handler = (msg: any) => {
      Object.assign(sharedPoolScope!, nextScope);
      return sharedPoolHandler!(msg);
    };
    return { handler, nativeTitles, updatedSessions, runtimePatches, titlePatches };
  }

  it('ingests live qoder_usage_update before JSONL flush, emits Dashboard SSE patches, and preserves credits monotonicity', () => {
    const { ds, worker } = makeDs();
    clearRememberedSessionUsage(ds);
    const { handler } = createPoolHandler(ds, worker);
    const events: DashboardEvent[] = [];
    const unsub = dashboardEventBus.subscribe(evt => events.push(evt));

    try {
      // Mid-turn usage_update BEFORE any JSONL file exists on disk
      handler({
        type: 'qoder_usage_update',
        nativeSessionId: 'qoder-native-pool-1',
        usage: { used: 40_000, size: 200_000, credits: 2.25, costAmount: 0.3, costCurrency: 'USD' },
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'session.update',
        body: {
          sessionId: 'sess-qoder-live-1',
          patch: {
            tokenUsage: null,
            credits: 2.25,
            contextUsage: {
              usedTokens: 40_000,
              windowTokens: 200_000,
              percentUsed: 20,
              compactions: null,
              source: 'qoder-acp',
            },
          },
        },
      });

      // Card snapshot also sees live ACP usage before JSONL flush
      const cardSnap = getDaemonSessionUsageSnapshot(ds, 'qodercli', { fresh: false });
      expect(cardSnap.context).toEqual({ usedTokens: 40_000, windowTokens: 200_000, percentUsed: 20 });
      expect(cardSnap.credits).toBe(2.25);

      // Identical repeat does NOT emit a duplicate SSE frame
      handler({
        type: 'qoder_usage_update',
        nativeSessionId: 'qoder-native-pool-1',
        usage: { used: 40_000, size: 200_000, credits: 2.25 },
      });
      expect(events).toHaveLength(1);

      // Follow-up size === 0 update WITHOUT credits preserves credits=2.25 and sets windowTokens=null
      handler({
        type: 'qoder_usage_update',
        nativeSessionId: 'qoder-native-pool-1',
        usage: { used: 55_000, size: 0 },
      });
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        type: 'session.update',
        body: {
          sessionId: 'sess-qoder-live-1',
          patch: {
            credits: 2.25,
            contextUsage: {
              usedTokens: 55_000,
              windowTokens: null,
              compactions: null,
              source: 'qoder-acp',
            },
          },
        },
      });

      // Now JSONL flushes with higher credits (5.5); composeRowFromActive must keep higher JSONL credits!
      const slug = qoderProjectSlug(workDir);
      const projDir = join(qoderConfigDir, 'projects', slug);
      mkdirSync(projDir, { recursive: true });
      writeFileSync(
        join(projDir, 'qoder-native-pool-1.jsonl'),
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(Date.now() + 5000).toISOString(),
          message: {
            model: 'ultimate',
            usage: { input_tokens: 55_000, output_tokens: 1_200, credits: 5.5 },
          },
        }) + '\n',
      );
      const rowAfterFlush = composeRowFromActive(ds, { fresh: true });
      expect(rowAfterFlush.credits).toBe(5.5);
    } finally {
      unsub();
      clearRememberedSessionUsage(ds);
    }
  });

  it('syncs session_info title on automatic sessions, supports null clear, and never clobbers manual user titles', () => {
    // 1. Automatic session title sync + null clear
    const { ds, worker } = makeDs();
    const { handler, nativeTitles, titlePatches } = createPoolHandler(ds, worker);

    handler({
      type: 'qoder_session_info',
      nativeSessionId: 'qoder-native-pool-1',
      info: { title: 'ACP Summarized Topic', updatedAt: '2026-12-07T18:40:00Z' },
    });
    expect(nativeTitles).toEqual(['ACP Summarized Topic']);
    expect(ds.session.title).toBe('ACP Summarized Topic');
    expect(ds.session.cliAutoTitle).toBe('ACP Summarized Topic');

    // Explicit null clear drops the auto/native title fields without blanking the canonical session title
    handler({
      type: 'qoder_session_info',
      nativeSessionId: 'qoder-native-pool-1',
      info: { title: null },
    });
    expect(ds.session.cliAutoTitle).toBeUndefined();
    expect(ds.session.nativeSessionTitle).toBeUndefined();
    expect(ds.session.title).toBe('ACP Summarized Topic');
    expect(titlePatches.length).toBe(1);

    // 2. Manual user-set title is NEVER clobbered by set OR null clear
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
      type: 'qoder_session_info',
      nativeSessionId: 'qoder-native-pool-1',
      info: { title: 'Should Not Clobber' },
    });
    expect(manual.ds.session.title).toBe('User Pinned Topic');
    expect(manual.ds.session.titleSource).toBe('user');

    manualPool.handler({
      type: 'qoder_session_info',
      nativeSessionId: 'qoder-native-pool-1',
      info: { title: null },
    });
    expect(manual.ds.session.title).toBe('User Pinned Topic');
    expect(manual.ds.session.nativeSessionTitle).toBe('User Pinned Topic');
    expect(manualPool.titlePatches).toHaveLength(0);

    // 3. Explicit topic creation title (titleSource: undefined) is also NOT clobbered
    const topicTitle = makeDs({
      session: {
        title: 'Explicit Topic Creation Name',
        titleSource: undefined,
      },
    });
    const topicPool = createPoolHandler(topicTitle.ds, topicTitle.worker);
    topicPool.handler({
      type: 'qoder_session_info',
      nativeSessionId: 'qoder-native-pool-1',
      info: { title: 'Auto Summary' },
    });
    expect(topicTitle.ds.session.title).toBe('Explicit Topic Creation Name');
    expect(topicTitle.ds.session.cliAutoTitle).toBe('Auto Summary');
  });

  it('fences live usage/session events by native session id and stale worker generation', () => {
    const { ds, worker } = makeDs();
    const { handler, nativeTitles } = createPoolHandler(ds, worker);

    // Positive control: current generation and matching native id ingest usage.
    handler({
      type: 'qoder_usage_update',
      nativeSessionId: 'qoder-native-pool-1',
      usage: { used: 100, size: 200 },
    });
    expect(ds.qoderLiveUsage?.nativeSessionId).toBe('qoder-native-pool-1');
    expect(ds.qoderLiveUsage?.contextUsage?.usedTokens).toBe(100);

    // Mismatched native session id is dropped before state or title effects.
    handler({
      type: 'qoder_usage_update',
      nativeSessionId: 'other-session-id',
      usage: { used: 999, size: 1000 },
    });
    expect(ds.qoderLiveUsage?.contextUsage?.usedTokens).toBe(100);
    handler({
      type: 'qoder_session_info',
      nativeSessionId: 'other-session-id',
      info: { title: 'Should Not Apply' },
    });
    expect(nativeTitles).toEqual([]);
    expect(ds.session.title).toBe('Initial auto title');

    // Stale worker generation (same worker object, old generation) is ignored.
    const stalePool = createPoolHandler(ds, worker, { workerGeneration: 99 });
    stalePool.handler({
      type: 'qoder_usage_update',
      nativeSessionId: 'qoder-native-pool-1',
      usage: { used: 999, size: 1000 },
    });
    expect(ds.qoderLiveUsage?.contextUsage?.usedTokens).toBe(100);
    stalePool.handler({
      type: 'qoder_session_info',
      nativeSessionId: 'qoder-native-pool-1',
      info: { title: 'Stale Worker Title' },
    });
    expect(stalePool.nativeTitles).toEqual([]);
  });
});
