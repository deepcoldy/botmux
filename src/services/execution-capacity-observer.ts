import type { Session } from '../types.js';
import type { PersistentBackendTarget } from '../adapters/backend/types.js';
import { readProcessStartIdentity } from '../core/session-marker.js';
import { pidNotProvablyGone } from '../utils/process-alive.js';
import { executionCapacityRecoveryReceipt, recoveryReceiptMatches, archiveExecutionCapacityTerminal,
  type ExecutionCapacityRecord, type ExecutionCapacityRecoveryReceipt } from './execution-capacity.js';
import { mutateExecutionCapacity, readExecutionCapacityState, getOwnedSession, getSessionFresh } from './session-store.js';
import type { SessionContractStore, ExecutionObservationAlias } from './session-contract-store.js';
import { readClaudeCapacityObservation, claudeCapacityObservationMatches, observationInputDigest,
  type CapacityObservationInput, type ClaudeCapacityObservation } from './claude-capacity-observation.js';
import { reusableRuntimeIdentity, sameRuntime, sameWorker, sameExecution,
  type RuntimeIdentity, type RuntimeRef, type ExecutionRef, type ExecutionContract, type WorkerRef, type ContractSessionRef } from './session-contract.js';

/** A worker may only attach this process. This carries no input authority. */
export interface ExecutionCapacityObservationIntent {
  identity: RuntimeIdentity;
  target: PersistentBackendTarget;
  observationInputs?: readonly CapacityObservationInput[];
  observationTranscript?: ClaudeCapacityObservation['proof'];
}
export interface ExecutionCapacityObservationReceipt extends ExecutionCapacityObservationIntent {
  recovery: ExecutionCapacityRecoveryReceipt;
  bootId: string;
  originalRuntime: RuntimeRef;
  executions: ExecutionRef[];
  sessionIdentity: string;
  nativeObservation?: ClaudeCapacityObservation;
  aliases?: ExecutionObservationAlias[];
  /** Frozen unknown attempts: observation only, no runtime/admission upgrade. */
  unboundExecutions?: ExecutionContract[];
  /** Unknown attempts already bound by an earlier observer, now backed by a
   * unique whole native input. This authorizes observation, never submission. */
  provenAttemptedExecutions?: ExecutionContract[];
}
export interface ObservationProcessProbe {
  start(pid: number): string | undefined;
  exists(pid: number): boolean;
}
const processProbe: ObservationProcessProbe = { start: readProcessStartIdentity, exists: pidNotProvablyGone };

function openExecution(execution: { terminal?: unknown; phase: string }): boolean {
  return !execution.terminal && !['succeeded', 'failed', 'cancelled'].includes(execution.phase);
}
function provenTerminal(execution: ExecutionContract): boolean {
  return !!execution.terminal && execution.phase === execution.terminal.status
    && !!execution.terminal.evidence && execution.terminal.evidence !== 'observer_loss';
}
function submitted(record: ExecutionCapacityRecord): boolean {
  return record.subject?.kind !== 'v3_attempt' && !!record.token && record.spawnAttempted === true
    && record.phase === 'reconciliation_required' && record.reason === 'submission_outcome_unknown'
    && record.pending.length === 0 && record.inFlight.length > 0
    && record.inFlight.every(input => ['submitted', 'attempted'].includes(input.state) && input.generation === record.workerGeneration);
}
function unboundObservationCandidate(execution: ExecutionContract, record: ExecutionCapacityRecord): boolean {
  const request = record.inFlight.find(input => turnKey(input) === turnKey(execution.ref));
  return request?.state === 'attempted' && execution.phase === 'queued' && execution.revision === 0
    && !execution.runtime && !execution.terminal && !execution.output && !execution.cancelRequested
    && execution.deliveries.length === 0;
}
function provenAttemptedObservationCandidate(execution: ExecutionContract, record: ExecutionCapacityRecord,
  observation: ClaudeCapacityObservation | undefined): boolean {
  const request = record.inFlight.find(input => turnKey(input) === turnKey(execution.ref));
  return request?.state === 'attempted' && !!execution.runtime
    && ['submitting', 'accepted', 'reconciling'].includes(execution.phase)
    && !execution.terminal && !execution.output && !execution.cancelRequested && execution.deliveries.length === 0
    && observation?.inputs.some(input => turnKey(input) === turnKey(execution.ref) && !!input.nativeUserProof) === true;
}
function liveIdentity(identity: RuntimeIdentity | undefined, probe: ObservationProcessProbe): boolean {
  if (!identity || identity.backend !== 'tmux' || identity.proof !== 'process_start' || !identity.nativeSessionId) return false;
  const match = /^(\d+):(.+)$/.exec(identity.physicalId);
  return !!match && Number(match[1]) > 1 && probe.start(Number(match[1])) === match[2];
}
function eligibleRow(row: Session | undefined, botId: string): row is Session {
  return !!row && row.status === 'active' && row.larkAppId === botId && row.backendType === 'tmux'
    && row.cliId === 'claude-code' && row.persistentBackendTarget?.backendType === 'tmux'
    && !row.adoptedFrom && !row.queued && !row.queuedActivationPending && !row.queuedActivationInput && !row.bytecloudBrokerStrict;
}
function turnKey(turn: { turnId: string; dispatchAttempt?: number }): string {
  return JSON.stringify([turn.turnId, turn.dispatchAttempt ?? null]);
}
function legacyAliasInputEvidence(row: Session, record: ExecutionCapacityRecord, input: CapacityObservationInput): boolean {
  const retry = row.ordinaryTurnRecovery?.retryInputs?.[input.turnId];
  const delivered = row.dispatchInputReceipts?.[input.turnId];
  return !!retry && observationInputDigest(retry.cliInput) === observationInputDigest(input.content)
    && !!delivered && delivered.dispatchAttempt === input.dispatchAttempt
    && delivered.workerGeneration <= (record.workerGeneration ?? 0) && delivered.workerGeneration >= 1
    && Number.isFinite(Date.parse(delivered.committedAt)) && !!input.nativeUserProof
    && Date.parse(delivered.committedAt) <= input.nativeUserProof.timestampMs;
}
function observationSessionIdentity(row: Session): string {
  const { larkAppId, sessionId, cliId, cliSessionId, cliConfigDir, cliInstanceBinding, workingDir,
    ownerOpenId, assistantOwnerOpenId, backendType, persistentBackendTarget, adoptedFrom, sandbox, sandboxScratch } = row;
  // Existing restore freezes a legacy absent/false sandbox as 'off'. These
  // spellings have identical process policy and do not change observer identity.
  const sandboxMode = sandbox === true || sandbox === 'oncall' ? 'oncall' : sandbox === 'scratch' ? 'scratch' : 'off';
  return JSON.stringify({ larkAppId, sessionId, cliId, cliSessionId, cliConfigDir, cliInstanceBinding, workingDir,
    ownerOpenId, assistantOwnerOpenId, backendType, persistentBackendTarget, adoptedFrom, sandbox: sandboxMode, sandboxScratch });
}

/** A daemon can die before its worker exit callbacks record observer loss.
 * Reconcile that missing lifecycle event, never the native execution's outcome.
 * The ordinary read-only observation proof below still gates every reattach. */
export function reconcileExecutionCapacityObserverWorkerLoss(input: {
  botId: string; sessionId: string; bootId: string;
  controller: { ref: ContractSessionRef; store: SessionContractStore; workerLost(worker: WorkerRef): void; refresh(): void };
  probe?: ObservationProcessProbe;
}): boolean {
  const { botId, sessionId, bootId, controller } = input;
  if (controller.ref.appId !== botId || controller.ref.sessionId !== sessionId) return false;
  const contracts = controller.store;
  const probe = input.probe ?? processProbe;
  const unprovenSuccessor = new Error('unproven observer successor');
  try { return contracts.atomic(() => {
    const row = getOwnedSession(sessionId) && getSessionFresh(sessionId);
    const record = readExecutionCapacityState(botId)?.records[sessionId];
    const state = contracts.read(controller.ref);
    const runtime = contracts.runtime(controller.ref);
    const interruptedAttach = !!row?.pid && !!row.pidProcStart && !!record?.workerGeneration
      && row.workerGeneration === state?.worker?.generation && row.workerGeneration! > record.workerGeneration;
    if (!eligibleRow(row, botId) || !record || !submitted(record)
      || record.bootId !== bootId || record.recoveryFence?.bootId !== bootId
      || !state || state.lifecycle !== 'active' || state.activeOperationId
      || !state.worker || (!interruptedAttach && (state.worker.generation !== record.workerGeneration
        || (row.workerGeneration !== undefined && row.workerGeneration !== record.workerGeneration)))
      || !runtime || !sameRuntime(state.activeRuntime, runtime.ref)
      || !sameWorker(runtime.worker, state.worker) || !['starting', 'ready'].includes(runtime.phase)
      || runtime.identity?.nativeSessionId !== row.cliSessionId || !liveIdentity(runtime.identity, probe)
      || !record.workerPid || !record.workerProcStart) return false;
    const workerAbsent = (currentRow: Session, currentRecord: ExecutionCapacityRecord): boolean => !!currentRecord.workerPid
      && probe.start(currentRecord.workerPid) === undefined && !probe.exists(currentRecord.workerPid)
      && (!currentRow.pid || (probe.start(currentRow.pid) === undefined && !probe.exists(currentRow.pid)));
    if (!workerAbsent(row, record)) return false;
    const receipt = executionCapacityRecoveryReceipt(record, row);
    const sessionIdentity = observationSessionIdentity(row);
    controller.workerLost(state.worker);
    // The contract transaction rolls back if a concurrent capacity owner or
    // process observation changed while recording the missing exit event.
    const currentRow = getOwnedSession(sessionId) && getSessionFresh(sessionId);
    const currentRecord = readExecutionCapacityState(botId)?.records[sessionId];
    const currentState = contracts.read(controller.ref);
    const currentRuntime = contracts.runtime(controller.ref);
    if (!eligibleRow(currentRow, botId) || !currentRecord || observationSessionIdentity(currentRow) !== sessionIdentity
      || !recoveryReceiptMatches(currentRecord, receipt, currentRow)
      || !sameWorker(currentState?.worker, state.worker) || currentState?.lifecycle !== 'active' || currentState.activeOperationId
      || !sameRuntime(currentState.activeRuntime, runtime.ref)
      || !sameRuntime(currentRuntime?.ref, runtime.ref) || currentRuntime?.phase !== 'unresolved'
      || !sameWorker(currentRuntime.worker, state.worker)
      || !reusableRuntimeIdentity(currentRuntime.identity, runtime.identity)
      || !workerAbsent(currentRow, currentRecord) || !liveIdentity(currentRuntime.identity, probe)) {
      throw new Error('execution capacity observer loss proof changed');
    }
    // A newer contract worker may be an observer that died between binding
    // the original attempts and committing the capacity CAS. Roll back its
    // loss unless the exact binding history and transferred attempts agree.
    if (interruptedAttach) {
      const receipt = prepareExecutionCapacityObservation({ botId, sessionId, bootId, contracts, probe });
      if (!receipt || !record.inFlight.some(request => {
        const execution = contracts.executions(controller.ref).find(item => turnKey(item.ref) === turnKey(request));
        return sameRuntime(execution?.runtime, runtime.ref);
      })) throw unprovenSuccessor;
    }
    return true;
  }); } catch (error) {
    if (error === unprovenSuccessor) return false;
    throw error;
  } finally {
    // workerLost refreshes the in-memory projection before its outer
    // transaction commits; restore that projection after a proof rollback too.
    controller.refresh();
  }
}

/** No writes, no synthetic request, and no dependence on the Session's newer
 * worker generation: a previous observer may have died before capacity CAS. */
export function prepareExecutionCapacityObservation(input: {
  botId: string; sessionId: string; bootId: string; contracts: SessionContractStore;
  probe?: ObservationProcessProbe;
}): ExecutionCapacityObservationReceipt | undefined {
  const { botId, sessionId, bootId, contracts } = input;
  const row = getOwnedSession(sessionId) && getSessionFresh(sessionId);
  const record = readExecutionCapacityState(botId)?.records[sessionId];
  const ref = { appId: botId, sessionId };
  const state = contracts.read(ref);
  if (!eligibleRow(row, botId) || !record || !submitted(record)
    || record.recoveryFence?.bootId !== bootId || record.bootId !== bootId
    || !state || state.lifecycle !== 'active' || state.activeOperationId) return;
  const probe = input.probe ?? processProbe;
  // Neither a surviving old worker nor a half-started successor can be replaced.
  if (!record.workerPid || !record.workerProcStart || probe.exists(record.workerPid)
    || (row.pid && probe.exists(row.pid))) return;
  const keys = new Set(record.inFlight.map(turnKey));
  const allExecutions = contracts.executions(ref);
  const executions = allExecutions.filter(execution => keys.has(turnKey(execution.ref)));
  const nativeObservation = row.cliConfigDir && row.workingDir ? readClaudeCapacityObservation(row, record) : undefined;
  const unbound = executions.filter(execution => unboundObservationCandidate(execution, record));
  const bound = executions.filter(execution => !unbound.includes(execution));
  const provenAttempted = bound.filter(execution => provenAttemptedObservationCandidate(execution, record, nativeObservation));
  // Unknown writes cannot establish a process owner. At least one existing
  // submitted execution must anchor the exact surviving native runtime.
  if (keys.size !== record.inFlight.length || executions.length !== keys.size
    || !bound.some(execution => record.inFlight.find(request => turnKey(request) === turnKey(execution.ref))?.state === 'submitted')
    || bound.some(execution => (record.inFlight.find(request => turnKey(request) === turnKey(execution.ref))?.state !== 'submitted'
        && !provenAttempted.includes(execution))
      || !execution.runtime || (!openExecution(execution) && !provenTerminal(execution)))) return;
  if (record.workerGeneration === undefined) return;
  const originals = [...new Map(contracts.runtimeBindingHistory(ref, record.workerGeneration)
    .filter(runtime => liveIdentity(runtime.identity, probe) && runtime.identity!.nativeSessionId === row.cliSessionId
      && bound.every(execution => sameRuntime(execution.runtime, runtime.ref)
        || contracts.executionReattachedFrom(ref, execution.ref, runtime.ref, execution.runtime!)))
    .map(runtime => [JSON.stringify(runtime.ref), runtime])).values()];
  const original = originals[0];
  if (!original?.identity || originals.length !== 1) return;
  // An interrupted observer's transferred attempts must still describe the
  // same physical process, and its runtime must be unresolved before retry.
  if (bound.some(execution => {
    const runtime = contracts.runtime(ref, execution.runtime!.runtimeId);
    return !runtime || runtime.phase !== 'unresolved' || !reusableRuntimeIdentity(runtime.identity, original.identity);
  })) return;
  const extras = allExecutions.filter(execution => openExecution(execution) && !keys.has(turnKey(execution.ref)));
  if ((row.cliConfigDir && row.workingDir || extras.length) && !nativeObservation) return;
  const aliases: ExecutionObservationAlias[] = [];
  const archived = contracts.executionObservationAliases(ref)
    .filter(value => keys.has(turnKey(value.canonical)));
  for (const alias of [...extras, ...archived.map(value => value.alias)]) {
    const native = nativeObservation?.inputs.filter(value => value.nativeUserProof
      && alias.ref.turnId === `local-${value.nativeUserProof.uuid}`);
    if (native?.length !== 1) return;
    const matched = native[0]!;
    const canonical = executions.find(value => turnKey(value.ref) === turnKey(matched));
    if (!canonical || alias.phase !== 'queued' || alias.revision !== 0 || alias.runtime || alias.terminal || alias.output
      || alias.deliveries.length || alias.cancelRequested || alias.ref.dispatchAttempt !== canonical.ref.dispatchAttempt) return;
    const previous = archived.find(value => value.alias.ref.executionId === alias.ref.executionId);
    if (!previous) {
      // The daemon-frozen full prompt and its committed input receipt anchor
      // this legacy local observation to one original ordinary submission.
      if (!legacyAliasInputEvidence(row, record, matched)) return;
    }
    const proof: ExecutionObservationAlias = { alias, canonical: canonical.ref, runtime: original.ref,
      identity: original.identity, nativeUser: matched.nativeUserProof!, inputDigest: observationInputDigest(matched.content),
      transcriptPath: nativeObservation!.proof.path, transcriptFileIdentity: nativeObservation!.proof.fileIdentity };
    if (previous && JSON.stringify(previous) !== JSON.stringify(proof)) return;
    if (aliases.some(value => sameExecution(value.canonical, proof.canonical)
      || value.nativeUser.uuid === proof.nativeUser.uuid)) return;
    aliases.push(proof);
  }
  return structuredClone({ recovery: executionCapacityRecoveryReceipt(record, row), bootId,
    identity: original.identity, target: row.persistentBackendTarget!, originalRuntime: original.ref,
    executions: executions.map(execution => execution.ref), sessionIdentity: observationSessionIdentity(row),
    ...(nativeObservation ? { nativeObservation, observationInputs: nativeObservation.inputs,
      observationTranscript: nativeObservation.proof } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(unbound.length ? { unboundExecutions: unbound } : {}),
    ...(provenAttempted.length ? { provenAttemptedExecutions: provenAttempted } : {}) });
}

/** Repeat at spawn and delayed init delivery. Contract binding is permitted to
 * advance in between; the old execution receipt remains untouched until CAS. */
export function assertExecutionCapacityObservation(input: {
  botId: string; sessionId: string; receipt: ExecutionCapacityObservationReceipt;
  contracts: SessionContractStore; probe?: ObservationProcessProbe;
}): void {
  const { botId, sessionId, receipt, contracts } = input;
  const row = getOwnedSession(sessionId) && getSessionFresh(sessionId);
  const record = readExecutionCapacityState(botId)?.records[sessionId];
  const state = contracts.read({ appId: botId, sessionId });
  if (!eligibleRow(row, botId) || !record || !submitted(record)) throw new Error('execution capacity observation no longer eligible');
  if (observationSessionIdentity(row) !== receipt.sessionIdentity) {
    const before = JSON.parse(receipt.sessionIdentity); const after = JSON.parse(observationSessionIdentity(row));
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
    throw new Error(`execution capacity observation session identity changed: ${changed.join(',')}`);
  }
  if (!recoveryReceiptMatches(record, receipt.recovery, row) || record.recoveryFence?.bootId !== receipt.bootId) {
    throw new Error('execution capacity observation receipt changed');
  }
  if (!state || state.lifecycle !== 'active' || state.activeOperationId) throw new Error('execution capacity observation lifecycle changed');
  if (!liveIdentity(receipt.identity, input.probe ?? processProbe)) throw new Error('execution capacity observation original process changed');
  if (receipt.nativeObservation && !claudeCapacityObservationMatches(receipt.nativeObservation, row, record)) {
    throw new Error('execution capacity observation native proof changed');
  }
  const ref = { appId: botId, sessionId };
  for (const frozen of receipt.unboundExecutions ?? []) {
    const current = contracts.execution(ref, frozen.ref.executionId);
    if (!current || !unboundObservationCandidate(current, record)
      || JSON.stringify(current) !== JSON.stringify(frozen)) {
      throw new Error('execution capacity observation unknown attempt changed');
    }
  }
  for (const frozen of receipt.provenAttemptedExecutions ?? []) {
    const current = contracts.execution(ref, frozen.ref.executionId);
    if (!current || !provenAttemptedObservationCandidate(current, record, receipt.nativeObservation)
      || JSON.stringify(current) !== JSON.stringify(frozen)) {
      throw new Error('execution capacity observation proven attempt changed');
    }
  }
  const archived = contracts.executionObservationAliases(ref);
  for (const alias of receipt.aliases ?? []) {
    const previous = archived.find(value => value.alias.ref.executionId === alias.alias.ref.executionId);
    if (previous ? JSON.stringify(previous) !== JSON.stringify(alias)
      : JSON.stringify(contracts.execution(ref, alias.alias.ref.executionId)) !== JSON.stringify(alias.alias)) {
      throw new Error('execution capacity observation alias changed');
    }
    const source = receipt.nativeObservation?.inputs.find(value => turnKey(value) === turnKey(alias.canonical));
    if (!previous && (!source || !legacyAliasInputEvidence(row, record, source))) {
      throw new Error('execution capacity observation alias input changed');
    }
  }
  if (contracts.executions(ref).some(execution => openExecution(execution)
    && !receipt.executions.some(expected => sameExecution(expected, execution.ref))
    && !(receipt.aliases ?? []).some(alias => sameExecution(alias.alias.ref, execution.ref)))) {
    throw new Error('execution capacity observation extra execution');
  }
}

/** The only mutation before spawn is identity convergence. A failed later
 * worker start leaves this audited association reusable, never a false final. */
export function commitExecutionCapacityObservationAliases(input: Parameters<typeof assertExecutionCapacityObservation>[0]): void {
  if (!input.receipt.aliases?.length) return;
  input.contracts.atomic(() => {
    assertExecutionCapacityObservation(input);
    for (const alias of input.receipt.aliases!) input.contracts.convergeExecutionObservationAlias(
      { appId: input.botId, sessionId: input.sessionId }, alias);
  });
}

/** The existing contract has already proved and recorded execution reattachment.
 * The capacity write transfers observation only; it never dispatches an input. */
export function confirmExecutionCapacityObservation(input: {
  botId: string; sessionId: string; receipt: ExecutionCapacityObservationReceipt;
  contracts: SessionContractStore; runtime: RuntimeRef; worker: WorkerRef;
  pid: number; procStart: string;
}): boolean {
  const { botId, sessionId, receipt, contracts, runtime, worker, pid, procStart } = input;
  const ref = { appId: botId, sessionId };
  return mutateExecutionCapacity(botId, (state, rows) => {
    const row = rows.get(sessionId); const record = state.records[sessionId];
    const contract = contracts.read(ref); const current = contracts.runtime(ref, runtime.runtimeId);
    if (!eligibleRow(row, botId) || !record?.token || record.token !== receipt.recovery.token
      || observationSessionIdentity(row) !== receipt.sessionIdentity
      || record.ownerEpoch !== receipt.recovery.ownerEpoch || record.recoveryFence?.bootId !== receipt.bootId
      || !contract || contract.lifecycle !== 'active' || contract.activeOperationId
      || !sameWorker(contract.worker, worker) || !sameRuntime(contract.activeRuntime, runtime)
      || !current || !sameWorker(current.worker, worker) || !sameRuntime(current.ref, runtime)
      || !['starting', 'ready'].includes(current.phase) || !reusableRuntimeIdentity(current.identity, receipt.identity)) return false;
    // A repeated binding after a committed CAS is idempotent, including after
    // terminal settlement. The worker never borrows a successor owner epoch.
    if (record.phase === 'executing' && record.workerGeneration === worker.generation
      && record.workerPid === pid && record.workerProcStart === procStart) return true;
    if (!submitted(record) || !recoveryReceiptMatches(record, receipt.recovery, row)
      || worker.generation <= (record.workerGeneration ?? 0)) return false;
    if (receipt.nativeObservation && !claudeCapacityObservationMatches(receipt.nativeObservation, row, record)) return false;
    const allExecutions = contracts.executions(ref);
    const executions = allExecutions.filter(execution => receipt.executions.some(expected => sameExecution(expected, execution.ref)));
    if (executions.length !== receipt.executions.length
      || (receipt.aliases ?? []).some(alias => !contracts.executionObservationAliases(ref)
        .some(value => JSON.stringify(value) === JSON.stringify(alias)))
      || allExecutions.some(execution => openExecution(execution) && !executions.includes(execution))
      || executions.some(execution => {
        const frozenUnbound = receipt.unboundExecutions?.find(frozen => sameExecution(frozen.ref, execution.ref));
        if (frozenUnbound) {
          // No synthetic submission: a queued attempt remains byte-for-byte
          // unbound. A racing real native acceptance may bind it to THIS live
          // observer, never a foreign process or a submitting-only guess.
          if (unboundObservationCandidate(execution, record)
            && JSON.stringify(execution) === JSON.stringify(frozenUnbound)) return false;
          return !sameRuntime(execution.runtime, runtime)
            || !(execution.phase === 'accepted' || provenTerminal(execution));
        }
        const source = execution.runtime && contracts.runtime(ref, execution.runtime.runtimeId);
        if (!source || !reusableRuntimeIdentity(source.identity, receipt.identity)
          || (!sameRuntime(receipt.originalRuntime, source.ref)
            && !contracts.executionReattachedFrom(ref, execution.ref, receipt.originalRuntime, source.ref))) return true;
        // A native terminal can commit while the capacity CAS waits, including
        // before another daemon restart. It remains authoritative on the exact
        // original runtime; only unfinished work needs transfer to the live one.
        return provenTerminal(execution) ? false : !openExecution(execution) || !sameRuntime(execution.runtime, runtime);
      })) return false;
    record.workerGeneration = worker.generation;
    record.workerPid = pid; record.workerProcStart = procStart;
    for (const request of record.inFlight) request.generation = worker.generation;
    const terminalKeys = new Set(executions.filter(provenTerminal).map(execution => turnKey(execution.ref)));
    if (terminalKeys.size) {
      for (const request of record.inFlight) if (terminalKeys.has(turnKey(request))) archiveExecutionCapacityTerminal(record, request);
      record.inFlight = record.inFlight.filter(request => !terminalKeys.has(turnKey(request)));
      // Completion is not evidence that background work is gone. Require the
      // new observer's subsequent background frame before any slot releases.
      record.backgroundTasks = undefined;
    }
    record.phase = 'executing'; record.reason = undefined;
    row.executionCapacity = { ...row.executionCapacity!, phase: record.phase, reason: undefined };
    return true;
  });
}
