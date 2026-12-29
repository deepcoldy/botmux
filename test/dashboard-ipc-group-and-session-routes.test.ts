import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  routeHasNarrowUntrustedAuth,
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders, fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import { config } from '../src/config.js';
import * as configStore from '../src/services/config-store.js';
import * as botRegistry from '../src/bot-registry.js';
import * as groupsStore from '../src/services/groups-store.js';
import * as sessionGroupsStore from '../src/services/session-groups-store.js';
import * as eventDispatcher from '../src/im/lark/event-dispatcher.js';
import * as larkClient from '../src/im/lark/client.js';
import * as store from '../src/services/session-store.js';
import * as pool from '../src/core/worker-pool.js';
import * as recovery from '../src/core/failed-turn-recovery.js';
import { handleCardCommand } from '../src/core/command-handler.js';
import { dashboardEventBus } from '../src/core/dashboard-events.js';
import { readRolePrivateReplyNotice, readRoleReplyPrivately, writeTeamRoleFile } from '../src/core/role-resolver.js';
import { captureWorkspace } from '../src/core/workspace-recycle-path.js';
import { WORKSPACE_RECYCLE_PROTOCOL, workspaceTarget } from '../src/core/workspace-recycle-model.js';
import type { RecycleRequest } from '../src/core/workspace-recycle-journal.js';

describe('IPC group card mode', () => {
  let handle: IpcServerHandle | undefined;
  let entries: Record<string, any>;
  let configs: Record<string, any>;
  let sessions: Map<string, any>;

  beforeEach(() => {
    entries = { 'app-a': { larkAppId: 'app-a' }, 'app-b': { larkAppId: 'app-b' } };
    configs = { 'app-a': { larkAppId: 'app-a', cliId: 'codex' }, 'app-b': { larkAppId: 'app-b', cliId: 'codex' } };
    sessions = new Map([
      ['a1', { larkAppId: 'app-a', chatId: 'oc_a', streamingCardForced: true }],
      ['a2', { larkAppId: 'app-a', chatId: 'oc_a', streamingCardForced: true }],
      ['a-other-chat', { larkAppId: 'app-a', chatId: 'oc_b', streamingCardForced: true }],
      ['b-same-chat', { larkAppId: 'app-b', chatId: 'oc_a', streamingCardForced: true }],
    ]);
    pool.setActiveSessionsRegistry(sessions as any);
    setLarkAppId('app-a');
    vi.spyOn(botRegistry, 'getBot').mockImplementation(((appId: string) => {
      if (!configs[appId]) throw new Error('not registered');
      return { config: configs[appId] };
    }) as any);
    vi.spyOn(groupsStore, 'listChats').mockResolvedValue([{ chatId: 'oc_a', name: '测试群' }] as any);
    vi.spyOn(configStore, 'rmwBotEntry').mockImplementation(async (appId, mutate: any) => {
      const out = mutate(entries[appId], Object.values(entries));
      return { ok: true, result: out.result };
    });
  });

  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    setIpcAuthSecret(null);
    setLarkAppId('');
    pool.setActiveSessionsRegistry(new Map() as any);
    vi.restoreAllMocks();
  });

  async function request(path: string, body?: unknown) {
    handle ??= await startIpcServer({ port: 0, host: '127.0.0.1' });
    const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, body === undefined ? undefined : {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  }

  const chatState = async () => {
    const chat = (await request('/api/groups')).body.chats[0];
    return {
      master: chat.streamingCardMasterEnabled,
      chat: chat.streamingCardChatEnabled,
      effective: chat.streamingCardEffectiveEnabled,
    };
  };

  it('persists noCardChats, hot-reloads memory, clears forced cards per bot/chat, and syncs with /card off|on', async () => {
    expect(await chatState()).toEqual({ master: true, chat: true, effective: true });
    expect(await request('/api/group-card-mode/oc_a', { enabled: false })).toEqual({ status: 200, body: { ok: true, enabled: false, changed: true } });
    expect(entries['app-a'].noCardChats).toEqual(['oc_a']);
    expect(configs['app-a'].noCardChats).toEqual(['oc_a']);
    expect(entries['app-b'].noCardChats).toBeUndefined();
    expect(await chatState()).toEqual({ master: true, chat: false, effective: false });
    expect(sessions.get('a1').streamingCardForced).toBeUndefined();
    expect(sessions.get('a2').streamingCardForced).toBeUndefined();
    expect(sessions.get('a-other-chat').streamingCardForced).toBe(true);
    expect(sessions.get('b-same-chat').streamingCardForced).toBe(true);

    expect((await request('/api/group-card-mode/oc_a', { enabled: false })).body).toEqual({ ok: true, enabled: false, changed: false });
    configs['app-a'].disableStreamingCard = true;
    expect((await request('/api/group-card-mode/oc_a', { enabled: true })).body).toEqual({ ok: true, enabled: true, changed: true });
    expect(entries['app-a'].noCardChats).toEqual([]);
    expect(await chatState()).toEqual({ master: false, chat: true, effective: false });
  });

  it('rejects malformed input without writes and surfaces storage failure without touching memory', async () => {
    for (const body of [null, {}, [], { enabled: 'false' }, { enabled: 0 }, { enabled: false, chatId: 'oc_a' }, { streamingCard: false }]) {
      expect((await request('/api/group-card-mode/oc_a', body)).status).toBe(400);
    }
    expect((await request('/api/group-card-mode/not_a_chat', { enabled: false })).status).toBe(400);
    expect(configStore.rmwBotEntry).not.toHaveBeenCalled();
    vi.mocked(configStore.rmwBotEntry).mockResolvedValue({ ok: false, reason: 'write_failed' } as any);
    expect(await request('/api/group-card-mode/oc_a', { enabled: false })).toEqual({ status: 500, body: { ok: false, error: 'write_failed' } });
    expect(configs['app-a'].noCardChats).toBeUndefined();
    expect(sessions.get('a1').streamingCardForced).toBe(true);
  });

  it('shares state with the in-chat /card off|on command in both directions', async () => {
    vi.spyOn(eventDispatcher, 'canOperate').mockReturnValue(true);
    const sessionReply = vi.fn(async () => undefined);
    const deps = { sessionReply, activeSessions: new Map() } as any;

    await handleCardCommand('om_root', 'app-a', 'oc_a', 'ou_owner', '/card off', deps);
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(await chatState()).toEqual({ master: true, chat: false, effective: false });
    const afterCommandOff = structuredClone(entries['app-a']);

    await request('/api/group-card-mode/oc_a', { enabled: true });
    expect(entries['app-a'].noCardChats).toEqual([]);
    await handleCardCommand('om_root', 'app-a', 'oc_a', 'ou_owner', '/card on', deps);
    expect(entries['app-a'].noCardChats).toEqual([]);

    await request('/api/group-card-mode/oc_a', { enabled: false });
    expect(entries['app-a']).toEqual(afterCommandOff);
    expect(sessionReply).toHaveBeenCalledTimes(2);
  });
});

describe('IPC group idle-close, reply-mode, and session-group naming config', () => {
  let handle: IpcServerHandle | undefined;
  let entry: any;
  let botConfig: any;
  let chatMode: 'group' | 'topic' | 'p2p' | 'unknown';

  beforeEach(() => {
    entry = { larkAppId: 'app-a', regularGroupReplyMode: 'chat' };
    botConfig = { larkAppId: 'app-a', larkAppSecret: 'test', cliId: 'codex', regularGroupReplyMode: 'chat' };
    chatMode = 'group';
    setLarkAppId('app-a');
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: botConfig } as any);
    vi.spyOn(groupsStore, 'listChats').mockResolvedValue([{ chatId: 'oc_a', name: '测试群' }] as any);
    vi.spyOn(larkClient, 'getChatModeStrict').mockImplementation(async () => chatMode);
    vi.spyOn(configStore, 'rmwBotEntry').mockImplementation(async (_appId, mutate: any) => {
      const out = mutate(entry, [entry]);
      return { ok: true, result: out?.result };
    });
  });

  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    setIpcAuthSecret(null);
    setLarkAppId('');
    vi.restoreAllMocks();
  });

  async function request(path: string, body?: unknown) {
    handle ??= await startIpcServer({ port: 0, host: '127.0.0.1' });
    const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, body === undefined ? undefined : {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  }

  it('group-idle-close reads defaults, hot-reloads valid updates, rejects malformed input, and preserves memory on failure', async () => {
    expect((await request('/api/groups')).body.chats[0].idleClose).toEqual({ enabled: false, duration: 1, unit: 'days' });
    const settings = { enabled: true, duration: 3, unit: 'hours' };
    expect(await request('/api/group-idle-close/oc_a', settings)).toEqual({ status: 200, body: { ok: true, settings } });
    expect(entry.groupIdleClose.oc_a).toEqual(settings);
    expect((await request('/api/groups')).body.chats[0].idleClose).toEqual(settings);

    vi.mocked(configStore.rmwBotEntry).mockClear();
    for (const body of [null, {}, { enabled: true, duration: 0, unit: 'days' }, { enabled: true, duration: 1.5, unit: 'hours' }, { enabled: true, duration: '2', unit: 'hours' }]) {
      expect((await request('/api/group-idle-close/oc_a', body)).status).toBe(400);
    }
    expect((await request('/api/group-idle-close/invalid', { enabled: false, duration: 1, unit: 'days' })).status).toBe(400);
    expect(configStore.rmwBotEntry).not.toHaveBeenCalled();

    delete botConfig.groupIdleClose;
    vi.mocked(configStore.rmwBotEntry).mockResolvedValue({ ok: false, reason: 'write_failed' } as any);
    expect((await request('/api/group-idle-close/oc_a', { enabled: true, duration: 2, unit: 'days' })).status).toBe(500);
    expect(botConfig.groupIdleClose).toBeUndefined();
  });

  it('group-reply-mode projects policy, updates/clears overrides, fails closed on non-regular chats, and exposes chat-mode', async () => {
    expect((await request('/api/groups')).body.chats[0].replyMode)
      .toEqual({ override: null, default: 'chat', effective: 'chat', inherited: true });
    botConfig.chatReplyModes = { oc_a: 'new-topic' };
    expect((await request('/api/groups')).body.chats[0].replyMode)
      .toEqual({ override: 'new-topic', default: 'chat', effective: 'new-topic', inherited: false });

    const events: unknown[] = [];
    const off = dashboardEventBus.subscribe(ev => events.push(ev));
    try {
      expect(await request('/api/group-reply-mode/oc_a', { mode: 'chat' }))
        .toMatchObject({ status: 200, body: { ok: true, chatId: 'oc_a', override: 'chat', inherited: false } });
      expect((await request('/api/group-reply-mode/oc_a', { mode: 'topic' })).body).toMatchObject({ override: 'shared' });
      const cleared = await request('/api/group-reply-mode/oc_a', { mode: 'inherit' });
      expect(cleared).toMatchObject({ status: 200, body: { ok: true, cleared: true, override: null, effective: 'chat', inherited: true } });
      expect(entry.chatReplyModes).toBeUndefined();
      expect(events.filter((e: any) => e.type === 'groups.reply-policy.changed')).toHaveLength(3);
    } finally { off(); }

    entry.chatReplyModes = { oc_a: 'new-topic' };
    botConfig.chatReplyModes = { oc_a: 'new-topic' };
    chatMode = 'topic';
    expect(await request('/api/group-reply-mode/oc_a', { mode: 'chat' })).toEqual({ status: 409, body: { ok: false, error: 'regular_group_required' } });
    chatMode = 'unknown';
    expect(await request('/api/group-reply-mode/oc_a', { mode: 'chat' })).toEqual({ status: 503, body: { ok: false, error: 'chat_mode_unconfirmed' } });
    expect((await request('/api/group-reply-mode/oc_a', { mode: 'inherit' })).body).toMatchObject({ ok: true, cleared: true, inherited: true });

    vi.mocked(configStore.rmwBotEntry).mockClear();
    expect((await request('/api/group-reply-mode/oc_a', { mode: 'bogus' })).status).toBe(400);
    expect((await request('/api/group-reply-mode/oc_a', {})).status).toBe(400);
    expect((await request('/api/group-reply-mode/not-a-chat', { mode: 'chat' })).status).toBe(400);
    expect(configStore.rmwBotEntry).not.toHaveBeenCalled();

    vi.mocked(larkClient.getChatModeStrict).mockClear();
    chatMode = 'topic';
    expect(await request('/api/group-chat-mode/oc_a')).toEqual({ status: 200, body: { ok: true, chatId: 'oc_a', chatMode: 'topic' } });
    chatMode = 'unknown';
    expect((await request('/api/group-chat-mode/oc_a')).body.chatMode).toBe('unknown');
    expect((await request('/api/group-chat-mode/bad')).status).toBe(400);
    expect(larkClient.getChatModeStrict).toHaveBeenCalledTimes(2);
  });

  it('group-mention-mode projects, hot-reloads and validates the per-chat @ policy', async () => {
    expect((await request('/api/groups')).body.chats[0].mentionMode).toBe('always');
    expect(await request('/api/group-mention-mode/oc_a', { mode: 'never' }))
      .toEqual({ status: 200, body: { ok: true, mode: 'never', chatId: 'oc_a' } });
    expect(entry.chatMentionModes).toEqual({ oc_a: 'never' });
    expect(botConfig.chatMentionModes).toEqual({ oc_a: 'never' });
    expect((await request('/api/groups')).body.chats[0].mentionMode).toBe('never');

    chatMode = 'topic';
    expect(await request('/api/group-mention-mode/oc_a', { mode: 'ambient' }))
      .toEqual({ status: 200, body: { ok: true, mode: 'ambient', chatId: 'oc_a' } });
    expect(entry.chatMentionModes).toEqual({ oc_a: 'ambient' });
    expect(botConfig.chatMentionModes).toEqual({ oc_a: 'ambient' });
    // Topic-shaped /group session groups stay managed by the bot: topology
    // passes but the session-group guard still rejects the write.
    const sessionGroupSpy = vi.spyOn(sessionGroupsStore, 'isSessionGroup').mockReturnValue(true);
    expect(await request('/api/group-mention-mode/oc_a', { mode: 'never' }))
      .toEqual({ status: 409, body: { ok: false, error: 'session_group_not_configurable' } });
    expect(botConfig.chatMentionModes).toEqual({ oc_a: 'ambient' });
    sessionGroupSpy.mockRestore();
    chatMode = 'p2p';
    expect(await request('/api/group-mention-mode/oc_a', { mode: 'always' }))
      .toEqual({ status: 409, body: { ok: false, error: 'regular_group_required' } });
    chatMode = 'unknown';
    expect((await request('/api/group-mention-mode/oc_a', { mode: 'always' })).status).toBe(503);
    chatMode = 'group';
    for (const body of [{}, { mode: 'bogus' }, null]) {
      expect((await request('/api/group-mention-mode/oc_a', body)).status).toBe(400);
    }
    expect((await request('/api/group-mention-mode/not-a-chat', { mode: 'always' })).status).toBe(400);
    expect(botConfig.chatMentionModes).toEqual({ oc_a: 'ambient' });
  });

  it('reads entry Agent statistics only from the daemon’s bound Bot and surfaces store failure', async () => {
    const path = '/api/entry-agent-stats';
    const rows = [{ source: 'webhook' as const, connectorId: 'ops', agent: { kind: 'cli' as const, selectionKey: 'traex' },
      cliId: 'traex' as const, model: null, count: 3 }];
    const read = vi.spyOn(store, 'readEntryAgentStats').mockReturnValue(rows);
    expect(routeHasNarrowUntrustedAuth('GET', path)).toBe(false);
    expect(await request(path + '?appId=other')).toEqual({ status: 200, body: { rows } });
    expect(read).toHaveBeenCalledWith('app-a');
    read.mockImplementationOnce(() => { throw new Error('store unavailable'); });
    expect((await request(path)).status).toBe(503);
  });

  it('saves and clears the Feishu entry independently of the bot default, preserving runtime on errors', async () => {
    const path = '/api/feishu-mention-agent';
    const agent = { kind: 'cli', selectionKey: 'traex' };
    expect((await request(path)).body.agent).toBeNull();
    expect(await request(path, { agent })).toEqual({ status: 200, body: { ok: true, agent } });
    expect(entry.feishuMentionAgent).toEqual(agent);
    expect(botConfig.feishuMentionAgent).toEqual(agent);
    expect(botConfig.cliId).toBe('codex');
    expect((await request(path, {})).body.agent).toEqual(agent);
    for (const invalid of [{ kind: 'cli', selectionKey: 'missing-cli' }, { kind: 'template', agentId: 'ag_deleted' }, []]) {
      expect((await request(path, { agent: invalid })).status).toBe(400);
    }
    expect((await request(path)).body.agent).toEqual(agent);
    vi.mocked(configStore.rmwBotEntry).mockRejectedValueOnce(new Error('disk full'));
    expect((await request(path, { agent: null })).status).toBe(500);
    expect(botConfig.feishuMentionAgent).toEqual(agent);
    const weighted = { kind: 'weighted', candidates: [], groups: [{ chatId: 'oc_ops', candidates: [{ agent, weight: 3 }] }] };
    expect((await request(path, { agent: weighted })).body.agent).toEqual(weighted);
    expect((await request(path)).body.agent).toEqual(weighted);
    const missing = { kind: 'template', agentId: 'ag_deleted' };
    const invalidPool = { ...weighted, candidates: [{ agent, weight: 99 }, { agent: missing, weight: 1 }] };
    expect((await request(path, { agent: invalidPool })).status).toBe(400);
    expect((await request(path)).body.agent).toEqual(weighted);
    expect((await request(path, { agent: null })).body.agent).toBeNull();
    expect(entry).not.toHaveProperty('feishuMentionAgent');
  });

  it('session-group-naming-config defaults, persists without clobbering siblings, rejects invalid input, and preserves runtime on error', async () => {
    expect(await request('/api/session-group-naming-config')).toEqual({ status: 200, body: { ok: true, mode: 'ai-summary', model: '' } });

    entry.sessionGroup = { namePrefix: '项目·', naming: { maxLen: 8 }, tag: { mode: 'off' } };
    botConfig.sessionGroup = structuredClone(entry.sessionGroup);
    expect((await request('/api/session-group-naming-config', { mode: 'session-title', model: ' small-model ' })).status).toBe(200);
    expect(entry.sessionGroup).toEqual({ namePrefix: '项目·', naming: { maxLen: 8, mode: 'session-title', model: 'small-model' }, tag: { mode: 'off' } });
    expect((await request('/api/session-group-naming-config')).body).toMatchObject({ mode: 'session-title', model: 'small-model' });
    await request('/api/session-group-naming-config', { mode: 'ai-summary', model: '' });
    expect(botConfig.sessionGroup?.naming).toEqual({ mode: 'ai-summary', maxLen: 8 });

    vi.mocked(configStore.rmwBotEntry).mockClear();
    for (const body of [{}, null, [[]], { mode: ['ai-summary'] }, { mode: 'unknown' }, { mode: 'truncate', model: 123 }, { mode: 'truncate', model: 'a\nb' }]) {
      expect((await request('/api/session-group-naming-config', body)).status).toBe(400);
    }
    expect(configStore.rmwBotEntry).not.toHaveBeenCalled();

    delete botConfig.sessionGroup;
    vi.mocked(configStore.rmwBotEntry).mockRejectedValue(new Error('disk unavailable'));
    expect((await request('/api/session-group-naming-config', { mode: 'truncate' })).status).toBe(500);
    expect(botConfig.sessionGroup).toBeUndefined();
  });
});

describe('privileged failure-recovery HTTP boundary', () => {
  const SECRET = 'isolated-recovery-ipc-test';
  const PATH = '/api/sessions/test-session/failure-recovery';
  let ipc: IpcServerHandle | undefined;

  afterEach(async () => {
    await ipc?.close();
    ipc = undefined;
    setIpcAuthSecret(null);
    setLarkAppId('');
    vi.restoreAllMocks();
  });

  async function call(method: string, signed: boolean, body?: unknown) {
    if (!ipc) {
      setIpcAuthSecret(SECRET);
      setLarkAppId('cli_fixture');
      ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    }
    const headers = signed
      ? daemonIpcAuthHeaders({ secret: SECRET, port: ipc.port, method, path: PATH, headers: { 'content-type': 'application/json' } })
      : { 'content-type': 'application/json' };
    return fetch(`http://127.0.0.1:${ipc.port}${PATH}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  }

  it('requires host HMAC, rejects actor/input overrides, and redacts credentials in GET status', async () => {
    expect(routeHasNarrowUntrustedAuth('POST', PATH)).toBe(false);
    const execute = vi.spyOn(recovery, 'recoverFailedTurn').mockResolvedValue({
      ok: true, state: 'accepted', sessionId: 'new', turnId: 'recovery', originalTurnId: 'om_original',
    });
    for (const body of [{}, { originCapability: 'ab'.repeat(32), originTurnId: 'om_actor' }]) {
      expect((await call('POST', false, body)).status).toBe(401);
    }
    expect(execute).not.toHaveBeenCalled();

    const body = { requestId: 'request-1', turnId: 'om_failed', failedAt: '2026-10-16T00:00:00.000Z', mode: 'fresh' };
    const response = await call('POST', true, body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ state: 'accepted', sessionId: 'new' });
    expect(execute).toHaveBeenCalledWith('test-session', body);
    for (const extra of [{ callerOpenId: 'ou_other' }, { instruction: 'replacement' }]) {
      expect((await call('POST', true, { ...body, ...extra })).status).toBe(400);
    }
    expect(execute).toHaveBeenCalledTimes(1);

    vi.spyOn(pool, 'findActiveBySessionId').mockReturnValue({ session: { lastFailedTurn: {
      turnId: 'om_failed', failedAt: '2026-10-16T00:00:00.000Z', userPrompt: 'private task',
      cliInput: 'private wrapped task', trustedCaller: { requestUserOpenId: 'ou_person' },
      recovery: { requestId: 'request', state: 'attempting', turnId: 'retry', sessionId: 'new', mode: 'fresh' },
    } } } as any);
    const statusRes = await call('GET', true);
    expect(statusRes.status).toBe(200);
    const text = await statusRes.text();
    expect(JSON.parse(text)).toMatchObject({ failure: { actorBound: true, recovery: { state: 'attempting' } } });
    expect(text).not.toContain('private');
    expect(text).not.toContain('ou_person');
    expect(text).not.toContain('trustedCaller');
  });
});

describe('group private-reply settings API', () => {
  let previousDir: string;
  let dir: string;
  let server: IpcServerHandle;
  let base: string;

  beforeAll(async () => {
    previousDir = config.session.dataDir;
    dir = mkdtempSync(join(tmpdir(), 'private-reply-settings-'));
    config.session.dataDir = dir;
    setIpcAuthSecret(null);
    setLarkAppId('cli_private_settings');
    server = await startIpcServer({ host: '127.0.0.1', port: 0 });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await server.close();
    setLarkAppId('');
    config.session.dataDir = previousDir;
    rmSync(dir, { recursive: true, force: true });
  });

  const save = (chatId: string, body: unknown) => fetch(`${base}/api/roles/${chatId}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const read = async (chatId: string) => (await fetch(`${base}/api/roles/${chatId}`)).json();

  it('round-trips settings without requiring a role, preserves them on role edits, isolates bots, and validates patches', async () => {
    expect(await read('oc_roundtrip')).toMatchObject({ replyPrivately: false, privateReplyNotice: '', hasRole: false });
    expect((await save('oc_roundtrip', { replyPrivately: true, privateReplyNotice: '  已私聊发送  ' })).status).toBe(200);
    expect(await read('oc_roundtrip')).toMatchObject({ replyPrivately: true, privateReplyNotice: '已私聊发送', hasRole: false });
    await save('oc_roundtrip', { content: 'group role', injectMode: 'every', dispatchCompletionEnabled: true });
    expect(await read('oc_roundtrip')).toMatchObject({ replyPrivately: true, privateReplyNotice: '已私聊发送', injectMode: 'every', dispatchCompletionEnabled: true });
    expect(await read('oc_other')).toMatchObject({ replyPrivately: false, privateReplyNotice: '' });
    expect(readRoleReplyPrivately('cli_other', 'oc_roundtrip')).toBe(false);
    await save('oc_roundtrip', { replyPrivately: false, privateReplyNotice: '' });
    expect(await read('oc_roundtrip')).toMatchObject({ replyPrivately: false, privateReplyNotice: '', content: 'group role' });

    await save('oc_validation', { replyPrivately: true, privateReplyNotice: 'saved' });
    for (const patch of [
      { replyPrivately: 'false', privateReplyNotice: 'changed' },
      { replyPrivately: false, privateReplyNotice: 42 },
      { replyPrivately: false, privateReplyNotice: 'x'.repeat(501) },
    ]) {
      expect((await save('oc_validation', patch)).status).toBe(400);
      expect(readRoleReplyPrivately('cli_private_settings', 'oc_validation')).toBe(true);
      expect(readRolePrivateReplyNotice('cli_private_settings', 'oc_validation')).toBe('saved');
    }
  });

  it('validates explicit composition before writes and keeps old partial PUTs', async () => {
    const chat = 'oc_composition';
    writeTeamRoleFile('cli_private_settings', 'team');
    for (const patch of [
      { compositionMode: 'unknown', content: 'invalid' },
      { compositionMode: 'append' },
      { compositionMode: 'append', content: null },
    ]) {
      expect((await save(chat, { ...patch, replyPrivately: true })).status).toBe(400);
    }
    expect(await read(chat)).toMatchObject({ hasRole: false, replyPrivately: false, compositionMode: 'replace' });
    expect((await save(chat, {
      content: 'editor', compositionMode: 'append', injectMode: 'once',
      replyPrivately: true, privateReplyNotice: 'notice', dispatchCompletionEnabled: true,
    })).status).toBe(200);
    expect(await read(chat)).toMatchObject({
      content: 'editor', effectiveContent: 'team\n\neditor', compositionMode: 'append',
      replyPrivately: true, privateReplyNotice: 'notice', injectMode: 'once', dispatchCompletionEnabled: true,
    });
    expect(await (await save(chat, { compositionMode: 'replace' })).json()).toEqual({ ok: true, changed: false });
    expect(await read(chat)).toMatchObject({ content: 'editor', effectiveContent: 'editor', compositionMode: 'replace', replyPrivately: true });
    expect(await (await save(chat, { content: null, injectMode: 'every' })).json()).toEqual({ ok: true, changed: false });
    expect(await read(chat)).toMatchObject({ content: 'editor', injectMode: 'every', compositionMode: 'replace' });
  });

  it('reports a read error in individual role details and keeps batch reads tolerant', async () => {
    const chat = 'oc_role_read_error';
    mkdirSync(join(config.session.dataDir, 'roles', 'cli_private_settings', chat + '.md'), { recursive: true });
    expect((await fetch(base + '/api/roles/' + chat)).status).toBe(500);
    const response = await fetch(base + '/api/roles/batch', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatIds: [chat] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ roles: [{ chatId: chat, hasRole: false }] });
  });
});

describe('workspace recycle host IPC', () => {
  let server: IpcServerHandle | undefined;
  const roots: string[] = [];
  const secret = 'isolated-workspace-recycle-ipc-secret';
  let originalDataDir: string;

  beforeEach(() => { originalDataDir = config.session.dataDir; });
  afterEach(async () => {
    await server?.close(); server = undefined;
    store.init('fixture-app');
    config.session.dataDir = originalDataDir;
    setIpcAuthSecret(null); setLarkAppId(''); pool.setActiveSessionsRegistry(new Map());
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('requires host HMAC, routes exact owner, and completes through the actual endpoint', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-recycle-ipc-')); roots.push(root);
    const workspacePath = join(root, 'work'); mkdirSync(workspacePath);
    const dataDir = join(root, 'data'); mkdirSync(dataDir);
    config.session.dataDir = dataDir; store.init('fixture-app'); setLarkAppId('fixture-app');
    setIpcAuthSecret(secret); pool.setActiveSessionsRegistry(new Map());
    server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const session = store.createSession('fixture-chat', 'fixture-thread', 'fixture', 'group');
    Object.assign(session, { larkAppId: 'fixture-app', workingDir: workspacePath, backendType: 'riff' });
    store.updateSession(session);
    const workspace = captureWorkspace(workspacePath);
    const target = workspaceTarget(session, workspace)!;
    const request: RecycleRequest = { protocol: WORKSPACE_RECYCLE_PROTOCOL, operationId: 'ipc-op', workspace, target, peers: [{ sessionId: session.sessionId, larkAppId: 'fixture-app' }] };
    const unsigned = await loopbackFetch(`http://127.0.0.1:${server.port}/api/workspace-recycle/prepare`, {
      method: 'POST', body: JSON.stringify({ ...request, originCapability: 'not-a-host-capability' }), headers: { 'Content-Type': 'application/json' },
    });
    expect(unsigned.status).toBe(401);
    const post = (action: string, body: unknown) => fetchDaemonIpc(server!.port, `/api/workspace-recycle/${action}`, {
      method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10_000),
    }, secret);
    const wrongOwner = await post('prepare', { ...request, target: { ...target, larkAppId: 'other' }, peers: [{ sessionId: session.sessionId, larkAppId: 'other' }] });
    expect(wrongOwner.status).toBe(409);
    const prepared = await post('prepare', request);
    expect(prepared.status).toBe(200);
    expect(await prepared.json()).toMatchObject({ ok: true, status: 'prepared' });
    expect((await post('close', request)).status).toBe(409);
    rmSync(workspacePath, { recursive: true });
    const result = await post('close', request);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ ok: true, status: 'closed', journal: { after: { registered: false } } });
    expect(store.readSessionRowFromDisk(session.sessionId, 'fixture-app', dataDir)?.status).toBe('closed');
  });
});
