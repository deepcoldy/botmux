/**
 * GET /api/bot-trigger-user-auth-status
 *
 * Without openId the aggregate stays what existing dashboard clients read.
 * With a usable openId the same aggregate is returned plus that person's
 * per-tool state. The route keeps the bound-bot gate and the trusted-host
 * gate; it never echoes token contents.
 *
 * Run: bun run test test/dashboard-ipc-trigger-user-auth-status.test.ts
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { __setLarkCliHomeRootForTest, larkCliHomeFor } from '../src/services/lark-cli-auth.js';
import { BYTEDCLI_HOME_ROOT } from '../src/services/bytedcli-home.js';
import { recordPerson } from '../src/services/person-directory.js';

const APP = `cli_tua${randomBytes(4).toString('hex')}`;
const OPEN = `ou_tua${randomBytes(4).toString('hex')}`;
const OTHER = `ou_tua${randomBytes(4).toString('hex')}`;
const ACCESS = 'probe-access-token-do-not-leak';
const REFRESH = 'probe-refresh-token-do-not-leak';
const ENC = 'enc-secret-bytes-do-not-leak';
const SECRET = 'must-not-leak';

let handle: IpcServerHandle | null = null;
let dir = '';
let tokenPath = '';
let prevBotsConfig: string | undefined;
let larkRoot = '';

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-tua-status-'));
  larkRoot = mkdtempSync(join(tmpdir(), 'dashboard-ipc-tua-lark-'));
  __setLarkCliHomeRootForTest(larkRoot);
  const configPath = join(dir, 'bots.json');
  prevBotsConfig = process.env.BOTS_CONFIG;
  process.env.BOTS_CONFIG = configPath;
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: APP,
    larkAppSecret: SECRET,
    cliId: 'codex',
  }], null, 2));
  __testOnly_resetBotRegistry();
  loadBotConfigs().forEach((c: { larkAppId: string }) => registerBot(c as never));
  setLarkAppId(APP);

  const tokenDir = join(homedir(), '.botmux', 'data');
  mkdirSync(tokenDir, { recursive: true });
  tokenPath = join(tokenDir, `user-token-${APP}-${OPEN}.json`);
  writeFileSync(tokenPath, JSON.stringify({
    access_token: ACCESS,
    refresh_token: REFRESH,
    token_type: 'Bearer',
    expires_at: '2099-01-01T00:00:00.000Z',
    refresh_expires_at: '2099-06-01T00:00:00.000Z',
    scope: 'im:message:readonly',
    appId: APP,
    brand: 'feishu',
    openId: OPEN,
  }));

  const home = larkCliHomeFor(OPEN);
  const dataDir = join(home, '.local', 'share', 'lark-cli');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(home, '.lark-cli'), { recursive: true });
  writeFileSync(join(home, '.lark-cli', 'config.json'), JSON.stringify({ apps: [] }));
  writeFileSync(join(dataDir, `${APP}_${OPEN}.enc`), ENC);

  handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
});

afterAll(async () => {
  if (handle) await handle.close();
  handle = null;
  __setLarkCliHomeRootForTest(null);
  if (tokenPath) rmSync(tokenPath, { force: true });
  if (larkRoot) rmSync(larkRoot, { recursive: true, force: true });
  if (dir) rmSync(dir, { recursive: true, force: true });
  if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
  else process.env.BOTS_CONFIG = prevBotsConfig;
  setLarkAppId('');
  __testOnly_resetBotRegistry();
});

function base(): string {
  return `http://127.0.0.1:${handle!.port}/api/bot-trigger-user-auth-status`;
}

describe('authorization roster through the real daemon IPC', () => {
  it('queries bytedcli independently from user-token counts, revokes one person, and preserves the other person', async () => {
    const person = `ou_roster${randomBytes(4).toString('hex')}`;
    const bytedHome = join(BYTEDCLI_HOME_ROOT, person);
    const bin = join(dir, 'roster-bin');
    mkdirSync(bytedHome, { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(bin, 'bytedcli'), '#!/bin/sh\ncase "$1 $2" in\n"auth status") printf \'%s\\n\' \'{"status":"success","data":{"authenticated":true,"access_token":"provider-secret-must-not-leak"}}\';;\n"auth logout") exit 0;;\n*) exit 1;;\nesac\n', { mode: 0o755 });
    recordPerson(APP, person, `on_roster${randomBytes(4).toString('hex')}`);
    const previousPath = process.env.PATH;
    process.env.PATH = bin;
    try {
      const rosterUrl = `http://127.0.0.1:${handle!.port}/api/bot-trigger-user-auth/users`;
      const before = await (await fetch(rosterUrl)).json();
      expect(before.ok).toBe(true);
      expect(before.summary).toMatchObject({ total: 2, bytedcliAuthorized: 1, larkAuthorized: 1 });
      expect(before.users.find((user: { openId: string }) => user.openId === person)?.tools.bytedcli.state).toBe('authorized');
      expect(JSON.stringify(before)).not.toContain('provider-secret');
      const revoked = await fetch(rosterUrl + '/' + person, { method: 'DELETE' });
      expect(revoked.status).toBe(200);
      expect(await revoked.json()).toMatchObject({ ok: true, openId: person, removed: { bytedcli: true }, remoteLogout: { bytedcli: 'ok' } });
      const after = await (await fetch(rosterUrl)).json();
      expect(after.summary).toMatchObject({ total: 1, bytedcliAuthorized: 0, larkAuthorized: 1 });
      expect(after.users.map((user: { openId: string }) => user.openId)).toEqual([OPEN]);
      expect(existsSync(larkCliHomeFor(OPEN))).toBe(true);
    } finally {
      if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
      rmSync(bytedHome, { recursive: true, force: true });
    }
  });
});

describe('GET /api/bot-trigger-user-auth-status', () => {
  it('keeps the aggregate when openId is absent or blank, and adds one person when it is set', async () => {
    const bare = await (await fetch(base())).json();
    const blank = await (await fetch(`${base()}?openId=%20`)).json();
    const queried = await (await fetch(`${base()}?openId=${OPEN}`)).json();

    expect(bare.ok).toBe(true);
    expect(bare.user).toBeUndefined();
    expect(typeof bare.authorizedCount).toBe('number');
    expect(bare.authorizedCount).toBeGreaterThanOrEqual(1);
    expect(blank).toEqual(bare);

    const { user, ...rest } = queried;
    expect(rest).toEqual(bare);
    expect(user).toEqual({
      openId: OPEN,
      coverage: 'local-stores',
      tools: {
        bytedcli: { state: 'needs-login', basis: 'provider-probe' },
        'lark-cli': { state: 'authorized', basis: 'file-present' },
        'user-token': {
          state: 'authorized',
          basis: 'expiry-check',
          expiresAt: '2099-01-01T00:00:00.000Z',
          refreshExpiresAt: '2099-06-01T00:00:00.000Z',
        },
      },
    });
    const packed = JSON.stringify(queried);
    expect(packed).not.toContain(ACCESS);
    expect(packed).not.toContain(REFRESH);
    expect(packed).not.toContain(ENC);
    expect(packed).not.toContain(SECRET);
  });

  it('reports the token store as protected only under the allowlist sandbox, not scratch', async () => {
    const cfg = getBot(APP).config as { sandbox?: unknown; readIsolation?: unknown };
    const prevSandbox = cfg.sandbox;
    const prevEnv = process.env.BOTMUX_SANDBOX;
    delete process.env.BOTMUX_SANDBOX;
    const enforcedFor = async (sandbox: unknown) => {
      cfg.sandbox = sandbox;
      const body = await (await fetch(base())).json();
      return { enforced: body.tokenStoreEnforced, advised: typeof body.tokenStoreAdvisory === 'string' };
    };
    try {
      expect(await enforcedFor('oncall')).toEqual({ enforced: true, advised: false });
      expect(await enforcedFor(true)).toEqual({ enforced: true, advised: false });
      expect(await enforcedFor('scratch')).toEqual({ enforced: false, advised: true });
      expect(await enforcedFor(undefined)).toEqual({ enforced: false, advised: true });
    } finally {
      cfg.sandbox = prevSandbox;
      if (prevEnv === undefined) delete process.env.BOTMUX_SANDBOX;
      else process.env.BOTMUX_SANDBOX = prevEnv;
    }
  });

  it('does not borrow another person\'s authorization', async () => {
    const bare = await (await fetch(base())).json();
    const body = await (await fetch(`${base()}?openId=${OTHER}`)).json();
    const { user, ...rest } = body;
    expect(rest).toEqual(bare);
    expect(user).toEqual({
      openId: OTHER,
      coverage: 'local-stores',
      tools: {
        bytedcli: { state: 'needs-login', basis: 'provider-probe' },
        'lark-cli': { state: 'needs-login', basis: 'file-present' },
        'user-token': { state: 'needs-login', basis: 'expiry-check' },
      },
    });
  });

  it('rejects an open_id that could escape the token directory', async () => {
    const res = await fetch(`${base()}?openId=${encodeURIComponent('../x')}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'invalid_open_id' });
    const again = await (await fetch(base())).json();
    expect(again.ok).toBe(true);
    expect(again.user).toBeUndefined();
  });

  it('reports missingManagedTools and missingToolsAdvisory when triggerUserAuth is enabled but daemon PATH lacks a governed tool', async () => {
    const cfg = getBot(APP).config as { triggerUserAuth?: unknown; env?: Record<string, string> };
    const prevPolicy = cfg.triggerUserAuth;
    const prevEnv = cfg.env;
    const emptyPathDir = join(dir, 'empty-bin');
    const populatedPathDir = join(dir, 'populated-bin');
    mkdirSync(emptyPathDir, { recursive: true });
    mkdirSync(populatedPathDir, { recursive: true });
    writeFileSync(join(populatedPathDir, 'bytedcli'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    try {
      // Disabled / absent: no missing-tools warning.
      cfg.triggerUserAuth = undefined;
      cfg.env = { PATH: emptyPathDir };
      const offBody = await (await fetch(base())).json();
      expect(offBody.missingManagedTools).toBeUndefined();
      expect(offBody.missingToolsAdvisory).toBeUndefined();

      // Enabled with bytedcli absent from effective daemon PATH: surfaces clear warning.
      cfg.triggerUserAuth = { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] };
      const missingBody = await (await fetch(base())).json();
      expect(missingBody.missingManagedTools).toEqual(['bytedcli']);
      expect(missingBody.missingToolsAdvisory).toContain('bytedcli');
      expect(missingBody.missingToolsAdvisory).toContain('botmux restart');

      // Enabled with bytedcli present on effective PATH: warning clears.
      cfg.env = { PATH: populatedPathDir };
      const presentBody = await (await fetch(base())).json();
      expect(presentBody.missingManagedTools).toBeUndefined();
      expect(presentBody.missingToolsAdvisory).toBeUndefined();
    } finally {
      cfg.triggerUserAuth = prevPolicy;
      cfg.env = prevEnv;
    }
  });

  it('still requires the trusted-host gate when auth is on', async () => {
    const locked = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    try {
      const res = await fetch(`http://127.0.0.1:${locked.port}/api/bot-trigger-user-auth-status?openId=${OPEN}`);
      expect(res.status).toBe(401);
    } finally {
      await locked.close();
    }
  });
});
