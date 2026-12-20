import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const boundary = vi.hoisted(() => ({ chatId: 'oc_listener_adversarial', sent: vi.fn(() => true) }));
vi.mock('../src/im/lark/client.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return { ...actual, getMessageChatId: vi.fn(async () => boundary.chatId),
    getChatMode: vi.fn(async () => 'group'), getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' })),
    sendMessage: vi.fn(async () => 'om_sent'), replyMessage: vi.fn(async () => 'om_reply'), listChatBotMembers: vi.fn(async () => []) };
});
vi.mock('../src/services/groups-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/groups-store.js')>(), botInChat: vi.fn(async () => true),
}));
vi.mock('../src/im/lark/identity-cache.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/identity-cache.js')>(),
  resolveSender: vi.fn(async (_app: string, openId: string | undefined, senderType: string | undefined) => openId
    ? { openId, type: senderType === 'bot' || senderType === 'app' ? 'bot' : 'user' } : undefined),
}));
vi.mock('../src/core/worker-pool.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/worker-pool.js')>();
  return { ...actual, sendWorkerInput: boundary.sent, forkWorker: vi.fn(),
    getCurrentCliVersion: () => 'test', getCurrentCliVersionForSession: () => 'test' };
});

import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';
import { saveCustomGroupMessageListener, updateGlobalMessageListenerConfig, updateGroupMessageListenerMode } from '../src/services/message-listener-store.js';
import { bindMessageListenerExecution } from '../src/services/message-listener-identity.js';
import { evaluateMessageListener, resolveEffectiveMessageListener } from '../src/services/message-listener.js';
import { resolveBytedcliAuthority, type BytedcliAuthorityDependencies } from '../src/core/bytedcli-broker-authority.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { readAttestedProcessStartIdentity } from '../src/utils/process-identity.js';
import { triggerSessionTurn } from '../src/core/trigger-session.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { __testOnly_activeSessions as daemonActiveSessions, __testOnly_handleThreadReply as handleThreadReply } from '../src/daemon.js';
import { messageListenerRunPreviewTriggerOptions } from '../src/core/dashboard-ipc-server.js';

const appId = 'cli_listener_adversarial', chatId = boundary.chatId;
const creator = { larkAppId: appId, openId: 'ou_creator', unionId: 'on_creator' };
const other = { larkAppId: appId, openId: 'ou_other', unionId: 'on_other' };
const write = parseBytedcliOperation(['codebase', 'mr', 'create', '--repo', 'ns/repo', '--head', 'feature', '--base', 'master', '--title', 'task']);
const roots: string[] = [];
const originalBotsConfig = process.env.BOTS_CONFIG, originalDataDir = config.session.dataDir;

afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); boundary.sent.mockClear();
  sessionStore.__testOnly_setBeforeRowPersist(undefined);
  if (originalBotsConfig === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = originalBotsConfig;
  sessionStore.init('listener-adversarial-detached'); config.session.dataDir = originalDataDir;
  __testOnly_resetBotRegistry(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
  daemonActiveSessions.clear();
});

async function fixture(senderType: 'bot' | 'user' = 'bot', replyMode: 'thread' | 'chat' = 'thread') {
  const root = mkdtempSync(join(tmpdir(), 'listener-adversarial-')); roots.push(root);
  process.env.BOTS_CONFIG = join(root, 'bots.json');
  writeFileSync(process.env.BOTS_CONFIG, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'fixture', cliId: 'claude-code',
    workingDir: root, apiOnly: true, allowedUsers: ['ou_creator', 'ou_other', 'ou_observed'],
    triggerUserAuth: { enabled: true, tools: ['bytedcli'], bytecloudExecution: 'read-machine-write-actor', credentialSource: 'local' } }]));
  __testOnly_resetBotRegistry(); loadBotConfigs().forEach(value => {
    const bot = registerBot(value); bot.resolvedAllowedUsers = ['ou_creator', 'ou_other', 'ou_observed'];
  });
  config.session.dataDir = join(root, 'sessions'); sessionStore.init(appId);
  const saved = await saveCustomGroupMessageListener(appId, chatId, { enabled: true, prompt: 'handle alert', replyPolicy: { mode: replyMode } }, creator);
  expect(saved.ok).toBe(true);
  const listener = () => resolveEffectiveMessageListener(getBot(appId), chatId)!;
  const session = sessionStore.createSession(chatId, 'om_root', 'listener', 'group', replyMode === 'chat' ? 'chat' : 'thread', {
    messageListenerExecution: bindMessageListenerExecution('om_A', listener(), getBot(appId).config.messageListenerGroupRevisions?.[chatId], chatId),
  });
  session.larkAppId = appId; sessionStore.updateSession(session);
  // Match the broker's attested process identity, including Darwin's subsecond start time.
  const start = readAttestedProcessStartIdentity(process.pid)!;
  const ds = { session, larkAppId: appId, chatId, chatType: 'group', scope: replyMode === 'chat' ? 'chat' : 'thread', workerGeneration: 7, cliReady: true,
    worker: { pid: process.pid, killed: false, send: vi.fn() }, localProcessAttestation: { backendType: 'pty',
      workerGeneration: 7, cliPid: process.pid, cliProcStart: start },
    managedTurnOrigin: { capability: 'ab'.repeat(32), turnId: 'om_A', identityTurnId: 'om_A',
      trustedCaller: { senderType, requestUserOpenId: 'ou_observed' }, preexistingProcessIdentities: [`${process.pid}:${start}`] },
    hasHistory: true, lastMessageAt: Date.now(), spawnedAt: Date.now(), cliVersion: 'test',
  } as unknown as DaemonSession;
  const requested: string[] = [];
  const deps: BytedcliAuthorityDependencies = { daemonBootId: 'boot', dataDir: config.session.dataDir,
    findSession: id => id === session.sessionId ? ds : undefined, policy: () => getBot(appId).config.triggerUserAuth,
    contains: () => true, canTalk: () => true, canOperate: (_ds, openId) => openId === creator.openId,
    messageListener: listener, messageListenerGroupRevision: () => getBot(appId).config.messageListenerGroupRevisions?.[chatId],
    identity: async (_app, id) => { requested.push(id); return { type: 'user', openId: id, email: `${id}@example.test` }; },
    unionIdentity: async () => undefined, schedule: () => undefined, authEpoch: () => 0, bindingKey: () => 'binding' };
  const authorize = () => resolveBytedcliAuthority(deps, session.sessionId, { pid: process.pid, procStart: start }, write);
  const disk = () => JSON.parse(readFileSync(process.env.BOTS_CONFIG!, 'utf8'))[0];
  return { root, ds, deps, requested, listener, authorize, disk };
}

describe('listener actor adversarial sequences', () => {
  it.each(['disable', 'delete-recreate', 'permission', 'revocation'] as const)('refuses %s while creator identity lookup waits', async action => {
    const f = await fixture(); vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let started!: () => void, epoch = 0, allowed = true;
    const entering = new Promise<void>(resolve => { started = resolve; });
    Object.assign(f.deps, { authEpoch: () => epoch, canOperate: () => allowed,
      identity: async (_app: string, id: string) => { started(); await new Promise(resolve => setTimeout(resolve, 1000));
        return { type: 'user', openId: id, email: `${id}@example.test` }; } });
    const pending = f.authorize(); await entering;
    await vi.advanceTimersByTimeAsync(500);
    if (action === 'disable') await updateGroupMessageListenerMode(appId, chatId, 'disabled');
    if (action === 'delete-recreate') {
      await updateGroupMessageListenerMode(appId, chatId, 'inherit');
      await saveCustomGroupMessageListener(appId, chatId, { enabled: true, prompt: 'handle alert' }, creator);
    }
    if (action === 'permission') allowed = false;
    if (action === 'revocation') epoch++;
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toMatchObject({ ok: false, errorCode: action === 'revocation' ? 'authorization_revoked' : 'delegation_revoked' });
  });

  it('keeps creator and rule together after rename failure and a cold reload', async () => {
    const f = await fixture(), before = f.disk().groupMessageListenerOverrides[chatId].listener;
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(Object.assign(new Error('injected ENOSPC'), { code: 'ENOSPC' }));
    await expect(saveCustomGroupMessageListener(appId, chatId, { enabled: true, prompt: 'replacement' }, other)).rejects.toThrow('injected ENOSPC');
    expect(f.disk().groupMessageListenerOverrides[chatId].listener).toEqual(before);
    expect(f.listener().creator).toEqual(creator);
    __testOnly_resetBotRegistry(); loadBotConfigs().forEach(registerBot);
    sessionStore.init(appId); f.ds.session = sessionStore.getSession(f.ds.session.sessionId)!;
    expect(await f.authorize()).toMatchObject({ ok: true, authority: { actor: { credentialOpenId: creator.openId } } });
  });

  it('retains A actor binding when listener B arrives before A finishes', async () => {
    const f = await fixture('user', 'chat'); vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const admittedA = await f.authorize(); expect(admittedA.ok).toBe(true);
    const matchB = evaluateMessageListener({ bot: getBot(appId), chatId,
      message: { message_id: 'om_B', message_type: 'text', content: JSON.stringify({ text: 'second alert' }) },
      senderOpenId: 'ou_other', senderTypeRaw: 'user', explicitlyMentionedThisBot: false })!;
    expect(matchB.execution).toMatchObject({ chatId });
    daemonActiveSessions.set(activeSessionKey(f.ds), f.ds);
    let arriveB!: Promise<void>;
    setTimeout(() => { arriveB = handleThreadReply({
      sender: { sender_id: { open_id: 'ou_other', union_id: 'on_other' }, sender_type: 'user' },
      message: { message_id: 'om_B', chat_id: chatId, message_type: 'text', create_time: String(Date.now()),
        content: JSON.stringify({ text: 'second alert' }) },
    }, { larkAppId: appId, chatId, messageId: 'om_B', chatType: 'group', scope: 'chat', anchor: chatId,
      regularGroupTopLevel: true, messageListener: matchB }); }, 500);
    await vi.advanceTimersByTimeAsync(500);
    await arriveB;
    expect(f.ds.session.messageListenerExecutions).toMatchObject({
      om_A: { turnId: 'om_A', chatId }, om_B: { turnId: 'om_B', chatId },
    });
    sessionStore.init(appId); f.ds.session = sessionStore.getSession(f.ds.session.sessionId)!;
    expect(f.ds.session.messageListenerExecutions).toMatchObject({
      om_A: { turnId: 'om_A', chatId }, om_B: { turnId: 'om_B', chatId },
    });
    // IdentityTurn still names A: B is an arrival, rather than its execution.
    expect(f.ds.managedTurnOrigin?.identityTurnId).toBe('om_A');
    expect(await f.authorize()).toMatchObject({ ok: true, authority: { actor: { credentialOpenId: creator.openId } } });
    if (admittedA.ok) expect(await admittedA.authority.recheck()).toBeUndefined();
  });

  it('keeps a pending creator lookup attached to A while listener B arrives', async () => {
    const f = await fixture('bot', 'chat'); vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let started!: () => void;
    const entering = new Promise<void>(resolve => { started = resolve; });
    Object.assign(f.deps, { identity: async (_app: string, id: string) => {
      started(); await new Promise(resolve => setTimeout(resolve, 1000));
      return { type: 'user', openId: id, email: `${id}@example.test` };
    } });
    const pending = f.authorize(); await entering;
    const matchB = evaluateMessageListener({ bot: getBot(appId), chatId,
      message: { message_id: 'om_B', message_type: 'text', content: JSON.stringify({ text: 'second alert' }) },
      senderOpenId: 'ou_other', senderTypeRaw: 'user', explicitlyMentionedThisBot: false })!;
    daemonActiveSessions.set(activeSessionKey(f.ds), f.ds);
    await vi.advanceTimersByTimeAsync(500);
    await handleThreadReply({ sender: { sender_id: { open_id: 'ou_other' }, sender_type: 'user' },
      message: { message_id: 'om_B', chat_id: chatId, message_type: 'text', create_time: String(Date.now()),
        content: JSON.stringify({ text: 'second alert' }) } },
    { larkAppId: appId, chatId, messageId: 'om_B', chatType: 'group', scope: 'chat', anchor: chatId,
      regularGroupTopLevel: true, messageListener: matchB });
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toMatchObject({ ok: true, authority: { actor: { credentialOpenId: creator.openId } } });
  });

  it('persists the receiver preview binding when it appends to an existing real session', async () => {
    const f = await fixture();
    getBot(appId).config.apiOnly = false;
    const turnId = 'trg_listener_preview_adversarial';
    const match = evaluateMessageListener({ bot: getBot(appId), chatId,
      message: { message_id: 'om_root', message_type: 'text', content: JSON.stringify({ text: 'alert' }) },
      senderOpenId: 'ou_other', senderTypeRaw: 'user', explicitlyMentionedThisBot: false })!;
    const active = new Map([[activeSessionKey(f.ds), f.ds]]);
    const result = await triggerSessionTurn({ source: { type: 'ui', connectorId: 'message-listener-preview' },
      target: { kind: 'turn', botId: appId, chatId, rootMessageId: 'om_root' },
      envelope: { format: 'message_listener', sourceName: 'preview', trusted: false }, instruction: 'handle alert',
      presentation: { topicMessage: null } }, { larkAppId: appId, activeSessions: active },
    messageListenerRunPreviewTriggerOptions(turnId, appId, { ...match, messageId: 'om_root' }));
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true }); expect(boundary.sent).toHaveBeenCalled();
    expect(f.ds.session.messageListenerExecution).toEqual({ ...match.execution!, turnId });
    sessionStore.init(appId);
    expect(sessionStore.getSession(f.ds.session.sessionId)?.messageListenerExecution).toEqual({ ...match.execution!, turnId });
  });

  it('does not deliver an existing-session preview if its authority row cannot persist', async () => {
    const f = await fixture(); getBot(appId).config.apiOnly = false;
    const turnId = 'trg_listener_preview_store_failure';
    const before = { ...f.ds.session.messageListenerExecution! };
    sessionStore.__testOnly_setBeforeRowPersist(id => { if (id === f.ds.session.sessionId) throw new Error('injected SQLite busy'); });
    const request = triggerSessionTurn({ source: { type: 'ui', connectorId: 'message-listener-preview' },
      target: { kind: 'turn', botId: appId, chatId, rootMessageId: 'om_root' },
      envelope: { format: 'message_listener', sourceName: 'preview', trusted: false }, instruction: 'handle alert',
      presentation: { topicMessage: null } },
    { larkAppId: appId, activeSessions: new Map([[activeSessionKey(f.ds), f.ds]]) },
    messageListenerRunPreviewTriggerOptions(turnId, appId, { messageId: 'om_root', execution: before }));
    const refused = await request.catch(() => ({ ok: false as const }));
    expect(refused.ok).toBe(false); expect(boundary.sent).not.toHaveBeenCalled();
    sessionStore.__testOnly_setBeforeRowPersist(undefined); sessionStore.init(appId);
    expect(sessionStore.getSession(f.ds.session.sessionId)?.messageListenerExecution).toEqual(before);
  });

  it('refuses a marked observed human when the listener binding is missing without affecting direct human turns', async () => {
    const f = await fixture('user');
    delete f.ds.session.messageListenerExecution; delete f.ds.session.messageListenerExecutions;
    Object.assign(f.ds.managedTurnOrigin!.trustedCaller!, { observedByListener: true });
    expect(await f.authorize()).toMatchObject({ ok: false, errorCode: 'actor_required' });
    const auth = await resolveBytedcliAuthority(f.deps, f.ds.session.sessionId,
      { pid: process.pid, procStart: readAttestedProcessStartIdentity(process.pid)! }, parseBytedcliOperation(['auth', 'status']));
    expect(auth).toMatchObject({ ok: false, errorCode: 'actor_required' }); expect(f.requested).toEqual([]);
    delete f.ds.managedTurnOrigin!.trustedCaller!.observedByListener;
    f.ds.managedTurnOrigin!.identityTurnId = 'om_direct'; f.ds.managedTurnOrigin!.turnId = 'om_direct';
    expect(await f.authorize()).toMatchObject({ ok: true, authority: { actor: { credentialOpenId: 'ou_observed' } } });
  });

  it('does not revive an inherited run after the group is stopped and switched back during credential wait', async () => {
    const f = await fixture();
    await updateGlobalMessageListenerConfig(appId, { enabled: true, prompt: 'global alert task' }, creator);
    await updateGroupMessageListenerMode(appId, chatId, 'inherit');
    const initial = bindMessageListenerExecution('om_A', f.listener(), getBot(appId).config.messageListenerGroupRevisions?.[chatId]);
    f.ds.session.messageListenerExecution = initial;
    f.ds.session.messageListenerExecutions = { om_A: initial };
    sessionStore.updateSession(f.ds.session);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let started!: () => void;
    const entering = new Promise<void>(resolve => { started = resolve; });
    Object.assign(f.deps, { identity: async (_app: string, id: string) => {
      started(); await new Promise(resolve => setTimeout(resolve, 1000));
      return { type: 'user', openId: id, email: `${id}@example.test` };
    } });
    const pending = f.authorize(); await entering;
    await vi.advanceTimersByTimeAsync(300);
    await updateGroupMessageListenerMode(appId, chatId, 'disabled');
    expect(f.listener()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(300);
    await updateGroupMessageListenerMode(appId, chatId, 'inherit');
    await vi.advanceTimersByTimeAsync(400);
    expect(await pending).toMatchObject({ ok: false, errorCode: 'delegation_revoked' });
  });

  it('keeps inherited authority revoked after stopping, cold reload, and switching back', async () => {
    const f = await fixture();
    await updateGlobalMessageListenerConfig(appId, { enabled: true, prompt: 'global alert task' }, creator);
    await updateGroupMessageListenerMode(appId, chatId, 'inherit');
    const initial = bindMessageListenerExecution('om_A', f.listener(), getBot(appId).config.messageListenerGroupRevisions?.[chatId]);
    f.ds.session.messageListenerExecution = initial; f.ds.session.messageListenerExecutions = { om_A: initial };
    sessionStore.updateSession(f.ds.session);
    expect((await f.authorize()).ok).toBe(true);
    await updateGroupMessageListenerMode(appId, chatId, 'disabled');
    __testOnly_resetBotRegistry(); loadBotConfigs().forEach(registerBot); sessionStore.init(appId);
    f.ds.session = sessionStore.getSession(f.ds.session.sessionId)!;
    expect(f.listener()).toBeUndefined();
    await updateGroupMessageListenerMode(appId, chatId, 'inherit');
    expect(await f.authorize()).toMatchObject({ ok: false, errorCode: 'actor_required' });
  });

  it('does not revoke the live task when a group mode save fails before rename', async () => {
    const f = await fixture(), before = f.disk();
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(Object.assign(new Error('injected ENOSPC'), { code: 'ENOSPC' }));
    await expect(updateGroupMessageListenerMode(appId, chatId, 'disabled')).rejects.toThrow('injected ENOSPC');
    expect(f.disk()).toEqual(before);
    expect(await f.authorize()).toMatchObject({ ok: true, authority: { actor: { credentialOpenId: creator.openId } } });
  });
});
