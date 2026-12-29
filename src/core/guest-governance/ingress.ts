import type { SubstituteTriggerIdentity } from '../../types.js';
import { extractMessageTextForRouting, resolvePostBody, stripLeadingMentions } from '../../im/lark/message-parser.js';
import type { CardActionData } from '../../im/lark/card-handler.js';
import { discussionOnly, resolveGuestRole } from './identity.js';
import type { DecisionInput, PublicMessage } from './ledger.js';
import { publicText } from './policy.js';

interface LarkEvent {
  sender?: { sender_type?: string; sender_id?: { open_id?: string; app_id?: string }; tenant_key?: string };
  header?: { tenant_key?: string };
  message?: {
    message_type?: string; message_id?: string; chat_id?: string; chat_type?: string;
    mentions?: { name: string; key?: string }[];
    root_id?: string; parent_id?: string; create_time?: string; content?: string; forwarded?: boolean;
  };
}

export function senderEvidence(data: LarkEvent) {
  const { message, sender, header } = data;
  return {
    senderType: sender?.sender_type,
    openId: sender?.sender_id?.open_id,
    forwarded: !!sender?.sender_id?.app_id || message?.forwarded === true
      || ['merge_forward', 'forward', 'interactive'].includes(message?.message_type ?? ''),
    tenantMismatch: !!header?.tenant_key && !!sender?.tenant_key && header.tenant_key !== sender.tenant_key,
  };
}

export function directQuestion(message: LarkEvent['message']) {
  if (message?.message_type !== 'text' && message?.message_type !== 'post') return '';
  return stripLeadingMentions(extractMessageTextForRouting(message) ?? '', message.mentions).trim();
}

export function tieredRole(targets: readonly SubstituteTriggerIdentity[], data: LarkEvent, internal: boolean, question: string) {
  return resolveGuestRole(targets, { ...senderEvidence(data), discuss: discussionOnly(question) }, internal);
}

export function topicDecision(appId: string, data: LarkEvent): { id?: string; input: DecisionInput } | undefined {
  const m = data.message;
  if (m?.chat_type !== 'group' || m.message_type !== 'text' || !m.chat_id || !m.message_id || !m.root_id) return;
  let text;
  try { text = JSON.parse(m.content ?? '').text; } catch { return; }
  const match = typeof text === 'string' && /^\/(ok|reject|cancel)(?: +([a-f0-9-]{36}))?$/i.exec(text.trim());
  if (!match) return;
  const createdAt = Number(m.create_time);
  if (!Number.isSafeInteger(createdAt) || createdAt <= 0) return;
  const verb = match[1].toLowerCase();
  return { id: match[2], input: {
    ...senderEvidence(data), appId, chatId: m.chat_id, rootId: m.root_id, messageId: m.message_id, createdAt,
    decision: verb === 'ok' ? 'approve' : verb === 'reject' ? 'reject' : 'cancel',
  } };
}

export function cardDecision(appId: string, data: CardActionData): { id: string; input: DecisionInput } | undefined {
  const value = data.action?.value;
  const decision = value?.decision;
  const chatId = data.context?.open_chat_id;
  const card = data.context?.open_message_id ?? data.open_message_id;
  if (value?.action !== 'guest_task_decision' || typeof value.approvalId !== 'string' || !value.approvalId
      || typeof value.nonce !== 'string' || !value.nonce || !chatId || !card
      || !data.operator?.open_id || !['approve', 'reject', 'cancel'].includes(decision ?? '')) return;
  return { id: value.approvalId, input: {
    appId, openId: data.operator.open_id, senderType: 'user', chatId, card,
    nonce: value.nonce, decision: decision as DecisionInput['decision'],
  } };
}

// Keep visible labels only. Link destinations, at identities, embedded
// files, card payloads and formatting metadata never enter the public delta.
function postText(body: unknown): string {
  const { title, content } = resolvePostBody(body);
  const lines = content.filter(Array.isArray).map(row => row
    .filter(node => ['text', 'md', 'a'].includes(node?.tag) && typeof node.text === 'string')
    .map(node => node.text).join(''));
  return [typeof title === 'string' ? title : '', ...lines].filter(Boolean).join('\n');
}

/** Accept only visible, non-recalled text in the same conversation. Never
 * use transcript history, private cards, document links or sender claims. */
export function publicMessages(chatId: string, items: readonly any[]): PublicMessage[] {
  return items.flatMap(m => {
    if (m?.chat_id !== chatId || typeof m.message_id !== 'string' || m.deleted || m.recalled
        || !['text', 'post'].includes(m.msg_type) || m.is_private || m.visible_to_user_id || m.is_ephemeral) return [];
    try {
      const body = JSON.parse(m.body.content);
      const text = m.msg_type === 'post' ? postText(body) : body.text;
      if (typeof text !== 'string' || !text.trim()) return [];
      return [{ chatId, rootId: m.root_id || m.message_id, id: m.message_id,
        text: publicText(text).slice(0, 3000), visibility: 'public' as const }];
    } catch { return []; }
  });
}
