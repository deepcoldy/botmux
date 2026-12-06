/**
 * Regression for the #4653 external-authorization park/replay × topic-lease
 * message-claim coexistence P1 (G7 sync review 6211719328 on 8d31bcbc):
 *
 * The atomic lease claim must be taken ONLY after external-authorization
 * admission, immediately before handler dispatch. If the claim were written in
 * the group gate before the dispatch layer's auth gate, a message parked for
 * external actor authorization would already have a claim row; its later
 * authorized replay hits the early priorClaim==='claimed' drop and the turn is
 * silently swallowed.
 *
 * Covers:
 *   1. park pass writes no claim; resumeExternalAuthorizedMessage(pass) delivers
 *      exactly once and a second redelivery replay stays deduped;
 *   2. an 'retry' admission writes no claim and a later authorized replay delivers;
 *   3. an expired/stale claim does not swallow the replay (UPSERT re-claims);
 *   4. two bots both parked then replayed converge to a single fleet winner.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedHandlers: Array<Record<string, Function>> = [];

vi.mock('@larksuiteoapi/node-sdk', () => {
  class MockEventDispatcher {
    register(handlers: Record<string, Function>) {
      capturedHandlers.push(handlers);
      return this;
    }
  }
  class MockWSClient {
    start = vi.fn(async () => {});
    close = vi.fn();
    getConnectionStatus = vi.fn(() => 'connected');
  }
  class MockClient {
    constructor(public opts: Record<string, unknown>) {}
  }
  return {
    Client: MockClient,
    EventDispatcher: MockEventDispatcher,
    WSClient: MockWSClient,
    LoggerLevel: { warn: 2, info: 3, debug: 4 },
  };
});

import { __testOnly_resetBotRegistry, getBot, registerBot } from '../src/bot-registry.js';
import {
  __resetChatStatsForTest,
  __resetEventClaimsForTest,
  setBotOpenId,
  startLarkEventDispatcher,
} from '../src/im/lark/event-dispatcher.js';
import { _resetCacheForTest as resetSeenMessages } from '../src/services/seen-message-store.js';
import { _resetCacheForTest as resetTriggeredMessages } from '../src/services/triggered-message-store.js';
import {
  __resetTopicLeaseStoreForTest,
  initTopicLeaseStoreForDaemon,
  readTopicLeaseMessageClaim,
  type SqliteTopicLeaseStore,
} from '../src/services/topic-lease-store.js';

const APP_A = 'cli_lease_replay_a';
const APP_B = 'cli_lease_replay_b';
const BOT_A_OPEN = 'ou_bot_replay_a';
const BOT_B_OPEN = 'ou_bot_replay_b';
const OWNER = 'ou_owner_replay';
const ALLOWED = 'ou_allowed_replay';
const CHAT = 'oc_lease_replay_group';
const ROOT = 'om_lease_replay_root';

let dir: string;
let store: SqliteTopicLeaseStore;
let seq = 0;

function attachFakeClient(appId: string, botOpenId: string) {
  const request = vi.fn(async (req: { url?: string }) => {
    const url = req?.url ?? '';
    if (url.includes('/members/bots')) {
      return { code: 0, data: { items: [{ bot_id: botOpenId, bot_name: 'Bot' }] } };
    }
    if (url.includes('/members')) {
      return {
        code: 0,
        data: { has_more: false, items: [{ member_id: OWNER, name: 'Owner' }, { member_id: ALLOWED, name: 'Allowed' }] },
      };
    }
    return { code: 0, data: {} };
  });
  getBot(appId).client = {
    request,
    im: {
      v1: {
        chat: { get: vi.fn(async () => ({ code: 0, data: { chat_mode: 'group', user_count: '5', bot_count: '2' } })) },
        message: {
          reply: vi.fn(async () => ({ code: 0, data: { message_id: 'om_reply' } })),
          create: vi.fn(async () => ({ code: 0, data: { message_id: 'om_sent' } })),
        },
      },
    },
  } as any;
}

function makeEvent() {
  const messageId = `om_replay_msg_${++seq}`;
  return {
    sender: { sender_type: 'user', sender_id: { open_id: ALLOWED } },
    message: {
      message_id: messageId,
      chat_id: CHAT,
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: 'follow up after authorization' }),
      root_id: ROOT,
      thread_id: 'omt_replay_thread',
    },
  };
}

async function flushTicks(ms = 20): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setTimeout(resolve, ms));
}

interface BotHarness {
  appId: string;
  handlers: Record<string, any>;
  receive: (event: any) => Promise<void>;
  handleThreadReply: ReturnType<typeof vi.fn>;
  handleNewTopic: ReturnType<typeof vi.fn>;
  authorize: ReturnType<typeof vi.fn>;
  resume: (data: any, input: { larkAppId: string; messageId: string }) => Promise<void>;
}

function startBot(opts: {
  appId: string;
  botOpenId: string;
  mentionMode: 'always' | 'topic';
  authMode: 'park-then-pass' | 'retry-then-pass' | 'pass';
}): BotHarness {
  registerBot({
    larkAppId: opts.appId,
    larkAppSecret: 'test-secret',
    cliId: 'claude-code',
    allowedUsers: [OWNER],
    chatGrants: { [CHAT]: [ALLOWED] },
    regularGroupMentionMode: opts.mentionMode,
    soloGroupMentionBypass: false,
  });
  setBotOpenId(opts.appId, opts.botOpenId);
  attachFakeClient(opts.appId, opts.botOpenId);

  const handleThreadReply = vi.fn(async () => {});
  const handleNewTopic = vi.fn(async () => {});
  const authorize = vi.fn(async (data: any) => {
    if (opts.authMode === 'pass') return 'pass';
    if (data?.__externalAuthorizationReplay === true) return 'pass';
    return opts.authMode === 'retry-then-pass' ? 'retry' : 'park';
  });
  const handlers: Record<string, any> = {
    handleNewTopic,
    handleThreadReply,
    isSessionOwner: vi.fn((anchor: string, appId: string) => appId === opts.appId && anchor === ROOT),
    authorizeExternalActor: authorize,
  };
  const idxBefore = capturedHandlers.length;
  startLarkEventDispatcher(opts.appId, 'test-secret', handlers as any);
  const receive = capturedHandlers[idxBefore]?.['im.message.receive_v1'] as (event: any) => Promise<void>;
  if (typeof receive !== 'function') throw new Error('receive_v1 handler not captured');
  const resume = handlers.resumeExternalAuthorizedMessage as BotHarness['resume'];
  if (typeof resume !== 'function') throw new Error('resumeExternalAuthorizedMessage not wired');
  return { appId: opts.appId, handlers, receive, handleThreadReply, handleNewTopic, authorize, resume };
}

beforeEach(() => {
  capturedHandlers.length = 0;
  seq = 0;
  dir = mkdtempSync(join(tmpdir(), 'botmux-lease-replay-'));
  process.env.SESSION_DATA_DIR = dir;
  __testOnly_resetBotRegistry();
  __resetEventClaimsForTest();
  __resetChatStatsForTest();
  __resetTopicLeaseStoreForTest();
  resetSeenMessages();
  resetTriggeredMessages();
  store = initTopicLeaseStoreForDaemon({ dataDir: dir })!;
});

afterEach(() => {
  __resetTopicLeaseStoreForTest();
  __testOnly_resetBotRegistry();
  __resetEventClaimsForTest();
  __resetChatStatsForTest();
  resetSeenMessages();
  resetTriggeredMessages();
  rmSync(dir, { recursive: true, force: true });
});

describe('topic-lease claim deferred past external-authorization admission', () => {
  it('park pass writes no claim; authorized replay delivers exactly once and redelivery stays deduped', async () => {
    store.grant({ appId: APP_A, chatId: CHAT, rootId: ROOT, durationMs: 3_600_000, createdBy: OWNER });
    const bot = startBot({ appId: APP_A, botOpenId: BOT_A_OPEN, mentionMode: 'always', authMode: 'park-then-pass' });
    const event = makeEvent();
    const mid = event.message.message_id;

    // First pass: external actor authorization parks the message -> no dispatch.
    await bot.receive(event);
    await flushTicks();
    expect(bot.handleThreadReply).not.toHaveBeenCalled();
    expect(bot.authorize).toHaveBeenCalledTimes(1);
    // The park pass must NOT have persisted a message claim.
    expect(store.hasMessageClaim(mid, Date.now())).toBe(false);
    expect(readTopicLeaseMessageClaim(mid)).toBe('unclaimed');

    // Owner approves; the held message is replayed through the real resume path.
    const replay = { ...event, __externalAuthorizationReplay: true };
    await bot.resume(replay, { larkAppId: APP_A, messageId: mid });
    await flushTicks();
    expect(bot.authorize).toHaveBeenCalledTimes(2);
    expect(bot.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(readTopicLeaseMessageClaim(mid)).toBe('claimed');

    // A second redelivery replay after the successful delivery is deduped by the claim.
    await bot.resume({ ...event, __externalAuthorizationReplay: true }, { larkAppId: APP_A, messageId: mid });
    await flushTicks();
    expect(bot.handleThreadReply).toHaveBeenCalledTimes(1);
  });

  it('retry admission writes no claim and a later authorized replay delivers', async () => {
    store.grant({ appId: APP_A, chatId: CHAT, rootId: ROOT, durationMs: 3_600_000, createdBy: OWNER });
    const bot = startBot({ appId: APP_A, botOpenId: BOT_A_OPEN, mentionMode: 'always', authMode: 'retry-then-pass' });
    const event = makeEvent();
    const mid = event.message.message_id;

    await bot.receive(event);
    await flushTicks();
    expect(bot.handleThreadReply).not.toHaveBeenCalled();
    expect(store.hasMessageClaim(mid, Date.now())).toBe(false);

    await bot.resume({ ...event, __externalAuthorizationReplay: true }, { larkAppId: APP_A, messageId: mid });
    await flushTicks();
    expect(bot.handleThreadReply).toHaveBeenCalledTimes(1);
    expect(readTopicLeaseMessageClaim(mid)).toBe('claimed');
  });

  it('an expired/stale claim does not swallow the replay; the UPSERT re-claims and delivers', async () => {
    store.grant({ appId: APP_A, chatId: CHAT, rootId: ROOT, durationMs: 3_600_000, createdBy: OWNER });
    const bot = startBot({ appId: APP_A, botOpenId: BOT_A_OPEN, mentionMode: 'always', authMode: 'pass' });
    const event = makeEvent();
    const mid = event.message.message_id;

    // Seed a claim whose fixed 8h TTL has already elapsed (e.g. a stale row from
    // a much earlier processing window).
    const past = Date.now() - 9 * 60 * 60_000;
    expect(store.claimMessage(APP_A, CHAT, ROOT, mid, past)).toBe(true);
    expect(store.hasMessageClaim(mid, Date.now())).toBe(false);

    await bot.receive(event);
    await flushTicks();
    expect(bot.handleThreadReply).toHaveBeenCalledTimes(1);
    // The deferred post-auth claim re-won via the expired-row UPSERT.
    expect(readTopicLeaseMessageClaim(mid)).toBe('claimed');
  });

  it('two bots parked for external authorization converge to a single winner after replay', async () => {
    // A holds the lease (always mode); B is topic-mode but the root has an active
    // lease, so both are claim candidates after their auth gates pass.
    store.grant({ appId: APP_A, chatId: CHAT, rootId: ROOT, durationMs: 3_600_000, createdBy: OWNER });
    const botA = startBot({ appId: APP_A, botOpenId: BOT_A_OPEN, mentionMode: 'always', authMode: 'park-then-pass' });
    const botB = startBot({ appId: APP_B, botOpenId: BOT_B_OPEN, mentionMode: 'topic', authMode: 'park-then-pass' });
    const event = makeEvent();
    const mid = event.message.message_id;

    // Both daemons receive the same Lark message and park on external auth.
    await botA.receive(event);
    await botB.receive(event);
    await flushTicks();
    expect(botA.handleThreadReply).not.toHaveBeenCalled();
    expect(botB.handleThreadReply).not.toHaveBeenCalled();
    expect(store.hasMessageClaim(mid, Date.now())).toBe(false);

    // Both authorized and replay; the atomic message_id claim elects one winner.
    const replay = { ...event, __externalAuthorizationReplay: true };
    await botA.resume(replay, { larkAppId: APP_A, messageId: mid });
    await botB.resume(replay, { larkAppId: APP_B, messageId: mid });
    await flushTicks(40);

    const totalDeliveries = botA.handleThreadReply.mock.calls.length + botB.handleThreadReply.mock.calls.length;
    expect(totalDeliveries).toBe(1);
    expect(readTopicLeaseMessageClaim(mid)).toBe('claimed');
  });

  it('primary mode with no lease keeps legacy managed-subtopic dispatch (unavailable claim falls back)', async () => {
    // R6 P1 (review 6211876557): in primary mode the lease-claim subsystem is
    // disabled and claimTopicLeaseMessage returns 'unavailable'. A managed handoff
    // match still forms a claim candidate via `candidate ||= !!handoff`; the
    // post-admission helper must treat 'unavailable' as "claim subsystem off ->
    // legacy dispatch", not as a fail-closed yield that silences managed routing.
    const prevMode = process.env.BOTMUX_COORDINATION_MODE;
    process.env.BOTMUX_COORDINATION_MODE = 'primary';
    try {
      // No lease is granted. APP_A is a topic-mode bot that owns the root; the
      // handoff stub returns the non-yielding managed match shape that sets the
      // candidate while `continuesRoot` keeps this bot on its own thread.
      const bot = startBot({ appId: APP_A, botOpenId: BOT_A_OPEN, mentionMode: 'topic', authMode: 'pass' });
      bot.handlers.resolveSubtopicMentionlessHandoff = vi.fn(() => ({
        kind: 'imported' as const,
        sourceLarkAppId: APP_B,
        sourceAnswersWithoutMention: false,
        hasProjectCoordinator: false,
        isProjectCoordinator: false,
      }));
      const event = makeEvent();
      await bot.receive(event);
      await flushTicks(30);
      expect(bot.handleThreadReply).toHaveBeenCalledTimes(1);
      expect(bot.handleNewTopic).not.toHaveBeenCalled();
    } finally {
      if (prevMode === undefined) delete process.env.BOTMUX_COORDINATION_MODE;
      else process.env.BOTMUX_COORDINATION_MODE = prevMode;
    }
  });

  it('fails closed (no dispatch) when the post-admission claim write hits a real SQLite error', async () => {
    // Regression for the post-admission claim write 'unknown' fail-closed branch
    // (review 6211968855). Unlike 'unavailable' (primary/store-off -> legacy
    // fallback), a real storage failure during the atomic claim must yield so a
    // winner is not guessed and duplicate delivery is avoided.
    store.grant({ appId: APP_A, chatId: CHAT, rootId: ROOT, durationMs: 3_600_000, createdBy: OWNER });
    const bot = startBot({ appId: APP_A, botOpenId: BOT_A_OPEN, mentionMode: 'always', authMode: 'pass' });
    const event = makeEvent();
    // Fail only the claim WRITE; the early claim READ stays healthy (open DB,
    // no prior claim), so the path reaches the post-admission helper.
    const claimSpy = vi.spyOn(store, 'claimMessage').mockImplementation(() => {
      throw new Error('simulated claim write failure');
    });
    try {
      await bot.receive(event);
      await flushTicks(30);
      expect(bot.handleThreadReply).not.toHaveBeenCalled();
      expect(bot.handleNewTopic).not.toHaveBeenCalled();
    } finally {
      claimSpy.mockRestore();
    }
  });
});
