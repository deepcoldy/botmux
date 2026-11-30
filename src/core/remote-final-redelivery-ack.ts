import type { DaemonSession } from './types.js';
import { waitAllWithin } from './producer-quiescence.js';

/** How long an orphan-reconcile proof owner may stay alive for its
 * re-delivered finals' acknowledgement. The proof runs in the background, so
 * this covers a provider state save on shared storage, not a user wait. */
export const ORPHAN_PROOF_FINAL_ACK_WAIT_MS = 5_000;

/** Re-delivered Remote Runner finals whose provider copy may only be forgotten
 * once the worker's `final_ack` reaches the provider.
 *
 * The daemon answers `final_output_persisted`, the worker forwards `final_ack`
 * to the provider and reports `remote_final_acknowledged` back. A caller that
 * retires the worker right after handing a re-delivered final off (such as an
 * orphan-reconcile proof owner) waits here first; otherwise the provider keeps
 * its copy and re-delivers it on every later attach. */
export function beginRemoteFinalRedeliveryAck(ds: DaemonSession, turnId: string): () => void {
  let resolve!: () => void;
  const settled = new Promise<void>(done => { resolve = done; });
  const pending = ds.remoteFinalRedeliveryAcks ??= new Map();
  const previous = pending.get(turnId);
  const entry = {
    settled,
    settle: () => {
      if (pending.get(turnId) === entry) pending.delete(turnId);
      if (pending.size === 0 && ds.remoteFinalRedeliveryAcks === pending) delete ds.remoteFinalRedeliveryAcks;
      resolve();
    },
  };
  // Install the newest entry before superseding the previous one. The old
  // entry's settle() runs identity-based map cleanup; with the key already
  // pointing at `entry` it neither deletes the key nor detaches the map from
  // `ds`. Otherwise the replacement's forced settle would empty the map and
  // delete `ds.remoteFinalRedeliveryAcks`, leaving the newest entry on an
  // orphan Map: the worker's later `remote_final_acknowledged` IPC could not
  // settle it and waitForRemoteFinalRedeliveryAcks() returned immediately,
  // retiring the proof owner while the provider still held the final copy.
  // The superseded waiter itself is released right away.
  pending.set(turnId, entry);
  previous?.settle();
  return entry.settle;
}

/** The worker reported the provider's answer to `final_ack` for this turn. */
export function settleRemoteFinalRedeliveryAck(ds: DaemonSession, turnId: string): void {
  ds.remoteFinalRedeliveryAcks?.get(turnId)?.settle();
}

/** Wait until every re-delivered final handed to this session has either been
 * acknowledged to the provider or deliberately left with it. Bounded: on
 * timeout the provider simply keeps its copy for the next attach. */
export async function waitForRemoteFinalRedeliveryAcks(
  ds: DaemonSession,
  deadlineMs: number,
  now: () => number = Date.now,
): Promise<boolean> {
  // Let an already-queued IPC handler register its re-delivery first.
  await Promise.resolve();
  for (;;) {
    const pending = [...(ds.remoteFinalRedeliveryAcks?.values() ?? [])].map(entry => entry.settled);
    if (pending.length === 0) return true;
    if (!await waitAllWithin(pending, deadlineMs, now)) return false;
  }
}
