import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  reconcileNativeThreadReceipt,
  sendSubstituteOwnerFinal,
} from '../src/core/substitute-owner-reply.js';
import {
  deletePrivateBotP2pReaction,
  startPrivateBotP2pReaction,
  startTurnReceivedReaction,
  streamingCardDisabledFor,
} from '../src/core/turn-reaction-receipt.js';
import { beginReplyTargetTurn, resolveSessionReplyTarget } from '../src/core/reply-target.js';
import { PersonalSubstituteNativeP2pStore } from '../src/services/personal-substitute-native-p2p-store.js';
import { hasNativeP2pSettlement } from '../src/services/session-store.js';
import * as sessionStore from '../src/services/session-store.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { registerBot } from '../src/bot-registry.js';
import {
  PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES,
  PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES,
} from '../src/utils/lark-scope-catalog.js';
import * as stateStore from '../src/services/personal-substitute-state-store.js';
import { isPersonalSubstituteOwnerMessage, isPersonalSubstituteOwnerOutboundEcho, notePersonalSubstituteOwnerOutbound } from '../src/services/personal-substitute-state-store.js';
import type { OwnerBotUserDeps } from '../src/core/owner-bot-user-send.js';
import type { DaemonSession } from '../src/core/types.js';
import type { SubstituteOwnerTurnPolicy } from '../src/types.js';

const APP = 'cli_native_delivery';
const OWNER = { openId: 'ou_native_owner', unionId: 'on_native_owner' };
const bot = {
  larkAppId: APP,
  larkAppSecret: 'fixture-secret',
  cliId: 'claude-code',
  brand: 'feishu' as const,
  plugins: [],
  substituteMode: { enabled: true, targets: [OWNER], replyAsOwner: true },
};
const globalConfig = {
  plugins: [],
  personalSubstitute: {
    enabled: true,
    targetBotAppId: APP,
    // Direct native delivery is retained for the non-platform transport.
    transport: 'plugin' as const,
    targets: [OWNER],
    nativeP2pEnabled: true,
    enableDm: true,
  },
};
const ownerPolicy = {
  personal: true,
  transport: 'private-bot' as const,
  personalOwner: OWNER,
  personalBridge: { providerChatId: 'oc_direct', openChatId: 'oc_direct' },
  ownerSendSignature: '本条消息由AI回答',
  privateBotReactionEmoji: 'Get',
};
const platformOwnerPolicy: SubstituteOwnerTurnPolicy = {
  personal: true,
  transport: 'platform',
  personalOwner: OWNER,
  ownerSendSignature: '本条消息由AI回答',
  privateBotReactionEmoji: 'Get',
  personalBridge: {
    providerChatId: 'oc_direct', openChatId: 'oc_direct',
    source: {
      chatType: 'p2p', chatMode: 'direct', messageId: 'om_trigger', chatId: 'oc_direct',
      senderOpenId: 'ou_native_peer', internal: true, nativeP2p: true,
      p2pPeer: { chatId: 'oc_direct', peerOpenId: 'ou_native_peer', isOwnerSelfChat: false, isExternal: false },
      replyTarget: { mode: 'quote', rootMessageId: 'om_trigger' },
    },
  },
};
let directory: string;
let previousDataDir: string | undefined;

beforeEach(() => {
  previousDataDir = process.env.SESSION_DATA_DIR;
  directory = mkdtempSync(join(tmpdir(), 'botmux-native-delivery-'));
  process.env.SESSION_DATA_DIR = directory;
  registerBot({ ...bot, allowedUsers: [OWNER.openId] });
});

afterEach(() => {
  vi.restoreAllMocks();
  outputDeliveryJournal(directory, APP).close();
  if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDataDir;
  rmSync(directory, { recursive: true, force: true });
});

function privateBotDeps(post: (url: string, body: any, options: any) => Promise<{ status: number; json: unknown }>): OwnerBotUserDeps {
  return {
    checkScopes: () => ({
      state: 'ready', grantedScopes: [...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES], missingScopes: [],
    }),
    resolveToken: async () => ({
      accessToken: 'fixture-user-token', scopes: [...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES],
    }),
    post,
    del: vi.fn(async () => ({ status: 200, json: { code: 0, data: {} } })),
    noteOutbound: vi.fn(),
  };
}

function readReactOnlyDeps(
  post: (url: string, body: any, options: any) => Promise<{ status: number; json: unknown }>,
): OwnerBotUserDeps {
  return {
    checkScopes: (_appId, _brand, _openId, scopes) => ({
      state: 'ready', grantedScopes: [...PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES],
      missingScopes: scopes.filter(scope => !PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES.includes(scope)),
    }),
    resolveToken: async () => ({
      accessToken: 'fixture-read-react-token', scopes: [...PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES],
    }),
    post,
    del: vi.fn(async () => ({ status: 200, json: { code: 0, data: {} } })),
    noteOutbound: vi.fn(),
  };
}

function nativeDs(policy: SubstituteOwnerTurnPolicy = ownerPolicy): DaemonSession {
  return {
    larkAppId: APP,
    chatId: 'oc_direct',
    chatType: 'p2p',
    scope: 'chat',
    session: {
      sessionId: 'sess_native',
      status: 'active',
      replyTargets: {
        om_trigger: {
          rootMessageId: 'om_trigger', updatedAt: new Date().toISOString(),
          substituteOwnerPolicy: policy,
        },
      },
    },
  } as unknown as DaemonSession;
}

describe('native private-Bot P2P final delivery', () => {
  it('uses the frozen native DM choice for session fallback despite the group quote flag', () => {
    const ds = nativeDs();
    for (const target of [{ mode: 'quote', rootMessageId: 'om_trigger' }, { mode: 'plain', chatId: 'oc_direct' }] as const) {
      const policy = structuredClone(platformOwnerPolicy);
      policy.personalBridge!.source!.replyTarget = target;
      beginReplyTargetTurn(ds, 'om_trigger', target.mode, undefined, {
        quoteOnly: target.mode !== 'quote', substitute: true, substituteReplyAsOwner: true, substituteOwnerPolicy: policy,
      });
      expect(resolveSessionReplyTarget(ds, target.mode)).toEqual(target);
    }
  });

  it.each([true, false])('keeps a private owner reply on its frozen thread (confirmed %s)', async confirmed => {
    const store = new PersonalSubstituteNativeP2pStore(directory);
    store.ensureOwner(APP, OWNER.openId, 0, Date.now());
    const post = vi.fn(async (_url: string, _body: unknown) => confirmed
      ? { status: 200, json: { code: 0, data: { message_id: 'om_answer', thread_id: 'omt_reply' } } }
      : { status: 503, json: { code: 1 } });
    const target = { mode: 'thread', rootMessageId: 'om_trigger' } as const;
    const source = { ...platformOwnerPolicy.personalBridge!.source!, senderOpenId: OWNER.openId,
      ownerSelfChat: true as const, replyTarget: target,
      p2pPeer: { chatId: 'oc_direct', peerOpenId: OWNER.openId, isOwnerSelfChat: true, isExternal: false } };
    const input = {
      bot, global: { ...globalConfig, personalSubstitute: {
        ...globalConfig.personalSubstitute, dmReplyMode: 'thread' as const,
      } },
      sessionId: 'sess_native', chatId: 'oc_direct', target, text: 'answer',
      ownerPolicy: { ...ownerPolicy, personalBridge: { ...ownerPolicy.personalBridge, source } },
      privateBot: privateBotDeps(post), clientRequestId: 'native-thread',
    };
    await expect(sendSubstituteOwnerFinal({ ...input, target: { ...target, rootMessageId: 'om_wrong' } }))
      .rejects.toThrow('reply_target_mismatch');
    for (let i = 0; i < 2; i++) {
      const result = sendSubstituteOwnerFinal({ ...input, clientRequestId: 'request-' + i });
      if (confirmed) await expect(result).resolves.toMatchObject({ messageId: 'om_answer' });
      else await expect(result).rejects.toMatchObject({ uncertain: true });
    }
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0][0]).toContain('/messages/om_trigger/reply');
    expect(post.mock.calls[0][1]).toMatchObject({ reply_in_thread: true });
    expect(hasNativeP2pSettlement(APP, 'oc_direct', 'om_answer', directory)).toBe(confirmed);
    const tracked = store.trackedThreads(APP, OWNER.openId);
    if (confirmed) expect(tracked).toMatchObject([{ thread: {
      chatId: 'oc_direct', rootMessageId: 'om_trigger', threadId: 'omt_reply',
    } }]);
    else expect(tracked).toEqual([]);
  });

  it('reconciles a committed private thread receipt after local failure without another POST', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory);
    store.ensureOwner(APP, OWNER.openId, 0, Date.now());
    const target = { mode: 'thread', rootMessageId: 'om_trigger' } as const;
    const source = { ...platformOwnerPolicy.personalBridge!.source!, senderOpenId: OWNER.openId,
      ownerSelfChat: true as const, replyTarget: target,
      p2pPeer: { chatId: 'oc_direct', peerOpenId: OWNER.openId, isOwnerSelfChat: true, isExternal: false } };
    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: {
      message_id: 'om_answer', thread_id: 'omt_reply',
    } } }));
    const input = {
      bot, global: { ...globalConfig, personalSubstitute: {
        ...globalConfig.personalSubstitute, dmReplyMode: 'thread' as const,
      } },
      sessionId: 'sess_native', chatId: 'oc_direct', target, text: 'answer',
      ownerPolicy: { ...ownerPolicy, personalBridge: { ...ownerPolicy.personalBridge, source } },
      privateBot: privateBotDeps(post), clientRequestId: 'native-thread-effect',
    };
    const journal = outputDeliveryJournal(directory, APP);
    const record = journal.accept(outputSnapshot(APP, {
      type: 'final_output', sessionId: 'sess_native', turnId: 'om_trigger', lastUuid: 'native-thread-effect', content: 'answer',
    }), { kind: 'im', context: {} as any, chatId: 'oc_direct', chatType: 'p2p' });
    expect(journal.claim(record.id, 'fixture-owner')).toBe(true);

    // Fail both the best-effort write inside send and the strict write after the
    // effect commits. The next effect call must adopt its saved receipt.
    const original = PersonalSubstituteNativeP2pStore.prototype.trackThread;
    let failures = 2;
    vi.spyOn(PersonalSubstituteNativeP2pStore.prototype, 'trackThread').mockImplementation(function (...args) {
      if (failures-- > 0) throw new Error('injected_transient_track_failure');
      return original.apply(this, args);
    });
    const run = async (current = input) => {
      const delivered = await journal.effect(record.id, 'fixture-owner', 'substitute-owner-final',
        hooks => sendSubstituteOwnerFinal({ ...current, effectHooks: hooks }), () => {},
        { idempotentProvider: 'lark-send-as-user' });
      reconcileNativeThreadReceipt(current, delivered);
      return delivered;
    };
    await expect(run()).rejects.toThrow('injected_transient_track_failure');
    expect(post).toHaveBeenCalledOnce();
    expect(store.trackedThreads(APP, OWNER.openId)).toEqual([]);

    await expect(run()).resolves.toMatchObject({ messageId: 'om_answer', nativeP2pEpoch: 0 });
    expect(post).toHaveBeenCalledOnce();
    expect(store.trackedThreads(APP, OWNER.openId)).toMatchObject([{ thread: {
      chatId: 'oc_direct', rootMessageId: 'om_trigger',
    } }]);

    // Rebuild the input from a newer global config as worker recovery does. The
    // saved receipt must retain epoch 0 and refuse resurrection into epoch 1.
    store.ensureOwner(APP, OWNER.openId, 1, Date.now());
    const newer = { ...input, global: { ...input.global, personalSubstitute: {
      ...input.global.personalSubstitute, nativeP2pEpoch: 1,
    } } };
    await expect(run(newer)).resolves.toMatchObject({ messageId: 'om_answer', nativeP2pEpoch: 0 });
    expect(post).toHaveBeenCalledOnce();
    expect(store.trackedThreads(APP, OWNER.openId)).toEqual([]);
  });

  it('sends a signed Markdown post reply as the owner and suppresses its exact echo', async () => {
    let deps!: OwnerBotUserDeps;
    const post = vi.fn(async (_url: string, body: any) => {
      expect(isPersonalSubstituteOwnerOutboundEcho(APP, {
        message_type: body.msg_type, chat_id: 'oc_direct', content: body.content,
        create_time: String(Date.now()),
      }, { sender_type: 'user', sender_id: { open_id: OWNER.openId } })).toBe(true);
      return { status: 200, json: { code: 0, data: { message_id: 'om_native_answer' } } };
    });
    deps = privateBotDeps(post);
    deps.noteOutbound = vi.fn(notePersonalSubstituteOwnerOutbound);
    const effectHooks = {
      beforeProviderEffect: vi.fn(),
      providerRequestStarted: vi.fn(),
      providerRequestNotDelivered: vi.fn(),
    };
    const result = await sendSubstituteOwnerFinal({
      bot,
      global: globalConfig,
      sessionId: 'sess_native',
      chatId: 'oc_direct',
      target: { mode: 'quote', rootMessageId: 'om_trigger' },
      text: '**final** answer',
      ownerPolicy,
      clientRequestId: 'native-final-request',
      privateBot: deps,
      effectHooks,
    });
    expect(result).toEqual({ messageId: 'om_native_answer' });
    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, options] = post.mock.calls[0];
    expect(url).toContain('/open-apis/im/v1/messages/om_trigger/reply');
    expect(body).toMatchObject({ msg_type: 'post', reply_in_thread: false });
    const content = JSON.parse(body.content);
    expect(content.zh_cn.content[0][0]).toMatchObject({ tag: 'md', text: '**final** answer' });
    expect(content.zh_cn.content[1][0]).toMatchObject({ tag: 'md', text: '> 本条消息由AI回答' });
    expect(options.headers.authorization).toBe('Bearer fixture-user-token');
    expect(deps.noteOutbound).toHaveBeenCalledWith(
      APP, 'native-final-request', 'post', body.content, ['oc_direct'], OWNER, expect.any(Number), undefined, expect.any(String),
    );
    expect(effectHooks.providerRequestStarted).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'lark-send-as-user', providerUuid: body.uuid,
    }));
    expect(effectHooks.providerRequestNotDelivered).not.toHaveBeenCalled();
    expect(isPersonalSubstituteOwnerMessage(APP, 'oc_direct', 'om_native_answer')).toBe(true);
  });

  it('suppresses reference-link Markdown echoes from both raw WS and GET compatibility bodies', async () => {
    let deps!: OwnerBotUserDeps;
    const post = vi.fn(async (_url: string, body: any) => {
      const event = {
        message_type: 'post', chat_id: 'oc_direct', create_time: String(Date.now()),
      };
      const sender = { sender_type: 'user', sender_id: { open_id: OWNER.openId } };
      expect(isPersonalSubstituteOwnerOutboundEcho(APP, { ...event, content: body.content }, sender)).toBe(true);
      const projected = JSON.stringify({ content: [
        [{ tag: 'a', text: 'x', href: 'https://example.com/first' }],
        [{ tag: 'text', text: '本条消息由AI回答' }],
      ] });
      expect(isPersonalSubstituteOwnerOutboundEcho(APP, { ...event, content: projected }, sender)).toBe(true);
      return { status: 200, json: { code: 0, data: { message_id: 'om_native_reference' } } };
    });
    deps = privateBotDeps(post);
    deps.noteOutbound = vi.fn(notePersonalSubstituteOwnerOutbound);
    await expect(sendSubstituteOwnerFinal({
      bot, global: globalConfig, sessionId: 'sess_native', chatId: 'oc_direct',
      target: { mode: 'quote', rootMessageId: 'om_trigger' },
      text: '[x]: https://example.com/first\n\n[x]', ownerPolicy,
      clientRequestId: 'native-reference-link', privateBot: deps,
    })).resolves.toEqual({ messageId: 'om_native_reference' });
    expect(post).toHaveBeenCalledOnce();
  });

  it('keeps the final post independent from a failed processing reaction and removes only that marker', async () => {
    const ds = nativeDs();
    const failedReaction = privateBotDeps(vi.fn(async () => ({ status: 503, json: { code: 1 } })));
    await expect(startPrivateBotP2pReaction(ds, 'om_trigger', 'om_trigger', failedReaction)).resolves.toBeUndefined();
    // No Bot card or Bot identity reaction is used for this native turn.
    expect(streamingCardDisabledFor(ds, 'om_trigger')).toBe(true);

    const post = vi.fn(async () => ({
      status: 200, json: { code: 0, data: { message_id: 'om_after_reaction_failure' } },
    }));
    await expect(sendSubstituteOwnerFinal({
      bot,
      global: globalConfig,
      sessionId: 'sess_native',
      chatId: 'oc_direct',
      target: { mode: 'quote', rootMessageId: 'om_trigger' },
      text: 'answer still delivered',
      ownerPolicy,
      clientRequestId: 'native-after-reaction-failure',
      privateBot: privateBotDeps(post),
    })).resolves.toEqual({ messageId: 'om_after_reaction_failure' });
    expect(post).toHaveBeenCalledTimes(1);

    const del = vi.fn(async () => ({ status: 200, json: { code: 0, data: {} } }));
    await expect(deletePrivateBotP2pReaction(
      ds, 'om_trigger', 'om_trigger', 'reaction_native',
      { ...privateBotDeps(post), del },
    )).resolves.toBe(true);
    expect(del).toHaveBeenCalledWith(
      expect.stringContaining('/om_trigger/reactions/reaction_native'),
      expect.objectContaining({ headers: { authorization: 'Bearer fixture-user-token' } }),
    );
  });

  it('does not register echo evidence or call OpenAPI when the turn becomes stale before send', async () => {
    const post = vi.fn();
    const deps = privateBotDeps(post);
    await expect(sendSubstituteOwnerFinal({
      bot,
      global: globalConfig,
      sessionId: 'sess_native',
      chatId: 'oc_direct',
      target: { mode: 'quote', rootMessageId: 'om_trigger' },
      text: 'stale answer',
      ownerPolicy,
      clientRequestId: 'native-stale-turn',
      privateBot: deps,
      assertCurrent: () => { throw new Error('session changed'); },
    })).rejects.toMatchObject({ code: 'session_not_current' });
    expect(post).not.toHaveBeenCalled();
    expect(deps.noteOutbound).not.toHaveBeenCalled();
  });

  it('fails closed before a provider write when the native grant is incomplete', async () => {
    const post = vi.fn();
    const deps = privateBotDeps(post);
    deps.checkScopes = () => ({
      state: 'missing', grantedScopes: [], missingScopes: ['im:message.send_as_user'],
    });
    await expect(sendSubstituteOwnerFinal({
      bot,
      global: globalConfig,
      sessionId: 'sess_native',
      chatId: 'oc_direct',
      target: { mode: 'quote', rootMessageId: 'om_trigger' },
      text: 'must not send',
      ownerPolicy,
      clientRequestId: 'native-missing-scope',
      privateBot: deps,
    })).rejects.toMatchObject({ code: 'missing_bot_user_scope' });
    expect(post).not.toHaveBeenCalled();
  });

  it('fails before the provider effect when private-Bot echo evidence cannot persist', async () => {
    const post = vi.fn();
    const deps = privateBotDeps(post);
    deps.noteOutbound = vi.fn(() => { throw new Error('fixture storage failure'); });
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    await expect(sendSubstituteOwnerFinal({
      bot, global: globalConfig, sessionId: 'sess_native', chatId: 'oc_direct',
      target: { mode: 'quote', rootMessageId: 'om_trigger' }, text: 'must not become a prompt',
      ownerPolicy, clientRequestId: 'native-private-echo-failure', privateBot: deps, effectHooks,
    })).rejects.toMatchObject({ code: 'echo_evidence_unavailable', uncertain: false });
    expect(post).not.toHaveBeenCalled();
    expect(effectHooks.beforeProviderEffect).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestStarted).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledOnce();
  });
});

describe('native P2P intake with platform owner delivery', () => {
  it('keeps reactions on the three-scope private token and sends a signed Markdown post through the platform', async () => {
    const ds = nativeDs(platformOwnerPolicy);
    const reactionPost = vi.fn(async () => ({
      status: 200, json: { code: 0, data: { reaction_id: 'reaction_platform_native' } },
    }));
    const reactionDeps = readReactOnlyDeps(reactionPost);
    await expect(startTurnReceivedReaction(ds, 'om_trigger', 'om_trigger', undefined, reactionDeps))
      .resolves.toBe('reaction_platform_native');
    expect(streamingCardDisabledFor(ds, 'om_trigger')).toBe(true);
    expect(reactionPost).toHaveBeenCalledOnce();

    const platformPost = vi.fn(async (_url: string, body: any) => {
      // The exact provider body must already match the private Bot poller's
      // app/chat/owner echo lookup before the platform POST can succeed.
      expect(isPersonalSubstituteOwnerOutboundEcho(APP, {
        message_type: body.msg_type, chat_id: 'oc_direct', content: body.content,
        create_time: String(Date.now()),
      }, { sender_type: 'user', sender_id: { open_id: OWNER.openId, union_id: OWNER.unionId } })).toBe(true);
      // The platform app's open_id view may differ. The frozen tenant-stable
      // union_id still aligns the write with the private Bot's REST reader.
      expect(isPersonalSubstituteOwnerOutboundEcho(APP, {
        message_type: body.msg_type, chat_id: 'oc_direct', content: body.content,
        create_time: String(Date.now()),
      }, { sender_type: 'user', sender_id: { open_id: 'ou_central_platform_view', union_id: OWNER.unionId } })).toBe(true);
      return { status: 200, json: { code: 0, data: { message_id: 'om_platform_native_answer' } } };
    });
    const requestGrant = vi.fn(async () => ({
      ok: true as const,
      value: {
        tool: 'lark-cli' as const, unionId: OWNER.unionId,
        variables: {
          LARKSUITE_CLI_APP_ID: 'cli_central_platform',
          LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture-platform-user-token',
        },
        expiresAt: Date.now() + 60_000,
        grantedScopes: ['im:message.send_as_user'],
      },
    }));
    const privateFinalPost = vi.fn();
    const result = await sendSubstituteOwnerFinal({
      bot,
      global: {
        ...globalConfig,
        personalSubstitute: { ...globalConfig.personalSubstitute, transport: 'platform' as const, nativeP2pEnabled: false },
      },
      sessionId: 'sess_native',
      chatId: 'oc_direct',
      target: { mode: 'quote', rootMessageId: 'om_trigger' },
      text: '**platform** answer',
      ownerPolicy: platformOwnerPolicy,
      clientRequestId: 'native-platform-final',
      privateBot: readReactOnlyDeps(privateFinalPost),
      platform: { requestGrant, post: platformPost },
    });
    expect(result).toEqual({ messageId: 'om_platform_native_answer' });
    expect(privateFinalPost).not.toHaveBeenCalled();
    expect(requestGrant).toHaveBeenCalledWith(expect.objectContaining({
      appId: APP, unionId: OWNER.unionId, requiredScopes: ['im:message.send_as_user'],
    }), expect.anything());
    expect(platformPost).toHaveBeenCalledOnce();
    const [url, body, options] = platformPost.mock.calls[0];
    expect(url).toContain('/open-apis/im/v1/messages/om_trigger/reply');
    expect(body).toMatchObject({ msg_type: 'post', reply_in_thread: false });
    const content = JSON.parse(body.content);
    expect(content.zh_cn.content[0][0]).toMatchObject({ tag: 'md', text: '**platform** answer' });
    expect(content.zh_cn.content[1][0]).toMatchObject({ tag: 'md', text: '> 本条消息由AI回答' });
    expect(options.headers.authorization).toBe('Bearer fixture-platform-user-token');
    expect(isPersonalSubstituteOwnerMessage(APP, 'oc_direct', 'om_platform_native_answer')).toBe(true);

    const del = vi.fn(async () => ({ status: 200, json: { code: 0, data: {} } }));
    await expect(deletePrivateBotP2pReaction(
      ds, 'om_trigger', 'om_trigger', 'reaction_platform_native', { ...reactionDeps, del },
    )).resolves.toBe(true);
    expect(del).toHaveBeenCalledWith(
      expect.stringContaining('/om_trigger/reactions/reaction_platform_native'),
      expect.objectContaining({ headers: { authorization: 'Bearer fixture-read-react-token' } }),
    );
  });

  it('recovers a failed open-alias settlement from the delivered native platform receipt', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory);
    store.ensureOwner(APP, OWNER.openId, 0, Date.now());
    const target = { mode: 'thread', rootMessageId: 'om_trigger' } as const;
    const source = { ...platformOwnerPolicy.personalBridge!.source!, senderOpenId: OWNER.openId,
      ownerSelfChat: true as const, replyTarget: target, nativeP2pEpoch: 0,
      p2pPeer: { chatId: 'oc_direct', peerOpenId: OWNER.openId, isOwnerSelfChat: true, isExternal: false } };
    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: {
      message_id: 'om_platform_answer', open_message_id: 'om_open_answer', thread_id: 'omt_alias',
    } } }));
    const requestGrant = vi.fn(async () => ({
      ok: true as const,
      value: {
        tool: 'lark-cli' as const, unionId: OWNER.unionId,
        variables: { LARKSUITE_CLI_APP_ID: 'cli_central_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture' },
        expiresAt: Date.now() + 60_000, grantedScopes: ['im:message.send_as_user'],
      },
    }));
    const input = {
      bot, global: { ...globalConfig, personalSubstitute: {
        ...globalConfig.personalSubstitute, transport: 'platform' as const,
        nativeP2pEnabled: false, dmReplyMode: 'thread' as const, nativeP2pEpoch: 0,
      } },
      sessionId: 'sess_native_alias', chatId: 'oc_direct', target, text: 'answer',
      ownerPolicy: { ...platformOwnerPolicy, personalBridge: { ...platformOwnerPolicy.personalBridge, source } },
      clientRequestId: 'native-platform-alias', platform: { requestGrant, post },
    };
    const original = sessionStore.recordNativeP2pSettlement;
    let aliasFailures = 2;
    vi.spyOn(sessionStore, 'recordNativeP2pSettlement').mockImplementation((appId, chatId, messageId, dataDir) => {
      if (messageId === 'om_open_answer' && aliasFailures-- > 0) throw new Error('injected_alias_settlement_failure');
      return original(appId, chatId, messageId, dataDir);
    });

    const receipt = await sendSubstituteOwnerFinal(input);
    expect(receipt).toMatchObject({
      messageId: 'om_platform_answer', openMessageId: 'om_open_answer', threadId: 'omt_alias', nativeP2pEpoch: 0,
    });
    expect(() => reconcileNativeThreadReceipt(input, receipt)).toThrow('injected_alias_settlement_failure');
    expect(post).toHaveBeenCalledOnce();
    expect(hasNativeP2pSettlement(APP, 'oc_direct', 'om_platform_answer', directory)).toBe(true);
    expect(hasNativeP2pSettlement(APP, 'oc_direct', 'om_open_answer', directory)).toBe(false);

    const recovered = await sendSubstituteOwnerFinal(input);
    expect(recovered).toMatchObject({
      messageId: 'om_platform_answer', openMessageId: 'om_open_answer', nativeP2pEpoch: 0,
    });
    reconcileNativeThreadReceipt(input, recovered);
    expect(post).toHaveBeenCalledOnce();
    expect(hasNativeP2pSettlement(APP, 'oc_direct', 'om_platform_answer', directory)).toBe(true);
    expect(hasNativeP2pSettlement(APP, 'oc_direct', 'om_open_answer', directory)).toBe(true);
    expect(store.trackedThreads(APP, OWNER.openId)).toMatchObject([{ thread: { rootMessageId: 'om_trigger' } }]);
  });

  it('routes a native progress reminder through the frozen platform post channel', async () => {
    const post = vi.fn(async () => ({
      status: 200, json: { code: 0, data: { message_id: 'om_native_platform_reminder' } },
    }));
    await expect(sendSubstituteOwnerFinal({
      bot,
      global: {
        ...globalConfig,
        personalSubstitute: {
          ...globalConfig.personalSubstitute, transport: 'platform' as const,
          nativeP2pEnabled: false, progressReminderSec: 60,
        },
      },
      sessionId: 'sess_native', chatId: 'oc_direct',
      target: { mode: 'quote', rootMessageId: 'om_trigger' },
      text: 'still working', ownerPolicy: platformOwnerPolicy,
      phase: 'reminder', clientRequestId: 'native-platform-reminder',
      platform: {
        requestGrant: vi.fn(async () => ({
          ok: true as const,
          value: {
            tool: 'lark-cli' as const, unionId: OWNER.unionId,
            variables: { LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture-platform-user-token' },
            expiresAt: Date.now() + 60_000, grantedScopes: ['im:message.send_as_user'],
          },
        })),
        post,
      },
    })).resolves.toEqual({ messageId: 'om_native_platform_reminder' });
    expect(post).toHaveBeenCalledOnce();
    const [url, body] = post.mock.calls[0];
    expect(url).toContain('/open-apis/im/v1/messages/om_trigger/reply');
    expect(body.msg_type).toBe('post');
    expect(JSON.parse(body.content).zh_cn.content.at(-1)[0])
      .toMatchObject({ tag: 'md', text: '> 本条消息由AI回答' });
  });

  it.each([
    { label: 'rich-post text fallback', text: `/ai ${'x'.repeat(31_000)}` },
    { label: 'legacy text', text: '/ai short answer', replyFormat: 'legacy' as const },
  ])('blocks $label before POST when native echo evidence cannot persist', async testCase => {
    const note = vi.spyOn(stateStore, 'notePersonalSubstituteOwnerOutbound')
      .mockImplementation(() => { throw new Error('fixture storage failure'); });
    const post = vi.fn();
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    await expect(sendSubstituteOwnerFinal({
      bot,
      global: {
        ...globalConfig,
        personalSubstitute: { ...globalConfig.personalSubstitute, transport: 'platform' as const, nativeP2pEnabled: false },
      },
      sessionId: 'sess_native', chatId: 'oc_direct',
      target: { mode: 'quote', rootMessageId: 'om_trigger' },
      text: testCase.text,
      ownerPolicy: {
        ...platformOwnerPolicy,
        ...(testCase.replyFormat ? { replyFormat: testCase.replyFormat, ownerSendSignature: '' } : {}),
      },
      clientRequestId: `native-platform-echo-${testCase.label}`,
      effectHooks,
      platform: {
        requestGrant: vi.fn(async () => ({
          ok: true as const,
          value: {
            tool: 'lark-cli' as const, unionId: OWNER.unionId,
            variables: { LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture-platform-user-token' },
            expiresAt: Date.now() + 60_000, grantedScopes: ['im:message.send_as_user'],
          },
        })),
        post,
      },
    })).rejects.toMatchObject({ code: 'echo_evidence_unavailable', uncertain: false });
    expect(note.mock.calls[0][2]).toBe('text');
    expect(post).not.toHaveBeenCalled();
    expect(effectHooks.beforeProviderEffect).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestStarted).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledOnce();
  });

  it('fails closed without a private-Bot or Bot-identity fallback when platform send_as_user is unavailable', async () => {
    const platformPost = vi.fn();
    const privatePost = vi.fn();
    await expect(sendSubstituteOwnerFinal({
      bot,
      global: {
        ...globalConfig,
        personalSubstitute: { ...globalConfig.personalSubstitute, transport: 'platform' as const, nativeP2pEnabled: false },
      },
      sessionId: 'sess_native', chatId: 'oc_direct',
      target: { mode: 'quote', rootMessageId: 'om_trigger' },
      text: 'must not fall back', ownerPolicy: platformOwnerPolicy,
      clientRequestId: 'native-platform-unauthorized',
      privateBot: readReactOnlyDeps(privatePost),
      platform: {
        requestGrant: vi.fn(async () => ({ ok: false as const, reason: 'not_authorized' as const })),
        post: platformPost,
      },
    })).rejects.toMatchObject({ code: 'owner_not_authorized' });
    expect(platformPost).not.toHaveBeenCalled();
    expect(privatePost).not.toHaveBeenCalled();
  });
});
