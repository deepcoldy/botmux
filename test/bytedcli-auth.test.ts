/**
 * Per-person bytedcli authorization.
 *
 * The properties worth pinning are all about *whose* credentials get used:
 *
 *   1. every invocation runs with that person's own HOME, which is what keeps
 *      one person's login from being visible to another (or to the machine);
 *   2. an open_id shaped like a path traversal cannot redirect that HOME;
 *   3. a person with no login yields no credentials — never a fallback to the
 *      machine's own SSO session;
 *   4. a resume token belongs to the person who started that login.
 *
 * `bytedcli` itself is stubbed: these tests are about what botmux does around
 * it, and a real device-code flow needs a human to click something.
 *
 * Run:  npx vitest run --project unit test/bytedcli-auth.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { bytedcliSpawnArgs } from './helpers/bytedcli-spawn-args.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

/** Every `bytedcli` invocation this test file caused: argv plus the HOME it ran under. */
const statuses = new Map<string, { code: number; stdout?: string; stderr?: string }>();
const statusCalls: Array<{ home: string | undefined; identity?: string }> = [];
const calls: Array<{ args: string[]; home: string | undefined }> = [];
/** Queued replies, one per invocation, in order. */
let replies: Array<{ code: number; stdout?: string; stderr?: string }> = [];

vi.mock('node:child_process', () => ({
  spawn: vi.fn((_cmd: string, args: string[], opts: { env?: Record<string, string> }) => {
    // Production launches a bundled supervisor entry before the real CLI; the
    // mock keeps asserting the real invocation, not the supervisor prefix.
    const actualArgs = bytedcliSpawnArgs(args);
    const status = actualArgs[0] === 'auth' && actualArgs[1] === 'status';
    if (status) statusCalls.push({ home: opts?.env?.HOME, identity: opts?.env?.BYTECLOUD_AUTH_AS });
    else calls.push({ args: actualArgs, home: opts?.env?.HOME });
    const reply = status ? (statuses.get(opts?.env?.HOME ?? '') ?? { code: 0, stdout: envelope({ authenticated: false }) })
      : replies.shift() ?? { code: 0, stdout: '' };
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter; stderr: EventEmitter; kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    // Emit on a later tick so listeners are attached first, as a real spawn does.
    setImmediate(() => {
      if (reply.stdout) child.stdout.emit('data', reply.stdout);
      if (reply.stderr) child.stderr.emit('data', reply.stderr);
      child.emit('close', reply.code);
    });
    return child;
  }),
}));

let home: string;
vi.mock('node:os', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:os')>();
  return { ...orig, homedir: () => home, default: { ...orig, homedir: () => home } };
});

const ALICE = 'ou_alice';
const BOB = 'ou_bob';

async function fresh() {
  vi.resetModules();
  return await import('../src/services/bytedcli-auth.js');
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-bytedcli-'));
  calls.length = 0;
  replies = [];
  statuses.clear();
  statusCalls.length = 0;
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

/** bytedcli's `--json` envelope. */
function envelope(data: unknown, status = 'success') {
  return `${JSON.stringify({ status, data, error: null })}\n`;
}

describe('bytedcliHomeFor — the isolation boundary', () => {
  it('gives each person their own directory', async () => {
    const { bytedcliHomeFor } = await fresh();
    expect(bytedcliHomeFor(ALICE)).not.toBe(bytedcliHomeFor(BOB));
    expect(bytedcliHomeFor(ALICE)).toContain(ALICE);
  });

  // The value lands in a filesystem path, so a traversal-shaped id must not be
  // able to point one person's HOME at another's — or at the machine's own.
  it('refuses an open_id that could escape the root', async () => {
    const { bytedcliHomeFor } = await fresh();
    for (const bad of ['../..', 'a/b', '', '.', 'x/../../etc']) {
      expect(() => bytedcliHomeFor(bad)).toThrow(/open_id/);
    }
  });
});

function writeBytedData(mod: Awaited<ReturnType<typeof fresh>>, openId: string, rel: string) {
  const full = join(mod.bytedcliHomeFor(openId), '.local', 'share', 'bytedcli', rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, '{}');
}

function authorize(mod: { bytedcliHomeFor: (id: string) => string }, openId: string) {
  const dir = mod.bytedcliHomeFor(openId);
  mkdirSync(dir, { recursive: true });
  statuses.set(dir, { code: 0, stdout: envelope({ authenticated: true, bytecloud_auth: { authType: 'user' } }) });
}

describe('hasBytedcliHome — provider-owned login state', () => {
  it('accepts an SDK login without any legacy token file and forces personal identity', async () => {
    const mod = await fresh(); authorize(mod, ALICE);
    expect(await mod.hasBytedcliHome(ALICE)).toBe(true);
    expect(statusCalls).toEqual([{ home: mod.bytedcliHomeFor(ALICE), identity: 'user' }]);
    expect(existsSync(join(mod.bytedcliHomeFor(ALICE), '.local/share/bytedcli/token.json'))).toBe(false);
  });
  it('does not treat a bare HOME or an expired legacy token file as authorization', async () => {
    const mod = await fresh();
    writeBytedData(mod, ALICE, 'token.json');
    expect(await mod.hasBytedcliHome(ALICE)).toBe(false);
  });
  it.each([
    { code: 1, stderr: 'provider unavailable' },
    { code: 0, stdout: 'not json' },
    { code: 0, stdout: envelope({ authenticated: true, auth_as: 'app' }) },
    { code: 0, stdout: envelope({ authenticated: true, bytecloud_auth: { authType: 'app' } }) },
  ])('refuses failed, malformed or non-personal status: %j', async status => {
    const mod = await fresh(); authorize(mod, ALICE);
    statuses.set(mod.bytedcliHomeFor(ALICE), status);
    await expect(mod.hasBytedcliHome(ALICE)).rejects.toThrow('unavailable');
  });
  it('keeps two people isolated and observes revocation on the next check', async () => {
    const mod = await fresh(); authorize(mod, ALICE);
    expect(await mod.hasBytedcliHome(ALICE)).toBe(true);
    expect(await mod.hasBytedcliHome(BOB)).toBe(false);
    statuses.set(mod.bytedcliHomeFor(ALICE), { code: 0, stdout: envelope({ authenticated: false }) });
    expect(await mod.hasBytedcliHome(ALICE)).toBe(false);
  });
});

describe('describeBytedcliAuth — status without credentials', () => {
  it('reports needs-login when this person has no HOME and does not create one', async () => {
    const mod = await fresh();
    expect(await mod.describeBytedcliAuth(BOB)).toEqual({ state: 'needs-login' });
    expect(existsSync(mod.bytedcliHomeFor(BOB))).toBe(false);
    expect(statusCalls).toEqual([]);
  });

  it('returns provider expiry and drops every credential field', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    const expiresAt = '2030-01-01T00:00:00.000Z';
    statuses.set(mod.bytedcliHomeFor(ALICE), {
      code: 0,
      stdout: envelope({
        authenticated: true,
        bytecloud_auth: { authType: 'user', expires_at: expiresAt },
        access_token: 'cloud-jwt-must-not-leak',
        jwt: 'header.payload.sig',
      }),
    });
    const status = await mod.describeBytedcliAuth(ALICE);
    expect(status).toEqual({ state: 'authorized', expiresAt });
    expect(JSON.stringify(status)).not.toContain('cloud-jwt');
    expect(JSON.stringify(status)).not.toContain('header.payload');
  });

  it('accepts a numeric expiry on the provider object', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    const expiresAt = '2030-06-01T00:00:00.000Z';
    statuses.set(mod.bytedcliHomeFor(ALICE), {
      code: 0,
      stdout: envelope({
        authenticated: true,
        bytecloud_auth: { authType: 'user', expiresAt: Date.parse(expiresAt) },
      }),
    });
    expect(await mod.describeBytedcliAuth(ALICE)).toEqual({ state: 'authorized', expiresAt });
  });

  it('reports the login end so a routine access-token rollover is not "expiring soon"', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    const now = Date.parse('2030-01-01T00:00:00.000Z');
    statuses.set(mod.bytedcliHomeFor(ALICE), {
      code: 0,
      stdout: envelope({
        authenticated: true,
        bytecloud_auth: {
          authType: 'user',
          expiresAt: '2030-01-01T00:05:00Z',
          refreshTokenExpiresAt: '2030-01-31T08:00:00.080202+08:00',
        },
      }),
    });
    const bytedcli = await mod.describeBytedcliAuth(ALICE);
    expect(bytedcli.refreshExpiresAt).toBe('2030-01-31T00:00:00.080Z');
    const { projectToolCredentialHealth } = await import('../src/services/credential-health.js');
    const health = (at: number) => projectToolCredentialHealth({
      openId: ALICE, coverage: 'local-stores',
      tools: {
        bytedcli: { ...bytedcli, basis: 'provider-probe' },
        'lark-cli': { state: 'unknown', basis: 'file-present' },
        'user-token': { state: 'unknown', basis: 'expiry-check' },
      },
    }, at).tools.bytedcli.expiringSoon;
    expect(health(now)).toBe(false);
    expect(health(Date.parse('2030-01-30T23:55:00Z'))).toBe(true);
  });

  it('ignores an out-of-range expiry and still treats the login as authorized', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    statuses.set(mod.bytedcliHomeFor(ALICE), {
      code: 0,
      stdout: envelope({
        authenticated: true,
        bytecloud_auth: { authType: 'user', expires_at: 1.75e18 },
      }),
    });
    expect(await mod.hasBytedcliHome(ALICE)).toBe(true);
    expect(await mod.describeBytedcliAuth(ALICE)).toEqual({ state: 'authorized' });
    replies = [{ code: 0, stdout: 'cloud.jwt.value\n' }, { code: 0, stdout: 'code.jwt.value\n' }];
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({
      cloudJwt: 'cloud.jwt.value',
      codeJwt: 'code.jwt.value',
    });
  });

  it('maps a provider outage to unknown instead of clearing the login', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    statuses.set(mod.bytedcliHomeFor(ALICE), { code: 1, stderr: 'provider unavailable' });
    expect(await mod.describeBytedcliAuth(ALICE)).toEqual({ state: 'unknown' });
    await expect(mod.hasBytedcliHome(ALICE)).rejects.toThrow(/unavailable/);
  });
});

describe('login — device code, in two steps', () => {
  it('returns the authorization link and remembers the resume token', async () => {
    const mod = await fresh();
    replies = [{
      code: 0,
      // A real `--begin` prints progress events before the envelope.
      stdout: `${JSON.stringify({ event: 'qr_image_ready', data: { path: '/tmp/q.png' } })}\n`
        + envelope({ verification_uri_complete: 'https://cloud.example.com/a?state=s', complete_token: 'tok-1' }),
    }];

    const started = await mod.beginBytedcliLogin(ALICE);
    expect(started).toEqual({ authUrl: 'https://cloud.example.com/a?state=s', completeToken: 'tok-1' });
    // Persisted, so the person can come back with `done` in a later message.
    expect(mod.pendingBytedcliChallenge(ALICE)).toBe('tok-1');
  });

  it('reuses an unfinished login instead of creating another link', async () => {
    const mod = await fresh();
    replies = [{
      code: 0,
      stdout: envelope({ verification_uri_complete: 'https://cloud.example.com/a?state=s', complete_token: 'tok-1' }),
    }];

    const first = await mod.beginBytedcliLogin(ALICE);
    const second = await mod.beginBytedcliLogin(ALICE);

    expect(second).toEqual(first);
    expect(calls).toHaveLength(1);
  });

  // Every call must carry that person's HOME — this is the entire mechanism by
  // which one person's login stays invisible to everyone else.
  it('runs under the requesting person\'s HOME', async () => {
    const mod = await fresh();
    replies = [{ code: 0, stdout: envelope({ verification_uri_complete: 'https://x/y', complete_token: 't' }) }];
    await mod.beginBytedcliLogin(ALICE);
    expect(calls[0].home).toBe(mod.bytedcliHomeFor(ALICE));
    expect(calls[0].home).not.toBe(home);
  });

  it('reports failure rather than a half-built challenge', async () => {
    const mod = await fresh();
    replies = [{ code: 1, stderr: 'network unreachable' }];
    expect(await mod.beginBytedcliLogin(ALICE)).toBeNull();
    expect(mod.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  it('treats "not clicked yet" as pending, not as an error', async () => {
    const mod = await fresh();
    replies = [{ code: 0, stdout: envelope({ status: 'pending' }) }];
    expect(await mod.completeBytedcliLogin(ALICE, 'tok-1')).toEqual({ state: 'pending' });
  });

  it('clears the challenge once the login lands', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    replies = [
      { code: 0, stdout: envelope({ verification_uri_complete: 'https://x/y', complete_token: 'tok-1' }) },
      { code: 0, stdout: envelope({ status: 'ok' }) },
    ];
    await mod.beginBytedcliLogin(ALICE);
    expect(await mod.completeBytedcliLogin(ALICE, 'tok-1')).toEqual({ state: 'authorized' });
    expect(mod.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  // One person's pending login must never be visible as another's.
  it('keeps each person\'s challenge to themselves', async () => {
    const mod = await fresh();
    replies = [{ code: 0, stdout: envelope({ verification_uri_complete: 'https://x/y', complete_token: 'alice-tok' }) }];
    await mod.beginBytedcliLogin(ALICE);
    expect(mod.pendingBytedcliChallenge(BOB)).toBeNull();
  });
});

// bytedcli 0.186 started checking for a login before `--begin` creates a
// challenge (and finishing its own still-pending one): it then answers with
// that login and no link. botmux read that as "could not start a login" and
// told an authorized person "❌ 无法发起 ByteCloud 授权".
describe('starting a login that bytedcli already holds (0.186+)', () => {
  /** `--begin` on a HOME that already holds a login, as 0.186+ prints it. */
  const ALREADY = {
    site: 'cn', status: 'ready', initialized: true, authType: 'user',
    message: 'Already authenticated', login_mode: 'device_code', login_status: 'success', already_authenticated: true,
  };
  /** `--begin` that finished bytedcli's own pending challenge instead. */
  const FINISHED_PENDING = { site: 'cn', status: 'ready', login_status: 'success', already_completed: true };

  it.each([
    ['an existing login', ALREADY],
    ['its own pending challenge, finished', FINISHED_PENDING],
    ['its own pending challenge, finished just now', { ...FINISHED_PENDING, already_completed: false }],
    ['an existing login, flag only', { message: 'Already authenticated', already_authenticated: true }],
    ['its own pending challenge, flag only', { already_completed: true }],
  ])('%s: authorized once the personal status confirms it, no link and nothing left pending', async (_name, data) => {
    const mod = await fresh(); authorize(mod, ALICE);
    replies = [{ code: 0, stdout: envelope(data) }];
    expect(await mod.startBytedcliLogin(ALICE)).toEqual({ state: 'authorized' });
    expect(calls.map(c => c.args)).toEqual([['auth', 'login', '--begin', '--json']]);
    expect(statusCalls).toHaveLength(1);
    expect(mod.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  it('gives link-only callers no link', async () => {
    const mod = await fresh(); authorize(mod, ALICE);
    replies = [{ code: 0, stdout: envelope(ALREADY) }];
    expect(await mod.beginBytedcliLogin(ALICE)).toBeNull();
  });

  it('drops a leftover challenge that had no link once the login is confirmed', async () => {
    const mod = await fresh(); authorize(mod, ALICE);
    writeFileSync(join(mod.bytedcliHomeFor(ALICE), '.botmux-login-challenge'),
      JSON.stringify({ token: 'old-token', createdAt: Date.now() }));
    expect(mod.pendingBytedcliChallenge(ALICE)).toBe('old-token');
    replies = [{ code: 0, stdout: envelope(ALREADY) }];
    expect(await mod.startBytedcliLogin(ALICE)).toEqual({ state: 'authorized' });
    expect(mod.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  // The CLI's word is not authority; the personal status read is, as on every turn.
  it.each([
    ['says logged out', { code: 0, stdout: envelope({ authenticated: false }) }],
    ['cannot be read', { code: 1, stderr: 'provider offline' }],
    ['names an app identity', { code: 0, stdout: envelope({ authenticated: true, auth_as: 'app' }) }],
  ])('is not authorized when the personal status %s', async (_name, status) => {
    const mod = await fresh();
    mkdirSync(mod.bytedcliHomeFor(ALICE), { recursive: true });
    statuses.set(mod.bytedcliHomeFor(ALICE), status);
    replies = [{ code: 0, stdout: envelope(ALREADY) }];
    expect(await mod.startBytedcliLogin(ALICE)).toMatchObject({ state: 'failed' });
  });

  // An app identity does not go away by waiting; it is not reported as an outage.
  it('names an app identity as such, not as a status to retry', async () => {
    const mod = await fresh();
    mkdirSync(mod.bytedcliHomeFor(ALICE), { recursive: true });
    statuses.set(mod.bytedcliHomeFor(ALICE), { code: 0, stdout: envelope({ authenticated: true, auth_as: 'app' }) });
    replies = [{ code: 0, stdout: envelope(ALREADY) }];
    const started = await mod.startBytedcliLogin(ALICE) as { detail: string };
    expect(started.detail).toMatch(/app identity/);
    expect(started.detail).not.toMatch(/retry/);
  });

  // A revoke can land while the status read that confirms the login is still
  // running: /logout in this daemon (epoch bump, then local cleanup) or in
  // another daemon (only the durable epoch moves). The confirmed login
  // belongs to the revoked generation and must not be reported.
  it.each([
    ['in this daemon', true],
    ['in another daemon', false],
  ])('is not authorized when a revoke lands %s during the confirming status read', async (_name, local) => {
    const mod = await fresh(); authorize(mod, ALICE);
    const { bumpCliAuthEpoch } = await import('../src/services/cli-auth-epoch.js');
    const { spawn } = await import('node:child_process');
    const child = (reply: { code: number; stdout?: string }, gate?: Promise<void>) => {
      const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => {} });
      void (gate ?? Promise.resolve()).then(() => setImmediate(() => {
        if (reply.stdout) c.stdout.emit('data', reply.stdout);
        c.emit('close', reply.code);
      }));
      return c as unknown as ReturnType<typeof spawn>;
    };
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let statusStarted!: () => void;
    const statusRunning = new Promise<void>(r => { statusStarted = r; });
    vi.mocked(spawn)
      .mockImplementationOnce(() => child({ code: 0, stdout: envelope(ALREADY) }))
      .mockImplementationOnce(() => { statusStarted(); return child({ code: 0, stdout: envelope({ authenticated: true }) }, gate); });

    const started = mod.startBytedcliLogin(ALICE);
    await statusRunning;
    bumpCliAuthEpoch(ALICE);
    if (local) mod.clearBytedcliAuth(ALICE);
    release();
    expect(await started).toMatchObject({ state: 'failed' });
  });

  it('keeps an earlier link on progress events that carry a status of their own', async () => {
    const mod = await fresh();
    replies = [{
      code: 0,
      stdout: envelope({ verification_uri_complete: 'https://x/y', complete_token: 't' })
        + `${JSON.stringify({ event: 'login_progress', status: 'done' })}\n`,
    }];
    expect(await mod.beginBytedcliLogin(ALICE)).toEqual({ authUrl: 'https://x/y', completeToken: 't' });
  });
});

describe('a login that cannot start says why', () => {
  const errorEnvelope = (code: string, message: string) =>
    `${JSON.stringify({ status: 'error', data: null, error: { message, code, hint: 'Retry with `--debug`.' } })}\n`;
  const detailFor = async (reply: { code: number; stdout?: string; stderr?: string }) => {
    const mod = await fresh();
    replies = [reply];
    const started = await mod.startBytedcliLogin(ALICE);
    expect(started.state).toBe('failed');
    expect(mod.pendingBytedcliChallenge(ALICE)).toBeNull();
    return (started as { detail: string }).detail;
  };

  it('reports bytedcli\'s own error code and message from the JSON result', async () => {
    expect(await detailFor({
      code: 1,
      stdout: errorEnvelope('BYTECLOUD_AUTH_RUNTIME_ERROR', 'ByteCloud Auth runtime error.: login challenge not found'),
      stderr: `${JSON.stringify({ event: 'action_required', data: { message: 'Retry with `--debug`.', code: 'BYTECLOUD_AUTH_RUNTIME_ERROR' } })}\n`,
    })).toBe('BYTECLOUD_AUTH_RUNTIME_ERROR: ByteCloud Auth runtime error.: login challenge not found');
  });

  it('falls back to an action_required event when no result came', async () => {
    expect(await detailFor({
      code: 1,
      stderr: `${JSON.stringify({ event: 'action_required', data: { message: 'Not authenticated', code: 'AUTH_REQUIRED' } })}\n`,
    })).toBe('AUTH_REQUIRED: Not authenticated');
  });

  it('falls back to the first lines of plain output, without a stack trace', async () => {
    const detail = await detailFor({
      code: 1,
      stderr: 'Error: getaddrinfo ENOTFOUND sso.example.com\n    at GetAddrInfoReqWrap.onlookup (node:dns:1:1)\n',
    });
    expect(detail).toBe('Error: getaddrinfo ENOTFOUND sso.example.com');
  });

  it('says a run that printed nothing printed nothing', async () => {
    // bytedcli in its ByteClaw mode exits 0 on `--begin` without any output.
    expect(await detailFor({ code: 0, stdout: '' })).toMatch(/no JSON result/);
  });

  it('does not hand out a link from a run that failed', async () => {
    expect(await detailFor({ code: 1, stdout: envelope({ verification_uri_complete: 'https://x/y', complete_token: 't', login_status: 'pending' }) }))
      .not.toContain('https://x/y');
  });

  it('names the error line of a crash, not the source line or Node\'s warnings', async () => {
    const detail = await detailFor({
      code: 1,
      stderr: [
        '(node:12345) ExperimentalWarning: something is experimental',
        '(Use `node --trace-warnings ...` to show where the warning was created)',
        '/opt/tool/dist/cli.js:1234',
        'var a=function(){return b()}',
        '        ^',
        '',
        'TypeError: b is not a function',
        '    at a (/opt/tool/dist/cli.js:1234:9)',
      ].join('\n'),
    });
    expect(detail).toBe('TypeError: b is not a function');
  });

  it('names what an unrecognized successful result said', async () => {
    expect(await detailFor({ code: 0, stdout: envelope({ login_status: 'expired', message: 'Login device code expired' }) }))
      .toContain('Login device code expired');
  });

  // The reply can land in a group. A device-code link, a resume token or a JWT
  // must not reach it, nor what the chat's content audit refuses.
  it.each([
    ['a link\'s query', 'see https://sso.example.com/device?user_code=ABCD-1234&state=s', ['user_code', 'ABCD-1234'], 'https://sso.example.com/…'],
    ['an e-mail address', 'login failed for alice@example.com', ['alice@example.com'], 'login failed for'],
    ['a phone number', 'bound to 13812345678', ['13812345678'], 'bound to'],
    ['a hex token', 'resume 0123456789abcdef0123456789abcdef', ['0123456789abcdef'], 'resume'],
    ['an opaque token', 'resume Gk3sP9xQ2mV7bN4zL8wR1tY6uI0oA5eD', ['Gk3sP9xQ2mV7bN4zL8wR1tY6uI0oA5eD'], 'resume'],
    ['a JWT', 'rejected eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl', ['eyJhbGci', 'c2lnbmF0dXJl'], 'rejected'],
    ['a local path', "EACCES: permission denied, mkdir '/root/.botmux/data/bytedcli-home/ou_alice'", ['/root', 'ou_alice'], 'EACCES: permission denied'],
    ['a device code shown on its own', 'Enter code WXYZ-1234 at https://sso.example.com/device', ['WXYZ-1234'], 'Enter code'],
    ['a user_code value', 'pending user_code=WXYZ-1234', ['WXYZ-1234'], 'pending user_code='],
    ['the query of a link without a scheme', 'open sso.example.com/device?user_code=QRST-5678&state=s', ['QRST-5678', 'state=s'], 'sso.example.com/device'],
    ['an upper-case UUID', 'request 6F1C2D3E-4A5B-4C6D-8E9F-0A1B2C3D4E5F failed', ['6F1C2D3E'], 'request'],
    ['a phone number with separators', 'bound to +86 138 1234 5678 and 138-1234-5678', ['1234 5678', '1234-5678'], 'bound to'],
  ])('hides %s', async (_name, message, hidden, kept) => {
    const detail = await detailFor({ code: 1, stdout: errorEnvelope('LOGIN_FAILED', message) });
    expect(detail).toContain('LOGIN_FAILED');
    expect(detail).toContain(kept);
    for (const value of hidden) expect(detail).not.toContain(value);
  });

  // Only a bounded prefix is examined: the patterns backtrack on long unbroken
  // runs (seconds on tens of KB), which would stall the daemon's event loop.
  it('handles a huge unbroken output quickly', async () => {
    const started = Date.now();
    const detail = await detailFor({ code: 1, stdout: errorEnvelope('LOGIN_FAILED', 'a1'.repeat(100_000)) });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(detail.length).toBeLessThanOrEqual(200);
  });

  it('stays one short line', async () => {
    const detail = await detailFor({ code: 1, stdout: errorEnvelope('LOGIN_FAILED', `line one\nline two ${'x '.repeat(400)}`) });
    expect(detail).not.toContain('\n');
    expect(detail.length).toBeLessThanOrEqual(200);
  });
});

describe('mintBytedcliJwts — fresh per turn, never borrowed', () => {
  it('mints both JWTs for an authorized person', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    replies = [{ code: 0, stdout: 'cloud.jwt.value\n' }, { code: 0, stdout: 'code.jwt.value\n' }];

    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({
      cloudJwt: 'cloud.jwt.value',
      codeJwt: 'code.jwt.value',
    });
    expect(calls.every(c => c.home === mod.bytedcliHomeFor(ALICE))).toBe(true);
  });

  it('automatically completes a pending login before minting JWTs', async () => {
    const mod = await fresh();
    replies = [{
      code: 0,
      stdout: envelope({ verification_uri_complete: 'https://cloud.example.com/a?state=s', complete_token: 'tok-1' }),
    }];
    await mod.beginBytedcliLogin(ALICE);
    // A successful --complete makes bytedcli itself write the SSO token; the
    // scripted runner cannot, so lay down what the real CLI would.
    authorize(mod, ALICE);
    replies = [
      { code: 0, stdout: envelope({ status: 'ok' }) },
      { code: 0, stdout: 'cloud.jwt.value\n' },
      { code: 0, stdout: 'code.jwt.value\n' },
    ];

    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({
      cloudJwt: 'cloud.jwt.value',
      codeJwt: 'code.jwt.value',
    });
    expect(calls.slice(1).map(call => call.args)).toEqual([
      ['auth', 'login', '--complete', 'tok-1', '--json'],
      ['auth', 'get-bytecloud-jwt-token'],
      ['auth', 'get-codebase-jwt-token'],
      ['--site', 'i18n-tt', 'auth', 'get-bytecloud-jwt-token'],
      ['--site', 'i18n-bd', 'auth', 'get-bytecloud-jwt-token'],
      ['--site', 'us-ttp', 'auth', 'get-bytecloud-jwt-token'],
      ['--site', 'cn', 'auth', 'get-bytecloud-jwt-token'],
    ]);
    expect(mod.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  it('waits for the user to click a pending login before minting JWTs', async () => {
    const mod = await fresh();
    replies = [{
      code: 0,
      stdout: envelope({ verification_uri_complete: 'https://cloud.example.com/a?state=s', complete_token: 'tok-1' }),
    }];
    await mod.beginBytedcliLogin(ALICE);
    replies = [{ code: 0, stdout: envelope({ status: 'pending' }) }];

    expect(await mod.mintBytedcliJwts(ALICE)).toBeNull();
    expect(calls.slice(1).map(call => call.args)).toEqual([
      ['auth', 'login', '--complete', 'tok-1', '--json'],
    ]);
  });

  // The whole point: no login means no credentials, NOT the machine's own SSO
  // session — which is what plain `bytedcli` would have used.
  it('returns nothing for a person who has never authorized', async () => {
    const mod = await fresh();
    expect(await mod.mintBytedcliJwts(BOB)).toBeNull();
    // And it did not even shell out, so it cannot have read anyone's session.
    expect(calls).toEqual([]);
  });

  it('returns nothing once their login has expired', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    statuses.set(mod.bytedcliHomeFor(ALICE), { code: 0, stdout: envelope({ authenticated: false, bytecloud_auth: { status: 'need_login' } }) });
    expect(await mod.mintBytedcliJwts(ALICE)).toBeNull();
  });

  // Only git attribution depends on the Codebase JWT, so losing it must not
  // deny the turn outright — that would trade a cosmetic failure for a hard one.
  it('still authorizes when only the Codebase JWT is unavailable', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    replies = [{ code: 0, stdout: 'cloud.jwt.value\n' }, { code: 1, stderr: 'codebase down' }];
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({ cloudJwt: 'cloud.jwt.value' });
  });

  // The ByteCloud JWT lives ~2h while the login behind it lives ~3 weeks, and
  // bytedcli refreshes it internally, so a token is never stored past its own
  // life. When the login check does not say which login is in force (no
  // account in the status), nothing can be safely reused: mint every turn.
  it('asks bytedcli again on every turn when the login check names no account', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    const noRegional = [{ code: 1 }, { code: 1 }, { code: 1 }, { code: 1 }];
    replies = [
      { code: 0, stdout: 'jwt-1\n' }, { code: 0, stdout: 'code-1\n' }, ...noRegional,
      { code: 0, stdout: 'jwt-2\n' }, { code: 0, stdout: 'code-2\n' }, ...noRegional,
    ];
    expect((await mod.mintBytedcliJwts(ALICE))?.cloudJwt).toBe('jwt-1');
    expect((await mod.mintBytedcliJwts(ALICE))?.cloudJwt).toBe('jwt-2');
  });
});

describe('mintBytedcliJwts — partition-scoped regional tokens', () => {
  const jwtFor = (region: string, expInSec: number, tag = '') => [
    Buffer.from('{"alg":"none"}').toString('base64url'),
    Buffer.from(JSON.stringify({ region, exp: Math.floor(Date.now() / 1000) + expInSec, tag })).toString('base64url'),
    'sig',
  ].join('.');

  it('mints one token per region, one at a time, keyed by the region it claims', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    const i18n = jwtFor('i18n', 7200);
    const tx = jwtFor('tx', 7200);
    const cn = jwtFor('cn', 7200);
    replies = [
      { code: 0, stdout: `${i18n}\n` }, { code: 0, stdout: 'code.jwt\n' },
      { code: 0, stdout: `${i18n}\n` }, { code: 1, stderr: 'no access' }, { code: 0, stdout: `${tx}\n` },
      { code: 0, stdout: `${cn}\n` },
    ];
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({
      cloudJwt: i18n, codeJwt: 'code.jwt', regionalCloudJwts: { i18n, tx, cn },
    });
    expect(calls.slice(2).map(c => c.args)).toEqual([
      ['--site', 'i18n-tt', 'auth', 'get-bytecloud-jwt-token'],
      ['--site', 'i18n-bd', 'auth', 'get-bytecloud-jwt-token'],
      ['--site', 'us-ttp', 'auth', 'get-bytecloud-jwt-token'],
      ['--site', 'cn', 'auth', 'get-bytecloud-jwt-token'],
    ]);
    expect(calls.every(c => c.home === mod.bytedcliHomeFor(ALICE))).toBe(true);
  });

  it('drops a token whose region claim belongs to another partition', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    replies = [
      { code: 0, stdout: 'cloud.jwt\n' }, { code: 0, stdout: 'code.jwt\n' },
      { code: 0, stdout: `${jwtFor('i18nbd', 7200)}\n` }, { code: 1 }, { code: 1 },
    ];
    expect((await mod.mintBytedcliJwts(ALICE))?.regionalCloudJwts).toBeUndefined();
  });

  it('reuses a fresh regional token, re-mints one past the reuse window, and forgets on logout', async () => {
    const mod = await fresh();
    const authorizeWithIdentity = () => {
      const dir = mod.bytedcliHomeFor(ALICE);
      mkdirSync(dir, { recursive: true });
      statuses.set(dir, {
        code: 0,
        stdout: envelope({
          authenticated: true,
          bytecloud_auth: {
            authType: 'user',
            expiresAt: '2030-01-01T02:00:00Z',
            identity: { username: ALICE },
          },
        }),
      });
    };
    authorizeWithIdentity();
    const fresh1 = jwtFor('i18n', 45 * 60, 'a');
    const stale = jwtFor('tx', 20 * 60, 'b');
    replies = [
      { code: 0, stdout: 'c1\n' }, { code: 0, stdout: 'k1\n' },
      { code: 0, stdout: `${fresh1}\n` }, { code: 1 }, { code: 0, stdout: `${stale}\n` }, { code: 1 },
    ];
    await mod.mintBytedcliJwts(ALICE);
    const tx2 = jwtFor('tx', 7200, 'c');
    calls.length = 0;
    replies = [{ code: 0, stdout: 'c2\n' }, { code: 0, stdout: 'k2\n' }, { code: 1 }, { code: 0, stdout: `${tx2}\n` }];
    expect((await mod.mintBytedcliJwts(ALICE))?.regionalCloudJwts).toEqual({ i18n: fresh1, tx: tx2 });
    expect(calls.map(c => c.args.slice(0, 2))).toEqual([
      ['auth', 'get-bytecloud-jwt-token'], ['auth', 'get-codebase-jwt-token'],
      ['--site', 'i18n-bd'], ['--site', 'us-ttp'], ['--site', 'cn'],
    ]);
    mod.clearBytedcliAuth(ALICE);
    replies = [{ code: 0, stdout: envelope({ verification_uri_complete: 'https://auth.example.test/relogin', complete_token: 'relogin' }) }];
    await mod.beginBytedcliLogin(ALICE);
    authorizeWithIdentity();
    replies = [{ code: 0, stdout: envelope({ login_status: 'success' }) }];
    expect((await mod.completeBytedcliLogin(ALICE, 'relogin')).state).toBe('authorized');
    calls.length = 0;
    replies = [{ code: 0, stdout: 'c3\n' }, { code: 0, stdout: 'k3\n' }, { code: 1 }, { code: 1 }, { code: 1 }];
    expect((await mod.mintBytedcliJwts(ALICE))?.regionalCloudJwts).toBeUndefined();
    expect(calls).toHaveLength(6);
  });

  it('renewal force-refreshes the default and every regional token, bypassing the reuse cache', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    const cached = jwtFor('i18n', 7200, 'cached');
    replies = [
      { code: 0, stdout: 'c1\n' }, { code: 0, stdout: 'k1\n' },
      { code: 0, stdout: `${cached}\n` }, { code: 1 }, { code: 1 },
    ];
    await mod.mintBytedcliJwts(ALICE);
    calls.length = 0;
    const renewed = jwtFor('i18n', 7200, 'renewed');
    replies = [
      { code: 0, stdout: 'c2\n' }, { code: 0, stdout: 'k2\n' },
      { code: 0, stdout: `${renewed}\n` }, { code: 1 }, { code: 1 },
    ];
    expect(await mod.renewBytedcliJwts(ALICE)).toEqual({
      cloudJwt: 'c2', codeJwt: 'k2', regionalCloudJwts: { i18n: renewed },
    });
    expect(calls.map(c => c.args)).toEqual([
      ['auth', 'get-bytecloud-jwt-token', '--force-refresh'],
      ['auth', 'get-codebase-jwt-token'],
      ['--site', 'i18n-tt', 'auth', 'get-bytecloud-jwt-token', '--force-refresh'],
      ['--site', 'i18n-bd', 'auth', 'get-bytecloud-jwt-token', '--force-refresh'],
      ['--site', 'us-ttp', 'auth', 'get-bytecloud-jwt-token', '--force-refresh'],
      ['--site', 'cn', 'auth', 'get-bytecloud-jwt-token', '--force-refresh'],
    ]);
    expect(calls.every(c => c.home === mod.bytedcliHomeFor(ALICE))).toBe(true);
  });

  // The wrapper serves `--site cn` with such a default token (renderIdentityEnv),
  // so a separate CN mint would only cost a CLI run per turn and per renewal.
  it('lets a default token that claims CN serve CN: no separate --site cn mint, on a turn or on renewal', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    const cnDefault = jwtFor('cn', 7200, 'default');
    const separateCn = jwtFor('cn', 7200, 'separate');
    const regionalMisses = [{ code: 1 }, { code: 1 }, { code: 1 }];
    replies = [{ code: 0, stdout: `${cnDefault}\n` }, { code: 0, stdout: 'k1\n' }, ...regionalMisses, { code: 0, stdout: `${separateCn}\n` }];
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({ cloudJwt: cnDefault, codeJwt: 'k1' });
    const renewedDefault = jwtFor('cn', 7200, 'renewed');
    replies = [{ code: 0, stdout: `${renewedDefault}\n` }, { code: 0, stdout: 'k2\n' }, ...regionalMisses, { code: 0, stdout: `${separateCn}\n` }];
    expect(await mod.renewBytedcliJwts(ALICE)).toEqual({ cloudJwt: renewedDefault, codeJwt: 'k2' });
    expect(calls.filter(c => c.args[0] === '--site').map(c => c.args[1])).toEqual([
      'i18n-tt', 'i18n-bd', 'us-ttp', 'i18n-tt', 'i18n-bd', 'us-ttp',
    ]);
  });

  it('renewal returns null when the default token cannot be refreshed', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    replies = [{ code: 1, stderr: 'login expired' }];
    expect(await mod.renewBytedcliJwts(ALICE)).toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe('mintBytedcliJwts — a pending login is best-effort, never a hard gate (F-B)', () => {
  async function beginOnce(mod: Awaited<ReturnType<typeof fresh>>) {
    replies = [{
      code: 0,
      stdout: envelope({ verification_uri_complete: 'https://cloud.example.com/a', complete_token: 'tok-1' }),
    }];
    await mod.beginBytedcliLogin(ALICE);
  }

  // The lockout this fixes: a transient blip auto-begins a challenge on the
  // refusal path; the person IS authorized, and must keep working while nobody
  // scans that link.
  it('still mints JWTs when the completion poll is pending and a login exists', async () => {
    const mod = await fresh();
    await beginOnce(mod);
    authorize(mod, ALICE);
    replies = [
      { code: 0, stdout: envelope({ status: 'pending' }) },
      { code: 0, stdout: 'cloud.jwt\n' },
      { code: 0, stdout: 'code.jwt\n' },
    ];
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({ cloudJwt: 'cloud.jwt', codeJwt: 'code.jwt' });
    expect(calls.slice(1).map(c => c.args)).toEqual([
      ['auth', 'login', '--complete', 'tok-1', '--json'],
      ['auth', 'get-bytecloud-jwt-token'],
      ['auth', 'get-codebase-jwt-token'],
      ['--site', 'i18n-tt', 'auth', 'get-bytecloud-jwt-token'],
      ['--site', 'i18n-bd', 'auth', 'get-bytecloud-jwt-token'],
      ['--site', 'us-ttp', 'auth', 'get-bytecloud-jwt-token'],
      ['--site', 'cn', 'auth', 'get-bytecloud-jwt-token'],
    ]);
    // Pending leaves the challenge in place so the link stays usable.
    expect(mod.pendingBytedcliChallenge(ALICE)).toBe('tok-1');
  });

  it('still mints when the completion poll fails terminally, and drops the dead challenge', async () => {
    const mod = await fresh();
    await beginOnce(mod);
    authorize(mod, ALICE);
    replies = [
      { code: 1, stdout: envelope(null, 'error') + JSON.stringify({ error: { code: 'BYTECLOUD_AUTH_LOGIN_EXPIRED', message: 'token expired' } }) + '\n' },
      { code: 0, stdout: 'cloud.jwt\n' },
      { code: 0, stdout: 'code.jwt\n' },
    ];
    // Build the failure envelope properly below instead of the concat above.
    replies[0] = { code: 1, stdout: JSON.stringify({ status: 'error', data: null, error: { code: 'BYTECLOUD_AUTH_LOGIN_EXPIRED', message: 'token expired' } }) + '\n' };
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({ cloudJwt: 'cloud.jwt', codeJwt: 'code.jwt' });
    expect(mod.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  it('refuses (no JWT read at all) when nobody ever authorized, challenge or not', async () => {
    const mod = await fresh();
    await beginOnce(mod);
    replies = [{ code: 0, stdout: envelope({ status: 'pending' }) }];
    expect(await mod.mintBytedcliJwts(ALICE)).toBeNull();
    expect(calls.slice(1).map(c => c.args)).toEqual([
      ['auth', 'login', '--complete', 'tok-1', '--json'],
    ]);
  });

  it('recovers on the same challenge the moment the login lands', async () => {
    const mod = await fresh();
    await beginOnce(mod);
    // Earlier turn: no login yet → nothing.
    replies = [{ code: 0, stdout: envelope({ status: 'pending' }) }];
    expect(await mod.mintBytedcliJwts(ALICE)).toBeNull();
    // Person taps the link; the next turn completes AND mints.
    authorize(mod, ALICE);
    replies = [
      { code: 0, stdout: envelope({ status: 'ok' }) },
      { code: 0, stdout: 'cloud.jwt\n' },
      { code: 0, stdout: 'code.jwt\n' },
    ];
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({ cloudJwt: 'cloud.jwt', codeJwt: 'code.jwt' });
  });
});

describe('clearBytedcliAuth', () => {
  it('forgets that person entirely, pending login included', async () => {
    const mod = await fresh();
    mkdirSync(mod.bytedcliHomeFor(ALICE), { recursive: true });
    writeFileSync(join(mod.bytedcliHomeFor(ALICE), '.botmux-login-challenge'), '{}');

    mod.clearBytedcliAuth(ALICE);
    expect(existsSync(mod.bytedcliHomeFor(ALICE))).toBe(false);
    expect(await mod.hasBytedcliHome(ALICE)).toBe(false);
  });
});


describe('authorization loop regressions', () => {
  async function begin(mod: Awaited<ReturnType<typeof fresh>>) {
    replies = [{ code: 0, stdout: envelope({ verification_uri_complete: 'https://example.test/login', complete_token: 'challenge' }) }];
    await mod.beginBytedcliLogin(ALICE);
  }

  it.each([{ login_status: 'pending' }, { status: 'pending' }])('retains and reuses a pending challenge: %j', async data => {
    const mod = await fresh(); await begin(mod);
    replies = [{ code: 0, stdout: envelope(data) }];
    expect(await mod.completeBytedcliLogin(ALICE, 'challenge')).toEqual({ state: 'pending' });
    expect((await mod.beginBytedcliLogin(ALICE))?.completeToken).toBe('challenge');
    expect(calls.filter(c => c.args.includes('--begin'))).toHaveLength(1);
  });

  it.each([
    { code: 1, stderr: 'network unavailable' },
    { code: 0, stdout: 'malformed output' },
    { code: 0, stdout: envelope({ login_status: 'unexpected' }) },
    { code: 0, stdout: envelope({ login_status: 'success' }, 'error') },
    { code: 0, stdout: envelope({ login_status: 'success' }) },
  ])('does not turn an unverified completion into success or discard its challenge: %j', async reply => {
    const mod = await fresh(); await begin(mod); replies = [reply];
    expect((await mod.completeBytedcliLogin(ALICE, 'challenge')).state).toBe('unavailable');
    expect(mod.pendingBytedcliChallenge(ALICE)).toBe('challenge');
  });

  it('accepts modern success only after the personal provider confirms it', async () => {
    const mod = await fresh(); await begin(mod); authorize(mod, ALICE);
    replies = [{ code: 0, stdout: envelope({ login_status: 'success' }) }];
    expect(await mod.completeBytedcliLogin(ALICE, 'challenge')).toEqual({ state: 'authorized' });
    expect(mod.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  it('does not report exit-zero expiration as authorized', async () => {
    const mod = await fresh(); await begin(mod);
    replies = [{ code: 0, stdout: envelope({ login_status: 'expired' }) }];
    expect((await mod.completeBytedcliLogin(ALICE, 'challenge')).state).toBe('failed');
    expect(mod.pendingBytedcliChallenge(ALICE)).toBeNull();
  });

  it('coalesces simultaneous login attempts for the same user', async () => {
    const mod = await fresh();
    replies = [{ code: 0, stdout: envelope({ verification_uri_complete: 'https://example.test/login', complete_token: 'challenge' }) }];
    const results = await Promise.all(Array.from({ length: 8 }, () => mod.beginBytedcliLogin(ALICE)));
    expect(results.every(r => r?.completeToken === 'challenge')).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it.each([
    { code: 1, stderr: 'provider offline' },
    { code: 0, stdout: 'not JSON' },
    { code: 0, stdout: envelope({ authenticated: false, bytecloud_auth: { status: 'error' } }) },
  ])('distinguishes provider failures from missing authorization: %j', async reply => {
    const mod = await fresh(); authorize(mod, ALICE);
    statuses.set(mod.bytedcliHomeFor(ALICE), reply);
    await expect(mod.mintBytedcliJwts(ALICE)).rejects.toThrow('service unavailable');
    expect(calls).toEqual([]);
  });

  // Seen live while bytedcli upgraded itself mid-call: stdout carried a notice
  // (or a stack trace) next to the token. Injecting that as the JWT makes every
  // call in the turn read "not logged in", so the mint must fail as transient.
  it.each([
    '✓ bytedcli global package auto-upgraded: 0.185.0 -> 0.186.0.\ncloud.jwt.value\n',
    'cloud.jwt.value\nReload bytedcli-related agent skills in existing sessions.\n',
    'cloud.jwt value\n',
  ])('refuses a ByteCloud JWT mixed with other output: %j', async stdout => {
    const mod = await fresh(); authorize(mod, ALICE);
    replies = [{ code: 0, stdout }, { code: 0, stdout: 'code.jwt.value\n' }];
    await expect(mod.mintBytedcliJwts(ALICE)).rejects.toThrow('service unavailable');
  });

  it('drops a Codebase JWT mixed with other output but keeps the ByteCloud identity', async () => {
    const mod = await fresh(); authorize(mod, ALICE);
    replies = [
      { code: 0, stdout: 'cloud.jwt.value\n' },
      { code: 0, stdout: 'Update available\ncode.jwt.value\n' },
      { code: 1 }, { code: 1 }, { code: 1 },
    ];
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({ cloudJwt: 'cloud.jwt.value' });
  });

  it('reports a failed JWT mint as unavailable instead of asking for another login', async () => {
    const mod = await fresh(); authorize(mod, ALICE);
    replies = [{ code: 1, stderr: 'network down' }];
    await expect(mod.mintBytedcliJwts(ALICE)).rejects.toThrow('service unavailable');
  });
});


describe('provider timeout', () => {
  it('settles and releases singleflight even when inherited pipes never close', async () => {
    const mod = await fresh();
    const { spawn } = await import('node:child_process');
    const { PassThrough } = await import('node:stream');
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
    vi.useFakeTimers();
    try {
      const first = mod.startBytedcliLogin(ALICE);
      await vi.advanceTimersByTimeAsync(30_000);
      const timedOut = await first as { state: string; detail: string };
      expect(timedOut.state).toBe('failed');
      expect(timedOut.detail).toContain('timed out');
      expect(timedOut.detail).not.toContain('[bytedcli-auth]');
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(child.stdout.destroyed).toBe(true);
      expect(child.stderr.destroyed).toBe(true);
    } finally { vi.useRealTimers(); }
    replies = [{ code: 0, stdout: envelope({ verification_uri_complete: 'https://example.test/login', complete_token: 'retry' }) }];
    expect((await mod.beginBytedcliLogin(ALICE))?.completeToken).toBe('retry');
  });
});

// Cross-turn reuse. Every turn used to spawn bytedcli six times in a row
// (status, default JWT, Codebase JWT, three regional JWTs) — about 5.5s with
// the real CLI — although bytedcli itself hands back the same disk-cached
// tokens until they near expiry. Reuse is allowed only while every authority
// the per-turn path consults is unchanged: the per-turn login check still
// runs, and its answer (who is logged in, and that login's own expiry marks)
// must be the one the cached tokens were minted under.
describe('mintBytedcliJwts — reuse across turns, never past an authority change', () => {
  const token = (region: string, expInSec: number, tag: string) => [
    Buffer.from('{"alg":"none"}').toString('base64url'),
    Buffer.from(JSON.stringify({ region, exp: Math.floor(Date.now() / 1000) + expInSec, tag })).toString('base64url'),
    'sig',
  ].join('.');
  /** A status envelope as bytedcli 0.185 prints it: who is logged in, and that login's expiry marks. */
  function loggedIn(mod: Awaited<ReturnType<typeof fresh>>, openId: string, login: { username?: string; refresh?: string } = {}) {
    const dir = mod.bytedcliHomeFor(openId);
    mkdirSync(dir, { recursive: true });
    statuses.set(dir, {
      code: 0,
      stdout: envelope({
        authenticated: true, auth_as: 'user',
        bytecloud_auth: {
          site: 'cn', status: 'ready', authType: 'user', authSource: 'login',
          expiresAt: '2030-01-01T02:00:00Z',
          refreshTokenExpiresAt: login.refresh ?? '2030-01-30T00:00:00Z',
          identity: { username: login.username ?? openId, email: `${login.username ?? openId}@example.test` },
        },
      }),
    });
  }
  // What bytedcli 0.185 prints for a site this login has no access to.
  const notAuthenticated = { code: 1, stderr: '✗ Not authenticated\n  Run `bytedcli --site i18n-tt auth login [--begin]` to authenticate for this site' };
  const noRegional = () => [notAuthenticated, notAuthenticated, notAuthenticated];
  const mintedArgs = () => calls.map(c => c.args.join(' '));

  it('reuses the default and Codebase tokens while the same login is in force; the login is still checked every turn', async () => {
    const mod = await fresh();
    loggedIn(mod, ALICE);
    const cloud = token('cn', 7200, 'c1');
    const code = token('', 14 * 86400, 'k1');
    replies = [{ code: 0, stdout: `${cloud}\n` }, { code: 0, stdout: `${code}\n` }, ...noRegional()];
    const first = await mod.mintBytedcliJwts(ALICE);
    expect(first).toEqual({ cloudJwt: cloud, codeJwt: code });
    calls.length = 0; statusCalls.length = 0;
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual(first);
    // Nothing minted: neither the two tokens nor the three regions that just failed.
    expect(calls).toEqual([]);
    expect(statusCalls).toHaveLength(1);
  });

  it('never serves a cached token once the per-turn login check says logged out', async () => {
    const mod = await fresh();
    loggedIn(mod, ALICE);
    replies = [{ code: 0, stdout: `${token('cn', 7200, 'c1')}\n` }, { code: 0, stdout: `${token('', 86400, 'k1')}\n` }, ...noRegional()];
    await mod.mintBytedcliJwts(ALICE);
    statuses.set(mod.bytedcliHomeFor(ALICE), { code: 0, stdout: envelope({ authenticated: false, bytecloud_auth: { status: 'need_login' } }) });
    expect(await mod.mintBytedcliJwts(ALICE)).toBeNull();
  });

  it('re-mints after a revocation by another daemon (durable epoch moved), even when the new login looks the same', async () => {
    const mod = await fresh();
    const epochs = await import('../src/services/cli-auth-epoch.js');
    loggedIn(mod, ALICE);
    replies = [{ code: 0, stdout: `${token('cn', 7200, 'old')}\n` }, { code: 0, stdout: `${token('', 86400, 'old')}\n` }, ...noRegional()];
    await mod.mintBytedcliJwts(ALICE);
    // Another daemon revoked (bump first) and a new login stamped the HOME
    // under the new epoch. The status text is identical on purpose.
    epochs.bumpCliAuthEpoch(ALICE);
    epochs.stampCliAuthEpoch(ALICE, mod.bytedcliHomeFor(ALICE));
    const cloud = token('cn', 7200, 'new');
    calls.length = 0;
    replies = [{ code: 0, stdout: `${cloud}\n` }, { code: 0, stdout: `${token('', 86400, 'new')}\n` }, ...noRegional()];
    expect((await mod.mintBytedcliJwts(ALICE))?.cloudJwt).toBe(cloud);
    expect(mintedArgs()).toContain('auth get-bytecloud-jwt-token');
  });

  it('re-mints after a local revoke and fresh login', async () => {
    const mod = await fresh();
    loggedIn(mod, ALICE);
    replies = [{ code: 0, stdout: `${token('cn', 7200, 'old')}\n` }, { code: 0, stdout: `${token('', 86400, 'old')}\n` }, ...noRegional()];
    await mod.mintBytedcliJwts(ALICE);
    mod.clearBytedcliAuth(ALICE);
    loggedIn(mod, ALICE);
    const cloud = token('cn', 7200, 'new');
    replies = [{ code: 0, stdout: `${cloud}\n` }, { code: 0, stdout: `${token('', 86400, 'new')}\n` }, ...noRegional()];
    expect((await mod.mintBytedcliJwts(ALICE))?.cloudJwt).toBe(cloud);
  });

  it('re-mints when the login in force is a different one (re-login or another account in the same HOME)', async () => {
    const mod = await fresh();
    loggedIn(mod, ALICE);
    replies = [{ code: 0, stdout: `${token('cn', 7200, 'a')}\n` }, { code: 0, stdout: `${token('', 86400, 'a')}\n` }, ...noRegional()];
    await mod.mintBytedcliJwts(ALICE);
    loggedIn(mod, ALICE, { refresh: '2030-02-28T00:00:00Z' });
    const relogin = token('cn', 7200, 'b');
    calls.length = 0;
    replies = [{ code: 0, stdout: `${relogin}\n` }, { code: 0, stdout: `${token('', 86400, 'b')}\n` }, ...noRegional()];
    expect((await mod.mintBytedcliJwts(ALICE))?.cloudJwt).toBe(relogin);
    // A changed login also re-asks the regions it could not mint before.
    expect(mintedArgs().filter(a => a.startsWith('--site'))).toHaveLength(3);
    loggedIn(mod, ALICE, { username: 'someone-else', refresh: '2030-02-28T00:00:00Z' });
    const other = token('cn', 7200, 'c');
    replies = [{ code: 0, stdout: `${other}\n` }, { code: 0, stdout: `${token('', 86400, 'c')}\n` }, ...noRegional()];
    expect((await mod.mintBytedcliJwts(ALICE))?.cloudJwt).toBe(other);
  });

  it('re-mints a token that is about to expire', async () => {
    const mod = await fresh();
    loggedIn(mod, ALICE);
    replies = [{ code: 0, stdout: `${token('cn', 20 * 60, 'short')}\n` }, { code: 0, stdout: `${token('', 86400, 'k')}\n` }, ...noRegional()];
    await mod.mintBytedcliJwts(ALICE);
    const renewed = token('cn', 7200, 'renewed');
    calls.length = 0;
    replies = [{ code: 0, stdout: `${renewed}\n` }];
    expect((await mod.mintBytedcliJwts(ALICE))?.cloudJwt).toBe(renewed);
    expect(mintedArgs()).toEqual(['auth get-bytecloud-jwt-token']);
  });

  it('keeps people apart: another sender never receives the first one\'s cached tokens', async () => {
    const mod = await fresh();
    loggedIn(mod, ALICE, { username: 'same-account' });
    loggedIn(mod, BOB, { username: 'same-account' });
    replies = [{ code: 0, stdout: `${token('cn', 7200, 'alice')}\n` }, { code: 0, stdout: `${token('', 86400, 'alice')}\n` }, ...noRegional()];
    await mod.mintBytedcliJwts(ALICE);
    const bob = token('cn', 7200, 'bob');
    calls.length = 0;
    replies = [{ code: 0, stdout: `${bob}\n` }, { code: 0, stdout: `${token('', 86400, 'bob')}\n` }, ...noRegional()];
    expect((await mod.mintBytedcliJwts(BOB))?.cloudJwt).toBe(bob);
    expect(calls.every(c => c.home === mod.bytedcliHomeFor(BOB))).toBe(true);
  });

  it('asks a region it could not mint again after a while', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const mod = await fresh();
      loggedIn(mod, ALICE);
      replies = [{ code: 0, stdout: `${token('cn', 7200, 'c')}\n` }, { code: 0, stdout: `${token('', 14 * 86400, 'k')}\n` }, ...noRegional()];
      await mod.mintBytedcliJwts(ALICE);
      vi.setSystemTime(Date.now() + 11 * 60_000);
      calls.length = 0;
      replies = noRegional();
      await mod.mintBytedcliJwts(ALICE);
      expect(mintedArgs().filter(a => a.startsWith('--site'))).toHaveLength(3);
    } finally { vi.useRealTimers(); }
  });

  it('renewal is not short-circuited by the cache and the next turn mints again', async () => {
    const mod = await fresh();
    loggedIn(mod, ALICE);
    replies = [{ code: 0, stdout: `${token('cn', 7200, 'c1')}\n` }, { code: 0, stdout: `${token('', 86400, 'k1')}\n` }, ...noRegional()];
    await mod.mintBytedcliJwts(ALICE);
    const renewed = token('cn', 7200, 'c2');
    replies = [{ code: 0, stdout: `${renewed}\n` }, { code: 0, stdout: `${token('', 86400, 'k2')}\n` }, ...noRegional()];
    expect((await mod.renewBytedcliJwts(ALICE))?.cloudJwt).toBe(renewed);
    calls.length = 0;
    const next = token('cn', 7200, 'c3');
    replies = [{ code: 0, stdout: `${next}\n` }, { code: 0, stdout: `${token('', 86400, 'k3')}\n` }];
    expect((await mod.mintBytedcliJwts(ALICE))?.cloudJwt).toBe(next);
  });

  it('a re-login as another account in the same HOME does not keep the first account\'s regional token', async () => {
    const mod = await fresh();
    loggedIn(mod, ALICE, { username: 'account-a' });
    replies = [
      { code: 0, stdout: `${token('cn', 7200, 'a')}\n` }, { code: 0, stdout: `${token('', 86400, 'ka')}\n` },
      { code: 0, stdout: `${token('i18n', 7200, 'A-regional')}\n` }, notAuthenticated, notAuthenticated,
    ];
    await mod.mintBytedcliJwts(ALICE);
    loggedIn(mod, ALICE, { username: 'account-b', refresh: '2030-02-15T00:00:00Z' });
    const bRegional = token('i18n', 7200, 'B-regional');
    replies = [
      { code: 0, stdout: `${token('cn', 7200, 'b')}\n` }, { code: 0, stdout: `${token('', 86400, 'kb')}\n` },
      { code: 0, stdout: `${bRegional}\n` }, notAuthenticated, notAuthenticated,
    ];
    expect((await mod.mintBytedcliJwts(ALICE))?.regionalCloudJwts).toEqual({ i18n: bRegional });
  });

  it('a regional run that failed for no stated reason (timeout, crash) is asked again next turn', async () => {
    const mod = await fresh();
    loggedIn(mod, ALICE);
    replies = [
      { code: 0, stdout: `${token('cn', 7200, 'c')}\n` }, { code: 0, stdout: `${token('', 14 * 86400, 'k')}\n` },
      { code: 1, stderr: '\n[bytedcli-auth] timed out' }, { code: 1 }, notAuthenticated,
    ];
    await mod.mintBytedcliJwts(ALICE);
    calls.length = 0;
    const i18n = token('i18n', 7200, 'recovered');
    replies = [{ code: 0, stdout: `${i18n}\n` }, notAuthenticated];
    expect((await mod.mintBytedcliJwts(ALICE))?.regionalCloudJwts).toEqual({ i18n });
    // The two regions that failed without an answer are asked again; the one
    // that said "not authenticated" is not.
    expect(mintedArgs()).toEqual([
      '--site i18n-tt auth get-bytecloud-jwt-token', '--site i18n-bd auth get-bytecloud-jwt-token',
    ]);
  });

  it('does not reuse anything when the login check names no identity (older bytedcli)', async () => {
    const mod = await fresh();
    authorize(mod, ALICE);
    replies = [{ code: 0, stdout: `${token('cn', 7200, 'a')}\n` }, { code: 0, stdout: `${token('', 86400, 'a')}\n` }, ...noRegional()];
    await mod.mintBytedcliJwts(ALICE);
    const again = token('cn', 7200, 'b');
    calls.length = 0;
    replies = [{ code: 0, stdout: `${again}\n` }, { code: 0, stdout: `${token('', 86400, 'b')}\n` }, ...noRegional()];
    expect((await mod.mintBytedcliJwts(ALICE))?.cloudJwt).toBe(again);
    expect(calls).toHaveLength(5);
  });

  it('refuses a polluted ByteCloud mint without poisoning the cache, then re-mints clean next turn', async () => {
    const mod = await fresh();
    loggedIn(mod, ALICE);
    // Turn 1: an upgrade notice rides along on stdout. The throw happens before
    // the Codebase/regional calls and before the only cache write, so the
    // polluted string can neither be published nor cached.
    replies = [{ code: 0, stdout: `✓ bytedcli global package auto-upgraded\n${token('cn', 7200, 'polluted')}\n` }];
    await expect(mod.mintBytedcliJwts(ALICE)).rejects.toThrow('service unavailable');
    // Turn 2: same login, nothing cached — a full mint runs and succeeds.
    calls.length = 0;
    const clean = token('cn', 7200, 'clean');
    const code = token('', 86400, 'k1');
    replies = [{ code: 0, stdout: `${clean}\n` }, { code: 0, stdout: `${code}\n` }, ...noRegional()];
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({ cloudJwt: clean, codeJwt: code });
    expect(mintedArgs()).toContain('auth get-bytecloud-jwt-token');
  });

  it('drops a polluted Codebase mint without caching it; next turn reuses cloud and re-mints only code', async () => {
    const mod = await fresh();
    loggedIn(mod, ALICE);
    const cloud = token('cn', 7200, 'c1');
    // Turn 1: clean cloud (cached), polluted code (dropped, not cached).
    replies = [
      { code: 0, stdout: `${cloud}\n` },
      { code: 0, stdout: `Update available\n${token('', 86400, 'polluted')}\n` },
      ...noRegional(),
    ];
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({ cloudJwt: cloud });
    // Turn 2: cloud comes from the cache and the regions keep their definite
    // miss; only the Codebase token is asked for again, now clean.
    calls.length = 0;
    const code = token('', 86400, 'k2');
    replies = [{ code: 0, stdout: `${code}\n` }];
    expect(await mod.mintBytedcliJwts(ALICE)).toEqual({ cloudJwt: cloud, codeJwt: code });
    expect(mintedArgs()).toEqual(['auth get-codebase-jwt-token']);
  });
});
