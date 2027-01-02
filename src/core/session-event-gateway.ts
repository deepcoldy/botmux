import type { SessionContractStore } from '../services/session-contract-store.js';
import { sameRuntime, sameWorker, type ContractSessionRef, type SessionEventContext, type WorkerRef } from '../services/session-contract.js';

export type SessionEventAdmission =
  | { kind: 'current'; context: SessionEventContext }
  | { kind: 'historical'; context: SessionEventContext }
  | { kind: 'worker'; context: SessionEventContext }
  | { kind: 'defer'; bindingId: string }
  | { kind: 'reject'; reason: string };
const immutableFacts = new Set(['turn_terminal', 'final_output', 'final_output_offer', 'absorbed_reply', 'turn_interrupt_result', 'codex_app_dispatch_persisted', 'restart_result', 'claude_exit']);
// persistent_backend_target is stamped before the CLI spawns, so it can only be worker-scoped.
// session_identity_decision is the worker's report of the spawn it is about to
// make (sandbox / loopback shape). It is sent before the CLI exists, while an
// opening turn is still queued: from inside the reserved binding (held with it
// until the binding settles, so a start that aborts never applies it), or from
// the Codex RPC engine outside any binding. Scoping it to a runtime or turn
// refused it on every start that carries an opening turn and on every RPC
// start, leaving the daemon on the fail-closed single model and every proven
// identity wrapper on exit 77. It grants nothing: the producer is still the
// current worker channel, any execution it names must exist, and the daemon
// handler re-checks generation, session and structural possibility.
// cli_input_backlog reports the worker's own input queue, which outlives runtime
// re-bindings; the worker sends it without a runtime (see sessionEventMetadata).
// failed_turn_rewind likewise: it is sent from inside the CLI restart that cuts
// a failed turn, before the queued message runs. Type-ahead queue observations
// are also worker-scoped: naming an execution never claims that it started.
// queued_activation_submitted is a worker-process token receipt authenticated by
// sameWorker(state.worker, channel) + ownsLifecycleMutation() + single-use UUID
// activationToken; scoping it to a runtime drops pre-spawn RPC, post-spawn argv,
// raw-input, and post-rebind deferred ACKs silently while claimOnce blocks retry.
// The final boolean carries the two narrowly validated worker-scoped notices
// (structured recovery and OpenCode launch adaptation), never arbitrary user_notify.
// cli_frozen is a physical-process observation. It may be reported before a
// runtime or execution is bound; turnId is display context only. The daemon
// revalidates session/worker/generation and restart eligibility.
const workerEvents = new Set(['worker_ipc_ready', 'ready', 'worker_error', 'error', 'transfer_detached', 'runtime_binding', 'runtime_binding_started', 'runtime_binding_aborted', 'turn_input_received', 'turn_input_committed', 'turn_input_rejected', 'turn_input_superseded', 'turn_interrupt_result', 'internal_parent_park_result', 'restart_result', 'session_ready_ack', 'persistent_backend_target', 'persistent_backend_target_ack', 'session_identity_decision', 'codex_app_btw_result', 'cli_input_backlog', 'worker_queue_state', 'protected_mcp_call_hold', 'terminal_viewer_presence', 'failed_turn_rewind', 'type_ahead_queued', 'type_ahead_delivered', 'type_ahead_turn_dropped', 'type_ahead_queue_snapshot', 'queued_activation_submitted', 'queued_activation_local_rejection', 'cli_frozen', 'antigravity_eligibility_recovery', 'antigravity_eligibility_recovery_cancel']);
workerEvents.add('steer_progress');
workerEvents.add('turn_native_anchor');
workerEvents.add('scheduled_wait_cancelled');
workerEvents.add('antigravity_oneshot_timers_sync');
// Names earlier turns, not the one in scope; a new worker reports before it has a runtime.
workerEvents.add('turns_abandoned');

/** A trusted channel supplies producer identity. An event cannot self-upgrade
 * to the current execution instance merely because its IPC worker survived. */
export class SessionEventGateway {
  constructor(
    readonly store: SessionContractStore,
    readonly session: ContractSessionRef,
    private readonly admitContinuedPromptReady = false,
  ) {}
  admit(type: string, context: SessionEventContext | undefined, channel: WorkerRef, recoveredOrigin?: SessionEventContext, workerScopedNotice = false, preparedOrigin = false): SessionEventAdmission {
    if (!context || context.version !== 2) return { kind: 'reject', reason: 'session_event_context_missing' };
    if (context.session.appId !== this.session.appId || context.session.sessionId !== this.session.sessionId || !sameWorker(context.producer, channel)) return { kind: 'reject', reason: 'session_event_channel_mismatch' };
    if (!Number.isSafeInteger(context.sequence) || context.sequence < 1 || context.eventId !== `${channel.workerId}:${context.sequence}`) return { kind: 'reject', reason: 'invalid_session_event_sequence' };
    const state = this.store.read(this.session); if (!state) return { kind: 'reject', reason: 'session_contract_missing' };
    // Close receipts are control-channel facts, including while closing. The
    // pool correlates requestId, session, worker and operation before commit;
    // input/runtime readiness must not discard the ACK it is waiting for.
    if (['close_result', 'close_abort_result'].includes(type) && sameWorker(state.worker, channel)) {
      return { kind: 'worker', context };
    }
    const runtime = context.scope.runtime;
    if (!runtime) {
      if (context.scope.execution) {
        const execution = this.store.execution(this.session, context.scope.execution.executionId);
        if (!execution || execution.ref.turnId !== context.scope.execution.turnId || execution.ref.dispatchAttempt !== context.scope.execution.dispatchAttempt) return { kind: 'reject', reason: 'execution_scope_unproven' };
      }
      return (workerEvents.has(type) || workerScopedNotice) && sameWorker(state.worker, channel) ? { kind: 'worker', context } : { kind: 'reject', reason: 'runtime_scope_missing' };
    }
    const recovery = type === 'final_output' && recoveredOrigin
      && recoveredOrigin.session.appId === this.session.appId && recoveredOrigin.session.sessionId === this.session.sessionId
      && sameRuntime(recoveredOrigin.scope.runtime, runtime)
      && recoveredOrigin.scope.execution?.executionId === context.scope.execution?.executionId
      && (this.store.authorizedProducer(this.session, runtime, recoveredOrigin.producer)
        || this.store.authorizedExecutionObserver(this.session, runtime, recoveredOrigin.producer, recoveredOrigin.scope.execution)
        || (recoveredOrigin.bindingId && this.store.bindingProducer(this.session, recoveredOrigin.bindingId, recoveredOrigin.producer)
          && sameRuntime(this.store.binding(this.session, recoveredOrigin.bindingId)?.ref, runtime)));
    const observation = sameWorker(state.worker, channel)
      && ['final_output', 'turn_terminal'].includes(type)
      && this.store.authorizedExecutionObserver(this.session, runtime, channel, context.scope.execution);
    if (!this.store.authorizedProducer(this.session, runtime, channel) && !recovery && !observation) return { kind: 'reject', reason: 'runtime_producer_unproven' };
    if (context.scope.execution) {
      const execution = this.store.execution(this.session, context.scope.execution.executionId);
      if (!execution || execution.ref.turnId !== context.scope.execution.turnId || execution.ref.dispatchAttempt !== context.scope.execution.dispatchAttempt
      ) return { kind: 'reject', reason: 'execution_scope_unproven' };
      // A queued turn must persist its dispatch before writing to the runner,
      // so it has no native runtime binding yet. These preparatory events do
      // not bind/start the attempt and still require the current producer.
      // The worker announces capture identity at the CLI write boundary,
      // before turn_execution_started binds the queued execution.
      // terminal_turn_started is that start for a turn the CLI began on its
      // own (a background task's wake-up, terminal input, a built-in scheduled
      // fire): the controller has just admitted its execution on the current
      // runtime, and the daemon must record where the turn's reply goes. In a
      // zero-prompt session a local final without that record is not delivered.
      const unboundCurrent = sameWorker(state.worker, channel) && sameRuntime(state.activeRuntime, runtime)
        && (['turn_execution_started', 'native_input_consumed', 'turn_terminal', 'final_output'].includes(type)
          || (execution.phase === 'queued' && ['managed_turn_origin', 'managed_turn_origin_revoked', 'codex_app_dispatch_transition', 'capture_identity', 'terminal_turn_started', 'user_notify'].includes(type)));
      const sourceRuntime = execution.runtime ? this.store.runtime(this.session, execution.runtime.runtimeId) : undefined;
      const sameContinuedExecutionRuntime = !!execution.runtime && sameWorker(state.worker, channel)
        && (this.store.runtimeContinues(this.session, execution.runtime, runtime, channel)
          || this.store.runtimeContinues(this.session, runtime, execution.runtime, channel)
          || (sameRuntime(state.activeRuntime, runtime)
            && (type === 'managed_turn_origin_revoked' || !['succeeded', 'failed', 'cancelled'].includes(execution.phase))
            && !!sourceRuntime
            && this.store.runtimeContinues(this.session, sourceRuntime.ref, runtime, sourceRuntime.worker)));
      // A physical exit belongs to the proven runtime/producer, not to an
      // input admission. An argv opening prompt can still be queued here when
      // the CLI exits before its first transcript start. Refusing that exit
      // leaves the worker alive with backend=null and no daemon restart owner.
      // Keep validating the execution reference above; never grant it runtime
      // ownership merely because its process died.
      // The publication belongs to the active producer, not the retired
      // runtime. An observer grant alone cannot authorize a replacement CLI.
      const restoredOrigin = preparedOrigin && (type === 'managed_turn_origin' || type === 'managed_turn_origin_revoked')
        && sameRuntime(state.activeRuntime, runtime) && !!execution.runtime
        && this.store.authorizedExecutionObserver(this.session, execution.runtime, channel, execution.ref)
        && (type === 'managed_turn_origin_revoked'
          || this.store.latestCancel(this.session, execution.ref.executionId)?.phase !== 'confirmed')
        && !!this.store.executionObserverSource(this.session, channel, execution.ref);
      if (type !== 'claude_exit' && !restoredOrigin && !sameRuntime(execution.runtime, runtime) && !sameContinuedExecutionRuntime
        && !(!execution.runtime && (recovery || workerEvents.has(type) || unboundCurrent))) {
        return { kind: 'reject', reason: 'execution_scope_unproven' };
      }
    }
    // An ephemeral workflow's first prompt can be observed under the launcher's
    // binding before its goal is dispatched. Only a recorded continuation of
    // this worker's runtime lets that observation mark the live runtime ready.
    const continuedRuntimeObservation = ['active_runtime', 'pi_transcript_runtime', 'native_reasoning', 'claude_effort', 'model_fallback', 'codex_service_tier'].includes(type);
    // Worker-process receipts (ready, session_ready_ack, input receive/commit
    // ACKs) are often stamped with the launcher's binding and then await
    // flushPrimary() while the relay/scope resolves the real leaf CLI PID in
    // the same physical process (runtime_binding with continuesBindingId). By
    // the time gateway.admit() re-checks them, activeRuntime has advanced to
    // the continued runtime while the opening execution is still queued
    // (unbound) or bound to that continued runtime. Any named execution was
    // already proven against the store and lineage above; replaced physical
    // processes (without continuesBindingId) still fail closed.
    const continuedWorkerReceipt = ['ready', 'turn_input_received', 'turn_input_committed', 'session_ready_ack'].includes(type);
    const continued = !!state.activeRuntime && !sameRuntime(state.activeRuntime, runtime) && sameWorker(state.worker, channel)
      && (continuedWorkerReceipt || ((continuedRuntimeObservation || (this.admitContinuedPromptReady && type === 'prompt_ready')) && !context.scope.execution)
        ? this.store.runtimeContinues(this.session, runtime, state.activeRuntime, channel)
        : this.store.continuedExecution(this.session, runtime, channel, context.scope.execution));
    if (!recovery && !observation && sameWorker(state.worker, channel) && (sameRuntime(state.activeRuntime, runtime) || continued) && state.lifecycle !== 'closed' && state.lifecycle !== 'closing') {
      if (type === 'claude_exit' && this.store.hasPendingRuntimeReplacement(this.session, runtime)) return { kind: 'historical', context };
      return { kind: 'current', context };
    }
    if (immutableFacts.has(type)) return { kind: 'historical', context };
    return { kind: 'reject', reason: 'stale_runtime_scope' };
  }
}
