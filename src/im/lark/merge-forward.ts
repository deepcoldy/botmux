import { getMessageDetail } from './client.js';
import {
  parseApiMessage,
  extractResources,
  createImgNumberer,
  unwrapUserDslContent,
  cardContentHasUpgradeFallback,
  isPureCardUpgradeFallback,
  cardLinkUrl,
  type MessageResource,
} from './message-parser.js';
import { buildHistoryMentionNames } from './history-mention-names.js';
import { renderForwardedXml, type ForwardedNode } from './forwarded-renderer.js';
import type { LarkMessage } from '../../types.js';
import { logger } from '../../utils/logger.js';

/**
 * Representation of a caller-supplied `initialDetail`, matching the two
 * `im.v1.message.get` shapes this module reads itself:
 *  - `'A'` — `userCardContent:false` (parameter omitted): simplified bodies
 *    that DO carry the root `card_link` article URL;
 *  - `'B'` — `userCardContent:true`: structured user-card bodies with full
 *    text/images, which may omit `card_link`.
 * Omit when the caller cannot identify the representation; the expander then
 * takes its conservative own-read path (primary true, false fallback, and the
 * Format A card_link complement read).
 */
export type InitialDetailFormat = 'A' | 'B';

/**
 * Extract a useful one-liner from an AxiosError / generic error.
 * Lark's SDK rethrows AxiosError whose default toString just says
 * "Request failed with status code 400" — hiding the actual server reason.
 */
export function describeAxiosErr(err: any): string {
  const detail = err?.response?.data ?? err?.message ?? String(err);
  return typeof detail === 'string' ? detail : JSON.stringify(detail);
}

/**
 * Build a tree of ForwardedNode + collect attachment resources from a
 * merge_forward message. Lark's im.v1.message.get returns ALL descendants
 * in one shot via the `items` array, each with `upper_message_id` pointing
 * to its parent — so we walk the tree purely in memory. Recursing per nested
 * merge_forward via separate API calls fails (Lark 230002 "Bot/User can NOT
 * be out of the chat") because the bot may be in the outer chat but not in the
 * original chat the nested merge_forward came from. The parent-fetch design
 * sidesteps that.
 */
/**
 * Fetch and recover all items for a `merge_forward` message from at most two
 * representations of the SAME parent `im.v1.message.get` call:
 *   - `userCardContent:true` (Format B: structured card bodies, no card_link)
 *   - `userCardContent:false` (Format A: simplified bodies that DO carry the
 *     root `card_link` article URL)
 * plus fallback from true to false and per-sub interactive card recovery.
 * Shared between XML prompt rendering (`buildForwardedTree`) and the Dashboard
 * structured session-history viewer.
 */
/** Stable identity for matching mention entries across the list payload and
 *  the per-card refetch: key first, then the platform id (string or object). */
function mentionIdentityKey(m: unknown): string | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const entry = m as Record<string, unknown>;
  const id = entry.id;
  if (typeof id === 'string' && id) return `id:${id}`;
  if (id && typeof id === 'object') {
    const obj = id as Record<string, unknown>;
    for (const k of ['open_id', 'app_id', 'union_id', 'user_id']) {
      const v = obj[k];
      if (typeof v === 'string' && v) return `id:${v}`;
    }
  }
  for (const k of ['open_id', 'app_id', 'union_id', 'user_id']) {
    const v = entry[k];
    if (typeof v === 'string' && v) return `id:${v}`;
  }
  return undefined;
}

/** Merge outer-list mentions with refetched metadata by key/id. Outer entries
 *  win for non-empty names; blank names are filled and unseen entries appended.
 *  Returns undefined only when both sides are empty. */
function mergeMentionMetadata(outer: unknown, refetched: unknown): unknown[] | undefined {
  const base = Array.isArray(outer) ? outer.filter(Boolean) : [];
  const extra = Array.isArray(refetched) ? refetched.filter(Boolean) : [];
  if (extra.length === 0) return base.length > 0 ? base : undefined;
  const merged = base.map(m => ({ ...(m as Record<string, unknown>) }));
  const byKey = new Map<string, number>();
  const byId = new Map<string, number>();
  const indexEntry = (i: number, entry: Record<string, unknown>): void => {
    if (typeof entry.key === 'string' && entry.key) byKey.set(entry.key, i);
    const idk = mentionIdentityKey(entry);
    if (idk) byId.set(idk, i);
  };
  merged.forEach((m, i) => indexEntry(i, m));
  for (const raw of extra) {
    const e = raw as Record<string, unknown>;
    let idx = typeof e.key === 'string' && e.key ? byKey.get(e.key) : undefined;
    if (idx === undefined) {
      const idk = mentionIdentityKey(e);
      if (idk) idx = byId.get(idk);
    }
    if (idx === undefined) {
      const i = merged.length;
      merged.push({ ...e });
      indexEntry(i, e);
      continue;
    }
    const cur = merged[idx]!;
    const name = typeof e.name === 'string' ? e.name.trim() : '';
    if (name && !(typeof cur.name === 'string' && cur.name.trim())) cur.name = e.name;
  }
  return merged;
}

export async function fetchMergeForwardItems(
  larkAppId: string,
  rootMessageId: string,
  initialDetail?: { items?: any[] },
  initialDetailFormat?: InitialDetailFormat,
): Promise<any[]> {
  let detail: any = Array.isArray(initialDetail?.items)
    && initialDetail.items.some(item => item?.message_id === rootMessageId) ? initialDetail : undefined;
  let detailIsFormatA = false;
  if (!detail) try {
    detail = await getMessageDetail(larkAppId, rootMessageId, { userCardContent: true });
  } catch (err) {
    logger.debug(`[merge_forward] userCardContent:true failed for ${rootMessageId}, falling back to false: ${describeAxiosErr(err)}`);
    detail = await getMessageDetail(larkAppId, rootMessageId, { userCardContent: false });
    detailIsFormatA = true;
  } else if (initialDetailFormat === 'A') {
    // The caller already fetched Format A (e.g. the `botmux quoted` true→false
    // fallback in getQuotedMessageDetail). Its items carry root card_link where
    // present, so the card_link complement read below must not repeat the same
    // representation (in production the read-context cache would dedupe the
    // HTTP call, but the logical read and its test-visible call count stay
    // wrong without the provenance).
    detailIsFormatA = true;
  }
  const allItems: any[] = (detail?.items ?? []).map((item: any) => ({ ...item,
    ...(item.body ? { body: { ...item.body } } : {}) }));
  const interactiveItems = allItems.filter((m: any) => m?.msg_type === 'interactive');

  // card_link is only exposed by Format A. Capture links already present in the
  // primary representation (the false fallback, or a caller-supplied
  // initialDetail) BEFORE per-sub recovery overwrites a body with Format B.
  const priorCardLinks = new Map<string, unknown>();
  for (const m of interactiveItems) {
    const link = cardLinkOf(m.body?.content);
    if (link && typeof m.message_id === 'string') priorCardLinks.set(m.message_id, link);
  }

  // Format B succeeded but drops card_link, so read the SAME parent once more in
  // Format A (read-only) and remember only the matching children's card_link.
  // Text-only forwards skip this (no interactive child needs the field), and
  // the false fallback above already was Format A, so it never fetches twice.
  let formatACardLinks: Map<string, unknown> | undefined;
  if (!detailIsFormatA && interactiveItems.some((m: any) => !cardLinkOf(m.body?.content))) {
    try {
      const formatADetail = await getMessageDetail(larkAppId, rootMessageId, { userCardContent: false });
      formatACardLinks = new Map<string, unknown>();
      for (const item of formatADetail?.items ?? []) {
        if (item?.msg_type !== 'interactive' || typeof item.message_id !== 'string') continue;
        const link = cardLinkOf(item.body?.content);
        if (link) formatACardLinks.set(item.message_id, link);
      }
    } catch (err) {
      logger.debug(`[merge_forward] card_link parent read failed for ${rootMessageId}: ${describeAxiosErr(err)}`);
    }
  }

  await Promise.all(
    interactiveItems
      .filter((m: any) => cardContentHasUpgradeFallback(m.body?.content ?? ''))
      .map(async (m: any) => {
        try {
          const real = await getMessageDetail(larkAppId, m.message_id, { userCardContent: true });
          const realItem = real?.items?.[0];
          const content = realItem?.body?.content;
          if (content && !isPureCardUpgradeFallback(content)) {
            m.body = { ...(m.body ?? {}), content };
            // Outer list mentions may be an empty placeholder or carry blank
            // names while the per-card refetch has authoritative names; merge
            // by key/id instead of discarding either side.
            const mergedMentions = mergeMentionMetadata(m.mentions, realItem?.mentions);
            if (mergedMentions) m.mentions = mergedMentions;
          }
        } catch (err) {
          logger.debug(`[merge_forward] per-sub card refetch failed for ${m.message_id}: ${describeAxiosErr(err)}`);
        }
      }),
  );

  // Attach the exact card_link field to the cloned Format B child JSON, keeping
  // B's body/images. This runs after per-sub recovery so a replacement body
  // that lost the field keeps the link captured earlier.
  for (const m of interactiveItems) {
    const link = formatACardLinks?.get(m.message_id) ?? priorCardLinks.get(m.message_id);
    if (!link) continue;
    const content = withCardLink(m.body?.content, link);
    if (content !== undefined) m.body = { ...(m.body ?? {}), content };
  }

  return allItems;
}

/** Parse a card body into its JSON object, or undefined for non-card content. */
function cardObject(content: unknown): Record<string, any> | undefined {
  if (typeof content !== 'string' || !content.trimStart().startsWith('{')) return undefined;
  try {
    const card = JSON.parse(content);
    return card && typeof card === 'object' && !Array.isArray(card) ? card : undefined;
  } catch {
    return undefined;
  }
}

/** Read the root card_link object without scanning arbitrary element JSON.
 *  Only an object with at least one usable endpoint URL counts as an existing
 *  link — empty placeholders must not suppress the Format A recovery read. */
function cardLinkOf(content: unknown): Record<string, any> | undefined {
  const link = cardObject(content)?.card_link;
  if (!link || typeof link !== 'object' || Array.isArray(link)) return undefined;
  return cardLinkUrl(link) ? link : undefined;
}

/** Return the card JSON with `link` attached, or undefined when nothing needs
 *  to change (unparseable body, or it already carries a usable card_link).
 *  Empty/malformed placeholders may be replaced; a valid B link never is. */
function withCardLink(content: unknown, link: unknown): string | undefined {
  const card = cardObject(content);
  if (!card || cardLinkUrl(card.card_link) || !cardLinkUrl(link)) return undefined;
  return JSON.stringify({ ...card, card_link: link });
}

export async function buildForwardedTree(
  larkAppId: string,
  rootMessageId: string,
  numberer: ReturnType<typeof createImgNumberer>,
  maxDepth: number,
  initialDetail?: { items?: any[] },
  initialDetailFormat?: InitialDetailFormat,
): Promise<{ nodes: ForwardedNode[]; extraResources: MessageResource[] }> {
  const allItems = await fetchMergeForwardItems(larkAppId, rootMessageId, initialDetail, initialDetailFormat);
  const mentionNames = buildHistoryMentionNames(larkAppId, allItems);
  const extraResources: MessageResource[] = [];
  const resourcesByKey = new Map<string, MessageResource & { fallbackMessageIds: string[] }>();

  // Index children by upper_message_id for O(1) lookup during the walk.
  const childrenByParent = new Map<string, any[]>();
  for (const msg of allItems) {
    const parent = msg.upper_message_id ?? '';
    if (!parent) continue;
    const list = childrenByParent.get(parent) ?? [];
    list.push(msg);
    childrenByParent.set(parent, list);
  }

  function walk(parentId: string, depth: number, ancestors: string[] = []): ForwardedNode[] {
    const children = childrenByParent.get(parentId) ?? [];
    const nodes: ForwardedNode[] = [];
    for (const msg of children) {
      const senderType: ForwardedNode['senderType'] =
        msg.sender?.sender_type === 'app' ? 'app'
        : msg.sender?.sender_type === 'user' ? 'user'
        : 'unknown';
      const senderOpenId = msg.sender?.id ?? '';
      // Server-side name from with_sender_name=true on the parent fetch — the
      // only name source for forwarded senders (they may not be in this chat).
      const senderName = typeof msg.sender?.sender_name === 'string' && msg.sender.sender_name.trim()
        ? msg.sender.sender_name.trim()
        : undefined;

      // userCardContent:true above usually delivers the real card. Fallback
      // path (false) leaves the simplified shape; we still try user_dsl
      // unwrap on the off-chance it's there, but don't refetch — see above.
      if (msg.msg_type === 'interactive') {
        const unwrapped = unwrapUserDslContent(msg.body?.content ?? '');
        if (unwrapped !== null) {
          msg.body = { ...(msg.body ?? {}), content: unwrapped };
        }
      }

      // Resources first so the numberer assigns [图片 N] in attachment order;
      // text extraction below reuses those numbers. Keep the outer forward as
      // the primary download ID: some forwards require it, while others return
      // 234003 until the owning leaf or enclosing forward ID is used.
      const subResources = extractResources(msg.msg_type ?? 'text', msg.body?.content ?? '');
      const fallbackMessageIds = [...new Set([msg.message_id, parentId, ...ancestors])]
        .filter((id): id is string => typeof id === 'string' && !!id && id !== rootMessageId);
      for (const resource of subResources) {
        const key = `${resource.type}:${resource.key}`;
        const existing = resourcesByKey.get(key);
        if (existing) {
          existing.fallbackMessageIds = [...new Set([...existing.fallbackMessageIds, ...fallbackMessageIds])];
        } else if (numberer.assign(key).isNew) {
          const collected = { ...resource, fallbackMessageIds };
          resourcesByKey.set(key, collected);
          extraResources.push(collected);
        }
      }

      if (msg.msg_type === 'merge_forward' && depth < maxDepth) {
        const inner = walk(msg.message_id, depth + 1, [parentId, ...ancestors]);
        nodes.push({ senderOpenId, senderType, ...(senderName ? { senderName } : {}), children: inner });
      } else {
        const sub = parseApiMessage(msg, numberer, {
          resolveMentions: true,
          larkAppId,
          mentionNames,
        });
        nodes.push({ senderOpenId, senderType, ...(senderName ? { senderName } : {}), content: sub.content });
      }
    }
    return nodes;
  }

  return { nodes: walk(rootMessageId, 0), extraResources };
}

/**
 * Expand a merge_forward message by fetching sub-messages via Lark API.
 * Replaces parsed.content with an XML-rendered forward tree (deduplicated
 * participants, alias-referenced messages) and collects additional resources.
 */
export async function expandMergeForward(
  larkAppId: string, messageId: string, parsed: LarkMessage,
  numberer = createImgNumberer(),
  initialDetail?: { items?: any[] },
  initialDetailFormat?: InitialDetailFormat,
): Promise<{ extraResources: MessageResource[] }> {
  const MAX_DEPTH = 5;
  try {
    const { nodes, extraResources } = await buildForwardedTree(larkAppId, messageId, numberer, MAX_DEPTH, initialDetail, initialDetailFormat);
    if (nodes.length === 0) return { extraResources };
    parsed.content = renderForwardedXml(nodes);
    parsed.msgType = 'merge_forward_expanded';
    return { extraResources };
  } catch (err) {
    logger.warn(`Failed to expand merge_forward ${messageId}: ${describeAxiosErr(err)}`);
    return { extraResources: [] };
  }
}
