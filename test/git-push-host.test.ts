import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createGitPushHostRunner, discoverGitPushRuntime } from '../src/core/git-push-host.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { runBoundedBytedcliChild, type BytedcliChildInvocation } from '../src/core/bytedcli-broker-process.js';
import { BytedcliExecutor } from '../src/core/bytedcli-executor.js';
import { BytedcliBrokerAudit } from '../src/core/bytedcli-broker-audit.js';
import { buildFsPolicy } from '../src/adapters/cli/fs-policy.js';
import { prepareDirectSandbox } from '../src/adapters/backend/sandbox.js';
import { observeBytedcliLinuxContainment } from '../src/core/bytedcli-linux-containment.js';
import { bytedcliTrustedHostLayout } from '../src/core/bytedcli-host-layout.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function directory(label: string) { const root = mkdtempSync(join(tmpdir(), label)); roots.push(root); return root; }
function fixture() {
  const source = directory('git-source-'), remote = directory('git-remote-'), root = directory('git-host-');
  const env = { ...process.env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env });
    if (result.status !== 0) throw new Error(result.stderr.toString()); return result.stdout;
  };
  git(remote, 'init', '--bare'); git(source, 'init', '-b', 'master');
  writeFileSync(join(source, 'file.txt'), 'base'); git(source, 'add', '.'); git(source, 'commit', '-m', 'base');
  const base = git(source, 'rev-parse', 'HEAD').toString().trim(); git(source, 'push', remote, 'master');
  writeFileSync(join(source, 'file.txt'), 'new'); git(source, 'add', '.'); git(source, 'commit', '-m', 'new');
  const commit = git(source, 'rev-parse', 'HEAD').toString().trim();
  const bundle = git(source, 'bundle', 'create', '--version=2', '-', 'HEAD', '^' + base);
  const bundlePath = join(root, 'input.bundle'); writeFileSync(bundlePath, bundle, { mode: 0o600 });
  mkdirSync(join(root, 'home'), { mode: 0o700 }); mkdirSync(join(root, 'cwd'), { mode: 0o700 });
  const operation = parseBytedcliOperation(['botmux-git', 'push', '--repo', 'ecom/mix', '--branch', 'topic/test', '--commit', commit,
    '--body-file', 'bundle'], { files: [{ id: 'bundle', dataBase64: bundle.toString('base64') }] });
  const calls: BytedcliChildInvocation[] = [];
  let revoked = false, dispatched = 0;
  const run = async (invocation: BytedcliChildInvocation) => {
    calls.push(invocation);
    if (invocation.argv.includes('get-codebase-jwt-token')) {
      // bytedcli 0.199.0 requires an explicit global site for a borrowed user JWT.
      const site = invocation.argv.indexOf('--site');
      if (site < 0 || site > invocation.argv.indexOf('auth') || invocation.argv[site + 1] !== 'cn') {
        return { stdout: Buffer.from('{"status":"error","data":null,"error":{"code":"AUTH_REQUEST_JWT_SITE_REQUIRED"}}'),
          stderr: Buffer.alloc(0), exitCode: 1 };
      }
      return { stdout: Buffer.from('{"status":"success","data":{"jwt":"code-secret"}}'), stderr: Buffer.alloc(0), exitCode: 0 };
    }
    // Replace only the remote transport with a private local bare repository.
    // Keep the actual production bwrap root, Git executable and clean env.
    const args = [...invocation.argv];
    args.splice(args.indexOf('--remount-ro'), 0, '--bind', remote, remote);
    for (let i = 0; i < args.length; i++) {
      if (args[i] === 'https://code.example.com/ecom/mix.git') args[i] = remote;
      if (args[i] === 'GIT_ALLOW_PROTOCOL' && args[i + 1] === 'https') args[i + 1] = 'file';
    }
    const result = await runBoundedBytedcliChild({ ...invocation, argv: args });
    if (invocation.argv.includes('init')) expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result;
  };
  const runner = createGitPushHostRunner({ git: discoverGitPushRuntime(), run });
  const input = { requestRoot: root, home: join(root, 'home'), cwd: join(root, 'cwd'), operation, gitHost: 'code.example.com',
    argv: [...operation.argv.slice(0, 9), bundlePath],
    cli: { executable: '/usr/bin/true', path: '/usr/bin:/bin', protectedPaths: ['/usr/bin/true'], version: '0.199.0', stillCurrent: () => true },
    lease: { jwt: 'actor-secret', region: 'cn' as const, kind: 'actor' as const, source: 'local' as const, accountFingerprint: 'sha256:actor',
      expiresAt: Date.now() + 120000, stillCurrent: async () => revoked ? 'authorization_revoked' as const : undefined },
    signal: new AbortController().signal, outputLimitBytes: 1024 * 1024, timeoutMs: 30000,
    recheck: async () => { if (revoked) throw Object.assign(new Error('revoked'), { code: 'authorization_revoked' }); },
    onDispatch: () => { dispatched++; }, reserveOutput: () => true };
  return { source, remote, root, base, commit, bundle, git, calls, runner, input, dispatched: () => dispatched, revoke: () => { revoked = true; } };
}

describe.skipIf(process.platform !== 'linux')('isolated host Git push', () => {
  it('boots a real strict session with the frozen system Git roots and proves their read-only mounts', async () => {
    const root = realpathSync(directory('git-session-sandbox-')), data = join(root, 'data');
    mkdirSync(data); const layout = bytedcliTrustedHostLayout();
    const protectedReadOnlyPaths = layout.executableReadOnlyRoots;
    const policy = buildFsPolicy({ platform: 'linux', homeDir: root, botmuxHome: join(root, '.botmux'), sessionDataDir: data,
      workingDir: root, botmuxInstallRoot: root, botHome: join(root, '.botmux/bots/app'), sessionId: 'git-session',
      currentAppId: 'app', redirectedCliData: true, protectedDenyPaths: [], protectedReadOnlyPaths });
    policy.rules = policy.rules.filter(rule => rule.access === 'deny' || existsSync(rule.path));
    let sandbox: ReturnType<typeof prepareDirectSandbox> = null, child: ReturnType<typeof spawn> | undefined;
    try {
      sandbox = prepareDirectSandbox({ sessionId: 'git-session', dataDir: data, policy, home: root, chdir: root,
        bytedcliBroker: true, cliBin: '/bin/sh', cliArgs: ['-c', '/usr/bin/git --version; echo READY; read answer'] });
      expect(sandbox).not.toBeNull();
      child = spawn(sandbox!.bin, sandbox!.args, { env: { PATH: '/usr/bin:/bin', HOME: root, ...sandbox!.env }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = ''; child.stdout!.on('data', data => stdout += data); child.stderr!.on('data', data => stderr += data);
      const deadline = Date.now() + 5000;
      while (!stdout.includes('READY') && child.exitCode === null && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      expect(stdout, stderr).toContain('READY');
      const descendants = (pid: number): number[] => {
        try { return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number).flatMap(id => [id, ...descendants(id)]); }
        catch { return []; }
      };
      const contract = { workerGeneration: 1, credentialRoots: [], executableReadOnlyRoots: protectedReadOnlyPaths };
      expect(descendants(child.pid!).some(pid => observeBytedcliLinuxContainment(pid, contract))).toBe(true);
    } finally { child?.kill('SIGKILL'); sandbox?.cleanup(); }
  });
  it('executes through the real executor, durable audit and isolated Git adapter without replaying the write', async () => {
    const f = fixture(), root = directory('git-full-chain-');
    const executor = new BytedcliExecutor({ privateRoot: join(root, 'requests'), audit: new BytedcliBrokerAudit(join(root, 'audit')),
      trustedCli: async () => f.input.cli, leases: { actor: async () => f.input.lease, machine: async () => { throw new Error('unexpected machine'); } },
      hostGit: f.runner });
    const authority = { daemonBootId: 'boot', botAppId: 'app', sessionId: 'session', turnId: 'turn', identityTurnId: 'identity', workerGeneration: 1,
      dispatchAttempt: 0, policyFingerprint: 'policy', gitHost: 'code.example.com', actor: { verifiedEmail: 'test@example.com', credentialOpenId: 'ou_test', source: 'local' as const }, recheck: async () => undefined };
    const request = { operation: f.input.operation, requestId: 'full-chain', authority };
    const result = await executor.execute(request);
    expect(result).toMatchObject({ outcome: 'completed', effectiveIdentity: { kind: 'actor' } });
    expect(f.git(f.remote, 'rev-parse', 'refs/heads/topic/test').toString().trim()).toBe(f.commit);
    expect(await executor.execute(request)).toEqual(result);
    const records = readdirSync(join(root, 'audit', 'records')).map(name => JSON.parse(readFileSync(join(root, 'audit', 'records', name), 'utf8')));
    expect(records.map(row => row.phase).sort()).toEqual(['intent', 'result']);
    expect(records.every(row => row.resources.branch === 'topic/test' && row.resources.commit === f.commit)).toBe(true);
    expect(f.calls.filter(call => call.argv.includes('get-codebase-jwt-token'))).toHaveLength(1);
    await executor.close(); expect(readdirSync(join(root, 'requests'))).toEqual([]);
  });
  it('exchanges a scoped CN user JWT and pushes an incremental bundle in a clean isolated bare repository', async () => {
    const f = fixture(); const result = await f.runner(f.input);
    expect(result.exitCode).toBe(0); expect(f.dispatched()).toBe(1);
    expect(f.git(f.remote, 'rev-parse', 'refs/heads/topic/test').toString().trim()).toBe(f.commit);
    expect(f.calls.every(call => call.executable.endsWith('/bwrap'))).toBe(true);
    expect(f.calls.every(call => !JSON.stringify(call.argv).includes('actor-secret') && !JSON.stringify(call.argv).includes('code-secret'))).toBe(true);
    expect(f.calls.some(call => JSON.stringify(call.argv).includes(f.source))).toBe(false);
  });
  it('creates a new branch at an existing remote commit without a bundle', async () => {
    const f = fixture(); const operation = parseBytedcliOperation(['botmux-git', 'push', '--repo', 'ecom/mix', '--branch', 'topic/existing', '--commit', f.base]);
    expect((await f.runner({ ...f.input, operation, argv: operation.argv })).exitCode).toBe(0);
    expect(f.git(f.remote, 'rev-parse', 'refs/heads/topic/existing').toString().trim()).toBe(f.base);
  });
  it('checks authorization after preparation and refuses dispatch after revocation', async () => {
    const f = fixture(); const recheck = async () => { if (f.calls.some(call => call.argv.includes('fetch'))) f.revoke(); await f.input.recheck(); };
    await expect(f.runner({ ...f.input, recheck })).rejects.toMatchObject({ code: 'authorization_revoked' });
    expect(f.dispatched()).toBe(0);
    expect(spawnSync('/usr/bin/git', ['show-ref', '--verify', 'refs/heads/topic/test'], { cwd: f.remote }).status).not.toBe(0);
  });
  it('rejects a bundle whose advertised head does not match the frozen source commit', async () => {
    const f = fixture(); writeFileSync(join(f.root, 'input.bundle'), Buffer.from(f.bundle.toString('latin1').replace(f.commit + ' HEAD', f.base + ' HEAD'), 'latin1'));
    await expect(f.runner(f.input)).rejects.toMatchObject({ code: 'invalid_request' }); expect(f.dispatched()).toBe(0);
  });
  it('treats non-fast-forward as a confirmed rejection instead of an uncertain write', async () => {
    const f = fixture(); await f.runner(f.input);
    const operation = parseBytedcliOperation(['botmux-git', 'push', '--repo', 'ecom/mix', '--branch', 'topic/test', '--commit', f.base]);
    const root = directory('git-host-second-'); mkdirSync(join(root, 'home'), { mode: 0o700 }); mkdirSync(join(root, 'cwd'), { mode: 0o700 });
    const rejected = await f.runner({ ...f.input, requestRoot: root, home: join(root, 'home'), cwd: join(root, 'cwd'), operation, argv: operation.argv });
    expect(rejected.exitCode).not.toBe(0); expect(rejected.writeRejected).toBe(true);
    expect(f.git(f.remote, 'rev-parse', 'refs/heads/topic/test').toString().trim()).toBe(f.commit);
  });
});
