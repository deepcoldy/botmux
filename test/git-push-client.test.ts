import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { runGitPushClient } from '../src/cli/git-push.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { BYTEDCLI_EXEC_LIMITS } from '../src/cli/bytedcli-exec-protocol.js';

const roots: string[] = [], servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'git-push-client-')); roots.push(root);
  const git = (...args: string[]) => {
    const result = spawnSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: root, env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  git('init', '-b', 'master'); writeFileSync(join(root, 'file.txt'), 'base'); git('add', '.'); git('commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', 'git@code.example.com:ecom/mix.git'); git('update-ref', 'refs/remotes/origin/master', base);
  git('checkout', '-b', 'topic/test');
  return { root, git, base };
}
async function host(handler: (body: any, req: any, res: any) => void) {
  const server = createServer((req, res) => { let text = ''; req.on('data', b => text += b); req.on('end', () => handler(JSON.parse(text), req, res)); });
  servers.push(server); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return (server.address() as any).port as number;
}
function reply(body: any, res: any, outcome = 'completed') {
  res.end(JSON.stringify({ schema: 'botmux.bytedcli-exec.v1', requestId: body.requestId, operationId: 'git.push', operationEffect: 'write',
    effectiveIdentity: { kind: 'actor' }, outcome, stdoutBase64: '', stderrBase64: '', exitCode: outcome === 'completed' ? 0 : 77,
    ...(outcome === 'write_outcome_unknown' ? { errorCode: outcome } : {}) }));
}
function run(f: ReturnType<typeof fixture>, port: number, args: string[]) {
  let stderr = '', stdout = '';
  const result = runGitPushClient({ realGit: '/usr/bin/git', gitHost: 'code.example.com', cwd: f.root, sessionId: 'session', port, argv: args,
    stdout: b => stdout += b, stderr: b => stderr += b });
  return { result, stderr: () => stderr, stdout: () => stdout };
}

describe.skipIf(process.platform === 'win32')('mixed-mode Git push client', () => {
  it('creates a branch at an existing remote commit with no workspace or credentials on the wire', async () => {
    const f = fixture(); let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    expect(await run(f, port, ['push', '-u', 'origin', 'topic/test']).result).toBe(0);
    expect(parseBytedcliOperation(request.argv, request.inputs).resources).toEqual({ repo: 'ecom/mix', branch: 'topic/test', commit: f.base });
    expect(request.inputs).toBeUndefined(); expect(JSON.stringify(request)).not.toContain(f.root);
    expect(f.git('config', '--get', 'branch.topic/test.remote')).toBe('origin');
    expect(f.git('config', '--get', 'branch.topic/test.merge')).toBe('refs/heads/topic/test');
  });
  it('snapshots only new objects and supports git -C with HEAD:destination', async () => {
    const f = fixture(); writeFileSync(join(f.root, 'file.txt'), 'new'); f.git('add', '.'); f.git('commit', '-m', 'new');
    const commit = f.git('rev-parse', 'HEAD'); let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    expect(await run(f, port, ['-C', f.root, 'push', 'origin', 'HEAD:topic/elsewhere']).result).toBe(0);
    const op = parseBytedcliOperation(request.argv, request.inputs);
    expect(op.resources).toEqual({ repo: 'ecom/mix', branch: 'topic/elsewhere', commit });
    const bundle = Buffer.from(op.stagedInputs[0]!.dataBase64, 'base64');
    expect(bundle.toString('utf8', 0, bundle.indexOf('\n\n'))).toContain('-' + f.base);
    expect(bundle.includes(Buffer.from(commit + ' HEAD'))).toBe(true);
  });
  it('uses the current branch for plain git push without an upstream', async () => {
    const f = fixture(); let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    expect(await run(f, port, ['push']).result).toBe(0);
    expect(parseBytedcliOperation(request.argv).resources.branch).toBe('topic/test');
  });
  it.each(['GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL'])('pushes with unreadable inherited %s without changing the caller environment', async key => {
    const f = fixture(); writeFileSync(join(f.root, 'file.txt'), 'new'); f.git('add', '.'); f.git('commit', '-m', 'new');
    const commit = f.git('rev-parse', 'HEAD'), blockedConfig = join(f.root, 'blocked-config');
    // A directory cannot be read as a config file, including when CI runs as root.
    mkdirSync(blockedConfig);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv(key, blockedConfig);
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push', '-u', 'origin', 'HEAD:topic/test']);
    expect(await invocation.result).toBe(0);
    expect(invocation.stderr()).toBe('');
    const op = parseBytedcliOperation(request.argv, request.inputs);
    expect(op.resources).toEqual({ repo: 'ecom/mix', branch: 'topic/test', commit });
    expect(op.stagedInputs).toHaveLength(1);
    expect(f.git('rev-parse', 'refs/remotes/origin/topic/test')).toBe(commit);
    expect(f.git('config', '--get', 'branch.topic/test.remote')).toBe('origin');
    expect(f.git('config', '--get', 'branch.topic/test.merge')).toBe('refs/heads/topic/test');
    expect(process.env[key]).toBe(blockedConfig);
    expect(process.env.GIT_CONFIG_NOSYSTEM).toBe('0');
  });
  it('ignores host push defaults while subsequent native Git calls retain their global config', async () => {
    const f = fixture(), globalConfig = join(f.root, 'host.gitconfig');
    const hostUrl = 'https://other.example.com/host/repo.git';
    writeFileSync(globalConfig, `[push]\n\tdefault = matching\n[remote "origin"]\n\turl = ${hostUrl}\n`);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    expect(await run(f, port, ['push']).result).toBe(0);
    expect(parseBytedcliOperation(request.argv).resources).toEqual({ repo: 'ecom/mix', branch: 'topic/test', commit: f.base });
    const native = spawnSync('/usr/bin/git', ['config', '--global', '--get', 'remote.origin.url'],
      { cwd: f.root, env: process.env, encoding: 'utf8' });
    expect(native.status).toBe(0);
    expect(native.stdout.trim()).toBe(hostUrl);
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(globalConfig);
  });
  it.each([
    ['push', '--force', 'origin'], ['push', '--delete', 'origin', 'master'], ['push', '--mirror'],
    ['-c', 'remote.origin.url=https://elsewhere/repo', 'push'], ['push', 'https://elsewhere/repo'],
    ['push', 'origin', '+HEAD:master'], ['push', 'origin', ':master'], ['push', 'origin', 'HEAD:refs/tags/release'],
    ['push', 'origin', 'HEAD:master', 'HEAD:other'],
  ])('rejects unsafe push variants before any HTTP call: %j', async args => {
    const f = fixture(); let calls = 0;
    const port = await host((body, _req, res) => { calls++; reply(body, res); });
    const invocation = run(f, port, args);
    expect(await invocation.result).toBe(77); expect(calls).toBe(0); expect(invocation.stdout()).toBe('');
  });
  it('bounds incompressible object uploads before submission', async () => {
    const f = fixture(); writeFileSync(join(f.root, 'large.bin'), randomBytes(BYTEDCLI_EXEC_LIMITS.inputBytes + 65536));
    f.git('add', '.'); f.git('commit', '-m', 'large'); let calls = 0;
    const port = await host((body, _req, res) => { calls++; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(77); expect(calls).toBe(0); expect(invocation.stderr()).toContain('git_push_bundle_too_large');
  });
  it.each(['disconnect', 'unknown'])('does not retry or set upstream after %s', async mode => {
    const f = fixture(); let calls = 0;
    const port = await host((body, req, res) => { calls++; if (mode === 'disconnect') req.socket.destroy(); else reply(body, res, 'write_outcome_unknown'); });
    const invocation = run(f, port, ['push', '-u', 'origin', 'topic/test']);
    expect(await invocation.result).toBe(75); expect(calls).toBe(1); expect(invocation.stderr()).toContain('write_outcome_unknown');
    const upstream = spawnSync('/usr/bin/git', ['config', '--get', 'branch.topic/test.remote'], { cwd: f.root, encoding: 'utf8' });
    expect(upstream.status).toBe(1);
  });
  it('suppresses a completed response that claims the wrong execution identity', async () => {
    const f = fixture();
    const port = await host((body, _req, res) => res.end(JSON.stringify({ schema: 'botmux.bytedcli-exec.v1', requestId: body.requestId,
      operationId: 'git.push', operationEffect: 'write', effectiveIdentity: { kind: 'machine' }, outcome: 'completed',
      stdoutBase64: Buffer.from('unverified').toString('base64'), stderrBase64: '', exitCode: 0 })));
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(75); expect(invocation.stdout()).toBe('');
  });
});
