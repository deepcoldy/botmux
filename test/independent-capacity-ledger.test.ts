import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import type { ChildProcess } from 'node:child_process';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import {
  admitExecutionCapacity, dequeueExecutionCapacity, markExecutionCapacityDispatch, markExecutionCapacitySpawn,
  settleExecutionCapacityTurn, observeExecutionCapacityScreen, observeExecutionCapacityInput,
  cancelWaitingExecutionCapacity, failExecutionCapacityStart, reconcileExecutionCapacity,
  releaseExecutionCapacityAfterTeardown as productionReleaseExecutionCapacityAfterTeardown,
  executionCapacityRecoveryReceipt, beginExecutionCapacityRecovery, bindExecutionCapacityWorker,
  type ExecutionCapacityRecoveryReceipt, type CapacityRequest,
} from '../src/services/execution-capacity.js';
const APP = 'independent_capacity_ledger';
// Component-only external backing fixture. Synthetic PID/start are NOT evidence
// of real worker/process absence; the admission/recovery/SQLite components stay real.
const fixtureWorker = Object.freeze({ pid: 900000001, procStart: 'component-fixture-original-start' });
function fixtureBindBacking(s: Session, token: string, ownerEpoch?: string) {
  markExecutionCapacitySpawn(APP, s.sessionId, token, 1, ownerEpoch);
  bindExecutionCapacityWorker(APP, s.sessionId, token, 1, fixtureWorker, ownerEpoch);
}
function fixtureRecoveryReceipt(s: Session, bootId: string) {
  // An existing fence owns its canonical backendKey (even the empty legacy
  // teardown key); a NEW probe must not substitute another fixture target.
  const record = state().records[s.sessionId];
  const snapshot = executionCapacityRecoveryReceipt(record, store.getOwnedSession(s.sessionId), record.recoveryFence?.backendKey ?? `component-fixture:${APP}:${s.sessionId}`);
  const receipt = beginExecutionCapacityRecovery(APP, s.sessionId, snapshot, bootId);
  if (!receipt || receipt.staleSnapshot) throw new Error('component fixture could not fence its exact original snapshot');
  console.log('R2_LEGACY_FIXTURE_FENCED', JSON.stringify({ scope: 'component-only', snapshot, receipt }));
  return Object.freeze(receipt);
}
function fixtureBackingAbsent(receipt: ExecutionCapacityRecoveryReceipt) {
  // No current-store/epoch read after the simulated backing observation.
  console.log('R2_LEGACY_FIXTURE_PROBE', JSON.stringify({ scope: 'component-only; no actual external absence claim', kind: 'backing_absent', receipt }));
  return { receipt, kind: 'backing_absent' as const };
}
// Supply the new proof argument without changing any original expect() byte.
// Only an explicit fixture registration can add it; all unregistered calls
// (including the original stale-token negative control) reach production naked.
const fixtureTeardownReceipts = new Map<string, ExecutionCapacityRecoveryReceipt>();
const fixtureTeardownKey = (botId: string, sessionId: string, generation?: number, token?: string | null) => JSON.stringify([botId, sessionId, generation, token]);
function fixtureAuthorizeTeardown(s: Session, generation: number, token: string) {
  const receipt = fixtureRecoveryReceipt(s, 'component-fixture-teardown');
  if (receipt.token !== token || receipt.workerGeneration !== generation) throw new Error('fixture teardown tuple mismatch');
  const proof = fixtureBackingAbsent(receipt); // fence/snapshot BEFORE simulated stop proof
  fixtureTeardownReceipts.set(fixtureTeardownKey(APP, s.sessionId, generation, token), proof.receipt);
}
function releaseExecutionCapacityAfterTeardown(botId: string, sessionId: string, generation?: number, token?: string | null) {
  return productionReleaseExecutionCapacityAfterTeardown(botId, sessionId, generation, token,
    fixtureTeardownReceipts.get(fixtureTeardownKey(botId, sessionId, generation, token)));
}
const policy = (extra = {}) => resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1, maxWaitMs: 10000, ...extra });
function row(i: number, creator = 'ou_origin'): Session {
  const s = store.createSession(`oc_independent_${i}`, `om_root_${i}`, `task-${i}`, 'group', 'thread');
  s.larkAppId = APP; s.creatorOpenId = creator; store.updateSession(s); return s;
}
function input(id: string, text = id, attempt?: number): CapacityRequest {
  return { id, kind: 'input', payload: { content: text }, turnId: id, dispatchAttempt: attempt, state: 'prepared', admittedAt: Date.now() };
}
function admit(s: Session, id: string, p = policy(), req = input(id)) {
  return admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: p, bootId: 'boot-old' });
}
function started(s: Session, id: string, p = policy(), req = input(id), fixtureBacking = false) {
  const a = admit(s, id, p, req);
  expect(a.kind).toBe('dispatch');
  if (a.kind !== 'dispatch') throw new Error('fixture did not dispatch');
  if (fixtureBacking) fixtureBindBacking(s, a.token, a.ownerEpoch);
  markExecutionCapacityDispatch(APP, s.sessionId, a.token, req.id, 1, fixtureBacking ? { ...fixtureWorker, ownerEpoch: a.ownerEpoch } : undefined);
  return a;
}
function state() { return store.readExecutionCapacityState(APP)!; }
function held() { return Object.values(state().records).filter(r => r.token !== undefined); }
function dequeue(p = policy(), allowed = (_r: Session, _i: CapacityRequest) => true, registered = (_id: string) => true) {
  return dequeueExecutionCapacity({ botId: APP, policy: p, bootId: 'boot-old', now: Date.now(), allowed, registered, canSendFollowup: registered });
}
function complete(s: Session, id: string, n = 0, attempt?: number) {
  settleExecutionCapacityTurn(APP, s.sessionId, id, 1, attempt);
  observeExecutionCapacityScreen(APP, s.sessionId, 1, 'idle', n);
}
let native: DatabaseSync | undefined;
beforeEach(() => {
  fixtureTeardownReceipts.clear();
  vi.useFakeTimers(); vi.setSystemTime(1000);
  dataDir = mkdtempSync(join(tmpdir(), 'independent-capacity-ledger-'));
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex' });
  store.init(APP);
});
afterEach(() => {
  fixtureTeardownReceipts.clear();
  store.__testOnly_setBeforeRowPersist(undefined);
  native?.close(); native = undefined;
  vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});
describe('independent native durable adversarial probes', () => {
  it('control - real SQLite rejects the final journal write after projection writes and rolls everything back', () => {
    const a = row(1), b = row(2);
    started(a, 'active');
    native = new DatabaseSync(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
    console.log('NATIVE_SQLITE', native.prepare('SELECT sqlite_version() AS version').get());
    const before = state();
    native.exec("CREATE TRIGGER reject_capacity_commit BEFORE UPDATE ON executing_session_capacity BEGIN SELECT RAISE(ABORT, 'independent-last-write'); END");
    expect(() => admit(b, 'waiting')).toThrow('independent-last-write');
    expect(state()).toEqual(before);
    expect(store.getSessionFresh(b.sessionId)?.executionCapacity).toBeUndefined();
    expect(store.getOwnedSession(b.sessionId)?.executionCapacity).toBeUndefined();
    native.exec('DROP TRIGGER reject_capacity_commit');
    expect(admit(b, 'waiting').kind).toBe('waiting');
    store.init(APP);
    expect(state().records[b.sessionId].pending[0].payload.content).toBe('waiting');
  });
  it('control - cancel, revocation and hot reduction interleave with a timer while startup owns the sole slot', async () => {
    const a = row(0), cancel = row(1), revoked = row(2), kept = row(3);
    const active = started(a, 'active');
    for (const [s, id] of [[cancel, 'cancel'], [revoked, 'revoke'], [kept, 'keep']] as const) expect(admit(s, id).kind).toBe('waiting');
    let p = policy(), permitted = true;
    const deliveries: string[] = [];
    const timer = setInterval(() => { const n = dequeue(p, r => permitted || r.sessionId !== revoked.sessionId); if (n) deliveries.push(n.request.turnId); }, 10);
    await vi.advanceTimersByTimeAsync(30);
    expect(deliveries).toEqual([]);
    cancelWaitingExecutionCapacity(APP, cancel.sessionId);
    permitted = false; p = policy({ totalPerBot: 1, defaultPerInitiator: 1 });
    await vi.advanceTimersByTimeAsync(30);
    expect(deliveries).toEqual([]); expect(held()).toHaveLength(1);
    complete(a, 'active', 2);
    await vi.advanceTimersByTimeAsync(30);
    expect(deliveries).toEqual([]); expect(held()[0].token).toBe(active.token);
    observeExecutionCapacityScreen(APP, a.sessionId, 1, 'idle', 0);
    await vi.advanceTimersByTimeAsync(20);
    clearInterval(timer);
    expect(deliveries).toEqual(['keep']);
    expect(state().records[cancel.sessionId].history[0].outcome).toBe('cancelled');
    expect(state().records[revoked.sessionId].history[0].payload.content).toBe('revoke');
    expect(state().records[revoked.sessionId].reason).toBe('permission_revoked');
  });
  it('control - expiry wins against a late increased limit and survives reopen with exact input', async () => {
    const a = row(1), b = row(2); started(a, 'busy');
    const req = input('late', 'read exact /fixture/picture.png');
    req.payload.codexAppInput = { text: 'picture', localImages: [{ path: '/fixture/picture.png' }] };
    expect(admit(b, req.id, policy({ maxWaitMs: 100 }), req).kind).toBe('waiting');
    await vi.advanceTimersByTimeAsync(100);
    expect(dequeue(policy({ totalPerBot: 2, defaultPerInitiator: 2, maxWaitMs: 100 }))).toBeUndefined();
    store.init(APP);
    expect(state().records[b.sessionId].reason).toBe('capacity_wait_expired');
    expect(state().records[b.sessionId].history[0].payload).toEqual(req.payload);
  });
  it('control - prepared crash requeues once; attempted before ACK is fenced even after absence proof', () => {
    const a = row(1), b = row(2); const p = policy({ totalPerBot: 2, defaultPerInitiator: 2 });
    const pre = admit(a, 'not-sent', p); expect(pre.kind).toBe('dispatch');
    started(b, 'possibly-sent', p, input('possibly-sent'), true);
    store.init(APP);
    // No spawn/IPC ever occurred for a: its structural never_spawned proof
    // remains different from b's fixture-backed ambiguous submission.
    const unsentReceipt = fixtureRecoveryReceipt(a, 'boot-new');
    reconcileExecutionCapacity(APP, a.sessionId, 'absent', 'boot-new', unsentReceipt.token, { receipt: unsentReceipt, kind: 'never_spawned' });
    const unknownReceipt = fixtureRecoveryReceipt(b, 'boot-new');
    reconcileExecutionCapacity(APP, b.sessionId, 'unknown', 'boot-new', unknownReceipt.token, { receipt: unknownReceipt, kind: 'unknown' });
    expect(held()).toHaveLength(1);
    expect(dequeue(p)?.request.turnId).toBe('not-sent');
    expect(dequeue(p)).toBeUndefined();
    expect(state().records[b.sessionId].phase).toBe('reconciliation_required');
    const absenceReceipt = fixtureRecoveryReceipt(b, 'boot-newer');
    reconcileExecutionCapacity(APP, b.sessionId, 'absent', 'boot-newer', absenceReceipt.token, fixtureBackingAbsent(absenceReceipt));
    expect(state().records[b.sessionId].token).toBeUndefined();
    expect(state().records[b.sessionId].inFlight[0].payload.content).toBe('possibly-sent');
    expect(dequeue(p)).toBeUndefined();
  });
  it('control - duplicate terminal and stale same-generation teardown token cannot release a new task', () => {
    const s = row(1), a = started(s, 'old'); complete(s, 'old');
    const b = started(s, 'new');
    expect(b.token).not.toBe(a.token);
    expect(settleExecutionCapacityTurn(APP, s.sessionId, 'old', 1)).toBe(false);
    expect(releaseExecutionCapacityAfterTeardown(APP, s.sessionId, 1, a.token)).toBe(false);
    expect(held()[0].token).toBe(b.token);
  });
  it('regression - same-boot absence proof after an unknown probe must release an ambiguous reservation', () => {
    const s = row(1); started(s, 'sent', policy(), input('sent'), true);
    const unknownReceipt = fixtureRecoveryReceipt(s, 'boot-new');
    reconcileExecutionCapacity(APP, s.sessionId, 'unknown', 'boot-new', unknownReceipt.token, { receipt: unknownReceipt, kind: 'unknown' });
    expect(held()).toHaveLength(1);
    // A new same-boot probe takes its own pre-probe snapshot; unknown changed
    // the revision, so its OLD receipt must not be reused or refreshed late.
    const absenceReceipt = fixtureRecoveryReceipt(s, 'boot-new');
    expect(absenceReceipt.ownerEpoch).toBe(unknownReceipt.ownerEpoch);
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'boot-new', absenceReceipt.token, fixtureBackingAbsent(absenceReceipt));
    expect(held()).toHaveLength(0);
    expect(state().records[s.sessionId].phase).toBe('reconciliation_required');
  });
  it('regression - a screen mainSettled hint must not archive a nonempty prepared input before dispatch', () => {
    const s = row(1); const a = admit(s, 'not-sent');
    if (a.kind !== 'dispatch') throw new Error('fixture');
    markExecutionCapacitySpawn(APP, s.sessionId, a.token, 1);
    observeExecutionCapacityScreen(APP, s.sessionId, 1, 'working', 1);
    observeExecutionCapacityScreen(APP, s.sessionId, 1, 'idle', 0, { mainSettled: true });
    expect(held()).toHaveLength(1);
    expect(state().records[s.sessionId].inFlight[0].payload.content).toBe('not-sent');
  });
  it('regression - a failed prepared head must not permanently strand accepted supplemental input', () => {
    const s = row(1); const a = admit(s, 'head');
    if (a.kind !== 'dispatch') throw new Error('fixture');
    expect(admit(s, 'supplement').kind).toBe('waiting');
    failExecutionCapacityStart(APP, s.sessionId, a.token, 'failed-before-native-input');
    store.init(APP);
    const n = dequeue();
    expect(n?.request.turnId).toBe('supplement');
    expect(state().records[s.sessionId].history.some(i => i.id === 'head' && i.outcome === 'not_started')).toBe(true);
  });
  it('control - an already-held startup is not a pure waiter; authoritative teardown cancels its supplemental input', () => {
    const s = row(1); const a = admit(s, 'startup-head');
    if (a.kind !== 'dispatch') throw new Error('fixture');
    expect(admit(s, 'supplement').kind).toBe('waiting');
    // The pure-wait API correctly refuses a held startup. Whole-session close
    // uses the separate authoritative teardown path, not this cancellation API.
    expect(cancelWaitingExecutionCapacity(APP, s.sessionId)).toBe(false);
    fixtureBindBacking(s, a.token, a.ownerEpoch);
    markExecutionCapacityDispatch(APP, s.sessionId, a.token, 'startup-head', 1, { ...fixtureWorker, ownerEpoch: a.ownerEpoch });
    fixtureAuthorizeTeardown(s, 1, a.token);
    expect(releaseExecutionCapacityAfterTeardown(APP, s.sessionId, 1, a.token)).toBe(true);
    expect(dequeue()).toBeUndefined();
    expect(held()).toHaveLength(0);
    expect(state().records[s.sessionId].history.map(i => i.outcome)).toEqual(['cancelled', 'cancelled']);
  });
  it('R2 component control - unregistered teardown cannot release attempted execution; a new pre-probe proof can', () => {
    const s = row(1), a = started(s, 'uncertain', policy(), input('uncertain'), true);
    expect(releaseExecutionCapacityAfterTeardown(APP, s.sessionId, 1, a.token)).toBe(false);
    expect(held()[0].token).toBe(a.token);
    expect(state().records[s.sessionId].reason).toBe('teardown_exact_receipt_required');
    // This is a NEW simulated teardown, with a NEW receipt before its proof,
    // not a fresh epoch borrowed by the refused original callback.
    fixtureAuthorizeTeardown(s, 1, a.token);
    expect(releaseExecutionCapacityAfterTeardown(APP, s.sessionId, 1, a.token)).toBe(true);
    expect(releaseExecutionCapacityAfterTeardown(APP, s.sessionId, 1, a.token)).toBe(false);
    expect(held()).toHaveLength(0); expect(dequeue()).toBeUndefined();
  });
  it('R2 component control - a registered teardown proof is rejected after an intervening durable mutation', () => {
    const s = row(1), a = started(s, 'uncertain', policy(), input('uncertain'), true);
    fixtureAuthorizeTeardown(s, 1, a.token);
    const key = fixtureTeardownKey(APP, s.sessionId, 1, a.token);
    const receipt = fixtureTeardownReceipts.get(key)!;
    // The original proof remains captured in the adapter. A real store mutation
    // models intervening recovery; the late teardown must never refresh that proof.
    reconcileExecutionCapacity(APP, s.sessionId, 'unknown', 'component-fixture-teardown', a.token, { receipt, kind: 'unknown' });
    const before = structuredClone(state().records[s.sessionId]);
    expect(releaseExecutionCapacityAfterTeardown(APP, s.sessionId, 1, a.token)).toBe(false);
    expect(state().records[s.sessionId]).toEqual(before);
    expect(held()[0].token).toBe(a.token); expect(dequeue()).toBeUndefined();
  });
  it('control - four real independent Node processes concurrently admit 100 sessions through one SQLite authority', async () => {
    vi.useRealTimers();
    const rows = Array.from({ length: 100 }, (_, i) => row(i));
    const children: ChildProcess[] = [];
    const ready: Promise<void>[] = [], done: Promise<{ dispatched: number; waiting: number }>[] = [];
    try {
      for (let k = 0; k < 4; k++) {
        const ids = rows.slice(k * 25, (k + 1) * 25).map(s => s.sessionId);
        const code = `
          import { registerBot } from './src/bot-registry.js';
          import * as store from './src/services/session-store.js';
          import { admitExecutionCapacity } from './src/services/execution-capacity.js';
          import { resolveExecutionConcurrencyPolicy } from './src/core/execution-capacity-policy.js';
          registerBot({larkAppId:${JSON.stringify(APP)},larkAppSecret:'',apiOnly:true,cliId:'codex'});
          store.init(${JSON.stringify(APP)});
          store.listSessions();
          process.send({ready:true});
          process.once('message', () => {
            const p=resolveExecutionConcurrencyPolicy({enabled:true,defaultPerInitiator:3,totalPerBot:3});
            let dispatched=0,waiting=0;
            for(const [i,id] of ${JSON.stringify(ids)}.entries()) {
              const request={id:'child-${k}-'+i,kind:'input',payload:{content:'exact-child-${k}-'+i},turnId:'child-${k}-'+i,state:'prepared',admittedAt:Date.now()};
              const a=admitExecutionCapacity({botId:${JSON.stringify(APP)},sessionId:id,request,policy:p,bootId:'child-boot'});
              if(a.kind==='dispatch')dispatched++; if(a.kind==='waiting')waiting++;
            }
            process.send({dispatched,waiting}, () => process.exit(0));
          });`;
        const c = spawnTsEvalWithRepoImports(code, { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
        children.push(c);
        let stderr = ''; c.stderr?.on('data', d => { stderr += d; });
        ready.push(new Promise((resolve, reject) => { c.on('message', (m: any) => { if (m.ready) resolve(); }); c.on('error', reject); c.on('exit', exit => { if (exit !== 0) reject(new Error(stderr)); }); }));
        done.push(new Promise((resolve, reject) => { let summary: any; c.on('message', (m: any) => { if (typeof m.dispatched === 'number') summary = m; }); c.on('error', reject); c.on('exit', exit => exit === 0 && summary ? resolve(summary) : reject(new Error(`child exit=${exit}: ${stderr}`))); }));
      }
      await Promise.all(ready);
      for (const c of children) c.send({ go: true });
      const results = await Promise.all(done);
      console.log('FOUR_PROCESS_RESULTS', JSON.stringify(results));
      console.log('FOUR_PROCESS_CHILD_RECEIPTS', JSON.stringify(children.map(c => ({ pid: c.pid, spawnfile: c.spawnfile, spawnargs: c.spawnargs, exitCode: c.exitCode, signalCode: c.signalCode }))));
      expect(results.reduce((n, r) => n + r.dispatched, 0)).toBe(3);
      expect(results.reduce((n, r) => n + r.waiting, 0)).toBe(97);
      store.init(APP);
      expect(held()).toHaveLength(3);
      expect(Object.values(state().records).filter(r => r.phase === 'waiting_for_capacity')).toHaveLength(97);
    } finally {
      for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
      await Promise.all(children.filter(c => c.exitCode === null).map(c => new Promise<void>(resolve => c.once('exit', () => resolve()))));
    }
  }, 25000);
});
