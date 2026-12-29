import { getQuotedMessageDetail, renderQuotedMessage, type ExpandMergeForwardFn, type ResolveMergedCardFn, type RenderedQuotedMessage } from './quoted-render.js';
import { mapHistoryReads } from './history-read.js';
import { withMessageReadContext } from '../im/lark/message-read-context.js';
import type { MessageResource } from '../im/lark/message-parser.js';
import type { ResourceDownloadRefusal } from '../core/session-manager.js';
import type { LarkAttachment } from '../types.js';

export interface QuotedDownloadSender {
  senderType?: string;
  senderId?: string;
  senderAppId?: string;
}

interface QuotedReadOptions {
  messageIds: string[];
  batch: boolean;
  raw: boolean;
  download: boolean;
  /** Remote session tools may only read messages in their current chat. */
  currentChatId?: string;
}

export type QuotedReadMessage = RenderedQuotedMessage & {
  attachments?: LarkAttachment[];
  needLogin?: boolean;
  attachmentRefusals?: ResourceDownloadRefusal[];
  cardJson?: unknown;
  rawContent?: string;
  attachmentDownloadSkipped?: boolean;
};

export async function assertMessageOriginsAllowed(
  items: unknown[], isChatBlocked?: (chatId: string | undefined) => boolean | Promise<boolean>,
) {
  if (!isChatBlocked) return;
  const origins = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== 'object' || !('chat_id' in item) || typeof item.chat_id !== 'string' || !item.chat_id) {
      throw Object.assign(new Error('Context Sharing: 无法确认消息来源群，拒绝读取原文或附件。请用户补充必要信息。'), { exitCode: 1 });
    }
    origins.add(item.chat_id);
  }
  for (const chatId of origins) {
    if (await isChatBlocked(chatId)) {
      throw Object.assign(new Error('Context Sharing: 该消息所在群不允许读取原文或下载附件。请用户补充必要信息。'), { exitCode: 1 });
    }
  }
}

export function currentChatOriginBlocker(
  currentChatId: string | undefined,
  fallback?: (chatId: string | undefined) => boolean | Promise<boolean>,
): ((chatId: string | undefined) => boolean | Promise<boolean>) | undefined {
  if (currentChatId === undefined) return fallback;
  return async chatId => chatId !== currentChatId || await fallback?.(chatId) === true;
}

export async function readQuotedMessages(
  appId: string,
  options: QuotedReadOptions,
  deps: {
    getMessageDetail: Parameters<typeof getQuotedMessageDetail>[2];
    expandMergeForward: ExpandMergeForwardFn;
    resolveMergedCard: ResolveMergedCardFn;
    downloadResources: (
      appId: string,
      messageId: string,
      resources: MessageResource[],
      sender?: QuotedDownloadSender,
    ) => Promise<{ attachments: LarkAttachment[]; needLogin?: boolean; refusals?: ResourceDownloadRefusal[] }>;
    decorate: (message: QuotedReadMessage) => Promise<unknown>;
    /** Authoritative per-chat policy check. When installed, every message and
     *  every merge-forward descendant must be allowed; a missing/unprovable
     *  real chat id fails closed. */
    isChatBlocked?: (chatId: string | undefined) => boolean | Promise<boolean>;
  },
) {
  return withMessageReadContext(async () => {
    const results = await mapHistoryReads(options.messageIds, async messageId => {
      try {
        const { detail, format } = await getQuotedMessageDetail(appId, messageId, deps.getMessageDetail);
        const rawMessage = detail?.items?.[0];
        if (!rawMessage) throw new Error(`未找到消息 ${messageId}`);
        if (options.currentChatId !== undefined && rawMessage.chat_id !== options.currentChatId) {
          throw Object.assign(new Error('botmux quoted refused: message is outside the current session chat'), { exitCode: 2 });
        }
        // Policy must cover the parent AND every merge-forward descendant
        // (the platform returns the whole flat descendant tree in detail.items)
        // BEFORE rendering/expansion/download. A descendant whose origin chat
        // cannot be proven fails closed too.
        await assertMessageOriginsAllowed(detail.items, currentChatOriginBlocker(options.currentChatId, deps.isChatBlocked));
        const message: QuotedReadMessage = await renderQuotedMessage(
          appId, rawMessage, deps.expandMergeForward, deps.resolveMergedCard, detail, undefined, format,
        );
        if (options.raw) {
          if (message.mergedStructuredContent !== undefined) {
            try { message.cardJson = JSON.parse(message.mergedStructuredContent); }
            catch { message.cardJson = message.mergedStructuredContent; }
          } else message.rawContent = rawMessage.body?.content ?? '';
        }
        delete message.mergedStructuredContent;
        if (message.resources.length) {
          if (options.download) {
            // Use the raw platform sender_type, not the display parser's
            // 'unknown' sentinel: a missing type must stay "unknown identity"
            // so resource policy keeps the human fallback (an absent type is
            // not proof of a non-human sender).
            const rawSenderType = rawMessage.sender?.sender_type ?? rawMessage.sender_type;
            const downloaded = await deps.downloadResources(appId, messageId, message.resources, {
              senderType: rawSenderType,
              senderId: message.senderId,
              senderAppId: rawMessage.sender?.app_id
                ?? (rawMessage.sender?.id_type === 'app_id' ? rawMessage.sender?.id : undefined)
                ?? rawMessage.sender_id?.app_id,
            });
            message.attachments = downloaded.attachments;
            if (downloaded.needLogin) message.needLogin = true;
            if (downloaded.refusals?.length) message.attachmentRefusals = downloaded.refusals;
          } else message.attachmentDownloadSkipped = true;
        }
        return { messageId, message: await deps.decorate(message) };
      } catch (error: any) {
        if (!options.batch) throw error;
        return { messageId, error: error.message ?? 'Message read failed' };
      }
    });
    return {
      messages: results.filter(result => result.error === undefined).map(result => result.message),
      errors: results.filter(result => result.error !== undefined).map(result => ({ messageId: result.messageId, error: result.error! })),
    };
  });
}
