/**
 * `botmux auth request --provider meego|bytedcli`: the bytedcli wrapper asks
 * here when a command needs the person's own login, instead of printing a
 * link (or a how-to) for the agent to relay.
 *
 * botmux delivers the link itself through {@link deliverAuthLink} — inline in
 * the person's DM with the bot, else a DM plus one line in the conversation,
 * else a card only they can see, else only a pointer to where they can get it.
 * The agent is told what happened and never sees the link, so nothing it says
 * can carry one into a group.
 */
import { t, type Locale } from '../i18n/index.js';
import { authLinkButtonCard, type AuthLinkDelivery } from './auth-link-delivery.js';
import type { MeegoTenant } from '../services/bytedcli-home.js';
import type { MeegoLoginRequest } from '../services/meego-auth.js';
import type { BytedcliLoginStart } from '../services/bytedcli-auth.js';
import type { AdoptResult } from './turn-cli-identity.js';

export type AuthProvider = 'meego' | 'bytedcli';

export const AUTH_PROVIDERS: readonly AuthProvider[] = ['meego', 'bytedcli'];

/** A refused command is often retried in a burst; the same link (or the same
 *  "could not reach you") goes out once per this interval and conversation,
 *  not per command. Another conversation still gets its own line. */
export const LINK_RESEND_MS = 3 * 60_000;

export type ProviderAuthStatus = 'ready' | 'delivered' | 'pending' | 'undeliverable' | 'unavailable'
  /** The person approved, but this host failed to save the login; no link was sent. */
  | 'not_saved';

export interface ProviderAuthResult {
  status: ProviderAuthStatus;
  /** `platform_dm`: the platform's own bot sent the person its authorization card or this bot's link. */
  delivery?: AuthLinkDelivery;
  /** For the agent. Never carries the link. */
  message: string;
  /** Which authorization completion channel may resume the blocked turn, when
   *  the caller arms an automatic continuation. The Meego link path completes
   *  via the per-person login event; the shared-login consent path only via
   *  the consent card click (an already-ready login must not bypass consent). */
  continuationChannel?: 'meego-login-event' | 'shared-consent-click';
}

/** One dedup-window entry. While the first delivery for a key is still in
 *  flight, `inflight` shares its outcome with concurrent callers so they never
 *  mistake the claimed `pending` state for a successfully delivered link. */
interface RecentAuthEntry {
  at: number;
  status: 'pending' | 'undeliverable' | 'content_rejected' | 'out_of_range';
  inflight?: Promise<ProviderAuthResult>;
}

export interface ProviderAuthDeps {
  requestMeegoLogin: (openId: string, tenant?: MeegoTenant) => Promise<MeegoLoginRequest>;
  /** Confirm only after a Meego link's private provider write succeeded. */
  meegoLinkDelivered?: (deliveryId: string) => void;
  /** Revalidate the failed-generation fence before returning and before every
   *  private provider write. Absence retains legacy/non-Meego delivery behavior. */
  meegoLinkCurrent?: (deliveryId: string) => boolean;
  /** Proofless fallback for people without a delivery proof yet. */
  meegoUrlCurrent?: (openId: string, tenant: MeegoTenant | undefined, authUrl: string) => boolean;
  /** True once the person's ByteCloud login works (finishing one they approved
   *  meanwhile); 'unknown' when the provider cannot be asked. */
  bytedcliAuthorized: (openId: string) => Promise<boolean | 'unknown'>;
  /** A link to send; or `authorized` when bytedcli already holds a confirmed
   *  login; or `failed` with a redacted reason. */
  startBytedcliLogin: (openId: string) => Promise<BytedcliLoginStart>;
  /** Hands a finished ByteCloud login to the running turn; `'unavailable'` when
   *  minting fails transiently, `'superseded'` when a safety fence changed. */
  adoptBytedcliForTurn: (openId: string) => Promise<AdoptResult>;
  /** {@link deliverAuthLink} bound to this conversation and person. The optional
   *  card carries the same URL through its private open_url button; the optional
   *  link guard is checked before each write as well as the caller's own fence. */
  deliver: (text: string, privateCommand: string, card?: string, linkCurrent?: () => boolean) => Promise<AuthLinkDelivery>;
  /** The originating credential route is still valid. */
  isCurrent?: () => boolean;
  now?: () => number;
  /** Meego: whether the person let this bot use the login they share across
   *  bots (services/shared-login-consent.ts), and how to ask them privately. */
  sharedLoginConsent?: SharedLoginConsentDeps;
}

export interface SharedLoginConsentDeps {
  granted: () => boolean;
  /** The person declined this bot: it does not ask again until they consent. */
  declined: () => boolean;
  /** Sends the person the consent card privately; `failed` when it reached no one. */
  offer: () => Promise<'dm' | 'ephemeral' | 'failed'>;
}

export const PROVIDER_LABEL: Record<AuthProvider | 'lark-cli', string> = { meego: 'Meego', bytedcli: 'ByteCloud', 'lark-cli': 'lark-cli' };

interface ProviderAuthorizationLink {
  authUrl: string;
  text: string;
  command: string;
  card?: string;
  deliveryId?: string;
}

/** What the person sends elsewhere when the link cannot reach them privately.
 *  meegle keeps one login per tenant, so the tenant is part of the command. */
export function meegoLoginCommand(tenant?: MeegoTenant): string {
  return tenant ? `/login meego ${tenant}` : '/login meego';
}

const recent = new Map<string, RecentAuthEntry>();

export async function requestProviderAuth(
  input: { provider: AuthProvider; openId: string; locale?: Locale; chatId?: string; tenant?: MeegoTenant; autoContinue?: boolean },
  deps: ProviderAuthDeps,
): Promise<ProviderAuthResult> {
  const { provider, openId, locale, tenant } = input;
  const vars = { provider: PROVIDER_LABEL[provider] };
  let link: ProviderAuthorizationLink;
  if (provider === 'meego') {
    const login = await deps.requestMeegoLogin(openId, tenant);
    if (login.state === 'ready') {
      if (deps.sharedLoginConsent && !deps.sharedLoginConsent.granted()) {
        return await offerSharedLoginConsent(input, deps.sharedLoginConsent, deps.now);
      }
      return { status: 'ready', message: t('provider_auth.ready_meego', undefined, locale) };
    }
    if (login.state === 'not_saved') {
      return { status: 'not_saved', message: t('provider_auth.meego_not_saved', { command: meegoLoginCommand(tenant) }, locale) };
    }
    if (login.state === 'unavailable') {
      return { status: 'unavailable', message: t('provider_auth.unavailable', { ...vars, detail: login.detail }, locale) };
    }
    link = {
      authUrl: login.authUrl,
      ...(login.deliveryId ? { deliveryId: login.deliveryId } : {}),
      text: [t('auth_link.meego_title', undefined, locale), login.authUrl, '',
        t(input.autoContinue ? 'auth_link.meego_footer_auto_continue' : 'auth_link.meego_footer', undefined, locale)].join('\n'),
      card: authLinkButtonCard({
        title: t('auth_link.action_required_title', undefined, locale),
        text: t('auth_link.meego_card_body', undefined, locale), url: login.authUrl,
        buttonText: t('auth_link.action_button', undefined, locale),
        footer: t(input.autoContinue ? 'auth_link.meego_footer_auto_continue' : 'auth_link.meego_footer', undefined, locale),
      }),
      command: meegoLoginCommand(tenant),
    };
  } else {
    const superseded = (): ProviderAuthResult => ({ status: 'unavailable', message: t('provider_auth.ready_bytedcli_superseded', undefined, locale) });
    // Starting a login can itself find one: bytedcli 0.186+ answers `--begin`
    // with a login it already holds (or just finished) instead of a link.
    const authorized = await deps.bytedcliAuthorized(openId) === true;
    if (deps.isCurrent?.() === false) return superseded();
    const started = authorized ? { state: 'authorized' as const } : await deps.startBytedcliLogin(openId);
    if (deps.isCurrent?.() === false) return superseded();
    if (started.state === 'authorized') {
      let adopted: AdoptResult;
      try {
        adopted = await deps.adoptBytedcliForTurn(openId);
      } catch {
        adopted = 'unavailable';
      }
      if (adopted === 'unavailable') {
        return { status: 'unavailable', message: t('provider_auth.ready_bytedcli_unavailable', undefined, locale) };
      }
      if (adopted === 'superseded') {
        return superseded();
      }
      const key = { adopted: 'provider_auth.ready_bytedcli_now', already: 'provider_auth.ready_bytedcli_already', none: 'provider_auth.ready_bytedcli' }[adopted];
      return { status: 'ready', message: t(key, undefined, locale) };
    }
    if (started.state === 'failed') {
      return { status: 'unavailable', message: t('provider_auth.unavailable', { ...vars, detail: started.detail }, locale) };
    }
    const { authUrl } = started.challenge;
    link = {
      authUrl,
      text: [
        t('cmd.login.bytedcli_title', undefined, locale), '',
        t('cmd.login.bytedcli_step1', undefined, locale), authUrl, '',
        t('auth_link.bytedcli_step2', undefined, locale), '',
        t('cmd.login.bytedcli_note', undefined, locale),
      ].join('\n'),
      card: authLinkButtonCard({
        title: t('cmd.login.bytedcli_title', undefined, locale),
        text: [t('cmd.login.bytedcli_card_step1', undefined, locale), t('cmd.login.bytedcli_note', undefined, locale)].join('\n'),
        url: authUrl, buttonText: t('auth_link.action_button', undefined, locale),
        footer: t('auth_link.bytedcli_step2', undefined, locale),
      }),
      command: '/login bytedcli',
    };
  }
  return deliverProviderLink(input, link, deps);
}

/** Asks the person once per interval and conversation whether this bot may use their shared login. */
export async function offerSharedLoginConsent(
  input: { provider: AuthProvider; openId: string; locale?: Locale; chatId?: string },
  consent: SharedLoginConsentDeps,
  now: () => number = Date.now,
): Promise<ProviderAuthResult> {
  const { provider, openId, locale, chatId } = input;
  const vars = { provider: PROVIDER_LABEL[provider] };
  if (consent.declined()) return { status: 'undeliverable', message: t('provider_auth.consent_declined', { ...vars, command: meegoLoginCommand() }, locale) };
  const key = JSON.stringify(['consent', provider, openId, chatId ?? '']);
  const last = recent.get(key);
  if (last && now() - last.at < LINK_RESEND_MS) {
    // Each concurrent caller gets its own result object: the IPC layer appends
    // per-call agent instructions to `message`, and sharing the mutable object
    // would cross sessions/requests.
    if (last.inflight) return { ...(await last.inflight) };
    return last.status === 'pending'
      ? { status: 'pending', continuationChannel: 'shared-consent-click', message: t('provider_auth.consent_pending', vars, locale) }
      : { status: 'undeliverable', delivery: 'dm_failed', message: t('provider_auth.consent_undeliverable', vars, locale) };
  }
  const claimed: RecentAuthEntry = { at: now(), status: 'pending' };
  recent.set(key, claimed);
  const run = async (): Promise<ProviderAuthResult> => {
    const delivery = await consent.offer();
    if (recent.get(key) === claimed) recent.set(key, { at: claimed.at, status: delivery === 'failed' ? 'undeliverable' : 'pending' });
    return delivery === 'failed'
      ? { status: 'undeliverable', delivery: 'dm_failed', message: t('provider_auth.consent_undeliverable', vars, locale) }
      : { status: 'delivered', delivery, continuationChannel: 'shared-consent-click', message: t('provider_auth.consent_delivered', vars, locale) };
  };
  const inflight = run();
  claimed.inflight = inflight;
  return inflight;
}

/** The platform credentials page: one entry for lark-user and ByteCloud. */
export function platformAuthLink(page: string, locale?: Locale): ProviderAuthorizationLink {
  return {
    authUrl: page,
    text: [t('auth_link.platform_title', undefined, locale), page, '', t('auth_link.platform_footer', undefined, locale)].join('\n'),
    card: authLinkButtonCard({
      title: t('card.platform_authorization.title', undefined, locale),
      text: t('auth_link.platform_title', undefined, locale), url: page,
      buttonText: t('auth_link.platform_action_button', undefined, locale),
      footer: t('auth_link.platform_footer', undefined, locale),
    }),
    command: '/login',
  };
}

/** Delivers `link` privately, once per interval for the same link, and answers the agent without it. */
export async function deliverProviderLink(
  input: { provider: AuthProvider | 'lark-cli'; openId: string; locale?: Locale; chatId?: string; tenant?: MeegoTenant },
  link: ProviderAuthorizationLink,
  deps: Pick<ProviderAuthDeps, 'deliver' | 'now' | 'meegoLinkDelivered' | 'meegoLinkCurrent' | 'meegoUrlCurrent'>,
): Promise<ProviderAuthResult> {
  const { provider, openId, locale, chatId, tenant } = input;
  const vars = { provider: PROVIDER_LABEL[provider] };
  const now = deps.now ?? Date.now;
  // Only the Meego link flow arms the login-event continuation channel.
  const continuationChannel: ProviderAuthResult['continuationChannel'] = provider === 'meego'
    ? 'meego-login-event'
    : undefined;
  const withChannel = (result: ProviderAuthResult): ProviderAuthResult =>
    continuationChannel ? { ...result, continuationChannel } : result;
  const linkCurrent = provider === 'meego'
    ? () => link.deliveryId && deps.meegoLinkCurrent
      ? deps.meegoLinkCurrent(link.deliveryId)
      : deps.meegoUrlCurrent?.(openId, tenant, link.authUrl) ?? true
    : undefined;
  const notSaved = (): ProviderAuthResult => ({
    status: 'not_saved', message: t('provider_auth.meego_not_saved', { command: link.command }, locale),
  });
  if (linkCurrent?.() === false) return notSaved();
  // Keyed by the link: the platform page serves lark-user and ByteCloud alike.
  const key = JSON.stringify([link.authUrl, tenant ?? '', openId, chatId ?? '']);
  const last = recent.get(key);
  if (last && now() - last.at < LINK_RESEND_MS) {
    // A delivery still in flight shares its outcome; the claimed `pending`
    // state must not be read as "the link was delivered" by a concurrent caller.
    // Return a per-call copy so the IPC layer's per-call `message` augmentation
    // cannot mutate the object another concurrent request serializes.
    if (last.inflight) return { ...(await last.inflight) };
    if (last.status === 'out_of_range' || last.status === 'content_rejected') {
      return withChannel({ status: 'undeliverable', delivery: last.status, message: t(`provider_auth.${last.status}`, vars, locale) });
    }
    return withChannel(last.status === 'pending'
      ? { status: 'pending', message: t('provider_auth.pending', vars, locale) }
      : { status: 'undeliverable', delivery: 'dm_failed', message: t('provider_auth.undeliverable', vars, locale) });
  }
  const at = now();
  for (const [k, v] of recent) if (at - v.at >= LINK_RESEND_MS) recent.delete(k);
  // Claimed before sending, so refusals that arrive while it goes out wait for it.
  const claimed: RecentAuthEntry = { at, status: 'pending' };
  recent.set(key, claimed);
  const run = async (): Promise<ProviderAuthResult> => {
    if (linkCurrent?.() === false) {
      if (recent.get(key) === claimed) recent.delete(key);
      return notSaved();
    }
    const delivery = await deps.deliver(link.text, link.command, link.card, linkCurrent);
    // A host-side failure can land while delivery is awaiting its turn. Do not
    // confirm consent or report a pending login for that invalidated generation.
    if (linkCurrent?.() === false) {
      if (recent.get(key) === claimed) recent.delete(key);
      return notSaved();
    }
    if (delivery === 'cancelled_before_write') {
      if (recent.get(key) === claimed) recent.delete(key);
    } else if (recent.get(key) === claimed) {
      // A delivery that outlived its claim must not overwrite a newer attempt.
      // dm_failed is also used for unknown post-write outcomes, so it never
      // proves that releasing the claim would be safe.
      recent.set(key, { at, status: delivery === 'out_of_range' || delivery === 'content_rejected' ? delivery : delivery === 'dm_failed' ? 'undeliverable' : 'pending' });
    }
    if (provider === 'meego' && link.deliveryId
      && (delivery === 'inline' || delivery === 'dm' || delivery === 'ephemeral' || delivery === 'platform_dm')) {
      deps.meegoLinkDelivered?.(link.deliveryId);
    }
    switch (delivery) {
      case 'inline': return withChannel({ status: 'delivered', delivery, message: t('provider_auth.delivered_inline', vars, locale) });
      case 'dm': return withChannel({ status: 'delivered', delivery, message: t('provider_auth.delivered_dm', vars, locale) });
      case 'ephemeral': return withChannel({ status: 'delivered', delivery, message: t('provider_auth.delivered_ephemeral', vars, locale) });
      case 'platform_dm': return withChannel({ status: 'delivered', delivery, message: t('provider_auth.delivered_platform', vars, locale) });
      case 'cancelled_before_write':
      case 'dm_failed': return withChannel({ status: 'undeliverable', delivery: 'dm_failed', message: t('provider_auth.undeliverable', vars, locale) });
      case 'content_rejected':
      case 'out_of_range': return withChannel({ status: 'undeliverable', delivery, message: t(`provider_auth.${delivery}`, vars, locale) });
    }
  };
  const inflight = run();
  claimed.inflight = inflight;
  return inflight;
}

/** @internal test-only */
export function __resetProviderAuthForTest(): void {
  recent.clear();
}

/** @internal test-only */
export function __providerAuthTrackedForTest(): number {
  return recent.size;
}
