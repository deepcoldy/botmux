import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventDispatcher } from '@larksuiteoapi/node-sdk';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { startHostedLarkConnection, type HostedConnection } from '../src/im/lark/transport/hosted-connection.js';
import { getLarkConnectionHealth } from '../src/im/lark/transport/connection-health.js';
import {
  HOSTED_LARK_TUNNEL_STATE_IPC_PATH,
  type HostedTunnelStateSnapshot,
} from '../src/im/lark/hosted/tunnel-state.js';

const APP_ID = 'cli_hosted_tunnel_ipc';
const PLATFORM = 'https://platform.test';
const SECRET = 'hosted-tunnel-ipc-test-secret';
let server: IpcServerHandle | undefined;
let connection: HostedConnection | undefined;

function snapshot(input: Partial<HostedTunnelStateSnapshot> = {}): HostedTunnelStateSnapshot {
  return {
    v: 1,
    platformUrl: PLATFORM,
    tunnelId: 'tunnel-ipc',
    revision: 1,
    state: 'connected',
    dataState: 'connected',
    ...input,
  };
}

async function setup() {
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'secret',
    cliId: 'codex',
    larkTransport: { mode: 'hosted', platformUrl: PLATFORM, credentialRef: '/tmp/hosted-tunnel-ipc-credential.json' },
  } as any);
  const lifecycle = { onReconnecting: vi.fn(), onReconnected: vi.fn() };
  connection = startHostedLarkConnection({
    appId: APP_ID,
    platformUrl: PLATFORM,
    eventDispatcher: new EventDispatcher({}),
    lifecycle,
  });
  setLarkAppId(APP_ID);
  setIpcAuthSecret(SECRET);
  server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  await Promise.resolve();
  return { lifecycle, port: server.port };
}

async function post(port: number, body: unknown, signed = true) {
  const init = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  } as const;
  return signed
    ? fetchDaemonIpc(port, HOSTED_LARK_TUNNEL_STATE_IPC_PATH, init, SECRET)
    : loopbackFetch(`http://127.0.0.1:${port}${HOSTED_LARK_TUNNEL_STATE_IPC_PATH}`, init);
}

afterEach(async () => {
  connection?.close();
  connection = undefined;
  await server?.close();
  server = undefined;
  setIpcAuthSecret(null);
  setLarkAppId('');
  __testOnly_resetBotRegistry();
});

describe('hosted tunnel state daemon IPC', () => {
  it('requires host HMAC and applies only validated same-origin snapshots', async () => {
    const bot = await setup();
    expect((await post(bot.port, snapshot(), false)).status).toBe(401);
    expect(bot.lifecycle.onReconnecting).not.toHaveBeenCalled();
    expect((await post(bot.port, { token: 'not-a-snapshot' })).status).toBe(400);
    expect((await post(bot.port, snapshot({ platformUrl: 'https://other.test' }))).status).toBe(409);

    const applied = await post(bot.port, snapshot());
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({ ok: true });
    expect(getLarkConnectionHealth(APP_ID)?.state).toBe('connected');

    const duplicate = await post(bot.port, snapshot());
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ ok: true, ignored: 'stale' });
    expect((await post(bot.port, snapshot({ revision: 2, state: 'reconnecting' }))).status).toBe(200);
    expect(bot.lifecycle.onReconnecting).toHaveBeenCalledTimes(1);
    expect((await post(bot.port, snapshot({ revision: 3 }))).status).toBe(200);
    expect(bot.lifecycle.onReconnected).toHaveBeenCalledTimes(1);
  });

  it('normalizes a non-canonical stored platformUrl before the origin binding check', async () => {
    const bot = await setup();
    // A config row that bypassed parse-time normalization still compares equal.
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'codex',
      larkTransport: { mode: 'hosted', platformUrl: `${PLATFORM}/`, credentialRef: '/tmp/hosted-tunnel-ipc-credential.json' },
    } as any);
    const response = await post(bot.port, snapshot());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('returns retryable not-ready until the hosted runtime owns its connection', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      larkTransport: { mode: 'hosted', platformUrl: PLATFORM, credentialRef: '/tmp/hosted-tunnel-ipc-credential.json' },
    } as any);
    setLarkAppId(APP_ID);
    setIpcAuthSecret(SECRET);
    server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const response = await post(server.port, snapshot());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, error: 'hosted_ingress_not_ready' });
  });
});
