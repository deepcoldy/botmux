import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOT_ROUND_CLAIM_LEASE_MS,
  BOT_ROUND_DISPATCH_GRACE_MS,
  BOT_ROUND_DUAL_CARD_COALESCE_MS,
  BOT_ROUND_GUARD_DB_FILENAME,
  BOT_ROUND_IN_FLIGHT_TTL_MS,
  BOT_ROUND_MAX_HELD_MESSAGES,
  BOT_ROUND_MAX_HELD_PAYLOAD_BYTES,
  BOT_ROUND_NOTIFY_LEASE_MS,
  BOT_ROUND_PENDING_TTL_MS,
  BotRoundGuardStore,
  __resetBotRoundGuardStoresForTest,
  botRoundTopicKey,
  normalizeBotRoundReplayOutcome,
  resolveEffectiveBotRoundBudget,
} from '../src/services/bot-round-guard.js';
import {
  BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS,
  BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS,
  BOT_ROUND_ONLINE_RETRY_MAX_DELAY_MS,
  collectBotRoundActiveTurnIds,
  computeBotRoundOnlineRetryDelayMs,
  deliverBotRoundOutboundNotification,
  drainDeferredBotRoundInFlight,
  getBotRoundOnlineRetryPendingCountForTest,
  probeBotRoundTurnLiveness,
  recoverApprovedBotRoundHeldMessages,
  recoverPendingBotRoundStateOnStartup,
  scheduleBotRoundOnlineRecovery,
  stopBotRoundOnlineRecovery,
  type BotRoundSessionProbeTarget,
} from '../src/im/lark/bot-round-recovery.js';
import { resolveBotRoundPeerIdentity } from '../src/im/lark/event-dispatcher.js';
import { recordBotUnionId } from '../src/services/bot-union-ids-store.js';
import { registerBot } from '../src/bot-registry.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import {
  BOT_ROUND_CONTINUE_ACTION,
  BOT_ROUND_EXEMPT_ACTION,
  BOT_ROUND_STOP_ACTION,
  buildBotRoundConfirmCard,
  buildBotRoundPauseNoticeText,
  buildBotRoundRejectedNoticeText,
  handleBotRoundConfirmCardAction,
  handleBotRoundConfirmCardActionAsync,
} from '../src/im/lark/bot-round-confirm-card.js';
import { BotLoopBreaker, botLoopKey } from '../src/services/bot-loop-breaker.js';

describe('BotRoundGuardStore — counting semantics, boundaries, isolation & adversarial probes', () => {
  let tmpDir: string;
  let store: BotRoundGuardStore;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botmux-round-guard-'));
    __resetBotRoundGuardStoresForTest();
    store = BotRoundGuardStore.open(tmpDir);
  });

  afterEach(() => {
    store.close();
    __resetBotRoundGuardStoresForTest();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const confirm10 = { mode: 'confirm' as const, maxRounds: 10 };
  const pause3 = { mode: 'pause' as const, maxRounds: 3 };
  const unlimited = { mode: 'unlimited' as const, maxRounds: 10 };

  it('allows rounds 1..10 completely and triggers one confirmation card before round 11 starts', () => {
    let now = 1_000_000;
    for (let i = 1; i <= 10; i++) {
      const trigId = `om_trig_${i}`;
      const evalRes = store.evaluateInboundBotTrigger({
        appId: 'cli_b',
        chatId: 'oc_g1',
        rootId: 'om_topic_1',
        peerKey: 'ou_bot_a',
        peerName: 'BotA',
        messageId: trigId,
        policy: confirm10,
        payload: { message: { message_id: trigId } },
        now: (now += 1000),
      });
      expect(evalRes.decision).toBe('allow');

      // Duplicate webhook delivery of same message_id must not block or double-count
      const dupEval = store.evaluateInboundBotTrigger({
        appId: 'cli_b',
        chatId: 'oc_g1',
        rootId: 'om_topic_1',
        peerKey: 'ou_bot_a',
        messageId: trigId,
        policy: confirm10,
        now: (now += 10),
      });
      expect(dupEval).toMatchObject({ decision: 'allow', reason: 'already_admitted' });

      // Effective final reply increments completedRounds exactly once
      const rec1 = store.recordEffectiveReply({
        appId: 'cli_b',
        triggerMessageId: trigId,
        replyMessageId: `om_reply_${i}`,
        now: (now += 500),
      });
      expect(rec1).toMatchObject({ recorded: true, reason: 'recorded', completedRounds: i });

      // Duplicate delivery receipt for same trigger is idempotent
      const rec2 = store.recordEffectiveReply({
        appId: 'cli_b',
        triggerMessageId: trigId,
        replyMessageId: `om_reply_${i}_dup`,
        now: (now += 10),
      });
      expect(rec2).toMatchObject({ recorded: false, reason: 'already_recorded' });
    }

    // 11th trigger arrives BEFORE round 11 starts -> confirm_new with trigger held
    const r11 = store.evaluateInboundBotTrigger({
      appId: 'cli_b',
      chatId: 'oc_g1',
      rootId: 'om_topic_1',
      peerKey: 'ou_bot_a',
      peerName: 'BotA',
      messageId: 'om_trig_11',
      policy: confirm10,
      payload: { message: { message_id: 'om_trig_11', text: 'round 11 question' } },
      now: (now += 1000),
    });
    expect(r11).toMatchObject({
      decision: 'confirm_new',
      completedRounds: 10,
      budgetRounds: 10,
      continueStep: 10,
      heldCount: 1,
      coalescedWithLocalPeerCard: false,
    });
    if (r11.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_b', 'oc_g1', r11.topicKey, 'ou_bot_a', r11.nonce, 'om_card_11');

    // Another trigger while card is pending does NOT emit a second card; it is held under same nonce
    const r12 = store.evaluateInboundBotTrigger({
      appId: 'cli_b',
      chatId: 'oc_g1',
      rootId: 'om_topic_1',
      peerKey: 'ou_bot_a',
      messageId: 'om_trig_12',
      policy: confirm10,
      payload: { message: { message_id: 'om_trig_12' } },
      now: (now += 1000),
    });
    expect(r12).toMatchObject({ decision: 'confirm_held', heldCount: 2, overflow: false, duplicate: false });
  });

  it('reserves in-flight slots against burst overshoots, never counts unanswered/released turns, and safely releases slots without inflating budget', () => {
    const now = 2_000_000;
    // Admitted bot trigger reserves the single N=1 in-flight slot
    const e1 = store.evaluateInboundBotTrigger({
      appId: 'cli_b',
      chatId: 'oc_g1',
      rootId: 'om_t1',
      peerKey: 'ou_bot_a',
      messageId: 'om_unanswered_1',
      policy: { mode: 'confirm', maxRounds: 1 },
      now,
    });
    expect(e1.decision).toBe('allow');
    expect(store.countInFlightTurns('cli_b', 'oc_g1', 'om_t1', 'ou_bot_a')).toBe(1);

    // Concurrent burst trigger arriving while om_unanswered_1 is still in-flight is deferred (cannot overshoot N=1!)
    const eBurst = store.evaluateInboundBotTrigger({
      appId: 'cli_b',
      chatId: 'oc_g1',
      rootId: 'om_t1',
      peerKey: 'ou_bot_a',
      messageId: 'om_burst_waiting',
      policy: { mode: 'confirm', maxRounds: 1 },
      payload: { message: { message_id: 'om_burst_waiting', chat_id: 'oc_g1' } },
      now: now + 50,
    });
    expect(eBurst).toMatchObject({ decision: 'defer_in_flight', completedRounds: 0, inFlightRounds: 1, budgetRounds: 1 });

    // Untracked human turn replying does NOT affect bot bucket
    expect(store.recordEffectiveReply({
      appId: 'cli_b',
      triggerMessageId: 'om_human_msg_1',
      replyMessageId: 'om_reply_h1',
      now: now + 100,
    })).toEqual({ recorded: false, reason: 'not_tracked' });

    // Unanswered turn fails/aborts -> releaseAdmittedTurn frees the in-flight slot without incrementing completedRounds!
    const rel = store.releaseAdmittedTurn({ appId: 'cli_b', triggerMessageId: 'om_unanswered_1', now: now + 150 });
    expect(rel).toMatchObject({ released: true, hasDeferredInFlight: true });
    expect(store.inspectBucket('cli_b', 'oc_g1', 'om_t1', 'ou_bot_a')?.completedRounds).toBe(0);
    expect(store.inspectBucket('cli_b', 'oc_g1', 'om_t1', 'ou_bot_a')?.budgetRounds).toBeNull();

    // Promoting deferred burst hands back strictly 1 slot for replay
    const promoted = store.promoteDeferredInFlight({
      appId: 'cli_b', chatId: 'oc_g1', topicKey: 'om_t1', peerKey: 'ou_bot_a',
      policy: { mode: 'confirm', maxRounds: 1 }, now: now + 160,
    });
    expect(promoted.kind).toBe('replay');
    if (promoted.kind === 'replay') {
      const leased = store.leaseApprovedHeldMessages('cli_b', promoted.nonce, { now: now + 165 });
      expect(leased).toHaveLength(1);
      expect(leased[0].messageId).toBe('om_burst_waiting');
      store.ackApprovedHeldMessage('cli_b', leased[0].nonce, leased[0].messageId, leased[0].claimToken);
    }

    // Because unanswered turn did not complete, the next real bot trigger is STILL round 1 (< 1)
    const e2 = store.evaluateInboundBotTrigger({
      appId: 'cli_b',
      chatId: 'oc_g1',
      rootId: 'om_t1',
      peerKey: 'ou_bot_a',
      messageId: 'om_real_1',
      policy: { mode: 'confirm', maxRounds: 1 },
      now: now + 200,
    });
    expect(e2).toMatchObject({ decision: 'allow', completedRounds: 0 });
    expect(store.recordEffectiveReply({
      appId: 'cli_b',
      triggerMessageId: 'om_real_1',
      replyMessageId: 'om_reply_1',
      now: now + 300,
    })).toMatchObject({ recorded: true, completedRounds: 1 });

    // Now before round 2 starts, confirm_new fires!
    const e3 = store.evaluateInboundBotTrigger({
      appId: 'cli_b',
      chatId: 'oc_g1',
      rootId: 'om_t1',
      peerKey: 'ou_bot_a',
      messageId: 'om_real_2',
      policy: { mode: 'confirm', maxRounds: 1 },
      payload: { id: 'om_real_2' },
      now: now + 400,
    });
    expect(e3.decision).toBe('confirm_new');
  });

  it('isolates counts by chat, topic vs top-level, receiver bot, and sender bot', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const now = 3_000_000;
    // Complete 1 round in (cli_b, oc_g1, om_topic_A, ou_bot_1)
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_topic_A', peerKey: 'ou_bot_1', messageId: 'om_1', policy: p1, now });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_1', replyMessageId: 'om_r1', now: now + 10 });

    // Same tuple hits limit
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_topic_A', peerKey: 'ou_bot_1', messageId: 'om_2', policy: p1, payload: {}, now: now + 20 }).decision)
      .toBe('confirm_new');

    // Different topic -> allowed
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_topic_B', peerKey: 'ou_bot_1', messageId: 'om_3', policy: p1, now: now + 20 }).decision)
      .toBe('allow');
    // Regular group top-level (undefined rootId) -> isolated from topics
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: undefined, peerKey: 'ou_bot_1', messageId: 'om_4', policy: p1, now: now + 20 }).decision)
      .toBe('allow');
    // Different sender bot in same topic -> isolated
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_topic_A', peerKey: 'ou_bot_2', messageId: 'om_5', policy: p1, now: now + 20 }).decision)
      .toBe('allow');
    // Different chat -> isolated
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g2', rootId: 'om_topic_A', peerKey: 'ou_bot_1', messageId: 'om_6', policy: p1, now: now + 20 }).decision)
      .toBe('allow');
    // Different receiver bot -> isolated
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_c', chatId: 'oc_g1', rootId: 'om_topic_A', peerKey: 'ou_bot_1', messageId: 'om_7', policy: p1, now: now + 20 }).decision)
      .toBe('allow');
  });

  it('supports pause mode with single notice and resets cleanly on trusted human message', () => {
    let now = 4_000_000;
    for (let i = 1; i <= 3; i++) {
      store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_tp', peerKey: 'ou_bot_a', messageId: `om_p${i}`, policy: pause3, now: (now += 100) });
      store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: `om_p${i}`, replyMessageId: `om_pr${i}`, now: (now += 50) });
    }
    const p4 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_tp', peerKey: 'ou_bot_a', messageId: 'om_p4', policy: pause3, now: (now += 100) });
    expect(p4).toMatchObject({ decision: 'pause', completedRounds: 3, budgetRounds: 3, sendPauseNotice: true });

    // Next trigger while paused drops silently (no duplicate notice)
    const p5 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_tp', peerKey: 'ou_bot_a', messageId: 'om_p5', policy: pause3, now: (now += 100) });
    expect(p5.decision).toBe('drop_stopped');

    // Trusted human speaks in THAT topic -> counter and pause state reset!
    expect(store.resetTopicOnHumanMessage({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_tp', now: (now += 100) })).toBe(1);
    const p6 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_tp', peerKey: 'ou_bot_a', messageId: 'om_p6', policy: pause3, now: (now += 100) });
    expect(p6).toMatchObject({ decision: 'allow', completedRounds: 0, budgetRounds: 3 });

    // Pause notice text never <at>-mentions the bot
    const text = buildBotRoundPauseNoticeText({ peerName: 'BotA', peerKey: 'ou_bot_a', limit: 3, locale: 'zh' });
    expect(text).not.toContain('<at');
    expect(text).toContain('3');
  });

  it('Adversarial #1 (mid-flight human intervention): stale pre-reset in-flight reply does not pollute fresh cycle', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 5_000_000;
    // Turn admitted at t0
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t', peerKey: 'ou_a', messageId: 'om_inflight', policy: p1, now: t0 }).decision)
      .toBe('allow');
    // Human intervenes in topic at t0 + 1000 BEFORE the CLI reply lands
    store.resetTopicOnHumanMessage({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t', now: t0 + 1000 });
    // Delayed final reply from pre-reset turn lands at t0 + 2000 -> MUST NOT increment new cycle
    const res = store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_inflight', replyMessageId: 'om_late', now: t0 + 2000 });
    expect(res).toMatchObject({ recorded: false, reason: 'stale_before_human_reset', completedRounds: 0 });
    expect(store.inspectBucket('cli_b', 'oc_g1', 'om_t', 'ou_a')?.completedRounds).toBe(0);
  });

  it('Adversarial #2 (partial write / send failure rollback + restart persistence)', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 6_000_000;
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t', peerKey: 'ou_a', messageId: 'om_1', policy: p1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_1', replyMessageId: 'om_r1', now: t0 + 10 });

    const c1 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t', peerKey: 'ou_a', messageId: 'om_2', policy: p1, payload: { m: 2 }, now: t0 + 20 });
    expect(c1.decision).toBe('confirm_new');
    if (c1.decision !== 'confirm_new') return;

    // Simulated Feishu card send failure -> rollback cleans pending nonce & held rows
    expect(store.rollbackPendingCard('cli_b', 'oc_g1', c1.topicKey, 'ou_a', c1.nonce)).toBe(true);
    expect(store.countHeldMessages('cli_b', c1.nonce)).toBe(0);

    // Next trigger cleanly opens a fresh card instead of getting deadlocked in confirm_held
    const c2 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t', peerKey: 'ou_a', messageId: 'om_3', policy: p1, payload: { m: 3 }, now: t0 + 30 });
    expect(c2.decision).toBe('confirm_new');
    if (c2.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_b', 'oc_g1', c2.topicKey, 'ou_a', c2.nonce, 'om_card_real');

    // Close and reopen SQLite (daemon restart simulation) -> state & held message survive!
    store.close();
    store = BotRoundGuardStore.open(tmpDir);
    const snap = store.inspectBucket('cli_b', 'oc_g1', 'om_t', 'ou_a');
    expect(snap?.completedRounds).toBe(1);
    expect(snap?.pendingNonce).toBe(c2.nonce);
    expect(snap?.pendingCardMessageId).toBe('om_card_real');
    expect(store.countHeldMessages('cli_b', c2.nonce)).toBe(1);
  });

  it('Adversarial #3 (backlog cap, 24h TTL expiry, forged/unauthorized/duplicate card clicks)', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 7_000_000;
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t', peerKey: 'ou_a', messageId: 'om_1', policy: p1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_1', replyMessageId: 'om_r1', now: t0 + 10 });

    const first = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t', peerKey: 'ou_a', messageId: 'om_hold_1', policy: p1, payload: { idx: 1 }, now: t0 + 20 });
    expect(first.decision).toBe('confirm_new');
    if (first.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_b', 'oc_g1', first.topicKey, 'ou_a', first.nonce, 'om_card_1');

    // Burst 8 messages while pending -> capped strictly at BOT_ROUND_MAX_HELD_MESSAGES (5)
    for (let i = 2; i <= 8; i++) {
      const h = store.evaluateInboundBotTrigger({
        appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t', peerKey: 'ou_a',
        messageId: `om_hold_${i}`, policy: p1, payload: { idx: i }, now: t0 + 20 + i,
      });
      expect(h.decision).toBe('confirm_held');
      if (h.decision === 'confirm_held') {
        expect(h.overflow).toBe(i > BOT_ROUND_MAX_HELD_MESSAGES);
      }
    }
    expect(store.countHeldMessages('cli_b', first.nonce)).toBe(BOT_ROUND_MAX_HELD_MESSAGES);

    // Card JSON itself never <at>-mentions any bot
    const cardJson = buildBotRoundConfirmCard({
      appId: 'cli_b', chatId: 'oc_g1', topicKey: first.topicKey, peerKey: 'ou_a', peerName: 'BotA',
      nonce: first.nonce, completedRounds: 1, budgetRounds: 1, continueStep: 1, heldCount: 5, locale: 'zh',
    });
    expect(cardJson).not.toContain('<at');

    const replayFn = vi.fn();
    const baseClick = (overrides: Record<string, any> = {}) => ({
      operator: { open_id: 'ou_human_ok', union_id: 'on_human_ok' },
      context: { open_chat_id: 'oc_g1', open_message_id: 'om_card_1' },
      open_message_id: 'om_card_1',
      action: {
        value: {
          action: BOT_ROUND_CONTINUE_ACTION,
          app_id: 'cli_b',
          chat_id: 'oc_g1',
          topic_key: first.topicKey,
          peer_key: 'ou_a',
          nonce: first.nonce,
        },
      },
      ...overrides,
    });
    const makeDeps = (authorized = true, nowMs = t0 + 500) => ({
      dataDir: tmpDir,
      store,
      isAuthorizedHuman: () => authorized,
      replayHeldMessage: replayFn,
      localeForBot: () => 'zh' as const,
      now: () => nowMs,
    });

    // Unauthorized human / blocked user / bot -> rejected with toast, 0 state mutation
    expect(handleBotRoundConfirmCardAction(baseClick(), 'cli_b', makeDeps(false))).toMatchObject({ toast: { type: 'error' } });
    // Forged wrong app_id -> rejected
    expect(handleBotRoundConfirmCardAction(baseClick(), 'cli_other', makeDeps(true))).toMatchObject({ toast: { type: 'error' } });
    // Cross-chat context mismatch -> rejected
    expect(handleBotRoundConfirmCardAction(baseClick({ context: { open_chat_id: 'oc_other', open_message_id: 'om_card_1' } }), 'cli_b', makeDeps(true)))
      .toMatchObject({ toast: { type: 'error' } });
    // Wrong card_message_id -> rejected
    expect(handleBotRoundConfirmCardAction(baseClick({ open_message_id: 'om_forged_card' }), 'cli_b', makeDeps(true)))
      .toMatchObject({ toast: { type: 'error' } });
    // Wrong nonce -> rejected
    expect(handleBotRoundConfirmCardAction(baseClick({
      action: { value: { action: BOT_ROUND_CONTINUE_ACTION, app_id: 'cli_b', chat_id: 'oc_g1', topic_key: first.topicKey, peer_key: 'ou_a', nonce: 'bad-nonce' } },
    }), 'cli_b', makeDeps(true))).toMatchObject({ toast: { type: 'error' } });
    expect(replayFn).not.toHaveBeenCalled();

    // Valid authorized click -> replays capped to `step` (N=1 -> replays 1, preventing small-budget overshoot)
    const okCard = handleBotRoundConfirmCardAction(baseClick(), 'cli_b', makeDeps(true));
    expect(okCard.header).toBeDefined();
    expect(replayFn).toHaveBeenCalledTimes(1);
    expect(store.countHeldMessages('cli_b', first.nonce)).toBe(0);

    // Missing cardMessageId when card was bound fails closed (never skips card_mismatch check)
    const rMiss = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t_miss', peerKey: 'ou_a', messageId: 'om_m1', policy: p1, now: t0 });
    expect(rMiss.decision).toBe('allow');
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_m1', replyMessageId: 'om_mr1', now: t0 + 10 });
    const cMiss = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t_miss', peerKey: 'ou_a', messageId: 'om_m2', policy: p1, payload: { m: 2 }, now: t0 + 20 });
    expect(cMiss.decision).toBe('confirm_new');
    if (cMiss.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_b', 'oc_g1', cMiss.topicKey, 'ou_a', cMiss.nonce, 'om_bound_card');
    expect(store.resolveConfirmAction({
      appId: 'cli_b', chatId: 'oc_g1', topicKey: cMiss.topicKey, peerKey: 'ou_a', nonce: cMiss.nonce, action: 'continue', cardMessageId: undefined, now: t0 + 30,
    })).toEqual({ ok: false, reason: 'card_mismatch' });

    // Duplicate click on the exact same card -> rejected, ZERO extra replay!
    expect(handleBotRoundConfirmCardAction(baseClick(), 'cli_b', makeDeps(true))).toMatchObject({ toast: { type: 'error' } });
    expect(replayFn).toHaveBeenCalledTimes(1);

    // Test 24h TTL expiry on a fresh card
    const r2 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t2', peerKey: 'ou_a', messageId: 'om_e1', policy: p1, now: t0 });
    expect(r2.decision).toBe('allow');
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_e1', replyMessageId: 'om_er1', now: t0 + 10 });
    const cExp = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t2', peerKey: 'ou_a', messageId: 'om_e2', policy: p1, payload: { e: 2 }, now: t0 + 20 });
    expect(cExp.decision).toBe('confirm_new');
    if (cExp.decision !== 'confirm_new') return;
    const expiredClick = handleBotRoundConfirmCardAction({
      operator: { open_id: 'ou_human_ok' },
      context: { open_chat_id: 'oc_g1' },
      action: {
        value: {
          action: BOT_ROUND_CONTINUE_ACTION, app_id: 'cli_b', chat_id: 'oc_g1', topic_key: cExp.topicKey, peer_key: 'ou_a', nonce: cExp.nonce,
        },
      },
    }, 'cli_b', makeDeps(true, t0 + 20 + BOT_ROUND_PENDING_TTL_MS + 1));
    expect(expiredClick).toMatchObject({ toast: { type: 'error' } });

    // Lazy 24h TTL expiry inside evaluateInboundBotTrigger: if nobody clicked
    // the card within 24h, a fresh trigger cleans up the stale nonce/held rows
    // and emits a brand-new confirm card instead of appending to the dead card.
    const r3 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t3', peerKey: 'ou_a', messageId: 'om_lz1', policy: p1, now: t0 });
    expect(r3.decision).toBe('allow');
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_lz1', replyMessageId: 'om_lzr1', now: t0 + 10 });
    const cOld = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t3', peerKey: 'ou_a', messageId: 'om_lz2', policy: p1, payload: { old: true }, now: t0 + 20 });
    expect(cOld.decision).toBe('confirm_new');
    if (cOld.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_b', 'oc_g1', cOld.topicKey, 'ou_a', cOld.nonce, 'om_card_old');
    const cFresh = store.evaluateInboundBotTrigger({
      appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t3', peerKey: 'ou_a', messageId: 'om_lz3',
      policy: p1, payload: { fresh: true }, now: t0 + 20 + BOT_ROUND_PENDING_TTL_MS + 1,
    });
    expect(cFresh.decision).toBe('confirm_new');
    if (cFresh.decision !== 'confirm_new') return;
    expect(cFresh.nonce).not.toBe(cOld.nonce);
    expect(cFresh.heldCount).toBe(1);
    expect(store.countHeldMessages('cli_b', cOld.nonce)).toBe(0);
  });

  it('dual-bot ping-pong simulation (A=10 <-> B=10 & asymmetric A=5 <-> B=10): single card, no back-to-back duplicate popup', () => {
    let now = 8_000_000;
    const topic = 'om_dual_topic';
    const chat = 'oc_dual';
    const polA = { mode: 'confirm' as const, maxRounds: 10 };
    const polB = { mode: 'confirm' as const, maxRounds: 10 };

    // Simulate 10 full back-and-forth rounds: A asks B -> B replies -> A replies
    for (let r = 1; r <= 10; r++) {
      const mAB = `om_ab_${r}`;
      const evalB = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: chat, rootId: topic, peerKey: 'ou_a', peerAppId: 'cli_a', messageId: mAB, policy: polB, now: (now += 100) });
      expect(evalB.decision).toBe('allow');
      store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: mAB, replyMessageId: `om_ba_${r}`, now: (now += 100) });

      const mBA = `om_ba_${r}`;
      const evalA = store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: chat, rootId: topic, peerKey: 'ou_b', peerAppId: 'cli_b', messageId: mBA, policy: polA, now: (now += 100) });
      expect(evalA.decision).toBe('allow');
      store.recordEffectiveReply({ appId: 'cli_a', triggerMessageId: mBA, replyMessageId: `om_ab_reply_${r}`, now: (now += 100) });
    }

    // Round 11 trigger from A hits B -> ONLY B emits ONE confirm card
    const mAB11 = 'om_ab_11';
    const hitB = store.evaluateInboundBotTrigger({
      appId: 'cli_b', chatId: chat, rootId: topic, peerKey: 'ou_a', peerAppId: 'cli_a', messageId: mAB11,
      policy: polB, payload: { msg: mAB11 }, now: (now += 100),
    });
    expect(hitB.decision).toBe('confirm_new');
    if (hitB.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_b', chat, hitB.topicKey, 'ou_a', hitB.nonce, 'om_card_b11');

    // Authorized human clicks Continue +10 on B's card (with co-hosted peer A synced)
    const replays: Array<{ appId: string; payload: unknown }> = [];
    const cardRes = handleBotRoundConfirmCardAction({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: chat, open_message_id: 'om_card_b11' },
      open_message_id: 'om_card_b11',
      action: {
        value: {
          action: BOT_ROUND_CONTINUE_ACTION,
          app_id: 'cli_b', chat_id: chat, topic_key: hitB.topicKey, peer_key: 'ou_a', nonce: hitB.nonce,
        },
      },
    }, 'cli_b', {
      dataDir: tmpDir,
      store,
      isAuthorizedHuman: () => true,
      listAuthorizedCoHostedPeers: () => [{ appId: 'cli_a', mode: 'confirm', maxRounds: 10 }],
      replayHeldMessage: (payload, appId) => replays.push({ appId, payload }),
      localeForBot: () => 'zh',
      now: () => (now += 100),
    });
    expect(cardRes.header).toBeDefined();
    expect(replays).toEqual([{ appId: 'cli_b', payload: { msg: mAB11 } }]);

    // Replayed round 11..20 run smoothly on BOTH B and A with ZERO back-to-back card from A!
    for (let r = 11; r <= 20; r++) {
      const mAB = r === 11 ? mAB11 : `om_ab_${r}`;
      const eB = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: chat, rootId: topic, peerKey: 'ou_a', peerAppId: 'cli_a', messageId: mAB, policy: polB, now: (now += 100) });
      expect(eB.decision).toBe('allow');
      store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: mAB, replyMessageId: `om_ba_${r}`, now: (now += 100) });

      const eA = store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: chat, rootId: topic, peerKey: 'ou_b', peerAppId: 'cli_b', messageId: `om_ba_${r}`, policy: polA, now: (now += 100) });
      expect(eA.decision).toBe('allow');
      store.recordEffectiveReply({ appId: 'cli_a', triggerMessageId: `om_ba_${r}`, replyMessageId: `om_ab_reply_${r}`, now: (now += 100) });
    }

    // Round 21 triggers the next single card cleanly!
    const hit21 = store.evaluateInboundBotTrigger({
      appId: 'cli_b', chatId: chat, rootId: topic, peerKey: 'ou_a', peerAppId: 'cli_a', messageId: 'om_ab_21',
      policy: polB, payload: { msg: 'om_ab_21' }, now: (now += 100),
    });
    expect(hit21).toMatchObject({ decision: 'confirm_new', completedRounds: 20, budgetRounds: 20 });
  });

  it('coalesces simultaneous duplex burst without deadlock and replays both sides when approved', () => {
    let now = 9_000_000;
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: 'oc_d', rootId: 'om_t', peerKey: 'ou_b', peerAppId: 'cli_b', messageId: 'om_a1', policy: p1, now });
    store.recordEffectiveReply({ appId: 'cli_a', triggerMessageId: 'om_a1', replyMessageId: 'om_ar1', now: now + 10 });
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_d', rootId: 'om_t', peerKey: 'ou_a', peerAppId: 'cli_a', messageId: 'om_b1', policy: p1, now: now + 10 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_b1', replyMessageId: 'om_br1', now: now + 20 });

    // A hits limit at t+100 -> emits real card
    const cA = store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: 'oc_d', rootId: 'om_t', peerKey: 'ou_b', peerAppId: 'cli_b', messageId: 'om_a2', policy: p1, payload: { side: 'A' }, now: now + 100 });
    expect(cA).toMatchObject({ decision: 'confirm_new', coalescedWithLocalPeerCard: false });
    if (cA.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_a', 'oc_d', cA.topicKey, 'ou_b', cA.nonce, 'om_card_a');

    // B hits limit 50ms later -> coalesces (does NOT emit a second Feishu card)
    const cB = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_d', rootId: 'om_t', peerKey: 'ou_a', peerAppId: 'cli_a', messageId: 'om_b2', policy: p1, payload: { side: 'B' }, now: now + 150 });
    expect(cB).toMatchObject({ decision: 'confirm_new', coalescedWithLocalPeerCard: true });

    // Human clicks Exempt on A's card -> settles BOTH A and B and replays BOTH held payloads!
    const replays: Array<{ appId: string; payload: unknown }> = [];
    handleBotRoundConfirmCardAction({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: 'oc_d', open_message_id: 'om_card_a' },
      open_message_id: 'om_card_a',
      action: {
        value: { action: BOT_ROUND_EXEMPT_ACTION, app_id: 'cli_a', chat_id: 'oc_d', topic_key: cA.topicKey, peer_key: 'ou_b', nonce: cA.nonce },
      },
    }, 'cli_a', {
      dataDir: tmpDir,
      store,
      isAuthorizedHuman: () => true,
      listAuthorizedCoHostedPeers: () => [{ appId: 'cli_b', mode: 'confirm', maxRounds: 1 }],
      replayHeldMessage: (payload, appId) => replays.push({ appId, payload }),
      localeForBot: () => 'zh',
      now: () => now + 200,
    });
    expect(replays).toEqual([
      { appId: 'cli_a', payload: { side: 'A' } },
      { appId: 'cli_b', payload: { side: 'B' } },
    ]);
    expect(store.inspectBucket('cli_b', 'oc_d', 'om_t', 'ou_a')?.exemptUntilHuman).toBe(true);
    expect(store.inspectBucket('cli_b', 'oc_d', 'om_t', 'ou_a')?.pendingNonce).toBeNull();
  });

  it('promotes a coalesced peer bucket to emit its own card if the peer was NOT synced (cross-owner) after coalesce window', () => {
    const now = 10_000_000;
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: 'oc_x', rootId: 'om_t', peerKey: 'ou_b', peerAppId: 'cli_b', messageId: 'om_a1', policy: p1, now });
    store.recordEffectiveReply({ appId: 'cli_a', triggerMessageId: 'om_a1', replyMessageId: 'om_ar1', now: now + 10 });
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_x', rootId: 'om_t', peerKey: 'ou_a', peerAppId: 'cli_a', messageId: 'om_b1', policy: p1, now: now + 10 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_b1', replyMessageId: 'om_br1', now: now + 20 });

    const cA = store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: 'oc_x', rootId: 'om_t', peerKey: 'ou_b', peerAppId: 'cli_b', messageId: 'om_a2', policy: p1, payload: { a: 2 }, now: now + 100 });
    expect(cA.decision).toBe('confirm_new');
    if (cA.decision !== 'confirm_new') return;
    // Peer card MUST be confirmed-sent before another bot coalesces against it!
    store.attachPendingCardMessageId('cli_a', 'oc_x', cA.topicKey, 'ou_b', cA.nonce, 'om_card_ax');
    // B coalesces initially
    const cB = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_x', rootId: 'om_t', peerKey: 'ou_a', peerAppId: 'cli_a', messageId: 'om_b2', policy: p1, payload: { b: 2 }, now: now + 150 });
    expect(cB).toMatchObject({ decision: 'confirm_new', coalescedWithLocalPeerCard: true });

    // A's owner clicks Stop on A ONLY (not authorized on B -> coHostedPeers=[])
    store.resolveConfirmAction({
      appId: 'cli_a', chatId: 'oc_x', topicKey: cA.topicKey, peerKey: 'ou_b', nonce: cA.nonce, action: 'stop', cardMessageId: 'om_card_ax', coHostedPeers: [], now: now + 200,
    });

    // Later trigger hits B after A no longer has a pending card -> B promotes and emits its own real card (zero deadlock!)
    const cB2 = store.evaluateInboundBotTrigger({
      appId: 'cli_b', chatId: 'oc_x', rootId: 'om_t', peerKey: 'ou_a', peerAppId: 'cli_a', messageId: 'om_b3',
      policy: p1, payload: { b: 3 }, now: now + BOT_ROUND_DUAL_CARD_COALESCE_MS + 500,
    });
    expect(cB2).toMatchObject({ decision: 'confirm_new', coalescedWithLocalPeerCard: false, heldCount: 2 });
  });

  it('strictly scopes co-hosted coalescing & confirmation sync to the exact participating pair in the same topic', () => {
    const now = 10_500_000;
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const chat = 'oc_3bot';
    const topic = 'om_shared_topic';

    // Pair 1: Bot A <-> Bot B
    store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: chat, rootId: topic, peerKey: 'ou_b_in_a', peerAppId: 'cli_b', messageId: 'om_ab_1', policy: p1, now });
    store.recordEffectiveReply({ appId: 'cli_a', triggerMessageId: 'om_ab_1', replyMessageId: 'om_ab_r1', now: now + 10 });
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: chat, rootId: topic, peerKey: 'ou_a_in_b', peerAppId: 'cli_a', messageId: 'om_ba_1', policy: p1, now: now + 10 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_ba_1', replyMessageId: 'om_ba_r1', now: now + 20 });

    // Unrelated Pair 2 in the EXACT SAME (chat, topic): Bot C <-> Bot A AND Bot C <-> External Bot
    store.evaluateInboundBotTrigger({ appId: 'cli_c', chatId: chat, rootId: topic, peerKey: 'ou_a_in_c', peerAppId: 'cli_a', messageId: 'om_ca_1', policy: p1, now: now + 20 });
    store.recordEffectiveReply({ appId: 'cli_c', triggerMessageId: 'om_ca_1', replyMessageId: 'om_ca_r1', now: now + 30 });
    store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: chat, rootId: topic, peerKey: 'ou_c_in_a', peerAppId: 'cli_c', messageId: 'om_ac_1', policy: p1, now: now + 30 });
    store.recordEffectiveReply({ appId: 'cli_a', triggerMessageId: 'om_ac_1', replyMessageId: 'om_ac_r1', now: now + 40 });
    store.evaluateInboundBotTrigger({ appId: 'cli_c', chatId: chat, rootId: topic, peerKey: 'ou_external_bot', messageId: 'om_ce_1', policy: p1, now: now + 40 });
    store.recordEffectiveReply({ appId: 'cli_c', triggerMessageId: 'om_ce_1', replyMessageId: 'om_ce_r1', now: now + 50 });

    // Bot B hits limit with Bot A -> emits Card B
    const cB = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: chat, rootId: topic, peerKey: 'ou_a_in_b', peerAppId: 'cli_a', messageId: 'om_ba_2', policy: p1, payload: { pair: 'A->B' }, now: now + 100 });
    expect(cB).toMatchObject({ decision: 'confirm_new', coalescedWithLocalPeerCard: false });
    if (cB.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_b', chat, cB.topicKey, 'ou_a_in_b', cB.nonce, 'om_card_b');

    // Within 50ms: Bot C hits limit with Bot A -> MUST NOT coalesce with Bot B's card!
    const cCA = store.evaluateInboundBotTrigger({ appId: 'cli_c', chatId: chat, rootId: topic, peerKey: 'ou_a_in_c', peerAppId: 'cli_a', messageId: 'om_ca_2', policy: p1, payload: { pair: 'A->C' }, now: now + 150 });
    expect(cCA).toMatchObject({ decision: 'confirm_new', coalescedWithLocalPeerCard: false });

    // Within 50ms: Bot C hits limit with external bot (peerAppId=undefined) -> MUST NOT coalesce!
    const cCE = store.evaluateInboundBotTrigger({ appId: 'cli_c', chatId: chat, rootId: topic, peerKey: 'ou_external_bot', messageId: 'om_ce_2', policy: p1, payload: { pair: 'Ext->C' }, now: now + 160 });
    expect(cCE).toMatchObject({ decision: 'confirm_new', coalescedWithLocalPeerCard: false });

    // Bot A hits limit with Bot B -> DOES coalesce with Bot B's card!
    const cAB = store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: chat, rootId: topic, peerKey: 'ou_b_in_a', peerAppId: 'cli_b', messageId: 'om_ab_2', policy: p1, payload: { pair: 'B->A' }, now: now + 170 });
    expect(cAB).toMatchObject({ decision: 'confirm_new', coalescedWithLocalPeerCard: true });

    // Click Continue on Bot B's card with ALL local bots authorized -> ONLY updates B<->A pair!
    const res = store.resolveConfirmAction({
      appId: 'cli_b',
      chatId: chat,
      topicKey: cB.topicKey,
      peerKey: 'ou_a_in_b',
      nonce: cB.nonce,
      action: 'continue',
      cardMessageId: 'om_card_b',
      coHostedPeers: [
        { appId: 'cli_a', mode: 'confirm', maxRounds: 1 },
        { appId: 'cli_c', mode: 'confirm', maxRounds: 1 },
      ],
      now: now + 200,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Bot A's reverse bucket facing Bot B advanced & approved for replay
    expect(store.inspectBucket('cli_a', chat, topic, 'ou_b_in_a')?.budgetRounds).toBe(2);
    expect(res.peerReplayTargets).toHaveLength(1);
    expect(res.peerReplayTargets?.[0].appId).toBe('cli_a');

    // Bot A's bucket facing Bot C, Bot C's bucket facing Bot A, and Bot C's external bucket are 100% UNTOUCHED!
    expect(store.inspectBucket('cli_a', chat, topic, 'ou_c_in_a')?.budgetRounds).toBeNull();
    expect(store.inspectBucket('cli_c', chat, topic, 'ou_a_in_c')?.budgetRounds).toBeNull();
    expect(store.inspectBucket('cli_c', chat, topic, 'ou_a_in_c')?.pendingNonce).toBe((cCA as any).nonce);
    expect(store.inspectBucket('cli_c', chat, topic, 'ou_external_bot')?.budgetRounds).toBeNull();
    expect(store.inspectBucket('cli_c', chat, topic, 'ou_external_bot')?.pendingNonce).toBe((cCE as any).nonce);
  });

  it('Adversarial #4 (mid-flight policy change confirm -> unlimited preserves unapproved held for explicit human action; confirm -> pause rejects; pause notice rollback)', () => {
    const t0 = 12_000_000;
    const confirm1 = { mode: 'confirm' as const, maxRounds: 1 };
    const pause1 = { mode: 'pause' as const, maxRounds: 1 };

    // 1) Confirm -> policy changed to unlimited: unapproved held messages stay preserved
    // (never silently wiped, never auto-replayed); qualified human can explicitly Stop
    // without blocking future unlimited triggers, OR explicitly Continue!
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t1', peerKey: 'ou_a', messageId: 'om_1', policy: confirm1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_1', replyMessageId: 'om_r1', now: t0 + 10 });
    const c1 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t1', peerKey: 'ou_a', messageId: 'om_2', policy: confirm1, payload: { stale: 1 }, now: t0 + 20 });
    expect(c1.decision).toBe('confirm_new');
    if (c1.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_b', 'oc_m', c1.topicKey, 'ou_a', c1.nonce, 'om_card_m1');
    // New trigger under unlimited passes freely without deleting om_2!
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t1', peerKey: 'ou_a', messageId: 'om_new_u', policy: { mode: 'unlimited', maxRounds: 10 }, now: t0 + 25 })).toMatchObject({ decision: 'allow', reason: 'unlimited' });
    expect(store.countHeldMessages('cli_b', c1.nonce)).toBe(1);
    // Explicit Stop under unlimited genuinely sets stoppedUntilHuman=true (blocks future triggers until a human resets)
    expect(store.resolveConfirmAction({
      appId: 'cli_b', chatId: 'oc_m', topicKey: c1.topicKey, peerKey: 'ou_a', nonce: c1.nonce,
      action: 'stop', cardMessageId: 'om_card_m1', currentPolicyMode: 'unlimited', now: t0 + 30,
    })).toMatchObject({ ok: true, action: 'stop' });
    expect(store.inspectBucket('cli_b', 'oc_m', 'om_t1', 'ou_a')?.stoppedUntilHuman).toBe(true);
    expect(store.countHeldMessages('cli_b', c1.nonce)).toBe(0);
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t1', peerKey: 'ou_a', messageId: 'om_after_stop_u', policy: { mode: 'unlimited', maxRounds: 10 }, now: t0 + 35 }).decision)
      .toBe('drop_stopped');
    store.resetTopicOnHumanMessage({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t1', now: t0 + 40 });
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t1', peerKey: 'ou_a', messageId: 'om_after_reset_u', policy: { mode: 'unlimited', maxRounds: 10 }, now: t0 + 45 }))
      .toMatchObject({ decision: 'allow', reason: 'unlimited' });

    // 2) Confirm -> policy changed to pause -> bound stale confirm card fails closed (`policy_changed`) & clears pending
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t2b', peerKey: 'ou_a', messageId: 'om_pb1', policy: confirm1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_pb1', replyMessageId: 'om_pbr1', now: t0 + 10 });
    const cPause = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t2b', peerKey: 'ou_a', messageId: 'om_pb2', policy: confirm1, payload: { old: 1 }, now: t0 + 20 });
    if (cPause.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_b', 'oc_m', cPause.topicKey, 'ou_a', cPause.nonce, 'om_card_pause_1');
    expect(store.resolveConfirmAction({
      appId: 'cli_b', chatId: 'oc_m', topicKey: cPause.topicKey, peerKey: 'ou_a', nonce: cPause.nonce,
      action: 'continue', cardMessageId: 'om_card_pause_1', currentPolicyMode: 'pause', now: t0 + 25,
    })).toEqual({ ok: false, reason: 'policy_changed' });
    expect(store.countHeldMessages('cli_b', cPause.nonce)).toBe(0);

    // 3) Confirm -> policy changed to pause -> next trigger clears pending nonce & old card cannot defeat pause
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t2', peerKey: 'ou_a', messageId: 'om_p1', policy: confirm1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_p1', replyMessageId: 'om_pr1', now: t0 + 10 });
    const c2 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t2', peerKey: 'ou_a', messageId: 'om_p2', policy: confirm1, payload: { old: 1 }, now: t0 + 20 });
    expect(c2.decision).toBe('confirm_new');
    if (c2.decision !== 'confirm_new') return;
    const paused = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t2', peerKey: 'ou_a', messageId: 'om_p3', policy: pause1, now: t0 + 30 });
    expect(paused).toMatchObject({ decision: 'pause', sendPauseNotice: true });
    expect(store.inspectBucket('cli_b', 'oc_m', 'om_t2', 'ou_a')?.pendingNonce).toBeNull();
    expect(store.countHeldMessages('cli_b', c2.nonce)).toBe(0);

    // 4) Pause notice rollback (e.g. ingressGap or failed send) -> stays stopped, delivers notice once on next live trigger
    expect(store.rollbackPauseNotice('cli_b', 'oc_m', 'om_t2', 'ou_a')).toBe(true);
    const liveRetry = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t2', peerKey: 'ou_a', messageId: 'om_p4', policy: pause1, now: t0 + 40 });
    expect(liveRetry).toMatchObject({ decision: 'pause', sendPauseNotice: true });
    // Subsequent trigger drops silently
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t2', peerKey: 'ou_a', messageId: 'om_p5', policy: pause1, now: t0 + 50 }).decision)
      .toBe('drop_stopped');

    // 4) Non-coalesced in-flight card (pendingCardMessageId=null, pendingCoalesced=false) NEVER double-emits card
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t3', peerKey: 'ou_a', messageId: 'om_i1', policy: confirm1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_i1', replyMessageId: 'om_ir1', now: t0 + 10 });
    const cInFlight = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t3', peerKey: 'ou_a', messageId: 'om_i2', policy: confirm1, payload: { i: 2 }, now: t0 + 20 });
    expect(cInFlight.decision).toBe('confirm_new');
    // Second trigger arrives before attachPendingCardMessageId completes -> MUST be confirm_held, NOT a second confirm_new!
    const cSecond = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t3', peerKey: 'ou_a', messageId: 'om_i3', policy: confirm1, payload: { i: 3 }, now: t0 + 25 });
    expect(cSecond.decision).toBe('confirm_held');
  });

  it('keeps independent hard circuit breaker (BotLoopBreaker) active even when botRounds is unlimited or topic is exempt', () => {
    const breaker = BotLoopBreaker.open(tmpDir, 'cli_b');
    const key = botLoopKey('oc_g1', 'om_t', 'ou_bot_a');
    // Soft guard in unlimited mode allows everything
    for (let i = 1; i <= 5; i++) {
      expect(store.evaluateInboundBotTrigger({
        appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t', peerKey: 'ou_bot_a', messageId: `om_u_${i}`, policy: unlimited,
      }).decision).toBe('allow');
    }
    // Independent hard breaker configured at limit 3 still drops the 4th message!
    expect(breaker.admitBotMessage(key, 'om_u_1', 3)).toBe(true);
    expect(breaker.admitBotMessage(key, 'om_u_2', 3)).toBe(true);
    expect(breaker.admitBotMessage(key, 'om_u_3', 3)).toBe(true);
    expect(breaker.admitBotMessage(key, 'om_u_4', 3)).toBe(false);
  });

  it('stop action drops held messages and never mutates other topics', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 11_000_000;
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t1', peerKey: 'ou_a', messageId: 'om_1', policy: p1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_1', replyMessageId: 'om_r1', now: t0 + 10 });
    const c1 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t1', peerKey: 'ou_a', messageId: 'om_2', policy: p1, payload: { x: 1 }, now: t0 + 20 });
    expect(c1.decision).toBe('confirm_new');
    if (c1.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_b', 'oc_g1', c1.topicKey, 'ou_a', c1.nonce, 'om_card_stop_1');

    const replayFn = vi.fn();
    const res = handleBotRoundConfirmCardAction({
      operator: { open_id: 'ou_admin' },
      context: { open_chat_id: 'oc_g1', open_message_id: 'om_card_stop_1' },
      action: { value: { action: BOT_ROUND_STOP_ACTION, app_id: 'cli_b', chat_id: 'oc_g1', topic_key: c1.topicKey, peer_key: 'ou_a', nonce: c1.nonce } },
    }, 'cli_b', {
      dataDir: tmpDir,
      store,
      isAuthorizedHuman: () => true,
      replayHeldMessage: replayFn,
      localeForBot: () => 'en',
      now: () => t0 + 50,
    });
    expect(res.header.template).toBe('grey');
    expect(replayFn).not.toHaveBeenCalled();
    expect(store.countHeldMessages('cli_b', c1.nonce)).toBe(0);
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t1', peerKey: 'ou_a', messageId: 'om_3', policy: p1, now: t0 + 60 }).decision)
      .toBe('drop_stopped');
    // Different topic is unaffected
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_g1', rootId: 'om_t2', peerKey: 'ou_a', messageId: 'om_4', policy: p1, now: t0 + 60 }).decision)
      .toBe('allow');
    expect(botRoundTopicKey('oc_g1', undefined)).toBe('chat:oc_g1');
  });

  it('enforces TTL, human-reset, stopped, dedup, lease/ACK/release, and grant-revert invariants inside atomic leaseApprovedHeldMessages', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 13_000_000;
    const setupApprovedPeer = (topic: string, msgSuffix: string) => {
      store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: 'oc_cl', rootId: topic, peerKey: 'ou_b', peerAppId: 'cli_b', messageId: `om_a1_${msgSuffix}`, policy: p1, now: t0 });
      store.recordEffectiveReply({ appId: 'cli_a', triggerMessageId: `om_a1_${msgSuffix}`, replyMessageId: `om_ar1_${msgSuffix}`, now: t0 + 5 });
      store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_cl', rootId: topic, peerKey: 'ou_a', peerAppId: 'cli_a', messageId: `om_b1_${msgSuffix}`, policy: p1, now: t0 + 5 });
      store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: `om_b1_${msgSuffix}`, replyMessageId: `om_br1_${msgSuffix}`, now: t0 + 10 });

      const cA = store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: 'oc_cl', rootId: topic, peerKey: 'ou_b', peerAppId: 'cli_b', messageId: `om_a2_${msgSuffix}`, policy: p1, payload: { a: msgSuffix }, now: t0 + 20 });
      if (cA.decision !== 'confirm_new') throw new Error('expected confirm_new');
      store.attachPendingCardMessageId('cli_a', 'oc_cl', cA.topicKey, 'ou_b', cA.nonce, `om_card_${msgSuffix}`);
      const cB = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_cl', rootId: topic, peerKey: 'ou_a', peerAppId: 'cli_a', messageId: `om_b2_${msgSuffix}`, policy: p1, payload: { b: msgSuffix }, now: t0 + 25 });
      if (cB.decision !== 'confirm_new') throw new Error('expected coalesced confirm_new');
      const res = store.resolveConfirmAction({
        appId: 'cli_a', chatId: 'oc_cl', topicKey: cA.topicKey, peerKey: 'ou_b', nonce: cA.nonce,
        action: 'continue', cardMessageId: `om_card_${msgSuffix}`, operatorUnionId: 'on_admin',
        coHostedPeers: [{ appId: 'cli_b', mode: 'confirm', maxRounds: 1 }], now: t0 + 50,
      });
      if (!res.ok) throw new Error('expected ok');
      return cB.nonce;
    };

    // 1) Expired past 24h TTL -> leased returns [] and deletes row
    const nonceExp = setupApprovedPeer('om_cl_exp', 'exp');
    expect(store.leaseApprovedHeldMessages('cli_b', nonceExp, { now: t0 + 50 + BOT_ROUND_PENDING_TTL_MS + 1 })).toEqual([]);
    expect(store.countHeldMessages('cli_b', nonceExp)).toBe(0);

    // 2) drop_and_revert_grant -> deletes row AND reverts offline budget bump on bucket
    const nonceRev = setupApprovedPeer('om_cl_rev', 'rev');
    expect(store.inspectBucket('cli_b', 'oc_cl', 'om_cl_rev', 'ou_a')?.budgetRounds).toBe(2);
    expect(store.leaseApprovedHeldMessages('cli_b', nonceRev, {
      now: t0 + 100,
      evaluateRow: meta => {
        expect(meta.approvedByUnionId).toBe('on_admin');
        expect(meta.approvedAction).toBe('continue');
        return 'drop_and_revert_grant';
      },
    })).toEqual([]);
    expect(store.inspectBucket('cli_b', 'oc_cl', 'om_cl_rev', 'ou_a')?.budgetRounds).toBeNull();
    expect(store.countHeldMessages('cli_b', nonceRev)).toBe(0);

    // 3) Non-destructive 2-phase lease: defer -> lease -> active-owner fence -> release -> dead-owner reclaim -> ACK
    const nonceDef = setupApprovedPeer('om_cl_def', 'def');
    expect(store.leaseApprovedHeldMessages('cli_b', nonceDef, { now: t0 + 100, ownerId: 'owner_1', evaluateRow: () => 'defer' })).toEqual([]);
    expect(store.countHeldMessages('cli_b', nonceDef)).toBe(1);

    const leased1 = store.leaseApprovedHeldMessages('cli_b', nonceDef, { now: t0 + 120, ownerId: 'owner_1', evaluateRow: () => 'allow' });
    expect(leased1).toHaveLength(1);
    expect(leased1[0].payload).toEqual({ b: 'def' });
    // Row is STILL persisted in SQLite until ACK!
    expect(store.countHeldMessages('cli_b', nonceDef)).toBe(1);
    // Same live owner within lease window gets [] (prevents concurrent double replay)
    expect(store.leaseApprovedHeldMessages('cli_b', nonceDef, { now: t0 + 125, ownerId: 'owner_1' })).toEqual([]);
    // Release on replay error -> immediately reclaimable by same owner
    expect(store.releaseApprovedHeldMessageClaim('cli_b', leased1[0].nonce, leased1[0].messageId, leased1[0].claimToken)).toBe(true);
    const leased2 = store.leaseApprovedHeldMessages('cli_b', nonceDef, { now: t0 + 130, ownerId: 'owner_1' });
    expect(leased2).toHaveLength(1);
    // Another STILL-ALIVE owner MUST NOT preempt owner_1!
    expect(store.leaseApprovedHeldMessages('cli_b', nonceDef, { now: t0 + 135, ownerId: 'owner_live_b' })).toEqual([]);
    // Once owner_1 gracefully closes (or crashes -> provably dead), restarted owner immediately reclaims!
    store.markOwnerClosed('owner_1', t0 + 136);
    const leasedRestart = store.leaseApprovedHeldMessages('cli_b', nonceDef, { now: t0 + 137, ownerId: 'owner_restarted' });
    expect(leasedRestart).toHaveLength(1);
    // Stale token from dead owner cannot ACK or release
    expect(store.ackApprovedHeldMessage('cli_b', leased2[0].nonce, leased2[0].messageId, leased2[0].claimToken)).toBe(false);
    // Fresh token ACKs and permanently removes the row
    expect(store.ackApprovedHeldMessage('cli_b', leasedRestart[0].nonce, leasedRestart[0].messageId, leasedRestart[0].claimToken)).toBe(true);
    expect(store.countHeldMessages('cli_b', nonceDef)).toBe(0);
    // Subsequent lease is strictly empty (at-most-once)
    expect(store.leaseApprovedHeldMessages('cli_b', nonceDef, { now: t0 + 140, ownerId: 'owner_restarted' })).toEqual([]);
  });

  it('caps N=1 concurrent burst triggers without overshooting, protects active long turns past 10m, releases confirmed-terminated turns, and promotes deferred burst cleanly', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 15_000_000;
    const decisions = Array.from({ length: 5 }, (_, i) =>
      store.evaluateInboundBotTrigger({
        appId: 'cli_burst',
        chatId: 'oc_burst',
        rootId: 'om_tb',
        peerKey: 'ou_peer',
        messageId: `om_burst_${i + 1}`,
        policy: p1,
        payload: { message: { message_id: `om_burst_${i + 1}`, chat_id: 'oc_burst' } },
        now: t0 + i,
      }).decision,
    );
    expect(decisions).toEqual(['allow', 'defer_in_flight', 'defer_in_flight', 'defer_in_flight', 'defer_in_flight']);

    // Completing round 1 reports hasDeferredInFlight=true and promoteDeferredInFlight emits 1 confirm card holding all 4 deferred triggers
    const rec = store.recordEffectiveReply({
      appId: 'cli_burst',
      triggerMessageId: 'om_burst_1',
      replyMessageId: 'om_burst_r1',
      now: t0 + 50,
    });
    expect(rec).toMatchObject({ recorded: true, completedRounds: 1, hasDeferredInFlight: true });
    const promoted = store.promoteDeferredInFlight({
      appId: 'cli_burst',
      chatId: 'oc_burst',
      topicKey: 'om_tb',
      peerKey: 'ou_peer',
      policy: p1,
      ownerId: 'owner_a',
      now: t0 + 60,
    });
    expect(promoted).toMatchObject({
      kind: 'confirm_card',
      targetMessageId: 'om_burst_2',
      completedRounds: 1,
      budgetRounds: 1,
      heldCount: 4,
    });

    // Separate topic: active long turn (> 10m!) MUST NOT auto-release while live; confirmed termination (`isTurnActive: () => false` past grace) releases without permanent deadlock!
    const s1 = store.evaluateInboundBotTrigger({
      appId: 'cli_burst', chatId: 'oc_burst', rootId: 'om_ttl', peerKey: 'ou_peer',
      messageId: 'om_long_1', policy: p1, now: t0,
    });
    expect(s1.decision).toBe('allow');
    const s2DuringLong = store.evaluateInboundBotTrigger({
      appId: 'cli_burst', chatId: 'oc_burst', rootId: 'om_ttl', peerKey: 'ou_peer',
      messageId: 'om_during_long', policy: p1, payload: { id: 'om_during_long' },
      now: t0 + BOT_ROUND_IN_FLIGHT_TTL_MS + 60_000,
      isTurnActive: id => id === 'om_long_1',
    });
    expect(s2DuringLong).toMatchObject({ decision: 'defer_in_flight', completedRounds: 0, inFlightRounds: 1 });
    // Legacy `false` / `'unknown'` past dispatch grace while owner is alive MUST keep slot reserved (never prematurely preempt slow preprocessing)!
    const s2Unknown = store.evaluateInboundBotTrigger({
      appId: 'cli_burst', chatId: 'oc_burst', rootId: 'om_ttl', peerKey: 'ou_peer',
      messageId: 'om_during_preprocess', policy: p1, payload: { id: 'om_during_preprocess' },
      now: t0 + BOT_ROUND_DISPATCH_GRACE_MS + 1,
      isTurnActive: () => false,
    });
    expect(s2Unknown).toMatchObject({ decision: 'defer_in_flight', completedRounds: 0, inFlightRounds: 1 });
    // Once positive termination (`isTurnActive: () => 'terminated'`) is observed, slot frees cleanly with completedRounds=0!
    const s3AfterTerm = store.evaluateInboundBotTrigger({
      appId: 'cli_burst', chatId: 'oc_burst', rootId: 'om_ttl', peerKey: 'ou_peer',
      messageId: 'om_after_term', policy: p1,
      now: t0 + BOT_ROUND_DISPATCH_GRACE_MS + 2,
      isTurnActive: () => 'terminated',
    });
    expect(s3AfterTerm).toMatchObject({ decision: 'allow', completedRounds: 0 });
  });

  it('recovers crash-orphaned confirm cards and pause notices without deadlocking or duplicating active live sends', () => {
    const pConfirm = { mode: 'confirm' as const, maxRounds: 1 };
    const pPause = { mode: 'pause' as const, maxRounds: 1 };
    const t0 = 16_000_000;
    const deadOwner = 'proc:999998:dead_owner';
    const deadPeerOwner = 'proc:999997:dead_peer';

    // 1) Confirm card crash before Feishu send (`pending_card_state = 'sending'` from deadOwner)
    store.evaluateInboundBotTrigger({ appId: 'cli_c', chatId: 'oc_c', rootId: 'om_tc', peerKey: 'ou_p', peerAppId: 'cli_p', messageId: 'om_c1', policy: pConfirm, now: t0, ownerId: deadOwner });
    store.recordEffectiveReply({ appId: 'cli_c', triggerMessageId: 'om_c1', replyMessageId: 'om_cr1', now: t0 + 5 });
    const c2 = store.evaluateInboundBotTrigger({ appId: 'cli_c', chatId: 'oc_c', rootId: 'om_tc', peerKey: 'ou_p', peerAppId: 'cli_p', messageId: 'om_c2', policy: pConfirm, payload: { id: 2 }, now: t0 + 10, ownerId: deadOwner });
    expect(c2.decision).toBe('confirm_new');

    // Sibling MUST NOT coalesce against an unconfirmed `'sending'` card!
    store.evaluateInboundBotTrigger({ appId: 'cli_p', chatId: 'oc_c', rootId: 'om_tc', peerKey: 'ou_c', peerAppId: 'cli_c', messageId: 'om_p1', policy: pConfirm, now: t0, ownerId: deadPeerOwner });
    store.recordEffectiveReply({ appId: 'cli_p', triggerMessageId: 'om_p1', replyMessageId: 'om_pr1', now: t0 + 5 });
    const p2 = store.evaluateInboundBotTrigger({ appId: 'cli_p', chatId: 'oc_c', rootId: 'om_tc', peerKey: 'ou_c', peerAppId: 'cli_c', messageId: 'om_p2', policy: pConfirm, payload: { id: 'p2' }, now: t0 + 12, ownerId: deadPeerOwner });
    expect(p2).toMatchObject({ decision: 'confirm_new', coalescedWithLocalPeerCard: false });

    // Same live owner within lease window does NOT re-claim duplicate send; another live owner does NOT preempt while deadOwner is alive
    expect(store.claimPendingOutboundNotifications({ appId: 'cli_c', ownerId: deadOwner, now: t0 + 15, isOwnerAlive: () => true })).toEqual([]);
    expect(store.claimPendingOutboundNotifications({ appId: 'cli_c', ownerId: 'owner_live_other', now: t0 + 16, isOwnerAlive: () => true })).toEqual([]);
    // Once deadOwner crashes/dies -> restarted process (`owner_reborn`) reclaims crashed confirm card!
    const reclaimedConfirm = store.claimPendingOutboundNotifications({ appId: 'cli_c', ownerId: 'owner_reborn', now: t0 + 20, isOwnerAlive: id => id !== deadOwner });
    expect(reclaimedConfirm).toHaveLength(1);
    expect(reclaimedConfirm[0]).toMatchObject({ kind: 'confirm_card', targetMessageId: 'om_c2', heldCount: 1 });
    // After attachPendingCardMessageId marks 'sent', further claims return [] and sibling DOES coalesce
    if (reclaimedConfirm[0].kind === 'confirm_card') {
      store.attachPendingCardMessageId('cli_c', 'oc_c', 'om_tc', 'ou_p', reclaimedConfirm[0].nonce, 'om_card_sent_1');
    }
    expect(store.claimPendingOutboundNotifications({ appId: 'cli_c', ownerId: 'owner_reborn_2', now: t0 + 30 })).toEqual([]);
    // If peer's own send crashed while cli_c is now 'sent', peer coalesces instead of emitting a duplicate card
    const peerClaimAfterSent = store.claimPendingOutboundNotifications({ appId: 'cli_p', ownerId: 'owner_peer_reborn', now: t0 + 35, isOwnerAlive: id => id !== deadPeerOwner });
    expect(peerClaimAfterSent).toEqual([]);
    expect(store.inspectBucket('cli_p', 'oc_c', 'om_tc', 'ou_c')?.pendingCardState).toBe('coalesced');

    // 2) Pause notice crash before Feishu send -> next trigger AND startup recovery can deliver once, then drop_stopped
    store.evaluateInboundBotTrigger({ appId: 'cli_ps', chatId: 'oc_ps', rootId: 'om_tps', peerKey: 'ou_p', messageId: 'om_ps1', policy: pPause, now: t0, ownerId: deadOwner });
    store.recordEffectiveReply({ appId: 'cli_ps', triggerMessageId: 'om_ps1', replyMessageId: 'om_psr1', now: t0 + 5 });
    const ps2 = store.evaluateInboundBotTrigger({ appId: 'cli_ps', chatId: 'oc_ps', rootId: 'om_tps', peerKey: 'ou_p', messageId: 'om_ps2', policy: pPause, now: t0 + 10, ownerId: deadOwner });
    expect(ps2).toMatchObject({ decision: 'pause', sendPauseNotice: true });

    // Crashed before markPauseNoticeSent -> restarted boot reclaims notice
    const reclaimedPause = store.claimPendingOutboundNotifications({ appId: 'cli_ps', ownerId: 'owner_reborn', now: t0 + 20, isOwnerAlive: id => id !== deadOwner });
    expect(reclaimedPause).toHaveLength(1);
    expect(reclaimedPause[0]).toMatchObject({ kind: 'pause_notice', targetMessageId: 'om_ps2', limit: 1 });
    // Even after lease expiry on same owner without restart, next trigger also recovers sendPauseNotice=true
    const ps3 = store.evaluateInboundBotTrigger({ appId: 'cli_ps', chatId: 'oc_ps', rootId: 'om_tps', peerKey: 'ou_p', messageId: 'om_ps3', policy: pPause, now: t0 + 20 + BOT_ROUND_NOTIFY_LEASE_MS + 1, ownerId: 'owner_reborn' });
    expect(ps3).toMatchObject({ decision: 'pause', sendPauseNotice: true });
    store.markPauseNoticeSent('cli_ps', 'oc_ps', 'om_tps', 'ou_p');
    const ps4 = store.evaluateInboundBotTrigger({ appId: 'cli_ps', chatId: 'oc_ps', rootId: 'om_tps', peerKey: 'ou_p', messageId: 'om_ps4', policy: pPause, now: t0 + 50_000, ownerId: 'owner_reborn_2' });
    expect(ps4).toMatchObject({ decision: 'drop_stopped' });
  });

  it('orders admit -> human reset -> late reply vs new post-reset turn strictly by transaction sequence within the exact same millisecond', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const sameMs = 17_000_000;
    // 1) Admit om_pre at sameMs
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_ms', chatId: 'oc_ms', rootId: 'om_tms', peerKey: 'ou_p', messageId: 'om_pre', policy: p1, now: sameMs,
    }).decision).toBe('allow');
    // 2) Human speaks and resets at the EXACT SAME millisecond
    store.resetTopicOnHumanMessage({ appId: 'cli_ms', chatId: 'oc_ms', rootId: 'om_tms', now: sameMs });
    // 3) Late reply for om_pre arrives at the EXACT SAME millisecond -> MUST be rejected as stale!
    const late = store.recordEffectiveReply({
      appId: 'cli_ms', triggerMessageId: 'om_pre', replyMessageId: 'om_pre_reply', now: sameMs,
    });
    expect(late).toMatchObject({ recorded: false, reason: 'stale_before_human_reset', completedRounds: 0 });
    // 4) New turn admitted after human reset at the EXACT SAME millisecond -> allowed AND counted!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_ms', chatId: 'oc_ms', rootId: 'om_tms', peerKey: 'ou_p', messageId: 'om_post', policy: p1, now: sameMs,
    }).decision).toBe('allow');
    const fresh = store.recordEffectiveReply({
      appId: 'cli_ms', triggerMessageId: 'om_post', replyMessageId: 'om_post_reply', now: sameMs,
    });
    expect(fresh).toMatchObject({ recorded: true, reason: 'recorded', completedRounds: 1 });
    expect(store.inspectBucket('cli_ms', 'oc_ms', 'om_tms', 'ou_p')?.completedRounds).toBe(1);
  });

  it('retains local held rows and reports deferred feedback when local replay throws on Continue', async () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 18_000_000;
    store.evaluateInboundBotTrigger({ appId: 'cli_loc', chatId: 'oc_loc', rootId: 'om_tl', peerKey: 'ou_p', messageId: 'om_l1', policy: p1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_loc', triggerMessageId: 'om_l1', replyMessageId: 'om_lr1', now: t0 + 10 });
    const c = store.evaluateInboundBotTrigger({ appId: 'cli_loc', chatId: 'oc_loc', rootId: 'om_tl', peerKey: 'ou_p', messageId: 'om_l2', policy: p1, payload: { id: 'om_l2' }, now: t0 + 20 });
    if (c.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId('cli_loc', 'oc_loc', c.topicKey, 'ou_p', c.nonce, 'om_card_loc');

    const cardRes = await handleBotRoundConfirmCardActionAsync({
      operator: { open_id: 'ou_admin', union_id: 'on_admin' },
      context: { open_chat_id: 'oc_loc', open_message_id: 'om_card_loc' },
      open_message_id: 'om_card_loc',
      action: { value: { action: BOT_ROUND_CONTINUE_ACTION, app_id: 'cli_loc', chat_id: 'oc_loc', topic_key: c.topicKey, peer_key: 'ou_p', nonce: c.nonce } },
    }, 'cli_loc', {
      dataDir: tmpDir,
      store,
      isAuthorizedHuman: () => true,
      replayHeldMessage: async () => { throw new Error('simulated_local_replay_failure'); },
      localeForBot: () => 'en',
      now: () => t0 + 30,
    });

    // Result card honestly reports deferred local recovery (`orange`) instead of green success!
    expect(cardRes.header.template).toBe('orange');
    // Row is STILL persisted in SQLite (`approved = 1`) and reclaimable on recovery!
    expect(store.countHeldMessages('cli_loc', c.nonce)).toBe(1);
    const recovered = store.leaseApprovedHeldMessages('cli_loc', undefined, { now: t0 + 40, ownerId: 'owner_restarted' });
    expect(recovered).toHaveLength(1);
    expect(recovered[0].messageId).toBe('om_l2');
    store.ackApprovedHeldMessage('cli_loc', recovered[0].nonce, recovered[0].messageId, recovered[0].claimToken);
    expect(store.countHeldMessages('cli_loc', c.nonce)).toBe(0);
  });

  it('executes real production recordBotRoundEffectiveReply via worker-pool-function-harness without creating orphan DBs', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'botmux-round-harness-empty-'));
    try {
      const warn = vi.fn();
      const recordEmpty = loadWorkerPoolFunction<
        (ds: any, turnId: string | undefined, replyMessageId: string | undefined) => void
      >('recordBotRoundEffectiveReply', {
        config: { session: { dataDir: emptyDir } },
        logger: { warn },
      });
      recordEmpty(
        { larkAppId: 'cli_a', session: { sessionId: 'sess_1' } },
        'om_untracked',
        'om_reply_untracked',
      );
      expect(warn).not.toHaveBeenCalled();
      expect(existsSync(join(emptyDir, BOT_ROUND_GUARD_DB_FILENAME))).toBe(false);

      // Against tmpDir where a real bot trigger was admitted, harness records the round in SQLite.
      const p10 = { mode: 'confirm' as const, maxRounds: 10 };
      store.evaluateInboundBotTrigger({
        appId: 'cli_a',
        chatId: 'oc_h1',
        rootId: 'om_root_h1',
        peerKey: 'ou_peer_b',
        messageId: 'om_trigger_h1',
        policy: p10,
        now: 14_000_000,
      });
      const recordTracked = loadWorkerPoolFunction<
        (ds: any, turnId: string | undefined, replyMessageId: string | undefined) => void
      >('recordBotRoundEffectiveReply', {
        config: { session: { dataDir: tmpDir } },
        logger: { warn },
      });
      recordTracked(
        {
          larkAppId: 'cli_a',
          session: {
            sessionId: 'sess_2',
            turnReplyContexts: { om_turn_alias: { sourceMessageId: 'om_trigger_h1' } },
          },
        },
        'om_turn_alias',
        'om_reply_h1',
      );
      expect(warn).not.toHaveBeenCalled();
      expect(store.inspectBucket('cli_a', 'oc_h1', 'om_root_h1', 'ou_peer_b')?.completedRounds).toBe(1);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('Item 1: fences concurrent live SQLite connections and slow batch delivery crossing 30s lease without double-dispatch, while reclaiming on graceful close or dead owner', async () => {
    const p2 = { mode: 'confirm' as const, maxRounds: 2 };
    let now = 20_000_000;

    // 1A) Two live SQLite connections concurrently recovering the SAME approved row -> strictly 1 actual dispatch!
    const storeA = BotRoundGuardStore.open(tmpDir);
    const storeB = BotRoundGuardStore.open(tmpDir);
    try {
      storeA.evaluateInboundBotTrigger({ appId: 'cli_i1', chatId: 'oc_i1', rootId: 'om_t1', peerKey: 'ou_p', messageId: 'om_r1', policy: p2, now });
      storeA.recordEffectiveReply({ appId: 'cli_i1', triggerMessageId: 'om_r1', replyMessageId: 'om_e1', now: now + 5 });
      storeA.evaluateInboundBotTrigger({ appId: 'cli_i1', chatId: 'oc_i1', rootId: 'om_t1', peerKey: 'ou_p', messageId: 'om_r2', policy: p2, now: now + 10 });
      storeA.recordEffectiveReply({ appId: 'cli_i1', triggerMessageId: 'om_r2', replyMessageId: 'om_e2', now: now + 15 });
      const c = storeA.evaluateInboundBotTrigger({
        appId: 'cli_i1', chatId: 'oc_i1', rootId: 'om_t1', peerKey: 'ou_p', messageId: 'om_r3', policy: p2,
        payload: { sender: { sender_id: { open_id: 'ou_p' } }, message: { chat_id: 'oc_i1', message_id: 'om_r3' } },
        now: now + 20,
      });
      if (c.decision !== 'confirm_new') throw new Error('expected confirm_new');
      storeA.attachPendingCardMessageId('cli_i1', 'oc_i1', c.topicKey, 'ou_p', c.nonce, 'om_card_i1');
      const res = storeA.resolveConfirmAction({
        appId: 'cli_i1', chatId: 'oc_i1', topicKey: c.topicKey, peerKey: 'ou_p', nonce: c.nonce,
        action: 'continue', cardMessageId: 'om_card_i1', now: now + 30,
      });
      expect(res.ok).toBe(true);

      const dispatches1A: Array<{ owner: string; msgId: string }> = [];
      let releaseFirst!: () => void;
      const firstBlocked = new Promise<void>(r => { releaseFirst = r; });

      // Owner A leases on connection A and blocks during delivery; Owner B runs concurrently on connection B!
      const ownerALive = `proc:${process.pid}:conn_a`;
      const ownerBLive = `proc:${process.pid}:conn_b`;
      const leaseA = storeA.leaseApprovedHeldMessages('cli_i1', undefined, { now: now + 40, ownerId: ownerALive, limit: 1 });
      expect(leaseA).toHaveLength(1);
      storeA.beginApprovedDelivery('cli_i1', leaseA[0].nonce, leaseA[0].messageId, leaseA[0].claimToken);
      dispatches1A.push({ owner: 'A', msgId: leaseA[0].messageId });

      // Even after 35s (> BOT_ROUND_CLAIM_LEASE_MS), live Owner B on a separate SQLite connection MUST NOT steal!
      const leaseBImmediate = storeB.leaseApprovedHeldMessages('cli_i1', undefined, { now: now + 45, ownerId: ownerBLive, limit: 1 });
      const leaseBAfter35s = storeB.leaseApprovedHeldMessages('cli_i1', undefined, { now: now + 40 + BOT_ROUND_CLAIM_LEASE_MS + 5_000, ownerId: ownerBLive, limit: 1 });
      expect(leaseBImmediate).toEqual([]);
      expect(leaseBAfter35s).toEqual([]);
      expect(dispatches1A).toHaveLength(1);

      storeA.ackApprovedHeldMessage('cli_i1', leaseA[0].nonce, leaseA[0].messageId, leaseA[0].claimToken);
      storeA.endApprovedDelivery('cli_i1', leaseA[0].nonce, leaseA[0].messageId, leaseA[0].claimToken);
      releaseFirst();
      await firstBlocked;

      // 1B) Same-process slow batch of 2 approved rows crossing 30s lease while second recovery starts -> strictly 2 dispatches (1 per row)!
      storeA.evaluateInboundBotTrigger({ appId: 'cli_i1b', chatId: 'oc_i1b', rootId: 'om_t1b', peerKey: 'ou_p', messageId: 'om_b1', policy: p2, now });
      storeA.recordEffectiveReply({ appId: 'cli_i1b', triggerMessageId: 'om_b1', replyMessageId: 'om_be1', now: now + 5 });
      storeA.evaluateInboundBotTrigger({ appId: 'cli_i1b', chatId: 'oc_i1b', rootId: 'om_t1b', peerKey: 'ou_p', messageId: 'om_b2', policy: p2, now: now + 10 });
      storeA.recordEffectiveReply({ appId: 'cli_i1b', triggerMessageId: 'om_b2', replyMessageId: 'om_be2', now: now + 15 });
      const cb1 = storeA.evaluateInboundBotTrigger({
        appId: 'cli_i1b', chatId: 'oc_i1b', rootId: 'om_t1b', peerKey: 'ou_p', messageId: 'om_b3', policy: p2,
        payload: { sender: { sender_id: { open_id: 'ou_p' } }, message: { chat_id: 'oc_i1b', message_id: 'om_b3' } }, now: now + 20,
      });
      if (cb1.decision !== 'confirm_new') throw new Error('expected confirm_new');
      storeA.evaluateInboundBotTrigger({
        appId: 'cli_i1b', chatId: 'oc_i1b', rootId: 'om_t1b', peerKey: 'ou_p', messageId: 'om_b4', policy: p2,
        payload: { sender: { sender_id: { open_id: 'ou_p' } }, message: { chat_id: 'oc_i1b', message_id: 'om_b4' } }, now: now + 25,
      });
      storeA.attachPendingCardMessageId('cli_i1b', 'oc_i1b', cb1.topicKey, 'ou_p', cb1.nonce, 'om_card_i1b');
      storeA.resolveConfirmAction({
        appId: 'cli_i1b', chatId: 'oc_i1b', topicKey: cb1.topicKey, peerKey: 'ou_p', nonce: cb1.nonce,
        action: 'continue', cardMessageId: 'om_card_i1b', now: now + 30,
      });

      const batchDispatches: string[] = [];
      let unblockRow1!: () => void;
      const row1Gate = new Promise<void>(r => { unblockRow1 = r; });
      let row1Entered!: () => void;
      const row1Started = new Promise<void>(r => { row1Entered = r; });

      // Directly drive the single-row leasing loop with activeDelivery fencing across a 35s clock jump
      const runBatchLoop = async (loopOwner: string) => {
        for (;;) {
          const leased = storeA.leaseApprovedHeldMessages('cli_i1b', undefined, {
            now,
            ownerId: loopOwner,
            limit: 1,
          });
          if (leased.length === 0) break;
          const item = leased[0]!;
          storeA.beginApprovedDelivery('cli_i1b', item.nonce, item.messageId, item.claimToken);
          batchDispatches.push(item.messageId);
          if (item.messageId === 'om_b3') {
            row1Entered();
            await row1Gate;
          }
          storeA.ackApprovedHeldMessage('cli_i1b', item.nonce, item.messageId, item.claimToken);
          storeA.endApprovedDelivery('cli_i1b', item.nonce, item.messageId, item.claimToken);
        }
      };

      const pLoop1 = runBatchLoop(ownerALive);
      await row1Started;
      // Advance fake clock past 30s lease TTL while row 1 is STILL blocked, and start a second recovery!
      now += BOT_ROUND_CLAIM_LEASE_MS + 10_000;
      const pLoop2 = runBatchLoop(ownerALive);
      // Loop 2 immediately picks up unleased row 2 (`om_b4`), NEVER double-dispatches blocked `om_b3`!
      await pLoop2;
      expect(batchDispatches).toEqual(['om_b3', 'om_b4']);
      unblockRow1();
      await pLoop1;
      expect(batchDispatches).toEqual(['om_b3', 'om_b4']);
      expect(storeA.countHeldMessages('cli_i1b', cb1.nonce)).toBe(0);

      // 1C) Dead owner crash takeover (provably dead PID) + stale token rejection
      const deadOwner = 'proc:999999:crashed_owner';
      storeA.evaluateInboundBotTrigger({ appId: 'cli_i1c', chatId: 'oc_i1c', rootId: 'om_t1c', peerKey: 'ou_p', messageId: 'om_c1', policy: p2, now });
      storeA.recordEffectiveReply({ appId: 'cli_i1c', triggerMessageId: 'om_c1', replyMessageId: 'om_ce1', now: now + 5 });
      storeA.evaluateInboundBotTrigger({ appId: 'cli_i1c', chatId: 'oc_i1c', rootId: 'om_t1c', peerKey: 'ou_p', messageId: 'om_c2', policy: p2, now: now + 10 });
      storeA.recordEffectiveReply({ appId: 'cli_i1c', triggerMessageId: 'om_c2', replyMessageId: 'om_ce2', now: now + 15 });
      const cc = storeA.evaluateInboundBotTrigger({
        appId: 'cli_i1c', chatId: 'oc_i1c', rootId: 'om_t1c', peerKey: 'ou_p', messageId: 'om_c3', policy: p2,
        payload: { id: 'om_c3' }, now: now + 20,
      });
      if (cc.decision !== 'confirm_new') throw new Error('expected confirm_new');
      storeA.attachPendingCardMessageId('cli_i1c', 'oc_i1c', cc.topicKey, 'ou_p', cc.nonce, 'om_card_i1c');
      storeA.resolveConfirmAction({
        appId: 'cli_i1c', chatId: 'oc_i1c', topicKey: cc.topicKey, peerKey: 'ou_p', nonce: cc.nonce,
        action: 'continue', cardMessageId: 'om_card_i1c', now: now + 30,
      });
      const deadLease = storeA.leaseApprovedHeldMessages('cli_i1c', undefined, { now: now + 40, ownerId: deadOwner, limit: 1 });
      expect(deadLease).toHaveLength(1);
      // Provably dead owner -> restarted live owner immediately reclaims!
      const rebornLease = storeB.leaseApprovedHeldMessages('cli_i1c', undefined, {
        now: now + 45,
        ownerId: ownerBLive,
        limit: 1,
        isOwnerAlive: id => id !== deadOwner,
      });
      expect(rebornLease).toHaveLength(1);
      // Stale token from dead owner cannot ACK or release
      expect(storeA.ackApprovedHeldMessage('cli_i1c', deadLease[0].nonce, deadLease[0].messageId, deadLease[0].claimToken)).toBe(false);
      expect(storeA.releaseApprovedHeldMessageClaim('cli_i1c', deadLease[0].nonce, deadLease[0].messageId, deadLease[0].claimToken)).toBe(false);
      expect(storeB.ackApprovedHeldMessage('cli_i1c', rebornLease[0].nonce, rebornLease[0].messageId, rebornLease[0].claimToken)).toBe(true);
    } finally {
      storeB.close();
      storeA.close();
    }
  });

  it('Item 2: protects live & >10m in-flight turns across live connections without overshooting budget, preserves late replies, adopts surviving restored turns, and releases dead/unanswered turns', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 21_000_000;
    const ownerLiveA = `proc:${process.pid}:turn_a`;
    const ownerLiveB = `proc:${process.pid}:turn_b`;
    const storeA = BotRoundGuardStore.open(tmpDir);
    const storeB = BotRoundGuardStore.open(tmpDir);
    try {
      // 2A) Live Process B booting while Process A holds M1 in-flight MUST NOT release M1 or allow M2 past N=1!
      expect(storeA.evaluateInboundBotTrigger({
        appId: 'cli_i2', chatId: 'oc_i2', rootId: 'om_t2a', peerKey: 'ou_p', messageId: 'om_m1',
        policy: p1, now: t0, ownerId: ownerLiveA,
      }).decision).toBe('allow');
      expect(storeA.evaluateInboundBotTrigger({
        appId: 'cli_i2', chatId: 'oc_i2', rootId: 'om_t2a', peerKey: 'ou_p', messageId: 'om_m2',
        policy: p1, payload: { id: 'om_m2' }, now: t0 + 10, ownerId: ownerLiveA,
      }).decision).toBe('defer_in_flight');

      // Live Process B runs startup orphan release -> M1 MUST stay in_flight, M2 MUST stay still_waiting!
      storeB.releaseOrphanedInFlightTurns({ appId: 'cli_i2', ownerId: ownerLiveB, now: t0 + 20 });
      expect(storeB.promoteDeferredInFlight({
        appId: 'cli_i2', chatId: 'oc_i2', topicKey: 'om_t2a', peerKey: 'ou_p',
        policy: p1, ownerId: ownerLiveB, now: t0 + 25,
      })).toEqual({ kind: 'still_waiting' });

      // 2B) Long turn crossing >10m (15 minutes!) -> M2 still deferred; late reply for M1 IS recorded (NOT swallowed!) and surfaces 1/1 confirm card!
      const t15m = t0 + BOT_ROUND_IN_FLIGHT_TTL_MS + 5 * 60_000;
      expect(storeA.evaluateInboundBotTrigger({
        appId: 'cli_i2', chatId: 'oc_i2', rootId: 'om_t2a', peerKey: 'ou_p', messageId: 'om_m3_late',
        policy: p1, payload: { id: 'om_m3_late' }, now: t15m, ownerId: ownerLiveA,
        isTurnActive: id => id === 'om_m1',
      })).toMatchObject({ decision: 'defer_in_flight', completedRounds: 0, inFlightRounds: 1 });
      const lateReply = storeA.recordEffectiveReply({
        appId: 'cli_i2', triggerMessageId: 'om_m1', replyMessageId: 'om_r1_late', now: t15m + 50,
      });
      expect(lateReply).toMatchObject({ recorded: true, completedRounds: 1, hasDeferredInFlight: true });
      const cardAfterLate = storeA.promoteDeferredInFlight({
        appId: 'cli_i2', chatId: 'oc_i2', topicKey: 'om_t2a', peerKey: 'ou_p',
        policy: p1, ownerId: ownerLiveA, now: t15m + 60,
      });
      expect(cardAfterLate).toMatchObject({ kind: 'confirm_card', targetMessageId: 'om_m2', completedRounds: 1, budgetRounds: 1, heldCount: 2 });

      // 2C) Unanswered turn release -> frees slot without counting, allows next trigger cleanly
      storeA.evaluateInboundBotTrigger({
        appId: 'cli_i2', chatId: 'oc_i2', rootId: 'om_t2c', peerKey: 'ou_p', messageId: 'om_unans_1',
        policy: p1, now: t0, ownerId: ownerLiveA,
      });
      storeA.evaluateInboundBotTrigger({
        appId: 'cli_i2', chatId: 'oc_i2', rootId: 'om_t2c', peerKey: 'ou_p', messageId: 'om_unans_2',
        policy: p1, payload: { id: 'om_unans_2' }, now: t0 + 5, ownerId: ownerLiveA,
      });
      const rel = storeA.releaseAdmittedTurn({ appId: 'cli_i2', triggerMessageId: 'om_unans_1', now: t0 + 10 });
      expect(rel).toMatchObject({ released: true, hasDeferredInFlight: true });
      expect(storeA.inspectBucket('cli_i2', 'oc_i2', 'om_t2c', 'ou_p')?.completedRounds).toBe(0);
      expect(storeA.promoteDeferredInFlight({
        appId: 'cli_i2', chatId: 'oc_i2', topicKey: 'om_t2c', peerKey: 'ou_p', policy: p1, ownerId: ownerLiveA, now: t0 + 15,
      })).toMatchObject({ kind: 'replay', count: 1 });

      // 2D) Dead owner crash takeover (turn NOT active) -> releases dead turn & promotes waiting trigger!
      const deadOwner = 'proc:999991:dead_if';
      storeA.evaluateInboundBotTrigger({
        appId: 'cli_i2', chatId: 'oc_i2', rootId: 'om_t2d', peerKey: 'ou_p', messageId: 'om_dead_1',
        policy: p1, now: t0, ownerId: deadOwner, isOwnerAlive: () => true,
      });
      expect(storeA.evaluateInboundBotTrigger({
        appId: 'cli_i2', chatId: 'oc_i2', rootId: 'om_t2d', peerKey: 'ou_p', messageId: 'om_dead_2',
        policy: p1, payload: { id: 'om_dead_2' }, now: t0 + 5, ownerId: deadOwner, isOwnerAlive: () => true,
      }).decision).toBe('defer_in_flight');
      storeB.releaseOrphanedInFlightTurns({
        appId: 'cli_i2', ownerId: ownerLiveB, now: t0 + 20,
        isOwnerAlive: id => id !== deadOwner,
        isTurnActive: () => false,
      });
      expect(storeB.promoteDeferredInFlight({
        appId: 'cli_i2', chatId: 'oc_i2', topicKey: 'om_t2d', peerKey: 'ou_p',
        policy: p1, ownerId: ownerLiveB, now: t0 + 25,
      })).toMatchObject({ kind: 'replay', count: 1 });

      // 2E) Dead prior daemon + surviving reattached worker turn (`isTurnActive === true`) -> ADOPTS turn instead of releasing!
      storeA.evaluateInboundBotTrigger({
        appId: 'cli_i2', chatId: 'oc_i2', rootId: 'om_t2e', peerKey: 'ou_p', messageId: 'om_surv_1',
        policy: p1, now: t0, ownerId: deadOwner, isOwnerAlive: () => true,
      });
      expect(storeA.evaluateInboundBotTrigger({
        appId: 'cli_i2', chatId: 'oc_i2', rootId: 'om_t2e', peerKey: 'ou_p', messageId: 'om_surv_2',
        policy: p1, payload: { id: 'om_surv_2' }, now: t0 + 5, ownerId: deadOwner, isOwnerAlive: () => true,
      }).decision).toBe('defer_in_flight');
      storeB.releaseOrphanedInFlightTurns({
        appId: 'cli_i2', ownerId: ownerLiveB, now: t0 + 20,
        isOwnerAlive: id => id !== deadOwner,
        isTurnActive: id => id === 'om_surv_1',
      });
      expect(storeB.promoteDeferredInFlight({
        appId: 'cli_i2', chatId: 'oc_i2', topicKey: 'om_t2e', peerKey: 'ou_p',
        policy: p1, ownerId: ownerLiveB, now: t0 + 25,
        isTurnActive: id => id === 'om_surv_1',
      })).toEqual({ kind: 'still_waiting' });
      expect(storeB.recordEffectiveReply({
        appId: 'cli_i2', triggerMessageId: 'om_surv_1', replyMessageId: 'om_surv_r1', now: t0 + 30,
      })).toMatchObject({ recorded: true, completedRounds: 1, hasDeferredInFlight: true });
    } finally {
      storeB.close();
      storeA.close();
    }
  });

  it('Item 3: Continue +N approves strictly N messages on both local and paired co-hosted peer, preserving excess unapproved rows in FIFO order across stale clicks and restarts', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 22_000_000;
    const chat = 'oc_i3';
    const topic = 'om_t3';

    // Complete Round 1 on both A and B
    store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: chat, rootId: topic, peerKey: 'ou_b', peerAppId: 'cli_b', messageId: 'om_a1', policy: p1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_a', triggerMessageId: 'om_a1', replyMessageId: 'om_ar1', now: t0 + 5 });
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: chat, rootId: topic, peerKey: 'ou_a', peerAppId: 'cli_a', messageId: 'om_b1', policy: p1, now: t0 + 5 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_b1', replyMessageId: 'om_br1', now: t0 + 10 });

    // Hold 3 messages on A (om_a2, om_a3, om_a4) and 2 on coalesced peer B (om_b2, om_b3)
    const cA = store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: chat, rootId: topic, peerKey: 'ou_b', peerAppId: 'cli_b', messageId: 'om_a2', policy: p1, payload: { id: 'om_a2' }, now: t0 + 20 });
    if (cA.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId('cli_a', chat, cA.topicKey, 'ou_b', cA.nonce, 'om_card_i3_1');
    store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: chat, rootId: topic, peerKey: 'ou_b', peerAppId: 'cli_b', messageId: 'om_a3', policy: p1, payload: { id: 'om_a3' }, now: t0 + 21 });
    store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: chat, rootId: topic, peerKey: 'ou_b', peerAppId: 'cli_b', messageId: 'om_a4', policy: p1, payload: { id: 'om_a4' }, now: t0 + 22 });

    const cB = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: chat, rootId: topic, peerKey: 'ou_a', peerAppId: 'cli_a', messageId: 'om_b2', policy: p1, payload: { id: 'om_b2' }, now: t0 + 25 });
    expect(cB).toMatchObject({ decision: 'confirm_new', coalescedWithLocalPeerCard: true });
    if (cB.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: chat, rootId: topic, peerKey: 'ou_a', peerAppId: 'cli_a', messageId: 'om_b3', policy: p1, payload: { id: 'om_b3' }, now: t0 + 26 });

    // Continue (+1) on Card #1 -> approves ONLY om_a2 on A and ONLY om_b2 on B!
    const res1 = store.resolveConfirmAction({
      appId: 'cli_a', chatId: chat, topicKey: cA.topicKey, peerKey: 'ou_b', nonce: cA.nonce,
      action: 'continue', cardMessageId: 'om_card_i3_1', operatorUnionId: 'on_admin',
      coHostedPeers: [{ appId: 'cli_b', mode: 'confirm', maxRounds: 1 }],
      now: t0 + 40,
    });
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;
    expect(res1.newBudget).toBe(2);
    expect(res1.localOverflowCount).toBe(2);
    expect(store.countConfirmOverflowMessages('cli_a', chat, topic, 'ou_b')).toBe(2);
    expect(store.countConfirmOverflowMessages('cli_b', chat, topic, 'ou_a')).toBe(1);

    // Duplicate/stale click on Card #1 MUST fail WITHOUT deleting preserved overflow rows!
    expect(store.resolveConfirmAction({
      appId: 'cli_a', chatId: chat, topicKey: cA.topicKey, peerKey: 'ou_b', nonce: cA.nonce,
      action: 'continue', cardMessageId: 'om_card_i3_1', now: t0 + 45,
    })).toEqual({ ok: false, reason: 'not_found' });
    expect(store.countConfirmOverflowMessages('cli_a', chat, topic, 'ou_b')).toBe(2);
    expect(store.countConfirmOverflowMessages('cli_b', chat, topic, 'ou_a')).toBe(1);

    // Lease approved rows: ONLY om_a2 and om_b2!
    const leasedA1 = store.leaseApprovedHeldMessages('cli_a', cA.nonce, { now: t0 + 50 });
    const leasedB1 = store.leaseApprovedHeldMessages('cli_b', cB.nonce, { now: t0 + 50 });
    expect(leasedA1.map(r => r.messageId)).toEqual(['om_a2']);
    expect(leasedB1.map(r => r.messageId)).toEqual(['om_b2']);
    // Admit Round 2 (om_a2 and om_b2) before ACK, then simulate restart BEFORE om_a2 finishes
    // (`completedRounds = 1 < budgetRounds = 2`, om_a2 still active in-flight):
    // overflow rows MUST remain preserved and MUST NOT auto-dispatch or spam a premature card!
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: chat, rootId: topic, peerKey: 'ou_b', peerAppId: 'cli_b', messageId: 'om_a2', policy: p1, now: t0 + 52 }).decision).toBe('allow');
    store.ackApprovedHeldMessage('cli_a', leasedA1[0].nonce, leasedA1[0].messageId, leasedA1[0].claimToken);
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: chat, rootId: topic, peerKey: 'ou_a', peerAppId: 'cli_a', messageId: 'om_b2', policy: p1, now: t0 + 52 }).decision).toBe('allow');
    store.ackApprovedHeldMessage('cli_b', leasedB1[0].nonce, leasedB1[0].messageId, leasedB1[0].claimToken);
    store.releaseOrphanedInFlightTurns({
      appId: 'cli_a', ownerId: 'owner_restart_1', now: t0 + 55,
      isTurnActive: id => (id === 'om_a2' ? 'active' : 'unknown'),
    });
    expect(store.promoteDeferredInFlight({
      appId: 'cli_a', chatId: chat, topicKey: topic, peerKey: 'ou_b', policy: p1, ownerId: 'owner_restart_1', now: t0 + 56,
      isTurnActive: id => (id === 'om_a2' ? 'active' : 'unknown'),
    })).toEqual({ kind: 'still_waiting' });
    expect(store.countConfirmOverflowMessages('cli_a', chat, topic, 'ou_b')).toBe(2);

    // Complete Round 2 (om_a2 and om_b2) -> completedRounds = 2 == budgetRounds = 2!
    expect(store.recordEffectiveReply({ appId: 'cli_a', triggerMessageId: 'om_a2', replyMessageId: 'om_ar2', now: t0 + 70 })).toMatchObject({ recorded: true, completedRounds: 2, hasDeferredInFlight: true });
    expect(store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_b2', replyMessageId: 'om_br2', now: t0 + 75 })).toMatchObject({ recorded: true, completedRounds: 2, hasDeferredInFlight: true });

    // Promote on A emits Confirm Card #2 (`2/2`, holding om_a3 & om_a4 in strict FIFO order); B coalesces under Card #2!
    const card2A = store.promoteDeferredInFlight({
      appId: 'cli_a', chatId: chat, topicKey: topic, peerKey: 'ou_b', policy: p1, now: t0 + 80,
    });
    expect(card2A).toMatchObject({ kind: 'confirm_card', targetMessageId: 'om_a3', completedRounds: 2, budgetRounds: 2, heldCount: 2 });
    if (card2A.kind !== 'confirm_card') return;
    store.attachPendingCardMessageId('cli_a', chat, topic, 'ou_b', card2A.nonce, 'om_card_i3_2');
    const card2B = store.promoteDeferredInFlight({
      appId: 'cli_b', chatId: chat, topicKey: topic, peerKey: 'ou_a', policy: p1, now: t0 + 85,
    });
    expect(card2B).toEqual({ kind: 'coalesced' });

    // Continue (+1) on Card #2 -> approves ONLY om_a3 (preserving om_a4!) and ONLY om_b3 (B overflow now 0)!
    const res2 = store.resolveConfirmAction({
      appId: 'cli_a', chatId: chat, topicKey: topic, peerKey: 'ou_b', nonce: card2A.nonce,
      action: 'continue', cardMessageId: 'om_card_i3_2', operatorUnionId: 'on_admin',
      coHostedPeers: [{ appId: 'cli_b', mode: 'confirm', maxRounds: 1 }],
      now: t0 + 90,
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(res2.newBudget).toBe(3);
    expect(res2.localOverflowCount).toBe(1);
    const leasedA2 = store.leaseApprovedHeldMessages('cli_a', card2A.nonce, { now: t0 + 95 });
    expect(leasedA2.map(r => r.messageId)).toEqual(['om_a3']);
    store.ackApprovedHeldMessage('cli_a', leasedA2[0].nonce, leasedA2[0].messageId, leasedA2[0].claimToken);
    const peerBNonce2 = res2.peerReplayTargets?.[0]?.nonce;
    expect(peerBNonce2).toBeTruthy();
    const leasedB2 = store.leaseApprovedHeldMessages('cli_b', peerBNonce2, { now: t0 + 95 });
    expect(leasedB2.map(r => r.messageId)).toEqual(['om_b3']);
    store.ackApprovedHeldMessage('cli_b', leasedB2[0].nonce, leasedB2[0].messageId, leasedB2[0].claimToken);

    // Complete Round 3 (om_a3) -> Card #3 surfaces for om_a4 -> Continue (+1) delivers om_a4 once!
    store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: chat, rootId: topic, peerKey: 'ou_b', peerAppId: 'cli_b', messageId: 'om_a3', policy: p1, now: t0 + 100 });
    store.recordEffectiveReply({ appId: 'cli_a', triggerMessageId: 'om_a3', replyMessageId: 'om_ar3', now: t0 + 110 });
    const card3A = store.promoteDeferredInFlight({
      appId: 'cli_a', chatId: chat, topicKey: topic, peerKey: 'ou_b', policy: p1, now: t0 + 115,
    });
    expect(card3A).toMatchObject({ kind: 'confirm_card', targetMessageId: 'om_a4', completedRounds: 3, budgetRounds: 3, heldCount: 1 });
    if (card3A.kind !== 'confirm_card') return;
    store.attachPendingCardMessageId('cli_a', chat, topic, 'ou_b', card3A.nonce, 'om_card_i3_3');
    const res3 = store.resolveConfirmAction({
      appId: 'cli_a', chatId: chat, topicKey: topic, peerKey: 'ou_b', nonce: card3A.nonce,
      action: 'continue', cardMessageId: 'om_card_i3_3', now: t0 + 120,
    });
    expect(res3.ok).toBe(true);
    const leasedA3 = store.leaseApprovedHeldMessages('cli_a', card3A.nonce, { now: t0 + 125 });
    expect(leasedA3.map(r => r.messageId)).toEqual(['om_a4']);
    store.ackApprovedHeldMessage('cli_a', leasedA3[0].nonce, leasedA3[0].messageId, leasedA3[0].claimToken);
    expect(store.countConfirmOverflowMessages('cli_a', chat, topic, 'ou_b')).toBe(0);
    expect(store.countConfirmOverflowMessages('cli_b', chat, topic, 'ou_a')).toBe(0);
  });

  it('Item 4: hot-switching confirm -> unlimited never deletes or auto-replays unapproved held rows across new triggers or restarts, and keeps explicit Continue/Stop entry points', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 23_000_000;

    store.evaluateInboundBotTrigger({ appId: 'cli_i4', chatId: 'oc_i4', rootId: 'om_t4', peerKey: 'ou_p', messageId: 'om_1', policy: p1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_i4', triggerMessageId: 'om_1', replyMessageId: 'om_r1', now: t0 + 5 });
    const c1 = store.evaluateInboundBotTrigger({
      appId: 'cli_i4', chatId: 'oc_i4', rootId: 'om_t4', peerKey: 'ou_p', messageId: 'om_2', policy: p1, payload: { id: 'om_2' }, now: t0 + 10,
    });
    if (c1.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.evaluateInboundBotTrigger({
      appId: 'cli_i4', chatId: 'oc_i4', rootId: 'om_t4', peerKey: 'ou_p', messageId: 'om_3', policy: p1, payload: { id: 'om_3' }, now: t0 + 15,
    });
    // Simulate card send failure (`pending`) before switching confirm -> unlimited
    store.markPendingCardSendFailed('cli_i4', 'oc_i4', c1.topicKey, 'ou_p', c1.nonce);

    // 1) New trigger under unlimited passes WITHOUT wiping or auto-replaying om_2/om_3
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_i4', chatId: 'oc_i4', rootId: 'om_t4', peerKey: 'ou_p', messageId: 'om_new_u', policy: unlimited, now: t0 + 20,
    })).toMatchObject({ decision: 'allow', reason: 'unlimited' });
    expect(store.countHeldMessages('cli_i4', c1.nonce)).toBe(2);
    expect(store.leaseApprovedHeldMessages('cli_i4', undefined, { now: t0 + 25 })).toEqual([]);

    // 2) Startup recovery under unlimited re-emits unsent confirm card instead of wiping or auto-replaying!
    const outbound = store.claimPendingOutboundNotifications({
      appId: 'cli_i4',
      ownerId: 'owner_u_boot',
      now: t0 + 30,
      getPolicyMode: () => 'unlimited',
    });
    expect(outbound).toHaveLength(1);
    expect(outbound[0]).toMatchObject({ kind: 'confirm_card', nonce: c1.nonce, targetMessageId: 'om_2', heldCount: 2 });
    store.attachPendingCardMessageId('cli_i4', 'oc_i4', c1.topicKey, 'ou_p', c1.nonce, 'om_card_i4_1');

    // 3) Qualified human clicks Continue (+1) under unlimited -> approves ONLY om_2 and keeps om_3 in confirm_overflow!
    const resContinue = store.resolveConfirmAction({
      appId: 'cli_i4', chatId: 'oc_i4', topicKey: c1.topicKey, peerKey: 'ou_p', nonce: c1.nonce,
      action: 'continue', cardMessageId: 'om_card_i4_1', currentPolicyMode: 'unlimited', now: t0 + 40,
    });
    expect(resContinue).toMatchObject({ ok: true, action: 'continue', localOverflowCount: 1 });
    const leased = store.leaseApprovedHeldMessages('cli_i4', c1.nonce, { now: t0 + 45 });
    expect(leased.map(r => r.messageId)).toEqual(['om_2']);
    store.ackApprovedHeldMessage('cli_i4', leased[0].nonce, leased[0].messageId, leased[0].claimToken);
    expect(store.countConfirmOverflowMessages('cli_i4', 'oc_i4', 'om_t4', 'ou_p')).toBe(1);

    // 4) promoteDeferredInFlight under unlimited NEVER auto-replays om_3; emits explicit Card #2 instead!
    const card2 = store.promoteDeferredInFlight({
      appId: 'cli_i4', chatId: 'oc_i4', topicKey: 'om_t4', peerKey: 'ou_p', policy: unlimited, now: t0 + 50,
    });
    expect(card2).toMatchObject({ kind: 'confirm_card', targetMessageId: 'om_3', heldCount: 1 });
    if (card2.kind !== 'confirm_card') return;
    store.attachPendingCardMessageId('cli_i4', 'oc_i4', 'om_t4', 'ou_p', card2.nonce, 'om_card_i4_2');

    // 5) Qualified human clicks Stop on Card #2 under unlimited -> clears om_3 AND sets stoppedUntilHuman=true until a human resets!
    expect(store.resolveConfirmAction({
      appId: 'cli_i4', chatId: 'oc_i4', topicKey: 'om_t4', peerKey: 'ou_p', nonce: card2.nonce,
      action: 'stop', cardMessageId: 'om_card_i4_2', currentPolicyMode: 'unlimited', now: t0 + 60,
    })).toMatchObject({ ok: true, action: 'stop' });
    expect(store.countHeldMessages('cli_i4', card2.nonce)).toBe(0);
    expect(store.inspectBucket('cli_i4', 'oc_i4', 'om_t4', 'ou_p')?.stoppedUntilHuman).toBe(true);
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_i4', chatId: 'oc_i4', rootId: 'om_t4', peerKey: 'ou_p', messageId: 'om_after_stop', policy: unlimited, now: t0 + 70,
    })).toMatchObject({ decision: 'drop_stopped' });
    // Qualified human reset restores unlimited flow for subsequent triggers
    store.resetTopicOnHumanMessage({ appId: 'cli_i4', chatId: 'oc_i4', rootId: 'om_t4', now: t0 + 75 });
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_i4', chatId: 'oc_i4', rootId: 'om_t4', peerKey: 'ou_p', messageId: 'om_after_human_reset', policy: unlimited, now: t0 + 80,
    })).toMatchObject({ decision: 'allow', reason: 'unlimited' });
  });

  it('Item 5: propagates authorized co-hosted human reset strictly to the exact participating pair/chat/topic with same-ms ordering and unauthorized-human protection', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const sameMs = 24_000_000;

    const seedApproved = (
      appId: string,
      peerAppId: string | undefined,
      peerKey: string,
      chatId: string,
      rootId: string | undefined,
      msgPrefix: string,
      now: number,
    ) => {
      store.evaluateInboundBotTrigger({ appId, chatId, rootId, peerKey, peerAppId, messageId: `${msgPrefix}_1`, policy: p1, now: now - 100 });
      store.recordEffectiveReply({ appId, triggerMessageId: `${msgPrefix}_1`, replyMessageId: `${msgPrefix}_r1`, now: now - 50 });
      const c = store.evaluateInboundBotTrigger({
        appId, chatId, rootId, peerKey, peerAppId, messageId: `${msgPrefix}_2`, policy: p1,
        payload: { id: `${msgPrefix}_2` }, now,
      });
      if (c.decision !== 'confirm_new') throw new Error(`expected confirm_new for ${msgPrefix}`);
      store.attachPendingCardMessageId(appId, chatId, c.topicKey, peerKey, c.nonce, `om_card_${msgPrefix}`);
      store.resolveConfirmAction({
        appId, chatId, topicKey: c.topicKey, peerKey, nonce: c.nonce,
        action: 'continue', cardMessageId: `om_card_${msgPrefix}`, now,
      });
      return c.nonce;
    };

    // Establish A <-> B in (oc_1, om_t1) PLUS 5 isolated control buckets!
    store.evaluateInboundBotTrigger({ appId: 'cli_a', chatId: 'oc_1', rootId: 'om_t1', peerKey: 'ou_b_in_a', peerAppId: 'cli_b', messageId: 'om_a_target', policy: p1, now: sameMs - 100 });
    const nTarget = seedApproved('cli_b', 'cli_a', 'ou_a_in_b', 'oc_1', 'om_t1', 'om_target', sameMs);
    const nSameTopicOtherPair = seedApproved('cli_b', 'cli_c', 'ou_c_in_b', 'oc_1', 'om_t1', 'om_pair_cb', sameMs);
    const nOtherBot = seedApproved('cli_d', 'cli_c', 'ou_c_in_d', 'oc_1', 'om_t1', 'om_bot_d', sameMs);
    const nOtherTopic = seedApproved('cli_b', 'cli_a', 'ou_a_in_b', 'oc_1', 'om_t2', 'om_topic2', sameMs);
    const nOtherChat = seedApproved('cli_b', 'cli_a', 'ou_a_in_b', 'oc_2', 'om_t1', 'om_chat2', sameMs);
    const nMainTimeline = seedApproved('cli_b', 'cli_a', 'ou_a_in_b', 'oc_1', undefined, 'om_main', sameMs);

    // 1) Unauthorized human (on_unauth) speaks on A at sameMs -> MUST NOT wipe B when B rejects on_unauth!
    store.resetTopicOnHumanMessage({
      appId: 'cli_a', chatId: 'oc_1', rootId: 'om_t1', humanUnionId: 'on_unauth', now: sameMs,
    });
    expect(store.reconcileAuthorizedPairResets({
      appId: 'cli_b',
      isPairResetAuthorized: r => r.humanUnionId === 'on_admin',
      now: sameMs,
    })).toBe(0);
    expect(store.countHeldMessages('cli_b', nTarget)).toBe(1);

    // 2) Authorized human (on_admin) speaks on A at the EXACT SAME millisecond `sameMs`,
    // followed by another unauthorized human (on_unauth) at `sameMs` (must NOT overwrite on_admin's row!)
    store.resetTopicOnHumanMessage({
      appId: 'cli_a', chatId: 'oc_1', rootId: 'om_t1', humanUnionId: 'on_admin', now: sameMs,
    });
    store.resetTopicOnHumanMessage({
      appId: 'cli_a', chatId: 'oc_1', rootId: 'om_t1', humanUnionId: 'on_unauth', now: sameMs,
    });

    // 3) B receives a brand-new message AFTER the human reset in the EXACT SAME millisecond `sameMs` ->
    // wait: first reconcile on B, then verify pre-reset row was dropped while post-reset row IS allowed & replayed!
    const leasedTarget = store.leaseApprovedHeldMessages('cli_b', nTarget, {
      now: sameMs,
      isPairResetAuthorized: r => r.humanUnionId === 'on_admin',
    });
    expect(leasedTarget).toEqual([]);
    expect(store.inspectBucket('cli_b', 'oc_1', 'om_t1', 'ou_a_in_b')?.completedRounds).toBe(0);

    // Post-reset trigger at the EXACT SAME millisecond `sameMs` has higher `tx_seq` -> allowed and counted!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_b', chatId: 'oc_1', rootId: 'om_t1', peerKey: 'ou_a_in_b', peerAppId: 'cli_a',
      messageId: 'om_post_reset_same_ms', policy: p1, now: sameMs,
    }).decision).toBe('allow');
    expect(store.recordEffectiveReply({
      appId: 'cli_b', triggerMessageId: 'om_post_reset_same_ms', replyMessageId: 'om_post_r1', now: sameMs,
    })).toMatchObject({ recorded: true, completedRounds: 1 });

    // ALL 5 isolated control buckets MUST still lease & replay strictly once!
    const checkIntact = (appId: string, nonce: string, expectedMsgId: string) => {
      const leased = store.leaseApprovedHeldMessages(appId, nonce, {
        now: sameMs,
        isPairResetAuthorized: r => r.humanUnionId === 'on_admin',
      });
      expect(leased.map(r => r.messageId)).toEqual([expectedMsgId]);
      store.ackApprovedHeldMessage(appId, leased[0].nonce, leased[0].messageId, leased[0].claimToken);
    };
    checkIntact('cli_b', nSameTopicOtherPair, 'om_pair_cb_2');
    checkIntact('cli_d', nOtherBot, 'om_bot_d_2');
    checkIntact('cli_b', nOtherTopic, 'om_topic2_2');
    checkIntact('cli_b', nOtherChat, 'om_chat2_2');
    checkIntact('cli_b', nMainTimeline, 'om_main_2');
  });

  it('Primary (review 6520896723): preserves in-flight budget continuously through slow preprocessing (>30s and >10m) before turnId registration, emits confirm card once M1 replies, and releases cleanly on positive termination or dead owner', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 30_000_000;
    const ownerLive = 'proc:55501:live_daemon';
    const ownerDead = 'proc:55502:dead_daemon';

    // 1) Live worker exists in activeSessions, but M1 is still downloading attachments / preprocessing
    // (neither currentTurnId nor pendingTurnId is registered yet -> probe returns 'unknown').
    const liveSessions: BotRoundSessionProbeTarget[] = [{
      larkAppId: 'cli_prim',
      worker: { alive: true },
      currentTurnId: undefined,
      pendingTurnId: undefined,
      session: { status: 'active', turnReplyContexts: {} },
    }];
    const liveProbe = (id: string) => probeBotRoundTurnLiveness(liveSessions, 'cli_prim', id);
    expect(liveProbe('om_m1')).toBe('unknown');

    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_prim', chatId: 'oc_p', rootId: 'om_tp', peerKey: 'ou_peer',
      messageId: 'om_m1', policy: p1, now: t0, ownerId: ownerLive,
      isTurnActive: liveProbe, isOwnerAlive: () => true,
    })).toMatchObject({ decision: 'allow' });

    // M2 arrives at t0 + 35s (> BOT_ROUND_DISPATCH_GRACE_MS) while M1 is STILL in slow preprocessing!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_prim', chatId: 'oc_p', rootId: 'om_tp', peerKey: 'ou_peer',
      messageId: 'om_m2', policy: p1, payload: { id: 'om_m2' },
      now: t0 + BOT_ROUND_DISPATCH_GRACE_MS + 5_000,
      ownerId: ownerLive,
      isTurnActive: liveProbe, isOwnerAlive: () => true,
    })).toMatchObject({ decision: 'defer_in_flight', completedRounds: 0, inFlightRounds: 1 });

    // M3 arrives at t0 + 12m (> BOT_ROUND_IN_FLIGHT_TTL_MS) while M1 is STILL executing on live owner!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_prim', chatId: 'oc_p', rootId: 'om_tp', peerKey: 'ou_peer',
      messageId: 'om_m3', policy: p1, payload: { id: 'om_m3' },
      now: t0 + BOT_ROUND_IN_FLIGHT_TTL_MS + 120_000,
      ownerId: ownerLive,
      isTurnActive: liveProbe, isOwnerAlive: () => true,
    })).toMatchObject({ decision: 'defer_in_flight', completedRounds: 0, inFlightRounds: 1 });

    // M1 finishes and produces its effective reply -> completedRounds=1, promoteDeferredInFlight emits Confirm Card (NOT auto-replay!)
    const recM1 = store.recordEffectiveReply({
      appId: 'cli_prim', triggerMessageId: 'om_m1', replyMessageId: 'om_reply_m1',
      now: t0 + BOT_ROUND_IN_FLIGHT_TTL_MS + 125_000,
    });
    expect(recM1).toMatchObject({ recorded: true, completedRounds: 1, hasDeferredInFlight: true });
    const promo = store.promoteDeferredInFlight({
      appId: 'cli_prim', chatId: 'oc_p', topicKey: 'om_tp', peerKey: 'ou_peer',
      policy: p1, ownerId: ownerLive,
      now: t0 + BOT_ROUND_IN_FLIGHT_TTL_MS + 126_000,
      isTurnActive: liveProbe, isOwnerAlive: () => true,
    });
    expect(promo).toMatchObject({
      kind: 'confirm_card',
      targetMessageId: 'om_m2',
      completedRounds: 1,
      budgetRounds: 1,
      heldCount: 2,
    });
    expect(store.inspectBucket('cli_prim', 'oc_p', 'om_tp', 'ou_peer')?.completedRounds).toBe(1);

    // 2) Positive termination paths (`lastFailedTurn`, `lastTurn.outcome='cancelled'`, `session.status='closed'`, explicit release)
    //    release immediately with completedRounds=0 and zero deadlock!
    const termCases: Array<{ name: string; root: string; msg: string; session: BotRoundSessionProbeTarget }> = [
      {
        name: 'failed',
        root: 'om_tf',
        msg: 'om_fail_1',
        session: {
          larkAppId: 'cli_prim', worker: { alive: true },
          session: { status: 'active', lastFailedTurn: { turnId: 'om_fail_1' } },
        },
      },
      {
        name: 'cancelled',
        root: 'om_tc',
        msg: 'om_cancel_1',
        session: {
          larkAppId: 'cli_prim', worker: { alive: true },
          session: {
            status: 'active',
            turnReplyContexts: { turn_c1: { sourceMessageId: 'om_cancel_1' } },
            lastTurn: { turnId: 'turn_c1', outcome: 'cancelled' },
          },
        },
      },
      {
        name: 'closed',
        root: 'om_tcl',
        msg: 'om_closed_1',
        session: {
          larkAppId: 'cli_prim', worker: null,
          session: {
            status: 'closed',
            turnReplyContexts: { turn_cl1: { sourceMessageId: 'om_closed_1' } },
          },
        },
      },
    ];
    for (const tc of termCases) {
      expect(store.evaluateInboundBotTrigger({
        appId: 'cli_prim', chatId: 'oc_p', rootId: tc.root, peerKey: 'ou_peer',
        messageId: tc.msg, policy: p1, now: t0, ownerId: ownerLive,
      }).decision).toBe('allow');
      expect(probeBotRoundTurnLiveness([tc.session], 'cli_prim', tc.msg)).toBe('terminated');
      const nextAllow = store.evaluateInboundBotTrigger({
        appId: 'cli_prim', chatId: 'oc_p', rootId: tc.root, peerKey: 'ou_peer',
        messageId: `${tc.msg}_next`, policy: p1, now: t0 + 100, ownerId: ownerLive,
        isTurnActive: id => probeBotRoundTurnLiveness([tc.session], 'cli_prim', id),
        isOwnerAlive: () => true,
      });
      expect(nextAllow).toMatchObject({ decision: 'allow', completedRounds: 0 });
    }

    // Explicit releaseAdmittedTurn on early non-admitted / thrown preprocessing releases immediately with 0 rounds
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_prim', chatId: 'oc_p', rootId: 'om_trel', peerKey: 'ou_peer',
      messageId: 'om_rel_1', policy: p1, now: t0, ownerId: ownerLive,
    }).decision).toBe('allow');
    expect(store.releaseAdmittedTurn({ appId: 'cli_prim', triggerMessageId: 'om_rel_1', now: t0 + 10 })).toMatchObject({ released: true });
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_prim', chatId: 'oc_p', rootId: 'om_trel', peerKey: 'ou_peer',
      messageId: 'om_rel_2', policy: p1, now: t0 + 20, ownerId: ownerLive,
    })).toMatchObject({ decision: 'allow', completedRounds: 0 });

    // 3) Restart takeover: dead owner + 'unknown' frees slot; dead owner + restored 'active' worker keeps slot reserved!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_prim', chatId: 'oc_p', rootId: 'om_tdead', peerKey: 'ou_peer',
      messageId: 'om_dead_1', policy: p1, now: t0, ownerId: ownerDead,
    }).decision).toBe('allow');
    const restoredSession: BotRoundSessionProbeTarget[] = [{
      larkAppId: 'cli_prim',
      worker: { alive: true },
      currentTurnId: 'turn_restored_1',
      session: { status: 'active', turnReplyContexts: { turn_restored_1: { sourceMessageId: 'om_dead_1' } } },
    }];
    expect(probeBotRoundTurnLiveness(restoredSession, 'cli_prim', 'om_dead_1')).toBe('active');
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_prim', chatId: 'oc_p', rootId: 'om_tdead', peerKey: 'ou_peer',
      messageId: 'om_dead_blocked', policy: p1, payload: { id: 'om_dead_blocked' },
      now: t0 + 5_000, ownerId: ownerLive,
      isTurnActive: id => probeBotRoundTurnLiveness(restoredSession, 'cli_prim', id),
      isOwnerAlive: id => id !== ownerDead,
    })).toMatchObject({ decision: 'defer_in_flight', inFlightRounds: 1 });
    // Without restored worker -> dead owner + 'unknown' releases cleanly
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_prim', chatId: 'oc_p', rootId: 'om_tdead', peerKey: 'ou_peer',
      messageId: 'om_dead_takeover', policy: p1,
      now: t0 + 6_000, ownerId: ownerLive,
      isTurnActive: () => 'unknown',
      isOwnerAlive: id => id !== ownerDead,
    })).toMatchObject({ decision: 'allow', completedRounds: 0 });
  });

  it('Supp 3 (review 6520951393): clicking Stop after switching confirm->unlimited genuinely stops both local and paired peer topics until human reset', () => {
    const confirm1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 31_000_000;

    // Seed co-hosted pair A <-> B at confirm limit 1
    store.evaluateInboundBotTrigger({ appId: 'cli_s3_a', chatId: 'oc_s3', rootId: 'om_t1', peerKey: 'ou_b_in_a', peerAppId: 'cli_s3_b', messageId: 'om_a1', policy: confirm1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_s3_a', triggerMessageId: 'om_a1', replyMessageId: 'om_ar1', now: t0 + 10 });
    const cA = store.evaluateInboundBotTrigger({ appId: 'cli_s3_a', chatId: 'oc_s3', rootId: 'om_t1', peerKey: 'ou_b_in_a', peerAppId: 'cli_s3_b', messageId: 'om_a2', policy: confirm1, payload: { id: 'om_a2' }, now: t0 + 20 });
    if (cA.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId('cli_s3_a', 'oc_s3', cA.topicKey, 'ou_b_in_a', cA.nonce, 'om_card_s3');

    store.evaluateInboundBotTrigger({ appId: 'cli_s3_b', chatId: 'oc_s3', rootId: 'om_t1', peerKey: 'ou_a_in_b', peerAppId: 'cli_s3_a', messageId: 'om_b1', policy: confirm1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_s3_b', triggerMessageId: 'om_b1', replyMessageId: 'om_br1', now: t0 + 10 });
    store.evaluateInboundBotTrigger({ appId: 'cli_s3_b', chatId: 'oc_s3', rootId: 'om_t1', peerKey: 'ou_a_in_b', peerAppId: 'cli_s3_a', messageId: 'om_b2', policy: confirm1, payload: { id: 'om_b2' }, now: t0 + 25 });

    // Switch BOTH to unlimited -> click Stop on A's card with co-hosted peer B
    const stopRes = store.resolveConfirmAction({
      appId: 'cli_s3_a', chatId: 'oc_s3', topicKey: cA.topicKey, peerKey: 'ou_b_in_a', nonce: cA.nonce,
      action: 'stop', cardMessageId: 'om_card_s3', currentPolicyMode: 'unlimited',
      coHostedPeers: [{ appId: 'cli_s3_b', mode: 'unlimited', maxRounds: 10 }],
      now: t0 + 30,
    });
    expect(stopRes).toMatchObject({ ok: true, action: 'stop' });
    expect(store.inspectBucket('cli_s3_a', 'oc_s3', 'om_t1', 'ou_b_in_a')?.stoppedUntilHuman).toBe(true);
    expect(store.inspectBucket('cli_s3_b', 'oc_s3', 'om_t1', 'ou_a_in_b')?.stoppedUntilHuman).toBe(true);

    // Subsequent triggers under `unlimited` MUST drop on BOTH A and B!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_s3_a', chatId: 'oc_s3', rootId: 'om_t1', peerKey: 'ou_b_in_a', peerAppId: 'cli_s3_b',
      messageId: 'om_a3', policy: unlimited, now: t0 + 40,
    }).decision).toBe('drop_stopped');
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_s3_b', chatId: 'oc_s3', rootId: 'om_t1', peerKey: 'ou_a_in_b', peerAppId: 'cli_s3_a',
      messageId: 'om_b3', policy: unlimited, now: t0 + 40,
    }).decision).toBe('drop_stopped');

    // Different topic in same chat remains unaffected under unlimited
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_s3_a', chatId: 'oc_s3', rootId: 'om_t2', peerKey: 'ou_b_in_a', peerAppId: 'cli_s3_b',
      messageId: 'om_t2_a1', policy: unlimited, now: t0 + 45,
    })).toMatchObject({ decision: 'allow', reason: 'unlimited' });

    // Qualified human reset restores unlimited flow on that topic
    store.resetTopicOnHumanMessage({ appId: 'cli_s3_a', chatId: 'oc_s3', rootId: 'om_t1', now: t0 + 50 });
    store.resetTopicOnHumanMessage({ appId: 'cli_s3_b', chatId: 'oc_s3', rootId: 'om_t1', now: t0 + 50 });
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_s3_a', chatId: 'oc_s3', rootId: 'om_t1', peerKey: 'ou_b_in_a', peerAppId: 'cli_s3_b',
      messageId: 'om_a4', policy: unlimited, now: t0 + 55,
    })).toMatchObject({ decision: 'allow', reason: 'unlimited' });
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_s3_b', chatId: 'oc_s3', rootId: 'om_t1', peerKey: 'ou_a_in_b', peerAppId: 'cli_s3_a',
      messageId: 'om_b4', policy: unlimited, now: t0 + 55,
    })).toMatchObject({ decision: 'allow', reason: 'unlimited' });
  });

  it('Supp 4 (review 6520951393): fails closed on unbound, failed, coalesced, or missing/mismatched cardMessageId callbacks without deleting held messages', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 32_000_000;

    store.evaluateInboundBotTrigger({ appId: 'cli_s4', chatId: 'oc_s4', rootId: 'om_t1', peerKey: 'ou_p', messageId: 'om_1', policy: p1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_s4', triggerMessageId: 'om_1', replyMessageId: 'om_r1', now: t0 + 10 });
    const c = store.evaluateInboundBotTrigger({ appId: 'cli_s4', chatId: 'oc_s4', rootId: 'om_t1', peerKey: 'ou_p', messageId: 'om_2', policy: p1, payload: { id: 'om_2' }, now: t0 + 20 });
    if (c.decision !== 'confirm_new') throw new Error('expected confirm_new');

    // 1) While pendingCardState === 'sending' (unbound) -> all 3 actions fail closed with `card_not_bound`, preserving held rows!
    for (const action of ['continue', 'exempt', 'stop'] as const) {
      expect(store.resolveConfirmAction({
        appId: 'cli_s4', chatId: 'oc_s4', topicKey: c.topicKey, peerKey: 'ou_p', nonce: c.nonce,
        action, cardMessageId: 'om_fake_card', now: t0 + 25,
      })).toEqual({ ok: false, reason: 'card_not_bound' });
    }
    expect(store.countHeldMessages('cli_s4', c.nonce)).toBe(1);

    // 2) Send failed (`pending`) -> still `card_not_bound` & held row intact
    store.markPendingCardSendFailed('cli_s4', 'oc_s4', c.topicKey, 'ou_p', c.nonce);
    expect(store.resolveConfirmAction({
      appId: 'cli_s4', chatId: 'oc_s4', topicKey: c.topicKey, peerKey: 'ou_p', nonce: c.nonce,
      action: 'continue', cardMessageId: 'om_fake_card', now: t0 + 30,
    })).toEqual({ ok: false, reason: 'card_not_bound' });
    expect(store.countHeldMessages('cli_s4', c.nonce)).toBe(1);

    // 3) Once legitimately bound (`sent`), missing / empty / wrong callback `cardMessageId` fails closed (`card_mismatch`)!
    store.attachPendingCardMessageId('cli_s4', 'oc_s4', c.topicKey, 'ou_p', c.nonce, 'om_real_card_s4');
    for (const badCardId of [undefined, '', '   ', 'om_other_card']) {
      expect(store.resolveConfirmAction({
        appId: 'cli_s4', chatId: 'oc_s4', topicKey: c.topicKey, peerKey: 'ou_p', nonce: c.nonce,
        action: 'continue', cardMessageId: badCardId, now: t0 + 35,
      })).toEqual({ ok: false, reason: 'card_mismatch' });
    }
    expect(store.countHeldMessages('cli_s4', c.nonce)).toBe(1);

    // 4) Matching callback `cardMessageId` succeeds cleanly and approves held row once!
    expect(store.resolveConfirmAction({
      appId: 'cli_s4', chatId: 'oc_s4', topicKey: c.topicKey, peerKey: 'ou_p', nonce: c.nonce,
      action: 'continue', cardMessageId: 'om_real_card_s4', now: t0 + 40,
    })).toMatchObject({ ok: true, action: 'continue', localHeldCount: 1 });
    expect(store.leaseApprovedHeldMessages('cli_s4', c.nonce, { now: t0 + 45 }).map(r => r.messageId)).toEqual(['om_2']);
  });

  it('Supp 5 (review 6520951393): requires a real Feishu message receipt before marking pause notice sent, rotates pauseSeq/token per cycle, and rejects stale markSent/rollback fences', async () => {
    const pause1 = { mode: 'pause' as const, maxRounds: 1 };
    const t0 = 33_000_000;

    // 1) Startup recovery delivery: sendReply returning undefined / '' MUST NOT mark pause notice sent!
    store.evaluateInboundBotTrigger({ appId: 'cli_s5', chatId: 'oc_s5', rootId: 'om_t1', peerKey: 'ou_p', messageId: 'om_1', policy: pause1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_s5', triggerMessageId: 'om_1', replyMessageId: 'om_r1', now: t0 + 10 });
    const pA = store.evaluateInboundBotTrigger({ appId: 'cli_s5', chatId: 'oc_s5', rootId: 'om_t1', peerKey: 'ou_p', messageId: 'om_2', policy: pause1, now: t0 + 20, ownerId: 'owner_dead' });
    if (pA.decision !== 'pause' || !pA.sendPauseNotice) throw new Error('expected pause notice');
    const claimed = store.claimPendingOutboundNotifications({
      appId: 'cli_s5', ownerId: 'owner_boot', now: t0 + 30, isOwnerAlive: id => id !== 'owner_dead',
    });
    expect(claimed).toHaveLength(1);
    const notif = claimed[0]!;
    expect(notif.kind).toBe('pause_notice');

    // Mock reply returning undefined -> returns false and rolls back to 'pending' (NOT 'sent'!)
    const okUndef = await deliverBotRoundOutboundNotification({
      appId: 'cli_s5',
      notification: notif,
      store,
      reply: async () => undefined,
    });
    expect(okUndef).toBe(false);
    expect(store.inspectBucket('cli_s5', 'oc_s5', 'om_t1', 'ou_p')).toMatchObject({
      stoppedUntilHuman: true,
      pauseNoticeSent: false,
      pauseNoticeState: 'pending',
    });

    // Retry claim succeeds when reply returns a real message receipt!
    const claimed2 = store.claimPendingOutboundNotifications({ appId: 'cli_s5', ownerId: 'owner_boot', now: t0 + 40 });
    expect(claimed2).toHaveLength(1);
    const okReceipt = await deliverBotRoundOutboundNotification({
      appId: 'cli_s5',
      notification: claimed2[0]!,
      store,
      reply: async () => 'om_real_pause_receipt',
    });
    expect(okReceipt).toBe(true);
    expect(store.inspectBucket('cli_s5', 'oc_s5', 'om_t1', 'ou_p')).toMatchObject({
      pauseNoticeSent: true,
      pauseNoticeState: 'sent',
    });

    // 2) Multi-cycle pauseSeq + token rotation and strict fencing against stale late completions/rollbacks!
    store.evaluateInboundBotTrigger({ appId: 'cli_s5', chatId: 'oc_s5', rootId: 'om_t2', peerKey: 'ou_p', messageId: 'om_ca1', policy: pause1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_s5', triggerMessageId: 'om_ca1', replyMessageId: 'om_car1', now: t0 + 10 });
    const cycleA = store.evaluateInboundBotTrigger({ appId: 'cli_s5', chatId: 'oc_s5', rootId: 'om_t2', peerKey: 'ou_p', messageId: 'om_ca2', policy: pause1, now: t0 + 20, ownerId: 'owner_A' });
    if (cycleA.decision !== 'pause' || !cycleA.sendPauseNotice) throw new Error('expected cycleA pause');

    // Human resets topic -> Cycle B pauses again -> MUST get strictly greater pauseSeq & fresh token!
    store.resetTopicOnHumanMessage({ appId: 'cli_s5', chatId: 'oc_s5', rootId: 'om_t2', now: t0 + 30 });
    store.evaluateInboundBotTrigger({ appId: 'cli_s5', chatId: 'oc_s5', rootId: 'om_t2', peerKey: 'ou_p', messageId: 'om_cb1', policy: pause1, now: t0 + 40 });
    store.recordEffectiveReply({ appId: 'cli_s5', triggerMessageId: 'om_cb1', replyMessageId: 'om_cbr1', now: t0 + 50 });
    const cycleB = store.evaluateInboundBotTrigger({ appId: 'cli_s5', chatId: 'oc_s5', rootId: 'om_t2', peerKey: 'ou_p', messageId: 'om_cb2', policy: pause1, now: t0 + 60, ownerId: 'owner_B' });
    if (cycleB.decision !== 'pause' || !cycleB.sendPauseNotice) throw new Error('expected cycleB pause');
    expect(cycleB.pauseSeq).toBeGreaterThan(cycleA.pauseSeq);
    expect(cycleB.pauseNoticeToken).not.toBe(cycleA.pauseNoticeToken);

    // Late Cycle A markPauseNoticeSent & rollbackPauseNotice MUST be rejected and NEVER mutate Cycle B!
    expect(store.markPauseNoticeSent('cli_s5', 'oc_s5', 'om_t2', 'ou_p', {
      pauseSeq: cycleA.pauseSeq, ownerId: 'owner_A', token: cycleA.pauseNoticeToken,
    })).toBe(false);
    expect(store.rollbackPauseNotice('cli_s5', 'oc_s5', 'om_t2', 'ou_p', {
      pauseSeq: cycleA.pauseSeq, ownerId: 'owner_A', token: cycleA.pauseNoticeToken,
    })).toBe(false);
    // Wrong token for Cycle B is also rejected!
    expect(store.markPauseNoticeSent('cli_s5', 'oc_s5', 'om_t2', 'ou_p', {
      pauseSeq: cycleB.pauseSeq, ownerId: 'owner_B', token: 'wrong-token',
    })).toBe(false);
    expect(store.inspectBucket('cli_s5', 'oc_s5', 'om_t2', 'ou_p')?.pauseNoticeState).toBe('sending');

    // Valid Cycle B fence marks sent cleanly, and subsequent rollback cannot flip 'sent' back to 'pending'!
    expect(store.markPauseNoticeSent('cli_s5', 'oc_s5', 'om_t2', 'ou_p', {
      pauseSeq: cycleB.pauseSeq, ownerId: 'owner_B', token: cycleB.pauseNoticeToken,
    })).toBe(true);
    expect(store.rollbackPauseNotice('cli_s5', 'oc_s5', 'om_t2', 'ou_p', {
      pauseSeq: cycleB.pauseSeq, ownerId: 'owner_B', token: cycleB.pauseNoticeToken,
    })).toBe(false);
    expect(store.inspectBucket('cli_s5', 'oc_s5', 'om_t2', 'ou_p')?.pauseNoticeState).toBe('sent');
  });

  it('Supp 6 (review 6520951393): unifies open_id vs app_id-only events from the same bot via trusted evidence while isolating unknown/conflicting senders and protecting active legacy confirm cards', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 34_000_000;

    // 1) Alternating (open_id + app_id) -> (app_id only) -> (open_id only via trusted link) unify into ONE bucket!
    const idBoth = resolveBotRoundPeerIdentity({
      larkAppId: 'cli_recv', senderOpenId: 'ou_peer_x', senderAppId: 'cli_peer_x', dataDir: tmpDir, persistLink: true,
    });
    expect(idBoth).toEqual({ peerKey: 'cli_peer_x', legacyPeerKey: 'ou_peer_x' });
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_recv', chatId: 'oc_s6', rootId: 'om_t1',
      peerKey: idBoth.peerKey, legacyPeerKey: idBoth.legacyPeerKey, peerAppId: 'cli_peer_x',
      messageId: 'om_u1', policy: p1, now: t0,
    }).decision).toBe('allow');
    expect(store.recordEffectiveReply({
      appId: 'cli_recv', triggerMessageId: 'om_u1', replyMessageId: 'om_ur1', now: t0 + 10,
    })).toMatchObject({ recorded: true, completedRounds: 1 });

    // Next trigger arrives with app_id ONLY -> MUST hit confirm_new at completedRounds=1!
    const idAppOnly = resolveBotRoundPeerIdentity({
      larkAppId: 'cli_recv', senderAppId: 'cli_peer_x', dataDir: tmpDir, persistLink: true,
    });
    expect(idAppOnly.peerKey).toBe('cli_peer_x');
    const cAppOnly = store.evaluateInboundBotTrigger({
      appId: 'cli_recv', chatId: 'oc_s6', rootId: 'om_t1',
      peerKey: idAppOnly.peerKey, legacyPeerKey: idAppOnly.legacyPeerKey, peerAppId: 'cli_peer_x',
      messageId: 'om_u2', policy: p1, payload: { id: 'om_u2' }, now: t0 + 20,
    });
    expect(cAppOnly).toMatchObject({ decision: 'confirm_new', peerKey: 'cli_peer_x', completedRounds: 1, heldCount: 1 });

    // Third trigger arrives with open_id ONLY (no app_id, no union_id) -> resolves via trusted receiver-scoped link to cli_peer_x!
    const idOpenOnly = resolveBotRoundPeerIdentity({
      larkAppId: 'cli_recv', senderOpenId: 'ou_peer_x', dataDir: tmpDir, persistLink: true,
    });
    expect(idOpenOnly).toEqual({ peerKey: 'cli_peer_x', legacyPeerKey: 'ou_peer_x' });
    const cOpenOnly = store.evaluateInboundBotTrigger({
      appId: 'cli_recv', chatId: 'oc_s6', rootId: 'om_t1',
      peerKey: idOpenOnly.peerKey, legacyPeerKey: idOpenOnly.legacyPeerKey, peerAppId: 'cli_peer_x',
      messageId: 'om_u3', policy: p1, payload: { id: 'om_u3' }, now: t0 + 25,
    });
    expect(cOpenOnly).toMatchObject({ decision: 'confirm_held', peerKey: 'cli_peer_x', heldCount: 2 });

    // 2) Trusted union_id link via bot-union-ids.json unifies open_id-only & app_id-only even before both appear together!
    registerBot({
      name: 'PeerUnionBot',
      larkAppId: 'cli_peer_u',
      larkAppSecret: 'sec_u',
      cliId: 'claude-code',
      allowedUsers: ['ou_admin'],
    });
    recordBotUnionId(tmpDir, 'cli_peer_u', 'on_peer_u');
    const idByUnion = resolveBotRoundPeerIdentity({
      larkAppId: 'cli_recv', senderOpenId: 'ou_peer_u', senderUnionId: 'on_peer_u', dataDir: tmpDir, persistLink: true,
    });
    expect(idByUnion).toEqual({ peerKey: 'cli_peer_u', legacyPeerKey: 'ou_peer_u' });

    // 3) Legacy open_id-only bucket with an ACTIVE pending confirm card MUST keep its legacy peerKey intact until settled!
    store.evaluateInboundBotTrigger({
      appId: 'cli_recv', chatId: 'oc_s6', rootId: 'om_tleg', peerKey: 'ou_leg', messageId: 'om_l1', policy: p1, now: t0,
    });
    store.recordEffectiveReply({ appId: 'cli_recv', triggerMessageId: 'om_l1', replyMessageId: 'om_lr1', now: t0 + 10 });
    const cLeg = store.evaluateInboundBotTrigger({
      appId: 'cli_recv', chatId: 'oc_s6', rootId: 'om_tleg', peerKey: 'ou_leg', messageId: 'om_l2', policy: p1, payload: { id: 'om_l2' }, now: t0 + 20,
    });
    if (cLeg.decision !== 'confirm_new') throw new Error('expected legacy confirm_new');
    store.attachPendingCardMessageId('cli_recv', 'oc_s6', 'om_tleg', 'ou_leg', cLeg.nonce, 'om_card_leg');

    // Follow-up trigger arrives with BOTH ou_leg + cli_leg while legacy card is still pending -> MUST keep peerKey='ou_leg' so existing button payload stays valid!
    const cLegFollow = store.evaluateInboundBotTrigger({
      appId: 'cli_recv', chatId: 'oc_s6', rootId: 'om_tleg',
      peerKey: 'cli_leg', legacyPeerKey: 'ou_leg', peerAppId: 'cli_leg',
      messageId: 'om_l3', policy: p1, payload: { id: 'om_l3' }, now: t0 + 25,
    });
    expect(cLegFollow).toMatchObject({ decision: 'confirm_held', peerKey: 'ou_leg', heldCount: 2 });
    expect(store.resolveConfirmAction({
      appId: 'cli_recv', chatId: 'oc_s6', topicKey: 'om_tleg', peerKey: 'ou_leg', nonce: cLeg.nonce,
      action: 'stop', cardMessageId: 'om_card_leg', now: t0 + 30,
    })).toMatchObject({ ok: true, action: 'stop' });

    // Non-pending legacy open_id bucket migrates cleanly on trusted link without losing rounds!
    store.evaluateInboundBotTrigger({
      appId: 'cli_recv', chatId: 'oc_s6', rootId: 'om_tmig', peerKey: 'ou_mig', messageId: 'om_m1', policy: p1, now: t0,
    });
    store.recordEffectiveReply({ appId: 'cli_recv', triggerMessageId: 'om_m1', replyMessageId: 'om_mr1', now: t0 + 10 });
    const migHit = store.evaluateInboundBotTrigger({
      appId: 'cli_recv', chatId: 'oc_s6', rootId: 'om_tmig',
      peerKey: 'cli_mig', legacyPeerKey: 'ou_mig', peerAppId: 'cli_mig',
      messageId: 'om_m2', policy: p1, payload: { id: 'om_m2' }, now: t0 + 20,
    });
    expect(migHit).toMatchObject({ decision: 'confirm_new', peerKey: 'cli_mig', completedRounds: 1 });

    // 4) Conflicting mapping & receiver isolation:
    //    - Receiver B MUST NOT inherit Receiver A's open_id link!
    const otherReceiverId = resolveBotRoundPeerIdentity({
      larkAppId: 'cli_other_recv', senderOpenId: 'ou_peer_x', dataDir: tmpDir, persistLink: true,
    });
    expect(otherReceiverId).toEqual({ peerKey: 'ou_peer_x' });
    //    - Conflicting open_id <-> app_id mapping refuses link/merge cleanly!
    expect(store.recordTrustedPeerLink('cli_recv', 'ou_conflict', 'cli_first', undefined, t0)).toBe(true);
    expect(store.recordTrustedPeerLink('cli_recv', 'ou_conflict', 'cli_second', undefined, t0 + 5)).toBe(false);
    expect(store.lookupTrustedPeerAppId('cli_recv', 'ou_conflict')).toBeUndefined();
    const conflictResolved = resolveBotRoundPeerIdentity({
      larkAppId: 'cli_recv', senderOpenId: 'ou_conflict', dataDir: tmpDir, persistLink: true,
    });
    expect(conflictResolved).toEqual({ peerKey: 'ou_conflict' });
  });

  it('Review 6521356813 Item 2 (store): distinguishes recoverable queue_full vs permanent >64 KiB overflow across confirm and in-flight paths, preserves exact 64 KiB boundary & FIFO 5 rows', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 35_000_000;

    // 1) Exact 64 KiB boundary vs 64 KiB + 1 byte on fresh confirm_new:
    store.evaluateInboundBotTrigger({ appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_size', peerKey: 'cli_p', messageId: 'om_s1', policy: p1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_q2', triggerMessageId: 'om_s1', replyMessageId: 'om_sr1', now: t0 + 10 });
    // Exact 65536-byte JSON payload: `{"t":"..."}` has 8 bytes overhead!
    const exact64k = { t: 'a'.repeat(BOT_ROUND_MAX_HELD_PAYLOAD_BYTES - 8) };
    const over64k = { t: 'a'.repeat(BOT_ROUND_MAX_HELD_PAYLOAD_BYTES - 7) };
    expect(Buffer.byteLength(JSON.stringify(exact64k), 'utf8')).toBe(BOT_ROUND_MAX_HELD_PAYLOAD_BYTES);
    expect(Buffer.byteLength(JSON.stringify(over64k), 'utf8')).toBe(BOT_ROUND_MAX_HELD_PAYLOAD_BYTES + 1);

    // Oversized sole trigger at limit MUST return reject_unpersisted WITHOUT creating an empty 0-held pending card!
    const rejBig = store.evaluateInboundBotTrigger({
      appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_size', peerKey: 'cli_p',
      messageId: 'om_big_sole', policy: p1, payload: over64k, now: t0 + 20,
    });
    expect(rejBig).toEqual({
      decision: 'reject_unpersisted',
      reason: 'payload_too_large',
      stage: 'confirm',
      topicKey: 'om_t_size',
      completedRounds: 1,
      budgetRounds: 1,
      heldCount: 0,
    });
    expect(store.inspectBucket('cli_q2', 'oc_q2', 'om_t_size', 'cli_p')?.pendingNonce).toBeNull();

    // Exact 64 KiB payload persists cleanly and emits confirm_new!
    const ok64k = store.evaluateInboundBotTrigger({
      appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_size', peerKey: 'cli_p',
      messageId: 'om_ok_64k', policy: p1, payload: exact64k, now: t0 + 25,
    });
    expect(ok64k).toMatchObject({ decision: 'confirm_new', heldCount: 1 });

    // 2) Confirm queue 6th distinct trigger -> overflowReason='queue_full'; duplicate of existing 5 -> duplicate=true, overflow=false; original 5 FIFO preserved!
    store.evaluateInboundBotTrigger({ appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_q', peerKey: 'cli_p', messageId: 'om_q0', policy: p1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_q2', triggerMessageId: 'om_q0', replyMessageId: 'om_qr0', now: t0 + 10 });
    let nonce = '';
    for (let i = 1; i <= 5; i++) {
      const r = store.evaluateInboundBotTrigger({
        appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_q', peerKey: 'cli_p',
        messageId: `om_h${i}`, policy: p1, payload: { seq: i }, now: t0 + 20 + i,
      });
      if (r.decision === 'confirm_new') {
        nonce = r.nonce;
        store.attachPendingCardMessageId('cli_q2', 'oc_q2', 'om_t_q', 'cli_p', r.nonce, 'om_card_q');
      }
    }
    // Duplicate of 3rd row when full is idempotent (NOT overflow)
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_q', peerKey: 'cli_p',
      messageId: 'om_h3', policy: p1, payload: { seq: 3 }, now: t0 + 30,
    })).toMatchObject({ decision: 'confirm_held', heldCount: 5, duplicate: true, overflow: false });
    // 6th distinct trigger -> recoverable queue_full!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_q', peerKey: 'cli_p',
      messageId: 'om_h6', policy: p1, payload: { seq: 6 }, now: t0 + 31,
    })).toMatchObject({ decision: 'confirm_held', heldCount: 5, duplicate: false, overflow: true, overflowReason: 'queue_full' });
    // Oversized 7th trigger when full -> permanent payload_too_large (NOT retried as queue_full)!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_q', peerKey: 'cli_p',
      messageId: 'om_h7_big', policy: p1, payload: over64k, now: t0 + 32,
    })).toMatchObject({ decision: 'confirm_held', heldCount: 5, duplicate: false, overflow: true, overflowReason: 'payload_too_large' });
    // Original 5 rows remain strictly intact in FIFO order and continuable via Exempt!
    expect(store.resolveConfirmAction({
      appId: 'cli_q2', chatId: 'oc_q2', topicKey: 'om_t_q', peerKey: 'cli_p', nonce,
      action: 'exempt', cardMessageId: 'om_card_q', now: t0 + 40,
    })).toMatchObject({ ok: true, localHeldCount: 5 });
    const leased5 = store.leaseApprovedHeldMessages('cli_q2', nonce, { now: t0 + 45 });
    expect(leased5.map(r => r.messageId)).toEqual(['om_h1', 'om_h2', 'om_h3', 'om_h4', 'om_h5']);

    // 3) In-flight defer path: 6th distinct trigger -> queue_full; oversized -> payload_too_large; original 5 intact!
    store.evaluateInboundBotTrigger({ appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_inf', peerKey: 'cli_p', messageId: 'om_i0', policy: p1, now: t0 });
    for (let i = 1; i <= 5; i++) {
      expect(store.evaluateInboundBotTrigger({
        appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_inf', peerKey: 'cli_p',
        messageId: `om_df${i}`, policy: p1, payload: { seq: i }, now: t0 + 10 + i,
      })).toMatchObject({ decision: 'defer_in_flight', heldCount: i, overflow: false });
    }
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_inf', peerKey: 'cli_p',
      messageId: 'om_df6', policy: p1, payload: { seq: 6 }, now: t0 + 20,
    })).toMatchObject({ decision: 'defer_in_flight', heldCount: 5, overflow: true, overflowReason: 'queue_full' });
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_q2', chatId: 'oc_q2', rootId: 'om_t_inf', peerKey: 'cli_p',
      messageId: 'om_df_big', policy: p1, payload: over64k, now: t0 + 21,
    })).toMatchObject({ decision: 'defer_in_flight', heldCount: 5, overflow: true, overflowReason: 'payload_too_large' });
  });

  it('Review 6521356813 Item 3: releases remoteFollowUpQueued, pendingWaitPromises, identityTurnId, and replyCardRunningTurnId strictly after confirmed close with session/subject scoping & deduplication', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 36_000_000;
    const owner = 'proc:88801:live';

    // Admit 4 turns tracked ONLY in the 4 previously missed runtime fields + 2 out-of-scope controls (other chat & other bot)
    const entries = [
      { id: 'om_rfq', root: 'om_t_rfq', field: 'remoteFollowUpQueued' },
      { id: 'om_wait', root: 'om_t_wait', field: 'pendingWaitPromises' },
      { id: 'om_ident', root: 'om_t_ident', field: 'identityTurnId' },
      { id: 'om_rcard', root: 'om_t_rcard', field: 'replyCardRunningTurnId' },
    ] as const;

    const releaseClosed = loadWorkerPoolFunction<(ds: any, turnIds: readonly string[]) => void>(
      'releaseClosedSessionBotRoundTurns',
      { config: { session: { dataDir: tmpDir } } },
    );

    for (const e of entries) {
      store.evaluateInboundBotTrigger({
        appId: 'cli_c3', chatId: 'oc_c3', rootId: e.root, peerKey: 'cli_peer',
        messageId: e.id, policy: p1, now: t0, ownerId: owner,
      });
      const ds: any = {
        larkAppId: 'cli_c3',
        chatId: 'oc_c3',
        scope: 'thread',
        worker: { alive: true },
        remoteFollowUpQueued: e.field === 'remoteFollowUpQueued' ? { turnId: 'turn_rfq_alias' } : undefined,
        pendingWaitPromises: e.field === 'pendingWaitPromises' ? new Map([['turn_wait_alias', {}]]) : new Map(),
        managedTurnOrigin: e.field === 'identityTurnId' ? { identityTurnId: 'turn_ident_alias' } : undefined,
        replyCardRunningTurnId: e.field === 'replyCardRunningTurnId' ? 'turn_rcard_alias' : undefined,
        session: {
          status: 'active',
          rootMessageId: e.root,
          turnReplyContexts: {
            turn_rfq_alias: { sourceMessageId: 'om_rfq' },
            turn_wait_alias: { sourceMessageId: 'om_wait' },
            turn_ident_alias: { sourceMessageId: 'om_ident' },
            turn_rcard_alias: { sourceMessageId: 'om_rcard' },
          },
        },
      };
      // Snapshot BEFORE killWorker / rejectDutyWaiter clear runtime fields!
      const captured = collectBotRoundActiveTurnIds(ds);
      expect(captured).toHaveLength(1);

      // Live / unclosed session MUST NOT release!
      releaseClosed(ds, captured);
      expect(store.countInFlightTurns('cli_c3', 'oc_c3', e.root, 'cli_peer')).toBe(1);

      // Simulate killWorker wiping managedTurnOrigin & rejectDutyWaiter clearing pendingWaitPromises
      ds.managedTurnOrigin = undefined;
      ds.remoteFollowUpQueued = undefined;
      ds.replyCardRunningTurnId = undefined;
      ds.pendingWaitPromises.clear();
      // Still unclosed -> MUST NOT release!
      releaseClosed(ds, captured);
      expect(store.countInFlightTurns('cli_c3', 'oc_c3', e.root, 'cli_peer')).toBe(1);

      // Confirmed close -> releases cleanly with completedRounds=0!
      ds.session.status = 'closed';
      releaseClosed(ds, captured);
      expect(store.countInFlightTurns('cli_c3', 'oc_c3', e.root, 'cli_peer')).toBe(0);
      expect(store.inspectBucket('cli_c3', 'oc_c3', e.root, 'cli_peer')?.completedRounds).toBe(0);
      expect(store.evaluateInboundBotTrigger({
        appId: 'cli_c3', chatId: 'oc_c3', rootId: e.root, peerKey: 'cli_peer',
        messageId: `${e.id}_next`, policy: p1, now: t0 + 100, ownerId: owner,
      })).toMatchObject({ decision: 'allow', completedRounds: 0 });
    }

    // Strict scoping: closing a session in (cli_c3, oc_c3, om_t_scope_a) MUST NOT release a turn in another topic/chat/bot!
    store.evaluateInboundBotTrigger({ appId: 'cli_c3', chatId: 'oc_c3', rootId: 'om_t_scope_b', peerKey: 'cli_peer', messageId: 'om_foreign_topic', policy: p1, now: t0, ownerId: owner });
    store.evaluateInboundBotTrigger({ appId: 'cli_other_bot', chatId: 'oc_c3', rootId: 'om_t_scope_a', peerKey: 'cli_peer', messageId: 'om_foreign_bot', policy: p1, now: t0, ownerId: owner });
    const dsWrongScope: any = {
      larkAppId: 'cli_c3', chatId: 'oc_c3', scope: 'thread',
      session: { status: 'closed', rootMessageId: 'om_t_scope_a' },
    };
    releaseClosed(dsWrongScope, ['om_foreign_topic', 'om_foreign_bot']);
    expect(store.countInFlightTurns('cli_c3', 'oc_c3', 'om_t_scope_b', 'cli_peer')).toBe(1);
    expect(store.countInFlightTurns('cli_other_bot', 'oc_c3', 'om_t_scope_a', 'cli_peer')).toBe(1);
  });

  it('Review 6521356813 Item 4: reconciles live maxRounds raises, reductions, and pause switches after Continue consistently across immediate admission and deferred drain without erasing completedRounds or auto-approving held rows', () => {
    const t0 = 37_000_000;
    const confirm1 = { mode: 'confirm' as const, maxRounds: 1 };
    const confirm5 = { mode: 'confirm' as const, maxRounds: 5 };
    const confirm10 = { mode: 'confirm' as const, maxRounds: 10 };
    const confirm2 = { mode: 'confirm' as const, maxRounds: 2 };
    const pause1 = { mode: 'pause' as const, maxRounds: 1 };

    // Pure budget resolution table
    expect(resolveEffectiveBotRoundBudget({ budgetRounds: 2, budgetPolicyMaxRounds: 1 }, confirm1)).toBe(2); // unchanged
    expect(resolveEffectiveBotRoundBudget({ budgetRounds: 2, budgetPolicyMaxRounds: 1 }, confirm5)).toBe(5); // raised
    expect(resolveEffectiveBotRoundBudget({ budgetRounds: 20, budgetPolicyMaxRounds: 10 }, confirm2)).toBe(2); // lowered
    expect(resolveEffectiveBotRoundBudget({ budgetRounds: 2, budgetPolicyMaxRounds: 1 }, pause1)).toBe(1); // switched to pause

    // 1) Continue (+1) at maxRounds=1 -> unchanged config keeps budget=2; switching to pause(1) pauses immediately!
    store.evaluateInboundBotTrigger({ appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t1', peerKey: 'cli_p', messageId: 'om_1', policy: confirm1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_b4', triggerMessageId: 'om_1', replyMessageId: 'om_r1', now: t0 + 5 });
    const c1 = store.evaluateInboundBotTrigger({ appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t1', peerKey: 'cli_p', messageId: 'om_2', policy: confirm1, payload: { id: 2 }, now: t0 + 10 });
    if (c1.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId('cli_b4', 'oc_b4', 'om_t1', 'cli_p', c1.nonce, 'om_card_b4_1');
    store.resolveConfirmAction({
      appId: 'cli_b4', chatId: 'oc_b4', topicKey: 'om_t1', peerKey: 'cli_p', nonce: c1.nonce,
      action: 'continue', cardMessageId: 'om_card_b4_1', currentPolicyMaxRounds: 1, now: t0 + 15,
    });
    // Switching to pause(1) immediately pauses instead of allowing old budget=2!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t1', peerKey: 'cli_p',
      messageId: 'om_2_pause', policy: pause1, now: t0 + 20,
    })).toMatchObject({ decision: 'pause', completedRounds: 1, budgetRounds: 1 });

    // 2) Continue (+1) at maxRounds=1 -> raise maxRounds to 5 -> runs up to 5 without prematurely prompting at 2!
    store.evaluateInboundBotTrigger({ appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t2', peerKey: 'cli_p', messageId: 'om_r_1', policy: confirm1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_b4', triggerMessageId: 'om_r_1', replyMessageId: 'om_rr_1', now: t0 + 5 });
    const c2 = store.evaluateInboundBotTrigger({ appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t2', peerKey: 'cli_p', messageId: 'om_r_2', policy: confirm1, payload: { id: 2 }, now: t0 + 10 });
    if (c2.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId('cli_b4', 'oc_b4', 'om_t2', 'cli_p', c2.nonce, 'om_card_b4_2');
    store.resolveConfirmAction({
      appId: 'cli_b4', chatId: 'oc_b4', topicKey: 'om_t2', peerKey: 'cli_p', nonce: c2.nonce,
      action: 'continue', cardMessageId: 'om_card_b4_2', currentPolicyMaxRounds: 1, now: t0 + 15,
    });
    for (let i = 2; i <= 5; i++) {
      expect(store.evaluateInboundBotTrigger({
        appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t2', peerKey: 'cli_p',
        messageId: `om_r_run_${i}`, policy: confirm5, now: t0 + 20 + i * 2,
      })).toMatchObject({ decision: 'allow', reason: 'within_budget', budgetRounds: 5 });
      store.recordEffectiveReply({ appId: 'cli_b4', triggerMessageId: `om_r_run_${i}`, replyMessageId: `om_rr_run_${i}`, now: t0 + 21 + i * 2 });
    }
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t2', peerKey: 'cli_p',
      messageId: 'om_r_6', policy: confirm5, payload: { id: 6 }, now: t0 + 100,
    })).toMatchObject({ decision: 'confirm_new', completedRounds: 5, budgetRounds: 5, continueStep: 5 });

    // 3) Continue (+10) at maxRounds=10 (budget=20) -> lower maxRounds to 2 -> immediately requires confirmation,
    //    preserves completedRounds=10, and clicking Continue (+2) grants 10+2=12 (NOT 20+2=22!), and deferred drain matches!
    for (let i = 1; i <= 10; i++) {
      store.evaluateInboundBotTrigger({ appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t3', peerKey: 'cli_p', messageId: `om_l_${i}`, policy: confirm10, now: t0 + i * 2 });
      store.recordEffectiveReply({ appId: 'cli_b4', triggerMessageId: `om_l_${i}`, replyMessageId: `om_lr_${i}`, now: t0 + i * 2 + 1 });
    }
    const c10 = store.evaluateInboundBotTrigger({ appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t3', peerKey: 'cli_p', messageId: 'om_l_11', policy: confirm10, payload: { id: 11 }, now: t0 + 50 });
    if (c10.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId('cli_b4', 'oc_b4', 'om_t3', 'cli_p', c10.nonce, 'om_card_b4_3');
    store.resolveConfirmAction({
      appId: 'cli_b4', chatId: 'oc_b4', topicKey: 'om_t3', peerKey: 'cli_p', nonce: c10.nonce,
      action: 'continue', cardMessageId: 'om_card_b4_3', currentPolicyMaxRounds: 10, now: t0 + 55,
    });
    expect(store.inspectBucket('cli_b4', 'oc_b4', 'om_t3', 'cli_p')).toMatchObject({ completedRounds: 10, budgetRounds: 20, budgetPolicyMaxRounds: 10 });

    // Lower maxRounds from 10 -> 2: next trigger immediately hits confirm_new at 10/2 (completedRounds NOT erased!)
    const cLowered = store.evaluateInboundBotTrigger({
      appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t3', peerKey: 'cli_p',
      messageId: 'om_l_after_lower', policy: confirm2, payload: { id: 'after_lower' }, now: t0 + 60,
    });
    expect(cLowered).toMatchObject({ decision: 'confirm_new', completedRounds: 10, budgetRounds: 2, continueStep: 2 });
    if (cLowered.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_b4', 'oc_b4', 'om_t3', 'cli_p', cLowered.nonce, 'om_card_b4_3b');
    const resLowered = store.resolveConfirmAction({
      appId: 'cli_b4', chatId: 'oc_b4', topicKey: 'om_t3', peerKey: 'cli_p', nonce: cLowered.nonce,
      action: 'continue', cardMessageId: 'om_card_b4_3b', currentPolicyMaxRounds: 2, now: t0 + 65,
    });
    expect(resLowered).toMatchObject({ ok: true, action: 'continue', completedRounds: 10, newBudget: 12, continueStep: 2 });
    // Rounds 11 and 12 run cleanly under confirm2; round 13 prompts at 12/12!
    for (const mid of ['om_l_11b', 'om_l_12b']) {
      expect(store.evaluateInboundBotTrigger({ appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t3', peerKey: 'cli_p', messageId: mid, policy: confirm2, now: t0 + 70 })).toMatchObject({ decision: 'allow', budgetRounds: 12 });
      store.recordEffectiveReply({ appId: 'cli_b4', triggerMessageId: mid, replyMessageId: `rep_${mid}`, now: t0 + 75 });
    }
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_b4', chatId: 'oc_b4', rootId: 'om_t3', peerKey: 'cli_p',
      messageId: 'om_l_13b', policy: confirm2, payload: { id: 13 }, now: t0 + 80,
    })).toMatchObject({ decision: 'confirm_new', completedRounds: 12, budgetRounds: 12 });
  });

  it('Review 6521356813 Item 5 (store & identity): never merges unidentified senders into shared unknown bucket, rejects forged/display-name keys, and isolates verified IDs & conflicts', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 38_000_000;

    // 1) Missing, empty, spoofed, or self-app_id sender IDs resolve to unidentified (peerKey: null), NEVER 'unknown'!
    expect(resolveBotRoundPeerIdentity({ larkAppId: 'cli_r5', dataDir: tmpDir, persistLink: true }))
      .toEqual({ peerKey: null, unidentified: true });
    expect(resolveBotRoundPeerIdentity({ larkAppId: 'cli_r5', senderOpenId: 'HelperBot', senderAppId: 'cli_r5', dataDir: tmpDir, persistLink: true }))
      .toEqual({ peerKey: null, unidentified: true });

    // 2) Store directly rejects literal 'unknown', empty, and display-name peerKeys without creating any bucket!
    for (const badKey of ['unknown', '', 'HelperBot', 'bot_spoofed']) {
      expect(store.evaluateInboundBotTrigger({
        appId: 'cli_r5', chatId: 'oc_r5', rootId: 'om_t5', peerKey: badKey,
        messageId: `om_bad_${badKey || 'empty'}`, policy: p1, payload: { bad: 1 }, now: t0,
      })).toEqual({
        decision: 'reject_unidentified',
        reason: 'unidentified_sender',
        topicKey: 'om_t5',
        completedRounds: 0,
      });
    }
    expect(store.inspectBucket('cli_r5', 'oc_r5', 'om_t5', 'unknown')).toBeUndefined();

    // 3) Contradicting app_id vs verified sibling union_id:
    //    - without open_id -> fails closed (peerKey: null, conflict: true)
    //    - with open_id -> isolated strictly to open_id (conflict: true, no merge!)
    registerBot({ name: 'UnionPeer5', larkAppId: 'cli_union_5', larkAppSecret: 'sec', cliId: 'claude-code', allowedUsers: ['ou_admin'] });
    recordBotUnionId(tmpDir, 'cli_union_5', 'on_union_5');
    expect(resolveBotRoundPeerIdentity({
      larkAppId: 'cli_r5', senderAppId: 'cli_other_5', senderUnionId: 'on_union_5', dataDir: tmpDir, persistLink: true,
    })).toEqual({ peerKey: null, unidentified: true, conflict: true });
    expect(resolveBotRoundPeerIdentity({
      larkAppId: 'cli_r5', senderOpenId: 'ou_iso_5', senderAppId: 'cli_other_5', senderUnionId: 'on_union_5', dataDir: tmpDir, persistLink: true,
    })).toEqual({ peerKey: 'ou_iso_5', conflict: true });

    // 4) Verified on_* external union_id stays isolated per sender, chat, and topic!
    const idExt1 = resolveBotRoundPeerIdentity({ larkAppId: 'cli_r5', senderUnionId: 'on_ext_a', dataDir: tmpDir, persistLink: true });
    const idExt2 = resolveBotRoundPeerIdentity({ larkAppId: 'cli_r5', senderUnionId: 'on_ext_b', dataDir: tmpDir, persistLink: true });
    expect(idExt1).toEqual({ peerKey: 'on_ext_a' });
    expect(idExt2).toEqual({ peerKey: 'on_ext_b' });
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_r5', chatId: 'oc_r5', rootId: 'om_t5', peerKey: idExt1.peerKey!, messageId: 'om_ea1', policy: p1, now: t0 }).decision).toBe('allow');
    store.recordEffectiveReply({ appId: 'cli_r5', triggerMessageId: 'om_ea1', replyMessageId: 'om_ear1', now: t0 + 5 });
    // Distinct verified sender in same topic still starts at 0 rounds!
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_r5', chatId: 'oc_r5', rootId: 'om_t5', peerKey: idExt2.peerKey!, messageId: 'om_eb1', policy: p1, now: t0 + 10 })).toMatchObject({ decision: 'allow', completedRounds: 0 });
  });

  it('Review 6521950345 Item 1 (store): invalidates already-leased replays at final admission across same-ms local & paired resets, unlimited switches, and restarts without consuming new-cycle budget', () => {
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const t0 = 40_000_000;

    // 1) Local same-millisecond reset AFTER leaseApprovedHeldMessages and BEFORE final admission
    store.evaluateInboundBotTrigger({ appId: 'cli_i1_a', chatId: 'oc_i1', rootId: 'om_t1', peerKey: 'cli_i1_b', peerAppId: 'cli_i1_b', messageId: 'om_r1', policy: p1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_i1_a', triggerMessageId: 'om_r1', replyMessageId: 'om_rep1', now: t0 + 1 });
    const h2 = store.evaluateInboundBotTrigger({
      appId: 'cli_i1_a', chatId: 'oc_i1', rootId: 'om_t1', peerKey: 'cli_i1_b', peerAppId: 'cli_i1_b',
      messageId: 'om_r2_held', policy: p1, payload: { message: { message_id: 'om_r2_held' } }, now: t0 + 2,
    });
    expect(h2.decision).toBe('confirm_new');
    if (h2.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId('cli_i1_a', 'oc_i1', h2.topicKey, h2.peerKey, h2.nonce, 'om_card_i1');
    expect(store.resolveConfirmAction({
      appId: 'cli_i1_a', chatId: 'oc_i1', topicKey: h2.topicKey, peerKey: h2.peerKey, nonce: h2.nonce,
      action: 'continue', cardMessageId: 'om_card_i1', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1,
      operatorUnionId: 'on_admin', now: t0 + 2,
    }).ok).toBe(true);

    // Lease approved row (same ms t0 + 2)
    const leased = store.leaseApprovedHeldMessages('cli_i1_a', h2.nonce, { now: t0 + 2, limit: 1 });
    expect(leased).toHaveLength(1);
    expect(leased[0]!.messageId).toBe('om_r2_held');

    // Authorized human intervenes in the EXACT SAME millisecond (t0 + 2) AFTER lease!
    store.resetTopicOnHumanMessage({ appId: 'cli_i1_a', chatId: 'oc_i1', rootId: 'om_t1', humanUnionId: 'on_admin', now: t0 + 2 });

    // Simulate process restart (close & reopen SQLite) before final admission runs!
    store.close();
    store = BotRoundGuardStore.open(tmpDir);

    // Final admission MUST reject stale replay in BOTH confirm AND unlimited modes with ZERO budget consumption!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_i1_a', chatId: 'oc_i1', rootId: 'om_t1', peerKey: 'cli_i1_b', peerAppId: 'cli_i1_b',
      messageId: 'om_r2_held', policy: p1, now: t0 + 2,
    })).toMatchObject({ decision: 'drop_stale_replay', reason: 'human_reset' });
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_i1_a', chatId: 'oc_i1', rootId: 'om_t1', peerKey: 'cli_i1_b', peerAppId: 'cli_i1_b',
      messageId: 'om_r2_held', policy: unlimited, now: t0 + 2,
    })).toMatchObject({ decision: 'drop_stale_replay', reason: 'human_reset' });
    expect(store.countInFlightTurns('cli_i1_a', 'oc_i1', 'om_t1', 'cli_i1_b')).toBe(0);

    // New-cycle fresh message after reset runs cleanly as Round 1!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_i1_a', chatId: 'oc_i1', rootId: 'om_t1', peerKey: 'cli_i1_b', peerAppId: 'cli_i1_b',
      messageId: 'om_new_cycle_1', policy: p1, now: t0 + 2,
    })).toMatchObject({ decision: 'allow', reason: 'within_budget', completedRounds: 0, budgetRounds: 1 });

    // 2) Co-hosted pair BOTH sides: human resets on B while A's approved replay is between lease & admission,
    //    AND unauthorized human on B is rejected by A's isPairResetAuthorized so A's replay STILL succeeds!
    store.evaluateInboundBotTrigger({ appId: 'cli_pair_a', chatId: 'oc_pair', rootId: 'om_tp', peerKey: 'cli_pair_b', peerAppId: 'cli_pair_b', messageId: 'om_pa1', policy: p1, now: t0 + 10 });
    store.recordEffectiveReply({ appId: 'cli_pair_a', triggerMessageId: 'om_pa1', replyMessageId: 'om_par1', now: t0 + 11 });
    const hPairA = store.evaluateInboundBotTrigger({
      appId: 'cli_pair_a', chatId: 'oc_pair', rootId: 'om_tp', peerKey: 'cli_pair_b', peerAppId: 'cli_pair_b',
      messageId: 'om_pa2_held', policy: p1, payload: { id: 'pa2' }, now: t0 + 12,
    });
    if (hPairA.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId('cli_pair_a', 'oc_pair', hPairA.topicKey, hPairA.peerKey, hPairA.nonce, 'om_card_pa');
    store.resolveConfirmAction({
      appId: 'cli_pair_a', chatId: 'oc_pair', topicKey: hPairA.topicKey, peerKey: hPairA.peerKey, nonce: hPairA.nonce,
      action: 'continue', cardMessageId: 'om_card_pa', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1,
      operatorUnionId: 'on_admin', now: t0 + 12,
    });
    const leasedPair = store.leaseApprovedHeldMessages('cli_pair_a', hPairA.nonce, { now: t0 + 12, limit: 1 });
    expect(leasedPair).toHaveLength(1);

    // Unauthorized guest speaks on B -> A rejects pair reset -> A's replay STILL allowed!
    store.resetTopicOnHumanMessage({ appId: 'cli_pair_b', chatId: 'oc_pair', rootId: 'om_tp', humanUnionId: 'on_guest_unauth', now: t0 + 12 });
    expect(store.isHeldMessageInvalidatedByHumanReset({
      appId: 'cli_pair_a', messageId: 'om_pa2_held', chatId: 'oc_pair', peerAppId: 'cli_pair_b',
      isPairResetAuthorized: r => r.humanUnionId === 'on_admin', now: t0 + 12,
    })).toBe(false);

    // Authorized admin speaks on B (same ms t0 + 12) -> A drops stale replay & applies pair reset!
    store.resetTopicOnHumanMessage({ appId: 'cli_pair_b', chatId: 'oc_pair', rootId: 'om_tp', humanUnionId: 'on_admin', now: t0 + 12 });
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_pair_a', chatId: 'oc_pair', rootId: 'om_tp', peerKey: 'cli_pair_b', peerAppId: 'cli_pair_b',
      messageId: 'om_pa2_held', policy: p1, isPairResetAuthorized: r => r.humanUnionId === 'on_admin', now: t0 + 12,
    })).toMatchObject({ decision: 'drop_stale_replay', reason: 'human_reset' });
    expect(store.inspectBucket('cli_pair_a', 'oc_pair', 'om_tp', 'cli_pair_b')?.completedRounds).toBe(0);
    expect(store.countInFlightTurns('cli_pair_a', 'oc_pair', 'om_tp', 'cli_pair_b')).toBe(0);

    // 3) Pre-dispatch race fence: replay admitted, then human resets right before dispatch -> recheck releases slot and returns false!
    store.evaluateInboundBotTrigger({ appId: 'cli_race', chatId: 'oc_race', rootId: 'om_tr', peerKey: 'cli_p', messageId: 'om_rc1', policy: p1, now: t0 + 20 });
    store.recordEffectiveReply({ appId: 'cli_race', triggerMessageId: 'om_rc1', replyMessageId: 'om_rcr1', now: t0 + 21 });
    const hRace = store.evaluateInboundBotTrigger({
      appId: 'cli_race', chatId: 'oc_race', rootId: 'om_tr', peerKey: 'cli_p',
      messageId: 'om_rc2_held', policy: p1, payload: { id: 'rc2' }, now: t0 + 22,
    });
    if (hRace.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId('cli_race', 'oc_race', hRace.topicKey, hRace.peerKey, hRace.nonce, 'om_card_rc');
    store.resolveConfirmAction({
      appId: 'cli_race', chatId: 'oc_race', topicKey: hRace.topicKey, peerKey: hRace.peerKey, nonce: hRace.nonce,
      action: 'continue', cardMessageId: 'om_card_rc', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1,
      operatorUnionId: 'on_admin', now: t0 + 22,
    });
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_race', chatId: 'oc_race', rootId: 'om_tr', peerKey: 'cli_p',
      messageId: 'om_rc2_held', policy: p1, now: t0 + 23,
    }).decision).toBe('allow');
    expect(store.recheckAdmittedTurnBeforeDispatch({ appId: 'cli_race', triggerMessageId: 'om_rc2_held', now: t0 + 23 })).toBe(true);
    // Human intervenes right before handler dispatch -> recheck returns false and releases in_flight slot!
    store.resetTopicOnHumanMessage({ appId: 'cli_race', chatId: 'oc_race', rootId: 'om_tr', humanUnionId: 'on_admin', now: t0 + 23 });
    expect(store.recheckAdmittedTurnBeforeDispatch({ appId: 'cli_race', triggerMessageId: 'om_rc2_held', now: t0 + 23 })).toBe(false);
    expect(store.countInFlightTurns('cli_race', 'oc_race', 'om_tr', 'cli_p')).toBe(0);
  });

  it('Review 6521950345 Item 2 (store): historical ingress-gap backfill never deletes live deferred/pending rows or mis-pauses live topic while preserving within-budget & exempt history', () => {
    const confirm1 = { mode: 'confirm' as const, maxRounds: 1 };
    const pause1 = { mode: 'pause' as const, maxRounds: 1 };
    const confirm2 = { mode: 'confirm' as const, maxRounds: 2 };
    const t0 = 41_000_000;

    // 1) Confirm path: M1 in-flight -> M2, M2b live deferred -> M1 completes -> historical M3 arrives!
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_h2c', chatId: 'oc_h2', rootId: 'om_tc', peerKey: 'cli_p', messageId: 'om_c_m1', policy: confirm1, now: t0 }).decision).toBe('allow');
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_h2c', chatId: 'oc_h2', rootId: 'om_tc', peerKey: 'cli_p', messageId: 'om_c_m2', policy: confirm1, payload: { id: 'm2' }, now: t0 + 1 }).decision).toBe('defer_in_flight');
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_h2c', chatId: 'oc_h2', rootId: 'om_tc', peerKey: 'cli_p', messageId: 'om_c_m2b', policy: confirm1, payload: { id: 'm2b' }, now: t0 + 2 }).decision).toBe('defer_in_flight');
    // Also historical arrival while M1 is STILL in-flight must NOT pollute deferred queue
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_h2c', chatId: 'oc_h2', rootId: 'om_tc', peerKey: 'cli_p',
      messageId: 'om_c_m3_early', policy: confirm1, payload: { id: 'm3_early' }, historicalBackfill: true, now: t0 + 3,
    })).toMatchObject({ decision: 'ingress_gap_suppressed', reason: 'in_flight_budget_reserved' });
    expect(store.countHeldMessages('cli_h2c', 'deferred:om_tc:cli_p')).toBe(2);

    // M1 completes -> completedRounds=1, live M2/M2b still deferred!
    store.recordEffectiveReply({ appId: 'cli_h2c', triggerMessageId: 'om_c_m1', replyMessageId: 'om_c_rep1', now: t0 + 4 });
    // Historical M3 arrives BEFORE drain -> MUST suppress read-only without deleting M2/M2b or setting pendingNonce!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_h2c', chatId: 'oc_h2', rootId: 'om_tc', peerKey: 'cli_p',
      messageId: 'om_c_m3_hist', policy: confirm1, payload: { id: 'm3_hist' }, historicalBackfill: true, now: t0 + 5,
    })).toMatchObject({ decision: 'ingress_gap_suppressed', reason: 'confirm_limit_reached' });
    expect(store.countHeldMessages('cli_h2c', 'deferred:om_tc:cli_p')).toBe(2);
    expect(store.inspectBucket('cli_h2c', 'oc_h2', 'om_tc', 'cli_p')?.pendingNonce).toBeNull();

    // Restart SQLite & verify live deferred queue survives intact -> live M4 creates confirm card targeting M2 with exact FIFO [M2, M2b, M4]!
    store.close();
    store = BotRoundGuardStore.open(tmpDir);
    const liveM4 = store.evaluateInboundBotTrigger({
      appId: 'cli_h2c', chatId: 'oc_h2', rootId: 'om_tc', peerKey: 'cli_p',
      messageId: 'om_c_m4_live', policy: confirm1, payload: { id: 'm4_live' }, now: t0 + 6,
    });
    expect(liveM4).toMatchObject({ decision: 'confirm_new', targetMessageId: 'om_c_m2', heldCount: 3 });
    if (liveM4.decision !== 'confirm_new') return;
    // Another historical M5 arriving while live card is open MUST NOT touch live card or held queue!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_h2c', chatId: 'oc_h2', rootId: 'om_tc', peerKey: 'cli_p',
      messageId: 'om_c_m5_hist', policy: confirm1, payload: { id: 'm5_hist' }, historicalBackfill: true, now: t0 + 7,
    })).toMatchObject({ decision: 'ingress_gap_suppressed', reason: 'confirm_limit_reached' });
    expect(store.countHeldMessages('cli_h2c', liveM4.nonce)).toBe(3);

    // Clicking Exempt approves exact FIFO [M2, M2b, M4] (zero loss, zero M3/M5!)
    store.attachPendingCardMessageId('cli_h2c', 'oc_h2', 'om_tc', 'cli_p', liveM4.nonce, 'om_card_h2c');
    store.resolveConfirmAction({
      appId: 'cli_h2c', chatId: 'oc_h2', topicKey: 'om_tc', peerKey: 'cli_p', nonce: liveM4.nonce,
      action: 'exempt', cardMessageId: 'om_card_h2c', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1, now: t0 + 8,
    });
    const leasedAll = store.leaseApprovedHeldMessages('cli_h2c', liveM4.nonce, { now: t0 + 9, limit: 10 });
    expect(leasedAll.map(r => r.messageId)).toEqual(['om_c_m2', 'om_c_m2b', 'om_c_m4_live']);

    // Exempt topic STILL admits historical ingress-gap recovery!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_h2c', chatId: 'oc_h2', rootId: 'om_tc', peerKey: 'cli_p',
      messageId: 'om_c_hist_exempt', policy: confirm1, historicalBackfill: true, now: t0 + 10,
    })).toMatchObject({ decision: 'allow', reason: 'exempt' });

    // 2) Pause path: M1 in-flight -> M2 live deferred -> M1 completes -> historical M3 arrives!
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_h2p', chatId: 'oc_h2', rootId: 'om_tp', peerKey: 'cli_p', messageId: 'om_p_m1', policy: pause1, now: t0 }).decision).toBe('allow');
    expect(store.evaluateInboundBotTrigger({ appId: 'cli_h2p', chatId: 'oc_h2', rootId: 'om_tp', peerKey: 'cli_p', messageId: 'om_p_m2', policy: pause1, payload: { id: 'pm2' }, now: t0 + 1 }).decision).toBe('defer_in_flight');
    store.recordEffectiveReply({ appId: 'cli_h2p', triggerMessageId: 'om_p_m1', replyMessageId: 'om_p_rep1', now: t0 + 2 });
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_h2p', chatId: 'oc_h2', rootId: 'om_tp', peerKey: 'cli_p',
      messageId: 'om_p_m3_hist', policy: pause1, payload: { id: 'pm3' }, historicalBackfill: true, now: t0 + 3,
    })).toMatchObject({ decision: 'ingress_gap_suppressed', reason: 'pause_limit_reached' });
    // Live topic MUST NOT be paused and M2 MUST remain intact!
    expect(store.inspectBucket('cli_h2p', 'oc_h2', 'om_tp', 'cli_p')?.stoppedUntilHuman).toBe(false);
    expect(store.countHeldMessages('cli_h2p', 'deferred:om_tp:cli_p')).toBe(1);
    // Promoting deferred live M2 cleanly pauses and targets live M2 (NOT historical M3)!
    const promotedPause = store.promoteDeferredInFlight({
      appId: 'cli_h2p', chatId: 'oc_h2', topicKey: 'om_tp', peerKey: 'cli_p', policy: pause1, now: t0 + 4,
    });
    expect(promotedPause).toMatchObject({ kind: 'pause_notice', targetMessageId: 'om_p_m2' });

    // 3) Within-budget historical recovery still allowed when no live waiting rows exist!
    expect(store.evaluateInboundBotTrigger({
      appId: 'cli_h2w', chatId: 'oc_h2', rootId: 'om_tw', peerKey: 'cli_p',
      messageId: 'om_w_hist_1', policy: confirm2, historicalBackfill: true, now: t0 + 20,
    })).toMatchObject({ decision: 'allow', reason: 'within_budget', completedRounds: 0, budgetRounds: 2 });
  });

  it('Review 6521922156 Item 3 (store & copy): deduplicates standalone rejection notices across retries/restarts, releases on transient failure, resets on human speech, and emits mention-free content-free notices in zh & en', () => {
    const t0 = 42_000_000;

    // 1) Copy security & clarity checks across ALL 3 reasons and BOTH locales
    for (const locale of ['zh', 'en'] as const) {
      for (const reason of [
        'bot_round_confirm_queue_full',
        'bot_round_in_flight_queue_full',
        'bot_round_payload_too_large',
      ] as const) {
        const text = buildBotRoundRejectedNoticeText({ reason, maxHeld: 5, maxPayloadKiB: 64, locale });
        expect(text.length).toBeGreaterThan(20);
        // Zero mentions / @ triggers (prevents recursive bot wake)
        expect(text).not.toContain('<at');
        expect(text).not.toContain('@');
        if (reason === 'bot_round_payload_too_large') {
          expect(text).toContain('64');
        } else {
          expect(text).toContain('5');
        }
      }
    }

    // 2) Durable claim -> release on error -> reclaim -> markSent -> dedup across restart -> cleared on human reset
    const c1 = store.claimStandaloneRejectNotice({
      appId: 'cli_n3', chatId: 'oc_n3', topicKey: 'om_tn3', peerKey: 'cli_p',
      noticeKey: 'confirm_queue_full:nonce_1', now: t0,
    });
    expect(c1.claimed).toBe(true);
    if (!c1.claimed) return;
    // Duplicate concurrent claim while sending -> blocked
    expect(store.claimStandaloneRejectNotice({
      appId: 'cli_n3', chatId: 'oc_n3', topicKey: 'om_tn3', peerKey: 'cli_p',
      noticeKey: 'confirm_queue_full:nonce_1', now: t0 + 1,
    })).toEqual({ claimed: false });
    // Transient Feishu failure -> release claim -> retry succeeds!
    expect(store.releaseStandaloneRejectNoticeClaim({
      appId: 'cli_n3', chatId: 'oc_n3', topicKey: 'om_tn3', peerKey: 'cli_p',
      noticeKey: 'confirm_queue_full:nonce_1', token: c1.token,
    })).toBe(true);
    const c2 = store.claimStandaloneRejectNotice({
      appId: 'cli_n3', chatId: 'oc_n3', topicKey: 'om_tn3', peerKey: 'cli_p',
      noticeKey: 'confirm_queue_full:nonce_1', now: t0 + 2,
    });
    expect(c2.claimed).toBe(true);
    if (!c2.claimed) return;
    expect(store.markStandaloneRejectNoticeSent({
      appId: 'cli_n3', chatId: 'oc_n3', topicKey: 'om_tn3', peerKey: 'cli_p',
      noticeKey: 'confirm_queue_full:nonce_1', token: c2.token, now: t0 + 3,
    })).toBe(true);

    // Close & reopen SQLite -> duplicate claim STILL blocked!
    store.close();
    store = BotRoundGuardStore.open(tmpDir);
    expect(store.claimStandaloneRejectNotice({
      appId: 'cli_n3', chatId: 'oc_n3', topicKey: 'om_tn3', peerKey: 'cli_p',
      noticeKey: 'confirm_queue_full:nonce_1', now: t0 + 10,
    })).toEqual({ claimed: false });

    // Human speaks in topic -> resets notice dedup so a fresh cycle can notify again!
    store.resetTopicOnHumanMessage({ appId: 'cli_n3', chatId: 'oc_n3', rootId: 'om_tn3', humanUnionId: 'on_admin', now: t0 + 20 });
    expect(store.claimStandaloneRejectNotice({
      appId: 'cli_n3', chatId: 'oc_n3', topicKey: 'om_tn3', peerKey: 'cli_p',
      noticeKey: 'confirm_queue_full:nonce_1', now: t0 + 21,
    }).claimed).toBe(true);
  });

  it('Review 6525994533 Item 1 (store & recovery): fail-closes standalone replay ACK on retry, unknown/void, or thrown outcomes while distinguishing admitted vs deterministic invalidation and concurrent recovery', async () => {
    expect(normalizeBotRoundReplayOutcome(undefined)).toEqual({ kind: 'retry', reason: 'replay_outcome_unknown' });
    expect(normalizeBotRoundReplayOutcome(null)).toEqual({ kind: 'retry', reason: 'replay_outcome_unknown' });
    expect(normalizeBotRoundReplayOutcome({ kind: 'unexpected' })).toEqual({ kind: 'retry', reason: 'replay_outcome_unknown' });
    expect(normalizeBotRoundReplayOutcome({ kind: 'retry', reason: 'bot_round_storage_unavailable' })).toEqual({ kind: 'retry', reason: 'bot_round_storage_unavailable' });
    expect(normalizeBotRoundReplayOutcome({ kind: 'invalidated', reason: 'bot_round_stale_after_human_reset' })).toEqual({ kind: 'invalidated', reason: 'bot_round_stale_after_human_reset' });
    expect(normalizeBotRoundReplayOutcome({ kind: 'admitted' })).toEqual({ kind: 'admitted' });

    const appId = 'cli_r6525_u1';
    registerBot({
      name: appId,
      larkAppId: appId,
      larkAppSecret: 'sec',
      allowedUsers: ['ou_admin'],
      groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
    } as any);

    const t0 = Date.now();
    const chat = 'oc_u1';
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };
    const seedApproved = (rootId: string, prefix: string) => {
      store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId, peerKey: 'cli_peer', peerAppId: 'cli_peer', messageId: `${prefix}_1`, policy: p1, now: t0 });
      store.recordEffectiveReply({ appId, triggerMessageId: `${prefix}_1`, replyMessageId: `${prefix}_r1`, now: t0 + 1 });
      const payload = {
        sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer', app_id: 'cli_peer' } },
        message: { message_id: `${prefix}_2`, chat_id: chat, chat_type: 'group', root_id: rootId },
      };
      const ev = store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId, peerKey: 'cli_peer', peerAppId: 'cli_peer', messageId: `${prefix}_2`, policy: p1, payload, now: t0 + 2 });
      if (ev.decision !== 'confirm_new') throw new Error(`expected confirm_new, got ${ev.decision}`);
      store.attachPendingCardMessageId(appId, chat, ev.topicKey, ev.peerKey, ev.nonce, `${prefix}_card`);
      store.resolveConfirmAction({
        appId, chatId: chat, topicKey: ev.topicKey, peerKey: ev.peerKey, nonce: ev.nonce,
        action: 'continue', cardMessageId: `${prefix}_card`, currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1,
        operatorUnionId: 'on_admin', now: t0 + 3,
      });
      return { nonce: ev.nonce, messageId: `${prefix}_2` };
    };

    // 1) Unknown (`undefined`), explicit `{ kind: 'retry' }`, and thrown error ALL retain row (`held=1, replayed=0, failed=1`)!
    const s1 = seedApproved('om_u1_t1', 'om_u1_a');
    for (const outcomeCase of ['void', 'retry', 'throw'] as const) {
      const rec = await recoverApprovedBotRoundHeldMessages({
        appId, dataDir: tmpDir, nonce: s1.nonce, store, now: t0 + 10,
        isReady: () => true, suppressOnlineRetrySchedule: true,
        replayMessageEvent: async () => {
          if (outcomeCase === 'throw') throw new Error('simulated_transient_error');
          if (outcomeCase === 'retry') return { kind: 'retry', reason: 'bot_round_storage_unavailable' };
          return undefined;
        },
      });
      expect(rec).toEqual({ ready: true, claimed: 1, replayed: 0, failed: 1 });
      expect(store.countHeldMessages(appId, s1.nonce)).toBe(1);
    }

    // 2) Concurrent recovery once healed: strictly ONE dispatch & ACK (`replayed=1, held=0`)!
    let dispatches = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(r => { releaseFirst = r; });
    const pFirst = recoverApprovedBotRoundHeldMessages({
      appId, dataDir: tmpDir, nonce: s1.nonce, store, now: t0 + 20,
      isReady: () => true, suppressOnlineRetrySchedule: true,
      replayMessageEvent: async () => {
        dispatches += 1;
        await firstGate;
        return { kind: 'admitted' };
      },
    });
    const pConcurrent = recoverApprovedBotRoundHeldMessages({
      appId, dataDir: tmpDir, nonce: s1.nonce, store, now: t0 + 20,
      isReady: () => true, suppressOnlineRetrySchedule: true,
      replayMessageEvent: async () => {
        dispatches += 1;
        return { kind: 'admitted' };
      },
    });
    expect(await pConcurrent).toEqual({ ready: true, claimed: 0, replayed: 0, failed: 0 });
    releaseFirst();
    expect(await pFirst).toEqual({ ready: true, claimed: 1, replayed: 1, failed: 0 });
    expect(dispatches).toBe(1);
    expect(store.countHeldMessages(appId, s1.nonce)).toBe(0);

    // 3) Deterministic invalidation ACKs row cleanly WITHOUT counting as replayed (`replayed=0, failed=0, held=0`)!
    const s2 = seedApproved('om_u1_t2', 'om_u1_b');
    const recInv = await recoverApprovedBotRoundHeldMessages({
      appId, dataDir: tmpDir, nonce: s2.nonce, store, now: t0 + 30,
      isReady: () => true, suppressOnlineRetrySchedule: true,
      replayMessageEvent: async () => ({ kind: 'invalidated', reason: 'bot_round_stale_after_human_reset' }),
    });
    expect(recInv).toEqual({ ready: true, claimed: 1, replayed: 0, failed: 0 });
    expect(store.countHeldMessages(appId, s2.nonce)).toBe(0);

    // 4) Expired row (>24h TTL) is purged without invoking replay callback!
    const s3 = seedApproved('om_u1_t3', 'om_u1_c');
    let expiredCalls = 0;
    const recExp = await recoverApprovedBotRoundHeldMessages({
      appId, dataDir: tmpDir, nonce: s3.nonce, store, now: t0 + BOT_ROUND_PENDING_TTL_MS + 100,
      isReady: () => true, suppressOnlineRetrySchedule: true,
      replayMessageEvent: async () => { expiredCalls += 1; return { kind: 'admitted' }; },
    });
    expect(recExp).toEqual({ ready: true, claimed: 0, replayed: 0, failed: 0 });
    expect(expiredCalls).toBe(0);
    expect(store.countHeldMessages(appId, s3.nonce)).toBe(0);
  });

  it('Review 6525994533 Item 2 (store): surfaces explicit confirmation card for under-budget confirm_overflow once idle without new traffic, preserving FIFO, remaining limit, no budget inflation, and cross-topic isolation', () => {
    const t0 = 42_000_000;
    const appId = 'cli_r6525_u2';
    const chat = 'oc_u2';
    const topic = 'om_u2_t1';
    const siblingTopic = 'om_u2_t_other';
    const p2 = { mode: 'confirm' as const, maxRounds: 2 };

    // Reach initial 2/2 limit
    for (let i = 1; i <= 2; i++) {
      store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: topic, peerKey: 'cli_p', messageId: `om_u2_r${i}`, policy: p2, now: t0 + i * 2 });
      store.recordEffectiveReply({ appId, triggerMessageId: `om_u2_r${i}`, replyMessageId: `om_u2_rep${i}`, now: t0 + i * 2 + 1 });
    }
    // Sibling topic active turn (isolation control)
    store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: siblingTopic, peerKey: 'cli_p', messageId: 'om_sib_1', policy: p2, now: t0 + 10 });

    // Hold 4 messages [M3, M4, M5, M6] on Card #1
    const c1 = store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: topic, peerKey: 'cli_p', messageId: 'om_m3', policy: p2, payload: { id: 3 }, now: t0 + 20 });
    if (c1.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId(appId, chat, topic, 'cli_p', c1.nonce, 'om_card_u2_1');
    for (const id of ['om_m4', 'om_m5', 'om_m6']) {
      store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: topic, peerKey: 'cli_p', messageId: id, policy: p2, payload: { id }, now: t0 + 21 });
    }

    // Click Continue (+2): approves M3, M4; preserves M5, M6 in confirm_overflow; budget becomes 4
    const res1 = store.resolveConfirmAction({
      appId, chatId: chat, topicKey: topic, peerKey: 'cli_p', nonce: c1.nonce,
      action: 'continue', cardMessageId: 'om_card_u2_1', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 2,
      operatorUnionId: 'on_admin', now: t0 + 30,
    });
    expect(res1).toMatchObject({ ok: true, newBudget: 4, localHeldCount: 2, localOverflowCount: 2 });

    // While M3 & M4 are still `approved=1` (pending replay), promote MUST stay `still_waiting` (no premature card, no auto-replay!)
    expect(store.promoteDeferredInFlight({ appId, chatId: chat, topicKey: topic, peerKey: 'cli_p', policy: p2, now: t0 + 31 })).toEqual({ kind: 'still_waiting' });

    // Lease, admit, and ACK M3 & M4
    const leased = store.leaseApprovedHeldMessages(appId, c1.nonce, { now: t0 + 32 });
    expect(leased.map(r => r.messageId)).toEqual(['om_m3', 'om_m4']);
    for (const item of leased) {
      expect(store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: topic, peerKey: 'cli_p', messageId: item.messageId, policy: p2, now: t0 + 33 }).decision).toBe('allow');
      store.ackApprovedHeldMessage(appId, item.nonce, item.messageId, item.claimToken);
    }

    // M3 completes (`completedRounds=3 < budget=4`), while M4 is still in-flight -> still_waiting!
    expect(store.recordEffectiveReply({ appId, triggerMessageId: 'om_m3', replyMessageId: 'om_rep3', now: t0 + 40 }))
      .toMatchObject({ recorded: true, completedRounds: 3, hasDeferredInFlight: true });
    expect(store.promoteDeferredInFlight({ appId, chatId: chat, topicKey: topic, peerKey: 'cli_p', policy: p2, now: t0 + 41 })).toEqual({ kind: 'still_waiting' });

    // M4 releases without reply -> `hasDeferredInFlight: true` (covers confirm_overflow!), `inFlight=0`, `completed=3 < budget=4`!
    const rel = store.releaseAdmittedTurn({ appId, triggerMessageId: 'om_m4', now: t0 + 45 });
    expect(rel).toMatchObject({ released: true, hasDeferredInFlight: true });

    // Now promote IMMEDIATELY emits Card #2 for [M5, M6] with `continueStep=1` (remaining budget 4-3=1), NEVER auto-replaying!
    const card2 = store.promoteDeferredInFlight({ appId, chatId: chat, topicKey: topic, peerKey: 'cli_p', policy: p2, now: t0 + 46 });
    expect(card2).toMatchObject({
      kind: 'confirm_card',
      targetMessageId: 'om_m5',
      completedRounds: 3,
      budgetRounds: 4,
      continueStep: 1,
      heldCount: 2,
    });
    if (card2.kind !== 'confirm_card') return;
    store.attachPendingCardMessageId(appId, chat, topic, 'cli_p', card2.nonce, 'om_card_u2_2');

    // Duplicate promote while Card #2 is open -> NO duplicate card!
    expect(store.promoteDeferredInFlight({ appId, chatId: chat, topicKey: topic, peerKey: 'cli_p', policy: p2, now: t0 + 47 })).toEqual({ kind: 'none' });

    // New live trigger M7 arriving while under-budget Card #2 is open MUST NOT jump ahead of [M5, M6] -> held onto Card #2 in FIFO order!
    expect(store.evaluateInboundBotTrigger({
      appId, chatId: chat, rootId: topic, peerKey: 'cli_p', messageId: 'om_m7', policy: p2, payload: { id: 7 }, now: t0 + 48,
    })).toMatchObject({ decision: 'confirm_held', nonce: card2.nonce, heldCount: 3 });

    // Duplicate click on old Card #1 -> rejected!
    expect(store.resolveConfirmAction({
      appId, chatId: chat, topicKey: topic, peerKey: 'cli_p', nonce: c1.nonce,
      action: 'continue', cardMessageId: 'om_card_u2_1', now: t0 + 49,
    })).toEqual({ ok: false, reason: 'nonce_mismatch' });

    // Clicking Continue on Card #2 -> approves ONLY M5 (remaining budget 1), keeps newBudget=4 (NO inflation!), preserves [M6, M7] in FIFO!
    const res2 = store.resolveConfirmAction({
      appId, chatId: chat, topicKey: topic, peerKey: 'cli_p', nonce: card2.nonce,
      action: 'continue', cardMessageId: 'om_card_u2_2', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 2,
      operatorUnionId: 'on_admin', now: t0 + 50,
    });
    expect(res2).toMatchObject({ ok: true, newBudget: 4, continueStep: 1, localHeldCount: 1, localOverflowCount: 2 });
    const leased2 = store.leaseApprovedHeldMessages(appId, card2.nonce, { now: t0 + 51 });
    expect(leased2.map(r => r.messageId)).toEqual(['om_m5']);
    // Duplicate click on Card #2 -> rejected!
    expect(store.resolveConfirmAction({
      appId, chatId: chat, topicKey: topic, peerKey: 'cli_p', nonce: card2.nonce,
      action: 'continue', cardMessageId: 'om_card_u2_2', now: t0 + 52,
    })).toEqual({ ok: false, reason: 'not_found' });

    // Sibling topic untouched!
    expect(store.countInFlightTurns(appId, chat, siblingTopic, 'cli_p')).toBe(1);
    expect(store.inspectBucket(appId, chat, siblingTopic, 'cli_p')?.pendingNonce).toBeNull();
  });

  it('Review 6525994533 Item 3 (online backoff scheduler): computes bounded exponential delays and stops cleanly on persistent failure or explicit stop', async () => {
    // Exponential backoff delay monotonicity and upper cap relationship
    const d0 = computeBotRoundOnlineRetryDelayMs(0);
    const d1 = computeBotRoundOnlineRetryDelayMs(1);
    const d2 = computeBotRoundOnlineRetryDelayMs(2);
    const dCap = computeBotRoundOnlineRetryDelayMs(15);
    expect(d0).toBe(BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS);
    expect(d1).toBeGreaterThan(d0);
    expect(d2).toBeGreaterThan(d1);
    expect(dCap).toBe(BOT_ROUND_ONLINE_RETRY_MAX_DELAY_MS);
    expect(BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS).toBeGreaterThanOrEqual(3);

    vi.useFakeTimers();
    try {
      const appId = 'cli_r6525_u3';
      registerBot({
        name: appId,
        larkAppId: appId,
        larkAppSecret: 'sec',
        allowedUsers: ['ou_admin'],
        groupChatPolicy: { humans: 'restricted', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 1 } },
      } as any);
      const now = Date.now();
      const chat = 'oc_u3';
      const p1 = { mode: 'confirm' as const, maxRounds: 1 };
      store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: 'om_t3', peerKey: 'cli_peer', peerAppId: 'cli_peer', messageId: 'om_3_1', policy: p1, now });
      store.recordEffectiveReply({ appId, triggerMessageId: 'om_3_1', replyMessageId: 'om_3_r1', now: now + 1 });
      const payload = {
        sender: { sender_type: 'app', sender_id: { open_id: 'ou_peer', app_id: 'cli_peer' } },
        message: { message_id: 'om_3_2', chat_id: chat, chat_type: 'group', root_id: 'om_t3' },
      };
      const ev = store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: 'om_t3', peerKey: 'cli_peer', peerAppId: 'cli_peer', messageId: 'om_3_2', policy: p1, payload, now: now + 2 });
      if (ev.decision !== 'confirm_new') throw new Error('expected confirm_new');
      store.attachPendingCardMessageId(appId, chat, ev.topicKey, ev.peerKey, ev.nonce, 'om_card_u3');
      store.resolveConfirmAction({
        appId, chatId: chat, topicKey: ev.topicKey, peerKey: ev.peerKey, nonce: ev.nonce,
        action: 'continue', cardMessageId: 'om_card_u3', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1,
        operatorUnionId: 'on_admin', now: now + 3,
      });

      // Persistent replay failure -> bounded retries, zero busy-loop, row preserved!
      let attempts = 0;
      const firstRec = await recoverApprovedBotRoundHeldMessages({
        appId, dataDir: tmpDir, nonce: ev.nonce, store,
        isReady: () => true,
        replayMessageEvent: async () => {
          attempts += 1;
          return { kind: 'retry', reason: 'simulated_persistent_outage' };
        },
      });
      expect(firstRec).toEqual({ ready: true, claimed: 1, replayed: 0, failed: 1 });
      expect(attempts).toBe(1);
      expect(getBotRoundOnlineRetryPendingCountForTest(appId, tmpDir)).toBe(1);

      for (let i = 0; i < BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS; i++) {
        await vi.advanceTimersByTimeAsync(computeBotRoundOnlineRetryDelayMs(i));
      }
      expect(attempts).toBe(1 + BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS);
      expect(getBotRoundOnlineRetryPendingCountForTest(appId, tmpDir)).toBe(0);

      // Advancing 10 hours MUST NOT trigger any more retries (zero busy-loop!)
      await vi.advanceTimersByTimeAsync(10 * 60 * 60 * 1000);
      expect(attempts).toBe(1 + BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS);
      // Durable approved row is STILL preserved in SQLite for future restart recovery!
      expect(store.countHeldMessages(appId, ev.nonce)).toBe(1);

      // Restart recovery once healed dispatches strictly once!
      const boot = await recoverPendingBotRoundStateOnStartup({
        appId, dataDir: tmpDir, store,
        isReady: () => true, suppressOnlineRetrySchedule: true,
        replayMessageEvent: async () => ({ kind: 'admitted' }),
      });
      expect(boot.replayed).toBe(1);
      expect(store.countHeldMessages(appId, ev.nonce)).toBe(0);
      stopBotRoundOnlineRecovery(appId, tmpDir);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Review 6528000622 Item 2 (store): binds Continue increment to min(cardStep, liveMaxRounds) across raised, lowered, unchanged, under-budget, duplicate-click, recovery, and co-hosted peer sync', () => {
    const t0 = 43_000_000;
    const appA = 'cli_r6528_a';
    const appB = 'cli_r6528_b';
    const appC = 'cli_r6528_c';
    const chat = 'oc_r6528';
    const p10 = { mode: 'confirm' as const, maxRounds: 10 };
    const p20 = { mode: 'confirm' as const, maxRounds: 20 };

    const completePairRounds = (rootId: string, start: number, end: number, policy: { mode: 'confirm'; maxRounds: number }, baseT: number) => {
      for (let i = start; i <= end; i++) {
        store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId, peerKey: appB, peerAppId: appB, messageId: `om_${rootId}_a_${i}`, policy, now: baseT + i * 2 });
        store.recordEffectiveReply({ appId: appA, triggerMessageId: `om_${rootId}_a_${i}`, replyMessageId: `om_${rootId}_ra_${i}`, now: baseT + i * 2 + 1 });
        store.evaluateInboundBotTrigger({ appId: appB, chatId: chat, rootId, peerKey: appA, peerAppId: appA, messageId: `om_${rootId}_b_${i}`, policy, now: baseT + i * 2 });
        store.recordEffectiveReply({ appId: appB, triggerMessageId: `om_${rootId}_b_${i}`, replyMessageId: `om_${rootId}_rb_${i}`, now: baseT + i * 2 + 1 });
      }
    };

    // 1) Raised maxRounds after card issued: completed=20, budget=20, old card +10, live raised 10 -> 20 => budget=30 (NOT 40!) on BOTH A and paired peer B; unrelated C untouched!
    const rootRaise = 'om_r6528_raise';
    completePairRounds(rootRaise, 1, 10, p10, t0);
    const cInit = store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootRaise, peerKey: appB, peerAppId: appB, messageId: 'om_raise_init_11', policy: p10, payload: { id: 11 }, now: t0 + 100 });
    if (cInit.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId(appA, chat, rootRaise, appB, cInit.nonce, 'om_card_r_init');
    store.resolveConfirmAction({
      appId: appA, chatId: chat, topicKey: rootRaise, peerKey: appB, nonce: cInit.nonce,
      action: 'continue', cardMessageId: 'om_card_r_init', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 10,
      coHostedPeers: [{ appId: appB, mode: 'confirm', maxRounds: 10 }], now: t0 + 105,
    });
    completePairRounds(rootRaise, 11, 20, p10, t0 + 200);
    // Unrelated bot C on same chat & topic must stay untouched
    store.evaluateInboundBotTrigger({ appId: appC, chatId: chat, rootId: rootRaise, peerKey: appA, peerAppId: appA, messageId: 'om_c_iso_1', policy: p10, now: t0 + 300 });
    store.recordEffectiveReply({ appId: appC, triggerMessageId: 'om_c_iso_1', replyMessageId: 'om_c_iso_r1', now: t0 + 301 });

    // Card issued at 20/20 displaying +10; peer B coalesces
    const cRaise = store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootRaise, peerKey: appB, peerAppId: appB, messageId: 'om_raise_21', policy: p10, payload: { id: 21 }, now: t0 + 400 });
    expect(cRaise).toMatchObject({ decision: 'confirm_new', completedRounds: 20, budgetRounds: 20, continueStep: 10 });
    if (cRaise.decision !== 'confirm_new') return;
    store.attachPendingCardMessageId(appA, chat, rootRaise, appB, cRaise.nonce, 'om_card_raise');
    store.evaluateInboundBotTrigger({ appId: appB, chatId: chat, rootId: rootRaise, peerKey: appA, peerAppId: appA, messageId: 'om_raise_b_21', policy: p10, payload: { id: 'b21' }, now: t0 + 405 });

    // Hot-raise maxRounds 10 -> 20 before clicking Continue
    const resRaise = store.resolveConfirmAction({
      appId: appA, chatId: chat, topicKey: rootRaise, peerKey: appB, nonce: cRaise.nonce,
      action: 'continue', cardMessageId: 'om_card_raise', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 20,
      coHostedPeers: [
        { appId: appB, mode: 'confirm', maxRounds: 20 },
        { appId: appC, mode: 'confirm', maxRounds: 20 },
      ],
      now: t0 + 410,
    });
    expect(resRaise).toMatchObject({ ok: true, action: 'continue', completedRounds: 20, continueStep: 10, newBudget: 30, localHeldCount: 1 });
    expect(store.inspectBucket(appA, chat, rootRaise, appB)).toMatchObject({ budgetRounds: 30, budgetPolicyMaxRounds: 20 });
    expect(store.inspectBucket(appB, chat, rootRaise, appA)).toMatchObject({ budgetRounds: 30, budgetPolicyMaxRounds: 20 });
    expect(store.inspectBucket(appC, chat, rootRaise, appA)).toMatchObject({ completedRounds: 1, budgetRounds: null });

    // Duplicate click on consumed card -> fails closed with zero budget drift!
    expect(store.resolveConfirmAction({
      appId: appA, chatId: chat, topicKey: rootRaise, peerKey: appB, nonce: cRaise.nonce,
      action: 'continue', cardMessageId: 'om_card_raise', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 20,
      coHostedPeers: [{ appId: appB, mode: 'confirm', maxRounds: 20 }], now: t0 + 411,
    })).toEqual({ ok: false, reason: 'not_found' });
    expect(store.inspectBucket(appA, chat, rootRaise, appB)?.budgetRounds).toBe(30);
    expect(store.inspectBucket(appB, chat, rootRaise, appA)?.budgetRounds).toBe(30);

    // Runtime verification: rounds 21..30 run under live maxRounds=20, round 31 prompts at 30/30 with new step +20!
    completePairRounds(rootRaise, 21, 30, p20, t0 + 500);
    expect(store.evaluateInboundBotTrigger({
      appId: appA, chatId: chat, rootId: rootRaise, peerKey: appB, peerAppId: appB,
      messageId: 'om_raise_31', policy: p20, payload: { id: 31 }, now: t0 + 700,
    })).toMatchObject({ decision: 'confirm_new', completedRounds: 30, budgetRounds: 30, continueStep: 20 });

    // 2) Lowered maxRounds on local (20 -> 2) while peer stays 20 (each holds 4 msgs):
    //    BOTH local and paired peer cap at effective step 2 (budget=22, NOT 40!), preserving 2 unapproved overflow msgs each in FIFO!
    const rootLowerLocal = 'om_r6528_low_local';
    completePairRounds(rootLowerLocal, 1, 20, p20, t0 + 1000);
    const cLowA = store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootLowerLocal, peerKey: appB, peerAppId: appB, messageId: 'om_ll_a1', policy: p20, payload: { id: 'a1' }, now: t0 + 1200 });
    if (cLowA.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId(appA, chat, rootLowerLocal, appB, cLowA.nonce, 'om_card_ll');
    for (const id of ['om_ll_a2', 'om_ll_a3', 'om_ll_a4']) {
      store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootLowerLocal, peerKey: appB, peerAppId: appB, messageId: id, policy: p20, payload: { id }, now: t0 + 1201 });
    }
    for (const id of ['om_ll_b1', 'om_ll_b2', 'om_ll_b3', 'om_ll_b4']) {
      store.evaluateInboundBotTrigger({ appId: appB, chatId: chat, rootId: rootLowerLocal, peerKey: appA, peerAppId: appA, messageId: id, policy: p20, payload: { id }, now: t0 + 1202 });
    }
    const resLowLocal = store.resolveConfirmAction({
      appId: appA, chatId: chat, topicKey: rootLowerLocal, peerKey: appB, nonce: cLowA.nonce,
      action: 'continue', cardMessageId: 'om_card_ll', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 2,
      coHostedPeers: [{ appId: appB, mode: 'confirm', maxRounds: 20 }], now: t0 + 1210,
    });
    expect(resLowLocal).toMatchObject({ ok: true, continueStep: 2, newBudget: 22, localHeldCount: 2, localOverflowCount: 2 });
    expect(store.inspectBucket(appA, chat, rootLowerLocal, appB)).toMatchObject({ budgetRounds: 22, budgetPolicyMaxRounds: 2 });
    expect(store.inspectBucket(appB, chat, rootLowerLocal, appA)).toMatchObject({ budgetRounds: 22, budgetPolicyMaxRounds: 20 });
    expect(store.countConfirmOverflowMessages(appA, chat, rootLowerLocal, appB)).toBe(2);
    expect(store.countConfirmOverflowMessages(appB, chat, rootLowerLocal, appA)).toBe(2);
    const leasedB = store.leaseApprovedHeldMessages(appB, resLowLocal.ok ? resLowLocal.peerReplayTargets?.[0]?.nonce : undefined, { now: t0 + 1211 });
    expect(leasedB.map(r => r.messageId)).toEqual(['om_ll_b1', 'om_ll_b2']);

    // 3) Lowered maxRounds on peer ONLY (local stays 20, peer lowered 20 -> 5): peer strictly capped at its live limit +5 (25)!
    const rootLowerPeer = 'om_r6528_low_peer';
    completePairRounds(rootLowerPeer, 1, 20, p20, t0 + 2000);
    const cLowP = store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootLowerPeer, peerKey: appB, peerAppId: appB, messageId: 'om_lp_a1', policy: p20, payload: { id: 'a1' }, now: t0 + 2200 });
    if (cLowP.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId(appA, chat, rootLowerPeer, appB, cLowP.nonce, 'om_card_lp');
    store.evaluateInboundBotTrigger({ appId: appB, chatId: chat, rootId: rootLowerPeer, peerKey: appA, peerAppId: appA, messageId: 'om_lp_b1', policy: p20, payload: { id: 'b1' }, now: t0 + 2201 });
    const resLowPeer = store.resolveConfirmAction({
      appId: appA, chatId: chat, topicKey: rootLowerPeer, peerKey: appB, nonce: cLowP.nonce,
      action: 'continue', cardMessageId: 'om_card_lp', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 20,
      coHostedPeers: [{ appId: appB, mode: 'confirm', maxRounds: 5 }], now: t0 + 2210,
    });
    expect(resLowPeer).toMatchObject({ ok: true, continueStep: 20, newBudget: 40 });
    expect(store.inspectBucket(appA, chat, rootLowerPeer, appB)).toMatchObject({ budgetRounds: 40, budgetPolicyMaxRounds: 20 });
    expect(store.inspectBucket(appB, chat, rootLowerPeer, appA)).toMatchObject({ budgetRounds: 25, budgetPolicyMaxRounds: 5 });

    // 4) Unchanged maxRounds (10 -> 10 at 20/20) => budget=30 on both local & peer
    const rootSame = 'om_r6528_same';
    completePairRounds(rootSame, 1, 10, p10, t0 + 3000);
    const cSameInit = store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootSame, peerKey: appB, peerAppId: appB, messageId: 'om_s_init', policy: p10, payload: { id: 1 }, now: t0 + 3100 });
    if (cSameInit.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId(appA, chat, rootSame, appB, cSameInit.nonce, 'om_card_s0');
    store.resolveConfirmAction({
      appId: appA, chatId: chat, topicKey: rootSame, peerKey: appB, nonce: cSameInit.nonce,
      action: 'continue', cardMessageId: 'om_card_s0', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 10,
      coHostedPeers: [{ appId: appB, mode: 'confirm', maxRounds: 10 }], now: t0 + 3105,
    });
    completePairRounds(rootSame, 11, 20, p10, t0 + 3200);
    const cSame2 = store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootSame, peerKey: appB, peerAppId: appB, messageId: 'om_s_21', policy: p10, payload: { id: 21 }, now: t0 + 3400 });
    if (cSame2.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId(appA, chat, rootSame, appB, cSame2.nonce, 'om_card_s1');
    const resSame = store.resolveConfirmAction({
      appId: appA, chatId: chat, topicKey: rootSame, peerKey: appB, nonce: cSame2.nonce,
      action: 'continue', cardMessageId: 'om_card_s1', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 10,
      coHostedPeers: [{ appId: appB, mode: 'confirm', maxRounds: 10 }], now: t0 + 3410,
    });
    expect(resSame).toMatchObject({ ok: true, continueStep: 10, newBudget: 30 });
    expect(store.inspectBucket(appA, chat, rootSame, appB)?.budgetRounds).toBe(30);
    expect(store.inspectBucket(appB, chat, rootSame, appA)?.budgetRounds).toBe(30);

    // 5) Under-budget overflow card (completed=3, budget=4, step=1) with live maxRounds raised 2 -> 3 => NO budget inflation (stays 4, step=1)!
    const rootUnder = 'om_r6528_under';
    const p2 = { mode: 'confirm' as const, maxRounds: 2 };
    for (let i = 1; i <= 2; i++) {
      store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootUnder, peerKey: appB, peerAppId: appB, messageId: `om_u_${i}`, policy: p2, now: t0 + 4000 + i * 2 });
      store.recordEffectiveReply({ appId: appA, triggerMessageId: `om_u_${i}`, replyMessageId: `om_ur_${i}`, now: t0 + 4000 + i * 2 + 1 });
    }
    const cU1 = store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootUnder, peerKey: appB, peerAppId: appB, messageId: 'om_u_3', policy: p2, payload: { id: 3 }, now: t0 + 4020 });
    if (cU1.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId(appA, chat, rootUnder, appB, cU1.nonce, 'om_card_u1');
    for (const id of ['om_u_4', 'om_u_5', 'om_u_6']) {
      store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootUnder, peerKey: appB, peerAppId: appB, messageId: id, policy: p2, payload: { id }, now: t0 + 4021 });
    }
    store.resolveConfirmAction({
      appId: appA, chatId: chat, topicKey: rootUnder, peerKey: appB, nonce: cU1.nonce,
      action: 'continue', cardMessageId: 'om_card_u1', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 2, now: t0 + 4030,
    });
    for (const item of store.leaseApprovedHeldMessages(appA, cU1.nonce, { now: t0 + 4031 })) {
      store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootUnder, peerKey: appB, peerAppId: appB, messageId: item.messageId, policy: p2, now: t0 + 4032 });
      store.ackApprovedHeldMessage(appA, item.nonce, item.messageId, item.claimToken);
    }
    store.recordEffectiveReply({ appId: appA, triggerMessageId: 'om_u_3', replyMessageId: 'om_ur_3', now: t0 + 4040 });
    store.releaseAdmittedTurn({ appId: appA, triggerMessageId: 'om_u_4', now: t0 + 4041 });
    const cU2 = store.promoteDeferredInFlight({ appId: appA, chatId: chat, topicKey: rootUnder, peerKey: appB, policy: p2, now: t0 + 4042 });
    expect(cU2).toMatchObject({ kind: 'confirm_card', completedRounds: 3, budgetRounds: 4, continueStep: 1, heldCount: 2 });
    if (cU2.kind !== 'confirm_card') return;
    store.attachPendingCardMessageId(appA, chat, rootUnder, appB, cU2.nonce, 'om_card_u2');
    // Raise live maxRounds 2 -> 3 before clicking Continue on under-budget +1 card
    const resU2 = store.resolveConfirmAction({
      appId: appA, chatId: chat, topicKey: rootUnder, peerKey: appB, nonce: cU2.nonce,
      action: 'continue', cardMessageId: 'om_card_u2', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 3, now: t0 + 4050,
    });
    expect(resU2).toMatchObject({ ok: true, continueStep: 1, newBudget: 4, localHeldCount: 1, localOverflowCount: 1 });
    expect(store.inspectBucket(appA, chat, rootUnder, appB)?.budgetRounds).toBe(4);

    // 6) Failed confirm-card send + hot config raise/lower before recovery keeps rendered continueStep & pendingMaxRounds aligned!
    const rootRec = 'om_r6528_rec';
    completePairRounds(rootRec, 1, 10, p10, t0 + 5000);
    const cRec = store.evaluateInboundBotTrigger({ appId: appA, chatId: chat, rootId: rootRec, peerKey: appB, peerAppId: appB, messageId: 'om_rec_11', policy: p10, payload: { id: 11 }, now: t0 + 5100 });
    if (cRec.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.markPendingCardSendFailed(appA, chat, rootRec, appB, cRec.nonce);
    // Hot-raise to 20 before recovery -> claimed card stays capped at stored step 10
    const claimedRaised = store.claimPendingOutboundNotifications({
      appId: appA, now: t0 + 5110, getPolicyMode: () => 'confirm', getPolicyMaxRounds: () => 20,
    });
    expect(claimedRaised).toHaveLength(1);
    expect(claimedRaised[0]).toMatchObject({ kind: 'confirm_card', continueStep: 10 });
    expect(store.inspectBucket(appA, chat, rootRec, appB)?.pendingMaxRounds).toBe(10);
    // Fail again and hot-lower to 4 -> claimed card clamps to 4 and updates pendingMaxRounds=4
    store.markPendingCardSendFailed(appA, chat, rootRec, appB, cRec.nonce);
    const claimedLowered = store.claimPendingOutboundNotifications({
      appId: appA, now: t0 + 5120, getPolicyMode: () => 'confirm', getPolicyMaxRounds: () => 4,
    });
    expect(claimedLowered).toHaveLength(1);
    expect(claimedLowered[0]).toMatchObject({ kind: 'confirm_card', continueStep: 4 });
    expect(store.inspectBucket(appA, chat, rootRec, appB)?.pendingMaxRounds).toBe(4);
  });

  it('Review 6528000622 Item 1 (store & restart): preserves unmigrated rows in exact FIFO when merging 4 overflow + 2 deferred into a 5-slot card, never auto-approves, and delivers all 6 once across Continue & restart', () => {
    const t0 = 44_000_000;
    const appId = 'cli_r6528_i1';
    const chat = 'oc_r6528_i1';
    const root = 'om_r6528_i1_t1';
    const peer = 'cli_peer_i1';
    const p1 = { mode: 'confirm' as const, maxRounds: 1 };

    // Complete round 1
    store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: root, peerKey: peer, messageId: 'om_r1', policy: p1, now: t0 });
    store.recordEffectiveReply({ appId, triggerMessageId: 'om_r1', replyMessageId: 'om_rep1', now: t0 + 1 });

    // Hold 5 messages [H1..H5] on Card #1
    const c1 = store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: root, peerKey: peer, messageId: 'om_h1', policy: p1, payload: { id: 'h1' }, now: t0 + 10 });
    if (c1.decision !== 'confirm_new') throw new Error('expected confirm_new');
    store.attachPendingCardMessageId(appId, chat, root, peer, c1.nonce, 'om_card_i1_1');
    for (const [idx, mid] of ['om_h2', 'om_h3', 'om_h4', 'om_h5'].entries()) {
      store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: root, peerKey: peer, messageId: mid, policy: p1, payload: { id: mid }, now: t0 + 11 + idx });
    }

    // 1) Continue (+1): approves H1; preserves [H2, H3, H4, H5] in confirm_overflow (4 rows)
    const rCont1 = store.resolveConfirmAction({
      appId, chatId: chat, topicKey: root, peerKey: peer, nonce: c1.nonce,
      action: 'continue', cardMessageId: 'om_card_i1_1', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1, now: t0 + 20,
    });
    expect(rCont1).toMatchObject({ ok: true, localHeldCount: 1, localOverflowCount: 4 });

    // 2) H1 admitted + ACKed, then released without reply -> live L2 occupies slot, [D1, D2] enter defer_in_flight
    const leased1 = store.leaseApprovedHeldMessages(appId, c1.nonce, { now: t0 + 21 });
    expect(leased1.map(r => r.messageId)).toEqual(['om_h1']);
    store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: root, peerKey: peer, messageId: 'om_h1', policy: p1, now: t0 + 22 });
    store.ackApprovedHeldMessage(appId, leased1[0]!.nonce, leased1[0]!.messageId, leased1[0]!.claimToken);
    store.releaseAdmittedTurn({ appId, triggerMessageId: 'om_h1', now: t0 + 25 });

    expect(store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: root, peerKey: peer, messageId: 'om_live_2', policy: p1, now: t0 + 30 }).decision).toBe('allow');
    expect(store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: root, peerKey: peer, messageId: 'om_deferred_1', policy: p1, payload: { id: 'd1' }, now: t0 + 31 }).decision).toBe('defer_in_flight');
    expect(store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: root, peerKey: peer, messageId: 'om_deferred_2', policy: p1, payload: { id: 'd2' }, now: t0 + 32 }).decision).toBe('defer_in_flight');
    expect(store.countConfirmOverflowMessages(appId, chat, root, peer)).toBe(4);

    // 3) Live L2 completes -> promoteDeferredInFlight merges into 5-slot Card #2 ([H2..H5, D1]) AND retains D2 unapproved in confirm_overflow!
    store.recordEffectiveReply({ appId, triggerMessageId: 'om_live_2', replyMessageId: 'om_live_rep2', now: t0 + 40 });
    const card2 = store.promoteDeferredInFlight({ appId, chatId: chat, topicKey: root, peerKey: peer, policy: p1, now: t0 + 41 });
    expect(card2).toMatchObject({ kind: 'confirm_card', targetMessageId: 'om_h2', heldCount: 5 });
    if (card2.kind !== 'confirm_card') return;
    store.attachPendingCardMessageId(appId, chat, root, peer, card2.nonce, 'om_card_i1_2');
    expect(store.countHeldMessages(appId, card2.nonce)).toBe(5);
    expect(store.countConfirmOverflowMessages(appId, chat, root, peer)).toBe(1);
    // Zero auto-approval!
    expect(store.leaseApprovedHeldMessages(appId, undefined, { now: t0 + 42 })).toEqual([]);

    // 4) Simulate full daemon restart while Card #2 (5 rows) + D2 (overflow) are persisted: re-promote MUST NOT drop D2!
    store.close();
    store = BotRoundGuardStore.open(tmpDir);
    expect(store.promoteDeferredInFlight({ appId, chatId: chat, topicKey: root, peerKey: peer, policy: p1, now: t0 + 50 })).toEqual({ kind: 'held' });
    expect(store.countHeldMessages(appId, card2.nonce)).toBe(5);
    expect(store.countConfirmOverflowMessages(appId, chat, root, peer)).toBe(1);

    // 5) Continue (+1) on Card #2 -> approves ONLY H2; moves [H3, H4, H5, D1] to confirm_overflow AHEAD of D2 (5 overflow total, zero loss, exact FIFO)!
    const rCont2 = store.resolveConfirmAction({
      appId, chatId: chat, topicKey: root, peerKey: peer, nonce: card2.nonce,
      action: 'continue', cardMessageId: 'om_card_i1_2', currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1, now: t0 + 60,
    });
    expect(rCont2).toMatchObject({ ok: true, localHeldCount: 1, localOverflowCount: 4 });
    expect(store.countConfirmOverflowMessages(appId, chat, root, peer)).toBe(5);
    const leasedH2 = store.leaseApprovedHeldMessages(appId, card2.nonce, { now: t0 + 61 });
    expect(leasedH2.map(r => r.messageId)).toEqual(['om_h2']);
    store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: root, peerKey: peer, messageId: 'om_h2', policy: p1, now: t0 + 62 });
    store.ackApprovedHeldMessage(appId, leasedH2[0]!.nonce, leasedH2[0]!.messageId, leasedH2[0]!.claimToken);
    // Even if H2 releases without reply (under-budget!), D2 MUST NOT auto-approve -> Card #3 surfaces for [H3, H4, H5, D1, D2]!
    store.releaseAdmittedTurn({ appId, triggerMessageId: 'om_h2', now: t0 + 65 });
    expect(store.leaseApprovedHeldMessages(appId, undefined, { now: t0 + 66 })).toEqual([]);

    // 6) Subsequent Confirm Cards drain H3, H4, H5, D1, D2 strictly ONCE each in exact FIFO order!
    const expectedOrder = ['om_h3', 'om_h4', 'om_h5', 'om_deferred_1', 'om_deferred_2'];
    const deliveredOrder: string[] = [];
    let tick = t0 + 70;
    for (let stepIdx = 0; stepIdx < expectedOrder.length; stepIdx++) {
      const nextCard = store.promoteDeferredInFlight({ appId, chatId: chat, topicKey: root, peerKey: peer, policy: p1, now: tick++ });
      expect(nextCard.kind).toBe('confirm_card');
      if (nextCard.kind !== 'confirm_card') break;
      expect(nextCard.targetMessageId).toBe(expectedOrder[stepIdx]);
      expect(nextCard.heldCount).toBe(expectedOrder.length - stepIdx);
      const cardId = `om_card_i1_seq_${stepIdx}`;
      store.attachPendingCardMessageId(appId, chat, root, peer, nextCard.nonce, cardId);
      const res = store.resolveConfirmAction({
        appId, chatId: chat, topicKey: root, peerKey: peer, nonce: nextCard.nonce,
        action: 'continue', cardMessageId: cardId, currentPolicyMode: 'confirm', currentPolicyMaxRounds: 1, now: tick++,
      });
      expect(res).toMatchObject({ ok: true, localHeldCount: 1 });
      const leased = store.leaseApprovedHeldMessages(appId, nextCard.nonce, { now: tick++ });
      expect(leased).toHaveLength(1);
      deliveredOrder.push(leased[0]!.messageId);
      store.evaluateInboundBotTrigger({ appId, chatId: chat, rootId: root, peerKey: peer, messageId: leased[0]!.messageId, policy: p1, now: tick++ });
      store.ackApprovedHeldMessage(appId, leased[0]!.nonce, leased[0]!.messageId, leased[0]!.claimToken);
      store.recordEffectiveReply({ appId, triggerMessageId: leased[0]!.messageId, replyMessageId: `om_rep_seq_${stepIdx}`, now: tick++ });
    }
    expect(deliveredOrder).toEqual(expectedOrder);
    expect(store.countConfirmOverflowMessages(appId, chat, root, peer)).toBe(0);
    expect(store.promoteDeferredInFlight({ appId, chatId: chat, topicKey: root, peerKey: peer, policy: p1, now: tick++ })).toEqual({ kind: 'none' });
  });

  it('Review 6528000622 Item 3 (retry scheduler): arms a fresh bounded generation for genuine external requests coalesced during the final attempt while preventing self-reentrant infinite renewal and honoring stop()', async () => {
    vi.useFakeTimers();
    try {
      const appExt = 'cli_r6528_s3_ext';
      const appSelf = 'cli_r6528_s3_self';
      const appStop = 'cli_r6528_s3_stop';

      // 1) Genuine external new request arriving DURING final retry attempt (#2 of 2) -> starts fresh bounded generation, succeeds once without duplicate!
      let extCalls = 0;
      let releaseExtFinal!: () => void;
      scheduleBotRoundOnlineRecovery({
        appId: appExt, dataDir: tmpDir, maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 1000,
        runTick: async () => {
          extCalls += 1;
          if (extCalls === 2) {
            await new Promise<void>(resolve => { releaseExtFinal = resolve; });
            return { anyFailed: true, pendingRemaining: true, replayed: 0, failed: 1, notificationsSent: 0 };
          }
          if (extCalls === 3) {
            return { anyFailed: false, pendingRemaining: false, replayed: 1, failed: 0, notificationsSent: 0 };
          }
          return { anyFailed: true, pendingRemaining: true, replayed: 0, failed: 1, notificationsSent: 0 };
        },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(extCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(extCalls).toBe(2);
      // External new request coalesced while attempt #2 is awaiting I/O
      expect(scheduleBotRoundOnlineRecovery({ appId: appExt, dataDir: tmpDir, maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 1000 })).toBe(true);
      releaseExtFinal();
      await vi.advanceTimersByTimeAsync(0);
      expect(getBotRoundOnlineRetryPendingCountForTest(appExt, tmpDir)).toBe(1);
      // New generation fires at baseDelayMs=100ms, succeeds strictly once, and cleans up!
      await vi.advanceTimersByTimeAsync(100);
      expect(extCalls).toBe(3);
      expect(getBotRoundOnlineRetryPendingCountForTest(appExt, tmpDir)).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(extCalls).toBe(3);

      // 2) Self-reentrant schedule call from INSIDE the running final tick MUST NOT renew indefinitely (bounded at maxAttempts=2)!
      let selfCalls = 0;
      scheduleBotRoundOnlineRecovery({
        appId: appSelf, dataDir: tmpDir, maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 1000,
        runTick: async () => {
          selfCalls += 1;
          // Persistent failure calling scheduleBotRoundOnlineRecovery re-entrantly inside its own tick
          scheduleBotRoundOnlineRecovery({ appId: appSelf, dataDir: tmpDir, maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 1000 });
          return { anyFailed: true, pendingRemaining: true, replayed: 0, failed: 1, notificationsSent: 0 };
        },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(selfCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(selfCalls).toBe(2);
      expect(getBotRoundOnlineRetryPendingCountForTest(appSelf, tmpDir)).toBe(0);
      await vi.advanceTimersByTimeAsync(10 * 60 * 60 * 1000);
      expect(selfCalls).toBe(2);

      // 3) Explicit stopBotRoundOnlineRecovery during final attempt cancels any coalesced reschedule immediately!
      let stopCalls = 0;
      let releaseStopFinal!: () => void;
      scheduleBotRoundOnlineRecovery({
        appId: appStop, dataDir: tmpDir, maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 1000,
        runTick: async () => {
          stopCalls += 1;
          if (stopCalls === 2) {
            await new Promise<void>(resolve => { releaseStopFinal = resolve; });
          }
          return { anyFailed: true, pendingRemaining: true, replayed: 0, failed: 1, notificationsSent: 0 };
        },
      });
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(200);
      expect(stopCalls).toBe(2);
      scheduleBotRoundOnlineRecovery({ appId: appStop, dataDir: tmpDir });
      stopBotRoundOnlineRecovery(appStop, tmpDir);
      releaseStopFinal();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(stopCalls).toBe(2);
      expect(getBotRoundOnlineRetryPendingCountForTest(appStop, tmpDir)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
