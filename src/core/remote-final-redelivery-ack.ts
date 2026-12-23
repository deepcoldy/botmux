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
export function beginRemoteFinalRedeliveryAck(
  ds: DaemonSession,
  turnId: string,
  persistRequestId?: string,
): () => void {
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
  if (persistRequestId) {
    const pendingPersistence = ds.remoteFinalRedeliveryPersistence ??= new Map();
    // requestId is unique per final_output IPC. A new hand-off of the same turn
    // supersedes older request outcomes only AFTER the new entry is installed;
    // otherwise supersede cleanup could detach the Map with the new entry.
    let resolvePersisted!: (ok: boolean) => void;
    const persisted = new Promise<boolean>(done => { resolvePersisted = done; });
    const persistenceEntry = {
      turnId,
      settled: persisted,
      settle: (ok: boolean) => {
        // A false outcome is retained as current-turn evidence: a caller that
        // starts waiting only after the failure must not mistake an empty Map
        // for success. A newer request for the same turn explicitly supersedes it.
        if (ok && pendingPersistence.get(persistRequestId) === persistenceEntry) {
          pendingPersistence.delete(persistRequestId);
        }
        if (ok && pendingPersistence.size === 0 && ds.remoteFinalRedeliveryPersistence === pendingPersistence) {
          delete ds.remoteFinalRedeliveryPersistence;
        }
        resolvePersisted(ok);
      },
    };
    pendingPersistence.set(persistRequestId, persistenceEntry);
    for (const existing of [...pendingPersistence.values()]) {
      if (existing !== persistenceEntry && existing.turnId === turnId) existing.settle(true);
    }
  }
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

/** Record the daemon's exact final_output delivery result before any provider
 * acknowledgement or worker-retirement decision. */
export function noteRemoteFinalRedeliveryPersisted(
  ds: DaemonSession,
  persistRequestId: string,
  ok: boolean,
): void {
  ds.remoteFinalRedeliveryPersistence?.get(persistRequestId)?.settle(ok);
}

/** Missing-remote terminalization must not kill the only worker holding a final
 * before the daemon has durably handed it off. Unlike an ack wait, this accepts
 * "persisted, provider ack still pending" because no later reattach is needed. */
export async function waitForRemoteFinalRedeliveryPersistence(
  ds: DaemonSession,
  deadlineMs: number,
  now: () => number = Date.now,
): Promise<boolean> {
  await Promise.resolve();
  for (;;) {
    const pending = [...(ds.remoteFinalRedeliveryPersistence?.values() ?? [])]
      .map(entry => entry.settled);
    if (pending.length === 0) return true;
    if (!await waitAllWithin(pending, deadlineMs, now)) return false;
    if ((await Promise.all(pending)).some(ok => !ok)) return false;
  }
}
