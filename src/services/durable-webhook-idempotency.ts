import { createHash, randomBytes } from 'node:crypto';
import type { DurableCoordinationStore, DurableJson } from './durable-coordination.js';
import {
  hashWebhookBody,
  WEBHOOK_IDEMPOTENCY_MAX_KEY_LENGTH,
  WEBHOOK_IDEMPOTENCY_MAX_WAITERS,
  WEBHOOK_IDEMPOTENCY_TTL_MS,
  type JoinOutcome,
} from './webhook-idempotency.js';

export const DURABLE_WEBHOOK_IDEMPOTENCY_VERSION = 1 as const;
export const DURABLE_WEBHOOK_IDEMPOTENCY_PREFIX = 'auxiliary::webhook-idempotency::' as const;
export const DURABLE_WEBHOOK_IDEMPOTENCY_IN_FLIGHT_TTL_DEFAULT_MS = 120_000;
export const DURABLE_WEBHOOK_IDEMPOTENCY_POLL_DEFAULT_MS = 150;
export const DURABLE_WEBHOOK_IDEMPOTENCY_LEASE_DEFAULT_MS = 5_000;

const DIGEST_RE = /^[A-Za-z0-9_-]{32,128}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

export type DurableWebhookIdempotencyStatus = 'in_flight' | 'settled' | 'released';

export interface DurableWebhookIdempotencyRecord {
  version: typeof DURABLE_WEBHOOK_IDEMPOTENCY_VERSION;
  type: 'botmux.webhook-idempotency';
  keyHash: string;
  bodyHash: string;
  userEmailHash?: string;
  reservationToken: string;
  status: DurableWebhookIdempotencyStatus;
  triggerId?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export type DurableWebhookIdempotencyDecision =
  | { kind: 'disabled' }
  | { kind: 'first'; key: string; reservationToken: string }
  | { kind: 'duplicate'; key: string; firstTriggerId?: string }
  | { kind: 'in_flight'; key: string; join: (signal?: AbortSignal) => Promise<JoinOutcome> }
  | { kind: 'overloaded'; key: string }
  | { kind: 'conflict'; key: string };

export function hashWebhookIdempotencyKey(connectorId: string, key: string): string {
  return createHash('sha256')
    .update('botmux-webhook-idempotency-v1\0')
    .update(connectorId)
    .update('\0')
    .update(key)
    .digest('base64url');
}

export function hashWebhookUserEmail(email: string): string {
  return createHash('sha256')
    .update('botmux-webhook-user-v1\0')
    .update(email.trim().toLowerCase())
    .digest('base64url');
}

export function durableWebhookIdempotencyStateKey(connectorId: string, key: string): string {
  return `${DURABLE_WEBHOOK_IDEMPOTENCY_PREFIX}${hashWebhookIdempotencyKey(connectorId, key)}`;
}

export function parseDurableWebhookIdempotencyRecord(
  value: unknown,
  expectedKeyHash?: string,
): DurableWebhookIdempotencyRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('webhook idempotency record must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_WEBHOOK_IDEMPOTENCY_VERSION || raw.type !== 'botmux.webhook-idempotency') {
    throw new Error('webhook idempotency record has incompatible envelope');
  }
  if (typeof raw.keyHash !== 'string' || !DIGEST_RE.test(raw.keyHash)) {
    throw new Error('webhook idempotency keyHash is invalid');
  }
  if (expectedKeyHash && raw.keyHash !== expectedKeyHash) {
    throw new Error('webhook idempotency keyHash mismatch');
  }
  if (typeof raw.bodyHash !== 'string' || !SHA256_HEX_RE.test(raw.bodyHash)) {
    throw new Error('webhook idempotency bodyHash is invalid');
  }
  let userEmailHash: string | undefined;
  if (raw.userEmailHash !== undefined) {
    if (typeof raw.userEmailHash !== 'string' || !DIGEST_RE.test(raw.userEmailHash)) {
      throw new Error('webhook idempotency userEmailHash is invalid');
    }
    userEmailHash = raw.userEmailHash;
  }
  if (typeof raw.reservationToken !== 'string' || !TOKEN_RE.test(raw.reservationToken)) {
    throw new Error('webhook idempotency reservationToken is invalid');
  }
  if (raw.status !== 'in_flight' && raw.status !== 'settled' && raw.status !== 'released') {
    throw new Error('webhook idempotency status is invalid');
  }
  let triggerId: string | undefined;
  if (raw.triggerId !== undefined) {
    if (typeof raw.triggerId !== 'string' || !raw.triggerId.trim() || raw.triggerId.length > 256) {
      throw new Error('webhook idempotency triggerId is invalid');
    }
    triggerId = raw.triggerId;
  }
  const createdAt = Number(raw.createdAt);
  const updatedAt = Number(raw.updatedAt);
  const expiresAt = Number(raw.expiresAt);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new Error('invalid createdAt');
  if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) throw new Error('invalid updatedAt');
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) throw new Error('invalid expiresAt');

  return {
    version: DURABLE_WEBHOOK_IDEMPOTENCY_VERSION,
    type: 'botmux.webhook-idempotency',
    keyHash: raw.keyHash,
    bodyHash: raw.bodyHash,
    ...(userEmailHash ? { userEmailHash } : {}),
    reservationToken: raw.reservationToken,
    status: raw.status,
    ...(triggerId ? { triggerId } : {}),
    createdAt,
    updatedAt,
    expiresAt,
  };
}

function boundedOwnerId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) {
    throw new Error('ownerId must be bounded non-empty text');
  }
  return trimmed;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<'slept' | 'aborted'> {
  if (signal?.aborted) return Promise.resolve('aborted');
  return new Promise(resolve => {
    let settled = false;
    const done = (result: 'slept' | 'aborted') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => done('aborted');
    const timer = setTimeout(() => done('slept'), Math.max(1, ms));
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface DurableWebhookIdempotencyCoordinator {
  inspect(
    connectorId: string,
    key: string | undefined,
    rawBody: Buffer,
    userEmail?: string,
  ): Promise<DurableWebhookIdempotencyDecision>;
  settle(
    connectorId: string,
    key: string,
    reservationToken: string,
    triggerId: string | undefined,
  ): Promise<void>;
}

/**
 * Cross-replica durable webhook idempotency coordinator backed by
 * `DurableCoordinationStore`. Preserves every invariant of the local
 * `webhook-idempotency.ts` contract (fail-open on body conflict, bounded
 * singleflight waiting, ABA-safe settlement, user-email triggerId scoping).
 */
export function createDurableWebhookIdempotency(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  ttlMs?: number;
  inFlightTtlMs?: number;
  pollIntervalMs?: number;
  leaseDurationMs?: number;
  maxWaitersPerKey?: number;
  now?: () => number;
  onWarn?: (message: string) => void;
}): DurableWebhookIdempotencyCoordinator {
  const ownerId = boundedOwnerId(input.ownerId);
  const now = input.now ?? Date.now;
  const ttlMs = input.ttlMs ?? WEBHOOK_IDEMPOTENCY_TTL_MS;
  const inFlightTtlMs = Math.min(ttlMs, input.inFlightTtlMs ?? DURABLE_WEBHOOK_IDEMPOTENCY_IN_FLIGHT_TTL_DEFAULT_MS);
  const pollIntervalMs = Math.max(10, input.pollIntervalMs ?? DURABLE_WEBHOOK_IDEMPOTENCY_POLL_DEFAULT_MS);
  const leaseDurationMs = input.leaseDurationMs ?? DURABLE_WEBHOOK_IDEMPOTENCY_LEASE_DEFAULT_MS;
  const maxWaitersPerKey = input.maxWaitersPerKey ?? WEBHOOK_IDEMPOTENCY_MAX_WAITERS;

  const activeWaitersByKey = new Map<string, number>();

  const readParsed = async (stateKey: string, keyHash: string): Promise<DurableWebhookIdempotencyRecord | undefined> => {
    const raw = await input.store.readAuxiliaryState(stateKey);
    if (!raw) return undefined;
    try {
      if (raw.stateKey !== stateKey) return undefined;
      return parseDurableWebhookIdempotencyRecord(raw.value, keyHash);
    } catch {
      return undefined;
    }
  };

  const makeJoin = (params: {
    stateKey: string;
    keyHash: string;
    bodyHash: string;
    expectedToken?: string;
    deadlineAt: number;
    callerUserEmailHash?: string;
  }): ((signal?: AbortSignal) => Promise<JoinOutcome>) => {
    return async (signal?: AbortSignal): Promise<JoinOutcome> => {
      if (signal?.aborted) return { kind: 'aborted' };
      const currentCount = activeWaitersByKey.get(params.stateKey) ?? 0;
      activeWaitersByKey.set(params.stateKey, currentCount + 1);
      try {
        for (;;) {
          if (signal?.aborted) return { kind: 'aborted' };
          const ts = now();
          if (ts >= params.deadlineAt) return { kind: 'released' };

          const waitMs = Math.min(pollIntervalMs, Math.max(1, params.deadlineAt - ts));
          const slept = await sleepAbortable(waitMs, signal);
          if (slept === 'aborted') return { kind: 'aborted' };

          let record: DurableWebhookIdempotencyRecord | undefined;
          try {
            record = await readParsed(params.stateKey, params.keyHash);
          } catch (error) {
            input.onWarn?.(`durable webhook idempotency poll failed: ${error instanceof Error ? error.message : String(error)}`);
            return { kind: 'released' };
          }
          const checkNow = now();
          if (!record || record.expiresAt <= checkNow || record.status === 'released') {
            return { kind: 'released' };
          }
          if (params.expectedToken && record.reservationToken !== params.expectedToken) {
            return { kind: 'released' };
          }
          if (record.bodyHash !== params.bodyHash) {
            return { kind: 'released' };
          }
          if (record.status === 'settled') {
            const sameUser = record.userEmailHash === params.callerUserEmailHash;
            return {
              kind: 'ran',
              ...(sameUser && record.triggerId ? { triggerId: record.triggerId } : {}),
            };
          }
        }
      } finally {
        const after = (activeWaitersByKey.get(params.stateKey) ?? 1) - 1;
        if (after <= 0) activeWaitersByKey.delete(params.stateKey);
        else activeWaitersByKey.set(params.stateKey, after);
      }
    };
  };

  return {
    async inspect(
      connectorId: string,
      rawKey: string | undefined,
      rawBody: Buffer,
      userEmail?: string,
    ): Promise<DurableWebhookIdempotencyDecision> {
      const key = rawKey?.trim();
      if (!key || key.length > WEBHOOK_IDEMPOTENCY_MAX_KEY_LENGTH) {
        return { kind: 'disabled' };
      }

      const keyHash = hashWebhookIdempotencyKey(connectorId, key);
      const stateKey = `${DURABLE_WEBHOOK_IDEMPOTENCY_PREFIX}${keyHash}`;
      const bodyHash = hashWebhookBody(rawBody);
      const callerUserEmailHash = userEmail ? hashWebhookUserEmail(userEmail) : undefined;

      const acquired = await input.store.acquireSessionLease({
        sessionKey: stateKey,
        ownerId,
        leaseDurationMs,
      });
      if (acquired.kind !== 'acquired') {
        if ((activeWaitersByKey.get(stateKey) ?? 0) >= maxWaitersPerKey) {
          return { kind: 'overloaded', key };
        }
        return {
          kind: 'in_flight',
          key,
          join: makeJoin({
            stateKey,
            keyHash,
            bodyHash,
            deadlineAt: now() + leaseDurationMs,
            ...(callerUserEmailHash ? { callerUserEmailHash } : {}),
          }),
        };
      }

      try {
        const ts = now();
        const existingRaw = await input.store.readAuxiliaryState(stateKey);
        let existing: DurableWebhookIdempotencyRecord | undefined;
        if (existingRaw) {
          try {
            existing = parseDurableWebhookIdempotencyRecord(existingRaw.value, keyHash);
          } catch {
            existing = undefined;
          }
        }

        if (existing && existing.expiresAt > ts && existing.status !== 'released') {
          if (existing.bodyHash !== bodyHash) {
            return { kind: 'conflict', key };
          }
          if (existing.status === 'settled') {
            const sameUser = existing.userEmailHash === callerUserEmailHash;
            return {
              kind: 'duplicate',
              key,
              ...(sameUser && existing.triggerId ? { firstTriggerId: existing.triggerId } : {}),
            };
          }
          // status === 'in_flight'
          if ((activeWaitersByKey.get(stateKey) ?? 0) >= maxWaitersPerKey) {
            return { kind: 'overloaded', key };
          }
          return {
            kind: 'in_flight',
            key,
            join: makeJoin({
              stateKey,
              keyHash,
              bodyHash,
              expectedToken: existing.reservationToken,
              deadlineAt: existing.expiresAt,
              ...(callerUserEmailHash ? { callerUserEmailHash } : {}),
            }),
          };
        }

        const reservationToken = randomBytes(16).toString('base64url');
        const nextRecord = parseDurableWebhookIdempotencyRecord({
          version: DURABLE_WEBHOOK_IDEMPOTENCY_VERSION,
          type: 'botmux.webhook-idempotency',
          keyHash,
          bodyHash,
          ...(callerUserEmailHash ? { userEmailHash: callerUserEmailHash } : {}),
          reservationToken,
          status: 'in_flight',
          createdAt: ts,
          updatedAt: ts,
          expiresAt: ts + inFlightTtlMs,
        }, keyHash);

        const written = await input.store.writeAuxiliaryState({
          lease: acquired.lease,
          expectedRevision: existingRaw?.revision ?? null,
          value: nextRecord as unknown as DurableJson,
        });
        if (written.kind === 'written') {
          return { kind: 'first', key, reservationToken };
        }
        // Lost CAS race to a peer replica: fold as in_flight waiter.
        if ((activeWaitersByKey.get(stateKey) ?? 0) >= maxWaitersPerKey) {
          return { kind: 'overloaded', key };
        }
        return {
          kind: 'in_flight',
          key,
          join: makeJoin({
            stateKey,
            keyHash,
            bodyHash,
            deadlineAt: ts + inFlightTtlMs,
            ...(callerUserEmailHash ? { callerUserEmailHash } : {}),
          }),
        };
      } finally {
        await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
      }
    },

    async settle(
      connectorId: string,
      rawKey: string,
      reservationToken: string,
      triggerId: string | undefined,
    ): Promise<void> {
      const key = rawKey.trim();
      if (!key || !reservationToken) return;
      const keyHash = hashWebhookIdempotencyKey(connectorId, key);
      const stateKey = `${DURABLE_WEBHOOK_IDEMPOTENCY_PREFIX}${keyHash}`;

      const acquired = await input.store.acquireSessionLease({
        sessionKey: stateKey,
        ownerId,
        leaseDurationMs,
      });
      if (acquired.kind !== 'acquired') return;

      try {
        const existingRaw = await input.store.readAuxiliaryState(stateKey);
        if (!existingRaw) return;
        let existing: DurableWebhookIdempotencyRecord;
        try {
          existing = parseDurableWebhookIdempotencyRecord(existingRaw.value, keyHash);
        } catch {
          return;
        }
        // Strict ABA guard: only the reservation holder may settle or release its slot.
        if (existing.reservationToken !== reservationToken) return;
        if (existing.status === 'settled' && triggerId === undefined) return;

        const ts = now();
        const updated = parseDurableWebhookIdempotencyRecord(
          triggerId !== undefined
            ? {
                ...existing,
                status: 'settled',
                triggerId,
                updatedAt: ts,
                expiresAt: ts + ttlMs,
              }
            : {
                ...existing,
                status: 'released',
                updatedAt: ts,
                expiresAt: ts,
              },
          keyHash,
        );
        await input.store.writeAuxiliaryState({
          lease: acquired.lease,
          expectedRevision: existingRaw.revision,
          value: updated as unknown as DurableJson,
        });
      } finally {
        await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
      }
    },
  };
}
