import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { findOnlineDaemon } from '../../utils/daemon-discovery.js';
import { createRemoteExecutionCapacityPort } from './execution-capacity-ipc.js';
import { config } from '../../config.js';
import { getBot } from '../../bot-registry.js';
import { readGlobalConfig } from '../../global-config.js';
import { resolveExecutionConcurrencyPolicy } from '../../core/execution-capacity-policy.js';
import { requestExecutionCapacityQueueWake } from '../../core/worker-pool.js';
import { registerExecutionCapacitySubjectDriver } from '../../core/execution-capacity-drivers.js';
import { freezeOwnedExecutionCreatorBirth, readOwnedAuthorizedRunCreatorBirth, executionCapacityOwnedBotId, readExecutionCapacityState, readExecutionCapacityRecord } from '../../services/session-store.js';
import { admitExecutionCapacity, cancelWaitingExecutionCapacity, transitionExecutionCapacitySubject, type ExecutionCapacityRecord } from '../../services/execution-capacity.js';
import { logger } from '../../utils/logger.js';
import { withFileLockSync } from '../../utils/file-lock.js';
import { pendingExecutionCapacityRollbacks, exactRollbackGrant, publishExecutionCapacityRollback, readExecutionCapacityRollback, rollbackReceipt } from './execution-capacity-rollback.js';
import { readExecutionCapacityPreparation, parseExecutionCapacityPreparation } from './execution-capacity-preparation.js';
import { readExecutionCapacitySettlement, writeExecutionCapacitySettlement, executionCapacitySettlementPath, sameExecutionCapacitySettlementGrant, assertExecutionCapacitySettlementProof, type ExecutionCapacitySettlement } from './execution-capacity-settlement.js';
import { createBotmuxAttemptLeaseProvider } from './botmux-attempt-lease.js';
import type { ExecutionCapacityPort, ExecutionCapacityGrant, AttemptLeaseBinding, AttemptLeaseProvider } from './runtime-host-contract.js';

const installed = new Map<string, ExecutionCapacityPort>();
interface CapacityObservationRetryQueue {
  pending: Map<string, Array<() => void>>;
  timer?: NodeJS.Timeout;
}
const observationRetryQueues = new Map<string, CapacityObservationRetryQueue>();
function policy(receiverBot: string) {
  let local;
  try { local = getBot(receiverBot).config.executionConcurrency; } catch { local = undefined; }
  return resolveExecutionConcurrencyPolicy(readGlobalConfig().executionConcurrency, local);
}
export function v3ExecutionCapacityEnabled(receiverBot: string): boolean { return policy(receiverBot).enabled; }
/** Installation validation, never initialize/switch another Bot's global store. */
export function botmuxExecutionCapacityPort(receiverBot?: string): ExecutionCapacityPort | undefined {
  const app = receiverBot ?? executionCapacityOwnedBotId();
  if (!app) {
    if (readGlobalConfig().executionConcurrency?.enabled) throw new Error('execution capacity policy requires an installed receiving Bot adapter');
    return undefined;
  }
  const root = config.session.dataDir;
  const local = executionCapacityOwnedBotId() === app;
  const locallyEnabled = policy(app).enabled;
  if (local && !locallyEnabled) return undefined;
  const daemon = local ? undefined : findOnlineDaemon(app, root);
  // Discovering a modern remote adapter does not enable capacity. The facade
  // authenticates its receiver policy before routing new work. An absent/legacy
  // receiver with a locally disabled policy retains the historical direct path.
  if (!local && (!daemon || (daemon.executionCapacityIpcProtocol !== 'v1' && !locallyEnabled))) {
    if (locallyEnabled) throw new Error('execution capacity receiving daemon is unavailable');
    return undefined;
  }
  const key = JSON.stringify([app, root, local ? 'local' : [daemon!.ipcPort, daemon!.bootInstanceId, daemon!.executionCapacityIpcProtocol]]);
  let port = installed.get(key);
  if (!port) {
    if (local) port = createBotmuxExecutionCapacityPort(app);
    else port = createRemoteExecutionCapacityPort({ daemon: daemon!, rediscover: () => findOnlineDaemon(app, root) });
    installed.set(key, port);
  }
  return port;
}
export { prepareExecutionCapacityRequest as prepareV3ExecutionCapacity } from './execution-capacity-preparation.js';
/** Routing only: all counters, queues and proofs stay at each receiving daemon. */
export function routeExecutionCapacityPorts(targets: ReadonlyMap<string, ExecutionCapacityPort>): ExecutionCapacityPort {
  const target = (app: string): ExecutionCapacityPort => { const port = targets.get(app); if (!port) throw new Error('receiving capacity adapter was not installed'); return port; };
  return {
    enabled: app => targets.get(app)?.enabled(app) ?? false,
    reserve: (prepared, signal) => target(prepared.subject.receiverBot).reserve(prepared, signal),
    validateReceiver: async app => { const port = target(app); if (port.validateReceiver) await port.validateReceiver(app); },
    resolveReceiver: async app => {
      // Facade omission is an intentional legacy-disabled route, not an unknown
      // transport. Unknown/auth failures throw before the target map is built.
      const port = targets.get(app);
      if (!port) return false;
      return port.resolveReceiver ? port.resolveReceiver(app) : port.enabled(app);
    },
    createIntent: grant => target(grant.receiverBot).createIntent(grant),
    bind: (grant, acquisition) => target(grant.receiverBot).bind(grant, acquisition),
    beforeDispatch: (grant, phase) => target(grant.receiverBot).beforeDispatch(grant, phase),
    nativeAccepted: grant => target(grant.receiverBot).nativeAccepted(grant),
    mainTerminal: grant => target(grant.receiverBot).mainTerminal(grant),
    outerClosed: grant => target(grant.receiverBot).outerClosed(grant),
    reconciliationRequired: (grant, reason) => {
      const mark = target(grant.receiverBot).reconciliationRequired;
      if (!mark) throw new Error('receiving capacity reconciliation adapter was not installed');
      return mark(grant, reason);
    },
    complete: (grant, proof, finalize) => target(grant.receiverBot).complete(grant, proof, finalize),
    failUnexecuted: (grant, reason) => target(grant.receiverBot).failUnexecuted(grant, reason),
    recoverUnexecuted: prepared => {
      const port = target(prepared.subject.receiverBot);
      if (!port.recoverUnexecuted) throw new Error('receiving rollback recovery adapter unavailable');
      return port.recoverUnexecuted(prepared);
    },
    recoverClosed: (binding, proof, finalize) => {
      // Exact subject ownership selects the receiver; never use the sender's
      // ordinary-session map as an absence proof for a remote attempt.
      if (targets.size === 1) return targets.values().next().value?.recoverClosed?.(binding, proof, finalize) ?? false;
      try {
        const prepared = JSON.parse(readFileSync(`${binding.attemptDir}/execution-capacity-request.json`, 'utf8'));
        if (prepared.subject?.runId !== binding.runId || prepared.subject.attemptId !== binding.attemptId || prepared.subject.attemptDir !== binding.attemptDir) return false;
        return targets.get(prepared.subject.receiverBot)?.recoverClosed?.(binding, proof, finalize) ?? false;
      } catch { return false; }
    },
  };
}
export function executionCapacityLeaseIdentity(acquisition: import('./runtime-host-contract.js').AttemptLeaseAcquisition): string {
  const token = acquisition.hostToken as { runId?: unknown; attemptId?: unknown; ownerPid?: unknown; ownerProcStart?: unknown } | undefined;
  const identity = acquisition.auditKind === 'workerFence' && token?.runId && token.attemptId && token.ownerPid && token.ownerProcStart
    ? [acquisition.auditKind, token.runId, token.attemptId, token.ownerPid, token.ownerProcStart] : acquisition;
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}
function grantFor(app: string, record: ExecutionCapacityRecord): ExecutionCapacityGrant {
  if (!record.token || !record.ownerEpoch || !record.inFlight[0]) throw new Error('capacity reservation is unavailable');
  return { receiverBot: app, subjectId: record.sessionId, requestId: record.inFlight[0].id, token: record.token, ownerEpoch: record.ownerEpoch };
}
export function createBotmuxExecutionCapacityPort(receiverBot: string, options: { leaseProvider?: AttemptLeaseProvider } = {}): ExecutionCapacityPort {
  if (executionCapacityOwnedBotId() !== receiverBot) throw new Error('capacity adapter installation requires the receiving owned Bot store');
  const root = config.session.dataDir;
  const leaseProvider = options.leaseProvider ?? createBotmuxAttemptLeaseProvider();
  // All short-lived adapters for one owned store share the same retry queue.
  // Allocate timing only on a real failed observation and dispose it at idle.
  const queueKey = JSON.stringify([receiverBot, root]);
  let retryQueue = observationRetryQueues.get(queueKey);
  if (!retryQueue) {
    retryQueue = { pending: new Map() };
    observationRetryQueues.set(queueKey, retryQueue);
  }
  const retries = retryQueue;
  const pending = retries.pending;
  const stopRetryTimer = () => {
    if (!retries.timer) return;
    clearInterval(retries.timer);
    retries.timer = undefined;
  };
  const ensureRetryTimer = () => {
    if (retries.timer || !pending.size) return;
    retries.timer = setInterval(() => {
      if (executionCapacityOwnedBotId() !== receiverBot || config.session.dataDir !== root) {
        stopRetryTimer();
        return;
      }
      for (const [token, entries] of pending) {
        try { while (entries.length) { entries[0](); entries.shift(); } pending.delete(token); }
        catch { /* exact stop/terminal proof retains retry responsibility */ }
      }
      if (!pending.size) stopRetryTimer();
    }, 1000);
    retries.timer.unref();
  };
  const assertAuthority = () => {
    if (executionCapacityOwnedBotId() !== receiverBot || config.session.dataDir !== root) throw new Error('receiving capacity authority changed');
  };
  const recordFor = (id: string) => { assertAuthority(); return readExecutionCapacityRecord(receiverBot, id); };
  const observe = (grant: ExecutionCapacityGrant, operation: () => void): boolean => {
    const entries = pending.get(grant.token);
    if (entries) { entries.push(operation); ensureRetryTimer(); return false; }
    try { assertAuthority(); operation(); return true; }
    catch (error) { pending.set(grant.token, [operation]); ensureRetryTimer(); logger.warn(`[capacity] durable subject observation pending: ${String(error)}`); return false; }
  };
  const settlementFor = (grant: ExecutionCapacityGrant, proof: string): ExecutionCapacitySettlement | undefined => {
    const row = recordFor(grant.subjectId);
    if (grant.receiverBot !== receiverBot || !row || row.subject?.kind !== 'v3_attempt' || row.subject.receiverBot !== receiverBot || row.ownerEpoch !== grant.ownerEpoch
      || (row.token && row.token !== grant.token)) return undefined;
    const binding = { runId: row.subject.runId!, attemptId: row.subject.attemptId!, attemptDir: row.subject.attemptDir! };
    const prior = readExecutionCapacitySettlement(binding);
    if (prior && (!sameExecutionCapacitySettlementGrant(prior.grant, grant)
      || prior.leaseIdentity !== (row.leaseIdentity ?? 'no_lease'))) throw new Error('durable settlement token/lease ownership changed');
    if (!row.token) {
      if (!prior) return undefined;
      if (row.terminalProof !== prior.terminalProof || !row.history.some(input => input.id === grant.requestId)) throw new Error('exact SQL settlement acknowledgement unavailable');
    } else if (!row.inFlight.some(input => input.id === grant.requestId) || prior?.status === 'finalized') {
      throw new Error('durable settlement does not match held execution');
    }
    assertExecutionCapacitySettlementProof(binding, prior?.terminalProof ?? proof);
    return prior ?? { version: 1, binding, grant: { receiverBot: grant.receiverBot, subjectId: grant.subjectId, requestId: grant.requestId, token: grant.token, ownerEpoch: grant.ownerEpoch },
      leaseIdentity: row.leaseIdentity ?? 'no_lease', terminalProof: proof, status: 'pending' };
  };
  const withSettlement = (grant: ExecutionCapacityGrant, proof: string, act: (intent: ExecutionCapacitySettlement) => void): void => {
    const row = recordFor(grant.subjectId);
    if (!row?.subject?.attemptDir || row.ownerEpoch !== grant.ownerEpoch || (row.token && row.token !== grant.token)) return;
    const binding = { runId: row.subject.runId!, attemptId: row.subject.attemptId!, attemptDir: row.subject.attemptDir };
    withFileLockSync(executionCapacitySettlementPath(binding), () => {
      const intent = settlementFor(grant, proof);
      if (intent) act(intent);
    });
  };
  const port: ExecutionCapacityPort = {
    enabled: app => policy(app).enabled,
    async reserve(prepared, signal) {
      assertAuthority();
      parseExecutionCapacityPreparation(prepared);
      if (prepared.subject.receiverBot !== receiverBot || prepared.subject.kind !== 'v3_attempt') throw new Error('capacity subject belongs to another receiver');
      const id = prepared.subject.subjectId;
      // Only an actually loaded, immutable authorized envelope can select attributed quota.
      const { loadAuthorizedV3Run } = await import('./run-envelope.js');
      const { authorizedRunBirthContext } = await import('./botmux-run-birth.js');
      let referencedBirth;
      try {
        const attemptParts = prepared.subject.attemptId!.split('/');
        const runDir = resolve(prepared.subject.attemptDir!, ...attemptParts.map(() => '..'));
        const loaded = loadAuthorizedV3Run(runDir, { expectedRunId: prepared.subject.runId });
        if (JSON.stringify(loaded.envelope.creatorBirthRef) === JSON.stringify(prepared.creatorBirthRef) && prepared.creatorBirthRef) {
          referencedBirth = readOwnedAuthorizedRunCreatorBirth(prepared.creatorBirthRef, authorizedRunBirthContext(loaded));
        }
      } catch { /* otherwise-authorized legacy producers stay explicitly unknown and capped */ }
      const prior = recordFor(id);
      if (prior?.creatorBirth && prior.creatorBirth.kind !== 'unattributed'
        && (!referencedBirth || referencedBirth.nonce !== prior.creatorBirth.nonce)) throw new Error('prior execution birth authorization unverified; existing quota retained');
      if (prior?.token) {
        const grant = grantFor(receiverBot, prior);
        if (prior.launchStage === 'planned' || prior.launchStage === 'create_intent') {
          const binding = { runId: prepared.subject.runId!, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! };
          const lookup = leaseProvider.lookup!(binding);
          if (lookup.status === 'present') {
            if (prior.launchStage === 'planned') port.createIntent(grant);
            port.bind(grant, lookup.acquisition);
            return { ...grant, restoredLease: lookup.acquisition };
          }
          if (lookup.status === 'absent') {
            await port.failUnexecuted(grant, 'planned_orphan_lease_absent');
            throw new Error('planned capacity reservation cancelled after exact lease absence');
          }
        }
        throw new Error('execution subject requires reconciliation; no automatic replay');
      }
      if (prior?.history.some(request => request.id === prepared.requestId && request.outcome !== 'not_started')) throw new Error('execution subject already settled; no automatic replay');
      if (signal?.aborted) throw new Error('execution capacity request cancelled before admission');
      const birth = prior?.creatorBirth ?? referencedBirth ?? freezeOwnedExecutionCreatorBirth(receiverBot, `v3_run:${prepared.subject.runId}`, undefined, undefined,
        prepared.creatorBirthRef ? 'run_birth_reference_unverified' : 'run_birth_missing_at_rollout').birth;
      const input = { id: prepared.requestId, kind: 'v3_attempt' as const, payload: { content: prepared.input }, turnId: prepared.requestId,
        snapshot: structuredClone(prepared.snapshot), state: 'prepared' as const, admittedAt: prepared.submittedAt,
        ...(birth.kind === 'connector/service' && birth.stableId === 'botmux:scheduler' && birth.provenance.source === 'service'
          && birth.provenance.evidenceId.startsWith('schedule:') ? { executionKind: 'scheduled' as const } : {}) };
      const executionPolicy = policy(receiverBot);
      const admission = admitExecutionCapacity({ botId: receiverBot, sessionId: id, subject: prepared.subject, creatorBirth: birth,
        request: input, policy: executionPolicy, bootId: `v3:${process.pid}`,
        // Every newly queued v3 attempt is a cold execution. Restored leases
        // return above and never pay the cold-start pacing budget.
        forceQueue: executionPolicy.enabled && Number.isFinite(executionPolicy.maxColdStartsPerDrain) });
      if (admission.kind === 'rejected') throw new Error(admission.reason);
      if (admission.kind === 'dispatch') return grantFor(receiverBot, recordFor(id)!);
      return await new Promise<ExecutionCapacityGrant>((resolve, reject) => {
        let unregister = () => {};
        let finished = false;
        const finish = (grant?: ExecutionCapacityGrant, error?: Error) => {
          if (finished) return;
          finished = true;
          unregister(); signal?.removeEventListener('abort', abort);
          requestExecutionCapacityQueueWake();
          if (grant) resolve(grant); else reject(error!);
        };
        const abort = () => {
          try { cancelWaitingExecutionCapacity(receiverBot, id); } catch (error) { finish(undefined, error as Error); return; }
          finish(undefined, new Error('execution capacity queue cancelled'));
        };
        unregister = registerExecutionCapacitySubjectDriver(id, { receiverBot, allowed: () => !signal?.aborted,
          dispatch: () => finish(grantFor(receiverBot, recordFor(id)!)),
          rejected: reason => finish(undefined, new Error(reason)) });
        // One receiver timer and one coalesced wake, never one poll per waiter.
        requestExecutionCapacityQueueWake();
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
    },
    createIntent: grant => { assertAuthority(); transitionExecutionCapacitySubject(grant, 'create'); },
    bind: (grant, acquisition) => {
      assertAuthority();
      const identity = executionCapacityLeaseIdentity(acquisition);
      transitionExecutionCapacitySubject(grant, 'bind', identity);
    },
    beforeDispatch: (grant, phase) => { assertAuthority(); transitionExecutionCapacitySubject(grant, phase); },
    nativeAccepted: grant => { observe(grant, () => { transitionExecutionCapacitySubject(grant, 'native'); }); },
    mainTerminal: grant => { observe(grant, () => { transitionExecutionCapacitySubject(grant, 'main'); }); },
    outerClosed: grant => { observe(grant, () => { transitionExecutionCapacitySubject(grant, 'closed'); }); },
    complete: (grant, proof, finalize) => {
      // Persist responsibility even when an earlier SQL observation is queued.
      // Failure is fail-closed; the held receipt + durable verdict let a fresh
      // runtime retry publication, but never authorize release without it.
      try { withSettlement(grant, proof, writeExecutionCapacitySettlement); }
      catch (error) { logger.warn(`[capacity] durable settlement publication pending: ${String(error)}`); }
      return observe(grant, () => withSettlement(grant, proof, intent => {
        writeExecutionCapacitySettlement(intent);
        if (intent.status === 'finalized') return;
        const row = recordFor(grant.subjectId)!;
        const lookup = leaseProvider.lookup?.(intent.binding);
        if (lookup?.status === 'present' && row.leaseIdentity
          && executionCapacityLeaseIdentity(lookup.acquisition) !== intent.leaseIdentity) throw new Error('exact settlement lease identity changed');
        const drained = leaseProvider.drainExternallyOwned(intent.binding);
        if (drained.status !== 'closed') throw new Error('exact executor stop is still pending/unknown');
        if (row.token) {
          if (!row.stopProof) transitionExecutionCapacitySubject(grant, 'closed');
          transitionExecutionCapacitySubject(grant, 'complete', intent.terminalProof);
        }
        // SQL may already be released after a previous owner exited here. The
        // exact grant/terminal acknowledgement above still guards finalization.
        drained.finalizeAfterProof(); finalize?.();
        writeExecutionCapacitySettlement({ ...intent, status: 'finalized' });
        requestExecutionCapacityQueueWake();
      }));
    },
    reconciliationRequired: (grant, reason) => {
      assertAuthority();
      const row = recordFor(grant.subjectId);
      if (!row || row.token !== grant.token || row.ownerEpoch !== grant.ownerEpoch
        || !row.inFlight.some(input => input.id === grant.requestId)) throw new Error('execution subject reconciliation reservation changed');
      const binding = { runId: row.subject!.runId!, attemptId: row.subject!.attemptId!, attemptDir: row.subject!.attemptDir! };
      const prepared = readExecutionCapacityPreparation(binding);
      if (!prepared || prepared.subject.subjectId !== grant.subjectId || prepared.requestId !== grant.requestId
        || JSON.stringify(prepared.snapshot) !== JSON.stringify(row.inFlight.find(input => input.id === grant.requestId)!.snapshot)) throw new Error('execution subject reconciliation preparation changed');
      const lookup = leaseProvider.lookup!(binding);
      if (lookup.status !== 'present' || executionCapacityLeaseIdentity(lookup.acquisition) !== row.leaseIdentity
        || leaseProvider.drainExternallyOwned(binding).status !== 'closed') throw new Error('execution subject reconciliation original lease is not closed');
      transitionExecutionCapacitySubject(grant, 'reconcile', reason);
    },
    failUnexecuted: (grant, reason) => {
      assertAuthority();
      const exact = exactRollbackGrant(grant);
      const row = recordFor(grant.subjectId);
      if (grant.receiverBot !== receiverBot || row?.subject?.receiverBot !== receiverBot) throw new Error('rollback receiver changed');
      const prior = readExecutionCapacityRollback(grant);
      if (prior?.status === 'released') {
        publishExecutionCapacityRollback(grant, reason, 'released');
        return { status: 'already_released', grant: exact };
      }
      if (!row.token && row.ownerEpoch === grant.ownerEpoch && row.stopProof === rollbackReceipt(grant)
        && row.history.some(input => input.id === grant.requestId && input.outcome === 'not_started')) {
        publishExecutionCapacityRollback(grant, reason, 'released');
        return { status: 'already_released', grant: exact };
      }
      if (row.token !== grant.token || row.ownerEpoch !== grant.ownerEpoch || !row.inFlight.some(input => input.id === grant.requestId)) throw new Error('rollback exact reservation changed');
      // Publication failure is a rejection; never release without a retry owner.
      publishExecutionCapacityRollback(grant, reason);
      const binding = { runId: row.subject.runId!, attemptId: row.subject.attemptId!, attemptDir: row.subject.attemptDir! };
      let absent = false;
      try { absent = leaseProvider.lookup?.(binding)?.status === 'absent'; } catch { /* uncertainty retains exact duty */ }
      if (!absent || grant.restoredLease || row.leaseIdentity || row.spawnAttempted || row.inFlight.some(input => input.state !== 'prepared')) return { status: 'retained', grant: exact };
      transitionExecutionCapacitySubject(grant, 'fail', reason);
      publishExecutionCapacityRollback(grant, reason, 'released');
      requestExecutionCapacityQueueWake();
      return { status: 'released', grant: exact };
    },
    recoverUnexecuted: async prepared => {
      assertAuthority(); parseExecutionCapacityPreparation(prepared);
      if (prepared.subject.receiverBot !== receiverBot) throw new Error('rollback recovery receiver changed');
      const binding = { runId: prepared.subject.runId!, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! };
      const original = readExecutionCapacityPreparation(binding);
      if (!original || JSON.stringify(original) !== JSON.stringify(prepared)) throw new Error('rollback recovery preparation changed');
      const duties = pendingExecutionCapacityRollbacks(prepared);
      if (duties.length) {
        let settled = true;
        for (const duty of duties) if ((await port.failUnexecuted(duty.grant, duty.reason)).status === 'retained') settled = false;
        return settled;
      }
      const row = recordFor(prepared.subject.subjectId);
      if (!row) return true; // reserve never committed; no grant is invented
      if (!row.token) {
        // Token absence is not no-start proof when an old/uncertain input is
        // still in flight. Leave reconciliation intact for an exact retry.
        if (row.phase === 'reconciliation_required' || row.inFlight.length) return false;
        cancelWaitingExecutionCapacity(receiverBot, prepared.subject.subjectId);
        return true;
      }
      const result = await port.failUnexecuted(grantFor(receiverBot, row), 'durable_unexecuted_recovery');
      return result.status !== 'retained';
    },
    recoverClosed: (binding: AttemptLeaseBinding, proof, finalize) => {
      assertAuthority();
      const record = Object.values(readExecutionCapacityState(receiverBot)?.records ?? {}).find(row => row.token
        && row.subject?.runId === binding.runId && row.subject.attemptId === binding.attemptId && row.subject.attemptDir === binding.attemptDir);
      const intent = readExecutionCapacitySettlement(binding);
      if (!record) {
        if (intent?.status === 'pending') {
          const released = recordFor(intent.grant.subjectId);
          if (!released || released.token || released.ownerEpoch !== intent.grant.ownerEpoch || released.terminalProof !== intent.terminalProof
            || !released.history.some(input => input.id === intent.grant.requestId)) throw new Error('durable settlement SQL acknowledgement changed');
          return observe(intent.grant, () => withSettlement(intent.grant, intent.terminalProof, pendingIntent => {
            // The caller already supplied the exact provider close result. SQL
            // release is acknowledged by the same token/owner/digest history;
            // only the lost finalize/ACK tail remains, never another release.
            if (pendingIntent.status !== 'finalized') {
              finalize(); writeExecutionCapacitySettlement({ ...pendingIntent, status: 'finalized' });
              requestExecutionCapacityQueueWake();
            } else writeExecutionCapacitySettlement(pendingIntent);
          }));
        }
        // Preserve the existing idempotent no-held-receipt finalize contract.
        finalize(); return true;
      }
      const grant = grantFor(receiverBot, record);
      if (intent && !sameExecutionCapacitySettlementGrant(intent.grant, grant)) throw new Error('durable settlement token/owner changed');
      port.outerClosed(grant); return port.complete(grant, proof, finalize);
    },
  };
  return port;
}
