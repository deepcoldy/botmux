import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { personalOwnerDeliveryRequestId, sendSubstituteOwnerFinal } from '../src/core/substitute-owner-reply.js';
import { config } from '../src/config.js';
import type { ImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import { OutputDeliveryJournal, type OutputProviderEffectHooks } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { isPersonalSubstituteOwnerMessage } from '../src/services/personal-substitute-state-store.js';
import { isSubstituteEnabledForChat, setSubstituteEnabledForChat } from '../src/services/substitute-chat-toggle-store.js';
import { resolveSubstituteTrigger } from '../src/im/lark/event-dispatcher.js';
import { composeEffectiveSubstituteMode } from '../src/core/personal-substitute-runtime.js';

const BOT = {
  larkAppId: 'cli_target', larkAppSecret: 'unused',
  plugins: ['generic_bridge'], substituteMode: { replyAsOwner: true },
};
const GLOBAL = {
  plugins: [],
  personalSubstitute: { enabled: true, targetBotAppId: 'cli_target', transport: 'platform' as const },
};
const POLICY = {
  personal: true as const,
  transport: 'platform' as const,
  personalOwner: { unionId: 'on_owner' },
};
const BASE = {
  bot: BOT,
  global: GLOBAL,
  sessionId: 'session-platform',
  chatId: 'oc_group',
  target: { mode: 'plain' as const, chatId: 'oc_group' },
  text: 'answer',
  clientRequestId: 'stable-platform-turn',
};

function grant() {
  return {
    ok: true as const,
    value: {
      tool: 'lark-cli' as const, unionId: 'on_owner', expiresAt: Date.now() + 60_000,
      variables: { LARKSUITE_CLI_APP_ID: 'cli_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'user-token-fixture' },
      grantedScopes: ['im:message.send_as_user'],
    },
  };
}

function platformDeps(post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_platform' } } }))) {
  return {
    requestGrant: vi.fn(async () => grant()),
    post,
    probe: vi.fn(async () => ({
      bound: true,
      endpointDeployed: true,
      sendAsUserSupported: true,
      larkUserScopesStatus: 'known' as const,
      userAuthorizedSendAsUser: true,
      readGroupAsUserSupported: true,
      readP2pAsUserSupported: true,
    })),
  };
}

function forbiddenGateway() {
  return {
    send: vi.fn(async () => ({
      ok: true, status: 200, pluginId: 'generic_bridge',
      result: { ok: true, platform: 'lark', messageId: 'om_must_not_be_used' },
    })),
  } as unknown as ImUserBridgeGateway;
}

describe('platform owner-answer dispatch through the shared final-output path', () => {
  it('registers both successful platform receipt identities in the original chat only', async () => {
    const deps = platformDeps(vi.fn(async () => ({
      status: 200, json: { code: 0, data: { message_id: '880011', open_message_id: 'om_platform_alias' } },
    })));
    await sendSubstituteOwnerFinal({ ...BASE, ownerPolicy: POLICY, platform: deps });
    for (const id of ['880011', 'om_platform_alias']) {
      expect(isPersonalSubstituteOwnerMessage(BOT.larkAppId, BASE.chatId, id)).toBe(true);
      expect(isPersonalSubstituteOwnerMessage(BOT.larkAppId, 'oc_unrelated', id)).toBe(false);
    }
  });

  it('rejects external native-group owner sends after allowExternal is revoked', async () => {
    const platform = platformDeps();
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const personal = {
      ...GLOBAL.personalSubstitute,
      allowExternal: true,
      targets: [owner],
    };
    const ownerPolicy = { ...POLICY, personalOwner: owner, personalBridge: {
      providerChatId: 'oc_ext',
      source: {
        chatType: 'group' as const,
        messageId: 'om_ext',
        nativeGroup: true as const,
        external: true as const,
        externalPrefixedRequest: true as const,
      },
    } };
    const input = {
      ...BASE,
      chatId: 'oc_ext',
      target: { mode: 'thread' as const, rootMessageId: 'om_ext' },
      global: { personalSubstitute: personal },
      ownerPolicy,
      platform,
    };
    await expect(sendSubstituteOwnerFinal({
      ...input,
      global: { personalSubstitute: { ...personal, allowExternal: false } },
    })).rejects.toMatchObject({ code: 'external_disabled' });
    expect(platform.requestGrant).not.toHaveBeenCalled();

    let revoked = false;
    platform.requestGrant.mockImplementationOnce(async () => {
      revoked = true;
      return grant();
    });
    await expect(sendSubstituteOwnerFinal({
      ...input,
      readLiveGlobal: () => ({
        personalSubstitute: { ...personal, allowExternal: revoked ? false : true },
      }),
    })).rejects.toMatchObject({ code: 'external_disabled' });
    expect(platform.post).not.toHaveBeenCalled();
  });

  it('rejects generic bridge groups without proof or with only legacy bare evidence', async () => {
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const personal = {
      ...GLOBAL.personalSubstitute,
      inboundTransport: 'plugin' as const,
      enableDm: false,
      allowExternal: false,
      triggerPrefixes: [] as string[],
      groupRequirePrefix: false,
      targets: [owner],
    };
    const platform = platformDeps();
    const variants = [
      {},
      {
        unprefixedRequest: true as const,
        reactionPluginId: 'generic_bridge',
        replyTarget: { mode: 'quote' as const, rootMessageId: 'om_legacy_1' },
      },
    ];
    for (const [index, extra] of variants.entries()) {
      const messageId = `om_legacy_${index}`;
      const source = {
        chatId: 'oc_group', chatType: 'group' as const, chatMode: 'group' as const,
        messageId, senderOpenId: 'ou_guest', internal: true as const, ...extra,
      };
      await expect(sendSubstituteOwnerFinal({
        ...BASE,
        target: { mode: 'quote' as const, rootMessageId: messageId },
        global: { personalSubstitute: personal },
        ownerPolicy: {
          ...POLICY,
          personalOwner: owner,
          personalBridge: { providerChatId: 'oc_group', source },
        },
        platform,
      })).rejects.toMatchObject({ code: 'inbound_changed' });
    }
    expect(platform.requestGrant).not.toHaveBeenCalled();
    expect(platform.post).not.toHaveBeenCalled();
  });

  it('requires native-group prefix proof before grant and POST', async () => {
    const platform = platformDeps();
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const personal = {
      ...GLOBAL.personalSubstitute,
      targets: [owner],
    };
    const source = {
      chatId: 'oc_group', chatType: 'group' as const, chatMode: 'group' as const,
      messageId: 'om_native', rootMessageId: 'om_native', senderOpenId: 'ou_guest',
      internal: true as const, nativeGroup: true as const, prefixedRequest: true as const,
    };
    const ownerPolicy = {
      ...POLICY,
      personalOwner: owner,
      personalBridge: { providerChatId: 'oc_group', source },
    };
    const input = {
      ...BASE,
      target: { mode: 'quote' as const, rootMessageId: 'om_native' },
      global: { personalSubstitute: personal },
      ownerPolicy,
      platform,
    };
    const { prefixedRequest: _proof, ...withoutProof } = source;
    await expect(sendSubstituteOwnerFinal({
      ...input,
      ownerPolicy: {
        ...ownerPolicy,
        personalBridge: { providerChatId: 'oc_group', source: withoutProof },
      },
    })).rejects.toMatchObject({ code: 'inbound_changed' });
    expect(platform.requestGrant).not.toHaveBeenCalled();
    expect(platform.post).not.toHaveBeenCalled();

    await expect(sendSubstituteOwnerFinal(input)).resolves.toMatchObject({ messageId: 'om_platform' });
    expect(platform.requestGrant).toHaveBeenCalledOnce();
    expect(platform.post).toHaveBeenCalledOnce();

    const { internal: _internal, ...externalBase } = withoutProof;
    await expect(sendSubstituteOwnerFinal({
      ...input,
      target: { mode: 'quote' as const, rootMessageId: 'om_external_native' },
      global: { personalSubstitute: { ...personal, allowExternal: true } },
      ownerPolicy: {
        ...ownerPolicy,
        personalBridge: {
          providerChatId: 'oc_group',
          source: {
            ...externalBase,
            messageId: 'om_external_native',
            rootMessageId: 'om_external_native',
            external: true,
            externalPrefixedRequest: true,
          },
        },
      },
    })).resolves.toMatchObject({ messageId: 'om_platform' });
    expect(platform.requestGrant).toHaveBeenCalledTimes(2);
    expect(platform.post).toHaveBeenCalledTimes(2);
  });

  it('recovers a confirmed pre-upgrade group receipt through both live gates without another POST', async () => {
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const personal = { ...GLOBAL.personalSubstitute, targets: [owner] };
    const global = { ...GLOBAL, personalSubstitute: personal };
    const makeSource = (messageId: string) => ({
      chatId: 'oc_group', chatType: 'group' as const, chatMode: 'group' as const,
      messageId, rootMessageId: messageId, senderOpenId: 'ou_guest',
      internal: true as const, nativeGroup: true as const,
    });
    const source = makeSource('om_legacy_confirmed');
    const target = { mode: 'quote' as const, rootMessageId: source.messageId };
    const requestId = personalOwnerDeliveryRequestId(
      BOT.larkAppId, owner.unionId, 'oc_group', source.messageId, 'final',
    );
    const mismatchSource = makeSource('om_legacy_target_mismatch');
    const mismatchRequestId = personalOwnerDeliveryRequestId(
      BOT.larkAppId, owner.unionId, 'oc_group', mismatchSource.messageId, 'final',
    );
    const journal = new OutputDeliveryJournal(config.session.dataDir, BOT.larkAppId);
    try {
      expect(journal.beginPersonalDelivery(
        requestId, 'oc_group', 'final', JSON.stringify(['quote', source.messageId]),
      )).toBe(true);
      journal.confirmPersonalDelivery(requestId, 'om_already_delivered', 'om_already_delivered_open');
      expect(journal.beginPersonalDelivery(
        mismatchRequestId, 'oc_group', 'final', JSON.stringify(['quote', 'om_different_target']),
      )).toBe(true);
      journal.confirmPersonalDelivery(mismatchRequestId, 'om_other_delivered');
    } finally {
      journal.close();
    }

    const platform = platformDeps();
    const assertCurrent = vi.fn();
    const readLiveGlobal = vi.fn(() => global);
    const input = {
      ...BASE, global, target, ownerPolicy: {
        ...POLICY, personalOwner: owner,
        personalBridge: { providerChatId: 'oc_group', openChatId: 'oc_group', source },
      }, platform, assertCurrent, readLiveGlobal,
    };
    await expect(sendSubstituteOwnerFinal(input)).resolves.toEqual({ messageId: 'om_already_delivered' });
    expect(assertCurrent).toHaveBeenCalledOnce();
    expect(readLiveGlobal).toHaveBeenCalledOnce();
    expect(platform.requestGrant).not.toHaveBeenCalled();
    expect(platform.post).not.toHaveBeenCalled();

    // The receipt exception is not a target or provider-send bypass.
    await expect(sendSubstituteOwnerFinal({
      ...input,
      target: { mode: 'quote', rootMessageId: mismatchSource.messageId },
      ownerPolicy: {
        ...input.ownerPolicy,
        personalBridge: { providerChatId: 'oc_group', openChatId: 'oc_group', source: mismatchSource },
      },
    })).rejects.toMatchObject({ code: 'reply_target_mismatch' });
    expect(platform.requestGrant).not.toHaveBeenCalled();
    expect(platform.post).not.toHaveBeenCalled();
  });

  it('settles a pre-upgrade in-flight receipt as uncertain before adopting a late old POST', async () => {
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const global = { ...GLOBAL, personalSubstitute: { ...GLOBAL.personalSubstitute, targets: [owner] } };
    const source = {
      chatId: 'oc_group', chatType: 'group' as const, chatMode: 'group' as const,
      messageId: 'om_legacy_in_flight', rootMessageId: 'om_legacy_in_flight',
      senderOpenId: 'ou_guest', internal: true as const, nativeGroup: true as const,
    };
    const requestId = personalOwnerDeliveryRequestId(
      BOT.larkAppId, owner.unionId, 'oc_group', source.messageId, 'final',
    );
    const journal = new OutputDeliveryJournal(config.session.dataDir, BOT.larkAppId);
    try {
      expect(journal.beginPersonalDelivery(
        requestId, 'oc_group', 'final', JSON.stringify(['quote', source.messageId]),
      )).toBe(true);
    } finally {
      journal.close();
    }

    const platform = platformDeps();
    const assertCurrent = vi.fn();
    const input = {
      ...BASE, global,
      target: { mode: 'quote' as const, rootMessageId: source.messageId },
      ownerPolicy: {
        ...POLICY, personalOwner: owner,
        personalBridge: { providerChatId: 'oc_group', openChatId: 'oc_group', source },
      }, platform, assertCurrent, readLiveGlobal: () => global,
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(sendSubstituteOwnerFinal(input)).rejects.toMatchObject({
        code: 'interrupted_post', uncertain: true,
      });
      const durable = new OutputDeliveryJournal(config.session.dataDir, BOT.larkAppId);
      try {
        expect(durable.personalDelivery(requestId)).toMatchObject({
          state: 'uncertain', reason: 'interrupted_post',
        });
      } finally {
        durable.close();
      }
      expect(platform.requestGrant).not.toHaveBeenCalled();
      expect(platform.post).not.toHaveBeenCalled();
    }

    // The old process may still commit its in-flight provider result. Recovery
    // adopts exactly that receipt without granting or posting in the new process.
    const late = new OutputDeliveryJournal(config.session.dataDir, BOT.larkAppId);
    try {
      late.confirmPersonalDelivery(requestId, 'om_old_post_committed');
    } finally {
      late.close();
    }
    await expect(sendSubstituteOwnerFinal(input)).resolves.toEqual({ messageId: 'om_old_post_committed' });
    expect(assertCurrent).toHaveBeenCalledOnce();
    expect(platform.requestGrant).not.toHaveBeenCalled();
    expect(platform.post).not.toHaveBeenCalled();
  });

  it('a request cancelled before it left does not bind the next one to its body', async () => {
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const global = { ...GLOBAL, personalSubstitute: { ...GLOBAL.personalSubstitute, targets: [owner] } };
    const source = {
      chatId: 'oc_group', chatType: 'group' as const, chatMode: 'group' as const, messageId: 'om_cancelled',
      senderOpenId: 'ou_guest', internal: true as const, prefixedRequest: true as const, nativeGroup: true as const,
    };
    const platform = platformDeps();
    const cancelled = new AbortController();
    const input = {
      ...BASE, global, target: { mode: 'quote' as const, rootMessageId: source.messageId }, platform,
      ownerPolicy: { ...POLICY, personalOwner: owner, personalBridge: { providerChatId: 'oc_group', openChatId: 'oc_group', source } },
    };
    const begin = OutputDeliveryJournal.prototype.beginPersonalDelivery;
    vi.spyOn(OutputDeliveryJournal.prototype, 'beginPersonalDelivery').mockImplementationOnce(function (this: OutputDeliveryJournal, ...args) {
      const claimed = begin.apply(this, args);
      cancelled.abort();
      return claimed;
    });
    await expect(sendSubstituteOwnerFinal({ ...input, signal: cancelled.signal })).rejects.toMatchObject({ code: 'steward_request_cancelled' });
    expect(platform.post).not.toHaveBeenCalled();
    await expect(sendSubstituteOwnerFinal({ ...input, text: 'revised answer' })).resolves.toEqual({ messageId: 'om_platform' });
    expect(platform.post).toHaveBeenCalledOnce();
  });

  it('revalidates an owner self chat before grant and POST, including policy revocation and receipt aliases', async () => {
    const gateway = forbiddenGateway();
    const platform = platformDeps(vi.fn(async () => ({
      status: 200, json: { code: 0, data: { message_id: '990011', open_message_id: 'om_self_receipt' } },
    })));
    const owner = { openId: 'ou_self', unionId: 'on_owner' };
    const personal = { ...GLOBAL.personalSubstitute, inboundTransport: 'auto' as const, enableDm: true,
      targets: [owner] };
    const ownerPolicy = { ...POLICY, personalOwner: owner, personalBridge: {
      providerChatId: 'oc_self', openChatId: 'oc_self',
      source: { chatType: 'p2p' as const, messageId: 'om_self', ownerSelfChat: true as const },
    } };
    const input = { ...BASE, chatId: 'oc_self', target: { mode: 'plain' as const, chatId: 'oc_self' },
      gateway, platform, ownerPolicy, global: { personalSubstitute: personal }, clientRequestId: 'self-chat-turn' };
    for (const patch of [
      { chatId: 'oc_colleague', target: { mode: 'plain' as const, chatId: 'oc_colleague' } },
      { target: { mode: 'plain' as const, chatId: 'oc_colleague' } },
      { target: { mode: 'thread' as const, rootMessageId: 'om_self' } },
    ]) await expect(sendSubstituteOwnerFinal({ ...input, ...patch })).rejects.toMatchObject({ code: 'reply_target_mismatch' });
    await expect(sendSubstituteOwnerFinal({ ...input, ownerPolicy: { ...ownerPolicy, transport: 'plugin' },
      global: { personalSubstitute: { ...personal, transport: 'plugin' } } })).rejects.toMatchObject({ code: 'transport_changed' });
    expect(platform.requestGrant).not.toHaveBeenCalled();
    for (const change of [
      { enableDm: false },
      { targets: [owner, { openId: 'ou_other', unionId: 'on_other' }] },
    ]) {
      let revoked = false;
      platform.requestGrant.mockImplementationOnce(async () => { revoked = true; return grant(); });
      await expect(sendSubstituteOwnerFinal({ ...input, readLiveGlobal: () => ({
        personalSubstitute: revoked ? { ...personal, ...change } : personal,
      }) })).rejects.toMatchObject({ code: 'targets' in change ? 'owner_identity_unavailable' : 'not_enabled' });
    }
    expect(platform.post).not.toHaveBeenCalled();
    await expect(sendSubstituteOwnerFinal(input)).resolves.toMatchObject({ messageId: '990011' });
    expect(platform.post).toHaveBeenCalledOnce();
    expect(platform.post.mock.calls[0][1]).toMatchObject({ receive_id: 'oc_self' });
    for (const id of ['990011', 'om_self_receipt']) {
      expect(isPersonalSubstituteOwnerMessage(BOT.larkAppId, 'oc_self', id)).toBe(true);
      expect(isPersonalSubstituteOwnerMessage(BOT.larkAppId, 'oc_colleague', id)).toBe(false);
    }
    expect(gateway.send).not.toHaveBeenCalled();
  });

  it('applies scene gates and verified peer evidence to groups and every enabled human DM', async () => {
    const owner = { openId: 'ou_self', unionId: 'on_owner' };
    const personal = { ...GLOBAL.personalSubstitute, inboundTransport: 'plugin' as const, enableDm: true,
      targets: [owner], allowExternal: false };
    const gateway = forbiddenGateway();
    const platform = platformDeps();
    const input = (chatId: string, chatType: 'group' | 'p2p', proof: {
      self?: boolean; guest?: boolean; internal?: true; peer?: boolean;
    } = {}) => {
      const senderOpenId = proof.guest ? 'ou_guest' : owner.openId;
      return {
        ...BASE, chatId, gateway, platform, global: { personalSubstitute: personal },
        target: chatType === 'p2p' ? { mode: 'plain' as const, chatId } : { mode: 'thread' as const, rootMessageId: 'om_root' },
        ownerPolicy: { ...POLICY, personalOwner: owner, personalBridge: { providerChatId: chatId,
          source: { chatId, chatType, messageId: 'om_inbound', rootMessageId: 'om_root', senderOpenId,
            ...(chatType === 'group' ? { prefixedRequest: true as const } : {}),
            ...(proof.self ? { ownerSelfChat: true as const } : {}),
            ...(proof.internal ? { internal: true as const } : {}),
            ...(proof.peer ? { p2pPeer: {
              chatId, peerOpenId: senderOpenId, isExternal: false as const, isOwnerSelfChat: false,
            } } : {}) } } },
      };
    };
    const colleague = input('oc_guest', 'p2p', { guest: true, internal: true, peer: true });
    const group = input('oc_group', 'group', { internal: true });
    for (const turn of [
      input('oc_guest', 'p2p', { guest: true, internal: true }),
      { ...colleague, global: { personalSubstitute: { ...personal, enableDm: false } } },
      { ...group, global: { personalSubstitute: { ...personal, enableGroup: false } } },
    ]) {
      await expect(sendSubstituteOwnerFinal(turn)).rejects.toMatchObject({ code: 'not_enabled' });
    }
    expect(platform.requestGrant).not.toHaveBeenCalled();

    let revoked = false;
    platform.requestGrant.mockImplementationOnce(async () => { revoked = true; return grant(); });
    await expect(sendSubstituteOwnerFinal({ ...colleague,
      readLiveGlobal: () => ({ personalSubstitute: revoked
        ? { ...personal, enableDm: false }
        : personal }),
    })).rejects.toMatchObject({ code: 'not_enabled' });
    expect(platform.requestGrant).toHaveBeenCalledOnce();
    expect(platform.post).not.toHaveBeenCalled();

    await sendSubstituteOwnerFinal(colleague);
    await sendSubstituteOwnerFinal(input('oc_self', 'p2p', { self: true, internal: true }));
    await sendSubstituteOwnerFinal(group);
    expect(platform.post).toHaveBeenCalledTimes(3);
    expect(platform.post.mock.calls[0][1]).toMatchObject({ receive_id: 'oc_guest' });
    expect(platform.post.mock.calls[1][1]).toMatchObject({ receive_id: 'oc_self' });
    expect(platform.post.mock.calls[2][1]).toMatchObject({ reply_in_thread: true });
    expect(gateway.send).not.toHaveBeenCalled();
  });

  it('allows a verified external human DM only while allowExternal remains current', async () => {
    const gateway = forbiddenGateway();
    const platform = platformDeps();
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const personal = { ...GLOBAL.personalSubstitute, inboundTransport: 'plugin' as const,
      enableDm: true, allowExternal: true, targets: [owner] };
    const global = { ...GLOBAL, personalSubstitute: personal };
    const source = {
      chatId: 'oc_dm', chatType: 'p2p' as const, chatMode: 'direct' as const, messageId: 'om_external',
      senderOpenId: 'ou_guest', prefixedRequest: true as const,
      p2pPeer: { chatId: 'oc_dm', peerOpenId: 'ou_guest', isExternal: true, isOwnerSelfChat: false },
      replyTarget: { mode: 'quote' as const, rootMessageId: 'om_external' },
    };
    const ownerPolicy = { ...POLICY, replyFormat: 'card' as const, personalOwner: owner,
      personalBridge: { providerChatId: 'oc_dm', source } };
    const input = { ...BASE, chatId: 'oc_dm', target: { mode: 'quote' as const, rootMessageId: 'om_external' },
      gateway, platform, global, ownerPolicy };

    await expect(sendSubstituteOwnerFinal({ ...input,
      global: { ...global, personalSubstitute: { ...personal, allowExternal: false } },
    })).rejects.toMatchObject({ code: 'not_enabled' });
    for (const patch of [
      { p2pPeer: { ...source.p2pPeer, isExternal: false } },
      { internal: true as const },
    ]) {
      await expect(sendSubstituteOwnerFinal({ ...input, ownerPolicy: { ...ownerPolicy,
        personalBridge: { providerChatId: 'oc_dm', source: { ...source, ...patch } } },
      })).rejects.toMatchObject({ code: 'not_enabled' });
    }
    expect(platform.requestGrant).not.toHaveBeenCalled();
    expect(platform.post).not.toHaveBeenCalled();

    let live = global;
    platform.requestGrant.mockImplementationOnce(async () => {
      live = { ...global, personalSubstitute: { ...personal, allowExternal: false } };
      return grant();
    });
    await expect(sendSubstituteOwnerFinal({ ...input, readLiveGlobal: () => live }))
      .rejects.toMatchObject({ code: 'not_enabled' });
    expect(platform.requestGrant).toHaveBeenCalledOnce();
    expect(platform.post).not.toHaveBeenCalled();

    await expect(sendSubstituteOwnerFinal(input)).resolves.toEqual({ messageId: 'om_platform' });
    expect(platform.post).toHaveBeenCalledOnce();
    expect(platform.post.mock.calls[0][1]).toMatchObject({ msg_type: 'interactive' });
    expect(gateway.send).not.toHaveBeenCalled();
  });

  it('checks verified bridge DM delivery and refuses a different chat or message before grant', async () => {
    const gateway = forbiddenGateway();
    const platform = platformDeps();
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const personal = { ...GLOBAL.personalSubstitute, inboundTransport: 'plugin' as const, enableDm: true, enableGroup: false,
      targets: [owner], replyMode: 'thread' as const };
    const ownerPolicy = { ...POLICY, personalOwner: owner, personalBridge: { providerChatId: 'oc_dm',
      source: {
        chatId: 'oc_dm', chatType: 'p2p' as const, chatMode: 'direct' as const, messageId: 'om_dm',
        senderOpenId: 'ou_guest', internal: true as const,
        p2pPeer: { chatId: 'oc_dm', peerOpenId: 'ou_guest', isExternal: false as const, isOwnerSelfChat: false },
        replyTarget: { mode: 'plain' as const, chatId: 'oc_dm' },
      } } };
    const input = { ...BASE, gateway, platform, ownerPolicy, global: { personalSubstitute: personal },
      chatId: 'oc_dm', target: { mode: 'plain' as const, chatId: 'oc_dm' } };
    for (const patch of [
      { chatId: 'oc_other', target: { mode: 'plain' as const, chatId: 'oc_other' } },
      { target: { mode: 'plain' as const, chatId: 'oc_other' } },
      { target: { mode: 'thread' as const, rootMessageId: 'om_other' } },
      { target: { mode: 'quote' as const, rootMessageId: 'om_other' } },
    ]) {
      await expect(sendSubstituteOwnerFinal({ ...input, ...patch })).rejects.toMatchObject({ code: 'reply_target_mismatch' });
    }
    expect(platform.requestGrant).not.toHaveBeenCalled();
    await expect(sendSubstituteOwnerFinal({ ...input, ownerPolicy: undefined }))
      .rejects.toMatchObject({ code: 'turn_policy_unavailable' });
    await expect(sendSubstituteOwnerFinal({ ...input, readLiveGlobal: () => ({
      personalSubstitute: { ...personal, targets: [{ unionId: 'on_new' }] },
    }) })).rejects.toMatchObject({ code: 'owner_identity_unavailable' });
    await expect(sendSubstituteOwnerFinal({ ...input, readLiveGlobal: () => ({
      personalSubstitute: { ...personal, inboundTransport: 'platform' },
    }) })).rejects.toMatchObject({ code: 'inbound_changed' });
    platform.requestGrant.mockImplementationOnce(async () => { personal.enableDm = false; return grant(); });
    await expect(sendSubstituteOwnerFinal(input)).rejects.toMatchObject({ code: 'not_enabled' });
    expect(platform.post).not.toHaveBeenCalled();
    personal.enableDm = true;
    try {
      platform.requestGrant.mockImplementationOnce(async () => {
        setSubstituteEnabledForChat(BOT.larkAppId, 'oc_dm', false);
        return grant();
      });
      await expect(sendSubstituteOwnerFinal(input)).rejects.toMatchObject({ code: 'not_enabled' });
      expect(platform.post).not.toHaveBeenCalled();
    } finally { setSubstituteEnabledForChat(BOT.larkAppId, 'oc_dm', true); }
    await expect(sendSubstituteOwnerFinal(input)).resolves.toMatchObject({ messageId: 'om_platform' });
    expect(platform.post).toHaveBeenCalledOnce();
    expect(gateway.send).not.toHaveBeenCalled();
  });

  it('uses only the frozen platform channel, appends the personal signature once, and persists echo evidence', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-platform-owner-reply-'));
    vi.stubEnv('SESSION_DATA_DIR', directory);
    const gateway = forbiddenGateway();
    const deps = platformDeps();
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    try {
      const result = await sendSubstituteOwnerFinal({
        ...BASE,
        target: { mode: 'thread', rootMessageId: 'om_root' },
        ownerPolicy: { ...POLICY, ownerSendSignature: undefined },
        gateway,
        platform: deps,
        effectHooks,
      });
      expect(result).toEqual({ messageId: 'om_platform' });
      expect(gateway.send).not.toHaveBeenCalled();
      expect(effectHooks.beforeProviderEffect).toHaveBeenCalledOnce();
      expect(effectHooks.providerRequestStarted).toHaveBeenCalledOnce();
      expect(effectHooks.providerRequestNotDelivered).not.toHaveBeenCalled();
      const body = deps.post.mock.calls[0][1] as { msg_type: string; content: string };
      expect(body.msg_type).toBe('post');
      expect(JSON.parse(body.content).zh_cn.content).toEqual([
        [{ tag: 'text', text: 'answer', un_escape: true }],
        [{ tag: 'md', text: '> 本条消息由AI回答' }],
      ]);
      expect(isPersonalSubstituteOwnerMessage('cli_target', 'oc_group', 'om_platform')).toBe(true);

      await sendSubstituteOwnerFinal({
        ...BASE,
        text: 'answer\n\n本条消息由AI回答',
        ownerPolicy: POLICY,
        platform: deps,
      });
      const secondBody = deps.post.mock.calls[1][1] as { content: string };
      const secondContent = JSON.parse(secondBody.content).zh_cn.content;
      expect(secondContent).toEqual([
        [{ tag: 'text', text: 'answer', un_escape: true }],
        [{ tag: 'md', text: '> 本条消息由AI回答' }],
      ]);
      expect(JSON.stringify(secondContent).split('本条消息由AI回答')).toHaveLength(2);

      await sendSubstituteOwnerFinal({
        ...BASE,
        text: 'unsigned',
        ownerPolicy: { ...POLICY, ownerSendSignature: '' },
        platform: deps,
      });
      const thirdBody = deps.post.mock.calls[2][1] as { msg_type: string; content: string };
      expect(thirdBody.msg_type).toBe('text');
      expect(JSON.parse(thirdBody.content)).toEqual({ text: 'unsigned' });
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('neutralizes model inline mentions through the real default-signed personal reply path', async () => {
    const deps = platformDeps();
    await sendSubstituteOwnerFinal({
      ...BASE,
      text: 'before <at user_id="on_target">Target</at> after\n&lt;at user_id="on_literal"&gt;literal&lt;/at&gt;',
      ownerPolicy: POLICY,
      gateway: forbiddenGateway(),
      platform: deps,
    });
    const body = deps.post.mock.calls[0][1] as { msg_type: string; content: string };
    expect(body.msg_type).toBe('post');
    expect(JSON.parse(body.content).zh_cn.content).toEqual([
      [{ tag: 'text',
        text: 'before Target after\nliteral',
        un_escape: true }],
      [{ tag: 'md', text: '> 本条消息由AI回答' }],
    ]);
  });

  it('fails closed on owner reauthorization without calling either Lark or a plugin fallback', async () => {
    const gateway = forbiddenGateway();
    const post = vi.fn();
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    await expect(sendSubstituteOwnerFinal({
      ...BASE, ownerPolicy: POLICY, gateway, effectHooks,
      platform: {
        requestGrant: vi.fn(async () => ({ ok: false as const, reason: 'not_authorized' as const, error: 'credential_reauth_required' })),
        post,
      },
    })).rejects.toMatchObject({ code: 'owner_not_authorized' });
    expect(gateway.send).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(effectHooks.beforeProviderEffect).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestStarted).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledOnce();
  });

  it('rejects a live transport flip after the grant and before the Lark request', async () => {
    let live = GLOBAL;
    const gateway = forbiddenGateway();
    const deps = platformDeps();
    deps.requestGrant.mockImplementation(async () => {
      live = { ...GLOBAL, personalSubstitute: { ...GLOBAL.personalSubstitute, transport: 'plugin' } };
      return grant();
    });
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    await expect(sendSubstituteOwnerFinal({
      ...BASE, ownerPolicy: POLICY, gateway, platform: deps, effectHooks,
      readLiveGlobal: () => live,
    })).rejects.toMatchObject({ code: 'transport_changed' });
    expect(deps.post).not.toHaveBeenCalled();
    expect(gateway.send).not.toHaveBeenCalled();
    expect(effectHooks.beforeProviderEffect).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestStarted).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledOnce();
  });

  it('does not reinterpret an old or plugin-frozen turn as platform after a config edit', async () => {
    const gateway = forbiddenGateway();
    const requestGrant = vi.fn(async () => grant());
    for (const ownerPolicy of [
      { personal: true as const },
      { personal: true as const, transport: 'plugin' as const },
    ]) {
      await expect(sendSubstituteOwnerFinal({
        ...BASE, ownerPolicy, gateway, platform: { requestGrant },
      })).rejects.toMatchObject({ code: 'transport_changed' });
    }
    expect(gateway.send).not.toHaveBeenCalled();
    expect(requestGrant).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'network', expected: 'lark_send_network' },
    { name: 'http-503', expected: 'lark_send_http_503' },
    { name: 'http-408', expected: 'lark_send_http_408' },
    { name: 'http-400-230049', expected: 'lark_send_transient_230049' },
    { name: 'body-230049', expected: 'lark_send_transient_230049' },
  ] as const)('replays an ambiguous %s attempt with the identical native uuid and body', async ({ name, expected }) => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-platform-owner-journal-'));
    const journal = new OutputDeliveryJournal(directory, 'cli_target');
    const gateway = forbiddenGateway();
    const post = vi.fn();
    if (name === 'network') {
      post.mockRejectedValueOnce(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }));
    } else if (name === 'http-503') {
      post.mockResolvedValueOnce({ status: 503, json: { code: 503 } });
    } else if (name === 'http-408') {
      post.mockResolvedValueOnce({ status: 408, json: { code: 408 } });
    } else if (name === 'http-400-230049') {
      post.mockResolvedValueOnce({ status: 400, json: { code: 230049 } });
    } else {
      post.mockResolvedValueOnce({ status: 200, json: { code: 230049 } });
    }
    post.mockResolvedValue({ status: 200, json: { code: 0, data: { message_id: 'om_platform' } } });
    const deps = platformDeps(post);
    try {
      const output = {
        type: 'final_output' as const, sessionId: 'session-platform', turnId: 'om_turn',
        lastUuid: 'owner-platform-uuid', content: 'answer',
      };
      const record = journal.accept(outputSnapshot('cli_target', output), {
        kind: 'im', context: {} as any, chatId: 'oc_group', chatType: 'group',
      });
      expect(journal.claim(record.id, 'owner')).toBe(true);
      const dispatch = (effectHooks: OutputProviderEffectHooks) => sendSubstituteOwnerFinal({
        ...BASE, ownerPolicy: POLICY, gateway, platform: deps, effectHooks,
      });
      const options = { idempotentProvider: 'lark-send-as-user' as const };
      await expect(journal.effect(record.id, 'owner', 'substitute-owner-final', dispatch, () => {}, options))
        .rejects.toMatchObject({ code: expected });
      await expect(journal.effect(record.id, 'owner', 'substitute-owner-final', dispatch, () => {}, options))
        .resolves.toEqual({ messageId: 'om_platform' });

      expect(post).toHaveBeenCalledTimes(2);
      const [firstUrl, firstBody] = post.mock.calls[0];
      const [retryUrl, retryBody] = post.mock.calls[1];
      expect(retryUrl).toBe(firstUrl);
      expect(JSON.stringify(retryBody)).toBe(JSON.stringify(firstBody));
      expect(retryBody.uuid).toMatch(/^bm1_[a-f0-9]{46}$/);
      expect(journal.hasDeliveredOwnerMessage('oc_group', 'om_platform')).toBe(true);
      // A later recovery replays only the durable receipt, never a third POST.
      await expect(journal.effect(record.id, 'owner', 'substitute-owner-final', dispatch, () => {}, options))
        .resolves.toEqual({ messageId: 'om_platform' });
      expect(post).toHaveBeenCalledTimes(2);
      expect(gateway.send).not.toHaveBeenCalled();
    } finally {
      journal.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

it('revalidates the group scene policy during grant', async () => {
  const deps = platformDeps();
  const personal = { ...GLOBAL.personalSubstitute, targets: [{ openId: 'ou_owner' }] };
  const global = { ...GLOBAL, personalSubstitute: personal };
  let live = global;
  deps.requestGrant.mockImplementation(async () => {
    live = { ...global, personalSubstitute: { ...personal, enableGroup: false } };
    return grant();
  });
  await expect(sendSubstituteOwnerFinal({
    ...BASE, global, platform: deps, readLiveGlobal: () => live,
    ownerPolicy: { ...POLICY, personalOwner: { ...POLICY.personalOwner, openId: 'ou_owner' } },
  })).rejects.toMatchObject({ code: 'not_enabled' });
  expect(deps.requestGrant).toHaveBeenCalledOnce();
  expect(deps.post).not.toHaveBeenCalled();
});

it('revokes a platform owner answer when per-chat substitute is disabled during grant', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'botmux-owner-chat-toggle-'));
  vi.stubEnv('SESSION_DATA_DIR', directory);
  const deps = platformDeps();
  const personal = { ...GLOBAL.personalSubstitute, targets: [{ openId: 'ou_owner' }] };
  const global = { ...GLOBAL, personalSubstitute: personal };
  expect(isSubstituteEnabledForChat('cli_target', 'oc_group')).toBe(true);
  deps.requestGrant.mockImplementation(async () => {
    setSubstituteEnabledForChat('cli_target', 'oc_group', false);
    return grant();
  });
  try {
    await expect(sendSubstituteOwnerFinal({
      ...BASE, global, platform: deps, readLiveGlobal: () => global,
      ownerPolicy: { ...POLICY, personalOwner: { ...POLICY.personalOwner, openId: 'ou_owner' } },
    })).rejects.toMatchObject({ code: 'not_enabled' });
    expect(deps.requestGrant).toHaveBeenCalledOnce();
    expect(deps.post).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('accepts bridge aliases in final scope and persists pre-receipt outbound echo evidence', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'botmux-owner-outbound-'));
  vi.stubEnv('SESSION_DATA_DIR', directory);
  let resolvePost!: (value: { status: number; json: unknown }) => void;
  const post = vi.fn(() => new Promise<{ status: number; json: unknown }>(resolve => { resolvePost = resolve; }));
  const deps = platformDeps(post);
  const personal = {
    ...GLOBAL.personalSubstitute,
    targets: [{ openId: 'ou_owner' }],
  };
  const global = { ...GLOBAL, personalSubstitute: personal };
  const ownerPolicy = {
    ...POLICY, personalOwner: { ...POLICY.personalOwner, openId: 'ou_owner' },
    personalBridge: { providerChatId: 'oc_provider', openChatId: 'oc_open' },
  };
  try {
    const pending = sendSubstituteOwnerFinal({ ...BASE, global, ownerPolicy, platform: deps });
    await vi.waitFor(() => expect(deps.post).toHaveBeenCalledOnce());
    expect(deps.requestGrant).toHaveBeenCalledOnce();
    const body = deps.post.mock.calls[0][1];
    const { isPersonalSubstituteOwnerOutboundEcho } = await import('../src/services/personal-substitute-state-store.js');
    const eventAt = String(Date.now());
    const sender = { sender_type: 'user', sender_id: { open_id: 'ou_owner' } };
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_target', {
      message_type: 'post', chat_id: 'oc_provider', content: body.content, create_time: eventAt,
    }, sender)).toBe(true);
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_target', {
      message_type: 'post', chat_id: 'oc_other', content: body.content, create_time: eventAt,
    }, sender)).toBe(false);
    resolvePost({ status: 200, json: { code: 0, data: { message_id: 'om_platform' } } });
    await expect(pending).resolves.toEqual({ messageId: 'om_platform' });
    // Once durable message-ID evidence exists, the body fence must not suppress
    // a later hand-written post that happens to have identical content.
    expect(isPersonalSubstituteOwnerOutboundEcho('cli_target', {
      message_type: 'post', chat_id: 'oc_provider', content: body.content, create_time: eventAt,
    }, sender)).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([400, 401, 503])(
  'retains pre-POST evidence after a provider-attempted HTTP %i outcome', async status => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-owner-outbound-settle-'));
    vi.stubEnv('SESSION_DATA_DIR', directory);
    const deps = platformDeps(vi.fn(async () => ({ status, json: { code: status } })));
    try {
      await expect(sendSubstituteOwnerFinal({ ...BASE, platform: deps, ownerPolicy: POLICY }))
        .rejects.toMatchObject({ code: `lark_send_http_${status}` });
      const body = deps.post.mock.calls[0][1] as { content: string };
      const { isPersonalSubstituteOwnerOutboundEcho } = await import('../src/services/personal-substitute-state-store.js');
      expect(isPersonalSubstituteOwnerOutboundEcho('cli_target', {
        message_type: 'post', chat_id: 'oc_group', content: body.content, create_time: String(Date.now()),
      }, { sender_type: 'user', sender_id: { union_id: 'on_owner' } })).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it('rejects a per-chat-disabled bridge alias without POST', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'botmux-owner-alias-revoke-'));
  vi.stubEnv('SESSION_DATA_DIR', directory);
  const deps = platformDeps();
  const personal = {
    ...GLOBAL.personalSubstitute,
    targets: [{ openId: 'ou_owner' }],
  };
  setSubstituteEnabledForChat('cli_target', 'oc_provider', false);
  const global = { ...GLOBAL, personalSubstitute: personal };
  const ownerPolicy = {
    ...POLICY, personalOwner: { ...POLICY.personalOwner, openId: 'ou_owner' },
    personalBridge: { providerChatId: 'oc_provider', openChatId: 'oc_open' },
  };
  try {
    await expect(sendSubstituteOwnerFinal({ ...BASE, global, ownerPolicy, platform: deps }))
      .rejects.toMatchObject({ code: 'not_enabled' });
    expect(deps.requestGrant).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('rechecks all-internal owner scope before sending', async () => {
  const personal = { ...GLOBAL.personalSubstitute, targets: [{ openId: 'ou_owner', unionId: 'on_owner' }], ownerBangChats: ['all-internal'],
    allowExternal: false, readOnlyTools: true };
  const global = { ...GLOBAL, personalSubstitute: personal };
  const ownerPolicy = { ...POLICY, ownerBang: true as const, personalOwner: { ...POLICY.personalOwner, openId: 'ou_owner' } };
  const deps = platformDeps();
  await expect(sendSubstituteOwnerFinal({ ...BASE, global, platform: deps, ownerPolicy }))
    .resolves.toMatchObject({ messageId: 'om_platform' });
  let live = global;
  deps.requestGrant.mockImplementation(async () => {
    live = { ...global, personalSubstitute: { ...personal, allowExternal: true } };
    return grant();
  });
  await expect(sendSubstituteOwnerFinal({ ...BASE, global, platform: deps, ownerPolicy, readLiveGlobal: () => live }))
    .rejects.toMatchObject({ code: 'not_enabled' });
  expect(deps.post).toHaveBeenCalledOnce();
});

it.each([
  ['union alias after open_id alias', [
    { openId: 'ou_owner' },
    { openId: 'ou_owner', unionId: 'on_owner' },
  ]],
  ['union alias before open_id alias', [
    { openId: 'ou_owner', unionId: 'on_owner' },
    { openId: 'ou_owner' },
  ]],
])('sends an owner bang using the merged canonical union id (%s)', async (_label, targets) => {
  const personal = {
    ...GLOBAL.personalSubstitute,
    targets,
    ownerBangChats: ['all-internal'],
    allowExternal: false,
    readOnlyTools: true,
  };
  const mode = composeEffectiveSubstituteMode('cli_target', undefined, personal as any);
  const message = {
    message_id: 'om_owner_bang_alias',
    chat_id: 'oc_group',
    chat_type: 'group',
    message_type: 'text',
    content: JSON.stringify({ text: '!hello' }),
    create_time: '1767100800000',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
  };
  const trigger = resolveSubstituteTrigger('cli_target', message as any, mode as any, message.sender);
  expect(trigger?.personalEvidence?.ownerBang).toBe(true);
  expect(trigger?.ownerPolicy?.personalOwner).toMatchObject({
    openId: 'ou_owner',
    unionId: 'on_owner',
  });

  const ownerPolicy = { ...trigger!.ownerPolicy!, ownerBang: true };
  const deps = platformDeps();
  await expect(sendSubstituteOwnerFinal({
    ...BASE,
    global: { ...GLOBAL, personalSubstitute: personal },
    ownerPolicy: ownerPolicy as any,
    platform: deps,
  })).resolves.toMatchObject({ messageId: 'om_platform' });
  expect(deps.post).toHaveBeenCalledOnce();
});

it('keeps an owner-bang send when aliases are reordered during grant', async () => {
  const initialTargets = [
    { openId: 'ou_owner' },
    { openId: 'ou_owner', unionId: 'on_owner' },
  ];
  const personal = {
    ...GLOBAL.personalSubstitute,
    targets: initialTargets,
    ownerBangChats: ['all-internal'],
    allowExternal: false,
    readOnlyTools: true,
  };
  let live = { ...GLOBAL, personalSubstitute: personal };
  const deps = platformDeps();
  deps.requestGrant.mockImplementationOnce(async () => {
    live = {
      ...live,
      personalSubstitute: {
        ...personal,
        targets: [
          { openId: 'ou_owner', unionId: 'on_owner' },
          { openId: 'ou_owner' },
        ],
      },
    };
    return grant();
  });
  await expect(sendSubstituteOwnerFinal({
    ...BASE,
    global: live,
    readLiveGlobal: () => live,
    platform: deps,
    ownerPolicy: {
      ...POLICY,
      ownerBang: true,
      personalOwner: { openId: 'ou_owner', unionId: 'on_owner' },
    },
  })).resolves.toMatchObject({ messageId: 'om_platform' });
  expect(deps.post).toHaveBeenCalledOnce();
});

it.each(['chat-toggle', 'owner-change'] as const)('blocks a pending owner command on %s during the grant', async change => {
  const owner = { openId: 'ou_owner', unionId: 'on_owner' };
  const personal = { ...GLOBAL.personalSubstitute, targets: [owner], ownerBangChats: ['all-internal'],
    allowExternal: false, readOnlyTools: true };
  let live = { ...GLOBAL, personalSubstitute: personal };
  const deps = platformDeps();
  deps.requestGrant.mockImplementation(async () => {
    if (change === 'chat-toggle') setSubstituteEnabledForChat(BOT.larkAppId, BASE.chatId, false);
    else live = { ...live, personalSubstitute: { ...personal, targets: [{ ...owner, unionId: 'on_new' }] } };
    return grant();
  });
  try {
    await expect(sendSubstituteOwnerFinal({
      ...BASE, global: live, platform: deps, readLiveGlobal: () => live,
      ownerPolicy: { ...POLICY, personalOwner: owner, ownerBang: true },
    })).rejects.toMatchObject({ code: 'not_enabled' });
    expect(deps.requestGrant).toHaveBeenCalledOnce();
    expect(deps.post).not.toHaveBeenCalled();
  } finally {
    setSubstituteEnabledForChat(BOT.larkAppId, BASE.chatId, true);
  }
});
