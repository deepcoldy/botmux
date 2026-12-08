import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { runGitPushClient, gitPushLocalChildEnv } from '../src/cli/git-push.js';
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
    expect(parseBytedcliOperation(request.argv, request.inputs).resources.branch).toBe('topic/test');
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
  it('keeps legacy resolution for a readable global remote.pushDefault instead of silently retargeting', async () => {
    const f = fixture();
    f.git('remote', 'add', 'backup', 'git@code.example.com:ecom/backup.git');
    const globalConfig = join(f.root, 'legit.gitconfig');
    writeFileSync(globalConfig, '[remote]\n\tpushDefault = backup\n');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(invocation.stderr()).toBe('');
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/backup', branch: 'topic/test', commit: f.base });
    expect(f.git('rev-parse', 'refs/remotes/backup/topic/test')).toBe(f.base);
    // Positive control: the readable global is genuinely visible to native Git.
    const native = spawnSync('/usr/bin/git', ['config', '--get', 'remote.pushDefault'],
      { cwd: f.root, env: process.env, encoding: 'utf8' });
    expect(native.status).toBe(0);
    expect(native.stdout.trim()).toBe('backup');
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(globalConfig);
  });
  it('honors global push.default=upstream and derives the tracked destination', async () => {
    const f = fixture();
    f.git('config', 'branch.topic/test.remote', 'origin');
    f.git('config', 'branch.topic/test.merge', 'refs/heads/master');
    const globalConfig = join(f.root, 'upstream.gitconfig');
    writeFileSync(globalConfig, '[push]\n\tdefault = upstream\n');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/mix', branch: 'master', commit: f.base });
  });
  it('still refuses an unsupported global push.default=matching without an HTTP call', async () => {
    const f = fixture();
    const globalConfig = join(f.root, 'matching.gitconfig');
    writeFileSync(globalConfig, '[push]\n\tdefault = matching\n');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    let calls = 0;
    const port = await host((body, _req, res) => { calls++; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(77);
    expect(calls).toBe(0);
    expect(invocation.stderr()).toContain('git_push_default_not_supported');
  });
  it('neutralizes GIT_CONFIG_PARAMETERS include.path pointing at a directory', async () => {
    const f = fixture();
    const blockedInclude = join(f.root, 'param-blocked');
    mkdirSync(blockedInclude);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_PARAMETERS', `'include.path=${blockedInclude}'`);
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(invocation.stderr()).toBe('');
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/mix', branch: 'topic/test', commit: f.base });
    // The caller environment is untouched; only the per-child env drops the channel.
    expect(process.env.GIT_CONFIG_PARAMETERS).toContain('include.path');
  });
  it('does not let ambient GIT_CONFIG_PARAMETERS retarget resolution', async () => {
    const f = fixture();
    f.git('remote', 'add', 'backup', 'git@code.example.com:ecom/backup.git');
    const includeConfig = join(f.root, 'param-include.gitconfig');
    writeFileSync(includeConfig, '[remote]\n\tpushDefault = backup\n');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_PARAMETERS', `'include.path=${includeConfig}'`);
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    expect(await run(f, port, ['push']).result).toBe(0);
    expect(parseBytedcliOperation(request.argv, request.inputs).resources.repo).toBe('ecom/mix');
  });
  it('resolves a relative GIT_CONFIG_GLOBAL against the -C target cwd, not the client cwd', async () => {
    const cwdFixture = fixture();
    const target = fixture();
    target.git('remote', 'add', 'backup', 'git@code.example.com:ecom/backup.git');
    writeFileSync(join(target.root, 'relative.gitconfig'), '[remote]\n\tpushDefault = backup\n');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_GLOBAL', 'relative.gitconfig');
    let request: any; let stderr = '';
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const code = await runGitPushClient({ realGit: '/usr/bin/git', gitHost: 'code.example.com', cwd: cwdFixture.root,
      sessionId: 'session', port, argv: ['-C', target.root, 'push'], stdout: () => undefined, stderr: b => { stderr += b; } });
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/backup', branch: 'topic/test', commit: target.base });
    expect(process.env.GIT_CONFIG_GLOBAL).toBe('relative.gitconfig');
  });
  it('degrades a broken default HOME .gitconfig directory instead of failing preparation', async () => {
    const f = fixture();
    const fakeHome = join(f.root, 'fake-home');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(join(fakeHome, '.gitconfig'));
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(invocation.stderr()).toBe('');
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/mix', branch: 'topic/test', commit: f.base });
  });
  it('degrades a broken XDG default global config directory instead of failing preparation', async () => {
    const f = fixture();
    const fakeHome = join(f.root, 'xdg-home'); mkdirSync(fakeHome, { recursive: true });
    const xdgHome = join(f.root, 'xdg-config');
    mkdirSync(join(xdgHome, 'git'), { recursive: true });
    mkdirSync(join(xdgHome, 'git', 'config'));
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('XDG_CONFIG_HOME', xdgHome);
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(invocation.stderr()).toBe('');
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/mix', branch: 'topic/test', commit: f.base });
  });
  it('keeps a healthy XDG global config participating when no default HOME config exists', async () => {
    const f = fixture();
    f.git('remote', 'add', 'backup', 'git@code.example.com:ecom/backup.git');
    const fakeHome = join(f.root, 'xdg-good-home'); mkdirSync(fakeHome, { recursive: true });
    const xdgHome = join(f.root, 'xdg-good');
    mkdirSync(join(xdgHome, 'git'), { recursive: true });
    writeFileSync(join(xdgHome, 'git', 'config'), '[remote]\n\tpushDefault = backup\n');
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('XDG_CONFIG_HOME', xdgHome);
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/backup', branch: 'topic/test', commit: f.base });
  });
  it('preserves a healthy XDG global when the default HOME .gitconfig is an unreadable directory', async () => {
    const f = fixture();
    f.git('remote', 'add', 'backup', 'git@code.example.com:ecom/backup.git');
    const fakeHome = join(f.root, 'mixed-home'); mkdirSync(fakeHome, { recursive: true });
    mkdirSync(join(fakeHome, '.gitconfig'));
    const xdgHome = join(f.root, 'mixed-xdg');
    mkdirSync(join(xdgHome, 'git'), { recursive: true });
    writeFileSync(join(xdgHome, 'git', 'config'), '[remote]\n\tpushDefault = backup\n');
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('XDG_CONFIG_HOME', xdgHome);
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(invocation.stderr()).toBe('');
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/backup', branch: 'topic/test', commit: f.base });
  });
  it('keeps an empty GIT_CONFIG_GLOBAL as global-disabled instead of enumerating defaults', async () => {
    const f = fixture();
    f.git('remote', 'add', 'backup', 'git@code.example.com:ecom/backup.git');
    const fakeHome = join(f.root, 'empty-global-home'); mkdirSync(fakeHome, { recursive: true });
    mkdirSync(join(fakeHome, '.gitconfig'));
    const xdgHome = join(f.root, 'empty-global-xdg');
    mkdirSync(join(xdgHome, 'git'), { recursive: true });
    writeFileSync(join(xdgHome, 'git', 'config'), '[remote]\n\tpushDefault = backup\n');
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('XDG_CONFIG_HOME', xdgHome);
    vi.stubEnv('GIT_CONFIG_GLOBAL', '');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/mix', branch: 'topic/test', commit: f.base });
  });
  it('detects a broken nested include in the default HOME config and keeps the healthy XDG source', async () => {
    const f = fixture();
    f.git('remote', 'add', 'backup', 'git@code.example.com:ecom/backup.git');
    const badInclude = join(f.root, 'bad-include-dir'); mkdirSync(badInclude);
    const fakeHome = join(f.root, 'include-home'); mkdirSync(fakeHome, { recursive: true });
    writeFileSync(join(fakeHome, '.gitconfig'), `[include]\n\tpath = ${badInclude}\n`);
    const xdgHome = join(f.root, 'include-xdg');
    mkdirSync(join(xdgHome, 'git'), { recursive: true });
    writeFileSync(join(xdgHome, 'git', 'config'), '[remote]\n\tpushDefault = backup\n');
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('XDG_CONFIG_HOME', xdgHome);
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(invocation.stderr()).toBe('');
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/backup', branch: 'topic/test', commit: f.base });
  });
  it('degrades an explicit GIT_CONFIG_GLOBAL whose readable file has a broken nested include', async () => {
    const f = fixture();
    const badInclude = join(f.root, 'explicit-bad-include'); mkdirSync(badInclude);
    const globalConfig = join(f.root, 'global-with-bad-include.gitconfig');
    writeFileSync(globalConfig, `[include]\n\tpath = ${badInclude}\n`);
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/mix', branch: 'topic/test', commit: f.base });
  });
  it('filters include.path pairs from the inherited GIT_CONFIG_COUNT block', async () => {
    const f = fixture();
    const badInclude = join(f.root, 'count-bad-include'); mkdirSync(badInclude);
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'include.path');
    vi.stubEnv('GIT_CONFIG_VALUE_0', badInclude);
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(invocation.stderr()).toBe('');
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/mix', branch: 'topic/test', commit: f.base });
  });
  it('removes an inherited GIT_CONFIG directory selector so config queries do not fail', async () => {
    const f = fixture();
    mkdirSync(join(f.root, 'git-config-dir'));
    vi.stubEnv('GIT_CONFIG', join(f.root, 'git-config-dir'));
    const port = await host((_body, _req, res) => reply(_body, res));
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
  });
  it('ignores a valid GIT_CONFIG single file that would otherwise retarget resolution', async () => {
    const f = fixture();
    f.git('remote', 'add', 'backup', 'git@code.example.com:ecom/backup.git');
    const singleConfig = join(f.root, 'single.gitconfig');
    writeFileSync(singleConfig, '[remote]\n\tpushDefault = backup\n');
    vi.stubEnv('GIT_CONFIG', singleConfig);
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/mix', branch: 'topic/test', commit: f.base });
  });
  it('validates conditional includeIf.onbranch chains in the real repo context', async () => {
    const f = fixture();
    const badInclude = join(f.root, 'onbranch-bad-include'); mkdirSync(badInclude);
    const globalConfig = join(f.root, 'conditional.gitconfig');
    writeFileSync(globalConfig, `[includeIf "onbranch:topic/test"]\n\tpath = ${badInclude}\n`);
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(invocation.stderr()).toBe('');
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/mix', branch: 'topic/test', commit: f.base });
  });
  it('does not treat a large healthy configuration as a broken chain', async () => {
    const f = fixture();
    f.git('remote', 'add', 'backup', 'git@code.example.com:ecom/backup.git');
    const lines = ['[remote]', '\tpushDefault = backup'];
    for (let i = 0; i < 4000; i++) lines.push(`[padding${i}]`, `\tvalue = ${'x'.repeat(20)}`);
    const bigConfig = join(f.root, 'big.gitconfig');
    writeFileSync(bigConfig, lines.join('\n'));
    vi.stubEnv('GIT_CONFIG_GLOBAL', bigConfig);
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    let request: any;
    const port = await host((body, _req, res) => { request = body; reply(body, res); });
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(0);
    expect(parseBytedcliOperation(request.argv, request.inputs).resources)
      .toEqual({ repo: 'ecom/backup', branch: 'topic/test', commit: f.base });
  });
  it('leaves a GIT_CONFIG_COUNT block missing VALUE for Git to reject', async () => {
    const f = fixture();
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'remote.pushDefault');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    const port = await host((_body, _req, res) => reply(_body, res));
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(77);
  });
  it('leaves a non-canonical GIT_CONFIG_COUNT such as 1junk for Git to reject', async () => {
    const f = fixture();
    f.git('remote', 'add', 'backup', 'git@code.example.com:ecom/backup.git');
    vi.stubEnv('GIT_CONFIG_COUNT', '1junk');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'remote.pushDefault');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'backup');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    const port = await host((_body, _req, res) => reply(_body, res));
    const invocation = run(f, port, ['push']);
    expect(await invocation.result).toBe(77);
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

describe('gitPushLocalChildEnv', () => {
  it('preserves readable config files and the numbered identity pairs, drops GIT_CONFIG_PARAMETERS', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-push-env-')); roots.push(root);
    const globalConfig = join(root, '.gitconfig'); writeFileSync(globalConfig, '[user]\n\tname = Test\n');
    const systemConfig = join(root, 'gitconfig'); writeFileSync(systemConfig, '[push]\n\tdefault = simple\n');
    const base: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin', GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'core.askPass', GIT_CONFIG_VALUE_1: '/bin/true',
      GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_SYSTEM: systemConfig,
      GIT_CONFIG_PARAMETERS: "'user.name=Ambient'",
    };
    const snapshot = { ...base };
    const env = gitPushLocalChildEnv(base);
    expect(env.GIT_CONFIG_GLOBAL).toBe(globalConfig);
    expect(env.GIT_CONFIG_SYSTEM).toBe(systemConfig);
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(env.GIT_CONFIG_COUNT).toBe('2');
    expect(env.GIT_CONFIG_KEY_1).toBe('core.askPass');
    expect(env.GIT_CONFIG_VALUE_1).toBe('/bin/true');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(base).toEqual(snapshot);
  });
  it('redirects directory or missing config locations to /dev/null', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-push-env-bad-')); roots.push(root);
    const dir = join(root, 'config-dir'); mkdirSync(dir);
    const missing = join(root, 'missing.gitconfig');
    const env = gitPushLocalChildEnv({ GIT_CONFIG_GLOBAL: dir, GIT_CONFIG_SYSTEM: missing, GIT_CONFIG_PARAMETERS: 'x' });
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(env.GIT_CONFIG_SYSTEM).toBe('/dev/null');
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
  });
  it('defaults to the process environment and forces GIT_TERMINAL_PROMPT', () => {
    vi.stubEnv('GIT_CONFIG_PARAMETERS', "'x=y'");
    const env = gitPushLocalChildEnv();
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
  });
  it('resolves relative config paths against the supplied effective cwd and pins them absolute', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-push-env-cwd-')); roots.push(root);
    const configPath = join(root, 'relative.gitconfig');
    writeFileSync(configPath, '[remote]\n\tpushDefault = backup\n');
    const env = gitPushLocalChildEnv({ GIT_CONFIG_GLOBAL: 'relative.gitconfig' }, root);
    expect(env.GIT_CONFIG_GLOBAL).toBe(configPath);
  });
  it('redirects a relative config path that is unreadable under the effective cwd to /dev/null', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-push-env-cwd-bad-')); roots.push(root);
    const dir = join(root, 'cfg-dir'); mkdirSync(dir);
    const env = gitPushLocalChildEnv({ GIT_CONFIG_GLOBAL: 'cfg-dir' }, root);
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
  });
  it('covers a broken default HOME .gitconfig but leaves a healthy or absent default alone', () => {
    const badHome = mkdtempSync(join(tmpdir(), 'git-push-env-home-bad-')); roots.push(badHome);
    mkdirSync(join(badHome, '.gitconfig'));
    const bad = gitPushLocalChildEnv({ HOME: badHome });
    expect(bad.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    const goodHome = mkdtempSync(join(tmpdir(), 'git-push-env-home-good-')); roots.push(goodHome);
    writeFileSync(join(goodHome, '.gitconfig'), '[user]\n\tname = T\n');
    const good = gitPushLocalChildEnv({ HOME: goodHome });
    expect(good.GIT_CONFIG_GLOBAL).toBeUndefined();
    const emptyHome = mkdtempSync(join(tmpdir(), 'git-push-env-home-empty-')); roots.push(emptyHome);
    const absent = gitPushLocalChildEnv({ HOME: emptyHome });
    expect(absent.GIT_CONFIG_GLOBAL).toBeUndefined();
  });
  it('handles the two default global sources (HOME .gitconfig and XDG git/config) without masking a healthy one', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-push-env-xdg-')); roots.push(root);
    // Bad HOME .gitconfig + healthy XDG -> pin the healthy XDG file.
    const badHome = join(root, 'home-bad'); mkdirSync(join(badHome, '.gitconfig'), { recursive: true });
    const xdgGood = join(root, 'xdg-good');
    const xdgGoodConfig = join(xdgGood, 'git', 'config');
    mkdirSync(join(xdgGood, 'git'), { recursive: true });
    writeFileSync(xdgGoodConfig, '[remote]\n\tpushDefault = backup\n');
    const mixed = gitPushLocalChildEnv({ HOME: badHome, XDG_CONFIG_HOME: xdgGood });
    expect(mixed.GIT_CONFIG_GLOBAL).toBe(xdgGoodConfig);
    // Healthy HOME + bad XDG directory -> pin the healthy HOME file.
    const goodHome = join(root, 'home-good');
    const homeGit = join(goodHome, '.gitconfig');
    mkdirSync(goodHome, { recursive: true }); writeFileSync(homeGit, '[user]\n\tname = T\n');
    const xdgBad = join(root, 'xdg-bad'); mkdirSync(join(xdgBad, 'git', 'config'), { recursive: true });
    const pinHome = gitPushLocalChildEnv({ HOME: goodHome, XDG_CONFIG_HOME: xdgBad });
    expect(pinHome.GIT_CONFIG_GLOBAL).toBe(homeGit);
    // Both sources unreadable -> /dev/null.
    const bothBadHome = join(root, 'home-both-bad'); mkdirSync(join(bothBadHome, '.gitconfig'), { recursive: true });
    const bothBadXdg = join(root, 'xdg-both-bad'); mkdirSync(join(bothBadXdg, 'git', 'config'), { recursive: true });
    const bothBad = gitPushLocalChildEnv({ HOME: bothBadHome, XDG_CONFIG_HOME: bothBadXdg });
    expect(bothBad.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    // All default sources healthy/absent -> leave GIT_CONFIG_GLOBAL unset.
    const cleanHome = join(root, 'home-clean'); mkdirSync(cleanHome, { recursive: true });
    writeFileSync(join(cleanHome, '.gitconfig'), '[user]\n\tname = T\n');
    const clean = gitPushLocalChildEnv({ HOME: cleanHome });
    expect(clean.GIT_CONFIG_GLOBAL).toBeUndefined();
  });
  it('drops the GIT_CONFIG selector and include* COUNT pairs while keeping identity pairs', () => {
    const env = gitPushLocalChildEnv({
      GIT_CONFIG: '/etc/other.gitconfig',
      GIT_CONFIG_PARAMETERS: "'x=y'",
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'include.path', GIT_CONFIG_VALUE_0: '/bad/dir',
      GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '',
      GIT_CONFIG_KEY_2: 'core.askPass', GIT_CONFIG_VALUE_2: '/bin/true',
    });
    expect(env.GIT_CONFIG).toBeUndefined();
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(env.GIT_CONFIG_COUNT).toBe('2');
    expect(env.GIT_CONFIG_KEY_0).toBe('credential.helper');
    expect(env.GIT_CONFIG_VALUE_0).toBe('');
    expect(env.GIT_CONFIG_KEY_1).toBe('core.askPass');
    expect(env.GIT_CONFIG_VALUE_1).toBe('/bin/true');
    expect(env.GIT_CONFIG_KEY_2).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_2).toBeUndefined();
  });
  it('keeps an empty GIT_CONFIG_GLOBAL as an explicit disabled selector', () => {
    const env = gitPushLocalChildEnv({ GIT_CONFIG_GLOBAL: '', HOME: '/nonexistent-home-pr4870' });
    expect(env.GIT_CONFIG_GLOBAL).toBe('');
  });
  it('bounds COUNT processing and leaves an oversized block untouched', () => {
    const started = Date.now();
    const env = gitPushLocalChildEnv({ GIT_CONFIG_COUNT: '5000000' });
    expect(Date.now() - started).toBeLessThan(500);
    expect(env.GIT_CONFIG_COUNT).toBe('5000000');
  });
});
