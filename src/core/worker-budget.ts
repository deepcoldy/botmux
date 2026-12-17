import { readFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { posix } from 'node:path';
import type { WorkerConfig } from '../global-config.js';

export const DEFAULT_MIN_AVAILABLE_MEMORY_FRACTION = 0.25;
/** Upper bound for the fraction-derived default reserve. The reserve only has
 *  to cover spawning ONE worker — production measurement of ~200 live CLI
 *  workers showed RSS p99 ≈ 0.43 GiB / max ≈ 0.57 GiB, so 4 GiB already
 *  leaves ~7x headroom and the fraction must not grow with capacity. Without
 *  this cap a 248 GiB host demanded ~62 GiB free to start a single worker,
 *  rejecting spawns at 60 GiB available with zero PSI stall.
 *  The default reserve is min(cap, 25% of total) for the host and for finite
 *  cgroup limits (v1 or v2) alike: ≥16 GiB → 4 GiB, an 8 GiB box → 2 GiB.
 *  There is deliberately NO 4 GiB floor on the host path: on a sub-4 GiB VPS
 *  that floor exceeded the whole RAM, MemAvailable could never reach it, and
 *  every worker fork was rejected. The live PSI gate (maxMemoryFullAvg10)
 *  remains the signal for genuine host-wide contention. */
export const DEFAULT_MIN_AVAILABLE_MEMORY_CAP_BYTES = 4 * 1024 ** 3;
export const DEFAULT_MAX_MEMORY_FULL_AVG10 = 20;
/**
 * Edge-of-rejection band for worker admission: when available memory is below
 * the reserve by at most this fraction, the fork may reclaim idle workers and
 * retry once instead of being rejected immediately. PSI pressure never qualifies
 * for the marginal band (its avg10 window is ~10s, a 2s retry is meaningless).
 */
export const MARGINAL_AVAILABLE_MEMORY_MARGIN = 0.1;

export type MemoryMetricSource = 'host' | 'cgroup-v2' | 'cgroup-v1' | 'unavailable';

export interface CgroupMemoryBoundary {
  version: 1 | 2;
  totalMemoryBytes: number;
  availableMemoryBytes?: number;
  memoryFullAvg10?: number;
  cgroupPath: string;
}

export interface HostMemoryPressure {
  totalMemoryBytes: number;
  availableMemoryBytes?: number;
  memoryFullAvg10?: number;
  totalMemorySource: Exclude<MemoryMetricSource, 'unavailable'>;
  availableMemorySource: MemoryMetricSource;
  memoryFullAvg10Source: MemoryMetricSource;
  cgroupPath?: string;
  cgroupBoundaries?: CgroupMemoryBoundary[];
  /** Verified boundaries below hidden ancestors can veto admission without establishing effective headroom. */
  visibleCgroupBoundaries?: CgroupMemoryBoundary[];
  warnings: string[];
}

export interface ResolvedWorkerPressurePolicy {
  memoryAdmissionEnabled: boolean;
  minAvailableMemoryBytes: number;
  maxMemoryFullAvg10: number;
  sessionMemoryMaxBytes?: number;
  memoryAdmissionEnabledSource: 'default' | 'config';
  minAvailableMemorySource: 'default' | 'config';
  maxMemoryFullAvg10Source: 'default' | 'config';
}

export interface WorkerAdmissionDecision {
  allowed: boolean;
  reasons: string[];
  pressure: HostMemoryPressure;
  policy: ResolvedWorkerPressurePolicy;
}

interface MemoryPressureReadOptions {
  platform?: NodeJS.Platform;
  totalMemoryBytes?: number;
  readFile?: (path: string) => string;
  procRoot?: string;
  cgroupRoot?: string;
}

interface MountLocation {
  id: string;
  parentId: string;
  mountPoint: string;
}

interface CgroupMount extends MountLocation {
  root: string;
}

type CgroupMemoryResult =
  | { kind: 'none' | 'unlimited' }
  | { kind: 'unavailable'; warnings: string[]; visibleBoundaries?: CgroupMemoryBoundary[] }
  | { kind: 'finite'; boundaries: CgroupMemoryBoundary[]; warnings: string[] };

function parseMemAvailable(raw: string): number | undefined {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(raw);
  if (!match) return undefined;
  const kib = Number(match[1]);
  return Number.isSafeInteger(kib) ? kib * 1024 : undefined;
}

function parseMemoryFullAvg10(raw: string): number | undefined {
  const full = raw.split('\n').find(line => line.startsWith('full '));
  const match = full && /(?:^|\s)avg10=([0-9.]+)/.exec(full);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

function parseCgroupValue(raw: string): number | 'max' | undefined {
  const value = raw.trim();
  if (value === 'max') return 'max';
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * cgroup v1 reports "no limit" as the page-counter sentinel
 * 9223372036854771712 (= 2^63 - 4096), not a `max` token. It exceeds
 * Number.MAX_SAFE_INTEGER, so a plain Number()+isSafeInteger parse would
 * classify an unlimited hierarchy as a parse failure (degraded) instead of
 * unlimited — silently dropping host protection on every bare-metal v1 host.
 * Compare as BigInt and return 'max' for any sentinel-sized value.
 */
const CGROUP_V1_LIMIT_SENTINEL = 9223372036854771712n;

function parseV1ByteValue(raw: string): number | 'max' | undefined {
  const value = raw.trim();
  if (value === 'max') return 'max';
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = BigInt(value);
  if (parsed >= CGROUP_V1_LIMIT_SENTINEL) return 'max';
  return parsed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(parsed) : undefined;
}

function parseInactiveFile(raw: string, version: 1 | 2): number | undefined {
  // cgroup v1's memory.usage_in_bytes is hierarchical. On kernels that expose
  // both fields, `inactive_file` is local to this cgroup while
  // `total_inactive_file` includes descendants and therefore matches the usage
  // scope. Prefer the total only for v1; cgroup v2's `inactive_file` already
  // describes the current cgroup tree and has no standard total_* twin.
  const match = (version === 1 ? /^total_inactive_file\s+(\d+)$/m.exec(raw) : undefined)
    ?? /^inactive_file\s+(\d+)$/m.exec(raw);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parseUnifiedCgroupPath(raw: string): string | undefined {
  for (const line of raw.split('\n')) {
    const match = /^0::(\/.*)$/.exec(line);
    if (!match) continue;
    return match[1];
  }
  return undefined;
}

/**
 * Find the cgroup-v1 membership record whose hierarchy owns the memory
 * controller, e.g. `4:memory:/docker/demo` or `9:cpu,memory:/tenant/x`.
 * Named hierarchies (`1:name=systemd:/...`) and co-mounted controllers
 * without memory are ignored. An empty path means the cgroup root.
 */
function parseV1MemoryCgroupPath(raw: string): string | undefined {
  for (const line of raw.split('\n')) {
    const fields = line.split(':');
    if (fields.length !== 3) continue;
    const [hierarchyId, controllers, path] = fields;
    if (!/^\d+$/.test(hierarchyId) || hierarchyId === '0') continue;
    const hasMemory = controllers.split(',').some(controller => controller === 'memory');
    if (!hasMemory) continue;
    if (path === '') return '/';
    if (path.startsWith('/')) return path;
  }
  return undefined;
}

function decodeMountInfoPath(value: string): string {
  return value.replace(/\\(040|011|012|134)/g, (_, code: string) => {
    if (code === '040') return ' ';
    if (code === '011') return '\t';
    if (code === '012') return '\n';
    return '\\';
  });
}

function parseCgroupMounts(raw: string) {
  const v2: CgroupMount[] = [];
  const v1Memory: CgroupMount[] = [];
  const mountsByPoint = new Map<string, MountLocation[]>();
  const mountsById = new Map<string, MountLocation>();
  for (const line of raw.split('\n')) {
    const separator = line.indexOf(' - ');
    if (separator < 0) continue;
    const before = line.slice(0, separator).split(' ');
    const after = line.slice(separator + 3).split(' ');
    if (before.length < 5) continue;
    const mount = {
      id: before[0],
      parentId: before[1],
      root: decodeMountInfoPath(before[3]),
      mountPoint: posix.normalize(decodeMountInfoPath(before[4])),
    };
    const stack = mountsByPoint.get(mount.mountPoint);
    if (stack) stack.push(mount);
    else mountsByPoint.set(mount.mountPoint, [mount]);
    mountsById.set(mount.id, mount);
    if (after[0] === 'cgroup2') v2.push(mount);
    // The v1 superblock options contain the actual co-mounted controller names.
    if (after[0] === 'cgroup' && after[2]?.split(',').includes('memory')) v1Memory.push(mount);
  }
  return { v2, v1Memory, mountsByPoint, mountsById };
}

type CgroupMountTable = ReturnType<typeof parseCgroupMounts>;

function hasParentTraversal(path: string): boolean {
  return path.split('/').includes('..');
}

function isAtOrBelow(path: string, directory: string): boolean {
  return path === directory || path.startsWith(directory === '/' ? '/' : `${directory}/`);
}

function isVisibleMount(mount: MountLocation, table: CgroupMountTable): boolean {
  // A stacked mount has the covered mount as its parent. A higher mount on
  // this chain is expected only when the candidate was reached through it.
  let through: MountLocation | undefined;
  for (let current: MountLocation | undefined = mount; current; current = table.mountsById.get(current.parentId)) {
    const { id, parentId, mountPoint } = current;
    const siblings = table.mountsByPoint.get(mountPoint) ?? [];
    if (siblings.some(other => other.id !== id && (
      other.parentId === parentId || (other.parentId === id && other.id !== through?.id)
    ))) return false;
    if (id === parentId) break;
    const parent = table.mountsById.get(parentId);
    if (parent && mountPoint !== parent.mountPoint) {
      if (!isAtOrBelow(mountPoint, parent.mountPoint)) return false;
      for (let path = posix.dirname(mountPoint); path !== parent.mountPoint; path = posix.dirname(path)) {
        if (table.mountsByPoint.get(path)?.some(other => other.parentId === parentId)) return false;
      }
    }
    through = current;
  }
  return true;
}

function cgroupCandidates(
  membershipPath: string,
  mounts: CgroupMount[],
  fallbackRoot: string,
  table: CgroupMountTable,
): Array<{ directory: string; mountPoint: string; verified: boolean; hierarchyComplete: boolean }> {
  // /../ paths identify cgroups outside the process's namespace root. Keep
  // them from becoming apparent matches through path normalization.
  if (hasParentTraversal(membershipPath)) return [];
  membershipPath = posix.normalize(membershipPath);
  if (mounts.length === 0) {
    return [{
      directory: posix.join(fallbackRoot, membershipPath),
      mountPoint: fallbackRoot,
      verified: false,
      hierarchyComplete: false,
    }];
  }
  return mounts.flatMap(mount => {
    if (hasParentTraversal(mount.root) || !mount.root.startsWith('/') || !mount.mountPoint.startsWith('/')) return [];
    const root = posix.normalize(mount.root);
    if (!isAtOrBelow(membershipPath, root) || !isVisibleMount(mount, table)) return [];
    const directory = posix.join(mount.mountPoint, posix.relative(root, membershipPath));
    for (let path = directory; path !== mount.mountPoint; path = posix.dirname(path)) {
      if (table.mountsByPoint.has(path)) return [];
    }
    return [{ directory, mountPoint: mount.mountPoint, verified: true, hierarchyComplete: root === '/' }];
  }).sort((a, b) => Number(b.hierarchyComplete) - Number(a.hierarchyComplete));
}

interface CgroupFileNames {
  limit: string;
  current: string;
  stat: string;
  pressure: string;
}

const CGROUP_V2_FILES: CgroupFileNames = {
  limit: 'memory.max',
  current: 'memory.current',
  stat: 'memory.stat',
  pressure: 'memory.pressure',
};

const CGROUP_V1_FILES: CgroupFileNames = {
  limit: 'memory.limit_in_bytes',
  current: 'memory.usage_in_bytes',
  stat: 'memory.stat',
  pressure: 'memory.pressure',
};

function readBoundary(
  version: 1 | 2,
  directory: string,
  memoryMax: number,
  hostTotalMemoryBytes: number,
  readFile: (path: string) => string,
  warnings: string[],
  files: CgroupFileNames,
  requireWorkingSet: boolean,
): CgroupMemoryBoundary | undefined {
  if (memoryMax > hostTotalMemoryBytes) return undefined;
  let availableMemoryBytes: number | undefined;
  try {
    const current = parseCgroupValue(readFile(posix.join(directory, files.current)));
    if (typeof current === 'number') {
      let inactiveFile: number | undefined;
      try {
        inactiveFile = parseInactiveFile(readFile(posix.join(directory, files.stat)), version);
      } catch {}
      if (!requireWorkingSet || inactiveFile !== undefined || current === 0) {
        const workingSet = Math.max(0, current - Math.min(inactiveFile ?? 0, current));
        availableMemoryBytes = Math.max(0, Math.min(memoryMax, memoryMax - workingSet));
      }
    } else {
      warnings.push(`${directory}/${files.current} has no valid byte value`);
    }
  } catch (error) {
    warnings.push(`cannot read ${directory}/${files.current}: ${error instanceof Error ? error.message : String(error)}`);
  }

  // cgroup v1 has no standard per-cgroup PSI file (memory.pressure only exists
  // on v2 or on vendor kernels that backported it). Its absence is normal and
  // must NOT push a warning, and a finite v1 container must NOT fall back to
  // /proc/pressure/memory: that file reports host-wide stall, not the
  // container's, so a busy neighbour on the host would reject container spawns
  // that have ample headroom against their own limit.
  let memoryFullAvg10: number | undefined;
  try {
    memoryFullAvg10 = parseMemoryFullAvg10(readFile(posix.join(directory, files.pressure)));
    if (version === 2 && memoryFullAvg10 === undefined) {
      warnings.push(`${directory}/${files.pressure} has no valid full avg10 value`);
    }
  } catch (error) {
    if (version === 2) {
      warnings.push(`cannot read ${directory}/${files.pressure}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    version,
    totalMemoryBytes: memoryMax,
    ...(availableMemoryBytes !== undefined ? { availableMemoryBytes } : {}),
    ...(memoryFullAvg10 !== undefined ? { memoryFullAvg10 } : {}),
    cgroupPath: directory,
  };
}

/**
 * Prove that a cgroup-v2 mount point is the INITIAL hierarchy root rather
 * than a non-root cgroup presented as a mount root by a cgroup namespace or a
 * delegated bind mount. mountinfo's root field is `/` in both shapes, and a
 * namespace root can be a non-root cgroup whose parent never delegated the
 * memory controller (so `memory.max` is absent there too).
 *
 * The genuine v2 root lacks the non-root-only `cgroup.events` file (verified on
 * kernel 5.15: root has neither memory.max nor cgroup.events; a child cgroup
 * has cgroup.events even without the memory controller). Returns true only
 * when the probe read fails with ENOENT.
 */
function isProvenCgroupV2Root(directory: string, readFile: (path: string) => string): boolean {
  try {
    readFile(posix.join(directory, 'cgroup.events'));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}

function resolveCgroupMemoryHierarchy(
  version: 1 | 2,
  membershipPath: string,
  mounts: CgroupMount[],
  table: CgroupMountTable,
  fallbackRoot: string,
  hostTotalMemoryBytes: number,
  readFile: (path: string) => string,
  files: CgroupFileNames,
  parseLimit: (raw: string) => number | 'max' | undefined,
): CgroupMemoryResult {
  const unavailableWarnings: string[] = [];
  const visibleBoundaries: CgroupMemoryBoundary[] = [];
  const counterFiles = Object.values(files);
  for (const candidate of cgroupCandidates(membershipPath, mounts, fallbackRoot, table)) {
    const boundaries: CgroupMemoryBoundary[] = [];
    const warnings: string[] = [];
    const hierarchyComplete = candidate.hierarchyComplete && (version === 1
      || (!table.mountsByPoint.has(posix.join(candidate.mountPoint, 'cgroup.events'))
        && isProvenCgroupV2Root(candidate.mountPoint, readFile)));
    let directory = candidate.directory;
    let complete = true;
    while (isAtOrBelow(directory, candidate.mountPoint)) {
      let memoryMax: number | 'max' | undefined;
      try {
        if (!counterFiles.some(file => table.mountsByPoint.has(posix.join(directory, file)))) {
          memoryMax = parseLimit(readFile(posix.join(directory, files.limit)));
        }
      } catch (error) {
        // cgroup v2 exposes memory.max only on non-root cgroups. ENOENT at the
        // proven hierarchy root is normal, not missing pressure data. The
        // cgroup.events probe rules out a cgroup-namespace/delegated root that
        // is actually a non-root cgroup with hidden ancestor limits. Keep
        // partial/delegated hierarchies and every other read error on the
        // existing unavailable path; never substitute host metrics there.
        if (version === 2 && hierarchyComplete
          && directory === candidate.mountPoint
          && (error as NodeJS.ErrnoException)?.code === 'ENOENT') break;
        complete = false;
        warnings.push(`cannot read ${directory}/${files.limit}: ${error instanceof Error ? error.message : String(error)}`);
        if (directory === candidate.mountPoint) break;
        directory = posix.dirname(directory);
        continue;
      }
      if (memoryMax === undefined) {
        complete = false;
        warnings.push(`${directory}/${files.limit} has no valid byte value or max token`);
      } else if (typeof memoryMax === 'number') {
        const boundary = readBoundary(version, directory, memoryMax, hostTotalMemoryBytes, readFile, warnings, files, !hierarchyComplete);
        if (boundary) boundaries.push(boundary);
      }
      if (directory === candidate.mountPoint) break;
      directory = posix.dirname(directory);
    }
    if (boundaries.length > 0 && hierarchyComplete) return { kind: 'finite', boundaries, warnings };
    if (complete && hierarchyComplete) return { kind: 'unlimited' };
    if (candidate.verified) visibleBoundaries.push(...boundaries.filter(
      boundary => boundary.availableMemoryBytes !== undefined || boundary.memoryFullAvg10 !== undefined,
    ));
    if (!hierarchyComplete) warnings.push(`${candidate.mountPoint} does not expose the full cgroup-v${version} hierarchy`);
    unavailableWarnings.push(...warnings);
  }
  return {
    kind: 'unavailable',
    ...(visibleBoundaries.length > 0 && { visibleBoundaries }),
    warnings: unavailableWarnings.length > 0
      ? unavailableWarnings
      : [`cgroup-v${version} memory hierarchy could not be resolved`],
  };
}

function readCgroupV2MemoryPressure(
  hostTotalMemoryBytes: number,
  readFile: (path: string) => string,
  membershipRaw: string,
  table: CgroupMountTable,
  cgroupRoot: string,
): CgroupMemoryResult {
  const membershipPath = parseUnifiedCgroupPath(membershipRaw);
  if (!membershipPath) return { kind: 'none' };
  return resolveCgroupMemoryHierarchy(
    2, membershipPath, table.v2, table, cgroupRoot, hostTotalMemoryBytes, readFile,
    CGROUP_V2_FILES, parseCgroupValue,
  );
}

function readCgroupV1MemoryPressure(
  hostTotalMemoryBytes: number,
  readFile: (path: string) => string,
  membershipRaw: string,
  table: CgroupMountTable,
  cgroupRoot: string,
): CgroupMemoryResult {
  const membershipPath = parseV1MemoryCgroupPath(membershipRaw);
  if (!membershipPath) return { kind: 'none' };
  return resolveCgroupMemoryHierarchy(
    1, membershipPath, table.v1Memory, table, posix.join(cgroupRoot, 'memory'), hostTotalMemoryBytes, readFile,
    CGROUP_V1_FILES, parseV1ByteValue,
  );
}

function pressureFromBoundary(
  boundary: CgroupMemoryBoundary,
  boundaries: CgroupMemoryBoundary[] | undefined,
  warnings: string[],
): HostMemoryPressure {
  const cgroupSource: MemoryMetricSource = boundary.version === 2 ? 'cgroup-v2' : 'cgroup-v1';
  return {
    totalMemoryBytes: boundary.totalMemoryBytes,
    ...(boundary.availableMemoryBytes !== undefined ? { availableMemoryBytes: boundary.availableMemoryBytes } : {}),
    ...(boundary.memoryFullAvg10 !== undefined ? { memoryFullAvg10: boundary.memoryFullAvg10 } : {}),
    totalMemorySource: cgroupSource,
    availableMemorySource: boundary.availableMemoryBytes === undefined ? 'unavailable' : cgroupSource,
    memoryFullAvg10Source: boundary.memoryFullAvg10 === undefined ? 'unavailable' : cgroupSource,
    cgroupPath: boundary.cgroupPath,
    ...(boundaries && { cgroupBoundaries: boundaries }),
    warnings,
  };
}

function finiteCgroupPressure(result: Extract<CgroupMemoryResult, { kind: 'finite' }>): HostMemoryPressure {
  const initial = result.boundaries.reduce((selected, boundary) => (
    boundary.totalMemoryBytes < selected.totalMemoryBytes ? boundary : selected
  ));
  return pressureFromBoundary(initial, result.boundaries, result.warnings);
}

export function readHostMemoryPressure(options: MemoryPressureReadOptions = {}): HostMemoryPressure {
  const totalMemoryBytes = options.totalMemoryBytes ?? totalmem();
  const readFile = options.readFile ?? (path => readFileSync(path, 'utf8'));
  if ((options.platform ?? process.platform) !== 'linux') {
    return {
      totalMemoryBytes,
      totalMemorySource: 'host',
      availableMemorySource: 'unavailable',
      memoryFullAvg10Source: 'unavailable',
      warnings: ['memory pressure inspection is unavailable on this platform'],
    };
  }

  const procRoot = options.procRoot ?? '/proc';
  const cgroupRoot = options.cgroupRoot ?? '/sys/fs/cgroup';

  let membershipRaw: string;
  try {
    membershipRaw = readFile(posix.join(procRoot, 'self/cgroup'));
  } catch (error) {
    return {
      totalMemoryBytes,
      totalMemorySource: 'host',
      availableMemorySource: 'unavailable',
      memoryFullAvg10Source: 'unavailable',
      warnings: [`cannot read ${posix.join(procRoot, 'self/cgroup')}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  // mountinfo is read once and resolved against both hierarchy versions: a
  // pure v1 host has no `0::` record, while a hybrid host may expose a cgroup2
  // mount whose memory controller remains on v1 (memory.max then ENOENT).
  let mountinfo = '';
  try {
    mountinfo = readFile(posix.join(procRoot, 'self/mountinfo'));
  } catch {}
  const table = parseCgroupMounts(mountinfo);

  const v2 = readCgroupV2MemoryPressure(totalMemoryBytes, readFile, membershipRaw, table, cgroupRoot);
  if (v2.kind === 'finite') return finiteCgroupPressure(v2);
  const v1 = readCgroupV1MemoryPressure(totalMemoryBytes, readFile, membershipRaw, table, cgroupRoot);
  if (v1.kind === 'finite') return finiteCgroupPressure(v1);

  // No finite container limit. Read host-wide /proc metrics only when every
  // memory hierarchy that exists positively resolved to none/unlimited (bare
  // metal / unlimited cgroup, including the cgroup-v2 root without
  // memory.max). If ANY hierarchy merely degraded (kind 'unavailable' —
  // delegated mount, permission error, partial hierarchy, or a cgroup
  // namespace root that could not be proven to be the real root), host PSI must
  // NOT be substituted for the missing container signal: on a hybrid host the
  // unresolved v1 memory hierarchy may own the real limit, and a busy neighbour
  // on the host would reject container spawns with ample cgroup headroom.
  if (v2.kind === 'unavailable' || v1.kind === 'unavailable') {
    const visibleCgroupBoundaries = [
      ...(v2.kind === 'unavailable' ? v2.visibleBoundaries ?? [] : []),
      ...(v1.kind === 'unavailable' ? v1.visibleBoundaries ?? [] : []),
    ];
    const warnings = [
      ...(v2.kind === 'unavailable' ? v2.warnings : []),
      ...(v1.kind === 'unavailable' ? v1.warnings : []),
    ];
    return {
      totalMemoryBytes,
      totalMemorySource: 'host',
      availableMemorySource: 'unavailable',
      memoryFullAvg10Source: 'unavailable',
      ...(visibleCgroupBoundaries.length > 0 && { visibleCgroupBoundaries }),
      warnings: [...new Set(warnings)],
    };
  }

  const warnings: string[] = [];
  let availableMemoryBytes: number | undefined;
  let memoryFullAvg10: number | undefined;
  const meminfoPath = posix.join(procRoot, 'meminfo');
  const pressurePath = posix.join(procRoot, 'pressure/memory');
  try {
    availableMemoryBytes = parseMemAvailable(readFile(meminfoPath));
    if (availableMemoryBytes === undefined) warnings.push(`${meminfoPath} has no valid MemAvailable value`);
  } catch (error) {
    warnings.push(`cannot read ${meminfoPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    memoryFullAvg10 = parseMemoryFullAvg10(readFile(pressurePath));
    if (memoryFullAvg10 === undefined) warnings.push(`${pressurePath} has no valid full avg10 value`);
  } catch (error) {
    warnings.push(`cannot read ${pressurePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    totalMemoryBytes,
    ...(availableMemoryBytes !== undefined ? { availableMemoryBytes } : {}),
    ...(memoryFullAvg10 !== undefined ? { memoryFullAvg10 } : {}),
    totalMemorySource: 'host',
    availableMemorySource: availableMemoryBytes === undefined ? 'unavailable' : 'host',
    memoryFullAvg10Source: memoryFullAvg10 === undefined ? 'unavailable' : 'host',
    warnings,
  };
}

export function resolveWorkerPressurePolicy(
  config: WorkerConfig | undefined,
  totalMemoryBytes: number,
): ResolvedWorkerPressurePolicy {
  // Same formula for host RAM and finite cgroup limits — see the cap constant
  // for why there is neither an uncapped fraction nor a host-only floor.
  const defaultReserve = Math.min(
    DEFAULT_MIN_AVAILABLE_MEMORY_CAP_BYTES,
    Math.max(1, Math.ceil(totalMemoryBytes * DEFAULT_MIN_AVAILABLE_MEMORY_FRACTION)),
  );
  return {
    memoryAdmissionEnabled: config?.memoryAdmissionEnabled !== false,
    minAvailableMemoryBytes: config?.minAvailableMemoryBytes ?? defaultReserve,
    maxMemoryFullAvg10: config?.maxMemoryFullAvg10 ?? DEFAULT_MAX_MEMORY_FULL_AVG10,
    ...(config?.sessionMemoryMaxBytes !== undefined
      ? { sessionMemoryMaxBytes: config.sessionMemoryMaxBytes }
      : {}),
    memoryAdmissionEnabledSource: config?.memoryAdmissionEnabled === undefined ? 'default' : 'config',
    minAvailableMemorySource: config?.minAvailableMemoryBytes === undefined ? 'default' : 'config',
    maxMemoryFullAvg10Source: config?.maxMemoryFullAvg10 === undefined ? 'default' : 'config',
  };
}

export function evaluateWorkerAdmission(
  pressure: HostMemoryPressure,
  config?: WorkerConfig,
): WorkerAdmissionDecision {
  const boundaries = pressure.cgroupBoundaries ?? pressure.visibleCgroupBoundaries;
  if (!boundaries || boundaries.length === 0) {
    const policy = resolveWorkerPressurePolicy(config, pressure.totalMemoryBytes);
    const reasons = evaluatePressureReasons(pressure, policy);
    return { allowed: reasons.length === 0, reasons, pressure, policy };
  }

  const evaluated = boundaries.map(boundary => {
    const candidate = pressureFromBoundary(boundary, pressure.cgroupBoundaries, pressure.warnings);
    const policy = resolveWorkerPressurePolicy(config, boundary.totalMemoryBytes);
    const availableScore = boundary.availableMemoryBytes === undefined
      ? Number.POSITIVE_INFINITY
      : (boundary.availableMemoryBytes - policy.minAvailableMemoryBytes) / Math.max(1, policy.minAvailableMemoryBytes);
    const psiScore = boundary.memoryFullAvg10 === undefined
      ? Number.NEGATIVE_INFINITY
      : boundary.memoryFullAvg10 - policy.maxMemoryFullAvg10;
    return { candidate, policy, availableScore, psiScore };
  });
  const available = evaluated.reduce((selected, value) => (
    value.availableScore < selected.availableScore ? value : selected
  ));
  const psi = evaluated.reduce((selected, value) => value.psiScore > selected.psiScore ? value : selected);
  const availableReasons = evaluateAvailableReason(available.candidate, available.policy);
  const psiReasons = evaluatePsiReason(psi.candidate, psi.policy);
  const reasons = [...availableReasons, ...psiReasons];
  if (!pressure.cgroupBoundaries && reasons.length === 0) {
    return { allowed: true, reasons, pressure, policy: resolveWorkerPressurePolicy(config, pressure.totalMemoryBytes) };
  }
  const selected = !pressure.cgroupBoundaries && availableReasons.length === 0 ? psi : available;
  const availablePressure = pressure.cgroupBoundaries || availableReasons.length > 0 ? available.candidate : undefined;
  const psiPressure = pressure.cgroupBoundaries || psiReasons.length > 0 ? psi.candidate : undefined;
  const effectivePressure: HostMemoryPressure = {
    ...selected.candidate,
    ...(pressure.visibleCgroupBoundaries && { visibleCgroupBoundaries: pressure.visibleCgroupBoundaries }),
    ...(availablePressure?.availableMemoryBytes !== undefined
      ? {
          availableMemoryBytes: availablePressure.availableMemoryBytes,
          availableMemorySource: availablePressure.availableMemorySource,
        }
      : { availableMemoryBytes: undefined, availableMemorySource: 'unavailable' as const }),
    ...(psiPressure?.memoryFullAvg10 !== undefined
      ? {
          memoryFullAvg10: psiPressure.memoryFullAvg10,
          memoryFullAvg10Source: psiPressure.memoryFullAvg10Source,
        }
      : { memoryFullAvg10: undefined, memoryFullAvg10Source: 'unavailable' as const }),
  };
  return {
    allowed: reasons.length === 0,
    reasons,
    pressure: effectivePressure,
    policy: selected.policy,
  };
}

function evaluateAvailableReason(
  pressure: HostMemoryPressure,
  policy: ResolvedWorkerPressurePolicy,
): string[] {
  if (!policy.memoryAdmissionEnabled
    || pressure.availableMemoryBytes === undefined
    || pressure.availableMemoryBytes >= policy.minAvailableMemoryBytes) return [];
  return [
    `available memory ${formatMemoryBytes(pressure.availableMemoryBytes)} is below the reserved `
    + `${formatMemoryBytes(policy.minAvailableMemoryBytes)}`,
  ];
}

function evaluatePsiReason(
  pressure: HostMemoryPressure,
  policy: ResolvedWorkerPressurePolicy,
): string[] {
  if (!policy.memoryAdmissionEnabled
    || pressure.memoryFullAvg10 === undefined
    || pressure.memoryFullAvg10 < policy.maxMemoryFullAvg10) return [];
  return [
    `memory full PSI avg10 ${pressure.memoryFullAvg10.toFixed(2)}% reached `
    + `${policy.maxMemoryFullAvg10.toFixed(2)}%`,
  ];
}

function evaluatePressureReasons(
  pressure: HostMemoryPressure,
  policy: ResolvedWorkerPressurePolicy,
): string[] {
  return [...evaluateAvailableReason(pressure, policy), ...evaluatePsiReason(pressure, policy)];
}

/**
 * Process-env knobs for the worker pressure policy. The global config file is
 * the supported configuration surface for real deployments; these exist for
 * ephemeral harnesses (the Midscene Feishu E2E runner) where the production
 * default reserve falsely blocks lightweight mock-LLM workers on a CI runner
 * already running Chromium and a dozen test daemons. Unset variables change
 * nothing, so production defaults stay byte-for-byte identical.
 */
export const WORKER_MEMORY_ADMISSION_ENABLED_ENV = 'BOTMUX_WORKER_MEMORY_ADMISSION_ENABLED';
export const WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV = 'BOTMUX_WORKER_MIN_AVAILABLE_MEMORY_MIB';

const TRUTHY_ENV = new Set(['1', 'true', 'yes', 'on']);
const FALSY_ENV = new Set(['0', 'false', 'no', 'off']);

/**
 * Read the env-only worker admission overrides. An explicitly set but invalid
 * value is a configuration error and throws rather than silently falling back
 * to a reserve the operator believed they had changed.
 */
export function parseWorkerAdmissionEnv(
  env: NodeJS.ProcessEnv = process.env,
): WorkerConfig {
  const overrides: WorkerConfig = {};
  const enabledRaw = env[WORKER_MEMORY_ADMISSION_ENABLED_ENV]?.trim().toLowerCase();
  if (enabledRaw !== undefined && enabledRaw !== '') {
    if (TRUTHY_ENV.has(enabledRaw)) overrides.memoryAdmissionEnabled = true;
    else if (FALSY_ENV.has(enabledRaw)) overrides.memoryAdmissionEnabled = false;
    else {
      throw new Error(
        `Invalid ${WORKER_MEMORY_ADMISSION_ENABLED_ENV}=${env[WORKER_MEMORY_ADMISSION_ENABLED_ENV]}: `
        + 'expected one of true/false/1/0/yes/no/on/off',
      );
    }
  }
  const mibRaw = env[WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]?.trim();
  if (mibRaw !== undefined && mibRaw !== '') {
    const mib = Number(mibRaw);
    if (!Number.isSafeInteger(mib) || mib <= 0) {
      throw new Error(
        `Invalid ${WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV}=${env[WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]}: `
        + 'expected a positive integer number of MiB',
      );
    }
    const bytes = mib * 1024 * 1024;
    // The MiB integer itself may be safe while its byte product is not
    // (e.g. 8589934592 MiB === 2^53 bytes), which would silently lose precision.
    if (!Number.isSafeInteger(bytes)) {
      throw new Error(
        `Invalid ${WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV}=${env[WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]}: `
        + 'value is too large when converted to bytes',
      );
    }
    overrides.minAvailableMemoryBytes = bytes;
  }
  return overrides;
}

/**
 * Layer process-env overrides on top of the file config. Env wins per key;
 * with no env knobs set the original config reference is returned untouched.
 */
export function resolveWorkerAdmissionConfig(
  config: WorkerConfig | undefined,
  env?: NodeJS.ProcessEnv,
): WorkerConfig | undefined {
  const overrides = parseWorkerAdmissionEnv(env);
  if (Object.keys(overrides).length === 0) return config;
  return { ...config, ...overrides };
}

export function checkWorkerAdmission(
  config?: WorkerConfig,
  options: MemoryPressureReadOptions = {},
): WorkerAdmissionDecision {
  if (config?.memoryAdmissionEnabled === false) {
    return evaluateWorkerAdmission({
      totalMemoryBytes: options.totalMemoryBytes ?? totalmem(),
      totalMemorySource: 'host',
      availableMemorySource: 'unavailable',
      memoryFullAvg10Source: 'unavailable',
      warnings: [],
    }, config);
  }
  return evaluateWorkerAdmission(readHostMemoryPressure(options), config);
}

/**
 * Admission tiers for a (possibly rejected) decision:
 *  - `allowed`: proceed with the fork.
 *  - `marginal`: rejected ONLY by the available-memory dimension and the
 *    shortfall is within {@link MARGINAL_AVAILABLE_MEMORY_MARGIN} of the reserve;
 *    the caller may reclaim idle workers, wait briefly and re-check once.
 *  - `hard`: PSI pressure is active (its 10s window makes a 2s retry pointless),
 *    the memory shortfall exceeds the marginal band, or the rejection cannot be
 *    attributed to a recoverable memory shortfall — reject immediately.
 */
export type WorkerAdmissionTier = 'allowed' | 'marginal' | 'hard';

export function tierWorkerAdmission(decision: WorkerAdmissionDecision): WorkerAdmissionTier {
  if (decision.allowed) return 'allowed';
  // PSI hit (alone or together with the memory dimension) is always hard.
  if (evaluatePsiReason(decision.pressure, decision.policy).length > 0) return 'hard';
  if (evaluateAvailableReason(decision.pressure, decision.policy).length === 0) return 'hard';
  const available = decision.pressure.availableMemoryBytes ?? 0;
  const marginalFloor = decision.policy.minAvailableMemoryBytes * (1 - MARGINAL_AVAILABLE_MEMORY_MARGIN);
  return available >= marginalFloor ? 'marginal' : 'hard';
}

export function formatMemoryBytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}
