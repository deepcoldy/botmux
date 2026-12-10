import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startIpcServer, setLarkAppId, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { BUGFIX_INCIDENT_PATH, BUGFIX_PING_PATH, type BugfixIncident } from '../src/services/bugfix-bot/protocol.js';

let server: IpcServerHandle | undefined;
let home: string;
const secret = 'bugfix-bot-ipc-test-secret';

const incident: BugfixIncident = {
  id: 'feedc0ffee0123456789abcd',
  category: 'host_disk',
  disposition: 'notify',
  ruleId: 'enospc',
  reference: '#4503',
  source: 'daemon-1',
  firstSeenAt: '2026-12-10T08:00:00.000Z',
  lastSeenAt: '2026-12-10T08:00:30.000Z',
  count: 4,
  samples: ['[ERROR] Error: ENOSPC: no space left on device'],
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bugfix-ipc-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(home, 'config.json'));
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  __testOnly_resetBotRegistry();
  setIpcAuthSecret(null);
  vi.unstubAllEnvs();
  invalidateGlobalConfigCache();
  rmSync(home, { recursive: true, force: true });
});

async function start(bugfixBot: Record<string, unknown> | undefined) {
  writeFileSync(join(home, 'config.json'), JSON.stringify(bugfixBot ? { bugfixBot } : {}));
  invalidateGlobalConfigCache();
  // No owner configured: the route is exercised end to end without any Lark
  // call (DM formatting/delivery is covered by the handler unit tests).
  registerBot({ larkAppId: 'cli_notifier', larkAppSecret: 'fixture-secret', cliId: 'codex' } as any);
  setLarkAppId('cli_notifier');
  setIpcAuthSecret(secret);
  server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  const port = server.port;
  return (method: string, path: string, body?: unknown) => fetchDaemonIpc(port, path, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  }, secret);
}

it('requires host authentication on both routes', async () => {
  await start({ enabled: true, targetBotAppId: 'cli_notifier' });
  expect((await fetch(`http://127.0.0.1:${server!.port}${BUGFIX_PING_PATH}`)).status).toBe(401);
  expect((await fetch(`http://127.0.0.1:${server!.port}${BUGFIX_INCIDENT_PATH}`, { method: 'POST', body: JSON.stringify(incident) })).status).toBe(401);
});

it('answers the liveness ping', async () => {
  const call = await start(undefined);
  const response = await call('GET', BUGFIX_PING_PATH);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, larkAppId: 'cli_notifier' });
});

it('refuses incidents unless this daemon is the enabled bugfix target', async () => {
  const call = await start({ enabled: true, targetBotAppId: 'cli_someone_else' });
  const response = await call('POST', BUGFIX_INCIDENT_PATH, incident);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ ok: false, error: 'not_bugfix_target' });
});

it('fails fast with owner_missing when the notifier bot has no owner to DM', async () => {
  const call = await start({ enabled: true, targetBotAppId: 'cli_notifier' });
  const response = await call('POST', BUGFIX_INCIDENT_PATH, incident);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ ok: false, error: 'owner_missing' });
});

it('rejects a malformed incident without side effects', async () => {
  const call = await start({ enabled: true, targetBotAppId: 'cli_notifier' });
  expect((await call('POST', BUGFIX_INCIDENT_PATH, { ...incident, category: 'made_up' })).status).toBe(400);
});
