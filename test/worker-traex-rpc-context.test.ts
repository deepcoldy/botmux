import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as context from '../src/core/traex-native-context.js';
import { CodexRpcDeliveryError, CodexRpcEngine } from '../src/codex-rpc-engine.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { TurnExecutionClock } from '../src/services/turn-execution-clock.js';
import { seedIsolatedCodexHome } from '../src/services/codex-isolated-config.js';
import { botHomePath } from '../src/adapters/cli/read-isolation.js';
import { pendingInputMayFlush } from '../src/utils/pending-input-queue.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { parseScheduledTurnId } from '../src/core/scheduled-turn-provenance.js';
import { applyTraexRuntimeOwnershipEnv, assertTraexOpaqueLaunchEntry, traexLaunchUsesSharedRuntimeGate } from '../src/services/traex-runtime-gate.js';
import { botInjectedEnv } from '../src/core/env-policy.js';
import { applySessionOwnerEnv } from '../src/utils/child-env.js';

const prompt = (role: string, text: string) =>
  `<role>${role}</role>\n\n<user_message>${text}</user_message>`;

type SendTurnOpts = { onDispatch?: () => void } | undefined;
/** A healthy app-server: the frame leaves (onDispatch) and turn/start is ACKed. */
const acceptingSendTurn = (nativeTurnId = 'native') =>
  vi.fn(async (_text: string, _identity: unknown, opts?: SendTurnOpts) => {
    opts?.onDispatch?.();
    return { nativeTurnId };
  });
/** The frame left, then the response was lost. */
const ambiguousSendTurn = () =>
  vi.fn(async (_text: string, _identity: unknown, opts?: SendTurnOpts) => {
    opts?.onDispatch?.();
    throw new CodexRpcDeliveryError('no response', 'rpc_turn_start_ambiguous', 'ambiguous');
  });

function rpcHarness() {
  const h = workerSubmitHarness();
  Object.assign(h.scope, context, {
    CodexRpcDeliveryError,
    lastInitConfig: { cliId: 'traex', codexRpcInput: true, cliSessionId: 'thread' },
    codexRpcEngine: {
      activeThreadId: 'thread', activeNativeTurnId: undefined,
      canSteerTurn: () => false,
      sendTurn: acceptingSendTurn(),
    },
    rpcTurnsAwaitingActivation: new Map(), rpcActiveOwners: new Map(),
    settlingRpcTerminalOwners: new Map(), rpcTerminalHydrationOwners: new Map(),
    installAwaitingRpcActivation: vi.fn(),
    clearAwaitingRpcActivation: vi.fn(),
    runAfterAmbiguousSubmissionWrites: async (_backend: unknown, action: () => unknown) => action(),
    acknowledgeNativeInputConsumed: vi.fn(),
    activateRpcTurnLifecycle: vi.fn(() => true),
    codexBridgeDrainAndMaybeEmit: vi.fn(),
    awaitingRpcActivationReplayAnchorMs: () => 1,
    installRpcLifecycleFailClosedOwner: vi.fn(),
    settleSubmission: vi.fn(),
    deferTurnInputCommitUntilSubmission: () => false,
    maybeQueuePostSubmitNativeSessionTitle: () => false,
    stampMojoTurnMark: vi.fn(),
  });
  h.scope.hybridRpcInputMaySteer = loadWorkerFunction('hybridRpcInputMaySteer', h.scope);
  h.scope.rpcTurnOwnerKey = loadWorkerFunction('rpcTurnOwnerKey', h.scope);
  h.scope.hybridRpcTurnBlocksAdministrativeInput = loadWorkerFunction('hybridRpcTurnBlocksAdministrativeInput', h.scope);
  h.scope.publishTraexNativeContextReceipt = loadWorkerFunction('publishTraexNativeContextReceipt', h.scope);
  h.scope.invalidateTraexNativeContextReceipt = loadWorkerFunction('invalidateTraexNativeContextReceipt', h.scope);
  return h;
}

/** A real engine whose app-server socket closed after flushPending captured it. */
function deadSocketEngine() {
  const engine = new CodexRpcEngine({ cliBin: '/nonexistent', cwd: '/tmp', env: {}, sessionId: 'sid' } as any);
  (engine as any).threadId = 'thread';
  (engine as any).ws = { readyState: 3, send: () => { throw new Error('socket closed'); } };
  return engine;
}

function scheduledRpcTurn(h: ReturnType<typeof rpcHarness>, decisions: Array<'allow' | 'reject'>, onDecision?: () => void) {
  const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
  Object.assign(h.scope.pendingMessages[0], {
    turnId, dispatchAttempt: undefined,
    scheduledRun: { taskId: 'a1b2c3d4', runId: 'run-1', turnId, trigger: 'scheduler' },
  });
  h.scope.requestScheduledInputAdmission = vi.fn()
    .mockImplementation(async () => { onDecision?.(); return decisions.shift() ?? 'allow'; });
  return h.scope.pendingMessages[0];
}

/** Real per-turn submission bookkeeping, so a half-committed write is observable. */
function withRealSubmissionScope(h: ReturnType<typeof rpcHarness>) {
  const scope = new WorkerSessionEventScope({ appId: 'cli_app', sessionId: 'sid' } as any, { workerId: 'w1', generation: 1 } as any);
  const binding = scope.beginRuntime();
  scope.assign(binding.bindingId, { runtimeId: 'rt', epoch: 1 });
  h.scope.workerSessionEventScope = scope;
  h.scope.turnExecutionClock = new TurnExecutionClock();
  h.scope.markTurnExecutionStart = loadWorkerFunction('markTurnExecutionStart', h.scope);
}

describe('actual worker TraeX RPC write edge', () => {
  it('applies the late scheduled rejection before an unsettled native lifecycle can retain the input', async () => {
    const h = rpcHarness();
    const scheduled = scheduledRpcTurn(h, ['allow', 'reject'],
      () => h.scope.settlingRpcTerminalOwners.set('another-owner', {}));
    await h.flush();
    expect(h.scope.requestScheduledInputAdmission).toHaveBeenCalledTimes(2);
    expect(h.scope.codexRpcEngine.sendTurn).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toEqual([]);
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'turn_input_rejected', turnId: scheduled.turnId,
    }));
    expect(h.scope.send).not.toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('RPC 消息尚未发送'),
    }));
  });

  it('retains the exact scheduled FIFO head when native lifecycle settling rejects a fully admitted write', async () => {
    const h = rpcHarness();
    const scheduled = scheduledRpcTurn(h, ['allow', 'allow'],
      () => h.scope.settlingRpcTerminalOwners.set('another-owner', {}));
    await h.flush();
    expect(h.scope.requestScheduledInputAdmission).toHaveBeenCalledTimes(2);
    expect(h.scope.codexRpcEngine.sendTurn).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toEqual([scheduled]);
    expect(h.scope.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_input_rejected' }));
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'user_notify', turnId: scheduled.turnId,
      message: expect.stringContaining('RPC 消息尚未发送'),
    }));
  });

  it('publishes accepted context only after the native ACK', async () => {
    const h = rpcHarness();
    h.scope.pendingMessages[0].content = prompt('A', 'hello');
    await h.flush();
    expect(h.scope.codexRpcEngine.sendTurn, JSON.stringify(h.scope.log.mock.calls)).toHaveBeenCalledTimes(1);
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toMatchObject({
      nativeThreadId: 'thread', turnId: 'delivery', status: 'accepted',
    });
  });

  it('keeps a type-ahead Pending until a serial RPC turn is ACKed', async () => {
    const h = rpcHarness();
    Object.assign(h.scope, { currentBotmuxTurnId: 'om_active', isPromptReady: false });
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
      turnId: 'om_next', dispatchAttempt: 1, content: prompt('A', 'hello'),
    });
    let releaseAck!: () => void;
    const ackGate = new Promise<void>(resolve => { releaseAck = resolve; });
    h.scope.codexRpcEngine.sendTurn = vi.fn(async (_text: string, _identity: unknown, opts?: SendTurnOpts) => {
      opts?.onDispatch?.();
      await ackGate;
      return { nativeTurnId: 'native-next' };
    });
    const flushing = h.flush();
    await vi.waitFor(() => expect(h.scope.codexRpcEngine.sendTurn).toHaveBeenCalledOnce());
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'type_ahead_queued', turnId: 'om_next' }));
    expect(h.scope.send.mock.calls.map(([event]: any[]) => event)
      .filter((event: any) => event.type === 'type_ahead_delivered')).toEqual([]);

    releaseAck();
    await flushing;
    expect(h.scope.send.mock.calls.map(([event]: any[]) => event)
      .filter((event: any) => event.type === 'type_ahead_delivered')).toEqual([{
        type: 'type_ahead_delivered', turnId: 'om_next', writeId: expect.any(String), delivery: { channel: 'rpc', steer: false },
      }]);
  });

  it('reports an ACKed active-native steer with steer=true', async () => {
    const h = rpcHarness();
    Object.assign(h.scope, { currentBotmuxTurnId: 'om_active', isPromptReady: false });
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
      turnId: 'om_next', dispatchAttempt: undefined, content: prompt('A', 'hello'),
      trustedCaller: { senderType: 'user', source: 'im' },
    });
    h.scope.codexRpcEngine = {
      activeThreadId: 'thread', activeNativeTurnId: 'native-active',
      canSteerTurn: () => true,
      steerTurn: vi.fn(async (_text: string, _identity: unknown, _active: string, opts?: SendTurnOpts) => {
        opts?.onDispatch?.();
        return { nativeTurnId: 'native-active' };
      }),
      sendTurn: vi.fn(),
    };
    await h.flush();
    expect(h.scope.codexRpcEngine.steerTurn).toHaveBeenCalledOnce();
    expect(h.scope.codexRpcEngine.sendTurn).not.toHaveBeenCalled();
    expect(h.scope.send.mock.calls.map(([event]: any[]) => event)
      .filter((event: any) => event.type === 'type_ahead_delivered')).toEqual([{
        type: 'type_ahead_delivered', turnId: 'om_next', writeId: expect.any(String), delivery: { channel: 'rpc', steer: true },
      }]);
  });

  it('keeps the exact FIFO head when a native turn is still active', async () => {
    const h = rpcHarness();
    h.scope.codexRpcEngine.activeNativeTurnId = 'running';
    h.scope.pendingMessages[0].content = prompt('A', 'hello');
    const head = h.scope.pendingMessages[0];
    await h.flush();
    expect(h.scope.codexRpcEngine.sendTurn).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages[0]).toBe(head);
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toBeUndefined();
    expect(h.scope.installRpcLifecycleFailClosedOwner).not.toHaveBeenCalled();
  });

  it('omits an accepted role only at the RPC write edge and fingerprints the sent text', async () => {
    const h = rpcHarness();
    const accepted = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('A', 'first'), 'thread'), 'om_first', 'accepted',
    )!;
    h.scope.lastInitConfig.traexNativeContextReceipt = accepted;
    h.scope.pendingMessages[0].content = prompt('A', 'hello');
    await h.flush();
    const sent = h.scope.codexRpcEngine.sendTurn.mock.calls[0]?.[0];
    expect(sent).toBe('<user_message>hello</user_message>');
    // The transcript bridge must match the user record the thread recorded.
    expect(h.scope.activateRpcTurnLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'delivery' }), sent, false, expect.anything(),
    );
  });

  it('resends the full fixed context after an unknown receipt instead of parking the FIFO', async () => {
    const h = rpcHarness();
    h.scope.lastInitConfig.traexNativeContextReceipt = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('A', 'lost?'), 'thread'), 'om_unknown', 'unknown',
    );
    h.scope.pendingMessages[0].content = prompt('A', 'hello');
    await h.flush();
    expect(h.scope.codexRpcEngine.sendTurn).toHaveBeenCalledTimes(1);
    expect(h.scope.codexRpcEngine.sendTurn.mock.calls[0][0]).toBe(prompt('A', 'hello'));
    expect(h.scope.pendingMessages).toHaveLength(0);
    expect(h.scope.send.mock.calls.filter(([m]: any[]) => m.type === 'user_notify')).toHaveLength(0);
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toMatchObject({
      nativeThreadId: 'thread', turnId: 'delivery', status: 'accepted',
    });
  });

  it('records an ambiguous turn/start as unknown, then resends the full context on the next write', async () => {
    const h = rpcHarness();
    const acceptedA = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('A', 'first'), 'thread'), 'om_first', 'accepted',
    );
    h.scope.lastInitConfig.traexNativeContextReceipt = acceptedA;
    h.scope.codexBridgeMarkPendingTurn = vi.fn((_text: string, turnId: string) => turnId);
    h.scope.restartCliProcess = vi.fn();
    const ambiguous = ambiguousSendTurn();
    const write = async (turnId: string, content: string) => {
      h.scope.pendingMessages.push({ turnId, dispatchAttempt: 1, content });
      h.scope.isPromptReady = true;
      await h.flush();
    };
    h.scope.pendingMessages.length = 0;

    // Accepted role A is omitted; the fallback attribution must fingerprint
    // the text that was actually dispatched, and nothing new is unknown.
    h.scope.codexRpcEngine.sendTurn = ambiguous;
    await write('om_a', prompt('A', 'hello'));
    expect(ambiguous.mock.calls[0][0]).toBe('<user_message>hello</user_message>');
    expect(h.scope.codexBridgeMarkPendingTurn).toHaveBeenLastCalledWith(
      '<user_message>hello</user_message>', 'om_a', 1, expect.anything(),
    );
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toBe(acceptedA);

    // A changed role rides an ambiguous turn: its acceptance becomes unknown.
    await write('om_b', prompt('B', 'switch'));
    expect(ambiguous.mock.calls[1][0]).toBe(prompt('B', 'switch'));
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toMatchObject({ turnId: 'om_b', status: 'unknown' });

    // Without proof the thread holds B, the next write sends it in full.
    h.scope.codexRpcEngine.sendTurn = acceptingSendTurn('native-2');
    await write('om_c', prompt('B', 'again'));
    expect(h.scope.codexRpcEngine.sendTurn.mock.calls[0]?.[0]).toBe(prompt('B', 'again'));
    expect(h.scope.pendingMessages).toHaveLength(0);
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toMatchObject({ turnId: 'om_c', status: 'accepted' });
  });

  it('fails an over-budget turn terminally without sending or truncating it', async () => {
    const h = rpcHarness();
    h.scope.pendingMessages[0].content = prompt('X'.repeat(context.TRAEX_INITIAL_FIXED_CONTEXT_BUDGET_BYTES), 'hello');
    await h.flush();
    expect(h.scope.codexRpcEngine.sendTurn).not.toHaveBeenCalled();
    expect(h.scope.emitTurnTerminal).toHaveBeenCalledWith('delivery', 'failed', 'traex_fixed_context_budget_exceeded', 1);
    expect(h.scope.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'user_notify', turnId: 'delivery' }));
    expect(h.scope.pendingMessages).toHaveLength(0);
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toBeUndefined();
  });

  it.each([
    { kind: 'ordinary', dispatchAttempt: undefined },
    { kind: 'durable', dispatchAttempt: 1 },
  ])('retains a $kind head whose frame never left a dead socket and delivers it after the restart', async ({ dispatchAttempt }) => {
    const h = rpcHarness();
    withRealSubmissionScope(h);
    h.scope.pendingInputMayFlush = pendingInputMayFlush;
    h.scope.durableTurnInFlight = false;
    h.scope.codexRpcEngine = deadSocketEngine();
    h.scope.pendingMessages.length = 0;
    const item = { turnId: 'om_retained', content: prompt('A', 'hello'), ...(dispatchAttempt ? { dispatchAttempt } : {}) };
    h.scope.pendingMessages.push(item);
    await h.flush();
    expect(h.scope.pendingMessages[0]).toBe(item);
    // Nothing about this turn may be committed before its frame exists.
    expect(h.scope.send.mock.calls.some(([m]: any[]) => m.type === 'turn_execution_started')).toBe(false);
    expect(h.scope.durableTurnInFlight).toBe(false);

    h.scope.codexRpcEngine = { activeThreadId: 'thread', activeNativeTurnId: undefined, sendTurn: acceptingSendTurn('native-2') };
    h.scope.cliSpawnGeneration += 1;
    h.scope.isPromptReady = true;
    await h.flush();
    expect(h.scope.codexRpcEngine.sendTurn).toHaveBeenCalledTimes(1);
    expect(h.scope.send.mock.calls.filter(([m]: any[]) => m.type === 'turn_input_rejected')).toEqual([]);
    expect(h.scope.pendingMessages).toHaveLength(0);
  });

  it('resends the role after native compaction invalidates an accepted receipt', async () => {
    const h = rpcHarness();
    h.scope.lastInitConfig.traexNativeContextReceipt = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('A', 'first'), 'thread'), 'om_first', 'accepted',
    );
    h.scope.invalidateTraexNativeContextReceipt('other-thread');
    expect(h.scope.lastInitConfig.traexNativeContextReceipt.status).toBe('accepted');

    h.scope.invalidateTraexNativeContextReceipt('thread');
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toMatchObject({ nativeThreadId: 'thread', status: 'unknown' });
    expect(h.scope.send).toHaveBeenCalledWith({
      type: 'traex_native_context_receipt',
      receipt: expect.objectContaining({ nativeThreadId: 'thread', status: 'unknown' }),
    });
    h.scope.pendingMessages[0].content = prompt('A', 'after compaction');
    await h.flush();
    expect(h.scope.codexRpcEngine.sendTurn.mock.calls[0][0]).toBe(prompt('A', 'after compaction'));
  });

  it('folds a catalog parked for RPC back into the text when the write falls back to paste', async () => {
    const h = rpcHarness();
    h.scope.codexRpcEngine = undefined;
    Object.assign(h.scope.pendingMessages[0], {
      content: prompt('A', 'hello'),
      traexSkillCatalog: '<botmux_skills_refresh>catalog</botmux_skills_refresh>',
      traexSkillCatalogDigest: 'catalog-version',
    });
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.cliAdapter.writeInput.mock.calls[0][1]).toBe(
      `${prompt('A', 'hello')}\n\n<botmux_skills_refresh>catalog</botmux_skills_refresh>`,
    );
  });

  it('routes a deferred catalog through context accounting, not blind concatenation', () => {
    const h = rpcHarness();
    Object.assign(h.scope, {
      deferredPluginSkillCatalog: '<botmux_skills>catalog</botmux_skills>',
      deferredPluginSkillCatalogDigest: 'catalog-version',
      deferredPluginSkillCatalogFingerprint: 'fingerprint',
    });
    const attach = loadWorkerFunction('attachDeferredPluginSkillCatalog', h.scope);
    const item = { content: prompt('A', 'hello') };
    attach(item);
    expect(item).toMatchObject({
      content: prompt('A', 'hello'),
      traexSkillCatalog: '<botmux_skills>catalog</botmux_skills>',
      traexSkillCatalogDigest: 'catalog-version',
    });
  });
});

/** Run the real engageCodexRpc against a fake app-server. Unlisted worker
 * globals throw instead of resolving to undefined, so a new dependency fails
 * loudly rather than silently skipping a branch. */
function engageHarness(opts: {
  resume?: boolean;
  firstOutcome?: 'accepted' | 'not-sent' | 'ambiguous';
  receipt?: context.TraexNativeContextReceipt;
  startGates?: Array<Promise<void>>;
  stopAndWaitOutcome?: 'false' | 'throw';
}) {
  const engines: any[] = [];
  class FakeEngine {
    appServerPid: number;
    wsUrl = 'ws://127.0.0.1:1';
    activeThreadId: string | undefined;
    stop = vi.fn();
    stopAndWait = vi.fn(async () => {
      if (opts.stopAndWaitOutcome === 'throw') throw new Error('live descendant');
      return opts.stopAndWaitOutcome === 'false' ? false : true;
    });
    sendFirstTurn = vi.fn(async () => ({
      outcome: opts.firstOutcome ?? 'accepted',
      ...(opts.firstOutcome === 'accepted' || !opts.firstOutcome ? { nativeTurnId: 'native-1' } : {}),
    }));
    private readonly index: number;
    constructor(readonly opts: any) {
      this.index = engines.length;
      this.appServerPid = 4242 + this.index;
      engines.push(this);
    }
    async start() {
      await opts.startGates?.[this.index];
      this.opts.beforeSpawn?.();
      this.opts.onAppServerSpawn?.(this.appServerPid);
    }
    async startThread() { this.activeThreadId = 'thread-fresh'; return 'thread-fresh'; }
    async resumeThread(id: string) { this.activeThreadId = id; return id; }
  }
  const noop = () => undefined;
  const lease = {
    occupantId: 'occupant-a',
    domain: { domainKey: 'domain-a', registryPath: '/registry', skillsDir: '/skills', lockPath: '/lock' },
    snapshot: {
      traexPath: '/snapshots/combo-a/traex', helperPath: '/snapshots/combo-a/helper',
      dir: '/snapshots/combo-a', comboKey: 'combo-a', snapshot: true,
    },
    markRunning: vi.fn(async () => {}),
    markUnknown: vi.fn(async () => {}),
    markDeathUnproven: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    abandon: vi.fn(async () => {}),
  };
  const base: Record<string, any> = {
    ...context,
    parseScheduledTurnId,
    CodexRpcEngine: FakeEngine,
    CliSpawnSupersededError: class extends Error {},
    CodexRpcEngineDiedDuringEngagementError: class extends Error {},
    randomBytes, currentBotmuxTurnId: undefined, followBotTraeHome: noop, larkUserNative: noop, homedir: () => '/home/fake', join: (...parts: string[]) => parts.join('/'),
    codexRpcEligible: () => true, sandboxEnabled: () => false,
    stopCodexRpcEngine: vi.fn(),
    traexLaunchUsesSharedRuntimeGate: () => true,
    assertTraexOpaqueLaunchEntry,
    resolveCommandEntry: (path: string) => path,
    resolveCommandReal: (path: string) => path,
    releaseDirForExecutable: (path: string) => `${path}/..`,
    resolveTraexChildHome: () => '/home/trae',
    daemonBirthIdentity: () => ({ daemonPid: 1, daemonStart: 'boot' }),
    readProcessStartIdentity: (pid: number) => `start-${pid}`,
    resolveInstallIdentity: () => ({}),
    applyTraexRuntimeOwnershipEnv: (env: NodeJS.ProcessEnv, lease: any) => {
      if (!lease) return;
      env.BOTMUX_TRAEX_OCCUPANT_ID = lease.occupantId;
      env.BOTMUX_TRAEX_DOMAIN_KEY = lease.domain.domainKey;
    },
    acquireTraexRuntimeLease: vi.fn(async () => ({ kind: 'granted', lease })),
    rpcEngagementFence: { begin: () => 1, isCurrent: () => true, isLive: () => true, markDead: noop },
    closeRequested: false,
    cancelledQueuedTurnIds: new Set(),
    pendingRpcEngagement: undefined,
    traexRpcLeaseContext: undefined,
    traexRuntimeLeaseContext: undefined,
    traexSpawnLeaseContext: undefined,
    traexLeaseSettlements: new Set(),
    pendingTraexSpawnAbandon: undefined,
    cliSpawnGeneration: 1,
    createCliAdapterSync: () => ({ resolvedBin: '/bin/traex' }),
    // RPC hook-trust gating (PR #3515): the engine reads the global toggle and
    // probes the CLI version during engageCodexRpc. Stub both so the harness does
    // not exec the fake resolvedBin and keeps a deterministic supported verdict.
    config: { bypassCodexHookTrust: true },
    probeTraexHookTrustSupport: () => ({ status: 'supported' as const }),
    buildSessionChildEnv: () => ({}),
    prependBotmuxBin: (_dir: string, path: string | undefined) => path,
    resolveBotmuxWrapperBinDir: () => '/bin',
    sessionMcpGatewayHost: null,
    MCP_GATEWAY_SOCKET_ENV: 'MCP_SOCKET', MCP_GATEWAY_REQUIRED_ENV: 'MCP_REQUIRED',
    botInjectedEnv, clearBotmuxPromptEnv: noop, applyCodexInstanceEnv: noop,
    applySessionOwnerEnv, applySessionTagPathEnv: noop, usesLarkToolBinding: () => false, isWorkflowWorker: () => false,
    cleanupLarkToolBinding: noop, resolveIdentityStorageModel: () => 'none',
    prepareTurnGitConfigEnv: noop, parseDaemonIpcPort: noop, prepareLarkToolEnv: noop,
    workerCliExecutionReport: () => undefined,
    protectedMcpRedactedEnvKeys: () => [], traexNativeSubagentHookConfig: noop,
    nativeSubagentRuntimeHookCommand: noop, bridgeCodexUserInput: noop, handleRpcTurnTerminal: noop,
    codexCleanupLaunchTarget: undefined, freezeCodexCleanupLaunch: noop,
    registerRpcEnginePidMarker: () => 'marker', clearRpcEnginePidMarker: noop,
    publishLocalProcessAttestation: noop,
    installAwaitingRpcActivation: vi.fn(), clearAwaitingRpcActivation: vi.fn(),
    codexRolloutProbe: vi.fn(), acknowledgeNativeInputConsumed: vi.fn(), recordStructuredInput: vi.fn(),
    durableTurnInFlight: false, shouldPreMarkFirstTurn: (outcome: string) => outcome === 'accepted',
    activateRpcTurnLifecycle: vi.fn(() => true), deferredFreshRpcTurn: undefined,
    codexBridgeMarkPendingTurn: vi.fn(() => 'om_first'), installRpcLifecycleFailClosedOwner: vi.fn(),
    awaitingRpcActivationReplayAnchorMs: () => 1,
    codexRpcEngine: undefined, taskContinuationRpcGeneration: undefined,
    remoteWsUrl: undefined, remoteThreadId: undefined, persistCliSessionId: vi.fn(),
    syncFreshCodexNativeSessionTitle: vi.fn(async () => {}),
    deferredPluginSkillCatalog: '<botmux_skills_refresh>catalog</botmux_skills_refresh>',
    deferredPluginSkillCatalogDigest: 'catalog-version',
    deferredPluginSkillCatalogFingerprint: 'catalog-fingerprint',
    deliveredPluginSkillCatalogFingerprint: undefined,
    pendingInitialSkillCatalogFingerprint: undefined,
    lastInitConfig: { cliId: 'traex', codexRpcInput: true },
    send: vi.fn(), log: vi.fn(),
  };
  const scope = new Proxy(base, {
    has: (_target, key) => typeof key === 'string',
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key in globalThis) return (globalThis as any)[key];
      throw new ReferenceError(`engage harness: unstubbed worker global ${String(key)}`);
    },
  });
  base.createTraexSpawnLeaseContext = loadWorkerFunction('createTraexSpawnLeaseContext', scope);
  base.settleTraexSpawnLease = loadWorkerFunction('settleTraexSpawnLease', scope);
  base.startTraexSpawnLeaseHeartbeat = loadWorkerFunction('startTraexSpawnLeaseHeartbeat', scope);
  base.stopTraexLeaseHeartbeat = loadWorkerFunction('stopTraexLeaseHeartbeat', scope);
  base.settleTraexRpcLease = loadWorkerFunction('settleTraexRpcLease', scope);
  base.prepareFreshTraexFirstTurn = loadWorkerFunction('prepareFreshTraexFirstTurn', scope);
  base.publishTraexNativeContextReceipt = loadWorkerFunction('publishTraexNativeContextReceipt', scope);
  base.invalidateTraexNativeContextReceipt = loadWorkerFunction('invalidateTraexNativeContextReceipt', scope);
  // engageCodexRpc merges per-request trigger env through this worker helper;
  // register the real implementation so the strict harness fails loudly only
  // on genuine missing dependencies.
  base.validatedLaunchEnv = loadWorkerFunction('validatedLaunchEnv', scope);
  base.prepareIsolatedCodexRpcHome = loadWorkerFunction('prepareIsolatedCodexRpcHome', scope);
  const engage = loadWorkerFunction<(cfg: any) => Promise<string>>('engageCodexRpc', scope);
  const cfg: any = {
    type: 'init', cliId: 'traex', sessionId: 'sid', larkAppId: 'app', chatId: 'oc', rootMessageId: 'om_root',
    turnId: 'om_first', prompt: prompt('A', 'hello'), codexRpcInput: true, backendType: 'tmux',
    ...(opts.resume ? { resume: true, cliSessionId: 'thread-old' } : {}),
    ...(opts.receipt ? { traexNativeContextReceipt: opts.receipt } : {}),
  };
  return {
    base, cfg, engines, lease,
    engageRaw: () => engage(cfg),
    engage: async () => {
      const outcome = await engage(cfg);
      // The generic catch would turn a harness gap into a silent paste fallback.
      expect(base.log.mock.calls.flat().join('\n')).not.toContain('failed to start');
      return outcome;
    },
  };
}

describe('actual worker Codex RPC isolated home', () => {
  it('prepares the isolated config and gateway before plugin generation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codex-rpc-prepare-'));
    try {
      const home = join(root, 'bots', 'cli_fixture', 'codex');
      const host = join(root, 'host');
      mkdirSync(join(host, '.codex'), { recursive: true });
      writeFileSync(join(host, '.codex', 'config.toml'), 'model = "fixture-model"\n');
      const env: NodeJS.ProcessEnv = { SESSION_DATA_DIR: join(root, 'data') };
      const cfg = { cliId: 'codex', codexAuthSync: 'isolated', larkAppId: 'cli_fixture', sessionId: 'fixture' };
      const scope: Record<string, any> = {
        process: { env }, dirname, join, botHomePath, realpathSync,
        seedIsolatedCodexHome: (opts: Parameters<typeof seedIsolatedCodexHome>[0]) =>
          seedIsolatedCodexHome({ ...opts, hostHome: host }),
        log: vi.fn(),
        withFileLockSync: (_path: string, fn: () => unknown) => fn(),
        ensureGatewayEntry: vi.fn(() => ({})),
        refreshCliPluginGeneration: vi.fn(() => {
          expect(env.CODEX_HOME).toBe(realpathSync(home));
          expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe('model = "fixture-model"\n');
          expect(scope.ensureGatewayEntry).toHaveBeenCalledWith({
            id: 'codex', mcpGateway: { format: 'codex-toml', configPath: join(realpathSync(home), 'config.toml') },
          });
        }),
        config: { session: { dataDir: env.SESSION_DATA_DIR } },
        readSessionMcpRuntimeManifest: () => null,
        stopSessionMcpGatewayHost: vi.fn(), clearMcpGatewayLaunchRecord: vi.fn(),
      };
      scope.prepareIsolatedCodexRpcHome = loadWorkerFunction('prepareIsolatedCodexRpcHome', scope);
      const prepare = loadWorkerFunction('prepareCliPluginGenerationAndGateway', scope);
      await prepare(cfg, { id: 'codex', mcpGateway: { format: 'codex-toml', configPath: join(host, '.codex', 'config.toml') } }, false, true);
      expect(scope.refreshCliPluginGeneration).toHaveBeenCalledOnce();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])('uses the isolated Codex home for app-server and worker (resume: %s)', async resume => {
    const root = mkdtempSync(join(tmpdir(), 'codex-rpc-home-'));
    try {
      const home = join(root, 'bots', 'cli_fixture', 'codex');
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'config.toml'), 'model = "fixture-model"\n');
      const h = engageHarness({ resume });
      Object.assign(h.cfg, { cliId: 'codex', larkAppId: 'cli_fixture', codexAuthSync: 'isolated' });
      const env = { SESSION_DATA_DIR: join(root, 'data'), CODEX_HOME: join(root, 'host-codex') };
      h.base.process = { env, pid: process.pid };
      h.base.buildSessionChildEnv = (baseEnv: NodeJS.ProcessEnv) => ({ ...baseEnv });
      Object.assign(h.base, { dirname, botHomePath, realpathSync, seedIsolatedCodexHome });
      expect(await h.engage()).toBe(resume ? 'resumed' : 'accepted');
      expect(h.engines[0].opts.env.CODEX_HOME).toBe(realpathSync(home));
      expect(env.CODEX_HOME).toBe(realpathSync(home));
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe('model = "fixture-model"\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('actual worker TraeX RPC engagement', () => {
  const acceptedOld = context.settleTraexNativeContextReceipt(
    context.prepareTraexNativeContext(prompt('A', 'earlier'), 'thread-old'), 'om_earlier', 'accepted',
  )!;

  it('passes an opaque script to the RPC engine without substituting a native snapshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'traex-rpc-launcher-'));
    try {
      const entry = join(dir, 'traex');
      writeFileSync(entry, '#!/bin/sh\nexec ./native-cli "$@"\n');
      const h = engageHarness({ resume: true, receipt: acceptedOld });
      h.base.createCliAdapterSync = () => ({ resolvedBin: entry });
      h.base.traexLaunchUsesSharedRuntimeGate = traexLaunchUsesSharedRuntimeGate;
      h.base.applyTraexRuntimeOwnershipEnv = applyTraexRuntimeOwnershipEnv;
      h.cfg.cliPathOverride = entry;
      await expect(h.engage()).resolves.toBe('resumed');
      expect(h.base.acquireTraexRuntimeLease).not.toHaveBeenCalled();
      expect(h.engines[0].opts.cliBin).toBe(entry);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a native replacement at the RPC app-server launch boundary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'traex-rpc-launcher-change-'));
    let release!: () => void;
    const startGate = new Promise<void>(resolve => { release = resolve; });
    try {
      const entry = join(dir, 'traex');
      writeFileSync(entry, '#!/bin/sh\nexec ./native-cli "$@"\n');
      const h = engageHarness({ resume: true, receipt: acceptedOld, startGates: [startGate] });
      h.base.createCliAdapterSync = () => ({ resolvedBin: entry });
      h.base.traexLaunchUsesSharedRuntimeGate = traexLaunchUsesSharedRuntimeGate;
      h.base.applyTraexRuntimeOwnershipEnv = applyTraexRuntimeOwnershipEnv;
      h.cfg.cliPathOverride = entry;
      const outcome = h.engageRaw();
      await vi.waitFor(() => expect(h.engines).toHaveLength(1));
      writeFileSync(entry, Buffer.from('\x7fELF'));
      release();
      await expect(outcome).resolves.toBe('not-engaged');
      expect(h.base.log.mock.calls.flat().join('\n')).toContain('launch-entry-changed');
      expect(h.base.acquireTraexRuntimeLease).not.toHaveBeenCalled();
      expect(h.base.codexRpcEngine).toBeUndefined();
    } finally {
      release();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the queued resume prompt self-contained; omission waits for the RPC write edge', async () => {
    const h = engageHarness({ resume: true, receipt: acceptedOld });
    await expect(h.engage()).resolves.toBe('resumed');
    expect(h.cfg.prompt).toBe(prompt('A', 'hello'));
    // The refreshed catalog still rides the first written turn.
    expect(h.base.deferredPluginSkillCatalog).toBe('<botmux_skills_refresh>catalog</botmux_skills_refresh>');
  });

  it('leaves the prompt and catalog intact when the fresh first frame never left', async () => {
    const h = engageHarness({ firstOutcome: 'not-sent', receipt: acceptedOld });
    await expect(h.engage()).resolves.toBe('not-engaged');
    expect(h.engines[0].sendFirstTurn.mock.calls[0][0]).toContain('catalog');
    expect(h.cfg.prompt).toBe(prompt('A', 'hello'));
    expect(h.base.deferredPluginSkillCatalog).toBe('<botmux_skills_refresh>catalog</botmux_skills_refresh>');
    expect(h.base.deferredPluginSkillCatalogFingerprint).toBe('catalog-fingerprint');
    expect(h.base.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
    expect(h.lease.release).toHaveBeenCalledTimes(1);
    expect(h.engines[0].stopAndWait.mock.invocationCallOrder[0]).toBeLessThan(h.lease.release.mock.invocationCallOrder[0]);
  });

  it('reports a later busy follow-up as an adapter write after RPC not-sent paste fallback', async () => {
    const fallback = engageHarness({ firstOutcome: 'not-sent', receipt: acceptedOld });
    await expect(fallback.engage()).resolves.toBe('not-engaged');
    expect(fallback.cfg.codexRpcInput).toBe(true);
    expect(fallback.base.codexRpcEngine).toBeUndefined();

    const h = rpcHarness();
    h.scope.lastInitConfig = fallback.cfg;
    h.scope.codexRpcEngine = fallback.base.codexRpcEngine;
    Object.assign(h.scope, { currentBotmuxTurnId: 'om_active', isPromptReady: false });
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
      turnId: 'om_next', dispatchAttempt: 1, content: prompt('A', 'hello'),
    });
    h.scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted: true }));
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
    expect(h.scope.send.mock.calls.map(([event]: any[]) => event)
      .filter((event: any) => event.type === 'type_ahead_delivered')).toEqual([{
        type: 'type_ahead_delivered', turnId: 'om_next', writeId: expect.any(String), delivery: { channel: 'adapter-write' },
      }]);
  });

  it.each(['false', 'throw'] as const)('keeps a not-sent RPC lease when final teardown cannot prove death (%s)', async mode => {
    const h = engageHarness({ firstOutcome: 'not-sent', receipt: acceptedOld, stopAndWaitOutcome: mode });
    await expect(h.engage()).resolves.toBe('not-engaged');
    expect(h.lease.markDeathUnproven).toHaveBeenCalledWith(4242);
    expect(h.lease.release).not.toHaveBeenCalled();
  });

  it('consumes the catalog with an accepted fresh first turn and fingerprints the sent text', async () => {
    const h = engageHarness({ firstOutcome: 'accepted' });
    await expect(h.engage()).resolves.toBe('accepted');
    const sent = h.engines[0].sendFirstTurn.mock.calls[0][0];
    expect(sent).toBe(`${prompt('A', 'hello')}\n\n<botmux_skills_refresh>catalog</botmux_skills_refresh>`);
    expect(h.base.deferredPluginSkillCatalog).toBeNull();
    expect(h.base.deferredPluginSkillCatalogFingerprint).toBeUndefined();
    expect(h.base.deliveredPluginSkillCatalogFingerprint).toBe('catalog-fingerprint');
    expect(h.base.activateRpcTurnLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'om_first' }), sent, false, expect.anything(), true,
    );
    expect(h.base.lastInitConfig.traexNativeContextReceipt).toMatchObject({
      nativeThreadId: 'thread-fresh', turnId: 'om_first', status: 'accepted',
    });
    // The app-server reports auto-compaction: the next write must resend.
    h.engines[0].opts.onContextCompacted('thread-fresh');
    expect(h.base.lastInitConfig.traexNativeContextReceipt).toMatchObject({
      nativeThreadId: 'thread-fresh', status: 'unknown',
    });
  });

  it('admits the RPC app-server with the frozen snapshot and records its pid', async () => {
    const h = engageHarness({ firstOutcome: 'accepted' });
    await expect(h.engage()).resolves.toBe('accepted');
    expect(h.base.acquireTraexRuntimeLease).toHaveBeenCalledTimes(1);
    expect(h.engines[0].opts.cliBin).toBe('/snapshots/combo-a/traex');
    expect(h.engines[0].opts.env).toMatchObject({
      TRAEX_CODE_MODE_HOST_PATH: '/snapshots/combo-a/helper',
      BOTMUX_TRAEX_OCCUPANT_ID: 'occupant-a',
      BOTMUX_TRAEX_DOMAIN_KEY: 'domain-a',
    });
    expect(h.lease.markRunning).toHaveBeenCalledWith(4242, 'start-4242');
  });

  it('does not construct an engine for an opening cancelled while the gate was waiting', async () => {
    const h = engageHarness({ resume: false });
    h.base.cancelledQueuedTurnIds.add('om_first');
    await expect(h.engageRaw()).rejects.toBeInstanceOf(h.base.CliSpawnSupersededError);
    expect(h.engines).toHaveLength(0);
    expect(h.lease.abandon).toHaveBeenCalledTimes(1);
    expect(h.lease.markRunning).not.toHaveBeenCalled();
  });

  it.each(['false', 'throw'] as const)('retains a spawned RPC lease when stopAndWait cannot prove group death (%s)', async mode => {
    let openA!: () => void;
    const gateA = new Promise<void>(resolve => { openA = resolve; });
    const h = engageHarness({ resume: true, startGates: [gateA] });
    let generation = 0;
    h.base.rpcEngagementFence = {
      begin: () => ++generation, isCurrent: (token: number) => token === generation,
      isLive: () => true, markDead: () => undefined,
    };
    const resultA = h.engageRaw().then(outcome => ({ outcome }), error => ({ error }));
    for (let i = 0; i < 30 && h.engines.length === 0; i++) await Promise.resolve();
    if (mode === 'throw') h.engines[0].stopAndWait.mockRejectedValue(new Error('unverified descendant'));
    else h.engines[0].stopAndWait.mockResolvedValue(false);
    const resultB = h.engageRaw();
    openA();
    const a = await resultA;
    expect((a as any).error).toBeInstanceOf(h.base.CliSpawnSupersededError);
    await expect(resultB).resolves.toBe('resumed');
    expect(h.engines[0].stopAndWait).toHaveBeenCalled();
    expect(h.lease.release).not.toHaveBeenCalled();
    expect(h.lease.abandon).not.toHaveBeenCalled();
    expect(h.lease.markDeathUnproven).toHaveBeenCalledWith(4242);
  });

  it('abandons a stale pre-spawn lease without publishing over the replacement', async () => {
    const h = engageHarness({ resume: true });
    let grantA!: (value: { kind: 'granted'; lease: any }) => void;
    const gateA = new Promise<{ kind: 'granted'; lease: any }>(resolve => { grantA = resolve; });
    const leaseB = {
      ...h.lease, occupantId: 'occupant-b',
      markRunning: vi.fn(async () => {}), release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    };
    h.base.acquireTraexRuntimeLease = vi.fn()
      .mockImplementationOnce(() => gateA)
      .mockResolvedValueOnce({ kind: 'granted', lease: leaseB });
    let generation = 0;
    h.base.rpcEngagementFence = {
      begin: () => ++generation,
      isCurrent: (token: number) => token === generation,
      isLive: () => true,
      markDead: () => undefined,
    };
    const resultA = h.engageRaw().then(
      outcome => ({ outcome }), error => ({ error }),
    );
    for (let i = 0; i < 30 && h.base.acquireTraexRuntimeLease.mock.calls.length === 0; i++) await Promise.resolve();
    const resultB = h.engageRaw();
    grantA({ kind: 'granted', lease: h.lease });
    const a = await resultA;
    expect((a as any).error).toBeInstanceOf(h.base.CliSpawnSupersededError);
    await expect(resultB).resolves.toBe('resumed');
    expect(h.lease.abandon).toHaveBeenCalledTimes(1);
    expect(h.lease.release).not.toHaveBeenCalled();
    expect(h.lease.markRunning).not.toHaveBeenCalled();
    expect(h.engines).toHaveLength(1);
    expect(h.base.traexRpcLeaseContext?.lease).toBe(leaseB);
  });

  it('keeps overlapping engagements on their own lease contexts', async () => {
    let openA!: () => void;
    let openB!: () => void;
    const startGates = [
      new Promise<void>(resolve => { openA = resolve; }),
      new Promise<void>(resolve => { openB = resolve; }),
    ];
    const h = engageHarness({ resume: true, startGates });
    const leaseB = {
      ...h.lease,
      occupantId: 'occupant-b',
      domain: { ...h.lease.domain, domainKey: 'domain-b' },
      snapshot: { ...h.lease.snapshot, traexPath: '/snapshots/combo-b/traex', dir: '/snapshots/combo-b' },
      markRunning: vi.fn(async () => {}), release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    };
    h.base.acquireTraexRuntimeLease = vi.fn()
      .mockResolvedValueOnce({ kind: 'granted', lease: h.lease })
      .mockResolvedValueOnce({ kind: 'granted', lease: leaseB });
    let generation = 0;
    h.base.rpcEngagementFence = {
      begin: () => ++generation,
      isCurrent: (token: number) => token === generation,
      isLive: () => true,
      markDead: () => undefined,
    };
    h.base.settleTraexRpcLease = loadWorkerFunction('settleTraexRpcLease', h.base);
    const waitForEngines = async (count: number) => {
      for (let i = 0; i < 30 && h.engines.length !== count; i++) await Promise.resolve();
      expect(h.engines).toHaveLength(count);
    };

    const resultA = h.engageRaw().then(
      outcome => ({ outcome }),
      error => ({ error }),
    );
    await waitForEngines(1);
    const resultB = h.engageRaw();
    await waitForEngines(2);

    openA();
    const a = await resultA;
    expect((a as any).error).toBeInstanceOf(h.base.CliSpawnSupersededError);
    expect(h.lease.markRunning).toHaveBeenCalledWith(4242, 'start-4242');
    expect(h.engines[0].stopAndWait).toHaveBeenCalled();
    expect(h.engines[0].stopAndWait.mock.invocationCallOrder[0]).toBeLessThan(h.lease.release.mock.invocationCallOrder[0]);
    expect(h.lease.release).toHaveBeenCalledTimes(1);
    expect(leaseB.markRunning).not.toHaveBeenCalled();
    expect(leaseB.release).not.toHaveBeenCalled();
    expect(leaseB.abandon).not.toHaveBeenCalled();
    // B is still inside start(): its granted lease stays local and cannot be
    // overwritten by A's late cleanup or published as the active generation.
    expect(h.base.traexRpcLeaseContext).toBeUndefined();
    expect(h.base.pendingRpcEngagement?.lease?.lease).toBe(leaseB);

    openB();
    await expect(resultB).resolves.toBe('resumed');
    expect(leaseB.markRunning).toHaveBeenCalledWith(4243, 'start-4243');
    expect(leaseB.release).not.toHaveBeenCalled();
    expect(leaseB.abandon).not.toHaveBeenCalled();
    expect(h.base.codexRpcEngine).toBe(h.engines[1]);
    expect(h.base.traexRpcLeaseContext?.lease).toBe(leaseB);
  });

  it('refuses an unadmitted RPC start before constructing the app-server', async () => {
    const h = engageHarness({ firstOutcome: 'accepted' });
    h.base.acquireTraexRuntimeLease = vi.fn(async () => ({ kind: 'error', reason: 'snapshot-failed', detail: 'bad' }));
    await expect(h.engage()).rejects.toThrow('TRAE runtime gate refused the RPC start');
    expect(h.engines).toHaveLength(0);
  });

  it('promotes Codex RPC pendingInitialSkillCatalogFingerprint only on non-not-sent current engagement', async () => {
    // 1. Accepted Codex RPC fresh turn promotes pending fingerprint
    const accepted = engageHarness({ firstOutcome: 'accepted' });
    accepted.cfg.cliId = 'codex';
    accepted.base.lastInitConfig.cliId = 'codex';
    accepted.base.realpathSync = (p: string) => p;
    accepted.base.deferredPluginSkillCatalog = null;
    accepted.base.deferredPluginSkillCatalogFingerprint = undefined;
    accepted.base.pendingInitialSkillCatalogFingerprint = 'fp-codex-1';
    await expect(accepted.engage()).resolves.toBe('accepted');
    expect(accepted.base.deliveredPluginSkillCatalogFingerprint).toBe('fp-codex-1');
    expect(accepted.base.pendingInitialSkillCatalogFingerprint).toBeUndefined();

    // 2. not-sent paste fallback keeps pending fingerprint intact
    const notSent = engageHarness({ firstOutcome: 'not-sent' });
    notSent.cfg.cliId = 'codex';
    notSent.base.lastInitConfig.cliId = 'codex';
    notSent.base.realpathSync = (p: string) => p;
    notSent.base.deferredPluginSkillCatalog = null;
    notSent.base.deferredPluginSkillCatalogFingerprint = undefined;
    notSent.base.pendingInitialSkillCatalogFingerprint = 'fp-codex-2';
    await expect(notSent.engage()).resolves.toBe('not-engaged');
    expect(notSent.base.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
    expect(notSent.base.pendingInitialSkillCatalogFingerprint).toBe('fp-codex-2');

    // 3. Superseded engagement must not clobber the replacement generation's fingerprint
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
    const superseded = engageHarness({ firstOutcome: 'accepted' });
    superseded.cfg.cliId = 'codex';
    superseded.base.lastInitConfig.cliId = 'codex';
    superseded.base.realpathSync = (p: string) => p;
    superseded.base.deferredPluginSkillCatalog = null;
    superseded.base.deferredPluginSkillCatalogFingerprint = undefined;
    superseded.base.pendingInitialSkillCatalogFingerprint = 'fp-gen-1';
    let currentGen = 0;
    superseded.base.rpcEngagementFence = {
      begin: () => ++currentGen,
      isCurrent: (token: number) => token === currentGen,
      isLive: () => true,
      markDead: () => undefined,
    };
    const origCtor = superseded.base.CodexRpcEngine;
    superseded.base.CodexRpcEngine = class extends origCtor {
      constructor(opts: any) {
        super(opts);
        this.sendFirstTurn = vi.fn(async () => {
          await sendGate;
          return { outcome: 'accepted', nativeTurnId: 'native-1' };
        });
      }
    };
    const pendingAttempt = superseded.engageRaw();
    for (let i = 0; i < 30 && superseded.engines.length === 0; i++) await Promise.resolve();
    // Replacement generation supersedes this attempt and stages its own fingerprint
    currentGen += 1;
    superseded.base.pendingInitialSkillCatalogFingerprint = 'fp-gen-2';
    releaseSend();
    await expect(pendingAttempt).rejects.toBeInstanceOf(superseded.base.CliSpawnSupersededError);
    expect(superseded.base.pendingInitialSkillCatalogFingerprint).toBe('fp-gen-2');
    expect(superseded.base.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
  });
});

describe('trigger environment overrides in RPC engagement', () => {
  it('layers request env over the composed session env and keeps the authenticated owner pinned', async () => {
    const h = engageHarness({ firstOutcome: 'accepted' });
    h.cfg.ownerOpenId = 'ou_owner_fixture';
    h.cfg.env = {
      PROVIDER_API_KEY: 'bot-config-key',
      ANTHROPIC_BASE_URL: 'https://bot.example.invalid',
    };
    h.cfg.triggerEnv = { PROVIDER_API_KEY: 'request-key', PROVIDER_REGION: 'example' };
    await h.engage();
    const engineEnv = h.engines[0]!.opts.env as Record<string, string>;
    // Per-request overrides win over the daemon-composed session env.
    expect(engineEnv.PROVIDER_API_KEY).toBe('request-key');
    expect(engineEnv.PROVIDER_REGION).toBe('example');
    // Unrelated session env survives the overlay.
    expect(engineEnv.ANTHROPIC_BASE_URL).toBe('https://bot.example.invalid');
    // Owner identity is pinned after the config-controlled merge and cannot be
    // touched by the request env layer (reserved keys are sanitized earlier).
    expect(engineEnv.BOTMUX_OWNER_OPEN_ID).toBe('ou_owner_fixture');
    expect(engineEnv.__OWNER_OPEN_ID).toBe('ou_owner_fixture');
  });

  it('fails closed when request env smuggles reserved owner keys through worker re-sanitization', () => {
    const h = engageHarness({});
    const validatedLaunchEnv = loadWorkerFunction<(cfg: any) => Record<string, string> | undefined>(
      'validatedLaunchEnv',
      h.base,
    );
    expect(() => validatedLaunchEnv({
      triggerEnv: {
        PROVIDER_API_KEY: 'fixture-key',
        BOTMUX_OWNER_OPEN_ID: 'ou_forged',
        __OWNER_OPEN_ID: 'ou_forged_union',
      },
    })).toThrow(/conflict with the model environment policy/);
  });
});
