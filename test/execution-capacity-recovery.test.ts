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
  releaseExecutionCapacityAfterTeardown, releaseExecutionCapacityAfterSuspend, executionCapacityRecoveryReceipt, beginExecutionCapacityRecovery,
  refreshExecutionCapacityCloseReceipt,
  bindExecutionCapacityWorker, type ExecutionCapacityRecoveryReceipt, type CapacityRequest,
} from '../src/services/execution-capacity.js';
const APP = 'capacity_recovery_lineage';
// Component-only external backing fixture: these are synthetic process identities,
// not observations of any actual process/worker or a real persistent backend.
const fixtureWorker = Object.freeze({ pid: 900000001, procStart: 'component-fixture-original-start' });
const fixtureSuccessorWorker = Object.freeze({ pid: 900000002, procStart: 'component-fixture-successor-start' });
function fixtureBindBacking(s: Session, token: string, ownerEpoch?: string, worker: Readonly<{ pid: number; procStart: string }> = fixtureWorker) {
  markExecutionCapacitySpawn(APP, s.sessionId, token, 1, ownerEpoch);
  bindExecutionCapacityWorker(APP, s.sessionId, token, 1, worker, ownerEpoch);
}
function fixtureRecoveryReceipt(s: Session, bootId: string, backendKey = `component-fixture:${APP}:${s.sessionId}`) {
  // Freeze the ORIGINAL observation and commit its fence BEFORE the simulated probe.
  const record = state().records[s.sessionId];
  const snapshot = executionCapacityRecoveryReceipt(record, store.getOwnedSession(s.sessionId), record.recoveryFence?.backendKey ?? backendKey);
  const receipt = beginExecutionCapacityRecovery(APP, s.sessionId, snapshot, bootId);
  if (!receipt || receipt.staleSnapshot) throw new Error('component fixture could not fence its exact original snapshot');
  console.log('RECOVERY_LEGACY_FIXTURE_FENCED', JSON.stringify({ scope: 'component-only', snapshot, receipt }));
  return Object.freeze(receipt);
}
function fixtureBackingAbsent(receipt: ExecutionCapacityRecoveryReceipt) {
  // This named fixture supplies backing_absent only for the already-fenced tuple.
  // Never read/borrow a newer epoch after this simulated external observation.
  console.log('RECOVERY_LEGACY_FIXTURE_PROBE', JSON.stringify({ scope: 'component-only; no actual external absence claim', kind: 'backing_absent', receipt }));
  return { receipt, kind: 'backing_absent' as const };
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
  vi.useFakeTimers(); vi.setSystemTime(1000);
  dataDir = mkdtempSync(join(tmpdir(), 'independent-capacity-ledger-'));
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex' });
  store.init(APP);
});
afterEach(() => {
  store.__testOnly_setBeforeRowPersist(undefined);
  native?.close(); native = undefined;
  vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});

// Supplied incident seeds, not a reproduction of a production root cause.
// This covers the durable ledger/reopen boundary; routing-level restore is a
// separate recipient-owned gate, not inferred from these component controls.
describe('capacity recovery original-session input controls', () => {
  it.each(['attempted', 'submitted'] as const)('suspend releases its slot but preserves %s inputs across reopen without replay', status => {
    const s = row(1), a = started(s, 'unknown-head', policy(), input('unknown-head', 'original content'), true);
    if (status === 'submitted') observeExecutionCapacityInput(APP, s.sessionId, 'unknown-head', 1);
    admit(s, 'unknown-followup', policy(), input('unknown-followup', 'followup content'));
    const waiting = row(2);
    expect(admit(waiting, 'other-task').kind).toBe('waiting');
    const original = structuredClone(state().records[s.sessionId]);
    const receipt = executionCapacityRecoveryReceipt(original, store.getOwnedSession(s.sessionId));
    expect(releaseExecutionCapacityAfterSuspend(APP, s.sessionId, 1, a.token, receipt)).toBe(true);
    const after = state().records[s.sessionId];
    expect(after.token).toBeUndefined();
    expect(after.phase).toBe('reconciliation_required');
    expect(after.inFlight).toEqual(original.inFlight);
    expect(after.pending).toEqual(original.pending);
    expect(after.history).toEqual(original.history);
    expect(store.getOwnedSession(s.sessionId)?.status).toBe('active');
    store.init(APP);
    expect(state().records[s.sessionId]).toEqual(after);
    expect(dequeue()?.sessionId).toBe(waiting.sessionId);
    expect(held()).toHaveLength(1);
    expect(admit(s, 'unknown-head', policy(), input('unknown-head', 'original content')).kind).toBe('duplicate');
    expect(dequeue()).toBeUndefined();
  });
  it('an automatic suspend receipt cannot erase a later queued arrival', () => {
    const s = row(1), a = started(s, 'head', policy(), input('head'), true);
    const receipt = executionCapacityRecoveryReceipt(state().records[s.sessionId], store.getOwnedSession(s.sessionId));
    admit(s, 'late-input');
    const before = structuredClone(state().records[s.sessionId]);
    expect(releaseExecutionCapacityAfterSuspend(APP, s.sessionId, 1, a.token, receipt)).toBe(false);
    expect(state().records[s.sessionId]).toEqual(before);
  });
  it('a retiring suspended owner releases its exact slot as cancelled after a human close', () => {
    const s = row(1), a = started(s, 'head', policy(), input('head'), true);
    const receipt = executionCapacityRecoveryReceipt(state().records[s.sessionId], store.getOwnedSession(s.sessionId));
    s.status = 'closed'; store.updateSession(s);
    expect(releaseExecutionCapacityAfterSuspend(APP, s.sessionId, 1, a.token, receipt)).toBe(true);
    expect(state().records[s.sessionId]).toMatchObject({ phase: 'cancelled', pending: [], inFlight: [],
      history: [{ turnId: 'head', outcome: 'cancelled' }] });
    expect(state().records[s.sessionId].token).toBeUndefined();
    expect(dequeue()).toBeUndefined();
    expect(store.getOwnedSession(s.sessionId)?.status).toBe('closed');
  });
  it('explicit teardown still cancels unresolved inputs instead of re-enqueuing them', () => {
    const s = row(1), a = started(s, 'head', policy(), input('head'), true);
    const receipt = executionCapacityRecoveryReceipt(state().records[s.sessionId], store.getOwnedSession(s.sessionId));
    expect(releaseExecutionCapacityAfterTeardown(APP, s.sessionId, 1, a.token, receipt)).toBe(true);
    expect(state().records[s.sessionId]).toMatchObject({ phase: 'cancelled', pending: [], inFlight: [],
      history: [{ turnId: 'head', outcome: 'cancelled' }] });
    expect(dequeue()).toBeUndefined();
  });
  it('a late absence proof cannot release a successor reservation in the same generation', () => {
    const s=row(1); const a=admit(s,'old');
    if(a.kind!=='dispatch') throw new Error('fixture');
    // Both reservations now really carry generation 1; the old prepared head
    // first needs a valid exact backing proof, not an as-any token-only call.
    fixtureBindBacking(s, a.token, a.ownerEpoch);
    const oldReceipt = fixtureRecoveryReceipt(s, 'reopened');
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'reopened', a.token, fixtureBackingAbsent(oldReceipt));
    const next=dequeue()!; expect(next.token).not.toBe(a.token);
    fixtureBindBacking(s, next.token, next.ownerEpoch, fixtureSuccessorWorker);
    markExecutionCapacityDispatch(APP,s.sessionId,next.token,next.request.id,1, { ...fixtureSuccessorWorker, ownerEpoch: next.ownerEpoch });
    // Replay the ORIGINAL old proof. Never lend this callback the successor epoch.
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'reopened', a.token, fixtureBackingAbsent(oldReceipt));
    expect(state().records[s.sessionId].token).toBe(next.token);
    expect(state().records[s.sessionId].phase).toBe('executing');
    // Sensitivity control: the same absence kind CAN release a correctly bound
    // successor, so the late-proof retention assertions are no longer vacuous.
    const currentReceipt = fixtureRecoveryReceipt(s, 'reopened');
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'reopened', next.token, fixtureBackingAbsent(currentReceipt));
    expect(state().records[s.sessionId].token).toBeUndefined();
    expect(dequeue()).toBeUndefined();
  });
  it('reopens two unsent heads and supplements on their original app/creator/session/root identity', () => {
    const p = policy({defaultPerInitiator:2,totalPerBot:2});
    const sessions = [row(1),row(2)];
    const identities = sessions.map(s=>({sessionId:s.sessionId, rootMessageId:s.rootMessageId, larkAppId:s.larkAppId, creatorOpenId:s.creatorOpenId}));
    for (const [i,s] of sessions.entries()) {
      expect(admit(s,`head-${i}`,p,input(`head-${i}`,`exact head ${i}`)).kind).toBe('dispatch');
      expect(admit(s,`tail-${i}`,p,input(`tail-${i}`,`exact tail ${i}`)).kind).toBe('waiting');
      expect(state().records[s.sessionId].pending).toHaveLength(1);
    }
    store.init(APP);
    for (const s of sessions) reconcileExecutionCapacity(APP,s.sessionId,'absent','reopened');
    for (const identity of identities) expect(store.getOwnedSession(identity.sessionId)).toMatchObject(identity);
    expect(store.listSessions()).toHaveLength(2);
    const delivered: string[]=[];
    for (let n=0;n<4;n++) {
      const next=dequeue(p); expect(next).toBeDefined();
      expect(identities.some(s=>s.sessionId===next!.sessionId)).toBe(true);
      delivered.push(next!.request.id);
      markExecutionCapacityDispatch(APP,next!.sessionId,next!.token,next!.request.id,1);
      settleExecutionCapacityTurn(APP,next!.sessionId,next!.request.turnId,1);
      observeExecutionCapacityScreen(APP,next!.sessionId,1,'idle',0);
    }
    expect(new Set(delivered).size).toBe(4);
    for(let i=0;i<2;i++) expect(delivered.indexOf(`head-${i}`)).toBeLessThan(delivered.indexOf(`tail-${i}`));
    expect(store.listSessions()).toHaveLength(2); expect(held()).toHaveLength(0);
  });
  it.each(['attempted','submitted'] as const)('keeps %s input distinct from unsent and never blindly replays after reopen', status => {
    const s=row(1); const a=started(s,'ambiguous', policy(), input('ambiguous'), true);
    if(status==='submitted') observeExecutionCapacityInput(APP,s.sessionId,'ambiguous',1);
    const identity={sessionId:s.sessionId,larkAppId:APP,creatorOpenId:s.creatorOpenId,rootMessageId:s.rootMessageId};
    store.init(APP);
    const unknownReceipt = fixtureRecoveryReceipt(s, 'reopened');
    reconcileExecutionCapacity(APP, s.sessionId, 'unknown', 'reopened', unknownReceipt.token, { receipt: unknownReceipt, kind: 'unknown' });
    expect(held()).toHaveLength(1); expect(state().records[s.sessionId].token).toBe(a.token);
    expect(state().records[s.sessionId].inFlight[0].state).toBe(status);
    // A distinct follow-up probe captures/fences its input BEFORE observation;
    // this is not a post-callback refresh of the earlier unknown receipt.
    const absenceReceipt = fixtureRecoveryReceipt(s, 'reopened');
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'reopened', absenceReceipt.token, fixtureBackingAbsent(absenceReceipt));
    expect(held()).toHaveLength(0); expect(dequeue()).toBeUndefined();
    expect(state().records[s.sessionId]).toMatchObject({phase:'reconciliation_required',inFlight:[{id:'ambiguous',state:status,payload:{content:'ambiguous'}}]});
    expect(store.getOwnedSession(s.sessionId)).toMatchObject(identity);expect(store.listSessions()).toHaveLength(1);
  });
  it.each(['attempted', 'submitted'] as const)('naked absent cannot release %s input', status => {
    const s = row(1), a = started(s, 'uncertain', policy(), input('uncertain'), true);
    if (status === 'submitted') observeExecutionCapacityInput(APP, s.sessionId, 'uncertain', 1);
    const before = structuredClone(state().records[s.sessionId]);
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'probe-boot', a.token);
    expect(state().records[s.sessionId]).toEqual(before);
    expect(held()).toHaveLength(1); expect(dequeue()).toBeUndefined();
    const receipt = fixtureRecoveryReceipt(s, 'probe-boot');
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'probe-boot', a.token, fixtureBackingAbsent(receipt));
    expect(held()).toHaveLength(0); expect(dequeue()).toBeUndefined();
    expect(state().records[s.sessionId].inFlight[0].state).toBe(status);
  });
  it.each(['token', 'ownerEpoch', 'revision', 'workerGeneration', 'workerPid', 'workerProcStart',
    'spawnAttempted', 'backendKey', 'sessionBackendKey', 'digest'] as const)(
    'altered exact receipt %s is rejected and the unchanged proof remains usable', field => {
      const s = row(1); started(s, 'uncertain', policy(), input('uncertain'), true);
      const original = executionCapacityRecoveryReceipt(state().records[s.sessionId], store.getOwnedSession(s.sessionId));
      const receipt = fixtureRecoveryReceipt(s, 'probe-boot');
      expect(receipt.token).toBe(original.token);
      expect(receipt.ownerEpoch).not.toBe(original.ownerEpoch);
      expect(receipt.revision).toBe(original.revision + 1);
      expect([receipt.workerGeneration, receipt.workerPid, receipt.workerProcStart]).toEqual([1, fixtureWorker.pid, fixtureWorker.procStart]);
      const different = { token: receipt.token + ':stale', ownerEpoch: receipt.ownerEpoch + ':stale', revision: receipt.revision + 1,
        workerGeneration: 2, workerPid: fixtureSuccessorWorker.pid, workerProcStart: fixtureSuccessorWorker.procStart,
        spawnAttempted: false, backendKey: receipt.backendKey + ':changed', sessionBackendKey: receipt.sessionBackendKey + ':changed',
        digest: '0'.repeat(64) };
      const altered = { ...receipt, [field]: different[field] };
      const before = structuredClone(state().records[s.sessionId]);
      reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'probe-boot', receipt.token, fixtureBackingAbsent(altered));
      expect(state().records[s.sessionId]).toEqual(before);
      expect(held()).toHaveLength(1); expect(dequeue()).toBeUndefined();
      // No late snapshot refresh: replay the very same originally fenced proof.
      reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'probe-boot', receipt.token, fixtureBackingAbsent(receipt));
      expect(held()).toHaveLength(0); expect(dequeue()).toBeUndefined();
      expect(state().records[s.sessionId].inFlight[0].payload.content).toBe('uncertain');
    });
  it('unbound new spawn intent remains UNKNOWN despite a fixture old-backing absence', () => {
    const s = row(1), a = admit(s, 'prepared');
    if (a.kind !== 'dispatch') throw new Error('fixture');
    fixtureBindBacking(s, a.token, a.ownerEpoch);
    // A second intent must clear even the prior synthetic PID/start. No process
    // was launched by this fixture, and absence of its old identity proves nothing.
    markExecutionCapacitySpawn(APP, s.sessionId, a.token, 1, a.ownerEpoch);
    expect(state().records[s.sessionId].workerPid).toBeUndefined();
    expect(state().records[s.sessionId].workerProcStart).toBeUndefined();
    const receipt = fixtureRecoveryReceipt(s, 'probe-boot');
    const before = structuredClone(state().records[s.sessionId]);
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'probe-boot', a.token, fixtureBackingAbsent(receipt));
    expect(state().records[s.sessionId]).toEqual(before);
    expect(held()).toHaveLength(1); expect(dequeue()).toBeUndefined();
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'probe-boot', a.token, { receipt, kind: 'never_spawned' });
    expect(state().records[s.sessionId]).toEqual(before);
    expect(state().records[s.sessionId].inFlight[0]).toMatchObject({ id: 'prepared', state: 'prepared' });
  });
  it('a delayed proof cannot borrow a second recovery fence on the same token', () => {
    const s = row(1), a = started(s, 'uncertain', policy(), input('uncertain'), true);
    const oldReceipt = fixtureRecoveryReceipt(s, 'probe-old');
    const newReceipt = fixtureRecoveryReceipt(s, 'probe-new');
    expect(newReceipt.token).toBe(oldReceipt.token);
    expect(newReceipt.ownerEpoch).not.toBe(oldReceipt.ownerEpoch);
    const before = structuredClone(state().records[s.sessionId]);
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'probe-old', a.token, fixtureBackingAbsent(oldReceipt));
    expect(state().records[s.sessionId]).toEqual(before);
    expect(held()).toHaveLength(1); expect(dequeue()).toBeUndefined();
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'probe-new', a.token, fixtureBackingAbsent(newReceipt));
    expect(held()).toHaveLength(0); expect(dequeue()).toBeUndefined();
  });
  it('does not cancel a tokenless record whose attempted input still requires reconciliation', () => {
    const s = row(1), a = started(s, 'ambiguous-cancel', policy(), input('ambiguous-cancel'), true);
    const receipt = fixtureRecoveryReceipt(s, 'probe-boot');
    reconcileExecutionCapacity(APP, s.sessionId, 'absent', 'probe-boot', a.token, fixtureBackingAbsent(receipt));
    const before = structuredClone(state().records[s.sessionId]);
    expect(before.token).toBeUndefined(); expect(before.phase).toBe('reconciliation_required');
    expect(before.inFlight[0].state).toBe('attempted');
    expect(cancelWaitingExecutionCapacity(APP, s.sessionId)).toBe(false);
    expect(state().records[s.sessionId]).toEqual(before);
  });
  it('close re-stamps terminal progress only while the owner and worker identity stay unchanged', () => {
    const s = row(1), a = started(s, 'terminal-before-close', policy(), input('terminal-before-close'), true);
    const original = executionCapacityRecoveryReceipt(state().records[s.sessionId], store.getOwnedSession(s.sessionId));
    settleExecutionCapacityTurn(APP, s.sessionId, 'terminal-before-close', 1);
    const current = state().records[s.sessionId];
    expect(current.revision).toBeGreaterThan(original.revision);
    const refreshed = refreshExecutionCapacityCloseReceipt(current, store.getOwnedSession(s.sessionId), original)!;
    expect(refreshed.revision).toBe(current.revision);
    expect(refreshed.digest).not.toBe(original.digest);
    expect(refreshExecutionCapacityCloseReceipt(current, store.getOwnedSession(s.sessionId),
      { ...original, ownerEpoch: 'different-owner' })).toBeUndefined();
    expect(releaseExecutionCapacityAfterTeardown(APP, s.sessionId, original.workerGeneration, original.token, refreshed)).toBe(true);
  });
});
