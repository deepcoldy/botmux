/**
 * Behavioral security hardening tests for src/autostart.ts:
 *   1. Cross-platform boot-hook template validation & escaping (macOS plist,
 *      Linux systemd unit/watchdog, Windows .cmd / .vbs / schtasks) + PATH
 *      sanitization and systemd Environment="PATH=..." round-trip idempotency.
 *   2. Atomic 0o600 no-symlink writes across all autostart artifacts and
 *      0o700 configDir creation.
 *   3. Cross-process autostart.lock serialization on Linux/Windows and clean
 *      lock release before process.exit(1) on fail-closed errors.
 *   4. Fail-closed uninstall & watchdog inspection parity on Linux, Windows,
 *      and macOS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  assertSafeSingleLinePath,
  autostartHookFileExists,
  autostartPath,
  disableAutostart,
  enableAutostart,
  escapeSystemdArg,
  formatSystemdEnvPath,
  inspectAutostart,
  markWatchdogStopped,
  plistContent,
  refreshAutostart,
  sanitizeDurablePathEntries,
  unitContent,
  unitPathFromContent,
  watchdogPlistContent,
  windowsLauncherContent,
  windowsScriptContent,
  type AutostartOpts,
} from '../src/autostart.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

let home: string;
let fakeBin: string;

function configDir(): string {
  return join(home, '.botmux');
}

function logDir(): string {
  return join(home, '.botmux', 'logs');
}

function agentsDir(): string {
  return join(home, 'Library', 'LaunchAgents');
}

function systemdDir(): string {
  return join(home, '.config', 'systemd', 'user');
}

function windowsStartupDir(): string {
  return join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

function baseOpts(over: Partial<AutostartOpts> = {}): AutostartOpts {
  return {
    pkgRoot: join(home, 'pkg'),
    configDir: configDir(),
    logDir: logDir(),
    standalone: true,
    execPath: '/opt/botmux',
    environmentPath: '/usr/local/bin:/usr/bin:/bin',
    loginShellPath: '/usr/local/bin:/usr/bin:/bin',
    ...over,
  };
}

function writeFakeBin(name: string, script: string): string {
  mkdirSync(fakeBin, { recursive: true });
  const file = join(fakeBin, name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function readyPath(): string {
  return join(configDir(), 'lock-ready');
}

function waitForReady(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (existsSync(readyPath())) return resolve();
      if (Date.now() > deadline) return reject(new Error('lock holder never became ready'));
      setTimeout(tick, 25);
    };
    tick();
  });
}

function holdLockInChild(holdMs: number): Promise<{ code: number | null; stderr: string }> {
  const lockDir = configDir();
  const ready = readyPath();
  const source = `
    import { withFileLockSync } from './src/utils/file-lock.js';
    import { mkdirSync, writeFileSync } from 'node:fs';
    const dir = ${JSON.stringify(lockDir)};
    const ready = ${JSON.stringify(ready)};
    mkdirSync(dir, { recursive: true });
    withFileLockSync(dir + '/autostart', () => {
      writeFileSync(ready, 'held');
      const end = Date.now() + ${holdMs};
      while (Date.now() < end) {}
    });
  `;
  const child = spawnTsEvalWithRepoImports(source, { cwd: process.cwd(), env: { ...process.env } });
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => { stderr += String(d); });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr })));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-sec-autostart-'));
  fakeBin = join(home, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('APPDATA', join(home, 'AppData', 'Roaming'));
  vi.stubEnv('PATH', `${fakeBin}${delimiter}${process.env.PATH ?? ''}`);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('1. Cross-platform template validation, escaping, and PATH sanitization', () => {
  it('assertSafeSingleLinePath rejects NUL, CR, LF, and double quotes when requested', () => {
    expect(assertSafeSingleLinePath('/opt/botmux/bin', 'execPath')).toBe('/opt/botmux/bin');
    expect(() => assertSafeSingleLinePath('/opt/a\0b', 'execPath')).toThrow(/execPath/);
    expect(() => assertSafeSingleLinePath('/opt/a\nb', 'configDir')).toThrow(/configDir/);
    expect(() => assertSafeSingleLinePath('/opt/a\rb', 'logDir')).toThrow(/logDir/);
    expect(assertSafeSingleLinePath('/opt/a"b', 'execPath')).toBe('/opt/a"b');
    expect(() => assertSafeSingleLinePath('C:\\a"b', 'scriptPath', { forbidDoubleQuote: true })).toThrow(/scriptPath/);
  });

  it('sanitizeDurablePathEntries drops NUL/CR/LF entries and Windows double-quote entries', () => {
    const posix = sanitizeDurablePathEntries(
      '/usr/local/bin:/evil\nExecStartPre=/bin/sh:/bad\rcmd:/nul\0dir:/usr/bin',
      'linux',
    );
    expect(posix).toBe('/usr/local/bin:/usr/bin');

    const win = sanitizeDurablePathEntries(
      'C:\\Tools;C:\\Bad"&calc.exe;C:\\Line1\r\ncalc.exe;C:\\Nul\0Path;C:\\Windows',
      'win32',
    );
    expect(win).toBe('C:\\Tools;C:\\Windows');

    // Leading/trailing newline must drop the whole entry, not survive after trim().
    expect(sanitizeDurablePathEntries('/usr/bin:\nExecStart=/evil', 'linux')).toBe('/usr/bin');
    // When every entry is malicious, autostartPath falls back cleanly.
    expect(autostartPath('C:\\Bad"&calc.exe;C:\\Bad\nLine', 'win32'))
      .toBe('%SystemRoot%\\System32;%SystemRoot%;%SystemRoot%\\System32\\Wbem');
  });

  it('macOS plistContent and watchdogPlistContent reject injected newlines/NUL and strip XML 1.0 control chars', () => {
    for (const bad of ['/bad\n<key>Evil</key>', '/bad\rdir', '/bad\0dir']) {
      expect(() => plistContent(baseOpts({ configDir: bad }))).toThrow();
      expect(() => plistContent(baseOpts({ logDir: bad }))).toThrow();
      expect(() => plistContent(baseOpts({ execPath: bad }))).toThrow();
      expect(() => plistContent(baseOpts({ pkgRoot: bad }))).toThrow();
      expect(() => watchdogPlistContent(baseOpts({ configDir: bad }))).toThrow();
      expect(() => watchdogPlistContent(baseOpts({ logDir: bad }))).toThrow();
      expect(() => watchdogPlistContent(baseOpts({ execPath: bad }))).toThrow();
      expect(() => watchdogPlistContent(baseOpts({ pkgRoot: bad }))).toThrow();
    }

    const xml = plistContent(baseOpts({
      environmentPath: '/opt/ok\x07\x1B&<dir>:/evil\n</string><key>Run</key>:/usr/bin',
    }));
    expect(xml).toContain('/opt/ok&amp;&lt;dir&gt;:/usr/bin');
    expect(xml).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F]/);
    expect(xml).not.toContain('<key>Run</key>');

    const wdXml = watchdogPlistContent(baseOpts({
      environmentPath: '/opt/wd\x01\x08&bin:/usr/bin',
    }));
    expect(wdXml).toContain('/opt/wd&amp;bin:/usr/bin');
    expect(wdXml).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F]/);
  });

  it('Linux systemd unit escapes specifiers, quotes special tokens, blocks directive injection, and round-trips PATH', () => {
    // Reject directive injection via newlines/NUL in paths.
    expect(() => unitContent(baseOpts({ configDir: '/home/u/.botmux\nExecStartPre=/bin/pwn' }))).toThrow();
    expect(() => unitContent(baseOpts({ execPath: '/opt/botmux\nExecStartPre=/bin/pwn' }))).toThrow();
    expect(() => unitContent(baseOpts({ pkgRoot: '/opt/pkg\r\nUser=root', standalone: false }))).toThrow();

    // Plain tokens stay unquoted for historical compatibility.
    expect(escapeSystemdArg('/opt/botmux')).toBe('/opt/botmux');
    expect(escapeSystemdArg('/opt/100%h/botmux')).toBe('/opt/100%%h/botmux');
    expect(formatSystemdEnvPath('/usr/local/bin:/usr/bin')).toBe('Environment=PATH=/usr/local/bin:/usr/bin');
    expect(formatSystemdEnvPath('/opt/100%/bin:/usr/bin')).toBe('Environment=PATH=/opt/100%%/bin:/usr/bin');

    // Special tokens (space, quote, single quote, backslash) are double-quoted and escaped.
    expect(escapeSystemdArg('/opt/My App/botmux')).toBe('"/opt/My App/botmux"');
    expect(escapeSystemdArg('/opt/it\'s/botmux')).toBe('"/opt/it\'s/botmux"');
    expect(escapeSystemdArg('/opt/a"b\\c%u/botmux')).toBe('"/opt/a\\"b\\\\c%%u/botmux"');

    const trickyPath = '/opt/My Tools/bin:/opt/a"b/bin:/opt/c\\d/bin:/opt/e\'f/bin:/opt/100%h/bin:/usr/bin';
    const unit = unitContent(baseOpts({
      configDir: '/home/u/100%u/.botmux',
      execPath: '/opt/My App/100%h/botmux',
      environmentPath: `${trickyPath}:/bad\nExecStartPre=/bin/sh`,
    }));

    expect(unit).toContain('WorkingDirectory=/home/u/100%%u/.botmux');
    expect(unit).toContain('ExecStart="/opt/My App/100%%h/botmux" start');
    expect(unit).toContain('ExecStop="/opt/My App/100%%h/botmux" stop');
    expect(unit).not.toContain('ExecStartPre=');
    expect(unit).toContain(
      'Environment="PATH=/opt/My Tools/bin:/opt/a\\"b/bin:/opt/c\\\\d/bin:/opt/e\'f/bin:/opt/100%%h/bin:/usr/bin"',
    );

    // Round-trip idempotency for both quoted and unquoted forms.
    const extracted = unitPathFromContent(unit);
    expect(extracted).toBe(trickyPath);
    const reRendered = unitContent(baseOpts({
      configDir: '/home/u/100%u/.botmux',
      execPath: '/opt/My App/100%h/botmux',
      environmentPath: extracted,
    }));
    expect(reRendered).toBe(unit);

    // Unquoted percent form also round-trips cleanly.
    const pctPath = '/opt/50%off/bin:/usr/bin';
    const pctUnit = unitContent(baseOpts({ environmentPath: pctPath }));
    expect(pctUnit).toContain('Environment=PATH=/opt/50%%off/bin:/usr/bin');
    expect(unitPathFromContent(pctUnit)).toBe(pctPath);
  });

  it('Windows templates reject quotes/newlines/NUL, escape % in path literals, and drop unsafe PATH entries', () => {
    for (const bad of ['C:\\a" & calc.exe', 'C:\\a\r\ncalc.exe', 'C:\\a\nb', 'C:\\a\0b']) {
      expect(() => windowsScriptContent(baseOpts({ configDir: bad }))).toThrow();
      expect(() => windowsScriptContent(baseOpts({ logDir: bad }))).toThrow();
      expect(() => windowsScriptContent(baseOpts({ execPath: bad }))).toThrow();
      expect(() => windowsScriptContent(baseOpts({ pkgRoot: bad }))).toThrow();
      expect(() => windowsLauncherContent(bad)).toThrow();
    }

    const script = windowsScriptContent(baseOpts({
      configDir: 'C:\\Users\\a%COMSPEC%b\\.botmux',
      logDir: 'C:\\Users\\a%TEMP%b\\logs',
      execPath: 'C:\\Program Files\\%EVIL%\\botmux.exe',
      environmentPath: 'C:\\Tools;C:\\Bad"&calc.exe;C:\\Evil\r\ncalc.exe;C:\\100%Bin',
    }));

    expect(script).toContain('set "PATH=C:\\Tools;C:\\100%%Bin"');
    expect(script).not.toContain('calc.exe');
    expect(script).toContain('cd /d "C:\\Users\\a%%COMSPEC%%b\\.botmux"');
    expect(script).toContain('"C:\\Program Files\\%%EVIL%%\\botmux.exe" "start"');
    expect(script).toContain('>> "C:\\Users\\a%%TEMP%%b\\logs');

    // createWindowsTask also fails closed if HOME/USERPROFILE produces an unsafe scriptPath.
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const badHome = join(home, 'bad"home');
    vi.stubEnv('HOME', badHome);
    vi.stubEnv('USERPROFILE', badHome);
    expect(() => enableAutostart(baseOpts())).toThrow(/scriptPath/);
  });
});

describe('2. Atomic 0o600 no-symlink writes across all autostart artifacts', () => {
  it('markWatchdogStopped creates 0o700 configDir, 0o600 marker, and refuses symlink traversal', () => {
    const cfg = join(home, 'fresh-config');
    markWatchdogStopped(cfg);
    expect(statSync(cfg).mode & 0o777).toBe(0o700);
    const marker = join(cfg, 'watchdog-stopped');
    expect(statSync(marker).mode & 0o777).toBe(0o600);

    const decoy = join(home, 'decoy-marker.txt');
    writeFileSync(decoy, 'KEEP-INTACT');
    const symCfg = join(home, 'sym-config');
    mkdirSync(symCfg, { recursive: true });
    symlinkSync(decoy, join(symCfg, 'watchdog-stopped'));

    expect(() => markWatchdogStopped(symCfg)).toThrow(/symlink/i);
    expect(readFileSync(decoy, 'utf-8')).toBe('KEEP-INTACT');
    expect(lstatSync(join(symCfg, 'watchdog-stopped')).isSymbolicLink()).toBe(true);
  });

  it('macOS enable/refresh write 0o600 plists & hash and never follow target symlinks', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const stateFile = join(home, 'launchd-state.txt');
    writeFakeBin('launchctl', `
STATE="${stateFile}"
touch "$STATE"
case "$1" in
  print)
    label="\${2##*/}"
    if grep -Fxq "$label" "$STATE"; then echo "service = $label"; exit 0; fi
    echo "Could not find service \\"$label\\" in domain for user gui: 0" >&2
    exit 3
    ;;
  bootstrap)
    label="$(basename "$3" .plist)"
    grep -Fxq "$label" "$STATE" || echo "$label" >> "$STATE"
    exit 0
    ;;
  *) exit 0 ;;
esac
`);

    enableAutostart(baseOpts());
    expect(statSync(configDir()).mode & 0o777).toBe(0o700);
    expect(statSync(join(agentsDir(), 'com.botmux.daemon.plist')).mode & 0o777).toBe(0o600);
    expect(statSync(join(agentsDir(), 'com.botmux.watchdog.plist')).mode & 0o777).toBe(0o600);
    expect(statSync(join(configDir(), 'watchdog-applied.sha256')).mode & 0o777).toBe(0o600);

    // Plant a symlink at daemon plist pointing to a decoy file: must NOT overwrite decoy.
    const decoy = join(home, 'decoy-mac.txt');
    writeFileSync(decoy, 'MAC-DECOY');
    rmSync(join(agentsDir(), 'com.botmux.daemon.plist'));
    symlinkSync(decoy, join(agentsDir(), 'com.botmux.daemon.plist'));

    expect(() => enableAutostart(baseOpts())).toThrow(/symlink/i);
    expect(readFileSync(decoy, 'utf-8')).toBe('MAC-DECOY');
  });

  it('Linux enable/refresh write 0o600 units and never follow target symlinks', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    writeFakeBin('systemctl', 'exit 0');
    writeFakeBin('loginctl', 'echo "Linger=yes"; exit 0');

    enableAutostart(baseOpts());
    expect(statSync(join(systemdDir(), 'botmux.service')).mode & 0o777).toBe(0o600);
    expect(statSync(join(systemdDir(), 'botmux-watchdog.service')).mode & 0o777).toBe(0o600);
    expect(statSync(join(systemdDir(), 'botmux-watchdog.timer')).mode & 0o777).toBe(0o600);

    // Plant a symlink at botmux.service pointing to a decoy file: must NOT overwrite decoy.
    const decoy = join(home, 'decoy-linux.txt');
    writeFileSync(decoy, 'LINUX-DECOY');
    rmSync(join(systemdDir(), 'botmux.service'));
    symlinkSync(decoy, join(systemdDir(), 'botmux.service'));

    expect(() => enableAutostart(baseOpts())).toThrow(/symlink/i);
    expect(readFileSync(decoy, 'utf-8')).toBe('LINUX-DECOY');

    // Also verify refreshAutostart refuses symlink on watchdog service.
    rmSync(join(systemdDir(), 'botmux.service'));
    writeFileSync(join(systemdDir(), 'botmux.service'), '[Service]\nEnvironment=PATH=/usr/bin\n');
    rmSync(join(systemdDir(), 'botmux-watchdog.service'));
    symlinkSync(decoy, join(systemdDir(), 'botmux-watchdog.service'));

    expect(() => refreshAutostart(baseOpts())).toThrow(/symlink/i);
    expect(readFileSync(decoy, 'utf-8')).toBe('LINUX-DECOY');
  });

  it('Windows enable writes 0o600 .cmd and Startup .vbs and never follows target symlinks', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    // Force Startup fallback so both autostart.cmd and botmux-autostart.vbs are written.
    writeFakeBin('schtasks', 'echo "Access is denied" >&2; exit 1');

    enableAutostart(baseOpts());
    const script = join(configDir(), 'autostart.cmd');
    const launcher = join(windowsStartupDir(), 'botmux-autostart.vbs');
    expect(statSync(script).mode & 0o777).toBe(0o600);
    expect(statSync(launcher).mode & 0o777).toBe(0o600);

    // Symlink at autostart.cmd must fail closed without touching decoy.
    const decoy = join(home, 'decoy-win.txt');
    writeFileSync(decoy, 'WIN-DECOY');
    rmSync(script);
    symlinkSync(decoy, script);

    expect(() => enableAutostart(baseOpts())).toThrow(/symlink/i);
    expect(readFileSync(decoy, 'utf-8')).toBe('WIN-DECOY');

    // Symlink at Startup launcher must fail closed without touching decoy.
    rmSync(script);
    rmSync(launcher);
    symlinkSync(decoy, launcher);

    expect(() => enableAutostart(baseOpts())).toThrow(/symlink/i);
    expect(readFileSync(decoy, 'utf-8')).toBe('WIN-DECOY');
  });
});

describe('3. Cross-platform autostart.lock serialization & clean release before process.exit(1)', () => {
  it('Linux disable waits for cross-process lock and refresh skips on contended lock', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    writeFakeBin('systemctl', 'exit 0');
    mkdirSync(systemdDir(), { recursive: true });
    writeFileSync(join(systemdDir(), 'botmux.service'), '[Unit]\n');
    writeFileSync(join(systemdDir(), 'botmux-watchdog.service'), '[Unit]\n');
    writeFileSync(join(systemdDir(), 'botmux-watchdog.timer'), '[Unit]\n');

    const holder = holdLockInChild(1300);
    await waitForReady();
    expect(existsSync(join(configDir(), 'autostart.lock'))).toBe(true);

    const start = Date.now();
    disableAutostart(baseOpts());
    const elapsed = Date.now() - start;

    const { code, stderr } = await holder;
    expect(code, stderr).toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(700);
    expect(existsSync(join(systemdDir(), 'botmux.service'))).toBe(false);
    expect(existsSync(join(configDir(), 'autostart.lock'))).toBe(false);

    // Refresh under a longer lock skips promptly with false.
    rmSync(readyPath(), { force: true });
    writeFileSync(join(systemdDir(), 'botmux.service'), '[Unit]\n');
    const holder2 = holdLockInChild(3100);
    await waitForReady();
    const rStart = Date.now();
    const changed = refreshAutostart(baseOpts());
    const rElapsed = Date.now() - rStart;
    const res2 = await holder2;
    expect(res2.code, res2.stderr).toBe(0);
    expect(changed).toBe(false);
    expect(rElapsed).toBeLessThan(4000);
  }, 30_000);

  it('Windows disable waits for cross-process lock and refresh skips on contended lock', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    writeFakeBin('schtasks', 'exit 0');
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), 'autostart.cmd'), '@echo off\n');

    const holder = holdLockInChild(1300);
    await waitForReady();

    const start = Date.now();
    disableAutostart(baseOpts());
    const elapsed = Date.now() - start;

    const { code, stderr } = await holder;
    expect(code, stderr).toBe(0);
    expect(elapsed).toBeGreaterThanOrEqual(700);
    expect(existsSync(join(configDir(), 'autostart.cmd'))).toBe(false);
    expect(existsSync(join(configDir(), 'autostart.lock'))).toBe(false);

    // Contended refresh skips promptly with false.
    rmSync(readyPath(), { force: true });
    writeFileSync(join(configDir(), 'autostart.cmd'), '@echo off\n');
    const holder2 = holdLockInChild(3100);
    await waitForReady();
    const rStart = Date.now();
    const changed = refreshAutostart(baseOpts());
    const rElapsed = Date.now() - rStart;
    const res2 = await holder2;
    expect(res2.code, res2.stderr).toBe(0);
    expect(changed).toBe(false);
    expect(rElapsed).toBeLessThan(4000);
  }, 30_000);

  it('releases autostart.lock BEFORE calling process.exit(1) on Linux and Windows failures', () => {
    let lockExistedAtExit: boolean | undefined;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      lockExistedAtExit = existsSync(join(configDir(), 'autostart.lock'));
      return undefined as never;
    }) as never);

    // Linux enable without systemd bus -> must release lock before exit(1).
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    writeFakeBin('systemctl', 'echo "Failed to connect to bus" >&2; exit 1');
    enableAutostart(baseOpts());
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(lockExistedAtExit).toBe(false);
    expect(existsSync(join(configDir(), 'autostart.lock'))).toBe(false);

    // Windows disable when task delete fails and task still exists -> release lock before exit(1).
    exitSpy.mockClear();
    lockExistedAtExit = undefined;
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    writeFakeBin('schtasks', `
case "$1" in
  /Delete) echo "Access is denied" >&2; exit 1 ;;
  /Query) echo "TaskName: botmux-daemon"; exit 0 ;;
  *) exit 0 ;;
esac
`);
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), 'autostart.cmd'), '@echo off\n');
    disableAutostart(baseOpts());
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(lockExistedAtExit).toBe(false);
    expect(existsSync(join(configDir(), 'autostart.lock'))).toBe(false);
  });
});

describe('4. Fail-closed uninstall & watchdog inspection parity', () => {
  it('Linux disable retains watchdog units and exits 1 when timer remains active, enabled, or unknown', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    const setupUnits = () => {
      mkdirSync(systemdDir(), { recursive: true });
      writeFileSync(join(systemdDir(), 'botmux.service'), '[Unit]\n');
      writeFileSync(join(systemdDir(), 'botmux-watchdog.service'), '[Unit]\n');
      writeFileSync(join(systemdDir(), 'botmux-watchdog.timer'), '[Unit]\n');
    };

    // Case A: disable --now fails, is-active still active -> retain watchdog units, still clean main unit, exit 1.
    setupUnits();
    writeFakeBin('systemctl', `
case "$2" in
  show-environment|daemon-reload) exit 0 ;;
  disable)
    if echo "$*" | grep -q "botmux-watchdog.timer"; then echo "denied" >&2; exit 1; fi
    exit 0
    ;;
  is-active) echo "active"; exit 0 ;;
  is-enabled) echo "disabled"; exit 1 ;;
  *) exit 0 ;;
esac
`);
    disableAutostart(baseOpts());
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(existsSync(join(systemdDir(), 'botmux-watchdog.timer'))).toBe(true);
    expect(existsSync(join(systemdDir(), 'botmux-watchdog.service'))).toBe(true);
    expect(existsSync(join(systemdDir(), 'botmux.service'))).toBe(false);

    // Case B: disable --now fails, is-active inactive, is-enabled still enabled -> retain watchdog units, exit 1.
    exitSpy.mockClear();
    setupUnits();
    writeFakeBin('systemctl', `
case "$2" in
  show-environment|daemon-reload) exit 0 ;;
  disable)
    if echo "$*" | grep -q "botmux-watchdog.timer"; then echo "denied" >&2; exit 1; fi
    exit 0
    ;;
  is-active) echo "inactive"; exit 3 ;;
  is-enabled) echo "enabled"; exit 0 ;;
  *) exit 0 ;;
esac
`);
    disableAutostart(baseOpts());
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(existsSync(join(systemdDir(), 'botmux-watchdog.timer'))).toBe(true);
    expect(existsSync(join(systemdDir(), 'botmux-watchdog.service'))).toBe(true);

    // Case C: disable --now fails, probes return inconclusive error -> fail closed, retain watchdog units, exit 1.
    exitSpy.mockClear();
    setupUnits();
    writeFakeBin('systemctl', `
case "$2" in
  show-environment|daemon-reload) exit 0 ;;
  disable)
    if echo "$*" | grep -q "botmux-watchdog.timer"; then echo "transient" >&2; exit 1; fi
    exit 0
    ;;
  is-active|is-enabled) echo "transient systemd error" >&2; exit 1 ;;
  *) exit 0 ;;
esac
`);
    disableAutostart(baseOpts());
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(existsSync(join(systemdDir(), 'botmux-watchdog.timer'))).toBe(true);
    expect(existsSync(join(systemdDir(), 'botmux-watchdog.service'))).toBe(true);

    // Case D: disable --now fails because timer is already inactive & disabled -> unlink cleanly, exit 0.
    exitSpy.mockClear();
    setupUnits();
    writeFakeBin('systemctl', `
case "$2" in
  show-environment|daemon-reload) exit 0 ;;
  disable)
    if echo "$*" | grep -q "botmux-watchdog.timer"; then echo "Unit botmux-watchdog.timer does not exist" >&2; exit 1; fi
    exit 0
    ;;
  is-active) echo "inactive"; exit 3 ;;
  is-enabled) echo "disabled"; exit 1 ;;
  *) exit 0 ;;
esac
`);
    disableAutostart(baseOpts());
    expect(exitSpy).not.toHaveBeenCalled();
    expect(existsSync(join(systemdDir(), 'botmux-watchdog.timer'))).toBe(false);
    expect(existsSync(join(systemdDir(), 'botmux-watchdog.service'))).toBe(false);
    expect(existsSync(join(systemdDir(), 'botmux.service'))).toBe(false);
  });

  it('Linux inspectAutostart and autostartHookFileExists detect watchdog units and is-active state', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');

    // No bus, watchdog-only timer file present.
    writeFakeBin('systemctl', 'exit 1');
    expect(autostartHookFileExists()).toBe(false);
    expect(inspectAutostart()).toEqual({ supported: true, enabled: false });

    mkdirSync(systemdDir(), { recursive: true });
    writeFileSync(join(systemdDir(), 'botmux-watchdog.timer'), '[Timer]\n');
    expect(autostartHookFileExists()).toBe(true);
    expect(inspectAutostart()).toEqual({ supported: true, enabled: true });

    // Remove timer file, keep only watchdog service file.
    rmSync(join(systemdDir(), 'botmux-watchdog.timer'));
    writeFileSync(join(systemdDir(), 'botmux-watchdog.service'), '[Service]\n');
    expect(autostartHookFileExists()).toBe(true);
    expect(inspectAutostart()).toEqual({ supported: true, enabled: true });

    // Remove all files, but systemd reports watchdog timer is still active.
    rmSync(join(systemdDir(), 'botmux-watchdog.service'));
    writeFakeBin('systemctl', `
case "$2" in
  show-environment) exit 0 ;;
  is-active)
    if [ "$3" = "botmux-watchdog.timer" ]; then echo "active"; exit 0; fi
    echo "inactive"; exit 3
    ;;
  is-enabled) echo "disabled"; exit 1 ;;
  *) exit 1 ;;
esac
`);
    expect(autostartHookFileExists()).toBe(false);
    expect(inspectAutostart()).toEqual({ supported: true, enabled: true });
  });

  it('Windows disable preserves autostart.cmd and exits 1 if schtasks /Delete fails and task still exists', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    mkdirSync(configDir(), { recursive: true });
    mkdirSync(windowsStartupDir(), { recursive: true });
    const script = join(configDir(), 'autostart.cmd');
    const launcher = join(windowsStartupDir(), 'botmux-autostart.vbs');
    writeFileSync(script, '@echo off\n');
    writeFileSync(launcher, 'Set shell = CreateObject("WScript.Shell")\n');

    // Delete fails, Query confirms task still exists -> keep autostart.cmd, exit 1.
    writeFakeBin('schtasks', `
case "$1" in
  /Delete) echo "Access is denied" >&2; exit 1 ;;
  /Query) echo "TaskName: botmux-daemon"; exit 0 ;;
  *) exit 0 ;;
esac
`);
    disableAutostart(baseOpts());
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(existsSync(script)).toBe(true);
    expect(existsSync(launcher)).toBe(false);

    // Delete fails, Query confirms task does not exist -> remove autostart.cmd cleanly, exit 0.
    exitSpy.mockClear();
    writeFakeBin('schtasks', `
case "$1" in
  /Delete) echo "ERROR: The system cannot find the file specified." >&2; exit 1 ;;
  /Query) echo "ERROR: The system cannot find the file specified." >&2; exit 1 ;;
  *) exit 0 ;;
esac
`);
    disableAutostart(baseOpts());
    expect(exitSpy).not.toHaveBeenCalled();
    expect(existsSync(script)).toBe(false);
  });

  it('macOS disable clears watchdog-applied.sha256 once watchdog is absent and fails closed if main daemon bootout fails', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const uid = userInfo().uid;

    mkdirSync(agentsDir(), { recursive: true });
    mkdirSync(configDir(), { recursive: true });
    const daemonPlist = join(agentsDir(), 'com.botmux.daemon.plist');
    const watchdogPlist = join(agentsDir(), 'com.botmux.watchdog.plist');
    const appliedHash = join(configDir(), 'watchdog-applied.sha256');
    writeFileSync(daemonPlist, '<plist/>');
    writeFileSync(watchdogPlist, '<plist/>');
    writeFileSync(appliedHash, 'abc123deadbeef');

    // Watchdog unloads cleanly -> absent; main daemon refuses bootout -> stays loaded.
    const wdState = join(home, 'wd-loaded');
    writeFileSync(wdState, '1');
    writeFakeBin('launchctl', `
case "$1" in
  print)
    if [ "$2" = "gui/${uid}/com.botmux.daemon" ]; then
      echo "service = com.botmux.daemon"
      exit 0
    fi
    if [ "$2" = "gui/${uid}/com.botmux.watchdog" ]; then
      if [ -f "${wdState}" ]; then echo "service = com.botmux.watchdog"; exit 0; fi
      echo 'Could not find service "com.botmux.watchdog" in domain for user gui: ${uid}' >&2
      exit 3
    fi
    exit 3
    ;;
  bootout)
    if [ "$2" = "gui/${uid}/com.botmux.watchdog" ]; then rm -f "${wdState}"; exit 0; fi
    echo "Boot-out failed: 1: Operation not permitted" >&2
    exit 1
    ;;
  unload)
    echo "Unload failed" >&2
    exit 1
    ;;
  *) exit 0 ;;
esac
`);

    expect(() => disableAutostart(baseOpts())).toThrow(/com\.botmux\.daemon/);
    // Watchdog was confirmed unloaded -> its applied hash and plist are already gone.
    expect(existsSync(appliedHash)).toBe(false);
    expect(existsSync(watchdogPlist)).toBe(false);
    // Main daemon remained loaded -> its plist MUST be preserved (fail-closed).
    expect(existsSync(daemonPlist)).toBe(true);

    // Also verify inconclusive post-bootout state for main daemon retains its plist.
    const daemonBooted = join(home, 'daemon-booted');
    writeFakeBin('launchctl', `
case "$1" in
  print)
    if [ "$2" = "gui/${uid}/com.botmux.daemon" ]; then
      if [ -f "${daemonBooted}" ]; then
        echo "launchctl print: transient domain error" >&2
        exit 1
      fi
      echo "service = com.botmux.daemon"
      exit 0
    fi
    echo 'Could not find service "com.botmux.watchdog" in domain for user gui: ${uid}' >&2
    exit 3
    ;;
  bootout)
    if [ "$2" = "gui/${uid}/com.botmux.daemon" ]; then touch "${daemonBooted}"; exit 1; fi
    exit 0
    ;;
  unload) exit 1 ;;
  *) exit 0 ;;
esac
`);
    expect(() => disableAutostart(baseOpts())).toThrow(/com\.botmux\.daemon/);
    expect(existsSync(daemonPlist)).toBe(true);
  });
});
