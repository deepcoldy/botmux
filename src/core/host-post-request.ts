import { z } from 'zod';
import { normalizeInteractiveCardInput } from './interactive-card-input.js';

import {
  GROUP_CHAT_ID, GROUP_SEND_REQUEST_ID, GROUP_SEND_CONTENT_MAX_BYTES,
  GROUP_SEND_BODY_MAX_BYTES, TOPIC_ROOT_ID, USER_OPEN_ID,
} from '../services/request-bound-group-send.js';

export const HOST_POST_PATH = '/api/host/post-message';
export const HOST_POST_MAX_TEXT_BYTES = GROUP_SEND_CONTENT_MAX_BYTES;
// JSON escaping can expand one text byte into six bytes.
export const HOST_POST_MAX_BODY_BYTES = GROUP_SEND_BODY_MAX_BYTES;

export const HOST_POST_MAX_RECALL_AFTER_SEC = 600;
export const hostPostUrgentMode = z.enum(['app', 'sms', 'phone']);

const postMessageFields = z.object({
  requestId: z.string().regex(GROUP_SEND_REQUEST_ID),
  larkAppId: z.string().regex(/^cli_[A-Za-z0-9_-]{1,128}$/),
  text: z.string().refine(text => text.trim() !== '' && Buffer.byteLength(text) <= HOST_POST_MAX_TEXT_BYTES),
  msgType: z.literal('interactive').optional(),
  urgent: hostPostUrgentMode.optional(),
  urgentUserOpenIds: z.array(z.string().regex(USER_OPEN_ID)).min(1).max(20).optional(),
  recallAfterSec: z.number().int().min(1).max(HOST_POST_MAX_RECALL_AFTER_SEC).optional(),
});

export const hostPostRequest = z.union([
  postMessageFields.extend({
    chatId: z.string().regex(GROUP_CHAT_ID),
    rootMessageId: z.string().regex(TOPIC_ROOT_ID).optional(),
    userOpenId: z.never().optional(),
  }).strict(),
  postMessageFields.extend({
    userOpenId: z.string().regex(USER_OPEN_ID),
    chatId: z.never().optional(),
    rootMessageId: z.never().optional(),
  }).strict(),
]).superRefine((value, ctx) => {
  if (value.urgentUserOpenIds && !value.urgent) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'urgentUserOpenIds requires urgent mode' });
  }
  if (value.urgent && value.chatId && (!value.urgentUserOpenIds || value.urgentUserOpenIds.length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'group/topic urgent requires urgentUserOpenIds' });
  }
});

/** Normalize only opted-in card input. Text is passed through byte for byte. */
export function hostPostContent(text: string, msgType?: 'interactive') {
  if (!msgType) return { ok: true as const, content: text };
  const result = normalizeInteractiveCardInput(text);
  return result.ok ? { ok: true as const, content: result.cardJson } : result;
}
