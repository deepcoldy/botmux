/** 秘书 IPC：血缘核验（异步）期间回合轮换，旧请求不得按新回合身份执行。
 * 真实 HTTP IPC 路由与鉴权；只替换进程血缘核验与动作执行。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/secretary-ipc-import-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  return {
    duringLineage: vi.fn(),
    attest: vi.fn(),
    execute: vi.fn(async (..._args: unknown[]) => ({ executed: true })),
  };
});
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));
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
  executeSecretaryV2Action: mocks.execute,
}));
import { __testOnly_activeSessions as sessions, __testOnly_setDaemonLarkAppId as setApp } from '../../src/daemon.js';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../../src/core/dashboard-ipc-server.js';
import { setActiveSessionsRegistry } from '../../src/core/worker-pool.js';
import { registerBot } from '../../src/bot-registry.js';
import { activeSessionKey, type DaemonSession } from '../../src/core/types.js';
import { config } from '../../src/config.js';
import { SECRETARY_V2_ROUTE } from '../../src/secretary-v2/cli.js';
import { daemonIpcAuthHeaders } from '../../src/core/daemon-ipc-auth.js';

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

describe('secretary v2 IPC lineage proof', () => {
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
