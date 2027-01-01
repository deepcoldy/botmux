/**
 * Regression tests for interactive `botmux setup` when the user picks an
 * existing Feishu app, automatic AppSecret fetch fails, and setup falls back
 * to manual AppSecret paste:
 * - `obtainCredentials` marks `manual: true` on manual paste fallback (and
 *   leaves `manual` unset when auto-fetch succeeds).
 * - With `--no-open-platform-auto`, real `cmdSetup` runs the read-only
 *   `/open-apis/bot/v3/info/` capability probe: refuses deterministic failures
 *   (`11205`) without writing `bots.json`, warns without leaking raw HTML/hosts
 *   when the probe is transiently unavailable (`502`), and writes `bots.json`
 *   when healthy (`code: 0`).
 * - With open-platform auto-config enabled (default), `cmdSetup` does NOT
 *   redundantly query `/open-apis/bot/v3/info/` during credential validation.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pickChoice: vi.fn(),
  pickCliSelection: vi.fn(),
  createInterface: vi.fn(),
  prepareFeishuWebSession: vi.fn(),
  createOpenPlatformApiClient: vi.fn(),
  listOpenPlatformApps: vi.fn(),
  fetchOpenPlatformAppSecret: vi.fn(),
  automateOpenPlatformSetup: vi.fn(),
  withOpenPlatformAppLock: vi.fn(async (_appId: string, fn: () => Promise<unknown>) => fn()),
  collectBotmuxRedirectUrls: vi.fn(() => []),
}));

vi.mock('node:readline', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createInterface: mocks.createInterface,
}));

vi.mock('../src/setup/interactive-select.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  pickChoice: mocks.pickChoice,
  pickCliSelection: mocks.pickCliSelection,
}));

vi.mock('../src/setup/open-platform-automation.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  prepareFeishuWebSession: mocks.prepareFeishuWebSession,
  createOpenPlatformApiClient: mocks.createOpenPlatformApiClient,
  listOpenPlatformApps: mocks.listOpenPlatformApps,
  fetchOpenPlatformAppSecret: mocks.fetchOpenPlatformAppSecret,
  automateOpenPlatformSetup: mocks.automateOpenPlatformSetup,
  withOpenPlatformAppLock: mocks.withOpenPlatformAppLock,
  collectBotmuxRedirectUrls: mocks.collectBotmuxRedirectUrls,
}));

import { cmdSetup, obtainCredentials } from '../src/cli.js';

const CONFIG_DIR = join(homedir(), '.botmux');
const BOTS_JSON = join(CONFIG_DIR, 'bots.json');
const SYNTHETIC_SECRET = 'sec_synth_existing_fallback_7319';
const SYNTHETIC_TOKEN = 't-synthExistingFallbackToken88990';
const ORIGINAL_ARGV = process.argv.slice();
const ORIGINAL_TTY = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

function setTty(on: boolean): void {
  (process.stdin as any).isTTY = on;
  (process.stdout as any).isTTY = on;
}

function fakeRl(answers: string[]) {
  const queue = answers.slice();
  const self: any = {
    question(_q: string, cb: (answer: string) => void) { cb(queue.shift() ?? ''); },
    close: vi.fn(),
    once() { return self; },
    off() { return self; },
    on() { return self; },
  };
  return self;
}

let stdout = '';

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.withOpenPlatformAppLock.mockImplementation(async (_appId: string, fn: () => Promise<unknown>) => fn());
  mocks.collectBotmuxRedirectUrls.mockReturnValue([]);
  mocks.prepareFeishuWebSession.mockResolvedValue({ ok: true, cookies: [{ name: 'sid', value: '1', domain: '.feishu.cn' }] });
  mocks.createOpenPlatformApiClient.mockResolvedValue({
    ok: true,
    client: { stub: true },
    identity: { userId: 'u_1', userName: 'Test User', tenantId: 't_1', tenantName: 'Test Org' },
  });
  mocks.listOpenPlatformApps.mockResolvedValue([
    { clientId: 'cli_existing1', name: 'Existing App' },
  ]);
  mocks.automateOpenPlatformSetup.mockResolvedValue({
    ok: true,
    sessionFile: '',
    sessionSource: 'botmux_cache',
    cookieCount: 1,
    scopeCount: 1,
    skippedScopeCount: 0,
    subscribedEventCount: 1,
    missingVcEvents: [],
    eventModeReady: true,
    redirectConfigured: true,
    privilegeRangeCount: 0,
  });

  rmSync(CONFIG_DIR, { recursive: true, force: true });
  setTty(true);
  process.argv = ['node', 'botmux', 'setup'];
  stdout = '';
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdout += `${args.join(' ')}\n`; });
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  process.argv = ORIGINAL_ARGV.slice();
  (process.stdin as any).isTTY = ORIGINAL_TTY.stdin;
  (process.stdout as any).isTTY = ORIGINAL_TTY.stdout;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(CONFIG_DIR, { recursive: true, force: true });
});

async function withLoopbackFeishu(
  botInfoMode: 'disabled_11205' | 'transient_502' | 'ok',
  run: (counters: { tokenCalls: number; botInfoCalls: number }) => Promise<void>,
): Promise<void> {
  const counters = { tokenCalls: 0, botInfoCalls: 0 };
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
      counters.tokenCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, tenant_access_token: SYNTHETIC_TOKEN, expire: 7200 }));
      return;
    }
    if (req.method === 'GET' && req.url === '/open-apis/bot/v3/info/') {
      counters.botInfoCalls += 1;
      if (botInfoMode === 'disabled_11205') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 11205, msg: `app do not have bot (${SYNTHETIC_TOKEN})` }));
        return;
      }
      if (botInfoMode === 'transient_502') {
        res.writeHead(502, { 'content-type': 'text/html' });
        res.end('<html><body>502 Bad Gateway via corp-proxy 10.20.30.40</body></html>');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, bot: { open_id: 'ou_bot_ok', activate_status: 2 } }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 404 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.stubGlobal('fetch', vi.fn((input: string | URL, init?: RequestInit) => {
    const rawUrl = String(input);
    const rewritten = rawUrl.replace(/^https:\/\/open\.feishu\.cn/, `http://127.0.0.1:${port}`);
    return realFetch(rewritten, init);
  }));
  try {
    await run(counters);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
}

describe('existing-app manual AppSecret fallback bot capability probe', () => {
  it('marks manual: true when auto-fetching AppSecret fails and user pastes it, and leaves manual unset when auto-fetch succeeds', async () => {
    mocks.pickChoice.mockImplementation(async (_rl: unknown, spec: any) => {
      const title = (typeof spec === 'function' ? spec() : spec).title;
      if (title.includes('应用来源') || title.includes('App Source')) return 1;
      if (title.includes('选择已有应用')) return 0;
      return null;
    });

    mocks.fetchOpenPlatformAppSecret.mockRejectedValueOnce(new Error('secret endpoint unavailable'));
    const fallbackCreds = await obtainCredentials(fakeRl([SYNTHETIC_SECRET]));
    expect(fallbackCreds).toEqual({
      ok: true,
      appId: 'cli_existing1',
      appSecret: SYNTHETIC_SECRET,
      brand: 'feishu',
      manual: true,
    });

    mocks.fetchOpenPlatformAppSecret.mockResolvedValueOnce(SYNTHETIC_SECRET);
    const autoCreds = await obtainCredentials(fakeRl([]));
    expect(autoCreds).toEqual({
      ok: true,
      appId: 'cli_existing1',
      appSecret: SYNTHETIC_SECRET,
      brand: 'feishu',
    });
  });

  it('probes /open-apis/bot/v3/info/ under --no-open-platform-auto and refuses disabled bot without writing bots.json', async () => {
    process.argv = ['node', 'botmux', 'setup', '--no-open-platform-auto'];
    mocks.fetchOpenPlatformAppSecret.mockRejectedValue(new Error('secret endpoint unavailable'));
    mocks.createInterface.mockReturnValue(fakeRl([SYNTHETIC_SECRET]));
    mocks.pickChoice.mockImplementation(async (_rl: unknown, spec: any) => {
      const title = (typeof spec === 'function' ? spec() : spec).title;
      if (title.includes('应用来源') || title.includes('App Source')) return 1;
      if (title.includes('选择已有应用')) return 0;
      return null;
    });

    await withLoopbackFeishu('disabled_11205', async counters => {
      await cmdSetup();
      expect(counters.tokenCalls).toBe(1);
      expect(counters.botInfoCalls).toBe(1);
    });

    expect(existsSync(BOTS_JSON)).toBe(false);
    expect(stdout).toContain('11205');
    expect(stdout).toContain('bot_feature_disabled');
    expect(stdout).not.toContain(SYNTHETIC_SECRET);
    expect(stdout).not.toContain(SYNTHETIC_TOKEN);
  });

  it('warns without leaking raw HTML/hosts and still writes bots.json when bot-info probe is transiently unavailable (502)', async () => {
    process.argv = ['node', 'botmux', 'setup', '--no-open-platform-auto'];
    mocks.fetchOpenPlatformAppSecret.mockRejectedValue(new Error('secret endpoint unavailable'));
    mocks.createInterface.mockReturnValue(fakeRl([SYNTHETIC_SECRET, '', 'owner@example.com']));
    mocks.pickCliSelection.mockResolvedValue('mira');
    mocks.pickChoice.mockImplementation(async (_rl: unknown, spec: any) => {
      const resolved = typeof spec === 'function' ? spec() : spec;
      const title: string = resolved.title ?? '';
      if (title.includes('应用来源') || title.includes('App Source')) return 1;
      if (title.includes('选择已有应用')) return 0;
      return 0;
    });

    await withLoopbackFeishu('transient_502', async counters => {
      await cmdSetup();
      expect(counters.tokenCalls).toBe(1);
      expect(counters.botInfoCalls).toBe(1);
    });

    expect(existsSync(BOTS_JSON)).toBe(true);
    expect(stdout).toContain('HTTP 502');
    expect(stdout).not.toContain('Bad Gateway');
    expect(stdout).not.toContain('corp-proxy');
    expect(stdout).not.toContain('10.20.30.40');
    expect(stdout).not.toContain(SYNTHETIC_SECRET);
    expect(stdout).not.toContain(SYNTHETIC_TOKEN);
  });

  it('does not redundantly query /open-apis/bot/v3/info/ when open-platform auto-config is enabled', async () => {
    process.argv = ['node', 'botmux', 'setup'];
    mocks.fetchOpenPlatformAppSecret.mockRejectedValue(new Error('secret endpoint unavailable'));
    mocks.createInterface.mockReturnValue(fakeRl([SYNTHETIC_SECRET]));
    mocks.pickCliSelection.mockResolvedValue(null);
    mocks.pickChoice.mockImplementation(async (_rl: unknown, spec: any) => {
      const title = (typeof spec === 'function' ? spec() : spec).title;
      if (title.includes('应用来源') || title.includes('App Source')) return 1;
      if (title.includes('选择已有应用')) return 0;
      return null;
    });

    await withLoopbackFeishu('disabled_11205', async counters => {
      await cmdSetup();
      expect(counters.tokenCalls).toBe(1);
      expect(counters.botInfoCalls).toBe(0);
    });
    expect(existsSync(BOTS_JSON)).toBe(false);
  });

  it('writes bots.json under --no-open-platform-auto once /open-apis/bot/v3/info/ passes', async () => {
    process.argv = ['node', 'botmux', 'setup', '--no-open-platform-auto'];
    mocks.fetchOpenPlatformAppSecret.mockRejectedValue(new Error('secret endpoint unavailable'));
    mocks.createInterface.mockReturnValue(fakeRl([SYNTHETIC_SECRET, '', 'owner@example.com']));
    mocks.pickCliSelection.mockResolvedValue('mira');
    mocks.pickChoice.mockImplementation(async (_rl: unknown, spec: any) => {
      const resolved = typeof spec === 'function' ? spec() : spec;
      const title: string = resolved.title ?? '';
      if (title.includes('应用来源') || title.includes('App Source')) return 1;
      if (title.includes('选择已有应用')) return 0;
      return 0;
    });

    await withLoopbackFeishu('ok', async counters => {
      await cmdSetup();
      expect(counters.tokenCalls).toBe(1);
      expect(counters.botInfoCalls).toBe(1);
    });

    expect(existsSync(BOTS_JSON)).toBe(true);
    const saved = JSON.parse(readFileSync(BOTS_JSON, 'utf8'));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      larkAppId: 'cli_existing1',
      larkAppSecret: SYNTHETIC_SECRET,
      allowedUsers: ['owner@example.com'],
    });
  });
});
