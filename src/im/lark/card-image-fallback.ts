import { fullWidthMermaidCard, omitReplyCardImages } from './md-card.js';
import { isLarkCardContentRejectionForTextFallback, markErrorWithPriorUncertainCardAttempt } from './card-text-fallback.js';
import { logger } from '../../utils/logger.js';
import type { ReplyImageState } from './reply-images.js';
import { LARK_CODE_CARD_CONTENT_REJECTED, messageHasLarkCode, isInvalidUserResourceLarkError } from './lark-errors.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** Require the specific card-image rejection, not merely HTTP 400 or
 * LARK_CODE_CARD_CONTENT_REJECTED (230099).
 * Accept both the SDK's Axios error and client.ts's flattened SDK error. */
function isInvalidImageKeyError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const data = isRecord(error.response) && isRecord(error.response.data)
    ? error.response.data : error;
  const message = typeof data.msg === 'string' ? data.msg
    : typeof error.message === 'string' ? error.message : '';
  return (data.code === LARK_CODE_CARD_CONTENT_REJECTED || messageHasLarkCode(message, LARK_CODE_CARD_CONTENT_REJECTED))
    && /\bErrCode:\s*200570\b/.test(message)
    && /card contains invalid image keys/i.test(message);
}

/** A width rejection does not invalidate the upload. Retry the same provider
 * operation once, without columns, only after an unambiguous card refusal. */
export async function replyWithMermaidWidthFallback<T>(
  content: string,
  send: (body: string) => Promise<T>,
  state: ReplyImageState = { omitImages: false },
  persistFullWidth?: (content: string) => void,
): Promise<T> {
  if (state.mermaidFullWidth) return send(fullWidthMermaidCard(content));
  try {
    return await send(content);
  } catch (error) {
    if (state.hadUncertainCardAttempt || state.mermaidFullWidth || state.omitImages
      || !isLarkCardContentRejectionForTextFallback(error)
      || isInvalidImageKeyError(error) || isInvalidUserResourceLarkError(error)) throw error;
    const fallback = fullWidthMermaidCard(content);
    if (fallback === content) throw error;
    // No await, logging, ownership check or second dispatch before the durable choice.
    // A failed checkpoint must prevent sending an unrecorded variant.
    persistFullWidth?.(fallback);
    state.mermaidFullWidth = true;
    logger.warn('Mermaid card layout rejected; retrying with full-width Markdown images');
    return send(fallback);
  }
}

/** Apply exactly the layout already selected for this turn, including on recovery. */
export function applyImageFallback(content: string, state: { mermaidFullWidth?: boolean; omitImages?: boolean }): string {
  const body = state.mermaidFullWidth ? fullWidthMermaidCard(content) : content;
  return state.omitImages ? omitReplyCardImages(body) : body;
}

/** A definitive rejection has no accepted message to duplicate. Retry once
 * with image descriptions, through the same fenced sender and stable UUID.
 * Remember this downgrade across the caller's transient-error retries. */
export async function replyWithImageFallback<T>(
  content: string,
  msgType: string | undefined,
  send: (content: string) => Promise<T>,
  state: ReplyImageState = { omitImages: false },
  options?: { widthHandledByTransport: boolean },
): Promise<T> {
  if (msgType !== 'interactive') return send(content);
  if (state.omitImages) return send(applyImageFallback(content, state));
  try {
    // Journals must downgrade the exact frozen transport, not a freshly rendered proposal.
    if (options?.widthHandledByTransport) return await send(content);
    return await replyWithMermaidWidthFallback(content, send, state);
  } catch (error) {
    if (state.hadUncertainCardAttempt && (state.mermaidFullWidth || fullWidthMermaidCard(content) !== content)) {
      markErrorWithPriorUncertainCardAttempt(error);
      throw error;
    }
    if (!isInvalidImageKeyError(error)) throw error;
    const current = applyImageFallback(content, state);
    const fallback = omitReplyCardImages(current);
    if (fallback === current) throw error;
    state.omitImages = true;
    logger.warn('Reply card image keys rejected; retrying with image descriptions');
    return send(fallback);
  }
}
