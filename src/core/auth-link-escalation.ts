/**
 * What {@link deliverAuthLink} does when Feishu refuses this bot's DM because
 * the person is outside the bot's availability: on a platform-bound host the
 * platform bot DMs the same message, and when nothing reaches the person the
 * bot's admins are asked to add them to the availability.
 *
 * The admin notice carries *source metadata only* — which chat/topic/message
 * triggered the request, what kind of authorization and which scopes. It must
 * never carry the OAuth URL, token, secret or the triggering message body.
 */
import { effectiveBotDisplayName, getBot, getDashboardAdminOpenIds } from '../bot-registry.js';
import { t, localeForBot, type Locale } from '../i18n/index.js';
import { sendUserMessage, getCachedChatName, getChatNameAndMode } from '../im/lark/client.js';
import { isLarkCardContentRejectionForTextFallback } from '../im/lark/card-text-fallback.js';
import { withLarkCallTimeout } from '../im/lark/lark-get.js';
import { normalizeBrand, chatAppLink, threadAppLink, type Brand } from '../im/lark/lark-hosts.js';
import { readPlatformBinding } from '../platform/binding.js';
import { relayAuthLinkViaPlatform } from '../platform/auth-link-relay-client.js';
import { logger } from '../utils/logger.js';
import { truncateUtf16WellFormed } from '../utils/unicode.js';
import { platformUnionIdFor } from './platform-credential-source.js';
import { AuthLinkWriteCancelledError, type OutOfRangeEscalation } from './auth-link-delivery.js';

/** The same person stays out of range until an admin publishes a new app
 *  version; one notice per bot and person within this window is enough. */
const ADMIN_NOTICE_MS = 60 * 60_000;
/** Best-effort chat-name lookup must never delay the admin notice for long. */
export const ADMIN_CHAT_NAME_TIMEOUT_MS = 2_500;
interface AdminNotice {
  at: number;
  sent: Promise<boolean>;
  /** Settled notices are eligible for the window expiry; an in-flight send is
   *  kept so an over-long gate wait cannot start a duplicate round. */
  settled: boolean;
}
const adminNotices = new Map<string, AdminNotice>();

/** Stable, code-only description of why authorization was requested. Callers
 *  never pass free-form message text here. */
export type AdminAuthReasonCode =
  | 'login'
  | 'subscribe_doc'
  | 'provider_auth'
  | 'resource_attachment'
  | 'resource_audio'
  | 'auth_request'
  | 'generic';

export const ADMIN_AUTH_REASON_CODES: readonly AdminAuthReasonCode[] = [
  'login',
  'subscribe_doc',
  'provider_auth',
  'resource_attachment',
  'resource_audio',
  'auth_request',
  'generic',
];

/**
 * Source context for the admin availability notice. Every field is optional
 * and degrades independently: missing chat ids simply omit the deep link.
 *
 * Security boundary: only routing identifiers, a chat display name and
 * non-sensitive authorization metadata (provider/scope names) belong here.
 * The authorization URL/token and message content are deliberately absent and
 * are scrubbed defensively if a caller supplies them.
 */
export interface OutOfRangeContext {
  /** Source chat (`oc_...`); builds the "open chat" AppLink. */
  chatId?: string;
  chatType?: 'p2p' | 'group' | string;
  /** Chat display name; callers may pass a name they already hold. */
  chatName?: string;
  /** Message that triggered the authorization (`om_...`). */
  messageId?: string;
  /** Root message / topic anchor (`om_...`). */
  rootMessageId?: string;
  /** Native topic id (`omt_...`); builds the "open topic" AppLink. */
  threadId?: string;
  /** Stable scenario code, mapped through i18n. Unknown values become `generic`. */
  reason?: AdminAuthReasonCode | string;
  /** Provider/tool identifier, e.g. `lark-cli`, `bytedcli`, `meego`. */
  provider?: string;
  /** Requested OAuth scope names, e.g. `im:message:readonly`. */
  scopes?: readonly string[];
}

const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;
const MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{8,128}$/;
const PROVIDER_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SCOPE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_SCOPES = 20;
const MAX_NAME_LENGTH = 120;

function validChatId(value: unknown): string | undefined {
  return typeof value === 'string' && CHAT_ID_RE.test(value) ? value : undefined;
}

function validMessageId(value: unknown): string | undefined {
  return typeof value === 'string' && MESSAGE_ID_RE.test(value) ? value : undefined;
}

/** `omt_...` topic ids share the same shape check as the rest of the codebase. */
function validThreadId(value: unknown): string | undefined {
  return typeof value === 'string' && /^omt_[A-Za-z0-9_-]+$/.test(value) ? value : undefined;
}

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let cleaned = value;
  // Drop whole tags (e.g. injected <at user_id=...>) before stripping the
  // surrounding bracket/quote characters.
  cleaned = cleaned.replace(/<[^>]*>/g, '');
  // Group names are externally controlled. Never render embedded URLs (this
  // also strips an accidentally forwarded authorization URL) or tag/markdown
  // structure that could alter the card/link.
  cleaned = cleaned.replace(/https?:\/\/[^\s<>"'`]+/gi, '');
  // Bare domains are often linkified by Feishu too; strip them so a group name
  // cannot carry a phishing destination into the admin notice.
  cleaned = cleaned.replace(/(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(?::\d+)?(?:[/?#][^\s]*)?/g, '');
  cleaned = cleaned.replace(/[<>[\]()`*_~\\]/g, '');
  // Strip control characters and Unicode bidirectional overrides/isolates.
  cleaned = cleaned.replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, ' ');
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return truncateUtf16WellFormed(cleaned, MAX_NAME_LENGTH);
}

function sanitizeReason(value: unknown): AdminAuthReasonCode {
  return typeof value === 'string'
    && (ADMIN_AUTH_REASON_CODES as readonly string[]).includes(value)
    ? value as AdminAuthReasonCode
    : 'generic';
}

function sanitizeProvider(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const provider = value.trim();
  return PROVIDER_RE.test(provider) ? provider : undefined;
}

function sanitizeScopes(value: readonly string[] | undefined): string[] {
  if (!Array.isArray(value)) return [];
  const scopes: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const scope = raw.trim();
    if (!SCOPE_RE.test(scope) || scopes.includes(scope)) continue;
    scopes.push(scope);
    if (scopes.length >= MAX_SCOPES) break;
  }
  return scopes;
}

/** Normalized, link-safe context. Invalid identifiers are dropped rather than
 *  rendered into an AppLink, so synthetic/headless chat ids can never produce a
 *  broken deep link. */
export interface SanitizedOutOfRangeContext {
  chatId?: string;
  isP2p: boolean;
  chatName?: string;
  messageId?: string;
  rootMessageId?: string;
  threadId?: string;
  reason: AdminAuthReasonCode;
  provider?: string;
  scopes: string[];
}

export function sanitizeOutOfRangeContext(input?: OutOfRangeContext): SanitizedOutOfRangeContext {
  if (!input) {
    return { isP2p: false, reason: 'generic', scopes: [] };
  }
  const chatId = validChatId(input.chatId);
  const chatName = cleanDisplayName(input.chatName);
  const messageId = validMessageId(input.messageId);
  const rootMessageId = validMessageId(input.rootMessageId);
  const threadId = validThreadId(input.threadId);
  const provider = sanitizeProvider(input.provider);
  return {
    ...(chatId ? { chatId } : {}),
    isP2p: input.chatType === 'p2p',
    ...(chatName ? { chatName } : {}),
    ...(messageId ? { messageId } : {}),
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(threadId ? { threadId } : {}),
    reason: sanitizeReason(input.reason),
    ...(provider ? { provider } : {}),
    scopes: sanitizeScopes(input.scopes),
  };
}

/** Resolve the source chat display name from an explicit caller value, the
 *  inbound chat-mode cache, or a best-effort chat.get. Every lookup failure
 *  degrades to `undefined`; this never throws or blocks the notice. The cache
 *  path is synchronous so the admin send starts without an extra tick when the
 *  name is already known. */
function resolveChatNameSync(appId: string, ctx: SanitizedOutOfRangeContext): string | undefined {
  if (ctx.chatName) return ctx.chatName;
  if (ctx.isP2p || !ctx.chatId) return undefined;
  const cached = getCachedChatName(appId, ctx.chatId);
  return cached ? cleanDisplayName(cached) : undefined;
}

async function resolveChatName(
  appId: string,
  ctx: SanitizedOutOfRangeContext,
): Promise<string | undefined> {
  const cached = resolveChatNameSync(appId, ctx);
  if (cached || ctx.isP2p || !ctx.chatId) return cached;
  try {
    const info = await withLarkCallTimeout(
      getChatNameAndMode(appId, ctx.chatId),
      ADMIN_CHAT_NAME_TIMEOUT_MS,
      'admin notice chat name',
    );
    return info?.name ? cleanDisplayName(info.name) : undefined;
  } catch {
    return undefined;
  }
}

interface SourceLink {
  url: string;
  /** i18n key for the link label. */
  labelKey: 'auth_link.admin_notice_open_chat' | 'auth_link.admin_notice_open_topic';
}

function sourceLink(ctx: SanitizedOutOfRangeContext, brand: Brand): SourceLink | undefined {
  if (ctx.isP2p || !ctx.chatId) return undefined;
  if (ctx.threadId) {
    return { url: threadAppLink(ctx.chatId, ctx.threadId, brand), labelKey: 'auth_link.admin_notice_open_topic' };
  }
  return { url: chatAppLink(ctx.chatId, brand), labelKey: 'auth_link.admin_notice_open_chat' };
}

function personMention(openId: string, asCard: boolean): string {
  if (!OPEN_ID_RE.test(openId)) return '';
  return asCard ? `<at id=${openId}></at>` : `<at user_id="${openId}"></at>`;
}

function reasonText(ctx: SanitizedOutOfRangeContext, loc: Locale): string {
  if (ctx.reason === 'provider_auth') {
    // A provider_auth code without a valid provider would otherwise leave the
    // literal "{provider}" placeholder in the rendered notice.
    if (ctx.provider) {
      return t('auth_link.admin_reason_provider_auth', { provider: ctx.provider }, loc);
    }
    return t('auth_link.admin_reason_generic', undefined, loc);
  }
  return t(`auth_link.admin_reason_${ctx.reason}`, undefined, loc);
}

interface NoticeSections {
  title: string;
  introText: string;
  introCard: string;
  sourceLabel: string;
  sourceValue: string;
  link?: SourceLink;
  identifiers: string[];
  reason: string;
  provider?: string;
  scopes?: string;
  guide: string;
}

function buildSections(
  openId: string,
  botName: string,
  ctx: SanitizedOutOfRangeContext,
  chatName: string | undefined,
  brand: Brand,
  loc: Locale,
): NoticeSections {
  const safeBotName = cleanDisplayName(botName)
    || t('auth_link.admin_notice_unknown_bot', undefined, loc);
  const fallbackPerson = t('auth_link.admin_notice_unknown_person', undefined, loc);
  const textPerson = personMention(openId, false) || fallbackPerson;
  const cardPerson = personMention(openId, true) || fallbackPerson;

  let sourceValue: string;
  if (ctx.isP2p) {
    sourceValue = t('auth_link.admin_notice_source_p2p', undefined, loc);
  } else if (ctx.chatId) {
    sourceValue = chatName
      ? t('auth_link.admin_notice_source_group_named', { chat: chatName }, loc)
      : t('auth_link.admin_notice_source_group_id', { chat: ctx.chatId }, loc);
  } else {
    sourceValue = t('auth_link.admin_notice_source_unknown', undefined, loc);
  }

  const identifiers: string[] = [];
  if (ctx.threadId) {
    identifiers.push(t('auth_link.admin_notice_thread_id', { id: ctx.threadId }, loc));
  }
  if (ctx.rootMessageId && ctx.rootMessageId !== ctx.messageId) {
    identifiers.push(t('auth_link.admin_notice_root_id', { id: ctx.rootMessageId }, loc));
  }
  if (ctx.messageId) {
    identifiers.push(t('auth_link.admin_notice_message_id', { id: ctx.messageId }, loc));
  }

  const reason = reasonText(ctx, loc);
  const provider = ctx.provider && ctx.reason !== 'provider_auth'
    ? t('auth_link.admin_notice_provider', { provider: ctx.provider }, loc)
    : undefined;
  const scopes = ctx.scopes.length
    ? t('auth_link.admin_notice_scopes', { scopes: ctx.scopes.join(', ') }, loc)
    : undefined;

  const link = sourceLink(ctx, brand);

  return {
    title: t('auth_link.admin_notice_title', { bot: safeBotName }, loc),
    introText: t('auth_link.admin_out_of_range', { person: textPerson, bot: safeBotName }, loc),
    introCard: t('auth_link.admin_out_of_range', { person: cardPerson, bot: safeBotName }, loc),
    sourceLabel: t('auth_link.admin_notice_source_label', undefined, loc),
    sourceValue,
    ...(link ? { link } : {}),
    identifiers,
    reason: t('auth_link.admin_notice_reason', { reason }, loc),
    ...(provider ? { provider } : {}),
    ...(scopes ? { scopes } : {}),
    guide: t('auth_link.admin_notice_guide', { bot: safeBotName }, loc),
  };
}

function cardMarkdown(sections: NoticeSections, loc: Locale): string {
  const lines: string[] = [sections.introCard, ''];
  lines.push(`**${sections.sourceLabel}**`);
  if (sections.link) {
    const label = t(sections.link.labelKey, undefined, loc);
    lines.push(`${sections.sourceValue} · [${label}](${sections.link.url})`);
  } else {
    lines.push(sections.sourceValue);
  }
  for (const idLine of sections.identifiers) lines.push(`<font color='grey'>${idLine}</font>`);
  lines.push('');
  lines.push(sections.reason);
  if (sections.provider) lines.push(sections.provider);
  if (sections.scopes) lines.push(sections.scopes);
  lines.push('');
  lines.push(`<font color='grey'>${sections.guide}</font>`);
  return lines.join('\n');
}

function textBody(sections: NoticeSections, loc: Locale): string {
  const colon = loc === 'zh' ? '：' : ': ';
  const lines: string[] = [sections.introText, ''];
  lines.push(`${sections.sourceLabel}${colon}${sections.sourceValue}`);
  if (sections.link) {
    lines.push(`${t(sections.link.labelKey, undefined, loc)}${colon}${sections.link.url}`);
  }
  for (const idLine of sections.identifiers) lines.push(idLine);
  lines.push(sections.reason);
  if (sections.provider) lines.push(sections.provider);
  if (sections.scopes) lines.push(sections.scopes);
  lines.push('');
  lines.push(sections.guide);
  return lines.join('\n');
}

/** Simple Card 2.0 notice. Markdown links are native and clickable in Feishu. */
export function buildAdminOutOfRangeCard(title: string, markdown: string): string {
  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill' },
    header: {
      template: 'orange',
      title: { tag: 'plain_text', content: title },
    },
    body: {
      direction: 'vertical',
      elements: [{ tag: 'markdown', content: markdown }],
    },
  });
}

export interface RenderedAdminNotice {
  card: string;
  text: string;
  brand: Brand;
  title: string;
}

/** Render the notice for one bot/person/context. `resolvedChatName` is the
 *  name after cache/chat.get resolution in {@link outOfRangeEscalation};
 *  callers without one get the name supplied in the context. Exported so the
 *  same rendering the sender uses is covered directly by tests. */
export function renderAdminOutOfRangeNotice(
  larkAppId: string,
  openId: string,
  botName: string,
  context: OutOfRangeContext | undefined,
  locale: Locale,
  resolvedChatName?: string,
): RenderedAdminNotice {
  const ctx = sanitizeOutOfRangeContext(context);
  const brand = normalizeBrand(getBot(larkAppId)?.config?.brand);
  const sections = buildSections(openId, botName, ctx, resolvedChatName ?? ctx.chatName, brand, locale);
  return {
    title: sections.title,
    card: buildAdminOutOfRangeCard(sections.title, cardMarkdown(sections, locale)),
    text: textBody(sections, locale),
    brand,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `isCurrent`: the authorization the message belongs to is still live; checked before each send. */
export function outOfRangeEscalation(
  larkAppId: string,
  openId: string,
  isCurrent?: () => boolean,
  context?: OutOfRangeContext,
): OutOfRangeEscalation {
  const bot = getBot(larkAppId);
  const botName = effectiveBotDisplayName(bot);
  const sanitizedContext = sanitizeOutOfRangeContext(context);
  return {
    botName,
    ...(readPlatformBinding() ? {
      relayViaPlatform: async (text: string) => {
        const unionId = await platformUnionIdFor(larkAppId, openId);
        if (!unionId) return 'unavailable' as const;
        const result = await relayAuthLinkViaPlatform({ unionId, appId: larkAppId, text }, { isCurrent });
        if (result !== 'sent') logger.warn(`[auth-link] platform relay to ${openId} for ${larkAppId}: ${result}`);
        return result;
      },
    } : {}),
    notifyAdmins: async () => {
      const key = `${larkAppId}|${openId}`;
      const now = Date.now();
      for (const [k, notice] of adminNotices) {
        // An in-flight send (gate wait / network) is not expired yet: deleting
        // it could start a duplicate round while the first write is unknown.
        if (notice.settled && now - notice.at >= ADMIN_NOTICE_MS) adminNotices.delete(k);
      }
      if (isCurrent?.() === false) return false;
      const existing = adminNotices.get(key);
      if (existing) return existing.sent;
      const sent = (async () => {
        try {
          const locale = localeForBot(larkAppId);
          let chatName = resolveChatNameSync(larkAppId, sanitizedContext);
          if (!chatName && !sanitizedContext.isP2p && sanitizedContext.chatId) {
            chatName = await resolveChatName(larkAppId, sanitizedContext);
          }
          const rendered = renderAdminOutOfRangeNotice(
            larkAppId, openId, botName, context, locale, chatName,
          );
          const card = rendered.card;
          const text = rendered.text;
          let told = false;
          const beforeWrite = () => {
            if (isCurrent?.() === false) throw new AuthLinkWriteCancelledError();
          };
          for (const admin of getDashboardAdminOpenIds(larkAppId)) {
            if (isCurrent?.() === false) break;
            if (admin === openId) continue;
            try {
              await sendUserMessage(larkAppId, admin, card, 'interactive', undefined, undefined, { beforeWrite });
              told = true;
            } catch (cardError) {
              // A cancelled egress fence must not trigger a second write; the
              // request is no longer live.
              if (isCurrent?.() === false || cardError instanceof AuthLinkWriteCancelledError) break;
              // Only a deterministic card-content refusal (230099, no prior
              // uncertain attempt) is safe to retry as text. Timeouts, 5xx,
              // 429 and availability/scope errors may already have committed
              // server-side (or make the text retry equally pointless), so they
              // must not produce a second admin message.
              if (!isLarkCardContentRejectionForTextFallback(cardError)) {
                logger.warn(`[auth-link] admin card to ${admin} of ${larkAppId} failed without a safe text fallback: ${errorMessage(cardError)}`);
                continue;
              }
              logger.warn(`[auth-link] out-of-range admin card to ${admin} of ${larkAppId} was content-rejected; retrying as text`);
              try {
                await sendUserMessage(larkAppId, admin, text, 'text', undefined, undefined, { beforeWrite });
                told = true;
              } catch (textError) {
                logger.warn(`[auth-link] out-of-range notice to admin ${admin} of ${larkAppId} failed: ${errorMessage(textError)}`);
              }
            }
          }
          return told;
        } catch (error) {
          // Never leave a rejected promise poisoning the dedup window: report
          // failure so the caller deletes the entry and a later turn retries.
          logger.warn(`[auth-link] out-of-range admin notice for ${larkAppId} failed to build/send: ${errorMessage(error)}`);
          return false;
        }
      })();
      const notice: AdminNotice = { at: now, sent, settled: false };
      adminNotices.set(key, notice);
      void sent.then(
        () => { notice.settled = true; },
        () => { notice.settled = true; },
      );
      const told = await sent;
      if (!told && adminNotices.get(key) === notice) adminNotices.delete(key);
      return told;
    },
  };
}

/** Test isolation: forget the per-bot/per-person notice window. */
export function __testOnly_resetAdminNotices(): void {
  adminNotices.clear();
}
