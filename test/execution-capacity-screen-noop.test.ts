import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import { ExecutionCapacitySqlMeter } from './helpers/execution-capacity-sql-meter.js';

let dataDir: string;
import { registerBot } from '../src/bot-registry.js';
import * as sqlite from '../src/services/sqlite-compat.js';
import * as store from '../src/services/session-store.js';
import * as capacity from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';

const APP = 'screen_noop_adversarial';
const POLICY = resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 });
const open = sqlite.openDatabaseSyncOrThrow;
let meter: ExecutionCapacitySqlMeter, native: sqlite.DatabaseSyncLike;
let sequence = 0;
let previousDataDir: string | undefined;
function row(label: string): Session {
  const n = ++sequence;
  const r = store.createSession(`oc_screen_${n}`, `om_root_${n}`, label, 'group', 'thread');
  r.larkAppId = APP; r.creatorOpenId = 'ou_screen_owner'; store.updateSession(r); return r;
}
function request(id: string, content = `exact synthetic input ${id}`): capacity.CapacityRequest {
  return { id, turnId: id, kind: 'input', payload: { content }, state: 'prepared', admittedAt: Date.now() };
}
function admit(r: Session, id: string, content?: string) {
  return capacity.admitExecutionCapacity({ botId: APP, sessionId: r.sessionId, request: request(id, content), policy: POLICY, bootId: 'boot-first' });
}
function fixture(opts: { background?: number; prepared?: boolean; historical?: number } = {}) {
  for (let n = 0; n < (opts.historical ?? 0); n++) { const r = row(`history-${n}`); r.status = 'closed'; store.updateSession(r); }
  const a = row('active'), b = row('older-waiter'), c = row('younger-waiter');
  const grant = admit(a, 'active'); if (grant.kind !== 'dispatch') throw Error('fixture admission failed');
  if (opts.prepared) capacity.markExecutionCapacitySpawn(APP, a.sessionId, grant.token, 7, grant.ownerEpoch);
  else {
    capacity.markExecutionCapacityDispatch(APP, a.sessionId, grant.token, 'active', 7, { ownerEpoch: grant.ownerEpoch });
    capacity.observeExecutionCapacityInput(APP, a.sessionId, 'active', 7, undefined, grant.ownerEpoch);
  }
  expect(admit(b, 'older').kind).toBe('waiting'); expect(admit(c, 'younger').kind).toBe('waiting');
  capacity.observeExecutionCapacityScreen(APP, a.sessionId, 7, 'working', opts.background ?? 0, { ownerEpoch: grant.ownerEpoch });
  return { a, b, c, grant };
}
function ledger() { return JSON.parse((native.prepare('SELECT value FROM executing_session_capacity WHERE id=1').get() as any).value); }
function durableRow(r: Session) { return JSON.parse((native.prepare('SELECT row FROM sessions WHERE session_id=?').get(r.sessionId) as any).row); }
function snapshot() {
  return { ledger: ledger(), rows: (native.prepare('SELECT session_id,row FROM sessions ORDER BY session_id').all() as any[]).map(r => [r.session_id, r.row]) };
}
function record(r: Session) { return ledger().records[r.sessionId]; }
function observe(f: ReturnType<typeof fixture>, status = 'working', background = 0, options = {}) {
  return capacity.observeExecutionCapacityScreen(APP, f.a.sessionId, 7, status, background, { ownerEpoch: f.grant.ownerEpoch, ...options });
}
function dequeue() { return capacity.dequeueExecutionCapacity({ botId: APP, policy: POLICY, bootId: 'boot-first', now: Date.now(), allowed: () => true, registered: () => true, canSendFollowup: () => true }); }
function staleProjection(r: Session) {
  const value = durableRow(r); value.executionCapacity.reason = 'stale-projection';
  native.prepare('UPDATE sessions SET row=? WHERE session_id=?').run(JSON.stringify(value), r.sessionId);
}
function evidence(label: string, value: unknown) {
  if (!process.env.CAPACITY_SCREEN_EVIDENCE) return;
  mkdirSync(process.env.CAPACITY_SCREEN_EVIDENCE, { recursive: true });
  writeFileSync(join(process.env.CAPACITY_SCREEN_EVIDENCE, `${label}.json`), JSON.stringify({ fakeNow: Date.now(), value }, null, 2));
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(Date.parse('2026-12-10T12:00:00Z'));
  previousDataDir = process.env.SESSION_DATA_DIR;
  dataDir = mkdtempSync(join(process.env.__TEST_DATA_DIR_FENCE!, 'capacity-screen-noop-')); process.env.SESSION_DATA_DIR = dataDir; sequence = 0;
  meter = new ExecutionCapacitySqlMeter();
  vi.spyOn(sqlite, 'openDatabaseSyncOrThrow').mockImplementation((...args) => {
    const db = open(...args); return basename(args[0]) === 'sessions.db' ? meter.wrap(db) : db;
  });
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex' });
  store.init(APP, { occupancy: { bootId: 'screen-test-owner', pid: process.pid } });
  row('bootstrap'); native = open(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
});
afterEach(() => {
  meter.current = undefined; store.__testOnly_setBeforeRowPersist(undefined);
  native?.close(); meter.closeRemaining(); vi.restoreAllMocks(); vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR; else process.env.SESSION_DATA_DIR = previousDataDir;
});

describe('screen capacity no-op: real SQLite authority and interleavings', () => {
  it('repeated working/analyzing frames avoid all-session scans without changing any durable byte', () => {
    const f = fixture({ background: 2, historical: 48 }), before = snapshot();
    meter.begin('identical-active-frames');
    for (let n = 0; n < 30; n++) { vi.advanceTimersByTime(1000); expect(observe(f, n % 2 ? 'analyzing' : 'working', 2)).toBe(false); }
    const sql = meter.end();
    expect(snapshot()).toEqual(before); expect(sql.counts.fullSessionScans).toBe(0);
    expect(sql.counts.capacityUpserts).toBe(0); expect(sql.counts.sessionUpdates).toBe(0);
    expect(sql.counts.begins).toBe(30); expect(sql.counts.commits).toBe(30);
    evidence('identical-active-frames', sql);
  });
  it('repairs a stale persisted projection even when the observed working tuple is unchanged', () => {
    const f = fixture({ background: 1 }), old = record(f.a); staleProjection(f.a);
    meter.begin('projection-repair'); expect(observe(f, 'working', 1)).toBe(false); const sql = meter.end();
    expect(durableRow(f.a).executionCapacity).toEqual(f.a.executionCapacity);
    expect(durableRow(f.a).executionCapacity.reason).toBeUndefined(); expect(record(f.a)).toEqual(old);
    expect(sql.counts.fullSessionScans).toBe(1); expect(sql.counts.sessionUpdates).toBe(1);
    evidence('projection-repair', sql);
  });
  it('terminal invalidates a prior zero-background observation; subsequent same-status and idle frames preserve FIFO and pending-input gate', () => {
    const f = fixture(); expect(capacity.settleExecutionCapacityTurn(APP, f.a.sessionId, 'active', 7, undefined, f.grant.ownerEpoch)).toBe(true);
    expect(record(f.a).backgroundTasks).toBeUndefined(); expect(dequeue()).toBeUndefined();
    meter.begin('post-terminal-working'); expect(observe(f)).toBe(false); const sql = meter.end();
    expect(sql.counts.capacityUpserts).toBe(1); expect(record(f.a).backgroundTasks).toBe(0); expect(record(f.a).token).toBe(f.grant.token);
    expect(observe(f, 'idle', 0, { inputsPending: true })).toBe(false); expect(dequeue()).toBeUndefined();
    expect(observe(f, 'idle', 0)).toBe(true); const next = dequeue(); expect(next?.request.turnId).toBe('older');
    expect(record(f.c).pending.map((i: any) => i.id)).toEqual(['younger']);
    expect(record(f.a).history.filter((i: any) => i.id === 'active')).toHaveLength(1);
    evidence('post-terminal-working', sql);
  });
  it('an idle frame must run when sawWorking/background already match, while prepared nonempty inputs remain held', () => {
    const f = fixture({ prepared: true }); expect(observe(f, 'idle', 0, { mainSettled: true })).toBe(false);
    expect(record(f.a).inFlight[0].state).toBe('prepared'); expect(record(f.a).token).toBe(f.grant.token);
    capacity.markExecutionCapacityDispatch(APP, f.a.sessionId, f.grant.token, 'active', 7, { ownerEpoch: f.grant.ownerEpoch });
    expect(observe(f, 'idle', 0, { mainSettled: true })).toBe(true);
    expect(record(f.a).inFlight).toEqual([]); expect(dequeue()?.sessionId).toBe(f.b.sessionId);
  });
  it('first working observation is not skipped before mainSettled idle can settle the dispatched input', () => {
    const f = fixture(); store.mutateExecutionCapacity(APP, state => { state.records[f.a.sessionId].sawWorking = false; });
    expect(observe(f)).toBe(false); expect(record(f.a).sawWorking).toBe(true);
    expect(observe(f, 'idle', 0, { mainSettled: true })).toBe(true); expect(record(f.a).token).toBeUndefined();
  });
  it('human pause/teardown and a new generation cannot revive the old owner through a cached identical frame', () => {
    const f = fixture({ background: 1 });
    const receipt = capacity.executionCapacityRecoveryReceipt(record(f.a), durableRow(f.a), 'fixture-backing');
    expect(capacity.releaseExecutionCapacityAfterTeardown(APP, f.a.sessionId, 7, f.grant.token, receipt)).toBe(true);
    f.a.suspendedColdResume = true; store.updateSession(f.a); const paused = snapshot();
    expect(observe(f, 'working', 1)).toBe(false); expect(snapshot()).toEqual(paused); expect(durableRow(f.a).suspendedColdResume).toBe(true);
    // Explicit resume creates a new owner on the SAME session, deliberately
    // sharing the previous owner's visible tuple but not its authority.
    expect(capacity.cancelWaitingExecutionCapacity(APP, f.b.sessionId)).toBe(true);
    expect(capacity.cancelWaitingExecutionCapacity(APP, f.c.sessionId)).toBe(true);
    f.a.suspendedColdResume = false; store.updateSession(f.a);
    const next = admit(f.a, 'resumed'); if (next.kind !== 'dispatch') throw Error('resume fixture admission failed');
    capacity.markExecutionCapacityDispatch(APP, f.a.sessionId, next.token, next.request.id, 8, { ownerEpoch: next.ownerEpoch });
    capacity.observeExecutionCapacityScreen(APP, f.a.sessionId, 8, 'working', 1, { ownerEpoch: next.ownerEpoch });
    const before = snapshot();
    expect(observe(f, 'working', 1)).toBe(false);
    expect(capacity.observeExecutionCapacityScreen(APP, f.a.sessionId, 7, 'idle', 0, { mainSettled: true, ownerEpoch: f.grant.ownerEpoch })).toBe(false);
    expect(capacity.observeExecutionCapacityScreen(APP, f.a.sessionId, 8, 'idle', 0, { mainSettled: true, ownerEpoch: f.grant.ownerEpoch })).toBe(false);
    expect(snapshot()).toEqual(before); expect(record(f.a).workerGeneration).toBe(8); expect(record(f.a).token).toBe(next.token);
    expect(record(f.a).inFlight[0].turnId).toBe('resumed');
  });
  it('recovery rotates owner epoch and rejects old/missing epoch while same-state frames preserve the fenced obligation', () => {
    const f = fixture({ background: 1 });
    const receipt = capacity.executionCapacityRecoveryReceipt(record(f.a), durableRow(f.a), 'fixture-backing');
    const fence = capacity.beginExecutionCapacityRecovery(APP, f.a.sessionId, receipt, 'boot-second')!; expect(fence.ownerEpoch).not.toBe(f.grant.ownerEpoch);
    const before = snapshot();
    expect(observe(f, 'working', 1)).toBe(false);
    expect(capacity.observeExecutionCapacityScreen(APP, f.a.sessionId, 7, 'idle', 0, { mainSettled: true })).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(capacity.observeExecutionCapacityScreen(APP, f.a.sessionId, 7, 'working', 1, { ownerEpoch: fence.ownerEpoch })).toBe(false);
    expect(snapshot()).toEqual(before); expect(record(f.a).phase).toBe('reconciliation_required');
  });
  it('failed ledger commit after projection repair rolls back SQLite and cache; a reopened retry repairs exactly once', () => {
    const f = fixture({ background: 1 }); staleProjection(f.a); const before = snapshot(), cached = structuredClone(f.a.executionCapacity);
    native.exec("CREATE TRIGGER screen_ledger_fault BEFORE UPDATE ON executing_session_capacity BEGIN SELECT RAISE(ABORT, 'screen-commit-fault'); END");
    meter.begin('failed-ledger'); expect(() => observe(f, 'working', 2)).toThrow(/screen-commit-fault/); const sql = meter.end();
    expect(sql.counts.sessionUpdates).toBe(1); expect(sql.counts.rollbacks).toBe(1); expect(snapshot()).toEqual(before); expect(f.a.executionCapacity).toEqual(cached);
    native.exec('DROP TRIGGER screen_ledger_fault'); store.init(APP, { occupancy: { bootId: 'screen-test-owner', pid: process.pid } });
    expect(observe(f, 'working', 2)).toBe(false); expect(record(f.a).backgroundTasks).toBe(2);
    expect(record(f.a).revision).toBe(before.ledger.records[f.a.sessionId].revision + 1);
    expect(durableRow(f.a).executionCapacity.reason).toBeUndefined(); expect(store.getOwnedSession(f.a.sessionId)?.executionCapacity).toEqual(durableRow(f.a).executionCapacity);
    const after = snapshot(); observe(f, 'analyzing', 2); expect(snapshot()).toEqual(after); evidence('failed-ledger', sql);
  });
  it('housekeeping terminal/screen/dequeue share the in-transaction state and roll back together before successful retry', () => {
    const f = fixture(), before = snapshot(), cachedA = structuredClone(f.a.executionCapacity), cachedB = structuredClone(f.b.executionCapacity);
    const transact = () => store.runExecutionCapacityHousekeeping(APP, () => {
      expect(capacity.settleExecutionCapacityTurn(APP, f.a.sessionId, 'active', 7, undefined, f.grant.ownerEpoch)).toBe(true);
      expect(observe(f, 'working', 1)).toBe(false);
      expect(store.readExecutionCapacityState(APP)!.records[f.a.sessionId].backgroundTasks).toBe(1);
      expect(observe(f, 'analyzing', 1)).toBe(false);
      expect(observe(f, 'idle', 1)).toBe(false); expect(dequeue()).toBeUndefined();
      expect(observe(f, 'idle', 0)).toBe(true); return dequeue();
    });
    native.exec("CREATE TRIGGER screen_batch_fault BEFORE UPDATE ON executing_session_capacity BEGIN SELECT RAISE(ABORT, 'screen-batch-fault'); END");
    expect(() => transact()).toThrow(/screen-batch-fault/); expect(snapshot()).toEqual(before);
    expect(f.a.executionCapacity).toEqual(cachedA); expect(f.b.executionCapacity).toEqual(cachedB);
    native.exec('DROP TRIGGER screen_batch_fault'); meter.begin('batch-retry'); expect(transact()?.request.turnId).toBe('older'); const sql = meter.end();
    expect(sql.counts.begins).toBe(1); expect(sql.counts.fullSessionScans).toBe(1); expect(sql.counts.capacityUpserts).toBe(1);
    expect(record(f.a).token).toBeUndefined(); expect(record(f.a).history).toHaveLength(1); expect(record(f.b).token).toBeTruthy(); expect(record(f.c).pending).toHaveLength(1); evidence('batch-retry', sql);
  });
  it('no-op observations still reject displaced receiver occupancy and invalid CAS revision', () => {
    const f = fixture({ background: 1 }), before = snapshot();
    native.prepare('UPDATE occupancy SET boot_id=? WHERE scope=?').run('foreign-boot', 'bot');
    expect(() => observe(f, 'working', 1)).toThrow(/occupancy displaced/); expect(snapshot()).toEqual(before);
    native.prepare('UPDATE occupancy SET boot_id=? WHERE scope=?').run('screen-test-owner', 'bot');
    const invalid = ledger(); invalid.records[f.a.sessionId].revision = -1;
    native.prepare('UPDATE executing_session_capacity SET value=? WHERE id=1').run(JSON.stringify(invalid));
    expect(() => observe(f, 'working', 1)).toThrow(/CAS revision/);
  });
});
