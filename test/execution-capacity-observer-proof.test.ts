import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
import * as capacity from '../src/services/execution-capacity.js';
import * as sessions from '../src/services/session-store.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { reconcileExecutionCapacityObserverWorkerLoss, prepareExecutionCapacityObservation, assertExecutionCapacityObservation, confirmExecutionCapacityObservation, commitExecutionCapacityObservationAliases } from '../src/services/execution-capacity-observer.js';
import { claudeJsonlPathForSession } from '../src/adapters/cli/claude-code.js';
import { readClaudeCapacityObservation } from '../src/services/claude-capacity-observation.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import type { RuntimeIdentity, WorkerRef } from '../src/services/session-contract.js';

const APP = 'observer-proof';
const bootId = 'new-daemon';
const identity: RuntimeIdentity = { backend: 'tmux', proof: 'process_start', physicalId: '42:birth', nativeSessionId: 'native-existing' };
const probe = { start: (pid: number) => pid === 42 ? 'birth' : undefined, exists: (pid: number) => pid === 42 };
const stores: SessionContractStore[] = [];
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'capacity-observer-proof-'));
  sessions.init(APP);
});
afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.close();
  rmSync(dataDir, { recursive: true, force: true });
});
function fixture(options: { nativeLocal?: string; ordinary?: boolean } = {}) {
  const row = sessions.createSession('oc_fixture', 'om_fixture', 'fixture', 'group', 'thread');
  Object.assign(row, { larkAppId: APP, creatorOpenId: 'ou_creator', cliId: 'claude-code', cliSessionId: identity.nativeSessionId,
    backendType: 'tmux', workerGeneration: 1, pid: 1001, pidProcStart: 'old-worker',
    persistentBackendTarget: { backendType: 'tmux', socketName: 'private-fixture', sessionName: `bmx-${row.sessionId.slice(0, 8)}` } });
  sessions.updateSession(row);
  const ds = { session: row, larkAppId: APP, chatId: row.chatId } as DaemonSession;
  const contracts = new SessionContractStore(dataDir, APP); stores.push(contracts);
  const controller = new SessionController(ds, contracts);
  const ref = controller.ref; const oldWorker = controller.bindWorker(1).worker;
  controller.reserveBinding('old-binding', oldWorker);
  const originalRuntime = controller.bindRuntime('old-binding', oldWorker, identity).ref;
  const request = { id: 'original-input', turnId: 'turn-original', dispatchAttempt: options.ordinary ? undefined : 7,
    payload: { content: 'the original input must never be replayed' }, kind: 'fork' as const,
    state: 'prepared' as const, admittedAt: 1000 };
  const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, request,
    policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1 }), bootId: 'old-daemon' });
  if (grant.kind !== 'dispatch') throw new Error('fixture capacity admission failed');
  const oldProcess = { pid: 1001, procStart: 'old-worker', ownerEpoch: grant.ownerEpoch };
  capacity.markExecutionCapacitySpawn(APP, row.sessionId, grant.token, 1, grant.ownerEpoch);
  capacity.bindExecutionCapacityWorker(APP, row.sessionId, grant.token, 1, oldProcess, grant.ownerEpoch);
  capacity.markExecutionCapacityDispatch(APP, row.sessionId, grant.token, request.id, 1, oldProcess);
  capacity.observeExecutionCapacityInput(APP, row.sessionId, request.turnId, 1, request.dispatchAttempt, grant.ownerEpoch);
  const execution = controller.admitInput(request.turnId, request.dispatchAttempt);
  contracts.bindQueuedExecution(ref, execution, originalRuntime);
  contracts.apply(ref, { type: 'execution_phase', execution, runtime: originalRuntime, phase: 'accepted' });
  if (options.nativeLocal) {
    expect(controller.ingest({ type: 'terminal_turn_started', turnId: `local-${options.nativeLocal}`, startedAtMs: 2000,
      sessionContract: { version: 2, session: ref, producer: oldWorker, eventId: `${oldWorker.workerId}:10`, sequence: 10,
        scope: { runtime: originalRuntime } } }, oldWorker)).toMatchObject({ kind: 'current' });
  }
  controller.workerLost(oldWorker);
  const record = () => sessions.readExecutionCapacityState(APP)!.records[row.sessionId];
  const reconcile = () => {
    const initial = capacity.executionCapacityRecoveryReceipt(record(), sessions.getOwnedSession(row.sessionId), JSON.stringify(row.persistentBackendTarget));
    const fence = capacity.beginExecutionCapacityRecovery(APP, row.sessionId, initial, bootId)!;
    capacity.reconcileExecutionCapacity(APP, row.sessionId, 'live', bootId, fence.token, { receipt: fence, kind: 'unknown' });
  };
  reconcile();
  const prepare = () => prepareExecutionCapacityObservation({ botId: APP, sessionId: row.sessionId, bootId, contracts, probe });
  const attach = (generation: number, actual = identity) => {
    const worker = controller.bindWorker(generation).worker;
    const bindingId = `observer-${generation}`;
    controller.reserveBinding(bindingId, worker);
    const runtime = controller.bindRuntime(bindingId, worker, actual).ref;
    return { worker, runtime, pid: 1000 + generation, procStart: `worker-${generation}` };
  };
  const confirm = (receipt: NonNullable<ReturnType<typeof prepare>>, attached: ReturnType<typeof attach>) =>
    confirmExecutionCapacityObservation({ botId: APP, sessionId: row.sessionId, contracts, receipt, ...attached });
  return { row, contracts, controller, ref, record, prepare, attach, confirm, reconcile, execution, originalRuntime, oldWorker };
}

function nativeFixture() {
  vi.useFakeTimers(); vi.setSystemTime(10_000);
  const uuid = '00000000-0000-4000-8000-000000000001';
  const s = fixture({ nativeLocal: uuid, ordinary: true });
  s.row.workingDir = join(dataDir, 'workspace'); mkdirSync(s.row.workingDir);
  s.row.cliConfigDir = join(dataDir, 'claude');
  const content = s.record().inFlight[0]!.payload.content;
  s.row.ordinaryTurnRecovery = { logicalTurnId: s.execution.turnId, currentTurnId: s.execution.turnId,
    continuationsStarted: 0, status: 'running', retryInputs: { [s.execution.turnId]: { cliInput: content } } };
  s.row.dispatchInputReceipts = { [s.execution.turnId]: { rootMessageId: 'om_fixture', committedAt: new Date(1500).toISOString(), workerGeneration: 1 } };
  sessions.updateSession(s.row);
  const path = claudeJsonlPathForSession(identity.nativeSessionId!, s.row.workingDir, s.row.cliConfigDir);
  mkdirSync(dirname(path), { recursive: true });
  const user = { type: 'user', uuid, timestamp: new Date(2000).toISOString(), sessionId: identity.nativeSessionId,
    message: { role: 'user', content: `<pasted_content id="one">\n${content}\n</pasted_content id="one">` } };
  writeFileSync(path, `${JSON.stringify(user)}\n`);
  const commit = (receipt: NonNullable<ReturnType<typeof s.prepare>>) => commitExecutionCapacityObservationAliases({
    botId: APP, sessionId: s.row.sessionId, receipt, contracts: s.contracts, probe });
  const assert = (receipt: NonNullable<ReturnType<typeof s.prepare>>) => assertExecutionCapacityObservation({
    botId: APP, sessionId: s.row.sessionId, receipt, contracts: s.contracts, probe });
  return { ...s, uuid, user, path, commit, assert };
}

describe('native observation aliases', () => {
  it('converges a real legacy local-start admission without completing its canonical task, and survives restart', () => {
    const s = nativeFixture(); const before = s.record();
    const local = s.contracts.executions(s.ref, `local-${s.uuid}`)[0]!;
    expect(local).toMatchObject({ phase: 'queued', revision: 0 }); expect(local.runtime).toBeUndefined();
    const receipt = s.prepare()!; expect(receipt.aliases).toHaveLength(1);
    expect(receipt.observationInputs?.[0]?.nativeUserProof?.uuid).toBe(s.uuid);
    s.commit(receipt); s.commit(receipt);
    expect(s.contracts.execution(s.ref, local.ref.executionId)).toBeUndefined();
    expect(s.contracts.executionObservationAliases(s.ref)[0]).toMatchObject({ alias: local, canonical: s.execution, nativeUser: { uuid: s.uuid } });
    expect(s.contracts.execution(s.ref, s.execution.executionId)).toMatchObject({ phase: 'reconciling' });
    expect(s.contracts.execution(s.ref, s.execution.executionId)?.terminal).toBeUndefined();
    expect(s.record()).toEqual(before);
    const reopened = new SessionContractStore(dataDir, APP); stores.push(reopened);
    const next = prepareExecutionCapacityObservation({ botId: APP, sessionId: s.row.sessionId, bootId, contracts: reopened, probe })!;
    expect(next.aliases).toEqual(receipt.aliases);
    const attached = s.attach(2); expect(s.confirm(next, attached)).toBe(true);
    expect(s.record().inFlight).toHaveLength(1); expect(s.record().history).toHaveLength(0);
    expect(() => s.controller.admitInput(`local-${s.uuid}`)).toThrow('execution_is_observation_alias');
  });

  it('recovers a lost observer after runtime binding but before the capacity CAS', () => {
    const s = nativeFixture();
    s.commit(s.prepare()!);
    const attached = s.attach(2);
    Object.assign(s.row, { workerGeneration: 2, pid: attached.pid, pidProcStart: attached.procStart });
    sessions.updateSession(s.row);
    expect(s.contracts.execution(s.ref, s.execution.executionId)?.runtime).toEqual(attached.runtime);
    const reopened = new SessionContractStore(dataDir, APP);
    stores.push(reopened);
    const controller = new SessionController({ session: sessions.getSessionFresh(s.row.sessionId)!,
      larkAppId: APP, chatId: s.row.chatId } as DaemonSession, reopened);
    const sessionId = s.row.sessionId, bootId = 'restarted-daemon';
    const initial = capacity.executionCapacityRecoveryReceipt(s.record(), sessions.getOwnedSession(sessionId),
      JSON.stringify(s.row.persistentBackendTarget));
    const fence = capacity.beginExecutionCapacityRecovery(APP, sessionId, initial, bootId)!;
    capacity.reconcileExecutionCapacity(APP, sessionId, 'live', bootId, fence.token, { receipt: fence, kind: 'unknown' });
    expect(reconcileExecutionCapacityObserverWorkerLoss({ botId: APP, sessionId, bootId, controller, probe })).toBe(true);
    expect(prepareExecutionCapacityObservation({ botId: APP, sessionId, bootId, contracts: reopened, probe })).toBeDefined();
    expect(s.record().token).toBe(fence.token);
  });

  it('rejects a manual return to the queue during observer attach', () => {
    const s = nativeFixture(), receipt = s.prepare()!;
    s.commit(receipt);
    const attached = s.attach(2);
    const row = sessions.getOwnedSession(s.row.sessionId)!;
    row.queued = true;
    sessions.updateSession(row);
    expect(() => s.assert(receipt)).toThrow();
    expect(s.confirm(receipt, attached)).toBe(false);
  });

  it('requires a complete validated wrapper and one occurrence, never a substring or common fingerprint', () => {
    const s = nativeFixture();
    writeFileSync(s.path, `${JSON.stringify({ ...s.user, message: { role: 'user', content: `prefix ${s.record().inFlight[0]!.payload.content} suffix` } })}\n`);
    expect(s.prepare()).toBeUndefined();
    writeFileSync(s.path, `${JSON.stringify({ ...s.user, message: { role: 'user', content: s.user.message.content.replace('id="one">\n', 'id="different">\n') } })}\n`);
    expect(s.prepare()).toBeUndefined();
    writeFileSync(s.path, `${JSON.stringify(s.user)}\n${JSON.stringify({ ...s.user, uuid: 'second-native-user' })}\n`);
    expect(readClaudeCapacityObservation(s.row, s.record())).toBeUndefined();
    expect(s.prepare()).toBeUndefined();
    expect(s.contracts.executionObservationAliases(s.ref)).toHaveLength(0);
  });

  it('keeps unknown extra execution and independently bound local execution quarantined', () => {
    const s = nativeFixture();
    const extra = s.controller.admitInput('unknown-extra'); expect(s.prepare()).toBeUndefined();
    s.contracts.apply(s.ref, { type: 'execution_terminal', execution: extra, status: 'cancelled', evidence: 'worker_superseded' });
    const local = s.contracts.executions(s.ref, `local-${s.uuid}`)[0]!;
    s.contracts.bindQueuedExecution(s.ref, local.ref, s.originalRuntime);
    expect(s.prepare()).toBeUndefined();
  });

  it('rejects changed attempts and missing daemon-frozen delivery evidence', () => {
    const s = nativeFixture();
    s.row.dispatchInputReceipts![s.execution.turnId]!.dispatchAttempt = 99; sessions.updateSession(s.row);
    expect(s.prepare()).toBeUndefined();
    s.row.dispatchInputReceipts![s.execution.turnId]!.dispatchAttempt = undefined;
    s.row.ordinaryTurnRecovery!.retryInputs![s.execution.turnId]!.cliInput += ' different'; sessions.updateSession(s.row);
    expect(s.prepare()).toBeUndefined();
  });

  it('rechecks native proof and lifecycle at the alias commit and the capacity CAS', () => {
    const s = nativeFixture(); const receipt = s.prepare()!;
    s.controller.beginControl('suspend'); expect(() => s.commit(receipt)).toThrow();
    expect(s.contracts.executionObservationAliases(s.ref)).toHaveLength(0);
  });

  it('retains the held slot when the native file changes after alias convergence and runtime bind', () => {
    const s = nativeFixture(); const receipt = s.prepare()!; s.commit(receipt);
    const attached = s.attach(2); const before = s.record();
    appendFileSync(s.path, `${JSON.stringify({ ...s.user, uuid: 'duplicated-input-after-bind' })}\n`);
    expect(s.confirm(receipt, attached)).toBe(false); expect(s.record()).toEqual(before);
    expect(s.contracts.execution(s.ref, s.execution.executionId)?.terminal).toBeUndefined();
  });

  it('allows genuine native progress after the proof frontier without inventing a final', () => {
    const s = nativeFixture(); const receipt = s.prepare()!;
    appendFileSync(s.path, `${JSON.stringify({ type: 'system', subtype: 'turn_duration', uuid: 'end', parentUuid: s.uuid,
      sessionId: identity.nativeSessionId, timestamp: new Date(4000).toISOString(), durationMs: 2000 })}\n`);
    s.assert(receipt); s.commit(receipt);
    expect(s.contracts.execution(s.ref, s.execution.executionId)?.terminal).toBeUndefined();
  });

  it.each([false, true])('recognizes whole-input queued-command consumption (folded: %s)', folded => {
    const s = nativeFixture();
    writeFileSync(s.path, `${JSON.stringify({ type: 'attachment', uuid: s.uuid, timestamp: s.user.timestamp,
      sessionId: identity.nativeSessionId, ...(folded ? { renderedRole: 'system' } : {}),
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt: s.user.message.content } })}\n`);
    expect(readClaudeCapacityObservation(s.row, s.record())?.inputs[0]?.nativeUserProof?.uuid).toBe(s.uuid);
  });

  it('does not use a scheduled or peer notice as an input proof even when its text is identical', () => {
    const s = nativeFixture();
    writeFileSync(s.path, `${JSON.stringify({ ...s.user, isMeta: true, turnOrigin: 'scheduled', scheduledFireId: 'wake' })}\n`);
    expect(s.prepare()).toBeUndefined();
    writeFileSync(s.path, `${JSON.stringify({ type: 'attachment', uuid: s.uuid, timestamp: s.user.timestamp,
      sessionId: identity.nativeSessionId,
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt: s.user.message.content, origin: { kind: 'peer' } } })}\n`);
    expect(s.prepare()).toBeUndefined();
  });
});

describe('submitted execution observation proof', () => {
  it('transfers only observation generation, then original terminal and background settlement release one slot', () => {
    const s = fixture(); const before = s.record(); const receipt = s.prepare()!;
    expect(receipt).toBeDefined();
    const attached = s.attach(2);
    expect(s.record()).toEqual(before);
    expect(s.confirm(receipt, attached)).toBe(true);
    const after = s.record();
    expect(after.token).toBe(before.token); expect(after.ownerEpoch).toBe(before.ownerEpoch);
    expect(after.inFlight).toEqual(before.inFlight.map(input => ({ ...input, generation: 2 })));
    expect(after.pending).toEqual(before.pending); expect(after.history).toEqual(before.history);
    expect(s.confirm(receipt, attached)).toBe(true);
    expect(capacity.settleExecutionCapacityTurn(APP, s.row.sessionId, 'turn-original', 1, 7, before.ownerEpoch)).toBe(false);
    expect(capacity.settleExecutionCapacityTurn(APP, s.row.sessionId, 'turn-original', 2, 7, before.ownerEpoch)).toBe(true);
    expect(s.record().token).toBe(before.token);
    expect(capacity.observeExecutionCapacityScreen(APP, s.row.sessionId, 2, 'idle', 0, { ownerEpoch: before.ownerEpoch })).toBe(true);
    expect(s.record().token).toBeUndefined();
  });
  it('recovers after execution reattachment commits but capacity CAS never happens', () => {
    const s = fixture(); const receipt = s.prepare()!; const before = s.record();
    const first = s.attach(2);
    expect(s.contracts.execution(s.ref, s.execution.executionId)?.runtime).toEqual(first.runtime);
    s.controller.workerLost(first.worker);
    s.row.workerGeneration = 2; s.row.pid = 1002; s.row.pidProcStart = 'worker-2'; sessions.updateSession(s.row);
    s.reconcile();
    const retryReceipt = s.prepare()!;
    expect(retryReceipt.originalRuntime).toEqual(receipt.originalRuntime);
    const next = s.attach(3);
    expect(s.confirm(retryReceipt, next)).toBe(true);
    expect(s.record().inFlight).toEqual(before.inFlight.map(input => ({ ...input, generation: 3 })));
  });
  it('recovers an observer lost before runtime binding without changing the original generation proof', () => {
    const s = fixture(); const oldReceipt = s.prepare()!;
    const worker = s.controller.bindWorker(2).worker;
    s.controller.reserveBinding('unbound-observer', worker);
    s.controller.workerLost(worker);
    s.row.workerGeneration = 2; s.row.pid = 1002; s.row.pidProcStart = 'worker-2'; sessions.updateSession(s.row);
    const receipt = s.prepare()!;
    expect(receipt.originalRuntime).toEqual(oldReceipt.originalRuntime);
    expect(s.confirm(receipt, s.attach(3))).toBe(true);
  });
  it.each([false, true])('recovers a persisted native terminal after capacity CAS failure, including observer loss (%s)', restart => {
    const s = fixture(); const before = s.record(); let receipt = s.prepare()!; let attached = s.attach(2);
    s.contracts.apply(s.ref, { type: 'execution_terminal', execution: s.execution, runtime: attached.runtime,
      status: 'succeeded', evidence: 'native_terminal' });
    if (restart) {
      s.controller.workerLost(attached.worker);
      s.row.workerGeneration = 2; s.row.pid = 1002; s.row.pidProcStart = 'worker-2'; sessions.updateSession(s.row);
      s.reconcile(); receipt = s.prepare()!;
      expect(receipt).toBeDefined(); attached = s.attach(3);
    }
    expect(s.confirm(receipt, attached)).toBe(true);
    expect(s.record().inFlight).toEqual([]);
    expect(s.record().history).toEqual(before.inFlight.map(input => ({ ...input, generation: attached.worker.generation, state: 'terminal' })));
    expect(s.record().token).toBe(before.token);
    expect(s.record().backgroundTasks).toBeUndefined();
    expect(capacity.observeExecutionCapacityScreen(APP, s.row.sessionId, attached.worker.generation, 'idle', 0,
      { ownerEpoch: receipt.recovery.ownerEpoch })).toBe(true);
  });
  it.each(['process', 'conversation'] as const)('refuses a replacement %s behind the same tmux name', kind => {
    const s = fixture(); const receipt = s.prepare()!; const before = s.record();
    const different = kind === 'process' ? { ...identity, physicalId: '43:another-birth' } : { ...identity, nativeSessionId: 'different-native' };
    expect(s.confirm(receipt, s.attach(2, different))).toBe(false);
    expect(s.record()).toEqual(before);
  });
  it('refuses a same PID whose birth changed before the delayed init boundary', () => {
    const s = fixture(); const receipt = s.prepare()!;
    expect(() => assertExecutionCapacityObservation({ botId: APP, sessionId: s.row.sessionId, contracts: s.contracts, receipt,
      probe: { ...probe, start: () => 'replacement-birth' } })).toThrow();
  });
  it.each(['cliSessionId', 'workingDir', 'ownerOpenId', 'cliConfigDir'] as const)('refuses a changed session %s at init and confirmation', field => {
    const s = fixture(); const receipt = s.prepare()!; const attached = s.attach(2);
    s.row[field] = 'replacement'; sessions.updateSession(s.row);
    const before = s.record();
    expect(() => assertExecutionCapacityObservation({ botId: APP, sessionId: s.row.sessionId, contracts: s.contracts, receipt, probe })).toThrow();
    expect(s.confirm(receipt, attached)).toBe(false);
    expect(s.record()).toEqual(before);
  });
  it('refuses a successor capacity epoch and manual close during attach', () => {
    const s = fixture(); const receipt = s.prepare()!; const attached = s.attach(2);
    capacity.beginExecutionCapacityRecovery(APP, s.row.sessionId, capacity.executionCapacityRecoveryReceipt(s.record(), s.row), 'successor-daemon');
    const before = s.record(); expect(s.confirm(receipt, attached)).toBe(false); expect(s.record()).toEqual(before);
    s.controller.beginControl('close');
    expect(s.confirm(receipt, attached)).toBe(false);
  });
  it.each(['attempted', 'prepared'] as const)('never treats %s input as observation-only recovery', state => {
    const s = fixture(); sessions.mutateExecutionCapacity(APP, capacity => { capacity.records[s.row.sessionId].inFlight[0].state = state; });
    expect(s.prepare()).toBeUndefined();
  });
  it('rejects incomplete execution sets', () => {
    const s = fixture(); s.controller.admitInput('another-turn'); expect(s.prepare()).toBeUndefined();
  });
  it('rejects a live half-started observer', () => {
    const s = fixture(); s.row.pid = 42; sessions.updateSession(s.row); expect(s.prepare()).toBeUndefined();
  });
});
