/**
 * Cross-process registry of managed TRAE runtimes sharing one physical skills
 * cache domain (see traex-runtime-domain.ts).
 *
 * The registry is the ONLY authority for "may a new CLI of content X start
 * while old runtimes are alive". It is deliberately small and updated only
 * inside a short flock(2) critical section:
 *
 *   - same domain + same content  -> allowed to run in parallel
 *   - same domain + different/unknown content -> blocked until the old
 *     runtime proves it exited
 *   - lock/read/write failure -> fail closed (never "assume compatible")
 *
 * Occupancy outlives a daemon crash. A daemon restart must not delete a record
 * that may still describe a live CLI: release requires the recorded CLI/worker
 * to be provably gone, not merely absent from one scan. On platforms without a
 * provable process-birth source, the lease + `kill(pid, 0)` policy is used and
 * an unprovable record keeps occupying the domain.
 */
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { PROCESS_TABLE_MAX_BUFFER } from '../utils/exec-limits.js';
import { withExclusiveFileLock, withExclusiveFileLockAsync } from '../utils/file-flock.js';
import { logger } from '../utils/logger.js';
import { pidNotProvablyGone } from '../utils/process-alive.js';
import {
  findProcessesRunningUnder,
  isLinuxZombie,
  readLinuxBootIdentity,
  readProcessStartIdentity,
} from '../utils/process-identity.js';
import {
  TRAEX_RUNTIME_LOCK_TIMEOUT_MS,
  type TraexRuntimeDomain,
} from './traex-runtime-domain.js';

export const TRAEX_RUNTIME_REGISTRY_VERSION = 1;
const TRAEX_LEGACY_MIRROR_RETRY_MS = 100;
/**
 * Backoff for in-critical-section retries that restore the legacy mirror after
 * a primary removal failure which followed the mirror-first delete. The mirror
 * row is already gone on disk, but this callback still holds the legacy flock,
 * so old-protocol workers cannot enter the legacy registry while the repair
 * runs. The retry is UNBOUNDED (capped per-attempt delay): ending the call and
 * releasing the locks while the barrier is still missing would reopen the
 * first-failure window, and a bounded attempt count only delays it. The call
 * stays fail-closed until the barrier is durably restored; the next release's
 * drift reconciliation additionally covers crash/persistent residue.
 */
const TRAEX_RELEASE_ROLLBACK_RETRY_BASE_MS = 25;
const TRAEX_RELEASE_ROLLBACK_RETRY_MAX_MS = 1_000;
/** A starting/running occupant renews this lease. It is only used where the
 *  process-birth source is unavailable; on Linux pid+starttime is authoritative. */
export const TRAEX_RUNTIME_LEASE_MS = 60_000;
/** A `starting` reservation whose worker died before attaching a CLI is only
 *  dropped after this grace, and only when no process runs from its snapshot.
 *  The grace covers a forked launcher that has not exec'd yet. */
export const TRAEX_STARTING_ORPHAN_GRACE_MS = 10 * 60_000;
/** An adopted/reattached runtime has no snapshot dir; its conservative proof is
 *  the install release dir. It gets a longer grace because the install dir is
 *  shared by unrelated processes. */
export const TRAEX_OCCUPANCY_ORPHAN_GRACE_MS = 30 * 60_000;

export type TraexOccupantPhase = 'starting' | 'running' | 'draining';

/** In-process settlement fence, checked under the registry lock immediately
 * before removal. Not persisted or accepted from an external request. */
export interface TraexReleaseFence {
  isCurrent?: () => boolean;
  onReleased?: () => void;
}

export interface TraexRuntimeOccupant {
  occupantId: string;
  /** `''` means the content identity could not be proven. Unknown is never
   *  compatible with anything — it blocks like a different version. */
  comboKey: string;
  /** Cheap filesystem signature of the install entry used for a daemon-side
   *  pre-check. It is NOT the authority: only `comboKey` (content) decides the
   *  worker gate. Equal signatures merely avoid a pointless defer. */
  installSignature?: string;
  snapshotDir?: string;
  /** Diagnostics only (never part of the compatibility decision): the bot
   *  session that owns this runtime, so a blocked start can name the session
   *  the operator should suspend. */
  sessionId?: string;
  larkAppId?: string;
  /** Install release dir for an occupancy-only record (no snapshot). Used only
   *  as the conservative "is any writer still running from here" scan path. */
  traexPath?: string;
  /** Coordinated new-exec domain identity persisted with the record. */
  ownershipDomainKey?: string;
  phase: TraexOccupantPhase;
  workerPid: number;
  workerStart?: string;
  daemonPid: number;
  daemonStart?: string;
  cliPid?: number;
  cliStart?: string;
  bootId?: string;
  /** The operator pinned this runtime to an explicit old executable. It still
   *  occupies the domain and passes the gate; it is never auto-switched. */
  fixedPath?: boolean;
  /** Registered from an already-alive runtime this worker did not exec
   *  (adopt/reattach/endpoint). It is never superseded by a later new exec from
   *  the same worker pid: it describes a different process. */
  occupancyOnly?: boolean;
  /** This row was synthesized by `seedRegistryFromLegacy` from a synthetic
   *  `.botmux-relocated:` legacy mirror row left by a mirror-first crash (or a
   *  persistently failing relocated write). The legacy mirror wire format omits
   *  CLI/snapshot/release identities, so the row has no `cliPid` and no scan
   *  path of its own. It converges only through
   *  `reconcileMirrorOnlyResidues` (provably dead worker + occupancy grace +
   *  definitively empty shared writer scan); the ordinary liveness/prune path
   *  deliberately keeps it because a dead worker does not prove the CLI gone. */
  mirrorOnly?: true;
  /** Leaf death was reported, but teardown could not prove that its process
   *  group (including ordinary tool descendants) is gone. */
  deathUnproven?: true;
  createdAt: number;
  heartbeatAt: number;
  leaseUntil: number;
}

interface TraexRuntimeRegistryFile {
  version: number;
  occupants: TraexRuntimeOccupant[];
}

export interface TraexStartRequest {
  occupantId: string;
  comboKey: string;
  /** Snapshot rows independently verified by the gate as differing ONLY in
   * installation JSON whitespace. Transient admission proof, not persisted
   * identity; never supplied by an unverified process/IPC observation.
   * `isCurrent` is evaluated inside the registry lock and may re-hash bytes
   * (stat stamps alone cannot detect a same-size rewrite on coarse clocks). */
  formatCompatibleSnapshots?: readonly { occupantId: string; comboKey: string; snapshotDir: string; isCurrent: () => boolean | Promise<boolean> }[];
  installSignature?: string;
  /** Diagnostics only: owning bot session, persisted so blocker hints can name
   *  the exact `botmux suspend <sessionId>` target. */
  sessionId?: string;
  larkAppId?: string;
  /** Private snapshot directory this runtime execs from, when one is used.
   *  Recorded at `starting` so a daemon crash before `markRunning` can still be
   *  reconciled by scanning for a live process under it. */
  snapshotDir?: string;
  /** Release dir this occupancy-only runtime was observed at. */
  traexPath?: string;
  ownershipDomainKey?: string;
  workerPid: number;
  workerStart?: string;
  daemonPid: number;
  daemonStart?: string;
  /** A target CLI pid already known at registration (adopt/reattach). Writing
   *  it here instead of waiting for `markRunning` gives a later prune a real
   *  process to judge. Only pass it when the pid is proven to be the CLI. */
  cliPid?: number;
  cliStart?: string;
  fixedPath?: boolean;
  /** Register occupancy without demanding compatibility. Used ONLY for runtimes
   *  that are already alive and were not started by this worker
   *  (adopt/reattach/existing endpoint). New execs must NOT set this; the
   *  worker's wrapper/forge modes do not register an occupant at all. */
  force?: boolean;
  /** Cohort-following only: if the domain is empty after dead-record pruning,
   *  return `domain-empty` instead of registering this (older) content. This
   *  closes the race where the last followed runtime exits between the blocker
   *  snapshot and the reservation, so the caller retries with current disk
   *  content instead of pinning the domain to a stale version. */
  requireExistingOccupants?: true;
  /** Marks the record as an already-alive runtime (see TraexRuntimeOccupant). */
  occupancyOnly?: boolean;
  now?: number;
  /**
   * Shared install/publish roots that mirror-only crash residues may have been
   * running from when their per-row snapshot/release path was lost in the
   * mirror-first window. `reconcileMirrorOnlyResidues` scans these for live
   * writer images before reclaiming a `mirrorOnly` row. Production callers pass
   * the content-addressed snapshot root and the resolved release tree; tests
   * pass temp publish roots. Omitted/empty means no usable scan path, so such
   * residues keep blocking conservatively.
   */
  mirrorResidueScanPaths?: readonly string[];
}

export interface TraexRuntimeBlocker {
  occupantId: string;
  comboKey: string;
  phase: TraexOccupantPhase;
  fixedPath: boolean;
  pid?: number;
  /** Diagnostics only: owning bot session/app so the caller can render an
   *  actionable `botmux suspend <sessionId>` hint. */
  sessionId?: string;
  larkAppId?: string;
  /** Verified snapshot dir this blocker runs from, when known. Used by
   *  cohort-following to locate the exact content to follow. */
  snapshotDir?: string;
}

export type TraexGateDecision =
  | { decision: 'start'; occupantId: string; pruned: string[] }
  | { decision: 'blocked'; blockers: TraexRuntimeBlocker[]; pruned: string[] }
  /** A follow attempt entered the critical section but the last occupant had
   *  already exited; the caller must re-request with the current disk content. */
  | { decision: 'domain-empty'; pruned: string[] }
  /** The gate could not be consulted. Callers MUST refuse to start. */
  | { decision: 'error'; reason: 'lock-timeout' | 'lock-unavailable' | 'lock-error' | 'registry-corrupt' | 'registry-unreadable'; detail?: string };

type ReadResult =
  | { kind: 'ok'; registry: TraexRuntimeRegistryFile }
  | { kind: 'corrupt'; detail: string }
  | { kind: 'unreadable'; detail: string };

type SeedResult =
  | {
      kind: 'ok';
      legacyOccupantIds: ReadonlySet<string>;
      protectedOccupantIds: ReadonlySet<string>;
      /** Full occupant ids of the synthetic `.botmux-relocated:` mirror rows
       *  present in the legacy file at seed time. */
      mirrorIds: ReadonlySet<string>;
    }
  | { kind: 'corrupt'; detail: string }
  | { kind: 'unreadable'; detail: string };

function emptyRegistry(): TraexRuntimeRegistryFile {
  return { version: TRAEX_RUNTIME_REGISTRY_VERSION, occupants: [] };
}

function readRegistry(domain: TraexRuntimeDomain): ReadResult {
  let raw: string;
  try {
    raw = readFileSync(domain.registryPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'ok', registry: emptyRegistry() };
    return { kind: 'unreadable', detail: errorText(err) };
  }
  return parseRegistry(raw);
}

function parseRegistry(raw: string): ReadResult {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return { kind: 'corrupt', detail: 'not an object' };
    const occupants = (parsed as { occupants?: unknown }).occupants;
    if (!Array.isArray(occupants)) return { kind: 'corrupt', detail: 'occupants is not an array' };
    const cleaned: TraexRuntimeOccupant[] = [];
    for (let index = 0; index < occupants.length; index += 1) {
      const occupant = normalizeOccupant(occupants[index]);
      // A row we cannot parse may still describe a live writer. Dropping it
      // would make the domain look empty and let an incompatible runtime
      // start, so the whole registry is treated as corrupt and the gate fails
      // closed until the row is repaired or its owner releases it.
      if (!occupant) {
        return { kind: 'corrupt', detail: `occupant ${index} cannot be normalized` };
      }
      cleaned.push(occupant);
    }
    return { kind: 'ok', registry: { version: TRAEX_RUNTIME_REGISTRY_VERSION, occupants: cleaned } };
  } catch (err) {
    return { kind: 'corrupt', detail: errorText(err) };
  }
}

function normalizeOccupant(value: unknown): TraexRuntimeOccupant | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.occupantId !== 'string' || v.occupantId.length === 0) return undefined;
  if (typeof v.workerPid !== 'number' || !Number.isSafeInteger(v.workerPid)) return undefined;
  if (typeof v.daemonPid !== 'number' || !Number.isSafeInteger(v.daemonPid)) return undefined;
  const phase = v.phase === 'starting' || v.phase === 'running' || v.phase === 'draining'
    ? v.phase
    : 'starting';
  return {
    occupantId: v.occupantId,
    comboKey: typeof v.comboKey === 'string' ? v.comboKey : '',
    ...(typeof v.installSignature === 'string' ? { installSignature: v.installSignature } : {}),
    ...(typeof v.snapshotDir === 'string' ? { snapshotDir: v.snapshotDir } : {}),
    ...(typeof v.traexPath === 'string' ? { traexPath: v.traexPath } : {}),
    ...(typeof v.ownershipDomainKey === 'string' ? { ownershipDomainKey: v.ownershipDomainKey } : {}),
    ...(typeof v.sessionId === 'string' ? { sessionId: v.sessionId } : {}),
    ...(typeof v.larkAppId === 'string' ? { larkAppId: v.larkAppId } : {}),
    phase,
    workerPid: v.workerPid,
    ...(typeof v.workerStart === 'string' ? { workerStart: v.workerStart } : {}),
    daemonPid: v.daemonPid,
    ...(typeof v.daemonStart === 'string' ? { daemonStart: v.daemonStart } : {}),
    ...(typeof v.cliPid === 'number' ? { cliPid: v.cliPid } : {}),
    ...(typeof v.cliStart === 'string' ? { cliStart: v.cliStart } : {}),
    ...(typeof v.bootId === 'string' ? { bootId: v.bootId } : {}),
    ...(v.fixedPath === true ? { fixedPath: true } : {}),
    ...(v.occupancyOnly === true ? { occupancyOnly: true } : {}),
    ...(v.mirrorOnly === true ? { mirrorOnly: true } : {}),
    ...(v.deathUnproven === true ? { deathUnproven: true } : {}),
    createdAt: typeof v.createdAt === 'number' ? v.createdAt : 0,
    heartbeatAt: typeof v.heartbeatAt === 'number' ? v.heartbeatAt : 0,
    leaseUntil: typeof v.leaseUntil === 'number' ? v.leaseUntil : 0,
  };
}

function writeRegistry(domain: TraexRuntimeDomain, registry: TraexRuntimeRegistryFile): void {
  atomicWriteFileSync(domain.registryPath, JSON.stringify(registry), {
    mode: 0o600,
    durable: true,
    followTargetSymlink: false,
  });
}

/**
 * Legacy rows are still coordinated by their WORKER. Keep those workers as
 * blockers even when their recorded CLI has exited; the normal relocated
 * liveness path deliberately prefers the CLI and would otherwise drop them.
 */
function legacyOccupantState(occupants: readonly TraexRuntimeOccupant[]): {
  legacyOccupantIds: ReadonlySet<string>;
  protectedOccupantIds: ReadonlySet<string>;
} {
  const legacyOccupantIds = new Set(occupants.map(occupant => occupant.occupantId));
  const protectedOccupantIds = new Set<string>();
  for (const occupant of occupants) {
    if (pidLiveness(occupant.workerPid, occupant.workerStart) !== 'dead') {
      protectedOccupantIds.add(occupant.occupantId);
    }
  }
  return { legacyOccupantIds, protectedOccupantIds };
}

/** Synthetic legacy rows make relocated occupants visible to old workers. */
const TRAEX_LEGACY_MIRROR_PREFIX = '.botmux-relocated:';
function isLegacyMirror(occupant: TraexRuntimeOccupant): boolean {
  return occupant.occupantId.startsWith(TRAEX_LEGACY_MIRROR_PREFIX);
}

/**
 * Seed or merge the legacy in-skills registry under BOTH domain locks.
 *
 * The new lock prevents another relocated registration from being clobbered;
 * the legacy lock excludes old workers while their file is read and merged.
 * Valid legacy rows replace same-id migrated copies (the old worker
 * may have attached a CLI or refreshed its record), while new-only occupants
 * remain untouched. Consequently a retained live legacy row is an actual gate
 * blocker, not merely a file left on disk.
 *
 * A missing legacy registry needs no migration. Any existing legacy file that
 * cannot be read, parsed, normalized or merged fails closed, whether or not a
 * relocated registry already exists. The merge precedes mirror publication, so
 * the dead-worker/live-CLI handoff remains represented in both generations.
 */
function seedRegistryFromLegacy(domain: TraexRuntimeDomain): SeedResult {
  if (!existsSync(domain.legacyRegistryPath)) {
    return { kind: 'ok', ...legacyOccupantState([]), mirrorIds: new Set<string>() };
  }
  let raw: string;
  try {
    raw = readFileSync(domain.legacyRegistryPath, 'utf8');
  } catch (err) {
    return { kind: 'unreadable', detail: `legacy registry: ${errorText(err)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { kind: 'corrupt', detail: `legacy registry: ${errorText(err)}` };
  }
  if (!parsed || typeof parsed !== 'object'
    || (parsed as { version?: unknown }).version !== TRAEX_RUNTIME_REGISTRY_VERSION
    || !Array.isArray((parsed as { occupants?: unknown }).occupants)) {
    return { kind: 'corrupt', detail: 'legacy registry is not a version-1 object with an occupants array' };
  }
  const legacy = parseRegistry(raw);
  if (legacy.kind !== 'ok') return legacy;
  const mirrorOccupants = legacy.registry.occupants.filter(isLegacyMirror);
  const legacyOccupants = legacy.registry.occupants.filter(occupant => !isLegacyMirror(occupant));
  const relocated = readRegistry(domain);
  if (relocated.kind !== 'ok') return relocated;
  const recoveredMirrors: TraexRuntimeOccupant[] = [];
  // Primary rows an older release already seeded from these mirrors without the
  // `mirrorOnly` marker; they are tagged in the merge write below so the new
  // bounded reclamation can converge the existing #4576现场 after upgrade.
  const migratedMarkerIds = new Set<string>();
  for (const mirror of mirrorOccupants) {
    const occupantId = mirror.occupantId.slice(TRAEX_LEGACY_MIRROR_PREFIX.length);
    if (!occupantId) return { kind: 'corrupt', detail: 'legacy mirror has an empty occupant identity' };
    const existing = relocated.registry.occupants.find(occupant => occupant.occupantId === occupantId);
    if (existing) {
      if (isLegacyMirrorResidueRow(existing, mirror)) migratedMarkerIds.add(occupantId);
      continue;
    }
    // Mirror-first acquisition can crash before the relocated write. Recover
    // the possible already-live writer as UNKNOWN rather than silently dropping
    // the only surviving blocker. The row is tagged `mirrorOnly`: it carries
    // the crashed worker's pid/birth and the original registration timestamp
    // but no CLI/path identity, so the ordinary liveness/prune path conservatively
    // keeps it and `reconcileMirrorOnlyResidues` gives it a bounded exit once
    // the worker is provably dead, the occupancy grace elapsed and the shared
    // publish roots scan empty. A release crash can use the same seed path: its
    // release retry now finds and removes a recovered row that still carries a
    // CLI identity from the primary (the marker only applies to mirror-only
    // syntheses).
    recoveredMirrors.push({
      ...mirror,
      occupantId,
      comboKey: '',
      phase: 'running',
      occupancyOnly: true,
      mirrorOnly: true,
    });
  }
  const legacyIds = new Set(legacyOccupants.map(occupant => occupant.occupantId));
  try {
    writeRegistry(domain, {
      version: TRAEX_RUNTIME_REGISTRY_VERSION,
      occupants: [
        ...relocated.registry.occupants
          .filter(occupant => !legacyIds.has(occupant.occupantId))
          .map(occupant => (
            migratedMarkerIds.has(occupant.occupantId)
              ? { ...occupant, mirrorOnly: true as const }
              : occupant
          )),
        ...legacyOccupants,
        ...recoveredMirrors,
      ],
    });
  } catch (err) {
    return { kind: 'unreadable', detail: `legacy registry merge failed: ${errorText(err)}` };
  }
  return {
    kind: 'ok',
    ...legacyOccupantState(legacyOccupants),
    mirrorIds: new Set(mirrorOccupants.map((occupant) => occupant.occupantId)),
  };
}

/**
 * Keep old workers blocked while any relocated occupant may still write.
 *
 * Real legacy rows retain their original IDs and content. Every relocated-only
 * occupant gets a synthetic UNKNOWN row instead: old workers therefore refuse
 * every start during the mixed-version window, including same-content starts.
 * This is deliberately conservative and avoids needing to mirror later content
 * downgrades or death evidence. Mirror rows omit CLI/snapshot/boot identities,
 * so an old worker cannot prune one after worker death and accidentally expose
 * a surviving writer; the next relocated acquire/release rewrites the mirror.
 *
 * Only acquire/release write this JSON. Heartbeats remain relocated, preserving
 * #4071's idle-watcher fix. The lock file itself is never unlinked: unlinking a
 * held flock lets the next opener lock a different inode at the same path.
 */
function writeLegacyMirror(
  domain: TraexRuntimeDomain,
  occupants: readonly TraexRuntimeOccupant[],
  legacyOccupantIds: ReadonlySet<string>,
): void {
  const legacyRows = occupants.filter(occupant => legacyOccupantIds.has(occupant.occupantId));
  const mirrorRows: TraexRuntimeOccupant[] = occupants
    .filter(occupant => !legacyOccupantIds.has(occupant.occupantId))
    .map(occupant => ({
      occupantId: `${TRAEX_LEGACY_MIRROR_PREFIX}${occupant.occupantId}`,
      comboKey: '',
      phase: 'running',
      workerPid: occupant.workerPid,
      ...(occupant.workerStart ? { workerStart: occupant.workerStart } : {}),
      daemonPid: occupant.daemonPid,
      ...(occupant.daemonStart ? { daemonStart: occupant.daemonStart } : {}),
      occupancyOnly: true,
      createdAt: occupant.createdAt,
      heartbeatAt: occupant.heartbeatAt,
      leaseUntil: occupant.leaseUntil,
    }));
  const registry: TraexRuntimeRegistryFile = {
    version: TRAEX_RUNTIME_REGISTRY_VERSION,
    occupants: [...legacyRows, ...mirrorRows],
  };
  if (registry.occupants.length === 0) {
    try {
      unlinkSync(domain.legacyRegistryPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    return;
  }
  atomicWriteFileSync(domain.legacyRegistryPath, JSON.stringify(registry), {
    mode: 0o600,
    durable: true,
    followTargetSymlink: false,
  });
}

export type OccupantLiveness = 'alive' | 'dead' | 'unknown';

/**
 * Is the process a record names still the same process?
 *
 * A recorded birth token that no longer matches is a reused pid: the original
 * process is gone. When no birth token can be read (macOS, permission), the
 * answer is `unknown` — never `dead` — unless the lease has also expired.
 */
function pidLiveness(pid: number | undefined, expectedStart: string | undefined): OccupantLiveness {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return 'unknown';
  const currentStart = readProcessStartIdentity(pid);
  if (currentStart !== undefined) {
    if (expectedStart !== undefined && currentStart !== expectedStart) return 'dead';
    const zombie = zombieProcessState(pid);
    if (zombie === true) return 'dead';
    if (zombie === undefined && process.platform !== 'linux') return 'unknown';
    return 'alive';
  }
  // No birth token could be read. Distinguish "gone" (kill(2) -> ESRCH, which
  // is authoritative on every POSIX platform) from "cannot tell" (EPERM or an
  // unexpected error). Never call an unreadable-but-existing pid dead.
  if (!pidNotProvablyGone(pid)) return 'dead';
  return 'unknown';
}

function zombieProcessState(pid: number): boolean | undefined {
  if (process.platform === 'linux') return isLinuxZombie(pid);
  try {
    const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    }).trim();
    return state.startsWith('Z') || state.startsWith('X');
  } catch {
    return undefined;
  }
}

/**
 * `alive` if ANY recorded process (CLI, worker/launcher) may still run.
 *
 * The CLI is the only process that writes the shared cache, so once its birth
 * identity is recorded it alone decides liveness: a bot daemon that outlived
 * its worker/CLI must not keep the domain occupied forever. Before the CLI is
 * attached the worker is still a possible future writer, so a live worker keeps
 * the slot; a dead worker does NOT prove the CLI is gone (the exec can happen
 * before the record is updated), hence `unknown` rather than `dead`.
 *
 * A record created in a previous boot names pids that may now belong to
 * unrelated processes; it can never describe a live runtime.
 */
function processOwnershipFor(occupant: TraexRuntimeOccupant) {
  return occupant.ownershipDomainKey
    ? { occupantId: occupant.occupantId, domainKey: occupant.ownershipDomainKey }
    : undefined;
}

function processGroupLiveness(pid: number | undefined): OccupantLiveness {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return 'unknown';
  if (process.platform === 'win32') return 'unknown';
  try {
    if (process.platform === 'linux') {
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
          if (Number(fields[2]) === pid && fields[0] !== 'Z' && fields[0] !== 'X') return 'alive';
        } catch (error) {
          if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return 'unknown';
        }
      }
      return 'dead';
    }
    const output = execFileSync('ps', ['-axo', 'pid=,pgid=,stat='], {
      encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: PROCESS_TABLE_MAX_BUFFER,
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    });
    for (const line of output.trim().split('\n')) {
      const [_member, group, state] = line.trim().split(/\s+/, 3);
      if (Number(group) === pid && !state?.startsWith('Z') && !state?.startsWith('X')) return 'alive';
    }
    return 'dead';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'dead';
    if (code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

export function occupantLiveness(occupant: TraexRuntimeOccupant, now = Date.now()): OccupantLiveness {
  void now; // liveness is pid/birth based; the lease is only a status hint
  const boot = readLinuxBootIdentity();
  if (occupant.bootId !== undefined && boot !== undefined && occupant.bootId !== boot) return 'dead';
  if (occupant.deathUnproven === true) {
    const group = processGroupLiveness(occupant.cliPid);
    if (group !== 'dead') return group;
    // A detached helper may have escaped the original process group. Only after
    // the group is empty do we also consult the snapshot writer scan.
  }
  if (occupant.cliPid !== undefined) {
    const cli = traexCliLiveness(occupant);
    if (cli !== 'dead') return cli;
    // The leaf is gone, but a launcher/helper from the same snapshot can still
    // be alive and writing the shared cache. On supported scanner platforms,
    // incomplete evidence is NOT proof that the last writer exited.
    if (occupant.snapshotDir) {
      const writers = findProcessesRunningUnder(occupant.snapshotDir, processOwnershipFor(occupant));
      if (writers === undefined && (process.platform === 'linux' || process.platform === 'darwin')) return 'unknown';
      if (writers !== undefined && writers.length > 0) return 'alive';
    }
    return 'dead';
  }
  const worker = pidLiveness(occupant.workerPid, occupant.workerStart);
  return worker === 'alive' ? 'alive' : 'unknown';
}

/**
 * Recover or boundedly release `starting` records whose worker died before
 * attaching the CLI.
 *
 * A daemon crash in the spawn window leaves a reservation with no `cliPid`. If
 * a process is provably running the recorded snapshot, that process IS the
 * runtime this record reserved — adopt its birth identity so the normal
 * liveness path can release it once it exits. When the scan is DEFINITELY empty
 * and the grace has passed, the reservation is released: the worker can no
 * longer exec (it is dead) and nothing is writing from the recorded path. An
 * unanswered scan (permissions, changing evidence or unsupported layout) keeps
 * the record; a forked launcher
 * may still appear, so "cannot tell" is never "gone".
 *
 * Occupancy-only records have no snapshot; their conservative scan path is the
 * install release dir and they get a longer grace because that dir is shared.
 */
function reconcileStartingOrphans(occupants: TraexRuntimeOccupant[], now: number): {
  occupants: TraexRuntimeOccupant[];
  changed: boolean;
} {
  let changed = false;
  const next: TraexRuntimeOccupant[] = [];
  for (const occupant of occupants) {
    if ((occupant.phase !== 'starting' && occupant.phase !== 'draining') || occupant.cliPid !== undefined) {
      next.push(occupant);
      continue;
    }
    if (pidLiveness(occupant.workerPid, occupant.workerStart) !== 'dead') {
      next.push(occupant);
      continue;
    }
    // A release-dir proof (no private snapshot) is shared by unrelated TRAE
    // processes, so it only ever proves "do not clean" and gets the longer
    // grace. This covers occupancy-only AND any low-level unknown-new-exec
    // record, which also has no snapshotDir and must not become permanent.
    const scanPath = occupant.snapshotDir ?? occupant.traexPath;
    const grace = occupant.snapshotDir
      ? TRAEX_STARTING_ORPHAN_GRACE_MS
      : TRAEX_OCCUPANCY_ORPHAN_GRACE_MS;
    if (!scanPath || now - occupant.createdAt < grace) {
      next.push(occupant);
      continue;
    }
    const writers = findProcessesRunningUnder(scanPath, processOwnershipFor(occupant));
    if (writers === undefined) {
      next.push(occupant);
      continue;
    }
    if (writers.length === 0) {
      // Worker dead + definite empty scan + grace elapsed: the bounded exit.
      changed = true;
      continue;
    }
    // A live writer under a private snapshot dir is this reservation's runtime.
    // An occupancy-only record's shared install dir may name unrelated TRAE
    // processes, so it is only used as a "do not clean" proof.
    if (!occupant.snapshotDir) {
      next.push(occupant);
      continue;
    }
    const cliPid = writers[0];
    const cliStart = readProcessStartIdentity(cliPid);
    changed = true;
    next.push({
      ...occupant,
      phase: 'running' as const,
      cliPid,
      ...(cliStart ? { cliStart } : {}),
      heartbeatAt: now,
    });
  }
  return { occupants: next, changed };
}

export function reconcileTraexStartingOrphans(
  occupants: TraexRuntimeOccupant[],
  now: number,
): { occupants: TraexRuntimeOccupant[]; changed: boolean } {
  return reconcileStartingOrphans(occupants, now);
}

/**
 * Shape of the conservative recovery row an older release synthesized from a
 * `.botmux-relocated:` legacy mirror and persisted into the relocated registry
 * BEFORE the `mirrorOnly` marker existed: unknown content, running,
 * occupancy-only, and no CLI/snapshot/release identity. Ordinary occupants
 * (proven combo, attached CLI, snapshot path, or a non-running phase) never
 * match, so upgrading the marker cannot relabel a real runtime.
 */
function isLegacyMirrorResidueShape(row: TraexRuntimeOccupant): boolean {
  return row.mirrorOnly !== true
    && row.cliPid === undefined
    && row.snapshotDir === undefined
    && row.traexPath === undefined
    && row.phase === 'running'
    && row.comboKey === ''
    && row.occupancyOnly === true;
}

/**
 * Persistent upgrade predicate for `seedRegistryFromLegacy`: the existing
 * primary row must have the old synthesized shape AND agree with the surviving
 * synthetic mirror on the stable worker/birth/timestamp fields, so a reused id
 * or a later registration is never retagged.
 */
function isLegacyMirrorResidueRow(
  row: TraexRuntimeOccupant,
  mirror: TraexRuntimeOccupant,
): boolean {
  if (!isLegacyMirrorResidueShape(row)) return false;
  if (row.workerPid !== mirror.workerPid || row.createdAt !== mirror.createdAt) return false;
  if (mirror.workerStart !== undefined && row.workerStart !== mirror.workerStart) return false;
  return true;
}

/**
 * In-memory upgrade tag for marker-less old-release residue rows, used by the
 * read-only scheduler precheck (which does not run the seed merge). The
 * authoritative seed path applies the stricter mirror-field cross-check and
 * persists the tag before the acquire reconcile reclaims the row.
 */
export function tagLegacyMirrorResidueRows(
  occupants: readonly TraexRuntimeOccupant[],
): TraexRuntimeOccupant[] {
  return occupants.map(occupant => (
    isLegacyMirrorResidueShape(occupant)
      ? { ...occupant, mirrorOnly: true as const }
      : occupant
  ));
}

/**
 * Bounded reclamation of mirror-only crash residues (issue #4576).
 *
 * A mirror-first acquisition that crashes after the legacy mirror write but
 * before the relocated write leaves a synthetic `.botmux-relocated:` row.
 * `seedRegistryFromLegacy` recovers it as a primary row tagged `mirrorOnly`.
 * The legacy mirror wire format deliberately omits CLI/snapshot/release
 * identities, so the recovered row has no `cliPid` and no scan path of its
 * own: `occupantLiveness` conservatively maps a dead worker to `unknown`,
 * `reconcileStartingOrphans` only handles `starting`/`draining`, and
 * `releaseTraexRuntime({ requireCliGone: true })` refuses a PID-less target.
 * Without this seam the row blocks every same-domain start forever.
 *
 * The bounded exit keeps the same conservative shape as the occupancy-only
 * orphan path and never treats worker death as proof that the CLI exited:
 *   1. the recorded worker is PROVABLY dead via `pidLiveness` (ESRCH or a
 *      changed birth token / zombie). `alive` and `unknown` both keep the row;
 *   2. the occupancy grace elapsed since `createdAt`, which the mirror copied
 *      from the crashed registration's timestamp; the grace covers a forked
 *      launcher that has not exec'd yet and matches the shared-dir convention;
 *   3. every supplied shared install/publish root scans DEFINITELY empty of
 *      writer images. A non-empty scan names a possible survivor; an
 *      `undefined` scan (unsupported platform, unreadable /proc or layout) or
 *      an empty root list (no usable scan path) cannot prove emptiness, so the
 *      row keeps blocking.
 *
 * The scanner is injectable for deterministic policy tests; production callers
 * use the real `/proc`/libproc writer scan. The function is pure: persistence
 * and mirror republish happen in `acquireTraexRuntimeStart` under the locks.
 */
export function reconcileMirrorOnlyResidues(
  occupants: readonly TraexRuntimeOccupant[],
  now: number,
  scanRoots: readonly string[] = [],
  scanWriters: (dir: string) => number[] | undefined = findProcessesRunningUnder,
): { occupants: TraexRuntimeOccupant[]; reclaimed: string[] } {
  const reclaimed: string[] = [];
  const next: TraexRuntimeOccupant[] = [];
  for (const occupant of occupants) {
    // Only seed-synthesized mirror residues use this exit. Rows that gained a
    // real CLI identity (or any ordinary occupant) stay on the liveness/prune
    // and starting-orphan paths.
    if (occupant.mirrorOnly !== true || occupant.cliPid !== undefined) {
      next.push(occupant);
      continue;
    }
    const worker = pidLiveness(occupant.workerPid, occupant.workerStart);
    if (worker !== 'dead') {
      next.push(occupant);
      continue;
    }
    if (now - occupant.createdAt < TRAEX_OCCUPANCY_ORPHAN_GRACE_MS) {
      next.push(occupant);
      continue;
    }
    if (scanRoots.length === 0) {
      // No shared publish root was supplied: there is no scan evidence at all,
      // so the conservative barrier stands rather than guessing emptiness.
      next.push(occupant);
      continue;
    }
    let provablyEmpty = true;
    for (const root of scanRoots) {
      const writers = scanWriters(root);
      if (writers === undefined || writers.length > 0) {
        provablyEmpty = false;
        break;
      }
    }
    if (!provablyEmpty) {
      next.push(occupant);
      continue;
    }
    reclaimed.push(occupant.occupantId);
  }
  return { occupants: next, reclaimed };
}

/**
 * A previous start attempt by the very same worker (same pid and birth token)
 * that never attached a CLI cannot be a concurrent runtime: that worker only
 * execs one CLI per spawn generation, and the new reservation supersedes the
 * old one. A record with a recorded CLI is never superseded here — the normal
 * liveness/prune path decides, so a live old CLI still blocks.
 */
function supersedableSameOwner(
  occupant: TraexRuntimeOccupant,
  request: TraexStartRequest,
): boolean {
  if (occupant.occupancyOnly === true) return false;
  if (occupant.workerPid !== request.workerPid) return false;
  if (!occupant.workerStart || !request.workerStart || occupant.workerStart !== request.workerStart) return false;
  if (occupant.phase !== 'starting') return false;
  // pruneDead already includes helper/writer scans. Never let same-owner
  // supersession bypass a live snapshot helper after the leaf CLI exits.
  if (occupant.cliPid !== undefined) return false;
  return true;
}

function pruneDead(
  registry: TraexRuntimeRegistryFile,
  now: number,
  protectedOccupantIds?: ReadonlySet<string>,
): { occupants: TraexRuntimeOccupant[]; pruned: string[] } {
  const kept: TraexRuntimeOccupant[] = [];
  const pruned: string[] = [];
  for (const occupant of registry.occupants) {
    if (!protectedOccupantIds?.has(occupant.occupantId) && occupantLiveness(occupant, now) === 'dead') {
      pruned.push(occupant.occupantId);
    } else {
      kept.push(occupant);
    }
  }
  return { occupants: kept, pruned };
}

async function blockersFor(
  occupants: readonly TraexRuntimeOccupant[],
  requestedComboKey: string,
  formatCompatibleSnapshots: NonNullable<TraexStartRequest['formatCompatibleSnapshots']> = [],
): Promise<TraexRuntimeBlocker[]> {
  const blockers: TraexRuntimeBlocker[] = [];
  for (const occupant of occupants) {
    if (contentCompatible(occupant.comboKey, requestedComboKey)) continue;
    let formatExempt = false;
    if (requestedComboKey.length > 0 && occupant.comboKey.length > 0) {
      for (const proof of formatCompatibleSnapshots) {
        if (proof.occupantId !== occupant.occupantId
          || proof.comboKey !== occupant.comboKey
          || proof.snapshotDir !== occupant.snapshotDir) continue;
        // Evaluated inside the registry critical section; the gate's check
        // re-hashes bytes so a coarse-timestamp stamp collision cannot exempt
        // a rewritten snapshot. A rejecting check fails closed.
        try {
          if (await proof.isCurrent()) {
            formatExempt = true;
            break;
          }
        } catch {
          formatExempt = false;
          break;
        }
      }
    }
    if (formatExempt) continue;
    blockers.push({
      occupantId: occupant.occupantId,
      comboKey: occupant.comboKey,
      phase: occupant.phase,
      fixedPath: occupant.fixedPath === true,
      ...(occupant.cliPid !== undefined ? { pid: occupant.cliPid } : {}),
      ...(occupant.snapshotDir ? { snapshotDir: occupant.snapshotDir } : {}),
      ...(occupant.sessionId ? { sessionId: occupant.sessionId } : {}),
      ...(occupant.larkAppId ? { larkAppId: occupant.larkAppId } : {}),
    });
  }
  return blockers;
}

/**
 * Two runtimes may overlap only when BOTH content identities are proven and
 * equal. Unknown (`''`) is never compatible — not even with another unknown.
 */
export function contentCompatible(a: string, b: string): boolean {
  return a.length > 0 && b.length > 0 && a === b;
}

export function describeTraexRuntimeBlockers(
  blockers: readonly TraexRuntimeBlocker[],
  opts: { requestedComboKey?: string } = {},
): string {
  // One process may have several owner handles after persistent reattachment.
  // Group diagnostics only; never remove occupancy or collapse distinct
  // content claims in the registry to make a start look safe.
  const groups = new Map<string, { blocker: TraexRuntimeBlocker; count: number }>();
  for (const blocker of blockers) {
    const key = blocker.pid !== undefined
      ? `${blocker.pid}:${blocker.comboKey}:${blocker.fixedPath}`
      : blocker.occupantId;
    const group = groups.get(key);
    if (!group) groups.set(key, { blocker, count: 1 });
    else {
      group.count += 1;
      if (blocker.phase === 'running') group.blocker = blocker;
    }
  }
  const requested = opts.requestedComboKey
    ? `requested content ${opts.requestedComboKey.slice(0, 12)}; `
    : '';
  return requested + [...groups.values()].map(({ blocker, count }) => {
    const version = blocker.comboKey ? `content ${blocker.comboKey.slice(0, 12)}` : 'unknown content';
    const pid = blocker.pid !== undefined ? `, pid ${blocker.pid}` : '';
    const pinned = blocker.fixedPath ? ', pinned executable' : '';
    const aliases = count > 1 ? `, ${count} registrations` : '';
    const owner = blocker.sessionId
      ? `, session ${blocker.sessionId}${blocker.larkAppId ? ` (${blocker.larkAppId})` : ''}`
      : '';
    return `${version} (${blocker.phase}${pid}${pinned}${aliases}${owner})`;
  }).join('; ');
}

/** Build a copy-pasteable release hint from the blockers' owning sessions.
 *  Falls back to the read-only status command when no session is known. */
export function formatTraexBlockerSuspendHint(blockers: readonly TraexRuntimeBlocker[]): string {
  const sessions = [...new Set(blockers.map(blocker => blocker.sessionId).filter((id): id is string => !!id))];
  if (sessions.length === 0) return 'run `botmux traex-runtime status` to locate the occupying session';
  return `release with: ${sessions.map(id => `botmux suspend ${id}`).join(' ; ')}`;
}

/**
 * Try to reserve a starting slot for content `comboKey`.
 *
 * The reservation is written BEFORE the CLI is exec'd ("starting" has no pid
 * yet) so a daemon crash in the spawn window still occupies the domain. A
 * later `markTraexRuntimeRunning` attaches the real CLI birth identity.
 */
export async function acquireTraexRuntimeStart(
  domain: TraexRuntimeDomain,
  request: TraexStartRequest,
): Promise<TraexGateDecision> {
  const now = request.now ?? Date.now();
  const locked = await withExclusiveFileLockAsync(domain.lockPath, TRAEX_RUNTIME_LOCK_TIMEOUT_MS, async () => {
    // Lock order is always relocated -> legacy. Old workers only take the
    // legacy lock, so this cannot form an AB-BA cycle. Holding the new lock
    // while waiting also prevents a second new seeder from overtaking us.
    const legacyLocked = await withExclusiveFileLockAsync(
      domain.legacyLockPath,
      TRAEX_RUNTIME_LOCK_TIMEOUT_MS,
      async () => {
        // Keep the legacy lock until the new occupancy AND its old-protocol
        // mirror are both durable. Releasing after seed alone lets a queued old
        // worker register in the gap before the relocated decision is written.
        const seed = seedRegistryFromLegacy(domain);
        if (seed.kind !== 'ok') return { kind: 'read-failed', read: seed } as const;
        const read = readRegistry(domain);
        if (read.kind !== 'ok') return { kind: 'read-failed', read } as const;
        const reconciled = reconcileStartingOrphans(read.registry.occupants, now);
        // Mirror-only crash residues have no per-row path/CLI identity; apply
        // their bounded worker-dead + grace + empty shared-scan reclamation
        // before the ordinary prune and blocker decision.
        const mirrorReconciled = reconcileMirrorOnlyResidues(
          reconciled.occupants,
          now,
          request.mirrorResidueScanPaths ?? [],
        );
        const mirrorReclaimed = mirrorReconciled.reclaimed;
        if (mirrorReclaimed.length > 0) {
          logger.info('[traex-runtime] reclaimed mirror-only crash residues', {
            occupantIds: mirrorReclaimed,
            now,
            scanRoots: request.mirrorResidueScanPaths ?? [],
          });
        }
        const registryChanged = reconciled.changed || mirrorReclaimed.length > 0;
        const base = registryChanged
          ? { version: TRAEX_RUNTIME_REGISTRY_VERSION, occupants: mirrorReconciled.occupants }
          : read.registry;
        const pruned = pruneDead(base, now, seed.protectedOccupantIds);
        // The same worker retrying a start supersedes its own unfinished
        // reservation. Without this a worker that rewrote the install between
        // capture and exec would be blocked by its own `starting` record.
        const superseded: string[] = [];
        const remaining = pruned.occupants.filter((occupant) => {
          if (occupant.occupantId === request.occupantId) return false;
          if (!supersedableSameOwner(occupant, request)) return true;
          superseded.push(occupant.occupantId);
          return false;
        });
        const prunedIds = [...pruned.pruned, ...superseded, ...mirrorReclaimed];
        // Cohort-following entered the critical section to follow an existing
        // occupant. If that occupant (the last one) already exited, starting the
        // older followed content would pin an empty domain to a stale version.
        // Persist the pruned registry AND its legacy mirror before returning so
        // an old-protocol worker cannot re-seed a ghost occupant from the stale
        // mirror, then let the caller retry with current disk content.
        if (request.requireExistingOccupants === true && remaining.length === 0) {
          try {
            writeLegacyMirror(domain, remaining, seed.legacyOccupantIds);
            writeRegistry(domain, { version: TRAEX_RUNTIME_REGISTRY_VERSION, occupants: remaining });
          } catch (err) {
            return {
              kind: 'read-failed',
              read: { kind: 'unreadable', detail: `domain-empty cleanup write failed: ${errorText(err)}` },
            } as const;
          }
          return { kind: 'domain-empty', pruned: prunedIds } as const;
        }
        // Cheap identity inheritance: re-registering the SAME live CLI (daemon
        // restart / reattach) must not reset its proven content to unknown just
        // because the caller only knows the pid. A record for that exact process
        // already names the bytes it runs.
        const inheritedIdentity = request.comboKey === '' && request.cliPid !== undefined
          ? remaining.find((occupant) => occupant.cliPid === request.cliPid
            && occupant.cliStart !== undefined && request.cliStart !== undefined
            && occupant.cliStart === request.cliStart
            && occupant.comboKey.length > 0)
          : undefined;
        const effectiveComboKey = inheritedIdentity?.comboKey ?? request.comboKey;
        const effectiveInstallSignature = request.installSignature ?? inheritedIdentity?.installSignature;
        // `force` registers occupancy without asserting content compatibility.
        // Used only for runtimes this worker did not start (adopt/reattach/...),
        // which must still make an incompatible start wait.
        const blockers = request.force === true
          ? []
          : await blockersFor(remaining, effectiveComboKey, request.formatCompatibleSnapshots);
        if (blockers.length > 0) {
          try {
            writeLegacyMirror(domain, remaining, seed.legacyOccupantIds);
          } catch (err) {
            return {
              kind: 'read-failed',
              read: { kind: 'unreadable', detail: `legacy mirror write failed: ${errorText(err)}` },
            } as const;
          }
          if (pruned.pruned.length > 0 || superseded.length > 0 || registryChanged) {
            try {
              writeRegistry(domain, { version: TRAEX_RUNTIME_REGISTRY_VERSION, occupants: remaining });
            } catch (err) {
              return {
                kind: 'read-failed',
                read: { kind: 'unreadable', detail: `relocated registry write failed: ${errorText(err)}` },
              } as const;
            }
          }
          return { kind: 'blocked', blockers, pruned: prunedIds } as const;
        }
        const bootId = readLinuxBootIdentity();
        const occupant: TraexRuntimeOccupant = {
          occupantId: request.occupantId,
          comboKey: effectiveComboKey,
          ...(effectiveInstallSignature ? { installSignature: effectiveInstallSignature } : {}),
          ...(request.snapshotDir ? { snapshotDir: request.snapshotDir } : {}),
          ...(request.traexPath ? { traexPath: request.traexPath } : {}),
          ...(request.ownershipDomainKey ? { ownershipDomainKey: request.ownershipDomainKey } : {}),
          ...(request.sessionId ? { sessionId: request.sessionId } : {}),
          ...(request.larkAppId ? { larkAppId: request.larkAppId } : {}),
          // A known CLI at registration is already alive; recording it here (not
          // only in a later markRunning) gives the prune a real process to judge.
          phase: request.cliPid !== undefined ? 'running' : 'starting',
          workerPid: request.workerPid,
          ...(request.workerStart ? { workerStart: request.workerStart } : {}),
          daemonPid: request.daemonPid,
          ...(request.daemonStart ? { daemonStart: request.daemonStart } : {}),
          ...(request.cliPid !== undefined ? { cliPid: request.cliPid } : {}),
          ...(request.cliStart ? { cliStart: request.cliStart } : {}),
          ...(bootId ? { bootId } : {}),
          ...(request.fixedPath ? { fixedPath: true } : {}),
          ...(request.occupancyOnly ? { occupancyOnly: true } : {}),
          createdAt: now,
          heartbeatAt: now,
          leaseUntil: now + TRAEX_RUNTIME_LEASE_MS,
        };
        const occupants = [...remaining.filter(existing => existing.occupantId !== occupant.occupantId), occupant];
        // Mirror FIRST. In particular, adopt/reattach registers an already-live
        // CLI which cannot be undone by returning an error. If the relocated
        // write then fails or the process crashes, the old protocol still has
        // an unknown blocker and the next seed recovers the mirror as UNKNOWN.
        try {
          writeLegacyMirror(domain, occupants, seed.legacyOccupantIds);
        } catch (err) {
          let detail = `legacy mirror write failed: ${errorText(err)}`;
          const failure = () => ({
            kind: 'read-failed',
            read: { kind: 'unreadable', detail },
          } as const);
          const alreadyAlive = request.force === true
            || request.occupancyOnly === true
            || request.cliPid !== undefined;
          if (!alreadyAlive) return failure();
          // An adopted/reattached CLI does not exit when registration fails.
          // Keep BOTH flocks held until old workers can see the blocker or the
          // CLI is provably gone. Releasing on this first mirror failure would
          // let an old worker start different content while that CLI is alive.
          // With no CLI identity there is no safe death-based escape hatch.
          for (;;) {
            if (request.cliPid !== undefined && traexCliLiveness(occupant) === 'dead') return failure();
            await new Promise(resolve => setTimeout(resolve, TRAEX_LEGACY_MIRROR_RETRY_MS));
            try {
              writeLegacyMirror(domain, occupants, seed.legacyOccupantIds);
              break;
            } catch (retryErr) {
              detail = `legacy mirror write failed: ${errorText(retryErr)}`;
            }
          }
        }
        try {
          writeRegistry(domain, { version: TRAEX_RUNTIME_REGISTRY_VERSION, occupants });
        } catch (err) {
          return {
            kind: 'read-failed',
            read: { kind: 'unreadable', detail: `relocated registry write failed: ${errorText(err)}` },
          } as const;
        }
        return { kind: 'started', pruned: prunedIds } as const;
      },
    );
    if (!legacyLocked.acquired) {
      return {
        kind: 'legacy-lock-failed',
        reason: legacyLocked.reason,
        detail: legacyLocked.detail,
      } as const;
    }
    return legacyLocked.value;
  });
  if (!locked.acquired) {
    return locked.reason === 'timeout'
      ? { decision: 'error', reason: 'lock-timeout' }
      : locked.reason === 'unavailable'
        ? { decision: 'error', reason: 'lock-unavailable' }
        : { decision: 'error', reason: 'lock-error', detail: locked.detail };
  }
  const outcome = locked.value;
  if (outcome.kind === 'legacy-lock-failed') {
    return outcome.reason === 'timeout'
      ? { decision: 'error', reason: 'lock-timeout' }
      : outcome.reason === 'unavailable'
        ? { decision: 'error', reason: 'lock-unavailable' }
        : { decision: 'error', reason: 'lock-error', detail: outcome.detail };
  }
  if (outcome.kind === 'blocked') {
    return { decision: 'blocked', blockers: outcome.blockers, pruned: [...outcome.pruned] };
  }
  if (outcome.kind === 'domain-empty') {
    return { decision: 'domain-empty', pruned: [...outcome.pruned] };
  }
  if (outcome.kind === 'started') {
    return { decision: 'start', occupantId: request.occupantId, pruned: [...outcome.pruned] };
  }
  return outcome.read.kind === 'corrupt'
    ? { decision: 'error', reason: 'registry-corrupt', detail: outcome.read.detail }
    : { decision: 'error', reason: 'registry-unreadable', detail: outcome.read.detail };
}

/**
 * Attach the real CLI birth identity after exec. A failed update is logged by
 * the caller but never releases the slot: the worker pid already occupies it,
 * and the gate fails closed rather than forget a live runtime.
 *
 * `comboKey` is a backfill for records registered without content proof
 * (adopt/reattach). It is only applied while the record still has no key: a
 * proven identity is never replaced by a later observation. The matching
 * source-install signature is retained for the daemon scheduling precheck.
 */
function withoutStaleCliBirth(
  occupant: TraexRuntimeOccupant,
  detail: { cliPid?: number; cliStart?: string },
): TraexRuntimeOccupant {
  if (detail.cliPid !== undefined && !detail.cliStart && occupant.cliStart !== undefined) {
    const { cliStart: _stale, ...rest } = occupant;
    void _stale;
    return rest;
  }
  return occupant;
}

export async function markTraexRuntimeRunning(
  domain: TraexRuntimeDomain,
  occupantId: string,
  detail: {
    cliPid: number; cliStart?: string; snapshotDir?: string; comboKey?: string; installSignature?: string; now?: number;
    /** Fresh mapped-image proof, rechecked inside the lock. Only this proof
     * permits repairing old unknown reattach aliases; pid+birth is not enough. */
    validateContent?: () => boolean;
  },
): Promise<boolean> {
  const locked = await withExclusiveFileLock(domain.lockPath, TRAEX_RUNTIME_LOCK_TIMEOUT_MS, () => {
    const read = readRegistry(domain);
    if (read.kind !== 'ok') return false;
    const occupant = read.registry.occupants.find(row => row.occupantId === occupantId);
    if (!occupant) return false;
    const proven = !!detail.comboKey && detail.validateContent?.() === true;
    const invalidProof = !!detail.validateContent && !proven;
    const now = detail.now ?? Date.now();
    const current = withoutStaleCliBirth(occupant, detail);
    // A PID can exec again without changing its birth tuple. Acquisition may
    // have inherited a historical key, but fresh image proof that contradicts
    // it must never leave that key authorizing an overlap with the old bytes.
    // Do not relabel the old writer tree: downgrade this handle to unknown.
    const contentConflict = proven && current.comboKey !== '' && current.comboKey !== detail.comboKey;
    const updated: TraexRuntimeOccupant = {
      ...current,
      phase: 'running',
      cliPid: detail.cliPid,
      ...(detail.cliStart ? { cliStart: detail.cliStart } : {}),
      ...(detail.snapshotDir ? { snapshotDir: detail.snapshotDir } : {}),
      ...(detail.comboKey && current.comboKey === '' ? { comboKey: detail.comboKey } : {}),
      ...(detail.comboKey && detail.installSignature && current.installSignature === undefined
        && (current.comboKey === '' || current.comboKey === detail.comboKey)
        ? { installSignature: detail.installSignature } : {}),
      heartbeatAt: now,
      leaseUntil: now + TRAEX_RUNTIME_LEASE_MS,
    };
    // Invalid proof must still attach the observed PID/birth atomically. A
    // late-PID reservation left untouched here would be impossible to release
    // after CLI death while its worker remains alive. Revoke only this handle's
    // content authority; the !proven guard below keeps every alias unchanged.
    if (contentConflict || invalidProof) {
      updated.comboKey = '';
      delete updated.installSignature;
    }
    const occupants = read.registry.occupants.map(row => {
      if (row.occupantId === occupantId) return updated;
      // A reconnect often learns its PID only AFTER reserving. Older workers
      // left unknown aliases of that very leaf, which otherwise block forever
      // even after this worker has proven its content. Preserve owner handles,
      // phases and helper/group holds; do not infer proof for another process
      // or overwrite a previously proven (possibly conflicting) identity.
      if (!proven || updated.comboKey !== detail.comboKey || !detail.cliStart
        || row.comboKey !== '' || row.occupancyOnly !== true || row.snapshotDir || row.deathUnproven
        || row.cliPid !== detail.cliPid || row.cliStart !== detail.cliStart) return row;
      const { installSignature: _oldSignature, ...rest } = row;
      void _oldSignature;
      return {
        ...rest,
        comboKey: detail.comboKey!,
        ...(detail.installSignature ? { installSignature: detail.installSignature } : {}),
      };
    });
    writeRegistry(domain, { version: TRAEX_RUNTIME_REGISTRY_VERSION, occupants });
    return !contentConflict && !invalidProof;
  });
  return locked.acquired && locked.value;
}

/**
 * Downgrade an occupant whose exec target could not be proven to be the
 * snapshot this worker registered.
 *
 * Keeping the previously computed `comboKey` would let another runtime treat
 * it as compatible and start in parallel with unknown bytes. Clearing the key
 * makes it block every start until its process tree is proven gone. The
 * `installSignature` is dropped too: an equal stat signature must never
 * re-upgrade an unproven occupant.
 */
export async function markTraexRuntimeUnknown(
  domain: TraexRuntimeDomain,
  occupantId: string,
  detail: { cliPid?: number; cliStart?: string; snapshotDir?: string; now?: number } = {},
): Promise<boolean> {
  return mutateOccupant(domain, occupantId, (occupant, now) => {
    const { installSignature: _dropped, ...rest } = withoutStaleCliBirth(occupant, detail);
    void _dropped;
    return {
      ...rest,
      comboKey: '',
      ...(detail.cliPid !== undefined ? { phase: 'running' as const, cliPid: detail.cliPid } : {}),
      ...(detail.cliStart ? { cliStart: detail.cliStart } : {}),
      ...(detail.snapshotDir ? { snapshotDir: detail.snapshotDir } : {}),
      heartbeatAt: now,
      leaseUntil: now + TRAEX_RUNTIME_LEASE_MS,
    };
  }, detail.now ?? Date.now());
}

export async function markTraexRuntimeDeathUnproven(
  domain: TraexRuntimeDomain,
  occupantId: string,
  cliPid: number,
  now = Date.now(),
): Promise<boolean> {
  return mutateOccupant(domain, occupantId, occupant => ({
    ...occupant,
    cliPid,
    phase: 'draining',
    deathUnproven: true,
    heartbeatAt: now,
    leaseUntil: now + TRAEX_RUNTIME_LEASE_MS,
  }), now);
}

export async function heartbeatTraexRuntime(
  domain: TraexRuntimeDomain,
  occupantId: string,
  now = Date.now(),
): Promise<boolean> {
  return mutateOccupant(domain, occupantId, (occupant) => ({
    ...occupant,
    heartbeatAt: now,
    leaseUntil: now + TRAEX_RUNTIME_LEASE_MS,
  }), now);
}

/**
 * Liveness of the CLI this record actually exec'd.
 *
 * Once `cliPid` is recorded it is the only process that writes the shared
 * cache, so it alone decides whether the slot may be released. `undefined`
 * means the record is still `starting` and no CLI has been proven yet.
 */
export function traexCliLiveness(occupant: TraexRuntimeOccupant): OccupantLiveness {
  const boot = readLinuxBootIdentity();
  if (occupant.bootId !== undefined && boot !== undefined && occupant.bootId !== boot) return 'dead';
  return pidLiveness(occupant.cliPid, occupant.cliStart);
}

/** Release one occupant and remove its legacy mirror. Only the process that
 *  owns it should call this; a crashed daemon leaves both records for the next
 *  start's prune/mirror pass. */
export async function releaseTraexRuntime(
  domain: TraexRuntimeDomain,
  occupantId: string,
  options: { requireCliGone?: boolean; now?: number } & TraexReleaseFence = {},
): Promise<boolean> {
  const requireCliGone = options.requireCliGone === true;
  const locked = await withExclusiveFileLockAsync(domain.lockPath, TRAEX_RUNTIME_LOCK_TIMEOUT_MS, async () => {
    const legacyLocked = await withExclusiveFileLockAsync(
      domain.legacyLockPath,
      TRAEX_RUNTIME_LOCK_TIMEOUT_MS,
      async () => {
        const seed = seedRegistryFromLegacy(domain);
        if (seed.kind !== 'ok') return false;
        const read = readRegistry(domain);
        if (read.kind !== 'ok') return false;
        const syncMirror = (occupants: readonly TraexRuntimeOccupant[]): boolean => {
          try {
            writeLegacyMirror(domain, occupants, seed.legacyOccupantIds);
            return true;
          } catch {
            return false;
          }
        };
        const target = read.registry.occupants.find((occupant) => occupant.occupantId === occupantId);
        // Also repair a mirror left by a crash between the two writes.
        if (!target) {
          if (options.isCurrent?.() === false) return false;
          const synced = syncMirror(read.registry.occupants);
          if (synced) options.onReleased?.();
          return synced;
        }
        if (requireCliGone) {
          // No recorded PID means the pre-exec/registration race is unresolved.
          // Keep `starting` for bounded orphan recovery; never turn it into a
          // permanent `draining` record that reconcileStartingOrphans would skip.
          if (target.cliPid === undefined) return false;
          // A recorded CLI that cannot be proven dead keeps the domain. Mark it
          // `draining` so status messages explain why a newer content waits, and
          // let a later prune/release finish once the kernel proves it gone.
          // `starting` without a CLI pid is NOT releasable this way: the worker
          // may have exec'd before recording it, so only the explicit
          // `abandonTraexRuntime` (spawn failure) may drop it.
          //
          // The CLI leaf alone is not the whole writer tree: a launcher/helper of
          // the same private snapshot can outlive it. On Linux, scan `/proc/*/exe`
          // for any process still running from the recorded snapshot. A failed
          // supported-platform scan keeps the lease, matching occupantLiveness.
          const cli = target.deathUnproven === true ? occupantLiveness(target) : traexCliLiveness(target);
          const writers = target.snapshotDir
            ? findProcessesRunningUnder(target.snapshotDir, processOwnershipFor(target))
            : undefined;
          const supportedScan = process.platform === 'linux' || process.platform === 'darwin';
          const writersGone = !target.snapshotDir || (writers !== undefined
            ? writers.length === 0 : !supportedScan);
          if (cli !== 'dead' || !writersGone) {
            let occupants = read.registry.occupants;
            if (target.phase !== 'draining') {
              const now = options.now ?? Date.now();
              occupants = read.registry.occupants.map((occupant) => occupant.occupantId === occupantId
                ? { ...occupant, phase: 'draining' as const, heartbeatAt: now, leaseUntil: now + TRAEX_RUNTIME_LEASE_MS }
                : occupant);
              writeRegistry(domain, { version: TRAEX_RUNTIME_REGISTRY_VERSION, occupants });
            }
            syncMirror(occupants);
            return false;
          }
        }
        // The legacy mirror is a derived, lossy copy of the primary. A previous
        // mirror-first attempt may have removed this occupant's legacy row and
        // then failed the primary removal with its rollback also failing (or the
        // process crashed in that window), leaving the primary owner in place
        // but no legacy-protocol blocker. Republish the mirror from the durable
        // primary before attempting another removal; if the repair write fails,
        // stay fail-closed and let the caller retry instead of releasing the
        // locks with the old-protocol side unprotected.
        const hasLegacyBarrier = seed.legacyOccupantIds.has(occupantId)
          || seed.mirrorIds.has(`${TRAEX_LEGACY_MIRROR_PREFIX}${occupantId}`);
        if (!hasLegacyBarrier) {
          if (!syncMirror(read.registry.occupants)) return false;
          return false;
        }
        if (options.isCurrent?.() === false) return false;
        const next = read.registry.occupants.filter((occupant) => occupant.occupantId !== occupantId);
        // Remove the lossy legacy mirror first. A failure must retain the
        // primary PID/birth for retry, not resurrect a PID-less mirror as the
        // only surviving identity on the next seed.
        if (!syncMirror(next)) return false;
        try {
          writeRegistry(domain, { version: TRAEX_RUNTIME_REGISTRY_VERSION, occupants: next });
        } catch (error) {
          // The mirror-first delete already removed this occupant's legacy row
          // and the primary removal did not commit. Restore the complete legacy
          // barrier INSIDE this dual-lock critical section before surfacing the
          // failure: the held legacy flock excludes old-protocol workers for the
          // whole repair window. Retry until the barrier is durably restored
          // (capped backoff); we must not throw and unlock while it is missing,
          // or the first-failure window reopens for as long as the storage fault
          // lasts. Only after restoration do we throw the original primary
          // error and release the locks.
          let attempt = 0;
          for (;;) {
            if (syncMirror(read.registry.occupants)) break;
            attempt += 1;
            await new Promise<void>((resolve) => {
              setTimeout(
                resolve,
                Math.min(TRAEX_RELEASE_ROLLBACK_RETRY_BASE_MS * attempt, TRAEX_RELEASE_ROLLBACK_RETRY_MAX_MS),
              );
            });
          }
          throw error;
        }
        options.onReleased?.();
        return true;
      },
    );
    return legacyLocked.acquired && legacyLocked.value;
  });
  return locked.acquired && locked.value;
}

/**
 * Drop a record the owner knows never exec'd a CLI (spawn failed, or the
 * reservation was superseded before the exec point). Never use this while a
 * CLI may be running — that is what `releaseTraexRuntime({requireCliGone})`
 * and the dead-prune are for.
 */
export async function abandonTraexRuntime(
  domain: TraexRuntimeDomain,
  occupantId: string,
): Promise<boolean> {
  return releaseTraexRuntime(domain, occupantId);
}

async function mutateOccupant(
  domain: TraexRuntimeDomain,
  occupantId: string,
  mutate: (occupant: TraexRuntimeOccupant, now: number) => TraexRuntimeOccupant,
  now = Date.now(),
): Promise<boolean> {
  const locked = await withExclusiveFileLock(domain.lockPath, TRAEX_RUNTIME_LOCK_TIMEOUT_MS, () => {
    const read = readRegistry(domain);
    if (read.kind !== 'ok') return false;
    let found = false;
    const occupants = read.registry.occupants.map((occupant) => {
      if (occupant.occupantId !== occupantId) return occupant;
      found = true;
      return mutate(occupant, now);
    });
    if (!found) return false;
    writeRegistry(domain, { version: TRAEX_RUNTIME_REGISTRY_VERSION, occupants });
    return true;
  });
  return locked.acquired && locked.value;
}

/** Read-only snapshot for status messages and tests. Never mutates. */
export function readTraexRuntimeOccupants(domain: TraexRuntimeDomain): TraexRuntimeOccupant[] | undefined {
  if (!existsSync(domain.registryPath)) return [];
  const read = readRegistry(domain);
  return read.kind === 'ok' ? read.registry.occupants : undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
