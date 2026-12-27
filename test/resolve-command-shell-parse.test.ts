import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createMinimaxAdapter,
  createCliAdapterSync,
  macOSBundledCodexCandidates,
  resolveCommand,
  resolveCommandAsync,
  resolveCommandEntry,
  resolveCommandReal,
} from '../src/adapters/cli/registry.js';
import { shellPathProbes } from '../src/desktop/host/shell-path-probes.js';
import { createOnlyLoopsAdapter } from '../src/adapters/cli/onlyloops.js';

describe('shellPathProbes ladder', () => {
  it('defaults to zsh, interactive flavor first', () => {
    expect(shellPathProbes({})).toEqual([
      { shell: '/bin/zsh', flags: '-ic' },
      { shell: '/bin/zsh', flags: '-lc' },
    ]);
  });

  it('probes the bash login shell before the zsh fallback for bash users', () => {
    expect(shellPathProbes({ SHELL: '/bin/bash' })).toEqual([
      { shell: '/bin/bash', flags: '-ic' },
      { shell: '/bin/bash', flags: '-lc' },
      { shell: '/bin/zsh', flags: '-ic' },
      { shell: '/bin/zsh', flags: '-lc' },
    ]);
  });

  it('dedupes when $SHELL already is /bin/zsh', () => {
    expect(shellPathProbes({ SHELL: '/bin/zsh' })).toEqual([
      { shell: '/bin/zsh', flags: '-ic' },
      { shell: '/bin/zsh', flags: '-lc' },
    ]);
  });

  it('probes the fish login shell before the zsh fallback for fish users', () => {
    expect(shellPathProbes({ SHELL: '/usr/local/bin/fish' })).toEqual([
      { shell: '/usr/local/bin/fish', flags: '-ic' },
      { shell: '/usr/local/bin/fish', flags: '-lc' },
      { shell: '/bin/zsh', flags: '-ic' },
      { shell: '/bin/zsh', flags: '-lc' },
    ]);
  });
});

describe('resolveCommand shell output parsing', () => {
  let dir: string;
  let savedShell: string | undefined;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-shell-parse-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    if (savedShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = savedShell;
  });

  function useFakeShell(script: string): string {
    savedShell = process.env.SHELL;
    const shellPath = join(dir, `fake-shell-${Math.random().toString(36).slice(2)}`);
    writeFileSync(shellPath, script);
    chmodSync(shellPath, 0o755);
    process.env.SHELL = shellPath;
    return shellPath;
  }

  function useSystemShell(): void {
    savedShell = process.env.SHELL;
    process.env.SHELL = '/bin/sh';
  }

  it('takes the last absolute line so rc-file banners cannot break resolution', () => {
    // Simulates an rc file that echoes a banner before `which` prints its path.
    useFakeShell('#!/bin/sh\necho "Welcome to devbox!"\necho "/opt/fake/bin/mytool"\nexit 0\n');
    expect(resolveCommand('mytool')).toBe('/opt/fake/bin/mytool');
  });

  it('rejects output from probes that did not exit cleanly', () => {
    // A failed `which` must not let an echoed path masquerade as the result.
    useFakeShell('#!/bin/sh\necho "/opt/fake/bin/botmux-test-no-such-tool"\nexit 3\n');
    expect(resolveCommand('botmux-test-no-such-tool')).toBe('botmux-test-no-such-tool');
  });

  it('passes a command containing spaces as one literal positional argument', () => {
    useFakeShell([
      '#!/bin/sh',
      '[ "$4" = "tool with space" ] || exit 4',
      'echo "/opt/fake/bin/tool with space"',
      'exit 0',
      '',
    ].join('\n'));
    expect(resolveCommand('tool with space')).toBe('/opt/fake/bin/tool with space');
  });

  it('returns relative executable paths without invoking a shell', () => {
    const marker = join(dir, 'relative-path-shell-was-called');
    useFakeShell(`#!/bin/sh\ntouch '${marker}'\necho "/opt/should-not-be-used"\n`);
    expect(resolveCommand('./vendorCodex')).toBe('./vendorCodex');
    expect(resolveCommand('tools/vendor Codex')).toBe('tools/vendor Codex');
    expect(existsSync(marker)).toBe(false);
  });

  it('does not evaluate semicolons from the command name', () => {
    useSystemShell();
    const marker = join(dir, 'semicolon-was-evaluated');
    const command = `botmux-test-missing; touch ${marker}`;
    expect(resolveCommand(command)).toBe(command);
    expect(existsSync(marker)).toBe(false);
  });

  it('does not evaluate command substitutions from the command name', () => {
    useSystemShell();
    const marker = join(dir, 'substitution-was-evaluated');
    const command = `botmux-test-missing$(touch ${marker})`;
    expect(resolveCommand(command)).toBe(command);
    expect(existsSync(marker)).toBe(false);
  });

  it('keeps relative PATH launches at the eventual spawn cwd while inspecting there', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-spawn-cwd-'));
    const daemon = join(root, 'daemon');
    const project = join(root, 'project');
    const cmd = 'botmux-spawn-cwd-codex';
    for (const [cwd, output] of [[daemon, 'daemon'], [project, 'project']]) {
      mkdirSync(join(cwd, 'vendor', 'bin'), { recursive: true });
      writeFileSync(join(cwd, 'vendor', 'bin', cmd), `#!/bin/sh\necho ${output}\n`, { mode: 0o755 });
    }
    const shell = useFakeShell('#!/bin/sh\ncommand -v -- "$4"\n');
    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    try {
      process.chdir(daemon);
      process.env.PATH = 'vendor/bin:/usr/bin:/bin';
      expect(resolveCommand(cmd)).toBe(cmd);
      expect((await resolveCommandAsync(cmd, { env: { SHELL: shell, PATH: process.env.PATH } })).resolved).toBe(cmd);
      const entry = resolveCommandEntry(cmd);
      expect(entry).toBe(cmd);
      expect(execFileSync(entry, { cwd: project, env: process.env, encoding: 'utf8' }).trim()).toBe('project');
      expect(execFileSync(entry, { cwd: daemon, env: process.env, encoding: 'utf8' }).trim()).toBe('daemon');

      const real = resolveCommandReal(cmd, { cwd: project });
      expect(real).toBe(realpathSync(join(project, 'vendor', 'bin', cmd)));
      expect(execFileSync(real, { encoding: 'utf8' }).trim()).toBe('project');

      const minimax = createMinimaxAdapter(cmd);
      const minimaxArgs = minimax.buildArgs({ sessionId: 's', resume: false, workingDir: project });
      const minimaxEntry = minimaxArgs[minimaxArgs.indexOf('--mcode-bin') + 1]!;
      expect(minimaxEntry).toBe(cmd);
      expect(execFileSync(minimaxEntry, { cwd: project, env: process.env, encoding: 'utf8' }).trim()).toBe('project');
      const minimaxGrant = minimax.sandboxExtraExecPaths?.()[0];
      expect(minimaxGrant).toBe(real);
      expect(execFileSync(minimaxGrant!, { encoding: 'utf8' }).trim()).toBe('project');

      const onlyloops = createOnlyLoopsAdapter(cmd);
      const onlyloopsArgs = onlyloops.buildArgs({ sessionId: 's', resume: false, workingDir: project });
      const onlyloopsEntry = onlyloopsArgs[onlyloopsArgs.indexOf('--onlyloops-bin') + 1]!;
      expect(onlyloopsEntry).toBe(cmd);
      expect(execFileSync(onlyloopsEntry, { cwd: project, env: process.env, encoding: 'utf8' }).trim()).toBe('project');
      const onlyloopsGrant = onlyloops.sandboxExtraExecPaths?.()[0];
      expect(onlyloopsGrant).toBe(real);
      expect(execFileSync(onlyloopsGrant!, { encoding: 'utf8' }).trim()).toBe('project');
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes session cwd through the Seed factory while preserving the bare launch', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-seed-factory-cwd-'));
    const daemon = join(root, 'daemon');
    const project = join(root, 'project');
    for (const [cwd, output] of [[daemon, 'daemon-seed'], [project, 'project-seed']]) {
      const pkg = join(cwd, 'pkg');
      mkdirSync(join(pkg, 'dist'), { recursive: true });
      writeFileSync(join(pkg, 'dist', 'cli.js'), `#!/bin/sh\necho ${output}\n`, { mode: 0o755 });
      symlinkSync(join(pkg, 'dist', 'cli.js'), join(cwd, 'seed'));
    }
    useFakeShell('#!/bin/sh\ncommand -v -- "$4"\n');
    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    try {
      process.chdir(daemon);
      process.env.PATH = '.';
      const adapter = createCliAdapterSync('seed', undefined, {
        inspection: { cwd: project, env: { PATH: '.' } },
      });
      expect(adapter.resolvedBin).toBe('seed');
      expect(adapter.claudeDataDir).toBe(join(project, 'pkg', '.claude-runtime'));
      expect(execFileSync(adapter.resolvedBin!, {
        cwd: project, env: { ...process.env, PATH: '.' }, encoding: 'utf8',
      }).trim()).toBe('project-seed');
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses the effective bot PATH for runner inspection and sandbox grants', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-inspection-env-'));
    const daemon = join(root, 'daemon');
    const project = join(root, 'project');
    const botBin = join(root, 'bot-bin');
    const cmd = 'botmux-inspection-env-target';
    for (const [dir, output] of [[daemon, 'daemon'], [project, 'project'], [botBin, 'bot']]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, cmd), `#!/bin/sh\necho ${output}\n`, { mode: 0o755 });
    }
    useFakeShell('#!/bin/sh\ncommand -v -- "$4"\n');
    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    try {
      process.chdir(daemon);
      process.env.PATH = '.';
      for (const [factory, flag] of [[createMinimaxAdapter, '--mcode-bin'], [createOnlyLoopsAdapter, '--onlyloops-bin']] as const) {
        const adapter = factory(cmd);
        const args = adapter.buildArgs({ sessionId: 's', resume: false, workingDir: project, env: { PATH: botBin } });
        const entry = args[args.indexOf(flag) + 1]!;
        expect(entry).toBe(cmd);
        expect(execFileSync(entry, { cwd: project, env: { ...process.env, PATH: botBin }, encoding: 'utf8' }).trim()).toBe('bot');
        const grant = adapter.sandboxExtraExecPaths?.()[0];
        expect(grant).toBe(realpathSync(join(botBin, cmd)));
        expect(execFileSync(grant!, { encoding: 'utf8' }).trim()).toBe('bot');
      }
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['.', ':', 'bin', '-', '+0'])('inspects PATH entry %s without shell directory changes', async pathEntry => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-inspection-path-'));
    const cwd = join(root, 'cwd');
    const bin = pathEntry === '.' || pathEntry === ':' ? cwd : join(cwd, pathEntry);
    const cmd = 'botmux-inspection-target';
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(root, 'cdpath', 'bin'), { recursive: true });
    const tool = join(bin, cmd);
    writeFileSync(tool, '#!/bin/sh\necho actual\n', { mode: 0o755 });
    writeFileSync(join(root, 'cdpath', 'bin', cmd), '#!/bin/sh\necho cdpath-decoy\n', { mode: 0o755 });
    const shell = useFakeShell('#!/bin/sh\ncommand -v -- "$4"\n');
    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    const prevCdPath = process.env.CDPATH;
    try {
      process.chdir(cwd);
      process.env.PATH = pathEntry;
      process.env.CDPATH = join(root, 'cdpath');
      expect(resolveCommand(cmd)).toBe(cmd);
      expect((await resolveCommandAsync(cmd, {
        env: { SHELL: shell, PATH: pathEntry, CDPATH: process.env.CDPATH },
      })).resolved).toBe(cmd);
      expect(resolveCommandEntry(cmd)).toBe(cmd);
      const real = resolveCommandReal(cmd, { cwd });
      expect(real).toBe(realpathSync(tool));
      expect(execFileSync(real, { encoding: 'utf8' }).trim()).toBe('actual');
      const launched = execFileSync('/bin/sh', ['-c', 'found=$(command -v -- "$1") || exit; case "$found" in /*) exec "$found" ;; *) exec "./$found" ;; esac', 'sh', cmd], {
        cwd, env: process.env, encoding: 'utf8',
      }).trim();
      expect(launched).toBe('actual');
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevCdPath === undefined) delete process.env.CDPATH;
      else process.env.CDPATH = prevCdPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not import a probe shell cwd change into launch resolution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-probe-cd-launch-'));
    const initial = join(root, 'initial');
    const shellCwd = join(root, 'shell-cwd');
    const cmd = 'botmux-probe-cd-target';
    mkdirSync(initial, { recursive: true });
    mkdirSync(join(shellCwd, 'bin'), { recursive: true });
    writeFileSync(join(shellCwd, 'bin', cmd), '#!/bin/sh\necho shell-cwd\n', { mode: 0o755 });
    const shell = useFakeShell(`#!/bin/sh\ncd '${shellCwd}'\ncommand -v -- "$4"\n`);
    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    try {
      process.chdir(initial);
      process.env.PATH = 'bin:/usr/bin:/bin';
      expect(resolveCommand(cmd)).toBe(cmd);
      expect((await resolveCommandAsync(cmd, { env: { SHELL: shell, PATH: process.env.PATH } })).resolved).toBe(cmd);
      expect(resolveCommandEntry(cmd)).toBe(cmd);
      const real = resolveCommandReal(cmd, { cwd: shellCwd });
      expect(real).toBe(realpathSync(join(shellCwd, 'bin', cmd)));
      expect(execFileSync(cmd, { cwd: shellCwd, env: process.env, encoding: 'utf8' }).trim()).toBe('shell-cwd');
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps launch entries bare while Real and MiniMax inspection follow symlink dotdot physically', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-inspection-symlink-'));
    const actualBin = join(root, 'bin');
    const cwd = join(root, 'cwd');
    mkdirSync(actualBin, { recursive: true });
    mkdirSync(join(root, 'actual'), { recursive: true });
    mkdirSync(join(cwd, 'bin'), { recursive: true });
    const cmd = 'botmux-inspection-e2e';
    writeFileSync(join(actualBin, cmd), '#!/bin/sh\necho actual-os-target\n', { mode: 0o755 });
    writeFileSync(join(cwd, 'bin', cmd), '#!/bin/sh\necho lexical-target\n', { mode: 0o755 });
    symlinkSync(join(root, 'actual'), join(cwd, 'link'));
    const shell = useFakeShell('#!/bin/sh\ncommand -v -- "$4"\n');
    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    try {
      process.chdir(cwd);
      process.env.PATH = 'link/../bin';
      const expected = realpathSync(join(actualBin, cmd));
      expect(resolveCommand(cmd)).toBe(cmd);
      expect((await resolveCommandAsync(cmd, { env: { SHELL: shell, PATH: process.env.PATH } })).resolved).toBe(cmd);
      const entry = resolveCommandEntry(cmd);
      expect(entry).toBe(cmd);
      expect(execFileSync(entry, { cwd, env: process.env, encoding: 'utf8' }).trim()).toBe('actual-os-target');

      const real = resolveCommandReal(cmd, { cwd });
      expect(real).toBe(expected);
      expect(execFileSync(real, { encoding: 'utf8' }).trim()).toBe('actual-os-target');
      expect(resolveCommandReal(`link/../bin/${cmd}`, { cwd })).toBe(expected);

      const minimax = createMinimaxAdapter(cmd);
      const minimaxArgs = minimax.buildArgs({ sessionId: 's', resume: false, workingDir: cwd });
      const minimaxEntry = minimaxArgs[minimaxArgs.indexOf('--mcode-bin') + 1]!;
      expect(minimaxEntry).toBe(cmd);
      expect(execFileSync(minimaxEntry, { cwd, env: process.env, encoding: 'utf8' }).trim()).toBe('actual-os-target');
      const minimaxGrant = minimax.sandboxExtraExecPaths?.()[0];
      expect(minimaxGrant).toBe(expected);
      expect(execFileSync(minimaxGrant!, { encoding: 'utf8' }).trim()).toBe('actual-os-target');
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores alias description text containing a path separator', () => {
    const cmd = 'botmux-test-alias-prose';
    useFakeShell(`#!/bin/sh\necho "alias ${cmd}='/opt/fake/bin/${cmd} --flag'"\nexit 0\n`);
    expect(resolveCommand(cmd)).toBe(cmd);
  });

  it('does not realpath an unresolved bare command against process.cwd()', () => {
    useFakeShell('#!/bin/sh\nexit 127\n');
    const cwdDir = mkdtempSync(join(tmpdir(), 'botmux-real-cwd-'));
    const pathDir = mkdtempSync(join(tmpdir(), 'botmux-empty-path-'));
    const cmd = 'botmux-test-missing-bin';
    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    try {
      writeFileSync(join(cwdDir, cmd), 'local decoy', { mode: 0o755 });
      process.chdir(cwdDir);
      process.env.PATH = pathDir;
      expect(resolveCommandReal(cmd)).toBe(cmd);
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      rmSync(cwdDir, { recursive: true, force: true });
      rmSync(pathDir, { recursive: true, force: true });
    }
  });
});

describe('macOS bundled Codex CLI discovery', () => {
  it('prefers the current ChatGPT app and retains legacy Codex.app paths', () => {
    expect(macOSBundledCodexCandidates('/Users/example')).toEqual([
      '/Applications/ChatGPT.app/Contents/Resources/codex',
      '/Users/example/Applications/ChatGPT.app/Contents/Resources/codex',
      '/Applications/Codex.app/Contents/Resources/codex',
      '/Users/example/Applications/Codex.app/Contents/Resources/codex',
    ]);
  });
});

describe('asynchronous shell discovery', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-async-shell-'));
    dirs.push(dir);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const tool = join(bin, 'botmux-test-rc-only');
    writeFileSync(tool, '#!/bin/sh\nexit 0\n');
    chmodSync(tool, 0o755);
    return { dir, bin, tool };
  }
  it.skipIf(!existsSync('/bin/zsh')).each(['.zprofile', '.zshrc'])('finds an executable installed only through %s', async rc => {
    const { dir, bin, tool } = fixture();
    writeFileSync(join(dir, rc), `export PATH="${bin}:$PATH"\n`);
    const result = await resolveCommandAsync('botmux-test-rc-only', {
      env: { HOME: dir, ZDOTDIR: dir, SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' },
    });
    expect(result).toEqual({ resolved: tool, inconclusive: false });
  });
  it('finds a Bash rc-only install after the login lookup misses', async () => {
    const { dir, bin, tool } = fixture();
    const shell = join(dir, 'bash-shell');
    writeFileSync(join(dir, 'bashrc'), `export PATH="${bin}:$PATH"\n`);
    writeFileSync(shell, '#!/bin/sh\nexec /bin/bash --noprofile --rcfile "$TEST_RC" "$@"\n');
    chmodSync(shell, 0o755);
    expect(await resolveCommandAsync('botmux-test-rc-only', {
      env: { HOME: dir, ZDOTDIR: dir, SHELL: shell, TEST_RC: join(dir, 'bashrc'), PATH: '/usr/bin:/bin' },
    })).toEqual({ resolved: tool, inconclusive: false });
  });
  it('retains literal argv and never evaluates command substitutions', async () => {
    const { dir } = fixture();
    const command = `botmux-test-missing$(touch ${join(dir, 'marker')}); echo unsafe`;
    const result = await resolveCommandAsync(command, {
      env: { HOME: dir, ZDOTDIR: dir, SHELL: '/bin/sh', PATH: '/usr/bin:/bin' },
    });
    expect(result).toEqual({ resolved: command, inconclusive: false });
    expect(existsSync(join(dir, 'marker'))).toBe(false);
  });
  it('passes relative executable paths through without asynchronous shell probes', async () => {
    const { dir } = fixture();
    const marker = join(dir, 'relative-path-shell-was-called');
    const shell = join(dir, 'unexpected-shell');
    writeFileSync(shell, `#!/bin/sh\ntouch '${marker}'\necho "/opt/should-not-be-used"\n`);
    chmodSync(shell, 0o755);
    expect(await resolveCommandAsync('./vendorCodex', {
      env: { HOME: dir, SHELL: shell, PATH: '/usr/bin:/bin' },
    })).toEqual({ resolved: './vendorCodex', inconclusive: false });
    expect(existsSync(marker)).toBe(false);
  });

  it('ignores alias description text containing a path separator', async () => {
    const { dir } = fixture();
    const cmd = 'botmux-test-async-alias-prose';
    const shell = join(dir, 'alias-shell');
    writeFileSync(shell, `#!/bin/sh\necho "alias ${cmd}='/opt/fake/bin/${cmd} --flag'"\nexit 0\n`);
    chmodSync(shell, 0o755);
    await expect(resolveCommandAsync(cmd, {
      env: { HOME: dir, SHELL: shell, PATH: '/usr/bin:/bin' },
    })).resolves.toEqual({ resolved: cmd, inconclusive: false });
  });

  it('keeps a timed-out shell inconclusive and releases the event loop', async () => {
    const { dir } = fixture();
    const shell = join(dir, 'slow-shell');
    writeFileSync(shell, '#!/bin/sh\n/bin/sleep 10\n');
    chmodSync(shell, 0o755);
    const promise = resolveCommandAsync('botmux-test-never-installed', {
      env: { HOME: dir, ZDOTDIR: dir, SHELL: shell, PATH: '/usr/bin:/bin' }, timeoutMs: 100,
    });
    let progressed = false;
    await new Promise<void>(resolve => setImmediate(() => { progressed = true; resolve(); }));
    expect(progressed).toBe(true);
    expect(await promise).toEqual({ resolved: 'botmux-test-never-installed', inconclusive: true });
  });
  it('ignores an absolute banner when the lookup exits with an error', async () => {
    const { dir, tool } = fixture();
    const shell = join(dir, 'bad-shell');
    writeFileSync(shell, `#!/bin/sh\nprintf '%s\\n' '${tool}'\nexit 3\n`);
    chmodSync(shell, 0o755);
    expect(await resolveCommandAsync('botmux-test-not-installed', {
      env: { HOME: dir, ZDOTDIR: dir, SHELL: shell, PATH: '/usr/bin:/bin' },
    })).toEqual({ resolved: 'botmux-test-not-installed', inconclusive: true });
  });
});


describe('async shell process-group retirement', () => {
  /** Still running? An exited process stays visible to kill(0) as a zombie (Z)
   *  until its parent reaps it, and as dead (X) while that reap is in progress. */
  function live(pid: number): boolean {
    try { process.kill(pid, 0); } catch { return false; }
    try {
      const state = process.platform === 'linux'
        ? readFileSync(`/proc/${pid}/status`, 'utf8').match(/^State:\s*(\w)/m)?.[1]
        : execFileSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8' }).trim()[0];
      return state !== 'Z' && state !== 'X';
    } catch { return false; }
  }

  it.each(['complete', 'timeout'] as const)('retires rc background children after %s with a positive control', async mode => {
    const root = mkdtempSync(join(tmpdir(), 'probe-child-'));
    const shell = join(root, 'shell');
    const pidfile = join(root, 'children');
    const tool = join(root, 'tool');
    const env = { HOME: root, ZDOTDIR: root, SHELL: shell, PATH: '/usr/bin:/bin' };
    const pids = () => existsSync(pidfile) ? readFileSync(pidfile, 'utf8').trim().split('\n').filter(Boolean).map(Number) : [];
    const manual = new Set<number>();
    try {
      writeFileSync(tool, '#!/bin/sh\nexit 0\n'); chmodSync(tool, 0o755);
      writeFileSync(shell, `#!/bin/sh\n/bin/sleep 45 >/dev/null 2>&1 &\necho $! >> '${pidfile}'\n` +
        (mode === 'timeout' ? '/bin/sleep 5\n' : `echo '${tool}'\n`));
      chmodSync(shell, 0o755);
      // Same fixture outside the resolver proves rc really started a live child.
      const control = spawn(shell, [], { env, detached: true, stdio: 'ignore' });
      await new Promise<void>((resolve, reject) => { control.once('error', reject); const check = () => {
        if (pids().length) resolve(); else setTimeout(check, 10);
      }; check(); });
      for (const pid of pids()) { manual.add(pid); expect(live(pid)).toBe(true); }
      if (control.pid) { try { process.kill(-control.pid, 'SIGKILL'); } catch { /* exited */ } }
      for (const pid of manual) { try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ } }
      writeFileSync(pidfile, '');
      // Spawn budget for BOTH modes: the rc must have wall time to START and
      // record its background child before the resolver can retire its group.
      // 100ms used to fire before /bin/sh was ever scheduled on a loaded
      // bun-test runner (1823 files concurrent), so the resolver SIGKILLed the
      // group before the fixture's `echo $!` ran and this positive control read
      // an empty pidfile — the timeout variant failed in CI (run 41023870882,
      // job 123957266873); the complete variant carries the identical startup
      // window and fails the same way once the rc is delayed past the budget
      // (verified by injecting a 150-250ms pre-echo stall locally: at 100ms
      // BOTH variants fail, at 2s BOTH pass). 2s covers process spawn on a
      // busy runner. It does not slow the complete variant (its rc exits on its
      // own well before the budget), and the timeout variant's foreground
      // `sleep 5` keeps its timeout outcome deterministic.
      const result = await resolveCommandAsync('probe-child-tool', { env, timeoutMs: 2_000 });
      // Bounded observation of the recorded child (the spawn budget above is
      // what closes the startup race; this only absorbs read timing).
      let spawned = pids();
      const spawnedDeadline = Date.now() + 2_000;
      while (!spawned.length && Date.now() < spawnedDeadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
        spawned = pids();
      }
      expect(spawned.length).toBeGreaterThan(0);
      if (mode === 'complete') expect(result.resolved).toBe(tool);
      else expect(result.inconclusive).toBe(true);
      // Having exited is final, so assert on the observation that ended the wait
      // rather than on a second read taken after it.
      const deadline = Date.now() + 2_000;
      let running = pids().filter(live);
      while (running.length && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
        running = pids().filter(live);
      }
      expect(running).toEqual([]);
    } finally {
      for (const pid of [...manual, ...pids()]) { try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ } }
      rmSync(root, { recursive: true, force: true });
    }
    // Per-test wall budget 30s: the timeout variant legitimately burns ~2 × the
    // 2s resolver budget (probes run -lc then -ic) ≈ 4s. CI legs pass an explicit
    // --timeout (180s bun leg, 60s vitest), but a bare `bun test <file>` uses
    // Bun's 5000ms default and killed a passing variant at ~4.5-5.1s on a loaded
    // 1-CPU host (4/8 rounds). This lifts only the runner ceiling; the timeout
    // semantics themselves stay asserted (inconclusive / group retirement).
  }, 30_000);
});
