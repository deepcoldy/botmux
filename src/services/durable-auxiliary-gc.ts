import { isIP } from 'node:net';
import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationStore,
  DurableJson,
  SessionLease,
} from './durable-coordination.js';
import { API_TOKEN_RETENTION_MS } from '../dashboard/api-tokens.js';
import {
  DURABLE_API_TOKEN_PREFIX,
  ensureApiTokenSeenEvidence,
  parseDurableApiTokenRecord,
} from './durable-api-token-store.js';
import {
  DURABLE_DASHBOARD_SESSION_OUTBOX_PREFIX,
  durableDashboardSessionOutboxKey,
  parseDurableDashboardSessionRevocationIntent,
} from './durable-dashboard-session.js';
import {
  DURABLE_INBOX_ADMISSION_EVIDENCE_PREFIX,
  DURABLE_INBOX_ADMISSION_EVIDENCE_TTL_MS,
  parseDurableInboxAdmissionEvidence,
} from './durable-inbox-admission-evidence.js';
import {
  DURABLE_SESSION_CONTROL_EFFECT_FENCE_PREFIX,
  DURABLE_SESSION_CONTROL_EFFECT_FENCE_TTL_MS,
  parseDurableCloseEffectFence,
} from './durable-session-control-effect-fence.js';
import { normalizeReplicaId } from './durable-replica-pool.js';
import {
  durableTerminalRouteSessionKey,
  parseDurableTerminalRoute,
} from './durable-terminal-route.js';

export const DURABLE_AUXILIARY_GC_LEASE_KEY = 'auxiliary::cluster-gc::lease' as const;
/**
 * One cursor record shares the cluster lease's state key. Checkpoint writes use
 * the active cluster lease itself, so the provider atomically rejects a stale
 * owner+epoch instead of allowing an older pass to overwrite newer progress.
 * The record lives outside every data-namespace prefix and is not a GC target.
 */
export const DURABLE_AUXILIARY_GC_CURSOR_KEY = DURABLE_AUXILIARY_GC_LEASE_KEY;
export const DURABLE_AUXILIARY_GC_CURSOR_TYPE = 'botmux.auxiliary-gc-cursor' as const;
/** After this many advancing checkpoints, force the next scan to wrap. */
export const DURABLE_AUXILIARY_GC_MAX_ADVANCING_PASSES = 4;
export const DURABLE_AUXILIARY_GC_INTERVAL_DEFAULT_MS = 15 * 60_000;
export const DURABLE_AUXILIARY_GC_INITIAL_DELAY_DEFAULT_MS = 60_000;
export const DURABLE_AUXILIARY_GC_CORRUPT_RETENTION_DEFAULT_MS = 24 * 60 * 60_000;
export const DURABLE_AUXILIARY_GC_LEASE_DURATION_DEFAULT_MS = 30_000;
export const DURABLE_AUXILIARY_GC_KEY_LEASE_DURATION_DEFAULT_MS = 10_000;
export const DURABLE_AUXILIARY_GC_MAX_DELETES_DEFAULT = 128;
export const DURABLE_AUXILIARY_GC_PAGE_LIMIT_DEFAULT = 256;
export const DURABLE_AUXILIARY_GC_MAX_PAGES_PER_NS_DEFAULT = 32;
/** Bounded drain for stop(): wait at most this long for an in-flight sweep. */
export const DURABLE_AUXILIARY_GC_STOP_DRAIN_MS = 5_000;

export const TERMINAL_ROUTE_RETENTION_GRACE_MS = 10 * 60_000;
export const PEER_ENDPOINT_RETENTION_GRACE_MS = 10 * 60_000;
export const DASHBOARD_SESSION_RETENTION_GRACE_MS = 15 * 60_000;
export const DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS = 24 * 60 * 60_000;
export const WEBHOOK_IDEMPOTENCY_RETENTION_GRACE_MS = 10 * 60_000;
export const TRIGGER_SESSION_RETENTION_GRACE_MS = 10 * 60_000;
export const API_TOKEN_RETENTION_GRACE_MS = API_TOKEN_RETENTION_MS;
export const INBOX_ADMISSION_EVIDENCE_RETENTION_MS = DURABLE_INBOX_ADMISSION_EVIDENCE_TTL_MS;
export const INBOX_ADMISSION_EVIDENCE_POST_COMPLETION_GRACE_MS = 10 * 60_000;
export const SESSION_CONTROL_EFFECT_FENCE_RETENTION_MS = DURABLE_SESSION_CONTROL_EFFECT_FENCE_TTL_MS;
export const SESSION_CONTROL_EFFECT_FENCE_POST_COMPLETION_GRACE_MS = 10 * 60_000;

export const TERMINAL_ROUTE_GC_PREFIX = 'auxiliary::terminal-route::session::' as const;
export const PEER_ENDPOINT_GC_PREFIX = 'auxiliary::replica-pool::peer::' as const;
export const TRIGGER_SESSION_GC_PREFIX = 'auxiliary::replica-pool::trigger-session::' as const;
export const DASHBOARD_SESSION_TOK_GC_PREFIX = 'auxiliary::dashboard-session::tok::' as const;
export const DASHBOARD_SESSION_SID_GC_PREFIX = 'auxiliary::dashboard-session::sid::' as const;
export const DASHBOARD_SESSION_OUTBOX_GC_PREFIX = DURABLE_DASHBOARD_SESSION_OUTBOX_PREFIX;
export const WEBHOOK_IDEMPOTENCY_GC_PREFIX = 'auxiliary::webhook-idempotency::' as const;
export const API_TOKEN_GC_PREFIX = DURABLE_API_TOKEN_PREFIX;
export const INBOX_ADMISSION_EVIDENCE_GC_PREFIX = DURABLE_INBOX_ADMISSION_EVIDENCE_PREFIX;
export const SESSION_CONTROL_EFFECT_FENCE_GC_PREFIX = DURABLE_SESSION_CONTROL_EFFECT_FENCE_PREFIX;

export type DeleteAuxiliaryStateFn = (input: {
  lease: SessionLease;
  expectedRevision: number;
}) => Promise<{ kind: string }>;

export interface DurableAuxiliaryGcNamespacePolicy {
  name: string;
  prefix: string;
  retentionGraceMs: number;
  corruptRetentionMs: number;
  /**
   * Optional store capability gate. When present and returning `false`, this
   * namespace is skipped cleanly (retaining all records fail-closed) without
   * consuming deletion budget or advancing its cursor.
   */
  isSupported?: (store: DurableCoordinationStore) => boolean;
  isExpired(
    record: DurableAuxiliaryStateRecord,
    now: number,
    policy: { retentionGraceMs: number; corruptRetentionMs: number },
  ): boolean;
  /**
   * Optional async safety predicate run under the per-key lease after
   * re-reading the latest row and re-checking `isExpired`. Returning
   * `'retain_live'` or `'retain_unknown'` (or throwing) keeps the row intact.
   */
  verifyDeletable?: (input: {
    store: DurableCoordinationStore;
    record: DurableAuxiliaryStateRecord;
    now: number;
  }) => Promise<'allow' | 'retain_live' | 'retain_unknown'>;
  /**
   * Optional safety step run after the expiry re-check and immediately before
   * deleting a row. If it throws, the deletion is skipped and retried on a later
   * sweep (the row stays in place). Used by the api-token namespace to persist
   * the permanent seen-ledger evidence before a token row is removed.
   */
  beforeDelete?: (input: {
    store: DurableCoordinationStore;
    record: DurableAuxiliaryStateRecord;
    ownerId: string;
  }) => Promise<void>;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function safeNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function assertNonNegativeFiniteMs(value: unknown, name: string): number {
  if (!isNonNegativeFinite(value)) {
    throw new Error(`${name} must be a non-negative finite number`);
  }
  return value;
}

function assertPositiveFiniteMs(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
  return value;
}

function assertPositiveSafeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

function isPastDeadline(deadline: unknown, graceMs: unknown, now: unknown): boolean {
  const ts = safeNonNegativeInt(deadline);
  if (ts === undefined || !isNonNegativeFinite(graceMs) || !isNonNegativeFinite(now)) {
    return false;
  }
  return now - ts >= graceMs;
}

function isElapsedAtLeast(timestamp: unknown, retentionMs: unknown, now: unknown): boolean {
  const ts = safeNonNegativeInt(timestamp);
  if (ts === undefined || !isNonNegativeFinite(retentionMs) || !isNonNegativeFinite(now)) {
    return false;
  }
  return now - ts >= retentionMs;
}

/** Mirrors the bounded-text rules of the canonical record parsers. */
function boundedText(value: unknown, maximum = 256): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maximum && !/[\r\n\0]/.test(trimmed);
}

function validPort(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 65_535;
}

function validLiteralIp(value: unknown): boolean {
  return typeof value === 'string' && isIP(value.trim()) !== 0;
}

function corruptExpired(record: DurableAuxiliaryStateRecord, now: number, corruptRetentionMs: number): boolean {
  return isElapsedAtLeast(record.updatedAt, corruptRetentionMs, now);
}

/**
 * Every policy validates BOTH the payload against the canonical producer
 * contract and the record key against the canonical key derived from the
 * payload identity. Any value/key mismatch is treated as corrupt and retained
 * for `corruptRetentionMs` from the store row's `updatedAt`, instead of being
 * classified by an attacker- or bug-controlled `expiresAt`.
 */

function terminalExpiry(record: DurableAuxiliaryStateRecord, now: number, graceMs: number, corruptMs: number): boolean {
  const raw = asObject(record.value);
  let expiresAt: number | undefined;
  if (raw) {
    try {
      // Reuse the shipped parser so the GC cannot drift from the producer.
      const parsed = parseDurableTerminalRoute(raw);
      if (record.stateKey === durableTerminalRouteSessionKey(parsed.sessionId)) {
        expiresAt = parsed.expiresAt;
      }
    } catch {
      expiresAt = undefined;
    }
  }
  if (expiresAt === undefined) return corruptExpired(record, now, corruptMs);
  return isPastDeadline(expiresAt, graceMs, now);
}

function peerExpiry(record: DurableAuxiliaryStateRecord, now: number, graceMs: number, corruptMs: number): boolean {
  const raw = asObject(record.value);
  let expiresAt: number | undefined;
  if (raw) {
    try {
      if (raw.version === 1 && raw.type === 'botmux.replica-pool.peer') {
        const replicaId = normalizeReplicaId(raw.replicaId);
        const heartbeatAt = safeNonNegativeInt(raw.heartbeatAt);
        const candidateExpiresAt = safeNonNegativeInt(raw.expiresAt);
        if (
          boundedText(raw.host, 128) && validLiteralIp(raw.host)
          && validPort(raw.port)
          && (raw.status === 'online' || raw.status === 'offline')
          && heartbeatAt !== undefined && candidateExpiresAt !== undefined
          && candidateExpiresAt >= heartbeatAt
          && record.stateKey === PEER_ENDPOINT_GC_PREFIX + replicaId
        ) {
          expiresAt = candidateExpiresAt;
        }
      }
    } catch {
      expiresAt = undefined;
    }
  }
  if (expiresAt === undefined) return corruptExpired(record, now, corruptMs);
  return isPastDeadline(expiresAt, graceMs, now);
}

function triggerSessionExpiry(record: DurableAuxiliaryStateRecord, now: number, graceMs: number, corruptMs: number): boolean {
  const raw = asObject(record.value);
  let expiresAt: number | undefined;
  if (raw) {
    try {
      if (
        raw.version === 1 && raw.type === 'botmux.replica-pool.trigger-session'
        && boundedText(raw.sessionId) && !String(raw.sessionId).includes('::')
        && boundedText(raw.larkAppId) && !String(raw.larkAppId).includes('::')
      ) {
        const sessionId = String(raw.sessionId).trim();
        // Validate the owner replica id with the producer's safe-ID rule
        // (the trigger record key is session-based, so the value is not used
        // for the key identity check below).
        normalizeReplicaId(raw.ownerReplicaId);
        const updatedAt = safeNonNegativeInt(raw.updatedAt);
        const candidateExpiresAt = safeNonNegativeInt(raw.expiresAt);
        if (
          updatedAt !== undefined && candidateExpiresAt !== undefined
          && candidateExpiresAt >= updatedAt
          && record.stateKey === TRIGGER_SESSION_GC_PREFIX + sessionId
        ) {
          expiresAt = candidateExpiresAt;
        }
      }
    } catch {
      expiresAt = undefined;
    }
  }
  if (expiresAt === undefined) return corruptExpired(record, now, corruptMs);
  return isPastDeadline(expiresAt, graceMs, now);
}

const DASHBOARD_TOKEN_HASH_RE = /^[A-Za-z0-9_-]{32,128}$/;
const DASHBOARD_AUTH_SESSION_ID_RE = /^[A-Za-z0-9_.:-]{8,256}$/;
const DASHBOARD_UNION_ID_RE = /^on_[A-Za-z0-9_-]{6,128}$/;
const DASHBOARD_MAX_SESSION_LIFETIME_MS = 24 * 60 * 60_000;

function validDashboardAuthSessionId(value: unknown): value is string {
  return typeof value === 'string'
    && DASHBOARD_AUTH_SESSION_ID_RE.test(value)
    && !value.includes('::');
}

function validDashboardOpenId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 3 && value.length <= 256 && !/[\s\0]/.test(value);
}

/** Mirrors parseDurableDashboardSessionRecord in the durable dashboard session store. */
function dashboardTokExpiry(record: DurableAuxiliaryStateRecord, now: number, graceMs: number, corruptMs: number): boolean {
  const raw = asObject(record.value);
  let expiresAt: number | undefined;
  if (raw) {
    try {
      const issuedAt = safeNonNegativeInt(raw.issuedAt);
      const candidateExpiresAt = safeNonNegativeInt(raw.expiresAt);
      const revokedAtValid = raw.revokedAt === undefined || safeNonNegativeInt(raw.revokedAt) !== undefined;
      const reasonValid = raw.revokedReason === undefined
        || raw.revokedReason === 'logout' || raw.revokedReason === 'expired';
      const sourceValid = raw.sourceReplicaId === undefined
        || (boundedText(raw.sourceReplicaId, 128) && !String(raw.sourceReplicaId).includes('::'));
      const optionalFlagsValid = (raw.resultOnly === undefined || raw.resultOnly === true)
        && (raw.workflowViewOnly === undefined || raw.workflowViewOnly === true)
        && !(raw.resultOnly === true && raw.workflowViewOnly === true);
      const unionValid = raw.unionId === undefined
        || (typeof raw.unionId === 'string' && DASHBOARD_UNION_ID_RE.test(raw.unionId));
      if (
        raw.version === 1 && raw.type === 'botmux.dashboard-session'
        && typeof raw.tokenHash === 'string' && DASHBOARD_TOKEN_HASH_RE.test(raw.tokenHash)
        && validDashboardAuthSessionId(raw.authSessionId)
        && validDashboardOpenId(raw.userId)
        && unionValid && optionalFlagsValid
        && issuedAt !== undefined && candidateExpiresAt !== undefined
        && candidateExpiresAt > issuedAt
        && candidateExpiresAt - issuedAt <= DASHBOARD_MAX_SESSION_LIFETIME_MS
        && (raw.status === 'active' || raw.status === 'revoked')
        && revokedAtValid && reasonValid && sourceValid
        && record.stateKey === DASHBOARD_SESSION_TOK_GC_PREFIX + raw.tokenHash
      ) {
        expiresAt = candidateExpiresAt;
      }
    } catch {
      expiresAt = undefined;
    }
  }
  if (expiresAt === undefined) return corruptExpired(record, now, corruptMs);
  // Retain active sessions and revocation tombstones until expiresAt + grace so
  // peer replica freshness caches observe revocations reliably.
  return isPastDeadline(expiresAt, graceMs, now);
}

/** Mirrors parseDurableDashboardSessionIndex in the durable dashboard session store. */
function dashboardSidExpiry(record: DurableAuxiliaryStateRecord, now: number, graceMs: number, corruptMs: number): boolean {
  const raw = asObject(record.value);
  let expiresAt: number | undefined;
  if (raw) {
    try {
      const candidateExpiresAt = safeNonNegativeInt(raw.expiresAt);
      const tokenHashValid = raw.tokenHash === undefined
        || (typeof raw.tokenHash === 'string' && DASHBOARD_TOKEN_HASH_RE.test(raw.tokenHash));
      const revokedAtValid = raw.revokedAt === undefined || safeNonNegativeInt(raw.revokedAt) !== undefined;
      const reasonValid = raw.revokedReason === undefined
        || raw.revokedReason === 'logout' || raw.revokedReason === 'expired';
      const sourceValid = raw.sourceReplicaId === undefined
        || (boundedText(raw.sourceReplicaId, 128) && !String(raw.sourceReplicaId).includes('::'));
      if (
        raw.version === 1 && raw.type === 'botmux.dashboard-session.sid'
        && validDashboardAuthSessionId(raw.authSessionId)
        && tokenHashValid
        && (raw.status === 'active' || raw.status === 'revoked')
        && candidateExpiresAt !== undefined
        && revokedAtValid && reasonValid && sourceValid
        && record.stateKey === DASHBOARD_SESSION_SID_GC_PREFIX + raw.authSessionId
      ) {
        expiresAt = candidateExpiresAt;
      }
    } catch {
      expiresAt = undefined;
    }
  }
  if (expiresAt === undefined) return corruptExpired(record, now, corruptMs);
  return isPastDeadline(expiresAt, graceMs, now);
}

/**
 * Fail-closed retention expiry for dashboard-session revocation outbox rows.
 * Only completed (`status === 'done'`) rows matching the canonical producer
 * envelope and key identity may be GC'd once `now - updatedAt >= graceMs`.
 * `pending` rows and any malformed/unknown/mismatched rows MUST NEVER be GC'd,
 * because `pending` is an authoritative fail-closed peer revocation signal and
 * restart replay intent.
 */
function dashboardOutboxExpiry(
  record: DurableAuxiliaryStateRecord,
  now: number,
  graceMs: number,
): boolean {
  if (!record.stateKey.startsWith(DASHBOARD_SESSION_OUTBOX_GC_PREFIX)) {
    return false;
  }
  const expectedAuthSessionId = record.stateKey.slice(DASHBOARD_SESSION_OUTBOX_GC_PREFIX.length);
  if (!expectedAuthSessionId) {
    return false;
  }
  // The shared parser intentionally keeps the historical Number() normalization
  // so the authorization read path and startup recovery still recognize rows
  // with numeric-string timestamps written by older/external producers. GC must
  // not treat those coercible values (nor null/""/false) as trustworthy expiry
  // evidence: require genuine numeric timestamps on the raw payload here.
  const rawOutbox = asObject(record.value);
  if (!rawOutbox
      || typeof rawOutbox.createdAt !== 'number'
      || typeof rawOutbox.updatedAt !== 'number') {
    return false;
  }
  let parsed;
  try {
    parsed = parseDurableDashboardSessionRevocationIntent(record.value, expectedAuthSessionId);
  } catch {
    return false;
  }
  if (record.stateKey !== durableDashboardSessionOutboxKey(parsed.authSessionId)) {
    return false;
  }
  if (parsed.status !== 'done') {
    return false;
  }
  if (safeNonNegativeInt(record.updatedAt) === undefined) {
    return false;
  }
  return isElapsedAtLeast(parsed.updatedAt, graceMs, now);
}

function webhookIdempotencyExpiry(record: DurableAuxiliaryStateRecord, now: number, graceMs: number, corruptMs: number): boolean {
  const raw = asObject(record.value);
  const expiresAt = raw ? safeNonNegativeInt(raw.expiresAt) : undefined;
  if (!raw || raw.version !== 1 || raw.type !== 'botmux.webhook-idempotency' || expiresAt === undefined) {
    return corruptExpired(record, now, corruptMs);
  }
  return isPastDeadline(expiresAt, graceMs, now);
}

function apiTokenExpiry(record: DurableAuxiliaryStateRecord, now: number, graceMs: number, corruptMs: number): boolean {
  if (!record.stateKey.startsWith(API_TOKEN_GC_PREFIX)) {
    return corruptExpired(record, now, corruptMs);
  }
  const expectedId = record.stateKey.slice(API_TOKEN_GC_PREFIX.length);
  let parsed;
  try {
    parsed = parseDurableApiTokenRecord(record.value, expectedId);
  } catch {
    return corruptExpired(record, now, corruptMs);
  }
  // Never prune active credentials (including non-expiring tokens with expiresAt === null).
  if (parsed.revokedAt !== null && isPastDeadline(parsed.revokedAt, graceMs, now)) {
    return true;
  }
  if (parsed.expiresAt !== null && isPastDeadline(parsed.expiresAt, graceMs, now)) {
    return true;
  }
  return false;
}

/**
 * Fail-closed retention expiry for inbox admission evidence rows
 * (`auxiliary::inbox-worker-accepted::`). Requires BOTH the store row's
 * `updatedAt` and the payload's `acceptedAt`/`startedAt` to be at least `ttlMs`
 * old. Malformed or key-mismatched rows NEVER expire so `'unknown'` evidence
 * can never be turned into `'absent'`.
 */
function inboxAdmissionEvidenceExpiry(
  record: DurableAuxiliaryStateRecord,
  now: number,
  ttlMs: number,
): boolean {
  const parsed = parseDurableInboxAdmissionEvidence(record);
  if (!parsed) return false;
  return isElapsedAtLeast(record.updatedAt, ttlMs, now) && isElapsedAtLeast(parsed.timestamp, ttlMs, now);
}

function sessionControlEffectFenceExpiry(
  record: DurableAuxiliaryStateRecord,
  now: number,
  ttlMs: number,
): boolean {
  const parsed = parseDurableCloseEffectFence(record);
  if (!parsed) return false;
  return isElapsedAtLeast(record.updatedAt, ttlMs, now) && isElapsedAtLeast(parsed.updatedAt, ttlMs, now);
}

export function createDefaultAuxiliaryGcNamespaces(options?: {
  corruptRetentionMs?: number;
  dashboardSessionOutboxRetentionMs?: number;
  inboxAdmissionEvidenceRetentionMs?: number;
  sessionControlEffectFenceRetentionMs?: number;
}): DurableAuxiliaryGcNamespacePolicy[] {
  const corruptRetentionMs = assertNonNegativeFiniteMs(
    options?.corruptRetentionMs ?? DURABLE_AUXILIARY_GC_CORRUPT_RETENTION_DEFAULT_MS,
    'corruptRetentionMs',
  );
  const dashboardSessionOutboxRetentionMs = assertNonNegativeFiniteMs(
    options?.dashboardSessionOutboxRetentionMs ?? DASHBOARD_SESSION_OUTBOX_RETENTION_GRACE_MS,
    'dashboardSessionOutboxRetentionMs',
  );
  const inboxAdmissionEvidenceRetentionMs = assertNonNegativeFiniteMs(
    options?.inboxAdmissionEvidenceRetentionMs ?? INBOX_ADMISSION_EVIDENCE_RETENTION_MS,
    'inboxAdmissionEvidenceRetentionMs',
  );
  const sessionControlEffectFenceRetentionMs = assertNonNegativeFiniteMs(
    options?.sessionControlEffectFenceRetentionMs ?? SESSION_CONTROL_EFFECT_FENCE_RETENTION_MS,
    'sessionControlEffectFenceRetentionMs',
  );
  return [
    {
      name: 'terminal-route',
      prefix: TERMINAL_ROUTE_GC_PREFIX,
      retentionGraceMs: TERMINAL_ROUTE_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => terminalExpiry(rec, now, policy.retentionGraceMs, policy.corruptRetentionMs),
    },
    {
      name: 'peer-endpoint',
      prefix: PEER_ENDPOINT_GC_PREFIX,
      retentionGraceMs: PEER_ENDPOINT_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => peerExpiry(rec, now, policy.retentionGraceMs, policy.corruptRetentionMs),
    },
    {
      name: 'trigger-session',
      prefix: TRIGGER_SESSION_GC_PREFIX,
      retentionGraceMs: TRIGGER_SESSION_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => triggerSessionExpiry(rec, now, policy.retentionGraceMs, policy.corruptRetentionMs),
    },
    {
      name: 'dashboard-session-tok',
      prefix: DASHBOARD_SESSION_TOK_GC_PREFIX,
      retentionGraceMs: DASHBOARD_SESSION_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => dashboardTokExpiry(rec, now, policy.retentionGraceMs, policy.corruptRetentionMs),
    },
    {
      name: 'dashboard-session-sid',
      prefix: DASHBOARD_SESSION_SID_GC_PREFIX,
      retentionGraceMs: DASHBOARD_SESSION_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => dashboardSidExpiry(rec, now, policy.retentionGraceMs, policy.corruptRetentionMs),
    },
    {
      name: 'dashboard-session-outbox',
      prefix: DASHBOARD_SESSION_OUTBOX_GC_PREFIX,
      retentionGraceMs: dashboardSessionOutboxRetentionMs,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => dashboardOutboxExpiry(rec, now, policy.retentionGraceMs),
    },
    {
      name: 'webhook-idempotency',
      prefix: WEBHOOK_IDEMPOTENCY_GC_PREFIX,
      retentionGraceMs: WEBHOOK_IDEMPOTENCY_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => webhookIdempotencyExpiry(rec, now, policy.retentionGraceMs, policy.corruptRetentionMs),
    },
    {
      name: 'api-token',
      prefix: API_TOKEN_GC_PREFIX,
      retentionGraceMs: API_TOKEN_RETENTION_GRACE_MS,
      corruptRetentionMs,
      isExpired: (rec, now, policy) => apiTokenExpiry(rec, now, policy.retentionGraceMs, policy.corruptRetentionMs),
      // Safe deletion order: persist the permanent seen-ledger evidence for the
      // token id BEFORE the token row is removed (normal retention or corrupt
      // forensic GC), so a later migration can never re-import the frozen local
      // record after the durable row is gone.
      beforeDelete: async ({ store, record, ownerId }) => {
        const tokenId = record.stateKey.slice(API_TOKEN_GC_PREFIX.length);
        await ensureApiTokenSeenEvidence(store, tokenId, `aux-gc-seen:${ownerId}`);
      },
    },
    {
      name: 'inbox-admission-evidence',
      prefix: INBOX_ADMISSION_EVIDENCE_GC_PREFIX,
      retentionGraceMs: inboxAdmissionEvidenceRetentionMs,
      corruptRetentionMs,
      isSupported: store => typeof store.readInboxStatus === 'function',
      isExpired: (rec, now, policy) => inboxAdmissionEvidenceExpiry(rec, now, policy.retentionGraceMs),
      verifyDeletable: async ({ store, record, now }) => {
        if (typeof store.readInboxStatus !== 'function') return 'retain_unknown';
        if (!isNonNegativeFinite(now)) return 'retain_unknown';
        const parsed = parseDurableInboxAdmissionEvidence(record);
        if (!parsed) return 'retain_unknown';
        const status = await store.readInboxStatus(parsed.eventId);
        if (!status) return 'retain_unknown';
        if (status.state !== 'completed') return 'retain_live';
        if (status.completedAt !== undefined && safeNonNegativeInt(status.completedAt) === undefined) {
          return 'retain_unknown';
        }
        if (status.updatedAt !== undefined && safeNonNegativeInt(status.updatedAt) === undefined) {
          return 'retain_unknown';
        }
        const completedAt = safeNonNegativeInt(status.completedAt);
        const updatedAt = safeNonNegativeInt(status.updatedAt);
        if (completedAt === undefined && updatedAt === undefined) return 'retain_unknown';
        // Guard the exhaustClaim window between completeInboxClaim() and
        // readWorkerAccepted(): retain freshly completed rows for a bounded
        // post-completion grace (capped by the configured retention TTL), using
        // the latest valid timestamp when both completedAt and updatedAt exist.
        const terminalAt = completedAt !== undefined && updatedAt !== undefined
          ? Math.max(completedAt, updatedAt)
          : (completedAt ?? updatedAt)!;
        const postCompletionGraceMs = Math.min(
          inboxAdmissionEvidenceRetentionMs,
          INBOX_ADMISSION_EVIDENCE_POST_COMPLETION_GRACE_MS,
        );
        if (!isElapsedAtLeast(terminalAt, postCompletionGraceMs, now)) return 'retain_live';
        return 'allow';
      },
    },
    {
      name: 'session-control-effect',
      prefix: SESSION_CONTROL_EFFECT_FENCE_GC_PREFIX,
      retentionGraceMs: sessionControlEffectFenceRetentionMs,
      corruptRetentionMs,
      isSupported: store => typeof store.readControlOperation === 'function',
      isExpired: (rec, now, policy) => sessionControlEffectFenceExpiry(rec, now, policy.retentionGraceMs),
      verifyDeletable: async ({ store, record, now }) => {
        if (typeof store.readControlOperation !== 'function') return 'retain_unknown';
        if (!isNonNegativeFinite(now)) return 'retain_unknown';
        const parsed = parseDurableCloseEffectFence(record);
        if (!parsed) return 'retain_unknown';
        const operation = await store.readControlOperation(parsed.operationId);
        if (!operation) return 'retain_unknown';
        if (operation.sessionKey !== parsed.sessionKey) return 'retain_unknown';
        if (operation.state !== 'completed') return 'retain_live';
        const operationUpdatedAt = safeNonNegativeInt(operation.updatedAt);
        if (operationUpdatedAt === undefined) return 'retain_unknown';
        const postCompletionGraceMs = Math.min(
          sessionControlEffectFenceRetentionMs,
          SESSION_CONTROL_EFFECT_FENCE_POST_COMPLETION_GRACE_MS,
        );
        if (!isElapsedAtLeast(operationUpdatedAt, postCompletionGraceMs, now)) return 'retain_live';
        return 'allow';
      },
    },
  ];
}

export interface DurableAuxiliaryGcNamespaceStats {
  scanned: number;
  deleted: number;
  skippedLive: number;
  skippedConflict: number;
  skippedOccupied: number;
}

export interface DurableAuxiliaryGcSweepResult {
  supported: boolean;
  skippedReason?: 'occupied' | 'lease_lost';
  scanned: number;
  deleted: number;
  skippedLive: number;
  skippedConflict: number;
  skippedOccupied: number;
  byNamespace: Record<string, DurableAuxiliaryGcNamespaceStats>;
}

function boundedOwnerId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) {
    throw new Error('ownerId must be bounded non-empty text');
  }
  return trimmed;
}

function unsupportedResult(): DurableAuxiliaryGcSweepResult {
  return {
    supported: false,
    scanned: 0,
    deleted: 0,
    skippedLive: 0,
    skippedConflict: 0,
    skippedOccupied: 0,
    byNamespace: {},
  };
}

function occupiedResult(): DurableAuxiliaryGcSweepResult {
  return {
    supported: true,
    skippedReason: 'occupied',
    scanned: 0,
    deleted: 0,
    skippedLive: 0,
    skippedConflict: 0,
    skippedOccupied: 0,
    byNamespace: {},
  };
}

function emptySweepResult(): DurableAuxiliaryGcSweepResult {
  return {
    supported: true,
    scanned: 0,
    deleted: 0,
    skippedLive: 0,
    skippedConflict: 0,
    skippedOccupied: 0,
    byNamespace: {},
  };
}

interface CursorNamespaceState {
  afterStateKey: string | null;
  nonWrapPasses: number;
}

type CursorNamespaces = Record<string, CursorNamespaceState>;

const MAX_CURSOR_STATE_KEY_LENGTH = 1024;

interface ParsedCursorState {
  namespaces: CursorNamespaces;
  nextNamespaceIndex: number;
}

function isValidCursorStateKey(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_CURSOR_STATE_KEY_LENGTH
    && !/[\r\n\0]/.test(value);
}

function parseCursorState(record: DurableAuxiliaryStateRecord | undefined): ParsedCursorState {
  const root = asObject(record?.value);
  const rawNamespaces = asObject(root?.namespaces);
  if (!root || root.version !== 1 || root.type !== DURABLE_AUXILIARY_GC_CURSOR_TYPE || !rawNamespaces) {
    return { namespaces: {}, nextNamespaceIndex: 0 };
  }
  const namespaces: CursorNamespaces = {};
  for (const [name, value] of Object.entries(rawNamespaces)) {
    const raw = asObject(value);
    if (!raw) continue;
    const afterStateKey = raw.afterStateKey;
    const nonWrapPasses = safeNonNegativeInt(raw.nonWrapPasses);
    if (
      (afterStateKey === null || isValidCursorStateKey(afterStateKey))
      && nonWrapPasses !== undefined
    ) {
      namespaces[name] = { afterStateKey, nonWrapPasses };
    }
  }
  const nextNamespaceIndex = safeNonNegativeInt(root.nextNamespaceIndex) ?? 0;
  return { namespaces, nextNamespaceIndex };
}

/**
 * Unified cluster-wide auxiliary retention GC.
 * Acquires a single coordination lease (`auxiliary::cluster-gc::lease`),
 * pages each namespace from a persisted resume cursor, allocates a fair
 * deletion budget across namespaces, renews/fences the cluster lease around
 * every blocking boundary, and re-verifies expiry + revision under a per-key
 * lease immediately before deleting each row.
 */
export function createDurableAuxiliaryGc(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  namespaces?: readonly DurableAuxiliaryGcNamespacePolicy[];
  now?: () => number;
  gcLeaseDurationMs?: number;
  keyLeaseDurationMs?: number;
  maxDeletesPerPass?: number;
  pageLimit?: number;
  maxPagesPerNamespace?: number;
  onWarn?: (message: string) => void;
}) {
  const ownerId = boundedOwnerId(input.ownerId);
  const now = input.now ?? Date.now;
  const namespaces = input.namespaces ?? createDefaultAuxiliaryGcNamespaces();
  const gcLeaseDurationMs = assertPositiveFiniteMs(
    input.gcLeaseDurationMs ?? DURABLE_AUXILIARY_GC_LEASE_DURATION_DEFAULT_MS,
    'gcLeaseDurationMs',
  );
  const keyLeaseDurationMs = assertPositiveFiniteMs(
    input.keyLeaseDurationMs ?? DURABLE_AUXILIARY_GC_KEY_LEASE_DURATION_DEFAULT_MS,
    'keyLeaseDurationMs',
  );
  const defaultMaxDeletes = assertPositiveSafeInt(
    input.maxDeletesPerPass ?? DURABLE_AUXILIARY_GC_MAX_DELETES_DEFAULT,
    'maxDeletesPerPass',
  );
  const defaultPageLimit = assertPositiveSafeInt(
    input.pageLimit ?? DURABLE_AUXILIARY_GC_PAGE_LIMIT_DEFAULT,
    'pageLimit',
  );
  const defaultMaxPages = assertPositiveSafeInt(
    input.maxPagesPerNamespace ?? DURABLE_AUXILIARY_GC_MAX_PAGES_PER_NS_DEFAULT,
    'maxPagesPerNamespace',
  );

  async function sweepOnce(options?: {
    maxDeletesPerPass?: number;
    pageLimit?: number;
    maxPagesPerNamespace?: number;
  }): Promise<DurableAuxiliaryGcSweepResult> {
    const maxDeletesPerPass = assertPositiveSafeInt(
      options?.maxDeletesPerPass ?? defaultMaxDeletes,
      'maxDeletesPerPass',
    );
    const pageLimit = assertPositiveSafeInt(
      options?.pageLimit ?? defaultPageLimit,
      'pageLimit',
    );
    const maxPagesPerNamespace = assertPositiveSafeInt(
      options?.maxPagesPerNamespace ?? defaultMaxPages,
      'maxPagesPerNamespace',
    );

    const deleteAuxiliaryState = (input.store as DurableCoordinationStore & {
      deleteAuxiliaryState?: DeleteAuxiliaryStateFn;
    }).deleteAuxiliaryState;
    if (typeof deleteAuxiliaryState !== 'function' || typeof input.store.listAuxiliaryStates !== 'function') {
      return unsupportedResult();
    }

    const initialLocalSample = now();
    const gcLeaseAcquisition = await input.store.acquireSessionLease({
      sessionKey: DURABLE_AUXILIARY_GC_LEASE_KEY,
      ownerId,
      leaseDurationMs: gcLeaseDurationMs,
    });
    if (gcLeaseAcquisition.kind !== 'acquired') {
      return occupiedResult();
    }
    let activeGcLease: SessionLease = gcLeaseAcquisition.lease;
    let leaseLocalAnchor = isNonNegativeFinite(initialLocalSample) ? initialLocalSample : Number.NaN;
    let leaseStoreAnchor = safeNonNegativeInt(activeGcLease.leaseUntil) !== undefined
      ? activeGcLease.leaseUntil - gcLeaseDurationMs
      : Number.NaN;
    let gcLeaseLost = false;
    const halfGcLeaseMs = Math.max(1, Math.floor(gcLeaseDurationMs / 2));

    /**
     * Renew the cluster lease (also a liveness/fencing check at blocking
     * boundaries). Triggers conservatively on local clock rollback, elapsed
     * local time >= half lease (protecting against slow local clocks), or
     * leaseUntil deadline proximity. A stale result means another owner took
     * over; the caller must stop processing and must not checkpoint cursors.
     */
    async function ensureGcLease(): Promise<boolean> {
      if (gcLeaseLost) return false;
      const localNow = now();
      const localClockValid = isNonNegativeFinite(localNow) && isNonNegativeFinite(leaseLocalAnchor);
      const needsRenew =
        !localClockValid
        || localNow < leaseLocalAnchor
        || localNow - leaseLocalAnchor >= halfGcLeaseMs
        || localNow >= activeGcLease.leaseUntil - halfGcLeaseMs;
      if (!needsRenew) return true;
      const renewStartedAt = localNow;
      let renewal;
      try {
        renewal = await input.store.renewSessionLease({
          lease: activeGcLease,
          leaseDurationMs: gcLeaseDurationMs,
        });
      } catch (renewError) {
        input.onWarn?.(`gc cluster lease renewal failed: ${renewError instanceof Error ? renewError.message : String(renewError)}`);
        gcLeaseLost = true;
        return false;
      }
      if (renewal.kind !== 'applied') {
        gcLeaseLost = true;
        return false;
      }
      activeGcLease = renewal.lease;
      leaseLocalAnchor = isNonNegativeFinite(renewStartedAt) ? renewStartedAt : Number.NaN;
      leaseStoreAnchor = safeNonNegativeInt(activeGcLease.leaseUntil) !== undefined
        ? activeGcLease.leaseUntil - gcLeaseDurationMs
        : Number.NaN;
      return true;
    }

    /**
     * Resolve a store-authoritative timestamp for expiry checks.
     * - When the store exposes `readStoreTime()`, use it exclusively and fail
     *   closed (`undefined`) on errors or invalid values.
     * - For legacy providers without `readStoreTime()`, clamp local time to
     *   the store-anchored lease lower bound so a fast local clock can never
     *   delete live or grace-protected rows early.
     */
    let warnedInvalidStoreTime = false;
    async function resolveAuthoritativeNow(): Promise<number | undefined> {
      if (typeof input.store.readStoreTime === 'function') {
        try {
          const storeNow = await input.store.readStoreTime();
          const validStoreNow = safeNonNegativeInt(storeNow);
          if (validStoreNow !== undefined) return validStoreNow;
          if (!warnedInvalidStoreTime) {
            warnedInvalidStoreTime = true;
            input.onWarn?.(`gc readStoreTime returned invalid timestamp: ${String(storeNow)}`);
          }
          return undefined;
        } catch (clockError) {
          if (!warnedInvalidStoreTime) {
            warnedInvalidStoreTime = true;
            input.onWarn?.(`gc readStoreTime failed: ${clockError instanceof Error ? clockError.message : String(clockError)}`);
          }
          return undefined;
        }
      }
      const localNow = now();
      if (!isNonNegativeFinite(localNow) || !isNonNegativeFinite(leaseLocalAnchor) || !isNonNegativeFinite(leaseStoreAnchor)) {
        return undefined;
      }
      const storeAnchoredNow = leaseStoreAnchor + Math.max(0, localNow - leaseLocalAnchor);
      if (!isNonNegativeFinite(storeAnchoredNow)) return undefined;
      return Math.min(localNow, storeAnchoredNow);
    }

    const byNamespace: Record<string, DurableAuxiliaryGcNamespaceStats> = {};
    let totalScanned = 0;
    let totalDeleted = 0;
    let totalSkippedLive = 0;
    let totalSkippedConflict = 0;
    let totalSkippedOccupied = 0;
    let remainingBudget = maxDeletesPerPass;

    let cursorRevision: number | null = null;
    let persistedCursorNamespaces: CursorNamespaces = {};
    let persistedNextNamespaceIndex = 0;
    const pendingCursorUpdates = new Map<string, CursorNamespaceState>();
    let pendingNextNamespaceIndex: number | undefined;

    /**
     * Checkpoint through the active cluster lease itself. Provider-side
     * owner+epoch validation fences stale owners; a current owner gets a
     * bounded CAS retry after reading the latest cursor revision.
     */
    async function checkpointCursor(
      namespaceName: string | undefined,
      state: CursorNamespaceState | undefined,
      nextNamespaceIndex: number,
    ): Promise<void> {
      if (namespaceName !== undefined && state !== undefined) {
        pendingCursorUpdates.set(namespaceName, state);
      }
      pendingNextNamespaceIndex = nextNamespaceIndex;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!(await ensureGcLease())) return;
        const candidateNamespaces: CursorNamespaces = { ...persistedCursorNamespaces };
        for (const [name, update] of pendingCursorUpdates) candidateNamespaces[name] = update;
        const candidateNextNamespaceIndex = pendingNextNamespaceIndex ?? persistedNextNamespaceIndex;
        const written = await input.store.writeAuxiliaryState({
          lease: activeGcLease,
          expectedRevision: cursorRevision,
          value: {
            version: 1,
            type: DURABLE_AUXILIARY_GC_CURSOR_TYPE,
            namespaces: candidateNamespaces,
            ...(candidateNextNamespaceIndex > 0 ? { nextNamespaceIndex: candidateNextNamespaceIndex } : {}),
          } as unknown as DurableJson,
        });
        if (written.kind === 'written') {
          cursorRevision = written.record.revision;
          persistedCursorNamespaces = candidateNamespaces;
          persistedNextNamespaceIndex = candidateNextNamespaceIndex;
          pendingCursorUpdates.clear();
          pendingNextNamespaceIndex = undefined;
          return;
        }
        if (written.kind === 'stale_lease' || written.kind === 'fenced') {
          gcLeaseLost = true;
          return;
        }
        const latest = await input.store.readAuxiliaryState(DURABLE_AUXILIARY_GC_CURSOR_KEY);
        cursorRevision = latest?.revision ?? null;
        const parsedLatest = parseCursorState(latest);
        persistedCursorNamespaces = parsedLatest.namespaces;
        persistedNextNamespaceIndex = parsedLatest.nextNamespaceIndex;
      }
      throw new Error(`auxiliary GC cursor ${namespaceName ?? 'rotation'} conflicted after 3 checkpoint attempts`);
    }

    try {
      const initialCursor = await input.store.readAuxiliaryState(DURABLE_AUXILIARY_GC_CURSOR_KEY);
      cursorRevision = initialCursor?.revision ?? null;
      const parsedInitialCursor = parseCursorState(initialCursor);
      persistedCursorNamespaces = parsedInitialCursor.namespaces;
      persistedNextNamespaceIndex = parsedInitialCursor.nextNamespaceIndex;

      const startNsIdx = namespaces.length > 0 && persistedNextNamespaceIndex < namespaces.length
        ? persistedNextNamespaceIndex
        : 0;
      let visitedNamespaces = 0;

      for (let offset = 0; offset < namespaces.length && remainingBudget > 0 && !gcLeaseLost; offset += 1) {
        const nsIdx = (startNsIdx + offset) % namespaces.length;
        const ns = namespaces[nsIdx]!;
        const remainingNamespaces = namespaces.length - offset;
        visitedNamespaces = offset + 1;
        // Fair share per namespace so one noisy namespace cannot starve others;
        // unused budget automatically rolls forward to subsequent namespaces.
        const nsBudget = Math.max(1, Math.ceil(remainingBudget / remainingNamespaces));
        const stats: DurableAuxiliaryGcNamespaceStats = {
          scanned: 0,
          deleted: 0,
          skippedLive: 0,
          skippedConflict: 0,
          skippedOccupied: 0,
        };
        byNamespace[ns.name] = stats;
        if (ns.isSupported && !ns.isSupported(input.store)) {
          continue;
        }

        let nsAttempted = 0;
        // Resume from this namespace's persisted high-water mark, ignoring any
        // corrupted cross-prefix cursor so a bad checkpoint cannot skip the namespace.
        const cursor = persistedCursorNamespaces[ns.name];
        const validCursorKey = cursor?.afterStateKey !== null
          && cursor?.afterStateKey !== undefined
          && cursor.afterStateKey.startsWith(ns.prefix)
          ? cursor.afterStateKey
          : undefined;
        let pageAfter: string | undefined = validCursorKey;
        const nonWrapPassesAtStart = validCursorKey !== undefined ? (cursor?.nonWrapPasses ?? 0) : 0;
        let lastHandledKey: string | undefined;
        let budgetInterrupted = false;
        let reachedEnd = false;

        for (
          let page = 0;
          page < maxPagesPerNamespace && nsAttempted < nsBudget && remainingBudget > 0 && !gcLeaseLost;
          page += 1
        ) {
          // Heartbeat/fence before the (potentially slow) page RPC.
          if (!(await ensureGcLease())) break;

          const res = await input.store.listAuxiliaryStates({
            prefix: ns.prefix,
            ...(pageAfter !== undefined ? { afterStateKey: pageAfter } : {}),
            limit: pageLimit,
          });
          // The list RPC may have blocked past the lease TTL; re-check before
          // touching the returned page so a stale owner never processes work.
          if (!(await ensureGcLease())) break;

          const checkNow = await resolveAuthoritativeNow();
          if (!(await ensureGcLease())) break;

          for (const rec of res.records) {
            if (!rec.stateKey.startsWith(ns.prefix)) continue;
            if (rec.stateKey === DURABLE_AUXILIARY_GC_LEASE_KEY) continue;
            stats.scanned += 1;
            totalScanned += 1;

            if (checkNow === undefined || !ns.isExpired(rec, checkNow, ns)) {
              stats.skippedLive += 1;
              totalSkippedLive += 1;
              lastHandledKey = rec.stateKey;
              continue;
            }
            if (nsAttempted >= nsBudget || remainingBudget <= 0) {
              // This record is NOT handled; the high-water cursor stays at the
              // last handled key so the next pass resumes before this record.
              budgetInterrupted = true;
              break;
            }

            nsAttempted += 1;
            remainingBudget -= 1;

            const keyLeaseLocalSample = now();
            const keyLease = await input.store.acquireSessionLease({
              sessionKey: rec.stateKey,
              ownerId,
              leaseDurationMs: keyLeaseDurationMs,
            });
            if (keyLease.kind !== 'acquired') {
              stats.skippedOccupied += 1;
              totalSkippedOccupied += 1;
              lastHandledKey = rec.stateKey;
              continue;
            }
            let activeKeyLease: SessionLease = keyLease.lease;
            let keyLeaseLocalAnchor = isNonNegativeFinite(keyLeaseLocalSample) ? keyLeaseLocalSample : Number.NaN;
            const halfKeyLeaseMs = Math.max(1, Math.floor(keyLeaseDurationMs / 2));

            const ensureKeyLease = async (): Promise<boolean> => {
              const localNow = now();
              const localClockValid = isNonNegativeFinite(localNow) && isNonNegativeFinite(keyLeaseLocalAnchor);
              const needsRenew =
                !localClockValid
                || localNow < keyLeaseLocalAnchor
                || localNow - keyLeaseLocalAnchor >= halfKeyLeaseMs
                || localNow >= activeKeyLease.leaseUntil - halfKeyLeaseMs;
              if (!needsRenew) return true;
              const renewStartedAt = localNow;
              try {
                const renewal = await input.store.renewSessionLease({
                  lease: activeKeyLease,
                  leaseDurationMs: keyLeaseDurationMs,
                });
                if (renewal.kind !== 'applied') return false;
                activeKeyLease = renewal.lease;
                keyLeaseLocalAnchor = isNonNegativeFinite(renewStartedAt) ? renewStartedAt : Number.NaN;
                return true;
              } catch (renewError) {
                input.onWarn?.(`gc key lease renewal failed for ${rec.stateKey}: ${renewError instanceof Error ? renewError.message : String(renewError)}`);
                return false;
              }
            };

            try {
              if (!(await ensureGcLease())) break;
              const latest = await input.store.readAuxiliaryState(rec.stateKey);
              // A slow key read may span a lease handoff. Do not continue to a
              // later key even when this key has already disappeared.
              if (!(await ensureGcLease())) break;
              if (!latest) {
                lastHandledKey = rec.stateKey;
                continue;
              }
              if (!(await ensureKeyLease())) {
                stats.skippedConflict += 1;
                totalSkippedConflict += 1;
                lastHandledKey = rec.stateKey;
                continue;
              }
              const recheckNow = await resolveAuthoritativeNow();
              if (!(await ensureGcLease())) break;
              if (recheckNow === undefined || latest.revision !== rec.revision || !ns.isExpired(latest, recheckNow, ns)) {
                stats.skippedConflict += 1;
                totalSkippedConflict += 1;
                lastHandledKey = rec.stateKey;
                continue;
              }
              if (ns.verifyDeletable) {
                let verdict: 'allow' | 'retain_live' | 'retain_unknown';
                try {
                  verdict = await ns.verifyDeletable({ store: input.store, record: latest, now: recheckNow });
                } catch (verifyError) {
                  input.onWarn?.(`gc verifyDeletable failed for ${latest.stateKey}: ${verifyError instanceof Error ? verifyError.message : String(verifyError)}`);
                  verdict = 'retain_unknown';
                }
                if (!(await ensureGcLease())) break;
                if (verdict !== 'allow') {
                  if (verdict === 'retain_live') {
                    stats.skippedLive += 1;
                    totalSkippedLive += 1;
                  } else {
                    stats.skippedConflict += 1;
                    totalSkippedConflict += 1;
                  }
                  lastHandledKey = rec.stateKey;
                  continue;
                }
                if (!(await ensureKeyLease())) {
                  stats.skippedConflict += 1;
                  totalSkippedConflict += 1;
                  lastHandledKey = rec.stateKey;
                  continue;
                }
              }
              if (ns.beforeDelete) {
                try {
                  await ns.beforeDelete({ store: input.store, record: latest, ownerId });
                } catch (hookError) {
                  // Safety pre-delete step failed (e.g. seen-ledger write): keep
                  // the row and retry on a later sweep rather than deleting the
                  // only evidence.
                  input.onWarn?.(`gc beforeDelete hook failed for ${latest.stateKey}: ${hookError instanceof Error ? hookError.message : String(hookError)}`);
                  stats.skippedConflict += 1;
                  totalSkippedConflict += 1;
                  lastHandledKey = rec.stateKey;
                  continue;
                }
                if (!(await ensureGcLease())) break;
                if (!(await ensureKeyLease())) {
                  stats.skippedConflict += 1;
                  totalSkippedConflict += 1;
                  lastHandledKey = rec.stateKey;
                  continue;
                }
              }
              let delRes: { kind: string };
              try {
                delRes = await deleteAuxiliaryState.call(input.store, {
                  lease: activeKeyLease,
                  expectedRevision: latest.revision,
                });
              } catch (deleteError) {
                input.onWarn?.(`gc deleteAuxiliaryState failed for ${latest.stateKey}: ${deleteError instanceof Error ? deleteError.message : String(deleteError)}`);
                stats.skippedConflict += 1;
                totalSkippedConflict += 1;
                lastHandledKey = rec.stateKey;
                continue;
              }
              if (delRes.kind === 'deleted') {
                stats.deleted += 1;
                totalDeleted += 1;
              } else if (delRes.kind === 'conflict' || delRes.kind === 'stale_lease' || delRes.kind === 'fenced') {
                stats.skippedConflict += 1;
                totalSkippedConflict += 1;
              }
              lastHandledKey = rec.stateKey;
            } finally {
              await input.store.releaseSessionLease(activeKeyLease).catch(() => undefined);
            }
          }

          if (gcLeaseLost || budgetInterrupted) break;

          if (
            !res.nextStateKey
            || !isValidCursorStateKey(res.nextStateKey)
            || !res.nextStateKey.startsWith(ns.prefix)
            || (pageAfter !== undefined && res.nextStateKey <= pageAfter)
          ) {
            reachedEnd = true;
            break;
          }
          pageAfter = res.nextStateKey;
        }

        // Never checkpoint after losing the cluster lease. Otherwise persist
        // the high-water mark, with a guaranteed periodic wrap so transient
        // failures behind the cursor are retried even under a continually
        // appended tail. When exiting cleanly at maxPagesPerNamespace (not
        // budgetInterrupted), keep the lexicographically greater of pageAfter
        // and lastHandledKey so an empty/filtered page cannot regress progress.
        if (!gcLeaseLost) {
          let exitCursor: string | null;
          let nonWrapPasses: number;
          if (reachedEnd) {
            exitCursor = null;
            nonWrapPasses = 0;
          } else {
            nonWrapPasses = nonWrapPassesAtStart + 1;
            if (budgetInterrupted) {
              exitCursor = lastHandledKey ?? pageAfter ?? null;
            } else if (pageAfter !== undefined && lastHandledKey !== undefined) {
              exitCursor = pageAfter >= lastHandledKey ? pageAfter : lastHandledKey;
            } else {
              exitCursor = pageAfter ?? lastHandledKey ?? null;
            }
            if (nonWrapPasses >= DURABLE_AUXILIARY_GC_MAX_ADVANCING_PASSES) {
              exitCursor = null;
              nonWrapPasses = 0;
            }
          }
          const exhaustedMidCycle = remainingBudget <= 0 && offset + 1 < namespaces.length;
          const nextNamespaceIndex = offset + 1 === namespaces.length
            ? 0
            : exhaustedMidCycle
              ? (nsIdx + 1) % namespaces.length
              : persistedNextNamespaceIndex;
          await checkpointCursor(ns.name, { afterStateKey: exitCursor, nonWrapPasses }, nextNamespaceIndex);
        }
      }

      if (!gcLeaseLost && visitedNamespaces === namespaces.length && persistedNextNamespaceIndex !== 0) {
        await checkpointCursor(undefined, undefined, 0);
      }

      return {
        supported: true,
        ...(gcLeaseLost ? { skippedReason: 'lease_lost' as const } : {}),
        scanned: totalScanned,
        deleted: totalDeleted,
        skippedLive: totalSkippedLive,
        skippedConflict: totalSkippedConflict,
        skippedOccupied: totalSkippedOccupied,
        byNamespace,
      };
    } finally {
      // Release is owner+epoch scoped in the store; if the lease was lost and
      // another owner took over, this is a no-op rather than releasing theirs.
      await input.store.releaseSessionLease(activeGcLease).catch(() => undefined);
    }
  }

  return { sweepOnce };
}

export interface DurableAuxiliaryGcRuntime {
  runNow(): Promise<DurableAuxiliaryGcSweepResult>;
  /** Stops timers and bounded-waits for an in-flight sweep to settle. */
  stop(): Promise<void>;
}

/**
 * Periodic background runner for unified auxiliary retention GC.
 * Serializes overlapping ticks and stops cleanly during graceful shutdown.
 */
export function startDurableAuxiliaryGcRuntime(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  namespaces?: readonly DurableAuxiliaryGcNamespacePolicy[];
  intervalMs?: number;
  initialDelayMs?: number;
  now?: () => number;
  onWarn?: (message: string) => void;
  stopDrainMs?: number;
}): DurableAuxiliaryGcRuntime {
  const intervalMs = Math.max(
    1_000,
    assertPositiveFiniteMs(
      input.intervalMs ?? DURABLE_AUXILIARY_GC_INTERVAL_DEFAULT_MS,
      'intervalMs',
    ),
  );
  const initialDelayMs = assertNonNegativeFiniteMs(
    input.initialDelayMs ?? DURABLE_AUXILIARY_GC_INITIAL_DELAY_DEFAULT_MS,
    'initialDelayMs',
  );
  const stopDrainMs = assertNonNegativeFiniteMs(
    input.stopDrainMs ?? DURABLE_AUXILIARY_GC_STOP_DRAIN_MS,
    'stopDrainMs',
  );
  const gc = createDurableAuxiliaryGc({
    store: input.store,
    ownerId: input.ownerId,
    ...(input.namespaces ? { namespaces: input.namespaces } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.onWarn ? { onWarn: input.onWarn } : {}),
  });

  let stopped = false;
  let inFlight: Promise<DurableAuxiliaryGcSweepResult> | undefined;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let periodicTimer: ReturnType<typeof setInterval> | undefined;

  const runNow = (): Promise<DurableAuxiliaryGcSweepResult> => {
    if (stopped) {
      return Promise.resolve(unsupportedResult());
    }
    if (inFlight) return inFlight;
    const work = gc.sweepOnce().catch(error => {
      input.onWarn?.(`auxiliary GC sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      return emptySweepResult();
    }).finally(() => {
      if (inFlight === work) inFlight = undefined;
    });
    inFlight = work;
    return work;
  };

  initialTimer = setTimeout(() => {
    initialTimer = undefined;
    if (stopped) return;
    void runNow();
    periodicTimer = setInterval(() => {
      if (!stopped) void runNow();
    }, intervalMs);
    periodicTimer.unref?.();
  }, initialDelayMs);
  initialTimer.unref?.();

  return {
    runNow,
    async stop(): Promise<void> {
      stopped = true;
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = undefined;
      }
      if (periodicTimer) {
        clearInterval(periodicTimer);
        periodicTimer = undefined;
      }
      if (!inFlight) return;
      // Bounded drain: let a sweep already in progress finish (its own error
      // handling never rejects), but do not block shutdown indefinitely.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        inFlight.then(() => undefined, () => undefined),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, stopDrainMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    },
  };
}
