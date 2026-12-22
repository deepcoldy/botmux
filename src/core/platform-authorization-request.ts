/**
 * Asks the central platform to send a person its authorization card.
 *
 * On a platform-bound host every refusal that the person ends by authorizing on
 * the platform (a missing grant, a missing consent for this machine, a missing
 * scope) goes through here. The platform decides what the person lacks, stores
 * the request and delivers one card from its own bot; botmux never holds or
 * relays a link, so nothing it says to the agent or to a group can carry one.
 */
import type { BotConfig } from '../bot-registry.js';
import {
  requestCredentialAuthorization,
  credentialRequestAuthorizeUrl,
  type CredentialRequest,
  type CredentialRequestMetadata,
  type CredentialRequestReplyAnchor,
  type CredentialRequestResult,
} from '../platform/credential-request-client.js';
import { withHardTimeout } from '../platform/credential-grant-client.js';
import { TRIGGER_USER_AUTH_TOOLS, type TriggerUserAuthTool } from '../services/trigger-user-auth.js';
import { logger } from '../utils/logger.js';
import { capabilityOfTool, policyFromConfig } from './identity-policy.js';
import {
  activePlatformCredentialBindingKey,
  activePlatformCredentialUrl,
  platformBindingUrlForTransport,
  platformUnionIdFor,
} from './platform-credential-source.js';
import { rememberPlatformScopeFallback } from './lark-scope-fallback.js';
import { readCliAuthEpoch } from '../services/cli-auth-epoch.js';
import { LINK_RESEND_MS } from './provider-auth-request.js';
import { frozenReplyContextForTurn } from './reply-target.js';

export interface PlatformAuthorizationReadyReceipt {
 appId:string;openId?:string;unionId:string;tools:readonly TriggerUserAuthTool[];scopes:readonly string[];
 bindingKey:string;epoch:number;unionEpoch:number;issuedAt:number;expiresAt:number;
}
const readyObservers=new Set<(receipt:PlatformAuthorizationReadyReceipt)=>void>();
/** Host observation only: no credentials or new authorization route. */
export function observePlatformAuthorizationReady(observer:(receipt:PlatformAuthorizationReadyReceipt)=>void):()=>void {
 readyObservers.add(observer);return()=>{readyObservers.delete(observer);};
}

export type PlatformAuthorizationRequestResult =
  /** The card was sent (`delivery: in_place` means the direct Bot delivered its
   * requester-only card, not that the platform bot sent a DM). */
  | ({ kind: 'sent'; deduped: boolean; delivery?: 'in_place'; autoContinue?: boolean } & CredentialRequestMetadata)
  /** The person lacks nothing on this machine. */
  | ({ kind: 'ready' } & CredentialRequestMetadata)
  /** The platform could not deliver the card to the person (`repeat`: already reported within the last minutes). */
  | ({ kind: 'undeliverable'; repeat?: true } & CredentialRequestMetadata)
  /** The platform has no authorization-request endpoint: use the plain credentials page. */
  | { kind: 'legacy' }
  /** Several cards were already sent to the person today; nothing was sent. */
  | { kind: 'request_cap'; repeat?: true }
  /** The platform app cannot enable these Lark scopes. A mixed-tool request was
   * rejected atomically, so any non-Lark tools were retried without scopes. */
  | { kind: 'scope_not_enabled'; notEnabledScopes: string[]; otherToolsResult?: PlatformAuthorizationRequestResult }
  /** The platform did not take the request; nothing was sent. `guardRefused`
   * distinguishes a caller's turn fence from a platform/lookup failure so a
   * different, still-valid caller sharing the request can try on its own. */
  | { kind: 'unavailable'; guardRefused?: true; writeOutcomeUnknown?: true };

export interface PlatformAuthorizationRequestArgs {
  botConfig: Pick<BotConfig, 'larkAppId' | 'larkTransport' | 'triggerUserAuth'>;
  /** Hosted source binding; direct callers may omit both. */
  sessionId?: string;
  turnId?: string;
  /** Daemon-frozen inbound reply position. This is a delivery hint, never a
   * substitute for the platform's authoritative HostedTurn record. */
  replyAnchor?: CredentialRequestReplyAnchor;
  /** The person's open_id for this bot's app; its union_id is looked up unless given. */
  openId?: string;
  unionId?: string;
  /** Extra lark-cli scopes the refused command needs. */
  scopes?: readonly string[];
  /** Request only the tools this caller needs. */
  tools?: readonly TriggerUserAuthTool[];
  /** Check this caller before reusing an answer and again after resolving the
   * person, before sending a card. */
  stillAllowed?: () => boolean;
  /** Recheck the caller and its authorization policy after resolving union_id. */
  isCurrent?: () => boolean;
  /** Direct Bot only: create the request with skipDm=true and deliver its safe
   * request URL in the current conversation. A throw automatically retries the
   * same platform-deduped request with skipDm=false for the platform DM fallback. */
  inPlaceDelivery?: {
    (request: CredentialRequestMetadata & {
      requestId: string; authorizeUrl: string; tools: readonly TriggerUserAuthTool[];
      unionId?: string; unionEpoch?: number;
    }): Promise<{ autoContinue: boolean } | void>;
    /** 绑定 Lark 在解析 union_id 前就已冻结身份，发卡和降级私信都须核对。 */
    acceptsAuthority?: (unionId: string, unionEpoch: number) => boolean;
  };
}

/** Project only the exact turn's daemon-frozen Lark position into optional
 * credential-request wire hints. Synthetic turns without a Lark anchor omit it. */
export function platformAuthorizationReplyAnchorFor(
  ds: Parameters<typeof frozenReplyContextForTurn>[0],
  turnId: string | undefined,
): CredentialRequestReplyAnchor | undefined {
  if (!turnId) return undefined;
  const context = frozenReplyContextForTurn(ds, turnId);
  const validMessageId = (value: unknown): value is string =>
    typeof value === 'string' && /^om_[A-Za-z0-9_-]{1,200}$/.test(value);
  const target = context.target;
  const rootMessageId = target.mode !== 'plain' && validMessageId(target.rootMessageId)
    ? target.rootMessageId : undefined;
  const replyToMessageId = validMessageId(context.sourceMessageId) ? context.sourceMessageId
    : validMessageId(turnId) ? turnId : rootMessageId;
  if (!replyToMessageId && !rootMessageId) return undefined;
  const replyInThread = target.mode === 'thread'
    ? (rootMessageId ? true : undefined)
    : target.mode === 'quote' ? false
      : context.inThread ?? (ds.scope === 'chat' ? false : undefined);
  return {
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(replyInThread !== undefined ? { replyInThread } : {}),
  };
}

interface Deps {
  request: (req: CredentialRequest) => Promise<CredentialRequestResult>;
  unionIdFor: (larkAppId: string, openId: string) => Promise<string | null>;
  now: () => number;
}

const realDeps: Deps = {
  request: req => requestCredentialAuthorization(req),
  unionIdFor: platformUnionIdFor,
  now: () => Date.now(),
};

/** Answers remembered per app, person, tools and scopes for a few minutes. */
type Remembered = Extract<PlatformAuthorizationRequestResult, { kind: 'sent' | 'undeliverable' | 'request_cap' }>
  | {kind:'unavailable';writeOutcomeUnknown:true};
const recent = new Map<string, { at: number; answer: Remembered }>();
/** The request in flight per app, person, tools and scopes, shared by concurrent refusals. */
const inFlight = new Map<string, Promise<PlatformAuthorizationRequestResult>>();
/** However the union_id lookup or the platform hangs, a refusal is answered within this. */
const ASK_TIMEOUT_MS = 15_000;

/** The same answer again within the window: a sent card is deduped, a failure is marked as a repeat. */
function asRepeat(answer: PlatformAuthorizationRequestResult): PlatformAuthorizationRequestResult {
  return answer.kind === 'sent' ? { ...answer, deduped: true }
    : answer.kind === 'undeliverable' || answer.kind === 'request_cap' ? { ...answer, repeat: true } : answer;
}

/** Every platform-backed tool the bot runs as the person: one card covers all of them. */
function platformTools(botConfig: Pick<BotConfig, 'triggerUserAuth'>): TriggerUserAuthTool[] {
  const { capabilities, credentialSources } = policyFromConfig(botConfig.triggerUserAuth);
  return TRIGGER_USER_AUTH_TOOLS.filter(tool => {
    const capability = capabilityOfTool(tool);
    return capabilities.has(capability) && credentialSources[capability] !== 'local';
  });
}

function callerAllowed(args: PlatformAuthorizationRequestArgs): boolean {
  try {
    if (args.isCurrent && args.isCurrent() === false) return false;
    if (args.stillAllowed && args.stillAllowed() !== true) return false;
    return true;
  } catch { return false; }
}

export async function askPlatformToAuthorize(
  args: PlatformAuthorizationRequestArgs,
  deps: Partial<Deps> = {},
): Promise<PlatformAuthorizationRequestResult> {
  const d = { ...realDeps, ...deps };
  const who = args.unionId ?? args.openId ?? '';
  while (true) {
    // A cached/shared answer is never a substitute for this caller's own fence.
    if (!callerAllowed(args)) return { kind: 'unavailable' };
    const tools = platformTools(args.botConfig).filter(tool => !args.tools || args.tools.includes(tool));
    if (!tools.length) return { kind: 'unavailable' };
    const scopes = tools.includes('lark-cli') ? [...new Set(args.scopes ?? [])].sort() : [];
    // A platform-DM card is shared across turns. An in-place card belongs to the
    // exact conversation/turn that must receive it and later continue, so its
    // cache and in-flight request must never be shared with another turn.
    const deliveryScope = args.inPlaceDelivery ? ['in-place', args.sessionId ?? '', args.turnId ?? ''] : ['platform'];
    const key = JSON.stringify([args.botConfig.larkAppId, who, tools, scopes, deliveryScope]);
    const now = d.now();
    const hit = recent.get(key);
    if (hit && now - hit.at < LINK_RESEND_MS) return asRepeat(hit.answer);
    for (const [k, v] of recent) if (now - v.at >= LINK_RESEND_MS) recent.delete(k);
    const shared = inFlight.get(key);
    if (shared) {
      const result = asRepeat(await shared);
      if(!callerAllowed(args))return{kind:'unavailable',guardRefused:true};
      if (result.kind === 'unavailable' && result.guardRefused) {
        // The owner became invalid while resolving the person. That says
        // nothing about this caller: let valid joiners start or share a new
        // request instead of inheriting another turn's stopped authorization.
        if (inFlight.get(key) === shared) inFlight.delete(key);
        continue;
      }
      return result;
    }
    let dispatched=false;
    const pending = withHardTimeout(signal => ask({...args,isCurrent:()=>!signal.aborted && callerAllowed(args)}, tools, scopes, d,
      ()=>{dispatched=true;}), ASK_TIMEOUT_MS)
      .catch(() => unavailable(`no answer within ${ASK_TIMEOUT_MS}ms`,dispatched));
    inFlight.set(key, pending);
    let result: PlatformAuthorizationRequestResult;
    try { result = await pending; } finally {
      if (inFlight.get(key) === pending) inFlight.delete(key);
    }
    if (result.kind === 'sent' || result.kind === 'undeliverable' || result.kind === 'request_cap'
      || (result.kind === 'unavailable' && result.writeOutcomeUnknown)) recent.set(key, { at: d.now(), answer: result as Remembered });
    return result;
  }
}

async function ask(
  args: PlatformAuthorizationRequestArgs, tools: TriggerUserAuthTool[], scopes: string[],
  d: Deps,onDispatch:()=>void, forcePlatformDm = false,
  /** Frozen authority snapshot carried into the platform-DM fallback so a
   * revocation or machine rebind during its re-resolution cannot re-baseline
   * the epoch/binding fence. */
  frozenAuthority?: { epoch: number; unionEpoch: number; bindingKey: string | undefined },
): Promise<PlatformAuthorizationRequestResult> {
  const unionId = args.unionId ?? (args.openId ? await d.unionIdFor(args.botConfig.larkAppId, args.openId) : null);
  if (!unionId) return unavailable('sender union_id unresolved');
  if (!callerAllowed(args)) return { kind: 'unavailable', guardRefused: true };
  // A hot edit can change another tool's route without cancelling the Lark
  // request. Do not send a card with a tool set that belongs to the old policy.
  const liveTools = platformTools(args.botConfig).filter(tool => !args.tools || args.tools.includes(tool));
  if (liveTools.length !== tools.length || liveTools.some((tool, index) => tool !== tools[index])) {
    return { kind: 'unavailable' };
  }
  const selectedPlatformUrl = platformBindingUrlForTransport(args.botConfig.larkTransport);
  // The DM fallback re-enters this frame: pin the first frame's binding key so
  // a machine rebind during its second union lookup cannot become the baseline.
  const bindingKey = frozenAuthority ? frozenAuthority.bindingKey : activePlatformCredentialBindingKey(selectedPlatformUrl);
  const epoch = frozenAuthority?.epoch ?? readCliAuthEpoch(args.openId ?? '');
  const unionEpoch = frozenAuthority?.unionEpoch ?? readCliAuthEpoch(unionId);
  const authorityStillCurrent = () => (!bindingKey || bindingKey === activePlatformCredentialBindingKey(selectedPlatformUrl))
    && epoch === readCliAuthEpoch(args.openId ?? '') && unionEpoch === readCliAuthEpoch(unionId);
  // The DM fallback re-enters ask() after the in-place card threw. Re-check
  // the original frozen snapshot after its re-resolution and before issuing
  // the skipDm=false request; otherwise a revocation/rebind inside the
  // fallback's second union lookup is read as the new baseline and the DM
  // bypasses the fence. The first request is already gated by its delivery checks.
  if (forcePlatformDm) {
    // For a frozen fallback, compare the binding exactly: a missing baseline
    // must not relax into a binding that appeared during the fallback await.
    const bindingCurrent = frozenAuthority
      ? bindingKey === activePlatformCredentialBindingKey(selectedPlatformUrl)
      : !bindingKey || bindingKey === activePlatformCredentialBindingKey(selectedPlatformUrl);
    if (!callerAllowed(args) || !bindingCurrent || !authorityStillCurrent()) {
      return { kind: 'unavailable', guardRefused: true };
    }
  }
  onDispatch();
  const result = await d.request({
    unionId, appId: args.botConfig.larkAppId, tools,
    ...(scopes.length ? { scopes } : {}),
    ...(args.sessionId ? { sessionId: args.sessionId } : {}),
    ...(args.turnId ? { turnId: args.turnId } : {}),
    ...(args.inPlaceDelivery ? { skipDm: true } : forcePlatformDm ? { skipDm: false } : {}),
    ...(args.replyAnchor ? { replyAnchor: args.replyAnchor } : {}),
    ...(args.botConfig.larkTransport?.mode === 'hosted' ? { platformUrl: args.botConfig.larkTransport.platformUrl } : {}),
  });
  if (result.ok) {
    const metadata: CredentialRequestMetadata = {
      ...(result.requestId ? { requestId: result.requestId } : {}),
      ...(result.authorizeUrl ? { authorizeUrl: result.authorizeUrl } : {}),
      ...(result.expiresAt !== undefined ? { expiresAt: result.expiresAt } : {}),
      ...(result.turnGrantId ? { turnGrantId: result.turnGrantId } : {}),
      ...(result.hostedTurn ? { hostedTurn: result.hostedTurn } : {}),
    };
    switch (result.status) {
      case 'sent': {
        if (!args.inPlaceDelivery) return { kind: 'sent', deduped: result.deduped, ...metadata };
        const { acceptsAuthority } = args.inPlaceDelivery;
        const deliveryAllowed = () => callerAllowed(args)
          && (!acceptsAuthority || (authorityStillCurrent() && acceptsAuthority(unionId, unionEpoch)));
        const platformUrl = activePlatformCredentialUrl(selectedPlatformUrl);
        const authorizeUrl = result.authorizeUrl ?? (result.requestId && platformUrl
          ? credentialRequestAuthorizeUrl(result.requestId, platformUrl) : undefined);
        try {
          if (!deliveryAllowed()) return { kind: 'unavailable', guardRefused: true };
          if (!result.requestId || !authorizeUrl) throw new Error('request metadata missing');
          const delivered = await args.inPlaceDelivery({
            ...metadata, requestId: result.requestId, authorizeUrl, tools,
            ...(acceptsAuthority ? { unionId, unionEpoch } : {}),
          });
          if (!deliveryAllowed()) return { kind: 'unavailable', guardRefused: true };
          return {
            kind: 'sent', deduped: result.deduped, delivery: 'in_place', ...metadata, authorizeUrl,
            ...(delivered ? { autoContinue: delivered.autoContinue } : {}),
          };
        } catch (error) {
          logger.warn(`[platform-auth] in-place authorization card not delivered: ${error instanceof Error ? error.message : String(error)}`);
          if (!deliveryAllowed()) return { kind: 'unavailable', guardRefused: true };
          // The platform deduplicates this person/app/tools/scopes request for
          // ten minutes, so the second call reuses requestId and adds its DM.
          // Carry the first frame's frozen epochs and binding key; the
          // recursive ask re-checks them before the skipDm=false request.
          return await ask({ ...args, inPlaceDelivery: undefined }, tools, scopes, d, onDispatch, true,
            { epoch, unionEpoch, bindingKey });
        }
      }
      case 'ready': {
        if(!callerAllowed(args))return{kind:'unavailable',guardRefused:true};
        const now=d.now();
        if(bindingKey&&bindingKey===activePlatformCredentialBindingKey()&&epoch===readCliAuthEpoch(args.openId??'')&&unionEpoch===readCliAuthEpoch(unionId)){
          const receipt:PlatformAuthorizationReadyReceipt={appId:args.botConfig.larkAppId,openId:args.openId,unionId,tools,scopes,
            bindingKey,epoch,unionEpoch,issuedAt:now,expiresAt:Math.min(now+5*60_000,result.expiresAt??Infinity)};
          for(const observer of readyObservers)try{observer(receipt);}catch{/* optional host checkpoint recording must not change provider response */}
        }
        return { kind: 'ready', ...metadata };
      }
      case 'undeliverable':
        logger.warn(`[platform-auth] platform could not deliver the authorization card: ${result.detail}`);
        return { kind: 'undeliverable', ...metadata };
    }
  }
  switch (result.reason) {
    case 'not_deployed': return { kind: 'legacy' };
    case 'request_cap': return { kind: 'request_cap' };
    case 'scope_not_enabled': {
      // Only a scoped Lark request has a meaningful fallback. In particular, a
      // non-Lark-only response must never recurse into the identical tool set.
      if (!tools.includes('lark-cli') || scopes.length === 0) return unavailable('invalid scope_not_enabled response');
      if (!callerAllowed(args) || !authorityStillCurrent()) return { kind: 'unavailable', guardRefused: true };
      const remember = () => rememberPlatformScopeFallback({
        platformUrl: activePlatformCredentialUrl(selectedPlatformUrl),
        appId: args.botConfig.larkAppId,
        ...(args.openId ? { openId: args.openId } : {}),
        unionId,
      }, scopes, result.notEnabledScopes, d.now());
      logger.info(`[platform-auth] platform app has not enabled Lark scopes: ${result.notEnabledScopes.join(' ')}`);
      const otherTools = tools.filter(tool => tool !== 'lark-cli');
      if (otherTools.length === 0) {
        remember();
        return { kind: 'scope_not_enabled', notEnabledScopes: result.notEnabledScopes };
      }
      // Phase 1 rejects the whole mixed request before storing it or sending any
      // card. Preserve the other tools with a scope-free request under the same
      // caller fence; never drop them with Lark's fallback.
      const otherToolsResult = await ask(
        { ...args, unionId, tools: otherTools, scopes: [] },
        otherTools, [], d, onDispatch,
      );
      if ((otherToolsResult.kind === 'unavailable' && otherToolsResult.guardRefused)
        || !callerAllowed(args) || !authorityStillCurrent()) return { kind: 'unavailable', guardRefused: true };
      remember();
      return { kind: 'scope_not_enabled', notEnabledScopes: result.notEnabledScopes, otherToolsResult };
    }
    case 'unbound': return unavailable('machine is not bound to a platform');
    case 'failed': return unavailable(result.detail,!!result.writeOutcomeUnknown);
  }
}

function unavailable(detail: string,writeOutcomeUnknown=false): PlatformAuthorizationRequestResult {
  logger.warn(`[platform-auth] authorization card not requested: ${detail}`);
  return { kind: 'unavailable',...(writeOutcomeUnknown?{writeOutcomeUnknown:true as const}:{}) };
}

/** @internal test-only */
export function __resetPlatformAuthorizationRequestForTest(): void {
  recent.clear();
  inFlight.clear();
}
