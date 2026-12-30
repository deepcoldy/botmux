/**
 * Unit tests for the shared fold-back turn anchoring helpers:
 * fallbackTurnId + its composition with resolveSessionReplyTarget.
 *
 * Reproduces the dispatch-into-shared-bot leak: a shared (chat-scope) session
 * triggered from inside a Lark thread anchors its USER-FACING replies into the
 * thread (turnId gate matches), but daemon-side messages that carried no
 * turnId — the worker's first streaming card, the /repo "已选择" confirmation —
 * fell through to a plain top-level sendMessage. fallbackTurnId closes that
 * gap for callers that have no turn context of their own, without weakening
 * the stale-turn gate for callers that DO pass an explicit turnId.
 *
 * Run:  pnpm vitest run test/reply-target-fallback.test.ts
 */
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  beginReplyTargetTurn,
  buildTurnParticipantsFrom,
  collectTurnWindowParticipants,
  commitReplyTargetPrune,
  cronPinnedTurnIds,
  CRON_TASK_ANCHORS_MAX,
  fallbackTurnId,
  frozenReplyContextForTurn,
  inheritTurnReplyRouting,
  substituteOwnerDeliveryDecision,
  isSubstituteTurn,
  pickTurnReplyRequester,
  pickTurnReplyTarget,
  pruneReplyTargets,
  prunedEvictedAdmittedAtMs,
  parsePrunedThroughMs,
  reconcileCronTaskReplyAnchors,
  registryEntryProvesHumanSender,
  registryTurnMayAuthenticateHuman,
  rehomeReplyTargetState,
  resolveInboundReplyTarget,
  resolveSessionReplyTarget,
} from '../src/core/reply-target.js';
import type { DaemonSession } from '../src/core/types.js';
import { currentGatewayCallerOpenId } from '../src/core/gateway-turn-caller.js';
import { inheritTriggerReplyAnchor } from '../src/core/trigger-final-suppression.js';

const NOW = new Date().toISOString();

function makeDs(overrides: Partial<DaemonSession> = {}): Pick<
  DaemonSession,
  'scope' | 'chatId' | 'session' | 'currentReplyTarget'
> & Partial<DaemonSession> {
  return {
    scope: 'chat',
    chatId: 'oc_chat',
    session: {
      sessionId: 'sess-1',
      chatId: 'oc_chat',
      rootMessageId: 'oc_chat',
      title: 't',
      status: 'active',
      createdAt: NOW,
    } as DaemonSession['session'],
    currentReplyTarget: undefined,
    ...overrides,
  };
}

describe('fallbackTurnId', () => {
  it('an explicit turnId always wins over the session anchor', () => {
    const ds = makeDs({
      currentReplyTarget: { rootMessageId: 'om_topic', turnId: 'turn-1', updatedAt: NOW },
    });
    expect(fallbackTurnId(ds as DaemonSession, 'turn-2')).toBe('turn-2');
  });

  it('no turn context → falls back to ds.currentReplyTarget.turnId', () => {
    const ds = makeDs({
      currentReplyTarget: { rootMessageId: 'om_topic', turnId: 'turn-1', updatedAt: NOW },
    });
    expect(fallbackTurnId(ds as DaemonSession, undefined)).toBe('turn-1');
  });

  it('falls back to the persisted session.currentReplyTarget when the in-memory one is absent (post-restart restore)', () => {
    const ds = makeDs();
    ds.session.currentReplyTarget = { rootMessageId: 'om_topic', turnId: 'turn-9', updatedAt: NOW };
    expect(fallbackTurnId(ds as DaemonSession, undefined)).toBe('turn-9');
  });

  it('no anchor anywhere → undefined (plain chat reply, unchanged behavior)', () => {
    expect(fallbackTurnId(makeDs() as DaemonSession, undefined)).toBeUndefined();
  });
});

describe('fallbackTurnId × resolveSessionReplyTarget (the leak fix)', () => {
  it('daemon-side message with NO turn context anchors into the shared fold-back topic instead of leaking top-level', () => {
    const ds = makeDs({
      currentReplyTarget: { rootMessageId: 'om_topic', turnId: 'turn-1', updatedAt: NOW },
    });
    // Pre-fix: resolveSessionReplyTarget(ds, undefined) → plain → top-level leak.
    const target = resolveSessionReplyTarget(ds, fallbackTurnId(ds as DaemonSession, undefined));
    expect(target).toEqual({ mode: 'thread', rootMessageId: 'om_topic' });
  });

  it('an explicit STALE turnId is still gated to plain — fallback must not weaken the cross-turn hijack guard', () => {
    const ds = makeDs({
      currentReplyTarget: { rootMessageId: 'om_topic', turnId: 'turn-1', updatedAt: NOW },
    });
    const target = resolveSessionReplyTarget(ds, fallbackTurnId(ds as DaemonSession, 'turn-2'));
    expect(target).toEqual({ mode: 'plain', chatId: 'oc_chat' });
  });

  it('thread-scope sessions are unaffected: always reply into their own thread', () => {
    const ds = makeDs({ scope: 'thread' });
    ds.session.rootMessageId = 'om_root';
    const target = resolveSessionReplyTarget(ds, fallbackTurnId(ds as DaemonSession, undefined));
    expect(target).toEqual({ mode: 'thread', rootMessageId: 'om_root' });
  });

  it('plain chat session without any fold-back anchor keeps replying flat to the chat', () => {
    const ds = makeDs();
    const target = resolveSessionReplyTarget(ds, fallbackTurnId(ds as DaemonSession, undefined));
    expect(target).toEqual({ mode: 'plain', chatId: 'oc_chat' });
  });

  it('quoteOnly currentReplyTarget resolves to quote mode, not thread mode', () => {
    const ds = makeDs({
      currentReplyTarget: { rootMessageId: 'om_trigger', turnId: 'turn-1', updatedAt: NOW, quoteOnly: true },
    });
    const target = resolveSessionReplyTarget(ds, fallbackTurnId(ds as DaemonSession, undefined));
    expect(target).toEqual({ mode: 'quote', rootMessageId: 'om_trigger' });
  });
});

describe('rehomeReplyTargetState', () => {
  it('removes source-topic routing authority while preserving buffered-turn attribution', () => {
    const ds = makeDs({
      scope: 'thread',
      chatId: 'oc_target',
      currentReplyTarget: {
        rootMessageId: 'om_source_topic',
        turnId: 'turn-source',
        updatedAt: NOW,
        quoteOnly: true,
      },
      replyThreadAliases: {
        om_source_topic: { createdAt: NOW, lastUsedAt: NOW },
      },
      streamCardReplyTargetKey: 'thread:om_source_topic',
    });
    ds.session.chatId = 'oc_target';
    ds.session.rootMessageId = 'om_target_topic';
    ds.session.scope = 'thread';
    ds.session.currentReplyTarget = ds.currentReplyTarget;
    ds.session.replyThreadAliases = ds.replyThreadAliases;
    ds.session.streamCardReplyTargetKey = 'thread:om_source_topic';
    ds.session.quoteTargetId = 'om_source_message';
    ds.session.quoteTargetSenderOpenId = 'ou_source';
    ds.session.quoteTargetSenderIsBot = false;
    ds.session.turnReplyContexts = {
      'turn-source': {
        target: { mode: 'thread', rootMessageId: 'om_source_topic' },
        quoteTargetId: 'om_source_message',
        replyTargetSenderOpenId: 'ou_source',
        replyTargetSenderIsBot: false,
      },
    };
    ds.session.replyTargets = {
      'turn-source': {
        rootMessageId: 'om_source_topic',
        updatedAt: NOW,
        quoteOnly: true,
        substitute: true,
        senderOpenId: 'ou_source',
        participants: [{ openId: 'ou_source', isBot: false }],
        participantsIncomplete: true,
      },
    };

    rehomeReplyTargetState(ds as DaemonSession);

    expect(ds.currentReplyTarget).toBeUndefined();
    expect(ds.replyThreadAliases).toBeUndefined();
    expect(ds.streamCardReplyTargetKey).toBeUndefined();
    expect(ds.session.currentReplyTarget).toBeUndefined();
    expect(ds.session.replyThreadAliases).toBeUndefined();
    expect(ds.session.streamCardReplyTargetKey).toBeUndefined();
    expect(ds.session.quoteTargetId).toBeUndefined();
    expect(ds.session.quoteTargetSenderOpenId).toBeUndefined();
    expect(ds.session.quoteTargetSenderIsBot).toBeUndefined();
    expect(ds.session.turnReplyContexts).toEqual({
      'turn-source': {
        target: { mode: 'thread', rootMessageId: 'om_target_topic' },
        replyTargetSenderOpenId: 'ou_source',
        replyTargetSenderIsBot: false,
      },
    });
    expect(ds.session.replyTargets).toEqual({
      'turn-source': {
        updatedAt: NOW,
        senderOpenId: 'ou_source',
        participants: [{ openId: 'ou_source', isBot: false }],
        participantsIncomplete: true,
      },
    });
    expect(frozenReplyContextForTurn(ds as DaemonSession, 'turn-source').target).toEqual({
      mode: 'thread',
      rootMessageId: 'om_target_topic',
    });
  });

  it('preserves cross-chat origin while replacing source routing authority', () => {
    const ds = makeDs();
    const crossChatOrigin = {
      sourceChatId: 'oc_source', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed_root',
    };
    ds.session.turnReplyContexts = {
      om_cross: {
        target: { mode: 'plain', chatId: 'oc_source' },
        requesterOpenId: 'ou_stranger_b', requesterIsBot: false, sourceMessageId: 'om_cross',
        replyTargetSenderOpenId: 'ou_stranger_b', replyTargetSenderIsBot: false, crossChatOrigin,
      },
    };
    ds.session.replyTargets = {
      om_cross: {
        updatedAt: NOW, senderOpenId: 'ou_stranger_b',
        participants: [{ openId: 'ou_stranger_b', isBot: false }], crossChatOrigin,
      },
    };

    rehomeReplyTargetState(ds as DaemonSession);

    expect(ds.session.turnReplyContexts.om_cross.crossChatOrigin).toEqual(crossChatOrigin);
    expect(ds.session.turnReplyContexts.om_cross).toMatchObject({
      requesterOpenId: 'ou_stranger_b', requesterIsBot: false, sourceMessageId: 'om_cross',
    });
    expect(pickTurnReplyTarget(ds.session, 'om_cross')?.crossChatOrigin).toEqual(crossChatOrigin);
    expect(registryTurnMayAuthenticateHuman(ds.session, 'om_cross')).toBe(false);
    expect(registryEntryProvesHumanSender(pickTurnReplyTarget(ds.session, 'om_cross'))).toBe(false);
    expect(currentGatewayCallerOpenId(ds as DaemonSession, 'om_cross')).toBeUndefined();
  });
});

describe('requester evidence tri-state', () => {
  it('does not promote a persisted unknown sender through the coarse legacy false', () => {
    const ds = makeDs();
    ds.session.quoteTargetId = 'om_unknown';
    ds.session.quoteTargetSenderOpenId = 'ou_unknown_sender';
    // Ordinary ingress records "recognized peer bot", not proof of a human.
    ds.session.quoteTargetSenderIsBot = false;
    beginReplyTargetTurn(ds as DaemonSession, undefined, 'om_unknown', NOW, {
      senderOpenId: 'ou_unknown_sender',
      participants: [{ openId: 'ou_unknown_sender' }],
      sourceMessageId: 'om_unknown',
    });

    // JSON persistence drops undefined optional fields, exactly as a restored row does.
    const persisted = JSON.parse(JSON.stringify(ds.session)) as DaemonSession['session'];
    expect(persisted.turnReplyContexts!.om_unknown).toMatchObject({
      requesterOpenId: 'ou_unknown_sender', replyTargetSenderIsBot: false,
    });
    expect(pickTurnReplyRequester(persisted, 'om_unknown')).toEqual({ openId: 'ou_unknown_sender' });
  });
});

describe('resolveInboundReplyTarget', () => {
  it('anchors a chat-scope thread reply to the inbound reply root', () => {
    expect(resolveInboundReplyTarget({
      scope: 'chat',
      chatId: 'oc_chat',
      threadRootId: 'om_session_root',
      replyRootId: 'om_reply_root',
    })).toEqual({ mode: 'thread', rootMessageId: 'om_reply_root' });
  });

  it('keeps a chat-scope message without a reply root at chat top level', () => {
    expect(resolveInboundReplyTarget({
      scope: 'chat',
      chatId: 'oc_chat',
      threadRootId: 'om_session_root',
    })).toEqual({ mode: 'plain', chatId: 'oc_chat' });
  });

  it('anchors a thread-scope message to the session thread root', () => {
    expect(resolveInboundReplyTarget({
      scope: 'thread',
      chatId: 'oc_chat',
      threadRootId: 'om_session_root',
      replyRootId: 'om_child_reply_root',
    })).toEqual({ mode: 'thread', rootMessageId: 'om_session_root' });
  });

  it('uses ordinary quote semantics for a quote-only chat-scope reply', () => {
    expect(resolveInboundReplyTarget({
      scope: 'chat',
      chatId: 'oc_chat',
      threadRootId: 'om_session_root',
      replyRootId: 'om_quote_root',
      quoteOnly: true,
    })).toEqual({ mode: 'quote', rootMessageId: 'om_quote_root' });
  });
});

describe('per-turn replyTargets — queued/concurrent turns keep their own anchor', () => {
  // codex 2nd-review P2: currentReplyTarget is a single slot. Trigger A, then
  // trigger B while A is still executing → B overwrites the slot → A's send
  // (turnId mismatch) used to degrade to a top-level plain send. The per-turn
  // map keeps both anchors alive; both arrival orders are covered.
  function beginBoth(ds: DaemonSession, first: 'a' | 'b' = 'a') {
    const order = first === 'a'
      ? [['om_trigger_a', 'turn-a', true], ['om_trigger_b', 'turn-b', false]] as const
      : [['om_trigger_b', 'turn-b', false], ['om_trigger_a', 'turn-a', true]] as const;
    for (const [root, turn, substitute] of order) {
      beginReplyTargetTurn(ds, root, turn, NOW, { quoteOnly: false, substitute });
    }
  }

  it('turn A keeps its thread anchor after turn B overwrites currentReplyTarget', () => {
    const ds = makeDs() as DaemonSession;
    beginBoth(ds, 'a');
    expect(ds.currentReplyTarget?.turnId).toBe('turn-b'); // slot = latest
    expect(resolveSessionReplyTarget(ds, 'turn-a')).toEqual({ mode: 'thread', rootMessageId: 'om_trigger_a' });
    expect(resolveSessionReplyTarget(ds, 'turn-b')).toEqual({ mode: 'thread', rootMessageId: 'om_trigger_b' });
  });

  it('same in the reverse arrival order', () => {
    const ds = makeDs() as DaemonSession;
    beginBoth(ds, 'b');
    expect(ds.currentReplyTarget?.turnId).toBe('turn-a');
    expect(resolveSessionReplyTarget(ds, 'turn-a')).toEqual({ mode: 'thread', rootMessageId: 'om_trigger_a' });
    expect(resolveSessionReplyTarget(ds, 'turn-b')).toEqual({ mode: 'thread', rootMessageId: 'om_trigger_b' });
  });

  it('per-turn quoteOnly survives the overwrite', () => {
    const ds = makeDs() as DaemonSession;
    beginReplyTargetTurn(ds, 'om_quote_turn', 'turn-q', NOW, { quoteOnly: true, substitute: true });
    beginReplyTargetTurn(ds, 'om_thread_turn', 'turn-t', NOW, { quoteOnly: false, substitute: false });
    expect(resolveSessionReplyTarget(ds, 'turn-q')).toEqual({ mode: 'quote', rootMessageId: 'om_quote_turn' });
    expect(resolveSessionReplyTarget(ds, 'turn-t')).toEqual({ mode: 'thread', rootMessageId: 'om_thread_turn' });
  });

  it('pickTurnReplyTarget prefers the exact per-turn entry and never borrows a mismatched slot', () => {
    const ds = makeDs() as DaemonSession;
    beginBoth(ds, 'a');
    expect(pickTurnReplyTarget(ds.session, 'turn-a')).toMatchObject({ rootMessageId: 'om_trigger_a', turnId: 'turn-a', quoteOnly: false, substitute: true });
    expect(pickTurnReplyTarget({ currentReplyTarget: ds.session.currentReplyTarget }, 'turn-x')).toBeUndefined();
  });

  it('binds thread-scope senders per turn even though routing needs no per-turn root', () => {
    const ds = makeDs({ scope: 'thread' }) as DaemonSession;
    ds.session.rootMessageId = 'om_thread_root';
    beginReplyTargetTurn(ds, undefined, 'turn-a', NOW, { senderOpenId: 'ou_bot_a' });
    beginReplyTargetTurn(ds, undefined, 'turn-b', NOW, { senderOpenId: 'ou_human_b' });

    expect(pickTurnReplyTarget(ds.session, 'turn-a')).toMatchObject({ turnId: 'turn-a', senderOpenId: 'ou_bot_a' });
    expect(pickTurnReplyTarget(ds.session, 'turn-b')).toMatchObject({ turnId: 'turn-b', senderOpenId: 'ou_human_b' });
    expect(resolveSessionReplyTarget(ds, 'turn-a')).toEqual({ mode: 'thread', rootMessageId: 'om_thread_root' });
  });

  it('a thread-scope substitute keeps its card/footer and records owner-delivery identity separately', () => {
    // Topic-group substitute sessions (#475) keep their normal streaming card +
    // owner-addressed footer. A separate owner-delivery-only marker lets the
    // automatic final transport recognize the turn without flipping either UI path.
    const ds = makeDs({ scope: 'thread' }) as DaemonSession;
    ds.session.rootMessageId = 'om_thread_root';
    beginReplyTargetTurn(ds, 'om_thread_root', 'turn-sub', NOW, { substitute: true, substituteReplyAsOwner: true, quoteOnly: true, senderOpenId: 'ou_bot_a' });

    const entry = ds.session.replyTargets?.['turn-sub'];
    expect(entry?.senderOpenId).toBe('ou_bot_a');       // sender bound for --mention-back
    expect(entry?.substitute).toBeUndefined();          // legacy chat-scope-only flag not persisted
    expect(entry?.substituteOwnerDelivery).toBe(true); // owner bridge can still recognize this exact turn
    expect(entry?.quoteOnly).toBeUndefined();
    expect(entry?.rootMessageId).toBeUndefined();        // thread routes off session.rootMessageId, no per-turn root
    // Card-suppression read-point: never card-off in thread scope.
    expect(isSubstituteTurn(ds, 'turn-sub')).toBe(false);
    // Footer read-point (cli.ts:7897 reads pickTurnReplyTarget().substitute):
    // stays falsy so footer addressing is unchanged.
    expect(pickTurnReplyTarget(ds.session, 'turn-sub')?.substitute).toBeUndefined();
    expect(substituteOwnerDeliveryDecision(ds, 'turn-sub')).toBe('required');
    expect(entry?.substituteOwnerQuote).toBe(true);
    // Thread routing still resolves off the session root, unaffected.
    expect(resolveSessionReplyTarget(ds, 'turn-sub')).toEqual({ mode: 'thread', rootMessageId: 'om_thread_root' });
    inheritTurnReplyRouting(ds, 'turn-sub', 'turn-retry');
    expect(substituteOwnerDeliveryDecision(ds, 'turn-retry')).toBe('required');
    expect(ds.session.replyTargets?.['turn-retry']?.substituteOwnerQuote).toBe(true);
  });

  it('fails closed only when owner-session policy evidence is missing', () => {
    const ordinary = makeDs({ scope: 'chat' }) as DaemonSession;
    beginReplyTargetTurn(ordinary, 'om_a', 'turn-normal', NOW, { substitute: true, senderOpenId: 'ou_a' });
    expect(substituteOwnerDeliveryDecision(ordinary, 'turn-normal')).toBe('not_requested');
    inheritTurnReplyRouting(ordinary, 'turn-normal', 'turn-normal-retry');
    expect(substituteOwnerDeliveryDecision(ordinary, 'turn-normal-retry')).toBe('not_requested');
    expect(substituteOwnerDeliveryDecision(ordinary, 'turn-pruned')).toBe('not_requested');
    ordinary.session.substituteOwnerSession = true;
    expect(substituteOwnerDeliveryDecision(ordinary, 'turn-pruned')).toBe('unknown');
    // A later live-config change cannot promote this already admitted ordinary turn.
    expect(substituteOwnerDeliveryDecision(ordinary, 'turn-normal')).toBe('not_requested');
  });

  it('isSubstituteTurn is scope-gated: a non-chat scope is never a substitute turn (defense-in-depth)', () => {
    // Even if a stray entry somehow carried substitute:true in a thread-scope
    // session (e.g. a future writer bug), isSubstituteTurn fails safe to false
    // so a thread-scope session is never wrongly card-off.
    const ds = makeDs({ scope: 'thread' }) as DaemonSession;
    ds.session.replyTargets = { 'turn-x': { updatedAt: NOW, substitute: true } };
    expect(isSubstituteTurn(ds, 'turn-x')).toBe(false);
  });

  it('binds per-turn participants (chat + thread) and dedupes/keeps richest label', () => {
    const ds = makeDs() as DaemonSession;
    beginReplyTargetTurn(ds, 'om_a', 'turn-1', NOW, {
      senderOpenId: 'ou_bot',
      participants: [{ openId: 'ou_bot', isBot: true }, { openId: 'ou_bot', name: 'Codex' }],
    });
    expect(pickTurnReplyTarget(ds.session, 'turn-1')?.participants)
      .toEqual([{ openId: 'ou_bot', name: 'Codex', isBot: true }]); // merged: name + isBot

    // thread scope also carries participants (bot→bot handoff happens in threads)
    const td = makeDs({ scope: 'thread' }) as DaemonSession;
    td.session.rootMessageId = 'om_root';
    beginReplyTargetTurn(td, undefined, 'turn-t', NOW, { senderOpenId: 'ou_bot', participants: [{ openId: 'ou_bot', isBot: true }] });
    expect(pickTurnReplyTarget(td.session, 'turn-t')?.participants).toEqual([{ openId: 'ou_bot', isBot: true }]);
  });

  it('collectTurnWindowParticipants unions sibling turns within the window (type-ahead), deduped', () => {
    const ds = makeDs() as DaemonSession;
    // Two messages folded into one model turn (type-ahead) land as sibling
    // records with close timestamps; the model resolves BOTMUX_TURN_ID to the
    // later one, but the window must surface BOTH counterparts.
    beginReplyTargetTurn(ds, 'om_1', 'turn-1', NOW, { senderOpenId: 'ou_zhang', participants: [{ openId: 'ou_zhang', name: '张三' }] });
    const soon = new Date(Date.parse(NOW) + 3000).toISOString();
    beginReplyTargetTurn(ds, 'om_2', 'turn-2', soon, { senderOpenId: 'ou_li', participants: [{ openId: 'ou_li', name: '李四' }] });

    const w = collectTurnWindowParticipants(ds.session, 'turn-2');
    expect(w.participants.map(p => p.openId).sort()).toEqual(['ou_li', 'ou_zhang']);
    expect(w.incomplete).toBe(false);
  });

  it('collectTurnWindowParticipants excludes records outside the time window', () => {
    const ds = makeDs() as DaemonSession;
    beginReplyTargetTurn(ds, 'om_old', 'turn-old', NOW, { senderOpenId: 'ou_old', participants: [{ openId: 'ou_old' }] });
    const wayLater = new Date(Date.parse(NOW) + 10 * 60_000).toISOString(); // 10 min later
    beginReplyTargetTurn(ds, 'om_new', 'turn-new', wayLater, { senderOpenId: 'ou_new', participants: [{ openId: 'ou_new' }] });

    const w = collectTurnWindowParticipants(ds.session, 'turn-new');
    expect(w.participants.map(p => p.openId)).toEqual(['ou_new']); // old turn is out of window
  });

  it('collectTurnWindowParticipants → incomplete when no anchor record (old session / evicted turn)', () => {
    const ds = makeDs() as DaemonSession;
    beginReplyTargetTurn(ds, 'om_1', 'turn-1', NOW, { senderOpenId: 'ou_a', participants: [{ openId: 'ou_a' }] });
    const w = collectTurnWindowParticipants(ds.session, 'turn-unknown');
    expect(w).toEqual({ participants: [], incomplete: true });
  });

  it('collectTurnWindowParticipants → incomplete when a window entry self-marks incomplete (unresolved @)', () => {
    const ds = makeDs() as DaemonSession;
    // human sender + an unresolved app_id-form @: participants has only the human,
    // but the entry is flagged incomplete.
    beginReplyTargetTurn(ds, 'om_1', 'turn-1', NOW, { senderOpenId: 'ou_human', participants: [{ openId: 'ou_human' }], participantsIncomplete: true });
    const w = collectTurnWindowParticipants(ds.session, 'turn-1');
    expect(w.participants.map(p => p.openId)).toEqual(['ou_human']);
    expect(w.incomplete).toBe(true);
  });

  it('collectTurnWindowParticipants → incomplete when the prune watermark reaches into the window', () => {
    const ds = makeDs() as DaemonSession;
    beginReplyTargetTurn(ds, 'om_anchor', 'turn-anchor', NOW, { senderOpenId: 'ou_b', participants: [{ openId: 'ou_b' }] });
    // Simulate a sibling within the window having been pruned (watermark inside window).
    ds.session.replyTargetsPrunedThrough = new Date(Date.parse(NOW) - 1000).toISOString();
    const w = collectTurnWindowParticipants(ds.session, 'turn-anchor');
    expect(w.incomplete).toBe(true);
  });

  it('prune watermark OUTSIDE the window does not mark complete window incomplete', () => {
    const ds = makeDs() as DaemonSession;
    beginReplyTargetTurn(ds, 'om_anchor', 'turn-anchor', NOW, { senderOpenId: 'ou_b', participants: [{ openId: 'ou_b' }] });
    ds.session.replyTargetsPrunedThrough = new Date(Date.parse(NOW) - 10 * 60_000).toISOString(); // long before window
    const w = collectTurnWindowParticipants(ds.session, 'turn-anchor');
    expect(w.incomplete).toBe(false);
  });

  it('pruneReplyTargets bounds the map and raises the watermark to the newest evicted entry', () => {
    const ds = makeDs() as DaemonSession;
    for (let i = 0; i < 40; i++) {
      beginReplyTargetTurn(ds, `om_${i}`, `turn-${i}`, new Date(Date.parse(NOW) + i * 1000).toISOString(), { senderOpenId: `ou_${i}`, participants: [{ openId: `ou_${i}` }] });
    }
    const keys = Object.keys(ds.session.replyTargets ?? {});
    expect(keys.length).toBe(32);
    expect(keys).not.toContain('turn-0');       // oldest evicted
    // Watermark stays the original ISO string (old daemon/CLI readers parse it).
    expect(ds.session.replyTargetsPrunedThrough)
      .toBe(new Date(Date.parse(NOW) + 7 * 1000).toISOString());
    // Exact admission times of evicted turns live in the separate evicted-at map.
    expect(ds.session.replyTargetsEvictedAt?.['turn-0']).toBe(new Date(Date.parse(NOW)).toISOString());
    expect(ds.session.replyTargetsEvictedAt?.['turn-7']).toBe(new Date(Date.parse(NOW) + 7 * 1000).toISOString());
  });

  it('bounds exact evicted admissions while keeping legacy and structured watermarks readable', () => {
    const base = Date.parse(NOW);
    const targets: Record<string, { updatedAt: string }> = {};
    for (let i = 0; i < 545; i += 1) {
      targets[`turn-${i}`] = { updatedAt: new Date(base + i * 1000).toISOString() };
    }
    const pruned = pruneReplyTargets(targets, new Date(base - 1000).toISOString());
    if (!pruned || typeof pruned === 'string') throw new Error('expected a structured prune record');

    expect(Object.keys(targets)).toHaveLength(32);
    expect(Object.keys(pruned.evictedAt ?? {})).toHaveLength(512);
    expect(prunedEvictedAdmittedAtMs(pruned, 'turn-0')).toBeUndefined();
    expect(prunedEvictedAdmittedAtMs(pruned, 'turn-1')).toBe(base + 1000);
    expect(prunedEvictedAdmittedAtMs(pruned, 'turn-512')).toBe(base + 512_000);
    expect(parsePrunedThroughMs(pruned)).toBe(base + 512_000);
    expect(parsePrunedThroughMs(new Date(base - 1000).toISOString())).toBe(base - 1000);
  });

  it('normalizes an R3 structured watermark and migrates its admissions with or without a new eviction', () => {
    const base = Date.parse(NOW);
    const legacyAdmission = new Date(base - 60_000).toISOString();
    const session = {
      replyTargetsPrunedThrough: {
        through: new Date(base - 1000).toISOString(),
        evictedAt: { 'r3-turn': legacyAdmission },
      },
    } as any;
    const targets: Record<string, { updatedAt: string }> = {};
    for (let i = 0; i < 40; i += 1) {
      targets[`turn-${i}`] = { updatedAt: new Date(base + i * 1000).toISOString() };
    }

    commitReplyTargetPrune(session, targets);

    expect(typeof session.replyTargetsPrunedThrough).toBe('string');
    expect(Date.parse(session.replyTargetsPrunedThrough)).toBe(base + 7_000);
    expect(session.replyTargetsEvictedAt?.['r3-turn']).toBe(legacyAdmission);
    expect(session.replyTargetsEvictedAt?.['turn-0']).toBe(new Date(base).toISOString());

    const withoutNewEviction = {
      replyTargetsPrunedThrough: {
        through: new Date(base - 1000).toISOString(),
        evictedAt: { 'r3-idle-turn': legacyAdmission },
      },
    } as any;
    commitReplyTargetPrune(withoutNewEviction, {
      only: { updatedAt: new Date(base).toISOString() },
    });
    expect(typeof withoutNewEviction.replyTargetsPrunedThrough).toBe('string');
    expect(withoutNewEviction.replyTargetsEvictedAt?.['r3-idle-turn']).toBe(legacyAdmission);
  });

  it('retains a newly evicted old pinned turn when admission history is already full', () => {
    const base = Date.parse(NOW);
    const historical = Object.fromEntries(Array.from({ length: 512 }, (_, i) => [
      `historical-${i}`,
      new Date(base + 2_000 + i * 1000).toISOString(),
    ]));
    const session = {
      replyTargetsPrunedThrough: new Date(base - 1000).toISOString(),
      replyTargetsEvictedAt: historical,
    } as any;
    const targets: Record<string, { updatedAt: string }> = {
      oldPinned: { updatedAt: new Date(base).toISOString() },
    };
    for (let i = 1; i <= 33; i += 1) {
      targets[`turn-${i}`] = { updatedAt: new Date(base + i * 1000).toISOString() };
    }

    commitReplyTargetPrune(session, targets);

    expect(targets.oldPinned).toBeUndefined();
    expect(session.replyTargetsEvictedAt?.oldPinned).toBe(new Date(base).toISOString());
    expect(Object.keys(session.replyTargetsEvictedAt ?? {}).length).toBeLessThanOrEqual(512);
  });

  it('keeps rootless chat sender A separate from topic sender/root B', () => {
    const ds = makeDs() as DaemonSession;
    beginReplyTargetTurn(ds, undefined, 'turn-a', NOW, { senderOpenId: 'ou_a' });
    beginReplyTargetTurn(ds, 'om_b', 'turn-b', NOW, { senderOpenId: 'ou_b', substitute: true });

    expect(pickTurnReplyTarget(ds.session, 'turn-a')).toMatchObject({ turnId: 'turn-a', senderOpenId: 'ou_a' });
    expect(pickTurnReplyTarget(ds.session, 'turn-a')?.rootMessageId).toBeUndefined();
    expect(pickTurnReplyTarget(ds.session, 'turn-b')).toMatchObject({ turnId: 'turn-b', rootMessageId: 'om_b', senderOpenId: 'ou_b' });
    expect(resolveSessionReplyTarget(ds, 'turn-a')).toEqual({ mode: 'plain', chatId: 'oc_chat' });
  });

  it('legacy slots are accepted only when their turnId matches exactly', () => {
    const exact = {
      currentReplyTarget: { rootMessageId: 'om_a', turnId: 'turn-a', updatedAt: NOW },
      quoteTargetId: 'turn-a',
      quoteTargetSenderOpenId: 'ou_a',
    };
    expect(pickTurnReplyTarget(exact, 'turn-a')).toMatchObject({
      turnId: 'turn-a', rootMessageId: 'om_a', senderOpenId: 'ou_a',
    });

    const mismatched = {
      currentReplyTarget: { rootMessageId: 'om_a', turnId: 'turn-a', updatedAt: NOW },
      quoteTargetId: 'turn-b',
      quoteTargetSenderOpenId: 'ou_b',
    };
    expect(pickTurnReplyTarget(mismatched, 'turn-a')).toMatchObject({ turnId: 'turn-a', rootMessageId: 'om_a' });
    expect(pickTurnReplyTarget(mismatched, 'turn-a')?.senderOpenId).toBeUndefined();
    expect(pickTurnReplyTarget(mismatched, 'turn-b')).toMatchObject({ turnId: 'turn-b', senderOpenId: 'ou_b' });
    expect(pickTurnReplyTarget(mismatched, 'turn-b')?.rootMessageId).toBeUndefined();
  });

  it('a rootless normal turn is NOT judged substitute after a substitute turn overwrites the slot (codex delta repro)', () => {
    // Real sequence for 普通群 replyMode=chat: a top-level normal @bot turn has
    // no replyRootId (begin clears the routing slot but retains per-turn
    // sender/flags); then a substitute trigger B begins. Turn A must not
    // inherit B's flag via the slot fallback.
    const ds = makeDs() as DaemonSession;
    beginReplyTargetTurn(ds, undefined, 'turn-normal-a', NOW);
    beginReplyTargetTurn(ds, 'om_trigger_b', 'turn-sub-b', NOW, { quoteOnly: false, substitute: true });

    expect(isSubstituteTurn(ds, 'turn-normal-a')).toBe(false);
    expect(isSubstituteTurn(ds, 'turn-sub-b')).toBe(true);
    // And the rootless turn still routes plain, not under B's anchor.
    expect(resolveSessionReplyTarget(ds, 'turn-normal-a')).toEqual({ mode: 'plain', chatId: 'oc_chat' });
  });

  it('reverse order: substitute turn stays card-off after a rootless normal turn clears the slot', () => {
    const ds = makeDs() as DaemonSession;
    beginReplyTargetTurn(ds, 'om_trigger_b', 'turn-sub-b', NOW, { quoteOnly: false, substitute: true });
    beginReplyTargetTurn(ds, undefined, 'turn-normal-a', NOW);

    expect(isSubstituteTurn(ds, 'turn-sub-b')).toBe(true); // map survives the slot clear
    expect(isSubstituteTurn(ds, 'turn-normal-a')).toBe(false);
  });

  it('isSubstituteTurn without turn context keeps the latest-slot fallback', () => {
    const ds = makeDs() as DaemonSession;
    beginReplyTargetTurn(ds, 'om_trigger_b', 'turn-sub-b', NOW, { substitute: true });
    expect(isSubstituteTurn(ds)).toBe(true);
    beginReplyTargetTurn(ds, undefined, 'turn-normal-a', NOW);
    expect(isSubstituteTurn(ds)).toBe(false); // slot cleared by the rootless turn
  });

  it('bounds the map and an evicted in-flight turn cannot borrow the latest sender', () => {
    const ds = makeDs() as DaemonSession;
    for (let i = 0; i < 40; i++) {
      beginReplyTargetTurn(ds, `om_${i}`, `turn-${i}`, new Date(Date.parse(NOW) + i * 1000).toISOString(), { senderOpenId: `ou_${i}` });
    }
    const keys = Object.keys(ds.session.replyTargets ?? {});
    expect(keys.length).toBe(32);
    expect(keys).not.toContain('turn-0'); // oldest pruned
    expect(keys).toContain('turn-39');
    // Evicted turn: map miss + slot mismatch → plain (pre-map behavior).
    expect(resolveSessionReplyTarget(ds, 'turn-0')).toEqual({ mode: 'plain', chatId: 'oc_chat' });
    expect(pickTurnReplyTarget(ds.session, 'turn-0')).toBeUndefined();
    expect(pickTurnReplyTarget(ds.session, 'turn-39')?.senderOpenId).toBe('ou_39');
  });

  // ── Round-4 Must fix: a live cron task's create-turn must not be LRU-evicted ──

  it('pins the cron create-turn: 32+ newer turns still route the fire into topic A', () => {
    // Reviewer replay, exact boundary: create the task in topic A (turn-cron),
    // then run 40 newer ordinary turns in the same chat-scope session. Without
    // the pin, turn-cron is the 41st-oldest and gets evicted; the scheduled
    // fire resolves to the group top level.
    const ds = makeDs() as DaemonSession;
    const t0 = Date.parse(NOW);
    beginReplyTargetTurn(ds, 'om_topicA', 'turn-cron', new Date(t0).toISOString());
    ds.session.cronTaskReplyAnchors = {
      jobA: { turnId: 'turn-cron', createdAtMs: t0 },
    };
    for (let i = 1; i <= 40; i++) {
      beginReplyTargetTurn(ds, `om_${i}`, `turn-${i}`, new Date(t0 + i * 1000).toISOString(), { senderOpenId: `ou_${i}` });
    }
    const keys = Object.keys(ds.session.replyTargets ?? {});
    // 32 ordinary slots + 1 pinned extra slot.
    expect(keys.length).toBe(33);
    expect(keys).toContain('turn-cron');
    expect(keys).not.toContain('turn-1'); // oldest unpinned evicted (40 - 32 = 8: turn-1..turn-8)
    expect(keys).toContain('turn-40');
    // The fire carries replyTurnId=turn-cron: still a thread reply into A.
    expect(resolveSessionReplyTarget(ds, 'turn-cron')).toEqual({ mode: 'thread', rootMessageId: 'om_topicA' });
  });

  it('without the pin the same 32-turn boundary drops the fire to the group top level', () => {
    // Control: proves the regression the pin fixes. No cronTaskReplyAnchors →
    // identical map, identical boundary, turn-cron is evicted and routes plain.
    const ds = makeDs() as DaemonSession;
    const t0 = Date.parse(NOW);
    beginReplyTargetTurn(ds, 'om_topicA', 'turn-cron', new Date(t0).toISOString());
    for (let i = 1; i <= 32; i++) {
      beginReplyTargetTurn(ds, `om_${i}`, `turn-${i}`, new Date(t0 + i * 1000).toISOString());
    }
    const keys = Object.keys(ds.session.replyTargets ?? {});
    expect(keys.length).toBe(32);
    expect(keys).not.toContain('turn-cron');
    expect(resolveSessionReplyTarget(ds, 'turn-cron')).toEqual({ mode: 'plain', chatId: 'oc_chat' });
  });

  it('deleting the task from the anchor snapshot un-pins its turn on the next prune', () => {
    // Worker is the authority: when the task expires/delete-syncs away, the
    // extra slot becomes evictable again instead of leaking forever.
    const ds = makeDs() as DaemonSession;
    const t0 = Date.parse(NOW);
    beginReplyTargetTurn(ds, 'om_topicA', 'turn-cron', new Date(t0).toISOString());
    ds.session.cronTaskReplyAnchors = { jobA: { turnId: 'turn-cron', createdAtMs: t0 } };
    for (let i = 1; i <= 40; i++) {
      beginReplyTargetTurn(ds, `om_${i}`, `turn-${i}`, new Date(t0 + i * 1000).toISOString());
    }
    expect(Object.keys(ds.session.replyTargets ?? {})).toContain('turn-cron');
    // Worker snapshot no longer contains jobA (full-snapshot replace).
    ds.session.cronTaskReplyAnchors = reconcileCronTaskReplyAnchors(undefined, []).anchors;
    beginReplyTargetTurn(ds, 'om_41', 'turn-41', new Date(t0 + 41_000).toISOString());
    expect(Object.keys(ds.session.replyTargets ?? {})).not.toContain('turn-cron');
  });

  it('pinned eviction leaves the prune watermark driven only by actually evicted unpinned turns', () => {
    // The --mention-back ambiguity gate reads replyTargetsPrunedThrough: pins
    // must not suppress the watermark update for the unpinned records that DO
    // get evicted alongside the pinned extra slot.
    const ds = makeDs() as DaemonSession;
    const t0 = Date.parse(NOW);
    beginReplyTargetTurn(ds, 'om_topicA', 'turn-cron', new Date(t0).toISOString());
    ds.session.cronTaskReplyAnchors = { jobA: { turnId: 'turn-cron', createdAtMs: t0 } };
    for (let i = 1; i <= 40; i++) {
      beginReplyTargetTurn(ds, `om_${i}`, `turn-${i}`, new Date(t0 + i * 1000).toISOString());
    }
    // 8 unpinned evicted: turn-1..turn-8 → watermark at turn-8 (same math as
    // the unpinned case, the pinned record simply is not a candidate).
    expect(ds.session.replyTargetsPrunedThrough).toBe(new Date(t0 + 8 * 1000).toISOString());
    expect(ds.session.replyTargetsEvictedAt?.['turn-8']).toBe(new Date(t0 + 8 * 1000).toISOString());
  });
});

describe('background task reply pins', () => {
  /** A topic-A turn launches a background task, then `newer` turns run in
   *  topic B before the task's wake answer is routed back to the launch turn. */
  function routeAfter(newer: number, pins?: string[]) {
    const ds = makeDs(pins ? { backgroundTaskPinnedTurnIds: pins } : {}) as DaemonSession;
    const t0 = Date.parse(NOW);
    beginReplyTargetTurn(ds, 'om_topicA', 'turn-launch', new Date(t0).toISOString());
    for (let i = 1; i <= newer; i++) {
      beginReplyTargetTurn(ds, 'om_topicB', `turn-${i}`, new Date(t0 + i * 1000).toISOString());
    }
    // The resolver a worker final_output with replyTurnId goes through.
    return frozenReplyContextForTurn(ds, 'turn-launch').target;
  }

  it('keeps the launching turn routable while its task runs, however many turns follow', () => {
    expect(routeAfter(300, ['turn-launch'])).toEqual({ mode: 'thread', rootMessageId: 'om_topicA' });
    // Control: unpinned, the launch turn's records are evicted and the answer
    // would land at the group top level.
    expect(routeAfter(300)).toEqual({ mode: 'plain', chatId: 'oc_chat' });
  });

  // The other two replyTargets writers prune through the same pin set: with
  // the bound already reached, their new record must evict an unpinned turn,
  // never the launch turn of a running task.
  function boundReached(pins?: string[]): DaemonSession {
    const ds = makeDs({
      ...(pins ? { backgroundTaskPinnedTurnIds: pins } : {}),
      currentReplyTarget: { rootMessageId: 'om_topicB', turnId: 'turn-31', updatedAt: NOW },
    }) as DaemonSession;
    const t0 = Date.parse(NOW);
    ds.session.replyTargets = { 'turn-launch': { rootMessageId: 'om_topicA', updatedAt: new Date(t0).toISOString() } };
    for (let i = 1; i <= 31; i++) {
      ds.session.replyTargets[`turn-${i}`] = { rootMessageId: 'om_topicB', updatedAt: new Date(t0 + i * 1000).toISOString() };
    }
    return ds;
  }
  for (const [writer, write] of [
    ['inheritTurnReplyRouting', (ds: DaemonSession) => { inheritTurnReplyRouting(ds, 'turn-31', 'turn-recovered'); }],
    ['inheritTriggerReplyAnchor', (ds: DaemonSession) => { inheritTriggerReplyAnchor(ds, 'trg-1', new Date(Date.parse(NOW) + 60_000).toISOString()); }],
  ] as const) {
    it(`${writer} keeps a pinned launch turn when it prunes`, () => {
      const pinned = boundReached(['turn-launch']);
      write(pinned);
      expect(Object.keys(pinned.session.replyTargets ?? {})).toContain('turn-launch');
      const control = boundReached();
      write(control);
      expect(Object.keys(control.session.replyTargets ?? {})).not.toContain('turn-launch');
    });
  }

  it('the daemon takes the pin set from its current worker and drops it when that worker exits', async () => {
    const { __testOnly_setupWorkerHandlers, initWorkerPool } = await import('../src/core/worker-pool.js');
    const { registerBot, __testOnly_resetBotRegistry } = await import('../src/bot-registry.js');
    const sessionStore = await import('../src/services/session-store.js');
    registerBot({ larkAppId: 'cli_bgpin', larkAppSecret: 'secret', cliId: 'claude-code' });
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_card'), getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1, closeSession: vi.fn() } as any);
    const persist = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    try {
      const worker = Object.assign(new EventEmitter(), {
        killed: false, send: vi.fn(), kill: vi.fn(), pid: 4343, stdout: new EventEmitter(), stderr: new EventEmitter(),
      });
      const ds = {
        session: { sessionId: 'bg-pin-sync', rootMessageId: 'om_root', chatId: 'oc_chat', chatType: 'group', status: 'active' },
        worker, larkAppId: 'cli_bgpin', chatId: 'oc_chat', chatType: 'group', scope: 'chat',
      } as unknown as DaemonSession;
      __testOnly_setupWorkerHandlers(ds, worker as any);
      worker.emit('message', { type: 'background_task_pins_sync', turnIds: ['om_A', 'om_A', 7, '', 'om_B'] });
      expect(ds.backgroundTaskPinnedTurnIds).toEqual(['om_A', 'om_B']);
      worker.emit('message', { type: 'background_task_pins_sync', turnIds: [] });
      expect(ds.backgroundTaskPinnedTurnIds).toBeUndefined();
      worker.emit('message', { type: 'background_task_pins_sync', turnIds: ['om_C'] });
      expect(ds.backgroundTaskPinnedTurnIds).toEqual(['om_C']);
      worker.emit('exit', 0, null);
      expect(ds.backgroundTaskPinnedTurnIds).toBeUndefined();
    } finally {
      persist.mockRestore();
      __testOnly_resetBotRegistry();
    }
  });
});

describe('cron task reply anchors (daemon-side mirror)', () => {
  it('cronPinnedTurnIds collects distinct non-null turn ids', () => {
    expect(cronPinnedTurnIds(undefined).size).toBe(0);
    const pinned = cronPinnedTurnIds({
      a: { turnId: 'om_A', createdAtMs: 1 },
      b: { turnId: 'om_A', createdAtMs: 1 }, // duplicate, deduped
      c: { turnId: null, createdAtMs: 1 },   // local-created task pins nothing
    });
    expect([...pinned]).toEqual(['om_A']);
  });

  it('full-snapshot replace drops absent tasks and nulls are preserved', () => {
    const first = reconcileCronTaskReplyAnchors(undefined, [
      { taskId: 'jobA', turnId: 'om_A' },
      { taskId: 'jobLocal', turnId: null },
    ], 1000);
    expect(Object.keys(first.anchors).sort()).toEqual(['jobA', 'jobLocal']);
    // Next snapshot: jobA survives, jobLocal gone, jobB added.
    const next = reconcileCronTaskReplyAnchors(first.anchors, [
      { taskId: 'jobA', turnId: 'om_A' },
      { taskId: 'jobB', turnId: 'om_B' },
    ], 2000);
    expect(Object.keys(next.anchors).sort()).toEqual(['jobA', 'jobB']);
    expect(next.anchors.jobA.createdAtMs).toBe(1000); // known task keeps original stamp
    expect(next.anchors.jobB.createdAtMs).toBe(2000);
  });

  it('is bounded to 64 oldest-first and every retained id is pinnable', () => {
    const incoming = Array.from({ length: CRON_TASK_ANCHORS_MAX + 10 }, (_, i) =>
      ({ taskId: `job${i}`, turnId: `om_${i}` }));
    const { anchors, pinned } = reconcileCronTaskReplyAnchors(undefined, incoming, 1000);
    expect(Object.keys(anchors)).toHaveLength(CRON_TASK_ANCHORS_MAX);
    expect(anchors.job0).toBeUndefined();          // oldest 10 shed
    expect(anchors[`job${CRON_TASK_ANCHORS_MAX + 9}`]).toBeDefined();
    expect(pinned.size).toBe(CRON_TASK_ANCHORS_MAX);
  });

  it('re-attaches keep FIFO order via preserved createdAtMs even when the snapshot reorders', () => {
    const first = reconcileCronTaskReplyAnchors(undefined, [
      { taskId: 'jobA', turnId: 'om_A' },
      { taskId: 'jobB', turnId: 'om_B' },
    ], 1000);
    const shuffled = reconcileCronTaskReplyAnchors(first.anchors, [
      { taskId: 'jobB', turnId: 'om_B' },
      { taskId: 'jobA', turnId: 'om_A' },
    ], 5000);
    expect(shuffled.anchors.jobA.createdAtMs).toBe(1000);
    expect(shuffled.anchors.jobB.createdAtMs).toBe(1000);
  });

  it('the daemon mirrors a worker anchor snapshot onto the session and persists it', async () => {
    const { __testOnly_setupWorkerHandlers, initWorkerPool } = await import('../src/core/worker-pool.js');
    const sessionStore = await import('../src/services/session-store.js');
    const { registerBot, __testOnly_resetBotRegistry } = await import('../src/bot-registry.js');
    registerBot({ larkAppId: 'cli_anchor', larkAppSecret: 'secret', cliId: 'claude-code' });
    initWorkerPool({ sessionReply: vi.fn(async () => 'om_card'), getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1, closeSession: vi.fn() } as any);
    const persisted: unknown[] = [];
    const persist = vi.spyOn(sessionStore, 'updateSession')
      .mockImplementation(session => { persisted.push(structuredClone(session.cronTaskReplyAnchors)); });
    try {
      const worker = Object.assign(new EventEmitter(), {
        killed: false, send: vi.fn(), kill: vi.fn(), pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter(),
      });
      const ds = {
        session: { sessionId: 'cron-anchor-sync', rootMessageId: 'om_root', chatId: 'oc_chat', chatType: 'group' },
        worker, larkAppId: 'cli_anchor', chatId: 'oc_chat', chatType: 'group', scope: 'thread',
      } as unknown as DaemonSession;
      __testOnly_setupWorkerHandlers(ds, worker as any);
      worker.emit('message', { type: 'cron_task_anchors_sync',
        anchors: [{ taskId: 'jobA', turnId: 'om_A' }, { taskId: 'jobB', turnId: null }, { bogus: true }] });
      const expected = {
        jobA: { turnId: 'om_A', createdAtMs: expect.any(Number) },
        jobB: { turnId: null, createdAtMs: expect.any(Number) },
      };
      expect(ds.session.cronTaskReplyAnchors).toEqual(expected);
      expect(persisted.at(-1)).toEqual(expected);
    } finally {
      persist.mockRestore();
      __testOnly_resetBotRegistry();
    }
  });
});

describe('buildTurnParticipantsFrom (pure per-message contribution)', () => {
  const noPeer = () => false;

  it('sender only (no mentions) → single candidate, complete', () => {
    const r = buildTurnParticipantsFrom({ openId: 'ou_a', isBot: false, name: '张三' }, undefined, 'ou_self', noPeer);
    expect(r).toEqual({ participants: [{ openId: 'ou_a', name: '张三', isBot: false }], incomplete: false });
  });

  it('excludes the answering bot itself as sender AND as a mention', () => {
    const r = buildTurnParticipantsFrom(
      { openId: 'ou_self', isBot: true },
      [{ key: '@_1', name: 'me', openId: 'ou_self' }, { key: '@_2', name: '张三', openId: 'ou_a' }],
      'ou_self',
      noPeer,
    );
    expect(r.participants.map(p => p.openId)).toEqual(['ou_a']); // self dropped both times
    expect(r.incomplete).toBe(false);
  });

  it('app_id/user_id/union_id-form @ (openId undefined) → NOT a candidate but marks incomplete', () => {
    // The reported blocking: human sender + @OtherBot in app_id form. Parser
    // leaves openId undefined; we must not under-count it as a lone human.
    const r = buildTurnParticipantsFrom(
      { openId: 'ou_human', isBot: false, name: '张三' },
      [{ key: '@_1', name: 'OtherBot', idType: 'app_id' }], // no openId
      'ou_self',
      noPeer,
    );
    expect(r.participants.map(p => p.openId)).toEqual(['ou_human']); // only the resolvable one
    expect(r.incomplete).toBe(true);                                // window under-counted
  });

  it('three-state is-bot: known peer → bot; unknown mention → undefined (NOT human)', () => {
    const r = buildTurnParticipantsFrom(
      { openId: 'ou_human', isBot: false },
      [
        { key: '@_1', name: 'Peer', openId: 'ou_peer' },     // known peer → bot
        { key: '@_2', name: 'Third', openId: 'ou_third' },   // not a known peer → unknown
      ],
      'ou_self',
      (id) => id === 'ou_peer',
    );
    const byId = Object.fromEntries(r.participants.map(p => [p.openId, p.isBot]));
    expect(byId.ou_human).toBe(false);      // human sender: explicitly false
    expect(byId.ou_peer).toBe(true);        // known peer bot
    expect(byId.ou_third).toBeUndefined();  // unknown — NOT labelled human
  });

  it('excludes a self @ that arrives in app_id form (plain 1v1 stays complete, NOT incomplete)', () => {
    // isBotMentioned recognises the answering bot via app_id; a normal
    // "@currentBot help me" whose self-mention is app_id-form must not be
    // mis-counted as an unresolved counterpart and wrongly block --mention-back.
    const r = buildTurnParticipantsFrom(
      { openId: 'ou_human', isBot: false, name: '张三' },
      [{ key: '@_1', name: 'Me', appId: 'cli_self', idType: 'app_id' }], // self @ in app_id form
      'ou_self',
      noPeer,
      'cli_self', // selfAppId
    );
    expect(r.participants.map(p => p.openId)).toEqual(['ou_human']);
    expect(r.incomplete).toBe(false); // self app_id @ excluded, not treated as unresolved
  });

  it('an app_id @ of ANOTHER bot (not self) still marks incomplete', () => {
    const r = buildTurnParticipantsFrom(
      { openId: 'ou_human', isBot: false },
      [{ key: '@_1', name: 'OtherBot', appId: 'cli_other', idType: 'app_id' }],
      'ou_self',
      noPeer,
      'cli_self',
    );
    expect(r.participants.map(p => p.openId)).toEqual(['ou_human']);
    expect(r.incomplete).toBe(true); // other-bot app_id @ is a real unaccountable counterpart
  });

  it('a real inbound message with NO resolvable sender open_id → incomplete', () => {
    // e.g. an app_id-only bot sender routed via realtime/message-listener: the
    // sender is a genuine counterpart we cannot list, so fail toward explicit.
    const r = buildTurnParticipantsFrom({ openId: undefined }, undefined, 'ou_self', noPeer);
    expect(r.participants).toEqual([]);
    expect(r.incomplete).toBe(true);
  });

  it('structured @all ({open_id:"all"}) is NOT an executable candidate → incomplete', () => {
    // `all` reaches the parser as a structured mention with open_id "all"; it must
    // never be listed (would suggest an illegal `--mention all`) and must fail safe.
    const r = buildTurnParticipantsFrom(
      { openId: 'ou_human', isBot: false },
      [{ key: '@_1', name: '所有人', openId: 'all' }],
      'ou_self',
      noPeer,
    );
    expect(r.participants.map(p => p.openId)).toEqual(['ou_human']); // 'all' not a candidate
    expect(r.incomplete).toBe(true);
  });

  it('a non-ou_ pseudo sender open_id is treated as unaccountable → incomplete, not a candidate', () => {
    const r = buildTurnParticipantsFrom({ openId: 'all' }, undefined, 'ou_self', noPeer);
    expect(r.participants).toEqual([]);
    expect(r.incomplete).toBe(true);
  });
});

describe('collectTurnWindowParticipants — legacy pre-participants anchor', () => {
  it('anchor has senderOpenId but no participants field (upgrade in-flight) → synthesize sender candidate + incomplete', () => {
    // Old-schema record: knows its sender, never recorded mentions. Must surface
    // the sender as a candidate AND mark incomplete (a hidden @ may exist), NOT
    // return a "complete empty" window that would allow --mention-back.
    const now = '2026-08-06T00:00:00.000Z';
    const s = {
      replyTargets: { 'turn-legacy': { updatedAt: now, senderOpenId: 'ou_legacy' } } as any,
    };
    const w = collectTurnWindowParticipants(s, 'turn-legacy');
    expect(w.participants.map(p => p.openId)).toEqual(['ou_legacy']); // sender surfaced
    expect(w.incomplete).toBe(true);                                   // but window not proven complete
  });
});

describe('frozen reply context', () => {
  it('keeps turn A root, quote, and sender after mutable state advances to B', () => {
    const ds = makeDs() as DaemonSession;
    ds.session.quoteTargetId = 'om_a';
    ds.session.quoteTargetSenderOpenId = 'ou_a';
    ds.session.quoteTargetSenderIsBot = false;
    beginReplyTargetTurn(ds, 'om_root_a', 'om_a', NOW);

    ds.session.quoteTargetId = 'om_b';
    ds.session.quoteTargetSenderOpenId = 'ou_b';
    ds.session.quoteTargetSenderIsBot = true;
    beginReplyTargetTurn(ds, 'om_root_b', 'om_b', NOW);

    expect(frozenReplyContextForTurn(ds, 'om_a')).toEqual({
      target: { mode: 'thread', rootMessageId: 'om_root_a' },
      deliverySink: 'lark',
      quoteTargetId: 'om_a',
      replyTargetSenderOpenId: 'ou_a',
      replyTargetSenderIsBot: false,
    });
    expect(frozenReplyContextForTurn(ds, 'om_b')).toEqual({
      target: { mode: 'thread', rootMessageId: 'om_root_b' },
      deliverySink: 'lark',
      quoteTargetId: 'om_b',
      replyTargetSenderOpenId: 'ou_b',
      replyTargetSenderIsBot: true,
    });

    ds.session.turnReplyContexts!.om_a!.deliverySink = 'http_wait';
    ds.session.turnReplyContexts!.om_a!.deliverySinkAttempt = 4;
    rehomeReplyTargetState(ds as DaemonSession);

    expect(ds.session.turnReplyContexts!.om_a).toMatchObject({
      deliverySink: 'http_wait',
      deliverySinkAttempt: 4,
    });
  });
});

// A chat-scope card button carries the CHAT id as its `root_id`. Passing that
// through as a reply root used to freeze `{ mode: 'thread', rootMessageId: oc_… }`,
// after which every rootless daemon post (worker-ready card, static fallback)
// replied to a chat id and failed with Lark 230001 until a new IM turn arrived.
describe('chat id is never a reply root', () => {
  it('resolveInboundReplyTarget keeps a chat-scope turn flat when the "reply root" is the chat id', () => {
    expect(resolveInboundReplyTarget({
      scope: 'chat', chatId: 'oc_chat', threadRootId: 'oc_chat', replyRootId: 'oc_chat',
    })).toEqual({ mode: 'plain', chatId: 'oc_chat' });
  });

  it('beginReplyTargetTurn does not record a chat id as the turn root, alias or current target', () => {
    const ds = makeDs() as DaemonSession;
    beginReplyTargetTurn(ds, 'oc_chat', 'om_card', NOW, { senderOpenId: 'ou_user' });
    expect(ds.session.turnReplyContexts?.om_card?.target).toEqual({ mode: 'plain', chatId: 'oc_chat' });
    expect(ds.session.replyTargets?.om_card?.rootMessageId).toBeUndefined();
    expect(ds.session.replyThreadAliases?.oc_chat).toBeUndefined();
    expect(ds.session.currentReplyTarget).toBeUndefined();
    expect(resolveSessionReplyTarget(ds, fallbackTurnId(ds))).toEqual({ mode: 'plain', chatId: 'oc_chat' });
  });

  it('heals a session that already persisted a chat id as its thread root', () => {
    const ds = makeDs({
      currentReplyTarget: { rootMessageId: 'oc_chat', turnId: 'om_card', updatedAt: NOW },
    }) as DaemonSession;
    ds.session.currentReplyTarget = { rootMessageId: 'oc_chat', turnId: 'om_card', updatedAt: NOW };
    ds.session.replyTargets = { om_card: { rootMessageId: 'oc_chat', updatedAt: NOW } };
    ds.session.turnReplyContexts = { om_card: { target: { mode: 'thread', rootMessageId: 'oc_chat' } } };

    const turnId = fallbackTurnId(ds);
    expect(turnId).toBe('om_card');
    expect(frozenReplyContextForTurn(ds, turnId).target).toEqual({ mode: 'plain', chatId: 'oc_chat' });
    expect(resolveSessionReplyTarget(ds, turnId)).toEqual({ mode: 'plain', chatId: 'oc_chat' });
  });

  it('still honours a real topic root in chat scope', () => {
    expect(resolveInboundReplyTarget({
      scope: 'chat', chatId: 'oc_chat', threadRootId: 'oc_chat', replyRootId: 'om_topic',
    })).toEqual({ mode: 'thread', rootMessageId: 'om_topic' });
  });
});
