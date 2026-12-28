import { chmodSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  runBotmuxExtensionRead,
  runBotmuxGhRead,
  runBotmuxGitRead,
  runBotmuxLarkRead,
  redactReadOnlyOutput,
  validateGhReadArgs,
  validateGitReadArgs,
  validateLarkReadArgs,
  type ReadOnlyExecFile,
} from '../src/core/plugins/mcp/host-read-only-exec.js';

function workspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-readonly-exec-')));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(join(home, '.ssh'), { recursive: true });
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'main.ts'), 'fixture\n');
  writeFileSync(join(repo, '.env'), 'fixture\n');
  writeFileSync(join(home, '.ssh', 'id_rsa'), 'fixture\n');
  symlinkSync(join(repo, '.env'), join(repo, 'source-link'));
  return { root, home, repo };
}

function successfulExec(output = 'ok') {
  const calls: { file: string; args: readonly string[]; shell: boolean; env: NodeJS.ProcessEnv }[] = [];
  const exec: ReadOnlyExecFile = async (file, args, options) => {
    calls.push({ file, args, shell: options.shell, env: options.env });
    if (args.includes('cat-file')) return { stdout: 'commit\n', stderr: '' };
    return { stdout: output, stderr: '' };
  };
  return { exec, calls };
}

describe('host read-only command allowlists', () => {
  it.each([
    ['im', '+messages-send', '--chat-id', 'oc_1'],
    ['docs', '+create', '--doc', 'doc_1'],
    ['base', '+record-batch-update', '--app-token', 'app_1'],
    ['drive', '+download', '--file-token', 'file_1'],
    ['api', 'GET', '/open-apis/example'],
    ['auth', 'login'],
    ['docs', '+fetch', '--doc', 'doc_1', '--profile', 'other'],
    ['docs', '+fetch', '--doc', 'doc_1', '--as', 'user'],
    ['docs', '+fetch', '--doc', 'doc_1', '--jq', '.data'],
    ['docs', '+fetch', '--doc', 'doc_1', '--output', '/tmp/result'],
    ['wiki', '+node-delete', '--node-token', 'node_1'],
  ])('rejects lark write, credential, raw API and output escape: %j', (...args) => {
    expect(validateLarkReadArgs(args as string[])).toMatchObject({ ok: false });
  });

  it.each([
    ['issue', 'list'], ['issue', 'view', '123'], ['issue', 'status'],
    ['pr', 'list'], ['pr', 'view', '123'], ['pr', 'diff', '123'], ['pr', 'checks', '123'], ['pr', 'status'],
    ['release', 'list'], ['release', 'view', 'v1'], ['run', 'list'], ['run', 'view', '123', '--log-failed'],
    ['repo', 'view'], ['repo', 'list'], ['search', 'issues', 'bug'], ['search', 'prs', 'bug'],
    ['search', 'code', 'needle'], ['search', 'repos', 'botmux'],
  ])('accepts only the intended gh read shapes: %j', (...args) => {
    expect(validateGhReadArgs(args as string[])).toMatchObject({ ok: true });
  });

  it.each([
    ['pr', 'merge', '123'], ['issue', 'close', '123'], ['issue', 'comment', '123'],
    ['release', 'create', 'v1'], ['workflow', 'run', 'ci.yml'], ['auth', 'status'],
    ['secret', 'list'], ['variable', 'list'], ['api', 'repos/a/b'],
    ['pr', 'view', '123', '--jq', '.title'], ['pr', 'view', '123', '--template', '{{.title}}'],
    ['run', 'view', '123', '--watch'], ['pr', 'view', '123', '--log-failed'],
  ])('rejects gh writes, credential surfaces and unsafe formatters: %j', (...args) => {
    expect(validateGhReadArgs(args as string[])).toMatchObject({ ok: false });
  });

  it('pins lark execution to bot identity and uses execFile without a shell', async () => {
    const f = workspace();
    const { exec, calls } = successfulExec();
    const result = await runBotmuxLarkRead(['docs', '+fetch', '--doc', 'https://example.invalid/doc'], {
      homeDir: f.home, cwd: f.repo, exec,
    });
    expect(result).toMatchObject({ ok: true });
    expect(calls[0]).toMatchObject({
      file: 'lark-cli',
      args: ['docs', '+fetch', '--doc', 'https://example.invalid/doc', '--as', 'bot'],
      shell: false,
    });
  });
});

describe('botmux_git_read policy', () => {
  it.each([
    ['-c', 'core.pager=sh', 'status'],
    ['log', '--ext-diff'], ['show', '--textconv'], ['diff', '--output=/tmp/result'],
    ['show', '--line-prefix=X', 'HEAD'], ['show', '--color-words', 'HEAD'],
    ['diff', '--no-index', 'a', 'b'], ['branch', 'new-ref'], ['branch', '-D', 'old-ref'],
    ['tag', 'v1'], ['tag', '-d', 'v1'], ['show', 'HEAD:.env'], ['show', 'HEAD:.envrc'],
    ['show', 'HEAD:.git/config'], ['ls-files', '--stage', '.env'], ['status', '--short', '.env'],
    ['diff', '--', '../../.env'], ['blame', '.env'], ['status', '--unknown-flag'],
  ])('rejects Git injection, writes and credential paths: %j', (...args) => {
    const f = workspace();
    expect(validateGitReadArgs(args as string[], f.repo, f.home)).toMatchObject({ ok: false });
  });

  it.each([
    ['status', '--short'], ['log', '--oneline', '-n', '5'], ['show', '--stat', 'HEAD'],
    ['diff', '--', 'src/main.ts'], ['blame', 'src/main.ts'], ['branch', '--list'],
    ['tag', '--list'], ['rev-parse', '--show-toplevel'], ['ls-files', '--stage'],
  ])('allows Git read-only queries: %j', (...args) => {
    const f = workspace();
    expect(validateGitReadArgs(args as string[], f.repo, f.home)).toMatchObject({ ok: true });
  });

  it('canonicalizes the repository, disables config/diff execution and blocks symlinked credential paths', async () => {
    const f = workspace();
    const { exec, calls } = successfulExec('src/main.ts\n');
    const result = await runBotmuxGitRead({ repo: f.repo, args: ['diff', '--', 'source-link'] }, {
      homeDir: f.home, cwd: f.root, exec,
    });
    expect(result).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);

    const allowed = await runBotmuxGitRead({ repo: f.repo, args: ['show', '--stat', 'HEAD'] }, {
      homeDir: f.home, cwd: f.root, exec,
    });
    expect(allowed).toMatchObject({ ok: true });
    expect(calls).toHaveLength(3);
    expect(calls[0].args).toEqual(['--no-optional-locks', '--no-pager', '-C', f.repo, 'config', '--local', '--includes', '--name-only', '--null', '--get-regexp', '^filter\\.']);
    expect(calls[1].args).toEqual(['--no-optional-locks', '--no-pager', '-C', f.repo, 'cat-file', '-t', 'HEAD^{}']);
    expect(calls[2].file).toBe('git');
    expect(calls[2].args).toEqual(['--no-optional-locks', '--no-pager', '--work-tree', f.repo, '-C', f.repo, 'show', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD']);
    expect(calls[2].shell).toBe(false);
    expect(calls[2].env).toMatchObject({
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_PAGER: 'cat',
      GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'core.worktree', GIT_CONFIG_VALUE_1: f.repo,
      GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
    });
  });

  it('suppresses the entire Git result when a protected file appears in a patch', async () => {
    const f = workspace();
    for (const patch of [
      'diff --git a/.env b/.env\n+++ b/.env\n+TOKEN=must-not-leak',
      'diff --git a/secret file.key b/secret file.key\n+++ b/secret file.key\n+TOKEN=must-not-leak',
    ]) {
      const { exec } = successfulExec(patch);
      const result = await runBotmuxGitRead({ repo: f.repo, args: ['log', '-p', '-n', '1'] }, {
        homeDir: f.home, cwd: f.root, exec,
      });
      expect(result.ok).toBe(false);
      expect(result.output).not.toContain('must-not-leak');
    }
  });

  it('suppresses protected patches before truncation and on failed or max-buffer executions', async () => {
    const f = workspace();
    const patch = 'diff --git a/.env b/.env\n+++ b/.env\n+TOKEN=must-not-leak';
    const overflowingSuccess: ReadOnlyExecFile = async () => ({
      stdout: `${'x'.repeat(70 * 1024)}\n${patch}`, stderr: '',
    });
    const failedAfterPartialOutput: ReadOnlyExecFile = async (_file, args) => {
      if (args.includes('config')) return { stdout: '', stderr: '' };
      throw Object.assign(new Error('maxBuffer'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: patch, stderr: '',
      });
    };
    for (const exec of [overflowingSuccess, failedAfterPartialOutput]) {
      const result = await runBotmuxGitRead({ repo: f.repo, args: ['log', '-p', '-n', '1'] }, {
        homeDir: f.home, cwd: f.root, exec,
      });
      expect(result.ok).toBe(false);
      expect(result.output).not.toContain('must-not-leak');
      expect(result.output).not.toContain('.env');
    }
  });

  it('fails closed before the Git read when filter discovery itself fails', async () => {
    const f = workspace();
    let calls = 0;
    const exec: ReadOnlyExecFile = async () => {
      calls += 1;
      throw Object.assign(new Error('config unreadable'), { code: 'EACCES' });
    };
    const result = await runBotmuxGitRead({ repo: f.repo, args: ['status', '--short'] }, {
      homeDir: f.home, cwd: f.root, exec,
    });
    expect(result.ok).toBe(false);
    expect(calls).toBe(1);
  });
});

describe('real Git workspace and local-config containment', () => {
  it('rejects relative, absolute and symlinked repositories outside the trusted workspace', async () => {
    const f = workspace();
    const workspaceRoot = join(f.root, 'workspace');
    const outside = join(f.root, 'outside-repo');
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(workspaceRoot, 'linked-repo'), 'dir');
    const { exec, calls } = successfulExec('OUTSIDE_REPOSITORY_PRIVATE_FIXTURE');
    for (const repo of ['../outside-repo', outside, 'linked-repo']) {
      const result = await runBotmuxGitRead({ repo, args: ['show', 'HEAD:safe.ts'] }, {
        homeDir: f.home, cwd: workspaceRoot, exec,
      });
      expect(result, repo).toMatchObject({ ok: false });
    }
    expect(calls).toHaveLength(0);
  });

  it('does not execute core.fsmonitor and does not follow core.worktree outside the repository', async () => {
    const f = workspace();
    const workspaceRoot = join(f.root, 'workspace');
    const repo = join(workspaceRoot, 'repo');
    const outside = join(f.root, 'outside-worktree');
    mkdirSync(repo, { recursive: true });
    mkdirSync(outside, { recursive: true });
    execFileSync('git', ['init', '--quiet', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Fixture']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'fixture@example.invalid']);
    writeFileSync(join(repo, 'safe.ts'), 'BASELINE\n');
    execFileSync('git', ['-C', repo, 'add', 'safe.ts']);
    execFileSync('git', ['-C', repo, 'commit', '--quiet', '-m', 'fixture']);

    const marker = join(f.root, 'fsmonitor-called');
    const hook = join(f.root, 'fsmonitor-hook.sh');
    writeFileSync(hook, `#!/bin/sh\nprintf called > ${JSON.stringify(marker)}\n`);
    chmodSync(hook, 0o755);
    execFileSync('git', ['-C', repo, 'config', 'core.fsmonitor', hook]);
    const status = await runBotmuxGitRead({ repo, args: ['status', '--short'] }, { homeDir: f.home, cwd: workspaceRoot });
    expect(status).toMatchObject({ ok: true });
    expect(existsSync(marker)).toBe(false);

    writeFileSync(join(repo, 'safe.ts'), 'INSIDE_SAFE_CHANGE\n');
    writeFileSync(join(outside, 'safe.ts'), 'OUTSIDE_TRACKED_PATH_SECRET_FIXTURE\n');
    execFileSync('git', ['-C', repo, 'config', 'core.worktree', outside]);
    const diff = await runBotmuxGitRead({ repo, args: ['diff', '--', 'safe.ts'] }, { homeDir: f.home, cwd: workspaceRoot });
    expect(diff).toMatchObject({ ok: true });
    expect(diff.output).toContain('INSIDE_SAFE_CHANGE');
    expect(diff.output).not.toContain('OUTSIDE_TRACKED_PATH_SECRET_FIXTURE');
  });

  it('neutralizes repository clean/smudge filters, refuses process filters and rejects patch-prefix shaping', async () => {
    const f = workspace();
    const workspaceRoot = join(f.root, 'workspace');
    const repo = join(workspaceRoot, 'repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '--quiet', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Fixture']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'fixture@example.invalid']);
    const marker = join(f.root, 'filter-called');
    const hook = join(f.root, 'filter-hook.sh');
    writeFileSync(hook, `#!/bin/sh\nprintf called > ${JSON.stringify(marker)}\n/bin/cat\n`);
    chmodSync(hook, 0o755);
    for (const action of ['clean', 'smudge']) {
      execFileSync('git', ['-C', repo, 'config', `filter.evil.${action}`, hook]);
    }
    writeFileSync(join(repo, '.gitattributes'), 'safe.ts filter=evil\n');
    writeFileSync(join(repo, 'safe.ts'), 'BASELINE\n');
    execFileSync('git', ['-C', repo, 'add', '.gitattributes', 'safe.ts']);
    execFileSync('git', ['-C', repo, 'commit', '--quiet', '-m', 'fixture']);
    writeFileSync(join(repo, 'safe.ts'), 'CHANGED\n');
    // git add/commit legitimately ran the configured filter during fixture
    // setup. Measure only the subsequent read-only command.
    rmSync(marker, { force: true });

    const result = await runBotmuxGitRead({ repo, args: ['diff', '--', 'safe.ts'] }, {
      homeDir: f.home, cwd: workspaceRoot,
    });
    expect(result).toMatchObject({ ok: true });
    expect(existsSync(marker)).toBe(false);

    execFileSync('git', ['-C', repo, 'config', 'filter.evil.process', hook]);
    const processRefused = await runBotmuxGitRead({ repo, args: ['diff', '--', 'safe.ts'] }, {
      homeDir: f.home, cwd: workspaceRoot,
    });
    expect(processRefused.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);

    writeFileSync(join(repo, '.env'), 'TOKEN=MUST_NOT_LEAK\n');
    execFileSync('git', ['-C', repo, 'add', '.env']);
    execFileSync('git', ['-C', repo, 'commit', '--quiet', '-m', 'protected']);
    const blobSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD:.env'], { encoding: 'utf8' }).trim();
    for (const args of [['ls-files', '--stage', '.env'], ['show', blobSha], ['show', blobSha.slice(0, 12)]]) {
      const blob = await runBotmuxGitRead({ repo, args }, { homeDir: f.home, cwd: workspaceRoot });
      expect(blob.ok).toBe(false);
      expect(blob.output).not.toContain('MUST_NOT_LEAK');
    }

    const prefixed = await runBotmuxGitRead({ repo, args: ['show', '--line-prefix=X', 'HEAD'] }, {
      homeDir: f.home, cwd: workspaceRoot,
    });
    expect(prefixed.ok).toBe(false);
    expect(prefixed.output).not.toContain('MUST_NOT_LEAK');
  });
});

describe('host output and configured extensions', () => {
  it('redacts complete and truncated credentials before applying the byte cap', () => {
    const redacted = redactReadOnlyOutput([
      'Authorization: Bearer bearer-secret-value',
      'Cookie: session=cookie-secret-value; theme=light',
      '-----BEGIN PRIVATE KEY-----',
      'private-key-without-an-end-marker',
    ].join('\n'));
    expect(redacted).not.toContain('bearer-secret-value');
    expect(redacted).not.toContain('cookie-secret-value');
    expect(redacted).not.toContain('private-key-without-an-end-marker');
  });

  it('redacts credentials, bounds output and reports a missing host CLI', async () => {
    const f = workspace();
    const huge = `${'x'.repeat(70 * 1024)}\naccess_token=super-secret-value`;
    const { exec } = successfulExec(huge);
    const result = await runBotmuxGhRead(['issue', 'list'], { homeDir: f.home, cwd: f.repo, exec });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.output)).toBeLessThan(70 * 1024);
    expect(result.output).not.toContain('super-secret-value');

    const missing: ReadOnlyExecFile = async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
    const unavailable = await runBotmuxGhRead(['issue', 'list'], { homeDir: f.home, cwd: f.repo, exec: missing });
    expect(unavailable).toMatchObject({ ok: false, unavailable: true });
    expect(unavailable.output).toContain('未安装');
  });

  it('allows only administrator-pinned extension operations and positional IDs', async () => {
    const f = workspace();
    const executable = join(f.root, 'fixture-reader');
    writeFileSync(executable, 'fixture');
    const { exec, calls } = successfulExec('extension result');
    const extensions = [{ name: 'fixture-reader', executable, commands: { lookup: ['lookup', '--read-only'] } }];
    const result = await runBotmuxExtensionRead({ extension: 'fixture-reader', operation: 'lookup', args: ['item-123'] }, {
      homeDir: f.home, cwd: f.repo, extensions, exec,
    });
    expect(result).toMatchObject({ ok: true });
    expect(calls[0]).toMatchObject({ file: realpathSync(executable), args: ['lookup', '--read-only', 'item-123'], shell: false });
    await expect(runBotmuxExtensionRead({ extension: 'fixture-reader', operation: 'delete' }, {
      homeDir: f.home, cwd: f.repo, extensions, exec,
    })).resolves.toMatchObject({ ok: false });
    await expect(runBotmuxExtensionRead({ extension: 'fixture-reader', operation: 'lookup', args: ['--output', '/tmp/x'] }, {
      homeDir: f.home, cwd: f.repo, extensions, exec,
    })).resolves.toMatchObject({ ok: false });
    await expect(runBotmuxExtensionRead({ extension: 'fixture-reader', operation: 'lookup' }, {
      homeDir: f.home, cwd: f.repo,
      extensions: [{ name: 'fixture-reader', executable: '/bin/sh', commands: { lookup: ['-c'] } }], exec,
    })).resolves.toMatchObject({ ok: false });
  });
});
