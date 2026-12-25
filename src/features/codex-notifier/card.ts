import type { CodexTaskCompletedEvent, CodexTaskStatus } from './types.js';
import { canOpenCodexAppThread, isCodexAppThreadId } from './app-opener.js';
import { codexNotifierMessageUuid } from './event.js';
import {
  buildCardBodyElements,
  fitChartsToCardBudget,
  stripCardMarkdownImages,
} from '../../im/lark/md-card.js';
import {
  TURN_REPLY_CARD_MAX_BYTES,
  turnReplyCardRequestBytes,
} from '../../im/lark/turn-reply-card-size.js';

const STATUS_META: Record<CodexTaskStatus, { label: string; template: string; title: string }> = {
  completed: { label: '已完成', template: 'green', title: '🤖 BotMux：💬 Codex 任务完成了，快来看看～' },
  failed: { label: '失败', template: 'red', title: '🤖 BotMux：⚠️ Codex 任务失败了' },
  cancelled: { label: '已取消', template: 'orange', title: '🤖 BotMux：⏹️ Codex 任务已取消' },
};
function safeSingleLine(value: string, maxLength: number): string {
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(normalized);
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join('')}…` : normalized;
}

/** Legacy `div/plain_text lines: 30` preview ceiling; the Markdown widget has
 * no client-side line clamp, so keep a bounded height for long replies. */
const PREVIEW_MAX_LINES = 30;

function withTruncationMarker(text: string): string {
  // Blank line keeps the marker outside a table row / code fence / list item;
  // otherwise the renderer absorbs it into a cell or block and hides it.
  return `${text.trimEnd()}\n\n…`;
}

function safeMultiline(value: string, maxLength: number): string {
  let normalized = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  let truncated = false;
  const chars = Array.from(normalized);
  if (chars.length > maxLength) {
    // Reserve code points for the "\n\n…" marker.
    normalized = chars.slice(0, Math.max(0, maxLength - 3)).join('');
    truncated = true;
  }
  const lines = normalized.split('\n');
  if (lines.length > PREVIEW_MAX_LINES) {
    normalized = lines.slice(0, PREVIEW_MAX_LINES).join('\n');
    truncated = true;
  }
  return truncated ? withTruncationMarker(normalized) : normalized;
}

function escapeMarkdownText(value: string): string {
  return value.replace(/[\\`*_\[\]\(\)<>@~]/g, '\\$&');
}

const BUDGET_DUMMY_RECEIVE_ID = 'ou_'.padEnd(35, '0');

function sanitizeCompletionPreviewMarkdown(value: string): string {
  const withoutMentions = value
    .replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, '[mention]')
    .replace(/<at\b[^>]*>/gi, '[mention]');
  return stripCardMarkdownImages(withoutMentions).trim();
}

function buildCompletionBodyElements(markdown: string): Array<Record<string, unknown>> {
  if (!markdown) return [];
  const rendered = buildCardBodyElements(markdown, undefined, 'disabled') as Array<Record<string, unknown>>;
  if (rendered.length === 0) return [];
  const [first, ...rest] = rendered;
  const styledFirst: Record<string, unknown> = {
    ...first,
    ...(!first.element_id ? { element_id: 'main_content' } : {}),
    margin: typeof first.margin === 'string' ? first.margin : '4px 0px 0px 0px',
  };
  return [
    { tag: 'hr' },
    { tag: 'markdown', content: '📝 **AI 回复**' },
    styledFirst,
    ...rest,
  ];
}

function assembleCompletionCard(
  meta: { template: string; title: string },
  prefixElements: Array<Record<string, unknown>>,
  bodyElements: Array<Record<string, unknown>>,
  suffixElements: Array<Record<string, unknown>>,
  messageUuid: string,
): { serialized: string; fits: boolean } {
  const card = {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'fill' },
    header: {
      template: meta.template,
      title: { tag: 'plain_text', content: meta.title },
    },
    body: {
      direction: 'vertical',
      elements: [...prefixElements, ...bodyElements, ...suffixElements],
    },
  };
  fitChartsToCardBudget(card, { reserveBytes: 0 });
  const serialized = JSON.stringify(card);
  const fits = turnReplyCardRequestBytes(serialized, BUDGET_DUMMY_RECEIVE_ID, messageUuid) <= TURN_REPLY_CARD_MAX_BYTES;
  return { serialized, fits };
}

/**
 * 构建不含终端链接或写令牌的完成通知卡。接管回调只携带 eventId，服务端据账本取真实事件。
 */
export function buildCodexCompletionCard(
  event: CodexTaskCompletedEvent,
  options: { platform?: NodeJS.Platform } = {},
): string {
  const meta = STATUS_META[event.status];
  const isSideConversation = event.conversationKind === 'side';
  const canOpenApp = !isSideConversation
    && event.clientSurface === 'codex-app'
    && isCodexAppThreadId(event.threadId)
    && canOpenCodexAppThread(event.threadId, options.platform);
  const clientLabel = event.clientSurface === 'codex-app'
    ? isSideConversation ? 'Codex App Side Chat' : 'Codex App'
    : event.clientSurface === 'codex-cli'
    ? 'Codex CLI'
    : 'Codex App/CLI';
  const project = safeSingleLine(event.cwd.split(/[\\/]/).filter(Boolean).pop() ?? 'Codex App', 80);
  const nativeTitle = safeSingleLine(event.title ?? '', 180);
  const conversationTitle = nativeTitle.startsWith(`${project} · `)
    ? nativeTitle
    : nativeTitle && nativeTitle !== project
    ? `${project} · ${nativeTitle}`
    : nativeTitle || project;
  const finalPreview = sanitizeCompletionPreviewMarkdown(safeMultiline(event.finalPreview ?? '', 6500));
  const prefixElements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: `💬 **会话名**: ${escapeMarkdownText(conversationTitle)}`,
    },
    {
      tag: 'markdown',
      content: `Agent: \`Codex\`；载体: \`${clientLabel}\`；状态: \`${meta.label}\``,
      margin: '4px 0px 0px 0px',
    },
  ];
  const actionColumns: Array<Record<string, unknown>> = [];
  if (!isSideConversation) {
    actionColumns.push({
      tag: 'column',
      width: 'auto',
      elements: [{
        tag: 'button',
        type: 'primary',
        text: { tag: 'plain_text', content: '在飞书中继续处理' },
        behaviors: [{
          type: 'callback',
          value: { action: 'codex_notifier_continue', event_id: event.eventId },
        }],
      }],
    });
  }
  if (canOpenApp) {
    actionColumns.push({
      tag: 'column',
      width: 'auto',
      elements: [{
        tag: 'button',
        type: 'default',
        text: { tag: 'plain_text', content: '打开 Codex App ↗' },
        behaviors: [{
          type: 'callback',
          value: { action: 'codex_notifier_open_app', event_id: event.eventId },
        }],
      }],
    });
  }

  const suffixElements: Array<Record<string, unknown>> = [];
  if (actionColumns.length > 0) {
    suffixElements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '8px',
      margin: '8px 0px 0px 0px',
      columns: actionColumns,
    });
  }
  suffixElements.push({
      tag: 'markdown',
      text_size: 'notation',
      content: isSideConversation
        ? '🤖 Side Chat 是临时会话；BotMux 会同步结果，但暂不提供接管或回到原会话。'
        : canOpenApp
        ? '🤖 点击后会请求运行 BotMux 的 Mac 打开原 Codex App 会话。'
        : '🤖 BotMux 已同步任务结果；请先点击按钮接管，再回复卡片话题继续对话。',
      margin: '4px 0px 0px 0px',
    });

  const messageUuid = codexNotifierMessageUuid(event.eventId);
  const fullBody = buildCompletionBodyElements(finalPreview);
  const fullAttempt = assembleCompletionCard(meta, prefixElements, fullBody, suffixElements, messageUuid);
  if (fullAttempt.fits || !finalPreview) {
    return fullAttempt.serialized;
  }

  // Rendered tables/structures can expand beyond Feishu's 30KB card request limit;
  // shrink the preview markdown to the longest prefix that fits the wire budget.
  // The length/line cap may already append the "\n\n…" marker; search the content
  // without it so every attempt appends exactly one marker.
  const searchPreview = finalPreview.replace(/\n\n…$/, '');
  const chars = Array.from(searchPreview);
  let lo = 0;
  let hi = chars.length - 1;
  let best = assembleCompletionCard(meta, prefixElements, [], suffixElements, messageUuid).serialized;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    // Blank line separates the marker from a table's final row (or an unclosed
    // fence/list item), otherwise the renderer absorbs it into the last cell
    // or code block and the truncation notice disappears from the card.
    const truncated = mid > 0 ? `${chars.slice(0, mid).join('').trimEnd()}\n\n…` : '';
    const attempt = assembleCompletionCard(
      meta,
      prefixElements,
      buildCompletionBodyElements(truncated),
      suffixElements,
      messageUuid,
    );
    if (attempt.fits) {
      best = attempt.serialized;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * 构建回调完成后的 V2 结果卡，确保可安全替换原始完成通知卡。
 */
export function buildCodexNotifierResultCard(
  title: string,
  content: string,
  template: 'blue' | 'green' | 'red',
): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template,
      title: { tag: 'plain_text', content: title },
    },
    body: {
      direction: 'vertical',
      elements: [{
        tag: 'markdown',
        content: escapeMarkdownText(content),
      }],
    },
  };
}
