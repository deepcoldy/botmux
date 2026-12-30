// Test-owned importer. All capacity decisions and persistence are production
// APIs on a real SQLite store; no capacity/store fake or production carrier.
// V3 burst cases exercise the existing subject-transition boundary, not 300
// scheduler attempts. The optional port controls use an external lease fixture
// and its documented component/opaque-proof contract, never a fabricated Session.
import './require-fenced-data-dir.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isInsideDir } from './require-fenced-data-dir.js';
import type { Session } from '../../src/types.js';
import type { CapacityRequest, CapacityQueueNotice } from '../../src/services/execution-capacity.js';
import type { ExecutionCapacityGrant, ExecutionCapacitySubject, AttemptLeaseProvider } from '../../src/workflows/v3/runtime-host-contract.js';

assert.equal(process.env.BOTMUX_FENCED_RUN, '1', 'RETENTION child requires repository fenced-run');
assert.equal(process.env.BOTMUX_NO_CLAIM, '1', 'RETENTION child requires no-claim');
assert(isInsideDir(process.env.HOME, process.env.__TEST_DATA_DIR_FENCE), 'RETENTION child HOME must be inside the active fence');
assert(isInsideDir(process.env.SESSION_DATA_DIR, process.env.__TEST_DATA_DIR_FENCE));
assert(isInsideDir(process.env.TMPDIR, process.env.__TEST_DATA_DIR_FENCE));

const store = await import('../../src/services/session-store.js');
const cap = await import('../../src/services/execution-capacity.js');
const { resolveExecutionConcurrencyPolicy } = await import('../../src/core/execution-capacity-policy.js');
const { openDatabaseSyncOrThrow } = await import('../../src/services/sqlite-compat.js');
const { registerBot } = await import('../../src/bot-registry.js');
const { config } = await import('../../src/config.js');
const { prepareExecutionCapacityRequest, readExecutionCapacityPreparation } = await import('../../src/workflows/v3/execution-capacity-preparation.js');
const { readWorkerProcessStart } = await import('../../src/core/session-worker-identity.js');

const APP = 'retention_private_retention_receiver';
const BOOT = 'retention-owned-component-boot';
const ROUNDS = 300;
const WINDOW = 128;
const GEN = 77;
const ownProcStart = readWorkerProcessStart(process.pid);
const workerIdentity = { pid: process.pid, procStart: ownProcStart };
registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex' });
store.init(APP);
const policy = (totalPerBot = 3, extra: Record<string, number> = {}) => resolveExecutionConcurrencyPolicy({
  enabled: true, defaultPerInitiator: 4, totalPerBot, ...extra,
});
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const clone = <T>(value: T): T => structuredClone(value);
const state = () => store.readExecutionCapacityState(APP)!;
const record = (id: string) => state().records[id];
const held = () => Object.values(state().records).filter(row => row.token !== undefined).length;
const idsOf = (inputs: CapacityRequest[]) => inputs.map(input => input.id);
function row(label: string, creator = 'ou_retention_target'): Session {
  const value = store.createSession(`oc_retention_${label}`, `om_retention_${label}`, label, 'group', 'thread');
  value.larkAppId = APP;
  value.creatorOpenId = creator;
  store.updateSession(value);
  return value;
}
function input(id: string, attempt?: number): CapacityRequest {
  return {
    id, kind: 'input', turnId: `turn:${id}`, dispatchAttempt: attempt, state: 'prepared', admittedAt: 1000,
    payload: { content: `original:${id}`, codexAppInput: { text: `attachment:${id}`, localImages: [{ path: `/fixture/retention/${id}.png` }] } },
    replyContext: { target: { mode: 'thread', rootMessageId: `om_reply_${id}` }, requesterOpenId: 'ou_retention_actor' },
    inputOptions: { atMostOnce: true, durablePrimaryInbox: true },
  };
}
function admit(sessionId: string, body: CapacityRequest, p = policy(), subject?: ExecutionCapacitySubject) {
  return cap.admitExecutionCapacity({ botId: APP, sessionId, request: body, policy: p, bootId: BOOT, subject });
}
function dispatch(sessionId: string, body: CapacityRequest, p = policy(), subject?: ExecutionCapacitySubject) {
  const result = admit(sessionId, body, p, subject);
  assert.equal(result.kind, 'dispatch', 'real admission fixture must dispatch');
  if (result.kind !== 'dispatch') throw new Error(`fixture: ${JSON.stringify(result)}`);
  return result;
}
function cross(sessionId: string, token: string, body: CapacityRequest, generation = GEN) {
  cap.markExecutionCapacitySpawn(APP, sessionId, token, generation);
  cap.markExecutionCapacityDispatch(APP, sessionId, token, body.id, generation, workerIdentity);
}
function complete(sessionId: string, body: CapacityRequest, generation = GEN) {
  assert.equal(cap.settleExecutionCapacityTurn(APP, sessionId, body.turnId, generation, body.dispatchAttempt), true);
  assert.equal(cap.observeExecutionCapacityScreen(APP, sessionId, generation, 'idle', 0), true);
}
function dequeue(p = policy(), allowed: (session: Session, body: CapacityRequest) => boolean = () => true,
    followup: (id: string) => boolean = () => false) {
  return cap.dequeueExecutionCapacity({ botId: APP, policy: p, bootId: BOOT, now: 1001,
    allowed, registered: () => true, canSendFollowup: followup });
}
function suppressCurrentNotice(sessionId: string) {
  const notice = cap.claimExecutionCapacityQueueNotice(APP, sessionId);
  assert(notice, 'actual waiting head must supply its one-shot notice');
  cap.finishExecutionCapacityQueueNotice(APP, sessionId, notice.uuid, '');
  assert.equal(record(sessionId).queueNotice?.state, 'suppressed');
}
function sameAfterNoop(sessionId: string, act: () => unknown) {
  const before = clone(record(sessionId));
  act();
  assert.deepEqual(record(sessionId), before, 'duplicate/stale callback must not change receipt or revision');
}
function snapshotQueries() { return cap.queryExecutionCapacity(APP, 5000); }

function guards() {
  const unknown = row('original_unknown', 'ou_retention_guard_unknown');
  const unknownBody = input('ORIGINAL_UNKNOWN', 9);
  const grant = dispatch(unknown.sessionId, unknownBody);
  cross(unknown.sessionId, grant.token, unknownBody);
  const submitted = input('ORIGINAL_SUBMITTED_UNSETTLED', 11);
  const submittedGrant = dispatch(unknown.sessionId, submitted);
  assert.equal(submittedGrant.token, grant.token);
  cap.markExecutionCapacityDispatch(APP, unknown.sessionId, grant.token, submitted.id, GEN, workerIdentity);
  cap.observeExecutionCapacityInput(APP, unknown.sessionId, submitted.turnId, GEN, submitted.dispatchAttempt);
  const prepared = input('ORIGINAL_PREPARED_INFLIGHT', 13);
  assert.equal(dispatch(unknown.sessionId, prepared).token, grant.token);
  for (const id of ['ORIGINAL_PENDING_HEAD', 'ORIGINAL_PENDING_TAIL']) {
    assert.equal(admit(unknown.sessionId, input(id)).kind, 'waiting');
  }
  cap.reconcileExecutionCapacity(APP, unknown.sessionId, 'unknown', BOOT, grant.token);
  assert.equal(cap.observeExecutionCapacityScreen(APP, unknown.sessionId, GEN, 'idle', 2), false);
  const background = row('original_background', 'ou_retention_guard_background');
  const backgroundBody = input('ORIGINAL_MAIN_DONE_BACKGROUND_UNCONFIRMED', 17);
  const backgroundGrant = dispatch(background.sessionId, backgroundBody);
  cross(background.sessionId, backgroundGrant.token, backgroundBody);
  assert.equal(cap.settleExecutionCapacityTurn(APP, background.sessionId, backgroundBody.turnId, GEN, backgroundBody.dispatchAttempt), true);
  assert.equal(record(background.sessionId).backgroundTasks, undefined);
  assert.equal(held(), 2);
  const before = { unknown: clone(record(unknown.sessionId)), background: clone(record(background.sessionId)),
    unknownProjection: clone(store.getSessionFresh(unknown.sessionId)!.executionCapacity),
    backgroundProjection: clone(store.getSessionFresh(background.sessionId)!.executionCapacity),
    query: snapshotQueries(), nextOrder: state().nextOrder, held: held() };
  assert.equal(before.unknown.phase, 'reconciliation_required');
  assert.equal(before.unknown.inFlight.find(value => value.id === unknownBody.id)?.state, 'attempted');
  assert.equal(before.unknown.inFlight.find(value => value.id === submitted.id)?.state, 'submitted');
  assert.equal(before.unknown.inFlight.find(value => value.id === prepared.id)?.state, 'prepared');
  assert.equal(before.unknown.pending.length, 2);
  assert.equal(before.query.find(value => value.subject.subjectId === unknown.sessionId)?.heldReason, 'backing_process_unreconciled');
  assert.equal(before.query.find(value => value.subject.subjectId === background.sessionId)?.heldReason, 'background_unconfirmed');
  return { unknown, background, before };
}
function validateGuards(g: ReturnType<typeof guards>) {
  const after = { unknown: clone(record(g.unknown.sessionId)), background: clone(record(g.background.sessionId)),
    unknownProjection: clone(store.getSessionFresh(g.unknown.sessionId)!.executionCapacity),
    backgroundProjection: clone(store.getSessionFresh(g.background.sessionId)!.executionCapacity),
    query: snapshotQueries(), nextOrder: state().nextOrder, held: held() };
  assert.deepEqual(after.unknown, g.before.unknown, 'original UNKNOWN identity AND all bookkeeping, including revision, must be unchanged');
  assert.deepEqual(after.background, g.before.background, 'unsettled background responsibility cannot be discarded by retention');
  assert.deepEqual(after.unknownProjection, g.before.unknownProjection);
  assert.deepEqual(after.backgroundProjection, g.before.backgroundProjection);
  for (const id of [g.unknown.sessionId, g.background.sessionId]) {
    assert.deepEqual(after.query.find(value => value.subject.subjectId === id), g.before.query.find(value => value.subject.subjectId === id));
  }
  assert(after.nextOrder >= g.before.nextOrder, 'retention must not reset ledger order bookkeeping');
  return { before: g.before, after, unknownExact: true, unsettledExact: true, projectionsExact: true,
    queryableUnknownExact: true, unknownSHA256: sha(JSON.stringify(after.unknown)),
    backgroundSHA256: sha(JSON.stringify(after.background)) };
}
function realSql() {
  const file = realpathSync(join(store.sessionStoreSqliteDir(APP, config.session.dataDir), 'sessions.db'));
  const db = openDatabaseSyncOrThrow(file, { readOnly: true });
  try {
    const ledger = readIndependentCapacityLedger(db);
    assert(ledger, 'native SQLite journal must exist');
    assert.deepEqual(ledger, state(), 'independent read-only SQL connection must match the production journal');
    const rows = db.prepare('SELECT session_id FROM sessions').all() as { session_id: string }[];
    const stats = statSync(file);
    return { file, device: stats.dev, inode: stats.ino, engine: typeof (globalThis as any).Bun === 'undefined' ? 'node:sqlite' : 'bun:sqlite',
      journalSHA256: sha(JSON.stringify(ledger)), databaseSHA256: sha(readFileSync(file)),
      walSHA256: existsSync(`${file}-wal`) ? sha(readFileSync(`${file}-wal`)) : null,
      ordinarySessionIds: rows.map(value => value.session_id), recordCount: Object.keys(state().records).length,
      independentSqlReadExact: true };
  } finally { db.close(); }
}
function genuineSubject(label: string) {
  const binding = { runId: `retention-component-${label}`, attemptId: 'work#001/attempts/001',
    attemptDir: join(config.session.dataDir, 'runs', `retention-component-${label}`, 'work#001', 'attempts', '001') };
  const prepared = prepareExecutionCapacityRequest({ receiverBot: APP, ...binding,
    input: `original component input ${label}`, snapshot: { componentFixture: label, attachmentRef: '/fixture/retention/original.png' } });
  assert.deepEqual(readExecutionCapacityPreparation(binding), prepared);
  assert.equal(store.getOwnedSession(prepared.subject.subjectId), undefined);
  return { binding, prepared, subject: prepared.subject };
}
function subjectGrant(sessionId: string, admission: ReturnType<typeof dispatch>): ExecutionCapacityGrant {
  const r = record(sessionId);
  assert(r.ownerEpoch);
  return { receiverBot: APP, subjectId: sessionId, requestId: admission.request.id, token: admission.token, ownerEpoch: r.ownerEpoch };
}

function historyBurst(route: string) {
  const g = guards();
  const v3 = route === 'v3-complete' || route === 'v3-fail' ? genuineSubject(route) : undefined;
  const target = v3 ? undefined : row(`history_${route}`);
  const sessionId = v3?.subject.subjectId ?? target!.sessionId;
  const p = policy(route === 'reject' || route === 'cancel' ? 2 : 3);
  const expectedIds = Array.from({ length: ROUNDS }, (_, index) => `RETENTION_${route}_${index}`);
  let lastToken: string | undefined;
  for (const [index, id] of expectedIds.entries()) {
    const body = { ...input(id), ...(v3 ? { kind: 'v3_attempt' as const, snapshot: { burstIndex: index, durablePreparationSubject: sessionId } } : {}) };
    if (route === 'reject' || route === 'cancel') {
      assert.equal(admit(sessionId, body, p).kind, 'waiting');
      suppressCurrentNotice(sessionId);
      if (route === 'reject') {
        assert.equal(dequeue(p, value => value.sessionId !== sessionId), undefined);
        assert.equal(record(sessionId).reason, 'permission_revoked');
      } else {
        assert.equal(cap.cancelWaitingExecutionCapacity(APP, sessionId), true);
        sameAfterNoop(sessionId, () => cap.cancelWaitingExecutionCapacity(APP, sessionId));
      }
      assert.equal(record(sessionId).history.at(-1)?.outcome, route === 'reject' ? 'rejected' : 'cancelled');
    } else {
      const grant = dispatch(sessionId, body, p, v3?.subject);
      assert.notEqual(grant.token, lastToken, 'each completed/released round must reserve a fresh real token');
      assert.equal(held(), 3);
      if (route === 'startfail') {
        cap.failExecutionCapacityStart(APP, sessionId, grant.token, 'owned pre-IPC start failure');
        assert.equal(record(sessionId).history.at(-1)?.outcome, 'not_started');
        assert.equal(record(sessionId).history.at(-1)?.payload.content, body.payload.content);
        sameAfterNoop(sessionId, () => cap.failExecutionCapacityStart(APP, sessionId, grant.token, 'duplicate old failure'));
      } else if (route === 'teardown') {
        cross(sessionId, grant.token, body, index + 1);
        if (lastToken) sameAfterNoop(sessionId, () => assert.equal(cap.releaseExecutionCapacityAfterTeardown(APP, sessionId, index + 1, lastToken), false));
        // The exact receipt is required for this component-level stop.
        // This does not claim the fixture stopped its own native process.
        const stopReceipt = cap.executionCapacityRecoveryReceipt(record(sessionId), store.getOwnedSession(sessionId));
        assert.equal(cap.releaseExecutionCapacityAfterTeardown(APP, sessionId, index + 1, grant.token, stopReceipt), true);
        assert.equal(record(sessionId).history.at(-1)?.outcome, 'cancelled');
        sameAfterNoop(sessionId, () => assert.equal(cap.releaseExecutionCapacityAfterTeardown(APP, sessionId, index + 1, grant.token), false));
      } else if (v3) {
        const exact = subjectGrant(sessionId, grant);
        if (route === 'v3-fail') {
          cap.transitionExecutionCapacitySubject(exact, 'fail', 'owned external lease not acquired');
          assert.equal(record(sessionId).history.at(-1)?.outcome, 'not_started');
        } else {
          cap.transitionExecutionCapacitySubject(exact, 'create');
          cap.transitionExecutionCapacitySubject(exact, 'bind', `component-lease-${index}`);
          cap.transitionExecutionCapacitySubject(exact, 'spawn');
          cap.transitionExecutionCapacitySubject(exact, 'init');
          cap.transitionExecutionCapacitySubject(exact, 'input');
          cap.transitionExecutionCapacitySubject(exact, 'native');
          cap.transitionExecutionCapacitySubject(exact, 'main');
          assert.equal(record(sessionId).token, exact.token, 'main terminal is not an outer-stop proof');
          cap.transitionExecutionCapacitySubject(exact, 'closed');
          assert.equal(cap.transitionExecutionCapacitySubject(exact, 'complete', `component durable verdict ${index}`), true);
          assert.equal(record(sessionId).launchStage, 'settled');
        }
        sameAfterNoop(sessionId, () => assert.throws(() => cap.transitionExecutionCapacitySubject(exact, route === 'v3-fail' ? 'fail' : 'complete', 'duplicate'), /changed/));
        assert.equal(store.getOwnedSession(sessionId), undefined);
      } else if (route === 'ordinary' || route === 'screen') {
        cross(sessionId, grant.token, body);
        if (route === 'screen') {
          cap.observeExecutionCapacityScreen(APP, sessionId, GEN, 'working', 0);
          assert.equal(cap.observeExecutionCapacityScreen(APP, sessionId, GEN, 'idle', 0, { mainSettled: true }), true);
        } else {
          complete(sessionId, body);
        }
        sameAfterNoop(sessionId, () => assert.equal(cap.settleExecutionCapacityTurn(APP, sessionId, body.turnId, GEN), false));
        assert.equal(record(sessionId).history.at(-1)?.state, 'terminal');
      } else throw new Error(`unknown history route ${route}`);
      lastToken = grant.token;
    }
    assert.equal(held(), 2, 'history retention cannot allocate or erase capacity');
    assert.equal(record(sessionId).pending.length, 0);
    assert.equal(record(sessionId).inFlight.length, 0);
    if (route !== 'startfail' && route !== 'v3-fail') {
      sameAfterNoop(sessionId, () => assert.equal(admit(sessionId, body, p, v3?.subject).kind, 'duplicate'));
    }
  }
  // Rejections become resolved only after the real async-result handoff.
  cap.flushExecutionCapacityTerminals(APP);
  store.init(APP); // real connection/cache reopen, not a fabricated journal
  const actual = record(sessionId);
  assert.equal(new Set(idsOf(actual.history)).size, actual.history.length);
  assert.deepEqual(idsOf(actual.history).slice(-WINDOW), expectedIds.slice(-WINDOW), 'must retain the newest original receipts');
  const audit = validateGuards(g);
  const sql = realSql();
  if (v3) assert(!sql.ordinarySessionIds.includes(sessionId));
  return { route, rounds: ROUNDS, window: WINDOW, targetSessionId: sessionId,
    measurements: { historyCount: actual.history.length, inputUniqueCount: expectedIds.length, heldAfter: held(),
      pendingAfter: actual.pending.length, inFlightAfter: actual.inFlight.length },
    historyIds: idsOf(actual.history), expectedNewestIds: expectedIds.slice(-WINDOW), audit, sql,
    subject: v3?.subject, boundary: v3 ? 'existing v3 subject transition component; not scheduler attempt history' : 'existing production capacity lifecycle API',
    checks: { exactNewUniqueInputs: true, newestOriginalInputsRetained: true, immutableUnknownAndUnsettled: true,
      duplicateAndStaleNoMutation: true, capacitiesUnchanged: true, nativeSqlExact: true, noFabricatedSession: true } };
}

function followupRejectBurst() {
  const g = guards();
  const target = row('followup_reject');
  // A real configured input bound supports 301 retained UNKNOWN attempts plus
  // one pending follow-up; no capacity count/store implementation is substituted.
  const p = policy(3, { maxInputsPerSession: 1000 });
  const original = input('FOLLOWUP_ORIGINAL_UNKNOWN', 23);
  const first = dispatch(target.sessionId, original, p);
  cross(target.sessionId, first.token, original);
  const exactOriginal = clone(record(target.sessionId).inFlight[0]);
  const rejectedIds: string[] = [];
  const attemptedIds = [original.id];
  for (let i = 0; i < ROUNDS; i++) {
    const staging = input(`FOLLOWUP_STAGING_UNKNOWN_${i}`, i + 100);
    assert.equal(dispatch(target.sessionId, staging, p).token, first.token);
    const rejected = input(`FOLLOWUP_REJECT_${i}`);
    assert.equal(admit(target.sessionId, rejected, p).kind, 'waiting');
    cap.markExecutionCapacityDispatch(APP, target.sessionId, first.token, staging.id, GEN, workerIdentity);
    assert.equal(dequeue(p, value => value.sessionId !== target.sessionId, id => id === target.sessionId), undefined);
    assert.equal(record(target.sessionId).history.at(-1)?.outcome, 'rejected');
    assert.equal(record(target.sessionId).pending.length, 0);
    assert.equal(record(target.sessionId).token, first.token);
    assert.equal(held(), 3);
    sameAfterNoop(target.sessionId, () => assert.equal(admit(target.sessionId, rejected, p).kind, 'duplicate'));
    rejectedIds.push(rejected.id);
    attemptedIds.push(staging.id);
  }
  cap.flushExecutionCapacityTerminals(APP);
  store.init(APP);
  const actual = record(target.sessionId);
  assert.deepEqual(actual.inFlight.find(value => value.id === original.id), exactOriginal);
  assert.deepEqual(idsOf(actual.inFlight), attemptedIds);
  assert(actual.inFlight.every(value => value.state === 'attempted'));
  assert.deepEqual(idsOf(actual.history).slice(-WINDOW), rejectedIds.slice(-WINDOW));
  return { route: 'followup-reject', rounds: ROUNDS, window: WINDOW,
    measurements: { historyCount: actual.history.length, inputUniqueCount: rejectedIds.length,
      unresolvedAttemptedCount: actual.inFlight.length, heldAfter: held() },
    historyIds: idsOf(actual.history), expectedNewestIds: rejectedIds.slice(-WINDOW), originalUnknownBefore: exactOriginal,
    originalUnknownAfter: actual.inFlight.find(value => value.id === original.id), audit: validateGuards(g), sql: realSql(),
    checks: { exactNewUniqueInputs: true, newestOriginalInputsRetained: true, immutableUnknownAndUnsettled: true,
      duplicateAndStaleNoMutation: true, capacitiesUnchanged: true, nativeSqlExact: true, noFabricatedSession: true } };
}

function noticeBurst(kind: 'sent' | 'suppressed', retained?: 'unknown' | 'pending') {
  const g = guards();
  const target = row(`notices_${kind}_${retained ?? 'resolved'}`);
  const p = policy(2);
  let original: CapacityQueueNotice | undefined;
  if (retained) {
    assert.equal(admit(target.sessionId, input(`ORIGINAL_${retained}_NOTICE`), p).kind, 'waiting');
    if (retained === 'unknown') assert(cap.claimExecutionCapacityQueueNotice(APP, target.sessionId));
    original = clone(record(target.sessionId).queueNotice!);
    assert.equal(original.state, retained);
    cap.cancelWaitingExecutionCapacity(APP, target.sessionId);
  }
  const uuids: string[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const body = input(`RETENTION_${kind}_NOTICE_${i}`);
    assert.equal(admit(target.sessionId, body, p).kind, 'waiting');
    const notice = cap.claimExecutionCapacityQueueNotice(APP, target.sessionId);
    assert(notice);
    uuids.push(notice.uuid);
    sameAfterNoop(target.sessionId, () => assert.equal(cap.claimExecutionCapacityQueueNotice(APP, target.sessionId), undefined));
    cap.finishExecutionCapacityQueueNotice(APP, target.sessionId, notice.uuid, kind === 'sent' ? `om_retention_sent_${i}` : '');
    assert.equal(record(target.sessionId).queueNotice?.state, kind);
    sameAfterNoop(target.sessionId, () => cap.finishExecutionCapacityQueueNotice(APP, target.sessionId, notice.uuid, 'om_duplicate_must_not_replace'));
    cap.cancelWaitingExecutionCapacity(APP, target.sessionId);
    assert.equal(held(), 2);
  }
  const latest = input('CURRENT_NOTICE_AND_PENDING_INPUT');
  assert.equal(admit(target.sessionId, latest, p).kind, 'waiting'); // moves the 300th resolved notice to prior
  store.init(APP);
  const beforeAck = clone(record(target.sessionId));
  const priors = beforeAck.priorQueueNotices ?? [];
  const resolved = priors.filter(value => value.state === 'sent' || value.state === 'suppressed');
  assert.equal(new Set(uuids).size, ROUNDS, 'each cycle must really allocate a distinct one-shot notice UUID');
  assert.deepEqual(resolved.map(value => value.uuid).slice(-WINDOW), uuids.slice(-WINDOW));
  assert.equal(beforeAck.pending.length, 1);
  assert.equal(beforeAck.pending[0].id, latest.id);
  const noticeAudit: Record<string, unknown> = {};
  if (original) {
    // Evidence-only: capture actual post-300-round production state BEFORE a
    // preservation assertion can fail. This does not supply/mutate any receipt;
    // an independent read-only SQLite connection must first match the live store.
    if (process.env.RETENTION_EVIDENCE_DIR) {
      console.log('RETENTION_POST_300 ' + JSON.stringify({ selection: process.argv[2],
        stage: 'post-300-real-api-rounds', roundsExecuted: uuids.length,
        distinctResolvedUUIDs: new Set(uuids).size, window: WINDOW,
        originalNotice: original, target: beforeAck,
        resolvedPriorUUIDs: resolved.map(value => value.uuid), expectedNewestUUIDs: uuids.slice(-WINDOW),
        sql: realSql() }));
    }
    const saved = priors.find(value => value.uuid === original!.uuid);
    if (original.state === 'pending') {
      assert.equal(saved, undefined, 'cancelled unclaimed notice outlived the resolved window');
    } else {
      assert.deepEqual(saved, original, 'unknown old notice must retain its original complete identity outside the resolved window');
      const newerResolved = priors.slice(priors.findIndex(value => value.uuid === original!.uuid) + 1).filter(value => value.state === 'sent' || value.state === 'suppressed');
      assert(newerResolved.length >= WINDOW, 'retained original must actually be outside the ordinary resolved window');
      Object.assign(noticeAudit, { originalBefore: original, originalAfterRetention: saved, newerResolvedCount: newerResolved.length, outsideResolvedWindow: true });
      const current = cap.claimExecutionCapacityQueueNotice(APP, target.sessionId);
      assert(current);
      assert.notEqual(current.uuid, original.uuid);
      const currentBefore = clone(record(target.sessionId).queueNotice);
      const pendingBefore = clone(record(target.sessionId).pending);
      cap.finishExecutionCapacityQueueNotice(APP, target.sessionId, original.uuid, 'om_exact_old_uuid_ack');
      const currentAfterOldAck = clone(record(target.sessionId).queueNotice);
      assert.deepEqual(currentAfterOldAck, currentBefore, 'old exact UUID ACK cannot change a newer UNKNOWN notice');
      assert.deepEqual(record(target.sessionId).pending, pendingBefore);
      const acknowledgedOld = record(target.sessionId).priorQueueNotices?.find(value => value.uuid === original!.uuid);
      // Resolving a sufficiently old UNKNOWN may now make it eligible for eviction.
      assert(acknowledgedOld === undefined || acknowledgedOld.state === 'sent');
      sameAfterNoop(target.sessionId, () => cap.finishExecutionCapacityQueueNotice(APP, target.sessionId, original!.uuid, 'om_duplicate_old_ack'));
      const oldAfter = clone(record(target.sessionId).priorQueueNotices?.find(value => value.uuid === original!.uuid));
      cap.finishExecutionCapacityQueueNotice(APP, target.sessionId, current.uuid, 'om_current_exact_ack');
      assert.equal(record(target.sessionId).queueNotice?.messageId, 'om_current_exact_ack');
      assert.deepEqual(record(target.sessionId).priorQueueNotices?.find(value => value.uuid === original!.uuid), oldAfter);
      Object.assign(noticeAudit, { oldAckChangesOnlyExactOldUuid: true, duplicateOldAckNoMutation: true,
        currentUnknownBeforeOldAck: currentBefore, currentUnknownAfterOldAck: currentAfterOldAck,
        currentAfterOwnAck: clone(record(target.sessionId).queueNotice) });
    }
  }
  return { route: `notices-${kind}${retained ? `-${retained}` : ''}`, rounds: ROUNDS, window: WINDOW,
    measurements: { resolvedPriorCount: resolved.length, priorTotalCount: priors.length,
      noticeUniqueCount: new Set(uuids).size, heldAfter: held(), pendingAfter: record(target.sessionId).pending.length },
    resolvedPriorUUIDs: resolved.map(value => value.uuid), expectedNewestUUIDs: uuids.slice(-WINDOW), noticeAudit,
    audit: validateGuards(g), sql: realSql(),
    checks: { exactNewUniqueInputs: true, newestOriginalInputsRetained: true, immutableUnknownAndUnsettled: true,
      duplicateAndStaleNoMutation: true, capacitiesUnchanged: true, nativeSqlExact: true, noFabricatedSession: true } };
}

function emptyBurst() {
  const g = guards();
  const target = row('empty_ordinary');
  const expectedIds: string[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const body = { ...input(`RETENTION_empty_${i}`), payload: { content: '' } };
    const grant = dispatch(target.sessionId, body);
    cross(target.sessionId, grant.token, body);
    assert.equal(cap.observeExecutionCapacityScreen(APP, target.sessionId, GEN, 'idle', 0), true);
    assert.equal(record(target.sessionId).history.at(-1)?.state, 'terminal');
    assert.equal(held(), 2);
    expectedIds.push(body.id);
  }
  store.init(APP);
  const actual = record(target.sessionId);
  assert.deepEqual(idsOf(actual.history), expectedIds.slice(-WINDOW));
  return { route: 'empty', rounds: ROUNDS, window: WINDOW, measurements: { historyCount: actual.history.length, heldAfter: held() },
    audit: validateGuards(g), sql: realSql(), checks: { immutableUnknownAndUnsettled: true, capacitiesUnchanged: true, nativeSqlExact: true } };
}

function mixedOrdinaryBurst() {
  const target = row('mixed_ordinary');
  const unknown = input('SAME_RECORD_ORIGINAL_ACK_UNKNOWN', 31);
  const initial = dispatch(target.sessionId, unknown);
  cross(target.sessionId, initial.token, unknown);
  const submitted = input('SAME_RECORD_ORIGINAL_SUBMITTED_UNSETTLED', 37);
  assert.equal(dispatch(target.sessionId, submitted).token, initial.token);
  cap.markExecutionCapacityDispatch(APP, target.sessionId, initial.token, submitted.id, GEN, workerIdentity);
  cap.observeExecutionCapacityInput(APP, target.sessionId, submitted.turnId, GEN, submitted.dispatchAttempt);
  cap.observeExecutionCapacityScreen(APP, target.sessionId, GEN, 'working', 2);
  const before = clone(record(target.sessionId));
  const queryBefore = snapshotQueries();
  const expectedIds: string[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const body = input(`RETENTION_same_record_complete_${i}`);
    assert.equal(dispatch(target.sessionId, body).token, initial.token);
    cap.markExecutionCapacityDispatch(APP, target.sessionId, initial.token, body.id, GEN, workerIdentity);
    assert.equal(cap.settleExecutionCapacityTurn(APP, target.sessionId, body.turnId, GEN), true);
    assert.equal(cap.observeExecutionCapacityScreen(APP, target.sessionId, GEN, 'idle', 2), false);
    assert.equal(held(), 1);
    expectedIds.push(body.id);
  }
  store.init(APP);
  const after = record(target.sessionId);
  assert.deepEqual(after.inFlight, before.inFlight, 'ordinary 128-entry pruning cannot alter any attempted UNKNOWN/submitted unsettled request');
  for (const key of ['token', 'initiator', 'creatorOpenId', 'order', 'queuedAt', 'workerGeneration', 'workerPid', 'workerProcStart',
      'spawnAttempted', 'reservedAt', 'bootId', 'backgroundTasks', 'sawWorking', 'phase', 'reason', 'pending', 'queueNotice', 'priorQueueNotices'] as const) {
    assert.deepEqual(after[key], before[key], `immutable responsibility bookkeeping ${key}`);
  }
  assert.deepEqual(idsOf(after.history), expectedIds.slice(-WINDOW));
  // PR #5462 added per-turn activity observability to the projection:
  // lastProgressAt and lastCompletedTurn legitimately advance with every settled
  // round. Everything else in the query snapshot must stay byte-identical under
  // 300 ordinary completions; pin the advancing fields separately below.
  const stripActivity = (rows: unknown[]) => rows.map(row => {
    const copy = clone(row as Record<string, unknown>);
    delete copy.lastProgressAt;
    delete copy.lastCompletedTurn;
    return copy;
  });
  assert.deepEqual(stripActivity(snapshotQueries()), stripActivity(queryBefore),
    'ordinary completion pruning cannot alter the stable query projection');
  const queryAfterRows = snapshotQueries();
  const afterSubject = queryAfterRows.find(value => value.subject.subjectId === target.sessionId);
  assert.equal(afterSubject?.lastCompletedTurn?.turnId, `turn:RETENTION_same_record_complete_${ROUNDS - 1}`);
  assert.ok((afterSubject?.lastProgressAt ?? 0) >= (queryBefore.find(value => value.subject.subjectId === target.sessionId)?.lastProgressAt ?? 0));
  return { route: 'mixed-ordinary', rounds: ROUNDS, window: WINDOW,
    measurements: { historyCount: after.history.length, heldAfter: held(), inFlightAfter: after.inFlight.length },
    originalUnknownBefore: before.inFlight[0], originalUnknownAfter: after.inFlight[0], before, after, queryBefore,
    queryAfter: snapshotQueries(), sql: realSql(), checks: { immutableUnknownAndUnsettled: true, capacitiesUnchanged: true, nativeSqlExact: true } };
}

function idempotencyControl() {
  const g = guards();
  const target = row('retry_control');
  const body = input('RETRY_ORIGINAL_NOT_STARTED', 43);
  const first = dispatch(target.sessionId, body);
  cap.failExecutionCapacityStart(APP, target.sessionId, first.token, 'proven pre-IPC failure');
  const failed = clone(record(target.sessionId).history[0]);
  assert.equal(failed.outcome, 'not_started');
  const changed = clone(body); changed.payload.content = 'different input with reused ID';
  sameAfterNoop(target.sessionId, () => assert.deepEqual(admit(target.sessionId, changed), { kind: 'rejected', reason: 'input_id_conflict' }));
  const retry = dispatch(target.sessionId, body);
  assert.notEqual(retry.token, first.token);
  assert.equal(record(target.sessionId).history.length, 0, 'retry transfers the same original not-started receipt, not a second archive copy');
  assert.deepEqual(retry.request.payload, body.payload);
  assert.equal(retry.request.id, failed.id);
  sameAfterNoop(target.sessionId, () => assert.equal(admit(target.sessionId, body).kind, 'duplicate'));
  sameAfterNoop(target.sessionId, () => cap.failExecutionCapacityStart(APP, target.sessionId, first.token, 'late old failure'));
  sameAfterNoop(target.sessionId, () => assert.equal(cap.releaseExecutionCapacityAfterTeardown(APP, target.sessionId, undefined, first.token), false));
  assert.equal(held(), 3);
  cross(target.sessionId, retry.token, retry.request);
  cap.observeExecutionCapacityInput(APP, target.sessionId, body.turnId, GEN, body.dispatchAttempt);
  assert.equal(cap.settleExecutionCapacityTurn(APP, target.sessionId, body.turnId, GEN, body.dispatchAttempt), true);
  sameAfterNoop(target.sessionId, () => assert.equal(cap.settleExecutionCapacityTurn(APP, target.sessionId, body.turnId, GEN, body.dispatchAttempt), false));
  assert.equal(cap.observeExecutionCapacityScreen(APP, target.sessionId, GEN, 'idle', 0), true);
  sameAfterNoop(target.sessionId, () => assert.equal(cap.observeExecutionCapacityScreen(APP, target.sessionId, GEN, 'idle', 0), false));
  sameAfterNoop(target.sessionId, () => assert.equal(admit(target.sessionId, body).kind, 'duplicate'));
  assert.equal(record(target.sessionId).history.length, 1);
  assert.equal(held(), 2);
  return { route: 'idempotency', originalNotStarted: failed, retryRequest: retry.request,
    measurements: { historyCount: record(target.sessionId).history.length, heldAfter: held() },
    audit: validateGuards(g), sql: realSql(), checks: { immutableUnknownAndUnsettled: true, capacitiesUnchanged: true,
      duplicateAndStaleNoMutation: true, originalRetryIdentityPreserved: true, nativeSqlExact: true } };
}

function inputCapacityControl() {
  const g = guards();
  const p = policy(3, { maxQueuedSessions: 1 });
  assert.equal(p.maxInputsPerSession, WINDOW, 'approved retention must not change the existing default input capacity');
  const target = row('full_input_capacity');
  const first = dispatch(target.sessionId, input('CAPACITY_PREPARED_HEAD'), p);
  const expected = ['CAPACITY_PREPARED_HEAD'];
  for (let i = 1; i < WINDOW; i++) {
    const body = input(`CAPACITY_PENDING_${i}`);
    assert.equal(admit(target.sessionId, body, p).kind, 'waiting');
    expected.push(body.id);
  }
  sameAfterNoop(target.sessionId, () => assert.deepEqual(admit(target.sessionId, input('CAPACITY_INPUT_OVERFLOW'), p),
    { kind: 'rejected', reason: 'session_input_queue_full' }));
  assert.deepEqual([...idsOf(record(target.sessionId).inFlight), ...idsOf(record(target.sessionId).pending)], expected);
  assert.equal(record(target.sessionId).token, first.token);
  assert.equal(cap.cancelWaitingExecutionCapacity(APP, target.sessionId), false, 'cancel-wait must not discard a held prepared execution');
  const waiter = row('one_waiter');
  assert.equal(admit(waiter.sessionId, input('CAPACITY_ONLY_WAITER'), p).kind, 'waiting');
  const overflow = row('queue_overflow');
  assert.deepEqual(admit(overflow.sessionId, input('CAPACITY_QUEUE_OVERFLOW'), p), { kind: 'rejected', reason: 'capacity_queue_full' });
  assert.equal(held(), 3);
  cap.cancelWaitingExecutionCapacity(APP, waiter.sessionId);
  assert.equal(cap.releaseExecutionCapacityAfterTeardown(APP, target.sessionId, undefined, first.token), true);
  assert.deepEqual(idsOf(record(target.sessionId).history), expected);
  assert.equal(held(), 2);
  return { route: 'input-capacity', policy: p,
    measurements: { retainedResponsibilityBeforeQualifiedTeardown: WINDOW, heldAfter: held() },
    audit: validateGuards(g), sql: realSql(), checks: { immutableUnknownAndUnsettled: true, capacitiesUnchanged: true, nativeSqlExact: true } };
}

async function v3UnsettledControl(mode: 'unknown' | 'finalize-pending') {
  const g = guards();
  const genuine = genuineSubject(`port-${mode}`);
  const body: CapacityRequest = { ...input(genuine.prepared.requestId), kind: 'v3_attempt',
    payload: { content: genuine.prepared.input }, snapshot: genuine.prepared.snapshot };
  const admission = dispatch(genuine.subject.subjectId, body, policy(), genuine.subject);
  const exact = subjectGrant(genuine.subject.subjectId, admission);
  const { createBotmuxExecutionCapacityPort } = await import('../../src/workflows/v3/botmux-execution-capacity.js');
  const { readExecutionCapacitySettlement, executionCapacitySettlementPath } = await import('../../src/workflows/v3/execution-capacity-settlement.js');
  let drainStatus: 'unknown' | 'closed' = mode === 'unknown' ? 'unknown' : 'closed';
  let failFinalize = mode === 'finalize-pending';
  let finalizeAttempts = 0, providerFinalized = 0, callerFinalized = 0;
  const acquisition = { auditKind: 'attemptLease' as const, hostToken: { fixture: 'retention-external-lease', ...genuine.binding } };
  const provider: AttemptLeaseProvider = {
    acquire: () => acquisition, lookup: () => ({ status: 'present', acquisition }), closeBeforeExecution() {}, cleanupSettled() {},
    drainExternallyOwned: () => drainStatus === 'unknown' ? { status: 'unknown' } : { status: 'closed', finalizeAfterProof() {
      finalizeAttempts++;
      if (failFinalize) throw new Error('owned external provider finalization intentionally pending');
      providerFinalized++;
    } },
  };
  const port = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider });
  port.createIntent(exact); port.bind(exact, acquisition); port.beforeDispatch(exact, 'spawn');
  port.beforeDispatch(exact, 'input'); port.nativeAccepted(exact); port.mainTerminal(exact);
  assert.equal(record(exact.subjectId).token, exact.token, 'main terminal alone never releases a v3 subject');
  const proof = `opaque durable component verdict ${mode}`;
  assert.equal(port.complete(exact, proof, () => callerFinalized++), false);
  const originalRecord = clone(record(exact.subjectId));
  const originalIntent = clone(readExecutionCapacitySettlement(genuine.binding));
  assert.equal(originalIntent?.status, 'pending');
  assert.deepEqual(originalIntent?.grant, exact);
  assert.equal(originalRecord.token, mode === 'unknown' ? exact.token : undefined);
  assert.equal(callerFinalized, 0);
  const intentBytes = readFileSync(executionCapacitySettlementPath(genuine.binding));
  const target = row(`port_churn_${mode}`);
  const p = policy(4);
  const churnIds: string[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const churn = input(`V3_${mode}_UNRELATED_HISTORY_${i}`);
    const grant = dispatch(target.sessionId, churn, p);
    cap.failExecutionCapacityStart(APP, target.sessionId, grant.token, 'unrelated resolved pre-IPC failure');
    churnIds.push(churn.id);
  }
  const recordAfterChurn = clone(record(exact.subjectId));
  const intentAfterChurn = clone(readExecutionCapacitySettlement(genuine.binding));
  assert.deepEqual(recordAfterChurn, originalRecord, 'history pruning cannot erase or mutate original SQL-released/finalize-pending acknowledgement');
  assert.deepEqual(intentAfterChurn, originalIntent);
  assert.equal(sha(readFileSync(executionCapacitySettlementPath(genuine.binding))), sha(intentBytes));
  assert.equal(store.getOwnedSession(exact.subjectId), undefined);
  const audit = validateGuards(g);
  const queryBeforeRecovery = snapshotQueries().find(value => value.subject.subjectId === exact.subjectId);
  assert(queryBeforeRecovery, 'unsettled v3 subject must remain queryable, including a SQL-released finalization tail');
  const pendingHeld = held();
  drainStatus = 'closed'; failFinalize = false;
  // A fresh port shares the durable retry queue. Its complete call may execute
  // synchronously or enqueue behind the original failed observation; both are
  // valid. Require the exact durable outcome, not one particular boolean timing.
  const fresh = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider });
  fresh.complete(exact, proof, () => callerFinalized++);
  const recoveryDeadline = Date.now() + 10_000;
  while (readExecutionCapacitySettlement(genuine.binding)?.status !== 'finalized' && Date.now() < recoveryDeadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(readExecutionCapacitySettlement(genuine.binding)?.status, 'finalized', 'fresh/shared retry must durably finalize the original receipt');
  assert.equal(record(exact.subjectId).token, undefined);
  assert.equal(providerFinalized, 1); assert.equal(callerFinalized, 1);
  assert.equal(readExecutionCapacitySettlement(genuine.binding)?.status, 'finalized');
  assert.equal(fresh.complete(exact, proof, () => callerFinalized++), true);
  assert.equal(providerFinalized, 1); assert.equal(callerFinalized, 1);
  assert.equal(held(), 2);
  return { route: `v3-${mode}`, rounds: ROUNDS, subject: genuine.subject, originalRecord,
    recordAfterChurn, originalIntent, intentAfterChurn, intentSHA256: sha(intentBytes),
    queryBeforeRecovery, recoveredIntent: readExecutionCapacitySettlement(genuine.binding),
    measurements: { unrelatedUniqueChurnInputs: new Set(churnIds).size, pendingHeld, heldAfter: held(),
      finalizeAttempts, providerFinalized, callerFinalized }, audit, sql: realSql(),
    boundary: 'real durable V3 preparation/port/SQLite; external fixture lease, documented opaque component proof (not native worker journal)',
    checks: { immutableUnknownAndUnsettled: true, capacitiesUnchanged: true, duplicateAndStaleNoMutation: true,
      nativeSqlExact: true, noFabricatedSession: true, exactDurableFinalizeResponsibility: true } };
}

const selection = process.argv[2];
let result: unknown;
try {
  if (selection === 'followup-reject') result = followupRejectBurst();
  else if (selection === 'notices-sent' || selection === 'notices-suppressed') result = noticeBurst(selection === 'notices-sent' ? 'sent' : 'suppressed');
  else if (selection === 'old-unknown-notice' || selection === 'old-pending-notice') result = noticeBurst('sent', selection === 'old-unknown-notice' ? 'unknown' : 'pending');
  else if (selection === 'empty') result = emptyBurst();
  else if (selection === 'mixed-ordinary') result = mixedOrdinaryBurst();
  else if (selection === 'idempotency') result = idempotencyControl();
  else if (selection === 'input-capacity') result = inputCapacityControl();
  else if (selection === 'v3-unknown' || selection === 'v3-finalize-pending') result = await v3UnsettledControl(selection === 'v3-unknown' ? 'unknown' : 'finalize-pending');
  else if (['reject', 'cancel', 'startfail', 'teardown', 'v3-complete', 'v3-fail', 'ordinary', 'screen', 'guard-only'].includes(selection)) {
    result = historyBurst(selection === 'guard-only' ? 'cancel' : selection);
  } else throw new Error(`unknown RETENTION fixture selection ${selection}`);
  console.log('RETENTION_RESULT ' + JSON.stringify({ selection, pid: process.pid, execPath: process.execPath,
    runtimeVersion: typeof (globalThis as any).Bun === 'undefined' ? process.version : (globalThis as any).Bun.version,
    home: process.env.HOME, dataDir: process.env.SESSION_DATA_DIR, result }));
} finally {
  store.init(APP); // closes the sole owned writable connection before parent cleanup
}
import { readIndependentCapacityLedger } from './execution-capacity-sql-reader.js';
