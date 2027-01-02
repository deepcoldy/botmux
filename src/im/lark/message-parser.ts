import type { LarkMessage, LarkMention } from '../../types.js';
import { containsTraeLoginSecret } from '../../services/trae-login-message.js';
import { getMessageDetail, type LarkRequestOptions } from './client.js';
import { logger } from '../../utils/logger.js';
import {
  buildHistoryMentionNames,
  buildMentionKeyRegex,
  collectNumericPrefixedMentionKeys,
  fillMissingMentionNames,
  findProtectedMentionSpans,
  resolveLocalBotDisplayName,
  type MentionNameResolutionOptions,
} from './history-mention-names.js';
import {
  REPLY_CARD_FOOTER_ELEMENT_ID,
  REPLY_CARD_FOOTER_MARKER,
  REPLY_CARD_HEADING_ELEMENT_ID_RE,
  WORKFLOW_SIDEBAR_ENTRY_ELEMENT_ID,
  WORKFLOW_SIDEBAR_ENTRY_LABEL,
} from './reply-card-footer-signature.js';
import { hasBotmuxCallbackMarker } from './callback-button-marker.js';
import { isWorkflowSidebarEntryUrl } from '../../core/workflow-sidebar-link.js';
import { isBotmuxFeedbackElement } from './compact-action.js';
import { NEXT_STEP_ELEMENT_ID } from './next-step-card.js';
import { TURN_RECAP_ELEMENT_ID } from './turn-recap-card.js';
import { isTaskProgressElementId } from './task-progress-element-id.js';
import { extractFeishuCardMarkdownImageKeys } from './card-markdown-image-references.js';
import { stripTrailingGroupContextCardPurposeMarker, hasTrailingGroupContextMediaPurposeMarker } from './group-context-card.js';
import { redactProtectedLarkEvent } from './protected-event.js';
import { isLabeledReplyFooterRecipients, isUnsignedReplyFooterLine, startsWithReplyFooterSessionName } from '../../services/reply-card-render.js';
import { unwrapSidebarWebUrlAppLink } from './lark-hosts.js';
import { unwrapSidebarAppLinksInMarkdown } from './card-markdown-urls.js';

// Event data structure from WSClient im.message.receive_v1
// sender is at data top-level, NOT inside data.message
interface RawEventData {
  sender: {
    sender_id: {
      open_id?: string;
      app_id?: string;
      user_id?: string;
      union_id?: string;
    };
    sender_type: string;
    tenant_key?: string;
  };
  message: {
    message_id: string;
    root_id?: string;
    thread_id?: string;
    parent_id?: string;
    message_type: string; // NOT msg_type
    content: string;
    chat_id: string;
    chat_type: string;
    create_time: string;
    update_time?: string;
    mentions?: Array<{
      key: string;       // e.g. "@_user_1"
      name: string;      // display name
      // Two shapes exist in the wild. The WS event (im.message.receive_v1)
      // delivers an OBJECT: { open_id, union_id, user_id }. The REST API
      // (im.message.get / list) delivers a bare STRING ("ou_xxx") plus a
      // sibling `id_type`. Always read the open_id via mentionOpenId() so both
      // forms are handled — see its doc-comment for why this matters.
      id?: { open_id?: string; user_id?: string; union_id?: string; app_id?: string } | string;
      id_type?: string;  // present only in the REST string form, e.g. "open_id" / "app_id"
      tenant_key?: string;
    }>;
  };
}

/**
 * Extract a mention's open_id, tolerating BOTH Lark shapes for `mention.id`:
 *
 *   - WebSocket event (im.message.receive_v1): `id` is an OBJECT
 *       { open_id, union_id, user_id }            ← what botmux has always seen
 *   - Message REST API (im.message.get / list):  `id` is a bare STRING "ou_xxx"
 *       with a sibling `id_type` ("open_id" | "union_id" | "user_id")
 *
 * The two diverged in production: the API already ships the flat-string form
 * while the event still ships the object form. If Lark ever converges the event
 * onto the string form, every `m.id.open_id` read across botmux would silently
 * become `undefined` and @-detection (isBotMentioned) would fail closed with no
 * log. Reading through this helper keeps every caller robust regardless of
 * which shape arrives.
 *
 * For the string form we return the value only when it actually IS an open_id
 * (id_type === 'open_id', or absent — mentions are open_id-keyed by default). A
 * string carrying a non-open_id id_type (union_id / user_id, which Lark may
 * return when the app lacks the open_id scope) yields `undefined` rather than
 * being mis-compared against a botOpenId.
 */
export function mentionOpenId(m: { id?: { open_id?: string; app_id?: string } | string | null; id_type?: string } | null | undefined): string | undefined {
  const id = m?.id;
  if (id == null) return undefined;
  if (typeof id === 'object') return id.open_id || undefined;
  if (typeof id === 'string') {
    if (m?.id_type && m.id_type !== 'open_id') return undefined;
    return id || undefined;
  }
  return undefined;
}

export interface MentionIdentity {
  key?: string;
  name?: string;
  openId?: string;
  userId?: string;
  unionId?: string;
  appId?: string;
  idType?: string;
}

/** Extract all stable ids Lark provides for @mentions, across WS and REST shapes. */
export function mentionIdentity(m: {
  key?: string;
  name?: string;
  id?: { open_id?: string; user_id?: string; union_id?: string; app_id?: string } | string | null;
  id_type?: string;
} | null | undefined): MentionIdentity {
  const id = m?.id;
  const out: MentionIdentity = {
    key: m?.key,
    name: m?.name,
    idType: m?.id_type,
  };
  if (id && typeof id === 'object') {
    out.openId = id.open_id || undefined;
    out.userId = id.user_id || undefined;
    out.unionId = id.union_id || undefined;
    out.appId = id.app_id || undefined;
    return out;
  }
  if (typeof id === 'string' && id) {
    if (!m?.id_type || m.id_type === 'open_id') out.openId = id;
    else if (m.id_type === 'user_id') out.userId = id;
    else if (m.id_type === 'union_id') out.unionId = id;
    else if (m.id_type === 'app_id') out.appId = id;
  }
  return out;
}

/** id_type across both shapes Lark uses (snake_case REST, camelCase legacy). */
export function mentionIdType(m: any): string | undefined {
  if (!m || typeof m !== 'object') return undefined;
  if (typeof m.id_type === 'string') return m.id_type;
  if (typeof m.idType === 'string') return m.idType;
  return undefined;
}

/**
 * Extract a bot mention's app_id across ALL shapes Lark has been observed to
 * use. app_id-form bot mentions must never flow through mentionOpenId() (which
 * is persisted/used as an open_id), so they are matched separately:
 *   1. top-level camelCase `m.appId`
 *   2. top-level snake_case `m.app_id`
 *   3. string `m.id` with id_type === 'app_id' (REST bare-string OR legacy)
 *   4. object `m.id.app_id`
 * Keep this exhaustive: the realtime @-gate (isBotMentioned) depends on it, so
 * dropping a shape silently un-@'s a bot in that shape.
 */
export function mentionAppId(m: any): string | undefined {
  if (!m || typeof m !== 'object') return undefined;
  if (typeof m.appId === 'string') return m.appId;
  if (typeof m.app_id === 'string') return m.app_id;
  const idType = mentionIdType(m);
  if (idType === 'app_id' && typeof m.id === 'string') return m.id;
  if (m.id && typeof m.id === 'object' && typeof m.id.app_id === 'string') return m.id.app_id;
  return undefined;
}

/**
 * Extract @-mentions carried by a post (rich-text) message's inline `at` nodes,
 * as routing-only `LarkMention`s for the --mention-back participant window.
 *
 * WHY separate from parseEventMessage().mentions: a post's `message.mentions[]`
 * is frequently empty — the real @s live as inline `{ tag: 'at', user_id,
 * user_name }` nodes in the content (the realtime @-gate isBotMentioned already
 * scans these). Folding them into the general `parsed.mentions` would ripple
 * into prompt rendering / stripLeadingMentions / mention hints, so this stays a
 * dedicated lane consumed ONLY by buildTurnParticipants.
 *
 * A post `at`'s `user_id` is an `ou_` open_id (in-group) or a `cli_` app_id
 * (out-of-group bot). We classify into openId vs appId; `all` and any other
 * shape are surfaced WITHOUT an executable id so the participant core marks the
 * window incomplete rather than inventing a candidate. Deliberately NO position
 * filtering (unlike mention-targets' command parsing) — every counterpart in the
 * turn counts, including a leading @ of the answering bot (excluded later by
 * self open_id/app_id). Returns [] on non-post shapes / parse errors.
 */
export function extractPostAtParticipants(message: { content?: string } | null | undefined): LarkMention[] {
  const out: LarkMention[] = [];
  let content: any;
  try { content = JSON.parse(message?.content ?? '{}'); } catch { return out; }
  const inner = content?.zh_cn ?? content?.en_us ?? content;
  if (!Array.isArray(inner?.content)) return out;
  let seq = 0;
  for (const para of inner.content) {
    if (!Array.isArray(para)) continue;
    for (const node of para) {
      if (node?.tag === 'at') {
        const uid: string | undefined = typeof node.user_id === 'string' ? node.user_id : undefined;
        const name: string | undefined = typeof node.user_name === 'string' ? node.user_name : undefined;
        const isOpenId = !!uid && uid.startsWith('ou_');
        const isAppId = !!uid && uid.startsWith('cli_');
        out.push({
          key: `@_post_at_${seq}`,
          name: name ?? uid ?? '',
          ...(isOpenId ? { openId: uid } : {}),
          ...(isAppId ? { appId: uid } : {}),
          idType: isAppId ? 'app_id' : 'open_id',
        });
      }
      seq++;
    }
  }
  return out;
}

/**
 * Names actually emitted as `@Name` by the renderer for this exact parsed
 * message. The parser records them while producing `content`; directive parsing
 * consumes this same view instead of re-walking raw post/card JSON and guessing
 * which locale, component, or merged representation supplied a name.
 */
export function steerDirectiveMentionNames(
  parsed: { renderedMentionNames?: readonly string[] } | undefined,
): string[] {
  return [...new Set((parsed?.renderedMentionNames ?? [])
    .map(name => name.trim()).filter(Boolean))];
}

/**
 * truth for the @-gate across every consumer (realtime routing's isBotMentioned,
 * the 30s poll backfill, and the dashboard preview/run-preview collector) so the
 * "explicit @ hands off to normal routing, not the listener" rule can never
 * diverge between legs. Matches by open_id OR by app_id (via mentionAppId, which
 * covers every observed app_id shape), and also scans post-content inline `at`
 * tags (post messages may not populate `mentions`). Parsed `LarkMention`s
 * (camelCase `openId` / `appId`) match too — turn-origin records only keep those.
 */
export function messageMentionsBot(
  message: { mentions?: any[]; content?: string; body?: { content?: string } } | null | undefined,
  larkAppId: string | undefined,
  botOpenId: string | undefined,
): boolean {
  if (!botOpenId && !larkAppId) return false;
  const mentions: any[] = message?.mentions ?? [];
  for (const m of mentions) {
    if (botOpenId && (mentionOpenId(m) === botOpenId || m?.openId === botOpenId)) return true;
    if (larkAppId && mentionAppId(m) === larkAppId) return true;
  }
  // Post-content inline `at` tags (bot-sent post messages may omit `mentions`).
  // Realtime events carry the body in `content`; the REST message-list API
  // (poll + dashboard preview/run-preview) carries it in `body.content` — read
  // both so the @-gate is identical across all three legs.
  if (botOpenId) {
    const rawContent = message?.content ?? message?.body?.content;
    try {
      const content = JSON.parse(rawContent ?? '{}');
      const inner = content.zh_cn ?? content.en_us ?? content;
      if (Array.isArray(inner?.content)) {
        for (const paragraph of inner.content) {
          if (!Array.isArray(paragraph)) continue;
          for (const node of paragraph) {
            if (node?.tag === 'at' && node.user_id === botOpenId) return true;
          }
        }
      }
    } catch { /* ignore parse errors */ }
  }
  return false;
}

export function extractMentionIdentities(message: {
  mentions?: Array<{
    key?: string;
    name?: string;
    id?: { open_id?: string; user_id?: string; union_id?: string; app_id?: string } | string | null;
    id_type?: string;
  }>;
  content?: string;
} | null | undefined): MentionIdentity[] {
  const out = (message?.mentions ?? []).map(mentionIdentity);
  try {
    const content = JSON.parse(message?.content ?? '{}');
    const inner = resolvePostBody(content);
    if (Array.isArray(inner?.content)) {
      for (const paragraph of inner.content) {
        if (!Array.isArray(paragraph)) continue;
        for (const node of paragraph) {
          if (node?.tag !== 'at') continue;
          // REST rich posts may point at a mentions[] key instead of repeating its user ID.
          if (node.user_id && out.some(mention => mention.key === node.user_id)) continue;
          // In post/rich-text content Lark carries the mentionee's OPEN_ID in the
          // at-node's `user_id` field (cf. isBotMentioned, which compares
          // node.user_id against botOpenId), NOT a tenant user_id. Map it to
          // openId only — mislabeling it as userId would both miss a userId-only
          // target and pollute the userId leg with an open_id value.
          out.push({
            name: node.user_name,
            ...(typeof node.user_id === 'string' && node.user_id.startsWith('cli_')
              ? { appId: node.user_id } : { openId: node.user_id }),
          });
        }
      }
    }
  } catch { /* ignore non-JSON content */ }
  return out;
}

export function mentionUnionId(m: { id?: { union_id?: string } | string | null; id_type?: string } | null | undefined): string | undefined {
  const id = m?.id;
  if (id == null) return undefined;
  if (typeof id === 'object') return id.union_id || undefined;
  if (typeof id === 'string') {
    if (m?.id_type !== 'union_id') return undefined;
    return id || undefined;
  }
  return undefined;
}

/**
 * 飞书富文本编辑器（修改消息、转发+附言等）会把 msg_type="text" 的正文包成
 * `<p>正文</p>`（多段为多个 `<p>…</p>`），而常规纯文本消息没有这层包裹。
 * 这里把「整段恰好被一个或多个 `<p>…</p>` 包裹」的文本还原为按换行连接的纯文本；
 * 只要去掉所有 `<p>…</p>` 后仍有非空白残留，说明 `<p>` 只是正文的一部分，保持原样。
 */
export function unwrapParagraphWrappedText(text: string): string {
  if (!text.includes('<p>')) return text;
  const paragraphs = [...text.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(m => m[1]);
  // 去掉所有 <p>…</p> 后若还有非空白残留，说明 <p> 只是正文的一部分，保持原样。
  const residual = text.replace(/<p>[\s\S]*?<\/p>/g, '').trim();
  if (paragraphs.length === 0 || residual !== '') return text;
  return paragraphs.join('\n');
}

/** Unwrap full `<p>…</p>` paragraph wrappers inside a JSON `{"text":"..."}` payload. */
export function unwrapParagraphWrappedTextContent(rawContent: string): string {
  let parsed: any;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return rawContent;
  }
  const text = parsed?.text;
  if (typeof text !== 'string') return rawContent;
  const unwrapped = unwrapParagraphWrappedText(text);
  if (unwrapped === text) return rawContent;
  return JSON.stringify({ ...parsed, text: unwrapped });
}

/** Normalize an inbound Lark event's text content by stripping full `<p>…</p>`
 *  wrappers before routing, command detection, or persistence. Returns the
 *  original object reference untouched when no unwrapping applies. */
export function normalizeInboundTextEvent<T extends { message?: any }>(data: T): T {
  const message = data?.message;
  if (!message) return data;
  const msgType = message.message_type ?? message.msg_type;
  if ((msgType && msgType !== 'text') || typeof message.content !== 'string') return data;
  const unwrapped = unwrapParagraphWrappedTextContent(message.content);
  if (unwrapped === message.content) return data;
  return {
    ...data,
    message: {
      ...message,
      content: unwrapped,
    },
  };
}

/** Sentinel key carrying a resolved chat display name onto a `share_chat` payload. */
const RESOLVED_CHAT_NAME_KEY = '__botmux_chat_name__';
const SHARE_CHAT_NAME_TIMEOUT_MS = 3_000;

export function extractShareChatId(rawContent: string): string | null {
  try {
    const parsed = JSON.parse(rawContent);
    const chatId = typeof parsed?.chat_id === 'string' ? parsed.chat_id.trim() : '';
    return chatId || null;
  } catch {
    return null;
  }
}

export function formatShareChatPlaceholder(chatId: string | null, chatName?: string | null): string {
  const name = typeof chatName === 'string' ? chatName.trim() : '';
  if (chatId && name) return `[分享群名片: ${name} (${chatId})]`;
  if (chatId) return `[分享群名片 (chat_id: ${chatId})]`;
  if (name) return `[分享群名片: ${name}]`;
  return '[分享群名片]';
}

function extractInlineShareChatName(parsed: any): string {
  for (const candidate of [parsed?.[RESOLVED_CHAT_NAME_KEY], parsed?.chat_name, parsed?.name]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

function formatShareChatContent(rawContent: string): string {
  try {
    const parsed = JSON.parse(rawContent);
    const chatId = extractShareChatId(rawContent);
    const chatName = extractInlineShareChatName(parsed);
    return formatShareChatPlaceholder(chatId, chatName || null);
  } catch {
    return '[分享群名片]';
  }
}

/** Best-effort chat name enrichment for inbound `share_chat` messages.
 *  Never throws and never blocks delivery if the bot cannot read the target chat. */
async function resolveEventShareChat(data: RawEventData, larkAppId: string): Promise<void> {
  if (data.message.message_type !== 'share_chat') return;
  const rawContent = data.message.content ?? '';
  let parsed: any;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return;
  }
  const chatId = extractShareChatId(rawContent);
  if (!chatId) return;
  if (extractInlineShareChatName(parsed)) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const clientMod = await import('./client.js');
    if (typeof clientMod.getChatName !== 'function') return;
    const name = await Promise.race([
      Promise.resolve()
        .then(() => clientMod.getChatName(larkAppId, chatId, { timeoutMs: SHARE_CHAT_NAME_TIMEOUT_MS }))
        .catch(() => null),
      new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), SHARE_CHAT_NAME_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (typeof name === 'string' && name.trim()) {
      data.message.content = JSON.stringify({ ...parsed, [RESOLVED_CHAT_NAME_KEY]: name.trim() });
    }
  } catch (err) {
    logger.debug(`[parser] Failed to resolve share_chat name for ${chatId}: ${err}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * When the WebSocket event delivers message_type "nonsupport", call the REST API
 * to fetch the real message content and patch the event data in-place.
 *
 * Also handles `interactive` (fetching full merged card text) and `share_chat`
 * (best-effort resolving the shared group's display name while preserving chat_id).
 */
export async function resolveNonsupportMessage(data: RawEventData, larkAppId: string): Promise<void> {
  const type = data.message.message_type;
  if (type !== 'nonsupport' && type !== 'interactive' && type !== 'share_chat') return;

  // Interactive cards: resolve to the COMPLETE merged text (union of both
  // im.message.get representations) so forwarded cards reach the model fully
  // parsed — same resolver `botmux history` uses. resolveEventCard falls back
  // to local user_dsl unwrap if REST is unavailable (e.g. cross-tenant).
  if (type === 'interactive') {
    await resolveEventCard(data, larkAppId);
    return;
  }

  if (type === 'share_chat') {
    await resolveEventShareChat(data, larkAppId);
    return;
  }

  try {
    const detail = await getMessageDetail(larkAppId, data.message.message_id);
    const msg = detail?.items?.[0];
    if (!msg) return;

    const realType = msg.msg_type;
    const realContent = msg.body?.content;
    if (realType && realContent) {
      logger.info(`[parser] Resolved ${type} → ${realType} for ${data.message.message_id}`);
      data.message.message_type = realType;
      data.message.content = realType === 'text'
        ? unwrapParagraphWrappedTextContent(realContent)
        : realContent;
      if (realType === 'share_chat') {
        await resolveEventShareChat(data, larkAppId);
      }
    }
  } catch (err) {
    logger.debug(`[parser] Failed to resolve ${type} message ${data.message.message_id}: ${err}`);
  }
}

/**
 * Lark bundles the real v2 card JSON inside a `user_dsl` string on the
 * simplified interactive payload. When present, return the unwrapped v2
 * body so downstream extractors see schema/body.elements directly.
 */
export function unwrapUserDslContent(rawContent: string): string | null {
  try {
    const outer = JSON.parse(rawContent);
    if (typeof outer?.user_dsl !== 'string') return null;
    const inner = JSON.parse(outer.user_dsl);
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return null;
    if (!inner.body && !inner.elements && !inner.header && !inner.i18n_elements && !inner.i18n_header) return null;
    return JSON.stringify(inner);
  } catch {
    return null;
  }
}

function unwrapUserDsl(data: RawEventData): boolean {
  const unwrapped = unwrapUserDslContent(data.message.content);
  if (unwrapped === null) return false;
  data.message.content = unwrapped;
  logger.info(`[parser] Unwrapped user_dsl for ${data.message.message_id}`);
  return true;
}

/**
 * Lark's simplified "upgrade your client" card fallback marker. When this text
 * shows up in a card's resolved content, the real body was stripped and must be
 * recovered via `im.message.get` (with `card_msg_content_type=user_card_content`).
 */
export const CARD_UPGRADE_FALLBACK = '请升级至最新版本客户端';

/**
 * Broad check — content carries the upgrade notice *somewhere*. Used to decide
 * whether a card needs REST re-resolution. Deliberately a substring match: a
 * false positive only costs one extra `im.message.get`, and this is the only
 * way to catch **embedded** fallbacks — complex cards (e.g. Argos alarm cards
 * with nested sub-cards) render fine at the top level but bury one or more
 * `请升级…` placeholders mid-body where an anchored check would miss them.
 */
export function cardContentHasUpgradeFallback(content: string): boolean {
  return content.includes(CARD_UPGRADE_FALLBACK);
}

/**
 * Narrow check — content *is* essentially just Lark's upgrade notice, not a
 * body that merely mentions it. Anchored at the start after stripping leading
 * `[图片]` / `[文件 N]` placeholders (the bare fallback renders as
 * `[图片]请升级至最新版本客户端，以查看内容`). Used as the replace gate when
 * re-resolving via REST: it keeps a card that legitimately quotes the phrase
 * mid-text — e.g. a message discussing this very fallback — from being
 * discarded, while still rejecting a REST view that came back as a bare
 * fallback. Makes no structural assumptions, so it's safe for the
 * simplified-but-real Format A shape (no schema/body/header) message.list
 * returns.
 */
export function isPureCardUpgradeFallback(content: string): boolean {
  const stripped = content.replace(/^(?:\s*\[(?:图片|文件)[^\]]*\])+/, '').trimStart();
  return stripped.startsWith(CARD_UPGRADE_FALLBACK);
}

/** A line that is only a bare media placeholder (no alt text), e.g. `[图片 1]`. */
const BARE_MEDIA_PLACEHOLDER_LINE_RE = /^\[(?:图片|文件|视频|语音)(?:\s+\d+)?\]$/;

/**
 * The fixed Lark upgrade-notice template. Beyond the bare marker the platform
 * also emits the established suffix `，以查看内容` (and an optional trailing
 * sentence punctuation). This is an allowlist of the exact known templates —
 * NOT a prefix match — so a real sentence that merely begins with the marker
 * (e.g. "请升级…后，可在历史页查看审批详情") is still treated as authored
 * content. Mirrors the canonical guard in services/group-context-content.ts.
 */
const CANONICAL_UPGRADE_NOTICE_RE = /^请升级至最新版本客户端(?:[，,]以查看内容)?[。.!！]?$/;

/**
 * Strict match for one rendered notice line: strip leading media placeholders
 * (`[图片]`, `[文件 1]`, …) then require the remainder to be one of the fixed
 * upgrade templates.
 */
function isCanonicalUpgradeNoticeLine(line: string): boolean {
  const rest = line.replace(/^(?:\s*\[(?:图片|文件|视频|语音)(?:\s+\d+)?\])+/, '').trim();
  return CANONICAL_UPGRADE_NOTICE_RE.test(rest);
}

/**
 * Structural test for Lark's "upgrade your client" placeholder card, covering
 * the JSON Schema 2.0 / Format A B-face that {@link isPureCardUpgradeFallback}
 * misses because the payload starts with `{`.
 *
 * The placeholder renders to nothing but the fixed notice line(s) (plus optional
 * bare media placeholders from alt-less images). A real card that quotes the
 * notice — even on the same line with additional authored text — has other
 * substantive content and is NOT classified as fallback.
 */
/** Decode literal `\uXXXX` escapes so an escaped marker still matches. */
function decodeUnicodeEscapes(s: string): string {
  return s.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

export function isUpgradeFallbackCardContent(content: string): boolean {
  if (typeof content !== 'string') return false;
  // The raw substring check misses markers encoded as `\u8bf7`; test both the
  // literal and a unicode-unescaped view before doing structural work.
  if (!content.includes(CARD_UPGRADE_FALLBACK) && !decodeUnicodeEscapes(content).includes(CARD_UPGRADE_FALLBACK)) {
    return false;
  }
  // user_dsl wraps the real card JSON one level deep; classify the inner payload
  // (tryParseCardJson unwraps the same way) so a wrapped placeholder is detected.
  const candidate = unwrapUserDslContent(content) ?? content;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return isCanonicalUpgradeNoticeLine(decodeUnicodeEscapes(candidate).trim());
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return isCanonicalUpgradeNoticeLine(decodeUnicodeEscapes(candidate).trim());
  }
  const lines = extractCardContent(candidate)
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    // Alt-less media in the placeholder renders as a bare `[图片]` line; it is
    // zero-information and must not defeat the "only the notice" test.
    .filter(line => !BARE_MEDIA_PLACEHOLDER_LINE_RE.test(line));
  if (lines.length === 0) return isCanonicalUpgradeNoticeLine(decodeUnicodeEscapes(candidate).trim());
  return lines.every(line => isCanonicalUpgradeNoticeLine(decodeUnicodeEscapes(line)));
}

export interface MessageResource {
  type: 'image' | 'file' | 'video';
  key: string;
  name: string;
  /** When set, download uses this message_id instead of the parent (e.g. merge_forward sub-messages). */
  messageId?: string;
  /** Other message IDs from the same forward tree, tried only for resource ownership mismatches. */
  fallbackMessageIds?: string[];
}

/**
 * Stateful numbering that keeps `[图片 N]` / `[文件 N]` placeholders in the
 * rendered text aligned with the attachment footer. The same key always gets
 * the same number, so duplicates across merge_forward sub-messages collapse
 * correctly.
 *
 * Image, file and video counters are INDEPENDENT — `formatAttachmentsHint`
 * emits each attachment type separately numbered, so a message with
 * one image and one file should render as `[图片 1]` + `[文件 1]`, not
 * `[图片 1]` + `[文件 2]`. Keys use the `image:` / `file:` / `video:` prefix.
 */
export interface ImgNumberer {
  assign(key: string): { num: number; isNew: boolean };
}

export function createImgNumberer(): ImgNumberer {
  const map = new Map<string, number>();
  let imgCounter = 0;
  let fileCounter = 0;
  let videoCounter = 0;
  return {
    assign(key: string) {
      const existing = map.get(key);
      if (existing !== undefined) return { num: existing, isNew: false };
      // Typed keys share the same independent counters as formatAttachmentsHint.
      // Unknown prefixes retain the historical image counter.
      const num = key.startsWith('file:') ? ++fileCounter
        : key.startsWith('video:') ? ++videoCounter : ++imgCounter;
      map.set(key, num);
      return { num, isNew: true };
    },
  };
}

const VIDEO_FILE_NAME = /\.(mp4|m4v|mov|webm|mkv|avi|flv|3gp|wmv|mts)$/i;

/** A single classifier keeps extraction, deduplication and text numbering aligned. */
function fileResource(node: any): MessageResource | null {
  if (typeof node.file_key !== 'string' || !node.file_key) return null;
  const name = typeof node.file_name === 'string' && node.file_name ? node.file_name : node.file_key;
  return { type: VIDEO_FILE_NAME.test(name) ? 'video' : 'file', key: node.file_key, name };
}

function mediaResource(node: any): MessageResource | null {
  // image_key is only the poster; it must never replace a present video body.
  if (typeof node.file_key === 'string' && node.file_key) {
    return { type: 'video', key: node.file_key,
      name: typeof node.file_name === 'string' && node.file_name ? node.file_name : `${node.file_key}.mp4` };
  }
  // A legacy poster-only payload is an image, never a JPEG renamed to .mp4.
  if (typeof node.image_key === 'string' && node.image_key) {
    return { type: 'image', key: node.image_key, name: `${node.image_key}.jpg` };
  }
  return null;
}

function resourcePlaceholder(resource: MessageResource, numberer?: ImgNumberer, includeName = false): string {
  const label = resource.type === 'image' ? '图片' : resource.type === 'video' ? '视频' : '文件';
  const index = numberer ? ` ${numberer.assign(`${resource.type}:${resource.key}`).num}` : '';
  const name = includeName ? `: ${resource.name}` : '';
  return `[${label}${index}${name}]`;
}

export function extractResources(msgType: string, rawContent: string, numberer?: ImgNumberer): MessageResource[] {
  const content = normalizeApiMessageContent(msgType, rawContent);
  const nb = numberer ?? createImgNumberer();
  const pushIfNew = (resources: MessageResource[], r: MessageResource) => {
    if (nb.assign(`${r.type}:${r.key}`).isNew) resources.push(r);
  };
  try {
    const parsed = JSON.parse(content);

    if (msgType === 'image') {
      const resources: MessageResource[] = [];
      const imageKey = parsed.image_key;
      if (imageKey) pushIfNew(resources, { type: 'image', key: imageKey, name: `${imageKey}.jpg` });
      return resources;
    }

    if (msgType === 'file' || msgType === 'media') {
      const resources: MessageResource[] = [];
      const resource = msgType === 'media' ? mediaResource(parsed) : fileResource(parsed);
      if (resource) pushIfNew(resources, resource);
      return resources;
    }

    if (msgType === 'post') {
      const resources: MessageResource[] = [];
      const { content: contentBlocks } = resolvePostBody(parsed);
      for (const block of contentBlocks) {
        const nodes = Array.isArray(block) ? block : [block];
        for (const node of nodes) {
          if (node.tag === 'media') {
            const resource = mediaResource(node);
            if (resource) pushIfNew(resources, resource);
          } else if (node.tag === 'img' && node.image_key) {
            pushIfNew(resources, { type: 'image', key: node.image_key, name: `${node.image_key}.jpg` });
          } else if (node.tag === 'file') {
            const resource = fileResource(node);
            if (resource) pushIfNew(resources, resource);
          }
        }
      }
      // Rich-text uploads made through some Lark clients are not inline nodes.
      // They arrive beside the localized post body as a top-level `files` array.
      // Resolve that body first (above), then append these descriptors; pushIfNew
      // collapses a file that Lark happens to represent in both places.
      const topLevelFiles = Array.isArray(parsed.files) ? parsed.files : [];
      for (const file of topLevelFiles) {
        if (file?.file_key) {
          const resource = fileResource(file);
          if (resource) pushIfNew(resources, resource);
        }
      }
      return resources;
    }

    if (msgType === 'interactive') {
      const resources: MessageResource[] = [];
      const rootElements = resolveCardRootElements(parsed);
      if (rootElements) {
        const isApiFormat = rootElements.length > 0 && Array.isArray(rootElements[0]);
        if (isApiFormat) {
          // Format A: [[{tag:"img",image_key:"..."}, ...], ...]
          for (const block of rootElements) {
            if (!Array.isArray(block)) continue;
            for (const node of block) {
              extractElementImages(node, resources, pushIfNew);
            }
          }
        } else {
          for (const el of rootElements) {
            extractElementImages(el, resources, pushIfNew);
          }
        }
      }
      return resources;
    }
  } catch {
    // ignore parse errors
  }
  return [];
}

export function parseEventMessage(
  data: RawEventData,
  numberer: ImgNumberer = createImgNumberer(),
): { parsed: LarkMessage; resources: MessageResource[]; data: RawEventData } {
  data = redactProtectedLarkEvent(data);
  const sender = data.sender;
  const message = data.message;

  // Trace non-text messages at debug only (DEBUG=1 gated). The raw card/post
  // content can be many KB and may include attachment metadata that's
  // noisy or sensitive — truncate to ~500 chars so DEBUG logs stay scannable.
  if (message.message_type !== 'text' && logger.isDebug()) {
    const raw = containsTraeLoginSecret(data) ? '[TRAE login callback redacted]' : message.content ?? '';
    const trimmed = raw.length > 500 ? raw.slice(0, 500) + `…(+${raw.length - 500}b)` : raw;
    logger.debug(`[parser] type=${message.message_type} content=${trimmed} keys=${Object.keys(message).join(',')}`);
  }

  // Share numberer so in-body [图片 N] placeholders use the same numbers as
  // the attachment list. Resources first → numbers assigned; text second →
  // reuses them.
  const resources = extractResources(message.message_type, message.content, numberer);

  // Extract structured mentions
  const mentions: LarkMention[] | undefined =
    message.mentions && message.mentions.length > 0
      ? message.mentions.map(m => ({
          key: m.key,
          name: m.name,
          openId: mentionOpenId(m),
          userId: mentionIdentity(m).userId,
          unionId: mentionUnionId(m),
          appId: mentionIdentity(m).appId,
          idType: m.id_type,
        }))
      : undefined;

  const renderedMentionNames: string[] = [];
  const content = extractTextContent(
    message.message_type,
    message.content,
    message.mentions ?? [],
    numberer,
    name => { if (name.trim()) renderedMentionNames.push(name.trim()); },
    // Live events must render exactly as delivered: no local registry name
    // backfill that could change the command lane (see PR #6746 review P1).
    { enableLocalFill: false },
  );
  const parsed: LarkMessage = {
    messageId: message.message_id,
    rootId: message.root_id ?? '',
    threadId: message.thread_id || undefined,
    parentId: message.parent_id || undefined,
    senderId: sender.sender_id?.open_id ?? '',
    senderUnionId: sender.sender_id?.union_id,
    senderAppId: sender.sender_id?.app_id,
    senderType: sender.sender_type,
    msgType: message.message_type,
    ...(message.message_type === 'post' ? { rawPostContent: message.content } : {}),
    content,
    createTime: message.create_time,
    mentions,
    ...(renderedMentionNames.length > 0
      ? { renderedMentionNames: [...new Set(renderedMentionNames)] }
      : {}),
  };
  return { parsed, resources, data };
}

/**
 * Parse a Feishu REST API message (`im/v1/messages` list or get).
 *
 * Mention resolution is enabled whenever `options?.resolveMentions` is true, or
 * by default whenever `msg.mentions` is an array on the API payload (pass
 * `{ resolveMentions: false }` to explicitly disable). Caller-supplied
 * `larkAppId` / `mentionNames` fill missing mention display names locally
 * without extra API calls or raw ID exposure.
 */
export function parseApiMessage(
  msg: any,
  numberer?: ImgNumberer,
  options?: { resolveMentions?: boolean } & MentionNameResolutionOptions,
): LarkMessage {
  const msgType = msg.msg_type ?? 'text';
  const rawContent = msg.body?.content ?? '';
  const resolveEnabled = options?.resolveMentions ?? Array.isArray(msg?.mentions);
  const mentions = resolveEnabled
    ? (Array.isArray(msg?.mentions) ? msg.mentions as RawEventData['message']['mentions'] : [])
    : undefined;
  const mentionOptions: MentionNameResolutionOptions | undefined =
    resolveEnabled && (
      options?.larkAppId || options?.mentionNames || options?.enableLocalFill === false
    )
      ? {
        larkAppId: options?.larkAppId,
        mentionNames: options?.mentionNames,
        ...(options?.enableLocalFill === false ? { enableLocalFill: false as const } : {}),
      }
      : undefined;
  // sender_name is only present when the fetch opted in via with_sender_name=true
  // (all client.ts message read paths do). Covers bot senders too — the one case
  // local rosters can't resolve for third-party bots.
  const senderName = typeof msg.sender?.sender_name === 'string' && msg.sender.sender_name.trim()
    ? msg.sender.sender_name.trim()
    : undefined;
  const renderedMentionNames: string[] = [];
  const content = extractTextContent(
    msgType,
    normalizeApiMessageContent(msgType, rawContent),
    mentions,
    numberer,
    name => { if (name.trim()) renderedMentionNames.push(name.trim()); },
    mentionOptions,
  );
  return {
    messageId: msg.message_id ?? '',
    rootId: msg.root_id ?? msg.thread_id ?? '',
    senderId: msg.sender?.id ?? '',
    senderType: msg.sender?.sender_type ?? 'unknown',
    ...(senderName ? { senderName } : {}),
    msgType,
    ...(msgType === 'post' ? { rawPostContent: rawContent } : {}),
    content,
    createTime: msg.create_time ?? '',
    ...(renderedMentionNames.length > 0
      ? { renderedMentionNames: [...new Set(renderedMentionNames)] }
      : {}),
  };
}

/** Structured mention evidence from either Lark shape, for observers that
 *  must compare representations across live events and history reads. */
export function structuredMentionRefs(mentions: unknown): Array<{ key: string; name: string; openId?: string; appId?: string; userId?: string; unionId?: string }> | undefined {
  if (!Array.isArray(mentions) || !mentions.length) return undefined;
  const out = mentions.flatMap((m: any) => {
    if (!m || typeof m.key !== 'string' || typeof m.name !== 'string' || !m.key || !m.name) return [];
    const identity = mentionIdentity(m);
    const openId = mentionOpenId(m); const appId = mentionAppId(m);
    return [{ key: m.key, name: m.name, ...(openId ? { openId } : {}), ...(appId ? { appId } : {}),
      ...(identity.userId ? { userId: identity.userId } : {}), ...(identity.unionId ? { unionId: identity.unionId } : {}) }];
  });
  return out.length ? out : undefined;
}

/** The body as the platform stores it, with `@_user_N` placeholders left in
 *  place, for message types whose rendered text depends on the mention list.
 *  Live events and history reads of one platform version share this form
 *  regardless of whether a `mentions[]` list was attached, so it is the
 *  canonical identity of the body; undefined for other message types. */
export function rawPlaceholderText(msgType: string, rawContent: string): string | undefined {
  try {
    if (msgType === 'text') {
      const parsed = JSON.parse(rawContent);
      const text = typeof parsed?.text === 'string'
        ? unwrapParagraphWrappedText(parsed.text)
        : rawContent;
      return text.trim();
    }
    if (msgType === 'post') return postCanonicalBody(JSON.parse(rawContent));
    return undefined;
  } catch {
    return undefined;
  }
}

export const POST_CANONICAL_PREFIX = '{"post":';

/** A post's identity as a typed node sequence: text nodes keep their literal
 *  text, `at` nodes carry only their target id, other nodes their rendering.
 *  Node boundaries are preserved, so literal prose can never collide with a
 *  mention marker, and both observation paths (event with a top-level
 *  `mentions[]`, history without one) derive the same body from the content. */
function postCanonicalBody(parsed: any): string {
  const { title, content } = resolvePostBody(parsed);
  const paragraphs = content.map((paragraph: any[]) => (Array.isArray(paragraph) ? paragraph : [paragraph]).map((node: any) => {
    if (node?.tag === 'at') return { at: postAtTargetId(node) };
    if (node?.tag === 'text') return { t: String(node.text ?? '') };
    return { x: renderPostNode(node) };
  }));
  return `${POST_CANONICAL_PREFIX}${JSON.stringify({ title: String(title ?? ''), content: paragraphs })}}`;
}

function postAtTargetId(node: any): string {
  return typeof node?.user_id === 'string' && node.user_id ? node.user_id : `name:${String(node?.user_name ?? 'unknown')}`;
}

/** Target ids of a post's `at` nodes in document order, from its canonical body. */
export function postCanonicalMentionOrder(canonical: string): string[] | undefined {
  if (!canonical.startsWith(POST_CANONICAL_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(canonical).post;
    const order: string[] = [];
    for (const paragraph of parsed.content ?? []) for (const node of paragraph) if (typeof node?.at === 'string') order.push(node.at);
    return order;
  } catch { return undefined; }
}

/** Mention identities of a post, derived from its inline `at` nodes in
 *  document order (the one source both observation paths share). A top-level
 *  `mentions[]` list, when present, only enriches the entry whose id matches
 *  the node target (display name, typed app/union/user ids); it never defines
 *  the order or the set. Keys are `@_at:<target id>`. */
export function postMentionRefs(rawContent: string, topLevel?: unknown): Array<{ key: string; name: string; openId?: string; appId?: string; userId?: string; unionId?: string }> | undefined {
  try {
    const { content } = resolvePostBody(JSON.parse(rawContent));
    const enrich = new Map<string, { name: string; openId?: string; appId?: string; userId?: string; unionId?: string }>();
    for (const m of Array.isArray(topLevel) ? topLevel : []) {
      if (!m || typeof m !== 'object') continue;
      const identity = mentionIdentity(m); const openId = mentionOpenId(m); const appId = mentionAppId(m);
      const entry = { name: String((m as any).name ?? '').trim(), ...(openId ? { openId } : {}), ...(appId ? { appId } : {}),
        ...(identity.userId ? { userId: identity.userId } : {}), ...(identity.unionId ? { unionId: identity.unionId } : {}) };
      for (const id of [openId, appId, identity.userId, identity.unionId, (m as any).key]) if (typeof id === 'string' && id) enrich.set(id, entry);
    }
    const out: Array<{ key: string; name: string; openId?: string; appId?: string; userId?: string; unionId?: string }> = [];
    const seen = new Set<string>();
    for (const paragraph of content) {
      for (const node of Array.isArray(paragraph) ? paragraph : [paragraph]) {
        if (node?.tag !== 'at') continue;
        const target = postAtTargetId(node);
        if (seen.has(target)) continue;
        seen.add(target);
        const known = enrich.get(target);
        const inlineName = typeof node.user_name === 'string' ? node.user_name.trim() : '';
        const name = inlineName || known?.name || 'unknown';
        if (known) { out.push({ key: `@_at:${target}`, ...known, name }); continue; }
        const openId = typeof node.user_id === 'string' && node.user_id ? node.user_id : undefined;
        out.push({ key: `@_at:${target}`, name, ...(openId ? { openId } : {}) });
      }
    }
    return out.length ? out : undefined;
  } catch {
    return undefined;
  }
}

function normalizeApiMessageContent(msgType: string, rawContent: string): string {
  if (msgType !== 'interactive') return rawContent;
  return unwrapUserDslContent(rawContent) ?? rawContent;
}

export function extractMessageTextForRouting(message: any): string | null {
  if (!message?.content) return null;
  try {
    const obj = JSON.parse(message.content);
    // text shape: {"text":"..."}. Lark stuffs placeholder keys like "@_user_1"
    // into obj.text; the human name only lives in message.mentions[].name. We
    // must resolve keys → @${name} so stripLeadingMentions can strip them
    // before parseTopicHeader sees the content. Mirrors the
    // resolveMentions logic in parseEventMessage.
    if (typeof obj?.text === 'string') {
      let text: string = unwrapParagraphWrappedText(obj.text);
      const mentions = message?.mentions;
      if (Array.isArray(mentions)) {
        for (const m of mentions) {
          if (m?.key && m?.name) {
            text = text.split(m.key).join(`@${m.name}`);
          }
        }
      }
      return text;
    }
    // post shape: {"zh_cn":{"content":[[{tag:"text",text:"..."},{tag:"at",...}]]}}
    // Post messages keep @mentions as separate `at` nodes (not embedded in
    // text), so the joined text-node content is already clean of placeholders.
    const inner = obj?.zh_cn ?? obj?.en_us ?? obj;
    if (Array.isArray(inner?.content)) {
      const parts: string[] = [];
      for (const para of inner.content) {
        if (!Array.isArray(para)) continue;
        for (const node of para) {
          if (node?.tag === 'text' && typeof node.text === 'string') {
            parts.push(node.text);
          }
        }
      }
      return parts.length > 0 ? parts.join('') : null;
    }
  } catch { /* malformed content — skip */ }
  return null;
}

/** Resolve post body from either wrapped {"zh_cn":{title,content}} or unwrapped {title,content} format */
export function resolvePostBody(parsed: any): { title: string; content: any[] } {
  // Unwrapped: has content array directly
  if (Array.isArray(parsed.content)) {
    return { title: parsed.title ?? '', content: parsed.content };
  }
  // Wrapped in language key: {"zh_cn": {title, content}}
  for (const key of Object.keys(parsed)) {
    const val = parsed[key];
    if (val && typeof val === 'object' && Array.isArray(val.content)) {
      return { title: val.title ?? '', content: val.content };
    }
  }
  return { title: '', content: [] };
}

/** The body of a rich post without the mentions it opens with, or undefined when
 * it opens with none. Mentions are separate `at` nodes that
 * {@link extractMessageTextForRouting} drops, so the routing text of
 * `@Someone /ai question` alone looks like a question that addresses nobody. */
export function postWithoutOpeningMentions(content: unknown): string | undefined {
  let parsed: unknown;
  try { parsed = typeof content === 'string' ? JSON.parse(content) : undefined; } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const body = resolvePostBody(parsed);
  let opening = true;
  let dropped = false;
  const rest = body.content.map(paragraph => (Array.isArray(paragraph) ? paragraph : [paragraph]).filter(node => {
    if (node?.tag === 'text' && typeof node.text === 'string' && node.text.trim()) opening = false;
    if (!opening || node?.tag !== 'at') return true;
    dropped = true;
    return false;
  }));
  return dropped ? JSON.stringify({ title: body.title, content: rest }) : undefined;
}

/** Narrow rich-post projection for keyword listeners. It intentionally keeps
 * only visible title/text/link content so listener matching does not inherit
 * unrelated mention, file, image, or code-rendering semantics. */
export function extractPostListenerText(parsed: unknown): string {
  if (!parsed || typeof parsed !== 'object') return '';
  const { title, content } = resolvePostBody(parsed);
  const paragraphs: string[] = [];
  for (const paragraph of content) {
    const parts: string[] = [];
    for (const node of Array.isArray(paragraph) ? paragraph : [paragraph]) {
      if (!node || typeof node !== 'object') continue;
      if (node.tag === 'text' && typeof node.text === 'string') {
        parts.push(node.text);
      } else if (node.tag === 'a') {
        const label = typeof node.text === 'string' ? node.text.trim() : '';
        const href = typeof node.href === 'string' ? node.href.trim() : '';
        if (label) parts.push(label);
        if (href && href !== label) parts.push(label ? ` (${href})` : href);
      }
    }
    const text = parts.join('').trim();
    if (text) paragraphs.push(text);
  }
  return [typeof title === 'string' ? title.trim() : '', ...paragraphs].filter(Boolean).join('\n');
}

/** 一条 @mention 在两种形状下的松散视图：`parseEventMessage` 产出的 `LarkMention`
 *  （openId/appId 已解析）与飞书事件里的原始 `message.mentions[]`（id/id_type）。 */
type LooseMention = {
  name?: string;
  openId?: string;
  appId?: string;
  id?: { open_id?: string; app_id?: string } | string | null;
  id_type?: string;
};

interface MentionFormMatcher {
  pattern: RegExp;
  strippableForms: ReadonlySet<string>;
}

const STRIP_MENTION_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const PIPE_TABLE_DELIM_CELL_RE = /^\s*:?-+:?\s*$/;

function buildMentionFormMatcher(
  selfNames: ReadonlySet<string>,
  otherNames: ReadonlySet<string>,
  transform: (name: string) => string,
): MentionFormMatcher | null {
  const formOwners = new Map<string, { self: boolean; other: boolean }>();
  const add = (name: string, isSelf: boolean) => {
    const form = transform(name);
    if (!form) return;
    const owner = formOwners.get(form) ?? { self: false, other: false };
    if (isSelf) owner.self = true;
    else owner.other = true;
    formOwners.set(form, owner);
  };
  for (const name of selfNames) add(name, true);
  for (const name of otherNames) add(name, false);

  const strippableForms = new Set<string>();
  for (const [form, owner] of formOwners) {
    if (owner.self && !owner.other) strippableForms.add(form);
  }
  if (strippableForms.size === 0) return null;

  // 长名优先，否则 "@Claude" 会先吃掉 "@Claude分身" / "@ClaudeHelper" 的前半截，
  // 留下孤儿（与 stripLeadingMentions 里同一条教训）。候选含他人全名，才能在
  // "@BotHelper" 处先命中更长的他人名字而不是本 bot 的 "@Bot" 前缀。
  const alternation = [...formOwners.keys()]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|');
  // 名字用捕获组（第 2 组），回调据此判断命中的到底是哪个全名。连同紧贴的**行内**
  // 空白一起吃掉，只在 @ 两侧都有空白时补回一个空格：句中的 "干活 @bot 继续" 不粘连，
  // 行首/行尾的 @ 不留下孤零零的空格。换行与正文缩进一个字符都不动。
  return {
    pattern: new RegExp(`([^\\S\\r\\n]*)@(${alternation})([^\\S\\r\\n]*)`, 'g'),
    strippableForms,
  };
}

function applyMentionFormMatcher(
  text: string,
  matcher: MentionFormMatcher | null,
  extraStrings: readonly string[],
): string {
  if (!matcher || !text.includes('@')) return text;
  return withProtectedSpansMasked(text, extraStrings, (masked) =>
    masked.replace(matcher.pattern, (match, before: string, matchedForm: string, after: string) => {
      if (!matcher.strippableForms.has(matchedForm)) return match;
      return before && after ? ' ' : '';
    }),
  );
}

/** Split an outer-pipe Markdown table row (`| c1 | c2 |`) into raw cell slices,
 *  respecting backslash escapes (`\|`, `\\|`) without scanning inline code
 *  across column delimiters so unclosed backticks stay isolated per cell. */
function splitOuterPipeTableRow(line: string): { prefix: string; cells: string[]; suffix: string } | null {
  const leadMatch = /^([^\S\r\n]*)/.exec(line)!;
  const prefix = leadMatch[1]!;
  const trailMatch = /([^\S\r\n]*)$/.exec(line)!;
  const suffix = trailMatch[1]!;
  const start = prefix.length;
  const end = line.length - suffix.length;
  if (end - start < 2 || line[start] !== '|' || line[end - 1] !== '|') return null;
  if (isEscapedChar(line, end - 1)) return null;

  const innerStart = start + 1;
  const innerEnd = end - 1;
  const cells: string[] = [];
  let cellStart = innerStart;
  for (let i = innerStart; i < innerEnd; i++) {
    if (line[i] === '\\' && i + 1 < innerEnd) {
      i++;
      continue;
    }
    if (line[i] === '|') {
      cells.push(line.slice(cellStart, i));
      cellStart = i + 1;
    }
  }
  cells.push(line.slice(cellStart, innerEnd));
  return { prefix, cells, suffix };
}

function findClosingFenceLine(
  entries: readonly { line: string }[],
  openIdx: number,
  failedFenceMinLen: Record<string, number>,
): number {
  const line = entries[openIdx]!.line;
  const m = STRIP_MENTION_FENCE_RE.exec(line);
  const marker = m?.[1];
  const rest = m ? line.slice(m[0].length) : '';
  if (!marker || (marker[0] === '`' && rest.includes('`'))) return -1;
  const fenceChar = marker[0]!;
  const fenceLen = marker.length;
  const knownFailedMin = failedFenceMinLen[fenceChar];
  if (knownFailedMin !== undefined && fenceLen >= knownFailedMin) return -1;
  for (let j = openIdx + 1; j < entries.length; j++) {
    const closeMatch = STRIP_MENTION_FENCE_RE.exec(entries[j]!.line);
    const closeMarker = closeMatch?.[1];
    const closeRest = closeMatch ? entries[j]!.line.slice(closeMatch[0].length) : '';
    if (closeMarker && closeMarker[0] === fenceChar && closeMarker.length >= fenceLen && !closeRest.trim()) {
      return j;
    }
  }
  failedFenceMinLen[fenceChar] = knownFailedMin === undefined
    ? fenceLen
    : Math.min(knownFailedMin, fenceLen);
  return -1;
}

function isPipeTableHeaderAt(entries: readonly { line: string }[], idx: number): boolean {
  if (idx + 1 >= entries.length || entries[idx + 1]!.line.includes('\\')) return false;
  const delimRow = splitOuterPipeTableRow(entries[idx + 1]!.line);
  if (!delimRow || delimRow.cells.length === 0 || !delimRow.cells.every(cell => PIPE_TABLE_DELIM_CELL_RE.test(cell))) {
    return false;
  }
  const headerRow = splitOuterPipeTableRow(entries[idx]!.line);
  return headerRow !== null && headerRow.cells.length === delimRow.cells.length;
}

/**
 * 剥掉**对本 bot** 的所有 `@名字`，不限位置。
 *
 * 话题指令头的解析前置步骤：路由判定本来就按 `mentions` 数组（`isBotMentioned`），
 * 与 @ 在文本里的位置无关，所以 `标题 /t … 正文 @机器人` 里那个结尾的 @ 只是寻址，
 * 不能占住一个 token 位把正文切歪（决策 D8）。命令车道（{@link stripCommandLaneMentions}）
 * 也复用它，修掉 `/cmd 参数 @机器人` 里结尾寻址占参数位的问题（#5808）。
 *
 * 与 {@link stripLeadingMentions} 的分工：那个按**位置**剥（开头连续的 @，谁的都剥），
 * 这个按**身份**剥（只剥本 bot 的，任意位置）。对其他成员 / 其它 bot 的 @ 一律保留
 * ——那是正文内容，CLI 需要看到。两者可以叠加：daemon 先按位置剥前导，再按身份剥自己。
 *
 * 名称前缀碰撞：本 bot 叫 `Bot`、另一个 mention 叫 `BotHelper` 时，若只拿本 bot 名
 * 建正则，`@Bot` 会吃掉 `@BotHelper` 的前半截，把 `/rename @BotHelper @Bot` 错成
 * `/renameHelper`。因此正则的候选名取**本条消息全部 mention 的全名并集、长名优先**，
 * 命中后在回调里按身份决定删留：他人全名（含被长名盖住的情形）原样保留。同名歧义
 * （同一个名字既指本 bot 又指别的 mention）在渲染文本里无法归属，一律保留。
 *
 * 刻意不在名字后加 `\p{L}` 之类的字符边界：飞书渲染的 `@名字` 后常直接黏 CJK 正文
 * （`@Claude你好`），那是合法 mention；前缀碰撞靠「已知全名最长优先 + 身份回调」解决，
 * 不靠字符边界。
 *
 * 认不出本 bot（没有 mentions、或没有一条匹配 open_id / app_id）时原样返回。
 */
export function stripBotMentions(
  content: string,
  mentions: readonly LooseMention[] | undefined,
  self: { botOpenId?: string; larkAppId?: string },
): string {
  if (!mentions || mentions.length === 0) return content;
  const selfNames = new Set<string>();
  const otherNames = new Set<string>();
  for (const m of mentions) {
    const openId = m?.openId ?? mentionOpenId(m as any);
    const appId = m?.appId ?? mentionAppId(m as any);
    const isSelf = (!!self.botOpenId && openId === self.botOpenId)
      || (!!self.larkAppId && appId === self.larkAppId);
    if (typeof m?.name === 'string') {
      const trimmed = m.name.trim();
      if (trimmed) {
        if (isSelf) selfNames.add(trimmed);
        else otherNames.add(trimmed);
      }
    }
  }
  if (selfNames.size === 0) return content;

  // 正文与表格单元格分开建匹配器：正文只认原始名，避免把文档/代码/网址里的
  // `@Bot\|Ops` / `@Bot<br>Ops` 当成本 bot 误删；表格数据行按单元格切分并只认
  // `escapeCardTableCellText` 转义名，既保证含 `|`/`\`/换行的本 bot 名能被剥离，
  // 又不跨列破坏分隔符，同时按上下文分别做同名/转义碰撞的保守隔离。
  const rawMatcher = buildMentionFormMatcher(selfNames, otherNames, name => name);
  const tableMatcher = buildMentionFormMatcher(selfNames, otherNames, escapeCardTableCellText);
  if (!rawMatcher && !tableMatcher) return content;

  const extraStrings = [...selfNames, ...otherNames];
  if (!content.includes('|')) {
    return applyMentionFormMatcher(content, rawMatcher, extraStrings).trim();
  }

  const entries = content.split('\n').map(raw => (
    raw.endsWith('\r') ? { line: raw.slice(0, -1), cr: '\r' } : { line: raw, cr: '' }
  ));
  const out: string[] = [];
  const proseBuffer: string[] = [];
  const failedFenceMinLen: Record<string, number> = {};

  const flushProse = () => {
    if (proseBuffer.length === 0) return;
    out.push(applyMentionFormMatcher(proseBuffer.join('\n'), rawMatcher, extraStrings));
    proseBuffer.length = 0;
  };

  for (let i = 0; i < entries.length;) {
    const closeIdx = findClosingFenceLine(entries, i, failedFenceMinLen);
    if (closeIdx >= 0) {
      flushProse();
      for (let j = i; j <= closeIdx; j++) {
        out.push(entries[j]!.line + entries[j]!.cr);
      }
      i = closeIdx + 1;
      continue;
    }

    if (isPipeTableHeaderAt(entries, i)) {
      flushProse();
      // 表头行和分隔行不承载解析后的 mention，原样保留。
      out.push(entries[i]!.line + entries[i]!.cr);
      out.push(entries[i + 1]!.line + entries[i + 1]!.cr);
      i += 2;
      while (i < entries.length && !isPipeTableHeaderAt(entries, i)) {
        const bodyRow = splitOuterPipeTableRow(entries[i]!.line);
        if (!bodyRow) break;
        if (!tableMatcher || !entries[i]!.line.includes('@')) {
          out.push(entries[i]!.line + entries[i]!.cr);
          i++;
          continue;
        }
        let rowChanged = false;
        const nextCells = bodyRow.cells.map(rawCell => {
          const cellMatch = /^([^\S\r\n]*)([\s\S]*?)([^\S\r\n]*)$/.exec(rawCell)!;
          const lead = cellMatch[1]!;
          const inner = cellMatch[2]!;
          const trail = cellMatch[3]!;
          if (!inner || !inner.includes('@')) return rawCell;
          const stripped = applyMentionFormMatcher(inner, tableMatcher, extraStrings);
          if (stripped === inner) return rawCell;
          rowChanged = true;
          // 单元格剥空后保留标准双空格空位 `|  |`，避免压成 `| |`。
          if (!stripped) return lead && trail ? '  ' : '';
          return `${lead}${stripped}${trail}`;
        });
        out.push(
          rowChanged
            ? `${bodyRow.prefix}|${nextCells.join('|')}|${bodyRow.suffix}${entries[i]!.cr}`
            : entries[i]!.line + entries[i]!.cr,
        );
        i++;
      }
      continue;
    }

    proseBuffer.push(entries[i]!.line + entries[i]!.cr);
    i++;
  }
  flushProse();

  return out.join('\n').trim();
}

/** 把用户可控的名字安全地嵌进正则（名字里可能有 `.` `+` `(` 等元字符）。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip leading `@<name>` mentions from a resolved-content string so callers
 * can detect daemon `/commands` even when the user @-mentioned the bot first.
 *
 * Uses the structured mentions list when available (handles names with spaces);
 * falls back to a `@\S+` regex for cases where Lark didn't populate mentions
 * (e.g. some post messages where the at-tag becomes a plain `@<user_name>`
 * string in the rendered text).
 */
export function stripLeadingMentions(content: string, mentions?: { name: string }[]): string {
  let s = content.trimStart();
  if (mentions && mentions.length > 0) {
    // Sort by name length desc so "@Claude分身" wins over "@Claude" when both
    // could startsWith — otherwise the short name eats "@Claude" and leaves
    // "分身 @CoCo /close" stranded, breaking slash-command detection in
    // multi-bot @ chains like "@Claude @Claude分身 @CoCo /close".
    const candidateNames = [...new Set(
      mentions.flatMap(m => (typeof m?.name === 'string' ? [m.name, m.name.trim()] : [])).filter(Boolean),
    )].sort((a, b) => b.length - a.length);
    let changed = true;
    while (changed) {
      changed = false;
      for (const name of candidateNames) {
        const tag = `@${name}`;
        if (s.startsWith(tag)) {
          s = s.slice(tag.length).trimStart();
          changed = true;
          break;
        }
      }
    }
    return s;
  }
  // No mentions list (e.g. some post messages) — best-effort strip leading
  // single-word @<word> patterns. Multi-word names without a mentions list
  // can't be reliably detected and will be left in place.
  let changed = true;
  while (changed) {
    changed = false;
    const m = s.match(/^@\S+/);
    if (m) {
      s = s.slice(m[0].length).trimStart();
      changed = true;
    }
  }
  return s;
}

/**
 * 命令车道的提及归一化，新话题 / 话题回复两条入口共用同一个缝：
 *
 * 1. {@link stripLeadingMentions} 按**位置**剥掉开头连续的 @（谁的都剥），让
 *    `@bot /cmd` 能被识别成命令；
 * 2. {@link stripBotMentions} 再按**身份**剥掉任意位置对**本 bot** 的 @，让
 *    `/login bytedcli @bot` 这种结尾寻址不占住一个参数位。其它成员 / 其它 bot
 *    的 @ 一律保留，它们可能是有意义的命令参数。
 *
 * 只做文本归一化：结构化 `mentions` 数组原样保留，按提及身份取目标的命令
 * （/grant、/invite 等）仍从 `message.mentions` 解析。
 */
export function stripCommandLaneMentions(
  content: string,
  mentions: readonly LooseMention[] | undefined,
  self: { botOpenId?: string; larkAppId?: string },
): string {
  return stripBotMentions(
    stripLeadingMentions(content, mentions as { name: string }[] | undefined),
    mentions,
    self,
  );
}

/**
 * Dispatcher 路由侧复刻 daemon **命令车道**对入站消息的渲染：即 daemon 在
 * `handleNewTopicAdmitted` / `handleThreadReplyAdmitted` 里做斜杠判定前看到的
 * `parsed.content`（post 标题拼成首行、段落以 `\n` 连接、`at`→`@user_name`
 * 不带前导空格、`a`→`text(href)`、`code_block`→多行围栏、`img`→`[图片 N]`）。
 *
 * 热路径上的 {@link extractMessageTextForRouting}（在 dispatcher 里）只拼 text
 * 节点、丢弃 title 与附件节点，是给 `/t` 等判定用的轻量窥视，**不能**拿它判内置
 * 免 @ 命令：两套渲染在带标题富文本、text 与 at 紧贴等形态上会给出不同文本，
 * 导致「群闸放行、daemon 却不认命令」地误建会话。需要与 daemon 结论对齐的判定
 * 用本函数取车道文本，再走同一个 {@link stripLeadingMentions } +
 * `parseSlashCommandInvocation`，两侧同一结论才放行。
 *
 * 纯解析：不做资源下载、合并转发展开或语音转写（那些发生在 daemon 更深处；本函数
 * 的调用方只在轻量窥视已形似单行内置命令时才调用，附件/语音候选在 dispatcher
 * 更早处已被路由）。
 */
export function daemonCommandLanePreview(data: RawEventData): { text: string; mentions: LarkMention[] } {
  const { parsed } = parseEventMessage(data, createImgNumberer());
  return { text: parsed.content, mentions: parsed.mentions ?? [] };
}

function matchesMentionId(m: any, id: string): boolean {
  if (!m || !id) return false;
  const openId = m.openId ?? mentionOpenId(m);
  if (openId === id) return true;
  const identity = mentionIdentity(m);
  if (identity.userId === id || m.userId === id) return true;
  if (identity.unionId === id || m.unionId === id) return true;
  if (identity.appId === id || m.appId === id || mentionAppId(m) === id) return true;
  if (typeof m.id === 'string' && m.id === id) return true;
  if (m.key === id) return true;
  return false;
}

function lookupBotDisplayName(id: string, larkAppId?: string): string | undefined {
  return resolveLocalBotDisplayName(id, larkAppId);
}

/** `@所有人`. */
export function isBroadcastMentionEntry(m: any): boolean {
  if (!m || typeof m !== 'object') return false;
  if (typeof m.key === 'string' && m.key.trim().toLowerCase() === '@_all') return true;
  const openId = m.openId ?? mentionOpenId(m);
  if (typeof openId === 'string' && openId.trim().toLowerCase() === 'all') return true;
  if (typeof m.id === 'string' && m.id.trim().toLowerCase() === 'all') return true;
  return false;
}

interface TextSpan {
  start: number;
  end: number;
}

interface CardMentionLayout {
  protectedSpans: readonly TextSpan[];
  tableMentionSpans: readonly TextSpan[];
}

function isOffsetInSpans(offset: number, spans: readonly TextSpan[]): boolean {
  if (offset < 0 || spans.length === 0) return false;
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = spans[mid]!;
    if (offset < span.start) hi = mid - 1;
    else if (offset >= span.end) lo = mid + 1;
    else return true;
  }
  return false;
}

function withProtectedSpansMasked(
  text: string,
  extraStrings: readonly string[],
  transform: (masked: string, maskedTableMentionSpans: readonly TextSpan[]) => string,
  cardLayout?: CardMentionLayout,
): string {
  const spans = cardLayout ? cardLayout.protectedSpans : findProtectedMentionSpans(text);
  const tableSpans = cardLayout?.tableMentionSpans ?? [];
  if (spans.length === 0) return transform(text, tableSpans);

  let prefix = '\uE000BMPROT';
  while (text.includes(prefix) || extraStrings.some(s => s.includes(prefix))) {
    prefix += '_';
  }
  const tokens: Array<{ token: string; literal: string }> = [];
  const chunks: string[] = [];
  const maskedTableSpans: TextSpan[] = [];
  let tableIdx = 0;
  let maskedLen = 0;
  const projectUnmaskedSlice = (sliceStart: number, sliceEnd: number) => {
    const shift = maskedLen - sliceStart;
    while (tableIdx < tableSpans.length && tableSpans[tableIdx]!.end <= sliceStart) {
      tableIdx++;
    }
    for (let i = tableIdx; i < tableSpans.length; i++) {
      const t = tableSpans[i]!;
      if (t.start >= sliceEnd) break;
      const ovStart = Math.max(t.start, sliceStart);
      const ovEnd = Math.min(t.end, sliceEnd);
      if (ovStart < ovEnd) {
        maskedTableSpans.push({ start: ovStart + shift, end: ovEnd + shift });
      }
      if (t.end <= sliceEnd) tableIdx = i + 1;
    }
    maskedLen += sliceEnd - sliceStart;
  };
  let cursor = 0;
  for (let idx = 0; idx < spans.length; idx++) {
    const span = spans[idx]!;
    const literal = text.slice(span.start, span.end);
    const token = `${prefix}${idx}\uE001`;
    tokens.push({ token, literal });
    projectUnmaskedSlice(cursor, span.start);
    chunks.push(text.slice(cursor, span.start), token);
    maskedLen += token.length;
    cursor = span.end;
  }
  projectUnmaskedSlice(cursor, text.length);
  chunks.push(text.slice(cursor));

  let resolved = transform(chunks.join(''), maskedTableSpans);
  for (const { token, literal } of tokens) {
    resolved = resolved.split(token).join(literal);
  }
  return resolved;
}

export function resolveMentions(
  text: string,
  mentions?: Array<any>,
  onMentionName?: (name: string) => void,
  options?: MentionNameResolutionOptions,
  cardLayout?: CardMentionLayout,
): string {
  if (!text) return '';

  const enrichedMentions = fillMissingMentionNames(mentions, options);
  const mentionList = (enrichedMentions ?? []).filter(
    (m: any) => m && typeof m.name === 'string' && m.name.trim().length > 0,
  );
  // Keep raw non-broadcast mention slots in document order (including entries
  // whose name is still missing) so Pass 2 positional alignment never skips a
  // nameless slot and steals the next participant's name.
  const positionalSlots = (enrichedMentions ?? []).filter(
    (m: any) => m && typeof m === 'object' && !isBroadcastMentionEntry(m),
  );
  const knownNamesForCollision = [
    ...mentionList.map((m: any) => String(m.name)),
    ...(options?.mentionNames ? [...options.mentionNames.values()] : []),
  ];

  return withProtectedSpansMasked(text, knownNamesForCollision, (source, maskedTableSpans) => {
    const consumed = new Set<any>();

    const byKey = new Map<string, typeof mentionList[number]>();
    // Every non-broadcast slot keyed by its declared key, including nameless
    // entries: a literal `@_user_N` placeholder in the source consumes its
    // positional slot even when it renders to nothing, so later <at> tags must
    // not reuse that slot and shift a named participant onto the wrong tag.
    const slotByKey = new Map<string, any>();
    for (const slot of positionalSlots) {
      if (typeof slot?.key === 'string' && slot.key.startsWith('@') && !slotByKey.has(slot.key)) {
        slotByKey.set(slot.key, slot);
      }
    }
    for (const mention of mentionList) {
      if (typeof mention.key === 'string' && mention.key.startsWith('@') && !byKey.has(mention.key)) {
        byKey.set(mention.key, mention);
      }
    }
    // Feishu numbers are one token: a missing @_user_10 must never match @_user_1,
    // while declared numeric-prefix custom keys (e.g. @_user_1a, named or nameless)
    // match whole so their prefix is never truncated or misattributed.
    const keys = buildMentionKeyRegex([
      ...byKey.keys(),
      ...collectNumericPrefixedMentionKeys(enrichedMentions),
    ]);
    const formatMentionName = (rawName: string, offset: number): string =>
      isOffsetInSpans(offset, maskedTableSpans) ? escapeCardTableCellText(rawName) : rawName;
    const canCollapseEmptyMentionSpace = (startOffset: number, endOffset: number): boolean => {
      if (startOffset < 0 || !isOffsetInSpans(startOffset, maskedTableSpans)) return true;
      // Inside a table cell, only collapse spaces inside the cell text itself;
      // never consume the `| ` / ` |` delimiter padding around an empty cell.
      return isOffsetInSpans(startOffset - 1, maskedTableSpans) && isOffsetInSpans(endOffset, maskedTableSpans);
    };
    const mentionKeyClaimedKeys = new Set<string>();
    const renderKeys = (raw: string, baseOffset = -1) => {
      const spans: string[] = [];
      let cursor = 0;
      for (const match of raw.matchAll(keys)) {
        const key = match[0];
        if (mentionKeyClaimedKeys.has(key)) {
          spans.push(raw.slice(cursor, match.index), key);
          cursor = match.index + key.length;
          continue;
        }
        const member = byKey.get(key);
        spans.push(raw.slice(cursor, match.index));
        cursor = match.index + key.length;
        if (member) {
          const name = member.name.trim();
          const rendered = baseOffset >= 0 ? formatMentionName(name, baseOffset + match.index) : name;
          spans.push(`@${rendered}`);
          onMentionName?.(member.name);
        }
        else if (
          raw[match.index - 1] === ' '
          && raw[cursor] === ' '
          && (baseOffset < 0 || canCollapseEmptyMentionSpace(baseOffset + match.index, baseOffset + cursor))
        ) cursor++;
      }
      return spans.join('') + raw.slice(cursor);
    };

    // Resolve <at ...> tags (Lark card markdown / rich text inline mentions)
    // Use negative lookahead to prevent swallowed nested tags across malformed inputs.
    const AT_TAG_RE = /<at\b([^>]*?)(?:\/>|>((?:(?!<at\b)[\s\S])*?)<\/at>)/gis;
    let result: string;
    if (AT_TAG_RE.test(source)) {
      AT_TAG_RE.lastIndex = 0;

      interface TagMatch {
        fullMatch: string;
        start: number;
        end: number;
        id: string;
        mentionKey: string;
        nameAttr: string;
        innerText: string;
        resolved?: string;
        mentionName?: string;
        fromSourceText?: boolean;
        boundNamelessSlot?: boolean;
      }

      const rawTagMatches: Array<{
        fullMatch: string;
        start: number;
        end: number;
        attrs: string;
        body: string | undefined;
        mentionKey: string;
      }> = [];

      let match: RegExpExecArray | null;
      while ((match = AT_TAG_RE.exec(source)) !== null) {
        const fullMatch = match[0];
        const start = match.index;
        const end = start + fullMatch.length;
        const attrs = match[1] || '';
        const body = match[2];
        const idAttrMatch = attrs.match(/\b(?:id|user_id)=["']?([^"'\s>]+)["']?/i);
        const isAllTag = idAttrMatch?.[1]?.toLowerCase() === 'all';
        const mentionKeyMatch = attrs.match(/\bmention_key=["']?([^"'\s>]+)["']?/i);
        const mentionKey = mentionKeyMatch ? mentionKeyMatch[1]! : '';
        if (!isAllTag && mentionKey && (byKey.has(mentionKey) || slotByKey.has(mentionKey))) {
          mentionKeyClaimedKeys.add(mentionKey);
        }
        rawTagMatches.push({ fullMatch, start, end, attrs, body, mentionKey });
      }

      // Only explicit keys not already owned by an explicit <at mention_key=...>
      // claim slots before cross-app tags fall back to remaining structured mentions.
      const consumedSourceKeys: Array<{ index: number; slotIndex: number }> = [];
      for (const keyMatch of source.matchAll(keys)) {
        const key = keyMatch[0];
        const index = keyMatch.index ?? 0;
        if (mentionKeyClaimedKeys.has(key)) continue;
        // Consume the entry rendering actually used (the first named entry) so
        // a duplicate key with a nameless first slot cannot leave the named
        // entry for positional fallback and render the mention twice. Fall back
        // to the raw slot for nameless-only keys.
        const consumedSlot = byKey.get(key) ?? slotByKey.get(key);
        if (consumedSlot) {
          consumed.add(consumedSlot);
          consumedSourceKeys.push({
            index,
            slotIndex: positionalSlots.indexOf(consumedSlot),
          });
        }
      }

      const tagMatches: TagMatch[] = rawTagMatches.map(({ fullMatch, start, end, attrs, body, mentionKey }) => {
        const idMatch = attrs.match(/\b(?:id|user_id)=["']?([^"'\s>]+)["']?/i);
        const id = idMatch ? renderKeys(idMatch[1]!) : '';

        const nameMatch = attrs.match(/\bname=["']([^"']+)["']?/i);
        const nameAttr = nameMatch ? renderKeys(nameMatch[1]!, start).trim() : '';

        const bodyOffset = body !== undefined ? start + fullMatch.indexOf('>') + 1 : start;
        const innerText = renderKeys(body ?? '', bodyOffset).trim();

        return { fullMatch, start, end, id, mentionKey, nameAttr, innerText };
      });

      // Pass 1: Exact matches & explicit naming
      // Matches by explicit mention_key, ID against mentionList, @all, known names / local bot registry, or explicit inner text / name attribute.
      let exactIdMatchCount = 0;

      for (const tag of tagMatches) {
        if (tag.id.toLowerCase() === 'all') {
          tag.resolved = '@所有人';
          continue;
        }

        let namelessBoundSlot: any;
        if (tag.mentionKey) {
          const keyed = byKey.get(tag.mentionKey);
          if (keyed) {
            consumed.add(keyed);
            const name = keyed.name.trim();
            tag.mentionName = name;
            tag.resolved = `@${formatMentionName(name, tag.start)}`;
            // A named mention_key keeps its rendering priority, but it is not
            // evidence that unkeyed tags share the same ID namespace in a
            // cross-app card. Only an exact ID match closes positional fallback.
            if (tag.id && positionalSlots.some(m => matchesMentionId(m, tag.id))) {
              exactIdMatchCount++;
            }
            continue;
          }
          const namelessKeyed = slotByKey.get(tag.mentionKey);
          if (namelessKeyed) {
            consumed.add(namelessKeyed);
            tag.boundNamelessSlot = true;
            namelessBoundSlot = namelessKeyed;
            // Even when the keyed slot is nameless, an exact ID match proves
            // same-app namespace so unmatched tags must not borrow remaining
            // slots; never fall through to bind a conflicting person's ID.
            if (tag.id && positionalSlots.some(m => matchesMentionId(m, tag.id))) {
              exactIdMatchCount++;
            }
          }
        }

        if (!tag.boundNamelessSlot && tag.id) {
          const exact = mentionList.find(m => matchesMentionId(m, tag.id));
          if (exact) {
            consumed.add(exact);
            const name = exact.name.trim();
            tag.mentionName = name;
            tag.resolved = `@${formatMentionName(name, tag.start)}`;
            exactIdMatchCount++;
            continue;
          }
        }

        if (tag.innerText && !/<at\b/i.test(tag.innerText)) {
          tag.mentionName = tag.innerText;
          tag.resolved = `@${tag.innerText}`;
          tag.fromSourceText = true;
          continue;
        }

        if (tag.nameAttr) {
          tag.mentionName = tag.nameAttr;
          tag.resolved = `@${tag.nameAttr}`;
          tag.fromSourceText = true;
          continue;
        }

        if (tag.id && (!namelessBoundSlot || matchesMentionId(namelessBoundSlot, tag.id))) {
          const knownName = (options?.enableLocalFill !== false ? options?.mentionNames?.get(tag.id)?.trim() : undefined)
            || lookupBotDisplayName(tag.id, options?.larkAppId);
          if (knownName) {
            tag.mentionName = knownName;
            tag.resolved = `@${formatMentionName(knownName, tag.start)}`;
            continue;
          }
        }
      }

      // Pass 2: Positional fallback for remaining unresolved tags
      // ONLY in cross-app forwarding scenarios where no tag had an exact ID
      // match. A mention_key match alone does not prove the ID namespace.
      // When an exact ID match exists, the message and mentions share the same
      // ID namespace, so any unmatched tag ID must not steal an unclaimed
      // mention. Nameless keyed slots only reserve position and do not provide
      // that evidence.
      if (exactIdMatchCount === 0) {
        // Propagate resolved names across duplicate tag IDs if any sibling resolved
        for (const tag of tagMatches) {
          if (tag.resolved === undefined && !tag.boundNamelessSlot && tag.id) {
            const sibling = tagMatches.find(t => t !== tag && t.id === tag.id && t.resolved !== undefined);
            if (sibling) {
              if (sibling.fromSourceText) {
                tag.resolved = sibling.resolved;
                tag.mentionName = sibling.mentionName;
                tag.fromSourceText = true;
              } else if (sibling.mentionName) {
                tag.mentionName = sibling.mentionName;
                tag.resolved = `@${formatMentionName(sibling.mentionName, tag.start)}`;
              } else {
                tag.resolved = sibling.resolved;
              }
            }
          }
        }

        const remainingTags = tagMatches.filter(t => t.resolved === undefined && !t.boundNamelessSlot);
        const remainingSlots = positionalSlots.filter(m => !consumed.has(m));

        // In cross-app scenarios, Lark delivers mentions in the same document order as the tags.
        // If tag count and slot count are aligned (or 1 remaining tag), pair by slot position
        // without skipping nameless slots so an unknown mention never steals the next person's name.
        if (remainingTags.length > 0 && remainingSlots.length > 0) {
          if (remainingTags.length === remainingSlots.length) {
            for (let i = 0; i < remainingTags.length; i++) {
              const tag = remainingTags[i]!;
              const m = remainingSlots[i];
              consumed.add(m);
              if (typeof m?.name === 'string' && m.name.trim()) {
                const name = m.name.trim();
                tag.mentionName = name;
                tag.resolved = `@${formatMentionName(name, tag.start)}`;
              }
            }
          } else if (remainingTags.length === 1 && remainingSlots.length >= 1) {
            const tag = remainingTags[0]!;
            const m = remainingSlots[0];
            consumed.add(m);
            if (typeof m?.name === 'string' && m.name.trim()) {
              const name = m.name.trim();
              tag.mentionName = name;
              tag.resolved = `@${formatMentionName(name, tag.start)}`;
            }
          } else if (remainingTags.length > remainingSlots.length && remainingSlots.length === 1) {
            // More unresolved tags than remaining slots: only bind a lone
            // remaining named slot to the first unresolved tag when a top-level
            // literal placeholder earlier in the source already anchored
            // document order by consuming a preceding slot. Never skip a
            // leading nameless slot or guess without positional evidence.
            const firstTag = remainingTags[0]!;
            const m = remainingSlots[0]!;
            const slotIndex = positionalSlots.indexOf(m);
            const hasPrecedingAnchor = consumedSourceKeys.some(
              c =>
                c.index < firstTag.start
                && c.slotIndex >= 0
                && c.slotIndex < slotIndex
                && !tagMatches.some(t => c.index >= t.start && c.index < t.end),
            );
            if (hasPrecedingAnchor && typeof m?.name === 'string' && m.name.trim()) {
              consumed.add(m);
              const name = m.name.trim();
              firstTag.mentionName = name;
              firstTag.resolved = `@${formatMentionName(name, firstTag.start)}`;
            }
          }
        }
      }

      // Render original text spans once. Display names inserted by either kind
      // of mention must not be interpreted as keys or markup in a later pass.
      const chunks: string[] = [];
      let cursor = 0;
      const renderText = (raw: string, baseOffset: number) => {
        if (mentions === undefined || !/<\/at>/i.test(raw)) return renderKeys(raw, baseOffset);
        const pieces: string[] = [];
        let segStart = 0;
        for (const closeMatch of raw.matchAll(/<\/at>/gi)) {
          const closeIndex = closeMatch.index ?? 0;
          if (closeIndex > segStart) {
            pieces.push(renderKeys(raw.slice(segStart, closeIndex), baseOffset + segStart));
          }
          segStart = closeIndex + closeMatch[0].length;
        }
        if (segStart < raw.length) {
          pieces.push(renderKeys(raw.slice(segStart), baseOffset + segStart));
        }
        return pieces.join('');
      };
      for (const tag of tagMatches) {
        chunks.push(renderText(source.slice(cursor, tag.start), cursor));
        const replacement = tag.resolved ?? (mentions === undefined ? renderKeys(tag.fullMatch, tag.start) : '');
        if (tag.resolved?.startsWith('@')) {
          const renderedName = (tag.mentionName ?? tag.resolved.slice(1)).trim();
          if (renderedName) onMentionName?.(renderedName);
        }
        chunks.push(replacement);
        cursor = tag.end;
        if (
          !replacement
          && source[tag.start - 1] === ' '
          && source[cursor] === ' '
          && canCollapseEmptyMentionSpace(tag.start, cursor)
        ) cursor++;
      }
      chunks.push(renderText(source.slice(cursor), cursor));
      result = chunks.join('');
    } else {
      result = renderKeys(source, 0);
    }

    return result.trim();
  }, cardLayout);
}

function normalizeFenceLanguage(lang: unknown): string {
  return typeof lang === 'string' ? lang.trim().replace(/\s+/g, '_') : '';
}

function renderPostCodeBlock(node: any): string {
  const raw = typeof node.text === 'string'
    ? node.text
    : typeof node.content === 'string'
      ? node.content
      : typeof node.code === 'string'
        ? node.code
        : '';
  const code = raw.replace(/\n+$/, '');
  const lang = normalizeFenceLanguage(node.language ?? node.lang);
  const longestFence = Math.max(2, ...[...code.matchAll(/`+/g)].map(m => m[0].length));
  const fence = '`'.repeat(longestFence + 1);
  return `${fence}${lang}\n${code}\n${fence}`;
}

function resolvePostTextMentionKeys(
  raw: string,
  byKey: ReadonlyMap<string, string>,
  declaredNumericKeys: readonly string[],
  onMentionName?: (name: string) => void,
): string {
  if (!raw) return raw;
  const pattern = buildMentionKeyRegex([...byKey.keys(), ...declaredNumericKeys]);
  return withProtectedSpansMasked(raw, [...byKey.values()], (source) => {
    const spans: string[] = [];
    let cursor = 0;
    for (const match of source.matchAll(pattern)) {
      const key = match[0];
      const name = byKey.get(key);
      spans.push(source.slice(cursor, match.index));
      cursor = match.index + key.length;
      if (name) {
        spans.push(`@${name}`);
        onMentionName?.(name);
      } else if (source[match.index - 1] === ' ' && source[cursor] === ' ') {
        // Match resolveMentions' unmatched-key space collapse.
        cursor++;
      }
    }
    return spans.join('') + source.slice(cursor);
  });
}

function renderPostNode(
  node: any,
  numberer?: ImgNumberer,
  onMentionName?: (name: string) => void,
  postMentions?: {
    enriched: readonly any[];
    byKey: ReadonlyMap<string, string>;
    declaredNumericKeys: readonly string[];
    options?: MentionNameResolutionOptions;
  },
): string {
  if (node.tag === 'text') {
    const raw = node.text ?? '';
    const isCodeStyled = Array.isArray(node.style) && node.style.includes('code');
    return !isCodeStyled && postMentions
      ? resolvePostTextMentionKeys(raw, postMentions.byKey, postMentions.declaredNumericKeys, onMentionName)
      : raw;
  }
  if (node.tag === 'a') {
    // Titled links keep their destination only in href. Preserve it just as
    // card anchors do, without duplicating links whose label is already a URL.
    const text = node.text ?? '';
    return text && node.href && text !== node.href
      ? `${text}(${node.href})`
      : (text || node.href || '');
  }
  if (node.tag === 'at') {
    if (!postMentions) {
      // Live event path: exact legacy rendering (no local name backfill).
      if (typeof node.user_name === 'string' && node.user_name.trim()) onMentionName?.(node.user_name);
      return `@${node.user_name ?? 'unknown'}`;
    }
    const inlineName = typeof node.user_name === 'string' ? node.user_name.trim() : '';
    if (inlineName) {
      onMentionName?.(inlineName);
      return `@${inlineName}`;
    }
    const userId = typeof node.user_id === 'string' ? node.user_id.trim() : '';
    if (userId.toLowerCase() === 'all') return '@所有人';
    if (userId && postMentions) {
      const fromKey = postMentions.byKey.get(userId);
      if (fromKey) {
        onMentionName?.(fromKey);
        return `@${fromKey}`;
      }
      const exact = postMentions.enriched.find(
        m => typeof m?.name === 'string' && m.name.trim() && matchesMentionId(m, userId),
      );
      if (exact) {
        const name = exact.name.trim();
        onMentionName?.(name);
        return `@${name}`;
      }
      const known = postMentions.options?.mentionNames?.get(userId)?.trim()
        || lookupBotDisplayName(userId, postMentions.options?.larkAppId);
      if (known) {
        onMentionName?.(known);
        return `@${known}`;
      }
    }
    return '@unknown';
  }
  if (node.tag === 'code_block') return `\n${renderPostCodeBlock(node)}\n`;
  if (node.tag === 'media') {
    const resource = mediaResource(node);
    return resource ? resourcePlaceholder(resource, numberer) : '[视频]';
  }
  if (node.tag === 'img') {
    const key = node.image_key;
    if (key && numberer) return `[图片 ${numberer.assign(`image:${key}`).num}]`;
    return '[图片]';
  }
  if (node.tag === 'file') {
    const resource = fileResource(node);
    if (resource) return resourcePlaceholder(resource, numberer, !!node.file_name);
    return node.file_name ? `[文件: ${node.file_name}]` : '[文件]';
  }
  return '';
}

function joinPostNodeText(nodes: any[], render: (node: any) => string): string {
  const rendered = nodes.map(node => (node?.tag === 'code_block'
    ? { code: renderPostCodeBlock(node) }
    : { text: render(node) }));
  // Collapse extra blank lines in prose only: a code block keeps the blank
  // lines the sender typed. A fenced block starts and ends with backticks, so
  // no newline run spans one.
  let out = '';
  let prose = '';
  for (const part of rendered) {
    if (!('code' in part)) {
      prose += part.text;
      continue;
    }
    out += `${prose}\n`.replace(/\n{3,}/g, '\n\n') + part.code;
    prose = '\n';
  }
  return (out + prose.replace(/\n{3,}/g, '\n\n')).trim();
}

/** Placeholder for inbound voice messages. The daemon's audio-transcribe hook
 *  replaces it with the ASR transcript (prefixed) before the turn is
 *  dispatched; paths the hook doesn't cover still get this safe placeholder
 *  instead of the raw {"file_key":...} JSON. */
export const AUDIO_PLACEHOLDER = '[语音]';

/** Authored text only: file names, media placeholders and forwarded content are
 * resource metadata, not statements by the sender. Ordinary rendering is unchanged. */
export function extractAuthoredMessageText(msgType: string, rawContent: string, mentions?: RawEventData['message']['mentions']): string {
  if (msgType === 'text') return extractTextContent(msgType, rawContent, mentions ?? []);
  if (msgType !== 'post') return '';
  const { title, content } = resolvePostBody(JSON.parse(rawContent));
  const body = content.map(paragraph => {
    const nodes = Array.isArray(paragraph) ? paragraph : [paragraph];
    return joinPostNodeText(nodes.filter(node => !['img', 'image', 'file', 'media', 'audio'].includes(node?.tag)),
      renderPostNode);
  }).filter(Boolean).join('\n');
  return title ? `${title}\n${body}` : body;
}

function extractTextContent(
  msgType: string,
  rawContent: string,
  mentions?: RawEventData['message']['mentions'],
  numberer?: ImgNumberer,
  onMentionName?: (name: string) => void,
  mentionOptions?: MentionNameResolutionOptions,
): string {
  try {
    if (msgType === 'text') {
      const parsed = JSON.parse(rawContent);
      const text = typeof parsed.text === 'string'
        ? unwrapParagraphWrappedText(parsed.text)
        : rawContent;
      return resolveMentions(text, mentions, onMentionName, mentionOptions);
    }
    if (msgType === 'post') {
      const parsed = JSON.parse(rawContent);
      const { title, content } = resolvePostBody(parsed);
      const fillEnabled = mentionOptions?.enableLocalFill !== false;
      // Live event rendering keeps the legacy post output (raw text nodes and
      // `user_name ?? 'unknown'` at nodes); local backfill is history-only.
      const enriched = fillEnabled
        ? (fillMissingMentionNames(mentions, mentionOptions) ?? [])
        : (mentions ?? []);
      const byKey = new Map<string, string>();
      for (const m of enriched) {
        if (fillEnabled && typeof m?.key === 'string' && m.key.startsWith('@') && typeof m?.name === 'string' && m.name.trim() && !byKey.has(m.key)) {
          byKey.set(m.key, m.name.trim());
        }
      }
      const postMentions = fillEnabled && (mentions !== undefined || mentionOptions !== undefined)
        ? {
          enriched,
          byKey,
          declaredNumericKeys: collectNumericPrefixedMentionKeys(enriched),
          options: mentionOptions,
        }
        : undefined;
      const body = content
        .map((paragraph: any[]) => {
          const nodes = Array.isArray(paragraph) ? paragraph : [paragraph];
          return joinPostNodeText(nodes, node => renderPostNode(node, numberer, onMentionName, postMentions));
        })
        .filter(Boolean)
        .join('\n');
      return title ? `${title}\n${body}` : body;
    }
    if (msgType === 'image') {
      try {
        const p = JSON.parse(rawContent);
        if (p.image_key && numberer) return `[图片 ${numberer.assign(`image:${p.image_key}`).num}]`;
      } catch { /* fall through */ }
      return '[图片]';
    }
    if (msgType === 'file' || msgType === 'media') {
      try {
        const p = JSON.parse(rawContent);
        const resource = msgType === 'media' ? mediaResource(p) : fileResource(p);
        if (resource) return resourcePlaceholder(resource, numberer, msgType === 'file' && !!p.file_name);
        return msgType === 'media' ? '[视频]' : `[文件: ${p.file_name ?? 'unknown'}]`;
      } catch {
        return msgType === 'media' ? '[视频]' : '[文件]';
      }
    }
    if (msgType === 'audio') {
      // 语音消息的转写在 daemon 的 audio-transcribe hook 里完成（下载 opus →
      // ASR → 带前缀文本）；这里只给占位符，避免原始 JSON 注入 CLI。
      return AUDIO_PLACEHOLDER;
    }
    if (msgType === 'interactive') {
      return extractCardContent(rawContent, numberer, mentions, onMentionName, mentionOptions);
    }
    if (msgType === 'merge_forward') {
      return '[合并转发消息]';
    }
    if (msgType === 'share_chat') {
      return formatShareChatContent(rawContent);
    }
    return resolveMentions(rawContent, mentions, onMentionName, mentionOptions);
  } catch {
    return resolveMentions(rawContent, mentions, onMentionName, mentionOptions);
  }
}

/**
 * Extract the download key from an inbound audio message's raw content
 * (`{"file_key":"...","duration":<ms>}`). Returns null when the content isn't
 * valid JSON or carries no usable file_key — callers should treat that as a
 * permanent failure (reply, don't retry). `duration` is optional and surfaced
 * as durationMs for callers that want to log/skip overlong clips.
 */
export function extractAudioMeta(rawContent: string): { fileKey: string; durationMs?: number } | null {
  try {
    const parsed = JSON.parse(rawContent);
    if (!parsed || typeof parsed.file_key !== 'string' || !parsed.file_key) return null;
    return {
      fileKey: parsed.file_key,
      ...(typeof parsed.duration === 'number' ? { durationMs: parsed.duration } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * botmux-generated reply-card footer signature. New cards carry both an
 * invisible text marker and an exact element id. Older signed cards used a
 * versioned link, which remains recognized for compatibility. The canonical
 * repository URL is NOT a signature: it is valid body content. For pre-signature cards we
 * recognize only the exact old default-brand + recipient chrome shape; a
 * default-brand-only old card is intentionally preserved because it is
 * indistinguishable from an ordinary repository link.
 */
const LEGACY_DEFAULT_FOOTER_URL = 'https://github.com/deepcoldy/botmux';
const FOOTER_MARKER_HASHES = new Set(['#reply-card-footer', '#reply-card-footer-v1']);

function isBotmuxFooterMarkerUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:'
      && url.hostname === 'github.com'
      && url.port === ''
      && url.username === ''
      && url.password === ''
      && url.search === ''
      && decodeURIComponent(url.pathname) === '/deepcoldy/botmux'
      && FOOTER_MARKER_HASHES.has(url.hash);
  } catch {
    return false;
  }
}

function isBotmuxFooterMarkerText(value: unknown): boolean {
  return value === '·' || value === '\u200B';
}

function isBotmuxFooterMarkerAnchor(href: unknown, text: unknown): boolean {
  return isBotmuxFooterMarkerText(text) && isBotmuxFooterMarkerUrl(href);
}

function greyFontInner(line: string): string | null {
  const font = /^\s*<font\b([^>]*)>([\s\S]*?)<\/font>\s*$/i.exec(line);
  if (!font || !/\bcolor\s*=\s*(?:"grey"|'grey'|grey)(?:\s|$)/i.test(font[1])) return null;
  return font[2];
}

function hasExactMarkerMarkdown(value: string): boolean {
  // Match only the protocol's reserved anchor texts. A generic Markdown-link
  // regex can start at an unmatched `[` inside a custom brand and swallow the
  // later marker before it gets a chance to match.
  for (const match of value.matchAll(/\[(·|\u200B)\]\(([^)\s]+)\)/gu)) {
    if (isBotmuxFooterMarkerAnchor(match[2], match[1])) return true;
  }
  return false;
}

function hasCurrentFooterMarker(value: unknown): value is string {
  return typeof value === 'string' && value.includes(REPLY_CARD_FOOTER_MARKER);
}

/** Lark may split either the four-character footer signature or a trailing
 * 12–17 character purpose carrier across adjacent inline text nodes (including
 * chunks of >= 4 U+2063). Always join pure text runs first to test for a
 * trailing purpose carrier: coalesce that split carrier into one text node
 * when it is the sole signature evidence. If an independent genuine footer
 * signature already exists, drop only the redundant trailing carrier so the
 * combined run is not misread as ambiguous multi-marker content. Genuine split
 * footer signatures outside the carrier keep their existing coalescing path. */
function coalesceSplitFormatAFooterMarkers(paragraph: any[]): any[] {
  const out: any[] = [];
  for (let index = 0; index < paragraph.length;) {
    const node = paragraph[index];
    if (node?.tag !== 'text' || typeof node.text !== 'string') {
      out.push(node);
      index++;
      continue;
    }
    let end = index + 1;
    while (end < paragraph.length
      && paragraph[end]?.tag === 'text' && typeof paragraph[end].text === 'string') end++;
    const run = paragraph.slice(index, end);
    const text = run.map(item => item.text).join('');
    const withoutPurpose = stripTrailingGroupContextCardPurposeMarker(text);
    const hasTrailingPurpose = withoutPurpose !== text;
    if (hasTrailingPurpose) {
      // Apply to single-node runs too: an un-split carrier is one node and its
      // embedded 4-char runs would otherwise inflate markerCount past the
      // multi-marker fail-open threshold even when an independent signature is
      // present in an earlier node/run.
      const hasIndependentFooterMarker = hasCurrentFooterMarker(withoutPurpose)
        || out.some(node => hasCurrentFooterMarker(node?.text));
      if (hasIndependentFooterMarker) {
        if (withoutPurpose) out.push({ ...run[0], text: withoutPurpose });
      } else {
        out.push({ ...run[0], text });
      }
    } else if (run.length > 1
      && !run.some(item => hasCurrentFooterMarker(item.text))
      && hasCurrentFooterMarker(withoutPurpose)) {
      out.push({ ...run[0], text });
    } else {
      out.push(...run);
    }
    index = end;
  }
  return out;
}

/** Recognize a Format A last paragraph whose sole signature evidence is a
 * trailing non-media purpose carrier (12–14× U+2063) stamped by
 * `markGroupContextCardPurpose` onto a reply-card footer, distinguishing known
 * botmux footer chrome (default brand, recipient-only, single-part telemetry,
 * or carrier-only fallback) from ordinary body prose on footerless cards. */
function isTrailingPurposeCarrierFooterParagraph(paragraph: unknown[]): boolean {
  let lastTextIndex = -1;
  for (let i = paragraph.length - 1; i >= 0; i--) {
    const node = paragraph[i] as any;
    if (node?.tag === 'button' && isWorkflowSidebarEntryButton(node)) continue;
    if (node?.tag === 'text' && typeof node.text === 'string') {
      if (node.text.length === 0) continue;
      lastTextIndex = i;
    }
    break;
  }
  if (lastTextIndex < 0) return false;
  const lastText = (paragraph[lastTextIndex] as any).text as string;
  const strippedLastText = stripTrailingGroupContextCardPurposeMarker(lastText);
  if (strippedLastText === lastText || hasTrailingGroupContextMediaPurposeMarker(lastText)) {
    return false;
  }
  const withoutTrailingCarrier = paragraph.map((node, i) => (
    i === lastTextIndex ? { ...(node as Record<string, unknown>), text: strippedLastText } : node
  ));
  // Preserve multi-marker fail-open: if an earlier genuine 4-char signature
  // remains alongside the trailing carrier, let the standard marker path handle it.
  if (withoutTrailingCarrier.some((node: any) => node?.tag === 'text' && hasCurrentFooterMarker(node.text))) {
    return false;
  }
  const nodes = withoutTrailingCarrier.filter(isMeaningfulFormatANode) as any[];
  // Pure carrier-only fallback footer (<font color='grey'>\u2063×12..14</font>).
  if (nodes.length === 0) return true;

  // Session / timing / recipient footers, judged by the producer's own segment
  // rules. Mentions may arrive as tags inside one text node or as at nodes.
  const line = nodes.map(node => node.tag === 'at' ? ' <at id=_></at>' : typeof node.text === 'string' ? node.text : '').join('');
  if (nodes[0].tag === 'text' && startsWithReplyFooterSessionName(line)) return true;
  if (nodes.every(node => node.tag === 'text' || node.tag === 'at') && isUnsignedReplyFooterLine(line)) return true;

  // Single-text shapes (including B→A simplified Markdown flattening).
  if (nodes.length === 1 && nodes[0]?.tag === 'text' && typeof nodes[0].text === 'string') {
    const text = nodes[0].text.trim();
    if (/^(?:(?:✨\s*)?Powered by\s+)?\[botmux\]\(https:\/\/github\.com\/deepcoldy\/botmux\)(?:\s*·\s*\[[^\]]+\]\(https?:\/\/[^)\s]+\))?$/i.test(text)) {
      return true;
    }
    if (isLabeledReplyFooterRecipients(text)) {
      return true;
    }
    if (/^(?:(?:耗时|执行|等待|Elapsed|Waiting|Duration)[:：\s]\S.+|(?:上下文|Context)\s+\S.+|↑\d.+)$/i.test(text)) {
      return true;
    }
    return false;
  }

  // Structured Format A default brand footer: optional `✨ Powered by ` +
  // `[botmux](LEGACY_DEFAULT_FOOTER_URL)` + optional ` · [Console](url)`.
  let cursor = 0;
  if (nodes[cursor]?.tag === 'text' && typeof nodes[cursor].text === 'string'
    && /^(?:✨\s*)?Powered by\s*$/i.test(nodes[cursor].text.trim())) {
    cursor++;
  }
  const brandNode = nodes[cursor];
  if (
    brandNode?.tag === 'a'
    && brandNode.href === LEGACY_DEFAULT_FOOTER_URL
    && typeof brandNode.text === 'string'
    && brandNode.text.trim().toLowerCase() === 'botmux'
  ) {
    cursor++;
    if (cursor === nodes.length) return true;
    if (
      cursor + 2 === nodes.length
      && nodes[cursor]?.tag === 'text'
      && typeof nodes[cursor].text === 'string'
      && /^\s*·\s*$/.test(nodes[cursor].text)
      && nodes[cursor + 1]?.tag === 'a'
      && typeof nodes[cursor + 1].href === 'string'
      && /^https?:\/\//i.test(nodes[cursor + 1].href)
    ) {
      return true;
    }
  }

  // Structured Format A recipient-only footer (`发送给：` / `Sent to:` + `<at>` nodes).
  let label = '';
  let sawAt = false;
  let allRecipientNodes = true;
  for (const node of nodes) {
    if (node?.tag === 'at') {
      sawAt = true;
      continue;
    }
    if (node?.tag !== 'text' || typeof node.text !== 'string') {
      allRecipientNodes = false;
      break;
    }
    if (sawAt && node.text.trim() !== '') {
      allRecipientNodes = false;
      break;
    }
    label += node.text;
  }
  return allRecipientNodes && sawAt && /^\s*(?:发送给：|Sent to:)\s*$/i.test(label);
}

/** Legacy stampers could replace the signature in the middle of a branded
 * recipient footer. Recognize that carrier after joining split text runs only
 * when the paragraph carries exact recipient structure (a recipient label plus
 * at nodes). A bare trailing separator (`prefix ·`) is not sufficient: ordinary
 * body prose and list items can end with `·`, and treating that as a footer
 * drops the whole paragraph. Bare custom-brand separators therefore stay on
 * the body-priority path (the producer now stamps an independent signature). */
function isSeparatedPurposeCarrierFooterParagraph(paragraph: unknown[]): boolean {
  const joined: any[] = [];
  for (const raw of paragraph) {
    const node = raw as any;
    const previous = joined.at(-1);
    if (node?.tag === 'text' && typeof node.text === 'string'
      && previous?.tag === 'text' && typeof previous.text === 'string') {
      previous.text += node.text;
    } else {
      joined.push(node?.tag === 'text' ? { ...node } : node);
    }
  }
  let carrierCount = 0;
  const withoutCarrier = joined.map(node => {
    if (node?.tag !== 'text' || typeof node.text !== 'string') return node;
    const text = node.text.replace(/(?<!\u2063)\u2063{12,14}(?!\u2063)/g, () => {
      carrierCount++;
      return '';
    });
    return { ...node, text };
  });
  if (carrierCount !== 1 || withoutCarrier.some(node => hasCurrentFooterMarker(node?.text))) return false;
  if (isLegacyFormatAFooterParagraph(withoutCarrier)) return true;
  const nodes = withoutCarrier.filter(isMeaningfulFormatANode) as any[];
  if (nodes.length === 1 && nodes[0]?.tag === 'text' && typeof nodes[0].text === 'string') {
    const text = nodes[0].text.trim();
    // Require the recipient label plus mention markup: a bare `prefix ·`
    // ending is indistinguishable from ordinary body text.
    return /^.+\s*·\s*(?:发送给：|Sent to:)\s*(?:<at\s+id=(?:"[^"]+"|'[^']+'|[^\s>]+)\s*><\/at>\s*)+$/is.test(text);
  }
  let label = '';
  let sawAt = false;
  for (const node of nodes) {
    if (node?.tag === 'at') {
      sawAt = true;
      continue;
    }
    if (node?.tag !== 'text' || typeof node.text !== 'string' || (sawAt && node.text.trim() !== '')) return false;
    label += node.text;
  }
  return sawAt && /^.+\s*·\s*(?:发送给：|Sent to:)\s*$/is.test(label);
}

function isSignedFormatBFooterLine(line: string): boolean {
  const inner = greyFontInner(line);
  return inner !== null && (hasCurrentFooterMarker(inner) || hasExactMarkerMarkdown(inner));
}

/** The「工作流 ›」labels in every locale the entry is rendered in. */
const WORKFLOW_SIDEBAR_ENTRY_LABELS: ReadonlySet<string> = new Set(Object.values(WORKFLOW_SIDEBAR_ENTRY_LABEL));

/**
 * The workflow sidebar entry botmux puts at the right end of a task card's
 * signature row. The full card (Format B) keeps its element id; the
 * simplified rendering (Format A) may not, so there the label has to match
 * and any link it carries must be a workflow entry — a third-party button
 * that merely shares the label but points elsewhere is kept.
 */
function isWorkflowSidebarEntryButton(el: any): boolean {
  if (el?.element_id === WORKFLOW_SIDEBAR_ENTRY_ELEMENT_ID) return true;
  const label = typeof el?.text === 'string' ? el.text : nestedCardText(el?.text);
  if (typeof label !== 'string' || !WORKFLOW_SIDEBAR_ENTRY_LABELS.has(label.trim())) return false;
  const url = buttonOpenUrl(el);
  return url === undefined || isWorkflowSidebarEntryUrl(url);
}

/** Strict compatibility recognizer for Format A cards emitted before the
 * versioned marker existed. Recipient chrome is required; without it, the old
 * default-brand-only footer is indistinguishable from a real repository link. */
function isMeaningfulFormatANode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const value = node as any;
  if (value.tag === 'button' && isWorkflowSidebarEntryButton(value)) return false;
  if (value.tag === 'text') return typeof value.text === 'string' && value.text.trim().length > 0;
  return true;
}

function isLegacyFormatAFooterParagraph(paragraph: unknown[]): boolean {
  const nodes = paragraph.filter(isMeaningfulFormatANode) as any[];
  const first = nodes[0];
  if (
    first?.tag !== 'a'
    || first.href !== LEGACY_DEFAULT_FOOTER_URL
    || typeof first.text !== 'string'
    || first.text.trim().toLowerCase() !== 'botmux'
  ) {
    return false;
  }

  let label = '';
  let sawAt = false;
  for (const node of nodes.slice(1)) {
    if (node.tag === 'at') {
      sawAt = true;
      continue;
    }
    if (node.tag !== 'text' || typeof node.text !== 'string') return false;
    if (sawAt && node.text.trim() !== '') return false;
    label += node.text;
  }
  return sawAt && /^\s*·\s*(?:发送给：|Sent to:)\s*$/i.test(label);
}

/** A brand-empty Format A recipient paragraph can put the reserved marker AFTER
 * its structured at nodes. Accept only an exact recipient label, at nodes, and
 * one marker in the last meaningful paragraph; any prose or other node fails open. */
function isRecipientOnlySignedFormatAFooterParagraph(paragraph: unknown[]): boolean {
  const nodes = paragraph.filter(isMeaningfulFormatANode) as any[];
  let label = '';
  let sawAt = false;
  let markerCount = 0;
  for (const node of nodes) {
    if (node?.tag === 'at') {
      sawAt = true;
      continue;
    }
    if (node?.tag !== 'text' || typeof node.text !== 'string') return false;
    const parts = node.text.split(REPLY_CARD_FOOTER_MARKER);
    markerCount += parts.length - 1;
    label += parts.join('');
  }
  return sawAt && markerCount === 1 && /^\s*(?:发送给：|Sent to:)\s*$/i.test(label);
}

/** Strict compatibility recognizer for an old original-format footer line.
 * Grey styling plus exact default brand, locale label, and one or more native
 * mentions are all required; styling or the canonical URL alone proves
 * nothing. */
function isLegacyFormatBFooterLine(line: string): boolean {
  const inner = greyFontInner(line);
  if (inner === null) return false;
  return /^\s*\[botmux\]\(https:\/\/github\.com\/deepcoldy\/botmux\)\s*·\s*(?:发送给：|Sent to:)\s*(?:<at\s+id=(?:"[^"]+"|'[^']+'|[^\s>]+)\s*><\/at>\s*)+$/i
    .test(inner);
}

function isSignedReplyCardFooterElement(el: any): boolean {
  const elementText = el?.text?.content ?? el?.content;
  return el?.element_id === REPLY_CARD_FOOTER_ELEMENT_ID
    && el?.tag === 'markdown'
    && (el?.text_size === undefined || el?.text_size === 'notation' || el?.text_size === 'notation_small_v2')
    && typeof elementText === 'string'
    && (hasCurrentFooterMarker(elementText) || hasExactMarkerMarkdown(elementText));
}

const CARD_AT_TAG_RE = /<at\b[^>]*>/i;

function cardStringHasMention(value: string, mentionKeys: ReadonlySet<string>): boolean {
  // Any native <at> opening tag in card markdown is a mention shape. Match the
  // same tag grammar as resolveMentions: both `id=` and `user_id=` attributes
  // (quoted or bare) count, so a body mention in the user_id form fails open
  // instead of being classified as footer-only.
  if (CARD_AT_TAG_RE.test(value)) return true;
  // Structured mention keys arrive verbatim in message.mentions[].key. The
  // numeric Feishu keys keep their token boundary (@_user_1 must not match
  // inside @_user_10); every other key is matched literally (custom keys may
  // contain regex punctuation such as `@reviewer.+`).
  for (const match of value.matchAll(/@_user_\d+/g)) {
    if (mentionKeys.has(match[0])) return true;
  }
  for (const key of mentionKeys) {
    if (!/^@_user_\d+$/.test(key) && value.includes(key)) return true;
  }
  return false;
}

/**
 * Whether an interactive card's only mentions live in a signed botmux reply
 * footer. The receiver's open_id is deliberately NOT compared with ids inside
 * the card: Lark scopes open_id per app, so those namespaces differ.
 *
 * This is intentionally conservative. Parse failures, unsigned footer-shaped
 * content, and any native/placeholder mention outside the footer all fail open
 * so explicit bot-to-bot dispatch keeps its existing routing.
 */
export function isFooterOnlyBotCardMention(message: {
  message_type?: string;
  msg_type?: string;
  content?: string;
  body?: { content?: string };
  mentions?: Array<{ key?: string }>;
} | null | undefined): boolean {
  if ((message?.message_type ?? message?.msg_type) !== 'interactive') return false;
  const rawContent = message?.content ?? message?.body?.content;
  if (typeof rawContent !== 'string') return false;
  let card: any;
  try { card = JSON.parse(rawContent); } catch { return false; }
  const rootElements = Array.isArray(card?.body?.elements)
    ? card.body.elements
    : Array.isArray(card?.elements) ? card.elements : undefined;
  if (!rootElements) return false;

  const mentionKeys = new Set((message?.mentions ?? [])
    .map(mention => mention?.key)
    .filter((key): key is string => typeof key === 'string' && key.length > 0));
  let footerMention = false;
  let bodyMention = false;
  const noteString = (value: string, inFooter: boolean) => {
    if (!cardStringHasMention(value, mentionKeys)) return;
    if (inFooter) footerMention = true;
    else bodyMention = true;
  };
  const visit = (value: unknown, inFooter = false, legacyFooterAtTail = false): void => {
    if (typeof value === 'string') {
      if (inFooter) {
        noteString(value, true);
        return;
      }
      const lines = value.split(/\r\n?|\n/);
      let lastLine = lines.length - 1;
      while (lastLine >= 0 && !lines[lastLine]!.trim()) lastLine--;
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index]!;
        const signedFooter = isSignedFormatBFooterLine(line)
          || (legacyFooterAtTail && index === lastLine && isLegacyFormatBFooterLine(line));
        noteString(line, signedFooter);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        visit(value[index], inFooter, legacyFooterAtTail && index === value.length - 1);
      }
      return;
    }
    if (!value || typeof value !== 'object') return;
    const element = value as any;
    if (element.tag === 'at') {
      if (inFooter) footerMention = true;
      else bodyMention = true;
      return;
    }
    if (isSignedReplyCardFooterElement(element)) {
      // The signed footer element is wholly botmux footer chrome: the exact
      // element id plus the reserved marker and notation text size are the same
      // proof the prompt-strip path uses. The marker position varies with the
      // footer parts — brand+recipients puts it before the recipients, while a
      // brand-empty recipient-only footer renders `Sent to: <at…>` followed by
      // the marker. Splitting at the marker would count that trailing recipient
      // <at> as a body mention and bypass footer-only suppression (review R2 #4).
      const footerContent = element.text?.content ?? element.content;
      noteString(typeof footerContent === 'string' ? footerContent : '', true);
      for (const [key, child] of Object.entries(element)) {
        if (key !== 'content' && key !== 'text') visit(child, true);
      }
      return;
    }
    for (const [key, child] of Object.entries(element)) {
      visit(child, inFooter, legacyFooterAtTail && (key === 'content' || key === 'text'));
    }
  };

  const isApiFormat = rootElements.length > 0 && Array.isArray(rootElements[0]);
  if (isApiFormat) {
    let lastMeaningfulParagraphIndex = -1;
    for (let i = rootElements.length - 1; i >= 0; i--) {
      const candidate = rootElements[i];
      if (Array.isArray(candidate) && candidate.some(isMeaningfulFormatANode)) {
        lastMeaningfulParagraphIndex = i;
        break;
      }
    }
    for (let paragraphIndex = 0; paragraphIndex < rootElements.length; paragraphIndex++) {
      const rawParagraph = rootElements[paragraphIndex];
      if (!Array.isArray(rawParagraph)) {
        visit(rawParagraph);
        continue;
      }
      const paragraph = coalesceSplitFormatAFooterMarkers(rawParagraph);
      if (paragraphIndex === lastMeaningfulParagraphIndex
        && paragraphIndex > 0
        && (isTrailingPurposeCarrierFooterParagraph(paragraph)
          || isSeparatedPurposeCarrierFooterParagraph(paragraph))) {
        visit(paragraph, true);
        continue;
      }
      // Multiple reserved markers make the paragraph's signed span ambiguous.
      // Fail open for the WHOLE paragraph; otherwise the legacy scan below can
      // re-sign a trailing at even after the strict recognizer rejected it.
      const markerCount = paragraph.reduce((count, node) => count + (
        typeof node?.text === 'string' ? node.text.split(REPLY_CARD_FOOTER_MARKER).length - 1 : 0
      ), 0);
      if (markerCount > 1) {
        visit(paragraph);
        continue;
      }
      if (paragraphIndex === lastMeaningfulParagraphIndex
        && (isLegacyFormatAFooterParagraph(paragraph) || isRecipientOnlySignedFormatAFooterParagraph(paragraph))) {
        visit(paragraph, true);
        continue;
      }
      let inSignedFooter = false;
      for (const node of paragraph) {
        if (!inSignedFooter && node?.tag === 'text' && hasCurrentFooterMarker(node.text)) {
          const markerAt = node.text.indexOf(REPLY_CARD_FOOTER_MARKER);
          noteString(node.text.slice(0, markerAt), false);
          noteString(node.text.slice(markerAt + REPLY_CARD_FOOTER_MARKER.length), true);
          inSignedFooter = true;
          continue;
        }
        if (!inSignedFooter && node?.tag === 'a' && isBotmuxFooterMarkerAnchor(node.href, node.text)) {
          inSignedFooter = true;
          continue;
        }
        visit(node, inSignedFooter);
      }
    }
  } else {
    visit(rootElements, false, true);
  }
  return footerMention && !bodyMention;
}

function extractRenderedCardContent(rawContent: string): string | undefined {
  const match = rawContent.match(/^\s*<card(?:\s+title="([^"]*)")?\s*>([\s\S]*)<\/card>\s*$/);
  if (!match) return undefined;
  const title = match[1]?.trim();
  const body = match[2]
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => !isSignedFormatBFooterLine(line))
    .join('\n')
    .trim();
  return [
    title ? `[卡片: ${title}]` : '',
    body,
  ].filter(Boolean).join('\n') || '[卡片]';
}

/**
 * Extract human-readable text from an interactive card.
 *
 * Lark API returns card content in a **simplified format** (not the original card JSON):
 *   { title: "...", elements: [[{tag:"text",text:"..."}, ...], ...] }
 * This is similar to post message body.  We also handle the original card JSON
 * (header/config/elements with tag objects) for locally-cached cards.
 */
export function extractCardContent(
  rawContent: string,
  numberer?: ImgNumberer,
  mentions?: RawEventData['message']['mentions'],
  onMentionName?: (name: string) => void,
  mentionOptions?: MentionNameResolutionOptions,
): string {
  const rendered = extractRenderedCardContent(rawContent);
  if (rendered !== undefined) return resolveCardMentions(rendered, mentions, onMentionName, mentionOptions);

  try {
    let card = JSON.parse(rawContent);

    // Pre-resolved merged text injected by resolveMergedCardContent (the
    // A+B union for complex cards). Return it verbatim so the merge flows
    // through both parseEventMessage (live) and parseApiMessage (history).
    if (typeof card[RESOLVED_TEXT_KEY] === 'string') {
      const mergedText = card[RESOLVED_TEXT_KEY] as string;
      // A/B merging preserves this renderer-produced name metadata alongside
      // the text. Only names still visible in the selected merged text count.
      if (Array.isArray(card[RESOLVED_MENTION_NAMES_KEY])) {
        for (const value of card[RESOLVED_MENTION_NAMES_KEY]) {
          if (typeof value !== 'string' || !value.trim()) continue;
          const name = value.trim();
          if (hasRenderedMentionName(mergedText, name)) onMentionName?.(name);
        }
      }
      if (card[RESOLVED_MENTIONS_APPLIED_KEY] === true) return mergedText;
      return resolveCardMentions(mergedText, mentions, onMentionName, mentionOptions);
    }

    if (typeof card.user_dsl === 'string') {
      const unwrapped = unwrapUserDslContent(rawContent);
      if (unwrapped !== null) card = JSON.parse(unwrapped);
    }

    // Template-based card — no inline content to extract
    if (card.type === 'template') {
      return '[卡片 (模板)]';
    }

    const parts: CardPart[] = [];

    // --- Format A: Lark API simplified format ---
    // { title: "...", elements: [[{tag,text}, ...], ...] }
    // 只有 title 存在时才 push 标识行；没 title 的卡片（例如 markdown 自动转
    // 卡片的 outgoing 消息）让 elements 内容自己说话，避免在正文前堆一行
    // 多余的 `[卡片]`。整张卡片真的没内容时下方 `parts.join('\n') || '[卡片]'`
    // 会兜底返回占位。
    const header = resolveCardHeader(card);
    const title = nestedCardText(card.title) ?? nestedCardText(header?.title);
    if (title) parts.push(`[卡片: ${title}]`);
    for (const tagText of extractCardHeaderTagTexts(header)) {
      parts.push(`[标签: ${tagText}]`);
    }
    const linkUrl = cardLinkUrl(card.card_link);
    if (linkUrl) parts.push(`[卡片链接: ${linkUrl}]`);

    const rootElements = resolveCardRootElements(card);

    const imgLabel = (key: string) => numberer ? `[图片 ${numberer.assign(`image:${key}`).num}]` : '[图片]';

    if (rootElements) {
      const isApiFormat = rootElements.length > 0 && Array.isArray(rootElements[0]);

      if (isApiFormat) {
        // Format A: [[{tag:"text",text:"..."}, {tag:"img",...}, {tag:"button",...}], ...]
        let lastMeaningfulParagraphIndex = -1;
        for (let i = rootElements.length - 1; i >= 0; i--) {
          const candidate = rootElements[i];
          if (Array.isArray(candidate) && candidate.some(isMeaningfulFormatANode)) {
            lastMeaningfulParagraphIndex = i;
            break;
          }
        }
        for (let paragraphIndex = 0; paragraphIndex < rootElements.length; paragraphIndex++) {
          const rawParagraph = rootElements[paragraphIndex];
          if (!Array.isArray(rawParagraph)) continue;
          const paragraph = coalesceSplitFormatAFooterMarkers(rawParagraph);
          if (
            paragraphIndex === lastMeaningfulParagraphIndex
            && (
              isLegacyFormatAFooterParagraph(paragraph)
              || (paragraphIndex > 0 && (isTrailingPurposeCarrierFooterParagraph(paragraph)
                || isSeparatedPurposeCarrierFooterParagraph(paragraph)))
            )
          ) {
            continue;
          }
          const textNodes: string[] = [];
          const buttons: string[] = [];
          let inSignedFooter = false;
          for (const node of paragraph) {
            if (inSignedFooter) continue;
            if (node.tag === 'text') {
              const effectiveText = typeof node.text === 'string'
                ? stripTrailingGroupContextCardPurposeMarker(node.text)
                : node.text;
              if (hasCurrentFooterMarker(effectiveText)) {
                textNodes.push(effectiveText.slice(0, effectiveText.indexOf(REPLY_CARD_FOOTER_MARKER)));
                inSignedFooter = true;
                continue;
              }
              if (effectiveText) textNodes.push(effectiveText);
            }
            else if (node.tag === 'a') {
              if (isBotmuxFooterMarkerAnchor(node.href, node.text)) {
                inSignedFooter = true;
                continue;
              }
              // Keep compliant href targets while avoiding duplicate URLs
              // (including whitespace-padded labels and Argos split bare URLs)
              // and dropping blank/malformed/non-HTTP(S) targets without losing
              // visible anchor text.
              const formatted = formatInlineCardLink(node.text, node.href);
              if (formatted) textNodes.push(formatted);
            }
            else if (node.tag === 'at') {
              if (typeof node.user_name === 'string' && node.user_name.trim()) onMentionName?.(node.user_name);
              textNodes.push(`@${node.user_name ?? 'unknown'}`);
            }
            else if (node.tag === 'img' || node.tag === 'image') {
              const k = node.image_key ?? node.img_key;
              if (k) textNodes.push(imgLabel(k));
            }
            else if (node.tag === 'button') {
              // Same jump-URL policy as Format B: simple cards reach history
              // via the Format A list view WITHOUT a resolve pass, so dropping
              // the URL here would lose button links on that main path.
              if (isBotmuxCallbackButton(node)) continue;
              if (isWorkflowSidebarEntryButton(node)) continue;
              const btnText = typeof node.text === 'string' ? node.text : nestedCardText(node.text);
              const renderedBtn = formatCardButton(btnText, buttonOpenUrl(node));
              if (renderedBtn) buttons.push(renderedBtn);
            }
            else if (node.tag === 'input') {
              const ph = typeof node.placeholder === 'string' ? node.placeholder : nestedCardText(node.placeholder);
              if (ph) buttons.push(`[输入框: ${ph}]`);
            }
            else if (node.tag === 'select_static' || node.tag === 'multi_select_static' || node.tag === 'overflow') {
              // botmux's own callback controls (reply-card menu/model picker,
              // effort/config selects) are pure UI chrome — drop them.
              if (isBotmuxCallbackButton(node)) continue;
              const ph = typeof node.placeholder === 'string' ? node.placeholder : nestedCardText(node.placeholder);
              const opts = Array.isArray(node.options)
                ? node.options.map((o: any) => formatCardSelectOption(o, node.tag === 'overflow')).filter(Boolean)
                : [];
              const head = ph ? `[下拉: ${ph}` : '[下拉';
              buttons.push(opts.length ? `${head} | 选项: ${opts.join(' / ')}]` : `${head}]`);
            }
          }
          // Lark can split one trailing purpose carrier across several inline
          // text nodes. In that shape no individual node contains the four-char
          // footer signature, so the node-level checks above cannot see it.
          // Strip once more after joining; signed footers have already latched
          // `inSignedFooter` and never reach the ordinary body append below.
          const line = stripTrailingGroupContextCardPurposeMarker(textNodes.join('')).trim();
          if (line) {
            if (inSignedFooter) {
              const lastBreak = line.lastIndexOf('\n');
              if (lastBreak >= 0) {
                const beforeFooter = line.slice(0, lastBreak).trim();
                if (beforeFooter) parts.push(beforeFooter);
              }
              // No newline before the signed marker means the whole paragraph is
              // footer chrome (brand/usage/recipient). Keep nothing.
            } else {
              parts.push(line);
            }
          }
          if (buttons.length) parts.push(buttons.join(' '));
        }
      } else {
        for (const el of rootElements) {
          extractElementText(el, parts, imgLabel);
        }
      }
    }

    // Drop the botmux footer chrome so a receiving bot's prompt isn't polluted
    // by the grey `botmux` badge / `发送给：@owner` line. Line-level (not
    // part-level) so a footer never takes adjacent real content with it.
    // Stable legacy markers may occur inside a multiline element, so remove
    // only their exact line. Marker-less footer-shaped text is deliberately
    // preserved: an arbitrary custom brand is indistinguishable from user data.
    let visibleParts: CardPart[] = [];
    for (const part of parts) {
      if (typeof part !== 'string') {
        visibleParts.push(part);
        continue;
      }
      const stripped = part
        .split('\n')
        .filter(line => !isSignedFormatBFooterLine(line))
        .join('\n');
      if (stripped.trim()) visibleParts.push(stripped);
    }
    // Marker-less legacy compatibility is intentionally tail-only. Old
    // botmux footers were always last; applying this heuristic in the middle
    // of a foreign card would turn a footer-shaped body note into data loss.
    if (visibleParts.length > 0) {
      const lastIndex = visibleParts.length - 1;
      const tail = visibleParts[lastIndex];
      if (typeof tail === 'string') {
        const lines = tail.split('\n');
        let lastLine = lines.length - 1;
        while (lastLine >= 0 && !lines[lastLine]!.trim()) lastLine--;
        if (lastLine >= 0 && isLegacyFormatBFooterLine(lines[lastLine]!)) {
          lines.splice(lastLine, 1);
          const updated = lines.join('\n');
          if (updated.trim()) visibleParts[lastIndex] = updated;
          else visibleParts.pop();
        }
      }
    }
    const { text: cleaned, cardLayout } = assembleCardParts(visibleParts);
    return resolveCardMentions(cleaned || '[卡片]', mentions, onMentionName, mentionOptions, cardLayout);
  } catch {
    return '[卡片]';
  }
}

// ─── Complete card resolution: union of both Lark representations ──────────

/** Sentinel key carrying pre-merged card text through extractCardContent. */
const RESOLVED_TEXT_KEY = '__botmux_card_text__';
/** Renderer-produced names surviving beside the merged card text. */
const RESOLVED_MENTION_NAMES_KEY = '__botmux_card_mention_names__';
/** Marks that event mentions were already applied once during card merging so
 *  parseEventMessage does not re-run mention substitution on display names. */
const RESOLVED_MENTIONS_APPLIED_KEY = '__botmux_card_mentions_applied__';

export function hasResolvedCardText(content: unknown): boolean {
  if (typeof content !== 'string' || !content.includes(RESOLVED_TEXT_KEY)) return false;
  try {
    const parsed = JSON.parse(content);
    return typeof parsed?.[RESOLVED_TEXT_KEY] === 'string';
  } catch {
    return false;
  }
}

/**
 * Marker for sub-cards Lark renders only client-side (collapsible panels,
 * lazy "展开" sections). Neither `im.message.get` representation returns their
 * body — Format A shows the upgrade fallback, Format B omits them — so we
 * surface an honest placeholder instead of a misleading blank or raw fallback.
 */
export const CARD_EMBEDDED_PLACEHOLDER = '[卡片内嵌组件，需在飞书客户端展开查看]';

/**
 * True when the text carries **no information beyond "an attachment was sent"**
 * — i.e. it is nothing but bare placeholders emitted by the renderers above.
 *
 * Only the *bare* forms count as zero-information. A placeholder that carries
 * real text — `[文件 1: 季度汇报.pdf]`, `[图片 2: 报警前30分钟同比]` (see
 * {@link withImgAlt}), `[卡片: 发布单 #123]`, `[标签: P0]`, `[输入框: 收件人]`,
 * or a button's own `[确认发布]` — is deliberately NOT stripped: that text is
 * the whole point, and for an attachment-only message it is the only thing
 * worth naming the chat after.
 *
 * Used as the AI-title gate for session groups: feeding `[图片 1]` to the
 * titler yields a confident-but-content-free name ("图片内容分析请求") and,
 * because a successful rename sets `titled` (see `markSessionGroupTitled`),
 * permanently closes both the birth and the heal gate. Skipping instead leaves
 * the group on its placeholder name until the user's next real message — ugly
 * for a moment, but self-healing rather than wrong forever.
 *
 * ⚠️ Coupled to the placeholder literals rendered in this file (`renderPostNode`,
 * `extractTextContent`, `extractCardContent` and {@link CARD_EMBEDDED_PLACEHOLDER}).
 * Adding a new zero-information placeholder means adding it here too.
 */
export function isPlaceholderOnlyText(text: string): boolean {
  if (!text.trim()) return false;
  const stripped = text
    // Media placeholders carry no authored text, including numbered videos.
    .replace(/\[(?:图片|文件|视频|语音|卡片)(?:\s+\d+)?\]/g, '')
    .replace(/\[卡片 \(模板\)\]/g, '')
    .replace(/\[合并转发消息\]/g, '')
    .replace(/\[分享群名片(?:\s*\(chat_id:[^)]*\))?\]/g, '')
    .replaceAll(CARD_EMBEDDED_PLACEHOLDER, '')
    .trim();
  return stripped === '';
}

/** Strip inline markup (font/text_tag tags, bold markers) but keep text,
 *  brackets and links so labels and values stay readable. */
function stripInlineMarkup(s: string): string {
  return s.replace(/<\/?[a-z_]+[^>]*>/gi, '').replace(/\*\*/g, '');
}

/** Normalize for content-presence checks: drop whitespace, punctuation, inline
 *  markup and link URLs so the same content rendered by the two API formats
 *  compares equal regardless of cosmetic differences. */
function normalizeForDedup(s: string): string {
  return stripInlineMarkup(s)
    .replace(/\((https?:[^)]+)\)/g, '')         // (https://…) link targets
    .replace(/\s+/g, '')
    .replace(/[，,：:。.\[\]()（）|/、]/g, '');
}

/** Extract the URL from a renderer-emitted card-link metadata line. The line
 *  shape is deliberately narrow so arbitrary A body links are never mistaken
 *  for card_link metadata. */
function cardLinkFromLine(line: string): string | undefined {
  return line.trim().match(/^\[卡片链接: (\S+)\]$/)?.[1];
}

/** Find the value Format A rendered for a `label:` field — the text after the
 *  first occurrence of the label up to the line end. Returns '' if not found. */
function findLabelValue(strippedA: string, label: string): string {
  const idx = strippedA.indexOf(label);
  if (idx < 0) return '';
  const rest = strippedA.slice(idx + label.length);
  return rest.split('\n')[0].trim();
}

/**
 * Merge the two Lark card renderings into one complete text. Format B (full
 * structured) is the base — it preserves links, sub-card bodies and select
 * options. From Format A (server-rendered) we recover only the field VALUES B
 * left blank (e.g. 值班人 names) via targeted label-fill: a B label line whose
 * value is empty is filled from A only when A's value isn't already present in
 * B (so fields B already renders aren't duplicated). Sub-cards Lark serves
 * client-side only — which A shows as upgrade holes and B omits — get one
 * honest placeholder rather than a silent drop or raw "请升级" text.
 */
export function mergeCardText(textA: string, textB: string): string {
  const markHoles = (t: string) =>
    t.split('\n').map(l => isPureCardUpgradeFallback(l) ? CARD_EMBEDDED_PLACEHOLDER : l).join('\n');

  const a = (textA || '').trim();
  const b = (textB || '').trim();
  if (!b || isPureCardUpgradeFallback(b)) return markHoles(a) || a;
  if (!a || isPureCardUpgradeFallback(a)) return markHoles(b) || b;

  // Drop A's holes from the base, count them so we can flag client-only content.
  const aHoleCount = a.split('\n').filter(isPureCardUpgradeFallback).length;
  const strippedA = stripInlineMarkup(a);

  const baseLines = b.split('\n').filter(l => !isPureCardUpgradeFallback(l));
  const bAll = baseLines.map(normalizeForDedup).join('');

  // CardKit can expose header metadata in only one of the two message-detail
  // representations. B remains authoritative for the single card title, while
  // tags are an exact-value union: if B renders one tag and A renders a second,
  // neither fact may disappear merely because both share the same metadata kind.
  // card_link is the same shape of fact: only Format A carries it, so preserve
  // that exact field when B has no link for the same card — and never promote
  // arbitrary URLs from A's body text into link metadata.
  const metadataKind = (line: string): 'card' | 'tag' | 'link' | undefined => {
    if (/^\[卡片(?::[^\]]+)?\]$/.test(line.trim())) return 'card';
    if (/^\[标签:[^\]]+\]$/.test(line.trim())) return 'tag';
    if (cardLinkFromLine(line) !== undefined) return 'link';
    return undefined;
  };
  const bHasCardMetadata = baseLines.some(line => metadataKind(line) === 'card');
  const bTagMetadata = new Set(
    baseLines
      .filter(line => metadataKind(line) === 'tag')
      .map(normalizeForDedup)
      .filter(Boolean),
  );
  const bLinkMetadata = new Set(
    baseLines
      .map(cardLinkFromLine)
      .filter((url): url is string => url !== undefined),
  );
  const seenMetadata = new Set<string>();
  const missingMetadata = a.split('\n').filter(line => {
    const kind = metadataKind(line);
    if (!kind) return false;
    const key = normalizeForDedup(line);
    if (kind === 'card' && bHasCardMetadata) return false;
    if (kind === 'tag' && bTagMetadata.has(key)) return false;
    if (kind === 'link' && bLinkMetadata.has(cardLinkFromLine(line)!)) return false;
    if (!key || seenMetadata.has(key)) return false;
    seenMetadata.add(key);
    return true;
  });

  const filled = baseLines.map(line => {
    const sm = stripInlineMarkup(line).trimEnd();
    // empty-value field label, e.g. "值班人:" — but not bracketed section
    // headers like "[ 检测结果 ]:" whose values live on following lines.
    const m = sm.match(/^([^[\]\n]{1,16}?[:：])$/);
    if (!m) return line;
    const value = findLabelValue(strippedA, m[1]);
    if (!value) return line;
    // Only fill when B genuinely lacks this value (avoids duplicating fields
    // whose values B already renders on adjacent lines, e.g. Tags/检测结果).
    if (normalizeForDedup(value) && bAll.includes(normalizeForDedup(value))) return line;
    return `${line.replace(/\s*$/, '')} ${value}`;
  });
  const missingCards = missingMetadata.filter(line => metadataKind(line) === 'card');
  const missingTags = missingMetadata.filter(line => metadataKind(line) === 'tag');
  const missingLinks = missingMetadata.filter(line => metadataKind(line) === 'link');
  if (missingCards.length > 0) filled.unshift(...missingCards);
  if (missingTags.length > 0) {
    let lastCardIndex = -1;
    for (let index = 0; index < filled.length; index++) {
      if (metadataKind(filled[index]) === 'card') lastCardIndex = index;
    }
    filled.splice(lastCardIndex + 1, 0, ...missingTags);
  }
  if (missingLinks.length > 0) {
    let lastMetadataIndex = -1;
    for (let index = 0; index < filled.length; index++) {
      if (metadataKind(filled[index])) lastMetadataIndex = index;
    }
    filled.splice(lastMetadataIndex + 1, 0, ...missingLinks);
  }

  // One honest marker if A carried sub-cards Lark only renders client-side.
  if (aHoleCount > 0) filled.push(CARD_EMBEDDED_PLACEHOLDER);
  return filled.join('\n');
}

/**
 * Resolve a card to its most complete text by unioning both `im.message.get`
 * representations (server-rendered Format A + full structured Format B). Used
 * by BOTH the live event path and `botmux history` so a single message_id
 * resolves identically everywhere. Returns null when neither representation
 * could be fetched (caller keeps whatever it already had).
 * `requestOptions` applies the same caller deadline/cancellation to both reads.
 */
export async function resolveMergedCardContent(
  larkAppId: string, messageId: string, numberer?: ImgNumberer, requestOptions?: LarkRequestOptions,
  readDetail: typeof getMessageDetail = getMessageDetail,
  mentions?: RawEventData['message']['mentions'],
  mentionOptions?: MentionNameResolutionOptions,
): Promise<{ text: string; structuredContent: string; resources: MessageResource[]; renderedMentionNames: string[]; updateTime?: number } | null> {
  const [aRes, bRes] = await Promise.all([
    readDetail(larkAppId, messageId, { userCardContent: false, ...requestOptions }).catch(() => null),
    readDetail(larkAppId, messageId, { userCardContent: true, ...requestOptions }).catch(() => null),
  ]);
  const aItem = aRes?.items?.[0];
  const bItem = bRes?.items?.[0];
  const aContent = aItem?.body?.content;
  const bContent = bItem?.body?.content;
  if (!aContent && !bContent) return null;
  const structuredContent = (bContent ?? aContent)!;
  const structuredMessage = bContent != null ? bItem : aItem;
  const updateTime = Number(structuredMessage?.update_time);
  const fillEnabled = mentionOptions?.enableLocalFill !== false;
  // Live event path keeps the base behavior: only the event's own mentions are
  // used; REST-detail mention fallback and local name maps are history-only.
  const apiMentionsA = fillEnabled && Array.isArray(aItem?.mentions) && aItem.mentions.length > 0 ? aItem.mentions : undefined;
  const apiMentionsB = fillEnabled && Array.isArray(bItem?.mentions) && bItem.mentions.length > 0 ? bItem.mentions : undefined;
  const mentionsA = (mentions && mentions.length > 0 ? mentions : undefined) ?? apiMentionsA ?? apiMentionsB ?? [];
  const mentionsB = (mentions && mentions.length > 0 ? mentions : undefined) ?? apiMentionsB ?? apiMentionsA ?? [];
  const effectiveMentionOptions: MentionNameResolutionOptions = fillEnabled
    ? {
      larkAppId: mentionOptions?.larkAppId ?? larkAppId,
      mentionNames: mentionOptions?.mentionNames ?? buildHistoryMentionNames(
        larkAppId,
        [aItem, bItem].filter(Boolean),
      ),
    }
    : { enableLocalFill: false };
  // Resources BEFORE text so the shared numberer assigns [图片 N] in attachment
  // order and the text extraction below reuses those numbers (same ordering
  // contract as parseEventMessage / buildForwardedTree). Callers that don't
  // pass a numberer are unaffected (fresh internal one, unnumbered text).
  const resources = extractResources('interactive', structuredContent, numberer);
  const namesA: string[] = [];
  const namesB: string[] = [];
  const textA = aContent
    ? extractCardContent(normalizeApiMessageContent('interactive', aContent), numberer, mentionsA, name => { namesA.push(name); }, effectiveMentionOptions)
    : '';
  const textB = bContent
    ? extractCardContent(normalizeApiMessageContent('interactive', bContent), numberer, mentionsB, name => { namesB.push(name); }, effectiveMentionOptions)
    : '';
  const merged = mergeCardText(textA, textB);
  if (!merged) return null;
  // mergeCardText uses B as the base whenever B has meaningful content. A-only
  // names are retained only when A is the actual selected source; never lend a
  // discarded A mention to literal text that survived from B (or vice versa).
  const selectedNames = textB.trim() && !isPureCardUpgradeFallback(textB) ? namesB : namesA;
  const renderedMentionNames = selectedNames.filter(name => hasRenderedMentionName(merged, name.trim()));
  // Carry the structured card JSON (B preferred) alongside the merged text so
  // resource extraction (image_key/file_key) keeps working — extractResources
  // walks elements/body, extractCardContent short-circuits on the text key.
  return { text: merged, structuredContent, resources,
    renderedMentionNames: [...new Set(renderedMentionNames.map(name => name.trim()).filter(Boolean))],
    ...(Number.isFinite(updateTime) && updateTime > 0 ? { updateTime } : {}) };
}

/**
 * Resolve an interactive event's card to its complete merged text in place.
 * Stores a sentinel that carries BOTH the merged text (for extractCardContent)
 * and the structured card JSON (for extractResources image/file extraction).
 * Falls back to local user_dsl unwrap if the REST merge yields nothing. Shared
 * by the live daemon path so forwarded cards reach the model fully parsed.
 */
export async function resolveEventCard(
  data: RawEventData,
  larkAppId: string,
  readDetail: typeof getMessageDetail = getMessageDetail,
): Promise<void> {
  const eventMentions = Array.isArray(data.message.mentions) && data.message.mentions.length > 0
    ? data.message.mentions
    : undefined;
  let resolved: Awaited<ReturnType<typeof resolveMergedCardContent>> = null;
  try {
    resolved = await resolveMergedCardContent(
      larkAppId, data.message.message_id, undefined, undefined, readDetail, eventMentions,
      { enableLocalFill: false },
    );
  } catch { /* fall through to local unwrap */ }
  if (resolved) {
    const structured = (() => { try { return JSON.parse(resolved!.structuredContent); } catch { return {}; } })();
    data.message.content = JSON.stringify({ ...structured,
      [RESOLVED_TEXT_KEY]: resolved.text,
      [RESOLVED_MENTION_NAMES_KEY]: resolved.renderedMentionNames,
      [RESOLVED_MENTIONS_APPLIED_KEY]: true,
    });
    if (resolved.updateTime !== undefined) data.message.update_time = String(resolved.updateTime);
    return;
  }
  unwrapUserDsl(data);
}

/** botmux's own card control buttons (🔊 语音总结 / 关闭会话 / 重启 / 配置 …) are
 *  pure callbacks back into the daemon: when another bot reads the card
 *  (history / cross-bot relay / quote), rendering them as `[🔊 语音总结]`
 *  pollutes the receiving prompt with affordances it can never click, so
 *  drop them structurally — same rationale as the botmux grey-footer strip
 *  in extractElementText.
 *
 *  Primary detection is the egress-stamped ownership marker
 *  (callback-button-marker.ts). This wordlist is a defense-in-depth fallback
 *  for two cases: cards still in chat history that were sent by pre-marker
 *  builds (history is long-lived), and any delivery path that fails to stamp
 *  the egress marker. It covers every action dispatched by card-handler; when
 *  adding a new internal control that can traverse an unstamped path, register
 *  it here (with a parser test asserting it does not leak), do not rely on the
 *  marker alone.
 *  Third-party cards' buttons (Argos 确认/创建群组…) stay: they carry no
 *  marker and their `value` never uses botmux's action vocabulary. */
const BOTMUX_INTERNAL_CARD_ACTIONS: ReadonlySet<string> = new Set([
  // session / reply card controls (card-handler's actionType dispatch)
  'close', 'disconnect', 'export_text', 'get_write_link', 'open_local_cli',
  'open_local_terminal', 'refresh_screenshot', 'restart', 'resume',
  'retry_last_task', 'takeover', 'term_action', 'toggle_display',
  'toggle_stream', 'toggle_keys_panel', 'pin_more_actions',
  'tui_keys', 'tui_text_input', 'voice_summary',
  'set_reasoning_effort', 'reply_card_menu', 'reply_model_pick', 'session_model_pick', 'session_effort_pick', 'session_effort_apply', 'models_default_pick', 'models_default_effort_pick', 'reply_menu_cancel',
  // pendingRepo gates
  'repo_manual_submit', 'repo_worktree_submit', 'skip_repo',
  'worktree_toggle_mode', 'repo_rebuild_worktree',
  // config / grant / relay cards
  'config_toggle', 'config_set', 'config_quota', 'config_quota_open',
  'config_quota_save', 'config_text_open', 'config_text_save',
  'grant_chat', 'grant_global', 'grant_deny',
  'bot_round_continue', 'bot_round_exempt', 'bot_round_stop',
  'relay_search', 'relay_page', 'relay_select', 'relay_confirm',
  // host-overload alert + codex notifier cards
  'overload_noop', 'overload_clean_stopped', 'overload_suspend_idle',
  'codex_notifier_continue', 'codex_notifier_open_app',
  // tmux upgrade owner card
  'tmux_upgrade_run', 'tmux_upgrade_switch_now', 'tmux_upgrade_switch_idle',
  'tmux_upgrade_switch_idle_cancel', 'tmux_upgrade_noop',
  // host CLI runtime upgrade owner card
  'cli_runtime_upgrade_run',
]);

/** True when the button is one of botmux's own callback buttons. Primary
 *  signal: the egress-stamped ownership marker (see
 *  callback-button-marker.ts) — future-proof against any new botmux action
 *  name. Legacy fallback: cards sent by pre-marker builds are still
 *  recognized via the internal action wordlist, in EITHER of the two real
 *  payload shapes — legacy top-level `value.action` (session/config cards)
 *  or v2 `behaviors:[{type:'callback', value.action}]` (reply-card voice
 *  button inside column_set). A button that somehow carries BOTH a botmux
 *  signal AND an open_url jump target is kept, since a real link is always
 *  worth surfacing. */
function isBotmuxCallbackButton(el: any): boolean {
  if (buttonOpenUrl(el)) return false;
  if (hasBotmuxCallbackMarker(el)) return true;
  let action: unknown = el?.value?.action;
  if (typeof action !== 'string' && Array.isArray(el?.behaviors)) {
    action = el.behaviors.find((b: any) => b?.type === 'callback')?.value?.action;
  }
  return typeof action === 'string' && BOTMUX_INTERNAL_CARD_ACTIONS.has(action);
}

/** Validate a user-visible card link destination under botmux's HTTP(S) link
 *  policy. Returns the exact trimmed URL (preserving original query/origin
 *  spelling) only when it is a well-formed, credential-free http/https URL
 *  without whitespace or control characters; blank, malformed, or disallowed
 *  values return undefined so multi-endpoint objects can fall through cleanly. */
function normalizeCardLinkUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  if (!/^https?:\/\/[^/?#]/i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || !parsed.hostname
      || parsed.username
      || parsed.password
    ) {
      return undefined;
    }
    return unwrapSidebarWebUrlAppLink(trimmed) ?? trimmed;
  } catch {
    return undefined;
  }
}

function firstValidCardLinkUrl(...candidates: unknown[]): string | undefined {
  for (const c of candidates) {
    const url = normalizeCardLinkUrl(c);
    if (url) return url;
  }
  return undefined;
}

function cardMultiUrl(value: unknown): string | undefined {
  if (typeof value === 'string') return normalizeCardLinkUrl(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const link = value as Record<string, unknown>;
  return firstValidCardLinkUrl(link.default_url, link.url, link.pc_url, link.android_url, link.ios_url);
}

/** Resolve an `open_url` target from a Schema 2.0 `behaviors` array. Strictly
 *  ignores `callback` and any other behavior types so callback payloads never
 *  leak as link targets. */
function openUrlFromBehaviors(behaviors: unknown): string | undefined {
  if (!Array.isArray(behaviors)) return undefined;
  for (const b of behaviors) {
    if (!b || typeof b !== 'object' || (b as any).type !== 'open_url') continue;
    const item = b as Record<string, unknown>;
    const u = firstValidCardLinkUrl(item.default_url, item.pc_url, item.url, item.android_url, item.ios_url)
      ?? cardMultiUrl(item.multi_url);
    if (u) return u;
  }
  return undefined;
}

/** Resolve a card button's jump target across schema generations: v1 `url` /
 *  `multi_url`, v2 `behaviors: [{type:'open_url', default_url, pc_url, …}]`.
 *  Returns undefined for callback-only buttons or non-compliant URLs. */
function buttonOpenUrl(el: any): string | undefined {
  if (!el || typeof el !== 'object') return undefined;
  return firstValidCardLinkUrl(el.url)
    ?? cardMultiUrl(el.multi_url)
    ?? openUrlFromBehaviors(el.behaviors);
}

/** Format an inline visible anchor (`a` / CardKit `link`) as `label(url)` while
 *  skipping duplicate URL labels (including whitespace-padded labels and Argos
 *  split bare URLs) and dropping blank/malformed/non-HTTP(S) destinations
 *  without losing visible anchor text. */
function formatInlineCardLink(rawLabel: unknown, rawUrl: unknown): string {
  const label = typeof rawLabel === 'string' ? rawLabel : '';
  const url = normalizeCardLinkUrl(rawUrl);
  const trimmed = label.trim();
  if (!trimmed) return url ?? '';
  if (!url || trimmed === url) return label;
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(label)!;
  return `${match[1]}${match[2]}(${url})${match[3]}`;
}

/** Format a visible card button with its compliant navigation target. Buttons
 *  whose label already equals the URL stay single-copy (`[url]`), icon-only
 *  link buttons keep `[url]`, and label-less callback buttons are omitted. */
function formatCardButton(rawLabel: unknown, url: string | undefined): string | undefined {
  const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  if (label) {
    return url && label !== url ? `[${label}](${url})` : `[${label}]`;
  }
  return url ? `[${url}]` : undefined;
}

/** Format a select/overflow option label. Only `overflow` options carry
 *  documented navigation URLs (`url`/`multi_url`); callback `value` fields and
 *  non-overflow controls are never inspected for links. */
function formatCardSelectOption(option: any, allowUrl: boolean): string | undefined {
  if (!option || typeof option !== 'object') return undefined;
  const label = (typeof option.text === 'string' ? option.text : nestedCardText(option.text))?.trim() ?? '';
  const url = allowUrl ? (firstValidCardLinkUrl(option.url) ?? cardMultiUrl(option.multi_url)) : undefined;
  if (label && url && label !== url) return `${label}(${url})`;
  return label || url || undefined;
}

/** Locale keys Lark card i18n maps may use. Keep this aligned with the
 *  Dashboard's card locale list so non-translation keys such as `metadata`
 *  are never selected as card body text. */
const CARD_LOCALES = ['en_us', 'zh_cn', 'zh_hk', 'zh_tw', 'ja_jp', 'id_id', 'vi_vn', 'th_th',
  'pt_br', 'es_es', 'ko_kr', 'de_de', 'fr_fr', 'it_it', 'ru_ru', 'ms_my'];

const CARD_LOCALIZED_PREFERENCE = [
  'zh_cn', 'zh_hk', 'zh_tw', 'en_us',
  ...CARD_LOCALES.filter(locale => locale !== 'zh_cn' && locale !== 'zh_hk' && locale !== 'zh_tw' && locale !== 'en_us'),
];

function isNonEmptyLocalizedValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return value !== undefined && value !== null;
}

function firstLocalizedValue(i18n: unknown, requireNonEmpty = true): unknown {
  if (!i18n || typeof i18n !== 'object' || Array.isArray(i18n)) return undefined;
  const record = i18n as Record<string, unknown>;
  for (const key of CARD_LOCALIZED_PREFERENCE) {
    const candidate = record[key];
    if (candidate === undefined || candidate === null) continue;
    if (requireNonEmpty && !isNonEmptyLocalizedValue(candidate)) continue;
    return candidate;
  }
  return undefined;
}

const CARD_INVISIBLE_CHARS_RE = /\p{Default_Ignorable_Code_Point}/gu;

function localizedElementsAreReadable(elements: unknown, numberer: ImgNumberer): elements is any[] {
  if (!Array.isArray(elements) || elements.length === 0) return false;
  const synthetic = JSON.stringify({ elements });
  const resources = extractResources('interactive', synthetic, numberer);
  if (resources.length > 0) return true;
  const rendered = extractCardContent(synthetic, numberer)
    .replace(CARD_INVISIBLE_CHARS_RE, '')
    .trim();
  return rendered.length > 0 && !isPlaceholderOnlyText(rendered);
}

function resolveCardHeader(card: any): Record<string, any> | undefined {
  if (card?.header && typeof card.header === 'object' && !Array.isArray(card.header)) return card.header;
  const localized = firstLocalizedValue(card?.i18n_header);
  return localized && typeof localized === 'object' && !Array.isArray(localized)
    ? localized as Record<string, any>
    : undefined;
}

function resolveCardRootElements(card: any): any[] | null {
  if (Array.isArray(card?.body?.elements)) return card.body.elements;
  if (Array.isArray(card?.elements)) return card.elements;
  const i18nElements = card?.i18n_elements;
  if (!i18nElements || typeof i18nElements !== 'object' || Array.isArray(i18nElements)) return null;
  const record = i18nElements as Record<string, unknown>;
  const numberer = createImgNumberer();
  for (const key of CARD_LOCALIZED_PREFERENCE) {
    const candidate = record[key];
    if (localizedElementsAreReadable(candidate, numberer)) return candidate;
  }
  return null;
}

/** True when a Format A (simplified API list view) interactive card carries a
 *  non-botmux button or overflow option whose navigation URL is absent.
 *  `im.v1.messages` returns Format A and strips Schema 2.0 `behaviors`
 *  (`open_url`) / `multi_url`; `botmux history --view full` uses this narrow
 *  signal to hydrate only those cards via `resolveMergedCardContent` without
 *  adding detail fetches for plain text cards or botmux callback controls. */
export function formatACardMayOmitLinks(rawContent: string): boolean {
  if (typeof rawContent !== 'string' || !rawContent.trimStart().startsWith('{')) return false;
  let card: any;
  try {
    card = JSON.parse(rawContent);
  } catch {
    return false;
  }
  if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
  if (typeof card[RESOLVED_TEXT_KEY] === 'string' || typeof card.user_dsl === 'string' || card.type === 'template') {
    return false;
  }
  if (!Array.isArray(card.elements) || card.elements.length === 0 || !Array.isArray(card.elements[0])) {
    return false;
  }
  for (const paragraph of card.elements) {
    if (!Array.isArray(paragraph)) continue;
    for (const node of paragraph) {
      if (!node || typeof node !== 'object') continue;
      if (node.tag === 'button') {
        if (isBotmuxCallbackButton(node) || isWorkflowSidebarEntryButton(node)) continue;
        if (!buttonOpenUrl(node)) return true;
      } else if (node.tag === 'overflow') {
        if (isBotmuxCallbackButton(node)) continue;
        if (
          Array.isArray(node.options)
          && node.options.some((o: any) => o && typeof o === 'object' && !firstValidCardLinkUrl(o.url) && !cardMultiUrl(o.multi_url))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function isEscapedChar(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 1;
}

const CARD_MD_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const CARD_MD_HREF_VAR_RE = /^\s*\$([A-Za-z0-9_.-]+)\s*\)/;

/** Resolve Feishu card Markdown differential-link variables (`[label]($key)`
 *  backed by the element's documented `href` map) in a single linear pass.
 *  Fenced code blocks, inline code spans, escaped brackets, image syntax, and
 *  unreferenced `href` keys are left untouched; declared keys with blank or
 *  non-compliant targets fall back to the visible label without leaking raw
 *  `$key` placeholders or unsafe URLs. */
function resolveCardMarkdownHrefVars(text: string, hrefMap: unknown): string {
  if (!text || !text.includes('($') || !hrefMap || typeof hrefMap !== 'object' || Array.isArray(hrefMap)) {
    return text;
  }
  const map = hrefMap as Record<string, unknown>;
  const len = text.length;
  const replacements: Array<{ start: number; end: number; value: string }> = [];
  const openBrackets: number[] = [];
  const failedTickLens = new Set<number>();
  let fence: { char: string; length: number } | undefined;
  let i = 0;
  let atLineStart = true;

  while (i < len) {
    if (atLineStart) {
      const lineEnd = text.indexOf('\n', i);
      const end = lineEnd < 0 ? len : lineEnd;
      const line = text.slice(i, end);
      if (fence) {
        const m = CARD_MD_FENCE_RE.exec(line);
        const marker = m?.[1];
        const rest = m ? line.slice(m[0].length) : '';
        if (marker && marker[0] === fence.char && marker.length >= fence.length && !rest.trim()) {
          fence = undefined;
        }
        i = lineEnd < 0 ? len : lineEnd + 1;
        continue;
      }
      const m = CARD_MD_FENCE_RE.exec(line);
      const marker = m?.[1];
      const rest = m ? line.slice(m[0].length) : '';
      if (marker && !(marker[0] === '`' && rest.includes('`'))) {
        fence = { char: marker[0]!, length: marker.length };
        openBrackets.length = 0;
        failedTickLens.clear();
        i = lineEnd < 0 ? len : lineEnd + 1;
        continue;
      }
      if (!line.trim()) {
        openBrackets.length = 0;
        failedTickLens.clear();
      }
      atLineStart = false;
    }

    const ch = text[i]!;
    if (ch === '\n') {
      openBrackets.length = 0;
      atLineStart = true;
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let runEnd = i + 1;
      while (runEnd < len && text[runEnd] === '`') runEnd++;
      const tickLen = runEnd - i;
      if (!failedTickLens.has(tickLen)) {
        let j = runEnd;
        let closed = -1;
        while (j < len) {
          if (text[j] === '\n') {
            let next = j + 1;
            while (next < len && (text[next] === ' ' || text[next] === '\t')) next++;
            if (next < len && text[next] === '\n') break;
          }
          if (text[j] === '`') {
            let end = j + 1;
            while (end < len && text[end] === '`') end++;
            if (end - j === tickLen) {
              closed = end;
              break;
            }
            j = end;
            continue;
          }
          j++;
        }
        if (closed >= 0) {
          i = closed;
          continue;
        }
        failedTickLens.add(tickLen);
      }
      i = runEnd;
      continue;
    }
    if (ch === '[') {
      openBrackets.push(i);
      i++;
      continue;
    }
    if (ch === ']' && openBrackets.length > 0) {
      const openPos = openBrackets.pop()!;
      const isImage = openPos > 0 && text[openPos - 1] === '!' && !isEscapedChar(text, openPos - 1);
      if (!isImage && text[i + 1] === '(') {
        const varMatch = CARD_MD_HREF_VAR_RE.exec(text.slice(i + 2));
        if (varMatch && Object.hasOwn(map, varMatch[1]!)) {
          const prevEnd = replacements.length > 0 ? replacements[replacements.length - 1]!.end : -1;
          const prevStart = replacements.length > 0 ? replacements[replacements.length - 1]!.start : -1;
          if (prevStart < openPos && prevEnd <= openPos) {
            const label = text.slice(openPos + 1, i);
            const trimmedLabel = label.trim();
            const url = cardMultiUrl(map[varMatch[1]!]);
            const value = url
              ? (!trimmedLabel || trimmedLabel === url ? url : `[${label}](${url})`)
              : label;
            const endPos = i + 2 + varMatch[0].length;
            replacements.push({ start: openPos, end: endPos, value });
            i = endPos;
            continue;
          }
        }
      }
      i++;
      continue;
    }
    i++;
  }

  if (replacements.length === 0) return text;
  const out: string[] = [];
  let cursor = 0;
  for (const rep of replacements) {
    out.push(text.slice(cursor, rep.start), rep.value);
    cursor = rep.end;
  }
  out.push(text.slice(cursor));
  return out.join('');
}

const MENTION_MASK_URL_STOP_RE = /[\s\u0000-\u001f\u007f<>"'`，。、；：！？【】《》〈〉「」『』“”‘’]/u;

function findHttpUrlSpansForMentionMask(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const re = /https?:\/\//gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    let i = re.lastIndex;
    let parenDepth = 0;
    let bracketDepth = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (MENTION_MASK_URL_STOP_RE.test(ch)) break;
      if (ch === '(') parenDepth++;
      else if (ch === ')') {
        if (parenDepth === 0) break;
        parenDepth--;
      } else if (ch === '[') bracketDepth++;
      else if (ch === ']') {
        if (bracketDepth === 0) break;
        bracketDepth--;
      }
      i++;
    }
    if (i > re.lastIndex) {
      spans.push({ start, end: i });
      re.lastIndex = i;
    }
  }
  return spans;
}

/** Resolve card mentions in visible text/labels while keeping extracted HTTP(S)
 *  link targets and code spans/blocks verbatim (handled centrally by resolveMentions). */
function resolveCardMentions(
  text: string,
  mentions?: Array<any>,
  onMentionName?: (name: string) => void,
  options?: MentionNameResolutionOptions,
  cardLayout?: CardMentionLayout,
): string {
  return resolveMentions(text, mentions, onMentionName, options, cardLayout);
}

/** First non-empty string, finite number, or boolean scalar text value. */
function firstScalarText(...candidates: unknown[]): string | undefined {
  for (const c of candidates) {
    if (typeof c === 'string' && c) return c;
    if (typeof c === 'number' && Number.isFinite(c)) return String(c);
    if (typeof c === 'boolean') return String(c);
  }
  return undefined;
}

/** Fold an image's alt text into its placeholder: `[图片 2]` + alt →
 *  `[图片 2: 报警前30分钟今(红)昨(蓝)同比]`. Consumers that pattern-match the
 *  placeholder tolerate the suffix (they match `[图片…]` loosely). */
function withImgAlt(label: string, alt: string): string {
  return label.endsWith(']') ? `${label.slice(0, -1)}: ${alt}]` : `${label} (${alt})`;
}

/** Read visible text from a CardKit value. Lark message reads often replace
 *  the builder JSON with a rendered tree (`property.elements[].property.content`),
 *  including normalized `a` / `link` / `list` nodes and Schema 1.0 `i18n` maps.
 *  Header titles/tags, buttons, markdown blocks, and native table cells share
 *  this normalizer so quoted/history/live parsing does not depend on send shape. */
function nestedCardText(value: unknown, depth = 0): string | undefined {
  if (depth > 20) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const rendered = nestedCardText(item, depth + 1);
      if (!rendered) continue;
      const isBlockList = item && typeof item === 'object' && (item as any).tag === 'list';
      if (isBlockList && parts.length > 0 && !parts[parts.length - 1]!.endsWith('\n')) {
        parts.push('\n', rendered);
      } else {
        parts.push(rendered);
      }
    }
    return parts.length > 0 ? parts.join('') : undefined;
  }
  if (!value || typeof value !== 'object') return undefined;

  const record = value as Record<string, any>;
  if (record.tag === 'br') return '\n';

  if (record.tag === 'at' && typeof record.user_name === 'string' && record.user_name.trim()) {
    return `@${record.user_name.trim()}`;
  }

  if (record.tag === 'a' || record.tag === 'link') {
    const label = firstScalarText(
      record.text?.content,
      record.content,
      record.property?.content,
      typeof record.text === 'string' || typeof record.text === 'number' || typeof record.text === 'boolean'
        ? record.text
        : undefined,
      firstLocalizedValue(record.i18n),
      firstLocalizedValue(record.text?.i18n),
    ) ?? nestedCardText(record.property?.elements ?? record.elements, depth + 1) ?? '';
    const url = record.tag === 'link'
      ? (cardMultiUrl(record.property?.url) ?? cardMultiUrl(record.url) ?? normalizeCardLinkUrl(record.property?.href ?? record.href))
      : (normalizeCardLinkUrl(record.href ?? record.property?.href) ?? cardMultiUrl(record.url ?? record.property?.url));
    const formatted = formatInlineCardLink(label, url);
    return formatted || undefined;
  }

  if (record.tag === 'list' && Array.isArray(record.property?.items)) {
    const items = record.property.items
      .map((item: any) => nestedCardText(item?.elements ?? item, depth + 1)?.trim())
      .filter((item: string | undefined): item is string => Boolean(item));
    return items.length > 0 ? items.join('\n') : undefined;
  }

  const direct = firstScalarText(
    record.text?.content,
    record.content,
    record.property?.content,
    typeof record.text === 'string' || typeof record.text === 'number' || typeof record.text === 'boolean'
      ? record.text
      : undefined,
    firstLocalizedValue(record.i18n),
    firstLocalizedValue(record.text?.i18n),
  );
  if (direct !== undefined) return direct;

  // CardKit may expose both a rendered `elements` tree and markdown metadata.
  // Prefer the rendered tree and only fall back to metadata to avoid repeating
  // the same visible cell text twice.
  const childGroups = [
    record.property?.elements,
    record.elements,
    record.property?.markdownElements,
    record.markdownElements,
  ];
  for (const children of childGroups) {
    if (!Array.isArray(children) || children.length === 0) continue;
    const nested = nestedCardText(children, depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

function extractCardHeaderTagTexts(header: unknown): string[] {
  if (!header || typeof header !== 'object') return [];
  const record = header as Record<string, any>;
  const groups: unknown[] = [record.text_tag_list];
  if (record.i18n_text_tag_list && typeof record.i18n_text_tag_list === 'object') {
    groups.push(...Object.values(record.i18n_text_tag_list));
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const tag of group) {
      const text = nestedCardText(tag?.text ?? tag)?.trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      result.push(text);
    }
  }
  return result;
}

/** Exact card_link URL (Lark's share/article card root field). Reads only the
 *  documented four-endpoint object — never scans arbitrary element JSON — and
 *  returns the first compliant platform value, so a card whose default `url`
 *  is empty, whitespace, or malformed still keeps a usable fallback link with
 *  its original query string intact. Exported so merge-forward's recovery pass
 *  uses the same four-endpoint rule instead of duplicating it. */
export function cardLinkUrl(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const link = value as Record<string, unknown>;
  return firstValidCardLinkUrl(link.url, link.pc_url, link.android_url, link.ios_url);
}

/** Lark displays at most 50 columns in a native Schema 2.0 table widget. */
const MAX_CARD_TABLE_COLUMNS = 50;

interface ExtractedTableCell {
  text: string;
  allowMentions: boolean;
}

interface ExtractedTablePart {
  kind: 'table';
  headers: string[];
  rows: ExtractedTableCell[][];
}

type CardPart = string | ExtractedTablePart;

/** Escape pipes, backslashes, and newlines so a single cell value (or a
 *  resolved mention display name inside one) cannot split columns or rows. */
function escapeCardTableCellText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, '<br>');
}

function hasRenderedMentionName(text: string, name: string): boolean {
  if (!name) return false;
  return text.includes(`@${name}`) || text.includes(`@${escapeCardTableCellText(name)}`);
}

function formatCardTableText(raw: string): string {
  const visible = unwrapSidebarAppLinksInMarkdown(stripTrailingGroupContextCardPurposeMarker(raw)).trim();
  return visible ? escapeCardTableCellText(visible) : '';
}

function extractCardTableOptionLabel(option: unknown): string {
  if (typeof option === 'string') return formatCardTableText(option);
  if (typeof option === 'number') return Number.isFinite(option) ? formatCardTableText(String(option)) : '';
  if (typeof option === 'boolean') return formatCardTableText(String(option));
  if (!option || typeof option !== 'object' || Array.isArray(option)) return '';
  const record = option as Record<string, unknown>;
  if (Object.hasOwn(record, 'text')) {
    const text = nestedCardText(record.text);
    return text !== undefined ? formatCardTableText(text) : '';
  }
  if (record.tag === 'plain_text' || record.tag === 'text_tag') {
    const text = nestedCardText(record);
    return text !== undefined ? formatCardTableText(text) : '';
  }
  return '';
}

function isCardKitMarkdownNode(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, any>;
  return record.tag === 'markdown' || record.tag === 'lark_md' || record.property?.originTag === 'lark_md';
}

/** Format a native table cell value according to its declared column type. */
function cardTableCellText(value: unknown, dataType?: string): string {
  if (value === null || value === undefined) return '';
  if (dataType === 'options') {
    if (Array.isArray(value)) {
      return value
        .map(extractCardTableOptionLabel)
        .filter(Boolean)
        .join(', ');
    }
    if (typeof value === 'object') {
      return extractCardTableOptionLabel(value);
    }
    if (typeof value === 'number' && !Number.isFinite(value)) return '';
    return formatCardTableText(String(value));
  }
  const text = nestedCardText(value);
  return text !== undefined ? formatCardTableText(text) : '';
}

/** Reconstruct an original schema-v2 native table in declared column order,
 *  preserving empty slots, zero/boolean values, and option labels while
 *  omitting `persons` columns (raw account IDs), repeated/malformed columns,
 *  and rows with no visible values. */
function extractTableMarkdown(el: any): ExtractedTablePart | null {
  if (!Array.isArray(el?.columns) || el.columns.length === 0 || !Array.isArray(el?.rows)) return null;
  const hasArrayRow = el.rows.some(Array.isArray);
  const seenNames = new Set<string>();
  const columns: Array<{ key?: string; sourceIndex: number; dataType: string; label: string }> = [];
  for (let sourceIndex = 0; sourceIndex < Math.min(el.columns.length, MAX_CARD_TABLE_COLUMNS); sourceIndex++) {
    const column = el.columns[sourceIndex];
    if (!column || typeof column !== 'object' || Array.isArray(column)) continue;
    const dataType = typeof column.data_type === 'string' ? column.data_type.trim().toLowerCase() : '';
    // Person columns carry raw account IDs (`ou_*`/user_id), whereas the card displays names.
    if (dataType === 'persons') continue;
    const name = typeof column.name === 'string' ? column.name : '';
    if (name) {
      if (seenNames.has(name)) continue;
      seenNames.add(name);
    } else if (!hasArrayRow) {
      continue;
    }
    const label = cardTableCellText(column.display_name) || `列 ${columns.length + 1}`;
    columns.push({ ...(name ? { key: name } : {}), sourceIndex, dataType, label });
  }
  if (columns.length === 0) return null;

  const rows: ExtractedTableCell[][] = [];
  for (const row of el.rows) {
    if (!row || typeof row !== 'object') continue;
    const cells: ExtractedTableCell[] = columns.map(column => {
      const value = Array.isArray(row)
        ? row[column.sourceIndex]
        : column.key && Object.hasOwn(row, column.key)
          ? row[column.key]
          : undefined;
      const allowMentions = column.dataType === 'lark_md'
        || column.dataType === 'markdown'
        || (!column.dataType && isCardKitMarkdownNode(value));
      return {
        text: cardTableCellText(value, column.dataType),
        allowMentions,
      };
    });
    if (cells.some(cell => cell.text.length > 0)) {
      rows.push(cells);
    }
  }
  if (rows.length === 0) return null;
  return { kind: 'table', headers: columns.map(column => column.label), rows };
}

function cardPartPlainText(part: CardPart): string {
  if (typeof part === 'string') return part;
  return [
    `| ${part.headers.join(' | ')} |`,
    `| ${part.headers.map(() => '---').join(' | ')} |`,
    ...part.rows.map(row => `| ${row.map(cell => cell.text).join(' | ')} |`),
  ].join('\n');
}

function assembleCardParts(visibleParts: readonly CardPart[]): { text: string; cardLayout?: CardMentionLayout } {
  if (visibleParts.length === 0) return { text: '' };
  const hasTable = visibleParts.some(part => typeof part !== 'string');
  if (!hasTable) {
    return { text: (visibleParts as string[]).join('\n') };
  }

  const chunks: string[] = [];
  const protectedSpans: TextSpan[] = [];
  const tableMentionSpans: TextSpan[] = [];
  let offset = 0;
  let proseBuffer: string[] = [];

  const appendNewline = () => {
    if (chunks.length > 0) {
      chunks.push('\n');
      offset += 1;
    }
  };

  const flushProse = () => {
    if (proseBuffer.length === 0) return;
    appendNewline();
    const segment = proseBuffer.join('\n');
    const segStart = offset;
    for (const span of findProtectedMentionSpans(segment)) {
      protectedSpans.push({ start: segStart + span.start, end: segStart + span.end });
    }
    chunks.push(segment);
    offset += segment.length;
    proseBuffer = [];
  };

  for (const part of visibleParts) {
    if (typeof part === 'string') {
      proseBuffer.push(part);
      continue;
    }
    flushProse();
    appendNewline();
    const headerLine = `| ${part.headers.join(' | ')} |`;
    protectedSpans.push({ start: offset, end: offset + headerLine.length });
    chunks.push(headerLine);
    offset += headerLine.length;

    const sepLine = `\n| ${part.headers.map(() => '---').join(' | ')} |`;
    chunks.push(sepLine);
    offset += sepLine.length;

    for (const row of part.rows) {
      chunks.push('\n| ');
      offset += 3;
      for (let i = 0; i < row.length; i++) {
        if (i > 0) {
          chunks.push(' | ');
          offset += 3;
        }
        const cell = row[i]!;
        const cellStart = offset;
        const cellEnd = cellStart + cell.text.length;
        if (cell.text.length > 0) {
          if (cell.allowMentions) {
            tableMentionSpans.push({ start: cellStart, end: cellEnd });
            for (const span of findProtectedMentionSpans(cell.text)) {
              protectedSpans.push({ start: cellStart + span.start, end: cellStart + span.end });
            }
          } else {
            protectedSpans.push({ start: cellStart, end: cellEnd });
          }
          chunks.push(cell.text);
          offset = cellEnd;
        }
      }
      chunks.push(' |');
      offset += 2;
    }
  }
  flushProse();

  return {
    text: chunks.join(''),
    cardLayout: { protectedSpans, tableMentionSpans },
  };
}

type ResourcePusher = (resources: MessageResource[], r: MessageResource) => void;

/** Recursively extract image resources from an original-format card element. */
function extractElementImages(el: any, resources: MessageResource[], pushIfNew: ResourcePusher): void {
  if (!el || typeof el !== 'object') return;

  const tag = el.tag;
  if (tag === 'table') return;
  const key = el.image_key ?? el.img_key;
  if ((tag === 'img' || tag === 'image') && key) {
    pushIfNew(resources, { type: 'image', key, name: `${key}.jpg` });
  }

  // `botmux send --images` keeps ordinary full-width/inline images inside a
  // Markdown element as `![alt](img_vN_...)`.  Feishu does not always promote
  // those tokens to native `img` nodes on readback, so native-node-only
  // extraction made `quoted` render the image while returning resources: [].
  // Reuse the outbound Markdown parser so code examples and escaped syntax do
  // not become fake downloadable attachments.
  if (tag === 'markdown' || tag === 'md' || tag === 'lark_md') {
    const markdown = typeof el.content === 'string'
      ? el.content
      : typeof el.text === 'string'
        ? el.text
        : typeof el.text?.content === 'string'
          ? el.text.content
          : '';
    for (const markdownKey of extractFeishuCardMarkdownImageKeys(markdown)) {
      pushIfNew(resources, { type: 'image', key: markdownKey, name: `${markdownKey}.jpg` });
    }
  }

  // div.extra can contain an image
  if (el.extra) extractElementImages(el.extra, resources, pushIfNew);

  // column_set / column — recurse into nested elements
  if (Array.isArray(el.columns)) {
    for (const col of el.columns) {
      if (col && typeof col === 'object' && Array.isArray(col.elements)) {
        for (const child of col.elements) extractElementImages(child, resources, pushIfNew);
      }
    }
  }
  if (Array.isArray(el.elements)) {
    for (const child of el.elements) extractElementImages(child, resources, pushIfNew);
  }
}

/** Recursively extract readable text from an original-format card element. */
function extractElementText(el: any, parts: CardPart[], imgLabel: (key: string) => string): void {
  if (!el || typeof el !== 'object') return;

  const tag = el.tag;

  // The public element id alone is not ownership proof: third-party cards may
  // collide with it. New botmux footers carry the id plus the reserved text
  // marker; legacy cards carry the exact reserved link marker.
  if (isSignedReplyCardFooterElement(el)) return;
  const elementText = el.text?.content ?? el.content;

  // The「下一步」row is navigation chrome like the footer: its button is a
  // stamped botmux callback (dropped below) and its label is not reply text.
  if (el.element_id === NEXT_STEP_ELEMENT_ID && (tag === 'column_set' || tag === 'form')) return;
  // The「本轮回顾」panel restates the turn for a person who stepped away; a
  // bot reading the card gets the reply itself, not a summary of it.
  if (el.element_id === TURN_RECAP_ELEMENT_ID && tag === 'collapsible_panel') return;
  if (isTaskProgressElementId(el.element_id)) return;
  // Skip only a structurally proven feedback control subtree; exact public ids
  // alone would let third-party markdown or containers lose visible text.
  if (isBotmuxFeedbackElement(el)) return;

  // Promoted H1/H2 heading widgets: Lark strips `text_size` when a message is
  // read back, so the ATX prefix is rebuilt from the element id (the only
  // carrier that survives normalization). This keeps heading hierarchy across
  // sessions and lets a cross-bot re-send promote the line again.
  if (tag === 'markdown' && typeof el.element_id === 'string') {
    const idMatch = REPLY_CARD_HEADING_ELEMENT_ID_RE.exec(el.element_id);
    if (idMatch) {
      const heading = stripTrailingGroupContextCardPurposeMarker(
        (typeof elementText === 'string' ? elementText : nestedCardText(el)) ?? '',
      ).trim();
      if (heading) {
        parts.push(`${'#'.repeat(Number(idMatch[1]))} ${heading}`);
        return;
      }
    }
  }

  // Schema 2.0 interactive_container: surface child elements and any compliant
  // `open_url` navigation behavior without duplicating an exact URL already
  // rendered inside the container or leaking `callback` payloads.
  if (tag === 'interactive_container') {
    const childParts: CardPart[] = [];
    if (Array.isArray(el.elements)) {
      for (const child of el.elements) extractElementText(child, childParts, imgLabel);
    }
    if (childParts.length > 0) parts.push(...childParts);
    const url = openUrlFromBehaviors(el.behaviors);
    if (url) {
      const childText = childParts.map(cardPartPlainText).join('\n');
      const childUrls = new Set(findHttpUrlSpansForMentionMask(childText).map(s => childText.slice(s.start, s.end)));
      if (!childUrls.has(url)) parts.push(`[链接: ${url}]`);
    }
    return;
  }

  // div / markdown / plain_text / lark_md / md blocks
  if (tag === 'div' || tag === 'markdown' || tag === 'plain_text' || tag === 'lark_md' || tag === 'md') {
    const text = el.text?.content ?? el.content
      ?? (el.text !== undefined ? nestedCardText(el.text) : undefined)
      ?? (el.i18n !== undefined || el.property !== undefined ? nestedCardText(el) : undefined);
    if (text) {
      const isPlainText = tag === 'plain_text' || el.text?.tag === 'plain_text';
      const visibleText = typeof text === 'string'
        ? (isPlainText
          ? stripTrailingGroupContextCardPurposeMarker(text)
          : unwrapSidebarAppLinksInMarkdown(resolveCardMarkdownHrefVars(stripTrailingGroupContextCardPurposeMarker(text), el.text?.href ?? el.href)))
        : text;
      if (visibleText) parts.push(visibleText);
    }
  }

  if (tag === 'table') {
    const table = extractTableMarkdown(el);
    if (table) parts.push(table);
    return;
  }

  // div.fields[] — v2 cards put most body text in a fields array of lark_md
  // cells (规则/报警时间/Tags/检测结果/详情链接…), NOT in el.text. Without this
  // the entire detail section of field-based cards (e.g. Argos alarm cards)
  // silently vanishes. A div can carry both el.text and el.fields, so this is
  // additive rather than an else-branch.
  if (Array.isArray(el.fields)) {
    for (const f of el.fields) {
      const rawField = f?.text?.content ?? f?.content
        ?? (f?.text !== undefined ? nestedCardText(f.text) : undefined)
        ?? (f?.i18n !== undefined || f?.property !== undefined ? nestedCardText(f) : undefined);
      if (typeof rawField === 'string' && rawField) {
        const isPlainField = f?.tag === 'plain_text' || f?.text?.tag === 'plain_text';
        const strippedField = stripTrailingGroupContextCardPurposeMarker(rawField);
        const visibleField = isPlainField
          ? strippedField
          : unwrapSidebarAppLinksInMarkdown(resolveCardMarkdownHrefVars(strippedField, f?.text?.href ?? f?.href ?? el.href));
        if (visibleField) parts.push(visibleField);
      }
    }
  }

  // button — text may be a plain_text object (v2), i18n/CardKit tree, or a
  // string (v1 simplified). Jump buttons carry their target as v1
  // `url`/`multi_url` or v2 `behaviors` open_url; keep compliant targets so
  // the reader can follow the link. Callback buttons have no URL and stay bare.
  // botmux's own callback buttons (🔊 语音总结 …) are dropped entirely.
  if (tag === 'button') {
    if (isBotmuxCallbackButton(el)) return;
    // The workflow sidebar entry is signature-row navigation, like the footer.
    if (isWorkflowSidebarEntryButton(el)) return;
    const btnText = typeof el.text === 'string' ? el.text : nestedCardText(el.text);
    const renderedBtn = formatCardButton(btnText, buttonOpenUrl(el));
    if (renderedBtn) parts.push(renderedBtn);
  }

  // input — surface the placeholder so the reader knows the field is there.
  if (tag === 'input') {
    const ph = typeof el.placeholder === 'string' ? el.placeholder : nestedCardText(el.placeholder);
    if (ph) parts.push(`[输入框: ${ph}]`);
  }

  // select / multi-select / overflow — surface placeholder + selectable
  // options so the choices the card offers aren't lost. Overflow options may
  // also carry navigation URLs (`url`/`multi_url`). botmux's own callback
  // controls (reply card menu/model picker, effort/config selects) are dropped.
  if ((tag === 'select_static' || tag === 'multi_select_static' || tag === 'overflow')
    && isBotmuxCallbackButton(el)) return;
  if (tag === 'select_static' || tag === 'multi_select_static' || tag === 'overflow') {
    const ph = typeof el.placeholder === 'string' ? el.placeholder : nestedCardText(el.placeholder);
    const opts = Array.isArray(el.options)
      ? el.options.map((o: any) => formatCardSelectOption(o, tag === 'overflow')).filter(Boolean)
      : [];
    const head = ph ? `[下拉: ${ph}` : '[下拉';
    parts.push(opts.length ? `${head} | 选项: ${opts.join(' / ')}]` : `${head}]`);
  }

  // image — emit a numbered placeholder matching the attachment list order.
  // Carry the alt text when present: for chart images (Argos 同比曲线图) the
  // alt is often the only machine-readable description of what the image shows.
  if (tag === 'img' || tag === 'image') {
    const k = el.image_key ?? el.img_key;
    const rawAlt = typeof el.alt === 'string' ? el.alt : nestedCardText(el.alt);
    const alt = typeof rawAlt === 'string' ? stripTrailingGroupContextCardPurposeMarker(rawAlt).trim() : undefined;
    if (k) parts.push(alt ? withImgAlt(imgLabel(k), alt) : imgLabel(k));
  }

  // note blocks (v1 only — v2 removed the tag but we still parse v1 cards)
  if (tag === 'note' && Array.isArray(el.elements)) {
    const noteTexts = el.elements
      .map((n: any) => {
        const rawNote = n?.content ?? n?.text?.content
          ?? (n?.text !== undefined ? nestedCardText(n.text) : undefined)
          ?? (n?.i18n !== undefined || n?.property !== undefined ? nestedCardText(n) : undefined);
        if (typeof rawNote !== 'string' || !rawNote) return '';
        if (n?.tag === 'plain_text' || n?.text?.tag === 'plain_text') return rawNote;
        return unwrapSidebarAppLinksInMarkdown(resolveCardMarkdownHrefVars(rawNote, n?.href ?? n?.text?.href ?? el.href));
      })
      .filter(Boolean);
    if (noteTexts.length) parts.push(noteTexts.join(' '));
  }

  // div.extra can host an image
  if (el.extra) extractElementText(el.extra, parts, imgLabel);

  // column_set / column — recurse into nested elements
  if (Array.isArray(el.columns)) {
    for (const col of el.columns) {
      if (col && typeof col === 'object' && Array.isArray(col.elements)) {
        for (const child of col.elements) extractElementText(child, parts, imgLabel);
      }
    }
  }
  // action blocks hold their children in `actions`, not `elements` — recurse so
  // their buttons / inputs / selects (确认/创建群组/驾驶舱…) get surfaced.
  if (Array.isArray(el.actions)) {
    for (const child of el.actions) extractElementText(child, parts, imgLabel);
  }
  if (Array.isArray(el.elements) && tag !== 'note') {
    for (const child of el.elements) extractElementText(child, parts, imgLabel);
  }
}
