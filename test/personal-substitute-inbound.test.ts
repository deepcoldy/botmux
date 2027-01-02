import { describe, expect, it, vi } from 'vitest';
import {
  admitPersonalSubstituteInboundMessage,
  buildPersonalBridgeWorkflowPrompt,
  createPersonalSubstituteInboundDelivery,
  PersonalSubstituteInboundPoller,
  PersonalSubstituteMessageDedupLedger,
  personalSubstituteInboundLarkEvent,
  stripLeadingMentionNames,
} from '../src/core/personal-substitute-inbound.js';
import { composeEffectiveSubstituteMode, evaluatePersonalSubstituteGate, type EffectivePersonalSubstituteMode } from '../src/core/personal-substitute-runtime.js';
import { normalizePersonalSubstituteConfig } from '../src/core/personal-substitute-config.js';
import type { PersonalSubstituteGlobalConfig } from '../src/core/personal-substitute-config.js';
import { inboundPolicy, personalSubstituteInboundRoute, PlatformReadInboundSource, PluginInboundSource } from '../src/core/personal-substitute-inbound-source.js';
import {
  parseImUserBridgeInboundMessage,
  parseImUserBridgeInboundPollRequest,
  PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH,
} from '../src/core/plugins/im-user-bridge/protocol.js';
import type { ImUserBridgeInboundMessage } from '../src/core/plugins/im-user-bridge/protocol.js';
import type { ImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import { parseEventMessage } from '../src/im/lark/message-parser.js';
import { classifySlash } from '../src/core/command-router.js';
import { parseWorkflowGrillTrigger } from '../src/im/lark/workflow-slash-command.js';
import {
  commitPersonalSubstituteOwnerOutbound,
  notePersonalSubstituteOwnerOutbound,
} from '../src/services/personal-substitute-state-store.js';
import { buildOwnerMarkdownPostPayload } from '../src/core/owner-send-markdown-post.js';

const NOW = Date.parse('2026-12-20T08:00:00.000Z');
const legacy = {
  enabled: true,
  targets: [{ userId: 'owner-user', openId: 'ou_owner', name: '本人' }],
  replyAsOwner: true,
  readOnlyTools: true,
};

function mode(patch: Partial<PersonalSubstituteGlobalConfig> = {}): EffectivePersonalSubstituteMode {
  const bot = patch.effectiveGuestToolPolicy
    ? { larkAppId: 'cli_target', guestToolPolicy: patch.effectiveGuestToolPolicy }
    : undefined;
  return composeEffectiveSubstituteMode('cli_target', legacy, {
    enabled: true, targetBotAppId: 'cli_target', triggerPrefixes: ['/botmux'], ...patch,
  }, bot) as EffectivePersonalSubstituteMode;
}

function message(patch: Partial<ImUserBridgeInboundMessage> = {}): ImUserBridgeInboundMessage {
  return {
    eventId: 'event-1', providerMessageId: '80001', openMessageId: 'om_trigger',
    chatId: 'oc_group', providerChatId: '70001', openChatId: 'oc_group',
    chatType: 'group', chatMode: 'group', chatName: '无 Bot 示例群', isExternal: false,
    sender: { userId: 'colleague-user', openId: 'ou_colleague', name: '同事', senderType: 'user', isSelf: false },
    mentions: [{ userId: 'owner-user', openId: 'ou_owner', name: '本人', isSelf: true }],
    text: '@本人 /botmux hi', hasAttachments: false, createdAtMs: NOW,
    ...patch,
  };
}

function admit(msg: ImUserBridgeInboundMessage, modePatch: Partial<PersonalSubstituteGlobalConfig> = {}, deps: any = {}) {
  const { nativeP2p, nativeGroup, ...admissionDeps } = deps;
  return admitPersonalSubstituteInboundMessage({
    larkAppId: 'cli_target', message: msg, mode: mode(modePatch),
    ...(nativeP2p === true ? { nativeP2p: true as const } : {}),
    ...(nativeGroup === true ? { nativeGroup: true as const } : {}),
    deps: {
      dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW,
      isKnownOwnerEcho: () => false,
      ...admissionDeps,
    },
  });
}

describe('owner questions received by the unified plugin', () => {
  const policy: Partial<PersonalSubstituteGlobalConfig> = {
    transport: 'platform', inboundTransport: 'plugin', requireMention: true, triggerPrefixes: ['ask'],
  };
  const sender = { senderType: 'user', openId: 'ou_owner', isSelf: true };
  const ask = (patch: Partial<ImUserBridgeInboundMessage> = {}) =>
    message({ text: 'ask 查一下测试状态', sender, mentions: [], ...patch });

  it.each(['group', 'topic'] as const)('routes a direct %s owner question without changing its visible scope', async chatMode => {
    const handle = vi.fn();
    const inbound = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(policy),
      ownsSession: () => chatMode === 'topic', handleThreadReply: handle, handleNewTopic: handle,
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger() },
    });
    const m = ask({ chatMode, ...(chatMode === 'topic' ? { rootMessageId: 'om_root' } : {}) });
    await inbound(m);
    await inbound(m);
    expect(handle).toHaveBeenCalledOnce();
    const anchor = chatMode === 'topic' ? 'om_root' : 'oc_group';
    expect(handle.mock.calls[0][1]).toMatchObject({
      anchor, chatId: 'oc_group', runtimeRoutingAnchor: anchor + '::personal-substitute:unrestricted',
      substituteTrigger: { promptText: '查一下测试状态', sessionLane: 'unrestricted',
        personalEvidence: { targetMentioned: false, addressesSomebodyElse: false, sender } },
    });
  });

  it('pins the bridge trigger disclosure to none for colleague DM and group despite legacy prefix', async () => {
    const legacyWithPrefix = { ...legacy, disclosure: 'prefix' as const };
    const resolveMode = () => composeEffectiveSubstituteMode('cli_target', legacyWithPrefix, {
      enabled: true, targetBotAppId: 'cli_target', triggerPrefixes: ['/botmux'],
      transport: 'platform', inboundTransport: 'plugin', enableDm: true, ownerSendSignature: '',
    }) as EffectivePersonalSubstituteMode;
    const handle = vi.fn();
    const inbound = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode,
      ownsSession: () => false, handleNewTopic: handle, handleThreadReply: handle,
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger() },
    });

    const dm = message({
      eventId: 'dm-disclosure', providerMessageId: '80010', openMessageId: 'om_dm_disclosure',
      chatId: 'oc_dm', providerChatId: 'oc_dm', openChatId: 'oc_dm',
      chatType: 'p2p', chatMode: 'direct', mentions: [], text: '/botmux hello',
      sender: { openId: 'ou_guest', senderType: 'user', isSelf: false },
      p2pPeer: { chatId: 'oc_dm', peerOpenId: 'ou_guest', isOwnerSelfChat: false, isExternal: false },
    });
    await inbound(dm, { nativeP2p: true, self: { openId: 'ou_owner' } });
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle.mock.calls[0][1]).toMatchObject({
      substituteTrigger: expect.objectContaining({
        disclosure: 'none',
        personalSubstitute: true,
        ownerPolicy: expect.objectContaining({ personal: true, ownerSendSignature: '' }),
      }),
    });

    const group = message({
      eventId: 'group-disclosure', providerMessageId: '80011', openMessageId: 'om_group_disclosure',
    });
    await inbound(group, { pluginId: 'bridge', self: { openId: 'ou_owner' } });
    expect(handle).toHaveBeenCalledTimes(2);
    expect(handle.mock.calls[1][1]).toMatchObject({
      substituteTrigger: expect.objectContaining({
        disclosure: 'none',
        personalSubstitute: true,
        ownerPolicy: expect.objectContaining({ personal: true, ownerSendSignature: '' }),
      }),
    });
  });

  it.each(['ask', 'ask   ', 'asking 查', 'ask:查', 'ask123 查', '今天聊聊 ask 怎么配', '好的'])(
    'does not use quoted text or relax the complete token requirement for "%s"', text => {
      expect(admit(ask({ text, parentMessageId: 'om_ask_parent', rootMessageId: 'om_root' }), policy).ok).toBe(false);
    });

  it('binds the exception to a verified, internal, non-forwarded owner', () => {
    for (const patch of [
      { forwarded: true }, { isExternal: true }, { isExternal: undefined },
      { sender: { ...sender, openId: 'ou_other', userId: 'owner-user' } },
      { sender: { ...sender, senderType: 'app' } }, { sender: { ...sender, openId: undefined } },
      { text: '@Other ask 查', mentions: [{ openId: 'ou_other', name: 'Other', isSelf: false }] },
    ]) expect(admit(ask(patch), policy).ok).toBe(false);
    for (const patch of [
      { enableGroup: false }, { triggerPrefixes: [] },
      { targets: [...legacy.targets, { openId: 'ou_other' }] },
    ]) expect(admit(ask(), { ...policy, ...patch }).ok).toBe(false);
    for (const patch of [{ allowExternal: true }, { transport: 'plugin' as const }]) {
      expect(admit(ask(), { ...policy, ...patch })).toMatchObject({ ok: true, promptText: '查一下测试状态' });
    }
    expect(admit(ask({ isExternal: true }), { ...policy, allowExternal: true })).toMatchObject({ ok: true, readOnly: true });
    expect(admit(ask({ isExternal: true }), { ...policy, transport: 'plugin' })).toMatchObject({ ok: false, reason: 'external_blocked' });
    expect(admit(ask({ text: '  AsK\n 查 ' }), { ...policy, inboundTransport: 'auto' }))
      .toMatchObject({ ok: true, promptText: '查', readOnly: false });
  });

  it.each([
    { label: 'internal plugin transport', transport: 'plugin' as const, isExternal: false },
    { label: 'authorized external platform transport', transport: 'platform' as const, isExternal: true },
  ])('freezes group prefix proof for $label', async ({ transport, isExternal }) => {
    const current = mode({
      transport, inboundTransport: 'plugin', requireMention: false,
      allowExternal: isExternal, triggerPrefixes: ['ask'],
    });
    const handle = vi.fn();
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => current, ownsSession: () => false,
      handleNewTopic: handle, handleThreadReply: handle,
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW },
    });
    await delivery(message({
      sender: { openId: 'ou_guest', senderType: 'user', isSelf: false },
      mentions: [], text: 'ask question', isExternal,
    }), { pluginId: 'reader', self: { openId: 'ou_owner' } });
    expect(handle).toHaveBeenCalledOnce();
    const bridge = handle.mock.calls[0][1].substituteTrigger.personalEvidence.bridge;
    expect(bridge.prefixedRequest).toBe(true);
    expect(bridge.unprefixedRequest).toBeUndefined();
    expect(bridge.externalPrefixedRequest).toBe(isExternal ? true : undefined);
  });

  it.each([{ forwarded: true }, { hasAttachments: true }])(
    'rejects non-authored plugin group input before delivery: %o', async patch => {
      const current = mode({
        transport: 'plugin', inboundTransport: 'plugin', requireMention: false,
        groupRequirePrefix: false, triggerPrefixes: ['ask'],
      });
      const handle = vi.fn();
      const delivery = createPersonalSubstituteInboundDelivery({
        larkAppId: 'cli_target', resolveMode: () => current, ownsSession: () => false,
        handleNewTopic: handle, handleThreadReply: handle,
        admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW },
      });
      await delivery(message({
        sender: { openId: 'ou_guest', senderType: 'user', isSelf: false },
        mentions: [], text: 'ask question', isExternal: false, ...patch,
      }), { pluginId: 'reader', self: { openId: 'ou_owner' } });
      expect(handle).not.toHaveBeenCalled();
    },
  );

  it.each(['group', 'topic'] as const)('admits an unlisted internal %s only for an owner or a genuine mentioned question', chatMode => {
    const discovered = { ...policy, allowExternal: false, enableDm: true };
    const chat = { chatId: 'oc_new', providerChatId: 'oc_new', openChatId: 'oc_new', chatMode, rootMessageId: 'om_root' };
    const guest = { ...chat, sender: { ...sender, openId: 'ou_guest', isSelf: false },
      text: '@本人 ask 查询', mentions: [{ name: '本人', openId: sender.openId, isSelf: true }] };
    expect(admit(ask(chat), discovered)).toMatchObject({ ok: true, promptText: '查一下测试状态', readOnly: false });
    expect(admit(ask(guest), discovered)).toMatchObject({ ok: true, promptText: '查询', readOnly: true });
    expect(admit(ask(guest), { ...discovered, readOnlyTools: false }))
      .toMatchObject({ ok: true, readOnly: true });
    expect(admit(ask(guest), { ...discovered, enableDm: false, readOnlyTools: false }).ok).toBe(false);
    for (const patch of [{ isExternal: true }, { isExternal: undefined }, { forwarded: true }, { hasAttachments: true },
      { chatMode: 'direct' as const }, { sender: { ...sender, senderType: 'bot' } }]) {
      expect(admit(ask({ ...chat, ...patch }), discovered).ok).toBe(false);
      expect(admit(ask({ ...guest, ...patch }), discovered).ok).toBe(false);
    }
    for (const text of ['ask', 'ask  ', 'asking 查', 'ask:查', '备忘', 'ask 本条消息由AI回答']) {
      expect(admit(ask({ ...chat, text }), discovered).ok).toBe(false);
    }
    const relaxed = { ...discovered, requireMention: false, groupRequirePrefix: false, trustedSenderOpenIds: ['ou_guest'] };
    for (const patch of [{ mentions: [] }, { mentions: [{ name: '本人', openId: 'ou_other', isSelf: true }] },
      { text: 'ask 查' }, { text: '@本人 ask' }, { text: '@本人 asking 查询' },
      { text: 'ask 查', mentions: [], sender: { ...sender, openId: 'ou_forged' } }]) {
      expect(admit(ask({ ...guest, ...patch }), relaxed).ok).toBe(false);
    }
    expect(admit(ask(chat), discovered, { isKnownOwnerEcho: () => true })).toMatchObject({ ok: false, reason: 'outbound_echo' });
  });

  it('keeps a dual Bot-and-owner hand-off independent of mention order without relaxing ordinary groups', () => {
    const discovered = { ...policy, allowExternal: false };
    const bot = { openId: 'ou_bot', name: 'BotA', isSelf: false };
    const owner = { openId: 'ou_owner', name: '本人', isSelf: true };
    const colleague = { senderType: 'user' as const, openId: 'ou_guest', isSelf: false };
    for (const text of ['@BotA @本人 ask 查询', '@本人 @BotA ask 查询']) {
      expect(admit(message({ text, sender: colleague, mentions: [bot, owner] }), discovered,
        { isDirectBotMention: () => true })).toMatchObject({ ok: true, promptText: '查询' });
    }
    expect(admit(message({ text: '@BotA @本人 ask 查询', sender: colleague, mentions: [bot, owner] }), discovered,
      { isDirectBotMention: () => false })).toMatchObject({ ok: false, reason: 'mention_required' });
    expect(admit(message({ text: '@BotA ask 查询', sender: colleague, mentions: [bot] }), discovered,
      { isDirectBotMention: () => true })).toMatchObject({ ok: false, reason: 'ordinary_bot_mention' });
  });

  it('retains the mention and read-only policy for a colleague, including a false isSelf claim', () => {
    const other = { ...sender, openId: 'ou_guest' };
    for (const isSelf of [false, true]) {
      const colleague = { ...other, isSelf };
      expect(admit(ask({ sender: colleague }), policy)).toMatchObject({ ok: false, reason: 'mention_required' });
      expect(admit(message({ text: '@本人 ask 查询', sender: colleague }), policy))
        .toMatchObject({ ok: true, promptText: '查询', readOnly: true });
      expect(admit(message({ text: '@本人 ask 查询', sender: colleague }),
        { ...policy, enableDm: false, readOnlyTools: false }))
        .toMatchObject({ ok: false, reason: 'disabled' });
    }
  });

  it.each(['platform', 'plugin'] as const)('leaves the owner\'s direct question to the Bot with the Bot (sending through %s)', transport => {
    const dedup = new PersonalSubstituteMessageDedupLedger();
    const toBot = ask({ text: 'ask 查询 @BotA', mentions: [{ openId: 'ou_bot', name: 'BotA', isSelf: false }] });
    expect(admit(toBot, { ...policy, transport }, { dedup, isDirectBotMention: () => true }))
      .toMatchObject({ ok: false, reason: 'ordinary_bot_mention' });
    expect(dedup.claimOrdinaryWithLease({
      larkAppId: 'cli_target', source: 'bot-ws', chatId: 'oc_group', senderId: 'ou_owner',
      text: toBot.text, createdAtMs: NOW, messageIds: [toBot.openMessageId],
    }, NOW).claimed).toBe(true);
  });

  it('never takes what the owner says to somebody else, even when the plugin dropped the name', () => {
    const other = { openId: 'ou_other', name: '同事', isSelf: false };
    const self = { openId: 'ou_owner', name: '本人', isSelf: true };
    const unnamed = { openId: 'ou_other', isSelf: false };
    const everyone = { key: '@_all', name: '所有人', isSelf: false };
    const post = (...nodes: unknown[]) => JSON.stringify({ title: '', content: [nodes] });
    const question = { tag: 'text', text: 'ask 查询' };
    for (const requireMention of [true, false]) {
      const settings = { ...policy, transport: 'plugin' as const, inboundTransport: undefined, requireMention };
      for (const patch of [
        { text: '@同事 ask 查询', mentions: [other] },
        { text: '@同事 @本人 ask 查询', mentions: [other, self] },
        // Two different people with the same display name must not collapse into one.
        { text: '@Sam @Sam ask 查询', mentions: [
          { ...other, name: 'Sam' }, { ...self, name: 'Sam' },
        ] },
        { text: '@同事@本人 ask 查询', mentions: [other, self] },
        { text: '@本人 王 ask 查询 @本人', mentions: [{ ...other, name: '本人 王' }, self] },
        // A short other name is not "located" inside the owner's longer name.
        { text: '@Ann Lee ask 查询', mentions: [{ ...other, name: 'Ann' }, { ...self, name: 'Ann Lee' }] },
        { text: '@所有人 ask 查询', mentions: [everyone] },
        { text: '@所有人 @同事 @本人 ask 查询', mentions: [everyone, other, self] },
        { mentions: [unnamed] },
        // The name is known, but not where it was.
        { mentions: [other] },
        { mentions: [unnamed], postContent: post({ tag: 'at', user_id: 'ou_other' }, question) },
        // An old plugin may omit raw post evidence; an unlocated other still fails closed.
        { text: '@本人 ask 查询', mentions: [unnamed, self] },
        // An unnamed first node is still the addressee; a later owner must not excuse it.
        { text: '@本人 ask 查询', mentions: [unnamed, self], postContent: post(
          { tag: 'at', user_id: 'ou_other' },
          { tag: 'at', user_id: 'ou_owner', user_name: '本人' }, question,
        ) },
      ]) {
        const dedup = new PersonalSubstituteMessageDedupLedger();
        expect(admit(ask(patch), settings, { dedup })).toMatchObject({ ok: false, reason: 'mention_required' });
        // Another reader may know whom it addresses.
        expect(admit(ask(), settings, { dedup })).toMatchObject({ ok: true });
      }
      for (const patch of [
        { text: '@本人 @同事 ask 查询', mentions: [other, self] },
        // Raw post keys disambiguate equal names: the owner is genuinely first here.
        { text: '@Sam @Sam ask 查询', mentions: [
          { ...other, name: 'Sam', key: '@_other' }, { ...self, name: 'Sam', key: '@_self' },
        ], postContent: post(
          { tag: 'at', user_id: '@_self', user_name: 'Sam' },
          { tag: 'at', user_id: '@_other', user_name: 'Sam' }, question,
        ) },
        { text: '@所有人 @本人 ask 查询', mentions: [everyone, self] },
        // A broadcast token remains known even if the bridge omits its mention row.
        { text: '@所有人 @本人 ask 查询', mentions: [self] },
        { text: '@_all @本人 ask 查询', mentions: [self] },
        { text: 'ask 查询 @同事', mentions: [other] },
        { text: 'ask 查询 @_user_1', mentions: [{ ...unnamed, key: '@_user_1' }] },
        { text: 'ask 查询 @同事', mentions: [unnamed] },
        { text: 'ask 查询', mentions: [unnamed], postContent: post(question, { tag: 'at', user_id: 'ou_other' }) },
        { text: 'ask 查询', mentions: [{ openId: 'ou_owner', isSelf: true }], postContent: post({ tag: 'at', user_id: 'ou_owner' }, question) },
      ]) expect(admit(ask(patch), settings), JSON.stringify(patch)).toMatchObject({ ok: true });
      const toBoth = { text: '@BotA @本人 ask 查询', mentions: [{ openId: 'ou_bot', name: 'BotA', isSelf: false }, self] };
      expect(admit(ask(toBoth), settings, { isDirectBotMention: m => m.mentions.some(mention => mention.openId === 'ou_bot') }))
        .toMatchObject({ ok: true, promptText: '查询' });
    }
  });

  it('keeps raw post evidence when the owner is authenticated by openId rather than isSelf', () => {
    const other = { openId: 'ou_other', isSelf: false };
    const self = { openId: 'ou_owner', name: '本人', isSelf: true };
    const raw = ask({
      sender: { ...sender, isSelf: false }, text: '@本人 ask 查询', mentions: [other, self],
      postContent: JSON.stringify({ title: '', content: [[
        { tag: 'at', user_id: 'ou_other' },
        { tag: 'at', user_id: 'ou_owner', user_name: '本人' },
        { tag: 'text', text: 'ask 查询' },
      ]] }),
    });
    const parsed = parseImUserBridgeInboundMessage(raw);
    expect(parsed.postContent).toBe(raw.postContent);
    expect(admit(parsed, { ...policy, transport: 'plugin' as const, inboundTransport: undefined }))
      .toMatchObject({ ok: false, reason: 'mention_required' });
  });

  it('leaves a question with an attachment to a reader that supports one, but keeps a forwarded one', () => {
    const settings = { ...policy, transport: 'plugin' as const, inboundTransport: undefined };
    const claimed = (patch: Partial<ImUserBridgeInboundMessage>) => {
      const dedup = new PersonalSubstituteMessageDedupLedger();
      expect(admit(ask(patch), settings, { dedup })).toMatchObject({ ok: false, reason: 'chat_not_allowed' });
      return dedup.claimWithLease({
        larkAppId: 'cli_target', source: 'bot-ws', chatId: 'oc_group', senderId: 'ou_owner',
        text: ask().text, createdAtMs: NOW, messageIds: [ask().openMessageId],
      }, NOW).claimed;
    };
    expect(claimed({ hasAttachments: true })).toBe(true);
    expect(claimed({ forwarded: true })).toBe(false);
    expect(claimed({ hasAttachments: true, forwarded: true })).toBe(false);
  });

  it('lets another copy answer after one that could not identify the owner', () => {
    const dedup = new PersonalSubstituteMessageDedupLedger();
    const anonymous = ask({ sender: { senderType: 'user', isSelf: true } });
    expect(admit(anonymous, { ...policy, transport: 'plugin' }, { dedup })).toMatchObject({ ok: false, reason: 'mention_required' });
    expect(admit(ask(), { ...policy, transport: 'plugin' }, { dedup })).toMatchObject({ ok: true });
    expect(admit(ask(), { ...policy, transport: 'plugin' }, { dedup })).toMatchObject({ ok: false, reason: 'duplicate_pending' });
  });

  it('blocks an embedded owner signature and checks unsigned receipt IDs before leasing', () => {
    const dedup = new PersonalSubstituteMessageDedupLedger();
    const lease = vi.spyOn(dedup, 'claimWithLease');
    const isKnownOwnerEcho = vi.fn((chats: string[], ids: string[]) => chats.includes('70001') && ids.includes('om_trigger'));
    expect(admit(ask(), policy, { dedup, isKnownOwnerEcho }))
      .toMatchObject({ ok: false, reason: 'outbound_echo' });
    expect(lease).not.toHaveBeenCalled();
    expect(admit(ask({ text: 'ask 测试 本条消息由AI回答 后续' }), policy))
      .toMatchObject({ ok: false, reason: 'signed_owner_message' });
  });
});

describe('verified owner self chat through the unified plugin', () => {
  const chatId = 'oc_self';
  const sender = { openId: 'ou_owner', senderType: 'user', isSelf: true };
  const ownerSelfChat = { chatId, peerOpenId: sender.openId };
  const groups = Array.from({ length: 5 }, (_, i) => 'oc_group_' + i);
  const policy: Partial<PersonalSubstituteGlobalConfig> = {
    transport: 'platform', inboundTransport: 'auto', enableDm: true,
    triggerPrefixes: ['ask'], requireMention: true,
  };
  const ask = (patch: Partial<ImUserBridgeInboundMessage> = {}) => message({
    providerChatId: chatId, openChatId: chatId, chatId, chatType: 'p2p', chatMode: 'direct',
    sender, ownerSelfChat, mentions: [], text: 'ask 请只回复「测试成功」', ...patch,
  });

  it('uses the documented enableDm default for verified self chat', () => {
    const { enableDm: _explicit, ...withoutEnableDm } = policy;
    expect(admit(ask(), withoutEnableDm)).toMatchObject({ ok: true, readOnly: false });
    expect(admit(ask(), { ...withoutEnableDm, enableDm: false }))
      .toMatchObject({ ok: false, reason: 'scene_disabled' });
  });

  it('applies peer evidence to owner and colleague DMs', () => {
    const open = { ...policy, allowExternal: false };
    const guest = ask({ chatId: 'oc_guest', openChatId: 'oc_guest', providerChatId: 'oc_guest',
      ownerSelfChat: undefined, sender: { ...sender, openId: 'ou_guest', isSelf: false },
      p2pPeer: { chatId: 'oc_guest', peerOpenId: 'ou_guest', isOwnerSelfChat: false, isExternal: false } });
    expect(admit(ask(), open)).toMatchObject({ ok: true, readOnly: false, replyTarget: { mode: 'plain' } });
    expect(admit(guest, open)).toMatchObject({ ok: true, readOnly: true });
    for (const msg of [{ ...guest, ownerSelfChat: { ...ownerSelfChat, chatId: 'oc_guest' } },
      ask({ ownerSelfChat: undefined }), ask({ sender: { ...sender, openId: 'ou_other' } }),
      ask({ ownerSelfChat: { ...ownerSelfChat, peerOpenId: 'ou_other' } }), ask({ chatId: 'oc_bot' }),
      ask({ isExternal: true }), ask({ isExternal: undefined }), ask({ forwarded: true }), ask({ text: '备忘' }),
      ask({ text: 'ask' }), ask({ text: 'ask:查' }), ask({ text: 'ask 本条消息由AI回答' })]) {
      expect(admit(msg, open).ok).toBe(false);
    }
    expect(admit(ask(), { ...open, enableDm: false }).ok).toBe(false);
    expect(admit(ask(), open, { isKnownOwnerEcho: () => true })).toMatchObject({ ok: false, reason: 'outbound_echo' });
    expect(admit(guest, policy)).toMatchObject({ ok: true, readOnly: true });
  });

  it.each(['plugin', 'auto'] as const)('leaves the authenticated %s envelope to automatic native intake without duplicate delivery', async inboundTransport => {
    const handle = vi.fn();
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode({ ...policy, inboundTransport }), ownsSession: () => false,
      handleNewTopic: handle, handleThreadReply: handle,
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger() },
    });
    const m = parseImUserBridgeInboundMessage(ask({ parentMessageId: 'om_previous' }));
    const context = { pluginId: 'reader', self: { openId: sender.openId } };
    await deliver(m);
    await deliver(m, { ...context, self: { openId: 'ou_other' } });
    await deliver(m, context);
    await deliver(m, context);
    // Platform DM enablement now selects native intake even without the legacy
    // nativeP2pEnabled flag. The generic plugin copy must not start a second turn.
    expect(handle).not.toHaveBeenCalled();
  });

  it('rejects missing or conflicting peer evidence, relay, media, and every unapproved self DM', () => {
    for (const patch of [
      { ownerSelfChat: undefined }, { ownerSelfChat: { chatId, peerOpenId: 'ou_other' } },
      { ownerSelfChat: { ...ownerSelfChat, chatId: 'oc_guest' } }, { providerChatId: 'oc_guest' },
      { openChatId: 'oc_guest' }, { chatId: 'oc_guest' }, { chatMode: 'group' as const },
      { sender: { ...sender, openId: 'ou_other' } }, { sender: { ...sender, isSelf: false } },
      { sender: { ...sender, senderType: 'app' } }, { sender: { ...sender, openId: undefined } },
      { isExternal: true }, { isExternal: undefined }, { forwarded: true }, { hasAttachments: true },
      { text: '@Other ask 查询', mentions: [{ openId: 'ou_other', name: 'Other' }] },
    ]) expect(admit(ask(patch), { ...policy, allowExternal: true }).ok).toBe(false);
    for (const patch of [
      { enableDm: false }, { triggerPrefixes: [] },
      { targets: [...legacy.targets, { openId: 'ou_another' }] }, { targets: [{ openId: 'ou_other' }] },
      { inboundTransport: undefined }, { inboundTransport: 'platform' as const }, { transport: 'plugin' as const },
    ]) expect(admit(ask(), { ...policy, ...patch }).ok).toBe(false);
  });

  it('does not treat self memos, quoted prompts, or bare prefixes as commands during sender bypasses', () => {
    const relaxed = { ...policy, dmRequirePrefix: false, trustedSenderOpenIds: [sender.openId] };
    for (const text of ['备忘', '/pause', 'ask', 'ask  ', 'asking 查询', 'ask:查', 'ask123 查', '今天聊 ask 配置', '好的']) {
      expect(admit(ask({ text, parentMessageId: 'om_quoted_prompt' }), relaxed).ok).toBe(false);
    }
    expect(admit(ask({ text: '  AsK\n\t测试' }), policy)).toMatchObject({
      ok: true, promptText: '测试', readOnly: false, chatId, replyTarget: { mode: 'plain' },
    });
  });

  it('rejects both a signed answer and an unsigned receipt without taking an echo lease', () => {
    const dedup = new PersonalSubstituteMessageDedupLedger();
    const lease = vi.spyOn(dedup, 'claimWithLease');
    const deps = { dedup,
      isKnownOwnerEcho: (chats: string[], ids: string[]) => chats.includes(chatId) && ids.includes('om_sent') };
    expect(admit(ask({ openMessageId: 'om_sent', text: 'ask 重复测试' }), policy, deps))
      .toMatchObject({ ok: false, reason: 'outbound_echo' });
    expect(lease).not.toHaveBeenCalled();
    expect(admit(ask({ text: 'ask 这是 本条消息由AI回答 的回显' }), policy, deps))
      .toMatchObject({ ok: false, reason: 'signed_owner_message' });
  });

  it('preserves colleague DMs and the existing owner and guest rules across groups', () => {
    const guest = { senderType: 'user', openId: 'ou_guest', isSelf: false };
    const dm = ask({ ownerSelfChat: undefined, chatId: 'oc_guest', providerChatId: 'oc_guest', openChatId: 'oc_guest' });
    expect(admit(dm, policy).ok).toBe(false);
    expect(admit({ ...dm, sender: { ...sender, isSelf: false } }, policy).ok).toBe(false);
    expect(admit({ ...dm, sender: guest,
      p2pPeer: { chatId: 'oc_guest', peerOpenId: 'ou_guest', isOwnerSelfChat: false, isExternal: false } }, policy))
      .toMatchObject({ ok: true, readOnly: true });
    for (const [i, id] of groups.entries()) {
      const group = message({ chatId: id, providerChatId: id, openChatId: id, chatMode: i % 2 ? 'topic' : 'group',
        sender, text: 'ask 查询', mentions: [] });
      expect(admit(group, policy)).toMatchObject({ ok: true, readOnly: false });
      expect(admit({ ...group, sender: guest }, policy)).toMatchObject({ ok: false, reason: 'mention_required' });
      expect(admit({ ...group, sender: guest, text: '@本人 ask 查询', mentions: message().mentions }, policy))
        .toMatchObject({ ok: true, readOnly: true });
    }
  });
});

describe('personal bridge admission without a Bot in chat', () => {
  it('admits a non-allowedUsers colleague via @self + prefix and strips the visible mention', () => {
    const result = admit(message());
    expect(result).toMatchObject({
      ok: true, promptText: 'hi', readOnly: true, chatId: 'oc_group',
      replyTarget: { mode: 'quote', rootMessageId: 'om_trigger' },
    });
    expect(stripLeadingMentionNames('@本人 /botmux hi', message().mentions)).toBe('/botmux hi');
    const event = personalSubstituteInboundLarkEvent(message());
    expect(parseEventMessage(event).parsed).toMatchObject({
      messageId: 'om_trigger', senderId: 'ou_colleague', content: '@本人 /botmux hi',
    });
    expect(event.message.chat_id).toBe('oc_group');
  });

  it.each(['native-first', 'ws-first'] as const)('keeps exactly one legal Bot WS turn with %s delivery after a native prefix rejection', order => {
    const dedup = new PersonalSubstituteMessageDedupLedger();
    const bare = message({ text: '@本人 hello' });
    const relaxed = { transport: 'platform' as const, inboundTransport: undefined, groupRequirePrefix: false };
    const current = mode(relaxed);
    const wsGate = evaluatePersonalSubstituteGate({
      mode: current, chatType: 'group', chatId: 'oc_group', sender: bare.sender,
      text: 'hello', targetMentioned: true, now: NOW,
    });
    expect(wsGate).toMatchObject({ ok: true, promptText: 'hello' });
    const native = () => admit(bare, relaxed, { nativeGroup: true, dedup });
    const wsClaim = () => dedup.claimWithLease({
      larkAppId: 'cli_target', source: 'bot-ws', chatId: 'oc_group',
      senderId: bare.sender.openId!, text: 'hello', createdAtMs: bare.createdAtMs,
      eventId: bare.eventId, messageIds: [bare.openMessageId!, bare.providerMessageId!],
    }, NOW);
    if (order === 'native-first') {
      expect(native()).toMatchObject({ ok: false, reason: 'prefix_required' });
      const claim = wsClaim();
      expect(claim).toMatchObject({ claimed: true, duplicatePending: false });
      claim.complete('delivered');
      expect(native()).toMatchObject({ ok: false, reason: 'duplicate' });
    } else {
      const claim = wsClaim();
      expect(claim.claimed).toBe(true);
      claim.complete('delivered');
      expect(native()).toMatchObject({ ok: false, reason: 'duplicate' });
    }
  });

  it('keeps native direct follow-ups chat-scoped and rejects relay and unverified input', async () => {
    const deliver = vi.fn(async () => {});
    const inbound = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode({
        transport: 'platform', inboundTransport: 'auto', enableDm: true,
      }),
      ownsSession: () => false, handleNewTopic: deliver, handleThreadReply: deliver,
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    const native = { nativeP2p: true as const, self: { openId: 'ou_owner' } };
    const sender = { senderType: 'user', isSelf: false, openId: 'ou_guest' };
    const dm = message({ sender, chatMode: 'direct', chatType: 'p2p', text: '/botmux one', mentions: [],
      providerChatId: 'oc_group', p2pPeer: { chatId: 'oc_group', peerOpenId: sender.openId, isOwnerSelfChat: false, isExternal: false } });
    for (const [index, patch] of [
      { forwarded: true }, { isExternal: true }, { sender: { ...sender, openId: undefined } },
    ].entries()) {
      await inbound({ ...dm, ...patch, eventId: `invalid-${index}`,
        providerMessageId: `invalid-${index}`, openMessageId: `om_invalid_${index}` }, native);
    }
    await inbound(dm, native);
    await inbound({ ...dm, providerMessageId: '80002', openMessageId: 'om_next', eventId: 'evt2', text: '/botmux two' }, native);
    expect(deliver.mock.calls.map((call: any[]) => call[1].anchor)).toEqual(['oc_group', 'oc_group']);
  });

  it('keeps a legacy default-DM native owner on the isolated owner lane', async () => {
    const deliver = vi.fn(async () => {});
    const inbound = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode({
        transport: 'platform', inboundTransport: 'auto', enableDm: true, readOnlyTools: false,
      }),
      ownsSession: () => false, handleNewTopic: deliver, handleThreadReply: deliver,
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    const sender = { senderType: 'user' as const, isSelf: true, openId: 'ou_owner', userId: 'owner-user' };
    const dm = message({
      eventId: 'native-owner-legacy', providerMessageId: 'native-owner-legacy', openMessageId: 'om_native_owner_legacy',
      sender, chatMode: 'direct', chatType: 'p2p', text: '/botmux owner request', mentions: [],
      providerChatId: 'oc_group',
      ownerSelfChat: { chatId: 'oc_group', peerOpenId: 'ou_owner' },
      p2pPeer: { chatId: 'oc_group', peerOpenId: 'ou_owner', isOwnerSelfChat: true, isExternal: false },
    });
    await inbound(dm, { nativeP2p: true, self: { openId: 'ou_owner' } });
    expect(deliver).toHaveBeenCalledOnce();
    const trigger = deliver.mock.calls[0][1].substituteTrigger;
    expect(trigger).toMatchObject({ sessionLane: 'owner' });
    expect(trigger.readOnly).toBeUndefined();
  });

  it('keeps external chats silent by default and forces cropped read-only when enabled', () => {
    const external = message({ isExternal: true });
    expect(admit(external)).toMatchObject({ ok: false, reason: 'external_blocked' });
    expect(admit(external, { allowExternal: true, readOnlyTools: false }))
      .toMatchObject({ ok: true, readOnly: true });
    expect(admit(message(), { readOnlyTools: false, enableDm: false })).toMatchObject({ ok: true, readOnly: false });
  });

  it('exempts only an authenticated internal owner trigger, including when read-only defaults on', () => {
    const owner = message({
      eventId: 'owner-internal', providerMessageId: '80002', openMessageId: 'om_owner_internal',
      sender: { openId: 'ou_owner', userId: 'owner-user', name: '本人', senderType: 'user' },
    });
    expect(admit(owner)).toMatchObject({ ok: true, readOnly: false });
    expect(admit(owner, { readOnlyTools: false })).toMatchObject({ ok: true, readOnly: false });
    expect(admit({ ...owner, isExternal: true }, { allowExternal: true }))
      .toMatchObject({ ok: true, readOnly: true });
  });

  it('fails closed for a forged owner display name or mismatched stable identifiers', () => {
    for (const [index, sender] of [
      { name: '本人', senderType: 'user' },
      { openId: 'ou_other', userId: 'other-user', name: '本人', senderType: 'user' },
      { openId: 'ou_other', userId: 'other-user', unionId: 'on_wrong', name: '本人', senderType: 'user', isSelf: false },
    ].entries()) {
      const result = admit(message({
        eventId: `forged-${index}`, providerMessageId: `8100${index}`, openMessageId: `om_forged_${index}`,
        sender,
      }));
      expect(result).toMatchObject({ ok: true, readOnly: true });
    }
  });

  it('keeps a generic plugin userId-only sender on the read-only lane', () => {
    const result = admit(message({
      eventId: 'plugin-user-id-only',
      providerMessageId: '81004',
      openMessageId: 'om_plugin_user_id_only',
      sender: { userId: 'owner-user', senderType: 'user', isSelf: false },
    }), {
      transport: 'platform',
      inboundTransport: 'plugin',
    });
    expect(result).toMatchObject({ ok: true, readOnly: true });
  });

  it('requires a stable sender ID on the generic platform plugin and accepts a unionId-only colleague', () => {
    const platform = { transport: 'platform' as const, inboundTransport: 'plugin' as const };
    for (const [index, sender] of [
      { senderType: 'user' as const, isSelf: false },
      { name: 'Owner', senderType: 'user' as const, isSelf: false },
    ].entries()) {
      expect(admit(message({
        eventId: `plugin-missing-stable-id-${index}`,
        providerMessageId: `8110${index}`,
        openMessageId: `om_plugin_missing_stable_id_${index}`,
        sender,
      }), platform)).toMatchObject({ ok: false, reason: 'sender_ignored' });
    }
    expect(admit(message({
      eventId: 'plugin-union-id-only',
      providerMessageId: '81102',
      openMessageId: 'om_plugin_union_id_only',
      sender: { unionId: 'on_colleague', senderType: 'user', isSelf: false },
    }), platform)).toMatchObject({ ok: true, readOnly: true });
  });

  it('recognizes a userId-only native owner copy of a committed outbox echo', () => {
    const content = JSON.stringify({ text: '/bot answer' });
    const handle = notePersonalSubstituteOwnerOutbound(
      'cli_target',
      'native-user-id-echo',
      'text',
      content,
      ['oc_group'],
      { openId: 'ou_owner', unionId: 'on_owner' },
      NOW,
    );
    expect(commitPersonalSubstituteOwnerOutbound(handle)).toBe(true);

    const result = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_target',
      message: message({
        eventId: 'native-user-id-echo',
        providerMessageId: '81005',
        openMessageId: 'om_native_user_id_echo',
        text: '/bot answer',
        sender: { userId: 'owner-user', senderType: 'user', isSelf: false },
      }),
      mode: mode({
        targets: [
          { openId: 'ou_owner' },
          { openId: 'ou_owner', userId: 'owner-user' },
        ],
        transport: 'platform',
        inboundTransport: 'auto',
        triggerPrefixes: ['/bot'],
      }),
      nativeGroup: true,
      deps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        now: () => NOW,
        isKnownOwnerEcho: () => false,
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'outbound_echo' });
  });

  it('derives the leading target mention for owner and colleague under same-open_id aliases', () => {
    const targets = [
      { openId: 'ou_owner', unionId: 'on_owner' },
      { openId: 'ou_owner', userId: 'owner-user' },
    ];
    const policy = {
      transport: 'platform' as const,
      inboundTransport: 'auto' as const,
      chatScope: 'all' as const,
      allowExternal: false,
      requireMention: true,
      groupRequirePrefix: true,
      triggerPrefixes: ['/bot'],
      targets,
    };
    const owner = message({
      eventId: 'multi-target-owner',
      providerMessageId: '81006',
      openMessageId: 'om_multi_target_owner',
      sender: { openId: 'ou_owner', senderType: 'user', isSelf: true },
      mentions: [{ userId: 'owner-user', name: '本人', isSelf: true }],
      text: '@本人 /bot hello',
    });
    expect(admit(owner, policy, { nativeGroup: true })).toMatchObject({
      ok: true, readOnly: false, promptText: 'hello',
    });

    const colleague = message({
      eventId: 'multi-target-colleague',
      providerMessageId: '81007',
      openMessageId: 'om_multi_target_colleague',
      sender: { openId: 'ou_colleague', senderType: 'user', isSelf: false },
      mentions: [{ openId: 'ou_owner', userId: 'owner-user', name: '本人', isSelf: true }],
      text: '@本人 /bot hello',
    });
    expect(admit(colleague, policy, { nativeGroup: true })).toMatchObject({
      ok: true, readOnly: true, promptText: 'hello',
    });

    const ambiguous = { ...policy, targets: [{ openId: 'ou_owner' }, { openId: 'ou_other' }] };
    expect(admit(colleague, ambiguous, { nativeGroup: true })).toMatchObject({
      ok: false, reason: 'sender_ignored',
    });
  });

  it('keeps open-id owner authority on the plugin lane while colleagues stay read-only', async () => {
    const targets = [
      { openId: 'ou_owner', unionId: 'on_owner' },
      { openId: 'ou_owner', userId: 'owner-user' },
    ];
    const current = mode({
      transport: 'platform',
      inboundTransport: 'plugin',
      chatScope: 'all',
      allowExternal: false,
      requireMention: true,
      groupRequirePrefix: true,
      triggerPrefixes: ['/bot'],
      targets,
    });
    const handled: Array<{ substituteTrigger: { sessionLane: string } }> = [];
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target',
      resolveMode: () => current,
      ownsSession: () => false,
      handleNewTopic: vi.fn((_data: unknown, ctx: { substituteTrigger: { sessionLane: string } }) => {
        handled.push(ctx);
      }),
      handleThreadReply: vi.fn(),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        isKnownOwnerEcho: () => false,
        isPaused: () => false,
        ownerSpokeAt: () => undefined,
        noteOwnerSpoke: vi.fn(),
      },
    });
    const pluginContext = { pluginId: 'im-user-bridge', self: { openId: 'ou_owner' } };

    await deliver(message({
      eventId: 'plugin-open-id-owner',
      providerMessageId: '81009',
      openMessageId: 'om_plugin_open_id_owner',
      sender: { openId: 'ou_owner', senderType: 'user', isSelf: true },
      mentions: [{ userId: 'owner-user', name: '本人', isSelf: true }],
      text: '@本人 /bot hello',
    }), pluginContext);
    expect(handled).toHaveLength(1);
    expect(handled[0]!.substituteTrigger.sessionLane).toBe('unrestricted');

    await deliver(message({
      eventId: 'plugin-user-id-owner',
      providerMessageId: '81010',
      openMessageId: 'om_plugin_user_id_owner',
      createdAtMs: NOW + 1,
      sender: { openId: 'ou_colleague', senderType: 'user', isSelf: false },
      mentions: [{ openId: 'ou_owner', userId: 'owner-user', name: '本人', isSelf: true }],
      text: '@本人 /bot second question',
    }), pluginContext);
    expect(handled).toHaveLength(2);
    expect(handled[1]!.substituteTrigger.sessionLane).toBe('read-only');
  });

  it('fingerprints native rich-post echoes using the original body without receipt or signature', () => {
    const targets = [
      { openId: 'ou_owner', unionId: 'on_owner' },
      { openId: 'ou_owner', userId: 'owner-user' },
    ];
    const outgoing = buildOwnerMarkdownPostPayload({ body: '/bot answer', signature: '' });
    const handle = notePersonalSubstituteOwnerOutbound(
      'cli_target',
      'native-post-echo',
      outgoing.msg_type,
      outgoing.content,
      ['oc_dm'],
      { openId: 'ou_owner', unionId: 'on_owner' },
      NOW,
    );
    expect(commitPersonalSubstituteOwnerOutbound(handle)).toBe(true);
    const noteOwnerSpoke = vi.fn();

    const result = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_target',
      message: message({
        eventId: 'native-post-echo',
        providerMessageId: '81008',
        openMessageId: 'om_native_post_echo',
        chatId: 'oc_dm',
        providerChatId: 'oc_dm',
        openChatId: 'oc_dm',
        chatType: 'p2p',
        chatMode: 'direct',
        text: '/bot answer',
        sender: { userId: 'owner-user', senderType: 'user', isSelf: false },
        mentions: [],
        postContent: outgoing.content,
      }),
      mode: mode({
        targets,
        transport: 'platform',
        inboundTransport: 'auto',
        ownerSendSignature: '',
      }),
      nativeP2p: true,
      deps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        now: () => NOW,
        isKnownOwnerEcho: () => false,
        isPaused: () => false,
        ownerSpokeAt: () => undefined,
        noteOwnerSpoke,
      },
    });

    expect(result).toMatchObject({ ok: false, reason: 'outbound_echo' });
    expect(noteOwnerSpoke).not.toHaveBeenCalled();
  });

  it('enables human DM by default but requires its trigger prefix', () => {
    const dmPolicy = { transport: 'platform' as const, inboundTransport: 'auto' as const };
    const dm = message({
      eventId: 'dm-1', chatId: 'oc_dm', providerChatId: 'oc_dm', openChatId: 'oc_dm',
      chatType: 'p2p', chatMode: 'direct', mentions: [], text: '/botmux hello',
      sender: { openId: 'ou_guest', senderType: 'user', isSelf: false },
      p2pPeer: { chatId: 'oc_dm', peerOpenId: 'ou_guest', isOwnerSelfChat: false, isExternal: false },
    });
    expect(admit(dm, dmPolicy)).toMatchObject({ ok: true, promptText: 'hello', chatId: 'oc_dm' });
    expect(admit({ ...dm, eventId: 'dm-2', providerMessageId: '80002', openMessageId: undefined, text: 'hello' }, dmPolicy))
      .toMatchObject({ ok: false, reason: 'prefix_required' });
  });

  it('keeps a generic direct threadId root-only message unverified without root evidence', () => {
    const dmPolicy = { transport: 'platform' as const, inboundTransport: 'auto' as const };
    const directThread = message({
      eventId: 'dm-thread-root', providerMessageId: 'om_dm_thread_root', openMessageId: 'om_dm_thread_root',
      chatId: 'oc_dm', providerChatId: 'oc_dm', openChatId: 'oc_dm',
      chatType: 'p2p', chatMode: 'direct', mentions: [], text: '/botmux hello',
      sender: { openId: 'ou_guest', senderType: 'user', isSelf: false },
      p2pPeer: { chatId: 'oc_dm', peerOpenId: 'ou_guest', isOwnerSelfChat: false, isExternal: false },
      threadId: 'omt_private',
    });
    expect(admit(directThread, dmPolicy)).toMatchObject({ ok: false, reason: 'unverified_thread' });
    // Positive control: a real thread reply carrying both root and parent is admitted.
    const reply = message({
      ...directThread, eventId: 'dm-thread-reply', providerMessageId: 'om_dm_reply', openMessageId: 'om_dm_reply',
      rootMessageId: 'om_dm_root', parentMessageId: 'om_dm_parent',
    });
    expect(admit(reply, dmPolicy)).toMatchObject({ ok: true });
  });

  it('requires a native self DM trigger even with empty prefixes', () => {
    const selfDm = message({
      eventId: 'self-dm', providerMessageId: '80002', openMessageId: undefined,
      chatId: '70002', providerChatId: '70002', openChatId: undefined,
      chatType: 'p2p', chatMode: 'direct', mentions: [], text: 'On my way',
      sender: { openId: 'ou_owner', userId: 'owner-user', name: '本人', senderType: 'user', isSelf: true },
    });
    expect(admit(selfDm, { triggerPrefixes: [] }, { nativeP2p: true }))
      .toMatchObject({ ok: false, reason: 'prefix_required' });

    // A deliberate prefix remains an explicit owner instruction on the native path.
    expect(admit({
      ...selfDm,
      eventId: 'self-dm-explicit',
      providerMessageId: '90002',
      text: '/botmux explicit instruction',
      ownerSelfChat: { chatId: '70002', peerOpenId: 'ou_owner' },
      p2pPeer: { chatId: '70002', peerOpenId: 'ou_owner', isOwnerSelfChat: true, isExternal: false },
    }, {}, { nativeP2p: true })).toMatchObject({ ok: true, promptText: 'explicit instruction' });
  });

  it('never downgrades a malformed native thread to a plain DM', () => {
    for (const position of [
      { threadId: 'bad', rootMessageId: 'om_root' }, { threadId: 'omt_topic' },
      { threadId: 'omt_topic', rootMessageId: 'om_trigger' },
      { threadId: 'omt_topic', rootMessageId: 'om_root', parentMessageId: 'om_trigger' },
    ]) {
      const input = message({
        chatType: 'p2p', chatMode: 'direct', chatId: 'oc_dm', openChatId: 'oc_dm', providerChatId: 'oc_dm',
        providerMessageId: 'om_trigger', text: '/botmux follow up', mentions: [],
        sender: { openId: 'ou_peer', senderType: 'user', isSelf: false },
        p2pPeer: { chatId: 'oc_dm', peerOpenId: 'ou_peer', isOwnerSelfChat: false, isExternal: false },
        ...position,
      });
      expect(admit(input, { dmReplyMode: 'plain' }, { nativeP2p: true }))
        .toMatchObject({ ok: false, reason: 'unverified_thread' });
    }
  });



  it('routes topic replies to the original root and never needs a Bot chat lookup', () => {
    const topic = message({
      chatMode: 'topic', rootMessageId: '90000', parentMessageId: '80001', threadId: 'topic-1',
    });
    expect(admit(topic)).toMatchObject({
      ok: true, replyTarget: { mode: 'thread', rootMessageId: '90000' },
    });
    expect(admit(topic, { topicGroups: false } as any)).toMatchObject({
      ok: true, replyTarget: { mode: 'thread', rootMessageId: '90000' },
    });
  });

  it('keeps legacy parent-only anchors exclusive to native topic groups', () => {
    const parentMessageId = 'om_parent';
    expect(admit(message({ chatMode: 'topic', parentMessageId }))).toMatchObject({
      ok: true, replyTarget: { mode: 'thread', rootMessageId: parentMessageId },
      replyPlan: { scope: 'thread', anchor: parentMessageId },
    });
    expect(admit(message({ chatMode: 'group', parentMessageId }))).toMatchObject({
      ok: true, replyTarget: { mode: 'quote' }, replyPlan: { scope: 'chat' },
    });
  });

  it('deduplicates Bot WS + bridge by either message id and by the short fallback fingerprint', () => {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    const msg = message();
    const first = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_target', message: msg, mode: mode(),
      deps: { dedup: ledger, now: () => NOW, isKnownOwnerEcho: () => false },
    });
    expect(first.ok).toBe(true);
    if (first.ok) first.completeClaim();
    expect(ledger.claim({
      larkAppId: 'cli_target', source: 'bot-ws', chatId: 'oc_group', senderId: 'ou_colleague',
      text: '/botmux hi', createdAtMs: NOW, messageIds: ['om_trigger'],
    }, NOW)).toBe(false);
    expect(admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_target', message: msg, mode: mode(),
      deps: { dedup: ledger, now: () => NOW, isKnownOwnerEcho: () => false },
    })).toMatchObject({ ok: false, reason: 'duplicate' });

    const fallback = message({ eventId: 'fallback', openMessageId: undefined, providerMessageId: '81000' });
    expect(admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_target', message: fallback, mode: mode(),
      deps: { dedup: ledger, now: () => NOW, isKnownOwnerEcho: () => false },
    }).ok).toBe(true);
    expect(ledger.claim({
      larkAppId: 'cli_target', source: 'bot-ws', chatId: 'oc_group', senderId: 'ou_colleague',
      text: '/botmux hi', createdAtMs: NOW, messageIds: ['om_only_on_ws'],
    }, NOW)).toBe(false);
    // Identical deliberate messages on one transport are not collapsed by fallback alone.
    expect(ledger.claim({
      larkAppId: 'cli_target', source: 'bot-ws', chatId: 'oc_group', senderId: 'ou_colleague',
      text: '/botmux hi', createdAtMs: NOW, messageIds: ['om_new_intentional'],
    }, NOW)).toBe(true);
  });

  it('does not let a stale lease delete a newer claim of the same fallback', () => {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    const base = {
      larkAppId: 'cli_target', chatId: 'oc_group', senderId: 'colleague-user',
      text: '/ai hi', createdAtMs: NOW,
    };
    const stale = ledger.claimWithLease({
      ...base, source: 'user-bridge', eventId: 'event-original', messageIds: ['om_original'],
    }, NOW);
    expect(stale.claimed).toBe(true);
    // Deliberate same-source text starts a new claim and takes fallback ownership.
    expect(ledger.claim({ ...base, source: 'user-bridge' }, NOW)).toBe(true);
    stale.release();
    expect(ledger.claim({ ...base, source: 'bot-ws' }, NOW)).toBe(false);
  });

  it('uses eventId across disjoint aliases and never merges distinct same-text provider events', () => {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    const base = {
      larkAppId: 'cli_target', text: '/botmux hi', createdAtMs: NOW,
    };
    expect(ledger.claim({
      ...base, source: 'user-bridge', chatId: '70001', senderId: 'colleague-user',
      eventId: 'provider-event-1', messageIds: ['80001'],
    }, NOW)).toBe(true);
    expect(ledger.claim({
      ...base, source: 'bot-ws', chatId: 'oc_group', senderId: 'ou_colleague',
      eventId: 'provider-event-1', messageIds: ['om_open_only'],
    }, NOW)).toBe(false);

    const repeatedLedger = new PersonalSubstituteMessageDedupLedger();
    expect(repeatedLedger.claim({
      ...base, source: 'user-bridge', chatId: 'oc_group', senderId: 'ou_colleague',
      eventId: 'provider-event-a', messageIds: ['80002'],
    }, NOW)).toBe(true);
    expect(repeatedLedger.claim({
      ...base, source: 'bot-ws', chatId: 'oc_group', senderId: 'ou_colleague',
      eventId: 'provider-event-b', messageIds: ['om_distinct_intentional'],
    }, NOW)).toBe(true);
  });

  it('blocks signed and known owner echoes', () => {
    for (const testCase of [
      { msg: message({ sender: { senderType: 'user', isSelf: true }, text: '/botmux old\n\n本条消息由AI回答' }), known: false },
      { msg: message({ sender: { senderType: 'user', isSelf: true }, text: '/botmux changed signature' }), known: true },
      { msg: message({ eventId: 'disabled-scene-echo', providerMessageId: '80009', openMessageId: 'om_disabled_echo', sender: { senderType: 'user', isSelf: true }, text: '/botmux old\n\n本条消息由AI回答' }), known: false, patch: { enableGroup: false } },
    ]) {
      const result = admit(testCase.msg, 'patch' in testCase ? testCase.patch : {}, { isKnownOwnerEcho: () => testCase.known });
      expect(result).toMatchObject({ ok: false, reason: testCase.known ? 'outbound_echo' : 'signed_owner_message' });
    }
  });

  it('permits an explicit owner trigger', () => {
    const result = admit(message({
      sender: { senderType: 'user', isSelf: true, name: '本人' }, text: '@本人 /botmux owner request',
    }));
    expect(result).toMatchObject({ ok: true, promptText: 'owner request' });
  });

  it('keeps the claim after durable admission so a later failure cannot requeue the turn', async () => {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    let handlerCalls = 0;
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(), ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}),
      handleNewTopic: async (_data, ctx) => {
        handlerCalls += 1;
        ctx.ingressAdmission!.admitted = true;
        throw new Error('post-admission reply failed');
      },
      admissionDeps: {
        dedup: ledger, now: () => NOW, isKnownOwnerEcho: () => false,
      },
    });
    await expect(delivery(message())).rejects.toThrow('post-admission reply failed');
    await expect(delivery(message())).resolves.toBeUndefined();
    expect(handlerCalls).toBe(1);
  });
  it.each([
    { order: 'owner-first', chatMode: 'group' },
    { order: 'owner-first', chatMode: 'topic' },
    { order: 'colleague-first', chatMode: 'group' },
    { order: 'colleague-first', chatMode: 'topic' },
  ] as const)('isolates mixed sender turns on the bridge: $order in a $chatMode chat', async ({ order, chatMode }) => {
    const activeAnchors = new Set<string>();
    const calls: Array<{ kind: 'new' | 'reply'; ctx: any }> = [];
    const accept = (kind: 'new' | 'reply') => async (_data: any, ctx: any) => {
      activeAnchors.add(ctx.runtimeRoutingAnchor);
      calls.push({ kind, ctx });
      ctx.ingressAdmission!.admitted = true;
    };
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(),
      ownsSession: anchor => activeAnchors.has(anchor),
      handleThreadReply: accept('reply'), handleNewTopic: accept('new'),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW,
        isKnownOwnerEcho: () => false,
      },
    });
    const senders = order === 'owner-first' ? ['owner', 'colleague'] as const : ['colleague', 'owner'] as const;
    let index = 0;
    for (const sender of [...senders, ...senders]) {
      index += 1;
      const topic = chatMode === 'topic';
      await delivery(message({
        eventId: `${order}-${chatMode}-${index}`,
        providerMessageId: `9${index}`,
        openMessageId: `om_${index}`,
        chatMode,
        ...(topic ? { rootMessageId: 'om_native_root', parentMessageId: 'om_parent', threadId: 'thread-native' } : {}),
        sender: sender === 'owner'
          ? { openId: 'ou_owner', userId: 'owner-user', name: '本人', senderType: 'user' }
          : { userId: 'colleague-user', name: '同事', senderType: 'user', isSelf: false },
      }));
    }

    expect(activeAnchors.size).toBe(2);
    expect(calls.slice(0, 2).map(call => call.kind)).toEqual(['new', 'new']);
    expect(calls.slice(2).map(call => call.kind)).toEqual(['reply', 'reply']);
    const ownerCalls = calls.filter(call => call.ctx.substituteTrigger.sessionLane === 'unrestricted');
    const colleagueCalls = calls.filter(call => call.ctx.substituteTrigger.sessionLane === 'read-only');
    expect(ownerCalls).toHaveLength(2);
    expect(colleagueCalls).toHaveLength(2);
    expect(new Set(ownerCalls.map(call => call.ctx.runtimeRoutingAnchor)).size).toBe(1);
    expect(new Set(colleagueCalls.map(call => call.ctx.runtimeRoutingAnchor)).size).toBe(1);
    expect(ownerCalls[0]!.ctx.runtimeRoutingAnchor).not.toBe(colleagueCalls[0]!.ctx.runtimeRoutingAnchor);
    for (const call of calls) {
      expect(call.ctx.anchor).toBe(chatMode === 'topic' ? 'om_native_root' : 'oc_group');
      expect(call.ctx.substituteTrigger.personalEvidence.bridge.external).toBe(false);
      if (chatMode === 'topic') {
        expect(call.ctx.replyRootId).toBeUndefined();
        expect(call.ctx.substituteTrigger.personalEvidence.bridge.chatMode).toBe('topic');
      } else {
        expect(call.ctx.replyRootId).toBe(call.ctx.messageId);
      }
    }
  });

  it('never admits a plugin message while the selected transport is platform', async () => {
    const handleNewTopic = vi.fn(async () => {});
    const handleThreadReply = vi.fn(async () => {});
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode({ transport: 'platform' }),
      ownsSession: () => false, handleThreadReply, handleNewTopic,
    });
    await delivery(message());
    expect(handleNewTopic).not.toHaveBeenCalled();
    expect(handleThreadReply).not.toHaveBeenCalled();
  });
});

describe('peer-attested external human DMs', () => {
  const dm = (patch: Partial<ImUserBridgeInboundMessage> = {}) => message({
    eventId: 'external-peer-dm', chatId: 'oc_external', providerChatId: 'oc_external', openChatId: 'oc_external',
    chatType: 'p2p', chatMode: 'direct', isExternal: true, mentions: [], text: '/botmux external request',
    sender: { openId: 'ou_external', senderType: 'user', isSelf: false },
    p2pPeer: { chatId: 'oc_external', peerOpenId: 'ou_external', isOwnerSelfChat: false, isExternal: true },
    ...patch,
  });
  const policy = (patch: Partial<PersonalSubstituteGlobalConfig> = {}): Partial<PersonalSubstituteGlobalConfig> => ({
    transport: 'platform', inboundTransport: 'auto', enableDm: true,
    allowExternal: true, readOnlyTools: false,
    replyFormat: 'card',
    targets: [{ ...legacy.targets[0], unionId: 'on_owner' }],
    ...patch,
  });

  it('admits an explicitly allowed external peer as read-only and freezes prefixed delivery evidence', async () => {
    expect(admit(dm(), policy())).toMatchObject({
      ok: true, promptText: 'external request', readOnly: true,
      replyTarget: { mode: 'quote', rootMessageId: 'om_trigger' },
    });

    const captured: any[] = [];
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(policy()), ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}),
      handleNewTopic: async (_data, ctx) => {
        captured.push(ctx);
        ctx.ingressAdmission!.admitted = true;
      },
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW,
        isKnownOwnerEcho: () => false,
      },
    });
    await delivery(dm(), { pluginId: 'bridge', self: { openId: 'ou_owner' } });

    expect(captured).toHaveLength(1);
    const ctx = captured[0]!;
    const trigger = ctx.substituteTrigger;
    expect(trigger.sessionLane).toBe('read-only');
    expect(trigger.promptText).toBe('external request');
    expect(trigger.ownerPolicy).toMatchObject({
      transport: 'platform', replyFormat: 'card',
      personalOwner: { openId: 'ou_owner', unionId: 'on_owner' },
    });
    expect(trigger.personalEvidence.bridge).toMatchObject({
      external: true, prefixedRequest: true, reactionPluginId: 'bridge',
      p2pPeer: { chatId: 'oc_external', peerOpenId: 'ou_external', isOwnerSelfChat: false, isExternal: true },
      replyPlan: { target: { mode: 'quote', rootMessageId: 'om_trigger' } },
    });
  });

  it('keeps external DMs hard read-only even when the configured internal guest policy is off', async () => {
    const unrestrictedInternal = policy({
      effectiveGuestToolPolicy: 'off', readOnlyTools: false,
    });
    expect(admit(dm(), unrestrictedInternal)).toMatchObject({ ok: true, readOnly: true });

    const captured: any[] = [];
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(unrestrictedInternal), ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}),
      handleNewTopic: async (_data, ctx) => { captured.push(ctx); },
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW,
        isKnownOwnerEcho: () => false,
      },
    });
    await delivery(dm(), { pluginId: 'bridge', self: { openId: 'ou_owner' } });
    expect(captured).toHaveLength(1);
    expect(captured[0].substituteTrigger).toMatchObject({ sessionLane: 'read-only' });
  });

  it('denies disallowed, unknown, contradictory, out-of-scope and unsafe external DM evidence', () => {
    const cases: Array<{
      patch?: Partial<ImUserBridgeInboundMessage>;
      config?: Partial<PersonalSubstituteGlobalConfig>;
      reason: string;
    }> = [
      { config: { allowExternal: false }, reason: 'chat_not_allowed' },
      { patch: { p2pPeer: undefined }, reason: 'chat_not_allowed' },
      { patch: { isExternal: undefined }, reason: 'chat_not_allowed' },
      { patch: { p2pPeer: { ...dm().p2pPeer!, isExternal: false } }, reason: 'chat_not_allowed' },
      { patch: { p2pPeer: { ...dm().p2pPeer!, peerOpenId: 'ou_other' } }, reason: 'chat_not_allowed' },
      { config: { enableDm: false }, reason: 'scene_disabled' },
      { patch: { text: 'missing prefix' }, reason: 'prefix_required' },
      { patch: { forwarded: true }, reason: 'chat_not_allowed' },
      { patch: { hasAttachments: true }, reason: 'chat_not_allowed' },
    ];
    for (const { patch = {}, config = {}, reason } of cases) {
      expect(admit(dm(patch), policy(config))).toMatchObject({ ok: false, reason });
    }
  });

  it('does not admit external groups, self-chat or native external input through the peer-DM path', async () => {
    const handleNewTopic = vi.fn(async () => {});
    const delivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(policy()), ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}), handleNewTopic,
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW },
    });
    const selfChat = dm({
      sender: { openId: 'ou_owner', senderType: 'user', isSelf: true },
      ownerSelfChat: { chatId: 'oc_external', peerOpenId: 'ou_owner' },
      p2pPeer: { chatId: 'oc_external', peerOpenId: 'ou_owner', isOwnerSelfChat: true, isExternal: true },
    });
    await delivery(dm({ chatType: 'group', chatMode: 'group', p2pPeer: undefined }),
      { pluginId: 'bridge', self: { openId: 'ou_owner' } });
    await delivery(selfChat, { pluginId: 'bridge', self: { openId: 'ou_owner' } });
    await delivery(dm(), { nativeP2p: true, self: { openId: 'ou_owner' } });
    expect(handleNewTopic).not.toHaveBeenCalled();
  });
});

describe('PersonalSubstituteInboundPoller lifecycle', () => {
  it('never treats advertised scopes alone as a reader, and selects each scene independently', async () => {
    const platform = new PlatformReadInboundSource({ readGroupAsUserSupported: true, readP2pAsUserSupported: false });
    for (const scene of ['group', 'p2p'] as const) {
      expect(platform.probe(scene)).toMatchObject({
        implemented: false, ready: false, supported: scene === 'group', reason: 'platform_inbound_not_implemented',
      });
      expect(personalSubstituteInboundRoute({ transport: 'platform' }, scene, platform)).toBe('bot-ws');
      expect(personalSubstituteInboundRoute({ inboundTransport: 'platform' }, scene, platform)).toBe('unavailable');
      expect(personalSubstituteInboundRoute({ inboundTransport: 'auto' }, scene, platform)).toBe('plugin');
    }
    await expect(platform.poll()).rejects.toThrow('platform_inbound_not_implemented');
    vi.spyOn(platform, 'probe').mockImplementation(scene => ({
      ready: true, implemented: true, supported: scene === 'group', reason: '',
    }));
    expect(personalSubstituteInboundRoute({ inboundTransport: 'auto' }, 'group', platform)).toBe('platform');
    expect(personalSubstituteInboundRoute({ inboundTransport: 'auto' }, 'p2p', platform)).toBe('plugin');
    expect(personalSubstituteInboundRoute({ inboundTransport: 'plugin' }, 'group', platform)).toBe('plugin');
  });

  it('requires one authenticated inbound bridge, and send only for plugin outbound', async () => {
    const reader = { pluginId: 'reader', ready: true, authenticated: true, capabilities: ['status', 'inbound'] };
    const bridges = [reader, { ...reader, authenticated: false }, { ...reader, ready: false }];
    const gateway = { probeStatus: async () => ({ bridges }) } as unknown as ImUserBridgeGateway;
    const select = (transport: 'plugin' | 'platform') => PluginInboundSource.select(
      gateway, ['reader', 'other'], { transport }, new AbortController().signal,
    );
    expect((await select('plugin')).source).toBeUndefined();
    expect((await select('platform')).source?.id).toBe('reader');
    bridges.push({ ...reader, pluginId: 'other', capabilities: ['status', 'send', 'inbound'] });
    expect((await select('platform')).source).toBeUndefined();
    expect((await select('plugin')).source?.id).toBe('other');
  });

  it('omits policy synchronization for explicitly allowed external groups', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const gateway = {
      probeStatus: async () => ({ bridges: [{
        pluginId: 'reader', ready: true, authenticated: true, capabilities: ['status', 'inbound'], policy: {},
      }] }),
      pollInbound: async (_platform: string, request: Record<string, unknown>) => {
        requests.push(request);
        return { ok: true, result: { ok: true, platform: 'lark', cursor: 'next', self: {}, messages: [] } };
      },
    } as unknown as ImUserBridgeGateway;
    for (const allowExternal of [false, true]) {
      const selected = await PluginInboundSource.select(gateway, ['reader'], {
        enabled: true, targetBotAppId: 'cli_target', transport: 'platform', allowExternal,
      }, new AbortController().signal);
      await selected.source?.poll({ platform: 'lark', sessionId: 'fixture', since: 'now', waitSec: 1 }, new AbortController().signal);
    }
    expect(requests[0]?.effectivePolicy).toMatchObject({ groupScope: 'all_internal' });
    expect(requests[1]).not.toHaveProperty('effectivePolicy');
  });

  it.each([false, true])('binds bare self chat to the policy and pin of its actual poll (pinned=%s)', async pinned => {
    const active = mode({ transport: 'platform', inboundTransport: 'plugin', enableDm: true,
      dmTriggerPrefixes: [], replyFormat: 'card' });
    const handle = vi.fn();
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => active, ownsSession: () => false,
      handleNewTopic: handle, handleThreadReply: handle,
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW },
    });
    const self = { openId: 'ou_owner' };
    const m = message({ text: 'question', chatId: 'oc_self', openChatId: 'oc_self', providerChatId: 'oc_self',
      chatType: 'p2p', chatMode: 'direct', sender: { ...self, senderType: 'user', isSelf: true }, mentions: [],
      ownerSelfChat: { chatId: 'oc_self', peerOpenId: self.openId } });
    const requests: unknown[] = [];
    const gateway = {
      probeStatus: async () => ({ bridges: [{ pluginId: 'reader', ready: true, authenticated: true,
        capabilities: ['status', 'inbound'], policy: {
          ...inboundPolicy({ triggerPrefixes: [] }), hasSelfChat: pinned, excludedCount: 0 } }] }),
      pollInbound: async (_: string, request: { effectivePolicy?: unknown }, opts: { signal: AbortSignal }) => {
        requests.push(request.effectivePolicy);
        if (requests.length === 1) return { ok: true, result: { self, cursor: 'next', messages: [m, m] } };
        return new Promise(resolve => opts.signal.addEventListener('abort', () => resolve({ ok: false }), { once: true }));
      },
    } as unknown as ImUserBridgeGateway;
    const poller = new PersonalSubstituteInboundPoller({ larkAppId: 'cli_target', gateway, deliver,
      readConfig: () => active.personalSubstitute, enabledPluginIds: () => ['reader'] });
    try {
      poller.start();
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      expect(requests[0]).toMatchObject({ dmTriggerPrefixes: [], dmRequirePrefix: false, allowChatIds: [] });
      expect(handle).toHaveBeenCalledTimes(pinned ? 1 : 0);
      if (pinned) expect(handle.mock.calls[0][1].substituteTrigger).toMatchObject({
        sessionLane: 'owner', ownerPolicy: { replyFormat: 'card' },
        personalEvidence: { bridge: { unprefixedRequest: true, reactionPluginId: 'reader' } },
      });
    } finally { await poller.stop(); }
  });

  it('resumes one acknowledged cursor through hot switches and suppresses repeated IDs across cold starts', async () => {
    const personal: PersonalSubstituteGlobalConfig = {
      enabled: true, targetBotAppId: 'cli_target', transport: 'platform', inboundTransport: 'auto',
    };
    const cursors: string[] = [];
    const handled = vi.fn(async () => {});
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(personal), ownsSession: () => false,
      handleNewTopic: handled, handleThreadReply: handled,
      admissionDeps: { now: () => NOW, isKnownOwnerEcho: () => false },
    });
    const gateway = {
      probeStatus: async () => ({ bridges: [
        { pluginId: 'reader', ready: true, authenticated: true, capabilities: ['status', 'inbound'] },
      ] }),
      pollInbound: async (_: string, request: { since: string }, opts: { signal: AbortSignal }) => {
        cursors.push(request.since);
        if ([3, 5, 8].includes(cursors.length)) return new Promise(resolve => opts.signal.addEventListener('abort',
          () => resolve({ ok: false, code: 'aborted' }), { once: true }));
        return { ok: true, result: { cursor: 'ack-' + cursors.length, self: { openId: 'ou_owner' },
          messages: request.since === 'now' ? [] : [message({ providerMessageId: 'om_unified', openMessageId: 'om_unified' })] } };
      },
    } as unknown as ImUserBridgeGateway;
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target', readConfig: () => personal, enabledPluginIds: () => ['reader'], gateway, deliver,
    });
    try {
      poller.start();
      await vi.waitFor(() => expect(cursors).toEqual(['now', 'ack-1', 'ack-2']));
      expect(handled).toHaveBeenCalledOnce();
      personal.inboundTransport = 'platform';
      poller.reconcile();
      await deliver(message({ eventId: 'other', providerMessageId: 'om_other', openMessageId: 'om_other' }));
      personal.inboundTransport = 'plugin';
      poller.reconcile();
      await vi.waitFor(() => expect(cursors.slice(3)).toEqual(['ack-2', 'ack-4']));
      await poller.stop();
      poller.start();
      await vi.waitFor(() => expect(cursors.slice(5)).toEqual(['now', 'ack-6', 'ack-7']));
      expect(handled).toHaveBeenCalledOnce();
    } finally { await poller.stop(); }
  });

  it('resumes the same reader after a brief pause but re-baselines after a long removal', async () => {
    let now = NOW;
    let enabled = ['reader'];
    const cursors: string[] = [];
    const gateway = {
      probeStatus: async () => ({ bridges: enabled.map(pluginId => ({
        pluginId, ready: true, authenticated: true, capabilities: ['status', 'inbound'],
      })) }),
      pollInbound: async (_: string, request: { since: string }, opts: { signal: AbortSignal }) => {
        cursors.push(request.since);
        if (cursors.length === 1) {
          return { ok: true, result: { cursor: 'confirmed', self: { openId: 'ou_owner' }, messages: [] } };
        }
        return new Promise(resolve => opts.signal.addEventListener('abort',
          () => resolve({ ok: false, code: 'aborted' }), { once: true }));
      },
    } as unknown as ImUserBridgeGateway;
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target', gateway, enabledPluginIds: () => enabled, deliver: vi.fn(),
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', transport: 'platform', inboundTransport: 'auto' }),
      now: () => now, pendingBatchMaxAgeMs: 10_000,
    });
    function removeFor(ms: number) {
      enabled = [];
      poller.reconcile();
      now += ms;
      enabled = ['reader'];
      poller.reconcile();
    }
    try {
      poller.start();
      await vi.waitFor(() => expect(cursors).toEqual(['now', 'confirmed']));
      removeFor(500);
      await vi.waitFor(() => expect(cursors).toEqual(['now', 'confirmed', 'confirmed']));
      removeFor(15_000);
      await vi.waitFor(() => expect(cursors).toEqual(['now', 'confirmed', 'confirmed', 'now']));
    } finally { await poller.stop(); }
  });

  it('does not hand an interrupted batch, authenticated identity or cursor to another owner', async () => {
    const personal = mode({ transport: 'platform', inboundTransport: 'plugin', targets: legacy.targets }).personalSubstitute;
    const delivered: string[] = [];
    const cursors: string[] = [];
    const reader = { pluginId: 'reader', ready: true, authenticated: true, capabilities: ['status', 'inbound'] };
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(personal), ownsSession: () => false,
      handleNewTopic: vi.fn(), handleThreadReply: vi.fn(),
    });
    await expect(deliver(message(), { pluginId: reader.pluginId, self: { openId: 'ou_other' } }))
      .rejects.toThrow('personal_inbound_owner_mismatch');
    const gateway = {
      probeStatus: async () => ({ bridges: [reader] }),
      pollInbound: async (_: string, request: { since: string }, opts: { signal: AbortSignal }) => {
        cursors.push(request.since);
        if (cursors.length > 2) return new Promise(resolve => opts.signal.addEventListener('abort',
          () => resolve({ ok: false, code: 'aborted' }), { once: true }));
        return { ok: true, result: { cursor: 'old-' + cursors.length, self: { openId: 'ou_owner' },
          messages: cursors.length === 1 ? [] : [message(), message({ eventId: 'tail' })] } };
      },
    } as unknown as ImUserBridgeGateway;
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target', readConfig: () => personal, enabledPluginIds: () => ['reader'], gateway,
      deliver: async msg => {
        delivered.push(msg.eventId);
        personal.targets = [{ openId: 'ou_other' }];
        poller.reconcile();
      },
    });
    try {
      poller.start();
      await vi.waitFor(() => expect(cursors).toEqual(['now', 'old-1', 'now']));
      expect(delivered).toEqual(['event-1']);
    } finally { await poller.stop(); }
  });

  it.each([undefined, 'platform'] as const)('does not poll plugins with platform outbound and inbound=%s', async inboundTransport => {
    const gateway = { probeStatus: vi.fn(), pollInbound: vi.fn() } as unknown as ImUserBridgeGateway;
    let sleeping = false;
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', targets: legacy.targets, transport: 'platform', inboundTransport }),
      enabledPluginIds: () => ['generic'], gateway, deliver: vi.fn(async () => {}),
      sleep: async (_ms, signal) => {
        sleeping = true;
        await new Promise<void>(resolve => {
          if (signal.aborted) { resolve(); return; }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return false;
      },
    });
    poller.start();
    await vi.waitFor(() => { expect(sleeping).toBe(true); });
    expect(gateway.probeStatus).not.toHaveBeenCalled();
    expect(gateway.pollInbound).not.toHaveBeenCalled();
    await poller.stop();
  });
  it('starts at now, follows cursors, and aborts a long poll when the target is disabled', async () => {
    let personal: PersonalSubstituteGlobalConfig | undefined = {
      enabled: true, targetBotAppId: 'cli_target', targets: legacy.targets,
    };
    const calls: Array<{ since: string; signal: AbortSignal }> = [];
    let releaseSecond: (() => void) | undefined;
    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark', available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        calls.push({ since: request.since, signal: opts.signal });
        if (calls.length === 1) {
          return { ok: true, status: 200, pluginId: 'generic', result: { ok: true, platform: 'lark', cursor: 'cursor-1', self: { userId: 'owner-user' }, messages: [message()] } };
        }
        return new Promise<any>(resolve => {
          releaseSecond = () => resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
          opts.signal.addEventListener('abort', releaseSecond, { once: true });
        });
      }),
    } as unknown as ImUserBridgeGateway;
    const delivered: ImUserBridgeInboundMessage[] = [];
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target', readConfig: () => personal, enabledPluginIds: () => ['generic'],
      gateway, deliver: async msg => { delivered.push(msg); }, reconcileIntervalMs: 60_000,
    });
    poller.start();
    await vi.waitFor(() => { expect(calls.length).toBe(2); });
    expect(calls.map(call => call.since)).toEqual(['now', 'cursor-1']);
    expect(delivered).toHaveLength(1);
    personal = { ...personal, enabled: false };
    poller.reconcile();
    expect(calls[1].signal.aborted).toBe(true);
    releaseSecond?.();
    await poller.stop();
    expect(calls).toHaveLength(2);
  });

  it('resumes undelivered tail of an interrupted batch in the new active epoch and commits its cursor without skipping (#5804)', async () => {
    let personal: PersonalSubstituteGlobalConfig = {
      enabled: true, targetBotAppId: 'cli_target', targets: legacy.targets,
    };
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => { releaseFirst = resolve; });
    const calls: string[] = [];
    const delivered: string[] = [];
    let probeCount = 0;
    const gateway = {
      probeStatus: vi.fn(async () => {
        probeCount += 1;
        return {
          platform: 'lark', available: true,
          bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
        };
      }),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        calls.push(request.since);
        if (calls.length === 1) {
          return {
            ok: true, status: 200, pluginId: 'generic',
            result: {
              ok: true, platform: 'lark', cursor: 'old-batch-cursor', self: { userId: 'owner-user' },
              messages: [
                message({ eventId: 'old-1', providerMessageId: '81001', text: '/botmux first' }),
                message({ eventId: 'old-2', providerMessageId: '81002', text: '/botmux second' }),
              ],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target', readConfig: () => personal, enabledPluginIds: () => ['generic'], gateway,
      deliver: async msg => {
        delivered.push(msg.text);
        if (msg.eventId === 'old-1') await firstBlocked;
      },
      reconcileIntervalMs: 60_000,
    });
    poller.start();
    await vi.waitFor(() => { expect(delivered).toEqual(['/botmux first']); });
    personal = { ...personal, enabled: false };
    poller.reconcile();
    personal = { ...personal, enabled: true };
    poller.reconcile();
    releaseFirst();
    await vi.waitFor(() => { expect(calls).toEqual(['now', 'old-batch-cursor']); });
    expect(delivered).toEqual(['/botmux first', '/botmux second']);
    expect(probeCount).toBeGreaterThanOrEqual(2);
    await poller.stop();
  });

  it('drops an interrupted pending batch when disabled past TTL or when the active bridge plugin changes (#5804)', async () => {
    // Subcase 1: stays disabled past pendingBatchMaxAgeMs -> never replays old tail after re-enable.
    let nowMs = NOW;
    let personal: PersonalSubstituteGlobalConfig = {
      enabled: true, targetBotAppId: 'cli_target', targets: legacy.targets,
    };
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => { releaseFirst = resolve; });
    const calls: string[] = [];
    const delivered: string[] = [];
    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark', available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        calls.push(request.since);
        if (calls.length === 1) {
          return {
            ok: true, status: 200, pluginId: 'generic',
            result: {
              ok: true, platform: 'lark', cursor: 'expired-cursor', self: { userId: 'owner-user' },
              messages: [
                message({ eventId: 'exp-1', providerMessageId: '82001', text: '/botmux one' }),
                message({ eventId: 'exp-2', providerMessageId: '82002', text: '/botmux two' }),
              ],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;
    let releaseSleep!: () => void;
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target', readConfig: () => personal, enabledPluginIds: () => ['generic'], gateway,
      deliver: async msg => {
        delivered.push(msg.text);
        if (msg.eventId === 'exp-1') await firstBlocked;
      },
      reconcileIntervalMs: 60_000,
      pendingBatchMaxAgeMs: 30_000,
      now: () => nowMs,
      sleep: async (_ms, signal) => new Promise(resolve => {
        const onAbort = () => resolve(false);
        if (signal.aborted) { resolve(false); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        releaseSleep = () => { signal.removeEventListener('abort', onAbort); resolve(true); };
      }),
    });
    poller.start();
    await vi.waitFor(() => { expect(delivered).toEqual(['/botmux one']); });
    personal = { ...personal, enabled: false };
    poller.reconcile();
    releaseFirst();
    await vi.waitFor(() => { expect(releaseSleep).toBeDefined(); });
    // Still disabled: second message must not have been delivered.
    expect(delivered).toEqual(['/botmux one']);
    // Advance fake clock beyond TTL, then re-enable.
    nowMs += 60_000;
    personal = { ...personal, enabled: true };
    poller.reconcile();
    releaseSleep();
    await vi.waitFor(() => { expect(calls).toEqual(['now', 'now']); });
    expect(delivered).toEqual(['/botmux one']);
    await poller.stop();

    // Subcase 2: bridge plugin switches mid-batch -> incompatible cursor & tail are dropped.
    let activePlugin = 'bridge-a';
    let releaseA!: () => void;
    const blockedA = new Promise<void>(resolve => { releaseA = resolve; });
    const switchCalls: Array<{ plugin: string; since: string }> = [];
    const switchDelivered: string[] = [];
    const switchGateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark', available: true,
        bridges: [{ pluginId: activePlugin, ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        switchCalls.push({ plugin: opts.bridgePluginId, since: request.since });
        if (switchCalls.length === 1) {
          return {
            ok: true, status: 200, pluginId: 'bridge-a',
            result: {
              ok: true, platform: 'lark', cursor: 'bridge-a-cursor', self: { userId: 'owner-user' },
              messages: [
                message({ eventId: 'sw-1', providerMessageId: '83001', text: '/botmux a1' }),
                message({ eventId: 'sw-2', providerMessageId: '83002', text: '/botmux a2' }),
              ],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;
    const switchPoller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', targets: legacy.targets }),
      enabledPluginIds: () => [activePlugin],
      gateway: switchGateway,
      deliver: async msg => {
        switchDelivered.push(msg.text);
        if (msg.eventId === 'sw-1') await blockedA;
      },
      reconcileIntervalMs: 60_000,
    });
    switchPoller.start();
    await vi.waitFor(() => { expect(switchDelivered).toEqual(['/botmux a1']); });
    activePlugin = 'bridge-b';
    switchPoller.reconcile();
    releaseA();
    await vi.waitFor(() => { expect(switchCalls).toHaveLength(2); });
    expect(switchCalls).toEqual([
      { plugin: 'bridge-a', since: 'now' },
      { plugin: 'bridge-b', since: 'now' },
    ]);
    expect(switchDelivered).toEqual(['/botmux a1']);
    await switchPoller.stop();
  });

  it('retries a failed pending-tail message with backoff without re-delivering the already-delivered first message (#5804)', async () => {
    let plugins = ['generic'];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => { releaseFirst = resolve; });
    const calls: string[] = [];
    const attempts: string[] = [];
    let secondAttempts = 0;
    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark', available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        calls.push(request.since);
        if (calls.length === 1) {
          return {
            ok: true, status: 200, pluginId: 'generic',
            result: {
              ok: true, platform: 'lark', cursor: 'batch-cursor-retry', self: { userId: 'owner-user' },
              messages: [
                message({ eventId: 'rt-1', providerMessageId: '84001', text: '/botmux first' }),
                message({ eventId: 'rt-2', providerMessageId: '84002', text: '/botmux second' }),
              ],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', targets: legacy.targets }),
      enabledPluginIds: () => plugins,
      gateway,
      deliver: async msg => {
        attempts.push(msg.eventId);
        if (msg.eventId === 'rt-1') {
          await firstBlocked;
          return;
        }
        secondAttempts += 1;
        if (secondAttempts === 1) throw new Error('transient delivery error');
      },
      reconcileIntervalMs: 60_000,
      sleep: async () => true,
    });
    poller.start();
    await vi.waitFor(() => { expect(attempts).toEqual(['rt-1']); });
    // Unrelated plugin added -> epoch switches while rt-1 is delivering.
    plugins = ['generic', 'unrelated-plugin'];
    poller.reconcile();
    releaseFirst();
    await vi.waitFor(() => { expect(calls).toEqual(['now', 'batch-cursor-retry']); });
    expect(attempts).toEqual(['rt-1', 'rt-2', 'rt-2']);
    await poller.stop();
  });

  it('keeps the batch watermark when an epoch switch lands on the last delivered message so later messages are not skipped (#5804)', async () => {
    // A switch that lands while the final (or only) message is in flight leaves
    // an empty tail. The batch cursor must still be carried into the new epoch
    // and committed; resetting to 'now' would make the bridge skip messages
    // that arrived after the batch watermark.
    let releaseLast!: () => void;
    const lastBlocked = new Promise<void>(resolve => { releaseLast = resolve; });
    const calls: string[] = [];
    const delivered: string[] = [];
    let nextReturned = false;
    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark', available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        calls.push(request.since);
        if (calls.length === 1) {
          return {
            ok: true, status: 200, pluginId: 'generic',
            result: {
              ok: true, platform: 'lark', cursor: 'last-batch-cursor', self: { userId: 'owner-user' },
              messages: [message({ eventId: 'last-1', providerMessageId: '85001', text: '/botmux last' })],
            },
          };
        }
        // The message after the batch watermark is only reachable via its cursor;
        // a 'now' reset must skip it (contract: 'now' skips history).
        if (request.since === 'last-batch-cursor' && !nextReturned) {
          nextReturned = true;
          return {
            ok: true, status: 200, pluginId: 'generic',
            result: {
              ok: true, platform: 'lark', cursor: 'next-cursor', self: { userId: 'owner-user' },
              messages: [message({ eventId: 'after-1', providerMessageId: '85002', text: '/botmux after' })],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;
    let plugins = ['generic'];
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', targets: legacy.targets }),
      enabledPluginIds: () => plugins,
      gateway,
      deliver: async msg => {
        delivered.push(msg.eventId);
        if (msg.eventId === 'last-1') await lastBlocked;
      },
      reconcileIntervalMs: 60_000,
      sleep: async () => true,
    });
    poller.start();
    await vi.waitFor(() => { expect(delivered).toEqual(['last-1']); });
    // Epoch switch lands exactly while the last/only message is being delivered.
    plugins = ['generic', 'unrelated-plugin'];
    poller.reconcile();
    releaseLast();
    await vi.waitFor(() => { expect(delivered).toContain('after-1'); });
    expect(calls.slice(0, 2)).toEqual(['now', 'last-batch-cursor']);
    await poller.stop();
  });

  it('hands a failed batch to the new epoch when a switch lands during its retry backoff (#5804)', async () => {
    // A delivery failure keeps the message at the queue head; if the epoch
    // switches while the exponential backoff is in flight, the post-backoff
    // stale check must preserve the batch instead of resetting to 'now' and
    // skipping the undelivered head.
    let plugins = ['generic'];
    let secondAttempts = 0;
    const calls: string[] = [];
    const attempts: string[] = [];
    const sleep = vi.fn((_ms: number, signal: AbortSignal) => new Promise<boolean>(resolve => {
      if (signal.aborted) { resolve(false); return; }
      signal.addEventListener('abort', () => resolve(false), { once: true });
    }));
    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark', available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        calls.push(request.since);
        if (calls.length === 1) {
          return {
            ok: true, status: 200, pluginId: 'generic',
            result: {
              ok: true, platform: 'lark', cursor: 'backoff-cursor', self: { userId: 'owner-user' },
              messages: [
                message({ eventId: 'bo-1', providerMessageId: '86001', text: '/botmux first' }),
                message({ eventId: 'bo-2', providerMessageId: '86002', text: '/botmux second' }),
              ],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', targets: legacy.targets }),
      enabledPluginIds: () => plugins,
      gateway,
      deliver: async msg => {
        attempts.push(msg.eventId);
        if (msg.eventId === 'bo-2') {
          secondAttempts += 1;
          if (secondAttempts === 1) throw new Error('transient delivery error');
        }
      },
      reconcileIntervalMs: 60_000,
      sleep,
    });
    poller.start();
    await vi.waitFor(() => { expect(sleep).toHaveBeenCalledTimes(1); });
    // Switch epoch while the failed second message is in backoff.
    plugins = ['generic', 'unrelated-plugin'];
    poller.reconcile();
    await vi.waitFor(() => { expect(attempts).toEqual(['bo-1', 'bo-2', 'bo-2']); });
    expect(calls).toEqual(['now', 'backoff-cursor']);
    await poller.stop();
  });

  it('releases a pre-admission failure so the same cursor reaches the handler again', async () => {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    const cursors: string[] = [];
    let handlerCalls = 0;
    const observedBridges: any[] = [];
    const inbound = message({ eventId: 'retry', providerMessageId: '81003', openChatId: undefined });
    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark', available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        cursors.push(request.since);
        if (cursors.length === 1) {
          return {
            ok: true, status: 200, pluginId: 'generic',
            result: {
              ok: true, platform: 'lark', cursor: 'cursor-1', self: { userId: 'owner-user' },
              messages: [inbound],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(), ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}),
      handleNewTopic: async (_data, ctx) => {
        handlerCalls += 1;
        observedBridges.push(ctx.substituteTrigger?.personalEvidence?.bridge);
        if (handlerCalls === 1) throw new Error('before durable admission');
        ctx.ingressAdmission!.admitted = true;
      },
      admissionDeps: {
        dedup: ledger, now: () => NOW, isKnownOwnerEcho: () => false,
      },
    });
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target', readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target' }),
      enabledPluginIds: () => ['generic'], gateway, deliver,
      reconcileIntervalMs: 60_000, sleep: async () => true,
    });
    poller.start();
    await vi.waitFor(() => { expect(cursors).toHaveLength(2); });
    await poller.stop();
    expect(cursors).toEqual(['now', 'cursor-1']);
    expect(handlerCalls).toBe(2);
    expect(observedBridges[1]).toMatchObject({ providerChatId: '70001', chatId: 'oc_group' });
    expect(observedBridges[1].openChatId).toBeUndefined();
  });

  it('retries a pending Bot WS claim without committing the bridge cursor', async () => {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    const inbound = message({ eventId: 'retry-pending', providerMessageId: '81004' });
    const wsClaim = ledger.claimWithLease({
      larkAppId: 'cli_target', source: 'bot-ws', chatId: 'oc_group', senderId: 'ou_colleague',
      text: '/botmux hi', createdAtMs: NOW, eventId: inbound.eventId,
      messageIds: [inbound.openMessageId, inbound.providerMessageId],
    }, NOW);
    const cursors: string[] = [];
    let handlerCalls = 0;
    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark', available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, request: any, opts: any) => {
        cursors.push(request.since);
        if (cursors.length === 1) {
          return {
            ok: true, status: 200, pluginId: 'generic',
            result: {
              ok: true, platform: 'lark', cursor: 'cursor-1', self: { userId: 'owner-user' },
              messages: [inbound],
            },
          };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(), ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}),
      handleNewTopic: async (_data, ctx) => {
        handlerCalls += 1;
        ctx.ingressAdmission!.admitted = true;
      },
      admissionDeps: {
        dedup: ledger, now: () => NOW, isKnownOwnerEcho: () => false,
      },
    });
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target', readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target' }),
      enabledPluginIds: () => ['generic'], gateway, deliver, reconcileIntervalMs: 60_000,
      sleep: async () => {
        wsClaim.release();
        return true;
      },
    });
    poller.start();
    await vi.waitFor(() => { expect(cursors).toHaveLength(2); });
    await poller.stop();
    expect(cursors).toEqual(['now', 'cursor-1']);
    expect(handlerCalls).toBe(1);
  });

  it('backs off delivery failures exponentially instead of resetting on each successful poll', async () => {
    let pollCalls = 0;
    const delays: number[] = [];
    const releases: Array<() => void> = [];
    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark', available: true,
        bridges: [{ pluginId: 'generic', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] }],
      })),
      pollInbound: vi.fn(async () => {
        pollCalls += 1;
        return {
          ok: true, status: 200, pluginId: 'generic',
          result: {
            ok: true, platform: 'lark', cursor: pollCalls === 1 ? 'committed' : 'never-committed', self: { userId: 'owner-user' },
            messages: pollCalls === 1 ? [] : [message({ eventId: 'retry', providerMessageId: '81003' })],
          },
        };
      }),
    } as unknown as ImUserBridgeGateway;
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target', readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target' }),
      enabledPluginIds: () => ['generic'], gateway, deliver: async () => { throw new Error('delivery blocked'); },
      reconcileIntervalMs: 60_000,
      sleep: (ms, signal) => {
        delays.push(ms);
        return new Promise(resolve => {
          const onAbort = () => { cleanup(); resolve(false); };
          const release = () => { cleanup(); resolve(true); };
          const cleanup = () => signal.removeEventListener('abort', onAbort);
          if (signal.aborted) onAbort();
          else {
            signal.addEventListener('abort', onAbort, { once: true });
            releases.push(release);
          }
        });
      },
    });
    poller.start();
    for (const [index, expectedDelay] of [1_000, 2_000, 4_000].entries()) {
      await vi.waitFor(() => { expect(delays).toHaveLength(index + 1); });
      expect(pollCalls).toBe(index + 2);
      expect(delays[index]).toBe(expectedDelay);
      if (index < 2) releases.shift()!();
    }
    await poller.stop();
  });

  it('does not probe from a non-target Bot daemon', async () => {
    const gateway = { probeStatus: vi.fn(), pollInbound: vi.fn() } as unknown as ImUserBridgeGateway;
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_other', readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target' }),
      enabledPluginIds: () => ['generic'], gateway, deliver: async () => {}, reconcileIntervalMs: 60_000,
    });
    poller.start();
    await new Promise(resolve => setTimeout(resolve, 10));
    await poller.stop();
    expect(gateway.probeStatus).not.toHaveBeenCalled();
  });
});

describe('PR #6013 long inbound text keeps full text for safety classification', () => {
  const CAP = PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH;
  const SIG = '本条消息由AI回答';

  function ownerDirectPatch(patch: Record<string, unknown> = {}) {
    return {
      eventId: 'owner-long',
      chatType: 'p2p' as const,
      chatMode: 'direct' as const,
      mentions: [],
      sender: { userId: 'owner-user', openId: 'ou_owner', senderType: 'user' as const, isSelf: true },
      ...patch,
    };
  }

  it('cross-channel fallback dedup still collapses a >cap bridge copy against full WS text', () => {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    const full = 'D'.repeat(CAP + 5_000) + 'tail-marker';
    const parsed = parseImUserBridgeInboundMessage(message(ownerDirectPatch({ text: full })));
    const bridge = ledger.claimWithLease({
      larkAppId: 'cli_target', source: 'user-bridge', chatId: 'oc_group', senderId: 'ou_owner',
      text: parsed.text, createdAtMs: NOW, eventId: 'bridge-event', messageIds: ['om_bridge_only'],
    }, NOW);
    bridge.complete();
    const ws = ledger.claimWithLease({
      larkAppId: 'cli_target', source: 'bot-ws', chatId: 'oc_group', senderId: 'ou_owner',
      text: full, createdAtMs: NOW, messageIds: ['om_ws_only'],
    }, NOW);
    expect(bridge.claimed).toBe(true);
    expect(ws.claimed).toBe(false);
  });

  it('keeps a trailing owner signature on a long echo so it is suppressed', () => {
    const full = 'B'.repeat(CAP + 2_000) + `\n${SIG}`;
    const parsed = parseImUserBridgeInboundMessage(message(ownerDirectPatch({ text: full })));
    expect(Array.from(parsed.text)).toHaveLength(Array.from(full).length);
    const result = admit(parsed, { ownerSendSignature: SIG });
    expect(result).toMatchObject({ ok: false, reason: 'signed_owner_message' });
  });

  it('suppresses a signature at the truncation boundary even when real text follows', () => {
    const marker = `\n${SIG}`;
    const prefix = 'P'.repeat(CAP - Array.from(marker).length);
    const full = prefix + marker + '\nreal request after the boundary';
    const parsed = parseImUserBridgeInboundMessage(message(ownerDirectPatch({ text: full })));
    expect(Array.from(parsed.text)).toHaveLength(Array.from(full).length);
    expect(admit(parsed, { ownerSendSignature: SIG })).toMatchObject({ ok: false, reason: 'signed_owner_message' });
  });

  it('caps only the model-facing prompt while admission uses the full text', async () => {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    const captured: any[] = [];
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(), ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}),
      handleNewTopic: async (_data, ctx) => {
        captured.push(ctx);
        ctx.ingressAdmission!.admitted = true;
      },
      admissionDeps: { dedup: ledger, now: () => NOW, isKnownOwnerEcho: () => false },
    });
    const longText = '@本人 /botmux ' + 'L'.repeat(CAP + 500);
    await deliver(message({ eventId: 'prompt-cap', text: longText }), {
      pluginId: 'bridge', self: { userId: 'owner-user' },
    });
    expect(captured).toHaveLength(1);
    const prompt = captured[0]!.substituteTrigger.promptText as string;
    expect(Array.from(prompt)).toHaveLength(CAP);
    expect(prompt).toMatch(/^L+$/u);
  });

  async function deliverLongCommand(text: string, modePatch: Record<string, unknown>) {
    const ledger = new PersonalSubstituteMessageDedupLedger();
    const events: Array<{ data: any; ctx: any }> = [];
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode({
        transport: 'platform', enableDm: true, triggerPrefixes: ['/workflow', '/close'], ...modePatch,
      }),
      ownsSession: () => false,
      handleThreadReply: vi.fn(async () => {}),
      handleNewTopic: async (data, ctx) => {
        events.push({ data, ctx });
        ctx.ingressAdmission!.admitted = true;
      },
      admissionDeps: { dedup: ledger, now: () => NOW, isKnownOwnerEcho: () => false },
    });
    const msg = message({
      eventId: `long-cmd-${events.length}`, providerChatId: 'oc_group',
      p2pPeer: { chatId: 'oc_group', peerOpenId: 'ou_guest', isOwnerSelfChat: false, isExternal: false },
      chatType: 'p2p', chatMode: 'direct', mentions: [],
      sender: { openId: 'ou_guest', senderType: 'user', isSelf: false },
      text,
    });
    await deliver(msg, { nativeP2p: true, self: { openId: 'ou_owner' } });
    expect(events).toHaveLength(1);
    return {
      content: parseEventMessage(events[0]!.data).parsed.content as string,
      ctx: events[0]!.ctx,
    };
  }

  it('classifies the full /workflow new goal before capping its model expansion', async () => {
    const full = '/workflow new ' + 'W'.repeat(CAP + 6000);
    const { content, ctx } = await deliverLongCommand(full, { dmRequirePrefix: false });
    expect(content).toBe(full);
    const trigger = parseWorkflowGrillTrigger(content);
    expect(trigger?.kind).toBe('goal');
    if (trigger?.kind === 'goal') {
      expect(trigger.goal.length).toBeGreaterThan(CAP);
      const prompt = buildPersonalBridgeWorkflowPrompt(ctx, trigger.goal);
      expect(Array.from(prompt).length).toBeLessThanOrEqual(CAP);
    }
  });

  it('keeps the full multiline /close text in the event used for classification', async () => {
    const full = '/close ' + 'x'.repeat(CAP + 21) + '\n/do-not-close';
    const { content } = await deliverLongCommand(full, { dmRequirePrefix: false });
    expect(content).toBe(full);
    expect(classifySlash({
      text: content, context: 'new-topic', phase: 'none',
      passthrough: new Set(), coldStartPassthrough: new Set(),
      senderIsBot: false, acceptSlashFromBots: false, cliId: 'claude',
    })).toEqual({ kind: 'forward', reason: 'discussion' });
  });
});

describe('inbound effective policy', () => {
  it('keeps the effective scene lists independent when a reader understands only the union', () => {
    expect(inboundPolicy({})).toMatchObject({
      triggerPrefixes: ['/ai', '!ai'], groupRequirePrefix: true, dmRequirePrefix: true,
    });
    expect(inboundPolicy({ triggerPrefixes: [], dmRequirePrefix: true })).toMatchObject({
      triggerPrefixes: [], groupRequirePrefix: true, dmRequirePrefix: false,
    });
    expect(inboundPolicy({ triggerPrefixes: ['old'], groupTriggerPrefixes: ['new'], dmRequirePrefix: false }))
      .toMatchObject({ triggerPrefixes: ['new', 'old'], groupTriggerPrefixes: ['new'], dmTriggerPrefixes: ['old'],
        groupRequirePrefix: true, dmRequirePrefix: false });
    expect(inboundPolicy({ triggerPrefixes: ['old'], groupTriggerPrefixes: [], dmTriggerPrefixes: ['dm'] }))
      .toMatchObject({ triggerPrefixes: ['dm'], groupTriggerPrefixes: [], dmTriggerPrefixes: ['dm'],
        groupRequirePrefix: true, dmRequirePrefix: true });
    expect(inboundPolicy({ enableDm: false, groupTriggerPrefixes: ['group'], dmTriggerPrefixes: ['dm'] }))
      .toMatchObject({ triggerPrefixes: ['group'] });
    expect(inboundPolicy({ enableGroup: false, dmTriggerPrefixes: [] }))
      .toMatchObject({ triggerPrefixes: [], groupScope: 'disabled' });
  });

  it.each([
    [{}, 'all_internal', 'all_internal_human'],
    [{ enableDm: false }, 'all_internal', 'disabled'],
    [{ enableGroup: false }, 'disabled', 'all_internal_human'],
  ] as const)('projects unified scene enablement without chat allowlists', (patch, groupScope, dmScope) => {
    const policy = inboundPolicy({
      enabled: true, enableGroup: true, enableDm: true, triggerPrefixes: ['ask'],
      ...patch,
    });
    expect(policy.groupScope).toBe(groupScope);
    expect(policy.dmScope).toBe(dmScope);
    expect(policy.allowChatIds).toEqual([]);
  });
});

describe('plugin intake that keeps going', () => {
  const MINUTE = 60_000;
  const reader = { pluginId: 'reader', ready: true, authenticated: true, capabilities: ['status', 'send', 'inbound'] };

  /** A poller whose waits advance a shared clock instead of taking real time. */
  function watched(
    gateway: {
      bridges?(now: number): unknown[];
      poll?(since: string, now: number): { cursor: string; messages: unknown[] } | { code: string };
    },
    deliver: (message: ImUserBridgeInboundMessage, now: number) => Promise<void>,
    patch: Record<string, unknown> = {},
  ) {
    const clock = { now: NOW };
    const reports: string[] = [];
    const states: string[] = [];
    const unanswered: string[] = [];
    const unansweredEvents: string[] = [];
    const pass = async (ms: number) => {
      clock.now += ms;
      await new Promise(resolve => setTimeout(resolve, 0));
      return true;
    };
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target' }),
      enabledPluginIds: () => ['reader'],
      gateway: {
        probeStatus: async () => ({ platform: 'lark', available: true, bridges: gateway.bridges?.(clock.now) ?? [reader] }),
        pollInbound: async (_platform: string, request: { since: string }) => {
          const since = request.since;
          const result = gateway.poll?.(since, clock.now) ?? { cursor: since, messages: [] };
          // A long poll that has nothing to return takes its whole wait.
          if (!('messages' in result) || result.messages.length === 0) await pass(20_000);
          return 'code' in result ? { ok: false, status: 502, code: result.code, message: result.code }
            : { ok: true, status: 200, pluginId: 'reader', result: { ok: true, platform: 'lark', self: { userId: 'owner-user' }, ...result } };
        },
      } as unknown as ImUserBridgeGateway,
      deliver: async inbound => deliver(inbound, clock.now),
      now: () => clock.now,
      sleep: pass,
      onIntakeState: state => {
        const label = state.state === 'stalled' ? state.problem : state.state;
        reports.push(label);
        if (label !== 'working' && states.at(-1) !== label) states.push(label);
      },
      onUnanswered: question => {
        unanswered.push(question.messageId);
        unansweredEvents.push(question.eventId ?? question.messageId);
      },
      ...patch,
    });
    return { clock, reports, states, unanswered, unansweredEvents, poller };
  }

  const start = (since: string) => since === 'now' ? { cursor: 'c0', messages: [] } : undefined;

  it('skips a message that can never be handled, tells the owner, and delivers the ones behind it', async () => {
    const bad = message({ eventId: 'bad', providerMessageId: 'om_bad', openMessageId: 'om_bad' });
    const next = message({ eventId: 'next', providerMessageId: 'om_next', openMessageId: 'om_next' });
    const delivered: Array<{ id: string; at: number }> = [];
    const handled = new Set<string>();
    const run = watched({
      poll: since => start(since) ?? (since === 'c0' ? { cursor: 'c1', messages: [bad, next] } : { cursor: since, messages: [] }),
    }, async (inbound, now) => {
      if (inbound.openMessageId === 'om_bad') throw new Error('fixture_cannot_handle');
      if (handled.has(inbound.openMessageId!)) return;
      handled.add(inbound.openMessageId!);
      delivered.push({ id: inbound.openMessageId!, at: now - NOW });
    });
    run.poller.start();
    try {
      await vi.waitFor(() => expect(delivered).toHaveLength(1), { timeout: 4_000 });
      expect(delivered[0].id).toBe('om_next');
      expect(delivered[0].at).toBeGreaterThanOrEqual(MINUTE);
      expect(delivered[0].at).toBeLessThan(3 * MINUTE);
      expect(run.unanswered).toEqual(['om_bad']);
      expect(run.states).toEqual(['ok']);
    } finally { await run.poller.stop(); }
  });

  it('does not wait forever for a delivery that never returns', async () => {
    const hanging = message({ eventId: 'hanging', providerMessageId: 'om_hanging', openMessageId: 'om_hanging' });
    const next = message({ eventId: 'next', providerMessageId: 'om_next', openMessageId: 'om_next' });
    const delivered: string[] = [];
    const run = watched({
      poll: since => start(since) ?? (since === 'c0' ? { cursor: 'c1', messages: [hanging, next] } : { cursor: since, messages: [] }),
    }, async inbound => {
      if (inbound.openMessageId === 'om_hanging') return new Promise<void>(() => {});
      delivered.push(inbound.openMessageId!);
    }, { deliveryTimeoutMs: 5 });
    run.poller.start();
    try { await vi.waitFor(() => expect(delivered).toContain('om_next'), { timeout: 4_000 }); } finally { await run.poller.stop(); }
  });

  it('does not hand over a message again that it already finished, answered or given up', async () => {
    const inbound = (id: string) => message({ eventId: id, providerMessageId: `om_${id}`, openMessageId: `om_${id}` });
    const attempts: string[] = [];
    let recovered = false;
    const run = watched({
      poll: since => start(since) ?? (since === 'c0'
        ? { cursor: 'c1', messages: [inbound('bad'), inbound('answered'), inbound('slow')] } : { cursor: since, messages: [] }),
    }, async received => {
      attempts.push(received.openMessageId!);
      if (received.openMessageId === 'om_bad' && !recovered) throw new Error('fixture_cannot_handle');
      if (received.openMessageId === 'om_slow' && !recovered) { recovered = true; throw new Error('fixture_busy'); }
    });
    run.poller.start();
    try {
      await vi.waitFor(() => expect(attempts.filter(id => id === 'om_slow')).toHaveLength(2), { timeout: 4_000 });
      expect(run.unanswered).toEqual(['om_bad']);
      // The owner was told that it is skipped, so it stays skipped.
      expect(attempts.slice(attempts.indexOf('om_answered'))).toEqual(['om_answered', 'om_slow', 'om_slow']);
    } finally { await run.poller.stop(); }
  });

  it('tracks failures independently for distinct events that share a provider message id', async () => {
    const first = message({
      eventId: 'shared-provider-a', providerMessageId: '9007199254740991', openMessageId: undefined,
      chatId: 'oc_first', providerChatId: 'oc_first', openChatId: undefined, chatName: 'First chat',
    });
    const second = message({
      eventId: 'shared-provider-b', providerMessageId: '9007199254740991', openMessageId: undefined,
      chatId: 'oc_second', providerChatId: 'oc_second', openChatId: undefined, chatName: 'Second chat',
    });
    const attempts: string[] = [];
    let releaseSecondThird: (() => void) | undefined;
    const secondThird = new Promise<void>(resolve => { releaseSecondThird = () => resolve(); });
    const run = watched({
      poll: since => start(since) ?? (since === 'c0'
        ? { cursor: 'c1', messages: [first, second] } : { cursor: since, messages: [] }),
    }, async received => {
      attempts.push(received.eventId);
      if (received.eventId === second.eventId
          && attempts.filter(id => id === second.eventId).length === 3) await secondThird;
      throw new Error(`fixture_busy_${received.eventId}`);
    });
    run.poller.start();
    try {
      await vi.waitFor(() => expect(attempts.filter(id => id === second.eventId)).toHaveLength(3), { timeout: 4_000 });
      // The third attempt is still in flight, so the second event has not had
      // its own 60-second window and must not inherit the first one's outcome.
      expect(run.unansweredEvents).toEqual([first.eventId]);
      expect(run.unansweredEvents).not.toContain(second.eventId);
    } finally {
      releaseSecondThird?.();
      await run.poller.stop();
    }
  });

  it('shows that it is still at it with every handled message of a large batch', async () => {
    const batch = [1, 2, 3].map(index => message({ eventId: `e${index}`, providerMessageId: `om_${index}`, openMessageId: `om_${index}` }));
    const run = watched({ poll: since => since === 'now' ? { cursor: 'c0', messages: batch } : { cursor: since, messages: [] } }, async () => {});
    run.poller.start();
    try {
      await vi.waitFor(() => expect(run.reports).toContain('ok'), { timeout: 4_000 });
      expect(run.reports.slice(0, run.reports.indexOf('ok'))).toEqual(['working', 'working', 'working', 'working']);
    } finally { await run.poller.stop(); }
  });

  it('keeps the first messages after a start while handling them fails', async () => {
    const first = message({ eventId: 'first', providerMessageId: 'om_first', openMessageId: 'om_first' });
    const delivered: string[] = [];
    let polls = 0;
    const run = watched({
      // Only a poll that is waiting when the message arrives gets it.
      poll: since => since === 'now' && ++polls === 1 ? { cursor: 'c1', messages: [first] } : { cursor: since, messages: [] },
    }, async (received, now) => {
      if (now - NOW < 45_000) throw new Error('fixture_busy');
      delivered.push(received.openMessageId!);
    });
    run.poller.start();
    try { await vi.waitFor(() => expect(delivered).toEqual(['om_first']), { timeout: 4_000 }); } finally { await run.poller.stop(); }
  });

  it('does not give up on a message because the poller was stopped', async () => {
    const only = message({ eventId: 'only', providerMessageId: 'om_only', openMessageId: 'om_only' });
    let fail: (() => void) | undefined;
    const run = watched({
      poll: since => start(since) ?? (since === 'c0' ? { cursor: 'c1', messages: [only] } : { cursor: since, messages: [] }),
    }, async (_message, now) => {
      if (now - NOW < 2 * MINUTE) throw new Error('fixture_busy');
      return new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('fixture_cut_off')); });
    }, { sleep: async (ms: number) => { run.clock.now += Math.max(ms, MINUTE); return true; } });
    run.poller.start();
    await vi.waitFor(() => expect(fail).toBeDefined(), { timeout: 4_000 });
    const stopped = run.poller.stop();
    fail!();
    await stopped;
    expect(run.unanswered).toEqual([]);
  });

  it('reports a plugin that is not available, and that it is back', async () => {
    const run = watched({ bridges: now => now - NOW < 10 * MINUTE ? [{ ...reader, ready: false }] : [reader] }, async () => {});
    run.poller.start();
    try { await vi.waitFor(() => expect(run.states).toEqual(['plugin_unavailable', 'ok']), { timeout: 4_000 }); } finally { await run.poller.stop(); }
  });

  it('reports a plugin whose reads keep failing', async () => {
    const run = watched({ poll: () => ({ code: 'inbound_unavailable' }) }, async () => {});
    run.poller.start();
    try { await vi.waitFor(() => expect(run.states).toEqual(['plugin_unavailable']), { timeout: 4_000 }); } finally { await run.poller.stop(); }
  });

  it('reports a plugin signed in as somebody else instead of skipping its messages', async () => {
    const handled = vi.fn(async (_data: unknown, ctx: { ingressAdmission?: { admitted: boolean } }) => { ctx.ingressAdmission!.admitted = true; });
    const personal = { enabled: true, targetBotAppId: 'cli_target', transport: 'platform', inboundTransport: 'plugin' } as const;
    let account = 'ou_somebody_else';
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target', resolveMode: () => mode(personal), ownsSession: () => false,
      handleNewTopic: handled, handleThreadReply: handled,
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW, isKnownOwnerEcho: () => false },
    });
    const run = watched({
      poll: since => start(since) ?? (since === 'c0' ? { cursor: 'c1', messages: [message()] } : { cursor: since, messages: [] }),
    }, async inbound => deliver(inbound, { pluginId: 'reader', self: { openId: account } }), { readConfig: () => personal });
    run.poller.start();
    try {
      await vi.waitFor(() => expect(run.clock.now - NOW).toBeGreaterThan(20 * MINUTE), { timeout: 4_000 });
      expect(run.states).toEqual(['ok', 'plugin_account']);
      expect(run.unanswered).toEqual([]);
      expect(handled).not.toHaveBeenCalled();
      account = 'ou_owner';
      await vi.waitFor(() => expect(run.states).toEqual(['ok', 'plugin_account', 'ok']), { timeout: 4_000 });
      expect(handled).toHaveBeenCalledOnce();
    } finally { await run.poller.stop(); }
  });

  it.each([
    { name: 'reading is switched off', config: { enabled: false }, expected: 'off' },
    { name: 'automatic selection can read without a plugin', config: { transport: 'platform', inboundTransport: 'auto' }, expected: 'off' },
    { name: 'a plugin was asked for explicitly', config: { transport: 'platform', inboundTransport: 'plugin' }, expected: 'plugin_unavailable' },
    { name: 'the plugin in use went offline', config: { transport: 'platform', inboundTransport: 'auto' }, bridges: [{ ...reader, ready: false }], expected: 'plugin_unavailable' },
  ])('tells a missing plugin from one that is not needed: $name', async ({ config, bridges = [], expected }) => {
    const run = watched({ bridges: () => bridges }, async () => {}, {
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', ...config }),
    });
    run.poller.start();
    try { await vi.waitFor(() => expect(run.states).toEqual([expected])); } finally { await run.poller.stop(); }
  });
});
