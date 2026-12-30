import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import {
  PersonalSubstituteNativeGroupPoller,
  type PersonalSubstituteNativeGroupDeliveryContext,
} from '../src/core/personal-substitute-native-group-poller.js';
import { PersonalSubstituteNativeGroupMembership } from '../src/core/personal-substitute-native-group-membership.js';
import { PersonalSubstituteNativeP2pStore } from '../src/services/personal-substitute-native-p2p-store.js';
import {
  admitPersonalSubstituteInboundMessage,
  PersonalSubstituteMessageDedupLedger,
} from '../src/core/personal-substitute-inbound.js';
import {
  composeEffectiveSubstituteMode,
  evaluatePersonalSubstituteGate,
  type EffectivePersonalSubstituteMode,
} from '../src/core/personal-substitute-runtime.js';
import {
  reconcileNativeThreadReceipt,
  sendSubstituteOwnerFinal,
  SubstituteOwnerSendError,
  type SubstituteOwnerFinalInput,
} from '../src/core/substitute-owner-reply.js';
import { assertSubstituteOwnerDeliveryCurrent } from '../src/core/worker-pool.js';
import { OutputDeliveryJournal, outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import {
  isPersonalSubstituteChatPaused,
  notePersonalSubstituteOwnerMessageAliases,
  notePersonalSubstituteOwnerOutbound,
  commitPersonalSubstituteOwnerOutbound,
  setPersonalSubstituteChatPaused,
} from '../src/services/personal-substitute-state-store.js';
import {
  hasNativeP2pSettlement,
} from '../src/services/session-store.js';
import {
  LARK_CODE_CHAT_DISBANDED,
  LARK_CODE_MESSAGE_CONTENT_TOO_LONG,
  LARK_CODE_MESSAGE_DELETED,
  LARK_CODE_TOPIC_NOT_FOUND,
} from '../src/im/lark/lark-errors.js';
import { PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';
import type { PersonalSubstituteGlobalConfig } from '../src/core/personal-substitute-config.js';
import type { ImUserBridgeInboundMessage } from '../src/core/plugins/im-user-bridge/protocol.js';

const APP = 'cli_native_grp_threads';
const BOT = {
  larkAppId: APP,
  larkAppSecret: 'fixture-secret',
  brand: 'feishu' as const,
  openApiBaseUrl: 'https://open.feishu.cn',
};
const OWNER = { openId: 'ou_owner', unionId: 'on_owner', userId: 'owner-user', name: 'Owner' };
const GROUP_SCOPES = [...PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES];
const NOW = 1_760_000_000_000;
const directories: string[] = [];

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-native-grp-thread-'));
  directories.push(dir);
  return dir;
}

function nativeMode(patch: Partial<PersonalSubstituteGlobalConfig> = {}): EffectivePersonalSubstituteMode {
  return composeEffectiveSubstituteMode(APP, undefined, {
    enabled: true,
    targetBotAppId: APP,
    targets: [OWNER],
    transport: 'platform',
    enableGroup: true,
    enableDm: true,
    triggerPrefixes: ['ask'],
    replyMode: 'thread',
    ...patch,
  }) as EffectivePersonalSubstituteMode;
}

function platformReady() {
  return {
    bound: true as const,
    endpointDeployed: true as const,
    sendAsUserSupported: true,
    larkUserScopesStatus: 'known',
    userAuthorizedSendAsUser: true,
    readGroupAsUserSupported: true,
    readP2pAsUserSupported: true,
  };
}

function rawMsg(
  id: string,
  text: string,
  options: {
    chatId?: string;
    createdAtMs?: number;
    senderOpenId?: string;
    senderType?: string;
    rootId?: string;
    parentId?: string;
    threadId?: string;
    position?: string;
    mentions?: unknown[];
    deleted?: boolean;
  } = {},
) {
  const senderOpenId = options.senderOpenId ?? 'ou_guest';
  return {
    message_id: id,
    chat_id: options.chatId ?? 'oc_group',
    msg_type: 'text',
    create_time: String(options.createdAtMs ?? NOW + 10),
    sender: {
      sender_type: options.senderType ?? 'user',
      id: senderOpenId,
      id_type: 'open_id',
    },
    body: { content: JSON.stringify({ text }) },
    ...(options.rootId !== undefined ? { root_id: options.rootId } : {}),
    ...(options.parentId !== undefined ? { parent_id: options.parentId } : {}),
    ...(options.threadId !== undefined ? { thread_id: options.threadId } : {}),
    ...(options.position !== undefined ? { thread_message_position: options.position } : {}),
    ...(options.mentions ? { mentions: options.mentions } : {}),
    ...(options.deleted ? { deleted: true } : {}),
  };
}

async function runSingleTick(
  store: PersonalSubstituteNativeP2pStore,
  get: (url: string, options: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number; json: unknown }>,
  deliver: (msg: ImUserBridgeInboundMessage, ctx: PersonalSubstituteNativeGroupDeliveryContext) => Promise<void>,
  patch: Record<string, unknown> = {},
): Promise<void> {
  const membership = new PersonalSubstituteNativeGroupMembership({
    larkAppId: APP,
    get: async () => ({ code: 0, data: { items: [], has_more: false } }),
    now: () => NOW,
    log: { warn: vi.fn() },
  });
  let ticks = 0;
  let stop!: () => void;
  const done = new Promise<void>(resolve => { stop = resolve; });
  const settled = new Set<string>();
  const poller = new PersonalSubstituteNativeGroupPoller({
    larkAppId: APP,
    readMode: () => nativeMode(),
    bot: () => BOT,
    store,
    membership,
    managedChatIds: () => new Set<string>(),
    deliver,
    get: get as any,
    checkScopes: () => ({ state: 'ready', grantedScopes: GROUP_SCOPES, missingScopes: [] }),
    resolveToken: async () => ({ accessToken: 'owner-user-token-only', scopes: GROUP_SCOPES }),
    probeCapabilities: async () => platformReady(),
    hasPersistedAdmission: () => false,
    hasPersistedSettlement: (_c, m) => settled.has(m),
    recordPersistedSettlement: (_c, m) => { settled.add(m); },
    now: () => NOW,
    minIntervalMs: 10,
    maxIntervalMs: 20,
    reconcileIntervalMs: 500,
    sleep: async (ms: number) => {
      // Request-level transient retry backoff (>= 200ms) must complete within the
      // same tick instead of aborting the round before sibling threads are polled.
      if (ms >= 100) return true;
      ticks += 1;
      if (ticks >= 1) {
        stop();
        return false;
      }
      return true;
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...patch,
  });
  poller.start();
  await done;
  await poller.stop();
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('A1: native group thread tracking and reply receipt reconciliation', () => {
  it('registers newly created group threads via reconcileNativeThreadReceipt, survives restart, polls thread follow-ups via user_access_token, and skips echoes', async () => {
    const dataDir = directory();
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    try {
      const store = new PersonalSubstituteNativeP2pStore(dataDir, 'group');
      store.ensureOwner(APP, OWNER.openId, 0, NOW);
      store.registerDiscoveredChats({
        larkAppId: APP,
        ownerOpenId: OWNER.openId,
        chats: [{ chatId: 'oc_group', chatMode: 'group', isExternal: false }],
        discoveredAtMs: NOW,
      });

      const post = vi.fn(async () => ({
        status: 200,
        json: { code: 0, data: { message_id: 'om_ai_reply', thread_id: 'omt_group_new1' } },
      }));
      const requestGrant = vi.fn(async () => ({
        ok: true as const,
        value: {
          tool: 'lark-cli',
          unionId: OWNER.unionId,
          variables: { LARKSUITE_CLI_APP_ID: APP, LARKSUITE_CLI_USER_ACCESS_TOKEN: 'owner-send-token' },
          expiresAt: Date.now() + 60_000,
          grantedScopes: ['im:message.send_as_user'],
        },
      }));
      const sendInput: SubstituteOwnerFinalInput = {
        bot: BOT,
        global: { personalSubstitute: nativeMode().personalSubstitute },
        sessionId: 'sess-1',
        chatId: 'oc_group',
        target: { mode: 'thread', rootMessageId: 'om_q1' },
        text: '这是回答正文',
        clientRequestId: 'req-1',
        ownerPolicy: {
          personal: true,
          transport: 'platform',
          personalOwner: { openId: OWNER.openId, unionId: OWNER.unionId },
          personalBridge: {
            providerChatId: 'oc_group',
            openChatId: 'oc_group',
            source: {
              chatId: 'oc_group',
              chatType: 'group',
              chatMode: 'group',
              messageId: 'om_q1',
              internal: true,
              nativeGroup: true,
              nativeGroupEpoch: 0,
              prefixedRequest: true,
              senderOpenId: 'ou_guest',
              replyTarget: { mode: 'thread', rootMessageId: 'om_q1' },
            },
          },
        },
        platform: { post: post as any, requestGrant },
      };

      const receipt = await sendSubstituteOwnerFinal(sendInput);
      expect(receipt).toMatchObject({
        messageId: 'om_ai_reply',
        threadId: 'omt_group_new1',
        nativeGroupEpoch: 0,
      });
      reconcileNativeThreadReceipt(sendInput, receipt);
      expect(hasNativeP2pSettlement(APP, 'oc_group', 'om_ai_reply', dataDir)).toBe(true);

      // Simulate process restart with a fresh store instance reading the persisted JSON.
      const restartedStore = new PersonalSubstituteNativeP2pStore(dataDir, 'group');
      const tracked = restartedStore.trackedThreads(APP, OWNER.openId);
      expect(tracked).toHaveLength(1);
      expect(tracked[0]!.thread).toMatchObject({
        chatId: 'oc_group',
        rootMessageId: 'om_q1',
        threadId: 'omt_group_new1',
      });

      // Record an outbound echo fingerprint so the poller skips our own AI echo inside the thread.
      const echoContent = JSON.stringify({ text: '这是回答正文\n\n本条消息由AI回答' });
      const echoHandle = notePersonalSubstituteOwnerOutbound(
        APP, 'echo-req', 'text', echoContent, ['oc_group'], { openId: OWNER.openId }, NOW + 15,
      );
      commitPersonalSubstituteOwnerOutbound(echoHandle);
      notePersonalSubstituteOwnerMessageAliases(APP, ['oc_group'], ['om_settled_ai'], NOW + 12);

      const authHeaders: string[] = [];
      const delivered: ImUserBridgeInboundMessage[] = [];
      const get = vi.fn(async (urlText: string, opts: { headers?: Record<string, string> }) => {
        if (opts.headers?.authorization) authHeaders.push(opts.headers.authorization);
        const url = new URL(urlText);
        if (url.pathname.endsWith('/chats')) {
          return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false } } };
        }
        if (url.searchParams.get('container_id_type') === 'thread' && url.searchParams.get('container_id') === 'omt_group_new1') {
          return {
            status: 200,
            json: {
              code: 0,
              data: {
                items: [
                  // Root message itself: skipped
                  rawMsg('om_q1', 'ask root', { threadId: 'omt_group_new1', position: '-1' }),
                  // Recorded AI reply: skipped
                  rawMsg('om_settled_ai', 'old ai', { senderOpenId: OWNER.openId, rootId: 'om_q1', parentId: 'om_q1', threadId: 'omt_group_new1', position: '0', createdAtMs: NOW + 12 }),
                  // Unsettled outbound echo: skipped
                  {
                    ...rawMsg('om_echo_in_thread', '', { senderOpenId: OWNER.openId, rootId: 'om_q1', parentId: 'om_q1', threadId: 'omt_group_new1', position: '1', createdAtMs: NOW + 15 }),
                    body: { content: echoContent },
                  },
                  // Genuine colleague follow-up quoting another reply inside the thread: delivered!
                  rawMsg('om_followup', '@_user_1 ask 追问一下', {
                    senderOpenId: 'ou_guest',
                    rootId: 'om_q1',
                    parentId: 'om_settled_ai',
                    threadId: 'omt_group_new1',
                    position: '2',
                    createdAtMs: NOW + 20,
                    mentions: [{ id: OWNER.openId, id_type: 'open_id', key: '@_user_1', name: 'Owner' }],
                  }),
                ],
                has_more: false,
              },
            },
          };
        }
        return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
      });

      await runSingleTick(restartedStore, get, async msg => { delivered.push(msg); });
      expect(authHeaders.length).toBeGreaterThan(0);
      expect(authHeaders.every(h => h === 'Bearer owner-user-token-only')).toBe(true);
      expect(delivered.map(m => m.openMessageId)).toEqual(['om_followup']);
      expect(delivered[0]).toMatchObject({
        chatId: 'oc_group',
        threadId: 'omt_group_new1',
        rootMessageId: 'om_q1',
        parentMessageId: 'om_settled_ai',
      });
    } finally {
      outputDeliveryJournal(dataDir, APP).close();
      config.session.dataDir = prevDataDir;
    }
  });

  it('does not swallow trackThread I/O failures in reconcileNativeThreadReceipt and resolves missing thread_id via bounded root lookup', async () => {
    const dataDir = directory();
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    try {
      const store = new PersonalSubstituteNativeP2pStore(dataDir, 'group');
      store.ensureOwner(APP, OWNER.openId, 0, NOW);
      store.registerDiscoveredChats({
        larkAppId: APP,
        ownerOpenId: OWNER.openId,
        chats: [{ chatId: 'oc_group', chatMode: 'group', isExternal: false }],
        discoveredAtMs: NOW,
      });

      // Provider omits thread_id in reply response
      const post = vi.fn(async () => ({
        status: 200,
        json: { code: 0, data: { message_id: 'om_ai_no_tid' } },
      }));
      const requestGrant = vi.fn(async () => ({
        ok: true as const,
        value: {
          tool: 'lark-cli',
          unionId: OWNER.unionId,
          variables: { LARKSUITE_CLI_APP_ID: APP, LARKSUITE_CLI_USER_ACCESS_TOKEN: 'owner-send-token' },
          expiresAt: Date.now() + 60_000,
          grantedScopes: ['im:message.send_as_user'],
        },
      }));
      const sendInput: SubstituteOwnerFinalInput = {
        bot: BOT,
        global: { personalSubstitute: nativeMode().personalSubstitute },
        sessionId: 'sess-2',
        chatId: 'oc_group',
        target: { mode: 'thread', rootMessageId: 'om_q2' },
        text: '回复',
        clientRequestId: 'req-2',
        ownerPolicy: {
          personal: true,
          transport: 'platform',
          personalOwner: { openId: OWNER.openId, unionId: OWNER.unionId },
          personalBridge: {
            providerChatId: 'oc_group',
            openChatId: 'oc_group',
            source: {
              chatId: 'oc_group',
              chatType: 'group',
              chatMode: 'group',
              messageId: 'om_q2',
              internal: true,
              nativeGroup: true,
              nativeGroupEpoch: 0,
              prefixedRequest: true,
              senderOpenId: 'ou_guest',
              replyTarget: { mode: 'thread', rootMessageId: 'om_q2' },
            },
          },
        },
        platform: { post: post as any, requestGrant },
      };

      const spy = vi.spyOn(PersonalSubstituteNativeP2pStore.prototype, 'trackThread')
        .mockImplementationOnce(() => { throw new Error('disk_busy_1'); })
        .mockImplementationOnce(() => { throw new Error('disk_busy_2'); });

      const receipt = await sendSubstituteOwnerFinal(sendInput);
      expect(receipt.threadId).toBeUndefined();
      // Must NOT swallow trackThread failure on reconciliation!
      expect(() => reconcileNativeThreadReceipt(sendInput, receipt)).toThrow('disk_busy_2');
      spy.mockRestore();

      // Replay via personalDelivery journal: zero duplicate POST, thread registered without threadId.
      const replayed = await sendSubstituteOwnerFinal(sendInput);
      expect(post).toHaveBeenCalledTimes(1);
      reconcileNativeThreadReceipt(sendInput, replayed);
      expect(store.trackedThreads(APP, OWNER.openId)[0]?.thread).toMatchObject({
        chatId: 'oc_group',
        rootMessageId: 'om_q2',
      });
      expect(store.trackedThreads(APP, OWNER.openId)[0]?.thread.threadId).toBeUndefined();

      // Next poller tick resolves thread_id from GET /open-apis/im/v1/messages/om_q2 and polls replies!
      const delivered: ImUserBridgeInboundMessage[] = [];
      const get = vi.fn(async (urlText: string) => {
        const url = new URL(urlText);
        if (url.pathname.endsWith('/chats')) {
          return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false } } };
        }
        if (url.pathname.endsWith('/messages/om_q2')) {
          return { status: 200, json: { code: 0, data: { items: [rawMsg('om_q2', 'ask q2', { threadId: 'omt_resolved', position: '-1' })] } } };
        }
        if (url.searchParams.get('container_id_type') === 'thread' && url.searchParams.get('container_id') === 'omt_resolved') {
          return {
            status: 200,
            json: {
              code: 0,
              data: {
                items: [rawMsg('om_after_resolve', 'ask 追问', { senderOpenId: OWNER.openId, rootId: 'om_q2', parentId: 'om_q2', threadId: 'omt_resolved', position: '0', createdAtMs: NOW + 30 })],
                has_more: false,
              },
            },
          };
        }
        return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
      });

      await runSingleTick(store, get, async msg => { delivered.push(msg); });
      expect(store.trackedThreads(APP, OWNER.openId)[0]?.thread.threadId).toBe('omt_resolved');
      expect(delivered.map(m => m.openMessageId)).toEqual(['om_after_resolve']);

      // Adversarial regressions #3 & #4:
      // - Journal replay preserves thread_id and adopts the committed receipt even if the chat is paused before retry;
      // - A quote-reply turned thread root (with root_id & parent_id set on detail) still resolves its thread_id!
      const quotePost = vi.fn(async () => ({
        status: 200,
        json: { code: 0, data: { message_id: 'om_ai_q4', thread_id: 'omt_quote_root' } },
      }));
      const quoteInput: SubstituteOwnerFinalInput = {
        ...sendInput,
        sessionId: 'sess-q4',
        target: { mode: 'thread', rootMessageId: 'om_q4' },
        clientRequestId: 'req-q4',
        ownerPolicy: {
          ...sendInput.ownerPolicy!,
          personalBridge: {
            ...sendInput.ownerPolicy!.personalBridge!,
            source: {
              ...sendInput.ownerPolicy!.personalBridge!.source!,
              messageId: 'om_q4',
              replyTarget: { mode: 'thread', rootMessageId: 'om_q4' },
            },
          },
        },
        platform: { ...sendInput.platform!, post: quotePost as any },
      };
      const failOnce = vi.spyOn(PersonalSubstituteNativeP2pStore.prototype, 'trackThread')
        .mockImplementationOnce(() => { throw new Error('disk_busy'); });
      const firstReceipt = await sendSubstituteOwnerFinal(quoteInput);
      expect(firstReceipt.threadId).toBe('omt_quote_root');
      failOnce.mockRestore();

      // Operator pauses chat before retry; replay with real worker-pool assertCurrent
      // must adopt committed receipt WITH thread_id and zero duplicate POST, while
      // an unsent first delivery when paused is still blocked with chat_paused (P1-1).
      setPersonalSubstituteChatPaused(APP, 'oc_group', true);
      let ownsOpenSession = true;
      let ownsOutputControl = true;
      const workerStyleAssertCurrent: NonNullable<SubstituteOwnerFinalInput['assertCurrent']> = (options) => {
        assertSubstituteOwnerDeliveryCurrent({
          ownsOpenSession,
          ownsOutputControl,
          personal: true,
          chatPaused: isPersonalSubstituteChatPaused(APP, 'oc_group'),
          allowPausedDeliveredAdoption: options?.allowPausedDeliveredAdoption,
        });
      };
      const adopted = await sendSubstituteOwnerFinal({
        ...quoteInput,
        assertCurrent: workerStyleAssertCurrent,
      });
      expect(quotePost).toHaveBeenCalledTimes(1);
      expect(adopted).toMatchObject({ messageId: 'om_ai_q4', threadId: 'omt_quote_root' });
      expect(reconcileNativeThreadReceipt(quoteInput, adopted)).toBe('omt_quote_root');
      expect(store.trackedThreads(APP, OWNER.openId).some(t => t.thread.threadId === 'omt_quote_root')).toBe(true);

      // Ownership loss must STILL fail closed even during paused delivered adoption!
      ownsOutputControl = false;
      await expect(sendSubstituteOwnerFinal({
        ...quoteInput,
        assertCurrent: workerStyleAssertCurrent,
      })).rejects.toThrow('substitute owner session is no longer current');
      ownsOutputControl = true;
      ownsOpenSession = false;
      await expect(sendSubstituteOwnerFinal({
        ...quoteInput,
        assertCurrent: workerStyleAssertCurrent,
      })).rejects.toThrow('substitute owner session is no longer current');
      ownsOpenSession = true;

      // First unsent delivery paused right before provider send MUST still be blocked with chat_paused!
      setPersonalSubstituteChatPaused(APP, 'oc_group', false);
      const freshPausedPost = vi.fn(async () => ({
        status: 200,
        json: { code: 0, data: { message_id: 'om_never_sent', thread_id: 'omt_never' } },
      }));
      const freshPausedErr = await sendSubstituteOwnerFinal({
        ...quoteInput,
        sessionId: 'sess-q4-fresh-paused',
        target: { mode: 'thread', rootMessageId: 'om_q4_fresh_paused' },
        clientRequestId: 'req-q4-fresh-paused',
        ownerPolicy: {
          ...quoteInput.ownerPolicy!,
          personalBridge: {
            ...quoteInput.ownerPolicy!.personalBridge!,
            source: {
              ...quoteInput.ownerPolicy!.personalBridge!.source!,
              messageId: 'om_q4_fresh_paused',
              replyTarget: { mode: 'thread', rootMessageId: 'om_q4_fresh_paused' },
            },
          },
        },
        assertCurrent: workerStyleAssertCurrent,
        platform: {
          ...quoteInput.platform!,
          requestGrant: async () => {
            // Simulate operator pausing the chat while awaiting grant before POST.
            setPersonalSubstituteChatPaused(APP, 'oc_group', true);
            return {
              ok: true as const,
              value: {
                tool: 'lark-cli',
                unionId: OWNER.unionId,
                variables: { LARKSUITE_CLI_APP_ID: APP, LARKSUITE_CLI_USER_ACCESS_TOKEN: 'owner-send-token' },
                expiresAt: Date.now() + 60_000,
                grantedScopes: ['im:message.send_as_user'],
              },
            };
          },
          post: freshPausedPost as any,
        },
      }).catch(error => error);
      expect(freshPausedErr).toBeInstanceOf(SubstituteOwnerSendError);
      expect((freshPausedErr as SubstituteOwnerSendError).code).toBe('chat_paused');
      expect(freshPausedPost).not.toHaveBeenCalled();
      setPersonalSubstituteChatPaused(APP, 'oc_group', false);

      // Quote-reply seed without threadId resolves via GET /messages/om_q5 even when root_id/parent_id exist!
      store.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_q5', lastActivityMs: NOW + 40 }, NOW + 40);
      const deliveredQ5: ImUserBridgeInboundMessage[] = [];
      const getQ5 = vi.fn(async (urlText: string) => {
        const url = new URL(urlText);
        if (url.pathname.endsWith('/chats')) {
          return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false } } };
        }
        if (url.pathname.endsWith('/messages/om_q5')) {
          return {
            status: 200,
            json: {
              code: 0,
              data: {
                items: [rawMsg('om_q5', 'ask q5', { rootId: 'om_earlier', parentId: 'om_earlier', threadId: 'omt_q5_resolved' })],
              },
            },
          };
        }
        if (url.searchParams.get('container_id') === 'omt_q5_resolved') {
          return {
            status: 200,
            json: {
              code: 0,
              data: {
                items: [rawMsg('om_q5_followup', 'ask q5 追问', { senderOpenId: OWNER.openId, rootId: 'om_q5', parentId: 'om_q5', threadId: 'omt_q5_resolved', position: '0', createdAtMs: NOW + 50 })],
                has_more: false,
              },
            },
          };
        }
        return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
      });
      await runSingleTick(store, getQ5, async msg => { deliveredQ5.push(msg); });
      expect(store.trackedThreads(APP, OWNER.openId).find(t => t.thread.rootMessageId === 'om_q5')?.thread.threadId).toBe('omt_q5_resolved');
      expect(deliveredQ5.map(m => m.openMessageId)).toEqual(['om_q5_followup']);
    } finally {
      outputDeliveryJournal(dataDir, APP).close();
      config.session.dataDir = prevDataDir;
    }
  });

  it('bounds QPM in broad-scope topic groups while tracking allowlisted and trigger-potential threads', async () => {
    const dataDir = directory();
    const storeAll = new PersonalSubstituteNativeP2pStore(dataDir, 'group');
    const getAll = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_topic', chat_mode: 'topic', external: false }], has_more: false } } };
      }
      if (url.searchParams.get('container_id_type') === 'chat') {
        return {
          status: 200,
          json: {
            code: 0,
            data: {
              items: [
                // Noisy water-cooler topic: must NOT burn a thread slot in broad scope!
                rawMsg('om_chatter', '中午吃啥', { chatId: 'oc_topic', threadId: 'omt_chatter', createdAtMs: NOW + 1 }),
                // Trigger-potential topic mentioning owner: MUST be tracked!
                rawMsg('om_mention_topic', '@_user_1 帮我看看', {
                  chatId: 'oc_topic',
                  threadId: 'omt_mention',
                  createdAtMs: NOW + 2,
                  mentions: [{ id: OWNER.openId, id_type: 'open_id', key: '@_user_1', name: 'Owner' }],
                }),
                // Trigger-potential topic opened by owner: MUST be tracked!
                rawMsg('om_owner_topic', '发布讨论', {
                  chatId: 'oc_topic',
                  senderOpenId: OWNER.openId,
                  threadId: 'omt_owner',
                  createdAtMs: NOW + 3,
                }),
              ],
              has_more: false,
            },
          },
        };
      }
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });

    await runSingleTick(storeAll, getAll, async () => {}, {
      readMode: () => nativeMode({ chatScope: 'all' }),
    });
    const trackedAll = storeAll.trackedThreads(APP, OWNER.openId).map(t => t.thread.threadId);
    expect(trackedAll).not.toContain('omt_chatter');
    expect(trackedAll).toContain('omt_mention');
    expect(trackedAll).toContain('omt_owner');

    // In explicit allowlist mode, even an unmentioned topic opening in an allowlisted topic group IS tracked.
    const storeAllow = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    await runSingleTick(storeAllow, getAll, async () => {}, {
      readMode: () => nativeMode({ chatScope: 'allowlist', chats: ['oc_topic'] }),
    });
    const trackedAllow = storeAllow.trackedThreads(APP, OWNER.openId).map(t => t.thread.threadId);
    expect(trackedAllow).toContain('omt_chatter');
    expect(trackedAllow).toContain('omt_mention');
    expect(trackedAllow).toContain('omt_owner');
  });

  it('rejects cross-chat spoofed thread messages fail-closed, evicts 404/gone threads, and preserves threads on 429 or transient network errors', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    store.ensureOwner(APP, OWNER.openId, 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: APP,
      ownerOpenId: OWNER.openId,
      chats: [{ chatId: 'oc_group', chatMode: 'group', isExternal: false }],
      discoveredAtMs: NOW,
    });
    store.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_r_spoof', threadId: 'omt_spoof', lastActivityMs: NOW }, NOW);
    store.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_r_gone', threadId: 'omt_gone', lastActivityMs: NOW }, NOW);
    store.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_r_net', threadId: 'omt_net', lastActivityMs: NOW }, NOW);

    const delivered: ImUserBridgeInboundMessage[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false } } };
      }
      const cid = url.searchParams.get('container_id');
      if (cid === 'omt_spoof') {
        return {
          status: 200,
          json: {
            code: 0,
            data: {
              items: [
                // Cross-chat attack: wrong chat_id
                rawMsg('om_cross_chat', 'ask leak', { chatId: 'oc_victim', rootId: 'om_r_spoof', threadId: 'omt_spoof', createdAtMs: NOW + 10 }),
                // Missing chat_id
                { ...rawMsg('om_no_chat', 'ask leak2', { rootId: 'om_r_spoof', threadId: 'omt_spoof', createdAtMs: NOW + 11 }), chat_id: undefined },
                // Wrong thread_id
                rawMsg('om_wrong_tid', 'ask leak3', { chatId: 'oc_group', rootId: 'om_r_spoof', threadId: 'omt_other', createdAtMs: NOW + 12 }),
                // Wrong root_id
                rawMsg('om_wrong_root', 'ask leak4', { chatId: 'oc_group', rootId: 'om_other_root', threadId: 'omt_spoof', createdAtMs: NOW + 13 }),
              ],
              has_more: false,
            },
          },
        };
      }
      if (cid === 'omt_gone') {
        return { status: 400, json: { code: LARK_CODE_TOPIC_NOT_FOUND, msg: 'thread not found' } };
      }
      if (cid === 'omt_net') {
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      }
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });

    await runSingleTick(store, get, async msg => { delivered.push(msg); });
    expect(delivered).toHaveLength(0);
    const remainingIds = store.trackedThreads(APP, OWNER.openId).map(t => t.thread.threadId);
    expect(remainingIds).not.toContain('omt_gone');
    expect(remainingIds).toContain('omt_spoof');
    expect(remainingIds).toContain('omt_net');

    // Now simulate HTTP 429 rate limit: must NEVER delete valid threads!
    const get429 = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false } } };
      }
      if (url.searchParams.get('container_id_type') === 'thread') {
        return { status: 429, json: { code: 99991400, msg: 'rate limited' } };
      }
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });
    await runSingleTick(store, get429, async () => {});
    const after429 = store.trackedThreads(APP, OWNER.openId).map(t => t.thread.threadId);
    expect(after429).toContain('omt_spoof');
    expect(after429).toContain('omt_net');
  });

  it('enforces bounded thread capacity (LRU 64), 7-day TTL expiry, and per-iteration thread polling budget (max 4)', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    store.ensureOwner(APP, OWNER.openId, 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: APP,
      ownerOpenId: OWNER.openId,
      chats: [{ chatId: 'oc_group', chatMode: 'group', isExternal: false }],
      discoveredAtMs: NOW,
    });
    // Track 70 threads -> bounded to 64 newest (oldest 6 evicted)
    for (let i = 0; i < 70; i += 1) {
      store.trackThread(APP, OWNER.openId, 0, {
        chatId: 'oc_group',
        rootMessageId: `om_cap_${i}`,
        threadId: `omt_cap_${i}`,
        lastActivityMs: NOW + i,
      }, NOW + i);
    }
    const capped = store.trackedThreads(APP, OWNER.openId);
    expect(capped).toHaveLength(64);
    expect(capped.some(t => t.thread.threadId === 'omt_cap_0')).toBe(false);
    expect(capped.some(t => t.thread.threadId === 'omt_cap_69')).toBe(true);

    // One poller tick polls at most 4 tracked threads (bounded QPM budget)
    const polledThreads: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false } } };
      }
      if (url.searchParams.get('container_id_type') === 'thread') {
        polledThreads.push(url.searchParams.get('container_id')!);
      }
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });
    await runSingleTick(store, get, async () => {});
    expect(polledThreads).toHaveLength(4);

    // After 7-day TTL elapses, stale threads are pruned on the next track/update
    const eightDaysLater = NOW + 8 * 24 * 60 * 60 * 1_000;
    store.trackThread(APP, OWNER.openId, 0, {
      chatId: 'oc_group',
      rootMessageId: 'om_fresh',
      threadId: 'omt_fresh',
      lastActivityMs: eightDaysLater,
    }, eightDaysLater);
    expect(store.trackedThreads(APP, OWNER.openId).map(t => t.thread.threadId)).toEqual(['omt_fresh']);
  });

  it('evicts threads on HTTP 400 with gone codes (230019/230110/232009) but preserves valid threads on HTTP 400 with 230025 (P1-3)', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    store.ensureOwner(APP, OWNER.openId, 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: APP,
      ownerOpenId: OWNER.openId,
      chats: [{ chatId: 'oc_group', chatMode: 'group', isExternal: false }],
      discoveredAtMs: NOW,
    });
    store.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_r_230019', threadId: 'omt_230019', lastActivityMs: NOW }, NOW);
    store.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_r_230110', threadId: 'omt_230110', lastActivityMs: NOW + 1 }, NOW + 1);
    store.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_r_232009', threadId: 'omt_232009', lastActivityMs: NOW + 2 }, NOW + 2);
    store.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_r_230025', threadId: 'omt_230025', lastActivityMs: NOW + 3 }, NOW + 3);

    const codeByThread: Record<string, number> = {
      omt_230019: LARK_CODE_TOPIC_NOT_FOUND,
      omt_230110: LARK_CODE_MESSAGE_DELETED,
      omt_232009: LARK_CODE_CHAT_DISBANDED,
      omt_230025: LARK_CODE_MESSAGE_CONTENT_TOO_LONG,
    };
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false } } };
      }
      const cid = url.searchParams.get('container_id');
      if (cid && cid in codeByThread) {
        return { status: 400, json: { code: codeByThread[cid], msg: 'provider error' } };
      }
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });

    await runSingleTick(store, get, async () => {});
    const remaining = store.trackedThreads(APP, OWNER.openId).map(t => t.thread.threadId);
    expect(remaining).not.toContain('omt_230019');
    expect(remaining).not.toContain('omt_230110');
    expect(remaining).not.toContain('omt_232009');
    expect(remaining).toContain('omt_230025');
  });

  it('isolates second-page invalid page_token in readThread without interrupting healthy sibling threads or global backoff (P2-1)', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    store.ensureOwner(APP, OWNER.openId, 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: APP,
      ownerOpenId: OWNER.openId,
      chats: [{ chatId: 'oc_group', chatMode: 'group', isExternal: false }],
      discoveredAtMs: NOW,
    });
    store.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_r_bad_pt', threadId: 'omt_bad_pt', lastActivityMs: NOW }, NOW);
    store.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_r_healthy', threadId: 'omt_healthy', lastActivityMs: NOW + 1 }, NOW + 1);

    const delivered: ImUserBridgeInboundMessage[] = [];
    const warnings: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false } } };
      }
      const cid = url.searchParams.get('container_id');
      if (cid === 'omt_bad_pt') {
        if (!url.searchParams.get('page_token')) {
          return {
            status: 200,
            json: {
              code: 0,
              data: {
                items: [rawMsg('om_bad_p1', 'ask p1', { rootId: 'om_r_bad_pt', parentId: 'om_r_bad_pt', threadId: 'omt_bad_pt', position: '1', createdAtMs: NOW + 20 })],
                has_more: true,
                page_token: 'expired_token',
              },
            },
          };
        }
        return { status: 400, json: { code: 230001, msg: 'invalid page_token' } };
      }
      if (cid === 'omt_healthy') {
        return {
          status: 200,
          json: {
            code: 0,
            data: {
              items: [rawMsg('om_healthy_msg', 'ask sibling ok', { rootId: 'om_r_healthy', parentId: 'om_r_healthy', threadId: 'omt_healthy', position: '0', createdAtMs: NOW + 25 })],
              has_more: false,
            },
          },
        };
      }
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });

    await runSingleTick(store, get, async msg => { delivered.push(msg); }, {
      log: { info: () => {}, warn: (msg: string) => { warnings.push(msg); }, error: () => {} },
    });
    // Healthy sibling thread was delivered in the very same round!
    expect(delivered.map(m => m.openMessageId)).toEqual(['om_healthy_msg']);
    // Failing thread stayed tracked (not evicted) and did NOT trigger global poller retry backoff!
    expect(store.trackedThreads(APP, OWNER.openId).map(t => t.thread.threadId)).toEqual(
      expect.arrayContaining(['omt_bad_pt', 'omt_healthy']),
    );
    expect(warnings.some(line => line.includes('polling retry='))).toBe(false);
    expect(warnings.some(line => line.includes('isolated chat failure'))).toBe(true);
  });

  it('migrates legacy OutputDeliveryJournal personal_deliveries missing thread_id safely in a transaction (P2-3)', () => {
    const dataDir = directory();
    const journalDir = join(dataDir, 'output-delivery-journals');
    mkdirSync(journalDir, { recursive: true, mode: 0o700 });
    const dbPath = join(journalDir, `${APP}.db`);
    const legacyDb = openDatabaseSyncOrThrow(dbPath);
    legacyDb.exec(`
      CREATE TABLE personal_deliveries(
        request_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, phase TEXT NOT NULL, target TEXT NOT NULL,
        state TEXT NOT NULL, reason TEXT, message_id TEXT, open_message_id TEXT, updated_at INTEGER NOT NULL
      );
    `);
    legacyDb.close();

    const journal = new OutputDeliveryJournal(dataDir, APP);
    try {
      expect(journal.beginPersonalDelivery('req-legacy-mig', 'oc_group', 'final', '["thread","om_root"]')).toBe(true);
      journal.confirmPersonalDelivery('req-legacy-mig', 'om_reply', 'om_reply', 'omt_migrated');
      expect(journal.personalDelivery('req-legacy-mig')?.threadId).toBe('omt_migrated');
    } finally {
      journal.close();
    }
    // Re-opening after migration stays idempotent.
    const reopened = new OutputDeliveryJournal(dataDir, APP);
    try {
      expect(reopened.personalDelivery('req-legacy-mig')?.threadId).toBe('omt_migrated');
    } finally {
      reopened.close();
    }
  });

  it('paginates thread bursts > 50 replies without dropping the oldest reply and clears zombie pending on recalled messages (Adversarial #6 & #7)', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    store.ensureOwner(APP, OWNER.openId, 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: APP,
      ownerOpenId: OWNER.openId,
      chats: [{ chatId: 'oc_group', chatMode: 'group', isExternal: false }],
      discoveredAtMs: NOW,
    });
    store.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_burst_root', threadId: 'omt_burst', lastActivityMs: NOW }, NOW);

    // 55 replies in a burst across 2 ByCreateTimeDesc pages (page 1: 55..6, page 2: 5..1 where #1 is owner follow-up)
    const allReplies = Array.from({ length: 55 }, (_, i) => rawMsg(
      `om_b_${i + 1}`,
      i === 0 ? 'ask 首条追问' : `chatter ${i + 1}`,
      {
        senderOpenId: i === 0 ? OWNER.openId : 'ou_guest',
        rootId: 'om_burst_root',
        parentId: 'om_burst_root',
        threadId: 'omt_burst',
        position: String(i),
        createdAtMs: NOW + 10 + i,
      },
    )).reverse(); // newest first (ByCreateTimeDesc)
    const delivered: ImUserBridgeInboundMessage[] = [];
    const getBurst = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false } } };
      }
      if (url.searchParams.get('container_id') === 'omt_burst') {
        const pt = url.searchParams.get('page_token');
        if (!pt) {
          return { status: 200, json: { code: 0, data: { items: allReplies.slice(0, 50), has_more: true, page_token: 'p2' } } };
        }
        return { status: 200, json: { code: 0, data: { items: allReplies.slice(50), has_more: false } } };
      }
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });
    await runSingleTick(store, getBurst, async msg => { delivered.push(msg); });
    expect(delivered).toHaveLength(55);
    expect(delivered[0]?.openMessageId).toBe('om_b_1');

    // Zombie pending clearance when a previously failing message is recalled/deleted before retry
    const storeZombie = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    storeZombie.ensureOwner(APP, OWNER.openId, 0, NOW);
    storeZombie.registerDiscoveredChats({
      larkAppId: APP,
      ownerOpenId: OWNER.openId,
      chats: [{ chatId: 'oc_group', chatMode: 'group', isExternal: false }],
      discoveredAtMs: NOW,
    });
    storeZombie.trackThread(APP, OWNER.openId, 0, { chatId: 'oc_group', rootMessageId: 'om_z_root', threadId: 'omt_z', lastActivityMs: NOW }, NOW);
    let recalled = false;
    const getZombie = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false } } };
      }
      if (url.searchParams.get('container_id') === 'omt_z') {
        return {
          status: 200,
          json: {
            code: 0,
            data: {
              items: [rawMsg('om_fail_recall', 'ask temp', { rootId: 'om_z_root', parentId: 'om_z_root', threadId: 'omt_z', deleted: recalled, createdAtMs: NOW + 5 })],
              has_more: false,
            },
          },
        };
      }
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });
    await runSingleTick(storeZombie, getZombie, async () => { throw new Error('transient_fail'); });
    expect(storeZombie.trackedThreads(APP, OWNER.openId)[0]?.thread.pending).toBe('om_fail_recall');
    recalled = true;
    await runSingleTick(storeZombie, getZombie, async () => {});
    expect(storeZombie.trackedThreads(APP, OWNER.openId)[0]?.thread.pending).toBeUndefined();
  });
});

describe('A3.1 & A3.2 & A3.3: reverse ask @me, pure native owner prefix parity, and presence self-lock fix', () => {
  function groupMsg(patch: Partial<ImUserBridgeInboundMessage> = {}): ImUserBridgeInboundMessage {
    return {
      eventId: 'evt-a3',
      providerMessageId: 'om_a3',
      openMessageId: 'om_a3',
      chatId: 'oc_group',
      providerChatId: 'oc_group',
      openChatId: 'oc_group',
      chatType: 'group',
      chatMode: 'group',
      isExternal: false,
      sender: { senderType: 'user', openId: 'ou_guest', isSelf: false },
      mentions: [{ openId: OWNER.openId, name: 'Owner', key: '@_user_1' }],
      text: 'ask @Owner 帮我查下日志',
      hasAttachments: false,
      createdAtMs: NOW,
      ...patch,
    };
  }

  it.each([
    { label: 'allowlist native', cfg: { chatScope: 'allowlist' as const, chats: ['oc_group'], inboundTransport: undefined }, nativeGroup: true as const },
    { label: 'all native (default pure native)', cfg: { chatScope: 'all' as const, inboundTransport: undefined }, nativeGroup: true as const },
    { label: 'all unified plugin', cfg: { chatScope: 'all' as const, inboundTransport: 'plugin' as const }, nativeGroup: undefined },
  ])('admits reverse `ask @Owner <question>`, strips residual @Owner, rejects bare `ask @Owner` as empty_prompt, and rejects spoofed plain `@Owner` ($label)', ({ cfg, nativeGroup }) => {
    const mode = nativeMode({ ...cfg, requireMention: true, groupRequirePrefix: true });

    const reverse = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: groupMsg(),
      mode,
      ...(nativeGroup ? { nativeGroup } : {}),
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, now: () => NOW },
    });
    expect(reverse).toMatchObject({ ok: true, promptText: '帮我查下日志' });

    // Non-target mention after @Owner is preserved.
    const keepColleague = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: groupMsg({
        eventId: 'evt-keep-colleague',
        openMessageId: 'om_keep',
        providerMessageId: 'om_keep',
        text: 'ask @Owner @Alice 看一下',
        mentions: [
          { openId: OWNER.openId, name: 'Owner', key: '@_user_1' },
          { openId: 'ou_alice', name: 'Alice', key: '@_user_2' },
        ],
      }),
      mode,
      ...(nativeGroup ? { nativeGroup } : {}),
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, now: () => NOW },
    });
    expect(keepColleague).toMatchObject({ ok: true, promptText: '@Alice 看一下' });

    // Empty prompt after stripping verified @Owner -> rejected as empty_prompt.
    const empty = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: groupMsg({ eventId: 'evt-empty', openMessageId: 'om_empty', providerMessageId: 'om_empty', text: 'ask @Owner' }),
      mode,
      ...(nativeGroup ? { nativeGroup } : {}),
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, now: () => NOW },
    });
    expect(empty).toMatchObject({ ok: false, reason: 'empty_prompt' });

    // Anti-spoofing: plain hand-typed `ask @Owner 帮我查下日志` without a real Feishu mention MUST fail closed!
    const spoofed = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: groupMsg({ eventId: 'evt-spoof', openMessageId: 'om_spoof', providerMessageId: 'om_spoof', mentions: [] }),
      mode,
      ...(nativeGroup ? { nativeGroup } : {}),
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, now: () => NOW },
    });
    expect(spoofed).toMatchObject({ ok: false, reason: 'mention_required' });
  });

  it.each([
    { label: 'pure native all', patch: { chatScope: 'all' as const, inboundTransport: undefined } },
    { label: 'pure native allowlist', patch: { chatScope: 'allowlist' as const, chats: ['oc_group'], inboundTransport: undefined } },
    { label: 'auto all', patch: { chatScope: 'all' as const, inboundTransport: 'auto' as const } },
  ])('enforces native group owner prefix parity and ignores plain owner speech with ownerSpokeAt ($label)', ({ patch }) => {
    const mode = nativeMode({ ...patch, requireMention: true, groupRequirePrefix: true });
    const ownerSender = { senderType: 'user' as const, openId: OWNER.openId, isSelf: true };
    const noteOwnerSpoke = vi.fn();

    // 1. Plain unprefixed owner speech -> 100% ignored (sender_ignored) and records ownerSpokeAt!
    const plain = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: groupMsg({ eventId: 'e-plain', openMessageId: 'om_plain', providerMessageId: 'om_plain', sender: ownerSender, mentions: [], text: '大家辛苦了' }),
      mode,
      nativeGroup: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, ownerSpokeAt: () => undefined, noteOwnerSpoke, now: () => NOW },
    });
    expect(plain).toMatchObject({ ok: false, reason: 'sender_ignored' });
    expect(noteOwnerSpoke).toHaveBeenCalledWith(['oc_group'], NOW);

    // 2. Owner explicit `ask <q>`, `@Owner ask <q>`, and `ask @Owner <q>` -> all admitted as readOnly=true without self-writing ownerSpokeAt!
    // Also verify two-pass (ingress + daemon gate revalidation) does NOT self-lock under ownerPresencePauseMinutes > 0 & explicitPrefixBypassesPresencePause = false!
    for (const [idx, variant] of [
      { text: 'ask 查一下上线单', mentions: [] },
      { text: '@Owner ask 查一下上线单', mentions: [{ openId: OWNER.openId, name: 'Owner', isSelf: true }] },
      { text: 'ask @Owner 查一下上线单', mentions: [{ openId: OWNER.openId, name: 'Owner', isSelf: true }] },
    ].entries()) {
      let liveOwnerSpokeAt: number | undefined;
      const trackOwnerSpoke = vi.fn((_chats: readonly string[], at: number) => { liveOwnerSpokeAt = at; });
      const pauseMode = nativeMode({ ...patch, ownerPresencePauseMinutes: 10, explicitPrefixBypassesPresencePause: false });
      const res = admitPersonalSubstituteInboundMessage({
        larkAppId: APP,
        message: groupMsg({
          eventId: `e-owner-${idx}`,
          openMessageId: `om_owner_${idx}`,
          providerMessageId: `om_owner_${idx}`,
          sender: ownerSender,
          ...variant,
        }),
        mode: pauseMode,
        nativeGroup: true,
        deps: {
          dedup: new PersonalSubstituteMessageDedupLedger(),
          isKnownOwnerEcho: () => false,
          isPaused: () => false,
          ownerSpokeAt: () => liveOwnerSpokeAt,
          noteOwnerSpoke: trackOwnerSpoke,
          now: () => NOW,
        },
      });
      expect(res).toMatchObject({ ok: true, promptText: '查一下上线单', readOnly: true });
      // A3.3: Must NOT write noteOwnerSpoke on admitted explicit-prefix owner self-trigger!
      expect(trackOwnerSpoke).not.toHaveBeenCalled();
      expect(liveOwnerSpokeAt).toBeUndefined();
      // Pass 2 (daemon.ts revalidation) reading the SAME live ownerSpokeAt must also pass!
      const pass2 = evaluatePersonalSubstituteGate({
        mode: pauseMode,
        chatType: 'group',
        chatId: 'oc_group',
        chatIds: ['oc_group'],
        sender: ownerSender,
        text: variant.text.startsWith('@Owner ') ? variant.text.slice('@Owner '.length) : variant.text,
        targetMentioned: variant.mentions.length > 0,
        targetMentionNames: variant.mentions.length > 0 ? ['Owner'] : undefined,
        manualPaused: false,
        ownerSpokeAt: liveOwnerSpokeAt,
        now: NOW + 50,
        bridge: {
          external: false,
          chatMode: 'group',
          nativeGroup: true,
          ...(variant.text.startsWith('@Owner ') ? { leadingMention: true } : {}),
        },
      });
      expect(pass2).toMatchObject({ ok: true, promptText: '查一下上线单' });
    }

    // 3. Owner addressing a colleague (`@Alice ask ...`) is NOT a self-trigger.
    const toColleague = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: groupMsg({
        eventId: 'e-to-colleague',
        openMessageId: 'om_to_colleague',
        providerMessageId: 'om_to_colleague',
        sender: ownerSender,
        mentions: [{ openId: 'ou_alice', name: 'Alice' }],
        text: '@Alice ask 帮我看下',
      }),
      mode,
      nativeGroup: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, ownerSpokeAt: () => undefined, noteOwnerSpoke: vi.fn(), now: () => NOW },
    });
    expect(toColleague).toMatchObject({ ok: false, reason: 'mention_required' });

    // 4. Forwarded and external owner native-group messages stay rejected.
    const forwarded = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: groupMsg({ eventId: 'e-fwd', openMessageId: 'om_fwd', providerMessageId: 'om_fwd', sender: ownerSender, mentions: [], text: 'ask 查一下', forwarded: true }),
      mode,
      nativeGroup: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, ownerSpokeAt: () => undefined, noteOwnerSpoke: vi.fn(), now: () => NOW },
    });
    expect(forwarded).toMatchObject({ ok: false, reason: 'chat_not_allowed' });

    const external = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: groupMsg({ eventId: 'e-ext', openMessageId: 'om_ext', providerMessageId: 'om_ext', sender: ownerSender, mentions: [], text: 'ask 查一下', isExternal: true }),
      mode: nativeMode({ ...patch, allowExternal: true }),
      nativeGroup: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, ownerSpokeAt: () => undefined, noteOwnerSpoke: vi.fn(), now: () => NOW },
    });
    expect(external).toMatchObject({ ok: false, reason: 'chat_not_allowed' });
  });
});
