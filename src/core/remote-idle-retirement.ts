import type { DaemonSession } from './types.js';
import type { RemoteShutdownDetachOutcome } from './remote-shutdown-detach.js';

/**
 * One idle remote session's retirement in durable primary mode: detach the
 * worker transactionally, commit its lineage to the canonical record, release
 * the route lease, and only then drop the local projection.
 *
 * Every step that fails leaves the session in a state the next message can
 * still serve: a refused detach keeps the worker; a snapshot or lease failure
 * keeps the workerless projection and the lease, so this replica resumes it
 * from its own up-to-date record instead of a peer resuming a lagging one.
 */
export type RemoteIdleRetirementOutcome =
  | { kind: 'retired'; leaseReleased: boolean }
  | { kind: 'refused'; reason: string }
  | { kind: 'suspended_local'; reason: string };

export interface RemoteIdleRetirementSteps {
  detach(ds: DaemonSession): Promise<RemoteShutdownDetachOutcome>;
  /** Cancel restarts and per-worker timers once the worker is detached. */
  retireWorker(ds: DaemonSession): void;
  commitSnapshot(ds: DaemonSession): Promise<{ kind: string; reason?: string }>;
  releaseLease(ds: DaemonSession): Promise<boolean>;
  dropLocalProjection(ds: DaemonSession): void;
}

export async function retireIdleRemoteSession(
  ds: DaemonSession,
  steps: RemoteIdleRetirementSteps,
): Promise<RemoteIdleRetirementOutcome> {
  const detached = await steps.detach(ds);
  if (!detached.ok) return { kind: 'refused', reason: detached.error };
  steps.retireWorker(ds);
  const snapshot = await steps.commitSnapshot(ds)
    .catch((error: unknown) => ({ kind: 'error', reason: String(error) }));
  if (snapshot.kind !== 'committed' && snapshot.kind !== 'unchanged') {
    return {
      kind: 'suspended_local',
      reason: `snapshot not committed (${snapshot.kind}${snapshot.reason ? `: ${snapshot.reason}` : ''})`,
    };
  }
  let leaseReleased: boolean;
  try {
    leaseReleased = await steps.releaseLease(ds);
  } catch (error) {
    return { kind: 'suspended_local', reason: `lease release failed (${String(error)})` };
  }
  steps.dropLocalProjection(ds);
  return { kind: 'retired', leaseReleased };
}
