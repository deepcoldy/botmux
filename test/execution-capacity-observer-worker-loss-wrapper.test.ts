import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));
const { spawned, standalone } = vi.hoisted(() => ({ spawned: vi.fn(), standalone: { value: false } }));
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(), spawnWorker: (...args: unknown[]) => spawned(...args),
  isStandaloneBinary: () => standalone.value,
}));
vi.mock('../src/core/worker-budget.js', async original => ({
  ...await original<typeof import('../src/core/worker-budget.js')>(),
  checkWorkerAdmission: () => ({ allowed: true, reasons: [], pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] }, policy: {} }),
}));
vi.mock('../src/core/persistent-backend.js', async original => ({
  ...await original<typeof import('../src/core/persistent-backend.js')>(), probePersistentBackendTarget: () => 'exists',
}));
import { reconcileExecutionCapacityObserverWorkerLoss } from '../src/services/execution-capacity-observer.js';
import { controllerForSession } from '../src/core/session-controller.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import type { RuntimeIdentity } from '../src/services/session-contract.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import * as capacity from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { forkWorker, initWorkerPool, setActiveSessionsRegistry, reconcileExecutionCapacityBeforeRestore,
  resumeExecutionCapacityQueue, hasUnsettledAcceptedInput, __testOnly_setSuspendBackingVerifier } from '../src/core/worker-pool.js';
import { BridgeTurnQueue, makeFingerprint, normaliseForFingerprint } from '../src/services/bridge-turn-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
const APP = 'capacity_restore_live_observer';
const sessions = new Map<string, DaemonSession>();
const children: ChildProcess[] = [];
function configure(extra = {}) { registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: false, totalPerBot: 8, ...extra } }); }
function make(i: number, creator = 'ou_origin'): DaemonSession {
  const s = store.createSession(`oc_probe_${i}`, `om_probe_${i}`, `probe-${i}`, 'group', 'thread');
  s.larkAppId = APP; s.creatorOpenId = creator; s.workingDir = dataDir; store.updateSession(s);
  const ds = { session: s, worker: null, larkAppId: APP, chatId: s.chatId, chatType: 'group', scope: 'thread', workerPort: null, workerToken: null,
    hasHistory: false, lastScreenStatus: 'idle', spawnedAt: 1000, lastMessageAt: 1000 } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds); return ds;
}
function fakeWorker() {
  const sent = vi.fn(() => true);
  const w = Object.assign(new EventEmitter(), { pid: process.pid, killed: false, connected: true, exitCode: null, signalCode: null,
    send: sent, sent, kill: vi.fn(() => true), stdout: new EventEmitter(), stderr: new EventEmitter() }) as unknown as ChildProcess;
  children.push(w); return w;
}
function record(ds: DaemonSession) { return store.readExecutionCapacityState(APP)!.records[ds.session.sessionId]; }
function exited(w: ChildProcess, code = 1) { Object.assign(w, { exitCode: code, connected: false }); w.emit('exit', code, null); }
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  dataDir = mkdtempSync(join(tmpdir(), 'independent-capacity-runtime-'));
  sessions.clear(); children.splice(0); standalone.value = false; spawned.mockReset(); spawned.mockImplementation(fakeWorker);
  configure(); store.init(APP); setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_fixture_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
});
afterEach(async () => {
  __testOnly_setSuspendBackingVerifier(undefined);
  vi.restoreAllMocks();
  for (const w of children) if (w.exitCode === null) { Object.assign(w, { killed: true }); exited(w, 0); }
  await vi.advanceTimersByTimeAsync(0);
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_fixture', getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {} });
  vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});

describe('live persistent execution observation after restart', () => {
  it.each([[false, false], [false, true], [true, false], [true, true]])('LOSS-01: real wrapper reconciles absent exit; ready=%s capacityCASRetry=%s', async (ready, failFirstCommit) => {
    configure({ enabled: true, totalPerBot: 1 });
    const ds = make(1);
    ds.hasHistory = true;
    ds.session.backendType = 'tmux';
    ds.session.cliId = 'claude-code';
    ds.session.cliSessionId = ds.session.sessionId;
    ds.workerGeneration = ds.session.workerGeneration = 1;
    ds.session.persistentBackendTarget = { backendType: 'tmux', sessionName: `bmx-${ds.session.sessionId.slice(0, 8)}`, socketName: 'private-observer-fixture' };
    store.updateSession(ds.session);
    ds.session.creatorBirth = store.freezeLegacySessionCreatorBirth(ds.session.sessionId);
    const input = { id: 'original', kind: 'fork' as const, turnId: 'turn-original', admittedAt: 1000, state: 'prepared' as const, payload: { content: 'original input must not be resent' } };
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, request: input,
      policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1 }), bootId: 'old-daemon' });
    if (grant.kind !== 'dispatch') throw new Error('fixture admission failed');
    const identity = { pid: 99999998, procStart: 'private-fixture-old-birth', ownerEpoch: grant.ownerEpoch };
    capacity.markExecutionCapacitySpawn(APP, ds.session.sessionId, grant.token, 1, grant.ownerEpoch);
    capacity.bindExecutionCapacityWorker(APP, ds.session.sessionId, grant.token, 1, identity, grant.ownerEpoch);
    capacity.markExecutionCapacityDispatch(APP, ds.session.sessionId, grant.token, input.id, 1, identity);
    capacity.observeExecutionCapacityInput(APP, ds.session.sessionId, input.turnId, 1, undefined, grant.ownerEpoch);
    const controller = controllerForSession(ds, true)!;
    const oldWorker = controller.bindWorker(1).worker;
    controller.store.apply(controller.ref, { type: 'worker_online', worker: oldWorker });
    controller.reserveBinding('old-runtime', oldWorker);
    const cliIdentity: RuntimeIdentity = { backend: 'tmux', proof: 'process_start',
      physicalId: `${process.pid}:${readProcessStartIdentity(process.pid)}`, nativeSessionId: ds.session.sessionId };
    const originalRuntime = controller.bindRuntime('old-runtime', oldWorker, cliIdentity).ref;
    const execution = controller.admitInput(input.turnId);
    controller.store.bindQueuedExecution(controller.ref, execution, originalRuntime);
    controller.store.apply(controller.ref, { type: 'execution_phase', execution, runtime: originalRuntime, phase: 'accepted' });
    if (ready) controller.store.apply(controller.ref, { type: 'runtime_ready', runtime: originalRuntime });
    const originals = [{ input, execution }];
    for (let i = 1; i < 5; i++) {
      const next = { ...input, id: `original-${i}`, turnId: `turn-original-${i}`, payload: { content: `original input ${i}` } };
      const admitted = capacity.admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, request: next,
        policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1 }), bootId: 'old-daemon' });
      expect(admitted.kind).toBe('dispatch');
      capacity.markExecutionCapacityDispatch(APP, ds.session.sessionId, grant.token, next.id, 1, identity);
      capacity.observeExecutionCapacityInput(APP, ds.session.sessionId, next.turnId, 1, undefined, grant.ownerEpoch);
      const nextExecution = controller.admitInput(next.turnId);
      controller.store.bindQueuedExecution(controller.ref, nextExecution, originalRuntime);
      controller.store.apply(controller.ref, { type: 'execution_phase', execution: nextExecution, runtime: originalRuntime, phase: 'accepted' });
      originals.push({ input: next, execution: nextExecution });
    }
    expect(controller.store.read(controller.ref)?.workerOnline).toBe(true);
    expect(controller.store.runtime(controller.ref)?.phase).toBe(ready ? 'ready' : 'starting');
    reconcileExecutionCapacityBeforeRestore(store.listSessions());
    const before = record(ds);
    expect(controller.store.read(controller.ref)?.workerOnline).toBe(true);
    expect(controller.store.runtime(controller.ref)?.phase).toBe(ready ? 'ready' : 'starting');
    expect(before.phase).toBe('reconciliation_required');
    expect(before.inFlight).toHaveLength(5);
    expect(before.inFlight[0].state).toBe('submitted');
    const accepted = forkWorker(ds, '', true, { reattachLiveBackend: true, memoryNoticeAudience: 'owner-only' });
    expect(accepted, 'a proven live backing must admit an observation worker while old input stays fenced').toBe(true);
    expect(spawned).toHaveBeenCalledTimes(1);
    expect(record(ds).pending).toEqual(before.pending);
    expect(record(ds).inFlight.map(x => [x.id, x.payload])).toEqual(before.inFlight.map(x => [x.id, x.payload]));
    expect(record(ds).token).toBe(before.token);
    expect(record(ds).workerGeneration).toBe(1);
    const worker = ds.worker!;
    worker.emit('message', { type: 'worker_ipc_ready' });
    await vi.advanceTimersByTimeAsync(0);
    const init = (worker as any).sent.mock.calls.map((call: any[]) => call[0]).find((msg: any) => msg.type === 'init');
    expect(init).toBeDefined();
    expect(init.prompt).toBe(''); expect(init.turnId).toBeUndefined();
    expect(init.executionCapacityObservation.identity).toEqual(cliIdentity);
    expect(init.startupCommands).toBeUndefined(); expect(init.initialNativeRename).toBeUndefined();
    let sequence = 0;
    const send = async (message: Record<string, unknown>, scope = {}) => {
      sequence++;
      worker.emit('message', { ...message, sessionContract: { version: 2, session: controller.ref,
        producer: init.sessionContract.worker, sequence, eventId: `${init.sessionContract.worker.workerId}:${sequence}`,
        scope, ...(typeof message.bindingId === 'string' ? { bindingId: message.bindingId } : {}) } });
      await vi.advanceTimersByTimeAsync(0);
    };
    await send({ type: 'runtime_binding_started', bindingId: 'observer-runtime' });
    const db = failFirstCommit ? openDatabaseSyncOrThrow(join(dataDir, 'session-stores', APP, 'sessions.db')) : undefined;
    db?.exec(`CREATE TRIGGER fail_observer_capacity BEFORE UPDATE ON execution_capacity_records
      WHEN NEW.session_id = '${ds.session.sessionId}' AND json_extract(NEW.row, '$.workerGeneration') = 2
      BEGIN SELECT RAISE(ABORT, 'injected observer capacity failure'); END;`);
    await send({ type: 'runtime_binding', bindingId: 'observer-runtime', identity: cliIdentity });
    if (db) {
      expect(record(ds).phase).toBe('reconciliation_required');
      expect(controller.store.runtime(controller.ref)?.identity).toEqual(cliIdentity);
      expect(controller.store.runtime(controller.ref)?.phase).toBe('starting');
      const earlyRuntime = controller.currentRuntime()!;
      await send({ type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: input.turnId, status: 'completed' },
        { runtime: earlyRuntime, execution });
      await send({ type: 'screen_update', content: '', status: 'idle', backgroundTasks: 0 }, { runtime: earlyRuntime });
      expect(controller.store.execution(controller.ref, execution.executionId)?.phase).toBe('succeeded');
      expect(record(ds).inFlight).toHaveLength(5);
      db.exec('DROP TRIGGER fail_observer_capacity'); db.close();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(record(ds).phase).toBe('executing');
    expect(record(ds).workerGeneration).toBe(2);
    expect(record(ds).inFlight).toEqual(before.inFlight.slice(failFirstCommit ? 1 : 0).map(input => ({ ...input, generation: 2 })));
    expect((worker as any).sent.mock.calls.map((call: any[]) => call[0]).some((msg: any) => msg.type === 'message')).toBe(false);
    const runtime = controller.currentRuntime()!;
    resumeExecutionCapacityQueue();
    const waiting = make(2);
    expect(forkWorker(waiting, 'next queued input', 'turn-next')).toBe(true);
    expect(record(waiting).phase).toBe('waiting_for_capacity');
    expect(waiting.worker).toBeNull();
    for (let i = 0; i < originals.length; i++) {
      const original = originals[i];
      await send({ type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: original.input.turnId, status: 'completed' },
        { runtime, execution: original.execution });
      expect(record(ds).inFlight).toHaveLength(originals.length - i - 1);
      expect(record(ds).token).toBe(before.token);
      await send({ type: 'screen_update', content: '', status: 'idle', backgroundTasks: 0 }, { runtime });
      if (i < originals.length - 1) {
        expect(record(ds).token).toBe(before.token);
        expect(waiting.worker).toBeNull();
      }
    }
    expect(record(ds).token).toBeUndefined();
    expect(waiting.worker).not.toBeNull();
    expect(spawned).toHaveBeenCalledTimes(2);
    expect(record(waiting).pending).toHaveLength(0);
  });
});


function primedLoss() {
    configure({ enabled: true, totalPerBot: 1 });
    const ds = make(40);
    ds.hasHistory = true;
    ds.session.backendType = 'tmux';
    ds.session.cliId = 'claude-code';
    ds.session.cliSessionId = ds.session.sessionId;
    ds.workerGeneration = ds.session.workerGeneration = 1;
    ds.session.persistentBackendTarget = { backendType: 'tmux', sessionName: `bmx-${ds.session.sessionId.slice(0, 8)}`, socketName: 'private-observer-fixture' };
    store.updateSession(ds.session);
    ds.session.creatorBirth = store.freezeLegacySessionCreatorBirth(ds.session.sessionId);
    const input = { id: 'original', kind: 'fork' as const, turnId: 'turn-original', admittedAt: 1000, state: 'prepared' as const, payload: { content: 'original input must not be resent' } };
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, request: input,
      policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1 }), bootId: 'old-daemon' });
    if (grant.kind !== 'dispatch') throw new Error('fixture admission failed');
    const identity = { pid: 99999998, procStart: 'private-fixture-old-birth', ownerEpoch: grant.ownerEpoch };
    capacity.markExecutionCapacitySpawn(APP, ds.session.sessionId, grant.token, 1, grant.ownerEpoch);
    capacity.bindExecutionCapacityWorker(APP, ds.session.sessionId, grant.token, 1, identity, grant.ownerEpoch);
    capacity.markExecutionCapacityDispatch(APP, ds.session.sessionId, grant.token, input.id, 1, identity);
    capacity.observeExecutionCapacityInput(APP, ds.session.sessionId, input.turnId, 1, undefined, grant.ownerEpoch);
    const controller = controllerForSession(ds, true)!;
    const oldWorker = controller.bindWorker(1).worker;
    controller.store.apply(controller.ref, { type: 'worker_online', worker: oldWorker });
    controller.reserveBinding('old-runtime', oldWorker);
    const cliIdentity: RuntimeIdentity = { backend: 'tmux', proof: 'process_start',
      physicalId: `${process.pid}:${readProcessStartIdentity(process.pid)}`, nativeSessionId: ds.session.sessionId };
    const originalRuntime = controller.bindRuntime('old-runtime', oldWorker, cliIdentity).ref;
    const execution = controller.admitInput(input.turnId);
    controller.store.bindQueuedExecution(controller.ref, execution, originalRuntime);
    controller.store.apply(controller.ref, { type: 'execution_phase', execution, runtime: originalRuntime, phase: 'accepted' });

    reconcileExecutionCapacityBeforeRestore(store.listSessions());
    return { ds, controller, oldWorker, originalRuntime, cliIdentity, execution };
}

describe('observer loss rollback projection', () => {
  it('restores database and live projection when native process-start proof disappears during loss', () => {
    const { ds, controller } = primedLoss();
    controller.refresh();
    const before = controller.store.snapshot(controller.ref);
    const projection = { revision: ds.session.sessionContractRevision, lifecycle: ds.session.sessionLifecycle,
      status: ds.session.status, workerReady: ds.workerReady, cliReady: ds.cliReady };
    const capacityBefore = record(ds);
    let nativeChecks = 0;
    expect(() => reconcileExecutionCapacityObserverWorkerLoss({ botId: APP, sessionId: ds.session.sessionId,
      bootId: record(ds).bootId!, controller, probe: {
        start: pid => pid === process.pid ? (++nativeChecks === 1 ? readProcessStartIdentity(process.pid) : undefined) : undefined,
        exists: pid => pid === process.pid,
      } })).toThrow('execution capacity observer loss proof changed');
    expect(nativeChecks).toBe(2);
    expect(controller.store.snapshot(controller.ref)).toEqual(before);
    expect({ revision: ds.session.sessionContractRevision, lifecycle: ds.session.sessionLifecycle,
      status: ds.session.status, workerReady: ds.workerReady, cliReady: ds.cliReady }).toEqual(projection);
    expect(record(ds)).toEqual(capacityBefore);
    expect(spawned).not.toHaveBeenCalled();
  });
});

describe('fresh lifecycle rejection reaches the actual observer wrapper', () => {
  it('does not attach an already unresolved cached-active session after durable row close', () => {
    const { ds, controller, oldWorker } = primedLoss();
    controller.workerLost(oldWorker);
    const before = controller.store.snapshot(controller.ref);
    const db = openDatabaseSyncOrThrow(join(dataDir, 'session-stores', APP, 'sessions.db'));
    db.prepare("UPDATE sessions SET row=json_set(row, '$.status', 'closed') WHERE session_id=?").run(ds.session.sessionId);
    db.close();
    expect(store.getOwnedSession(ds.session.sessionId)?.status).toBe('active');
    expect(store.getSessionFresh(ds.session.sessionId)?.status).toBe('closed');
    let accepted: boolean | undefined;
    try { accepted = forkWorker(ds, '', true, { reattachLiveBackend: true, memoryNoticeAudience: 'owner-only' }); }
    catch { /* rejecting a stale restore is allowed; creating a worker is not */ }
    expect(accepted).not.toBe(true);
    expect(spawned).not.toHaveBeenCalled();
    expect(controller.store.snapshot(controller.ref)).toEqual(before);
    expect(store.getSessionFresh(ds.session.sessionId)?.status).toBe('closed');
  });
});
