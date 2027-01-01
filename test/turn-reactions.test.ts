import { beginFinalOutputDelivery } from '../src/core/final-output-delivery-drain.js';
/**
 * Two-phase turn reactions (auto-on for card-off sessions, i.e. streaming card disabled):
 *   - noteTurnReceived(ds, msgId): react 冲! (GoGoGo) the instant a user message
 *     is accepted for the session, tracked per-message in ds.pendingAckReactions.
 *   - finishTurnReactions(ds): when the worker next goes idle, flip every pending
 *     ✋ to ✅ (DONE) and clear the list.
 *
 * Binding the "received" reaction to the message (not a worker status edge) is
 * what makes type-ahead / busy-batched messages each get their own reaction —
 * the regression this test locks (Codex review of the patch-removal change).
 *
 * Run:  pnpm vitest run test/turn-reactions.test.ts
 */
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const mocks = vi.hoisted(() => ({
  addReaction: vi.fn(),
  removeReaction: vi.fn(),
  publishTurnCliIdentity: vi.fn(),
}));

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(() => ({
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return { ...actual, addReaction: mocks.addReaction, removeReaction: mocks.removeReaction };
});

vi.mock('../src/core/turn-cli-identity.js', async () => {
  const actual = await vi.importActual<any>('../src/core/turn-cli-identity.js');
  return { ...actual, publishTurnCliIdentity: mocks.publishTurnCliIdentity };
});

import { personalSubstituteReactions } from '../src/core/personal-substitute-reactions.js';
import * as ownerBotUserSend from '../src/core/owner-bot-user-send.js';
import { getBot, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { noteTurnReceived, __testOnly_claimNewDaemonSession as claimNewDaemonSession } from '../src/daemon.js';
import { observeAutoWorktreeOpeningReaction } from '../src/core/turn-reaction-receipt.js';
import { OncallGroupStore } from '../src/services/oncall-group-store.js';
import { getSubstituteRoute, recordSubstituteRoute, recordSubstituteRouteReply } from '../src/services/substitute-route-audit.js';
import * as sessionStore from '../src/services/session-store.js';
import {
  initWorkerPool,
  __testOnly_finishTurnReactions as finishTurnReactions,
  __testOnly_setupWorkerHandlers,
} from '../src/core/worker-pool.js';
import type { DaemonSession } from '../src/core/types.js';
import { noteDiagnosticFinal } from '../src/core/turn-outcome.js';

const APP = 'reaction_app';

function makeDs(over: Partial<DaemonSession> = {}): DaemonSession {
  // status:'active' is required by the screen_update handler's ownsLifecycleMutation
  // guard (added with the ZMX lifecycle-ownership work). Without it every
  // screen_update breaks before lastScreenStatus updates, so the behavioral
  // working→idle / working→limited flip tests below never see a real edge.
  const session: any = { sessionId: 'sess-' + Math.random().toString(36).slice(2), chatId: 'oc_x', rootMessageId: 'om_root', status: 'active' };
  return { session, larkAppId: APP, chatId: 'oc_x', scope: 'chat', ...over } as unknown as DaemonSession;
}

// Reactions are auto-on for card-off sessions, so the gate is driven by
// disableStreamingCard (streaming card on → no reactions; off → reactions).
function registerWith(reactionsOn: boolean, opts: { silentTurnReactions?: boolean; receivedReactionEmoji?: string; doneReactionEmoji?: string; replyCardMode?: 'legacy' | 'unified' } = {}) {
  registerBot({
    larkAppId: APP,
    larkAppSecret: 's',
    cliId: 'claude-code',
    allowedUsers: ['ou_o'],
    disableStreamingCard: reactionsOn || undefined,
    replyCardMode: opts.replyCardMode,
    silentTurnReactions: opts.silentTurnReactions || undefined,
    receivedReactionEmoji: opts.receivedReactionEmoji,
    doneReactionEmoji: opts.doneReactionEmoji,
  });
}

describe('two-phase turn reactions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.publishTurnCliIdentity.mockResolvedValue([]);
    process.env.SESSION_DATA_DIR = mkdtempSync(join(tmpdir(), 'botmux-react-'));
    sessionStore.init(APP);
    mocks.addReaction.mockImplementation(async (_app: string, msgId: string) => `rid_${msgId}`);
    mocks.removeReaction.mockResolvedValue(undefined);
  });

  it.each(['legacy', 'unified'] as const)('persists %s session boundaries before any first card is published', async replyCardMode => {
    registerWith(false, { replyCardMode });
    getBot(APP).config.oncallGroup = { enabled: true, chatIds: ['oc_x'] };
    const ds = makeDs({ chatType: 'group', scope: 'thread' });
    await noteTurnReceived(ds, 'om_newquestion');
    // Reopen the store: boundary survives even without a published source/card.
    const store = new OncallGroupStore(process.env.SESSION_DATA_DIR!);
    expect(store.latest(APP, ds.session.sessionId)).toBeUndefined();
    const boundary = store.otherSessionScope({ appId: APP, sessionId: 'old-session', chatId: 'oc_x',
      rootId: 'om_root', questionId: 'om_oldquestion', messageId: 'om_oldreply', answer: '' });
    expect([...boundary.starts]).toEqual(['om_newquestion']);
    expect([...boundary.messages]).toEqual(['om_newquestion']);
    expect(mocks.addReaction).not.toHaveBeenCalled();
  });

  it.each(['legacy', 'unified'] as const)('isolates %s initial turns while waiting for repo selection or worktree creation', async replyCardMode => {
    registerWith(false, { replyCardMode });
    getBot(APP).config.oncallGroup = { enabled: true, chatIds: ['oc_x'] };
    const registry = new Map<string, DaemonSession>();
    const ds = makeDs({ chatType: 'group', scope: 'thread', pendingRepo: true, pendingTurnId: 'om_newquestion' });
    expect((await claimNewDaemonSession(registry, ds)).accepted).toBe(true);
    const store = new OncallGroupStore(process.env.SESSION_DATA_DIR!);
    expect([...store.otherSessionScope({ appId: APP, sessionId: 'old-session', chatId: 'oc_x',
      rootId: 'om_root', questionId: 'om_oldquestion', messageId: 'om_oldreply', answer: '' }).starts]).toEqual(['om_newquestion']);
    // Later acceptance must retain the same turn number, not count it twice.
    await noteTurnReceived(ds, 'om_newquestion');
    expect(store.registerTurn(APP, ds.session.sessionId, 'om_newquestion')).toBe(1);
    expect(store.registerTurn(APP, ds.session.sessionId, 'om_secondquestion')).toBe(2);
  });

  it('binds substitute audit to the accepted session after a registration collision', async () => {
    const appId = 'cli_audit_claim';
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture', cliId: 'claude-code', allowedUsers: ['ou_fixture'] });
    const canonical = makeDs({ larkAppId: appId, chatType: 'group' });
    const scratch = makeDs({ larkAppId: appId, chatType: 'group' });
    const dataDir = config.session.dataDir;
    const messageId = 'om_question';
    const registry = new Map<string, DaemonSession>();
    expect((await claimNewDaemonSession(registry, canonical)).accepted).toBe(true);
    recordSubstituteRoute(dataDir, appId, {
      messageId, chatId: canonical.chatId, reason: 'classifier_handle', ignored: false,
    });
    beginReplyTargetTurn(scratch, messageId, messageId, undefined, { substitute: true, sourceMessageId: messageId });
    expect(await claimNewDaemonSession(registry, scratch)).toMatchObject({ accepted: false, owner: canonical });
    expect(getSubstituteRoute(dataDir, appId, messageId)).toMatchObject({ status: 'passed', sessionId: null });
    beginReplyTargetTurn(canonical, messageId, messageId, undefined, { substitute: true, sourceMessageId: messageId });
    await noteTurnReceived(canonical, messageId);
    recordSubstituteRouteReply(dataDir, appId, canonical.chatId, canonical.session.sessionId, messageId, 'om_final');
    expect(getSubstituteRoute(dataDir, appId, messageId)).toMatchObject({
      status: 'answered', sessionId: canonical.session.sessionId, replyMessageId: 'om_final',
    });
  });

  it('用户身份刷新期间展示收到表情，身份就绪后完成接收登记', async () => {
    registerWith(true);
    getBot(APP).config.triggerUserAuth = { enabled: true, tools: ['lark-cli'] };
    const ds = makeDs();
    let releaseIdentity!: () => void;
    mocks.publishTurnCliIdentity.mockImplementationOnce(() => new Promise<void>(resolve => {
      releaseIdentity = resolve;
    }));
    let accepted = false;
    const receiving = noteTurnReceived(ds, 'om_slow_auth').then(() => { accepted = true; });

    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_slow_auth', 'GoGoGo');
    await vi.waitFor(() => expect(mocks.publishTurnCliIdentity).toHaveBeenCalledTimes(1));
    expect(accepted).toBe(false);
    expect(ds.pendingAckReactions ?? []).toEqual([]);
    await finishTurnReactions(ds);
    expect(mocks.removeReaction).toHaveBeenCalledTimes(0);

    releaseIdentity();
    await receiving;
    expect(accepted).toBe(true);
    expect(ds.pendingAckReactions).toEqual([{ messageId: 'om_slow_auth', reactionId: 'rid_om_slow_auth' }]);
    await finishTurnReactions(ds);
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_slow_auth', 'rid_om_slow_auth');
  });

  it('连续两位发送者分别按消息绑定本轮身份', async () => {
    registerWith(true);
    getBot(APP).config.triggerUserAuth = { enabled: true, tools: ['lark-cli'] };
    const ds = makeDs();
    ds.session.replyTargets = {
      om_user_a: { rootMessageId: 'om_user_a', senderOpenId: 'ou_user_a', participants: [{ openId: 'ou_user_a', isBot: false }], updatedAt: new Date().toISOString() },
      om_user_b: { rootMessageId: 'om_user_b', senderOpenId: 'ou_user_b', participants: [{ openId: 'ou_user_b', isBot: false }], updatedAt: new Date().toISOString() },
    };
    await Promise.all([noteTurnReceived(ds, 'om_user_a'), noteTurnReceived(ds, 'om_user_b')]);
    expect(mocks.publishTurnCliIdentity).toHaveBeenCalledWith(expect.objectContaining({
      turnId: 'om_user_a', senderOpenId: 'ou_user_a',
    }));
    expect(mocks.publishTurnCliIdentity).toHaveBeenCalledWith(expect.objectContaining({
      turnId: 'om_user_b', senderOpenId: 'ou_user_b',
    }));
    expect(ds.pendingAckReactions?.map(entry => entry.messageId).sort()).toEqual(['om_user_a', 'om_user_b']);
  });

  it.each(['card', 'silent', 'comment', 'duplicate', 'failed'])(
    '接收路径 %s 完成本轮身份准备', async path => {
      registerWith(path !== 'card', { silentTurnReactions: path === 'silent' });
      getBot(APP).config.triggerUserAuth = { enabled: true, tools: ['lark-cli'] };
      const ds = makeDs();
      if (path === 'duplicate') ds.pendingAckReactions = [{ messageId: 'om_auth', reactionId: 'existing' }];
      if (path === 'failed') mocks.addReaction.mockRejectedValueOnce(new Error('transport'));
      await noteTurnReceived(ds, path === 'comment' ? 'comment_auth' : 'om_auth');
      expect(mocks.publishTurnCliIdentity).toHaveBeenCalledTimes(1);
    },
  );

  it('streaming card on (default): no reaction on receipt', async () => {
    registerWith(false);
    const ds = makeDs();
    await noteTurnReceived(ds, 'om_a');
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions ?? []).toEqual([]);
    expect(ds.turnReceivedAtMs).toBeUndefined();
    getBot(APP).config.showReplyTiming = true;
    await noteTurnReceived(ds, 'om_b', undefined, undefined, 'om_actual_turn');
    expect(ds.turnReceivedAtMs?.get('om_actual_turn')).toEqual(expect.any(Number));
    expect(ds.turnReceivedAtMs?.has('om_b')).toBe(false);
  });

  it.each(['codex', 'codex-app'] as const)('records turn admission time for %s task-progress scoping without reply timing', async cliId => {
    registerWith(false);
    expect(getBot(APP).config.showReplyTiming).not.toBe(true);
    const ds = makeDs();
    (ds.session as any).cliId = cliId;
    await noteTurnReceived(ds, 'om_codex_turn');
    expect(ds.turnReceivedAtMs?.get('om_codex_turn')).toEqual(expect.any(Number));
  });

  it('does not record admission time for a non-Codex CLI when reply timing is off', async () => {
    registerWith(false);
    const ds = makeDs();
    (ds.session as any).cliId = 'claude-code';
    await noteTurnReceived(ds, 'om_claude_turn');
    expect(ds.turnReceivedAtMs).toBeUndefined();
  });

  it.each([true, false])('unified replies retain the independent status-card reaction gate (off=%s)', async statusOff => {
    registerWith(statusOff, { replyCardMode: 'unified' });
    const ds = makeDs();
    await noteTurnReceived(ds, 'om_status_toggle');
    expect(mocks.addReaction).toHaveBeenCalledTimes(statusOff ? 1 : 0);
  });

  it('Plan B: a meeting-agent session reacts to plain user turns like any card-off session', async () => {
    registerWith(true);
    const ds = makeDs({
      pendingAckReactions: [{ messageId: 'om_old', reactionId: 'rid_old' }],
    });
    // The vcMeetingReceiver marker is now pure delivery metadata. A plain user
    // message (no stamped meeting @mention origin) is an ordinary turn, so it
    // gets the ✋ on receipt and its pending ✋ settle to ✅ on idle.
    ds.session.vcMeetingReceiver = {
      listenerAppId: 'listener-app',
      meetingId: 'meeting-1',
      memberId: 'member-1',
      memberEpoch: 1,
    };

    await noteTurnReceived(ds, 'om_new');
    await finishTurnReactions(ds);

    // ✋ added on the new user message; the stale + new pending entries settle.
    expect(mocks.addReaction).toHaveBeenCalled();
    expect(mocks.removeReaction).toHaveBeenCalled();
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('reacts 冲! (GoGoGo) on each accepted message and dedups by message id', async () => {
    registerWith(true);
    const ds = makeDs();
    await noteTurnReceived(ds, 'om_a');
    await noteTurnReceived(ds, 'om_a'); // same message — must not double-react
    await noteTurnReceived(ds, 'om_b');
    expect(mocks.addReaction).toHaveBeenCalledTimes(2);
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'GoGoGo');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_b', 'GoGoGo');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a', 'om_b']);
  });

  it('never creates Bot reactions for a personal bridge session even with card-off reactions enabled', async () => {
    registerWith(true);
    const ds = makeDs();
    ds.session.substitutePersonalBridge = true;
    await noteTurnReceived(ds, 'om_question', undefined, undefined, undefined, 'Get');
    ds.worker = Object.assign(new EventEmitter(), { killed: false }) as unknown as DaemonSession['worker'];
    observeAutoWorktreeOpeningReaction(ds, 'om_auto', 'om_auto', () => true).onAdmission?.('accepted');
    expect(ds.pendingAckReactions).toBeUndefined();
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(mocks.removeReaction).not.toHaveBeenCalled();
  });

  it('can use Get as the received reaction for substitute turns', async () => {
    registerWith(true);
    const ds = makeDs();

    await noteTurnReceived(ds, 'om_sub', undefined, undefined, undefined, 'Get');

    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_sub', 'Get');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_sub']);
  });

  it('uses a configured received emoji for both substitute and ordinary turns', async () => {
    registerWith(true, { receivedReactionEmoji: 'THUMBSUP' });
    const ds = makeDs();

    await noteTurnReceived(ds, 'om_sub_custom', undefined, undefined, undefined, 'Get');
    await noteTurnReceived(ds, 'om_normal_custom');

    expect(mocks.addReaction).toHaveBeenNthCalledWith(1, APP, 'om_sub_custom', 'THUMBSUP');
    expect(mocks.addReaction).toHaveBeenNthCalledWith(2, APP, 'om_normal_custom', 'THUMBSUP');
  });

  it('substitute turn is card-off even when streaming card is globally enabled', async () => {
    registerWith(false);
    const ds = makeDs({
      currentReplyTarget: { rootMessageId: 'om_trigger', turnId: 'om_a', updatedAt: new Date().toISOString(), substitute: true },
    });

    await noteTurnReceived(ds, 'om_a');

    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'GoGoGo');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a']);
  });

  it('queued substitute turn A stays card-off after normal turn B overwrote the slot (per-turn gate)', async () => {
    registerWith(false);
    const ds = makeDs({
      // Slot points at the LATEST turn (normal B); the executing turn A is a
      // substitute turn recorded in the per-turn map.
      currentReplyTarget: { rootMessageId: 'om_b', turnId: 'om_b', updatedAt: new Date().toISOString() },
      session: {
        sessionId: 'sess-ab', chatId: 'oc_x', rootMessageId: 'om_root',
        replyTargets: {
          om_a: { rootMessageId: 'om_trigger_a', updatedAt: new Date().toISOString(), substitute: true },
          om_b: { rootMessageId: 'om_b', updatedAt: new Date().toISOString() },
        },
      },
    });

    await noteTurnReceived(ds, 'om_a');

    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'GoGoGo');
  });

  it('reverse order: normal turn A keeps its card after substitute turn B overwrote the slot', async () => {
    registerWith(false);
    const ds = makeDs({
      currentReplyTarget: { rootMessageId: 'om_trigger_b', turnId: 'om_b', updatedAt: new Date().toISOString(), substitute: true },
      session: {
        sessionId: 'sess-ba', chatId: 'oc_x', rootMessageId: 'om_root',
        replyTargets: {
          om_a: { rootMessageId: 'om_a', updatedAt: new Date().toISOString() },
          om_b: { rootMessageId: 'om_trigger_b', updatedAt: new Date().toISOString(), substitute: true },
        },
      },
    });

    await noteTurnReceived(ds, 'om_a');

    // Normal turn A is card-on → no ack reaction for it, even though the slot
    // currently belongs to substitute turn B.
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions ?? []).toEqual([]);
  });

  it('a later non-substitute turn in the same session gets the streaming card back (no session latch)', async () => {
    registerWith(false);
    const ds = makeDs({
      // A direct @bot turn overwrote the reply target: substitute flag gone.
      currentReplyTarget: { rootMessageId: 'om_direct', turnId: 'om_b', updatedAt: new Date().toISOString() },
    });

    await noteTurnReceived(ds, 'om_b');

    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions ?? []).toEqual([]);
  });

  it('silentTurnReactions suppresses receipt reactions in card-off sessions', async () => {
    registerWith(true, { silentTurnReactions: true });
    const ds = makeDs();

    await noteTurnReceived(ds, 'om_a');

    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions ?? []).toEqual([]);
  });

  it('silentTurnReactions is a no-op when the streaming card is on (gate order)', async () => {
    // Card-on already early-returns before the silent gate, so the flag must not
    // perturb card-on behavior — same outcome as a plain card-on session.
    registerWith(false, { silentTurnReactions: true });
    const ds = makeDs();

    await noteTurnReceived(ds, 'om_a');

    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions ?? []).toEqual([]);
  });

  it('skips non-message ids (doc-comment id / chat anchor cannot carry a reaction)', async () => {
    registerWith(true);
    const ds = makeDs();
    await noteTurnReceived(ds, 'comment_123');
    await noteTurnReceived(ds, 'oc_chat');
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions ?? []).toEqual([]);
  });

  it('type-ahead: two messages while busy each get 冲! then both flip to ✅ at idle', async () => {
    registerWith(true);
    const ds = makeDs();
    // B arrives while A is still being processed — no second working edge, but
    // each accepted message still gets its own ✋ because we bind to the message.
    await noteTurnReceived(ds, 'om_a');
    await noteTurnReceived(ds, 'om_b');
    expect(mocks.addReaction).toHaveBeenCalledTimes(2);

    mocks.addReaction.mockClear();
    await finishTurnReactions(ds);

    // Each ✋ removed and replaced with ✅ DONE — neither message is left behind.
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_a', 'rid_om_a');
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_b', 'rid_om_b');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('silentTurnReactions clears pending received reactions without adding DONE', async () => {
    registerWith(true, { silentTurnReactions: true });
    const ds = makeDs({
      pendingAckReactions: [
        { messageId: 'om_a', reactionId: 'rid_om_a' },
        { messageId: 'om_b', reactionId: 'rid_om_b' },
      ],
    });

    await finishTurnReactions(ds);

    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_a', 'rid_om_a');
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_b', 'rid_om_b');
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('does not register an in-flight ✋ that a concurrent idle could DONE prematurely', async () => {
    registerWith(true);
    const ds = makeDs();
    // addReaction for B hangs until released — simulating a slow Lark round-trip
    // while a previous turn finishes.
    let releaseB!: (v: string) => void;
    const bPending = new Promise<string>((r) => { releaseB = r; });
    mocks.addReaction.mockReturnValueOnce(bPending as any);

    const notePromise = noteTurnReceived(ds, 'om_b'); // in flight, not yet awaited

    // A previous turn's idle fires while addReaction(om_b) is still pending.
    await finishTurnReactions(ds);
    // om_b is NOT registered yet → no premature DONE, list stays empty.
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(ds.pendingAckReactions ?? []).toEqual([]);

    // addReaction resolves → only now does om_b register.
    releaseB('rid_om_b');
    await notePromise;
    expect(ds.pendingAckReactions?.map((a) => a.messageId)).toEqual(['om_b']);

    // om_b's own idle now flips it to ✅ exactly once.
    await finishTurnReactions(ds);
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_b', 'rid_om_b');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it.each(['traex', 'codex', 'pi', 'grok'] as const)('%s waits for delivery outcome instead of screen idle', async cliId => {
    registerWith(true);
    getBot(APP).config.cliId = cliId;
    const ds = makeDs();
    await noteTurnReceived(ds, 'om_empty');
    mocks.addReaction.mockClear();
    await finishTurnReactions(ds);
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(mocks.removeReaction).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions).toHaveLength(1);
    await finishTurnReactions(ds, { turnId: 'om_empty', delivered: false, owns: () => true });
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_empty', 'rid_om_empty');
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('a delivered terminal settles only its own turn, preserving queued acknowledgements', async () => {
    registerWith(true);
    getBot(APP).config.cliId = 'traex';
    const ds = makeDs();
    await noteTurnReceived(ds, 'om_first');
    await noteTurnReceived(ds, 'om_next');
    mocks.addReaction.mockClear();
    await finishTurnReactions(ds, { turnId: 'om_first', delivered: true, owns: () => true });
    expect(mocks.addReaction.mock.calls).toEqual([[APP, 'om_first', 'DONE']]);
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_next']);
    await finishTurnReactions(ds, { turnId: 'om_first', delivered: true, owns: () => true });
    expect(mocks.addReaction).toHaveBeenCalledTimes(1);
  });

  it('binds substitute trigger reactions to the actual execution turn', async () => {
    registerWith(true);
    getBot(APP).config.cliId = 'traex';
    const ds = makeDs();
    await noteTurnReceived(ds, 'om_trigger', undefined, undefined, 'om_actual_turn');
    mocks.addReaction.mockClear();
    await finishTurnReactions(ds, { turnId: 'om_trigger', delivered: true, owns: () => true });
    expect(mocks.addReaction).not.toHaveBeenCalled();
    await finishTurnReactions(ds, { turnId: 'om_actual_turn', delivered: true, owns: () => true });
    expect(mocks.addReaction.mock.calls).toEqual([[APP, 'om_trigger', 'DONE']]);
  });

  it('does not publish success when worker ownership changes during received-reaction removal', async () => {
    registerWith(true);
    getBot(APP).config.cliId = 'traex';
    const ds = makeDs();
    await noteTurnReceived(ds, 'om_a');
    mocks.addReaction.mockClear();
    let owns = true;
    mocks.removeReaction.mockImplementationOnce(async () => { owns = false; });
    await finishTurnReactions(ds, { turnId: 'om_a', delivered: true, owns: () => owns });
    expect(mocks.addReaction).not.toHaveBeenCalled();
  });

  it('deferred-worktree receipt: replaced worker is removed but never gets DONE at the idle edge', async () => {
    registerWith(true);
    const firstWorker = Object.assign(new EventEmitter(), { killed: false });
    const ds = makeDs({ worker: firstWorker as unknown as DaemonSession['worker'] });
    const options = observeAutoWorktreeOpeningReaction(ds, 'om_auto', 'om_auto', () => true);
    expect(options.preserveResumeImportSettlement).toBe(true);
    options.onAdmission?.('accepted');
    expect(ds.pendingAckReactions).toHaveLength(1);
    // A refork replaces ds.worker before the old child's 'close' event lands.
    ds.worker = Object.assign(new EventEmitter(), { killed: false }) as unknown as DaemonSession['worker'];
    await finishTurnReactions(ds);
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_auto', 'rid_om_auto');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_auto', 'DONE');
  });

  it('deferred-worktree receipt: the current worker still flips to DONE', async () => {
    registerWith(true);
    const worker = Object.assign(new EventEmitter(), { killed: false });
    const ds = makeDs({ worker: worker as unknown as DaemonSession['worker'] });
    const options = observeAutoWorktreeOpeningReaction(ds, 'om_auto_ok', 'om_auto_ok', () => true);
    options.onAdmission?.('accepted');
    await finishTurnReactions(ds);
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_auto_ok', 'rid_om_auto_ok');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_auto_ok', 'DONE');
  });

  it('finishTurnReactions with no pending acks is a no-op', async () => {
    const ds = makeDs();
    await finishTurnReactions(ds);
    expect(mocks.removeReaction).not.toHaveBeenCalled();
    expect(mocks.addReaction).not.toHaveBeenCalled();
  });

  it('custom emoji: bots.json overrides the received / done emoji_type', async () => {
    registerWith(true, { receivedReactionEmoji: 'OK', doneReactionEmoji: 'Thumbsup' });
    const ds = makeDs();

    await noteTurnReceived(ds, 'om_a');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'OK');

    mocks.addReaction.mockClear();
    await finishTurnReactions(ds);
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'Thumbsup');
  });

  it('received == done emoji: turn-end keeps the marker unchanged (Pi premature-idle guard)', async () => {
    // Both configured to GoGoGo — a premature idle removes then re-adds the same
    // 冲!, so a misleading ✅ never appears even if idle fires mid-turn.
    registerWith(true, { receivedReactionEmoji: 'GoGoGo', doneReactionEmoji: 'GoGoGo' });
    const ds = makeDs();

    await noteTurnReceived(ds, 'om_a');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'GoGoGo');

    mocks.addReaction.mockClear();
    await finishTurnReactions(ds);
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_a', 'rid_om_a');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'GoGoGo');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'DONE');
  });

  it('uses a changed completion emoji for an in-flight turn without revisiting its received marker', async () => {
    registerWith(true, { receivedReactionEmoji: 'Get', doneReactionEmoji: 'DONE' });
    const ds = makeDs();
    await noteTurnReceived(ds, 'om_settings_change');
    expect(mocks.addReaction).toHaveBeenLastCalledWith(APP, 'om_settings_change', 'Get');
    getBot(APP).config.doneReactionEmoji = 'THUMBSUP';
    expect(mocks.removeReaction).not.toHaveBeenCalled();
    await finishTurnReactions(ds);
    expect(mocks.addReaction).toHaveBeenLastCalledWith(APP, 'om_settings_change', 'THUMBSUP');
  });
});

/**
 * Behavioral pin for PR #633 review P2: card-off finishTurnReactions requires a
 * working→idle edge. Argv cold-start (Pi/MTR) must seed working before idle
 * (worker side); daemon-side, bare undefined→idle must NOT flip, while the
 * seeded working→idle sequence must.
 */
describe('turn reaction screen_update behavioral gate', () => {
  function makeFakeWorker() {
    const worker = new EventEmitter() as any;
    worker.killed = false;
    worker.send = vi.fn();
    worker.kill = vi.fn();
    worker.pid = 4242;
    worker.stdout = new EventEmitter();
    worker.stderr = new EventEmitter();
    return worker;
  }

  async function flush(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 0));
    // finishTurnReactions is fire-and-forget void; wait a tick for awaits
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.publishTurnCliIdentity.mockResolvedValue([]);
    process.env.SESSION_DATA_DIR = mkdtempSync(join(tmpdir(), 'botmux-react-behav-'));
    sessionStore.init(APP);
    mocks.addReaction.mockImplementation(async (_app: string, msgId: string) => `rid_${msgId}`);
    mocks.removeReaction.mockResolvedValue(undefined);
    registerWith(true);
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
  });

  it('older delivered turn still gets DONE after newer terminal', async () => {
    getBot(APP).config.cliId = 'traex';
    const session = sessionStore.createSession('oc_x', 'om_root', 'overlap', 'group', 'chat');
    const worker = makeFakeWorker();
    const ds = makeDs({ session, worker, workerPort: 9999, pendingAckReactions: [
      { messageId: 'om_old', reactionId: 'rid_old' },
      { messageId: 'om_new', reactionId: 'rid_new' },
    ] });
    __testOnly_setupWorkerHandlers(ds, worker);
    const release = beginFinalOutputDelivery(ds, 'om_old');
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_old', status: 'completed' });
    await flush();
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_new', status: 'completed' });
    await flush();
    expect(ds.session.lastTurn?.turnId).toBe('om_new');
    ds.turnTerminalCarriers = new Map([['om_old', { messageId: 'om_answer', kind: 'non_patchable', responseKind: 'final' }]]);
    release();
    await flush();
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_old', 'rid_old');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_old', 'DONE');
  });

  it.each(['cancelled', 'failed', 'completed'] as const)('withdraws a personal ack on %s without a platform receipt', async status => {
    getBot(APP).config.cliId = 'traex';
    const session = sessionStore.createSession('oc_x', 'om_root', 'fixture', 'group', 'chat');
    session.substitutePersonalBridge = true;
    const worker = makeFakeWorker();
    const ds = makeDs({ session, worker, workerPort: 9999 });
    const turnId = 'om_personal_' + status;
    const ops: Array<[string, string]> = [];
    const addSpy = vi.spyOn(ownerBotUserSend, 'addOwnerReactionViaPrivateBot').mockImplementation(async input => {
      ops.push(['add', input.emojiType]);
      return { ok: true, reactionId: 'rx_created' };
    });
    const delSpy = vi.spyOn(ownerBotUserSend, 'deleteOwnerReactionViaPrivateBot').mockImplementation(async input => {
      ops.push(['remove', input.reactionId]);
      return { ok: true };
    });
    try {
      __testOnly_setupWorkerHandlers(ds, worker);
      personalSubstituteReactions.begin(APP, ds.chatId, turnId, {
        personal: true,
        transport: 'platform',
        personalOwner: { openId: 'ou_owner_fixture' },
        personalBridge: {
          providerChatId: ds.chatId,
          source: { chatType: 'group', messageId: turnId, internal: true },
        },
      }, session.sessionId);
      await flush();
      worker.emit('message', { type: 'turn_terminal', sessionId: session.sessionId, turnId, status });
      await flush();
      expect(ops).toEqual([['add', 'Get'], ['remove', 'rx_created']]);
      expect(mocks.addReaction).not.toHaveBeenCalled();
      expect(mocks.removeReaction).not.toHaveBeenCalled();
    } finally {
      addSpy.mockRestore();
      delSpy.mockRestore();
    }
  });

  it('delivered partial output never becomes DONE', async () => {
    getBot(APP).config.cliId = 'traex';
    const session = sessionStore.createSession('oc_x', 'om_root', 'cancel', 'group', 'chat');
    const worker = makeFakeWorker();
    const ds = makeDs({ session, worker, workerPort: 9999, pendingAckReactions: [{ messageId: 'om_stop', reactionId: 'rid_stop' }],
      turnTerminalCarriers: new Map([['om_stop', { messageId: 'om_partial', kind: 'non_patchable', responseKind: 'final' }]]) });
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_stop', status: 'cancelled' });
    await flush();
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_stop', 'rid_stop');
    expect(mocks.addReaction).not.toHaveBeenCalled();
  });

  it('old completion after worker swap cannot settle reactions', async () => {
    getBot(APP).config.cliId = 'traex';
    const session = sessionStore.createSession('oc_x', 'om_root', 'generation', 'group', 'chat');
    const worker = makeFakeWorker();
    const ds = makeDs({ session, worker, workerPort: 9999, pendingAckReactions: [{ messageId: 'om_old', reactionId: 'rid_old' }] });
    __testOnly_setupWorkerHandlers(ds, worker);
    const release = beginFinalOutputDelivery(ds, 'om_old');
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_old', status: 'completed' });
    await flush();
    ds.worker = makeFakeWorker();
    release();
    await flush();
    expect(mocks.removeReaction).not.toHaveBeenCalled();
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions).toHaveLength(1);
  });

  it('undefined→idle alone does not DONE pending GoGoGo (gate)', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker,
      workerPort: 9999,
      lastScreenStatus: undefined,
      pendingAckReactions: [{ messageId: 'om_a', reactionId: 'rid_om_a' }],
    });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screen_update', content: 'done?', status: 'idle' });
    await flush();

    expect(mocks.removeReaction).not.toHaveBeenCalled();
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a']);
  });

  it('working→idle flips pending GoGoGo to DONE (argv seed / flushPending path)', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker,
      workerPort: 9999,
      lastScreenStatus: undefined,
      pendingAckReactions: [{ messageId: 'om_a', reactionId: 'rid_om_a' }],
    });
    __testOnly_setupWorkerHandlers(ds, worker);

    // Mirrors markPromptReady seeding working then idle for quiescence argv CLIs.
    worker.emit('message', { type: 'screen_update', content: 'busy', status: 'working' });
    await flush();
    worker.emit('message', { type: 'screen_update', content: 'ready', status: 'idle' });
    await flush();

    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_a', 'rid_om_a');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('background drain settles only the ack batch snapshot captured at the deferred idle edge', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker,
      workerPort: 9999,
      lastScreenStatus: 'working',
    });
    __testOnly_setupWorkerHandlers(ds, worker);

    // Turn A is accepted (card-off reaction path) before its idle edge.
    await noteTurnReceived(ds, 'om_a');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a']);

    // A settles working→idle with a background task still running: the A
    // reaction swap is deferred and the edge snapshots the A batch.
    worker.emit('message', { type: 'screen_update', content: 'ready', status: 'idle', backgroundTasks: 1 });
    await flush();
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(ds.turnReactionsDeferredForBackground).toMatchObject({ ackMessageIds: ['om_a'] });
    expect(ds.turnReactionsDeferredForBackground?.workerGeneration).toBe(ds.workerGeneration);

    // Turn B is admitted during the deferral window (type-ahead / next
    // message) but has not started executing or reported working yet.
    await noteTurnReceived(ds, 'om_b');
    expect(ds.pendingAckReactions?.map(a => a.messageId).sort()).toEqual(['om_a', 'om_b']);

    // A's background count drains on an idle frame: only the snapshotted A
    // batch may flip to DONE; B's received reaction must stay pending.
    worker.emit('message', { type: 'screen_update', content: 'ready', status: 'idle' });
    await flush();
    await vi.waitFor(() => expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'DONE'));
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_a', 'rid_om_a');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(mocks.removeReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'rid_om_b');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_b']);
    expect(ds.turnReactionsDeferredForBackground).toBeUndefined();
  });

  it.each(['turn_a', 'local-headless-ag1', 'turn_previous', undefined] as const)('preserves the deferred batch across an old-turn working/idle cycle with distinct message and turn ids (%s)', async oldWorkingTurnId => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker,
      workerPort: 9999,
      lastScreenStatus: 'working',
      activeTurnId: 'turn_a',
      currentTurnId: 'turn_a',
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
    worker.emit('message', {
      type: 'screen_update', content: 'ready', status: 'idle', backgroundTasks: 1, turnId: 'turn_a',
    });
    await flush();
    expect(ds.turnReactionsDeferredForBackground).toMatchObject({
      ackMessageIds: ['om_a'], turnId: 'turn_a', workerGeneration: ds.workerGeneration,
    });

    // B is accepted before its IPC dispatch. These working/idle frames still
    // belong to A's background wake, not to B, and must not widen A's snapshot.
    await noteTurnReceived(ds, 'om_b', undefined, undefined, 'turn_b');
    // Even an old frame that still owns currentTurnId is not the newly
    // acknowledged B; current identity alone must not authorize rebinding.
    if (oldWorkingTurnId === 'turn_previous') ds.currentTurnId = 'turn_previous';
    worker.emit('message', {
      type: 'screen_update', content: 'A background wake', status: 'working', backgroundTasks: 1, turnId: oldWorkingTurnId,
    });
    expect(ds.turnReactionsDeferredForBackground).toMatchObject({
      ackMessageIds: ['om_a'], turnId: 'turn_a', workerGeneration: ds.workerGeneration,
    });
    worker.emit('message', {
      type: 'screen_update', content: 'A idle again', status: 'idle', turnId: oldWorkingTurnId,
    });
    await flush();

    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(ds.pendingAckReactions?.map(ack => ack.messageId)).toEqual(['om_b']);

    // B's own working→idle edge still settles its acknowledgement normally.
    ds.currentTurnId = 'turn_b';
    worker.emit('message', {
      type: 'screen_update', content: 'B working', status: 'working', turnId: 'turn_b',
    });
    worker.emit('message', {
      type: 'screen_update', content: 'B idle', status: 'idle', turnId: 'turn_b',
    });
    await vi.waitFor(() => expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_b', 'DONE'));
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('rebinds the deferred batch only after a different user turn starts', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker, workerPort: 9999, lastScreenStatus: 'working',
      activeTurnId: 'turn_a', currentTurnId: 'turn_a',
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
    worker.emit('message', {
      type: 'screen_update', content: 'A idle', status: 'idle', backgroundTasks: 1, turnId: 'turn_a',
    });
    await flush();
    await noteTurnReceived(ds, 'om_b', undefined, undefined, 'turn_b');

    ds.currentTurnId = 'turn_b';
    worker.emit('message', {
      type: 'screen_update', content: 'B working', status: 'working', backgroundTasks: 1, turnId: 'turn_b',
    });
    expect(ds.turnReactionsDeferredForBackground).toBeUndefined();
    worker.emit('message', {
      type: 'screen_update', content: 'B idle', status: 'idle', backgroundTasks: 1, turnId: 'turn_b',
    });
    expect(ds.turnReactionsDeferredForBackground).toMatchObject({
      ackMessageIds: ['om_a', 'om_b'], turnId: 'turn_b', workerGeneration: ds.workerGeneration,
    });

    worker.emit('message', {
      type: 'screen_update', content: 'all background drained', status: 'idle', turnId: 'turn_b',
    });
    await vi.waitFor(() => {
      expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'DONE');
      expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    });
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it.each(['working-edge', 'idle-continuation'] as const)(
    'clean identified new turn after a background deferral settles its ack (%s)',
    async shape => {
      const worker = makeFakeWorker();
      const ds = makeDs({
        worker, workerPort: 9999, lastScreenStatus: 'working',
        activeTurnId: 'turn_a', currentTurnId: 'turn_a',
      });
      __testOnly_setupWorkerHandlers(ds, worker);
      await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
      // Turn A ends while a background task is still running.
      worker.emit('message', {
        type: 'screen_update', content: 'A idle', status: 'idle',
        backgroundTasks: 1, turnId: 'turn_a',
      });
      await flush();
      expect(ds.turnReactionsDeferredForBackground?.ackMessageIds).toEqual(['om_a']);

      // Two plain text turns with no background task. Production frames carry
      // the current capture turn id (currentBotmuxTurnId); the snapshot keeps
      // protecting A while B's own receipt settles independently.
      for (const [messageId, turnId] of [['om_b', 'turn_b'], ['om_c', 'turn_c']] as const) {
        await noteTurnReceived(ds, messageId, undefined, undefined, turnId);
        ds.currentTurnId = turnId;
        if (shape === 'working-edge') {
          worker.emit('message', { type: 'screen_update', content: 'working', status: 'working', turnId });
        }
        worker.emit('message', { type: 'screen_update', content: 'answer', status: 'idle', turnId });
        await flush();
        expect(mocks.addReaction).toHaveBeenCalledWith(APP, messageId, 'DONE');
        expect(mocks.removeReaction).toHaveBeenCalledWith(APP, messageId, `rid_${messageId}`);
      }
      expect(ds.pendingAckReactions).toEqual([]);
      expect(ds.turnReactionsDeferredForBackground).toBeUndefined();
    },
  );

  it('anonymous old background-wake frame does not settle an admitted-but-unstarted type-ahead turn', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker, workerPort: 9999, lastScreenStatus: 'working',
      activeTurnId: 'turn_a', currentTurnId: 'turn_a',
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
    worker.emit('message', {
      type: 'screen_update', content: 'A idle', status: 'idle',
      backgroundTasks: 1, turnId: 'turn_a',
    });
    await flush();

    // Type-ahead B is admitted and beginNewTurn advanced currentTurnId, but its
    // own working frame has not been sampled. An anonymous A wake frame with
    // background count must not DONE B (same boundary as shouldRebind).
    await noteTurnReceived(ds, 'om_b', undefined, undefined, 'turn_b');
    ds.currentTurnId = 'turn_b';
    worker.emit('message', { type: 'screen_update', content: 'A wake working', status: 'working', backgroundTasks: 1 });
    worker.emit('message', { type: 'screen_update', content: 'A wake idle', status: 'idle', backgroundTasks: 1 });
    await flush();
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a', 'om_b']);
    expect(ds.turnReactionsDeferredForBackground?.ackMessageIds).toEqual(['om_a']);

    // The zero-count drain frame (still anonymous) releases A's snapshot but
    // must not use A's drain as proof that B's turn finished.
    worker.emit('message', { type: 'screen_update', content: 'A drained', status: 'idle' });
    await flush();
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_b']);
    expect(ds.turnReactionsDeferredForBackground).toBeUndefined();

    // B's own identified idle edge settles B.
    worker.emit('message', { type: 'screen_update', content: 'B answer', status: 'working', turnId: 'turn_b' });
    worker.emit('message', { type: 'screen_update', content: 'B idle', status: 'idle', turnId: 'turn_b' });
    await flush();
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('outcome-based CLI does not settle a receipt from an idle continuation before terminal', async () => {
    getBot(APP).config.cliId = 'traex';
    const session = sessionStore.createSession('oc_x', 'om_root', 'outcome idle', 'group', 'chat');
    const worker = makeFakeWorker();
    const ds = makeDs({
      session, worker, workerPort: 9999, lastScreenStatus: 'idle',
      currentTurnId: 'turn_t',
      pendingAckReactions: [{ messageId: 'om_t', reactionId: 'rid_t', turnId: 'turn_t' }],
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'screen_update', content: 'idle', status: 'idle', turnId: 'turn_t' });
    await flush();
    expect(mocks.removeReaction).not.toHaveBeenCalledWith(APP, 'om_t', 'rid_t');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_t', 'DONE');
    expect(ds.pendingAckReactions).toHaveLength(1);
  });

  it('turn_terminal without background wait releases a stale deferral on a screen-edge CLI', async () => {
    const session = sessionStore.createSession('oc_x', 'om_root', 'terminal release', 'group', 'chat');
    const worker = makeFakeWorker();
    const ds = makeDs({ session, worker, workerPort: 9999, lastScreenStatus: 'working' });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
    worker.emit('message', {
      type: 'screen_update', content: 'idle', status: 'idle', backgroundTasks: 1, turnId: 'turn_a',
    });
    await flush();
    expect(ds.turnReactionsDeferredForBackground).toBeTruthy();

    worker.emit('message', {
      type: 'turn_terminal', sessionId: session.sessionId,
      turnId: 'turn_a', status: 'completed',
    });
    await flush();
    expect(ds.turnReactionsDeferredForBackground).toBeUndefined();
    expect(ds.pendingAckReactions).toEqual([]);
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_a', 'rid_om_a');
  });

  it('turn_terminal with background tasks keeps the deferred reaction batch', async () => {
    const session = sessionStore.createSession('oc_x', 'om_root', 'terminal hold', 'group', 'chat');
    const worker = makeFakeWorker();
    const ds = makeDs({ session, worker, workerPort: 9999, lastScreenStatus: 'working' });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
    worker.emit('message', {
      type: 'screen_update', content: 'idle', status: 'idle', backgroundTasks: 1, turnId: 'turn_a',
    });
    await flush();

    worker.emit('message', {
      type: 'turn_terminal', sessionId: session.sessionId,
      turnId: 'turn_a', status: 'completed', backgroundTasks: 1,
    });
    await flush();
    expect(ds.turnReactionsDeferredForBackground?.ackMessageIds).toEqual(['om_a']);
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a']);
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'DONE');
  });

  it('terminal outcome for an older turn must not settle a batch rebound by a newer turn', async () => {
    const session = sessionStore.createSession('oc_x', 'om_root', 'terminal rebind', 'group', 'chat');
    const worker = makeFakeWorker();
    const ds = makeDs({ session, worker, workerPort: 9999, lastScreenStatus: 'working' });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
    worker.emit('message', {
      type: 'screen_update', content: 'A idle', status: 'idle',
      backgroundTasks: 1, turnId: 'turn_a',
    });
    await flush();
    const capturedBatch = ds.turnReactionsDeferredForBackground;
    expect(capturedBatch).toBeTruthy();

    // A's terminal starts the async outcome/delivery drain. Before it resolves,
    // type-ahead B starts and rebinds the deferred batch to include both acks.
    worker.emit('message', {
      type: 'turn_terminal', sessionId: session.sessionId,
      turnId: 'turn_a', status: 'completed',
    });
    await noteTurnReceived(ds, 'om_b', undefined, undefined, 'turn_b');
    ds.currentTurnId = 'turn_b';
    worker.emit('message', {
      type: 'screen_update', content: 'B working', status: 'working',
      backgroundTasks: 1, turnId: 'turn_b',
    });
    worker.emit('message', {
      type: 'screen_update', content: 'B idle', status: 'idle',
      backgroundTasks: 1, turnId: 'turn_b',
    });
    expect(ds.turnReactionsDeferredForBackground?.ackMessageIds).toEqual(['om_a', 'om_b']);

    await flush();
    // The old terminal's outcome must not DONE B while B's batch is rebound and
    // its background wait is still active.
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toContain('om_b');
    expect(ds.turnReactionsDeferredForBackground).not.toBe(capturedBatch);
  });

  it('turn_terminal with authorityHeldForBackground keeps the deferred batch', async () => {
    const session = sessionStore.createSession('oc_x', 'om_root', 'terminal authority hold', 'group', 'chat');
    const worker = makeFakeWorker();
    const ds = makeDs({ session, worker, workerPort: 9999, lastScreenStatus: 'working' });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
    worker.emit('message', {
      type: 'screen_update', content: 'idle', status: 'idle', backgroundTasks: 1, turnId: 'turn_a',
    });
    await flush();
    worker.emit('message', {
      type: 'turn_terminal', sessionId: session.sessionId,
      turnId: 'turn_a', status: 'completed', authorityHeldForBackground: true,
    });
    await flush();
    expect(ds.turnReactionsDeferredForBackground?.ackMessageIds).toEqual(['om_a']);
  });

  it('old terminal callback must not DONE a deferred ack after worker ownership changes during drain', async () => {
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_root', 'drain-owner', 'group', 'chat');
    const ds = makeDs({
      session, worker, workerPort: 9999, lastScreenStatus: 'working',
      currentTurnId: 'turn_a', activeTurnId: 'turn_a',
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
    ds.session.turnDeliveryBlocks = { turn_a: { resolvedBy: 'agent', resolvedByHuman: false } } as never;
    ds.agentAttention = { kind: 'blocked', reason: 'r', at: Date.now(), source: 'agent', turnId: 'turn_a' };
    worker.emit('message', {
      type: 'screen_update', content: 'A idle', status: 'idle',
      backgroundTasks: 1, turnId: 'turn_a',
    });
    await flush();
    const capturedLatch = ds.turnReactionsDeferredForBackground;
    expect(capturedLatch?.ackMessageIds).toEqual(['om_a']);

    // The terminal outcome drain is still pending when the session worker is
    // replaced (same generation, so the generation guard alone cannot tell).
    const release = beginFinalOutputDelivery(ds, 'turn_a');
    worker.emit('message', {
      type: 'turn_terminal', sessionId: session.sessionId, turnId: 'turn_a', status: 'completed',
    });
    ds.worker = makeFakeWorker();
    release();
    // The attention is cleared by the outcome callback before the reaction
    // helper runs; wait on it so the negative assertions are not vacuous.
    await vi.waitFor(() => expect(ds.agentAttention).toBeUndefined());

    expect(mocks.removeReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'rid_om_a');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a']);
    expect(ds.turnReactionsDeferredForBackground).toBe(capturedLatch);
  });

  it('stale terminal callback must not clear the latch created by the replacement worker generation', async () => {
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_root', 'drain-newgen', 'group', 'chat');
    const ds = makeDs({
      session, worker, workerPort: 9999, lastScreenStatus: 'working',
      currentTurnId: 'turn_a', activeTurnId: 'turn_a',
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
    ds.session.turnDeliveryBlocks = { turn_a: { resolvedBy: 'agent', resolvedByHuman: false } } as never;
    ds.agentAttention = { kind: 'blocked', reason: 'r', at: Date.now(), source: 'agent', turnId: 'turn_a' };
    worker.emit('message', {
      type: 'screen_update', content: 'A idle', status: 'idle',
      backgroundTasks: 1, turnId: 'turn_a',
    });
    await flush();
    const release = beginFinalOutputDelivery(ds, 'turn_a');
    worker.emit('message', {
      type: 'turn_terminal', sessionId: session.sessionId, turnId: 'turn_a', status: 'completed',
    });

    // Replacement generation starts and its own background edge builds a new
    // latch while the old terminal's drain is still unresolved.
    const replacement = makeFakeWorker();
    ds.workerGeneration = (ds.workerGeneration ?? 1) + 1;
    ds.worker = replacement;
    __testOnly_setupWorkerHandlers(ds, replacement);
    await noteTurnReceived(ds, 'om_b', undefined, undefined, 'turn_b');
    ds.currentTurnId = 'turn_b';
    replacement.emit('message', {
      type: 'screen_update', content: 'B working', status: 'working', turnId: 'turn_b',
    });
    replacement.emit('message', {
      type: 'screen_update', content: 'B idle', status: 'idle',
      backgroundTasks: 1, turnId: 'turn_b',
    });
    await flush();
    const newLatch = ds.turnReactionsDeferredForBackground;
    expect(newLatch).toBeTruthy();
    expect(newLatch?.workerGeneration).toBe(ds.workerGeneration);

    release();
    await vi.waitFor(() => expect(ds.agentAttention).toBeUndefined());

    expect(ds.turnReactionsDeferredForBackground).toBe(newLatch);
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
  });

  it('releases a stale background deferral at admission once all background signals are clear', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker, workerPort: 9999, lastScreenStatus: 'working',
      currentTurnId: 'turn_a', activeTurnId: 'turn_a',
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
    worker.emit('message', {
      type: 'screen_update', content: 'A idle', status: 'idle',
      backgroundTasks: 1, turnId: 'turn_a',
    });
    await flush();
    expect(ds.turnReactionsDeferredForBackground?.ackMessageIds).toEqual(['om_a']);

    // The completion projection is clear (aggregate count, held CoT and last
    // frame hold flag all gone, session idle) without another frame reaching
    // the per-frame settle. Admission reconciles before the new ack is pushed.
    ds.backgroundTaskCount = undefined;
    ds.cotHeldForBackground = undefined;
    ds.lastScreenCotHoldForBackground = false;
    await noteTurnReceived(ds, 'om_b', undefined, undefined, 'turn_b');
    await flush();

    expect(ds.turnReactionsDeferredForBackground).toBeUndefined();
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_a', 'rid_om_a');
    expect(mocks.addReaction).toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    // The new ack is registered after the snapshot release and stays pending.
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_b']);
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
  });

  it.each([
    ['background count still reported', (d: DaemonSession) => { d.backgroundTaskCount = 1; }],
    ['last frame still carries the CoT hold', (d: DaemonSession) => {
      d.backgroundTaskCount = undefined;
      d.lastScreenCotHoldForBackground = true;
    }],
    ['session is still working', (d: DaemonSession) => { d.lastScreenStatus = 'working'; }],
  ] as const)('keeps the deferral at admission while %s', async (_label, mutate) => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker, workerPort: 9999, lastScreenStatus: 'working',
      currentTurnId: 'turn_a', activeTurnId: 'turn_a',
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_a', undefined, undefined, 'turn_a');
    worker.emit('message', {
      type: 'screen_update', content: 'A idle', status: 'idle',
      backgroundTasks: 1, turnId: 'turn_a',
    });
    await flush();
    mutate(ds);

    await noteTurnReceived(ds, 'om_b', undefined, undefined, 'turn_b');
    await flush();

    expect(ds.turnReactionsDeferredForBackground?.ackMessageIds).toEqual(['om_a']);
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a', 'om_b']);
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
  });

  it('does not settle an anonymous idle-continuation frame for an admitted but unstarted turn', async () => {
    // Admission advances currentTurnId before the turn's own working frame is
    // sampled; a stale anonymous idle viewport update is not completion evidence.
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker, workerPort: 9999, lastScreenStatus: 'idle', currentTurnId: 'turn_b',
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_b', undefined, undefined, 'turn_b');

    worker.emit('message', { type: 'screen_update', content: 'stale idle', status: 'idle' });
    await flush();

    expect(mocks.removeReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'rid_om_b');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_b']);
  });

  it.each([
    ['a background count', { backgroundTasks: 1 }],
    ['a CoT hold flag', { cotHoldForBackground: true }],
  ] as const)('identified idle continuation keeps the ack while %s is active', async (_label, extra) => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker, workerPort: 9999, lastScreenStatus: 'idle', currentTurnId: 'turn_b',
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    await noteTurnReceived(ds, 'om_b', undefined, undefined, 'turn_b');

    worker.emit('message', {
      type: 'screen_update', content: 'idle', status: 'idle', turnId: 'turn_b', ...extra,
    });
    await flush();

    expect(mocks.removeReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'rid_om_b');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_b']);
  });

  it.each([
    ['a different current turn', { turn: 'turn_other', frame: {} }],
    ['background work still reported', { turn: 'turn_a', frame: { backgroundTasks: 1 } }],
  ] as const)('does not settle an anonymous idle-continuation frame for %s', async (_label, spec) => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker, workerPort: 9999, lastScreenStatus: 'idle',
      currentTurnId: spec.turn,
      pendingAckReactions: [{ messageId: 'om_a', reactionId: 'rid_om_a', turnId: 'turn_a' }],
    });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screen_update', content: 'done', status: 'idle', ...spec.frame });
    await flush();

    expect(mocks.removeReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'rid_om_a');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a']);
  });

  it('does not settle an older ack from an anonymous idle-continuation frame when currentTurnId is stale', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker, workerPort: 9999, lastScreenStatus: 'idle',
      currentTurnId: 'turn_a',
      pendingAckReactions: [
        { messageId: 'om_a', reactionId: 'rid_om_a', turnId: 'turn_a' },
        { messageId: 'om_b', reactionId: 'rid_om_b', turnId: 'turn_b' },
      ],
    });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screen_update', content: 'done', status: 'idle' });
    await flush();

    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_b', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a', 'om_b']);
  });

  it.each(['progress', 'diagnostic', 'answer', 'legacy', 'silent'] as const)('structured terminal classifies %s delivery before finishing reactions', async kind => {
    getBot(APP).config.cliId = 'traex';
    const session = sessionStore.createSession('oc_x', 'om_root', 'empty delivery', 'group', 'chat');
    const worker = makeFakeWorker();
    const ds = makeDs({ session, worker, workerPort: 9999, lastScreenStatus: 'working',
      pendingAckReactions: [{ messageId: 'om_empty', reactionId: 'rid_empty' }] });
    if (kind !== 'silent') ds.turnTerminalCarriers = new Map([['om_empty', {
      messageId: 'om_reply', kind: 'non_patchable',
      ...(kind === 'legacy' ? {} : { responseKind: kind === 'progress' ? 'progress' as const : 'final' as const }),
    }]]);
    if (kind === 'diagnostic') noteDiagnosticFinal(ds, 'om_empty');
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'screen_update', content: 'ready', status: 'idle', turnId: 'om_empty' });
    await flush();
    expect(mocks.addReaction).not.toHaveBeenCalled();
    worker.emit('message', { type: 'turn_terminal', sessionId: session.sessionId, turnId: 'om_empty', status: 'completed' });
    await vi.waitFor(() => expect(ds.pendingAckReactions).toEqual([]));
    const delivered = kind === 'answer' || kind === 'legacy';
    expect(ds.session.lastTurn?.outcome).toBe(delivered ? 'delivered' : 'no_output');
    expect(mocks.removeReaction).toHaveBeenCalledWith(APP, 'om_empty', 'rid_empty');
    expect(mocks.addReaction.mock.calls).toEqual(delivered ? [[APP, 'om_empty', 'DONE']] : []);
  });

  it('working→limited does NOT DONE (rate limit is a blocked turn, not completion)', async () => {
    // A limited settle means the CLI is stuck on a rate/usage limit. DONE-ing
    // the ✋ here made users think the task finished while it actually stalled;
    // the proactive rate-limit notification (test/rate-limit-notify.test.ts)
    // owns that attention instead. The ✋ must stay until a real idle settle.
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker,
      workerPort: 9999,
      lastScreenStatus: undefined,
      pendingAckReactions: [{ messageId: 'om_a', reactionId: 'rid_om_a' }],
    });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', {
      type: 'screen_update',
      content: 'Rate limit exceeded. Try again at 10:36 PM.',
      status: 'working',
    });
    await flush();
    worker.emit('message', {
      type: 'screen_update',
      content: 'Rate limit exceeded. Try again at 10:36 PM.',
      status: 'limited',
      usageLimit: {
        limited: true,
        kind: 'rate',
        retryAtMs: Date.now() + 60_000,
        retryLabel: '10:36 PM',
        retryReady: false,
      },
    });
    await flush();

    expect(mocks.removeReaction).not.toHaveBeenCalled();
    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a']);
  });

  it('limited→limited alone does not DONE (no working edge)', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({
      worker,
      workerPort: 9999,
      lastScreenStatus: undefined,
      pendingAckReactions: [{ messageId: 'om_a', reactionId: 'rid_om_a' }],
    });
    __testOnly_setupWorkerHandlers(ds, worker);

    const limitedMsg = {
      type: 'screen_update' as const,
      content: 'Rate limit exceeded. Try again at 10:36 PM.',
      status: 'limited' as const,
      usageLimit: {
        limited: true as const,
        kind: 'rate' as const,
        retryAtMs: Date.now() + 60_000,
        retryLabel: '10:36 PM',
        retryReady: false,
      },
    };
    worker.emit('message', limitedMsg);
    await flush();
    worker.emit('message', limitedMsg);
    await flush();

    expect(mocks.addReaction).not.toHaveBeenCalledWith(APP, 'om_a', 'DONE');
    expect(ds.pendingAckReactions?.map(a => a.messageId)).toEqual(['om_a']);
  });
});

