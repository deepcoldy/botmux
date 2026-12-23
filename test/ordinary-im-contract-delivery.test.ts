import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionController } from '../src/core/session-controller.js';
import { registerSessionContractPrimary } from '../src/core/session-contract-primary.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { sameWorker, contractTerminalStatus } from '../src/services/session-contract.js';
import { loadWorkerPoolFunction, loadWorkerPoolClosure } from './helpers/worker-pool-function-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { decideOrdinaryImRejectionAction, isOrdinaryImExecutionConsumed } from '../src/services/queued-activation-reconcile.js';
import { t } from '../src/i18n/index.js';

const stores: SessionContractStore[] = [];
const directories: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const store of stores.splice(0)) store.close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture(appId = 'cli_receipt_test') {
  vi.useFakeTimers();
  const data = mkdtempSync(join(tmpdir(), 'ordinary-im-contract-'));
  directories.push(data); vi.stubEnv('SESSION_DATA_DIR', data);
  const ref = { appId, sessionId: 'receipt-session' };
  const ds = { larkAppId: ref.appId, chatId: 'oc_test', scope: 'chat', workerGeneration: 1,
    session: { sessionId: ref.sessionId, larkAppId: ref.appId, status: 'active', workerGeneration: 1 },
  } as DaemonSession;
  const store = new SessionContractStore(data, ref.appId); stores.push(store);
  const controller = new SessionController(ds, store);
  const producer = controller.bindWorker(1).worker;
  const runtime = controller.reserveBinding('receipt-binding', producer);
  controller.bindRuntime('receipt-binding', producer, { backend: 'tmux', physicalId: '111:start', nativeSessionId: 'old-native', proof: 'process_start' });
  const eventScope = new WorkerSessionEventScope(ref, producer);
  const binding = eventScope.beginRuntime(); eventScope.assign(binding.bindingId, runtime);
  const wire: any[] = [];
  const worker: any = { killed: false, send: vi.fn((message, callback) => {
    const command = { ...message, sessionCommand: controller.command(message) };
    wire.push(command); callback?.(null); return true;
  }) };
  ds.worker = worker;
  const pending = new Map();
  const failures = vi.fn();
  const reports = vi.fn();
  const delivered: string[] = [];
  const env: Record<string, any> = {
    pendingOrdinaryImDeliveries: pending, controllerForSession: () => controller,
    ensurePrincipalLaneInboundTurnBinding: vi.fn(), workerIpcBootstrapStates: new WeakMap(),
    ORDINARY_IM_TRANSPORT_TIMEOUT_MS: 100, ORDINARY_IM_MAX_ATTEMPTS: 3,
    logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }, tag: () => 'receipt',
    getBot: () => ({ config: {} }),
    failOrdinaryImDelivery: failures, recordWorkerCommittedTurn: vi.fn(),
    decideOrdinaryImRejectionAction, isOrdinaryImExecutionConsumed, reportOrdinaryTurnUndelivered: reports,
  };
  env.assistantLiveInputAdmission = loadWorkerPoolFunction('assistantLiveInputAdmission', env);
  for (const name of ['ordinaryImDeliveryKey', 'clearOrdinaryImDelivery', 'clearOrdinaryImDeliveryTimer',
    'retryOrFailOrdinaryImDelivery', 'sendOrdinaryImDeliveryAttempt', 'sendOrdinaryImDeliveryTracked',
    'acknowledgeOrdinaryImDeliveryReceipt', 'completeOrdinaryImDelivery', 'completeWorkerOrdinaryImDelivery',
    'settleOrdinaryImDeliveriesForWorker', 'rejectOrdinaryImDelivery']) {
    env[name] = loadWorkerPoolFunction(name, env);
  }
  const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', { workerSessionEventScope: eventScope });
  const gatewayEnv = { ...env, sessionController: controller, contractWorker: producer, workerGeneration: 1, ds, worker, sameWorker, contractTerminalStatus,
    cb: { onTurnTerminal: vi.fn() },
    ownsWorkerSession: () => ds.worker === worker,
    isSessionTransferring: () => false, managedAuxUiSuppressed: () => true, finalizeCotMessage: vi.fn(),
    settleHistoricalTurnDisplay: vi.fn(async () => {}),
    settleCurrentTurnDisplay: vi.fn(async () => ({})),
    handleLegacyWorkerMessage: async (message: any) => {
      delivered.push(message.type);
      if (message.type === 'turn_input_received') env.acknowledgeOrdinaryImDeliveryReceipt(ds, message.turnId, 1);
      if (message.type === 'turn_input_committed') env.completeOrdinaryImDelivery(ds, message.turnId, 1);
      if (message.type === 'turn_input_rejected') await env.rejectOrdinaryImDelivery(ds, message.turnId, 1, message);
    },
  };
  const handle = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', gatewayEnv);
  const receipt = (type: string, command = wire.at(-1), sourceBinding = binding) => {
    const execution = command.sessionCommand?.execution;
    if (execution) eventScope.rememberExecution(execution);
    return eventScope.run(sourceBinding, () => metadata({ type, turnId: command.turnId }), execution);
  };
  return { ds, store, controller, producer, eventScope, binding, worker, wire, pending, failures, reports, delivered, env, handle, receipt };
}

describe('ordinary IM delivery through the strict session contract', () => {
  it.each(['failed', 'cancelled'] as const)('preserves native consumption with the real primary queue while runtime and %s terminal change', async status => {
    const s = fixture(`cli_receipt_primary_${status}`); const turnId = `om_primary_${status}`;
    s.ds.session.chatId = s.ds.chatId; s.ds.session.scope = 'chat';
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let primary: any = { type: 'botmux.session.primary', session: { ...s.ds.session } };
    let writes = 0;
    registerSessionContractPrimary(s.ds.larkAppId, {
      writeExactFromCurrent: async (_key: string, transform: (current: any) => any) => {
        if (++writes === 1) await gate;
        primary = transform({ value: primary });
        return { kind: 'written' };
      },
    } as any, vi.fn());
    s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    const execution = s.wire.at(-1).sessionCommand.execution;
    const nextRuntime = s.controller.reserveBinding('primary-replacement', s.producer);
    const native = s.handle(s.receipt('native_input_consumed'));
    await Promise.resolve(); await Promise.resolve();
    expect(writes).toBe(1);
    expect(s.pending.size).toBe(1);
    if (status === 'cancelled') {
      const cancel = s.controller.beginControl('cancel', undefined, execution).operation;
      s.controller.controlStarted(cancel.operationId);
    }
    const terminal = s.handle({ ...s.receipt('turn_terminal'), status });
    s.controller.bindRuntime('primary-replacement', s.producer,
      { backend: 'tmux', physicalId: '222:start', proof: 'process_start' });
    const replacement = s.eventScope.beginRuntime(); s.eventScope.assign(replacement.bindingId, nextRuntime);
    const rejection = s.handle({ ...s.receipt('turn_input_rejected', s.wire.at(-1), replacement), reason: 'execution_reconciliation_required' });
    await Promise.resolve(); await Promise.resolve();
    expect(writes).toBe(1); // Later snapshots cannot overtake the native receipt.
    expect(s.reports).not.toHaveBeenCalled();
    release(); await Promise.all([native, terminal, rejection]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.pending.size).toBe(0);
    expect(s.reports).not.toHaveBeenCalled();
    expect(s.delivered).not.toContain('native_input_consumed');
    expect(s.worker.send).toHaveBeenCalledTimes(1);
    expect(primary.session.sessionRuntimeContract.session.ref.sessionId).toBe(s.ds.session.sessionId);
  });

  it.each(['failed', 'cancelled'] as const)('settles persisted native consumption across a runtime switch during primary flush (%s)', async status => {
    const s = fixture(); const turnId = `om_delayed_consumption_${status}`;
    s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    await s.handle(s.receipt('turn_input_received'));
    const execution = s.wire.at(-1).sessionCommand.execution;
    const nextRuntime = s.controller.reserveBinding('delayed-replacement', s.producer);
    let release!: () => void;
    const flush = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(s.controller, 'flushPrimary').mockImplementation(() => flush);
    const native = s.handle(s.receipt('native_input_consumed'));
    expect(s.store.execution(s.controller.ref, execution.executionId)?.phase).toBe('accepted');
    expect(s.pending.size).toBe(1);
    if (status === 'cancelled') {
      const cancel = s.controller.beginControl('cancel', undefined, execution).operation;
      s.controller.controlStarted(cancel.operationId);
    }
    const terminal = s.handle({ ...s.receipt('turn_terminal'), status });
    expect(s.store.execution(s.controller.ref, execution.executionId)?.phase).toBe(status);
    s.controller.bindRuntime('delayed-replacement', s.producer,
      { backend: 'tmux', physicalId: '222:start', proof: 'process_start' });
    const replacement = s.eventScope.beginRuntime(); s.eventScope.assign(replacement.bindingId, nextRuntime);
    release(); await Promise.all([native, terminal]);
    expect(s.pending.size).toBe(0);
    // Settling an already-persisted fact must not re-authorize callbacks on
    // the retired runtime after the second gateway check refuses them.
    expect(s.delivered).not.toContain('native_input_consumed');
    await s.handle({ ...s.receipt('turn_input_rejected', s.wire.at(-1), replacement), reason: 'execution_reconciliation_required' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.reports).not.toHaveBeenCalled();
    expect(s.worker.send).toHaveBeenCalledTimes(1);
  });

  it('retains the delivery obligation when primary persistence of native consumption fails', async () => {
    const s = fixture(); const turnId = 'om_failed_consumption_flush';
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    vi.spyOn(s.controller, 'flushPrimary').mockRejectedValueOnce(new Error('primary unavailable'));
    await expect(s.handle(s.receipt('native_input_consumed'))).rejects.toThrow('primary unavailable');
    expect(s.pending.size).toBe(1);
    expect(s.env.recordWorkerCommittedTurn).not.toHaveBeenCalled();
    expect(s.delivered).not.toContain('native_input_consumed');
  });

  it.each(['valid', 'receipt', 'worker', 'session', 'generation', 'execution', 'attempt', 'payload_attempt', 'sequence', 'missing'])(
    'settles native consumption only with exact authenticated delivery proof (%s)', async invalid => {
      const s = fixture(); const turnId = 'om_native_proof';
      s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
      const message = s.receipt('native_input_consumed');
      if (invalid === 'receipt') message.type = 'turn_input_received';
      if (invalid === 'worker') message.sessionContract.producer.workerId = 'foreign';
      if (invalid === 'session') message.sessionContract.session.sessionId = 'foreign';
      if (invalid === 'generation') message.sessionContract.producer.generation = 2;
      if (invalid === 'execution') message.sessionContract.scope.execution.executionId = 'foreign';
      if (invalid === 'attempt') message.sessionContract.scope.execution.dispatchAttempt = 1;
      if (invalid === 'payload_attempt') message.dispatchAttempt = 1;
      if (invalid === 'sequence') message.sessionContract.eventId = 'foreign';
      if (invalid === 'missing') delete message.sessionContract;
      await s.handle(message);
      expect(s.pending.size).toBe(invalid === 'valid' ? 0 : 1);
      expect(s.env.recordWorkerCommittedTurn).toHaveBeenCalledTimes(invalid === 'valid' ? 1 : 0);
    },
  );

  it('does not settle another admission of the same turn from a valid native receipt', async () => {
    const s = fixture(); const turnId = 'om_native_different_admission';
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    const other = s.controller.admitInput(turnId, undefined, 'different-admission');
    const receipt = s.eventScope.run(s.binding, () => ({ type: 'native_input_consumed', turnId,
      sessionContract: s.eventScope.envelope({ bindingId: s.binding.bindingId,
        runtime: s.controller.currentRuntime(), execution: other }) }));
    await s.handle(receipt);
    expect(s.store.execution(s.controller.ref, other.executionId)?.phase).toBe('accepted');
    expect(s.pending.size).toBe(1);
    expect(s.env.recordWorkerCommittedTurn).not.toHaveBeenCalled();
  });

  it.each(['failed', 'cancelled'] as const)('keeps native consumption settled after a later %s terminal without a COMMIT ACK', async status => {
    const s = fixture(); const turnId = `om_consumed_${status}`;
    s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    await s.handle(s.receipt('turn_input_received'));
    await s.handle(s.receipt('native_input_consumed'));
    expect(s.pending.size).toBe(0);
    const execution = s.wire.at(-1).sessionCommand.execution;
    if (status === 'cancelled') {
      const cancel = s.controller.beginControl('cancel', undefined, execution).operation;
      s.controller.controlStarted(cancel.operationId);
    }
    await s.handle({ ...s.receipt('turn_terminal'), status });
    expect(s.store.execution(s.controller.ref, execution.executionId)).toMatchObject({
      phase: status, terminal: { evidence: 'native_terminal' },
    });
    const runtime = s.controller.reserveBinding('post-terminal-runtime', s.producer);
    s.controller.bindRuntime('post-terminal-runtime', s.producer,
      { backend: 'tmux', physicalId: '222:start', proof: 'process_start' });
    const binding = s.eventScope.beginRuntime(); s.eventScope.assign(binding.bindingId, runtime);
    await s.handle({ ...s.receipt('turn_input_rejected', s.wire.at(-1), binding), reason: 'execution_reconciliation_required' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.reports).not.toHaveBeenCalled();
    expect(s.pending.size).toBe(0);
    expect(s.worker.send).toHaveBeenCalledTimes(1);
  });

  it('reports a superseded input that had no native receipt before reconciliation rejection', async () => {
    const s = fixture(); const turnId = 'om_superseded_unconsumed';
    s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    await s.handle(s.receipt('turn_input_received'));
    const execution = s.wire.at(-1).sessionCommand.execution;
    await s.handle({ ...s.receipt('turn_input_superseded'), reason: 'bridge_head_of_line_dropped' });
    expect(s.store.execution(s.controller.ref, execution.executionId)).toMatchObject({
      phase: 'cancelled', terminal: { evidence: 'worker_superseded' },
    });
    expect(s.pending.size).toBe(1);
    await s.handle({ ...s.receipt('turn_input_rejected'), reason: 'execution_reconciliation_required' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.reports).toHaveBeenCalledExactlyOnceWith(s.ds, turnId,
      'worker_rejected:execution_reconciliation_required', 'worker.input_execution_unconfirmed');
    expect(s.pending.size).toBe(0);
    expect(s.worker.send).toHaveBeenCalledTimes(1);
  });

  it('quietly settles a late native consumption receipt from a retired runtime', async () => {
    const s = fixture(); const turnId = 'om_late_native_retired';
    s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    const execution = s.wire.at(-1).sessionCommand.execution;
    s.eventScope.recordSubmission(turnId);
    s.store.bindQueuedExecution(s.controller.ref, execution, s.binding.runtime!);
    s.store.apply(s.controller.ref, { type: 'execution_phase', runtime: s.binding.runtime!, execution, phase: 'submitting' }, 'write');
    // A genuine runtime replacement activates BEFORE the old runtime's consume receipt arrives.
    const nextRuntime = s.controller.reserveBinding('late-replacement', s.producer);
    s.controller.bindRuntime('late-replacement', s.producer,
      { backend: 'tmux', physicalId: '222:start', proof: 'process_start' });
    const replacement = s.eventScope.beginRuntime();
    s.eventScope.assign(replacement.bindingId, nextRuntime);
    // Authenticated late native consume stamped with the retired runtime is
    // refused for current-runtime callbacks but settles the delivery tracker.
    await s.handle(s.receipt('native_input_consumed', s.wire.at(-1)));
    expect(s.pending.size).toBe(0);
    expect(s.env.recordWorkerCommittedTurn).toHaveBeenCalledTimes(1);
    // The old runtime's failed terminal still lands as an immutable historical fact.
    await s.handle({ ...s.receipt('turn_terminal', s.wire.at(-1)), status: 'failed' });
    expect(s.store.execution(s.controller.ref, execution.executionId)?.phase).toBe('failed');
    // The new runtime's reconciliation rejection must not turn a real consume into a false unknown.
    await s.handle({ ...s.receipt('turn_input_rejected', s.wire.at(-1), replacement), reason: 'execution_reconciliation_required' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.reports).not.toHaveBeenCalled();
    expect(s.pending.size).toBe(0);
    expect(s.worker.send).toHaveBeenCalledTimes(1);
  });

  it('settles a late native receipt from a replaced worker generation without touching the new one', async () => {
    const s = fixture(); const turnId = 'om_late_native_worker_gen';
    s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    const oldRecord = [...s.pending.values()][0]!;
    const execution = s.wire.at(-1).sessionCommand.execution;
    s.eventScope.recordSubmission(turnId);
    s.store.bindQueuedExecution(s.controller.ref, execution, s.binding.runtime!);
    // A new worker generation takes over the contract store and active runtime.
    s.ds.workerGeneration = s.ds.session.workerGeneration = 2;
    const producer2 = s.controller.bindWorker(2).worker;
    const nextRuntime = s.controller.reserveBinding('gen2-runtime', producer2);
    s.controller.bindRuntime('gen2-runtime', producer2,
      { backend: 'tmux', physicalId: '333:start', proof: 'process_start' });
    const replacement = s.eventScope.beginRuntime();
    s.eventScope.assign(replacement.bindingId, nextRuntime);
    // The OLD generation's authenticated late consume still settles its own record.
    await s.handle(s.receipt('native_input_consumed', s.wire.at(-1)));
    expect(s.pending.has(oldRecord.key)).toBe(false);
    expect(s.pending.size).toBe(0);
    expect(s.env.recordWorkerCommittedTurn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.reports).not.toHaveBeenCalled();
  });

  it.each(['thread', 'chat'] as const)('routes the unconfirmed outcome through the original %s reply target', async scope => {
    const s = fixture(); const turnId = 'om_routed_failure';
    s.ds.scope = scope; s.ds.session.rootMessageId = 'om_original_root';
    const send = vi.fn(async () => 'om_notice');
    Object.assign(s.env, { requireCallbacks: () => ({ sessionReply: send }),
      isMeetingDrivenTurn: () => false, isSilentScheduledTurn: () => false,
      botLocale: () => 'zh', tr: t });
    s.env.reportOrdinaryTurnUndelivered = loadWorkerPoolFunction('reportOrdinaryTurnUndelivered', s.env);
    s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    await s.handle({ ...s.receipt('turn_input_rejected'), reason: 'execution_reconciliation_required' });
    expect(send).toHaveBeenCalledExactlyOnceWith(scope === 'thread' ? 'om_original_root' : s.ds.chatId,
      expect.any(String), 'text', s.ds.larkAppId, turnId);
    expect(s.worker.send).toHaveBeenCalledTimes(1);
  });

  it.each(['queued', 'submitting', 'reconciling'] as const)(
    'settles an unconfirmed restart rejection visibly once without replay (%s)', async phase => {
      const s = fixture(); const turnId = 'om_restart_unconfirmed';
      s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
      s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'init', prompt: 'question', turnId });
      await s.handle(s.receipt('turn_input_received'));
      const execution = s.wire.at(-1).sessionCommand.execution;
      // The actual worker gate closes as soon as writing begins, including
      // when no native receipt ever arrives before the backend exits.
      s.eventScope.recordSubmission(turnId);
      if (phase !== 'queued') {
        s.store.bindQueuedExecution(s.controller.ref, execution, s.binding.runtime!);
        s.store.apply(s.controller.ref, { type: 'execution_phase', runtime: s.binding.runtime!, execution, phase: 'submitting' }, 'write');
        if (phase === 'reconciling') {
          s.store.apply(s.controller.ref, { type: 'runtime_lost', runtime: s.binding.runtime!, confirmed: false, reason: 'cli_exit' }, 'exit');
          s.store.markUnresolvedExecutions(s.controller.ref, s.binding.runtime!);
        }
      }
      const nextRuntime = s.controller.reserveBinding('replacement-binding', s.producer);
      s.controller.bindRuntime('replacement-binding', s.producer,
        { backend: 'tmux', physicalId: '222:start', proof: 'process_start' });
      const replacement = s.eventScope.beginRuntime();
      s.eventScope.assign(replacement.bindingId, nextRuntime);
      expect(s.eventScope.canSubmit(turnId)).toBe(false);
      const reject = { ...s.receipt('turn_input_rejected', s.wire.at(-1), replacement), reason: 'execution_reconciliation_required' };
      await s.handle(reject);
      await s.handle({ ...s.receipt('turn_input_rejected', s.wire.at(-1), replacement), reason: reject.reason });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(s.reports).toHaveBeenCalledExactlyOnceWith(s.ds, turnId,
        'worker_rejected:execution_reconciliation_required', 'worker.input_execution_unconfirmed');
      expect(s.pending.size).toBe(0);
      expect(s.worker.send).toHaveBeenCalledTimes(1);
      expect(s.store.execution(s.controller.ref, execution.executionId)?.phase).toBe(phase);
    },
  );

  it.each(['accepted', 'running', 'waiting_input', 'blocked'] as const)(
    'quietly settles a duplicate refusal with exact persisted evidence (%s)', async phase => {
      const s = fixture(); const turnId = 'om_restart_confirmed';
      s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
      s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
      const execution = s.wire.at(-1).sessionCommand.execution;
      // The canonical native receipt is persisted, while its later delivery
      // callback is still waiting (for example on a primary-store flush).
      expect(s.controller.ingest(s.receipt('native_input_consumed'), s.producer).kind).toBe('current');
      expect(s.pending.size).toBe(1);
      if (phase !== 'accepted') {
        s.store.apply(s.controller.ref, { type: 'execution_phase', runtime: s.binding.runtime!, execution, phase }, 'confirmed');
      }
      expect(s.store.execution(s.controller.ref, execution.executionId)?.phase).toBe(phase);
      await s.handle({ ...s.receipt('turn_input_rejected'), reason: 'execution_reconciliation_required' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(s.reports).not.toHaveBeenCalled();
      expect(s.pending.size).toBe(0);
      expect(s.worker.send).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { status: 'completed', errorCode: undefined, phase: 'succeeded', evidence: 'native_terminal', quiet: true },
    { status: 'failed', errorCode: 'pre_submit_failure', phase: 'failed', evidence: 'native_terminal', quiet: false },
    { status: 'cancelled', errorCode: undefined, phase: 'cancelled', evidence: 'native_terminal', quiet: false },
    { status: 'cancelled', errorCode: 'preempted_by_user_message', phase: 'reconciling', evidence: undefined, quiet: false },
  ])('uses real terminal evidence instead of treating $status/$errorCode as ingestion', async scenario => {
    const s = fixture(); const turnId = 'om_terminal_reconciliation';
    s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    const execution = s.wire.at(-1).sessionCommand.execution;
    // Persist the actual controller transition before its later tracker ACK.
    // This is the same gap as a primary flush that has not yet delivered the
    // successful terminal to completeWorkerOrdinaryImDelivery.
    const terminal = { ...s.receipt('turn_terminal'), status: scenario.status,
      ...(scenario.errorCode ? { errorCode: scenario.errorCode } : {}) };
    expect(s.controller.ingest(terminal, s.producer).kind).toBe('current');
    const persisted = s.store.execution(s.controller.ref, execution.executionId);
    expect(persisted?.phase).toBe(scenario.phase);
    if (scenario.evidence) expect(persisted?.terminal?.evidence).toBe(scenario.evidence);
    else expect(persisted?.terminal).toBeUndefined();
    expect(s.pending.size).toBe(1);
    await s.handle({ ...s.receipt('turn_input_rejected'), reason: 'execution_reconciliation_required' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.reports).toHaveBeenCalledTimes(scenario.quiet ? 0 : 1);
    expect(s.pending.size).toBe(0);
    expect(s.worker.send).toHaveBeenCalledTimes(1);
  });

  it('does not borrow a succeeded phase without native terminal evidence', async () => {
    const s = fixture(); const turnId = 'om_unproven_success_phase';
    s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    const execution = s.wire.at(-1).sessionCommand.execution;
    s.store.bindQueuedExecution(s.controller.ref, execution, s.binding.runtime!);
    s.store.apply(s.controller.ref, { type: 'execution_phase', runtime: s.binding.runtime!, execution, phase: 'succeeded' }, 'phase-only');
    expect(s.store.execution(s.controller.ref, execution.executionId)?.terminal).toBeUndefined();
    await s.handle({ ...s.receipt('turn_input_rejected'), reason: 'execution_reconciliation_required' });
    expect(s.reports).toHaveBeenCalledTimes(1);
    expect(s.pending.size).toBe(0);
    expect(s.worker.send).toHaveBeenCalledTimes(1);
  });

  it.each(['succeeded', 'failed', 'cancelled'] as const)(
    'settles native terminal rows only when they prove success (%s)', async phase => {
      const s = fixture(); const turnId = 'om_restart_native_terminal';
      s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
      s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
      const execution = s.wire.at(-1).sessionCommand.execution;
      s.store.bindQueuedExecution(s.controller.ref, execution, s.binding.runtime!);
      // A terminal label can precede native consumption; only success proves it here.
      s.store.apply(s.controller.ref, {
        type: 'execution_terminal', runtime: s.binding.runtime!, execution, status: phase, evidence: 'native_terminal',
      }, 'native-terminal');
      const row = s.store.execution(s.controller.ref, execution.executionId);
      expect(row?.phase).toBe(phase);
      expect(row?.terminal?.evidence).toBe('native_terminal');
      await s.handle({ ...s.receipt('turn_input_rejected'), reason: 'execution_reconciliation_required' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(s.reports).toHaveBeenCalledTimes(phase === 'succeeded' ? 0 : 1);
      expect(s.pending.size).toBe(0);
      expect(s.worker.send).toHaveBeenCalledTimes(1);
    },
  );

  it('reports unknown when a synthetic supersession cancels the execution without native receipt', async () => {
    const s = fixture(); const turnId = 'om_superseded_head_of_line';
    s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    const execution = s.wire.at(-1).sessionCommand.execution;
    // Production bridge head-of-line drop: the turn produced no assistant text
    // and a newer turn started. The real contract ingest mints a synthetic
    // cancelled/worker_superseded terminal, which is NOT consumption evidence.
    const admitted = s.controller.ingest(
      { ...s.receipt('turn_input_superseded', s.wire.at(-1)), reason: 'bridge_head_of_line_dropped' } as any,
      s.producer,
    );
    expect(admitted.kind).not.toBe('reject');
    expect(admitted.kind).not.toBe('defer');
    const row = s.store.execution(s.controller.ref, execution.executionId);
    expect(row?.phase).toBe('cancelled');
    expect(row?.terminal?.evidence).toBe('worker_superseded');
    // The recovery gate then refuses the carried input for the same turn.
    await s.env.rejectOrdinaryImDelivery(s.ds, turnId, 1, { reason: 'execution_reconciliation_required' });
    expect(s.reports).toHaveBeenCalledExactlyOnceWith(s.ds, turnId,
      'worker_rejected:execution_reconciliation_required', 'worker.input_execution_unconfirmed');
    expect(s.pending.size).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.worker.send).toHaveBeenCalledTimes(1);
  });

  it.each(['missing', 'another_execution', 'read_failure'] as const)(
    'does not silence an unconfirmed input using unrelated or unavailable evidence (%s)', async kind => {
      const s = fixture(); const turnId = 'om_restart_evidence';
      s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
      s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
      const record = [...s.pending.values()][0];
      const originalExecution = record.message.sessionCommand.execution;
      if (kind === 'missing') delete record.message.sessionCommand.execution;
      if (kind === 'another_execution') {
        const other = s.controller.admitInput(turnId, undefined, 'different-admission');
        s.store.bindQueuedExecution(s.controller.ref, other, s.binding.runtime!);
        s.store.apply(s.controller.ref, { type: 'execution_phase', runtime: s.binding.runtime!, execution: other, phase: 'accepted' }, 'other');
        expect(s.store.execution(s.controller.ref, other.executionId)?.phase).toBe('accepted');
        expect(s.store.execution(s.controller.ref, originalExecution.executionId)?.phase).toBe('queued');
      }
      if (kind === 'read_failure') {
        vi.spyOn(s.store, 'execution').mockImplementationOnce(() => { throw new Error('read failed'); });
      }
      // Call the actual settlement function after the event gateway has
      // identified the delivery; the lookup-failure case must reach its read.
      await s.env.rejectOrdinaryImDelivery(s.ds, turnId, 1, { reason: 'execution_reconciliation_required' });
      expect(s.reports).toHaveBeenCalledTimes(1);
      expect(s.pending.size).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(s.worker.send).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps a replacement delivery intact when a rejection names the retired generation', async () => {
    const s = fixture(); const turnId = 'om_replacement';
    s.env.failOrdinaryImDelivery = loadWorkerPoolFunction('failOrdinaryImDelivery', s.env);
    s.ds.workerGeneration = s.ds.session.workerGeneration = 2;
    s.controller.bindWorker(2);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    const record = [...s.pending.values()][0];
    await s.env.rejectOrdinaryImDelivery(s.ds, turnId, 1, { reason: 'execution_reconciliation_required' });
    expect([...s.pending.values()]).toEqual([record]);
    expect(s.reports).not.toHaveBeenCalled();
    s.env.completeOrdinaryImDelivery(s.ds, turnId, 2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.worker.send).toHaveBeenCalledTimes(1);
  });

  it('runs the accepted input callback once after the scoped receipt, before commit', async () => {
    const s = fixture();
    s.env.activeSessionsRegistry = new Map([[activeSessionKey(s.ds), s.ds]]);
    const received = vi.fn();
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId: 'om_notice' }, undefined, received);
    expect(received).not.toHaveBeenCalled();
    await s.handle(s.receipt('turn_input_received'));
    await s.handle(s.receipt('turn_input_received'));
    expect(received).toHaveBeenCalledTimes(1);
    expect([...s.pending.values()][0].received).toBe(true);
    await s.handle(s.receipt('turn_input_committed'));
    expect(s.pending.size).toBe(0);
    expect(received).toHaveBeenCalledTimes(1);
  });

  it.each(['closed', 'registry', 'worker', 'generation'])('keeps a late receipt from notifying a superseded input owner (%s)', kind => {
    const s = fixture();
    const registry = new Map([[activeSessionKey(s.ds), s.ds]]);
    s.env.activeSessionsRegistry = registry;
    const received = vi.fn();
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId: 'om_late_notice' }, undefined, received);
    if (kind === 'closed') s.ds.session.status = 'closed';
    if (kind === 'registry') registry.set(activeSessionKey(s.ds), { ...s.ds });
    if (kind === 'worker') s.ds.worker = { ...s.worker };
    if (kind === 'generation') s.ds.workerGeneration = 2;
    s.env.acknowledgeOrdinaryImDeliveryReceipt(s.ds, 'om_late_notice', 1);
    expect([...s.pending.values()][0].received).toBe(true);
    expect([...s.pending.values()][0].onInputReceived).toBeUndefined();
    expect(received).not.toHaveBeenCalled();
    s.env.completeOrdinaryImDelivery(s.ds, 'om_late_notice', 1);
    expect(s.pending.size).toBe(0);
  });

  it.each(['om_followup', 'bmx-recovery-retry', 'board:cli_receipt_test:1'])('settles the queued receipt before retirement: %s', async turnId => {
    const s = fixture();
    expect(s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId })).toBe(true);
    await s.handle(s.receipt('turn_input_received'));
    expect([...s.pending.values()][0].received).toBe(true);
    await s.handle(s.receipt('turn_input_committed'));
    expect(s.pending.size).toBe(0);
    s.env.settleOrdinaryImDeliveriesForWorker(s.worker, { suppressAllFailures: true, retiredBeforeCommit: true });
    expect(s.failures).not.toHaveBeenCalled();
    expect(s.store.executions(s.controller.ref, turnId)).toHaveLength(1);
    expect(s.store.executions(s.controller.ref, turnId)[0].phase).toBe('queued');
  });

  it('keeps one frozen admission across duplicate delivery and IPC retries', () => {
    const s = fixture(); const input = { type: 'message', content: 'question', turnId: 'om_retry' };
    s.worker.send.mockImplementationOnce(() => true);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, input);
    const execution = [...s.pending.values()][0].message.sessionCommand?.execution;
    expect(execution).toBeDefined();
    s.env.sendOrdinaryImDeliveryTracked(s.ds, input);
    expect(s.worker.send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    expect(s.wire.at(-1).sessionCommand.execution).toEqual(execution);
    expect(s.store.executions(s.controller.ref, 'om_retry')).toHaveLength(1);
  });

  it('accepts the initial scoped receipt before any backend runtime has started', async () => {
    const s = fixture(); const turnId = 'om_init';
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'init', prompt: 'question', turnId });
    const boot: Record<string, any> = { WorkerSessionEventScope, sessionId: '', workerSessionEventScope: undefined,
      universalOutputHandoff: undefined, lastInitConfig: undefined,
    };
    const initialize = loadWorkerFunction<(message: any) => void>('initializeWorkerSessionContract', boot);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', boot);
    const messages: any[] = [];
    boot.send = (message: any) => messages.push(metadata(message));
    const received = loadWorkerFunction<(turnId: string) => void>('acknowledgeTurnInputReceived', boot);
    initialize({ sessionId: s.controller.ref.sessionId,
      sessionContract: { session: s.controller.ref, worker: s.producer, executions: [] },
      sessionCommand: s.wire.at(-1).sessionCommand });
    received(turnId);
    expect(messages[0].sessionContract.scope.runtime).toBeUndefined();
    await s.handle(messages[0]);
    expect([...s.pending.values()][0].received).toBe(true);
  });

  it('refuses a new tracked turn while the session is closing', () => {
    const s = fixture(); const { operation } = s.controller.beginControl('close'); s.controller.controlStarted(operation.operationId);
    expect(s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId: 'om_blocked' })).toBe(false);
    expect(s.pending.size).toBe(0); expect(s.worker.send).not.toHaveBeenCalled();
    expect(s.store.executions(s.controller.ref, 'om_blocked')).toHaveLength(0);
  });

  it('allows the already-admitted cold-start input during resume', () => {
    const s = fixture(); const execution = s.controller.admitInput('om_resume');
    s.controller.beginControl('resume');
    expect(s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'init', prompt: 'question', turnId: 'om_resume',
      sessionCommand: { version: 2, execution } })).toBe(true);
    expect(s.wire.at(-1).sessionCommand.execution).toEqual(execution);
  });

  it('does not dispatch or leave a pending record if admission persistence fails', () => {
    const s = fixture(); vi.spyOn(s.controller, 'admitInput').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId: 'om_disk' })).toThrow('disk full');
    expect(s.pending.size).toBe(0); expect(s.worker.send).not.toHaveBeenCalled();
  });

  it('settles a retiring worker commit without touching the replacement delivery', async () => {
    const s = fixture(); const input = { type: 'message', content: 'question', turnId: 'om_late' };
    s.env.sendOrdinaryImDeliveryTracked(s.ds, input);
    const commit = s.receipt('turn_input_committed');
    const replacement = { killed: false, send: vi.fn() };
    s.ds.worker = replacement as any; s.ds.workerGeneration = s.ds.session.workerGeneration = 2;
    s.controller.bindWorker(2); s.env.sendOrdinaryImDeliveryTracked(s.ds, input);
    expect(s.pending.size).toBe(2);
    await s.handle(commit);
    expect(s.pending.size).toBe(1); expect([...s.pending.values()][0].worker).toBe(replacement);
    expect(s.env.recordWorkerCommittedTurn).toHaveBeenCalledWith(s.worker, input.turnId);
    expect(s.store.executions(s.controller.ref, input.turnId)[0].phase).toBe('queued');
    s.env.settleOrdinaryImDeliveriesForWorker(s.worker, { suppressAllFailures: true, retiredBeforeCommit: true });
    expect(s.failures).not.toHaveBeenCalled();
  });

  it.each(['receipt', 'worker', 'session', 'generation', 'execution', 'attempt', 'payload_attempt', 'sequence', 'missing'])('does not settle a retiring input from invalid proof: %s', async invalid => {
    const s = fixture(); s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId: 'om_invalid' });
    const message = s.receipt('turn_input_committed'); s.ds.worker = null;
    if (invalid === 'receipt') message.type = 'turn_input_received';
    if (invalid === 'worker') message.sessionContract.producer.workerId = 'foreign';
    if (invalid === 'session') message.sessionContract.session.sessionId = 'foreign';
    if (invalid === 'generation') message.sessionContract.producer.generation = 2;
    if (invalid === 'execution') message.sessionContract.scope.execution.executionId = 'foreign';
    if (invalid === 'attempt') message.sessionContract.scope.execution.dispatchAttempt = 1;
    if (invalid === 'payload_attempt') message.dispatchAttempt = 1;
    if (invalid === 'sequence') message.sessionContract.eventId = 'foreign';
    if (invalid === 'missing') delete message.sessionContract;
    await s.handle(message); expect(s.pending.size).toBe(1);
    expect(s.env.recordWorkerCommittedTurn).not.toHaveBeenCalled();
  });

  it.each(['valid', 'session', 'sequence', 'execution'])('records a retiring commit for an untracked turn only with envelope proof: %s', async variant => {
    // A Codex turn outside the delivery tracker (doc-watch, approval, ...) ACKs
    // its commit after submission. Suspend keeps the contract worker, so the
    // ACK can drain after ds.worker detached; the retire notice must see it.
    const s = fixture(); const execution = s.controller.admitInput('doc-watch-1763290000000-abcdefgh');
    const message = s.receipt('turn_input_committed', { turnId: execution.turnId, sessionCommand: { execution } });
    s.ds.worker = null;
    if (variant === 'session') message.sessionContract.session.sessionId = 'foreign';
    if (variant === 'sequence') message.sessionContract.eventId = 'foreign';
    if (variant === 'execution') message.sessionContract.scope.execution.executionId = 'foreign';
    await s.handle(message);
    if (variant === 'valid') expect(s.env.recordWorkerCommittedTurn).toHaveBeenCalledExactlyOnceWith(s.worker, execution.turnId);
    else expect(s.env.recordWorkerCommittedTurn).not.toHaveBeenCalled();
  });

  it.each(['completed', 'failed', 'ambiguous', 'cancelled'])('uses only verified successful terminal evidence if the commit was lost: %s', async status => {
    const s = fixture(); s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId: 'om_terminal' });
    const message = s.receipt('turn_terminal'); message.status = status;
    await s.handle(message);
    expect(s.pending.size).toBe(status === 'completed' ? 0 : 1);
  });

  it('settles success from an older runtime of the same worker without mutating the newer runtime', async () => {
    const s = fixture(); const turnId = 'om_historical';
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    await s.handle(s.receipt('turn_input_received'));
    await s.handle(s.receipt('turn_execution_started'));
    const terminal = s.receipt('turn_terminal'); terminal.status = 'completed';
    const next = s.controller.reserveBinding('next-binding', s.producer);
    s.controller.bindRuntime('next-binding', s.producer, { backend: 'tmux', physicalId: '111:start', nativeSessionId: 'next-native', proof: 'process_start' });
    await s.handle(terminal);
    expect(s.pending.size).toBe(0);
    expect(s.store.executions(s.controller.ref, turnId)[0].phase).toBe('succeeded');
    expect(s.controller.currentRuntime()).toEqual(next);
    expect(s.store.runtime(s.controller.ref, next.runtimeId)?.phase).toBe('starting');
  });

  it('does not settle an older tracked admission from another valid execution with the same turn id', async () => {
    const s = fixture(); const turnId = 'om_same_turn';
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    const execution = s.controller.admitInput(turnId, undefined, 'different-admission');
    const terminal = s.eventScope.run(s.binding, () => ({ type: 'turn_terminal', turnId, status: 'completed',
      sessionContract: s.eventScope.envelope({ bindingId: s.binding.bindingId, runtime: s.controller.currentRuntime(), execution }) }));
    await s.handle(terminal);
    expect(s.store.execution(s.controller.ref, execution.executionId)?.phase).toBe('succeeded');
    expect(s.pending.size).toBe(1);
  });

  it('settles an old worker successful terminal while preserving the replacement input', async () => {
    const s = fixture(); const turnId = 'om_old_worker';
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId });
    await s.handle(s.receipt('turn_execution_started'));
    const terminal = s.receipt('turn_terminal'); terminal.status = 'completed';
    const replacement = { killed: false, send: vi.fn() };
    s.ds.worker = replacement as any; s.ds.workerGeneration = s.ds.session.workerGeneration = 2;
    s.controller.bindWorker(2);
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'new question', turnId: 'om_new_worker' });
    await s.handle(terminal);
    expect(s.pending.size).toBe(1); expect([...s.pending.values()][0].turnId).toBe('om_new_worker');
    expect(s.store.executions(s.controller.ref, turnId)[0].phase).toBe('succeeded');
  });

  it('keeps a received but uncommitted input visible on retirement', async () => {
    const s = fixture();
    s.env.sendOrdinaryImDeliveryTracked(s.ds, { type: 'message', content: 'question', turnId: 'om_uncommitted' });
    await s.handle(s.receipt('turn_input_received'));
    s.env.settleOrdinaryImDeliveriesForWorker(s.worker, { suppressAllFailures: true, retiredBeforeCommit: true });
    expect(s.failures).toHaveBeenCalledTimes(1);
  });
});
