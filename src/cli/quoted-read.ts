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
    /** Authoritative per-message policy check against the message's REAL chat.
     *  Session selection alone cannot bound a global message id to its origin. */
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
        if (deps.isChatBlocked && await deps.isChatBlocked(rawMessage.chat_id)) {
          // Refuse on the message's true origin chat, not the --session-id
          // target: a progress-mode group's raw text/attachments must never be
          // returned to an unverified client via a non-blocked sibling session.
          throw Object.assign(new Error('Context Sharing: 该消息所在群为进度模式，无法读取原文或下载附件。请用户补充必要信息。'), { exitCode: 1 });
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
