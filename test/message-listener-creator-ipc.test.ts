import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { startIpcServer, setIpcAuthSecret, setLarkAppId, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { MESSAGE_LISTENER_CREATOR_HEADER } from '../src/services/message-listener-identity.js';
import * as lark from '../src/im/lark/client.js';

const appId = 'cli_listener_creator_ipc', chatId = 'oc_listener_creator_ipc';
const owner = 'ou_owner', creator = 'ou_creator', unionId = 'on_creator';
const secret = 'listener-creator-test-secret';
let ipc: IpcServerHandle | undefined, root: string, path: string;
const originalConfig = process.env.BOTS_CONFIG;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'listener-creator-ipc-'));
  path = join(root, 'bots.json');
  process.env.BOTS_CONFIG = path;
  writeFileSync(path, JSON.stringify([{ larkAppId: appId, larkAppSecret: '', cliId: 'codex', apiOnly: true,
    ownerOpenId: owner, allowedUsers: [owner, creator] }]));
  const bot = registerBot(loadBotConfigs()[0]);
  bot.resolvedAllowedUsers = [owner, creator];
  vi.spyOn(lark, 'resolveTargetAppOpenId').mockImplementation(async (_app, union) => union === unionId
    ? { status: 'resolved', openId: creator } : { status: 'definitive' });
  vi.spyOn(lark, 'resolveUnionIdFromOpenId').mockImplementation(async (_app, id) => id === owner ? 'on_owner' : null);
  setLarkAppId(appId);
  setIpcAuthSecret(secret);
  ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  await ipc?.close(); ipc = undefined;
  setIpcAuthSecret(null);
  vi.restoreAllMocks();
  if (originalConfig === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = originalConfig;
  __testOnly_resetBotRegistry();
  rmSync(root, { recursive: true, force: true });
});

function save(route: string, body: unknown, person?: string, trusted = true) {
  const headers = { 'content-type': 'application/json', ...(person ? { [MESSAGE_LISTENER_CREATOR_HEADER]: person } : {}) };
  return fetch(`http://127.0.0.1:${ipc!.port}${route}`, { method: 'PUT', body: JSON.stringify(body),
    headers: trusted ? daemonIpcAuthHeaders({ secret, port: ipc!.port, method: 'PUT', path: route, headers }) : headers });
}

describe('listener creation through authenticated IPC', () => {
  it.each(['legacy', 'group', 'global'])('records the verified platform creator through the %s save route', async kind => {
    const listener = { enabled: true, prompt: 'handle alerts', creator: { larkAppId: appId, openId: 'ou_payload_person' } };
    const route = kind === 'legacy' ? `/api/message-listeners/${chatId}`
      : kind === 'group' ? `/api/group-message-listeners/${chatId}` : '/api/global-message-listener';
    const result = await save(route, kind === 'group' ? { mode: 'custom', listener } : listener, unionId);
    expect(result.status).toBe(200);
    const data = JSON.parse(readFileSync(path, 'utf8'))[0];
    const persisted = kind === 'global' ? data.globalMessageListener : data.messageListeners[chatId];
    expect(persisted.creator).toEqual({ larkAppId: appId, openId: creator, unionId });
  });

  it('records the explicit owner for a trusted token-only management save', async () => {
    expect((await save('/api/global-message-listener', { enabled: true, prompt: 'handle alerts' })).status).toBe(200);
    expect(JSON.parse(readFileSync(path, 'utf8'))[0].globalMessageListener.creator)
      .toEqual({ larkAppId: appId, openId: owner, unionId: 'on_owner' });
  });

  it('rejects unsigned creator headers before persisting the rule', async () => {
    expect((await save('/api/global-message-listener', { enabled: true, prompt: 'handle alerts' }, unionId, false)).status).toBe(401);
    expect(JSON.parse(readFileSync(path, 'utf8'))[0].globalMessageListener).toBeUndefined();
  });

  it('does not fall back to the owner for an unresolved platform creator', async () => {
    expect((await save('/api/global-message-listener', { enabled: true, prompt: 'handle alerts' }, 'on_unknown')).status).toBe(200);
    expect(JSON.parse(readFileSync(path, 'utf8'))[0].globalMessageListener.creator).toBeUndefined();
  });
});
