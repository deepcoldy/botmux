import { afterEach, describe, expect, it, vi } from 'vitest';
import { fstatSync, fsyncSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliExecutor, type BytedcliFrozenAuthority } from '../src/core/bytedcli-executor.js';
import { BytedcliBrokerAudit } from '../src/core/bytedcli-broker-audit.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { spawnSync } from 'node:child_process';
import { createGitPushHostRunner, discoverGitPushRuntime } from '../src/core/git-push-host.js';
import { runBoundedBytedcliChild, type BytedcliChildInvocation } from '../src/core/bytedcli-broker-process.js';
import type { BytedcliAuditRecord, BytedcliAuditSink } from '../src/core/bytedcli-broker-audit.js';
import { resolveBytedcliAuthority, type BytedcliAuthorityDependencies } from '../src/core/bytedcli-broker-authority.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { runGitPushClient } from '../src/cli/git-push.js';
import { createServer, type Server } from 'node:http';
import type { BytedcliOperation } from '../src/core/bytedcli-operation-policy.js';

const roots: string[] = [], servers: Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function directory() { const root = mkdtempSync(join(tmpdir(), 'git-adversarial-')); roots.push(root); return root; }
function authority() {
  return { daemonBootId: 'boot', botAppId: 'app', sessionId: 'session', turnId: 'turn', identityTurnId: 'identity',
    workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'policy', gitHost: 'code.example.com',
    actor: { verifiedEmail: 'person@example.test', credentialOpenId: 'ou_person', source: 'local' as const }, recheck: async () => undefined };
}
const operation = () => parseBytedcliOperation(['botmux-git', 'push', '--repo', 'ecom/mix', '--branch', 'topic/test', '--commit', 'a'.repeat(40)]);
function gate() { let release!: () => void; const promise = new Promise<void>(resolve => release = resolve); return { promise, release }; }
function authorityFixture(op: BytedcliOperation, gitHost?: string) {
  const procStart = readProcessStartIdentity(process.pid)!;
  const ds: any = { session: { sessionId: 'session', status: 'active', backendType: 'tmux' }, larkAppId: 'app', chatId: 'chat', workerGeneration: 1,
    worker: { pid: process.pid, killed: false }, localProcessAttestation: { backendType: 'tmux', workerGeneration: 1, cliPid: process.pid, cliProcStart: procStart },
    managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'turn', identityTurnId: 'identity',
      trustedCaller: { senderType: 'user', requestUserOpenId: 'ou_person' }, callerOpenId: 'ou_person', preexistingProcessIdentities: [`${process.pid}:${procStart}`] } };
  let policy = { enabled: true, tools: ['bytedcli'], bytecloudExecution: 'read-machine-write-actor' as const, credentialSource: 'local' as const, gitHost };
  let identityLookups = 0;
  const deps: BytedcliAuthorityDependencies = { daemonBootId: 'boot', dataDir: directory(), findSession: id => id === 'session' ? ds : undefined,
    policy: () => policy, contains: () => true, canTalk: () => true, identity: async (_app, id) => { identityLookups++; return { openId: id, email: 'person@example.test' }; },
    unionIdentity: async () => undefined, schedule: () => undefined, authEpoch: () => 0, bindingKey: () => 'binding' };
  return { resolve: () => resolveBytedcliAuthority(deps, 'session', { pid: process.pid, procStart }, op),
    changeHost: (host: string) => { policy = { ...policy, gitHost: host }; }, identityLookups: () => identityLookups };
}
function fixture(options: { hook?: (command: string, phase: 'before' | 'after', invocation: BytedcliChildInvocation) => Promise<void>;
  audit?: (root: string) => BytedcliAuditSink } = {}) {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
  const root = directory(), source = directory(), remote = directory();
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args],
      { cwd, env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr); return result.stdout.trim();
  };
  git(source, 'init', '-b', 'master'); git(remote, 'init', '--bare');
  writeFileSync(join(source, 'file.txt'), 'base'); git(source, 'add', '.'); git(source, 'commit', '-m', 'base');
  const base = git(source, 'rev-parse', 'HEAD'); git(source, 'push', remote, 'master');
  writeFileSync(join(source, 'file.txt'), 'new'); git(source, 'add', '.'); git(source, 'commit', '-m', 'new');
  const commit = git(source, 'rev-parse', 'HEAD');
  const bundled = spawnSync('/usr/bin/git', ['bundle', 'create', '--version=2', '-', 'HEAD', '^' + base], { cwd: source });
  if (bundled.status !== 0) throw new Error(bundled.stderr.toString());
  const op = (branch = 'topic/test') => parseBytedcliOperation(['botmux-git', 'push', '--repo', 'ecom/mix', '--branch', branch,
    '--commit', commit, '--body-file', 'bundle'], { files: [{ id: 'bundle', dataBase64: bundled.stdout.toString('base64') }] });
  let revoked = false, dispatches = 0; const providers: string[] = [], auditRecords: BytedcliAuditRecord[] = [], transportUrls: string[] = [], commands: string[] = [];
  const realAudit = options.audit?.(root) ?? new BytedcliBrokerAudit(join(root, 'audit'));
  const lease = { jwt: 'actor-secret', kind: 'actor' as const, region: 'cn' as const, expiresAt: Date.now() + 120_000,
    accountFingerprint: 'sha256:actor', source: 'local' as const, stillCurrent: async () => revoked ? 'authorization_revoked' as const : undefined };
  const run = async (invocation: BytedcliChildInvocation) => {
    if (invocation.argv.includes('get-codebase-jwt-token')) {
      commands.push('exchange');
      await options.hook?.('exchange', 'before', invocation);
      const result = { stdout: Buffer.from('{"data":{"jwt":"code-secret"}}'), stderr: Buffer.alloc(0), exitCode: 0 };
      await options.hook?.('exchange', 'after', invocation); return result;
    }
    const args = [...invocation.argv];
    const command = ['push', 'fetch', 'init', 'bundle', 'cat-file'].find(value => args.includes(value))!;
    commands.push(command); transportUrls.push(...args.filter(arg => arg.startsWith('https://')));
    if (args.some(arg => arg.startsWith('https://') && arg !== 'https://code.example.com/ecom/mix.git')) throw new Error('unapproved test transport');
    await options.hook?.(command, 'before', invocation);
    args.splice(args.indexOf('--remount-ro'), 0, '--bind', remote, remote);
    for (let i = 0; i < args.length; i++) {
      if (args[i] === 'https://code.example.com/ecom/mix.git') args[i] = remote;
      if (args[i] === 'GIT_ALLOW_PROTOCOL' && args[i + 1] === 'https') args[i + 1] = 'file';
    }
    const result = await runBoundedBytedcliChild({ ...invocation, argv: args,
      ...(invocation.onDispatch ? { onDispatch: () => { dispatches++; invocation.onDispatch!(); } } : {}) });
    await options.hook?.(command, 'after', invocation); return result;
  };
  const hostGit = createGitPushHostRunner({ git: discoverGitPushRuntime(), run });
  const executor = new BytedcliExecutor({ privateRoot: join(root, 'requests'),
    trustedCli: async () => ({ executable: '/usr/bin/true', path: '/usr/bin:/bin', protectedPaths: ['/usr/bin/true'], version: '0.199.0', stillCurrent: () => true }),
    leases: { machine: async () => { providers.push('machine'); throw new Error('machine lease must not be used'); },
      actor: async () => { providers.push('actor'); return lease; } },
    audit: { append: async record => { auditRecords.push(record); await realAudit.append(record); } }, hostGit });
  const auth = authority();
  const request = (id = 'request', branch = 'topic/test') => ({ requestId: id, operation: op(branch), authority: auth });
  const head = (branch = 'topic/test') => {
    const result = spawnSync('/usr/bin/git', ['rev-parse', '--verify', 'refs/heads/' + branch], { cwd: remote, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  return { root, source, remote, commit, git, executor, request, head, providers, auditRecords, transportUrls, commands, dispatches: () => dispatches, revoke: () => { revoked = true; } };
}

async function serverFor(f: ReturnType<typeof fixture>, auth: BytedcliFrozenAuthority) {
  let calls = 0;
  const server = createServer((req, res) => {
    let text = ''; req.on('data', data => { text += data; });
    req.on('end', async () => {
      calls++; const body = JSON.parse(text);
      const operation = parseBytedcliOperation(body.argv, body.inputs);
      const result = await f.executor.execute({ requestId: body.requestId, authority: auth, operation });
      res.end(JSON.stringify(result));
    });
  });
  servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as { port: number }).port, calls: () => calls };
}

describe.skipIf(process.platform !== 'linux')('Git push persistent state boundaries', () => {
  it('persists the real Git resource tuple before dispatch and preserves it in the result', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
    const root = directory(), auditRoot = join(root, 'audit'); let dispatches = 0;
    const lease = { jwt: 'actor-secret', kind: 'actor' as const, region: 'cn' as const, expiresAt: Date.now() + 120_000,
      accountFingerprint: 'sha256:actor', source: 'local' as const, stillCurrent: async () => undefined };
    const executor = new BytedcliExecutor({ privateRoot: join(root, 'requests'), audit: new BytedcliBrokerAudit(auditRoot),
      trustedCli: async () => ({ executable: '/usr/bin/true', path: '/usr/bin:/bin', version: '0.199.0', stillCurrent: () => true }),
      leases: { machine: async () => { throw new Error('machine lease must not be used'); }, actor: async () => lease },
      hostGit: async input => { input.onDispatch(); dispatches++; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; } });
    const request = { requestId: 'real-audit', authority: authority(), operation: operation() };
    const result = await executor.execute(request);
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(dispatches).toBe(1);
    const records = readdirSync(join(auditRoot, 'records')).map(name => JSON.parse(readFileSync(join(auditRoot, 'records', name), 'utf8')));
    expect(records.map(record => record.phase).sort()).toEqual(['intent', 'result']);
    expect(records.every(record => JSON.stringify(record.resources) === JSON.stringify(request.operation.resources))).toBe(true);
    await executor.close();
  });
  it('withholds remote dispatch when the actor revokes authorization while fetch is finishing', async () => {
    const entered = gate(), held = gate();
    const f = fixture({ hook: async (command, phase) => { if (command === 'fetch' && phase === 'after') { entered.release(); await held.promise; } } });
    const pending = f.executor.execute(f.request()); await entered.promise;
    try { f.revoke(); } finally { held.release(); }
    expect(await pending).toMatchObject({ outcome: 'rejected', errorCode: 'authorization_revoked' });
    expect(f.dispatches()).toBe(0); expect(f.head()).toBeUndefined();
    expect(f.providers).toEqual(['actor']);
    await f.executor.close();
  });
  it('keeps the successful remote write uncertain and deduplicated after revocation before output release', async () => {
    const entered = gate(), held = gate();
    const f = fixture({ hook: async (command, phase) => { if (command === 'push' && phase === 'after') { entered.release(); await held.promise; } } });
    const request = f.request(), pending = f.executor.execute(request); await entered.promise;
    try { expect(f.head()).toBe(f.commit); f.revoke(); } finally { held.release(); }
    expect(await pending).toMatchObject({ outcome: 'write_outcome_unknown', stdoutBase64: '', stderrBase64: '' });
    expect(await f.executor.execute(request)).toMatchObject({ outcome: 'write_outcome_unknown' });
    expect(f.dispatches()).toBe(1); await f.executor.close();
  });
  it('does not dispatch after an intent file is written but its fsync fails; a fresh explicit request can recover', async () => {
    let fail = true;
    const f = fixture({ audit: root => new BytedcliBrokerAudit(join(root, 'audit'), fd => {
      if (fail && fstatSync(fd).isFile()) throw new Error('simulated intent fsync failure'); fsyncSync(fd);
    }) });
    const request = f.request();
    expect(await f.executor.execute(request)).toMatchObject({ outcome: 'rejected', errorCode: 'audit_unavailable' });
    expect(f.dispatches()).toBe(0); expect(f.head()).toBeUndefined();
    expect(readdirSync(join(f.root, 'audit', 'records')).some(name => name.endsWith('.pending'))).toBe(true);
    fail = false;
    expect(await f.executor.execute(request)).toMatchObject({ outcome: 'rejected' });
    expect(await f.executor.execute(f.request('repaired'))).toMatchObject({ outcome: 'completed' });
    expect(f.head()).toBe(f.commit); expect(f.dispatches()).toBe(1); await f.executor.close();
  });
  it('retains the durable intent and never redispatches after result file fsync fails following a real push', async () => {
    let phase: 'intent' | 'result' = 'intent';
    const f = fixture({ audit: root => {
      const persistent = new BytedcliBrokerAudit(join(root, 'audit'), fd => {
        if (phase === 'result' && fstatSync(fd).isFile()) throw new Error('simulated result fsync failure'); fsyncSync(fd);
      });
      return { append: async record => { phase = record.phase; await persistent.append(record); } };
    } });
    const request = f.request();
    expect(await f.executor.execute(request)).toMatchObject({ outcome: 'write_outcome_unknown' });
    expect(f.head()).toBe(f.commit); expect(f.dispatches()).toBe(1);
    const files = readdirSync(join(f.root, 'audit', 'records'));
    expect(files.filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(f.root, 'audit', 'records', name), 'utf8')).phase)).toEqual(['intent']);
    expect(files.some(name => name.endsWith('.pending'))).toBe(true);
    expect(await f.executor.execute(request)).toMatchObject({ outcome: 'write_outcome_unknown' });
    expect(f.dispatches()).toBe(1); await f.executor.close();
  });
  it('holds the write quota after timeout until the long host operation settles, including identical retries', async () => {
    const entered = gate(), held = gate(); let hold = true;
    const f = fixture({ hook: async (command, phase) => { if (hold && command === 'push' && phase === 'after') { entered.release(); await held.promise; } } });
    const request = f.request(); request.operation = { ...request.operation, timeoutMs: 1000 };
    const pending = f.executor.execute(request); await entered.promise;
    const duplicate = f.executor.execute(request);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ outcome: 'write_outcome_unknown' });
    expect(await duplicate).toMatchObject({ outcome: 'write_outcome_unknown' });
    const next = f.executor.execute(f.request('queued', 'topic/next'));
    await vi.advanceTimersByTimeAsync(4999);
    expect(f.providers).toEqual(['actor']); expect(f.dispatches()).toBe(1);
    hold = false; held.release();
    expect(await next).toMatchObject({ outcome: 'completed' });
    expect(f.head('topic/next')).toBe(f.commit); expect(f.dispatches()).toBe(2); await f.executor.close();
  });
  it('joins an identical in-flight request to the same successful remote result without another provider or dispatch', async () => {
    const entered = gate(), held = gate();
    const f = fixture({ hook: async (command, phase) => { if (command === 'push' && phase === 'after') { entered.release(); await held.promise; } } });
    const request = f.request(), first = f.executor.execute(request); await entered.promise;
    const duplicate = f.executor.execute(request); held.release();
    const result = await first;
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(await duplicate).toEqual(result);
    expect(f.providers).toEqual(['actor']); expect(f.dispatches()).toBe(1); await f.executor.close();
  });
  it.each([undefined, '', 'https://code.example.com', 'code.example.com/path', 'code.example.com:443', '127.0.0.1'])('rejects missing or malformed administrator host %j before personal identity lookup', async host => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
    const config = authorityFixture(operation(), host);
    expect(await config.resolve()).toMatchObject({ ok: false, errorCode: 'git_host_required' });
    expect(config.identityLookups()).toBe(0);
  });
  it('requires host-authorized configuration at the adapter even when bypassing authority admission', async () => {
    const f = fixture(), { gitHost: _ignored, ...auth } = authority();
    expect(await f.executor.execute({ ...f.request(), authority: auth })).toMatchObject({ outcome: 'rejected', errorCode: 'git_host_required' });
    expect(f.commands).toEqual([]); expect(f.dispatches()).toBe(0); expect(f.head()).toBeUndefined(); await f.executor.close();
  });
  it('freezes the configured host and refuses dispatch after configuration changes during token exchange', async () => {
    const entered = gate(), held = gate();
    const f = fixture({ hook: async (command, phase) => { if (command === 'exchange' && phase === 'after') { entered.release(); await held.promise; } } });
    const config = authorityFixture(f.request().operation, 'CODE.EXAMPLE.COM');
    const admitted = await config.resolve(); expect(admitted.ok).toBe(true); if (!admitted.ok) return;
    expect(Object.isFrozen(admitted.authority)).toBe(true); expect(admitted.authority.gitHost).toBe('code.example.com');
    const pending = f.executor.execute({ ...f.request(), authority: admitted.authority }); await entered.promise;
    try { config.changeHost('another.example.com'); } finally { held.release(); }
    expect(await pending).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed' });
    expect(admitted.authority.gitHost).toBe('code.example.com'); expect(f.transportUrls).toEqual([]);
    expect(f.head()).toBeUndefined(); expect(f.dispatches()).toBe(0); await f.executor.close();
  });
  it('withholds the completed write after an administrator host change and never retargets the old request', async () => {
    const entered = gate(), held = gate();
    const f = fixture({ hook: async (command, phase) => { if (command === 'push' && phase === 'after') { entered.release(); await held.promise; } } });
    const config = authorityFixture(f.request().operation, 'code.example.com');
    const admitted = await config.resolve(); expect(admitted.ok).toBe(true); if (!admitted.ok) return;
    const request = { ...f.request(), authority: admitted.authority }, pending = f.executor.execute(request); await entered.promise;
    try { config.changeHost('another.example.com'); } finally { held.release(); }
    expect(await pending).toMatchObject({ outcome: 'write_outcome_unknown', stdoutBase64: '', stderrBase64: '' });
    expect(await f.executor.execute(request)).toMatchObject({ outcome: 'write_outcome_unknown' });
    expect(f.head()).toBe(f.commit); expect(f.dispatches()).toBe(1);
    expect(f.transportUrls.length).toBeGreaterThan(0); expect(f.transportUrls.every(url => url === 'https://code.example.com/ecom/mix.git')).toBe(true);
    await f.executor.close();
  });
  it.each([undefined, 'wrong.example.com', 'https://code.example.com'])('rejects missing or tampered client configuration %j before HTTP submission', async gitHost => {
    const f = fixture(); f.git(f.source, 'remote', 'add', 'origin', 'git@code.example.com:ecom/mix.git');
    const server = await serverFor(f, authority()); let stderr = '';
    const code = await runGitPushClient({ realGit: '/usr/bin/git', cwd: f.source, sessionId: 'session', gitHost,
      port: server.port, argv: ['push', 'origin', 'HEAD:topic/client'], stdout: () => undefined, stderr: bytes => { stderr += bytes; } });
    expect(code).toBe(77); expect(server.calls()).toBe(0); expect(f.dispatches()).toBe(0);
    expect(stderr).toContain(gitHost === 'wrong.example.com' ? 'git_push_remote_not_supported' : 'git_push_host_not_configured');
    await f.executor.close();
  });
  it.each(['git@another.example.com:ecom/mix.git', 'https://code.example.com.attacker.example/ecom/mix.git', 'ssh://git@code.example.com:2222/ecom/mix.git'])('rejects a remote outside the configured host: %s', async remote => {
    const f = fixture(); f.git(f.source, 'remote', 'add', 'origin', remote);
    const server = await serverFor(f, authority());
    const code = await runGitPushClient({ realGit: '/usr/bin/git', cwd: f.source, sessionId: 'session', gitHost: 'code.example.com',
      port: server.port, argv: ['push', 'origin', 'HEAD:topic/client'], stdout: () => undefined, stderr: () => undefined });
    expect(code).toBe(77); expect(server.calls()).toBe(0); expect(f.commands).toEqual([]); expect(f.head('topic/client')).toBeUndefined(); await f.executor.close();
  });
  it('uses the same configured host through client, authority, executor and isolated transport', async () => {
    const f = fixture(); f.git(f.source, 'remote', 'add', 'origin', 'git@code.example.com:ecom/mix.git');
    const config = authorityFixture(f.request().operation, 'code.example.com');
    const admitted = await config.resolve(); expect(admitted.ok).toBe(true); if (!admitted.ok) return;
    const server = await serverFor(f, admitted.authority);
    const code = await runGitPushClient({ realGit: '/usr/bin/git', cwd: f.source, sessionId: 'session', gitHost: 'CODE.EXAMPLE.COM',
      port: server.port, argv: ['push', 'origin', 'HEAD:topic/client'], stdout: () => undefined, stderr: () => undefined });
    expect(code).toBe(0); expect(server.calls()).toBe(1); expect(f.dispatches()).toBe(1); expect(f.head('topic/client')).toBe(f.commit);
    expect(f.transportUrls.every(url => url === 'https://code.example.com/ecom/mix.git')).toBe(true); await f.executor.close();
  });
});
