import { getQuotedMessageDetail, renderQuotedMessage, type ExpandMergeForwardFn, type ResolveMergedCardFn, type RenderedQuotedMessage } from './quoted-render.js';
import { mapHistoryReads } from './history-read.js';
import { withMessageReadContext } from '../im/lark/message-read-context.js';
import type { MessageResource } from '../im/lark/message-parser.js';
import type { LarkAttachment } from '../types.js';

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
  cardJson?: unknown;
  rawContent?: string;
  attachmentDownloadSkipped?: boolean;
};

export async function readQuotedMessages(
  appId: string,
  options: QuotedReadOptions,
  deps: {
    getMessageDetail: Parameters<typeof getQuotedMessageDetail>[2];
    expandMergeForward: ExpandMergeForwardFn;
    resolveMergedCard: ResolveMergedCardFn;
    downloadResources: (appId: string, messageId: string, resources: MessageResource[]) => Promise<{ attachments: LarkAttachment[]; needLogin?: boolean }>;
    decorate: (message: QuotedReadMessage) => Promise<unknown>;
    /** Authoritative per-chat policy check. When installed, every message and
     *  every merge-forward descendant must be allowed; a missing/unprovable
     *  real chat id fails closed. */
    isChatBlocked?: (chatId: string | undefined) => boolean | Promise<boolean>;
  },
) {
  const assertChatAllowed = async (chatId: unknown): Promise<void> => {
    if (!deps.isChatBlocked) return;
    // The policy is installed by the CLI. An unprovable origin chat must not
    // be treated as an allowed non-progress group.
    if (typeof chatId !== 'string' || !chatId) {
      throw Object.assign(new Error('Context Sharing: 无法确认消息来源群，拒绝读取原文或附件。请用户补充必要信息。'), { exitCode: 1 });
    }
    if (await deps.isChatBlocked(chatId)) {
      throw Object.assign(new Error('Context Sharing: 该消息所在群为进度模式，无法读取原文或下载附件。请用户补充必要信息。'), { exitCode: 1 });
    }
  };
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
        await assertChatAllowed(rawMessage.chat_id);
        for (const item of Array.isArray(detail?.items) ? detail.items : []) {
          if (!item || typeof item !== 'object') continue;
          const record = item as Record<string, unknown>;
          // Renderable merge-forward nodes can be keyed by upper_message_id and
          // may omit their own message_id; authorize every message-like node.
          const messageLike = 'message_id' in record || 'upper_message_id' in record
            || 'root_id' in record || 'msg_type' in record || 'message_type' in record;
          if (messageLike) await assertChatAllowed(record.chat_id);
        }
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
            const downloaded = await deps.downloadResources(appId, messageId, message.resources);
            message.attachments = downloaded.attachments;
            if (downloaded.needLogin) message.needLogin = true;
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
