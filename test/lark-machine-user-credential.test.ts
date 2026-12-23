import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveMachineLarkUserCredential } from '../src/services/lark-machine-user-credential.js';
import { machineLarkFixture } from './helpers/lark-machine-fixture.js';

describe.skipIf(process.platform !== 'linux')('host machine user credential resolution', () => {
  let root: string, fixture: ReturnType<typeof machineLarkFixture>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-29T00:00:00Z'));
    root = mkdtempSync(join(tmpdir(), 'machine-lark-')); fixture = machineLarkFixture(root);
    vi.stubEnv('LARKSUITE_CLI_CONFIG_DIR', fixture.configDir); vi.stubEnv('LARKSUITE_CLI_DATA_DIR', fixture.dataDir);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  it('refreshes an expiring login through the native CLI, never returning refresh material', async () => {
    fixture.token.expiresAt = Date.now() - 1; fixture.writeToken();
    const verify = vi.fn(async () => {
      fixture.token.accessToken = 'fresh-machine-token'; fixture.token.expiresAt = Date.now() + 3_600_000; fixture.writeToken();
    });
    const result = await resolveMachineLarkUserCredential({ verify });
    expect(result.credential).toBe('fresh-machine-token'); expect(verify).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain('machine-refresh-fixture');
  });
  it('refuses a profile edit while native refresh is pending', async () => {
    fixture.token.expiresAt = Date.now() - 1; fixture.writeToken();
    await expect(resolveMachineLarkUserCredential({ verify: async () => {
      fixture.token.expiresAt = Date.now() + 3_600_000; fixture.writeToken();
      fixture.config.currentApp = 'decoy'; fixture.writeConfig();
    } })).rejects.toMatchObject({ code: 'lark_machine_user_login_changed' });
  });
  it('refuses a login removed while refresh is pending', async () => {
    fixture.token.expiresAt = Date.now() - 1; fixture.writeToken();
    await expect(resolveMachineLarkUserCredential({ verify: async () => { rmSync(fixture.tokenPath); } }))
      .rejects.toMatchObject({ code: 'lark_machine_user_login_required' });
  });
  it('does not revive a legacy token underneath a corrupt v2 token', async () => {
    writeFileSync(join(fixture.store, 'uat_v2_cli_machine1234_ou_machine1234.enc'), 'corrupt');
    await expect(resolveMachineLarkUserCredential()).rejects.toMatchObject({ code: 'lark_machine_user_config_unavailable' });
  });
  it.each([{ appId: 'cli_wrong1234' }, { userOpenId: 'ou_wrong1234' }])('refuses a mismatched encrypted account %j', async mismatch => {
    Object.assign(fixture.token, mismatch); fixture.writeToken();
    await expect(resolveMachineLarkUserCredential()).rejects.toMatchObject({ code: 'lark_machine_user_config_unavailable' });
  });
  it('never downgrades a DPoP token to Bearer', async () => {
    Object.assign(fixture.token, { tokenType: 'DPoP' }); fixture.writeToken();
    await expect(resolveMachineLarkUserCredential()).rejects.toMatchObject({ code: 'lark_machine_user_token_type_unsupported' });
  });
  it('does not bypass a native command policy', async () => {
    writeFileSync(join(fixture.configDir, 'policy.yml'), 'rules: []');
    await expect(resolveMachineLarkUserCredential()).rejects.toMatchObject({ code: 'lark_machine_user_policy_unavailable' });
  });
  it('keeps ciphertext and machine app material unchanged for a fresh login', async () => {
    const before = readFileSync(fixture.tokenPath);
    const result = await resolveMachineLarkUserCredential();
    expect(result.appId).toBe('cli_machine1234'); expect(result.credential).toBe('machine-access-fixture');
    expect(readFileSync(fixture.tokenPath)).toEqual(before);
  });
});
