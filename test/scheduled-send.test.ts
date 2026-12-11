import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  feedbackPolicyForScheduledSend,
  reconcileScheduledDelivery,
  recordScheduledSessionRun,
  recordScheduledProtectedHandoffUnknown,
  ScheduleSendAttempt,
  scheduledTurnsOfCurrentRuns,
  settleScheduledSessionRun,
  settleScheduledSend,
} from '../src/core/scheduled-send.js';
import { TURN_SEND_LEDGER_COMPLETED_RETENTION_MS, TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { ProtectedResultStore, type ProtectedResultContext } from '../src/services/protected-result-store.js';
import type { Session } from '../src/types.js';

const turnId = 'schedule:abcdef12:12345678-1234-1234-1234-123456789abc';
const session = { sessionId: 'scheduled-session', larkAppId: 'cli_app', chatId: 'oc_chat',
  scheduledRun: { taskId: 'abcdef12', runId: 'run-1', turnId } } as Session;
const key = { sessionId: session.sessionId, larkAppId: session.larkAppId!, turnId };
const roots: string[] = [];
const dir = () => { const root = mkdtempSync(join(tmpdir(), 'schedule-send-')); roots.push(root); return root; };
function protectedDelivery(dataDir: string, sourceTurnId = turnId) {
  const context: ProtectedResultContext = { appId: session.larkAppId!, pluginId: 'synthetic-plugin',
    sessionId: session.sessionId, turnId: sourceTurnId, ownerUnionId: 'on_owner', chatId: session.chatId! };
  const deliveryId = 'delivery_schedule';
  const store = new ProtectedResultStore(dataDir);
  store.begin(context, deliveryId, 'a'.repeat(64));
  return { store, context, deliveryId };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('scheduled feedback policy', () => {
  it('omits requester feedback only for a verified ownerless scheduled turn', () => {
    const policy = { audience: 'requester' as const };
    const input = { policy, session, authenticatedTurnId: turnId };
    expect(feedbackPolicyForScheduledSend(input)).toBeUndefined();
    expect(feedbackPolicyForScheduledSend({ ...input, authenticatedTurnId: undefined })).toEqual(policy);
    expect(feedbackPolicyForScheduledSend({ ...input, authenticatedTurnId: 'om_human' })).toEqual(policy);
    expect(feedbackPolicyForScheduledSend({ ...input, session: { ...session, scheduledRun: undefined } })).toEqual(policy);
    expect(feedbackPolicyForScheduledSend({ ...input, requesterSubjectId: 'ou_claimant' })).toEqual(policy);
    expect(feedbackPolicyForScheduledSend({ ...input, policy: { audience: 'everyone' } })).toEqual({ audience: 'everyone' });
    expect(feedbackPolicyForScheduledSend({ ...input, policy: { audience: 'reviewers' } })).toEqual({ audience: 'reviewers' });
  });
});

describe('scheduled run binding retention', () => {
  it('keeps an outstanding dashboard binding past 100 newer runs and returns it to settled history on settlement', () => {
    const dashboardTurn = 'schedule:abcdef12:bbbbbbbb-1234-1234-1234-123456789abc';
    const reused = { sessionId: 's', larkAppId: 'cli_app', chatId: 'oc_chat' } as Session;
    recordScheduledSessionRun(reused, { taskId: 'abcdef12', runId: 'run-0', turnId: dashboardTurn, trigger: 'dashboard' });
    for (let n = 1; n <= 100; n++) {
      const nextTurn = `schedule:abcdef12:${n.toString(16).padStart(8, '0')}-1234-1234-1234-123456789abc`;
      recordScheduledSessionRun(reused, { taskId: 'abcdef12', runId: `run-${n}`, turnId: nextTurn, trigger: 'scheduler' });
      settleScheduledSessionRun(reused, nextTurn);
    }
    expect(reused.scheduledRuns?.[dashboardTurn]).toMatchObject({ runId: 'run-0', trigger: 'dashboard' });
    expect(reused.scheduledRunOutstanding?.[dashboardTurn]).toBe(true);
    expect(settleScheduledSessionRun(reused, dashboardTurn)).toBe(true);
    expect(reused.scheduledRuns?.[dashboardTurn]).toMatchObject({ runId: 'run-0', trigger: 'dashboard' });
    expect(reused.scheduledRunOutstanding?.[dashboardTurn]).toBeUndefined();
    for (let n = 101; n <= 200; n++) {
      const nextTurn = `schedule:abcdef12:${n.toString(16).padStart(8, '0')}-1234-1234-1234-123456789abc`;
      recordScheduledSessionRun(reused, { taskId: 'abcdef12', runId: `run-${n}`, turnId: nextTurn, trigger: 'scheduler' });
      settleScheduledSessionRun(reused, nextTurn);
    }
    expect(reused.scheduledRuns?.[dashboardTurn]).toBeUndefined();
  });

  it('keeps a just-settled run readable for late delivery failure reconciliation', () => {
    const dataDir = dir();
    const reused = { sessionId: 's', larkAppId: 'cli_app', chatId: 'oc_chat' } as Session;
    recordScheduledSessionRun(reused, session.scheduledRun!);
    new ScheduleSendAttempt(dataDir, reused, turnId).fail(new Error('provider rejected'));
    for (let n = 1; n <= 100; n++) {
      const nextTurn = `schedule:abcdef12:${n.toString(16).padStart(8, '0')}-1234-1234-1234-123456789abc`;
      recordScheduledSessionRun(reused, { taskId: 'abcdef12', runId: `run-${n}`, turnId: nextTurn, trigger: 'scheduler' });
      settleScheduledSessionRun(reused, nextTurn);
    }
    expect(settleScheduledSend(dataDir, reused, turnId)).toMatchObject({ state: 'failed', runId: 'run-1' });
    expect(settleScheduledSessionRun(reused, turnId)).toBe(true);
    expect(settleScheduledSend(dataDir, reused, turnId)).toMatchObject({ state: 'failed', runId: 'run-1' });
  });
});

describe('scheduled send settlement', () => {
  it('retains the exact older execution when a reused session receives another scheduled turn', () => {
    const dataDir = dir();
    const reused = { ...session };
    recordScheduledSessionRun(reused, session.scheduledRun!);
    new ScheduleSendAttempt(dataDir, reused, turnId).fail(new Error('first run failed'));
    recordScheduledSessionRun(reused, { taskId: 'abcdef12', runId: 'run-2',
      turnId: 'schedule:abcdef12:aaaaaaaa-1234-1234-1234-123456789abc' });
    expect(settleScheduledSend(dataDir, reused, turnId)).toMatchObject({ state: 'failed', runId: 'run-1' });
    expect(settleScheduledSend(dataDir, reused, reused.scheduledRun!.turnId)).toEqual({ state: 'silent' });
  });
  it('reports definite preflight rejection, but leaves silence and stale terminals alone', () => {
    const dataDir = dir();
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({ state: 'silent' });
    const attempt = new ScheduleSendAttempt(dataDir, session, turnId);
    attempt.fail(new Error('requester missing'));
    expect(settleScheduledSend(dataDir, session, turnId)).toMatchObject({ state: 'failed',
      errorCode: 'schedule_send_rejected', error: 'requester missing', runId: 'run-1' });
    expect(settleScheduledSend(dataDir, session, 'om_other')).toEqual({ state: 'ignored' });
  });

  it('keeps an uncertain provider call unknown across a later rejected attempt', () => {
    const dataDir = dir();
    const attempt = new ScheduleSendAttempt(dataDir, session, turnId);
    attempt.providerRequestStarted();
    attempt.fail(new Error('timeout'));
    new ScheduleSendAttempt(dataDir, session, turnId).fail(new Error('later preflight rejected'));
    expect(settleScheduledSend(dataDir, session, turnId)).toMatchObject({ state: 'failed',
      errorCode: 'schedule_send_unknown' });
  });

  it('prefers a real final receipt over a rejected send and recognizes raw-card publication', async () => {
    const dataDir = dir();
    new ScheduleSendAttempt(dataDir, session, turnId).fail(new Error('first rejection'));
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute(key, 'final', 'raw card', async () => 'om_delivered');
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({ state: 'delivered', messageId: 'om_delivered' });
  });

  it('accounts a fenced publication with no sidecar as unknown instead of silent', async () => {
    const dataDir = dir();
    // Hard-kill equivalent: the fenced publication is persisted, the dispatch
    // dies before any catch can write a failure sidecar.
    await new TurnSendLedger(dataDir).execute(
      key, 'final', 'maybe delivered',
      async () => { throw new Error('process killed after provider request'); },
      { fenced: true }).catch(() => undefined);
    expect(settleScheduledSend(dataDir, session, turnId)).toMatchObject({ state: 'failed',
      runId: 'run-1', errorCode: 'schedule_send_unknown' });
  });

  it('accounts an in-flight chunk marker without a sidecar as unknown', () => {
    const dataDir = dir();
    const ledger = new TurnSendLedger(dataDir);
    mkdirSync(dirname(ledger.recordPath(key)), { recursive: true });
    writeFileSync(ledger.recordPath(key), JSON.stringify({
      ...key, version: 1,
      nonIdempotentSequence: { fingerprint: 'fp', target: 'oc_chat',
        stepCount: 3, completedSteps: 1, inFlightStep: 1 },
    } satisfies import('../src/services/turn-send-ledger.js').TurnSendLedgerRecord));
    expect(settleScheduledSend(dataDir, session, turnId)).toMatchObject({ state: 'failed',
      errorCode: 'schedule_send_unknown' });
  });

  it('reconciles an unknown publication once a final receipt later lands', async () => {
    const dataDir = dir();
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute(key, 'final', 'late answer',
      async () => { throw new Error('killed mid-flight'); }, { fenced: true }).catch(() => undefined);
    expect(settleScheduledSend(dataDir, session, turnId).state).toBe('failed');
    await ledger.execute(key, 'final', 'late answer', async () => 'om_late');
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({ state: 'delivered', messageId: 'om_late' });
  });

  it('accounts a protected unknown final as unknown instead of silent', () => {
    const dataDir = dir();
    const protectedResult = protectedDelivery(dataDir);
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId, { status: 'unknown' });
    expect(settleScheduledSend(dataDir, session, turnId)).toMatchObject({
      state: 'failed', taskId: 'abcdef12', runId: 'run-1', errorCode: 'schedule_send_unknown',
    });
  });

  it('accounts an unacknowledged worker protected handoff as unknown without requiring runId in the worker', () => {
    const dataDir = dir();
    recordScheduledProtectedHandoffUnknown(dataDir, {
      sessionId: session.sessionId, larkAppId: session.larkAppId!,
    }, turnId);
    expect(settleScheduledSend(dataDir, session, turnId)).toMatchObject({
      state: 'failed', taskId: 'abcdef12', runId: 'run-1', errorCode: 'schedule_send_unknown',
    });
  });

  it('prefers an ordinary final receipt over protected settlement records', async () => {
    const dataDir = dir();
    const protectedResult = protectedDelivery(dataDir);
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId, { status: 'unknown' });
    await new TurnSendLedger(dataDir).execute(key, 'final', 'ordinary final', async () => 'om_ordinary_final');
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({
      state: 'delivered', messageId: 'om_ordinary_final',
    });
  });

  it('observes a pending-to-delivered protected transition from one snapshot', () => {
    const dataDir = dir();
    const protectedResult = protectedDelivery(dataDir);
    const indices = (ProtectedResultStore.prototype as any).indices;
    let reads = 0;
    const spy = vi.spyOn(ProtectedResultStore.prototype as any, 'indices').mockImplementation(function (this: ProtectedResultStore) {
      const snapshot = indices.call(this);
      reads++;
      if (reads === 1) {
        // Simulate another process completing the record between two legacy
        // reads: the pending snapshot must still produce unknown, never silent.
        const writer = new ProtectedResultStore(dataDir);
        writer.update(protectedResult.context, protectedResult.deliveryId,
          { message: { messageId: 'om_late_primary', kind: 'primary' } });
        writer.update(protectedResult.context, protectedResult.deliveryId, { status: 'delivered' });
      }
      return snapshot;
    });
    try {
      expect(settleScheduledSend(dataDir, session, turnId)).toMatchObject({
        state: 'failed', errorCode: 'schedule_send_unknown',
      });
      expect(reads).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('uses the primary protected receipt when no ordinary final exists', () => {
    const dataDir = dir();
    const protectedResult = protectedDelivery(dataDir);
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId,
      { message: { messageId: 'om_protected_attachment', kind: 'attachment' } });
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId,
      { message: { messageId: 'om_protected_primary', kind: 'primary' } });
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId, { status: 'delivered' });
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({
      state: 'delivered', messageId: 'om_protected_primary',
    });
  });

  it.each(['rejected', 'publication', 'inflight'] as const)('prefers a completed protected final over an earlier %s ordinary outcome', async mode => {
    const dataDir = dir();
    if (mode === 'rejected') new ScheduleSendAttempt(dataDir, session, turnId).fail(new Error('earlier rejection'));
    if (mode === 'publication') {
      await new TurnSendLedger(dataDir).execute(key, 'final', 'uncertain ordinary final',
        async () => { throw new Error('provider outcome lost'); }, { fenced: true }).catch(() => undefined);
    }
    const protectedResult = protectedDelivery(dataDir);
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId,
      { message: { messageId: 'om_protected_completed', kind: 'primary' } });
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId, { status: 'delivered' });
    expect(settleScheduledSend(dataDir, session, turnId,
      mode === 'inflight' ? { daemonDelivering: true, expired: true } : {})).toEqual({
      state: 'delivered', messageId: 'om_protected_completed',
    });
  });

  it('does not turn an earlier definite rejection into success while a protected final is uncertain', () => {
    const dataDir = dir();
    new ScheduleSendAttempt(dataDir, session, turnId).fail(new Error('ordinary preflight rejected'));
    const protectedResult = protectedDelivery(dataDir);
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId, { status: 'unknown' });
    expect(settleScheduledSend(dataDir, session, turnId)).toMatchObject({
      state: 'failed', errorCode: 'schedule_send_unknown',
    });
  });

  it('ignores a corrupt protected index belonging to an unrelated chat', () => {
    const dataDir = dir();
    mkdirSync(join(dataDir, 'protected-results-v1'), { mode: 0o700 });
    writeFileSync(join(dataDir, 'protected-results-v1', `${'0'.repeat(64)}.json`), 'not json');
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({ state: 'silent' });
  });

  it('settles unknown rather than abandoning accounting when the current chat protected index is unreadable', () => {
    const dataDir = dir();
    protectedDelivery(dataDir);
    const indexDirectory = join(dataDir, 'protected-results-v1');
    for (const name of readdirSync(indexDirectory)) writeFileSync(join(indexDirectory, name), 'not json');
    expect(settleScheduledSend(dataDir, session, turnId)).toMatchObject({
      state: 'failed', errorCode: 'schedule_send_unknown',
    });
  });

  it('finds a completed protected final in the original chat index after session transfer', () => {
    const dataDir = dir();
    const protectedResult = protectedDelivery(dataDir);
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId,
      { message: { messageId: 'om_before_transfer', kind: 'primary' } });
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId, { status: 'delivered' });
    writeFileSync(join(dataDir, 'protected-results-v1', `${'0'.repeat(64)}.json`), 'unrelated corrupt index');
    const transferred = { ...session, chatId: 'oc_transferred' } as Session;
    expect(settleScheduledSend(dataDir, transferred, turnId)).toEqual({
      state: 'delivered', messageId: 'om_before_transfer', targetChatId: 'oc_chat',
    });
  });

  it.each(['unknown', 'object-only', 'corrupt-current'] as const)('keeps original-chat completed precedence over transferred current %s', async mode => {
    const dataDir = dir();
    const protectedResult = protectedDelivery(dataDir);
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId,
      { message: { messageId: 'om_original_primary', kind: 'primary' } });
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId, { status: 'delivered' });
    const transferred = { ...session, chatId: 'oc_transferred', projectRouteRevision: 2 } as Session;
    const indexDirectory = join(dataDir, 'protected-results-v1');
    const before = readdirSync(indexDirectory);
    const currentContext = { ...protectedResult.context, chatId: transferred.chatId };
    protectedResult.store.begin(currentContext, 'delivery_current_chat', 'b'.repeat(64));
    if (mode === 'unknown') {
      protectedResult.store.update(currentContext, 'delivery_current_chat', { status: 'unknown' });
    } else if (mode === 'object-only') {
      protectedResult.store.registerObject(currentContext, 'delivery_current_chat', { kind: 'document', id: 'doc_current' });
      protectedResult.store.completeObjects(currentContext, 'delivery_current_chat');
    } else {
      const currentIndex = readdirSync(indexDirectory).find(name => !before.includes(name))!;
      writeFileSync(join(indexDirectory, currentIndex), 'current chat damage');
    }
    expect(settleScheduledSend(dataDir, transferred, turnId)).toEqual({
      state: 'delivered', messageId: 'om_original_primary', targetChatId: 'oc_chat',
    });
  });

  it('does not downgrade an unreadable original-chat index to silence after transfer', () => {
    const dataDir = dir();
    const protectedResult = protectedDelivery(dataDir);
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId,
      { message: { messageId: 'om_original_primary', kind: 'primary' } });
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId, { status: 'delivered' });
    const transferred = { ...session, chatId: 'oc_transferred', projectRouteRevision: 2 } as Session;
    const indexDirectory = join(dataDir, 'protected-results-v1');
    for (const name of readdirSync(indexDirectory)) writeFileSync(join(indexDirectory, name), 'original chat damage');
    expect(settleScheduledSend(dataDir, transferred, turnId)).toMatchObject({
      state: 'failed', errorCode: 'schedule_send_unknown',
    });
  });

  it('does not let another turn protected unknown change ordinary silence', () => {
    const dataDir = dir();
    const otherTurn = 'schedule:abcdef12:aaaaaaaa-1234-1234-1234-123456789abc';
    const protectedResult = protectedDelivery(dataDir, otherTurn);
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId, { status: 'unknown' });
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({ state: 'silent' });
  });

  it('keeps an object-only protected delivery silent because it has no primary message receipt', () => {
    const dataDir = dir();
    const protectedResult = protectedDelivery(dataDir);
    protectedResult.store.registerObject(protectedResult.context, protectedResult.deliveryId,
      { kind: 'document', id: 'doc_schedule' });
    protectedResult.store.completeObjects(protectedResult.context, protectedResult.deliveryId);
    expect(protectedResult.store.status(protectedResult.context, protectedResult.deliveryId).status).toBe('delivered');
    expect(protectedResult.store.completedFinal(session.larkAppId!, session.sessionId, turnId)).toBeUndefined();
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({ state: 'silent' });
  });

  it('retains an ordinary final while matching protected unknown still needs its precedence', async () => {
    const dataDir = dir();
    const protectedResult = protectedDelivery(dataDir);
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId, { status: 'unknown' });
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute(key, 'final', 'ordinary final', async () => 'om_ordinary_final');
    expect(await ledger.pruneCompleted(Date.now() + TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 1))
      .toEqual({ removed: 0, retained: 1 });
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({
      state: 'delivered', messageId: 'om_ordinary_final',
    });
  });

  it('prunes an expired human ordinary final whose protected uncertainty cannot affect scheduled settlement', async () => {
    const dataDir = dir();
    const humanTurn = 'om_human_turn';
    const protectedResult = protectedDelivery(dataDir, humanTurn);
    protectedResult.store.update(protectedResult.context, protectedResult.deliveryId, { status: 'unknown' });
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute({ ...key, turnId: humanTurn }, 'final', 'ordinary human final', async () => 'om_human_final');
    expect(await ledger.pruneCompleted(Date.now() + TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 1))
      .toEqual({ removed: 1, retained: 0 });
    expect(settleScheduledSend(dataDir, session, humanTurn)).toEqual({ state: 'ignored' });
  });

  it('prunes an ordinary final when a completed protected primary already settles delivered despite another uncertain arm', async () => {
    const dataDir = dir();
    const completed = protectedDelivery(dataDir);
    completed.store.update(completed.context, completed.deliveryId,
      { message: { messageId: 'om_protected_complete', kind: 'primary' } });
    completed.store.update(completed.context, completed.deliveryId, { status: 'delivered' });
    completed.store.begin(completed.context, 'delivery_schedule_uncertain', 'b'.repeat(64));
    completed.store.update(completed.context, 'delivery_schedule_uncertain', { status: 'unknown' });
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute(key, 'final', 'ordinary final', async () => 'om_ordinary_final');
    expect(await ledger.pruneCompleted(Date.now() + TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 1))
      .toEqual({ removed: 1, retained: 0 });
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({
      state: 'delivered', messageId: 'om_protected_complete',
    });
  });
});

describe('scheduled send still being delivered', () => {
  it('waits while a sender holds the record inside its provider call, then settles its receipt', async () => {
    const dataDir = dir();
    let finish: ((messageId: string) => void) | undefined;
    const send = new TurnSendLedger(dataDir).execute(key, 'final', 'slow answer',
      () => new Promise<string>(resolve => { finish = resolve; }), { fenced: true });
    while (!finish) await new Promise(resolve => setTimeout(resolve, 5));
    new ScheduleSendAttempt(dataDir, session, turnId).fail(new Error('earlier attempt rejected'));
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({ state: 'in_flight' });
    expect(settleScheduledSend(dataDir, session, turnId, { expired: true })).toMatchObject({
      state: 'failed', runId: 'run-1', errorCode: 'schedule_send_unknown' });
    finish('om_slow');
    await send;
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({ state: 'delivered', messageId: 'om_slow' });
  });

  it('keeps the daemon delivery pending between attempts, but a receipt still settles it', async () => {
    const dataDir = dir();
    const ledger = new TurnSendLedger(dataDir);
    await ledger.execute(key, 'final', 'answer',
      async () => { throw new Error('transient'); }, { fenced: true }).catch(() => undefined);
    expect(settleScheduledSend(dataDir, session, turnId).state).toBe('failed');
    expect(settleScheduledSend(dataDir, session, turnId, { daemonDelivering: true })).toEqual({ state: 'in_flight' });
    await ledger.execute(key, 'final', 'answer', async () => 'om_retry');
    expect(settleScheduledSend(dataDir, session, turnId, { daemonDelivering: true }))
      .toEqual({ state: 'delivered', messageId: 'om_retry' });
  });
});

describe('scheduled delivery accounting', () => {
  function accounting(current: boolean, logged = true) {
    const writes: string[] = [];
    return { writes, deps: {
      recordFailure: (_taskId: string, _runId: string, _error: string, code: string) => { writes.push(`task:${code}`); return current; },
      recordDelivered: () => { writes.push('task:delivered'); return current; },
      markRunLogFailed: () => { writes.push('log:failed'); return logged; },
      markRunLogDelivered: () => { writes.push('log:delivered'); return logged; },
    } };
  }

  it('routes protected unknown and delivered receipts into task accounting and execution logs', () => {
    const unknownDir = dir();
    const unknownResult = protectedDelivery(unknownDir);
    unknownResult.store.update(unknownResult.context, unknownResult.deliveryId, { status: 'unknown' });
    const failed = accounting(true);
    expect(reconcileScheduledDelivery(unknownDir, session, turnId, {}, failed.deps))
      .toMatchObject({ next: 'settled', delivery: { state: 'failed', errorCode: 'schedule_send_unknown' } });
    expect(failed.writes).toEqual(['task:schedule_send_unknown', 'log:failed']);

    const deliveredDir = dir();
    const deliveredResult = protectedDelivery(deliveredDir);
    deliveredResult.store.update(deliveredResult.context, deliveredResult.deliveryId,
      { message: { messageId: 'om_protected_primary', kind: 'primary' } });
    deliveredResult.store.update(deliveredResult.context, deliveredResult.deliveryId, { status: 'delivered' });
    const delivered = accounting(true);
    expect(reconcileScheduledDelivery(deliveredDir, session, turnId, {}, delivered.deps))
      .toEqual({ next: 'settled', delivery: { state: 'delivered', messageId: 'om_protected_primary' } });
    expect(delivered.writes).toEqual(['task:delivered', 'log:delivered']);
  });

  it('writes the execution log only for the run the task row still owns', async () => {
    const dataDir = dir();
    new ScheduleSendAttempt(dataDir, session, turnId).fail(new Error('rejected'));
    const superseded = accounting(false);
    expect(reconcileScheduledDelivery(dataDir, session, turnId, {}, superseded.deps))
      .toMatchObject({ next: 'settled', superseded: true });
    expect(superseded.writes).toEqual(['task:schedule_send_rejected']);
    const owned = accounting(true);
    expect(reconcileScheduledDelivery(dataDir, session, turnId, {}, owned.deps)).toMatchObject({ next: 'settled' });
    expect(owned.writes).toEqual(['task:schedule_send_rejected', 'log:failed']);
    await new TurnSendLedger(dataDir).execute(key, 'final', 'late', async () => 'om_late');
    const lateSuperseded = accounting(false);
    reconcileScheduledDelivery(dataDir, session, turnId, {}, lateSuperseded.deps);
    expect(lateSuperseded.writes).toEqual(['task:delivered']);
  });

  it('asks for another pass while the execution-log row is missing, and writes nothing while in flight', () => {
    const dataDir = dir();
    new ScheduleSendAttempt(dataDir, session, turnId).fail(new Error('rejected'));
    expect(reconcileScheduledDelivery(dataDir, session, turnId, {}, accounting(true, false).deps))
      .toMatchObject({ next: 'retry_log' });
    const inFlight = accounting(true);
    expect(reconcileScheduledDelivery(dataDir, session, turnId, { daemonDelivering: true }, inFlight.deps))
      .toEqual({ next: 'in_flight' });
    expect(inFlight.writes).toEqual([]);
  });

  it('lists for restart reconciliation only the turns whose run is still current', () => {
    const reused = { ...session, scheduledRun: undefined } as Session;
    const later = 'schedule:abcdef12:bbbbbbbb-1234-1234-1234-123456789abc';
    const other = 'schedule:fedcba98:cccccccc-1234-1234-1234-123456789abc';
    recordScheduledSessionRun(reused, { taskId: 'abcdef12', runId: 'run-1', turnId });
    recordScheduledSessionRun(reused, { taskId: 'abcdef12', runId: 'run-2', turnId: later });
    recordScheduledSessionRun(reused, { taskId: 'fedcba98', runId: 'run-8', turnId: other });
    const current: Record<string, string> = { abcdef12: 'run-2', fedcba98: 'run-9' };
    expect(scheduledTurnsOfCurrentRuns([reused], taskId => current[taskId]))
      .toEqual([{ session: reused, turnId: later }]);
  });

  it('lists only the latest turn of a run that a recovery turn continued', () => {
    const recovered = { ...session, scheduledRun: undefined } as Session;
    const recovery = 'schedule:abcdef12:dddddddd-1234-1234-1234-123456789abc';
    recordScheduledSessionRun(recovered, { taskId: 'abcdef12', runId: 'run-1', turnId });
    recordScheduledSessionRun(recovered, { taskId: 'abcdef12', runId: 'run-1', turnId: recovery });
    expect(scheduledTurnsOfCurrentRuns([recovered], () => 'run-1'))
      .toEqual([{ session: recovered, turnId: recovery }]);
  });

  it('stops reporting a failure once the ledger prunes the delivered record it belonged to', async () => {
    const dataDir = dir();
    const ledger = new TurnSendLedger(dataDir);
    new ScheduleSendAttempt(dataDir, session, turnId).fail(new Error('rejected before the retry'));
    await ledger.execute(key, 'final', 'retried', async () => 'om_retried');
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({ state: 'delivered', messageId: 'om_retried' });
    expect(await ledger.pruneCompleted(Date.now() + TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 1))
      .toEqual({ removed: 1, retained: 0 });
    expect(settleScheduledSend(dataDir, session, turnId)).toEqual({ state: 'silent' });
  });
});
