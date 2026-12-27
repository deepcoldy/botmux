/**
 * Bounded TTL negative cache for Feishu Contact API 41050 ("no user authority error").
 *
 * When a user is outside an app's contact visibility scope, `GET contact/v3/users/<id>`
 * deterministically fails with code 41050 (either in a non-zero JSON body or as a
 * thrown AxiosError on HTTP 400/403). Caching that per-(app, idType, id) verdict with
 * a bounded LRU map and TTL prevents hot-path lookups (`resolveSender`, `resolveName`,
 * `resolveUnionIdFromOpenId`, `isHumanOpenId`, `resolveUserUnionId`) from hammering
 * the Contact API and flooding logs on every message while still recovering
 * automatically once TTL expires and visibility is granted.
 *
 * Strictly scoped to code 41050 only: transient network errors, 5xx, 429, and other
 * API errors are never cached here.
 */
import { LARK_CODE_CONTACT_NOT_VISIBLE, structuredLarkCode } from './lark-errors.js';

export type ContactAuthorityIdType = 'open_id' | 'union_id';

/** Default negative-cache TTL (1 hour). */
export const CONTACT_NO_AUTHORITY_DEFAULT_TTL_MS = 60 * 60 * 1000;
/** Default capacity bound to prevent unbounded memory growth. */
export const CONTACT_NO_AUTHORITY_DEFAULT_MAX_ENTRIES = 4096;

interface NegativeCacheEntry {
  expiresAt: number;
  ttlMs: number;
}

export interface ContactAuthorityNegativeCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
}

export class ContactAuthorityNegativeCache {
  private readonly entries = new Map<string, NegativeCacheEntry>();
  private readonly defaultTtlMs: number;
  private readonly maxEntries: number;

  constructor(options: ContactAuthorityNegativeCacheOptions = {}) {
    const ttlMs = options.ttlMs ?? CONTACT_NO_AUTHORITY_DEFAULT_TTL_MS;
    const maxEntries = options.maxEntries ?? CONTACT_NO_AUTHORITY_DEFAULT_MAX_ENTRIES;
    this.defaultTtlMs = Number.isFinite(ttlMs) && ttlMs > 0
      ? ttlMs
      : CONTACT_NO_AUTHORITY_DEFAULT_TTL_MS;
    this.maxEntries = Number.isSafeInteger(maxEntries) && maxEntries > 0
      ? maxEntries
      : CONTACT_NO_AUTHORITY_DEFAULT_MAX_ENTRIES;
  }

  private key(larkAppId: string, idType: ContactAuthorityIdType, id: string): string {
    return `${larkAppId}\0${idType}\0${id}`;
  }

  private isValid(entry: NegativeCacheEntry, now: number): boolean {
    // Clock rollback protection: if wall-clock time moved backwards prior to the
    // entry's recording time (`now < expiresAt - ttlMs`), treat it as expired so
    // a rollback cannot extend suppression beyond TTL.
    if (now < entry.expiresAt - entry.ttlMs) return false;
    return now < entry.expiresAt;
  }

  /**
   * Check whether `(larkAppId, idType, id)` is currently negatively cached.
   * Refreshes LRU recency on valid hits and evicts expired/clock-rolled-back entries.
   */
  has(
    larkAppId: string,
    idType: ContactAuthorityIdType,
    id: string,
    now: number = Date.now(),
  ): boolean {
    if (!larkAppId || !id) return false;
    const k = this.key(larkAppId, idType, id);
    const entry = this.entries.get(k);
    if (!entry) return false;
    if (!this.isValid(entry, now)) {
      this.entries.delete(k);
      return false;
    }
    this.entries.delete(k);
    this.entries.set(k, entry);
    return true;
  }

  /**
   * Record a 41050 negative-cache entry for `(larkAppId, idType, id)`.
   * Returns `true` when this call newly caches (or re-caches after expiry) the key,
   * allowing callers to emit a single log line without spamming.
   */
  record(
    larkAppId: string,
    idType: ContactAuthorityIdType,
    id: string,
    ttlMs: number = this.defaultTtlMs,
    now: number = Date.now(),
  ): boolean {
    if (!larkAppId || !id) return false;
    const effectiveTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : this.defaultTtlMs;
    const k = this.key(larkAppId, idType, id);
    const existing = this.entries.get(k);
    const wasValid = existing !== undefined && this.isValid(existing, now);
    if (existing !== undefined) {
      this.entries.delete(k);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(k, {
      expiresAt: now + effectiveTtlMs,
      ttlMs: effectiveTtlMs,
    });
    return !wasValid;
  }

  /** Remove a specific entry (e.g. after a subsequent live lookup succeeds). */
  clear(larkAppId: string, idType: ContactAuthorityIdType, id: string): void {
    if (!larkAppId || !id) return;
    this.entries.delete(this.key(larkAppId, idType, id));
  }

  /** Remove all cached entries (test cleanup hook). */
  reset(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

const defaultContactAuthorityNegativeCache = new ContactAuthorityNegativeCache();

/** True strictly when a Lark business code is 41050 ("no user authority error"). */
export function isContactNoAuthorityCode(code: unknown): boolean {
  return code === LARK_CODE_CONTACT_NOT_VISIBLE;
}

/** True strictly when a thrown error carries structured Lark business code 41050. */
export function isContactNoAuthorityError(err: unknown): boolean {
  return structuredLarkCode(err) === LARK_CODE_CONTACT_NOT_VISIBLE;
}

export function isContactNoAuthorityCached(
  larkAppId: string,
  idType: ContactAuthorityIdType,
  id: string,
  now?: number,
): boolean {
  return defaultContactAuthorityNegativeCache.has(larkAppId, idType, id, now);
}

export function recordContactNoAuthority(
  larkAppId: string,
  idType: ContactAuthorityIdType,
  id: string,
  ttlMs?: number,
  now?: number,
): boolean {
  return defaultContactAuthorityNegativeCache.record(larkAppId, idType, id, ttlMs, now);
}

export function clearContactNoAuthority(
  larkAppId: string,
  idType: ContactAuthorityIdType,
  id: string,
): void {
  defaultContactAuthorityNegativeCache.clear(larkAppId, idType, id);
}

export function resetContactAuthorityNegativeCache(): void {
  defaultContactAuthorityNegativeCache.reset();
}

export function getContactAuthorityNegativeCacheSize(): number {
  return defaultContactAuthorityNegativeCache.size;
}
