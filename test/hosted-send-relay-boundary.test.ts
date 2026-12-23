import './helpers/require-fenced-data-dir.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeWorkerSendCred } from '../src/adapters/cli/read-isolation.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const roots: string[] = [];
const TOOLS = ['history', 'quoted'] as const;
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(options: {
  tool?: 'history' | 'quoted';
  hostedEnv: boolean;
  withCred: boolean;
  relay?: 'none' | 'unsupported' | 'enabled';
  live?: 'empty' | 'hosted' | 'hosted-missing-credential' | 'direct' | 'unreadable';
  isolated?: boolean;
}) {
  const {
    tool = 'history', hostedEnv, withCred, relay = 'none',
    live = 'empty', isolated = withCred,
  } = options;
  const root = mkdtempSync(join(tmpdir(), 'hosted-send-relay-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const app = 'cli_hosted_relay';
  const canary = 'hosted-cli-secret-canary-53b81c';
  const liveDirectSecret = 'live-direct-secret-canary-53b81c';
  const credentialRef = join(root, 'live-hosted-credential.json');
  const botsConfig = join(root, 'bots.json');
  if (live === 'unreadable') writeFileSync(botsConfig, '{');
  else if (live === 'hosted' || live === 'hosted-missing-credential') {
    if (live === 'hosted') {
      writeFileSync(credentialRef, JSON.stringify({
        hbt: 'synthetic-hbt', hostedBotId: 'hb_cli_relay', generation: 1, incarnation: 1,
      }), { mode: 0o600 });
    }
    writeFileSync(botsConfig, JSON.stringify([{
      larkAppId: app, cliId: 'claude-code',
      larkTransport: {
        mode: 'hosted', platformUrl: 'https://platform.example.test', credentialRef,
        hostedBotId: 'hb_cli_relay',
      },
    }]));
  } else if (live === 'direct') {
    writeFileSync(botsConfig, JSON.stringify([{
      larkAppId: app, larkAppSecret: liveDirectSecret, cliId: 'claude-code',
    }]));
  } else writeFileSync(botsConfig, '[]');
  if (withCred) writeWorkerSendCred(dataDir, { larkAppId: app, larkAppSecret: canary, larkHosted: true });
  const env = { ...process.env, BOTS_CONFIG: botsConfig, SESSION_DATA_DIR: dataDir,
    BOTMUX_LARK_APP_ID: app, BOTMUX_SESSION_ID: 'missing-session', BOTMUX_CHAT_ID: 'oc_hosted',
    BOTMUX_SESSION_SCOPE: 'thread', BOTMUX_ROOT_MESSAGE_ID: 'om_root' };
  delete env.BOTMUX_SEND_RELAY;
  delete env.BOTMUX_HOST_RELAY_AUTHORIZED;
  delete env.BOTMUX_API_ONLY;
  if (hostedEnv) env.BOTMUX_LARK_HOSTED = '1';
  else delete env.BOTMUX_LARK_HOSTED;
  if (isolated) env.BOTMUX_READ_ISOLATION = '1';
  else delete env.BOTMUX_READ_ISOLATION;
  if (relay !== 'none') {
    env.BOTMUX_SEND_RELAY = join(root, 'relay');
    if (relay === 'enabled') {
      mkdirSync(env.BOTMUX_SEND_RELAY, { recursive: true });
      writeFileSync(join(env.BOTMUX_SEND_RELAY, '.botmux-session-tools'), '1\n');
    }
  }
  const args = tool === 'history'
    ? ['history', '--session-id', 'missing-session', '--limit', '1']
    : ['quoted', 'om_quoted', '--session-id', 'missing-session'];
  const result = spawnSyncTsScript('src/cli.ts', args, {
    encoding: 'utf8', env, timeout: 30_000,
  });
  return { result, canary, liveDirectSecret, output: `${result.stdout}\n${result.stderr}` };
}

describe('hosted CLI credential relay boundary', () => {
  it.each(TOOLS)('gives a clear diagnostic for %s in a remote hosted environment without host relay', (tool) => {
    const { result, output, canary } = fixture({ tool, hostedEnv: true, withCred: false });
    expect(result.status).not.toBe(0);
    expect(output).toContain('托管凭据不可用');
    expect(output).toContain('认证宿主 relay');
    expect(output).not.toContain(canary);
  });

  it.each(TOOLS)('does not let %s fall back to a direct read from a hosted send-cred descriptor', (tool) => {
    const { result, output, canary } = fixture({ tool, hostedEnv: false, withCred: true });
    expect(result.status).not.toBe(0);
    expect(output).toContain('托管凭据不可用');
    expect(output).not.toContain(canary);
  });

  it.each(TOOLS)('lets %s use a readable live hosted config in a non-isolated host session', (tool) => {
    const { result, output } = fixture({ tool, hostedEnv: true, withCred: false, live: 'hosted', isolated: false });
    expect(result.status).not.toBe(0);
    expect(output).toContain('未找到 session');
    expect(output).not.toContain('托管凭据不可用');
  });

  it.each(TOOLS)('keeps %s fail-closed when read isolation is explicit even if live hosted files are readable', (tool) => {
    const { result, output } = fixture({ tool, hostedEnv: true, withCred: false, live: 'hosted', isolated: true });
    expect(result.status).not.toBe(0);
    expect(output).toContain('托管凭据不可用');
    expect(output).toContain('认证宿主 relay');
  });

  it.each(TOOLS)('keeps %s fail-closed when the registry is unreadable without an isolation hint', (tool) => {
    const { result, output, canary } = fixture({
      tool, hostedEnv: false, withCred: true, live: 'unreadable', isolated: false,
    });
    expect(result.status).not.toBe(0);
    expect(output).toContain('托管凭据不可用');
    expect(output).toContain('认证宿主 relay');
    expect(output).not.toContain(canary);
  });

  it.each(TOOLS)('keeps %s fail-closed when the live hosted credential file is unavailable', (tool) => {
    const { result, output } = fixture({
      tool, hostedEnv: true, withCred: false, live: 'hosted-missing-credential', isolated: false,
    });
    expect(result.status).not.toBe(0);
    expect(output).toContain('托管凭据不可用');
    expect(output).toContain('认证宿主 relay');
  });

  it.each(TOOLS)('rejects %s when a hosted environment conflicts with live direct config', (tool) => {
    const { result, output, liveDirectSecret } = fixture({
      tool, hostedEnv: true, withCred: false, live: 'direct', isolated: false,
    });
    expect(result.status).not.toBe(0);
    expect(output).toContain('托管凭据不可用');
    expect(output).not.toContain(liveDirectSecret);
  });

  it.each(TOOLS)('keeps ordinary live direct %s on the existing direct path', (tool) => {
    const { output } = fixture({ tool, hostedEnv: false, withCred: false, live: 'direct', isolated: false });
    expect(output).toContain('未找到 session');
    expect(output).not.toContain('托管凭据不可用');
  });

  it('selects the session-tool relay when advertised instead of using direct Lark reads', () => {
    const { result, output, canary } = fixture({ hostedEnv: false, withCred: true, relay: 'enabled' });
    expect(result.status).not.toBe(0);
    expect(output).toContain('managed host relay capability is stale or missing');
    expect(output).not.toContain('未找到 session');
    expect(output).not.toContain(canary);
  });
});
