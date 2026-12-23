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
  printFailBeforeOnly: boolean;
  printCount: number;
  bootoutKeepsLoaded: boolean;
  postBootoutUnknown: boolean;
  bootedOut: boolean;
  staleReload: boolean;
  staleUnknownConsumed: boolean;
  printArgs: string;
} = {
  loaded: new Set(),
  calls: [],
  failLoad: false,
  failBootout: false,
  printFail: false,
  printFailBeforeOnly: false,
  printCount: 0,
  bootoutKeepsLoaded: false,
  postBootoutUnknown: false,
  bootedOut: false,
  staleReload: false,
  staleUnknownConsumed: false,
  printArgs: '',
};

vi.mock('node:child_process', () => ({
  spawnSync: vi.fn((cmd: string, args: readonly string[]) => {
    const a = [...(args ?? [])];
    state.calls.push({ cmd, args: a });
    if (cmd === 'launchctl') {
      if (a[0] === 'print') {
        const label = a[1]?.split('/').pop() ?? '';
        state.printCount += 1;
        const notFound = `Could not find service "${label}" in domain for user gui: ${UID}`;
        if (state.printFail) return { status: 1, stdout: '', stderr: 'print failed transiently' };
        if (state.printFailBeforeOnly && state.printCount === 1) {
          return { status: 1, stdout: '', stderr: 'print failed transiently' };
        }
        if (state.postBootoutUnknown && state.bootedOut) {
          return { status: 1, stdout: '', stderr: 'launchctl print: unknown domain state' };
        }
        // Stale-reload combo: the single print right after bootout
        // is unknown, but later prints (after a no-op legacy load) show the old
        // registration still loaded.
        if (state.staleReload && state.bootedOut && !state.staleUnknownConsumed) {
          state.staleUnknownConsumed = true;
          return { status: 1, stdout: '', stderr: 'launchctl print: unknown domain state' };
        }
        return state.loaded.has(label)
          ? { status: 0, stdout: state.printArgs || 'service = ...', stderr: '' }
          : { status: 3, stdout: '', stderr: notFound };
      }
      if (a[0] === 'bootstrap') {
        // In the stale-reload combo the modern bootstrap fails; the caller falls
        // back to legacy `load -w`, which exits 0 but does not replace the label.
        if (state.failLoad || state.staleReload) return { status: 1, stdout: '', stderr: 'bootstrap failed' };
        const plist = a[2] ?? '';
        state.loaded.add(basename(plist).replace(/\.plist$/, ''));
        return { status: 0, stdout: '', stderr: '' };
      }
      if (a[0] === 'bootout') {
        state.bootedOut = true;
        if (state.failBootout) return { status: 1, stdout: '', stderr: 'bootout denied' };
        const label = a[1]?.split('/').pop() ?? '';
        // Simulate bootout reporting success while launchd still registers the
        // label (a re-add/race): the post-print must catch it.
        if (!state.bootoutKeepsLoaded && !state.staleReload) state.loaded.delete(label);
        return { status: 0, stdout: '', stderr: '' };
      }
      if (a[0] === 'load') {
        // Legacy no-op over an already-registered label: exit 0, registry unchanged.
        if (state.staleReload) return { status: 0, stdout: '', stderr: '' };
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
    state.printFailBeforeOnly = false;
    state.printCount = 0;
    state.bootoutKeepsLoaded = false;
    state.postBootoutUnknown = false;
    state.bootedOut = false;
    state.staleReload = false;
    state.staleUnknownConsumed = false;
    state.printArgs = '';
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
    state.printFailBeforeOnly = false;
    state.printCount = 0;
    state.bootoutKeepsLoaded = false;
    state.postBootoutUnknown = false;
    state.bootedOut = false;
    state.staleReload = false;
    state.staleUnknownConsumed = false;
    state.printArgs = '';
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

  it('enable reconciles the watchdog but leaves the RunAtLoad daemon registration untouched', () => {
    // The RunAtLoad=true daemon is write-only on enable (reloading it would
    // run `botmux start` and can revive a stopped fleet); only the
    // RunAtLoad=false watchdog is bootout+bootstrap verified.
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
    expect(bootoutDaemon).toBe(-1);
    // The daemon registration is left as-is; the watchdog ends loaded.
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
    expect(warnSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('崩溃守护'))).toBe(true);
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
    // The agent is registered and the re-check confirms it is still loaded.
    // Deleting the plist and returning success would leave a live periodic job
    // the user believes is disabled. The command must throw (CLI maps this to
    // exit 1), retain the plist so inspectAutostart() stays honest, and print
    // the manual remediation.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.failBootout = true;

    expect(() => disableAutostart(opts())).toThrow(/launchctl/);

    expect(existsSync(watchdogPlist())).toBe(true);
    expect(state.loaded.has(WATCHDOG_LABEL)).toBe(true);
    expect(warnSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('bootout'))).toBe(true);
  });

  it('P2-2c: print false-negative + unload failure combo fails closed instead of false success', () => {
    // Every launchctl probe/command fails while the registry still holds the
    // label. A bare non-zero print must NOT be read as "absent": with no
    // successful unload and no not-found wording, the state is inconclusive,
    // so disable must throw and retain the plist (no false success).
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.printFail = true;
    state.failBootout = true;

    expect(() => disableAutostart(opts())).toThrow(/不确定|launchctl/);
    expect(existsSync(watchdogPlist())).toBe(true);
  });

  it('P2-2d: bootout reports success but re-print still shows loaded -> fail closed', () => {
    // Narrow race/re-add: bootout exits 0 yet the label is still registered on
    // re-check. The post-print guard must refuse to delete the plist / succeed.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.bootoutKeepsLoaded = true;

    expect(() => disableAutostart(opts())).toThrow(/复核仍为已加载/);
    expect(existsSync(watchdogPlist())).toBe(true);
    expect(state.loaded.has(WATCHDOG_LABEL)).toBe(true);
  });

  it('P2-1g: post-bootout unknown with a no-op legacy load must not claim watchdog reload success', () => {
    // Exact combo for the RunAtLoad=false watchdog: initial loaded; the print
    // right after bootout is unknown; modern bootstrap fails; legacy
    // `load -w` exits 0 but leaves the OLD registration (final print loaded).
    // Strict post-bootout absent requirement must stop and warn, never log
    // "路径已更新".
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.staleReload = true;

    enableAutostart(opts());

    const out = logSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
    expect(out).not.toContain('路径已更新');
    expect(warnSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('重新加载未确认'))).toBe(true);
  });

  it('P2-3: after a failed disable, launchd recovery lets a retry disable succeed and remove the plist', () => {
    // Recovery sequence: first disable fails (bootout denied, re-check loaded)
    // and retains the plist; once launchd recovers the retry unloads and removes.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.failBootout = true;
    expect(() => disableAutostart(opts())).toThrow();
    expect(existsSync(watchdogPlist())).toBe(true);

    state.failBootout = false;
    expect(() => disableAutostart(opts())).not.toThrow();
    expect(existsSync(watchdogPlist())).toBe(false);
    expect(state.loaded.has(WATCHDOG_LABEL)).toBe(false);
  });

  it('P2-2b: persistent unknown re-check fails closed even if bootout reported success', () => {
    // Round-5 review: bootout exiting 0 must not override an inconclusive
    // post-print. With print failing generically on every call the state is
    // unknown, so deletion is withheld and the command fails loudly.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.printFail = true;

    expect(() => disableAutostart(opts())).toThrow(/未能确认/);
    expect(existsSync(watchdogPlist())).toBe(true);
    expect(launchCalls((c) => c.cmd === 'launchctl' && c.args[0] === 'bootout'
      && c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`)).toHaveLength(1);
  });

  it('P2-2e: a transient failure of the BEFORE probe does not block when AFTER confirms absent', () => {
    // before is diagnostic only: the first print is a generic error, but after
    // a successful bootout the re-check returns the standard not-found wording.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.printFailBeforeOnly = true;

    expect(() => disableAutostart(opts())).not.toThrow();
    expect(existsSync(watchdogPlist())).toBe(false);
  });

  it('P2-2f: a watchdog plist that is a directory fails its removal but still cleans the daemon plist', () => {
    // unlinkSync on a directory throws EISDIR. The companion error must be
    // reported AFTER the primary daemon plist is removed, not abort disableMac.
    mkdirSync(agentsDir(), { recursive: true });
    mkdirSync(watchdogPlist(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');

    expect(() => disableAutostart(opts())).toThrow(/watchdog|崩溃守护/i);
    // Primary daemon cleanup completed despite the watchdog unlink failure.
    expect(existsSync(daemonPlist())).toBe(false);
    // The un-removable watchdog path is retained and surfaced.
    expect(existsSync(watchdogPlist())).toBe(true);
  });

  it('does not reload the RunAtLoad daemon on Enable while a stop marker is present', () => {
    // A repeated Dashboard Enable after `botmux stop` must not bootout/
    // bootstrap the RunAtLoad=true daemon (which would run `botmux start`,
    // clear the stop marker and revive the fleet).
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    state.loaded.add(DAEMON_LABEL);
    mkdirSync(opts().configDir, { recursive: true });
    writeFileSync(join(opts().configDir, 'watchdog-stopped'), new Date().toISOString());
    state.calls.length = 0;

    enableAutostart(opts());

    const daemonMutation = state.calls.filter((c) =>
      c.cmd === 'launchctl'
      && (c.args[0] === 'bootout' || c.args[0] === 'bootstrap' || c.args[0] === 'load')
      && c.args.join(' ').includes(DAEMON_LABEL));
    expect(daemonMutation).toHaveLength(0);
  });

  it('skips the destructive watchdog reload on a repeated Enable when the applied hash matches', () => {
    state.loaded.add(WATCHDOG_LABEL);
    enableAutostart(opts());
    state.calls.length = 0;

    enableAutostart(opts());
    expect(launchCalls((c) => c.args[0] === 'bootout'
      && c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`)).toHaveLength(0);
  });

  it('errors explicitly when a destructive watchdog reload leaves it unloaded', () => {
    // bootout succeeds (label removed) but bootstrap/legacy load both fail, so
    // the watchdog is gone despite the plist existing. Enable must throw rather
    // than report success from file presence alone.
    state.loaded.add(WATCHDOG_LABEL);
    state.failLoad = true;
    expect(() => enableAutostart(opts())).toThrow(/重载后未在 launchd/);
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
    state.printFailBeforeOnly = false;
    state.printCount = 0;
    state.bootoutKeepsLoaded = false;
    state.postBootoutUnknown = false;
    state.bootedOut = false;
    state.staleReload = false;
    state.staleUnknownConsumed = false;
    state.printArgs = '';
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

  it('a second refresh with stable inputs rewrites nothing but still reconciles the watchdog', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    refreshAutostart(opts());
    const daemonAfter = readFileSync(daemonPlist(), 'utf-8');
    const watchdogAfter = readFileSync(watchdogPlist(), 'utf-8');
    state.calls.length = 0;

    // No file rewrite and no "changed" result when rendering is stable.
    expect(refreshAutostart(opts())).toBe(false);
    expect(readFileSync(daemonPlist(), 'utf-8')).toBe(daemonAfter);
    expect(readFileSync(watchdogPlist(), 'utf-8')).toBe(watchdogAfter);
    // The RunAtLoad daemon is never actively reloaded by refresh (no start side
    // effect); the RunAtLoad=false watchdog is reconciled so a prior failed
    // reload is retried even with identical content.
    expect(launchCalls((c) => c.args[0] === 'bootout' && c.args.join(' ').includes(DAEMON_LABEL))).toHaveLength(0);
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

  it('retries a failed watchdog reload on a later unchanged refresh', () => {
    // First refresh writes new content but the verified reload fails (launchd
    // denied). The content is now identical, so a content-gated reload would
    // never retry and the stale registration would stick. Refresh reconciles a
    // loaded watchdog on every pass, so the next (byte-identical) refresh still
    // bootouts and re-registers once launchd recovers.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.failBootout = true;

    // The plist is rewritten; bootout was denied so the old watchdog stays
    // loaded (stale but no protection gap), hence the file-change result.
    expect(refreshAutostart(opts())).toBe(true);
    expect(readFileSync(watchdogPlist(), 'utf-8')).not.toBe('<plist/>');

    // launchd recovers; the second render is byte-identical but must reconcile.
    state.failBootout = false;
    state.calls.length = 0;
    expect(refreshAutostart(opts())).toBe(false);
    expect(launchCalls((c) => c.args[0] === 'bootout'
      && c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`)).toHaveLength(1);
  });

  it('reports failure rather than success when a changed watchdog cannot be reloaded live', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    // bootout removes the label but bootstrap/legacy load both fail -> unloaded.
    state.failLoad = true;

    expect(refreshAutostart(opts())).toBe(false);
    expect(vi.mocked(console.warn).mock.calls.some((c: unknown[]) => String(c[0]).includes('保护空窗'))).toBe(true);
  });

  it('skips the destructive reload on a stable refresh after a confirmed apply', () => {
    // A successful refresh records the applied content hash; the next identical
    // refresh must leave the healthy loaded watchdog untouched (no bootout gap).
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    refreshAutostart(opts());
    state.calls.length = 0;

    expect(refreshAutostart(opts())).toBe(false);
    expect(launchCalls((c) => c.args[0] === 'bootout'
      && c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`)).toHaveLength(0);
  });

  it('reloads an unchanged watchdog when the applied-hash cache is missing or stale', () => {
    // The hash is only an optimisation cache: a missing/corrupt/unwritable hash
    // must conservatively reconcile rather than assume the live agent is current.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    refreshAutostart(opts());
    // Corrupt the cache so it no longer matches.
    writeFileSync(join(opts().configDir, 'watchdog-applied.sha256'), 'not-a-hash');
    state.calls.length = 0;

    expect(refreshAutostart(opts())).toBe(false);
    expect(launchCalls((c) => c.args[0] === 'bootout'
      && c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`)).toHaveLength(1);
  });

  it('reloads when the on-disk watchdog content changed', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    writeFileSync(watchdogPlist(), '<plist/>');
    state.loaded.add(WATCHDOG_LABEL);
    state.calls.length = 0;

    refreshAutostart(opts({ environmentPath: '/new/path:/usr/bin' }));
    expect(launchCalls((c) => c.args[0] === 'bootout'
      && c.args[1] === `gui/${UID}/${WATCHDOG_LABEL}`)).toHaveLength(1);
  });

  it('inherits the legacy daemon plist tool PATH into a newly created watchdog', () => {
    // Upgrade from a daemon-only install: the CLI tool dir persisted in the
    // daemon plist must reach the new watchdog so its `botmux start` can find CLIs.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(
      daemonPlist(),
      '<plist><dict><key>PATH</key><string>/opt/agent-tools/bin:/usr/bin</string></dict></plist>',
    );

    expect(refreshAutostart(opts({ environmentPath: '/usr/bin' }))).toBe(true);
    const wd = readFileSync(watchdogPlist(), 'utf-8');
    expect(wd).toContain('/opt/agent-tools/bin');
  });

  it('enable also inherits the legacy daemon tool PATH when writing the watchdog', () => {
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(
      daemonPlist(),
      '<plist><dict><key>PATH</key><string>/opt/agent-tools/bin:/usr/bin</string></dict></plist>',
    );

    enableAutostart(opts({ environmentPath: '/usr/bin' }));
    expect(readFileSync(watchdogPlist(), 'utf-8')).toContain('/opt/agent-tools/bin');
  });

  it('does not re-arm a watchdog-only orphan left by a failed disable', () => {
    // The daemon plist is gone (disable removed it) but the watchdog plist
    // survived because its bootout failed; the user then manually bootouts the
    // label. A normal start refresh must not bootstrap it again.
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(watchdogPlist(), '<plist/>');
    // launchd reports the label absent after the manual bootout.
    state.loaded.delete(WATCHDOG_LABEL);

    const changed = refreshAutostart(opts());
    expect(changed).toBe(false);
    const wdLaunch = state.calls.filter((c) =>
      c.cmd === 'launchctl'
      && (c.args[0] === 'bootstrap' || c.args[0] === 'bootout' || c.args[0] === 'load')
      && c.args.join(' ').includes(WATCHDOG_LABEL));
    expect(wdLaunch).toHaveLength(0);
    expect(vi.mocked(console.warn).mock.calls.some((c: unknown[]) => String(c[0]).includes('孤立的崩溃守护'))).toBe(true);
  });

  it('refresh never actively reloads the RunAtLoad daemon (no start side effect / stop TOCTOU)', () => {
    // Even with the daemon loaded and an intentional stop marker present, a
    // maintenance refresh must only rewrite the plist: it must not
    // bootout/bootstrap the RunAtLoad=true daemon (which would run
    // `botmux start`, clear the marker and revive the fleet).
    mkdirSync(agentsDir(), { recursive: true });
    writeFileSync(daemonPlist(), '<plist/>');
    state.loaded.add(DAEMON_LABEL);
    mkdirSync(opts().configDir, { recursive: true });
    writeFileSync(join(opts().configDir, 'watchdog-stopped'), new Date().toISOString());

    const changed = refreshAutostart(opts());
    expect(changed).toBe(true); // plist content is updated on disk
    const daemonMutation = state.calls.filter((c) =>
      c.cmd === 'launchctl'
      && (c.args[0] === 'bootout' || c.args[0] === 'bootstrap' || c.args[0] === 'load')
      && c.args.join(' ').includes(DAEMON_LABEL));
    expect(daemonMutation).toHaveLength(0);

    // The same holds WITHOUT a stop marker: refresh still does not reload the
    // daemon, so a concurrent stop cannot land inside a reload window.
    state.calls.length = 0;
    const changedAgain = refreshAutostart(opts({ environmentPath: '/some/new/path:/usr/bin' }));
    expect(changedAgain).toBe(true);
    const daemonMutation2 = state.calls.filter((c) =>
      c.cmd === 'launchctl'
      && (c.args[0] === 'bootout' || c.args[0] === 'bootstrap' || c.args[0] === 'load')
      && c.args.join(' ').includes(DAEMON_LABEL));
    expect(daemonMutation2).toHaveLength(0);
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
    expect(vi.mocked(console.warn).mock.calls.some((c: unknown[]) => String(c[0]).includes('崩溃守护加载'))).toBe(true);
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
