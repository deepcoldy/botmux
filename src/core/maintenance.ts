/**
 * Maintenance timer: scheduled auto-update / auto-restart. Runs only on the
 * primary daemon (bot-0) — restart is a host-wide operation (it takes down all
 * per-bot daemons), so exactly one process must own it.
 *
 * At the scheduled local time (Asia/Shanghai, once/day) it:
 *  - checks any pending restart deferred from an earlier update and applies it
 *    as soon as all daemons are idle (or clears it if an external restart
 *    already moved the process onto the target or newer version);
 *  - checks the cross-daemon busy gate (anyDaemonBusy) — a session mid-CLI-turn
 *    anywhere defers the scheduled download to the next day (no retry);
 *  - auto-update (npm/pnpm/Bun global): update the package with its owning package
 *    manager, then re-checks the busy gate before restarting to apply iff the
 *    version actually changed (persisting `pendingRestart` if a session became
 *    busy while the download/install was running);
 *  - auto-restart: just restart.
 * Before triggering a restart it drops a restart-intent breadcrumb so the fresh
 * daemon knows to DM the owner (vs. staying silent on a crash-restart).
 *
 * runMaintenanceTick is pure over its injected deps (unit tested); the rest is
 * production wiring.
 */
import { execFile, execSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { readGlobalConfig, type MaintenanceConfig } from '../global-config.js';
import { evaluateDue } from './maintenance-schedule.js';
import { anyDaemonBusy } from './daemon-heartbeat.js';
import {
  claimRestartLease,
  clearRestartLease,
  hasActiveRestartLease,
  writeRestartIntent,
  type RestartIntent,
} from '../services/restart-intent-store.js';
import {
  isLocalDevInstall,
  botmuxVersion,
  botmuxInstallRoot,
  botmuxVersionAt,
  diskVersionAt,
  botmuxCliEntry,
  botmuxCliEntryAt,
} from '../utils/install-info.js';
import {
  resolveGlobalInstallPlan,
  UnsupportedGlobalInstallError,
  type GlobalInstallPlan,
} from '../utils/global-install.js';
import { withFileLock, withFileLockSync } from '../utils/file-lock.js';
import { redactChildEnv, scrubWorkflowWorkerEnv, stripDashboardH5Env, stripPeerForwardEnv } from '../utils/child-env.js';
import { isStandaloneBinary } from './self-spawn.js';
import {
  currentUpdateStrategy,
  currentBinaryInstallShape,
  type BinaryInstallShape,
} from './binary-self-update.js';
import { compareVersions, fetchLatestVersion, parseVersion } from './update-check.js';
import { globalWrapperPath } from '../utils/local-dev-update.js';
import {
  captureDetachedRestartEnvFallback,
  scrubDetachedRestartEnvRefresh,
  type RestartEnvFallback,
} from './restart-env-refresh.js';
import { DAEMON_ENV_KEYS } from '../cli/daemon-lifecycle-env.js';
import { bindRestartLeaseTo } from '../services/restart-intent-store.js';
import { readFleetDaemonEnvFile, resolveFleetDaemonEnv, type FleetDaemonEnvFileRead } from './fleet-runtime.js';
import { globalInstallUpdateLockTargetIn } from './global-install-lock.js';
export { globalInstallUpdateLockTargetIn } from './global-install-lock.js';
export {
  DETACHED_RESTART_ENV_FALLBACK,
  DETACHED_RESTART_ENV_REFRESH,
  consumeDetachedRestartEnvRefresh,
} from './restart-env-refresh.js';

export interface PendingRestartState {
  oldVersion: string;
  newVersion: string;
  /** ISO-8601 timestamp when the new version finished installing on disk. */
  installedAt: string;
  /** Number of times applying the restart was deferred due to active sessions. */
  deferredCount: number;
  /** ISO-8601 timestamp of the most recent busy deferral. */
  lastDeferredAt: string;
  /** ISO-8601 timestamp of the last emitted deferral log line (for log throttling). */
  lastDeferredLogAt?: string;
}

export interface RestartTargetProbe {
  /** Actual target version, or '' when the probe is inconclusive. */
  version: string;
  /**
   * Set when the executable selected by resolveRestartInvocation was itself
   * probed. The restart handoff reuses this exact self-dispatching target.
   */
  executable?: string;
}

export interface MaintenanceState {
  /** Local date the auto-update run was last handled (fired or skipped). */
  autoUpdate?: { lastDate: string };
  /**
   * Optional deferred restart persisted when a session became busy while
   * `runUpdate()` was running. Fully optional for backwards compatibility with
   * older `maintenance-state.json` files.
   */
  pendingRestart?: PendingRestartState;
}

/** Minimum interval between repeated log entries while a pending restart stays deferred. */
export const PENDING_RESTART_LOG_INTERVAL_MS = 15 * 60_000;

export interface MaintenanceDeps {
  now: () => number;
  readConfig: () => MaintenanceConfig | undefined;
  readState: () => MaintenanceState;
  writeState: (s: MaintenanceState) => void;
  anyBusy: () => boolean;
  isLocalDev: () => boolean;
  /** False after the maintenance loop stops while an async target probe is pending. */
  shouldContinue?: () => boolean;
  /** Serialize the complete install → optional restart handoff. */
  withUpdateLock: (fn: () => void) => void;
  /**
   * Async variant used only for pending-restart target verification. The binary
   * probe must not block the primary daemon's event loop while this lock is held.
   */
  withPendingRestartLock: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Current on-disk botmux version (read fresh — changes after runUpdate). */
  currentVersion: () => string;
  /**
   * Version this daemon process booted with (immutable for the process lifetime).
   * Used to decide whether an external restart already satisfied `pendingRestart`.
   * Distinct from `currentVersion()`, which under Node reads `package.json` from
   * disk and therefore flips to `newVersion` immediately after `runUpdate()` even
   * while this process is still running the old code. Falls back to
   * `currentVersion()` when omitted.
   */
  runningVersion?: () => string;
  /**
   * Probe the actual restart target while holding the pending-restart lock. This
   * must observe the disk or execute the selected replacement, not report the
   * running process's baked version. An empty `version` is inconclusive and is
   * retained for a later tick rather than restarting onto an unverified target.
   */
  readRestartTargetVersion: (pending: PendingRestartState) => Promise<RestartTargetProbe>;
  /** Updates the owning npm/pnpm/Bun global install (download/install only). */
  runUpdate: () => void;
  /**
   * What `runUpdate` actually installed, or '' when it could not be determined.
   *
   * ⚠️ WHY THIS EXISTS — THE BAKED VERSION SHADOWS A COMPLETED UPDATE, ON BOTH
   * STRATEGIES. A compiled binary's version is baked in at compile time, and
   * `botmuxVersionAt` returns that value for ANY directory you ask about. So
   * `currentVersion()` after an update still reports this process's OLD version:
   *
   *   · self-replace     — the file on disk was swapped; nothing on disk is read.
   *   · package-manager  — npm rewrote the install's package.json, but the baked
   *                        value takes priority over reading it (measured:
   *                        package.json says 3.19.0, the call returns 3.18.4).
   *
   * Either way `after === before`, so the tick logs "already on the latest
   * version" and NEVER restarts onto what it just installed. Both branches
   * therefore report the installed version explicitly — the self-replace path from
   * what it downloaded, the package-manager path via `diskVersionAt` (which
   * deliberately ignores the baked value).
   *
   * Returns '' when undeterminable, and the tick falls back to the re-read
   * comparison. Under Node the baked value is absent, so all of this is a no-op
   * and behaviour is byte-identical to before.
   */
  installedVersion?: () => string;
  /**
   * The registry's `latest` version, looked up before this tick (the tick itself
   * is synchronous), or null when unknown — the lookup failed or was not made.
   *
   * When it equals the current version the install is skipped. Reinstalling the
   * same version is not a no-op: `npm install -g botmux@latest` rewrites every
   * file of the install ("changed 170 packages"), including the compiled binary
   * the running daemon was started from. The daemon keeps its old image while
   * `after === before` means no restart, and workers forked afterwards from the
   * rewritten file exit before ready (`An unknown error occurred (Unexpected)`).
   * null keeps the previous behaviour (install, then compare versions).
   */
  latestVersion?: () => string | null;
  writeIntent: (intent: RestartIntent) => void;
  /** Spawn a detached `botmux restart` (this process is then killed by the supervisor). */
  triggerRestart: (verifiedExecutable?: string) => void;
  log?: (msg: string) => void;
}

/**
 * One maintenance tick. The schedule is driven solely by auto-update's time
 * (once/day). At that time: install the latest version (download only), and
 * — only if a newer version was actually installed AND the auto-restart toggle
 * is on — restart to apply it. A busy session anywhere skips the whole run to
 * the next day; auto-restart off ⇒ install only (applied on the next restart).
 * Pure orchestration over injected deps.
 */
/** Would `runMaintenanceTick` run the update right now? Read-only (marks nothing). */
export function autoUpdateDueNow(deps: Pick<MaintenanceDeps, 'readConfig' | 'readState' | 'now'>): boolean {
  const cfg = deps.readConfig();
  if (!cfg?.autoUpdate?.enabled) return false;
  return evaluateDue(cfg.autoUpdate, deps.readState().autoUpdate?.lastDate, deps.now()).decision === 'due';
}

function normalizePendingRestart(raw: unknown): PendingRestartState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.oldVersion !== 'string' || !r.oldVersion.trim()) return undefined;
  if (typeof r.newVersion !== 'string' || !r.newVersion.trim()) return undefined;
  if (typeof r.installedAt !== 'string' || !r.installedAt.trim()) return undefined;
  const deferredCount = typeof r.deferredCount === 'number'
    && Number.isFinite(r.deferredCount)
    && r.deferredCount >= 0
    ? Math.floor(r.deferredCount)
    : 0;
  const lastDeferredAt = typeof r.lastDeferredAt === 'string' && r.lastDeferredAt.trim()
    ? r.lastDeferredAt
    : r.installedAt;
  const normalized: PendingRestartState = {
    oldVersion: r.oldVersion,
    newVersion: r.newVersion,
    installedAt: r.installedAt,
    deferredCount,
    lastDeferredAt,
  };
  if (typeof r.lastDeferredLogAt === 'string' && r.lastDeferredLogAt.trim()) {
    normalized.lastDeferredLogAt = r.lastDeferredLogAt;
  }
  return normalized;
}

function isPendingRestartSatisfied(running: string, pending: PendingRestartState): boolean {
  if (!running) return false;
  if (running === pending.newVersion) return true;
  // Still executing the pre-update version (covers channel switches such as
  // canary → older stable where oldVersion > newVersion in semver order).
  if (running === pending.oldVersion) return false;
  if (parseVersion(running) && parseVersion(pending.newVersion)) {
    return compareVersions(running, pending.newVersion) >= 0;
  }
  return false;
}

function shouldLogPendingDeferral(pending: PendingRestartState, nowMs: number): boolean {
  if (!pending.lastDeferredLogAt) return true;
  const lastLogMs = Date.parse(pending.lastDeferredLogAt);
  if (!Number.isFinite(lastLogMs)) return true;
  return nowMs - lastLogMs >= PENDING_RESTART_LOG_INTERVAL_MS;
}

function deferPendingRestartForBusy(
  deps: MaintenanceDeps,
  state: MaintenanceState,
  pending: PendingRestartState,
  log: (msg: string) => void,
): void {
  const nowMs = deps.now();
  const nowIso = new Date(nowMs).toISOString();
  pending.deferredCount += 1;
  pending.lastDeferredAt = nowIso;
  if (shouldLogPendingDeferral(pending, nowMs)) {
    pending.lastDeferredLogAt = nowIso;
    log(
      `auto-update: pending restart ${pending.oldVersion} → ${pending.newVersion} still deferred `
      + `(session busy, deferred ${pending.deferredCount} times)`,
    );
  }
  state.pendingRestart = pending;
  deps.writeState(state);
}

type PendingFlushOutcome = 'restart' | 'busy' | 'retry' | 'clear' | 'auto-restart-disabled' | 'cancelled';

async function flushPendingRestart(
  deps: MaintenanceDeps,
  state: MaintenanceState,
  pending: PendingRestartState,
  log: (msg: string) => void,
): Promise<void> {
  let outcome: PendingFlushOutcome | 'error';
  let targetVersion = '';
  let restartError: unknown;
  try {
    outcome = await deps.withPendingRestartLock(async (): Promise<PendingFlushOutcome> => {
      if (deps.shouldContinue && !deps.shouldContinue()) return 'cancelled';
      const target = await deps.readRestartTargetVersion(pending);
      // The executable probe may wait up to its timeout. Stopping the maintenance
      // loop or a turn that became busy in that window must cancel this handoff.
      if (deps.shouldContinue && !deps.shouldContinue()) return 'cancelled';
      // The tick's initial config may be stale after a long executable probe.
      // Production readConfig bypasses the global 2s TTL for this re-read.
      const currentCfg = deps.readConfig();
      if (!currentCfg?.autoUpdate?.enabled) return 'cancelled';
      if (!currentCfg.autoRestart?.enabled) return 'auto-restart-disabled';
      if (deps.anyBusy()) return 'busy';
      targetVersion = target.version;
      if (!targetVersion || !parseVersion(targetVersion)) return 'retry';
      if (!isPendingRestartSatisfied(targetVersion, pending)) return 'clear';
      deps.writeIntent({
        kind: 'update',
        oldVersion: pending.oldVersion,
        // An out-of-band upgrade may have moved the target past the version
        // recorded by the original install; report what will actually boot.
        newVersion: targetVersion,
        at: new Date(deps.now()).toISOString(),
      });
      // Reuse the exact executable that was just probed. For the manifest-only
      // Node fallback this is undefined and the ordinary invocation is retained.
      deps.triggerRestart(target.executable);
      return 'restart';
    });
  } catch (e) {
    outcome = 'error';
    restartError = e;
  }

  if (outcome === 'cancelled') return;
  if (outcome === 'busy') {
    deferPendingRestartForBusy(deps, state, pending, log);
    return;
  }
  if (outcome === 'retry') {
    // An inconclusive probe is transient by default: never restart onto an
    // unknown target, but retain the record so a later tick can retry.
    const nowMs = deps.now();
    if (shouldLogPendingDeferral(pending, nowMs)) {
      pending.lastDeferredLogAt = new Date(nowMs).toISOString();
      state.pendingRestart = pending;
      deps.writeState(state);
      log(`auto-update: cannot verify restart target for ${pending.oldVersion} → ${pending.newVersion}; will retry`);
    }
    return;
  }
  if (outcome === 'auto-restart-disabled') {
    delete state.pendingRestart;
    deps.writeState(state);
    log(`auto-update: cleared pending restart to ${pending.newVersion} (auto-restart disabled)`);
    return;
  }
  if (outcome === 'clear') {
    // A confirmed rollback/replacement cancels the old install generation.
    // running===oldVersion alone is ambiguous after an external rollback; the
    // actual target probe distinguishes it from the normal old-process case.
    delete state.pendingRestart;
    deps.writeState(state);
    log(`auto-update: cleared pending restart to ${pending.newVersion} (installed target is now ${targetVersion})`);
    return;
  }
  if (outcome === 'error') {
    log(`auto-update: pending restart to ${targetVersion || pending.newVersion} failed: ${restartError instanceof Error ? restartError.message : restartError}`);
    return;
  }
  delete state.pendingRestart;
  deps.writeState(state);
  log(`auto-update: fleet idle, restarting to apply ${pending.oldVersion} → ${targetVersion}`);
}

export function runMaintenanceTick(deps: MaintenanceDeps): void | Promise<void> {
  const cfg = deps.readConfig();
  if (!cfg?.autoUpdate?.enabled) return; // auto-restart has no schedule of its own

  const now = deps.now();
  const state = deps.readState();
  const log = deps.log ?? (() => {});

  // Prioritize any restart deferred by a previous post-install busy gate, even
  // when today's auto-update schedule is already marked handled.
  const pending = normalizePendingRestart(state.pendingRestart);
  if (state.pendingRestart && !pending) {
    delete state.pendingRestart;
    deps.writeState(state);
  }
  if (pending) {
    const running = deps.runningVersion ? deps.runningVersion() : deps.currentVersion();
    if (isPendingRestartSatisfied(running, pending)) {
      delete state.pendingRestart;
      deps.writeState(state);
      log(`auto-update: cleared stale pending restart (already running ${running}, pending was ${pending.newVersion})`);
    } else if (!cfg.autoRestart?.enabled) {
      delete state.pendingRestart;
      deps.writeState(state);
      log(`auto-update: cleared pending restart to ${pending.newVersion} (auto-restart disabled)`);
    } else if (deps.isLocalDev()) {
      delete state.pendingRestart;
      deps.writeState(state);
      log('auto-update: cleared pending restart on local-dev install');
    } else if (deps.anyBusy()) {
      deferPendingRestartForBusy(deps, state, pending, log);
      return;
    } else {
      return flushPendingRestart(deps, state, pending, log);
    }
  }

  const upd = evaluateDue(cfg.autoUpdate, state.autoUpdate?.lastDate, now);
  if ((upd.decision === 'due' || upd.decision === 'missed') && upd.markDate) {
    state.autoUpdate = { lastDate: upd.markDate };
    deps.writeState(state);
  }
  if (upd.decision !== 'due') return;

  if (deps.isLocalDev()) {
    log('auto-update skipped: local-dev install (global package install only)');
    return;
  }
  if (deps.anyBusy()) {
    log('auto-update skipped: a session is busy — slipping to next day');
    return;
  }

  let before = '';
  let after = '';
  let skipped = false;
  let restartFailed = false;
  let deferred = false;
  let deferredAtIso = '';
  try {
    deps.withUpdateLock(() => {
      before = deps.currentVersion();
      if (deps.latestVersion?.() === before) {
        skipped = true;
        return;
      }
      deps.runUpdate();
      // Both strategies report what they installed: a compiled binary's baked
      // version shadows the disk on BOTH paths (see MaintenanceDeps.installedVersion).
      const reported = deps.installedVersion?.() ?? '';
      after = reported || deps.currentVersion();
      if (after !== before && cfg.autoRestart?.enabled) {
        const postUpdateIso = new Date(deps.now()).toISOString();
        // Second busy gate (TOCTOU guard): runUpdate() may take minutes, during
        // which a new session turn can start. Defer the restart instead of
        // killing an active turn, and flush on the next idle tick.
        if (deps.anyBusy()) {
          deferred = true;
          deferredAtIso = postUpdateIso;
          return;
        }
        deps.writeIntent({ kind: 'update', oldVersion: before, newVersion: after, at: postUpdateIso });
        try {
          deps.triggerRestart();
        } catch (e) {
          // Update succeeded but the restart handoff failed (e.g. lease taken
          // by a concurrent manual restart, or the detached driver did not
          // start). The new version is already on disk — log it clearly so it
          // isn't mistaken for a full update failure, and don't rethrow: the
          // next tick sees after===before and would otherwise never retry.
          restartFailed = true;
          log(`auto-update: installed ${after} but restart failed: ${e instanceof Error ? e.message : e}`);
        }
      }
    });
  } catch (e) {
    log(`auto-update failed: ${e instanceof Error ? e.message : e}`);
    return;
  }
  if (skipped) {
    log(`auto-update: already on the latest version (${before}), install skipped`);
    return;
  }
  if (after === before) {
    log('auto-update: already on the latest version');
    return;
  }

  // A newer version was installed.
  if (!cfg.autoRestart?.enabled) {
    log(`auto-update: installed ${after} (was ${before}); auto-restart off — applies on next restart`);
  } else if (deferred) {
    state.pendingRestart = {
      oldVersion: before,
      newVersion: after,
      installedAt: deferredAtIso,
      deferredCount: 1,
      lastDeferredAt: deferredAtIso,
      lastDeferredLogAt: deferredAtIso,
    };
    deps.writeState(state);
    log(`auto-update: installed ${after} (was ${before}), but a session became busy — deferring restart until idle`);
  } else if (!restartFailed) {
    if (state.pendingRestart) {
      delete state.pendingRestart;
      deps.writeState(state);
    }
    log(`auto-update: ${before} → ${after}, restarting to apply`);
  }
}

// ---- maintenance-state store (dir-injected for tests) ----

const STATE_FILE = 'maintenance-state.json';

export function maintenanceStatePathIn(dir: string): string {
  return join(dir, STATE_FILE);
}

export function readMaintenanceStateTo(dir: string): MaintenanceState {
  const path = maintenanceStatePathIn(dir);
  if (!existsSync(path)) return {};
  try {
    const v = JSON.parse(readFileSync(path, 'utf-8'));
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const raw = v as Record<string, unknown>;
    const state: MaintenanceState = {};
    if (raw.autoUpdate && typeof raw.autoUpdate === 'object' && !Array.isArray(raw.autoUpdate)) {
      const lastDate = (raw.autoUpdate as Record<string, unknown>).lastDate;
      if (typeof lastDate === 'string') {
        state.autoUpdate = { lastDate };
      }
    }
    const pendingRestart = normalizePendingRestart(raw.pendingRestart);
    if (pendingRestart) {
      state.pendingRestart = pendingRestart;
    }
    return state;
  } catch {
    return {};
  }
}

export function writeMaintenanceStateTo(dir: string, s: MaintenanceState): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = maintenanceStatePathIn(dir);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n');
  renameSync(tmp, path);
}

// ---- production wiring ----

/** How often to evaluate the schedule. Sub-minute so an HH:MM target fires
 *  within the same minute it's reached. */
export const MAINTENANCE_TICK_MS = 60_000;

/** Where the auto-restart driver's stdout/stderr is captured, so a failed
 *  restart-to-apply is diagnosable (previously stdio was 'ignore'). */
export function maintenanceRestartLogPath(): string {
  return join(homedir(), '.botmux', 'logs', 'maintenance-restart.log');
}

/**
 * Stable cwd (HOME) for spawns that must not inherit a possibly-deleted cwd.
 * A global package update replaces the botmux package dir, so any process whose cwd
 * points there (notably the dashboard, started by pm2 with `cwd: PKG_ROOT`) is
 * left holding a deleted directory. Both the package-manager child and the
 * detached restart driver spawned afterwards would then die at startup reading
 * cwd (`uv_cwd`/ENOENT). Pinning them to HOME sidesteps that entirely.
 */
export function globalInstallUpdateCwd(): string {
  return homedir();
}

/** Run the ownership-aware update synchronously. */
export function installLatestBotmuxSync(plan: GlobalInstallPlan = resolveGlobalInstallPlan()): void {
  const result = spawnSync(plan.command, plan.args, {
    cwd: globalInstallUpdateCwd(),
    env: { ...redactChildEnv(process.env), ...plan.env },
    stdio: 'inherit',
    shell: process.platform === 'win32', // resolve npm.cmd / pnpm.cmd / bun.exe
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${plan.manager} install exited with ${result.status ?? result.signal ?? 'unknown status'}`);
  }
}

/**
 * Cross-process lock target that serializes global botmux updates
 * between the scheduled auto-update (this daemon process) and a
 * dashboard-triggered manual update (the separate `botmux-dashboard` process),
 * so the two never write the active global install concurrently. Both sides acquire
 * `withFileLock(Sync)` on this path.
 */
export function globalInstallUpdateLockTarget(): string {
  return globalInstallUpdateLockTargetIn(config.session.dataDir);
}

/**
 * Build the command to launch `botmux restart` for applying an auto-update.
 *
 * The restart driver must NOT remain a descendant of the daemon it's about to
 * tear down: `botmux restart` deletes botmux-0 (the very daemon that spawned
 * this), and when PM2 kills botmux-0 a child in its process tree gets
 * interrupted — so the restart aborts after deleting botmux-0 and never
 * restarts the rest (the 2026-06-11 incident). `setsid` starts it in a brand
 * new session, reparented to init, immune to botmux-0's teardown. Without
 * setsid we fall back to a plain spawn (still detached by the caller).
 *
 * ⚠️ COMPILED BINARY: there is no `cli.js` to pass. Under Node the shape is
 * `node <dist/cli.js> restart`, where argv[2] is `restart`. A single-file
 * executable IS the CLI, so the same shape becomes `<binary> <cli.js path>
 * restart` — and argv[2] is then the PATH, not `restart`. MEASURED on the real
 * v3.18.4 binary: it printed the help banner and **exited 0**, i.e. a restart
 * that silently never happened while reporting success. So in standalone mode the
 * entry argument is dropped entirely and the binary is invoked as
 * `<binary> restart`.
 *
 * ⚠️ THE LAUNCHER SHIM IS THE SAME CASE. `selfDispatching` is not a synonym for
 * "compiled": `~/.botmux/bin/botmux` forwards `"$@"` to whatever form is installed,
 * so it too takes the subcommand as its FIRST argument. Handing it a cli.js path
 * reproduces the identical argv shift — help banner, exit 0, no restart — which is
 * why the Node branch of {@link resolveStandaloneRestartExecutable} must pair its
 * launcher target with `selfDispatching: true`.
 */
export function buildRestartLauncher(
  node: string,
  cliEntry: string,
  hasSetsid: boolean,
  selfDispatching = false,
): { cmd: string; args: string[] } {
  // Anything that dispatches its own subcommands (a compiled binary, or the
  // launcher shim that forwards "$@") must NOT be handed a cli.js path: it would
  // shift `restart` to argv[3] where nothing reads it.
  const entryArgs = selfDispatching ? ['restart'] : [cliEntry, 'restart'];
  if (hasSetsid) return { cmd: 'setsid', args: [node, ...entryArgs] };
  return { cmd: node, args: entryArgs };
}

export function detachedRestartEnv(
  inheritedEnv: NodeJS.ProcessEnv = process.env,
  envFileRead: FleetDaemonEnvFileRead = readFleetDaemonEnvFile(),
): NodeJS.ProcessEnv {
  const env = { ...inheritedEnv };
  // Defense in depth for dashboard/daemon processes resurrected from a stale
  // managed-runtime snapshot. `botmux restart` checks workflow mode before
  // constructing the fresh fleet environment, so it
  // must not inherit node-worker identity even if a host boot scrub regresses.
  scrubWorkflowWorkerEnv(env);
  // The dashboard process legitimately holds the Feishu H5 credential family
  // (index-dashboard.ts dotenv-loads it from ~/.botmux/.env — deliberately NOT
  // included in the shared fleet env, see DAEMON_ENV_KEYS), so a detached restart
  // it spawns would inherit the APP_SECRET. The restart driver has no consumer
  // for any of it and must not carry it toward the fleet; the fresh dashboard reloads
  // the family from .env itself. This is credential hygiene, separate from the
  // non-secret lifecycle snapshot retained below.
  stripDashboardH5Env(env);
  stripPeerForwardEnv(env);
  // Resolve the persisted lifecycle snapshot before the cross-version handoff.
  // Old receivers only understand ordinary env keys. New receivers authenticate
  // this same allowlisted snapshot by successfully binding the restart lease.
  const snapshot = resolveFleetDaemonEnv(inheritedEnv, envFileRead, {
    refreshPersistedEnv: true,
    readFailureFallback: captureDetachedRestartEnvFallback(inheritedEnv),
  });
  for (const key of DAEMON_ENV_KEYS) env[key] = snapshot[key];
  // A lease-authenticated new receiver captures this allowlisted outer snapshot
  // before deleting it. A legacy receiver uses the same keys directly. Do not
  // send newer one-shot fields: an old supervisor would persist unknown fields
  // into its long-lived children. Scrub stale copies inherited from an older
  // intermediate fleet instead.
  scrubDetachedRestartEnvRefresh(env);
  return env;
}

export interface RestartDriverContext {
  refreshPersistedEnv: boolean;
  readFailureFallback?: RestartEnvFallback;
}

/**
 * Validate a detached restart handoff before granting refresh semantics. Old
 * senders may know no marker or payload, so a successfully bound lease is the
 * stable cross-version identity signal. The allowlisted outer snapshot is the
 * fallback understood by both old and new receivers.
 */
export function prepareRestartDriverContext(
  env: NodeJS.ProcessEnv = process.env,
  pid = process.pid,
  nowMs = Date.now(),
): RestartDriverContext {
  const restartLeaseId = env.BOTMUX_RESTART_LEASE_ID;
  const restartLeaseDir = env.BOTMUX_RESTART_LEASE_DIR;
  const outerFallback = captureDetachedRestartEnvFallback(env);
  scrubDetachedRestartEnvRefresh(env);
  delete env.BOTMUX_RESTART_LEASE_ID;
  delete env.BOTMUX_RESTART_LEASE_DIR;

  let leaseBound = false;
  if (restartLeaseDir && !restartLeaseId) {
    throw new Error('restart driver lease id is missing');
  }
  if (restartLeaseId) {
    if (!restartLeaseDir) throw new Error('restart driver lease directory is missing');
    withFileLockSync(globalInstallUpdateLockTargetIn(restartLeaseDir), () => {
      leaseBound = bindRestartLeaseTo(restartLeaseDir, restartLeaseId, pid, nowMs);
    });
    if (!leaseBound) throw new Error('failed to bind restart driver lease');
  }

  if (leaseBound) {
    for (const key of DAEMON_ENV_KEYS) {
      // Companion start/restart flags are one-shot authority for the target
      // dashboard and must survive the lease handoff; unlike ordinary fleet
      // settings they cannot be recovered from a stale persisted snapshot.
      if ((key === 'BOTMUX_COMPANION_SECRET_FILE' || key === 'BOTMUX_COMPANION_BOT_APP_ID')
        && env[key]?.trim()) continue;
      delete env[key];
    }
    return {
      refreshPersistedEnv: true,
      readFailureFallback: outerFallback,
    };
  }
  const sessionRefresh = Boolean(env.BOTMUX_SESSION_ID?.trim());
  return {
    refreshPersistedEnv: sessionRefresh,
    ...(sessionRefresh ? { readFailureFallback: captureDetachedRestartEnvFallback(env) } : {}),
  };
}

function setsidAvailable(): boolean {
  try {
    execSync('command -v setsid', { stdio: 'ignore', env: redactChildEnv(process.env) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the executable a detached restart should launch.
 *
 * ⚠️ WHY `process.execPath` IS NOT ALWAYS RIGHT FOR A COMPILED BINARY. For the
 * self-replacing (install.sh) shape it is exactly right: the path is stable and we
 * just swapped the bytes underneath it. But for a PACKAGE-MANAGER-owned binary the
 * running path can be VERSIONED — pnpm's virtual store yields
 * `…/.pnpm/botmux-linux-x64@<old version>/node_modules/botmux-linux-x64/botmux`.
 * After the update, npm/pnpm's postinstall has re-pointed the stable launcher at
 * the NEW subpackage, while this process's `execPath` still names the OLD one. So
 * restarting from `execPath` either fails with ENOENT (the old store entry was
 * pruned) or silently starts the OLD binary — an update that reports success and
 * does not take effect.
 *
 * The stable launcher (`~/.botmux/bin/botmux`) is what both installers maintain and
 * re-point, so it is the correct target after a package-manager update. Fall back
 * to `execPath` when it is missing (nothing else to go on) — that is the
 * pre-existing behaviour.
 *
 * ⚠️⚠️ AND `execPath` IS NOT RIGHT FOR A **NODE** PROCESS EITHER, WHEN THE UPDATE
 * IT JUST INSTALLED CHANGED THE RUNTIME FORM. This branch used to be an
 * unconditional `if (!standalone) return execPath`, i.e. `node <root>/dist/cli.js
 * restart`. Since 3.18.0 the npm package ships the CLI as a platform-subpackage
 * BINARY: `bin` is gone, native terminal addons left `dependencies`, and postinstall points the
 * launcher at the binary — but `dist/` is still published and still statically
 * imports native addons (MEASURED on an older published tarball: 4 import chains
 * from `dist/cli.js`, 5 from `dist/worker.js`). So after a Node-form daemon
 * auto-updates itself across that boundary, the very next thing it does is spawn
 * `node <root>/dist/cli.js restart` — and npm has just PRUNED those addons from that
 * tree (MEASURED, 3.17.0 → 3.18.6: "removed 2 packages"). The driver dies on
 * `ERR_MODULE_NOT_FOUND` and the fleet never comes back, having reported
 * "restarting to apply".
 *
 * The launcher is the right target in exactly the same way and for the same
 * reason as the npm-binary case: it is the one path the installer re-points to
 * whatever form is now correct. Prefer it whenever it exists, and keep `execPath`
 * as the fallback so a host without a launcher behaves as before.
 *
 * Pure over its inputs so every branch is testable without a compiled binary.
 */
export function resolveStandaloneRestartExecutable(
  standalone: boolean,
  execPath: string,
  shape: BinaryInstallShape,
  launcherPath: string,
  launcherExists: boolean,
  /** A local-dev checkout runs its own tree and must keep using `execPath`: the
   *  launcher may point at an entirely different checkout, and `cmdUpgradeLocalDev`
   *  deliberately restarts the tree it just built. */
  localDev = false,
): string {
  if (!standalone) {
    // Node form: the launcher tracks the installed form across an update that
    // replaced Node-with-dist by a compiled binary. Not for a dev checkout.
    if (!localDev && launcherExists) return launcherPath;
    return execPath;
  }
  // We own this exact path and just replaced its contents — re-exec it.
  if (shape === 'curl-binary') return execPath;
  if (shape === 'npm-binary' && launcherExists) return launcherPath;
  return execPath;
}

/**
 * The complete restart target: WHICH executable, and whether that executable
 * dispatches its own subcommands (so it must NOT be handed a `cli.js` path).
 *
 * These two decisions are returned together on purpose. They are one invariant —
 * "the launcher shim and the compiled binary both take the subcommand as their
 * first argument" — and computing them at separate call sites is precisely how
 * they drift: picking the launcher as the target while still passing the Node
 * shape re-creates the argv shift that makes a restart print the help banner and
 * exit 0. Pure over its inputs, so the PAIRING is unit-testable rather than only
 * each half.
 */
export function resolveRestartInvocation(
  standalone: boolean,
  execPath: string,
  shape: BinaryInstallShape,
  launcherPath: string,
  launcherExists: boolean,
  localDev = false,
  updatedBinary?: string,
): { executable: string; selfDispatching: boolean } {
  if (updatedBinary) return { executable: updatedBinary, selfDispatching: true };
  const executable = resolveStandaloneRestartExecutable(
    standalone, execPath, shape, launcherPath, launcherExists, localDev,
  );
  // The compiled binary IS the CLI; the launcher shim `exec`s it with "$@".
  return { executable, selfDispatching: standalone || executable === launcherPath };
}

/**
 * Execute the on-disk restart candidate and return its reported version, or ''
 * when it cannot be executed or does not produce output. Unlike botmuxVersionAt,
 * this observes replacement bytes rather than the running process's baked value.
 */
export function probeBinaryRestartTargetVersion(target: string): string {
  const result = spawnSync(target, ['--version'], {
    encoding: 'utf-8',
    timeout: 30_000,
    env: { ...redactChildEnv(process.env), BOTMUX_INSTALL_PROBE: '1' },
  });
  return result.error || result.status !== 0 ? '' : result.stdout.trim();
}

/** Async counterpart for the primary daemon: never block its event loop on a child. */
export function probeBinaryRestartTargetVersionAsync(target: string): Promise<string> {
  return new Promise(resolve => {
    execFile(target, ['--version'], {
      encoding: 'utf-8',
      timeout: 30_000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      env: { ...redactChildEnv(process.env), BOTMUX_INSTALL_PROBE: '1' },
    }, (error, stdout) => {
      resolve(error ? '' : stdout.trim());
    });
  });
}

/**
 * Strict package-manifest read for pending restart validation. diskVersionAt's
 * historical '0.0.0' means missing/corrupt/unreadable, not a confirmed rollback.
 */
export async function readPackageRestartTargetVersion(packageRoot: string): Promise<string> {
  try {
    const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf-8'));
    if (!pkg || typeof pkg.version !== 'string') return '';
    const version = pkg.version.trim();
    return version && version !== '0.0.0' ? version : '';
  } catch {
    return '';
  }
}

/**
 * Probe exactly what the restart invocation will execute. A launcher is itself
 * the target (for both Node and compiled installs); only the no-launcher Node
 * fallback uses the package manifest. The verified executable is returned so the
 * restart handoff can reuse it instead of resolving a different target later.
 */
export async function probeRestartTargetVersion(input: {
  standalone: boolean;
  execPath: string;
  shape: BinaryInstallShape;
  launcherPath: string;
  launcherExists: boolean;
  localDev: boolean;
  packageRoot: string;
}): Promise<RestartTargetProbe> {
  const invocation = resolveRestartInvocation(
    input.standalone,
    input.execPath,
    input.shape,
    input.launcherPath,
    input.launcherExists,
    input.localDev,
  );
  if (invocation.selfDispatching) {
    return {
      version: await probeBinaryRestartTargetVersionAsync(invocation.executable),
      executable: invocation.executable,
    };
  }
  return { version: await readPackageRestartTargetVersion(input.packageRoot) };
}

/**
 * 校验待重启目标仍是可用的官方二进制，返回它实际报告的版本。精确匹配是安装后的
 * 常态；若重启前被带外升级（如手动跑了更新的 install.sh），接受不低于预期的版
 * 本并交调用方刷新 pending；更旧、无法执行或不报告合法 semver 版本一律拒绝。
 */
export function verifyBinaryRestartTarget(update: { target: string; version: string }): string {
  const actual = probeBinaryRestartTargetVersion(update.target);
  if (actual && compareVersions(actual, update.version) >= 0) return actual;
  throw new Error(`待重启的二进制未通过版本校验：${update.target}（预期不低于 ${update.version}，实际 ${actual || '无法执行'}）`);
}

/**
 * Spawn a detached `botmux restart`, immune to this process's own teardown
 * (setsid → a new session reparented to init, so PM2 killing the current
 * process doesn't interrupt the restart driver). Output is appended to the
 * maintenance-restart log so a failed restart stays diagnosable. Shared by the
 * maintenance timer (auto-update) and the dashboard's manual update/restart.
 *
 * @param reason short tag written to the log (e.g. 'auto-update', 'dashboard').
 */
export function spawnDetachedRestart(
  reason: string,
  activePackageRoot?: string,
  restartLeaseId?: string,
  updatedBinary?: string,
): ReturnType<typeof spawn> {
  const logFile = maintenanceRestartLogPath();
  let fd: number | undefined;
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    fd = openSync(logFile, 'a');
    writeSync(fd, `\n[${new Date().toISOString()}] ${reason}: launching restart\n`);
  } catch {
    fd = undefined; // fall back to discarding output rather than failing the restart
  }
  // A compiled binary has no cli.js on disk: `botmuxCliEntryAt` would hand back a
  // path that does not exist (measured: "/dist/cli.js"), and passing it shifts the
  // subcommand out of argv[2]. buildRestartLauncher drops it in that mode; we
  // still compute it for the Node path, which is unchanged.
  const standalone = isStandaloneBinary();
  const cliEntry = activePackageRoot ? botmuxCliEntryAt(activePackageRoot) : botmuxCliEntry();
  // A package-manager-owned binary's own path can be versioned (pnpm store); after
  // the update the stable launcher points at the new one while execPath does not.
  // The Node form needs it too, for the 3.18 Node→binary transition (see below).
  const launcher = globalWrapperPath();
  // Target and calling convention resolved TOGETHER — see resolveRestartInvocation.
  const { executable, selfDispatching } = resolveRestartInvocation(
    standalone,
    process.execPath,
    standalone ? currentBinaryInstallShape() : 'unknown',
    launcher,
    existsSync(launcher),
    isLocalDevInstall(),
    updatedBinary,
  );
  const { cmd, args } = buildRestartLauncher(executable, cliEntry, setsidAvailable(), selfDispatching);
  const child = spawn(cmd, args, {
    detached: true,
    stdio: fd !== undefined ? ['ignore', fd, fd] : 'ignore',
    env: {
      ...detachedRestartEnv(process.env),
      ...(restartLeaseId ? {
        BOTMUX_RESTART_LEASE_ID: restartLeaseId,
        BOTMUX_RESTART_LEASE_DIR: config.session.dataDir,
      } : {}),
    },
    // Run from HOME, not the caller's cwd: the dashboard (cwd: PKG_ROOT) triggers
    // this right after a global update replaced that dir, so inheriting it
    // would start the restart driver in a deleted directory. See globalInstallUpdateCwd.
    cwd: globalInstallUpdateCwd(),
  });
  // A detached child's 'error' (e.g. spawn ENOENT) would otherwise throw
  // unhandled and crash this process — log it instead.
  child.on('error', (e) => logger.error(`[maintenance] restart launch failed: ${e instanceof Error ? e.message : e}`));
  child.unref();
  if (fd !== undefined) {
    try { closeSync(fd); } catch { /* the detached child holds its own dup */ }
  }
  return child;
}

/**
 * Perform a binary self-replace in a CHILD process and block until it finishes.
 *
 * WHY A CHILD AND NOT AN `await` HERE: the immediate install path deliberately
 * remains synchronous and runs inside `withFileLockSync`, so it cannot await the
 * download. Re-execing this
 * same binary with a hidden `__self-update` subcommand keeps the lock semantics
 * byte-identical to the package-manager branch (spawn one child, wait, throw on a
 * non-zero exit), preserving the npm path's existing synchronous locking shape.
 *
 * Returns the version that was installed (printed by the child on its last line),
 * or '' when the child reported success without a parseable version.
 */
export function runSelfReplaceBlocking(version = 'latest'): string {
  const result = spawnSync(process.execPath, ['__self-update', version], {
    cwd: globalInstallUpdateCwd(),
    env: redactChildEnv(process.env),
    encoding: 'utf-8',
    // The download is ~100MB+ over a possibly proxied link; the package-manager
    // branch has no timeout either (npm's own) so match that and let the outer
    // schedule slip a day rather than killing a partial swap.
    maxBuffer: 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split('\n').slice(-3).join('; ');
    throw new Error(`self-update exited with ${result.status ?? result.signal ?? 'unknown status'}${detail ? `: ${detail}` : ''}`);
  }
  // The child is captured, so forward its outcome/source for scheduled updates.
  for (const line of `${result.stdout || ''}\n${result.stderr || ''}`.split('\n')) {
    if (line.startsWith('__self-update:')) logger.info(`[maintenance] ${line}`);
  }
  const m = /BOTMUX_SELF_UPDATE_VERSION=(\S+)/.exec(result.stdout || '');
  return m?.[1] ?? '';
}

function productionDeps(latestVersion: () => string | null = () => null): MaintenanceDeps {
  // Capture the version this daemon booted with. Unlike currentVersion() (which
  // reads package.json on disk under Node and flips immediately after runUpdate),
  // bootedVersion stays fixed until an actual restart brings up the new code.
  const bootedVersion = botmuxVersion();
  // Kept after a successful resolve so post-pnpm-update version/restart lookups
  // use the stable global node_modules/botmux symlink, not the removed
  // .pnpm/botmux@old runtime realpath.
  let installPlan: GlobalInstallPlan | undefined;
  // What runUpdate installed, for both strategies (see MaintenanceDeps.installedVersion).
  let installedTo = '';
  let probeInFlight: { key: string; promise: Promise<RestartTargetProbe> } | undefined;
  let probeKey = '';
  let probeFailures = 0;
  let probeRetryAt = 0;
  return {
    now: () => Date.now(),
    readConfig: () => readGlobalConfig({ fresh: true }).maintenance,
    readState: () => readMaintenanceStateTo(config.session.dataDir),
    writeState: (s) => writeMaintenanceStateTo(config.session.dataDir, s),
    anyBusy: () => anyDaemonBusy(),
    isLocalDev: () => isLocalDevInstall(),
    withUpdateLock: (fn) => withFileLockSync(globalInstallUpdateLockTarget(), () => {
      if (hasActiveRestartLease()) throw new Error('restart already pending');
      fn();
    }, { maxWaitMs: 500 }),
    withPendingRestartLock: (fn) => withFileLock(globalInstallUpdateLockTarget(), async () => {
      if (hasActiveRestartLease()) throw new Error('restart already pending');
      return await fn();
    }, { maxWaitMs: 500 }),
    runningVersion: () => bootedVersion,
    readRestartTargetVersion: (pending) => {
      const key = `${pending.oldVersion}\0${pending.newVersion}`;
      if (probeInFlight) {
        return probeInFlight.key === key ? probeInFlight.promise : Promise.resolve({ version: '' });
      }
      if (probeKey !== key) {
        probeKey = key;
        probeFailures = 0;
        probeRetryAt = 0;
      }
      if (Date.now() < probeRetryAt) return Promise.resolve({ version: '' });

      const promise = (async (): Promise<RestartTargetProbe> => {
        const noteFailure = () => {
          probeFailures += 1;
          const exponent = Math.min(probeFailures - 1, 4);
          probeRetryAt = Date.now() + Math.min(
            PENDING_RESTART_LOG_INTERVAL_MS,
            MAINTENANCE_TICK_MS * 2 ** exponent,
          );
        };
        try {
          const standalone = isStandaloneBinary();
          const launcher = globalWrapperPath();
          const result = await probeRestartTargetVersion({
            standalone,
            execPath: process.execPath,
            shape: standalone ? currentBinaryInstallShape() : 'unknown',
            launcherPath: launcher,
            launcherExists: existsSync(launcher),
            localDev: isLocalDevInstall(),
            packageRoot: installPlan?.activePackageRoot ?? botmuxInstallRoot(),
          });
          if (parseVersion(result.version)) {
            probeFailures = 0;
            probeRetryAt = 0;
          } else {
            noteFailure();
          }
          return result;
        } catch {
          noteFailure();
          return { version: '' };
        } finally {
          probeInFlight = undefined;
        }
      })();
      probeInFlight = { key, promise };
      return promise;
    },
    currentVersion: () => installPlan
      ? botmuxVersionAt(installPlan.activePackageRoot)
      : botmuxVersion(),
    runUpdate: () => {
      installedTo = '';
      const strategy = currentUpdateStrategy(botmuxInstallRoot());
      if (strategy.kind === 'unsupported' || strategy.kind === 'install-release') {
        throw new UnsupportedGlobalInstallError('unknown', process.execPath);
      }
      if (strategy.kind === 'self-replace') {
        // The immediate install path deliberately remains synchronous and holds
        // a cross-process lock, so run the async download to completion here rather
        // `runSelfReplaceBlocking` re-execs this binary with a hidden subcommand
        // that performs the swap, which keeps the lock semantics identical to the
        // package-manager branch (one child, awaited, non-zero exit ⇒ throw).
        installedTo = runSelfReplaceBlocking();
        return;
      }
      installPlan ??= resolveGlobalInstallPlan(strategy.packageRoot);
      installLatestBotmuxSync(installPlan);
      // Report what landed on DISK. For a compiled binary installed by a package
      // manager, `currentVersion()` (→ botmuxVersionAt) returns this process's
      // BAKED version and so cannot see the update npm just performed — measured,
      // and it would make the tick log "already on the latest version" and skip the
      // restart. diskVersionAt deliberately ignores the baked value. Under Node the
      // two agree, so this is a no-op there.
      installedTo = diskVersionAt(installPlan.activePackageRoot);
    },
    installedVersion: () => installedTo,
    latestVersion,
    writeIntent: (intent) => writeRestartIntent(intent),
    triggerRestart: (verifiedExecutable) => {
      const leaseId = claimRestartLease();
      if (!leaseId) throw new Error('restart already pending');
      try {
        const child = spawnDetachedRestart(
          'auto-update',
          installPlan?.activePackageRoot,
          leaseId,
          verifiedExecutable,
        );
        if (!child.pid) throw new Error('restart driver did not start');
      } catch (error) {
        clearRestartLease(leaseId);
        throw error;
      }
    },
    log: (msg) => logger.info(`[maintenance] ${msg}`),
  };
}

let timer: NodeJS.Timeout | undefined;
let startupTimer: NodeJS.Timeout | undefined;
let maintenanceGeneration = 0;

/** Start the maintenance loop. Call only on the primary daemon (bot-0). */
export function startMaintenance(): void {
  if (timer || startupTimer) return;
  const generation = ++maintenanceGeneration;
  let latest: string | null = null;
  const deps = productionDeps(() => latest);
  const isCurrentGeneration = () => generation === maintenanceGeneration && timer !== undefined;
  deps.shouldContinue = isCurrentGeneration;
  let tickInFlight = false;
  const tick = async () => {
    if (!isCurrentGeneration() || tickInFlight) return;
    tickInFlight = true;
    try {
      // Only look the registry up on the tick that will actually run the update,
      // and only for a package-manager install: a self-replace already skips an
      // equal version itself, and resolves its target from the public registry
      // first — a lagging mirror here would wrongly skip a real update.
      latest = autoUpdateDueNow(deps) && currentUpdateStrategy(botmuxInstallRoot()).kind === 'package-manager'
        ? await fetchLatestVersion()
        : null;
      if (!isCurrentGeneration()) return;
      await runMaintenanceTick(deps);
    } catch (e) {
      logger.warn(`[maintenance] tick failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      tickInFlight = false;
    }
  };
  // First evaluation shortly after startup, then on a steady cadence. Track the
  // startup timeout too so stop() can cancel it before it becomes an old tick.
  startupTimer = setTimeout(() => {
    startupTimer = undefined;
    void tick();
  }, 10_000);
  startupTimer.unref?.();
  timer = setInterval(tick, MAINTENANCE_TICK_MS);
  timer.unref?.();
  logger.info('[maintenance] timer started (primary daemon)');
}

export function stopMaintenance(): void {
  // Invalidate in-flight work even if a later start creates a new timer.
  maintenanceGeneration += 1;
  if (startupTimer) { clearTimeout(startupTimer); startupTimer = undefined; }
  if (timer) { clearInterval(timer); timer = undefined; }
}
