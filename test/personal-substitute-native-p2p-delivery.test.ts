import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  sendSubstituteOwnerFinal,
} from '../src/core/substitute-owner-reply.js';
import {
  deletePrivateBotP2pReaction,
  startPrivateBotP2pReaction,
  streamingCardDisabledFor,
} from '../src/core/turn-reaction-receipt.js';
import { registerBot } from '../src/bot-registry.js';
import { PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';
import { isPersonalSubstituteOwnerMessage, isPersonalSubstituteOwnerOutboundEcho, notePersonalSubstituteOwnerOutbound } from '../src/services/personal-substitute-state-store.js';
import type { OwnerBotUserDeps } from '../src/core/owner-bot-user-send.js';
import type { DaemonSession } from '../src/core/types.js';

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
    // Native P2P is independent from the group/platform transport.
    transport: 'platform' as const,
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
let directory: string;
let previousDataDir: string | undefined;

beforeEach(() => {
  previousDataDir = process.env.SESSION_DATA_DIR;
  directory = mkdtempSync(join(tmpdir(), 'botmux-native-delivery-'));
  process.env.SESSION_DATA_DIR = directory;
  registerBot({ ...bot, allowedUsers: [OWNER.openId] });
});

afterEach(() => {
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

function nativeDs(): DaemonSession {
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
          substituteOwnerPolicy: ownerPolicy,
        },
      },
    },
  } as unknown as DaemonSession;
}

describe('native private-Bot P2P final delivery', () => {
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
      APP, 'native-final-request', 'post', body.content, ['oc_direct'], OWNER, expect.any(Number),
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
});
