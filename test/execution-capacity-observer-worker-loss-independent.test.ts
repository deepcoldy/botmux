import './helpers/require-fenced-data-dir.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
let dataDir: string;
import * as capacity from '../src/services/execution-capacity.js';
import * as sessions from '../src/services/session-store.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { assertExecutionCapacityObservation, confirmExecutionCapacityObservation, prepareExecutionCapacityObservation,
  reconcileExecutionCapacityObserverWorkerLoss, type ObservationProcessProbe } from '../src/services/execution-capacity-observer.js';
import { claudeJsonlPathForSession } from '../src/adapters/cli/claude-code.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import type { RuntimeIdentity, WorkerRef } from '../src/services/session-contract.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';

const APP = 'observer-worker-loss-independent';
const BOOT = 'successor-daemon';
const NATIVE_PID = 42, OLD_PID = 1001;
const identity: RuntimeIdentity = { backend: 'tmux', proof: 'process_start', physicalId: '42:native-birth', nativeSessionId: 'native-original' };
const defaultProbe: ObservationProcessProbe = { start: pid => pid === NATIVE_PID ? 'native-birth' : undefined, exists: pid => pid === NATIVE_PID };
const stores: SessionContractStore[] = [];
const connections: DatabaseSyncLike[] = [];
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'observer-loss-independent-')); vi.stubEnv('SESSION_DATA_DIR', dataDir); sessions.init(APP); });
afterEach(() => {
  vi.restoreAllMocks();
  for (const connection of connections.splice(0)) connection.close();
  for (const store of stores.splice(0)) store.close();
  rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function fixture(options: { unbound?: boolean; native?: boolean } = {}) {
  const row = sessions.createSession('oc_synthetic', 'om_synthetic', 'synthetic', 'group', 'thread');
  Object.assign(row, { larkAppId: APP, creatorOpenId: 'ou_synthetic', cliId: 'claude-code', cliSessionId: identity.nativeSessionId,
    backendType: 'tmux', workerGeneration: 1, pid: OLD_PID, pidProcStart: 'old-birth',
    persistentBackendTarget: { backendType: 'tmux', socketName: 'private-synthetic', sessionName: `bmx-${row.sessionId.slice(0, 8)}` } });
  if (options.native !== false) {
    row.workingDir = join(dataDir, 'workspace'); mkdirSync(row.workingDir);
    row.cliConfigDir = join(dataDir, 'claude');
  }
  sessions.updateSession(row);
  const ds = { session: row, larkAppId: APP, chatId: row.chatId } as DaemonSession;
  const contracts = new SessionContractStore(dataDir, APP); stores.push(contracts);
  const controller = new SessionController(ds, contracts), ref = controller.ref;
  const oldWorker = controller.bindWorker(1).worker;
  controller.reserveBinding('old-binding', oldWorker);
  const originalRuntime = controller.bindRuntime('old-binding', oldWorker, identity).ref;
  contracts.apply(ref, { type: 'worker_online', worker: oldWorker });
  const policy = resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1 });
  const request = { id: 'original-request', turnId: 'original-turn', payload: { content: 'synthetic accepted input: never replay' },
    kind: 'fork' as const, state: 'prepared' as const, admittedAt: 1000 };
  const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, request, policy, bootId: 'predecessor-daemon' });
  if (grant.kind !== 'dispatch') throw new Error('fixture admission failed');
  const oldProcess = { pid: OLD_PID, procStart: 'old-birth', ownerEpoch: grant.ownerEpoch };
  capacity.markExecutionCapacitySpawn(APP, row.sessionId, grant.token, 1, grant.ownerEpoch);
  capacity.bindExecutionCapacityWorker(APP, row.sessionId, grant.token, 1, oldProcess, grant.ownerEpoch);
  capacity.markExecutionCapacityDispatch(APP, row.sessionId, grant.token, request.id, 1, oldProcess);
  capacity.observeExecutionCapacityInput(APP, row.sessionId, request.turnId, 1, undefined, grant.ownerEpoch);
  const execution = controller.admitInput(request.turnId);
  contracts.bindQueuedExecution(ref, execution, originalRuntime);
  contracts.apply(ref, { type: 'execution_phase', execution, runtime: originalRuntime, phase: 'accepted' });
  const unknown = options.unbound ? (() => {
    const next = { ...request, id: 'uncertain-request', turnId: 'uncertain-turn', payload: { content: 'synthetic unknown input: keep frozen' } };
    expect(capacity.admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, request: next, policy, bootId: 'predecessor-daemon' }).kind).toBe('dispatch');
    capacity.markExecutionCapacityDispatch(APP, row.sessionId, grant.token, next.id, 1, oldProcess);
    return controller.admitInput(next.turnId);
  })() : undefined;
  let transcript: string | undefined;
  if (options.native !== false) {
    transcript = claudeJsonlPathForSession(identity.nativeSessionId!, row.workingDir!, row.cliConfigDir!);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: 'synthetic-native-user', sessionId: identity.nativeSessionId,
      timestamp: new Date(2000).toISOString(), message: { role: 'user', content: request.payload.content } }) + '\n');
  }
  const record = () => sessions.readExecutionCapacityState(APP)!.records[row.sessionId]!;
  const initial = capacity.executionCapacityRecoveryReceipt(record(), sessions.getOwnedSession(row.sessionId), JSON.stringify(row.persistentBackendTarget));
  const fence = capacity.beginExecutionCapacityRecovery(APP, row.sessionId, initial, BOOT)!;
  capacity.reconcileExecutionCapacity(APP, row.sessionId, 'live', BOOT, fence.token, { receipt: fence, kind: 'unknown' });
  controller.refresh();
  const recover = (probe = defaultProbe, target = controller, bootId = BOOT) => reconcileExecutionCapacityObserverWorkerLoss({ botId: APP,
    sessionId: row.sessionId, bootId, controller: target, probe });
  const prepare = () => prepareExecutionCapacityObservation({ botId: APP, sessionId: row.sessionId, bootId: BOOT, contracts, probe: defaultProbe });
  const snapshot = () => JSON.stringify({ ledger: record(), contract: contracts.snapshot(ref) });
  const raw = () => {
    const db = openDatabaseSyncOrThrow(contracts.filename); connections.push(db); return db;
  };
  const mutateContract = (change: (value: any) => void) => {
    const db = raw(); const key = JSON.stringify([APP, row.sessionId]);
    const value = JSON.parse((db.prepare('SELECT value FROM contracts WHERE session_key=?').get(key) as { value: string }).value);
    change(value); db.prepare('UPDATE contracts SET value=? WHERE session_key=?').run(JSON.stringify(value), key);
  };
  const mutateRuntime = (change: (value: any) => void) => {
    const db = raw(); const key = JSON.stringify([APP, row.sessionId]);
    const value = JSON.parse((db.prepare("SELECT value FROM entities WHERE session_key=? AND kind='runtime' AND id=?").get(key, originalRuntime.runtimeId) as { value: string }).value);
    change(value); db.prepare("UPDATE entities SET value=? WHERE session_key=? AND kind='runtime' AND id=?").run(JSON.stringify(value), key, originalRuntime.runtimeId);
  };
  return { row, ds, contracts, controller, ref, oldWorker, originalRuntime, execution, unknown, record, recover, prepare, snapshot,
    raw, mutateContract, mutateRuntime, transcript };
}

describe('independent observer worker-loss lifecycle reconciliation', () => {
  it('uses real workerLost -> prepare -> bind -> confirm without admitting or replaying an input', () => {
    const s = fixture({ unbound: true });
    const before = structuredClone(s.record()); const unknown = structuredClone(s.contracts.execution(s.ref, s.unknown!.executionId));
    const native = readFileSync(s.transcript!);
    expect(s.prepare()).toBeUndefined();
    expect(s.contracts.read(s.ref)?.workerOnline).toBe(true);
    expect(s.recover()).toBe(true);
    expect(s.contracts.read(s.ref)?.workerOnline).toBe(false);
    expect(s.contracts.runtime(s.ref)?.phase).toBe('unresolved');
    expect(s.contracts.execution(s.ref, s.execution.executionId)?.phase).toBe('reconciling');
    expect(s.contracts.execution(s.ref, s.unknown!.executionId)).toEqual(unknown);
    expect(s.record()).toEqual(before);
    const receipt = s.prepare()!; expect(receipt).toBeDefined();
    expect(receipt.observationInputs?.[0]?.nativeUserProof?.uuid).toBe('synthetic-native-user');
    assertExecutionCapacityObservation({ botId: APP, sessionId: s.row.sessionId, receipt, contracts: s.contracts, probe: defaultProbe });
    const worker = s.controller.bindWorker(2).worker;
    s.controller.reserveBinding('observer-binding', worker);
    const runtime = s.controller.bindRuntime('observer-binding', worker, identity).ref;
    expect(confirmExecutionCapacityObservation({ botId: APP, sessionId: s.row.sessionId, receipt, contracts: s.contracts,
      worker, runtime, pid: 1002, procStart: 'observer-birth' })).toBe(true);
    const after = s.record(); expect(after.token).toBe(before.token);
    expect(after.pending).toEqual(before.pending); expect(after.history).toEqual(before.history);
    expect(after.inFlight.map(({ generation: _g, ...input }) => input)).toEqual(before.inFlight.map(({ generation: _g, ...input }) => input));
    expect(s.contracts.executions(s.ref)).toHaveLength(2);
    expect(s.contracts.execution(s.ref, s.unknown!.executionId)).toEqual(unknown);
    expect(readFileSync(s.transcript!)).toEqual(native);
  });

  it('is idempotent across re-opening the durable contract connection', () => {
    const s = fixture(); expect(s.recover()).toBe(true); const before = s.snapshot();
    const reopened = new SessionContractStore(dataDir, APP); stores.push(reopened);
    const next = new SessionController(s.ds, reopened);
    expect(s.recover(defaultProbe, next)).toBe(false); expect(s.snapshot()).toBe(before);
    expect(prepareExecutionCapacityObservation({ botId: APP, sessionId: s.row.sessionId, bootId: BOOT, contracts: reopened, probe: defaultProbe })).toBeDefined();
  });

  it.each([
    ['old worker alive', (pid: number) => pid === OLD_PID ? 'old-birth' : pid === NATIVE_PID ? 'native-birth' : undefined, (pid: number) => [OLD_PID, NATIVE_PID].includes(pid)],
    ['old worker PID reused', (pid: number) => pid === OLD_PID ? 'new-owner-birth' : pid === NATIVE_PID ? 'native-birth' : undefined, (pid: number) => [OLD_PID, NATIVE_PID].includes(pid)],
    ['old worker liveness unknown', (pid: number) => pid === NATIVE_PID ? 'native-birth' : undefined, (pid: number) => [OLD_PID, NATIVE_PID].includes(pid)],
    ['start evidence and existence disagree', (pid: number) => pid === OLD_PID ? 'old-birth' : pid === NATIVE_PID ? 'native-birth' : undefined, (pid: number) => pid === NATIVE_PID],
    ['native PID reused', (pid: number) => pid === NATIVE_PID ? 'replacement-native' : undefined, (pid: number) => pid === NATIVE_PID],
    ['native process gone', (_pid: number) => undefined, (_pid: number) => false],
  ] as const)('refuses %s without a lifecycle write', (_name, start, exists) => {
    const s = fixture(); const before = s.snapshot(); expect(s.recover({ start, exists })).toBe(false); expect(s.snapshot()).toBe(before);
  });

  it('refuses a different live row PID even when the capacity worker is absent', () => {
    const s = fixture(); s.row.pid = 2002; sessions.updateSession(s.row);
    const before = s.snapshot(); expect(s.recover({ start: defaultProbe.start, exists: pid => pid === 2002 || defaultProbe.exists(pid) })).toBe(false);
    expect(s.snapshot()).toBe(before);
  });

  it.each(['wrong boot', 'wrong recovery fence boot', 'wrong app ref', 'wrong session ref', 'capacity generation', 'row generation', 'closed lifecycle', 'suspended contract',
    'active operation', 'different active runtime', 'runtime worker', 'foreign native session', 'opaque native identity', 'missing worker birth'] as const)
  ('refuses %s without a lifecycle write', variant => {
    const s = fixture();
    if (variant === 'capacity generation') sessions.mutateExecutionCapacity(APP, st => { st.records[s.row.sessionId]!.workerGeneration = 2; });
    if (variant === 'wrong recovery fence boot') sessions.mutateExecutionCapacity(APP, st => { st.records[s.row.sessionId]!.recoveryFence!.bootId = 'foreign-boot'; });
    if (variant === 'row generation') { s.row.workerGeneration = 2; sessions.updateSession(s.row); }
    if (variant === 'closed lifecycle') { const control = s.controller.beginControl('close'); s.controller.controlResult(control.operation.operationId, 'confirmed'); }
    if (variant === 'suspended contract') s.mutateContract(v => { v.lifecycle = 'suspended'; });
    if (variant === 'active operation') s.controller.beginControl('suspend');
    if (variant === 'different active runtime') s.mutateContract(v => { v.activeRuntime = { runtimeId: 'foreign-runtime', epoch: 100 }; });
    if (variant === 'runtime worker') s.mutateRuntime(v => { v.worker = { ...v.worker, workerId: 'foreign-worker' }; });
    if (variant === 'foreign native session') s.mutateRuntime(v => { v.identity.nativeSessionId = 'foreign-native'; });
    if (variant === 'opaque native identity') s.mutateRuntime(v => { v.identity.proof = 'opaque'; });
    if (variant === 'missing worker birth') sessions.mutateExecutionCapacity(APP, st => { delete st.records[s.row.sessionId]!.workerProcStart; });
    const target = variant === 'wrong app ref' || variant === 'wrong session ref' ? { ...s.controller,
      ref: { appId: variant === 'wrong app ref' ? 'foreign-app' : APP, sessionId: variant === 'wrong session ref' ? 'foreign-session' : s.row.sessionId },
      store: s.contracts, workerLost: (worker: WorkerRef) => s.controller.workerLost(worker), refresh: () => s.controller.refresh() } : s.controller;
    const before = s.snapshot();
    expect(reconcileExecutionCapacityObserverWorkerLoss({ botId: APP, sessionId: s.row.sessionId, bootId: variant === 'wrong boot' ? 'wrong-boot' : BOOT,
      controller: target, probe: defaultProbe })).toBe(false);
    expect(s.snapshot()).toBe(before);
  });

  it.each(['native process changes', 'worker reappears'] as const)('rolls back the real workerLost when %s inside the proof interval', mode => {
    const s = fixture(); const before = s.snapshot(); let changed = false;
    const projectedBefore = { revision: s.ds.session.sessionContractRevision, lifecycle: s.ds.session.sessionLifecycle, status: s.ds.session.status };
    const controller = { ref: s.ref, store: s.contracts, workerLost: (worker: WorkerRef) => { s.controller.workerLost(worker); changed = true; }, refresh: () => s.controller.refresh() };
    const probe = { start: (pid: number) => pid === NATIVE_PID ? changed && mode === 'native process changes' ? 'foreign-birth' : 'native-birth' : undefined,
      exists: (pid: number) => pid === NATIVE_PID || changed && mode === 'worker reappears' && pid === OLD_PID };
    expect(() => reconcileExecutionCapacityObserverWorkerLoss({ botId: APP, sessionId: s.row.sessionId, bootId: BOOT, controller, probe }))
      .toThrow('execution capacity observer loss proof changed');
    expect(s.snapshot()).toBe(before);
    expect({ revision: s.ds.session.sessionContractRevision, lifecycle: s.ds.session.sessionLifecycle, status: s.ds.session.status }).toEqual(projectedBefore);
    expect(s.recover()).toBe(true); expect(s.prepare()).toBeDefined();
  });

  it('fails closed when a durable row closed before the transaction but the process cache is still active', () => {
    const s = fixture(); const db = s.raw();
    const hit = db.prepare('SELECT row FROM sessions WHERE session_id=?').get(s.row.sessionId) as { row: string };
    const durable = JSON.parse(hit.row); durable.status = 'closed';
    db.prepare('UPDATE sessions SET status=?,row=? WHERE session_id=?').run('closed', JSON.stringify(durable), s.row.sessionId);
    expect(sessions.getOwnedSession(s.row.sessionId)?.status).toBe('active');
    const before = s.snapshot(); expect(s.recover()).toBe(false); expect(s.snapshot()).toBe(before);
  });

  it.each(['identity', 'runtime worker', 'contract successor', 'operation'] as const)
  ('rolls back when %s changes on the same transaction after the real loss event', variant => {
    const s = fixture(); const before = s.snapshot(); const projection = structuredClone(s.ds.session);
    const controller = { ref: s.ref, store: s.contracts, refresh: () => s.controller.refresh(), workerLost: (worker: WorkerRef) => {
      s.controller.workerLost(worker);
      if (variant === 'contract successor') { s.controller.bindWorker(2); return; }
      if (variant === 'operation') { s.controller.beginControl('suspend'); return; }
      // Test-only mutation through the SAME SQLite transaction; an independent writer would be locked out.
      const db = (s.contracts as unknown as { db: DatabaseSyncLike }).db;
      const key = JSON.stringify([APP, s.row.sessionId]);
      const hit = db.prepare("SELECT value FROM entities WHERE session_key=? AND kind='runtime' AND id=?")
        .get(key, s.originalRuntime.runtimeId) as { value: string };
      const runtime = JSON.parse(hit.value);
      if (variant === 'identity') runtime.identity.nativeSessionId = 'foreign-native-same-live-pid';
      else runtime.worker.workerId = 'foreign-runtime-worker';
      db.prepare("UPDATE entities SET value=? WHERE session_key=? AND kind='runtime' AND id=?")
        .run(JSON.stringify(runtime), key, s.originalRuntime.runtimeId);
    } };
    expect(() => reconcileExecutionCapacityObserverWorkerLoss({ botId: APP, sessionId: s.row.sessionId, bootId: BOOT, controller, probe: defaultProbe }))
      .toThrow('execution capacity observer loss proof changed');
    expect(s.snapshot()).toBe(before);
    expect(s.ds.session.sessionContractRevision).toBe(projection.sessionContractRevision);
    expect(s.ds.session.sessionLifecycle).toBe(projection.sessionLifecycle);
    expect(s.ds.session.status).toBe(projection.status);
    expect(s.recover()).toBe(true); expect(s.prepare()).toBeDefined();
  });

  it('keeps both durable and projected state retryable after a SQLite write fault', () => {
    const s = fixture(); const db = s.raw(); const before = s.snapshot();
    db.exec("CREATE TRIGGER fail_observer_loss BEFORE UPDATE ON contracts WHEN json_extract(NEW.value,'$.workerOnline')=0 BEGIN SELECT RAISE(ABORT,'injected_worker_loss_failure'); END;");
    expect(() => s.recover()).toThrow('injected_worker_loss_failure'); expect(s.snapshot()).toBe(before);
    expect(s.ds.session.sessionContractRevision).toBe(s.contracts.read(s.ref)!.revision);
    db.exec('DROP TRIGGER fail_observer_loss');
    expect(s.recover()).toBe(true); expect(s.prepare()).toBeDefined();
  });
});
