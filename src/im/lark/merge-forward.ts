import { getMessageDetail } from './client.js';
import {
  parseApiMessage,
  extractResources,
  createImgNumberer,
  unwrapUserDslContent,
  cardContentHasUpgradeFallback,
  isPureCardUpgradeFallback,
  type MessageResource,
} from './message-parser.js';
import { renderForwardedXml, type ForwardedNode } from './forwarded-renderer.js';
import type { LarkMessage } from '../../types.js';
import { logger } from '../../utils/logger.js';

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
 * to its parent — so we make exactly one API call per top-level expand and
 * walk the tree purely in memory. Recursing per nested merge_forward via
 * separate API calls fails (Lark 230002 "Bot/User can NOT be out of the chat")
 * because the bot may be in the outer chat but not in the original chat the
 * nested merge_forward came from. The single-call design sidesteps that.
 */
/**
 * Fetch and recover all items for a `merge_forward` message in a single parent
 * `im.v1.message.get` call (with fallback from `userCardContent:true` to `false`
 * plus per-sub interactive card recovery). Shared between XML prompt rendering
 * (`buildForwardedTree`) and the Dashboard structured session-history viewer.
 */
export async function fetchMergeForwardItems(
  larkAppId: string,
  rootMessageId: string,
  initialDetail?: { items?: any[] },
): Promise<any[]> {
  let detail: any = Array.isArray(initialDetail?.items)
    && initialDetail.items.some(item => item?.message_id === rootMessageId) ? initialDetail : undefined;
  if (!detail) try {
    detail = await getMessageDetail(larkAppId, rootMessageId, { userCardContent: true });
  } catch (err) {
    logger.debug(`[merge_forward] userCardContent:true failed for ${rootMessageId}, falling back to false: ${describeAxiosErr(err)}`);
    detail = await getMessageDetail(larkAppId, rootMessageId, { userCardContent: false });
  }
  const allItems: any[] = (detail?.items ?? []).map((item: any) => ({ ...item,
    ...(item.body ? { body: { ...item.body } } : {}) }));

  await Promise.all(
    allItems
      .filter(m => m?.msg_type === 'interactive' && cardContentHasUpgradeFallback(m.body?.content ?? ''))
      .map(async m => {
        try {
          const real = await getMessageDetail(larkAppId, m.message_id, { userCardContent: true });
          const content = real?.items?.[0]?.body?.content;
          if (content && !isPureCardUpgradeFallback(content)) {
            m.body = { ...(m.body ?? {}), content };
          }
        } catch (err) {
          logger.debug(`[merge_forward] per-sub card refetch failed for ${m.message_id}: ${describeAxiosErr(err)}`);
        }
      }),
  );

  return allItems;
}

export async function buildForwardedTree(
  larkAppId: string,
  rootMessageId: string,
  numberer: ReturnType<typeof createImgNumberer>,
  maxDepth: number,
  initialDetail?: { items?: any[] },
): Promise<{ nodes: ForwardedNode[]; extraResources: MessageResource[] }> {
  const allItems = await fetchMergeForwardItems(larkAppId, rootMessageId, initialDetail);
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
        const sub = parseApiMessage(msg, numberer);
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
): Promise<{ extraResources: MessageResource[] }> {
  const MAX_DEPTH = 5;
  try {
    const { nodes, extraResources } = await buildForwardedTree(larkAppId, messageId, numberer, MAX_DEPTH, initialDetail);
    if (nodes.length === 0) return { extraResources };
    parsed.content = renderForwardedXml(nodes);
    parsed.msgType = 'merge_forward_expanded';
    return { extraResources };
  } catch (err) {
    logger.warn(`Failed to expand merge_forward ${messageId}: ${describeAxiosErr(err)}`);
    return { extraResources: [] };
  }
}
