import './helpers/require-fenced-data-dir.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sendCredFilePath, writeWorkerSendCred } from '../src/adapters/cli/read-isolation.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(hostedEnv: boolean, withCred: boolean, relay: 'none' | 'unsupported' | 'enabled') {
  const root = mkdtempSync(join(tmpdir(), 'hosted-send-relay-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const app = 'cli_hosted_relay';
  const canary = 'hosted-cli-secret-canary-53b81c';
  writeFileSync(join(root, 'bots.json'), '[]');
  if (withCred) writeWorkerSendCred(dataDir, { larkAppId: app, larkAppSecret: canary, larkHosted: true });
  const env = { ...process.env, BOTS_CONFIG: join(root, 'bots.json'), SESSION_DATA_DIR: dataDir,
    BOTMUX_LARK_APP_ID: app, BOTMUX_SESSION_ID: 'sess-hosted', BOTMUX_CHAT_ID: 'oc_hosted',
    BOTMUX_SESSION_SCOPE: 'thread', BOTMUX_ROOT_MESSAGE_ID: 'om_root' };
  delete env.BOTMUX_SEND_RELAY;
  delete env.BOTMUX_HOST_RELAY_AUTHORIZED;
  delete env.BOTMUX_API_ONLY;
  if (hostedEnv) env.BOTMUX_LARK_HOSTED = '1';
  else delete env.BOTMUX_LARK_HOSTED;
  // send-cred is meaningful only while the CURRENT pane is read-isolated.
  if (withCred) env.BOTMUX_READ_ISOLATION = '1';
  else delete env.BOTMUX_READ_ISOLATION;
  if (relay !== 'none') {
    env.BOTMUX_SEND_RELAY = join(root, 'relay');
    writeFileSync(join(root, 'bots.json'), '[]');
    if (relay === 'enabled') {
      mkdirSync(env.BOTMUX_SEND_RELAY, { recursive: true });
      writeFileSync(join(env.BOTMUX_SEND_RELAY, '.botmux-session-tools'), '1\n');
    }
  }
  const result = spawnSyncTsScript('src/cli.ts', ['history', '--session-id', 'sess-hosted', '--limit', '1'], {
    encoding: 'utf8', env, timeout: 30_000,
  });
  return { result, canary, output: `${result.stdout}\n${result.stderr}` };
}

describe('hosted CLI credential relay boundary', () => {
  it('gives a clear diagnostic for a remote hosted environment without host relay', () => {
    const { result, output, canary } = fixture(true, false, 'none');
    expect(result.status).not.toBe(0);
    expect(output).toContain('托管凭据不可用');
    expect(output).toContain('认证宿主 relay');
    expect(output).not.toContain(canary);
  });

  it('does not fall back to a direct read from a hosted send-cred descriptor', () => {
    const { result, output, canary } = fixture(false, true, 'none');
    expect(result.status).not.toBe(0);
    expect(output).toContain('托管凭据不可用');
    expect(output).not.toContain(canary);
  });

  it('selects the session-tool relay when advertised instead of using direct Lark reads', () => {
    const { result, output, canary } = fixture(false, true, 'enabled');
    expect(result.status).not.toBe(0);
    expect(output).toContain('managed host relay capability is stale or missing');
    expect(output).not.toContain('未找到 session');
    expect(output).not.toContain(canary);
  });
});
