import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  currentBotIsApiOnly,
  readBotIdentityEntries,
} from '../src/cli/api-only-gate.js';
import { sendCredFilePath } from '../src/adapters/cli/read-isolation.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

/**
 * Regression for #5372.
 *
 * Two layers:
 *  1. Direct verdict tests against the extracted, total gate — precise
 *     true/false semantics incl. host-sanitized registries and the
 *     read-isolation private channel.
 *  2. Real `src/cli.ts` subprocess tests — the original defect was a
 *     `loadBotsJson()` that `process.exit(1)`ed inside a try/catch, so only a
 *     black-box CLI run can prove the process no longer dies on an unreadable
 *     default registry and actually consults BOTS_CONFIG.
 */

const APP = 'cli_gate_5372_app';
const OTHER = 'cli_gate_5372_other';
const captureFixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const ENV_KEYS = [
  'BOTS_CONFIG',
  'BOTMUX_READ_ISOLATION',
  'BOTMUX_API_ONLY',
  'BOTMUX_LARK_APP_ID',
  'SESSION_DATA_DIR',
] as const;

const savedEnv = new Map<string, string | undefined>();
const tempRoots: string[] = [];

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  while (tempRoots.length) {
    const root = tempRoots.pop()!;
    // Restore modes before recursive removal (a 0o000 fixture dir/file still
    // unlinks when its parent is writable, but be explicit).
    try { chmodSync(join(root, 'home', '.botmux', 'bots.json'), 0o600); } catch { /* */ }
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `botmux-5372-${label}-`));
  tempRoots.push(root);
  return root;
}

function writeConfig(path: string, entries: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(entries));
}

describe('currentBotIsApiOnly — non-isolated registry read', () => {
  beforeEach(() => {
    // The top-of-function host verdict reads these; pin the non-isolated
    // config path away from any ambient botmux turn identity.
    delete process.env.BOTMUX_READ_ISOLATION;
    delete process.env.BOTMUX_API_ONLY;
    delete process.env.BOTMUX_LARK_APP_ID;
  });

  it('reads BOTS_CONFIG and answers true only for the matching apiOnly entry', () => {
    const root = tempRoot('bots-config');
    const cfg = join(root, 'bots.json');
    writeConfig(cfg, [
      { larkAppId: APP, apiOnly: true, cliId: 'codex-app' },
      { larkAppId: OTHER, apiOnly: false, cliId: 'codex-app' },
    ]);
    process.env.BOTS_CONFIG = cfg;

    expect(currentBotIsApiOnly(APP)).toBe(true);
    expect(currentBotIsApiOnly(OTHER)).toBe(false);
  });

  it('still detects apiOnly when a sibling is a secret-redacted non-hosted entry', () => {
    // A host external sandbox hands the session a sanitized fleet copy. The
    // strict registry loader rejects the secret-less non-hosted sibling, but
    // this identity gate must not throw the whole file away and miss the
    // apiOnly bot it exists to catch.
    const root = tempRoot('sanitized');
    const cfg = join(root, 'sanitized-bots.json');
    writeConfig(cfg, [
      { larkAppId: OTHER, cliId: 'codex-app' }, // larkAppSecret stripped
      { larkAppId: APP, apiOnly: true, cliId: 'codex-app' },
    ]);
    process.env.BOTS_CONFIG = cfg;

    expect(readBotIdentityEntries()).toHaveLength(2);
    expect(currentBotIsApiOnly(APP)).toBe(true);
  });

  it('answers false (never throws) when BOTS_CONFIG is missing, a directory, or invalid JSON', () => {
    const root = tempRoot('unreadable');

    process.env.BOTS_CONFIG = join(root, 'does-not-exist.json');
    expect(currentBotIsApiOnly(APP)).toBe(false);

    const dirCfg = join(root, 'config-dir');
    mkdirSync(dirCfg, { recursive: true });
    process.env.BOTS_CONFIG = dirCfg; // readFileSync on a directory → EISDIR
    expect(currentBotIsApiOnly(APP)).toBe(false);

    const badJson = join(root, 'bad.json');
    writeConfig(badJson, '{not json');
    process.env.BOTS_CONFIG = badJson;
    expect(currentBotIsApiOnly(APP)).toBe(false);

    const notArray = join(root, 'object.json');
    writeConfig(notArray, { larkAppId: APP, apiOnly: true });
    process.env.BOTS_CONFIG = notArray;
    expect(currentBotIsApiOnly(APP)).toBe(false);
  });

  it('the raw identity reader throws instead of exiting on an unreadable path', () => {
    const root = tempRoot('reader-throws');
    process.env.BOTS_CONFIG = join(root, 'missing.json');
    expect(() => readBotIdentityEntries()).toThrow();
  });

  it('honors the host BOTMUX_API_ONLY=1 verdict for its own appId even when the registry is denied (#5372 hardening)', () => {
    const root = tempRoot('host-verdict-denied');
    process.env.BOTS_CONFIG = join(root, 'missing.json'); // read fails
    process.env.BOTMUX_LARK_APP_ID = APP;
    process.env.BOTMUX_API_ONLY = '1';
    expect(currentBotIsApiOnly(APP)).toBe(true);
  });

  it('does not let this process BOTMUX_API_ONLY verdict answer for a sibling target appId', () => {
    const root = tempRoot('host-verdict-sibling');
    process.env.BOTS_CONFIG = join(root, 'missing.json');
    process.env.BOTMUX_LARK_APP_ID = APP;
    process.env.BOTMUX_API_ONLY = '1';
    expect(currentBotIsApiOnly(OTHER)).toBe(false);
  });

  it('only treats the literal boolean true as apiOnly; weird values and non-object rows are false', () => {
    const root = tempRoot('strict-types');
    for (const apiOnly of [1, 'true', {}, [], null, undefined]) {
      const cfg = join(root, `cfg-${String(apiOnly)}.json`);
      writeConfig(cfg, [{ larkAppId: APP, apiOnly }]);
      process.env.BOTS_CONFIG = cfg;
      expect(currentBotIsApiOnly(APP), `apiOnly=${JSON.stringify(apiOnly)}`).toBe(false);
    }
    const cfg = join(root, 'rows.json');
    writeConfig(cfg, [null, 42, 'x', [], { larkAppId: APP }]);
    process.env.BOTS_CONFIG = cfg;
    expect(() => currentBotIsApiOnly(APP)).not.toThrow();
    expect(currentBotIsApiOnly(APP)).toBe(false);
  });
});

describe('currentBotIsApiOnly — read-isolation private channel unchanged', () => {
  beforeEach(() => {
    process.env.BOTMUX_READ_ISOLATION = '1';
    process.env.BOTMUX_LARK_APP_ID = APP;
  });

  it('trusts the host BOTMUX_API_ONLY=1 verdict for its own appId', () => {
    process.env.BOTMUX_API_ONLY = '1';
    expect(currentBotIsApiOnly(APP)).toBe(true);
  });

  it('never answers for a sibling appId even when the env flag is set', () => {
    process.env.BOTMUX_API_ONLY = '1';
    expect(currentBotIsApiOnly(OTHER)).toBe(false);
  });

  it('reads apiOnly from its own send-cred.json when the env flag is absent', () => {
    const root = tempRoot('cred-true');
    process.env.SESSION_DATA_DIR = join(root, 'data');
    const credPath = sendCredFilePath(process.env.SESSION_DATA_DIR, APP);
    writeConfig(credPath, { apiOnly: true });
    expect(currentBotIsApiOnly(APP)).toBe(true);
  });

  it('answers false when send-cred.json says transport-enabled or is absent', () => {
    const root = tempRoot('cred-false');
    process.env.SESSION_DATA_DIR = join(root, 'data');
    const credPath = sendCredFilePath(process.env.SESSION_DATA_DIR, APP);
    writeConfig(credPath, { apiOnly: false });
    expect(currentBotIsApiOnly(APP)).toBe(false);

    const root2 = tempRoot('cred-absent');
    process.env.SESSION_DATA_DIR = join(root2, 'data');
    expect(currentBotIsApiOnly(APP)).toBe(false);
  });
});

describe('cli subprocess — #5372 unreadable registry must not kill botmux', () => {
  function runCli(
    root: string,
    args: string[],
    overrides: Record<string, string | undefined>,
    script = 'src/cli.ts',
  ): { code: number; out: string } {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      // Drop every inherited botmux identity/marker; the fixture below is the
      // only managed context the child should see. BOTS_CONFIG is set per case.
      if (!key.startsWith('BOTMUX_') && key !== 'BOTS_CONFIG' && value !== undefined) {
        env[key] = value;
      }
    }
    env.HOME = join(root, 'home');
    env.SESSION_DATA_DIR = join(root, 'data');
    // Keep every spawned CLI inside the test's OS-account fence. Without the
    // marker, session-scope code derives /run/user/<uid>/bus after we removed
    // the inherited bus and may touch the host user manager (or fail with
    // "Failed to connect to bus" before reaching the command under test).
    env.BOTMUX_FENCED_RUN = '1';
    delete env.DBUS_SESSION_BUS_ADDRESS;
    mkdirSync(env.HOME, { recursive: true });
    mkdirSync(env.SESSION_DATA_DIR, { recursive: true });
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    const result = spawnSyncTsScript(script, args, {
      env,
      encoding: 'utf8',
      timeout: 90_000,
    });
    return {
      code: result.status ?? 1,
      out: `${String(result.stdout ?? '')}${String(result.stderr ?? '')}`,
    };
  }

  function runStaleCredSend(marker: 'present' | 'stripped'): { code: number; out: string } {
    const root = tempRoot(`stale-cred-send-${marker}`);
    const dataDir = join(root, 'data');
    // Canonical #5372 denial shape: the default registry itself is unreadable.
    mkdirSync(join(root, 'home', '.botmux', 'bots.json'), { recursive: true });
    writeConfig(sendCredFilePath(dataDir, APP), {
      larkAppId: APP, larkAppSecret: 'pre-apiOnly-direct-secret',
    });
    seedPersistedSessionRows(dataDir, APP, {
      s_5372: {
        sessionId: 's_5372', larkAppId: APP, status: 'active', cliId: 'codex-app',
        chatId: 'oc_real_5372', rootMessageId: 'om_root_5372', scope: 'thread',
        chatType: 'group', workingDir: root,
      },
    });
    return runCli(root, ['send', '--no-mention', '--response-kind', 'final', 'must not send'], {
      BOTMUX_LARK_APP_ID: APP,
      BOTMUX_SESSION_ID: 's_5372',
      BOTMUX_CHAT_ID: 'oc_real_5372',
      BOTMUX_API_ONLY: marker === 'present' ? '1' : undefined,
      BOTMUX_TEST_CAPTURE_HTTP: '1',
    }, captureFixture);
  }

  it('survives an unreadable default ~/.botmux/bots.json (directory → EISDIR) and reaches the downstream gate', () => {
    const root = tempRoot('sub-eisdir');
    const defaultBots = join(root, 'home', '.botmux', 'bots.json');
    // A directory at the config path makes readFileSync fail with EISDIR for
    // EVERY uid, including root (chmod 000 would not deny root), so this is the
    // deterministic reproduction of the old loadBotsJson() fatal exit.
    mkdirSync(defaultBots, { recursive: true });

    const r = runCli(root, ['create-group'], {
      BOTMUX_LARK_APP_ID: APP,
      BOTMUX_SESSION_ID: 's_5372',
      BOTMUX_CHAT_ID: 'oc_real_5372',
    });

    expect(r.out).toMatch(/用法: botmux create-group|至少传一个 --bot/);
    expect(r.out).not.toMatch(/EISDIR|illegal operation on a directory/);
    expect(r.out).not.toContain('❌');
  }, 120_000);

  it('survives a mode-000 default bots.json (the reporter chmod shape; EACCES for non-root CI)', () => {
    const root = tempRoot('sub-chmod');
    const defaultBots = join(root, 'home', '.botmux', 'bots.json');
    writeConfig(defaultBots, []);
    chmodSync(defaultBots, 0o000);
    try {
      const r = runCli(root, ['create-group'], {
        BOTMUX_LARK_APP_ID: APP,
        BOTMUX_SESSION_ID: 's_5372',
        BOTMUX_CHAT_ID: 'oc_real_5372',
      });
      expect(r.out).toMatch(/用法: botmux create-group|至少传一个 --bot/);
      expect(r.out).not.toMatch(/EACCES|EPERM|permission denied/);
      expect(r.out).not.toContain('❌');
    } finally {
      chmodSync(defaultBots, 0o600);
    }
  }, 120_000);

  it('honors BOTS_CONFIG even when the default registry is unreadable: apiOnly → exit 2 refusal', () => {
    const root = tempRoot('sub-botsconfig-api');
    const defaultBots = join(root, 'home', '.botmux', 'bots.json');
    mkdirSync(defaultBots, { recursive: true }); // default denied
    const cfg = join(root, 'sanitized.json');
    writeConfig(cfg, [{ larkAppId: APP, apiOnly: true, cliId: 'codex-app' }]);

    const r = runCli(root, ['create-group'], {
      BOTS_CONFIG: cfg,
      BOTMUX_LARK_APP_ID: APP,
      BOTMUX_SESSION_ID: 's_5372',
      BOTMUX_CHAT_ID: 'oc_real_5372',
    });

    expect(r.code).toBe(2);
    expect(r.out).toMatch(/core-only \(apiOnly\)|no Feishu transport/);
    expect(r.out).not.toMatch(/EISDIR|illegal operation/);
  }, 120_000);

  it('honors BOTS_CONFIG for a normal bot: the gate passes and the command reaches its own usage', () => {
    const root = tempRoot('sub-botsconfig-normal');
    const defaultBots = join(root, 'home', '.botmux', 'bots.json');
    mkdirSync(defaultBots, { recursive: true });
    const cfg = join(root, 'normal.json');
    writeConfig(cfg, [{ larkAppId: OTHER, apiOnly: false, cliId: 'codex-app' }]);

    const r = runCli(root, ['create-group'], {
      BOTS_CONFIG: cfg,
      BOTMUX_LARK_APP_ID: OTHER,
      BOTMUX_SESSION_ID: 's_5372',
      BOTMUX_CHAT_ID: 'oc_real_5372',
    });

    expect(r.out).toMatch(/用法: botmux create-group|至少传一个 --bot/);
    expect(r.out).not.toMatch(/core-only \(apiOnly\)/);
  }, 120_000);

  it('trusts the host BOTMUX_API_ONLY=1 verdict for its own appId even with the default registry denied', () => {
    const root = tempRoot('sub-host-verdict');
    const defaultBots = join(root, 'home', '.botmux', 'bots.json');
    mkdirSync(defaultBots, { recursive: true }); // EISDIR denial

    const r = runCli(root, ['create-group'], {
      BOTMUX_API_ONLY: '1',
      BOTMUX_LARK_APP_ID: APP,
      BOTMUX_SESSION_ID: 's_5372',
      BOTMUX_CHAT_ID: 'oc_real_5372',
    });

    expect(r.code).toBe(2);
    expect(r.out).toMatch(/core-only \(apiOnly\)|no Feishu transport/);
  }, 120_000);

  it('refuses `botmux send` for an apiOnly bot read from a valid BOTS_CONFIG', () => {
    const root = tempRoot('sub-send-apionly');
    const cfg = join(root, 'api-only.json');
    writeConfig(cfg, [{ larkAppId: APP, apiOnly: true, cliId: 'codex-app' }]);

    const r = runCli(root, ['send', 'hello'], {
      BOTS_CONFIG: cfg,
      BOTMUX_LARK_APP_ID: APP,
      BOTMUX_SESSION_ID: 's_5372',
      BOTMUX_CHAT_ID: 'oc_real_5372',
    });

    expect(r.code).toBe(2);
    expect(r.out).toMatch(/core-only \(apiOnly\)|no Feishu transport/);
  }, 120_000);

  it('does not let the unreadable default kill `botmux send`; send reaches its post-gate validation', () => {
    const root = tempRoot('sub-send');
    const defaultBots = join(root, 'home', '.botmux', 'bots.json');
    mkdirSync(defaultBots, { recursive: true });

    const r = runCli(root, ['send', '--plugin-card-action', 'BAD!', 'hello'], {
      BOTMUX_LARK_APP_ID: APP,
      BOTMUX_SESSION_ID: 's_5372',
      BOTMUX_CHAT_ID: 'oc_real_5372',
    });

    // The invalid plugin id is validated only AFTER the transport gate, so this
    // proves `send` got past currentBotIsApiOnly instead of dying in loadBotsJson.
    expect(r.out).toMatch(/无效 plugin id/);
    expect(r.out).not.toMatch(/EISDIR|illegal operation on a directory/);
    expect(r.out).not.toContain('❌');
  }, 120_000);

  it('refuses a stripped-env apiOnly send with a stale direct cred before any auth or message request', () => {
    const r = runStaleCredSend('stripped');
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain('CAPTURE_HTTP=');
    expect(r.out).not.toContain('CAPTURE_REPLY=');
    expect(r.out).not.toMatch(/EISDIR|illegal operation on a directory/);
  }, 120_000);

  it('keeps the host-marker stale-cred control refused with zero network', () => {
    const r = runStaleCredSend('present');
    expect(r.code).toBe(2);
    expect(r.out).not.toContain('CAPTURE_HTTP=');
    expect(r.out).not.toContain('CAPTURE_REPLY=');
  }, 120_000);
});
