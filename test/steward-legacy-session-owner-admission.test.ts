/**
 * Real daemon admission for legacy steward owner repair. Only Lark network and
 * ordinary worker forwarding are mocked: the session row, owner authority,
 * daemon route, IPC server and (for the refork assertion) worker/CLI are real.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const ownRoot = `${process.env.TMPDIR ?? '/tmp'}/botmux-steward-owner-admission-${process.pid}`;
  const dataDir = `${ownRoot}/data`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  return {
    ownRoot,
    dataDir,
    replyMessage: vi.fn(async (..._args: any[]) => 'om_reply'),
    sendMessage: vi.fn(async (..._args: any[]) => 'om_sent'),
    getChatMode: vi.fn(async () => 'group' as 'group' | 'topic' | 'p2p'),
    getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
    resolveSender: vi.fn(async (_appId: string, openId?: string, senderType?: string) => (
      openId ? { openId, type: senderType === 'app' || senderType === 'bot' ? 'bot' as const : 'user' as const } : undefined
    )),
    forkWorker: vi.fn((..._args: any[]) => undefined),
    sendWorkerInput: vi.fn((..._args: any[]) => true),
    downloadResources: vi.fn(async (..._args: any[]) => ({ attachments: [] as unknown[], needLogin: false })),
    mutateOwnedSessionsAtomically: vi.fn(),
    realMutateOwnedSessionsAtomically: undefined as any,
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});
vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(() => ({ onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() })),
}));
vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    replyMessage: mocks.replyMessage,
    sendMessage: mocks.sendMessage,
    getChatMode: mocks.getChatMode,
    getChatModeStrict: mocks.getChatMode,
    getChatNameAndMode: mocks.getChatNameAndMode,
    getChatInfo: vi.fn(async () => ({ userCount: 1, botCount: 2 })),
    getChatRoutingFacts: vi.fn(async () => ({ external: false, mode: 'group' as const })),
    listChatBotMembers: vi.fn(async () => []),
    resolveAllowedUsersWithMap: vi.fn(async (_appId: string, users: string[]) => ({ resolved: users, map: new Map() })),
    sendUserMessage: vi.fn(async () => 'om_dm'),
    updateMessage: vi.fn(async () => undefined),
    addReaction: vi.fn(async () => 'reaction'),
  };
});
vi.mock('../src/im/lark/identity-cache.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/identity-cache.js');
  return { ...actual, resolveSender: (...args: any[]) => mocks.resolveSender(...args) };
});
vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return {
    ...actual,
    forkWorker: (...args: any[]) => mocks.forkWorker(...args),
    sendWorkerInput: (...args: any[]) => mocks.sendWorkerInput(...args),
  };
});
vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return { ...actual, downloadResources: (...args: any[]) => mocks.downloadResources(...args) };
});
vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  mocks.realMutateOwnedSessionsAtomically = actual.mutateOwnedSessionsAtomically;
  return {
    ...actual,
    mutateOwnedSessionsAtomically: (...args: any[]) => mocks.mutateOwnedSessionsAtomically(...args),
  };
});

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerBot, getBot, ownerUnionIdVerdict } from '../src/bot-registry.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_handleThreadReply as handleThreadReply,
} from '../src/daemon.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import {
  createSession,
  getSessionFresh,
  init,
  updateSession,
} from '../src/services/session-store.js';
import { adminListFingerprint, writeBotAdminUnions } from '../src/services/bot-admin-unions-store.js';
import {
  setIpcAuthSecret,
  setLarkAppId,
  setStewardHostService,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { messageAckRegistry } from '../src/core/steward/message-ack.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const APP = 'cli_steward_owner_admission';
const APP_OPEN_ID = 'ou_steward_owner_admission_bot';
const CHAT = 'oc_steward_owner_admission';
const OWNER = 'ou_admission_owner';
const OWNER_UNION = 'on_admission_owner';
const OTHER_OPEN = 'ou_admission_other';
const OTHER_UNION = 'on_admission_other';
const CAP = 'cd'.repeat(32);
const SECRET = 'steward-owner-admission-test-secret';
let seq = 0;
let handle: IpcServerHandle;

function seedLegacySession(): DaemonSession {
  const session = createSession(CHAT, CHAT, 'legacy steward', 'group', 'chat', { source: 'external' });
  session.larkAppId = APP;
  session.ownerOpenId = undefined;
  session.ownerUnionId = undefined;
  updateSession(session);
  const ds = {
    scope: 'chat', chatId: CHAT, chatType: 'group', larkAppId: APP,
    worker: { killed: false, send: vi.fn() }, workerPort: null, workerToken: null,
    spawnedAt: Date.now(), cliVersion: '1.0.0', lastMessageAt: Date.now(),
    hasHistory: true, workingDir: mocks.dataDir, ownerOpenId: undefined,
    managedTurnOrigin: { capability: CAP, turnId: 'turn_current' }, session,
  } as unknown as DaemonSession;
  activeSessions.set(sessionKey(CHAT, APP), ds);
  return ds;
}

function ownerEvent(unionId?: string): { data: any; ctx: RoutingContext } {
  const messageId = `om_steward_owner_admission_${++seq}`;
  const data = {
    sender: {
      sender_id: { open_id: OWNER, ...(unionId ? { union_id: unionId } : {}) },
      sender_type: 'user',
    },
    message: {
      message_id: messageId, chat_id: CHAT, chat_type: 'group', message_type: 'text',
      content: JSON.stringify({ text: 'continue' }), create_time: String(Date.now()),
    },
  };
  return {
    data,
    ctx: { chatId: CHAT, messageId, chatType: 'group', scope: 'chat', anchor: CHAT, larkAppId: APP } as RoutingContext,
  };
}

async function postSessions() {
  const path = `/api/sessions/${activeSessions.get(sessionKey(CHAT, APP))!.session.sessionId}/steward`;
  const headers = new Headers({ 'content-type': 'application/json' });
  const signed = daemonIpcAuthHeaders({ secret: SECRET, port: handle.port, method: 'POST', path });
  signed.forEach((value, key) => headers.set(key, value));
  return fetch(`http://127.0.0.1:${handle.port}${path}`, {
    method: 'POST', headers,
    body: JSON.stringify({ action: 'sessions', originCapability: CAP, originTurnId: 'turn_current' }),
  });
}

async function waitForReport(path: string): Promise<{ owner: string | null; legacyOwner: string | null }> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      const text = readFileSync(path, 'utf8');
      if (text) return JSON.parse(text);
    } catch { /* not created yet, or the truncate/create window */ }
    if (Date.now() >= deadline) throw new Error('fake CLI owner report timeout');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function runRealWorker(ownerOpenId: string | undefined) {
  const root = mkdtempSync(join('/tmp', 'steward-owner-refork-'));
  const script = join(root, 'fake-cli.cjs');
  const report = join(root, 'report.json');
  const bots = join(root, 'bots.json');
  writeFileSync(script, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({
  owner: process.env.BOTMUX_OWNER_OPEN_ID ?? null,
  legacyOwner: process.env.__OWNER_OPEN_ID ?? null,
}));
console.log('Ready >');
setTimeout(() => {}, 30000);
`, { mode: 0o700 });
  writeFileSync(bots, JSON.stringify([{ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code' }]));
  const child = spawnTsScript(join(process.cwd(), 'src/worker.ts'), [], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: join(root, 'data'),
      BOTS_CONFIG: bots,
      BOTMUX_NO_CLAIM: '1',
      BOTMUX_TMUX_SOCKET: `steward-owner-refork-${randomUUID().slice(0, 8)}`,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let diagnostics = '';
  child.stdout?.on('data', chunk => { diagnostics += String(chunk); });
  child.stderr?.on('data', chunk => { diagnostics += String(chunk); });
  try {
    child.send({
      type: 'init', sessionId: randomUUID(), chatId: 'virtual_probe', rootMessageId: 'oc_probe',
      workingDir: root, cliId: 'claude-code', cliPathOverride: script, backendType: 'tmux',
      prompt: '', apiOnly: true, larkAppId: APP, larkAppSecret: '', ownerOpenId,
      loadedBotsConfigPath: bots, loadedBotsConfigProvenance: 'loaded', promptInjection: 'none',
    });
    return await waitForReport(report);
  } catch (error) {
    throw new Error(`real worker owner probe: ${String(error)}\n${diagnostics}`);
  } finally {
    const exited = once(child, 'exit');
    try { if (child.connected) child.send({ type: 'close' }, () => {}); } catch { /* already exited */ }
    const killer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { if (child.exitCode === null && child.signalCode === null) await exited; } finally { clearTimeout(killer); }
    rmSync(root, { recursive: true, force: true });
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.mutateOwnedSessionsAtomically.mockImplementation(
    (...args: any[]) => mocks.realMutateOwnedSessionsAtomically(...args),
  );
  rmSync(mocks.dataDir, { recursive: true, force: true });
  mkdirSync(mocks.dataDir, { recursive: true });
  writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([]));
  activeSessions.clear();
  setActiveSessionsRegistry(activeSessions);
  registerBot({
    larkAppId: APP, larkAppSecret: 'secret', cliId: 'claude-code',
    allowedUsers: [OWNER], defaultWorkingDir: mocks.dataDir,
    steward: { enabled: true, chatId: CHAT },
  } as any);
  const bot = getBot(APP);
  bot.resolvedAllowedUsers = [OWNER];
  bot.rawAllowedUserResolution = new Map([[OWNER, OWNER]]);
  bot.botOpenId = APP_OPEN_ID;
  bot.botName = 'Steward';
  init(APP);
  mocks.getChatMode.mockResolvedValue('group');
  mocks.sendWorkerInput.mockReturnValue(true);
  setLarkAppId(APP);
  setIpcAuthSecret(SECRET);
  setStewardHostService(undefined);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  await handle.close();
  setStewardHostService(undefined);
  setIpcAuthSecret(null);
  setLarkAppId('');
  activeSessions.clear();
  setActiveSessionsRegistry(undefined);
});

afterAll(() => {
  rmSync(mocks.ownRoot, { recursive: true, force: true });
});

describe('legacy steward owner repair through real daemon admission', () => {
  it('persists a direct owner, unlocks IPC, and supplies the repaired owner to a later real worker', async () => {
    const ds = seedLegacySession();
    const before = await postSessions();
    expect(before.status).toBe(403);
    expect(await before.json()).toMatchObject({ error: 'owner_identity_unavailable', reason: 'session_owner_unavailable' });

    const { data, ctx } = ownerEvent(OWNER_UNION);
    await handleThreadReply(data, ctx);

    expect(getSessionFresh(ds.session.sessionId)).toMatchObject({ ownerOpenId: OWNER, ownerUnionId: OWNER_UNION });
    const after = await postSessions();
    expect(after.status).toBe(200);
    expect(await after.json()).toMatchObject({ ok: true });

    const report = await runRealWorker(ds.ownerOpenId);
    expect(report).toEqual({ owner: OWNER, legacyOwner: OWNER });
    expect(ds.ownerOpenId).toBe(OWNER);
  }, 40_000);

  it('does not let an internal continuation provide owner evidence', async () => {
    const ds = seedLegacySession();
    const { data, ctx } = ownerEvent(OWNER_UNION);
    ctx.completionProposalContinuation = true;
    await handleThreadReply(data, ctx);

    expect(getSessionFresh(ds.session.sessionId)?.ownerOpenId).toBeUndefined();
    expect(ds.ownerOpenId).toBeUndefined();
    const response = await postSessions();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'owner_identity_unavailable', reason: 'session_owner_unavailable' });
  });

  it('never combines a fallback open_id with an unverified configured union', async () => {
    const bot = getBot(APP);
    bot.config.ownerOpenId = 'ou_removed_owner';
    bot.config.ownerUnionId = OTHER_UNION;
    bot.rawAllowedUserResolution = new Map([[OWNER, OWNER], [OTHER_UNION, OTHER_OPEN]]);
    expect(ownerUnionIdVerdict(APP, OWNER, OTHER_UNION)).toBe('mismatch');
    const ds = seedLegacySession();

    const { data, ctx } = ownerEvent();
    await handleThreadReply(data, ctx);

    expect(getSessionFresh(ds.session.sessionId)).toMatchObject({ ownerOpenId: OWNER });
    expect(getSessionFresh(ds.session.sessionId)?.ownerUnionId).toBeUndefined();
    expect(ds.ownerOpenId).toBe(OWNER);
  });

  it('keeps a configured union when registry evidence proves the same principal', async () => {
    const bot = getBot(APP);
    bot.config.ownerOpenId = OWNER;
    bot.config.ownerUnionId = OWNER_UNION;
    bot.rawAllowedUserResolution = new Map([[OWNER, OWNER], [OWNER_UNION, OWNER]]);
    expect(ownerUnionIdVerdict(APP, OWNER, OWNER_UNION)).toBe('match');
    const ds = seedLegacySession();

    const { data, ctx } = ownerEvent();
    await handleThreadReply(data, ctx);

    expect(getSessionFresh(ds.session.sessionId)).toMatchObject({ ownerOpenId: OWNER, ownerUnionId: OWNER_UNION });
  });

  it('rejects a stale snapshot owner after the explicit owner is removed without an allowlist edit', async () => {
    const bot = getBot(APP);
    bot.config.allowedUsers = [OWNER, OTHER_UNION];
    bot.config.ownerOpenId = 'ou_removed_owner';
    bot.config.ownerUnionId = undefined;
    bot.resolvedAllowedUsers = [OWNER, OTHER_OPEN];
    bot.rawAllowedUserResolution = new Map([[OWNER, OWNER], [OTHER_UNION, OTHER_OPEN]]);
    // This snapshot was valid when OTHER_UNION was the explicit owner. Its
    // allowlist fingerprint still matches after that explicit owner is removed.
    writeBotAdminUnions(mocks.dataDir, APP, {
      fingerprint: adminListFingerprint(bot.config.allowedUsers),
      admins: [OWNER_UNION, OTHER_UNION], exact: true, owner: OTHER_UNION, updatedAt: Date.now(),
    });
    expect(ownerUnionIdVerdict(APP, OWNER, OTHER_UNION)).toBe('mismatch');
    const ds = seedLegacySession();

    const { data, ctx } = ownerEvent();
    await handleThreadReply(data, ctx);

    expect(getSessionFresh(ds.session.sessionId)).toMatchObject({ ownerOpenId: OWNER });
    expect(getSessionFresh(ds.session.sessionId)?.ownerUnionId).toBeUndefined();
    expect(ds.ownerOpenId).toBe(OWNER);
  });

  it('reconciles a real commit followed by an injected post-commit error', async () => {
    let inject = true;
    mocks.mutateOwnedSessionsAtomically.mockImplementation((...args: any[]) => {
      const result = mocks.realMutateOwnedSessionsAtomically(...args);
      if (inject) {
        inject = false;
        throw new Error('injected post-commit outcome failure');
      }
      return result;
    });
    const ds = seedLegacySession();

    const { data, ctx } = ownerEvent(OWNER_UNION);
    await handleThreadReply(data, ctx);

    expect(getSessionFresh(ds.session.sessionId)).toMatchObject({ ownerOpenId: OWNER, ownerUnionId: OWNER_UNION });
    expect(ds.session.ownerOpenId).toBe(OWNER);
    expect(ds.ownerOpenId).toBe(OWNER);
  });

  it('converges a stale live owner snapshot on the next no-op inbound before a real worker start', async () => {
    const ds = seedLegacySession();
    ds.session.ownerOpenId = OWNER;
    ds.session.ownerUnionId = OWNER_UNION;
    updateSession(ds.session);
    ds.ownerOpenId = undefined;

    const { data, ctx } = ownerEvent(OWNER_UNION);
    await handleThreadReply(data, ctx);

    expect(ds.ownerOpenId).toBe(OWNER);
    const report = await runRealWorker(ds.ownerOpenId);
    expect(report).toEqual({ owner: OWNER, legacyOwner: OWNER });
  }, 40_000);

  it('records a buffered queued_activation_ack receipt when a follower is parked behind activation', async () => {
    const ds = seedLegacySession();
    ds.initialStartPending = true;
    (ds.session as any).queuedActivationInput = { turnId: 'om_previous_opening' };
    updateSession(ds.session);
    messageAckRegistry.clear();

    const { data, ctx } = ownerEvent(OWNER_UNION);
    await handleThreadReply(data, ctx);

    const view = messageAckRegistry.get(data.message.message_id);
    expect(view).toMatchObject({
      status: 'buffered',
      reason: 'queued_activation_ack',
      botAppId: APP,
      chatId: CHAT,
      sessionId: ds.session.sessionId,
    });
    expect(view?.stage).toBeUndefined();
  });
});
