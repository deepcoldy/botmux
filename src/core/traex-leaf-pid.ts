import { isZombieProcess } from './session-scope.js';
import { readAttestedProcessStartIdentity } from '../utils/process-identity.js';
import {
  cliIdForComm,
  findLaunchedCliPid,
  readComm,
  scheduleWrapperRealCliPid,
  snapshotChildPids,
  type WrapperRealPidResolveDeps,
} from './session-discovery.js';

/**
 * Locating the real TRAE process under a launcher.
 *
 * Under an ordinary Node wrapper, file sandbox / credential-only bwrap / Forge,
 * the pane process is a launcher; only the `traex` leaf holds the rollout fd the submit-ownership gate
 * (findTraexRolloutSetByPid) reads. Until the leaf is bound, every submit is
 * confirmed WITHOUT a session id, the transcript bridge never attaches, and the
 * turn is retired when its pre-start lease expires — the reply is lost.
 *
 * Depth: the network-policy sandbox stacks the most layers. Measured on a real
 * launch (unshare + slirp4netns + bwrap), counting from the pane's first child:
 *   scope payload: sandbox-network-runner → unshare → runner --inside
 *   → network-filter sh → its pipeline subshell (exec'd to the isolation sh)
 *   → isolation subshell (exec'd to bwrap) → bwrap pid-ns init → traex
 * puts traex at depth 7 below the session-scope supervisor and 8 below an OSC
 * relay in front of it, past the generic 6-level wrapper search. The bound
 * leaves headroom for one more wrapper (e.g. a wrapperCli in the sandbox).
 */
const TRAEX_LEAF_SEARCH_DEPTH = 16;

/**
 * The launcher may need far longer than a wrapperCli to fork TRAE: the network
 * runner alone waits up to 10s each for its namespace and its slirp link, and
 * bwrap/scratch setup comes on top. Keep looking for as long as the same backend
 * still runs the same pane child (the shared stale-backend fence ends the loop
 * on close / respawn); the cap only bounds a launcher that never forks TRAE.
 */
const TRAEX_LEAF_RETRY_INTERVAL_MS = 500;
const TRAEX_LEAF_RETRY_MAX_ATTEMPTS = 600;

export interface TraexLeafProbes {
  childrenOf?: (pid: number) => number[];
  commOf?: (pid: number) => string | undefined;
  cmdlineOf?: (pid: number) => string[];
  isZombie?: (pid: number) => boolean;
  processStartOf?: (pid: number) => string | undefined;
}

export function isTraexProcess(
  pid: number,
  commOf: TraexLeafProbes['commOf'] = readComm,
  isZombie: NonNullable<TraexLeafProbes['isZombie']> = isZombieProcess,
): boolean {
  const comm = commOf(pid);
  return comm !== undefined && cliIdForComm(comm, 'traex') === 'traex' && !isZombie(pid);
}

/** Shallowest `traex` descendant of `launcherPid` (null until it is forked).
 *  One process-table read per call regardless of chain depth. */
export function findTraexLeafPid(launcherPid: number, probes: TraexLeafProbes = {}): number | null {
  return findLaunchedCliPid(launcherPid, 'traex', TRAEX_LEAF_SEARCH_DEPTH, {
    childrenOf: probes.childrenOf ?? snapshotChildPids(),
    ...(probes.commOf ? { commOf: probes.commOf } : {}),
    ...(probes.cmdlineOf ? { cmdlineOf: probes.cmdlineOf } : {}),
    ...(probes.isZombie ? { isZombie: probes.isZombie } : {}),
  });
}

/** Fallback for a live candidate whose birth cannot be read on both sides.
 * A PID recycled by another session is outside this launcher's tree. */
function traexLaunchTreeContains(
  launcherPid: number,
  targetPid: number,
  probes: TraexLeafProbes,
): boolean {
  if (targetPid === launcherPid) return true;
  const childrenOf = probes.childrenOf ?? snapshotChildPids();
  const seen = new Set<number>([launcherPid]);
  let frontier = [launcherPid];
  for (let depth = 0; depth < TRAEX_LEAF_SEARCH_DEPTH && frontier.length > 0; depth++) {
    const next: number[] = [];
    for (const pid of frontier) {
      for (const child of childrenOf(pid)) {
        if (child === targetPid) return true;
        if (seen.has(child)) continue;
        seen.add(child);
        next.push(child);
      }
    }
    frontier = next;
  }
  return false;
}

/** The pid the TRAE ownership gate must read. Outside launcher shapes the
 *  candidate is returned unchanged; a candidate that already IS TRAE is kept
 *  (a deeper TRAE child, if any, is not this session's root). Otherwise descend
 *  to the leaf, failing closed to the candidate while it is not forked yet. */
export function resolveTraexOwnershipPid(
  candidatePid: number,
  launcherActive: boolean,
  probes: TraexLeafProbes = {},
): number {
  if (!launcherActive || !candidatePid) return candidatePid;
  if (isTraexProcess(candidatePid, probes.commOf, probes.isZombie)) return candidatePid;
  const leaf = findTraexLeafPid(candidatePid, probes);
  // exec is independent of this JS walk. A launcher may have become the
  // native root while its now-visible subagent was being discovered.
  return isTraexProcess(candidatePid, probes.commOf, probes.isZombie) ? candidatePid : leaf ?? candidatePid;
}

export type TraexLeafResolveDeps = Omit<WrapperRealPidResolveDeps, 'findRealPid' | 'intervalMs' | 'maxAttempts'> & {
  probes?: TraexLeafProbes;
  /** Ownership PID wired by synchronous resolution before this timer starts. */
  initialAppliedPid?: number;
  /** Birth captured at that synchronous selection, before PID reuse can win. */
  initialAppliedProcStart?: string;
};

/** Retry loop binding the TRAE leaf under `launcherPid` (see the budget note). */
export function scheduleTraexLeafPidResolve(launcherPid: number, deps: TraexLeafResolveDeps): void {
  const { probes, initialAppliedPid = launcherPid, initialAppliedProcStart, ...rest } = deps;
  const processStartOf = probes?.processStartOf ?? readAttestedProcessStartIdentity;
  let appliedPid = initialAppliedPid;
  let appliedProcStart = initialAppliedProcStart
    ?? (initialAppliedPid === launcherPid ? processStartOf(initialAppliedPid) : undefined);
  const applyRealPid = (pid: number): unknown => {
    const procStart = processStartOf(pid);
    const result = rest.applyRealPid(pid);
    if (result !== false) {
      appliedPid = pid;
      appliedProcStart = procStart;
    }
    return result;
  };
  scheduleWrapperRealCliPid(launcherPid, {
    ...rest,
    applyRealPid,
    // macOS may not expose exact argv, so a metadata probe can still match.
    // Keep watching it until the bounded startup loop ends or the root execs.
    isAppliedPidValid: rest.isAppliedPidValid ?? (pid => {
      if (pid !== appliedPid || !isTraexProcess(pid, probes?.commOf, probes?.isZombie)) return false;
      const currentProcStart = processStartOf(pid);
      if (appliedProcStart && currentProcStart) return currentProcStart === appliedProcStart;
      // Procfs-denied Linux cannot always read a birth. Do not reapply on every
      // tick in that shape; lineage still rejects a PID reused by another tree.
      return traexLaunchTreeContains(launcherPid, pid, probes ?? {});
    }),
    findRealPid: lp => {
      const leaf = findTraexLeafPid(lp, probes);
      return isTraexProcess(lp, probes?.commOf, probes?.isZombie) ? lp : leaf;
    },
    // A direct install (or launcher which exec'd TRAE) already is the owned
    // root. A descendant may be a subagent, not a more authoritative CLI.
    isDirectLeaf: lp => {
      if (!isTraexProcess(lp, probes?.commOf, probes?.isZombie)) return false;
      // A shell can run a short-lived traex probe before exec'ing the TUI at
      // the original PID. Publish that root before stopping discovery.
      return appliedPid === lp || applyRealPid(lp) !== false;
    },
    intervalMs: TRAEX_LEAF_RETRY_INTERVAL_MS,
    maxAttempts: TRAEX_LEAF_RETRY_MAX_ATTEMPTS,
  });
}
