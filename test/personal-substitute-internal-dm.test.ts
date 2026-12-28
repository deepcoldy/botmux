import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { notePersonalSubstituteOwnerOutbound } from '../src/services/personal-substitute-state-store.js';
import { composeEffectiveSubstituteMode, type EffectivePersonalSubstituteMode } from '../src/core/personal-substitute-runtime.js';
import { admitPersonalSubstituteInboundMessage, createPersonalSubstituteInboundDelivery,
  PersonalSubstituteMessageDedupLedger } from '../src/core/personal-substitute-inbound.js';
import { parseImUserBridgeInboundPollResponse, type ImUserBridgeInboundMessage } from '../src/core/plugins/im-user-bridge/protocol.js';
import { sendSubstituteOwnerFinal, type SubstituteOwnerFinalInput } from '../src/core/substitute-owner-reply.js';
import { ownerPlatformMessageUuid } from '../src/core/owner-platform-send.js';
import type { PersonalSubstituteGlobalConfig } from '../src/core/personal-substitute-config.js';

const app = 'cli_dmstage';
const owner = { openId: 'ou_owner', unionId: 'on_owner' };
const peer = 'ou_colleague';
const policy: PersonalSubstituteGlobalConfig = {
  enabled: true, targetBotAppId: app, tieredAccessEnabled: true, targets: [owner],
  enableDm: true, transport: 'platform', inboundTransport: 'plugin', triggerPrefixes: ['ask'],
  chatScope: 'all', dmScope: 'all_internal_human', dmReplyMode: 'thread', chats: [],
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
function mode(patch = {}) {
  return composeEffectiveSubstituteMode(app, undefined, { ...policy, ...patch }) as EffectivePersonalSubstituteMode;
}
function admit(m: ImUserBridgeInboundMessage, patch = {}, dedup = new PersonalSubstituteMessageDedupLedger()) {
  return admitPersonalSubstituteInboundMessage({ message: m, mode: mode(patch), larkAppId: app,
    deps: { dedup, noteOwnerSpoke: vi.fn(), isPaused: () => false } });
}
const receipt = { status: 200, json: { code: 0, data: { message_id: 'om_result' } } };
function sendInput(m = message(false), patch = {}) {
  const admission = admit(m, patch);
  if (!admission.ok) throw new Error(admission.reason);
  const post = vi.fn(async (_url: string, _body: unknown) => receipt);
  const requestGrant = vi.fn(async () => ({ ok: true, value: { tool: 'lark-cli', unionId: owner.unionId,
    variables: { LARKSUITE_CLI_APP_ID: app, LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture' },
    expiresAt: Date.now() + 60_000, grantedScopes: ['im:message.send_as_user'] } } as const));
  const input: SubstituteOwnerFinalInput = {
    bot: { larkAppId: app, larkAppSecret: 'fixture' }, chatId: m.chatId, sessionId: 'fixture',
    clientRequestId: 'caller', text: 'result', global: { personalSubstitute: { ...policy, ...patch } },
    ownerPolicy: { personal: true, transport: 'platform', personalOwner: owner,
      personalBridge: { providerChatId: m.chatId, source: {
        chatId: m.chatId, chatType: m.chatType, chatMode: m.chatMode, internal: true, messageId: m.openMessageId!,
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

describe.each([true, false])('personal platform owner=%s', self => {
  for (const dm of [false, true]) {
    for (const style of dm ? ['plain', 'quote', 'thread'] : ['quote', 'thread']) {
      it('binds ' + (dm ? 'DM' : 'group') + ' ' + style + ' to M or C and native replies only to R', async () => {
        const options = dm ? { dmReplyMode: style, replyMode: style === 'quote' ? 'thread' : 'quote' } : { replyMode: style };
        for (const placement of ['new', 'quoted', 'thread']) {
          const m = message(self, dm);
          if (placement !== 'new') Object.assign(m, { rootMessageId: 'om_root', parentMessageId: 'om_parent' });
          if (placement === 'thread') m.threadId = 'omt_one';
          const { input, post, plan } = sendInput(m, options);
          await sendSubstituteOwnerFinal(input);
          expect(post).toHaveBeenCalledOnce();
          const [url, body] = post.mock.calls[0];
          if (placement === 'thread') {
            expect(plan.anchor).toBe('om_root');
            expect(url.endsWith('/messages/om_root/reply')).toBe(true);
            expect(body).toMatchObject({ reply_in_thread: true });
          } else if (style === 'plain') {
            expect(url.endsWith('/messages?receive_id_type=chat_id')).toBe(true);
            expect(body).toMatchObject({ receive_id: m.chatId });
            expect(plan.anchor).toBe(self ? m.chatId : m.rootMessageId ?? m.openMessageId);
          } else {
            expect(url.endsWith('/messages/' + m.openMessageId + '/reply')).toBe(true);
            expect(body).toMatchObject({ reply_in_thread: style === 'thread' });
            if (style === 'thread') expect(plan.anchor).toBe(m.openMessageId);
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

  it('preserves the old plain DM context until a thread is requested', () => {
    const dm = { ...message(self), parentMessageId: 'om_prior' };
    const previous = sendInput(dm, { dmReplyMode: undefined });
    expect(previous.plan.anchor).toBe(self ? dm.chatId : dm.parentMessageId);
    expect(previous.plan.target).toEqual({ mode: 'plain', chatId: dm.chatId });
    const next = sendInput(dm, { dmReplyMode: 'thread' });
    expect(next.plan.anchor).toBe(dm.openMessageId);
    expect(next.plan.target).toEqual({ mode: 'thread', rootMessageId: dm.openMessageId });
  });

  it.each(['timeout', 'disconnect', 'http', 'business', 'malformed', 'missing'])('never replays an ambiguous %s after reopen', async fault => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const { input, post, requestGrant } = sendInput(message(self));
    const claim = vi.spyOn(journal(), 'beginPersonalDelivery');
    post.mockImplementationOnce(async () => {
      if (fault === 'timeout') return new Promise(() => {});
      if (fault === 'disconnect') throw new Error('disconnected');
      return { status: fault === 'http' ? 503 : 200, json: fault === 'malformed' ? null
        : { code: fault === 'business' ? 999999 : 0, data: {} } } as any;
    });
    const pending = expect(sendSubstituteOwnerFinal(input)).rejects.toMatchObject({ uncertain: true });
    await vi.advanceTimersByTimeAsync(60_000);
    await pending;
    const id = claim.mock.calls[0][0];
    expect(claim.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]);
    expect(post.mock.calls[0][1]).toMatchObject({ uuid: ownerPlatformMessageUuid(id), reply_in_thread: true });
    journal().close();
    expect(journal().personalDelivery(id)).toMatchObject({ state: 'uncertain' });
    if (fault === 'business') expect(journal().personalDelivery(id)?.reason).toContain('999999');
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(sendSubstituteOwnerFinal({ ...input, sessionId: 'restarted', clientRequestId: 'other' }))
      .rejects.toMatchObject({ uncertain: true });
    expect(post).toHaveBeenCalledOnce();
    expect(requestGrant).toHaveBeenCalledOnce();
  });

  it('returns a delivered receipt after a restart and binds the target against forged reentry', async () => {
    const { input, post, requestGrant } = sendInput(message(self));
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
    const { input, post } = sendInput(message(self));
    const claim = vi.spyOn(journal(), 'beginPersonalDelivery');
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    post.mockImplementationOnce(async () => { await delayed; return receipt; });
    const first = sendSubstituteOwnerFinal(input);
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    const id = claim.mock.calls[0][0];
    expect(journal().personalDelivery(id)?.state).toBe('attempting');
    journal().close();
    await expect(sendSubstituteOwnerFinal(input)).rejects.toMatchObject({ uncertain: true });
    expect(journal().personalDelivery(id)?.state).toBe('uncertain');
    release();
    await expect(first).rejects.toMatchObject({ uncertain: true });
    expect(post).toHaveBeenCalledOnce();
  });

  it('observes a mid-grant exclusion without consuming the provider attempt', async () => {
    const { input, requestGrant, post } = sendInput(message(self));
    const grant = requestGrant.getMockImplementation()!;
    let blocked = false;
    requestGrant.mockImplementationOnce(async () => { blocked = true; return grant(); });
    const current = () => blocked ? { personalSubstitute: { ...policy, excludedChats: [input.chatId] } } : input.global;
    await expect(sendSubstituteOwnerFinal({ ...input, readLiveGlobal: current })).rejects.toMatchObject({ code: 'not_enabled' });
    expect(post).not.toHaveBeenCalled();
    await sendSubstituteOwnerFinal(input);
    expect(post).toHaveBeenCalledOnce();
  });
});

it('isolates DM roots and author lanes, carries the exact peer into the queue and drops wrong-direction messages', async () => {
  const handler = vi.fn();
  const deliver = createPersonalSubstituteInboundDelivery({ larkAppId: app, resolveMode: () => mode(), ownsSession: () => false,
    handleNewTopic: handler, handleThreadReply: handler, admissionDeps: { noteOwnerSpoke: vi.fn() } });
  const context = { pluginId: 'fixture', self: owner };
  const inputs = [message(true), message(false), message(false), message(true)];
  for (const m of inputs) await deliver(m, context);
  expect(new Set(handler.mock.calls.map(([, ctx]) => ctx.runtimeRoutingAnchor)).size).toBe(4);
  expect(handler.mock.calls.map(([, ctx]) => ctx.substituteTrigger.sessionLane)).toEqual(['owner', 'read-only', 'read-only', 'owner']);
  const guest = inputs[1];
  expect(handler.mock.calls[1][1].substituteTrigger.personalEvidence.bridge.p2pPeer).toEqual(guest.p2pPeer);
  for (const patch of [{ isExternal: true }, { forwarded: true }, { hasAttachments: true }, { p2pPeer: undefined },
    { sender: inputs[0].sender }, { sender: { ...guest.sender, senderType: 'app' } },
    { p2pPeer: { ...guest.p2pPeer!, isExternal: true } }, { p2pPeer: { ...guest.p2pPeer!, peerOpenId: 'ou_other' } },
    { chatId: 'oc_else' }, { text: 'ask' }, { text: '/ok' }, { text: 'asking ask' },
    { text: '@name ask ask', mentions: [{ name: 'name' }] }]) {
    const invalid = { ...message(false), ...patch } as ImUserBridgeInboundMessage;
    await deliver(invalid, context);
    expect(admit(invalid, { trustedSenderOpenIds: [peer], dmRequirePrefix: false }).ok).toBe(false);
  }
  expect(handler).toHaveBeenCalledTimes(4);
  expect(admit(guest, { excludedChats: [guest.chatId] }).ok).toBe(false);
  expect(admit({ ...message(false, false), mentions: [], text: 'ask question' }).ok).toBe(false);
  expect(parseImUserBridgeInboundPollResponse({ ok: true, cursor: 'v1', self: { openId: peer }, messages: [guest] }, 'lark'))
    .toMatchObject({ messages: [], droppedCount: 1 });
});

it('recognizes a provider-bound rich post before taking an inbound lease even with no receipt', () => {
  const m = message(true);
  const content = (id: string) => JSON.stringify({ zh_cn: { content: [[{ tag: 'text', text: m.text },
    { tag: 'at', user_id: id }]] } });
  notePersonalSubstituteOwnerOutbound(app, 'synthetic-post', 'post', content(peer), [m.chatId], owner, m.createdAtMs);
  const ledger = new PersonalSubstituteMessageDedupLedger();
  const lease = vi.spyOn(ledger, 'claimWithLease');
  for (const replay of [{ postContent: content(peer) }, { postContent: content('@_user_1'),
    mentions: [{ openId: peer, key: '@_user_1', name: 'Peer' }] }]) {
    expect(admit({ ...m, ...replay }, {}, ledger)).toMatchObject({ ok: false, reason: 'outbound_echo' });
  }
  expect(lease).not.toHaveBeenCalled();
});
