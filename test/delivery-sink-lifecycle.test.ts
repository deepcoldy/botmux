import './helpers/require-fenced-data-dir.js';
import { describe, expect, it } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { CodexAppDeliverySink } from '../src/types.js';
import {
  codexAppSupersededHeadMatchesSuccessor,
  hasSupersededSameConversationFollowUp,
  sameTurnConversation,
} from '../src/core/superseded-turn-origin.js';
import { beginReplyTargetTurn, rehomeReplyTargetState } from '../src/core/reply-target.js';
import {
  recordTurnDeliverySink,
  resolveTurnDeliverySink,
  restoreTurnDeliverySink,
  sameChatReplyDestination,
  snapshotTurnDeliverySink,
  syncTurnDeliverySinkFromLedger,
} from '../src/core/turn-absorption.js';
import {
  appendAcceptedCodexAppDispatch,
  cancelCodexAppDispatch,
  hasUnsettledCodexAppDispatch,
} from '../src/utils/codex-app-dispatch-ledger.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';

function makeDs(contexts: Record<string, any> = {}): DaemonSession {
  return {
    larkAppId: 'app_sink_lifecycle',
    chatId: 'oc_sink_lifecycle',
    chatType: 'group',
    scope: 'chat',
    workerGeneration: 1,
    acceptedInputTurns: new Map(),
    settledInputTurns: new Map(),
    session: {
      sessionId: 'sid_sink_lifecycle',
      larkAppId: 'app_sink_lifecycle',
      chatId: 'oc_sink_lifecycle',
      chatType: 'group',
      scope: 'chat',
      cliId: 'codex-app',
      status: 'active',
      turnReplyContexts: contexts,
      codexAppDispatchLedger: [],
    },
  } as unknown as DaemonSession;
}

function threadContext(turnId: string, rootMessageId: string, sink?: CodexAppDeliverySink, attempt?: number) {
  return {
    target: { mode: 'thread', rootMessageId },
    inThread: true,
    sourceMessageId: turnId,
    ...(sink ? { deliverySink: sink } : {}),
    ...(attempt !== undefined ? { deliverySinkAttempt: attempt } : {}),
  };
}

function beginPair(ds: DaemonSession, root = 'om_sink_root', next = 'om_sink_next'): void {
  beginReplyTargetTurn(ds, undefined, root, new Date().toISOString(), {
    senderOpenId: 'ou_user_a', inThread: false, sourceMessageId: root,
  });
  beginReplyTargetTurn(ds, root, next, new Date().toISOString(), {
    senderOpenId: 'ou_user_a', inThread: true, sourceMessageId: next,
  });
}

function recordPair(ds: DaemonSession, turnId: string, attempt: number, sink: CodexAppDeliverySink): void {
  recordTurnDeliverySink(ds, turnId, sink, attempt);
  ds.session.codexAppDispatchLedger = [
    ...(ds.session.codexAppDispatchLedger ?? []).filter(entry => entry.dispatchAttempt !== attempt),
    {
      dispatchId: `d_${turnId}_${attempt}`,
      turnId,
      dispatchAttempt: attempt,
      state: 'accepted',
      content: `attempt ${attempt}`,
      deliverySink: sink,
    },
  ] as any;
}

describe('durable turn+attempt delivery sink lifecycle', () => {
  it('keeps exact per-attempt evidence after ledger cleanup', () => {
    const ds = makeDs();
    beginPair(ds);
    recordPair(ds, 'om_sink_next', 1, 'suppressed');
    recordPair(ds, 'om_sink_next', 2, 'lark');
    ds.session.codexAppDispatchLedger = [];
    const context = ds.session.turnReplyContexts!.om_sink_next;
    expect(context.deliverySinkByAttempt).toMatchObject({ '1': 'suppressed', '2': 'lark' });
    expect(hasSupersededSameConversationFollowUp(ds, 'om_sink_root', {
      successorTurnId: 'om_sink_next', successorDispatchAttempt: 1,
      successorObservedInTranscript: true, historical: true,
    })).toBe(false);
    expect(hasSupersededSameConversationFollowUp(ds, 'om_sink_root', {
      successorTurnId: 'om_sink_next', successorDispatchAttempt: 2,
      successorObservedInTranscript: true, historical: true,
    })).toBe(true);
  });

  it('unknown remains compatible with public/unknown only, never a concrete non-Lark sink', () => {
    const ds = makeDs({
      om_legacy_public: threadContext('om_legacy_public', 'om_legacy_root'),
      trg_legacy_http: threadContext('trg_legacy_http', 'om_legacy_root', 'http_wait'),
      om_unknown_public: threadContext('om_unknown_public', 'om_legacy_root'),
    });
    ds.pendingWaitPromises = new Map([['trg_legacy_http', {} as any]]);
    expect(sameChatReplyDestination(ds, 'om_legacy_public', 'trg_legacy_http')).toBe(false);
    expect(sameChatReplyDestination(ds, 'om_legacy_public', 'om_unknown_public')).toBe(true);
  });

  it('rollback restores the previous HTTP sink instead of clearing it', () => {
    const ds = makeDs();
    beginPair(ds);
    recordPair(ds, 'om_sink_next', 1, 'http_wait');
    recordPair(ds, 'om_sink_next', 2, 'lark');
    ds.session.codexAppDispatchLedger = [];
    syncTurnDeliverySinkFromLedger(ds, 'om_sink_next', { dispatchAttempt: 2 });
    const context = ds.session.turnReplyContexts!.om_sink_next;
    expect(context.deliverySink).toBe('http_wait');
    expect(context.deliverySinkAttempt).toBe(1);
    expect(context.deliverySinkByAttempt).toMatchObject({ '1': 'http_wait' });
    expect(sameChatReplyDestination(ds, 'om_sink_root', 'om_sink_next')).toBe(false);
  });

  it('same-turn reentry and rehome preserve attempt history', () => {
    const ds = makeDs();
    beginPair(ds);
    recordPair(ds, 'om_sink_next', 2, 'lark');
    beginReplyTargetTurn(ds, 'om_sink_root', 'om_sink_next', new Date().toISOString(), {
      senderOpenId: 'ou_user_a', inThread: true, sourceMessageId: 'om_sink_next',
    });
    expect(ds.session.turnReplyContexts!.om_sink_next.deliverySinkAttempt).toBe(2);
    expect(ds.session.turnReplyContexts!.om_sink_next.deliverySinkByAttempt).toMatchObject({ '2': 'lark' });
    expect(sameTurnConversation(ds, 'om_sink_root', 'om_sink_next', { dispatchAttempt: 1 })).toBe(false);
    expect(sameTurnConversation(ds, 'om_sink_root', 'om_sink_next', { dispatchAttempt: 2 })).toBe(true);

    ds.session.rootMessageId = 'om_rehome_root';
    rehomeReplyTargetState(ds);
    expect(ds.session.turnReplyContexts!.om_sink_next.deliverySinkByAttempt).toMatchObject({ '2': 'lark' });
    expect(resolveTurnDeliverySink(ds, 'om_sink_next', 2)).toBe('lark');
  });

  it('exact active-ledger evidence wins over a newer context summary', () => {
    const ds = makeDs();
    beginPair(ds);
    recordPair(ds, 'om_sink_next', 1, 'lark');
    recordPair(ds, 'om_sink_next', 2, 'suppressed');
    expect(sameTurnConversation(ds, 'om_sink_root', 'om_sink_next', { dispatchAttempt: 1 })).toBe(true);
    expect(sameTurnConversation(ds, 'om_sink_root', 'om_sink_next', { dispatchAttempt: 2 })).toBe(false);
  });

  it('Codex superseded head uses the settled head attempt', () => {
    const ds = makeDs();
    beginPair(ds, 'om_head_root', 'om_head_next');
    const head = {
      dispatchId: 'd_head_1', turnId: 'om_head_root', dispatchAttempt: 1,
      state: 'prepared', content: 'public head', deliverySink: 'lark',
      replyTarget: { mode: 'plain', chatId: 'oc_sink_lifecycle' },
    } as any;
    const next = {
      dispatchId: 'd_next', turnId: 'om_head_next', dispatchAttempt: 2,
      state: 'accepted', content: 'public successor', deliverySink: 'lark',
      replyTarget: { mode: 'thread', rootMessageId: 'om_head_root' },
    } as any;
    ds.session.codexAppDispatchLedger = [
      head,
      { ...head, dispatchId: 'd_head_2', dispatchAttempt: 2, deliverySink: 'suppressed' },
      next,
    ];
    expect(codexAppSupersededHeadMatchesSuccessor(ds, head, next)).toBe(true);
  });

  it('accept persists per-attempt history and restores it on persistence failure', () => {
    const ds = makeDs();
    beginPair(ds);
    recordPair(ds, 'om_sink_next', 1, 'suppressed');
    ds.session.codexAppDispatchLedger = [];
    const before = snapshotTurnDeliverySink(ds, 'om_sink_next');
    const accept = loadWorkerPoolFunction<any>('acceptCodexAppDispatch', {
      getBot: () => ({ config: {} }),
      sessionCliId: () => 'codex-app',
      isCodexAppCliId: () => true,
      randomUUID: () => 'd_accept_2',
      codexAppDeliverySinkForTurn: () => 'lark',
      appendAcceptedCodexAppDispatch,
      codexAppSteerFields: () => ({}),
      recordTurnDeliverySink,
      snapshotTurnDeliverySink,
      restoreTurnDeliverySink,
      sessionStore: { updateSession: () => { throw new Error('EIO'); } },
    });
    expect(() => accept(ds, { content: 'public attempt 2' }, 'om_sink_next', 2, undefined, {})).toThrow('EIO');
    expect(snapshotTurnDeliverySink(ds, 'om_sink_next')).toEqual(before);
    expect(ds.session.codexAppDispatchLedger).toEqual([]);
  });

  it('rollback persistence failure restores ledger and full context history', () => {
    const ds = makeDs();
    beginPair(ds);
    recordPair(ds, 'om_sink_next', 1, 'suppressed');
    recordPair(ds, 'om_sink_next', 2, 'lark');
    ds.session.codexAppDispatchLedger = ds.session.codexAppDispatchLedger!.filter(entry => entry.dispatchAttempt === 2);
    const before = snapshotTurnDeliverySink(ds, 'om_sink_next');
    const rollback = loadWorkerPoolFunction<any>('rollbackAcceptedCodexAppDispatch', {
      cancelCodexAppDispatch,
      hasUnsettledCodexAppDispatch,
      syncTurnDeliverySinkFromLedger,
      snapshotTurnDeliverySink,
      restoreTurnDeliverySink,
      sessionStore: { updateSession: () => { throw new Error('EIO'); } },
      callbacks: {},
      logger: { error: () => undefined },
    });
    expect(rollback(ds, 'd_om_sink_next_2', 'om_sink_next', 2)).toBe(false);
    expect(snapshotTurnDeliverySink(ds, 'om_sink_next')).toEqual(before);
    expect(ds.session.codexAppDispatchLedger).toHaveLength(1);
  });

  it('pre-init fork rollback removes the cancelled attempt and restores prior history', () => {
    const ds = makeDs();
    beginPair(ds);
    recordPair(ds, 'om_sink_next', 1, 'suppressed');
    recordPair(ds, 'om_sink_next', 2, 'lark');
    ds.session.codexAppDispatchLedger = ds.session.codexAppDispatchLedger!.filter(entry => entry.dispatchAttempt === 2);
    const rollback = loadWorkerPoolFunction<any>('rollbackWorkerForkPreInit', {
      cancelCodexAppDispatch,
      syncTurnDeliverySinkFromLedger,
      snapshotTurnDeliverySink,
      restoreTurnDeliverySink,
      restoreQueuedActivationJournal: () => undefined,
      sessionStore: { updateSession: () => undefined },
    });
    rollback(ds, undefined, { dispatchId: 'd_om_sink_next_2', turnId: 'om_sink_next', dispatchAttempt: 2 });
    const context = ds.session.turnReplyContexts!.om_sink_next;
    expect(context.deliverySink).toBe('suppressed');
    expect(context.deliverySinkAttempt).toBe(1);
    expect(context.deliverySinkByAttempt).toMatchObject({ '1': 'suppressed' });
    expect(ds.session.codexAppDispatchLedger).toEqual([]);
  });

  it('attempt-less upgrade rollback does not preserve the cancelled sink', () => {
    const ds = makeDs({
      om_upgrade_legacy: threadContext('om_upgrade_legacy', 'om_upgrade_root', 'http_wait'),
    });
    const previousLedger = [{
      dispatchId: 'd_upgrade_legacy', turnId: 'om_upgrade_legacy',
      state: 'accepted', content: 'attempt-less HTTP', deliverySink: 'http_wait',
    }] as any;
    ds.session.codexAppDispatchLedger = [];
    syncTurnDeliverySinkFromLedger(ds, 'om_upgrade_legacy', {
      dispatchAttempt: undefined,
      previousLedger,
    });
    expect(ds.session.turnReplyContexts!.om_upgrade_legacy.deliverySink).toBeUndefined();
    expect(resolveTurnDeliverySink(ds, 'om_upgrade_legacy')).toBe('unknown');
  });

  it('a later attempt-less accept wins over an older numeric attempt', () => {
    const ds = makeDs();
    beginPair(ds);
    recordPair(ds, 'om_sink_next', 1, 'http_wait');
    recordTurnDeliverySink(ds, 'om_sink_next', 'http_async', undefined);
    ds.session.codexAppDispatchLedger = [];
    const context = ds.session.turnReplyContexts!.om_sink_next;
    const restarted = JSON.parse(JSON.stringify(context));
    expect(restarted.deliverySink).toBe('http_async');
    expect(restarted.deliverySinkOrder.at(-1)).toBe('legacy');
    expect(resolveTurnDeliverySink(ds, 'om_sink_next')).toBe('http_async');
    expect(resolveTurnDeliverySink(ds, 'om_sink_next', 1)).toBe('http_wait');
  });

  it('synchronizes a remaining legacy attempt as public Lark', () => {
    const ds = makeDs();
    beginPair(ds);
    recordPair(ds, 'om_sink_next', 2, 'suppressed');
    ds.session.codexAppDispatchLedger = [{
      dispatchId: 'd_legacy', turnId: 'om_sink_next', state: 'accepted', content: 'legacy public',
    }] as any;
    syncTurnDeliverySinkFromLedger(ds, 'om_sink_next', { dispatchAttempt: 2 });
    const context = ds.session.turnReplyContexts!.om_sink_next;
    expect(context.deliverySink).toBe('lark');
    expect(context.deliverySinkAttempt).toBeUndefined();
    expect(context.deliverySinkByAttempt?.legacy).toBe('lark');
  });
});
