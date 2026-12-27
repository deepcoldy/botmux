import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOT_ROUND_DUAL_CARD_COALESCE_MS,
  BOT_ROUND_GUARD_DB_FILENAME,
  BOT_ROUND_IN_FLIGHT_TTL_MS,
  BOT_ROUND_MAX_HELD_MESSAGES,
  BOT_ROUND_NOTIFY_LEASE_MS,
  BOT_ROUND_PENDING_TTL_MS,
  BotRoundGuardStore,
  __resetBotRoundGuardStoresForTest,
  botRoundTopicKey,
} from '../src/services/bot-round-guard.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import {
  BOT_ROUND_CONTINUE_ACTION,
  BOT_ROUND_EXEMPT_ACTION,
  BOT_ROUND_STOP_ACTION,
  buildBotRoundConfirmCard,
  buildBotRoundPauseNoticeText,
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

  it('Adversarial #4 (mid-flight policy change confirm -> pause/unlimited, pause notice rollback, cross-process durable peer claim)', () => {
    const t0 = 12_000_000;
    const confirm1 = { mode: 'confirm' as const, maxRounds: 1 };
    const pause1 = { mode: 'pause' as const, maxRounds: 1 };

    // 1) Confirm -> policy changed to unlimited -> stale card click fails closed & clears pending without mutating stop/budget
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t1', peerKey: 'ou_a', messageId: 'om_1', policy: confirm1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_1', replyMessageId: 'om_r1', now: t0 + 10 });
    const c1 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t1', peerKey: 'ou_a', messageId: 'om_2', policy: confirm1, payload: { stale: 1 }, now: t0 + 20 });
    expect(c1.decision).toBe('confirm_new');
    if (c1.decision !== 'confirm_new') return;
    expect(store.resolveConfirmAction({
      appId: 'cli_b', chatId: 'oc_m', topicKey: c1.topicKey, peerKey: 'ou_a', nonce: c1.nonce,
      action: 'stop', currentPolicyMode: 'unlimited', now: t0 + 30,
    })).toEqual({ ok: false, reason: 'policy_changed' });
    expect(store.inspectBucket('cli_b', 'oc_m', 'om_t1', 'ou_a')?.stoppedUntilHuman).toBe(false);
    expect(store.countHeldMessages('cli_b', c1.nonce)).toBe(0);

    // 2) Confirm -> policy changed to pause -> next trigger clears pending nonce & old card cannot defeat pause
    store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t2', peerKey: 'ou_a', messageId: 'om_p1', policy: confirm1, now: t0 });
    store.recordEffectiveReply({ appId: 'cli_b', triggerMessageId: 'om_p1', replyMessageId: 'om_pr1', now: t0 + 10 });
    const c2 = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t2', peerKey: 'ou_a', messageId: 'om_p2', policy: confirm1, payload: { old: 1 }, now: t0 + 20 });
    expect(c2.decision).toBe('confirm_new');
    if (c2.decision !== 'confirm_new') return;
    const paused = store.evaluateInboundBotTrigger({ appId: 'cli_b', chatId: 'oc_m', rootId: 'om_t2', peerKey: 'ou_a', messageId: 'om_p3', policy: pause1, now: t0 + 30 });
    expect(paused).toMatchObject({ decision: 'pause', sendPauseNotice: true });
    expect(store.inspectBucket('cli_b', 'oc_m', 'om_t2', 'ou_a')?.pendingNonce).toBeNull();
    expect(store.countHeldMessages('cli_b', c2.nonce)).toBe(0);

    // 3) Pause notice rollback (e.g. ingressGap or failed send) -> stays stopped, delivers notice once on next live trigger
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

    const replayFn = vi.fn();
    const res = handleBotRoundConfirmCardAction({
      operator: { open_id: 'ou_admin' },
      context: { open_chat_id: 'oc_g1' },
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
    // Process crash (different ownerId on restart) immediately reclaims even without release!
    const leasedRestart = store.leaseApprovedHeldMessages('cli_b', nonceDef, { now: t0 + 135, ownerId: 'owner_restarted' });
    expect(leasedRestart).toHaveLength(1);
    // Stale token from dead owner cannot ACK or release
    expect(store.ackApprovedHeldMessage('cli_b', leased2[0].nonce, leased2[0].messageId, leased2[0].claimToken)).toBe(false);
    // Fresh token ACKs and permanently removes the row
    expect(store.ackApprovedHeldMessage('cli_b', leasedRestart[0].nonce, leasedRestart[0].messageId, leasedRestart[0].claimToken)).toBe(true);
    expect(store.countHeldMessages('cli_b', nonceDef)).toBe(0);
    // Subsequent lease is strictly empty (at-most-once)
    expect(store.leaseApprovedHeldMessages('cli_b', nonceDef, { now: t0 + 140, ownerId: 'owner_restarted' })).toEqual([]);
  });

  it('caps N=1 concurrent burst triggers without overshooting, releases TTL-orphaned slots, and promotes deferred burst cleanly on completion', () => {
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

    // Separate topic: stuck in_flight auto-releases after BOT_ROUND_IN_FLIGHT_TTL_MS without incrementing completedRounds
    const s1 = store.evaluateInboundBotTrigger({
      appId: 'cli_burst', chatId: 'oc_burst', rootId: 'om_ttl', peerKey: 'ou_peer',
      messageId: 'om_stuck_1', policy: p1, now: t0,
    });
    expect(s1.decision).toBe('allow');
    const s2 = store.evaluateInboundBotTrigger({
      appId: 'cli_burst', chatId: 'oc_burst', rootId: 'om_ttl', peerKey: 'ou_peer',
      messageId: 'om_after_ttl', policy: p1, now: t0 + BOT_ROUND_IN_FLIGHT_TTL_MS + 1,
    });
    expect(s2).toMatchObject({ decision: 'allow', completedRounds: 0 });
  });

  it('recovers crash-orphaned confirm cards and pause notices without deadlocking or duplicating active live sends', () => {
    const pConfirm = { mode: 'confirm' as const, maxRounds: 1 };
    const pPause = { mode: 'pause' as const, maxRounds: 1 };
    const t0 = 16_000_000;

    // 1) Confirm card crash before Feishu send (`pending_card_state = 'sending'` from dead owner_dead)
    store.evaluateInboundBotTrigger({ appId: 'cli_c', chatId: 'oc_c', rootId: 'om_tc', peerKey: 'ou_p', peerAppId: 'cli_p', messageId: 'om_c1', policy: pConfirm, now: t0, ownerId: 'owner_dead' });
    store.recordEffectiveReply({ appId: 'cli_c', triggerMessageId: 'om_c1', replyMessageId: 'om_cr1', now: t0 + 5 });
    const c2 = store.evaluateInboundBotTrigger({ appId: 'cli_c', chatId: 'oc_c', rootId: 'om_tc', peerKey: 'ou_p', peerAppId: 'cli_p', messageId: 'om_c2', policy: pConfirm, payload: { id: 2 }, now: t0 + 10, ownerId: 'owner_dead' });
    expect(c2.decision).toBe('confirm_new');

    // Sibling MUST NOT coalesce against an unconfirmed `'sending'` card!
    store.evaluateInboundBotTrigger({ appId: 'cli_p', chatId: 'oc_c', rootId: 'om_tc', peerKey: 'ou_c', peerAppId: 'cli_c', messageId: 'om_p1', policy: pConfirm, now: t0, ownerId: 'owner_peer' });
    store.recordEffectiveReply({ appId: 'cli_p', triggerMessageId: 'om_p1', replyMessageId: 'om_pr1', now: t0 + 5 });
    const p2 = store.evaluateInboundBotTrigger({ appId: 'cli_p', chatId: 'oc_c', rootId: 'om_tc', peerKey: 'ou_c', peerAppId: 'cli_c', messageId: 'om_p2', policy: pConfirm, payload: { id: 'p2' }, now: t0 + 12, ownerId: 'owner_peer' });
    expect(p2).toMatchObject({ decision: 'confirm_new', coalescedWithLocalPeerCard: false });

    // Same live owner within lease window does NOT re-claim duplicate send
    expect(store.claimPendingOutboundNotifications({ appId: 'cli_c', ownerId: 'owner_dead', now: t0 + 15 })).toEqual([]);
    // Restarted process (`owner_reborn`) reclaims crashed confirm card!
    const reclaimedConfirm = store.claimPendingOutboundNotifications({ appId: 'cli_c', ownerId: 'owner_reborn', now: t0 + 20 });
    expect(reclaimedConfirm).toHaveLength(1);
    expect(reclaimedConfirm[0]).toMatchObject({ kind: 'confirm_card', targetMessageId: 'om_c2', heldCount: 1 });
    // After attachPendingCardMessageId marks 'sent', further claims return [] and sibling DOES coalesce
    if (reclaimedConfirm[0].kind === 'confirm_card') {
      store.attachPendingCardMessageId('cli_c', 'oc_c', 'om_tc', 'ou_p', reclaimedConfirm[0].nonce, 'om_card_sent_1');
    }
    expect(store.claimPendingOutboundNotifications({ appId: 'cli_c', ownerId: 'owner_reborn_2', now: t0 + 30 })).toEqual([]);
    // If peer's own send failed while cli_c is now 'sent', peer coalesces instead of emitting a duplicate card
    const peerClaimAfterSent = store.claimPendingOutboundNotifications({ appId: 'cli_p', ownerId: 'owner_peer_reborn', now: t0 + 35 });
    expect(peerClaimAfterSent).toEqual([]);
    expect(store.inspectBucket('cli_p', 'oc_c', 'om_tc', 'ou_c')?.pendingCardState).toBe('coalesced');

    // 2) Pause notice crash before Feishu send -> next trigger AND startup recovery can deliver once, then drop_stopped
    store.evaluateInboundBotTrigger({ appId: 'cli_ps', chatId: 'oc_ps', rootId: 'om_tps', peerKey: 'ou_p', messageId: 'om_ps1', policy: pPause, now: t0, ownerId: 'owner_dead' });
    store.recordEffectiveReply({ appId: 'cli_ps', triggerMessageId: 'om_ps1', replyMessageId: 'om_psr1', now: t0 + 5 });
    const ps2 = store.evaluateInboundBotTrigger({ appId: 'cli_ps', chatId: 'oc_ps', rootId: 'om_tps', peerKey: 'ou_p', messageId: 'om_ps2', policy: pPause, now: t0 + 10, ownerId: 'owner_dead' });
    expect(ps2).toMatchObject({ decision: 'pause', sendPauseNotice: true });

    // Crashed before markPauseNoticeSent -> restarted boot reclaims notice
    const reclaimedPause = store.claimPendingOutboundNotifications({ appId: 'cli_ps', ownerId: 'owner_reborn', now: t0 + 20 });
    expect(reclaimedPause).toHaveLength(1);
    expect(reclaimedPause[0]).toMatchObject({ kind: 'pause_notice', targetMessageId: 'om_ps2', limit: 1 });
    // Even after lease expiry without restart, next trigger also recovers sendPauseNotice=true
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
});
