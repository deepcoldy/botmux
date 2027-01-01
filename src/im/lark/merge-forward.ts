import { getMessageDetail } from './client.js';
import type { LarkRequestOptions } from './lark-get.js';
import { isAbortCancellationError } from './message-list-recovery.js';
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
/** Extract typed identifiers (`kind:value`) from either Feishu mention shape. */
function mentionTypedIds(m: unknown): string[] {
  if (!m || typeof m !== 'object') return [];
  const entry = m as Record<string, unknown>;
  const ids: string[] = [];
  const push = (kind: string, val: unknown): void => {
    if (typeof val === 'string' && val.trim()) ids.push(`${kind}:${val.trim()}`);
  };
  push('open_id', entry.openId ?? entry.open_id);
  push('app_id', entry.appId ?? entry.app_id);
  push('user_id', entry.userId ?? entry.user_id);
  push('union_id', entry.unionId ?? entry.union_id);
  const rawId = entry.id;
  if (rawId && typeof rawId === 'object') {
    const obj = rawId as Record<string, unknown>;
    push('open_id', obj.open_id);
    push('app_id', obj.app_id);
    push('user_id', obj.user_id);
    push('union_id', obj.union_id);
  } else if (typeof rawId === 'string' && rawId.trim()) {
    const rawType = typeof entry.id_type === 'string' ? entry.id_type.trim()
      : typeof entry.idType === 'string' ? entry.idType.trim()
      : '';
    const kind = rawType || (rawId.trim().startsWith('cli_') ? 'app_id' : 'open_id');
    push(kind, rawId);
  }
  return [...new Set(ids)];
}

function splitTypedId(typedId: string): [string, string] {
  const sep = typedId.indexOf(':');
  return [typedId.slice(0, sep), typedId.slice(sep + 1)];
}

function hasSameKindIdConflict(idsA: readonly string[], idsB: readonly string[]): boolean {
  for (const a of idsA) {
    const [kindA, valA] = splitTypedId(a);
    for (const b of idsB) {
      const [kindB, valB] = splitTypedId(b);
      if (kindA === kindB && valA !== valB) return true;
    }
  }
  return false;
}

/** Merge outer-list mentions with per-card refetched metadata safely:
 *  - Missing/empty outer list adopts refetched entries.
 *  - Non-empty outer names are never overwritten and outer order is preserved.
 *  - Nameless outer entries fill names only on unambiguous typed-ID match (no
 *    conflicting ID of the same kind) or, when outer carries no ID at all, an
 *    unambiguous exact key match.
 *  - Unseen keyed refetched entries (including a second distinct key for the
 *    same typed user ID) are appended unless the key is already present or
 *    ambiguous within the refetched list; keyless entries deduplicate by ID. */
function mergeMentionMetadata(outer: unknown, refetched: unknown): unknown[] | undefined {
  const base = Array.isArray(outer) ? outer.filter(m => m && typeof m === 'object') : [];
  const extra = Array.isArray(refetched) ? refetched.filter(m => m && typeof m === 'object') : [];
  if (extra.length === 0) return base.length > 0 ? base : undefined;
  // An empty outer list still goes through ambiguity filtering and keyless-ID
  // deduplication below; adopting refetched entries wholesale would keep
  // conflicting same-key entries and duplicate keyless mentions.
  const extraEntries = extra as Record<string, unknown>[];
  // Group refetched entries by key and flag any key with conflicting display
  // names, same-kind ID conflicts, or disjoint typed IDs so both key-only outer
  // fills and unseen-key appends fail closed.
  const extraByKey = new Map<string, Record<string, unknown>[]>();
  for (const raw of extraEntries) {
    const key = typeof raw.key === 'string' && raw.key.trim() ? raw.key.trim() : undefined;
    if (!key) continue;
    const group = extraByKey.get(key) ?? [];
    group.push(raw);
    extraByKey.set(key, group);
  }
  const ambiguousExtraKeys = new Set<string>();
  for (const [key, group] of extraByKey.entries()) {
    if (group.length <= 1) continue;
    const names = new Set(group.map(r => (typeof r.name === 'string' ? r.name.trim() : '')).filter(Boolean));
    if (names.size > 1) {
      ambiguousExtraKeys.add(key);
      continue;
    }
    const idLists = group.map(mentionTypedIds);
    for (let i = 0; i < idLists.length && !ambiguousExtraKeys.has(key); i++) {
      for (let j = i + 1; j < idLists.length; j++) {
        const a = idLists[i]!;
        const b = idLists[j]!;
        const disjoint = a.length > 0 && b.length > 0 && !a.some(id => b.includes(id));
        if (hasSameKindIdConflict(a, b) || disjoint) {
          ambiguousExtraKeys.add(key);
          break;
        }
      }
    }
  }

  const namedExtra = extraEntries.filter(
    r => typeof r.name === 'string' && r.name.trim().length > 0,
  );

  const merged = (base as Record<string, unknown>[]).map((rawOuter) => {
    const entry = { ...rawOuter };
    if (typeof entry.name === 'string' && entry.name.trim().length > 0) return entry;

    const outerKey = typeof entry.key === 'string' && entry.key.trim() ? entry.key.trim() : undefined;
    const outerIds = mentionTypedIds(entry);

    let candidates: Record<string, unknown>[] = [];
    if (outerIds.length > 0) {
      const idMatches = namedExtra.filter((r) => {
        const rIds = mentionTypedIds(r);
        if (rIds.length === 0) return false;
        if (!outerIds.some(id => rIds.includes(id))) return false;
        return !hasSameKindIdConflict(outerIds, rIds);
      });
      if (outerKey) {
        const exactKeyAndId = idMatches.filter(r => typeof r.key === 'string' && r.key.trim() === outerKey);
        candidates = exactKeyAndId.length > 0 ? exactKeyAndId : idMatches;
      } else {
        candidates = idMatches;
      }
    } else if (outerKey && !ambiguousExtraKeys.has(outerKey)) {
      candidates = namedExtra.filter(r => typeof r.key === 'string' && r.key.trim() === outerKey);
    }

    const distinctNames = [...new Set(candidates.map(r => String(r.name).trim()).filter(Boolean))];
    if (distinctNames.length !== 1) return entry;

    entry.name = distinctNames[0]!;
    if (outerIds.length === 0 && candidates.length === 1 && candidates[0]!.id !== undefined && entry.id === undefined) {
      entry.id = candidates[0]!.id;
      if (candidates[0]!.id_type !== undefined && entry.id_type === undefined) {
        entry.id_type = candidates[0]!.id_type;
      }
    }
    return entry;
  });

  const seenKeys = new Set<string>();
  const seenIds = new Set<string>();
  for (const entry of merged) {
    if (typeof entry.key === 'string' && entry.key.trim()) seenKeys.add(entry.key.trim());
    for (const tid of mentionTypedIds(entry)) seenIds.add(tid);
  }
  for (const raw of extraEntries) {
    const key = typeof raw.key === 'string' && raw.key.trim() ? raw.key.trim() : undefined;
    const tids = mentionTypedIds(raw);
    if (key) {
      if (seenKeys.has(key) || ambiguousExtraKeys.has(key)) continue;
      const group = extraByKey.get(key)!;
      const preferred = (typeof raw.name === 'string' && raw.name.trim())
        ? raw
        : group.find(r => typeof r.name === 'string' && r.name.trim()) ?? raw;
      merged.push({ ...preferred });
      seenKeys.add(key);
      for (const tid of mentionTypedIds(preferred)) seenIds.add(tid);
      continue;
    }
    if (tids.length === 0 || tids.some(tid => seenIds.has(tid))) continue;
    merged.push({ ...raw });
    for (const tid of tids) seenIds.add(tid);
  }

  return merged;
}

export async function fetchMergeForwardItems(
  larkAppId: string,
  rootMessageId: string,
  initialDetail?: { items?: any[] },
  initialDetailFormat?: InitialDetailFormat,
  requestOptions?: LarkRequestOptions,
): Promise<any[]> {
  requestOptions?.signal?.throwIfAborted();
  let detail: any = Array.isArray(initialDetail?.items)
    && initialDetail.items.some(item => item?.message_id === rootMessageId) ? initialDetail : undefined;
  let detailIsFormatA = false;
  if (!detail) try {
    detail = await getMessageDetail(larkAppId, rootMessageId, { ...requestOptions, userCardContent: true });
  } catch (err) {
    if (isAbortCancellationError(err, requestOptions?.signal)) throw err;
    logger.debug(`[merge_forward] userCardContent:true failed for ${rootMessageId}, falling back to false: ${describeAxiosErr(err)}`);
    requestOptions?.signal?.throwIfAborted();
    detail = await getMessageDetail(larkAppId, rootMessageId, { ...requestOptions, userCardContent: false });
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
    requestOptions?.signal?.throwIfAborted();
    try {
      const formatADetail = await getMessageDetail(larkAppId, rootMessageId, { ...requestOptions, userCardContent: false });
      formatACardLinks = new Map<string, unknown>();
      for (const item of formatADetail?.items ?? []) {
        if (item?.msg_type !== 'interactive' || typeof item.message_id !== 'string') continue;
        const link = cardLinkOf(item.body?.content);
        if (link) formatACardLinks.set(item.message_id, link);
      }
    } catch (err) {
      if (isAbortCancellationError(err, requestOptions?.signal)) throw err;
      logger.debug(`[merge_forward] card_link parent read failed for ${rootMessageId}: ${describeAxiosErr(err)}`);
    }
  }

  await Promise.all(
    interactiveItems
      .filter((m: any) => cardContentHasUpgradeFallback(m.body?.content ?? ''))
      .map(async (m: any) => {
        requestOptions?.signal?.throwIfAborted();
        try {
          const real = await getMessageDetail(larkAppId, m.message_id, { ...requestOptions, userCardContent: true });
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
          if (isAbortCancellationError(err, requestOptions?.signal)) throw err;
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
  requestOptions?: LarkRequestOptions,
): Promise<{ nodes: ForwardedNode[]; extraResources: MessageResource[] }> {
  const allItems = await fetchMergeForwardItems(larkAppId, rootMessageId, initialDetail, initialDetailFormat, requestOptions);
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
  requestOptions?: LarkRequestOptions,
): Promise<{ extraResources: MessageResource[] }> {
  const MAX_DEPTH = 5;
  try {
    const { nodes, extraResources } = await buildForwardedTree(larkAppId, messageId, numberer, MAX_DEPTH, initialDetail, initialDetailFormat, requestOptions);
    if (nodes.length === 0) return { extraResources };
    parsed.content = renderForwardedXml(nodes);
    parsed.msgType = 'merge_forward_expanded';
    return { extraResources };
  } catch (err) {
    if (isAbortCancellationError(err, requestOptions?.signal)) throw err;
    logger.warn(`Failed to expand merge_forward ${messageId}: ${describeAxiosErr(err)}`);
    return { extraResources: [] };
  }
}
