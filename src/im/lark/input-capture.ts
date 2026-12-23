import { extractAuthoredMessageText, parseEventMessage, resolvePostBody, stripLeadingMentions } from './message-parser.js';
import { isCallbackUrl } from '../../utils/user-token.js';
import { parseTopicHeader } from '../../core/topic-header.js';
import type { InputCaptureRuntime } from '../../core/plugins/input-capture/runtime.js';
import type { CaptureAttachment } from '../../core/plugins/input-capture/attachments.js';
import { containsTraeLoginSecret } from '../../services/trae-login-message.js';

/** Synchronous pre-ACK path. Only exact raw message anchors enter the journal;
 * command / callback routing stays with the existing dispatcher. Attachments
 * enter only explicitly subscribed bindings, as durable resource references. */
export function captureInboundText(data: any, runtime: InputCaptureRuntime,
  knownBot: (openId: string) => boolean,
  p2pReplyFoldsToChat: (chatId: string, rootId: string) => boolean = () => false): boolean {
  // The marker is non-sensitive and survives Inbox persistence. Check it before
  // even parsing: an already-redacted copy is just as ineligible as the raw event.
  if (data?.__protectedResultRedacted === true || containsTraeLoginSecret(data)) return false;
  const message = data?.message;
  if (data?.sender?.sender_type !== 'user' || !message || !['text', 'post', 'image', 'file', 'audio', 'media', 'merge_forward'].includes(message.message_type)
    || (message.root_id && !/^om_[A-Za-z0-9_-]+$/.test(message.root_id))
    || (message.thread_id && !/^omt_[A-Za-z0-9_-]{1,196}$/.test(message.thread_id))
    || message.root_id && message.root_id === message.message_id) return false;
  const { parsed, resources, data: redactedData } = parseEventMessage(data);
  // Capture is a persistence/delivery boundary, not a reader that may fall back
  // to the raw event. A redacted input is intentionally ineligible: its original
  // post/audio/media content and resource keys must never enter the journal.
  if (redactedData !== data) return false;
  if (parsed.senderType === 'app' || parsed.senderType === 'bot'
    || !parsed.senderId || knownBot(parsed.senderId)) return false;
  const attachments: CaptureAttachment[] = resources.map(resource => ({
    messageId: resource.messageId ?? parsed.messageId, type: resource.type === 'video' ? 'media' : resource.type, key: resource.key,
  }));
  try {
    if (['audio', 'media'].includes(message.message_type)) {
      const key = JSON.parse(message.content).file_key;
      if (!attachments.some(ref => ref.type === message.message_type && ref.key === key)) attachments.push({ messageId: parsed.messageId, type: message.message_type, key });
    }
    if (message.message_type === 'merge_forward') attachments.push({ messageId: parsed.messageId, type: 'merge_forward', key: parsed.messageId });
    if (message.message_type === 'post') {
      for (const paragraph of resolvePostBody(JSON.parse(message.content)).content) {
        for (const node of Array.isArray(paragraph) ? paragraph : [paragraph]) {
          if (node?.tag === 'media' && node.file_key && !attachments.some(ref => ref.type === 'media' && ref.key === node.file_key)) {
            attachments.push({ messageId: parsed.messageId, type: 'media', key: node.file_key });
          }
        }
      }
    }
  } catch { return false; }
  if (!['text', 'post'].includes(message.message_type) && !attachments.length) return false;
  const text = attachments.length ? extractAuthoredMessageText(message.message_type, message.content, message.mentions) : parsed.content;
  const command = stripLeadingMentions(text.trim(), parsed.mentions).trim();
  if (!command && !attachments.length || command.startsWith('/') || isCallbackUrl(command)
    || parseTopicHeader(command) !== null) return false;
  const anchor = message.root_id || (message.thread_id ? runtime.resolveThreadAnchor({
    messageId: parsed.messageId, chatId: message.chat_id, senderOpenId: parsed.senderId, threadId: message.thread_id,
  }) : message.chat_id);
  if (!anchor) return false;
  const input = { messageId: parsed.messageId, chatId: message.chat_id, senderOpenId: parsed.senderId,
    memberUnionId: parsed.senderUnionId, sentAt: Number(message.create_time), text, ...(attachments.length ? { attachments } : {}), botSender: false };
  if (runtime.capture({ ...input, ...(message.thread_id ? { threadId: message.thread_id } : {}), anchor })) return true;
  // Lark's quote bubble sets root_id without thread_id. Routing treats such a message as top-level
  // (decideRouting), so when no binding claims the quoted message itself, a chat-anchored binding
  // gets it — otherwise a quote-reply in a captured chat would fall through to the bound session.
  // A DM reply also carries thread_id, but p2p chat mode routes it to the chat session as well.
  if (message.root_id && anchor !== message.chat_id && (!message.thread_id
    || message.chat_type === 'p2p' && p2pReplyFoldsToChat(message.chat_id, message.root_id))) {
    return runtime.capture({ ...input, anchor: message.chat_id });
  }
  return false;
}
