/**
 * Machine-auth client for the central platform's authorization request.
 *
 * When a governed command is refused for a missing credential or a missing
 * machine consent, the daemon asks the platform (`POST /v1/machine/credential-request`)
 * to send the person ONE authorization card. The platform works out what the
 * person lacks on this machine, stores the request and delivers the card itself
 * (a direct message from the platform bot). The daemon never builds, receives or
 * relays a link: the response carries only a status.
 *
 * Shape mirrors `credential-grant-client.ts`: binding + http are injectable so
 * the client is testable without a platform, and it never throws.
 */
import { getJson, postJson } from './platform-http.js';
import { readPlatformBinding, readPlatformBindingByUrl } from './binding.js';
import { parseHostedTurnConsent, withHardTimeout, type HostedTurnConsent } from './credential-grant-client.js';
import type { TriggerUserAuthTool } from '../services/trigger-user-auth.js';
import { isValidLarkScopeSyntax } from '../utils/lark-scope-catalog.js';

export const CREDENTIAL_REQUEST_PATH = '/v1/machine/credential-request';
/** One request only: a retry after a timeout can deliver the card twice. */
const REQUEST_TIMEOUT_MS = 10_000;

/** Auxiliary delivery hints only. The platform's authenticated HostedTurn
 * remains authoritative for the chat, sender and permitted delivery location. */
export interface CredentialRequestReplyAnchor {
  replyToMessageId?: string;
  rootMessageId?: string;
  replyInThread?: boolean;
}

export interface CredentialRequest {
  /** Tenant-stable id of the person the card is for (resolved by the daemon). */
  unionId: string;
  /** The bot (Feishu app) on whose behalf the command ran. */
  appId: string;
  /** Every platform-backed tool the bot runs as the person. */
  tools: readonly TriggerUserAuthTool[];
  /** Extra lark-cli scopes the command needs on top of the person's grant. */
  scopes?: readonly string[];
  /** Hosted source binding and exact platform selection are additive for direct bots. */
  sessionId?: string;
  turnId?: string;
  platformUrl?: string;
  /** Optional inbound-message position for a platform-delivered conversation card. */
  replyAnchor?: CredentialRequestReplyAnchor;
  /** Direct Bot: suppress the platform DM only when its caller will deliver the
   * request-bound card itself. An explicit false retries the same deduped request
   * with the platform DM as fallback. */
  skipDm?: boolean;
}

export interface CredentialRequestMetadata {
  requestId?: string;
  /** Same-origin, canonical /credentials?request=<id> URL. It never contains a
   * token or credential, including when the platform response added parameters. */
  authorizeUrl?: string;
  expiresAt?: number;
  turnGrantId?: string;
  hostedTurn?: HostedTurnConsent;
}

export type CredentialRequestOutcome =
  /** The person lacks nothing on this machine; no card was sent. */
  | ({ status: 'ready' } & CredentialRequestMetadata)
  /** The platform sent the card (`deduped`: an earlier card still covers this). */
  | ({ status: 'sent'; deduped: boolean } & CredentialRequestMetadata)
  /** The platform could not deliver the card; its request is kept. */
  | ({ status: 'undeliverable'; detail: string } & CredentialRequestMetadata);

export type CredentialRequestFailure =
  | { ok: false; reason: 'unbound' }
  /** The platform does not have the endpoint (any 404). */
  | { ok: false; reason: 'not_deployed' }
  /** Several cards were already sent to this person today; nothing was sent. */
  | { ok: false; reason: 'request_cap' }
  /** The platform app has not enabled these scopes; the whole request was rejected atomically. */
  | { ok: false; reason: 'scope_not_enabled'; notEnabledScopes: string[] }
  | { ok: false; reason: 'failed'; detail: string; writeOutcomeUnknown?: true };

export type CredentialRequestResult = ({ ok: true } & CredentialRequestOutcome) | CredentialRequestFailure;

export interface CredentialRequestClientOptions {
  binding?: { platformUrl: string; machineToken: string; machineId: string } | null;
  timeoutMs?: number;
  http?: { post: typeof postJson; get?: typeof getJson };
}

export const CREDENTIAL_REQUEST_STATUS_PATH = (requestId: string) =>
  `${CREDENTIAL_REQUEST_PATH}/${encodeURIComponent(requestId)}/status`;

/** Build the only authorization URL a direct Bot may put on its in-place card.
 * The request id is public routing state, not an OAuth token or a credential. */
export function credentialRequestAuthorizeUrl(requestId: string, platformUrl: string): string {
  const url = new URL('/credentials', new URL(platformUrl).origin);
  url.searchParams.set('request', requestId);
  return url.toString();
}

function parseAuthorizeUrl(raw: unknown, requestId: unknown, platformUrl: string): string | null | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || typeof requestId !== 'string') return null;
  try {
    const candidate = new URL(raw);
    const binding = new URL(platformUrl);
    if (candidate.origin !== binding.origin || candidate.pathname !== '/credentials'
      || candidate.username || candidate.password || candidate.hash
      || candidate.searchParams.get('request') !== requestId) return null;
    // Canonicalize rather than forwarding any additional platform query values.
    return credentialRequestAuthorizeUrl(requestId, platformUrl);
  } catch { return null; }
}

export type CredentialRequestStatus = 'pending' | 'ready' | 'expired' | 'cancelled';
export type CredentialRequestStatusResult =
  | { ok: true; requestId: string; status: CredentialRequestStatus; expiresAt: number }
  | { ok: false; reason: 'unbound' | 'not_deployed' }
  | { ok: false; reason: 'failed'; detail: string };

/** Machine-auth status lookup. Any 404 means an old platform without the new
 * status endpoint, so callers stop polling and retain their legacy behavior. */
export async function getCredentialRequestStatus(
  requestId: string,
  opts: CredentialRequestClientOptions & { platformUrl?: string } = {},
): Promise<CredentialRequestStatusResult> {
  try {
    if (!/^[A-Za-z0-9._:-]{1,200}$/.test(requestId)) {
      return { ok: false, reason: 'failed', detail: 'invalid requestId' };
    }
    const binding = resolveBinding(opts, opts.platformUrl);
    if (!binding) return { ok: false, reason: 'unbound' };
    const url = `${binding.platformUrl.replace(/\/+$/, '')}${CREDENTIAL_REQUEST_STATUS_PATH(requestId)}`;
    new URL(url);
    const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const get = opts.http?.get ?? getJson;
    const response = await withHardTimeout(signal => get(url, {
      headers: { authorization: `Bearer ${binding.machineToken}` },
      timeoutMs, freshConnection: true, signal,
    }), timeoutMs);
    if (response.status === 404) return { ok: false, reason: 'not_deployed' };
    const rec = (response.json && typeof response.json === 'object' ? response.json : {}) as Record<string, unknown>;
    const error = typeof rec.error === 'string' ? rec.error : '';
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, reason: 'failed', detail: `http ${response.status}${error ? ` ${error}` : ''}` };
    }
    if (rec.ok !== true || rec.requestId !== requestId
      || !['pending', 'ready', 'expired', 'cancelled'].includes(String(rec.status))
      || typeof rec.expiresAt !== 'number' || !Number.isSafeInteger(rec.expiresAt) || rec.expiresAt <= 0) {
      return { ok: false, reason: 'failed', detail: 'invalid status response' };
    }
    return { ok: true, requestId, status: rec.status as CredentialRequestStatus, expiresAt: rec.expiresAt };
  } catch (error) {
    return { ok: false, reason: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
}

function resolveBinding(opts: CredentialRequestClientOptions, platformUrl?: string) {
  if (opts.binding !== undefined) return opts.binding;
  const b = platformUrl === undefined ? readPlatformBinding() : readPlatformBindingByUrl(platformUrl);
  return b ? { platformUrl: b.platformUrl, machineToken: b.machineToken, machineId: b.machineId } : null;
}

const MAX_NOT_ENABLED_SCOPES = 100;
const MAX_SCOPE_NAME_LENGTH = 256;

/** Only the platform's definite capability answer can authorize a local fallback.
 * Unknown scopes are allowed here (the public scope catalog grows independently),
 * but malformed or oversized wire values are never propagated to OAuth. */
function notEnabledScopesOf(rec: Record<string, unknown>): string[] {
  const raw = rec.notEnabledScopes === undefined ? rec.scopes : rec.notEnabledScopes;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_NOT_ENABLED_SCOPES) return [];
  const scopes: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== 'string' || value.length > MAX_SCOPE_NAME_LENGTH || !isValidLarkScopeSyntax(value)) return [];
    if (!seen.has(value)) {
      seen.add(value);
      scopes.push(value);
    }
  }
  return scopes;
}

function classify(status: number, json: unknown): CredentialRequestFailure {
  const rec = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const error = typeof rec.error === 'string' ? rec.error : '';
  // The platform never answers a request with 404 itself, so any 404 is a
  // platform without this endpoint.
  if (status === 404) return { ok: false, reason: 'not_deployed' };
  if (status === 429 && error === 'request_cap') return { ok: false, reason: 'request_cap' };
  if (status === 409 && error === 'scope_not_enabled') {
    const notEnabledScopes = notEnabledScopesOf(rec);
    if (notEnabledScopes.length > 0) return { ok: false, reason: 'scope_not_enabled', notEnabledScopes };
  }
  return { ok: false, reason: 'failed', detail: `http ${status}${error ? ` ${error}` : ''}`,
    ...(status >= 500 ? {writeOutcomeUnknown:true as const} : {}) };
}

/**
 * Ask the platform to send the person an authorization card. Never throws.
 */
export async function requestCredentialAuthorization(
  req: CredentialRequest,
  opts: CredentialRequestClientOptions = {},
): Promise<CredentialRequestResult> {
  try {
    return await requestInner(req, opts);
  } catch (e) {
    return { ok: false, reason: 'failed', detail: e instanceof Error ? e.message : String(e) };
  }
}

function responseMetadata(rec: Record<string, unknown>, platformUrl: string): CredentialRequestMetadata | null {
  const hostedTurn = parseHostedTurnConsent(platformUrl, rec.hostedTurn);
  if (hostedTurn === null) return null;
  const authorizeUrl = parseAuthorizeUrl(rec.authorizeUrl, rec.requestId, platformUrl);
  if (authorizeUrl === null) return null;
  if (rec.requestId !== undefined
    && (typeof rec.requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(rec.requestId))) return null;
  if (rec.expiresAt !== undefined
    && (typeof rec.expiresAt !== 'number' || !Number.isSafeInteger(rec.expiresAt) || rec.expiresAt <= 0)) return null;
  if (rec.turnGrantId !== undefined
    && (typeof rec.turnGrantId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(rec.turnGrantId))) return null;
  if (hostedTurn && rec.turnGrantId !== undefined && rec.turnGrantId !== hostedTurn.turnGrantId) return null;
  return {
    ...(rec.requestId !== undefined ? { requestId: rec.requestId as string } : {}),
    ...(authorizeUrl ? { authorizeUrl } : {}),
    ...(rec.expiresAt !== undefined ? { expiresAt: rec.expiresAt as number } : {}),
    ...((hostedTurn ?? rec.turnGrantId !== undefined)
      ? { turnGrantId: hostedTurn?.turnGrantId ?? rec.turnGrantId as string } : {}),
    ...(hostedTurn ? { hostedTurn } : {}),
  };
}

async function requestInner(req: CredentialRequest, opts: CredentialRequestClientOptions): Promise<CredentialRequestResult> {
  const binding = resolveBinding(opts, req.platformUrl);
  if (!binding) return { ok: false, reason: 'unbound' };
  const http = opts.http ?? { post: postJson };
  const url = `${binding.platformUrl.replace(/\/+$/, '')}${CREDENTIAL_REQUEST_PATH}`;
  const validMessageId = (value: unknown): value is string =>
    typeof value === 'string' && /^om_[A-Za-z0-9_-]{1,200}$/.test(value);
  const replyToMessageId = validMessageId(req.replyAnchor?.replyToMessageId)
    ? req.replyAnchor.replyToMessageId : undefined;
  const rootMessageId = validMessageId(req.replyAnchor?.rootMessageId)
    ? req.replyAnchor.rootMessageId : undefined;
  const body: Record<string, unknown> = {
    unionId: req.unionId,
    appId: req.appId,
    tools: req.tools,
    ...(req.scopes?.length ? { scopes: req.scopes } : {}),
    ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
    ...(req.turnId !== undefined ? { turnId: req.turnId } : {}),
    ...(typeof req.skipDm === 'boolean' ? { skipDm: req.skipDm } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(rootMessageId ? { rootMessageId } : {}),
    ...((replyToMessageId ?? rootMessageId) && typeof req.replyAnchor?.replyInThread === 'boolean'
      ? { replyInThread: req.replyAnchor.replyInThread } : {}),
    machineId: binding.machineId,
  };
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  new URL(url); // A malformed binding fails before dispatch.
  let response: Awaited<ReturnType<typeof postJson>>;
  try {
    response = await withHardTimeout(signal => http.post(url, body, {
      headers: { authorization: `Bearer ${binding.machineToken}` },
      timeoutMs, freshConnection: true, signal,
    }), timeoutMs);
  } catch (error) {
    return {ok:false,reason:'failed',detail:error instanceof Error ? error.message : String(error),writeOutcomeUnknown:true};
  }
  const {status,json}=response;
  if (status < 200 || status >= 300) return classify(status, json);
  const rec = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  if (rec.ok !== true) return { ok: false, reason: 'failed', detail: 'ok flag missing',writeOutcomeUnknown:true };
  const metadata = responseMetadata(rec, binding.platformUrl);
  if (!metadata) return { ok: false, reason: 'failed', detail: 'invalid response metadata',writeOutcomeUnknown:true };
  switch (rec.status) {
    case 'ready': return { ok: true, status: 'ready', ...metadata };
    case 'sent':
      return { ok: true, status: 'sent', deduped: rec.deduped === true, ...metadata };
    case 'undeliverable': return { ok: true, status: 'undeliverable', detail: typeof rec.detail === 'string' ? rec.detail : '', ...metadata };
    default: return { ok: false, reason: 'failed', detail: 'unknown status',writeOutcomeUnknown:true };
  }
}
