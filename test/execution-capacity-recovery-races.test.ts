import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import type { CapacityRequest, ExecutionCapacityRecord } from '../src/services/execution-capacity.js';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const ports = vi.hoisted(() => ({ spawn: vi.fn(), probe: vi.fn() }));
// Only external process creation/backing-probe ports are replaced. Admission,
// restore, journal transactions, dequeue and projection publication remain real.
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(), spawnWorker: (...args: unknown[]) => ports.spawn(...args),
}));
vi.mock('../src/core/persistent-backend.js', async original => ({
  ...await original<typeof import('../src/core/persistent-backend.js')>(), probePersistentBackendTarget: (...args: unknown[]) => ports.probe(...args),
}));
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import * as capacity from '../src/services/execution-capacity.js';
import * as pool from '../src/core/worker-pool.js';
import { sessionWorkerProcessRuntime, inspectRecordedSessionWorker, readWorkerProcessStart } from '../src/core/session-worker-identity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { spawnSyncTsScript, spawnNodeTsScript } from './helpers/ts-runner.js';

const APP = 'recovery_restore_two_connections';
const childScript = fileURLToPath(new URL('./helpers/execution-capacity-race-child.ts', import.meta.url));
const policy = resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 60000 });
const owned: ChildProcess[] = [];
function state() { return store.readExecutionCapacityState(APP)!; }
function record(s: Session) { return state().records[s.sessionId]; }
function held() { return Object.values(state().records).filter(r => r.token !== undefined); }
function row(n: number): Session {
  const s = store.createSession(`oc_recovery_${n}`, `om_recovery_root_${n}`, `recovery-${n}`, 'group', 'thread');
  s.larkAppId = APP; s.creatorOpenId = 'ou_recovery_original'; store.updateSession(s);
  s.creatorBirth = store.freezeLegacySessionCreatorBirth(s.sessionId);
  return s;
}
function request(id: string): CapacityRequest {
  return { id, kind: 'fork', turnId: `turn-${id}`, admittedAt: Date.now(), state: 'prepared',
    payload: { content: `exact content ${id}\nkeep original`, codexAppInput: {
      text: `exact structured input ${id}`, clientUserMessageId: `original-${id}`,
      localImages: [{ path: 'fixture/original.png', detail: 'original' }],
    } } };
}
function admit(s: Session, id: string) {
  return capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: request(id), policy, bootId: 'old-owned-fixture-boot' });
}
function fixture(generation?: number) {
  const s = row(1), waiter = row(2);
  const grant = admit(s, 'head'); expect(grant.kind).toBe('dispatch');
  if (grant.kind !== 'dispatch') throw new Error('fixture reservation rejected');
  expect(admit(s, 'tail').kind).toBe('waiting');
  expect(admit(waiter, 'waiter').kind).toBe('waiting');
  // Seed an old generation only: there was still no spawn or attempted input.
  store.mutateExecutionCapacity(APP, journal => { journal.records[s.sessionId].workerGeneration = generation; });
  const before = record(s);
  expect(before.spawnAttempted).not.toBe(true); expect(before.phase).toBe('reserved');
  expect(before.inFlight.map(i => i.state)).toEqual(['prepared']); expect(held()).toHaveLength(1);
  return { s, waiter, token: grant.token, before };
}
function dequeue() {
  return capacity.dequeueExecutionCapacity({ botId: APP, policy, bootId: 'restore-fixture-boot', now: Date.now(),
    allowed: () => true, registered: () => true, canSendFollowup: () => true });
}
function otherConnection(f: ReturnType<typeof fixture>, mode: 'spawn' | 'attempted' | 'submitted' | 'read', generation = 7) {
  const args = { mode, botId: APP, sessionId: f.s.sessionId, token: f.token, requestId: 'head', turnId: 'turn-head', generation };
  const started = performance.now();
  const child = spawnSyncTsScript(childScript, [JSON.stringify(args)], {
    cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dataDir }, encoding: 'utf8', timeout: 10000,
  });
  expect(child.error, String(child.stderr)).toBeUndefined(); expect(child.status, String(child.stderr)).toBe(0);
  const line = String(child.stdout).split('\n').find(s => s.startsWith('CAPACITY_STORE_COMMITTED '));
  expect(line, String(child.stdout)).toBeDefined();
  const ack = JSON.parse(line!.slice('CAPACITY_STORE_COMMITTED '.length));
  const file = realpathSync(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
  const stat = statSync(file);
  expect(ack.pid).not.toBe(process.pid); expect(ack.file).toBe(file);
  expect([ack.dev, ack.ino]).toEqual([stat.dev, stat.ino]);
  expect(ack.before.token).toBe(f.token); expect(ack.after.token).toBe(f.token);
  // R's original connection now sees O's committed write, without reinitializing
  // R's singleton, sleeping, retries or a hook inside BEGIN IMMEDIATE.
  expect(record(f.s)).toEqual(ack.after);
  console.log('RECOVERY_CHILD_ACK', JSON.stringify({ ...ack, durationMs: performance.now() - started, status: child.status }));
  return ack.after as ExecutionCapacityRecord;
}
function restore() { pool.reconcileExecutionCapacityBeforeRestore(store.listSessions()); }
function assertRetained(f: ReturnType<typeof fixture>, advanced: ExecutionCapacityRecord, id: string) {
  const after = record(f.s);
  const next = dequeue();
  console.log('RECOVERY_RESULT', JSON.stringify({ id, before: f.before, advanced, after, next: next ?? null,
    heldAfter: held().length, waiter: record(f.waiter), nativeSpawns: ports.spawn.mock.calls.length }));
  expect.soft(after.token, `${id}: stale absence must retain exact T`).toBe(f.token);
  expect.soft(after.inFlight, `${id}: no replay/archive of advanced head`).toEqual(advanced.inFlight);
  expect.soft(after.pending).toEqual(advanced.pending); expect.soft(after.history).toEqual(advanced.history);
  expect.soft(after.spawnAttempted).toBe(advanced.spawnAttempted);
  expect.soft(after.workerGeneration).toBe(advanced.workerGeneration);
  expect.soft(after.workerPid).toBe(advanced.workerPid); expect.soft(after.workerProcStart).toBe(advanced.workerProcStart);
  expect.soft(store.getOwnedSession(f.s.sessionId)!.executionCapacity?.token, `${id}: committed projection must retain T`).toBe(f.token);
  expect.soft(next, `${id}: cap=1 must not yield a second permit`).toBeUndefined();
  expect.soft(held()).toHaveLength(1); expect.soft(record(f.waiter).token).toBeUndefined();
  expect.soft(record(f.waiter).pending).toEqual([request('waiter')]);
  expect.soft(ports.spawn).not.toHaveBeenCalled();
}
async function liveChild() {
  const c = spawnNodeTsScript(childScript, [JSON.stringify({ mode: 'hold' })], {
    cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  owned.push(c);
  const alive = await new Promise<{ pid: number; procStart: string }>((resolve, reject) => {
    c.once('error', reject); c.once('exit', (code, signal) => reject(new Error(`owned child exited before ACK: ${code}/${signal}`)));
    c.on('message', (message: any) => { if (message.type === 'capacity-owned-alive') resolve(message); });
  });
  expect(alive.pid).toBe(c.pid); expect(alive.procStart).toBe(readWorkerProcessStart(c.pid));
  expect(alive.procStart).toBeTruthy(); return { c, ...alive };
}
async function joinChild(c: ChildProcess) {
  if (c.exitCode === null && c.signalCode === null) await new Promise<void>(resolve => { c.once('exit', () => resolve()); c.kill('SIGTERM'); });
  console.log('RECOVERY_OWNED_CHILD_JOINED', JSON.stringify({ pid: c.pid, spawnfile: c.spawnfile, spawnargs: c.spawnargs, exitCode: c.exitCode, signalCode: c.signalCode }));
}
function backing(s: Session) {
  s.backendType = 'tmux';
  s.persistentBackendTarget = { backendType: 'tmux', sessionName: `botmux-${s.sessionId}`, socketName: 'recovery-fixture-only' };
  store.updateSession(s); return s.persistentBackendTarget;
}
function dispatch(f: ReturnType<typeof fixture>, worker: { pid: number; procStart: string }, submitted = false) {
  capacity.markExecutionCapacitySpawn(APP, f.s.sessionId, f.token, 7);
  capacity.markExecutionCapacityDispatch(APP, f.s.sessionId, f.token, 'head', 7, worker);
  if (submitted) capacity.observeExecutionCapacityInput(APP, f.s.sessionId, 'turn-head', 7);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(1000);
  mkdirSync(process.env.SESSION_DATA_DIR!, { recursive: true });
  dataDir = mkdtempSync(join(process.env.SESSION_DATA_DIR!, 'recovery-race-'));
  ports.spawn.mockReset(); ports.spawn.mockImplementation(() => { throw new Error('unexpected native spawn'); });
  ports.probe.mockReset(); ports.probe.mockReturnValue('unknown');
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex', executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 1 } });
  store.init(APP); pool.setActiveSessionsRegistry(new Map());
  pool.initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_recovery_fixture', getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {} });
});
afterEach(async () => {
  // Optional solely to let the identical unarmed controls run on a carrier-free
  // baseline. Race test bodies below require the hook to exist and execute once.
  pool.__testOnly_setExecutionCapacityRestoreSnapshotHook?.(undefined);
  await Promise.all(owned.splice(0).map(joinChild)); vi.restoreAllMocks();
  pool.setActiveSessionsRegistry(undefined);
  pool.initWorkerPool({ sessionReply: async () => 'om_recovery_fixture', getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {} });
  vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});

describe('RECOVERY native restore stale-proof cross-connection ordering', () => {
  for (const generation of [undefined, 7]) for (const mode of ['spawn', 'attempted', 'submitted'] as const) {
    const id = `snapshot-${mode}-g${generation ?? 'undefined'}`;
    it(`${id}: O commits same-token advancement after R snapshot/proof, before R reconciliation`, () => {
      const f = fixture(generation); const order: string[] = []; let advanced: ExecutionCapacityRecord | undefined;
      pool.__testOnly_setExecutionCapacityRestoreSnapshotHook(snapshot => {
        if (snapshot.sessionId !== f.s.sessionId) return;
        order.push('R:snapshot-absent');
        expect(Object.isFrozen(snapshot)).toBe(true); expect(snapshot.token).toBe(f.token);
        expect(snapshot.workerGeneration).toBe(generation); expect(snapshot.proof).toBe('absent');
        expect(snapshot.spawnAttempted).not.toBe(true);
        advanced = otherConnection(f, mode); order.push('O:committed');
        expect(advanced.workerGeneration).toBe(7);
        expect(advanced.inFlight[0].state).toBe(mode === 'spawn' ? 'prepared' : mode);
        if (mode === 'spawn') expect(advanced.spawnAttempted).toBe(true);
      });
      restore(); order.push('R:reconciled');
      expect(order).toEqual(['R:snapshot-absent', 'O:committed', 'R:reconciled']);
      console.log('RECOVERY_ORDER', JSON.stringify({ id, order, readerPid: process.pid }));
      expect(advanced).toBeDefined(); assertRetained(f, advanced!, id);
    });
  }
  for (const generation of [undefined, 7]) {
    it(`teardown-g${generation ?? 'undefined'}: stale optional generation must not cancel another connection's same-token dispatch`, () => {
      const f = fixture(generation), snapshot = record(f.s);
      const advanced = otherConnection(f, 'submitted');
      const released = capacity.releaseExecutionCapacityAfterTeardown(APP, f.s.sessionId, snapshot.workerGeneration, snapshot.token);
      expect.soft(released, 'old tuple is not an authoritative stop receipt for the advanced input').toBe(false);
      assertRetained(f, advanced, `teardown-g${generation ?? 'undefined'}`);
    });
  }
});

describe('RECOVERY positive controls (also executed with carrier absent)', () => {
  it('control-unarmed-true-absent: original head requeues exactly once before tail, identity intact', () => {
    let calls = 0;
    pool.__testOnly_setExecutionCapacityRestoreSnapshotHook?.(() => { calls++; throw new Error('disarmed callback ran'); });
    pool.__testOnly_setExecutionCapacityRestoreSnapshotHook?.(undefined);
    const f = fixture(undefined); const identity = { sessionId: f.s.sessionId, larkAppId: APP, creatorOpenId: f.s.creatorOpenId, creatorBirth: f.s.creatorBirth, rootMessageId: f.s.rootMessageId };
    otherConnection(f, 'read'); restore(); restore();
    expect(calls).toBe(0); expect(held()).toHaveLength(0);
    expect(record(f.s).pending).toEqual([...f.before.inFlight, ...f.before.pending]);
    expect(record(f.s).inFlight).toEqual([]); expect(record(f.s).history).toEqual([]);
    expect(store.getOwnedSession(f.s.sessionId)).toMatchObject(identity);
    const next = dequeue()!; expect(next.sessionId).toBe(f.s.sessionId); expect(next.request).toEqual(f.before.inFlight[0]);
    expect(next.token).not.toBe(f.token); expect(dequeue()).toBeUndefined();
    expect(record(f.s).pending).toEqual(f.before.pending); expect(record(f.waiter).token).toBeUndefined();
    expect(held()).toHaveLength(1); expect(ports.spawn).not.toHaveBeenCalled();
    console.log('RECOVERY_UNARMED_SEMANTICS', JSON.stringify({ callbackCalls: calls, head: next.request, tail: record(f.s).pending,
      history: record(f.s).history, waiterToken: record(f.waiter).token ?? null, held: held().length, tokenRotated: next.token !== f.token, sessionCount: store.listSessions().length }));
  });
  it('control-real-present: exact birth of fixture-owned Node process retains T and blocks waiter', async () => {
    const f = fixture(); const child = await liveChild(); dispatch(f, child); const advanced = record(f.s);
    restore(); expect(child.c.exitCode).toBeNull(); expect(child.c.connected).toBe(true);
    expect(ports.probe).not.toHaveBeenCalled(); assertRetained(f, advanced, 'control-real-present');
  });
  it('control-EPERM-birth-UNKNOWN: unreadable birth with existing PID and unknown backing retains T', () => {
    const f = fixture(); backing(f.s); const pid = 987654321;
    dispatch(f, { pid, procStart: 'fixture-recorded-birth' });
    vi.spyOn(sessionWorkerProcessRuntime, 'readIdentity').mockImplementation(() => undefined);
    const kill = vi.spyOn(process, 'kill').mockImplementation((probePid, signal) => {
      if (probePid !== pid || signal !== 0) throw new Error('only the synthetic existence probe is permitted');
      throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' });
    });
    expect(inspectRecordedSessionWorker({ sessionId: f.s.sessionId, pid, pidProcStart: 'fixture-recorded-birth' }).status).toBe('unverifiable');
    expect(kill).toHaveBeenCalledWith(pid, 0);
    const advanced = record(f.s); restore(); expect(ports.probe).toHaveBeenCalledWith(f.s.persistentBackendTarget);
    assertRetained(f, advanced, 'control-EPERM-birth-UNKNOWN');
  });
  it('control-unbound-intent: spawn intent already committed without bound process remains UNKNOWN', () => {
    const f = fixture(); backing(f.s); ports.probe.mockReturnValue('missing');
    const advanced = otherConnection(f, 'spawn'); restore();
    expect(ports.probe).not.toHaveBeenCalled(); assertRetained(f, advanced, 'control-unbound-intent');
  });
  for (const probe of ['exists', 'unknown'] as const) {
    it(`control-gone-backing-${probe}: gone owned Node does not imply absent persistent target`, async () => {
      const f = fixture(), child = await liveChild(); const target = backing(f.s); dispatch(f, child); await joinChild(child.c);
      const advanced = record(f.s); ports.probe.mockReturnValue(probe); restore();
      expect(ports.probe).toHaveBeenCalledWith(target); assertRetained(f, advanced, `control-gone-backing-${probe}`);
    });
  }
  for (const submitted of [false, true]) {
    it(`control-gone-missing-${submitted ? 'submitted' : 'attempted'}: real exit plus missing backing quarantines without replay and admits one waiter`, async () => {
      const f = fixture(), child = await liveChild(); const target = backing(f.s); dispatch(f, child, submitted);
      const advanced = record(f.s); await joinChild(child.c);
      expect(readWorkerProcessStart(child.pid)).toBeUndefined(); ports.probe.mockReturnValue('missing');
      restore(); restore(); expect(ports.probe).toHaveBeenCalledWith(target);
      expect(record(f.s).token).toBeUndefined(); expect(record(f.s).phase).toBe('reconciliation_required');
      expect(record(f.s).inFlight).toEqual(advanced.inFlight); expect(record(f.s).pending).toEqual(advanced.pending); expect(record(f.s).history).toEqual([]);
      const next = dequeue()!; expect(next.sessionId).toBe(f.waiter.sessionId); expect(next.request).toEqual(request('waiter'));
      expect(dequeue()).toBeUndefined(); expect(held()).toHaveLength(1); expect(ports.spawn).not.toHaveBeenCalled();
    });
  }
  it('control-same-boot-refinement: real gone worker plus UNKNOWN then fresh missing backing releases once', async () => {
    const f = fixture(), child = await liveChild(); backing(f.s); dispatch(f, child); await joinChild(child.c);
    const advanced = record(f.s); restore(); expect(record(f.s).token).toBe(f.token);
    const recoveryBoot = record(f.s).bootId;
    ports.probe.mockReturnValue('missing'); restore(); restore();
    expect(record(f.s).bootId).toBe(recoveryBoot); expect(record(f.s).token).toBeUndefined();
    expect(record(f.s).inFlight).toEqual(advanced.inFlight);
    expect(dequeue()!.sessionId).toBe(f.waiter.sessionId); expect(dequeue()).toBeUndefined(); expect(held()).toHaveLength(1);
  });
});

it('control-carrier-metadata-only: frozen primitives and callback return cannot change absent proof', () => {
  const f = fixture(); let calls = 0;
  pool.__testOnly_setExecutionCapacityRestoreSnapshotHook(snapshot => {
    if (snapshot.sessionId !== f.s.sessionId) return;
    calls++; expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.values(snapshot).every(value => value === undefined || ['string', 'number', 'boolean'].includes(typeof value))).toBe(true);
    expect(Reflect.set(snapshot, 'proof', 'live')).toBe(false);
    return 'live'; // Deliberately ignored: hook is not an injected verifier.
  });
  restore(); expect(calls).toBe(1); expect(record(f.s).token).toBeUndefined();
  expect(record(f.s).pending).toEqual([...f.before.inFlight, ...f.before.pending]); expect(ports.spawn).not.toHaveBeenCalled();
});
