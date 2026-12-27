import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytedcliSpawnArgs } from './helpers/bytedcli-spawn-args.js';

const pending: Array<{ op: string; finish: () => void }> = [];
let hold: string | undefined;
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  spawn: vi.fn((_c: string, args: string[]) => {
    const op = bytedcliSpawnArgs(args).join(' ');
    const child = new EventEmitter() as any;
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
    const finish = () => {
      child.stdout.emit('data', '{"ok":true,"status":"success","data":{"authenticated":true}}\n');
      child.emit('close', 0);
    };
    if (hold && op.includes(hold)) pending.push({ op, finish }); else setImmediate(finish);
    return child;
  }),
}));
let homeDir = '';
vi.mock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), homedir: () => homeDir }));
vi.mock('../src/core/capability-authorization.js', () => ({ clearAuthorizationNoticesForUser: () => {} }));

const APP = 'cli_revokeapp0001'; const ALICE = 'ou_aliceauth000000000001';
const T0 = Date.now();
beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'botmux-login-notice-'));
  vi.stubEnv('SESSION_DATA_DIR', join(homeDir, '.botmux', 'data'));
  vi.resetModules(); pending.length = 0; hold = undefined;
  mkdirSync(join(homeDir, '.botmux', 'data', 'bytedcli-home', ALICE), { recursive: true });
  writeFileSync(join(homeDir, '.botmux', 'data', 'bytedcli-home', ALICE, 'x'), '1');
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(homeDir, { recursive: true, force: true }); });

async function setup(tool: 'bytedcli' | 'lark-cli' = 'bytedcli') {
  const capability = tool === 'bytedcli' ? 'bytecloud' : 'lark-user';
  const reg = await import('../src/bot-registry.js');
  vi.spyOn(reg, 'getBotBrand').mockReturnValue('feishu');
  const { preflightRequesterAuth } = await import('../src/core/requester-auth-preflight.js');
  const { revokeTriggerUserAuth } = await import('../src/services/revoke-trigger-user-auth.js');
  const { modelCredentialHealthStore } = await import('../src/core/credential-recovery.js');
  const { config } = await import('../src/config.js');
  const notify = vi.fn(async () => 'msg');
  const turn = (at: number) => {
    const c = { senderType: 'user', source: 'ordinary', requestLarkAppId: APP, requestUserOpenId: ALICE };
    const ds = { larkAppId: APP, chatId: 'oc', workerGeneration: 1, initConfig: { turnId: 't', trustedCaller: c },
      activeInteractiveTurn: { turnId: 't', caller: c }, currentTurnId: 't', session: { status: 'active' } } as any;
    return preflightRequesterAuth(ds, { notify: notify as any, now: () => T0 + at, config: { triggerUserAuth: { enabled: true,
      tools: [tool], capabilities: [capability], credentialSource: { [capability]: 'local' } } } as any });
  };
  const logout = () => revokeTriggerUserAuth({ openId: ALICE, appId: APP, brand: 'feishu', sessionDataDir: config.session.dataDir });
  const had = () => modelCredentialHealthStore().hadToolLogin(APP, ALICE, tool);
  return { turn, logout, notify, had };
}
const waitPending = () => vi.waitFor(() => { if (!pending.length) throw new Error('none'); });

describe('login notice around /logout', () => {
  it('is not sent once the logout finished', async () => {
    const f = await setup();
    await f.turn(0); expect(f.had()).toBe(true);
    await f.logout(); expect(f.had()).toBe(false);
    await f.turn(120_000); expect(f.notify).toHaveBeenCalledTimes(0);
  });

  it('is not sent for a turn while remote logout is still running', async () => {
    const f = await setup();
    await f.turn(0); hold = 'auth logout';
    const l = f.logout(); await waitPending();
    await f.turn(120_000);
    pending.shift()!.finish(); await l;
    expect(f.notify).toHaveBeenCalledTimes(0);
  });

  it('is not sent after a status query that straddles the logout', async () => {
    const f = await setup();
    hold = 'auth status';
    const p = f.turn(0); await waitPending();
    await f.logout();
    pending.shift()!.finish(); await p; hold = undefined;
    expect(f.had()).toBe(false);
    await f.turn(120_000);
    expect(f.notify).toHaveBeenCalledTimes(0);
  });

  it('is not sent when a /login token outlives the start of the logout', async () => {
    const f = await setup('lark-cli');
    writeFileSync(join(homeDir, '.botmux', 'data', `user-token-${APP}-${ALICE}.json`), JSON.stringify({
      access_token: 'x', refresh_token: 'y', token_type: 'Bearer', scope: 'offline_access', appId: APP, brand: 'feishu', openId: ALICE,
      expires_at: new Date(T0 + 3_600_000).toISOString(), refresh_expires_at: new Date(T0 + 86_400_000).toISOString(),
    }));
    await f.turn(0);
    expect(f.had()).toBe(true);
    hold = 'auth logout';
    const logout = f.logout();
    await waitPending();
    expect(f.had()).toBe(false);
    await f.turn(120_000);
    expect(f.had()).toBe(true);
    pending.shift()!.finish();
    hold = undefined;
    await logout;
    expect(f.had()).toBe(false);
    await f.turn(240_000);
    expect(f.notify).toHaveBeenCalledTimes(0);
  });
});
