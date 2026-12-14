import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync, renameSync, readFileSync } from 'node:fs';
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
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import { prepareExecutionCapacityObservation, assertExecutionCapacityObservation, confirmExecutionCapacityObservation, commitExecutionCapacityObservationAliases } from '../src/services/execution-capacity-observer.js';
import { claudeJsonlPathForSession } from '../src/adapters/cli/claude-code.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import type { RuntimeIdentity } from '../src/services/session-contract.js';

const APP = 'native-alias-independent';
const identity: RuntimeIdentity = { backend: 'tmux', proof: 'process_start', physicalId: '42:original-birth', nativeSessionId: 'native-observed-session' };
const policy = resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1 });
const stores: SessionContractStore[] = [];
const rawConnections: DatabaseSyncLike[] = [];
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'native-alias-independent-'));
  vi.useFakeTimers(); vi.setSystemTime(100_000); sessions.init(APP);
});
afterEach(() => {
  vi.useRealTimers();
  rawConnections.splice(0).forEach(db => db.close());
  stores.splice(0).forEach(db => db.close());
  rmSync(dataDir, { recursive: true, force: true });
});
function fixture(contents = ['first full submitted body', 'second full submitted body'], nativeCount = contents.length, attempted: number[] = []) {
  const row = sessions.createSession('oc_independent', 'om_independent', 'independent', 'group', 'thread');
  const workingDir = join(dataDir, 'cwd'); mkdirSync(workingDir);
  Object.assign(row, { larkAppId: APP, creatorOpenId: 'ou_fixture', cliId: 'claude-code', cliSessionId: identity.nativeSessionId,
    workingDir, cliConfigDir: join(dataDir, 'native-home'), backendType: 'tmux', workerGeneration: 1, pid: 1001, pidProcStart: 'old-worker',
    persistentBackendTarget: { backendType: 'tmux', socketName: 'private-review', sessionName: 'bmx-review' } });
  sessions.updateSession(row);
  let ds = { session: row, larkAppId: APP, chatId: row.chatId } as DaemonSession;
  let contracts = new SessionContractStore(dataDir, APP); stores.push(contracts);
  let controller = new SessionController(ds, contracts);
  const ref = controller.ref, oldWorker = controller.bindWorker(1).worker;
  controller.reserveBinding('original-binding', oldWorker);
  const originalRuntime = controller.bindRuntime('original-binding', oldWorker, identity).ref;
  const requests = contents.map((content, index) => ({ id: `request-${index}`, turnId: `canonical-${index}`,
    payload: { content }, kind: 'fork' as const, state: 'prepared' as const, admittedAt: 10_000 + index }));
  let token = '', ownerEpoch: string | undefined;
  const executions = requests.map((request, index) => {
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, request, policy, bootId: 'original-daemon' });
    if (grant.kind !== 'dispatch') throw new Error('fixture failed capacity admission');
    token = grant.token; ownerEpoch = grant.ownerEpoch;
    const oldProcess = { pid: 1001, procStart: 'old-worker', ownerEpoch };
    if (!index) {
      capacity.markExecutionCapacitySpawn(APP, row.sessionId, token, 1, ownerEpoch);
      capacity.bindExecutionCapacityWorker(APP, row.sessionId, token, 1, oldProcess, ownerEpoch);
    }
    capacity.markExecutionCapacityDispatch(APP, row.sessionId, token, request.id, 1, oldProcess);
    const execution = controller.admitInput(request.turnId);
    if (!attempted.includes(index)) {
      capacity.observeExecutionCapacityInput(APP, row.sessionId, request.turnId, 1, undefined, ownerEpoch);
      contracts.bindQueuedExecution(ref, execution, originalRuntime);
      contracts.apply(ref, { type: 'execution_phase', execution, runtime: originalRuntime, phase: 'accepted' });
    }
    return execution;
  });
  const events = contents.slice(0, nativeCount).map((content, index) => ({ type: 'user', uuid: `native-user-${index}`, timestamp: new Date(20_000 + index).toISOString(),
    sessionId: identity.nativeSessionId, message: { role: 'user', content } }));
  const aliases = events.map((event, index) => {
    expect(controller.ingest({ type: 'terminal_turn_started', turnId: `local-${event.uuid}`, startedAtMs: 20_000 + index,
      sessionContract: { version: 2, session: ref, producer: oldWorker, eventId: `${oldWorker.workerId}:${index + 1}`, sequence: index + 1,
        scope: { runtime: originalRuntime } } }, oldWorker).kind).toBe('current');
    return contracts.executions(ref, `local-${event.uuid}`)[0]!;
  });
  row.ordinaryTurnRecovery = { logicalTurnId: requests[0]!.turnId, currentTurnId: requests[0]!.turnId, continuationsStarted: 0, status: 'running',
    retryInputs: Object.fromEntries(requests.map(r => [r.turnId, { cliInput: r.payload.content }])) };
  row.dispatchInputReceipts = Object.fromEntries(requests.map(r => [r.turnId, { rootMessageId: 'om_independent', committedAt: new Date(15_000).toISOString(), workerGeneration: 1 }]));
  sessions.updateSession(row);
  const path = claudeJsonlPathForSession(identity.nativeSessionId!, workingDir, row.cliConfigDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  controller.workerLost(oldWorker);
  let bootId = 'review-daemon-1', processBirth = 'original-birth';
  const probe = { start: (pid: number) => pid === 42 ? processBirth : undefined, exists: (pid: number) => pid === 42 };
  const record = () => sessions.readExecutionCapacityState(APP)!.records[row.sessionId]!;
  const reconcile = () => {
    const original = capacity.executionCapacityRecoveryReceipt(record(), sessions.getOwnedSession(row.sessionId), JSON.stringify(row.persistentBackendTarget));
    const receipt = capacity.beginExecutionCapacityRecovery(APP, row.sessionId, original, bootId)!;
    expect(receipt).toBeDefined();
    capacity.reconcileExecutionCapacity(APP, row.sessionId, 'live', bootId, receipt.token, { receipt, kind: 'unknown' });
  };
  reconcile();
  const prepare = () => prepareExecutionCapacityObservation({ botId: APP, sessionId: row.sessionId, bootId, contracts, probe });
  type Receipt = NonNullable<ReturnType<typeof prepare>>;
  const commit = (receipt: Receipt) => commitExecutionCapacityObservationAliases({ botId: APP, sessionId: row.sessionId, receipt, contracts, probe });
  const assert = (receipt: Receipt) => assertExecutionCapacityObservation({ botId: APP, sessionId: row.sessionId, receipt, contracts, probe });
  const attach = (generation: number) => {
    const worker = controller.bindWorker(generation).worker;
    const binding = `observer-${generation}`;
    controller.reserveBinding(binding, worker);
    return { worker, runtime: controller.bindRuntime(binding, worker, identity).ref, pid: 1000 + generation, procStart: `observer-${generation}` };
  };
  const confirm = (receipt: Receipt, attached: ReturnType<typeof attach>) => confirmExecutionCapacityObservation({ botId: APP, sessionId: row.sessionId, receipt, contracts, ...attached });
  const restart = (generation: number) => {
    row.workerGeneration = generation; row.pid = 1000 + generation; row.pidProcStart = `observer-${generation}`; sessions.updateSession(row);
    contracts.close(); contracts = new SessionContractStore(dataDir, APP); stores.push(contracts);
    ds = { session: row, larkAppId: APP, chatId: row.chatId } as DaemonSession;
    controller = new SessionController(ds, contracts); bootId = `review-daemon-${generation}`; reconcile();
  };
  return { row, ref, path, requests, events, aliases, executions, originalRuntime, record, prepare, commit, assert, attach, confirm, restart,
    get contracts() { return contracts; }, get controller() { return controller; }, replaceProcess() { processBirth = 'same-pid-new-birth'; } };
}

describe('independent native alias adversarial boundaries', () => {
  it.each(['submitting', 'reconciling'] as const)('observes a previously bound %s attempt only with unique complete native input proof', phase => {
    const s = fixture(['submitted native anchor', 'proven attempted input'], 2, [1]);
    const attempted = s.executions[1]!;
    s.contracts.bindQueuedExecution(s.ref, attempted, s.originalRuntime);
    s.contracts.apply(s.ref, { type: 'execution_phase', execution: attempted, runtime: s.originalRuntime, phase });
    const receipt = s.prepare()!; expect(receipt).toBeDefined();
    expect(receipt.provenAttemptedExecutions?.map(value => value.ref)).toEqual([attempted]);
    s.commit(receipt); const attached = s.attach(2);
    expect(s.confirm(receipt, attached)).toBe(true);
    expect(s.record().inFlight[1]).toMatchObject({ state: 'attempted', generation: 2 });
    expect(s.contracts.execution(s.ref, attempted.executionId)?.phase).toBe(phase);
    expect(s.controller.ingest({ type: 'native_input_consumed', turnId: attempted.turnId,
      proofKind: 'claude_transcript_user_record', nativeSessionId: identity.nativeSessionId,
      sessionContract: { version: 2, session: s.ref, producer: attached.worker, eventId: `${attached.worker.workerId}:1`, sequence: 1,
        scope: { runtime: attached.runtime, execution: attempted } } }, attached.worker)).toMatchObject({ kind: 'current' });
    expect(s.contracts.execution(s.ref, attempted.executionId)?.phase).toBe('accepted');
  });

  it('rejects the same bound attempted shape without native proof', () => {
    const s = fixture(['submitted native anchor', 'unproven attempted input'], 1, [1]);
    const attempted = s.executions[1]!;
    s.contracts.bindQueuedExecution(s.ref, attempted, s.originalRuntime);
    s.contracts.apply(s.ref, { type: 'execution_phase', execution: attempted, runtime: s.originalRuntime, phase: 'submitting' });
    expect(s.prepare()).toBeUndefined();
  });

  it('reattaches known work while keeping a mixed unknown attempted input unbound until real native acceptance', () => {
    const s = fixture(['submitted native owner', 'unknown attempted input'], 1, [1]);
    const unknownRef = s.executions[1]!;
    const unknownBefore = s.contracts.execution(s.ref, unknownRef.executionId);
    const receipt = s.prepare()!; expect(receipt).toBeDefined();
    expect(receipt.unboundExecutions).toEqual([unknownBefore]);
    s.commit(receipt); const attached = s.attach(2);
    expect(s.confirm(receipt, attached)).toBe(true);
    expect(s.contracts.execution(s.ref, unknownRef.executionId)).toEqual(unknownBefore);
    expect(s.record().inFlight[1]).toMatchObject({ state: 'attempted', generation: 2 });
    capacity.observeExecutionCapacityScreen(APP, s.row.sessionId, 2, 'idle', 0, { ownerEpoch: receipt.recovery.ownerEpoch });
    expect(s.record().token).toBeTruthy();
    expect(s.controller.ingest({ type: 'native_input_consumed', turnId: unknownRef.turnId,
      proofKind: 'claude_transcript_user_record', nativeSessionId: identity.nativeSessionId,
      sessionContract: { version: 2, session: s.ref, producer: attached.worker, eventId: `${attached.worker.workerId}:1`, sequence: 1,
        scope: { runtime: attached.runtime, execution: unknownRef } } }, attached.worker)).toMatchObject({ kind: 'current' });
    expect(s.contracts.execution(s.ref, unknownRef.executionId)).toMatchObject({ phase: 'accepted', runtime: attached.runtime });
    capacity.observeExecutionCapacityInput(APP, s.row.sessionId, unknownRef.turnId, 2, undefined, receipt.recovery.ownerEpoch);
    expect(s.record().inFlight[1]!.state).toBe('submitted');
  });

  it('refuses unknown-only ownership without an existing bound runtime anchor', () => {
    const unknownOnly = fixture(['unknown only'], 0, [0]);
    expect(unknownOnly.prepare()).toBeUndefined();
  });

  it('rolls back the first alias when the second durable archive write fails, and safely retries', () => {
    const s = fixture(); const receipt = s.prepare()!; expect(receipt.aliases).toHaveLength(2);
    const before = s.contracts.snapshot(s.ref), capacityBefore = s.record();
    const sql = openDatabaseSyncOrThrow(s.contracts.filename); rawConnections.push(sql);
    sql.exec(`CREATE TRIGGER fail_second_alias BEFORE INSERT ON entities WHEN NEW.kind='execution_observation_alias' AND json_extract(NEW.value,'$.nativeUser.uuid')='native-user-1' BEGIN SELECT RAISE(ABORT,'review injected second archive failure'); END`);
    expect(() => s.commit(receipt)).toThrow('review injected');
    expect(s.contracts.snapshot(s.ref)).toEqual(before);
    expect(s.contracts.executionObservationAliases(s.ref)).toEqual([]);
    expect(s.record()).toEqual(capacityBefore);
    sql.exec('DROP TRIGGER fail_second_alias'); s.commit(receipt);
    expect(s.contracts.executionObservationAliases(s.ref)).toHaveLength(2);
    expect(s.record()).toEqual(capacityBefore);
    expect(s.executions.every(ref => s.contracts.execution(s.ref, ref.executionId)?.terminal === undefined)).toBe(true);
  });

  it.each(['suspend', 'configuration', 'process', 'new-extra', 'attempt'] as const)('rejects delayed alias commit after manual %s intervention', async kind => {
    const s = fixture(); const receipt = s.prepare()!; const before = s.record(); let failure: unknown;
    setTimeout(() => { try { s.commit(receipt); } catch (error) { failure = error; } }, 120_000);
    await vi.advanceTimersByTimeAsync(60_000);
    if (kind === 'suspend') s.controller.beginControl('suspend');
    if (kind === 'configuration') { s.row.cliConfigDir = join(dataDir, 'different-home'); sessions.updateSession(s.row); }
    if (kind === 'process') s.replaceProcess();
    if (kind === 'new-extra') s.controller.admitInput('independent-human-extra');
    if (kind === 'attempt') { s.row.dispatchInputReceipts![s.executions[0]!.turnId]!.dispatchAttempt = 99; sessions.updateSession(s.row); }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failure).toBeInstanceOf(Error);
    expect(s.contracts.executionObservationAliases(s.ref)).toEqual([]);
    expect(s.record()).toEqual(before);
    expect(s.aliases.every(alias => !!s.contracts.execution(s.ref, alias.ref.executionId))).toBe(true);
  });

  it('keeps archived aliases reusable across two lost observers and hours of retries without replay or settlement', async () => {
    const s = fixture(); const initial = s.record(); let receipt = s.prepare()!; s.commit(receipt);
    for (const generation of [2, 3]) {
      const attached = s.attach(generation);
      s.controller.workerLost(attached.worker); s.restart(generation);
      for (let tick = 0; tick < 4; tick++) {
        await vi.advanceTimersByTimeAsync(31 * 60_000);
        receipt = s.prepare()!; expect(receipt.aliases).toHaveLength(2); s.commit(receipt);
        expect(s.record().token).toBe(initial.token);
        expect(s.record().inFlight).toEqual(initial.inFlight);
        expect(s.record().pending).toEqual([]); expect(s.record().history).toEqual([]);
      }
    }
    const attached = s.attach(4); expect(s.confirm(receipt, attached)).toBe(true);
    const observerEpoch = receipt.recovery.ownerEpoch;
    expect(s.record().inFlight).toHaveLength(2); expect(s.record().history).toEqual([]);
    expect(s.contracts.executions(s.ref).map(e => e.ref.turnId).sort()).toEqual(s.requests.map(r => r.turnId).sort());
    capacity.observeExecutionCapacityScreen(APP, s.row.sessionId, 4, 'idle', 0, { ownerEpoch: observerEpoch });
    expect(s.record().token).toBe(initial.token);
    for (const execution of s.executions) {
      s.contracts.apply(s.ref, { type: 'execution_terminal', execution, runtime: attached.runtime, status: 'succeeded', evidence: 'native_terminal' });
      expect(capacity.settleExecutionCapacityTurn(APP, s.row.sessionId, execution.turnId, 4, undefined, initial.ownerEpoch)).toBe(false);
      expect(capacity.settleExecutionCapacityTurn(APP, s.row.sessionId, execution.turnId, 4, undefined, observerEpoch)).toBe(true);
    }
    capacity.observeExecutionCapacityScreen(APP, s.row.sessionId, 4, 'idle', 0, { ownerEpoch: observerEpoch });
    expect(s.record().token).toBeUndefined(); expect(s.record().history).toHaveLength(2);
  });

  it('does not let a newly admitted unknown local execution borrow an archived alias at capacity commit', () => {
    const s = fixture(); const receipt = s.prepare()!; s.commit(receipt); const attached = s.attach(2); const before = s.record();
    s.controller.admitInput('local-unrelated-native-user');
    expect(s.confirm(receipt, attached)).toBe(false);
    expect(s.record()).toEqual(before); expect(s.contracts.executionObservationAliases(s.ref)).toHaveLength(2);
  });

  it.each(['normalization', 'raw-wrapper'] as const)('rejects indistinguishable complete input owners: %s', kind => {
    const wrapped = '<pasted_content id="transport">first full submitted body</pasted_content id="transport">';
    const s = fixture(kind === 'normalization' ? ['same full body', 'same   full\nbody'] : ['first full submitted body', wrapped], 1);
    if (kind === 'raw-wrapper') writeFileSync(s.path, JSON.stringify({ ...s.events[0], message: { role: 'user', content: wrapped } }) + '\n');
    expect(s.prepare()).toBeUndefined(); expect(s.contracts.executionObservationAliases(s.ref)).toEqual([]);
  });

  it.each(['session', 'timestamp', 'duplicate', 'utf8', 'partial'] as const)('fails closed on malformed or ambiguous native history: %s', kind => {
    const s = fixture(['first full submitted body']); const before = s.record();
    if (kind === 'session') appendFileSync(s.path, JSON.stringify({ type: 'assistant', sessionId: 'other-session' }) + '\n');
    if (kind === 'timestamp') writeFileSync(s.path, JSON.stringify({ ...s.events[0], timestamp: new Date(0).toISOString() }) + '\n');
    if (kind === 'duplicate') appendFileSync(s.path, JSON.stringify({ ...s.events[0], uuid: 'second-exact-user' }) + '\n');
    if (kind === 'utf8') appendFileSync(s.path, Buffer.from([0xff, 0x0a]));
    if (kind === 'partial') writeFileSync(s.path, JSON.stringify(s.events[0]));
    expect(s.prepare()).toBeUndefined(); expect(s.record()).toEqual(before);
  });

  it.each(['same-inode-rewrite', 'inode-replacement', 'duplicate-append'] as const)('retains the held slot if proof changes after alias archive and runtime attach: %s', kind => {
    const s = fixture(); const receipt = s.prepare()!; s.commit(receipt); const attached = s.attach(2); const before = s.record();
    if (kind === 'same-inode-rewrite') {
      const bytes = readFileSync(s.path, 'utf8'); writeFileSync(s.path, bytes.replace('native-user-0', 'native-user-X'));
    }
    if (kind === 'inode-replacement') { const bytes = readFileSync(s.path); renameSync(s.path, s.path + '.old'); writeFileSync(s.path, bytes); }
    if (kind === 'duplicate-append') appendFileSync(s.path, JSON.stringify({ ...s.events[0], uuid: 'late-duplicate' }) + '\n');
    expect(s.confirm(receipt, attached)).toBe(false); expect(s.record()).toEqual(before);
    expect(s.executions.every(ref => s.contracts.execution(s.ref, ref.executionId)?.terminal === undefined)).toBe(true);
  });

  it('accepts complete progress appended after preparation but gives no terminal authority to an alias', () => {
    const s = fixture(['first full submitted body', 'second full submitted body', 'third full submitted body'], 1);
    const receipt = s.prepare()!; expect(receipt.observationInputs).toHaveLength(3);
    expect(receipt.observationInputs!.filter(i => i.nativeUserProof)).toHaveLength(1);
    appendFileSync(s.path, [
      { type: 'system', subtype: 'turn_duration', uuid: 'real-first-terminal', sessionId: identity.nativeSessionId, parentUuid: s.events[0]!.uuid, timestamp: new Date(30_000).toISOString(), durationMs: 10_000 },
      { type: 'user', uuid: 'next-native-user', sessionId: identity.nativeSessionId, parentUuid: 'real-first-terminal', timestamp: new Date(30_001).toISOString(), message: { role: 'user', content: s.requests[1]!.payload.content } },
    ].map(e => JSON.stringify(e)).join('\n') + '\n');
    s.assert(receipt); s.commit(receipt); expect(s.confirm(receipt, s.attach(2))).toBe(true);
    expect(s.record().inFlight).toHaveLength(3); expect(s.record().history).toEqual([]);
    expect(s.executions.every(ref => s.contracts.execution(s.ref, ref.executionId)?.terminal === undefined)).toBe(true);
  });
});
