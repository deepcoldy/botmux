import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as context from '../src/core/traex-native-context.js';
import { CodexRpcDeliveryError, CodexRpcEngine } from '../src/codex-rpc-engine.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { TurnExecutionClock } from '../src/services/turn-execution-clock.js';
import { seedIsolatedCodexHome } from '../src/services/codex-isolated-config.js';
import { validateCodexConfigHome } from '../src/services/codex-config-home.js';
import { botHomePath } from '../src/adapters/cli/read-isolation.js';
import { pendingInputMayFlush } from '../src/utils/pending-input-queue.js';
import { applyOncallBytedcliTraceBinEnv, applyOncallTraceDirEnv, applySessionOwnerEnv, ONCALL_BYTEDCLI_TRACE_BIN_ENV } from '../src/utils/child-env.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { parseScheduledTurnId } from '../src/core/scheduled-turn-provenance.js';
import { botInjectedEnv } from '../src/core/env-policy.js';
import { ensureGatewayEntry, syncGatewayEntry } from '../src/core/plugins/mcp/gateway-installer.js';

const prompt = (role: string, text: string) =>
  `<role>${role}</role>\n\n<user_message>${text}</user_message>`;
const compactPrompt = (role: string, text: string, epoch: number) =>
  `<role inject="compact" compact_epoch="${epoch}" context="group">${role}</role>\n\n<user_message>${text}</user_message>`;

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

  it('does not replay a conditional frozen role after switching to zero injection', async () => {
    const h = rpcHarness();
    h.scope.invalidateTraexNativeContextReceipt('thread');
    h.scope.lastInitConfig.promptInjection = 'none';
    h.scope.pendingMessages[0].content = compactPrompt('ROLE', 'hi', 1);
    await h.flush();
    expect(h.scope.codexRpcEngine.sendTurn.mock.calls[0][0]).toBe('<user_message>hi</user_message>');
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
        type: 'type_ahead_delivered', turnId: 'om_next', writeId: expect.any(String), delivery: { channel: 'rpc', steer: false }, dispatchAttempt: 1,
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

  it.each(['accepted', 'unknown'] as const)('resends the role after native compaction invalidates a %s receipt', async status => {
    const h = rpcHarness();
    h.scope.lastInitConfig.traexNativeContextReceipt = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('A', 'first'), 'thread'), 'om_first', status,
    );
    h.scope.invalidateTraexNativeContextReceipt('other-thread');
    expect(h.scope.lastInitConfig.traexNativeContextReceipt.compacted).toBeUndefined();

    h.scope.invalidateTraexNativeContextReceipt('thread');
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toMatchObject({ nativeThreadId: 'thread', status: 'unknown' });
    expect(h.scope.send).toHaveBeenCalledWith({
      type: 'traex_native_context_receipt',
      receipt: expect.objectContaining({ nativeThreadId: 'thread', status: 'unknown' }),
    });
    h.scope.pendingMessages[0].content = compactPrompt('A', 'after compaction', 1);
    await h.flush();
    expect(h.scope.codexRpcEngine.sendTurn.mock.calls[0][0]).toBe(prompt('A', 'after compaction').replace('<role>', '<role context="group">'));
  });

  it('handles a native compaction before the first receipt and filters a frozen role after switching to none', async () => {
    const h = rpcHarness();
    h.scope.invalidateTraexNativeContextReceipt('other');
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toBeUndefined();
    h.scope.invalidateTraexNativeContextReceipt('thread');
    const marked = compactPrompt('latest', 'chat', 1);
    expect(context.prepareTraexNativeContext(marked, 'thread', h.scope.lastInitConfig.traexNativeContextReceipt).content)
      .toContain('latest');
    h.scope.codexRpcEngine = undefined;
    h.scope.lastInitConfig.promptInjection = 'none';
    h.scope.pendingMessages[0].content = marked;
    await h.flush();
    expect(h.scope.cliAdapter.writeInput.mock.calls[0]?.[1]).toBe('<user_message>chat</user_message>');
  });

  it('retries a post-compaction role after an ambiguous write, then stops on native ACK', async () => {
    const h = rpcHarness();
    h.scope.invalidateTraexNativeContextReceipt('thread');
    const marked = compactPrompt('latest', 'chat', 1);
    h.scope.pendingMessages[0].content = marked;
    h.scope.codexRpcEngine.sendTurn = ambiguousSendTurn();
    await h.flush();
    expect(h.scope.codexRpcEngine.sendTurn.mock.calls[0][0]).toContain('latest');
    const receipt = h.scope.lastInitConfig.traexNativeContextReceipt;
    expect(receipt).toMatchObject({ status: 'unknown', compacted: true });
    const retry = context.prepareTraexNativeContext(marked, 'thread', receipt);
    expect(retry.content).toContain('latest');
    const accepted = context.settleTraexNativeContextReceipt(retry, 'retry', 'accepted');
    expect(context.prepareTraexNativeContext(marked, 'thread', accepted).content).not.toContain('latest');
  });

  it('matches a compaction against the active thread even if a stale receipt survived a refork', async () => {
    const h = rpcHarness();
    h.scope.lastInitConfig.traexNativeContextReceipt = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('old', 'hello'), 'old-thread'), 'first', 'accepted',
    );
    h.scope.invalidateTraexNativeContextReceipt('thread');
    h.scope.pendingMessages[0].content = compactPrompt('latest', 'chat', 1);
    await h.flush();
    expect(h.scope.codexRpcEngine.sendTurn.mock.calls[0][0]).toContain('latest');
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toMatchObject({ nativeThreadId: 'thread', status: 'accepted' });
  });

  it('does not let an older RPC ACK overwrite a compaction observed after dispatch', async () => {
    const h = rpcHarness();
    h.scope.lastInitConfig.traexNativeContextReceipt = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('old', 'hello'), 'thread'), 'first', 'accepted',
    );
    const marked = compactPrompt('latest', 'chat', 0);
    h.scope.pendingMessages[0].content = '<project_group_mode>new</project_group_mode>\n\n' + marked;
    h.scope.codexRpcEngine.sendTurn = vi.fn(async (_text: string, _id: unknown, opts?: SendTurnOpts) => {
      opts?.onDispatch?.();
      h.scope.invalidateTraexNativeContextReceipt('thread');
      return { nativeTurnId: 'native' };
    });
    await h.flush();
    expect(h.scope.codexRpcEngine.sendTurn.mock.calls[0][0]).not.toContain('latest');
    const receipt = h.scope.lastInitConfig.traexNativeContextReceipt;
    expect(context.prepareTraexNativeContext(compactPrompt('latest', 'chat', 1), 'thread', receipt).content).toContain('latest');
  });

  it('keeps a compaction pending through a roleless RPC turn with a parked catalog', async () => {
    const h = rpcHarness();
    h.scope.lastInitConfig.traexNativeContextReceipt = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('old', 'hello'), 'thread'), 'first', 'accepted',
    );
    h.scope.invalidateTraexNativeContextReceipt('thread');
    Object.assign(h.scope.pendingMessages[0], {
      content: '<project_group_mode>group</project_group_mode>\n\n<user_message>job</user_message>',
      traexSkillCatalog: '<botmux_skills>catalog</botmux_skills>',
    });
    await h.flush();
    const receipt = h.scope.lastInitConfig.traexNativeContextReceipt;
    expect(receipt).toMatchObject({ status: 'accepted', compacted: true });
    const marked = compactPrompt('latest', 'chat', 1);
    const next = context.prepareTraexNativeContext(marked, 'thread', receipt);
    expect(next.content).toBe(prompt('latest', 'chat').replace('<role>', '<role context="group">'));
    const accepted = context.settleTraexNativeContextReceipt(next, 'chat', 'accepted');
    expect(context.prepareTraexNativeContext(marked, 'thread', accepted).content).toBe('<user_message>chat</user_message>');
  });

  it('keeps a newer ordinary RPC role eligible after a legacy payload writes first', async () => {
    const h = rpcHarness();
    h.scope.lastInitConfig.traexNativeContextReceipt = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('ROLE_A', 'opening'), 'thread'), 'opening', 'accepted',
    );
    const old = { turnId: 'legacy-every', content: prompt('ROLE_A', 'old user').replace('<role>', '<role context="group">') };
    h.scope.invalidateTraexNativeContextReceipt('thread');
    const current = {
      turnId: 'current-every',
      content: '<role compact_epoch="1" context="group">ROLE_B</role>\n\n<user_message>new user</user_message>',
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, old, current);
    await h.flush();
    h.scope.isPromptReady = true;
    await h.flush();

    const sent = h.scope.codexRpcEngine.sendTurn.mock.calls.map(call => call[0]);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe('<user_message>old user</user_message>');
    expect(sent[1]).toBe('<role context="group">ROLE_B</role>\n\n<user_message>new user</user_message>');
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toMatchObject({
      turnId: 'current-every', status: 'accepted', compactionEpoch: 1,
    });
    expect(h.scope.lastInitConfig.traexNativeContextReceipt.compacted).toBeUndefined();
  });

  it('keeps a newer ordinary paste role eligible after a legacy payload writes first', async () => {
    const h = rpcHarness();
    h.scope.codexRpcEngine = undefined;
    h.scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted: true }));
    h.scope.lastInitConfig.traexNativeContextReceipt = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('ROLE_A', 'opening'), 'thread'), 'opening', 'accepted',
    );
    const old = { turnId: 'legacy-paste-every', content: prompt('ROLE_A', 'old paste').replace('<role>', '<role context="group">') };
    h.scope.invalidateTraexNativeContextReceipt('thread');
    const current = {
      turnId: 'current-paste-every',
      content: '<role compact_epoch="1" context="group">ROLE_B</role>\n\n<user_message>new paste</user_message>',
    };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, old, current);
    await h.flush();
    h.scope.isPromptReady = true;
    await h.flush();

    const sent = h.scope.cliAdapter.writeInput.mock.calls.map(call => call[1]);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe('<user_message>old paste</user_message>');
    expect(sent[1]).toBe('<role context="group">ROLE_B</role>\n\n<user_message>new paste</user_message>');
    expect(h.scope.lastInitConfig.traexNativeContextReceipt.compacted).toBeUndefined();
  });

  it('keeps a newer RPC role eligible after an older pre-compaction payload writes first', async () => {
    const h = rpcHarness();
    h.scope.lastInitConfig.traexNativeContextReceipt = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('ROLE_A', 'opening'), 'thread'), 'opening', 'accepted',
    );
    const old = { turnId: 'old-queued', content: compactPrompt('ROLE_A', 'old user', 0) };
    h.scope.invalidateTraexNativeContextReceipt('thread');
    const current = { turnId: 'new-after-compaction', content: compactPrompt('ROLE_B', 'new user', 1) };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, old, current);
    await h.flush();
    h.scope.isPromptReady = true;
    await h.flush();

    const sent = h.scope.codexRpcEngine.sendTurn.mock.calls.map(call => call[0]);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe('<user_message>old user</user_message>');
    expect(sent[1]).toContain('ROLE_B');
    expect(sent[1]).not.toContain('compact_epoch');
    expect(h.scope.lastInitConfig.traexNativeContextReceipt).toMatchObject({
      turnId: 'new-after-compaction', status: 'accepted', compactionEpoch: 1,
    });
    expect(h.scope.lastInitConfig.traexNativeContextReceipt.compacted).toBeUndefined();
  });

  it('keeps a newer paste role eligible after an older pre-compaction payload writes first', async () => {
    const h = rpcHarness();
    h.scope.codexRpcEngine = undefined;
    h.scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted: true }));
    h.scope.lastInitConfig.traexNativeContextReceipt = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('ROLE_A', 'opening'), 'thread'), 'opening', 'accepted',
    );
    const old = { turnId: 'old-paste', content: compactPrompt('ROLE_A', 'old paste', 0) };
    h.scope.invalidateTraexNativeContextReceipt('thread');
    const current = { turnId: 'new-paste', content: compactPrompt('ROLE_B', 'new paste', 1) };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, old, current);
    await h.flush();
    h.scope.isPromptReady = true;
    await h.flush();

    const sent = h.scope.cliAdapter.writeInput.mock.calls.map(call => call[1]);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe('<user_message>old paste</user_message>');
    expect(sent[1]).toContain('ROLE_B');
    expect(sent[1]).not.toContain('compact_epoch');
    expect(h.scope.lastInitConfig.traexNativeContextReceipt.compacted).toBeUndefined();
  });

  it.each([[false, true], [true, false], [true, true]])('removes internal role metadata from paste fallback (compacted=%s, submitted=%s)', async (compacted, submitted) => {
    const h = rpcHarness();
    h.scope.codexRpcEngine = undefined;
    h.scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted }));
    h.scope.lastInitConfig.traexNativeContextReceipt = context.settleTraexNativeContextReceipt(
      context.prepareTraexNativeContext(prompt('old', 'hello'), 'thread'), 'first', 'accepted',
    );
    if (compacted) h.scope.invalidateTraexNativeContextReceipt('thread');
    const user = '<user_message>literal <role inject="compact" context="group">quoted</role></user_message>';
    const role = '<role context="group">latest</role>\n\n';
    h.scope.pendingMessages[0].content = role.replace('<role ', `<role inject="compact" compact_epoch="${compacted ? 1 : 0}" `) + user;
    await h.flush();
    expect(h.scope.cliAdapter.writeInput.mock.calls[0]?.[1]).toBe((compacted ? role : '') + user);
    expect(!!h.scope.lastInitConfig.traexNativeContextReceipt.compacted).toBe(compacted && !submitted);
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
    }
    async startThread() { this.activeThreadId = 'thread-fresh'; return 'thread-fresh'; }
    async resumeThread(id: string) { this.activeThreadId = id; return id; }
  }
  const noop = () => undefined;
  const base: Record<string, any> = {
    ...context,
    parseScheduledTurnId,
    CodexRpcEngine: FakeEngine,
    CliSpawnSupersededError: class extends Error {},
    CodexRpcEngineDiedDuringEngagementError: class extends Error {},
    randomBytes, currentBotmuxTurnId: undefined, followBotTraeHome: noop, larkUserNative: noop, homedir: () => '/home/fake', join: (...parts: string[]) => parts.join('/'), delimiter,
    codexRpcEligible: () => true, sandboxEnabled: () => false,
    stopCodexRpcEngine: vi.fn(),
    resolveCommandEntry: (path: string) => path,
    resolveInstallIdentity: () => ({}),
    rpcEngagementFence: { begin: () => 1, isCurrent: () => true, isLive: () => true, markDead: noop },
    closeRequested: false,
    cancelledQueuedTurnIds: new Set(),
    pendingRpcEngagement: undefined,
    cliSpawnGeneration: 1,
    createCliAdapterSync: () => ({ resolvedBin: '/bin/traex' }),
    // PR #4811: engageCodexRpc pins CODEX_HOME through this real helper; the
    // strict engage scope throws on any unstubbed worker global.
    validateCodexConfigHome,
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
    applySessionOwnerEnv, applyOncallTraceDirEnv, applyOncallBytedcliTraceBinEnv, applySessionTagPathEnv: noop, usesLarkToolBinding: () => false, isWorkflowWorker: () => false, workflowLarkBindingMode: () => false,
    cleanupLarkToolBinding: noop, resolveIdentityStorageModel: () => 'none',
    prepareTurnGitConfigEnv: noop, parseDaemonIpcPort: noop, prepareLarkToolEnv: noop,
    workerCliExecutionReport: () => undefined,
    protectedMcpRedactedEnvKeys: () => [], traexNativeSubagentHookConfig: noop,
    nativeSubagentRuntimeHookCommand: noop, bridgeCodexUserInput: noop, handleRpcTurnTerminal: noop,
    codexCleanupLaunchTarget: undefined, freezeCodexCleanupLaunch: noop,
    registerRpcEnginePidMarker: () => 'marker', clearRpcEnginePidMarker: noop,
    publishLocalProcessAttestation: vi.fn(),
    installAwaitingRpcActivation: vi.fn(), clearAwaitingRpcActivation: vi.fn(),
    codexRolloutProbe: vi.fn(), acknowledgeNativeInputConsumed: vi.fn(), recordStructuredInput: vi.fn(),
    durableTurnInFlight: false, shouldPreMarkFirstTurn: (outcome: string) => outcome === 'accepted',
    activateRpcTurnLifecycle: vi.fn(() => true), deferredFreshRpcTurn: undefined,
    codexBridgeMarkPendingTurn: vi.fn(() => 'om_first'), installRpcLifecycleFailClosedOwner: vi.fn(),
    awaitingRpcActivationReplayAnchorMs: () => 1,
    codexRpcEngine: undefined, taskContinuationRpcGeneration: undefined,
    // The runtime-plugin gate in engageCodexRpc reads the startup-captured
    // module global; AST-extracted harness functions can't see worker module
    // bindings, so the fixture explicitly models the default (plugin off).
    runtimePlugin: undefined,
    remoteWsUrl: undefined, remoteThreadId: undefined, persistCliSessionId: vi.fn(),
    syncFreshCodexNativeSessionTitle: vi.fn(async () => {}),
    deferredPluginSkillCatalog: '<botmux_skills_refresh>catalog</botmux_skills_refresh>',
    deferredPluginSkillCatalogDigest: 'catalog-version',
    deferredPluginSkillCatalogFingerprint: 'catalog-fingerprint',
    deliveredPluginSkillCatalogFingerprint: undefined,
    noteDeliveredPromptCatalogDelivery: noop,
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
    base, cfg, engines,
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
  it('prepares the isolated home before plugin generation and reconciles its gateway from the current manifest', async () => {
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
        syncGatewayEntry: vi.fn(() => ({})),
        refreshCliPluginGeneration: vi.fn(() => {
          expect(env.CODEX_HOME).toBe(realpathSync(home));
          expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe('model = "fixture-model"\n');
        }),
        config: { session: { dataDir: env.SESSION_DATA_DIR } },
        readSessionMcpRuntimeManifest: () => null,
        stopSessionMcpGatewayHost: vi.fn(), clearMcpGatewayLaunchRecord: vi.fn(),
      };
      scope.prepareIsolatedCodexRpcHome = loadWorkerFunction('prepareIsolatedCodexRpcHome', scope);
      const prepare = loadWorkerFunction('prepareCliPluginGenerationAndGateway', scope);
      await prepare(cfg, { id: 'codex', mcpGateway: { format: 'codex-toml', configPath: join(host, '.codex', 'config.toml') } }, false, true);
      expect(scope.refreshCliPluginGeneration).toHaveBeenCalledOnce();
      expect(scope.syncGatewayEntry).toHaveBeenCalledWith({
        id: 'codex', mcpGateway: { format: 'codex-toml', configPath: join(realpathSync(home), 'config.toml') },
      }, { required: undefined, lockConfig: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes a stale isolated Codex gateway when the registry has no MCP contributions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codex-rpc-empty-mcp-'));
    const previousDataDir = process.env.SESSION_DATA_DIR;
    try {
      const home = join(root, 'bots', 'cli_fixture', 'codex');
      const host = join(root, 'host');
      const hostConfig = join(host, '.codex', 'config.toml');
      mkdirSync(dirname(hostConfig), { recursive: true });
      writeFileSync(hostConfig, 'model = "fixture-model"\n');
      expect(ensureGatewayEntry({
        id: 'codex', mcpGateway: { format: 'codex-toml', configPath: hostConfig },
      }).state).toBe('installed');
      const env: NodeJS.ProcessEnv = { SESSION_DATA_DIR: join(root, 'data') };
      process.env.SESSION_DATA_DIR = env.SESSION_DATA_DIR;
      const cfg = { cliId: 'codex', codexAuthSync: 'isolated', larkAppId: 'cli_fixture', sessionId: 'fixture' };
      const scope: Record<string, any> = {
        process: { env }, dirname, join, botHomePath, realpathSync,
        seedIsolatedCodexHome: (opts: Parameters<typeof seedIsolatedCodexHome>[0]) =>
          seedIsolatedCodexHome({ ...opts, hostHome: host }),
        log: vi.fn(),
        withFileLockSync: (_path: string, fn: () => unknown) => fn(),
        syncGatewayEntry,
        ensureGatewayEntry,
        refreshCliPluginGeneration: vi.fn(),
        config: { session: { dataDir: env.SESSION_DATA_DIR } },
        readSessionMcpRuntimeManifest: () => null,
        stopSessionMcpGatewayHost: vi.fn(), clearMcpGatewayLaunchRecord: vi.fn(),
      };
      scope.prepareIsolatedCodexRpcHome = loadWorkerFunction('prepareIsolatedCodexRpcHome', scope);
      const prepare = loadWorkerFunction('prepareCliPluginGenerationAndGateway', scope);
      await prepare(cfg, { id: 'codex', mcpGateway: { format: 'codex-toml', configPath: hostConfig } }, false, true);
      const reconciled = readFileSync(join(home, 'config.toml'), 'utf8');
      expect(reconciled).toContain('model = "fixture-model"');
      expect(reconciled).not.toContain('[mcp_servers.botmux]');
    } finally {
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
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

  it('starts the RPC app-server from the configured executable without a snapshot or lease env', async () => {
    const h = engageHarness({ firstOutcome: 'accepted' });
    h.base.createCliAdapterSync = () => ({ resolvedBin: '/custom/traex' });
    h.cfg.cliPathOverride = '/custom/traex';
    await expect(h.engage()).resolves.toBe('accepted');
    expect(h.engines[0].opts.cliBin).toBe('/custom/traex');
    expect(h.engines[0].opts.env).not.toHaveProperty('TRAEX_CODE_MODE_HOST_PATH');
    expect(h.engines[0].opts.env).not.toHaveProperty('BOTMUX_TRAEX_OCCUPANT_ID');
    expect(h.engines[0].opts.env).not.toHaveProperty('BOTMUX_TRAEX_DOMAIN_KEY');
    expect(h.base.publishLocalProcessAttestation).toHaveBeenCalledWith(undefined, 4242, {
      engineInstallEntry: '/custom/traex', engineInstallAtSpawn: {},
    });
  });

  it.each([undefined, '/fixture/bytedcli:/usr/bin'])('applies the Oncall bytedcli PATH to the RPC engine with trigger PATH %s', async triggerPath => {
    const h = engageHarness({ firstOutcome: 'accepted' });
    Object.assign(h.cfg, { oncallTraceBytedcli: true, oncallTraceDir: '/fixture/trace' });
    if (triggerPath) h.cfg.triggerEnv = { PATH: triggerPath };
    h.base.buildSessionChildEnv = () => ({ PATH: '/usr/bin:/bin' });
    h.base.sessionBytedcliTracePath = vi.fn((_cfg: unknown, env: NodeJS.ProcessEnv) => '/fixture/shim:' + env.PATH);
    await expect(h.engage()).resolves.toBe('accepted');
    expect(h.engines[0].opts.env.PATH).toBe('/fixture/shim:' + (triggerPath ?? '/usr/bin:/bin'));
    expect(h.engines[0].opts.env[ONCALL_BYTEDCLI_TRACE_BIN_ENV]).toBe('/fixture/shim');
    expect(h.base.sessionBytedcliTracePath).toHaveBeenCalledWith(h.cfg, expect.any(Object), expect.any(Function));
  });

  it.each([
    { name: 'direct trigger PATH', current: '/fixture/bytedcli:/usr/bin', launch: '/fixture/bytedcli:/usr/bin' },
    { name: 'identity prefix before trigger PATH', current: '/fixture/identity:/fixture/bytedcli:/usr/bin', launch: '/fixture/bytedcli:/usr/bin' },
  ])('applies the spawn trace PATH while preserving $name', ({ current, launch }) => {
    const prepare = vi.fn((_cfg: unknown, env: NodeJS.ProcessEnv) => '/fixture/shim:' + env.PATH);
    const apply = loadWorkerFunction<(
      cfg: any, env: NodeJS.ProcessEnv, childEnv: NodeJS.ProcessEnv, scratch: string,
      opts: {
        willReattachPersistent: boolean; remoteBackend: boolean; loopbackShared: boolean; launchPath?: string;
        traceEnv?: NodeJS.ProcessEnv;
      },
    ) => string | undefined>('applySpawnOncallBytedcliTracePath', { sessionBytedcliTracePath: prepare, applyOncallBytedcliTraceBinEnv, delimiter });
    const cfg = { oncallTraceBytedcli: true, oncallTraceDir: '/fixture/trace' };
    const env: NodeJS.ProcessEnv = { PATH: current };
    const traceEnv: NodeJS.ProcessEnv = { PATH: current };
    const childEnv: NodeJS.ProcessEnv = { BOTMUX_DAEMON_IPC_PORT: '17950' };
    const expected = apply(cfg, env, childEnv, '/fixture/tmp', {
      willReattachPersistent: false, remoteBackend: false, loopbackShared: true, launchPath: launch, traceEnv,
    });
    expect(prepare).toHaveBeenCalledWith(cfg, {
      PATH: current, BOTMUX_DAEMON_IPC_PORT: '17950',
    }, expect.any(Function));
    expect(env.PATH).toBe('/fixture/shim:' + current);
    expect(traceEnv.PATH).toBe(env.PATH);
    expect(env[ONCALL_BYTEDCLI_TRACE_BIN_ENV]).toBe('/fixture/shim');
    expect(childEnv[ONCALL_BYTEDCLI_TRACE_BIN_ENV]).toBe('/fixture/shim');
    expect(traceEnv[ONCALL_BYTEDCLI_TRACE_BIN_ENV]).toBe('/fixture/shim');
    // The final trigger-env equality check uses this expected value. It must
    // accept both the trace shim and any earlier identity-wrapper prepend.
    expect(expected).toBe(env.PATH);
  });

  it('recomputes the final expected PATH after an identity prepend', () => {
    const launch = '/fixture/bytedcli:/usr/bin';
    const prepare = vi.fn((_cfg: unknown, env: NodeJS.ProcessEnv) =>
      '/fixture/shim:' + env.PATH!.split(delimiter).filter(part => part !== '/fixture/shim').join(delimiter));
    const apply = loadWorkerFunction<(
      cfg: any, env: NodeJS.ProcessEnv, childEnv: NodeJS.ProcessEnv, scratch: string,
      opts: {
        willReattachPersistent: boolean; remoteBackend: boolean; loopbackShared: boolean; launchPath?: string;
        traceEnv?: NodeJS.ProcessEnv;
      },
    ) => string | undefined>('applySpawnOncallBytedcliTracePath', {
      sessionBytedcliTracePath: prepare, applyOncallBytedcliTraceBinEnv, delimiter,
    });
    const cfg = { oncallTraceBytedcli: true, oncallTraceDir: '/fixture/trace' };
    const env: NodeJS.ProcessEnv = { PATH: launch };
    const childEnv: NodeJS.ProcessEnv = { PATH: launch, BOTMUX_DAEMON_IPC_PORT: '17950' };
    const opts = { willReattachPersistent: false, remoteBackend: false, loopbackShared: true, launchPath: launch };
    const early = apply(cfg, env, childEnv, '/fixture/tmp', opts);
    // The production identity block prepends after the buildArgs-time call.
    env.PATH = ['/fixture/identity', env.PATH].join(delimiter);
    const expected = apply(cfg, env, childEnv, '/fixture/tmp', opts);
    expect(expected).toBe(env.PATH);
    expect(expected).not.toBe(early);
    expect(env.PATH!.endsWith(delimiter + launch)).toBe(true);
    expect(env.PATH!.split(delimiter).filter(part => part === '/fixture/shim')).toHaveLength(1);
  });

  it('captures engine install identity only after the asynchronous launch wait', async () => {
    let release!: () => void;
    const startGate = new Promise<void>(resolve => { release = resolve; });
    const h = engageHarness({ resume: true, startGates: [startGate] });
    h.base.createCliAdapterSync = () => ({ resolvedBin: '/custom/traex' });
    h.cfg.cliPathOverride = '/custom/traex';
    h.base.resolveInstallIdentity = vi.fn(() => 'identity-b');
    const pending = h.engageRaw();
    await vi.waitFor(() => expect(h.engines).toHaveLength(1));
    expect(h.base.resolveInstallIdentity).not.toHaveBeenCalled();
    release();
    await expect(pending).resolves.toBe('resumed');
    expect(h.base.resolveInstallIdentity).toHaveBeenCalledOnce();
    expect(h.base.resolveInstallIdentity).toHaveBeenCalledWith('/custom/traex');
    expect(h.base.publishLocalProcessAttestation).toHaveBeenCalledWith(undefined, 4242, {
      engineInstallEntry: '/custom/traex', engineInstallAtSpawn: 'identity-b',
    });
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
        type: 'type_ahead_delivered', turnId: 'om_next', writeId: expect.any(String), delivery: { channel: 'adapter-write' }, dispatchAttempt: 1,
      }]);
  });

  it('persists a fresh first-turn catalog for accepted delivery but never for an ambiguous frame', async () => {
    const accepted = engageHarness({ firstOutcome: 'accepted' });
    accepted.base.noteDeliveredPromptCatalogDelivery = vi.fn();
    await expect(accepted.engage()).resolves.toBe('accepted');
    expect(accepted.base.noteDeliveredPromptCatalogDelivery).toHaveBeenCalledExactlyOnceWith(
      { cliId: 'traex', cliSessionId: 'thread-fresh' }, { skill: true, wiki: false },
    );

    const ambiguous = engageHarness({ firstOutcome: 'ambiguous' });
    ambiguous.base.noteDeliveredPromptCatalogDelivery = vi.fn();
    await expect(ambiguous.engage()).resolves.toBe('ambiguous');
    expect(ambiguous.base.noteDeliveredPromptCatalogDelivery).not.toHaveBeenCalled();
    // Ambiguous still retains the existing process-local anti-replay boundary.
    expect(ambiguous.base.deliveredPluginSkillCatalogFingerprint).toBe('catalog-fingerprint');
    expect(ambiguous.base.deferredPluginSkillCatalog).toBeNull();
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
