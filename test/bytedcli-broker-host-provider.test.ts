import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBytedcliHostCredentialResolver } from '../src/core/bytedcli-broker-credentials.js';
import { bytedcliHomeFor, serializedCredentialWork } from '../src/services/bytedcli-auth.js';
import { BytedcliExecutor } from '../src/core/bytedcli-executor.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
const platform = { binding: undefined as string | undefined, result: undefined as any, calls: [] as any[] };
vi.mock('../src/core/platform-credential-source.js', () => ({ activePlatformCredentialBindingKey: () => platform.binding,
  platformBindingUrlForTransport: (transport: any) => transport?.mode === 'hosted' ? transport.platformUrl : undefined,
  resolvePlatformIdentity: async (args: any) => { platform.calls.push(args); return platform.result; } }));
beforeEach(() => { platform.binding = undefined; platform.result = undefined; platform.calls.length = 0; });
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function setup(authSource = 'request_jwt') {
  const root = mkdtempSync(join(tmpdir(), 'broker-host-')); roots.push(root); const calls: any[] = [];
  const jwt = `e30.${Buffer.from(JSON.stringify({ region: 'cn', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.signature`;
  let currentJwt = jwt;
  let tokenSequence = 0;
  const accounts = new Map([[jwt, { username: 'person', email: 'person@example.test' }]]);
  const trustedCli = async () => ({ executable: '/trusted/node', prefixArgs: ['/trusted/bytedcli.js'], path: '/trusted:/usr/bin:/bin',
    version: '0.199.0', stillCurrent: () => true });
  const status = { authenticated: true, auth_as: 'user', auth_source: 'bytecloud_auth', token_expires_at: '2099-01-01T00:00:00.000Z' as string | null, bytecloud_auth: {
    site: 'cn', status: 'ready', initialized: true, authSource: 'login', authType: 'user',
    identity: { username: 'person', email: 'person@example.test' }, expiresAt: '2099-01-01T00:00:00.000Z', refreshTokenExpiresAt: '2099-01-31T00:00:00.000Z' } };
  let duringMint = () => {};
  let duringUserinfo = () => {};
  let duringSdk = () => {};
  let afterStatus = () => {};
  const cachedFiles = new Map<string, string>();
  const persistCache = (invocation: any) => {
    const profileIndex = invocation.argv.indexOf('--profile');
    const data = join(invocation.env.HOME, '.local', 'share', 'bytedcli',
      ...(profileIndex >= 0 ? ['profiles', invocation.argv[profileIndex + 1]] : []), 'data');
    const file = join(data, 'jwt.cache.example.test.json');
    if (cachedFiles.get(file) !== currentJwt) {
      mkdirSync(data, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify({ host: 'cache.example.test', token: currentJwt }), { mode: 0o600 });
      cachedFiles.set(file, currentJwt);
    }
  };
  const run = async (invocation: any) => {
    duringSdk();
    calls.push(invocation); expect(invocation.executable).toBe('/trusted/node'); expect(invocation.argv[0]).toBe('/trusted/bytedcli.js');
    expect(invocation.env.NODE_OPTIONS).toBeUndefined(); expect(invocation.env.BYTEDCLI_PROFILE).toBeUndefined();
    expect(invocation.cwd).not.toBe(process.cwd()); expect(invocation.argv).not.toContain(jwt);
    let stdout: string;
    if (invocation.argv.includes('status')) {
      if (status.auth_source === 'session_jwt') persistCache(invocation);
      stdout = JSON.stringify({ status: 'success', data: status });
      afterStatus();
    }
    else if (invocation.argv.includes('get-bytecloud-jwt-token')) { duringMint(); persistCache(invocation); stdout = currentJwt; }
    else {
      const file = invocation.argv[invocation.argv.indexOf('--bytecloud-user-jwt-file') + 1];
      const requestJwt = readFileSync(file, 'utf8');
      expect(accounts.has(requestJwt)).toBe(true); expect(invocation.argv).not.toContain(requestJwt); expect(invocation.env.HOME).not.toBe(root);
      expect(invocation.argv).not.toContain('--profile');
      duringUserinfo();
      stdout = JSON.stringify({ status: 'success', data: { ...accounts.get(requestJwt), auth_source: authSource } });
    }
    return { stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), exitCode: 0 };
  };
  const request = { region: 'cn' as const, signal: new AbortController().signal, recheck: async () => undefined,
    actor: { credentialOpenId: 'ou_host_test_person', verifiedEmail: 'person@example.test', source: 'local' as const } };
  return { root, calls, request, jwt, status, duringMint: (run: () => void) => { duringMint = run; },
    duringSdk: (run: () => void) => { duringSdk = run; },
    afterStatus: (run: () => void) => { afterStatus = run; },
    duringUserinfo: (run: () => void) => { duringUserinfo = run; },
    refreshCachedJwt: () => {
      const account = { username: 'person', email: 'person@example.test' };
      currentJwt = `e30.${Buffer.from(JSON.stringify({ ...account, sequence: ++tokenSequence, region: 'cn', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.signature`;
      accounts.set(currentJwt, account);
    },
    changeCachedAccount: () => {
      const account = { username: 'different', email: 'different@example.test' };
      currentJwt = `e30.${Buffer.from(JSON.stringify({ ...account, region: 'cn', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.signature`;
      accounts.set(currentJwt, account);
    },
    options: { machineHome: root, machineProfile: 'shared', privateRoot: join(root, 'private'), trustedCli, run,
      botConfig: (larkAppId: string) => ({ larkAppId }) } };
}
function cacheFileFor(s: any, kind: 'machine' | 'actor'): string {
  const home = kind === 'machine' ? s.root : bytedcliHomeFor(s.request.actor.credentialOpenId);
  return join(home, '.local', 'share', 'bytedcli', ...(kind === 'machine' ? ['profiles', 'shared'] : []),
    'data', 'jwt.cache.example.test.json');
}
function overrideAfterStatus(s: any, kind: 'machine' | 'actor'): void {
  let changePending = true;
  s.afterStatus(() => {
    if (!changePending) return;
    changePending = false;
    s.status.auth_source = 'bytecloud_jwt_override';
    s.status.token_expires_at = '2099-02-01T00:00:00.000Z';
    writeFileSync(cacheFileFor(s, kind), JSON.stringify({ host: 'cache.example.test', token: 'post-status-change' }), { mode: 0o600 });
  });
}
describe('production host credential assembly through fake SDK only', () => {
  it('keeps three concurrent machine reads within their request deadlines with a stable session JWT cache', async () => {
    vi.useFakeTimers();
    let executor: BytedcliExecutor | undefined;
    try {
      const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
      s.duringSdk(() => vi.advanceTimersByTime(2_000));
      const leases = await createBytedcliHostCredentialResolver(s.options);
      executor = new BytedcliExecutor({ privateRoot: join(s.root, 'requests'), leases,
        trustedCli: s.options.trustedCli, audit: { append: async () => {} },
        run: async () => ({ stdout: Buffer.from('read-result'), stderr: Buffer.alloc(0), exitCode: 0 }) });
      const responses = await Promise.all(['first', 'second', 'third'].map(requestId => executor!.execute({ requestId,
        operation: parseBytedcliOperation(['codebase', 'repo', 'get', 'org/repo']),
        authority: { daemonBootId: 'boot', botAppId: 'app', sessionId: requestId, turnId: 'turn',
          workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'policy', recheck: async () => undefined } })));
      expect(responses.map(response => response.outcome)).toEqual(['completed', 'completed', 'completed']);
      expect(responses.map(response => Buffer.from(response.stdoutBase64, 'base64').toString())).toEqual(['read-result', 'read-result', 'read-result']);
    } finally { await executor?.close(); vi.useRealTimers(); }
  });
  it.each(['machine', 'actor'] as const)('allows verified session JWT refresh during %s mint and later lease checks', async kind => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    if (kind === 'actor') mkdirSync(bytedcliHomeFor(s.request.actor.credentialOpenId), { recursive: true, mode: 0o700 });
    let refreshPending = true;
    s.duringMint(() => {
      if (!refreshPending) return;
      refreshPending = false;
      s.refreshCachedJwt(); s.status.bytecloud_auth.expiresAt = '2099-02-01T00:00:00.000Z';
    });
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver[kind](s.request);
    s.refreshCachedJwt();
    s.status.bytecloud_auth.refreshTokenExpiresAt = '2099-03-01T00:00:00.000Z';
    expect(await lease.stillCurrent()).toBeUndefined();
    expect(lease.accountUsername).toBe('person');
  });
  it.each(['machine', 'actor'] as const)('allows the SDK to populate its same-account session JWT cache during %s mint', async kind => {
    const s = setup();
    if (kind === 'actor') mkdirSync(bytedcliHomeFor(s.request.actor.credentialOpenId), { recursive: true, mode: 0o700 });
    s.duringMint(() => { s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null; });
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver[kind](s.request);
    expect(await lease.stillCurrent()).toBeUndefined();
  });
  it.each(['during-mint', 'after-mint'] as const)('rejects a cached JWT account swap %s while SDK identity and expiry remain unchanged', async phase => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    if (phase === 'during-mint') s.duringMint(s.changeCachedAccount);
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    if (phase === 'during-mint') await expect(resolver.machine(s.request)).rejects.toMatchObject({ code: 'binding_changed' });
    else {
      const lease = await resolver.machine(s.request); s.changeCachedAccount();
      await expect(lease.stillCurrent()).rejects.toMatchObject({ code: 'binding_changed' });
    }
  });
  it.each(['userinfo', 'authority'] as const)('rejects the old lease when it expires while waiting for %s during refreshed-token validation', async waitAt => {
    vi.useFakeTimers();
    try {
      const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
      let authorityWaiting = false;
      s.request.recheck = async () => {
        if (authorityWaiting) { authorityWaiting = false; vi.advanceTimersByTime(20_000); }
        return undefined;
      };
      const resolver = await createBytedcliHostCredentialResolver(s.options);
      const lease = await resolver.machine(s.request);
      vi.advanceTimersByTime(lease.expiresAt - Date.now() - 10_000);
      s.refreshCachedJwt();
      s.duringUserinfo(() => {
        if (waitAt === 'userinfo') vi.advanceTimersByTime(20_000);
        else authorityWaiting = true;
      });
      expect(await lease.stillCurrent()).toBe('authorization_revoked');
    } finally { vi.useRealTimers(); }
  });
  it.each(['machine', 'actor'] as const)('fails closed when the cache account swaps during the userinfo wait after a same-account refresh (%s)', async kind => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    if (kind === 'actor') mkdirSync(bytedcliHomeFor(s.request.actor.credentialOpenId), { recursive: true, mode: 0o700 });
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver[kind](s.request);
    // 同账号刷新产生新令牌并落缓存，迫使下一次 stillCurrent 重新进入 mint/userinfo 代际。
    s.refreshCachedJwt();
    const dataDir = kind === 'machine'
      ? join(s.root, '.local', 'share', 'bytedcli', 'profiles', 'shared', 'data')
      : join(bytedcliHomeFor(s.request.actor.credentialOpenId), '.local', 'share', 'bytedcli', 'data');
    const cacheFile = join(dataDir, 'jwt.cache.example.test.json');
    // 在官方 userinfo 等待窗口内把持久缓存换成另一账号，并让随后的 status 投影反映该账号。
    // 快照代际失配后必须用等待后的新鲜 status 重新锚定，不能沿用等待前的身份放行。
    let swapPending = true;
    s.duringUserinfo(() => {
      if (!swapPending) return;
      swapPending = false;
      s.changeCachedAccount();
      s.status.bytecloud_auth.identity = { username: 'different', email: 'different@example.test' };
      writeFileSync(cacheFile, JSON.stringify({ host: 'cache.example.test', token: 'race-swap' }), { mode: 0o600 });
    });
    expect(await lease.stillCurrent()).toBe('binding_changed');
  });
  it('dispatches zero business calls when pre-dispatch revalidation observes a mid-userinfo cache swap', async () => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver.machine(s.request);
    s.refreshCachedJwt();
    const cacheFile = join(s.root, '.local', 'share', 'bytedcli', 'profiles', 'shared', 'data', 'jwt.cache.example.test.json');
    let swapPending = true;
    s.duringUserinfo(() => {
      if (!swapPending) return;
      swapPending = false;
      s.changeCachedAccount();
      s.status.bytecloud_auth.identity = { username: 'different', email: 'different@example.test' };
      writeFileSync(cacheFile, JSON.stringify({ host: 'cache.example.test', token: 'race-swap' }), { mode: 0o600 });
    });
    let businessCalls = 0;
    const executor = new BytedcliExecutor({ privateRoot: join(s.root, 'requests'),
      leases: { machine: async () => lease, actor: async () => { throw new Error('unused actor lease'); } } as any,
      trustedCli: s.options.trustedCli, audit: { append: async () => {} },
      run: async () => { businessCalls += 1; return { stdout: Buffer.from('read-result'), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    try {
      const response = await executor.execute({ requestId: 'r2-race-exec-4777',
        operation: parseBytedcliOperation(['codebase', 'repo', 'get', 'org/repo']),
        authority: { daemonBootId: 'boot', botAppId: 'app', sessionId: 'r2race', turnId: 'turn',
          workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'policy', recheck: async () => undefined } } as any);
      expect(businessCalls).toBe(0);
      expect(response.outcome).toBe('rejected');
      expect(response.errorCode).toBe('binding_changed');
    } finally { await executor.close(); }
  });
  it.each(['machine', 'actor'] as const)('rejects a mid-userinfo account swap when status keeps the old identity (%s)', async kind => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    if (kind === 'actor') mkdirSync(bytedcliHomeFor(s.request.actor.credentialOpenId), { recursive: true, mode: 0o700 });
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver[kind](s.request);
    s.refreshCachedJwt();
    let swapPending = true;
    s.duringUserinfo(() => {
      if (!swapPending) return;
      swapPending = false;
      s.changeCachedAccount();
      writeFileSync(cacheFileFor(s, kind), JSON.stringify({ host: 'cache.example.test', token: 'hidden-account-swap' }), { mode: 0o600 });
    });
    await expect(lease.stillCurrent()).rejects.toMatchObject({ code: 'binding_changed' });
  });
  it('dispatches zero business calls for the original mid-userinfo swap with an unchanged status identity', async () => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver.machine(s.request);
    s.refreshCachedJwt();
    let swapPending = true;
    s.duringUserinfo(() => {
      if (!swapPending) return;
      swapPending = false;
      s.changeCachedAccount();
      writeFileSync(cacheFileFor(s, 'machine'), JSON.stringify({ host: 'cache.example.test', token: 'hidden-account-swap' }), { mode: 0o600 });
    });
    let businessCalls = 0;
    const executor = new BytedcliExecutor({ privateRoot: join(s.root, 'requests'),
      leases: { machine: async () => lease, actor: async () => { throw new Error('unused actor lease'); } } as any,
      trustedCli: s.options.trustedCli, audit: { append: async () => {} },
      run: async () => { businessCalls += 1; return { stdout: Buffer.from('read-result'), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    try {
      const response = await executor.execute({ requestId: 'r3-original-race-exec-4777',
        operation: parseBytedcliOperation(['codebase', 'repo', 'get', 'org/repo']),
        authority: { daemonBootId: 'boot', botAppId: 'app', sessionId: 'r3original', turnId: 'turn',
          workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'policy', recheck: async () => undefined } } as any);
      expect(businessCalls).toBe(0);
      expect(response.outcome).toBe('rejected');
      expect(response.errorCode).toBe('binding_changed');
    } finally { await executor.close(); }
  });
  it.each(['machine', 'actor'] as const)('rejects a provider override immediately after the status response (%s)', async kind => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    if (kind === 'actor') mkdirSync(bytedcliHomeFor(s.request.actor.credentialOpenId), { recursive: true, mode: 0o700 });
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver[kind](s.request);
    overrideAfterStatus(s, kind);
    expect(await lease.stillCurrent()).toBe('binding_changed');
  });
  it.each(['machine', 'actor'] as const)('dispatches zero %s business calls for an override immediately after status', async kind => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    if (kind === 'actor') mkdirSync(bytedcliHomeFor(s.request.actor.credentialOpenId), { recursive: true, mode: 0o700 });
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver[kind](s.request);
    overrideAfterStatus(s, kind);
    let businessCalls = 0;
    const unused = async () => { throw new Error('unused lease kind'); };
    const leases = kind === 'machine' ? { machine: async () => lease, actor: unused } : { machine: unused, actor: async () => lease };
    const executor = new BytedcliExecutor({ privateRoot: join(s.root, 'requests'), leases: leases as any,
      trustedCli: s.options.trustedCli, audit: { append: async () => {} },
      run: async () => { businessCalls += 1; return { stdout: Buffer.from('result'), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    try {
      const operation = kind === 'machine' ? parseBytedcliOperation(['codebase', 'repo', 'get', 'org/repo'])
        : parseBytedcliOperation(['codebase', 'mr', 'close', '1', '--repo', 'org/repo']);
      const response = await executor.execute({ requestId: `mid-status-${kind}-4777`, operation,
        authority: { daemonBootId: 'boot', botAppId: 'app', sessionId: `mid-${kind}`, turnId: 'turn',
          workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'policy', recheck: async () => undefined,
          ...(kind === 'actor' ? { actor: s.request.actor } : {}) } } as any);
      expect(businessCalls).toBe(0);
      expect(response.outcome).toBe('rejected');
      expect(response.errorCode).toBe('binding_changed');
    } finally { await executor.close(); }
  });
  it.each(['logout', 'override'] as const)('uses the latest complete generation when it becomes %s', async change => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver.machine(s.request);
    s.refreshCachedJwt();
    let changePending = true;
    s.duringUserinfo(() => {
      if (!changePending) return;
      changePending = false;
      if (change === 'logout') s.status.authenticated = false;
      else { s.status.auth_source = 'bytecloud_jwt_override'; s.status.token_expires_at = '2099-02-01T00:00:00.000Z'; }
      writeFileSync(cacheFileFor(s, 'machine'), JSON.stringify({ host: 'cache.example.test', token: 'generation-change' }), { mode: 0o600 });
    });
    expect(await lease.stillCurrent()).toBe('binding_changed');
  });
  it.each(['machine', 'actor'] as const)('re-runs a complete generation after a same-account refresh during userinfo (%s)', async kind => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    if (kind === 'actor') mkdirSync(bytedcliHomeFor(s.request.actor.credentialOpenId), { recursive: true, mode: 0o700 });
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver[kind](s.request);
    s.refreshCachedJwt();
    let refreshPending = true;
    s.duringUserinfo(() => {
      if (!refreshPending) return;
      refreshPending = false;
      s.refreshCachedJwt();
      writeFileSync(cacheFileFor(s, kind), JSON.stringify({ host: 'cache.example.test', token: 'same-account-refresh' }), { mode: 0o600 });
    });
    const callsBefore = s.calls.length;
    expect(await lease.stillCurrent()).toBeUndefined();
    const retried = s.calls.slice(callsBefore);
    expect(retried.filter(call => call.argv.includes('status')).length).toBeGreaterThanOrEqual(2);
    expect(retried.filter(call => call.argv.includes('userinfo')).length).toBeGreaterThanOrEqual(2);
  });
  it('re-runs official userinfo on retry even when mint returns the same JWT', async () => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver.machine(s.request);
    const cacheFile = cacheFileFor(s, 'machine');
    writeFileSync(cacheFile, JSON.stringify({ host: 'cache.example.test', token: 'before-generation' }), { mode: 0o600 });
    let mintWritePending = true;
    s.duringMint(() => {
      if (!mintWritePending) return;
      mintWritePending = false;
      writeFileSync(cacheFile, JSON.stringify({ host: 'cache.example.test', token: 'mint-write' }), { mode: 0o600 });
    });
    const callsBefore = s.calls.length;
    expect(await lease.stillCurrent()).toBeUndefined();
    const retried = s.calls.slice(callsBefore);
    expect(retried.filter(call => call.argv.includes('status')).length).toBeGreaterThanOrEqual(2);
    expect(retried.filter(call => call.argv.includes('userinfo')).length).toBeGreaterThan(0);
  });
  it('uses official verification without reusable cache metadata instead of rejecting the login', async () => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver.machine(s.request);
    chmodSync(cacheFileFor(s, 'machine'), 0o666);
    s.refreshCachedJwt();
    expect(await lease.stillCurrent()).toBeUndefined();
  });
  it('fails closed within bounded generations when every userinfo wait changes the cache again', async () => {
    const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver.machine(s.request);
    s.refreshCachedJwt();
    let changes = 0;
    s.duringUserinfo(() => {
      changes += 1;
      if (changes > 4) throw new Error('probe observed an unbounded generation loop');
      s.refreshCachedJwt();
      writeFileSync(cacheFileFor(s, 'machine'), JSON.stringify({ host: 'cache.example.test', token: `change-${changes}` }), { mode: 0o600 });
    });
    await expect(lease.stillCurrent()).rejects.toMatchObject({ code: 'binding_changed' });
    expect(changes).toBe(3);
  });
  it('rechecks the original lease expiry after a complete generation retry', async () => {
    vi.useFakeTimers();
    try {
      const s = setup(); s.status.auth_source = 'session_jwt'; s.status.token_expires_at = null;
      const resolver = await createBytedcliHostCredentialResolver(s.options);
      const lease = await resolver.machine(s.request);
      vi.advanceTimersByTime(lease.expiresAt - Date.now() - 10_000);
      s.refreshCachedJwt();
      let refreshPending = true;
      s.duringUserinfo(() => {
        if (!refreshPending) return;
        refreshPending = false;
        vi.advanceTimersByTime(20_000);
        s.refreshCachedJwt();
        writeFileSync(cacheFileFor(s, 'machine'), JSON.stringify({ host: 'cache.example.test', token: 'expiry-retry' }), { mode: 0o600 });
      });
      expect(await lease.stillCurrent()).toBe('authorization_revoked');
    } finally { vi.useRealTimers(); }
  });
  it.each(['machine', 'actor'] as const)('allows same-account refresh during %s mint and later lease checks', async kind => {
    const s = setup();
    if (kind === 'actor') mkdirSync(bytedcliHomeFor(s.request.actor.credentialOpenId), { recursive: true, mode: 0o700 });
    s.duringMint(() => { s.status.bytecloud_auth.expiresAt = '2099-02-01T00:00:00.000Z'; s.status.token_expires_at = '2099-02-01T00:00:00.000Z'; });
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver[kind](s.request);
    s.status.bytecloud_auth.expiresAt = '2099-03-01T00:00:00.000Z';
    s.status.token_expires_at = '2099-03-01T00:00:00.000Z';
    expect(await lease.stillCurrent()).toBeUndefined();
    expect(lease.source).toBe(kind === 'machine' ? 'machine' : 'local');
  });
  it.each(['during-mint', 'after-mint'] as const)('rejects an effective provider override %s even when SDK identity stays unchanged', async phase => {
    const s = setup();
    const switchProvider = () => { s.status.auth_source = 'bytecloud_jwt_override'; s.status.token_expires_at = '2099-02-01T00:00:00.000Z'; };
    if (phase === 'during-mint') s.duringMint(switchProvider);
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    if (phase === 'during-mint') await expect(resolver.machine(s.request)).rejects.toMatchObject({ code: 'binding_changed' });
    else { const lease = await resolver.machine(s.request); switchProvider(); expect(await lease.stillCurrent()).toBe('binding_changed'); }
  });
  it('retains expiry-sensitive checks for alternate sources whose effective account is absent from status', async () => {
    const s = setup(); s.status.auth_source = 'bytecloud_jwt_override';
    const resolver = await createBytedcliHostCredentialResolver(s.options); const lease = await resolver.machine(s.request);
    s.status.token_expires_at = '2099-02-01T00:00:00.000Z';
    expect(await lease.stillCurrent()).toBe('binding_changed');
  });
  it('keeps expiry-sensitive binding when auth_source is absent but expiry marks exist', async () => {
    const s = setup();
    delete (s.status as { auth_source?: string }).auth_source;
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver.machine(s.request);
    s.status.token_expires_at = '2099-02-01T00:00:00.000Z';
    expect(await lease.stillCurrent()).toBe('binding_changed');
  });
  it('fails closed when auth_source and every expiry mark are absent', async () => {
    const s = setup();
    delete (s.status as { auth_source?: string }).auth_source;
    delete (s.status as { token_expires_at?: string }).token_expires_at;
    delete (s.status.bytecloud_auth as { expiresAt?: string }).expiresAt;
    delete (s.status.bytecloud_auth as { refreshTokenExpiresAt?: string }).refreshTokenExpiresAt;
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    await expect(resolver.machine(s.request)).rejects.toMatchObject({ code: 'machine_auth_required' });
  });
  it.each(['account', 'site', 'provider', 'logout'] as const)('rejects a %s change after mint', async change => {
    const s = setup(); const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver.machine(s.request);
    if (change === 'account') s.status.bytecloud_auth.identity.email = 'other@example.test';
    if (change === 'site') s.status.bytecloud_auth.site = 'other-site';
    if (change === 'provider') s.status.bytecloud_auth.authSource = 'other-provider';
    if (change === 'logout') s.status.authenticated = false;
    expect(await lease.stillCurrent()).toBe('binding_changed');
  });
  it('rejects an account switch during mint and status without an account', async () => {
    const s = setup(); s.duringMint(() => { s.status.bytecloud_auth.identity.username = 'other'; });
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    await expect(resolver.machine(s.request)).rejects.toMatchObject({ code: 'binding_changed' });
    s.status.bytecloud_auth.identity = { username: '', email: '' };
    await expect(resolver.machine(s.request)).rejects.toMatchObject({ code: 'machine_auth_required' });
  });
  it('uses the shared host profile only for mint and verifies its exact token in a fresh HOME', async () => {
    const s = setup(); const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver.machine(s.request); expect(lease.kind).toBe('machine'); expect(lease.accountFingerprint).toMatch(/^sha256:/);
    const mint = s.calls.find(call => call.argv.includes('get-bytecloud-jwt-token'));
    expect(mint.env.HOME).toBe(s.root); expect(mint.argv.slice(mint.argv.indexOf('--profile'), mint.argv.indexOf('--profile') + 2)).toEqual(['--profile', 'shared']);
    expect(s.calls.some(call => call.argv.includes('login'))).toBe(false);
    expect(platform.calls).toEqual([]);
  });
  it('rejects provider userinfo that did not use the request identity', async () => {
    const s = setup('bytecloud_auth'); const resolver = await createBytedcliHostCredentialResolver(s.options);
    await expect(resolver.machine(s.request)).rejects.toMatchObject({ code: 'actor_identity_unverified' });
  });
  it('waits behind the existing local login/revoke queue before consulting the provider', async () => {
    const s = setup(); const home = bytedcliHomeFor(s.request.actor.credentialOpenId); mkdirSync(home, { recursive: true, mode: 0o700 });
    let release!: () => void; const gate = new Promise<void>(resolve => release = resolve);
    const existing = serializedCredentialWork(s.request.actor.credentialOpenId, async () => { await gate; });
    const resolver = await createBytedcliHostCredentialResolver(s.options); const lease = resolver.actor(s.request);
    await new Promise(resolve => setTimeout(resolve, 10)); expect(s.calls).toEqual([]);
    release(); await existing; expect((await lease).source).toBe('local');
    expect(s.calls.find(call => call.argv.includes('get-bytecloud-jwt-token')).env.HOME).toBe(home);
  });
  it('requests only the frozen delegated CN platform identity and verifies its returned token', async () => {
    const s = setup(); platform.binding = 'binding'; platform.result = { state: 'granted', bindingKey: 'binding', unionId: 'on_delegated_person',
      expiresAt: Date.now() + 60_000, identity: { tool: 'bytedcli', cloudJwt: 'wrong-default', regionalCloudJwts: { cn: s.jwt } } };
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    const lease = await resolver.actor({ ...s.request, botAppId: 'app', sessionId: 'session', identityTurnId: 'frozen-identity-turn',
      actor: { ...s.request.actor, source: 'platform', unionId: 'on_delegated_person' } });
    expect(lease.source).toBe('platform'); expect(lease.jwt).toBe(s.jwt);
    expect(platform.calls).toEqual([{ botConfig: { larkAppId: 'app' }, tool: 'bytedcli', sessionId: 'session',
      turnId: 'frozen-identity-turn', cloudJwtRegions: ['cn'], unionId: 'on_delegated_person', signal: s.request.signal }]);
    expect(s.calls).toHaveLength(1); expect(s.calls[0].argv).toContain('userinfo');
  });
  it('returns missing personal auth without probing either local or machine credentials when platform refuses', async () => {
    const s = setup(); platform.binding = 'binding'; platform.result = { state: 'not_authorized', consent: false };
    const resolver = await createBytedcliHostCredentialResolver(s.options);
    await expect(resolver.actor({ ...s.request, botAppId: 'app', sessionId: 'session', actor: { ...s.request.actor, source: 'auto' } }))
      .rejects.toMatchObject({ code: 'actor_auth_required' });
    expect(s.calls).toEqual([]);
  });
  it.each([{state:'unavailable',detail:'temporary outage'},{state:'unbound'},
    {state:'granted',identity:{tool:'lark-cli'}}])('does not classify platform failure %j as a missing personal login',async result=>{
    const s=setup();platform.binding='binding';platform.result=result;
    const resolver=await createBytedcliHostCredentialResolver(s.options);
    await expect(resolver.actor({...s.request,botAppId:'app',sessionId:'session',actor:{...s.request.actor,source:'auto'}}))
      .rejects.toMatchObject({code:'executor_unavailable'});
    expect(s.calls).toEqual([]);
  });
});

it('personal status projection uses the trusted minimal-env host runner without exposing provider bodies',async()=>{
 const s=setup();mkdirSync(bytedcliHomeFor(s.request.actor.credentialOpenId),{recursive:true,mode:0o700});
 const resolver=await createBytedcliHostCredentialResolver(s.options);
 const {runBytedcliSafeCommand}=await import('../src/core/bytedcli-safe-commands.js');
 const {parseBytedcliOperation}=await import('../src/core/bytedcli-operation-policy.js');
 const response=await runBytedcliSafeCommand({requestId:'safe-status',operation:parseBytedcliOperation(['auth','userinfo']),
  authority:{daemonBootId:'b',botAppId:'app',sessionId:'s',turnId:'t',workerGeneration:1,dispatchAttempt:0,policyFingerprint:'p',actor:s.request.actor,recheck:async()=>undefined}},async()=>resolver);
 expect(JSON.parse(Buffer.from(response.stdoutBase64,'base64').toString())).toEqual({state:'authorized',identity:'actor',source:'local',email:'person@example.test'});
 expect(s.calls.filter(call=>call.argv.includes('status')).every(call=>call.env.HOME===bytedcliHomeFor(s.request.actor.credentialOpenId))).toBe(true);
 expect(s.calls.every(call=>!call.argv.includes('--profile')&&!call.argv.includes('login')&&!call.argv.includes('logout'))).toBe(true);
 expect(response.stdoutBase64).not.toContain(Buffer.from(s.jwt).toString('base64'));
 expect(platform.calls).toEqual([]);
});
