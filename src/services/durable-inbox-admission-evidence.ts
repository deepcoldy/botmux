import { createHash } from 'node:crypto';
import type {
  DurableAuxiliaryStateRecord,
  DurableAuxiliaryStateStore,
  DurableJson,
  DurableSessionLeaseStore,
} from './durable-coordination.js';

export type DurableInboxAdmissionEvidenceStore = DurableSessionLeaseStore & DurableAuxiliaryStateStore;
export type DurableInboxAdmissionEvidence = 'present' | 'absent' | 'unknown';

export const DURABLE_INBOX_ADMISSION_EVIDENCE_PREFIX = 'auxiliary::inbox-worker-accepted::' as const;
export const DURABLE_INBOX_ADMISSION_EVIDENCE_TTL_MS = 7 * 24 * 60 * 60_000;

const DISPATCH_STARTED = 'botmux.inbox.dispatch-started';
const WORKER_ACCEPTED = 'botmux.inbox.worker-accepted';

export interface ParsedDurableInboxAdmissionEvidence {
  type: typeof DISPATCH_STARTED | typeof WORKER_ACCEPTED;
  eventId: string;
  /** `acceptedAt` for `worker-accepted`, `startedAt` for `dispatch-started`. */
  timestamp: number;
}

export function durableInboxAdmissionEvidenceStateKey(eventId: string): string {
  return `${DURABLE_INBOX_ADMISSION_EVIDENCE_PREFIX}${createHash('sha256').update(eventId).digest('hex')}`;
}

function stateKey(eventId: string): string {
  return durableInboxAdmissionEvidenceStateKey(eventId);
}

/**
 * Strictly validates both the canonical payload envelope and the SHA-256 key
 * identity of a persisted admission-evidence auxiliary record. Returns
 * `undefined` for any malformed, mismatched, or unknown record so GC fails
 * closed and never turns an `'unknown'` evidence state into `'absent'`.
 */
export function parseDurableInboxAdmissionEvidence(
  record: DurableAuxiliaryStateRecord,
): ParsedDurableInboxAdmissionEvidence | undefined {
  if (!record.stateKey.startsWith(DURABLE_INBOX_ADMISSION_EVIDENCE_PREFIX)) return undefined;
  if (typeof record.updatedAt !== 'number' || !Number.isSafeInteger(record.updatedAt) || record.updatedAt < 0) {
    return undefined;
  }
  const raw = record.value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return undefined;
  if (typeof value.eventId !== 'string' || !value.eventId.trim()) return undefined;
  if (record.stateKey !== durableInboxAdmissionEvidenceStateKey(value.eventId)) return undefined;
  if (value.type === WORKER_ACCEPTED) {
    if (typeof value.acceptedAt !== 'number' || !Number.isSafeInteger(value.acceptedAt) || value.acceptedAt < 0) {
      return undefined;
    }
    return { type: WORKER_ACCEPTED, eventId: value.eventId, timestamp: value.acceptedAt };
  }
  if (value.type === DISPATCH_STARTED) {
    if (typeof value.startedAt !== 'number' || !Number.isSafeInteger(value.startedAt) || value.startedAt < 0) {
      return undefined;
    }
    return { type: DISPATCH_STARTED, eventId: value.eventId, timestamp: value.startedAt };
  }
  return undefined;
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
