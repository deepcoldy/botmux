/**
 * Fetch/render pipeline for `botmux quoted`. Extracted so unit tests
 * can exercise the wire-up (numberer sharing, extraResources merging) without
 * spinning up the CLI dispatcher or hitting Lark APIs.
 */
import type { LarkMessage } from '../types.js';
import { config } from '../config.js';
import { ReplyDeliveryStore, type ReplyDelivery } from '../services/reply-delivery-store.js';
import { LARK_CODE_MESSAGE_INTERNAL_ERROR, structuredLarkCode } from '../im/lark/lark-errors.js';
import {
  parseApiMessage,
  extractResources,
  createImgNumberer,
  type MessageResource,
} from '../im/lark/message-parser.js';
import { buildHistoryMentionNames } from '../im/lark/history-mention-names.js';

/** Which Lark representation the supplied `initialDetail` was fetched with.
 *  `'A'` = `userCardContent:false` (default simplified shape, carries root
 *  `card_link`); `'B'` = `userCardContent:true` (structured user card). */
export type QuotedDetailFormat = 'A' | 'B';

/** Keep full card JSON on successful lookups. Some merge_forward parents return
 *  Lark 2200 with user_card_content; retry once without that parameter so the
 *  renderer can reach the existing forwarded-tree/card recovery pipeline.
 *  Returns the detail together with the representation that produced it, so the
 *  merge-forward expander does not re-read the same representation for card_link. */
export async function getQuotedMessageDetail(
  larkAppId: string,
  messageId: string,
  getMessageDetail: typeof import('../im/lark/client.js').getMessageDetail,
): Promise<{ detail: any; format: QuotedDetailFormat }> {
  try {
    // No options → the client defaults to `card_msg_content_type=user_card_content`
    // (Format B, structured card bodies).
    const detail = await getMessageDetail(larkAppId, messageId);
    return { detail, format: 'B' };
  } catch (err) {
    // Only the known provider error gets a representation fallback. Permission,
    // withdrawn-message, rate-limit and transport failures remain failures.
    if (structuredLarkCode(err) !== LARK_CODE_MESSAGE_INTERNAL_ERROR) throw err;
    // 2200 describes a representation failure, not one message type. Standalone
    // cards can also degrade to a placeholder; the fallback is attempted once.
    const detail = await getMessageDetail(larkAppId, messageId, { userCardContent: false });
    return { detail, format: 'A' };
  }
}

/** Subset of expandMergeForward used here — accepts the parsed message and a
 *  numberer, mutates parsed.content to the rendered tree, returns extra
 *  resources from sub-messages. Dependency-injected so tests can stub it. */
export type ExpandMergeForwardFn = (
  larkAppId: string,
  messageId: string,
  parsed: LarkMessage,
  numberer: ReturnType<typeof createImgNumberer>,
  initialDetail?: { items?: any[] },
  initialDetailFormat?: QuotedDetailFormat,
  requestOptions?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ extraResources: MessageResource[] }>;

/** Subset of resolveMergedCardContent used here (dependency-injected so tests
 *  can stub it): resolves an interactive card to its merged text + structured
 *  JSON + resources, numbering [图片 N] via the given numberer. */
export type ResolveMergedCardFn = (
  larkAppId: string,
  messageId: string,
  numberer: ReturnType<typeof createImgNumberer>,
  requestOptions?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ text: string; structuredContent: string; resources: MessageResource[] } | null>;

export interface RenderedQuotedMessage extends LarkMessage {
  resources: MessageResource[];
  /** Structured card JSON from the merge pass — set only for interactive
   *  messages that were successfully re-resolved (`quoted --raw` → cardJson). */
  mergedStructuredContent?: string;
  delivery?: ReplyDelivery;
  deliveryError?: 'unavailable';
}

/**
 * Render a single quoted message into the JSON shape `botmux quoted` emits.
 *
 * Invariants this preserves:
 *   - Image and file counters in `[图片 N]` / `[文件 N]` placeholders align
 *     1:1 with the indices of the matching-type entries in `resources`
 *     (independent counters, mirrors `formatAttachmentsHint`).
 *   - For merge_forward messages, sub-message images/files are appended to
 *     `resources` and rendered inside the forwarded-XML tree using the same
 *     numberer, so placeholders inside the XML keep aligning with the
 *     overall list.
 */
export async function renderQuotedMessage(
  larkAppId: string,
  rawMessage: any,
  expandMergeForward: ExpandMergeForwardFn,
  resolveMergedCard?: ResolveMergedCardFn,
  initialDetail?: { items?: any[] },
  deliveryStore = new ReplyDeliveryStore(config.session.dataDir),
  initialDetailFormat?: QuotedDetailFormat,
): Promise<RenderedQuotedMessage> {
  const numberer = createImgNumberer();
  // Order: extractResources first so top-level keys get their numbers, then
  // parseApiMessage reuses them when rendering text content. Calling them in
  // the other order leaves resources unnumbered when extractTextContent runs
  // first (it only consults the cache, doesn't create entries for resources
  // that haven't been declared yet via extractResources).
  const resources = extractResources(rawMessage.msg_type ?? '', rawMessage.body?.content ?? '', numberer);
  const mentionNames = buildHistoryMentionNames(larkAppId, [rawMessage, ...(initialDetail?.items ?? [])]);
  const parsed = parseApiMessage(rawMessage, numberer, {
    resolveMentions: true,
    larkAppId,
    mentionNames,
  });
  let delivery: ReplyDelivery | undefined;
  let deliveryError: 'unavailable' | undefined;
  if (typeof rawMessage.chat_id === 'string') {
    try { delivery = deliveryStore.read(larkAppId, parsed.messageId, rawMessage.chat_id); }
    catch { deliveryError = 'unavailable'; }
  }
  const evidence = { ...(delivery ? { delivery } : {}), ...(deliveryError ? { deliveryError } : {}) };
  if (parsed.msgType === 'merge_forward') {
    const { extraResources } = await expandMergeForward(
      larkAppId, parsed.messageId, parsed, numberer, initialDetail, initialDetailFormat,
    );
    resources.push(...extraResources);
  }
  // Interactive cards: union both im.message.get representations so the quoted
  // view matches history/live. Fresh numberer + FULL replacement (content AND
  // resources): the merge re-renders the card from scratch, so [图片 N] must
  // restart at 1 aligned with merged.resources — reusing the numberer above
  // would leave merged text misnumbered, and keeping the pre-merge resources
  // would let the list view's upgrade-fallback shell image linger. Attachment
  // download (in cmdQuoted) runs on the replaced list.
  if (parsed.msgType === 'interactive' && resolveMergedCard) {
    const cardNumberer = createImgNumberer();
    const merged = await resolveMergedCard(larkAppId, parsed.messageId, cardNumberer).catch(() => null);
    if (merged) {
      parsed.content = merged.text;
      return { ...parsed, ...evidence, resources: merged.resources, mergedStructuredContent: merged.structuredContent };
    }
  }
  return { ...parsed, ...evidence, resources };
}
