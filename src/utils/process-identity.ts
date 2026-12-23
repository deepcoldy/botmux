import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
  darwinReadLiveProcessBsdInfo,
  darwinReadProcessLstart,
  darwinReadProcessStartIdentity,
  darwinReadUserExecutableImages,
  formatDarwinProcessLstart,
  readPosixSystemTimeZone,
} from './darwin-libproc.js';
import { isPrivateDarwinRuntimeDirectory, isPrivateDarwinRuntimeFile } from './darwin-runtime-directory.js';
import { procStatStartTime } from './proc-stat.js';
import { TRAEX_DOMAIN_KEY_ENV_KEY, TRAEX_OCCUPANT_ID_ENV_KEY } from './traex-runtime-env.js';

export interface TraexProcessOwnership {
  occupantId: string;
  domainKey: string;
}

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

const DELETED_SUFFIX = ' (deleted)';

function canonicalPathAllowMissing(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
  }
  const missing: string[] = [];
  let current = path;
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return undefined;
    missing.unshift(basename(current));
    current = parent;
    try {
      return join(realpathSync(current), ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
    }
  }
}

function processMatchesOwnership(pid: number, ownership: TraexProcessOwnership | undefined): boolean {
  if (!ownership) return true;
  try {
    const entries = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    const values = new Map(entries.filter(entry => entry.includes('='))
      .map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
    const occupantId = values.get(TRAEX_OCCUPANT_ID_ENV_KEY);
    const domainKey = values.get(TRAEX_DOMAIN_KEY_ENV_KEY);
    // A descendant may sanitize its environment after exec. Missing markers
    // cannot prove it is unrelated to this lease; only two present, explicitly
    // different identities may exclude it from the conservative writer scan.
    if (occupantId === undefined || domainKey === undefined) return true;
    return occupantId === ownership.occupantId && domainKey === ownership.domainKey;
  } catch {
    // An unreadable environment never proves a process is unrelated.
    return true;
  }
}

/**
 * PIDs whose native executable image lives under `dir`.
 *
 * Used to prove that no launcher/CLI/helper of a released TRAE runtime can
 * still write its private snapshot directory. A recorded CLI pid alone is not
 * enough: bwrap/forge/scope layers may outlive the leaf and a pre-exec launcher
 * has no traex pid yet.
 *
 * Linux matches by physical object as well as path: `/proc/<pid>/exe` is statted
 * through the magic link, so a bind/overlay alias that resolves to a different
 * path but the same inode still matches. The ` (deleted)` suffix is a property
 * of the link text, not of the inode, and is stripped before path comparison.
 *
 * Darwin supports private current-user directories using UID-filtered libproc
 * enumeration and mapped vnode IDs. Cross-user/shared targets, unsupported
 * mappings and incomplete scans remain unknown. Environment ownership markers
 * are not inspected there: all same-user matching images conservatively count.
 *
 * Returns `undefined` when the platform has no proven source or `/proc`
 * cannot be read. Callers must treat that as "no additional evidence", never as
 * "nothing is running".
 */
export function findProcessesRunningUnder(dir: string, ownership?: TraexProcessOwnership): number[] | undefined {
  if (process.platform === 'darwin') return findDarwinProcessesRunningUnder(dir);
  if (process.platform !== 'linux') return undefined;
  const canonicalDir = canonicalPathAllowMissing(dir);
  if (canonicalDir === undefined) return undefined;
  const prefix = canonicalDir.endsWith('/') ? canonicalDir : `${canonicalDir}/`;
  const targetObjects = new Set<string>();
  for (const name of ['traex', 'traex-code-mode-host']) {
    try {
      const st = statSync(`${canonicalDir}/${name}`, { bigint: true });
      targetObjects.add(`${st.dev}:${st.ino}`);
    } catch {
      // The file may have been unlinked while a process still runs it; the
      // path scan below still catches that case through ` (deleted)`.
    }
  }
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return undefined;
  }
  const pids: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    const exeLink = `/proc/${entry}/exe`;
    let link: string;
    try {
      link = readlinkSync(exeLink);
    } catch {
      continue;
    }
    const textPath = link.endsWith(DELETED_SUFFIX) ? link.slice(0, -DELETED_SUFFIX.length) : link;
    let resolvedPath: string | undefined;
    try {
      resolvedPath = realpathSync(exeLink);
    } catch {
      resolvedPath = undefined;
    }
    const normalized = resolvedPath?.endsWith(DELETED_SUFFIX)
      ? resolvedPath.slice(0, -DELETED_SUFFIX.length)
      : resolvedPath;
    const pathMatches = textPath.startsWith(prefix) || normalized?.startsWith(prefix);
    let objectMatches = false;
    if (targetObjects.size > 0) {
      try {
        const st = statSync(exeLink, { bigint: true });
        objectMatches = targetObjects.has(`${st.dev}:${st.ino}`);
      } catch {
        // Gone between readlink and stat: not a live writer.
      }
    }
    if ((pathMatches || objectMatches) && processMatchesOwnership(pid, ownership)) pids.push(pid);
  }
  return pids;
}

function findDarwinProcessesRunningUnder(dir: string): number[] | undefined {
  const canonical = canonicalPathAllowMissing(dir);
  const uid = process.geteuid?.();
  if (canonical === undefined || uid === undefined) return undefined;
  // Without persisted evidence, a vanished directory's former owner/mode/ACL
  // cannot be inferred from its current parent. The UID-filtered inventory is
  // authoritative only for a scope that is private right now.
  const directoryStamp = (path: string): string => {
    const st = statSync(path, { bigint: true });
    return `${st.dev}:${st.ino}:${st.uid}:${st.mode}:${st.ctimeNs}`;
  };
  let directoryIdentity: string;
  try {
    const st = statSync(canonical, { bigint: true });
    const before = directoryStamp(canonical);
    if (!st.isDirectory() || st.uid !== BigInt(uid) || !isPrivateDarwinRuntimeDirectory(canonical)) return undefined;
    if (directoryStamp(canonical) !== before) return undefined;
    directoryIdentity = before;
  } catch {
    return undefined;
  }
  const readManifestEvidence = (): { objects: string[]; stamp: string } | undefined => {
    const path = join(canonical, 'manifest.json');
    const targetIdentity = (value: unknown): string | undefined => {
      if (!value || typeof value !== 'object') return undefined;
      const devIno = (value as { devIno?: unknown }).devIno;
      if (typeof devIno !== 'string') return undefined;
      const match = /^(-?\d+):([1-9]\d*)$/.exec(devIno);
      if (!match) return undefined;
      try {
        return `${BigInt.asUintN(32, BigInt(match[1]))}:${BigInt(match[2])}`;
      } catch {
        return undefined;
      }
    };
    try {
      // The manifest itself is cleanup authority: another UID or a writable
      // shared manifest must not be able to erase the historical helper list.
      if (!isPrivateDarwinRuntimeFile(path)) throw new Error('unproven manifest privacy');
      const raw = readFileSync(path, 'utf8');
      const parsed = JSON.parse(raw) as {
        version?: unknown; verified?: unknown; comboKey?: unknown; traex?: unknown; helper?: unknown;
      };
      if (parsed.version !== 1 || parsed.verified !== true
        || typeof parsed.comboKey !== 'string' || parsed.comboKey.length === 0) return undefined;
      const traex = targetIdentity(parsed.traex);
      const helper = parsed.helper === undefined ? undefined : targetIdentity(parsed.helper);
      if (!traex || (parsed.helper !== undefined && !helper)) return undefined;
      return { objects: helper ? [traex, helper] : [traex], stamp: raw };
    } catch {
      return undefined;
    }
  };
  const readTargets = (): { objects: Set<string>; stamp: string } => {
    const objects = new Set<string>(), stamps: string[] = [];
    let mainMissing = false, helperMissing = false;
    for (const name of ['traex', 'traex-code-mode-host']) {
      const path = join(canonical, name);
      try {
        const st = statSync(path, { bigint: true });
        // A private directory may still contain another UID's or a writable
        // shared executable. PROC_UID_ONLY cannot prove that such a writer is
        // gone, so validate both the entry and its canonical destination.
        if (!isPrivateDarwinRuntimeFile(path)) throw new Error('unproven executable privacy');
        objects.add(`${BigInt.asUintN(32, st.dev)}:${st.ino}`);
        stamps.push(`${name}:${st.dev}:${st.ino}:${st.nlink}:${st.mode}:${st.uid}:${st.ctimeNs}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (name === 'traex') mainMissing = true;
        else helperMissing = true;
        stamps.push(`${name}:missing`);
      }
    }
    const manifest = readManifestEvidence();
    if (manifest) {
      for (const object of manifest.objects) objects.add(object);
      stamps.push(`manifest:${manifest.stamp}`);
    } else {
      stamps.push('manifest:unproven');
    }
    // A missing path otherwise erases the dev/inode needed to recognize a live
    // external hardlink. Only a verified snapshot manifest can supply that
    // historical identity or prove that the optional helper never existed.
    if ((mainMissing || helperMissing) && !manifest) {
      throw new Error('missing executable without persisted identity');
    }
    return { objects, stamp: stamps.join('|') };
  };
  try {
    const targets = readTargets();
    const images = darwinReadUserExecutableImages();
    if (!images) return undefined;
    // Permission/ACL, directory replacement, symlink and file-object changes
    // during the scan invalidate its scope. Never release using stale proof.
    if (!isPrivateDarwinRuntimeDirectory(canonical) || directoryStamp(canonical) !== directoryIdentity
      || canonicalPathAllowMissing(dir) !== canonical || readTargets().stamp !== targets.stamp) return undefined;
    const prefix = canonical.endsWith('/') ? canonical : `${canonical}/`;
    return images.filter(image => image.path.startsWith(prefix)
      || canonicalPathAllowMissing(image.path)?.startsWith(prefix)
      || targets.objects.has(`${image.dev}:${image.ino}`)).map(image => image.pid);
  } catch {
    return undefined;
  }
}
