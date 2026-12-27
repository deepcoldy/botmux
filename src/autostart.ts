/**
 * Boot-time autostart integration for the botmux daemon.
 *
 * macOS  — installs a LaunchAgent at ~/Library/LaunchAgents/com.botmux.daemon.plist
 *          and bootstraps it into the GUI domain (no sudo). A companion
 *          com.botmux.watchdog.plist ticks `botmux __watchdog` every 30s so a
 *          fleet killed externally self-heals (parity with the Linux timer).
 * Linux  — installs a user systemd unit at ~/.config/systemd/user/botmux.service
 *          and enables it (no sudo). Reminds the user to run
 *          `loginctl enable-linger` if the unit needs to survive logout.
 * Windows — installs a per-user Task Scheduler task, or falls back to the
 *            current user's Startup folder if task registration is denied.
 *
 * The boot hook runs `botmux start`, the same path as a manual `botmux start`.
 * HOW it names botmux depends on the runtime shape — `node <PKG_ROOT>/dist/cli.js`
 * for a Node install, the compiled binary itself when there is no cli.js on disk;
 * see {@link launchProgram}, and do not reintroduce a `dist/cli.js` path that is
 * only correct for one of them. PATH from the install-time shell is captured into
 * the unit so Bun.Terminal / claude / codex resolve correctly when launchd or systemd
 * starts us with a minimal environment.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, unlinkSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, join, dirname } from 'node:path';
import { isStandaloneBinary } from './core/self-spawn.js';
import { atomicWriteFileSync } from './utils/atomic-write.js';
import { isCliIdentityPath } from './utils/child-env.js';
import { withFileLockSync, FileLockTimeoutError } from './utils/file-lock.js';
import { bakedBinaryVersion, diskVersionAt } from './utils/install-info.js';

export interface AutostartOpts {
  /** Absolute path to the botmux package root (one level up from dist/). */
  pkgRoot: string;
  /** Absolute path to ~/.botmux. */
  configDir: string;
  /** Absolute path to the daemon log dir (used for launchd stdout/err). */
  logDir: string;
  /**
   * Runtime shape override, for tests. Production leaves this unset and the
   * answer comes from `isStandaloneBinary()`; the boot-hook renderers are pure
   * functions of their inputs so both shapes can be asserted without building a
   * real compiled binary. See {@link launchProgram}.
   */
  standalone?: boolean;
  /** Executable to name in the boot hook, for tests. Defaults to
   *  `process.execPath` (the Node binary, or the compiled binary itself). */
  execPath?: string;
  /** PATH to persist in the boot hook, for tests. Defaults to `process.env.PATH`. */
  environmentPath?: string;
  /**
   * PATH of the user's login shell, for tests. Production leaves this unset
   * and the caller resolves it with {@link resolveLoginShellPath}; it is the
   * authoritative "what the user expects to find" tier of {@link bootHookPath}.
   */
  loginShellPath?: string;
  /**
   * Comparable semver version of the botmux installation requesting this
   * autostart update (e.g. `"3.67.0"`). When omitted, inferred from
   * `<pkgRoot>/package.json` (or the compiled binary's baked version).
   */
  version?: string;
  /**
   * Launch-target generation/epoch captured before an async start/restart
   * sequence (from {@link readAutostartLaunchTargetEpoch}), or an explicit
   * monotonic generation claim. If another process already advanced the
   * authoritative macOS launch target to a strictly higher epoch while this
   * caller was in flight, a refresh with a different launch target will not
   * overwrite that still-valid target (unless this caller has a strictly newer
   * semver version or `forceTarget` is set).
   */
  claimEpoch?: number;
  /**
   * Explicitly override the launch-target downgrade/epoch guard and advance
   * `epoch` (used by explicit user-initiated `autostart enable` / `install`).
   */
  forceTarget?: boolean;
}

/** Minimal registration state used by the Dashboard toggle. */
export interface AutostartState {
  supported: boolean;
  enabled: boolean;
}

const LABEL = 'com.botmux.daemon';
// Companion crash watchdog labels: a user systemd timer on Linux and a
// periodic LaunchAgent on macOS. The boot unit below is
// Type=oneshot + RemainAfterExit on Linux / RunAtLoad + KeepAlive=false on
// macOS: it launches the daemon once at login and never restarts it. If the
// detached built-in supervisor dies (or is stopped) the fleet stays down until
// someone manually re-runs `start`. The watchdog runs a lightweight local
// liveness check every 30s, so a dead fleet self-heals without doing full
// startup work while it is healthy.
const WATCHDOG_LABEL = 'com.botmux.watchdog';
const SERVICE_NAME = 'botmux.service';
const WATCHDOG_SERVICE_NAME = 'botmux-watchdog.service';
const WATCHDOG_TIMER_NAME = 'botmux-watchdog.timer';
const WATCHDOG_INTERVAL_SEC = 30;
const WATCHDOG_STOP_INTENT_FILE = 'watchdog-stopped';
const WINDOWS_FALLBACK_PATH = '%SystemRoot%\\System32;%SystemRoot%;%SystemRoot%\\System32\\Wbem';

/**
 * Env marker the generated boot hooks set on themselves, so `botmux start` can
 * tell it was launched at boot rather than by a person.
 *
 * WHY OUR OWN MARKER: systemd's `INVOCATION_ID` would match ANY systemd-run
 * process, not specifically our boot hook, and launchd/Windows set nothing
 * comparable — this works identically on all three.
 *
 * MUST BE CONSUMED AND DELETED by whoever reads it (see `cmdStart`). The fleet
 * spawns the supervisor with `{...process.env}`, and daemons/workers/session CLIs
 * inherit from there; a marker left in the environment would make any later
 * `botmux start` in a descendant look like a boot hook and silently skip the
 * autostart refresh and the dashboard hint.
 */
export const AUTOSTART_UNIT_ENV = 'BOTMUX_AUTOSTART_UNIT';

/**
 * Read the boot-hook marker and REMOVE it, whatever it held.
 *
 * Must be called before anything that can spawn a child or await: the fleet
 * supervisor is spawned with `{...process.env}` and daemons/workers/session CLIs
 * inherit from there, so a marker left in place would make a later `botmux start`
 * in any descendant look like a boot hook. Dependency probes/installers run as
 * children too, so "consume on entry" has to mean the very first statement.
 *
 * Deleting even on a non-'1' value is deliberate — the marker is single-use, and
 * leaving a stray unrecognised value behind would keep leaking to children.
 */
export function consumeAutostartUnitMarker(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[AUTOSTART_UNIT_ENV];
  delete env[AUTOSTART_UNIT_ENV];
  return raw === '1';
}
const WINDOWS_TASK_NAME = 'botmux-daemon';

function platform(): 'macos' | 'linux' | 'windows' | 'unsupported' {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'linux') return 'linux';
  if (process.platform === 'win32') return 'windows';
  return 'unsupported';
}

// XML 1.0 forbids ASCII control characters outside TAB (0x09), LF (0x0A), and CR (0x0D).
const XML_ILLEGAL_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/g;

/**
 * Validate a path or single-line config value before embedding it into a boot
 * hook template (plist, systemd unit, Windows .cmd / .vbs / schtasks).
 * Fails closed on NUL bytes and line breaks (and double quotes on Windows) so
 * untrusted/corrupted paths cannot inject directives or commands.
 */
export function assertSafeSingleLinePath(
  value: string,
  label: string,
  options: { forbidDoubleQuote?: boolean } = {},
): string {
  if (/[\0\r\n]/.test(value)) {
    throw new Error(`Invalid ${label}: must not contain NUL or newline characters`);
  }
  if (options.forbidDoubleQuote && value.includes('"')) {
    throw new Error(`Invalid ${label}: must not contain double-quote characters on Windows`);
  }
  return value;
}

/**
 * Atomically write an autostart file with restrictive 0o600 permissions,
 * crash-durable fsync, and symlink protection (never follows or silently
 * overwrites a symlink at the target path).
 */
function writeAutostartFileSync(
  filePath: string,
  content: string,
  options?: { mode?: number; durable?: boolean },
): void {
  atomicWriteFileSync(filePath, content, {
    mode: options?.mode ?? 0o600,
    followTargetSymlink: false,
    durable: options?.durable ?? true,
    preRename: (targetPath) => {
      try {
        if (lstatSync(targetPath).isSymbolicLink()) {
          const err = new Error(
            `refusing to overwrite symlink at autostart path: ${targetPath}`,
          ) as NodeJS.ErrnoException;
          err.code = 'ELOOP';
          throw err;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return;
        throw err;
      }
    },
  });
}

function escapeXml(s: string): string {
  return s
    .replace(XML_ILLEGAL_CTRL_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Format one argv token for systemd `ExecStart=` / `ExecStop=`.
 * Escapes `%` specifiers as `%%`. Keeps plain tokens unquoted for historical
 * compatibility, and double-quotes tokens containing whitespace, quotes, or
 * backslashes with `\` and `"` escaped per systemd.syntax(7).
 */
export function escapeSystemdArg(arg: string): string {
  const safe = assertSafeSingleLinePath(arg, 'systemd arg');
  const escapedPercent = safe.replace(/%/g, '%%');
  if (!/[\s"'\\]/.test(escapedPercent)) return escapedPercent;
  return `"${escapedPercent.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Render the `Environment=PATH=...` directive for a systemd unit.
 * Escapes `%` specifiers as `%%`. Keeps plain PATH values in the historical
 * unquoted `Environment=PATH=...` form, and wraps values containing whitespace,
 * quotes, or backslashes as `Environment="PATH=..."` per systemd.exec(5).
 */
export function formatSystemdEnvPath(pathValue: string): string {
  const safe = assertSafeSingleLinePath(pathValue, 'environmentPath');
  const escapedPercent = safe.replace(/%/g, '%%');
  if (!/[\s"'\\]/.test(escapedPercent)) return `Environment=PATH=${escapedPercent}`;
  return `Environment="PATH=${escapedPercent.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Decode exactly ONE XML text-entity level — the inverse of {@link escapeXml}.
 *
 * A single pass matters: chaining `replace('&amp;', …)` then `replace('&lt;', …)`
 * would decode a doubly-encoded value (`&amp;lt;`) two levels in one call.
 * Reading a plist's already-escaped PATH back through this keeps the
 * render → extract → re-render round trip idempotent; without it every refresh
 * double-escaped `& < >` in the persisted PATH and accumulated corrupt copies.
 */
function decodeXmlText(s: string): string {
  return s.replace(/&(amp|lt|gt);/g, (_match, entity: string) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    return '>';
  });
}

function plistPath(): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
}

function watchdogPlistPath(): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${WATCHDOG_LABEL}.plist`);
}

function unitPath(): string {
  return join(homedir(), '.config', 'systemd', 'user', SERVICE_NAME);
}

function watchdogServicePath(): string {
  return join(homedir(), '.config', 'systemd', 'user', WATCHDOG_SERVICE_NAME);
}

function watchdogTimerPath(): string {
  return join(homedir(), '.config', 'systemd', 'user', WATCHDOG_TIMER_NAME);
}

function watchdogStopIntentPath(configDir: string): string {
  return join(configDir, WATCHDOG_STOP_INTENT_FILE);
}

export function watchdogStopRequested(configDir: string): boolean {
  return existsSync(watchdogStopIntentPath(configDir));
}

/**
 * Stop-intent marker contract (watchdog suppression):
 *
 * - WRITERS: every intentional-shutdown entry must write the marker BEFORE
 *   mutating the fleet. Today that is CLI `botmux stop` (cmdStop). Any future
 *   shutdown entry — including external callers of the trusted supervisor
 *   shutdown IPC route (SUPERVISOR_SHUTDOWN_ROUTE, handled in
 *   core/dashboard-ipc-server.ts) — must write it too; otherwise the watchdog
 *   will mistake the outage for a crash and resurrect the fleet.
 * - READERS: the `__watchdog` tick checks the marker first and returns quietly
 *   while it exists.
 * - CLEARERS: an explicit `start`/`restart`/boot start always clears it (a
 *   newer start intent overrides a previous stop intent). `stop` itself clears
 *   it again when the stop demonstrably did NOT happen (fleet-mutation lock
 *   timeout, supervisor stop timeout) so a half-stopped fleet keeps healing.
 */
export function markWatchdogStopped(configDir: string): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeAutostartFileSync(watchdogStopIntentPath(configDir), `${new Date().toISOString()}\n`);
}

export function clearWatchdogStopped(configDir: string): void {
  const path = watchdogStopIntentPath(configDir);
  if (existsSync(path)) unlinkSync(path);
}

/**
 * PATH entries the macOS watchdog should inherit from the legacy daemon plist
 * when its own plist does not yet carry them. An upgraded daemon-only install
 * has its CLI tool dirs persisted in com.botmux.daemon.plist; the new watchdog
 * must see them too or `botmux start` under the tick could miss the CLIs.
 */
function macWatchdogExistingPath(watchdogPlistFile: string, daemonPlistFile: string): string | undefined {
  const parts: string[] = [];
  for (const file of [watchdogPlistFile, daemonPlistFile]) {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf-8');
    } catch (err) {
      // A missing plist is the normal upgrade case. Any other read failure
      // (EACCES/EISDIR/...) must not be swallowed: dropping the persisted PATH
      // would overwrite the plist and lose unique tool directories.
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }
    const p = plistPathFromContent(raw);
    if (p) parts.push(p);
  }
  return parts.length > 0 ? parts.join(':') : undefined;
}

/**
 * The program arguments (executable first) that run botmux from a boot hook.
 * Callers append the subcommand (`start` / `stop`).
 *
 * NODE: `process.execPath` is the Node binary currently running cli.js, and the
 * script is `<pkgRoot>/dist/cli.js`. Using absolute paths means launchd/systemd
 * doesn't have to resolve `node` from a stripped PATH (and we keep the same Node
 * version the user installed botmux under, which matters for native modules like
 * Bun.Terminal).
 *
 * COMPILED BINARY: there is NO `dist/cli.js` on disk. The module graph lives in
 * the virtual, read-only `/$bunfs/`, so `join(pkgRoot,'dist','cli.js')` — pkgRoot
 * being `__dirname`-derived — yields a path that does not exist outside this
 * process. That is the documented `__dirname` hazard in CLAUDE.md, and a boot
 * hook is exactly the "path handed to another process" case it warns about.
 *
 * It FAILED SILENTLY, which is why this went unnoticed (MEASURED on a devbox
 * running the npm-installed compiled binary): the written unit was
 * `ExecStart=<binary> /$bunfs/dist/cli.js start`, and the binary parses that
 * bogus path as its subcommand token, does not recognise it, prints the help
 * text and exits 0. systemd sees success, `start` is swallowed as an argument,
 * and no daemon ever comes up — so the fleet does not return after a reboot and
 * nothing anywhere reports an error. `botmux restart` re-synced the unit on every
 * run, keeping the broken path fresh.
 *
 * The binary re-execs itself for every other child process (`resolveEntrySpawn`
 * in core/self-spawn.ts); a boot hook is the same shape, so it does the same
 * thing — and `process.execPath` IS the real on-disk binary in compiled mode
 * (verified: argv[1] is `/$bunfs/root/<name>` while execPath is the true path).
 */
export function launchProgram(opts: AutostartOpts): string[] {
  const exec = assertSafeSingleLinePath(opts.execPath ?? process.execPath, 'execPath');
  const standalone = opts.standalone ?? isStandaloneBinary();
  if (standalone) return [exec];
  const pkgRoot = assertSafeSingleLinePath(opts.pkgRoot, 'pkgRoot');
  return [exec, join(pkgRoot, 'dist', 'cli.js')];
}

/** {@link launchProgram} plus `sub`, rendered as one command line. `quote`
 *  wraps each element in double quotes (Windows .bat; systemd/launchd keep the
 *  historical unquoted/array forms). */
export function launchCommand(opts: AutostartOpts, sub: string, quote = false): string {
  const safeSub = assertSafeSingleLinePath(sub, 'subcommand', { forbidDoubleQuote: quote });
  const parts = [...launchProgram(opts), safeSub];
  if (!quote) return parts.join(' ');
  return parts
    .map((p) => `"${escapeCmdPathLiteral(assertSafeSingleLinePath(p, 'program', { forbidDoubleQuote: true }))}"`)
    .join(' ');
}

/**
 * Merge two PATH strings: `preferred` keeps its own order, `fallback` only
 * contributes entries `preferred` does not already contain.
 *
 * Used to keep a boot hook's PATH from SHRINKING when the hook is re-rendered
 * from a narrower environment than the one it was written from — see
 * {@link bootHookPath}.
 */
export function mergePathEntries(preferred: string, fallback: string, separator = ':'): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...preferred.split(separator), ...fallback.split(separator)]) {
    const entry = raw.trim();
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out.join(separator);
}

/**
 * Merge PATH strings collected across login and interactive shell probes while
 * preserving user-prepended directory precedence.
 *
 * Why {@link mergePathEntries} is wrong across `-lc` and `-ic`: on Debian and
 * Ubuntu, `~/.bashrc` starts with `case $- in *i*) ;; *) return;; esac`, and on
 * hosts with a standalone `~/.bash_profile` that does not source `~/.bashrc`,
 * login probes (`-lic` / `-lc`) emit `/home/u/.local/bin:/usr/local/bin:/usr/bin:/bin`
 * while `-ic` runs `conda init` / `nvm` / `pyenv` and prepends user tool dirs
 * AHEAD of `/usr/local/bin:/usr/bin`. Appending unseen `-ic` entries at the
 * tail of `-lc` inverted that order, placing `/usr/bin/tmux` ahead of
 * `~/miniconda3/bin/tmux` in the rendered systemd unit.
 *
 * Each contiguous run of unseen entries in a later probe is inserted right
 * before the first subsequent entry from that probe that already exists in
 * `out` (or appended at the end when no subsequent entry is in `out`).
 */
export function mergeShellProbePaths(paths: readonly string[], separator = ':'): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of paths) {
    const entries: string[] = [];
    const localSeen = new Set<string>();
    for (const raw of rawPath.split(separator)) {
      const entry = raw.trim();
      if (!entry || localSeen.has(entry)) continue;
      localSeen.add(entry);
      entries.push(entry);
    }
    if (out.length === 0) {
      for (const entry of entries) {
        seen.add(entry);
        out.push(entry);
      }
      continue;
    }
    let i = 0;
    while (i < entries.length) {
      if (seen.has(entries[i]!)) {
        i++;
        continue;
      }
      const run: string[] = [];
      while (i < entries.length && !seen.has(entries[i]!)) {
        run.push(entries[i]!);
        i++;
      }
      const anchor = i < entries.length ? entries[i] : undefined;
      const anchorIdx = anchor !== undefined ? out.indexOf(anchor) : -1;
      const insertAt = anchorIdx >= 0 ? anchorIdx : out.length;
      out.splice(insertAt, 0, ...run);
      for (const item of run) seen.add(item);
    }
  }
  return out.join(separator);
}

/**
 * The PATH the boot hook must run with.
 *
 * WHY A MERGE AND NOT "THE CALLER'S PATH": the hook was historically rendered
 * from `process.env.PATH` alone, so re-rendering it from a NARROWER
 * environment silently deleted every directory the user had there but the
 * caller did not. Observed in production: a `botmux restart` issued from inside
 * a botmux CLI session re-rendered the systemd unit with the daemon's sanitized
 * PATH (no `~/.local/bin`), and from that moment the fleet booted without
 * `node` on PATH — every Node-based CLI (codex is a `#!/usr/bin/env node`
 * script) died with `env: 'node': No such file or directory` (exit 127),
 * while native-binary CLIs kept working. The unit looked fine, so the cause was
 * invisible from the outside.
 *
 * Priority, highest first:
 *   1. the user's login-shell PATH — what the user actually expects to find;
 *   2. the PATH already persisted in the boot hook — never shrink it;
 *   3. the PATH of whoever is writing the hook right now;
 *   4. the tool dirs botmux's installer manages ({@link managedToolDirs}).
 *
 * A missing login PATH (no shell, probe failed) simply drops that tier. Tier 4
 * is the only one that does not depend on anybody's environment: a unit that
 * already lost a managed dir cannot get it back from tiers 1–3 when none of
 * them ever had it.
 *
 * Tier 4 is laid out from disk on EVERY render, as one group: the dirs the
 * login shell lists in its own order, then the rest newest first. Once written
 * it comes back as tier 2, so deriving it from the persisted PATH would pin
 * the first runtime ever written ahead of every later one and keep a removed
 * runtime forever. Only without a login PATH (probe failed) does the persisted
 * order stand in for the login shell's, and only once it lists every runtime
 * on disk; otherwise a flaky probe would flip the order on every render.
 * Where tiers 1–3 already list one of these dirs the group takes that place
 * (a healthy unit keeps finding `node` where it did); otherwise it goes last
 * and only fills gaps. Entries of installer runtimes that no longer exist drop
 * out, but only while some runtime is still visible: an empty, unreadable or
 * missing root (re-install, a share not mounted yet) proves nothing, and
 * dropping then would push the dirs to the end for good.
 */
export function bootHookPath(input: {
  callerPath?: string;
  existingPath?: string;
  loginPath?: string;
  /** Tier 4, for tests. Defaults to {@link managedToolDirs}. */
  managedDirs?: readonly string[];
  targetPlatform: NodeJS.Platform;
}): string {
  const separator = input.targetPlatform === 'win32' ? ';' : ':';
  const caller = input.callerPath ?? process.env.PATH ?? '';
  const merged = mergePathEntries(
    mergePathEntries(input.loginPath ?? '', input.existingPath ?? '', separator),
    caller,
    separator,
  );
  const managed = (input.managedDirs ?? managedToolDirs(homedir(), input.targetPlatform))
    .filter(entry => !isUnsafePathEntry(entry, input.targetPlatform));
  const current = new Set(managed);
  const root = installerRoot(homedir());
  const owned = (entry: string) =>
    current.has(entry) || (current.size > 0 && isInstallerNodeBin(entry, root) && !isDirectory(entry));
  const listed = (path: string) => [...new Set(path.split(separator).filter(entry => current.has(entry)))];
  const persisted = listed(input.existingPath ?? '');
  const preferred = input.loginPath !== undefined
    ? listed(input.loginPath)
    : persisted.length === current.size ? persisted : [];
  const group = [...new Set([...preferred, ...managed])];
  const entries = autostartPath(merged, input.targetPlatform).split(separator);
  const kept = entries.filter(entry => !owned(entry));
  // Placed after autostartPath so empty tiers 1–3 still fall back to the
  // system default dirs instead of a PATH holding only the managed ones.
  const base = kept.length > 0 ? kept : autostartPath('', input.targetPlatform).split(separator);
  const first = entries.findIndex(owned);
  const at = first === -1 ? base.length : first;
  return [...base.slice(0, at), ...group, ...base.slice(at)].join(separator);
}

const INSTALLER_NODE_DIR = /^node-v(\d+)\.(\d+)\.(\d+)-([a-z]+)-([a-z0-9]+)$/;

function installerRoot(home: string): string {
  return join(home, '.local', 'share', 'botmux');
}

/** `<installer root>/node-v<x.y.z>-<os>-<arch>/bin`, existing or not. */
function isInstallerNodeBin(entry: string, root: string): boolean {
  return basename(entry) === 'bin' && dirname(dirname(entry)) === root
    && INSTALLER_NODE_DIR.test(basename(dirname(entry)));
}

/**
 * Tool directories botmux's installer manages on this machine, newest first.
 *
 * Today that is the Node runtime the one-click installer unpacks to
 * `~/.local/share/botmux/node-<version>-<os>-<arch>` on a machine without a
 * usable Node. `npm i -g` run with that Node installs lark-cli, agentbuddy and
 * the like into its `bin`, yet the installer only puts `~/.local/bin` (links
 * to node/npm) in the shell profile — the login shell never has this dir, and
 * without it new sessions bind lark-cli to the not-installed placeholder.
 *
 * Only dirs that exist and match this OS/CPU are returned (`os` and `arch` in
 * the installer's naming are Node's `process.platform` / `process.arch`).
 */
export function managedToolDirs(
  home: string = homedir(),
  targetPlatform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  const root = installerRoot(home);
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  const version = (m: RegExpExecArray) => [Number(m[1]), Number(m[2]), Number(m[3])];
  return names
    .map(name => ({ name, match: INSTALLER_NODE_DIR.exec(name) }))
    .filter((e): e is { name: string; match: RegExpExecArray } =>
      !!e.match && e.match[4] === targetPlatform && e.match[5] === arch)
    .sort((a, b) => {
      const [x, y] = [version(a.match), version(b.match)];
      // Names break ties so the order never depends on the directory listing.
      return y[0] - x[0] || y[1] - x[1] || y[2] - x[2] || (a.name < b.name ? -1 : 1);
    })
    .map(({ name }) => join(root, name, 'bin'))
    .filter(isDirectory);
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** The PATH already persisted in a systemd unit, if the unit has one. */
export function unitPathFromContent(content: string): string | undefined {
  const quoted = content.match(/^\s*Environment="PATH=((?:\\.|[^"\\])*)"\s*$/m);
  if (quoted) {
    const raw = quoted[1] ?? '';
    const unescaped = raw.replace(/\\(["\\])/g, '$1').replace(/%%/g, '%');
    return unescaped || undefined;
  }
  const match = content.match(/^\s*Environment=PATH=(.*)$/m);
  const value = match?.[1]?.trim();
  return value ? value.replace(/%%/g, '%') : undefined;
}

/** The PATH already persisted in a launchd plist, if the plist has one. */
export function plistPathFromContent(content: string): string | undefined {
  const match = content.match(/<key>PATH<\/key>\s*<string>([^<]*)<\/string>/);
  const value = match?.[1]?.trim();
  return value ? decodeXmlText(value) : undefined;
}

const LOGIN_PATH_MARKER = 'BOTMUX_LOGIN_PATH=';

/**
 * The PATH the user's LOGIN shell produces — the authoritative answer to
 * "which binaries does this user expect to find". A login shell sources
 * `~/.profile` / `~/.zprofile`, which is where installers put their tool dirs
 * (`~/.local/bin`, nvm/fnm shims, …); a botmux CLI session's PATH is NOT that
 * shell's PATH, so the boot hook must not be rendered from it alone.
 *
 * Both the login and the interactive flavour are probed and MERGED: some
 * installers only add their directory in `~/.bashrc` / `~/.zshrc` (interactive
 * only), others only in `~/.profile`.
 *
 * Best-effort: returns undefined when no shell answers (Windows, a broken
 * profile, a hung shell), and the caller then keeps whatever PATH it had.
 * The probe is a plain argv exec (no shell interpolation of user input), with
 * a timeout and stdin closed so a profile cannot block it.
 */
export function resolveLoginShellPath(
  timeoutMs = 5_000,
  totalBudgetMs?: number,
): string | undefined {
  if (process.platform === 'win32') return undefined;
  let passwdShell = '';
  const envShell = isCliIdentityPath(process.env.SHELL)
    ? (process.env.BOTMUX_IDENTITY_ORIG_SHELL?.trim() ?? '')
    : (process.env.SHELL ?? '');
  if (!envShell) {
    try { passwdShell = userInfo().shell ?? ''; } catch { passwdShell = ''; }
  }
  // Probe full user shells before `/bin/sh`: on Debian/Ubuntu `/bin/sh` is dash,
  // which ignores `~/.bashrc` / `~/.zshrc` and would otherwise seed system dirs
  // ahead of user toolchains when $SHELL is unset (e.g. inside systemd).
  const shells = [envShell, passwdShell, '/bin/bash', '/bin/zsh', '/bin/sh']
    .filter((sh, i, all) => sh && !isCliIdentityPath(sh) && all.indexOf(sh) === i);
  const separator = ':';
  // Start from a clean system baseline PATH rather than inheriting a potentially
  // inverted daemon/unit PATH (`...:/usr/bin:/bin:~/miniconda3/bin`), which would
  // cause idempotency guards (`case ":$PATH:"`) and seen-sets to retain the
  // inverted order instead of letting the user's rc files prepend cleanly.
  const probeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.platform === 'darwin'
      ? '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
      : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  };
  delete probeEnv.BOTMUX_IDENTITY_BIN;
  if (isCliIdentityPath(probeEnv.ZDOTDIR)) delete probeEnv.ZDOTDIR;
  if (isCliIdentityPath(probeEnv.BASH_ENV)) delete probeEnv.BASH_ENV;
  if (isCliIdentityPath(probeEnv.SHELL)) {
    const origShell = probeEnv.BOTMUX_IDENTITY_ORIG_SHELL?.trim();
    if (origShell && !isCliIdentityPath(origShell)) probeEnv.SHELL = origShell;
    else delete probeEnv.SHELL;
  }
  delete probeEnv.BOTMUX_IDENTITY_ORIG_SHELL;

  const deadline = totalBudgetMs !== undefined ? Date.now() + Math.max(0, totalBudgetMs) : undefined;
  const perShellPaths: string[] = [];
  for (const sh of shells) {
    const flagSets = basename(sh) === 'sh' ? ['-lc', '-ic'] : ['-lic', '-lc', '-ic'];
    const shellCollected: string[] = [];
    let loginTimedOut = false;
    for (let idx = 0; idx < flagSets.length; idx++) {
      const flags = flagSets[idx]!;
      // If `-lic` already hung in the login profile, `-lc` will hang in the
      // exact same login profile and starve `-ic`: skip straight to `-ic`.
      if (flags === '-lc' && loginTimedOut) continue;
      let callTimeout = timeoutMs;
      if (deadline !== undefined) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        // Reserve half of the remaining budget when `-ic` is still ahead so a
        // slow `.bash_profile` cannot starve `.bashrc`.
        const reserveForInteractive = flags !== '-ic' && flagSets.includes('-ic');
        const cap = reserveForInteractive ? Math.max(1, Math.floor(remaining / 2)) : remaining;
        callTimeout = Math.min(timeoutMs, cap);
      }
      let result: ReturnType<typeof spawnSync>;
      try {
        result = spawnSync(
          sh,
          [flags, `printf '%s%s\\n' '${LOGIN_PATH_MARKER}' "$PATH"`],
          { encoding: 'utf-8', timeout: callTimeout, stdio: ['ignore', 'pipe', 'ignore'], env: probeEnv },
        );
      } catch {
        continue;
      }
      const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
      if (errCode === 'ETIMEDOUT' || result.signal) {
        if (flags === '-lic' || flags === '-lc') loginTimedOut = true;
        continue;
      }
      if (result.status !== 0) continue;
      // rc files may print banners before the marker line; take only the
      // marked line so a banner can never end up inside the boot PATH.
      const line = String(result.stdout ?? '')
        .split(/\r?\n/)
        .find((l) => l.startsWith(LOGIN_PATH_MARKER));
      const value = line?.slice(LOGIN_PATH_MARKER.length).trim();
      if (value) shellCollected.push(value);
    }
    if (shellCollected.length > 0) {
      // Within ONE shell, preserve interactive-prepended order ahead of system
      // dirs; across DIFFERENT shells, fallback shells only fill missing entries
      // and never jump ahead of the user's primary $SHELL.
      perShellPaths.push(mergeShellProbePaths(shellCollected, separator));
    }
    if (deadline !== undefined && Date.now() >= deadline) break;
  }
  if (perShellPaths.length === 0) return undefined;
  return perShellPaths.reduce((acc, value) => mergePathEntries(acc, value, separator), '');
}

const FNM_MULTISHELL_SEGMENT = '/fnm_multishells/';

/** Rewrite an fnm per-shell shim to the durable directory it resolves to, or
 *  drop it when it names no such directory. Non-shim entries pass through
 *  unchanged. See {@link autostartPath} for why the entries cannot simply be
 *  filtered out. */
function durableFnmPath(entry: string): string | undefined {
  if (!entry.replace(/\\/g, '/').includes(FNM_MULTISHELL_SEGMENT)) return entry;
  try {
    // fnm's shim is a symlink to `<installation>` (or, on Windows, a directory
    // of copies — that resolves to itself and is dropped below).
    const resolved = realpathSync(entry).replace(/\\/g, '/');
    if (!resolved.includes(FNM_MULTISHELL_SEGMENT)) return resolved;
  } catch { /* dead shim: no durable directory behind it */ }
  return undefined;
}

function isUnsafePathEntry(entry: string, targetPlatform: NodeJS.Platform): boolean {
  if (/[\0\r\n]/.test(entry)) return true;
  if (targetPlatform === 'win32' && entry.includes('"')) return true;
  return false;
}

/**
 * Strip transient / session-scoped entries (`cli-identity/*.bin`, `/tmp/arg0/`,
 * `.botmux-server-bin/<pid>`, dead `fnm_multishells` shims) and rewrite live
 * `fnm_multishells` shims to their durable installation dir, without injecting
 * a fallback when empty. Also drops malformed entries containing NUL/newlines
 * (and double quotes on Windows) that could inject boot-hook directives.
 */
export function sanitizeDurablePathEntries(
  pathValue: string,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  const separator = targetPlatform === 'win32' ? ';' : ':';
  const entries = pathValue
    .split(separator)
    .filter(raw => !isUnsafePathEntry(raw, targetPlatform))
    .map(entry => entry.trim())
    .filter(Boolean)
    .filter(entry => !isCliIdentityPath(entry))
    .filter(entry => !entry.replace(/\\/g, '/').includes('/tmp/arg0/'))
    .filter(entry => {
      const norm = entry.replace(/\\/g, '/').replace(/\/+$/, '');
      return !norm.includes('/.botmux-server-bin/') && !norm.endsWith('/.botmux-server-bin');
    })
    .map(durableFnmPath)
    .filter((entry): entry is string => !!entry && !isUnsafePathEntry(entry, targetPlatform));
  return [...new Set(entries)].join(separator);
}

export function autostartPath(
  pathValue: string = process.env.PATH || '',
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  // Capture PATH from the install-time shell so the unit can find any
  // binaries the user expects (Bun.Terminal's `node`, the AI CLI binaries,
  // tmux, etc.). Session-scoped argv[0] shims from TRAE, Codex, and other AI
  // CLIs live under a `tmp/arg0` path segment and must not be made durable in
  // a boot hook.
  //
  // fnm's per-shell shims (`/run/user/<uid>/fnm_multishells/<pid>_<ts>/bin`,
  // and under `~/.local/state/...` on systems without XDG_RUNTIME_DIR) are
  // ephemeral for two reasons: the directory is gone before the next boot
  // (tmpfs) or abandoned when the shell that created it exits, and the
  // pid/timestamp suffix is unique per shell invocation — so persisting the
  // shim path verbatim would both write dead entries and make every render
  // differ, defeating refreshAutostart's content comparison (a rewrite plus
  // daemon-reload / launchctl reload on every single start).
  //
  // DROPPING THEM IS NOT AN OPTION, though: on a stock fnm install (`eval
  // "$(fnm env)"` in the rc file) that shim is the ONLY directory providing
  // `node` on the login-shell PATH — the durable install dir appears there only
  // if the user separately exported it. Deleting the entry would recreate
  // exactly the failure this whole change is about: a boot unit without
  // `node`, every `#!/usr/bin/env node` CLI dead at 127. So each shim is
  // REWRITTEN to the durable directory it points at
  // (`…/fnm/node-versions/<ver>/installation/bin`), and only dropped when it no
  // longer resolves. Resolution is stable across runs (the alias target does
  // not carry the pid/timestamp), so renders stay idempotent.
  const stable = sanitizeDurablePathEntries(pathValue, targetPlatform);
  if (stable) return stable;
  if (targetPlatform === 'win32') {
    return WINDOWS_FALLBACK_PATH;
  }
  return targetPlatform === 'darwin'
    ? '/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin'
    : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
}

// ─── macOS (launchd) ─────────────────────────────────────────────────────────

export function plistContent(opts: AutostartOpts): string {
  assertSafeSingleLinePath(opts.pkgRoot, 'pkgRoot');
  // ProgramArguments is an array, so render one <string> per element: the
  // compiled binary contributes ONE element (itself), a Node install two
  // (node + dist/cli.js). See launchProgram.
  const program = launchProgram(opts)
    .map((p) => `        <string>${escapeXml(p)}</string>`)
    .join('\n');
  const cwd = escapeXml(assertSafeSingleLinePath(opts.configDir, 'configDir'));
  const path = escapeXml(autostartPath(opts.environmentPath, 'darwin'));
  const logDir = assertSafeSingleLinePath(opts.logDir, 'logDir');
  const outLog = escapeXml(join(logDir, 'autostart-out.log'));
  const errLog = escapeXml(join(logDir, 'autostart-err.log'));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
${program}
        <string>start</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <false/>
    <key>WorkingDirectory</key>
    <string>${cwd}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${path}</string>
        <key>${AUTOSTART_UNIT_ENV}</key>
        <string>1</string>
    </dict>
    <key>StandardOutPath</key>
    <string>${outLog}</string>
    <key>StandardErrorPath</key>
    <string>${errLog}</string>
</dict>
</plist>
`;
}

/**
 * The macOS companion watchdog plist: a periodic LaunchAgent running the same
 * `__watchdog` entry the Linux systemd service runs. `__watchdog` is
 * idempotent and platform-independent — it no-ops while the supervisor is
 * live, returns quietly on the {@link WATCHDOG_STOP_INTENT_FILE} stop-intent
 * marker (written by `botmux stop`, cleared by an explicit `start`), and only
 * starts the fleet after a verified unexpected outage; the fleet mutation lock
 * plus the supervisor's atomic ownership claim make overlapping ticks safe.
 *
 * `RunAtLoad` is intentionally false. The daemon plist already fires `start`
 * at login, and the Linux timer's first tick is one `OnActiveSec` interval
 * after activation; delaying the watchdog's first tick by one interval avoids
 * two fleet-start paths racing during login. `StartInterval` alone still
 * schedules the first run one interval after the agent is loaded.
 *
 * Logs go to separate `watchdog-*.log` files: two LaunchAgents sharing one
 * StandardOutPath would interleave short tick output in the same file.
 */
export function watchdogPlistContent(opts: AutostartOpts): string {
  assertSafeSingleLinePath(opts.pkgRoot, 'pkgRoot');
  const program = launchProgram(opts)
    .map((p) => `        <string>${escapeXml(p)}</string>`)
    .join('\n');
  const cwd = escapeXml(assertSafeSingleLinePath(opts.configDir, 'configDir'));
  const path = escapeXml(autostartPath(opts.environmentPath, 'darwin'));
  const logDir = assertSafeSingleLinePath(opts.logDir, 'logDir');
  const outLog = escapeXml(join(logDir, 'watchdog-out.log'));
  const errLog = escapeXml(join(logDir, 'watchdog-err.log'));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${WATCHDOG_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
${program}
        <string>__watchdog</string>
    </array>
    <key>StartInterval</key>
    <integer>${WATCHDOG_INTERVAL_SEC}</integer>
    <key>RunAtLoad</key>
    <false/>
    <key>WorkingDirectory</key>
    <string>${cwd}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${path}</string>
        <key>${AUTOSTART_UNIT_ENV}</key>
        <string>1</string>
    </dict>
    <key>StandardOutPath</key>
    <string>${outLog}</string>
    <key>StandardErrorPath</key>
    <string>${errLog}</string>
</dict>
</plist>
`;
}

function launchctlBootstrapPlist(plist: string): boolean {
  // `launchctl bootstrap` is the modern replacement for `launchctl load -w`.
  // Falls back to the legacy form on older macOS where bootstrap is missing.
  const uid = userInfo().uid;
  const r = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plist], { stdio: 'pipe' });
  if (r.status === 0) return true;
  const r2 = spawnSync('launchctl', ['load', '-w', plist], { stdio: 'pipe' });
  return r2.status === 0;
}

function launchctlBootoutLabel(label: string, fallbackPlist: string): boolean {
  const uid = userInfo().uid;
  const r = spawnSync('launchctl', ['bootout', `gui/${uid}/${label}`], { stdio: 'pipe' });
  if (r.status === 0) return true;
  const r2 = spawnSync('launchctl', ['unload', '-w', fallbackPlist], { stdio: 'pipe' });
  return r2.status === 0;
}

function launchctlIsLoadedLabel(label: string): boolean {
  const uid = userInfo().uid;
  const r = spawnSync('launchctl', ['print', `gui/${uid}/${label}`], { stdio: 'pipe' });
  return r.status === 0;
}

interface LaunchctlCall {
  status: number | null;
  output: string;
}

function launchctlCall(args: string[]): LaunchctlCall {
  const r = spawnSync('launchctl', args, { stdio: 'pipe', encoding: 'utf8' });
  return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

// launchd phrases used when a label is not registered (wording varies by macOS
// release). Recognising these lets us treat a failed unload as "absent" instead
// of an inconclusive launchd state.
function launchctlLooksAbsent(r: LaunchctlCall): boolean {
  return /could not find service|no such process|no such service|service not found|not found in domain|Boot-out failed:\s*3\b/i.test(r.output);
}

type LabelState = 'loaded' | 'absent' | 'unknown';

// Classify a `launchctl print` result. A zero exit is unambiguously loaded; a
// non-zero exit carrying launchd's not-registered wording is absent; anything
// else (transient launchd/domain error, empty output) is unknown and must not
// be read as absent.
function launchctlPrintState(r: LaunchctlCall): LabelState {
  if (r.status === 0) return 'loaded';
  if (launchctlLooksAbsent(r)) return 'absent';
  return 'unknown';
}

// Cache of the plist content hash whose reload/bootstrap was last CONFIRMED.
// It is only an optimisation skip-cache: a missing/corrupt/unwritable hash is
// treated as "not confirmed" and triggers a safe reconcile, so a write failure
// can never suppress a needed retry (unlike an intent marker).
const WATCHDOG_APPLIED_HASH_FILE = 'watchdog-applied.sha256';

function watchdogAppliedHashPath(configDir: string): string {
  return join(configDir, WATCHDOG_APPLIED_HASH_FILE);
}

function watchdogContentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function readWatchdogAppliedHash(configDir: string): string | undefined {
  try {
    const v = readFileSync(watchdogAppliedHashPath(configDir), 'utf-8').trim();
    return v || undefined;
  } catch {
    return undefined;
  }
}

function writeWatchdogAppliedHash(configDir: string, hash: string): void {
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeAutostartFileSync(watchdogAppliedHashPath(configDir), hash);
  } catch {
    /* best effort: the next refresh conservatively reconciles */
  }
}

function clearWatchdogAppliedHash(configDir: string): void {
  try {
    const p = watchdogAppliedHashPath(configDir);
    if (existsSync(p)) unlinkSync(p);
  } catch {
    /* best effort */
  }
}

type MacReloadResult = 'reloaded' | 'failed' | 'not-loaded';

// Strict verified reload for an agent confirmed loaded before the call. The
// post-bootout state must be explicitly `absent` (a bare non-zero print is not
// enough) and the post-bootstrap state must be `loaded`; otherwise the caller
// must not claim the new registration is live.
function reloadMacAgent(label: string, plist: string): MacReloadResult {
  const uid = userInfo().uid;
  const domain = `gui/${uid}/${label}`;
  if (launchctlPrintState(launchctlCall(['print', domain])) !== 'loaded') return 'not-loaded';
  launchctlBootoutLabel(label, plist);
  if (launchctlPrintState(launchctlCall(['print', domain])) !== 'absent') return 'failed';
  if (!launchctlBootstrapPlist(plist)) return 'failed';
  if (launchctlPrintState(launchctlCall(['print', domain])) !== 'loaded') return 'failed';
  return 'reloaded';
}

// Fresh bootstrap only when the label is positively absent. Bootstrapping over
// an unknown/already-registered label can make legacy `load -w` exit 0 as a
// no-op while the old configuration keeps running.
function bootstrapMacAgentVerified(label: string, plist: string): boolean {
  const domain = `gui/${userInfo().uid}/${label}`;
  if (launchctlPrintState(launchctlCall(['print', domain])) !== 'absent') return false;
  if (!launchctlBootstrapPlist(plist)) return false;
  return launchctlPrintState(launchctlCall(['print', domain])) === 'loaded';
}

// Serializes autostart enable/disable/refresh read-modify-write sequences
// across processes on macOS, Linux, and Windows (`botmux autostart disable` vs
// the refresh that `start` / `restart` runs in another CLI invocation). Without
// it a refresh that snapshotted an installed hook can write/re-arm it back
// AFTER a concurrent disable finished, silently undoing the user's disable.
// Keep this below the Dashboard child-process timeout (30s) so a contended CLI
// gives up waiting BEFORE the Dashboard timer can SIGTERM it mid-critical-section.
const AUTOSTART_LOCK_WAIT_MS = 10_000;
// Refresh runs on the restart/start hot path (and, for restart, INSIDE the
// fleet mutation lock). It must not extend that hold on a contended autostart
// lock; skip the pass instead and retry on the next start/restart.
const AUTOSTART_REFRESH_LOCK_WAIT_MS = 2_000;
function withAutostartLock<T>(configDir: string, fn: () => T, maxWaitMs: number = AUTOSTART_LOCK_WAIT_MS): T {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  // withFileLockSync appends '.lock' itself, so target 'autostart' yields the
  // real lock file `<configDir>/autostart.lock`.
  return withFileLockSync(join(configDir, 'autostart'), fn, { maxWaitMs });
}

/**
 * Durable macOS launch-target authority record stored under `configDir`
 * (written atomically under `autostart.lock`).
 *
 * WHY THIS EXISTS (#5070): `autostart.lock` enforces mutual exclusion, not
 * generation ordering. During an overlapping upgrade + restart, the newer
 * version can finish `refreshAutostart` first (writing `/opt/new-botmux` into
 * both LaunchAgent plists) while an older in-flight restart acquires the lock
 * afterwards and overwrites both plists back to `/opt/old-botmux`. Recording
 * the authoritative `epoch`, `version`, and target paths lets a late older
 * process detect the regression and leave the newer valid target intact.
 */
export const AUTOSTART_LAUNCH_TARGET_FILE = 'autostart-launch-target.json';

export interface AutostartLaunchTargetRecord {
  schemaVersion: 1;
  /** Strictly monotonically increasing generation counter for launch-target changes. */
  epoch: number;
  /** Comparable semver version of the authoritative launch target, when known. */
  version?: string;
  /** Rendered ProgramArguments prefix (`[execPath]` or `[execPath, <pkgRoot>/dist/cli.js]`). */
  program: string[];
  /** Executable path (`process.execPath` or compiled binary). */
  execPath: string;
  /** Package root directory. */
  pkgRoot: string;
  /** True for compiled single-file binary; false for Node script install. */
  standalone: boolean;
  /** Primary entry file on disk (`execPath` for standalone, `<pkgRoot>/dist/cli.js` for Node). */
  entryPath: string;
  /** ISO-8601 timestamp when this authority record was persisted. */
  updatedAt: string;
}

export type MacLaunchTargetGuardDecision =
  | {
      allow: true;
      reason:
        | 'no-record'
        | 'forced'
        | 'newer-version'
        | 'rollback-recorded-missing'
        | 'target-changed'
        | 'same-target';
      shouldPersistRecord: boolean;
      nextRecord?: AutostartLaunchTargetRecord;
    }
  | {
      allow: false;
      reason: 'older-version' | 'stale-epoch';
    };

export function autostartLaunchTargetPath(configDir: string): string {
  return join(configDir, AUTOSTART_LAUNCH_TARGET_FILE);
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return { major, minor, patch, pre: m[4] ? m[4].split('.') : [] };
}

/** Semver §11 precedence: -1 if a < b, 0 if equal, 1 if a > b. */
function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const n = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < n; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) < Number(y) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function normalizeComparableVersion(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/^v/i, '');
  if (!trimmed || trimmed === '0.0.0' || !parseSemver(trimmed)) return undefined;
  return trimmed;
}

function normalizeClaimEpoch(raw: number | undefined): number | undefined {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return undefined;
  return raw;
}

function resolveCallerVersion(opts: AutostartOpts): string | undefined {
  if (opts.version !== undefined) return normalizeComparableVersion(opts.version);
  const fromDisk = normalizeComparableVersion(diskVersionAt(opts.pkgRoot));
  if (fromDisk) return fromDisk;
  if (opts.execPath === undefined || opts.execPath === process.execPath) {
    return normalizeComparableVersion(bakedBinaryVersion());
  }
  return undefined;
}

interface CallerLaunchTarget {
  program: string[];
  execPath: string;
  pkgRoot: string;
  standalone: boolean;
  entryPath: string;
  version?: string;
  claimEpoch?: number;
  forceTarget: boolean;
}

function buildCallerLaunchTarget(opts: AutostartOpts, forceTarget = false): CallerLaunchTarget {
  const execPath = opts.execPath ?? process.execPath;
  const standalone = opts.standalone ?? isStandaloneBinary();
  const program = launchProgram(opts);
  const entryPath = standalone ? execPath : join(opts.pkgRoot, 'dist', 'cli.js');
  return {
    program,
    execPath,
    pkgRoot: opts.pkgRoot,
    standalone,
    entryPath,
    version: resolveCallerVersion(opts),
    claimEpoch: normalizeClaimEpoch(opts.claimEpoch),
    forceTarget: forceTarget || opts.forceTarget === true,
  };
}

function sameLaunchProgram(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function isExistingFile(filePath: string): boolean {
  if (!filePath || filePath.startsWith('/$bunfs/')) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isLaunchTargetPresentOnDisk(
  target: Pick<AutostartLaunchTargetRecord, 'standalone' | 'execPath' | 'entryPath'>,
): boolean {
  if (target.standalone) return isExistingFile(target.execPath);
  return isExistingFile(target.execPath) && isExistingFile(target.entryPath);
}

function parseAutostartLaunchTargetRecord(raw: string): AutostartLaunchTargetRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return undefined;
  if (typeof obj.epoch !== 'number' || !Number.isSafeInteger(obj.epoch) || obj.epoch < 1) return undefined;
  if (!Array.isArray(obj.program) || obj.program.length === 0 || !obj.program.every((p) => typeof p === 'string' && p.length > 0)) {
    return undefined;
  }
  if (typeof obj.execPath !== 'string' || obj.execPath.length === 0) return undefined;
  if (typeof obj.pkgRoot !== 'string' || obj.pkgRoot.length === 0) return undefined;
  if (typeof obj.standalone !== 'boolean') return undefined;
  if (typeof obj.entryPath !== 'string' || obj.entryPath.length === 0) return undefined;
  const version = typeof obj.version === 'string' ? normalizeComparableVersion(obj.version) : undefined;
  const updatedAt = typeof obj.updatedAt === 'string' ? obj.updatedAt : '';
  return {
    schemaVersion: 1,
    epoch: obj.epoch,
    ...(version ? { version } : {}),
    program: obj.program,
    execPath: obj.execPath,
    pkgRoot: obj.pkgRoot,
    standalone: obj.standalone,
    entryPath: obj.entryPath,
    updatedAt,
  };
}

export function readAutostartLaunchTarget(
  configDir: string,
  options: { warnOnCorrupt?: boolean } = {},
): AutostartLaunchTargetRecord | undefined {
  const filePath = autostartLaunchTargetPath(configDir);
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      if (options.warnOnCorrupt) {
        console.warn(`⚠️  忽略非普通文件的 autostart launch target 状态，将安全重建: ${filePath}`);
      }
      return undefined;
    }
    const raw = readFileSync(filePath, 'utf-8');
    const record = parseAutostartLaunchTargetRecord(raw);
    if (!record && options.warnOnCorrupt) {
      console.warn(`⚠️  autostart launch target 状态文件损坏或格式无效，将安全重建: ${filePath}`);
    }
    return record;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return undefined;
    if (options.warnOnCorrupt) {
      console.warn(`⚠️  读取 autostart launch target 状态失败，将安全重建: ${err instanceof Error ? err.message : String(err)}`);
    }
    return undefined;
  }
}

/**
 * Read the current monotonic macOS autostart launch-target epoch (0 if unset or
 * unreadable). Callers capture this BEFORE async start/restart work so a late
 * refresh from an earlier generation cannot clobber a newer target even when
 * both processes share the same version or run unversioned dev builds.
 */
export function readAutostartLaunchTargetEpoch(configDir: string): number {
  return readAutostartLaunchTarget(configDir)?.epoch ?? 0;
}

function makeLaunchTargetRecord(
  caller: CallerLaunchTarget,
  epoch: number,
  version: string | undefined,
): AutostartLaunchTargetRecord {
  return {
    schemaVersion: 1,
    epoch,
    ...(version ? { version } : {}),
    program: [...caller.program],
    execPath: caller.execPath,
    pkgRoot: caller.pkgRoot,
    standalone: caller.standalone,
    entryPath: caller.entryPath,
    updatedAt: new Date().toISOString(),
  };
}

function writeAutostartLaunchTargetBestEffort(configDir: string, record: AutostartLaunchTargetRecord): boolean {
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(
      autostartLaunchTargetPath(configDir),
      `${JSON.stringify(record, null, 2)}\n`,
      { mode: 0o600, followTargetSymlink: false, durable: true },
    );
    return true;
  } catch (err) {
    console.warn(`⚠️  写入 autostart launch target 状态失败: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export function evaluateMacLaunchTargetGuard(
  recorded: AutostartLaunchTargetRecord | undefined,
  caller: CallerLaunchTarget,
  existsCheck: (target: Pick<AutostartLaunchTargetRecord, 'standalone' | 'execPath' | 'entryPath'>) => boolean = isLaunchTargetPresentOnDisk,
): MacLaunchTargetGuardDecision {
  if (!recorded) {
    const nextEpoch = Math.max(1, caller.claimEpoch ?? 1);
    return {
      allow: true,
      reason: 'no-record',
      shouldPersistRecord: true,
      nextRecord: makeLaunchTargetRecord(caller, nextEpoch, caller.version),
    };
  }

  if (caller.forceTarget) {
    const nextEpoch = Math.max(recorded.epoch + 1, caller.claimEpoch ?? 0);
    return {
      allow: true,
      reason: 'forced',
      shouldPersistRecord: true,
      nextRecord: makeLaunchTargetRecord(caller, nextEpoch, caller.version),
    };
  }

  const verCmp = caller.version && recorded.version
    ? compareSemver(caller.version, recorded.version)
    : undefined;

  if (verCmp !== undefined && verCmp < 0) {
    // Strictly older semver: only allow takeover when the recorded newer
    // installation is gone from disk AND the caller's target actually exists
    // (genuine user rollback / uninstall of the newer version).
    if (!existsCheck(recorded) && existsCheck(caller)) {
      const nextEpoch = Math.max(recorded.epoch + 1, caller.claimEpoch ?? 0);
      return {
        allow: true,
        reason: 'rollback-recorded-missing',
        shouldPersistRecord: true,
        nextRecord: makeLaunchTargetRecord(caller, nextEpoch, caller.version),
      };
    }
    return { allow: false, reason: 'older-version' };
  }

  if (verCmp !== undefined && verCmp > 0) {
    const nextEpoch = Math.max(recorded.epoch + 1, caller.claimEpoch ?? 0);
    return {
      allow: true,
      reason: 'newer-version',
      shouldPersistRecord: true,
      nextRecord: makeLaunchTargetRecord(caller, nextEpoch, caller.version),
    };
  }

  const sameProgram = sameLaunchProgram(caller.program, recorded.program);

  // Same version or unversioned/dev build: if another process already advanced
  // `epoch` past this caller's pre-captured/claimed epoch and the launch target
  // differs, do not clobber the still-valid recorded target.
  if (!sameProgram && caller.claimEpoch !== undefined && caller.claimEpoch < recorded.epoch) {
    if (!existsCheck(recorded) && existsCheck(caller)) {
      return {
        allow: true,
        reason: 'rollback-recorded-missing',
        shouldPersistRecord: true,
        nextRecord: makeLaunchTargetRecord(caller, recorded.epoch + 1, caller.version),
      };
    }
    return { allow: false, reason: 'stale-epoch' };
  }

  if (!sameProgram) {
    const nextEpoch = Math.max(recorded.epoch + 1, caller.claimEpoch ?? 0);
    return {
      allow: true,
      reason: 'target-changed',
      shouldPersistRecord: true,
      nextRecord: makeLaunchTargetRecord(caller, nextEpoch, caller.version),
    };
  }

  // Same program target: allow harmless PATH/watchdog maintenance without
  // regressing recorded version/epoch. Persist only when advancing metadata.
  const mergedVersion = caller.version ?? recorded.version;
  const nextEpoch = caller.claimEpoch !== undefined && caller.claimEpoch > recorded.epoch
    ? caller.claimEpoch
    : recorded.epoch;
  const metadataChanged = nextEpoch !== recorded.epoch
    || mergedVersion !== recorded.version
    || caller.pkgRoot !== recorded.pkgRoot
    || caller.standalone !== recorded.standalone
    || caller.entryPath !== recorded.entryPath;

  return {
    allow: true,
    reason: 'same-target',
    shouldPersistRecord: metadataChanged,
    ...(metadataChanged ? { nextRecord: makeLaunchTargetRecord(caller, nextEpoch, mergedVersion) } : {}),
  };
}

function enableMac(opts: AutostartOpts): void {
  const path = plistPath();
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(opts.logDir, { recursive: true, mode: 0o700 });
  // Write-ahead authority: an explicit enable is a forced takeover, so persist
  // the new generation BEFORE touching the plist. If the authority record
  // cannot be written, fail loudly and do not write an unprotected plist that a
  // later stale refresh could regress (the guard is what orders future writes).
  const recorded = readAutostartLaunchTarget(opts.configDir, { warnOnCorrupt: true });
  const guard = evaluateMacLaunchTargetGuard(recorded, buildCallerLaunchTarget(opts, true));
  if (guard.allow && guard.shouldPersistRecord && guard.nextRecord
      && !writeAutostartLaunchTargetBestEffort(opts.configDir, guard.nextRecord)) {
    throw new Error(`无法写入 autostart 启动目标状态 ${autostartLaunchTargetPath(opts.configDir)}，为避免启动项被旧版本回退已中止；请检查配置目录权限后重试`);
  }
  // Re-enabling must not shrink the PATH an existing plist already carries.
  const existing = existsSync(path) ? plistPathFromContent(readFileSync(path, 'utf-8')) : undefined;
  writeAutostartFileSync(path, plistContent({
    ...opts,
    environmentPath: bootHookPath({
      callerPath: opts.environmentPath,
      existingPath: existing,
      loginPath: opts.loginShellPath,
      targetPlatform: 'darwin',
    }),
  }));
  console.log(`✅ 已写入 LaunchAgent: ${path}`);
  // The daemon plist is RunAtLoad=true. We intentionally do NOT bootout/
  // bootstrap it here: reloading would immediately run `botmux start` (which
  // clears the stop marker and can revive a fleet an intentional `stop` is
  // shutting down, including a stop arriving mid-reload). The plist is the
  // login-time configuration and is picked up at the next login or by the next
  // explicit `botmux start`/`restart`, which already uses the current paths.
  console.log(`   下次登录或运行 botmux start 时生效`);
  enableMacWatchdog(opts);
}

/**
 * Write and load the macOS crash-watchdog LaunchAgent. Independent best-effort
 * companion: a watchdog failure must never undo the daemon autostart plist or
 * make `autostart enable` exit non-zero (the Dashboard toggle would then report
 * command_failed even though the daemon plist is live), mirroring the Linux
 * timer's warn-but-continue semantics.
 */
function enableMacWatchdog(opts: AutostartOpts): void {
  const path = watchdogPlistPath();
  let content: string;
  try {
    mkdirSync(dirname(path), { recursive: true });
    // Inherit the daemon plist's persisted tool PATH on a legacy daemon-only
    // install so the new watchdog can still find the CLIs. A non-ENOENT read
    // error must abort the rewrite rather than silently drop the PATH.
    const existing = macWatchdogExistingPath(path, plistPath());
    content = watchdogPlistContent({
      ...opts,
      environmentPath: bootHookPath({
        callerPath: opts.environmentPath,
        existingPath: existing,
        loginPath: opts.loginShellPath,
        targetPlatform: 'darwin',
      }),
    });
    writeAutostartFileSync(path, content);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code && code !== 'ENOENT') {
      console.warn(`⚠️  读取已有启动项 PATH 失败（${err instanceof Error ? err.message : String(err)}），为避免丢失工具目录，跳过崩溃守护重写: ${path}`);
    } else {
      console.warn(`⚠️  崩溃守护 plist 写入失败（不影响开机自启）: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }
  console.log(`✅ 已写入崩溃守护 LaunchAgent: ${path}`);
  const contentHash = watchdogContentHash(content);
  try {
    const state = launchctlPrintState(launchctlCall(['print', `gui/${userInfo().uid}/${WATCHDOG_LABEL}`]));
    if (state === 'loaded') {
      // Repeated Enable on an already-current healthy watchdog must not do a
      // destructive bootout (a transient bootstrap failure could unload it).
      if (readWatchdogAppliedHash(opts.configDir) === contentHash) {
        return;
      }
      const reloaded = reloadMacAgent(WATCHDOG_LABEL, path) === 'reloaded';
      if (reloaded) {
        writeWatchdogAppliedHash(opts.configDir, contentHash);
        console.log(`✅ 崩溃守护已重新加载到 launchd (路径已更新)`);
        return;
      }
      // A destructive reload was attempted. If the label is no longer loaded we
      // created a protection gap and must report it explicitly rather than
      // claim success from the plist's existence alone.
      const finalState = launchctlPrintState(launchctlCall(['print', `gui/${userInfo().uid}/${WATCHDOG_LABEL}`]));
      if (finalState !== 'loaded') {
        throw new Error(`崩溃守护重载后未在 launchd 中确认运行；plist 已写入 ${path}，请运行 botmux autostart enable 重试或重新登录`);
      }
      console.warn(`⚠️  崩溃守护重新加载未确认，旧注册可能仍在运行，将在下次 start/restart 重试: ${path}`);
      return;
    }
    if (state === 'unknown') {
      // Do not blindly bootstrap: a legacy `load -w` could no-op over an
      // unconfirmed registration and report a false success.
      console.warn(`⚠️  无法确认崩溃守护的 launchd 状态，本次不加载；plist 已写入，下次 start/restart 重试: ${path}`);
      return;
    }
    // State is explicitly absent. Load it now (parity with
    // `systemctl enable --now` for the Linux timer). RunAtLoad=false means the
    // first tick is one interval out and does not start the fleet immediately.
    if (bootstrapMacAgentVerified(WATCHDOG_LABEL, path)) {
      writeWatchdogAppliedHash(opts.configDir, contentHash);
      console.log(`✅ 崩溃守护已启用：每 ${WATCHDOG_INTERVAL_SEC}s 检查一次，fleet 意外退出自动拉起`);
    } else {
      console.warn(`⚠️  崩溃守护加载未确认，将在下次 start/restart 重试: ${path}`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('重载后未在 launchd')) throw err;
    console.warn(`⚠️  崩溃守护加载 launchd 失败，plist 已写入、下次 start/restart 重试: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Remove the watchdog agent. Returns an Error whenever it cannot POSITIVELY
 * confirm the agent is gone; in that case the plist is deliberately KEPT so
 * inspectAutostart() stays honest and a retry/manual step can finish. We never
 * treat a bare non-zero `launchctl print` as "absent", because print can
 * false-negative on a transient launchd/domain error. The decision combines
 * the pre/post `print` state with the bootout/unload exit codes and not-found
 * wording:
 *   - post print exits 0            -> still registered (fail closed);
 *   - an unload command exits 0     -> unloaded (safe to delete);
 *   - errors say not-found/absent   -> never registered (safe to delete);
 *   - anything else                 -> inconclusive launchd state (fail closed).
 * No persistent suppression marker is used: the loud failure + retained plist
 * + printed manual command is the contract for the degraded-launchd case.
 */
function removeMacWatchdog(configDir: string): Error | undefined {
  const path = watchdogPlistPath();
  const uid = userInfo().uid;
  const domain = `gui/${uid}/${WATCHDOG_LABEL}`;
  const before = launchctlCall(['print', domain]);
  const beforeLoaded = before.status === 0;

  const boot = launchctlCall(['bootout', domain]);
  let unloaded = boot.status === 0;
  if (!unloaded) {
    const legacy = launchctlCall(['unload', '-w', path]);
    if (legacy.status === 0) unloaded = true;
  }

  const after = launchctlCall(['print', domain]);
  const afterState = launchctlPrintState(after);
  if (afterState === 'loaded') {
    console.warn(`⚠️  launchctl 卸载崩溃守护失败；保留 plist 以便重试，本会话内该守护可能仍在运行。可手动执行:`);
    console.warn(`     launchctl bootout gui/${uid}/${WATCHDOG_LABEL}`);
    console.warn(`     rm -f ${path}`);
    return new Error(
      `launchctl 无法卸载崩溃守护 ${WATCHDOG_LABEL}（复核仍为已加载）；已保留 ${path}，请按上面的命令处理后重试`,
    );
  }
  if (afterState === 'unknown') {
    // A successful bootout / not-found wording on an earlier probe must not
    // override an inconclusive re-check: the registry may still hold the label.
    console.warn(`⚠️  无法确认崩溃守护已卸载（launchctl 复核状态不确定）；保留 plist 以免假成功。可手动执行:`);
    console.warn(`     launchctl bootout gui/${uid}/${WATCHDOG_LABEL}`);
    console.warn(`     rm -f ${path}`);
    return new Error(
      `launchctl 未能确认崩溃守护 ${WATCHDOG_LABEL} 已卸载；已保留 ${path}，请按上面的命令处理后重试`,
    );
  }

  // afterState === 'absent' is the necessary positive evidence the agent is gone.
  // Clear the applied-hash cache right away so a later plist unlink or daemon
  // bootout error cannot leave a stale applied hash behind.
  clearWatchdogAppliedHash(configDir);
  if (beforeLoaded || unloaded) console.log(`✅ 已从 launchd 卸载 ${WATCHDOG_LABEL}`);
  if (existsSync(path)) {
    try {
      unlinkSync(path);
      console.log(`✅ 已删除 ${path}`);
    } catch (err) {
      // Return rather than throw so disableMac still removes the primary daemon
      // plist; the companion leftover is reported as the command failure.
      return new Error(
        `崩溃守护 plist 无法删除 ${path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    console.log(`ℹ️  ${path} 不存在，无需删除`);
  }
  return undefined;
}

function disableMac(configDir: string): void {
  // Surface a watchdog unload failure AFTER the primary daemon removal is
  // attempted, so `autostart disable` exits non-zero instead of claiming success.
  const watchdogError = removeMacWatchdog(configDir);
  const path = plistPath();
  const uid = userInfo().uid;
  const domain = `gui/${uid}/${LABEL}`;
  let daemonError: Error | undefined;
  // bootout removes the agent from launchd's registry. Because the LaunchAgent's
  // ExecStart (`botmux start`) is fire-and-forget — pm2 forks away and the
  // launched process exits immediately — there is no live process for bootout
  // to kill. The pm2 daemon keeps running. To stop the daemon, the user runs
  // `botmux stop` explicitly.
  const beforeState = launchctlPrintState(launchctlCall(['print', domain]));
  if (beforeState === 'loaded') {
    const unloaded = launchctlBootoutLabel(LABEL, path);
    const afterState = launchctlPrintState(launchctlCall(['print', domain]));
    if (afterState === 'absent') {
      if (unloaded) console.log(`✅ 已从 launchd 卸载 ${LABEL}`);
    } else if (afterState === 'loaded') {
      console.warn(`⚠️  launchctl 卸载 ${LABEL} 失败（复核仍为已加载）；保留 plist 以便重试。可手动执行:`);
      console.warn(`     launchctl bootout ${domain}`);
      console.warn(`     rm -f ${path}`);
      daemonError = new Error(
        `launchctl 无法卸载 ${LABEL}（复核仍为已加载）；已保留 ${path}，请按上面的命令处理后重试`,
      );
    } else {
      console.warn(`⚠️  无法确认 ${LABEL} 已卸载（launchctl 复核状态不确定）；保留 plist 以免假成功。可手动执行:`);
      console.warn(`     launchctl bootout ${domain}`);
      console.warn(`     rm -f ${path}`);
      daemonError = new Error(
        `launchctl 未能确认 ${LABEL} 已卸载；已保留 ${path}，请按上面的命令处理后重试`,
      );
    }
  } else if (beforeState === 'unknown' && existsSync(path)) {
    console.warn(`⚠️  无法确认 ${LABEL} 的 launchd 状态；保留 plist 以免假成功。可手动执行:`);
    console.warn(`     launchctl bootout ${domain}`);
    console.warn(`     rm -f ${path}`);
    daemonError = new Error(
      `launchctl 未能确认 ${LABEL} 状态；已保留 ${path}，请按上面的命令处理后重试`,
    );
  }
  if (!daemonError) {
    if (existsSync(path)) {
      unlinkSync(path);
      console.log(`✅ 已删除 ${path}`);
      console.log(`   pm2 daemon 仍在运行；要停止请跑 botmux stop`);
    } else {
      console.log(`ℹ️  ${path} 不存在，无需删除`);
    }
  }
  if (watchdogError && daemonError) {
    throw new Error(`${watchdogError.message}; ${daemonError.message}`);
  }
  if (watchdogError) throw watchdogError;
  if (daemonError) throw daemonError;
}

function statusMac(): void {
  const path = plistPath();
  const watchdogPath = watchdogPlistPath();
  const loaded = launchctlIsLoadedLabel(LABEL);
  const watchdogLoaded = launchctlIsLoadedLabel(WATCHDOG_LABEL);
  console.log(`平台: macOS (launchd)`);
  console.log(`Plist 路径: ${path}`);
  console.log(`Plist 存在: ${existsSync(path) ? 'yes' : 'no'}`);
  console.log(`launchd 已加载: ${loaded ? 'yes' : 'no'}`);
  if (existsSync(path) && !loaded) {
    console.log(`提示: plist 已注册，将在下次登录时由 launchd 加载`);
  }
  console.log(`崩溃守护 Plist 路径: ${watchdogPath}`);
  console.log(`崩溃守护 Plist 存在: ${existsSync(watchdogPath) ? 'yes' : 'no'}`);
  console.log(`崩溃守护已加载: ${watchdogLoaded ? 'yes' : 'no'}`);
  console.log(`崩溃守护检查间隔: ${WATCHDOG_INTERVAL_SEC}s`);
  if (existsSync(watchdogPath) && !watchdogLoaded) {
    console.log(`提示: 崩溃守护 plist 已注册，将在下次登录时由 launchd 加载`);
  }
}

// ─── Linux (user systemd) ────────────────────────────────────────────────────

export function unitContent(opts: AutostartOpts): string {
  assertSafeSingleLinePath(opts.pkgRoot, 'pkgRoot');
  const cwd = assertSafeSingleLinePath(opts.configDir, 'configDir').replace(/%/g, '%%');
  const envPathLine = formatSystemdEnvPath(autostartPath(opts.environmentPath, 'linux'));
  const execStart = [...launchProgram(opts), 'start'].map(escapeSystemdArg).join(' ');
  const execStop = [...launchProgram(opts), 'stop'].map(escapeSystemdArg).join(' ');
  // Type=oneshot + RemainAfterExit=yes because `botmux start` hands the fleet to
  // the built-in supervisor, which is spawned detached and outlives the starting
  // process — `botmux start` then returns. Without RemainAfterExit systemd would
  // consider the unit "inactive (dead)" right after launch.
  return `[Unit]
Description=botmux daemon (IM <-> AI coding CLI bridge)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=${cwd}
${envPathLine}
Environment=${AUTOSTART_UNIT_ENV}=1
ExecStart=${execStart}
ExecStop=${execStop}

[Install]
WantedBy=default.target
`;
}

/**
 * Companion watchdog service + timer.
 *
 * The service invokes a lightweight local liveness command. `KillMode=process`
 * is load-bearing: the command launches the supervisor detached, but that child
 * remains in the unit cgroup. The default `control-group` would kill the newly
 * recovered supervisor as soon as this oneshot becomes inactive.
 */
function watchdogServiceContent(opts: AutostartOpts): string {
  assertSafeSingleLinePath(opts.pkgRoot, 'pkgRoot');
  const cwd = assertSafeSingleLinePath(opts.configDir, 'configDir').replace(/%/g, '%%');
  const envPathLine = formatSystemdEnvPath(autostartPath(opts.environmentPath, 'linux'));
  const execStart = [...launchProgram(opts), '__watchdog'].map(escapeSystemdArg).join(' ');
  return `[Unit]
Description=Ensure the botmux fleet is running (crash watchdog)

[Service]
Type=oneshot
WorkingDirectory=${cwd}
${envPathLine}
Environment=${AUTOSTART_UNIT_ENV}=1
KillMode=process
ExecStart=${execStart}
`;
}

function watchdogTimerContent(): string {
  return `[Unit]
Description=Restart the botmux fleet if it is not running

[Timer]
OnActiveSec=${WATCHDOG_INTERVAL_SEC}s
OnUnitActiveSec=${WATCHDOG_INTERVAL_SEC}s

[Install]
WantedBy=timers.target
`;
}

function userSystemdAvailable(): boolean {
  // Check the user manager is reachable. In containers / sshd-without-DBus
  // sessions `systemctl --user` will fail with "Failed to connect to bus".
  const r = spawnSync('systemctl', ['--user', 'show-environment'], { stdio: 'pipe' });
  return r.status === 0;
}

function lingerEnabled(): boolean {
  const username = userInfo().username;
  const r = spawnSync('loginctl', ['show-user', username, '--property=Linger'], { stdio: 'pipe' });
  if (r.status !== 0) return false;
  return r.stdout.toString().trim().endsWith('=yes');
}

type SystemdCheckState = 'on' | 'off' | 'unknown';

function systemdCall(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('systemctl', ['--user', ...args], { stdio: 'pipe', encoding: 'utf8' });
  return {
    status: r.status,
    stdout: String(r.stdout ?? '').trim(),
    stderr: String(r.stderr ?? '').trim(),
  };
}

function systemdLooksNotFound(text: string): boolean {
  return /not[- ]found|could not be found|no such file|does not exist|not loaded/i.test(text);
}

function systemdUnitActiveState(unit: string): SystemdCheckState {
  const r = systemdCall(['is-active', unit]);
  const out = r.stdout.toLowerCase();
  const combined = `${r.stdout}\n${r.stderr}`;
  if (r.status === 0 || out === 'active' || out === 'activating' || out === 'reloading' || out === 'deactivating') {
    return 'on';
  }
  if (out === 'inactive' || out === 'dead' || out === 'failed' || systemdLooksNotFound(combined)) {
    return 'off';
  }
  return 'unknown';
}

function systemdUnitEnabledState(unit: string): SystemdCheckState {
  const r = systemdCall(['is-enabled', unit]);
  const out = r.stdout.toLowerCase();
  const combined = `${r.stdout}\n${r.stderr}`;
  if (r.status === 0 || out === 'enabled' || out === 'enabled-runtime' || out === 'linked' || out === 'linked-runtime') {
    return 'on';
  }
  if (out === 'disabled' || out === 'masked' || out === 'masked-runtime' || out === 'not-found' || systemdLooksNotFound(combined)) {
    return 'off';
  }
  return 'unknown';
}

function enableLinux(opts: AutostartOpts): number {
  if (!userSystemdAvailable()) {
    console.error(`❌ 当前会话连不上 user systemd（缺少 DBus / 容器环境）。`);
    console.error(``);
    console.error(`   回退方案：把下面这条写入系统级 cron / rc.local / 你常用的 init：`);
    console.error(`     ${launchCommand(opts, 'start')}`);
    console.error(``);
    console.error(`   或在有 systemd --user 的桌面环境里再次运行 botmux autostart enable。`);
    return 1;
  }

  const path = unitPath();
  mkdirSync(dirname(path), { recursive: true });
  // Re-enabling must not shrink the PATH an existing unit already carries.
  const existing = existsSync(path) ? unitPathFromContent(readFileSync(path, 'utf-8')) : undefined;
  writeAutostartFileSync(path, unitContent({
    ...opts,
    environmentPath: bootHookPath({
      callerPath: opts.environmentPath,
      existingPath: existing,
      loginPath: opts.loginShellPath,
      targetPlatform: 'linux',
    }),
  }));
  writeWatchdogUnits(opts);
  console.log(`✅ 已写入 systemd unit: ${path}`);

  const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
  if (reload.status !== 0) {
    console.error(`❌ systemctl --user daemon-reload 失败:`);
    console.error(reload.stderr.toString());
    return 1;
  }

  // No `--now` here on purpose: enable should only register the autostart hook,
  // not interfere with whatever daemon state the user already has. Daemon
  // lifecycle stays under `botmux start`/`stop`. The unit will trigger on next
  // boot via WantedBy=default.target.
  const en = spawnSync('systemctl', ['--user', 'enable', SERVICE_NAME], { stdio: 'pipe' });
  if (en.status !== 0) {
    console.error(`❌ systemctl --user enable 失败:`);
    console.error(en.stderr.toString());
    return 1;
  }
  console.log(`✅ 已启用 ${SERVICE_NAME}`);
  console.log(`   下次开机自动启动。立即启动: botmux start`);

  // Enable only after all unit files have been written and daemon-reload has
  // made their latest contents visible to the user manager.
  enableWatchdogTimer();

  if (!lingerEnabled()) {
    const username = userInfo().username;
    console.log(``);
    console.log(`⚠️  Linger 未启用：登出当前会话后服务会停止。`);
    console.log(`   要让服务跨登出/重启常驻，运行（需要 sudo）:`);
    console.log(`     sudo loginctl enable-linger ${username}`);
  }
  return 0;
}

function disableLinux(): number {
  const path = unitPath();
  const timerPath = watchdogTimerPath();
  const servicePath = watchdogServicePath();
  // Capture whether any unit/timer files were installed BEFORE any removal:
  // the no-bus idempotent success is only valid when there was nothing to
  // disable, and the incomplete-cleanup failure must stay observable across
  // retries (the files are the durable evidence that a resident unit may remain).
  const hadAnyUnit = existsSync(path) || existsSync(timerPath) || existsSync(servicePath);

  if (!userSystemdAvailable()) {
    // No reachable user manager (container / ssh-without-DBus). When nothing
    // was installed this is already the target state: a safe idempotent no-op
    // (the Dashboard may invoke Disable while file-based inspect reports off).
    if (!hadAnyUnit) {
      console.log(`   当前会话无 user systemd，且本就没有开机自启 unit。`);
      return 0;
    }
    // Unit/timer files existed but we could not ask the manager to disable the
    // in-memory units. Deleting the files is NOT proof a resident timer is gone;
    // deleting them here would also make a later retry see "nothing installed"
    // and report success while the timer is still active. Keep every file as
    // evidence of incomplete cleanup and fail closed on every retry until a
    // manager-reachable run confirms the disable.
    console.error(`❌ 当前会话连不上 user systemd，无法确认已加载的 timer 已停止。`);
    console.error(`   请在可连接 user systemd 的会话中重新运行 botmux autostart disable，或手动执行:`);
    console.error(`     systemctl --user disable --now botmux-watchdog.timer botmux.service`);
    console.error(`   确认 timer/service 已停止后，再删除以下 unit 文件：`);
    console.error(`     ${path}`);
    console.error(`     ${timerPath}`);
    console.error(`     ${servicePath}`);
    return 1;
  }

  // Bus is reachable: remove the crash watchdog first so it does not resurrect
  // the fleet while (or right after) we disable the boot hook. If stopping or
  // verifying the watchdog fails, retain its unit files and still attempt main
  // unit cleanup before returning non-zero.
  const watchdogError = removeWatchdogUnits();

  // No `--now`: only undo the boot hook. Without --now systemd skips ExecStop,
  // so the running pm2 daemon is left untouched. To stop it, the user runs
  // `botmux stop` (or `systemctl --user stop botmux.service` for a clean
  // ExecStop-mediated shutdown) explicitly.
  const dis = spawnSync('systemctl', ['--user', 'disable', SERVICE_NAME], { stdio: 'pipe' });
  if (dis.status === 0) console.log(`✅ 已禁用 ${SERVICE_NAME}`);
  else console.warn(`⚠️  disable 返回非零（可能本来就未启用）`);

  if (existsSync(path)) {
    unlinkSync(path);
    console.log(`✅ 已删除 ${path}`);
  } else {
    console.log(`ℹ️  ${path} 不存在`);
  }
  // Always reload: watchdog files may have existed even if the main unit did
  // not (for example after an interrupted older install).
  spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
  if (watchdogError) {
    console.error(`❌ ${watchdogError.message}`);
    return 1;
  }
  console.log(`   supervisor 仍在运行；要停止请跑 botmux stop`);
  return 0;
}

function statusLinux(): void {
  const path = unitPath();
  console.log(`平台: Linux (user systemd)`);
  console.log(`Unit 路径: ${path}`);
  console.log(`Unit 存在: ${existsSync(path) ? 'yes' : 'no'}`);
  if (!userSystemdAvailable()) {
    console.log(`user systemd: 不可用（缺少 DBus / 容器环境）`);
    return;
  }
  const isEnabled = spawnSync('systemctl', ['--user', 'is-enabled', SERVICE_NAME], { stdio: 'pipe' });
  const isActive = spawnSync('systemctl', ['--user', 'is-active', SERVICE_NAME], { stdio: 'pipe' });
  const watchdogActive = spawnSync('systemctl', ['--user', 'is-active', WATCHDOG_TIMER_NAME], { stdio: 'pipe' });
  console.log(`enabled: ${isEnabled.stdout.toString().trim() || isEnabled.stderr.toString().trim()}`);
  console.log(`active: ${isActive.stdout.toString().trim() || isActive.stderr.toString().trim()}`);
  console.log(`watchdog enabled: ${watchdogEnabled() ? 'yes' : 'no'}`);
  console.log(`watchdog active: ${watchdogActive.stdout.toString().trim() || watchdogActive.stderr.toString().trim()}`);
  console.log(`Linger: ${lingerEnabled() ? 'yes' : 'no（登出后服务会停）'}`);
}

function watchdogEnabled(): boolean {
  return spawnSync('systemctl', ['--user', 'is-enabled', WATCHDOG_TIMER_NAME], { stdio: 'pipe' }).status === 0;
}

function writeWatchdogUnits(opts: AutostartOpts): void {
  // The watchdog service carries its own PATH; keep the one it already has
  // (same no-shrink rule as the main unit).
  const servicePath = watchdogServicePath();
  const existing = existsSync(servicePath)
    ? unitPathFromContent(readFileSync(servicePath, 'utf-8'))
    : undefined;
  writeAutostartFileSync(servicePath, watchdogServiceContent({
    ...opts,
    environmentPath: bootHookPath({
      callerPath: opts.environmentPath,
      existingPath: existing,
      loginPath: opts.loginShellPath,
      targetPlatform: 'linux',
    }),
  }));
  writeAutostartFileSync(watchdogTimerPath(), watchdogTimerContent());
}

function enableWatchdogTimer(): boolean {
  const en = spawnSync('systemctl', ['--user', 'enable', '--now', WATCHDOG_TIMER_NAME], { stdio: 'pipe' });
  if (en.status !== 0) {
    // Watchdog is best-effort: the boot unit still works without it. Warn but
    // do not fail the whole `autostart enable`.
    console.warn(`⚠️  崩溃守护 timer 启用失败（不影响开机自启）:`);
    console.warn(en.stderr.toString().trim());
    return false;
  }
  console.log(`✅ 已启用崩溃守护 ${WATCHDOG_TIMER_NAME}（每 ${WATCHDOG_INTERVAL_SEC}s 检查，fleet 挂了自动拉起）`);
  return true;
}

function removeWatchdogUnits(): Error | undefined {
  const timerPath = watchdogTimerPath();
  const servicePath = watchdogServicePath();
  const stop = systemdCall(['disable', '--now', WATCHDOG_TIMER_NAME]);
  if (stop.status !== 0) {
    // Non-zero can mean "already disabled / never installed" OR a real disable
    // failure. Re-verify both active and enabled states and fail closed unless
    // both are positively confirmed off/absent.
    const activeState = systemdUnitActiveState(WATCHDOG_TIMER_NAME);
    const enabledState = systemdUnitEnabledState(WATCHDOG_TIMER_NAME);
    if (activeState !== 'off' || enabledState !== 'off') {
      const detail = `active=${activeState}, enabled=${enabledState}`;
      console.warn(`⚠️  systemctl 停用崩溃守护 ${WATCHDOG_TIMER_NAME} 失败（${detail}）；保留 unit 文件以便重试。可手动执行:`);
      console.warn(`     systemctl --user disable --now ${WATCHDOG_TIMER_NAME}`);
      console.warn(`     rm -f ${timerPath} ${servicePath}`);
      return new Error(
        `systemctl 无法确认崩溃守护 ${WATCHDOG_TIMER_NAME} 已停用（${detail}）；已保留 ${timerPath} 与 ${servicePath}`,
      );
    }
  }
  if (existsSync(timerPath)) unlinkSync(timerPath);
  if (existsSync(servicePath)) unlinkSync(servicePath);
  return undefined;
}

// ─── Windows (Task Scheduler / Startup folder) ─────────────────────────────

function escapeCmdValue(s: string): string {
  // Batch files expand %VAR% while parsing. Keep the captured PATH literal.
  return s.replace(/\^/g, '^^').replace(/%/g, '%%');
}

function escapeCmdPathLiteral(s: string): string {
  // Inside double quotes in cmd.exe batch files, %VAR% is still expanded while
  // ^ is treated literally. Escape % -> %% so literal paths remain intact.
  return s.replace(/%/g, '%%');
}

function windowsPathValue(pathValue: string | undefined): string {
  const normalized = autostartPath(pathValue, 'win32');
  // The fallback deliberately contains expandable %SystemRoot% references.
  // Captured PATH values must stay literal, but escaping the fallback would
  // turn those references into literal text when cmd.exe executes the script.
  return normalized === WINDOWS_FALLBACK_PATH ? normalized : escapeCmdValue(normalized);
}

function escapeVbsString(s: string): string {
  return s.replace(/"/g, '""');
}

function windowsScriptPath(): string {
  return join(homedir(), '.botmux', 'autostart.cmd');
}

function windowsStartupDir(): string {
  return join(
    process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
  );
}

function windowsStartupLauncherPath(): string {
  return join(windowsStartupDir(), 'botmux-autostart.vbs');
}

export function windowsScriptContent(opts: AutostartOpts): string {
  assertSafeSingleLinePath(opts.pkgRoot, 'pkgRoot', { forbidDoubleQuote: true });
  const path = windowsPathValue(opts.environmentPath);
  const cwd = escapeCmdPathLiteral(assertSafeSingleLinePath(opts.configDir, 'configDir', { forbidDoubleQuote: true }));
  const logDir = assertSafeSingleLinePath(opts.logDir, 'logDir', { forbidDoubleQuote: true });
  const outLog = escapeCmdPathLiteral(join(logDir, 'autostart-out.log'));
  const errLog = escapeCmdPathLiteral(join(logDir, 'autostart-err.log'));
  const cmd = launchCommand(opts, 'start', true);
  return `@echo off
setlocal
set "PATH=${path}"
set "${AUTOSTART_UNIT_ENV}=1"
cd /d "${cwd}"
${cmd} >> "${outLog}" 2>> "${errLog}"
`;
}

export function windowsLauncherContent(scriptPath: string): string {
  const safePath = assertSafeSingleLinePath(scriptPath, 'scriptPath', { forbidDoubleQuote: true });
  const script = escapeVbsString(safePath);
  return `Set shell = CreateObject("WScript.Shell")
shell.Run Chr(34) & "${script}" & Chr(34), 0, False
`;
}

function windowsTaskExists(): boolean {
  const r = spawnSync('schtasks', ['/Query', '/TN', WINDOWS_TASK_NAME], { stdio: 'pipe' });
  return r.status === 0;
}

function createWindowsTask(scriptPath: string): ReturnType<typeof spawnSync> {
  const safePath = assertSafeSingleLinePath(scriptPath, 'scriptPath', { forbidDoubleQuote: true });
  return spawnSync(
    'schtasks',
    ['/Create', '/TN', WINDOWS_TASK_NAME, '/SC', 'ONLOGON', '/TR', `"${safePath}"`, '/F'],
    { stdio: 'pipe' },
  );
}

function writeWindowsStartupLauncher(scriptPath: string): string {
  const launcher = windowsStartupLauncherPath();
  mkdirSync(dirname(launcher), { recursive: true });
  writeAutostartFileSync(launcher, windowsLauncherContent(scriptPath));
  return launcher;
}

function enableWindows(opts: AutostartOpts): void {
  const script = windowsScriptPath();
  assertSafeSingleLinePath(script, 'scriptPath', { forbidDoubleQuote: true });
  mkdirSync(dirname(script), { recursive: true, mode: 0o700 });
  mkdirSync(opts.logDir, { recursive: true, mode: 0o700 });
  writeAutostartFileSync(script, windowsScriptContent(opts));
  console.log(`✅ 已写入 Windows 启动脚本: ${script}`);

  const r = createWindowsTask(script);
  if (r.status === 0) {
    console.log(`✅ 已创建/更新 Windows 任务计划: ${WINDOWS_TASK_NAME}`);
    const launcher = windowsStartupLauncherPath();
    if (existsSync(launcher)) {
      unlinkSync(launcher);
      console.log(`✅ 已清理 Startup 回退启动器: ${launcher}`);
    }
  } else {
    const msg = (r.stderr?.toString() || r.stdout?.toString() || '').trim();
    console.warn(`⚠️  任务计划创建失败，改用当前用户 Startup 文件夹自启。`);
    if (msg) console.warn(msg);
    const launcher = writeWindowsStartupLauncher(script);
    console.log(`✅ 已写入 Startup 启动器: ${launcher}`);
  }

  console.log(`   下次登录 Windows 时自动启动。立即启动: botmux start`);
}

function disableWindows(): number {
  const r = spawnSync('schtasks', ['/Delete', '/TN', WINDOWS_TASK_NAME, '/F'], { stdio: 'pipe' });
  let taskStillPresent = false;
  if (r.status === 0) {
    console.log(`✅ 已删除 Windows 任务计划: ${WINDOWS_TASK_NAME}`);
  } else {
    const msg = (r.stderr?.toString() || r.stdout?.toString() || '').trim();
    if (windowsTaskExists()) {
      taskStillPresent = true;
      console.error(`❌ 删除 Windows 任务计划 ${WINDOWS_TASK_NAME} 失败，任务仍然存在；保留 ${windowsScriptPath()} 以便重试。可手动执行:`);
      console.error(`     schtasks /Delete /TN ${WINDOWS_TASK_NAME} /F`);
      if (msg) console.error(msg);
    } else {
      console.warn(`⚠️  删除任务计划返回非零，复核确认任务已不存在（可能本来就未启用）`);
      if (msg) console.warn(msg);
    }
  }

  const launcher = windowsStartupLauncherPath();
  if (existsSync(launcher)) {
    unlinkSync(launcher);
    console.log(`✅ 已删除 ${launcher}`);
  } else {
    console.log(`ℹ️  ${launcher} 不存在`);
  }

  const script = windowsScriptPath();
  if (taskStillPresent) {
    return 1;
  }
  if (existsSync(script)) {
    unlinkSync(script);
    console.log(`✅ 已删除 ${script}`);
  } else {
    console.log(`ℹ️  ${script} 不存在`);
  }
  console.log(`   pm2 daemon 仍在运行；要停止请跑 botmux stop`);
  return 0;
}

function statusWindows(): void {
  const script = windowsScriptPath();
  const launcher = windowsStartupLauncherPath();
  console.log(`平台: Windows (Task Scheduler / Startup folder)`);
  console.log(`任务名称: ${WINDOWS_TASK_NAME}`);
  console.log(`启动脚本: ${script}`);
  console.log(`启动脚本存在: ${existsSync(script) ? 'yes' : 'no'}`);
  console.log(`Startup 启动器: ${launcher}`);
  console.log(`Startup 启动器存在: ${existsSync(launcher) ? 'yes' : 'no'}`);

  const r = spawnSync('schtasks', ['/Query', '/TN', WINDOWS_TASK_NAME, '/FO', 'LIST', '/V'], { stdio: 'pipe' });
  if (r.status === 0) {
    console.log(`任务计划存在: yes`);
    const text = r.stdout.toString().trim();
    if (text) console.log(text);
  } else {
    console.log(`任务计划存在: no`);
  }
}

// ─── Public dispatch ─────────────────────────────────────────────────────────

export function inspectAutostart(): AutostartState {
  switch (platform()) {
    case 'macos':
      // Either companion plist counts: an interrupted/partial install can leave
      // the watchdog behind without the daemon plist (or vice versa), and the
      // Dashboard toggle must reflect that autostart is registered.
      return { supported: true, enabled: existsSync(plistPath()) || existsSync(watchdogPlistPath()) };
    case 'linux': {
      const hasWatchdogFiles = existsSync(watchdogTimerPath()) || existsSync(watchdogServicePath());
      if (!userSystemdAvailable()) {
        return { supported: true, enabled: existsSync(unitPath()) || hasWatchdogFiles };
      }
      const mainEnabled = spawnSync('systemctl', ['--user', 'is-enabled', SERVICE_NAME], { stdio: 'pipe' }).status === 0;
      const mainActive = spawnSync('systemctl', ['--user', 'is-active', SERVICE_NAME], { stdio: 'pipe' }).status === 0;
      const wdEnabled = spawnSync('systemctl', ['--user', 'is-enabled', WATCHDOG_TIMER_NAME], { stdio: 'pipe' }).status === 0;
      const wdActive = spawnSync('systemctl', ['--user', 'is-active', WATCHDOG_TIMER_NAME], { stdio: 'pipe' }).status === 0;
      return {
        supported: true,
        enabled: mainEnabled || mainActive || wdEnabled || wdActive || hasWatchdogFiles,
      };
    }
    case 'windows':
      return {
        supported: true,
        enabled: windowsTaskExists() || existsSync(windowsStartupLauncherPath()),
      };
    default:
      return { supported: false, enabled: false };
  }
}

export function enableAutostart(opts: AutostartOpts): void {
  switch (platform()) {
    case 'macos': return withAutostartLock(opts.configDir, () => enableMac(opts));
    case 'linux': {
      const exitCode = withAutostartLock(opts.configDir, () => enableLinux(opts));
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'windows': return withAutostartLock(opts.configDir, () => enableWindows(opts));
    default:
      console.error(`❌ 当前平台 ${process.platform} 暂不支持 botmux autostart。`);
      process.exit(1);
  }
}

export function disableAutostart(opts: AutostartOpts): void {
  switch (platform()) {
    case 'macos': return withAutostartLock(opts.configDir, () => disableMac(opts.configDir));
    case 'linux': {
      const exitCode = withAutostartLock(opts.configDir, () => disableLinux());
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    case 'windows': {
      const exitCode = withAutostartLock(opts.configDir, () => disableWindows());
      if (exitCode !== 0) process.exit(exitCode);
      return;
    }
    default:
      console.error(`❌ 当前平台 ${process.platform} 暂不支持 botmux autostart。`);
      process.exit(1);
  }
}

export function autostartStatus(_opts: AutostartOpts): void {
  switch (platform()) {
    case 'macos': return statusMac();
    case 'linux': return statusLinux();
    case 'windows': return statusWindows();
    default:
      console.log(`平台: ${process.platform} (不支持)`);
  }
}

/**
 * Whether a boot hook FILE currently exists, using file checks only (no
 * spawn). Callers use it to decide whether the login-shell probe is worth its
 * cost before `refreshAutostart`: refresh itself is a no-op when none of these
 * files exist, so probing eight shell flavours on every `start`/`restart` for
 * users who never enabled autostart would be pure latency.
 *
 * A systemd user that is `enabled` against a since-deleted unit file is
 * intentionally treated as "not installed" — that is exactly the state
 * refreshAutostart returns false for.
 */
export function autostartHookFileExists(): boolean {
  switch (platform()) {
    case 'macos':
      return existsSync(plistPath()) || existsSync(watchdogPlistPath());
    case 'linux':
      return existsSync(unitPath()) || existsSync(watchdogTimerPath()) || existsSync(watchdogServicePath());
    case 'windows':
      // The login-shell PATH never feeds the Windows hook (Windows shells are
      // not probed); checking the script is only for the cheap "nothing to do"
      // answer. Task-only registration without a script still works — the
      // probe result is unused on Windows.
      return existsSync(windowsScriptPath()) || existsSync(windowsStartupLauncherPath());
    default:
      return false;
  }
}

function refreshMacAutostart(opts: AutostartOpts): boolean {
  const path = plistPath();
  const watchdogPath = watchdogPlistPath();
  // Re-read existence inside the caller-held lock so a concurrent disable that
  // ran before us is observed here rather than overwritten from a stale snapshot.
  const daemonExists = existsSync(path);
  const watchdogExists = existsSync(watchdogPath);
  if (!daemonExists && !watchdogExists) return false;
  if (!daemonExists) {
    console.warn(`⚠️  检测到孤立的崩溃守护启动项（缺少主 daemon plist），本次不自动加载；如需恢复请运行 botmux autostart enable`);
    return false;
  }

  // Enforce generation/version ordering BEFORE touching either plist so an
  // older or stale in-flight restart cannot regress ProgramArguments back to an
  // earlier installation while the recorded newer target still exists on disk.
  const recordedTarget = readAutostartLaunchTarget(opts.configDir, { warnOnCorrupt: true });
  const callerTarget = buildCallerLaunchTarget(opts);
  const guard = evaluateMacLaunchTargetGuard(recordedTarget, callerTarget);
  if (!guard.allow) {
    const recordedDesc = recordedTarget?.version
      ? `v${recordedTarget.version} (epoch ${recordedTarget.epoch}, ${recordedTarget.entryPath})`
      : `epoch ${recordedTarget?.epoch ?? 0} (${recordedTarget?.entryPath ?? 'unknown'})`;
    const callerDesc = callerTarget.version
      ? `v${callerTarget.version} (${callerTarget.entryPath})`
      : callerTarget.entryPath;
    console.warn(
      `⚠️  检测到更新的 macOS autostart 启动目标 ${recordedDesc}，跳过旧进程 ${callerDesc} 的 plist 覆盖 (${guard.reason})`,
    );
    return false;
  }

  // Write-ahead authority: persist the next generation BEFORE rewriting either
  // plist. A crash between this write and the plist write then leaves the record
  // newer/equal while the plist stays at the previous valid target — the safe
  // direction (a late older caller is still blocked and the next refresh
  // self-heals). If the record cannot be persisted, abort without touching the
  // plists: writing a plist whose authority we could not record would reopen the
  // exact "new plist, stale/missing record -> old caller regresses" window.
  if (guard.shouldPersistRecord && guard.nextRecord
      && !writeAutostartLaunchTargetBestEffort(opts.configDir, guard.nextRecord)) {
    return false;
  }

  let changed = false;
  // Set only when a reconcile was ATTEMPTED and the watchdog is afterwards
  // positively absent (a real protection gap). Unknown pre-state takes no
  // action and must not flip the file-change result (e.g. launchctl absent on a
  // non-macOS CI host that only renders plists).
  let watchdogGap = false;

  // Only rewrite if content changed, to avoid unnecessary launchctl reload.
  const prev = readFileSync(path, 'utf-8');
  const next = plistContent({
    ...opts,
    environmentPath: bootHookPath({
      callerPath: opts.environmentPath,
      existingPath: plistPathFromContent(prev),
      loginPath: opts.loginShellPath,
      targetPlatform: 'darwin',
    }),
  });
  if (prev !== next) {
    writeAutostartFileSync(path, next);
    changed = true;
    // The daemon plist is RunAtLoad=true, so actively bootout/bootstrap-
    // reloading it from a maintenance refresh would immediately run
    // `botmux start`, which clears the stop marker and can revive a fleet
    // that an intentional `stop` is concurrently shutting down (including a
    // stop arriving mid-reload — an entry-time marker check cannot close that
    // TOCTOU). Refresh therefore only updates the on-disk plist; the new
    // launch target is picked up by the next explicit start/restart or at
    // login. The detached running supervisor is unaffected by the rewrite.
  }

  // The watchdog is a companion of the daemon boot item. It is installed and
  // reconciled only while the daemon plist exists: a legacy daemon-only machine
  // is upgraded here (watchdog absent -> created + armed). A watchdog-only
  // plist left behind by a failed `disable` (daemon removed, companion kept)
  // must NOT be re-armed by a normal start refresh, or the user's manual
  // bootout would be undone; that state is resolved by explicit `enable`.
  try {
    const prevWatchdog = watchdogExists ? readFileSync(watchdogPath, 'utf-8') : '';
    // Inherit the daemon plist's persisted tool PATH on a legacy daemon-only
    // upgrade so the watchdog can locate the CLIs.
    const existingPath = macWatchdogExistingPath(watchdogPath, path);
    const nextWatchdog = watchdogPlistContent({
      ...opts,
      environmentPath: bootHookPath({
        callerPath: opts.environmentPath,
        existingPath,
        loginPath: opts.loginShellPath,
        targetPlatform: 'darwin',
      }),
    });
    const contentChanged = prevWatchdog !== nextWatchdog;
    if (contentChanged) {
      writeAutostartFileSync(watchdogPath, nextWatchdog);
      changed = true;
    }
    // Reconcile a loaded watchdog only when the on-disk content is not known
    // to be the last confirmed registration. The hash cache avoids a needless
    // destructive bootout of a healthy agent (a transient bootstrap failure
    // could open a protection gap); a missing/stale/unwritable hash conservatively
    // reloads, which also retries a previous failed reload once content matches.
    const contentHash = watchdogContentHash(nextWatchdog);
    const appliedHash = readWatchdogAppliedHash(opts.configDir);
    const confirmed = !contentChanged && appliedHash === contentHash;
    const wdState = launchctlPrintState(launchctlCall(['print', `gui/${userInfo().uid}/${WATCHDOG_LABEL}`]));
    if (wdState === 'loaded') {
      if (confirmed) {
        // Healthy and the applied content hash matches: leave it untouched.
      } else if (reloadMacAgent(WATCHDOG_LABEL, watchdogPath) === 'reloaded') {
        writeWatchdogAppliedHash(opts.configDir, contentHash);
      } else if (launchctlPrintState(launchctlCall(['print', `gui/${userInfo().uid}/${WATCHDOG_LABEL}`])) === 'absent') {
        // bootout removed the agent but bootstrap did not restore it: gap.
        watchdogGap = true;
        console.warn(`⚠️  崩溃守护已卸载但重载失败，存在保护空窗；请运行 botmux autostart enable 或重新登录: ${watchdogPath}`);
      } else {
        console.warn(`⚠️  崩溃守护重新加载未确认，旧注册可能仍在运行，将在下次 start/restart 重试: ${watchdogPath}`);
      }
    } else if (wdState === 'absent' && existsSync(watchdogPath)) {
      // Arm the watchdog for upgraded installs / after an unconfirmed load,
      // equivalent to `systemctl enable --now` for the Linux timer.
      if (bootstrapMacAgentVerified(WATCHDOG_LABEL, watchdogPath)) {
        writeWatchdogAppliedHash(opts.configDir, contentHash);
      } else {
        watchdogGap = true;
        console.warn(`⚠️  崩溃守护加载未确认，存在保护空窗；请运行 botmux autostart enable: ${watchdogPath}`);
      }
    } else if (wdState === 'unknown') {
      // No destructive action taken; the file is still updated for next login.
      console.warn(`⚠️  无法确认崩溃守护的 launchd 状态，本次不重载，下次 start/restart 重试: ${watchdogPath}`);
    }
  } catch (err) {
    console.warn(`⚠️  崩溃守护刷新失败（不影响开机自启主项）: ${err instanceof Error ? err.message : String(err)}`);
  }
  return changed && !watchdogGap;
}

function refreshLinuxAutostart(opts: AutostartOpts): boolean {
  let changed = false;
  const path = unitPath();
  if (existsSync(path)) {
    const prev = readFileSync(path, 'utf-8');
    // NEVER SHRINK: the unit keeps the PATH it already has, and gains the
    // login-shell PATH plus whatever the current process sees. Re-rendering
    // from a narrow environment (a CLI session) used to delete the user's
    // tool dirs from the boot unit — see {@link bootHookPath}.
    const next = unitContent({
      ...opts,
      environmentPath: bootHookPath({
        callerPath: opts.environmentPath,
        existingPath: unitPathFromContent(prev),
        loginPath: opts.loginShellPath,
        targetPlatform: 'linux',
      }),
    });
    if (prev !== next) {
      writeAutostartFileSync(path, next);
      changed = true;
    }
    // Existing users already opted into autostart. Install the watchdog
    // during their next manual start instead of requiring another explicit
    // `autostart enable` after upgrade.
    const prevService = existsSync(watchdogServicePath()) ? readFileSync(watchdogServicePath(), 'utf-8') : '';
    const wdService = watchdogServiceContent({
      ...opts,
      environmentPath: bootHookPath({
        callerPath: opts.environmentPath,
        existingPath: unitPathFromContent(prevService),
        loginPath: opts.loginShellPath,
        targetPlatform: 'linux',
      }),
    });
    const wdTimer = watchdogTimerContent();
    const prevTimer = existsSync(watchdogTimerPath()) ? readFileSync(watchdogTimerPath(), 'utf-8') : '';
    if (prevService !== wdService) {
      writeAutostartFileSync(watchdogServicePath(), wdService);
      changed = true;
    }
    if (prevTimer !== wdTimer) {
      writeAutostartFileSync(watchdogTimerPath(), wdTimer);
      changed = true;
    }
  }
  const systemdAvailable = userSystemdAvailable();
  if (changed && systemdAvailable) {
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
  }
  if (existsSync(path) && systemdAvailable && !watchdogEnabled()) {
    changed = enableWatchdogTimer() || changed;
  }
  return changed;
}

function refreshWindowsAutostart(opts: AutostartOpts): boolean {
  const script = windowsScriptPath();
  const launcher = windowsStartupLauncherPath();
  if (!existsSync(script) && !existsSync(launcher) && !windowsTaskExists()) return false;

  assertSafeSingleLinePath(script, 'scriptPath', { forbidDoubleQuote: true });
  mkdirSync(dirname(script), { recursive: true, mode: 0o700 });
  mkdirSync(opts.logDir, { recursive: true, mode: 0o700 });
  const next = windowsScriptContent(opts);
  const prev = existsSync(script) ? readFileSync(script, 'utf-8') : '';
  let changed = prev !== next;
  if (changed) writeAutostartFileSync(script, next);

  const task = createWindowsTask(script);
  if (task.status === 0) {
    if (existsSync(launcher)) {
      unlinkSync(launcher);
      changed = true;
    }
    return changed;
  }

  const nextLauncher = windowsLauncherContent(script);
  const prevLauncher = existsSync(launcher) ? readFileSync(launcher, 'utf-8') : '';
  if (prevLauncher !== nextLauncher) {
    writeWindowsStartupLauncher(script);
    changed = true;
  }
  return changed;
}

/** Re-render the unit/plist file from the current paths without touching enable/disable state. */
export function refreshAutostart(opts: AutostartOpts): boolean {
  const p = platform();
  if (p === 'unsupported') return false;
  // Cross-process lock shared with enable/disable so a concurrent disable
  // cannot be undone by this refresh's stale snapshot/write. A lock timeout
  // means another autostart operation is still in progress; skip this
  // maintenance pass rather than racing unlocked or breaking start/restart.
  try {
    return withAutostartLock(opts.configDir, () => {
      switch (p) {
        case 'macos': return refreshMacAutostart(opts);
        case 'linux': return refreshLinuxAutostart(opts);
        case 'windows': return refreshWindowsAutostart(opts);
      }
    }, AUTOSTART_REFRESH_LOCK_WAIT_MS);
  } catch (err) {
    if (err instanceof FileLockTimeoutError) {
      console.warn('⚠️  autostart 状态正被另一个操作占用，本次跳过启动项刷新，下次 start/restart 重试');
      return false;
    }
    throw err;
  }
}
