import { replyMessage } from '../im/lark/client.js';
import { markGroupContextCardPurpose } from '../im/lark/group-context-card.js';
import type { TakeoverExpiryNotice } from './takeover-queue-store.js';

/** Runtime-purpose cards are excluded from live, publication and history-based
 * group context by the existing projection. No ordinary outbound hook runs. */
export async function sendTakeoverNotice(
  target: Omit<TakeoverExpiryNotice, 'noticeId'>,
  text: string,
  uuid: string,
  signal: AbortSignal,
  reply: typeof replyMessage = replyMessage,
): Promise<string> {
  signal.throwIfAborted();
  const card = markGroupContextCardPurpose({
    schema: '2.0',
    body: { elements: [{ tag: 'markdown', content: text }] },
  }, 'runtime');
  return reply(target.appId, target.messageId, JSON.stringify(card), 'interactive',
    target.replyInThread, uuid, { chatId: target.chatId }, {
      singleAttempt: true, suppressHook: true,
      beforeWrite: () => signal.throwIfAborted(),
    });
}
