import { isModelRemovalAbort, modelRemovalReceiptKey, shouldInterruptRemovedModel } from '../src/core/model-removal-interrupt.js';
import { sendCriticalControlKey } from '../src/adapters/backend/critical-control-key.js';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { transpileModule, ModuleKind, ScriptTarget } from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { commitDoubaoExportMode, doubaoExportOwnsTerminals } from '../src/services/doubao-export-recovery.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import { isCodexAppCliId } from '../src/adapters/cli/types.js';
import { TraexAutoModelController } from '../src/services/traex-auto-model.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { createSubmitFailureChainController } from '../src/services/submit-failure-chain.js';

// Execute the actual worker handler with a controlled backend. Importing the
// whole worker would start its IPC/runtime; a copy of the handler would miss
// regressions in the ACK ordering we need to exercise here.
const source = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
const start = source.indexOf('const modelRemovalReceipts');
const end = source.indexOf('/** Key name → ANSI escape sequence', start);
if (start < 0 || end < start) throw new Error('Exact interrupt handler not found');
const handler = transpileModule(source.slice(start, end), {
  compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.None },
}).outputText;
const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function harness(delivered = true, interruptKey?: 'ctrlc' | 'esc', cliId = 'codex') {
  const inflightInputs = new InflightInputTracker();
  inflightInputs.onWrite({ content: 'cancelled task', turnId: 'stop' });
  inflightInputs.onWrite({ content: 'next task', turnId: 'next' });
  const pendingMessages = [{ content: 'cancelled task', turnId: 'stop' }, { content: 'next task', turnId: 'next' }];
  const send = vi.fn();
  const control = vi.fn(async () => delivered);
  const controlKey = vi.fn(async (_key: string, action: () => unknown) => action());
  const retireDoubaoBridgeTurnOnInterrupt = vi.fn(() => false);
  const handleCursorStopDelivered = vi.fn();
  const context = createContext({
    activeTranscriptImagePurge: undefined,
    modelRemovalReceipts: new Map(),
    modelRemovalReceiptKey,
    shouldInterruptRemovedModel, publishedActiveRuntime: { model: 'astra' }, publishedActiveRuntimeSeeded: false,
    statuslineLaunchGenAtSpawn: { generation: 1, token: 'launch-1' }, cliSpawnGeneration: 1, cliInterruptGeneration: 0,
    turnTerminalEmitted: vi.fn(() => false),
    workerSessionEventScope: undefined,
    currentBotmuxTurnId: 'stop', currentBotmuxDispatchAttempt: undefined, backend: {}, lastInitConfig: { cliId }, effectiveBackendType: 'pty', isCodexAppCliId,
    codexCliEffortOperation: undefined, cliLifetimeNonce: 1,
    traexAutoModelController: null, traexQuotaPending: undefined, traexModelAccessSwitchNotice: undefined,
    publishActiveRuntime: vi.fn(), emitReadyCodexTurns: vi.fn(),
    cliAdapter: interruptKey ? { id: cliId, interruptKey } : undefined,
    inflightInputs, pendingMessages, send, log: vi.fn(), tuiPromptBlocking: true,
    submitFailureChains: createSubmitFailureChainController(),
    argvDurableInitialPromptCompletion: undefined,
    spawnArgvTurnStartCancelled: false,
    flushPending: vi.fn(), scheduleOneShotAfterAction: vi.fn(),
    runAfterAmbiguousSubmissionWrites: async (_backend: unknown, action: () => unknown) => action(),
    sendCriticalControlKey: controlKey,
    sendTermActionOnce: control,
    retireDoubaoBridgeTurnOnInterrupt,
    prepareDoubaoStopBarrier: vi.fn(),
    handleCursorStopDelivered,
  });
  context.nativeSessionForkPending = loadWorkerFunction('nativeSessionForkPending', context);
  context.waitForDoubaoSubmissionBeforeStop = loadWorkerFunction('waitForDoubaoSubmissionBeforeStop', context);
  context.holdTraexRecoveryForStop = loadWorkerFunction('holdTraexRecoveryForStop', context);
  context.settleStoppedTraexRecovery = loadWorkerFunction('settleStoppedTraexRecovery', context);
  runInContext(handler, context);
  const interrupt = () => runInContext("handleExactTurnInterrupt('request', 'stop')", context) as Promise<void>;
  const interruptRemoved = (models = ['5.6']) => runInContext(
    "handleExactTurnInterrupt('request', 'stop', removal)", Object.assign(context, {
      removal: { model: 'astra', launchGeneration: 'launch-1',
        observation: { availableModels: models, fetchedAtMs: Date.now() } },
    }),
  ) as Promise<void>;
  const replay = () => { inflightInputs.onCliExit(); return inflightInputs.takeCarryOver().map(item => item.turnId); };
  return { context, pendingMessages, send, control, controlKey, retireDoubaoBridgeTurnOnInterrupt, handleCursorStopDelivered, interrupt, interruptRemoved, replay, inflightInputs };
}

describe('worker exact interrupt acknowledgement and crash replay', () => {
  function doubaoHarness(delivered = true) {
    const h = harness(delivered, 'esc', 'doubao');
    const directory = mkdtempSync(join(tmpdir(), 'doubao-stop-barrier-'));
    directories.push(directory);
    const queue = new CodexBridgeQueue(() => 0);
    queue.mark('stop', 'cancelled task', 0);
    queue.ingest([{ kind: 'user', uuid: 'native-stop', timestampMs: 0, text: 'cancelled task' }]);
    Object.assign(h.context, { config: { session: { dataDir: directory } }, codexBridgeQueue: queue,
      codexBridgeRolloutPath: 'trajectory', inputDeliveryObservedCliSessionId: '38451111111111111',
      lastResolvedSandboxMode: undefined, structuredBridgeIs: (id: string) => id === 'doubao',
      commitDoubaoExportMode, doubaoExportOwnsTerminals, codexBridgeIngest: vi.fn(), isPromptReady: true });
    h.context.prepareDoubaoStopBarrier = loadWorkerFunction('prepareDoubaoStopBarrier', h.context);
    h.context.retireDoubaoBridgeTurnOnInterrupt = loadWorkerFunction('retireDoubaoBridgeTurnOnInterrupt', h.context);
    return { ...h, directory, queue };
  }

  it('commits the Doubao source barrier before delivering the stop key and retiring its owner', async () => {
    const h = doubaoHarness();
    h.control.mockImplementation(async () => {
      expect(doubaoExportOwnsTerminals(h.directory, 'trajectory')).toBe(true);
      expect(h.queue.peek()).toHaveLength(1);
      return true;
    });
    await h.interrupt();
    expect(h.queue.peek()).toEqual([]);
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ delivered: true }));
  });

  it('protects an accepted Doubao input even before the transcript poll establishes its native start', async () => {
    const h = doubaoHarness();
    h.queue.clearPending();
    h.queue.mark('stop', 'cancelled task', 0);
    await h.interrupt();
    expect(doubaoExportOwnsTerminals(h.directory, 'trajectory')).toBe(true);
    expect(h.queue.peek()).toEqual([]);
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ delivered: true }));
  });

  it('waits for input receipt bookkeeping before choosing the Doubao terminal source', async () => {
    const h = doubaoHarness();
    h.context.inputDeliveryObservedCliSessionId = undefined;
    h.context.cliSubmissionInFlight = { item: { turnId: 'stop' }, generation: 1 };
    h.context.cliSpawnGeneration = 1;
    const stopping = h.interrupt();
    await new Promise(resolve => setImmediate(resolve));
    expect(h.control).not.toHaveBeenCalled();
    h.context.inputDeliveryObservedCliSessionId = '38451111111111111';
    h.context.cliSubmissionInFlight = null;
    await stopping;
    expect(doubaoExportOwnsTerminals(h.directory, 'trajectory')).toBe(true);
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ delivered: true }));
  });

  it('does not claim or dispatch an unsafe managed stop when its source checkpoint fails, and retries after repair', async () => {
    const h = doubaoHarness();
    const barrier = join(h.directory, 'doubao-export');
    writeFileSync(barrier, 'not a directory');
    await h.interrupt();
    expect(h.control).not.toHaveBeenCalled();
    expect(h.queue.peek()).toHaveLength(1);
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ delivered: false, reason: 'delivery_failed' }));
    rmSync(barrier);
    await h.interrupt();
    expect(h.control).toHaveBeenCalledOnce();
    expect(h.queue.peek()).toEqual([]);
    expect(doubaoExportOwnsTerminals(h.directory, 'trajectory')).toBe(true);
  });

  it('keeps a committed source barrier when the stop key is not delivered and safely reuses it on retry', async () => {
    const h = doubaoHarness(false);
    await h.interrupt();
    expect(doubaoExportOwnsTerminals(h.directory, 'trajectory')).toBe(true);
    expect(h.queue.peek()).toHaveLength(1);
    h.control.mockResolvedValue(true);
    await h.interrupt();
    expect(h.queue.peek()).toEqual([]);
    expect(h.send).toHaveBeenLastCalledWith(expect.objectContaining({ delivered: true }));
  });

  it('does not treat a visible marker from an uncertain durability checkpoint as a successful stop preparation', async () => {
    const h = doubaoHarness();
    const checkpoint = vi.fn((directory: string, path: string) => {
      commitDoubaoExportMode(directory, path);
      throw new Error('directory durability checkpoint failed after rename');
    });
    h.context.commitDoubaoExportMode = checkpoint;
    await h.interrupt();
    expect(doubaoExportOwnsTerminals(h.directory, 'trajectory')).toBe(true);
    await h.interrupt();
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(h.control).not.toHaveBeenCalled();
    expect(h.queue.peek()).toHaveLength(1);
    checkpoint.mockImplementation(commitDoubaoExportMode);
    await h.interrupt();
    expect(h.control).toHaveBeenCalledOnce();
    expect(h.queue.peek()).toEqual([]);
  });

  it('does not perform another source checkpoint after the stop key is delivered', async () => {
    const h = doubaoHarness();
    const checkpoint = vi.fn(commitDoubaoExportMode);
    h.context.commitDoubaoExportMode = checkpoint;
    h.control.mockImplementation(async () => {
      checkpoint.mockImplementation(() => { throw new Error('checkpoint unavailable after key delivery'); });
      return true;
    });
    await h.interrupt();
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(h.queue.peek()).toEqual([]);
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ delivered: true }));
  });

  it('does not interrupt a later dispatch attempt that reused the same logical turn id', async () => {
    const h = harness(); const scope = new WorkerSessionEventScope({ appId: 'cli_exact', sessionId: 'sid' }, { workerId: 'worker', generation: 1 });
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, { runtimeId: 'runtime', epoch: 1 });
    h.context.workerSessionEventScope = scope; h.context.currentBotmuxDispatchAttempt = 2;
    h.context.hasCurrentSessionRuntime = () => scope.isCurrentContext();
    await scope.run(binding, h.interrupt, { executionId: 'attempt1', turnId: 'stop', dispatchAttempt: 1 });
    expect(h.control).not.toHaveBeenCalled(); expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ delivered: false, reason: 'stale_turn' }));
  });
  it.each([false, true])('retires only the cancelled turn before ACK (already exited=%s)', async exited => {
    const h = harness();
    if (exited) h.inflightInputs.onCliExit();
    h.send.mockImplementation(message => {
      expect(message).toMatchObject({ type: 'turn_interrupt_result', delivered: true, turnId: 'stop' });
      expect(h.pendingMessages.map(item => item.turnId)).toEqual(['next']);
      expect(h.replay()).toEqual(['next']);
    });
    await h.interrupt();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.context.flushPending).toHaveBeenCalledOnce();
  });

  it('keeps both inputs when the backend did not accept the interrupt', async () => {
    const h = harness(false);
    await h.interrupt();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ delivered: false, reason: 'delivery_failed' }));
    expect(h.replay()).toEqual(['stop', 'next']);
    expect(h.pendingMessages.map(item => item.turnId)).toEqual(['stop', 'next']);
    expect(h.context.flushPending).not.toHaveBeenCalled();
  });

  it('does not retire a successor when completion arrives after the turn changed', async () => {
    const h = harness();
    h.control.mockImplementation(async () => { h.context.currentBotmuxTurnId = 'next'; return true; });
    await h.interrupt();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ delivered: false, reason: 'stale_turn' }));
    expect(h.replay()).toEqual(['stop', 'next']);
    expect(h.pendingMessages.map(item => item.turnId)).toEqual(['stop', 'next']);
  });

  it('sends the adapter-selected interrupt key (ZCode uses Escape, not Ctrl+C)', async () => {
    // A single Ctrl+C quits ZCode outright, even mid-turn, so its adapter sets
    // interruptKey: 'esc'. The handler must honour that instead of hardcoding
    // ctrlc — otherwise the card's Stop button kills the session.
    const h = harness(true, 'esc');
    await h.interrupt();
    // `expect.anything()`, not `expect.any(Function)`: the second argument is a
    // callback created inside the vm realm, and Bun's instanceof check rejects
    // cross-realm functions (vitest happens to accept them).
    expect(h.controlKey).toHaveBeenCalledWith('esc', expect.anything());
    expect(h.control).toHaveBeenCalledWith(expect.anything(), 'esc');
  });

  it('defaults to Ctrl+C for adapters that do not override the key', async () => {
    const h = harness();
    await h.interrupt();
    expect(h.controlKey).toHaveBeenCalledWith('ctrlc', expect.anything());
    expect(h.control).toHaveBeenCalledWith(expect.anything(), 'ctrlc');
  });

  it('repeated interrupts leave unrelated pending and replay inputs intact', async () => {
    const h = harness();
    await h.interrupt();
    await h.interrupt();
    expect(h.replay()).toEqual(['next']);
    expect(h.pendingMessages.map(item => item.turnId)).toEqual(['next']);
  });

  it.each([true, false])('settles Auto model selection only when interruption is delivered (%s)', async delivered => {
    const h = harness(delivered);
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup'] });
    controller.beginTurn('stop');
    h.context.traexAutoModelController = controller;
    await h.interrupt();
    expect(controller.currentTurnId()).toBe(delivered ? undefined : 'stop');
    expect(h.pendingMessages.map(item => item.turnId)).toEqual(delivered ? ['next'] : ['stop', 'next']);
  });

  it('retires the doubao structured-bridge mark only when the interrupt is delivered', async () => {
    const h = harness(true, 'esc', 'doubao');
    await h.interrupt();
    // Doubao writes no trajectory record after Esc; without this retirement the
    // mark stays open forever and the next fast turn misattributes its answer.
    expect(h.retireDoubaoBridgeTurnOnInterrupt).toHaveBeenCalledWith('stop', h.context.currentBotmuxDispatchAttempt);
  });

  it('does not retire any bridge mark when delivery fails', async () => {
    const h = harness(false, 'esc', 'doubao');
    await h.interrupt();
    expect(h.retireDoubaoBridgeTurnOnInterrupt).not.toHaveBeenCalled();
  });

  it('calls the shared retirement helper for non-doubao CLIs too (the helper itself gates on cliId)', async () => {
    const h = harness(true, undefined, 'codex');
    await h.interrupt();
    expect(h.retireDoubaoBridgeTurnOnInterrupt).toHaveBeenCalledWith('stop', h.context.currentBotmuxDispatchAttempt);
    // The shared helper itself gates on cliId; the handler still calls it once.
    expect(h.retireDoubaoBridgeTurnOnInterrupt.mock.results[0]!.value).toBe(false);
  });
});

// Cursor leaves a follow-up typed ahead during the stopped turn parked at
// `enter steer`; the exact-turn stop must hand off to the same submitter as
// the card stop, and only once the interrupt was actually delivered.
describe('worker exact interrupt for Cursor', () => {
  it('hands the delivered stop to the parked follow-up submitter', async () => {
    const h = harness(true, 'ctrlc', 'cursor');
    await h.interrupt();
    expect(h.handleCursorStopDelivered).toHaveBeenCalledExactlyOnceWith(h.context.backend, 1);
  });

  it('does not when the interrupt was not delivered', async () => {
    const h = harness(false, 'ctrlc', 'cursor');
    await h.interrupt();
    expect(h.handleCursorStopDelivered).not.toHaveBeenCalled();
  });

  it('leaves other CLIs alone', async () => {
    const h = harness(true, 'ctrlc', 'codex');
    await h.interrupt();
    expect(h.handleCursorStopDelivered).not.toHaveBeenCalled();
  });
});

describe('catalog-driven exact worker interrupt', () => {
  it('interrupts once and preserves unrelated input, including after a duplicate request', async () => {
    const h = harness();
    await h.interruptRemoved();
    await h.interruptRemoved();
    expect(h.control).toHaveBeenCalledOnce();
    expect(h.send).toHaveBeenNthCalledWith(1, expect.objectContaining({ delivered: true }));
    expect(h.send).toHaveBeenNthCalledWith(2, expect.objectContaining({ delivered: false }));
    expect(h.replay()).toEqual(['next']);
  });

  it('leaves the CLI alone if its model is still available', async () => {
    const h = harness();
    await h.interruptRemoved(['astra', '5.6']);
    expect(h.control).not.toHaveBeenCalled();
    expect(h.replay()).toEqual(['stop', 'next']);
  });

  it('rechecks model and generation immediately before the transport write', async () => {
    const h = harness();
    h.context.runAfterAmbiguousSubmissionWrites = async (_backend, action) => {
      h.context.statuslineLaunchGenAtSpawn.token = 'launch-2';
      return action();
    };
    await h.interruptRemoved();
    expect(h.control).not.toHaveBeenCalled();
    expect(h.replay()).toEqual(['stop', 'next']);
  });

  it('keeps a receipt per turn so a successor removal cannot overwrite the earlier turn correlation', async () => {
    // Regression for the single-slot state machine: two removals for two
    // different turns in one CLI generation must each retain their own receipt,
    // otherwise the first turn's emit-time notice match silently fails.
    const h = harness();
    const removalPayload = () => ({
      model: 'astra', launchGeneration: 'launch-1',
      observation: { availableModels: ['5.6'], fetchedAtMs: Date.now() },
    });
    await runInContext(
      "handleExactTurnInterrupt('req-A', 'turn-A', removal)",
      Object.assign(h.context, { currentBotmuxTurnId: 'turn-A', removal: removalPayload() }),
    ) as Promise<void>;
    await runInContext(
      "handleExactTurnInterrupt('req-B', 'turn-B', removal)",
      Object.assign(h.context, { currentBotmuxTurnId: 'turn-B', removal: removalPayload() }),
    ) as Promise<void>;
    expect(h.control).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenNthCalledWith(1, expect.objectContaining({ requestId: 'req-A', turnId: 'turn-A', delivered: true }));
    expect(h.send).toHaveBeenNthCalledWith(2, expect.objectContaining({ requestId: 'req-B', turnId: 'turn-B', delivered: true }));
    // The slice declares its own per-harness Map in the shared vm lexical
    // scope; read it back through the same context. Keys are the full
    // attempt identity (generation:turnId:dispatchAttempt).
    const receipts = runInContext('modelRemovalReceipts', h.context) as Map<string, { turnId: string; generation: number }>;
    const keyA = modelRemovalReceiptKey('turn-A', undefined, 1);
    const keyB = modelRemovalReceiptKey('turn-B', undefined, 1);
    expect([...receipts.keys()]).toEqual([keyA, keyB]);
    const abortedTurn = (turnId: string) => ({
      turnId, dispatchAttempt: undefined, terminalStatus: 'ambiguous',
      terminalErrorCode: 'codex_turn_aborted:interrupted',
    });
    expect(isModelRemovalAbort(receipts.get(keyA), abortedTurn('turn-A'), 1)).toBe(true);
    expect(isModelRemovalAbort(receipts.get(keyB), abortedTurn('turn-B'), 1)).toBe(true);
  });

  it('retries the keypress after a failed first write but suppresses a confirmed duplicate', async () => {
    // The receipt is recorded before the write; an unconfirmed entry must not
    // poison the bounded critical-key retry or a client retry. Once the write
    // is confirmed, a duplicate request skips the keypress.
    const h = harness();
    h.context.sendCriticalControlKey = sendCriticalControlKey;
    const syncWrite = vi.fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    h.context.sendTermActionOnce = syncWrite;
    await h.interruptRemoved();
    // The real helper retries once after the 550ms Ctrl+C cooldown.
    expect(syncWrite).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenLastCalledWith(expect.objectContaining({ delivered: true }));

    syncWrite.mockClear();
    await h.interruptRemoved();
    expect(syncWrite).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ delivered: false, reason: 'delivery_failed' }),
    );
  });

  it('delivers a new dispatch attempt for the same turn id instead of deduping on the old attempt receipt', async () => {
    // The duplicate guard must compare the full (turnId, dispatchAttempt,
    // generation) identity: after attempt 0 is confirmed, attempt 1 of the
    // same logical turn must write the key again and ACK delivered.
    const h = harness();
    const syncWrite = vi.fn(() => true);
    h.context.sendTermActionOnce = syncWrite;
    const removalPayload = () => ({
      model: 'astra', launchGeneration: 'launch-1',
      observation: { availableModels: ['5.6'], fetchedAtMs: Date.now() },
    });
    const call = (attempt: number) => runInContext(
      `handleExactTurnInterrupt('req-a${attempt}', 'stop', removal)`,
      Object.assign(h.context, { currentBotmuxDispatchAttempt: attempt, removal: removalPayload() }),
    ) as Promise<void>;
    await call(0);
    await call(1);
    expect(syncWrite).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenNthCalledWith(1, expect.objectContaining({
      requestId: 'req-a0', turnId: 'stop', delivered: true,
    }));
    expect(h.send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      requestId: 'req-a1', turnId: 'stop', delivered: true,
    }));
  });
});
