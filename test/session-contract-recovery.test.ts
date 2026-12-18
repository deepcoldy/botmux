import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { RestoredObserverGrantWait } from '../src/services/restored-observer-grant-wait.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { sameWorker, type WorkerRef } from '../src/services/session-contract.js';
import { RestartCoordinator, prepareWorkerStartWithRestartReconciliation } from '../src/core/restart-coordinator.js';
import { decideAutoRestart } from '../src/core/restart-policy.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolClosure, loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import type { DaemonSession } from '../src/core/types.js';
import { freezeRuntimeHostEnv } from '../src/core/agent-runtime.js';

const directories: string[] = [];
const handles: Array<{ close(): void }> = [];
const identity = { backend: 'tmux', physicalId: '111:start1', nativeSessionId: 'native-1', proof: 'process_start' as const };
function fixture() {
  const data = mkdtempSync(join(tmpdir(), 'contract-recovery-')); directories.push(data);
  vi.stubEnv('SESSION_DATA_DIR', data);
  const appId = 'cli_recovery_test'; const ref = { appId, sessionId: 'session-recovery' };
  const store = new SessionContractStore(data, appId); handles.push(store);
  const ds = { larkAppId: appId, chatId: 'oc_test', session: { sessionId: ref.sessionId, larkAppId: appId, status: 'active' }, cliReadyGeneration: 0 } as DaemonSession;
  const controller = new SessionController(ds, store); const worker = controller.bindWorker(1).worker;
  const runtime = controller.reserveBinding('binding-current', worker);
  controller.bindRuntime('binding-current', worker, identity);
  const context = (sequence: number, scope: any = { runtime }, producer: WorkerRef = worker) => ({ version: 2 as const, session: ref, producer, eventId: `${producer.workerId}:${sequence}`, sequence, scope });
  controller.ingest({ type: 'ready', sessionContract: context(1, {}) }, worker);
  controller.ingest({ type: 'prompt_ready', sessionContract: context(2) }, worker);
  return { data, appId, ref, store, ds, controller, worker, runtime, context };
}
function rows(store: SessionContractStore, sql: string): number {
  const db = openDatabaseSyncOrThrow(store.filename); handles.push(db);
  return Number((db.prepare(sql).get() as { count: number }).count);
}
function inputScope(controller: SessionController) {
  return {
    controllerForSession: () => controller,
    cancelDeploymentContinuation: vi.fn(), sessionStore: { updateDeploymentContinuation: vi.fn() },
    deploymentContinuationAuthority: () => undefined,
    getBot: () => ({ config: {} }), sessionCliId: () => 'claude-code', codexCapacityRecoveryCli: () => false,
    cancelOrdinaryRecoveryForUserInput: vi.fn(), cancelOrdinaryTurnRecoveryForStop: vi.fn(),
    withTurnCaller: (_ds: unknown, message: unknown) => message, bufferTransferInput: () => false,
    afterWorkerIpcBootstrap: (_worker: unknown, send: () => void) => { send(); return true; },
  };
}
function restartHarness(s: ReturnType<typeof fixture>, opts: {
  deferredBootstrap?: boolean;
  workerless?: boolean;
  primary?: boolean;
  onForkWorker?: (restartAttemptId?: string) => void;
} = {}) {
  const worker = { killed: false, send: vi.fn((_message: any) => true) };
  if (opts.workerless) s.ds.worker = null;
  else s.ds.worker = worker as any;
  let deferredDispatch: (() => void) | undefined;
  const restartAborted = vi.fn();
  const forkWorker = vi.fn((_ds: DaemonSession, _prompt: string, options: { restartAttemptId?: string }) => {
    opts.onForkWorker?.(options.restartAttemptId);
    return true;
  });
  const scope: any = { RestartCoordinator, findActiveBySessionId: () => s.ds, controllerForSession: () => s.controller,
    isSessionTransferring: () => false, sessionContractPrimary: () => opts.primary ? {} : false, isSessionRestartInFlight: () => false,
    isSessionLaunchModelBlockedError: () => false,
    callbacks: { onSessionRestartAborted: restartAborted, sessionReply: vi.fn(async () => undefined), getSessionWorkingDir: () => '/tmp' },
    // The restart dispatch now orders behind the IPC-bootstrap FIFO. Default to
    // synchronous dispatch; the deferred mode captures the flush callback so a
    // test can exercise a send throw that happens later outside execute()'s stack.
    afterWorkerIpcBootstrap: (_worker: unknown, send: () => void) => {
      if (opts.deferredBootstrap) { deferredDispatch = send; return true; }
      send(); return true;
    },
    topicEffortRestartReadiness: new Map(), restartIpcReason: () => ({}), restartSessionEnvFields: () => ({}),
    latestModelForRespawn: () => undefined, latestTraexAutoModelForRespawn: () => undefined,
    latestCodexRpcInputForRespawn: () => undefined, latestLarkToolBindingForRespawn: () => undefined, latestReplyDeliveryForRespawn: () => undefined,
    latestQoderPermissionModeForRespawn: () => undefined, latestDisableCliBypassForRespawn: () => undefined,
    latestTriggerUserAuthForRespawn: () => undefined,
    latestPinEffortForRespawn: () => ({}), latestLaunchCommandsForRespawn: () => ({}), latestClaudeAdvisorForRespawn: () => ({}),
    destroyLivePaneBeforeRestart: vi.fn(), existsSync, forkWorker, logger: { warn: vi.fn(), info: vi.fn() }, tag: () => 'test' };
  scope.restartCoordinator = loadWorkerPoolClosure('restartCoordinator', scope);
  const restart = loadWorkerPoolFunction<(ds: DaemonSession, observer: any) => { attemptId: string; joined: boolean }>('requestSessionRestart', scope);
  const restartIpc = () => worker.send.mock.calls.map(([message]) => message).filter(message => message?.type === 'restart').map(message => message.attemptId);
  return { worker, coordinator: scope.restartCoordinator as RestartCoordinator, restart, restartIpc, restartAborted, forkWorker, flushBootstrap: () => deferredDispatch?.(true) };
}
/** Real worker spawnCli/receipt handlers wired to the real host handler. */
function workerHostPair(s: ReturnType<typeof fixture>, spawnCliBody: () => Promise<void> = vi.fn(async () => {})) {
  const workerScope = new WorkerSessionEventScope(s.ref, s.worker);
  const previous = workerScope.beginRuntime(); workerScope.assign(previous.bindingId, s.runtime);
  workerScope.envelope(); workerScope.envelope(); // the fixture's ready/prompt_ready used sequences 1 and 2
  const pending: Promise<void>[] = [];
  const env: any = { workerSessionEventScope: workerScope, pendingRuntimeReservations: new Map(),
    activeRestartAttemptId: undefined, closeRequested: false, initialInputOwnershipPending: false,
    spawnCliBody, publishRuntimeContract: vi.fn(), CliSpawnSupersededError: class extends Error {} };
  const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', env);
  const receive = loadWorkerFunction<(message: any) => Promise<void>>('handleContractDaemonMessage', env);
  const worker = { send: vi.fn((message: any) => { void receive(message); return true; }) }; s.ds.worker = worker as any;
  const legacy = vi.fn();
  const hostScope: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
    logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: legacy };
  const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', hostScope); hostScope.handleWorkerMessage = host;
  env.send = (message: any) => { pending.push(host(metadata(message))); };
  const drain = async () => { for (let settled = 0; settled < pending.length;) { const batch = pending.slice(settled); settled = pending.length; await Promise.all(batch); } };
  const spawn = loadWorkerFunction<(cfg: any) => Promise<void>>('spawnCli', env);
  return { workerScope, previous, worker, legacy, host, metadata, drain, spawn, env };
}
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const handle of handles.splice(0)) try { handle.close(); } catch { /* already closed */ }
  for (const data of directories.splice(0)) rmSync(data, { recursive: true, force: true });
});

describe('user input during control operations', () => {
  it('rolls back a half-written enrichment and retries it after reopening the database', async () => {
    vi.useFakeTimers();
    const s = fixture();
    const restart = s.controller.beginControl('restart').operation; s.controller.controlStarted(restart.operationId);
    const runtime = s.controller.reserveBinding('replacement', s.worker);
    const bare = { backend: 'tmux', physicalId: '222:replacement', proof: 'process_start' as const };
    s.controller.bindRuntime('replacement', s.worker, bare, restart.operationId);
    s.controller.controlResult(restart.operationId, 'confirmed', runtime);
    const original = s.store.bindRuntime.bind(s.store);
    const failedWrite = vi.spyOn(s.store, 'bindRuntime').mockImplementationOnce((...args) => {
      original(...args); throw new Error('write_after_binding_failed');
    });
    setTimeout(() => expect(() => s.controller.bindRuntime('replacement', s.worker,
      { ...bare, nativeSessionId: 'replacement-native' }, restart.operationId)).toThrow('write_after_binding_failed'), 10);
    await vi.advanceTimersByTimeAsync(10); failedWrite.mockRestore();
    expect(s.store.runtime(s.ref)?.identity?.nativeSessionId).toBeUndefined();
    const restoredSession = { ...s.ds, session: structuredClone(s.ds.session) } as DaemonSession;
    s.store.close();
    const reopened = new SessionContractStore(s.data, s.appId); handles.push(reopened);
    const controller = new SessionController(restoredSession, reopened);
    const rebound = controller.bindRuntime('replacement', s.worker, { ...bare, nativeSessionId: 'replacement-native' }, restart.operationId);
    expect(rebound).toMatchObject({ ref: runtime, phase: 'starting', identity: { nativeSessionId: 'replacement-native' } });
    expect(reopened.read(s.ref)?.activeOperationId).toBeUndefined();
  });

  it.each(['cancel', 'suspend'] as const)('keeps the live runtime ready when a late restart enrichment overlaps a newer %s', async kind => {
    vi.useFakeTimers();
    const s = fixture();
    const restart = s.controller.beginControl('restart').operation; s.controller.controlStarted(restart.operationId);
    const runtime = s.controller.reserveBinding('replacement', s.worker);
    const bare = { backend: 'tmux', physicalId: '222:replacement', proof: 'process_start' as const };
    s.controller.bindRuntime('replacement', s.worker, bare, restart.operationId);
    s.controller.controlResult(restart.operationId, 'confirmed', runtime);
    s.controller.ingest({ type: 'prompt_ready', sessionContract: s.context(3, { runtime }) }, s.worker);
    const execution = s.controller.admitInput('turn-cancel'); s.store.bindQueuedExecution(s.ref, execution, runtime);
    const cancel = s.controller.beginControl(kind, undefined, kind === 'cancel' ? execution : undefined).operation; s.controller.controlStarted(cancel.operationId);
    setTimeout(() => s.controller.bindRuntime('replacement', s.worker, { ...bare, nativeSessionId: 'replacement-native' }, restart.operationId), 10);
    await vi.advanceTimersByTimeAsync(10);
    s.controller.controlResult(cancel.operationId, 'rejected', undefined, 'no_effect');
    expect(s.store.read(s.ref)).toMatchObject({ lifecycle: 'active', activeRuntime: runtime });
    expect(s.store.runtime(s.ref)?.phase).toBe('ready');
    expect(s.ds.cliReady).toBe(true);
  });

  it.each(['early', 'late', 'reopened'] as const)('keeps the replacement live when native identity is enriched %s', timing => {
    const s = fixture();
    const { operation } = s.controller.beginControl('restart'); s.controller.controlStarted(operation.operationId);
    const runtime = s.controller.reserveBinding('replacement', s.worker);
    const bare = { backend: 'tmux', physicalId: '222:replacement', proof: 'process_start' as const };
    s.controller.bindRuntime('replacement', s.worker, bare, operation.operationId);
    if (timing !== 'early') s.controller.controlResult(operation.operationId, 'confirmed', runtime);
    let controller = s.controller;
    if (timing === 'reopened') {
      s.ds = { ...s.ds, session: structuredClone(s.ds.session) };
      s.store.close();
      const reopened = new SessionContractStore(s.data, s.appId); handles.push(reopened);
      controller = new SessionController(s.ds, reopened);
    }
    const bound = controller.bindRuntime('replacement', s.worker, { ...bare, nativeSessionId: 'replacement-native' }, operation.operationId);
    expect(bound.ref).toEqual(runtime);
    expect(bound.phase).toBe('starting');
    if (timing === 'early') controller.controlResult(operation.operationId, 'confirmed', runtime);
    expect(controller.ingest({ type: 'prompt_ready', sessionContract: s.context(3, { runtime }) }, s.worker).kind).toBe('current');
    expect(s.ds.cliReady).toBe(true);
    expect(controller.acceptsUserInput()).toBe(true);
    const execution = controller.admitInput('follow-up');
    expect(controller.store.bindQueuedExecution(s.ref, execution, runtime)?.runtime).toEqual(runtime);
  });

  it('does not let a late enrichment bypass a new close or change the physical process', () => {
    const s = fixture();
    const { operation } = s.controller.beginControl('restart'); s.controller.controlStarted(operation.operationId);
    const runtime = s.controller.reserveBinding('replacement', s.worker);
    const bare = { backend: 'tmux', physicalId: '222:replacement', proof: 'process_start' as const };
    s.controller.bindRuntime('replacement', s.worker, bare, operation.operationId);
    s.controller.controlResult(operation.operationId, 'confirmed', runtime);
    expect(() => s.controller.bindRuntime('replacement', s.worker, { ...bare, physicalId: '333:other' }, operation.operationId)).toThrow('runtime_identity_changed');
    s.controller.beginControl('close');
    // Same-executor enrichment completes the identity without retiring the
    // runtime, but the closing lifecycle still owns the control fence.
    const before = s.store.runtime(s.ref, runtime.runtimeId)!;
    const bound = s.controller.bindRuntime('replacement', s.worker, { ...bare, nativeSessionId: 'replacement-native' }, operation.operationId);
    expect(bound.phase).toBe(before.phase);
    expect(bound.phase).not.toBe('retiring');
    expect(s.store.read(s.ref)?.activeRuntime).toEqual(runtime);
    expect(s.controller.acceptsUserInput()).toBe(false);
    // Once the close settles, the session stays closed and keeps refusing input;
    // the reducer-level closed fence for a later binding is pinned separately in
    // session-contract.test.ts's reducer fence cases.
    const close = s.store.read(s.ref)?.activeOperationId!;
    s.controller.controlResult(close, 'confirmed');
    expect(s.store.read(s.ref)?.lifecycle).toBe('closed');
    expect(s.controller.acceptsUserInput()).toBe(false);
  });

  const cases: Array<[string, (s: ReturnType<typeof fixture>) => void]> = [
    ['a restart is applying', s => { const { operation } = s.controller.beginControl('restart'); s.controller.controlStarted(operation.operationId); }],
    ['a restart outcome is uncertain', s => {
      const { operation } = s.controller.beginControl('restart'); s.controller.controlStarted(operation.operationId);
      s.controller.controlResult(operation.operationId, 'uncertain');
    }],
    ['a suspended session is resuming', s => {
      const { operation } = s.controller.beginControl('suspend'); s.controller.controlStarted(operation.operationId);
      s.controller.controlResult(operation.operationId, 'confirmed'); s.controller.prepareResume(); s.controller.bindWorker(2);
    }],
    ['a suspend could not be verified', s => {
      const { operation } = s.controller.beginControl('suspend'); s.controller.controlStarted(operation.operationId);
      s.controller.controlResult(operation.operationId, 'uncertain', undefined, 'suspend_backing_not_proven');
    }],
    ['a cancel is in flight', s => {
      const execution = s.controller.admitInput('turn-running');
      const { operation } = s.controller.beginControl('cancel', undefined, execution); s.controller.controlStarted(operation.operationId);
    }],
  ];
  it.each(cases)('forwards the message and Stop to the live worker while %s', (_name, setup) => {
    const s = fixture(); setup(s);
    const worker = { killed: false, send: vi.fn((_message: any) => true) }; s.ds.worker = worker as any;
    const send = loadWorkerPoolFunction<(ds: DaemonSession, message: any) => boolean>('sendWorkerSessionInput', inputScope(s.controller));
    expect(send(s.ds, { type: 'message', content: 'follow-up', turnId: 'om_follow_up' })).toBe(true);
    expect(send(s.ds, { type: 'term_action', key: 'ctrlc' })).toBe(true);
    expect(worker.send.mock.calls.map(([message]) => message.type)).toEqual(['message', 'term_action']);
    expect(s.store.executions(s.ref, 'om_follow_up')).toHaveLength(1);
  });
  it('still refuses input to a session that is closing', () => {
    const s = fixture(); s.controller.beginControl('close');
    const worker = { killed: false, send: vi.fn() }; s.ds.worker = worker as any;
    const send = loadWorkerPoolFunction<(ds: DaemonSession, message: any) => boolean>('sendWorkerSessionInput', inputScope(s.controller));
    expect(send(s.ds, { type: 'message', content: 'late', turnId: 'om_late' })).toBe(false);
    expect(worker.send).not.toHaveBeenCalled();
  });
});

describe('restart outcomes', () => {
  it('settles a worker-reported restart failure so the next restart sends a new attempt', async () => {
    const s = fixture(); const h = restartHarness(s);
    try {
      const notify = vi.fn();
      const first = h.restart(s.ds, { source: 'slash', notify });
      s.controller.ingest({ type: 'restart_result', attemptId: first.attemptId, status: 'failed', category: 'spawn_failed', sessionContract: s.context(3, { operationId: first.attemptId }) }, s.worker);
      h.coordinator.resolve(s.ds.session.sessionId, first.attemptId, 'failed');
      await vi.waitFor(() => expect(notify.mock.calls.map(([status]) => status)).toEqual(['in_progress', 'failed']));
      expect(s.controller.operation(first.attemptId)).toMatchObject({ phase: 'rejected', error: 'spawn_failed' });
      expect(s.store.read(s.ref)!.lifecycle).toBe('active');
      expect(s.store.read(s.ref)!.activeOperationId).toBeUndefined();
      const retry = h.restart(s.ds, { source: 'slash', notify: vi.fn() });
      expect(retry.joined).toBe(false);
      expect(h.restartIpc()).toEqual([first.attemptId, retry.attemptId]);
    } finally { h.coordinator.reset(); }
  });
  it('settles a failure the coordinator learns before any contract receipt', () => {
    const s = fixture(); const h = restartHarness(s);
    try {
      const first = h.restart(s.ds, { source: 'slash', notify: vi.fn() });
      h.coordinator.resolve(s.ds.session.sessionId, first.attemptId, 'failed');
      expect(s.controller.operation(first.attemptId)?.phase).toBe('rejected');
      expect(s.store.read(s.ref)!.activeOperationId).toBeUndefined();
      const retry = h.restart(s.ds, { source: 'slash', notify: vi.fn() });
      expect(retry.joined).toBe(false);
      expect(h.restartIpc()).toEqual([first.attemptId, retry.attemptId]);
    } finally { h.coordinator.reset(); }
  });
  it('settles a send throw that happens later in the bootstrap flush, so the next restart is not joined', () => {
    const s = fixture(); const h = restartHarness(s, { deferredBootstrap: true });
    try {
      // The old CLI was healthy/ready before the restart-begin clears them.
      s.ds.workerReady = true; s.ds.cliReady = true;
      const first = h.restart(s.ds, { source: 'slash', notify: vi.fn() });
      // The restart is queued, not sent yet; readiness was optimistically cleared.
      expect(h.restartIpc()).toEqual([]);
      expect(s.ds.workerReady).toBe(false);
      h.worker.send.mockImplementationOnce(() => { throw new Error('channel closed'); });
      // The queued dispatch runs outside execute()'s stack (as the FIFO flush does).
      expect(() => h.flushBootstrap()).not.toThrow();
      // The failed send was still attempted/recorded; coordinator settled failed.
      expect(h.restartIpc()).toEqual([first.attemptId]);
      // The deferred failure runs the SAME readiness/abort reconciliation as sync.
      expect(s.ds.workerReady).toBe(true);
      expect(s.ds.cliReady).toBe(true);
      expect(h.restartAborted).toHaveBeenCalledTimes(1);
      expect(h.restartAborted.mock.calls[0]?.[1]?.error?.message).toBe('channel closed');
      // A retry is not joined to the dead attempt and gets a fresh id.
      const retry = h.restart(s.ds, { source: 'slash', notify: vi.fn() });
      expect(retry.joined).toBe(false);
      expect(retry.attemptId).not.toBe(first.attemptId);
      // Flush the retry's queued dispatch; it sends the new attempt.
      h.flushBootstrap();
      expect(h.restartIpc()).toEqual([first.attemptId, retry.attemptId]);
    } finally { h.coordinator.reset(); }
  });
  it('settles a worker-reported failure from the receipt alone when no attempt is held in memory', () => {
    const s = fixture(); const { operation } = s.controller.beginControl('restart'); s.controller.controlStarted(operation.operationId);
    s.controller.ingest({ type: 'restart_result', attemptId: operation.operationId, status: 'failed', category: 'runner_exited', sessionContract: s.context(3, { operationId: operation.operationId }) }, s.worker);
    expect(s.controller.operation(operation.operationId)?.phase).toBe('rejected');
    expect(s.controller.beginControl('restart').joined).toBe(false);
  });
  it('keeps a timed-out restart joinable and settles it from the late receipt', async () => {
    vi.useFakeTimers(); const s = fixture(); const h = restartHarness(s);
    try {
      const first = h.restart(s.ds, { source: 'cli_crash', notify: vi.fn() });
      await vi.advanceTimersByTimeAsync(40_001);
      expect(s.controller.operation()).toMatchObject({ operationId: first.attemptId, phase: 'uncertain' });
      const joinedNotify = vi.fn();
      expect(h.restart(s.ds, { source: 'slash', notify: joinedNotify })).toEqual({ attemptId: first.attemptId, joined: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.restartIpc()).toEqual([first.attemptId]);
      expect(s.controller.operation()).toMatchObject({ operationId: first.attemptId, phase: 'uncertain' });
      const replacement = s.controller.reserveBinding('replacement', s.worker);
      s.controller.bindRuntime('replacement', s.worker, { ...identity, physicalId: '222:start2' }, first.attemptId);
      s.controller.ingest({ type: 'restart_result', attemptId: first.attemptId, status: 'succeeded', category: 'prompt_ready',
        sessionContract: { ...s.context(3, { operationId: first.attemptId }), bindingId: 'replacement' } }, s.worker);
      h.coordinator.resolve(s.ds.session.sessionId, first.attemptId, 'succeeded');
      await vi.advanceTimersByTimeAsync(0);
      expect(joinedNotify.mock.calls.map(([status]) => status)).toEqual(['timed_out', 'succeeded']);
      expect(s.controller.operation(first.attemptId)?.phase).toBe('confirmed');
      expect(s.store.read(s.ref)).toMatchObject({ activeRuntime: replacement, lifecycle: 'active' });
      expect(s.store.read(s.ref)!.activeOperationId).toBeUndefined();
      const next = h.restart(s.ds, { source: 'slash', notify: vi.fn() });
      expect(next.joined).toBe(false);
      expect(h.restartIpc()).toEqual([first.attemptId, next.attemptId]);
    } finally { h.coordinator.reset(); }
  });
  it.each(['suspend', 'cancel'] as const)('lets a new worker start over an unverified %s instead of refusing its first runtime', async kind => {
    const s = fixture(); const execution = kind === 'cancel' ? s.controller.admitInput('turn-cancelled') : undefined;
    const old = s.controller.beginControl(kind, undefined, execution).operation; s.controller.controlStarted(old.operationId);
    s.controller.controlResult(old.operationId, 'uncertain');
    const attempt = s.controller.prepareWorkerStart();
    expect(s.controller.operation()).toMatchObject({ operationId: attempt, kind: 'restart' });
    const next = s.controller.bindWorker(2).worker;
    const workerScope = new WorkerSessionEventScope(s.ref, next); const binding = workerScope.beginRuntime(attempt);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: workerScope });
    const worker = { send: vi.fn() }; s.ds.worker = worker as any;
    const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', { sessionController: s.controller, contractWorker: next, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: vi.fn() });
    await host(workerScope.run(binding, () => metadata({ type: 'runtime_binding_started', bindingId: binding.bindingId, operationId: attempt })));
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'runtime_contract_reserved', bindingId: binding.bindingId, mayStart: true }));
    expect(s.controller.operation(old.operationId)).toMatchObject({ phase: 'uncertain', error: 'superseded_by_restart' });
  });
  function suspendedFixture() {
    const s = fixture();
    const suspend = s.controller.beginControl('suspend').operation; s.controller.controlStarted(suspend.operationId);
    s.controller.controlResult(suspend.operationId, 'confirmed');
    return s;
  }
  /** A restart that started on a suspended session and timed out leaves
   * `lifecycle: suspended` with an uncertain restart as the active operation. */
  function uncertainRestartOnSuspended(phase: 'uncertain' | 'applying' = 'uncertain') {
    const s = suspendedFixture();
    const restart = s.controller.beginControl('restart').operation; s.controller.controlStarted(restart.operationId);
    if (phase === 'uncertain') s.controller.controlResult(restart.operationId, 'uncertain');
    expect(s.store.read(s.ref)).toMatchObject({ lifecycle: 'suspended', activeOperationId: restart.operationId });
    return { s, restart };
  }
  async function restartWorkerlessAcrossTimeout(
    s: ReturnType<typeof fixture>,
    onWorker: (h: ReturnType<typeof restartHarness>, requested?: string) => void,
  ) {
    let releasePrimary!: () => void;
    const primaryGate = new Promise<void>(resolve => { releasePrimary = resolve; });
    vi.spyOn(s.controller, 'flushPrimary').mockReturnValue(primaryGate);
    const h = restartHarness(s, { workerless: true, primary: true, onForkWorker: requested => onWorker(h, requested) });
    const notify = vi.fn();
    const first = h.restart(s.ds, { source: 'cli_crash', notify });
    expect(h.forkWorker).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(40_001);
    expect(s.controller.operation(first.attemptId)).toMatchObject({ kind: 'restart', phase: 'uncertain' });
    releasePrimary();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(h.forkWorker).toHaveBeenCalledOnce();
    return { h, first, notify };
  }
  it('binds a delayed requested restart to its superseding resume after the 40s timeout', async () => {
    vi.useFakeTimers();
    const s = suspendedFixture();
    let attempt: string | undefined;
    let boundPhase: string | undefined;
    const { h, first, notify } = await restartWorkerlessAcrossTimeout(s, (h, requested) => {
      attempt = prepareWorkerStartWithRestartReconciliation(s.ref.sessionId, h.coordinator, s.controller, requested);
      const next = s.controller.bindWorker(2).worker;
      s.controller.reserveBinding('delayed-requested-restart', next);
      boundPhase = s.controller.bindRuntime('delayed-requested-restart', next, identity, attempt).phase;
    });
    try {
      expect(attempt).not.toBe(first.attemptId);
      expect(s.controller.operation()).toMatchObject({ operationId: attempt, kind: 'resume', phase: 'applying' });
      expect(s.controller.operation(first.attemptId)).toMatchObject({ kind: 'restart', error: 'superseded_by_resume' });
      expect(boundPhase).toBe('starting');
      expect(h.coordinator.activeAttemptId(s.ref.sessionId)).toBeUndefined();
      expect(notify.mock.calls.map(([status]) => status)).toEqual(['in_progress', 'timed_out', 'cancelled']);
    } finally { h.coordinator.reset(); }
  });
  it('starts a fresh restart after a same-daemon resume retires the timed-out attempt', async () => {
    vi.useFakeTimers();
    const s = suspendedFixture();
    let resumeId: string | undefined;
    let firstWorker = true;
    const { h, first } = await restartWorkerlessAcrossTimeout(s, (h, requested) => {
      if (!firstWorker) return;
      firstWorker = false;
      resumeId = prepareWorkerStartWithRestartReconciliation(s.ref.sessionId, h.coordinator, s.controller, requested);
    });
    try {
      expect(s.controller.operation()).toMatchObject({ operationId: resumeId, kind: 'resume' });
      s.controller.controlResult(resumeId!, 'confirmed');
      expect(s.store.read(s.ref)?.lifecycle).toBe('active');
      expect(s.store.read(s.ref)?.activeOperationId).toBeUndefined();
      expect(h.coordinator.activeAttemptId(s.ref.sessionId)).toBeUndefined();

      const second = h.restart(s.ds, { source: 'slash', notify: vi.fn() });
      expect(second.joined).toBe(false);
      expect(second.attemptId).not.toBe(first.attemptId);
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(h.forkWorker).toHaveBeenCalledTimes(2);
      expect(h.forkWorker.mock.calls[1]?.[2].restartAttemptId).toBe(second.attemptId);
      expect(h.coordinator.activeAttemptId(s.ref.sessionId)).toBe(second.attemptId);

      // A late cleanup for the retired R must not cancel the newer attempt.
      expect(h.coordinator.cancelAttempt(s.ref.sessionId, first.attemptId)).toBe(false);
      expect(h.coordinator.activeAttemptId(s.ref.sessionId)).toBe(second.attemptId);
    } finally { h.coordinator.reset(); }
  });
  it('does not join a retired restart after a resume request commits but its start fails', async () => {
    vi.useFakeTimers();
    const s = suspendedFixture(); const h = restartHarness(s);
    try {
      const notify = vi.fn();
      const first = h.restart(s.ds, { source: 'cli_crash', notify });
      await vi.advanceTimersByTimeAsync(40_001);
      const controlStarted = s.controller.controlStarted.bind(s.controller);
      vi.spyOn(s.controller, 'controlStarted').mockImplementation(operationId => {
        if (operationId !== first.attemptId) throw new Error('resume_start_write_failed');
        return controlStarted(operationId);
      });
      expect(() => prepareWorkerStartWithRestartReconciliation(
        s.ref.sessionId, h.coordinator, s.controller, first.attemptId)).toThrow('resume_start_write_failed');
      expect(s.controller.operation()).toMatchObject({ kind: 'resume', phase: 'planned' });
      expect(s.controller.operation(first.attemptId)).toMatchObject({ kind: 'restart', error: 'superseded_by_resume' });

      expect(h.coordinator.activeAttemptId(s.ref.sessionId)).toBeUndefined();
      expect(() => h.restart(s.ds, { source: 'slash', notify: vi.fn() })).toThrow('control_operation_in_progress');
      expect(h.restartIpc()).toEqual([first.attemptId]);
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(notify.mock.calls.map(([status]) => status)).toEqual(['in_progress', 'timed_out', 'cancelled']);
    } finally { h.coordinator.reset(); }
  });
  it('lets a new worker resume a suspended session over a timed-out restart, also after the store is reopened', async () => {
    const { s, restart } = uncertainRestartOnSuspended();
    // A daemon restart reloads the same contract row; nothing in it changes.
    const store = new SessionContractStore(s.data, s.appId); handles.push(store);
    const controller = new SessionController(s.ds, store);
    const attempt = controller.prepareWorkerStart();
    expect(controller.operation()).toMatchObject({ operationId: attempt, kind: 'resume' });
    expect(controller.operation(restart.operationId)).toMatchObject({ phase: 'uncertain', error: 'superseded_by_resume' });
    expect(store.read(s.ref)).toMatchObject({ lifecycle: 'resuming', activeOperationId: attempt });
    const next = controller.bindWorker(2).worker;
    const workerScope = new WorkerSessionEventScope(s.ref, next); const binding = workerScope.beginRuntime(attempt);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: workerScope });
    const worker = { send: vi.fn() }; s.ds.worker = worker as any;
    const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', { sessionController: controller, contractWorker: next, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: vi.fn() });
    await host(workerScope.run(binding, () => metadata({ type: 'runtime_binding_started', bindingId: binding.bindingId, operationId: attempt })));
    expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'runtime_contract_reserved', bindingId: binding.bindingId, mayStart: true }));
    controller.controlResult(attempt!, 'confirmed');
    expect(store.read(s.ref)).toMatchObject({ lifecycle: 'active' });
    expect(store.read(s.ref)!.activeOperationId).toBeUndefined();
    // The superseded restart's late outcome cannot take the session back.
    controller.controlResult(restart.operationId, 'confirmed');
    expect(store.read(s.ref)).toMatchObject({ lifecycle: 'active' });
    expect(store.read(s.ref)!.activeOperationId).toBeUndefined();
  });
  it('keeps refusing a resume while the restart on a suspended session is still applying', () => {
    const { s, restart } = uncertainRestartOnSuspended('applying');
    expect(() => s.controller.prepareWorkerStart()).toThrow('control_operation_in_progress');
    expect(s.controller.operation()).toMatchObject({ operationId: restart.operationId, kind: 'restart', phase: 'applying' });
    expect(s.store.read(s.ref)).toMatchObject({ lifecycle: 'suspended', activeOperationId: restart.operationId });
  });
  it('still joins an uncertain restart on an active session instead of resuming over it', () => {
    const s = fixture();
    const restart = s.controller.beginControl('restart').operation; s.controller.controlStarted(restart.operationId);
    s.controller.controlResult(restart.operationId, 'uncertain');
    expect(s.controller.prepareWorkerStart()).toBe(restart.operationId);
    expect(s.controller.operation()).toMatchObject({ operationId: restart.operationId, kind: 'restart', phase: 'uncertain' });
  });
});

describe('replacement reservations are always settled', () => {
  it('releases a permitted reservation whose spawn fails, so the surviving runtime crash stays current', async () => {
    const s = fixture(); const p = workerHostPair(s, vi.fn(async () => { throw new Error('cli_missing'); }));
    const started = p.spawn({ prompt: '' }); const replacement = p.workerScope.currentBinding()!;
    await expect(started).rejects.toThrow('cli_missing'); await p.drain();
    expect(p.env.spawnCliBody).toHaveBeenCalledOnce();
    expect(s.store.binding(s.ref, replacement.bindingId)?.phase).toBe('stopped');
    expect(s.store.hasPendingRuntimeReplacement(s.ref, s.runtime)).toBe(false);
    expect(p.workerScope.currentBinding()).toBe(p.previous);
    await p.host(p.workerScope.run(p.previous, () => p.metadata({ type: 'claude_exit', code: 1 })));
    expect(p.legacy).toHaveBeenCalledWith(expect.objectContaining({ type: 'claude_exit' }));
  });
  it('releases a binding the host refuses and returns the worker to the surviving runtime', async () => {
    const s = fixture(); const p = workerHostPair(s);
    const execution = s.controller.admitInput('turn-running'); s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.controller.beginControl('cancel', undefined, execution);
    const replacement = p.workerScope.beginRuntime();
    await p.host(p.workerScope.run(replacement, () => p.metadata({ type: 'runtime_binding_started', bindingId: replacement.bindingId })));
    await p.host(p.workerScope.run(replacement, () => p.metadata({ type: 'runtime_binding', bindingId: replacement.bindingId, identity: { ...identity, nativeSessionId: 'native-2' } })));
    await p.drain();
    expect(s.store.binding(s.ref, replacement.bindingId)).toMatchObject({ phase: 'stopped', reason: 'runtime_binding_refused' });
    expect(p.worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'runtime_binding_refused', bindingId: replacement.bindingId }));
    expect(p.workerScope.currentBinding()).toBe(p.previous);
    expect(s.store.hasPendingRuntimeReplacement(s.ref, s.runtime)).toBe(false);
    await p.host(p.workerScope.run(p.previous, () => p.metadata({ type: 'claude_exit', code: 1 })));
    expect(p.legacy).toHaveBeenCalledWith(expect.objectContaining({ type: 'claude_exit' }));
  });
  it('drops events of an abandoned reservation instead of deferring them forever', () => {
    const s = fixture(); s.controller.reserveBinding('abandoned', s.worker);
    const event = (sequence: number) => ({ type: 'screen_update', status: 'working', content: '', sessionContract: { ...s.context(sequence, {}), bindingId: 'abandoned' } });
    expect(s.controller.ingest(event(3), s.worker).kind).toBe('defer');
    expect(s.store.deferredEvents(s.ref, 'abandoned')).toHaveLength(1);
    s.controller.abandonBinding('abandoned', s.worker, 'abort-abandoned');
    expect(s.store.deferredEvents(s.ref, 'abandoned')).toEqual([]);
    expect(s.controller.ingest(event(4), s.worker)).toMatchObject({ kind: 'reject', reason: 'runtime_reservation_abandoned' });
    expect(s.store.deferredEvents(s.ref, 'abandoned')).toEqual([]);
  });
  it('still accepts why a start failed, before and after its reservation is released', async () => {
    const s = fixture(); const { operation } = s.controller.beginControl('restart'); s.controller.controlStarted(operation.operationId);
    s.controller.reserveBinding('failed-start', s.worker);
    const scoped = (sequence: number, scope: any = {}) => ({ ...s.context(sequence, scope), bindingId: 'failed-start' });
    const legacy = vi.fn(); const worker = { send: vi.fn() }; s.ds.worker = worker as any;
    const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker, sameWorker,
      logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: legacy });
    await host({ type: 'error', message: 'cli_missing', sessionContract: scoped(3) });
    expect(legacy).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'cli_missing' }));
    s.controller.abandonBinding('failed-start', s.worker, 'abort-failed-start');
    await host({ type: 'error', message: 'cli_missing_again', sessionContract: scoped(4) });
    expect(legacy).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'cli_missing_again' }));
    await host({ type: 'restart_result', attemptId: operation.operationId, status: 'failed', category: 'spawn_failed', sessionContract: scoped(5, { operationId: operation.operationId }) });
    expect(s.controller.operation(operation.operationId)).toMatchObject({ phase: 'rejected', error: 'spawn_failed' });
    expect(s.store.read(s.ref)!.activeOperationId).toBeUndefined();
    expect(s.controller.ingest({ type: 'restart_result', attemptId: operation.operationId, status: 'succeeded', category: 'prompt_ready', sessionContract: scoped(6, { operationId: operation.operationId }) }, s.worker))
      .toMatchObject({ kind: 'reject', reason: 'runtime_reservation_abandoned' });
  });
});

describe('hook signals from a CLI launched without a binding ID', () => {
  it('adopts the sole settled current runtime when the native session agrees', () => {
    const s = fixture();
    expect(s.controller.nativeSignal(undefined, 'native-1')).toEqual({ version: 2, runtime: s.runtime });
    expect(s.controller.nativeSignal(undefined, undefined)).toEqual({ version: 2, runtime: s.runtime });
    expect(s.controller.nativeSignal(undefined, 'native-other')).toBeUndefined();
  });
  it('attributes a turn-idle signal only to an attempt on the current runtime', () => {
    const s = fixture(); const execution = s.controller.admitInput('turn-live'); s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    expect(s.controller.nativeSignal(undefined, undefined, 'turn-live')).toEqual({ version: 2, runtime: s.runtime, execution });
    s.controller.reserveBinding('binding-next', s.worker);
    s.controller.bindRuntime('binding-next', s.worker, { ...identity, physicalId: '222:start2', nativeSessionId: 'native-2' });
    expect(s.controller.nativeSignal(undefined, undefined, 'turn-live')).toBeUndefined();
  });
  it('refuses to guess while a replacement or control operation is pending', () => {
    const s = fixture(); s.controller.reserveBinding('pending', s.worker);
    expect(s.controller.nativeSignal(undefined, 'native-1')).toBeUndefined();
    s.controller.abandonBinding('pending', s.worker, 'abort-pending');
    expect(s.controller.nativeSignal(undefined, 'native-1')).toBeDefined();
    const { operation } = s.controller.beginControl('restart'); s.controller.controlStarted(operation.operationId);
    expect(s.controller.nativeSignal(undefined, 'native-1')).toBeUndefined();
  });
  it('accepts a signal that names the binding its CLI was spawned under, mid-restart', () => {
    // Transport counterpart of the refusal above. The worker hands every CLI the
    // binding it was spawned under (BOTMUX_RUNTIME_BINDING_ID — on the child-env
    // allowlist so tmux panes receive it too) and the SessionStart hook sends it
    // back, so a restart no longer has to look SETTLED for its own readiness
    // signal to land. Until 2026-11-23 that key never reached a tmux pane: every
    // hook arrived unbound, the branch above refused it mid-restart, and
    // `/restart` reported a timeout after the worker sat out its whole 45s
    // ready-gate fallback — for a CLI that was already at its prompt.
    const s = fixture();
    const { operation } = s.controller.beginControl('restart'); s.controller.controlStarted(operation.operationId);
    const replacement = s.controller.reserveBinding('binding-restarted', s.worker);
    expect(s.controller.nativeSignal(undefined, 'native-1')).toBeUndefined();
    expect(s.controller.nativeSignal('binding-restarted', 'native-1')).toEqual({ version: 2, runtime: replacement });
  });
  it('keeps that binding for a runtime-plugin launch whose env omits or forges it', () => {
    const s = fixture();
    const { operation } = s.controller.beginControl('restart'); s.controller.controlStarted(operation.operationId);
    const replacement = s.controller.reserveBinding('binding-restarted', s.worker);
    const host = { BOTMUX_RUNTIME_BINDING_ID: 'binding-restarted' };
    for (const pluginEnv of [{ PATH: '/usr/bin' }, { BOTMUX_RUNTIME_BINDING_ID: 'binding-forged' }]) {
      const env = freezeRuntimeHostEnv(pluginEnv, host);
      expect(s.controller.nativeSignal(env.BOTMUX_RUNTIME_BINDING_ID, 'native-1')).toEqual({ version: 2, runtime: replacement });
    }
    expect(freezeRuntimeHostEnv({ BOTMUX_RUNTIME_BINDING_ID: 'binding-forged' }, {})).not.toHaveProperty('BOTMUX_RUNTIME_BINDING_ID');
  });
});

describe('hook signals across a native /clear boundary', () => {
  it('rejects a delayed pre-clear hook on the same-worker continuation', () => {
    const s = fixture();
    s.controller.reserveBinding('binding-launcher', s.worker);
    s.controller.bindRuntime('binding-launcher', s.worker, { ...identity, physicalId: '900:launcher' });
    const real = s.controller.bindRuntime('binding-real', s.worker,
      { ...identity, physicalId: '901:cli' }, undefined, 'binding-launcher');
    // The new session's hook may win the race with its runtime rebind.
    expect(s.controller.nativeSignal('binding-launcher', 'native-2')).toEqual({ version: 2, runtime: real.ref });
    const cleared = s.controller.bindRuntime('binding-after-clear', s.worker,
      { ...identity, physicalId: '901:cli', nativeSessionId: 'native-2' }, undefined, 'binding-real');

    expect(s.controller.nativeSignal('binding-launcher', 'native-1')).toBeUndefined();
    expect(s.controller.nativeSignal('binding-launcher', 'native-2')).toEqual({ version: 2, runtime: cleared.ref });
  });
});

describe('hook signals from a CLI a later worker generation re-attached', () => {
  // The pane's env carries the binding its CLI was LAUNCHED under and is written
  // once per launch, so after a daemon restart the hooks of a re-attached CLI
  // still name the generation that spawned it. Continuations are recorded per
  // generation, so the live worker's own walk finds nothing: without following
  // the producer's chain, a re-attached CLI loses every SessionStart signal
  // (including source=compact) that the unbound path used to adopt.
  function reattachedByNextGeneration(beforeHandover?: (s: ReturnType<typeof fixture>) => void) {
    const s = fixture();
    s.controller.reserveBinding('binding-launcher', s.worker);
    s.controller.bindRuntime('binding-launcher', s.worker, { ...identity, physicalId: '900:launcher' });
    const real = s.controller.bindRuntime('binding-real', s.worker,
      { ...identity, physicalId: '901:cli' }, undefined, 'binding-launcher');
    beforeHandover?.(s);
    const next = s.controller.bindWorker(2).worker;
    s.controller.reserveBinding('binding-reattach', next);
    const adopted = s.controller.bindRuntime('binding-reattach', next, { ...identity, physicalId: '901:cli' });
    return { s, next, real, adopted };
  }

  it('adopts a hook that names the launcher binding of the generation that spawned the CLI', () => {
    const { s, real, adopted } = reattachedByNextGeneration();
    expect(adopted.ref).toEqual(real.ref);
    expect(s.controller.nativeSignal('binding-launcher', 'native-1')).toEqual({ version: 2, runtime: real.ref });
  });

  it('refuses a binding whose chain does not reach the runtime the live worker owns', () => {
    // A sibling CLI of the same generation: proven, but nothing continues it
    // into the runtime generation 2 re-attached.
    const { s } = reattachedByNextGeneration(fix => {
      fix.controller.reserveBinding('binding-elsewhere', fix.worker);
      fix.controller.bindRuntime('binding-elsewhere', fix.worker,
        { ...identity, physicalId: '902:other', nativeSessionId: 'native-other' });
    });
    expect(s.controller.nativeSignal('binding-elsewhere', 'native-other')).toBeUndefined();
  });

  it('splices the chain when /clear after the handover adds a hop of its own', () => {
    // `/clear` keeps the pid and rotates the native session id, so generation 2
    // records that hop while the launcher hop belongs to generation 1. Walking
    // either side alone stops at the handoff point.
    const { s, next, adopted } = reattachedByNextGeneration();
    // Same ordering race across a worker handoff: native-2 is not stale yet.
    expect(s.controller.nativeSignal('binding-launcher', 'native-2')).toEqual({ version: 2, runtime: adopted.ref });
    const cleared = s.controller.bindRuntime('binding-after-clear', next,
      { ...identity, physicalId: '901:cli', nativeSessionId: 'native-2' }, undefined, 'binding-reattach');
    expect(s.controller.nativeSignal('binding-launcher', 'native-1')).toBeUndefined();
    expect(s.controller.nativeSignal('binding-launcher', 'native-2')).toEqual({ version: 2, runtime: cleared.ref });
  });

  it('follows continuation handoffs through a third worker generation', () => {
    const { s, next } = reattachedByNextGeneration();
    const cleared = s.controller.bindRuntime('binding-after-clear', next,
      { ...identity, physicalId: '901:cli', nativeSessionId: 'native-2' }, undefined, 'binding-reattach');
    const third = s.controller.bindWorker(3).worker;
    s.controller.reserveBinding('binding-reattach-3', third);
    const adopted = s.controller.bindRuntime('binding-reattach-3', third,
      { ...identity, physicalId: '901:cli', nativeSessionId: 'native-2' });
    expect(adopted.ref).toEqual(cleared.ref);

    expect(s.controller.nativeSignal('binding-launcher', 'native-1')).toBeUndefined();
    expect(s.controller.nativeSignal('binding-launcher', 'native-2')).toEqual({ version: 2, runtime: adopted.ref });
  });

  it('does not follow a producer chain into a different current process', () => {
    const { s, next } = reattachedByNextGeneration();
    s.controller.bindRuntime('binding-after-clear', next,
      { ...identity, physicalId: '901:cli', nativeSessionId: 'native-2' }, undefined, 'binding-reattach');
    const third = s.controller.bindWorker(3).worker;
    s.controller.reserveBinding('binding-new-process-3', third);
    s.controller.bindRuntime('binding-new-process-3', third,
      { ...identity, physicalId: '999:new-process', nativeSessionId: 'native-2' });

    expect(s.controller.nativeSignal('binding-launcher', 'native-2')).toBeUndefined();
  });
});

describe('contract history stays bounded', () => {
  it('records one busy edge per turn rather than every working screen sample', () => {
    const s = fixture(); const count = () => rows(s.store, 'SELECT COUNT(*) AS count FROM events');
    const before = count(); const revision = s.store.read(s.ref)!.revision;
    for (let sequence = 3; sequence < 33; sequence++) {
      s.controller.ingest({ type: 'screen_update', status: 'working', content: `frame ${sequence}`, sessionContract: s.context(sequence) }, s.worker);
    }
    expect(count() - before).toBe(1);
    expect(s.store.read(s.ref)!.revision).toBe(revision + 1);
  });
  it('prunes settled history while keeping recent results and recovery records', () => {
    const s = fixture(); const output = 'x'.repeat(4096);
    s.controller.admitInput('turn-unsettled');
    for (let batch = 0; batch < 10; batch++) s.store.atomic(() => {
      for (let turn = batch * 50; turn < batch * 50 + 50; turn++) {
        const execution = s.controller.admitInput(`turn-${turn}`); s.store.bindQueuedExecution(s.ref, execution, s.runtime);
        s.store.apply(s.ref, { type: 'runtime_busy', runtime: s.runtime });
        s.store.apply(s.ref, { type: 'execution_terminal', runtime: s.runtime, execution, status: 'succeeded', evidence: 'native_terminal' });
        s.store.apply(s.ref, { type: 'execution_output', execution, output: { availability: 'available', content: output, completeness: 'final' } });
        s.store.apply(s.ref, { type: 'runtime_ready', runtime: s.runtime });
      }
    });
    expect(rows(s.store, "SELECT COUNT(*) AS count FROM events WHERE type NOT IN ('runtime_bound','runtime_reserved')")).toBeLessThanOrEqual(1024 + 128);
    expect(rows(s.store, "SELECT COUNT(*) AS count FROM events WHERE type IN ('runtime_bound','runtime_reserved')")).toBe(2);
    expect(rows(s.store, 'SELECT COUNT(*) AS count FROM events WHERE length(value) > 512')).toBe(0);
    expect(rows(s.store, "SELECT COUNT(*) AS count FROM entities WHERE kind='execution'")).toBeLessThanOrEqual(256 + 128);
    expect(rows(s.store, "SELECT COUNT(*) AS count FROM entities WHERE kind='result_binding'")).toBeLessThanOrEqual(256 + 128);
    expect(s.store.executions(s.ref, 'turn-499')[0]).toMatchObject({ phase: 'succeeded', output: { content: output } });
    expect(s.store.resultBinding(s.ref, 'turn-499')).toBeDefined();
    expect(s.store.resultBinding(s.ref, 'turn-unsettled')).toBeDefined();
    expect(s.store.resultBinding(s.ref, 'turn-0')).toBeUndefined();
    expect(s.store.executions(s.ref, 'turn-0')).toEqual([]);
  });
  it('looks up one turn without deserializing unrelated attempts', () => {
    const s = fixture();
    s.store.atomic(() => { for (let turn = 0; turn < 64; turn++) s.controller.admitInput(`turn-${turn}`); });
    const parse = vi.spyOn(JSON, 'parse');
    expect(s.store.executions(s.ref, 'turn-32')).toHaveLength(1);
    expect(parse.mock.calls.length).toBeLessThanOrEqual(2);
  });
  it('still refuses a different event under a recorded id after storing only its digest', () => {
    const s = fixture();
    expect(s.store.apply(s.ref, { type: 'worker_lost', worker: s.worker }, 'event-once').decision).toBe('applied');
    expect(s.store.apply(s.ref, { type: 'worker_lost', worker: s.worker }, 'event-once').decision).toBe('duplicate');
    expect(() => s.store.apply(s.ref, { type: 'worker_online', worker: s.worker }, 'event-once')).toThrow('contract_event_conflict');
  });
});


describe('restored transcript terminal delivery', () => {
  function continuedFixture() {
    const s = fixture();
    const execution = s.controller.admitInput('restored-turn');
    s.store.bindQueuedExecution(s.ref, execution, s.runtime);
    s.store.apply(s.ref, { type: 'execution_phase', execution, runtime: s.runtime, phase: 'accepted' });
    const binding = s.controller.reserveBinding('leaf-process', s.worker);
    const leaf = { ...identity, physicalId: '222:leaf' };
    s.controller.bindRuntime('leaf-process', s.worker, leaf, undefined, 'binding-current');
    return { ...s, execution, binding, leaf };
  }
  it('retains the original attempt across a continued process and grants only historical terminal observation', () => {
    const s = continuedFixture();
    s.controller.workerLost(s.worker);
    expect(s.store.execution(s.ref, s.execution.executionId)?.phase).toBe('reconciling');
    const replacement = s.controller.bindWorker(2).worker;
    s.controller.reserveBinding('restored-leaf', replacement);
    const current = s.controller.bindRuntime('restored-leaf', replacement, s.leaf).ref;
    expect(s.store.authorizeExecutionObserver(s.ref, replacement, s.execution)).toBe(true);
    const before = s.store.runtime(s.ref);
    const context = s.context(1, { runtime: s.runtime, execution: s.execution }, replacement);
    const admission = s.controller.ingest({ type: 'turn_terminal', turnId: 'restored-turn', status: 'completed', sessionContract: context }, replacement);
    expect(admission.kind).toBe('historical');
    expect(s.store.execution(s.ref, s.execution.executionId)).toMatchObject({ phase: 'succeeded', runtime: s.runtime });
    expect(s.store.runtime(s.ref)).toEqual(before);
    expect(s.controller.currentRuntime()).toEqual(current);
    expect(s.controller.gateway.admit('managed_turn_origin', context, replacement).kind).toBe('reject');
  });
  it.each(['different-process', 'different-native-session', 'cancelled', 'queued', 'closed'])('refuses an observer for %s', mode => {
    const s = continuedFixture(); s.controller.workerLost(s.worker);
    const worker = s.controller.bindWorker(2).worker;
    s.controller.reserveBinding('restored-leaf', worker);
    s.controller.bindRuntime('restored-leaf', worker, { ...s.leaf,
      ...(mode === 'different-process' ? { physicalId: '333:other' } : {}),
      ...(mode === 'different-native-session' ? { nativeSessionId: 'native-other' } : {}) });
    if (mode === 'cancelled') s.store.apply(s.ref, { type: 'execution_terminal', execution: s.execution, runtime: s.runtime, status: 'cancelled', evidence: 'caller_interrupt_boundary' });
    if (mode === 'closed') s.controller.beginControl('close');
    const attempt = mode === 'queued' ? s.controller.admitInput('never-written') : s.execution;
    expect(s.store.authorizeExecutionObserver(s.ref, worker, attempt)).toBe(false);
  });
  it('keeps restored terminal attribution when a successor already owns the current callback', () => {
    const s = fixture(); const old = s.controller.admitInput('old'); const successor = s.controller.admitInput('successor');
    const scope = new WorkerSessionEventScope(s.ref, s.worker); const binding = scope.beginRuntime();
    const current = { runtimeId: 'current', epoch: 2 }; scope.assign(binding.bindingId, current);
    scope.noteAdmission({ ref: old, runtime: s.runtime, phase: 'reconciling' });
    scope.noteAdmission({ ref: successor, runtime: current, phase: 'submitting' });
    scope.rememberExecution(old, binding); // startup may advertise the old head before the grant
    scope.rememberExecution(successor, binding);
    scope.rememberObservedExecution(binding.bindingId, s.runtime, old);
    const metadata = loadWorkerFunction<(message:any)=>any>('sessionEventMetadata', { workerSessionEventScope: scope });
    scope.run(binding, () => {
      const terminal = metadata({ type:'turn_terminal',turnId:'old',status:'completed' });
      expect(terminal.sessionContract.scope).toMatchObject({ runtime:s.runtime,execution:old });
      expect(metadata({ type:'turn_terminal',turnId:'successor',status:'completed' }).sessionContract.scope).toMatchObject({ runtime:current,execution:successor });
    }, successor);
    const unrelated = scope.beginRuntime(); scope.assign(unrelated.bindingId,{runtimeId:'unrelated',epoch:3});
    scope.run(unrelated, () => {
      expect(metadata({ type:'turn_terminal',turnId:'old',status:'completed' }).sessionContract.scope.runtime).not.toEqual(s.runtime);
      expect(scope.ownsExecutionEvent('old')).toBe(false);
    });
  });
  it('keeps a completed transcript in the real queue until its execution observer is assigned', () => {
    const s = fixture(); const execution = s.controller.admitInput('restored-turn');
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime();
    scope.noteAdmission({ ref: execution, runtime: s.runtime, phase: 'reconciling' });
    const queue = new CodexBridgeQueue(() => 1_000);
    const turn = { turnId: 'restored-turn', markTimeMs: 100, started: true, finalText: 'RECOVERY_OK', terminalStatus: 'completed' as const };
    queue.restoreDrained([turn]);
    const checkpoint = vi.fn(() => { throw Error('delivery reached'); });
    const emit = loadWorkerFunction<() => void>('emitReadyCodexTurns', {
      codexBridgeQueue: queue, workerSessionEventScope: scope, recoverTraexQuotaTurn: () => false,
      // The extracted emit path evaluates zeroPromptTerminalSync() and the
      // gate-input mapper while building the superseded-host gate; this
      // Codex/tmux recovery fixture only exercises the queue/observer handoff
      // and expects the checkpoint mock to throw 'delivery reached' next.
      zeroPromptTerminalSync: () => false,
      bridgeGateInputForTurn: () => ({}),
      universalOutputHandoff: undefined, checkpointCodexAdoptRecovery: checkpoint,
      // Only a persistent Codex tmux binding can still receive a host grant.
      lastInitConfig: { cliId: 'codex' }, effectiveBackendType: 'tmux',
      restoredObserverGrantWait: new RestoredObserverGrantWait(), codexBridgeDrainAndMaybeEmit: vi.fn(),
    });
    scope.run(binding, emit);
    expect(checkpoint).not.toHaveBeenCalled();
    expect(queue.peek()).toContainEqual(expect.objectContaining({ turnId: 'restored-turn', finalText: 'RECOVERY_OK' }));
    scope.rememberObservedExecution(binding.bindingId, s.runtime, execution);
    expect(() => scope.run(binding, emit)).toThrow('delivery reached');
    expect(checkpoint).toHaveBeenCalledOnce();
  });
  it.each([
    { status: 'succeeded' as const, owned: false },
    { status: 'failed' as const, owned: false },
    { status: 'cancelled' as const, owned: false },
    { status: 'succeeded' as const, owned: true },
  ])('retires a settled unowned journal predecessor while preserving owned retries ($status/$owned)', ({ status, owned }) => {
    const s = fixture(); const old = s.controller.admitInput('old');
    s.store.bindQueuedExecution(s.ref, old, s.runtime);
    s.store.apply(s.ref, { type: 'execution_terminal', execution: old, runtime: s.runtime, status, evidence: 'native_terminal' });
    const next = s.controller.reserveBinding('next', s.worker);
    s.controller.bindRuntime('next', s.worker, { ...identity, physicalId: '222:next' }, undefined, 'binding-current');
    const successor = s.controller.admitInput('successor');
    s.store.bindQueuedExecution(s.ref, successor, next);
    const scope = new WorkerSessionEventScope(s.ref, s.worker);
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, next);
    for (const { ref, runtime, phase } of s.store.executions(s.ref)) scope.noteAdmission({ ref, runtime, phase });
    scope.rememberExecution(successor, binding);
    if (owned) scope.rememberObservedExecution(binding.bindingId, s.runtime, old);
    const queue = new CodexBridgeQueue(() => 1_000);
    queue.restoreDrained(['old', 'successor'].map(turnId => ({ turnId, started: true, finalText: `${turnId} final`, terminalStatus: 'completed' as const })));
    const send = vi.fn(); const terminal = vi.fn();
    const emit = loadWorkerFunction<() => void>('emitReadyCodexTurns', {
      codexBridgeQueue: queue, workerSessionEventScope: scope, recoverTraexQuotaTurn: () => false,
      universalOutputHandoff: undefined, checkpointCodexAdoptRecovery: vi.fn(), checkpointStructuredBridgeRecovery: vi.fn(),
      armPostTerminalInputFence: vi.fn(), lastInitConfig: { adoptMode: true }, sessionId: s.ref.sessionId,
      isExistingAppServerSharedBridge: () => false, structuredBridgeIs: () => false, zeroPromptTerminalSync: () => false,
      bridgeGateInputForTurn: () => ({}), structuredFallbackKind: () => 'final', bridgeTurnOutcome: () => 'answered',
      traexModelAccessSwitchNotice: undefined, notifyExplicitRepliesObserved: vi.fn(), attributableExplicitReplyMarkersForTurnWindow: () => [],
      shouldSuppressStructuredFallback: () => false, replyDeliveryMode: () => 'unified', deliveredFinalFailureNoticeSuppressed: () => false,
      usageLimitTracker: { noteTurnCompleted: vi.fn() }, bridgePostText: (text: string) => text, send,
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(), retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      emitTurnTerminal: terminal, retireStructuredTurnAttribution: vi.fn(),
    });
    scope.run(binding, emit);
    expect(send.mock.calls.map(([message]) => message.turnId)).toEqual(owned ? ['old', 'successor'] : ['successor']);
    expect(terminal.mock.calls.map(([turnId]) => turnId)).toEqual(owned ? ['old', 'successor'] : ['successor']);
    expect(queue.size()).toBe(0);
  });

  it('admits a queued-turn cli_frozen through the full contract host into the real pool recovery branch', async () => {
    const s = fixture();
    const pair = workerHostPair(s);
    s.ds.workerGeneration = 1;
    s.ds.session.workerGeneration = 1;
    const requestSessionRestart = vi.fn(() => ({ attemptId: 'restart-frozen', joined: false }));
    const scopedReply = vi.fn(async () => 'notice');
    const poolScope: any = {
      ds: s.ds, worker: pair.worker, workerGeneration: 1, t: 'frozen-contract', botCfg: {},
      sessionCliDisplayName: () => 'Claude', logger: { warn: vi.fn(), info: vi.fn() },
      isSharedAdoptSession: () => false, isRemoteBackendSession: () => false,
      isSessionTransferring: () => false, hasProtectedSessionMutationOwnership: () => false,
      isSessionRestartInFlight: () => false, requestSessionRestart, scopedReply,
      decideAutoRestart, restartCounts: new Map(), tr: (key: string) => key, loc: 'zh',
    };
    const pool = loadWorkerPoolMessageHandlers(['cli_frozen'], poolScope, true);
    pair.legacy.mockImplementation(pool);

    const execution = s.controller.admitInput('om_frozen_queued', 1);
    pair.workerScope.rememberExecution(execution, pair.previous);
    const directAdmission = s.controller.ingest(pair.metadata({
      type: 'cli_frozen', reason: 'stale_busy_unresponsive', screenRevision: 7,
      autoRestartEligible: true, turnId: execution.turnId, dispatchAttempt: 1,
    }), s.worker);
    if (directAdmission.kind !== 'current' && directAdmission.kind !== 'worker') {
      throw new Error(`frozen admission rejected: ${JSON.stringify(directAdmission)}`);
    }
    expect(directAdmission.context.scope.execution).toBeUndefined();

    pair.env.send({
      type: 'cli_frozen', reason: 'stale_busy_unresponsive', screenRevision: 7,
      autoRestartEligible: true, turnId: execution.turnId, dispatchAttempt: 1,
    });
    await pair.drain();

    expect(pair.legacy).toHaveBeenCalledWith(expect.objectContaining({ type: 'cli_frozen' }));
    expect(requestSessionRestart).toHaveBeenCalledExactlyOnceWith(s.ds, {
      source: 'cli_crash', notify: expect.any(Function),
    });
    expect(s.store.execution(s.ref, execution.executionId)?.phase).toBe('queued');

    // An unknown display turn must not be minted into a new execution either.
    pair.env.send({
      type: 'cli_frozen', reason: 'stale_busy_unresponsive', screenRevision: 7,
      autoRestartEligible: true, turnId: 'om_frozen_unknown', dispatchAttempt: 1,
    });
    await pair.drain();
    expect(s.store.executions(s.ref, 'om_frozen_unknown', 1)).toHaveLength(0);
    expect(requestSessionRestart).toHaveBeenCalledTimes(2);

    // The same physical observation is also a worker event before any runtime
    // binding exists; it never depends on execution reconstruction.
    const unboundScope = new WorkerSessionEventScope(s.ref, s.worker);
    unboundScope.envelope(); unboundScope.envelope();
    const stamp = loadWorkerFunction('sessionEventMetadata', { workerSessionEventScope: unboundScope });
    const unbound = stamp({
      type: 'cli_frozen', reason: 'stale_busy_unresponsive', screenRevision: 7,
      autoRestartEligible: false,
    });
    expect(unbound.sessionContract.scope.runtime).toBeUndefined();
    expect(s.controller.ingest(unbound, s.worker).kind).toBe('worker');
  });
});
