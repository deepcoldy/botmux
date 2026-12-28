import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decideGuestTask, handleTieredTurn, startGuestGovernance } from '../src/core/guest-governance/daemon.js';
import { cardDecision } from '../src/core/guest-governance/ingress.js';
import type { GuestAgentRequest } from '../src/core/guest-governance/workflow.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';

const state = vi.hoisted(() => ({
  app: 'cli_guest', dataDir: '', external: false, paused: false, live: true, model: 'fixture',
  allInternal: false,
  reply: vi.fn(), agent: vi.fn(), answer: vi.fn(), ask: vi.fn(), execute: vi.fn(), load: vi.fn(), botLookup: vi.fn(),
}));
vi.mock('../src/config.js', () => ({ config: { session: state } }));
vi.mock('../src/bot-registry.js', () => ({
  getBot: () => ({ config: { larkAppId: state.app, cliId: 'codex-app', model: state.model } }),
}));
vi.mock('../src/global-config.js', () => ({
  readGlobalConfig: () => ({ personalSubstitute: { enabled: true, targetBotAppId: state.app,
    ...(state.allInternal ? { chatScope: 'all', dmScope: 'owner_self_only', allowExternal: false,
      transport: 'platform', inboundTransport: 'plugin', chats: ['oc_self'], enableDm: true } : {}),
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
vi.mock('../src/core/substitute-owner-reply.js', () => ({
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

const input = (sender: string, text = 'investigate') => {
  const messageId = 'om_input';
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
const approve = async () => {
  const card = JSON.parse(state.ask.mock.calls[0][2]);
  const decision = cardDecision(state.app, { operator: { open_id: 'ou_owner' },
    context: { open_chat_id: 'oc_dm', open_message_id: 'om_card' }, action: { value: card.elements[1].actions[0].value } })!;
  return decideGuestTask(decision.id, decision.input);
};
let close: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(state, { external: false, live: true, paused: false, model: 'fixture', allInternal: false,
    dataDir: mkdtempSync(join(tmpdir(), 'guest-ingress-')) });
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

it('rejects unverified self-only private turns before guest preparation, Bot lookup or approval', async () => {
  state.allInternal = true;
  const prepare = vi.fn(async () => undefined);
  for (const sender of ['ou_guest', 'ou_owner']) {
    const { data, ctx } = input(sender);
    data.message.chat_type = 'p2p';
    ctx.chatType = 'p2p';
    ctx.personalBridgeInbound = true;
    const evidence = ctx.substituteTrigger!.personalEvidence!;
    evidence.chatType = 'p2p';
    evidence.bridge = { external: false, chatMode: 'direct', providerChatId: ctx.chatId, providerMessageId: ctx.messageId,
      ...(sender === 'ou_guest' ? { ownerSelfChat: { chatId: ctx.chatId, peerOpenId: sender } } : {}) };
    expect(await handleTieredTurn(data, ctx, prepare, false)).toBe(true);
  }
  for (const fn of [prepare, state.agent, state.answer, state.ask, state.botLookup]) expect(fn).not.toHaveBeenCalled();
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
