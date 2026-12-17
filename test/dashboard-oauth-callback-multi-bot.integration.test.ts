import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import type { BotConfig } from '../src/bot-registry.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import {
  HOSTED_APP_ID,
  HOSTED_BOT_ID,
  HOSTED_GENERATION,
  HOSTED_HBT,
  HOSTED_INCARNATION,
  startMockStack,
  type MockStack,
} from './helpers/hosted-edge-mock.js';

const UNRELATED_APP_ID = 'cli_a_unrelated_oauth_daemon';
const USER_OPEN_ID = 'ou_oauth_callback_owner';
const IPC_SECRET = 'oauth-callback-multi-bot-fixture-secret';
const RESIDUAL_SECRET = 'residual-secret-must-not-be-used';
const children = new Set<ChildProcess>();
let root = '';
let stack: MockStack | undefined;

interface DaemonFixture {
  appId: string;
  port: number;
  request(command: 'issue' | 'poll' | 'fail-user-info' | 'transport' | 'stop', state?: string): Promise<any>;
  stop(): Promise<void>;
  logs(): string;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  try { await closed; } finally { clearTimeout(timer); }
}

afterEach(async () => {
  for (const child of [...children].reverse()) await stopChild(child);
  children.clear();
  if (stack) await stack.stop();
  stack = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = '';
});

async function startDaemon(specPath: string, env: NodeJS.ProcessEnv): Promise<DaemonFixture> {
  const child = spawnTsScript(resolve('test/helpers/oauth-callback-daemon-fixture.ts'), [specPath], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  let logs = '';
  child.stdout?.on('data', chunk => { logs += String(chunk); });
  child.stderr?.on('data', chunk => { logs += String(chunk); });

  const request = (command: 'ready' | 'issue' | 'poll' | 'fail-user-info' | 'transport' | 'stop', state?: string) =>
    new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.off('message', onMessage);
        reject(new Error(`${command} timed out: ${logs}`));
      }, 20_000);
      const onMessage = (message: { command?: string; value?: unknown; error?: string }) => {
        if (message.command !== command) return;
        clearTimeout(timer);
        child.off('message', onMessage);
        if (message.error) reject(new Error(`${command}: ${message.error}\n${logs}`));
        else resolve(message.value);
      };
      child.on('message', onMessage);
      child.send({ command, ...(state ? { state } : {}) }, error => {
        if (!error) return;
        clearTimeout(timer);
        child.off('message', onMessage);
        reject(error);
      });
    });

  const ready = await request('ready');
  let stopped = false;
  return {
    appId: ready.appId,
    port: ready.port,
    request: (command, state) => request(command, state),
    stop: async () => {
      if (stopped) return;
      stopped = true;
      const closed = once(child, 'close');
      await request('stop');
      await closed;
      children.delete(child);
    },
    logs: () => logs,
  };
}

async function startDashboard(env: NodeJS.ProcessEnv, portPath: string): Promise<string> {
  const child = spawnTsScript(resolve('src/index-dashboard.ts'), [], {
    cwd: process.cwd(),
    env: {
      ...env,
      BOTMUX_DASHBOARD_HOST: '127.0.0.1',
      BOTMUX_DASHBOARD_PORT: '0',
      BOTMUX_DASHBOARD_PORT_FILE: portPath,
      BOTMUX_NO_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let logs = '';
  child.stdout?.on('data', chunk => { logs += String(chunk); });
  child.stderr?.on('data', chunk => { logs += String(chunk); });

  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Dashboard exited: ${logs}`);
    try {
      const port = Number(readFileSync(portPath, 'utf8'));
      if (port > 0) {
        const base = `http://127.0.0.1:${port}`;
        const response = await loopbackFetch(`${base}/__selfcheck`, { signal: AbortSignal.timeout(1_000) });
        if (response.status === 200) return base;
      }
    } catch { /* Dashboard is still starting. */ }
    await new Promise(done => setTimeout(done, 40));
  }
  throw new Error(`Dashboard did not start: ${logs}`);
}

function oauthCallback(state: string, code: string): string {
  return `https://dashboard.example.test/oauth/callback?code=${encodeURIComponent(code)}&state=${state}`;
}

describe('Dashboard OAuth callback across multiple daemons', () => {
  it('lets only the owning hosted Bot consume state and rebuilds its transport on demand', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'dashboard-oauth-multi-bot-')));
    const home = join(root, 'home');
    const configDir = join(home, '.botmux');
    const dataDir = join(configDir, 'data');
    const daemonsDir = join(dataDir, 'dashboard-daemons');
    mkdirSync(daemonsDir, { recursive: true });
    writeFileSync(join(configDir, '.env'), '');
    writeFileSync(join(configDir, '.dashboard-secret'), IPC_SECRET, { mode: 0o600 });

    stack = await startMockStack();
    const credentialRef = join(root, 'hosted-credential.json');
    const writeCredential = () => {
      writeFileSync(credentialRef, JSON.stringify({
        hbt: HOSTED_HBT,
        hostedBotId: HOSTED_BOT_ID,
        generation: HOSTED_GENERATION,
        incarnation: HOSTED_INCARNATION,
      }), { mode: 0o600 });
      chmodSync(credentialRef, 0o600);
    };
    writeCredential();

    const unrelated: BotConfig = {
      larkAppId: UNRELATED_APP_ID,
      larkAppSecret: 'unrelated-direct-secret',
      cliId: 'claude-code',
    };
    const hosted: BotConfig = {
      larkAppId: HOSTED_APP_ID,
      larkAppSecret: RESIDUAL_SECRET,
      cliId: 'claude-code',
      larkTransport: {
        mode: 'hosted',
        platformUrl: stack.edgeBase,
        credentialRef,
        hostedBotId: HOSTED_BOT_ID,
      },
    };
    const botsPath = join(configDir, 'bots.json');
    writeFileSync(botsPath, JSON.stringify([unrelated, hosted]));
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      SESSION_DATA_DIR: dataDir,
      BOTS_CONFIG: botsPath,
      NODE_ENV: 'test',
      BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP: '1',
      BOTMUX_NO_CLAIM: '1',
    };

    const unrelatedDaemon = await startDaemon(writeFixtureSpec(unrelated, false), env);
    const hostedDaemon = await startDaemon(writeFixtureSpec(hosted, true), env);
    const now = Date.now();
    for (const [botIndex, daemon] of [unrelatedDaemon, hostedDaemon].entries()) {
      writeFileSync(join(daemonsDir, `${daemon.appId}.json`), JSON.stringify({
        larkAppId: daemon.appId,
        botName: daemon.appId,
        botIndex,
        ipcPort: daemon.port,
        pid: process.pid,
        startedAt: now,
        lastHeartbeat: now,
      }));
    }

    const issued = await hostedDaemon.request('issue');
    expect(issued).toMatchObject({ beforeClear: 'ready', afterClear: 'missing' });
    const pendingPath = join(dataDir, 'oauth-pending', `${issued.state}.json`);
    expect(existsSync(pendingPath)).toBe(true);
    expect(readFileSync(pendingPath, 'utf8')).not.toContain(RESIDUAL_SECRET);

    const dashboard = await startDashboard(env, join(configDir, '.dashboard-port'));
    const callbackUrl = oauthCallback(issued.state, 'multi-bot-code').replace(
      'https://dashboard.example.test', dashboard,
    );

    // A local preflight failure has not redeemed the code: repairing the
    // credential and retrying the exact callback must remain possible.
    rmSync(credentialRef);
    const preflightResponse = await loopbackFetch(callbackUrl);
    expect(await preflightResponse.text()).toContain('当前平台未配置用户 OAuth 代理');
    expect(existsSync(pendingPath)).toBe(true);
    expect(await hostedDaemon.request('poll', issued.state)).toEqual({ status: 'pending' });
    expect(stack.requests.filter(request => request.path.endsWith('/lark-oauth/exchange'))).toHaveLength(0);

    writeCredential();
    const response = await loopbackFetch(callbackUrl);
    const html = await response.text();
    expect(html, `unrelated daemon logs:\n${unrelatedDaemon.logs()}\nhosted daemon logs:\n${hostedDaemon.logs()}`)
      .toContain('授权完成');
    expect(html).not.toContain('当前平台未配置用户 OAuth 代理');
    expect(existsSync(pendingPath)).toBe(false);

    const tokenPath = join(dataDir, `user-token-${HOSTED_APP_ID}-${USER_OPEN_ID}.json`);
    const token = JSON.parse(readFileSync(tokenPath, 'utf8'));
    expect(token).toMatchObject({
      appId: HOSTED_APP_ID,
      openId: USER_OPEN_ID,
      access_token: 'hosted-exchange-access',
      authorizationState: issued.state,
    });
    expect(await hostedDaemon.request('poll', issued.state)).toEqual({ status: 'ready' });
    expect(await hostedDaemon.request('transport')).toBe('ready');
    const exchanges = stack.requests.filter(request => request.path.endsWith('/lark-oauth/exchange'));
    expect(exchanges).toHaveLength(1);
    expect(JSON.parse(exchanges[0]!.bodyText!)).toMatchObject({ code: 'multi-bot-code' });

    // A separate process consumes the issuer's disk state and fails identity
    // verification. The issuing daemon still has only its stale memory copy.
    const secondConsumer = await startDaemon(writeFixtureSpec(hosted, false), env);
    const identityFailure = await hostedDaemon.request('issue');
    const identityPendingPath = join(dataDir, 'oauth-pending', `${identityFailure.state}.json`);
    await secondConsumer.request('fail-user-info');
    const identityCallback = oauthCallback(identityFailure.state, 'identity-failure');
    const identityResponse = await fetchDaemonIpc(secondConsumer.port, '/api/oauth-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: identityCallback }),
    }, IPC_SECRET);
    expect(await identityResponse.json()).toMatchObject({ matched: true, ok: false });
    expect(existsSync(identityPendingPath)).toBe(false);
    expect(await hostedDaemon.request('poll', identityFailure.state)).toEqual({
      status: 'failed', error: 'authorization_identity_unverified',
    });
    expect(JSON.parse(readFileSync(tokenPath, 'utf8')).authorizationState).toBe(issued.state);
    expect(stack.requests.filter(request => request.path.endsWith('/lark-oauth/exchange'))).toHaveLength(2);

    // The issuer's memory must not resurrect a consumed state: no late success
    // token may appear behind an already-failed waiter/card.
    const replayResponse = await fetchDaemonIpc(hostedDaemon.port, '/api/oauth-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: identityCallback }),
    }, IPC_SECRET);
    expect(await replayResponse.json()).toMatchObject({
      matched: false, ok: false, message: 'state not pending for this app',
    });
    expect(stack.requests.filter(request => request.path.endsWith('/lark-oauth/exchange'))).toHaveLength(2);
    expect(JSON.parse(readFileSync(tokenPath, 'utf8')).authorizationState).toBe(issued.state);
    await secondConsumer.stop();

    // If the owner is offline, an unrelated daemon must still leave the pending
    // file intact for a retry or the manual cross-process fallback.
    const offline = await hostedDaemon.request('issue');
    const offlinePendingPath = join(dataDir, 'oauth-pending', `${offline.state}.json`);
    await hostedDaemon.stop();
    const offlineResponse = await loopbackFetch(oauthCallback(offline.state, 'owner-offline').replace(
      'https://dashboard.example.test', dashboard,
    ));
    expect(await offlineResponse.text()).toContain('授权未完成');
    expect(existsSync(offlinePendingPath)).toBe(true);
    expect(stack.requests.filter(request => request.path.endsWith('/lark-oauth/exchange'))).toHaveLength(2);
  }, 60_000);
});

function writeFixtureSpec(bot: BotConfig, clearTransportAfterIssue: boolean): string {
  const path = join(root, `${bot.larkAppId}.fixture.json`);
  writeFileSync(path, JSON.stringify({
    bot,
    ipcSecret: IPC_SECRET,
    userOpenId: USER_OPEN_ID,
    residualAppSecret: RESIDUAL_SECRET,
    clearTransportAfterIssue,
  }));
  return path;
}
