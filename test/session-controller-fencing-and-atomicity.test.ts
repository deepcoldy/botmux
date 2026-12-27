import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionController, type ControlledWorkerMessage } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { DaemonSession } from '../src/core/types.js';
import type {
  ExecutionRef,
  RuntimeExecutionContinuation,
  RuntimeIdentity,
  RuntimeRef,
  WorkerRef,
} from '../src/services/session-contract.js';

const directories: string[] = [];
const handles: Array<{ close(): void }> = [];

afterEach(() => {
  vi.useRealTimers();
  for (const handle of handles.splice(0)) {
    try { handle.close(); } catch { /* already closed */ }
  }
  for (const data of directories.splice(0)) {
    rmSync(data, { recursive: true, force: true });
  }
});

const identity = (physicalId: string, nativeSessionId = 'native-sess-1'): RuntimeIdentity => ({
  backend: 'tmux',
  physicalId,
  nativeSessionId,
  proof: 'process_start',
});

let appSeq = 0;

function createFixture(opts?: { cliId?: string; traexAutoModel?: boolean }) {
  const data = mkdtempSync(join(tmpdir(), 'session-ctrl-fencing-'));
  directories.push(data);
  const appId = `cli_sess_ctrl_fence_${++appSeq}`;
  const ref = { appId, sessionId: 'sess-1' };
  const store = new SessionContractStore(data, appId);
  handles.push(store);
  const cliId = opts?.cliId ?? 'traex';
  const ds = {
    larkAppId: appId,
    chatId: 'oc_test_chat',
    cliReadyGeneration: 0,
    session: { sessionId: ref.sessionId, larkAppId: appId, status: 'active', cliId },
    initConfig: {
      cliId,
      backendType: 'tmux',
      ...(opts?.traexAutoModel === false
        ? {}
        : { traexAutoModel: { enabled: true, models: ['m1', 'm2'] } }),
    },
  } as unknown as DaemonSession;
  const controller = new SessionController(ds, store);
  const worker = controller.bindWorker(1).worker;
  const runtime = controller.reserveBinding('primary', worker);
  controller.bindRuntime('primary', worker, identity('proc:100'));

  const makeContract = (
    w: WorkerRef,
    sequence: number,
    scope: { runtime?: RuntimeRef; execution?: ExecutionRef; operationId?: string } = {},
    bindingId?: string,
  ) => ({
    version: 2 as const,
    session: ref,
    producer: w,
    eventId: `${w.workerId}:${sequence}`,
    sequence,
    ...(bindingId !== undefined ? { bindingId } : {}),
    scope,
  });

  return { data, appId, ref, store, ds, controller, worker, runtime, makeContract };
}

function flushMicrotasks(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

describe('SessionController ingest() atomic rollback on reject', () => {
  it('rolls back admitInput, result_binding, revision, and ds.session projection when ingest later rejects', () => {
    const f = createFixture();
    const beforeSnapshot = f.store.snapshot(f.ref);
    const beforeRevision = f.ds.session.sessionContractRevision;

    // A turn_terminal without execution scope triggers admitInput() for the
    // new turnId, then fails validation on malformed continuationFailure.
    const msg: ControlledWorkerMessage = {
      type: 'turn_terminal',
      sessionId: f.ref.sessionId,
      turnId: 'orphan-turn',
      status: 'failed',
      errorCode: 'traex_auto_model_continuation_timeout',
      continuationFailure: null,
      sessionContract: f.makeContract(f.worker, 1, { runtime: f.runtime }),
    };

    const result = f.controller.ingest(msg, f.worker);
    expect(result).toEqual({ kind: 'reject', reason: 'execution_continuation_failure_unproven' });
    expect(f.store.executions(f.ref, 'orphan-turn')).toEqual([]);
    expect(f.store.resultBinding(f.ref, 'orphan-turn')).toBeUndefined();
    expect(f.store.snapshot(f.ref)).toEqual(beforeSnapshot);
    expect(f.ds.session.sessionContractRevision).toBe(beforeRevision);

    // Reopening from disk confirms no partial writes leaked out of SQLite.
    const reopened = new SessionContractStore(f.data, f.appId);
    handles.push(reopened);
    expect(reopened.snapshot(f.ref)).toEqual(beforeSnapshot);
  });

  it('rolls back bindQueuedExecution when subsequent contract apply rejects with conflict', () => {
    const f = createFixture();
    const exec = f.controller.admitInput('turn-superseded');
    // Settle the queued execution as cancelled without binding a runtime.
    const cancelled = f.store.apply(f.ref, {
      type: 'execution_terminal',
      execution: exec,
      status: 'cancelled',
      evidence: 'worker_superseded',
    });
    expect(['applied', 'historical']).toContain(cancelled.decision);
    expect(f.store.execution(f.ref, exec.executionId)?.phase).toBe('cancelled');
    expect(f.store.execution(f.ref, exec.executionId)?.runtime).toBeUndefined();

    const beforeSnapshot = f.store.snapshot(f.ref);

    // A contradictory turn_terminal ('completed' vs already 'cancelled') passes
    // gateway.admit (unboundCurrent), runs bindQueuedExecution(), and then
    // store.apply() rejects with contradictory_native_terminal.
    const msg: ControlledWorkerMessage = {
      type: 'turn_terminal',
      turnId: exec.turnId,
      status: 'completed',
      sessionContract: f.makeContract(f.worker, 2, { runtime: f.runtime, execution: exec }),
    };

    const result = f.controller.ingest(msg, f.worker);
    expect(result).toEqual({ kind: 'reject', reason: 'contradictory_native_terminal' });
    expect(f.store.execution(f.ref, exec.executionId)?.runtime).toBeUndefined();
    expect(f.store.snapshot(f.ref)).toEqual(beforeSnapshot);
  });

  it('rolls back acceptObservation watermark when subsequent contract apply rejects', () => {
    const f = createFixture();
    // Stop the active runtime so runtime_ready will be rejected by reducer
    // while activeRuntime still points at f.runtime.
    const lost = f.store.apply(f.ref, {
      type: 'runtime_lost',
      runtime: f.runtime,
      confirmed: true,
      reason: 'native_exit',
    });
    expect(lost.decision).toBe('applied');

    const beforeSnapshot = f.store.snapshot(f.ref);

    // prompt_ready advances observation_watermarks to sequence 10, then
    // store.apply(runtime_ready) returns stale/conflict for the stopped runtime.
    const staleReady: ControlledWorkerMessage = {
      type: 'prompt_ready',
      sessionContract: f.makeContract(f.worker, 10, { runtime: f.runtime }),
    };

    const rejected = f.controller.ingest(staleReady, f.worker);
    expect(rejected.kind).toBe('reject');
    expect(f.store.snapshot(f.ref)).toEqual(beforeSnapshot);

    // A lower sequence observation (5 < 10) must NOT be falsely rejected as
    // stale_observation_sequence because sequence 10 was rolled back.
    const validObservation: ControlledWorkerMessage = {
      type: 'remote_usage',
      sessionContract: f.makeContract(f.worker, 5, { runtime: f.runtime }),
    };
    const admitted = f.controller.ingest(validObservation, f.worker);
    expect(admitted.kind).toBe('current');
  });

  it('still commits deferred_events when ingest returns defer', () => {
    const f = createFixture();
    f.controller.reserveBinding('pending-bind', f.worker);

    const msg: ControlledWorkerMessage = {
      type: 'screen_update',
      status: 'working',
      content: 'thinking',
      sessionContract: f.makeContract(f.worker, 3, {}, 'pending-bind'),
    };

    const result = f.controller.ingest(msg, f.worker);
    expect(result).toEqual({ kind: 'defer', bindingId: 'pending-bind' });
    expect(f.store.deferredEvents(f.ref, 'pending-bind')).toHaveLength(1);
  });
});

describe('SessionController abandoned-binding, producer fencing, and deferred assignment lifecycle', () => {
  it('fences reserveBinding against in-memory aborted bindings, persisted stopped/retiring unbound bindings, and cross-generation producers', () => {
    const f = createFixture();

    // 1. In-memory aborted binding
    f.controller.reserveBinding('abandoned-1', f.worker);
    expect(f.controller.abandonBinding('abandoned-1', f.worker, 'abort-1')).toBe(true);
    expect(() => f.controller.reserveBinding('abandoned-1', f.worker)).toThrow('runtime_reservation_abandoned');

    // 2. Persisted stopped unbound binding after controller restart (empty abortedBindings)
    const restarted = new SessionController(f.ds, f.store);
    expect(() => restarted.reserveBinding('abandoned-1', f.worker)).toThrow('runtime_reservation_abandoned');

    // 3. Persisted retiring unbound binding after controller restart
    const retiringRef = restarted.reserveBinding('retiring-unbound', f.worker);
    const snap = f.store.snapshot(f.ref);
    for (const row of snap.tables.entities) {
      if (row.kind === 'runtime' && row.id === retiringRef.runtimeId) {
        const parsed = JSON.parse(row.value as string);
        parsed.phase = 'retiring';
        row.phase = 'retiring';
        row.value = JSON.stringify(parsed);
      }
    }
    f.store.restore(snap);
    expect(() => restarted.reserveBinding('retiring-unbound', f.worker)).toThrow('runtime_reservation_abandoned');

    // 4. Cross-generation producer reuse of an existing bindingId
    restarted.reserveBinding('gen1-binding', f.worker);
    const worker2 = restarted.bindWorker(2).worker;
    expect(() => restarted.reserveBinding('gen1-binding', worker2)).toThrow('runtime_binding_producer_mismatch');

    // 5. Same-worker idempotent reserveBinding on an active starting reservation still works
    const liveRef = restarted.reserveBinding('gen2-live', worker2);
    expect(restarted.reserveBinding('gen2-live', worker2)).toEqual(liveRef);
  });

  it('abandonBinding atomically rejects planned execution continuations and drops deferred assignments', async () => {
    const f = createFixture();
    const exec = f.controller.admitInput('ordinary-turn');
    f.store.bindQueuedExecution(f.ref, exec, f.runtime);
    f.store.apply(f.ref, { type: 'execution_phase', execution: exec, runtime: f.runtime, phase: 'submitting' });

    const continuation: RuntimeExecutionContinuation = {
      reason: 'traex-auto-model',
      execution: exec,
      from: f.runtime,
      nativeSessionId: 'native-sess-1',
    };
    f.controller.reserveBinding('replacement', f.worker, continuation);
    // Planned continuation is not yet approved or rejected.
    expect(f.store.executionContinuation(f.ref, 'replacement')).toBeUndefined();

    // Hold a control op so deferred assignment waits for settlement.
    const { operation } = f.controller.beginControl('suspend');
    const retry = vi.fn();
    f.controller.deferRuntimeAssignment('replacement', retry);

    expect(f.controller.abandonBinding('replacement', f.worker, 'abort-replacement')).toBe(true);
    expect(f.store.executionContinuation(f.ref, 'replacement')).toEqual({
      execution: exec,
      status: 'rejected',
    });

    // Settling the control op triggers refresh(), but the abandoned binding's
    // deferred assignment was already deleted and must never execute.
    f.controller.controlResult(operation.operationId, 'rejected');
    await flushMicrotasks();
    expect(retry).not.toHaveBeenCalled();
  });

  it('blocks nativeSignal and ingest deferral synchronously for abortedBindings even when durable abandon write fails', () => {
    const f = createFixture();
    const pendingRef = f.controller.reserveBinding('fail-abandon', f.worker);
    expect(f.controller.nativeSignal('fail-abandon')).toEqual({ version: 2, runtime: pendingRef });

    // Cause abandonBinding's SQLite write to fail so persisted phase stays 'starting',
    // while in-memory abortedBindings has already recorded 'fail-abandon'.
    const db = openDatabaseSyncOrThrow(f.store.filename);
    handles.push(db);
    db.exec("CREATE TRIGGER block_runtime_lost BEFORE INSERT ON events WHEN NEW.type='runtime_lost' BEGIN SELECT RAISE(ABORT,'abandon_write_failed'); END");

    expect(() => f.controller.abandonBinding('fail-abandon', f.worker, 'abort-fail')).toThrow('abandon_write_failed');
    expect(f.store.binding(f.ref, 'fail-abandon')?.phase).toBe('starting');

    // nativeSignal must refuse the in-memory aborted binding immediately.
    expect(f.controller.nativeSignal('fail-abandon')).toBeUndefined();

    // ingest must reject deferrable and non-deferrable events without writing deferred_events.
    const deferrable: ControlledWorkerMessage = {
      type: 'screen_update',
      status: 'working',
      content: '',
      sessionContract: f.makeContract(f.worker, 11, {}, 'fail-abandon'),
    };
    expect(f.controller.ingest(deferrable, f.worker)).toEqual({
      kind: 'reject',
      reason: 'runtime_reservation_abandoned',
    });
    expect(f.store.deferredEvents(f.ref, 'fail-abandon')).toEqual([]);

    const workerScoped: ControlledWorkerMessage = {
      type: 'ready',
      sessionContract: f.makeContract(f.worker, 12, {}, 'fail-abandon'),
    };
    expect(f.controller.ingest(workerScoped, f.worker)).toEqual({
      kind: 'reject',
      reason: 'runtime_reservation_abandoned',
    });

    // Failure reports from a failed start remain allowed even after abandonment.
    const failureReport: ControlledWorkerMessage = {
      type: 'error',
      message: 'spawn_failed',
      sessionContract: f.makeContract(f.worker, 13, {}, 'fail-abandon'),
    };
    expect(f.controller.ingest(failureReport, f.worker).kind).toBe('worker');

    // reserveBinding also rejects the aborted binding.
    expect(() => f.controller.reserveBinding('fail-abandon', f.worker)).toThrow('runtime_reservation_abandoned');
    db.exec('DROP TRIGGER block_runtime_lost');
  });

  it('blocks nativeSignal for persisted stopped and retiring unbound reservations across controller restart', () => {
    const f = createFixture();
    f.controller.reserveBinding('stopped-unbound', f.worker);
    expect(f.controller.abandonBinding('stopped-unbound', f.worker, 'abort-s')).toBe(true);

    const retiringRef = f.controller.reserveBinding('retiring-unbound-sig', f.worker);
    const snap = f.store.snapshot(f.ref);
    for (const row of snap.tables.entities) {
      if (row.kind === 'runtime' && row.id === retiringRef.runtimeId) {
        const parsed = JSON.parse(row.value as string);
        parsed.phase = 'retiring';
        row.phase = 'retiring';
        row.value = JSON.stringify(parsed);
      }
    }
    f.store.restore(snap);

    const restarted = new SessionController(f.ds, f.store);
    expect(restarted.nativeSignal('stopped-unbound')).toBeUndefined();
    expect(restarted.nativeSignal('retiring-unbound-sig')).toBeUndefined();
  });

  it('ignores deferRuntimeAssignment when owner mismatches, binding is aborted/stopped/retiring, or session is closed', async () => {
    const f = createFixture();
    const retryIgnored = vi.fn();

    // 1. Aborted binding
    f.controller.reserveBinding('b-aborted', f.worker);
    f.controller.abandonBinding('b-aborted', f.worker, 'ev-aborted');
    f.controller.deferRuntimeAssignment('b-aborted', retryIgnored);

    // 2. Retiring binding (previous runtime becomes retiring when replaced)
    f.controller.reserveBinding('b-next', f.worker);
    f.controller.bindRuntime('b-next', f.worker, identity('proc:200', 'native-sess-2'));
    expect(f.store.binding(f.ref, 'primary')?.phase).toBe('retiring');
    f.controller.deferRuntimeAssignment('primary', retryIgnored);

    // 3. Closed session
    const { operation: closeOp } = f.controller.beginControl('close');
    f.controller.controlResult(closeOp.operationId, 'confirmed');
    f.controller.deferRuntimeAssignment('b-next', retryIgnored);

    f.controller.refresh();
    await flushMicrotasks();
    expect(retryIgnored).not.toHaveBeenCalled();

    // 4. Owner mismatch (session swapped before detach) and explicit detach
    const f2 = createFixture();
    const retrySwapped = vi.fn();
    f2.ds.session = { ...f2.ds.session, sessionId: 'sess-replacement' };
    f2.controller.deferRuntimeAssignment('primary', retrySwapped);
    f2.ds.session = { ...f2.ds.session, sessionId: f2.ref.sessionId };
    f2.controller.refresh();
    await flushMicrotasks();
    expect(retrySwapped).not.toHaveBeenCalled();

    f2.controller.detach();
    f2.controller.deferRuntimeAssignment('primary', retrySwapped);
    await flushMicrotasks();
    expect(retrySwapped).not.toHaveBeenCalled();
  });

  it('re-validates owner, abortedBindings, lifecycle/activeOperationId, and worker generation inside refresh() microtasks', async () => {
    // Case A: detach() before microtask drains
    const fDetach = createFixture();
    const retryDetach = vi.fn();
    fDetach.controller.deferRuntimeAssignment('primary', retryDetach);
    fDetach.controller.refresh();
    fDetach.controller.detach();
    await flushMicrotasks();
    expect(retryDetach).not.toHaveBeenCalled();

    // Case B: abandonBinding() before microtask drains
    const fAbandon = createFixture();
    fAbandon.controller.reserveBinding('b-race', fAbandon.worker);
    const retryAbandon = vi.fn();
    fAbandon.controller.deferRuntimeAssignment('b-race', retryAbandon);
    fAbandon.controller.refresh();
    fAbandon.controller.abandonBinding('b-race', fAbandon.worker, 'ev-race-abandon');
    await flushMicrotasks();
    expect(retryAbandon).not.toHaveBeenCalled();

    // Case C: new control operation starts before microtask drains
    const fOp = createFixture();
    const retryOp = vi.fn();
    fOp.controller.deferRuntimeAssignment('primary', retryOp);
    fOp.controller.refresh();
    fOp.controller.beginControl('restart');
    await flushMicrotasks();
    expect(retryOp).not.toHaveBeenCalled();

    // Case D: worker generation rotates before microtask drains
    const fGen = createFixture();
    const retryGen = vi.fn();
    fGen.controller.deferRuntimeAssignment('primary', retryGen);
    fGen.controller.refresh();
    fGen.controller.bindWorker(2);
    await flushMicrotasks();
    expect(retryGen).not.toHaveBeenCalled();

    // Control case: healthy active state still invokes the deferred retry
    const fOk = createFixture();
    const retryOk = vi.fn();
    fOk.controller.deferRuntimeAssignment('primary', retryOk);
    fOk.controller.refresh();
    await flushMicrotasks();
    expect(retryOk).toHaveBeenCalledOnce();
  });

  it('bindWorker() clears previous worker deferredRuntimeAssignments on generation change but preserves them on same generation', async () => {
    const f = createFixture();
    const { operation } = f.controller.beginControl('suspend');
    const retryOldWorker = vi.fn();
    f.controller.deferRuntimeAssignment('primary', retryOldWorker);

    // Same generation does not drop deferred assignments
    f.controller.bindWorker(1);
    // Rotating to generation 2 clears worker 1's deferred assignments
    f.controller.bindWorker(2);
    f.controller.controlResult(operation.operationId, 'rejected');
    await flushMicrotasks();
    expect(retryOldWorker).not.toHaveBeenCalled();

    // Same-generation re-bind retains and flushes once control settles
    const fSame = createFixture();
    const { operation: op2 } = fSame.controller.beginControl('suspend');
    const retrySameWorker = vi.fn();
    fSame.controller.deferRuntimeAssignment('primary', retrySameWorker);
    fSame.controller.bindWorker(1);
    fSame.controller.controlResult(op2.operationId, 'rejected');
    await flushMicrotasks();
    expect(retrySameWorker).toHaveBeenCalledOnce();
  });
});

describe('SessionController deliverContinuationFailure() pre-checks, key isolation, and detach cleanup', () => {
  const CODE_TIMEOUT = 'traex_auto_model_continuation_timeout';
  const CODE_REJECTED = 'traex_auto_model_continuation_rejected';

  function failedExecutionFixture(errorCode = CODE_TIMEOUT) {
    const f = createFixture();
    const exec = f.controller.admitInput('cont-turn');
    f.store.bindQueuedExecution(f.ref, exec, f.runtime);
    f.store.apply(f.ref, {
      type: 'execution_terminal',
      execution: exec,
      runtime: f.runtime,
      status: 'failed',
      evidence: 'continuation_abandoned',
      errorCode,
    });
    return { ...f, exec };
  }

  it('rejects unproven or mismatched continuation failures BEFORE calling deliver() and without polluting dedup state', async () => {
    const f = createFixture();
    const exec = f.controller.admitInput('cont-turn');
    f.store.bindQueuedExecution(f.ref, exec, f.runtime);
    f.store.apply(f.ref, { type: 'execution_phase', execution: exec, runtime: f.runtime, phase: 'submitting' });

    const deliver = vi.fn(async () => {});

    // 1. Execution not yet terminal
    await expect(f.controller.deliverContinuationFailure(exec, CODE_TIMEOUT, deliver))
      .rejects.toThrow('execution_continuation_failure_unproven');
    expect(deliver).not.toHaveBeenCalled();

    // 2. Execution failed with CODE_TIMEOUT, but caller passes wrong errorCode
    f.store.apply(f.ref, {
      type: 'execution_terminal',
      execution: exec,
      runtime: f.runtime,
      status: 'failed',
      evidence: 'continuation_abandoned',
      errorCode: CODE_TIMEOUT,
    });
    await expect(f.controller.deliverContinuationFailure(exec, CODE_REJECTED, deliver))
      .rejects.toThrow('execution_continuation_failure_unproven');
    expect(deliver).not.toHaveBeenCalled();

    // 3. Mismatched ExecutionRef (wrong turnId)
    await expect(f.controller.deliverContinuationFailure({ ...exec, turnId: 'other-turn' }, CODE_TIMEOUT, deliver))
      .rejects.toThrow('execution_continuation_failure_unproven');
    expect(deliver).not.toHaveBeenCalled();

    // 4. Subsequent valid call still runs deliver() cleanly (dedup set unpolluted)
    await f.controller.deliverContinuationFailure(exec, CODE_TIMEOUT, deliver);
    expect(deliver).toHaveBeenCalledOnce();
    expect(f.store.continuationFailureDelivered(f.ref, exec, CODE_TIMEOUT)).toBe(true);
  });

  it('rejects deliverContinuationFailure with zero side effects when controller is detached or owner session changed', async () => {
    const f1 = failedExecutionFixture();
    const deliver1 = vi.fn(async () => {});
    f1.controller.detach();
    await expect(f1.controller.deliverContinuationFailure(f1.exec, CODE_TIMEOUT, deliver1))
      .rejects.toThrow('execution_continuation_failure_unproven');
    expect(deliver1).not.toHaveBeenCalled();
    expect(f1.store.continuationFailureDelivered(f1.ref, f1.exec, CODE_TIMEOUT)).toBe(false);

    const f2 = failedExecutionFixture();
    const deliver2 = vi.fn(async () => {});
    f2.ds.session = { ...f2.ds.session, sessionId: 'sess-other' };
    await expect(f2.controller.deliverContinuationFailure(f2.exec, CODE_TIMEOUT, deliver2))
      .rejects.toThrow('execution_continuation_failure_unproven');
    expect(deliver2).not.toHaveBeenCalled();
    expect(f2.store.continuationFailureDelivered(f2.ref, f2.exec, CODE_TIMEOUT)).toBe(false);
  });

  it('isolates appliedContinuationFailureEffects by (executionId, errorCode) so different errorCodes never suppress each other', async () => {
    const f = failedExecutionFixture(CODE_TIMEOUT);

    // Block delivery receipt persistence so CODE_TIMEOUT lands in appliedContinuationFailureEffects.
    const db = openDatabaseSyncOrThrow(f.store.filename);
    handles.push(db);
    db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON entities WHEN NEW.kind='continuation_failure_delivery' BEGIN SELECT RAISE(ABORT,'receipt_failed'); END");

    const deliverTimeout = vi.fn(async () => {});
    await expect(f.controller.deliverContinuationFailure(f.exec, CODE_TIMEOUT, deliverTimeout))
      .rejects.toThrow('receipt_failed');
    expect(deliverTimeout).toHaveBeenCalledOnce();

    db.exec('DROP TRIGGER fail_receipt');

    // Update the persisted terminal errorCode to CODE_REJECTED on the same executionId
    // to prove the in-memory applied set is keyed by (executionId, errorCode), not executionId alone.
    const snap = f.store.snapshot(f.ref);
    for (const row of snap.tables.entities) {
      if (row.kind === 'execution' && row.id === f.exec.executionId) {
        const parsed = JSON.parse(row.value as string);
        parsed.terminal.errorCode = CODE_REJECTED;
        row.value = JSON.stringify(parsed);
      }
    }
    f.store.restore(snap);

    const deliverRejected = vi.fn(async () => {});
    await f.controller.deliverContinuationFailure(f.exec, CODE_REJECTED, deliverRejected);
    expect(deliverRejected).toHaveBeenCalledOnce();
    expect(f.store.continuationFailureDelivered(f.ref, f.exec, CODE_REJECTED)).toBe(true);
  });

  it('clears appliedContinuationFailureEffects on detach() and blocks retries after detach', async () => {
    const f = failedExecutionFixture(CODE_TIMEOUT);
    const db = openDatabaseSyncOrThrow(f.store.filename);
    handles.push(db);
    db.exec("CREATE TRIGGER fail_receipt_detach BEFORE INSERT ON entities WHEN NEW.kind='continuation_failure_delivery' BEGIN SELECT RAISE(ABORT,'receipt_failed'); END");

    const deliver = vi.fn(async () => {});
    await expect(f.controller.deliverContinuationFailure(f.exec, CODE_TIMEOUT, deliver))
      .rejects.toThrow('receipt_failed');
    expect(deliver).toHaveBeenCalledOnce();

    db.exec('DROP TRIGGER fail_receipt_detach');
    f.controller.detach();

    await expect(f.controller.deliverContinuationFailure(f.exec, CODE_TIMEOUT, deliver))
      .rejects.toThrow('execution_continuation_failure_unproven');
    expect(deliver).toHaveBeenCalledOnce();
    expect(f.store.continuationFailureDelivered(f.ref, f.exec, CODE_TIMEOUT)).toBe(false);
  });
});
