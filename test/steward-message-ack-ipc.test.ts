/**
 * 同机只读 message-ack IPC 端点的鉴权与 owner 边界集成测试。
 * 真实 loopback HTTP server + 真实 HMAC 校验；不启动 daemon/Lark 连接。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// config.session.dataDir is a live getter over SESSION_DATA_DIR, so setting it
// here before any server/request works under both Vitest and the Bun shim
// (which lacks vi.hoisted on the pinned local runtime).
const harness = (() => {
  const root = `${process.env.TMPDIR ?? '/tmp'}/botmux-message-ack-ipc-${process.pid}`;
  const dataDir = `${root}/data`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  return { root, dataDir };
})();

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerBot, getBot } from '../src/bot-registry.js';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import {
  messageAckRegistry,
} from '../src/core/steward/message-ack.js';
import {
  adminListFingerprint,
  adminOwnerConfigFingerprint,
  writeBotAdminUnions,
} from '../src/services/bot-admin-unions-store.js';

const APP = 'cli_ack_target';
const OWNER_OPEN = 'ou_ack_owner';
const OWNER_UNION = 'on_ack_owner';
const CHAT = 'oc_ack_chat';
const SECRET = 'message-ack-ipc-test-secret';

let handle: IpcServerHandle;

function adminSnapshot() {
  const allowedUsers = [OWNER_OPEN];
  writeBotAdminUnions(harness.dataDir, APP, {
    fingerprint: adminListFingerprint(allowedUsers),
    admins: [OWNER_UNION],
    exact: true,
    owner: OWNER_UNION,
    ownerOpenId: OWNER_OPEN,
    ownerConfigFingerprint: adminOwnerConfigFingerprint(),
    updatedAt: Date.now(),
  });
}

async function getAck(query: string, options: { signed?: boolean } = {}): Promise<Response> {
  const path = `/api/steward/message-ack?${query}`;
  const headers = new Headers();
  if (options.signed !== false) {
    const signed = daemonIpcAuthHeaders({ secret: SECRET, port: handle.port, method: 'GET', path });
    signed.forEach((value, key) => headers.set(key, value));
  }
  return fetch(`http://127.0.0.1:${handle.port}${path}`, { headers });
}

beforeEach(async () => {
  vi.clearAllMocks();
  rmSync(harness.root, { recursive: true, force: true });
  mkdirSync(harness.dataDir, { recursive: true });
  writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([]));
  messageAckRegistry.clear();
  registerBot({
    larkAppId: APP,
    larkAppSecret: 'secret',
    cliId: 'claude-code',
    allowedUsers: [OWNER_OPEN],
    defaultWorkingDir: harness.dataDir,
    steward: { enabled: true, chatId: CHAT },
  } as never);
  const bot = getBot(APP);
  bot.resolvedAllowedUsers = [OWNER_OPEN];
  bot.rawAllowedUserResolution = new Map([[OWNER_OPEN, OWNER_OPEN]]);
  adminSnapshot();
  setLarkAppId(APP);
  setIpcAuthSecret(SECRET);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  await handle.close();
  setIpcAuthSecret(null);
  setLarkAppId('');
  messageAckRegistry.clear();
});

describe('GET /api/steward/message-ack', () => {
  it('returns the whitelisted receipt for a same-owner union claim', async () => {
    messageAckRegistry.record({
      messageId: 'om_1', status: 'buffered', reason: 'queued_activation_ack',
      botAppId: APP, chatId: CHAT, sessionId: 'sess_1',
    });
    const response = await getAck(
      `messageId=om_1&ownerUnionId=${OWNER_UNION}&callerAppId=cli_steward`,
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      ok: true,
      botAppId: APP,
      ack: {
        messageId: 'om_1', status: 'buffered', reason: 'queued_activation_ack',
        botAppId: APP, chatId: CHAT, sessionId: 'sess_1',
        observedAt: expect.any(Number), updatedAt: expect.any(Number),
      },
    });
    expect(JSON.stringify(body)).not.toContain('content');
  });

  it('returns ack:null for an unknown message id while keeping 200', async () => {
    const response = await getAck(`messageId=om_missing&ownerUnionId=${OWNER_UNION}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, botAppId: APP, ack: null });
  });

  it('rejects malformed message ids and owner identifiers', async () => {
    const badId = await getAck(`messageId=bad&id&ownerUnionId=${OWNER_UNION}`);
    expect(badId.status).toBe(400);
    expect((await badId.json()).error).toBe('invalid_message_id');

    const badUnion = await getAck('messageId=om_1&ownerUnionId=not_a_union');
    expect(badUnion.status).toBe(400);
    expect((await badUnion.json()).error).toBe('invalid_owner_union_id');
  });

  it('requires an owner claim and rejects a different owner', async () => {
    const missing = await getAck('messageId=om_1');
    expect(missing.status).toBe(403);
    expect((await missing.json()).error).toBe('owner_claim_required');

    const other = await getAck('messageId=om_1&ownerUnionId=on_other_owner');
    expect(other.status).toBe(403);
    expect((await other.json()).error).toBe('owner_mismatch');
  });

  it('only accepts a verifiable union_id claim and ignores spoofed app-scoped open_id/callerAppId', async () => {
    // callerAppId is not authenticated by the machine-shared HMAC, so an
    // attacker cannot use it to make the app-scoped open_id comparison pass.
    const spoofed = await getAck(
      `messageId=om_1&callerAppId=${APP}&ownerOpenId=${OWNER_OPEN}`,
    );
    expect(spoofed.status).toBe(403);
    expect((await spoofed.json()).error).toBe('owner_claim_required');

    const wrongUnion = await getAck(
      `messageId=om_1&callerAppId=${APP}&ownerUnionId=on_other_owner`,
    );
    expect(wrongUnion.status).toBe(403);
    expect((await wrongUnion.json()).error).toBe('owner_mismatch');

    // The legitimate cross-app union claim still succeeds regardless of the
    // unauthenticated callerAppId value.
    const legitimate = await getAck(
      `messageId=om_1&callerAppId=cli_anything&ownerUnionId=${OWNER_UNION}`,
    );
    expect(legitimate.status).toBe(200);
  });

  it('requires host HMAC even for a valid owner claim', async () => {
    const response = await getAck(
      `messageId=om_1&ownerUnionId=${OWNER_UNION}`,
      { signed: false },
    );
    expect(response.status).toBe(401);
  });
});
