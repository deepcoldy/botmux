/**
 * Platform-backed credential source for trigger-user CLI identity.
 *
 * Sits in front of the local per-person HOME resolution in
 * `turn-cli-identity.ts`. Given the turn's sender (an app-scoped open_id), it
 * resolves the tenant-stable union_id, asks the bound platform for a
 * short-lived grant, and converts the returned env variables into the same
 * {@link CliIdentity} shapes the wrapper already understands — so the
 * publication layer (turn stamping, per-session files, sandbox carve-outs) is
 * untouched.
 *
 * Who the credentials belong to is decided HERE, from the sender the daemon
 * saw, never from anything the CLI passes in.
 */
import { readPlatformBinding, readPlatformBindingByUrl } from '../platform/binding.js';
import {
  requestCredentialGrant,
  platformCredentialsUrl,
  describeCredentialGrantFailure,
  BYTEDCLI_REGIONAL_GRANT_VARIABLES,
  type BytedcliGrantRegion,
  type CredentialGrant,
  type CredentialGrantResult,
  type CredentialGrantRequest,
  type HostedTurnConsent,
  type HostedTurnGrantSource,
} from '../platform/credential-grant-client.js';
import { hostedTurnProvenance } from './hosted-turn-provenance.js';
import { resolveUnionIdFromOpenId } from '../im/lark/client.js';
import { jwtClaims } from '../utils/bytecloud-jwt-claims.js';
import { logger } from '../utils/logger.js';
import { recordPerson, personOf } from '../services/person-directory.js';
import { revokeLegacyCredentialsBeforePersonRecord } from './person-legacy-revocation.js';
import type { BotConfig } from '../bot-registry.js';
import type { TriggerUserAuthTool } from '../services/trigger-user-auth.js';
import type { LarkCliIdentity, BytedCliIdentity, BytedcliRegion } from './cli-identity.js';

export type PlatformIdentityResolution =
  | { state: 'granted'; identity: LarkCliIdentity | BytedCliIdentity; expiresAt: number; unionId: string; bindingKey: string; grantedScopes?:string[] }
  /** This machine is not bound to a platform; nothing was asked. */
  | { state: 'unbound' }
  /** The platform knows the person but has no usable credential for this tool
   *  (`consent` = they authorized, but not for this machine's team). */
  | { state: 'not_authorized'; authorizeUrl?: string; consent: boolean; hostedTurn?: HostedTurnConsent }
  /** The platform refused for a reason the person cannot fix by authorizing. */
  | { state: 'denied'; reason: 'not_teammate' | 'forbidden'; detail: string }
  /** Transient: platform unreachable / degraded / answered nonsense. */
  | { state: 'unavailable'; detail: string };

export type ResolvePlatformIdentityArgs = {
  botConfig: Pick<BotConfig, 'larkAppId' | 'larkTransport'>;
  tool: TriggerUserAuthTool;
  sessionId: string;
  turnId?: string;
  cloudJwtRegions?: CredentialGrantRequest['cloudJwtRegions'];
  /** Request-owned broker cancellation, forwarded through contact and grant. */
  signal?: AbortSignal;
} & (
  /** The turn's own sender, scoped to this bot's app; its union_id is looked up. */
  | { openId: string; unionId?: undefined }
  /** A union_id the daemon already verified (the signed cross-bot dispatch), used
   *  as-is. A delegated turn's open_ids belong to two different apps, so looking
   *  either one up again from this bot's app could only lose the person. */
  | { unionId: string; openId?: undefined }
);

interface Deps {
  readBinding: (platformUrl?: string) => { platformUrl: string; machineToken: string; machineId: string } | null;
  resolveUnionId: (larkAppId: string, openId: string, signal?: AbortSignal) => Promise<string | null>;
  requestGrant: (req: CredentialGrantRequest, opts: { binding: { platformUrl: string; machineToken: string; machineId: string }; signal?: AbortSignal }) => Promise<CredentialGrantResult>;
  now: () => number;
}

function platformBindingKey(binding: NonNullable<ReturnType<Deps['readBinding']>>): string {
  return JSON.stringify([binding.platformUrl.replace(/\/+$/, ''), binding.machineId]);
}

/** Only hosted transports select a URL-level binding; direct preserves the legacy primary lookup. */
export function platformBindingUrlForTransport(transport: BotConfig['larkTransport']): string | undefined {
  return transport?.mode === 'hosted' ? transport.platformUrl : undefined;
}

export function activePlatformCredentialBindingKey(platformUrl?: string): string | undefined {
  const binding = deps.readBinding(platformUrl);
  return binding ? platformBindingKey(binding) : undefined;
}

/** Canonical URL shared by authorization and later identity selection. */
export function activePlatformCredentialUrl(platformUrl?: string): string | undefined {
  return deps.readBinding(platformUrl)?.platformUrl.replace(/\/+$/, '');
}

const realDeps: Deps = {
  readBinding: (platformUrl?: string) => {
    const b = platformUrl === undefined ? readPlatformBinding() : readPlatformBindingByUrl(platformUrl);
    return b ? { platformUrl: b.platformUrl, machineToken: b.machineToken, machineId: b.machineId } : null;
  },
  // Resolved at call time, not module load: tests that stub the lark client
  // module with a fixed export set must still be able to import this file.
  resolveUnionId: (larkAppId, openId, signal) => signal
    ? resolveUnionIdFromOpenId(larkAppId, openId, signal) : resolveUnionIdFromOpenId(larkAppId, openId),
  requestGrant: (req, opts) => requestCredentialGrant(req, opts),
  now: () => Date.now(),
};
let deps: Deps = realDeps;
/** Bumped when deps are swapped, so a lookup started under the old ones
 *  cannot write its answer into the fresh cache. */
let depsGeneration = 0;

/** @internal test-only */
export function __setPlatformCredentialDepsForTest(override: Partial<Deps> | null): void {
  deps = override ? { ...realDeps, ...override } : realDeps;
  depsGeneration++;
  unionIdCache.clear();
  unionIdLookups.clear();
}

/** open_id → union_id is stable for a person within an app; cache it so a
 *  grant costs one round trip, not two. Negative answers are not cached: a
 *  contact-API blip must not pin a person as "unresolvable" for a day. */
const UNION_ID_TTL_MS = 24 * 60 * 60 * 1000;
/** Feishu union ids are `on_` + hex today; the bound keeps a path-safe shape
 *  without pinning the exact format. */
const UNION_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{4,128}$/;
/** Seeded by every inbound message; bounded so a busy fleet cannot grow it forever. */
const UNION_ID_CACHE_MAX = 5000;
const unionIdCache = new Map<string, { unionId: string; at: number }>();

function rememberUnionId(key: string, unionId: string): void {
  unionIdCache.delete(key); // re-insert keeps recently seen people at the end
  unionIdCache.set(key, { unionId, at: deps.now() });
  if (unionIdCache.size <= UNION_ID_CACHE_MAX) return;
  // Over the cap: drop expired entries first, then the least recently used.
  const now = deps.now();
  for (const [k, v] of unionIdCache) {
    if (now - v.at >= UNION_ID_TTL_MS) unionIdCache.delete(k);
  }
  while (unionIdCache.size > UNION_ID_CACHE_MAX) {
    const oldest = unionIdCache.keys().next().value;
    if (oldest === undefined) break;
    unionIdCache.delete(oldest);
  }
}

/**
 * Record the union_id Feishu put on a verified inbound event for this app's
 * open_id. The contact API can only answer for people inside the bot app's
 * contact range (41050 "no user authority" otherwise), so a group member the
 * bot owner never added would be unresolvable — yet every message event
 * already carries `sender.sender_id.union_id`. Seeding from the event lets the
 * platform path work for anyone who talks to the bot. Only human senders are
 * recorded; malformed ids are ignored.
 *
 * The caller passes the raw event `data`; the identity comes from Feishu's
 * signed event, never from message text or anything the CLI controls.
 */
export function noteInboundSenderUnionId(larkAppId: string, data: unknown): void {
  const sender = (data as { sender?: { sender_type?: unknown; sender_id?: { open_id?: unknown; union_id?: unknown } } } | null)?.sender;
  if (!sender || sender.sender_type !== 'user') return;
  noteSenderUnionId(larkAppId, sender.sender_id?.open_id, sender.sender_id?.union_id);
}

/** Same as {@link noteInboundSenderUnionId} for a pair the daemon already holds
 *  from a trusted record (e.g. a schedule's host authority). */
export function noteSenderUnionId(larkAppId: string, openId: unknown, unionId: unknown): void {
  if (!larkAppId || typeof openId !== 'string' || !OPEN_ID_RE.test(openId)) return;
  // An open_id passes the generic shape check; never let one stand in for a union_id.
  if (typeof unionId !== 'string' || !UNION_ID_RE.test(unionId) || unionId.startsWith('ou_')) return;
  rememberUnionId(`${larkAppId}|${openId}`, unionId);
  recordPerson(larkAppId, openId, unionId, () => revokeLegacyCredentialsBeforePersonRecord(larkAppId, openId, unionId));
}

/** Lookups in flight, so the tools of one turn (prepared side by side) share
 *  one contact call. Only the call is shared; a failure is still not cached.
 *  The contact call has no deadline of its own, so sharing ends after
 *  {@link UNION_ID_SHARE_MS}: a hung call can hold up the turns that joined it,
 *  never the ones that come later. */
const unionIdLookups = new Map<string, Promise<string | null>>();
export const UNION_ID_SHARE_MS = 5_000;

export async function platformUnionIdFor(larkAppId: string, openId: string, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return null;
  const key = `${larkAppId}|${openId}`;
  const hit = unionIdCache.get(key);
  if (hit && deps.now() - hit.at < UNION_ID_TTL_MS) {
    // Keep the entry recently used without extending its lifetime.
    unionIdCache.delete(key);
    unionIdCache.set(key, hit);
    recordPerson(larkAppId, openId, hit.unionId, () => revokeLegacyCredentialsBeforePersonRecord(larkAppId, openId, hit.unionId));
    return hit.unionId;
  }
  // A broker's cancellation must not affect legacy/shared lookups or another
  // request's signal. Only request-owned contact calls take this path.
  if (signal) return lookupUnionId(larkAppId, openId, key, depsGeneration, signal);
  const inFlight = unionIdLookups.get(key);
  if (inFlight) return inFlight;
  const lookup = lookupUnionId(larkAppId, openId, key, depsGeneration);
  unionIdLookups.set(key, lookup);
  const stopSharing = () => { if (unionIdLookups.get(key) === lookup) unionIdLookups.delete(key); };
  const timer = setTimeout(stopSharing, UNION_ID_SHARE_MS);
  timer.unref?.();
  try { return await lookup; } finally {
    clearTimeout(timer);
    stopSharing();
  }
}

async function lookupUnionId(larkAppId: string, openId: string, key: string, generation: number, signal?: AbortSignal): Promise<string | null> {
  let unionId: string | null = null;
  try { unionId = signal ? await deps.resolveUnionId(larkAppId, openId, signal) : await deps.resolveUnionId(larkAppId, openId); } catch { unionId = null; }
  if (signal?.aborted) return null;
  if (unionId && UNION_ID_RE.test(unionId)) {
    if (generation === depsGeneration) {
      rememberUnionId(key, unionId);
      recordPerson(larkAppId, openId, unionId, () => revokeLegacyCredentialsBeforePersonRecord(larkAppId, openId, unionId));
    }
    return unionId;
  }
  return null;
}

/**
 * Grant variables → identity. The client already enforces the per-tool
 * allow-list, but the identity file is the last stop before a wrapper execs a
 * tool, so re-check presence here and never publish a half-formed identity.
 *
 * Note `LARKSUITE_CLI_APP_ID` is the PLATFORM's Feishu app (the issuer of the
 * user token), deliberately not this bot's app id — the two differ by design.
 *
 * Regional ByteCloud JWTs come in the same grant as the default one — same
 * request, same union_id — so they are this turn's sender's as much as it is.
 * Each must claim the partition it is filed under, as the local mint requires,
 * and not be expired already: one that fails either would only move the
 * failure, so it is dropped and that partition's calls are refused like any
 * other missing region.
 */
function toIdentity(
  tool: TriggerUserAuthTool,
  grant: Pick<CredentialGrant, 'variables' | 'cloudJwtRegions' | 'cloudJwtRegionStates'>,
  now: number,
  credentialsUrl?: string,
): LarkCliIdentity | BytedCliIdentity | null {
  const { variables } = grant;
  const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
  if (tool === 'lark-cli') {
    const appId = variables.LARKSUITE_CLI_APP_ID;
    const userAccessToken = variables.LARKSUITE_CLI_USER_ACCESS_TOKEN;
    if (!nonEmpty(appId) || !nonEmpty(userAccessToken)) return null;
    return { tool, appId, userAccessToken };
  }
  const cloudJwt = variables.BYTEDCLI_USER_CLOUD_JWT;
  if (!nonEmpty(cloudJwt)) return null;
  const codeJwt = variables.BYTEDCLI_USER_CODE_JWT;
  const regionalCloudJwts: Partial<Record<BytedcliRegion, string>> = {};
  let regionalIssued = false;
  for (const [region, key] of Object.entries(BYTEDCLI_REGIONAL_GRANT_VARIABLES) as Array<[BytedcliGrantRegion, string]>) {
    const jwt = variables[key];
    if (!nonEmpty(jwt)) continue;
    regionalIssued = true;
    const claims = jwtClaims(jwt);
    if (claims?.region !== region) {
      logger.warn(`[trigger-user-auth] platform bytedcli grant: ${key} does not claim partition ${region}; dropped`);
    } else if (typeof claims.exp === 'number' && claims.exp * 1_000 <= now) {
      logger.warn(`[trigger-user-auth] platform bytedcli grant: ${key} has already expired; dropped`);
    } else {
      regionalCloudJwts[region] = jwt;
    }
  }
  const regionalCloudJwtSource = grant.cloudJwtRegions || grant.cloudJwtRegionStates || regionalIssued ? 'platform' : 'platform-legacy';
  return {
    tool,
    cloudJwt,
    ...(nonEmpty(codeJwt) ? { codeJwt } : {}),
    ...(Object.keys(regionalCloudJwts).length ? { regionalCloudJwts } : {}),
    ...(grant.cloudJwtRegionStates ? { regionalCloudJwtStates: grant.cloudJwtRegionStates } : {}),
    regionalCloudJwtSource,
    ...(regionalCloudJwtSource === 'platform' && nonEmpty(credentialsUrl) ? { platformCredentialsUrl: credentialsUrl } : {}),
  };
}

/** The platform page a refused person should open (null when the selected platform is unbound). */
export function platformAuthorizeUrl(platformUrl?: string): string | null {
  const binding = deps.readBinding(platformUrl);
  return binding ? platformCredentialsUrl({ binding }) : null;
}

export function hostedTurnGrantSourceFor(
  botConfig: Pick<BotConfig, 'larkAppId' | 'larkTransport'>,
  sessionId: string | undefined,
  turnId: string | undefined,
): HostedTurnGrantSource | null | undefined {
  if (botConfig.larkTransport?.mode !== 'hosted') return undefined;
  if (!sessionId || !turnId) return null;
  try { return hostedTurnProvenance.resolveTurn(botConfig.larkAppId, sessionId, turnId); }
  catch { return null; }
}

/**
 * Wire id shape enforced by the platform's credential endpoints
 * (`credentialGrantID`): sessionId is mandatory on hosted requests and must
 * match this set; turnId, when present, uses the same shape.
 */
const HOSTED_CREDENTIAL_WIRE_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

/**
 * Resolve an ALS-carried ingress source reference into credential-request
 * material for commands that run BEFORE the dispatch-time turn binding
 * (`/login` on a brand-new topic/DM or an existing session where slash
 * interception precedes bindForDispatch).
 *
 * Return semantics intentionally mirror {@link hostedTurnGrantSourceFor}:
 *  - `undefined`: this bot is not on the hosted transport; the caller keeps the
 *    ordinary bound-turn/direct path;
 *  - `null`: hosted but the current message carries no valid, matching source —
 *    the caller must fail closed instead of sending an unsigned request;
 *  - material: turnProof/turnGrantId plus a digest computed over the exact
 *    session/turn ids the caller will put on the wire.
 *
 * This never weakens {@link hostedTurnGrantSourceFor}: the ordinary gate still
 * requires an explicit dispatch binding. Identity checks (app + authenticated
 * message id) live in {@link HostedTurnProvenanceStore.sourceRequestGrant}.
 */
export function hostedTurnGrantSourceFromIngressRef(
  botConfig: Pick<BotConfig, 'larkAppId' | 'larkTransport'>,
  sourceRef: string | undefined,
  expected: { messageId: string; sessionId: string; turnId: string },
): HostedTurnGrantSource | null | undefined {
  if (botConfig.larkTransport?.mode !== 'hosted') return undefined;
  if (!sourceRef) return null;
  if (!expected.messageId || !expected.sessionId || !expected.turnId) return null;
  if (!HOSTED_CREDENTIAL_WIRE_ID_RE.test(expected.sessionId)
    || !HOSTED_CREDENTIAL_WIRE_ID_RE.test(expected.turnId)) {
    return null;
  }
  try {
    return hostedTurnProvenance.sourceRequestGrant(sourceRef, {
      appId: botConfig.larkAppId,
      messageId: expected.messageId,
      sessionId: expected.sessionId,
      turnId: expected.turnId,
    });
  } catch {
    return null;
  }
}

/**
 * Resolve this turn's identity from the platform. Never throws.
 */
export async function resolvePlatformIdentity(args: ResolvePlatformIdentityArgs): Promise<PlatformIdentityResolution> {
  if (args.signal?.aborted) return { state: 'unavailable', detail: 'credential request cancelled' };
  const hostedTurn = hostedTurnGrantSourceFor(args.botConfig, args.sessionId, args.turnId);
  if (hostedTurn === null) {
    return { state: 'unavailable', detail: 'hosted turn source unavailable' };
  }
  const binding = deps.readBinding(platformBindingUrlForTransport(args.botConfig.larkTransport));
  if (!binding) return { state: 'unbound' };

  const unionId = args.unionId !== undefined
    ? (UNION_ID_RE.test(args.unionId) && !args.unionId.startsWith('ou_') ? args.unionId : null)
    : await platformUnionIdFor(args.botConfig.larkAppId, args.openId, args.signal);
  if (args.signal?.aborted) return { state: 'unavailable', detail: 'credential request cancelled' };
  if (!unionId) {
    logger.warn(`[trigger-user-auth] platform grant skipped for ${args.tool}: could not resolve union_id for sender`);
    return { state: 'unavailable', detail: 'sender union_id unresolved' };
  }

  // Revocation enumerates the person's recorded app identities. A lookup can
  // succeed while recording fails, so never issue an untracked personal lease.
  // Signed delegated union identities retain their existing publication fence.
  if (args.openId !== undefined) {
    const person = personOf(args.openId);
    if (person?.appId !== args.botConfig.larkAppId || person.unionId !== unionId) {
      return { state: 'unavailable', detail: 'sender person record unavailable' };
    }
  }

  const result = await deps.requestGrant({
    tool: args.tool,
    unionId,
    appId: args.botConfig.larkAppId,
    sessionId: args.sessionId,
    ...(args.turnId ? { turnId: args.turnId } : {}),
    ...(hostedTurn ? { hostedTurn } : {}),
    ...(args.cloudJwtRegions ? { cloudJwtRegions: args.cloudJwtRegions } : {}),
  }, { binding, ...(args.signal ? { signal: args.signal } : {}) });
  if (args.signal?.aborted) return { state: 'unavailable', detail: 'credential request cancelled' };

  const pageUrl = platformCredentialsUrl({ binding }) ?? undefined;
  if (result.ok) {
    const identity = toIdentity(args.tool, result.value, deps.now(), pageUrl);
    if (!identity) {
      logger.warn(`[trigger-user-auth] platform ${args.tool} grant malformed: required variable missing`);
      return { state: 'unavailable', detail: 'malformed grant' };
    }
    return { state: 'granted', identity, expiresAt: result.value.expiresAt, unionId, bindingKey: platformBindingKey(binding), ...(result.value.grantedScopes!==undefined?{grantedScopes:result.value.grantedScopes}:{}) };
  }
  const detail = describeCredentialGrantFailure(result);
  switch (result.reason) {
    case 'unbound':
      return { state: 'unbound' };
    case 'not_authorized':
      return { state: 'not_authorized', authorizeUrl: result.authorizeUrl ?? pageUrl, consent: false };
    case 'consent_missing':
      return { state: 'not_authorized', authorizeUrl: result.authorizeUrl ?? pageUrl, consent: true,
        ...(result.hostedTurn ? { hostedTurn: result.hostedTurn } : {}) };
    case 'not_teammate':
      return { state: 'denied', reason: 'not_teammate', detail };
    case 'forbidden':
      logger.warn(`[trigger-user-auth] platform refused ${args.tool} grant: ${detail}`);
      return { state: 'denied', reason: 'forbidden', detail };
    default:
      logger.warn(`[trigger-user-auth] platform ${args.tool} grant unavailable: ${detail}`);
      return { state: 'unavailable', detail };
  }
}

/**
 * Machine-readable reason for a refusal, appended to the text the agent and
 * the person see (`[reason=…]`). Without it every failure read as "no usable
 * credentials", and nobody could tell an unauthorized person from a platform
 * that timed out — the two need opposite next steps (authorize vs. wait).
 */
export function platformRefusalReason(resolution: Exclude<PlatformIdentityResolution, { state: 'granted' }>): string {
  switch (resolution.state) {
    case 'unbound': return 'platform_unbound';
    case 'not_authorized': return resolution.consent ? 'platform_consent_missing' : 'platform_not_authorized';
    case 'denied': return resolution.reason === 'not_teammate' ? 'platform_not_teammate' : 'platform_forbidden';
    case 'unavailable': {
      const d = String(resolution.detail ?? '').toLowerCase();
      if (d.includes('union_id unresolved')) return 'union_id_unresolved';
      if (d.includes('超时') || d.includes('timed out') || d.includes('timeout') || d.includes('etimedout') || /\b504\b/.test(d)) {
        return 'platform_timeout';
      }
      if (d.startsWith('network')) return 'platform_unreachable';
      if (d.startsWith('rate limited')) return 'platform_rate_limited';
      return 'platform_unavailable';
    }
  }
}

export { reasonTag } from './refusal-reasons.js';
