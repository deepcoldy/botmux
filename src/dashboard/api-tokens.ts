/**
 * Scoped, revocable Bearer API tokens for the Dashboard HTTP API.
 *
 * Design invariants:
 * - Storage uses the same strict host-authority primitives (`secure-host-file.ts`)
 *   as `.dashboard-token` and `.dashboard-secret`: `0600` regular file, owner-only,
 *   no symlinks, atomic replace under leaf file lock.
 * - Plaintext tokens are NEVER written to disk; only SHA-256 hashes + metadata
 *   are stored. The plaintext secret is returned exactly once at creation time.
 * - Authorization uses a strict positive allow-list (fail-closed), matching the
 *   `WorkbenchH5Capability` model in `auth.ts`: unknown routes and all host
 *   configuration/management/terminal routes are denied regardless of scopes.
 * - Token verification is strictly read-only (no disk writes on the request path),
 *   so concurrent API calls never contend on the store lock and read-only volumes
 *   keep authenticating cleanly.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  readSecureHostFileSync,
  withSecureHostParentSync,
} from '../platform/secure-host-file.js';
import { jsonRes } from './http.js';

export const API_TOKEN_FILENAME = '.api-tokens.json';
export const API_TOKEN_PREFIX = 'bmx_';
export const API_TOKEN_ID_PATTERN = /^tok_[a-f0-9]{16}$/;
export const API_TOKEN_DEFAULT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const API_TOKEN_MIN_TTL_MS = 60 * 60 * 1000;
export const API_TOKEN_MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;

const STORE_VERSION = 1;
const MAX_STORE_BYTES = 512 * 1024;
export const API_TOKEN_MAX_ACTIVE_RECORDS = 200;
const MAX_ACTIVE_RECORDS = API_TOKEN_MAX_ACTIVE_RECORDS;
export const API_TOKEN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const RETENTION_MS = API_TOKEN_RETENTION_MS;
const MAX_BEARER_LEN = 512;
const MAX_BODY_BYTES = 16 * 1024;
const AUTH_SESSION_PREFIX = 'api-token:';

export const API_TOKEN_SCOPES = [
  'status:read',
  'sessions:read',
  'trigger',
  'trigger:host',
] as const;

export type ApiTokenScope = typeof API_TOKEN_SCOPES[number];

const SCOPE_SET: ReadonlySet<string> = new Set(API_TOKEN_SCOPES);

export const DEFAULT_API_TOKEN_SCOPES: readonly ApiTokenScope[] = ['status:read', 'trigger'];

export interface StoredApiTokenRecord {
  id: string;
  name: string;
  tokenHash: string;
  tokenHint: string;
  scopes: ApiTokenScope[];
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
}

interface StoredApiTokenFile {
  version: number;
  tokens: StoredApiTokenRecord[];
}

export type ApiTokenStatus = 'active' | 'revoked' | 'expired';

export interface ApiTokenPublicRecord {
  id: string;
  name: string;
  tokenHint: string;
  scopes: ApiTokenScope[];
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  status: ApiTokenStatus;
}

export interface VerifiedApiToken {
  id: string;
  name: string;
  scopes: ApiTokenScope[];
  createdAt: number;
  expiresAt: number | null;
}

export type VerifyApiTokenResult =
  | { ok: true; token: VerifiedApiToken }
  | { ok: false; reason: 'invalid' | 'revoked' | 'expired' | 'store_error' };

export type ApiTokenAuthDecision =
  | { kind: 'allow'; allowOwnerActor: boolean }
  | { kind: 'deny403'; requiredScopes: readonly ApiTokenScope[] | null };

export type ApiTokenRequestGateResult =
  | { kind: 'none' }
  | { kind: 'deny401'; error: 'api_token_invalid' | 'api_token_revoked' | 'api_token_expired' }
  | { kind: 'deny403'; error: 'api_token_scope_forbidden'; requiredScopes: readonly ApiTokenScope[] | null }
  | { kind: 'deny503'; error: 'api_token_store_unavailable' }
  | { kind: 'allow'; token: VerifiedApiToken; authSessionId: string; allowOwnerActor: boolean };

export interface ApiTokenBackend {
  create(opts: { name: string; scopes?: unknown; ttl?: unknown }): Promise<{ token: string; record: ApiTokenPublicRecord }>;
  list(): Promise<ApiTokenPublicRecord[]>;
  revoke(id: string): Promise<{ found: boolean; revoked: boolean; alreadyRevoked: boolean; id: string }>;
  verify(bearerToken: string): Promise<VerifyApiTokenResult>;
  isLive(tokenId: string): Promise<boolean>;
}

export function resolveApiTokensPath(botmuxDir?: string): string {
  return join(botmuxDir ?? join(homedir(), '.botmux'), API_TOKEN_FILENAME);
}

export function apiTokenAuthSessionId(tokenId: string): string {
  return `${AUTH_SESSION_PREFIX}${tokenId}`;
}

export function parseApiTokenAuthSessionId(authSessionId: string): string | null {
  if (!authSessionId.startsWith(AUTH_SESSION_PREFIX)) return null;
  const id = authSessionId.slice(AUTH_SESSION_PREFIX.length);
  return API_TOKEN_ID_PATTERN.test(id) ? id : null;
}

export function hashApiTokenSecret(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const sha256Hex = hashApiTokenSecret;

export function sanitizeApiTokenName(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, 64);
  if (!cleaned) {
    throw new Error('token name must be a non-empty string');
  }
  return cleaned;
}

const sanitizeTokenName = sanitizeApiTokenName;

export function parseApiTokenScopes(input: unknown): ApiTokenScope[] {
  let rawItems: string[];
  if (input === undefined || input === null) {
    return [...DEFAULT_API_TOKEN_SCOPES];
  }
  if (typeof input === 'string') {
    rawItems = input.split(',').map(s => s.trim()).filter(Boolean);
  } else if (Array.isArray(input)) {
    rawItems = input.map(s => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
  } else {
    throw new Error(`scopes must be an array or comma-separated list of: ${API_TOKEN_SCOPES.join(', ')}`);
  }
  if (rawItems.length === 0) {
    throw new Error(`at least one scope is required (${API_TOKEN_SCOPES.join(', ')})`);
  }
  const unique = new Set<ApiTokenScope>();
  for (const item of rawItems) {
    if (!SCOPE_SET.has(item)) {
      throw new Error(`unknown scope "${item}" (supported: ${API_TOKEN_SCOPES.join(', ')})`);
    }
    unique.add(item as ApiTokenScope);
  }
  return API_TOKEN_SCOPES.filter(s => unique.has(s));
}

/**
 * Parse a human TTL specification into milliseconds (or `null` for non-expiring).
 * Accepts `never`, a finite millisecond number, or `<n><h|d>` (e.g. `12h`, `90d`, `365d`).
 */
export function parseApiTokenTtlMs(input: unknown): number | null {
  if (input === undefined) return API_TOKEN_DEFAULT_TTL_MS;
  if (input === null) return null;
  if (typeof input === 'string') {
    const trimmed = input.trim().toLowerCase();
    if (!trimmed) return API_TOKEN_DEFAULT_TTL_MS;
    if (trimmed === 'never' || trimmed === 'none') return null;
    const match = /^(\d+)([hd])$/.exec(trimmed);
    if (!match) {
      throw new Error('ttl must be "<hours>h", "<days>d" (1h..365d), or "never"');
    }
    const qty = Number(match[1]);
    const unitMs = match[2] === 'h' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    const ms = qty * unitMs;
    if (!Number.isFinite(ms) || ms < API_TOKEN_MIN_TTL_MS || ms > API_TOKEN_MAX_TTL_MS) {
      throw new Error('ttl must be between 1h and 365d (or "never")');
    }
    return ms;
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < API_TOKEN_MIN_TTL_MS || input > API_TOKEN_MAX_TTL_MS) {
      throw new Error('ttlMs must be between 1h and 365d');
    }
    return Math.floor(input);
  }
  throw new Error('invalid ttl');
}

function isValidStoredRecord(value: unknown): value is StoredApiTokenRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (typeof r.id !== 'string' || !API_TOKEN_ID_PATTERN.test(r.id)) return false;
  if (typeof r.name !== 'string' || !r.name.trim()) return false;
  if (typeof r.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(r.tokenHash)) return false;
  if (typeof r.tokenHint !== 'string') return false;
  if (!Array.isArray(r.scopes) || r.scopes.length === 0) return false;
  if (!r.scopes.every(s => typeof s === 'string' && SCOPE_SET.has(s))) return false;
  if (typeof r.createdAt !== 'number' || !Number.isFinite(r.createdAt)) return false;
  if (r.expiresAt !== null && (typeof r.expiresAt !== 'number' || !Number.isFinite(r.expiresAt))) return false;
  if (r.revokedAt !== null && (typeof r.revokedAt !== 'number' || !Number.isFinite(r.revokedAt))) return false;
  return true;
}

function parseStoreContent(raw: string | null): StoredApiTokenRecord[] {
  if (!raw || !raw.trim()) return [];
  const parsed = JSON.parse(raw) as Partial<StoredApiTokenFile>;
  if (!parsed || typeof parsed !== 'object' || parsed.version !== STORE_VERSION || !Array.isArray(parsed.tokens)) {
    throw new Error('corrupt api-tokens store');
  }
  return parsed.tokens.filter(isValidStoredRecord);
}

/**
 * Read the raw local token records (including SHA-256 hashes) for the one-time
 * primary-mode migration into the durable namespace. A missing file yields [];
 * a corrupt envelope throws so the migration caller can log and continue.
 */
export function readLocalApiTokenRecords(tokensPath?: string): StoredApiTokenRecord[] {
  const path = tokensPath ?? resolveApiTokensPath();
  return parseStoreContent(readSecureHostFileSync(path, MAX_STORE_BYTES));
}

function serializeStore(tokens: StoredApiTokenRecord[]): string {
  const payload: StoredApiTokenFile = { version: STORE_VERSION, tokens };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function toApiTokenPublicRecord(
  rec: Pick<StoredApiTokenRecord, 'id' | 'name' | 'tokenHint' | 'scopes' | 'createdAt' | 'expiresAt' | 'revokedAt'>,
  now: number,
): ApiTokenPublicRecord {
  let status: ApiTokenStatus = 'active';
  if (rec.revokedAt !== null) status = 'revoked';
  else if (rec.expiresAt !== null && rec.expiresAt <= now) status = 'expired';
  return {
    id: rec.id,
    name: rec.name,
    tokenHint: rec.tokenHint,
    scopes: [...rec.scopes],
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    revokedAt: rec.revokedAt,
    status,
  };
}

const toPublicRecord = toApiTokenPublicRecord;

function isInactiveRecord(rec: StoredApiTokenRecord, now: number): boolean {
  return rec.revokedAt !== null || (rec.expiresAt !== null && rec.expiresAt <= now);
}

function pruneInactiveRecords(records: StoredApiTokenRecord[], now: number): StoredApiTokenRecord[] {
  const cutoff = now - RETENTION_MS;
  return records.filter((rec) => {
    if (rec.revokedAt !== null && rec.revokedAt < cutoff) return false;
    if (rec.expiresAt !== null && rec.expiresAt < cutoff) return false;
    return true;
  });
}

/**
 * Keep the serialized store inside the same ceiling used by reads and writes.
 * Normal retention is 30 days; exceptional create/revoke churn may shorten the
 * audit tail by dropping the OLDEST inactive records first. Active credentials
 * are never pruned, and revocation therefore always has a writable path.
 */
function serializeStoreForWrite(records: StoredApiTokenRecord[], now: number): string {
  let retained = pruneInactiveRecords(records, now);
  for (;;) {
    const serialized = serializeStore(retained);
    if (Buffer.byteLength(serialized, 'utf8') <= MAX_STORE_BYTES) return serialized;
    let oldestInactiveIndex = -1;
    let oldestInactiveAt = Number.POSITIVE_INFINITY;
    for (let i = 0; i < retained.length; i++) {
      const rec = retained[i];
      if (!isInactiveRecord(rec, now)) continue;
      const inactiveAt = rec.revokedAt ?? rec.expiresAt ?? rec.createdAt;
      if (inactiveAt < oldestInactiveAt) {
        oldestInactiveAt = inactiveAt;
        oldestInactiveIndex = i;
      }
    }
    if (oldestInactiveIndex < 0) throw new Error('API token store size limit reached by active tokens');
    retained = retained.filter((_, index) => index !== oldestInactiveIndex);
  }
}

export function createApiToken(opts: {
  name: string;
  scopes?: unknown;
  ttl?: unknown;
  tokensPath?: string;
  now?: () => number;
}): { token: string; record: ApiTokenPublicRecord } {
  const name = sanitizeTokenName(opts.name);
  const scopes = parseApiTokenScopes(opts.scopes);
  const ttlMs = parseApiTokenTtlMs(opts.ttl);
  const nowFn = opts.now ?? Date.now;
  const now = Math.floor(nowFn());
  const expiresAt = ttlMs === null ? null : now + ttlMs;
  const id = `tok_${randomBytes(8).toString('hex')}`;
  const secret = randomBytes(32).toString('base64url');
  const token = `${API_TOKEN_PREFIX}${id}_${secret}`;
  const record: StoredApiTokenRecord = {
    id,
    name,
    tokenHash: sha256Hex(token),
    tokenHint: secret.slice(-6),
    scopes,
    createdAt: now,
    expiresAt,
    revokedAt: null,
  };
  const tokensPath = opts.tokensPath ?? resolveApiTokensPath();
  withSecureHostParentSync(tokensPath, (parent) => {
    parent.withLeafLock(() => {
      const existing = pruneInactiveRecords(parseStoreContent(parent.readLeaf(MAX_STORE_BYTES)), now);
      const activeCount = existing.filter(rec => !isInactiveRecord(rec, now)).length;
      if (activeCount >= MAX_ACTIVE_RECORDS) {
        throw new Error(`Active API token limit reached (${MAX_ACTIVE_RECORDS}); revoke an active token first`);
      }
      existing.push(record);
      parent.writeLeaf(serializeStoreForWrite(existing, now), MAX_STORE_BYTES);
    });
  });
  return { token, record: toPublicRecord(record, now) };
}

export function listApiTokens(opts?: {
  tokensPath?: string;
  now?: () => number;
}): ApiTokenPublicRecord[] {
  const tokensPath = opts?.tokensPath ?? resolveApiTokensPath();
  const now = Math.floor((opts?.now ?? Date.now)());
  const raw = readSecureHostFileSync(tokensPath, MAX_STORE_BYTES);
  const records = parseStoreContent(raw);
  return records
    .map(r => toPublicRecord(r, now))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function revokeApiToken(opts: {
  id: string;
  tokensPath?: string;
  now?: () => number;
}): { found: boolean; revoked: boolean; alreadyRevoked: boolean; id: string } {
  const id = String(opts.id ?? '').trim();
  if (!API_TOKEN_ID_PATTERN.test(id)) {
    throw new Error('invalid token id');
  }
  const tokensPath = opts.tokensPath ?? resolveApiTokensPath();
  const now = Math.floor((opts.now ?? Date.now)());
  return withSecureHostParentSync(tokensPath, (parent) =>
    parent.withLeafLock(() => {
      const records = parseStoreContent(parent.readLeaf(MAX_STORE_BYTES));
      const target = records.find(r => r.id === id);
      if (!target) {
        return { found: false, revoked: false, alreadyRevoked: false, id };
      }
      if (target.revokedAt !== null) {
        return { found: true, revoked: true, alreadyRevoked: true, id };
      }
      target.revokedAt = now;
      parent.writeLeaf(serializeStoreForWrite(records, now), MAX_STORE_BYTES);
      return { found: true, revoked: true, alreadyRevoked: false, id };
    }),
  );
}

/**
 * Extract the bearer value from an HTTP `Authorization` header.
 * Returns `undefined` when no Bearer header is present, or `''` when a malformed
 * Bearer header is sent (so callers fail-closed with 401 instead of falling through).
 */
export function extractBearerToken(header: string | string[] | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (Array.isArray(header)) return '';
  const trimmed = header.trim();
  // A present but empty header, a bare `Bearer`, or a Bearer scheme followed by
  // only whitespace is a MALFORMED credential, not an absent Authorization
  // header. Never let it fall through to an ambient owner cookie.
  if (!trimmed) return '';
  if (!/^bearer(?:\s|$)/i.test(trimmed)) return undefined;
  return trimmed.replace(/^bearer(?:\s+|$)/i, '').trim();
}

export function parseTokenIdFromBearer(token: string): string | null {
  if (!token.startsWith(API_TOKEN_PREFIX) || token.length > MAX_BEARER_LEN) return null;
  const rest = token.slice(API_TOKEN_PREFIX.length);
  const sep = rest.indexOf('_', 4); // skip `tok_`
  if (sep < 0) return null;
  const id = rest.slice(0, sep);
  const secret = rest.slice(sep + 1);
  if (!API_TOKEN_ID_PATTERN.test(id) || secret.length < 16) return null;
  return id;
}

export function verifyApiToken(
  bearerToken: string,
  opts?: { tokensPath?: string; now?: () => number },
): VerifyApiTokenResult {
  const tokenId = parseTokenIdFromBearer(bearerToken);
  if (!tokenId) return { ok: false, reason: 'invalid' };
  const tokensPath = opts?.tokensPath ?? resolveApiTokensPath();
  let records: StoredApiTokenRecord[];
  try {
    const raw = readSecureHostFileSync(tokensPath, MAX_STORE_BYTES);
    records = parseStoreContent(raw);
  } catch {
    return { ok: false, reason: 'store_error' };
  }
  const rec = records.find(r => r.id === tokenId);
  if (!rec) return { ok: false, reason: 'invalid' };
  const presented = Buffer.from(sha256Hex(bearerToken), 'hex');
  const expected = Buffer.from(rec.tokenHash, 'hex');
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    return { ok: false, reason: 'invalid' };
  }
  if (rec.revokedAt !== null) return { ok: false, reason: 'revoked' };
  const now = Math.floor((opts?.now ?? Date.now)());
  if (rec.expiresAt !== null && rec.expiresAt <= now) return { ok: false, reason: 'expired' };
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

/** Check whether a previously-authenticated API token is still active (used for SSE liveness). */
export function isApiTokenLive(
  tokenId: string,
  opts?: { tokensPath?: string; now?: () => number },
): boolean {
  if (!API_TOKEN_ID_PATTERN.test(tokenId)) return false;
  const tokensPath = opts?.tokensPath ?? resolveApiTokensPath();
  let records: StoredApiTokenRecord[];
  try {
    const raw = readSecureHostFileSync(tokensPath, MAX_STORE_BYTES);
    records = parseStoreContent(raw);
  } catch {
    return false;
  }
  const rec = records.find(r => r.id === tokenId);
  if (!rec || rec.revokedAt !== null) return false;
  const now = Math.floor((opts?.now ?? Date.now)());
  return rec.expiresAt === null || rec.expiresAt > now;
}

/**
 * Positive route allow-list for scoped API tokens.
 * Returns the set of scopes ANY of which authorizes `(method, pathname)`, or
 * `null` when the route is permanently outside the API token capability boundary
 * (fail-closed: newly added routes are denied by default).
 */
export function apiTokenRequiredScopes(
  method: string,
  pathname: string,
): readonly ApiTokenScope[] | null {
  const m = method.toUpperCase();
  // Dashboard's corresponding handlers currently implement GET, not HEAD.
  // Do not advertise an authenticated HEAD capability that would fall through
  // to the catch-all 404 after passing this gate.
  if (m === 'GET') {
    if (pathname === '/api/dashboard/v1/summary'
      || pathname === '/api/bots'
      || pathname === '/api/groups') {
      return ['status:read'];
    }
    if (pathname === '/api/sessions' || pathname === '/events') {
      return ['sessions:read'];
    }
    if (/^\/api\/sessions\/[^/]+\/trigger-result$/.test(pathname)) {
      return ['sessions:read', 'trigger', 'trigger:host'];
    }
    return null;
  }
  if (m === 'POST' && pathname === '/api/trigger') {
    return ['trigger', 'trigger:host'];
  }
  return null;
}

export function decideApiTokenAuth(opts: {
  method: string;
  pathname: string;
  scopes: readonly ApiTokenScope[];
}): ApiTokenAuthDecision {
  const required = apiTokenRequiredScopes(opts.method, opts.pathname);
  if (!required) {
    return { kind: 'deny403', requiredScopes: null };
  }
  const held = new Set(opts.scopes);
  if (!required.some(scope => held.has(scope))) {
    return { kind: 'deny403', requiredScopes: required };
  }
  return {
    kind: 'allow',
    allowOwnerActor: opts.method.toUpperCase() === 'POST'
      && opts.pathname === '/api/trigger'
      && held.has('trigger:host'),
  };
}

/**
 * Single authoritative entry point for Dashboard HTTP requests:
 * - No `Authorization: Bearer` header → `{ kind: 'none' }` (caller runs normal Dashboard auth).
 * - Malformed / invalid / revoked / expired Bearer → `{ kind: 'deny401', error }`.
 * - Valid Bearer hitting an out-of-scope or forbidden route → `{ kind: 'deny403', error }`.
 * - Valid Bearer on an allowed route → `{ kind: 'allow', token, authSessionId, allowOwnerActor }`.
 */
function gateFromVerifiedResult(
  verified: VerifyApiTokenResult,
  opts: { method: string; pathname: string; treatStoreErrorAs503: boolean },
): ApiTokenRequestGateResult {
  if (!verified.ok) {
    if (verified.reason === 'store_error' && opts.treatStoreErrorAs503) {
      return { kind: 'deny503', error: 'api_token_store_unavailable' };
    }
    const error = verified.reason === 'revoked'
      ? 'api_token_revoked'
      : verified.reason === 'expired'
        ? 'api_token_expired'
        : 'api_token_invalid';
    return { kind: 'deny401', error };
  }
  const decision = decideApiTokenAuth({
    method: opts.method,
    pathname: opts.pathname,
    scopes: verified.token.scopes,
  });
  if (decision.kind === 'deny403') {
    return {
      kind: 'deny403',
      error: 'api_token_scope_forbidden',
      requiredScopes: decision.requiredScopes,
    };
  }
  return {
    kind: 'allow',
    token: verified.token,
    authSessionId: apiTokenAuthSessionId(verified.token.id),
    allowOwnerActor: decision.allowOwnerActor,
  };
}

export function resolveApiTokenRequestGate(opts: {
  method: string;
  pathname: string;
  authorizationHeader: string | string[] | undefined;
  tokensPath?: string;
  now?: () => number;
}): ApiTokenRequestGateResult {
  const bearer = extractBearerToken(opts.authorizationHeader);
  if (bearer === undefined) return { kind: 'none' };
  const verified = verifyApiToken(bearer, { tokensPath: opts.tokensPath, now: opts.now });
  return gateFromVerifiedResult(verified, {
    method: opts.method,
    pathname: opts.pathname,
    treatStoreErrorAs503: false,
  });
}

/**
 * Async variant used in multi-replica (`primary`) mode when scoped API tokens
 * are backed by a durable cluster store. Preserves identical fail-closed auth
 * decisions while surfacing durable storage outages as 503 so clients can retry.
 */
export async function resolveApiTokenRequestGateAsync(opts: {
  method: string;
  pathname: string;
  authorizationHeader: string | string[] | undefined;
  backend?: ApiTokenBackend;
  tokensPath?: string;
  now?: () => number;
}): Promise<ApiTokenRequestGateResult> {
  if (!opts.backend) {
    return resolveApiTokenRequestGate(opts);
  }
  const bearer = extractBearerToken(opts.authorizationHeader);
  if (bearer === undefined) return { kind: 'none' };
  let verified: VerifyApiTokenResult;
  try {
    verified = await opts.backend.verify(bearer);
  } catch {
    verified = { ok: false, reason: 'store_error' };
  }
  return gateFromVerifiedResult(verified, {
    method: opts.method,
    pathname: opts.pathname,
    treatStoreErrorAs503: true,
  });
}

async function readSmallJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error('body_too_large');
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('json_object_required');
  }
  return parsed as Record<string, unknown>;
}

function isStoreUnavailableError(err: unknown): boolean {
  return Boolean(
    err
    && typeof err === 'object'
    && (err as { code?: unknown }).code === 'store_unavailable',
  );
}

/**
 * Legacy-owner-only HTTP management endpoints for API tokens:
 * - `GET    /api/tokens`
 * - `POST   /api/tokens`
 * - `DELETE /api/tokens/:id`
 *
 * Returns `true` when the request matched `/api/tokens` or `/api/tokens/*` and
 * a response was written.
 */
export async function handleDashboardApiTokensRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: {
    legacyOwner: boolean;
    csrfValid: () => boolean;
    backend?: ApiTokenBackend;
    tokensPath?: string;
    onRevoked?: (tokenId: string) => void | Promise<void>;
    now?: () => number;
  },
): Promise<boolean> {
  const isCollection = url.pathname === '/api/tokens';
  const itemMatch = !isCollection ? /^\/api\/tokens\/([^/]+)$/.exec(url.pathname) : null;
  if (!isCollection && !itemMatch) return false;

  res.setHeader('cache-control', 'no-store');
  if (!deps.legacyOwner) {
    jsonRes(res, 403, { ok: false, error: 'host_admin_required' });
    return true;
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (isCollection && method === 'GET') {
    try {
      const tokens = deps.backend
        ? await deps.backend.list()
        : listApiTokens({ tokensPath: deps.tokensPath, now: deps.now });
      jsonRes(res, 200, { ok: true, tokens, supportedScopes: [...API_TOKEN_SCOPES] });
    } catch (err: any) {
      const status = deps.backend && isStoreUnavailableError(err) ? 503 : 500;
      jsonRes(res, status, { ok: false, error: 'token_store_unavailable', message: err?.message ?? 'failed to load tokens' });
    }
    return true;
  }

  if (isCollection && method === 'POST') {
    if (!deps.csrfValid()) return true;
    let body: Record<string, unknown>;
    try {
      body = await readSmallJsonObject(req);
    } catch (err: any) {
      const status = err?.message === 'body_too_large' ? 413 : 400;
      jsonRes(res, status, { ok: false, error: err?.message === 'body_too_large' ? 'body_too_large' : 'bad_json' });
      return true;
    }
    try {
      const ttlInput = Object.hasOwn(body, 'ttl') ? body.ttl : body.ttlMs;
      const created = deps.backend
        ? await deps.backend.create({
            name: String(body.name ?? ''),
            scopes: body.scopes,
            ttl: ttlInput,
          })
        : createApiToken({
            name: String(body.name ?? ''),
            scopes: body.scopes,
            ttl: ttlInput,
            tokensPath: deps.tokensPath,
            now: deps.now,
          });
      jsonRes(res, 201, { ok: true, token: created.token, record: created.record });
    } catch (err: any) {
      if (isStoreUnavailableError(err)) {
        jsonRes(res, 503, { ok: false, error: 'token_store_unavailable', message: err?.message ?? 'token store unavailable' });
      } else {
        jsonRes(res, 400, { ok: false, error: 'invalid_token_request', message: err?.message ?? 'invalid token request' });
      }
    }
    return true;
  }

  if (itemMatch && method === 'DELETE') {
    if (!deps.csrfValid()) return true;
    let tokenId: string;
    try {
      tokenId = decodeURIComponent(itemMatch[1]);
    } catch {
      jsonRes(res, 400, { ok: false, error: 'invalid_token_id', message: 'invalid token id' });
      return true;
    }
    try {
      const result = deps.backend
        ? await deps.backend.revoke(tokenId)
        : revokeApiToken({ id: tokenId, tokensPath: deps.tokensPath, now: deps.now });
      if (!result.found) {
        jsonRes(res, 404, { ok: false, error: 'token_not_found', id: tokenId });
        return true;
      }
      // alreadyRevoked must publish too: an earlier attempt may have changed the
      // token record but failed before its durable cluster-revocation intent.
      try {
        await deps.onRevoked?.(tokenId);
      } catch {
        jsonRes(res, 503, { ok: false, error: 'revocation_sync_unavailable', id: tokenId });
        return true;
      }
      jsonRes(res, 200, { ok: true, ...result });
    } catch (err: any) {
      if (isStoreUnavailableError(err)) {
        jsonRes(res, 503, { ok: false, error: 'token_store_unavailable', id: tokenId, message: err?.message ?? 'token store unavailable' });
      } else {
        jsonRes(res, 400, { ok: false, error: 'invalid_token_id', message: err?.message ?? 'invalid token id' });
      }
    }
    return true;
  }

  jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
  return true;
}
