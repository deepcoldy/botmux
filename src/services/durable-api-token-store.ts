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
  sanitizeApiTokenName,
  hashApiTokenSecret,
  toApiTokenPublicRecord,
  type ApiTokenBackend,
  type ApiTokenPublicRecord,
  type ApiTokenScope,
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

export const DURABLE_API_TOKEN_LEASE_DEFAULT_MS = 10_000;
export const DURABLE_API_TOKEN_POLL_DEFAULT_MS = 5_000;
export const DURABLE_API_TOKEN_PAGE_LIMIT_DEFAULT = 256;
export const DURABLE_API_TOKEN_MAX_PAGES_DEFAULT = 32;

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const MAX_MIRROR_ENTRIES = 1_000;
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

function safeNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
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
  if (!Array.isArray(raw.scopes) || raw.scopes.length === 0) {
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
  markRevokedLocally(tokenId: string): void;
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
  revoked: boolean;
  seenAt: number;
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
  const leaseDurationMs = input.leaseDurationMs ?? DURABLE_API_TOKEN_LEASE_DEFAULT_MS;
  const maxActiveRecords = input.maxActiveRecords ?? API_TOKEN_MAX_ACTIVE_RECORDS;
  const retentionMs = input.retentionMs ?? API_TOKEN_RETENTION_MS;
  const pageLimit = input.pageLimit ?? DURABLE_API_TOKEN_PAGE_LIMIT_DEFAULT;
  const maxPages = input.maxPages ?? DURABLE_API_TOKEN_MAX_PAGES_DEFAULT;

  const liveMirror = new Map<string, LiveMirrorEntry>();
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let pollConfig: {
    listActiveTokenIds: () => readonly string[];
    onInactive: (tokenId: string) => void;
  } | undefined;
  let inFlightPoll: Promise<{ checked: number; revoked: number; errors: number }> | undefined;
  let stopped = false;

  function setMirrorEntry(tokenId: string, entry: LiveMirrorEntry): void {
    if (liveMirror.has(tokenId)) {
      liveMirror.delete(tokenId);
    } else if (liveMirror.size >= MAX_MIRROR_ENTRIES) {
      const oldest = liveMirror.keys().next().value;
      if (oldest !== undefined) liveMirror.delete(oldest);
    }
    liveMirror.set(tokenId, entry);
  }

  function markRevokedLocally(tokenId: string): void {
    if (!API_TOKEN_ID_PATTERN.test(tokenId)) return;
    setMirrorEntry(tokenId, { expiresAt: null, revoked: true, seenAt: now() });
  }

  async function withKeyLease<T>(stateKey: string, fn: (lease: SessionLease) => Promise<T>): Promise<T> {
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
        try {
          return await fn(acquired.lease);
        } finally {
          await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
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

  async function create(opts: {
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

    return withKeyLease(DURABLE_API_TOKEN_CREATE_GATE_KEY, async () => {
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
          setMirrorEntry(id, { expiresAt, revoked: false, seenAt: ts });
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
    });
  }

  async function list(): Promise<ApiTokenPublicRecord[]> {
    const ts = now();
    const records = await scanTokenRecords({ failOnTruncated: false });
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
          return { kind: 'done', result: { found: false, revoked: false, alreadyRevoked: false, id } };
        }
        let parsed: DurableApiTokenRecord;
        try {
          parsed = parseDurableApiTokenRecord(current.value, id);
        } catch (error) {
          throw new DurableApiTokenStoreError(
            'store_unavailable',
            `corrupt durable api token record: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (parsed.revokedAt !== null) {
          markRevokedLocally(id);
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
          markRevokedLocally(id);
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
    const stateKey = durableApiTokenKey(tokenId);

    let current: DurableAuxiliaryStateRecord | undefined;
    try {
      current = await input.store.readAuxiliaryState(stateKey);
    } catch (error) {
      input.onWarn?.(`durable api token read failed for ${tokenId}: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, reason: 'store_error' };
    }
    if (!current) {
      liveMirror.delete(tokenId);
      return { ok: false, reason: 'invalid' };
    }
    let rec: DurableApiTokenRecord;
    try {
      rec = parseDurableApiTokenRecord(current.value, tokenId);
    } catch (error) {
      liveMirror.delete(tokenId);
      input.onWarn?.(`corrupt durable api token record for ${tokenId}: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, reason: 'invalid' };
    }
    const presented = Buffer.from(hashApiTokenSecret(bearerToken), 'hex');
    const expected = Buffer.from(rec.tokenHash, 'hex');
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      return { ok: false, reason: 'invalid' };
    }
    if (rec.revokedAt !== null) {
      markRevokedLocally(tokenId);
      return { ok: false, reason: 'revoked' };
    }
    const ts = now();
    if (rec.expiresAt !== null && rec.expiresAt <= ts) {
      markRevokedLocally(tokenId);
      return { ok: false, reason: 'expired' };
    }
    setMirrorEntry(tokenId, { expiresAt: rec.expiresAt, revoked: false, seenAt: ts });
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
    let current: DurableAuxiliaryStateRecord | undefined;
    try {
      current = await input.store.readAuxiliaryState(durableApiTokenKey(tokenId));
    } catch {
      return false;
    }
    if (!current) {
      markRevokedLocally(tokenId);
      return false;
    }
    let rec: DurableApiTokenRecord;
    try {
      rec = parseDurableApiTokenRecord(current.value, tokenId);
    } catch {
      markRevokedLocally(tokenId);
      return false;
    }
    const ts = now();
    if (!isActiveRecord(rec, ts)) {
      markRevokedLocally(tokenId);
      return false;
    }
    setMirrorEntry(tokenId, { expiresAt: rec.expiresAt, revoked: false, seenAt: ts });
    return true;
  }

  function isCachedTokenLive(tokenId: string): boolean {
    if (!API_TOKEN_ID_PATTERN.test(tokenId)) return false;
    const entry = liveMirror.get(tokenId);
    if (!entry || entry.revoked) return false;
    const ts = now();
    if (entry.expiresAt !== null && entry.expiresAt <= ts) {
      entry.revoked = true;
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
    const ts = now();

    for (const tokenId of uniqueIds) {
      checked += 1;
      const cached = liveMirror.get(tokenId);
      if (cached && (cached.revoked || (cached.expiresAt !== null && cached.expiresAt <= ts))) {
        markRevokedLocally(tokenId);
        revoked += 1;
        onInactive(tokenId);
        continue;
      }

      let current: DurableAuxiliaryStateRecord | undefined;
      try {
        current = await input.store.readAuxiliaryState(durableApiTokenKey(tokenId));
      } catch (error) {
        errors += 1;
        input.onWarn?.(`durable api token liveness poll failed for ${tokenId}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!current) {
        markRevokedLocally(tokenId);
        revoked += 1;
        onInactive(tokenId);
        continue;
      }
      let rec: DurableApiTokenRecord;
      try {
        rec = parseDurableApiTokenRecord(current.value, tokenId);
      } catch (error) {
        input.onWarn?.(`corrupt durable api token during liveness poll (${tokenId}): ${error instanceof Error ? error.message : String(error)}`);
        markRevokedLocally(tokenId);
        revoked += 1;
        onInactive(tokenId);
        continue;
      }
      const checkNow = now();
      if (!isActiveRecord(rec, checkNow)) {
        markRevokedLocally(tokenId);
        revoked += 1;
        onInactive(tokenId);
        continue;
      }
      setMirrorEntry(tokenId, { expiresAt: rec.expiresAt, revoked: false, seenAt: checkNow });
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
