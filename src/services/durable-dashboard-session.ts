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
function parseNonNegativeTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function mergeRevocationReason(
  existing: DashboardSessionEndReason | undefined,
  incoming: DashboardSessionEndReason,
): DashboardSessionEndReason {
  if (existing === 'logout' || incoming === 'logout') return 'logout';
  return incoming;
}

function sameSessionBinding(
  existing: Pick<
    DurableDashboardSessionRecord,
    'authSessionId' | 'userId' | 'unionId' | 'resultOnly' | 'workflowViewOnly' | 'issuedAt' | 'expiresAt'
  >,
  candidate: Pick<
    DurableDashboardSessionRecord,
    'authSessionId' | 'userId' | 'unionId' | 'resultOnly' | 'workflowViewOnly' | 'issuedAt' | 'expiresAt'
  >,
): boolean {
  return existing.authSessionId === candidate.authSessionId
    && existing.userId === candidate.userId
    && existing.unionId === candidate.unionId
    && existing.resultOnly === candidate.resultOnly
    && existing.workflowViewOnly === candidate.workflowViewOnly
    && existing.issuedAt === candidate.issuedAt
    && existing.expiresAt === candidate.expiresAt;
}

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
  const issuedAt = parseNonNegativeTimestamp(raw.issuedAt);
  const expiresAt = parseNonNegativeTimestamp(raw.expiresAt);
  if (issuedAt === undefined) {
    throw new Error('durable dashboard session issuedAt is invalid');
  }
  if (expiresAt === undefined || expiresAt <= issuedAt || expiresAt - issuedAt > MAX_SESSION_LIFETIME_MS) {
    throw new Error('durable dashboard session expiresAt is invalid');
  }
  if (raw.status !== 'active' && raw.status !== 'revoked') {
    throw new Error('durable dashboard session status must be active or revoked');
  }
  let revokedAt: number | undefined;
  if (raw.revokedAt !== undefined) {
    const parsedRevokedAt = parseNonNegativeTimestamp(raw.revokedAt);
    if (parsedRevokedAt === undefined) {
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
  const expiresAt = parseNonNegativeTimestamp(raw.expiresAt);
  if (expiresAt === undefined) {
    throw new Error('durable dashboard session index expiresAt is invalid');
  }
  let revokedAt: number | undefined;
  if (raw.revokedAt !== undefined) {
    const parsedRevokedAt = parseNonNegativeTimestamp(raw.revokedAt);
    if (parsedRevokedAt === undefined) {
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
  // Preserve legacy Number() normalization on the shared outbox read/recovery
  // parser so older/external producers remain recognizable on auth paths;
  // strict real-number checks live in the GC raw-payload gate, while any
  // unparseable outbox row still fails closed via readRevocationIntentState.
  const createdAt = Number(raw.createdAt);
  const updatedAt = Number(raw.updatedAt);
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

type RevocationIntentReadState =
  | { state: 'missing' }
  | { state: 'intent'; intent: DurableDashboardSessionRevocationIntent }
  | { state: 'corrupt' };

/**
 * Low-level lease-fenced CAS store for durable Dashboard sessions and
 * cluster-wide revocation tombstones. Active writes (`tok -> sid`) and
 * revocations (`outbox -> sid -> tok`) use strictly opposing key orders so no
 * concurrent interleaving can leave an undetected active token after revocation.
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

  async function readRevocationIntentState(authSessionIdInput: string): Promise<RevocationIntentReadState> {
    let key: string;
    let authSessionId: string;
    try {
      authSessionId = normalizeAuthSessionId(authSessionIdInput);
      key = durableDashboardSessionOutboxKey(authSessionId);
    } catch {
      return { state: 'missing' };
    }
    const record = await input.store.readAuxiliaryState(key);
    if (!record) return { state: 'missing' };
    try {
      if (record.stateKey !== key) throw new Error('outbox key mismatch');
      return {
        state: 'intent',
        intent: parseDurableDashboardSessionRevocationIntent(record.value, authSessionId),
      };
    } catch (error) {
      input.onQuarantine?.(record.stateKey, error);
      return { state: 'corrupt' };
    }
  }

  async function revokeTokenRecordIfOwned(args: {
    tokenHash: string;
    authSessionId: string;
    reason: DashboardSessionEndReason;
    sourceReplicaId?: string;
    ts: number;
  }): Promise<DurableSessionWriteResult> {
    const tokKey = durableDashboardSessionTokenKey(args.tokenHash);
    return withKeyLease<DurableSessionWriteResult>(tokKey, async lease => {
      const current = await input.store.readAuxiliaryState(tokKey);
      if (!current) return { kind: 'written' };
      if (current.stateKey !== tokKey) {
        input.onQuarantine?.(current.stateKey, new Error('token key mismatch'));
        return { kind: 'conflict' };
      }
      let existing: DurableDashboardSessionRecord;
      try {
        existing = parseDurableDashboardSessionRecord(current.value, { tokenHash: args.tokenHash });
      } catch (error) {
        input.onQuarantine?.(current.stateKey, error);
        return { kind: 'written' };
      }
      if (existing.authSessionId !== args.authSessionId) {
        input.onQuarantine?.(
          tokKey,
          new Error(`refused cross-session token revocation: token belongs to ${existing.authSessionId}, not ${args.authSessionId}`),
        );
        return { kind: 'written' };
      }
      const nextReason = mergeRevocationReason(existing.revokedReason, args.reason);
      if (existing.status === 'revoked' && existing.revokedReason === nextReason) {
        return { kind: 'written' };
      }
      const revokedRecord = parseDurableDashboardSessionRecord({
        ...existing,
        status: 'revoked',
        revokedAt: existing.revokedAt ?? args.ts,
        revokedReason: nextReason,
        ...(args.sourceReplicaId ? { sourceReplicaId: args.sourceReplicaId } : {}),
      });
      const written = await input.store.writeAuxiliaryState({
        lease,
        expectedRevision: current.revision,
        value: revokedRecord as unknown as DurableJson,
      });
      return written.kind === 'written' ? { kind: 'written' } : { kind: written.kind };
    });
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

    readRevocationIntentState,

    async readRevocationIntent(authSessionIdInput: string): Promise<DurableDashboardSessionRevocationIntent | undefined> {
      const result = await readRevocationIntentState(authSessionIdInput);
      return result.state === 'intent' ? result.intent : undefined;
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
          } catch (error) {
            input.onQuarantine?.(current.stateKey, error);
            // A fresh intent replaces a corrupt row; its paired sid/tok writes
            // still have to succeed before the replacement can become done.
          }
        }
        const mergedTokenHash = tokenHash ?? existing?.tokenHash;
        const mergedReason = mergeRevocationReason(existing?.reason, reason);
        const payload = parseDurableDashboardSessionRevocationIntent({
          version: DURABLE_DASHBOARD_SESSION_VERSION,
          type: 'botmux.dashboard-session.revocation-outbox',
          authSessionId,
          ...(mergedTokenHash ? { tokenHash: mergedTokenHash } : {}),
          reason: mergedReason,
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

    async markRevocationIntentDone(
      authSessionIdInput: string,
      options?: { expectedTokenHash?: string },
    ): Promise<DurableSessionWriteResult> {
      const authSessionId = normalizeAuthSessionId(authSessionIdInput);
      const expectedTokenHash = options?.expectedTokenHash !== undefined
        ? normalizeTokenHash(options.expectedTokenHash)
        : undefined;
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
        if (
          options !== undefined
          && existing.tokenHash !== undefined
          && existing.tokenHash !== expectedTokenHash
        ) {
          return { kind: 'conflict' };
        }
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
      const sidPayload = parseDurableDashboardSessionIndex({
        version: DURABLE_DASHBOARD_SESSION_VERSION,
        type: 'botmux.dashboard-session.sid',
        authSessionId,
        tokenHash,
        status: 'active',
        expiresAt: sessionInput.identity.expiresAt,
        ...(sourceReplicaId ? { sourceReplicaId } : {}),
      });

      if (tokPayload.expiresAt <= now()) {
        return { kind: 'revoked' };
      }

      // Outbox barrier: any existing outbox row (pending, done, or corrupt)
      // proves this authSessionId has been targeted for revocation.
      const preIntent = await readRevocationIntentState(authSessionId);
      if (preIntent.state !== 'missing') {
        return { kind: 'revoked' };
      }

      // Write tok BEFORE sid (the dual of writeRevocation's sid -> tok order).
      const tokKey = durableDashboardSessionTokenKey(tokenHash);
      let wroteNewTok = false;
      const tokOutcome = await withKeyLease<DurableSessionWriteResult>(tokKey, async lease => {
        const current = await input.store.readAuxiliaryState(tokKey);
        if (current) {
          if (current.stateKey !== tokKey) {
            input.onQuarantine?.(current.stateKey, new Error('token key mismatch'));
            return { kind: 'conflict' };
          }
          let parsed: DurableDashboardSessionRecord;
          try {
            parsed = parseDurableDashboardSessionRecord(current.value, { tokenHash });
          } catch (error) {
            input.onQuarantine?.(current.stateKey, error);
            return { kind: 'conflict' };
          }
          if (parsed.status === 'revoked') return { kind: 'revoked' };
          if (parsed.expiresAt <= now()) return { kind: 'revoked' };
          if (!sameSessionBinding(parsed, tokPayload)) return { kind: 'conflict' };
          return { kind: 'written' };
        }
        const written = await input.store.writeAuxiliaryState({
          lease,
          expectedRevision: null,
          value: tokPayload as unknown as DurableJson,
        });
        if (written.kind === 'written') wroteNewTok = true;
        return written.kind === 'written' ? { kind: 'written' } : { kind: written.kind };
      });
      if (tokOutcome.kind !== 'written') return tokOutcome;

      const sidKey = durableDashboardSessionIdKey(authSessionId);
      let supersededTokenHash: string | undefined;
      const sidOutcome = await withKeyLease<DurableSessionWriteResult>(sidKey, async lease => {
        const midIntent = await readRevocationIntentState(authSessionId);
        if (midIntent.state !== 'missing') return { kind: 'revoked' };

        const current = await input.store.readAuxiliaryState(sidKey);
        if (current) {
          if (current.stateKey !== sidKey) {
            input.onQuarantine?.(current.stateKey, new Error('authSessionId key mismatch'));
            return { kind: 'conflict' };
          }
          let parsed: DurableDashboardSessionIndex;
          try {
            parsed = parseDurableDashboardSessionIndex(current.value, { authSessionId });
          } catch (error) {
            input.onQuarantine?.(current.stateKey, error);
            return { kind: 'conflict' };
          }
          if (parsed.status === 'revoked') return { kind: 'revoked' };
          if (parsed.expiresAt <= now()) return { kind: 'revoked' };
          if (parsed.tokenHash !== tokenHash) {
            if (!parsed.tokenHash) return { kind: 'conflict' };
            const prevTokKey = durableDashboardSessionTokenKey(parsed.tokenHash);
            const prevTokRaw = await input.store.readAuxiliaryState(prevTokKey);
            if (!prevTokRaw) return { kind: 'conflict' };
            if (prevTokRaw.stateKey !== prevTokKey) {
              input.onQuarantine?.(prevTokRaw.stateKey, new Error('token key mismatch'));
              return { kind: 'conflict' };
            }
            let prevTok: DurableDashboardSessionRecord;
            try {
              prevTok = parseDurableDashboardSessionRecord(prevTokRaw.value, { tokenHash: parsed.tokenHash });
            } catch (error) {
              input.onQuarantine?.(prevTokRaw.stateKey, error);
              return { kind: 'conflict' };
            }
            if (prevTok.status === 'revoked') return { kind: 'revoked' };
            if (prevTok.expiresAt <= now()) return { kind: 'revoked' };
            if (!sameSessionBinding(prevTok, tokPayload)) return { kind: 'conflict' };
            supersededTokenHash = parsed.tokenHash;
          }
        }
        const written = await input.store.writeAuxiliaryState({
          lease,
          expectedRevision: current?.revision ?? null,
          value: sidPayload as unknown as DurableJson,
        });
        return written.kind === 'written' ? { kind: 'written' } : { kind: written.kind };
      });

      if (sidOutcome.kind !== 'written') {
        if (wroteNewTok && (sidOutcome.kind === 'revoked' || sidOutcome.kind === 'conflict')) {
          await revokeTokenRecordIfOwned({
            tokenHash,
            authSessionId,
            reason: 'logout',
            ...(sourceReplicaId ? { sourceReplicaId } : {}),
            ts: now(),
          }).catch(() => undefined);
        }
        return sidOutcome;
      }

      if (supersededTokenHash) {
        await revokeTokenRecordIfOwned({
          tokenHash: supersededTokenHash,
          authSessionId,
          reason: 'logout',
          ...(sourceReplicaId ? { sourceReplicaId } : {}),
          ts: now(),
        }).catch(() => undefined);
      }
      return { kind: 'written' };
    },

    async writeRevocation(revokeInput: {
      authSessionId: string;
      tokenHash?: string;
      reason?: DashboardSessionEndReason;
      expiresAt?: number;
      sourceReplicaId?: string;
    }): Promise<DurableSessionWriteResult> {
      const authSessionId = normalizeAuthSessionId(revokeInput.authSessionId);
      const inputTokenHash = revokeInput.tokenHash ? normalizeTokenHash(revokeInput.tokenHash) : undefined;
      const tokenHashesToRevoke = new Set<string>();
      if (inputTokenHash) tokenHashesToRevoke.add(inputTokenHash);
      const reason: DashboardSessionEndReason = revokeInput.reason ?? 'logout';
      const sourceReplicaId = optionalReplicaId(revokeInput.sourceReplicaId);
      const ts = now();

      const sidKey = durableDashboardSessionIdKey(authSessionId);
      const sidOutcome = await withKeyLease<DurableSessionWriteResult>(sidKey, async lease => {
        const current = await input.store.readAuxiliaryState(sidKey);
        let existing: DurableDashboardSessionIndex | undefined;
        if (current) {
          try {
            if (current.stateKey !== sidKey) throw new Error('authSessionId key mismatch');
            existing = parseDurableDashboardSessionIndex(current.value, { authSessionId });
          } catch (error) {
            input.onQuarantine?.(current.stateKey, error);
            existing = undefined;
          }
        }
        if (existing?.tokenHash) {
          tokenHashesToRevoke.add(existing.tokenHash);
        }
        const indexTokenHash = existing?.tokenHash ?? inputTokenHash;
        const tombstoneExpiresAt = Math.max(
          ts + 60_000,
          revokeInput.expiresAt ?? existing?.expiresAt ?? (ts + DEFAULT_REVOCATION_TOMBSTONE_TTL_MS),
        );
        const revokedIndex = parseDurableDashboardSessionIndex({
          version: DURABLE_DASHBOARD_SESSION_VERSION,
          type: 'botmux.dashboard-session.sid',
          authSessionId,
          ...(indexTokenHash ? { tokenHash: indexTokenHash } : {}),
          status: 'revoked',
          expiresAt: tombstoneExpiresAt,
          revokedAt: existing?.revokedAt ?? ts,
          revokedReason: mergeRevocationReason(existing?.revokedReason, reason),
          ...(sourceReplicaId ? { sourceReplicaId } : {}),
        });
        const written = await input.store.writeAuxiliaryState({
          lease,
          expectedRevision: current?.revision ?? null,
          value: revokedIndex as unknown as DurableJson,
        });
        return written.kind === 'written' ? { kind: 'written' } : { kind: written.kind };
      });

      let firstTokFailure: DurableSessionWriteResult | undefined;
      for (const candidateHash of tokenHashesToRevoke) {
        const tokOutcome = await revokeTokenRecordIfOwned({
          tokenHash: candidateHash,
          authSessionId,
          reason,
          ...(sourceReplicaId ? { sourceReplicaId } : {}),
          ts,
        });
        if (tokOutcome.kind !== 'written' && !firstTokFailure) {
          firstTokFailure = tokOutcome;
        }
      }

      return firstTokFailure ?? sidOutcome;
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
  outboxScanIntervalMs?: number;
  maxPendingRevocations?: number;
  listActiveAuthSessionIds?: () => Iterable<string>;
  onSessionRevoked?: (authSessionId: string) => void;
  now?: () => number;
  onWarn?: (message: string) => void;
}): DurableDashboardSessionSync {
  const now = input.now ?? Date.now;
  const freshnessTtlMs = Math.max(0, input.freshnessTtlMs ?? DEFAULT_DASHBOARD_SESSION_FRESHNESS_MS);
  const negativeCacheTtlMs = Math.max(0, input.negativeCacheTtlMs ?? DEFAULT_DASHBOARD_SESSION_NEGATIVE_CACHE_MS);
  const pollMs = Math.max(250, input.pollMs ?? DEFAULT_DASHBOARD_SESSION_POLL_MS);
  const outboxScanIntervalMs = Math.max(0, input.outboxScanIntervalMs ?? pollMs);
  const maxPendingRevocations = Math.max(
    1,
    Number.isSafeInteger(input.maxPendingRevocations) && (input.maxPendingRevocations as number) > 0
      ? (input.maxPendingRevocations as number)
      : MAX_CACHE_ENTRIES,
  );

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
  const inFlightAuthSessions = new Map<string, { seq: number; promise: Promise<DurableAuthSessionStatus> }>();
  const inFlightFlushes = new Map<string, Promise<boolean>>();
  const pendingRevocations = new Map<string, PendingDashboardRevocation>();

  let syncAttemptSeq = 0;
  let lastOutboxScanAt = -Infinity;
  let unsupportedOutboxScanWarned = false;
  let pendingCapWarned = false;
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

  const recordPendingRevocation = (
    authSessionId: string,
    incoming: PendingDashboardRevocation,
  ): { entry: PendingDashboardRevocation; stored: boolean } => {
    const existing = pendingRevocations.get(authSessionId);
    const mergedTokenHash = incoming.tokenHash ?? existing?.tokenHash;
    const merged: PendingDashboardRevocation = {
      ...(mergedTokenHash ? { tokenHash: mergedTokenHash } : {}),
      reason: mergeRevocationReason(existing?.reason, incoming.reason),
    };
    if (existing) {
      pendingRevocations.set(authSessionId, merged);
      return { entry: merged, stored: true };
    }
    if (pendingRevocations.size >= maxPendingRevocations) {
      if (!pendingCapWarned) {
        pendingCapWarned = true;
        input.onWarn?.(
          `pending dashboard session revocation cache reached cap (${maxPendingRevocations}); deferring overflow to durable outbox scans`,
        );
      }
      return { entry: merged, stored: false };
    }
    pendingRevocations.set(authSessionId, merged);
    return { entry: merged, stored: true };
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
        const currentLocal = input.sessions.resolveToken(token) ?? localIdentity;
        if (currentLocal && tokenRecord && currentLocal.authSessionId !== tokenRecord.authSessionId) {
          input.onWarn?.(
            `dashboard session token drift detected: local ${currentLocal.authSessionId} vs durable ${tokenRecord.authSessionId}; revoking both`,
          );
          applyRevocationLocally(currentLocal.authSessionId, currentLocal.expiresAt, 'logout', hash);
          applyRevocationLocally(tokenRecord.authSessionId, tokenRecord.expiresAt, 'logout', hash);
          return;
        }
        const authSessionId = tokenRecord?.authSessionId ?? currentLocal?.authSessionId;
        if (!authSessionId) {
          if (negativeCacheTtlMs > 0) setBounded(negativeTokens, hash, now() + negativeCacheTtlMs);
          return;
        }
        const intentState = await durableStore.readRevocationIntentState(authSessionId);
        if (intentState.state === 'corrupt') {
          applyRevocationLocally(
            authSessionId,
            tokenRecord?.expiresAt ?? currentLocal?.expiresAt,
            'logout',
            hash,
          );
          return;
        }
        if (intentState.state === 'intent') {
          applyRevocationLocally(
            authSessionId,
            tokenRecord?.expiresAt ?? currentLocal?.expiresAt,
            intentState.intent.reason,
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
          if (!currentLocal && negativeCacheTtlMs > 0) {
            setBounded(negativeTokens, hash, checkedAt + negativeCacheTtlMs);
          }
          return;
        }

        const hydrated = input.sessions.hydrate({
          tokenHash: hash,
          identity: toPublicIdentity(verdict.tokenRecord),
        });
        if (!hydrated || input.sessions.isRevoked(authSessionId)) {
          applyRevocationLocally(
            authSessionId,
            verdict.tokenRecord.expiresAt,
            verdict.tokenRecord.expiresAt <= now() ? 'expired' : 'logout',
            hash,
          );
          return;
        }
        if (freshnessTtlMs > 0) {
          const freshUntil = Math.min(checkedAt + freshnessTtlMs, verdict.tokenRecord.expiresAt);
          if (freshUntil > checkedAt) {
            setBounded(verifiedTokens, hash, freshUntil);
            setBounded(verifiedAuthSessions, authSessionId, freshUntil);
          }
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

    const force = options?.force === true;
    const ts = now();
    if (!force && freshnessTtlMs > 0) {
      const freshUntil = verifiedAuthSessions.get(authSessionId);
      if (freshUntil !== undefined && freshUntil > ts) {
        return input.sessions.liveAuthSession(authSessionId) ? 'active' : 'unknown';
      }
    }

    const minSeq = force ? ++syncAttemptSeq : 0;
    for (;;) {
      const existingFlight = inFlightAuthSessions.get(authSessionId);
      if (existingFlight) {
        if (!force || existingFlight.seq >= minSeq) {
          return existingFlight.promise;
        }
        const priorStatus = await existingFlight.promise;
        if (priorStatus === 'revoked' || input.sessions.isRevoked(authSessionId)) {
          return 'revoked';
        }
        continue;
      }

      const seq = ++syncAttemptSeq;
      const entry = {
        seq,
        promise: Promise.resolve<DurableAuthSessionStatus>('unknown'),
      };
      entry.promise = (async (): Promise<DurableAuthSessionStatus> => {
        try {
          const intentState = await durableStore.readRevocationIntentState(authSessionId);
          if (intentState.state === 'corrupt') {
            applyRevocationLocally(authSessionId, undefined, 'logout');
            return 'revoked';
          }
          if (intentState.state === 'intent') {
            applyRevocationLocally(
              authSessionId,
              undefined,
              intentState.intent.reason,
              intentState.intent.tokenHash,
            );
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
              setBounded(
                verifiedAuthSessions,
                authSessionId,
                checkedAt + Math.min(freshnessTtlMs, negativeCacheTtlMs || freshnessTtlMs),
              );
            }
            return 'unknown';
          }

          // Rehydrate even when the ID is locally live: this re-checks the current
          // process policy and binds that live ID to the paired token hash.
          const hydrated = input.sessions.hydrate({
            tokenHash: verdict.tokenRecord.tokenHash,
            identity: toPublicIdentity(verdict.tokenRecord),
          });
          if (!hydrated || input.sessions.isRevoked(authSessionId)) {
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
            const freshUntil = Math.min(checkedAt + freshnessTtlMs, verdict.tokenRecord.expiresAt);
            if (freshUntil > checkedAt) {
              setBounded(verifiedTokens, verdict.tokenRecord.tokenHash, freshUntil);
              setBounded(verifiedAuthSessions, authSessionId, freshUntil);
            }
          }
          return 'active';
        } catch (error) {
          input.onWarn?.(`failed to sync authSessionId ${authSessionId}: ${error instanceof Error ? error.message : String(error)}`);
          return 'unknown';
        }
      })().finally(() => {
        if (inFlightAuthSessions.get(authSessionId) === entry) {
          inFlightAuthSessions.delete(authSessionId);
        }
      });

      inFlightAuthSessions.set(authSessionId, entry);
      return entry.promise;
    }
  };

  const flushPendingRevocation = async (
    authSessionId: string,
    fallbackPending?: PendingDashboardRevocation,
  ): Promise<boolean> => {
    const existingFlight = inFlightFlushes.get(authSessionId);
    if (existingFlight) return existingFlight;

    const flight = (async (): Promise<boolean> => {
      const target = pendingRevocations.get(authSessionId) ?? fallbackPending;
      if (!target) return true;

      try {
        const outcome = await durableStore.writeRevocation({
          authSessionId,
          ...target,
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

      // Only a successfully published sid/tok tombstone may complete the intent,
      // and only if no concurrent revocation added a newer tokenHash meanwhile.
      try {
        const done = await durableStore.markRevocationIntentDone(authSessionId, {
          expectedTokenHash: target.tokenHash,
        });
        if (done.kind !== 'written') {
          input.onWarn?.(`durable session revocation completion for ${authSessionId} returned ${done.kind}; will retry`);
          return false;
        }
      } catch (error) {
        input.onWarn?.(`durable session revocation completion for ${authSessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }

      const currentInMap = pendingRevocations.get(authSessionId);
      if (currentInMap === target) {
        pendingRevocations.delete(authSessionId);
        return true;
      }
      // If a concurrent revokeSession updated the map entry while this flight
      // was running, keep the newer entry queued so it gets flushed as well.
      return currentInMap === undefined;
    })().finally(() => {
      if (inFlightFlushes.get(authSessionId) === flight) {
        inFlightFlushes.delete(authSessionId);
      }
    });

    inFlightFlushes.set(authSessionId, flight);
    return flight;
  };

  const recoverPendingRevocations = async (
    forceScan: boolean,
  ): Promise<Array<[string, PendingDashboardRevocation]>> => {
    const ts = now();
    if (!forceScan && ts - lastOutboxScanAt < outboxScanIntervalMs) {
      return [];
    }
    if (!input.store.listAuxiliaryStates) {
      if (!unsupportedOutboxScanWarned) {
        unsupportedOutboxScanWarned = true;
        input.onWarn?.('dashboard session revocation recovery skipped: store does not implement listAuxiliaryStates');
      }
      lastOutboxScanAt = ts;
      return [];
    }
    const recovered = await durableStore.listPendingRevocationIntents();
    lastOutboxScanAt = now();
    const overflow: Array<[string, PendingDashboardRevocation]> = [];
    for (const intent of recovered) {
      const recorded = recordPendingRevocation(intent.authSessionId, {
        ...(intent.tokenHash ? { tokenHash: intent.tokenHash } : {}),
        reason: intent.reason,
      });
      if (!recorded.stored) {
        overflow.push([intent.authSessionId, recorded.entry]);
      }
    }
    return overflow;
  };

  const revokeSession = async (
    tokenHash: string | undefined,
    authSessionId: string,
    reason: DashboardSessionEndReason = 'logout',
  ): Promise<void> => {
    const incoming: PendingDashboardRevocation = { ...(tokenHash ? { tokenHash } : {}), reason };
    // Persist intent BEFORE changing local liveness. An outbox enqueue failure
    // leaves the session intact so the caller can retry the security action.
    const queued = await durableStore.writeRevocationIntent({
      authSessionId,
      ...incoming,
      ...(input.localReplicaId ? { sourceReplicaId: input.localReplicaId } : {}),
    });
    if (queued.kind !== 'written') {
      throw new Error(`durable session revocation outbox write failed: ${queued.kind}`);
    }
    const recorded = recordPendingRevocation(authSessionId, incoming);

    if (tokenHash) {
      verifiedTokens.delete(tokenHash);
      negativeTokens.delete(tokenHash);
    }
    if (recorded.entry.tokenHash && recorded.entry.tokenHash !== tokenHash) {
      verifiedTokens.delete(recorded.entry.tokenHash);
      negativeTokens.delete(recorded.entry.tokenHash);
    }
    verifiedAuthSessions.delete(authSessionId);
    input.sessions.markRevoked(authSessionId, undefined, recorded.entry.reason);

    // The durable intent is already sufficient for peer fail-closed checks.
    // A target write/lease failure is retried by the background poll.
    const firstAttempt = await flushPendingRevocation(authSessionId, recorded.entry);
    if (!firstAttempt && pendingRevocations.get(authSessionId) === recorded.entry) {
      // If we joined an older in-flight flush that completed without covering
      // this newer merged entry, give this entry one immediate flush pass.
      if (!inFlightFlushes.has(authSessionId)) {
        await flushPendingRevocation(authSessionId, recorded.entry);
      }
    }
  };

  const pollRevocationsNow = async (options?: { force?: boolean }): Promise<number> => {
    if (stopped) return 0;
    if (pollInFlight) return pollInFlight;
    const force = options?.force ?? true;
    const run = (async (): Promise<number> => {
      let overflowPending: Array<[string, PendingDashboardRevocation]> = [];
      try {
        overflowPending = await recoverPendingRevocations(force);
      } catch (error) {
        input.onWarn?.(`dashboard session revocation recovery failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // Retry durable publication independently of the read-side poll. Pending
      // intents survive publisher restart and are also visible to peers by key.
      for (const [authSessionId, pending] of [...pendingRevocations]) {
        if (stopped) break;
        await flushPendingRevocation(authSessionId, pending);
      }
      for (const [authSessionId, pending] of overflowPending) {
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
      if (input.sessions.isRevoked(identity.authSessionId)) {
        verifiedTokens.delete(tokenHash);
        verifiedAuthSessions.delete(identity.authSessionId);
        throw new Error('durable dashboard session write failed: revoked');
      }
      if (identity.expiresAt <= now()) {
        verifiedTokens.delete(tokenHash);
        verifiedAuthSessions.delete(identity.authSessionId);
        throw new Error('durable dashboard session write failed: expired');
      }
      const outcome = await durableStore.writeActiveSession({
        tokenHash,
        identity,
        ...(input.localReplicaId ? { sourceReplicaId: input.localReplicaId } : {}),
      });
      if (outcome.kind !== 'written') {
        verifiedTokens.delete(tokenHash);
        verifiedAuthSessions.delete(identity.authSessionId);
        throw new Error(`durable dashboard session write failed: ${outcome.kind}`);
      }
      const ts = now();
      if (input.sessions.isRevoked(identity.authSessionId) || identity.expiresAt <= ts) {
        const locallyRevoked = input.sessions.isRevoked(identity.authSessionId);
        verifiedTokens.delete(tokenHash);
        verifiedAuthSessions.delete(identity.authSessionId);
        if (locallyRevoked) {
          await durableStore.writeRevocation({
            authSessionId: identity.authSessionId,
            tokenHash,
            reason: 'logout',
            expiresAt: identity.expiresAt,
            ...(input.localReplicaId ? { sourceReplicaId: input.localReplicaId } : {}),
          }).catch(() => undefined);
        }
        throw new Error(
          locallyRevoked
            ? 'durable dashboard session write failed: revoked'
            : 'durable dashboard session write failed: expired',
        );
      }
      negativeTokens.delete(tokenHash);
      if (freshnessTtlMs > 0) {
        const freshUntil = Math.min(ts + freshnessTtlMs, identity.expiresAt);
        if (freshUntil > ts) {
          setBounded(verifiedTokens, tokenHash, freshUntil);
          setBounded(verifiedAuthSessions, identity.authSessionId, freshUntil);
        }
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
