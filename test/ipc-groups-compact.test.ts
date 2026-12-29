import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setIpcAuthSecret, setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as botRegistry from '../src/bot-registry.js';
import * as groupsStore from '../src/services/groups-store.js';
import * as globalConfig from '../src/global-config.js';
import * as chatFirstSeenStore from '../src/services/chat-first-seen-store.js';
import * as sessionGroupsStore from '../src/services/session-groups-store.js';
import * as observedBotsStore from '../src/services/observed-bots-store.js';
import * as roleResolver from '../src/core/role-resolver.js';
import * as groupChatPolicy from '../src/core/group-chat-policy.js';
import * as groupChatPolicyStore from '../src/services/group-chat-policy-store.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';

const APP_ID = 'cli_groups_compact';
const CHAT_COUNT = 240;

function baseChats(): groupsStore.ChatBrief[] {
  return Array.from({ length: CHAT_COUNT }, (_, index) => ({
    chatId: `oc_${index}`,
    name: `Group ${index}`,
    description: `Description ${index}`,
    chatMode: 'group',
    chatStatus: 'normal',
    ownerId: `ou_group_${index}`,
    avatar: `avatar-${index}`,
  }));
}

describe('GET /api/groups compact projection and request-scoped enrichment', () => {
  let handle: IpcServerHandle | undefined;
  let chats: groupsStore.ChatBrief[];
  let botConfig: any;

  beforeEach(async () => {
    chats = baseChats();
    botConfig = {
      larkAppId: APP_ID,
      larkAppSecret: 'test-secret',
      cliId: 'codex',
      regularGroupReplyMode: 'chat',
      chatReplyModes: { oc_1: 'new-topic' },
      regularGroupMentionMode: 'topic',
      chatMentionModes: { oc_1: 'never' },
      groupChatPolicy: {
        humans: 'open',
        bots: 'open',
        botRounds: { mode: 'confirm', maxRounds: 7 },
      },
      chatGroupChatPolicies: {
        oc_1: { humans: 'restricted', botRounds: { mode: 'unlimited' } },
      },
      allowedChatGroups: ['oc_1'],
      botLoopBreaker: { limit: 9 },
    };
    setLarkAppId(APP_ID);
    setActiveSessionsRegistry(new Map() as any);
    vi.spyOn(groupsStore, 'listChats').mockImplementation(async () => chats);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: botConfig } as any);
    vi.spyOn(botRegistry, 'listOncallChats').mockReturnValue([
      { chatId: 'oc_0', workingDir: '/first' },
      { chatId: 'oc_0', workingDir: '/last' },
    ]);
    vi.spyOn(globalConfig, 'readGlobalConfig').mockReturnValue({
      botLoopBreaker: { enabled: false, limit: 42 },
    } as any);
    vi.spyOn(chatFirstSeenStore, 'markSeenBulk').mockImplementation(chatIds =>
      new Map(chatIds.map((chatId, index) => [chatId, 1_000 + index])));
    vi.spyOn(sessionGroupsStore, 'isSessionGroup').mockReturnValue(false);
    vi.spyOn(observedBotsStore, 'listObservedBots').mockReturnValue([]);
    vi.spyOn(roleResolver, 'resolveRoleFile').mockReturnValue(null);
    vi.spyOn(groupChatPolicy, 'normalizeGroupChatPolicyConfig');
    vi.spyOn(groupChatPolicy, 'normalizeChatGroupChatPolicyMap');
    vi.spyOn(groupChatPolicyStore, 'getChatGroupChatPolicyState');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    // Server boot may read host-level config once; count only the HTTP request.
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    setIpcAuthSecret(null);
    setLarkAppId('');
    setActiveSessionsRegistry(new Map() as any);
    vi.restoreAllMocks();
  });

  async function request(path: string): Promise<{ status: number; body: any }> {
    handle ??= await startIpcServer({ port: 0, host: '127.0.0.1' });
    const response = await fetch(`http://127.0.0.1:${handle.port}${path}`);
    return { status: response.status, body: await response.json() };
  }

  it.each(['1', 'true'])('returns only original ChatBrief fields for compact=%s, with no enrichment reads', async compact => {
    const { status, body } = await request(`/api/groups?compact=${compact}`);

    expect(status).toBe(200);
    expect(body).toEqual({ chats });
    expect(body.chats[0]).toMatchObject({
      chatId: 'oc_0', name: 'Group 0', chatStatus: 'normal', avatar: 'avatar-0',
    });
    expect(body.chats[0]).not.toHaveProperty('groupChatPolicy');
    expect(body.chats[0]).not.toHaveProperty('oncallChat');
    expect(body.chats[0]).not.toHaveProperty('replyMode');
    expect(groupsStore.listChats).toHaveBeenCalledOnce();
    expect(botRegistry.getBot).not.toHaveBeenCalled();
    expect(botRegistry.listOncallChats).not.toHaveBeenCalled();
    expect(globalConfig.readGlobalConfig).not.toHaveBeenCalled();
    expect(groupChatPolicy.normalizeGroupChatPolicyConfig).not.toHaveBeenCalled();
    expect(groupChatPolicy.normalizeChatGroupChatPolicyMap).not.toHaveBeenCalled();
    expect(groupChatPolicyStore.getChatGroupChatPolicyState).not.toHaveBeenCalled();
    expect(chatFirstSeenStore.markSeenBulk).not.toHaveBeenCalled();
    expect(sessionGroupsStore.isSessionGroup).not.toHaveBeenCalled();
    expect(observedBotsStore.listObservedBots).not.toHaveBeenCalled();
    expect(roleResolver.resolveRoleFile).not.toHaveBeenCalled();
  });

  it('keeps the full response contract while reading bot/global/oncall config once for 240 chats', async () => {
    const { status, body } = await request('/api/groups');

    expect(status).toBe(200);
    expect(body.chats).toHaveLength(CHAT_COUNT);
    expect(globalConfig.readGlobalConfig).toHaveBeenCalledOnce();
    expect(groupChatPolicy.normalizeGroupChatPolicyConfig).toHaveBeenCalledOnce();
    expect(groupChatPolicy.normalizeChatGroupChatPolicyMap).toHaveBeenCalledOnce();
    expect(botRegistry.getBot).toHaveBeenCalledOnce();
    expect(botRegistry.listOncallChats).toHaveBeenCalledOnce();
    expect(groupChatPolicyStore.getChatGroupChatPolicyState).toHaveBeenCalledTimes(CHAT_COUNT);
    expect(groupChatPolicyStore.getChatGroupChatPolicyState).toHaveBeenCalledWith(APP_ID, 'oc_0', expect.objectContaining({
      oncall: { chatId: 'oc_0', workingDir: '/first' },
    }));
    expect(chatFirstSeenStore.markSeenBulk).toHaveBeenCalledOnce();
    expect(sessionGroupsStore.isSessionGroup).toHaveBeenCalledTimes(CHAT_COUNT);
    expect(roleResolver.resolveRoleFile).toHaveBeenCalledTimes(CHAT_COUNT);

    expect(body.chats[0]).toMatchObject({
      ...chats[0],
      agentCliId: 'codex',
      oncallChat: { chatId: 'oc_0', workingDir: '/first' },
      replyMode: { override: null, default: 'chat', effective: 'chat', inherited: true },
      mentionMode: 'topic',
      firstSeenAt: 1_000,
      hasRole: false,
      hasMessageListener: false,
      hasMessageListenerConfig: false,
    });
    expect(body.chats[0].groupChatPolicy).toMatchObject({
      isOncallChat: true,
      botLoopBreaker: { enabled: false, limit: 9 },
    });

    expect(body.chats[1].replyMode).toEqual({
      override: 'new-topic', default: 'chat', effective: 'new-topic', inherited: false,
    });
    expect(body.chats[1].mentionMode).toBe('never');
    expect(body.chats[1].groupChatPolicy).toEqual({
      chatId: 'oc_1',
      override: { humans: 'restricted', botRounds: { mode: 'unlimited' } },
      botDefault: {
        humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 7 },
      },
      resolved: {
        humans: { effective: 'restricted', source: 'chat', override: 'restricted', botDefault: 'open' },
        bots: { effective: 'open', source: 'bot', override: null, botDefault: 'open' },
        botRounds: {
          effective: { mode: 'unlimited', maxRounds: 10 },
          source: 'chat',
          override: { mode: 'unlimited' },
          botDefault: { mode: 'confirm', maxRounds: 7 },
        },
        hasAnyOverride: true,
      },
      isSessionGroup: false,
      legacyWholeChatGranted: true,
      isOncallChat: false,
      botLoopBreaker: { enabled: false, limit: 9 },
    });
  });
});
