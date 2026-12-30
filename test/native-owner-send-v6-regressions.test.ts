import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { config } from '../src/config.js';
import { getBot, registerBot } from '../src/bot-registry.js';
import {
  NativeOwnerSendService,
  type NativeOwnerSendServiceDeps,
} from '../src/core/native-owner-send.js';
import {
  NativeOwnerSendProbeCoordinator,
  type NativeOwnerSendProbeDeps,
} from '../src/core/native-owner-send-probe.js';
import { NATIVE_OWNER_SEND_SCOPE } from '../src/core/native-owner-send-policy.js';
import { sendOwnerTextViaPrivateBot } from '../src/core/owner-bot-user-send.js';
import { ownerPlatformMessageUuid, sendOwnerTextViaPlatform } from '../src/core/owner-platform-send.js';
import {
  NATIVE_OWNER_SEND_RETENTION_MS,
  NativeOwnerSendLedger,
  hashConfirmationToken,
} from '../src/services/native-owner-send-ledger.js';
import { createLarkEventDispatcherRuntime } from '../src/im/lark/event-dispatcher.js';
import {
  __resetBotRoundGuardStoresForTest,
  getBotRoundGuardStore,
} from '../src/services/bot-round-guard.js';
import {
  isPersonalSubstituteChatPaused,
  isPersonalSubstituteOwnerOutboundEcho,
  notePersonalSubstituteOwnerMessageAliases,
  notePersonalSubstituteOwnerOutbound,
  commitPersonalSubstituteOwnerOutbound,
  rollbackPersonalSubstituteOwnerOutbound,
} from '../src/services/personal-substitute-state-store.js';
import {
  isRecordedOwnerSendProvenance,
  noteOwnerSendProvenancePrePost,
  commitOwnerSendProvenancePrePost,
  rollbackOwnerSendProvenancePrePost,
} from '../src/services/owner-send-provenance-store.js';
import { buildStructuredHistoryMessage } from '../src/dashboard/session-history-structured.js';
import { buildBotRoundConfirmCard } from '../src/im/lark/bot-round-confirm-card.js';
import { extractVisibleAiReplyDraft } from '../src/dashboard/web/session-history/native-owner-draft.js';
import type { Session } from '../src/types.js';

const tmpDirs: string[] = [];
const originalDataDir = config.session.dataDir;

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function setupBotRuntime(opts: {
  appId: string;
  botOpenId: string;
  botName: string;
  ownerOpenId: string;
  chatModeByChat?: Record<string, 'topic' | 'group'>;
  chatMentionModes?: Record<string, 'always' | 'topic' | 'never' | 'ambient'>;
}) {
  const cfg = {
    name: opts.botName,
    larkAppId: opts.appId,
    larkAppSecret: 'sec_v6',
    cliId: 'claude-code',
    model: 'fixture',
    brand: 'feishu' as const,
    ownerOpenId: opts.ownerOpenId,
    allowedUsers: [opts.ownerOpenId],
    nativeOwnerSendEnabled: true,
    ...(opts.chatMentionModes ? { chatMentionModes: opts.chatMentionModes } : {}),
    groupChatPolicy: {
      humans: 'open' as const,
      bots: 'open' as const,
      botRounds: { mode: 'confirm' as const, maxRounds: 5 },
    },
  };
  registerBot(cfg as any);
  const bot = getBot(opts.appId);
  bot.config = cfg as any;
  bot.botOpenId = opts.botOpenId;
  bot.botName = opts.botName;
  bot.resolvedAllowedUsers = [opts.ownerOpenId];
  bot.resolvedBlockedUsers = [];
  (bot as any).client = {
    request: async (req: { url?: string }) => {
      const m = typeof req?.url === 'string' ? req.url.match(/\/chats\/([^/?]+)/) : null;
      const cid = m?.[1] ?? '';
      return { code: 0, data: { chat_id: cid, chat_mode: opts.chatModeByChat?.[cid] ?? 'topic', name: 'V6 Group' } };
    },
    im: {
      v1: {
        chat: {
          get: async (req: { path: { chat_id: string } }) => ({
            code: 0,
            data: { chat_id: req.path.chat_id, chat_mode: opts.chatModeByChat?.[req.path.chat_id] ?? 'topic', name: 'V6 Group' },
          }),
        },
        message: {
          get: async () => ({ code: 0, data: { items: [] } }),
          reply: async () => ({ code: 0, data: { message_id: 'om_mock_reply' } }),
        },
      },
    },
    contact: { v3: { user: { get: async () => ({ code: 0, data: {} }) } } },
  };
  return cfg;
}

function createInboundRouter(opts: { appId: string; sessionId: string; chatId: string; rootMessageId: string }) {
  const cliDeliveries: string[] = [];
  const rt = createLarkEventDispatcherRuntime(opts.appId, 'sec_v6', {
    handleNewTopic: async (_d: any, ctx: any) => { cliDeliveries.push(String(ctx?.messageId ?? '')); },
    handleThreadReply: async (_d: any, ctx: any) => { cliDeliveries.push(String(ctx?.messageId ?? '')); },
    handleReaction: async () => {},
    handleCardAction: async () => ({}),
    handleBotAddedToChat: async () => {},
    handleChatDisbanded: async () => {},
    handleMessageRecalled: async () => {},
    handleMessageUpdated: async () => {},
    isSessionOwner: (rootId: string) => rootId === opts.rootMessageId,
    getSessionChatId: (rootId: string) => (rootId === opts.rootMessageId ? opts.chatId : undefined),
    resolveDurableSession: (ctx: any) => (
      ctx?.anchor === opts.rootMessageId && ctx?.chatId === opts.chatId
        ? { sessionId: opts.sessionId, larkAppId: opts.appId, chatId: opts.chatId, anchor: opts.rootMessageId, scope: 'thread', status: 'active' }
        : undefined
    ),
  } as any);
  const deliver = async (ev: {
    messageId: string;
    msgType: 'text' | 'post';
    content: string;
    senderOpenId: string;
    senderUnionId?: string;
    createTime: number;
  }) => rt.processDurableMessage(
    {
      larkAppId: opts.appId,
      eventId: `ev:${opts.appId}:${ev.messageId}`,
      eventType: 'lark.im.message.receive_v1',
      partitionKey: `thread:${opts.chatId}:${opts.rootMessageId}`,
      data: {
        sender: {
          sender_type: 'user',
          sender_id: {
            open_id: ev.senderOpenId,
            ...(ev.senderUnionId ? { union_id: ev.senderUnionId } : {}),
          },
        },
        message: {
          message_id: ev.messageId,
          chat_id: opts.chatId,
          chat_type: 'group',
          root_id: opts.rootMessageId,
          thread_id: `omt_${opts.rootMessageId}`,
          message_type: ev.msgType,
          content: ev.content,
          create_time: String(ev.createTime),
        },
      },
    },
    {
      claim: { event: { eventId: `ev:${opts.appId}:${ev.messageId}`, partitionKey: `thread:${opts.chatId}:${opts.rootMessageId}`, createdAt: ev.createTime }, attempts: 1 } as any,
      signal: new AbortController().signal,
    } as any,
  );
  return { rt, cliDeliveries, deliver };
}

function makeSwitchableProbeDeps(
  getChannel: () => 'private-bot' | 'platform',
  ownerOpenId: string,
  now: () => number,
): NativeOwnerSendProbeDeps {
  return {
    now,
    readUserTokenEpoch: () => 1,
    fetchApplicationInfo: async () => ({
      ok: true,
      payload: {
        code: 0,
        data: {
          app: {
            scopes: getChannel() === 'private-bot'
              ? [{ scope: NATIVE_OWNER_SEND_SCOPE, token_types: ['user'] }]
              : [],
          },
        },
      },
    }),
    fetchApplicationScopes: async () => ({ ok: false }),
    lookupAppVersionReview: async () => ({ status: 'none' }),
    inspectTokenMetadata: () => (getChannel() === 'private-bot'
      ? {
          exists: true,
          accessValid: true,
          refreshValid: true,
          hasScopeMetadata: true,
          missingRequiredScopes: [],
          explicitlyRequestedOnDemand: true,
          userName: 'Owner',
        }
      : {
          exists: false,
          accessValid: false,
          refreshValid: false,
          hasScopeMetadata: false,
          missingRequiredScopes: [NATIVE_OWNER_SEND_SCOPE],
          explicitlyRequestedOnDemand: false,
        }),
    resolveToken: async () => (getChannel() === 'private-bot'
      ? { accessToken: 'u-live-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] }
      : null),
    fetchUserInfo: async () => (getChannel() === 'private-bot'
      ? { status: 200, json: { code: 0, data: { open_id: ownerOpenId, name: 'Owner', tenant_key: 'tk_1' } } }
      : { status: 401, json: { code: 99991663 } }),
    readBinding: () => (getChannel() === 'platform'
      ? ({ platformUrl: 'https://platform.example.test', machineToken: 'mtok', machineId: 'mid', boundAt: now() - 5000 } as any)
      : null),
    probePlatform: async () => (getChannel() === 'platform'
      ? {
          bound: true,
          endpointDeployed: true,
          larkConfigured: true,
          larkUserScopesStatus: 'known',
          sendAsUserSupported: true,
          userAuthorizedSendAsUser: true,
          readGroupAsUserSupported: false,
          readP2pAsUserSupported: false,
        }
      : {
          bound: false,
          endpointDeployed: false,
          larkConfigured: false,
          larkUserScopesStatus: 'unknown',
          sendAsUserSupported: false,
          userAuthorizedSendAsUser: false,
          readGroupAsUserSupported: false,
          readP2pAsUserSupported: false,
        }),
  };
}

beforeEach(() => {
  __resetBotRoundGuardStoresForTest();
});

afterEach(() => {
  config.session.dataDir = originalDataDir;
  __resetBotRoundGuardStoresForTest();
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Review 6554750425 regressions (6 items)', () => {
  // === ITEM 1: Definite pre-POST failure rollback (both channels, concurrent same-text, same-key retry) ===
  it('Item 1: rolls back pre-POST outbox & provenance on confirmed zero-POST failures across both channels without erasing concurrent or prior uncertain/succeeded evidence', async () => {
    const dir = makeTmpDir('botmux-v6-item1-');
    config.session.dataDir = dir;
    const appId = 'cli_v6_item1';
    const chatId = 'oc_v6_item1';
    const rootId = 'om_v6_root1';
    const ownerOpenId = 'ou_v6_owner';
    const ownerUnionId = 'on_v6_owner';
    const botCfg = setupBotRuntime({
      appId,
      botOpenId: 'ou_v6_bot',
      botName: 'V6Bot',
      ownerOpenId,
      chatMentionModes: { [chatId]: 'topic' },
    });
    const router = createInboundRouter({ appId, sessionId: 'sess_v6_1', chatId, rootMessageId: rootId });
    const roundStore = getBotRoundGuardStore(dir);
    roundStore.evaluateInboundBotTrigger({
      appId, chatId, rootId, peerKey: 'cli_peer', messageId: 'om_seed',
      policy: { mode: 'confirm', maxRounds: 5 },
    });
    roundStore.recordEffectiveReply({ appId, triggerMessageId: 'om_seed', replyMessageId: 'om_seed_reply' });

    const provDirBad = join(dir, 'prov-blocked');
    mkdirSync(join(provDirBad, 'owner-send-provenance.json'), { recursive: true });

    let platformPosts = 0;
    const platformFailProv = await sendOwnerTextViaPlatform({
      bot: botCfg as any,
      owner: { openId: ownerOpenId, unionId: ownerUnionId },
      sessionId: 'sess_v6_1',
      target: { chatId, replyToMessageId: rootId, replyInThread: true },
      text: 'Identical platform body',
      clientRequestId: 'req_plat_fail_prov',
      echo: { chatIds: [chatId], owner: { openId: ownerOpenId, unionId: ownerUnionId }, required: true },
    }, {
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'mid' } as any),
      requestGrant: async () => ({
        ok: true,
        value: {
          tool: 'lark-cli',
          unionId: ownerUnionId,
          expiresAt: Date.now() + 60_000,
          variables: { LARKSUITE_CLI_APP_ID: 'cli_plat', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-tok' },
          grantedScopes: [NATIVE_OWNER_SEND_SCOPE],
        },
      }),
      post: async () => { platformPosts += 1; return { status: 200, json: { code: 0, data: { message_id: 'om_never' } } }; },
      resolveUnionId: async () => ownerUnionId,
      provenanceDataDir: provDirBad,
    });
    expect(platformFailProv).toMatchObject({ ok: false, code: 'provenance_unavailable', providerAttempted: false });
    expect(platformPosts).toBe(0);

    const postContent = JSON.stringify({
      zh_cn: { title: '', content: [[{ tag: 'text', text: 'Identical platform body' }]] },
    });
    const now = Date.now();
    // Genuine human sending identical text MUST NOT be flagged as stale echo!
    expect(isPersonalSubstituteOwnerOutboundEcho(
      appId,
      { message_type: 'post', chat_id: chatId, content: postContent, create_time: String(now) },
      { sender_type: 'user', sender_id: { open_id: ownerOpenId, union_id: ownerUnionId } },
    )).toBe(false);

    // Platform beforeSend throw AND pre-POST signal.aborted MUST roll back BOTH outbox and provenance
    const platBeforeSendFail = await sendOwnerTextViaPlatform({
      bot: botCfg as any,
      owner: { openId: ownerOpenId, unionId: ownerUnionId },
      sessionId: 'sess_v6_1',
      target: { chatId, replyToMessageId: rootId, replyInThread: true },
      text: 'Platform beforeSend failure body',
      clientRequestId: 'req_plat_beforesend',
      echo: { chatIds: [chatId], owner: { openId: ownerOpenId, unionId: ownerUnionId }, required: true },
      beforeSend: () => { throw Object.assign(new Error('session_not_current'), { code: 'session_not_current' }); },
    }, {
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'mid' } as any),
      requestGrant: async () => ({
        ok: true,
        value: {
          tool: 'lark-cli',
          unionId: ownerUnionId,
          expiresAt: Date.now() + 60_000,
          variables: { LARKSUITE_CLI_APP_ID: 'cli_plat', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-tok' },
          grantedScopes: [NATIVE_OWNER_SEND_SCOPE],
        },
      }),
      post: async () => { platformPosts += 1; return { status: 200, json: { code: 0, data: { message_id: 'om_never_pb' } } }; },
      resolveUnionId: async () => ownerUnionId,
      provenanceDataDir: dir,
    });
    expect(platBeforeSendFail).toMatchObject({ ok: false, code: 'session_not_current', providerAttempted: false });
    expect(platformPosts).toBe(0);
    const platBsContent = JSON.stringify({
      zh_cn: { title: '', content: [[{ tag: 'text', text: 'Platform beforeSend failure body' }]] },
    });
    expect(isPersonalSubstituteOwnerOutboundEcho(
      appId,
      { message_type: 'post', chat_id: chatId, content: platBsContent, create_time: String(Date.now()) },
      { sender_type: 'user', sender_id: { open_id: ownerOpenId, union_id: ownerUnionId } },
    )).toBe(false);
    expect(isRecordedOwnerSendProvenance(
      dir,
      chatId,
      { message_id: 'om_human_plat_bs', message_type: 'post', content: platBsContent, create_time: Date.now() },
      { sender_type: 'user', sender_id: { open_id: ownerOpenId, union_id: ownerUnionId } },
      Date.now(),
      appId,
    )).toBe(false);

    // Pre-POST abort (signal aborted inside beforeSend right before POST) on BOTH channels rolls back BOTH outbox and provenance
    const platAbortCtrl = new AbortController();
    const platAborted = await sendOwnerTextViaPlatform({
      bot: botCfg as any,
      owner: { openId: ownerOpenId, unionId: ownerUnionId },
      sessionId: 'sess_v6_1',
      target: { chatId, replyToMessageId: rootId, replyInThread: true },
      text: 'Platform aborted before POST',
      clientRequestId: 'req_plat_abort',
      echo: { chatIds: [chatId], owner: { openId: ownerOpenId, unionId: ownerUnionId }, required: true },
      signal: platAbortCtrl.signal,
      beforeSend: () => { platAbortCtrl.abort(); },
    }, {
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'mid' } as any),
      requestGrant: async () => ({
        ok: true,
        value: {
          tool: 'lark-cli',
          unionId: ownerUnionId,
          expiresAt: Date.now() + 60_000,
          variables: { LARKSUITE_CLI_APP_ID: 'cli_plat', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-tok' },
          grantedScopes: [NATIVE_OWNER_SEND_SCOPE],
        },
      }),
      post: async () => { platformPosts += 1; return { status: 200, json: { code: 0, data: { message_id: 'om_never_pa' } } }; },
      resolveUnionId: async () => ownerUnionId,
      provenanceDataDir: dir,
    });
    expect(platAborted).toMatchObject({ ok: false, code: 'steward_request_cancelled', providerAttempted: false });
    expect(platformPosts).toBe(0);
    const platAbortContent = JSON.stringify({
      zh_cn: { title: '', content: [[{ tag: 'text', text: 'Platform aborted before POST' }]] },
    });
    expect(isPersonalSubstituteOwnerOutboundEcho(
      appId,
      { message_type: 'post', chat_id: chatId, content: platAbortContent, create_time: String(Date.now()) },
      { sender_type: 'user', sender_id: { open_id: ownerOpenId, union_id: ownerUnionId } },
    )).toBe(false);
    expect(isRecordedOwnerSendProvenance(
      dir,
      chatId,
      { message_id: 'om_human_plat_abort', message_type: 'post', content: platAbortContent, create_time: Date.now() },
      { sender_type: 'user', sender_id: { open_id: ownerOpenId, union_id: ownerUnionId } },
      Date.now(),
      appId,
    )).toBe(false);

    // Private-bot beforeSend throw AND pre-POST abort MUST roll back BOTH outbox and provenance
    let privatePosts = 0;
    const privAbortCtrl = new AbortController();
    const privAborted = await sendOwnerTextViaPrivateBot({
      bot: botCfg as any,
      openId: ownerOpenId,
      target: { chatId, replyToMessageId: rootId, replyInThread: true },
      text: 'Private aborted before POST',
      clientRequestId: 'req_priv_abort',
      provenanceKind: 'native_owner_send',
      echo: { chatIds: [chatId], owner: { openId: ownerOpenId, unionId: ownerUnionId }, required: true },
      signal: privAbortCtrl.signal,
      beforeSend: () => { privAbortCtrl.abort(); },
    }, {
      checkScopes: () => ({ state: 'ready', missingScopes: [] }),
      resolveToken: async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] }),
      post: async () => { privatePosts += 1; return { status: 200, json: { code: 0, data: { message_id: 'om_never_pva' } } }; },
      provenanceDataDir: dir,
    });
    expect(privAborted).toMatchObject({ ok: false, code: 'request_cancelled', providerAttempted: false });
    expect(privatePosts).toBe(0);
    const privAbortContent = JSON.stringify({
      zh_cn: { title: '', content: [[{ tag: 'text', text: 'Private aborted before POST' }]] },
    });
    expect(isPersonalSubstituteOwnerOutboundEcho(
      appId,
      { message_type: 'post', chat_id: chatId, content: privAbortContent, create_time: String(Date.now()) },
      { sender_type: 'user', sender_id: { open_id: ownerOpenId, union_id: ownerUnionId } },
    )).toBe(false);
    expect(isRecordedOwnerSendProvenance(
      dir,
      chatId,
      { message_id: 'om_human_priv_abort', message_type: 'post', content: privAbortContent, create_time: Date.now() },
      { sender_type: 'user', sender_id: { open_id: ownerOpenId, union_id: ownerUnionId } },
      Date.now(),
      appId,
    )).toBe(false);
    const privBeforeSendFail = await sendOwnerTextViaPrivateBot({
      bot: botCfg as any,
      openId: ownerOpenId,
      target: { chatId, replyToMessageId: rootId, replyInThread: true },
      text: 'Private pre-POST failure body',
      clientRequestId: 'req_priv_beforesend',
      provenanceKind: 'native_owner_send',
      echo: { chatIds: [chatId], owner: { openId: ownerOpenId, unionId: ownerUnionId }, required: true },
      beforeSend: () => { throw Object.assign(new Error('authorization_revoked'), { code: 'authorization_revoked' }); },
    }, {
      checkScopes: () => ({ state: 'ready', missingScopes: [] }),
      resolveToken: async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] }),
      post: async () => { privatePosts += 1; return { status: 200, json: { code: 0, data: { message_id: 'om_never2' } } }; },
      provenanceDataDir: dir,
    });
    expect(privBeforeSendFail).toMatchObject({ ok: false, code: 'authorization_revoked', providerAttempted: false });
    expect(privatePosts).toBe(0);

    const privPostContent = JSON.stringify({
      zh_cn: { title: '', content: [[{ tag: 'text', text: 'Private pre-POST failure body' }]] },
    });
    expect(isPersonalSubstituteOwnerOutboundEcho(
      appId,
      { message_type: 'post', chat_id: chatId, content: privPostContent, create_time: String(Date.now()) },
      { sender_type: 'user', sender_id: { open_id: ownerOpenId, union_id: ownerUnionId } },
    )).toBe(false);
    expect(isRecordedOwnerSendProvenance(
      dir,
      chatId,
      { message_id: 'om_human_priv_same', message_type: 'post', content: privPostContent, create_time: Date.now() },
      { sender_type: 'user', sender_id: { open_id: ownerOpenId, union_id: ownerUnionId } },
      Date.now(),
      appId,
    )).toBe(false);

    // Real inbound router: genuine human sending identical text enters CLI and resets botRoundGuard!
    await router.deliver({
      messageId: 'om_human_priv_same',
      msgType: 'post',
      content: privPostContent,
      senderOpenId: ownerOpenId,
      senderUnionId: ownerUnionId,
      createTime: Date.now(),
    });
    expect(router.cliDeliveries).toEqual(['om_human_priv_same']);
    expect(roundStore.inspectBucket(appId, chatId, rootId, 'cli_peer')?.completedRounds).toBe(0);

    // Re-seed round counter to verify positive protection:
    // Same-key retry after an earlier uncertain POST + concurrent identical text from a different request!
    roundStore.evaluateInboundBotTrigger({
      appId, chatId, rootId, peerKey: 'cli_peer', messageId: 'om_seed2',
      policy: { mode: 'confirm', maxRounds: 5 },
    });
    roundStore.recordEffectiveReply({ appId, triggerMessageId: 'om_seed2', replyMessageId: 'om_seed2_r' });

    const sharedBody = 'Shared uncertain and retry body';
    const sharedPostContent = JSON.stringify({
      zh_cn: { title: '', content: [[{ tag: 'text', text: sharedBody }]] },
    });
    // Attempt #1 for req_uncertain_keep POSTs and gets HTTP 500 -> uncertain!
    const attempt1 = await sendOwnerTextViaPrivateBot({
      bot: botCfg as any,
      openId: ownerOpenId,
      target: { chatId, replyToMessageId: rootId, replyInThread: true },
      text: sharedBody,
      clientRequestId: 'req_uncertain_keep',
      provenanceKind: 'native_owner_send',
      echo: { chatIds: [chatId], owner: { openId: ownerOpenId, unionId: ownerUnionId }, required: true },
    }, {
      checkScopes: () => ({ state: 'ready', missingScopes: [] }),
      resolveToken: async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] }),
      post: async () => ({ status: 500, json: { code: 500 } }),
      provenanceDataDir: dir,
    });
    expect(attempt1).toMatchObject({ ok: false, providerAttempted: true });

    // Concurrent DIFFERENT request with IDENTICAL text fails pre-POST
    const concurrentOtherAbort = await sendOwnerTextViaPrivateBot({
      bot: botCfg as any,
      openId: ownerOpenId,
      target: { chatId, replyToMessageId: rootId, replyInThread: true },
      text: sharedBody,
      clientRequestId: 'req_other_concurrent',
      provenanceKind: 'native_owner_send',
      echo: { chatIds: [chatId], owner: { openId: ownerOpenId, unionId: ownerUnionId }, required: true },
      beforeSend: () => { throw Object.assign(new Error('session_not_current'), { code: 'session_not_current' }); },
    }, {
      checkScopes: () => ({ state: 'ready', missingScopes: [] }),
      resolveToken: async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] }),
      post: async () => { throw new Error('must not post'); },
      provenanceDataDir: dir,
    });
    expect(concurrentOtherAbort).toMatchObject({ ok: false, providerAttempted: false });

    // SAME-KEY retry for req_uncertain_keep fails pre-POST (beforeSend throws) -> MUST NOT erase attempt #1's outbox/provenance!
    const sameKeyRetryAbort = await sendOwnerTextViaPrivateBot({
      bot: botCfg as any,
      openId: ownerOpenId,
      target: { chatId, replyToMessageId: rootId, replyInThread: true },
      text: sharedBody,
      clientRequestId: 'req_uncertain_keep',
      provenanceKind: 'native_owner_send',
      echo: { chatIds: [chatId], owner: { openId: ownerOpenId, unionId: ownerUnionId }, required: true },
      beforeSend: () => { throw Object.assign(new Error('session_not_current'), { code: 'session_not_current' }); },
    }, {
      checkScopes: () => ({ state: 'ready', missingScopes: [] }),
      resolveToken: async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] }),
      post: async () => { throw new Error('must not post'); },
      provenanceDataDir: dir,
    });
    expect(sameKeyRetryAbort).toMatchObject({ ok: false, providerAttempted: false });

    // Early WS echo from attempt #1 MUST STILL be suppressed and MUST NOT reset botRoundGuard!
    await router.deliver({
      messageId: 'om_early_ws_attempt1',
      msgType: 'post',
      content: sharedPostContent,
      senderOpenId: ownerOpenId,
      senderUnionId: ownerUnionId,
      createTime: Date.now(),
    });
    expect(router.cliDeliveries).toEqual(['om_human_priv_same']);
    expect(roundStore.inspectBucket(appId, chatId, rootId, 'cli_peer')?.completedRounds).toBe(1);

    // Same-key retry on PLATFORM failing at provenance_unavailable also preserves prior outbox!
    const platSameKeyFailProv = await sendOwnerTextViaPlatform({
      bot: botCfg as any,
      owner: { openId: ownerOpenId, unionId: ownerUnionId },
      sessionId: 'sess_v6_1',
      target: { chatId, replyToMessageId: rootId, replyInThread: true },
      text: sharedBody,
      clientRequestId: 'req_uncertain_keep',
      echo: { chatIds: [chatId], owner: { openId: ownerOpenId, unionId: ownerUnionId }, required: true },
    }, {
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'mid' } as any),
      requestGrant: async () => ({
        ok: true,
        value: {
          tool: 'lark-cli',
          unionId: ownerUnionId,
          expiresAt: Date.now() + 60_000,
          variables: { LARKSUITE_CLI_APP_ID: 'cli_plat', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-tok' },
          grantedScopes: [NATIVE_OWNER_SEND_SCOPE],
        },
      }),
      post: async () => { throw new Error('must not post'); },
      resolveUnionId: async () => ownerUnionId,
      provenanceDataDir: provDirBad,
    });
    expect(platSameKeyFailProv).toMatchObject({ ok: false, code: 'provenance_unavailable', providerAttempted: false });
    expect(isPersonalSubstituteOwnerOutboundEcho(
      appId,
      { message_type: 'post', chat_id: chatId, content: sharedPostContent, create_time: String(Date.now()) },
      { sender_type: 'user', sender_id: { open_id: ownerOpenId, union_id: ownerUnionId } },
    )).toBe(true);

    // Already-succeeded message alias survives unrelated pre-POST rollback
    notePersonalSubstituteOwnerMessageAliases(appId, [chatId], ['om_succeeded_keep'], Date.now(), 'req_other_settled');
    // Unwritable outbox still fails closed before POST
    const outboxPath = join(dir, 'personal-substitute-state.json');
    isPersonalSubstituteChatPaused(appId, chatId);
    rmSync(outboxPath, { force: true });
    mkdirSync(outboxPath, { recursive: true });
    const blockedUnwritable = await sendOwnerTextViaPrivateBot({
      bot: botCfg as any,
      openId: ownerOpenId,
      target: { chatId, replyToMessageId: rootId, replyInThread: true },
      text: 'Unwritable still fails closed',
      clientRequestId: 'req_unwritable_failclosed',
      provenanceKind: 'native_owner_send',
      echo: { chatIds: [chatId], owner: { openId: ownerOpenId, unionId: ownerUnionId }, required: true },
    }, {
      checkScopes: () => ({ state: 'ready', missingScopes: [] }),
      resolveToken: async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] }),
      post: async () => { throw new Error('must not post'); },
      provenanceDataDir: dir,
    });
    expect(blockedUnwritable).toMatchObject({ ok: false, code: 'echo_evidence_unavailable', providerAttempted: false });

    router.rt.close();
  });

  // === ITEM 2: Cross-channel re-preview after uncertain outcome (private->platform & platform->private + restart) ===
  it('Item 2: blocks cross-channel resend after uncertain outcome in BOTH directions (private->platform & platform->private, including across restart) without extending the 10-minute window', async () => {
    for (const [firstChannel, secondChannel] of [
      ['private-bot', 'platform'],
      ['platform', 'private-bot'],
    ] as const) {
      const dir = makeTmpDir(`botmux-v6-item2-${firstChannel}-`);
      config.session.dataDir = dir;
      let clock = 1_767_000_000_000;
      let activeChannel: 'private-bot' | 'platform' = firstChannel;
      let failFirstPost = true;
      const posts: Array<{ channel: string; clientRequestId?: string; uuid?: string }> = [];
      const session: Session = {
        sessionId: 'sess_v6_ch',
        chatId: 'oc_v6_ch',
        chatType: 'group',
        scope: 'thread',
        rootMessageId: 'om_v6_topic_root',
        larkAppId: 'cli_v6_ch',
        status: 'active',
      } as Session;

      const makeService = () => {
        const probeDeps = makeSwitchableProbeDeps(() => activeChannel, 'ou_v6_ch_own', () => clock);
        return new NativeOwnerSendService({
          ledgerDataDir: dir,
          now: () => clock,
          readBot: () => ({
            larkAppId: 'cli_v6_ch',
            larkAppSecret: 'sec',
            name: 'ChannelBot',
            brand: 'feishu',
            allowedUsers: ['ou_v6_ch_own'],
            ownerOpenId: 'ou_v6_ch_own',
            nativeOwnerSendEnabled: true,
          }),
          readBotName: () => 'ChannelBot',
          readBotOpenId: () => 'ou_v6_ch_self',
          readOwner: () => ({ state: 'resolved', openId: 'ou_v6_ch_own', unionId: 'on_v6_ch_own', name: 'Owner' }),
          findSession: id => (id === session.sessionId ? session : undefined),
          isSessionGroup: () => false,
          resolveChatMode: async () => 'topic',
          fetchChatBotRosterPage: async () => ({ ok: true, page: { items: [], hasMore: false } }),
          probeCoordinator: new NativeOwnerSendProbeCoordinator(probeDeps, 30_000),
          probeDeps,
          readUserTokenEpoch: () => 1,
          sendPrivateBot: async input => {
            const uuid = input.clientRequestId ? ownerPlatformMessageUuid(input.clientRequestId) : undefined;
            posts.push({ channel: 'private-bot', clientRequestId: input.clientRequestId, uuid });
            if (failFirstPost) {
              failFirstPost = false;
              return { ok: false, code: 'lark_send_network', providerAttempted: true };
            }
            return { ok: true, messageId: `om_pb_${posts.length}`, providerAttempted: true };
          },
          sendPlatform: async input => {
            const uuid = input.clientRequestId ? ownerPlatformMessageUuid(input.clientRequestId) : undefined;
            posts.push({ channel: 'platform', clientRequestId: input.clientRequestId, uuid });
            if (failFirstPost) {
              failFirstPost = false;
              return { ok: false, code: 'steward_send_timeout', providerAttempted: true };
            }
            return { ok: true, messageId: `om_pl_${posts.length}`, providerAttempted: true };
          },
          noteOwnerMessageAliases: () => {},
          listLocalDaemons: async () => [],
        });
      };

      const svc1 = makeService();
      const p1 = await svc1.createPreview(session.sessionId, {
        mode: 'reply_origin_topic',
        text: 'Cross-channel idempotency guard text',
      });
      expect(p1.channel).toBe(firstChannel);
      // Mint a competing preview on the OTHER channel BEFORE p1 is confirmed (pre-minted cross-channel race)
      activeChannel = secondChannel;
      const p2PreMinted = await svc1.createPreview(session.sessionId, {
        mode: 'reply_origin_topic',
        text: 'Cross-channel idempotency guard text',
      });
      expect(p2PreMinted.channel).toBe(secondChannel);
      activeChannel = firstChannel;

      await expect(svc1.confirmSend(session.sessionId, {
        confirmationToken: p1.confirmationToken,
        clientRequestId: p1.clientRequestId,
        payloadDigest: p1.payloadDigest,
      })).rejects.toMatchObject({ details: { providerAttempted: true, outcomeUnknown: true } });
      expect(posts).toHaveLength(1);
      const originalUuid = posts[0]!.uuid;
      const originalRequestId = p1.clientRequestId;

      // Confirming the pre-minted preview on the OTHER channel MUST ALSO be blocked (0 new POSTs)!
      activeChannel = secondChannel;
      await expect(svc1.confirmSend(session.sessionId, {
        confirmationToken: p2PreMinted.confirmationToken,
        clientRequestId: p2PreMinted.clientRequestId,
        payloadDigest: p2PreMinted.payloadDigest,
      })).rejects.toMatchObject({
        code: 'channel_switch_blocked_uncertain_operation',
        status: 409,
        details: { providerAttempted: false, outcomeUnknown: true },
      });
      expect(posts).toHaveLength(1);
      // Same-process re-preview MUST block cross-channel duplicate send with 0 new POSTs!
      await expect(svc1.createPreview(session.sessionId, {
        mode: 'reply_origin_topic',
        text: 'Cross-channel idempotency guard text',
      })).rejects.toMatchObject({
        code: 'channel_switch_blocked_uncertain_operation',
        status: 409,
        details: { providerAttempted: false, outcomeUnknown: true },
      });
      expect(posts).toHaveLength(1);

      // Restart service (fresh RAM, same durable ledger) -> STILL blocks cross-channel re-preview!
      const svc2 = makeService();
      clock += 60_000;
      await expect(svc2.createPreview(session.sessionId, {
        mode: 'reply_origin_topic',
        text: 'Cross-channel idempotency guard text',
      })).rejects.toMatchObject({
        code: 'channel_switch_blocked_uncertain_operation',
        status: 409,
        details: { providerAttempted: false, outcomeUnknown: true },
      });
      expect(posts).toHaveLength(1);

      // Different body on secondChannel is NOT blocked (isolation preserved)
      const pOtherBody = await svc2.createPreview(session.sessionId, {
        mode: 'reply_origin_topic',
        text: 'Completely different message',
      });
      expect(pOtherBody.channel).toBe(secondChannel);

      // Restoring original channel within 10m reuses exact original clientRequestId & uuid without extending window!
      activeChannel = firstChannel;
      const pRetryOrig = await svc2.createPreview(session.sessionId, {
        mode: 'reply_origin_topic',
        text: 'Cross-channel idempotency guard text',
      });
      expect(pRetryOrig.clientRequestId).toBe(originalRequestId);
      const settled = await svc2.confirmSend(session.sessionId, {
        confirmationToken: pRetryOrig.confirmationToken,
        clientRequestId: pRetryOrig.clientRequestId,
        payloadDigest: pRetryOrig.payloadDigest,
      });
      expect(settled.sent).toBe(true);
      expect(posts).toHaveLength(2);
      expect(posts[1]!.uuid).toBe(originalUuid);

      // After settlement, switching channel and re-previewing/confirming replays authoritative receipt with 0 extra POSTs!
      activeChannel = secondChannel;
      const pAfterSettled = await svc2.createPreview(session.sessionId, {
        mode: 'reply_origin_topic',
        text: 'Cross-channel idempotency guard text',
      });
      const replayed = await svc2.confirmSend(session.sessionId, {
        confirmationToken: pAfterSettled.confirmationToken,
        clientRequestId: pAfterSettled.clientRequestId,
        payloadDigest: pAfterSettled.payloadDigest,
      });
      expect(replayed.replayed).toBe(true);
      expect(replayed.messageId).toBe(settled.messageId);
      expect(posts).toHaveLength(2);

      // Window expiry check on a fresh uncertain operation: after 10m + 1ms, new channel is allowed fresh
      clock += NATIVE_OWNER_SEND_RETENTION_MS + 1;
      const pExpiredFresh = await svc2.createPreview(session.sessionId, {
        mode: 'reply_origin_topic',
        text: 'Cross-channel idempotency guard text',
      });
      expect(pExpiredFresh.channel).toBe(secondChannel);
      expect(pExpiredFresh.clientRequestId).not.toBe(originalRequestId);
    }
  });

  // === ITEM 3: Ordinary chat-scope session with audit rootMessageId ===
  it('Item 3: refuses reply_origin_topic for chat-scope sessions that carry an audit rootMessageId (context, preview, confirm, and stale persisted tickets), while keeping thread-scope working', async () => {
    const dir = makeTmpDir('botmux-v6-item3-');
    config.session.dataDir = dir;
    let clock = 1_767_100_000_000;
    let posts = 0;

    let currentSession: Session = {
      sessionId: 'sess_chat_audit',
      chatId: 'oc_v6_chat',
      chatType: 'group',
      scope: 'chat',
      rootMessageId: 'om_audit_seed_999',
      larkAppId: 'cli_v6_scope',
      status: 'active',
    } as Session;
    const threadSession: Session = {
      sessionId: 'sess_real_thread',
      chatId: 'oc_v6_chat',
      chatType: 'group',
      scope: 'thread',
      rootMessageId: 'om_real_thread_root',
      larkAppId: 'cli_v6_scope',
      status: 'active',
    } as Session;

    const probeDeps = makeSwitchableProbeDeps(() => 'private-bot', 'ou_v6_scope_own', () => clock);
    const makeService = () => new NativeOwnerSendService({
      ledgerDataDir: dir,
      now: () => clock,
      readBot: () => ({
        larkAppId: 'cli_v6_scope',
        larkAppSecret: 'sec',
        name: 'ScopeBot',
        brand: 'feishu',
        allowedUsers: ['ou_v6_scope_own'],
        ownerOpenId: 'ou_v6_scope_own',
        nativeOwnerSendEnabled: true,
      }),
      readBotName: () => 'ScopeBot',
      readBotOpenId: () => 'ou_v6_scope_self',
      readOwner: () => ({ state: 'resolved', openId: 'ou_v6_scope_own', unionId: 'on_v6_scope_own', name: 'Owner' }),
      findSession: id => (id === currentSession.sessionId ? currentSession : id === threadSession.sessionId ? threadSession : undefined),
      isSessionGroup: () => false,
      resolveChatMode: async () => 'group',
      fetchChatBotRosterPage: async () => ({
        ok: true,
        page: {
          items: [
            { botId: 'ou_v6_scope_self', botName: 'ScopeBot' },
            { botId: 'ou_v6_other', botName: 'OtherBot' },
          ],
          hasMore: false,
        },
      }),
      probeCoordinator: new NativeOwnerSendProbeCoordinator(probeDeps, 30_000),
      probeDeps,
      readUserTokenEpoch: () => 1,
      sendPrivateBot: async () => {
        posts += 1;
        return { ok: true, messageId: `om_scope_sent_${posts}`, providerAttempted: true };
      },
      noteOwnerMessageAliases: () => {},
      listLocalDaemons: async () => [],
    });

    const svc = makeService();
    // 1. Context on chat-scope session with audit rootMessageId
    const ctx = await svc.getSessionContext(currentSession.sessionId);
    expect(ctx.scope).toBe('chat');
    expect(ctx.rootMessageId).toBeUndefined();
    expect(ctx.capabilities.replyOriginTopic).toEqual({ supported: false, reason: 'origin_topic_missing' });
    expect(ctx.capabilities.dispatchGroupBot).toEqual({ supported: true });

    // 2. Preview on chat-scope session rejects reply_origin_topic
    await expect(svc.createPreview(currentSession.sessionId, {
      mode: 'reply_origin_topic',
      text: 'Must not reply to audit seed',
    })).rejects.toMatchObject({ code: 'origin_topic_missing', status: 422 });
    expect(posts).toBe(0);

    // 3. Stale persisted ledger ticket with mode: 'reply_origin_topic' on chat-scope session is rejected before POST!
    const ledger = new NativeOwnerSendLedger(dir);
    const staleToken = 'a'.repeat(64);
    const staleBody = 'Stale legacy reply to audit seed';
    const staleDigest = createHash('sha256').update(JSON.stringify([
      'native-owner-send-v1', 'cli_v6_scope', currentSession.sessionId, 'ou_v6_scope_own', 'on_v6_scope_own',
      1, 'private-bot', 'reply_origin_topic', 'oc_v6_chat', 'om_audit_seed_999', '', '', '', '', staleBody,
    ])).digest('hex');
    const staleClientReq = 'nos_stale_chat_audit_1';
    const claim = ledger.claimInFlight({
      tokenHash: hashConfirmationToken(staleToken),
      payloadDigest: staleDigest,
      ticketExpiresAt: clock + 60_000,
      clientRequestId: staleClientReq,
      providerUuid: ownerPlatformMessageUuid(staleClientReq),
      operationKey: 'b'.repeat(64),
      appId: 'cli_v6_scope',
      sessionId: currentSession.sessionId,
      ownerOpenId: 'ou_v6_scope_own',
      ownerUnionId: 'on_v6_scope_own',
      authEpoch: 1,
      channel: 'private-bot',
      mode: 'reply_origin_topic',
      chatId: 'oc_v6_chat',
      chatMode: 'group',
      originRootMessageId: 'om_audit_seed_999',
      createdAt: clock,
      retentionExpiresAt: clock + NATIVE_OWNER_SEND_RETENTION_MS,
      pid: process.pid,
      instanceId: 'inst_stale_1',
    }, clock);
    expect(claim.status).toBe('claimed');
    ledger.settleUncertain(staleClientReq, 'inst_stale_1', clock);

    const svcAfterRestart = makeService();
    await expect(svcAfterRestart.confirmSend(currentSession.sessionId, {
      confirmationToken: staleToken,
      clientRequestId: staleClientReq,
      payloadDigest: staleDigest,
      bodyText: staleBody,
    })).rejects.toMatchObject({ code: 'session_not_current', status: 409, details: { providerAttempted: false } });
    expect(posts).toBe(0);

    // 3b. In-memory stale ticket: thread preview minted, then session changes to chat-scope with same audit rootMessageId!
    const mutableSession: Session = {
      ...currentSession,
      scope: 'thread',
    } as Session;
    currentSession = mutableSession;
    const pWasThread = await svc.createPreview(currentSession.sessionId, {
      mode: 'reply_origin_topic',
      text: 'Minted before scope downgrade',
    });
    currentSession = {
      ...mutableSession,
      scope: 'chat',
    } as Session;
    await expect(svc.confirmSend(currentSession.sessionId, {
      confirmationToken: pWasThread.confirmationToken,
      clientRequestId: pWasThread.clientRequestId,
      payloadDigest: pWasThread.payloadDigest,
    })).rejects.toMatchObject({ code: 'session_not_current', status: 409, details: { providerAttempted: false } });
    expect(posts).toBe(0);

    // 4. Positive control: real thread-scope session STILL succeeds!
    const threadCtx = await svc.getSessionContext(threadSession.sessionId);
    expect(threadCtx.scope).toBe('thread');
    expect(threadCtx.rootMessageId).toBe('om_real_thread_root');
    expect(threadCtx.capabilities.replyOriginTopic).toEqual({ supported: true });
    const tp = await svc.createPreview(threadSession.sessionId, {
      mode: 'reply_origin_topic',
      text: 'Legitimate thread reply',
    });
    const tRes = await svc.confirmSend(threadSession.sessionId, {
      confirmationToken: tp.confirmationToken,
      clientRequestId: tp.clientRequestId,
      payloadDigest: tp.payloadDigest,
    });
    expect(tRes.sent).toBe(true);
    expect(posts).toBe(1);
  });

  // === ITEM 4: Same-name Bot ACK attribution strictly requires unique localBotAppId ===
  it('Item 4: never borrows another same-name local daemon ACK when targetBot lacks unique localBotAppId, and still returns exact ACK for uniquely bound targets', async () => {
    const dir = makeTmpDir('botmux-v6-item4-');
    config.session.dataDir = dir;
    const clock = 1_767_200_000_000;
    const probeDeps = makeSwitchableProbeDeps(() => 'private-bot', 'ou_v6_ack_own', () => clock);
    const session: Session = {
      sessionId: 'sess_v6_ack',
      chatId: 'oc_v6_ack',
      chatType: 'group',
      scope: 'chat',
      larkAppId: 'cli_v6_ack_src',
      status: 'active',
    } as Session;
    const queriedDaemons: string[] = [];

    const svc = new NativeOwnerSendService({
      ledgerDataDir: dir,
      now: () => clock,
      readBot: () => ({
        larkAppId: 'cli_v6_ack_src',
        larkAppSecret: 'sec',
        name: 'SourceBot',
        brand: 'feishu',
        allowedUsers: ['ou_v6_ack_own'],
        ownerOpenId: 'ou_v6_ack_own',
        nativeOwnerSendEnabled: true,
      }),
      readBotName: () => 'SourceBot',
      readBotOpenId: () => 'ou_v6_ack_self',
      readOwner: () => ({ state: 'resolved', openId: 'ou_v6_ack_own', unionId: 'on_v6_ack_own', name: 'Owner' }),
      findSession: id => (id === session.sessionId ? session : undefined),
      isSessionGroup: () => false,
      resolveChatMode: async () => 'group',
      fetchChatBotRosterPage: async () => ({
        ok: true,
        page: {
          items: [
            { botId: 'ou_v6_ack_self', botName: 'SourceBot' },
            { botId: 'ou_bot_A', botName: 'Ops Bot' },
            { botId: 'ou_bot_B', botName: 'Ops Bot' },
            { botId: 'ou_unique_C', botName: 'Unique Reviewer' },
          ],
          hasMore: false,
        },
      }),
      probeCoordinator: new NativeOwnerSendProbeCoordinator(probeDeps, 30_000),
      probeDeps,
      readUserTokenEpoch: () => 1,
      sendPrivateBot: async () => ({ ok: true, messageId: 'om_v6_ack_msg', providerAttempted: true }),
      noteOwnerMessageAliases: () => {},
      listLocalDaemons: async () => [
        { botAppId: 'cli_bot_A', ipcPort: 49901, botName: 'Ops Bot' },
        { botAppId: 'cli_bot_A2', ipcPort: 49902, botName: 'Ops Bot' },
        { botAppId: 'cli_unique_C', ipcPort: 49903, botName: 'Unique Reviewer' },
      ],
      readDaemonOwner: () => ({ openId: 'ou_owner_other_app', unionId: 'on_v6_ack_own' }),
      queryDaemonAck: async (daemon, messageId) => {
        queriedDaemons.push(daemon.botAppId);
        return {
          found: true,
          record: {
            botAppId: daemon.botAppId,
            messageId,
            status: 'consumed',
            stage: 'thread_reply',
            updatedAt: clock,
          },
        };
      },
      ackSleep: async () => {},
    });

    const ctx = await svc.getSessionContext(session.sessionId);
    const botB = ctx.targetBots.find(b => b.targetBotId === 'ou_bot_B');
    expect(botB).toMatchObject({ targetBotId: 'ou_bot_B', displayName: 'Ops Bot', nameAmbiguous: true, sameMachineAckSupported: false });
    expect(botB?.localBotAppId).toBeUndefined();

    // Dispatch to ambiguous same-name bot ou_bot_B -> MUST NOT query cli_bot_A or return consumed!
    const pB = await svc.createPreview(session.sessionId, {
      mode: 'dispatch_group_bot',
      text: 'Task for B',
      targetBotId: 'ou_bot_B',
      targetBotName: 'Ops Bot',
    });
    const rB = await svc.confirmSend(session.sessionId, {
      confirmationToken: pB.confirmationToken,
      clientRequestId: pB.clientRequestId,
      payloadDigest: pB.payloadDigest,
    });
    expect(rB.sent).toBe(true);
    expect(rB.ack?.status).toBe('unconfirmed_timeout');
    expect(rB.ack?.checkedDaemons).toBe(0);
    expect(rB.ack?.botAppId).toBeUndefined();
    expect(queriedDaemons).toEqual([]);

    // Refresh ACK endpoint for that same message MUST ALSO remain unconfirmed (0 daemons queried)!
    const refreshedB = await svc.queryMessageAck(session.sessionId, rB.messageId);
    expect(refreshedB.ack.status).toBe('unconfirmed_timeout');
    expect(refreshedB.ack.checkedDaemons).toBe(0);
    expect(queriedDaemons).toEqual([]);

    // Positive control: uniquely bound target Bot STILL gets consumed ACK from its exact daemon!
    const pC = await svc.createPreview(session.sessionId, {
      mode: 'dispatch_group_bot',
      text: 'Task for Unique Reviewer',
      targetBotId: 'ou_unique_C',
      targetBotName: 'Unique Reviewer',
    });
    const rC = await svc.confirmSend(session.sessionId, {
      confirmationToken: pC.confirmationToken,
      clientRequestId: pC.clientRequestId,
      payloadDigest: pC.payloadDigest,
    });
    expect(rC.ack?.status).toBe('consumed');
    expect(rC.ack?.botAppId).toBe('cli_unique_C');
    expect(rC.ack?.checkedDaemons).toBe(1);
    expect(queriedDaemons).toEqual(['cli_unique_C']);
  });

  // === ITEM 5: Filter buttons, runtime feedback, turn/round controls across real cards & localizedText.blocks ===
  it('Item 5: strips buttons, feedback status, turn controls, and bot-round control cards from visible draft extraction including localizedText.blocks', () => {
    // 1. Real Schema 1.0 i18n_elements card with prose + action button
    const rawLocalizedCard = {
      schema: '1.0',
      header: {
        title: { tag: 'plain_text', content: 'Summary', i18n: { en_us: 'Summary', zh_cn: '总结' } },
      },
      i18n_elements: {
        en_us: [
          { tag: 'markdown', content: 'Final answer' },
          { tag: 'markdown', element_id: 'botmux_feedback_status', content: 'Selected: **Model X**' },
          { tag: 'markdown', element_id: 'botmux_turn_control', content: 'Continue or stop' },
          { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: 'Open terminal' } }] },
        ],
        zh_cn: [
          { tag: 'markdown', content: '最终答复' },
          { tag: 'markdown', element_id: 'botmux_feedback_status', content: '已选择：**模型 X**' },
          { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '打开终端' } }] },
        ],
      },
    };
    const localizedMsg = buildStructuredHistoryMessage({
      msg_type: 'interactive',
      message_id: 'om_v6_localized_btn',
      sender: { sender_type: 'app', id: 'cli_bot' },
      body: { content: JSON.stringify(rawLocalizedCard) },
    });
    expect(extractVisibleAiReplyDraft(localizedMsg, 'en')).toBe('Final answer');
    expect(extractVisibleAiReplyDraft(localizedMsg, 'zh')).toBe('最终答复');

    // 2. Real Schema 2.0 card with botmux_feedback_status, botmux_turn_control, botmux_turn_control_ask_*, and real heading botmux_md_h1_0
    const runtimeCard = {
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', element_id: 'botmux_md_h1_0', content: '# 排查结论' },
          { tag: 'markdown', content: 'Final answer' },
          { tag: 'markdown', element_id: 'botmux_feedback_status', content: '已选择：**模型 X**' },
          { tag: 'markdown', element_id: 'botmux_feedback_comment_done', content: '已补充说明' },
          { tag: 'markdown', element_id: 'botmux_turn_control', content: '继续或停止' },
          { tag: 'markdown', element_id: 'botmux_turn_control_ask_0123456789abcdef_0', content: '待回答问题' },
          { tag: 'markdown', element_id: 'botmux_turn_error', content: '内部错误提示' },
        ],
      },
    };
    const runtimeMsg = buildStructuredHistoryMessage({
      msg_type: 'interactive',
      message_id: 'om_v6_runtime_el',
      sender: { sender_type: 'app', id: 'cli_bot' },
      body: { content: JSON.stringify(runtimeCard) },
    });
    expect(extractVisibleAiReplyDraft(runtimeMsg, 'zh')).toBe('# 排查结论\n\nFinal answer');

    // 3. Real bot-round confirmation card MUST NOT qualify as an AI answer draft!
    const roundConfirmCardJson = buildBotRoundConfirmCard({
      appId: 'cli_v6',
      chatId: 'oc_v6',
      topicKey: 'om_root',
      peerKey: 'cli_peer',
      peerName: 'PeerBot',
      nonce: 'n1',
      completedRounds: 5,
      budgetRounds: 5,
      continueStep: 5,
      heldCount: 1,
      locale: 'zh',
    });
    const roundConfirmMsg = buildStructuredHistoryMessage({
      msg_type: 'interactive',
      message_id: 'om_v6_round_ctrl',
      sender: { sender_type: 'app', id: 'cli_bot' },
      body: { content: roundConfirmCardJson },
    });
    expect(extractVisibleAiReplyDraft(roundConfirmMsg, 'zh')).toBeNull();

    // 4. Action-only i18n_elements card MUST return null instead of falling back to fallbackText
    const actionOnlyLocalized = buildStructuredHistoryMessage({
      msg_type: 'interactive',
      message_id: 'om_v6_action_only',
      sender: { sender_type: 'app', id: 'cli_bot' },
      body: {
        content: JSON.stringify({
          schema: '1.0',
          i18n_elements: {
            en_us: [{ tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: 'Continue 5 rounds' } }] }],
          },
        }),
      },
    });
    if (actionOnlyLocalized.card) {
      actionOnlyLocalized.card.fallbackText = 'Continue 5 rounds';
    }
    expect(extractVisibleAiReplyDraft(actionOnlyLocalized, 'en')).toBeNull();
  });
});

describe('Review 6554750425 adversarial state-overlap regressions', () => {
  it('Audit #3/#4: concurrent same-key pre-POST rollbacks in any order leave zero phantom echo, 32-entry cap restores evicted entry, and >30s same-key retry preserves Attempt 1 create_time', () => {
    const dir = makeTmpDir('botmux-v6-audit34-');
    config.session.dataDir = dir;
    const appId = 'cli_v6_a34';
    const chatId = 'oc_v6_a34';
    const owner = { openId: 'ou_a34_owner', unionId: 'on_a34_owner' };
    const sender = { sender_type: 'user', sender_id: { open_id: owner.openId, union_id: owner.unionId } };
    const body = (t: string) => JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'text', text: t }]] } });
    const baseNow = 1_767_500_000_000;

    // 1a. Concurrent same-key rollback-over-rollback (A1 writes, A2 writes, A1 rolls back, A2 rolls back)
    const contentA = body('Rollback order 1-2');
    const hA1 = notePersonalSubstituteOwnerOutbound(appId, 'req_overlap_1', 'post', contentA, [chatId], owner, baseNow);
    const hA2 = notePersonalSubstituteOwnerOutbound(appId, 'req_overlap_1', 'post', contentA, [chatId], owner, baseNow + 10);
    const pA1 = noteOwnerSendProvenancePrePost(dir, { requestKey: 'req_overlap_1', originAppId: appId, kind: 'native_owner_send', chatIds: [chatId], msgType: 'post', content: contentA, owner, now: baseNow });
    const pA2 = noteOwnerSendProvenancePrePost(dir, { requestKey: 'req_overlap_1', originAppId: appId, kind: 'native_owner_send', chatIds: [chatId], msgType: 'post', content: contentA, owner, now: baseNow + 10 });
    expect(pA1.ok && pA2.ok).toBe(true);
    rollbackPersonalSubstituteOwnerOutbound(hA1, baseNow + 20);
    rollbackPersonalSubstituteOwnerOutbound(hA2, baseNow + 30);
    if (pA1.ok) rollbackOwnerSendProvenancePrePost(dir, pA1.rollback, baseNow + 20);
    if (pA2.ok) rollbackOwnerSendProvenancePrePost(dir, pA2.rollback, baseNow + 30);
    expect(isPersonalSubstituteOwnerOutboundEcho(appId, { message_type: 'post', chat_id: chatId, content: contentA, create_time: String(baseNow + 40) }, sender)).toBe(false);
    expect(isRecordedOwnerSendProvenance(dir, chatId, { message_id: 'om_h1', message_type: 'post', content: contentA, create_time: baseNow + 40 }, sender, baseNow + 40, appId)).toBe(false);

    // 1b. Reverse rollback order (A1 writes, A2 writes, A2 rolls back FIRST, A1 rolls back SECOND) -> still zero phantom!
    const contentB = body('Rollback order 2-1');
    const hB1 = notePersonalSubstituteOwnerOutbound(appId, 'req_overlap_2', 'post', contentB, [chatId], owner, baseNow);
    const hB2 = notePersonalSubstituteOwnerOutbound(appId, 'req_overlap_2', 'post', contentB, [chatId], owner, baseNow + 10);
    const pB1 = noteOwnerSendProvenancePrePost(dir, { requestKey: 'req_overlap_2', originAppId: appId, kind: 'native_owner_send', chatIds: [chatId], msgType: 'post', content: contentB, owner, now: baseNow });
    const pB2 = noteOwnerSendProvenancePrePost(dir, { requestKey: 'req_overlap_2', originAppId: appId, kind: 'native_owner_send', chatIds: [chatId], msgType: 'post', content: contentB, owner, now: baseNow + 10 });
    rollbackPersonalSubstituteOwnerOutbound(hB2, baseNow + 20);
    rollbackPersonalSubstituteOwnerOutbound(hB1, baseNow + 30);
    if (pB2.ok) rollbackOwnerSendProvenancePrePost(dir, pB2.rollback, baseNow + 20);
    if (pB1.ok) rollbackOwnerSendProvenancePrePost(dir, pB1.rollback, baseNow + 30);
    expect(isPersonalSubstituteOwnerOutboundEcho(appId, { message_type: 'post', chat_id: chatId, content: contentB, create_time: String(baseNow + 40) }, sender)).toBe(false);
    expect(isRecordedOwnerSendProvenance(dir, chatId, { message_id: 'om_h2', message_type: 'post', content: contentB, create_time: baseNow + 40 }, sender, baseNow + 40, appId)).toBe(false);

    // 2. 32-entry outbox cap: 33rd pre-POST rollback restores evicted #1 committed entry!
    const oldestContent = body('Committed entry #0');
    for (let i = 0; i < 32; i++) {
      const c = body(`Committed entry #${i}`);
      const h = notePersonalSubstituteOwnerOutbound(appId, `req_cap_${i}`, 'post', c, [chatId], owner, baseNow + i * 100);
      commitPersonalSubstituteOwnerOutbound(h);
    }
    const content33 = body('Aborted 33rd entry');
    const h33 = notePersonalSubstituteOwnerOutbound(appId, 'req_cap_32_abort', 'post', content33, [chatId], owner, baseNow + 4000);
    rollbackPersonalSubstituteOwnerOutbound(h33, baseNow + 4010);
    // #0 restored and #33 gone
    expect(isPersonalSubstituteOwnerOutboundEcho(appId, { message_type: 'post', chat_id: chatId, content: oldestContent, create_time: String(baseNow + 50) }, sender)).toBe(true);
    expect(isPersonalSubstituteOwnerOutboundEcho(appId, { message_type: 'post', chat_id: chatId, content: content33, create_time: String(baseNow + 4010) }, sender)).toBe(false);

    // 3. Same-key retry >30s after committed Attempt 1 MUST still match Attempt 1's create_time!
    const retryContent = body('Delayed retry body');
    const t0 = baseNow + 10_000;
    const hR1 = notePersonalSubstituteOwnerOutbound(appId, 'req_delayed_retry', 'post', retryContent, [chatId], owner, t0);
    commitPersonalSubstituteOwnerOutbound(hR1);
    const pR1 = noteOwnerSendProvenancePrePost(dir, { requestKey: 'req_delayed_retry', originAppId: appId, kind: 'native_owner_send', chatIds: [chatId], msgType: 'post', content: retryContent, owner, now: t0 });
    if (pR1.ok) commitOwnerSendProvenancePrePost(pR1.rollback);

    const t1 = t0 + 45_000; // >30s skew bound!
    const hR2 = notePersonalSubstituteOwnerOutbound(appId, 'req_delayed_retry', 'post', retryContent, [chatId], owner, t1);
    commitPersonalSubstituteOwnerOutbound(hR2);
    const pR2 = noteOwnerSendProvenancePrePost(dir, { requestKey: 'req_delayed_retry', originAppId: appId, kind: 'native_owner_send', chatIds: [chatId], msgType: 'post', content: retryContent, owner, now: t1 });
    if (pR2.ok) commitOwnerSendProvenancePrePost(pR2.rollback);

    // Late WS echo carrying Attempt 1's create_time = t0 MUST STILL MATCH both stores!
    expect(isPersonalSubstituteOwnerOutboundEcho(appId, { message_type: 'post', chat_id: chatId, content: retryContent, create_time: String(t0) }, sender)).toBe(true);
    expect(isRecordedOwnerSendProvenance(dir, chatId, { message_id: 'om_late_a1', message_type: 'post', content: retryContent, create_time: t0 }, sender, t1 + 1000, appId)).toBe(true);
  });

  it('Audit #1/#5/#6: blocks cross-channel switch even when ownerUnionId transitions undefined->on_*, prefers disk succeeded over stale RAM uncertain with owner identity check, and refreshes localBotAppId on mid-operation same-name Bot join', async () => {
    const dir = makeTmpDir('botmux-v6-audit156-');
    config.session.dataDir = dir;
    let clock = 1_767_600_000_000;
    let activeChannel: 'private-bot' | 'platform' = 'private-bot';
    let ownerUnionId: string | undefined = undefined;
    let liveOwnerOpenId = 'ou_audit_own';
    let rosterItems: Array<{ botId: string; botName: string }> = [
      { botId: 'ou_audit_self', botName: 'SourceBot' },
      { botId: 'ou_join_bot1', botName: 'JoinBot' },
    ];
    let posts = 0;
    const queriedDaemons: string[] = [];
    const session: Session = {
      sessionId: 'sess_v6_audit',
      chatId: 'oc_v6_audit',
      chatType: 'group',
      scope: 'thread',
      rootMessageId: 'om_v6_audit_root',
      larkAppId: 'cli_v6_audit',
      status: 'active',
    } as Session;
    const groupSession: Session = {
      sessionId: 'sess_v6_audit_grp',
      chatId: 'oc_v6_audit_grp',
      chatType: 'group',
      scope: 'chat',
      larkAppId: 'cli_v6_audit',
      status: 'active',
    } as Session;

    let failNextPrivate = true;
    const makeSvc = () => {
      const probeDeps = makeSwitchableProbeDeps(() => activeChannel, 'ou_audit_own', () => clock);
      return new NativeOwnerSendService({
        ledgerDataDir: dir,
        now: () => clock,
        readBot: () => ({
          larkAppId: 'cli_v6_audit',
          larkAppSecret: 'sec',
          name: 'SourceBot',
          brand: 'feishu',
          allowedUsers: ['ou_audit_own'],
          ownerOpenId: 'ou_audit_own',
          nativeOwnerSendEnabled: true,
        }),
        readBotName: () => 'SourceBot',
        readBotOpenId: () => 'ou_audit_self',
        readOwner: () => ({
          state: 'resolved',
          openId: liveOwnerOpenId,
          ...(ownerUnionId ? { unionId: ownerUnionId } : {}),
          name: 'Owner',
        }),
        findSession: id => (id === session.sessionId ? session : id === groupSession.sessionId ? groupSession : undefined),
        isSessionGroup: () => false,
        resolveChatMode: async cid => (cid === groupSession.chatId ? 'group' : 'topic'),
        fetchChatBotRosterPage: async () => ({ ok: true, page: { items: rosterItems, hasMore: false } }),
        probeCoordinator: new NativeOwnerSendProbeCoordinator(probeDeps, 30_000),
        probeDeps,
        readUserTokenEpoch: () => 1,
        sendPrivateBot: async () => {
          posts += 1;
          if (failNextPrivate) {
            failNextPrivate = false;
            return { ok: false, code: 'lark_send_network', providerAttempted: true };
          }
          return { ok: true, messageId: `om_audit_pb_${posts}`, providerAttempted: true };
        },
        sendPlatform: async () => {
          posts += 1;
          return { ok: true, messageId: `om_audit_pl_${posts}`, providerAttempted: true };
        },
        noteOwnerMessageAliases: () => {},
        listLocalDaemons: async () => [
          { botAppId: 'cli_join_bot1', ipcPort: 49921, botName: 'JoinBot' },
        ],
        readDaemonOwner: () => ({ openId: 'ou_other', unionId: 'on_audit_own' }),
        queryDaemonAck: async (daemon, messageId) => {
          queriedDaemons.push(daemon.botAppId);
          return { found: true, record: { botAppId: daemon.botAppId, messageId, status: 'consumed', updatedAt: clock } };
        },
        ackSleep: async () => {},
      });
    };

    // Audit #1: private-bot uncertain with ownerUnionId=undefined -> unionId resolves -> switch to platform MUST STILL BLOCK!
    const svcA = makeSvc();
    const p1 = await svcA.createPreview(session.sessionId, { mode: 'reply_origin_topic', text: 'Union transition text' });
    await expect(svcA.confirmSend(session.sessionId, {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({ details: { outcomeUnknown: true } });
    expect(posts).toBe(1);

    ownerUnionId = 'on_audit_own';
    activeChannel = 'platform';
    await expect(svcA.createPreview(session.sessionId, { mode: 'reply_origin_topic', text: 'Union transition text' }))
      .rejects.toMatchObject({ code: 'channel_switch_blocked_uncertain_operation', status: 409 });
    expect(posts).toBe(1);

    // Audit #5: Instance B settles on original channel -> Instance A (with stale RAM uncertain) switches to platform ->
    // disk `succeeded` wins over RAM `uncertain` and both 1st & 2nd replay report true delivering channel (`private-bot`),
    // while owner change blocks RAM replay!
    const svcB = makeSvc();
    activeChannel = 'private-bot';
    const pB = await svcB.createPreview(session.sessionId, { mode: 'reply_origin_topic', text: 'Union transition text' });
    const settledB = await svcB.confirmSend(session.sessionId, {
      confirmationToken: pB.confirmationToken,
      clientRequestId: pB.clientRequestId,
      payloadDigest: pB.payloadDigest,
    });
    expect(settledB.channel).toBe('private-bot');
    expect(posts).toBe(2);

    activeChannel = 'platform';
    const pAPlatform = await svcA.createPreview(session.sessionId, { mode: 'reply_origin_topic', text: 'Union transition text' });
    const replay1 = await svcA.confirmSend(session.sessionId, {
      confirmationToken: pAPlatform.confirmationToken,
      clientRequestId: pAPlatform.clientRequestId,
      payloadDigest: pAPlatform.payloadDigest,
    });
    const replay2 = await svcA.confirmSend(session.sessionId, {
      confirmationToken: pAPlatform.confirmationToken,
      clientRequestId: pAPlatform.clientRequestId,
      payloadDigest: pAPlatform.payloadDigest,
    });
    expect(replay1.replayed).toBe(true);
    expect(replay1.channel).toBe('private-bot');
    expect(replay2.replayed).toBe(true);
    expect(replay2.channel).toBe('private-bot');
    expect(posts).toBe(2);

    // Changing owner blocks RAM succeeded replay
    liveOwnerOpenId = 'ou_different_owner';
    await expect(svcA.confirmSend(session.sessionId, {
      confirmationToken: pAPlatform.confirmationToken,
      clientRequestId: pAPlatform.clientRequestId,
      payloadDigest: pAPlatform.payloadDigest,
    })).rejects.toMatchObject({ code: 'owner_changed', status: 409 });
    liveOwnerOpenId = 'ou_audit_own';

    // Audit #6: mid-operation same-name Bot joins between preview and confirm -> stale localBotAppId MUST be cleared!
    activeChannel = 'private-bot';
    const pJoin = await svcA.createPreview(groupSession.sessionId, {
      mode: 'dispatch_group_bot',
      text: 'Dispatch before second same-name bot joins',
      targetBotId: 'ou_join_bot1',
      targetBotName: 'JoinBot',
    });
    expect(pJoin.target.targetBot?.localBotAppId).toBe('cli_join_bot1');
    // Second same-name bot joins chat before confirmSend!
    rosterItems = [
      { botId: 'ou_audit_self', botName: 'SourceBot' },
      { botId: 'ou_join_bot1', botName: 'JoinBot' },
      { botId: 'ou_join_bot2', botName: 'JoinBot' },
    ];
    const rJoin = await svcA.confirmSend(groupSession.sessionId, {
      confirmationToken: pJoin.confirmationToken,
      clientRequestId: pJoin.clientRequestId,
      payloadDigest: pJoin.payloadDigest,
    });
    expect(rJoin.sent).toBe(true);
    expect(rJoin.targetBot?.localBotAppId).toBeUndefined();
    expect(rJoin.ack?.status).toBe('unconfirmed_timeout');
    expect(rJoin.ack?.checkedDaemons).toBe(0);
    expect(queriedDaemons).toEqual([]);
  });

  it('Audit #2: pre-claim roster stall past lease reverts to pending instead of phantom uncertain and late wake cannot clobber Call 2 live claim', async () => {
    const dir = makeTmpDir('botmux-v6-audit2-');
    config.session.dataDir = dir;
    let clock = 1_767_700_000_000;
    let posts = 0;
    let releaseFirstRoster!: () => void;
    let rosterCalls = 0;
    const groupSession: Session = {
      sessionId: 'sess_v6_audit2',
      chatId: 'oc_v6_audit2',
      chatType: 'group',
      scope: 'chat',
      larkAppId: 'cli_v6_audit2',
      status: 'active',
    } as Session;
    const probeDeps = makeSwitchableProbeDeps(() => 'private-bot', 'ou_a2_own', () => clock);
    const svc = new NativeOwnerSendService({
      ledgerDataDir: dir,
      now: () => clock,
      readBot: () => ({
        larkAppId: 'cli_v6_audit2',
        larkAppSecret: 'sec',
        name: 'SourceBot',
        brand: 'feishu',
        allowedUsers: ['ou_a2_own'],
        ownerOpenId: 'ou_a2_own',
        nativeOwnerSendEnabled: true,
      }),
      readBotName: () => 'SourceBot',
      readBotOpenId: () => 'ou_a2_self',
      readOwner: () => ({ state: 'resolved', openId: 'ou_a2_own', unionId: 'on_a2_own', name: 'Owner' }),
      findSession: id => (id === groupSession.sessionId ? groupSession : undefined),
      isSessionGroup: () => false,
      resolveChatMode: async () => 'group',
      fetchChatBotRosterPage: async () => {
        rosterCalls += 1;
        if (rosterCalls === 2) {
          // Stall Call #1 inside confirmSend's pre-claim roster fetch
          await new Promise<void>(resolve => { releaseFirstRoster = resolve; });
        }
        return {
          ok: true,
          page: {
            items: [
              { botId: 'ou_a2_self', botName: 'SourceBot' },
              { botId: 'ou_a2_peer', botName: 'PeerBot' },
            ],
            hasMore: false,
          },
        };
      },
      probeCoordinator: new NativeOwnerSendProbeCoordinator(probeDeps, 30_000),
      probeDeps,
      readUserTokenEpoch: () => 1,
      sendPrivateBot: async () => {
        posts += 1;
        return { ok: true, messageId: `om_a2_${posts}`, providerAttempted: true };
      },
      noteOwnerMessageAliases: () => {},
      listLocalDaemons: async () => [],
    });

    const p = await svc.createPreview(groupSession.sessionId, {
      mode: 'dispatch_group_bot',
      text: 'Pre-claim stall text',
      targetBotId: 'ou_a2_peer',
      targetBotName: 'PeerBot',
    });
    // Call #1 stalls inside listVerifiedGroupBots (zero POSTs, zero ledger claim)
    const call1Promise = svc.confirmSend(groupSession.sessionId, {
      confirmationToken: p.confirmationToken,
      clientRequestId: p.clientRequestId,
      payloadDigest: p.payloadDigest,
    });
    // Wait a tick for Call #1 to enter roster fetch
    await Promise.resolve();
    await Promise.resolve();

    // Advance 95s (> 90s in_flight lease, still < 120s pending ticket TTL)
    clock += 95_000;
    // Call #2 takes over the reconciled pending ticket and succeeds
    const call2Res = await svc.confirmSend(groupSession.sessionId, {
      confirmationToken: p.confirmationToken,
      clientRequestId: p.clientRequestId,
      payloadDigest: p.payloadDigest,
    });
    expect(call2Res.sent).toBe(true);
    expect(posts).toBe(1);

    // Now Call #1 wakes up from stalled roster fetch -> MUST fail with send_in_progress, 0 extra POSTs,
    // and MUST NOT clobber Call #2's settled receipt!
    releaseFirstRoster();
    await expect(call1Promise).rejects.toMatchObject({ code: 'send_in_progress', status: 409, details: { providerAttempted: false } });
    expect(posts).toBe(1);

    // Subsequent replay still sees Call #2's settled receipt with 0 extra POSTs
    const replay = await svc.confirmSend(groupSession.sessionId, {
      confirmationToken: p.confirmationToken,
      clientRequestId: p.clientRequestId,
      payloadDigest: p.payloadDigest,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.messageId).toBe(call2Res.messageId);
    expect(posts).toBe(1);
  });

  it('Audit #8: strips host runtime wrapper element_id even when child has custom element_id, strips botmux_topic_v1, and rejects localized Schema 1.0 bot-round control cards', () => {
    const wrappedRuntime = buildStructuredHistoryMessage({
      msg_type: 'interactive',
      message_id: 'om_v6_audit8_wrap',
      sender: { sender_type: 'app', id: 'cli_bot' },
      body: {
        content: JSON.stringify({
          schema: '2.0',
          body: {
            elements: [
              { tag: 'markdown', content: 'Visible prose' },
              {
                tag: 'div',
                element_id: 'botmux_turn_control',
                text: { tag: 'lark_md', element_id: 'custom_inner_label', content: 'Internal control prompt' },
              },
              { tag: 'markdown', element_id: 'botmux_topic_v1', content: 'Topic metadata' },
              { tag: 'markdown', element_id: 'botmux_internal_v1', content: 'Internal status' },
            ],
          },
        }),
      },
    });
    expect(extractVisibleAiReplyDraft(wrappedRuntime, 'en')).toBe('Visible prose');

    const localizedBotRound = buildStructuredHistoryMessage({
      msg_type: 'interactive',
      message_id: 'om_v6_audit8_round1',
      sender: { sender_type: 'app', id: 'cli_bot' },
      body: {
        content: JSON.stringify({
          schema: '1.0',
          i18n_elements: {
            en_us: [
              { tag: 'markdown', content: 'Bot round limit reached (5/5)' },
              {
                tag: 'action',
                actions: [
                  {
                    tag: 'button',
                    text: { tag: 'plain_text', content: 'Continue 5 rounds' },
                    value: { action: 'bot_round_continue', nonce: 'abc' },
                  },
                ],
              },
            ],
          },
        }),
      },
    });
    expect(extractVisibleAiReplyDraft(localizedBotRound, 'en')).toBeNull();
  });
});
