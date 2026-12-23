/**
 * Machine-auth client for the central platform's per-turn credential grant.
 *
 * The daemon asks the platform for the CURRENT TURN'S SENDER'S short-lived tool
 * credentials (`POST /v1/machine/credential-grant`). The platform holds the
 * person's refresh credentials (authorized once on its settings page), checks
 * that the person and this machine's owner share a team and that the person
 * consented to that team, mints a short-lived token, audits the grant, and
 * returns only env variables — never a refresh credential.
 *
 * The daemon derives `unionId` from the turn's sender itself; nothing the CLI
 * runs can influence it (see docs/lark-tool-identity.md, "身份选择").
 *
 * Shape mirrors `team-agents-client.ts`: binding + http are injectable so the
 * client is testable without a platform.
 */
import { postJson } from './platform-http.js';
import { readPlatformBinding, readPlatformBindingByUrl } from './binding.js';
import { BYTEDCLI_FIRST_ATTEMPT_TIMEOUT_MS, FIRST_ATTEMPT_TIMEOUT_MS, TOTAL_BUDGET_MS } from './credential-grant-budget.js';
import { BYTEDCLI_REGION_STATES, type BytedcliGrantRegion, type BytedcliRegionState,
  type BytedcliRegionStates } from './bytedcli-grant-regions.js';
import type { TriggerUserAuthTool } from '../services/trigger-user-auth.js';

export type { BytedcliGrantRegion } from './bytedcli-grant-regions.js';

export interface HostedTurnConsent {
  turnGrantId: string;
  authorizeUrl: string;
  expiresAt: number;
}

export interface CredentialGrantRequest {
  tool: TriggerUserAuthTool;
  /** Tenant-stable id of the turn's sender (resolved by the daemon). */
  unionId: string;
  /** The bot (Feishu app) on whose behalf the turn runs — audit only. */
  appId: string;
  sessionId: string;
  turnId?: string;
  /** Exact incremental scopes this turn needs. Lark only; never silently
   * substituted by the platform's default OAuth bucket. */
  requiredScopes?: readonly string[];
  /** Exact hosted platform origin; never inferred from the primary binding. */
  platformUrl?: string;
  /** bytedcli only. Defaults to all supported partitions. */
  cloudJwtRegions?: readonly BytedcliGrantRegion[];
}

export interface CredentialGrant {
  /** Optional actual scopes of the returned Lark token, never requested scopes. */
  grantedScopes?: string[];
  tool: TriggerUserAuthTool;
  unionId: string;
  /** Env entries the identity wrapper publishes for this turn. Keys are
   *  allow-listed per tool (see {@link GRANT_VARIABLE_KEYS}). */
  variables: Record<string, string>;
  /** Epoch ms after which the variables must not be used. */
  expiresAt: number;
  /**
   * bytedcli only: the partitions the platform says it tried to mint (its
   * answer to {@link CLOUD_JWT_REGIONS_FIELD}). Absent when the platform did not
   * answer it — one that predates regional tokens — so a region missing from
   * {@link variables} can be told apart from one the platform could not mint.
   */
  cloudJwtRegions?: BytedcliGrantRegion[];
  cloudJwtRegionStates?: BytedcliRegionStates;
  /** Who the platform issued for, from its directory. Absent when it could not tell. */
  person?: { name?: string; email?: string };
}

export type CredentialGrantFailure =
  | { ok: false; reason: 'unbound' }
  | { ok: false; reason: 'network'; error: string }
  /** The person has not authorized this tool on the platform (or must redo it). */
  | { ok: false; reason: 'not_authorized'; authorizeUrl?: string; error: string }
  /** Authorized, but not for the team this machine's owner shares with them. */
  | { ok: false; reason: 'consent_missing'; authorizeUrl?: string; error: string; hostedTurn?: HostedTurnConsent }
  /** The sender and this machine's owner share no team. */
  | { ok: false; reason: 'not_teammate'; error: string }
  | { ok: false; reason: 'forbidden'; status: number; error: string }
  | { ok: false; reason: 'not_deployed'; status: number }
  | { ok: false; reason: 'rate_limited'; status: number; error: string; retryAfterMs?: number }
  | { ok: false; reason: 'unavailable'; status: number; error: string }
  | { ok: false; reason: 'client'; status: number; error: string }
  | { ok: false; reason: 'invalid_response'; error: string };

export type CredentialGrantResult = { ok: true; value: CredentialGrant } | CredentialGrantFailure;

export interface CredentialGrantClientOptions {
  binding?: { platformUrl: string; machineToken: string; machineId: string } | null;
  /** First attempt's budget (default {@link FIRST_ATTEMPT_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** Hard cap across the first attempt and its one retry (default {@link TOTAL_BUDGET_MS}). */
  totalBudgetMs?: number;
  http?: { post: typeof postJson };
  /** Strict broker requests own transport cleanup until this operation ends. */
  signal?: AbortSignal;
}

/**
 * A bytedcli grant names the requested ByteCloud partitions in
 * {@link CLOUD_JWT_REGIONS_FIELD}, and the platform
 * returns each one it minted under these variable names.
 *
 * Asked for, not just accepted: a daemon from before these names rejects the
 * WHOLE grant when it sees a variable outside its allow-list, so a platform
 * may only send them to a daemon whose request named the regions.
 */
export const BYTEDCLI_REGIONAL_GRANT_VARIABLES = {
  i18n: 'BYTEDCLI_USER_CLOUD_JWT_I18N',
  i18nbd: 'BYTEDCLI_USER_CLOUD_JWT_I18NBD',
  tx: 'BYTEDCLI_USER_CLOUD_JWT_TX',
  cn: 'BYTEDCLI_USER_CLOUD_JWT_CN',
} as const satisfies Record<BytedcliGrantRegion, string>;
const BYTEDCLI_GRANT_REGIONS = Object.keys(BYTEDCLI_REGIONAL_GRANT_VARIABLES) as BytedcliGrantRegion[];
const REGIONAL_GRANT_VARIABLE_SET: ReadonlySet<string> = new Set(Object.values(BYTEDCLI_REGIONAL_GRANT_VARIABLES));
/** Request field naming the partitions a bytedcli grant should cover, and the
 *  response field in which the platform says which ones it tried. */
export const CLOUD_JWT_REGIONS_FIELD = 'cloudJwtRegions';

/** Env keys a grant may carry, per tool. Anything else is rejected: the
 *  platform must not be able to inject arbitrary environment into a session. */
export const GRANT_VARIABLE_KEYS: Record<TriggerUserAuthTool, { required: readonly string[]; optional: readonly string[] }> = {
  'lark-cli': {
    required: ['LARKSUITE_CLI_APP_ID', 'LARKSUITE_CLI_USER_ACCESS_TOKEN'],
    optional: [],
  },
  bytedcli: {
    required: ['BYTEDCLI_USER_CLOUD_JWT'],
    optional: ['BYTEDCLI_USER_CODE_JWT', ...Object.values(BYTEDCLI_REGIONAL_GRANT_VARIABLES)],
  },
};

/**
 * Budgets: see `credential-grant-budget.ts` for the numbers and why.
 *
 * Why a retry at all: a request that got NO answer (silent socket, reset,
 * timeout) never reached the platform's verdict; one new connection fixes the
 * common cause (a dead path under a connection the client thought was alive)
 * without making the person resend their message. An HTTP status is the
 * platform's answer and is never retried here.
 */
export { FIRST_ATTEMPT_TIMEOUT_MS, TOTAL_BUDGET_MS };
/** A retry with less time than this left is not worth starting. */
export const MIN_RETRY_BUDGET_MS = 1_000;
/** Defense in depth: a grant is a per-turn token. Whatever the platform says,
 *  never treat one as valid for longer than this. */
const MAX_GRANT_TTL_MS = 24 * 60 * 60 * 1000;
const UNION_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
export const CREDENTIAL_GRANT_PATH = '/v1/machine/credential-grant';
/** Settings page on the platform where a person authorizes / consents. */
export const PLATFORM_CREDENTIALS_PAGE = '/credentials';

function resolveBinding(opts: CredentialGrantClientOptions, platformUrl?: string) {
  if (opts.binding !== undefined) return opts.binding;
  const b = platformUrl === undefined ? readPlatformBinding() : readPlatformBindingByUrl(platformUrl);
  return b ? { platformUrl: b.platformUrl, machineToken: b.machineToken, machineId: b.machineId } : null;
}

/** Where to send a person to authorize on the platform (null when unbound). */
export function platformCredentialsUrl(opts: CredentialGrantClientOptions = {}): string | null {
  const binding = resolveBinding(opts);
  if (!binding) return null;
  return `${binding.platformUrl.replace(/\/+$/, '')}${PLATFORM_CREDENTIALS_PAGE}`;
}

function isSafeValue(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && !/[\r\n\0]/.test(v);
}

function pickVariables(tool: TriggerUserAuthTool, raw: unknown): Record<string, string> | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'variables missing';
  const rec = raw as Record<string, unknown>;
  const spec = GRANT_VARIABLE_KEYS[tool];
  const out: Record<string, string> = {};
  for (const key of spec.required) {
    if (!isSafeValue(rec[key])) return `variable ${key} missing or unsafe`;
    out[key] = rec[key] as string;
  }
  for (const key of spec.optional) {
    if (rec[key] === undefined || rec[key] === null || rec[key] === '') continue;
    if (!isSafeValue(rec[key])) {
      // A broken partition ticket costs only that partition (its calls are
      // refused as missing), not the person's default ticket with it.
      if (REGIONAL_GRANT_VARIABLE_SET.has(key)) continue;
      return `variable ${key} unsafe`;
    }
    out[key] = rec[key] as string;
  }
  const allowed = new Set<string>([...spec.required, ...spec.optional]);
  const extra = Object.keys(rec).filter(k => !allowed.has(k));
  if (extra.length) return `unexpected variables: ${extra.join(', ')}`;
  return out;
}

/** Only a link on the bound platform itself is relayed to the person; anything
 *  else (a tampered or misconfigured platform) falls back to the known page. */
function sameOriginUrl(platformUrl: string, candidate: unknown): string | undefined {
  if (typeof candidate !== 'string') return undefined;
  try {
    const a = new URL(candidate);
    const b = new URL(platformUrl);
    return a.protocol === 'https:' && a.origin === b.origin ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function parseHostedTurnConsent(platformUrl: string, raw: unknown): HostedTurnConsent | null | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const authorizeUrl = sameOriginUrl(platformUrl, rec.authorizeUrl);
  if (typeof rec.turnGrantId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(rec.turnGrantId)
    || !authorizeUrl || typeof rec.expiresAt !== 'number'
    || !Number.isSafeInteger(rec.expiresAt) || rec.expiresAt <= 0) return null;
  return { turnGrantId: rec.turnGrantId, authorizeUrl, expiresAt: rec.expiresAt };
}

function classify(status: number, json: unknown, platformUrl: string): CredentialGrantFailure {
  const rec = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const error = typeof rec.error === 'string' ? rec.error : '';
  const authorizeUrl = sameOriginUrl(platformUrl, rec.authorizeUrl);
  if (status === 429) {
    const retryAfterMs = typeof rec.retryAfterMs === 'number' ? rec.retryAfterMs : undefined;
    return { ok: false, reason: 'rate_limited', status, error: error || 'rate_limited', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  }
  if (status === 404 && error === 'credential_not_found') {
    return { ok: false, reason: 'not_authorized', error, ...(authorizeUrl ? { authorizeUrl } : {}) };
  }
  // Any other 404 is a platform without this endpoint (older build, generic
  // router 404 body or not) — not a verdict about the person.
  if (status === 404) return { ok: false, reason: 'not_deployed', status };
  if (status === 409 && error === 'credential_reauth_required') {
    return { ok: false, reason: 'not_authorized', error, ...(authorizeUrl ? { authorizeUrl } : {}) };
  }
  if (status === 403 && error === 'consent_missing') {
    const hostedTurn = parseHostedTurnConsent(platformUrl, rec.hostedTurn);
    if (hostedTurn === null) return { ok: false, reason: 'invalid_response', error: 'invalid hostedTurn' };
    return {
      ok: false,
      reason: 'consent_missing',
      error,
      ...(hostedTurn
        ? { hostedTurn, authorizeUrl: hostedTurn.authorizeUrl }
        : authorizeUrl ? { authorizeUrl } : {}),
    };
  }
  if (status === 403 && error === 'not_teammate') return { ok: false, reason: 'not_teammate', error };
  if (status === 401 || status === 403) return { ok: false, reason: 'forbidden', status, error: error || `http_${status}` };
  if (status >= 500) return { ok: false, reason: 'unavailable', status, error: error || `http_${status}` };
  return { ok: false, reason: 'client', status, error: error || `http_${status}` };
}

/** Legacy calls settle no later than `ms`, whatever the transport does, and
 *  abort the request then. The socket's own timeout is an IDLE timeout: a peer
 *  that trickles bytes never trips it, and without the abort the retry would
 *  leave the first request still running against the platform. A supplied
 *  parentSignal opts into broker resource ownership: abort at the deadline,
 *  then settle only when transport cleanup ends. */
export function withHardTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, parentSignal?: AbortSignal): Promise<T> {
  if (parentSignal) return withOwnedTimeout(run, ms, parentSignal);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`连接超时（${ms}ms）`));
    }, ms);
  });
  // Start `run` in its own microtask. `postJson` parses the URL and serializes
  // the body BEFORE its own `new Promise`, so a malformed binding (a hand-edited
  // or stale `platform.json`) throws SYNCHRONOUSLY. Racing that directly still
  // fails the attempt — the throw reaches the caller's catch, so the retry runs
  // as usual — but the race itself is never built, so `timeout` has no consumer:
  // its timer fires later as an unhandledRejection (which the daemon's guard
  // reports as a bug in this very code), the accompanying `.finally` never runs
  // so `clearTimeout` never happens, and the abort lands on an attempt that
  // already ended. Deferring `run` by one microtask turns the throw into an
  // ordinary rejection: the race consumes it and the timer is always cleared.
  const started = Promise.resolve().then(() => run(controller.signal));
  return Promise.race([started, timeout]).finally(() => clearTimeout(timer));
}

/** The broker response has its own deadline. This promise represents actual
 * transport ownership, so cancellation cannot release its slot before cleanup. */
async function withOwnedTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, parentSignal: AbortSignal): Promise<T> {
  const controller = new AbortController(); let failure: Error | undefined;
  const abort = () => { failure ??= new Error('请求已中止'); controller.abort(); };
  parentSignal.addEventListener('abort', abort, { once: true }); if (parentSignal.aborted) abort();
  const timer = setTimeout(() => { failure ??= new Error(`连接超时（${ms}ms）`); controller.abort(); }, ms);
  try {
    if (failure) throw failure;
    const result = await Promise.resolve().then(() => {
      if (failure) throw failure; return run(controller.signal);
    });
    if (failure) throw failure;
    return result;
  } finally { clearTimeout(timer); parentSignal.removeEventListener('abort', abort); }
}

/**
 * Ask the platform for this turn's credentials. Never throws.
 */
export async function requestCredentialGrant(
  req: CredentialGrantRequest,
  opts: CredentialGrantClientOptions = {},
): Promise<CredentialGrantResult> {
  try {
    return await requestCredentialGrantInner(req, opts);
  } catch (e) {
    // Honour "never throws": a broken binding file or an unexpected shape must
    // surface as a withheld identity, not take the turn down.
    return { ok: false, reason: 'network', error: e instanceof Error ? e.message : String(e) };
  }
}

async function requestCredentialGrantInner(
  req: CredentialGrantRequest,
  opts: CredentialGrantClientOptions,
): Promise<CredentialGrantResult> {
  if (opts.signal?.aborted) return { ok: false, reason: 'network', error: '请求已中止' };
  const binding = resolveBinding(opts, req.platformUrl);
  if (!binding) return { ok: false, reason: 'unbound' };
  if (!UNION_ID_RE.test(req.unionId)) {
    return { ok: false, reason: 'client', status: 0, error: 'invalid_union_id' };
  }
  if (!GRANT_VARIABLE_KEYS[req.tool]) {
    return { ok: false, reason: 'client', status: 0, error: 'unsupported_tool' };
  }
  const requiredScopes = req.requiredScopes === undefined ? undefined : [...new Set(req.requiredScopes)];
  if (requiredScopes && (req.tool !== 'lark-cli' || requiredScopes.length === 0 || requiredScopes.length > 32
      || requiredScopes.some(scope => !/^[A-Za-z0-9_.:-]{1,256}$/.test(scope)))) {
    return { ok: false, reason: 'client', status: 0, error: 'invalid_required_scopes' };
  }
  const http = opts.http ?? { post: postJson };
  const url = `${binding.platformUrl.replace(/\/+$/, '')}${CREDENTIAL_GRANT_PATH}`;
  const body: Record<string, unknown> = {
    unionId: req.unionId,
    tool: req.tool,
    appId: req.appId,
    sessionId: req.sessionId,
    ...(req.turnId ? { turnId: req.turnId } : {}),
    machineId: binding.machineId,
    // A platform that predates machine consent ignores the field and keeps
    // answering `not_teammate` for a sender outside the owner's teams.
    machineConsent: true,
    ...(requiredScopes ? { requiredScopes } : {}),
    // A platform that predates regional tokens ignores the field (it reads
    // only the fields it knows) and answers with the default token alone.
    ...(req.tool === 'bytedcli' ? { [CLOUD_JWT_REGIONS_FIELD]: req.cloudJwtRegions ?? BYTEDCLI_GRANT_REGIONS } : {}),
  };
  const firstBudget = opts.timeoutMs ?? (req.tool === 'bytedcli' ? BYTEDCLI_FIRST_ATTEMPT_TIMEOUT_MS : FIRST_ATTEMPT_TIMEOUT_MS);
  const totalBudget = opts.totalBudgetMs ?? TOTAL_BUDGET_MS;
  const deadline = Date.now() + totalBudget;
  let status = 0;
  let json: unknown;
  for (let attempt = 0; ; attempt++) {
    if (opts.signal?.aborted) return { ok: false, reason: 'network', error: '请求已中止' };
    const remaining = deadline - Date.now();
    // The retry gets the rest of the budget: it often starts a mint over on
    // another instance, and capping it at another first attempt would leave
    // the total budget unreachable.
    const timeoutMs = Math.max(1, attempt === 0
      ? Math.min(firstBudget, totalBudget)
      : remaining);
    try {
      // Always a connection of its own: grants are one per turn, so a pooled
      // keep-alive socket saves one handshake but can be one the path already
      // dropped silently — the request then waits out the whole budget with no
      // response at all, and the platform never sees it.
      const r = await withHardTimeout(signal => http.post(url, body, {
        headers: { authorization: `Bearer ${binding.machineToken}` },
        timeoutMs,
        freshConnection: true,
        signal,
      }), timeoutMs, opts.signal);
      status = r.status;
      json = r.json;
      break;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (!opts.signal?.aborted && attempt === 0 && deadline - Date.now() >= MIN_RETRY_BUDGET_MS) continue;
      return { ok: false, reason: 'network', error: attempt > 0 ? `${error} (after retry)` : error };
    }
  }
  if (status < 200 || status >= 300) return classify(status, json, binding.platformUrl);
  const rec = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  if (rec.ok !== true) return { ok: false, reason: 'invalid_response', error: 'ok flag missing' };
  if (rec.tool !== req.tool) return { ok: false, reason: 'invalid_response', error: 'tool mismatch' };
  if (rec.unionId !== req.unionId) return { ok: false, reason: 'invalid_response', error: 'unionId mismatch' };
  const now = Date.now();
  const rawExpiresAt = typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt) ? rec.expiresAt : NaN;
  if (!Number.isFinite(rawExpiresAt) || rawExpiresAt <= now) {
    return { ok: false, reason: 'invalid_response', error: 'expiresAt missing or already past' };
  }
  const expiresAt = Math.min(rawExpiresAt, now + MAX_GRANT_TTL_MS);
  const variables = pickVariables(req.tool, rec.variables);
  if (typeof variables === 'string') return { ok: false, reason: 'invalid_response', error: variables };
  let grantedScopes:string[]|undefined;
  if(req.tool==='lark-cli'&&rec.grantedScopes!==undefined){
    if(!Array.isArray(rec.grantedScopes)||rec.grantedScopes.length>1024||rec.grantedScopes.some(s=>typeof s!=='string'||!/^[A-Za-z0-9_.:-]{1,256}$/.test(s)))return{ok:false,reason:'invalid_response',error:'invalid grantedScopes'};
    grantedScopes=[...new Set(rec.grantedScopes as string[])].sort();
  }
  if (requiredScopes && (!grantedScopes || requiredScopes.some(scope => !grantedScopes!.includes(scope)))) {
    const authorizeUrl = sameOriginUrl(binding.platformUrl, rec.authorizeUrl);
    return {
      ok: false,
      reason: 'not_authorized',
      error: 'required_scopes_not_granted',
      ...(authorizeUrl ? { authorizeUrl } : {}),
    };
  }
  const cloudJwtRegions = req.tool === 'bytedcli' ? pickRegions(rec[CLOUD_JWT_REGIONS_FIELD]) : undefined;
  const cloudJwtRegionStates = req.tool === 'bytedcli' ? pickRegionStates(rec.cloudJwtRegionStates) : undefined;
  const person = pickPerson(rec.person);
  return {
    ok: true,
    value: {
      tool: req.tool, unionId: req.unionId, variables, expiresAt,
      ...(grantedScopes!==undefined?{grantedScopes}:{}),
      ...(cloudJwtRegions ? { cloudJwtRegions } : {}),
      ...(cloudJwtRegionStates ? { cloudJwtRegionStates } : {}),
      ...(person ? { person } : {}),
    },
  };
}

/** The grant's person block. It only names who the credential is for, so an unreadable one is dropped. */
function pickPerson(raw: unknown): CredentialGrant['person'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const text = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 256 ? value.trim() : undefined;
  const name = text(rec.name);
  const email = text(rec.email);
  return name || email ? { ...(name ? { name } : {}), ...(email ? { email } : {}) } : undefined;
}

/** The platform's list of partitions it tried. It only words the refusal for a
 *  missing region, so an unreadable list is dropped, never fatal to the grant. */
function pickRegions(raw: unknown): BytedcliGrantRegion[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return BYTEDCLI_GRANT_REGIONS.filter(region => raw.includes(region));
}

function pickRegionStates(raw: unknown): BytedcliRegionStates | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const states: BytedcliRegionStates = {};
  for (const region of BYTEDCLI_GRANT_REGIONS) {
    const state = (raw as Record<string, unknown>)[region];
    if ((BYTEDCLI_REGION_STATES as readonly unknown[]).includes(state)) states[region] = state as BytedcliRegionState;
  }
  return Object.keys(states).length ? states : undefined;
}

/** One-line, secret-free description for logs. */
export function describeCredentialGrantFailure(f: CredentialGrantFailure): string {
  switch (f.reason) {
    case 'unbound': return 'machine is not bound to a platform';
    case 'network': return `network: ${f.error}`;
    case 'not_authorized': return `not authorized on platform (${f.error})`;
    case 'consent_missing': return 'platform has no usable authorization for this person on this machine';
    case 'not_teammate': return 'platform only issues to the machine owner or a teammate of theirs';
    case 'forbidden': return `forbidden (${f.status} ${f.error})`;
    case 'not_deployed': return `platform has no credential-grant endpoint (${f.status})`;
    case 'rate_limited': return `rate limited (${f.status})`;
    case 'unavailable': return `platform unavailable (${f.status} ${f.error})`;
    case 'client': return `client error (${f.status} ${f.error})`;
    case 'invalid_response': return `invalid response: ${f.error}`;
  }
}
