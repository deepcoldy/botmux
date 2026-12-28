import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = 'cli_lateapp0001';
const ALICE = 'ou_latealice0000000000001';
const UNION = 'on_lateunion0000000000000001';
const T0 = Date.parse('2026-12-01T01:00:00Z');
const OLD = new Date(T0 - 60_000);

let homeDir = '';
vi.mock('node:os', async (orig) => ({
  ...(await orig<typeof import('node:os')>()),
  homedir: () => homeDir,
}));

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'botmux-legacy-revoke-'));
  vi.stubEnv('SESSION_DATA_DIR', join(homeDir, '.botmux', 'data'));
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(homeDir, { recursive: true, force: true });
});

describe('revokeLegacyCredentialsBeforePersonRecord notice evidence', () => {
  it('clears the late-mapped app evidence so the withdrawn login is not reported on the cadence', async () => {
    const registry = await import('../src/bot-registry.js');
    vi.spyOn(registry, 'getBotBrand').mockReturnValue('feishu');
    const { config } = await import('../src/config.js');
    const epoch = await import('../src/services/cli-auth-epoch.js');
    const bytedcli = await import('../src/services/bytedcli-auth.js');
    const larkCli = await import('../src/services/lark-cli-auth.js');
    const health = await import('../src/services/credential-health.js');
    const credentialRecovery = await import('../src/core/credential-recovery.js');
    const legacy = await import('../src/core/person-legacy-revocation.js');
    const { preflightRequesterAuth } = await import('../src/core/requester-auth-preflight.js');

    // Homes predate the person-wide logout tombstone.
    for (const home of [bytedcli.bytedcliHomeFor(ALICE), larkCli.larkCliHomeFor(ALICE)]) {
      mkdirSync(home, { recursive: true });
      const file = join(home, 'credential');
      writeFileSync(file, 'x');
      utimesSync(file, OLD, OLD);
      utimesSync(home, OLD, OLD);
    }

    let now = T0;
    const store = new health.ModelCredentialHealthStore(
      health.modelCredentialHealthRoot(config.session.dataDir), () => now,
    );
    store.resolveToolLogin(APP, ALICE, 'bytedcli');
    store.resolveToolLogin(APP, ALICE, 'lark-cli');
    vi.spyOn(credentialRecovery, 'modelCredentialHealthStore').mockReturnValue(store);

    // `/logout all` ran before this app's open_id was mapped to the union.
    epoch.bumpCliAuthEpoch(UNION);

    legacy.revokeLegacyCredentialsBeforePersonRecord(APP, ALICE, UNION);

    expect(store.hadToolLogin(APP, ALICE, 'bytedcli')).toBe(false);
    expect(store.hadToolLogin(APP, ALICE, 'lark-cli')).toBe(false);

    const notify = vi.fn(async () => 'msg');
    const caller = {
      senderType: 'user', source: 'ordinary', requestLarkAppId: APP, requestUserOpenId: ALICE,
    };
    const ds = {
      larkAppId: APP, chatId: 'oc_late', workerGeneration: 1,
      initConfig: { turnId: 't', trustedCaller: caller },
      activeInteractiveTurn: { turnId: 't', caller }, currentTurnId: 't',
      session: { status: 'active' },
    } as any;
    const botConfig = { triggerUserAuth: {
      enabled: true, tools: ['bytedcli', 'lark-cli'],
      capabilities: ['bytecloud', 'lark-user'],
      credentialSource: { bytecloud: 'local', 'lark-user': 'local' },
    } } as any;
    const status = () => ({
      coverage: 'local-stores' as const,
      tools: {
        bytedcli: { state: 'needs-login' as const, basis: 'provider-probe' as const },
        'lark-cli': { state: 'needs-login' as const, basis: 'file-present' as const },
        'user-token': { state: 'unknown' as const, basis: 'expiry-check' as const },
      },
    });
    const run = () => preflightRequesterAuth(ds, {
      config: botConfig, query: async () => status(), notify, now: () => now,
    });

    await run();
    expect(notify).not.toHaveBeenCalled();
    // Past the 4h repeat window, the withdrawn login must stay silent.
    now += 4 * 60 * 60_000 + 60_000;
    await run();
    expect(notify).not.toHaveBeenCalled();
  });
});
