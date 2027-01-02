import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PersonalSubstituteReactions,
  type PersonalSubstituteReactionsDeps,
} from '../src/core/personal-substitute-reactions.js';
import type {
  AddOwnerReactionViaPrivateBotInput,
  DeleteOwnerReactionViaPrivateBotInput,
  OwnerBotUserReactionOutcome,
} from '../src/core/owner-bot-user-send.js';
import type { ResolvedPersonalSubstituteReactionConfig } from '../src/core/personal-substitute-config.js';
import type { DaemonSession } from '../src/core/types.js';
import type { SubstituteOwnerTurnPolicy } from '../src/types.js';
import { logger } from '../src/utils/logger.js';

const app = 'cli_synthetic';
const ownerOpenId = 'ou_owner_fixture';
const chat = 'oc_fixture';
const message = 'om_question';

/** Pure inbound plugin group policy — deliberately omits `reactionPluginId` to
 * prove personal-substitute reactions work with `["status", "inbound"]` plugins
 * via BotMux's private Bot owner token, never calling plugin `/react`. */
const pluginGroupPolicy: SubstituteOwnerTurnPolicy = {
  personal: true,
  transport: 'platform',
  personalOwner: { openId: ownerOpenId },
  personalBridge: {
    providerChatId: chat,
    source: {
      messageId: message,
      rootMessageId: 'om_root',
      chatType: 'group',
      internal: true,
    },
  },
};

const nativeP2pPolicy: SubstituteOwnerTurnPolicy = {
  personal: true,
  transport: 'platform',
  personalOwner: { openId: ownerOpenId, unionId: 'on_owner' },
  personalBridge: {
    providerChatId: chat,
    source: {
      chatId: chat,
      chatType: 'p2p',
      chatMode: 'direct',
      messageId: message,
      senderOpenId: 'ou_colleague',
      internal: true,
      nativeP2p: true,
    },
  },
};

const nativeGroupPolicy: SubstituteOwnerTurnPolicy = {
  personal: true,
  transport: 'platform',
  personalOwner: { openId: ownerOpenId, unionId: 'on_owner' },
  personalBridge: {
    providerChatId: chat,
    source: {
      chatId: chat,
      chatType: 'group',
      chatMode: 'group',
      messageId: message,
      senderOpenId: 'ou_colleague',
      internal: true,
      nativeGroup: true,
    },
  },
};

const ok = (reactionId?: string): OwnerBotUserReactionOutcome => ({ ok: true, reactionId });
const tick = () => vi.advanceTimersByTimeAsync(0);

function fixture(options: {
  add?: (input: AddOwnerReactionViaPrivateBotInput) => Promise<OwnerBotUserReactionOutcome>;
  del?: (input: DeleteOwnerReactionViaPrivateBotInput) => Promise<OwnerBotUserReactionOutcome>;
  reactionConfig?: ResolvedPersonalSubstituteReactionConfig;
  silentTurnReactions?: boolean;
  policy?: SubstituteOwnerTurnPolicy;
} = {}) {
  const ops: Array<['add', string, string] | ['remove', string]> = [];
  const addReaction = vi.fn<NonNullable<PersonalSubstituteReactionsDeps['addReaction']>>(async input => {
    ops.push(['add', input.emojiType, input.openId]);
    if (options.add) return options.add(input);
    return ok('rx_private');
  });
  const deleteReaction = vi.fn<NonNullable<PersonalSubstituteReactionsDeps['deleteReaction']>>(async input => {
    ops.push(['remove', input.reactionId]);
    if (options.del) return options.del(input);
    return ok();
  });
  const reactionConfig = options.reactionConfig ?? {
    enabled: true,
    processingEmoji: 'Get',
    doneEmoji: 'DONE',
  };
  const policy = options.policy ?? pluginGroupPolicy;
  const state = new PersonalSubstituteReactions({
    addReaction,
    deleteReaction,
    getBotConfig: id => ({
      larkAppId: id,
      larkAppSecret: 'fixture-secret',
      ...(options.silentTurnReactions ? { silentTurnReactions: true } : {}),
    }),
    readReactionConfig: () => reactionConfig,
  });
  const begin = (overridePolicy = policy) => state.begin(app, chat, message, overridePolicy, 'session');
  const end = () => state.end(app, chat, message);
  const delivered = (overridePolicy = policy) => state.delivered(app, chat, overridePolicy);
  return { begin, end, delivered, state, ops, addReaction, deleteReaction };
}

describe('personal substitute status reactions via private Bot user token', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('orders writes once for a pure inbound plugin group (no reactionPluginId) across duplicates and late receipts', async () => {
    const f = fixture();
    f.begin();
    f.begin();
    await tick();
    f.delivered();
    f.begin();
    f.delivered();
    f.end();
    await tick();
    expect(f.ops).toEqual([
      ['add', 'Get', ownerOpenId],
      ['remove', 'rx_private'],
      ['add', 'DONE', ownerOpenId],
    ]);
    expect(f.addReaction.mock.calls[0][0]).toMatchObject({
      bot: { larkAppId: app }, openId: ownerOpenId, messageId: message, emojiType: 'Get',
    });
    expect(f.deleteReaction.mock.calls[0][0]).toMatchObject({
      bot: { larkAppId: app }, openId: ownerOpenId, messageId: message, reactionId: 'rx_private',
    });
    expect(f.addReaction.mock.calls[1][0]).toMatchObject({
      bot: { larkAppId: app }, openId: ownerOpenId, messageId: message, emojiType: 'DONE',
    });
  });

  it.each([
    ['native P2P', nativeP2pPolicy],
    ['native group', nativeGroupPolicy],
  ])('drives the full processing -> done cycle for %s turns', async (_label, policy) => {
    const f = fixture({ policy });
    f.begin();
    await tick();
    f.delivered();
    await tick();
    expect(f.ops).toEqual([
      ['add', 'Get', ownerOpenId],
      ['remove', 'rx_private'],
      ['add', 'DONE', ownerOpenId],
    ]);
  });

  it('neither crosses sessions nor reacts to a bot, missing owner, external group or unverified peer DM', async () => {
    const f = fixture();
    const bridge = pluginGroupPolicy.personalBridge!;
    for (const patch of [
      { personal: false },
      { personalOwner: undefined },
      ...[{ internal: undefined }, { chatType: 'p2p' }].map(change => ({
        personalBridge: { ...bridge, source: { ...bridge.source, ...change } },
      })),
    ]) {
      const invalid = { ...pluginGroupPolicy, ...patch } as SubstituteOwnerTurnPolicy;
      f.state.begin(app, chat, message, invalid);
      f.state.delivered(app, chat, invalid);
    }
    f.state.begin(app, chat, 'om_other', pluginGroupPolicy);
    f.state.begin(app, 'oc_other', message, pluginGroupPolicy);
    await tick();
    expect(f.addReaction).not.toHaveBeenCalled();

    f.begin();
    f.state.begin('cli_other', chat, message, pluginGroupPolicy, 'another');
    await tick();
    const ds = { larkAppId: app, chatId: chat, session: { sessionId: 'session', substitutePersonalBridge: true } } as DaemonSession;
    f.state.endWorkerTurn(ds, 'om_other');
    f.state.endSession('unrelated');
    await tick();
    expect(f.addReaction).toHaveBeenCalledTimes(2);
    expect(f.deleteReaction).not.toHaveBeenCalled();

    f.state.endWorkerTurn(ds, message);
    f.state.endSession('another');
    await tick();
    expect(f.deleteReaction).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['plugin transport with source', { ...pluginGroupPolicy, transport: 'plugin' as const }],
    ['plugin transport without replyPlan source', {
      personal: true,
      transport: 'plugin' as const,
      personalOwner: { openId: ownerOpenId },
      personalBridge: { providerChatId: chat },
    } as SubstituteOwnerTurnPolicy],
    ['Bot WS personal substitute (no bridge)', {
      personal: true,
      transport: 'platform' as const,
      personalOwner: { openId: ownerOpenId },
    } as SubstituteOwnerTurnPolicy],
  ])('unifies %s onto private Bot owner status reactions', async (_label, policy) => {
    const f = fixture({ policy });
    f.state.begin(app, chat, message, policy, 'session', message);
    await tick();
    f.state.delivered(app, chat, policy, message);
    await tick();
    expect(f.ops).toEqual([
      ['add', 'Get', ownerOpenId],
      ['remove', 'rx_private'],
      ['add', 'DONE', ownerOpenId],
    ]);
  });

  it('defers non-interrupted idle endWorkerTurn while worker owner delivery is in flight (normal, same-emoji, and failure)', async () => {
    const ds = {
      larkAppId: app,
      chatId: chat,
      session: { sessionId: 'session', substitutePersonalSession: true, substitutePersonalBridge: true },
    } as DaemonSession;

    // 1. Normal config: idle fires while delivery is in flight -> Get stays until delivered() swaps Get -> DONE.
    const normal = fixture({ policy: nativeP2pPolicy });
    normal.state.begin(app, chat, message, nativeP2pPolicy, 'session', message);
    await tick();
    const finishNormal = normal.state.beginWorkerDelivery(ds, message);
    normal.state.endWorkerTurn(ds, message);
    await tick();
    expect(normal.ops).toEqual([['add', 'Get', ownerOpenId]]);
    normal.state.delivered(app, chat, nativeP2pPolicy, message);
    finishNormal();
    await tick();
    expect(normal.ops).toEqual([
      ['add', 'Get', ownerOpenId],
      ['remove', 'rx_private'],
      ['add', 'DONE', ownerOpenId],
    ]);

    // 2. Same-emoji config: idle fires while delivery is in flight -> Get stays untouched (0 delete, 0 re-add).
    const samePolicy: SubstituteOwnerTurnPolicy = {
      ...nativeP2pPolicy,
      personalReaction: { enabled: true, processingEmoji: 'Get', doneEmoji: 'Get' },
    };
    const same = fixture({ policy: samePolicy });
    same.state.begin(app, chat, message, samePolicy, 'session', message);
    await tick();
    const finishSame = same.state.beginWorkerDelivery(ds, message);
    same.state.endWorkerTurn(ds, message);
    await tick();
    same.state.delivered(app, chat, samePolicy, message);
    finishSame();
    await tick();
    expect(same.ops).toEqual([['add', 'Get', ownerOpenId]]);
    expect(same.deleteReaction).not.toHaveBeenCalled();

    // 3. Delivery fails (never calls delivered): finishDelivery removes Get with zero DONE.
    const failed = fixture({ policy: nativeP2pPolicy });
    failed.state.begin(app, chat, message, nativeP2pPolicy, 'session', message);
    await tick();
    const finishFailed = failed.state.beginWorkerDelivery(ds, message);
    failed.state.endWorkerTurn(ds, message);
    await tick();
    expect(failed.ops).toEqual([['add', 'Get', ownerOpenId]]);
    finishFailed();
    await tick();
    expect(failed.ops).toEqual([['add', 'Get', ownerOpenId], ['remove', 'rx_private']]);
  });

  it('still adds DONE when screen idle fires before deliverFinalOutput even begins', async () => {
    const ds = {
      larkAppId: app,
      chatId: chat,
      session: { sessionId: 'session', substitutePersonalSession: true, substitutePersonalBridge: true },
    } as DaemonSession;
    const f = fixture({ policy: nativeP2pPolicy });
    f.state.begin(app, chat, message, nativeP2pPolicy, 'session', message);
    await tick();
    // Idle fires before final_output arrives -> removes Get, keeps turn open for confirmed delivery.
    f.state.endWorkerTurn(ds, message);
    await tick();
    expect(f.ops).toEqual([['add', 'Get', ownerOpenId], ['remove', 'rx_private']]);
    // Later final_output confirms delivery -> DONE is still added!
    f.state.delivered(app, chat, nativeP2pPolicy, message);
    await tick();
    expect(f.ops).toEqual([
      ['add', 'Get', ownerOpenId],
      ['remove', 'rx_private'],
      ['add', 'DONE', ownerOpenId],
    ]);
  });

  it.each([true, false])('skips unopened processing work for a fast terminal (delivered=%s)', async success => {
    const f = fixture();
    f.begin();
    if (success) f.delivered();
    else f.end();
    await tick();
    expect(f.ops).toEqual(success ? [['add', 'DONE', ownerOpenId]] : []);
  });

  it.each([true, false])('waits only on its own in-flight add (delivered=%s)', async success => {
    const f = fixture({
      add: async input => {
        if (input.emojiType === 'Get') await new Promise(r => setTimeout(r, 750));
        return ok('rx_late');
      },
    });
    f.begin();
    await tick();
    const at = Date.now();
    if (success) expect(f.delivered()).toBeUndefined();
    else expect(f.end()).toBeUndefined();
    expect(Date.now()).toBe(at);
    await vi.advanceTimersByTimeAsync(749);
    expect(f.addReaction).toHaveBeenCalledOnce();
    expect(f.deleteReaction).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.ops.slice(1)).toEqual([
      ['remove', 'rx_late'],
      ...(success ? [['add', 'DONE', ownerOpenId] as ['add', string, string]] : []),
    ]);
  });

  it('does not upgrade a cancelled worker turn on a late partial output', async () => {
    const f = fixture();
    f.begin();
    await tick();
    const ds = { larkAppId: app, chatId: chat, session: { sessionId: 'session', substitutePersonalBridge: true } } as DaemonSession;
    f.state.endWorkerTurn(ds, message, true);
    f.delivered();
    await tick();
    expect(f.ops).toEqual([['add', 'Get', ownerOpenId], ['remove', 'rx_private']]);
  });

  it('retracts pending approval and upgrades only on a subsequent actual final receipt', async () => {
    const f = fixture();
    f.begin();
    await tick();
    f.end();
    await tick();
    expect(f.ops).toEqual([['add', 'Get', ownerOpenId], ['remove', 'rx_private']]);
    f.delivered();
    f.delivered();
    await tick();
    expect(f.ops).toEqual([
      ['add', 'Get', ownerOpenId],
      ['remove', 'rx_private'],
      ['add', 'DONE', ownerOpenId],
    ]);
  });

  it('omits done reaction when doneEmoji is explicitly null (empty config)', async () => {
    const f = fixture({
      reactionConfig: { enabled: true, processingEmoji: 'OnIt', doneEmoji: null },
    });
    f.begin();
    await tick();
    f.delivered();
    await tick();
    expect(f.ops).toEqual([['add', 'OnIt', ownerOpenId], ['remove', 'rx_private']]);
  });

  it('keeps an already-placed reaction in place when processingEmoji === doneEmoji and adds once if skipped/failed', async () => {
    const sameConfig: ResolvedPersonalSubstituteReactionConfig = {
      enabled: true, processingEmoji: 'Get', doneEmoji: 'Get',
    };
    // Case 1: processing already placed -> retain without remove or re-add; late end() must not remove it.
    const slow = fixture({ reactionConfig: sameConfig });
    slow.begin();
    await tick();
    slow.delivered();
    await tick();
    slow.end();
    await tick();
    expect(slow.ops).toEqual([['add', 'Get', ownerOpenId]]);

    // Case 2: delivered arrives while processing add is in-flight -> waits, sees same emoji placed, retains it.
    const inFlight = fixture({
      reactionConfig: sameConfig,
      add: async () => {
        await new Promise(r => setTimeout(r, 300));
        return ok('rx_inflight');
      },
    });
    inFlight.begin();
    await tick();
    inFlight.delivered();
    await vi.advanceTimersByTimeAsync(300);
    expect(inFlight.ops).toEqual([['add', 'Get', ownerOpenId]]);

    // Case 3: fast reply skips processing add -> adds doneEmoji once on delivery.
    const fast = fixture({ reactionConfig: sameConfig });
    fast.begin();
    fast.delivered();
    await tick();
    expect(fast.ops).toEqual([['add', 'Get', ownerOpenId]]);

    // Case 4: approval pause removed processing -> later final delivery adds doneEmoji once.
    const paused = fixture({ reactionConfig: sameConfig });
    paused.begin();
    await tick();
    paused.end();
    await tick();
    paused.delivered();
    await tick();
    expect(paused.ops).toEqual([
      ['add', 'Get', ownerOpenId],
      ['remove', 'rx_private'],
      ['add', 'Get', ownerOpenId],
    ]);
  });

  it('skips all reactions when global toggle is disabled or target Bot sets silentTurnReactions', async () => {
    const disabled = fixture({
      reactionConfig: { enabled: false, processingEmoji: 'Get', doneEmoji: 'DONE' },
    });
    disabled.begin();
    await tick();
    disabled.delivered();
    await tick();
    expect(disabled.ops).toEqual([]);

    const silent = fixture({ silentTurnReactions: true });
    silent.begin();
    await tick();
    silent.delivered();
    await tick();
    expect(silent.ops).toEqual([]);
  });

  describe('unanswered', () => {
    const ds = (messageIds: string[] = [message]) => ({
      larkAppId: app, chatId: chat,
      session: {
        sessionId: 'session', substitutePersonalBridge: true,
        replyTargets: Object.fromEntries(messageIds.map(id => [id, { substituteOwnerPolicy: policyFor(id) }])),
      },
    }) as unknown as DaemonSession;
    const policyFor = (messageId: string): SubstituteOwnerTurnPolicy => ({
      ...nativeGroupPolicy,
      personalBridge: { ...nativeGroupPolicy.personalBridge!, source: { ...nativeGroupPolicy.personalBridge!.source!, messageId } },
    });

    it.each([true, false])('lists accepted turns until they are answered or ended (reactions shown: %s)', async enabled => {
      const { state } = fixture({ reactionConfig: { enabled, processingEmoji: 'Get', doneEmoji: 'DONE' } });
      const session = ds(['om_1', 'om_2', 'om_3']);
      for (const id of ['om_1', 'om_2', 'om_3']) state.begin(app, chat, id, policyFor(id), 'session');
      state.begin(app, chat, 'om_elsewhere', policyFor('om_elsewhere'), 'other session');
      expect(state.unanswered(session)).toEqual(['om_1', 'om_2', 'om_3']);
      state.delivered(app, chat, policyFor('om_1'));
      state.endWorkerTurn(session, 'om_2');
      expect(state.unanswered(session)).toEqual(['om_3']);
      expect(['om_1', 'om_2', 'om_3'].map(id => state.isAnswered(session, id))).toEqual([true, false, false]);
    });

    it('leaves out a turn whose answer is on its way', () => {
      const f = fixture({ policy: policyFor(message) });
      f.begin();
      const finish = f.state.beginWorkerDelivery(ds(), message);
      expect(f.state.unanswered(ds())).toEqual([]);
      finish();
    });

    it('learns a turn accepted before this daemon from its CLI, but not one that already ended', () => {
      const f = fixture({ policy: policyFor(message) });
      f.state.track(ds(), message);
      expect(f.state.unanswered(ds())).toEqual([message]);
      f.end();
      f.state.track(ds(), message);
      expect(f.state.unanswered(ds())).toEqual([]);
      expect(f.ops).toEqual([]);
    });
  });

  it('freezes per-turn reaction config from policy.personalReaction across live config changes', async () => {
    let live: ResolvedPersonalSubstituteReactionConfig = {
      enabled: true, processingEmoji: 'OnIt', doneEmoji: 'THUMBSUP',
    };
    const ops: string[] = [];
    const state = new PersonalSubstituteReactions({
      addReaction: async input => { ops.push(`add:${input.emojiType}`); return ok('rx_frozen'); },
      deleteReaction: async input => { ops.push(`del:${input.reactionId}`); return ok(); },
      getBotConfig: id => ({ larkAppId: id, larkAppSecret: 's' }),
      readReactionConfig: () => live,
    });
    const frozenPolicy: SubstituteOwnerTurnPolicy = {
      ...pluginGroupPolicy,
      personalReaction: { enabled: true, processingEmoji: 'OnIt', doneEmoji: 'THUMBSUP' },
    };
    state.begin(app, chat, message, frozenPolicy, 'session');
    await tick();
    live = { enabled: false, processingEmoji: 'Get', doneEmoji: null };
    state.delivered(app, chat, frozenPolicy);
    await tick();
    expect(ops).toEqual(['add:OnIt', 'del:rx_frozen', 'add:THUMBSUP']);
  });

  it('retries the exact processing reaction removal before adding DONE after a transient failure', async () => {
    let attempts = 0;
    const f = fixture({
      del: async () => {
        attempts += 1;
        return attempts === 1
          ? { ok: false, code: 'lark_reaction_http_429', providerAttempted: true }
          : ok();
      },
    });
    f.begin();
    await tick();
    f.delivered();
    await tick();
    expect(f.deleteReaction).toHaveBeenCalledTimes(1);
    expect(f.addReaction).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(f.deleteReaction).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.deleteReaction).toHaveBeenCalledTimes(2);
    expect(f.deleteReaction.mock.calls.map(([input]) => input.reactionId)).toEqual(['rx_private', 'rx_private']);
    expect(f.ops).toEqual([
      ['add', 'Get', ownerOpenId],
      ['remove', 'rx_private'],
      ['remove', 'rx_private'],
      ['add', 'DONE', ownerOpenId],
    ]);
  });

  it('keeps DONE suppressed when bounded processing cleanup cannot be confirmed', async () => {
    const f = fixture({
      del: async () => ({ ok: false, code: 'lark_reaction_http_429', providerAttempted: true }),
    });
    f.begin();
    await tick();
    f.delivered();
    await vi.advanceTimersByTimeAsync(60_000);
    const attempts = f.deleteReaction.mock.calls.length;
    expect(attempts).toBeGreaterThan(1);
    expect(f.addReaction).toHaveBeenCalledTimes(1);
    expect(f.ops.filter(op => op[0] === 'add' && op[1] === 'DONE')).toEqual([]);
    expect(f.deleteReaction.mock.calls.every(([input]) => input.reactionId === 'rx_private')).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    f.end();
    f.state.endSession('session');
    await tick();
    expect(f.deleteReaction).toHaveBeenCalledTimes(attempts);
    expect(f.addReaction).toHaveBeenCalledTimes(1);
  });

  it('aborts a stuck add without guessing which reaction to remove', async () => {
    const f = fixture({
      add: async input => input.emojiType === 'Get'
        ? new Promise(() => {})
        : ok('rx_done'),
    });
    f.begin();
    await tick();
    f.delivered();
    const first = f.addReaction.mock.calls[0][0];
    await vi.advanceTimersByTimeAsync(first.timeoutMs! + 1);
    expect(first.signal?.aborted).toBe(true);
    expect(f.deleteReaction).not.toHaveBeenCalled();
    expect(f.ops).toEqual([['add', 'Get', ownerOpenId], ['add', 'DONE', ownerOpenId]]);
  });

  it.each([
    'missing_bot_user_scope',
    'bot_user_token_unavailable',
    'lark_reaction_http_429',
    'lark_reaction_rejected',
    'throw',
    'no_handle',
  ] as const)('isolates one-shot faults gracefully without logging PII or upstream details (%s)', async fault => {
    const log = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const f = fixture({
      add: async () => {
        if (fault === 'throw') throw new Error('SYNTHETIC_BODY');
        if (fault === 'no_handle') return ok();
        return { ok: false, code: fault, providerAttempted: fault !== 'missing_bot_user_scope' };
      },
    });
    f.begin();
    await tick();
    f.delivered();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.deleteReaction).not.toHaveBeenCalled();
    expect(f.ops).toEqual([['add', 'Get', ownerOpenId], ['add', 'DONE', ownerOpenId]]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/SYNTHETIC_BODY|om_question|oc_fixture|cli_synthetic|ou_owner_fixture/);
  });

  it('withdraws unconfirmed work once even if a terminal never arrives', async () => {
    const f = fixture();
    f.begin();
    await tick();
    await vi.advanceTimersByTimeAsync(24 * 3600_000);
    f.end();
    await tick();
    expect(f.ops).toEqual([['add', 'Get', ownerOpenId], ['remove', 'rx_private']]);
  });
});
