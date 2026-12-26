import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseAuthRequestArgs, providerAuthExitCode } from '../src/cli/auth-request.js';
import {
  managedOriginCapabilityPath,
  RELAY_ORIGIN_CAPABILITY_BASENAME,
  replaceManagedOriginCapabilityFile,
} from '../src/core/managed-origin-capability.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { prepareLarkToolEnv } from '../src/core/lark-tool-binding.js';

describe('auth request arguments', () => {
  it('accepts default authorization and preserves requested scope names', () => {
    expect(parseAuthRequestArgs(['request'])).toEqual({ help: false, command: 'request', scopes: [], allowUnknown: false });
    expect(parseAuthRequestArgs(['request', '--json', '--scope', 'im:chat:read, docs:document:readonly im:chat:read']))
      .toEqual({ help: false, command: 'request', scopes: ['im:chat:read', 'docs:document:readonly'], allowUnknown: false });
    expect(parseAuthRequestArgs(['request', '--allow-unknown', '--scope', 'custom:scope']))
      .toEqual({ help: false, command: 'request', scopes: ['custom:scope'], allowUnknown: true });
    expect(parseAuthRequestArgs(['request', '--force', '--scope', 'custom:scope']))
      .toEqual({ help: false, command: 'request', scopes: ['custom:scope'], allowUnknown: true });
    expect(parseAuthRequestArgs(['wait', '--request-id', 'request-1']))
      .toEqual({ help: false, command: 'wait', requestId: 'request-1' });
  });

  it.each([
    ['login'], ['request', '--scope'], ['request', '--scope', ' , '],
    ['request', '--scope', '--json'], ['request', '--scope', ''],
    ['request', '--user', 'ou_other'], ['request', '--app', 'cli_other'],
    ['request', '--session-id', 'other'], ['request', '--unknown'],
    ['request', '--scope', 'im:chat:read', '--scope', 'im:chat'],
    ['wait'], ['wait', '--request-id', ''], ['wait', '--request-id', '--json'],
    ['wait', '--request-id', 'request-1', '--scope', 'im:chat:read'],
  ])('rejects invalid arguments %j', (...args: string[]) => {
    expect(() => parseAuthRequestArgs(args)).toThrow();
  });

  it('accepts a provider request from the bytedcli wrapper', () => {
    expect(parseAuthRequestArgs(['request', '--provider', 'meego']))
      .toEqual({ help: false, command: 'request', scopes: [], allowUnknown: false, provider: 'meego', json: false });
    expect(parseAuthRequestArgs(['request', '--json', '--provider', 'bytedcli']))
      .toEqual({ help: false, command: 'request', scopes: [], allowUnknown: false, provider: 'bytedcli', json: true });
    expect(parseAuthRequestArgs(['request', '--provider', 'meego', '--tenant', 'dcar']))
      .toEqual({ help: false, command: 'request', scopes: [], allowUnknown: false, provider: 'meego', tenant: 'dcar', json: false });
  });

  it.each([
    [['request', '--provider']], [['request', '--provider', 'lark']], [['request', '--provider', '--json']],
    [['request', '--provider', 'meego', '--provider', 'meego']],
    [['request', '--provider', 'meego', '--scope', 'im:chat:read']],
    [['request', '--provider', 'meego', '--allow-unknown']],
    [['request', '--provider', 'meego', '--tenant']], [['request', '--provider', 'meego', '--tenant', 'other']],
    [['request', '--provider', 'bytedcli', '--tenant', 'dcar']], [['request', '--tenant', 'dcar']],
    [['request', '--provider', 'meego', '--tenant', 'dcar', '--tenant', 'dcar']],
    [['wait', '--request-id', 'r', '--provider', 'meego']],
  ])('rejects provider arguments %j', args => {
    expect(() => parseAuthRequestArgs(args)).toThrow();
  });

  it('maps provider outcomes to the exit codes the wrapper reads', () => {
    expect(providerAuthExitCode(true, 'ready')).toBe(0);
    for (const status of ['delivered', 'pending', 'undeliverable', 'not_saved']) expect(providerAuthExitCode(true, status)).toBe(3);
    expect(providerAuthExitCode(true, 'unavailable')).toBe(4);
    for (const status of ['undelivered', 'platform_undelivered']) expect(providerAuthExitCode(true, status)).toBe(5);
    expect(providerAuthExitCode(false, 'refused')).toBe(3);
    expect(providerAuthExitCode(false, undefined)).toBe(1);
    expect(providerAuthExitCode(true, 'something-new')).toBe(1);
  });

  it('rejects an empty argument list', () => {
    expect(() => parseAuthRequestArgs([])).toThrow();
  });

  it('prints usage only for explicit help', () => {
    expect(parseAuthRequestArgs(['--help'])).toEqual({ help: true });
    expect(parseAuthRequestArgs(['request', '--help'])).toEqual({ help: true });
  });
});

describe('auth request CLI', () => {
  let root: string;
  let dataDir: string;
  let env: NodeJS.ProcessEnv;
  let server: Server;
  let requests: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: unknown }>;
  let status: number;
  let responseBody: Record<string, unknown>;
  let responseQueue: Array<Record<string, unknown>>;
  let beforeResponse: ((body: Record<string, unknown>) => void) | undefined;
  const channelId = 'ab'.repeat(32);
  const capability = 'cd'.repeat(32);

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-auth-request-'));
    dataDir = join(root, 'data');
    mkdirSync(join(root, '.botmux'), { recursive: true });
    writeFileSync(join(root, '.botmux', 'bots.json'), '[]');
    seedPersistedSessionRows(dataDir, 'cli_auth', {
      session: {
        sessionId: 'session', chatId: 'oc_chat', larkAppId: 'cli_auth',
        rootMessageId: 'om_root', status: 'active', title: 'auth',
        createdAt: new Date(0).toISOString(),
      },
    });
    requests = [];
    status = 200;
    responseBody = {
      ok: true, authUrl: 'https://example.com/authorize?state=test',
      requestId: 'request-1', scopes: ['im:chat:read'], expiresIn: 300, autoCallback: true,
    };
    responseQueue = [];
    beforeResponse = undefined;
    server = createServer(async (request, response) => {
      // Parse defensively: this mock binds a loopback port, and the host's port
      // scanner probes `GET /` with an empty body. A bare JSON.parse would throw
      // inside the async handler and surface as an unhandled rejection that flips
      // the run's exit code at random (see helpers/read-request-body.ts).
      const body = await readRequestBodyJson<Record<string, unknown>>(request, { strict: true });
      if (body === undefined) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}'); return; }
      requests.push({ method: request.method, url: request.url, headers: request.headers, body });
      const payload = responseQueue.shift() ?? responseBody;
      beforeResponse?.(payload);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test server port');
    env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('BOTMUX_'))),
      HOME: root, USERPROFILE: root,
      BOTS_CONFIG: join(root, '.botmux', 'bots.json'),
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'session', BOTMUX_LARK_APP_ID: 'cli_auth',
      BOTMUX_CHAT_ID: 'oc_chat', BOTMUX_ORIGIN_CHANNEL_ID: channelId,
      BOTMUX_DAEMON_IPC_PORT: String(address.port),
    };
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawnTsScript(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), ['auth', ...args], {
        env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', chunk => { stdout += chunk; });
      child.stderr!.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
  }

  function writeClaim(turnId?: string): void {
    const path = env.BOTMUX_SEND_RELAY
      ? join(env.BOTMUX_SEND_RELAY, RELAY_ORIGIN_CAPABILITY_BASENAME)
      : managedOriginCapabilityPath(dataDir, 'session', channelId);
    replaceManagedOriginCapabilityFile(path, JSON.stringify({
      sessionId: 'session', channelId, capability, turnId, dispatchAttempt: 3,
    }));
  }

  it('uses the new session application binding without a Linux process or origin claim', async () => {
    delete env.BOTMUX_ORIGIN_CHANNEL_ID;
    const binding = prepareLarkToolEnv({ env, dataDir, sessionId: 'session', appId: 'cli_auth' });
    const result = await run(['request', '--scope', 'sheets:spreadsheet:read']);
    expect(result.code, result.stderr).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: '/api/sessions/session/auth-request', body: { scopes: ['sheets:spreadsheet:read'] },
      headers: { 'x-botmux-lark-session': binding.accessKey },
    });
    expect(requests[0].body).not.toHaveProperty('originCapability');
  });

  it.each(['host', 'relay'])('requests authorization as the current turn over %s transport', async transport => {
    if (transport === 'host') writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'test-ipc-secret', { mode: 0o600 });
    else env.BOTMUX_SEND_RELAY = join(root, 'relay');
    writeClaim('turn-current');
    const result = await run(['request', '--scope', 'im:chat:read', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(responseBody);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'POST', url: '/api/sessions/session/auth-request',
      body: {
        sessionId: 'session', scopes: ['im:chat:read'], originCapability: capability,
        originTurnId: 'turn-current', originDispatchAttempt: 3,
      },
    });
    expect(Boolean(requests[0].headers['x-botmux-cli-auth'])).toBe(transport === 'host');
  });

  it('requests authorization over a managed host session with no origin tuple', async () => {
    // The real host runtime injects neither the relay nor the origin channel;
    // the daemon proves the turn from the loopback peer, so the CLI sends the
    // request over the trusted-host secret with no capability tuple at all.
    writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'test-ipc-secret', { mode: 0o600 });
    delete env.BOTMUX_ORIGIN_CHANNEL_ID;
    const result = await run(['request', '--scope', 'im:chat:read', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(responseBody);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'POST', url: '/api/sessions/session/auth-request',
      body: { sessionId: 'session', scopes: ['im:chat:read'] },
    });
    expect(requests[0].body).not.toHaveProperty('originCapability');
    expect(requests[0].body).not.toHaveProperty('originTurnId');
    expect(requests[0].body).not.toHaveProperty('originDispatchAttempt');
    expect(Boolean(requests[0].headers['x-botmux-cli-auth'])).toBe(true);
  });

  it('a provider request prints only the daemon\'s message and exits with its status', async () => {
    const binding = prepareLarkToolEnv({ env, dataDir, sessionId: 'session', appId: 'cli_auth' });
    responseBody = { ok: true, provider: 'meego', status: 'delivered', delivery: 'dm', message: 'botmux: 链接已私聊发给发起人' };
    const result = await run(['request', '--provider', 'meego']);
    expect(result.code).toBe(3);
    expect(result.stdout.trim()).toBe('botmux: 链接已私聊发给发起人\n[reason=authorization_requested]');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: '/api/sessions/session/auth-request', body: { provider: 'meego' },
      headers: { 'x-botmux-lark-session': binding.accessKey },
    });
    expect(requests[0].body).not.toHaveProperty('scopes');

    responseBody = { ok: true, provider: 'meego', status: 'ready', message: 'botmux: Meego 已登录' };
    const ready = await run(['request', '--provider', 'meego']);
    expect(ready.code).toBe(0);
    expect(ready.stdout.trim()).toBe('botmux: Meego 已登录');
    status = 409;
    responseBody = { ok: false, status: 'refused', error: 'delegated', message: 'botmux: 本轮不能为发起人发起 Meego 授权' };
    const refused = await run(['request', '--provider', 'meego']);
    // Same exit code as a delivered entry, but nothing went to the person: no tag.
    expect(refused.code).toBe(3);
    expect(refused.stdout.trim()).toBe('botmux: 本轮不能为发起人发起 Meego 授权');

    status = 200;
    await run(['request', '--provider', 'meego', '--tenant', 'dcar']);
    expect(requests.at(-1)?.body).toMatchObject({ provider: 'meego', tenant: 'dcar' });
  });

  it.each([
    ['pending', 3, '[reason=authorization_requested]'],
    ['undeliverable', 3, '[reason=authorization_requested]'],
    ['unavailable', 4, '[reason=authorization_unavailable]'],
  ])('a provider answer %s ends with its reason tag; --json stays pure JSON', async (answer, code, tag) => {
    prepareLarkToolEnv({ env, dataDir, sessionId: 'session', appId: 'cli_auth' });
    responseBody = { ok: true, provider: 'bytedcli', status: answer, message: `botmux: ${answer}` };
    const result = await run(['request', '--provider', 'bytedcli']);
    expect(result.code).toBe(code);
    expect(result.stdout.trim().split('\n')).toEqual([`botmux: ${answer}`, tag]);
    const json = await run(['request', '--json', '--provider', 'bytedcli']);
    expect(json.code).toBe(code);
    expect(JSON.parse(json.stdout)).toEqual(responseBody);
  });

  it('forwards allowUnknown flag to the daemon auth-request endpoint', async () => {
    writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'test-ipc-secret', { mode: 0o600 });
    delete env.BOTMUX_ORIGIN_CHANNEL_ID;
    const result = await run(['request', '--scope', 'future:custom:scope', '--allow-unknown', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'POST', url: '/api/sessions/session/auth-request',
      body: { sessionId: 'session', scopes: ['future:custom:scope'], allowUnknown: true },
    });
  });

  it('forwards --force as allowUnknown to the daemon auth-request endpoint', async () => {
    writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'test-ipc-secret', { mode: 0o600 });
    delete env.BOTMUX_ORIGIN_CHANNEL_ID;
    const result = await run(['request', '--scope', 'future:custom:scope', '--force', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'POST', url: '/api/sessions/session/auth-request',
      body: { sessionId: 'session', scopes: ['future:custom:scope'], allowUnknown: true },
    });
  });

  it('waits over a managed host session with no origin tuple', async () => {
    writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'test-ipc-secret', { mode: 0o600 });
    delete env.BOTMUX_ORIGIN_CHANNEL_ID;
    responseQueue = [{ ok: true, status: 'pending' }, { ok: true, status: 'ready' }];
    const result = await run(['wait', '--request-id', 'request-1']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, status: 'ready' });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request).toMatchObject({
        method: 'POST', url: '/api/sessions/session/auth-status',
        body: { requestId: 'request-1' },
      });
      expect(request.body).not.toHaveProperty('originCapability');
      expect(Boolean(request.headers['x-botmux-cli-auth'])).toBe(true);
    }
  });

  it('preserves the default scope request and daemon failures in JSON', async () => {
    writeClaim('turn-current');
    status = 403;
    responseBody = { ok: false, error: 'auth_request_actor_unavailable' };
    const result = await run(['request']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual(responseBody);
    expect(requests[0].body).toMatchObject({ scopes: [] });
  });

  it('refreshes the turn claim while retaining the authorization request during wait', async () => {
    env.BOTMUX_SEND_RELAY = join(root, 'relay');
    writeClaim('turn-current');
    responseQueue = [{ ok: true, status: 'pending' }, { ok: true, status: 'ready' }];
    // Select the first pending response before publishing the next claim. The
    // following poll can only start after that response, so it must see later.
    beforeResponse = body => { if (body.status === 'pending') writeClaim('turn-later'); };
    const result = await run(['wait', '--request-id', 'request-1']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, status: 'ready' });
    expect(requests).toHaveLength(2);
    for (const [index, request] of requests.entries()) {
      expect(request).toMatchObject({
        method: 'POST', url: '/api/sessions/session/auth-status',
        body: {
          requestId: 'request-1', originCapability: capability,
          originTurnId: index === 0 ? 'turn-current' : 'turn-later', originDispatchAttempt: 3,
        },
      });
    }
  });

  it('requires a turn even when host IPC authentication is available', async () => {
    writeFileSync(join(root, '.botmux', '.dashboard-secret'), 'test-ipc-secret', { mode: 0o600 });
    writeClaim();
    const result = await run(['request', '--json']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('本轮身份凭据不可用');
    expect(requests).toHaveLength(0);
  });

  it('shows explicit help and rejects unknown flags before requesting authorization', async () => {
    const help = await run(['request', '--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('用法: botmux auth request');
    const invalid = await run(['request', '--user', 'ou_other']);
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain('未知或重复参数: --user');
    expect(invalid.stderr).not.toContain('用法:');
    expect(requests).toHaveLength(0);
  });

  it('maps auth check outcomes to the promised exit codes and posts to auth-check', async () => {
    delete env.BOTMUX_ORIGIN_CHANNEL_ID;
    const binding = prepareLarkToolEnv({ env, dataDir, sessionId: 'session', appId: 'cli_auth' });
    responseBody = {
      ok: true, status: 'ready', credentialSource: 'local',
      requestedScopes: ['im:chat:read'], grantedScopes: ['im:chat:read'], missingScopes: [],
    };
    const ready = await run(['check', '--scope', 'im:chat:read']);
    expect(ready.code, ready.stderr).toBe(0);
    expect(JSON.parse(ready.stdout)).toMatchObject({ status: 'ready', grantedScopes: ['im:chat:read'] });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'POST', url: '/api/sessions/session/auth-check',
      body: { scopes: ['im:chat:read'] },
      headers: { 'x-botmux-lark-session': binding.accessKey },
    });

    responseBody = { ok: true, status: 'missing', credentialSource: 'local', missingScopes: ['im:chat:read'] };
    const missing = await run(['check', '--scope', 'im:chat:read']);
    expect(missing.code, missing.stderr).toBe(1);
    expect(JSON.parse(missing.stdout)).toMatchObject({ status: 'missing' });

    responseBody = { ok: true, status: 'unavailable', reason: 'platform_scopes_unverifiable' };
    const unavailable = await run(['check', '--scope', 'im:chat:read']);
    expect(unavailable.code, unavailable.stderr).toBe(1);

    status = 400;
    responseBody = { ok: false, error: 'unknown_scopes' };
    const rejected = await run(['check', '--scope', 'im:chat:read']);
    expect(rejected.code, rejected.stderr).toBe(1);
  });

  it('forwards allowUnknown on auth check and exits 2 for missing --scope', async () => {
    delete env.BOTMUX_ORIGIN_CHANNEL_ID;
    prepareLarkToolEnv({ env, dataDir, sessionId: 'session', appId: 'cli_auth' });
    responseBody = { ok: true, status: 'ready' };
    const allowed = await run(['check', '--scope', 'im:chat:read', '--allow-unknown']);
    expect(allowed.code, allowed.stderr).toBe(0);
    expect(requests.at(-1)?.body).toMatchObject({ scopes: ['im:chat:read'], allowUnknown: true });

    const noScope = await run(['check']);
    expect(noScope.code).toBe(2);
    expect(noScope.stderr).toContain('--scope');
    expect(requests).toHaveLength(1);

    const help = await run(['check', '--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('botmux auth check');
  });
});

describe('auth request --unattended', () => {
  it('is a provider-only flag', () => {
    expect(parseAuthRequestArgs(['request', '--provider', 'meego', '--unattended'])).toMatchObject({ provider: 'meego', unattended: true });
    expect(parseAuthRequestArgs(['request', '--provider', 'meego'])).not.toHaveProperty('unattended');
    expect(() => parseAuthRequestArgs(['request', '--unattended'])).toThrow(/--provider/);
  });
});
