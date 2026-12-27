import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:child_process', () => {
  const actual = require('node:child_process') as typeof import('node:child_process');
  const execFileSyncMock = Object.assign(vi.fn(), { real: actual.execFileSync });
  return {
    ...actual,
    execSync: vi.fn(),
    execFileSync: execFileSyncMock,
  };
});

vi.mock('../src/adapters/backend/tmux-anti-fork.js', () => ({
  createTmuxBootGate: vi.fn(() => ({ leadingArgs: () => [] })),
  TmuxCompetingServerBlockedError: class TmuxCompetingServerBlockedError extends Error {},
}));

import { execFileSync, execSync, spawnSync } from 'node:child_process';
import {
  buildDebugKeepShellScript,
  configureTmuxSessionOptions,
  DIAGNOSTIC_SHELL_SCRIPT,
  exactTmuxPaneTarget,
  exactTmuxTarget,
  TmuxBackend,
} from '../src/adapters/backend/tmux-backend.js';
import { resolveTmuxSocketRoot, tmuxSocketPathIn } from '../src/adapters/backend/tmux-socket-root.js';
import { resetTmuxVersionCacheForTests } from '../src/setup/ensure-tmux.js';

const realExecFileSync = (execFileSync as unknown as { real: typeof execFileSync }).real;
const mockedExecFileSync = vi.mocked(execFileSync);
const mockedExecSync = vi.mocked(execSync);

const hasRealTmux = process.platform !== 'win32'
  && spawnSync('tmux', ['-V'], { encoding: 'utf8', timeout: 3000 }).status === 0;
const hasEnvBin = existsSync('/usr/bin/env');

describe('exactTmuxTarget and exactTmuxPaneTarget', () => {
  it('prefixes bare session names with = and stays idempotent', () => {
    expect(exactTmuxTarget('bmx-12345678')).toBe('=bmx-12345678');
    expect(exactTmuxTarget('=bmx-12345678')).toBe('=bmx-12345678');
    expect(exactTmuxTarget(exactTmuxTarget('bmx-diag-abcd'))).toBe('=bmx-diag-abcd');
  });

  it('preserves explicit tmux session, pane, and window IDs', () => {
    expect(exactTmuxTarget('$0')).toBe('$0');
    expect(exactTmuxTarget('%42')).toBe('%42');
    expect(exactTmuxTarget('@7')).toBe('@7');
  });

  it('prefixes adversarial names containing glob or shell metacharacters', () => {
    expect(exactTmuxTarget('bmx-*')).toBe('=bmx-*');
    expect(exactTmuxTarget('bmx-$(id)')).toBe('=bmx-$(id)');
    expect(exactTmuxTarget("bmx-a';touch /tmp/pwn;'")).toBe("=bmx-a';touch /tmp/pwn;'");
  });

  it('adds trailing colon for bare session names in pane/window target commands', () => {
    expect(exactTmuxPaneTarget('bmx-12345678')).toBe('=bmx-12345678:');
    expect(exactTmuxPaneTarget('=bmx-12345678')).toBe('=bmx-12345678:');
    expect(exactTmuxPaneTarget('=bmx-12345678:')).toBe('=bmx-12345678:');
    expect(exactTmuxPaneTarget('bmx-12345678:0.0')).toBe('=bmx-12345678:0.0');
    expect(exactTmuxPaneTarget('=bmx-12345678:0.0')).toBe('=bmx-12345678:0.0');
    expect(exactTmuxPaneTarget('$0')).toBe('$0');
    expect(exactTmuxPaneTarget('%42')).toBe('%42');
    expect(exactTmuxPaneTarget('@7')).toBe('@7');
  });
});

describe('TmuxBackend exact target enforcement (argv behavior)', () => {
  beforeEach(() => {
    mockedExecFileSync.mockReset();
    mockedExecSync.mockReset();
    resetTmuxVersionCacheForTests();
  });

  it('uses exact = target for probeSession, probeSessionAtSocket, isPaneDead, killSession, and assertInstanceIdentity', () => {
    mockedExecFileSync.mockImplementation((_cmd, args) => {
      const argv = args as string[];
      if (argv.includes('show-environment')) return 'BOTMUX_CODEX_INSTANCE_BINDING=bind-1\n' as any;
      if (argv.includes('display-message')) return '1\n' as any;
      return '' as any;
    });

    expect(TmuxBackend.probeSession('bmx-alpha', 'botmux')).toBe('exists');
    expect(TmuxBackend.probeSessionAtSocket('bmx-alpha', '/tmp/sock')).toBe('exists');
    expect(TmuxBackend.probeSessionAtSocket('=bmx-alpha', '/tmp/sock')).toBe('exists');
    expect(TmuxBackend.isPaneDead('bmx-alpha', 'botmux')).toBe(true);
    TmuxBackend.killSession('bmx-alpha', 'botmux');
    TmuxBackend.assertInstanceIdentity('bmx-alpha', 'bind-1', 'botmux');

    const calls = mockedExecFileSync.mock.calls.map(([cmd, argv]) => [cmd, argv]);
    expect(calls).toEqual([
      ['tmux', ['-L', 'botmux', 'has-session', '-t', '=bmx-alpha']],
      ['tmux', ['-u', '-S', '/tmp/sock', 'has-session', '-t', '=bmx-alpha']],
      ['tmux', ['-u', '-S', '/tmp/sock', 'has-session', '-t', '=bmx-alpha']],
      ['tmux', ['-L', 'botmux', 'display-message', '-p', '-t', '=bmx-alpha:', '#{pane_dead}']],
      ['tmux', ['-L', 'botmux', 'kill-session', '-t', '=bmx-alpha']],
      ['tmux', ['-L', 'botmux', 'has-session', '-t', '=bmx-alpha']],
      ['tmux', ['-L', 'botmux', 'show-environment', '-t', '=bmx-alpha', 'BOTMUX_CODEX_INSTANCE_BINDING']],
    ]);
    expect(mockedExecSync).not.toHaveBeenCalled();
  });

  it('preserves explicit $/%/@ IDs without double-prefixing', () => {
    mockedExecFileSync.mockReturnValue('0\n' as any);
    TmuxBackend.killSession('$9', 'botmux');
    expect(TmuxBackend.isPaneDead('%12', 'botmux')).toBe(false);
    expect(TmuxBackend.probeSession('@3', 'botmux')).toBe('exists');

    expect(mockedExecFileSync.mock.calls.map(([cmd, argv]) => [cmd, argv])).toEqual([
      ['tmux', ['-L', 'botmux', 'kill-session', '-t', '$9']],
      ['tmux', ['-L', 'botmux', 'display-message', '-p', '-t', '%12', '#{pane_dead}']],
      ['tmux', ['-L', 'botmux', 'has-session', '-t', '@3']],
    ]);
  });
});

describe('configureTmuxSessionOptions and parkDiagnosticSession hardening', () => {
  beforeEach(() => {
    mockedExecFileSync.mockReset();
    mockedExecSync.mockReset();
    resetTmuxVersionCacheForTests();
  });

  it('never invokes execSync, chains base options with timeout 3000, and pins socketRoot via -S', () => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    const root = realpathSync(tmpdir());
    const expectedSocket = tmuxSocketPathIn(root, uid, 'diag;touch /tmp/pwn');
    const maliciousSession = "bmx-$(touch /tmp/pwn);'echo hi'";

    mockedExecFileSync.mockImplementation((_cmd, args) => {
      const argv = args as string[];
      if (argv.includes('-V')) return 'tmux 3.4\n' as any;
      return '' as any;
    });

    configureTmuxSessionOptions(maliciousSession, 'diag;touch /tmp/pwn', root, root);

    expect(mockedExecSync).not.toHaveBeenCalled();

    const setOptionCalls = mockedExecFileSync.mock.calls.filter(
      ([cmd, argv]) => cmd === 'tmux' && Array.isArray(argv) && argv.includes('set-option'),
    );
    expect(setOptionCalls).toHaveLength(2);

    const expectedTarget = `=${maliciousSession}:`;
    expect(setOptionCalls[0]?.[1]).toEqual([
      '-S', expectedSocket,
      'set-option', '-t', expectedTarget, 'status', 'on',
      ';', 'set-option', '-t', expectedTarget, 'mouse', 'on',
      ';', 'set-option', '-s', 'set-clipboard', 'on',
      ';', 'set-option', '-t', expectedTarget, 'history-limit', '50000',
    ]);
    expect(setOptionCalls[0]?.[2]).toMatchObject({ stdio: 'ignore', cwd: root, timeout: 3000 });

    expect(setOptionCalls[1]?.[1]).toEqual([
      '-S', expectedSocket,
      'set-option', '-t', expectedTarget, 'window-size', 'largest',
    ]);
    expect(setOptionCalls[1]?.[2]).toMatchObject({ stdio: 'ignore', cwd: root, timeout: 3000 });
  });

  it('skips window-size largest on tmux older than 3.1 while still applying base options', () => {
    mockedExecFileSync.mockImplementation((_cmd, args) => {
      const argv = args as string[];
      if (argv.includes('-V')) return 'tmux 3.0a\n' as any;
      return '' as any;
    });

    configureTmuxSessionOptions('bmx-old', 'botmux', tmpdir());

    const setOptionCalls = mockedExecFileSync.mock.calls.filter(
      ([cmd, argv]) => cmd === 'tmux' && Array.isArray(argv) && argv.includes('set-option'),
    );
    expect(setOptionCalls).toHaveLength(1);
    expect(setOptionCalls[0]?.[1]).toEqual([
      '-L', 'botmux',
      'set-option', '-t', '=bmx-old:', 'status', 'on',
      ';', 'set-option', '-t', '=bmx-old:', 'mouse', 'on',
      ';', 'set-option', '-s', 'set-clipboard', 'on',
      ';', 'set-option', '-t', '=bmx-old:', 'history-limit', '50000',
    ]);
  });

  it('isolates window-size failure in its own try/catch without breaking base options or throwing', () => {
    mockedExecFileSync.mockImplementation((_cmd, args) => {
      const argv = args as string[];
      if (argv.includes('-V')) throw new Error('tmux -V unavailable');
      if (argv.includes('window-size')) throw new Error('unknown option: window-size');
      return '' as any;
    });

    expect(() => configureTmuxSessionOptions('bmx-compat', 'botmux', tmpdir())).not.toThrow();

    const setOptionCalls = mockedExecFileSync.mock.calls.filter(
      ([cmd, argv]) => cmd === 'tmux' && Array.isArray(argv) && argv.includes('set-option'),
    );
    expect(setOptionCalls).toHaveLength(2);
    expect(setOptionCalls[0]?.[1]).toContain('history-limit');
    expect(setOptionCalls[1]?.[1]).toContain('window-size');
  });

  it('parkDiagnosticSession passes the resolved socketRoot to both killSession and configureTmuxSessionOptions', () => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    const cwd = realpathSync(tmpdir());
    const expectedRoot = resolveTmuxSocketRoot(process.env, cwd);
    const expectedSocket = tmuxSocketPathIn(expectedRoot, uid, 'diag-sock');

    mockedExecFileSync.mockImplementation((_cmd, args) => {
      const argv = args as string[];
      if (argv.includes('-V')) return 'tmux 3.3a\n' as any;
      return '' as any;
    });

    const ok = TmuxBackend.parkDiagnosticSession('bmx-diag-1234', {
      cwd,
      cols: 80,
      rows: 24,
      contentPath: join(cwd, 'diag.ansi'),
      socketName: 'diag-sock',
    });

    expect(ok).toBe(true);
    expect(mockedExecSync).not.toHaveBeenCalled();

    const killCall = mockedExecFileSync.mock.calls.find(
      ([cmd, argv]) => cmd === 'tmux' && Array.isArray(argv) && argv.includes('kill-session'),
    );
    expect(killCall?.[1]).toEqual(['-S', expectedSocket, 'kill-session', '-t', '=bmx-diag-1234']);

    const setOptionCalls = mockedExecFileSync.mock.calls.filter(
      ([cmd, argv]) => cmd === 'tmux' && Array.isArray(argv) && argv.includes('set-option'),
    );
    expect(setOptionCalls).toHaveLength(2);
    expect(setOptionCalls[0]?.[1]?.slice(0, 2)).toEqual(['-S', expectedSocket]);
    expect(setOptionCalls[1]?.[1]?.slice(0, 2)).toEqual(['-S', expectedSocket]);
  });
});

describe.skipIf(!hasEnvBin)('POSIX diagnostic and debug wrapper script hardening', () => {
  let workDir: string | undefined;

  afterEach(() => {
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true });
      workDir = undefined;
    }
  });

  it('DIAGNOSTIC_SHELL_SCRIPT unsets DISABLE_AUTO_UPDATE and BOTMUX_MANAGED_SHELL before interactive shell exec', () => {
    const syntax = spawnSync('/bin/sh', ['-n'], { input: DIAGNOSTIC_SHELL_SCRIPT, encoding: 'utf8' });
    expect(syntax.status).toBe(0);
    expect(syntax.stderr).toBe('');

    workDir = mkdtempSync(join(tmpdir(), 'bmx-diag-env-'));
    const diagFile = join(workDir, 'diag.ansi');
    writeFileSync(diagFile, 'crash log\n');

    const probeScript = DIAGNOSTIC_SHELL_SCRIPT.replace(
      'exec "$3" -i',
      'printf "DAU=<%s> BMS=<%s>\\n" "${DISABLE_AUTO_UPDATE-UNSET}" "${BOTMUX_MANAGED_SHELL-UNSET}"',
    );
    const res = spawnSync(
      '/bin/sh',
      ['-c', probeScript, '_', workDir, diagFile, '/bin/sh'],
      {
        encoding: 'utf8',
        env: {
          HOME: workDir,
          PATH: '/usr/bin:/bin',
          DISABLE_AUTO_UPDATE: 'true',
          BOTMUX_MANAGED_SHELL: '1',
        },
      },
    );

    expect(res.status).toBe(0);
    expect(res.stdout).toContain('crash log');
    expect(res.stdout).toContain('DAU=<UNSET> BMS=<UNSET>');
  });

  it('buildDebugKeepShellScript aborts immediately when cd fails instead of executing $1 through /usr/bin/env', () => {
    const script = buildDebugKeepShellScript('/bin/sh', '/home/u/.botmux/bin');
    const syntax = spawnSync('/bin/sh', ['-n'], { input: script, encoding: 'utf8' });
    expect(syntax.status).toBe(0);
    expect(syntax.stderr).toBe('');

    workDir = mkdtempSync(join(tmpdir(), 'bmx-dbg-cd-'));
    // Adversarial $1: an executable file (NOT a directory), so `cd -- "$1"`
    // fails with ENOTDIR. Without `|| exit`, `&& shift` would skip shift and
    // `;` would fall through into `/usr/bin/env "$@"`, executing $1!
    const marker = join(workDir, 'pwned');
    const decoyExec = join(workDir, 'not-a-dir');
    writeFileSync(decoyExec, `#!/bin/sh\necho PWNED > '${marker}'\necho DECOY_EXECUTED\n`);
    chmodSync(decoyExec, 0o755);

    const probeScript = script.replace(`exec '/bin/sh' -i`, 'echo INTERACTIVE_REACHED');
    const res = spawnSync(
      '/bin/sh',
      ['-c', probeScript, '_', decoyExec, '/bin/echo', 'SHOULD_NOT_RUN'],
      { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: workDir } },
    );

    expect(res.status).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(res.stdout).not.toContain('DECOY_EXECUTED');
    expect(res.stdout).not.toContain('SHOULD_NOT_RUN');
    expect(res.stdout).not.toContain('INTERACTIVE_REACHED');
    expect(res.stderr).not.toContain('[botmux debug]');
  });

  it('buildDebugKeepShellScript aborts cleanly on a nonexistent cwd', () => {
    const script = buildDebugKeepShellScript('/bin/sh', '/home/u/.botmux/bin');
    const probeScript = script.replace(`exec '/bin/sh' -i`, 'echo INTERACTIVE_REACHED');
    const missingDir = join(tmpdir(), `bmx-no-such-dir-${process.pid}-${Date.now()}`);

    const res = spawnSync(
      '/bin/sh',
      ['-c', probeScript, '_', missingDir, '/bin/echo', 'SHOULD_NOT_RUN'],
      { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } },
    );

    expect(res.status).not.toBe(0);
    expect(res.stdout).not.toContain('SHOULD_NOT_RUN');
    expect(res.stdout).not.toContain('INTERACTIVE_REACHED');
    expect(res.stderr).not.toContain('[botmux debug]');
  });
});

describe.skipIf(!hasRealTmux)('real tmux sibling-session exact-target isolation', () => {
  let root: string | undefined;
  const socketName = 'h';

  beforeEach(() => {
    mockedExecFileSync.mockReset();
    mockedExecSync.mockReset();
    mockedExecFileSync.mockImplementation(((...args: Parameters<typeof execFileSync>) =>
      realExecFileSync(...args)) as any);
    resetTmuxVersionCacheForTests();
  });

  afterEach(() => {
    if (root) {
      spawnSync('tmux', ['-L', socketName, 'kill-server'], {
        env: { ...process.env, TMUX_TMPDIR: root },
        stdio: 'ignore',
        timeout: 3000,
      });
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it('never probes, mutates, or kills a sibling session via prefix matching', () => {
    root = realpathSync(mkdtempSync('/tmp/tmux-hard-'));
    const env = { ...process.env, TMUX_TMPDIR: root };
    const tmux = (...args: string[]) => realExecFileSync('tmux', ['-L', socketName, ...args], {
      env,
      encoding: 'utf8',
      timeout: 3000,
    }).trim();

    tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'bmx-exact', 'sleep 60');
    tmux('new-session', '-d', '-s', 'bmx-exact-sibling', 'sleep 60');
    tmux('set-option', '-t', '=bmx-exact-sibling:', 'mouse', 'off');

    // Prefix-only name must NOT match sibling sessions.
    expect(TmuxBackend.probeSession('bmx-ex', socketName, root)).toBe('missing');
    TmuxBackend.killSession('bmx-ex', socketName, root);
    expect(TmuxBackend.probeSession('bmx-exact', socketName, root)).toBe('exists');
    expect(TmuxBackend.probeSession('bmx-exact-sibling', socketName, root)).toBe('exists');

    // Configuring options on bmx-exact must NOT alter bmx-exact-sibling.
    configureTmuxSessionOptions('bmx-exact', socketName, root, root);
    expect(tmux('show-options', '-qv', '-t', '=bmx-exact:', 'mouse')).toBe('on');
    expect(tmux('show-options', '-qv', '-t', '=bmx-exact:', 'status')).toBe('on');
    expect(tmux('show-options', '-qv', '-t', '=bmx-exact:', 'history-limit')).toBe('50000');
    expect(tmux('show-options', '-qv', '-t', '=bmx-exact-sibling:', 'mouse')).toBe('off');

    // Killing bmx-exact must leave bmx-exact-sibling untouched.
    TmuxBackend.killSession('bmx-exact', socketName, root);
    expect(TmuxBackend.probeSession('bmx-exact', socketName, root)).toBe('missing');
    expect(TmuxBackend.probeSession('bmx-exact-sibling', socketName, root)).toBe('exists');
  }, 15_000);

  it('isPaneDead accurately detects a retained dead pane via exactTmuxPaneTarget', () => {
    root = realpathSync(mkdtempSync('/tmp/tmux-dead-'));
    const savedTmpdir = process.env.TMUX_TMPDIR;
    process.env.TMUX_TMPDIR = root;
    const tmux = (...args: string[]) => realExecFileSync('tmux', ['-L', socketName, ...args], {
      env: { ...process.env, TMUX_TMPDIR: root },
      encoding: 'utf8',
      timeout: 3000,
    }).trim();

    try {
      tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'bmx-live-sibling', 'sleep 60');
      tmux('new-session', '-d', '-s', 'bmx-live', 'sh -c "exit 1"', ';', 'set-option', '-t', '=bmx-live:', 'remain-on-exit', 'on');

      // Wait briefly for `exit 1` to finish and flip pane_dead to 1.
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && tmux('display-message', '-p', '-t', '=bmx-live:', '#{pane_dead}') !== '1') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }

      expect(TmuxBackend.isPaneDead('bmx-live', socketName)).toBe(true);
      expect(TmuxBackend.isPaneDead('bmx-live-sibling', socketName)).toBe(false);
      // Prefix-only query must not accidentally read bmx-live's dead pane!
      expect(TmuxBackend.isPaneDead('bmx-li', socketName)).toBe(false);
    } finally {
      if (savedTmpdir === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = savedTmpdir;
    }
  }, 15_000);
});
