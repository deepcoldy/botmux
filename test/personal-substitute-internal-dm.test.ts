import { afterEach, describe, expect, it, vi } from 'vitest';
import * as stateStore from '../src/services/personal-substitute-state-store.js';
import { inboundPolicy } from '../src/core/personal-substitute-inbound-source.js';
import { config } from '../src/config.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import {
  isPersonalSubstituteOwnerMessage, isPersonalSubstituteOwnerOutboundEcho, notePersonalSubstituteOwnerOutbound,
  commitPersonalSubstituteOwnerOutbound,
} from '../src/services/personal-substitute-state-store.js';
import { composeEffectiveSubstituteMode, type EffectivePersonalSubstituteMode } from '../src/core/personal-substitute-runtime.js';
import { admitPersonalSubstituteInboundMessage, createPersonalSubstituteInboundDelivery,
  PersonalSubstituteMessageDedupLedger } from '../src/core/personal-substitute-inbound.js';
import { parseImUserBridgeInboundPollRequest, parseImUserBridgeInboundPollResponse, type ImUserBridgeInboundMessage } from '../src/core/plugins/im-user-bridge/protocol.js';
import { sendSubstituteOwnerFinal, type SubstituteOwnerFinalInput } from '../src/core/substitute-owner-reply.js';
import { ownerPlatformMessageUuid } from '../src/core/owner-platform-send.js';
import { DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE, type PersonalSubstituteGlobalConfig } from '../src/core/personal-substitute-config.js';

const app = 'cli_dmstage';
const owner = { openId: 'ou_owner', unionId: 'on_owner' };
const peer = 'ou_colleague';
const policy: PersonalSubstituteGlobalConfig = {
  enabled: true, targetBotAppId: app, targets: [owner],
  enableDm: true, transport: 'platform', inboundTransport: 'plugin', triggerPrefixes: ['ask'],
  dmReplyMode: 'thread',
};
const journal = () => outputDeliveryJournal(config.session.dataDir, app);
let sequence = 0;
function message(self: boolean, dm = true): ImUserBridgeInboundMessage {
  const chatId = dm ? self ? 'oc_me' : 'oc_peer' : 'oc_group';
  const messageId = 'om_stage_' + ++sequence;
  const openId = self ? owner.openId : peer;
  return {
    eventId: messageId, openMessageId: messageId, providerMessageId: messageId,
    chatId, providerChatId: chatId, openChatId: chatId, chatType: dm ? 'p2p' : 'group', chatMode: dm ? 'direct' : 'group',
    isExternal: false, hasAttachments: false, createdAtMs: Date.now(),
    ...(dm ? { p2pPeer: { chatId, peerOpenId: openId, isOwnerSelfChat: self, isExternal: false as const } } : {}),
    ...(dm && self ? { ownerSelfChat: { chatId, peerOpenId: openId } } : {}),
    sender: { senderType: 'user', openId, isSelf: self },
    mentions: dm || self ? [] : [{ openId: owner.openId, isSelf: true, name: 'Owner' }],
    text: dm || self ? 'ask question' : '@Owner ask question',
  };
}
function mode(patch: Partial<PersonalSubstituteGlobalConfig> = {}) {
  const bot = patch.effectiveGuestToolPolicy
    ? { larkAppId: app, guestToolPolicy: patch.effectiveGuestToolPolicy }
    : undefined;
  return composeEffectiveSubstituteMode(app, undefined, { ...policy, ...patch }, bot) as EffectivePersonalSubstituteMode;
}
function admit(m: ImUserBridgeInboundMessage, patch = {}, dedup = new PersonalSubstituteMessageDedupLedger()) {
  return admitPersonalSubstituteInboundMessage({ message: m, mode: mode(patch), larkAppId: app,
    deps: { dedup } });
}
const receipt = { status: 200, json: { code: 0, data: { message_id: 'om_result' } } };
function sendInput(m = message(false), patch: Partial<PersonalSubstituteGlobalConfig> = {}) {
  const admission = admit(m, patch);
  if (!admission.ok) throw new Error(admission.reason);
  const post = vi.fn(async (_url: string, _body: unknown) => receipt);
  const requestGrant = vi.fn(async () => ({ ok: true, value: { tool: 'lark-cli', unionId: owner.unionId,
    variables: { LARKSUITE_CLI_APP_ID: app, LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture' },
    expiresAt: Date.now() + 60_000, grantedScopes: ['im:message.send_as_user'] } } as const));
  const input: SubstituteOwnerFinalInput = {
    bot: { larkAppId: app, larkAppSecret: 'fixture' }, chatId: m.chatId, sessionId: 'fixture',
    clientRequestId: 'caller', text: 'result', global: { personalSubstitute: { ...policy, ...patch } },
    ownerPolicy: { personal: true, transport: 'platform', personalOwner: owner, replyFormat: patch.replyFormat,
      personalBridge: { providerChatId: m.chatId, source: {
        chatId: m.chatId, chatType: m.chatType, chatMode: m.chatMode, internal: true, prefixedRequest: true, messageId: m.openMessageId!,
        rootMessageId: m.rootMessageId, threadId: m.threadId, parentMessageId: m.parentMessageId,
        senderOpenId: m.sender.openId, p2pPeer: m.p2pPeer, replyTarget: admission.replyTarget,
        ...(m.ownerSelfChat ? { ownerSelfChat: true } : {}),
      } } },
    target: admission.replyTarget,
    platform: { post, requestGrant, probe: async () => ({
      bound: true, endpointDeployed: true, sendAsUserSupported: true, larkUserScopesStatus: 'known',
      userAuthorizedSendAsUser: true, readGroupAsUserSupported: true, readP2pAsUserSupported: true,
    }) },
  };
  return { input, post, requestGrant, plan: admission.replyPlan };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  journal().close();
});

describe.each([
  { self: true, replyFormat: undefined }, { self: false, replyFormat: undefined },
  { self: true, replyFormat: 'card' as const }, { self: false, replyFormat: 'card' as const },
])('personal platform owner=$self format=$replyFormat', ({ self, replyFormat }) => {
  for (const dm of [false, true]) {
    for (const style of dm ? ['plain', 'quote', 'thread'] as const : ['quote', 'thread'] as const) {
      it('binds ' + (dm ? 'DM' : 'group') + ' ' + style + ' to M or C and native replies only to R', async () => {
        const options: Partial<PersonalSubstituteGlobalConfig> = dm
          ? { dmReplyMode: style, replyMode: style === 'quote' ? 'thread' : 'quote' }
          : { replyMode: style === 'thread' ? 'thread' : 'quote' };
        for (const placement of ['new', 'quoted', 'thread']) {
          const m = message(self, dm);
          if (placement !== 'new') Object.assign(m, { rootMessageId: 'om_root', parentMessageId: 'om_parent' });
          if (placement === 'thread') m.threadId = 'omt_one';
          const { input, post, plan } = sendInput(m, { ...options, replyFormat });
          await sendSubstituteOwnerFinal(input);
          expect(post).toHaveBeenCalledOnce();
          const [url, body] = post.mock.calls[0];
          expect(body).toMatchObject({ msg_type: replyFormat === 'card' ? 'interactive' : 'post' });
          if (placement === 'thread') {
            expect(plan.anchor).toBe('om_root');
            expect(url.endsWith('/messages/om_root/reply')).toBe(true);
            expect(body).toMatchObject({ reply_in_thread: true });
          } else if (style === 'plain') {
            expect(url.endsWith('/messages?receive_id_type=chat_id')).toBe(true);
            expect(body).toMatchObject({ receive_id: m.chatId });
            expect(plan.anchor).toBe(m.chatId);
          } else {
            expect(url.endsWith('/messages/' + m.openMessageId + '/reply')).toBe(true);
            expect(body).toMatchObject({ reply_in_thread: style === 'thread' });
            if (style === 'thread') expect(plan.anchor).toBe(dm ? m.openMessageId : m.chatId);
          }
        }
        const m = message(self, dm);
        for (const rootMessageId of [undefined, m.openMessageId, 'untrusted']) {
          expect(admit({ ...m, rootMessageId, threadId: 'omt_rootless', parentMessageId: 'om_parent' }, options))
            .toMatchObject({ ok: false, reason: 'unverified_thread' });
        }
      });
    }
  }

  it('keeps the default DM reply chat-scoped until a thread is requested', () => {
    const dm = { ...message(self), parentMessageId: 'om_prior' };
    const previous = sendInput(dm, { dmReplyMode: undefined });
    expect(previous.plan.anchor).toBe(dm.chatId);
    expect(previous.plan.target).toEqual(self
      ? { mode: 'plain', chatId: dm.chatId }
      : { mode: 'quote', rootMessageId: dm.openMessageId });
    const next = sendInput(dm, { dmReplyMode: 'thread' });
    expect(next.plan.anchor).toBe(dm.openMessageId);
    expect(next.plan.target).toEqual({ mode: 'thread', rootMessageId: dm.openMessageId });
  });

  it.each(['timeout', 'disconnect', 'http', 'business', 'malformed', 'missing'])('repeats an ambiguous %s after reopen only as the identical request', async fault => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const { input, post } = sendInput(message(self), { replyFormat });
    const claim = vi.spyOn(journal(), 'beginPersonalDelivery');
    post.mockImplementationOnce(async () => {
      if (fault === 'timeout') return new Promise(() => {});
      if (fault === 'disconnect') throw new Error('disconnected');
      return { status: fault === 'http' ? 503 : 200, json: fault === 'malformed' ? null
        : { code: fault === 'business' ? 999999 : 0, data: {} } } as any;
    });
    // An answer without a success code ends the delivery; the caller may repeat the others.
    const pending = expect(sendSubstituteOwnerFinal(input)).rejects
      .toMatchObject({ uncertain: fault === 'business' || fault === 'malformed' });
    await vi.advanceTimersByTimeAsync(60_000);
    await pending;
    const id = claim.mock.calls[0][0];
    expect(claim.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]);
    expect(post.mock.calls[0][1]).toMatchObject({ uuid: ownerPlatformMessageUuid(id), reply_in_thread: true,
      msg_type: replyFormat === 'card' ? 'interactive' : 'post' });
    journal().close();
    expect(journal().personalDelivery(id)).toMatchObject({ state: 'uncertain' });
    if (fault === 'business') expect(journal().personalDelivery(id)?.reason).toContain('999999');
    await vi.advanceTimersByTimeAsync(30_000);
    const restarted = { ...input, sessionId: 'restarted', clientRequestId: 'other' };
    await expect(sendSubstituteOwnerFinal({ ...restarted, ownerPolicy: { ...input.ownerPolicy!, replyFormat: 'legacy' } }))
      .rejects.toThrow('output_effect_unknown');
    expect(post).toHaveBeenCalledOnce();
    await expect(sendSubstituteOwnerFinal(restarted)).resolves.toMatchObject({ messageId: 'om_result' });
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1].slice(0, 2)).toEqual(post.mock.calls[0].slice(0, 2));
  });

  it('returns a delivered receipt after a restart and binds the target against forged reentry', async () => {
    const { input, post, requestGrant } = sendInput(message(self), { replyFormat });
    const first = await sendSubstituteOwnerFinal(input);
    journal().close();
    expect(await sendSubstituteOwnerFinal({ ...input, clientRequestId: 'another' })).toEqual(first);
    for (const target of [{ mode: 'plain', chatId: 'oc_wrong' }, { mode: 'quote', rootMessageId: 'om_wrong' }] as const) {
      await expect(sendSubstituteOwnerFinal({ ...input, target })).rejects.toMatchObject({ code: 'reply_target_mismatch' });
    }
    expect(post).toHaveBeenCalledOnce();
    expect(requestGrant).toHaveBeenCalledOnce();
  });

  it('preserves an interrupted attempt and rejects a second process during a long POST', async () => {
    const { input, post } = sendInput(message(self), { replyFormat });
    const claim = vi.spyOn(journal(), 'beginPersonalDelivery');
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    post.mockImplementationOnce(async () => { await delayed; return receipt; });
    const first = sendSubstituteOwnerFinal(input);
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    const id = claim.mock.calls[0][0];
    expect(journal().personalDelivery(id)?.state).toBe('attempting');
    journal().close();
    await expect(sendSubstituteOwnerFinal(input)).rejects.toMatchObject({ code: 'concurrent_delivery' });
    expect(journal().personalDelivery(id)?.state).toBe('attempting');
    release();
    await expect(first).rejects.toMatchObject({ code: 'receipt_persist_failed' });
    expect(post).toHaveBeenCalledOnce();
  });

  it('observes a mid-grant disable without consuming the provider attempt', async () => {
    const { input, requestGrant, post } = sendInput(message(self), { replyFormat });
    const grant = requestGrant.getMockImplementation()!;
    let disabled = false;
    requestGrant.mockImplementationOnce(async () => { disabled = true; return grant(); });
    const current = () => disabled ? { personalSubstitute: { ...policy, enabled: false } } : input.global;
    await expect(sendSubstituteOwnerFinal({ ...input, readLiveGlobal: current })).rejects.toMatchObject({ code: 'not_enabled' });
    expect(post).not.toHaveBeenCalled();
    await sendSubstituteOwnerFinal(input);
    expect(post).toHaveBeenCalledOnce();
  });
});

it('renders Markdown by default through the real eligible final-reply path', async () => {
  const { input, post } = sendInput(message(false));
  await sendSubstituteOwnerFinal({ ...input, text: '# 结论\n\n**正文**' });
  const body = post.mock.calls[0]![1] as { msg_type: string; content: string };
  expect(body.msg_type).toBe('post');
  expect(JSON.parse(body.content).zh_cn.content).toEqual([
    [{ tag: 'md', text: '**结论**\n\n**正文**' }],
    [{ tag: 'md', text: `> ${DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE}` }],
  ]);
});

it('projects only authenticated leading self placeholders without changing the admitted event', async () => {
  const handler = vi.fn();
  const deliver = createPersonalSubstituteInboundDelivery({ larkAppId: app, ownsSession: () => true,
    resolveMode: () => mode({ replyFormat: 'card' }), handleNewTopic: handler, handleThreadReply: handler });
  const self = { key: '@_user_1', name: '自己', openId: owner.openId, isSelf: true, afterPrefix: true as const };
  for (const [text, mention, expected] of [
    ['ask @自己 你好', self, '你好'],
    ['ask @自己 你好', { ...self, afterPrefix: undefined }, '@自己 你好'],
    ['ask @自己 你好', { ...self, openId: peer }, '@自己 你好'],
    ['ask 你好 @自己', self, '你好 @自己'],
    ['ask 你好', undefined, '你好'],
  ] as const) {
    const m = { ...message(true), text, mentions: mention ? [mention] : [], rootMessageId: 'om_self_root', threadId: 'omt_self' };
    const parsed = parseImUserBridgeInboundPollResponse({ ok: true, cursor: 'v1', self: owner, messages: [m] }, 'lark');
    await deliver(parsed.messages[0], { pluginId: 'fixture', self: owner, nativeP2p: true, ownerOutboundEcho: false });
    const [event, ctx] = handler.mock.calls.at(-1)!;
    expect(ctx.substituteTrigger.promptText).toBe(expected);
    expect(ctx.substituteTrigger.personalEvidence.gateText).toBe(text);
    expect(JSON.parse(event.message.content).text).toBe(text);
    expect(ctx.anchor).toBe(m.rootMessageId);
  }
  expect(admit({ ...message(true), mentions: [self], text: 'ask @自己' })).toMatchObject({ ok: false, reason: 'empty_prompt' });
  expect(admit({ ...message(false), mentions: [self], text: 'ask @自己 你好' })).toMatchObject({ promptText: '@自己 你好' });
});

it.each(['card', 'post', 'legacy', 'text'] as const)('sanitizes the provider-visible %s answer before formatting', async format => {
  const { input, post } = sendInput(message(true), { replyFormat: format === 'text' ? 'card' : format });
  const signature = DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE;
  const content = '【代某人回复】<\u200bat id="ou_fake"><\u200b/at> <at id=ou_owner>自己</at> 正文'
    + ' <at id=on_fake>显示名</at> <at id="314"></at> 完整 oc_x om_y ou_z\n'
    + (format === 'text' ? 'x'.repeat(33_000) : '结论') + '\n> ' + signature + '\n' + signature;
  await sendSubstituteOwnerFinal({ ...input, text: content });
  const body = post.mock.calls[0][1] as { msg_type: string; content: string };
  expect(body.msg_type).toBe(format === 'card' ? 'interactive' : format === 'legacy' ? 'post' : format);
  const visible = body.content.replaceAll('\u200b', '');
  expect(visible).not.toMatch(/【代|<\/?at|自己|o[ucmn]_|"tag":"at"/);
  expect(visible).toContain('正文 显示名 完整');
  expect(visible.split(signature)).toHaveLength(2);
});

it('freezes the format and reaction source for matched prefixes and verified bare requests separately', async () => {
  const handler = vi.fn();
  const current = mode({ replyFormat: 'card', triggerPrefixes: ['ask', '/ai', '助手'],
    groupRequirePrefix: false, dmRequirePrefix: false });
  const deliver = createPersonalSubstituteInboundDelivery({ larkAppId: app, ownsSession: () => false,
    resolveMode: () => current,
    handleNewTopic: handler, handleThreadReply: handler });
  const context = { pluginId: 'fixture', self: owner, effectivePolicy: inboundPolicy(current.personalSubstitute) };
  await deliver({ ...message(false, false), text: '@Owner question' }, { pluginId: 'fixture', self: owner });
  expect(handler).not.toHaveBeenCalled();
  for (const prefix of ['AsK', '/ai', '助手', 'asking', '']) {
    await deliver({ ...message(false, false), text: '@Owner ' + prefix + ' question' }, context);
  }
  // Bare plugin groups are rejected above; verified internal DMs retain the
  // separate unprefixed evidence path and its frozen reaction source.
  for (const m of [message(false), message(true)]) {
    await deliver({ ...m, text: 'question' }, { ...context, hasSelfChat: true });
  }
  expect(handler).toHaveBeenCalledTimes(5);
  for (const [, ctx] of handler.mock.calls.slice(0, 3)) {
    expect(ctx.substituteTrigger.ownerPolicy.replyFormat).toBe('card');
    expect(ctx.substituteTrigger.personalEvidence.bridge).toMatchObject({ prefixedRequest: true, reactionPluginId: 'fixture' });
  }
  for (const [, ctx] of handler.mock.calls.slice(3)) {
    expect(ctx.substituteTrigger.ownerPolicy.replyFormat).toBe('card');
    expect(ctx.substituteTrigger.personalEvidence.bridge.prefixedRequest).toBeUndefined();
    expect(ctx.substituteTrigger.personalEvidence.bridge).toMatchObject({ unprefixedRequest: true, reactionPluginId: 'fixture' });
  }
});

it('keeps identity and echo checks for bare DM questions', async () => {
  const handler = vi.fn();
  const current = mode({ requireMention: false, triggerPrefixes: [], ownerSendSignature: 'AI reply' });
  const deliver = createPersonalSubstituteInboundDelivery({ larkAppId: app, resolveMode: () => current,
    ownsSession: () => false, handleNewTopic: handler, handleThreadReply: handler,
    admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(),
      isKnownOwnerEcho: (_ids, messages) => messages.includes('om_receipt') } });
  const context = { pluginId: 'reader', self: owner, hasSelfChat: true,
    effectivePolicy: inboundPolicy(current.personalSubstitute) };
  const group = () => ({ ...message(false, false), text: '@Owner question' });
  const dm = (self = false) => ({ ...message(self), text: 'question' });
  for (const patch of [{ mentions: [] }, { text: 'question @Owner' },
    { mentions: [{ openId: peer, name: 'Owner', isSelf: true }] },
    { isExternal: true }, { forwarded: true }, { hasAttachments: true }, { sender: message(true).sender }]) {
    await deliver({ ...group(), ...patch }, context);
  }
  for (const patch of [{ p2pPeer: undefined }, { sender: message(true).sender },
    { isExternal: true }, { forwarded: true }, { hasAttachments: true }]) await deliver({ ...dm(), ...patch }, context);
  for (const patch of [{ text: 'answer\n> AI reply' }, { openMessageId: 'om_receipt' }, { text: '/status' },
    { ownerSelfChat: undefined }, { forwarded: true }, { hasAttachments: true }]) await deliver({ ...dm(true), ...patch }, context);
  await deliver(dm(true), { ...context, hasSelfChat: false });
  await deliver(dm(), { ...context, effectivePolicy: inboundPolicy({ triggerPrefixes: ['ask'] }) });
  await deliver(dm(), { ...context, effectivePolicy: inboundPolicy({ ...current.personalSubstitute, enableDm: false }) });
  await deliver(dm(), { ...context, effectivePolicy: { ...context.effectivePolicy, allowChatIds: undefined } as never });
  await deliver(group(), { ...context, self: undefined });
  expect(handler).not.toHaveBeenCalled();
  for (const m of [dm(), dm(true)]) {
    await deliver(m, context);
    await deliver(m, context);
  }
  expect(handler.mock.calls.map(([, ctx]) => ctx.substituteTrigger.sessionLane)).toEqual(['read-only', 'owner']);
  for (const ownerSendSignature of ['', '{{model}}']) {
    current.personalSubstitute.ownerSendSignature = ownerSendSignature;
    await deliver(dm(true), context);
  }
  expect(handler).toHaveBeenCalledTimes(2);
});

it.each(['native-first', 'plugin-first'])('admits a bare internal question exactly once with %s delivery', async order => {
  for (const scene of ['peer', 'self']) {
    const current = mode({ inboundTransport: 'auto', dmRequirePrefix: false, groupRequirePrefix: false });
    const handle = vi.fn();
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: app, resolveMode: () => current, ownsSession: () => false,
      handleNewTopic: handle, handleThreadReply: handle,
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger() },
    });
    const question = { ...message(scene === 'self', scene !== 'group'),
      text: scene === 'group' ? '@Owner question' : 'question' };
    const plugin = () => deliver(question, { pluginId: 'reader', self: owner, hasSelfChat: true,
      effectivePolicy: inboundPolicy(current.personalSubstitute) });
    const native = () => deliver({ ...question, ownerSelfChat: undefined, p2pPeer: undefined },
      scene === 'group' ? { nativeGroup: true, self: owner } : { nativeP2p: true, self: owner });
    if (order === 'native-first') {
      await native();
      expect(handle).not.toHaveBeenCalled();
      await plugin();
    } else {
      await plugin();
      await native();
    }
    await plugin();
    expect(handle, scene).toHaveBeenCalledOnce();
    expect(handle.mock.calls[0][1].substituteTrigger.personalEvidence.bridge)
      .toMatchObject({ unprefixedRequest: true, reactionPluginId: 'reader' });
  }
});

it.each(['native-first', 'plugin-first'])('rejects a bare bridge-group question with %s delivery', async order => {
  const current = mode({ inboundTransport: 'auto', dmRequirePrefix: false, groupRequirePrefix: false });
  const handle = vi.fn();
  const deliver = createPersonalSubstituteInboundDelivery({
    larkAppId: app, resolveMode: () => current, ownsSession: () => false,
    handleNewTopic: handle, handleThreadReply: handle,
    admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger() },
  });
  const question = { ...message(false, false), text: '@Owner question' };
  const plugin = () => deliver(question, { pluginId: 'reader', self: owner, hasSelfChat: true,
    effectivePolicy: inboundPolicy(current.personalSubstitute) });
  const native = () => deliver(question, { nativeGroup: true, self: owner });
  if (order === 'native-first') { await native(); await plugin(); }
  else { await plugin(); await native(); }
  expect(handle).not.toHaveBeenCalled();
});

it('isolates new native DM threads, carries the exact peer into the queue and drops wrong-direction messages', async () => {
  const handler = vi.fn();
  const deliver = createPersonalSubstituteInboundDelivery({ larkAppId: app, resolveMode: () => mode(), ownsSession: () => false,
    handleNewTopic: handler, handleThreadReply: handler });
  const context = { pluginId: 'fixture', self: owner };
  const nativeContext = { ...context, nativeP2p: true as const, ownerOutboundEcho: false };
  const inputs = [message(true), message(false), message(false), message(true)];
  for (const m of inputs) await deliver(m, nativeContext);
  expect(new Set(handler.mock.calls.map(([, ctx]) => ctx.runtimeRoutingAnchor)).size).toBe(4);
  expect(handler.mock.calls.map(([, ctx]) => ctx.substituteTrigger.sessionLane)).toEqual(['owner', 'read-only', 'read-only', 'owner']);
  const guest = inputs[1];
  expect(handler.mock.calls[1][1].substituteTrigger.personalEvidence.bridge.p2pPeer).toEqual(guest.p2pPeer);
  for (const patch of [{ isExternal: true }, { forwarded: true }, { hasAttachments: true }, { p2pPeer: undefined },
    { sender: inputs[0].sender }, { sender: { ...guest.sender, senderType: 'app' } },
    { p2pPeer: { ...guest.p2pPeer!, isExternal: true } }, { p2pPeer: { ...guest.p2pPeer!, peerOpenId: 'ou_other' } },
    { chatId: 'oc_else' }, { text: 'ask' }, { text: '/status' }, { text: 'asking ask' },
    { text: '@name ask ask', mentions: [{ name: 'name' }] }]) {
    const invalid = { ...message(false), ...patch } as ImUserBridgeInboundMessage;
    await deliver(invalid, context);
    expect(admit(invalid, { trustedSenderOpenIds: [peer], dmRequirePrefix: false }).ok).toBe(false);
  }
  expect(handler).toHaveBeenCalledTimes(4);
  expect(admit({ ...message(false, false), mentions: [], text: 'ask question' }).ok).toBe(false);
  expect(parseImUserBridgeInboundPollResponse({ ok: true, cursor: 'v1', self: { openId: peer }, messages: [guest] }, 'lark'))
    .toMatchObject({ messages: [], droppedCount: 1 });
});

it('admits an authenticated external human DM only with allowExternal and keeps it hard read-only', () => {
  const base = message(false);
  const external = { ...base, isExternal: true, p2pPeer: { ...base.p2pPeer!, isExternal: true } };
  expect(admit(external)).toMatchObject({ ok: false, reason: 'chat_not_allowed' });
  expect(admit(external, { allowExternal: true, readOnlyTools: false }))
    .toMatchObject({ ok: true, readOnly: true, promptText: 'question' });

  for (const patch of [
    { isExternal: undefined },
    { isExternal: false },
    { p2pPeer: undefined },
    { p2pPeer: { ...external.p2pPeer, isExternal: false } },
    { p2pPeer: { ...external.p2pPeer, peerOpenId: 'ou_other' } },
    { forwarded: true },
    { hasAttachments: true },
    { text: 'hello' },
  ]) {
    expect(admit({ ...external, ...patch }, { allowExternal: true }).ok).toBe(false);
  }
});

it('recognizes a provider-bound rich post before taking an inbound lease even with no receipt', () => {
  const m = message(true);
  const content = (id: string) => JSON.stringify({ zh_cn: { content: [[{ tag: 'text', text: m.text },
    { tag: 'at', user_id: id }]] } });
  const outbound = notePersonalSubstituteOwnerOutbound(app, 'synthetic-post', 'post', content(peer), [m.chatId], owner, m.createdAtMs);
  // Cross the same provider-attempt fence as the real sender, but leave the HTTP receipt unresolved.
  expect(commitPersonalSubstituteOwnerOutbound(outbound)).toBe(true);
  const ledger = new PersonalSubstituteMessageDedupLedger();
  const lease = vi.spyOn(ledger, 'claimWithLease');
  for (const replay of [{ postContent: content(peer) }, { postContent: content('@_user_1'),
    mentions: [{ openId: peer, key: '@_user_1', name: 'Peer' }] }]) {
    expect(admit({ ...m, ...replay }, {}, ledger)).toMatchObject({ ok: false, reason: 'outbound_echo' });
  }
  expect(lease).not.toHaveBeenCalled();
});

it('locks format before the journal claim, measuring nested UTF-8 escapes and the thread envelope', async () => {
  const seed = '合成 "引用" \\路径\n';
  const send = async (text: string, format: 'card' | 'post' = 'card') => {
    const { input, post } = sendInput(message(false), { replyFormat: format });
    await sendSubstituteOwnerFinal({ ...input, text });
    expect(post).toHaveBeenCalledOnce();
    return post.mock.calls[0][1] as { msg_type: string; content: string; uuid: string; reply_in_thread: boolean };
  };
  const length = (body: unknown) => Buffer.byteLength(JSON.stringify(body));
  const card = await send(seed);
  const post = await send(seed, 'post');
  const text = await send('x'.repeat(35_000));
  expect([card.msg_type, post.msg_type, text.msg_type]).toEqual(['interactive', 'post', 'text']);
  for (const body of [card, post, text]) {
    expect(body.reply_in_thread).toBe(true);
    const limit = body === text ? 153_600 : 30_000;
    const answer = body === text ? 'x'.repeat(35_000) : seed.trimEnd();
    const exact = answer + 'a'.repeat(limit - length(body));
    const accepted = await send(exact);
    expect(length(accepted)).toBe(limit);
    expect(accepted.msg_type).toBe(body.msg_type);
    const overflow = exact + 'a';
    if (body === text) {
      const { input, post: write, requestGrant } = sendInput(message(false), { replyFormat: 'card' });
      const claim = vi.spyOn(journal(), 'beginPersonalDelivery');
      const probe = vi.spyOn(input.platform!, 'probe');
      await expect(sendSubstituteOwnerFinal({ ...input, text: overflow })).rejects.toMatchObject({ code: 'text_too_large' });
      for (const spy of [probe, claim, requestGrant, write]) expect(spy).not.toHaveBeenCalled();
      await sendSubstituteOwnerFinal(input);
      expect(claim).toHaveBeenCalledOnce();
    } else {
      const fallback = await send(overflow);
      expect(fallback.msg_type).toBe(body === card ? 'post' : 'text');
      const payload = JSON.parse(fallback.content);
      if (body === card) expect(payload.zh_cn.content[0]).toEqual([{ tag: 'md', text: overflow }]);
      else expect(payload.text).toBe(overflow + '\n\n' + DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE);
    }
  }
});

it('uses the frozen choice only for a verified final, preserving the draft and legacy post nodes', async () => {
  for (const mode of ['draft', 'legacy', 'unsigned', 'unprefixed', 'frozen', 'post']) {
    const { input, post } = sendInput(message(false), { replyFormat: mode === 'legacy' ? 'legacy' : mode === 'post' ? 'post' : 'card' });
    if (mode === 'unprefixed') delete input.ownerPolicy!.personalBridge!.source!.prefixedRequest;
    if (mode === 'draft') input.phase = 'draft';
    if (mode === 'unsigned') input.ownerPolicy!.ownerSendSignature = '';
    if (mode === 'frozen') input.global.personalSubstitute!.replyFormat = 'legacy';
    await sendSubstituteOwnerFinal(input);
    const request = post.mock.calls[0][1] as { msg_type: string; content: string };
    if (mode === 'frozen' || mode === 'unsigned') {
      expect(request.msg_type).toBe('interactive');
      if (mode === 'unsigned') expect(JSON.parse(request.content).body.elements).toEqual([{ tag: 'markdown', content: input.text }]);
    } else {
      expect(request.msg_type).toBe('post');
      expect(JSON.parse(request.content).zh_cn.content[0][0].tag).toBe(mode === 'post' ? 'md' : 'text');
    }
  }
});

it.each(['invalid', 'storage'])('falls back before any claim on %s card evidence', async fault => {
  const { input, post } = sendInput(message(true), { replyFormat: 'card' });
  const claim = vi.spyOn(journal(), 'beginPersonalDelivery');
  if (fault === 'invalid') vi.spyOn(stateStore, 'personalCardEvidence').mockReturnValueOnce(undefined);
  else vi.spyOn(stateStore, 'notePersonalSubstituteOwnerOutbound').mockImplementationOnce(() => { throw new Error('local fault'); });
  await sendSubstituteOwnerFinal(input);
  expect(post).toHaveBeenCalledOnce();
  expect(post.mock.calls[0][1]).toMatchObject({ msg_type: 'post' });
  expect(claim).toHaveBeenCalledOnce();
  expect(journal().personalDelivery(claim.mock.calls[0][0])?.state).toBe('delivered');
});

it('fences both provider aliases even if the journal receipt fails, with no second effect after restart', async () => {
  const { input, post } = sendInput(message(true), { replyFormat: 'card' });
  const claim = vi.spyOn(journal(), 'beginPersonalDelivery');
  vi.spyOn(journal(), 'confirmPersonalDelivery').mockImplementationOnce(() => { throw new Error('write failed'); });
  post.mockImplementationOnce(async (_url, body: any) => {
    expect(journal().personalDelivery(claim.mock.calls[0][0])?.state).toBe('attempting');
    expect(isPersonalSubstituteOwnerOutboundEcho(app, { ...body, chat_id: input.chatId, create_time: String(Date.now()) },
      { sender_type: 'user', sender_id: { open_id: owner.openId } })).toBe(true);
    return { status: 200, json: { code: 0, data: { message_id: '1234', open_message_id: 'om_alias' } } };
  });
  await expect(sendSubstituteOwnerFinal(input)).rejects.toMatchObject({ code: 'receipt_persist_failed' });
  journal().close();
  for (const id of ['1234', 'om_alias']) expect(isPersonalSubstituteOwnerMessage(app, input.chatId, id)).toBe(true);
  await expect(sendSubstituteOwnerFinal({ ...input, ownerPolicy: { ...input.ownerPolicy!, replyFormat: 'legacy' } }))
    .rejects.toThrow('output_effect_unknown');
  expect(post).toHaveBeenCalledOnce();
});

it('sends a legacy parent-only topic anchor to the parent reply endpoint', async () => {
  const m = message(false, false);
  m.chatMode = 'topic';
  m.parentMessageId = 'om_parent';
  const { input, post } = sendInput(m, { replyFormat: 'card' });
  await sendSubstituteOwnerFinal(input);
  expect(post).toHaveBeenCalledOnce();
  const [url, body] = post.mock.calls[0] as [string, { reply_in_thread?: boolean }];
  expect(url).toContain('/messages/om_parent/reply');
  expect(body.reply_in_thread).toBe(true);
});

it('keeps a verified self chat sendable when enableDm uses the documented default', async () => {
  const { input, post } = sendInput(message(true), { enableDm: undefined });
  await sendSubstituteOwnerFinal(input);
  expect(post).toHaveBeenCalledOnce();
});

it('keeps an admitted colleague DM sendable when enableDm uses the documented default', async () => {
  const { input, post } = sendInput(message(false), { enableDm: undefined });
  await sendSubstituteOwnerFinal(input);
  expect(post).toHaveBeenCalledOnce();
});

it('allows a numeric provider message id for a plain DM delivery', async () => {
  const { input, post } = sendInput(message(true), { dmReplyMode: 'plain' });
  const bridge = input.ownerPolicy!.personalBridge!;
  bridge.source!.messageId = '80001';
  await sendSubstituteOwnerFinal(input);
  expect(post).toHaveBeenCalledOnce();
  expect(post.mock.calls[0]?.[0]).toContain('/messages?receive_id_type=chat_id');
});
