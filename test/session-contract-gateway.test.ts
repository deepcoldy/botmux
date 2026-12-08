import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionController, controllerForSession } from '../src/core/session-controller.js';
import { ClaudeModelRequestClock } from '../src/services/claude-transcript.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';
import { PersistentTurnResultStore } from '../src/services/persistent-turn-result-store.js';
import { outputSnapshot, UniversalOutputHandoff, type OutputSnapshot } from '../src/services/universal-output-handoff.js';
import { OutputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolClosure, loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import type { DaemonSession } from '../src/core/types.js';
import { dropTypeAheadPromptTurn, noteTypeAheadDelivery, noteTypeAheadPromptTurn, promoteTypeAheadPromptTurn, reconcileTypeAheadPromptTurns } from '../src/core/type-ahead-prompt-queue.js';
import type { WorkerToDaemon } from '../src/types.js';
import type { RuntimeEventBinding } from '../src/services/session-event-scope.js';
import { sameWorker, sameRuntime } from '../src/services/session-contract.js';
import { RestartCoordinator } from '../src/core/restart-coordinator.js';
import { RUNTIME_RESERVATION_DEADLINE_MS, RuntimeReservationExpiredError } from '../src/services/runtime-reservation.js';
import { prepareCodexAppDispatch, hasUnsettledCodexAppDispatch } from '../src/utils/codex-app-dispatch-ledger.js';
import { publishCliSessionIdToDaemon } from '../src/core/cli-session-id-publisher.js';
import { baselineJsonlCursor } from '../src/services/jsonl-cursor.js';
import { readBridgeTurnJournal, writeBridgeTurnJournal, stageBridgeTurnNotice, acknowledgeBridgeTurnNotice } from '../src/services/bridge-turn-journal.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { doubaoLiveUser, doubaoSystemDirForSession } from '../src/services/doubao-transcript.js';
import { createManagedAskControl, managedAskOriginKey } from '../src/core/managed-ask-control.js';
import { PromptSuggestionPublisher, promptSuggestionReportTurn } from '../src/utils/prompt-suggestion-publisher.js';

const fixtureConfig = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../src/config.js', () => ({ config: { session: { get dataDir() { return fixtureConfig.dataDir; } } } }));

const directories: string[] = [];
const handles: Array<{ close(): void }> = [];
function fixture(nativeSessionId = 'native1') {
  const data = mkdtempSync(join(tmpdir(), 'contract-gateway-')); directories.push(data);
  fixtureConfig.dataDir = data;
  const appId = 'cli_gateway_test'; const ref = { appId, sessionId: 'session-test' };
  const store = new SessionContractStore(data, appId); handles.push(store);
  const ds = { larkAppId: appId, chatId: 'oc_test', session: { sessionId: ref.sessionId, larkAppId: appId, status: 'active' }, cliReadyGeneration: 0 } as DaemonSession;
  const controller = new SessionController(ds, store); const worker = controller.bindWorker(1).worker;
  const runtime = controller.reserveBinding('binding-old', worker);
  controller.bindRuntime('binding-old', worker, { backend: 'tmux', physicalId: '111:start1', nativeSessionId, proof: 'process_start' });
  const context = (sequence: number, scope: any = { runtime }) => ({ version: 2 as const, session: ref, producer: worker, eventId: `${worker.workerId}:${sequence}`, sequence, scope });
  return { data, appId, ref, store, ds, controller, worker, runtime, context };
}
function nativeSessionHandler(s: ReturnType<typeof fixture>, cliId = 'codex-app', interactiveTraexWait = false) {
  const worker: any = { send: vi.fn() }; s.ds.worker = worker;
  const persisted: unknown[] = [];
  const env: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
    workerGeneration: 1, noteTypeAheadPromptTurn, noteTypeAheadDelivery, dropTypeAheadPromptTurn, promoteTypeAheadPromptTurn, reconcileTypeAheadPromptTurns,
    logger: { debug: vi.fn(), warn: vi.fn() }, t: 'test', botCfg: {}, sessionCliId: () => cliId,
    isLocalCliOpenReady: () => false, managedAuxUiSuppressed: () => !interactiveTraexWait,
    syncAntigravityGroupTitle: vi.fn(),
    isSharedAdoptSession: () => false, recordOwnershipForDaemonSession: vi.fn(),
    noteProjectAssociationChanged: vi.fn(),
    sessionStore: { updateSession: (session: unknown) => persisted.push(structuredClone(session)) },
  };
  const replies = vi.fn(async () => undefined);
  if (interactiveTraexWait) Object.assign(env, {
    ownsLifecycleMutation: () => true,
    cb: { sessionReply: replies },
    sessionAnchorId: () => 'om_root',
    tr: (_key: string, params: { detail: string }) => `waiting: ${params.detail}`,
    localeForBot: () => 'zh',
  });
  env.handleLegacyWorkerMessage = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleLegacyWorkerMessage', env);
  const handle = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', env);
  return { handle, persisted, env, replies };
}
/** The worker's real send chain (identity publication, native ID observation,
 * metadata) for a CLI whose wired PID is `backend.cliPid`. */
function nativeSessionWorker(scope: WorkerSessionEventScope, cliPid = 111) {
  const wires: WorkerToDaemon[] = [];
  const env: any = { workerSessionEventScope: scope, backend: { cliPid }, codexRpcEngine: null,
    effectiveBackendType: 'tmux', readProcessStartIdentity: (pid: number) => `start${pid}`,
    lastInitConfig: { cliId: 'cursor' }, cliAdapter: {}, publishedCliInputBacklog: undefined,
    closeRequested: false, workerIpcPayload: (message: WorkerToDaemon) => message,
    process: { send: (message: WorkerToDaemon) => wires.push(message) }, isWorkflowWorker: () => false,
  };
  env.runtimeIdentityForContract = loadWorkerFunction('runtimeIdentityForContract', env);
  env.publishRuntimeContract = loadWorkerFunction('publishRuntimeContract', env);
  env.refreshActiveRuntimeContract = loadWorkerFunction('refreshActiveRuntimeContract', env);
  env.observeContractNativeSession = loadWorkerFunction('observeContractNativeSession', env);
  env.sessionEventMetadata = loadWorkerFunction('sessionEventMetadata', env);
  env.send = loadWorkerFunction('send', env);
  return { env, wires };
}
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllEnvs();
  for (const handle of handles.splice(0)) try { handle.close(); } catch { /* already closed */ }
  for (const data of directories.splice(0)) rmSync(data, { recursive: true, force: true });
});

describe('contract gateway and real worker boundaries', () => {
  it('admits reclaim-only deadline changes from the current worker across turn/runtime changes', () => {
    const s = fixture();
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime();
    const execution = s.controller.admitInput('om_protected_hold');
    scope.noteAdmission({ ref: execution, runtime: s.runtime, phase: 'running' });
    scope.assign(binding.bindingId, s.runtime);
    expect(scope.run(binding, () => scope.capture(), execution)).toMatchObject({ runtime: s.runtime, execution });
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const message = scope.run(binding, () => metadata({ type: 'protected_mcp_call_hold', deadlineMs: Date.now() + 1000 }), execution);
    expect(message.sessionContract.scope.runtime).toBeUndefined();
    expect(message.sessionContract.scope.execution).toBeUndefined();
    expect(s.controller.ingest(message, s.worker)).toMatchObject({ kind: 'worker' });
    const nextWorker = s.controller.bindWorker(2).worker;
    expect(s.controller.ingest(metadata({ type: 'protected_mcp_call_hold' }), nextWorker))
      .toMatchObject({ kind: 'reject' });
  });

  it.each([false, true])('admits runtime-handoff wait before a runtime exists (reserved binding: %s)', reserved => {
    const s = fixture();
    const execution = s.controller.admitInput('om_handoff');
    const producer = s.controller.bindWorker(2).worker;
    const scope = new WorkerSessionEventScope(s.ref, producer);
    scope.noteAdmission({ ref: execution, phase: 'queued' });
    const pending = reserved ? scope.beginRuntime() : undefined;
    if (pending) s.controller.reserveBinding(pending.bindingId, producer);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const emit = () => metadata({
      type: 'traex_runtime_deferred', turnId: execution.turnId,
      detail: 'waiting for incompatible content', blockers: [],
    });
    const message = pending ? scope.run(pending, emit) : emit();
    const admission = s.controller.ingest(message, producer);
    expect(admission).toMatchObject({ kind: 'worker' });
    expect(s.store.execution(s.ref, execution.executionId)?.phase).toBe('queued');
    // Informational readiness must not claim that input was executed, bind a
    // native runtime, or get buffered until the blocked runtime finally starts.
    expect(message.sessionContract.scope.runtime).toBeUndefined();
    expect(message.sessionContract.scope.execution).toEqual(execution);
    expect(message.sessionContract.bindingId).toBe(pending?.bindingId);
    if (admission.kind === 'worker') expect(admission.context.bindingId).toBeUndefined();
    const forged = {
      ...message,
      sessionContract: { ...message.sessionContract, producer: s.worker },
    };
    expect(s.controller.ingest(forged, producer)).toMatchObject({ kind: 'reject' });
    const unadmitted = {
      ...message,
      sessionContract: {
        ...message.sessionContract,
        scope: { execution: { executionId: 'unadmitted', turnId: 'om_forged' } },
      },
    };
    expect(s.controller.ingest(unadmitted, producer)).toMatchObject({ kind: 'reject' });
  });

  it.each(['abandoned', 'started', 'succeeded', 'cancelled'] as const)(
    'rejects a delayed runtime wait after its episode is %s',
    transition => {
      const s = fixture();
      const execution = s.controller.admitInput('om_wait');
      const scope = new WorkerSessionEventScope(s.ref, s.worker);
      scope.noteAdmission({ ref: execution, phase: 'queued' });
      const pending = scope.beginRuntime();
      const runtime = s.controller.reserveBinding(pending.bindingId, s.worker);
      const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
      const message = scope.run(pending, () => metadata({
        type: 'traex_runtime_deferred', turnId: execution.turnId, detail: 'waiting', blockers: [],
      }));
      if (transition === 'abandoned') {
        s.controller.abandonBinding(pending.bindingId, s.worker, 'abort-wait');
      } else if (transition === 'cancelled') {
        const operation = s.controller.beginControl('cancel', undefined, execution).operation;
        s.controller.controlStarted(operation.operationId);
        s.controller.controlResult(operation.operationId, 'confirmed');
      } else {
        s.controller.bindRuntime(pending.bindingId, s.worker, {
          backend: 'pty', physicalId: 'next-cli:start', proof: 'process_start',
        });
        if (transition === 'succeeded') {
          s.store.bindQueuedExecution(s.ref, execution, runtime);
          s.store.apply(s.ref, { type: 'execution_terminal', execution, runtime, status: 'succeeded', evidence: 'native_terminal' });
        }
      }
      expect(s.controller.ingest(message, s.worker)).toMatchObject({ kind: 'reject' });
    },
  );

  it.each(['accepted', 'succeeded', 'cancelled'] as const)(
    'rejects an unbound RPC wait whose execution is now %s',
    phase => {
      const s = fixture();
      const execution = s.controller.admitInput('om_rpc_wait');
      const scope = new WorkerSessionEventScope(s.ref, s.worker);
      scope.noteAdmission({ ref: execution, phase: 'queued' });
      const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
      const message = metadata({ type: 'traex_runtime_deferred', turnId: execution.turnId, detail: 'waiting', blockers: [] });
      expect(message.sessionContract.bindingId).toBeUndefined();
      s.store.bindQueuedExecution(s.ref, execution, s.runtime);
      if (phase === 'cancelled') {
        const operation = s.controller.beginControl('cancel', undefined, execution).operation;
        s.controller.controlStarted(operation.operationId);
        s.controller.controlResult(operation.operationId, 'confirmed');
      } else if (phase === 'accepted') {
        s.store.apply(s.ref, { type: 'execution_phase', execution, runtime: s.runtime, phase });
      } else {
        s.store.apply(s.ref, { type: 'execution_terminal', execution, runtime: s.runtime, status: phase, evidence: 'native_terminal' });
      }
      expect(s.controller.ingest(message, s.worker)).toMatchObject({ kind: 'reject' });
    },
  );

  it('admits a post-dispatch terminal after the opening is accepted, without treating it as a queued wait', () => {
    const s = fixture();
    const execution = s.controller.admitInput('om_rpc_post_dispatch');
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    scope.noteAdmission({ ref: execution, runtime: s.runtime, phase: 'accepted' });
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.store.apply(s.ref, { type: 'execution_phase', execution, runtime: s.runtime, phase: 'accepted' });
    const message = metadata({
      type: 'traex_runtime_post_dispatch', preBinding: true, terminal: true,
      turnId: execution.turnId, detail: 'viewer blocked after dispatch', blockers: [],
    });
    expect(s.controller.ingest(message, s.worker)).toMatchObject({ kind: 'worker' });
    // RPC teardown may publish the exact opening terminal before this notice.
    // The worker-scoped post-dispatch explanation remains admissible; a queued
    // runtime wait would (correctly) be rejected at this same phase.
    s.store.apply(s.ref, { type: 'execution_terminal', execution, runtime: s.runtime, status: 'ambiguous', evidence: 'native_terminal' });
    expect(s.controller.ingest(message, s.worker)).toMatchObject({ kind: 'worker' });
    expect(s.controller.ingest(message, s.controller.bindWorker(2).worker)).toMatchObject({ kind: 'reject' });
  });

  it.each(['abort-write-failed', 'replacement-reserved', 'replacement-bound', 'orphan-reservation'] as const)(
    'fences a runtime wait across %s without trusting the allocator high-water mark',
    scenario => {
      const s = fixture();
      const execution = s.controller.admitInput('om_pending_wait');
      const scope = new WorkerSessionEventScope(s.ref, s.worker);
      scope.noteAdmission({ ref: execution, phase: 'queued' });
      const pending = scope.beginRuntime();
      s.controller.reserveBinding(pending.bindingId, s.worker);
      const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
      const message = scope.run(pending, () => metadata({
        type: 'traex_runtime_deferred', turnId: execution.turnId, detail: 'waiting', blockers: [],
      }));
      if (scenario === 'abort-write-failed') {
        const original = s.store.apply.bind(s.store);
        const write = vi.spyOn(s.store, 'apply').mockImplementation((...args) => {
          if (args[1].type === 'runtime_lost') throw new Error('controlled abort write failure');
          return original(...args);
        });
        try {
          expect(() => s.controller.abandonBinding(pending.bindingId, s.worker, 'failed-abort')).toThrow('controlled abort write failure');
        } finally { write.mockRestore(); }
        expect(s.controller.bindingMayStart(pending.bindingId)).toBe(false);
        expect(s.store.binding(s.ref, pending.bindingId)?.phase).toBe('starting');
      } else if (scenario === 'orphan-reservation') {
        // A reservation without a binding is NOT an observed successor.
        s.store.reserveRuntime(s.ref, s.worker);
      } else {
        const replacement = scope.beginRuntime();
        s.controller.reserveBinding(replacement.bindingId, s.worker);
        if (scenario === 'replacement-bound') {
          s.controller.bindRuntime(replacement.bindingId, s.worker, {
            backend: 'pty', physicalId: 'replacement:start', proof: 'process_start',
          });
        }
      }
      expect(s.controller.ingest(message, s.worker)).toMatchObject({
        kind: scenario === 'orphan-reservation' ? 'worker' : 'reject',
      });
    },
  );

  it('admits a queued wait belonging to the current restart operation', () => {
    const s = fixture();
    const execution = s.controller.admitInput('om_restart_wait');
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    scope.noteAdmission({ ref: execution, phase: 'queued' });
    const operation = s.controller.beginControl('restart').operation;
    s.controller.controlStarted(operation.operationId);
    const pending = scope.beginRuntime(operation.operationId);
    s.controller.reserveBinding(pending.bindingId, s.worker);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const message = scope.run(pending, () => metadata({
      type: 'traex_runtime_deferred', turnId: execution.turnId, detail: 'restart waiting', blockers: [],
    }));
    expect(message.sessionContract.scope.operationId).toBe(operation.operationId);
    expect(s.controller.ingest(message, s.worker)).toMatchObject({ kind: 'worker' });
    s.controller.controlResult(operation.operationId, 'confirmed');
    expect(s.controller.ingest(message, s.worker)).toMatchObject({ kind: 'reject', reason: 'runtime_wait_no_longer_pending' });
  });

  it('admits an empty-prompt pre-binding RPC wait only before a current successor exists', () => {
    const s = fixture();
    // A restored worker inherits the predecessor's runtime record, not a live
    // runtime of its own. That is the provable cold-start boundary.
    const producer = s.controller.bindWorker(2).worker;
    const scope = new WorkerSessionEventScope(s.ref, producer);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', {
      workerSessionEventScope: scope, activeRestartAttemptId: undefined,
    });
    const message = metadata({ type: 'traex_runtime_deferred', preBinding: true, detail: 'empty RPC resume waiting', blockers: [] });
    expect(message.sessionContract.scope).toEqual({});
    expect(message.sessionContract.bindingId).toBeUndefined();
    const first = s.controller.ingest(message, producer);
    expect(first).toMatchObject({ kind: 'worker' });
    if (first.kind !== 'worker') throw new Error(`unexpected cold RPC admission: ${first.kind}`);
    const successor = scope.beginRuntime();
    s.controller.reserveBinding(successor.bindingId, producer);
    expect(s.controller.revalidateTraexRuntimeDeferred(
      message, first.context, producer, message.sessionContract,
    )).toMatchObject({ kind: 'reject', reason: 'runtime_wait_binding_obsolete' });
  });

  it('uses the current restart operation as a pre-binding RPC wait episode', () => {
    const s = fixture();
    const operation = s.controller.beginControl('restart').operation;
    s.controller.controlStarted(operation.operationId);
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', {
      workerSessionEventScope: scope, activeRestartAttemptId: operation.operationId,
    });
    const message = metadata({ type: 'traex_runtime_deferred', preBinding: true, detail: 'RPC restart waiting', blockers: [] });
    expect(message.sessionContract.bindingId).toBeUndefined();
    expect(message.sessionContract.scope.operationId).toBe(operation.operationId);
    expect(s.controller.ingest(message, s.worker)).toMatchObject({ kind: 'worker' });
    s.controller.controlResult(operation.operationId, 'confirmed');
    expect(s.controller.ingest(message, s.worker)).toMatchObject({ kind: 'reject', reason: 'runtime_wait_no_longer_pending' });
  });

  it.each([false, true])('fences a pre-binding wait across reserved/bound successors (restart operation: %s)', async withOperation => {
    for (const transition of ['none', 'reserved', 'bound'] as const) {
      const s = fixture();
      const execution = s.controller.admitInput(`om_prebinding_${withOperation}_${transition}`);
      const operation = withOperation ? s.controller.beginControl('restart').operation : undefined;
      if (operation) s.controller.controlStarted(operation.operationId);
      const scope = new WorkerSessionEventScope(s.ref, s.worker);
      scope.noteAdmission({ ref: execution, phase: 'queued' });
      const previous = scope.beginRuntime();
      scope.assign(previous.bindingId, s.runtime);
      const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', {
        workerSessionEventScope: scope, activeRestartAttemptId: operation?.operationId,
      });
      const message = scope.run(previous, () => metadata({
        type: 'traex_runtime_deferred', preBinding: true, turnId: execution.turnId,
        detail: `stale RPC blocker ${withOperation}_${transition}`, blockers: [],
      }));
      expect(message.sessionContract.runtimeWaitOrigin).toEqual({ runtime: s.runtime });
      const handler = nativeSessionHandler(s, 'traex', true);
      let release!: () => void;
      const flushGate = new Promise<void>(resolve => { release = resolve; });
      const flush = vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => flushGate);
      const handling = handler.handle(message);
      await vi.waitFor(() => expect(flush).toHaveBeenCalled());
      if (transition !== 'none') {
        const successor = scope.beginRuntime(operation?.operationId);
        s.controller.reserveBinding(successor.bindingId, s.worker);
        if (transition === 'bound') {
          s.controller.bindRuntime(successor.bindingId, s.worker, {
            backend: 'pty', physicalId: `successor-${withOperation}-${transition}`, proof: 'process_start',
          }, operation?.operationId);
        }
      }
      release();
      await handling;
      expect(handler.replies).toHaveBeenCalledTimes(transition === 'none' ? 1 : 0);
      flush.mockRestore();
    }
  });

  it.each(['none', 'cancelled', 'replacement-reserved', 'aborted'] as const)(
    'rechecks a runtime wait after the primary flush before posting it (%s)',
    async transition => {
      const s = fixture();
      const execution = s.controller.admitInput(`om_flush_${transition}`);
      const scope = new WorkerSessionEventScope(s.ref, s.worker);
      scope.noteAdmission({ ref: execution, phase: 'queued' });
      const pending = scope.beginRuntime();
      s.controller.reserveBinding(pending.bindingId, s.worker);
      const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
      const message = scope.run(pending, () => metadata({
        type: 'traex_runtime_deferred', turnId: execution.turnId, detail: `waiting ${transition}`, blockers: [],
      }));
      const handler = nativeSessionHandler(s, 'traex', true);
      let release!: () => void;
      const flushGate = new Promise<void>(resolve => { release = resolve; });
      const flush = vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => flushGate);
      const handling = handler.handle(message);
      await vi.waitFor(() => expect(flush).toHaveBeenCalled());
      if (transition === 'cancelled') {
        const operation = s.controller.beginControl('cancel', undefined, execution).operation;
        s.controller.controlStarted(operation.operationId);
        s.controller.controlResult(operation.operationId, 'confirmed');
      } else if (transition === 'replacement-reserved') {
        const replacement = scope.beginRuntime();
        s.controller.reserveBinding(replacement.bindingId, s.worker);
      } else if (transition === 'aborted') {
        s.controller.abandonBinding(pending.bindingId, s.worker, 'abort-during-flush');
      }
      release();
      await handling;
      expect(handler.replies).toHaveBeenCalledTimes(transition === 'none' ? 1 : 0);
      flush.mockRestore();
    },
  );

  it('binds each periodic screen sample after spawn and fences samples waiting across a physical replacement', async () => {
    vi.useFakeTimers();
    const s = fixture();
    const workerScope = new WorkerSessionEventScope(s.ref, s.worker);
    const messages: any[] = [];
    const reads: Array<(value: any) => void> = [];
    const env: any = {
      workerSessionEventScope: workerScope,
      renderCols: 160, renderRows: 40, TerminalRenderer: class { rawSnapshot() { return ''; } },
      PromptSuggestionPublisher, promptSuggestionReportTurn, awaitingFirstPrompt: false,
      turnTerminalEmitted: () => false,
      backend: {}, cliSpawnGeneration: 1, cliAdapter: {},
      lastInitConfig: { cliId: 'grok' }, SCREEN_UPDATE_INTERVAL_MS: 100,
      currentBotmuxTurnId: 'display-only-turn', currentBotmuxDispatchAttempt: undefined,
      projectedRuntimeScreenStatus: () => 'working',
      snapshotWithLatestRuntimeStatus: () => new Promise(resolve => reads.push(resolve)),
      hasCurrentSessionRuntime: () => workerScope.isCurrentContext(),
      observeTraexAutoModelCapacity() {},
      classifyUsageLimitWithNativeEvidence: (_content: string, status: string) => ({ status }),
      settleBackgroundTasksFromSiblings() {}, refreshBackgroundWait() {},
      startupInputHeld: () => false, backgroundWaitPayload: () => ({}), modelRequestPayload: () => ({}), modelRequestClock: new ClaudeModelRequestClock(),
      send: (message: any) => messages.push(metadata(message)),
    };
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', env);
    loadWorkerFunction<() => void>('startScreenUpdates', env)();
    await vi.advanceTimersByTimeAsync(100);
    expect(reads).toHaveLength(0);
    const first = workerScope.beginRuntime(); workerScope.assign(first.bindingId, s.runtime);
    await vi.advanceTimersByTimeAsync(100);
    reads.shift()!({ snapshot: { content: 'working', changed: true }, status: 'working' });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toHaveLength(1);
    expect(messages[0].sessionContract.scope).toEqual({ runtime: s.runtime });
    expect(s.controller.ingest(messages[0], s.worker)).toMatchObject({ kind: 'current' });
    expect(s.store.executions(s.ref)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(100);
    const delayed = reads.shift()!;
    const replacement = workerScope.beginRuntime();
    const next = s.controller.reserveBinding(replacement.bindingId, s.worker);
    s.controller.bindRuntime(replacement.bindingId, s.worker,
      { backend: 'pty', physicalId: 'replacement-process', proof: 'process_start' });
    workerScope.assign(replacement.bindingId, next);
    delayed({ snapshot: { content: 'stale idle', changed: true }, status: 'idle' });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    reads.shift()!({ snapshot: { content: 'new work', changed: true }, status: 'working' });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toHaveLength(2);
    expect(messages[1].sessionContract.scope).toEqual({ runtime: next });
    expect(s.controller.ingest(messages[1], s.worker)).toMatchObject({ kind: 'current' });
    expect(s.store.executions(s.ref)).toHaveLength(0);
  });

  it.each([false, true])('admits a missing-final ACK after runtime replacement and clears its %s pendingNotice', async silent => {
    const s = fixture();
    const journalPath = join(s.data, 'turn-marks', 'session.structured');
    const noticeId = 'a'.repeat(32);
    stageBridgeTurnNotice(journalPath, {
      turnId: 'om_turn', noticeId, message: silent ? '' : 'Open the Web terminal',
      createdAtMs: 1_000, silent,
    });
    const admitted = s.controller.admitInput('om_turn');
    s.store.bindQueuedExecution(s.ref, admitted, s.runtime);
    const replacement = s.controller.reserveBinding('binding-replacement', s.worker);
    s.controller.bindRuntime('binding-replacement', s.worker, {
      backend: 'tmux', physicalId: '222:start2', nativeSessionId: 'native-replacement', proof: 'process_start',
    });
    s.ds.initConfig = { cliId: 'codex' } as any;
    const command = s.controller.command({ type: 'structured_turn_not_collected_ack', turnId: 'om_turn', noticeId });
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const current = scope.beginRuntime(undefined, '222:start2');
    scope.assign(current.bindingId, replacement);
    expect(command.runtime).not.toEqual(scope.currentBinding()?.runtime);

    const env: Record<string, any> = {
      pendingMissingFinalNotices: new Map(), closeRequested: false,
      lastInitConfig: { structuredNoticeAck: true },
      codexAdoptJournalPath: () => undefined, structuredBridgeJournalPath: () => journalPath,
      readBridgeTurnJournal, acknowledgeBridgeTurnNotice,
      transmitMissingFinalNotice: vi.fn(), log: vi.fn(),
    };
    env.restoreMissingFinalNotices = loadWorkerFunction('restoreMissingFinalNotices', env);
    env.acknowledgeMissingFinalNotice = loadWorkerFunction('acknowledgeMissingFinalNotice', env);
    env.restoreMissingFinalNotices();
    expect(env.pendingMissingFinalNotices.size).toBe(1);
    expect(admitSessionCommand('structured_turn_not_collected_ack', command, scope.currentBinding()?.runtime)).toEqual({ allowed: true });
    env.acknowledgeMissingFinalNotice('om_turn', noticeId);
    expect(env.pendingMissingFinalNotices.size).toBe(0);
    expect(readBridgeTurnJournal(journalPath)).toEqual([]);
  });

  it('does not let a retired coalesced screen capture poison the next runtime screen cache', async () => {
    vi.useFakeTimers();
    const s = fixture();
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const first = scope.beginRuntime(); scope.assign(first.bindingId, s.runtime);
    const messages: any[] = [];
    const captures: Array<{ backend: unknown; options: any; resolve: (value: any) => void }> = [];
    let status = 'working';
    const oldBackend = { id: 'old' };
    const env: any = {
      workerSessionEventScope: scope, renderCols: 160, renderRows: 40,
      TerminalRenderer: class { rawSnapshot() { return ''; } }, PromptSuggestionPublisher, promptSuggestionReportTurn,
      turnTerminalEmitted: () => false,
      awaitingFirstPrompt: false, backend: oldBackend, cliSpawnGeneration: 1, cliAdapter: {},
      lastInitConfig: { cliId: 'grok' }, SCREEN_UPDATE_INTERVAL_MS: 100,
      observedPaneGridRevision: 0, lastPtyActivityAtMs: 1, lastAnalyzerSnapshot: '',
      shouldCaptureScreen: ({ ptyActivity, lastCapturedPtyActivity }: any) => ptyActivity !== lastCapturedPtyActivity,
      isScreenSelfDriven: () => false,
      // The screen tick coalesces the card filter and the analyzer's unfiltered
      // view into ONE capture (includeUnfiltered). The queue records the call
      // shape so the single-frame contract is pinned at the real worker boundary.
      snapshotToText: (backend: unknown, _cols: number, _rows: number, options: any) =>
        new Promise(resolve => captures.push({ backend, options, resolve })),
      hasCurrentSessionRuntime: () => scope.isCurrentContext(), projectedRuntimeScreenStatus: () => status,
      observeTraexAutoModelCapacity() {},
      classifyUsageLimitWithNativeEvidence: (_text: string, value: string) => ({ status: value }),
      settleBackgroundTasksFromSiblings() {}, refreshBackgroundWait() {},
      startupInputHeld: () => false, backgroundWaitPayload: () => ({}), modelRequestPayload: () => ({}), modelRequestClock: new ClaudeModelRequestClock(), backgroundWaitTasks: 0,
      send: (message: any) => messages.push(metadata(message)),
    };
    env.snapshotWithLatestRuntimeStatus = loadWorkerFunction('snapshotWithLatestRuntimeStatus', env);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', env);
    loadWorkerFunction<() => void>('startScreenUpdates', env)();
    const finish = async (capture: (typeof captures)[number], value: any) => {
      capture.resolve(value);
      await vi.advanceTimersByTimeAsync(0);
    };
    const newFrame = { content: 'NEW', unfilteredContent: 'RAW-NEW', cols: 160, rows: 40, ansi: 'NEW' };
    const retiredFrame = { content: 'OLD-CARD', unfilteredContent: 'OLD-ANALYZER', cols: 160, rows: 40, ansi: 'OLD' };

    // First tick on the old runtime: exactly one coalesced capture, still pending.
    await vi.advanceTimersByTimeAsync(100);
    expect(captures).toHaveLength(1);
    const retired = captures.shift()!;
    expect(retired.backend).toBe(oldBackend);
    expect(retired.options).toMatchObject({ filter: true, includeUnfiltered: true });
    expect(retired.options.cells).toBeUndefined();

    // The runtime is replaced while the old capture is still in flight.
    const nextBinding = scope.beginRuntime();
    const next = s.controller.reserveBinding(nextBinding.bindingId, s.worker);
    s.controller.bindRuntime(nextBinding.bindingId, s.worker,
      { backend: 'pty', physicalId: 'next-process', proof: 'process_start' });
    scope.assign(nextBinding.bindingId, next);
    env.backend = { id: 'new' }; env.cliSpawnGeneration++; env.lastPtyActivityAtMs++;

    // The new runtime's tick issues its own single capture; the card content and
    // the analyzer cache both come from that same resolved frame.
    await vi.advanceTimersByTimeAsync(100);
    expect(captures).toHaveLength(1);
    const current = captures.shift()!;
    expect(current.backend).toBe(env.backend);
    expect(current.options).toMatchObject({ filter: true, includeUnfiltered: true });
    await finish(current, newFrame);
    expect(captures).toHaveLength(0);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ content: 'NEW', status: 'working' });
    expect(env.lastAnalyzerSnapshot).toBe('RAW-NEW');

    // The retired old-runtime capture resolves late. The ownership fence drops
    // it before commit: no extra capture, no message, no cache overwrite.
    await finish(retired, retiredFrame);
    expect(captures).toHaveLength(0);
    expect(messages).toHaveLength(1);
    expect(env.lastAnalyzerSnapshot).toBe('RAW-NEW');

    // A status-only tick on the new runtime reuses the committed card content
    // and reports under the new contract scope.
    status = 'idle';
    await vi.advanceTimersByTimeAsync(100);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ content: 'NEW', status: 'idle', sessionContract: { scope: { runtime: next } } });
    expect(s.controller.ingest(messages[1], s.worker)).toMatchObject({ kind: 'current' });
  });

  it('admits current Claude effort observations while refusing older sequences and retired runtimes', () => {
    const s = fixture();
    const reading = (sequence: number) => ({ type: 'claude_effort', claudeSessionId: 'native1',
      reasoningEffort: 'medium', sessionContract: s.context(sequence) });
    expect(s.controller.ingest(reading(2), s.worker)).toMatchObject({ kind: 'current' });
    expect(s.controller.ingest(reading(1), s.worker)).toMatchObject({ kind: 'reject', reason: 'stale_observation_sequence' });
    s.controller.reserveBinding('binding-replacement', s.worker);
    s.controller.bindRuntime('binding-replacement', s.worker,
      { backend: 'tmux', physicalId: 'new-process', nativeSessionId: 'native1', proof: 'process_start' });
    expect(s.controller.ingest(reading(3), s.worker)).toMatchObject({ kind: 'reject' });
  });

  // A turn the CLI starts on its own (a background task's wake-up, terminal
  // input) has no IM input behind it. Its start is how a zero-prompt session
  // learns where the turn replies; refusing it lost every such answer.
  it('admits the start of a turn the live CLI began on its own, but not one from a replaced CLI', () => {
    const s = fixture();
    const started = (sequence: number, turnId: string) => ({ type: 'terminal_turn_started', turnId,
      startedAtMs: Date.now(), sessionContract: s.context(sequence) });
    expect(s.controller.ingest(started(1, 'local-headless-wake'), s.worker)).toMatchObject({ kind: 'current' });
    expect(s.controller.ingest({ type: 'final_output', sessionId: s.ref.sessionId, turnId: 'local-headless-wake',
      content: 'verdict', lastUuid: 'uuid-verdict', terminalLocal: true, sessionContract: s.context(2) }, s.worker))
      .toMatchObject({ kind: 'current' });
    // The same CLI re-bound in process (its relay resolved, a new native id):
    // the bridge still reports under the runtime the spawn bound.
    const rebound = s.controller.reserveBinding('binding-rebound', s.worker);
    s.controller.bindRuntime('binding-rebound', s.worker,
      { backend: 'tmux', physicalId: '222:start2', nativeSessionId: 'native2', proof: 'process_start' }, undefined, 'binding-old');
    const afterRebind = s.controller.ingest(started(3, 'local-headless-after-rebind'), s.worker);
    expect(afterRebind).toMatchObject({ kind: 'current' });
    expect(sameRuntime((afterRebind as { context: { scope: { runtime?: unknown } } }).context.scope.runtime as any, rebound)).toBe(true);
    s.controller.reserveBinding('binding-replacement', s.worker);
    s.controller.bindRuntime('binding-replacement', s.worker,
      { backend: 'tmux', physicalId: 'new-process', nativeSessionId: 'native1', proof: 'process_start' });
    // Still scoped to the CLI that was replaced.
    expect(s.controller.ingest(started(4, 'local-headless-late'), s.worker)).toMatchObject({ kind: 'reject' });
  });

  it('admits current close receipts while closing without admitting runtime input or stale workers', () => {
    const s = fixture();
    s.controller.beginControl('close');
    for (const type of ['close_result', 'close_abort_result']) {
      expect(s.controller.gateway.admit(type, s.context(1), s.worker).kind).toBe('worker');
      expect(s.controller.gateway.admit(type, s.context(2, {}), s.worker).kind).toBe('worker');
    }
    expect(s.controller.gateway.admit('prompt_ready', s.context(3), s.worker).kind).toBe('reject');
    s.controller.bindWorker(2);
    expect(s.controller.gateway.admit('close_result', s.context(4), s.worker).kind).toBe('reject');
  });

  it('binds only the current close operation to a remote control runtime and keeps input fenced', () => {
    const s = fixture();
    const { operation } = s.controller.beginControl('close');
    const producer = s.controller.bindWorker(2).worker;
    const identity = { backend: 'remote-runner', physicalId: 'control-provider', proof: 'opaque' as const };
    s.controller.reserveBinding('control', producer);
    const bound = s.controller.bindRuntime('control', producer, identity, operation.operationId);
    expect(bound.phase).not.toBe('retiring');
    expect(s.store.read(s.ref)?.activeRuntime).toEqual(bound.ref);
    expect(s.controller.allowsInput()).toBe(false);
    expect(s.ds.workerReady).toBe(false);
    s.controller.reserveBinding('stale-control', producer);
    expect(s.controller.bindRuntime('stale-control', producer, { ...identity, physicalId: 'stale' }, 'old-close').phase).toBe('retiring');
  });

  // The worker's input-queue report describes the worker's own queue: a
  // callback started under a runtime that was re-bound in process since then
  // still reports the live queue, and it is reported only when it changes.
  // A semantic rebind moves the live CLI to a new runtime while a turn runs;
  // that turn keeps reporting under the runtime it was submitted on.
  it('takes a working frame of the turn running across an in-process rebind as the live runtime\'s, but not one from a respawned CLI', () => {
    const s = fixture();
    const execution = s.controller.admitInput('om_running_turn');
    expect(s.controller.ingest({ type: 'turn_execution_started', turnId: 'om_running_turn', sessionContract: s.context(1, { runtime: s.runtime, execution }) }, s.worker))
      .toMatchObject({ kind: 'current' });
    const rebound = s.controller.reserveBinding('binding-rebound', s.worker);
    s.controller.bindRuntime('binding-rebound', s.worker,
      { backend: 'tmux', physicalId: '222:start2', nativeSessionId: 'native1', proof: 'process_start' }, undefined, 'binding-old');
    expect(s.controller.ingest({ type: 'prompt_ready', sessionContract: s.context(2, { runtime: rebound }) }, s.worker)).toMatchObject({ kind: 'current' });
    expect(s.store.runtime(s.ref, rebound.runtimeId)?.promptReady).toBe(true);

    const frame = (sequence: number) => ({ type: 'screen_update', status: 'working', content: '', turnId: 'om_running_turn',
      sessionContract: s.context(sequence, { runtime: s.runtime, execution }) });
    expect(s.controller.ingest(frame(3), s.worker)).toMatchObject({ kind: 'current' });
    expect(s.store.runtime(s.ref, rebound.runtimeId)?.promptReady).toBe(false);
    // The turn's own prompt edge, still under the runtime it was submitted on.
    expect(s.controller.ingest({ type: 'prompt_ready', sessionContract: s.context(5, { runtime: s.runtime, execution }) }, s.worker))
      .toMatchObject({ kind: 'current' });
    expect(s.store.runtime(s.ref, rebound.runtimeId)?.promptReady).toBe(true);
    // Frames of one CLI are ordered as one stream, whichever binding they carry:
    // an older frame arriving late does not undo a newer prompt edge.
    expect(s.controller.ingest({ type: 'prompt_ready', sessionContract: s.context(7, { runtime: rebound }) }, s.worker)).toMatchObject({ kind: 'current' });
    expect(s.controller.ingest(frame(6), s.worker)).toMatchObject({ kind: 'reject', reason: 'stale_observation_sequence' });
    expect(s.store.runtime(s.ref, rebound.runtimeId)?.promptReady).toBe(true);

    // A new physical CLI is not a continuation of the old one (the gateway
    // refuses the old runtime's frames once it is no longer continued).
    const respawned = s.controller.reserveBinding('binding-respawned', s.worker);
    s.controller.bindRuntime('binding-respawned', s.worker, { backend: 'tmux', physicalId: '333:start3', proof: 'process_start' });
    expect(s.controller.currentRuntime()).toEqual(respawned);
    expect(s.controller.ingest({ type: 'prompt_ready', sessionContract: s.context(8, { runtime: respawned }) }, s.worker)).toMatchObject({ kind: 'current' });
    expect(s.controller.ingest(frame(9), s.worker)).toMatchObject({ kind: 'reject' });
    expect(s.store.runtime(s.ref, respawned.runtimeId)?.promptReady).toBe(true);
  });
  it('admits the current worker\'s input-queue report whichever binding its callback was started under', () => {
    const s = fixture();
    const workerScope = new WorkerSessionEventScope(s.ref, s.worker);
    const spawned = workerScope.beginRuntime(); workerScope.assign(spawned.bindingId, s.runtime);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: workerScope });
    // The runtime moves to the real CLI behind the launcher.
    const rebound = s.controller.reserveBinding('binding-rebound', s.worker);
    s.controller.bindRuntime('binding-rebound', s.worker,
      { backend: 'tmux', physicalId: '222:start2', nativeSessionId: 'native1', proof: 'process_start' }, undefined, 'binding-old');
    expect(s.controller.currentRuntime()).toEqual(rebound);
    // An observation that still carries the replaced runtime is refused.
    const screen = workerScope.run(spawned, () => metadata({ type: 'screen_update', status: 'idle', content: '' }));
    expect(s.controller.ingest(screen, s.worker)).toMatchObject({ kind: 'reject' });

    const report = workerScope.run(spawned, () => metadata({ type: 'cli_input_backlog', pending: false }));
    expect(report.sessionContract.scope.runtime).toBeUndefined();
    expect(s.controller.ingest(report, s.worker)).toMatchObject({ kind: 'worker' });
    // Still only from this worker.
    const forged = { ...report, sessionContract: { ...report.sessionContract, producer: { workerId: 'retired-worker', generation: 0 } } };
    expect(s.controller.ingest(forged, s.worker)).toMatchObject({ kind: 'reject' });
  });
  it('admits a side answer from the live worker without creating a main-turn execution', () => {
    const s = fixture();
    const workerScope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = workerScope.beginRuntime();
    workerScope.assign(binding.bindingId, s.runtime);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: workerScope });
    const result = workerScope.run(binding, () => metadata({
      type: 'codex_app_btw_result', messageId: 'om_side', nativeSessionId: 'native1', question: 'Context?', answer: 'Side answer',
    }));
    expect(s.controller.ingest(result, s.worker)).toMatchObject({ kind: 'worker' });
    expect(s.store.executions(s.ref)).toHaveLength(0);

    const replacement = s.controller.bindWorker(2).worker;
    expect(s.controller.ingest(result, replacement)).toMatchObject({ kind: 'reject' });
  });
  it.each(['init', 'replacement', 'in-process', 'argv'] as const)('admits durable notices through the current worker channel (%s)', scenario => {
    const s = fixture();
    const execution = s.controller.admitInput('om_turn');
    if (scenario !== 'argv') s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    const producer = scenario === 'replacement' ? s.controller.bindWorker(2).worker : s.worker;
    const scope = new WorkerSessionEventScope(s.ref, producer);
    scope.noteAdmission({ ref: execution, runtime: scenario === 'argv' ? undefined : s.runtime,
      phase: scenario === 'argv' ? 'queued' : 'running' });
    let binding: ReturnType<typeof scope.beginRuntime> | undefined;
    if (scenario !== 'init') {
      binding = scope.beginRuntime();
      scope.assign(binding.bindingId, s.runtime);
    }
    if (scenario === 'replacement' || scenario === 'in-process') {
      const next = s.controller.reserveBinding('binding-next', producer);
      s.controller.bindRuntime('binding-next', producer, {
        backend: 'tmux', physicalId: '222:start2', nativeSessionId: 'native-next', proof: 'process_start',
      });
      if (scenario === 'replacement') {
        binding = scope.beginRuntime();
        scope.assign(binding.bindingId, next);
      }
    }
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const emit = (message: any) => binding ? scope.run(binding, () => metadata(message)) : metadata(message);
    for (const message of [
      { type: 'user_notify', kind: 'structured_turn_not_collected', turnId: 'om_turn', noticeId: 'a'.repeat(32), message: 'warning' },
      { type: 'turn_display_retired', turnId: 'om_turn', noticeId: 'a'.repeat(32), message: '', silent: true },
    ]) {
      const wire = emit(message);
      expect(wire.sessionContract.scope.runtime).toBeUndefined();
      expect(wire.sessionContract.bindingId).toBeUndefined();
      expect(wire.sessionContract.scope.execution).toEqual(execution);
      expect(s.controller.ingest(wire, producer)).toMatchObject({ kind: 'worker' });
    }
  });

  it('rejects lookalike notices without losing execution, sequence, or worker fences', () => {
    const s = fixture();
    const execution = s.controller.admitInput('om_turn');
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    scope.noteAdmission({ ref: execution, phase: 'queued' });
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, s.runtime);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const wire = scope.run(binding, () => metadata({ type: 'user_notify', kind: 'structured_turn_not_collected',
      turnId: 'om_turn', noticeId: 'a'.repeat(32), message: 'warning' }));
    expect(s.controller.ingest({ ...wire, noticeId: undefined }, s.worker)).toMatchObject({ kind: 'reject' });
    for (const invalid of [
      { kind: 'other_notice' }, { kind: '' }, { kind: undefined },
      { turnId: undefined }, { turnId: '' },
    ]) {
      const lookalike = { ...wire, ...invalid };
      expect(s.controller.ingest(lookalike, s.worker)).toMatchObject({ kind: 'reject' });
    }
    const forged = structuredClone(wire);
    forged.sessionContract.scope.execution.executionId = 'missing-execution';
    expect(s.controller.ingest(forged, s.worker)).toMatchObject({ kind: 'reject', reason: 'execution_scope_unproven' });
    s.controller.bindWorker(2);
    expect(s.controller.ingest(wire, s.worker)).toMatchObject({ kind: 'reject' });
  });

  it('re-admits the narrow notice after flushPrimary and delivers it to the legacy handler', async () => {
    const s = fixture();
    const execution = s.controller.admitInput('om_turn');
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    scope.noteAdmission({ ref: execution, phase: 'queued' });
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, s.runtime);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const wire = scope.run(binding, () => metadata({ type: 'user_notify', kind: 'structured_turn_not_collected',
      turnId: 'om_turn', noticeId: 'a'.repeat(32), message: 'warning' }));
    const worker = { send: vi.fn() }; s.ds.worker = worker as any;
    const legacy = vi.fn();
    vi.spyOn(s.controller, 'flushPrimary').mockResolvedValue();
    const env: any = {
      sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'notice-flush', handleLegacyWorkerMessage: legacy,
    };
    const handle = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', env);
    await handle(wire);
    expect(legacy).toHaveBeenCalledWith(expect.objectContaining({
      type: 'user_notify', turnId: 'om_turn', noticeId: 'a'.repeat(32),
    }));
  });

  it('continues its exact claimed managed suspend after primary control withdraws worker readiness', async () => {
    const fixtureState = fixture();
    const daemon = fixtureState.ds;
    daemon.worker = { killed: false, send: vi.fn(), kill: vi.fn() } as any;
    daemon.initConfig = { backendType: 'tmux' } as any;
    fixtureState.store.apply(fixtureState.ref, { type: 'worker_online', worker: fixtureState.worker });
    vi.spyOn(fixtureState.controller, 'flushPrimary').mockResolvedValue();
    let destructiveChecks = 0;
    const scope: any = {
      primarySuspendInFlight: new WeakMap(), primarySuspendApplying: new WeakSet(), sameRuntime,
      controllerForSession: () => fixtureState.controller, sessionContractPrimary: () => true,
      hasProtectedSessionMutationOwnership: () => false, isSessionTransferring: () => false,
      isSuspendableBackendType: () => true, trackLifecycleRetirement: vi.fn(), clearLifecycleRetirement: vi.fn(),
      suspendBackingVerifier: () => { destructiveChecks++; return destructiveChecks > 1; },
      hasPendingOrdinaryImInput: () => false, hasUnsettledAcceptedInput: () => false,
      isSessionRestartInFlight: () => false, isSessionEffortChangeInFlight: () => false,
      logger: { warn: vi.fn(), info: vi.fn() }, tag: () => 'test',
      restartCoordinator: { cancelSession: vi.fn() }, armWorkerKillBackstop: vi.fn(),
      clearAcceptedInputTurns: vi.fn(), invalidateStuckWarning: vi.fn(), invalidateTuiPrompt: vi.fn(),
      clearIdleAutoCompactStretch: vi.fn(), takeSessionPreviewTarget: () => undefined,
      sessionStore: { updateSessionPid: vi.fn(), updateSession: vi.fn() },
      dashboardEventBus: { publish: vi.fn() }, clearPendingSuspendClaim: vi.fn(),
    };
    scope.managedSuspendAttemptId = loadWorkerPoolFunction('managedSuspendAttemptId', scope);
    scope.suspendWorker = loadWorkerPoolFunction('suspendWorker', scope);
    const suspend = loadWorkerPoolFunction('suspendWorkerAsync', scope);
    const safe = loadWorkerPoolFunction('canSafelyReclaimWorkerForInstallChange', scope);
    const request = { larkAppId: fixtureState.appId, sessionId: daemon.session.sessionId, requestId: 'request',
      chatId: 'oc_test', rootMessageId: 'root', origin: { turnId: 'turn', workerGeneration: 1 },
      operationId: 'retire', reason: 'ended' };
    const receipt: any = { version: 1, input: { ...request, questions: [], timeoutMs: 0 }, origin: request.origin,
      retirement: { operationId: 'retire', reason: 'ended', requestedAt: 1 }, result: { kind: 'invalidated' } };
    const control = createManagedAskControl({
      appId: fixtureState.appId, inspect: () => receipt, retire: () => receipt, snapshot: () => undefined,
      session: (_sessionId, operationId) => ({ larkAppId: fixtureState.appId, chatId: 'oc_test', rootMessageId: 'root',
        workerGeneration: 1, workerAlive: true, resourceOwned: true, safeToSuspend: safe(daemon, operationId),
        terminalExecutionKeys: [managedAskOriginKey(request.origin)] }),
      suspend: (_sessionId, guard, operationId) => suspend(daemon, 'managed_ask_retired', guard, operationId),
    });
    expect(daemon.workerReady).toBe(true);
    await expect(control.release(request)).resolves.toMatchObject({ status: 'unknown' });
    expect(destructiveChecks).toBe(1);
    expect(fixtureState.controller.operation()?.phase).toBe('uncertain');
    const originalOperationId = fixtureState.controller.operation()!.operationId;
    await expect(control.release(request)).resolves.toMatchObject({ status: 'suspended' });
    expect(destructiveChecks).toBe(2);
    expect(fixtureState.controller.operation(originalOperationId)?.phase).toBe('confirmed');
    expect(fixtureState.store.read(fixtureState.ref)?.lifecycle).toBe('suspended');
    expect(daemon.worker).toBeNull();
  });

  it('emits install-change reclamation after the asynchronous primary suspend completes', async () => {
    const fixtureState = fixture();
    const daemon = fixtureState.ds;
    daemon.worker = { killed: false, send: vi.fn(), kill: vi.fn() } as any;
    daemon.initConfig = { backendType: 'tmux' } as any;
    daemon.session.queuedActivationTail = [{ turnId: 'om_replacement', ownerRuntime: 'new' } as any];
    fixtureState.store.apply(fixtureState.ref, { type: 'worker_online', worker: fixtureState.worker });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(fixtureState.controller, 'flushPrimary').mockImplementation(() => gate);
    const reclaimed = vi.fn();
    const scope: any = {
      primarySuspendInFlight: new WeakMap(), primarySuspendApplying: new WeakSet(), sameRuntime,
      controllerForSession: () => fixtureState.controller, sessionContractPrimary: () => true,
      callbacks: { onInstallChangeReclaimed: reclaimed },
      CLI_INSTALL_CHANGED_SUSPEND: 'cli_install_changed',
      hasProtectedSessionMutationOwnership: () => false, isSessionTransferring: () => false,
      isSuspendableBackendType: () => true, trackLifecycleRetirement: vi.fn(), clearLifecycleRetirement: vi.fn(),
      suspendBackingVerifier: () => true,
      logger: { warn: vi.fn(), info: vi.fn() }, tag: () => 'test',
      restartCoordinator: { cancelSession: vi.fn() }, armWorkerKillBackstop: vi.fn(),
      clearAcceptedInputTurns: vi.fn(), invalidateStuckWarning: vi.fn(), invalidateTuiPrompt: vi.fn(),
      clearIdleAutoCompactStretch: vi.fn(), takeSessionPreviewTarget: () => undefined,
      sessionStore: { updateSessionPid: vi.fn(), updateSession: vi.fn() },
      dashboardEventBus: { publish: vi.fn() }, clearPendingSuspendClaim: vi.fn(),
    };
    scope.managedSuspendAttemptId = loadWorkerPoolFunction('managedSuspendAttemptId', scope);
    scope.suspendWorker = loadWorkerPoolFunction('suspendWorker', scope);
    const suspend = loadWorkerPoolFunction('suspendWorkerAsync', scope);
    const completion = suspend(daemon, 'cli_install_changed');
    expect(reclaimed).not.toHaveBeenCalled();
    release();
    await expect(completion).resolves.toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(reclaimed).toHaveBeenCalledOnce();
    expect(reclaimed).toHaveBeenCalledWith(daemon);
  });

  it('wires notifySessionClose into sliced suspend closures and fires it with the suspended reason', async () => {
    const fixtureState = fixture();
    const daemon = fixtureState.ds;
    daemon.worker = { killed: false, send: vi.fn(), kill: vi.fn() } as any;
    daemon.initConfig = { backendType: 'tmux' } as any;
    fixtureState.store.apply(fixtureState.ref, { type: 'worker_online', worker: fixtureState.worker });
    // Injected through the scope so the slice's erased import resolves to the
    // spy instead of the real (env-gated, no-op without configuration) hook.
    const notifySessionClose = vi.fn();
    const scope: any = {
      primarySuspendInFlight: new WeakMap(), primarySuspendApplying: new WeakSet(), sameRuntime,
      controllerForSession: () => fixtureState.controller, sessionContractPrimary: () => false,
      notifySessionClose,
      hasProtectedSessionMutationOwnership: () => false, isSessionTransferring: () => false,
      isSuspendableBackendType: () => true, trackLifecycleRetirement: vi.fn(), clearLifecycleRetirement: vi.fn(),
      suspendBackingVerifier: () => true,
      logger: { warn: vi.fn(), info: vi.fn() }, tag: () => 'test',
      restartCoordinator: { cancelSession: vi.fn() }, armWorkerKillBackstop: vi.fn(),
      clearAcceptedInputTurns: vi.fn(), invalidateStuckWarning: vi.fn(), invalidateTuiPrompt: vi.fn(),
      clearIdleAutoCompactStretch: vi.fn(), takeSessionPreviewTarget: () => undefined,
      sessionStore: { updateSessionPid: vi.fn(), updateSession: vi.fn() },
      dashboardEventBus: { publish: vi.fn() }, clearPendingSuspendClaim: vi.fn(),
    };
    const suspendWorker = loadWorkerPoolFunction<(ds: DaemonSession, reason?: string) => boolean>('suspendWorker', scope);
    expect(suspendWorker(daemon, 'suspended_idle')).toBe(true);
    expect(notifySessionClose).toHaveBeenCalledOnce();
    expect(notifySessionClose).toHaveBeenCalledWith(daemon.session.sessionId, 'suspended');
  });

  it('settles a claimed managed suspend without effects when accepted input arrives during primary flush', async () => {
    const fixtureState = fixture();
    const daemon = fixtureState.ds;
    daemon.worker = { killed: false, send: vi.fn(), kill: vi.fn() } as any;
    daemon.initConfig = { backendType: 'tmux' } as any;
    fixtureState.store.apply(fixtureState.ref, { type: 'worker_online', worker: fixtureState.worker });
    let pending = false;
    let suspendOperationId: string | undefined;
    vi.spyOn(fixtureState.controller, 'flushPrimary').mockImplementation(async () => {
      suspendOperationId ??= fixtureState.controller.operation()?.operationId;
      pending = true;
    });
    let destructiveChecks = 0;
    const scope: any = {
      primarySuspendInFlight: new WeakMap(), primarySuspendApplying: new WeakSet(), sameRuntime,
      controllerForSession: () => fixtureState.controller, sessionContractPrimary: () => true,
      hasProtectedSessionMutationOwnership: () => false, isSessionTransferring: () => false,
      isSuspendableBackendType: () => true, trackLifecycleRetirement: vi.fn(), clearLifecycleRetirement: vi.fn(),
      suspendBackingVerifier: () => { destructiveChecks++; return false; },
      logger: { warn: vi.fn() }, tag: () => 'test',
    };
    scope.managedSuspendAttemptId = loadWorkerPoolFunction('managedSuspendAttemptId', scope);
    scope.suspendWorker = loadWorkerPoolFunction('suspendWorker', scope);
    const suspend = loadWorkerPoolFunction('suspendWorkerAsync', scope);
    expect(await suspend(daemon, 'managed_ask_retired', () => !pending)).toBe(false);
    expect(destructiveChecks).toBe(0);
    expect(fixtureState.controller.operation(suspendOperationId)?.phase).toBe('failed_before_effect');
    expect(fixtureState.controller.allowsInput()).toBe(true);
    expect(fixtureState.store.read(fixtureState.ref)?.lifecycle).toBe('active');
  });
  it('uses a new linked attempt only after the prior managed suspend proved no effects', async () => {
    const fixtureState = fixture();
    const daemon = fixtureState.ds;
    daemon.worker = { killed: false, send: vi.fn(), kill: vi.fn() } as any;
    daemon.initConfig = { backendType: 'tmux' } as any;
    fixtureState.store.apply(fixtureState.ref, { type: 'worker_online', worker: fixtureState.worker });
    let pending = false;
    let first = true;
    vi.spyOn(fixtureState.controller, 'flushPrimary').mockImplementation(async () => {
      if (first) { first = false; pending = true; }
    });
    let effects = 0;
    const scope: any = {
      primarySuspendInFlight: new WeakMap(), primarySuspendApplying: new WeakSet(), sameRuntime,
      controllerForSession: () => fixtureState.controller, sessionContractPrimary: () => true,
      hasProtectedSessionMutationOwnership: () => false, isSessionTransferring: () => false,
      isSuspendableBackendType: () => true, trackLifecycleRetirement: vi.fn(), clearLifecycleRetirement: vi.fn(),
      suspendBackingVerifier: () => { effects++; return false; },
      logger: { warn: vi.fn(), info: vi.fn() }, tag: () => 'test',
    };
    scope.managedSuspendAttemptId = loadWorkerPoolFunction('managedSuspendAttemptId', scope);
    scope.suspendWorker = loadWorkerPoolFunction('suspendWorker', scope);
    const suspend = loadWorkerPoolFunction('suspendWorkerAsync', scope);
    expect(await suspend(daemon, 'managed_ask_retired', () => !pending, 'managed-ask-retire')).toBe(false);
    expect(fixtureState.controller.operation('managed-ask-retire')?.phase).toBe('failed_before_effect');
    pending = false;
    expect(await suspend(daemon, 'managed_ask_retired', () => !pending, 'managed-ask-retire')).toBe(false);
    expect(effects).toBe(1);
    expect(fixtureState.controller.operation()?.operationId).not.toBe('managed-ask-retire');
    expect(fixtureState.controller.operation()?.phase).toBe('uncertain');
  });
  it.each([
    { turnId: undefined, retry: false },
    { turnId: 'om_initial_capture', retry: false },
    { turnId: undefined, retry: true },
    { turnId: 'om_initial_capture', retry: true },
  ])('publishes the initial capture tuple inside its runtime before rendering (turn=$turnId, retry=$retry)', async ({ turnId, retry }) => {
    vi.useFakeTimers();
    const s = fixture();
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const reservations = new Map<string, (allowed: boolean) => void>();
    const sent: WorkerToDaemon[] = [];
    const admitted: string[] = [];
    let starts = 0;
    const env: Record<string, unknown> = {
      workerSessionEventScope: scope, pendingRuntimeReservations: reservations,
      currentBotmuxTurnId: undefined, currentBotmuxDispatchAttempt: undefined,
      currentBotmuxCallerOpenId: undefined, captureRevision: 0, captureIdentityAnnounced: false,
      activeRestartAttemptId: undefined, closeRequested: false,
      spawnCliBody: vi.fn(async () => {
        starts += 1;
        expect(sent.filter(message => message.type === 'capture_identity')).toHaveLength(starts);
        if (retry && starts === 1) throw new Error('Preparation failed before runtime publication');
      }),
      publishRuntimeContract: async (binding: RuntimeEventBinding) => {
        const runtime = s.controller.bindRuntime(binding.bindingId, s.worker, {
          backend: 'tmux', physicalId: '222:start', nativeSessionId: 'restored-adopt', proof: 'process_start',
        });
        scope.assign(binding.bindingId, runtime.ref);
        for (const message of s.store.deferredEvents<WorkerToDaemon>(s.ref, binding.bindingId)) {
          admitted.push(s.controller.ingest(message, s.worker).kind);
        }
      },
      log: vi.fn(),
    };
    const metadata = loadWorkerFunction<(message: WorkerToDaemon) => WorkerToDaemon>('sessionEventMetadata', env);
    env.send = (raw: WorkerToDaemon) => {
      const message = metadata(raw);
      sent.push(message);
      if (message.type === 'runtime_binding_started') {
        s.controller.reserveBinding(message.bindingId, s.worker);
        reservations.get(message.bindingId)?.(true);
      } else if (message.type === 'runtime_binding_aborted') {
        if (!message.sessionContract) throw new Error('Missing abort metadata');
        s.controller.abandonBinding(message.bindingId, s.worker, message.sessionContract.eventId);
        scope.confirmAbortedStart(message.bindingId);
      } else if (message.type === 'capture_identity') {
        expect(s.controller.ingest(message, s.worker).kind).toBe('defer');
      }
    };
    const capture = loadWorkerFunction<(turnId?: string, attempt?: number, caller?: string) => void>('setCaptureIdentity', env);
    capture(turnId, undefined, 'ou_owner');
    expect(sent).toEqual([]);
    expect(env.currentBotmuxTurnId).toBe(turnId);

    const spawn = loadWorkerFunction<(cfg: { prompt: string }) => Promise<void>>('spawnCli', env);
    if (retry) {
      await expect(spawn({ prompt: '' })).rejects.toThrow('Preparation failed before runtime publication');
      expect(scope.currentBinding()).toBeUndefined();
    }
    await spawn({ prompt: '' });
    expect(admitted).toEqual(['current']);
    expect(sent.filter(message => message.type === 'capture_identity').at(-1)).toMatchObject({
      revision: 0,
      sessionContract: { bindingId: scope.currentBinding()?.bindingId },
      ...(turnId ? { turnId } : {}),
    });
  });

  it('accepts capture identity before the worker reports execution start', () => {
    const s = fixture();
    const turnId = 'om_adopt_screenshot';
    const capture = {
      type: 'capture_identity', turnId, revision: 1,
      sessionContract: s.context(1),
    };
    expect(s.controller.ingest(capture, s.worker)).toMatchObject({ kind: 'current' });
    const execution = s.store.executions(s.ref, turnId)[0];
    expect(execution).toMatchObject({ phase: 'queued' });
    expect(execution.runtime).toBeUndefined();
  });

  it('does not upgrade an old runtime scope through a newer pending binding', () => {
    const s = fixture(); const execution = s.controller.admitInput('known-turn'); s.controller.reserveBinding('new-pending', s.worker);
    const before = s.store.read(s.ref)!.revision;
    const message = { type: 'managed_turn_origin', turnId: 'known-turn', sessionContract: { ...s.context(1, { runtime: s.runtime, execution }), bindingId: 'new-pending' } };
    expect(s.controller.ingest(message, s.worker)).toMatchObject({ kind: 'reject', reason: 'runtime_binding_scope_mismatch' });
    expect(s.store.deferredEvents(s.ref, 'new-pending')).toEqual([]); expect(s.store.read(s.ref)!.revision).toBe(before);
  });
  it.each([false, true])('restores the surviving runtime when overlapping starts abort in either order (newestFirst=%s)', newestFirst => {
    const s = fixture(); const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const old = scope.beginRuntime(); scope.assign(old.bindingId, s.runtime);
    const a = scope.beginRuntime(); const b = scope.beginRuntime();
    for (const binding of newestFirst ? [b, a] : [a, b]) scope.restoreAfterAbortedStart(binding);
    expect(scope.currentBinding()).toBe(old);
    expect(admitSessionCommand('restart', { version: 2, runtime: s.runtime, operationId: 'restart' }, scope.currentBinding()?.runtime, 'restart').allowed).toBe(true);
  });
  it.each(['transaction_failure', 'lost_ack'] as const)('retries no-spawn evidence until the host confirms durable abandonment (%s)', condition => {
    vi.useFakeTimers(); const s = fixture(); const workerScope = new WorkerSessionEventScope(s.ref, s.worker);
    const old = workerScope.beginRuntime(); workerScope.assign(old.bindingId, s.runtime);
    const aborted = workerScope.beginRuntime(); s.controller.reserveBinding(aborted.bindingId, s.worker);
    workerScope.restoreAfterAbortedStart(aborted);
    const env: any = { workerSessionEventScope: workerScope };
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', env);
    const receive = loadWorkerFunction<(message: any) => Promise<void>>('handleContractDaemonMessage', env);
    let dropAck = condition === 'lost_ack';
    const worker = { send: vi.fn((message: any) => { if (dropAck) { dropAck = false; return; } void receive(message); }) }; s.ds.worker = worker as any;
    const hostScope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: vi.fn() };
    const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', hostScope);
    const db = openDatabaseSyncOrThrow(s.store.filename); handles.push(db);
    if (condition === 'transaction_failure') db.exec("CREATE TRIGGER fail_abort BEFORE INSERT ON events WHEN NEW.type='runtime_lost' BEGIN SELECT RAISE(ABORT,'abort_failed'); END");
    const pending: Promise<void>[] = []; const report = vi.fn(() => { pending.push(host(metadata({ type: 'runtime_binding_aborted', bindingId: aborted.bindingId }))); });
    workerScope.reportAbortedStart(aborted, report);
    return (async () => {
      await Promise.all(pending);
      if (condition === 'transaction_failure') {
        expect(s.store.binding(s.ref, aborted.bindingId)?.phase).toBe('starting');
        expect(s.controller.bindingMayStart(aborted.bindingId)).toBe(false);
        expect(worker.send).not.toHaveBeenCalled();
        db.exec('DROP TRIGGER fail_abort');
        s.ds = { ...s.ds, session: structuredClone(s.ds.session) }; s.store.close();
        const reopened = new SessionContractStore(s.data, s.appId); handles.push(reopened);
        hostScope.sessionController = new SessionController(s.ds, reopened); hostScope.ds = s.ds;
      }
      await vi.advanceTimersByTimeAsync(1_001); await Promise.all(pending);
      expect(report).toHaveBeenCalledTimes(2);
      expect(hostScope.sessionController.store.binding(s.ref, aborted.bindingId)?.phase).toBe('stopped');
      expect(hostScope.sessionController.store.hasPendingRuntimeReplacement(s.ref, s.runtime)).toBe(false);
      const sent = report.mock.calls.length; await vi.advanceTimersByTimeAsync(5_000); expect(report).toHaveBeenCalledTimes(sent);
      await host(workerScope.run(old, () => metadata({ type: 'claude_exit', code: 1 })));
      expect(hostScope.handleLegacyWorkerMessage).toHaveBeenCalledOnce();
    })();
  });
  it.each(['managed_turn_origin', 'managed_turn_origin_revoked'])('rejects an unadmitted %s before persisting a deferred event', type => {
    const s = fixture(); s.controller.reserveBinding('unbound-start', s.worker);
    const execution = { executionId: 'not-admitted', turnId: 'unknown-turn', dispatchAttempt: 1 };
    const before = s.store.read(s.ref)!.revision;
    const admission = s.controller.ingest({ type, turnId: execution.turnId, dispatchAttempt: 1,
      sessionContract: { ...s.context(1, { execution }), bindingId: 'unbound-start' } }, s.worker);
    expect(admission.kind).toBe('reject');
    expect(s.store.deferredEvents(s.ref, 'unbound-start')).toEqual([]);
    expect(s.store.executions(s.ref)).toEqual([]); expect(s.store.read(s.ref)!.revision).toBe(before);
  });
  it('removes a rejected deferred authority record left by an earlier boot', async () => {
    const s = fixture(); s.controller.reserveBinding('old-poison', s.worker);
    const context = { ...s.context(1, { execution: { executionId: 'not-admitted', turnId: 'unknown-turn' } }), bindingId: 'old-poison' };
    s.store.deferEvent(s.ref, 'old-poison', context.eventId, context.sequence, { type: 'managed_turn_origin_revoked', turnId: 'unknown-turn', sessionContract: context });
    const worker = { send: vi.fn() }; s.ds.worker = worker as any;
    const scope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: vi.fn() };
    const handler = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', scope); scope.handleWorkerMessage = handler;
    await handler({ type: 'runtime_binding', bindingId: 'old-poison', identity: { backend: 'tmux', physicalId: '222:start2', proof: 'process_start' },
      sessionContract: { ...s.context(2, {}), bindingId: 'old-poison' } });
    expect(s.store.deferredEvents(s.ref, 'old-poison')).toEqual([]); expect(s.store.executions(s.ref)).toEqual([]);
    expect(scope.handleLegacyWorkerMessage).not.toHaveBeenCalled();
  });
  it('does not let a rejected message discard another deferred event with the same id', async () => {
    const s = fixture(); const execution = s.controller.admitInput('known-turn'); s.controller.reserveBinding('legitimate-pending', s.worker);
    const context = { ...s.context(1, { execution }), bindingId: 'legitimate-pending' };
    const message = { type: 'managed_turn_origin', turnId: 'known-turn', sessionContract: context };
    expect(s.controller.ingest(message, s.worker).kind).toBe('defer');
    const worker = { send: vi.fn() }; s.ds.worker = worker as any;
    const scope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: vi.fn() };
    const handler = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', scope);
    await handler({ ...message, sessionContract: { ...context, producer: { workerId: 'unproven-worker', generation: 1 } } });
    expect(s.store.deferredEvents(s.ref, 'legitimate-pending')).toEqual([message]);
  });
  it.each(['refused', 'unanswered'] as const)('settles a %s spawn reservation and restores the surviving binding before a genuine crash', async condition => {
    vi.useFakeTimers(); const s = fixture();
    const workerScope = new WorkerSessionEventScope(s.ref, s.worker); const previous = workerScope.beginRuntime(); workerScope.assign(previous.bindingId, s.runtime);
    const reservations = new Map(); const pending: Promise<void>[] = [];
    const env: any = { workerSessionEventScope: workerScope, pendingRuntimeReservations: reservations,
      activeRestartAttemptId: undefined, closeRequested: false, initialInputOwnershipPending: false,
      spawnCliBody: vi.fn(), publishRuntimeContract: vi.fn(), CliSpawnSupersededError: class extends Error {}, log: vi.fn() };
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', env);
    s.controller.ingest(workerScope.run(previous, () => metadata({ type: 'ready' })), s.worker);
    s.controller.ingest(workerScope.run(previous, () => metadata({ type: 'prompt_ready' })), s.worker);
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); let flushes = 0;
    vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => flushes++ === 0 ? gate : Promise.resolve());
    const receive = loadWorkerFunction<(message: any) => Promise<void>>('handleContractDaemonMessage', env);
    const worker = { send: vi.fn((message: any) => { void receive(message); }) }; s.ds.worker = worker as any;
    const legacy = vi.fn(); const hostScope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: legacy };
    const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', hostScope); hostScope.handleWorkerMessage = host;
    env.send = (message: any) => { pending.push(host(metadata(message))); };
    const spawn = loadWorkerFunction<(cfg: any) => Promise<void>>('spawnCli', env);
    const started = spawn({ prompt: '' });
    const rejected = expect(started).rejects.toBeInstanceOf(condition === 'refused' ? env.CliSpawnSupersededError : RuntimeReservationExpiredError);
    const abandoned = workerScope.currentBinding()!;
    if (condition === 'refused') { s.controller.beginControl('close', 'close-during-start'); release(); }
    else { await vi.advanceTimersByTimeAsync(RUNTIME_RESERVATION_DEADLINE_MS + 1); release(); }
    await rejected; await Promise.all(pending); await Promise.all(pending);
    if (condition === 'refused') s.controller.controlResult('close-during-start', 'rejected');
    expect(env.spawnCliBody).not.toHaveBeenCalled(); expect(workerScope.currentBinding()).toBe(previous);
    expect(worker.send.mock.calls.some(([message]) => message.type === 'runtime_contract_reserved' && message.mayStart)).toBe(false);
    expect(s.store.binding(s.ref, abandoned.bindingId)?.phase).toBe('stopped');
    expect(s.store.hasPendingRuntimeReplacement(s.ref, s.runtime)).toBe(false);
    expect(() => s.controller.bindRuntime(abandoned.bindingId, s.worker, { backend: 'tmux', physicalId: '222:start2', proof: 'process_start' })).toThrow('runtime_reservation_abandoned');
    await host(workerScope.run(previous, () => metadata({ type: 'claude_exit', code: 1 })));
    expect(legacy).toHaveBeenCalledOnce();
  });
  it('allows restart retry after persistence of the start claim fails before any physical effect', () => {
    const s = fixture(); let ds = { ...s.ds, session: structuredClone(s.ds.session), worker: null } as DaemonSession;
    let controller = s.controller; const db = openDatabaseSyncOrThrow(s.store.filename); handles.push(db);
    db.exec("CREATE TRIGGER fail_start_claim BEFORE INSERT ON events WHEN NEW.type='control_started' BEGIN SELECT RAISE(ABORT,'start_claim_failed'); END");
    const scope: any = { RestartCoordinator, findActiveBySessionId: () => ds, controllerForSession: () => controller,
      isSessionTransferring: () => false, sessionContractPrimary: () => false,
      destroyLivePaneBeforeRestart: vi.fn(), forkWorker: vi.fn(), logger: { warn: vi.fn() }, tag: () => 'test' };
    scope.restartCoordinator = loadWorkerPoolClosure('restartCoordinator', scope);
    const restart = loadWorkerPoolFunction<(ds: DaemonSession, observer: any) => any>('requestSessionRestart', scope);
    try {
      const first = restart(ds, { source: 'slash', notify: vi.fn() });
      expect(scope.forkWorker).not.toHaveBeenCalled();
      expect(controller.operation(first.attemptId)?.phase).toBe('failed_before_effect');
      expect(controller.allowsInput()).toBe(true);
      db.exec('DROP TRIGGER fail_start_claim'); s.store.close();
      const reopened = new SessionContractStore(s.data, s.appId); handles.push(reopened); controller = new SessionController(ds, reopened);
      const next = restart(ds, { source: 'slash', notify: vi.fn() });
      expect(next.joined).toBe(false); expect(next.attemptId).not.toBe(first.attemptId);
      expect(scope.forkWorker).toHaveBeenCalledOnce();
    } finally { scope.restartCoordinator.reset(); }
  });
  it.each([false, true])('reverifies the original uncertain suspend, including after reopen (primary=%s)', async primary => {
    const s = fixture(); let controller = s.controller;
    const worker = { killed: false, send: vi.fn(), kill: vi.fn() }; s.ds.worker = worker as any;
    s.ds.initConfig = { backendType: 'tmux' } as any;
    const verifier = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const scope: any = { controllerForSession: () => controller, sessionContractPrimary: () => primary,
      primarySuspendInFlight: new WeakMap(), primarySuspendApplying: new WeakSet(), sameRuntime,
      hasProtectedSessionMutationOwnership: () => false, isSessionTransferring: () => false,
      isSuspendableBackendType: () => true, suspendBackingVerifier: verifier,
      trackLifecycleRetirement: vi.fn(), clearLifecycleRetirement: vi.fn(), armWorkerKillBackstop: vi.fn(),
      invalidateStuckWarning: vi.fn(), invalidateTuiPrompt: vi.fn(), clearIdleAutoCompactStretch: vi.fn(),
      clearPendingSuspendClaim: vi.fn(), clearAcceptedInputTurns: vi.fn(),
      takeSessionPreviewTarget: () => undefined, sessionStore: { updateSessionPid: vi.fn(), updateSession: vi.fn() },
      dashboardEventBus: { publish: vi.fn() }, restartCoordinator: { cancelSession: vi.fn() }, logger: { warn: vi.fn(), info: vi.fn() }, tag: () => 'test' };
    scope.suspendWorker = loadWorkerPoolFunction('suspendWorker', scope);
    const suspend = loadWorkerPoolFunction<(ds: DaemonSession) => Promise<boolean>>('suspendWorkerAsync', scope);
    scope.managedSuspendAttemptId = loadWorkerPoolFunction('managedSuspendAttemptId', scope);
    expect(await suspend(s.ds)).toBe(false);
    const operation = controller.operation()!;
    expect(operation).toMatchObject({ kind: 'suspend', phase: 'uncertain' });
    expect(controller.allowsInput()).toBe(false); expect(worker.send).not.toHaveBeenCalled();
    s.ds = { ...s.ds, session: structuredClone(s.ds.session) };
    s.store.close(); const reopened = new SessionContractStore(s.data, s.appId); handles.push(reopened);
    controller = new SessionController(s.ds, reopened);
    expect(await suspend(s.ds)).toBe(true);
    expect(verifier).toHaveBeenCalledTimes(2);
    expect(controller.operation(operation.operationId)?.phase).toBe('confirmed');
    expect(reopened.read(s.ref)?.lifecycle).toBe('suspended');
    expect(reopened.read(s.ref)?.activeOperationId).toBeUndefined();
    expect(worker.send).toHaveBeenCalledTimes(1); expect(s.ds.worker).toBeNull();
    expect(controller.prepareResume()).toBeDefined();
  });
  it.each(['suspend', 'cancel'] as const)('recovers persisted uncertain %s through restart without granting late callbacks authority', kind => {
    const s = fixture(); const execution = s.controller.admitInput('old-turn');
    s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.controller.beginControl(kind, 'old-control', kind === 'cancel' ? execution : undefined);
    s.controller.controlStarted('old-control'); s.controller.controlResult('old-control', 'uncertain');
    s.ds = { ...s.ds, session: structuredClone(s.ds.session) };
    s.store.close(); const reopened = new SessionContractStore(s.data, s.appId); handles.push(reopened);
    const controller = new SessionController(s.ds, reopened);
    const restart = controller.beginControl('restart', 'recovery-restart');
    expect(restart.joined).toBe(false); expect(restart.operation.previousLifecycle).toBe('active');
    controller.controlStarted('recovery-restart');
    expect(controller.allowsInput()).toBe(false);
    expect(reopened.operation(s.ref, 'old-control')).toMatchObject({ phase: 'uncertain', error: 'superseded_by_restart' });
    controller.controlResult('old-control', 'confirmed');
    expect(reopened.read(s.ref)).toMatchObject({ lifecycle: 'active', activeOperationId: 'recovery-restart' });
    expect(controller.allowsInput()).toBe(false);
    const next = controller.reserveBinding('recovery-runtime', s.worker);
    controller.bindRuntime('recovery-runtime', s.worker, { backend: 'tmux', physicalId: '222:start2', proof: 'process_start' }, 'recovery-restart');
    controller.ingest({ type: 'ready', sessionContract: s.context(1, {}) }, s.worker);
    controller.ingest({ type: 'prompt_ready', sessionContract: s.context(2, { runtime: next }) }, s.worker);
    controller.ingest({ type: 'restart_result', attemptId: 'recovery-restart', status: 'succeeded', sessionContract: s.context(3, { runtime: next, operationId: 'recovery-restart' }) }, s.worker);
    expect(controller.allowsInput()).toBe(true); expect(s.ds.cliReady).toBe(true);
    controller.ingest({ type: 'turn_terminal', turnId: 'old-turn', status: 'completed', sessionContract: s.context(4, { runtime: s.runtime, execution }) }, s.worker);
    expect(controller.currentRuntime()).toEqual(next); expect(s.ds.cliReady).toBe(true);
    expect(reopened.execution(s.ref, execution.executionId)?.phase).toBe('succeeded');
  });
  it.each(['suspend', 'cancel'] as const)('does not restart over an applying %s or lift its fence on ordinary readiness', kind => {
    const s = fixture(); const execution = s.controller.admitInput('old-turn'); s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.controller.beginControl(kind, 'active-control', kind === 'cancel' ? execution : undefined); s.controller.controlStarted('active-control');
    expect(() => s.controller.beginControl('restart')).toThrow('control_operation_in_progress');
    s.controller.controlResult('active-control', 'uncertain');
    s.controller.ingest({ type: 'ready', sessionContract: s.context(1, {}) }, s.worker);
    s.controller.ingest({ type: 'prompt_ready', sessionContract: s.context(2) }, s.worker);
    expect(s.controller.allowsInput()).toBe(false); expect(s.controller.operation()?.operationId).toBe('active-control');
  });
  it.each(['suspend', 'cancel'] as const)('starts physical recovery for persisted uncertain %s through the actual restart route', kind => {
    const s = fixture(); const execution = s.controller.admitInput('old-turn'); s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.controller.beginControl(kind, 'uncertain-control', kind === 'cancel' ? execution : undefined);
    s.controller.controlStarted('uncertain-control'); s.controller.controlResult('uncertain-control', 'uncertain');
    const ds = { ...s.ds, session: structuredClone(s.ds.session), worker: null } as DaemonSession;
    s.store.close(); const reopened = new SessionContractStore(s.data, s.appId); handles.push(reopened);
    const controller = new SessionController(ds, reopened);
    const scope: any = { RestartCoordinator, findActiveBySessionId: () => ds, controllerForSession: () => controller,
      isSessionTransferring: () => false, sessionContractPrimary: () => false,
      destroyLivePaneBeforeRestart: vi.fn(), forkWorker: vi.fn(), logger: { warn: vi.fn() }, tag: () => 'test' };
    scope.restartCoordinator = loadWorkerPoolClosure('restartCoordinator', scope);
    const restart = loadWorkerPoolFunction<(ds: DaemonSession, observer: any) => any>('requestSessionRestart', scope);
    try {
      const request = restart(ds, { source: 'slash', notify: vi.fn() });
      expect(request).toMatchObject({ joined: false }); expect(request.startFailure).toBeUndefined();
      expect(scope.destroyLivePaneBeforeRestart).toHaveBeenCalledWith(ds);
      expect(scope.forkWorker).toHaveBeenCalledWith(ds, '', expect.objectContaining({ restartAttemptId: request.attemptId }));
      expect(controller.operation()).toMatchObject({ operationId: request.attemptId, kind: 'restart', phase: 'applying' });
      expect(controller.allowsInput()).toBe(false);
    } finally { scope.restartCoordinator.reset(); }
  });
  it('admits startup exit with an argv opening turn not yet bound by a transcript start', async () => {
    const s = fixture();
    const execution = s.controller.admitInput('argv-opening-turn');
    const legacy = vi.fn(); const worker = { send: vi.fn() }; s.ds.worker = worker as any;
    const env: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'startup-exit', handleLegacyWorkerMessage: legacy };
    const handle = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', env);
    await handle({ type: 'claude_exit', code: 1, turnId: execution.turnId,
      sessionContract: s.context(1, { runtime: s.runtime, execution }) });
    expect(legacy).toHaveBeenCalledWith(expect.objectContaining({ type: 'claude_exit', code: 1 }));
    expect(s.store.runtime(s.ref)?.phase).toBe('stopped');
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
  });

  it('admits a current physical exit carrying an older runtime execution without granting a forged producer', () => {
    const s = fixture();
    const execution = s.controller.admitInput('old-turn');
    s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    const before = s.store.execution(s.ref, execution.executionId);
    const next = s.controller.reserveBinding('fresh-physical', s.worker);
    s.controller.bindRuntime('fresh-physical', s.worker, {
      backend: 'tmux', physicalId: '222:new-start', nativeSessionId: 'new-native', proof: 'process_start',
    });
    const workerScope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = workerScope.beginRuntime();
    workerScope.assign(binding.bindingId, next);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', {
      workerSessionEventScope: workerScope,
    });
    // The worker removes execution from physical exits; the controller enriches
    // the turnId back to the old execution. Exercise that real producer chain.
    const wire = workerScope.run(binding, () => metadata({ type: 'claude_exit', code: 1, turnId: execution.turnId }));
    expect(wire.sessionContract.scope.execution).toBeUndefined();
    expect(s.controller.ingest(wire, s.worker).kind).toBe('current');
    expect(s.store.runtime(s.ref, next.runtimeId)?.phase).toBe('stopped');
    expect(s.store.execution(s.ref, execution.executionId)).toEqual(before);

    // Same channel, but a runtime only a different worker has proven. Merely
    // knowing its reference (and a valid old execution) must not authorize it.
    const foreign = s.controller.bindWorker(2).worker;
    const foreignRuntime = s.controller.reserveBinding('foreign-runtime', foreign);
    s.controller.bindRuntime('foreign-runtime', foreign, { backend: 'tmux', physicalId: '333:foreign', proof: 'process_start' });
    expect(s.controller.ingest({ type: 'claude_exit', code: 1,
      sessionContract: s.context(50, { runtime: foreignRuntime, execution }) }, s.worker))
      .toMatchObject({ kind: 'reject', reason: 'runtime_producer_unproven' });
    expect(s.store.runtime(s.ref, foreignRuntime.runtimeId)?.phase).not.toBe('stopped');
    expect(s.store.execution(s.ref, execution.executionId)).toEqual(before);
  });

  it('records predecessor loss as history in the reserve-only window and still handles the later current crash', async () => {
    const s = fixture(); const execution = s.controller.admitInput('old-turn'); s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.controller.ingest({ type: 'ready', sessionContract: s.context(1, {}) }, s.worker);
    s.controller.ingest({ type: 'prompt_ready', sessionContract: s.context(2) }, s.worker);
    const next = s.controller.reserveBinding('pending-next', s.worker);
    const legacy = vi.fn(); const worker = { send: vi.fn() }; s.ds.worker = worker as any;
    const scope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: legacy };
    const handler = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', scope);
    expect(s.controller.gateway.admit('claude_exit', s.context(3), s.worker).kind).toBe('historical');
    await handler({ type: 'claude_exit', code: 0, sessionContract: s.context(3) });
    expect(legacy).not.toHaveBeenCalled();
    expect(s.store.runtime(s.ref, s.runtime.runtimeId)?.phase).toBe('stopped');
    expect(s.store.execution(s.ref, execution.executionId)?.phase).toBe('reconciling');
    expect(s.store.runtime(s.ref, next.runtimeId)?.phase).toBe('starting');
    s.controller.bindRuntime('pending-next', s.worker, { backend: 'tmux', physicalId: '222:start2', proof: 'process_start' });
    s.controller.ingest({ type: 'prompt_ready', sessionContract: s.context(4, { runtime: next }) }, s.worker);
    expect(s.ds.cliReady).toBe(true);
    await handler({ type: 'claude_exit', code: 1, sessionContract: s.context(5, { runtime: next }) });
    expect(legacy).toHaveBeenCalledOnce();
    expect(s.ds.cliReady).toBe(false);
  });
  it('does not mistake allocator high water or an orphaned reused reservation for an outstanding replacement', () => {
    const s = fixture(); const old = s.store.runtime(s.ref)!;
    const next = s.controller.reserveBinding('reuse-same-process', s.worker);
    const reused = s.controller.bindRuntime('reuse-same-process', s.worker, old.identity!);
    expect(reused.ref).toEqual(s.runtime); expect(next.epoch).toBeGreaterThan(s.runtime.epoch);
    expect(s.store.runtime(s.ref, next.runtimeId)?.phase).toBe('starting');
    expect(s.store.runtime(s.ref, next.runtimeId)?.identity).toBeUndefined();
    expect(s.store.hasPendingRuntimeReplacement(s.ref, s.runtime)).toBe(false);
    expect(s.controller.ingest({ type: 'claude_exit', code: 1, sessionContract: s.context(1) }, s.worker).kind).toBe('current');
    expect(s.store.runtime(s.ref)?.phase).toBe('stopped');
  });
  it('ignores reservations left by an older worker when classifying the current physical exit', () => {
    const s = fixture(); const identity = s.store.runtime(s.ref)!.identity!;
    s.controller.reserveBinding('abandoned-reservation', s.worker);
    const worker = s.controller.bindWorker(2).worker;
    s.controller.reserveBinding('reattach', worker); s.controller.bindRuntime('reattach', worker, identity);
    const context = { ...s.context(1), producer: worker, eventId: `${worker.workerId}:1` };
    expect(s.store.hasPendingRuntimeReplacement(s.ref, s.runtime)).toBe(false);
    expect(s.controller.ingest({ type: 'claude_exit', code: 1, sessionContract: context }, worker).kind).toBe('current');
  });
  it.each([false, true])('handles a physical exit across semantic bindings without overriding a pending replacement (pending=%s)', pending => {
    const s = fixture();
    const semantic = s.controller.reserveBinding('same-physical-new-conversation', s.worker);
    s.controller.bindRuntime('same-physical-new-conversation', s.worker, { ...s.store.runtime(s.ref)!.identity!, nativeSessionId: 'native2' });
    const next = pending ? s.controller.reserveBinding('pending-replacement', s.worker) : undefined;
    const admission = s.controller.ingest({ type: 'claude_exit', code: 1, sessionContract: s.context(1) }, s.worker);
    expect(admission.kind).toBe(pending ? 'historical' : 'current');
    expect(s.store.runtime(s.ref, semantic.runtimeId)?.phase).toBe('stopped');
    if (next) expect(s.store.runtime(s.ref, next.runtimeId)?.phase).toBe('starting');
  });
  it.each(['recover', 'stopped', 'retiring', 'different_pid', 'different_sid', 'middle_attempt', 'confirmed_binding', 'foreign_binding', 'history_gap', 'historical_switch', 'candidate_switch'] as const)(
    'repairs only a proven uninterrupted unresolved runtime through a bare observation: %s', condition => {
    const s = fixture(); const old = s.store.runtime(s.ref)!;
    const execution = s.controller.admitInput('old-active'); s.store.bindQueuedExecution(s.ref, execution, old.ref);
    s.store.apply(s.ref, { type: 'execution_terminal', execution, runtime: old.ref, status: 'reconciling', evidence: 'observer_loss' });
    if (condition !== 'retiring') s.store.apply(s.ref, { type: 'runtime_lost', runtime: old.ref, confirmed: condition === 'stopped' });
    if (condition === 'candidate_switch') {
      const current = s.store.runtime(s.ref)!;
      s.store.apply(s.ref, { type: 'runtime_bound', runtime: { ...current, identity: { ...current.identity!, nativeSessionId: 'native-other' } } });
      s.store.apply(s.ref, { type: 'runtime_bound', runtime: current });
    }
    let worker = s.controller.bindWorker(2).worker;
    if (condition === 'different_sid') {
      s.controller.reserveBinding('known-transition', worker);
      s.controller.bindRuntime('known-transition', worker, { ...old.identity!, nativeSessionId: 'native-other' });
    }
    const middle = s.controller.reserveBinding('middle-bare', worker);
    s.controller.bindRuntime('middle-bare', worker, { backend: 'tmux', physicalId: condition === 'different_pid' ? '222:start2' : '111:start1', proof: 'process_start' });
    if (condition === 'historical_switch') {
      const current = s.store.runtime(s.ref)!;
      s.store.apply(s.ref, { type: 'runtime_bound', runtime: { ...current, identity: { ...current.identity!, nativeSessionId: 'native-other' } } });
      s.store.apply(s.ref, { type: 'runtime_bound', runtime: current });
    }
    if (condition === 'history_gap') {
      const checkpoint = s.store.snapshot(s.ref);
      checkpoint.tables.events = checkpoint.tables.events.filter(row => row.type !== 'runtime_reserved'
        || JSON.parse(row.value as string).runtime.ref.runtimeId !== middle.runtimeId);
      s.store.restore(checkpoint);
    }
    if (condition === 'middle_attempt') {
      const active = s.controller.admitInput('middle-active'); s.store.bindQueuedExecution(s.ref, active, middle);
    }
    if (condition === 'foreign_binding') worker = s.controller.bindWorker(3).worker;
    const bindingId = ['confirmed_binding', 'foreign_binding'].includes(condition) ? 'middle-bare' : 'new-proof';
    if (!['confirmed_binding', 'foreign_binding'].includes(condition)) s.controller.reserveBinding(bindingId, worker);
    if (condition === 'foreign_binding') {
      expect(() => s.controller.bindRuntime(bindingId, worker, old.identity!)).toThrow('runtime_binding_producer_mismatch');
      expect(s.store.runtime(s.ref)?.ref).toEqual(middle);
      expect(s.store.binding(s.ref, 'middle-bare')?.ref).toEqual(middle);
      return;
    }
    const result = s.controller.bindRuntime(bindingId, worker, old.identity!);
    if (condition === 'recover') expect(result.ref).toEqual(old.ref);
    else expect(result.ref).not.toEqual(old.ref);
    if (condition === 'confirmed_binding') expect(result.ref).toEqual(middle);
    if (condition === 'middle_attempt') {
      // Work still open on the bare observation keeps the older runtime out of
      // reach; the complete identity of that same process completes it rather
      // than leaving the re-attached worker without a runtime.
      expect(result.ref).toEqual(middle);
      expect(s.store.runtime(s.ref)).toMatchObject({ ref: middle, identity: old.identity });
      expect(s.store.binding(s.ref, bindingId)?.ref).toEqual(middle);
    }
    // The bare binding confirmed first and enriched in place with the same
    // process's conversation is not reused for the old runtime, but the
    // attempt still running in that process moves onto it (a daemon restart
    // re-attaching agy mid-turn, 2026-11-20). Every other condition keeps it.
    expect(s.store.execution(s.ref, execution.executionId)).toMatchObject({ phase: 'reconciling',
      runtime: condition === 'confirmed_binding' ? middle : old.ref });
    expect(s.store.binding(s.ref, 'middle-bare')?.ref).toEqual(middle);
    if (condition === 'recover') expect(s.store.read(s.ref)?.runtimeEpoch).toBe(3);
  });
  it.each(['stopped', 'retiring'] as const)('never completes a %s bare runtime that still has open work', phase => {
    const s = fixture(); const old = s.store.runtime(s.ref)!;
    const worker = s.controller.bindWorker(2).worker;
    const bare = s.controller.reserveBinding('bare', worker);
    s.controller.bindRuntime('bare', worker, { backend: 'tmux', physicalId: '111:start1', proof: 'process_start' });
    const open = s.controller.admitInput('bare-active'); s.store.bindQueuedExecution(s.ref, open, bare);
    if (phase === 'stopped') s.store.apply(s.ref, { type: 'runtime_lost', runtime: bare, confirmed: true });
    else {
      const current = s.store.runtime(s.ref, bare.runtimeId)!;
      s.store.apply(s.ref, { type: 'runtime_bound', runtime: { ...current, phase: 'retiring' }, operationId: 'not-active' });
    }
    expect(s.store.runtime(s.ref, bare.runtimeId)?.phase).toBe(phase);
    s.controller.reserveBinding('complete', worker);
    expect(() => s.controller.bindRuntime('complete', worker, old.identity!)).toThrow('runtime_recovery_has_active_execution');
    expect(s.store.runtime(s.ref, bare.runtimeId)?.identity?.nativeSessionId).toBeUndefined();
  });
  it('takes a busy re-attached Claude\'s conversation from its own record, never over one the binding already learned', () => {
    const scope = new WorkerSessionEventScope({ appId: 'a', sessionId: 's' }, { workerId: 'w', generation: 1 });
    const reads: Array<[number, string]> = [];
    const env: any = { backend: { cliPid: 111 }, codexRpcEngine: undefined, effectiveBackendType: 'tmux',
      lastInitConfig: { cliId: 'claude-code' }, cliAdapter: { claudeDataDir: '/claude' }, bridgeDataDir: '/bridge-claude',
      readProcessStartIdentity: () => 'start1',
      readClaudeLiveSessionId: (pid: number, dir: string) => { reads.push([pid, dir]); return 'native-live'; } };
    env.workerSessionEventScope = scope;
    const identity = loadWorkerFunction<(binding: any) => any>('runtimeIdentityForContract', env);
    // A fresh binding of the re-attached CLI: the process's own record names it,
    // read from the directory the bridge reads.
    const fresh = scope.beginRuntime();
    expect(identity(fresh)).toEqual({ backend: 'tmux', physicalId: '111:start1', proof: 'process_start', nativeSessionId: 'native-live' });
    expect(reads).toEqual([[111, '/bridge-claude']]);
    // A conversation the binding already learned at a write is never replaced.
    const learned = scope.beginRuntime(); learned.identity = { backend: 'tmux', physicalId: '111:start1', proof: 'process_start', nativeSessionId: 'native-written' };
    expect(identity(learned).nativeSessionId).toBe('native-written');
    expect(reads).toHaveLength(1);
    // No answer from the record: the identity stays as it was before.
    env.readClaudeLiveSessionId = () => undefined;
    expect(identity(scope.beginRuntime())).toEqual({ backend: 'tmux', physicalId: '111:start1', proof: 'process_start' });
    // Other CLIs never consult a Claude record.
    env.cliAdapter = {}; env.lastInitConfig = { cliId: 'codex' };
    env.readClaudeLiveSessionId = () => { throw new Error('read for a non-Claude CLI'); };
    expect(identity(scope.beginRuntime())).toEqual({ backend: 'tmux', physicalId: '111:start1', proof: 'process_start' });
  });
  it.each([true, false])('cross-checks the Doubao native trajectory before saving attach identity (matching=%s)', matching => {
    const nativeSessionId = '38459999999999999';
    const s = fixture(nativeSessionId);
    const turnId = 'running'; const stamp = Date.now(); const prompt = 'Read the docs';
    const execution = s.controller.admitInput(turnId);
    expect(s.controller.ingest({ type: 'turn_execution_started', turnId,
      sessionContract: s.context(1, { runtime: s.runtime, execution }) }, s.worker)).toMatchObject({ kind: 'current' });
    const replacement = s.controller.bindWorker(2).worker;
    const scope = new WorkerSessionEventScope(s.ref, replacement);
    scope.noteAdmission({ ref: execution, runtime: s.runtime, phase: 'running' });
    const binding = scope.beginRuntime();
    const sessionsRoot = join(s.data, 'native', 'workspace', '.sessions');
    const nativeSystem = join(sessionsRoot, nativeSessionId, 'agents', 'main', 'system');
    mkdirSync(nativeSystem, { recursive: true });
    const nativeTrajectory = join(nativeSystem, 'trajectory.jsonl');
    writeFileSync(nativeTrajectory, '');
    // Both cases have a valid user proof for the attached log. Only the
    // independent Session-ID-to-trajectory lookup differs, so earlier owner
    // or journal checks cannot make the negative case pass vacuously.
    const attachedSystem = matching ? nativeSystem : join(s.data, 'other-native-session', 'system');
    mkdirSync(attachedSystem, { recursive: true });
    const rolloutPath = join(attachedSystem, 'trajectory.jsonl');
    const assignment = join(attachedSystem, 'assignment.md');
    writeFileSync(assignment, `## [${new Date(stamp).toISOString()}] 需求\n${prompt}\n`);
    writeFileSync(rolloutPath, JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'read', function: { name: 'Read', arguments: '{}' } }] }) + '\n');
    const proof = { uuid: `${assignment}:0`, hash: createHash('sha256').update(prompt).digest('hex'), timestampMs: stamp, trajectoryOffset: 0 };
    const journal = join(s.data, 'bridge-journal.json');
    writeBridgeTurnJournal(journal, [{ turnId, markTimeMs: stamp, jsonlPath: rolloutPath, offsetAtMark: 0, nativeUserProof: proof }]);
    const env: any = {
      workerSessionEventScope: scope, backend: { cliPid: 111 }, effectiveBackendType: 'tmux',
      lastInitConfig: { cliId: 'doubao', cliSessionId: nativeSessionId }, lastSpawnEffectiveCliSessionId: nativeSessionId,
      sessionId: s.ref.sessionId, currentBotmuxTurnId: turnId, currentBotmuxDispatchAttempt: undefined,
      nativeSessionForkPending: () => false, structuredBridgeIs: (id: string) => id === 'doubao',
      codexSubagentLimitTracker: { clear() {} }, existsSync, statSync, baselineJsonlCursor,
      doubaoRestoredExecution: { turnId }, markerQueuedTurnStillLive: () => true,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      structuredBridgeJournalPath: () => journal, readBridgeTurnJournal, doubaoLiveUser,
      codexBridgeQueue: new CodexBridgeQueue(() => stamp), readProcessStartIdentity: () => 'start1',
      doubaoTrajectoryPathForSession: (id: string) => {
        const system = doubaoSystemDirForSession(id, [sessionsRoot]);
        return system ? join(system, 'trajectory.jsonl') : undefined;
      },
      log: vi.fn(), fsWatch: () => ({ close() {} }), codexBridgeStartTimer() {}, checkpointStructuredBridgeRecovery() {},
    };
    const attach = loadWorkerFunction<(path: string, mode: string) => void>('codexBridgeAttach', env);
    attach(rolloutPath, 'baseline-existing');
    expect(env.codexBridgeQueue.peek()).toMatchObject([{ turnId, started: true }]);
    expect(env.doubaoRestoredExecution).toBeUndefined();
    if (matching) expect(env.doubaoRestoredRuntimeIdentity).toEqual({ pid: 111, procStart: 'start1', nativeSessionId });
    else expect(env.doubaoRestoredRuntimeIdentity).toBeUndefined();
    // The export reader must regain an observed id only after this exact
    // native proof, not from the configured resume target alone.
    expect(env.inputDeliveryObservedCliSessionId).toBe(matching ? nativeSessionId : undefined);
    const identity = loadWorkerFunction<(binding: any) => any>('runtimeIdentityForContract', env);
    s.controller.reserveBinding(binding.bindingId, replacement);
    const runtime = s.controller.bindRuntime(binding.bindingId, replacement, identity(binding));
    scope.assign(binding.bindingId, runtime.ref); scope.enterTurn(turnId);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', env);
    const progress = metadata({ type: 'thinking_update', turnId, entries: [{ kind: 'tool_result', id: 'read', result: 'done' }] });
    const final = metadata({ type: 'final_output', turnId, content: 'Recovered answer' });
    if (matching) {
      expect(runtime.ref).toEqual(s.runtime);
      expect(s.controller.ingest(progress, replacement)).toMatchObject({ kind: 'current' });
      expect(s.controller.ingest(final, replacement)).toMatchObject({ kind: 'current' });
    } else {
      expect(runtime.ref).not.toEqual(s.runtime);
      expect(s.controller.ingest(progress, replacement)).toMatchObject({ kind: 'reject', reason: 'execution_scope_unproven' });
      expect(s.controller.ingest(final, replacement)).toMatchObject({ kind: 'reject', reason: 'execution_scope_unproven' });
    }
  });
  it('does not resurrect a Doubao pendingNotice as a live business owner', () => {
    const nativeSessionId = '38459999999999999';
    const s = fixture(nativeSessionId);
    const turnId = 'running'; const stamp = Date.now(); const prompt = 'Read the docs';
    const sessionsRoot = join(s.data, 'native', 'workspace', '.sessions');
    const nativeSystem = join(sessionsRoot, nativeSessionId, 'agents', 'main', 'system');
    mkdirSync(nativeSystem, { recursive: true });
    const rolloutPath = join(nativeSystem, 'trajectory.jsonl');
    const assignment = join(nativeSystem, 'assignment.md');
    writeFileSync(assignment, `## [${new Date(stamp).toISOString()}] 需求\n${prompt}\n`);
    writeFileSync(rolloutPath, JSON.stringify({ role: 'assistant', tool_calls: [{ id: 'read', function: { name: 'Read', arguments: '{}' } }] }) + '\n');
    const proof = { uuid: `${assignment}:0`, hash: createHash('sha256').update(prompt).digest('hex'), timestampMs: stamp, trajectoryOffset: 0 };
    const journal = join(s.data, 'bridge-journal.json');
    writeBridgeTurnJournal(journal, [{
      turnId, markTimeMs: stamp, jsonlPath: rolloutPath, offsetAtMark: 0, nativeUserProof: proof,
      pendingNotice: { noticeId: 'a'.repeat(32), message: 'warning', createdAtMs: stamp },
    }]);
    const env: any = {
      backend: { cliPid: 111 }, effectiveBackendType: 'tmux',
      lastInitConfig: { cliId: 'doubao', cliSessionId: nativeSessionId }, lastSpawnEffectiveCliSessionId: nativeSessionId,
      sessionId: s.ref.sessionId, currentBotmuxTurnId: turnId, currentBotmuxDispatchAttempt: undefined,
      nativeSessionForkPending: () => false, structuredBridgeIs: (id: string) => id === 'doubao',
      codexSubagentLimitTracker: { clear() {} }, existsSync, statSync, baselineJsonlCursor,
      doubaoRestoredExecution: { turnId }, markerQueuedTurnStillLive: () => true,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      structuredBridgeJournalPath: () => journal, readBridgeTurnJournal, doubaoLiveUser,
      codexBridgeQueue: new CodexBridgeQueue(() => stamp), readProcessStartIdentity: () => 'start1',
      doubaoTrajectoryPathForSession: () => join(nativeSystem, 'trajectory.jsonl'),
      log: vi.fn(), fsWatch: () => ({ close() {} }), codexBridgeStartTimer() {}, checkpointStructuredBridgeRecovery() {},
    };
    const attach = loadWorkerFunction<(path: string, mode: string) => void>('codexBridgeAttach', env);
    attach(rolloutPath, 'baseline-existing');
    expect(env.codexBridgeQueue.peek()).toEqual([]);
    expect(env.doubaoRestoredExecution).toBeUndefined();
  });

  it.each(['exact', 'missing', 'different-pid', 'different-start', 'different-native'])('keeps a proven Doubao live reattach on its original execution (%s)', condition => {
    const s = fixture();
    const execution = s.controller.admitInput('running');
    s.controller.ingest({ type: 'turn_execution_started', turnId: 'running',
      sessionContract: s.context(1, { runtime: s.runtime, execution }) }, s.worker);
    const replacement = s.controller.bindWorker(2).worker;
    const scope = new WorkerSessionEventScope(s.ref, replacement);
    scope.noteAdmission({ ref: execution, runtime: s.runtime, phase: 'running' });
    const binding = scope.beginRuntime();
    const env: any = { backend: { cliPid: 111 }, effectiveBackendType: 'tmux',
      workerSessionEventScope: scope, lastInitConfig: { cliId: 'doubao', cliSessionId: 'native1' },
      readProcessStartIdentity: () => 'start1',
      doubaoRestoredRuntimeIdentity: condition === 'missing' ? undefined : {
        pid: condition === 'different-pid' ? 222 : 111,
        procStart: condition === 'different-start' ? 'start2' : 'start1',
        nativeSessionId: condition === 'different-native' ? 'foreign-native' : 'native1',
      },
    };
    const identity = loadWorkerFunction<(binding: any) => any>('runtimeIdentityForContract', env);
    s.controller.reserveBinding(binding.bindingId, replacement);
    const runtime = s.controller.bindRuntime(binding.bindingId, replacement, identity(binding));
    scope.assign(binding.bindingId, runtime.ref); scope.enterTurn('running');
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', env);
    const progress = metadata({ type: 'thinking_update', turnId: 'running', entries: [{ kind: 'tool_call', id: 'read', name: 'Read', args: '{}' }] });
    const final = metadata({ type: 'final_output', turnId: 'running', content: 'Recovered answer' });
    if (condition === 'exact') {
      expect(runtime.ref).toEqual(s.runtime);
      expect(s.controller.ingest(progress, replacement)).toMatchObject({ kind: 'current' });
      expect(s.controller.ingest(final, replacement)).toMatchObject({ kind: 'current' });
    } else {
      expect(identity(binding).nativeSessionId).toBeUndefined();
      expect(runtime.ref).not.toEqual(s.runtime);
      expect(s.controller.ingest(progress, replacement)).toMatchObject({ kind: 'reject' });
      expect(s.controller.ingest(final, replacement)).toMatchObject({ kind: 'reject' });
    }
  });
  it('uses fresh unambiguous PID-owned native identity on a busy reattach before granting the binding', () => {
    const s = fixture(); const old = s.store.runtime(s.ref)!;
    const replacementWorker = s.controller.bindWorker(2).worker;
    const scope = new WorkerSessionEventScope(s.ref, replacementWorker); const binding = scope.beginRuntime();
    const env: any = { backend: { cliPid: 111 }, codexRpcEngine: undefined, effectiveBackendType: 'tmux',
      lastInitConfig: { cliId: 'traex', cliSessionId: 'untrusted-config-id' },
      readProcessStartIdentity: () => 'start1', findTraexRolloutSetByPid: () => new Set(['native1']),
      findTraexRolloutByPid: () => ({ path: '/owned', cliSessionId: 'native1' }) };
    const identity = loadWorkerFunction<(binding: any) => any>('runtimeIdentityForContract', env);
    s.controller.reserveBinding(binding.bindingId, replacementWorker);
    const restored = s.controller.bindRuntime(binding.bindingId, replacementWorker, identity(binding));
    expect(restored.ref).toEqual(old.ref); expect(restored.identity?.nativeSessionId).toBe('native1');
    env.findTraexRolloutSetByPid = () => new Set(['native1', 'native2']);
    expect(identity(scope.beginRuntime()).nativeSessionId).toBeUndefined();
    env.findTraexRolloutSetByPid = () => new Set(['native2']);
    env.findTraexRolloutByPid = () => ({ path: '/new-owned', cliSessionId: 'native2' });
    const rotated = scope.beginRuntime(); s.controller.reserveBinding(rotated.bindingId, replacementWorker);
    expect(s.controller.bindRuntime(rotated.bindingId, replacementWorker, identity(rotated)).ref).not.toEqual(old.ref);
    env.findTraexRolloutByPid = () => { env.backend = { cliPid: 222 }; return { path: '/new-owned', cliSessionId: 'native2' }; };
    expect(identity(scope.beginRuntime()).proof).toBe('opaque');
    env.backend = { cliPid: 111 }; env.workerSessionEventScope = scope;
    env.findTraexRolloutByPid = () => { scope.beginRuntime(); return { path: '/new-owned', cliSessionId: 'native2' }; };
    expect(identity(scope.beginRuntime()).proof).toBe('opaque');
    env.findTraexRolloutByPid = () => ({ path: '/new-owned', cliSessionId: 'native2' });
    env.readProcessStartIdentity = vi.fn().mockReturnValueOnce('start1').mockReturnValueOnce('start2');
    expect(identity(scope.beginRuntime()).proof).toBe('opaque');
  });
  it.each([
    { inputState: 'queued', continuation: false }, { inputState: 'submitted', continuation: false },
    { inputState: 'queued', continuation: true }, { inputState: 'submitted', continuation: true },
  ])('delivers the live backend exit after a launcher rebind ($inputState, continuation=$continuation)', async ({ inputState, continuation }) => {
    const s = fixture();
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const launcher = scope.beginRuntime(undefined, 'same-backend-lifetime');
    s.controller.reserveBinding(launcher.bindingId, s.worker);
    s.controller.bindRuntime(launcher.bindingId, s.worker, s.store.runtime(s.ref)!.identity!);
    scope.assign(launcher.bindingId, s.runtime);
    const execution = s.controller.admitInput('opening-input');
    scope.rememberExecution(execution, launcher);
    if (inputState === 'submitted') {
      s.store.bindQueuedExecution(s.ref, execution, s.runtime);
      s.store.apply(s.ref, { type: 'execution_phase', execution, runtime: s.runtime, phase: 'running' });
      scope.run(launcher, () => scope.recordSubmission(execution.turnId));
    }
    const worker = { send: vi.fn() }; s.ds.worker = worker as any;
    const legacy = vi.fn();
    const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', {
      sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'rebound-exit', handleLegacyWorkerMessage: legacy,
    });
    const env: any = { backend: { write: vi.fn() }, workerSessionEventScope: scope,
      intentionalRestartBackend: null, fenceContractBackendWrites: vi.fn() };
    env.bindSessionRuntimeCallback = loadWorkerFunction('bindSessionRuntimeCallback', env);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', env);
    const bindExit = loadWorkerFunction<(callback: () => Promise<void>) => () => Promise<void>>('bindSessionBackendExit', env);
    let wire: any;
    const onExit = scope.run(launcher, () => bindExit(async () => {
      wire = metadata({ type: 'claude_exit', code: 1, signal: null, turnId: execution.turnId });
      await host(wire);
    }));
    // The backend object and its exit listener survive resolving the launcher's
    // PID to the real CLI. Only the attested runtime changes.
    const live = scope.beginRuntime(undefined, launcher.physicalId);
    const runtime = s.controller.reserveBinding(live.bindingId, s.worker);
    scope.assign(live.bindingId, runtime);
    s.controller.bindRuntime(live.bindingId, s.worker, {
      backend: 'tmux', physicalId: '222:real-cli', proof: 'process_start',
    }, undefined, continuation ? launcher.bindingId : undefined);
    await onExit();
    expect(wire.sessionContract.scope.runtime).toEqual(runtime);
    expect(wire.sessionContract.scope.execution).toBeUndefined();
    expect(s.store.runtime(s.ref, runtime.runtimeId)?.phase).toBe('stopped');
    expect(legacy).toHaveBeenCalledOnce();
    expect(legacy).toHaveBeenCalledWith(expect.objectContaining({ type: 'claude_exit', code: 1 }));
    if (inputState === 'queued') {
      // Reporting the physical failure must not pretend the input ran or replay it.
      expect(s.store.execution(s.ref, execution.executionId)).toMatchObject({ phase: 'queued' });
      expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
    } else {
      expect(s.store.execution(s.ref, execution.executionId)?.phase).toBe(continuation ? 'reconciling' : 'running');
    }
    expect(s.store.runtime(s.ref, s.runtime.runtimeId)?.phase).toBe(continuation ? 'stopped' : 'retiring');
  });

  it.each(['exit-before-refusal', 'exit-after-refusal'] as const)(
    'preserves a physical exit while an unassigned same-process rebind is refused (%s)', async order => {
    vi.useFakeTimers();
    const s = fixture();
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const launcher = scope.beginRuntime('restart-attempt', 'same-cli');
    s.controller.reserveBinding(launcher.bindingId, s.worker);
    s.controller.bindRuntime(launcher.bindingId, s.worker, s.store.runtime(s.ref)!.identity!);
    scope.assign(launcher.bindingId, s.runtime);
    const execution = s.controller.admitInput('running-before-rebind');
    s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.store.apply(s.ref, { type: 'execution_phase', execution, runtime: s.runtime, phase: 'running' });
    scope.rememberExecution(execution, launcher);
    scope.run(launcher, () => scope.recordSubmission(execution.turnId));
    const pending = scope.beginRuntime('restart-attempt', launcher.physicalId);
    s.controller.reserveBinding(pending.bindingId, s.worker);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const exit = scope.run(launcher, () => metadata({ type: 'claude_exit', code: 1, turnId: execution.turnId }));
    // Restart readiness must still await this new binding's identity; it is
    // not a physical death report and must not borrow the predecessor.
    const receipt = scope.run(launcher, () => metadata({ type: 'restart_result', attemptId: 'restart-attempt', status: 'succeeded' }));
    expect(receipt.sessionContract.bindingId).toBe(pending.bindingId);
    expect(receipt.sessionContract.scope.runtime).toBeUndefined();
    const worker = { send: vi.fn() }; s.ds.worker = worker as any;
    const legacy = vi.fn();
    const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', {
      sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'refused-rebind-exit', handleLegacyWorkerMessage: legacy,
    });
    const refuse = () => {
      s.controller.abandonBinding(pending.bindingId, s.worker, 'refused-rebind', 'runtime_binding_refused');
      scope.refuseBinding(pending.bindingId);
    };
    if (order === 'exit-before-refusal') {
      let release!: () => void;
      vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
      const handling = host(exit);
      setTimeout(() => { refuse(); release?.(); }, 10);
      await vi.advanceTimersByTimeAsync(11);
      await handling;
    } else {
      // The exit was already emitted while the worker still awaited the
      // refusal; host abandonment completes before that IPC message arrives.
      refuse();
      await host(exit);
    }
    expect(exit.sessionContract.scope.execution).toBeUndefined();
    expect(s.store.deferredEvents(s.ref, pending.bindingId)).toHaveLength(0);
    expect(s.store.runtime(s.ref, s.runtime.runtimeId)?.phase).toBe('stopped');
    expect(s.store.execution(s.ref, execution.executionId)?.phase).toBe('reconciling');
    expect(legacy).toHaveBeenCalledOnce();
    expect(legacy).toHaveBeenCalledWith(expect.objectContaining({ type: 'claude_exit', code: 1 }));
  });

  function retainedExitFixture(pendingCount: number) {
    const s = fixture();
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const launcher = scope.beginRuntime(undefined, 'same-cli');
    s.controller.reserveBinding(launcher.bindingId, s.worker);
    s.controller.bindRuntime(launcher.bindingId, s.worker, s.store.runtime(s.ref)!.identity!);
    scope.assign(launcher.bindingId, s.runtime);
    const execution = s.controller.admitInput('running-before-resolution');
    s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.store.apply(s.ref, { type: 'execution_phase', execution, runtime: s.runtime, phase: 'running' });
    const pending = Array.from({ length: pendingCount }, () => {
      const binding = scope.beginRuntime(undefined, launcher.physicalId);
      s.controller.reserveBinding(binding.bindingId, s.worker);
      return binding;
    });
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const exit = scope.run(launcher, () => metadata({ type: 'claude_exit', code: 1, turnId: execution.turnId }));
    const worker = { send: vi.fn((message: any) => {
      if (message.type === 'runtime_contract_assigned') scope.assign(message.bindingId, message.runtime);
      if (message.type === 'runtime_binding_refused') scope.refuseBinding(message.bindingId);
    }) };
    s.ds.worker = worker as any;
    const legacy = vi.fn();
    const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', {
      sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'retained-physical-exit', handleLegacyWorkerMessage: legacy,
    });
    return { s, scope, launcher, pending, metadata, exit, worker, legacy, host, execution,
      bindingMessage: (binding: RuntimeEventBinding, backend: string, physicalId: string, continuation = false) => scope.run(binding, () => metadata({
        type: 'runtime_binding', bindingId: binding.bindingId,
        identity: { backend, physicalId, proof: 'process_start' },
        ...(continuation ? { continuesBindingId: launcher.bindingId } : {}),
      })) };
  }

  it.each([1, 2])('replays a fully historical exit only after the last of %s pending binding(s) is refused', async pendingCount => {
    const { s, pending, bindingMessage, exit, legacy, host, execution } = retainedExitFixture(pendingCount);
    await host(exit);
    if (pendingCount > 1) await host(exit); // Retrying the same IPC keeps one pending notification.
    expect(legacy).not.toHaveBeenCalled();
    expect(s.store.deferredPhysicalExits(s.ref)).toHaveLength(1);
    const reopened = new SessionContractStore(s.data, s.appId);
    expect(reopened.deferredPhysicalExits(s.ref)).toHaveLength(1);
    reopened.close();
    vi.spyOn(s.controller, 'bindRuntime').mockImplementation(() => { throw new Error('injected binding refusal'); });
    for (const [index, binding] of pending.entries()) {
      const refusal = bindingMessage(binding, 'tmux', '222:real-cli');
      await host(refusal);
      if (index < pending.length - 1) {
        expect(legacy).not.toHaveBeenCalled();
        expect(s.store.deferredPhysicalExits(s.ref)).toHaveLength(1);
      }
    }
    expect(legacy).toHaveBeenCalledOnce();
    expect(legacy).toHaveBeenCalledWith(expect.objectContaining({ type: 'claude_exit', code: 1 }));
    expect(s.store.deferredPhysicalExits(s.ref)).toEqual([]);
    expect(s.store.runtime(s.ref, s.runtime.runtimeId)?.phase).toBe('stopped');
    expect(s.store.execution(s.ref, execution.executionId)?.phase).toBe('reconciling');
    await Promise.all([host(exit), host(exit)]);
    expect(legacy).toHaveBeenCalledOnce();
    expect(s.store.deferredPhysicalExits(s.ref)).toEqual([]);
  });

  it.each(['continuation', 'replacement'] as const)('settles a retained exit on a successful %s without widening physical authority', async kind => {
    const { s, pending, bindingMessage, exit, legacy, host, execution } = retainedExitFixture(1);
    await host(exit);
    expect(legacy).not.toHaveBeenCalled();
    expect(s.store.deferredPhysicalExits(s.ref)).toHaveLength(1);
    const identity = kind === 'continuation'
      ? { backend: 'tmux', physicalId: '222:real-cli', proof: 'process_start' }
      : { backend: 'pty', physicalId: 'different-process', proof: 'process_start' };
    const binding = pending[0]!;
    const message = bindingMessage(binding, identity.backend, identity.physicalId, kind === 'continuation');
    await host(message);
    expect(s.store.deferredPhysicalExits(s.ref)).toEqual([]);
    expect(s.store.runtime(s.ref, s.runtime.runtimeId)?.phase).toBe('stopped');
    expect(s.store.execution(s.ref, execution.executionId)?.phase).toBe('reconciling');
    const live = s.controller.currentRuntime();
    if (kind === 'continuation') {
      expect(legacy).toHaveBeenCalledOnce();
      expect(s.store.runtime(s.ref, live?.runtimeId)?.phase).toBe('stopped');
    } else {
      expect(legacy).not.toHaveBeenCalled();
      expect(s.store.runtime(s.ref, live?.runtimeId)?.phase).toBe('starting');
    }
    await host(exit);
    expect(legacy).toHaveBeenCalledTimes(kind === 'continuation' ? 1 : 0);
  });

  it('releases a failed legacy exit claim so the same event can retry', async () => {
    const { s, pending, bindingMessage, exit, legacy, host } = retainedExitFixture(1);
    await host(exit);
    legacy.mockImplementationOnce(() => { throw new Error('injected legacy failure'); });
    vi.spyOn(s.controller, 'bindRuntime').mockImplementation(() => { throw new Error('injected binding refusal'); });
    await host(bindingMessage(pending[0]!, 'tmux', '222:real-cli'));
    expect(legacy).toHaveBeenCalledOnce();
    expect(s.store.deferredPhysicalExits(s.ref)).toHaveLength(1);
    await host(exit);
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(s.store.deferredPhysicalExits(s.ref)).toEqual([]);
    await host(exit);
    expect(legacy).toHaveBeenCalledTimes(2);
  });

  it('keeps the replay payload when a duplicate meets an in-flight delivery that later fails', async () => {
    const { s, scope, pending, metadata, bindingMessage, exit, legacy, host } = retainedExitFixture(1);
    await host(exit);
    vi.spyOn(s.controller, 'bindRuntime').mockImplementation(() => { throw new Error('injected binding refusal'); });
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let failLegacy!: (error: Error) => void;
    legacy.mockImplementationOnce(() => {
      markStarted();
      return new Promise<void>((_resolve, reject) => { failLegacy = reject; });
    });
    const firstRefusal = host(bindingMessage(pending[0]!, 'tmux', '222:first'));
    await started;
    // The duplicate must not consume the original in-flight delivery's replay
    // payload: its owner may still fail and need the next resolution to retry.
    await host(exit);
    expect(s.store.deferredPhysicalExits(s.ref)).toHaveLength(1);
    failLegacy(new Error('injected legacy failure'));
    await firstRefusal;
    expect(legacy).toHaveBeenCalledOnce();
    expect(s.store.deferredPhysicalExits(s.ref)).toHaveLength(1);
    const reopened = new SessionContractStore(s.data, s.appId);
    expect(reopened.deferredPhysicalExits(s.ref)).toHaveLength(1);
    reopened.close();
    const aborted = scope.beginRuntime(undefined, 'after-failed-delivery');
    s.controller.reserveBinding(aborted.bindingId, s.worker);
    await host(scope.run(aborted, () => metadata({ type: 'runtime_binding_aborted', bindingId: aborted.bindingId })));
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(s.store.deferredPhysicalExits(s.ref)).toEqual([]);
    await host(exit);
    expect(legacy).toHaveBeenCalledTimes(2);
  });

  it('persists physical exit notification claims across owners and SQLite reopen', () => {
    const s = fixture();
    expect(s.store.claimPhysicalExitNotification(s.ref, 'exit:settled', 'boot-a')).toBe('claimed');
    expect(s.store.claimPhysicalExitNotification(s.ref, 'exit:settled', 'boot-a')).toBe('already_notifying');
    s.store.settlePhysicalExitNotification(s.ref, 'exit:settled', 'boot-a');
    expect(s.store.claimPhysicalExitNotification(s.ref, 'exit:unfinished', 'boot-a')).toBe('claimed');
    s.store.close();
    const reopened = new SessionContractStore(s.data, s.appId);
    // A settled notification survives both a different owner and DB reopen.
    expect(reopened.claimPhysicalExitNotification(s.ref, 'exit:settled', 'boot-b')).toBe('settled');
    // An unfinished claim can be reclaimed after a daemon restart; duplicates
    // from that same new owner remain fenced until the claim is released.
    expect(reopened.claimPhysicalExitNotification(s.ref, 'exit:unfinished', 'boot-b')).toBe('claimed');
    expect(reopened.claimPhysicalExitNotification(s.ref, 'exit:unfinished', 'boot-b')).toBe('already_notifying');
    reopened.releasePhysicalExitNotification(s.ref, 'exit:unfinished', 'boot-b');
    expect(reopened.claimPhysicalExitNotification(s.ref, 'exit:unfinished', 'boot-a')).toBe('claimed');
    reopened.settlePhysicalExitNotification(s.ref, 'exit:unfinished', 'boot-a');
    expect(reopened.claimPhysicalExitNotification(s.ref, 'exit:unfinished', 'boot-b')).toBe('settled');
    reopened.close();
  });

  it.each(['none', 'unrelated', 'foreign_worker', 'foreign_generation'] as const)(
    'settles a multi-hop physical exit without changing terminal, queued or replacement work (replacement=%s)', replacement => {
    const s = fixture();
    const running = (turnId: string, runtime: typeof s.runtime) => {
      const execution = s.controller.admitInput(turnId);
      s.store.bindQueuedExecution(s.ref, execution, runtime);
      s.store.apply(s.ref, { type: 'execution_phase', execution, runtime, phase: 'running' });
      return execution;
    };
    const opening = running('opening', s.runtime);
    const middle = s.controller.reserveBinding('middle', s.worker);
    s.controller.bindRuntime('middle', s.worker, { backend: 'tmux', physicalId: '222:middle', proof: 'process_start' }, undefined, 'binding-old');
    const completed = running('completed', middle);
    s.store.apply(s.ref, { type: 'execution_terminal', execution: completed, runtime: middle, status: 'succeeded', evidence: 'native_terminal' });
    const terminal = s.store.execution(s.ref, completed.executionId);
    const live = s.controller.reserveBinding('live', s.worker);
    s.controller.bindRuntime('live', s.worker, { backend: 'tmux', physicalId: '333:live', proof: 'process_start' }, undefined, 'middle');
    const latest = running('latest', live);
    const queued = s.controller.admitInput('not-submitted');
    const next = replacement !== 'none' ? s.controller.reserveBinding('replacement', s.worker) : undefined;
    if (next) s.controller.bindRuntime('replacement', s.worker, { backend: 'tmux', physicalId: '444:replacement', proof: 'process_start' });
    const nextExecution = next ? running('replacement-work', next) : undefined;
    const nextBefore = next && s.store.runtime(s.ref, next.runtimeId);
    if (next && replacement.startsWith('foreign_')) {
      // A persisted edge from another producer must not join this physical
      // exit, even if it names a runtime in the retiring lineage.
      const foreign = replacement === 'foreign_worker' ? { ...s.worker, workerId: 'other-worker' }
        : { ...s.worker, generation: s.worker.generation + 1 };
      s.store.continueRuntime(s.ref, next, live, foreign);
    }
    const admission = s.controller.ingest({ type: 'claude_exit', code: 1, sessionContract: s.context(1, { runtime: live }) }, s.worker);
    expect(admission.kind).toBe(next ? 'historical' : 'current');
    for (const runtime of [s.runtime, middle, live]) expect(s.store.runtime(s.ref, runtime.runtimeId)?.phase).toBe('stopped');
    for (const execution of [opening, latest]) expect(s.store.execution(s.ref, execution.executionId)?.phase).toBe('reconciling');
    expect(s.store.execution(s.ref, completed.executionId)).toEqual(terminal);
    expect(s.store.execution(s.ref, queued.executionId)).toMatchObject({ phase: 'queued' });
    expect(s.store.execution(s.ref, queued.executionId)?.runtime).toBeUndefined();
    if (next) {
      expect(s.store.runtime(s.ref, next.runtimeId)).toEqual(nextBefore);
      expect(s.store.execution(s.ref, nextExecution!.executionId)?.phase).toBe('running');
    }
  });

  it('keeps delayed predecessor exits out of legacy consumers while preserving scoped runtime evidence', () => {
    const s = fixture(); const original = { write: vi.fn() }; const replacement = { write: vi.fn() };
    const callback = vi.fn(); const wire: any[] = [];
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, s.runtime);
    const env: any = { backend: original, workerSessionEventScope: undefined, intentionalRestartBackend: original,
      fenceContractBackendWrites: vi.fn(), send: (message: any) => wire.push(message) };
    env.bindSessionRuntimeCallback = loadWorkerFunction('bindSessionRuntimeCallback', env);
    const bindExit = loadWorkerFunction<(callback: (...args: any[]) => void) => (...args: any[]) => void>('bindSessionBackendExit', env);
    const legacyExit = bindExit(callback); env.backend = replacement; legacyExit(0, null);
    expect(wire).toHaveLength(0); expect(callback).not.toHaveBeenCalled();
    expect(env.intentionalRestartBackend).toBeNull();
    env.backend = original; env.workerSessionEventScope = scope;
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', env);
    env.send = (message: any) => wire.push(metadata(message));
    const scopedExit = scope.run(binding, () => bindExit(callback));
    const nextBinding = scope.beginRuntime();
    const next = s.controller.reserveBinding(nextBinding.bindingId, s.worker); scope.assign(nextBinding.bindingId, next);
    s.controller.bindRuntime(nextBinding.bindingId, s.worker, { backend: 'tmux', physicalId: '222:start2', proof: 'process_start' });
    env.backend = replacement; scopedExit(0, null);
    expect(wire).toHaveLength(1); expect(wire[0].sessionContract.scope.runtime).toEqual(s.runtime);
    expect(s.controller.ingest(wire[0], s.worker).kind).toBe('historical');
    expect(s.store.runtime(s.ref, next.runtimeId)?.phase).toBe('starting');
    expect(callback).not.toHaveBeenCalled();
  });
  it('rejects an invalid old event before it can bind a queued attempt', () => {
    const s = fixture(); const execution = s.controller.admitInput('turnA');
    const next = s.controller.reserveBinding('binding-next', s.worker);
    s.controller.bindRuntime('binding-next', s.worker, { backend: 'tmux', physicalId: '222:start2', proof: 'process_start' });
    expect(s.controller.ingest({ type: 'turn_execution_started', turnId: 'turnA', sessionContract: s.context(1, { runtime: s.runtime, execution }) }, s.worker).kind).toBe('reject');
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
    expect(s.controller.ingest({ type: 'turn_execution_started', turnId: 'turnA', sessionContract: s.context(2, { runtime: next, execution }) }, s.worker).kind).toBe('current');
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toEqual(next);
  });
  it('does not let an older screen observation revoke newer prompt readiness', () => {
    const s = fixture(); s.controller.ingest({ type: 'ready', sessionContract: s.context(1, {}) }, s.worker);
    s.controller.ingest({ type: 'prompt_ready', sessionContract: s.context(3) }, s.worker);
    expect(s.ds.cliReady).toBe(true);
    expect(s.controller.ingest({ type: 'screen_update', status: 'working', sessionContract: s.context(2) }, s.worker).kind).toBe('reject');
    expect(s.ds.cliReady).toBe(true);
  });
  it('requires the admitted full attempt even for a worker-scoped queued ACK', () => {
    const s = fixture(); const execution = s.controller.admitInput('turnA', 1);
    const ack = { type: 'turn_input_committed', turnId: 'turnA', dispatchAttempt: 1, sessionContract: s.context(1, { execution: { ...execution, executionId: 'never-admitted' } }) };
    expect(s.controller.ingest(ack, s.worker).kind).toBe('reject');
    expect(s.controller.ingest({ ...ack, sessionContract: s.context(2, { execution }) }, s.worker).kind).toBe('worker');
  });
  it('restores managed turn authority before a queued attempt has execution evidence', async () => {
    const s = fixture(); const execution = s.controller.admitInput('restored-turn', 1);
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, s.runtime);
    scope.noteAdmission({ ref: execution, phase: 'queued' });
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const worker: any = { send: vi.fn() }; s.ds.worker = worker;
    const handlerScope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker,
      logger: { debug: vi.fn(), warn: vi.fn() }, t: 'test', botCfg: {}, sessionCliId: () => 'claude-code',
      currentGatewayCallerOpenId: () => 'ou_requester', currentTurnProcessIdentities: () => ['111:start1'],
      noteTurnDispatchAttempt: vi.fn(), ensureAutomaticTaskContinuationLease: vi.fn(), cb: {} };
    const legacy = vi.fn(loadWorkerPoolClosure<(message: any) => Promise<void>>('handleLegacyWorkerMessage', handlerScope));
    handlerScope.handleLegacyWorkerMessage = legacy;
    const handler = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', handlerScope);
    const publish = scope.run(binding, () => metadata({ type: 'managed_turn_origin', sessionId: s.ref.sessionId,
      turnId: 'restored-turn', dispatchAttempt: 1, capability: 'restored-capability' }));
    await handler(publish);
    expect(legacy).toHaveBeenCalledWith(publish);
    expect(s.ds.managedTurnOrigin).toMatchObject({ capability: 'restored-capability', turnId: 'restored-turn', dispatchAttempt: 1 });
    expect(s.store.execution(s.ref, execution.executionId)).toMatchObject({ phase: 'queued' });
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
    const revoke = scope.run(binding, () => metadata({ type: 'managed_turn_origin_revoked', sessionId: s.ref.sessionId,
      turnId: 'restored-turn', dispatchAttempt: 1, capability: 'restored-capability' }));
    await handler(revoke);
    expect(legacy).toHaveBeenCalledWith(revoke);
    expect(s.ds.managedTurnOrigin).toBeUndefined();
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
  });
  it('rejects queued turn authority from unproven attempts and superseded runtimes or workers', () => {
    const s = fixture(); const execution = s.controller.admitInput('queued-turn', 1);
    let sequence = 0;
    const event = (type: string, runtime = s.runtime, admitted = execution) => ({ type, turnId: 'queued-turn', dispatchAttempt: 1,
      sessionContract: s.context(++sequence, { runtime, execution: admitted }) });
    for (const type of ['managed_turn_origin', 'managed_turn_origin_revoked']) {
      expect(s.controller.ingest(event(type, s.runtime, { ...execution, executionId: 'unadmitted' }), s.worker).kind).toBe('reject');
      expect(s.controller.ingest({ ...event(type), dispatchAttempt: 2 }, s.worker).kind).toBe('reject');
    }
    const next = s.controller.reserveBinding('authority-next', s.worker);
    s.controller.bindRuntime('authority-next', s.worker, { backend: 'tmux', physicalId: '222:start2', proof: 'process_start' });
    for (const type of ['managed_turn_origin', 'managed_turn_origin_revoked']) {
      expect(s.controller.ingest(event(type), s.worker).kind).toBe('reject');
      expect(s.controller.ingest(event(type, next), s.worker).kind).toBe('current');
    }
    s.controller.bindWorker(2);
    for (const type of ['managed_turn_origin', 'managed_turn_origin_revoked']) {
      expect(s.controller.ingest(event(type, next), s.worker).kind).toBe('reject');
    }
    expect(s.store.execution(s.ref, execution.executionId)).toMatchObject({ phase: 'queued' });
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
  });
  it('does not grant managed authority to an unbound attempt that is reconciling or terminal', () => {
    const s = fixture(); const execution = s.controller.admitInput('lost-turn', 1);
    s.store.apply(s.ref, { type: 'execution_terminal', execution, runtime: s.runtime, status: 'reconciling', evidence: 'observer_loss' });
    let sequence = 0;
    const event = (type: string) => ({ type, turnId: 'lost-turn', dispatchAttempt: 1,
      sessionContract: s.context(++sequence, { runtime: s.runtime, execution }) });
    for (const type of ['managed_turn_origin', 'managed_turn_origin_revoked']) {
      expect(s.controller.ingest(event(type), s.worker).kind).toBe('reject');
    }
    s.store.apply(s.ref, { type: 'execution_terminal', execution, runtime: s.runtime, status: 'succeeded', evidence: 'native_terminal' });
    for (const type of ['managed_turn_origin', 'managed_turn_origin_revoked']) {
      expect(s.controller.ingest(event(type), s.worker).kind).toBe('reject');
    }
    expect(s.store.execution(s.ref, execution.executionId)).toMatchObject({ phase: 'succeeded' });
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
  });
  it('rejects managed authority without an ExecutionRef before creating an unknown attempt', async () => {
    const s = fixture(); const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, s.runtime);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const worker: any = { send: vi.fn() }; s.ds.worker = worker;
    const legacy = vi.fn();
    const handlerScope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker,
      logger: { debug: vi.fn(), warn: vi.fn() }, t: 'test', handleLegacyWorkerMessage: legacy };
    const handler = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', handlerScope);
    const revision = s.store.read(s.ref)?.revision;
    for (const type of ['managed_turn_origin', 'managed_turn_origin_revoked']) {
      const wire = scope.run(binding, () => metadata({ type, sessionId: s.ref.sessionId, turnId: 'never-admitted', capability: 'unknown-capability' }));
      expect(wire.sessionContract.scope.execution).toBeUndefined();
      await handler(wire);
      expect(handlerScope.logger.warn).toHaveBeenLastCalledWith(
        `[test] Dropped ${type} from current worker turn=never-admitted reason=execution_scope_missing`);
    }
    expect(legacy).not.toHaveBeenCalled();
    expect(s.ds.managedTurnOrigin).toBeUndefined();
    expect(s.store.executions(s.ref)).toHaveLength(0);
    expect(s.store.read(s.ref)?.revision).toBe(revision);
  });
  it('admits type-ahead queue observations through the full contract handler before execution starts', async () => {
    const s = fixture();
    const execution = s.controller.admitInput('om_queued');
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, s.runtime);
    scope.noteAdmission({ ref: execution, phase: 'queued' });
    s.ds.workerGeneration = 1; s.ds.session.workerGeneration = 1;
    const { env, wires } = nativeSessionWorker(scope);
    const { handle } = nativeSessionHandler(s, 'claude-code');

    // flushPending enters the queued turn before its queue notification; the
    // literal write and recordSubmission have not happened yet.
    scope.enterTurn('om_queued');
    env.send({ type: 'type_ahead_queued', turnId: 'om_queued', writeId: 'write-queued' });
    const queued = wires.shift() as any;
    expect(queued.sessionContract.scope).toEqual({});
    await handle(queued);
    expect(s.ds.typeAheadPromptTurnIds).toEqual(['om_queued']);
    expect(s.store.execution(s.ref, execution.executionId)?.phase).toBe('queued');
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();

    env.send({
      type: 'type_ahead_delivered', turnId: 'om_queued', writeId: 'write-queued', delivery: { channel: 'rpc', steer: true },
    });
    const delivered = wires.shift() as any;
    expect(delivered.sessionContract.scope).toEqual({});
    await handle(delivered);
    expect(s.ds.typeAheadDeliveryByTurnId).toEqual(new Map([
      ['om_queued', { channel: 'rpc', steer: true }],
    ]));
    expect(s.ds.typeAheadWriteIdByTurnId).toEqual(new Map([['om_queued', 'write-queued']]));
    expect(s.store.execution(s.ref, execution.executionId)?.phase).toBe('queued');
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();

    env.send({ type: 'type_ahead_queue_snapshot', turnIds: ['om_queued', 'om_restored'] });
    await handle(wires.shift());
    expect(s.ds.typeAheadPromptTurnIds).toEqual(['om_queued', 'om_restored']);

    env.send({ type: 'type_ahead_turn_dropped', turnId: 'om_queued' });
    await handle(wires.shift());
    expect(s.ds.typeAheadPromptTurnIds).toEqual(['om_restored']);
    expect(s.ds.typeAheadDeliveryByTurnId).toBeUndefined();
    expect(s.ds.typeAheadWriteIdByTurnId).toBeUndefined();
  });

  it('publishes process attestation while the opening attempt is still unbound', async () => {
    const s = fixture(); const execution = s.controller.admitInput('opening-turn', 1);
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, s.runtime);
    scope.rememberExecution(execution, binding);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const wire = scope.run(binding, () => metadata({ type: 'local_process_attestation', backendType: 'tmux',
      credentialIsolated: false, cliPid: 111, cliProcStart: 'start1' }), execution);
    const worker: any = { send: vi.fn() }; s.ds.worker = worker; s.ds.workerGeneration = 1;
    const handlerScope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker,
      workerGeneration: s.ds.workerGeneration,
      logger: { debug: vi.fn(), warn: vi.fn() }, t: 'test', botCfg: {}, sessionCliId: () => 'claude-code' };
    handlerScope.handleLegacyWorkerMessage = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleLegacyWorkerMessage', handlerScope);
    const handler = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', handlerScope);
    await handler(wire);
    expect(s.ds.localProcessAttestation).toMatchObject({ cliPid: 111, cliProcStart: 'start1', workerGeneration: 1 });
    expect(wire.sessionContract.scope).toEqual({ runtime: s.runtime });
    expect(s.store.execution(s.ref, execution.executionId)).toMatchObject({ phase: 'queued' });
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
  });
  it.each(['codex-app', 'claude-code'])('persists the %s native session before the opening attempt is accepted', async cliId => {
    const s = fixture(); const execution = s.controller.admitInput('opening-turn', 1);
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, s.runtime);
    scope.rememberExecution(execution, binding);
    const metadata = loadWorkerFunction<(message: WorkerToDaemon) => WorkerToDaemon>('sessionEventMetadata', { workerSessionEventScope: scope });
    const sent: WorkerToDaemon[] = [];
    scope.run(binding, () => publishCliSessionIdToDaemon({
      sessionId: s.ref.sessionId, cliSessionId: 'native1', initConfig: {},
      turnId: execution.turnId, dispatchAttempt: execution.dispatchAttempt,
      send: message => sent.push(metadata(message)),
    }), execution);
    const { handle, persisted } = nativeSessionHandler(s, cliId);
    await handle(sent[0]);
    expect(s.ds.session.cliSessionId).toBe('native1');
    expect(persisted).toEqual([expect.objectContaining({ cliSessionId: 'native1' })]);
    // Learning a conversation ID must not claim that its opening input ran.
    expect(s.store.execution(s.ref, execution.executionId)).toMatchObject({ phase: 'queued' });
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
  });
  it('does not create an input attempt from a native session notification\'s turn label', () => {
    const s = fixture();
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, s.runtime);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const message = scope.run(binding, () => metadata({ type: 'cli_session_id', cliSessionId: 'native1', turnId: 'display-only' }));
    expect(s.controller.ingest(message, s.worker).kind).toBe('current');
    expect(s.store.executions(s.ref)).toEqual([]);
  });
  it('persists the live native ID across an in-process rebind without moving the submitted execution', async () => {
    vi.useFakeTimers(); const s = fixture(); s.ds.session.cliSessionId = 'native1';
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime();
    binding.identity = { backend: 'tmux', physicalId: '111:start1', proof: 'process_start', nativeSessionId: 'native1' };
    s.controller.reserveBinding(binding.bindingId, s.worker);
    const originalRuntime = s.controller.bindRuntime(binding.bindingId, s.worker, binding.identity).ref;
    scope.assign(binding.bindingId, originalRuntime);
    const execution = s.controller.admitInput('running-turn', 1); scope.rememberExecution(execution, binding);
    const wires: WorkerToDaemon[] = [];
    const env: any = { workerSessionEventScope: scope, backend: { cliPid: 111 }, codexRpcEngine: null,
      effectiveBackendType: 'tmux', readProcessStartIdentity: () => 'start1',
      lastInitConfig: { cliId: 'codex-app' }, cliAdapter: {}, publishedCliInputBacklog: undefined,
      closeRequested: false, workerIpcPayload: (message: WorkerToDaemon) => message,
      process: { send: (message: WorkerToDaemon) => wires.push(message) }, isWorkflowWorker: () => false,
    };
    env.runtimeIdentityForContract = loadWorkerFunction('runtimeIdentityForContract', env);
    env.publishRuntimeContract = loadWorkerFunction('publishRuntimeContract', env);
    env.observeContractNativeSession = loadWorkerFunction('observeContractNativeSession', env);
    env.sessionEventMetadata = loadWorkerFunction('sessionEventMetadata', env);
    env.send = loadWorkerFunction('send', env);
    scope.run(binding, () => {
      scope.recordSubmission(execution.turnId, 1);
      s.controller.ingest(env.sessionEventMetadata({ type: 'turn_execution_started', turnId: execution.turnId, dispatchAttempt: 1 }), s.worker);
      env.send({ type: 'cli_session_id', cliSessionId: 'native2', turnId: execution.turnId, dispatchAttempt: 1 });
    }, execution);
    const { handle, persisted } = nativeSessionHandler(s);
    let delivery: Promise<void> | undefined;
    setTimeout(() => { delivery = (async () => { for (const message of wires) await handle(message); })(); }, 10);
    await vi.advanceTimersByTimeAsync(10); await delivery;
    expect(s.ds.session.cliSessionId).toBe('native2');
    expect(persisted).toEqual([expect.objectContaining({ cliSessionId: 'native2' })]);
    expect(s.store.runtime(s.ref)?.identity?.nativeSessionId).toBe('native2');
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toEqual(originalRuntime);

    // An envelope already stamped with the superseded runtime must not
    // overwrite the newly observed conversation. (send() reports a live
    // observation of this same process under its current binding instead.)
    const stale = scope.run(binding, () => env.sessionEventMetadata({ type: 'cli_session_id',
      cliSessionId: 'native1', turnId: execution.turnId, dispatchAttempt: 1 }), execution);
    await handle(stale);
    expect(s.ds.session.cliSessionId).toBe('native2');
    expect(persisted).toHaveLength(1);
  });
  it('persists a later native rotation seen by a poller created before an in-process rebind', async () => {
    const s = fixture(); s.ds.session.cliSessionId = 'native1';
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime();
    binding.identity = { backend: 'tmux', physicalId: '111:start111', proof: 'process_start', nativeSessionId: 'native1' };
    s.controller.reserveBinding(binding.bindingId, s.worker);
    const originalRuntime = s.controller.bindRuntime(binding.bindingId, s.worker, binding.identity).ref;
    scope.assign(binding.bindingId, originalRuntime);
    const opening = s.controller.admitInput('opening-turn', 1); scope.rememberExecution(opening, binding);
    const { env, wires } = nativeSessionWorker(scope);
    const { handle, persisted } = nativeSessionHandler(s);
    const deliver = async () => { for (const message of wires.splice(0)) await handle(message); };
    // A spawn-time poller (the structured-bridge ticker following /new, a
    // startup chat-ID observer) runs every tick under the binding it was
    // created with, like scope.bind().
    const poll = scope.run(binding, () => scope.bind((cliSessionId: string) =>
      env.send({ type: 'cli_session_id', cliSessionId, turnId: opening.turnId, dispatchAttempt: 1 })), opening);
    poll('native2'); await deliver();
    expect(s.ds.session.cliSessionId).toBe('native2');
    expect(scope.currentBinding()).not.toBe(binding);
    // The CLI rotates again; the same poller still carries the superseded binding.
    poll('native3'); await deliver();
    expect(s.ds.session.cliSessionId).toBe('native3');
    expect(persisted).toEqual([expect.objectContaining({ cliSessionId: 'native2' }), expect.objectContaining({ cliSessionId: 'native3' })]);
    expect(s.store.runtime(s.ref)?.identity?.nativeSessionId).toBe('native3');
    expect(s.store.execution(s.ref, opening.executionId)).toMatchObject({ phase: 'queued' });
    expect(s.store.execution(s.ref, opening.executionId)?.runtime).toBeUndefined();
  });
  it('persists the first native ID after the launcher resolves while the opening input is still queued', async () => {
    const s = fixture();
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime();
    binding.identity = { backend: 'tmux', physicalId: '111:start111', proof: 'process_start' };
    s.controller.reserveBinding(binding.bindingId, s.worker);
    scope.assign(binding.bindingId, s.controller.bindRuntime(binding.bindingId, s.worker, binding.identity).ref);
    const opening = s.controller.admitInput('opening-turn', 1); scope.rememberExecution(opening, binding);
    const { env, wires } = nativeSessionWorker(scope);
    const { handle, persisted } = nativeSessionHandler(s, 'cursor');
    const deliver = async () => { for (const message of wires.splice(0)) await handle(message); };
    const observe = scope.run(binding, () => scope.bind((cliSessionId: string) =>
      env.send({ type: 'cli_session_id', cliSessionId, turnId: opening.turnId, dispatchAttempt: 1 })), opening);
    // The relay / session scope launcher resolves to the real CLI: same
    // process, new runtime binding (refreshActiveRuntimeContract).
    env.backend.cliPid = 222;
    scope.run(binding, () => env.refreshActiveRuntimeContract()); await deliver();
    expect(scope.currentBinding()).not.toBe(binding);
    expect(scope.bindingSharesCurrentProcess(binding.bindingId)).toBe(true);
    observe('chat1'); await deliver();
    expect(s.ds.session.cliSessionId).toBe('chat1');
    expect(persisted).toEqual([expect.objectContaining({ cliSessionId: 'chat1' })]);
    expect(s.store.execution(s.ref, opening.executionId)).toMatchObject({ phase: 'queued' });
    expect(s.store.execution(s.ref, opening.executionId)?.runtime).toBeUndefined();
  });
  it('refuses a native ID from a poller of a replaced CLI process', async () => {
    const s = fixture(); s.ds.session.cliSessionId = 'native2';
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const old = scope.beginRuntime();
    old.identity = { backend: 'tmux', physicalId: '111:start111', proof: 'process_start', nativeSessionId: 'native1' };
    s.controller.reserveBinding(old.bindingId, s.worker);
    scope.assign(old.bindingId, s.controller.bindRuntime(old.bindingId, s.worker, old.identity).ref);
    const { env, wires } = nativeSessionWorker(scope, 222);
    const { handle, persisted } = nativeSessionHandler(s);
    const poll = scope.run(old, () => scope.bind((cliSessionId: string) => env.send({ type: 'cli_session_id', cliSessionId })));
    // A restart spawned a new CLI process (a fresh physical binding).
    const replacement = scope.beginRuntime();
    replacement.identity = { backend: 'tmux', physicalId: '222:start222', proof: 'process_start', nativeSessionId: 'native2' };
    s.controller.reserveBinding(replacement.bindingId, s.worker);
    scope.assign(replacement.bindingId, s.controller.bindRuntime(replacement.bindingId, s.worker, replacement.identity).ref);
    expect(scope.bindingSharesCurrentProcess(old.bindingId)).toBe(false);
    poll('native1');
    for (const message of wires.splice(0)) await handle(message);
    expect(s.ds.session.cliSessionId).toBe('native2');
    expect(persisted).toEqual([]);
  });
  it('holds a native session notification until its runtime binding is proven', async () => {
    vi.useFakeTimers(); const s = fixture();
    const execution = s.controller.admitInput('opening-turn', 1);
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime();
    const runtime = s.controller.reserveBinding(binding.bindingId, s.worker);
    scope.assign(binding.bindingId, runtime); scope.rememberExecution(execution, binding);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const message = scope.run(binding, () => metadata({ type: 'cli_session_id', cliSessionId: 'native2',
      turnId: execution.turnId, dispatchAttempt: 1 }), execution);
    expect(s.controller.ingest(message, s.worker).kind).toBe('defer');
    setTimeout(() => s.controller.bindRuntime(binding.bindingId, s.worker,
      { backend: 'tmux', physicalId: '222:start2', proof: 'process_start', nativeSessionId: 'native2' }), 10);
    await vi.advanceTimersByTimeAsync(10);
    const [deferred] = s.store.deferredEvents<WorkerToDaemon>(s.ref, binding.bindingId);
    expect(s.controller.ingest(deferred, s.worker).kind).toBe('current');
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
  });
  it.each(['runtime', 'worker', 'close', 'suspend'] as const)('does not apply an old native session notification after %s retirement', async change => {
    const s = fixture(); const execution = s.controller.admitInput('opening-turn', 1);
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, s.runtime);
    scope.rememberExecution(execution, binding);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const message = scope.run(binding, () => metadata({ type: 'cli_session_id', cliSessionId: 'native1',
      turnId: execution.turnId, dispatchAttempt: 1 }), execution);
    const { handle, persisted } = nativeSessionHandler(s);
    if (change === 'runtime') {
      s.controller.reserveBinding('replacement', s.worker);
      s.controller.bindRuntime('replacement', s.worker,
        { backend: 'tmux', physicalId: '222:start2', proof: 'process_start', nativeSessionId: 'native2' });
    } else if (change === 'worker') s.controller.bindWorker(2);
    else {
      s.controller.beginControl(change, 'retire'); s.controller.controlStarted('retire');
      s.controller.controlResult('retire', 'confirmed');
      if (change === 'suspend') s.ds.worker = null;
    }
    await handle(message);
    expect(s.ds.session.cliSessionId).toBeUndefined();
    expect(persisted).toEqual([]);
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
  });
  it('keeps a frozen callback origin through the actual metadata wrapper', async () => {
    vi.useFakeTimers(); const s = fixture(); const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const old = scope.beginRuntime('restart-old'); scope.assign(old.bindingId, s.runtime);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const sent: any[] = [];
    scope.run(old, () => { setTimeout(scope.bind(() => sent.push(metadata({ type: 'restart_result', attemptId: 'restart-new', status: 'succeeded' }))), 10); }, undefined, 'restart-old');
    scope.beginRuntime('restart-new'); await vi.advanceTimersByTimeAsync(11);
    expect(sent[0].sessionContract.scope).toMatchObject({ runtime: s.runtime, operationId: 'restart-old' });
    expect(s.controller.ingest(sent[0], s.worker).kind).toBe('reject');
  });
  it('uses the current cancel operation on a runtime born under a previous restart', () => {
    const s = fixture(); const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime('completed-restart'); scope.assign(binding.bindingId, s.runtime);
    const execution = s.controller.admitInput('turnA', 1); scope.rememberExecution(execution, binding);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: scope });
    const reply = scope.run(binding, () => metadata({ type: 'turn_interrupt_result', turnId: 'turnA', requestId: 'cancel-current', delivered: true }), execution, 'cancel-current');
    expect(reply.sessionContract.scope.operationId).toBe('cancel-current');
    expect(reply.sessionContract.scope.execution).toEqual(execution);
  });
  it('does not issue a start permit when the worker changes during the reservation await', async () => {
    const s = fixture(); const send = vi.fn(); const worker: any = { send }; s.ds.worker = worker;
    const scope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: vi.fn() };
    const handler = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', scope); scope.handleWorkerMessage = handler;
    const pending = handler({ type: 'runtime_binding_started', bindingId: 'binding-start', sessionContract: { ...s.context(1, {}), bindingId: 'binding-start' } });
    s.controller.bindWorker(2); s.ds.worker = { send: vi.fn() } as any; await pending;
    expect(send.mock.calls.some(([message]) => message.type === 'runtime_contract_reserved' && message.mayStart)).toBe(false);
  });
  it('reconciles a timed-out cancellation from native completion and leaves output intact', () => {
    const s = fixture(); const execution = s.controller.admitInput('turnA', 1); s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.controller.beginControl('cancel', 'cancel1', execution); s.controller.controlStarted('cancel1'); s.controller.controlResult('cancel1', 'uncertain');
    s.controller.ingest({ type: 'turn_terminal', turnId: 'turnA', dispatchAttempt: 1, status: 'completed', sessionContract: s.context(1, { runtime: s.runtime, execution }) }, s.worker);
    expect(s.controller.allowsInput()).toBe(true); expect(s.store.execution(s.ref, execution.executionId)?.phase).toBe('succeeded');
  });
  it('preserves suspend intent after a rejected close and never reuses an allocated epoch on restore', () => {
    const s = fixture(); s.controller.beginControl('suspend', 'suspend1'); s.controller.controlResult('suspend1', 'confirmed');
    s.controller.beginControl('close', 'close1'); s.controller.controlResult('close1', 'rejected');
    expect(s.store.read(s.ref)?.lifecycle).toBe('suspended');
    const snapshot = s.store.snapshot(s.ref); const unused = s.store.reserveRuntime(s.ref, s.worker);
    s.store.restore(snapshot); expect(s.store.reserveRuntime(s.ref, s.worker).epoch).toBeGreaterThan(unused.epoch);
  });
  it('does not let an already confirmed binding change physical identity', () => {
    const s = fixture(); expect(() => s.controller.bindRuntime('binding-old', s.worker, { backend: 'tmux', physicalId: 'other-process', nativeSessionId: 'other-native', proof: 'process_start' })).toThrow('runtime_identity_changed');
    expect(s.store.runtime(s.ref)?.identity?.physicalId).toBe('111:start1');
  });
  it.each([
    { name: 'launcher PID resolves to the CLI', initialPid: 111, resolvedPid: 222, initialNative: undefined, nextNative: 'native-cli', replaces: true },
    { name: 'native session becomes known', initialPid: 111, resolvedPid: 111, initialNative: undefined, nextNative: 'native-cli', replaces: false },
    { name: 'native session rotates', initialPid: 111, resolvedPid: 111, initialNative: 'native-old', nextNative: 'native-cli', replaces: true },
    { name: 'PID changes with the same native session', initialPid: 111, resolvedPid: 222, initialNative: 'native-cli', nextNative: 'native-cli', replaces: true },
    { name: 'the native session is observed again', initialPid: 111, resolvedPid: 111, initialNative: 'native-cli', nextNative: 'native-cli', replaces: false },
    { name: 'a Claude session becomes known', cliId: 'claude-code', initialPid: 111, resolvedPid: 111, initialNative: undefined, nextNative: 'native-cli', replaces: false },
    { name: 'a PTY launcher resolves to the CLI', backendType: 'pty', initialPid: 111, resolvedPid: 222, initialNative: undefined, nextNative: 'native-cli', replaces: true },
  ])('admits dispatch after $name without changing the proven predecessor', async ({ initialPid, resolvedPid, initialNative, nextNative, replaces, cliId = 'codex-app', backendType = 'tmux' }) => {
    const s = fixture(); const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime();
    const identity = { backend: backendType, physicalId: `${initialPid}:start${initialPid}`, proof: 'process_start' as const,
      ...(initialNative ? { nativeSessionId: initialNative } : {}) };
    binding.identity = identity;
    s.controller.reserveBinding(binding.bindingId, s.worker);
    const first = s.controller.bindRuntime(binding.bindingId, s.worker, identity);
    scope.assign(binding.bindingId, first.ref);
    const pending: Promise<void>[] = [];
    const env: any = { workerSessionEventScope: scope, backend: { cliPid: resolvedPid }, effectiveBackendType: backendType,
      lastInitConfig: { cliId }, readProcessStartIdentity: (pid: number) => `start${pid}` };
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', env);
    env.runtimeIdentityForContract = loadWorkerFunction('runtimeIdentityForContract', env);
    env.publishRuntimeContract = loadWorkerFunction('publishRuntimeContract', env);
    const observe = loadWorkerFunction<(nativeSessionId: string) => void>('observeContractNativeSession', env);
    const execution = s.controller.admitInput('turnA');
    scope.noteAdmission({ ref: execution, phase: 'queued' });
    const worker: any = { send: vi.fn((message: any) => {
      if (message.type === 'runtime_contract_assigned') scope.assign(message.bindingId, message.runtime);
    }) }; s.ds.worker = worker;
    const legacy = vi.fn(); const logger = { warn: vi.fn(), debug: vi.fn() };
    const hostScope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger, t: 'test', handleLegacyWorkerMessage: legacy };
    s.ds.session.codexAppDispatchLedger = [{ dispatchId: 'dispatch', turnId: 'turnA', content: 'prompt', state: 'accepted' }];
    hostScope.botCfg = {}; hostScope.sessionCliId = () => 'codex-app';
    hostScope.prepareCodexAppDispatch = prepareCodexAppDispatch; hostScope.hasUnsettledCodexAppDispatch = hasUnsettledCodexAppDispatch;
    hostScope.sessionStore = { updateSession: vi.fn() };
    const legacyHandler = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleLegacyWorkerMessage', hostScope);
    legacy.mockImplementation(legacyHandler);
    const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', hostScope); hostScope.handleWorkerMessage = host;
    env.send = (message: any) => { pending.push(host(metadata(message))); };
    let dispatch: any;
    scope.run(binding, () => {
      observe(nextNative);
      scope.enterTurn('turnA');
      dispatch = metadata({ type: 'codex_app_dispatch_transition', sessionId: s.ref.sessionId,
        requestId: 'prepare-request', operation: 'submit', entries: [{ dispatchId: 'dispatch', turnId: 'turnA' }] });
    });
    await Promise.all(pending);
    await host(dispatch);
    const current = scope.currentBinding()!;
    expect(logger.warn).not.toHaveBeenCalled();
    expect(current.bindingId === binding.bindingId).toBe(!replaces);
    expect(s.store.runtime(s.ref)?.identity).toMatchObject({ physicalId: `${resolvedPid}:start${resolvedPid}`, nativeSessionId: nextNative });
    expect(current.runtime).toEqual(s.store.runtime(s.ref)?.ref);
    if (replaces) expect(s.store.runtime(s.ref, first.ref.runtimeId)?.identity).toEqual(identity);
    expect(legacy).toHaveBeenCalledWith(dispatch);
    expect(hostScope.sessionStore.updateSession).toHaveBeenCalledWith(s.ds.session);
    expect(s.ds.session.codexAppDispatchLedger[0].state).toBe('prepared');
    expect(worker.send).toHaveBeenCalledWith({ type: 'codex_app_dispatch_persisted', requestId: 'prepare-request', ok: true });
    expect(s.store.execution(s.ref, execution.executionId)).toMatchObject({ phase: 'queued' });
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined();
    // A delayed callback captured before replacement cannot take executor control.
    if (replaces) {
      expect(s.controller.ingest(scope.run(binding, () => metadata({ type: 'prompt_ready' })), s.worker).kind).toBe('reject');
      const revision = s.store.read(s.ref)!.revision;
      scope.run(binding, () => observe('stale-native'));
      expect(scope.currentBinding()).toBe(current);
      expect(s.store.read(s.ref)!.revision).toBe(revision);
    }
  });
  it.each(['native1', 'late-native'])('retains the proven binding for its captured exit after a late %s observation loses PID proof', async nativeSessionId => {
    vi.useFakeTimers(); const s = fixture(); const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime(); binding.identity = s.store.runtime(s.ref)!.identity;
    scope.assign(binding.bindingId, s.runtime);
    let processAlive = true;
    const env: any = { workerSessionEventScope: scope, backend: { cliPid: 111 }, effectiveBackendType: 'tmux',
      lastInitConfig: { cliId: 'claude-code' }, readProcessStartIdentity: () => processAlive ? 'start1' : undefined };
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', env);
    env.runtimeIdentityForContract = loadWorkerFunction('runtimeIdentityForContract', env);
    env.publishRuntimeContract = loadWorkerFunction('publishRuntimeContract', env);
    const observe = loadWorkerFunction<(id: string) => void>('observeContractNativeSession', env);
    const pending: Promise<void>[] = [];
    const worker: any = { send: vi.fn() }; s.ds.worker = worker;
    const hostScope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: vi.fn() };
    const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', hostScope); hostScope.handleWorkerMessage = host;
    env.send = vi.fn((message: any) => { pending.push(host(metadata(message))); });
    scope.run(binding, () => {
      setTimeout(() => { processAlive = false; }, 5);
      setTimeout(scope.bind(() => observe(nativeSessionId)), 10);
    });
    await vi.advanceTimersByTimeAsync(15); await Promise.all(pending);
    expect(scope.currentBinding()).toBe(binding);
    expect(env.send).not.toHaveBeenCalled();
    const exit = scope.run(binding, () => metadata({ type: 'claude_exit', code: 0 }));
    expect(s.controller.ingest(exit, s.worker).kind).toBe('current');
    expect(s.store.runtime(s.ref)).toMatchObject({ ref: s.runtime, phase: 'stopped', identity: { proof: 'process_start', nativeSessionId: 'native1' } });
  });
  it('rejects a conflicting output sidecar before any output or attempt write', () => {
    const s = fixture(); const a = s.controller.admitInput('turnA'); const b = s.controller.admitInput('turnB');
    const before = s.store.execution(s.ref, a.executionId)!;
    const admission = s.controller.ingest({ type: 'final_output', turnId: 'turnA', content: 'body from B',
      sessionContract: s.context(1, { runtime: s.runtime, execution: a }),
      sessionOutputOrigin: s.context(2, { runtime: s.runtime, execution: b }) }, s.worker);
    expect(admission.kind).toBe('reject'); expect(s.store.execution(s.ref, a.executionId)).toEqual(before);
  });
  it.each(['unadmitted_execution', 'wrong_attempt', 'stale_runtime', 'stale_worker', 'execution_bound_elsewhere'])(
    'refuses dispatch preparation with %s', condition => {
      const s = fixture(); const execution = s.controller.admitInput('turnA', 1);
      let runtime = s.runtime;
      if (condition === 'execution_bound_elsewhere') s.store.bindQueuedExecution(s.ref, execution, runtime);
      if (condition === 'stale_runtime' || condition === 'execution_bound_elsewhere') {
        s.controller.reserveBinding('replacement', s.worker);
        const next = s.controller.bindRuntime('replacement', s.worker, { backend: 'tmux', physicalId: '222:start2', proof: 'process_start' });
        if (condition === 'execution_bound_elsewhere') runtime = next.ref;
      }
      if (condition === 'stale_worker') s.controller.bindWorker(2);
      const scoped = condition === 'unadmitted_execution' ? { ...execution, executionId: 'unknown' }
        : condition === 'wrong_attempt' ? { ...execution, dispatchAttempt: 2 } : execution;
      const message = { type: 'codex_app_dispatch_transition', operation: 'submit',
        entries: [{ dispatchId: 'dispatch', turnId: 'turnA', dispatchAttempt: 1 }],
        sessionContract: s.context(1, { runtime, execution: scoped }) };
      const before = s.store.read(s.ref)!.revision;
      expect(s.controller.ingest(message, s.worker).kind).toBe('reject');
      expect(s.store.read(s.ref)!.revision).toBe(before);
    },
  );
  it('does not treat different native generations as one physical executor', () => {
    const s = fixture(); const old = s.controller.reserveBinding('remote-old', s.worker);
    s.controller.bindRuntime('remote-old', s.worker, { backend: 'remote-runner', physicalId: 'remote1', proof: 'native_generation', nativeGeneration: '1', nativeSessionId: 'thread1' });
    const next = s.controller.reserveBinding('remote-next', s.worker);
    s.controller.bindRuntime('remote-next', s.worker, { backend: 'remote-runner', physicalId: 'remote1', proof: 'native_generation', nativeGeneration: '2', nativeSessionId: 'thread2' });
    s.controller.ingest({ type: 'ready', sessionContract: s.context(1, {}) }, s.worker);
    s.controller.ingest({ type: 'prompt_ready', sessionContract: s.context(2, { runtime: next }) }, s.worker);
    s.controller.ingest({ type: 'claude_exit', code: 1, sessionContract: s.context(3, { runtime: old }) }, s.worker);
    expect(s.store.runtime(s.ref)?.phase).toBe('ready'); expect(s.ds.cliReady).toBe(true);
    expect(s.controller.nativeSignal('remote-old', 'thread2')).toBeUndefined();
  });
  it('restores the real reservation-only wire scope without binding or resubmitting its original attempt', () => {
    const s = fixture(); const execution = s.controller.admitInput('turnQ');
    const original = new WorkerSessionEventScope(s.ref, s.worker); const binding = original.beginRuntime();
    s.controller.reserveBinding(binding.bindingId, s.worker); original.rememberExecution(execution, binding);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: original });
    const wire = original.run(binding, () => metadata({ type: 'final_output', sessionId: s.ref.sessionId, turnId: 'turnQ', content: 'saved answer', lastUuid: 'nativeQ' }), execution);
    expect(wire.sessionContract.scope.runtime).toBeUndefined();
    const stored = outputSnapshot(s.appId, wire); const nextWorker = s.controller.bindWorker(2).worker;
    const carrier = new WorkerSessionEventScope(s.ref, nextWorker); const sent: any[] = [];
    const recovery = new UniversalOutputHandoff({ appId: s.appId, sessionId: s.ref.sessionId, token: 'new', persist: vi.fn(), remove: vi.fn(), restore: () => [stored], send: value => sent.push(value), context: value => carrier.replayEnvelope(value), error: error => { throw error; } });
    recovery.start(); recovery.stop(); const origin = s.controller.outputOrigin(sent[0].sessionOutputOrigin)!;
    expect(s.controller.ingest(sent[0], nextWorker, origin).kind).toBe('historical');
    expect(s.store.execution(s.ref, execution.executionId)).toMatchObject({ phase: 'queued', output: { content: 'saved answer' } });
    expect(s.store.execution(s.ref, execution.executionId)?.runtime).toBeUndefined(); expect(s.store.executions(s.ref)).toHaveLength(1);
  });
  it('uses each native turn origin on a long-lived subscription and freezes work after event admission', async () => {
    vi.useFakeTimers(); const s = fixture(); const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const first = scope.beginRuntime(); scope.assign(first.bindingId, s.runtime);
    const a = s.controller.admitInput('turnA'); scope.rememberExecution(a, first);
    const received: any[] = [];
    const callback = scope.run(first, () => scope.bindExecutionEvent((turnId: string) => {
      setTimeout(scope.bind(() => received.push(scope.envelope())), 10);
    }, args => ({ turnId: args[0] })), a);
    const next = scope.beginRuntime(undefined, first.physicalId); scope.assign(next.bindingId, { runtimeId: 'semantic2', epoch: 2 });
    const b = s.controller.admitInput('turnB'); scope.rememberExecution(b, next);
    callback('turnB'); scope.beginRuntime(undefined, first.physicalId); await vi.advanceTimersByTimeAsync(11);
    expect(received[0].scope.runtime).toEqual(next.runtime); expect(received[0].scope.execution).toEqual(b);
  });
  it('keeps old timer observations separate from timers created by the new live data scope', async () => {
    vi.useFakeTimers(); const s = fixture(); const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const first = scope.beginRuntime(); scope.assign(first.bindingId, s.runtime); const received: any[] = [];
    const callback = scope.run(first, () => scope.bindObservation(() => received.push(scope.envelope())));
    scope.run(first, () => setTimeout(scope.bind(callback), 10));
    const next = scope.beginRuntime(undefined, first.physicalId); scope.assign(next.bindingId, { runtimeId: 'semantic2', epoch: 2 });
    scope.run(next, () => setTimeout(scope.bind(callback), 10)); await vi.advanceTimersByTimeAsync(11);
    expect(received.map(value => value.scope.runtime)).toEqual([first.runtime, next.runtime]);
  });
  it('prevents a literal submission from becoming a second submission after runtime replacement', () => {
    const s = fixture(); const scope = new WorkerSessionEventScope(s.ref, s.worker); const first = scope.beginRuntime(); scope.assign(first.bindingId, s.runtime);
    const execution = s.controller.admitInput('turnA'); scope.rememberExecution(execution, first); expect(scope.canSubmit('turnA')).toBe(true);
    const mark = loadWorkerFunction<(turnId: string) => void>('markTurnExecutionStart', { workerSessionEventScope: scope,
      turnExecutionClock: { start: vi.fn() }, inputDeliveryEvidence: { start: vi.fn() }, cliSpawnGeneration: 1, send: vi.fn() });
    scope.run(first, () => mark('turnA'), execution); const next = scope.beginRuntime(); scope.assign(next.bindingId, { runtimeId: 'replacement', epoch: 2 });
    expect(scope.canSubmit('turnA')).toBe(false);
    const restored = new WorkerSessionEventScope(s.ref, s.worker); restored.noteAdmission({ ref: execution, runtime: s.runtime, phase: 'reconciling' });
    expect(restored.canSubmit('turnA')).toBe(false);
  });
  it('does not treat an ambiguous compact lookup as a fresh submission', async () => {
    const s = fixture(); const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const a = s.controller.admitInput('turnA', 1); const b = s.controller.admitInput('turnA', 2);
    scope.noteAdmission({ ref: a, runtime: s.runtime, phase: 'succeeded' }); scope.noteAdmission({ ref: b, runtime: s.runtime, phase: 'reconciling' });
    expect(scope.canSubmit('turnA')).toBe(false); expect(scope.canSubmit('turnA', undefined, b)).toBe(false);
    const starts: string[] = []; const reservations = new Map();
    const spawn = loadWorkerFunction<(cfg: any) => Promise<void>>('spawnCli', { workerSessionEventScope: scope, pendingRuntimeReservations: reservations,
      activeRestartAttemptId: undefined, closeRequested: false, initialInputOwnershipPending: true,
      send: (message: any) => { if (message.type === 'runtime_binding_started') reservations.get(message.bindingId)(true); },
      spawnCliBody: async (cfg: any) => { starts.push(cfg.prompt); }, publishRuntimeContract: async () => {}, CliSpawnSupersededError: Error });
    await spawn({ turnId: 'turnA', prompt: 'must not replay', sessionCommand: { version: 2, execution: b } });
    expect(starts).toEqual(['']);
  });
  it('commits lifecycle, revision and dedup together or rolls the entire write back', () => {
    const s = fixture(); const db = openDatabaseSyncOrThrow(s.store.filename); handles.push(db);
    db.exec("CREATE TABLE sessions(session_id TEXT PRIMARY KEY,status TEXT,row TEXT); CREATE TRIGGER fail_projection BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT,'projection_failed'); END;");
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(s.ref.sessionId, 'active', JSON.stringify(s.ds.session));
    const before = s.store.read(s.ref)!; const operation = { operationId: 'close-atomic', kind: 'close' as const, phase: 'planned' as const, targetRuntime: s.runtime, expectedRevision: before.revision };
    expect(() => s.store.apply(s.ref, { type: 'control_requested', operation }, 'close-event')).toThrow('projection_failed');
    expect(s.store.read(s.ref)).toEqual(before); expect(s.store.operation(s.ref, operation.operationId)).toBeUndefined();
    db.exec('DROP TRIGGER fail_projection'); expect(s.store.apply(s.ref, { type: 'control_requested', operation }, 'close-event').decision).toBe('applied');
    const row = JSON.parse((db.prepare('SELECT row FROM sessions').get() as any).row);
    expect(row.sessionContractRevision).toBe(s.store.read(s.ref)?.revision); expect(row.sessionLifecycle).toBe('closing');
  });
  it('keeps output hashes and the original attempt while a new producer replays', () => {
    const s = fixture(); const execution = s.controller.admitInput('turnA'); s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    const origin = s.context(1, { runtime: s.runtime, execution }); const plain = { type: 'final_output' as const, sessionId: s.ref.sessionId, turnId: 'turnA', content: 'answer', lastUuid: 'native-final' };
    const stored: OutputSnapshot = outputSnapshot(s.appId, { ...plain, sessionContract: origin });
    expect(stored.fingerprint).toBe(outputSnapshot(s.appId, plain).fingerprint); expect(stored.id).toBe(outputSnapshot(s.appId, plain).id);
    const carrier = new WorkerSessionEventScope(s.ref, { workerId: 'new-worker', generation: 2 }); const sent: any[] = [];
    const handoff = new UniversalOutputHandoff({ appId: s.appId, sessionId: s.ref.sessionId, token: 'token2', persist: vi.fn(), remove: vi.fn(), restore: () => [stored], send: output => sent.push(output), context: value => carrier.replayEnvelope(value), error: error => { throw error; } });
    handoff.start(); handoff.stop();
    expect(sent[0].sessionOutputOrigin.scope.execution).toEqual(execution); expect(sent[0].sessionContract.producer).toEqual(carrier.worker);
    expect(s.controller.gateway.admit('final_output', sent[0].sessionContract, carrier.worker, s.controller.outputOrigin(sent[0].sessionOutputOrigin)).kind).toBe('historical');
  });
  it('rebuilds a versioned result from persistent facts and retains the earlier snapshot', () => {
    const s = fixture(); const execution = s.controller.admitInput('turnA'); s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.store.apply(s.ref, { type: 'execution_terminal', execution, runtime: s.runtime, status: 'reconciling', evidence: 'observer_loss' });
    s.store.apply(s.ref, { type: 'execution_output', execution, output: { availability: 'available', content: 'partial', completeness: 'partial' } });
    const ref = { botId: s.appId, sessionId: s.ref.sessionId, turnId: 'turnA' };
    const first = new PersistentTurnResultStore(s.data).readContract(ref)!;
    const reopened = new SessionContractStore(s.data, s.appId); handles.push(reopened);
    reopened.apply(s.ref, { type: 'execution_terminal', execution, runtime: s.runtime, status: 'failed', evidence: 'native_terminal', errorCode: 'provider_failed' });
    const next = new PersistentTurnResultStore(s.data).readContract(ref)!;
    expect(next.execution).toMatchObject({ phase: 'failed', output: { content: 'partial', completeness: 'partial' } });
    expect(next.resultRevision).toBeGreaterThan(first.resultRevision); expect(first.execution.phase).toBe('reconciling');
    expect(new PersistentTurnResultStore(s.data).read(ref)).toMatchObject({ status: 'ready', result: { execution: { status: 'failed' }, output: { status: 'available', content: 'partial' } } });
  });
  it('advances result revision when the delivery journal changes without changing execution truth', () => {
    const s = fixture(); const execution = s.controller.admitInput('turnA'); s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.store.apply(s.ref, { type: 'execution_terminal', execution, runtime: s.runtime, status: 'succeeded', evidence: 'native_terminal' });
    const journal = new OutputDeliveryJournal(s.data, s.appId); handles.push(journal);
    const output = { type: 'final_output' as const, sessionId: s.ref.sessionId, turnId: 'turnA', content: 'answer', lastUuid: 'final1', sessionContract: s.context(1, { runtime: s.runtime, execution }) };
    const snapshot = outputSnapshot(s.appId, output); const record = journal.accept(snapshot, { kind: 'managed' });
    const reader = new PersistentTurnResultStore(s.data); const ref = { botId: s.appId, sessionId: s.ref.sessionId, turnId: 'turnA' };
    const first = reader.readContract(ref)!; expect(journal.claim(record.id, 'owner')).toBe(true);
    const next = reader.readContract(ref)!;
    expect(first.outputs[0].state).toBe('pending'); expect(next.outputs[0].state).toBe('processing');
    expect(next.execution.phase).toBe('succeeded'); expect(next.resultRevision).toBeGreaterThan(first.resultRevision);
  });
  it('admits a scoped internal output without publishing it as the execution answer', () => {
    const s = fixture();
    const execution = s.controller.admitInput('om_turn');
    s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    const internal = {
      type: 'final_output' as const, sessionId: s.ref.sessionId, turnId: 'om_turn', content: 'ROUTE: generic',
      lastUuid: 'internal', sessionContract: s.context(1, { runtime: s.runtime, execution }),
    };
    const admission = s.controller.ingest(internal, s.worker, undefined, { suppressOutputProjection: true });
    expect(admission.kind).toBe('current');
    expect(s.store.execution(s.ref, execution.executionId)?.output).toBeUndefined();
    expect(internal.content).toBe('ROUTE: generic');
    const realAnswer = { ...internal, lastUuid: 'answer', content: 'I am here.',
      sessionContract: s.context(2, { runtime: s.runtime, execution }) };
    expect(s.controller.ingest(realAnswer, s.worker).kind).toBe('current');
    expect(s.store.execution(s.ref, execution.executionId)?.output).toMatchObject({
      availability: 'available', content: 'I am here.', completeness: 'final',
    });
  });
  it.each(['restart', 'interrupt_turn', 'suspend', 'close_commit', 'raw_input', 'term_action', 'inject_command', 'session_ready', 'turn_idle'])('requires a frozen RuntimeRef for %s', type => {
    const s = fixture(); expect(admitSessionCommand(type, { version: 2, operationId: 'op' }, s.runtime, 'op').allowed).toBe(false);
  });
  it.each(['set_follow_up_reply', 'set_fold_background_updates', 'absorbed_reply_delivered'])('allows session-level receipt %s without a runtime command context', type => {
    // These messages reconcile config/output state; they do not control an
    // executor and are sent directly over the producing worker's IPC channel.
    expect(admitSessionCommand(type, undefined)).toEqual({ allowed: true });
  });
  it('keeps contract enforcement active even with a legacy environment switch', () => {
    vi.stubEnv('BOTMUX_SESSION_CONTRACT_V2', '0'); const s = fixture();
    const controller = controllerForSession(s.ds, true)!;
    expect(controller).toBeDefined(); expect(controller.ingest({ type: 'ready' }, s.worker).kind).toBe('reject');
  });
});

describe('codex_app_btw contract rejection receipts', () => {
  // A stale-runtime rejection happens inside dispatchDaemonMessage BEFORE the
  // codex_app_btw handler establishes its pending/timeout. The unified reject
  // branch must still emit a codex_app_btw_result so the Feishu user gets a
  // receipt instead of a silent no-response. Mirrors the two binding shapes:
  // the old runtime binding is still in the scope, or it has been retired.
  function btwRejectHarness(mode: 'old-binding-present' | 'old-binding-absent') {
    const ref = { appId: 'app', sessionId: 'session' };
    const worker = { workerId: 'worker', generation: 1 };
    const scope = new WorkerSessionEventScope(ref, worker);
    const oldRuntime = { runtimeId: 'runtime-old', epoch: 1 };
    const newRuntime = { runtimeId: 'runtime-new', epoch: 2 };
    if (mode === 'old-binding-present') {
      const oldBinding = scope.beginRuntime(undefined, 'same-process');
      scope.assign(oldBinding.bindingId, oldRuntime);
      const next = scope.beginRuntime(undefined, 'same-process');
      scope.assign(next.bindingId, newRuntime);
    } else {
      const next = scope.beginRuntime(undefined, 'same-process');
      scope.assign(next.bindingId, newRuntime);
    }
    const sent: any[] = [];
    const state: any = {
      workerSessionEventScope: scope,
      admitSessionCommand,
      log: vi.fn(),
      send: (message: any) => { sent.push(message); },
      handleContractDaemonMessage: vi.fn(),
      restoreFocusForDaemonMessage: () => {},
    };
    state.sendCodexAppBtwResult = loadWorkerFunction('sendCodexAppBtwResult', state);
    state.dispatchDaemonMessage = loadWorkerFunction<(msg: any) => void>('dispatchDaemonMessage', state);
    const message = {
      type: 'codex_app_btw',
      question: 'What is the label?',
      messageId: 'om_btw_contract_reject',
      nativeSessionId: 'native1',
      sessionCommand: { version: 2 as const, runtime: oldRuntime },
    };
    return { state, sent, message };
  }

  it.each(['old-binding-present', 'old-binding-absent'] as const)(
    'emits an unavailable btw receipt when the contract fence rejects a stale target (%s)',
    mode => {
      const h = btwRejectHarness(mode);
      h.state.dispatchDaemonMessage(h.message);
      expect(h.state.handleContractDaemonMessage).not.toHaveBeenCalled();
      expect(h.sent).toEqual([{
        type: 'codex_app_btw_result',
        messageId: 'om_btw_contract_reject',
        nativeSessionId: 'native1',
        question: 'What is the label?',
        reason: 'unavailable',
      }]);
    },
  );
});

describe('session_ready across a worker-local rebind', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

  it.each(['allow', 'retain', 'reject'] as const)('settles a scheduled input %s receipt after the runtime rebinds', async decision => {
    vi.useFakeTimers();
    try {
      const scope = new WorkerSessionEventScope({ appId: 'app', sessionId: 'session' }, { workerId: 'worker', generation: 1 });
      const old = scope.beginRuntime(undefined, 'same-process');
      const oldRuntime = { runtimeId: 'launcher', epoch: 1 };
      scope.assign(old.bindingId, oldRuntime);
      const state: Record<string, any> = {
        workerSessionEventScope: scope,
        scheduledInputReceipts: new Map(),
        admitSessionCommand,
        restoreFocusForDaemonMessage: () => {},
        log: vi.fn(),
        send: vi.fn(),
      };
      state.handleContractDaemonMessage = loadWorkerFunction('handleContractDaemonMessage', state);
      const dispatch = loadWorkerFunction<(msg: any) => void>('dispatchDaemonMessage', state);
      const request = loadWorkerFunction<(item: any) => Promise<string>>('requestScheduledInputAdmission', state);
      const result = request({ turnId: 'schedule:1234abcd:11111111-1111-4111-8111-111111111111', content: 'first prompt' });
      const requestId = state.send.mock.calls[0][0].requestId;
      const next = scope.beginRuntime(undefined, 'same-process');
      scope.assign(next.bindingId, { runtimeId: 'leaf', epoch: 2 });

      dispatch({ type: 'scheduled_input_admitted', requestId, decision,
        sessionCommand: { version: 2, runtime: oldRuntime } });
      expect(state.scheduledInputReceipts.size).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await result).toBe(decision);
      expect(state.log).not.toHaveBeenCalled();
      expect(state.scheduledInputReceipts.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  function readyHarness(providedScope?: WorkerSessionEventScope, providedRuntime?: { runtimeId: string; epoch: number }) {
    const scope = providedScope ?? new WorkerSessionEventScope({ appId: 'app', sessionId: 'session' }, { workerId: 'worker', generation: 1 });
    const oldRuntime = providedRuntime ?? { runtimeId: 'runtime-old', epoch: 1 };
    const old = scope.beginRuntime(undefined, 'same-process');
    scope.assign(old.bindingId, oldRuntime);
    const readyCalls: any[] = [];
    const state: Record<string, any> = {
      workerSessionEventScope: scope,
      deferredSessionReady: [],
      admitSessionCommand,
      log: vi.fn(),
      restoreFocusForDaemonMessage: () => {},
      currentBotmuxTurnId: undefined,
      pendingMessages: [],
      closeRequested: false,
      flushPending: vi.fn(),
      restoredObserverGrantWait: { decide: () => false },
      codexBridgeDrainAndMaybeEmit: vi.fn(),
    };
    state.deferSessionReadyUntilRuntimeAssigned = loadWorkerFunction('deferSessionReadyUntilRuntimeAssigned', state);
    state.takeDeferredSessionReady = loadWorkerFunction('takeDeferredSessionReady', state);
    state.replayDeferredSessionReady = loadWorkerFunction('replayDeferredSessionReady', state);
    const assigned = loadWorkerFunction<(msg: any) => void>('handleContractDaemonMessage', state);
    state.handleContractDaemonMessage = (msg: any) => {
      if (msg.type === 'runtime_contract_assigned' || msg.type === 'runtime_contract_physical_assigned') return assigned(msg);
      readyCalls.push(msg);
    };
    state.dispatchDaemonMessage = loadWorkerFunction('dispatchDaemonMessage', state);
    const clear = loadWorkerFunction<() => void>('clearDeferredSessionReady', state);
    cleanups.push(clear);
    return { scope, state, oldRuntime, readyCalls };
  }

  function replacement(h: ReturnType<typeof readyHarness>, physicalId = 'same-process') {
    const binding = h.scope.beginRuntime(undefined, physicalId);
    const runtime = { runtimeId: 'runtime-new', epoch: 2 };
    return { binding, runtime };
  }

  function readyMessage(runtime: { runtimeId: string; epoch: number }) {
    return { type: 'session_ready', source: 'clear', requestId: 'ready-request', sessionCommand: { version: 2 as const, runtime } };
  }

  function assign(h: ReturnType<typeof readyHarness>, bindingId: string, runtime: { runtimeId: string; epoch: number }) {
    h.state.handleContractDaemonMessage({ type: 'runtime_contract_assigned', bindingId, runtime, mayExecute: true });
  }

  it('admits immediately before the worker rebinds', () => {
    const h = readyHarness();
    h.state.dispatchDaemonMessage(readyMessage(h.oldRuntime));
    expect(h.readyCalls.map(msg => msg.sessionCommand.runtime)).toEqual([h.oldRuntime]);
    expect(h.state.deferredSessionReady).toHaveLength(0);
  });

  it('defers a stale target until assignment, then replays it under the proven new runtime', () => {
    const h = readyHarness();
    const next = replacement(h);
    h.state.dispatchDaemonMessage(readyMessage(h.oldRuntime));
    expect(h.readyCalls).toHaveLength(0);
    expect(h.state.deferredSessionReady).toHaveLength(1);

    assign(h, next.binding.bindingId, next.runtime);
    expect(h.state.deferredSessionReady).toHaveLength(0);
    expect(h.readyCalls.map(msg => msg.sessionCommand.runtime)).toEqual([next.runtime]);
  });

  it('does not replay a deferred hook into a different physical process', () => {
    vi.useFakeTimers();
    const h = readyHarness();
    const next = replacement(h, 'different-process');
    h.state.dispatchDaemonMessage(readyMessage(h.oldRuntime));
    assign(h, next.binding.bindingId, next.runtime);
    expect(h.readyCalls).toHaveLength(0);
    expect(h.state.deferredSessionReady).toHaveLength(1);

    vi.advanceTimersByTime(5_001);
    expect(h.state.deferredSessionReady).toHaveLength(0);
    expect(h.readyCalls).toHaveLength(0);
  });

  it('expires a deferred hook when no runtime assignment arrives', () => {
    vi.useFakeTimers();
    const h = readyHarness();
    const next = replacement(h);
    h.state.dispatchDaemonMessage(readyMessage(h.oldRuntime));
    expect(h.state.deferredSessionReady).toHaveLength(1);
    vi.advanceTimersByTime(5_001);
    expect(h.state.deferredSessionReady).toHaveLength(0);

    assign(h, next.binding.bindingId, next.runtime);
    expect(h.readyCalls).toHaveLength(0);
  });

  it('discards held readiness when a different physical CLI replaces the pending one', async () => {
    vi.useFakeTimers();
    const h = readyHarness(); const next = replacement(h);
    h.state.dispatchDaemonMessage(readyMessage(h.oldRuntime));
    await h.state.handleContractDaemonMessage({ type: 'runtime_contract_assigned', bindingId: next.binding.bindingId,
      runtime: next.runtime, mayExecute: true, physicalOnly: true });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(h.state.deferredSessionReady).toHaveLength(1);
    const fresh = replacement(h, 'different-process');
    assign(h, fresh.binding.bindingId, fresh.runtime);
    expect(h.state.deferredSessionReady).toEqual([]);
    expect(h.readyCalls).toEqual([]);
  });

  it.each([false, true])('retires a confirmed suspended runtime even if another control starts (cancel: %s)', async cancel => {
    const s = fixture(); const host = nativeSessionHandler(s, 'claude-code');
    const execution = s.controller.admitInput('suspended-turn');
    s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.store.apply(s.ref, { type: 'execution_phase', execution, runtime: s.runtime, phase: 'accepted' });
    const suspend = s.controller.beginControl('suspend').operation;
    s.controller.controlStarted(suspend.operationId); s.controller.controlResult(suspend.operationId, 'confirmed');
    if (cancel) {
      const operation = s.controller.beginControl('cancel', undefined, execution).operation;
      s.controller.controlStarted(operation.operationId);
    }
    await host.handle({ type: 'runtime_binding', bindingId: 'binding-old',
      identity: { backend: 'tmux', physicalId: '111:start1', nativeSessionId: 'native1', proof: 'process_start' },
      sessionContract: { ...s.context(1), bindingId: 'binding-old' } });
    expect(host.env.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'runtime_contract_assigned', bindingId: 'binding-old', runtime: s.runtime, mayExecute: false,
    }));
    expect(host.env.worker.send.mock.calls.some(([message]: any[]) => message.type === 'runtime_contract_physical_assigned')).toBe(false);
    expect(s.store.read(s.ref)?.lifecycle).toBe('suspended');
  });

  it('does not carry held readiness through confirmed suspend and cold resume', async () => {
    vi.useFakeTimers();
    const s = fixture(); const h = readyHarness(new WorkerSessionEventScope(s.ref, s.worker), s.runtime);
    const next = replacement(h);
    h.state.dispatchDaemonMessage(readyMessage(s.runtime));
    await h.state.handleContractDaemonMessage({ type: 'runtime_contract_assigned', bindingId: next.binding.bindingId,
      runtime: next.runtime, mayExecute: true, physicalOnly: true });
    const suspend = s.controller.beginControl('suspend').operation;
    s.controller.controlStarted(suspend.operationId); s.controller.controlResult(suspend.operationId, 'confirmed');
    await vi.advanceTimersByTimeAsync(8_000);
    expect(s.store.read(s.ref)?.lifecycle).toBe('suspended');
    expect(h.readyCalls).toEqual([]);
    loadWorkerFunction<() => void>('clearDeferredSessionReady', h.state)();
    s.controller.workerLost(s.worker);
    const resume = s.controller.prepareResume()!;
    const worker = s.controller.bindWorker(2).worker;
    const runtime = s.controller.reserveBinding('resumed', worker);
    s.controller.bindRuntime('resumed', worker, { backend: 'tmux', physicalId: '333:start3',
      proof: 'process_start', nativeSessionId: 'native1' }, resume);
    s.controller.controlResult(resume, 'confirmed', runtime);
    expect(s.store.read(s.ref)?.lifecycle).toBe('active');
    expect(runtime).not.toEqual(s.runtime);
    expect(h.state.deferredSessionReady).toEqual([]);
    expect(h.readyCalls).toEqual([]);
  });

  it.each(['cancel', 'suspend'] as const)('keeps deferred and new readiness gated through a long %s checkpoint and rejection', async kind => {
    vi.useFakeTimers();
    const s = fixture();
    const h = readyHarness(new WorkerSessionEventScope(s.ref, s.worker), s.runtime);
    const next = replacement(h);
    const runtime = s.controller.reserveBinding(next.binding.bindingId, s.worker);
    const identity = { backend: 'tmux', physicalId: '222:start2', proof: 'process_start' as const, nativeSessionId: 'native1' };
    h.state.dispatchDaemonMessage(readyMessage(s.runtime));
    const execution = s.controller.admitInput('control-target');
    s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.store.apply(s.ref, { type: 'execution_phase', execution, runtime: s.runtime, phase: 'accepted' });
    const host = nativeSessionHandler(s, 'codex');
    host.env.handleWorkerMessage = host.handle;
    const deliveries: Promise<void>[] = [];
    host.env.worker.send.mockImplementation((message: any) => {
      if (message.type === 'runtime_contract_assigned' || message.type === 'runtime_contract_physical_assigned') {
        deliveries.push(Promise.resolve(h.state.dispatchDaemonMessage(message)));
      }
    });
    let release!: () => void;
    const flush = vi.spyOn(s.controller, 'flushPrimary').mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    cleanups.push(() => flush.mockRestore());
    const registration = { type: 'runtime_binding', bindingId: next.binding.bindingId, identity, continuesBindingId: 'binding-old',
      sessionContract: { ...s.context(1, { runtime }), bindingId: next.binding.bindingId } };
    const pending = host.handle(registration);
    await vi.advanceTimersByTimeAsync(0);
    const operation = s.controller.beginControl(kind, undefined, kind === 'cancel' ? execution : undefined).operation;
    s.controller.controlStarted(operation.operationId);
    release(); await pending; await Promise.all(deliveries.splice(0));
    expect(host.env.worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'runtime_contract_physical_assigned' }));
    expect(h.scope.canSubmit('new-input')).toBe(false);
    h.state.dispatchDaemonMessage({ ...readyMessage(runtime), requestId: 'new-ready' });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(h.readyCalls).toEqual([]);
    expect(h.state.deferredSessionReady).toHaveLength(2);
    s.controller.controlResult(operation.operationId, 'rejected');
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
    await Promise.all(deliveries.splice(0));
    expect(h.readyCalls.map(message => message.sessionCommand.runtime)).toEqual([runtime, runtime]);
    expect(h.state.deferredSessionReady).toEqual([]);
    expect(h.scope.canSubmit('new-input')).toBe(true);
  });
});
