import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  API_TOKEN_ID_PATTERN,
  API_TOKEN_MAX_ACTIVE_RECORDS,
  API_TOKEN_MAX_TTL_MS,
  API_TOKEN_PREFIX,
  API_TOKEN_RETENTION_MS,
  parseApiTokenScopes,
  parseApiTokenTtlMs,
  parseTokenIdFromBearer,
  readLocalApiTokenRecords,
  sanitizeApiTokenName,
  hashApiTokenSecret,
  toApiTokenPublicRecord,
  type ApiTokenBackend,
  type ApiTokenPublicRecord,
  type ApiTokenScope,
  type StoredApiTokenRecord,
  type VerifyApiTokenResult,
} from '../dashboard/api-tokens.js';
import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationStore,
  DurableJson,
  SessionLease,
} from './durable-coordination.js';

export const DURABLE_API_TOKEN_VERSION = 1 as const;
export const DURABLE_API_TOKEN_TYPE = 'botmux.api-token' as const;
export const DURABLE_API_TOKEN_PREFIX = 'auxiliary::api-token::id::' as const;
/** Outside `DURABLE_API_TOKEN_PREFIX` so token listing and retention GC never see it. */
export const DURABLE_API_TOKEN_CREATE_GATE_KEY = 'auxiliary::api-token::create-gate' as const;
/**
 * Permanent migration/seen ledger prefix. It is deliberately separate from the
 * token prefix (`...::id::`) that create/list fully scan and that retention GC
 * deletes from: entries here record that a local token id was imported (and are
 * also materialized by GC before deleting an api-token row), so a later
 * migration can never re-import a frozen local record after the durable token
 * row was revoked+GC'd or corrupt-GC'd. No GC policy is registered for this
 * prefix; entries are tiny id records and bounded by token churn.
 */
export const DURABLE_API_TOKEN_SEEN_PREFIX = 'auxiliary::api-token::seen::id::' as const;

export const DURABLE_API_TOKEN_LEASE_DEFAULT_MS = 10_000;
export const DURABLE_API_TOKEN_POLL_DEFAULT_MS = 5_000;
export const DURABLE_API_TOKEN_PAGE_LIMIT_DEFAULT = 256;
// Safety ceiling for the create-cap/list full scans (256 * 1024 = 262k rows).
// The permanent migration ledger lives in a separate prefix and is never
// scanned here; ordinary token rows are bounded by the active cap and retention.
export const DURABLE_API_TOKEN_MAX_PAGES_DEFAULT = 1_024;

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const MAX_MIRROR_ENTRIES = 1_000;
/** Bounded retained fences; pending in-flight fences are pinned above this cap. */
const MAX_TERMINAL_FENCES = 4_096;
const MAX_LEASE_ATTEMPTS = 3;
const LEASE_RETRY_DELAY_MS = 50;
const MAX_REVOKE_CAS_ATTEMPTS = 3;

export type DurableApiTokenErrorCode = 'validation' | 'limit_reached' | 'store_unavailable';

export class DurableApiTokenStoreError extends Error {
  readonly code: DurableApiTokenErrorCode;

  constructor(code: DurableApiTokenErrorCode, message: string) {
    super(message);
    this.name = 'DurableApiTokenStoreError';
    this.code = code;
  }
}

export interface DurableApiTokenRecord {
  version: typeof DURABLE_API_TOKEN_VERSION;
  type: typeof DURABLE_API_TOKEN_TYPE;
  id: string;
  name: string;
  tokenHash: string;
  tokenHint: string;
  scopes: ApiTokenScope[];
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  sourceReplicaId?: string;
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

function deriveOwnerId(baseOwnerId: string, suffix: string): string {
  const maxBaseLen = Math.max(1, 256 - suffix.length);
  const prefix = baseOwnerId.length <= maxBaseLen ? baseOwnerId : baseOwnerId.slice(0, maxBaseLen);
  return `${prefix}${suffix}`;
}

function safeNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function positiveSafeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeSafeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
  return value;
}

export function durableApiTokenKey(tokenId: string): string {
  const id = String(tokenId ?? '').trim();
  if (!API_TOKEN_ID_PATTERN.test(id)) {
    throw new DurableApiTokenStoreError('validation', 'invalid token id');
  }
  return `${DURABLE_API_TOKEN_PREFIX}${id}`;
}

export function parseDurableApiTokenRecord(
  value: unknown,
  expectedId?: string,
): DurableApiTokenRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('durable api token record must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_API_TOKEN_VERSION || raw.type !== DURABLE_API_TOKEN_TYPE) {
    throw new Error('durable api token record has an incompatible envelope');
  }
  if (typeof raw.id !== 'string' || !API_TOKEN_ID_PATTERN.test(raw.id)) {
    throw new Error('durable api token id is invalid');
  }
  if (expectedId !== undefined && raw.id !== expectedId) {
    throw new Error('durable api token id mismatch');
  }
  if (
    typeof raw.name !== 'string'
    || !raw.name.trim()
    || raw.name.length > 64
    || /[\x00-\x1f\x7f]/.test(raw.name)
  ) {
    throw new Error('durable api token name is invalid');
  }
  if (typeof raw.tokenHash !== 'string' || !SHA256_HEX_RE.test(raw.tokenHash)) {
    throw new Error('durable api token tokenHash is invalid');
  }
  if (
    typeof raw.tokenHint !== 'string'
    || !raw.tokenHint
    || raw.tokenHint.length > 16
    || /[\x00-\x1f\x7f]/.test(raw.tokenHint)
  ) {
    throw new Error('durable api token tokenHint is invalid');
  }
  if (
    !Array.isArray(raw.scopes)
    || raw.scopes.length === 0
    || !raw.scopes.every(s => typeof s === 'string' && s.length > 0 && s.trim() === s)
  ) {
    throw new Error('durable api token scopes are invalid');
  }
  const scopes = parseApiTokenScopes(raw.scopes);
  const createdAt = safeNonNegativeInt(raw.createdAt);
  if (createdAt === undefined) {
    throw new Error('durable api token createdAt is invalid');
  }
  let expiresAt: number | null;
  if (raw.expiresAt === null) {
    expiresAt = null;
  } else {
    const parsedExpires = safeNonNegativeInt(raw.expiresAt);
    if (
      parsedExpires === undefined
      || parsedExpires <= createdAt
      || parsedExpires - createdAt > API_TOKEN_MAX_TTL_MS
    ) {
      throw new Error('durable api token expiresAt is invalid');
    }
    expiresAt = parsedExpires;
  }
  let revokedAt: number | null;
  if (raw.revokedAt === null) {
    revokedAt = null;
  } else {
    const parsedRevoked = safeNonNegativeInt(raw.revokedAt);
    if (parsedRevoked === undefined) {
      throw new Error('durable api token revokedAt is invalid');
    }
    revokedAt = parsedRevoked;
  }
  const sourceReplicaId = optionalReplicaId(raw.sourceReplicaId);

  return {
    version: DURABLE_API_TOKEN_VERSION,
    type: DURABLE_API_TOKEN_TYPE,
    id: raw.id,
    name: raw.name,
    tokenHash: raw.tokenHash,
    tokenHint: raw.tokenHint,
    scopes,
    createdAt,
    expiresAt,
    revokedAt,
    ...(sourceReplicaId ? { sourceReplicaId } : {}),
  };
}

function isActiveRecord(rec: DurableApiTokenRecord, now: number): boolean {
  return rec.revokedAt === null && (rec.expiresAt === null || rec.expiresAt > now);
}

function isBeyondRetention(rec: DurableApiTokenRecord, now: number, retentionMs: number): boolean {
  if (rec.revokedAt !== null && rec.revokedAt + retentionMs < now) return true;
  if (rec.expiresAt !== null && rec.expiresAt + retentionMs < now) return true;
  return false;
}

export interface DurableApiTokenStore extends ApiTokenBackend {
  /** Synchronous fail-closed check against the local liveness mirror for active connections. */
  isCachedTokenLive(tokenId: string): boolean;
  /** Immediately mark a token revoked in the local liveness mirror (e.g. via peer revocation event). */
  markRevokedLocally(tokenId: string, revision?: number): void;
  /** Re-verify active token IDs against the durable store and invoke `onInactive` on revoked/expired tokens. */
  pollActiveTokens(
    tokenIds: readonly string[],
    onInactive: (tokenId: string) => void,
  ): Promise<{ checked: number; revoked: number; errors: number }>;
  /** Start background polling for active API token connections. */
  startPolling(options: {
    listActiveTokenIds: () => readonly string[];
    onInactive: (tokenId: string) => void;
    intervalMs?: number;
  }): void;
  /** Trigger an immediate single-flight poll of active connections. */
  pollNow(): Promise<{ checked: number; revoked: number; errors: number }>;
  /** Stop background polling. */
  stop(): void;
}

export interface CreateDurableApiTokenStoreInput {
  store: DurableCoordinationStore;
  ownerId: string;
  sourceReplicaId?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  leaseDurationMs?: number;
  maxActiveRecords?: number;
  retentionMs?: number;
  pageLimit?: number;
  maxPages?: number;
  onWarn?: (message: string) => void;
}

interface LiveMirrorEntry {
  expiresAt: number | null;
  /** Sticky terminal flag: once a token is observed revoked/expired it never goes back to live. */
  revoked: boolean;
  /** Durable auxiliary row revision the state was observed at (monotonic high-water mark). */
  revision: number;
  seenAt: number;
}

interface KeyLeaseState {
  renewalLost: boolean;
  confirmLease: () => Promise<boolean>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function createDurableApiTokenStore(input: CreateDurableApiTokenStoreInput): DurableApiTokenStore {
  const ownerId = boundedOwnerId(input.ownerId);
  const sourceReplicaId = optionalReplicaId(input.sourceReplicaId);
  const nowFn = input.now ?? Date.now;
  const now = (): number => Math.floor(nowFn());
  const sleep = input.sleep ?? defaultSleep;
  const leaseDurationMs = positiveSafeInt(
    input.leaseDurationMs ?? DURABLE_API_TOKEN_LEASE_DEFAULT_MS,
    'leaseDurationMs',
  );
  const maxActiveRecords = positiveSafeInt(
    input.maxActiveRecords ?? API_TOKEN_MAX_ACTIVE_RECORDS,
    'maxActiveRecords',
  );
  const retentionMs = nonNegativeSafeInt(
    input.retentionMs ?? API_TOKEN_RETENTION_MS,
    'retentionMs',
  );
  const pageLimit = positiveSafeInt(
    input.pageLimit ?? DURABLE_API_TOKEN_PAGE_LIMIT_DEFAULT,
    'pageLimit',
  );
  const maxPages = positiveSafeInt(
    input.maxPages ?? DURABLE_API_TOKEN_MAX_PAGES_DEFAULT,
    'maxPages',
  );

  const liveMirror = new Map<string, LiveMirrorEntry>();
  // Pending terminal fences are pinned in their own set and never evicted by
  // unrelated unknown-id traffic. Confirmed terminal observations (revoked,
  // expired, corrupt, or explicit local revocation) are ALWAYS retained in the
  // bounded LRU `terminalFences` (and also pinned in `pendingTerminalFences`
  // while reads are in flight). Missing-row (`!current`) observations for
  // unknown ids only stay pinned in `pendingTerminalFences` until the last
  // in-flight read completes, keeping unauthenticated floods from evicting
  // confirmed fences or live entries.
  const terminalFences = new Map<string, number>();
  const pendingTerminalFences = new Set<string>();
  const pendingReads = new Map<string, number>();
  let fenceSeq = 0;
  function hasTerminalFence(tokenId: string): boolean {
    return pendingTerminalFences.has(tokenId) || terminalFences.has(tokenId);
  }
  function retainTerminalFence(tokenId: string): void {
    if (!API_TOKEN_ID_PATTERN.test(tokenId)) return;
    fenceSeq += 1;
    // Delete before set so repeated observations refresh LRU recency.
    terminalFences.delete(tokenId);
    terminalFences.set(tokenId, fenceSeq);
    if (terminalFences.size > MAX_TERMINAL_FENCES) {
      const oldest = terminalFences.keys().next().value;
      if (oldest !== undefined) terminalFences.delete(oldest);
    }
  }
  function recordConfirmedTerminalFence(tokenId: string): void {
    if (!API_TOKEN_ID_PATTERN.test(tokenId)) return;
    retainTerminalFence(tokenId);
    if (pendingReads.has(tokenId)) {
      pendingTerminalFences.add(tokenId);
    }
  }
  function beginRead(tokenId: string): void {
    pendingReads.set(tokenId, (pendingReads.get(tokenId) ?? 0) + 1);
  }
  function finishRead(tokenId: string): void {
    const pending = (pendingReads.get(tokenId) ?? 1) - 1;
    if (pending > 0) {
      pendingReads.set(tokenId, pending);
      return;
    }
    pendingReads.delete(tokenId);
    const wasPending = pendingTerminalFences.delete(tokenId);
    // Unknown/negative-only ids retain nothing. Known live entries refresh
    // their retained fence in the bounded LRU.
    if (wasPending && liveMirror.has(tokenId)) retainTerminalFence(tokenId);
  }
  function isLocallyTerminated(tokenId: string): boolean {
    if (hasTerminalFence(tokenId)) return true;
    const entry = liveMirror.get(tokenId);
    if (!entry) return false;
    if (entry.revoked) return true;
    if (entry.expiresAt !== null && entry.expiresAt <= now()) {
      entry.revoked = true;
      entry.expiresAt = null;
      recordConfirmedTerminalFence(tokenId);
      return true;
    }
    return false;
  }
  // Same-process create serialization. The coordination lease is re-entrant for an
  // unexpired lease owned by the SAME ownerId (the SQLite reference returns the same
  // epoch), and every Dashboard request shares one ownerId, so concurrent create()
  // calls in this process could otherwise both pass the active-count scan. Chaining
  // the critical section per store instance makes the count-check-and-write serial;
  // different replicas/processes use distinct ownerIds and stay mutually excluded by
  // the lease.
  let createChain: Promise<unknown> = Promise.resolve();
  function enqueueCreate<T>(task: () => Promise<T>): Promise<T> {
    const run = createChain.then(task, task);
    createChain = run.catch(() => undefined);
    return run;
  }
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let pollConfig: {
    listActiveTokenIds: () => readonly string[];
    onInactive: (tokenId: string) => void;
  } | undefined;
  let inFlightPoll: Promise<{ checked: number; revoked: number; errors: number }> | undefined;
  let stopped = false;

  /**
   * Apply a mirror observation with a monotonic revision fence. All three read paths
   * (verify/isLive/poll) await the store before writing; an older snapshot resolving
   * after a newer revoked observation must not downgrade the mirror, otherwise a
   * long-lived SSE connection could pass its per-frame liveness check after revoke.
   * Revocation is monotonic per token id (records only move active -> revoked and
   * ids are random), so the sticky revoked bit plus the row-revision high-water mark
   * is sufficient.
   */
  function applyMirrorObservation(
    tokenId: string,
    observation: { revision: number; revoked: boolean; expiresAt: number | null },
  ): void {
    const ts = now();
    const existing = liveMirror.get(tokenId);
    if (existing) {
      if (observation.revision < existing.revision) return; // stale snapshot: ignore
      const revoked = existing.revoked || observation.revoked;
      existing.revoked = revoked;
      existing.expiresAt = revoked ? null : observation.expiresAt;
      existing.revision = Math.max(existing.revision, observation.revision);
      existing.seenAt = ts;
      // Refresh LRU insertion order for the touched key.
      liveMirror.delete(tokenId);
      liveMirror.set(tokenId, existing);
      return;
    }
    if (liveMirror.size >= MAX_MIRROR_ENTRIES) {
      const oldest = liveMirror.keys().next().value;
      if (oldest !== undefined) liveMirror.delete(oldest);
    }
    liveMirror.set(tokenId, {
      expiresAt: observation.revoked ? null : observation.expiresAt,
      revoked: observation.revoked,
      revision: observation.revision,
      seenAt: ts,
    });
  }

  function markMissingObserved(tokenId: string): void {
    if (!API_TOKEN_ID_PATTERN.test(tokenId)) return;
    const existing = liveMirror.get(tokenId);
    if (existing) {
      recordConfirmedTerminalFence(tokenId);
      applyMirrorObservation(tokenId, {
        revision: existing.revision,
        revoked: true,
        expiresAt: null,
      });
      return;
    }
    // Unknown negative ids must not allocate live-mirror or retained-fence LRU
    // entries; pin only while a read for this id is actively in flight.
    if (pendingReads.has(tokenId)) {
      pendingTerminalFences.add(tokenId);
    }
  }

  function markRevokedLocally(tokenId: string, revision?: number): void {
    if (!API_TOKEN_ID_PATTERN.test(tokenId)) return;
    // Confirmed local revocation / peer teardown / expired / corrupt verdict:
    // always retain a bounded terminal fence (even if not cached or evicted
    // from liveMirror) without allocating a liveMirror slot for unknown ids.
    recordConfirmedTerminalFence(tokenId);
    const existing = liveMirror.get(tokenId);
    if (!existing) return;
    const nextRevision = revision !== undefined
      ? Math.max(existing.revision, revision)
      : existing.revision;
    applyMirrorObservation(tokenId, {
      revision: nextRevision,
      revoked: true,
      expiresAt: null,
    });
  }

  async function withKeyLease<T>(
    stateKey: string,
    fn: (lease: SessionLease, leaseState: KeyLeaseState) => Promise<T>,
    options: { renew?: boolean } = {},
  ): Promise<T> {
    let lastOccupiedOwner = '';
    for (let attempt = 0; attempt < MAX_LEASE_ATTEMPTS; attempt += 1) {
      let acquired;
      try {
        acquired = await input.store.acquireSessionLease({
          sessionKey: stateKey,
          ownerId,
          leaseDurationMs,
        });
      } catch (error) {
        throw new DurableApiTokenStoreError(
          'store_unavailable',
          `failed to acquire durable api token lease: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (acquired.kind === 'acquired') {
        // Keep long critical sections (e.g. the create-gate scan over many pages
        // on a slow provider) from expiring while the work is in flight; otherwise
        // another replica could acquire the gate and bypass the active cap.
        let currentLease: SessionLease = acquired.lease;
        let renewTimer: ReturnType<typeof setInterval> | undefined;
        let renewInFlight: Promise<boolean> | undefined;
        let released = false;

        const leaseState: KeyLeaseState = {
          renewalLost: false,
          confirmLease: async () => {
            if (released || leaseState.renewalLost) return false;
            if (renewInFlight) {
              const inFlightOk = await renewInFlight;
              if (!inFlightOk || released || leaseState.renewalLost) return false;
            }
            return runRenew();
          },
        };

        const runRenew = (): Promise<boolean> => {
          if (released || leaseState.renewalLost) {
            return Promise.resolve(false);
          }
          if (renewInFlight) {
            return renewInFlight;
          }
          const leaseToRenew = currentLease;
          const p = input.store.renewSessionLease({
            lease: leaseToRenew,
            leaseDurationMs,
          }).then(result => {
            if (released) return false;
            if (result.kind === 'applied') {
              currentLease = result.lease;
              return true;
            }
            leaseState.renewalLost = true;
            input.onWarn?.(`durable api token lease renewal lost for ${stateKey}`);
            return false;
          }).catch(error => {
            if (released) return false;
            leaseState.renewalLost = true;
            input.onWarn?.(
              `durable api token lease renewal failed for ${stateKey}: ${error instanceof Error ? error.message : String(error)}`,
            );
            return false;
          }).finally(() => {
            if (renewInFlight === p) {
              renewInFlight = undefined;
            }
          });
          renewInFlight = p;
          return p;
        };

        if (options.renew) {
          const renewIntervalMs = Math.max(
            50,
            Math.min(Math.floor(leaseDurationMs / 3), Math.max(50, leaseDurationMs - 50)),
          );
          renewTimer = setInterval(() => {
            void runRenew();
          }, renewIntervalMs);
          renewTimer.unref?.();
        }
        try {
          return await fn(currentLease, leaseState);
        } finally {
          released = true;
          if (renewTimer) clearInterval(renewTimer);
          await input.store.releaseSessionLease(currentLease).catch(() => undefined);
        }
      }
      lastOccupiedOwner = acquired.ownerId;
      if (attempt + 1 < MAX_LEASE_ATTEMPTS) {
        await sleep(LEASE_RETRY_DELAY_MS * (attempt + 1));
      }
    }
    throw new DurableApiTokenStoreError(
      'store_unavailable',
      `durable api token lease occupied by ${lastOccupiedOwner || 'another replica'}`,
    );
  }

  async function scanTokenRecords(options: { failOnTruncated: boolean }): Promise<DurableApiTokenRecord[]> {
    if (typeof input.store.listAuxiliaryStates !== 'function') {
      throw new DurableApiTokenStoreError(
        'store_unavailable',
        'durable coordination store does not support listAuxiliaryStates',
      );
    }
    const parsed: DurableApiTokenRecord[] = [];
    let afterStateKey: string | undefined;
    let truncated = false;

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      let page: { records: DurableAuxiliaryStateRecord[]; nextStateKey?: string };
      try {
        page = await input.store.listAuxiliaryStates({
          prefix: DURABLE_API_TOKEN_PREFIX,
          ...(afterStateKey !== undefined ? { afterStateKey } : {}),
          limit: pageLimit,
        });
      } catch (error) {
        throw new DurableApiTokenStoreError(
          'store_unavailable',
          `failed to list durable api tokens: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      for (const row of page.records) {
        if (!row.stateKey.startsWith(DURABLE_API_TOKEN_PREFIX)) continue;
        const expectedId = row.stateKey.slice(DURABLE_API_TOKEN_PREFIX.length);
        try {
          parsed.push(parseDurableApiTokenRecord(row.value, expectedId));
        } catch (error) {
          input.onWarn?.(`skipping corrupt durable api token "${row.stateKey}": ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const next = page.nextStateKey;
      if (!next) {
        truncated = false;
        break;
      }
      if (afterStateKey !== undefined && next <= afterStateKey) {
        input.onWarn?.(`durable api token pagination cursor stalled at "${next}"`);
        truncated = true;
        break;
      }
      afterStateKey = next;
      if (pageIndex + 1 === maxPages) {
        truncated = true;
      }
    }

    if (truncated && options.failOnTruncated) {
      throw new DurableApiTokenStoreError(
        'store_unavailable',
        'durable api token scan reached pagination ceiling; refusing to bypass active token limit',
      );
    }
    return parsed;
  }

  function create(opts: {
    name: string;
    scopes?: unknown;
    ttl?: unknown;
  }): Promise<{ token: string; record: ApiTokenPublicRecord }> {
    // Serialize the count-scan + gate-write critical section within this process so
    // same-owner lease reentrancy cannot let concurrent requests bypass the cap.
    return enqueueCreate(() => createSerialized(opts));
  }

  async function createSerialized(opts: {
    name: string;
    scopes?: unknown;
    ttl?: unknown;
  }): Promise<{ token: string; record: ApiTokenPublicRecord }> {
    let name: string;
    let scopes: ApiTokenScope[];
    let ttlMs: number | null;
    try {
      name = sanitizeApiTokenName(opts.name);
      scopes = parseApiTokenScopes(opts.scopes);
      ttlMs = parseApiTokenTtlMs(opts.ttl);
    } catch (error) {
      throw new DurableApiTokenStoreError(
        'validation',
        error instanceof Error ? error.message : String(error),
      );
    }

    return withKeyLease(DURABLE_API_TOKEN_CREATE_GATE_KEY, async (_gateLease, gateState) => {
      const ts = now();
      const existing = await scanTokenRecords({ failOnTruncated: true });
      const activeCount = existing.filter(rec => isActiveRecord(rec, ts)).length;
      if (activeCount >= maxActiveRecords) {
        throw new DurableApiTokenStoreError(
          'limit_reached',
          `Active API token limit reached (${maxActiveRecords}); revoke an active token first`,
        );
      }

      const expiresAt = ttlMs === null ? null : ts + ttlMs;
      for (let idAttempt = 0; idAttempt < 2; idAttempt += 1) {
        // Actively confirm the create-gate lease is still held by this owner
        // right before acquiring the per-key lease and committing the token;
        // otherwise a slow scan or stalled renewal could let another replica
        // take over the gate and breach maxActiveRecords.
        if (gateState.renewalLost || !(await gateState.confirmLease())) {
          throw new DurableApiTokenStoreError(
            'store_unavailable',
            'create gate lease renewal was lost; aborting before token write',
          );
        }
        const id = `tok_${randomBytes(8).toString('hex')}`;
        const secret = randomBytes(32).toString('base64url');
        const token = `${API_TOKEN_PREFIX}${id}_${secret}`;
        const record: DurableApiTokenRecord = parseDurableApiTokenRecord({
          version: DURABLE_API_TOKEN_VERSION,
          type: DURABLE_API_TOKEN_TYPE,
          id,
          name,
          tokenHash: hashApiTokenSecret(token),
          tokenHint: secret.slice(-6),
          scopes,
          createdAt: ts,
          expiresAt,
          revokedAt: null,
          ...(sourceReplicaId ? { sourceReplicaId } : {}),
        }, id);

        const stateKey = durableApiTokenKey(id);
        const written = await withKeyLease(stateKey, async keyLease => {
          try {
            return await input.store.writeAuxiliaryState({
              lease: keyLease,
              expectedRevision: null,
              value: record as unknown as DurableJson,
            });
          } catch (error) {
            throw new DurableApiTokenStoreError(
              'store_unavailable',
              `failed to persist durable api token: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        });

        if (written.kind === 'written') {
          applyMirrorObservation(id, { revision: written.record.revision, revoked: false, expiresAt });
          return { token, record: toApiTokenPublicRecord(record, ts) };
        }
        if (written.kind === 'conflict' && idAttempt === 0) {
          continue;
        }
        throw new DurableApiTokenStoreError(
          'store_unavailable',
          `durable api token write rejected (${written.kind})`,
        );
      }
      throw new DurableApiTokenStoreError('store_unavailable', 'failed to allocate unique api token id');
    }, { renew: true });
  }

  async function list(): Promise<ApiTokenPublicRecord[]> {
    const ts = now();
    // A truncated scan must not present a partial management list as complete:
    // surface store_unavailable (HTTP 503) so the UI/CLI can retry instead of
    // silently omitting credentials.
    const records = await scanTokenRecords({ failOnTruncated: true });
    return records
      .filter(rec => !isBeyondRetention(rec, ts, retentionMs))
      .map(rec => toApiTokenPublicRecord(rec, ts))
      .sort((a, b) => (b.createdAt - a.createdAt) || a.id.localeCompare(b.id));
  }

  async function revoke(
    rawId: string,
  ): Promise<{ found: boolean; revoked: boolean; alreadyRevoked: boolean; id: string }> {
    const id = String(rawId ?? '').trim();
    const stateKey = durableApiTokenKey(id);

    for (let attempt = 0; attempt < MAX_REVOKE_CAS_ATTEMPTS; attempt += 1) {
      const outcome = await withKeyLease<
        | { kind: 'done'; result: { found: boolean; revoked: boolean; alreadyRevoked: boolean; id: string } }
        | { kind: 'retry' }
      >(stateKey, async keyLease => {
        let current: DurableAuxiliaryStateRecord | undefined;
        try {
          current = await input.store.readAuxiliaryState(stateKey);
        } catch (error) {
          throw new DurableApiTokenStoreError(
            'store_unavailable',
            `failed to read durable api token: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (!current) {
          markMissingObserved(id);
          return { kind: 'done', result: { found: false, revoked: false, alreadyRevoked: false, id } };
        }
        let parsed: DurableApiTokenRecord;
        try {
          parsed = parseDurableApiTokenRecord(current.value, id);
        } catch (error) {
          // Fail-closed locally before surfacing store_unavailable so any
          // cached connection on this replica is torn down immediately.
          markRevokedLocally(id, current.revision);
          throw new DurableApiTokenStoreError(
            'store_unavailable',
            `corrupt durable api token record: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (parsed.revokedAt !== null) {
          markRevokedLocally(id, current.revision);
          return { kind: 'done', result: { found: true, revoked: true, alreadyRevoked: true, id } };
        }
        const ts = now();
        const updated: DurableApiTokenRecord = parseDurableApiTokenRecord({
          ...parsed,
          revokedAt: ts,
        }, id);
        let written;
        try {
          written = await input.store.writeAuxiliaryState({
            lease: keyLease,
            expectedRevision: current.revision,
            value: updated as unknown as DurableJson,
          });
        } catch (error) {
          throw new DurableApiTokenStoreError(
            'store_unavailable',
            `failed to persist durable api token revocation: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (written.kind === 'written') {
          markRevokedLocally(id, written.record.revision);
          return { kind: 'done', result: { found: true, revoked: true, alreadyRevoked: false, id } };
        }
        if (written.kind === 'conflict' || written.kind === 'stale_lease') {
          return { kind: 'retry' };
        }
        throw new DurableApiTokenStoreError(
          'store_unavailable',
          `durable api token revocation rejected (${written.kind})`,
        );
      });

      if (outcome.kind === 'done') {
        return outcome.result;
      }
      if (attempt + 1 < MAX_REVOKE_CAS_ATTEMPTS) {
        await sleep(LEASE_RETRY_DELAY_MS * (attempt + 1));
      }
    }

    throw new DurableApiTokenStoreError(
      'store_unavailable',
      'durable api token revocation conflicted repeatedly',
    );
  }

  async function verify(bearerToken: string): Promise<VerifyApiTokenResult> {
    const tokenId = parseTokenIdFromBearer(bearerToken);
    if (!tokenId) return { ok: false, reason: 'invalid' };
    beginRead(tokenId);
    try {
      return await verifyObserved(bearerToken, tokenId);
    } finally {
      finishRead(tokenId);
    }
  }

  async function verifyObserved(bearerToken: string, tokenId: string): Promise<VerifyApiTokenResult> {
    const stateKey = durableApiTokenKey(tokenId);

    let current: DurableAuxiliaryStateRecord | undefined;
    try {
      current = await input.store.readAuxiliaryState(stateKey);
    } catch (error) {
      input.onWarn?.(`durable api token read failed for ${tokenId}: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, reason: 'store_error' };
    }
    if (!current) {
      // Do NOT delete the mirror entry here: deleting drops the revision
      // high-water and the sticky revoked bit, so a stale active snapshot
      // resolving afterwards could resurrect the mirror. A missing row is a
      // terminal fail-closed observation (unknown or post-retention credential).
      markMissingObserved(tokenId);
      return { ok: false, reason: 'invalid' };
    }
    let rec: DurableApiTokenRecord;
    try {
      rec = parseDurableApiTokenRecord(current.value, tokenId);
    } catch (error) {
      // Keep the fence with the corrupt row's revision so an older in-flight
      // active read cannot downgrade the mirror after this fail-closed verdict.
      markRevokedLocally(tokenId, current.revision);
      input.onWarn?.(`corrupt durable api token record for ${tokenId}: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, reason: 'invalid' };
    }
    const presented = Buffer.from(hashApiTokenSecret(bearerToken), 'hex');
    const expected = Buffer.from(rec.tokenHash, 'hex');
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      return { ok: false, reason: 'invalid' };
    }
    if (rec.revokedAt !== null) {
      markRevokedLocally(tokenId, current.revision);
      return { ok: false, reason: 'revoked' };
    }
    const ts = now();
    if (rec.expiresAt !== null && rec.expiresAt <= ts) {
      markRevokedLocally(tokenId, current.revision);
      return { ok: false, reason: 'expired' };
    }
    // A newer terminal observation for this id may have landed while this stale
    // read was in flight (the terminal fence exists even without a prior live
    // entry). Do not let the old active snapshot recreate a live mirror entry.
    if (!isLocallyTerminated(tokenId)) {
      applyMirrorObservation(tokenId, {
        revision: current.revision,
        revoked: false,
        expiresAt: rec.expiresAt,
      });
    }
    return {
      ok: true,
      token: {
        id: rec.id,
        name: rec.name,
        scopes: [...rec.scopes],
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
      },
    };
  }

  async function isLive(tokenId: string): Promise<boolean> {
    if (!API_TOKEN_ID_PATTERN.test(tokenId)) return false;
    if (isLocallyTerminated(tokenId)) return false;
    beginRead(tokenId);
    try {
      let current: DurableAuxiliaryStateRecord | undefined;
      try {
        current = await input.store.readAuxiliaryState(durableApiTokenKey(tokenId));
      } catch {
        return false;
      }
      if (!current) {
        markMissingObserved(tokenId);
        return false;
      }
      let rec: DurableApiTokenRecord;
      try {
        rec = parseDurableApiTokenRecord(current.value, tokenId);
      } catch {
        markRevokedLocally(tokenId, current.revision);
        return false;
      }
      const ts = now();
      if (!isActiveRecord(rec, ts)) {
        markRevokedLocally(tokenId, current.revision);
        return false;
      }
      if (isLocallyTerminated(tokenId)) return false;
      applyMirrorObservation(tokenId, {
        revision: current.revision,
        revoked: false,
        expiresAt: rec.expiresAt,
      });
      return !isLocallyTerminated(tokenId);
    } finally {
      finishRead(tokenId);
    }
  }

  function isCachedTokenLive(tokenId: string): boolean {
    if (!API_TOKEN_ID_PATTERN.test(tokenId)) return false;
    if (hasTerminalFence(tokenId)) return false;
    const entry = liveMirror.get(tokenId);
    if (!entry || entry.revoked) return false;
    const ts = now();
    if (entry.expiresAt !== null && entry.expiresAt <= ts) {
      entry.revoked = true;
      entry.expiresAt = null;
      recordConfirmedTerminalFence(tokenId);
      return false;
    }
    return true;
  }

  async function pollActiveTokens(
    tokenIds: readonly string[],
    onInactive: (tokenId: string) => void,
  ): Promise<{ checked: number; revoked: number; errors: number }> {
    const uniqueIds = Array.from(new Set(tokenIds.filter(id => API_TOKEN_ID_PATTERN.test(id))));
    let checked = 0;
    let revoked = 0;
    let errors = 0;

    function invokeOnInactive(tokenId: string): void {
      try {
        onInactive(tokenId);
      } catch (error) {
        errors += 1;
        input.onWarn?.(`durable api token onInactive callback failed for ${tokenId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const tokenId of uniqueIds) {
      checked += 1;
      if (isLocallyTerminated(tokenId)) {
        revoked += 1;
        invokeOnInactive(tokenId);
        continue;
      }

      beginRead(tokenId);
      try {
        let current: DurableAuxiliaryStateRecord | undefined;
        try {
          current = await input.store.readAuxiliaryState(durableApiTokenKey(tokenId));
        } catch (error) {
          if (isLocallyTerminated(tokenId)) {
            revoked += 1;
            invokeOnInactive(tokenId);
            continue;
          }
          errors += 1;
          input.onWarn?.(`durable api token liveness poll failed for ${tokenId}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (!current) {
          markMissingObserved(tokenId);
          revoked += 1;
          invokeOnInactive(tokenId);
          continue;
        }
        let rec: DurableApiTokenRecord;
        try {
          rec = parseDurableApiTokenRecord(current.value, tokenId);
        } catch (error) {
          input.onWarn?.(`corrupt durable api token during liveness poll (${tokenId}): ${error instanceof Error ? error.message : String(error)}`);
          markRevokedLocally(tokenId, current.revision);
          revoked += 1;
          invokeOnInactive(tokenId);
          continue;
        }
        const checkNow = now();
        if (!isActiveRecord(rec, checkNow)) {
          markRevokedLocally(tokenId, current.revision);
          revoked += 1;
          invokeOnInactive(tokenId);
          continue;
        }
        if (isLocallyTerminated(tokenId)) {
          revoked += 1;
          invokeOnInactive(tokenId);
          continue;
        }
        applyMirrorObservation(tokenId, {
          revision: current.revision,
          revoked: false,
          expiresAt: rec.expiresAt,
        });
        if (isLocallyTerminated(tokenId)) {
          revoked += 1;
          invokeOnInactive(tokenId);
        }
      } finally {
        finishRead(tokenId);
      }
    }

    return { checked, revoked, errors };
  }

  async function pollNow(): Promise<{ checked: number; revoked: number; errors: number }> {
    if (!pollConfig) return { checked: 0, revoked: 0, errors: 0 };
    if (inFlightPoll) return inFlightPoll;
    const cfg = pollConfig;
    const run = pollActiveTokens(cfg.listActiveTokenIds(), cfg.onInactive).finally(() => {
      if (inFlightPoll === run) inFlightPoll = undefined;
    });
    inFlightPoll = run;
    return run;
  }

  function startPolling(options: {
    listActiveTokenIds: () => readonly string[];
    onInactive: (tokenId: string) => void;
    intervalMs?: number;
  }): void {
    if (stopped) return;
    pollConfig = {
      listActiveTokenIds: options.listActiveTokenIds,
      onInactive: options.onInactive,
    };
    if (pollTimer) return;
    const intervalMs = Math.max(200, options.intervalMs ?? DURABLE_API_TOKEN_POLL_DEFAULT_MS);
    pollTimer = setInterval(() => {
      void pollNow().catch(error => {
        input.onWarn?.(`durable api token poll failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, intervalMs);
    pollTimer.unref?.();
  }

  function stop(): void {
    stopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }

  return {
    create,
    list,
    revoke,
    verify,
    isLive,
    isCachedTokenLive,
    markRevokedLocally,
    pollActiveTokens,
    startPolling,
    pollNow,
    stop,
  };
}

export interface MigrateLocalApiTokensResult {
  /** Records read from the local `.api-tokens.json`. */
  total: number;
  /** Records newly written into the durable namespace. */
  imported: number;
  /** Records already present in the durable namespace (including raced writers). */
  existing: number;
  /** Records that could not be imported (logged via onWarn); safe to retry on next start. */
  failed: number;
}

/**
 * List all state keys under a prefix with a COMPLETE cursor scan. A stalled
 * cursor or the page ceiling is a hard error: migration idempotency relies on
 * the set, so a partial listing must abort the run rather than treat unseen
 * ids as never-imported.
 */
async function listAllAuxiliaryKeyIds(
  store: DurableCoordinationStore,
  prefix: string,
): Promise<Set<string>> {
  if (typeof store.listAuxiliaryStates !== 'function') {
    throw new DurableApiTokenStoreError(
      'store_unavailable',
      'durable coordination store does not support listAuxiliaryStates',
    );
  }
  const ids = new Set<string>();
  let afterStateKey: string | undefined;
  for (let pageIndex = 0; pageIndex < 10_000; pageIndex += 1) {
    let page: { records: DurableAuxiliaryStateRecord[]; nextStateKey?: string };
    try {
      page = await store.listAuxiliaryStates({
        prefix,
        ...(afterStateKey !== undefined ? { afterStateKey } : {}),
        limit: DURABLE_API_TOKEN_PAGE_LIMIT_DEFAULT,
      });
    } catch (error) {
      throw new DurableApiTokenStoreError(
        'store_unavailable',
        `failed to list auxiliary keys under ${prefix}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const row of page.records) {
      if (row.stateKey.startsWith(prefix)) ids.add(row.stateKey.slice(prefix.length));
    }
    const next = page.nextStateKey;
    if (!next) return ids;
    if (afterStateKey !== undefined && next <= afterStateKey) {
      throw new DurableApiTokenStoreError(
        'store_unavailable',
        `durable auxiliary scan under ${prefix} stalled at cursor ${next}`,
      );
    }
    afterStateKey = next;
  }
  throw new DurableApiTokenStoreError(
    'store_unavailable',
    `durable auxiliary scan under ${prefix} exceeded the page ceiling`,
  );
}

/**
 * Create-only token write under the token's per-key lease with an in-lease
 * seen-ledger re-check. Because retention/corrupt GC acquires this same
 * per-key lease and writes the seen ledger BEFORE deleting the token row,
 * checking `seenKey` inside the lease closes the TOCTOU window between the
 * initial prefix scans and the per-token write.
 */
async function createTokenIfUnseen(
  store: DurableCoordinationStore,
  tokenId: string,
  ownerId: string,
  value: DurableJson,
): Promise<'written' | 'conflict' | 'seen' | 'failed'> {
  const tokenKey = durableApiTokenKey(tokenId);
  const seenKey = `${DURABLE_API_TOKEN_SEEN_PREFIX}${tokenId}`;
  for (let attempt = 0; attempt < MAX_REVOKE_CAS_ATTEMPTS; attempt += 1) {
    let acquired;
    try {
      acquired = await store.acquireSessionLease({
        sessionKey: tokenKey,
        ownerId,
        leaseDurationMs: DURABLE_API_TOKEN_LEASE_DEFAULT_MS,
      });
    } catch {
      return 'failed';
    }
    if (acquired.kind !== 'acquired') {
      await new Promise(resolve => setTimeout(resolve, LEASE_RETRY_DELAY_MS * (attempt + 1)));
      continue;
    }
    try {
      const seenRecord = await store.readAuxiliaryState(seenKey);
      if (seenRecord !== undefined) {
        return 'seen';
      }
      const written = await store.writeAuxiliaryState({
        lease: acquired.lease,
        expectedRevision: null,
        value,
      });
      if (written.kind === 'written') return 'written';
      if (written.kind === 'conflict') return 'conflict';
      if (written.kind === 'stale_lease' || written.kind === 'fenced') continue;
      return 'failed';
    } catch {
      return 'failed';
    } finally {
      await store.releaseSessionLease(acquired.lease).catch(() => undefined);
    }
  }
  return 'failed';
}

/** Create-only (`expectedRevision: null`) write under a per-key lease with bounded retries. */
async function createOnlyAuxiliaryWrite(
  store: DurableCoordinationStore,
  key: string,
  ownerId: string,
  value: DurableJson,
): Promise<'written' | 'conflict' | 'failed'> {
  for (let attempt = 0; attempt < MAX_REVOKE_CAS_ATTEMPTS; attempt += 1) {
    let acquired;
    try {
      acquired = await store.acquireSessionLease({
        sessionKey: key,
        ownerId,
        leaseDurationMs: DURABLE_API_TOKEN_LEASE_DEFAULT_MS,
      });
    } catch {
      return 'failed';
    }
    if (acquired.kind !== 'acquired') {
      await new Promise(resolve => setTimeout(resolve, LEASE_RETRY_DELAY_MS * (attempt + 1)));
      continue;
    }
    try {
      const written = await store.writeAuxiliaryState({
        lease: acquired.lease,
        expectedRevision: null,
        value,
      });
      if (written.kind === 'written') return 'written';
      if (written.kind === 'conflict') return 'conflict';
      if (written.kind === 'stale_lease' || written.kind === 'fenced') continue;
      return 'failed';
    } catch {
      return 'failed';
    } finally {
      await store.releaseSessionLease(acquired.lease).catch(() => undefined);
    }
  }
  return 'failed';
}

/**
 * Persist the permanent seen-ledger evidence for one api-token id. Used by the
 * migration after a token row is committed and by the unified GC immediately
 * before deleting an api-token row (normal retention or corrupt forensic
 * deletion), so the "this id was imported/ever existed" evidence survives the
 * token row's removal and a later migration can never re-import a frozen local
 * record and resurrect a revoked token. Create-only and idempotent.
 */
export async function ensureApiTokenSeenEvidence(
  store: DurableCoordinationStore,
  tokenId: string,
  ownerId: string,
): Promise<void> {
  if (!API_TOKEN_ID_PATTERN.test(tokenId)) return;
  const key = `${DURABLE_API_TOKEN_SEEN_PREFIX}${tokenId}`;
  const value = {
    version: DURABLE_API_TOKEN_VERSION,
    type: 'botmux.api-token-seen',
    id: tokenId,
    seenAt: Date.now(),
  } as unknown as DurableJson;
  const outcome = await createOnlyAuxiliaryWrite(store, key, ownerId, value);
  if (outcome === 'failed') {
    throw new Error(`failed to persist api-token seen evidence for ${tokenId}`);
  }
}

/**
 * One-time, idempotent import of the legacy per-host `~/.botmux/.api-tokens.json`
 * records into the durable token namespace when a `primary` deployment upgrades.
 *
 * Safety model (across the review rounds):
 * - A separate, GC-exempt seen prefix (`auxiliary::api-token::seen::id::`) is the
 *   permanent import ledger; it is never scanned by create/list (which scan only
 *   the token prefix), so ledger growth cannot exhaust the management scan cap.
 * - Per local id: if the seen ledger already has the id, skip forever. Otherwise
 *   write the token row create-only, then persist the seen evidence. If the seen
 *   write fails after the token commit, the record is reported failed and the
 *   next run repairs the ledger from the existing token row; the GC also writes
 *   seen evidence before deleting any api-token row, so the evidence cannot be
 *   lost to retention/corrupt cleanup before a repair.
 * - Both id listings are complete cursor scans; a stall/ceiling aborts the run.
 * - Each replica host runs this against its OWN local file at Dashboard startup
 *   and in `botmux token` primary mode; disjoint host files converge in the
 *   shared store. The local file is left untouched as backup and primary-mode
 *   code never writes it; there is no runtime fallback to the local file on
 *   durable outage (that would re-introduce split-brain).
 */
export async function migrateLocalApiTokensIntoDurable(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  tokensPath?: string;
  onWarn?: (message: string) => void;
}): Promise<MigrateLocalApiTokensResult> {
  const ownerId = boundedOwnerId(input.ownerId);
  const seenRepairOwnerId = deriveOwnerId(ownerId, ':seen-repair');
  const seenOwnerId = deriveOwnerId(ownerId, ':seen');
  const localRecords: StoredApiTokenRecord[] = readLocalApiTokenRecords(input.tokensPath);
  const result: MigrateLocalApiTokensResult = {
    total: localRecords.length,
    imported: 0,
    existing: 0,
    failed: 0,
  };
  if (localRecords.length === 0) return result;

  // Scan the token prefix strictly BEFORE the seen prefix to linearize against
  // GC's write-seen-then-delete order and eliminate snapshot-inversion races.
  const tokenIds = await listAllAuxiliaryKeyIds(input.store, DURABLE_API_TOKEN_PREFIX);
  const seenIds = await listAllAuxiliaryKeyIds(input.store, DURABLE_API_TOKEN_SEEN_PREFIX);

  for (const rec of localRecords) {
    if (!API_TOKEN_ID_PATTERN.test(rec.id)) {
      result.failed += 1;
      input.onWarn?.(`skip local api token with invalid id during migration: ${String(rec.id)}`);
      continue;
    }
    const id = rec.id;

    if (seenIds.has(id)) {
      // Permanent ledger: this local id was imported; never re-import, even if
      // the token row has since been removed by retention/corrupt GC.
      result.existing += 1;
      continue;
    }

    if (tokenIds.has(id)) {
      // Token row committed by an earlier run but its seen evidence is missing
      // (crash/failure between the two writes). Repair the ledger only.
      try {
        await ensureApiTokenSeenEvidence(input.store, id, seenRepairOwnerId);
        seenIds.add(id);
        result.existing += 1;
      } catch (error) {
        result.failed += 1;
        input.onWarn?.(`repair seen evidence for migrated token ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }

    let envelope: DurableApiTokenRecord;
    try {
      envelope = parseDurableApiTokenRecord({
        version: DURABLE_API_TOKEN_VERSION,
        type: DURABLE_API_TOKEN_TYPE,
        id: rec.id,
        name: rec.name,
        tokenHash: rec.tokenHash,
        tokenHint: rec.tokenHint,
        scopes: rec.scopes,
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
        revokedAt: rec.revokedAt,
      }, id);
    } catch (error) {
      result.failed += 1;
      input.onWarn?.(`skip local api token ${id} that fails durable record validation: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    const tokenOutcome = await createTokenIfUnseen(
      input.store,
      id,
      ownerId,
      envelope as unknown as DurableJson,
    );
    if (tokenOutcome === 'failed') {
      result.failed += 1;
      input.onWarn?.(`migrate local api token ${id} failed: durable token write rejected; safe to retry on next start`);
      continue;
    }
    if (tokenOutcome === 'seen') {
      seenIds.add(id);
      result.existing += 1;
      continue;
    }
    if (tokenOutcome === 'written') {
      result.imported += 1;
    } else {
      result.existing += 1; // create-only conflict: a racing migrator imported it
    }

    try {
      await ensureApiTokenSeenEvidence(input.store, id, seenOwnerId);
      seenIds.add(id);
    } catch (error) {
      // Token row is committed; the next run repairs the missing seen evidence
      // via the tokenIds branch, and GC also materializes it before deletion.
      result.failed += 1;
      input.onWarn?.(`seen evidence for migrated token ${id} not persisted: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return result;
}
