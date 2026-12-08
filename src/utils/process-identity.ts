import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { darwinReadProcessStartIdentity, darwinReadUserExecutableImages } from './darwin-libproc.js';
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

/** Identity suitable for durable process ownership, including across reboots. */
export function readDurableProcessIdentity(pid: number): string | undefined {
  const started = readProcessStartIdentity(pid);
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
): string | undefined {
  if (process.platform === 'linux' || process.platform === 'win32') {
    return readDurableProcessIdentity(pid);
  }
  if (recordedIdentity && !recordedIdentity.startsWith(FLEET_LSTART_UTC_V1_PREFIX)) {
    return readDurableProcessIdentity(pid);
  }
  const started = readPosixProcessStartIdentity(pid, 'UTC0');
  return started ? `${FLEET_LSTART_UTC_V1_PREFIX}${started}` : undefined;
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
export function readProcessStartIdentity(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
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
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return started || undefined;
    } catch {
      return undefined;
    }
  }
  return readPosixProcessStartIdentity(pid);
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

function readPosixProcessStartIdentity(pid: number, timeZone?: 'UTC0'): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  const ps = systemPsBin();
  if (!ps) return undefined;
  try {
    const started = execFileSync(
      ps,
      ['-o', 'lstart=', '-p', String(pid)],
      {
        encoding: 'utf-8',
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C', ...(timeZone ? { TZ: timeZone } : {}) },
      },
    ).trim();
    return started || undefined;
  } catch {
    return undefined;
  }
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

/** A shared content-addressed publish root contains per-combo/version leaf
 * directories; a release root is itself one leaf. Keeping that layout explicit
 * avoids mistaking an empty release directory for an empty publish root. */
export type TraexWriterScanRoot = {
  path: string;
  layout: 'publish' | 'release';
};
export type TraexWriterScanRootInput = string | TraexWriterScanRoot;

/**
 * Scan a related set of publish/release roots with one Darwin process inventory.
 * The union is empty exactly when every supplied root is empty. Any unreadable
 * root, incomplete inventory or layout drift makes the whole result unknown.
 *
 * String inputs retain the legacy single-leaf semantics. Production callers
 * must mark container roots explicitly as `publish`; an untyped empty or
 * container directory therefore cannot gain a new empty-scan authorization.
 */
export function findProcessesRunningUnderSharedRoots(
  roots: readonly TraexWriterScanRootInput[],
  options: { __testOnlyReadDir?: (path: string) => Dirent[] } = {},
): number[] | undefined {
  if (roots.length === 0) return undefined;
  if (process.platform === 'darwin') return findDarwinProcessesRunningUnderSharedRoots(roots, options.__testOnlyReadDir);
  if (process.platform !== 'linux') return undefined;
  const pids = new Set<number>();
  for (const root of roots) {
    const writers = findProcessesRunningUnder(typeof root === 'string' ? root : root.path);
    if (writers === undefined) return undefined;
    for (const pid of writers) pids.add(pid);
  }
  return [...pids];
}

function darwinDirectoryStamp(path: string): string {
  const st = statSync(path, { bigint: true });
  return `${st.dev}:${st.ino}:${st.uid}:${st.mode}:${st.ctimeNs}`;
}

function readDarwinPrivateDirectoryIdentity(
  canonical: string,
  uid: number,
): { stamp: string } | undefined {
  try {
    const st = statSync(canonical, { bigint: true });
    const before = darwinDirectoryStamp(canonical);
    if (!st.isDirectory() || st.uid !== BigInt(uid) || !isPrivateDarwinRuntimeDirectory(canonical)) {
      return undefined;
    }
    if (darwinDirectoryStamp(canonical) !== before) return undefined;
    return { stamp: before };
  } catch {
    return undefined;
  }
}

interface DarwinManifestEvidence {
  objects: string[];
  stamp: string;
}

function readDarwinManifestEvidence(canonical: string): DarwinManifestEvidence | undefined {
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
}

function readDarwinTargets(canonical: string): { objects: Set<string>; stamp: string } {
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
      stamps.push(`${name}:${st.dev}:${st.ino}:${st.nlink}:${st.size}:${st.mtimeNs}:${st.mode}:${st.uid}:${st.ctimeNs}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (name === 'traex') mainMissing = true;
      else helperMissing = true;
      stamps.push(`${name}:missing`);
    }
  }
  const manifest = readDarwinManifestEvidence(canonical);
  if (manifest) {
    for (const object of manifest.objects) objects.add(object);
    stamps.push(`manifest:${manifest.stamp}`);
  } else {
    stamps.push('manifest:unproven');
  }
  // A missing path otherwise erases the dev/inode needed to recognize a live
  // external hardlink. Only a verified manifest in THIS leaf can supply that
  // historical identity or prove that the optional helper never existed. A
  // snapshot elsewhere cannot prove the mutable install's continuous history.
  if ((mainMissing || helperMissing) && !manifest) {
    throw new Error('missing executable without persisted identity');
  }
  return { objects, stamp: stamps.join('|') };
}

function findDarwinProcessesRunningUnder(dir: string): number[] | undefined {
  const canonical = canonicalPathAllowMissing(dir);
  const uid = process.geteuid?.();
  if (canonical === undefined || uid === undefined) return undefined;
  // Without persisted evidence, a vanished directory's former owner/mode/ACL
  // cannot be inferred from its current parent. The UID-filtered inventory is
  // authoritative only for a scope that is private right now.
  try {
    const directory = readDarwinPrivateDirectoryIdentity(canonical, uid);
    if (!directory) return undefined;
    const targets = readDarwinTargets(canonical);
    const images = darwinReadUserExecutableImages();
    if (!images) return undefined;
    // Permission/ACL, directory replacement, symlink and file-object changes
    // during the scan invalidate its scope. Never release using stale proof.
    const directoryAfter = readDarwinPrivateDirectoryIdentity(canonical, uid);
    if (!directoryAfter || directoryAfter.stamp !== directory.stamp
      || canonicalPathAllowMissing(dir) !== canonical || readDarwinTargets(canonical).stamp !== targets.stamp) {
      return undefined;
    }
    const prefix = canonical.endsWith('/') ? canonical : `${canonical}/`;
    return images.filter(image => image.path.startsWith(prefix)
      || canonicalPathAllowMissing(image.path)?.startsWith(prefix)
      || targets.objects.has(`${image.dev}:${image.ino}`)).map(image => image.pid);
  } catch {
    return undefined;
  }
}

interface DarwinSharedScanPlan {
  prefixes: string[];
  objects: Set<string>;
  stamp: string;
}

const DARWIN_RUNTIME_LAYOUT_FILES = new Set(['traex', 'traex-code-mode-host', 'manifest.json']);

/** Resolve DT_UNKNOWN and symlink Dirents instead of silently skipping a
 * possible combo leaf. A failed stat throws and the caller fails closed. */
function darwinRuntimeEntryIsDirectory(
  entry: Pick<Dirent, 'isDirectory' | 'isFile'>,
  path: string,
): boolean {
  return entry.isDirectory() || (!entry.isFile() && statSync(path).isDirectory());
}

/**
 * Capture all filesystem evidence before and after one libproc inventory.
 * Publish roots scan their immediate per-combo/version children as leaves;
 * release roots scan only themselves. Every leaf gets the same missing-target
 * and privacy proof as the original single-leaf scanner.
 */
function buildDarwinSharedScanPlan(
  roots: readonly TraexWriterScanRootInput[],
  uid: number,
  readDir: (path: string) => Dirent[],
): DarwinSharedScanPlan {
  const prefixes: string[] = [];
  const rootStamps: string[] = [];
  const leaves = new Map<string, { directoryStamp: string }>();

  const addLeaf = (path: string, containingRoot?: string): void => {
    const canonical = canonicalPathAllowMissing(path);
    if (canonical === undefined) throw new Error('unresolvable runtime leaf');
    if (containingRoot !== undefined) {
      const prefix = containingRoot.endsWith('/') ? containingRoot : `${containingRoot}/`;
      if (canonical !== containingRoot && !canonical.startsWith(prefix)) {
        throw new Error('runtime leaf escapes its publish root');
      }
    }
    const directory = readDarwinPrivateDirectoryIdentity(canonical, uid);
    if (!directory) throw new Error('unproven runtime leaf privacy');
    if (leaves.has(canonical)) return;
    leaves.set(canonical, { directoryStamp: directory.stamp });
  };

  for (const input of roots) {
    const path = typeof input === 'string' ? input : input.path;
    const canonical = canonicalPathAllowMissing(path);
    if (canonical === undefined) throw new Error('unresolvable runtime root');
    const directory = readDarwinPrivateDirectoryIdentity(canonical, uid);
    // ENOENT and replaced/unreadable/non-private roots remain unknown. In
    // particular, never borrow a surviving parent's privacy for a deleted root.
    if (!directory) throw new Error('unproven runtime root privacy');
    const prefix = canonical.endsWith('/') ? canonical : `${canonical}/`;
    if (!prefixes.includes(prefix)) prefixes.push(prefix);
    const entries = readDir(canonical);
    const hasTopLevelLayout = entries.some(entry => DARWIN_RUNTIME_LAYOUT_FILES.has(entry.name));
    const layout = typeof input === 'string' ? 'release' : input.layout;
    rootStamps.push(`${layout}:${canonical}:${directory.stamp}`);
    if (layout === 'release' || hasTopLevelLayout) addLeaf(canonical);
    if (layout !== 'publish') continue;
    for (const entry of entries) {
      const child = join(canonical, entry.name);
      if (darwinRuntimeEntryIsDirectory(entry, child)) addLeaf(child, canonical);
    }
  }

  const objects = new Set<string>();
  const targetStamps: string[] = [];
  for (const [canonical, leaf] of leaves) {
    const targets = readDarwinTargets(canonical);
    for (const object of targets.objects) objects.add(object);
    targetStamps.push(`${canonical}:${leaf.directoryStamp}:${targets.stamp}`);
  }
  return {
    prefixes,
    objects,
    stamp: JSON.stringify({ roots: rootStamps, targets: targetStamps }),
  };
}

function findDarwinProcessesRunningUnderSharedRoots(
  roots: readonly TraexWriterScanRootInput[],
  testReadDir?: (path: string) => Dirent[],
): number[] | undefined {
  const uid = process.geteuid?.();
  if (uid === undefined) return undefined;
  const readDir = testReadDir ?? ((path: string) => readdirSync(path, { withFileTypes: true }));
  try {
    const before = buildDarwinSharedScanPlan(roots, uid, readDir);
    const images = darwinReadUserExecutableImages();
    if (!images) return undefined;
    const after = buildDarwinSharedScanPlan(roots, uid, readDir);
    if (after.stamp !== before.stamp) return undefined;
    const pids = new Set<number>();
    for (const image of images) {
      const canonicalImage = canonicalPathAllowMissing(image.path);
      if (before.prefixes.some(prefix => image.path.startsWith(prefix) || canonicalImage?.startsWith(prefix))
        || before.objects.has(`${image.dev}:${image.ino}`)) pids.add(image.pid);
    }
    return [...pids];
  } catch {
    return undefined;
  }
}
