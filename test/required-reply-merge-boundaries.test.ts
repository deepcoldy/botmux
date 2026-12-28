import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readHistoricalSink } from '../src/core/turn-reply-card.js';
import { INTERNAL_BRIDGE_FINAL_REJECTION } from '../src/core/worker-pool.js';
import type { DaemonSession } from '../src/core/types.js';
import { OutputDeliveryJournal, type OutputSink } from '../src/services/output-delivery-journal.js';
import { OutputDeliveryCoordinator } from '../src/services/output-delivery-coordinator.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import type { WorkerFinalOutput, WorkerToDaemon } from '../src/types.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';

const app = 'cli_merge_boundaries';
const output: WorkerFinalOutput = {
  type: 'final_output', sessionId: 'session_one', turnId: 'om_member',
  lastUuid: 'native_final', content: 'answer', dispatchAttempt: 2,
};
const directories: string[] = [];
const databases: OutputDeliveryJournal[] = [];
function database(dir: string) {
  const db = new OutputDeliveryJournal(dir, app);
  databases.push(db);
  return db;
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) { try { db.close(); } catch { /* already closed for restart */ } }
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), 'required-reply-merge-'));
  directories.push(dir);
  const db = database(dir);
  const sink: OutputSink = { kind: 'im', answerRequired: true, chatId: 'oc', chatType: 'group',
    context: { target: { mode: 'thread', rootMessageId: output.turnId } } };
  db.rememberSink(output.sessionId!, output.turnId, sink);
  const ds = { larkAppId: app, session: { sessionId: output.sessionId, status: 'active' } } as DaemonSession;
  // Execute production functions with real durable stores; only cosmetic/network
  // boundaries are spies. The caller already owns the mainline card pipeline.
  const scope: Record<string, any> = {
    config: { session: { dataDir: dir } }, TurnSendLedger, readHistoricalSink,
    INTERNAL_BRIDGE_FINAL_REJECTION, logger: { warn: vi.fn() },
    replyCardModeFor: () => 'unified', retireReplyCardDisplay: vi.fn(async () => true),
    settleTurnReplyCardTerminal: vi.fn(async () => {}), finalizeCotMessage: vi.fn(),
    cotMessageFinishStatus: () => undefined, hasCotMessageForTurn: () => true,
    tr: () => 'pending', localeForBot: () => 'en',
  };
  for (const name of ['requiredReplyDisplayDecision', 'settleCurrentTurnDisplay', 'settleHistoricalTurnDisplay']) {
    scope[name] = loadWorkerPoolFunction(name, scope);
  }
  const msg: Extract<WorkerToDaemon, { type: 'turn_terminal' }> = {
    type: 'turn_terminal', sessionId: output.sessionId!, turnId: output.turnId,
    dispatchAttempt: 2, status: 'completed',
  };
  const current = (decision?: unknown) => scope.settleCurrentTurnDisplay(
    ds, msg, db, vi.fn(), () => true, false, vi.fn(), { cardHandled: true, ...(decision ? { decision } : {}) });
  const historical = (journal = db, decision?: unknown) => scope.settleHistoricalTurnDisplay(
    ds, msg, journal, vi.fn(), () => true, true, decision);
  const reject = () => {
    const record = db.accept(outputSnapshot(app, output), sink);
    const owner = db.newOwner();
    expect(db.claim(record.id, owner)).toBe(true);
    expect(db.rejectTerminal(record.id, owner, INTERNAL_BRIDGE_FINAL_REJECTION)).toBe(true);
  };
  return { dir, db, sink, ds, scope, msg, current, historical, reject };
}

it('retains the hold through cancelled delivery and settles once after reopening a rejected output', async () => {
  const { dir, db, sink, ds, scope, current, historical } = fixture();
  const record = db.accept(outputSnapshot(app, output), sink);
  let owned = true;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const settled = vi.fn();
  const error = vi.fn();
  const work = new OutputDeliveryCoordinator(db).deliver(record, {
    owns: () => owned,
    process: async (_record, control) => {
      await pending;
      if (!control.owns()) throw new Error('cancelled');
      return { status: 'delivered', messageId: 'om_unexpected' };
    }, settled, error,
  });
  current();
  owned = false;
  release();
  await work;
  expect(settled).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledOnce();
  expect(db.read(record.id)?.state).toBe('blocked');
  expect(scope.finalizeCotMessage).not.toHaveBeenCalled();
  expect(ds.requiredReplyCotHolds?.size).toBe(1);
  db.close();
  const reopened = database(dir);
  await vi.advanceTimersByTimeAsync(6000);
  const owner = reopened.newOwner();
  expect(reopened.claim(record.id, owner)).toBe(true);
  expect(reopened.rejectTerminal(record.id, owner, INTERNAL_BRIDGE_FINAL_REJECTION)).toBe(true);
  await historical(reopened);
  expect(ds.requiredReplyCotHolds).toBeUndefined();
  expect(scope.finalizeCotMessage).toHaveBeenCalledExactlyOnceWith(ds, output.turnId, 'failed', 2);
  expect(scope.settleTurnReplyCardTerminal).not.toHaveBeenCalled();
  expect(scope.retireReplyCardDisplay).not.toHaveBeenCalled();
});

it('waits for a leased sibling to settle before closing an internally rejected turn', async () => {
  const { db, sink, ds, scope, msg, current, historical, reject } = fixture();
  reject();
  const sibling = db.accept(outputSnapshot(app, { ...output, lastUuid: 'sibling' }), sink);
  expect(db.claim(sibling.id, 'old', Date.now(), 5000)).toBe(true);
  expect(scope.requiredReplyDisplayDecision(ds, msg, db)).toMatchObject({ missing: false, pending: true });
  current();
  expect(scope.finalizeCotMessage).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5001);
  const owner = db.newOwner();
  expect(db.claim(sibling.id, owner)).toBe(true);
  expect(db.complete(sibling.id, owner, { status: 'suppressed' })).toBe(true);
  const decision = scope.requiredReplyDisplayDecision(ds, msg, db);
  expect(decision).toMatchObject({ missing: true, pending: false });
  await historical(db, decision);
  expect(ds.requiredReplyCotHolds).toBeUndefined();
  expect(scope.finalizeCotMessage).toHaveBeenCalledExactlyOnceWith(ds, output.turnId, 'failed', 2);
});

it.each(['exact', 'wrong attempt', 'missing member'] as const)(
  'uses durable host membership evidence without a second card publication (%s)', async evidenceKind => {
    const { dir, db, ds, scope, msg, current, reject } = fixture();
    const ledger = new TurnSendLedger(dir);
    const hostKey = { larkAppId: app, sessionId: output.sessionId!, turnId: 'om_host', dispatchAttempt: 3 };
    await ledger.execute(hostKey, 'final', 'host', async () => 'om_host_reply', {
      fenced: true,
      resolveSettledAbsorbedTurnIds: () => evidenceKind === 'missing member' ? ['om_other'] : [output.turnId],
    });
    reject();
    // Same evidence contract as the host-settlement caller: the receipt alone
    // is insufficient without the exact host attempt and member membership.
    const evidence = () => {
      const record = ledger.read(hostKey);
      return record?.dispatchAttempt === (evidenceKind === 'wrong attempt' ? 4 : 3)
        && record.final?.settledAbsorbedTurnIds?.includes(output.turnId) === true;
    };
    const answered = evidenceKind === 'exact';
    const decision = scope.requiredReplyDisplayDecision(ds, msg, db, evidence);
    expect(decision).toMatchObject({ hasReply: answered, missing: !answered, pending: false });
    current(decision);
    expect(scope.finalizeCotMessage).toHaveBeenCalledExactlyOnceWith(ds, output.turnId, answered ? 'completed' : 'failed', 2);
    expect(scope.settleTurnReplyCardTerminal).not.toHaveBeenCalled();
    expect(scope.retireReplyCardDisplay).not.toHaveBeenCalled();
  },
);

it('silently retires unified card and closes CoT cleanly without requiredReplyCotHolds on scheduled_wait', async () => {
  const { db, ds, scope, msg } = fixture();
  const scheduledMsg: Extract<WorkerToDaemon, { type: 'turn_terminal' }> = {
    ...msg,
    outputDisposition: 'scheduled_wait',
  };
  const decision = scope.requiredReplyDisplayDecision(ds, scheduledMsg, db);
  expect(decision).toEqual({
    requiresReply: true,
    hasReply: false,
    missing: false,
    pending: false,
    scheduledWait: true,
  });

  const publishMissing = vi.fn();
  const result = scope.settleCurrentTurnDisplay(
    ds, scheduledMsg, db, vi.fn(), () => true, false, publishMissing, { decision },
  );
  await result.settleCard;
  expect(result.waitingForReply).toBe(false);
  expect(result.requiredReplyMissing).toBe(false);
  expect(publishMissing).not.toHaveBeenCalled();
  expect(ds.requiredReplyCotHolds).toBeUndefined();
  expect(scope.finalizeCotMessage).toHaveBeenCalledExactlyOnceWith(ds, output.turnId, 'completed', 2);
  expect(scope.settleTurnReplyCardTerminal).not.toHaveBeenCalled();
  expect(scope.retireReplyCardDisplay).toHaveBeenCalledExactlyOnceWith(
    ds,
    { turnId: output.turnId, dispatchAttempt: 2, silent: true, preserveCot: true },
    expect.any(Function),
    expect.any(Function),
  );

  // Historical path also silently retires instead of showing required_reply_pending.
  scope.retireReplyCardDisplay.mockClear();
  await scope.settleHistoricalTurnDisplay(ds, scheduledMsg, db, vi.fn(), () => true, false, decision);
  expect(scope.retireReplyCardDisplay).toHaveBeenCalledExactlyOnceWith(
    ds,
    { turnId: output.turnId, dispatchAttempt: 2, silent: true, preserveCot: true },
    expect.any(Function),
    expect.any(Function),
  );
});

it('settles normally on scheduled_wait when an explicit final receipt already exists in TurnSendLedger', async () => {
  const { dir, db, ds, scope, msg } = fixture();
  const ledger = new TurnSendLedger(dir);
  await ledger.execute(
    { larkAppId: app, sessionId: output.sessionId!, turnId: output.turnId, dispatchAttempt: 2 },
    'final',
    '已设置 45 秒提醒',
    async () => 'om_explicit_final',
    { fenced: true },
  );
  const scheduledMsg: Extract<WorkerToDaemon, { type: 'turn_terminal' }> = {
    ...msg,
    outputDisposition: 'scheduled_wait',
  };
  const decision = scope.requiredReplyDisplayDecision(ds, scheduledMsg, db);
  expect(decision).toEqual({
    requiresReply: true,
    hasReply: true,
    missing: false,
    pending: false,
    scheduledWait: false,
  });
  const result = scope.settleCurrentTurnDisplay(
    ds, scheduledMsg, db, vi.fn(), () => true, false, vi.fn(), { decision },
  );
  await result.settleCard;
  expect(scope.settleTurnReplyCardTerminal).toHaveBeenCalledOnce();
  expect(scope.retireReplyCardDisplay).not.toHaveBeenCalled();
});

it('silently retires unified card on scheduled_wait even when answerRequired is false (non-durable / peer-bot IM turns)', async () => {
  const { dir, db, ds, scope, msg } = fixture();
  const nonRequiredTurnId = 'om_non_required';
  const nonRequiredSink: OutputSink = {
    kind: 'im',
    answerRequired: false,
    chatId: 'oc',
    chatType: 'group',
    context: { target: { mode: 'thread', rootMessageId: nonRequiredTurnId } },
  };
  db.rememberSink(output.sessionId!, nonRequiredTurnId, nonRequiredSink);
  const scheduledMsg: Extract<WorkerToDaemon, { type: 'turn_terminal' }> = {
    ...msg,
    turnId: nonRequiredTurnId,
    outputDisposition: 'scheduled_wait',
  };
  const decision = scope.requiredReplyDisplayDecision(ds, scheduledMsg, db);
  expect(decision).toEqual({
    requiresReply: false,
    hasReply: false,
    missing: false,
    pending: false,
    scheduledWait: true,
  });

  const result = scope.settleCurrentTurnDisplay(
    ds, scheduledMsg, db, vi.fn(), () => true, false, vi.fn(), { decision },
  );
  await result.settleCard;
  expect(scope.settleTurnReplyCardTerminal).not.toHaveBeenCalled();
  expect(scope.retireReplyCardDisplay).toHaveBeenCalledExactlyOnceWith(
    ds,
    { turnId: nonRequiredTurnId, dispatchAttempt: 2, silent: true, preserveCot: true },
    expect.any(Function),
    expect.any(Function),
  );

  // If an explicit final already landed in TurnSendLedger, settle normally.
  scope.retireReplyCardDisplay.mockClear();
  const ledger = new TurnSendLedger(dir);
  await ledger.execute(
    { larkAppId: app, sessionId: output.sessionId!, turnId: nonRequiredTurnId, dispatchAttempt: 2 },
    'final',
    '已显式回复',
    async () => 'om_explicit_non_req',
    { fenced: true },
  );
  const answeredDecision = scope.requiredReplyDisplayDecision(ds, scheduledMsg, db);
  expect(answeredDecision).toEqual({
    requiresReply: false,
    hasReply: true,
    missing: false,
    pending: false,
    scheduledWait: false,
  });
  const answeredResult = scope.settleCurrentTurnDisplay(
    ds, scheduledMsg, db, vi.fn(), () => true, false, vi.fn(), { decision: answeredDecision },
  );
  await answeredResult.settleCard;
  expect(scope.settleTurnReplyCardTerminal).toHaveBeenCalledOnce();
  expect(scope.retireReplyCardDisplay).not.toHaveBeenCalled();
});
