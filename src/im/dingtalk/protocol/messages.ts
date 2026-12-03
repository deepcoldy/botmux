import type { DingtalkIdentity, DingtalkInboundMessage } from './types.js';

const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024
  && !/[\u0000-\u001f\u007f]/.test(value);
export const isDingtalkId = id;

/** Exact hosts, no userinfo/alternate ports/fragments or suffix matching. */
export function safeSessionWebhook(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash
      && (!url.port || url.port === '443')
      && ['oapi.dingtalk.com', 'api.dingtalk.com'].includes(url.hostname)) return url.href;
  } catch { /* invalid input is not a diagnostic containing the input */ }
}

/** Only authenticated Stream callback data may reach this normalizer. */
export function normalizeDingtalkMessage(
  input: unknown,
  identity: DingtalkIdentity,
): DingtalkInboundMessage | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const m = input as Record<string, unknown>;
  if (![m.msgId, m.senderStaffId, m.conversationId, m.robotCode, m.chatbotCorpId].every(id)
    || m.chatbotCorpId !== identity.corpId || m.robotCode !== identity.robotCode
    || (m.senderCorpId !== undefined && m.senderCorpId !== identity.corpId)
    || !['1', '2'].includes(String(m.conversationType))
    || (String(m.conversationType) === '2' && m.isInAtList !== true)) return;
  const text = m.text && typeof m.text === 'object' ? (m.text as { content?: unknown }).content : undefined;
  if (m.msgtype === 'text' && (typeof text !== 'string' || Buffer.byteLength(text) > 64 * 1024)) return;
  return {
    messageId: m.msgId as string,
    userId: m.senderStaffId as string,
    msgType: m.msgtype === 'text' ? 'text' : 'unsupported',
    text: m.msgtype === 'text' ? text as string : '',
    target: {
      chatType: String(m.conversationType) === '1' ? 'single' : 'group',
      corpId: identity.corpId,
      conversationId: m.conversationId as string,
      senderStaffId: m.senderStaffId as string,
      robotCode: identity.robotCode,
      sessionWebhook: safeSessionWebhook(m.sessionWebhook),
      sessionWebhookExpiredTime: typeof m.sessionWebhookExpiredTime === 'number'
        && Number.isFinite(m.sessionWebhookExpiredTime) ? m.sessionWebhookExpiredTime : undefined,
    },
  };
}

/** Strip a mention only when the remainder is a command this gateway owns. */
export function dingtalkCommandText(
  message: DingtalkInboundMessage,
  handles: (head: string) => boolean,
): string {
  const original = message.text;
  const trimmed = original.trim();
  const candidate = message.target.chatType === 'group'
    ? trimmed.replace(/^(?:@\S+[\s\u200b]+)+/u, '').trimStart() : trimmed;
  const head = candidate.split(/\s/, 1)[0].toLowerCase();
  return /^\/[a-z][\w-]*$/i.test(head) && handles(head) ? candidate : original;
}
