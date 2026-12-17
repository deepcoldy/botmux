import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readlinkSync } from 'node:fs';

const POSIX_IDENTITY_PREFIX = 'lstart-utc-v1:';
const LEGACY_POSIX_LOCAL_TIME_RE = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ 0-9]\d \d{2}:\d{2}:\d{2} \d{4}$/;
const PROBE_TIMEOUT_MS = 2_000;

/** Legacy ps-lstart local time can change when the host timezone changes. It is
 * never evidence of PID reuse; only the newer UTC-prefixed format is stable. */
export function isLegacyNativeGatewayLocalTimeIdentity(value: string): boolean {
  return !value.startsWith(POSIX_IDENTITY_PREFIX) && LEGACY_POSIX_LOCAL_TIME_RE.test(value);
}

export interface NativeGatewayProcessBirth {
  pid: number;
  processStart: string;
  pidNamespace?: string;
}

export interface NativeGatewayProcessAttestation extends NativeGatewayProcessBirth {
  commandLine?: string;
}

export interface NativeGatewayProcessRuntime {
  readIdentity(pid: number, recordedProcessStart?: string): string | undefined;
  readDescriptorIdentity(pid: number): string | undefined;
  readCommandLine(pid: number): string | undefined;
  readPidNamespace(pid: number): string | undefined;
  /** Only ESRCH is proof of disappearance; EPERM and unknown errors mean alive/unknown. */
  pidExists(pid: number): boolean;
  isZombie(pid: number): boolean;
  /** Test/platform adapter seam. Defaults to process.kill with the validated PID. */
  sendSignal?(pid: number, signal: NodeJS.Signals): void;
}

export type NativeGatewayProcessInspection =
  | { status: 'exact'; attestation: NativeGatewayProcessAttestation }
  | { status: 'stale' }
  | { status: 'unverifiable' };

function validPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 1;
}

function procStatFields(stat: string): string[] | undefined {
  // comm may contain spaces, newlines and ')'. Only the final ')' terminates it.
  const close = stat.lastIndexOf(')');
  if (close < 0) return undefined;
  return stat.slice(close + 2).split(' ');
}

function linuxStart(pid: number): string | undefined {
  if (!validPid(pid)) return undefined;
  try {
    // starttime is field 22; after state (field 3) it is index 19.
    const start = procStatFields(readFileSync(`/proc/${pid}/stat`, 'utf8'))?.[19];
    return start && /^\d{1,64}$/.test(start) ? start : undefined;
  } catch { return undefined; }
}

let linuxBoot: string | undefined;
function linuxBootId(): string | undefined {
  if (linuxBoot) return linuxBoot;
  try {
    const value = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim().toLowerCase();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) {
      linuxBoot = value;
      return value;
    }
  } catch { /* fail closed */ }
  return undefined;
}

function psBin(): string | undefined {
  for (const candidate of ['/usr/bin/ps', '/bin/ps']) if (existsSync(candidate)) return candidate;
  return undefined;
}

function posixStart(pid: number, utc: boolean): string | undefined {
  if (!validPid(pid)) return undefined;
  const ps = psBin();
  if (!ps) return undefined;
  try {
    return execFileSync(ps, ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C', ...(utc ? { TZ: 'UTC0' } : {}) },
    }).trim() || undefined;
  } catch { return undefined; }
}

function windowsStart(pid: number): string | undefined {
  if (!validPid(pid)) return undefined;
  try {
    return execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `$p = Get-CimInstance Win32_Process -Filter \"ProcessId = ${pid}\"; if ($p) { $p.CreationDate.ToUniversalTime().Ticks }`,
    ], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch { return undefined; }
}

function readIdentity(pid: number, recordedProcessStart?: string): string | undefined {
  if (process.platform === 'linux') {
    const start = linuxStart(pid);
    const boot = linuxBootId();
    return start && boot ? `${boot}:${start}` : undefined;
  }
  if (process.platform === 'win32') return windowsStart(pid);
  // Read old rows with the renderer that wrote them; new rows use UTC and carry
  // a version prefix, preventing an ambiguous local-time legacy value from
  // silently becoming the new stable format.
  if (recordedProcessStart && !recordedProcessStart.startsWith(POSIX_IDENTITY_PREFIX)) {
    return posixStart(pid, false);
  }
  const started = posixStart(pid, true);
  return started ? `${POSIX_IDENTITY_PREFIX}${started}` : undefined;
}

function readDescriptorIdentity(pid: number): string | undefined {
  if (process.platform === 'linux') return linuxStart(pid);
  if (process.platform === 'win32') return windowsStart(pid);
  return posixStart(pid, false);
}

function readCommandLine(pid: number): string | undefined {
  if (!validPid(pid)) return undefined;
  if (process.platform === 'linux') {
    try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(); }
    catch { return undefined; }
  }
  if (process.platform === 'win32') {
    try {
      return execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-CimInstance Win32_Process -Filter \"ProcessId = ${pid}\"; if ($p) { $p.CommandLine }`,
      ], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
    } catch { return undefined; }
  }
  const ps = psBin();
  if (!ps) return undefined;
  try {
    return execFileSync(ps, ['-ww', '-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    }).trim() || undefined;
  } catch { return undefined; }
}

export const nativeGatewayProcessRuntime: NativeGatewayProcessRuntime = {
  readIdentity,
  readDescriptorIdentity,
  readCommandLine,
  readPidNamespace(pid) {
    if (process.platform !== 'linux' || !validPid(pid)) return undefined;
    try { return readlinkSync(`/proc/${pid}/ns/pid`) || undefined; } catch { return undefined; }
  },
  pidExists(pid) {
    if (!validPid(pid)) return false;
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  },
  isZombie(pid) {
    if (process.platform !== 'linux' || !validPid(pid)) return false;
    try { return procStatFields(readFileSync(`/proc/${pid}/stat`, 'utf8'))?.[0] === 'Z'; }
    catch { return false; }
  },
};

function identityMismatchStatus(
  birth: NativeGatewayProcessBirth,
  runtime: NativeGatewayProcessRuntime,
): 'stale' | 'unverifiable' {
  return isLegacyNativeGatewayLocalTimeIdentity(birth.processStart) && runtime.pidExists(birth.pid)
    ? 'unverifiable'
    : 'stale';
}

/** Double-sample birth and verify namespace/cmdline before granting signal authority. */
export function inspectNativeGatewayProcess(
  birth: NativeGatewayProcessBirth,
  commandMatches: (commandLine: string) => boolean,
  runtime: NativeGatewayProcessRuntime,
  verifyCommand: boolean,
): NativeGatewayProcessInspection {
  const { pid } = birth;
  if (!validPid(pid)) return { status: 'stale' };
  const first = runtime.readIdentity(pid, birth.processStart);
  if (first && first !== birth.processStart) return { status: identityMismatchStatus(birth, runtime) };
  const pidNamespace = runtime.readPidNamespace(pid);
  if (birth.pidNamespace && pidNamespace && pidNamespace !== birth.pidNamespace) return { status: 'stale' };
  if (!first || (birth.pidNamespace && !pidNamespace)) {
    return runtime.pidExists(pid) ? { status: 'unverifiable' } : { status: 'stale' };
  }
  const commandLine = verifyCommand ? runtime.readCommandLine(pid) : undefined;
  if (verifyCommand && commandLine === undefined) {
    return runtime.pidExists(pid) ? { status: 'unverifiable' } : { status: 'stale' };
  }
  if (commandLine !== undefined && !commandMatches(commandLine)) return { status: 'stale' };
  const second = runtime.readIdentity(pid, first);
  if (!second) return runtime.pidExists(pid) ? { status: 'unverifiable' } : { status: 'stale' };
  if (second !== first) return { status: identityMismatchStatus(birth, runtime) };
  return {
    status: 'exact',
    attestation: {
      pid, processStart: first,
      ...(commandLine !== undefined ? { commandLine } : {}),
      ...(pidNamespace ? { pidNamespace } : {}),
    },
  };
}

export type NativeGatewaySignalResult = 'signalled' | 'stale' | 'unverifiable';

/** Re-check all persisted properties immediately before addressing the PID. */
export function signalAttestedNativeGatewayProcess(
  target: NativeGatewayProcessAttestation,
  signal: NodeJS.Signals,
  runtime: NativeGatewayProcessRuntime,
  beforeSignal?: () => void,
): NativeGatewaySignalResult {
  const birth = (): 'exact' | 'stale' | 'unverifiable' => {
    const current = runtime.readIdentity(target.pid, target.processStart);
    if (!current) return runtime.pidExists(target.pid) ? 'unverifiable' : 'stale';
    return current === target.processStart ? 'exact' : identityMismatchStatus(target, runtime);
  };
  const namespace = (): 'exact' | 'stale' | 'unverifiable' => {
    if (!target.pidNamespace) return 'exact';
    const current = runtime.readPidNamespace(target.pid);
    if (!current) return runtime.pidExists(target.pid) ? 'unverifiable' : 'stale';
    return current === target.pidNamespace ? 'exact' : 'stale';
  };
  const command = (): 'exact' | 'stale' | 'unverifiable' => {
    if (target.commandLine === undefined) return 'exact';
    const current = runtime.readCommandLine(target.pid);
    if (current === undefined) return runtime.pidExists(target.pid) ? 'unverifiable' : 'stale';
    return current === target.commandLine ? 'exact' : 'stale';
  };
  beforeSignal?.();
  for (const check of [birth, namespace, command, birth, namespace]) {
    const result = check();
    if (result !== 'exact') return result;
  }
  beforeSignal?.();
  try {
    (runtime.sendSignal ?? process.kill)(target.pid, signal);
    return 'signalled';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'stale';
    throw error;
  }
}
