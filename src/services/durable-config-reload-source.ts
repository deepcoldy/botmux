import type {
  DurableConfigCoordinator,
  DurableConfigInspection,
  DurableConfigScope,
} from './durable-config-coordinator.js';

/**
 * What a config reload watcher checks on every tick.
 *
 * Checking by reading the file directly on every tick hits shared storage
 * repeatedly and can stall worker threads if a network volume hangs.
 *
 * The committed revision and digest live in the coordination store. While they
 * match what the last file inspection found, nothing changed: return that
 * inspection again without touching the volume. The file is read only when a
 * new generation was committed — once per config change — or while the last
 * read had not settled into `in_sync`. Configuration bytes stay out of the
 * coordination store (its CAS record is hash-only by design).
 *
 * A write in flight (`prepared`) keeps the applied generation for up to
 * {@link PREPARED_WRITE_GRACE_MS}: the next tick picks the commit up shortly
 * afterward without parking the watcher on its longer blocked-retry cadence.
 * A write still prepared after the grace period is reported as blocked from
 * the file inspection.
 */
export const PREPARED_WRITE_GRACE_MS = 30_000;

export function committedConfigInspector(input: {
  coordinator: Pick<DurableConfigCoordinator, 'readCommitted' | 'inspect'>;
  scope: DurableConfigScope;
  path: string;
  /** The inspection the watcher started from (read from the file at startup). */
  initial?: DurableConfigInspection;
  now?: () => number;
}): () => Promise<DurableConfigInspection> {
  const { coordinator, scope, path } = input;
  const now = input.now ?? Date.now;
  let last = input.initial;
  let preparedSince: number | undefined;
  let seq = 0;
  return async () => {
    const callId = ++seq;
    const committed = await coordinator.readCommitted({ scope });
    if (committed.phase === 'prepared' && last?.status === 'in_sync') {
      if (callId === seq) preparedSince ??= now();
      if (preparedSince !== undefined && now() - preparedSince < PREPARED_WRITE_GRACE_MS) return last;
    } else if (callId === seq) {
      preparedSince = undefined;
    }
    if (
      last?.status === 'in_sync'
      && committed.phase === 'committed'
      && committed.recordRevision === last.recordRevision
      && committed.committedSha256 === last.fileSha256
    ) {
      return last;
    }
    const inspection = await coordinator.inspect({ scope, path });
    // Guard against a late-settling abandoned inspection clobbering a newer
    // observation (e.g. overwriting `content_drift` back to stale `in_sync`).
    if (callId === seq) last = inspection;
    return inspection;
  };
}
