/**
 * Which `--as user` credential a bound lark-cli gets when the bot's own
 * application has none for this person.
 *
 * A bound session pins lark-cli to the bot's application. `--as user` used to
 * mean "this person's OAuth grant to the bot's application" only. That works
 * for the bot owner, but nobody else can grant it: a self-built bot app's
 * availability range normally covers just its owner, so everyone else gets
 * "you have no permission to use <bot>" on the authorization page. For them the
 * only workable source is the central platform, which holds each person's grant
 * to the platform's own Feishu application.
 *
 * Order:
 *   credentialSource = local            → the bot app's grant only (unchanged)
 *   credentialSource = auto (default)   → the bot app's grant when the person has
 *                                         one (keeps the owner's wider scopes);
 *                                         otherwise the platform grant
 *   credentialSource = platform         → the platform grant only
 * `triggerUserAuth` must cover lark-cli for the platform to be consulted at all.
 *
 * Who the credential belongs to is decided by the daemon (the turn's sender or
 * a verified delegation target), never by the CLI.
 */
import type { BotConfig } from '../bot-registry.js';
import { credentialSourceOf, triggerUserAuthApplies } from '../services/trigger-user-auth.js';
import {
  platformAuthorizeUrl,
  platformRefusalReason,
  reasonTag,
  resolvePlatformIdentity,
  type PlatformIdentityResolution,
} from './platform-credential-source.js';

export type BoundLarkPlatformPolicy = 'off' | 'prefer-bot-app' | 'platform-only';

/** How the platform participates in a bound session's `--as user` for this bot. */
export function boundLarkPlatformPolicy(bot: Pick<BotConfig, 'triggerUserAuth'>): BoundLarkPlatformPolicy {
  if (!triggerUserAuthApplies(bot.triggerUserAuth, 'lark-cli')) return 'off';
  const source = credentialSourceOf(bot.triggerUserAuth, 'lark-user');
  if (source === 'local') return 'off';
  return source === 'platform' ? 'platform-only' : 'prefer-bot-app';
}

/** Whether this bot has a configured local user-OAuth authority. Hosted bots
 * intentionally have no app secret; their registered HostedOAuthTransport is
 * exercised by the existing requestUserAuthorization entry point. */
export function botAppUserOAuthConfigured(
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'clientAssertion' | 'larkTransport'>,
): boolean {
  if (!bot.larkAppId) return false;
  return bot.larkTransport?.mode === 'hosted' || !!bot.larkAppSecret || !!bot.clientAssertion;
}

export type BoundLarkUserCredential =
  /** Use this token with this application id. `issuer` marks a platform grant,
   *  whose application differs from the bound one by design. */
  | { ok: true; appId: string; credential: string; issuer?: 'platform'; grantedScopes?:string[] }
  /** Nothing from the platform side: the caller keeps its bot-app guidance. */
  | { ok: false; reason: 'bot_app_missing' }
  /** The platform decided; `error` tells the agent what the human must do. */
  | { ok: false; reason: 'platform'; error: string; authorizeUrl?: string };

export interface ResolveBoundLarkUserCredentialInput {
  bot: BotConfig;
  /** App-scoped open_id of the person whose credential is wanted. */
  openId: string;
  sessionId: string;
  turnId?: string;
  /** Delegated (cross-bot dispatch) target rather than the turn's own sender. */
  delegated: boolean;
  /** For a delegated target: the union_id from the verified dispatch record.
   *  The platform is asked with it directly instead of looking {@link openId}
   *  up again, which needs a contact API that may be unreachable. */
  unionId?: string;
  /** The grant to the bot's own application for the given person, if any.
   *  Called with {@link openId} so the check and the credential cannot drift
   *  to different people. */
  botAppToken: (openId: string) => Promise<string | null>;
}

export async function resolveBoundLarkUserCredential(
  input: ResolveBoundLarkUserCredentialInput,
): Promise<BoundLarkUserCredential> {
  const policy = boundLarkPlatformPolicy(input.bot);
  if (policy !== 'platform-only') {
    const token = await input.botAppToken(input.openId);
    if (token) return { ok: true, appId: input.bot.larkAppId, credential: token };
    if (policy === 'off') return { ok: false, reason: 'bot_app_missing' };
  }
  const platform = await resolvePlatformIdentity({
    botConfig: input.bot,
    tool: 'lark-cli',
    ...(input.unionId !== undefined ? { unionId: input.unionId } : { openId: input.openId }),
    sessionId: input.sessionId,
    ...(input.turnId ? { turnId: input.turnId } : {}),
  });
  if (platform.state === 'granted') {
    if (platform.identity.tool === 'lark-cli' && 'userAccessToken' in platform.identity && platform.identity.userAccessToken) {
      return { ok: true, appId: platform.identity.appId, credential: platform.identity.userAccessToken, issuer: 'platform', ...(platform.grantedScopes!==undefined?{grantedScopes:platform.grantedScopes}:{}) };
    }
    // Not transient: retrying returns the same unusable shape.
    return { ok: false, reason: 'platform', error: 'The botmux platform returned a lark-cli credential this machine cannot use. Do not retry; report it to the operator.' };
  }
  // Auto mode on a machine that is not bound to a platform: nothing changes.
  if (platform.state === 'unbound' && policy === 'prefer-bot-app') return { ok: false, reason: 'bot_app_missing' };
  return platformRefusal(platform, input.delegated);
}

function platformRefusal(resolution: PlatformIdentityResolution, delegated: boolean): BoundLarkUserCredential {
  const who = delegated ? 'The original user' : 'This user';
  const url = (resolution.state === 'not_authorized' ? resolution.authorizeUrl : undefined) ?? platformAuthorizeUrl() ?? undefined;
  // The cause travels with the text: the agent (and whoever reads its report)
  // must tell "authorize first" from "the platform is down, wait".
  const tag = resolution.state === 'granted' ? '' : ` ${reasonTag(platformRefusalReason(resolution))}`;
  const withUrl = (error: string) => ({ ok: false as const, reason: 'platform' as const, error: `${error}${tag}`, ...(url ? { authorizeUrl: url } : {}) });
  const noBotApp = 'Do not ask them to authorize the bot application or run botmux auth request for it.';
  const delivered = delegated
    ? 'They must authorize on the platform themselves; report this, there is no link to relay.'
    : 'botmux has the platform send them an authorization card; never relay a link.';
  switch (resolution.state) {
    case 'not_authorized':
      return withUrl(resolution.consent
        ? `${who} has not authorized lark-cli on the botmux platform, or has not yet allowed this machine to use it. ${delivered} Retry with --as user after they confirm. ${noBotApp}`
        : `${who} has not authorized lark-cli on the botmux platform. ${delivered} Retry with --as user after they confirm. ${noBotApp}`);
    case 'denied':
      return withUrl(resolution.reason === 'not_teammate'
        ? `The botmux platform does not issue ${delegated ? "the original user's" : "this user's"} lark-cli credentials on this machine (an older platform only issues to the machine owner's team members). Do not retry automatically; report it to the operator. ${noBotApp}`
        : `The botmux platform refused ${delegated ? "the original user's" : "this user's"} lark-cli credentials (${resolution.detail}). Do not retry automatically.`);
    case 'unbound':
      return withUrl('This bot takes lark-cli user credentials only from the botmux platform, but this machine is not bound to it. Ask the operator to run botmux bind on the host. Do not ask the user to log in.');
    case 'unavailable':
    default:
      return withUrl('The botmux platform is temporarily unavailable, so the user\'s lark-cli credentials cannot be fetched. Stop automatic retries and do not ask the user to log in again; retry later.');
  }
}

/**
 * The platform credentials page asking for `scopes` on top of what the person
 * already granted (`/credentials?scope=a+b`). The page shows exactly which
 * scopes are being added and requests those plus the existing grant, so one
 * click fills the gap instead of re-requesting the same default list. A
 * platform that predates the parameter ignores it and shows the plain page.
 */
export function platformIncrementalAuthorizeUrl(page: string, scopes: readonly string[]): string {
  const wanted = [...new Set(scopes.filter(Boolean))];
  if (!wanted.length) return page;
  const url = new URL(page);
  url.searchParams.set('scope', wanted.join(' '));
  return url.toString();
}

/**
 * `botmux auth request` for a person who has no grant to the bot's application:
 * a device-code link for the bot app would only show them "no permission to use
 * <bot>". Point at the platform instead, carrying the scopes this request is
 * missing. Returns null when the bot-app flow should proceed as before.
 */
export async function platformAuthRequestRedirect(input: {
  bot: BotConfig;
  /** The person the authorization is for (the sender, or a verified delegation target). */
  openId: string;
  delegated: boolean;
  botAppToken: (openId: string) => Promise<string | null>;
  /** The scopes `botmux auth request --scope` asked for. */
  scopes?: readonly string[];
  /** Legacy turn publication is platform-first even when a local grant exists.
   * Check it again after restart/TTL instead of silently extending the local
   * grant without ever learning the platform's definite scope refusal. */
  forcePlatformCheck?: boolean;
}): Promise<{ error: string; authorizeUrl?: string } | null> {
  const policy = boundLarkPlatformPolicy(input.bot);
  if (policy === 'off') return null;
  const page = platformAuthorizeUrl();
  if (!page) {
    if (policy === 'prefer-bot-app') return null;
    return { error: 'This bot takes lark-cli user credentials only from the botmux platform, but this machine is not bound to it. Ask the operator to run botmux bind on the host.' };
  }
  if (policy === 'prefer-bot-app' && !input.forcePlatformCheck && await input.botAppToken(input.openId)) return null;
  const url = platformIncrementalAuthorizeUrl(page, input.scopes ?? []);
  const who = input.delegated ? 'The original user' : 'This user';
  const scoped = url !== page;
  const getPage = input.delegated
    ? 'the original user must do it on the platform page themselves; report this, there is no link to relay. '
    : 'botmux has the platform send them an authorization card (the delivery result says whether it went out); never ask for or relay a link. ';
  return {
    error: `${who}'s lark-cli authorization comes from the botmux platform, not from application ${input.bot.larkAppId}. `
      // The platform application cannot hold every scope (some need tenant-wide
      // approval), but the bot's own identity often covers the same data.
      + 'For a READ of data in a chat or document this bot can access (for example messages of a group the bot is in), '
      + 'retry that read with --as bot first; it needs no user authorization. Never switch a write to --as bot. '
      + (scoped
        ? `If the read also fails as bot, or the action must be done as this user, ${getPage}`
          + 'The page lists the missing scopes and adds just those to their existing platform authorization with one click ("补充授权"); retry with --as user after they confirm. '
          + 'If the page says the platform application has not enabled a scope, only the platform administrator can fix that: tell the user which scope is needed instead of retrying.'
        : `If the read also fails as bot, or the action must be done as this user, ${getPage}`
          + 'They authorize (or re-authorize) there. If a scope is still missing afterwards, '
          + 'the platform application itself must enable it first; tell the user which scope is needed instead of retrying.'),
    authorizeUrl: url,
  };
}
