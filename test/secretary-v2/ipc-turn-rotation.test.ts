/** 秘书 IPC：血缘核验（异步）期间回合轮换，旧请求不得按新回合身份执行。
 * 真实 HTTP IPC 路由与鉴权；只替换进程血缘核验与动作执行。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedPersistedSessionRows } from '../helpers/session-store-disk.js';
import { spawnTsScript } from '../helpers/ts-runner.js';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/secretary-ipc-import-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  return {
    duringLineage: vi.fn(),
    attest: vi.fn(),
    reply: vi.fn(),
    routing: vi.fn(async () => ({ mode: 'group', external: false })),
    send: vi.fn(),
    detail: vi.fn(),
    execute: vi.fn(async (..._args: unknown[]) => ({ executed: true })),
  };
});
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));
vi.mock('../../src/im/lark/client.js', async () => ({
  ...await vi.importActual<any>('../../src/im/lark/client.js'),
  getMessageDetail: mocks.detail,
  getChatRoutingFacts: mocks.routing,
  replyMessage: mocks.reply,
}));
vi.mock('../../src/secretary-v2/daemon-wiring.js', async () => ({
  ...await vi.importActual<any>('../../src/secretary-v2/daemon-wiring.js'),
  createSecretaryV2Deps: (appId: string, dataDir: string) => ({ appId, dataDir, send: mocks.send,
    topicRoot: async () => ({ chatId: 'oc_group', threadId: 'omt_topic' }),
    selfOpenId: () => 'ou_self', chatBotMembers: async () => [{ openId: 'ou_exec', displayName: 'Exec' }],
    listAuthorizedCandidateChats: async () => [{ chatId: 'oc_group', chatMode: 'group', name: '项目群' }],
    isBotInChat: async () => true, isUserInChat: async () => true, canOperate: () => true }),
}));
vi.mock('../../src/core/current-actor-attestation.js', async () => ({
  ...await vi.importActual<any>('../../src/core/current-actor-attestation.js'),
  resolveLoopbackPeerProcesses: async () => {
    mocks.duringLineage();
    return { ok: true, peer: { pid: process.pid, procStart: '1' } };
  },
  attestCurrentExecutionLoopbackPeer: mocks.attest,
}));
vi.mock('../../src/secretary-v2/host.js', async () => ({
  ...await vi.importActual<any>('../../src/secretary-v2/host.js'),
  executeSecretaryV2Action: async (context: unknown, action: { action: string }) => action.action === 'deliver'
    ? (await vi.importActual<any>('../../src/secretary-v2/host.js')).executeSecretaryV2Action(context, action)
    : mocks.execute(context, action),
}));
import { __testOnly_activeSessions as sessions, __testOnly_setDaemonLarkAppId as setApp } from '../../src/daemon.js';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../../src/core/dashboard-ipc-server.js';
import { setActiveSessionsRegistry } from '../../src/core/worker-pool.js';
import { registerBot } from '../../src/bot-registry.js';
import { activeSessionKey, type DaemonSession } from '../../src/core/types.js';
import { config } from '../../src/config.js';
import { SECRETARY_V2_ROUTE } from '../../src/secretary-v2/cli.js';
import { daemonIpcAuthHeaders } from '../../src/core/daemon-ipc-auth.js';
import { boardDirFor, enableBinding } from '../../src/secretary-v2/bindings.js';
import { SecretaryRequests } from '../../src/secretary-v2/unified.js';
import { __resetSecretaryInboundForTest, rememberSecretaryInbound } from '../../src/secretary-v2/host.js';

const APP = 'cli_secretary_ipc';
const EXECUTOR_TURN = { capability: 'e'.repeat(64), turnId: 'turn-executor', dispatchAttempt: 1 };
const OWNER_TURN = { capability: 'o'.repeat(64), turnId: 'turn-owner', dispatchAttempt: 2, callerOpenId: 'ou_owner' };
let sandbox: string;
let server: IpcServerHandle;
let ds: DaemonSession;
const originalDataDir = config.session.dataDir;

beforeEach(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'secretary-ipc-'));
  const root = join(sandbox, 'data');
  mkdirSync(root);
  config.session.dataDir = root;
  registerBot({ larkAppId: APP, larkAppSecret: 'test', cliId: 'claude-code', allowedUsers: [] });
  setApp(APP); sessions.clear(); setActiveSessionsRegistry(sessions);
  ds = {
    larkAppId: APP, chatId: 'oc_secretary', scope: 'thread', workerGeneration: 1,
    session: { sessionId: 'source', larkAppId: APP, chatId: 'oc_secretary', rootMessageId: 'om_root',
      scope: 'thread', status: 'active', createdAt: new Date().toISOString(), title: 'test' },
    managedTurnOrigin: { ...EXECUTOR_TURN },
  } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds);
  // 血缘核验对「核验时」的活体回合出证明（与真实实现一致）。
  mocks.attest.mockReset().mockImplementation(() => {
    const origin = ds.managedTurnOrigin!;
    return { ds, turnId: origin.turnId, generation: 1, dispatchAttempt: origin.dispatchAttempt,
      capability: origin.capability, workerPid: process.pid, workerProcStart: '1', processIdentities: [] };
  });
  mocks.duringLineage.mockReset();
  mocks.execute.mockClear();
  setIpcAuthSecret('test-ipc-secret');
  server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});
afterEach(async () => {
  vi.unstubAllEnvs(); __resetSecretaryInboundForTest();
  await server?.close(); setApp(undefined); setIpcAuthSecret(null);
  sessions.clear(); setActiveSessionsRegistry(undefined); config.session.dataDir = originalDataDir;
  rmSync(sandbox, { recursive: true, force: true });
});

// 宿主 HMAC 签名、不带 capability 声明：只能走 loopback 血缘证明这条路。
async function secretary() {
  const headers = daemonIpcAuthHeaders({ secret: 'test-ipc-secret', port: server.port,
    method: 'POST', path: SECRETARY_V2_ROUTE, headers: { 'content-type': 'application/json' } });
  const response = await fetch(`http://127.0.0.1:${server.port}${SECRETARY_V2_ROUTE}`, {
    method: 'POST', headers,
    body: JSON.stringify({ sessionId: 'source', action: 'node.show' }),
  });
  return { status: response.status, body: await response.json() as any };
}

async function runOwnerCli(turnId: string, args: string[], captureLark = false) {
  const dataDir = config.session.dataDir;
  sessions.clear();
  ds.chatType = 'p2p'; ds.scope = 'chat';
  Object.assign(ds.session, { scope: 'chat', chatType: 'p2p', rootMessageId: undefined, cliId: 'claude-code', workingDir: sandbox });
  ds.managedTurnOrigin = { ...OWNER_TURN, turnId };
  sessions.set(activeSessionKey(ds), ds);
  mkdirSync(join(sandbox, '.botmux'), { recursive: true, mode: 0o700 });
  writeFileSync(join(sandbox, '.botmux', '.dashboard-secret'), 'test-ipc-secret', { mode: 0o600 });
  mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
  writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: 'source', turnId }));
  writeFileSync(join(sandbox, 'bots.json'), JSON.stringify([{ larkAppId: APP, larkAppSecret: 'test', cliId: 'claude-code' }]));
  seedPersistedSessionRows(dataDir, APP, { source: { ...ds.session, turnReplyContexts: { [turnId]: { target: null, inThread: false } } } });
  const entry = captureLark ? '../fixtures/send-reply-card-capture.ts' : '../../src/cli.ts';
  const child = spawnTsScript(join(import.meta.dirname, entry), args, { stdio: ['ignore', 'pipe', 'pipe'], env: {
    PATH: process.env.PATH, HOME: sandbox, BOTS_CONFIG: join(sandbox, 'bots.json'), SESSION_DATA_DIR: dataDir,
    BOTMUX_SESSION_ID: 'source', BOTMUX_LARK_APP_ID: APP, BOTMUX_TURN_ID: turnId, BOTMUX_DAEMON_IPC_PORT: String(server.port),
  } });
  let output = '';
  child.stdout.on('data', chunk => { output += String(chunk); });
  child.stderr.on('data', chunk => { output += String(chunk); });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  expect(code, output).toBe(0);
  return output;
}

describe('secretary v2 IPC lineage proof', () => {
  it.each([false, true])('routes live DM delivery through CLI and IPC (mention=%s)', async mention => {
    const binding = enableBinding(config.session.dataDir, { secretaryAppId: APP, ownerUnionId: 'on_owner', ownerOpenId: 'ou_owner', dmChatId: ds.chatId });
    const turnId = 'om_dm_delivery';
    rememberSecretaryInbound(APP, turnId, { chatId: ds.chatId, openId: 'ou_owner', unionId: 'on_owner', senderType: 'user',
      deliveryIntent: { revision: binding.revision, literal: { selector: '项目群', text: '开始分析' } } });
    mocks.send.mockReset().mockImplementation(async input => { await input.beforeWrite(); return 'om_group_receipt'; });
    const output = await runOwnerCli(turnId, ['secretary', 'deliver', ...(mention ? ['--mention', 'Exec'] : [])]);
    expect(output).toContain('om_group_receipt');
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'oc_group',
      text: mention ? '<at user_id="ou_exec"></at> 开始分析' : '开始分析', requireExactText: true }));
    expect(mocks.send.mock.calls[0][0].topicId).toBeUndefined();
  }, 30000);

  it.each([false, true].flatMap(inThread => ['plain', 'mention', 'deliver'].map(mode => ({ inThread, mode }))))('routes $mode to its original message (thread=$inThread)', async ({ inThread, mode }) => {
    const dataDir = config.session.dataDir;
    const binding = enableBinding(dataDir, { secretaryAppId: APP, ownerUnionId: 'on_owner', ownerOpenId: 'ou_owner', dmChatId: ds.chatId });
    const origin = { requestId: 'a'.repeat(24), revision: binding.revision, chatId: 'oc_group', messageId: 'om_question',
      createdAt: Date.now(), allowPublicReply: true as const, ...(inThread ? { topicId: 'om_topic', threadId: 'omt_topic' } : {}) };
    const turnId = `secretary_${origin.requestId}`;
    const requests = new SecretaryRequests(dataDir, binding);
    requests.open(origin); requests.admit(origin.requestId);
    rememberSecretaryInbound(APP, turnId, { chatId: origin.chatId, topicId: origin.topicId, openId: 'ou_owner', unionId: 'on_owner', senderType: 'user' });
    mocks.detail.mockImplementation(async (_app, messageId) => ({ items: [{ chat_id: 'oc_group', deleted: false, message_id: messageId,
      thread_id: origin.threadId, root_id: messageId === origin.messageId ? origin.topicId : undefined }] }));
    mocks.reply.mockReset().mockImplementation(async (...args) => { await args[7].beforeWrite(); return 'om_result'; });
    const addressing = mode === 'plain' ? ['--no-mention'] : ['--mention', 'Exec', '--mention', 'ou_owner'];
    const text = '按新的安排分工：开发助手负责先搭框架。样式暂不做；不要动已有组件和线上环境。';
    await runOwnerCli(turnId, mode === 'deliver'
      ? ['secretary', 'deliver', '--chat', origin.chatId, ...addressing, '--text', text]
      : ['send', '--response-kind', 'final', ...addressing, '--secretary-public', origin.requestId, text]);
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.reply).toHaveBeenCalledWith(APP, 'om_question', mode === 'plain' ? text : `<at user_id="ou_exec"></at> <at user_id="ou_owner"></at> ${text}`, 'text', inThread,
      mode === 'deliver' ? expect.stringMatching(/^reply-[a-f0-9]{24}$/) : `reply-${origin.requestId}`,
      { chatId: 'oc_group' }, expect.objectContaining({ singleAttempt: true, requireExactText: true }));
  }, 30000);

  it('sends only a private review card for an external public reply and preserves recipients', async () => {
    const dataDir = config.session.dataDir;
    const binding = enableBinding(dataDir, { secretaryAppId: APP, ownerUnionId: 'on_owner', ownerOpenId: 'ou_owner', dmChatId: ds.chatId });
    const origin = { requestId: 'b'.repeat(24), revision: binding.revision, chatId: 'oc_group', messageId: 'om_question',
      createdAt: Date.now(), allowPublicReply: true as const };
    const turnId = `secretary_${origin.requestId}`;
    const requests = new SecretaryRequests(dataDir, binding);
    requests.open(origin); requests.admit(origin.requestId);
    rememberSecretaryInbound(APP, turnId, { chatId: origin.chatId, openId: 'ou_owner', unionId: 'on_owner', senderType: 'user' });
    mocks.detail.mockResolvedValue({ items: [{ chat_id: origin.chatId, deleted: false, message_id: origin.messageId }] });
    mocks.routing.mockResolvedValueOnce({ mode: 'group', external: true });
    mocks.reply.mockClear();
    const output = await runOwnerCli(turnId, ['send', '--response-kind', 'final', '--mention', 'Exec', '--secretary-public', origin.requestId, '请跟进'], true);
    expect(mocks.reply).not.toHaveBeenCalled();
    const writes = output.split('\n').filter(line => line.startsWith('CAPTURE_REPLY=')).map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)).body);
    expect(writes).toEqual([expect.objectContaining({ receive_id: ds.chatId, msg_type: 'interactive' })]);
    expect(JSON.stringify(writes[0].content)).toContain('@Exec (ou_exec)');
    expect(requests.quotedDecision('om_separate_message', true)).toMatchObject({ requestId: origin.requestId });
  }, 30000);

  it.each(['internal', 'external'])('pins the %s audience of an ordinary CLI final reply before private approval', async audience => {
    const dataDir = config.session.dataDir;
    const binding = enableBinding(dataDir, { secretaryAppId: APP, ownerUnionId: 'on_owner', ownerOpenId: 'ou_owner', dmChatId: ds.chatId });
    const origin = { requestId: 'c'.repeat(24), revision: binding.revision, chatId: 'oc_group', messageId: 'om_question',
      createdAt: Date.now(), allowPublicReply: true as const };
    const turnId = `secretary_${origin.requestId}`;
    const requests = new SecretaryRequests(dataDir, binding);
    requests.open(origin); requests.admit(origin.requestId);
    rememberSecretaryInbound(APP, turnId, { chatId: origin.chatId, openId: 'ou_owner', unionId: 'on_owner', senderType: 'user' });
    mocks.detail.mockResolvedValue({ items: [{ chat_id: origin.chatId, deleted: false, message_id: origin.messageId }] });
    mocks.reply.mockClear();
    mocks.routing.mockResolvedValueOnce({ mode: 'group', external: audience === 'external' });
    const output = await runOwnerCli(turnId, ['send', '--response-kind', 'final', '--no-mention', '确认稿'], true);
    expect(mocks.reply).not.toHaveBeenCalled();
    const writes = output.split('\n').filter(line => line.startsWith('CAPTURE_REPLY=')).map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)).body);
    expect(writes).toEqual([expect.objectContaining({ receive_id: ds.chatId, msg_type: 'interactive' })]);
    const path = join(boardDirFor(dataDir, APP, binding.ownerUnionId), 'requests', `${origin.requestId}.json`);
    expect(JSON.parse(readFileSync(path, 'utf8')).audience).toBe(audience);
    const restored = new SecretaryRequests(dataDir, binding);
    const decision = restored.quotedDecision('om_separate_message', true)!;
    const sent = vi.fn();
    const approval = restored.decide(decision.requestId, decision.proof, true, {
      internalGroup: async () => false, isUserInChat: async () => true, isBotInChat: async () => true,
      canOperate: () => true, topicRoot: async () => ({ chatId: origin.chatId }),
      reply: async (_origin, body, _kind, _uuid, check) => { await check(); sent(body); return 'om_reply'; },
    }, 'om_separate_message');
    if (audience === 'external') {
      await expect(approval).resolves.toBe('om_reply');
      expect(sent).toHaveBeenCalledExactlyOnceWith('确认稿');
    } else {
      await expect(approval).rejects.toThrow('secretary_audience_changed');
      expect(sent).not.toHaveBeenCalled();
    }
  }, 30000);

  it('executes when the turn stays put during lineage verification', async () => {
    expect(await secretary()).toMatchObject({ status: 200, body: { ok: true, executed: true } });
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  it('turn rotates from executor turn to owner turn during lineage verification', async () => {
    mocks.duringLineage.mockImplementation(() => { ds.managedTurnOrigin = { ...OWNER_TURN }; });
    expect(await secretary()).toMatchObject({ status: 409, body: { ok: false, error: 'secretary_turn_rotated' } });
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('rejects when the origin is rotated in place during lineage verification', async () => {
    mocks.duringLineage.mockImplementation(() => { Object.assign(ds.managedTurnOrigin!, OWNER_TURN); });
    expect(await secretary()).toMatchObject({ status: 409, body: { ok: false, error: 'secretary_turn_rotated' } });
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
