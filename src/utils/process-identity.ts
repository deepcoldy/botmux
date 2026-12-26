import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

import {
  darwinReadLiveProcessBsdInfo,
  darwinReadProcessLstart,
  darwinReadProcessStartIdentity,
  formatDarwinProcessLstart,
  readPosixSystemTimeZone,
} from './darwin-libproc.js';
import { procStatStartTime } from './proc-stat.js';

const LINUX_BOOT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fleet-only wire format: `ps lstart` rendered in UTC, not the host's zone. */
export const FLEET_LSTART_UTC_V1_PREFIX = 'lstart-utc-v1:';

export const DEFAULT_PROCESS_IDENTITY_TIMEOUT_MS = 2_000;
export const RETRY_PROCESS_IDENTITY_TIMEOUT_MS = 5_000;

const POSIX_LSTART_AND_COMMAND_RE =
  /^((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+([\s\S]+)$/;

/** Identity suitable for durable process ownership, including across reboots. */
export function readDurableProcessIdentity(
  pid: number,
  timeoutMs: number = DEFAULT_PROCESS_IDENTITY_TIMEOUT_MS,
): string | undefined {
  const started = readProcessStartIdentity(pid, timeoutMs);
  if (!started) return undefined;
  if (process.platform !== 'linux') return started;
  const boot = readLinuxBootIdentity();
  return boot ? `${boot}:${started}` : undefined;
}

/**
 * Fleet state adds a versioned, timezone-stable POSIX format without changing
 * the other durable lease/session protocols that use the function above.
 *
 * A recorded legacy `lstart` must be read with the legacy renderer as well:
 * otherwise every live macOS fleet member would look stale immediately after
 * upgrade. Callers doing a fresh write omit `recordedIdentity`.
 */
export function readFleetDurableProcessIdentity(
  pid: number,
  recordedIdentity?: string,
  timeoutMs: number = DEFAULT_PROCESS_IDENTITY_TIMEOUT_MS,
): string | undefined {
  if (process.platform === 'linux' || process.platform === 'win32') {
    return readDurableProcessIdentity(pid, timeoutMs);
  }
  if (recordedIdentity && !recordedIdentity.startsWith(FLEET_LSTART_UTC_V1_PREFIX)) {
    return readDurableProcessIdentity(pid, timeoutMs);
  }
  const started = readPosixProcessStartIdentity(pid, 'UTC0', timeoutMs);
  return started ? `${FLEET_LSTART_UTC_V1_PREFIX}${started}` : undefined;
}

/** Parse one line of `ps -ww -o lstart=,command=` (LANG=C) into birth time + command. */
export function parsePosixLstartAndCommand(
  output: string,
): { lstart: string; commandLine: string } | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  const match = POSIX_LSTART_AND_COMMAND_RE.exec(trimmed);
  if (!match) return undefined;
  const lstart = match[1];
  const commandLine = match[2].trim();
  if (!lstart || !commandLine) return undefined;
  return { lstart, commandLine };
}

/**
 * Read fleet birth identity and command line in a single `ps` invocation on
 * non-Linux POSIX hosts (e.g. macOS). Returns `'unsupported'` on Linux/Windows
 * where native `/proc` or PowerShell paths are used directly, or `undefined`
 * when `ps` fails/times out or returns an unparseable snapshot.
 */
export function readPosixFleetProcessSnapshot(
  pid: number,
  recordedIdentity?: string,
  timeoutMs: number = DEFAULT_PROCESS_IDENTITY_TIMEOUT_MS,
): { identity: string; commandLine: string } | 'unsupported' | undefined {
  if (process.platform === 'linux' || process.platform === 'win32') {
    return 'unsupported';
  }
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  const ps = systemPsBin();
  if (!ps) return undefined;
  const legacy = Boolean(recordedIdentity && !recordedIdentity.startsWith(FLEET_LSTART_UTC_V1_PREFIX));
  try {
    const raw = execFileSync(
      ps,
      ['-ww', '-o', 'lstart=,command=', '-p', String(pid)],
      {
        encoding: 'utf-8',
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C', ...(legacy ? {} : { TZ: 'UTC0' }) },
      },
    );
    const parsed = parsePosixLstartAndCommand(raw);
    if (!parsed) return undefined;
    return {
      identity: legacy ? parsed.lstart : `${FLEET_LSTART_UTC_V1_PREFIX}${parsed.lstart}`,
      commandLine: parsed.commandLine,
    };
  } catch {
    return undefined;
  }
}

/** Only stable fleet identity formats may prove that a live PID was recycled. */
export function canFleetIdentityProvePidReuse(
  identity: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'linux' || platform === 'win32') return true;
  return identity.startsWith(FLEET_LSTART_UTC_V1_PREFIX)
    && identity.length > FLEET_LSTART_UTC_V1_PREFIX.length;
}

/** A zombie cannot run code or hold service ports, even though kill(0) succeeds. */
export function isLinuxZombie(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ');
  } catch { return false; }
}

/** Kernel-generated identity that changes on every Linux boot. */
export function readLinuxBootIdentity(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const bootId = readFileSync(
      '/proc/sys/kernel/random/boot_id',
      'utf8',
    ).trim();
    return LINUX_BOOT_ID_RE.test(bootId)
      ? bootId.toLowerCase()
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Stable process-birth identity used to reject stale locks after PID reuse.
 */
export function readProcessStartIdentity(
  pid: number,
  timeoutMs: number = DEFAULT_PROCESS_IDENTITY_TIMEOUT_MS,
): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  // The current process's birth instant cannot change, but legacy POSIX lstart
  // is rendered in the host timezone. Cache native identities directly, and on
  // Darwin cache only the kernel birth instant for rendering in the current zone.
  const isSelf = pid === process.pid;
  const platform = process.platform;
  if (isSelf && selfStartIdentity?.pid === pid && selfStartIdentity.platform === platform) {
    if (selfStartIdentity.platform === 'darwin') {
      const timeZone = readPosixSystemTimeZone();
      if (timeZone) {
        try {
          return formatDarwinProcessLstart(selfStartIdentity.startTvsec, timeZone);
        } catch {
          // An invalid host zone falls back to the original ps/libproc path.
        }
      }
    } else {
      return selfStartIdentity.value;
    }
  }
  if (!isSelf && platform === 'darwin') return readOtherDarwinProcessStartIdentity(pid, timeoutMs);
  const value = readProcessStartIdentityUncached(pid, timeoutMs);
  // Only successful reads are cached so a transient failure is retried next time.
  // Never pin a legacy local-time rendering without a canonical birth instant.
  if (isSelf && value && platform === 'darwin') {
    let kernelStart: string | undefined;
    try {
      kernelStart = darwinReadProcessStartIdentity(pid);
    } catch {
      // A successful ps read still stands when canonical birth data is unavailable.
    }
    const seconds = kernelStart ? /^(\d+)\.\d{6}$/.exec(kernelStart) : undefined;
    if (seconds) selfStartIdentity = { pid, platform, startTvsec: BigInt(seconds[1]) };
  } else if (isSelf && value && (platform === 'linux' || platform === 'win32')) {
    selfStartIdentity = { pid, platform, value };
  }
  return value;
}

let selfStartIdentity: {
  pid: number;
  platform: 'darwin';
  startTvsec: bigint;
} | {
  pid: number;
  platform: 'linux' | 'win32';
  value: string;
} | undefined;

/** Test isolation hook: forget every cached process start identity. */
export function _resetSelfStartIdentityCacheForTest(): void {
  selfStartIdentity = undefined;
  otherDarwinStartIdentities.clear();
}

const OTHER_DARWIN_START_IDENTITY_LIMIT = 256;
const otherDarwinStartIdentities = new Map<number, { birth: string; timeZone: string; value: string }>();

/** Microsecond kernel birth. In-process only: the Node bridge would spawn a
 *  helper, which costs more than the ps this check is meant to avoid. */
function readDarwinKernelBirthInProcess(pid: number): string | undefined {
  try {
    const info = darwinReadLiveProcessBsdInfo(pid, { allowNodeBridge: false });
    return info ? `${info.startTvsec}.${info.startTvusec}` : undefined;
  } catch {
    return undefined;
  }
}

/** True when a captured lstart rendering is exactly the kernel birth rendered
 *  in the bracketed zone. Rejects an ABA zone toggle inside the ps window,
 *  where the zone name matches on both sides but ps rendered in another zone. */
function darwinRenderingMatchesBirth(value: string, birth: string, timeZone: string): boolean {
  const dot = birth.indexOf('.');
  if (dot <= 0) return false;
  try {
    return formatDarwinProcessLstart(BigInt(birth.slice(0, dot)), timeZone) === value;
  } catch {
    return false;
  }
}

/**
 * Pollers re-read the same live process every second, and ps is a synchronous
 * spawn. Reuse the ps rendering while the kernel still reports the same
 * microsecond birth for that PID; anything else (PID reuse, exit, zombie, no
 * in-process libproc, changed host zone) takes the original ps/libproc path.
 */
function readOtherDarwinProcessStartIdentity(pid: number, timeoutMs: number): string | undefined {
  const birth = readDarwinKernelBirthInProcess(pid);
  const timeZone = birth ? readPosixSystemTimeZone() : undefined;
  if (!birth || !timeZone) return readProcessStartIdentityUncached(pid, timeoutMs);
  const cached = otherDarwinStartIdentities.get(pid);
  if (cached?.birth === birth && cached.timeZone === timeZone) return cached.value;
  otherDarwinStartIdentities.delete(pid);
  const value = readProcessStartIdentityUncached(pid, timeoutMs);
  // The PID may have been recycled, or the host zone switched (including an
  // ABA toggle inside ps), while ps ran: keep only a rendering bracketed by
  // the same kernel birth and zone and matching that zone's canonical format.
  if (value
    && readDarwinKernelBirthInProcess(pid) === birth
    && readPosixSystemTimeZone() === timeZone
    && darwinRenderingMatchesBirth(value, birth, timeZone)) {
    if (otherDarwinStartIdentities.size >= OTHER_DARWIN_START_IDENTITY_LIMIT) otherDarwinStartIdentities.clear();
    otherDarwinStartIdentities.set(pid, { birth, timeZone, value });
  }
  return value;
}

function readProcessStartIdentityUncached(
  pid: number,
  timeoutMs: number,
): string | undefined {
  if (process.platform === 'linux') {
    try {
      return procStatStartTime(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      // Disappeared or unreadable: never fall through to ambient ps.
    }
    return undefined;
  }
  if (process.platform === 'win32') {
    try {
      const started = execFileSync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$p = Get-CimInstance Win32_Process -Filter \"ProcessId = ${pid}\"; `
          + 'if ($p) { $p.CreationDate.ToUniversalTime().Ticks }',
      ], {
        encoding: 'utf-8',
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return started || undefined;
    } catch {
      return undefined;
    }
  }
  return readPosixProcessStartIdentity(pid, undefined, timeoutMs);
}

/**
 * High-resolution in-memory process-birth identity used by live worker <-> daemon
 * process attestation (`localProcessAttestation`, turn lineage, peer socket owner).
 *
 * Uses kernel microsecond `(pbi_start_tvsec, pbi_start_tvusec)` on Darwin while
 * keeping persisted lock/fleet `readProcessStartIdentity` formats unchanged.
 */
export function readAttestedProcessStartIdentity(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (process.platform === 'darwin') {
    return darwinReadProcessStartIdentity(pid);
  }
  return readProcessStartIdentity(pid);
}

function readPosixProcessStartIdentity(
  pid: number,
  timeZone?: 'UTC0',
  timeoutMs: number = DEFAULT_PROCESS_IDENTITY_TIMEOUT_MS,
): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  // Preserve the legacy ps rendering whenever it works. The Darwin fallback
  // separately reproduces ps's scrubbed-TZ local-time contract.
  const ps = systemPsBin();
  if (ps) {
    try {
      const started = execFileSync(
        ps,
        ['-o', 'lstart=', '-p', String(pid)],
        {
          encoding: 'utf-8',
          timeout: timeoutMs,
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { PATH: '/usr/bin:/bin', LANG: 'C', ...(timeZone ? { TZ: timeZone } : {}) },
        },
      ).trim();
      if (started) return started;
    } catch {
      // Fall through to Darwin libproc bridge when setuid /bin/ps fails (e.g. sandbox-exec EPERM).
    }
  }
  if (process.platform === 'darwin') {
    return darwinReadProcessLstart(pid, timeZone, { allowNodeBridge: true });
  }
  return undefined;
}

function systemPsBin(): string | undefined {
  for (const candidate of ['/usr/bin/ps', '/bin/ps']) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}
