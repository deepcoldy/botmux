import { REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS } from '../adapters/backend/remote-runner-config.js';

/**
 * Graceful-shutdown budgets are shared with the CLI/fleet supervisor. Keep the
 * ordering monotonic: active-turn drain, optional Remote Runner detach/reattach,
 * final delivery, lineage persistence and worker exit each retain an
 * independent reserve. Shutdown never cancels accepted remote work as a
 * fallback.
 *
 * The default preserves the short local shutdown contract. Deployments whose
 * remote turns or Remote Runner control operations legitimately run longer can
 * widen the complete contract through provider-neutral environment variables;
 * every outer budget is derived below so the daemon cannot silently outlive its
 * supervisor.
 */
export const REMOTE_SHUTDOWN_MODE_ENV = 'BOTMUX_REMOTE_SHUTDOWN_MODE';
export type RemoteShutdownMode = 'drain' | 'handoff';
export const DEFAULT_REMOTE_SHUTDOWN_MODE: RemoteShutdownMode = 'drain';

export function parseRemoteShutdownMode(value: string | undefined): RemoteShutdownMode {
  if (value === undefined) return DEFAULT_REMOTE_SHUTDOWN_MODE;
  if (value === 'drain' || value === 'handoff') return value;
  throw new Error(`${REMOTE_SHUTDOWN_MODE_ENV} must be drain or handoff`);
}

export const REMOTE_SHUTDOWN_MODE = parseRemoteShutdownMode(
  process.env[REMOTE_SHUTDOWN_MODE_ENV],
);

/** Handoff mode: a remote session nobody talked to for this many minutes is
 * retired with its lineage committed and its lease released instead of being
 * handed to the successor, which would relaunch an idle worker and runner.
 * 0 hands off every session. */
export const REMOTE_HANDOFF_IDLE_DETACH_ENV = 'BOTMUX_REMOTE_HANDOFF_IDLE_DETACH_MINUTES';
export const DEFAULT_REMOTE_HANDOFF_IDLE_DETACH_MINUTES = 30;

export function parseRemoteHandoffIdleDetachMs(value: string | undefined): number {
  if (value === undefined) return DEFAULT_REMOTE_HANDOFF_IDLE_DETACH_MINUTES * 60_000;
  if (!/^(0|[1-9]\d*)$/.test(value) || Number(value) > 7 * 24 * 60) {
    throw new Error(`${REMOTE_HANDOFF_IDLE_DETACH_ENV} must be an integer between 0 and 10080`);
  }
  return Number(value) * 60_000;
}

export const REMOTE_HANDOFF_IDLE_DETACH_MS = parseRemoteHandoffIdleDetachMs(
  process.env[REMOTE_HANDOFF_IDLE_DETACH_ENV],
);

export const REMOTE_SHUTDOWN_DRAIN_TIMEOUT_ENV = 'BOTMUX_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS';
export const DEFAULT_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS = 12_000;
export const MIN_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS = 12_000;
export const MAX_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS = 86_400_000;

export function parseRemoteShutdownDrainTimeoutMs(value: string | undefined): number {
  if (value === undefined) return DEFAULT_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`${REMOTE_SHUTDOWN_DRAIN_TIMEOUT_ENV} must be a base-10 positive integer`);
  }
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed)
    || parsed < MIN_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS
    || parsed > MAX_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS
  ) {
    throw new Error(
      `${REMOTE_SHUTDOWN_DRAIN_TIMEOUT_ENV} must be between `
      + `${MIN_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS} and ${MAX_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS}`,
    );
  }
  return parsed;
}

export const REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS = parseRemoteShutdownDrainTimeoutMs(
  process.env[REMOTE_SHUTDOWN_DRAIN_TIMEOUT_ENV],
);

/** Baseline admission restoration for remote backends with no longer provider
 * operation contract. Remote Runner derives a larger per-session value when
 * configured. */
export const REMOTE_ADMISSION_RESTORE_TIMEOUT_MS = 11_000;
/** Optional cap on Remote Runner shutdown detach/reattach control operations.
 * Unset by default so local single-machine deployments retain the short 48s
 * outer shutdown budget; Remote Runner deployments can set this env var to
 * widen both the detach control timeout and the outer supervisor budget. */
export const REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_ENV =
  'BOTMUX_REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS';
export const MIN_REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS = 100;
export const DEFAULT_REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS =
  REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS;

export function parseRemoteRunnerShutdownProviderTimeoutMs(
  value: string | undefined,
): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(
      `${REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_ENV} must be a base-10 positive integer`,
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)
      || parsed < MIN_REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS
      || parsed > REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS) {
    throw new Error(
      `${REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_ENV} must be between `
      + `${MIN_REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS} and `
      + `${REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS}`,
    );
  }
  return parsed;
}

export const REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS =
  parseRemoteRunnerShutdownProviderTimeoutMs(
    process.env[REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_ENV],
  );

/** Daemon-side wait adds a small IPC/result scheduling margin to an explicitly
 * configured provider control timeout; 0 when unconfigured. */
export const REMOTE_RUNNER_SHUTDOWN_OPERATION_TIMEOUT_MS =
  REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS === undefined
    ? 0
    : REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS + 5_000;

/** Bounded acquisition of the bot-wide mutation lease. A timed-out waiter is
 * removed and can never run after shutdown has already been refused. */
export const BOT_TURN_MUTATION_SHUTDOWN_ACQUIRE_TIMEOUT_MS = 1_000;

/** Initial all-owner snapshot and phase-2 batch CAS each use one short lock. */
export const REMOTE_SHUTDOWN_INITIAL_SNAPSHOT_TIMEOUT_MS = 1_000;
export const REMOTE_SHUTDOWN_BATCH_PERSIST_TIMEOUT_MS = 1_000;

/** A provider terminal is not yet user-visible completion: the daemon still
 * has to deliver the final reply to the external IM sink. Keep this as a
 * separate outer-shutdown reserve so a long active turn cannot consume the
 * final-delivery window. The ordinary final pipeline retries at 0s, +5s and
 * +15s, so 20s covers its complete scheduling backoff. */
export const REMOTE_SHUTDOWN_FINAL_OUTPUT_DRAIN_TIMEOUT_MS = 20_000;

/** Scheduling/logging slack inside the supervisor-visible daemon budget. */
export const DAEMON_SHUTDOWN_OVERHEAD_MS = 2_000;
export const DAEMON_WORKER_EXIT_GRACE_MS = 3_000;

/**
 * Bound for settling live CoT thinking bubbles as「中断」on the graceful path.
 *
 * Deliberately NOT a new addend of DAEMON_SHUTDOWN_MAX_MS: this is a sub-budget
 * spent inside the existing remote-drain envelope — the
 * remote-drain phase it borrows from is entered only by remote backends
 * (`shutdownBackendDisposition` → 'remote-drain-detach', i.e. riff/mojo),
 * while pty/tmux sessions take 'detach'/'close' and never spend it. Every
 * caller additionally clamps to the absolute shutdown deadline. Cosmetic work
 * must never be the reason a shutdown misses its deadline.
 */
export const DAEMON_COT_SETTLE_MS = 2_000;
export const PM2_DAEMON_RESTART_DELAY_MS = 3_000;
/** A full restart-delay plus projection jitter. The fleet helper must observe
 * this quiet window after every signalled generation exits. */
export const FLEET_SUCCESSOR_SETTLE_MS = PM2_DAEMON_RESTART_DELAY_MS + 500;
export const DEFAULT_FLEET_DAEMON_EXIT_WAIT_MS = 60_000;
export const FLEET_DAEMON_KILL_SLACK_MS = 1_000;
export const FLEET_DAEMON_EXIT_SLACK_MS = 1_000;

export interface ShutdownBudgets {
  daemonShutdownMaxMs: number;
  fleetDaemonKillTimeoutMs: number;
  fleetDaemonExitWaitMs: number;
}

export function deriveShutdownBudgets(
  remoteDrainTimeoutMs: number,
  remoteRunnerShutdownOperationTimeoutMs = REMOTE_RUNNER_SHUTDOWN_OPERATION_TIMEOUT_MS,
): ShutdownBudgets {
  if (
    !Number.isSafeInteger(remoteDrainTimeoutMs)
    || remoteDrainTimeoutMs < MIN_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS
    || remoteDrainTimeoutMs > MAX_REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS
  ) {
    throw new Error('remote shutdown drain timeout is outside the supported range');
  }
  if (!Number.isSafeInteger(remoteRunnerShutdownOperationTimeoutMs)
      || (remoteRunnerShutdownOperationTimeoutMs !== 0
        && (remoteRunnerShutdownOperationTimeoutMs
            < MIN_REMOTE_RUNNER_SHUTDOWN_PROVIDER_TIMEOUT_MS + 5_000
          || remoteRunnerShutdownOperationTimeoutMs
            > REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS + 5_000))) {
    throw new Error('remote runner shutdown operation timeout is outside the supported range');
  }
  const daemonShutdownMaxMs =
    BOT_TURN_MUTATION_SHUTDOWN_ACQUIRE_TIMEOUT_MS
    + REMOTE_SHUTDOWN_INITIAL_SNAPSHOT_TIMEOUT_MS
    + remoteDrainTimeoutMs
    + remoteRunnerShutdownOperationTimeoutMs
    + REMOTE_SHUTDOWN_FINAL_OUTPUT_DRAIN_TIMEOUT_MS
    + REMOTE_SHUTDOWN_BATCH_PERSIST_TIMEOUT_MS
    + Math.max(
      REMOTE_ADMISSION_RESTORE_TIMEOUT_MS,
      remoteRunnerShutdownOperationTimeoutMs,
      DAEMON_WORKER_EXIT_GRACE_MS,
    )
    + DAEMON_SHUTDOWN_OVERHEAD_MS;
  const fleetDaemonKillTimeoutMs = daemonShutdownMaxMs + FLEET_DAEMON_KILL_SLACK_MS;
  const fleetDaemonExitWaitMs = Math.max(
    DEFAULT_FLEET_DAEMON_EXIT_WAIT_MS,
    fleetDaemonKillTimeoutMs + FLEET_SUCCESSOR_SETTLE_MS + FLEET_DAEMON_EXIT_SLACK_MS,
  );
  return { daemonShutdownMaxMs, fleetDaemonKillTimeoutMs, fleetDaemonExitWaitMs };
}

const derivedBudgets = deriveShutdownBudgets(REMOTE_SHUTDOWN_DRAIN_TIMEOUT_MS);
export const DAEMON_SHUTDOWN_MAX_MS = derivedBudgets.daemonShutdownMaxMs;
/** Supervisor SIGTERM→SIGKILL budget. Must exceed DAEMON_SHUTDOWN_MAX_MS. */
export const FLEET_DAEMON_KILL_TIMEOUT_MS = derivedBudgets.fleetDaemonKillTimeoutMs;
/** CLI wait budget. Must cover supervisor hard-stop plus successor quiet time. */
export const FLEET_DAEMON_EXIT_WAIT_MS = derivedBudgets.fleetDaemonExitWaitMs;

if (FLEET_DAEMON_KILL_TIMEOUT_MS <= DAEMON_SHUTDOWN_MAX_MS) {
  throw new Error('fleet supervisor killTimeoutMs must exceed the complete daemon shutdown budget');
}
if (FLEET_DAEMON_EXIT_WAIT_MS <= FLEET_DAEMON_KILL_TIMEOUT_MS) {
  throw new Error('fleet restart wait must exceed the fleet supervisor killTimeoutMs');
}
if (FLEET_DAEMON_EXIT_WAIT_MS <= DAEMON_SHUTDOWN_MAX_MS + FLEET_SUCCESSOR_SETTLE_MS) {
  throw new Error('fleet restart wait must cover daemon shutdown plus successor quiet window');
}
if (FLEET_DAEMON_EXIT_WAIT_MS <= FLEET_DAEMON_KILL_TIMEOUT_MS + FLEET_SUCCESSOR_SETTLE_MS) {
  throw new Error('fleet restart wait must cover fleet supervisor killTimeoutMs plus successor quiet window');
}
