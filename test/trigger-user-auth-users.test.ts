import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listTriggerUserAuthUsers } from '../src/services/trigger-user-auth-users.js';
import { recordPerson } from '../src/services/person-directory.js';
import { BYTEDCLI_HOME_ROOT } from '../src/services/bytedcli-home.js';
import { __setLarkCliHomeRootForTest } from '../src/services/lark-cli-auth.js';
import { bumpCliAuthEpoch } from '../src/services/cli-auth-epoch.js';

const APP = 'cli_auth_inventory';
const A = 'ou_inventory_alice';
const B = 'ou_inventory_bob';
const OTHER = 'ou_inventory_other';
const LEGACY = 'ou_inventory_legacy';
let larkRoot: string;

function plant() {
  larkRoot = mkdtempSync(join(tmpdir(), 'auth-users-lark-'));
  __setLarkCliHomeRootForTest(larkRoot);
  for (const id of [A, B, OTHER, LEGACY]) mkdirSync(join(BYTEDCLI_HOME_ROOT, id), { recursive: true });
  mkdirSync(join(larkRoot, A));
  mkdirSync(join(larkRoot, 'app-bootstrap'));
  symlinkSync(join(larkRoot, A), join(larkRoot, 'ou_inventory_symlink'));
  recordPerson(APP, A, 'on_inventory_alice');
  recordPerson(APP, B, 'on_inventory_bob');
  recordPerson('cli_another_app', OTHER, 'on_inventory_other');
  writeFileSync(join(homedir(), '.botmux', 'data', `user-token-${APP}-${A}.json`), JSON.stringify({
    appId: APP, brand: 'feishu', openId: A, userName: 'Alice', access_token: 'never-return-this-token',
    refresh_token: 'never-return-this-refresh', expires_at: '2099-01-01', refresh_expires_at: '2099-06-01',
  }));
}

afterEach(() => {
  __setLarkCliHomeRootForTest(null);
  if (larkRoot) rmSync(larkRoot, { recursive: true, force: true });
  for (const id of [A, B, OTHER, LEGACY]) rmSync(join(BYTEDCLI_HOME_ROOT, id), { recursive: true, force: true });
  rmSync(join(homedir(), '.botmux', 'data', `user-token-${APP}-${A}.json`), { force: true });
});

const status = (openId: string, bytedcli: 'authorized' | 'needs-login' | 'unknown') => ({
  openId, coverage: 'local-stores' as const,
  tools: {
    bytedcli: { state: bytedcli, basis: 'provider-probe' as const },
    'lark-cli': { state: openId === A ? 'authorized' as const : 'needs-login' as const, basis: 'file-present' as const },
    'user-token': { state: openId === A ? 'authorized' as const : 'needs-login' as const, basis: 'expiry-check' as const },
  },
});

describe('local trigger-user authorization inventory', () => {
  it('deduplicates stores, separates provider states, and excludes another app’s known identities', async () => {
    plant();
    const result = await listTriggerUserAuthUsers({ appId: APP, brand: 'feishu' }, {
      queryStatus: async ({ openId }) => status(openId, openId === A ? 'authorized' : openId === B ? 'unknown' : 'needs-login'),
    });
    expect(result.users.map(user => user.openId)).toEqual([A, B, LEGACY]);
    expect(result.users.find(user => user.openId === A)).toMatchObject({ userName: 'Alice', association: 'bot' });
    expect(result.users.find(user => user.openId === LEGACY)?.association).toBe('unattributed');
    expect(result.summary).toMatchObject({ total: 3, bytedcliAuthorized: 1, bytedcliUnknown: 1, larkAuthorized: 1, unattributed: 1 });
    expect(JSON.stringify(result)).not.toContain('never-return');
  });

  it('does not advertise an authorization that was revoked while its provider probe was running', async () => {
    plant();
    const result = await listTriggerUserAuthUsers({ appId: APP, brand: 'feishu' }, {
      queryStatus: async ({ openId }) => {
        if (openId === A) bumpCliAuthEpoch(A);
        return status(openId, 'authorized');
      },
    });
    expect(result.users.find(user => user.openId === A)?.tools.bytedcli.state).toBe('unknown');
    expect(result.summary.bytedcliAuthorized).toBe(2);
  });

  it('rechecks completed rows when another person’s slow probe overlaps a revoke', async () => {
    plant();
    const result = await listTriggerUserAuthUsers({ appId: APP, brand: 'feishu' }, {
      queryStatus: async ({ openId }) => {
        if (openId === B) {
          await new Promise(resolve => setTimeout(resolve, 0));
          bumpCliAuthEpoch(A);
        }
        return status(openId, 'authorized');
      },
    });
    expect(result.users.find(user => user.openId === A)?.tools.bytedcli.state).toBe('unknown');
    expect(result.summary.bytedcliAuthorized).toBe(2);
  });

  it('bounds provider work across overlapping roster refreshes', async () => {
    plant();
    let active = 0, peak = 0;
    const queryStatus = async ({ openId }: { openId: string }) => {
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--; return status(openId, 'authorized');
    };
    await Promise.all(Array.from({ length: 3 }, () => listTriggerUserAuthUsers({ appId: APP, brand: 'feishu' }, { queryStatus })));
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('stops a cancelled inventory before scheduling more provider work', async () => {
    plant();
    const controller = new AbortController();
    const running = listTriggerUserAuthUsers({ appId: APP, brand: 'feishu', signal: controller.signal }, {
      queryStatus: async ({ openId }) => { controller.abort(); return status(openId, 'authorized'); },
    });
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('removes a person newly attributed to another app while the provider was running', async () => {
    plant();
    const result = await listTriggerUserAuthUsers({ appId: APP, brand: 'feishu', knownOpenIds: [LEGACY] }, {
      queryStatus: async ({ openId }) => {
        if (openId === LEGACY) recordPerson('cli_foreign', LEGACY, 'on_foreign_legacy');
        return status(openId, 'authorized');
      },
    });
    expect(result.users.map(user => user.openId)).toEqual([A, B]);
    expect(result.summary.total).toBe(2);
  });
});
