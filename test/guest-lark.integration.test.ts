import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GuestAgentRequest } from '../src/core/guest-governance/workflow.js';
import { tieredForScene } from '../src/core/personal-substitute-config.js';

// Keep actual dispatcher, daemon admission, card gateway, callback, SQLite and
// governance. Substitute only platform I/O and the synthetic agent/connector.
const fixture = vi.hoisted(() => {
  const root = (process.env.TMPDIR ?? '/tmp') + '/botmux-guest-wire-' + process.pid;
  process.env.SESSION_DATA_DIR = root + '/data';
  process.env.BOTS_CONFIG = root + '/bots.json';
  process.env.BOTMUX_MENTION_REVERIFY = '0';
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  return {
    root, app: 'cli_guestwire', owner: 'ou_owner', guest: 'ou_requester',
    sdk: {} as Record<string, (data: any) => Promise<any>>,
    sent: vi.fn(), cards: vi.fn(), execute: vi.fn(), agent: vi.fn(), failed: vi.fn(),
  };
});
vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class {},
  EventDispatcher: class {
    register(callbacks: typeof fixture.sdk) { fixture.sdk = callbacks; return this; }
  },
}));
vi.mock('../src/global-config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/global-config.js')>();
  return { ...actual, readGlobalConfig: () => ({ personalSubstitute: {
    enabled: true, tieredAccessEnabled: true, targetBotAppId: fixture.app, targets: [{ openId: fixture.owner }],
    transport: 'plugin', triggerPrefixes: ['/ai'],
  } }) };
});
vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/client.js')>(),
  getChatInfo: async () => ({ userCount: 3, botCount: 1 }),
  getChatMode: async () => 'topic', getChatModeStrict: async () => 'topic',
  getChatNameAndMode: async () => ({ name: null, mode: 'topic' }),
  getChatRoutingFacts: async () => ({ external: false, mode: 'group' }),
  getMessageDetail: async () => ({ items: [] }), listThreadMessages: async () => [],
  resolveMessageSenderUnionId: async () => null, listChatBotMembers: async () => [],
  sendUserMessageReceipt: (...args: any[]) => fixture.cards(...args),
  replyMessage: (...args: any[]) => fixture.failed(...args),
  sendUserMessage: (...args: any[]) => fixture.failed(...args),
}));
vi.mock('../src/core/substitute-owner-reply.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/substitute-owner-reply.js')>(),
  sendSubstituteOwnerFinal: (input: any) => { input.assertCurrent(); return fixture.sent(input); },
}));
vi.mock('../src/core/guest-governance/bindings.js', () => ({
  guestRuntime: () => ({ executable: 'synthetic', authHome: 'empty' }),
  loadGuestBindings: async () => ({ revision: 'fixture', tools: () => ({
    names: ['ticket_update'],
    inspect: () => ({ revision: 'one', effect: 'write', description: 'ticket' }),
    execute: (...args: any[]) => fixture.execute(...args),
  }) }),
}));
vi.mock('../src/services/guest-native/agent.js', () => ({
  runNativeGuest: (req: GuestAgentRequest) => fixture.agent(req),
}));
vi.mock('../src/core/worker-pool.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/worker-pool.js')>(),
  forkWorker: () => { throw new Error('guest reached interactive worker'); },
}));

import { larkTurnHandlers } from '../src/daemon.js';
import { getBot, registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { createLarkEventDispatcherRuntime, markForwardFollowupsSessionsReady } from '../src/im/lark/event-dispatcher.js';
import { startGuestGovernance } from '../src/core/guest-governance/daemon.js';
import { config } from '../src/config.js';
import { resolveEffectiveSubstituteMode } from '../src/core/personal-substitute-runtime.js';
import { botReadOnlyTurnDecision, botReadOnlySessionLaneMatches } from '../src/core/bot-read-only-admission.js';
import { substituteReadOnlySupportReason, substituteReadOnlySessionAdmission } from '../src/core/substitute-mode-policy.js';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';

let runtime: ReturnType<typeof createLarkEventDispatcherRuntime>;
let stop: () => void;
let seq = 0;
beforeAll(() => {
  mkdirSync(join(fixture.root, 'data'), { recursive: true });
  writeFileSync(process.env.BOTS_CONFIG!, '[]');
  config.daemon.forwardFollowupWaitMs = 0;
  const allowedUsers = [fixture.owner, fixture.guest];
  const bot = registerBot({ larkAppId: fixture.app, larkAppSecret: 'synthetic', cliId: 'codex-app',
    model: 'fixture', allowedUsers, defaultWorkingDir: fixture.root } as any);
  bot.botOpenId = 'ou_bot';
  bot.botName = 'Fixture';
  bot.resolvedAllowedUsers = allowedUsers;
  stop = startGuestGovernance(fixture.app);
  markForwardFollowupsSessionsReady(fixture.app);
  // register() captures SDK callbacks. Do not connect() to any IM transport.
  runtime = createLarkEventDispatcherRuntime(fixture.app, 'synthetic', larkTurnHandlers);
});
afterAll(async () => {
  runtime?.close();
  stop?.();
  await Promise.resolve();
  __testOnly_resetBotRegistry();
  rmSync(fixture.root, { recursive: true, force: true });
});

function message(root: string, sender: string, ask: boolean) {
  return fixture.sdk['im.message.receive_v1']({
    sender: { sender_type: 'user', sender_id: { open_id: sender } },
    message: { message_id: 'om_wire_' + ++seq, root_id: root, thread_id: 'omt_' + root, chat_id: 'oc_wire',
      chat_type: 'group', message_type: 'text', create_time: String(Date.now()),
      content: JSON.stringify({ text: ask ? '@_user_1 /ai check and resolve' : '/ok' }),
      mentions: ask ? [{ key: '@_user_1', id: { open_id: fixture.owner }, name: 'Owner' }] : [] },
  });
}

it.each(['card', 'topic'])('completes one real dispatcher-to-daemon approval via %s', async route => {
  vi.clearAllMocks();
  const root = 'om_root_' + route;
  const card = 'om_card_' + route;
  const action = { tool: 'ticket_update', target: 'TK-1', parameters: { status: 'done' } };
  fixture.cards.mockResolvedValue({ messageId: card, chatId: 'oc_owner_dm' });
  fixture.execute.mockResolvedValue({ publicSummary: 'TK-1 done' });
  fixture.agent.mockImplementation(async (req: GuestAgentRequest) => {
    if (req.lane === 'guest') {
      expect((await req.call(action)).decision).toBe('need_approval');
      return 'safe finding';
    }
    expect((await req.call({ tool: 'check_active_grants', target: 'current' })).grants).toHaveLength(1);
    expect((await req.call(action)).decision).toBe('allow_granted');
    return 'TK-1 done';
  });
  await message(root, fixture.guest, true);
  await vi.waitFor(() => expect(fixture.cards).toHaveBeenCalledOnce(), { timeout: 5000 });
  expect(fixture.sent.mock.invocationCallOrder[0]).toBeLessThan(fixture.cards.mock.invocationCallOrder[0]);
  expect(fixture.cards.mock.calls[0][1]).toBe(fixture.owner);
  const value = JSON.parse(fixture.cards.mock.calls[0][2]).elements[1].actions[0].value;
  const click = (openId: string, id = card) => fixture.sdk['card.action.trigger']({
    header: { event_id: 'evt_guest_' + ++seq }, operator: { open_id: openId },
    context: { open_chat_id: 'oc_owner_dm', open_message_id: id }, action: { tag: 'button', value },
  });
  expect((await click(fixture.guest)).toast.type).toBe('warning');
  expect((await click(fixture.owner, 'om_forwarded')).toast.type).toBe('warning');
  expect(fixture.execute).not.toHaveBeenCalled();
  if (route === 'card') expect((await click(fixture.owner)).toast.type).toBe('success');
  else await message(root, fixture.owner, false);
  await vi.waitFor(() => expect(fixture.sent).toHaveBeenCalledTimes(2), { timeout: 5000 });
  expect((await click(fixture.owner)).toast.type).toBe('warning');
  expect(fixture.agent.mock.calls.map(([r]) => r.lane)).toEqual(['guest', 'approved-task:' + value.approvalId]);
  expect(fixture.execute).toHaveBeenCalledExactlyOnceWith(action, expect.objectContaining({
    approvalId: value.approvalId, origin: expect.objectContaining({ rootId: root, senderId: fixture.guest }),
  }));
  expect(fixture.agent.mock.calls[1][0].signal.aborted).toBe(true);
  expect(fixture.failed).not.toHaveBeenCalled();
});

it('keeps the isolated tiered guest route available with a legacy Bot readonly field', async () => {
  const sender = fixture.guest;
  vi.clearAllMocks();
  const botConfig = getBot(fixture.app).config;
  const previous = botConfig.sandbox;
  botConfig.sandbox = 'readonly';
  fixture.failed.mockResolvedValue(undefined);
  fixture.agent.mockResolvedValue('safe finding');
  fixture.sent.mockResolvedValue({ messageId: 'om_tiered_answer' });
  const rootId = 'om_combo_' + sender;
  const messageId = rootId + '_input';
  const text = 'check and resolve';
  const data = {
    sender: { sender_type: 'user', sender_id: { open_id: sender } },
    message: { message_id: messageId, root_id: rootId, chat_id: 'oc_wire', chat_type: 'group', message_type: 'text',
      create_time: String(Date.now()), content: JSON.stringify({ text: `/ai ${text}` }),
      mentions: [{ key: '@_user_1', id: { open_id: fixture.owner }, name: 'Owner' }] },
  };
  try {
    await larkTurnHandlers.handleNewTopic(data, {
      tieredSubstitute: true, larkAppId: fixture.app, chatId: 'oc_wire', chatType: 'group', scope: 'thread',
      messageId, anchor: rootId, ingressAdmission: { admitted: false },
      substituteTrigger: {
        disclosure: 'prefix', target: { openId: fixture.owner }, personalSubstitute: true, promptText: text,
        ownerPolicy: { personal: true, transport: 'plugin' }, sessionLane: sender === fixture.owner ? 'owner' : 'read-only',
        personalEvidence: { chatType: 'group', messageId, sender: { openId: sender, senderType: 'user' },
          targetMentioned: true, gateText: `/ai ${text}`, keywordText: `/ai ${text}` },
      },
    } as any);
    expect(fixture.failed).not.toHaveBeenCalled();
    expect(fixture.agent).toHaveBeenCalledOnce();
  } finally {
    if (previous === undefined) delete botConfig.sandbox;
    else botConfig.sandbox = previous;
  }
});

it('keeps a legacy Bot read-only floor on a personal lane and lets explicit policy own it', () => {
  const botConfig = getBot(fixture.app).config;
  const previousSandbox = botConfig.sandbox;
  const previousPolicy = botConfig.guestToolPolicy;
  botConfig.sandbox = 'readonly';
  const scope: Record<string, unknown> = {
    botReadOnlyTurnDecision, getBot, getStrictOwnerOpenId: () => 'ou_someone_else', substituteReadOnlySupportReason,
    resolveBotCodexRpcInput: () => false, config: { codexRpcInputDefault: false },
    botReadOnlySessionLaneMatches, substituteReadOnlySessionAdmission, resolveEffectiveSubstituteMode, tieredForScene,
  };
  scope.resolveDaemonBotReadOnly = loadDaemonFunction('resolveDaemonBotReadOnly', scope);
  const validate = loadDaemonFunction('validateBotReadOnlyAdmission', scope);
  try {
    const legacyDecision = botReadOnlyTurnDecision({
      sandbox: 'readonly', guestToolPolicy: undefined, strictOwnerOpenId: 'ou_someone_else',
      senderOpenId: fixture.owner, senderType: 'user',
    });
    expect(legacyDecision).toMatchObject({ readOnly: true, lane: 'read-only' });
    expect(validate({
      larkAppId: fixture.app, personalSubstituteSessionLane: 'unrestricted',
      botReadOnly: legacyDecision,
      botReadOnlySender: { openId: fixture.owner, senderType: 'user' },
    }, undefined, { personalSubstitute: true, personalEvidence: { chatType: 'group' } })).toBeUndefined();

    botConfig.guestToolPolicy = 'off';
    expect(validate({
      larkAppId: fixture.app, personalSubstituteSessionLane: 'unrestricted',
      botReadOnlySender: { openId: fixture.owner, senderType: 'user' },
    }, undefined, { personalSubstitute: true, personalEvidence: { chatType: 'group' } })).toBeUndefined();
  } finally {
    if (previousSandbox === undefined) delete botConfig.sandbox;
    else botConfig.sandbox = previousSandbox;
    if (previousPolicy === undefined) delete botConfig.guestToolPolicy;
    else botConfig.guestToolPolicy = previousPolicy;
  }
});

it('keeps an ordinary strict-owner request unrestricted under explicit tiered policy', () => {
  const botConfig = getBot(fixture.app).config;
  const previousPolicy = botConfig.guestToolPolicy;
  botConfig.guestToolPolicy = 'tiered';
  const scope: Record<string, unknown> = {
    botReadOnlyTurnDecision, getBot, getStrictOwnerOpenId: () => fixture.owner,
    substituteReadOnlySupportReason, resolveBotCodexRpcInput: () => false,
    config: { codexRpcInputDefault: false }, botReadOnlySessionLaneMatches,
    substituteReadOnlySessionAdmission, resolveEffectiveSubstituteMode, tieredForScene,
  };
  scope.resolveDaemonBotReadOnly = loadDaemonFunction('resolveDaemonBotReadOnly', scope);
  const validate = loadDaemonFunction('validateBotReadOnlyAdmission', scope);
  const decision = botReadOnlyTurnDecision({
    sandbox: botConfig.sandbox, guestToolPolicy: 'tiered', strictOwnerOpenId: fixture.owner,
    senderOpenId: fixture.owner, senderType: 'user',
  });
  try {
    expect(validate({
      larkAppId: fixture.app,
      botReadOnly: decision,
      botReadOnlySender: { openId: fixture.owner, senderType: 'user' },
    }, undefined, undefined)).toBeUndefined();
  } finally {
    if (previousPolicy === undefined) delete botConfig.guestToolPolicy;
    else botConfig.guestToolPolicy = previousPolicy;
  }
});

it('allows the tiered owner lane at generic post-routing admission with a legacy readonly field', () => {
  const botConfig = getBot(fixture.app).config;
  const previous = botConfig.sandbox;
  botConfig.sandbox = 'readonly';
  const scope: Record<string, unknown> = {
    botReadOnlyTurnDecision,
    getBot,
    getStrictOwnerOpenId: () => fixture.owner,
    substituteReadOnlySupportReason,
    resolveBotCodexRpcInput: () => false,
    config: { codexRpcInputDefault: false },
    botReadOnlySessionLaneMatches,
    substituteReadOnlySessionAdmission,
    resolveEffectiveSubstituteMode,
    tieredForScene,
  };
  scope.resolveDaemonBotReadOnly = loadDaemonFunction('resolveDaemonBotReadOnly', scope);
  const validate = loadDaemonFunction('validateBotReadOnlyAdmission', scope);
  try {
    const ownerDecision = botReadOnlyTurnDecision({
      sandbox: 'readonly', guestToolPolicy: undefined, strictOwnerOpenId: fixture.owner,
      senderOpenId: fixture.owner, senderType: 'user',
    });
    expect(ownerDecision).toMatchObject({ readOnly: false, lane: 'unrestricted' });
    expect(validate({
      larkAppId: fixture.app,
      botReadOnly: ownerDecision,
      botReadOnlySender: { openId: fixture.owner, senderType: 'user' },
    }, undefined, { personalSubstitute: true, sessionLane: 'owner' })).toBeUndefined();
  } finally {
    if (previous === undefined) delete botConfig.sandbox;
    else botConfig.sandbox = previous;
  }
});
