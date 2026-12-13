import type { IncomingMessage } from 'node:http';
import {
  DASHBOARD_SESSION_COOKIE,
  hashDashboardSessionToken,
  parseNamedCookie,
  validOpenId,
  type DashboardAuthIdentity,
  type DashboardH5SessionSync,
  type DashboardSessionEndReason,
  type DashboardSessionStore,
} from '../dashboard/h5-auth.js';
import type {
  DurableCoordinationStore,
  DurableJson,
} from './durable-coordination.js';

export const DURABLE_DASHBOARD_SESSION_VERSION = 1 as const;
export const DURABLE_DASHBOARD_SESSION_TOKEN_PREFIX = 'auxiliary::dashboard-session::tok::' as const;
export const DURABLE_DASHBOARD_SESSION_ID_PREFIX = 'auxiliary::dashboard-session::sid::' as const;
export const DURABLE_DASHBOARD_SESSION_OUTBOX_PREFIX = 'auxiliary::dashboard-session::outbox::' as const;

export const DEFAULT_DASHBOARD_SESSION_FRESHNESS_MS = 5_000;
export const DEFAULT_DASHBOARD_SESSION_NEGATIVE_CACHE_MS = 2_000;
export const DEFAULT_DASHBOARD_SESSION_POLL_MS = 5_000;
export const DEFAULT_REVOCATION_TOMBSTONE_TTL_MS = 60 * 60_000;

const TOKEN_HASH_RE = /^[A-Za-z0-9_-]{32,128}$/;
const AUTH_SESSION_ID_RE = /^[A-Za-z0-9_.:-]{8,256}$/;
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{6,128}$/;
const RAW_TOKEN_RE = /^[A-Za-z0-9_-]{1,512}$/;
const MAX_SESSION_LIFETIME_MS = 24 * 60 * 60_000;
const MAX_CACHE_ENTRIES = 10_000;

export type DurableDashboardSessionStatus = 'active' | 'revoked';

export interface DurableDashboardSessionRecord {
  version: typeof DURABLE_DASHBOARD_SESSION_VERSION;
  type: 'botmux.dashboard-session';
  tokenHash: string;
  authSessionId: string;
  userId: string;
  unionId?: string;
  resultOnly?: true;
  workflowViewOnly?: true;
  issuedAt: number;
  expiresAt: number;
  status: DurableDashboardSessionStatus;
  revokedAt?: number;
  revokedReason?: DashboardSessionEndReason;
  sourceReplicaId?: string;
}

export interface DurableDashboardSessionIndex {
  version: typeof DURABLE_DASHBOARD_SESSION_VERSION;
  type: 'botmux.dashboard-session.sid';
  authSessionId: string;
  tokenHash?: string;
  status: DurableDashboardSessionStatus;
  expiresAt: number;
  revokedAt?: number;
  revokedReason?: DashboardSessionEndReason;
  sourceReplicaId?: string;
}

function normalizeTokenHash(value: unknown): string {
  if (typeof value !== 'string' || !TOKEN_HASH_RE.test(value)) {
    throw new Error('dashboard session tokenHash must be a valid base64url SHA-256 digest');
  }
  return value;
}

function normalizeAuthSessionId(value: unknown): string {
  if (typeof value !== 'string' || !AUTH_SESSION_ID_RE.test(value) || value.includes('::')) {
    throw new Error('dashboard authSessionId is invalid');
  }
  return value;
}

function boundedOwnerId(value: unknown): string {
  if (typeof value !== 'string') throw new Error('ownerId must be text');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) {
    throw new Error('ownerId must be bounded non-empty text');
  }
  return trimmed;
}

function optionalReplicaId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('sourceReplicaId must be text');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || /[\r\n\0]/.test(trimmed) || trimmed.includes('::')) {
    throw new Error('sourceReplicaId is invalid');
  }
  return trimmed;
}

function optionalReason(value: unknown): DashboardSessionEndReason | undefined {
  if (value === undefined) return undefined;
  if (value === 'logout' || value === 'expired') return value;
  throw new Error('revokedReason must be logout or expired');
}

export function durableDashboardSessionTokenKey(tokenHash: string): string {
  return `${DURABLE_DASHBOARD_SESSION_TOKEN_PREFIX}${normalizeTokenHash(tokenHash)}`;
}

export function durableDashboardSessionIdKey(authSessionId: string): string {
  return `${DURABLE_DASHBOARD_SESSION_ID_PREFIX}${normalizeAuthSessionId(authSessionId)}`;
}

export function durableDashboardSessionOutboxKey(authSessionId: string): string {
  return `${DURABLE_DASHBOARD_SESSION_OUTBOX_PREFIX}${normalizeAuthSessionId(authSessionId)}`;
}

export function parseDurableDashboardSessionRecord(
  value: unknown,
  expected?: { tokenHash?: string },
): DurableDashboardSessionRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('durable dashboard session must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_DASHBOARD_SESSION_VERSION || raw.type !== 'botmux.dashboard-session') {
    throw new Error('durable dashboard session has an incompatible envelope');
  }
  const tokenHash = normalizeTokenHash(raw.tokenHash);
  if (expected?.tokenHash && tokenHash !== normalizeTokenHash(expected.tokenHash)) {
    throw new Error('durable dashboard session tokenHash mismatch');
  }
  const authSessionId = normalizeAuthSessionId(raw.authSessionId);
  if (typeof raw.userId !== 'string' || !validOpenId(raw.userId)) {
    throw new Error('durable dashboard session userId is invalid');
  }
  let unionId: string | undefined;
  if (raw.unionId !== undefined) {
    if (typeof raw.unionId !== 'string' || !UNION_ID_RE.test(raw.unionId)) {
      throw new Error('durable dashboard session unionId is invalid');
    }
    unionId = raw.unionId;
  }
  if (raw.resultOnly !== undefined && raw.resultOnly !== true) {
    throw new Error('durable dashboard session resultOnly must be true');
  }
  if (raw.workflowViewOnly !== undefined && raw.workflowViewOnly !== true) {
    throw new Error('durable dashboard session workflowViewOnly must be true');
  }
  if (raw.resultOnly === true && raw.workflowViewOnly === true) {
    throw new Error('durable dashboard session cannot be both resultOnly and workflowViewOnly');
  }
  const issuedAt = Number(raw.issuedAt);
  const expiresAt = Number(raw.expiresAt);
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) {
    throw new Error('durable dashboard session issuedAt is invalid');
  }
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt || expiresAt - issuedAt > MAX_SESSION_LIFETIME_MS) {
    throw new Error('durable dashboard session expiresAt is invalid');
  }
  if (raw.status !== 'active' && raw.status !== 'revoked') {
    throw new Error('durable dashboard session status must be active or revoked');
  }
  let revokedAt: number | undefined;
  if (raw.revokedAt !== undefined) {
    const parsedRevokedAt = Number(raw.revokedAt);
    if (!Number.isSafeInteger(parsedRevokedAt) || parsedRevokedAt < 0) {
      throw new Error('durable dashboard session revokedAt is invalid');
    }
    revokedAt = parsedRevokedAt;
  }
  const revokedReason = optionalReason(raw.revokedReason);
  const sourceReplicaId = optionalReplicaId(raw.sourceReplicaId);

  return {
    version: DURABLE_DASHBOARD_SESSION_VERSION,
    type: 'botmux.dashboard-session',
    tokenHash,
    authSessionId,
    userId: raw.userId,
    ...(unionId ? { unionId } : {}),
    ...(raw.resultOnly === true ? { resultOnly: true as const } : {}),
    ...(raw.workflowViewOnly === true ? { workflowViewOnly: true as const } : {}),
    issuedAt,
    expiresAt,
    status: raw.status,
    ...(revokedAt !== undefined ? { revokedAt } : {}),
    ...(revokedReason ? { revokedReason } : {}),
    ...(sourceReplicaId ? { sourceReplicaId } : {}),
  };
}

export function parseDurableDashboardSessionIndex(
  value: unknown,
  expected?: { authSessionId?: string },
): DurableDashboardSessionIndex {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('durable dashboard session index must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_DASHBOARD_SESSION_VERSION || raw.type !== 'botmux.dashboard-session.sid') {
    throw new Error('durable dashboard session index has an incompatible envelope');
  }
  const authSessionId = normalizeAuthSessionId(raw.authSessionId);
  if (expected?.authSessionId && authSessionId !== normalizeAuthSessionId(expected.authSessionId)) {
    throw new Error('durable dashboard session index authSessionId mismatch');
  }
  const tokenHash = raw.tokenHash !== undefined ? normalizeTokenHash(raw.tokenHash) : undefined;
  if (raw.status !== 'active' && raw.status !== 'revoked') {
    throw new Error('durable dashboard session index status must be active or revoked');
  }
  const expiresAt = Number(raw.expiresAt);
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) {
    throw new Error('durable dashboard session index expiresAt is invalid');
  }
  let revokedAt: number | undefined;
  if (raw.revokedAt !== undefined) {
    const parsedRevokedAt = Number(raw.revokedAt);
    if (!Number.isSafeInteger(parsedRevokedAt) || parsedRevokedAt < 0) {
      throw new Error('durable dashboard session index revokedAt is invalid');
    }
    revokedAt = parsedRevokedAt;
  }
  const revokedReason = optionalReason(raw.revokedReason);
  const sourceReplicaId = optionalReplicaId(raw.sourceReplicaId);

  return {
    version: DURABLE_DASHBOARD_SESSION_VERSION,
    type: 'botmux.dashboard-session.sid',
    authSessionId,
    ...(tokenHash ? { tokenHash } : {}),
    status: raw.status,
    expiresAt,
    ...(revokedAt !== undefined ? { revokedAt } : {}),
    ...(revokedReason ? { revokedReason } : {}),
    ...(sourceReplicaId ? { sourceReplicaId } : {}),
  };
}

export interface DurableDashboardSessionRevocationIntent {
  version: typeof DURABLE_DASHBOARD_SESSION_VERSION;
  type: 'botmux.dashboard-session.revocation-outbox';
  authSessionId: string;
  tokenHash?: string;
  reason: DashboardSessionEndReason;
  status: 'pending' | 'done';
  createdAt: number;
  updatedAt: number;
  sourceReplicaId?: string;
}

export function parseDurableDashboardSessionRevocationIntent(
  value: unknown,
  expectedAuthSessionId?: string,
): DurableDashboardSessionRevocationIntent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('dashboard session revocation outbox must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_DASHBOARD_SESSION_VERSION
      || raw.type !== 'botmux.dashboard-session.revocation-outbox') {
    throw new Error('dashboard session revocation outbox has an incompatible envelope');
  }
  const authSessionId = normalizeAuthSessionId(raw.authSessionId);
  if (expectedAuthSessionId !== undefined && authSessionId !== normalizeAuthSessionId(expectedAuthSessionId)) {
    throw new Error('dashboard session revocation outbox authSessionId mismatch');
  }
  const tokenHash = raw.tokenHash !== undefined ? normalizeTokenHash(raw.tokenHash) : undefined;
  const reason = optionalReason(raw.reason);
  if (!reason) throw new Error('dashboard session revocation outbox reason is invalid');
  if (raw.status !== 'pending' && raw.status !== 'done') {
    throw new Error('dashboard session revocation outbox status is invalid');
  }
  if (typeof raw.createdAt !== 'number' || typeof raw.updatedAt !== 'number') {
    throw new Error('dashboard session revocation outbox timestamps are invalid');
  }
  const createdAt = raw.createdAt;
  const updatedAt = raw.updatedAt;
  if (!Number.isSafeInteger(createdAt) || createdAt < 0
      || !Number.isSafeInteger(updatedAt) || updatedAt < createdAt) {
    throw new Error('dashboard session revocation outbox timestamps are invalid');
  }
  const sourceReplicaId = optionalReplicaId(raw.sourceReplicaId);
  return {
    version: DURABLE_DASHBOARD_SESSION_VERSION,
    type: 'botmux.dashboard-session.revocation-outbox',
    authSessionId,
    ...(tokenHash ? { tokenHash } : {}),
    reason,
    status: raw.status,
    createdAt,
    updatedAt,
    ...(sourceReplicaId ? { sourceReplicaId } : {}),
  };
}

export type DurableSessionWriteResult =
  | { kind: 'written' }
  | { kind: 'revoked' }
  | { kind: 'occupied' | 'conflict' | 'stale_lease' | 'fenced' };

/**
 * Low-level lease-fenced CAS store for durable Dashboard sessions and
 * cluster-wide revocation tombstones. Each key refuses a sequential active
 * overwrite after revocation. The two keys are not a transaction: callers must
 * use the paired-record authorization check below so a half-write or delayed
 * cross-key write cannot turn one-sided active residue into a live session.
 */
export function createDurableDashboardSessionStore(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  now?: () => number;
  leaseDurationMs?: number;
  onQuarantine?: (stateKey: string, error: unknown) => void;
}) {
  const ownerId = boundedOwnerId(input.ownerId);
  const now = input.now ?? Date.now;
  const leaseDurationMs = input.leaseDurationMs ?? 10_000;

  async function withKeyLease<T>(
    key: string,
    fn: (lease: Extract<Awaited<ReturnType<DurableCoordinationStore['acquireSessionLease']>>, { kind: 'acquired' }>['lease']) => Promise<T>,
  ): Promise<T | { kind: 'occupied' }> {
    const acquired = await input.store.acquireSessionLease({
      sessionKey: key,
      ownerId,
      leaseDurationMs,
    });
    if (acquired.kind !== 'acquired') return { kind: 'occupied' };
    try {
      return await fn(acquired.lease);
    } finally {
      await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
    }
  }

  return {
    async readByTokenHash(tokenHash: string): Promise<DurableDashboardSessionRecord | undefined> {
      let key: string;
      let normalizedHash: string;
      try {
        normalizedHash = normalizeTokenHash(tokenHash);
        key = durableDashboardSessionTokenKey(normalizedHash);
      } catch {
        return undefined;
      }
      const record = await input.store.readAuxiliaryState(key);
      if (!record) return undefined;
      try {
        if (record.stateKey !== key) throw new Error('token key mismatch');
        return parseDurableDashboardSessionRecord(record.value, { tokenHash: normalizedHash });
      } catch (error) {
        input.onQuarantine?.(record.stateKey, error);
        return undefined;
      }
    },

    async readByAuthSessionId(authSessionId: string): Promise<DurableDashboardSessionIndex | undefined> {
      let key: string;
      let normalizedId: string;
      try {
        normalizedId = normalizeAuthSessionId(authSessionId);
        key = durableDashboardSessionIdKey(normalizedId);
      } catch {
        return undefined;
      }
      const record = await input.store.readAuxiliaryState(key);
      if (!record) return undefined;
      try {
        if (record.stateKey !== key) throw new Error('authSessionId key mismatch');
        return parseDurableDashboardSessionIndex(record.value, { authSessionId: normalizedId });
      } catch (error) {
        input.onQuarantine?.(record.stateKey, error);
        return undefined;
      }
    },

    async readRevocationIntent(authSessionIdInput: string): Promise<DurableDashboardSessionRevocationIntent | undefined> {
      let key: string;
      let authSessionId: string;
      try {
        authSessionId = normalizeAuthSessionId(authSessionIdInput);
        key = durableDashboardSessionOutboxKey(authSessionId);
      } catch {
        return undefined;
      }
      const record = await input.store.readAuxiliaryState(key);
      if (!record) return undefined;
      try {
        if (record.stateKey !== key) throw new Error('outbox key mismatch');
        return parseDurableDashboardSessionRevocationIntent(record.value, authSessionId);
      } catch (error) {
        input.onQuarantine?.(record.stateKey, error);
        return undefined;
      }
    },

    async writeRevocationIntent(intentInput: {
      authSessionId: string;
      tokenHash?: string;
      reason?: DashboardSessionEndReason;
      sourceReplicaId?: string;
    }): Promise<DurableSessionWriteResult> {
      const authSessionId = normalizeAuthSessionId(intentInput.authSessionId);
      const tokenHash = intentInput.tokenHash ? normalizeTokenHash(intentInput.tokenHash) : undefined;
      const reason = intentInput.reason ?? 'logout';
      const sourceReplicaId = optionalReplicaId(intentInput.sourceReplicaId);
      const key = durableDashboardSessionOutboxKey(authSessionId);
      const ts = now();
      return withKeyLease<DurableSessionWriteResult>(key, async lease => {
        const current = await input.store.readAuxiliaryState(key);
        let existing: DurableDashboardSessionRevocationIntent | undefined;
        if (current) {
          try {
            if (current.stateKey !== key) throw new Error('outbox key mismatch');
            existing = parseDurableDashboardSessionRevocationIntent(current.value, authSessionId);
          } catch {
            // A fresh intent replaces a corrupt row; its paired sid/tok writes
            // still have to succeed before the replacement can become done.
          }
        }
        const payload = parseDurableDashboardSessionRevocationIntent({
          version: DURABLE_DASHBOARD_SESSION_VERSION,
          type: 'botmux.dashboard-session.revocation-outbox',
          authSessionId,
          ...(tokenHash ? { tokenHash } : {}),
          reason,
          status: 'pending',
          createdAt: existing?.status === 'pending' ? existing.createdAt : ts,
          updatedAt: Math.max(ts, existing?.updatedAt ?? ts),
          ...(sourceReplicaId ? { sourceReplicaId } : {}),
        }, authSessionId);
        const written = await input.store.writeAuxiliaryState({
          lease,
          expectedRevision: current?.revision ?? null,
          value: payload as unknown as DurableJson,
        });
        return written.kind === 'written' ? { kind: 'written' } : { kind: written.kind };
      });
    },

    async markRevocationIntentDone(authSessionIdInput: string): Promise<DurableSessionWriteResult> {
      const authSessionId = normalizeAuthSessionId(authSessionIdInput);
      const key = durableDashboardSessionOutboxKey(authSessionId);
      return withKeyLease<DurableSessionWriteResult>(key, async lease => {
        const current = await input.store.readAuxiliaryState(key);
        if (!current) return { kind: 'written' };
        if (current.stateKey !== key) return { kind: 'conflict' };
        let existing: DurableDashboardSessionRevocationIntent;
        try {
          existing = parseDurableDashboardSessionRevocationIntent(current.value, authSessionId);
        } catch {
          return { kind: 'conflict' };
        }
        if (existing.status === 'done') return { kind: 'written' };
        const payload = parseDurableDashboardSessionRevocationIntent({
          ...existing,
          status: 'done',
          updatedAt: Math.max(now(), existing.updatedAt),
        }, authSessionId);
        const written = await input.store.writeAuxiliaryState({
          lease,
          expectedRevision: current.revision,
          value: payload as unknown as DurableJson,
        });
        return written.kind === 'written' ? { kind: 'written' } : { kind: written.kind };
      });
    },

    async listPendingRevocationIntents(): Promise<DurableDashboardSessionRevocationIntent[]> {
      if (!input.store.listAuxiliaryStates) {
        throw new Error('dashboard session revocation recovery requires listAuxiliaryStates');
      }
      const pending: DurableDashboardSessionRevocationIntent[] = [];
      let afterStateKey: string | undefined;
      for (;;) {
        const page = await input.store.listAuxiliaryStates({
          prefix: DURABLE_DASHBOARD_SESSION_OUTBOX_PREFIX,
          ...(afterStateKey ? { afterStateKey } : {}),
          limit: 256,
        });
        for (const record of page.records) {
          try {
            const parsed = parseDurableDashboardSessionRevocationIntent(record.value);
            if (record.stateKey !== durableDashboardSessionOutboxKey(parsed.authSessionId)) {
              throw new Error('outbox key mismatch');
            }
            if (parsed.status === 'pending') pending.push(parsed);
          } catch (error) {
            input.onQuarantine?.(record.stateKey, error);
          }
        }
        if (!page.nextStateKey) break;
        if (afterStateKey !== undefined && page.nextStateKey <= afterStateKey) {
          throw new Error('dashboard session revocation recovery pagination did not advance');
        }
        afterStateKey = page.nextStateKey;
      }
      return pending;
    },

    async writeActiveSession(sessionInput: {
      tokenHash: string;
      identity: DashboardAuthIdentity;
      sourceReplicaId?: string;
    }): Promise<DurableSessionWriteResult> {
      const tokenHash = normalizeTokenHash(sessionInput.tokenHash);
      const authSessionId = normalizeAuthSessionId(sessionInput.identity.authSessionId);
      const sourceReplicaId = optionalReplicaId(sessionInput.sourceReplicaId);

      const sidKey = durableDashboardSessionIdKey(authSessionId);
      const sidPayload = parseDurableDashboardSessionIndex({
        version: DURABLE_DASHBOARD_SESSION_VERSION,
        type: 'botmux.dashboard-session.sid',
        authSessionId,
        tokenHash,
        status: 'active',
        expiresAt: sessionInput.identity.expiresAt,
        ...(sourceReplicaId ? { sourceReplicaId } : {}),
      });

      const sidOutcome = await withKeyLease<DurableSessionWriteResult>(sidKey, async lease => {
        const current = await input.store.readAuxiliaryState(sidKey);
        if (current) {
          try {
            const parsed = parseDurableDashboardSessionIndex(current.value, { authSessionId });
            if (parsed.status === 'revoked') return { kind: 'revoked' };
          } catch {
            // Overwrite corrupt record with fresh valid active envelope.
          }
        }
        const written = await input.store.writeAuxiliaryState({
          lease,
          expectedRevision: current?.revision ?? null,
          value: sidPayload as unknown as DurableJson,
        });
        return written.kind === 'written' ? { kind: 'written' } : { kind: written.kind };
      });
      if (sidOutcome.kind !== 'written') return sidOutcome;

      const tokKey = durableDashboardSessionTokenKey(tokenHash);
      const tokPayload = parseDurableDashboardSessionRecord({
        version: DURABLE_DASHBOARD_SESSION_VERSION,
        type: 'botmux.dashboard-session',
        tokenHash,
        authSessionId,
        userId: sessionInput.identity.userId,
        ...(sessionInput.identity.unionId ? { unionId: sessionInput.identity.unionId } : {}),
        ...(sessionInput.identity.resultOnly ? { resultOnly: true as const } : {}),
        ...(sessionInput.identity.workflowViewOnly ? { workflowViewOnly: true as const } : {}),
        issuedAt: sessionInput.identity.issuedAt,
        expiresAt: sessionInput.identity.expiresAt,
        status: 'active',
        ...(sourceReplicaId ? { sourceReplicaId } : {}),
      });

      return withKeyLease<DurableSessionWriteResult>(tokKey, async lease => {
        const current = await input.store.readAuxiliaryState(tokKey);
        if (current) {
          try {
            const parsed = parseDurableDashboardSessionRecord(current.value, { tokenHash });
            if (parsed.status === 'revoked') return { kind: 'revoked' };
          } catch {
            // Overwrite corrupt record.
          }
        }
        const written = await input.store.writeAuxiliaryState({
          lease,
          expectedRevision: current?.revision ?? null,
          value: tokPayload as unknown as DurableJson,
        });
        return written.kind === 'written' ? { kind: 'written' } : { kind: written.kind };
      });
    },

    async writeRevocation(revokeInput: {
      authSessionId: string;
      tokenHash?: string;
      reason?: DashboardSessionEndReason;
      expiresAt?: number;
      sourceReplicaId?: string;
    }): Promise<DurableSessionWriteResult> {
      const authSessionId = normalizeAuthSessionId(revokeInput.authSessionId);
      let resolvedTokenHash = revokeInput.tokenHash ? normalizeTokenHash(revokeInput.tokenHash) : undefined;
      const reason: DashboardSessionEndReason = revokeInput.reason ?? 'logout';
      const sourceReplicaId = optionalReplicaId(revokeInput.sourceReplicaId);
      const ts = now();

      const sidKey = durableDashboardSessionIdKey(authSessionId);
      const sidOutcome = await withKeyLease<DurableSessionWriteResult>(sidKey, async lease => {
        const current = await input.store.readAuxiliaryState(sidKey);
        let existing: DurableDashboardSessionIndex | undefined;
        if (current) {
          try {
            existing = parseDurableDashboardSessionIndex(current.value, { authSessionId });
          } catch {
            existing = undefined;
          }
        }
        if (!resolvedTokenHash && existing?.tokenHash) {
          resolvedTokenHash = existing.tokenHash;
        }
        const tombstoneExpiresAt = Math.max(
          ts + 60_000,
          revokeInput.expiresAt ?? existing?.expiresAt ?? (ts + DEFAULT_REVOCATION_TOMBSTONE_TTL_MS),
        );
        const revokedIndex = parseDurableDashboardSessionIndex({
          version: DURABLE_DASHBOARD_SESSION_VERSION,
          type: 'botmux.dashboard-session.sid',
          authSessionId,
          ...(resolvedTokenHash ? { tokenHash: resolvedTokenHash } : {}),
          status: 'revoked',
          expiresAt: tombstoneExpiresAt,
          revokedAt: existing?.revokedAt ?? ts,
          revokedReason: existing?.revokedReason ?? reason,
          ...(sourceReplicaId ? { sourceReplicaId } : {}),
        });
        const written = await input.store.writeAuxiliaryState({
          lease,
          expectedRevision: current?.revision ?? null,
          value: revokedIndex as unknown as DurableJson,
        });
        return written.kind === 'written' ? { kind: 'written' } : { kind: written.kind };
      });

      if (resolvedTokenHash) {
        const tokKey = durableDashboardSessionTokenKey(resolvedTokenHash);
        const tokOutcome = await withKeyLease<DurableSessionWriteResult>(tokKey, async lease => {
          const current = await input.store.readAuxiliaryState(tokKey);
          if (!current) return { kind: 'written' };
          let existing: DurableDashboardSessionRecord | undefined;
          try {
            existing = parseDurableDashboardSessionRecord(current.value, { tokenHash: resolvedTokenHash });
          } catch {
            existing = undefined;
          }
          if (!existing) return { kind: 'written' };
          if (existing.status === 'revoked') return { kind: 'written' };
          const revokedRecord = parseDurableDashboardSessionRecord({
            ...existing,
            status: 'revoked',
            revokedAt: ts,
            revokedReason: reason,
            ...(sourceReplicaId ? { sourceReplicaId } : {}),
          });
          const written = await input.store.writeAuxiliaryState({
            lease,
            expectedRevision: current.revision,
            value: revokedRecord as unknown as DurableJson,
          });
          return written.kind === 'written' ? { kind: 'written' } : { kind: written.kind };
        });
        if (tokOutcome.kind !== 'written') return tokOutcome;
      }

      return sidOutcome;
    },
  };
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxEntries = MAX_CACHE_ENTRIES): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

function toPublicIdentity(record: DurableDashboardSessionRecord): DashboardAuthIdentity {
  return {
    kind: 'feishu-h5',
    userId: record.userId,
    ...(record.unionId ? { unionId: record.unionId } : {}),
    ...(record.resultOnly ? { resultOnly: true as const } : {}),
    ...(record.workflowViewOnly ? { workflowViewOnly: true as const } : {}),
    authSessionId: record.authSessionId,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
  };
}

export type DurableAuthSessionStatus = 'active' | 'revoked' | 'unknown';

type PendingDashboardRevocation = {
  tokenHash?: string;
  reason: DashboardSessionEndReason;
};

type DurableSessionPairVerdict =
  | { status: 'active'; tokenRecord: DurableDashboardSessionRecord; index: DurableDashboardSessionIndex }
  | {
      status: 'revoked';
      authSessionId: string;
      tokenHash: string;
      expiresAt?: number;
      reason: DashboardSessionEndReason;
    }
  | { status: 'unknown' };

/** Authorization is the conjunction of both records, never either record alone.
 * A missing half is `unknown` for a cold miss (notably an interrupted login),
 * but revokes a locally live session so capability polling cannot stay alive on
 * stale paired state. A present tombstone or cross-link always wins. */
function evaluateDurableSessionPair(input: {
  tokenHash: string;
  authSessionId: string;
  tokenRecord?: DurableDashboardSessionRecord;
  index?: DurableDashboardSessionIndex;
  checkedAt: number;
  localLive: boolean;
}): DurableSessionPairVerdict {
  const { tokenHash, authSessionId, tokenRecord, index, checkedAt, localLive } = input;
  const revoked = tokenRecord?.status === 'revoked'
    ? tokenRecord
    : index?.status === 'revoked' ? index : undefined;
  const expired = (tokenRecord !== undefined && tokenRecord.expiresAt <= checkedAt)
    || (index !== undefined && index.expiresAt <= checkedAt);
  const reject = (reason: DashboardSessionEndReason): DurableSessionPairVerdict => ({
    status: 'revoked',
    authSessionId,
    tokenHash,
    expiresAt: revoked?.expiresAt ?? tokenRecord?.expiresAt ?? index?.expiresAt,
    reason,
  });

  if (revoked || expired) return reject(revoked?.revokedReason ?? (expired ? 'expired' : 'logout'));
  if (!tokenRecord || !index) return localLive ? reject('logout') : { status: 'unknown' };
  if (index.tokenHash !== tokenHash || tokenRecord.authSessionId !== authSessionId) return reject('logout');
  return { status: 'active', tokenRecord, index };
}

export interface DurableDashboardSessionSync extends DashboardH5SessionSync {
  hydrateRequest(req: IncomingMessage): Promise<void>;
  syncAuthSession(authSessionId: string, options?: { force?: boolean }): Promise<DurableAuthSessionStatus>;
  publishAuthSessionRevocation(authSessionId: string, reason?: DashboardSessionEndReason): Promise<void>;
  pollRevocationsNow(options?: { force?: boolean }): Promise<number>;
  startPolling(): void;
  stop(): void;
}

/**
 * Coordinates in-memory `DashboardSessionStore` instances across replicas via
 * `DurableCoordinationStore`, providing:
 * - write-through durable login persistence before Set-Cookie,
 * - single-flight O(1) lazy hydration on peer replicas,
 * - bounded positive/negative caches to protect the store from hot-path load
 *   and garbage-cookie floods, and
 * - cluster-wide revocation propagation (both on-demand and periodic polling of
 *   locally active `authSessionId`s).
 */
export function createDurableDashboardSessionSync(input: {
  store: DurableCoordinationStore;
  sessions: DashboardSessionStore;
  ownerId: string;
  localReplicaId?: string;
  freshnessTtlMs?: number;
  negativeCacheTtlMs?: number;
  pollMs?: number;
  listActiveAuthSessionIds?: () => Iterable<string>;
  onSessionRevoked?: (authSessionId: string) => void;
  now?: () => number;
  onWarn?: (message: string) => void;
}): DurableDashboardSessionSync {
  const now = input.now ?? Date.now;
  const freshnessTtlMs = Math.max(0, input.freshnessTtlMs ?? DEFAULT_DASHBOARD_SESSION_FRESHNESS_MS);
  const negativeCacheTtlMs = Math.max(0, input.negativeCacheTtlMs ?? DEFAULT_DASHBOARD_SESSION_NEGATIVE_CACHE_MS);
  const pollMs = Math.max(250, input.pollMs ?? DEFAULT_DASHBOARD_SESSION_POLL_MS);

  const durableStore = createDurableDashboardSessionStore({
    store: input.store,
    ownerId: input.ownerId,
    now,
    onQuarantine: (stateKey, err) => {
      input.onWarn?.(`quarantined corrupt dashboard session record ${stateKey}: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const verifiedTokens = new Map<string, number>();
  const negativeTokens = new Map<string, number>();
  const verifiedAuthSessions = new Map<string, number>();
  const inFlightTokens = new Map<string, Promise<void>>();
  const inFlightAuthSessions = new Map<string, Promise<DurableAuthSessionStatus>>();
  const pendingRevocations = new Map<string, PendingDashboardRevocation>();

  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let pollInFlight: Promise<number> | undefined;
  let stopped = false;

  const applyRevocationLocally = (
    authSessionId: string,
    expiresAt?: number,
    reason: DashboardSessionEndReason = 'logout',
    tokenHash?: string,
  ): void => {
    if (tokenHash) verifiedTokens.delete(tokenHash);
    verifiedAuthSessions.delete(authSessionId);
    input.sessions.markRevoked(authSessionId, expiresAt, reason);
    input.onSessionRevoked?.(authSessionId);
  };

  const hydrateToken = async (token: string | undefined): Promise<void> => {
    if (!token || !RAW_TOKEN_RE.test(token)) return;
    const hash = hashDashboardSessionToken(token);
    const ts = now();

    const localIdentity = input.sessions.resolveToken(token);
    if (localIdentity) {
      const freshUntil = verifiedTokens.get(hash);
      if (freshnessTtlMs > 0 && freshUntil !== undefined && freshUntil > ts) return;
    } else {
      const negUntil = negativeTokens.get(hash);
      if (negativeCacheTtlMs > 0 && negUntil !== undefined && negUntil > ts) return;
    }

    const existingFlight = inFlightTokens.get(hash);
    if (existingFlight) return existingFlight;

    const flight = (async (): Promise<void> => {
      try {
        const tokenRecord = await durableStore.readByTokenHash(hash);
        if (tokenRecord) negativeTokens.delete(hash);
        const authSessionId = tokenRecord?.authSessionId ?? localIdentity?.authSessionId;
        if (!authSessionId) {
          if (negativeCacheTtlMs > 0) setBounded(negativeTokens, hash, now() + negativeCacheTtlMs);
          return;
        }
        const intent = await durableStore.readRevocationIntent(authSessionId);
        if (intent?.status === 'pending') {
          applyRevocationLocally(
            authSessionId,
            tokenRecord?.expiresAt ?? localIdentity?.expiresAt,
            intent.reason,
            hash,
          );
          return;
        }
        const index = tokenRecord?.status === 'active'
          ? await durableStore.readByAuthSessionId(authSessionId)
          : undefined;
        const checkedAt = now();
        const verdict = evaluateDurableSessionPair({
          tokenHash: hash,
          authSessionId,
          ...(tokenRecord ? { tokenRecord } : {}),
          ...(index ? { index } : {}),
          checkedAt,
          localLive: input.sessions.liveAuthSession(authSessionId),
        });
        if (verdict.status === 'revoked') {
          applyRevocationLocally(verdict.authSessionId, verdict.expiresAt, verdict.reason, verdict.tokenHash);
          return;
        }
        if (verdict.status === 'unknown') {
          if (!localIdentity && negativeCacheTtlMs > 0) {
            setBounded(negativeTokens, hash, checkedAt + negativeCacheTtlMs);
          }
          return;
        }

        const hydrated = input.sessions.hydrate({
          tokenHash: hash,
          identity: toPublicIdentity(verdict.tokenRecord),
        });
        if (!hydrated) {
          applyRevocationLocally(
            authSessionId,
            verdict.tokenRecord.expiresAt,
            verdict.tokenRecord.expiresAt <= now() ? 'expired' : 'logout',
            hash,
          );
          return;
        }
        if (freshnessTtlMs > 0) {
          setBounded(verifiedTokens, hash, checkedAt + freshnessTtlMs);
          setBounded(verifiedAuthSessions, authSessionId, checkedAt + freshnessTtlMs);
        }
      } catch (error) {
        input.onWarn?.(`failed to hydrate dashboard session token: ${error instanceof Error ? error.message : String(error)}`);
      }
    })().finally(() => {
      if (inFlightTokens.get(hash) === flight) inFlightTokens.delete(hash);
    });

    inFlightTokens.set(hash, flight);
    return flight;
  };

  const syncAuthSession = async (
    authSessionId: string,
    options?: { force?: boolean },
  ): Promise<DurableAuthSessionStatus> => {
    if (!authSessionId || !AUTH_SESSION_ID_RE.test(authSessionId) || authSessionId.includes('::')) {
      return 'unknown';
    }
    if (input.sessions.isRevoked(authSessionId)) return 'revoked';

    const ts = now();
    if (!options?.force && freshnessTtlMs > 0) {
      const freshUntil = verifiedAuthSessions.get(authSessionId);
      if (freshUntil !== undefined && freshUntil > ts) {
        return input.sessions.liveAuthSession(authSessionId) ? 'active' : 'unknown';
      }
    }

    const existingFlight = inFlightAuthSessions.get(authSessionId);
    if (existingFlight) return existingFlight;

    const flight = (async (): Promise<DurableAuthSessionStatus> => {
      try {
        const intent = await durableStore.readRevocationIntent(authSessionId);
        if (intent?.status === 'pending') {
          applyRevocationLocally(authSessionId, undefined, intent.reason, intent.tokenHash);
          return 'revoked';
        }
        const index = await durableStore.readByAuthSessionId(authSessionId);
        const tokenRecord = index?.status === 'active' && index.tokenHash
          ? await durableStore.readByTokenHash(index.tokenHash)
          : undefined;
        const checkedAt = now();
        const verdict = evaluateDurableSessionPair({
          tokenHash: index?.tokenHash ?? '',
          authSessionId,
          ...(tokenRecord ? { tokenRecord } : {}),
          ...(index ? { index } : {}),
          checkedAt,
          localLive: input.sessions.liveAuthSession(authSessionId),
        });
        if (verdict.status === 'revoked') {
          applyRevocationLocally(verdict.authSessionId, verdict.expiresAt, verdict.reason, verdict.tokenHash);
          return 'revoked';
        }
        if (verdict.status === 'unknown') {
          if (freshnessTtlMs > 0) {
            setBounded(verifiedAuthSessions, authSessionId, checkedAt + Math.min(freshnessTtlMs, negativeCacheTtlMs || freshnessTtlMs));
          }
          return 'unknown';
        }

        // Rehydrate even when the ID is locally live: this re-checks the current
        // process policy and binds that live ID to the paired token hash.
        const hydrated = input.sessions.hydrate({
          tokenHash: verdict.tokenRecord.tokenHash,
          identity: toPublicIdentity(verdict.tokenRecord),
        });
        if (!hydrated) {
          applyRevocationLocally(
            authSessionId,
            verdict.tokenRecord.expiresAt,
            verdict.tokenRecord.expiresAt <= now() ? 'expired' : 'logout',
            verdict.tokenRecord.tokenHash,
          );
          return 'revoked';
        }
        if (!input.sessions.liveAuthSession(authSessionId)) {
          return input.sessions.isRevoked(authSessionId) ? 'revoked' : 'unknown';
        }
        if (freshnessTtlMs > 0) {
          setBounded(verifiedTokens, verdict.tokenRecord.tokenHash, checkedAt + freshnessTtlMs);
          setBounded(verifiedAuthSessions, authSessionId, checkedAt + freshnessTtlMs);
        }
        return 'active';
      } catch (error) {
        input.onWarn?.(`failed to sync authSessionId ${authSessionId}: ${error instanceof Error ? error.message : String(error)}`);
        return 'unknown';
      }
    })().finally(() => {
      if (inFlightAuthSessions.get(authSessionId) === flight) inFlightAuthSessions.delete(authSessionId);
    });

    inFlightAuthSessions.set(authSessionId, flight);
    return flight;
  };

  let outboxRecovered = false;

  const flushPendingRevocation = async (
    authSessionId: string,
    pending: PendingDashboardRevocation,
  ): Promise<boolean> => {
    try {
      const outcome = await durableStore.writeRevocation({
        authSessionId,
        ...pending,
        ...(input.localReplicaId ? { sourceReplicaId: input.localReplicaId } : {}),
      });
      if (outcome.kind !== 'written') {
        input.onWarn?.(`durable session revocation for ${authSessionId} returned ${outcome.kind}; will retry`);
        return false;
      }
    } catch (error) {
      input.onWarn?.(`durable session revocation for ${authSessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }

    // Only a successfully published sid/tok tombstone may complete the intent.
    // If this final write fails, recovery safely repeats the idempotent revoke.
    try {
      const done = await durableStore.markRevocationIntentDone(authSessionId);
      if (done.kind !== 'written') {
        input.onWarn?.(`durable session revocation completion for ${authSessionId} returned ${done.kind}; will retry`);
        return false;
      }
    } catch (error) {
      input.onWarn?.(`durable session revocation completion for ${authSessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    if (pendingRevocations.get(authSessionId) === pending) pendingRevocations.delete(authSessionId);
    return true;
  };

  const recoverPendingRevocations = async (): Promise<void> => {
    if (outboxRecovered) return;
    const recovered = await durableStore.listPendingRevocationIntents();
    for (const intent of recovered) {
      if (pendingRevocations.has(intent.authSessionId)) continue;
      pendingRevocations.set(intent.authSessionId, {
        ...(intent.tokenHash ? { tokenHash: intent.tokenHash } : {}),
        reason: intent.reason,
      });
    }
    outboxRecovered = true;
  };

  const revokeSession = async (
    tokenHash: string | undefined,
    authSessionId: string,
    reason: DashboardSessionEndReason = 'logout',
  ): Promise<void> => {
    const pending: PendingDashboardRevocation = { ...(tokenHash ? { tokenHash } : {}), reason };
    // Persist intent BEFORE changing local liveness. An outbox enqueue failure
    // leaves the session intact so the caller can retry the security action.
    const queued = await durableStore.writeRevocationIntent({
      authSessionId,
      ...pending,
      ...(input.localReplicaId ? { sourceReplicaId: input.localReplicaId } : {}),
    });
    if (queued.kind !== 'written') {
      throw new Error(`durable session revocation outbox write failed: ${queued.kind}`);
    }
    pendingRevocations.set(authSessionId, pending);

    if (tokenHash) {
      verifiedTokens.delete(tokenHash);
      negativeTokens.delete(tokenHash);
    }
    verifiedAuthSessions.delete(authSessionId);
    input.sessions.markRevoked(authSessionId, undefined, reason);

    // The durable intent is already sufficient for peer fail-closed checks.
    // A target write/lease failure is retried by the background poll.
    await flushPendingRevocation(authSessionId, pending);
  };

  const pollRevocationsNow = async (options?: { force?: boolean }): Promise<number> => {
    if (stopped) return 0;
    if (pollInFlight) return pollInFlight;
    const force = options?.force ?? true;
    const run = (async (): Promise<number> => {
      try {
        await recoverPendingRevocations();
      } catch (error) {
        input.onWarn?.(`dashboard session revocation recovery failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // Retry durable publication independently of the read-side poll. Pending
      // intents survive publisher restart and are also visible to peers by key.
      for (const [authSessionId, pending] of [...pendingRevocations]) {
        if (stopped) break;
        await flushPendingRevocation(authSessionId, pending);
      }

      const ids = new Set<string>(input.sessions.authSessionIds());
      if (input.listActiveAuthSessionIds) {
        for (const id of input.listActiveAuthSessionIds()) {
          if (id) ids.add(id);
        }
      }
      let revokedCount = 0;
      for (const authSessionId of ids) {
        if (stopped) break;
        const status = await syncAuthSession(authSessionId, { force });
        if (status === 'revoked') revokedCount += 1;
      }
      return revokedCount;
    })().finally(() => {
      if (pollInFlight === run) pollInFlight = undefined;
    });
    pollInFlight = run;
    return run;
  };

  return {
    async persistSession(tokenHash: string, identity: DashboardAuthIdentity): Promise<void> {
      const outcome = await durableStore.writeActiveSession({
        tokenHash,
        identity,
        ...(input.localReplicaId ? { sourceReplicaId: input.localReplicaId } : {}),
      });
      if (outcome.kind !== 'written') {
        throw new Error(`durable dashboard session write failed: ${outcome.kind}`);
      }
      const ts = now();
      negativeTokens.delete(tokenHash);
      if (freshnessTtlMs > 0) {
        setBounded(verifiedTokens, tokenHash, ts + freshnessTtlMs);
        setBounded(verifiedAuthSessions, identity.authSessionId, ts + freshnessTtlMs);
      }
    },

    hydrateToken,

    async hydrateRequest(req: IncomingMessage): Promise<void> {
      const token = parseNamedCookie(req.headers.cookie, DASHBOARD_SESSION_COOKIE);
      if (!token) return;
      await hydrateToken(token);
    },

    revokeSession,

    async publishAuthSessionRevocation(
      authSessionId: string,
      reason: DashboardSessionEndReason = 'logout',
    ): Promise<void> {
      await revokeSession(undefined, authSessionId, reason);
    },

    syncAuthSession,
    pollRevocationsNow,

    startPolling(): void {
      if (stopped || pollTimer) return;
      pollTimer = setInterval(() => {
        void pollRevocationsNow().catch(error => {
          input.onWarn?.(`dashboard session revocation poll failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }, pollMs);
      pollTimer.unref?.();
    },

    stop(): void {
      stopped = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
    },
  };
}
