/**
 * macOS launchd parity for the crash watchdog (#5059).
 *
 * Covers the com.botmux.watchdog.plist rendering (ProgramArguments /
 * StartInterval / RunAtLoad / PATH / env marker / logs / XML escaping), the
 * enable/disable/status/refresh state machine against an in-memory launchctl
 * registry, the legacy upgrade path (daemon plist only), and the Dashboard /
 * refresh gating predicates. The `__watchdog` command's own marker semantics
 * are covered by the real-CLI test in autostart-watchdog-marker.test.ts and by
 * the Linux watchdog unit tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, join } from 'node:path';

// Minimal in-memory launchd registry so bootstrap/bootout/print behave like
// the real GUI domain instead of a blanket status-0 stub. The factory only
// touches `state` inside the spawn implementation, so the const below is
// initialized before any spawn call (same pattern as autostart-watchdog.test.ts).
const state: {
  loaded: Set<string>;
  calls: { cmd: string; args: string[] }[];
  failLoad: boolean;
  failBootout: boolean;
  printFail: boolean;
} = {
  loaded: new Set(),
  calls: [],
  failLoad: false,
  failBootout: false,
  printFail: false,
};

vi.mock('node:child_process', () => ({
  spawnSync: vi.fn((cmd: string, args: readonly string[]) => {
    const a = [...(args ?? [])];
    state.calls.push({ cmd, args: a });
    if (cmd === 'launchctl') {
      if (a[0] === 'print') {
        const label = a[1]?.split('/').pop() ?? '';
        if (state.printFail) return { status: 1, stdout: '', stderr: 'print failed transiently' };
        return { status: state.loaded.has(label) ? 0 : 3, stdout: '', stderr: '' };
      }
      if (a[0] === 'bootstrap') {
        if (state.failLoad) return { status: 1, stdout: '', stderr: 'boom' };
        const plist = a[2] ?? '';
        state.loaded.add(basename(plist).replace(/\.plist$/, ''));
        return { status: 0, stdout: '', stderr: '' };
      }
      if (a[0] === 'bootout') {
        if (state.failBootout) return { status: 1, stdout: '', stderr: 'bootout denied' };
        const label = a[1]?.split('/').pop() ?? '';
        state.loaded.delete(label);
        return { status: 0, stdout: '', stderr: '' };
      }
      if (a[0] === 'load') {
        if (state.failLoad) return { status: 1, stdout: '', stderr: 'boom' };
        const plist = a[a.length - 1] ?? '';
        state.loaded.add(basename(plist).replace(/\.plist$/, ''));
        return { status: 0, stdout: '', stderr: '' };
      }
      if (a[0] === 'unload') {
        if (state.failBootout) return { status: 1, stdout: '', stderr: 'unload denied' };
        const plist = a[a.length - 1] ?? '';
        state.loaded.delete(basename(plist).replace(/\.plist$/, ''));
        return { status: 0, stdout: '', stderr: '' };
      }
    }
    return { status: 0, stdout: '', stderr: '' };
  }),
}));

import {
  AUTOSTART_UNIT_ENV,
  autostartHookFileExists,
  autostartStatus,
  disableAutostart,
  enableAutostart,
  inspectAutostart,
  plistPathFromContent,
  refreshAutostart,
  watchdogPlistContent,
  type AutostartOpts,
} from '../src/autostart.js';

const DAEMON_LABEL = 'com.botmux.daemon';
const WATCHDOG_LABEL = 'com.botmux.watchdog';
const INTERVAL = 30;
const UID = userInfo().uid;

let home: string;
function opts(over: Partial<AutostartOpts> = {}): AutostartOpts {
  return {
    pkgRoot: join(home, 'pkg'),
    configDir: join(home, '.botmux'),
    logDir: join(home, '.botmux', 'logs'),
    standalone: true,
    execPath: '/opt/botmux',
    environmentPath: '/home/u/.local/bin:/usr/bin',
    ...over,
  };
}

function agentsDir(): string {
  return join(home, 'Library', 'LaunchAgents');
}
function daemonPlist(): string {
  return join(agentsDir(), `${DAEMON_LABEL}.plist`);
}
function watchdogPlist(): string {
  return join(agentsDir(), `${WATCHDOG_LABEL}.plist`);
}
function launchCalls(predicate: (c: { cmd: string; args: string[] }) => boolean) {
  return state.calls.filter(predicate);
}

describe('macOS watchdog plist rendering', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-mac-wd-'));
    vi.stubEnv('HOME', home);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    state.loaded.clear();
    state.calls.length = 0;
    state.failLoad = false;
    state.failBootout = false;
    state.printFail = false;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('renders the watchdog LaunchAgent with the same program/PATH/env/log rules as the daemon plist', () => {
    const xml = watchdogPlistContent(opts());

    expect(xml).toContain(`<string>${WATCHDOG_LABEL}</string>`);
    // Standalone binary: one ProgramArguments element for the binary itself.
    expect(xml).toContain('<string>/opt/botmux</string>');
    expect(xml).toContain('<string>__watchdog</string>');
    expect(xml.indexOf('/opt/botmux')).toBeLessThan(xml.indexOf('__watchdog'));
    expect(xml).toContain(`<integer>${INTERVAL}</integer>`);
    expect(xml).toContain('<key>RunAtLoad</key>\n    <false/>');
    expect(xml).toContain(`<string>${join(home, '.botmux')}</string>`);
    expect(xml).toContain('<key>PATH</key>\n        <string>/home/u/.local/bin:/usr/bin</string>');
    expect(xml).toContain(`<key>${AUTOSTART_UNIT_ENV}</key>\n        <string>1</string>`);
    expect(xml).toContain(`<string>${join(home, '.botmux', 'logs', 'watchdog-out.log')}</string>`);
    expect(xml).toContain(`<string>${join(home, '.botmux', 'logs', 'watchdog-err.log')}</string>`);
    // The daemon plist keeps its own log files; the watchdog must not share them.
    expect(xml).not.toContain('autostart-out.log');
    expect(xml).not.toContain('autostart-err.log');
  });

  it('renders the Node shape as node + dist/cli.js + __watchdog', () => {
    const xml = watchdogPlistContent(opts({
      standalone: false,
      execPath: '/usr/local/bin/node',
      pkgRoot: '/usr/local/lib/botmux',
    }));
    expect(xml).toContain('<string>/usr/local/bin/node</string>');
    expect(xml).toContain('<string>/usr/local/lib/botmux/dist/cli.js</string>');
    expect(xml).toContain('<string>__watchdog</string>');
  });

  it('XML-escapes paths and values containing & < >', () => {
    const weird = '/tmp/a&b<c>d';
    const xml = watchdogPlistContent(opts({
      configDir: weird,
      environmentPath: `/weird&bin</usr/bin>:/usr/bin`,
      logDir: join(weird, 'logs'),
    }));
    expect(xml).toContain('/tmp/a&amp;b&lt;c&gt;d');
    expect(xml).toContain('/weird&amp;bin&lt;/usr/bin&gt;');
    // Raw special characters must not survive inside element text.
    expect(xml).not.toContain('a&b<c>d');
    expect(xml).not.toContain('weird&bin</usr/bin>');
    // Every element text is escaped; the XML declaration / DOCTYPE remain intact.
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
  });

  it('keeps a render → extract → re-render round trip idempotent for entity paths', () => {
    const weird = '/tmp/R&D<tools>/bin';
    const first = watchdogPlistContent(opts({ environmentPath: `${weird}:/usr/bin` }));
    // Reading the persisted PATH must recover the literal characters, not entities.
    expect(plistPathFromContent(first)).toContain(weird);

    const second = watchdogPlistContent(opts({ environmentPath: plistPathFromContent(first)! }));
    expect(second).toContain('/tmp/R&amp;D&lt;tools&gt;/bin');
    expect(second).not.toContain('&amp;amp;');
    expect(second).not.toContain('&amp;lt;');

    const third = watchdogPlistContent(opts({ environmentPath: plistPathFromContent(second)! }));
    expect(third).toBe(second);
  });
});

describe('macOS autostart enable/disable/status', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-mac-wd-'));
    vi.stubEnv('HOME', home);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    state.loaded.clear();
    state.calls.length = 0;
    state.failLoad = false;
    state.failBootout = false;
    state.printFail = false;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('enable writes both plists and bootstraps only the watchdog when nothing is loaded', () => {
    enableAutostart(opts());

    expect(existsSync(daemonPlist())).toBe(true);
    expect(existsSync(watchdogPlist())).toBe(true);
    const wd = readFileSync(watchdogPlist(), 'utf-8');
    expect(wd).toContain(WATCHDOG_LABEL);
    expect(wd).toContain('__watchdog');
    expect(wd).toContain(`<integer>${INTERVAL}</integer>`);

    // The daemon keeps the conservative write-only-on-fresh-enable policy...
    expect(state.loaded.has(DAEMON_LABEL)).toBe(false);
    expect(launchCalls((c) => c.cmd === 'launchctl' && c.args[0] === 'bootstrap')
      .some((c) => c.args[2] === daemonPlist())).toBe(false);
    // ...while the watchdog is armed immediately (Linux timer is enable --now).
    expect(state.loaded.has(WATCHDOG_LABEL)).toBe(true);
    expect(launchCalls((c) => c.cmd === 'launchctl' && c.args[0] === 'bootstrap')
      .some((c) => c.args[2] === watchdogPlist())).toBe(true);
    // The liveness probe addresses the agent by its gui-domain label.
    expect(launchCalls((c) => c.cmd === 'launchctl' && c.args[0] === 'print')
      .some((c) => c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`)).toBe(true);
  });

  it('enable reloads both agents when they are already loaded', () => {
    state.loaded.add(DAEMON_LABEL);
    state.loaded.add(WATCHDOG_LABEL);
    enableAutostart(opts());

    const bootoutWd = state.calls.findIndex(
      (c) => c.cmd === 'launchctl' && c.args[0] === 'bootout' && c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`,
    );
    const bootoutDaemon = state.calls.findIndex(
      (c) => c.cmd === 'launchctl' && c.args[0] === 'bootout' && c.args[1] === `gui/${UID}/${DAEMON_LABEL}`,
    );
    expect(bootoutWd).toBeGreaterThanOrEqual(0);
    expect(bootoutDaemon).toBeGreaterThanOrEqual(0);
    // Watchdog is installed/loaded after the daemon write, but each agent is
    // bootout+bootstrap as a pair; both end loaded.
    expect(state.loaded.has(WATCHDOG_LABEL)).toBe(true);
    expect(state.loaded.has(DAEMON_LABEL)).toBe(true);
    expect(logSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('崩溃守护'))).toBe(true);
  });

  it('keeps the watchdog plist and warns when launchd cannot load it', () => {
    state.failLoad = true;
    expect(() => enableAutostart(opts())).not.toThrow();

    // The persistent file is still written so the next login loads it even
    // though this session's bootstrap (and legacy load fallback) failed.
    expect(existsSync(watchdogPlist())).toBe(true);
    expect(state.loaded.has(WATCHDOG_LABEL)).toBe(false);
    expect(warnSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('崩溃守护'))).toBe(true);
    // The daemon plist install is independent and still succeeded.
    expect(existsSync(daemonPlist())).toBe(true);
  });

  it('warns and does not throw when watchdog plist file I/O fails', () => {
    mkdirSync(agentsDir(), { recursive: true });
    // A directory occupying the plist path makes readFileSync/writeFileSync fail.
    mkdirSync(watchdogPlist(), { recursive: true });

    expect(() => enableAutostart(opts())).not.toThrow();
    expect(warnSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('崩溃守护 plist 写入失败'))).toBe(true);
    // The primary daemon autostart plist is still installed.
    expect(existsSync(daemonPlist())).toBe(true);
  });

  it('re-enable never shrinks the watchdog PATH already persisted', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(
      watchdogPlist(),
      '<plist><dict><key>PATH</key><string>/home/u/watchdog-tools:/usr/bin</string></dict></plist>',
    );
    enableAutostart(opts({ environmentPath: '/usr/bin:/bin' }));

    const wd = readFileSync(watchdogPlist(), 'utf-8');
    expect(wd).toContain('/home/u/watchdog-tools');
  });

  it('disable unloads and removes the watchdog BEFORE the daemon plist', () => {
    // Simulate a fully enabled + loaded install. Fresh enable bootstraps only
    // the watchdog (the daemon waits for login), so mark the daemon loaded too.
    enableAutostart(opts());
    state.loaded.add(DAEMON_LABEL);
    state.calls.length = 0;
    expect(existsSync(watchdogPlist())).toBe(true);

    disableAutostart(opts());

    expect(existsSync(watchdogPlist())).toBe(false);
    expect(existsSync(daemonPlist())).toBe(false);
    const wdBootout = state.calls.findIndex(
      (c) => c.cmd === 'launchctl' && c.args[0] === 'bootout' && c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`,
    );
    const daemonBootout = state.calls.findIndex(
      (c) => c.cmd === 'launchctl' && c.args[0] === 'bootout' && c.args[1] === `gui/${UID}/${DAEMON_LABEL}`,
    );
    expect(wdBootout).toBeGreaterThanOrEqual(0);
    expect(daemonBootout).toBeGreaterThan(wdBootout);
    expect(state.loaded.has(WATCHDOG_LABEL)).toBe(false);
    expect(state.loaded.has(DAEMON_LABEL)).toBe(false);
  });

  it('disable on a legacy daemon-only machine is clean and does not invent a watchdog file', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    expect(existsSync(watchdogPlist())).toBe(false);

    disableAutostart(opts());

    expect(existsSync(daemonPlist())).toBe(false);
    expect(existsSync(watchdogPlist())).toBe(false);
    // The daemon was not loaded, so no daemon bootout is attempted. The
    // watchdog now always gets one best-effort unload probe to cover a
    // `print` false-negative; that is allowed here.
    expect(launchCalls((c) => c.args[0] === 'bootout' && c.args[1] === `gui/${UID}/${DAEMON_LABEL}`)).toHaveLength(0);
  });

  it('disable still boots out a registered watchdog even when its plist is already gone', () => {
    state.loaded.add(WATCHDOG_LABEL);
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');

    disableAutostart(opts());

    expect(state.loaded.has(WATCHDOG_LABEL)).toBe(false);
    expect(launchCalls((c) => c.cmd === 'launchctl' && c.args[0] === 'bootout')
      .some((c) => c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`)).toBe(true);
  });

  it('P2-2: disable fails loudly and keeps the watchdog plist when bootout+unload both fail', () => {
    // The agent is registered but launchd refuses to unload it. Deleting the
    // plist and returning success would leave a live periodic job the user
    // believes is disabled. The command must throw (CLI maps this to exit 1),
    // retain the plist so inspectAutostart() stays honest, and write the
    // stop-intent marker so the orphaned tick cannot resurrect the fleet.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.failBootout = true;

    expect(() => disableAutostart(opts())).toThrow(/launchctl/);

    expect(existsSync(watchdogPlist())).toBe(true);
    expect(state.loaded.has(WATCHDOG_LABEL)).toBe(true);
    // The disable-scoped suppression marker is armed (NOT the botmux-stop marker).
    expect(existsSync(join(home, '.botmux', 'watchdog-disabled'))).toBe(true);
    expect(existsSync(join(home, '.botmux', 'watchdog-stopped'))).toBe(false);
    expect(warnSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('bootout'))).toBe(true);
  });

  it('P2-2c: print false-negative + unload failure combo is neutralized by the disable marker', () => {
    // Every launchctl probe/command fails while the registry still holds the
    // label. The code cannot positively confirm survival, but it must not leave
    // a resurrecting watchdog: the watchdog-disabled marker is armed and the
    // tick gate honors it. (The command may report success once print lies
    // "absent"; the marker is what guarantees safety.)
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.printFail = true;
    state.failBootout = true;

    expect(() => disableAutostart(opts())).not.toThrow();
    expect(existsSync(join(home, '.botmux', 'watchdog-disabled'))).toBe(true);
  });

  it('P2-3: a successful re-enable clears the disable marker so the watchdog is armed again', () => {
    // Recovery sequence from the review: failed disable arms marker → retry
    // disable succeeds after launchd recovers → enable re-arms and clears it.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.failBootout = true;
    expect(() => disableAutostart(opts())).toThrow();
    expect(existsSync(join(home, '.botmux', 'watchdog-disabled'))).toBe(true);

    state.failBootout = false;
    expect(() => disableAutostart(opts())).not.toThrow();
    // A successful disable does not itself clear the suppression (a lying print
    // must not reopen the hole); only an explicit enable re-arm clears it.
    expect(existsSync(join(home, '.botmux', 'watchdog-disabled'))).toBe(true);

    enableAutostart(opts());
    expect(existsSync(join(home, '.botmux', 'watchdog-disabled'))).toBe(false);
  });

  it('P2-2b: a `print` false-negative still attempts unload and succeeds once bootout works', () => {
    // print transiently fails (status 1) even though the job is registered.
    // The old code skipped bootout and deleted the plist, leaving the survivor
    // live. The new conservative path always attempts bootout and re-checks.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.printFail = true;

    expect(() => disableAutostart(opts())).not.toThrow();
    expect(existsSync(watchdogPlist())).toBe(false);
    expect(launchCalls((c) => c.cmd === 'launchctl' && c.args[0] === 'bootout'
      && c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`)).toHaveLength(1);
  });

  it('status reports both plists and their loaded state', () => {
    autostartStatus(opts());
    let out = logSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
    expect(out).toContain('崩溃守护 Plist 存在: no');
    expect(out).toContain('崩溃守护已加载: no');
    expect(out).toContain(`崩溃守护检查间隔: ${INTERVAL}s`);

    enableAutostart(opts());
    logSpy.mockClear();
    autostartStatus(opts());
    out = logSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
    expect(out).toContain('崩溃守护 Plist 存在: yes');
    expect(out).toContain('崩溃守护已加载: yes');
    expect(out).toContain(`${watchdogPlist()}`);
  });
});

describe('macOS autostart refresh / upgrade', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-mac-wd-'));
    vi.stubEnv('HOME', home);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    state.loaded.clear();
    state.calls.length = 0;
    state.failLoad = false;
    state.failBootout = false;
    state.printFail = false;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('no-op (false) when neither plist exists', () => {
    expect(refreshAutostart(opts())).toBe(false);
    expect(state.calls).toHaveLength(0);
  });

  it('upgrades a legacy daemon-only install by writing and arming the watchdog', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');

    const changed = refreshAutostart(opts());
    expect(changed).toBe(true);
    expect(existsSync(watchdogPlist())).toBe(true);
    const wd = readFileSync(watchdogPlist(), 'utf-8');
    expect(wd).toContain(WATCHDOG_LABEL);
    expect(wd).toContain('__watchdog');
    expect(wd).toContain(`<integer>${INTERVAL}</integer>`);
    // Not loaded before → refresh bootstraps it (Linux refresh enables the timer).
    expect(state.loaded.has(WATCHDOG_LABEL)).toBe(true);
    expect(launchCalls((c) => c.cmd === 'launchctl' && c.args[0] === 'bootstrap')
      .some((c) => c.args[2] === watchdogPlist())).toBe(true);
  });

  it('a second refresh with stable inputs is a no-op', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    refreshAutostart(opts());
    const daemonAfter = readFileSync(daemonPlist(), 'utf-8');
    const watchdogAfter = readFileSync(watchdogPlist(), 'utf-8');
    state.calls.length = 0;

    expect(refreshAutostart(opts())).toBe(false);
    expect(readFileSync(daemonPlist(), 'utf-8')).toBe(daemonAfter);
    expect(readFileSync(watchdogPlist(), 'utf-8')).toBe(watchdogAfter);
    // Nothing changed → no bootout/reload.
    expect(state.calls.some((c) => c.args[0] === 'bootout')).toBe(false);
  });

  it('refreshes the watchdog PATH without shrinking its persisted wider entries', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist><dict><key>PATH</key><string>/usr/bin</string></dict></plist>');
    writeFileSync(
      watchdogPlist(),
      '<plist><dict><key>PATH</key><string>/home/u/watchdog-tools:/usr/bin</string></dict></plist>',
    );

    refreshAutostart(opts({ environmentPath: '/usr/bin:/bin' }));
    expect(readFileSync(watchdogPlist(), 'utf-8')).toContain('/home/u/watchdog-tools');
  });

  it('does not double-escape an entity-laden PATH and stays idempotent across refresh', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    writeFileSync(
      watchdogPlist(),
      '<plist><dict><key>PATH</key><string>/tmp/R&amp;D&lt;tools&gt;/bin:/usr/bin</string></dict></plist>',
    );

    expect(refreshAutostart(opts({ environmentPath: '/usr/bin:/bin' }))).toBe(true);
    const out = readFileSync(watchdogPlist(), 'utf-8');
    expect(out).toContain('/tmp/R&amp;D&lt;tools&gt;/bin');
    expect(out).not.toContain('&amp;amp;');

    // The next refresh reads the decoded PATH back and renders identical content.
    state.calls.length = 0;
    expect(refreshAutostart(opts({ environmentPath: '/usr/bin:/bin' }))).toBe(false);
    expect(readFileSync(watchdogPlist(), 'utf-8')).toBe(out);
  });

  it('reloads a changed watchdog plist only when launchd already has it loaded', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    // Pre-seed a watchdog whose PATH differs so the render changes.
    writeFileSync(
      watchdogPlist(),
      '<plist><dict><key>PATH</key><string>/old/path</string></dict></plist>',
    );
    refreshAutostart(opts({ environmentPath: '/usr/bin:/bin' }));
    expect(state.calls.some(
      (c) => c.cmd === 'launchctl' && c.args[0] === 'bootout' && c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`,
    )).toBe(true);
    expect(state.loaded.has(WATCHDOG_LABEL)).toBe(true);
  });

  it('P2-1a: refresh tolerates an unreadable watchdog plist (path is a directory) and warns', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    // A directory occupying the plist path makes readFileSync throw EISDIR.
    mkdirSync(watchdogPlist(), { recursive: true });

    expect(() => refreshAutostart(opts())).not.toThrow();
    expect(vi.mocked(console.warn).mock.calls.some((c: unknown[]) => String(c[0]).includes('崩溃守护刷新失败'))).toBe(true);
    // The primary daemon install is still maintained.
    expect(existsSync(daemonPlist())).toBe(true);
  });

  it('P2-1b: refresh tolerates a watchdog write failure (dangling symlink into a missing dir)', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    // The symlink target's parent does not exist, so writeFileSync fails ENOENT.
    symlinkSync(join(home, 'does-not-exist-dir', 'watchdog.plist'), watchdogPlist());

    expect(() => refreshAutostart(opts())).not.toThrow();
    expect(vi.mocked(console.warn).mock.calls.some((c: unknown[]) => String(c[0]).includes('崩溃守护刷新失败'))).toBe(true);
  });

  it('advisory: refresh warns when arming the watchdog bootstrap fails', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    state.failLoad = true;

    expect(() => refreshAutostart(opts())).not.toThrow();
    expect(vi.mocked(console.warn).mock.calls.some((c: unknown[]) => String(c[0]).includes('崩溃守护加载失败'))).toBe(true);
  });

  it('autostartHookFileExists and inspectAutostart see watchdog-only installs', () => {
    expect(autostartHookFileExists()).toBe(false);
    expect(inspectAutostart()).toEqual({ supported: true, enabled: false });

    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    expect(autostartHookFileExists()).toBe(true);
    expect(inspectAutostart()).toEqual({ supported: true, enabled: true });
  });
});
