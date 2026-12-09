import type { WecomInboundMessage, WecomAttachment, WecomCardEvent } from './types.js';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value !== null && typeof value === 'object' ? value as ObjectValue : {};
const string = (value: unknown): string => typeof value === 'string' ? value : '';
function content(body: ObjectValue): {text: string; attachments: WecomAttachment[]} {
  const attachments: WecomAttachment[] = [];
  const texts: string[] = [];
  const items = body.msgtype === 'mixed' ? object(body.mixed).msg_item : [body];
  if (Array.isArray(items)) for (const raw of items) {
    const item = object(raw);
    if (item.msgtype === 'text' || item.msgtype === 'voice') texts.push(string(object(item[string(item.msgtype)]).content));
    if (item.msgtype === 'image' || item.msgtype === 'file') {
      const type = item.msgtype;
      const media = object(item[type]);
      if (string(media.url)) attachments.push({type, url: string(media.url), ...(string(media.aeskey) ? {aesKey: string(media.aeskey)} : {})});
    }
  }
  return {text: texts.join('\n'), attachments};
}
export function normalizeWecomMessage(raw: unknown, requestId: string): WecomInboundMessage | undefined {
  const body = object(raw);
  const messageId = string(body.msgid), userId = string(object(body.from).userid);
  const chatType = body.chattype;
  const conversationId = chatType === 'single' ? userId : string(body.chatid);
  if (!messageId || !userId || !conversationId || !requestId || (chatType !== 'single' && chatType !== 'group')) return;
  const parsed = content(body);
  const quote = object(body.quote);
  return {messageId, userId, conversationId, chatType, ...parsed, replyContext: {requestId},
    ...(string(quote.msgtype) ? {quote: quoteOf(quote)} : {})};
}

function quoteOf(quote: ObjectValue): NonNullable<WecomInboundMessage['quote']> {
  const parsed = content(quote);
  return {type: string(quote.msgtype), text: parsed.text, ...(parsed.attachments.length ? {attachments: parsed.attachments} : {})};
}

/**
 * A template card click. The platform's callback documentation nests the click
 * in `event.template_card_event` (`task_id`, `event_key`, and for a vote /
 * multiple-choice card `selected_items.selected_item[]`) next to
 * `event.eventtype`; the official Node SDK's types put `task_id` and
 * `event_key` on `event` itself. Either is read, the nested one first.
 */
export function normalizeWecomCardEvent(raw: unknown, requestId: string, botId: string, now = Date.now()): WecomCardEvent | undefined {
  const body = object(raw), event = object(body.event);
  if (event.eventtype !== 'template_card_event' || body.aibotid !== botId) return;
  const nested = object(event.template_card_event);
  const click = string(nested.task_id) ? nested : event;
  const messageId = string(body.msgid), userId = string(object(body.from).userid), taskId = string(click.task_id), eventKey = string(click.event_key);
  const chatType = body.chattype ?? 'single';
  const conversationId = chatType === 'single' ? userId : string(body.chatid);
  if (!messageId || !userId || !taskId || !eventKey || !requestId || !conversationId || (chatType !== 'single' && chatType !== 'group')) return;
  const selectedItems = selectedCardItems(click.selected_items ?? nested.selected_items ?? event.selected_items);
  return { messageId, botId, userId, taskId, eventKey, requestId, chatType, conversationId, receivedAt: now,
    ...(selectedItems.length ? { selectedItems } : {}) };
}

/** A list field that XML-to-JSON conversion may give as a single value when it holds one item. */
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
}

function selectedCardItems(raw: unknown): NonNullable<WecomCardEvent['selectedItems']> {
  return list(object(raw).selected_item).flatMap(rawItem => {
    const item = object(rawItem);
    const questionKey = string(item.question_key);
    // The platform's field tables spell it `optionids.optionid`, its JSON
    // examples `option_ids.option_id`.
    const ids = object(item.option_ids ?? item.optionids);
    const optionIds = list(ids.option_id ?? ids.optionid).filter((id): id is string => typeof id === 'string');
    return questionKey ? [{ questionKey, optionIds }] : [];
  });
}
