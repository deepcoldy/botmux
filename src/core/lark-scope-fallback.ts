/**
 * Short-lived memory of a platform app's definite scope capability refusal.
 *
 * This is not a tenant scope list and never persists to disk. It connects the
 * scoped authorization response to a later identity lookup, whose wire protocol
 * intentionally carries no operation scopes. Expiry makes us probe the platform
 * again after an administrator may have enabled the scope.
 */
import { isValidLarkScopeSyntax } from '../utils/lark-scope-catalog.js';
import { larkScopeSatisfies } from '../utils/lark-scope-match.js';
import { readCliAuthEpoch } from '../services/cli-auth-epoch.js';
import { activePlatformCredentialBindingKey } from './platform-credential-source.js';

export const PLATFORM_SCOPE_FALLBACK_TTL_MS = 5 * 60_000;
const MAX_REMEMBERED_FALLBACKS = 1_000;
const MAX_SCOPES = 100;

export interface PlatformScopeFallbackSelector {
  /** Canonical bound platform URL; an unbound host has no fallback to remember. */
  platformUrl: string | undefined;
  appId: string;
  /** App-scoped identity used by local token lookup. */
  openId?: string;
  /** Tenant-stable identity used when a delegated caller has no local open_id. */
  unionId?: string;
}

export interface PlatformScopeFallback {
  /** Every scope requested by the original operation, not only the rejected subset. */
  requestedScopes: readonly string[];
  notEnabledScopes: readonly string[];
  expiresAt: number;
}

interface Entry extends PlatformScopeFallback {
  key: string;
  person: string;
  bindingKey?: string;
  openId?: string;
  unionId?: string;
  openEpoch?: number;
  unionEpoch?: number;
}

const recent = new Map<string, Entry>();

function normalizeUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

function personKey(selector: PlatformScopeFallbackSelector): string | undefined {
  if (!selector.platformUrl) return undefined;
  const person = selector.openId ? `open:${selector.openId}` : selector.unionId ? `union:${selector.unionId}` : '';
  if (!person) return undefined;
  return JSON.stringify([normalizeUrl(selector.platformUrl), selector.appId, person]);
}

function publicScopes(scopes: readonly string[]): string[] {
  return [...new Set(scopes.filter(scope => typeof scope === 'string'
    && scope.length <= 256 && isValidLarkScopeSyntax(scope)))].slice(0, MAX_SCOPES).sort();
}

function entryKey(person: string, requestedScopes: readonly string[]): string {
  return JSON.stringify([person, requestedScopes]);
}

function publicEntry(entry: Entry): PlatformScopeFallback {
  return { requestedScopes: entry.requestedScopes, notEnabledScopes: entry.notEnabledScopes, expiresAt: entry.expiresAt };
}

function prune(now: number): void {
  for (const [key, entry] of recent) if (entry.expiresAt <= now) recent.delete(key);
  while (recent.size >= MAX_REMEMBERED_FALLBACKS) {
    const oldest = recent.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    recent.delete(oldest);
  }
}

export function rememberPlatformScopeFallback(
  selector: PlatformScopeFallbackSelector,
  requestedScopes: readonly string[],
  notEnabledScopes: readonly string[],
  now = Date.now(),
): void {
  const person = personKey(selector);
  const requested = publicScopes(requestedScopes);
  const rejected = publicScopes(notEnabledScopes);
  if (!person || requested.length === 0 || rejected.length === 0) return;
  const key = entryKey(person, requested);
  recent.delete(key);
  prune(now);
  recent.set(key, {
    key,
    person,
    requestedScopes: requested,
    notEnabledScopes: rejected,
    expiresAt: now + PLATFORM_SCOPE_FALLBACK_TTL_MS,
    bindingKey: activePlatformCredentialBindingKey(selector.platformUrl),
    ...(selector.openId ? { openId: selector.openId, openEpoch: readCliAuthEpoch(selector.openId) } : {}),
    ...(selector.unionId ? { unionId: selector.unionId, unionEpoch: readCliAuthEpoch(selector.unionId) } : {}),
  });
}

/** Every distinct recently refused operation for this person. A later scope-B
 * refusal must not erase the still-usable local route for scope A. */
export function activePlatformScopeFallbacks(
  selector: PlatformScopeFallbackSelector,
  now = Date.now(),
): PlatformScopeFallback[] {
  const person = personKey(selector);
  if (!person) return [];
  const active: PlatformScopeFallback[] = [];
  const bindingKey = activePlatformCredentialBindingKey(selector.platformUrl);
  for (const [key, entry] of recent) {
    if (entry.person !== person) continue;
    const authorityCurrent = entry.bindingKey === bindingKey
      && (entry.openEpoch === undefined || entry.openEpoch === readCliAuthEpoch(entry.openId!))
      && (entry.unionEpoch === undefined || entry.unionEpoch === readCliAuthEpoch(entry.unionId!));
    if (entry.expiresAt <= now || !authorityCurrent) recent.delete(key);
    else active.push(publicEntry(entry));
  }
  return active;
}

/** Singular convenience for diagnostics and tests that remember one request. */
export function activePlatformScopeFallback(
  selector: PlatformScopeFallbackSelector,
  now = Date.now(),
): PlatformScopeFallback | undefined {
  return activePlatformScopeFallbacks(selector, now)[0];
}

/** Forget one covered operation, or every operation for this person when omitted. */
export function forgetPlatformScopeFallback(
  selector: PlatformScopeFallbackSelector,
  fallback?: Pick<PlatformScopeFallback, 'requestedScopes'>,
): void {
  const person = personKey(selector);
  if (!person) return;
  if (fallback) {
    recent.delete(entryKey(person, publicScopes(fallback.requestedScopes)));
    return;
  }
  for (const [key, entry] of recent) if (entry.person === person) recent.delete(key);
}

export function samePlatformScopeFallback(a: PlatformScopeFallback, b: PlatformScopeFallback): boolean {
  return a.expiresAt === b.expiresAt
    && a.requestedScopes.length === b.requestedScopes.length
    && a.requestedScopes.every((scope, index) => scope === b.requestedScopes[index]);
}

/** Unknown metadata is not proof of coverage. Only the explicit, proven legacy
 * aliases in lark-scope-match are accepted beyond exact equality. */
export function scopesCover(required: readonly string[], granted: readonly string[] | undefined): boolean {
  return granted !== undefined && required.every(scope => granted.some(candidate => larkScopeSatisfies(scope, candidate)));
}

/** @internal test-only */
export function __resetPlatformScopeFallbackForTest(): void {
  recent.clear();
}
