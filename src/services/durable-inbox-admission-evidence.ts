import { createHash } from 'node:crypto';
import type {
  DurableAuxiliaryStateStore,
  DurableJson,
  DurableSessionLeaseStore,
} from './durable-coordination.js';

export type DurableInboxAdmissionEvidenceStore = DurableSessionLeaseStore & DurableAuxiliaryStateStore;
export type DurableInboxAdmissionEvidence = 'present' | 'absent' | 'unknown';

const DISPATCH_STARTED = 'botmux.inbox.dispatch-started';
const WORKER_ACCEPTED = 'botmux.inbox.worker-accepted';

function stateKey(eventId: string): string {
  return `auxiliary::inbox-worker-accepted::${createHash('sha256').update(eventId).digest('hex')}`;
}

export async function readDurableInboxWorkerAccepted(
  store: DurableInboxAdmissionEvidenceStore,
  eventId: string,
): Promise<DurableInboxAdmissionEvidence> {
  try {
    const record = await store.readAuxiliaryState(stateKey(eventId));
    if (!record) return 'absent';
    const value = record.value as { type?: unknown; eventId?: unknown };
    if (value.eventId !== eventId) return 'unknown';
    // An intent proves only that dispatch began. Without the later positive
    // acceptance record the outcome is deliberately inconclusive, never absent.
    return value.type === WORKER_ACCEPTED ? 'present' : 'unknown';
  } catch {
    return 'unknown';
  }
}

async function writeEvidence(input: {
  store: DurableInboxAdmissionEvidenceStore;
  eventId: string;
  ownerId: string;
  now: number;
  type: typeof DISPATCH_STARTED | typeof WORKER_ACCEPTED;
}): Promise<void> {
  const key = stateKey(input.eventId);
  const acquired = await input.store.acquireSessionLease({
    sessionKey: key,
    ownerId: input.ownerId,
    leaseDurationMs: 60_000,
  });
  if (acquired.kind !== 'acquired') throw new Error('durable inbox admission evidence is busy');
  try {
    const current = await input.store.readAuxiliaryState(key);
    const currentValue = current?.value as { type?: unknown; eventId?: unknown } | undefined;
    if (currentValue?.eventId !== undefined && currentValue.eventId !== input.eventId) {
      throw new Error('durable inbox admission evidence identity mismatch');
    }
    // Positive acceptance dominates every earlier intent and is idempotent.
    if (currentValue?.type === WORKER_ACCEPTED) return;
    // Replaying an already persisted intent is also idempotent.
    if (currentValue?.type === DISPATCH_STARTED && input.type === DISPATCH_STARTED) return;
    if (currentValue?.type !== undefined
        && currentValue.type !== DISPATCH_STARTED
        && currentValue.type !== WORKER_ACCEPTED) {
      throw new Error('durable inbox admission evidence type mismatch');
    }
    const value = {
      version: 1,
      type: input.type,
      eventId: input.eventId,
      ...(input.type === WORKER_ACCEPTED ? { acceptedAt: input.now } : { startedAt: input.now }),
    } as unknown as DurableJson;
    const written = await input.store.writeAuxiliaryState({
      lease: acquired.lease,
      expectedRevision: current?.revision ?? null,
      value,
    });
    if (written.kind !== 'written') {
      throw new Error(`durable inbox admission evidence write failed: ${written.kind}`);
    }
  } finally {
    await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
  }
}

/** Persist before dispatch may touch a worker. Failure here must stop dispatch. */
export async function recordDurableInboxDispatchStarted(input: {
  store: DurableInboxAdmissionEvidenceStore;
  eventId: string;
  ownerId: string;
  now: number;
}): Promise<void> {
  await writeEvidence({ ...input, type: DISPATCH_STARTED });
}

/** Upgrade intent to positive acceptance with a revision CAS. */
export async function recordDurableInboxWorkerAccepted(input: {
  store: DurableInboxAdmissionEvidenceStore;
  eventId: string;
  ownerId: string;
  now: number;
}): Promise<void> {
  await writeEvidence({ ...input, type: WORKER_ACCEPTED });
}
