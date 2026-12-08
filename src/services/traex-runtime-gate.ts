/**
 * Start gate for managed TRAE runtimes that share one physical skills cache.
 *
 * Authority lives here (not in the daemon) because this is the module the
 * worker calls immediately before it execs a CLI. The same call therefore
 * covers a daemon-driven fork AND an in-worker `restartCliProcess`: there is no
 * second spawn site that could bypass the gate.
 *
 * The gate never "waits for the tail": it only answers "may content X start in
 * this domain right now". Input that must survive a refusal is held by the
 * caller (daemon queue / scheduler deferred record); this module only reports
 * the blockers so the caller can show a precise state.
 *
 * Order is deliberate and fail-closed:
 *   1. resolve the physical domain      (unavailable -> refuse)
 *   2. materialise the content snapshot (any failure -> refuse)
 *   3. reserve `starting` in the registry (lock failure -> refuse)
 * Only after all three succeed may the caller exec the CLI.
 */
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TRAEX_DOMAIN_KEY_ENV_KEY, TRAEX_OCCUPANT_ID_ENV_KEY } from '../utils/child-env.js';

import { readProcessStartIdentity, type TraexWriterScanRoot } from '../utils/process-identity.js';
import { darwinReadExecutableImage } from '../utils/darwin-libproc.js';
import { isPrivateDarwinRuntimeFile } from '../utils/darwin-runtime-directory.js';
import {
  readRunningExeIdentity,
  resolveInstallIdentity,
  sameExecutableObject,
  type ExecutableIdentity,
} from './cli-install-identity.js';
import {
  resolveTraexRuntimeDomain,
  traexHomeForDomain,
  type TraexDomainResolution,
  type TraexRuntimeDomain,
} from './traex-runtime-domain.js';
import {
  abandonTraexRuntime,
  acquireTraexRuntimeStart,
  describeTraexRuntimeBlockers,
  heartbeatTraexRuntime,
  markTraexRuntimeDeathUnproven,
  markTraexRuntimeRunning,
  markTraexRuntimeUnknown,
  occupantLiveness,
  readTraexRuntimeOccupants,
  reconcileMirrorOnlyResidues,
  reconcileTraexStartingOrphans,
  releaseTraexRuntime,
  tagLegacyMirrorResidueRows,
  type TraexRuntimeBlocker,
  type TraexReleaseFence,
  type TraexStartRequest,
} from './traex-runtime-registry.js';
export type { TraexRuntimeBlocker } from './traex-runtime-registry.js';
import {
  captureTraexReleaseIdentity,
  captureTraexExecutableIdentity,
  comboKeyFromHashes,
  defaultTraexSnapshotRoot,
  materializeTraexSnapshot,
  readTraexSnapshotProvenance,
  releaseDirForExecutable,
  traexInstallationFormatKey,
  traexSnapshotBytesStillMatch,
  traexSnapshotFormatStamp,
  type TraexRuntimeContent,
  type TraexReleaseIdentity,
} from './traex-runtime-snapshot.js';

type SnapshotFormatProof = {
  rawKey: string;
  stamp: string;
  formatKey: string;
  /** Raw byte hashes captured with the proof; the in-lock check re-hashes. */
  hashes: TraexReleaseIdentity['hashes'];
};

async function verifiedSnapshotFormat(
  dir: string,
  rawKey: string,
  cache: Map<string, SnapshotFormatProof>,
  readStamp?: (dir: string) => string | undefined,
): Promise<SnapshotFormatProof | undefined> {
  const stampOf = (target: string): string | undefined =>
    readStamp ? readStamp(target) : traexSnapshotFormatStamp(target);
  const stamp = stampOf(dir);
  if (!stamp) return undefined;
  const cached = cache.get(dir);
  if (cached?.stamp === stamp && cached.rawKey === rawKey) return cached;
  const release = await captureTraexReleaseIdentity(dir, undefined, { skipCache: true });
  if (release.comboKey !== rawKey || !release.installation || !release.hashes.installation) return undefined;
  const normalized = traexInstallationFormatKey(release.installation, release.hashes.installation);
  if (!normalized || stampOf(dir) !== stamp) return undefined;
  const proof: SnapshotFormatProof = {
    rawKey,
    stamp,
    formatKey: comboKeyFromHashes({ ...release.hashes, installation: normalized }),
    hashes: release.hashes,
  };
  cache.set(dir, proof);
  return proof;
}

/**
 * Build the transient format-compatibility proofs for every current occupant
 * whose raw combo key differs from the requested one.
 *
 * Two byte checks happen at different points:
 *   1. `verifiedSnapshotFormat` hashes the snapshot files OUTSIDE the registry
 *      flock (including the large main binary) and proves the directory still
 *      matches the recorded raw key plus the whitespace-normalized install key.
 *   2. The returned `isCurrent` predicate runs INSIDE the registry critical
 *      section: the stat stamp is a fast pre-filter, and a matching stamp is
 *      still backed by a fresh byte re-hash (`traexSnapshotBytesStillMatch`),
 *      because coarse-timestamp filesystems can preserve the whole stamp across
 *      a same-size rewrite. Each occupant's predicate re-checks at its own
 *      decision instant; results are never reused across occupants.
 * The critical section still compares the exact keys of every current occupant,
 * including legacy rows. Never infer a running runtime's content from a mutable
 * install path.
 */
async function formattingCompatibleSnapshots(
  domain: TraexRuntimeDomain,
  snapshot: TraexRuntimeContent,
  cache: Map<string, SnapshotFormatProof>,
  readStamp?: (dir: string) => string | undefined,
): Promise<NonNullable<TraexStartRequest['formatCompatibleSnapshots']>> {
  if (!snapshot.snapshot || !snapshot.manifest?.installation) return [];
  try {
    const candidates = (readTraexRuntimeOccupants(domain) ?? [])
      .filter(occupant => occupant.comboKey && occupant.comboKey !== snapshot.comboKey && occupant.snapshotDir);
    if (candidates.length === 0) return [];
    const compatible: NonNullable<TraexStartRequest['formatCompatibleSnapshots']>[number][] = [];
    let requested: SnapshotFormatProof | undefined;
    // Each occupant's final check must re-read bytes at its own decision
    // instant. A byte-check result computed for an earlier occupant must not
    // be reused for a later one: the shared requested snapshot can be rewritten
    // between the sequential checks (the registry flock does not lock snapshot
    // file writes), and a coarse clock can keep the stamp unchanged. The stat
    // stamp is only a cheap pre-filter; a matching stamp still forces a fresh
    // byte re-hash.
    const currentStamp = (dir: string): string | undefined =>
      readStamp ? readStamp(dir) : traexSnapshotFormatStamp(dir);
    const proofStillCurrent = async (dir: string, proof: SnapshotFormatProof): Promise<boolean> => {
      if (currentStamp(dir) !== proof.stamp) return false;
      return traexSnapshotBytesStillMatch(dir, proof.hashes);
    };
    for (const occupant of candidates) {
      if (!occupant.snapshotDir) continue;
      try {
        const dir = occupant.snapshotDir;
        const oldManifest = readTraexSnapshotProvenance(dir)?.manifest;
        if (oldManifest?.comboKey === occupant.comboKey && oldManifest.traex &&
          (oldManifest.traex.sha256 !== snapshot.manifest.traex.sha256 || oldManifest.helper?.sha256 !== snapshot.manifest.helper?.sha256)) continue;
        requested ??= await verifiedSnapshotFormat(snapshot.dir, snapshot.comboKey, cache, readStamp);
        if (!requested) return [];
        const requestedProof = requested;
        const oldProof = await verifiedSnapshotFormat(dir, occupant.comboKey, cache, readStamp);
        if (!oldProof || oldProof.formatKey !== requestedProof.formatKey) continue;
        compatible.push({ occupantId: occupant.occupantId, comboKey: occupant.comboKey, snapshotDir: dir,
          isCurrent: async () => {
            try {
              return (await proofStillCurrent(snapshot.dir, requestedProof))
                && (await proofStillCurrent(dir, oldProof));
            } catch { /* A failed re-verification keeps the occupant blocking. */
              return false;
            }
          } });
      } catch { /* An unprovable old snapshot keeps blocking. */ }
    }
    return compatible;
  } catch {
    return [];
  }
}

/** Wrapper and Forge launches do not expose a content identity BotMux can
 * verify before exec. They deliberately retain their pre-handoff behaviour
 * instead of registering an unknown occupant that would serialise every
 * session sharing the same TRAE_HOME. A shebang entry selected via PATH or
 * cliPathOverride is equally opaque: snapshotting the script cannot freeze the
 * interpreter/leaf it launches, and moving it can break relative dependencies.
 * Native and unprovable entries remain coordinated; only a positively read
 * shebang is excluded. Callers pass the executable selected for THIS launch,
 * including the frozen session choice rather than the bot's current default. */
export function traexLaunchUsesSharedRuntimeGate(launch: {
  wrapperCli?: string | null;
  cliLaunchMode?: string | null;
}, executablePath?: string): boolean {
  if (launch.wrapperCli?.trim() || launch.cliLaunchMode === 'forge-traex') return false;
  if (!executablePath) return true;
  let fd: number | undefined;
  try {
    // Bound the read even for a large CLI. NONBLOCK plus fstat keeps a bad
    // configured FIFO/device from hanging the worker before it can report an
    // error. Follow symlinks, like exec, but never infer a wrapper from a name.
    fd = openSync(executablePath, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return true;
    const magic = Buffer.alloc(2);
    return readSync(fd, magic, 0, magic.length, 0) !== 2 || magic[0] !== 0x23 || magic[1] !== 0x21;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Revalidate an entry that was positively classified as an opaque script at
 * the start of this launch. Native/unreadable replacements must begin a fresh
 * attempt through the full gate instead of inheriting the script exemption. */
export function assertTraexOpaqueLaunchEntry(executablePath: string): void {
  if (traexLaunchUsesSharedRuntimeGate({}, executablePath)) {
    throw new Error(
      'TRAE runtime gate refused the start (launch-entry-changed): '
      + 'the opaque script entry became native or unprovable; retry startup through the shared runtime gate',
    );
  }
}

export interface TraexRuntimeGateInput {
  /** Defaults to the worker's own TRAE_HOME. */
  traeHome?: string;
  /** Directory holding `traex`, `traex-code-mode-host`, `trae-installation.json`. */
  releaseDir: string;
  /** Updatable install entry (the operator-selected / PATH-resolved alias, NOT
   *  realpath'd). When present the gate re-resolves it on every wait iteration,
   *  so a symlink switched A→B while this start waits is materialised as B
   *  instead of the release that happened to be current when the call began.
   *  `releaseDir` is then ignored. */
  entryPath?: string;
  /** Resolved leaf executable. When present it is the object whose content is
   *  hashed; `releaseDir` must be its directory. Keeping it explicit stops the
   *  gate from re-resolving a path that may have switched after the caller's
   *  own resolution. */
  executablePath?: string;
  workerPid: number;
  workerStart?: string;
  daemonPid: number;
  daemonStart?: string;
  /** Operator pinned an explicit executable: still occupies the domain and is
   *  still gated, it is only exempt from automatic switching. */
  fixedPath?: boolean;
  /** The pinned executable itself (required for fixedPath when `releaseDir`
   *  is not already that path). */
  fixedExecutablePath?: string;
  /** Override the default: snapshots are materialised unless fixedPath is set. */
  materialize?: boolean;
  /** Test seam forwarded to materializeTraexSnapshot for deterministic source
   *  mutation between capture and copy. Production callers omit it. */
  __testOnly_onCaptured?: (identity: TraexReleaseIdentity, attempt: number) => Promise<void> | void;
  /** Test seam: override the stat-stamp reader used by the format-compatibility
   *  freshness proof (proof capture and the in-lock predicate). Tests use it to
   *  simulate a coarse-timestamp filesystem where a same-size rewrite keeps the
   *  whole stamp identical. Production callers omit it. */
  __testOnlyStampReader?: (dir: string) => string | undefined;
  /** `false` materialises a frozen copy WITHOUT taking the cross-process
   *  domain lease. Used only for session-private caches (scratch COW), where
   *  this runtime cannot contend with another bot's process. */
  coordinate?: boolean;
  snapshotsRoot?: string;
  /** How long a start may wait for an incompatible runtime to exit. 0 means a
   *  single attempt; the caller then holds the input and retries later.
   *  `Infinity` waits until the domain frees or `abort` fires. */
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  /** Invoked once per distinct blocker signature while waiting, so the caller
   *  can surface a precise "waiting for old runtime" state without spamming. */
  onBlocked?: (blockers: TraexRuntimeBlocker[], detail: string) => void;
  /** Polled before every attempt. A non-empty return aborts the wait (the
   *  caller's spawn generation changed) and nothing is reserved or released. */
  abort?: () => string | undefined;
}

export interface TraexRuntimeLease {
  occupantId: string;
  domain: TraexRuntimeDomain;
  snapshot: TraexRuntimeContent;
  /** Capture-time source identity registered with this exact occupant. */
  installSignature?: string;
  /** Shared snapshot root used by mirror-residue recovery, retained so peer
   *  leases (including fixed-path parents) scan the same publish tree. */
  snapshotsRoot?: string;
  /** This lease only reserves the domain for a runtime this worker did not
   *  exec (adopt/reattach). Its content identity is unknown until backfilled,
   *  so it blocks incompatible starts and must never authorize one. */
  occupancyOnly?: boolean;
  /** Attach the real CLI birth identity after exec. Never releases the slot.
   *  `identity` backfills content and source-install proof for a record
   *  registered without them (adopt/reattach); it never replaces a proven key. */
  markRunning(
    cliPid: number,
    cliStart?: string,
    identity?: { comboKey?: string; installSignature?: string; validateContent?: () => boolean },
  ): Promise<void>;
  /** The process behind this lease does not run the object we registered.
   *  Downgrade the occupant to unknown so it blocks instead of authorizing a
   *  parallel start with an unproven identity. */
  markUnknown(cliPid?: number, cliStart?: string): Promise<void>;
  /** Persist that the leaf was reported dead but its process group was not
   *  proven gone. Pruning must keep blocking until the group is empty. */
  markDeathUnproven(cliPid: number): Promise<void>;
  /** False for a session-private scratch runtime. Such processes receive a
   *  distinct private ownership marker so coordinated domains can exclude them
   *  without treating every sanitized descendant as unrelated. */
  coordinate?: boolean;
  heartbeat(): Promise<void>;
  /** Only call once the CLI this lease started is provably gone. A CLI that
   *  cannot be proven gone is marked `draining` and keeps occupying. */
  release(fence?: TraexReleaseFence): Promise<void>;
  /** Spawn failed before any CLI existed. Explicit owner assertion. */
  abandon(): Promise<void>;
}

export function applyTraexRuntimeOwnershipEnv(
  env: NodeJS.ProcessEnv,
  lease: TraexRuntimeLease | undefined,
): void {
  // Nested daemon/worker environments can carry an older occupant. Clear it
  // first, then stamp only a coordinated NEW exec in its own domain.
  delete env[TRAEX_OCCUPANT_ID_ENV_KEY];
  delete env[TRAEX_DOMAIN_KEY_ENV_KEY];
  if (!lease || lease.occupancyOnly === true || !lease.occupantId || !lease.domain.registryPath) return;
  if (lease.coordinate === false) {
    env[TRAEX_OCCUPANT_ID_ENV_KEY] = `private-${lease.occupantId}`;
    env[TRAEX_DOMAIN_KEY_ENV_KEY] = 'private';
    return;
  }
  env[TRAEX_OCCUPANT_ID_ENV_KEY] = lease.occupantId;
  env[TRAEX_DOMAIN_KEY_ENV_KEY] = lease.domain.domainKey;
}

export type TraexGateAcquireResult =
  | { kind: 'granted'; lease: TraexRuntimeLease }
  | { kind: 'blocked'; blockers: TraexRuntimeBlocker[]; detail: string }
  /** The caller cancelled the wait (spawn superseded / shutting down). */
  | { kind: 'aborted'; reason: string }
  | {
      kind: 'error';
      reason:
        | 'uncoordinated'
        | 'launch-entry-changed'
        | 'snapshot-failed'
        | 'lock-timeout'
        | 'lock-unavailable'
        | 'lock-error'
        | 'registry-corrupt'
        | 'registry-unreadable';
      detail?: string;
    };

/** Files that make up one release identity, in a fixed order. */
const RELEASE_FILES = ['traex', 'traex-code-mode-host', 'trae-installation.json'] as const;

/**
 * Cheap (stat-only) signature of the release entry. It is used for daemon-side
 * pre-checks only — it can never authorize an overlap; the content `comboKey`
 * from the snapshot is the authority.
 */
export function computeTraexInstallSignature(releaseDir: string, executablePath?: string): string | undefined {
  const parts: string[] = [];
  const mainExecutable = executablePath ?? join(releaseDir, 'traex');
  for (const name of RELEASE_FILES) {
    try {
      const st = statSync(name === 'traex' ? mainExecutable : join(releaseDir, name), { bigint: true });
      parts.push(`${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`);
    } catch {
      // A release without the helper/installation file is legitimate; mark the
      // slot absent rather than failing the whole signature.
      parts.push('-');
    }
  }
  return parts.some((part) => part !== '-') ? parts.join('|') : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Shared install/publish roots used to prove a mirror-only crash residue has
 * no surviving writer.
 *
 * A `mirrorOnly` recovered row lost the per-row `snapshotDir`/`traexPath`
 * identities in the mirror-first crash window, so the registry cannot scan the
 * exact path that registration named. The gate instead supplies the shared
 * publish roots this launch knows:
 *   - the content-addressed snapshot root (`<root>/<comboKey>/traex` is what a
 *     materialised new exec actually runs); `snapshotDir` is the per-combo dir,
 *     so its parent is the shared root;
 *   - the resolved release directory (installed/adopted runtimes exec
 *     `<releaseDir>/traex`) and its parent (the versioned-release tree that
 *     also covers an older release still running after an upgrade).
 * The registry reclaims a residue only when every root scans definitively
 * empty; an unprovable scan or no roots keeps the barrier.
 */
export function traexMirrorResidueScanRoots(input: {
  snapshotDir?: string;
  /** Shared content-addressed snapshot root (the parent of per-combo dirs).
   *  Required by call paths that do not materialise a snapshot themselves
   *  (occupancy/precheck); production passes the worker/daemon environment's
   *  `defaultTraexSnapshotRoot()`, tests pass private temp roots. */
  snapshotsRoot?: string;
  releaseDir: string;
}): TraexWriterScanRoot[] {
  const roots: TraexWriterScanRoot[] = [];
  const add = (root: string | undefined, layout: TraexWriterScanRoot['layout']): void => {
    if (!root) return;
    if (!roots.some(existing => existing.path === root && existing.layout === layout)) {
      roots.push({ path: root, layout });
    }
  };
  add(input.snapshotsRoot, 'publish');
  if (input.snapshotDir) add(dirname(input.snapshotDir), 'publish');
  add(input.releaseDir, 'release');
  add(dirname(input.releaseDir), 'publish');
  return roots;
}

/** Resolve the physical leaf, keeping the lexical path when the entry is gone.
 *  The caller still materialises/hashes it, so a vanished entry fails closed
 *  there instead of silently retargeting. */
function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function leaseFor(
  domain: TraexRuntimeDomain,
  snapshot: TraexRuntimeContent,
  occupantId: string,
  occupancyOnly = false,
  coordinated = true,
  snapshotsRoot?: string,
): TraexRuntimeLease {
  let releaseCalled = false;
  let abandonCalled = false;
  return {
    occupantId,
    domain,
    snapshot,
    coordinate: coordinated,
    ...(snapshotsRoot ? { snapshotsRoot } : {}),
    ...(occupancyOnly ? { occupancyOnly: true } : {}),
    async markRunning(
      cliPid: number,
      cliStart?: string,
      identity?: { comboKey?: string; installSignature?: string; validateContent?: () => boolean },
    ): Promise<void> {
      const marked = await markTraexRuntimeRunning(domain, occupantId, {
        cliPid,
        ...(cliStart ? { cliStart } : {}),
        ...(snapshot.dir ? { snapshotDir: snapshot.dir } : {}),
        ...(identity?.comboKey ? { comboKey: identity.comboKey } : {}),
        ...(identity?.comboKey && identity.installSignature
          ? { installSignature: identity.installSignature } : {}),
        ...(identity?.validateContent ? { validateContent: identity.validateContent } : {}),
      });
      // false can mean either rejected content proof OR a failed persistence
      // attempt. Confirm the selected PID durably as unknown in either case;
      // never let settlement silently fall back to an older PID.
      if (!marked && !await markTraexRuntimeUnknown(domain, occupantId, {
        cliPid, ...(cliStart ? { cliStart } : {}),
        ...(snapshot.dir ? { snapshotDir: snapshot.dir } : {}),
      })) throw new Error(`TRAE runtime ${occupantId} could not persist its PID identity`);
      if (marked && identity?.comboKey && snapshot.comboKey === '') snapshot.comboKey = identity.comboKey;
    },
    async markUnknown(cliPid?: number, cliStart?: string): Promise<void> {
      const marked = await markTraexRuntimeUnknown(domain, occupantId, {
        ...(cliPid !== undefined ? { cliPid } : {}),
        ...(cliStart ? { cliStart } : {}),
        ...(snapshot.dir ? { snapshotDir: snapshot.dir } : {}),
      });
      if (!marked) throw new Error(`TRAE runtime ${occupantId} could not persist its PID identity`);
    },
    async markDeathUnproven(cliPid: number): Promise<void> {
      await markTraexRuntimeDeathUnproven(domain, occupantId, cliPid);
    },
    async heartbeat(): Promise<void> {
      await heartbeatTraexRuntime(domain, occupantId);
    },
    async release(fence?: TraexReleaseFence): Promise<void> {
      if (fence?.isCurrent?.() === false) throw new Error('TRAE attachment changed during lease settlement');
      if (releaseCalled) { fence?.onReleased?.(); return; }
      // A release may run before the kernel has reaped the CLI (exit handlers
      // fire in the same tick). Retry a bounded number of times; only a
      // proven release stops the lease. Otherwise the record stays and keeps
      // the domain, which is the fail-closed outcome.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (fence?.isCurrent?.() === false) throw new Error('TRAE attachment changed during lease settlement');
        if (await releaseTraexRuntime(domain, occupantId, { requireCliGone: true, ...fence })) {
          releaseCalled = true;
          return;
        }
        await sleep(100 * (attempt + 1));
      }
      throw new Error(`TRAE runtime ${occupantId} could not prove process exit; lease retained for retry`);
    },
    async abandon(): Promise<void> {
      if (abandonCalled) return;
      abandonCalled = true;
      await abandonTraexRuntime(domain, occupantId);
    },
  };
}

/**
 * Reserve the right to exec the release currently at `releaseDir`.
 *
 * `blocked` means an incompatible runtime still occupies the shared cache. The
 * caller MUST keep the input and retry; it must not substitute a different
 * binary. `error` means the gate could not be consulted and the caller MUST
 * refuse to start.
 */
export async function acquireTraexRuntimeLease(
  input: TraexRuntimeGateInput,
): Promise<TraexGateAcquireResult> {
  const now = input.now ?? Date.now;
  const coordinate = input.coordinate !== false;
  let domain: TraexRuntimeDomain | undefined;
  if (coordinate) {
    const traeHome = input.traeHome ?? traexHomeForDomain();
    const resolution: TraexDomainResolution = resolveTraexRuntimeDomain(traeHome);
    if (resolution.kind !== 'ready') {
      return {
        kind: 'error',
        reason: 'uncoordinated',
        detail: `${resolution.reason}${resolution.detail ? `: ${resolution.detail}` : ''}`,
      };
    }
    domain = resolution.domain;
  }

  const fixedExecutable = input.fixedPath === true
    ? (input.fixedExecutablePath ?? input.executablePath)
    : undefined;
  const shouldMaterialize = input.materialize ?? true;
  /**
   * Resolve the object this attempt would exec. Called once per wait iteration
   * when `entryPath` is given so a symlink switch (A→B→C) is observed instead
   * of being frozen at the start of the wait. A pinned fixed path is never
   * re-resolved: the operator chose that exact file.
   */
  const resolveLaunchTarget = (): { executablePath?: string; releaseDir: string } => {
    if (fixedExecutable) {
      return { executablePath: fixedExecutable, releaseDir: releaseDirForExecutable(fixedExecutable) };
    }
    if (input.entryPath) {
      const resolved = realpathOrSelf(input.entryPath);
      return { executablePath: resolved, releaseDir: releaseDirForExecutable(resolved) };
    }
    if (input.executablePath) {
      return {
        executablePath: input.executablePath,
        releaseDir: releaseDirForExecutable(input.executablePath),
      };
    }
    return { releaseDir: input.releaseDir };
  };
  const initialTarget = resolveLaunchTarget();
  const opaqueEntryError = (executablePath: string): TraexGateAcquireResult | undefined =>
    traexLaunchUsesSharedRuntimeGate({}, executablePath) ? undefined : {
      kind: 'error',
      reason: 'launch-entry-changed',
      detail: 'TRAE entry is now an opaque script; retry startup so the launcher is prepared at its original path',
    };
  const occupantId = [
    input.workerPid,
    input.workerStart ?? 'nostart',
    now(),
    Math.random().toString(36).slice(2, 10),
  ].join('-');
  if (!shouldMaterialize && !initialTarget.executablePath) {
    return {
      kind: 'error',
      reason: 'snapshot-failed',
      detail: 'an executable path is required to hash a non-materialised runtime',
    };
  }

  if (!coordinate) {
    // Session-private cache: freeze the object so a later install switch cannot
    // change what this runtime loads, but do not take a shared-domain lease.
    const aborted = input.abort?.();
    if (aborted) return { kind: 'aborted', reason: aborted };
    const changedEntry = opaqueEntryError(initialTarget.executablePath ?? join(initialTarget.releaseDir, 'traex'));
    if (changedEntry) return changedEntry;
    try {
      const snapshot = shouldMaterialize
        ? await materializeTraexSnapshot({
            releaseDir: initialTarget.releaseDir,
            ...(initialTarget.executablePath ? { executablePath: initialTarget.executablePath } : {}),
            snapshotsRoot: input.snapshotsRoot ?? defaultTraexSnapshotRoot(),
          })
        : await captureTraexExecutableIdentity(initialTarget.executablePath!);
      const changedSnapshot = opaqueEntryError(snapshot.traexPath);
      if (changedSnapshot) return changedSnapshot;
      return {
        kind: 'granted',
        lease: {
          occupantId,
          coordinate: false,
          domain: {
            domainKey: 'private',
            skillsDir: '',
            coordinationRoot: '',
            registryPath: 'private',
            lockPath: '',
            legacyLockPath: '',
            legacyRegistryPath: '',
          },
          snapshot,
          occupancyOnly: false,
          async markRunning() { /* private cache: nothing to record */ },
          async markUnknown() { /* private cache: nothing to record */ },
    async markDeathUnproven() { /* private cache: nothing to record */ },
          async heartbeat() { /* private cache: nothing to record */ },
          async release() { /* private cache: nothing to record */ },
          async abandon() { /* private cache: nothing to record */ },
        },
      };
    } catch (err) {
      return { kind: 'error', reason: 'snapshot-failed', detail: errorText(err) };
    }
  }

  if (!domain) {
    return { kind: 'error', reason: 'uncoordinated', detail: 'domain was not resolved' };
  }

  const deadline = now() + Math.max(0, input.waitMs ?? 0);
  const pollMs = Math.max(50, input.pollMs ?? 500);
  let reportedSignature: string | undefined;
  let snapshot: TraexRuntimeContent | undefined;
  let snapshotSignature: string | undefined;
  let installSignature: string | undefined;
  const formatCache = new Map<string, SnapshotFormatProof>();
  // Resolved once from the worker environment so materialisation and the
  // mirror-residue writer scan use the same per-bot snapshot root.
  const snapshotsRoot = input.snapshotsRoot ?? defaultTraexSnapshotRoot();

  for (;;) {
    const aborted = input.abort?.();
    if (aborted) return { kind: 'aborted', reason: aborted };
    // Re-read the mutable entry AFTER `abort` (which may itself be the point
    // where an upgrade lands) and re-materialise whenever it moved. The
    // registered `comboKey` therefore always names the bytes we are about to
    // exec, never the content that happened to be on disk earlier.
    const target = resolveLaunchTarget();
    // The entry can change while another runtime owns the domain. Never keep
    // the original native classification across that wait: end this attempt
    // visibly and let a fresh launch reclassify the newly selected script.
    const changedEntry = opaqueEntryError(target.executablePath ?? join(target.releaseDir, 'traex'));
    if (changedEntry) return changedEntry;
    const currentSignature = computeTraexInstallSignature(target.releaseDir, target.executablePath);
    if (!snapshot || currentSignature !== snapshotSignature) {
      try {
        snapshot = shouldMaterialize
          ? await materializeTraexSnapshot({
              releaseDir: target.releaseDir,
              ...(target.executablePath ? { executablePath: target.executablePath } : {}),
              snapshotsRoot,
              __testOnly_onCaptured: input.__testOnly_onCaptured,
            })
          : await captureTraexExecutableIdentity(target.executablePath!);
        snapshotSignature = snapshot.sourceSignature ?? currentSignature;
        installSignature = snapshot.sourceSignature ?? currentSignature;
      } catch (err) {
        return { kind: 'error', reason: 'snapshot-failed', detail: errorText(err) };
      }
    }
    const changedSnapshot = opaqueEntryError(snapshot.traexPath);
    if (changedSnapshot) return changedSnapshot;
    const formatCompatibleSnapshots = await formattingCompatibleSnapshots(
      domain, snapshot, formatCache, input.__testOnlyStampReader,
    );
    const abortedAfterProof = input.abort?.();
    if (abortedAfterProof) return { kind: 'aborted', reason: abortedAfterProof };
    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId,
      comboKey: snapshot.comboKey,
      formatCompatibleSnapshots,
      ownershipDomainKey: domain.domainKey,
      ...(installSignature ? { installSignature } : {}),
      ...(snapshot.snapshot ? { snapshotDir: snapshot.dir } : {}),
      mirrorResidueScanPaths: traexMirrorResidueScanRoots({
        snapshotDir: snapshot.dir,
        snapshotsRoot,
        releaseDir: target.releaseDir,
      }),
      workerPid: input.workerPid,
      ...(input.workerStart ? { workerStart: input.workerStart } : {}),
      daemonPid: input.daemonPid,
      ...(input.daemonStart ? { daemonStart: input.daemonStart } : {}),
      ...(input.fixedPath ? { fixedPath: true } : {}),
      now: now(),
    });
    if (decision.decision === 'start') {
      const lease = leaseFor(domain, snapshot, occupantId, false, input.coordinate !== false, snapshotsRoot);
      lease.installSignature = installSignature;
      return { kind: 'granted', lease };
    }
    if (decision.decision === 'blocked') {
      const signature = decision.blockers
        .map((blocker) => `${blocker.occupantId}:${blocker.comboKey}:${blocker.phase}`)
        .sort()
        .join('|');
      if (signature !== reportedSignature) {
        reportedSignature = signature;
        input.onBlocked?.(decision.blockers, describeTraexRuntimeBlockers(decision.blockers));
      }
      if (now() >= deadline) {
        return {
          kind: 'blocked',
          blockers: decision.blockers,
          detail: describeTraexRuntimeBlockers(decision.blockers),
        };
      }
      await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
      continue;
    }
    return { kind: 'error', reason: decision.reason, detail: decision.detail };
  }
}

export interface TraexRuntimeOccupancyInput {
  /** Defaults to the worker's own TRAE_HOME. */
  traeHome?: string;
  /** Configured release entry; used for status only, never as content proof. */
  releaseDir: string;
  /** The target CLI pid, when already known (adopt/reattach). Only pass it
   *  when it is proven to be the CLI; it becomes the record's prune identity. */
  cliPid?: number;
  cliStart?: string;
  workerPid: number;
  workerStart?: string;
  daemonPid: number;
  daemonStart?: string;
  fixedPath?: boolean;
  /**
   * `true` registers a runtime this worker did NOT exec: an adopted pane, a
   * persistent reattach, or an already-running app-server endpoint. It may be
   * registered beside an occupant because it is already alive; it is recorded
   * as unknown so it blocks every later start.
   *
   * `false`/undefined is the low-level fail-closed reservation for a NEW exec
   * whose content cannot be proven. The worker's wrapper/forge launch modes do
   * not call this API: they are excluded by traexLaunchUsesSharedRuntimeGate.
   */
  existingRuntime?: boolean;
  /** `false` for a session-private cache (scratch COW): freeze nothing and take
   *  no cross-process domain lease. */
  coordinate?: boolean;
  /** Shared content-addressed snapshot root scanned for mirror-only residues.
   *  Occupancy does not materialise a snapshot, so production omits this and
   *  the gate uses the worker environment's `defaultTraexSnapshotRoot()`. */
  snapshotsRoot?: string;
  /** How long a new exec may wait for incompatible occupants to exit. 0 means a
   *  single attempt; the caller then keeps its input and retries later. */
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  onBlocked?: (blockers: TraexRuntimeBlocker[], detail: string) => void;
  abort?: () => string | undefined;
}

function privateOccupancyLease(releaseDir: string): TraexRuntimeLease {
  return {
    occupantId: '',
    domain: {
      domainKey: 'private',
      skillsDir: '',
      coordinationRoot: '',
      registryPath: '',
      lockPath: '',
      legacyLockPath: '',
      legacyRegistryPath: '',
    },
    snapshot: { comboKey: '', dir: '', traexPath: releaseDir, reused: false, snapshot: false },
    occupancyOnly: true,
    async markRunning() { /* private cache: nothing to record */ },
    async markUnknown() { /* private cache: nothing to record */ },
    async markDeathUnproven() { /* private cache: nothing to record */ },
    async heartbeat() { /* private cache: nothing to record */ },
    async release() { /* private cache: nothing to record */ },
    async abandon() { /* private cache: nothing to record */ },
  };
}

export interface TraexRuntimePeerLeaseInput {
  workerPid: number;
  workerStart?: string;
  daemonPid: number;
  daemonStart?: string;
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  onBlocked?: (blockers: TraexRuntimeBlocker[], detail: string) => void;
  abort?: () => string | undefined;
}

/** Register a second real process against an already-frozen compatible runtime.
 * The peer shares content/snapshot facts, never the parent's scalar cliPid. */
export async function acquireTraexRuntimePeerLease(
  parent: TraexRuntimeLease,
  input: TraexRuntimePeerLeaseInput,
): Promise<TraexGateAcquireResult> {
  if (parent.occupancyOnly || parent.coordinate === false || !parent.snapshot.comboKey) {
    return { kind: 'error', reason: 'uncoordinated', detail: 'peer requires a proven coordinated lease' };
  }
  const parentRecord = readTraexRuntimeOccupants(parent.domain)
    ?.find(occupant => occupant.occupantId === parent.occupantId);
  if (!parentRecord || parentRecord.cliPid === undefined) {
    return { kind: 'error', reason: 'uncoordinated', detail: 'parent lease has no attached running CLI' };
  }
  const now = input.now ?? Date.now;
  const occupantId = [input.workerPid, input.workerStart ?? 'nostart', now(), Math.random().toString(36).slice(2, 10)].join('-');
  const installSignature = parent.installSignature ?? parent.snapshot.sourceSignature ?? parent.snapshot.manifest?.sourceSignature;
  const formatCache = new Map<string, SnapshotFormatProof>();
  const deadline = now() + Math.max(0, input.waitMs ?? 0);
  const pollMs = Math.max(50, input.pollMs ?? 500);
  let reportedSignature: string | undefined;
  for (;;) {
    const aborted = input.abort?.();
    if (aborted) return { kind: 'aborted', reason: aborted };
    const formatCompatibleSnapshots = await formattingCompatibleSnapshots(parent.domain, parent.snapshot, formatCache);
    const abortedAfterProof = input.abort?.();
    if (abortedAfterProof) return { kind: 'aborted', reason: abortedAfterProof };
    const decision = await acquireTraexRuntimeStart(parent.domain, {
      occupantId,
      comboKey: parent.snapshot.comboKey,
      formatCompatibleSnapshots,
      ownershipDomainKey: parent.domain.domainKey,
      ...(installSignature ? { installSignature } : {}),
      ...(parent.snapshot.snapshot ? { snapshotDir: parent.snapshot.dir } : {}),
      mirrorResidueScanPaths: traexMirrorResidueScanRoots({
        snapshotDir: parent.snapshot.dir,
        snapshotsRoot: parent.snapshotsRoot
          ?? (parent.snapshot.snapshot ? dirname(parent.snapshot.dir) : defaultTraexSnapshotRoot()),
        releaseDir: parent.snapshot.dir || releaseDirForExecutable(parent.snapshot.traexPath),
      }),
      workerPid: input.workerPid,
      ...(input.workerStart ? { workerStart: input.workerStart } : {}),
      daemonPid: input.daemonPid,
      ...(input.daemonStart ? { daemonStart: input.daemonStart } : {}),
      ...(parent.snapshot.snapshot === false ? { fixedPath: true } : {}),
      now: now(),
    });
    if (decision.decision === 'start') {
      const lease = leaseFor(parent.domain, parent.snapshot, occupantId, false, true, parent.snapshotsRoot);
      lease.installSignature = installSignature;
      return { kind: 'granted', lease };
    }
    if (decision.decision === 'blocked') {
      const signature = decision.blockers.map(blocker => `${blocker.occupantId}:${blocker.comboKey}:${blocker.phase}`).sort().join('|');
      if (signature !== reportedSignature) {
        reportedSignature = signature;
        input.onBlocked?.(decision.blockers, describeTraexRuntimeBlockers(decision.blockers));
      }
      if (now() >= deadline) {
        return { kind: 'blocked', blockers: decision.blockers, detail: describeTraexRuntimeBlockers(decision.blockers) };
      }
      await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
      continue;
    }
    return { kind: 'error', reason: decision.reason, detail: decision.detail };
  }
}

/**
 * Reserve the domain for a runtime this worker did NOT exec.
 *
 * Adopted panes, persistent reattaches and existing app-server endpoints are
 * already running: they are registered as UNKNOWN (`comboKey: ''`) without
 * demanding compatibility (`existingRuntime: true`). They never authorize a
 * parallel start, and a newer content waits for them to be proven gone. They
 * are never killed or retargeted.
 *
 * The worker's wrapper/forge modes are excluded before reaching this function;
 * see traexLaunchUsesSharedRuntimeGate. This API's unknown-new-exec branch stays
 * fail-closed for any other low-level caller.
 */
export async function acquireTraexRuntimeOccupancy(
  input: TraexRuntimeOccupancyInput,
): Promise<TraexGateAcquireResult> {
  const now = input.now ?? Date.now;
  const coordinate = input.coordinate !== false;
  if (!coordinate) {
    const aborted = input.abort?.();
    if (aborted) return { kind: 'aborted', reason: aborted };
    return { kind: 'granted', lease: privateOccupancyLease(input.releaseDir) };
  }
  const traeHome = input.traeHome ?? traexHomeForDomain();
  const resolution: TraexDomainResolution = resolveTraexRuntimeDomain(traeHome);
  if (resolution.kind !== 'ready') {
    return {
      kind: 'error',
      reason: 'uncoordinated',
      detail: `${resolution.reason}${resolution.detail ? `: ${resolution.detail}` : ''}`,
    };
  }
  const domain = resolution.domain;
  const occupantId = [
    input.workerPid,
    input.workerStart ?? 'nostart',
    now(),
    Math.random().toString(36).slice(2, 10),
  ].join('-');
  const deadline = now() + Math.max(0, input.waitMs ?? 0);
  const pollMs = Math.max(50, input.pollMs ?? 500);
  let reportedSignature: string | undefined;
  for (;;) {
    const aborted = input.abort?.();
    if (aborted) return { kind: 'aborted', reason: aborted };
    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId,
      comboKey: '',
      force: input.existingRuntime === true,
      occupancyOnly: input.existingRuntime === true,
      ...(input.releaseDir ? { traexPath: input.releaseDir } : {}),
      mirrorResidueScanPaths: traexMirrorResidueScanRoots({
        releaseDir: input.releaseDir,
        // The adopted runtime may itself exec from a content-addressed snapshot;
        // the residue scan must cover the same shared snapshot root as the main
        // lease, otherwise a live snapshot writer can be missed and the barrier
        // reclaimed in its presence (issue #4576 review P1).
        snapshotsRoot: input.snapshotsRoot ?? defaultTraexSnapshotRoot(),
      }),
      ...(input.cliPid !== undefined ? { cliPid: input.cliPid } : {}),
      ...(input.cliStart ? { cliStart: input.cliStart } : {}),
      workerPid: input.workerPid,
      ...(input.workerStart ? { workerStart: input.workerStart } : {}),
      daemonPid: input.daemonPid,
      ...(input.daemonStart ? { daemonStart: input.daemonStart } : {}),
      ...(input.fixedPath ? { fixedPath: true } : {}),
      now: now(),
    });
    if (decision.decision === 'start') {
      const snapshot: TraexRuntimeContent = {
        comboKey: '',
        dir: '',
        traexPath: input.releaseDir,
        reused: false,
        snapshot: false,
      };
      return { kind: 'granted', lease: leaseFor(domain, snapshot, occupantId, true, input.coordinate !== false) };
    }
    if (decision.decision === 'blocked') {
      const signature = decision.blockers
        .map((blocker) => `${blocker.occupantId}:${blocker.comboKey}:${blocker.phase}`)
        .sort()
        .join('|');
      if (signature !== reportedSignature) {
        reportedSignature = signature;
        input.onBlocked?.(decision.blockers, describeTraexRuntimeBlockers(decision.blockers));
      }
      if (now() >= deadline) {
        return {
          kind: 'blocked',
          blockers: decision.blockers,
          detail: describeTraexRuntimeBlockers(decision.blockers),
        };
      }
      await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
      continue;
    }
    return { kind: 'error', reason: decision.reason, detail: decision.detail };
  }
}

export type TraexRuntimePrecheck =
  | { state: 'free' }
  /** Same proven content is already running; a start is safe in parallel. */
  | { state: 'compatible'; occupants: string[] }
  | { state: 'blocked'; blockers: TraexRuntimeBlocker[]; detail: string }
  /** The registry could not be read. Treat as blocked for scheduling. */
  | { state: 'unknown'; detail: string };

/**
 * Read-only daemon-side pre-check.
 *
 * This deliberately does NOT hash the install (that is the worker's job before
 * exec). It compares the cheap install signature: if every occupant was
 * recorded from the same release signature, a new start is very likely the same
 * content. With unchanged main/helper stat signatures, verified snapshot
 * metadata can also prove a formatting-only change cheaply. Anything else is
 * `blocked` so the scheduler defers instead of
 * spawning into a possible overlap. A false `blocked` only delays a run; a
 * false `compatible` would break the guarantee, hence unknown signatures are
 * never compatible.
 */
export function precheckTraexRuntime(input: {
  traeHome?: string;
  releaseDir: string;
  executablePath?: string;
  now?: number;
  /** Private snapshot root for deterministic tests; production uses the
   *  daemon environment's shared `defaultTraexSnapshotRoot()`. */
  snapshotsRoot?: string;
}): TraexRuntimePrecheck {
  const traeHome = input.traeHome ?? traexHomeForDomain();
  const resolution = resolveTraexRuntimeDomain(traeHome);
  if (resolution.kind !== 'ready') {
    return { state: 'unknown', detail: `${resolution.reason}${resolution.detail ? `: ${resolution.detail}` : ''}` };
  }
  // Advisory only: this deliberately does NOT seed the relocated registry from
  // the legacy in-skills file. The authoritative seed runs under the new
  // domain's flock inside acquireTraexRuntimeStart, so a scheduler precheck can
  // never race a worker's registration and clobber it.
  const occupants = readTraexRuntimeOccupants(resolution.domain);
  if (!occupants) return { state: 'unknown', detail: 'registry unreadable' };
  const now = input.now ?? Date.now();
  const releaseDir = input.executablePath
    ? releaseDirForExecutable(input.executablePath)
    : input.releaseDir;
  // Rows an older release seeded without `mirrorOnly` are tagged in memory only
  // so the scheduler does not park a domain on an already-stuck upgrade residue;
  // the persistent seed migration and reclaim happen in the spawned worker.
  const upgradedOccupants = tagLegacyMirrorResidueRows(occupants);
  const reconciled = reconcileTraexStartingOrphans(upgradedOccupants, now);
  // Advisory only: the authoritative reclaim + persistence happens inside
  // acquireTraexRuntimeStart. Running the same mirror-residue policy here lets
  // the scheduler stop parking a scheduled run on a residue that is already
  // eligible for bounded reclamation; the spawned worker's gate then commits it.
  const mirrorReconciled = reconcileMirrorOnlyResidues(
    reconciled.occupants,
    now,
    traexMirrorResidueScanRoots({
      releaseDir,
      snapshotsRoot: input.snapshotsRoot ?? defaultTraexSnapshotRoot(),
    }),
  );
  const alive = mirrorReconciled.occupants.filter((occupant) => occupantLiveness(occupant, now) !== 'dead');
  if (alive.length === 0) return { state: 'free' };
  const signature = computeTraexInstallSignature(releaseDir, input.executablePath);
  const blockers: TraexRuntimeBlocker[] = [];
  for (const occupant of alive) {
    // An occupant whose content was never proven can never be "the same
    // version": an equal stat signature says nothing about what it runs.
    if (occupant.comboKey.length === 0) {
      blockers.push({
        occupantId: occupant.occupantId,
        comboKey: occupant.comboKey,
        phase: occupant.phase,
        fixedPath: occupant.fixedPath === true,
        ...(occupant.cliPid !== undefined ? { pid: occupant.cliPid } : {}),
      });
      continue;
    }
    const sameSignature = signature !== undefined
      && occupant.installSignature !== undefined
      && occupant.installSignature === signature;
    // Equal signatures are only "very likely the same content"; they never
    // authorize anything on their own. A missing signature on either side is
    // treated as incompatible so the scheduler defers rather than risks an
    // overlap.
    if (sameSignature) continue;
    // Advisory only: unchanged program signatures let the worker perform the
    // full byte-hash proof. Retain all unknown/changed-program blockers here.
    if (signature && occupant.installSignature && occupant.snapshotDir
      && signature.split('|').slice(0, 2).join('|') === occupant.installSignature.split('|').slice(0, 2).join('|')) {
      try {
        const provenance = readTraexSnapshotProvenance(occupant.snapshotDir);
        const manifest = provenance?.manifest;
        if (manifest?.installation && manifest.comboKey === occupant.comboKey
          && comboKeyFromHashes({
            traex: manifest.traex.sha256, helper: manifest.helper?.sha256, installation: manifest.installation.sha256,
          }) === occupant.comboKey) {
          const oldFormat = traexInstallationFormatKey(join(occupant.snapshotDir, 'trae-installation.json'), manifest.installation.sha256);
          if (oldFormat && oldFormat === traexInstallationFormatKey(join(releaseDir, 'trae-installation.json'))) continue;
        }
      } catch { /* A malformed provenance cannot make the scheduler skip its blocker. */ }
    }
    blockers.push({
      occupantId: occupant.occupantId,
      comboKey: occupant.comboKey,
      phase: occupant.phase,
      fixedPath: occupant.fixedPath === true,
      ...(occupant.cliPid !== undefined ? { pid: occupant.cliPid } : {}),
    });
  }
  if (blockers.length > 0) {
    return { state: 'blocked', blockers, detail: describeTraexRuntimeBlockers(blockers) };
  }
  return { state: 'compatible', occupants: alive.map((occupant) => occupant.occupantId) };
}

/** Recover both content and cheap scheduling identity for an already-running
 * executable. The display path is only a hint: prove it still names the same
 * object the kernel reported before hashing it. An unlink+in-place replacement
 * therefore stays unknown instead of relabelling old process bytes as new. */
export async function captureTraexRunningContentIdentity(
  running: ExecutableIdentity,
): Promise<{ comboKey: string; installSignature?: string } | undefined> {
  if (!sameExecutableObject(running, resolveInstallIdentity(running.path))) return undefined;
  const provenance = readTraexSnapshotProvenance(running.path);
  if (provenance) {
    return {
      comboKey: provenance.manifest.comboKey,
      ...(provenance.sourceSignature ? { installSignature: provenance.sourceSignature } : {}),
    };
  }
  const comboKey = (await captureTraexExecutableIdentity(running.path)).comboKey;
  if (!comboKey) return undefined;
  const installSignature = computeTraexInstallSignature(releaseDirForExecutable(running.path), running.path);
  return {
    comboKey,
    ...(installSignature ? { installSignature } : {}),
  };
}

/**
 * Reattach proof for a real native TRAE leaf, including Darwin. Keep this
 * separate from generic install-watch identity: enabling shared-cache recovery
 * must not enable automatic stale-process reclamation for other CLIs.
 *
 * A PID/birth tuple alone is insufficient: exec preserves both. Match the
 * kernel's mapped vnode to the file we hash, then recheck after hashing and
 * once more inside the registry write lock. A replaced/unlinked/unreadable
 * image stays unknown rather than borrowing the current install's identity.
 */
export async function captureTraexRunningPidContentIdentity(
  pid: number,
  expectedStart?: string,
): Promise<{ comboKey: string; installSignature?: string; validateContent: () => boolean } | undefined> {
  if (!expectedStart || readProcessStartIdentity(pid) !== expectedStart) return undefined;
  const readObject = (): { executable: ExecutableIdentity; birth: string } | undefined => {
    if (process.platform !== 'darwin') {
      const executable = readRunningExeIdentity(pid, expectedStart);
      return executable ? { executable, birth: expectedStart } : undefined;
    }
    const image = darwinReadExecutableImage(pid);
    if (!image || !isPrivateDarwinRuntimeFile(image.path)) return undefined;
    const executable = resolveInstallIdentity(image.path);
    if (!executable || BigInt.asUintN(32, BigInt(executable.dev)).toString() !== image.dev
      || executable.ino !== image.ino) return undefined;
    const after = darwinReadExecutableImage(pid);
    if (!after || after.procStart !== image.procStart || after.path !== image.path
      || after.dev !== image.dev || after.ino !== image.ino) return undefined;
    return { executable, birth: image.procStart };
  };
  const original = readObject();
  if (!original) return undefined;
  const releaseDir = releaseDirForExecutable(original.executable.path);
  const releaseSignature = computeTraexInstallSignature(releaseDir, original.executable.path);
  if (!releaseSignature) return undefined;
  const identity = await captureTraexRunningContentIdentity(original.executable);
  const validateContent = (): boolean => {
    if (readProcessStartIdentity(pid) !== expectedStart) return false;
    if (computeTraexInstallSignature(releaseDir, original.executable.path) !== releaseSignature) return false;
    const current = readObject();
    return !!current && current.birth === original.birth
      && sameExecutableObject(current.executable, original.executable);
  };
  return identity && validateContent() ? { ...identity, validateContent } : undefined;
}

/** Birth token for the worker's own daemon parent (used when reserving). */
export function daemonBirthIdentity(): { daemonPid: number; daemonStart?: string } {
  const daemonPid = process.ppid;
  const daemonStart = readProcessStartIdentity(daemonPid);
  return { daemonPid, ...(daemonStart ? { daemonStart } : {}) };
}

/** Test seam: the gate itself keeps no state; exported for symmetry. */
export function __testOnly_gateDomainKey(traeHome: string): string | undefined {
  const resolution = resolveTraexRuntimeDomain(traeHome);
  return resolution.kind === 'ready' ? resolution.domain.domainKey : undefined;
}
