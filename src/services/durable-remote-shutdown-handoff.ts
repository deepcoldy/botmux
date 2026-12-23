/**
 * Publish the trusted-host handoffs of a stopping replica.
 *
 * A Session's first turn is admitted before its worker reports any remote
 * state, and worker lineage reports only reach the replica-local store. A
 * successor that claims the handoff reads the canonical record first, so each
 * Session's remote snapshot is committed BEFORE its handoff row becomes
 * visible: another live replica can claim that row within a second. A commit
 * that fails or runs out of time still hands off; successors take over a
 * record without remote state like an ordinary message takeover would.
 */
export interface RemoteShutdownSnapshotOutcome {
  kind: string;
  reason?: string;
}

export async function publishRemoteShutdownHandoffs<P>(
  plans: readonly P[],
  deps: {
    commitSnapshot(plan: P): Promise<RemoteShutdownSnapshotOutcome>;
    enqueueHandoff(plan: P): Promise<void>;
    /** Upper bound for one snapshot commit; the shutdown budget is shared. */
    snapshotTimeoutMs: number;
    onSnapshotNotCommitted?(plan: P, outcome: RemoteShutdownSnapshotOutcome): void;
  },
): Promise<void> {
  await Promise.all(plans.map(async plan => {
    const outcome = await commitWithin(() => deps.commitSnapshot(plan), deps.snapshotTimeoutMs);
    if (outcome.kind !== 'committed' && outcome.kind !== 'unchanged') {
      deps.onSnapshotNotCommitted?.(plan, outcome);
    }
    await deps.enqueueHandoff(plan);
  }));
}

async function commitWithin(
  commit: () => Promise<RemoteShutdownSnapshotOutcome>,
  timeoutMs: number,
): Promise<RemoteShutdownSnapshotOutcome> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      commit().catch((error: unknown) => ({
        kind: 'error',
        reason: error instanceof Error ? error.message : String(error),
      })),
      new Promise<RemoteShutdownSnapshotOutcome>(resolve => {
        timer = setTimeout(() => resolve({ kind: 'timed_out' }), Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
