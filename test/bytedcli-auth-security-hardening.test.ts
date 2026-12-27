/**
 * Behavioral security hardening tests for per-person `bytedcli` authorization.
 *
 * Covers:
 *  1. Concurrent dedup revocation fencing & cross-epoch coalescing isolation
 *  2. Regional JWT cache isolation when login fingerprint is absent
 *  3. Login challenge anti-replay, symlink safety, and private HOME permissions
 *  4. Provider error redaction hardening & subprocess pipe error/bounds safety
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { bytedcliSpawnArgs } from './helpers/bytedcli-spawn-args.js';

interface SpawnReply {
  code: number;
  stdout?: string;
  stderr?: string;
  onEmit?: () => void;
  delayMs?: number;
  custom?: (args: string[], home: string | undefined) => unknown;
}

const statuses = new Map<string, SpawnReply>();
const calls: Array<{ args: string[]; home: string | undefined }> = [];
const statusCalls: Array<{ home: string | undefined }> = [];
let replies: SpawnReply[] = [];
let spawnOverride: ((args: string[], home: string | undefined) => unknown) | null = null;

function createDefaultChild(reply: SpawnReply) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { destroy: ReturnType<typeof vi.fn> };
    stderr: EventEmitter & { destroy: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  child.kill = vi.fn();

  const emit = () => {
    if (reply.stdout) child.stdout.emit('data', reply.stdout);
    if (reply.stderr) child.stderr.emit('data', reply.stderr);
    child.emit('close', reply.code);
    reply.onEmit?.();
  };

  if (reply.delayMs && reply.delayMs > 0) {
    setTimeout(emit, reply.delayMs);
  } else {
    setImmediate(emit);
  }
  return child;
}

vi.mock('node:child_process', () => ({
  spawn: vi.fn((_cmd: string, args: string[], opts: { env?: Record<string, string> }) => {
    const actualArgs = bytedcliSpawnArgs(args);
    const home = opts?.env?.HOME;
    if (spawnOverride) return spawnOverride(actualArgs, home);
    const isStatus = actualArgs[0] === 'auth' && actualArgs[1] === 'status';
    if (isStatus) statusCalls.push({ home });
    else calls.push({ args: actualArgs, home });
    const reply = isStatus
      ? (statuses.get(home ?? '') ?? { code: 0, stdout: envelope({ authenticated: false }) })
      : (replies.shift() ?? { code: 0, stdout: '' });
    if (reply.custom) return reply.custom(actualArgs, home);
    return createDefaultChild(reply);
  }),
}));

let rootHome: string;
vi.mock('node:os', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:os')>();
  return { ...orig, homedir: () => rootHome, default: { ...orig, homedir: () => rootHome } };
});

const ALICE = 'ou_sec_alice';
const BOB = 'ou_sec_bob';

function envelope(data: unknown, status = 'success') {
  return `${JSON.stringify({ status, data, error: null })}\n`;
}

function errorEnvelope(code: string, message: string) {
  return `${JSON.stringify({ status: 'error', data: null, error: { code, message } })}\n`;
}

function makeJwt(region: string, expInSec: number, tag = ''): string {
  return [
    Buffer.from('{"alg":"none"}').toString('base64url'),
    Buffer.from(JSON.stringify({ region, exp: Math.floor(Date.now() / 1000) + expInSec, tag })).toString('base64url'),
    'sig',
  ].join('.');
}

function scheduleMicrotasks(count: number, fn: () => void): void {
  if (count <= 0) {
    fn();
    return;
  }
  queueMicrotask(() => scheduleMicrotasks(count - 1, fn));
}

async function fresh() {
  vi.resetModules();
  const auth = await import('../src/services/bytedcli-auth.js');
  const epochs = await import('../src/services/cli-auth-epoch.js');
  return { auth, epochs };
}

function authorizeIdentified(
  auth: Awaited<ReturnType<typeof fresh>>['auth'],
  openId: string,
  username = openId,
  refresh = '2030-01-30T00:00:00Z',
): void {
  const dir = auth.bytedcliHomeFor(openId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  statuses.set(dir, {
    code: 0,
    stdout: envelope({
      authenticated: true,
      auth_as: 'user',
      bytecloud_auth: {
        site: 'cn',
        status: 'ready',
        authType: 'user',
        authSource: 'login',
        expiresAt: '2030-01-01T02:00:00Z',
        refreshTokenExpiresAt: refresh,
        identity: { username, email: `${username}@example.test` },
      },
    }),
  });
}

function authorizeAnonymous(
  auth: Awaited<ReturnType<typeof fresh>>['auth'],
  openId: string,
): void {
  const dir = auth.bytedcliHomeFor(openId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  statuses.set(dir, {
    code: 0,
    stdout: envelope({ authenticated: true, bytecloud_auth: { authType: 'user' } }),
  });
}

beforeEach(() => {
  rootHome = mkdtempSync(join(tmpdir(), 'botmux-bytedcli-sec-'));
  statuses.clear();
  calls.length = 0;
  statusCalls.length = 0;
  replies = [];
  spawnOverride = null;
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(rootHome, { recursive: true, force: true });
});

describe('1. concurrent dedup revocation fencing & cross-epoch isolation', () => {
  it.each(['local-clear', 'durable-bump-only'] as const)(
    'mintBytedcliJwts fences both primary and coalesced callers on microtask revocation (%s)',
    async mode => {
      const { auth, epochs } = await fresh();
      let sawRevokedFence = false;
      let sawCompletedBeforeRevoke = false;

      for (let ticks = 0; ticks <= 10; ticks++) {
        const user = `ou_mint_race_${mode.replace(/-/g, '_')}_${ticks}`;
        authorizeIdentified(auth, user);
        const cloud = makeJwt('cn', 7200, `c-${ticks}`);
        const code = makeJwt('', 7200, `k-${ticks}`);
        const i18n = makeJwt('i18n', 7200, `r-${ticks}`);
        const triggerRevoke = () => {
          epochs.bumpCliAuthEpoch(user);
          if (mode === 'local-clear') auth.clearBytedcliAuth(user);
        };
        replies = [
          { code: 0, stdout: `${cloud}\n` },
          { code: 0, stdout: `${code}\n` },
          { code: 0, stdout: `${i18n}\n` },
          { code: 1, stderr: 'Not authenticated' },
          {
            code: 1,
            stderr: 'Not authenticated',
            onEmit: () => scheduleMicrotasks(ticks, triggerRevoke),
          },
        ];

        const p1 = auth.mintBytedcliJwts(user);
        const p2 = auth.mintBytedcliJwts(user);
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r2).toEqual(r1);
        if (r1 === null) sawRevokedFence = true;
        else sawCompletedBeforeRevoke = true;
      }

      expect(sawRevokedFence).toBe(true);
      expect(sawCompletedBeforeRevoke).toBe(true);
    },
  );

  it.each(['local-clear', 'durable-bump-only'] as const)(
    'renewBytedcliJwts fences both primary and coalesced callers on microtask revocation (%s)',
    async mode => {
      const { auth, epochs } = await fresh();
      let sawRevokedFence = false;
      let sawCompletedBeforeRevoke = false;

      for (let ticks = 0; ticks <= 10; ticks++) {
        const user = `ou_renew_race_${mode.replace(/-/g, '_')}_${ticks}`;
        authorizeIdentified(auth, user);
        const cloud = makeJwt('cn', 7200, `c-${ticks}`);
        const code = makeJwt('', 7200, `k-${ticks}`);
        const triggerRevoke = () => {
          epochs.bumpCliAuthEpoch(user);
          if (mode === 'local-clear') auth.clearBytedcliAuth(user);
        };
        replies = [
          { code: 0, stdout: `${cloud}\n` },
          { code: 0, stdout: `${code}\n` },
          { code: 1, stderr: 'Not authenticated' },
          { code: 1, stderr: 'Not authenticated' },
          {
            code: 1,
            stderr: 'Not authenticated',
            onEmit: () => scheduleMicrotasks(ticks, triggerRevoke),
          },
        ];

        const p1 = auth.renewBytedcliJwts(user);
        const p2 = auth.renewBytedcliJwts(user);
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r2).toEqual(r1);
        if (r1 === null) sawRevokedFence = true;
        else sawCompletedBeforeRevoke = true;
      }

      expect(sawRevokedFence).toBe(true);
      expect(sawCompletedBeforeRevoke).toBe(true);
    },
  );

  it('startBytedcliLogin fences both primary and coalesced callers on microtask revocation', async () => {
    const { auth, epochs } = await fresh();
    let sawRevokedFence = false;
    let sawCompletedBeforeRevoke = false;

    for (let ticks = 0; ticks <= 10; ticks++) {
      const user = `ou_begin_race_${ticks}`;
      replies = [{
        code: 0,
        stdout: envelope({
          verification_uri_complete: `https://sso.example.test/login?n=${ticks}`,
          complete_token: `tok-${ticks}`,
        }),
        onEmit: () => scheduleMicrotasks(ticks, () => {
          epochs.bumpCliAuthEpoch(user);
          auth.clearBytedcliAuth(user);
        }),
      }];

      const p1 = auth.startBytedcliLogin(user);
      const p2 = auth.startBytedcliLogin(user);
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r2).toEqual(r1);
      if (r1.state === 'failed') {
        sawRevokedFence = true;
        expect(r1).toEqual({ state: 'failed', detail: 'Login attempt was replaced or revoked.' });
      } else {
        sawCompletedBeforeRevoke = true;
      }
    }

    expect(sawRevokedFence).toBe(true);
    expect(sawCompletedBeforeRevoke).toBe(true);
  });

  it.each(['mint', 'renew'] as const)(
    'does not coalesce a new durable-epoch %s request onto an in-flight stale-epoch task',
    async mode => {
      const { auth, epochs } = await fresh();
      authorizeIdentified(auth, ALICE);

      let releaseOldCloud!: () => void;
      const oldCloudGate = new Promise<void>(resolve => { releaseOldCloud = resolve; });
      let oldCloudStarted!: () => void;
      const oldCloudRunning = new Promise<void>(resolve => { oldCloudStarted = resolve; });

      const oldCloud = makeJwt('cn', 7200, 'old-epoch');
      const freshCloud = makeJwt('cn', 7200, 'new-epoch');
      const freshCode = makeJwt('', 7200, 'new-code');

      replies = [
        {
          code: 0,
          custom: () => {
            oldCloudStarted();
            const child = Object.assign(new EventEmitter(), {
              stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
              stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
              kill: vi.fn(),
            });
            void oldCloudGate.then(() => setImmediate(() => {
              child.stdout.emit('data', `${oldCloud}\n`);
              child.emit('close', 0);
            }));
            return child;
          },
        },
        // New epoch run after another daemon revoked & stamped HOME:
        { code: 0, stdout: `${freshCloud}\n` },
        { code: 0, stdout: `${freshCode}\n` },
        { code: 1, stderr: 'Not authenticated' },
        { code: 1, stderr: 'Not authenticated' },
        { code: 1, stderr: 'Not authenticated' },
      ];

      const staleCall = mode === 'mint' ? auth.mintBytedcliJwts(ALICE) : auth.renewBytedcliJwts(ALICE);
      await oldCloudRunning;

      // Another daemon revokes and completes a fresh login without calling local clearBytedcliAuth.
      epochs.bumpCliAuthEpoch(ALICE);
      epochs.stampCliAuthEpoch(ALICE, auth.bytedcliHomeFor(ALICE));

      const freshCall = mode === 'mint' ? auth.mintBytedcliJwts(ALICE) : auth.renewBytedcliJwts(ALICE);
      releaseOldCloud();

      expect(await staleCall).toBeNull();
      expect(await freshCall).toEqual({ cloudJwt: freshCloud, codeJwt: freshCode });
    },
  );

  it('renewJwts aborts before --force-refresh when durableEpoch bumps during readLoginState and clears stale regional caches', async () => {
    const { auth, epochs } = await fresh();
    authorizeIdentified(auth, ALICE);

    // Populate regionalJwtCache first.
    const oldI18n = makeJwt('i18n', 7200, 'old-i18n');
    replies = [
      { code: 0, stdout: `${makeJwt('cn', 7200, 'c1')}\n` },
      { code: 0, stdout: `${makeJwt('', 7200, 'k1')}\n` },
      { code: 0, stdout: `${oldI18n}\n` },
      { code: 1, stderr: 'Not authenticated' },
      { code: 1, stderr: 'Not authenticated' },
    ];
    expect((await auth.mintBytedcliJwts(ALICE))?.regionalCloudJwts).toEqual({ i18n: oldI18n });

    // Trigger a renew that fails early on --force-refresh: stale regional cache must be evicted.
    calls.length = 0;
    replies = [{ code: 1, stderr: 'transient refresh error' }];
    expect(await auth.renewBytedcliJwts(ALICE)).toBeNull();

    // Next turn must NOT reuse the evicted oldI18n regional JWT.
    const nextI18n = makeJwt('i18n', 7200, 're-minted-after-failed-renew');
    calls.length = 0;
    replies = [
      { code: 0, stdout: `${makeJwt('cn', 7200, 'c2')}\n` },
      { code: 0, stdout: `${makeJwt('', 7200, 'k2')}\n` },
      { code: 0, stdout: `${nextI18n}\n` },
      { code: 1, stderr: 'Not authenticated' },
      { code: 1, stderr: 'Not authenticated' },
    ];
    expect((await auth.mintBytedcliJwts(ALICE))?.regionalCloudJwts).toEqual({ i18n: nextI18n });

    // Now test durableEpoch bump during renew's readLoginState: must abort before --force-refresh.
    calls.length = 0;
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>(resolve => { releaseStatus = resolve; });
    let statusStarted!: () => void;
    const statusRunning = new Promise<void>(resolve => { statusStarted = resolve; });

    statuses.set(auth.bytedcliHomeFor(ALICE), {
      code: 0,
      custom: () => {
        statusStarted();
        const child = Object.assign(new EventEmitter(), {
          stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
          stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
          kill: vi.fn(),
        });
        void statusGate.then(() => setImmediate(() => {
          child.stdout.emit('data', envelope({
            authenticated: true,
            auth_as: 'user',
            bytecloud_auth: { authType: 'user', expiresAt: '2030-01-01T02:00:00Z', identity: { username: ALICE } },
          }));
          child.emit('close', 0);
        }));
        return child;
      },
    });

    const pendingRenew = auth.renewBytedcliJwts(ALICE);
    await statusRunning;
    epochs.bumpCliAuthEpoch(ALICE);
    releaseStatus();

    expect(await pendingRenew).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('2. regional JWT cache isolation without fingerprint', () => {
  it('never caches or reuses regional JWTs when auth status yields no login fingerprint', async () => {
    const { auth } = await fresh();
    authorizeAnonymous(auth, ALICE);

    const accountARegional = makeJwt('i18n', 7200, 'account-A');
    const accountBRegional = makeJwt('i18n', 7200, 'account-B');

    replies = [
      { code: 0, stdout: `${makeJwt('cn', 7200, 'cloud-A')}\n` },
      { code: 0, stdout: `${makeJwt('', 7200, 'code-A')}\n` },
      { code: 0, stdout: `${accountARegional}\n` },
      { code: 1 },
      { code: 1 },
    ];
    expect((await auth.mintBytedcliJwts(ALICE))?.regionalCloudJwts).toEqual({ i18n: accountARegional });

    // Same HOME switched to account B while status still omits identity/expiry (fingerprint === undefined).
    calls.length = 0;
    replies = [
      { code: 0, stdout: `${makeJwt('cn', 7200, 'cloud-B')}\n` },
      { code: 0, stdout: `${makeJwt('', 7200, 'code-B')}\n` },
      { code: 0, stdout: `${accountBRegional}\n` },
      { code: 1 },
      { code: 1 },
    ];
    expect((await auth.mintBytedcliJwts(ALICE))?.regionalCloudJwts).toEqual({ i18n: accountBRegional });
    expect(calls.some(c => c.args[0] === '--site' && c.args[1] === 'i18n-tt')).toBe(true);
  });

  it('does not cache regional JWTs with non-finite exp and isolates regional cache across in-process epochs', async () => {
    const { auth } = await fresh();
    authorizeIdentified(auth, ALICE);

    const infiniteExpJwt = [
      Buffer.from('{"alg":"none"}').toString('base64url'),
      Buffer.from(JSON.stringify({ region: 'i18n', exp: null })).toString('base64url'),
      'sig',
    ].join('.');
    const validI18n = makeJwt('i18n', 7200, 'fresh');

    replies = [
      { code: 0, stdout: `${makeJwt('cn', 7200, 'c1')}\n` },
      { code: 0, stdout: `${makeJwt('', 7200, 'k1')}\n` },
      { code: 0, stdout: `${infiniteExpJwt}\n` },
      { code: 1, stderr: 'Not authenticated' },
      { code: 1, stderr: 'Not authenticated' },
    ];
    expect((await auth.mintBytedcliJwts(ALICE))?.regionalCloudJwts).toEqual({ i18n: infiniteExpJwt });

    calls.length = 0;
    replies = [{ code: 0, stdout: `${validI18n}\n` }];
    expect((await auth.mintBytedcliJwts(ALICE))?.regionalCloudJwts).toEqual({ i18n: validI18n });
    expect(calls.map(c => c.args)).toEqual([['--site', 'i18n-tt', 'auth', 'get-bytecloud-jwt-token']]);
  });
});

describe('3. challenge anti-replay, symlink safety, and HOME directory permissions', () => {
  it('blocks revoked leftover challenge from pendingBytedcliChallenge, mintBytedcliJwts, and completeBytedcliLogin', async () => {
    const { auth, epochs } = await fresh();
    replies = [{
      code: 0,
      stdout: envelope({ verification_uri_complete: 'https://sso.example.test/auth', complete_token: 'tok-revoked' }),
    }];
    expect((await auth.beginBytedcliLogin(ALICE))?.completeToken).toBe('tok-revoked');
    expect(auth.pendingBytedcliChallenge(ALICE)).toBe('tok-revoked');

    // Revoke by bumping durable epoch while leaving the old HOME and challenge file intact.
    epochs.bumpCliAuthEpoch(ALICE);
    calls.length = 0;

    expect(auth.pendingBytedcliChallenge(ALICE)).toBeNull();
    expect(await auth.mintBytedcliJwts(ALICE)).toBeNull();
    expect(await auth.completeBytedcliLogin(ALICE, 'tok-revoked')).toEqual({
      state: 'failed',
      detail: 'Login attempt was replaced or revoked.',
    });
    expect(calls).toEqual([]);
  });

  it('rejects direct completeBytedcliLogin replay at epoch > 0 after HOME deletion without recreating HOME', async () => {
    const { auth, epochs } = await fresh();
    epochs.bumpCliAuthEpoch(ALICE);
    auth.clearBytedcliAuth(ALICE);
    calls.length = 0;

    expect(await auth.completeBytedcliLogin(ALICE, 'stale-token')).toEqual({
      state: 'failed',
      detail: 'Login attempt was replaced or revoked.',
    });
    expect(existsSync(auth.bytedcliHomeFor(ALICE))).toBe(false);
    expect(calls).toEqual([]);
  });

  it('rejects a legacy challenge file without durableEpoch field once the HOME epoch is revoked', async () => {
    const { auth, epochs } = await fresh();
    const dir = auth.bytedcliHomeFor(ALICE);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, '.botmux-login-challenge'),
      JSON.stringify({ token: 'legacy-tok', authUrl: 'https://sso.example.test/legacy', createdAt: Date.now() }),
    );
    expect(auth.pendingBytedcliChallenge(ALICE)).toBe('legacy-tok');

    epochs.bumpCliAuthEpoch(ALICE);
    expect(auth.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  it('rejects a legacy challenge without durableEpoch in a stamped nonzero-epoch HOME', async () => {
    const { auth, epochs } = await fresh();
    epochs.bumpCliAuthEpoch(ALICE);
    const dir = auth.bytedcliHomeFor(ALICE);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    epochs.stampCliAuthEpoch(ALICE, dir);
    writeFileSync(
      join(dir, '.botmux-login-challenge'),
      JSON.stringify({ token: 'legacy-tok', authUrl: 'https://sso.example.test/legacy', createdAt: Date.now() }),
    );
    expect(auth.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  it('rejects an old-epoch completion after a replacement HOME has no pending challenge', async () => {
    const { auth, epochs } = await fresh();
    replies = [{
      code: 0,
      stdout: envelope({ verification_uri_complete: 'https://sso.example.test/old', complete_token: 'old-epoch-tok' }),
    }];
    expect((await auth.beginBytedcliLogin(ALICE))?.completeToken).toBe('old-epoch-tok');

    epochs.bumpCliAuthEpoch(ALICE);
    auth.clearBytedcliAuth(ALICE);
    const dir = auth.bytedcliHomeFor(ALICE);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    epochs.stampCliAuthEpoch(ALICE, dir);
    authorizeIdentified(auth, ALICE);
    calls.length = 0;
    replies = [{ code: 0, stdout: envelope({ login_status: 'success' }) }];

    expect(await auth.completeBytedcliLogin(ALICE, 'old-epoch-tok')).toEqual({
      state: 'failed',
      detail: 'Login attempt was replaced or revoked.',
    });
    expect(calls).toEqual([]);
  });

  it('coalesces simultaneous same-token completions at a nonzero epoch', async () => {
    const { auth, epochs } = await fresh();
    epochs.bumpCliAuthEpoch(ALICE);
    const dir = auth.bytedcliHomeFor(ALICE);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    epochs.stampCliAuthEpoch(ALICE, dir);
    writeFileSync(join(dir, '.botmux-login-challenge'), JSON.stringify({
      token: 'shared-token', authUrl: 'https://sso.example.test/shared', createdAt: Date.now(), durableEpoch: 1,
    }));
    authorizeIdentified(auth, ALICE);
    replies = [{ code: 0, stdout: envelope({ login_status: 'success' }) }];

    const [first, second] = await Promise.all([
      auth.completeBytedcliLogin(ALICE, 'shared-token'),
      auth.completeBytedcliLogin(ALICE, 'shared-token'),
    ]);
    expect(first).toEqual({ state: 'authorized' });
    expect(second).toEqual({ state: 'authorized' });
    expect(calls.filter(call => call.args.includes('--complete'))).toHaveLength(1);
  });

  it.each(['local-clear', 'durable-bump-only'] as const)(
    'fences coalesced completion callers on microtask revocation (%s)',
    async mode => {
      const { auth, epochs } = await fresh();
      let sawRevokedFence = false;
      let sawCompletedBeforeRevoke = false;
      for (let ticks = 0; ticks <= 10; ticks++) {
        const user = `ou_complete_race_${mode.replace(/-/g, '_')}_${ticks}`;
        epochs.bumpCliAuthEpoch(user);
        const dir = auth.bytedcliHomeFor(user);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        epochs.stampCliAuthEpoch(user, dir);
        writeFileSync(join(dir, '.botmux-login-challenge'), JSON.stringify({
          token: 'shared-token', authUrl: 'https://sso.example.test/shared', createdAt: Date.now(), durableEpoch: 1,
        }));
        authorizeIdentified(auth, user);
        const status = statuses.get(dir)!;
        statuses.set(dir, {
          ...status,
          onEmit: () => scheduleMicrotasks(ticks, () => {
            epochs.bumpCliAuthEpoch(user);
            if (mode === 'local-clear') auth.clearBytedcliAuth(user);
          }),
        });
        replies = [{ code: 0, stdout: envelope({ login_status: 'success' }) }];

        const [first, second] = await Promise.all([
          auth.completeBytedcliLogin(user, 'shared-token'),
          auth.completeBytedcliLogin(user, 'shared-token'),
        ]);
        expect(second).toEqual(first);
        if (first.state === 'authorized') sawCompletedBeforeRevoke = true;
        else {
          expect(first).toEqual({ state: 'failed', detail: 'Login attempt was replaced or revoked.' });
          sawRevokedFence = true;
        }
      }
      expect(sawRevokedFence).toBe(true);
      expect(sawCompletedBeforeRevoke).toBe(true);
    },
  );

  it.each(['cleared', 'replaced'] as const)(
    'handles a cross-daemon %s challenge during successful completion',
    async mode => {
      const { auth, epochs } = await fresh();
      epochs.bumpCliAuthEpoch(ALICE);
      const dir = auth.bytedcliHomeFor(ALICE);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      epochs.stampCliAuthEpoch(ALICE, dir);
      const challengeFile = join(dir, '.botmux-login-challenge');
      writeFileSync(challengeFile, JSON.stringify({
        token: 'shared-token', authUrl: 'https://sso.example.test/shared', createdAt: Date.now(), durableEpoch: 1,
      }));
      authorizeIdentified(auth, ALICE);

      let releaseChild!: () => void;
      const childGate = new Promise<void>(resolve => { releaseChild = resolve; });
      let markStarted!: () => void;
      const started = new Promise<void>(resolve => { markStarted = resolve; });
      replies = [{
        code: 0,
        custom: () => {
          markStarted();
          const child = Object.assign(new EventEmitter(), {
            stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
            stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
            kill: vi.fn(),
          });
          void childGate.then(() => setImmediate(() => {
            child.stdout.emit('data', envelope({ login_status: 'success' }));
            child.emit('close', 0);
          }));
          return child;
        },
      }];

      const completion = auth.completeBytedcliLogin(ALICE, 'shared-token');
      await started;
      if (mode === 'cleared') rmSync(challengeFile, { force: true });
      else writeFileSync(challengeFile, JSON.stringify({
        token: 'replacement-token', authUrl: 'https://sso.example.test/replacement', createdAt: Date.now(), durableEpoch: 1,
      }));
      releaseChild();

      if (mode === 'cleared') {
        expect(await completion).toEqual({ state: 'authorized' });
        expect(auth.pendingBytedcliChallenge(ALICE)).toBeNull();
      } else {
        expect(await completion).toEqual({ state: 'failed', detail: 'Login attempt was replaced or revoked.' });
        expect(auth.pendingBytedcliChallenge(ALICE)).toBe('replacement-token');
      }
    },
  );

  it('rejects a challenge file whose embedded durableEpoch disagrees with the current epoch', async () => {
    const { auth, epochs } = await fresh();
    epochs.bumpCliAuthEpoch(ALICE);
    const dir = auth.bytedcliHomeFor(ALICE);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    epochs.stampCliAuthEpoch(ALICE, dir);

    writeFileSync(
      join(dir, '.botmux-login-challenge'),
      JSON.stringify({ token: 'stale-epoch-tok', authUrl: 'https://sso.example.test/old', createdAt: Date.now(), durableEpoch: 0 }),
    );
    expect(auth.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  it('refuses symlink challenge reads, rejects oversized challenge files, and replaces symlink leaf without overwriting target', async () => {
    const { auth } = await fresh();
    const dir = auth.bytedcliHomeFor(ALICE);
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    const sentinel = join(rootHome, 'sentinel.txt');
    const sentinelBody = JSON.stringify({
      token: 'symlinked-tok',
      authUrl: 'https://sso.example.test/evil',
      createdAt: Date.now(),
    });
    writeFileSync(sentinel, sentinelBody, 'utf8');

    const challengeFile = join(dir, '.botmux-login-challenge');
    symlinkSync(sentinel, challengeFile);

    // Must never follow symlink on read.
    expect(auth.pendingBytedcliChallenge(ALICE)).toBeNull();

    // saveChallenge via beginBytedcliLogin must atomically replace symlink leaf without touching sentinel.
    replies = [{
      code: 0,
      stdout: envelope({ verification_uri_complete: 'https://sso.example.test/safe', complete_token: 'tok-safe' }),
    }];
    expect(await auth.beginBytedcliLogin(ALICE)).toEqual({
      authUrl: 'https://sso.example.test/safe',
      completeToken: 'tok-safe',
    });
    expect(readFileSync(sentinel, 'utf8')).toBe(sentinelBody);
    expect(lstatSync(challengeFile).isSymbolicLink()).toBe(false);
    expect(lstatSync(challengeFile).isFile()).toBe(true);
    if (process.platform !== 'win32') {
      expect(lstatSync(challengeFile).mode & 0o777).toBe(0o600);
    }
    expect(auth.pendingBytedcliChallenge(ALICE)).toBe('tok-safe');

    // Oversized challenge file (> 16 KiB) must be rejected.
    writeFileSync(challengeFile, JSON.stringify({
      token: 'tok-huge',
      authUrl: `https://sso.example.test/${'a'.repeat(20_000)}`,
      createdAt: Date.now(),
    }));
    expect(auth.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  it('tightens permissive HOME directory permissions to 0o700 and refuses symlink HOME directories', async () => {
    const { auth } = await fresh();
    const permissiveHome = auth.bytedcliHomeFor(ALICE);
    mkdirSync(permissiveHome, { recursive: true, mode: 0o755 });
    if (process.platform !== 'win32') chmodSync(permissiveHome, 0o755);

    replies = [{ code: 0, stdout: 'ok\n' }];
    const res = await auth.runBytedcliInHome(permissiveHome, ['auth', 'status', '--json']);
    expect(res.ok).toBe(true);
    if (process.platform !== 'win32') {
      expect(lstatSync(permissiveHome).mode & 0o777).toBe(0o700);
    }

    // Symlink HOME must be rejected before spawning bytedcli.
    const externalDir = join(rootHome, 'external-target');
    mkdirSync(externalDir, { recursive: true, mode: 0o755 });
    const symlinkHome = auth.bytedcliHomeFor(BOB);
    mkdirSync(join(symlinkHome, '..'), { recursive: true, mode: 0o700 });
    symlinkSync(externalDir, symlinkHome);

    calls.length = 0;
    statusCalls.length = 0;
    const symRes = await auth.runBytedcliInHome(symlinkHome, ['auth', 'status', '--json']);
    expect(symRes.ok).toBe(false);
    expect(await auth.hasBytedcliHome(BOB)).toBe(false);
    expect(auth.pendingBytedcliChallenge(BOB)).toBeNull();
    expect(await auth.completeBytedcliLogin(BOB, 'tok-any')).toEqual({
      state: 'failed',
      detail: 'Login attempt was replaced or revoked.',
    });
    expect(calls).toEqual([]);
    expect(statusCalls).toEqual([]);
  });
});

describe('4. provider error redaction hardening & subprocess pipe safety', () => {
  const detailFor = async (code: string, message: string) => {
    const { auth } = await fresh();
    replies = [{ code: 1, stdout: errorEnvelope(code, message) }];
    const started = await auth.startBytedcliLogin(ALICE);
    expect(started.state).toBe('failed');
    return (started as { state: 'failed'; detail: string }).detail;
  };

  it.each([
    [
      'JSON quoted tokens and codes',
      'payload {"complete_token": "ct_AbC1234567", "user_code": "12345678", "client_secret": "cs_99887766"}',
      ['ct_AbC1234567', '12345678', 'cs_99887766'],
      ['complete_token', 'user_code', 'client_secret'],
    ],
    [
      'quoted key-value secrets with spaces',
      'rejected ticket="tkt_9a8b7c6d" user_code=\'87654321\' authorization="Basic dXNlcjpwYXNz"',
      ['tkt_9a8b7c6d', '87654321', 'dXNlcjpwYXNz'],
      ['rejected', 'ticket='],
    ],
    [
      'uppercase+digit opaque token',
      'resume TK9A8B7C6D5E4F3G2H1J0K9L8M7N on sso.example.com',
      ['TK9A8B7C6D5E4F3G2H1J0K9L8M7N'],
      ['resume', 'sso.example.com'],
    ],
    [
      'tilde home path and file URI',
      'failed reading ~/.botmux/data/bytedcli-home/ou_sec_alice/session and file:///var/data/bytedcli-home/ou_sec_alice',
      ['ou_sec_alice', '.botmux/data', 'file:///var'],
      ['failed reading', '‹path›'],
    ],
    [
      'schemeless URL fragment secret',
      'open sso.example.com/callback#access_token=frag_secret_123&state=xyz',
      ['frag_secret_123', 'state=xyz'],
      ['sso.example.com/callback#…'],
    ],
  ])('redacts %s while preserving safe diagnostic text', async (_label, message, hidden, kept) => {
    const detail = await detailFor('BYTECLOUD_AUTH_LOGIN_EXPIRED', message);
    expect(detail).toContain('BYTECLOUD_AUTH_LOGIN_EXPIRED');
    for (const s of kept) expect(detail).toContain(s);
    for (const h of hidden) expect(detail).not.toContain(h);
  });

  it.each([
    ['escaped', 'payload {\\"complete_token\\":\\"ct_AbC1234567\\",\\"user_code\\":\\"12345678\\"}'],
    ['double-escaped', 'payload {\\\\"complete_token\\\\":\\\\"ct_AbC1234567\\\\",\\\\"user_code\\\\":\\\\"12345678\\\\"}'],
    ['escaped structural whitespace', 'payload {\\"complete_token\\":\\n\\"ct_AbC1234567\\",\\"user_code\\":\\t\\"12345678\\"}'],
    ['double-escaped structural whitespace', 'payload {\\\\"complete_token\\\\":\\\\n\\\\"ct_AbC1234567\\\\",\\\\"user_code\\\\":\\\\r\\\\"12345678\\\\"}'],
    ['Unicode structural whitespace', 'payload {\\"complete_token\\":\\u000a\\"ct_AbC1234567\\",\\"user_code\\":\\u0009\\"12345678\\"}'],
    ['double-escaped Unicode structural whitespace', 'payload {\\\\"complete_token\\\\":\\\\u000d\\\\"ct_AbC1234567\\\\",\\\\"user_code\\\\":\\\\u0009\\\\"12345678\\\\"}'],
    ['Unicode keys and separators', 'payload {\\"complete_\\u0074oken\\"\\u003a\\u0022ct_AbC1234567\\u0022,\\"user_code\\":\\"12345678\\"}'],
  ])('redacts %s JSON secrets', async (_label, message) => {
    const detail = await detailFor('AUTH_REQUIRED', message);
    expect(detail).toContain('AUTH_REQUIRED');
    expect(detail).toContain('complete_token');
    expect(detail).toContain('user_code');
    expect(detail).not.toContain('ct_AbC1234567');
    expect(detail).not.toContain('12345678');
  });

  it('preserves uppercase error enum values even under JSON "code" keys', async () => {
    const detail = await detailFor('AUTH_REQUIRED', 'upstream {"code": "BYTECLOUD_AUTH_LOGIN_EXPIRED", "ticket": "tkt_secret"}');
    expect(detail).toContain('AUTH_REQUIRED');
    expect(detail).toContain('BYTECLOUD_AUTH_LOGIN_EXPIRED');
    expect(detail).not.toContain('tkt_secret');
  });

  it('does not expose an authorization code merely because it resembles an uppercase enum', async () => {
    const detail = await detailFor('AUTH_REQUIRED', 'upstream code=AUTHORIZATION_ABCDEFGHIJ');
    expect(detail).toContain('AUTH_REQUIRED');
    expect(detail).toContain('code=');
    expect(detail).not.toContain('AUTHORIZATION_ABCDEFGHIJ');
  });

  it('handles control/release EPIPE errors and release.end() throws without unhandled crashes', async () => {
    const { auth } = await fresh();
    const homeDir = auth.bytedcliHomeFor(ALICE);
    const control = new PassThrough();
    const release = new PassThrough();
    release.end = (() => { throw new Error('EPIPE'); }) as typeof release.end;

    spawnOverride = () => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdio: [null, null, null, control, release],
        kill: vi.fn(),
      });
      setImmediate(() => {
        control.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
        release.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
        child.stdout.end('ok-body');
        child.stderr.end();
        control.write(`${JSON.stringify({ code: 0 })}\n`);
      });
      return child;
    };

    const res = await auth.runBytedcliInHome(homeDir, ['auth', 'status', '--json']);
    expect(res.ok).toBe(true);
    expect(res.stdout).toBe('ok-body');
  });

  it('bounds excessive stdout, stderr, and control output to prevent OOM and kills the child group', async () => {
    const { auth } = await fresh();
    const homeDir = auth.bytedcliHomeFor(ALICE);

    for (const target of ['stdout', 'stderr', 'control'] as const) {
      const kill = vi.fn();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const control = new PassThrough();
      const release = new PassThrough();

      spawnOverride = () => {
        const child = Object.assign(new EventEmitter(), {
          stdout,
          stderr,
          stdio: [null, stdout, stderr, control, release],
          kill,
        });
        setImmediate(() => {
          if (target === 'stdout') stdout.emit('data', 'A'.repeat(2 * 1024 * 1024 + 128));
          else if (target === 'stderr') stderr.emit('data', 'B'.repeat(256 * 1024 + 128));
          else control.emit('data', 'C'.repeat(64 * 1024 + 128));
        });
        return child;
      };

      const res = await auth.runBytedcliInHome(homeDir, ['auth', 'status', '--json']);
      expect(res.ok).toBe(false);
      expect(res.stderr).toContain('output limit exceeded');
      expect(kill).toHaveBeenCalledWith('SIGKILL');
      expect(stdout.destroyed).toBe(true);
      expect(stderr.destroyed).toBe(true);
      expect(control.destroyed).toBe(true);
      expect(release.destroyed).toBe(true);
    }

    // Verify startBytedcliLogin surfaces a safe summary when output overflows.
    spawnOverride = () => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdout,
        stderr,
        stdio: [null, stdout, stderr, new PassThrough(), new PassThrough()],
        kill: vi.fn(),
      });
      setImmediate(() => stdout.emit('data', 'X'.repeat(2 * 1024 * 1024 + 64)));
      return child;
    };
    const started = await auth.startBytedcliLogin(ALICE);
    expect(started).toEqual({
      state: 'failed',
      detail: 'bytedcli output exceeded the allowed size limit',
    });
  });

  it('fails a zero-close supervisor that omitted the real CLI exit report', async () => {
    const { auth } = await fresh();
    const homeDir = auth.bytedcliHomeFor(ALICE);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const control = new PassThrough();
    const release = new PassThrough();
    spawnOverride = () => {
      const child = Object.assign(new EventEmitter(), {
        stdout,
        stderr,
        stdio: [null, stdout, stderr, control, release],
        kill: vi.fn(),
      });
      setImmediate(() => child.emit('close', 0));
      return child;
    };
    expect((await auth.runBytedcliInHome(homeDir, ['auth', 'status', '--json'])).ok).toBe(false);
  });

  it('cleans up process group and destroys pipes when supervisor closes without reporting realExitCode', async () => {
    const { auth } = await fresh();
    const homeDir = auth.bytedcliHomeFor(ALICE);
    const kill = vi.fn();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const control = new PassThrough();
    const release = new PassThrough();

    spawnOverride = () => {
      const child = Object.assign(new EventEmitter(), {
        stdout,
        stderr,
        stdio: [null, stdout, stderr, control, release],
        kill,
      });
      setImmediate(() => {
        // Supervisor dies unexpectedly without writing a report to fd 3.
        child.emit('close', 137);
      });
      return child;
    };

    const res = await auth.runBytedcliInHome(homeDir, ['auth', 'status', '--json']);
    expect(res.ok).toBe(false);
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(stdout.destroyed).toBe(true);
    expect(stderr.destroyed).toBe(true);
    expect(control.destroyed).toBe(true);
    expect(release.destroyed).toBe(true);
  });
});
