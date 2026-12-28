/**
 * Production wiring for cross-daemon wait-ack. The external Feishu send and
 * active-session fixture are mocked; daemon discovery, owner snapshots, the
 * Steward route and peer IPC transport are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const root = `${process.env.TMPDIR ?? '/tmp'}/botmux-message-ack-production-${process.pid}`;
  const dataDir = `${root}/data`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  return {
    root,
    dataDir,
    secret: 'steward-message-ack-production-secret',
    send: vi.fn(),
  };
});

vi.mock('../src/core/owner-platform-send.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/owner-platform-send.js')>(),
  sendOwnerTextViaPlatform: harness.send,
}));

import { createServer, type Server } from 'node:http';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getBot, registerBot } from '../src/bot-registry.js';
import {
  setIpcAuthSecret,
  setLarkAppId,
  setStewardHostService,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import {
  adminListFingerprint,
  adminOwnerConfigFingerprint,
  writeBotAdminUnions,
  type BotAdminUnionsOwnerConfig,
} from '../src/services/bot-admin-unions-store.js';
import * as workerPool from '../src/core/worker-pool.js';

const APP = 'cli_ack_steward';
const PEER = 'cli_ack_peer';
const CHAT = 'oc_ack_steward';
const PEER_CHAT = 'oc_ack_peer';
const OWNER_OPEN = 'ou_ack_steward_owner';
const PEER_OWNER_OPEN = 'ou_ack_peer_owner';
const OWNER_UNION = 'on_ack_shared_owner';
const OLD_OWNER_UNION = 'on_ack_previous_owner';
const OTHER_OWNER_OPEN = 'ou_ack_other_owner';
const CAP = 'ab'.repeat(32);
const SID = 'sess_ack_steward';

let handle: IpcServerHandle;
let peerServer: Server;
let peerRequests: string[];
let active: any;

function config(appId: string, allowedUsers: string[], steward = false) {
  return {
    larkAppId: appId,
    larkAppSecret: 'secret',
    cliId: 'claude-code',
    apiOnly: true,
    allowedUsers,
    defaultWorkingDir: harness.dataDir,
    ...(steward ? { steward: { enabled: true, chatId: CHAT } } : {}),
  };
}

function publishOwner(
  appId: string,
  allowedUsers: string[],
  options: {
    unionId?: string;
    ownerOpenId?: string;
    ownerConfig?: BotAdminUnionsOwnerConfig;
  } = {},
) {
  const unionId = options.unionId ?? OWNER_UNION;
  const ownerOpenId = options.ownerOpenId ?? (appId === APP ? OWNER_OPEN : PEER_OWNER_OPEN);
  writeBotAdminUnions(harness.dataDir, appId, {
    fingerprint: adminListFingerprint(allowedUsers),
    admins: [unionId],
    exact: true,
    owner: unionId,
    ownerOpenId,
    ownerConfigFingerprint: adminOwnerConfigFingerprint(options.ownerConfig),
    updatedAt: Date.now(),
  });
}

async function startPeerAckServer(): Promise<number> {
  peerRequests = [];
  peerServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    peerRequests.push(`${url.pathname}${url.search}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      botAppId: PEER,
      ack: {
        messageId: url.searchParams.get('messageId'),
        status: 'consumed',
        stage: 'enqueued_to_worker',
        botAppId: PEER,
        chatId: PEER_CHAT,
        sessionId: 'sess_ack_peer',
        observedAt: Date.now(),
        updatedAt: Date.now(),
      },
    }));
  });
  peerServer.listen(0, '127.0.0.1');
  await once(peerServer, 'listening');
  const address = peerServer.address();
  if (!address || typeof address === 'string') throw new Error('peer IPC did not bind a TCP port');
  return address.port;
}

async function postSend(): Promise<Response> {
  const path = `/api/sessions/${SID}/steward`;
  const headers = new Headers({ 'content-type': 'application/json' });
  const signed = daemonIpcAuthHeaders({ secret: harness.secret, port: handle.port, method: 'POST', path });
  signed.forEach((value, key) => headers.set(key, value));
  return fetch(`http://127.0.0.1:${handle.port}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      action: 'send-as-owner',
      originCapability: CAP,
      originTurnId: 'turn_current',
      text: 'continue',
      chatId: PEER_CHAT,
      replyInThread: false,
      mentions: [{ name: 'Peer', botName: 'Peer' }],
      clientRequestId: 'ack-production-request',
      waitAck: true,
      waitAckTimeoutMs: 500,
    }),
  });
}

async function getAck(ownerUnionId: string): Promise<Response> {
  const path = `/api/steward/message-ack?messageId=om_ack_production&ownerUnionId=${ownerUnionId}`;
  const headers = new Headers();
  const signed = daemonIpcAuthHeaders({ secret: harness.secret, port: handle.port, method: 'GET', path });
  signed.forEach((value, key) => headers.set(key, value));
  return fetch(`http://127.0.0.1:${handle.port}${path}`, { headers });
}

beforeEach(async () => {
  vi.clearAllMocks();
  rmSync(harness.root, { recursive: true, force: true });
  mkdirSync(`${harness.dataDir}/dashboard-daemons`, { recursive: true });
  const botmuxHome = join(homedir(), '.botmux');
  mkdirSync(botmuxHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(botmuxHome, '.dashboard-secret'), harness.secret, { mode: 0o600 });
  const currentAllowed = [OWNER_OPEN];
  const peerAllowed = [PEER_OWNER_OPEN];
  writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([
    config(APP, currentAllowed, true),
    config(PEER, peerAllowed),
  ]));
  registerBot(config(APP, currentAllowed, true) as never);
  const bot = getBot(APP);
  bot.resolvedAllowedUsers = [...currentAllowed];
  bot.rawAllowedUserResolution = new Map([[OWNER_OPEN, OWNER_OPEN]]);
  publishOwner(APP, currentAllowed);
  publishOwner(PEER, peerAllowed);
  // Production daemons register only their selected BOTMUX_BOT_INDEX. The peer
  // remains available exclusively through the shared bots.json and its snapshot.
  expect(() => getBot(PEER)).toThrow('Bot not registered');

  const peerPort = await startPeerAckServer();
  writeFileSync(`${harness.dataDir}/dashboard-daemons/peer.json`, JSON.stringify({
    larkAppId: PEER,
    ipcPort: peerPort,
    botName: 'Peer',
    pid: process.pid,
    lastHeartbeat: Date.now(),
  }));
  active = {
    session: { sessionId: SID, ownerOpenId: OWNER_OPEN, ownerUnionId: OWNER_UNION },
    larkAppId: APP,
    chatId: CHAT,
    managedTurnOrigin: { capability: CAP, turnId: 'turn_current' },
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === SID ? active : undefined);
  harness.send.mockResolvedValue({ ok: true, messageId: 'om_ack_production' });
  setLarkAppId(APP);
  setIpcAuthSecret(harness.secret);
  setStewardHostService(undefined);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  await handle.close();
  await new Promise<void>((resolve, reject) => peerServer.close(error => error ? reject(error) : resolve()));
  setStewardHostService(undefined);
  setIpcAuthSecret(null);
  setLarkAppId('');
  vi.restoreAllMocks();
  rmSync(harness.root, { recursive: true, force: true });
});

describe('production cross-daemon wait-ack wiring', () => {
  it.each([
    ['current session owner', OWNER_UNION],
    ['legacy session with only ownerOpenId', undefined],
  ])('queries an unregistered same-owner peer for a %s', async (_name, sessionUnionId) => {
    active.session.ownerUnionId = sessionUnionId;
    const response = await postSend();
    expect(response.status).toBe(200);
    expect(peerRequests).toEqual([
      `/api/steward/message-ack?messageId=om_ack_production&ownerUnionId=${OWNER_UNION}`,
    ]);
    expect(await response.json()).toMatchObject({
      ok: true,
      messageId: 'om_ack_production',
      ack: {
        status: 'consumed',
        botAppId: PEER,
        sessionId: 'sess_ack_peer',
        stage: 'enqueued_to_worker',
        checkedDaemons: 1,
      },
    });
  });

  it('fails closed immediately when explicit owner changes but the old snapshot and warm cache remain', async () => {
    const bot = getBot(APP);
    const allowedUsers = [OWNER_OPEN, OTHER_OWNER_OPEN];
    bot.config.allowedUsers = allowedUsers;
    bot.config.ownerOpenId = OWNER_OPEN;
    bot.resolvedAllowedUsers = [...allowedUsers];
    bot.rawAllowedUserResolution = new Map([
      [OWNER_OPEN, OWNER_OPEN],
      [OTHER_OWNER_OPEN, OTHER_OWNER_OPEN],
    ]);
    publishOwner(APP, allowedUsers, {
      unionId: OLD_OWNER_UNION,
      ownerOpenId: OWNER_OPEN,
      ownerConfig: { ownerOpenId: OWNER_OPEN },
    });

    // Populate the real 5s identity cache while A is still the explicit owner.
    expect((await getAck(OLD_OWNER_UNION)).status).toBe(200);

    // Switch A→B without changing allowedUsers or republishing the snapshot.
    bot.config.ownerOpenId = OTHER_OWNER_OPEN;
    active.session.ownerOpenId = OTHER_OWNER_OPEN;
    active.session.ownerUnionId = undefined;

    // The warm A cache must not authenticate after the generation changed.
    expect((await getAck(OLD_OWNER_UNION)).status).toBe(403);
    const response = await postSend();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      ack: { status: 'no_local_daemon', checkedDaemons: 0 },
    });
    expect(peerRequests).toEqual([]);
  });
});
