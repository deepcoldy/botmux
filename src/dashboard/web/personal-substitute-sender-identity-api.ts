import type { SubstituteTarget } from '../../bot-registry.js';

export const SENDER_IDENTITY_CONTACT_SCOPE = 'contact:user.id:readonly';

export type SenderIdentityQueryKind = 'openId' | 'email' | 'mobile' | 'name';

export interface SenderIdentityQuery {
  kind: SenderIdentityQueryKind;
  value: string;
}

export type SenderIdentityResolutionReason =
  | 'cross_app_open_id'
  | 'not_visible'
  | 'resolve_failed'
  | 'unresolvable'
  | 'ambiguous'
  | 'permission_denied'
  | 'name_search_unsupported';

/** Response fields used by the sender picker. email/mobile and the structured
 * permission metadata are optional so older daemons remain compatible. */
export interface SenderIdentityResolution {
  input?: string;
  ok?: boolean;
  openId?: string;
  unionId?: string;
  name?: string;
  email?: string;
  mobile?: string;
  avatarUrl?: string;
  reason?: SenderIdentityResolutionReason;
  detail?: string;
  code?: string | number;
  requiredScopes?: string[];
  missingScopes?: string[];
}

export type SenderIdentityResolveResult =
  | { ok: true; resolution: SenderIdentityResolution }
  | {
      ok: false;
      error: string;
      status?: number;
      detail?: string;
      code?: string | number;
      requiredScopes?: string[];
      missingScopes?: string[];
    };

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]+$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MOBILE_RE = /^(?:\+\d{6,15}|1\d{10})$/;

export function isSenderOpenId(value: string): boolean {
  return OPEN_ID_RE.test(value);
}

/** Keep the controlled value lossless for every meaningful entry while making
 * duplicate OU chips and duplicate resolver calls impossible. */
export function normalizeSenderOpenIds(values: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const value = raw.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/** Match the daemon's allowed-user classification exactly. In particular, a
 * mobile is deliberately sent in target.email: resolveAllowedUsersWithMap
 * classifies the raw value and routes it to batch_get_id.mobiles itself. */
export function parseSenderIdentityQuery(raw: string): SenderIdentityQuery | null {
  const value = raw.trim();
  if (!value) return null;
  if (isSenderOpenId(value)) return { kind: 'openId', value };
  if (EMAIL_RE.test(value)) return { kind: 'email', value };
  if (MOBILE_RE.test(value.replace(/[\s-]/g, ''))) return { kind: 'mobile', value };
  return { kind: 'name', value };
}

export function senderIdentityTargetForQuery(query: SenderIdentityQuery): SubstituteTarget {
  if (query.kind === 'openId') return { openId: query.value };
  if (query.kind === 'name') return { name: query.value };
  return { email: query.value };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function optionalCode(value: unknown): string | number | undefined {
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}

function optionalScopes(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const scopes = value.filter((scope): scope is string => typeof scope === 'string' && !!scope.trim());
  return scopes.length ? scopes : undefined;
}

function parseResolution(raw: unknown): SenderIdentityResolution {
  const value = record(raw);
  const reason = optionalString(value.reason) as SenderIdentityResolutionReason | undefined;
  return {
    ...(optionalString(value.input) ? { input: optionalString(value.input) } : {}),
    ...(typeof value.ok === 'boolean' ? { ok: value.ok } : {}),
    ...(optionalString(value.openId) ? { openId: optionalString(value.openId) } : {}),
    ...(optionalString(value.unionId) ? { unionId: optionalString(value.unionId) } : {}),
    ...(optionalString(value.name) ? { name: optionalString(value.name) } : {}),
    ...(optionalString(value.email) ? { email: optionalString(value.email) } : {}),
    ...(optionalString(value.mobile) ? { mobile: optionalString(value.mobile) } : {}),
    ...(optionalString(value.avatarUrl) ? { avatarUrl: optionalString(value.avatarUrl) } : {}),
    ...(reason ? { reason } : {}),
    ...(optionalString(value.detail) ? { detail: optionalString(value.detail) } : {}),
    ...(optionalCode(value.code) !== undefined ? { code: optionalCode(value.code) } : {}),
    ...(optionalScopes(value.requiredScopes) ? { requiredScopes: optionalScopes(value.requiredScopes) } : {}),
    ...(optionalScopes(value.missingScopes) ? { missingScopes: optionalScopes(value.missingScopes) } : {}),
  };
}

/** Resolve through the selected Bot; this never persists or rewrites the list. */
export async function resolveSenderIdentity(
  targetBotAppId: string,
  query: SenderIdentityQuery,
  fetcher: typeof fetch = fetch,
): Promise<SenderIdentityResolveResult> {
  try {
    const response = await fetcher(`/api/bots/${encodeURIComponent(targetBotAppId)}/substitute-targets/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: senderIdentityTargetForQuery(query) }),
    });
    const body = record(await response.json().catch(() => ({})));
    if (!response.ok) {
      const detail = optionalString(body.detail);
      const error = optionalString(body.error) ?? `HTTP ${response.status}`;
      return {
        ok: false,
        error: `HTTP ${response.status}: ${error}`,
        status: response.status,
        ...(detail ? { detail } : {}),
        ...(optionalCode(body.code) !== undefined ? { code: optionalCode(body.code) } : {}),
        ...(optionalScopes(body.requiredScopes) ? { requiredScopes: optionalScopes(body.requiredScopes) } : {}),
        ...(optionalScopes(body.missingScopes) ? { missingScopes: optionalScopes(body.missingScopes) } : {}),
      };
    }
    const resolution = parseResolution(body.resolution);
    // An exact successful query is verified evidence for this display field,
    // even when an older daemon does not echo it in the profile projection.
    if (resolution.ok === true && query.kind === 'email' && !resolution.email) resolution.email = query.value;
    if (resolution.ok === true && query.kind === 'mobile' && !resolution.mobile) resolution.mobile = query.value;
    return { ok: true, resolution };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function permissionMetadata(result: SenderIdentityResolveResult): {
  detail?: string;
  code?: string | number;
  requiredScopes?: string[];
  missingScopes?: string[];
  status?: number;
} {
  return result.ok ? result.resolution : result;
}

/** Current daemons collapse batch_get_id scope failures to resolve_failed.
 * Treat that case as permission-possible (the UI wording is conditional), while
 * also understanding newer structured permission responses. */
export function senderIdentityNeedsContactScopeGuidance(
  result: SenderIdentityResolveResult,
  query: SenderIdentityQuery,
): boolean {
  const metadata = permissionMetadata(result);
  const scopes = [...metadata.requiredScopes ?? [], ...metadata.missingScopes ?? []];
  const text = [metadata.detail, result.ok ? undefined : result.error, metadata.code]
    .filter(value => value !== undefined).join(' ').toLowerCase();
  const explicit = scopes.includes(SENDER_IDENTITY_CONTACT_SCOPE)
    || (result.ok && result.resolution.reason === 'permission_denied')
    || /99991672|99991679|contact:user\.id:readonly|missing[_ ]scope|access denied|permission denied/.test(text);
  if (explicit) return true;
  if (query.kind === 'openId') return false;
  return (result.ok && result.resolution.reason === 'resolve_failed')
    || (!result.ok && (metadata.status === 401 || metadata.status === 403));
}
