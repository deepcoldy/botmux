import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decideGuestTask, handleTieredTurn, startGuestGovernance } from '../src/core/guest-governance/daemon.js';
import { cardDecision, topicDecision } from '../src/core/guest-governance/ingress.js';
import { SubstituteOwnerSendError } from '../src/core/substitute-owner-reply.js';
import type { GuestAgentRequest } from '../src/core/guest-governance/workflow.js';
import { planPersonalReplyForAdmission } from '../src/core/personal-substitute-reply-plan.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';

const state = vi.hoisted(() => ({
  app: 'cli_guest', dataDir: '', external: false, paused: false, live: true, model: 'fixture',
  allInternal: false, humanDm: false, allowExternal: false, react: vi.fn(), notice: vi.fn(), reminderSec: undefined as number | undefined,
  reply: vi.fn(), agent: vi.fn(), answer: vi.fn(), ask: vi.fn(), execute: vi.fn(), load: vi.fn(), botLookup: vi.fn(),
}));
vi.mock('../src/config.js', () => ({ config: { session: state } }));
vi.mock('../src/bot-registry.js', () => ({
  getBot: () => ({ config: { larkAppId: state.app, cliId: 'codex-app', model: state.model } }),
}));
vi.mock('../src/global-config.js', () => ({
  readGlobalConfig: () => ({ personalSubstitute: { enabled: true, targetBotAppId: state.app, progressReminderSec: state.reminderSec,
    ...(state.allInternal ? { chatScope: 'all', allowExternal: false,
      transport: 'platform', inboundTransport: 'plugin', enableDm: true } : {}),
    ...(state.humanDm ? { chatScope: 'all', dmReplyMode: 'thread', allowExternal: state.allowExternal,
      transport: 'platform', inboundTransport: 'plugin', enableDm: true } : {}),
    tieredAccessEnabled: state.live, targets: [{ openId: 'ou_owner' }] } }),
}));
vi.mock('../src/services/substitute-chat-toggle-store.js', () => ({ isSubstituteEnabledForChat: () => true }));
vi.mock('../src/services/personal-substitute-state-store.js', () => ({ isPersonalSubstituteChatPaused: () => state.paused }));
vi.mock('../src/services/guest-native/agent.js', () => ({ runNativeGuest: (...args: any[]) => state.agent(...args) }));
vi.mock('../src/core/guest-governance/bindings.js', () => ({
  guestRuntime: () => ({ authHome: 'isolated-model', executable: 'fixture' }),
  loadGuestBindings: async () => {
    await state.load();
    return { revision: '1', tools: () => ({
      names: ['modify'],
      inspect: () => ({ effect: 'write', description: 'write', revision: 'v1' }),
      execute: state.execute,
    }) };
  },
}));
vi.mock('../src/core/plugins/im-user-bridge/gateway.js', () => ({
  createImUserBridgeGateway: () => ({ react: state.react }),
}));
vi.mock('../src/core/substitute-owner-reply.js', async () => ({
  personalSubstituteReminders: new (await import('../src/core/personal-substitute-reminder.js')).PersonalSubstituteReminders(
    async input => { input.assertCurrent?.(); return state.notice(input); },
  ),
  SubstituteOwnerSendError: class extends Error { uncertain = true; },
  sendSubstituteOwnerFinal: (input: any) => { input.assertCurrent(); return state.answer(input); },
}));
vi.mock('../src/im/lark/client.js', () => {
  const text = (id: string, root = 'om_topic') => ({ message_id: id, root_id: root, chat_id: 'oc_test',
    msg_type: 'text', body: { content: JSON.stringify({ text: 'visible-' + id }) } });
  return {
    replyMessage: (...args: any[]) => state.reply(...args),
    getChatRoutingFacts: async () => { state.botLookup(); return { external: state.external, mode: 'group' }; },
    getMessageDetail: async (_: string, id: string) => {
      state.botLookup();
      return { items: [text(id, id === 'om_foreign' ? 'om_other' : 'om_topic')] };
    },
    listThreadMessages: async () => { state.botLookup(); return [text('om_recent'), text('om_offtopic', 'om_other')]; },
    sendUserMessageReceipt: (...args: any[]) => state.ask(...args),
    sendUserMessage: vi.fn(),
  };
});

const input = (sender: string, text = 'investigate', messageId = 'om_input') => {
  const data = { sender: { sender_type: 'user', sender_id: { open_id: sender } },
    message: { chat_type: 'group', message_type: 'text', chat_id: 'oc_test', root_id: 'om_topic', message_id: messageId,
      parent_id: 'om_quote', content: JSON.stringify({ text }) } };
  const ctx: RoutingContext = {
    tieredSubstitute: true, chatId: 'oc_test', chatType: 'group', scope: 'thread', messageId, anchor: 'om_topic',
    larkAppId: state.app, ingressAdmission: { admitted: false },
    substituteTrigger: { disclosure: 'prefix', target: { openId: 'ou_owner' }, personalSubstitute: true, promptText: text,
      ownerPolicy: { personal: true, transport: 'plugin' }, sessionLane: sender === 'ou_owner' ? 'owner' : 'read-only',
      personalEvidence: { chatType: 'group', messageId, sender: { openId: sender, senderType: 'user' },
        targetMentioned: true, gateText: text, keywordText: text } },
  };
  return { data, ctx };
};
const write = { tool: 'modify', target: 'repository', parameters: { branch: 'release' } };
const approve = async (callIndex = 0) => {
  const card = JSON.parse(state.ask.mock.calls[callIndex][2]);
  const decision = cardDecision(state.app, { operator: { open_id: 'ou_owner' },
    context: { open_chat_id: 'oc_dm', open_message_id: 'om_card' }, action: { value: card.elements[1].actions[0].value } })!;
  return decideGuestTask(decision.id, decision.input);
};
let close: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(state, { external: false, live: true, paused: false, model: 'fixture', allInternal: false, humanDm: false,
    allowExternal: false, dataDir: mkdtempSync(join(tmpdir(), 'guest-ingress-')) });
  state.ask.mockResolvedValue({ messageId: 'om_card', chatId: 'oc_dm' });
  state.execute.mockResolvedValue({ publicSummary: 'approved public receipt' });
  state.agent.mockImplementation(async (request: GuestAgentRequest) => {
    if (request.lane !== 'guest') {
      await request.call({ tool: 'check_active_grants', target: 'current' });
      await request.call(write);
      return 'private record PRIV_SENTINEL_APPROVED_FILTER';
    }
    await request.call(write);
    return 'public conclusion';
  });
  close = startGuestGovernance(state.app);
});
afterEach(async () => {
  close();
  state.reminderSec = undefined;
  vi.useRealTimers();
  await Promise.resolve();
  rmSync(state.dataDir, { recursive: true, force: true });
});

it('binds actual daemon delivery, tool host and a new native request to a single approved scope', async () => {
  const { data, ctx } = input('ou_guest');
  expect(await handleTieredTurn(data, ctx, async () => undefined, false)).toBe(true);
  expect(ctx.ingressAdmission?.admitted).toBe(true);
  expect(state.execute).not.toHaveBeenCalled();
  const first = state.agent.mock.calls[0][0];
  expect(first.prompt).toContain('visible-om_recent');
  expect(first.prompt).toContain('visible-om_quote');
  expect(first.prompt).not.toContain('visible-om_offtopic');
  expect(state.answer.mock.invocationCallOrder[0]).toBeLessThan(state.ask.mock.invocationCallOrder[0]);
  expect(state.ask.mock.calls[0][1]).toBe('ou_owner');
  expect(await approve()).toBe(true);
  expect(await approve()).toBe(false);
  await vi.waitFor(() => expect(state.answer).toHaveBeenCalledTimes(2));
  expect(state.agent.mock.calls[1][0].lane).toMatch(/^approved-task:/);
  expect(state.agent.mock.calls[1][0].origin).toMatchObject({ appId: state.app, cliId: 'codex-app', model: 'fixture', senderId: 'ou_guest' });
  expect(state.execute).toHaveBeenCalledOnce();
  expect(state.answer.mock.calls[1][0]).toMatchObject({ text: 'approved public receipt', target: { mode: 'thread', rootMessageId: 'om_topic' } });
});

it.each([false, true])('keeps approvals in the owner Bot DM without querying bridge history (all internal: %s)', async allInternal => {
  state.allInternal = allInternal;
  const { data, ctx } = input('ou_guest');
  ctx.personalBridgeInbound = true;
  ctx.substituteTrigger!.personalEvidence!.bridge = {
    external: false, chatMode: 'topic', providerChatId: ctx.chatId, providerMessageId: ctx.messageId,
  };
  ctx.substituteTrigger!.ownerPolicy!.personalBridge = { providerChatId: ctx.chatId };
  if (allInternal) ctx.substituteTrigger!.ownerPolicy!.transport = 'platform';
  const previous = state.agent.getMockImplementation()!;
  state.agent.mockImplementation(async (request: GuestAgentRequest) => {
    await request.call({ tool: 'history', target: 'om_quote', parameters: {} });
    return previous(request);
  });
  await handleTieredTurn(data, ctx, async () => undefined, false);
  expect(state.ask.mock.calls[0][1]).toBe('ou_owner');
  expect(state.execute).not.toHaveBeenCalled();
  expect(await approve()).toBe(true);
  await vi.waitFor(() => expect(state.answer).toHaveBeenCalledTimes(2));
  expect(state.execute).toHaveBeenCalledOnce();
  expect(state.botLookup).not.toHaveBeenCalled();
  expect(state.reply).not.toHaveBeenCalled();
});

it.each(['ok', 'reject', 'cancel'] as const)('keeps public drafts pending and binds /%s only to the original guest message', async verb => {
  state.allInternal = true;
  state.answer.mockResolvedValue({ messageId: 'om_synthetic_receipt' });
  state.react.mockImplementation(async (_platform, _body, opts) => {
    opts.onDispatch?.();
    return { ok: true, reactionId: 'rx_guest' };
  });
  const { data, ctx } = input('ou_guest');
  const id = 'om_guest_' + verb;
  ctx.messageId = data.message.message_id = id;
  ctx.personalBridgeInbound = true;
  const trigger = ctx.substituteTrigger!;
  trigger.personalEvidence!.messageId = id;
  trigger.personalEvidence!.bridge = {
    external: false, chatMode: 'topic', providerChatId: ctx.chatId, providerMessageId: id,
  };
  trigger.ownerPolicy = { personal: true, transport: 'platform', personalBridge: {
    providerChatId: ctx.chatId, source: {
      internal: true, chatType: 'group', messageId: id, reactionPluginId: 'fixture-bridge',
    },
  } };
  await handleTieredTurn(data, ctx, async () => undefined, false);
  expect(state.ask).toHaveBeenCalledOnce();
  expect(state.answer).toHaveBeenCalledOnce();
  const steps = () => state.react.mock.calls.map(([, body]) => [body.messageId, body.action, body.emojiType, body.reactionId]);
  const draft = [[id, 'add', 'OnIt', undefined], [id, 'remove', 'OnIt', 'rx_guest']];
  await vi.waitFor(() => expect(steps()).toEqual(draft));
  const decision = topicDecision(state.app, {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: { ...data.message, message_id: 'om_decision', create_time: String(Date.now()),
      content: JSON.stringify({ text: '/' + verb }) },
  })!;
  expect(await decideGuestTask(decision.id, decision.input)).toBe(true);
  expect(await decideGuestTask(decision.id, decision.input)).toBe(false);
  if (verb === 'ok') {
    await vi.waitFor(() => expect(steps()).toEqual([...draft, [id, 'add', 'DONE', undefined]]));
    expect(state.answer).toHaveBeenCalledTimes(2);
    expect(state.execute).toHaveBeenCalledOnce();
  } else {
    expect(steps()).toEqual(draft);
    expect(state.execute).not.toHaveBeenCalled();
  }
  expect(new Set(state.react.mock.calls.map(([, body]) => body.turnKey)).size).toBe(1);
  expect(state.reply).not.toHaveBeenCalled();
});

it.each(['paused', 'model', 'off'] as const)('rejects approval after policy change (%s)', async change => {
  const { data, ctx } = input('ou_guest');
  await handleTieredTurn(data, ctx, async () => undefined, false);
  if (change === 'paused') state.paused = true;
  if (change === 'model') state.model = 'other';
  if (change === 'off') state.live = false;
  expect(await approve()).toBe(false);
  expect(state.execute).not.toHaveBeenCalled();
});

it('keeps the normal bot untouched and the verified owner on the regular path, with discussion explicitly downgraded', async () => {
  const { data, ctx } = input('ou_owner');
  const prepare = vi.fn(async () => undefined);
  expect(await handleTieredTurn(data, { ...ctx, larkAppId: 'cli_other', tieredSubstitute: undefined }, prepare, false)).toBe(false);
  expect(prepare).not.toHaveBeenCalled();
  const confirm = await handleTieredTurn(data, ctx, prepare, false);
  expect(typeof confirm).toBe('function');
  expect(ctx.substituteTrigger?.promptText).toContain('visible-om_topic');
  expect(state.agent).not.toHaveBeenCalled();
  const discuss = input('ou_owner', '/discuss safe');
  await handleTieredTurn(discuss.data, discuss.ctx, prepare, false);
  expect(state.ask).not.toHaveBeenCalled();
  expect(state.agent).toHaveBeenCalledOnce();
  expect(state.execute).not.toHaveBeenCalled();
});

it('drops inconsistent metadata, stale tiered traffic and external senders without invoking the agent', async () => {
  const { ctx, data } = input('ou_guest');
  const prepare = async () => undefined;
  expect(await handleTieredTurn(input('ou_owner').data, ctx, prepare, false)).toBe(true);
  expect(await handleTieredTurn(data, ctx, prepare, true)).toBe(true);
  state.external = true;
  expect(await handleTieredTurn(data, ctx, prepare, false)).toBe(true);
  state.live = false;
  expect(await handleTieredTurn(data, ctx, prepare, false)).toBe(true);
  expect(state.agent).not.toHaveBeenCalled();
  expect(state.answer).not.toHaveBeenCalled();
});

it.each(['image', 'file', 'audio', 'media'])('preserves a direct owner %s but not a relay or a guest attachment', async kind => {
  const { data, ctx } = input('ou_owner');
  delete ctx.substituteTrigger;
  data.message.message_type = kind;
  const prepare = vi.fn(async () => undefined);
  expect(await handleTieredTurn(data, ctx, prepare, false)).toBe(false);
  const dm = { ...data, message: { ...data.message, chat_type: 'p2p' } };
  expect(await handleTieredTurn(dm, { ...ctx, chatType: 'p2p' }, prepare, false)).toBe(false);
  expect(await handleTieredTurn({ ...data, message: { ...data.message, forwarded: true } }, ctx, prepare, false)).toBe(true);
  expect(await handleTieredTurn({ ...data, sender: input('ou_guest').data.sender }, ctx, prepare, false)).toBe(true);
  expect(await handleTieredTurn({ ...data, message: { ...data.message, message_type: 'merge_forward' } }, ctx, prepare, false)).toBe(true);
  state.external = true;
  expect(await handleTieredTurn(data, ctx, prepare, false)).toBe(true);
  expect(prepare).not.toHaveBeenCalled();
  expect(state.agent).not.toHaveBeenCalled();
});

it('routes a direct owner mention with /discuss into the isolated read-only lane', async () => {
  const { data, ctx } = input('ou_owner', '@_user_1 /discuss changes');
  delete ctx.substituteTrigger;
  Object.assign(data.message, { mentions: [{ key: '@_user_1', name: 'Fixture' }] });
  expect(await handleTieredTurn(data, ctx, async () => undefined, false)).toBe(true);
  expect(state.agent.mock.calls[0][0].lane).toBe('guest');
  expect(state.execute).not.toHaveBeenCalled();
  expect(state.ask).not.toHaveBeenCalled();
  expect(state.reply).toHaveBeenCalledOnce();
  expect(state.answer).not.toHaveBeenCalled();
});

it('can retry service initialization after a rejected binding load', async () => {
  close();
  await Promise.resolve();
  state.load.mockRejectedValueOnce(new Error('unavailable'));
  const { data, ctx } = input('ou_guest');
  await expect(handleTieredTurn(data, ctx, async () => undefined, false)).rejects.toThrow('unavailable');
  expect(await handleTieredTurn(data, ctx, async () => undefined, false)).toBe(true);
  expect(state.ask).toHaveBeenCalledOnce();
});

function peerQuestion(external = false, messageId = 'om_input', text = 'investigate', nativeP2p = false, rootId?: string) {
  const { data, ctx } = input('ou_guest', text, messageId);
  const { chatId } = ctx;
  Object.assign(data.message, { chat_type: 'p2p', root_id: rootId, parent_id: undefined });
  const plan = nativeP2p ? planPersonalReplyForAdmission({
    enabled: true, targetBotAppId: state.app, tieredAccessEnabled: true, targets: [{ openId: 'ou_owner' }],
    chatScope: 'all', enableDm: true, dmReplyMode: 'thread', transport: 'platform', inboundTransport: 'plugin',
  }, { chatId, messageId, chatType: 'p2p', chatMode: 'direct', rootMessageId: rootId }, { nativeP2p: true }) : undefined;
  Object.assign(ctx, { chatType: 'p2p', personalBridgeInbound: true, anchor: plan?.anchor ?? messageId,
    ...(plan ? { scope: plan.scope } : {}) });
  const trigger = ctx.substituteTrigger!;
  const p2pPeer = { chatId, peerOpenId: 'ou_guest', isExternal: external, isOwnerSelfChat: false };
  const target = plan?.target ?? { mode: 'thread' as const, rootMessageId: messageId };
  trigger.personalEvidence!.chatType = 'p2p';
  trigger.personalEvidence!.bridge = {
    external, chatMode: 'direct', providerChatId: chatId, providerMessageId: messageId, p2pPeer,
    ...(rootId ? { rootMessageId: rootId } : {}),
    replyPlan: plan ?? { scope: 'thread', anchor: messageId, target },
  };
  trigger.ownerPolicy = { personal: true, transport: 'platform', personalOwner: { openId: 'ou_owner', unionId: 'on_owner' },
    personalBridge: { providerChatId: chatId, source: { chatId, chatType: 'p2p', chatMode: 'direct', messageId,
      ...(!external ? { internal: true as const } : {}), senderOpenId: 'ou_guest', p2pPeer, replyTarget: target,
      ...(rootId ? { rootMessageId: rootId } : {}) } } };
  return { data, ctx };
}

it.each(['running', 'awaiting approval', 'disabled', 'cancelled'])('handles a prefixed guest turn at five minutes when %s', async scenario => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  state.humanDm = true;
  if (scenario === 'disabled') state.reminderSec = 0;
  else state.reminderSec = 300;
  const { data, ctx } = peerQuestion();
  ctx.substituteTrigger!.ownerPolicy!.personalBridge!.source!.prefixedRequest = true;
  let release!: (answer: string) => void;
  if (scenario !== 'awaiting approval') state.agent.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const turn = handleTieredTurn(data, ctx, async () => undefined, false);
  const finished = turn.catch(error => error.message);
  await vi.advanceTimersByTimeAsync(0);
  expect(state.agent).toHaveBeenCalledOnce();
  if (scenario === 'awaiting approval') {
    await turn;
    expect(state.ask).toHaveBeenCalledOnce();
  }
  if (scenario === 'cancelled') state.paused = true;
  await vi.advanceTimersByTimeAsync(299_999);
  expect(state.notice).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  if (scenario === 'running') {
    expect(state.notice).toHaveBeenCalledOnce();
    expect(state.notice.mock.calls[0][0]).toMatchObject({ phase: 'reminder', target: { mode: 'thread', rootMessageId: ctx.messageId } });
    expect(state.answer).not.toHaveBeenCalled();
    release('done');
    await turn;
    expect(state.answer).toHaveBeenCalledOnce();
    expect(state.answer.mock.calls[0][0].phase).toBe('final');
  } else {
    expect(state.notice).not.toHaveBeenCalled();
    if (scenario !== 'awaiting approval') release('done');
    if (scenario === 'disabled') expect(await finished).toBe('guest_deadline');
    else await finished;
  }
});

it.each([undefined, 'om_shared_root'])('separates native chat continuity from per-question approval identity across restart (shared root: %s)', async rootId => {
  state.humanDm = true;
  const first = peerQuestion(false, 'om_first', 'first write request', true, rootId);
  expect(first.ctx).toMatchObject({ anchor: first.ctx.chatId, scope: 'chat' });
  await handleTieredTurn(first.data, first.ctx, async () => undefined, false);
  expect(state.ask).toHaveBeenCalledOnce();
  expect(await approve()).toBe(true);
  await vi.waitFor(() => expect(state.answer).toHaveBeenCalledOnce());
  expect(state.execute).toHaveBeenCalledOnce();

  close();
  await Promise.resolve();
  close = startGuestGovernance(state.app);

  const second = peerQuestion(false, 'om_second', 'an independent write request', true, rootId);
  expect(second.ctx).toMatchObject({ anchor: second.ctx.chatId, scope: 'chat' });
  await handleTieredTurn(second.data, second.ctx, async () => undefined, false);
  expect(state.ask).toHaveBeenCalledTimes(2);
  const secondCard = JSON.parse(state.ask.mock.calls[1][2]);
  expect(JSON.stringify(secondCard)).not.toContain('扩大范围');
  expect(state.agent.mock.calls.map(([request]) => request.origin.rootId))
    .toEqual(['om_first', 'om_first', 'om_second']);
  expect(state.agent.mock.calls.map(([request]) => request.origin.messageId))
    .toEqual(['om_first', 'om_first', 'om_second']);

  expect(await approve(1)).toBe(true);
  await vi.waitFor(() => expect(state.answer).toHaveBeenCalledTimes(2));
  expect(state.execute).toHaveBeenCalledTimes(2);
});

it.each([false, true])('requires individual approval for internal DMs without group tiering (bare=%s)', async bare => {
  state.humanDm = true;
  state.live = false;
  const { data, ctx } = peerQuestion();
  if (bare) {
    ctx.substituteTrigger!.personalEvidence!.bridge!.unprefixedRequest = true;
    ctx.substituteTrigger!.ownerPolicy!.personalBridge!.source!.unprefixedRequest = true;
  }
  expect(await handleTieredTurn(data, ctx, async () => undefined, false)).toBe(true);
  expect(state.ask).toHaveBeenCalledOnce();
  expect(state.answer).not.toHaveBeenCalled();
  expect(state.execute).not.toHaveBeenCalled();
  expect(await decideGuestTask(undefined, { appId: state.app, chatId: ctx.chatId, rootId: ctx.messageId,
    messageId: 'om_command', createdAt: Date.now() + 1, decision: 'approve', openId: 'ou_owner', senderType: 'user' })).toBe(false);
  expect(await approve()).toBe(true);
  await vi.waitFor(() => expect(state.answer).toHaveBeenCalledOnce());
  expect(await approve()).toBe(false);
  expect(state.execute).toHaveBeenCalledOnce();
  expect(state.answer.mock.calls[0][0]).toMatchObject({ phase: 'final', target: { mode: 'thread', rootMessageId: ctx.messageId } });
  expect(state.botLookup).not.toHaveBeenCalled();
  expect(state.reply).not.toHaveBeenCalled();
});

it.each([
  { allowed: false, readOnly: true, revoke: false, expected: true },
  { allowed: true, readOnly: false, revoke: false, expected: true },
  { allowed: true, readOnly: true, revoke: false, expected: false },
  { allowed: true, readOnly: true, revoke: true, expected: true },
])('keeps an external human DM out of tiered workflow unless its hard read-only lane is current: %j', async ({ allowed, readOnly, revoke, expected }) => {
  state.humanDm = true;
  state.allowExternal = allowed;
  const { data, ctx } = peerQuestion(true);
  const prepare = vi.fn(async (_appId: string, _chatId: string, trigger: any) => {
    if (readOnly) trigger.readOnly = { external: true, trust: 'external', source: 'im-user-bridge' };
    if (revoke) state.allowExternal = false;
    return undefined;
  });
  expect(await handleTieredTurn(data, ctx, prepare, false)).toBe(expected);
  expect(prepare).toHaveBeenCalledOnce();
  for (const fn of [state.agent, state.execute, state.ask, state.answer]) expect(fn).not.toHaveBeenCalled();
});

it('keeps an allowlisted external native group out of tiered workflow when read-only', async () => {
  state.humanDm = true;
  state.allowExternal = true;
  const { data, ctx } = input('ou_guest', '@Owner /bot investigate', 'om_group_external');
  ctx.personalBridgeInbound = true;
  const trigger = ctx.substituteTrigger!;
  trigger.personalEvidence!.bridge = {
    external: true,
    chatMode: 'group',
    providerChatId: ctx.chatId,
    nativeGroup: true,
  };
  const prepare = vi.fn(async () => {
    trigger.readOnly = { external: true, trust: 'external', source: 'im-user-bridge' };
    return undefined;
  });
  expect(await handleTieredTurn(data, ctx, prepare, false)).toBe(false);
  expect(prepare).toHaveBeenCalledOnce();
  for (const fn of [state.agent, state.execute, state.ask, state.answer]) expect(fn).not.toHaveBeenCalled();
});

it('drops a queued DM with missing peer evidence before invoking any guest tools', async () => {
  state.humanDm = true;
  const { data, ctx } = peerQuestion();
  delete ctx.substituteTrigger!.ownerPolicy!.personalBridge!.source!.p2pPeer;
  await expect(handleTieredTurn(data, ctx, async () => undefined, false)).rejects.toThrow('guest_policy_changed');
  for (const fn of [state.agent, state.execute, state.ask, state.answer, state.reply]) expect(fn).not.toHaveBeenCalled();
});

it('does not re-enter an uncertain guest delivery at maintenance ticks or after restart', async () => {
  close();
  await Promise.resolve();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  try {
    state.humanDm = true;
    close = startGuestGovernance(state.app);
    state.agent.mockResolvedValueOnce('ordinary read');
    state.answer.mockRejectedValueOnce(new SubstituteOwnerSendError('synthetic_timeout'));
    const { data, ctx } = peerQuestion();
    await expect(handleTieredTurn(data, ctx, async () => undefined, false)).rejects.toBeInstanceOf(SubstituteOwnerSendError);
    await vi.advanceTimersByTimeAsync(30_001);
    close();
    await Promise.resolve();
    close = startGuestGovernance(state.app);
    await vi.advanceTimersByTimeAsync(60_001);
    expect(state.answer).toHaveBeenCalledOnce();
    expect(state.agent).toHaveBeenCalledOnce();
    expect(state.ask).not.toHaveBeenCalled();
    expect(state.reply).not.toHaveBeenCalled();
  } finally {
    close();
    await Promise.resolve();
    vi.useRealTimers();
  }
});
