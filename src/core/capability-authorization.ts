/**
 * Authorization for runs nobody attends (scheduled turns, background jobs).
 *
 * A person who creates a schedule is offered Lark/ByteCloud authorization
 * entries ({@link offerAuthorizationAtCreation}). Meego is requested only for
 * a Meego command or an explicit login. At fire time
 * nothing interactive happens: a governed command that finds no credentials is
 * refused, and the wrapper asks the daemon for the one private notice
 * ({@link requestUnattendedAuthorization}).
 */
import { logger } from '../utils/logger.js';
import { t, type Locale } from '../i18n/index.js';
import type { BotConfig } from '../bot-registry.js';
import { beginBytedcliLogin, describeBytedcliAuth } from '../services/bytedcli-auth.js';
import { beginLarkCliLogin, describeLarkCliAuth } from '../services/lark-cli-auth.js';
import { confirmMeegoLoginLinkDelivery, meegoLoginLinkStillCurrent, meegoLoginUrlStillCurrent, onMeegoChallengeGone, onMeegoLoginCompleted, onMeegoLoginNotSaved, requestMeegoLogin } from '../services/meego-auth.js';
import { sharedLoginConsented, sharedLoginDeclined } from '../services/shared-login-consent.js';
import { SHARED_LOGIN_CONSENT_ACTION, sharedLoginConsentCard } from '../im/lark/shared-login-consent-card.js';
import { hasMeegoLogin, type MeegoTenant } from '../services/bytedcli-home.js';
import { capabilityOn, credentialSourceOf, TRIGGER_USER_AUTH_TOOLS, type TriggerUserAuthTool } from '../services/trigger-user-auth.js';
import type { ToolIdentityOutcome } from './turn-cli-identity.js';
import { capabilityOfTool, policyFromConfig } from './identity-policy.js';
import { platformAuthorizeUrl, platformBindingUrlForTransport } from './platform-credential-source.js';
import { askPlatformToAuthorize, type PlatformAuthorizationRequestArgs } from './platform-authorization-request.js';
import {
  userTokenAuthState,
  generateAuthUrl,
  trackAuthorizationCodeRequest,
  type UserAuthorizationRequest,
} from '../utils/user-token.js';
import { deliverUserAuthorizationCard } from './user-authorization-card.js';
import { botAppUserOAuthConfigured } from './lark-tool-platform-credential.js';
import * as scheduler from './scheduler.js';
import { parseScheduledTurnId } from './scheduled-turn-provenance.js';
import { normalizeBrand } from '../im/lark/lark-hosts.js';
import { sendEphemeralCard, sendUserMessage } from '../im/lark/client.js';
import {
  addAuthLinkButtons,
  authLinkButtonCard,
  AuthLinkWriteCancelledError,
  authorizationAttemptMayHaveCommitted,
  directOrEphemeral,
} from './auth-link-delivery.js';
import { extractLarkBusinessCode, LARK_CODE_USER_OUT_OF_AVAILABILITY } from '../im/lark/lark-errors.js';
import {
  hasPriorUncertainCardAttempt,
  markErrorWithPriorUncertainCardAttempt,
} from '../im/lark/card-text-fallback.js';
import type { ScheduledTask } from '../types.js';
import { meegoLoginCommand } from './provider-auth-request.js';
import { hasReason, NOT_AUTHORIZED_REASONS } from './refusal-reasons.js';

type SendDirect = (openId: string, text: string, linkCurrent?: () => boolean) => Promise<unknown>;

/** Tracks senders created by {@link privateCardSender} and {@link privateNoticeSender}
 *  so per-provider generation fences reach their underlying beforeWrite hooks without
 *  altering the 2-argument call signature expected by arbitrary external callbacks. */
const privateSenders = new WeakSet<SendDirect>();

function invokePrivateSender(
  sender: SendDirect,
  openId: string,
  payload: string,
  current: () => boolean,
  explicitGuard?: () => boolean,
): Promise<unknown> {
  if (!current()) return Promise.reject(new AuthLinkWriteCancelledError());
  return explicitGuard || privateSenders.has(sender)
    ? sender(openId, payload, current)
    : sender(openId, payload);
}

/** Provider errors may quote the entire submitted card, including its OAuth URL. */
function authorizationErrorLabel(error: unknown): string {
  if (error instanceof AuthLinkWriteCancelledError) return 'AuthLinkWriteCancelledError';
  const code = extractLarkBusinessCode(error);
  if (code !== undefined) return `code=${code}`;
  if (error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,80}$/.test(error.name)) return error.name;
  return 'Error';
}

/** The sender of a task's authorization notices: a direct message, else a card only that person sees in the task's chat (none in a one-to-one chat). */
/** Like {@link privateNoticeSender}, for an interactive card. */
export function privateCardSender(appId: string, chat: { chatId?: string; chatType?: string }, isCurrent?: () => boolean): SendDirect {
  const { chatId } = chat;
  const sender: SendDirect = async (to, card, linkCurrent) => {
    const stillCurrent = () => isCurrent?.() !== false && linkCurrent?.() !== false;
    const beforeWrite = () => { if (!stillCurrent()) throw new AuthLinkWriteCancelledError(); };
    try {
      return await sendUserMessage(appId, to, card, 'interactive', undefined, undefined, { beforeWrite });
    } catch (error) {
      if (error instanceof AuthLinkWriteCancelledError || !chatId || chat.chatType === 'p2p') throw error;
      if (!stillCurrent()) {
        const cancelled = new AuthLinkWriteCancelledError();
        if (authorizationAttemptMayHaveCommitted(error)) markErrorWithPriorUncertainCardAttempt(cancelled);
        throw cancelled;
      }
      try {
        return await sendEphemeralCard(appId, chatId, to, card, { beforeWrite });
      } catch (fallbackError) {
        // Keep the first DM's uncertain commit evidence on the fallback error;
        // otherwise a later pre-write cancellation looks safe to retry.
        if (authorizationAttemptMayHaveCommitted(error)) markErrorWithPriorUncertainCardAttempt(fallbackError);
        throw fallbackError;
      }
    }
  };
  privateSenders.add(sender);
  return sender;
}

export function privateNoticeSender(appId: string, chat: { chatId?: string; chatType?: string }, isCurrent?: () => boolean): SendDirect {
  const { chatId } = chat;
  function requireCurrent() {
    if (isCurrent?.() === false) throw new AuthLinkWriteCancelledError();
  }
  const sender = directOrEphemeral(
    async (to, text, linkCurrent) => sendUserMessage(appId, to, text, 'text', undefined, undefined, {
      beforeWrite: () => {
        requireCurrent();
        if (linkCurrent?.() === false) throw new AuthLinkWriteCancelledError();
      },
    }),
    chatId && chat.chatType !== 'p2p'
      ? async (to, card, linkCurrent) => sendEphemeralCard(appId, chatId, to, card, {
          beforeWrite: () => {
            requireCurrent();
            if (linkCurrent?.() === false) throw new AuthLinkWriteCancelledError();
          },
        })
      : undefined,
  );
  const wrapped: SendDirect = (to, text, linkCurrent) => sender(to, text, () =>
    isCurrent?.() !== false && linkCurrent?.() !== false);
  privateSenders.add(wrapped);
  return wrapped;
}

/** What an unattended refusal can ask botmux to notify about. */
export type UnattendedProvider = TriggerUserAuthTool | 'meego';

/** Whether the platform issues this provider's credentials on this host: the host is bound and the bot's source is not local. */
function platformBacked(botConfig: BotConfig, provider: UnattendedProvider): boolean {
  return provider !== 'meego'
    && credentialSourceOf(botConfig.triggerUserAuth, capabilityOfTool(provider)) !== 'local'
    && !!platformAuthorizeUrl(platformBindingUrlForTransport(botConfig.larkTransport));
}

/**
 * Where a person who has no credentials gets them when the platform does not
 * issue them: a device login link (the same one until its challenge expires,
 * then a fresh one). Undefined when the credentials can only come from a
 * platform this host is not bound to.
 */
async function authorizationLink(tool: TriggerUserAuthTool, botConfig: BotConfig, openId: string): Promise<string | undefined> {
  if (credentialSourceOf(botConfig.triggerUserAuth, capabilityOfTool(tool)) === 'platform') return undefined;
  return (tool === 'bytedcli' ? await beginBytedcliLogin(openId) : await beginLarkCliLogin(openId))?.authUrl;
}

/** Whether the person holds credentials here, read-only: a ByteCloud login, or for lark-cli a device login HOME or a stored bot-app user token. An outage or unreadable state is `unknown`, never a lapse. */
async function localLoginState(tool: TriggerUserAuthTool, botConfig: BotConfig, openId: string): Promise<'authorized' | 'needs-login' | 'unknown'> {
  if (tool === 'bytedcli') return (await describeBytedcliAuth(openId)).state;
  const home = describeLarkCliAuth(openId).state;
  if (home === 'authorized' || !botConfig.larkAppId) return home;
  const token = userTokenAuthState(botConfig.larkAppId, normalizeBrand(botConfig.brand), openId).state;
  if (token === 'authorized') return 'authorized';
  return home === 'unknown' || token === 'unknown' ? 'unknown' : 'needs-login';
}

/** Whether the person definitely has no credentials. The platform has no read-only probe, so where credentials can come from it nothing is judged. */
async function definitelyUnauthorized(tool: TriggerUserAuthTool, botConfig: BotConfig, openId: string): Promise<boolean> {
  const source = credentialSourceOf(botConfig.triggerUserAuth, capabilityOfTool(tool));
  if (source === 'platform'
    || (source === 'auto' && platformAuthorizeUrl(platformBindingUrlForTransport(botConfig.larkTransport)))) return false;
  return await localLoginState(tool, botConfig, openId) === 'needs-login';
}

/** Whether published identity text or a refusal carries a definite "not authorized" tag; an outage, an unavailable platform or no publication at all does not. */
export const definitelyNotAuthorized = (text: string | undefined): boolean => hasReason(text, NOT_AUTHORIZED_REASONS);

/** One enabled capability whose credential is missing. `platform`: the platform
 *  sends the person its own authorization card, so there is no link here. */
export interface AuthorizationEntry {
  provider: UnattendedProvider;
  url?: string;
  platform?: true;
  /** Converted from a definite platform scope refusal, with its own challenge TTL. */
  scopeFallback?: true;
  expiresAt?: number;
  /** In-memory Bot-app OAuth request. Its state is the exact card/poll binding;
   *  never serialize the request or its token-bearing poll result into notices. */
  authorization?: UserAuthorizationRequest;
  /** A legacy platform credentials-page URL delivered by botmux, not a new platform request. */
  platformLegacy?: true;
}

/**
 * The one builder of authorization entries, used by the creation offer, the
 * unattended notice and the attended refusal: enabled Lark/ByteCloud capabilities
 * whose credentials are definitely missing, each with its link. Meego is included
 * only when `known` carries an actual Meego refusal; creating a schedule or
 * requesting another provider must never start a Meego login challenge.
 * Whether a credential is missing is judged from stored state; device login
 * links come from the login flows. `known` is the provider whose
 * refusal led here (included without re-checking; `url` when the caller
 * already has its link); `except` leaves one provider out (the caller delivers
 * it itself).
 */
export async function missingAuthorizationEntries(botConfig: BotConfig, openId: string, opts: {
  known?: { provider: UnattendedProvider; url?: string | null }; except?: UnattendedProvider;
  /** The identity this person's current turn already published, per tool; when given it replaces the local login check. */
  published?: (tool: TriggerUserAuthTool) => string | undefined;
  /** Providers to omit before probing or minting login challenges (e.g. still inside creation cooldown). */
  skipProviders?: ReadonlySet<UnattendedProvider>;
  /** Schedule creation: let the platform perform its read-only-in-effect gap
   * check (POST creates a request only when something is missing). */
  probePlatform?: boolean;
} = {}): Promise<AuthorizationEntry[]> {
  const { known, except, published, skipProviders, probePlatform } = opts;
  const policy = policyFromConfig(botConfig.triggerUserAuth);
  const entries: AuthorizationEntry[] = [];
  for (const tool of TRIGGER_USER_AUTH_TOOLS) {
    if (tool === except || skipProviders?.has(tool) || !policy.capabilities.has(capabilityOfTool(tool))) continue;
    if (probePlatform && platformBacked(botConfig, tool)) {
      // A successful identity published by this exact creating turn is already
      // positive coverage evidence. Everything else (including no publication
      // or an outage) needs the platform's definite ready/missing answer.
      if (published?.(tool)?.includes("BOTMUX_IDENTITY_MODE='user'")) continue;
      entries.push({ provider: tool, platform: true });
      continue;
    }
    if (known?.provider !== tool) {
      // A session bound to the lark tool resolves lark-cli itself.
      if (tool === 'lark-cli' && botConfig.larkToolBinding !== false) continue;
      if (!await (published ? definitelyNotAuthorized(published(tool)) : definitelyUnauthorized(tool, botConfig, openId))) continue;
    }
    entries.push(platformBacked(botConfig, tool) ? { provider: tool, platform: true }
      : { provider: tool, url: known?.provider === tool && known.url !== undefined
        ? known.url ?? undefined : await authorizationLink(tool, botConfig, openId).catch(() => undefined) });
  }
  const includeMeego = except !== 'meego'
    && !skipProviders?.has('meego')
    && capabilityOn(botConfig.triggerUserAuth, 'meego')
    && known?.provider === 'meego';
  if (includeMeego) {
    entries.push({ provider: 'meego', url: known.url ?? undefined });
  }
  return entries;
}

/**
 * Platform-backed entries become one platform authorization card (the platform
 * delivers it, botmux never sees a link); a platform without that endpoint
 * leaves them as plain credentials-page entries. `rest` is what botmux still
 * delivers itself; `platform` is how the platform answered: `failed` when it
 * could not send the card or could not be asked (nothing reached the person),
 * `none` when no card was asked for.
 */
async function deliverPlatformEntries(args: {
  botConfig: BotConfig; openId: string; entries: readonly AuthorizationEntry[]; scopes?: readonly string[]; isCurrent?: () => boolean;
  /** Per-provider notice invalidation, combined with the caller's original fence for local OAuth tracking. */
  isEntryCurrent?: (provider: UnattendedProvider) => boolean;
  requestContext?: Pick<PlatformAuthorizationRequestArgs, 'sessionId' | 'turnId' | 'replyAnchor' | 'inPlaceDelivery'>;
}): Promise<{ rest: AuthorizationEntry[]; platform: 'none' | 'sent' | 'ready' | 'failed' }> {
  const rest = args.entries.filter(e => !e.platform);
  const platformEntries = args.entries.filter(e => e.platform);
  if (!platformEntries.length) return { rest, platform: 'none' };
  const requestedTools = [...new Set(
    platformEntries.map(e => e.provider).filter((p): p is TriggerUserAuthTool => p !== 'meego'),
  )];
  if (!requestedTools.length) return { rest, platform: 'none' };
  const result = await askPlatformToAuthorize({
    botConfig: args.botConfig, openId: args.openId, tools: requestedTools, scopes: args.scopes, isCurrent: args.isCurrent,
    ...args.requestContext,
  });
  const bindingUrl = platformBindingUrlForTransport(args.botConfig.larkTransport);
  if (result.kind === 'legacy') {
    const url = platformAuthorizeUrl(bindingUrl) ?? undefined;
    return { rest: [...platformEntries.map(({ provider }) => ({ provider, url, platformLegacy: true as const })), ...rest], platform: 'none' };
  }
  if (result.kind === 'scope_not_enabled') {
    const other = result.otherToolsResult;
    const otherRest = other?.kind === 'legacy'
      ? platformEntries.filter(e => e.provider !== 'lark-cli')
        .map(({ provider }): AuthorizationEntry => ({ provider, url: platformAuthorizeUrl(bindingUrl) ?? undefined, platformLegacy: true }))
      : [];
    let platform: 'none' | 'sent' | 'ready' | 'failed' = other?.kind === 'sent' || other?.kind === 'ready'
      ? other.kind
      : !other || other.kind === 'legacy'
        ? 'none'
        : 'failed';
    const larkFallbackAllowed = requestedTools.includes('lark-cli')
      && capabilityOn(args.botConfig.triggerUserAuth, 'lark-user')
      && credentialSourceOf(args.botConfig.triggerUserAuth, 'lark-user') === 'auto'
      && botAppUserOAuthConfigured(args.botConfig);
    if (larkFallbackAllowed) {
      if (args.isCurrent?.() === false || args.isEntryCurrent?.('lark-cli') === false) {
        return { rest: [...otherRest, ...rest], platform: 'failed' };
      }
      try {
        // This unattended entry needs the exact requested scopes, so use the
        // existing Bot-app authorization-code flow rather than lark-cli's fixed
        // scope device login. The non-Lark platform result remains independent.
        const { authUrl, state, expiresAt } = generateAuthUrl(
          args.botConfig.larkAppId, args.botConfig.larkAppSecret, normalizeBrand(args.botConfig.brand),
          [...(args.scopes ?? [])], args.openId, args.botConfig.openApiBaseUrl, args.botConfig.clientAssertion,
        );
        const authorization = trackAuthorizationCodeRequest({
          appId: args.botConfig.larkAppId, appSecret: args.botConfig.larkAppSecret,
          brand: normalizeBrand(args.botConfig.brand), openId: args.openId,
          state, authUrl, expiresAt,
          isCurrent: () => args.isCurrent?.() !== false && args.isEntryCurrent?.('lark-cli') !== false,
          ...(args.botConfig.openApiBaseUrl ? { openApiBaseUrl: args.botConfig.openApiBaseUrl } : {}),
          ...(args.botConfig.clientAssertion ? { clientAssertion: args.botConfig.clientAssertion } : {}),
        });
        logger.info(`[unattended-auth] using bot-app OAuth after platform rejected scopes: ${result.notEnabledScopes.join(' ')}`);
        return { rest: [{ provider: 'lark-cli', url: authUrl, scopeFallback: true, expiresAt, authorization }, ...otherRest, ...rest], platform };
      } catch (error) {
        logger.warn(`[unattended-auth] local scope fallback unavailable: ${authorizationErrorLabel(error)}`);
      }
    }
    logger.warn(`[unattended-auth] platform app has not enabled scopes: ${result.notEnabledScopes.join(' ')}`);
    // Lark did not get a local entry: never let a successful ByteCloud follow-up
    // masquerade as completion of the whole atomic request. Its card was still
    // requested, but the combined notice remains failed until Lark is resolved.
    platform = 'failed';
    return { rest: [...otherRest, ...rest], platform };
  }
  if (result.kind === 'sent' || result.kind === 'ready') return { rest, platform: result.kind };
  logger.warn(`[unattended-auth] platform authorization card not sent: ${result.kind}`);
  return { rest, platform: 'failed' };
}

type NoticeTenantKey = MeegoTenant | '';
const noticeTenantKey = (provider: UnattendedProvider, tenant?: MeegoTenant): NoticeTenantKey =>
  provider === 'meego' ? tenant ?? '' : '';

/** Hierarchical invalidation: revocation bumps `all`, a provider-wide clear
 *  bumps `providers`, and a tenant-scoped Meego event bumps only `tenants`.
 *  Snapshots let an in-flight asynchronous notice prove it is still current
 *  before claiming dedup state or sending a stale link. */
interface NoticeGenerationState {
  all: number;
  providers: Map<UnattendedProvider, number>;
  tenants: Map<string, number>;
}
interface NoticeGenerationSnapshot {
  openId: string;
  all: number;
  providers: Map<UnattendedProvider, number>;
  tenants: Map<string, number>;
}
const noticeGenerations = new Map<string, NoticeGenerationState>();
const tenantGenerationKey = (provider: UnattendedProvider, tenant: NoticeTenantKey) => JSON.stringify([provider, tenant]);

function snapshotNoticeGeneration(openId: string): NoticeGenerationSnapshot {
  const state = noticeGenerations.get(openId);
  return {
    openId,
    all: state?.all ?? 0,
    providers: new Map(state?.providers),
    tenants: new Map(state?.tenants),
  };
}

function noticeGenerationCurrent(snapshot: NoticeGenerationSnapshot, provider: UnattendedProvider, tenant: NoticeTenantKey): boolean {
  const state = noticeGenerations.get(snapshot.openId);
  const tenantKey = tenantGenerationKey(provider, tenant);
  return (state?.all ?? 0) === snapshot.all
    && (state?.providers.get(provider) ?? 0) === (snapshot.providers.get(provider) ?? 0)
    && (state?.tenants.get(tenantKey) ?? 0) === (snapshot.tenants.get(tenantKey) ?? 0);
}

function bumpNoticeGeneration(openId: string, provider?: UnattendedProvider, tenant?: NoticeTenantKey): void {
  let state = noticeGenerations.get(openId);
  if (!state) {
    state = { all: 0, providers: new Map(), tenants: new Map() };
    noticeGenerations.set(openId, state);
  }
  if (!provider) {
    state.all += 1;
  } else if (tenant === undefined) {
    state.providers.set(provider, (state.providers.get(provider) ?? 0) + 1);
  } else {
    const key = tenantGenerationKey(provider, tenant);
    state.tenants.set(key, (state.tenants.get(key) ?? 0) + 1);
  }
}

interface OfferRecord {
  at: number;
  url?: string;
  /** The provider may have accepted the card/text, but its response was lost. */
  outcomeUnknown?: boolean;
  /** Settlement time of that uncertain outcome, not the claim's start time. */
  unknownAt?: number;
  openId: string;
  provider: UnattendedProvider;
  tenant: NoticeTenantKey;
}
interface LastSentRecord {
  marker: string;
  at: number;
  /** Actual local OAuth challenge expiry, when a platform entry was converted. */
  expiresAt?: number;
  /** Requested scopes for a scopeFallback entry so a different scope refusal is never suppressed. */
  scopesMarker?: string;
  /** Revalidate immediately when the credential-source policy changes. */
  policyKey?: string;
  /** The provider may have accepted the card/text, but its response was lost. */
  outcomeUnknown?: boolean;
  /** Settlement time of that uncertain outcome, not the claim's start time. */
  unknownAt?: number;
  openId: string;
  provider: UnattendedProvider;
  tenant: NoticeTenantKey;
}

/** Creation offers already made per app, person and Lark/ByteCloud provider. */
const offeredAt = new Map<string, OfferRecord>();
/** Last lapse notice per task, person, provider and Meego tenant. */
const lastSent = new Map<string, LastSentRecord>();
/** A creation cooldown must never outlive the link it suppresses. Longer-lived
 *  challenges are further deduplicated by their exact live URL below. */
const CREATION_OFFER_COOLDOWN_MS: Readonly<Partial<Record<UnattendedProvider, number>>> = {
  'lark-cli': 9 * 60_000,
  bytedcli: 50 * 60_000,
};
/** Longer than either creation device-login challenge TTL (lark-cli 9m, ByteCloud 50m)
 *  so live-URL dedup holds for the full challenge lifetime while bounding memory. */
const CREATION_OFFER_RETENTION_MS = 60 * 60_000;
const DAY_MS = 86_400_000;
const LINK_NOTICE_INTERVAL_MS = 60 * 60_000;
// Unknown writes retain the claim for a full existing notice cadence, then may
// retry. One hour bounds duplicates while preventing permanent silent lapses.
const UNKNOWN_OUTCOME_RETRY_MS = LINK_NOTICE_INTERVAL_MS;
const LAST_SENT_RETENTION_MS = 2 * DAY_MS;
const MAX_LAST_SENT_ENTRIES = 10_000;
const MAX_OFFERED_AT_ENTRIES = 10_000;
const PRUNE_SWEEP_INTERVAL_MS = 60_000;
let lastSentPrunedAt = 0;

function pruneOfferedAt(now: number): void {
  for (const [key, rec] of offeredAt) {
    const expiry = Math.max(
      rec.at + CREATION_OFFER_RETENTION_MS,
      rec.unknownAt !== undefined ? rec.unknownAt + UNKNOWN_OUTCOME_RETRY_MS : 0,
    );
    if (now >= expiry) offeredAt.delete(key);
  }
  while (offeredAt.size > MAX_OFFERED_AT_ENTRIES) {
    const oldestKey = offeredAt.keys().next().value;
    if (oldestKey === undefined) break;
    offeredAt.delete(oldestKey);
  }
}

function setOfferedAt(key: string, record: OfferRecord): void {
  offeredAt.delete(key);
  offeredAt.set(key, record);
  while (offeredAt.size > MAX_OFFERED_AT_ENTRIES) {
    const oldestKey = offeredAt.keys().next().value;
    if (oldestKey === undefined) break;
    offeredAt.delete(oldestKey);
  }
}

function pruneLastSent(now: number): void {
  if (now - lastSentPrunedAt >= PRUNE_SWEEP_INTERVAL_MS || now < lastSentPrunedAt) {
    lastSentPrunedAt = now;
    for (const [key, rec] of lastSent) {
      const expiry = Math.max(
        rec.at + LAST_SENT_RETENTION_MS,
        rec.expiresAt ?? 0,
        rec.unknownAt !== undefined ? rec.unknownAt + UNKNOWN_OUTCOME_RETRY_MS : 0,
      );
      if (now >= expiry) lastSent.delete(key);
    }
  }
  while (lastSent.size > MAX_LAST_SENT_ENTRIES) {
    const oldestKey = lastSent.keys().next().value;
    if (oldestKey === undefined) break;
    lastSent.delete(oldestKey);
  }
}

function setLastSent(key: string, record: LastSentRecord): void {
  lastSent.delete(key);
  lastSent.set(key, record);
  while (lastSent.size > MAX_LAST_SENT_ENTRIES) {
    const oldestKey = lastSent.keys().next().value;
    if (oldestKey === undefined) break;
    lastSent.delete(oldestKey);
  }
}

/**
 * A person already logged in to Meego through another bot, creating a task on a
 * bot they have not allowed to use that login, is asked once now rather than at
 * the task's first run. Nothing is asked of anyone without such a login: no
 * Meego login is started here.
 */
async function offerMeegoConsentAtCreation(args: {
  botConfig: BotConfig; openId: string; locale: Locale | undefined; sendCard: SendDirect;
  isCurrent?: () => boolean;
  generation: NoticeGenerationSnapshot;
}): Promise<void> {
  const { botConfig, openId, generation } = args;
  const current = () => args.isCurrent?.() !== false && noticeGenerationCurrent(generation, 'meego', '');
  if (!current()) return;
  if (!capabilityOn(botConfig.triggerUserAuth, 'meego') || sharedLoginConsented(botConfig.larkAppId, openId)
    || sharedLoginDeclined(botConfig.larkAppId, openId) || !hasMeegoLogin(openId)) return;
  const key = JSON.stringify([botConfig.larkAppId, openId, SHARED_LOGIN_CONSENT_ACTION]);
  const now = Date.now();
  pruneOfferedAt(now);
  const last = offeredAt.get(key);
  if (last) {
    if (last.outcomeUnknown) {
      if (now - (last.unknownAt ?? last.at) < UNKNOWN_OUTCOME_RETRY_MS) return;
    } else if (now - last.at < CREATION_OFFER_RETENTION_MS) {
      return;
    }
  }
  if (!current()) return;
  const record: OfferRecord = { at: now, openId, provider: 'meego', tenant: '' };
  setOfferedAt(key, record);
  const rollback = () => { if (offeredAt.get(key) === record) offeredAt.delete(key); };
  try {
    await invokePrivateSender(
      args.sendCard, openId,
      sharedLoginConsentCard({ openId, provider: 'Meego', locale: args.locale }),
      current,
    );
    if (!noticeGenerationCurrent(generation, 'meego', '')) rollback();
    else logger.info(`[unattended-auth] creation offer for ${openId} on ${botConfig.larkAppId}: Meego consent`);
  } catch (error) {
    if (authorizationWriteErrorOutcome(error) === 'unknown') {
      if (offeredAt.get(key) === record) {
        record.outcomeUnknown = true;
        record.unknownAt = Date.now();
      }
    } else {
      rollback();
    }
    logger.warn(`[unattended-auth] Meego consent card not delivered at creation: ${authorizationErrorLabel(error)}`);
  }
}

/**
 * Freeze a schedule-creation authorization route before its first await.
 * Runtime authority and the live bot registry are re-read on every call so a
 * removed/paused/retargeted task or a credential-policy edit cannot write a card.
 */
export function scheduleCreationAuthorizationFence(args: {
  appId: string;
  task: Pick<ScheduledTask, 'id' | 'ownerOpenId' | 'chatId'>;
  botConfig: Pick<BotConfig, 'larkAppId' | 'brand' | 'triggerUserAuth'>;
  liveBotConfig: () => Pick<BotConfig, 'larkAppId' | 'brand' | 'triggerUserAuth'>;
}, runtimeTask: typeof scheduler.getRuntimeTask = scheduler.getRuntimeTask): () => boolean {
  const taskId = args.task.id;
  const ownerOpenId = args.task.ownerOpenId;
  const chatId = args.task.chatId;
  const appId = args.botConfig.larkAppId;
  const brand = args.botConfig.brand;
  const policyKey = JSON.stringify(args.botConfig.triggerUserAuth ?? null);
  return () => {
    try {
      const task = runtimeTask(taskId, args.appId);
      const live = args.liveBotConfig();
      return !!task?.enabled
        && task.ownerOpenId === ownerOpenId && task.chatId === chatId
        && live.larkAppId === appId && live.brand === brand
        && JSON.stringify(live.triggerUserAuth ?? null) === policyKey;
    } catch { return false; }
  };
}

/**
 * Offers `openId` a private authorization delivery for every enabled
 * Lark/ByteCloud capability they definitely have no credentials for
 * (platform-backed ones arrive as the platform's own card). Stateful Bot-app
 * OAuth entries get a polling card; direct URLs get a private button card with
 * a text fallback. Meego waits for an actual Meego call or explicit login.
 * A capability offered to the person within the cooldown window — or with the exact same
 * live challenge link — is left out before minting new challenges. Never blocks
 * or fails the creation: problems are logged.
 */
export async function offerAuthorizationAtCreation(args: {
  botConfig: BotConfig; openId: string; locale: Locale | undefined; sendDirect: SendDirect;
  /** Interactive private transport for button cards and the shared-login consent card. */
  sendCard?: SendDirect;
  chatId?: string;
  botName?: string;
  isCurrent?: () => boolean;
  /** Set when the person is the sender of the turn that creates the task: what that turn published for them. */
  published?: (tool: TriggerUserAuthTool) => string | undefined;
  /** Live schedule-add context for a direct Bot's in-place precheck card. */
  requestContext?: Pick<PlatformAuthorizationRequestArgs, 'sessionId' | 'turnId' | 'replyAnchor' | 'inPlaceDelivery'>;
}): Promise<void> {
  const { botConfig, openId, locale } = args;
  if (args.isCurrent?.() === false) return;
  const generation = snapshotNoticeGeneration(openId);
  if (args.sendCard) {
    await offerMeegoConsentAtCreation({
      botConfig, openId, locale, sendCard: args.sendCard,
      ...(args.isCurrent ? { isCurrent: args.isCurrent } : {}),
      generation,
    });
    if (args.isCurrent?.() === false) return;
  }
  const keyFor = (provider: UnattendedProvider) => JSON.stringify([botConfig.larkAppId, openId, provider, noticeTenantKey(provider)]);
  const keyOf = (e: AuthorizationEntry) => keyFor(e.provider);
  try {
    // Check cooldown BEFORE probing or minting new device-login challenges so
    // cooled-down providers never spawn orphan challenges or background pollers.
    const preNow = Date.now();
    const skipProviders = new Set<UnattendedProvider>();
    for (const provider of TRIGGER_USER_AUTH_TOOLS) {
      const last = offeredAt.get(keyFor(provider));
      const cooldown = CREATION_OFFER_COOLDOWN_MS[provider];
      if (last && cooldown !== undefined && preNow - last.at < cooldown) skipProviders.add(provider);
    }
    if (skipProviders.size === TRIGGER_USER_AUTH_TOOLS.length) return;

    const missing = await missingAuthorizationEntries(botConfig, openId, {
      published: args.published, skipProviders, probePlatform: true,
    });
    if (args.isCurrent?.() === false) return;
    const now = Date.now();
    pruneOfferedAt(now);
    const due = missing.filter(e => {
      const tenant = noticeTenantKey(e.provider);
      if (!noticeGenerationCurrent(generation, e.provider, tenant)) return false;
      if (!e.platform && !e.url) return false;
      const last = offeredAt.get(keyOf(e));
      if (!last) return true;
      if (e.url !== undefined && last.url === e.url) return false;
      const cooldown = CREATION_OFFER_COOLDOWN_MS[e.provider];
      return cooldown !== undefined && now - last.at >= cooldown;
    });
    if (!due.length) return;
    const claimed = new Map<string, OfferRecord>();
    for (const e of due) {
      const key = keyOf(e);
      const record: OfferRecord = {
        at: now, openId, provider: e.provider, tenant: noticeTenantKey(e.provider),
        ...(e.url !== undefined ? { url: e.url } : {}),
      };
      claimed.set(key, record);
      setOfferedAt(key, record);
    }
    const rollback = (key: string) => {
      const rec = claimed.get(key);
      if (rec && offeredAt.get(key) === rec) offeredAt.delete(key);
    };
    let entries: AuthorizationEntry[];
    let platform: 'none' | 'sent' | 'ready' | 'failed';
    try {
      ({ rest: entries, platform } = await deliverPlatformEntries({
        botConfig, openId, entries: due, requestContext: args.requestContext, isCurrent: args.isCurrent,
        isEntryCurrent: provider => noticeGenerationCurrent(generation, provider, noticeTenantKey(provider)),
      }));
    } catch (e) {
      for (const key of claimed.keys()) rollback(key);
      throw e;
    }
    for (const e of entries) {
      if (!e.scopeFallback || !e.url) continue;
      const rec = claimed.get(keyOf(e));
      if (rec) rec.url = e.url;
    }
    for (const e of due) {
      if (!noticeGenerationCurrent(generation, e.provider, noticeTenantKey(e.provider))) rollback(keyOf(e));
    }
    const directRestKeys = new Set(entries.filter(e => !!e.url).map(e => keyOf(e)));
    if (platform === 'ready' || platform === 'failed') {
      for (const e of due.filter(entry => entry.platform)) {
        if (!directRestKeys.has(keyOf(e))) rollback(keyOf(e));
      }
    }
    for (const e of entries) {
      if (!e.url) rollback(keyOf(e));
    }
    const directEntries = entries.filter(e => !!e.url
      && noticeGenerationCurrent(generation, e.provider, noticeTenantKey(e.provider)));
    if (directEntries.length) {
      const { delivered, failed } = await deliverAuthorizationEntries({
        appId: botConfig.larkAppId, ...(args.botName ? { botName: args.botName } : {}),
        openId, locale, ...(args.chatId ? { chatId: args.chatId } : {}), creation: true,
        sendDirect: args.sendDirect, ...(args.sendCard ? { sendCard: args.sendCard } : {}),
        ...(args.isCurrent ? { isCurrent: args.isCurrent } : {}),
        isEntryCurrent: provider => noticeGenerationCurrent(generation, provider, noticeTenantKey(provider)),
      }, directEntries);
      for (const entry of failed) rollback(keyOf(entry));
      if (delivered.length) {
        logger.info(`[unattended-auth] creation offer for ${openId} on ${botConfig.larkAppId}: ${delivered.map(e => e.provider).join(', ')}`
          + ` judged missing from ${args.published ? 'the creating turn\'s identity' : 'local login state'}`);
      }
    }
  } catch (e) {
    logger.warn(`[unattended-auth] could not offer authorization at creation: ${authorizationErrorLabel(e)}`);
  }
}

const capabilityOfProvider = (provider: UnattendedProvider) => provider === 'meego' ? 'meego' : capabilityOfTool(provider);

interface AuthorizationEntryDeliveryArgs {
  appId: string;
  botName?: string;
  openId: string;
  locale: Locale | undefined;
  chatId?: string;
  taskName?: string;
  creation: boolean;
  scopes?: readonly string[];
  tenant?: MeegoTenant;
  sendDirect: SendDirect;
  sendCard?: SendDirect;
  isCurrent?: () => boolean;
  isEntryCurrent: (provider: UnattendedProvider) => boolean;
  /** Meego failed-generation fence, folded into the compound notice writes. */
  meegoLinkCurrent?: () => boolean;
}

function authorizationEntryNotice(args: AuthorizationEntryDeliveryArgs, entry: AuthorizationEntry): string {
  const context = args.creation
    ? t('creation.auth_entry', undefined, args.locale)
    : t('unattended.lapse_notice', {
      task: args.taskName ?? t('unattended.run_label', undefined, args.locale),
      capabilities: capabilityOfProvider(entry.provider),
    }, args.locale);
  if (!entry.scopeFallback) return context;
  return [context, t('auth_link.scope_fallback_notice', {
    scopes: [...(args.scopes ?? [])].join(' '),
  }, args.locale)].join('\n');
}

function authorizationEntriesText(args: AuthorizationEntryDeliveryArgs, entries: readonly AuthorizationEntry[]): string {
  const primary = entries[0]!;
  const lines = [authorizationEntryNotice(args, primary)];
  for (const entry of entries) {
    lines.push(t('unattended.lapse_entry', {
      capability: capabilityOfProvider(entry.provider),
      where: entry.url ?? t(entry.provider === 'meego' ? 'unattended.how_meego'
        : entry.provider === 'bytedcli' ? 'unattended.how_bytecloud' : 'unattended.how_lark', undefined, args.locale),
    }, args.locale));
  }
  for (const entry of entries) {
    if (entry.provider === 'meego' && entry.url) {
      lines.push(t('unattended.meego_completion_hint', { command: meegoLoginCommand(args.tenant) }, args.locale));
    }
  }
  return lines.join('\n');
}

function additionalAuthorizationLinks(
  args: AuthorizationEntryDeliveryArgs,
  entries: readonly AuthorizationEntry[],
  primary: AuthorizationEntry,
) {
  return entries.filter(entry => entry !== primary && !!entry.url).map(entry => ({
    text: t('auth_link.also_needed_card', { capability: capabilityOfProvider(entry.provider), url: entry.url! }, args.locale),
    buttonText: t(entry.platformLegacy ? 'auth_link.platform_action_button' : 'auth_link.action_button', undefined, args.locale),
    url: entry.url!,
  }));
}

type AuthorizationEntryDeliveryOutcome = 'delivered' | 'confirmed_undelivered' | 'unknown';

function provenPreWriteCancellation(error: unknown): boolean {
  return error instanceof AuthLinkWriteCancelledError && !hasPriorUncertainCardAttempt(error);
}

function authorizationWriteErrorOutcome(error: unknown): Exclude<AuthorizationEntryDeliveryOutcome, 'delivered'> {
  if (provenPreWriteCancellation(error)) return 'confirmed_undelivered';
  if (hasPriorUncertainCardAttempt(error)) return 'unknown';
  // Availability refusal is a definite no-write outcome; preserve the existing
  // immediate retry for users who later enter the bot's availability range.
  if (extractLarkBusinessCode(error) === LARK_CODE_USER_OUT_OF_AVAILABILITY) return 'confirmed_undelivered';
  // Internal errors, in-flight sends, 5xx and response loss are not proof of
  // non-delivery. Only deterministic pre-commit failures may release a claim.
  return authorizationAttemptMayHaveCommitted(error) ? 'unknown' : 'confirmed_undelivered';
}

/** Deliver a compound private notice with one card and, when needed, one text
 * fallback. Every entry shares the write outcome so per-provider claims can be
 * rolled back or retained together without sending one message per capability. */
async function deliverAuthorizationEntries(
  args: AuthorizationEntryDeliveryArgs,
  entries: readonly AuthorizationEntry[],
): Promise<{
  delivered: AuthorizationEntry[];
  failed: AuthorizationEntry[];
  unknown: AuthorizationEntry[];
}> {
  const result = { delivered: [] as AuthorizationEntry[], failed: [] as AuthorizationEntry[], unknown: [] as AuthorizationEntry[] };
  const currentEntries = entries.filter(entry => args.isEntryCurrent(entry.provider));
  for (const entry of entries) if (!currentEntries.includes(entry)) result.failed.push(entry);
  if (!currentEntries.length || args.isCurrent?.() === false) {
    result.failed.push(...currentEntries);
    return result;
  }
  const primary = currentEntries[0]!;
  const dynamicOAuth = currentEntries.find(entry => entry.provider === 'lark-cli' && !!entry.authorization?.state);
  const current = () => args.isCurrent?.() !== false
    && args.meegoLinkCurrent?.() !== false
    && currentEntries.every(entry => args.isEntryCurrent(entry.provider));
  const settle = (outcome: AuthorizationEntryDeliveryOutcome): void => {
    if (outcome === 'delivered') result.delivered.push(...currentEntries);
    else if (outcome === 'unknown') result.unknown.push(...currentEntries);
    else result.failed.push(...currentEntries);
  };
  let cardOutcome: Exclude<AuthorizationEntryDeliveryOutcome, 'delivered'> | undefined;
  try {
    if (dynamicOAuth) {
      const delivered = await deliverUserAuthorizationCard({
        appId: args.appId,
        botName: args.botName ?? args.appId,
        openId: args.openId,
        locale: args.locale,
        notice: authorizationEntryNotice(args, dynamicOAuth),
        successDetail: t('unattended.auth_success', undefined, args.locale),
        additionalLinks: additionalAuthorizationLinks(args, currentEntries, dynamicOAuth),
        privateChat: false,
        authorization: dynamicOAuth.authorization!,
        ...(args.chatId ? { chatId: args.chatId } : {}),
        // Unattended notices never add a public group hint, including delivery errors.
        replyText: async () => undefined,
        replyCard: async () => { throw new Error('in-place unattended OAuth delivery is disabled'); },
        isCurrent: current,
        beforeWrite: () => { if (!current()) throw new AuthLinkWriteCancelledError(); },
      });
      if ((delivered.delivery === 'inline' || delivered.delivery === 'dm' || delivered.delivery === 'ephemeral')
        && delivered.messageId) {
        settle('delivered');
        return result;
      }
      if (delivered.delivery === 'cancelled_before_write') {
        settle('confirmed_undelivered');
        return result;
      }
      // dm_failed also covers a provider-accepted write whose response was lost.
      cardOutcome = delivered.delivery === 'content_rejected' || delivered.delivery === 'out_of_range'
        ? 'confirmed_undelivered' : 'unknown';
    } else if (primary.url && args.sendCard) {
      const meegoHint = currentEntries.some(entry => entry.provider === 'meego' && !!entry.url)
        ? t('unattended.meego_completion_hint', { command: meegoLoginCommand(args.tenant) }, args.locale)
        : undefined;
      const card = addAuthLinkButtons(authLinkButtonCard({
        title: t('auth_link.action_required_title', undefined, args.locale),
        text: authorizationEntryNotice(args, primary),
        url: primary.url,
        buttonText: t(primary.platformLegacy ? 'auth_link.platform_action_button' : 'auth_link.action_button', undefined, args.locale),
        footer: [t('auth_link.action_completion_hint', undefined, args.locale), meegoHint].filter(Boolean).join('\n'),
      }), additionalAuthorizationLinks(args, currentEntries, primary));
      await invokePrivateSender(args.sendCard, args.openId, card, current, args.meegoLinkCurrent);
      if (args.meegoLinkCurrent?.() === false) {
        settle('confirmed_undelivered');
        return result;
      }
      settle('delivered');
      return result;
    }
  } catch (error) {
    logger.warn(`[unattended-auth] authorization card failed, trying private text: ${authorizationErrorLabel(error)}`);
    if (provenPreWriteCancellation(error)) {
      settle('confirmed_undelivered');
      return result;
    }
    cardOutcome = authorizationWriteErrorOutcome(error);
  }
  if (!current()) {
    settle(cardOutcome ?? 'confirmed_undelivered');
    return result;
  }
  try {
    const text = authorizationEntriesText(args, currentEntries);
    await invokePrivateSender(args.sendDirect, args.openId, text, current, args.meegoLinkCurrent);
    if (args.meegoLinkCurrent?.() === false) {
      settle('confirmed_undelivered');
      return result;
    }
    settle('delivered');
  } catch (error) {
    logger.warn(`[unattended-auth] private authorization text not delivered: ${authorizationErrorLabel(error)}`);
    const textOutcome = authorizationWriteErrorOutcome(error);
    settle(cardOutcome === 'unknown' || textOutcome === 'unknown' ? 'unknown' : 'confirmed_undelivered');
  }
  return result;
}

/** Invalidate first, then delete matching durable-in-this-process dedup records.
 *  Invalidation also stops an older asynchronous assembly from writing a record
 *  back after this clear. Omitting tenant means every tenant of the provider. */
function clearAuthorizationNoticeRecords(
  openId: string,
  provider: UnattendedProvider | undefined,
  tenant: NoticeTenantKey | undefined,
  includeLapseRecords: boolean,
): void {
  bumpNoticeGeneration(openId, provider, tenant);
  const matches = (rec: OfferRecord | LastSentRecord) => rec.openId === openId
    && (!provider || rec.provider === provider)
    && (tenant === undefined || rec.tenant === tenant);
  for (const [key, rec] of offeredAt) if (matches(rec)) offeredAt.delete(key);
  if (includeLapseRecords) for (const [key, rec] of lastSent) if (matches(rec)) lastSent.delete(key);
}

/** Forget creation-offer and unattended-lapse dedup records for `openId`.
 *  A provider without a tenant clears every tenant; Meego events pass an
 *  explicit tenant key (`''` is the default tenant) to clear only that tenant. */
export function clearAuthorizationNoticesForUser(
  openId: string,
  provider?: UnattendedProvider,
  tenant?: NoticeTenantKey,
): void {
  clearAuthorizationNoticeRecords(openId, provider, tenant, true);
}

onMeegoLoginCompleted((openId, tenant) => {
  clearAuthorizationNoticesForUser(openId, 'meego', noticeTenantKey('meego', tenant));
});
onMeegoChallengeGone((openId, tenant) => {
  // Reject an in-flight notice containing the retired challenge while keeping
  // the existing lapse rate limit for subsequent replacement links.
  clearAuthorizationNoticeRecords(openId, 'meego', noticeTenantKey('meego', tenant), false);
});
onMeegoLoginNotSaved((openId, tenant) => {
  // A terminal host-side failure supersedes every in-flight link notice. Its
  // dedicated unattended text contains no URL and has independent dedup state.
  clearAuthorizationNoticeRecords(openId, 'meego', noticeTenantKey('meego', tenant), false);
});

/** Forgets the lapse notices, creation offers and invalidation state (tests). */
export function __resetUnattendedNoticesForTest(): void {
  lastSent.clear();
  offeredAt.clear();
  noticeGenerations.clear();
  lastSentPrunedAt = 0;
}

const lapseKey = (
  appId: string,
  taskId: string,
  openId: string,
  provider: UnattendedProvider,
  tenant: NoticeTenantKey,
) => JSON.stringify([appId, taskId, openId, provider, tenant]);

/**
 * The task an unattended turn belongs to, for the lapse key and text: a
 * scheduled turn names it, a background job knows it; any other unattended turn
 * (external trigger, workflow event) is keyed by its session and called by a fixed label.
 */
export function unattendedTask(appId: string, sessionId: string, turnId: string, locale: Locale | undefined): { taskId: string; taskName: string } {
  const taskId = parseScheduledTurnId(turnId)
    ?? scheduler.backgroundExecutions(appId, sessionId).find(job => `background:${job.id}` === turnId)?.taskId;
  if (!taskId) return { taskId: sessionId, taskName: t('unattended.run_label', undefined, locale) };
  return { taskId, taskName: scheduler.getScheduleAuthorityRecord(taskId, appId)?.task.name || taskId };
}

/**
 * How an unattended notice ended: `undelivered` when botmux could not reach the
 * person privately, `platform_undelivered` when the platform could not send its
 * card or could not be asked.
 */
export type UnattendedNoticeOutcome = 'delivered' | 'undelivered' | 'platform_undelivered';

/** What the agent is told about a command an unattended run refused for a missing credential, after the notice ended with `outcome`. */
export function unattendedRefusalText(outcome: UnattendedNoticeOutcome | undefined, capability: string, locale: Locale | undefined): string {
  if (outcome === 'undelivered') return t('trigger_user_auth.denied_unattended_unreachable', { capability }, locale);
  if (outcome === 'platform_undelivered') {
    return t('trigger_user_auth.denied_unattended_platform', { capability, url: platformAuthorizeUrl() ?? '' }, locale);
  }
  return t('trigger_user_auth.denied_unattended', { capability }, locale);
}

/**
 * Private authorization for a refusal in an unattended run: each relevant entry
 * is delivered only to the principal, with a polling Bot-app OAuth card when
 * available, a private direct-link button card otherwise, and private text as
 * fallback. Meego is included only when the refused command needs it. Delivery
 * is a direct message, or a card only the principal sees in the task's chat when
 * that fails; never a plain group message, the agent or a claim card. Per task, person and
 * provider, the platform card is asked for at most once a day for the same
 * missing scopes, and a link is
 * sent once, a changed link (the earlier challenge expired) again but at most
 * once an hour. The keys are recorded before the send, so concurrent refusals
 * share one claim, and dropped again when nothing reached the person (or the
 * platform answers that nothing is missing), so the next refusal retries.
 */
export async function deliverUnattendedLapse(args: {
  appId: string; taskId: string; taskName: string; openId: string; locale: Locale | undefined;
  botConfig: BotConfig; scopes?: readonly string[]; tenant?: MeegoTenant;
  entries: readonly AuthorizationEntry[]; sendDirect: SendDirect;
  /** Interactive private transport; task chat is used only for a requester-only fallback card. */
  sendCard?: SendDirect;
  chatId?: string;
  botName?: string;
  isCurrent?: () => boolean;
  /** Captured by noticeUnattendedLapse before its asynchronous entry assembly. */
  noticeGeneration?: NoticeGenerationSnapshot;
  /** Called only when the private notice actually carried the Meego URL. */
  onMeegoLinkDelivered?: () => void;
  /** Persistent failed-generation fence for the Meego URL, checked again at each
   *  direct/ephemeral provider write and before confirming its delivery. */
  meegoLinkCurrent?: () => boolean;
}): Promise<UnattendedNoticeOutcome> {
  if (args.isCurrent?.() === false || args.meegoLinkCurrent?.() === false) return 'undelivered';
  const { appId, taskId, openId, locale, entries } = args;
  if (!entries.length) return 'undelivered';
  const generation = args.noticeGeneration ?? snapshotNoticeGeneration(openId);
  const now = Date.now();
  pruneLastSent(now);
  const scopesMarker = [...(args.scopes ?? [])].sort().join(',');
  const policyKey = args.botConfig?.triggerUserAuth ? JSON.stringify(args.botConfig.triggerUserAuth) : undefined;
  const marker = (e: AuthorizationEntry) => e.platform ? `platform:${Math.floor(now / DAY_MS)}:${scopesMarker}` : e.url ?? '';
  const tenantOf = (e: AuthorizationEntry) => noticeTenantKey(e.provider, args.tenant);
  const keyOf = (e: AuthorizationEntry) => lapseKey(appId, taskId, openId, e.provider, tenantOf(e));
  const hasUnknownOutcome = () => entries.some(e => {
    const last = lastSent.get(keyOf(e));
    return last?.outcomeUnknown === true && noticeGenerationCurrent(generation, e.provider, tenantOf(e));
  });
  const due = entries.filter(e => {
    if (!noticeGenerationCurrent(generation, e.provider, tenantOf(e))) return false;
    const last = lastSent.get(keyOf(e));
    if (!last) return true;
    if (last.policyKey !== policyKey) return true;
    if (last.expiresAt !== undefined) {
      return last.expiresAt <= now || (last.scopesMarker !== undefined && last.scopesMarker !== scopesMarker);
    }
    if (last.outcomeUnknown) return now - (last.unknownAt ?? last.at) >= UNKNOWN_OUTCOME_RETRY_MS;
    return last.marker !== marker(e) && (e.platform || now - last.at >= LINK_NOTICE_INTERVAL_MS);
  });
  if (!due.length) return hasUnknownOutcome() ? 'undelivered' : 'delivered';

  const claimed = new Map<string, LastSentRecord>();
  for (const e of due) {
    const key = keyOf(e);
    const record: LastSentRecord = {
      marker: marker(e), at: now, openId, provider: e.provider, tenant: tenantOf(e),
      policyKey,
      ...(e.expiresAt !== undefined ? { expiresAt: e.expiresAt } : {}),
      ...(e.scopeFallback || e.expiresAt !== undefined ? { scopesMarker } : {}),
    };
    claimed.set(key, record);
    setLastSent(key, record);
  }
  const rollback = (e: AuthorizationEntry) => {
    const key = keyOf(e);
    const rec = claimed.get(key);
    if (rec && lastSent.get(key) === rec) lastSent.delete(key);
  };

  let rest: AuthorizationEntry[];
  let platform: 'none' | 'sent' | 'ready' | 'failed';
  try {
    ({ rest, platform } = await deliverPlatformEntries({
      botConfig: args.botConfig, openId, entries: due, scopes: args.scopes, isCurrent: args.isCurrent,
      isEntryCurrent: provider => noticeGenerationCurrent(generation, provider, noticeTenantKey(provider, args.tenant)),
    }));
  } catch (error) {
    for (const e of due) rollback(e);
    throw error;
  }
  // The claim was made before a platform entry could become a local OAuth
  // entry. Store the actual delivered marker and its challenge expiry, or the
  // daily platform marker would suppress a replacement after the link expires.
  for (const e of rest) {
    if (!e.scopeFallback) continue;
    const rec = claimed.get(keyOf(e));
    if (!rec) continue;
    rec.marker = marker(e);
    rec.policyKey = policyKey;
    rec.scopesMarker = scopesMarker;
    if (e.expiresAt === undefined) delete rec.expiresAt;
    else rec.expiresAt = e.expiresAt;
  }
  for (const e of due) {
    if (!noticeGenerationCurrent(generation, e.provider, tenantOf(e))) rollback(e);
  }
  const directRestKeys = new Set(rest.filter(e => !!e.url).map(e => keyOf(e)));
  if (platform === 'ready' || platform === 'failed') {
    for (const e of due.filter(e => e.platform)) if (!directRestKeys.has(keyOf(e))) rollback(e);
  }
  const outcome = platform === 'failed' ? 'platform_undelivered' : 'delivered';
  const currentRest: AuthorizationEntry[] = [];
  for (const e of rest) {
    if (noticeGenerationCurrent(generation, e.provider, tenantOf(e))) currentRest.push(e);
    else rollback(e);
  }
  const droppedStaleRest = rest.length > currentRest.length;
  if (!currentRest.length) {
    if (droppedStaleRest && platform !== 'failed') return 'undelivered';
    return outcome;
  }
  if (args.isCurrent?.() === false || args.meegoLinkCurrent?.() === false) {
    for (const e of currentRest) rollback(e);
    return 'undelivered';
  }
  const { delivered, failed, unknown } = await deliverAuthorizationEntries({
    appId, ...(args.botName ? { botName: args.botName } : {}), openId, locale,
    ...(args.chatId ? { chatId: args.chatId } : {}), taskName: args.taskName, creation: false,
    ...(args.scopes ? { scopes: args.scopes } : {}), ...(args.tenant ? { tenant: args.tenant } : {}),
    sendDirect: args.sendDirect, ...(args.sendCard ? { sendCard: args.sendCard } : {}),
    ...(args.isCurrent ? { isCurrent: args.isCurrent } : {}),
    ...(args.meegoLinkCurrent ? { meegoLinkCurrent: args.meegoLinkCurrent } : {}),
    isEntryCurrent: provider => noticeGenerationCurrent(generation, provider, noticeTenantKey(provider, args.tenant)),
  }, currentRest);
  for (const entry of unknown) {
    const key = keyOf(entry);
    const rec = claimed.get(key);
    if (rec && lastSent.get(key) === rec) {
      rec.outcomeUnknown = true;
      rec.unknownAt = Date.now();
    }
  }
  for (const entry of failed) rollback(entry);
  // A host-side Meego save failure invalidates the whole compound notice; the
  // caller turns this into the dedicated not-saved notice.
  if (args.meegoLinkCurrent?.() === false) {
    // Confirmed-undelivered entries were already rolled back above; unknown
    // writes retain their claim so a possibly-accepted card is not duplicated.
    return 'undelivered';
  }
  if (delivered.some(e => e.provider === 'meego' && !!e.url)) args.onMeegoLinkDelivered?.();
  if (failed.length || hasUnknownOutcome()) {
    logger.warn(`[unattended-auth] lapse notice not confirmed for: ${[...failed, ...unknown].map(e => e.provider).join(', ')}`);
    return 'undelivered';
  }
  return outcome;
}

/** Credentials are back for this person: the next lapse is a new one. */
export function clearUnattendedLapse(
  appId: string,
  taskId: string,
  openId: string,
  provider: UnattendedProvider,
  tenant?: MeegoTenant,
): void {
  lastSent.delete(lapseKey(appId, taskId, openId, provider, noticeTenantKey(provider, tenant)));
}

/** Called after an unattended run's identity was published: tools whose credentials are in force end their lapse. */
export function clearRestoredLapses(args: {
  appId: string; taskId: string; openId: string; outcomes: readonly ToolIdentityOutcome[];
}): void {
  for (const { tool, state } of args.outcomes) if (state === 'user') clearUnattendedLapse(args.appId, args.taskId, args.openId, tool);
}

const MEEGO_NOT_SAVED_NOTICE = 'meego-not-saved-v1';

/** Terminal host-side save failure: notify privately without minting or
 * including another link. Claims use the same generation fences as lapse notices. */
async function offerUnattendedNotSaved(args: {
  appId: string; taskId: string; taskName: string; openId: string; locale: Locale | undefined;
  tenant?: MeegoTenant; sendDirect: SendDirect; isCurrent?: () => boolean;
}): Promise<UnattendedNoticeOutcome> {
  if (args.isCurrent?.() === false) return 'undelivered';
  const { appId, taskId, openId } = args;
  const tenant = noticeTenantKey('meego', args.tenant);
  const generation = snapshotNoticeGeneration(openId);
  const current = () => args.isCurrent?.() !== false && noticeGenerationCurrent(generation, 'meego', tenant);
  if (!current()) return 'undelivered';
  const key = lapseKey(appId, taskId, openId, 'meego', tenant);
  const now = Date.now();
  pruneLastSent(now);
  const last = lastSent.get(key);
  if (last?.marker === MEEGO_NOT_SAVED_NOTICE) {
    if (last.outcomeUnknown) {
      if (now - (last.unknownAt ?? last.at) < UNKNOWN_OUTCOME_RETRY_MS) return 'undelivered';
    } else if (now - last.at < LINK_NOTICE_INTERVAL_MS) {
      return 'delivered';
    }
  }
  const record: LastSentRecord = { marker: MEEGO_NOT_SAVED_NOTICE, at: now, openId, provider: 'meego', tenant };
  setLastSent(key, record);
  const rollback = () => { if (lastSent.get(key) === record) lastSent.delete(key); };
  if (!current()) {
    rollback();
    return 'undelivered';
  }
  const text = t('unattended.meego_not_saved', {
    task: args.taskName, command: meegoLoginCommand(args.tenant),
  }, args.locale);
  try {
    await invokePrivateSender(args.sendDirect, openId, text, current);
    if (!noticeGenerationCurrent(generation, 'meego', tenant)) rollback();
    return 'delivered';
  } catch (error) {
    if (authorizationWriteErrorOutcome(error) === 'unknown') {
      if (lastSent.get(key) === record) {
        record.outcomeUnknown = true;
        record.unknownAt = Date.now();
      }
    } else {
      rollback();
    }
    logger.warn(`[unattended-auth] Meego not-saved notice not delivered: ${authorizationErrorLabel(error)}`);
    return 'undelivered';
  }
}

/**
 * The daemon's answer to a refusal in an unattended run: nothing interactive,
 * answered at once. `ready` when the person does have credentials (no notice),
 * `unavailable` when the provider cannot be asked, else how the private notice
 * with the relevant missing entries in it ended.
 */
export async function requestUnattendedAuthorization(args: {
  appId: string; taskId: string; taskName: string; openId: string; locale: Locale | undefined; botConfig: BotConfig;
  provider: UnattendedProvider; tenant?: MeegoTenant; sendDirect: SendDirect;
  /** Sends interactive cards privately, including the shared-login consent card. */
  sendCard?: SendDirect;
  chatId?: string;
  botName?: string;
  isCurrent?: () => boolean;
}): Promise<'ready' | 'unavailable' | UnattendedNoticeOutcome> {
  if (args.isCurrent?.() === false) return 'undelivered';
  const { provider, botConfig, openId } = args;
  if (!capabilityOn(botConfig.triggerUserAuth, capabilityOfProvider(provider))) return 'undelivered';
  const noticeGeneration = snapshotNoticeGeneration(openId);
  let url: string | undefined;
  let meegoDeliveryId: string | undefined;
  if (provider === 'meego') {
    const login = await requestMeegoLogin(openId, args.tenant, args.appId);
    if (args.isCurrent?.() === false) return 'undelivered';
    if (login.state === 'unavailable') return 'unavailable';
    if (login.state === 'not_saved') return await offerUnattendedNotSaved(args);
    if (login.state === 'ready' && !sharedLoginConsented(args.appId, openId)) {
      return await offerUnattendedConsent({ ...args, noticeGeneration });
    }
    if (login.state === 'ready') { clearUnattendedLapse(args.appId, args.taskId, openId, provider, args.tenant); return 'ready'; }
    url = login.authUrl;
    meegoDeliveryId = login.deliveryId;
  } else if (credentialSourceOf(botConfig.triggerUserAuth, capabilityOfTool(provider)) !== 'platform'
    && !platformBacked(botConfig, provider)
    && await localLoginState(provider, botConfig, openId) === 'authorized') {
    if (args.isCurrent?.() === false) return 'undelivered';
    // The refusal that led here is the evidence of a lapse; a login that has appeared since ends it.
    clearUnattendedLapse(args.appId, args.taskId, openId, provider);
    return 'ready';
  }
  if (args.isCurrent?.() === false) return 'undelivered';
  const meegoLinkCurrent = provider === 'meego'
    ? () => meegoDeliveryId
      ? meegoLoginLinkStillCurrent(meegoDeliveryId)
      : meegoLoginUrlStillCurrent(openId, args.tenant, url ?? '')
    : undefined;
  const outcome = await noticeUnattendedLapse({
    ...args, url, meegoLinkCurrent,
    ...(meegoDeliveryId ? {
      onMeegoLinkDelivered: () => confirmMeegoLoginLinkDelivery(meegoDeliveryId),
    } : {}),
  });
  if (meegoLinkCurrent?.() === false) {
    if (args.isCurrent?.() === false) return 'undelivered';
    return await offerUnattendedNotSaved(args);
  }
  return outcome;
}

/** The person is logged in to Meego through another bot but has not let this one use it: ask them, at most hourly per task. */
async function offerUnattendedConsent(args: {
  appId: string; taskId: string; openId: string; locale: Locale | undefined; tenant?: MeegoTenant; sendCard?: SendDirect;
  isCurrent?: () => boolean;
  noticeGeneration?: NoticeGenerationSnapshot;
}): Promise<UnattendedNoticeOutcome> {
  if (args.isCurrent?.() === false) return 'undelivered';
  const tenant = noticeTenantKey('meego', args.tenant);
  const generation = args.noticeGeneration ?? snapshotNoticeGeneration(args.openId);
  const current = () => args.isCurrent?.() !== false && noticeGenerationCurrent(generation, 'meego', tenant);
  if (!current()) return 'undelivered';
  if (sharedLoginDeclined(args.appId, args.openId)) return 'delivered';
  if (!args.sendCard) return 'undelivered';
  const key = lapseKey(args.appId, args.taskId, args.openId, 'meego', tenant);
  const now = Date.now();
  pruneLastSent(now);
  const last = lastSent.get(key);
  if (last?.marker === SHARED_LOGIN_CONSENT_ACTION) {
    if (last.outcomeUnknown) {
      if (now - (last.unknownAt ?? last.at) < UNKNOWN_OUTCOME_RETRY_MS) return 'undelivered';
    } else if (now - last.at < LINK_NOTICE_INTERVAL_MS) {
      return 'delivered';
    }
  }
  const record: LastSentRecord = { marker: SHARED_LOGIN_CONSENT_ACTION, at: now, openId: args.openId, provider: 'meego', tenant };
  setLastSent(key, record);
  const rollback = () => { if (lastSent.get(key) === record) lastSent.delete(key); };
  if (!current()) {
    rollback();
    return 'undelivered';
  }
  try {
    await invokePrivateSender(
      args.sendCard, args.openId,
      sharedLoginConsentCard({ openId: args.openId, provider: 'Meego', locale: args.locale }),
      current,
    );
    if (!noticeGenerationCurrent(generation, 'meego', tenant)) rollback();
    return 'delivered';
  } catch (error) {
    if (authorizationWriteErrorOutcome(error) === 'unknown') {
      if (lastSent.get(key) === record) {
        record.outcomeUnknown = true;
        record.unknownAt = Date.now();
      }
    } else {
      rollback();
    }
    logger.warn(`[unattended-auth] shared-login consent card not delivered: ${authorizationErrorLabel(error)}`);
    return 'undelivered';
  }
}

/**
 * The private deliveries for a refusal already known to be a lapse of `provider`:
 * its own entry (`url` when the caller has the link) and missing Lark/ByteCloud
 * entries. Meego is never added for another provider.
 * `scopes` are the extra
 * lark-cli scopes the refused command needs, asked of the platform with its card.
 */
export async function noticeUnattendedLapse(args: {
  appId: string; taskId: string; taskName: string; openId: string; locale: Locale | undefined; botConfig: BotConfig;
  provider: UnattendedProvider; url?: string | null; tenant?: MeegoTenant; scopes?: readonly string[]; sendDirect: SendDirect;
  sendCard?: SendDirect;
  chatId?: string;
  botName?: string;
  isCurrent?: () => boolean;
  onMeegoLinkDelivered?: () => void;
  meegoLinkCurrent?: () => boolean;
}): Promise<UnattendedNoticeOutcome> {
  if (args.isCurrent?.() === false || args.meegoLinkCurrent?.() === false) return 'undelivered';
  const noticeGeneration = snapshotNoticeGeneration(args.openId);
  const entries = await missingAuthorizationEntries(args.botConfig, args.openId, {
    known: { provider: args.provider, url: args.url },
  });
  return await deliverUnattendedLapse({ ...args, entries, noticeGeneration });
}
