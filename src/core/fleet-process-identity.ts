import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import {
  DEFAULT_PROCESS_IDENTITY_TIMEOUT_MS,
  readFleetDurableProcessIdentity,
  readPosixFleetProcessSnapshot,
} from '../utils/process-identity.js';
import { pidNotProvablyGone } from '../utils/process-alive.js';
import type { FleetState } from './fleet-supervisor-policy.js';
import type { BotmuxEntry } from './self-spawn.js';

export interface FleetProcessAttestation {
  pid: number;
  processStart: string;
  /** Present only for legacy rows whose ownership was established by command. */
  commandLine?: string;
  /** Exact Linux NUL-delimited evidence when the flattened command is ambiguous. */
  commandArgv?: readonly string[];
  pidNamespace?: string;
}

export interface FleetProcessIdentityRuntime {
  readIdentity(pid: number, recordedProcessStart?: string, timeoutMs?: number): string | undefined;
  readCommandLine(pid: number, timeoutMs?: number): string | undefined;
  /** Optional exact argument vector; production currently provides it on Linux. */
  readArgv?(pid: number, timeoutMs?: number): readonly string[] | undefined;
  /** Optional combined birth-identity + command-line probe (reduces POSIX `ps` spawns). */
  readIdentityAndCommandLine?(
    pid: number,
    recordedProcessStart?: string,
    timeoutMs?: number,
  ): { identity: string; commandLine: string } | 'unsupported' | undefined;
  readPidNamespace(pid: number): string | undefined;
  pidExists(pid: number): boolean;
}

export interface InspectFleetProcessOptions {
  timeoutMs?: number;
  /**
   * Opt-in: when the first inspection is `unverifiable` but the PID still
   * exists, run the whole inspection once more with this timeout (the
   * `botmux status` snapshot passes `RETRY_PROCESS_IDENTITY_TIMEOUT_MS`).
   * Omit or set `<= 0` for the shared default of a single inspection: list
   * scanners (Dashboard connection lists, gateway generation checks, the
   * retire kill loop) bind each PID once per scan and count every probe as a
   * `ps` fork, so an implicit second round doubles their call count and
   * breaks the once-per-list contract.
   */
  retryTimeoutMs?: number;
}

export type FleetProcessInspection =
  | { status: 'exact'; attestation: FleetProcessAttestation }
  | { status: 'stale' }
  | { status: 'unverifiable' };

const BUILTIN_FLEET_ENTRY_MARKERS: Partial<Record<BotmuxEntry, { token: string; script: string }>> = {
  daemon: { token: '__daemon', script: 'index-daemon.js' },
  dashboard: { token: '__dashboard', script: 'index-dashboard.js' },
  'topic-indexer': { token: '__topic-indexer', script: 'index-topic-indexer.js' },
  supervisor: { token: '__supervisor', script: 'index-supervisor.js' },
  'core-only': { token: '__core-only', script: 'index-core-only.js' },
  'plugin-supervisor': { token: '__plugin-supervisor', script: 'index-plugin-supervisor.js' },
  'plugin-supervisor-swap': { token: '__plugin-supervisor-swap', script: 'index-plugin-supervisor-swap.js' },
  // Session workers: `fork(<dist>/worker.js)`, or `<binary> __worker` compiled.
  worker: { token: '__worker', script: 'worker.js' },
};

function commandLineHasArg(commandLine: string, arg: string): boolean {
  const escaped = arg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s\"'])${escaped}(?:$|[\\s\"'])`).test(commandLine);
}

/**
 * Match one of botmux's built-in fleet roles without tying ownership to the
 * current checkout's absolute dist path. A normal install starts a real
 * `index-*.js` file, while the standalone binary uses a hidden `__*` argv
 * token. Both markers survive upgrades and worktree switches.
 */
export function builtinFleetEntryMatches(
  entry: BotmuxEntry,
  commandLine: string,
): boolean {
  const marker = BUILTIN_FLEET_ENTRY_MARKERS[entry];
  if (!marker) return false;
  const { token, script } = marker;
  if (commandLineHasArg(commandLine, token)) return true;
  const escaped = script.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s\"'\\\\/])${escaped}(?:$|[\\s\"'])`).test(commandLine);
}

function systemPsBin(): string | undefined {
  for (const candidate of ['/usr/bin/ps', '/bin/ps']) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function readFleetProcessArgv(pid: number): readonly string[] | undefined {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 1) return undefined;
  try {
    const parts = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    // /proc normally has one trailing NUL. Remove that terminator only; an
    // additional empty element is a real empty argument and must survive.
    if (parts.at(-1) === '') parts.pop();
    return parts;
  } catch {
    return undefined;
  }
}

export function readFleetProcessCommandLine(
  pid: number,
  timeoutMs: number = DEFAULT_PROCESS_IDENTITY_TIMEOUT_MS,
): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (process.platform === 'linux') {
    try {
      const value = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      // A successful empty read is meaningful (Linux kernel thread / zombie):
      // it is definitely not a user-space botmux process, rather than an
      // unreadable identity that should fail closed.
      return value;
    } catch { return undefined; }
  }
  if (process.platform === 'win32') {
    try {
      const value = execFileSync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$p = Get-CimInstance Win32_Process -Filter \"ProcessId = ${pid}\"; if ($p) { $p.CommandLine }`,
      ], { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return value || undefined;
    } catch { return undefined; }
  }
  const ps = systemPsBin();
  if (!ps) return undefined;
  try {
    const value = execFileSync(ps, ['-ww', '-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    }).trim();
    return value || undefined;
  } catch { return undefined; }
}

export const fleetProcessIdentityRuntime: FleetProcessIdentityRuntime = {
  readIdentity: readFleetDurableProcessIdentity,
  readCommandLine: readFleetProcessCommandLine,
  readArgv: readFleetProcessArgv,
  readIdentityAndCommandLine: readPosixFleetProcessSnapshot,
  readPidNamespace(pid): string | undefined {
    if (process.platform !== 'linux') return undefined;
    try { return readlinkSync(`/proc/${pid}/ns/pid`) || undefined; }
    catch { return undefined; }
  },
  // Only ESRCH proves the pid gone; EPERM / unexpected errors stay "exists".
  pidExists: pidNotProvablyGone,
};

function inspectFleetProcessOnce(
  pid: number,
  recordedProcessStart: string | undefined,
  recordedPidNamespace: string | undefined,
  legacyCommandMatches: (commandLine: string) => boolean,
  runtime: FleetProcessIdentityRuntime,
  verifyPersistedCommand: boolean,
  timeoutMs?: number,
): FleetProcessInspection {
  if (!Number.isSafeInteger(pid) || pid <= 1) return { status: 'stale' };
  const needCommand = !recordedProcessStart || verifyPersistedCommand;
  let first: string | undefined;
  let commandLine: string | undefined;
  let combinedAttempted = false;

  if (needCommand && runtime.readIdentityAndCommandLine) {
    const combined = runtime.readIdentityAndCommandLine(pid, recordedProcessStart, timeoutMs);
    if (combined !== 'unsupported') {
      combinedAttempted = true;
      if (combined) {
        first = combined.identity;
        commandLine = combined.commandLine;
      }
    }
  }

  if (!combinedAttempted) {
    first = runtime.readIdentity(pid, recordedProcessStart, timeoutMs);
  }
  if (recordedProcessStart && first && first !== recordedProcessStart) return { status: 'stale' };
  const pidNamespace = runtime.readPidNamespace(pid);
  if (recordedPidNamespace && pidNamespace && pidNamespace !== recordedPidNamespace) return { status: 'stale' };
  if (!first || (recordedPidNamespace && !pidNamespace)) {
    return runtime.pidExists(pid) ? { status: 'unverifiable' } : { status: 'stale' };
  }
  if (!combinedAttempted && needCommand) {
    commandLine = runtime.readCommandLine(pid, timeoutMs);
  }
  if (commandLine === undefined && needCommand) {
    return runtime.pidExists(pid) ? { status: 'unverifiable' } : { status: 'stale' };
  }
  if (commandLine !== undefined && !legacyCommandMatches(commandLine)) return { status: 'stale' };
  const second = runtime.readIdentity(pid, first, timeoutMs);
  if (!second) return runtime.pidExists(pid) ? { status: 'unverifiable' } : { status: 'stale' };
  return first === second
    ? {
      status: 'exact',
      attestation: {
        pid,
        processStart: first,
        ...(commandLine !== undefined ? { commandLine } : {}),
        ...(pidNamespace ? { pidNamespace } : {}),
      },
    }
    : { status: 'stale' };
}

/**
 * Bind a persisted PID to one exact process generation. The command matcher is
 * only a one-release compatibility bridge for old rows without processStart; a
 * newly-computed checkout path must never override a persisted birth identity.
 * Identity is sampled twice so a PID recycled during inspection is stale.
 */
export function inspectFleetProcess(
  pid: number,
  recordedProcessStart: string | undefined,
  recordedPidNamespace: string | undefined,
  legacyCommandMatches: (commandLine: string) => boolean,
  runtime: FleetProcessIdentityRuntime = fleetProcessIdentityRuntime,
  verifyPersistedCommand = true,
  options?: InspectFleetProcessOptions,
): FleetProcessInspection {
  const firstResult = inspectFleetProcessOnce(
    pid,
    recordedProcessStart,
    recordedPidNamespace,
    legacyCommandMatches,
    runtime,
    verifyPersistedCommand,
    options?.timeoutMs,
  );
  if (firstResult.status !== 'unverifiable') return firstResult;
  const retryTimeoutMs = options?.retryTimeoutMs;
  if (retryTimeoutMs === undefined || retryTimeoutMs <= 0) return firstResult;
  if (!runtime.pidExists(pid)) return { status: 'stale' };
  return inspectFleetProcessOnce(
    pid,
    recordedProcessStart,
    recordedPidNamespace,
    legacyCommandMatches,
    runtime,
    verifyPersistedCommand,
    retryTimeoutMs,
  );
}

function supervisorCommandMatches(state: FleetState, commandLine: string): boolean {
  if (state.supervisorEntry && !commandLine.includes(state.supervisorEntry)) return false;
  // Pre-identity fleet-state rows have no persisted entry/command. Keep their
  // one-release migration path narrow: require an exact built-in role marker;
  // inspectFleetProcess still samples the process birth identity twice and the
  // returned attestation rechecks both identity and command before signalling.
  return builtinFleetEntryMatches('supervisor', commandLine);
}

export function inspectSupervisorState(
  state: FleetState,
  runtime: FleetProcessIdentityRuntime = fleetProcessIdentityRuntime,
  options?: InspectFleetProcessOptions,
): FleetProcessInspection {
  const pid = state?.supervisorPid ?? 0;
  return inspectFleetProcess(
    pid,
    state.supervisorProcessStart,
    state.supervisorPidNamespace,
    commandLine => state.supervisorCommand
      ? commandLine === state.supervisorCommand
      : supervisorCommandMatches(state, commandLine),
    runtime,
    true,
    options,
  );
}

/** Re-check the birth identity immediately before addressing a PID. */
export function captureFleetProcessIdentity(
  pid: number = process.pid,
  runtime: FleetProcessIdentityRuntime = fleetProcessIdentityRuntime,
): FleetProcessAttestation | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const first = runtime.readIdentity(pid);
  if (!first) return null;
  const pidNamespace = runtime.readPidNamespace(pid);
  const commandLine = runtime.readCommandLine(pid);
  const second = runtime.readIdentity(pid, first);
  if (!second || second !== first) return null;
  return {
    pid,
    processStart: first,
    ...(commandLine !== undefined ? { commandLine } : {}),
    ...(pidNamespace ? { pidNamespace } : {}),
  };
}

function sameFleetProcessArgv(left: readonly string[], right: readonly string[] | undefined): boolean {
  return right !== undefined && left.length === right.length && left.every((value, index) => value === right[index]);
}

export function signalAttestedFleetProcess(
  target: FleetProcessAttestation,
  signal: NodeJS.Signals,
  runtime: FleetProcessIdentityRuntime = fleetProcessIdentityRuntime,
): boolean {
  if (runtime.readIdentity(target.pid, target.processStart) !== target.processStart) return false;
  if (target.pidNamespace && runtime.readPidNamespace(target.pid) !== target.pidNamespace) return false;
  if (target.commandLine !== undefined && runtime.readCommandLine(target.pid) !== target.commandLine) return false;
  if (target.commandArgv !== undefined
    && !sameFleetProcessArgv(target.commandArgv, runtime.readArgv?.(target.pid))) return false;
  // Narrow the remaining PID-reuse window once more after the command read. A
  // true atomic guarantee would require pidfd (not exposed by Node/Bun); this
  // second generation check prevents a replacement during either read from
  // inheriting the signal.
  if (runtime.readIdentity(target.pid, target.processStart) !== target.processStart) return false;
  if (target.pidNamespace && runtime.readPidNamespace(target.pid) !== target.pidNamespace) return false;
  try {
    process.kill(target.pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}
