import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeWorkerSendCred } from '../src/adapters/cli/read-isolation.js';
import { registerSelfFromCredFile } from '../src/cli/self-credential-registration.js';
import {
  __testOnly_resetBotRegistry,
  getBot,
} from '../src/bot-registry.js';

const APP_ID = 'cli_cred_transition_test';
const ENV_KEYS = [
  'BOTS_CONFIG', 'SESSION_DATA_DIR', 'BOTMUX_LARK_APP_ID', 'BOTMUX_LARK_HOSTED',
  'BOTMUX_SEND_RELAY', 'BOTMUX_READ_ISOLATION', 'BOTMUX_SESSION_ID',
] as const;

describe('send-cred transport/isolation transitions', () => {
  let root = '';
  let dataDir = '';
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cred-transition-'));
    dataDir = join(root, 'data');
    for (const key of ENV_KEYS) saved.set(key, process.env[key]);
    process.env.SESSION_DATA_DIR = dataDir;
    process.env.BOTMUX_LARK_APP_ID = APP_ID;
    process.env.BOTS_CONFIG = join(root, 'bots.json');
    delete process.env.BOTMUX_SEND_RELAY;
    __testOnly_resetBotRegistry();
  });
  afterEach(() => {
    __testOnly_resetBotRegistry();
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    saved.clear();
    rmSync(root, { recursive: true, force: true });
  });

  function current(hosted: boolean, isolated: boolean): void {
    if (hosted) process.env.BOTMUX_LARK_HOSTED = '1'; else delete process.env.BOTMUX_LARK_HOSTED;
    if (isolated) process.env.BOTMUX_READ_ISOLATION = '1'; else delete process.env.BOTMUX_READ_ISOLATION;
  }

  function liveBot(hosted: boolean): void {
    const credentialRef = join(root, 'hosted.json');
    if (hosted) {
      writeFileSync(credentialRef, JSON.stringify({ hbt: 'synthetic-hbt', hostedBotId: 'hb_transition', generation: 1, incarnation: 1 }), { mode: 0o600 });
    }
    writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([{
      larkAppId: APP_ID,
      larkAppSecret: 'live-direct-secret',
      cliId: 'claude-code',
      ...(hosted ? { larkTransport: {
        mode: 'hosted', platformUrl: 'https://platform.example.test', credentialRef, hostedBotId: 'hb_transition',
      } } : {}),
    }]));
  }

  it('direct sandbox → hosted non-sandbox ignores the stale secret and registers live hosted', async () => {
    writeWorkerSendCred(dataDir, { larkAppId: APP_ID, larkAppSecret: 'stale-direct-secret' });
    liveBot(true);
    current(true, false);
    await registerSelfFromCredFile();
    expect(getBot(APP_ID).config.larkTransport?.mode).toBe('hosted');
    expect(getBot(APP_ID).config.larkAppSecret).toBe('');
  });

  it('hosted sandbox → hosted non-sandbox ignores the stale descriptor and needs no local relay', async () => {
    writeWorkerSendCred(dataDir, { larkAppId: APP_ID, larkHosted: true });
    liveBot(true);
    current(true, false);
    await expect(registerSelfFromCredFile()).resolves.toBeUndefined();
    expect(getBot(APP_ID).config.larkTransport?.mode).toBe('hosted');
  });

  it('hosted sandbox → direct uses the valid live direct config instead of refusing the descriptor', async () => {
    writeWorkerSendCred(dataDir, { larkAppId: APP_ID, larkHosted: true });
    liveBot(false);
    current(false, false);
    await expect(registerSelfFromCredFile()).resolves.toBeUndefined();
    expect(getBot(APP_ID).config.larkTransport).toBeUndefined();
    expect(getBot(APP_ID).config.larkAppSecret).toBe('live-direct-secret');
  });

  it('direct non-sandbox without any cred file retains the old no-registration path', async () => {
    liveBot(false);
    current(false, false);
    await expect(registerSelfFromCredFile()).resolves.toBeUndefined();
    expect(() => getBot(APP_ID)).toThrow();
  });

  it('rejects a hosted environment paired with a direct live entry instead of using its secret', async () => {
    liveBot(false);
    current(true, false);
    await expect(registerSelfFromCredFile()).rejects.toThrow('配置冲突');
    expect(() => getBot(APP_ID)).toThrow();
  });

  it('current hosted isolation never falls back to a stale direct file when no relay exists', async () => {
    writeWorkerSendCred(dataDir, { larkAppId: APP_ID, larkAppSecret: 'stale-direct-secret' });
    current(true, true);
    await expect(registerSelfFromCredFile()).rejects.toThrow('托管凭据不可用');
  });

  it('refuses a stale direct cred when a non-isolated live registry is unavailable', async () => {
    writeWorkerSendCred(dataDir, { larkAppId: APP_ID, larkAppSecret: 'stale-direct-secret' });
    current(false, false);
    await expect(registerSelfFromCredFile()).rejects.toThrow();
    expect(() => getBot(APP_ID)).toThrow();
  });

  it('accepts marker-less direct cred with an exact transport-enabled host attestation', async () => {
    writeWorkerSendCred(dataDir, { larkAppId: APP_ID, larkAppSecret: 'current-host-proven-secret' });
    current(false, false);
    process.env.BOTMUX_SESSION_ID = 'sid_host_proven';
    await registerSelfFromCredFile(undefined, {
      sessionId: 'sid_host_proven', turnId: 'om_host_proven', larkAppId: APP_ID,
      larkTransportEnabled: true, requiresCodexAppLedger: false,
    });
    expect(getBot(APP_ID).config.larkAppSecret).toBe('current-host-proven-secret');
  });

  it('rejects a pre-transport-field host proof instead of treating it as enabled', async () => {
    writeWorkerSendCred(dataDir, { larkAppId: APP_ID, larkAppSecret: 'stale-direct-secret' });
    current(false, false);
    process.env.BOTMUX_SESSION_ID = 'sid_old_daemon';
    await expect(registerSelfFromCredFile(undefined, {
      sessionId: 'sid_old_daemon', turnId: 'om_old_daemon', larkAppId: APP_ID,
      requiresCodexAppLedger: false,
    })).rejects.toThrow();
    expect(() => getBot(APP_ID)).toThrow();
  });

  it('keeps hosted+relay available when the registry is unavailable and a stale direct cred exists', async () => {
    writeWorkerSendCred(dataDir, { larkAppId: APP_ID, larkAppSecret: 'stale-direct-secret' });
    current(true, false);
    process.env.BOTMUX_SEND_RELAY = join(root, 'relay');
    await expect(registerSelfFromCredFile()).resolves.toBeUndefined();
    expect(() => getBot(APP_ID)).toThrow();
  });

  it('keeps hosted+relay available with a strict-unreadable host-sanitized registry', async () => {
    // The redacted non-hosted sibling makes the STRICT registry loader reject
    // the whole file; the early apiOnly gate deliberately reads raw identities.
    writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([
      { larkAppId: 'redacted_sibling', cliId: 'codex-app' },
      { larkAppId: APP_ID, cliId: 'codex-app', apiOnly: false },
    ]));
    writeWorkerSendCred(dataDir, { larkAppId: APP_ID, larkAppSecret: 'stale-direct-secret' });
    current(true, false);
    process.env.BOTMUX_SEND_RELAY = join(root, 'relay');
    await expect(registerSelfFromCredFile()).resolves.toBeUndefined();
    expect(() => getBot(APP_ID)).toThrow();
  });

  it('keeps the current read-isolated direct cred channel available without a live registry', async () => {
    writeWorkerSendCred(dataDir, { larkAppId: APP_ID, larkAppSecret: 'current-isolated-secret' });
    current(false, true);
    await expect(registerSelfFromCredFile()).resolves.toBeUndefined();
    expect(getBot(APP_ID).config.larkAppSecret).toBe('current-isolated-secret');
  });
});
