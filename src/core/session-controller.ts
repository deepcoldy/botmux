import { deploymentContinuationClaimCurrent } from '../services/deployment-continuation.js';
import { InternalParentWaitStore } from './internal-parent-wait.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DaemonSession } from './types.js';
import type { WorkerToDaemon } from '../types.js';
import { config } from '../config.js';
import { sessionContractStore, type SessionContractStore } from '../services/session-contract-store.js';
import {
  contractReadiness, sameWorker, sameRuntime, sameExecution, type ContractSessionRef, type WorkerRef, type RuntimeRef,
  type RuntimeIdentity, type SessionEventContext, type ContractEvent, type ExecutionRef, type ExecutionContract, type ExecutionPhase, type ControlKind,
  type ControlOperation, type RuntimeContract, type RuntimeExecutionContinuation, type RuntimeExecutionContinuationFailure,
  TRAEX_CONTINUATION_BACKENDS,
  sessionContractsEnabled,
  contractTerminalStatus,
  samePhysicalRuntimeIdentity,
} from '../services/session-contract.js';
import { SessionEventGateway, type SessionEventAdmission } from './session-event-gateway.js';
import { isOutputJournalAppId } from '../services/universal-output-handoff.js';
import { commitPrimarySessionContract, sessionContractPrimary } from './session-contract-primary.js';
import { survivingConfiguredCodexLeaf } from './codex-launcher-runtime-recovery.js';
import { isCodexFamilyCliId } from '../adapters/cli/types.js';
import { isWorkerScopedNoticeProtocolMessage as isStructuredNoticeProtocolMessage } from '../services/structured-notice-protocol.js';

export type SessionContractBootstrap = import('../services/session-contract.js').SessionContractBootstrap;
export interface WorkerContractContext extends SessionEventContext { bindingId?: string }
export type ControlledWorkerMessage = { type: string; sessionContract?: WorkerContractContext; turnId?: string; dispatchAttempt?: number; [key: string]: unknown };
const eventScope = new AsyncLocalStorage<SessionEventAdmission>();
const controllers = new WeakMap<DaemonSession, SessionController>();

class IngestRejectRollback extends Error {
  constructor(readonly admission: Extract<SessionEventAdmission, { kind: 'reject' }>) {
    super(admission.reason);
  }
}

export { sessionContractsEnabled } from '../services/session-contract.js';

/** Canonical state lives in the contract store. Old flags are a compatible
 * read model; scoped events and native control receipts are its only writers. */
export class SessionController {
  readonly ref: ContractSessionRef;
  readonly store: SessionContractStore;
  readonly gateway: SessionEventGateway;
  private primaryRevision = 0;
  private primaryQueue = Promise.resolve();
  private detached = false;
  private readonly abortedBindings = new Set<string>();
  private readonly deferredRuntimeAssignments = new Map<string, () => void>();
  private readonly continuationFailureEffects = new Map<string, Promise<void>>();
  private readonly appliedContinuationFailureEffects = new Set<string>();
  constructor(readonly ds: DaemonSession, store?: SessionContractStore, opts?: { admitContinuedPromptReady?: boolean }) {
    this.ref = { appId: ds.larkAppId, sessionId: ds.session.sessionId };
    this.store = store ?? sessionContractStore(config.session.dataDir, ds.larkAppId);
    if (ds.session.sessionRuntimeContract && sessionContractPrimary(ds.larkAppId)) {
      this.store.restore(ds.session.sessionRuntimeContract);
      this.primaryRevision = ds.session.sessionRuntimeContract.session.revision;
    }
    this.store.ensure(this.ref, { closed: ds.session.status === 'closed', suspended: ds.session.suspendedColdResume, readinessSequence: ds.cliReadyGeneration });
    this.gateway = new SessionEventGateway(this.store, this.ref, opts?.admitContinuedPromptReady);
    for (const key of ['workerReady', 'cliReady', 'cliReadyGeneration'] as const) {
      Object.defineProperty(ds, key, { enumerable: true, configurable: true, get: () => contractReadiness(this.store.read(this.ref)!, this.store.runtime(this.ref))[key], set: () => {} });
    }
  }
  /** The owner still points at the session this controller was pinned to.
   * A /repo switch reuses the DaemonSession object for a replacement session;
   * once that happens this controller must stop projecting its (closed)
   * predecessor contract onto the owner object the replacement now owns. */
  private ownerMatchesRef(): boolean {
    return !this.detached
      && this.ds.larkAppId === this.ref.appId
      && this.ds.session.sessionId === this.ref.sessionId;
  }
  /** Detach after the owner object is reused for another session. The
   * controller keeps serving reads for its own contract via the store, but
   * late IPC callbacks can no longer write through onto the replacement. */
  detach(): void {
    this.detached = true;
    this.deferredRuntimeAssignments.clear();
    this.appliedContinuationFailureEffects.clear();
  }
  refresh(): void {
    if (!this.ownerMatchesRef()) return;
    const state = this.store.read(this.ref)!;
    this.ds.session.sessionLifecycle = state.lifecycle;
    this.ds.session.sessionContractRevision = state.revision;
    this.ds.session.status = state.lifecycle === 'closed' ? 'closed' : 'active';
    if (state.lifecycle === 'closed') this.deferredRuntimeAssignments.clear();
    else if (state.lifecycle === 'active' && !state.activeOperationId) {
      const pending = [...this.deferredRuntimeAssignments.entries()];
      this.deferredRuntimeAssignments.clear();
      const scheduledWorker = state.worker;
      for (const [bindingId, retry] of pending) {
        queueMicrotask(() => {
          if (!this.ownerMatchesRef() || this.abortedBindings.has(bindingId)) return;
          const current = this.store.read(this.ref);
          if (!current || current.lifecycle !== 'active' || current.activeOperationId) return;
          if (scheduledWorker && !sameWorker(current.worker, scheduledWorker)) return;
          const binding = this.store.binding(this.ref, bindingId);
          if (binding && ['stopped', 'retiring'].includes(binding.phase)) return;
          retry();
        });
      }
    }
  }
  deferRuntimeAssignment(bindingId: string, retry: () => void): void {
    if (!this.ownerMatchesRef() || this.abortedBindings.has(bindingId)) return;
    const state = this.store.read(this.ref);
    if (!state || state.lifecycle === 'closed') return;
    const binding = this.store.binding(this.ref, bindingId);
    if (binding && ['stopped', 'retiring'].includes(binding.phase)) return;
    this.deferredRuntimeAssignments.set(bindingId, retry);
  }
  flushPrimary(): Promise<void> {
    if (!sessionContractPrimary(this.ref.appId) || !this.ownerMatchesRef()) return Promise.resolve();
    const snapshot = this.store.snapshot(this.ref);
    const pending = this.primaryQueue.catch(() => {}).then(async () => {
      if (snapshot.session.revision <= this.primaryRevision) return;
      // The owner may have been reused for another session while this flush
      // was queued; never checkpoint the old contract onto the new lane.
      if (!this.ownerMatchesRef()) return;
      await commitPrimarySessionContract(this.ds.session, snapshot, this.primaryRevision);
      this.primaryRevision = snapshot.session.revision;
      // Re-check after the await: a detach while the write was in flight
      // must leave every session object untouched. Mirror onto the *current*
      // record, not one captured before the await — principal-lane source
      // hydration swaps in a fresh object with the same sessionId, and that
      // live record must still receive the committed checkpoint.
      if (this.ownerMatchesRef()) this.ds.session.sessionRuntimeContract = snapshot;
    });
    this.primaryQueue = pending; return pending;
  }
  async deliverContinuationFailure(execution: ExecutionRef, errorCode: string, deliver: () => Promise<void>): Promise<void> {
    if (!this.ownerMatchesRef()) throw new Error('execution_continuation_failure_unproven');
    const current = this.store.execution(this.ref, execution.executionId);
    if (!sameExecution(current?.ref, execution) || current?.terminal?.status !== 'failed' || current.terminal.errorCode !== errorCode) {
      throw new Error('execution_continuation_failure_unproven');
    }
    const key = `${execution.executionId}\0${errorCode}`;
    const existing = this.continuationFailureEffects.get(key);
    if (existing) return existing;
    const pending = (async () => {
      if (!this.store.continuationFailureDelivered(this.ref, execution, errorCode)) {
        if (!this.appliedContinuationFailureEffects.has(key)) {
          if (!this.ownerMatchesRef()) throw new Error('execution_continuation_failure_unproven');
          await deliver();
          if (this.ownerMatchesRef()) this.appliedContinuationFailureEffects.add(key);
        }
        this.store.confirmContinuationFailureDelivery(this.ref, execution, errorCode);
        this.refresh();
      }
      await this.flushPrimary();
      this.appliedContinuationFailureEffects.delete(key);
    })();
    this.continuationFailureEffects.set(key, pending);
    try { await pending; }
    finally { if (this.continuationFailureEffects.get(key) === pending) this.continuationFailureEffects.delete(key); }
  }
  bindWorker(generation: number): SessionContractBootstrap {
    const previous = this.store.read(this.ref)?.worker;
    const worker = previous?.generation === generation ? previous : { workerId: randomUUID(), generation };
    this.store.bindWorker(this.ref, worker);
    if (!sameWorker(previous, worker)) this.deferredRuntimeAssignments.clear();
    this.refresh(); return { version: 2, session: this.ref, worker, executionContinuations: true, executionContinuationFailures: true,
      executions: this.store.executions(this.ref).map(({ ref, runtime, phase }) => ({ ref, runtime, phase })) };
  }
  private executionContinuationSupported(): boolean {
    const cfg = this.ds.initConfig;
    return cfg?.cliId === 'traex' && cfg.traexAutoModel?.enabled === true
      && !cfg.adoptMode && !cfg.existingAppServerEndpoint && !cfg.wrapperCli
      && (TRAEX_CONTINUATION_BACKENDS as readonly string[]).includes(cfg.backendType);
  }
  reserveBinding(bindingId: string, worker: WorkerRef, continuation?: RuntimeExecutionContinuation): RuntimeRef {
    if (this.abortedBindings.has(bindingId)) throw new Error('runtime_reservation_abandoned');
    const state = this.store.read(this.ref)!;
    if (!sameWorker(state.worker, worker)) throw new Error('stale_runtime_registration');
    const existing = this.store.binding(this.ref, bindingId);
    if (existing) {
      if (!this.store.bindingProducer(this.ref, bindingId, worker)) throw new Error('runtime_binding_producer_mismatch');
      if (!existing.identity && ['stopped', 'retiring'].includes(existing.phase)) throw new Error('runtime_reservation_abandoned');
    }
    if (continuation && !this.executionContinuationSupported()) {
      throw new Error('execution_continuation_not_supported');
    }
    const value = this.store.atomic(() => {
      const runtime = this.store.reserveRuntime(this.ref, worker, bindingId);
      if (continuation) this.store.planExecutionContinuation(this.ref, bindingId, runtime, worker, continuation);
      return runtime;
    });
    this.refresh(); return value;
  }
  /** Both hosts pass the admitted IPC event intact, with the worker from its channel. */
  bindReportedRuntime(event: Extract<WorkerToDaemon, { type: 'runtime_binding' }>, worker: WorkerRef): RuntimeContract {
    const runtime = this.bindRuntime(event.bindingId, worker, event.identity, event.operationId, event.continuesBindingId);
    if (event.deploymentContinuationTurnId) {
      this.continueDeploymentTurn(event.deploymentContinuationTurnId, runtime, worker);
    }
    return runtime;
  }
  /** Only a confirmed cold-resume prompt requests this transfer. Keep the
   * original execution non-queued, even if the worker dies before its write. */
  private continueDeploymentTurn(turnId: string, target: RuntimeContract, worker: WorkerRef): void {
    const { initConfig: cfg, session, activeInteractiveTurn, currentReplyTarget } = this.ds;
    const claim = cfg?.deploymentContinuation;
    const identity = target.identity;
    if (!claim || claim.turnId !== turnId || !deploymentContinuationClaimCurrent(session, claim)
      || !cfg.resume || cfg.prompt || cfg.cliId !== 'codex' || cfg.codexRpcInput || cfg.adoptMode
      || cfg.cliSessionId !== claim.nativeSessionId || cfg.backendType !== session.backendType
      || (activeInteractiveTurn && activeInteractiveTurn.turnId !== turnId)
      || (currentReplyTarget?.turnId && currentReplyTarget.turnId !== turnId)
      || worker.generation !== session.workerGeneration || worker.generation <= claim.workerGeneration
      || !sameWorker(target.worker, worker) || !['starting', 'ready'].includes(target.phase)
      || identity?.proof !== 'process_start' || identity.backend !== session.backendType
      || identity.nativeSessionId !== claim.nativeSessionId) return;
    this.store.atomic(() => {
      const state = this.store.read(this.ref);
      const attempts = this.store.executionsForTurn(this.ref, turnId);
      const attempt = attempts[0];
      if (!sameWorker(state?.worker, worker) || !sameRuntime(state?.activeRuntime, target.ref)
        || attempts.length !== 1 || !attempt?.runtime || attempt.ref.dispatchAttempt !== undefined
        || attempt.output?.completeness === 'final' || attempt.cancelRequested || attempt.terminal
        || this.store.latestCancel(this.ref, attempt.ref.executionId)) return;
      const source = this.store.runtime(this.ref, attempt.runtime.runtimeId);
      if (!source || !sameRuntime(source.ref, attempt.runtime) || source.ref.epoch >= target.ref.epoch
        || source.worker.generation !== claim.workerGeneration || !source.identity || source.identity.backend !== session.backendType
        || source.identity.physicalId === identity.physicalId
        || (source.identity.nativeSessionId && source.identity.nativeSessionId !== claim.nativeSessionId)) return;
      // A graceful worker exit marks its live executions reconciling before
      // the daemon restarts. Other uncertain outcomes remain blocked. The
      // disconnect marker may sit on the lineage survivor rather than on the
      // runtime the attempt is bound to: a Codex turn accepted under the
      // launcher binding stays there after an in-process launcher->leaf
      // continuation, and workerLost marks the live leaf unresolved.
      const lineage = [source, ...this.store.continuedRuntimes(this.ref, source.ref, source.worker)
        .map(runtimeRef => this.store.runtime(this.ref, runtimeRef.runtimeId))
        .filter((runtime): runtime is RuntimeContract => !!runtime)];
      const workerLost = attempt.phase === 'reconciling'
        && lineage.some(runtime => runtime.phase === 'unresolved' && runtime.reason === 'worker_disconnected');
      if (!workerLost && !['accepted', 'running'].includes(attempt.phase)) return;
      this.store.apply(this.ref, { type: 'execution_continued', execution: attempt.ref,
        from: source.ref, runtime: target.ref, ...(workerLost ? { deploymentWorkerLost: true } : {}) },
      `deployment:${target.ref.runtimeId}:${attempt.ref.executionId}`);
    });
    this.refresh();
  }
  bindRuntime(bindingId: string, worker: WorkerRef, identity: RuntimeIdentity, operationId?: string, continuesBindingId?: string): RuntimeContract {
    if (this.abortedBindings.has(bindingId)) throw new Error('runtime_reservation_abandoned');
    const existing = this.store.binding(this.ref, bindingId);
    if (existing && !this.store.bindingProducer(this.ref, bindingId, worker)) throw new Error('runtime_binding_producer_mismatch');
    const proposed = existing ?? { ref: this.reserveBinding(bindingId, worker) };
    const runtime = this.store.atomic(() => {
      // Only the worker's own active runtime can be continued in-process.
      const predecessor = continuesBindingId && this.store.bindingProducer(this.ref, continuesBindingId, worker)
        ? this.store.binding(this.ref, continuesBindingId)?.ref : undefined;
      const state = this.store.read(this.ref);
      const continued = predecessor && sameRuntime(predecessor, state?.activeRuntime) ? predecessor : undefined;
      // The live runtime re-reporting its own identity, e.g. the native session
      // id a resumed Claude first shows at its first write, after the resume
      // was confirmed at the prompt.
      const live = this.store.binding(this.ref, bindingId);
      const enrichesActive = !!state && (state.lifecycle === 'active' || (state.lifecycle === 'suspending' && !!state.activeOperationId))
        && !!live?.identity && sameRuntime(live.ref, state.activeRuntime)
        && sameWorker(live.worker, worker) && ['starting', 'ready'].includes(live.phase);
      // The operation that spawned the live CLI may already be confirmed;
      // continuing or enriching that CLI is not part of it.
      // Identity changes still go through bindRuntime's physical/native checks.
      const operation = enrichesActive ? state?.activeOperationId
        : continued && !state?.activeOperationId ? undefined : operationId;
      const bound = this.store.bindRuntime(this.ref, proposed.ref, worker, identity, operation, continued);
      if (continued && !sameRuntime(continued, bound.ref) && sameRuntime(this.store.read(this.ref)?.activeRuntime, bound.ref)) {
        this.store.continueRuntime(this.ref, continued, bound.ref, worker);
        this.store.inheritExecutionContinuation(this.ref, continuesBindingId!, bindingId, worker);
      }
      // A re-attached CLI may prove its native conversation only after its
      // first binding; attempts a predecessor worker left running in this very
      // process then report under the live runtime again.
      if (this.reattachesPredecessorExecutions()) this.store.reattachPredecessorExecutions(this.ref, bound.ref, worker);
      return bound;
    });
    // Physical binding is a fact even if granting execution continuation fails.
    // A later registration retries the grant without erasing that live process.
    if (this.executionContinuationSupported()) this.store.commitExecutionContinuation(this.ref, bindingId, worker);
    else this.store.rejectExecutionContinuation(this.ref, bindingId);
    this.refresh(); return runtime;
  }
  bindingMayStart(bindingId: string): boolean {
    return !this.abortedBindings.has(bindingId) && this.store.binding(this.ref, bindingId)?.phase === 'starting';
  }
  recoverConfiguredCodexLauncher(worker: WorkerRef): void {
    const cfg = this.ds.initConfig;
    if (cfg?.cliId !== 'codex' || cfg.adoptMode || cfg.existingAppServerEndpoint || cfg.codexRpcInput) return;
    this.store.atomic(() => {
      const state = this.store.read(this.ref); const current = this.store.runtime(this.ref);
      if (state?.lifecycle !== 'active' || state.activeOperationId || !sameWorker(state.worker, worker)
        || !current || !sameWorker(current.worker, worker) || !['starting', 'ready'].includes(current.phase)) return;
      const candidates = new Map<string, RuntimeContract>();
      for (const execution of this.store.executions(this.ref)) {
        if (!execution.runtime || execution.terminal || !['submitting', 'accepted', 'reconciling'].includes(execution.phase)) continue;
        const source = this.store.runtime(this.ref, execution.runtime.runtimeId);
        if (source?.phase === 'unresolved' && source.ref.epoch < current.ref.epoch
          && !sameWorker(source.worker, worker)
          && !this.store.continuedRuntimes(this.ref, source.ref, source.worker).length
          && survivingConfiguredCodexLeaf(cfg.cliRuntime, source.identity, current.identity, this.ds.worker?.pid)) {
          candidates.set(source.ref.runtimeId, source);
        }
      }
      if (candidates.size !== 1) return;
      const source = [...candidates.values()][0];
      this.store.continueRuntime(this.ref, source.ref, current.ref, source.worker, true);
    });
  }
  abandonBinding(bindingId: string, worker: WorkerRef, eventId: string, reason = 'runtime_start_aborted'): boolean {
    const runtime = this.store.binding(this.ref, bindingId);
    if (!runtime || runtime.identity || !this.store.bindingProducer(this.ref, bindingId, worker)) return false;
    // Remember the worker's no-spawn evidence before a fallible durable write,
    // so an older reservation await cannot release a contradictory permit.
    this.abortedBindings.add(bindingId);
    this.deferredRuntimeAssignments.delete(bindingId);
    this.store.atomic(() => {
      this.store.apply(this.ref, { type: 'runtime_lost', runtime: runtime.ref, confirmed: true, reason }, eventId);
      this.store.discardDeferred(this.ref, bindingId);
      this.store.rejectExecutionContinuation(this.ref, bindingId);
    });
    this.refresh(); return true;
  }
  admitsRegistration(type: string, bindingId: string, context: SessionEventContext | undefined, worker: WorkerRef): boolean {
    if (!context || context.bindingId !== bindingId) return false;
    const admission = this.gateway.admit(type, { ...context, scope: {} }, worker);
    return admission.kind === 'worker';
  }
  nativeSignal(bindingId: unknown, nativeSessionId?: unknown, turnId?: string, dispatchAttempt?: number): import('../services/session-contract.js').SessionCommandContext | undefined {
    if (typeof bindingId !== 'string') return this.unboundNativeSignal(nativeSessionId, turnId, dispatchAttempt);
    const source = this.store.binding(this.ref, bindingId); if (!source) return undefined;
    const current = this.store.runtime(this.ref);
    const owner = this.store.read(this.ref)?.worker;
    if (!source.identity) {
      if (this.abortedBindings.has(bindingId) || ['stopped', 'retiring'].includes(source.phase)) return undefined;
      return owner && this.store.bindingProducer(this.ref, bindingId, owner) ? { version: 2, runtime: source.ref } : undefined;
    }
    if (sameRuntime(source.ref, current?.ref)) return { version: 2, runtime: source.ref };
    const execution = turnId ? this.store.executions(this.ref, turnId, dispatchAttempt)[0] : undefined;
    // A re-attach keeps the runtime ref but advances its worker; that record is
    // the handoff evidence for following the next continuation hop. Build the
    // producer chain once, walking only forwards and never beyond the current
    // owner's generation.
    const produced = [source.ref];
    let cursor = source.ref;
    let producer = source.worker;
    for (let handovers = 0; handovers < 16; handovers++) {
      const continued = this.store.continuedRuntimes(this.ref, cursor, producer);
      if (continued.length) {
        produced.push(...continued);
        cursor = continued.at(-1)!;
      }
      const handover = this.store.runtime(this.ref, cursor.runtimeId)?.worker;
      if (!handover || handover.generation <= producer.generation
        || handover.generation > (owner?.generation ?? producer.generation)) break;
      producer = handover;
    }
    // Continuation proves the same physical process, not the same native
    // conversation. A native mismatch has TWO valid orderings: a new session's
    // hook may arrive BEFORE its runtime rebind, while an old session's delayed
    // hook may arrive AFTER it. Reject only the latter — the reported id already
    // names a retired runtime on this chain. An unseen id is the early-new case
    // and still has to pass the continuation/current-owner checks below.
    const nativeSessionAgrees = !(typeof nativeSessionId === 'string'
      && typeof current?.identity?.nativeSessionId === 'string'
      && current.identity.nativeSessionId !== nativeSessionId
      && produced.some(runtime => !sameRuntime(runtime, current.ref)
        && this.store.runtime(this.ref, runtime.runtimeId)?.identity?.nativeSessionId === nativeSessionId));
    // Hooks keep the binding their CLI was spawned under; the worker only
    // accepts commands aimed at its current runtime.
    if (nativeSessionAgrees && current && owner && sameWorker(current.worker, owner) && this.store.runtimeContinues(this.ref, source.ref, current.ref, owner)) {
      const ranHere = execution?.runtime && this.store.runtimeContinues(this.ref, source.ref, execution.runtime, owner)
        && this.store.runtimeContinues(this.ref, execution.runtime, current.ref, owner);
      return { version: 2, runtime: current.ref, ...(ranHere ? { execution: execution!.ref } : {}) };
    }
    // A pane keeps the binding id its CLI was LAUNCHED under, and the env that
    // carries it is written once per launch. After a daemon restart a later
    // worker generation RE-ATTACHES that same CLI without respawning it, so its
    // hooks still name the launcher binding of the generation that spawned it —
    // and continuations are recorded per generation, so the branch above (which
    // walks them as the live worker) finds nothing. Without this a re-attached
    // CLI lost every SessionStart signal, including `source=compact`, where
    // before runtime bindings reached the pane it had none to be judged by and
    // the unbound path adopted it (2026-11-23 review of #3734).
    // The current owner must still close the final hop into the selected runtime.
    if (nativeSessionAgrees && current && owner && sameWorker(current.worker, owner) && !sameWorker(source.worker, owner)) {
      if (produced.some(runtime => this.store.runtimeContinues(this.ref, runtime, current.ref, owner))) {
        return { version: 2, runtime: current.ref };
      }
    }
    const executor = execution?.runtime ? this.store.runtime(this.ref, execution.runtime.runtimeId) : undefined;
    if (executor?.identity && samePhysicalRuntimeIdentity(source.identity, executor.identity)) return { version: 2, runtime: executor.ref, execution: execution!.ref };
    if (typeof nativeSessionId === 'string' && current?.identity?.nativeSessionId === nativeSessionId
      && samePhysicalRuntimeIdentity(source.identity, current.identity)) return { version: 2, runtime: current.ref };
    return undefined;
  }
  /** A CLI launched before runtime bindings existed has no binding ID in its
   * hook environment. Only a settled, sole current runtime may adopt it. */
  private unboundNativeSignal(nativeSessionId?: unknown, turnId?: string, dispatchAttempt?: number): import('../services/session-contract.js').SessionCommandContext | undefined {
    const state = this.store.read(this.ref)!; const current = this.store.runtime(this.ref);
    if (!current?.identity || state.lifecycle !== 'active' || state.activeOperationId || !sameWorker(current.worker, state.worker)
      || !['starting', 'ready'].includes(current.phase) || this.store.hasPendingRuntimeReplacement(this.ref, current.ref)) return undefined;
    if (typeof nativeSessionId === 'string' && current.identity.nativeSessionId !== undefined && current.identity.nativeSessionId !== nativeSessionId) return undefined;
    const execution = turnId ? this.store.executions(this.ref, turnId, dispatchAttempt)[0] : undefined;
    if (execution?.runtime && !sameRuntime(execution.runtime, current.ref)) return undefined;
    return { version: 2, runtime: current.ref, ...(execution ? { execution: execution.ref } : {}) };
  }
  admitInput(turnId: string, dispatchAttempt?: number, admissionId?: string): ExecutionRef {
    const execution = this.store.atomic(() => {
      const value = this.store.admitExecution(this.ref, turnId, dispatchAttempt, admissionId);
      const sourceMessageId = this.ds.session.turnReplyContexts?.[turnId]?.sourceMessageId;
      this.store.rememberResultBinding(this.ref, { ref: { botId: this.ref.appId, sessionId: this.ref.sessionId, turnId, dispatchAttempt },
        source: { kind: this.ds.chatId?.startsWith('http') ? 'http' : 'im', chatId: this.ds.chatId,
          ...(sourceMessageId ? { messageId: sourceMessageId } : {}) }, workerGeneration: this.store.read(this.ref)?.worker?.generation ?? 1 });
      return value;
    }); this.refresh(); return execution.ref;
  }
  currentRuntime(): RuntimeRef | undefined { return this.store.read(this.ref)?.activeRuntime; }
  /** Runtime owned by the current worker even before activeRuntime is assigned
   * (e.g. an opening turn is closed before its first execution starts). */
  currentWorkerRuntime(): RuntimeRef | undefined {
    const state = this.store.read(this.ref);
    return state?.worker ? this.store.latestUsableBindingForWorker(this.ref, state.worker)?.ref : undefined;
  }
  command(message: { type: string; turnId?: string; dispatchAttempt?: number; attemptId?: string; sessionCommand?: import('../services/session-contract.js').SessionCommandContext }): import('../services/session-contract.js').SessionCommandContext {
    const execution = message.sessionCommand?.execution ?? (message.turnId ? this.store.executions(this.ref, message.turnId, message.dispatchAttempt)[0]?.ref : undefined);
    const operation = message.attemptId ? this.operation(message.attemptId) : this.operation();
    // Never stamp a predecessor worker's stopped/unresolved runtime onto a
    // replacement worker's command before the replacement binds its own runtime;
    // admitSessionCommand rejects that stale runtime with stale_runtime_target.
    const state = this.store.read(this.ref);
    const liveCurrentWorkerRuntime = (ref?: RuntimeRef): RuntimeRef | undefined => {
      if (!ref) return undefined;
      const runtime = this.store.runtime(this.ref, ref.runtimeId);
      // Restart intentionally targets the current worker's stopped runtime after
      // a CLI exit. Only replacement-input delivery must exclude stopped refs;
      // no command may borrow an unresolved or predecessor-worker runtime.
      const restartTargetsStoppedRuntime = message.type === 'restart' && runtime?.phase === 'stopped';
      return runtime
        && sameWorker(runtime.worker, state?.worker)
        && (runtime.phase !== 'stopped' || restartTargetsStoppedRuntime)
        && runtime.phase !== 'unresolved'
        ? runtime.ref
        : undefined;
    };
    const liveCurrentRuntime = liveCurrentWorkerRuntime(state?.activeRuntime);
    const execRuntime = execution
      ? liveCurrentWorkerRuntime(this.store.execution(this.ref, execution.executionId)?.runtime)
      : undefined;
    const target = execRuntime ?? liveCurrentRuntime;
    const base = message.sessionCommand;
    if (base) {
      // Never retrofit `runtime` onto a pre-scoped `message` command: during an
      // in-worker restart/rebind the worker has no assigned runtime yet, and
      // admitSessionCommand allows runtime-less `message` delivery so turns are
      // never silently dropped as stale_runtime_target.
      const attachRuntime = message.type !== 'message'
        && message.type !== 'cancel_queued_turn'
        && !base.runtime && !!target;
      return {
        ...base,
        ...(attachRuntime ? { runtime: target } : {}),
        ...(!base.execution && execution ? { execution } : {}),
        ...(!base.operationId && operation ? { operationId: operation.operationId } : {}),
      };
    }
    return { version: 2, ...(target ? { runtime: target } : {}),
      ...(execution ? { execution } : {}), ...(operation ? { operationId: operation.operationId } : {}) };
  }
  operation(operationId?: string): ControlOperation | undefined { return this.store.operation(this.ref, operationId); }
  beginControl(kind: ControlKind, operationId?: string, execution?: ExecutionRef): { operation: ControlOperation; joined: boolean } {
    const value = this.store.beginOperation(this.ref, kind, { operationId, execution }); this.refresh(); return value;
  }
  controlStarted(operationId: string): boolean { const result = this.store.apply(this.ref, { type: 'control_started', operationId }); this.refresh(); return result.decision === 'applied'; }
  controlResult(operationId: string, phase: 'confirmed' | 'failed_before_effect' | 'rejected' | 'uncertain', runtime?: RuntimeRef, error?: string): void {
    this.store.atomic(() => {
      this.store.apply(this.ref, { type: 'control_result', operationId, phase, ...(runtime ? { runtime } : {}), ...(error ? { error } : {}) });
      this.reattachToLiveRuntime();
    }); this.refresh();
  }
  /** Codex and Codex App settle a predecessor's attempt in the re-attached
   * CLI through the host's observer grant instead: the live runtime stays
   * selected and that attempt finishes under the runtime it ran on. */
  private reattachesPredecessorExecutions(): boolean {
    return !isCodexFamilyCliId(this.ds.initConfig?.cliId ?? this.ds.session.cliId);
  }
  /** An operation that settled may have held back a re-attachment the live
   *  runtime already proved (a /stop sent before the conversation id arrived). */
  private reattachToLiveRuntime(): void {
    const state = this.store.read(this.ref);
    if (this.reattachesPredecessorExecutions() && state?.activeRuntime && state.worker && !state.activeOperationId) {
      this.store.reattachPredecessorExecutions(this.ref, state.activeRuntime, state.worker);
    }
  }
  allowsInput(): boolean {
    const state = this.store.read(this.ref)!;
    return state.lifecycle === 'active' && !state.activeOperationId;
  }
  /** User input is not owned by a control operation: the worker queues it
   * across restart/resume, and an unverified suspend leaves the executor live. */
  acceptsUserInput(): boolean {
    return !['closing', 'closed'].includes(this.store.read(this.ref)!.lifecycle);
  }
  prepareResume(): string | undefined {
    if (this.store.read(this.ref)!.lifecycle !== 'suspended') return this.operation()?.kind === 'resume' ? this.operation()!.operationId : undefined;
    const { operation } = this.beginControl('resume'); this.controlStarted(operation.operationId); return operation.operationId;
  }
  /** Operation the first runtime of a newly forked worker binds under. A new
   * worker replaces whatever executor an unverified suspend/cancel left. A
   * resume created here supersedes a requested restart whose outcome stayed
   * uncertain, so the retired request must not win the binding operation. */
  prepareWorkerStart(requested?: string): string | undefined {
    const resume = this.prepareResume();
    if (resume) return resume;
    if (requested) return requested;
    let operation = this.operation();
    if (operation?.phase === 'uncertain' && (operation.kind === 'suspend' || operation.kind === 'cancel')) {
      operation = this.beginControl('restart').operation; this.controlStarted(operation.operationId);
    }
    return operation?.kind === 'restart' ? operation.operationId : undefined;
  }
  currentAuthority(): boolean {
    const active = eventScope.getStore();
    if (!active) return this.allowsInput();
    if (active.kind !== 'current' && active.kind !== 'worker') return false;
    const state = this.store.read(this.ref)!;
    const runtime = active.context.scope.runtime;
    const execution = active.context.scope.execution;
    const attempt = execution ? this.store.execution(this.ref, execution.executionId) : undefined;
    const continuedRuntime = !!runtime && !!state.activeRuntime
      && this.store.runtimeContinues(this.ref, runtime, state.activeRuntime, active.context.producer)
      && (!execution || (!!attempt && sameExecution(attempt.ref, execution) && (!attempt.runtime
        || (this.store.runtimeContinues(this.ref, runtime, attempt.runtime, active.context.producer)
          && this.store.runtimeContinues(this.ref, attempt.runtime, state.activeRuntime, active.context.producer)))));
    return sameWorker(state.worker, active.context.producer) && (!runtime || sameRuntime(state.activeRuntime, runtime)
      || continuedRuntime
      || this.store.continuedExecution(this.ref, runtime, active.context.producer, execution)) && !['closing', 'closed', 'suspended'].includes(state.lifecycle);
  }
  run<T>(admission: SessionEventAdmission, work: () => T): T { return eventScope.run(admission, work); }
  admittedExecution(): ExecutionRef | undefined {
    const active = eventScope.getStore();
    return active && (active.kind === 'current' || active.kind === 'worker') ? active.context.scope.execution : undefined;
  }
  outputOrigin(origin: SessionEventContext): SessionEventContext | undefined {
    const value = structuredClone(origin);
    if (value.session.appId !== this.ref.appId || value.session.sessionId !== this.ref.sessionId) return undefined;
    if (value.bindingId && this.store.bindingProducer(this.ref, value.bindingId, value.producer)) value.scope.runtime = this.store.binding(this.ref, value.bindingId)?.ref;
    const runtime = value.scope.runtime;
    if (!runtime || (!this.store.authorizedProducer(this.ref, runtime, value.producer)
      && !this.store.authorizedExecutionObserver(this.ref, runtime, value.producer, value.scope.execution)
      && !(value.bindingId && this.store.bindingProducer(this.ref, value.bindingId, value.producer)))) return undefined;
    if (value.scope.execution) {
      const execution = this.store.execution(this.ref, value.scope.execution.executionId);
      if (!execution) return undefined;
      if (execution.runtime && !sameRuntime(execution.runtime, runtime)) {
        if (!this.store.runtimeContinues(this.ref, execution.runtime, runtime, value.producer)
          && !this.store.runtimeContinues(this.ref, runtime, execution.runtime, value.producer)
          && !this.store.executionReattachedFrom(this.ref, execution.ref, runtime, execution.runtime)) return undefined;
        value.scope.runtime = execution.runtime;
      }
    }
    return value;
  }
  private sameOrContinuedRuntime(left: RuntimeRef | undefined, right: RuntimeRef | undefined, channel: WorkerRef): boolean {
    if (!left || !right) return false;
    if (sameRuntime(left, right)) return true;
    const owner = this.store.read(this.ref)?.worker;
    return !!owner && sameWorker(owner, channel)
      && (this.store.runtimeContinues(this.ref, left, right, channel)
        || this.store.runtimeContinues(this.ref, right, left, channel));
  }
  /** The active runtime when `channel` continued `runtime` into it in process
   *  (same physical CLI), else `runtime` itself. */
  private continuedInto(runtime: RuntimeRef, channel: WorkerRef): RuntimeRef {
    const active = this.store.read(this.ref)?.activeRuntime;
    return active && !sameRuntime(runtime, active) && this.store.runtimeContinues(this.ref, runtime, active, channel) ? active : runtime;
  }
  ingest(message: ControlledWorkerMessage, channel: WorkerRef, recoveredOrigin?: SessionEventContext,
    options?: { suppressOutputProjection?: boolean }): SessionEventAdmission {
    try {
      return this.store.atomic(() => {
        const admission = this.ingestInside(message, channel, recoveredOrigin, options?.suppressOutputProjection === true);
        if (admission.kind === 'reject') throw new IngestRejectRollback(admission);
        return admission;
      });
    } catch (error) {
      if (error instanceof IngestRejectRollback) {
        this.refresh();
        return error.admission;
      }
      throw error;
    }
  }
  /**
   * A Codex App recovery publication can name a predecessor-worker attempt
   * still bound to the old runtime while its live binding reports the current
   * one. The gateway admits that scope only while the exact dispatch remains
   * prepared and the observer/provenance checks pass. The post-flush
   * re-admission in worker-pool must evaluate the same predicate as ingest.
   */
  preparedOriginFor(message: ControlledWorkerMessage, context: SessionEventContext): boolean {
    return (message.type === 'managed_turn_origin' || message.type === 'managed_turn_origin_revoked')
      && (this.ds.initConfig?.cliId ?? this.ds.session.cliId) === 'codex-app'
      && !!message.turnId && context.scope.execution?.turnId === message.turnId
      && context.scope.execution?.dispatchAttempt === message.dispatchAttempt
      && this.ds.session.codexAppDispatchLedger?.some(entry => entry.state === 'prepared'
        && entry.turnId === message.turnId && entry.dispatchAttempt === message.dispatchAttempt) === true;
  }
  private ingestInside(message: ControlledWorkerMessage, channel: WorkerRef, recoveredOrigin: SessionEventContext | undefined,
    suppressOutputProjection: boolean): SessionEventAdmission {
    const metadata = message.sessionContract;
    if (!metadata || metadata.version !== 2 || !sameWorker(metadata.producer, channel)) return { kind: 'reject', reason: 'session_event_context_missing' };
    const context: WorkerContractContext = structuredClone(metadata);
    const sidecar = message.type === 'final_output' ? message.sessionOutputOrigin as SessionEventContext | undefined : undefined;
    if (sidecar && (sidecar.session.appId !== this.ref.appId || sidecar.session.sessionId !== this.ref.sessionId
      || (sidecar.scope.execution && (sidecar.scope.execution.turnId !== message.turnId
        || (context.scope.execution && sidecar.scope.execution.executionId !== context.scope.execution.executionId))))) return { kind: 'reject', reason: 'output_origin_conflict' };
    if (recoveredOrigin) {
      if (context.scope.runtime && !sameRuntime(context.scope.runtime, recoveredOrigin.scope.runtime)) return { kind: 'reject', reason: 'output_runtime_conflict' };
      context.scope.runtime = recoveredOrigin.scope.runtime;
    }
    if (sidecar) {
      const proven = this.outputOrigin(sidecar);
      const binding = context.bindingId && this.store.bindingProducer(this.ref, context.bindingId, channel) ? this.store.binding(this.ref, context.bindingId) : undefined;
      const scopedRuntime = context.scope.runtime ?? binding?.ref;
      if (!proven || (scopedRuntime && !this.sameOrContinuedRuntime(scopedRuntime, proven.scope.runtime, channel))) return { kind: 'reject', reason: 'output_origin_conflict' };
    }
    if (message.type === 'restart_result' && context.scope.operationId !== message.attemptId) return { kind: 'reject', reason: 'restart_operation_mismatch' };
    // Turn authority must refer to an existing admission. Origin publication
    // and revocation cannot create an attempt through the legacy inference path.
    if (['turn_input_received', 'turn_input_committed', 'turn_input_rejected', 'turn_interrupt_result', 'internal_parent_park_result', 'managed_turn_origin', 'managed_turn_origin_revoked'].includes(message.type)
      && message.turnId && !context.scope.execution) return { kind: 'reject', reason: 'execution_scope_missing' };
    if (message.type === 'screen_update' && context.scope.execution) {
      const stored = this.store.execution(this.ref, context.scope.execution.executionId);
      if (!sameExecution(stored?.ref, context.scope.execution)
        || message.turnId !== context.scope.execution.turnId
        || ('dispatchAttempt' in message && message.dispatchAttempt !== context.scope.execution.dispatchAttempt)) {
        delete context.scope.execution;
      }
    }
    if (context.session.appId !== this.ref.appId || context.session.sessionId !== this.ref.sessionId
      || !Number.isSafeInteger(context.sequence) || context.sequence < 1 || context.eventId !== `${channel.workerId}:${context.sequence}`
      || (message.turnId && context.scope.execution && (message.turnId !== context.scope.execution.turnId || ('dispatchAttempt' in message && message.dispatchAttempt !== context.scope.execution.dispatchAttempt)))) return { kind: 'reject', reason: 'session_event_reference_mismatch' };
    if (context.scope.execution && !sameExecution(this.store.execution(this.ref, context.scope.execution.executionId)?.ref, context.scope.execution)) return { kind: 'reject', reason: 'execution_scope_unproven' };
    if (context.bindingId) {
      const runtime = this.store.binding(this.ref, context.bindingId);
      if (runtime && this.store.bindingProducer(this.ref, context.bindingId, channel)) {
        if (context.scope.runtime && !sameRuntime(context.scope.runtime, runtime.ref)) return { kind: 'reject', reason: 'runtime_binding_scope_mismatch' };
        const waitsForBinding = message.type === 'restart_result' && message.status === 'succeeded';
        // A start that never bound can still report why it failed; that report
        // is worker-scoped and must outlive the released reservation.
        const failureReport = message.type === 'error' || message.type === 'worker_error' || (message.type === 'restart_result' && message.status !== 'succeeded');
        if (!runtime.identity && !failureReport && (this.abortedBindings.has(context.bindingId) || ['stopped', 'retiring'].includes(runtime.phase))) return { kind: 'reject', reason: 'runtime_reservation_abandoned' };
        if (!runtime.identity && !failureReport && (waitsForBinding || !['ready', 'turn_input_received', 'turn_input_committed', 'turn_input_rejected', 'managed_turn_origin_revoked', 'restart_result', 'session_ready_ack', 'persistent_backend_target', 'persistent_backend_target_ack', 'queued_activation_submitted'].includes(message.type))) {
          this.store.deferEvent(this.ref, context.bindingId, context.eventId, context.sequence, message);
          return { kind: 'defer', bindingId: context.bindingId };
        }
        if (runtime.identity) context.scope.runtime = runtime.ref;
      }
    }
    // An interrupt receipt describes the commanded executor, not the runtime
    // that originally submitted the turn in the same surviving process.
    if (!recoveredOrigin && message.type !== 'turn_interrupt_result' && context.scope.execution && context.scope.runtime) {
      const stored = this.store.execution(this.ref, context.scope.execution.executionId);
      if (stored?.runtime && !sameRuntime(stored.runtime, context.scope.runtime)
        && this.sameOrContinuedRuntime(stored.runtime, context.scope.runtime, channel)) {
        context.scope.runtime = stored.runtime;
      }
      // An attempt no runtime has bound yet — an opening turn whose input rode
      // the spawn argv before any runtime existed (Pi, Grok, …) — is reported
      // under the binding its observer captured, often the launcher's. Once this
      // worker continued that CLI in process into the active runtime (the relay
      // resolving the real CLI behind its launcher), the attempt runs there.
      // Judged under the launcher's binding its final was refused, and the
      // opening reply never reached the chat.
      if (stored && !stored.runtime) context.scope.runtime = this.continuedInto(context.scope.runtime, channel);
    }
    if (sidecar) {
      const proven = this.outputOrigin(sidecar);
      if (!proven || (context.scope.runtime && !sameRuntime(context.scope.runtime, proven.scope.runtime))
        || (context.scope.execution && proven.scope.execution && context.scope.execution.executionId !== proven.scope.execution.executionId)) return { kind: 'reject', reason: 'output_origin_conflict' };
    }
    // Native conversation IDs and frozen-CLI observations describe the runtime,
    // not execution acceptance. Never reconstruct/mint execution authority from
    // their display-only turnIds.
    if (message.type !== 'cli_session_id' && message.type !== 'cli_frozen' && message.type !== 'turn_native_anchor' && !context.scope.execution && typeof message.turnId === 'string' && context.scope.runtime && this.store.authorizedProducer(this.ref, context.scope.runtime, channel)) {
      // Scenario 3B late-recovery final_output carries a synthetic `late-recovery-*`
      // turnId anchored to `replyTurnId`. Attach `execution_output` to the
      // originating execution instead of minting an unclosed synthetic contract.
      const lookupTurnId = message.type === 'final_output'
        && message.turnId.startsWith('late-recovery-')
        && typeof message.replyTurnId === 'string'
        ? message.replyTurnId
        : message.turnId;
      const existing = this.store.executions(this.ref, lookupTurnId, message.dispatchAttempt);
      const current = this.currentRuntime();
      // A turn the CLI starts itself is reported under the binding it was
      // spawned with; an in-process continuation moved that CLI to `current`.
      const continuedInto = current && !sameRuntime(current, context.scope.runtime) && !existing.some(value => sameRuntime(value.runtime, context.scope.runtime))
        && this.store.runtimeContinues(this.ref, context.scope.runtime, current, channel) ? current : undefined;
      // Its start is a fact of the live CLI, never of an earlier runtime: judged
      // under the spawn binding it would be refused as stale after any rebind
      // (the relay resolving the real CLI, a new native session id), and a
      // zero-prompt session would lose where that turn replies.
      if (continuedInto && message.type === 'terminal_turn_started') context.scope.runtime = continuedInto;
      const preliminary = this.gateway.admit(message.type, context, channel, undefined, isStructuredNoticeProtocolMessage(message));
      if (preliminary.kind === 'reject' || preliminary.kind === 'defer') return preliminary;
      if (continuedInto) context.scope.runtime = continuedInto;
      if (existing.length === 1) context.scope.execution = existing[0].ref;
      else if (!existing.length && message.type !== 'screen_update' && sameRuntime(current, context.scope.runtime)) context.scope.execution = this.admitInput(lookupTurnId, message.dispatchAttempt);
    }
    // Physical screen status is a runtime observation, not an execution claim.
    // A turn that was already running when its physical CLI continued into a
    // new runtime keeps its display attribution: the execution remains on the
    // submitted runtime, while the frame observes the continued live runtime.
    // Unrelated/replaced-process executions still lose scope and are fenced by
    // the gateway below; no execution is minted from an unknown turnId.
    if (message.type === 'screen_update' && context.scope.runtime && context.scope.execution
      && !this.sameOrContinuedRuntime(this.store.execution(this.ref, context.scope.execution.executionId)?.runtime, context.scope.runtime, channel)) {
      delete context.scope.execution;
    }
    const continuationFailure = message.continuationFailure as RuntimeExecutionContinuationFailure | undefined;
    if (continuationFailure !== undefined) {
      if (message.type !== 'turn_terminal' || message.status !== 'failed' || this.ds.initConfig?.cliId !== 'traex'
        || !['traex_auto_model_continuation_rejected', 'traex_auto_model_continuation_timeout'].includes(String(message.errorCode))
        || !context.scope.runtime || !sameExecution(context.scope.execution, continuationFailure?.continuation?.execution)) {
        return { kind: 'reject', reason: 'execution_continuation_failure_unproven' };
      }
      const runtime = this.store.executionContinuationFailureRuntime(this.ref, channel, continuationFailure,
        context.scope.runtime, String(message.errorCode));
      if (!runtime) return { kind: 'reject', reason: 'execution_continuation_failure_unproven' };
      context.scope.runtime = runtime;
      delete context.bindingId;
    }
    const uncertainTerminal = message.type === 'turn_terminal' && contractTerminalStatus(message.status, message.errorCode) === 'reconciling';
    if (['turn_terminal', 'final_output', 'turn_execution_started', 'native_input_consumed'].includes(message.type) && !context.scope.execution) return { kind: 'reject', reason: 'execution_scope_missing' };
    const preparedOrigin = this.preparedOriginFor(message, context);
    const admission = this.gateway.admit(message.type, context, channel, recoveredOrigin, isStructuredNoticeProtocolMessage(message), preparedOrigin);
    if (admission.kind === 'reject' || admission.kind === 'defer') return admission;
    if (message.type === 'internal_parent_park_result') {
      if (typeof message.turnId !== 'string' || !['confirmed', 'refused', 'unknown'].includes(String(message.outcome))) return { kind: 'reject', reason: 'invalid_internal_park_result' };
      const key = { larkAppId: this.ref.appId, sessionId: this.ref.sessionId, turnId: message.turnId, dispatchAttempt: message.dispatchAttempt };
      const waitStore = new InternalParentWaitStore(config.session.dataDir), wait = waitStore.read(key);
      if (!wait || wait.stopRequestId !== message.requestId || wait.execution.workerGeneration !== channel.generation
        || (context.bindingId && context.bindingId !== wait.execution.runtimeBindingId)) return { kind: 'reject', reason: 'internal_park_authority_mismatch' };
      // This dedicated receipt follows an exact native terminal; ordinary
      // execution cancellation remains truthful while IM delivery stays owned.
      if (message.outcome === 'confirmed') { waitStore.recordNativeTerminal(key, wait.execution); waitStore.confirmTerminal(key, wait.execution); }
      return admission;
    }
    const runtime = context.scope.runtime; const execution = context.scope.execution;
    if (execution && runtime && !recoveredOrigin && !uncertainTerminal && ['turn_execution_started', 'native_input_consumed', 'turn_terminal', 'final_output'].includes(message.type)) {
      try { this.store.bindQueuedExecution(this.ref, execution, runtime); }
      catch { return { kind: 'reject', reason: 'execution_runtime_conflict' }; }
    }
    // Prompt and screen frames observe the live CLI. A turn that was running
    // when a semantic rebind (the relay resolving the real CLI behind its
    // launcher, a new native session id) moved this CLI to the active runtime
    // keeps reporting under the runtime it was submitted on; its frames still
    // describe this CLI now, so they land on the runtime it continued into.
    // Without this, every `working` frame of that turn is refused as a stale
    // runtime's, and the daemon keeps the turn looking idle until it ends.
    const liveRuntime = runtime && ['prompt_ready', 'screen_update', 'active_runtime', 'native_reasoning', 'claude_effort', 'model_fallback', 'codex_service_tier'].includes(message.type)
      ? this.continuedInto(runtime, channel) : runtime;
    if (liveRuntime && ['prompt_ready', 'screen_update', 'active_runtime', 'claude_effort', 'native_reasoning', 'model_fallback', 'codex_service_tier', 'remote_backend_state', 'remote_usage', 'usage_update', 'cli_session_id'].includes(message.type)
      && !this.store.acceptObservation(this.ref, channel, liveRuntime, context.sequence)) return { kind: 'reject', reason: 'stale_observation_sequence' };
    let event: ContractEvent | undefined;
    if (message.type === 'ready') event = { type: 'worker_online', worker: channel };
    if (message.type === 'prompt_ready' && liveRuntime) event = { type: 'runtime_ready', runtime: liveRuntime };
    if (message.type === 'screen_update' && liveRuntime && message.status === 'working') event = { type: 'runtime_busy', runtime: liveRuntime };
    if (message.type === 'claude_exit' && runtime) event = { type: 'runtime_lost', runtime, confirmed: true, reason: 'native_exit' };
    if (message.type === 'turn_input_superseded' && message.rememberTerminal !== false && typeof message.turnId === 'string') {
      // This is a current-worker queue observation, deliberately admitted without
      // runtime/execution scope so it can retire an unbound predecessor. Resolve
      // the exact persisted admission only AFTER the gateway authenticated it.
      // Reconfirmable drops (rememberTerminal:false) never mint a terminal.
      const superseded = this.store.executions(this.ref, message.turnId, message.dispatchAttempt)[0];
      if (superseded) {
        const terminalRuntime = superseded.runtime ?? this.currentRuntime();
        event = {
          type: 'execution_terminal', execution: superseded.ref,
          ...(terminalRuntime ? { runtime: terminalRuntime } : {}),
          status: 'cancelled', evidence: 'worker_superseded',
          ...(typeof message.reason === 'string' ? { errorCode: message.reason } : {}),
        };
      }
    }
    if (message.type === 'turn_execution_started' && runtime && execution) event = { type: 'execution_phase', runtime, execution, phase: 'submitting' };
    if (message.type === 'native_input_consumed' && runtime && execution) event = { type: 'execution_phase', runtime, execution, phase: 'accepted' };
    if (message.type === 'turn_terminal' && runtime && execution) {
      const code = typeof message.errorCode === 'string' ? message.errorCode : undefined;
      event = { type: 'execution_terminal', runtime, execution,
        status: contractTerminalStatus(message.status, code),
        evidence: continuationFailure ? 'continuation_abandoned' : code === 'preempted_by_user_message' ? 'caller_interrupt_boundary' : uncertainTerminal ? 'observer_loss' : 'native_terminal', ...(code ? { errorCode: code } : {}) };
    }
    if (message.type === 'final_output' && execution && !suppressOutputProjection) {
      event = { type: 'execution_output', execution, output: { availability: message.content ? 'available' : 'empty', ...(typeof message.content === 'string' ? { content: message.content } : {}), completeness: message.turnFailed ? 'partial' : 'final' } };
    }
    if (message.type === 'restart_result' && typeof message.attemptId === 'string') event = { type: 'control_result', operationId: message.attemptId, phase: message.status === 'succeeded' ? 'confirmed' : message.untouched ? 'failed_before_effect' : message.status === 'failed' ? 'rejected' : 'uncertain', ...(runtime ? { runtime } : {}), ...(message.status === 'failed' && typeof message.category === 'string' ? { error: message.category } : {}) };
    if (message.type === 'turn_interrupt_result' && context.scope.operationId) {
      const operation = this.operation(context.scope.operationId);
      if (!operation || operation.kind !== 'cancel' || operation.targetExecution?.turnId !== message.turnId
        || !sameExecution(operation.targetExecution, execution)
        || (operation.targetRuntime && !sameRuntime(operation.targetRuntime, runtime))) return { kind: 'reject', reason: 'cancel_operation_mismatch' };
      event = { type: 'control_result', operationId: operation.operationId, phase: message.delivered ? 'confirmed' : message.reason === 'delivery_failed' ? 'uncertain' : 'rejected' };
    }
    if (event) {
      const result = this.store.apply(this.ref, event, context.eventId);
      if (result.decision === 'conflict' || result.decision === 'stale') return { kind: 'reject', reason: result.reason ?? `contract_${result.decision}` };
      if (event.type === 'control_result') this.reattachToLiveRuntime();
      if (continuationFailure) this.store.rejectExecutionContinuation(this.ref, continuationFailure.bindingId);
      if (this.ds.initConfig?.cliId === 'traex' && event.type === 'execution_phase' && event.execution.dispatchAttempt === undefined
        && (event.phase === 'submitting' || event.phase === 'accepted')) {
        this.store.consumeExecutionContinuation(this.ref, channel, event.execution, event.runtime);
      }
      this.refresh();
    }
    if (message.type === 'claude_exit' && runtime) {
      let currentPhysicalExit = false;
      // Exits may name the launcher's binding or the latest same-process
      // binding. Retire both directions of the proven continuation lineage;
      // executions stay on the runtime they originally ran under.
      const exited = new Map<string, RuntimeContract>();
      for (const ref of this.store.runtimeExitLineage(this.ref, runtime, channel)) {
        for (const sibling of this.store.physicalRuntimes(this.ref, ref)) exited.set(sibling.ref.runtimeId, sibling);
      }
      for (const sibling of exited.values()) {
        if (!sameRuntime(sibling.ref, runtime)) this.store.apply(this.ref, { type: 'runtime_lost', runtime: sibling.ref, confirmed: true, reason: 'physical_exit' }, `${context.eventId}:${sibling.ref.runtimeId}`);
        this.store.markUnresolvedExecutions(this.ref, sibling.ref);
        if (sameRuntime(sibling.ref, this.currentRuntime())) currentPhysicalExit = true;
      }
      this.refresh();
      const current = this.currentRuntime();
      if (currentPhysicalExit && current && !this.store.hasPendingRuntimeReplacement(this.ref, current)) return { kind: 'current', context: { ...context, scope: { ...context.scope, runtime: current } } };
    }
    return admission;
  }
  workerLost(worker: WorkerRef): void {
    this.store.atomic(() => {
      this.store.apply(this.ref, { type: 'worker_lost', worker });
      const runtime = this.store.runtime(this.ref);
      if (!runtime || !sameWorker(runtime.worker, worker)) return;
      this.store.apply(this.ref, { type: 'runtime_lost', runtime: runtime.ref, confirmed: false, reason: 'worker_disconnected' });
      // Unsettled attempts on any runtime this worker continued into the lost
      // one ran in the same CLI. Mark each such runtime once, not per attempt.
      const sources = new Map<string, RuntimeRef>();
      for (const execution of this.store.executions(this.ref)) {
        if (execution.runtime && !['succeeded', 'failed', 'cancelled'].includes(execution.phase)) {
          sources.set(JSON.stringify([execution.runtime.runtimeId, execution.runtime.epoch]), execution.runtime);
        }
      }
      for (const source of sources.values()) {
        if (this.store.runtimeContinues(this.ref, source, runtime.ref, worker)) this.store.markUnresolvedExecutions(this.ref, source);
      }
    });
    this.refresh();
  }
}
export function controllerForSession(ds: DaemonSession, bootstrap = false): SessionController | undefined {
  if (!sessionContractsEnabled() || !isOutputJournalAppId(ds.larkAppId)) return undefined;
  if (!bootstrap && !ds.initConfig?.sessionContract && ds.session.sessionContractRevision === undefined) return undefined;
  let controller = controllers.get(ds);
  if (controller && (controller.ref.appId !== ds.larkAppId || controller.ref.sessionId !== ds.session.sessionId)) {
    // The DaemonSession object outlives its session: the /repo switch paths
    // close the old session and swap a replacement into the same object
    // before forking a new worker. The cached controller is pinned to the
    // closed predecessor's (appId, sessionId); detach it so late callbacks
    // cannot touch the replacement, then bind a fresh controller.
    controller.detach();
    controller = undefined;
  }
  if (!controller) { controller = new SessionController(ds); controllers.set(ds, controller); }
  return controller;
}

function readExecutionFromPrimarySnapshot(
  snapshot: NonNullable<DaemonSession['session']['sessionRuntimeContract']>,
  ref: ContractSessionRef,
  turnId: string,
  dispatchAttempt?: number,
): ExecutionContract | undefined {
  if (snapshot.session.ref.appId !== ref.appId || snapshot.session.ref.sessionId !== ref.sessionId) {
    return undefined;
  }
  const rows = snapshot.tables?.entities;
  if (!Array.isArray(rows)) return undefined;
  for (const row of rows) {
    if (row.kind !== 'execution' || typeof row.value !== 'string') continue;
    try {
      const parsed = JSON.parse(row.value) as ExecutionContract;
      if (parsed?.ref?.turnId === turnId && parsed.ref.dispatchAttempt === dispatchAttempt) {
        return parsed;
      }
    } catch { /* ignore malformed row */ }
  }
  return undefined;
}

/** Read-only inspection of a persisted execution contract for a session turn.
 *  Never calls `store.ensure()`, never constructs a `SessionController`, and
 *  never mutates `ds` or SQLite — safe to call before rollbackable restore or
 *  fork decisions. */
export function readPersistedExecutionContract(
  ds: DaemonSession,
  turnId?: string,
  dispatchAttempt?: number,
): { hasContract: boolean; execution?: ExecutionContract; phase?: ExecutionPhase } {
  if (!sessionContractsEnabled() || !isOutputJournalAppId(ds.larkAppId)) {
    return { hasContract: false };
  }
  const ref: ContractSessionRef = { appId: ds.larkAppId, sessionId: ds.session.sessionId };
  const cached = controllers.get(ds);
  if (cached && cached.ref.appId === ref.appId && cached.ref.sessionId === ref.sessionId) {
    const state = cached.store.read(ref);
    if (!state) return { hasContract: false };
    const execution = turnId ? cached.store.executions(ref, turnId, dispatchAttempt)[0] : undefined;
    return {
      hasContract: true,
      ...(execution ? { execution, phase: execution.phase } : {}),
    };
  }
  const primarySnapshot = ds.session.sessionRuntimeContract && sessionContractPrimary(ds.larkAppId)
    ? ds.session.sessionRuntimeContract
    : undefined;
  if (primarySnapshot
    && primarySnapshot.session.ref.appId === ref.appId
    && primarySnapshot.session.ref.sessionId === ref.sessionId) {
    // Primary snapshot is authoritative: SessionController.constructor restores
    // it over local SQLite, so never fall through to stale local rows if the
    // queried execution is absent from the snapshot.
    const execution = turnId
      ? readExecutionFromPrimarySnapshot(primarySnapshot, ref, turnId, dispatchAttempt)
      : undefined;
    return {
      hasContract: true,
      ...(execution ? { execution, phase: execution.phase } : {}),
    };
  }
  const dbPath = join(config.session.dataDir, 'session-stores', ds.larkAppId, 'sessions.db');
  if (!ds.initConfig?.sessionContract
    && ds.session.sessionContractRevision === undefined
    && !existsSync(dbPath)) {
    return { hasContract: false };
  }
  try {
    const store = sessionContractStore(config.session.dataDir, ds.larkAppId);
    const state = store.read(ref);
    if (!state) return { hasContract: false };
    const execution = turnId ? store.executions(ref, turnId, dispatchAttempt)[0] : undefined;
    return {
      hasContract: true,
      ...(execution ? { execution, phase: execution.phase } : {}),
    };
  } catch {
    return { hasContract: false };
  }
}
