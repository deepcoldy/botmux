// 话题内任务与子会话进度概要（嵌入飞书 Card 2.0 流式卡与统一回复卡）。
//
// 视觉约束（对齐用户审阅结论）：
//   1. 保持极简、人类易读、低认知负担：不使用彩色底板容器、不刷 Emoji、中文不加删除线。
//   2. 整块至多 1 个 <text_tag> 胶囊表达汇总进度（如「进行中 · 2/4」）。
//   3. 步骤超过 6 步时自动折叠前序连续已完成项（「✓ 已完成前 N 步」），保留紧邻上下文。
//   4. 子话题 / 原生 Subagent 使用「├─ / └─」层级缩进，子话题支持点击直达飞书话题。
//   5. 统一回复卡终态且全部完成时自动收起为 1 行灰底 collapsible_panel（expanded: false）。
import {
  isTaskProgressChildSettled,
  isTaskProgressSettled,
  type SessionTaskProgressSnapshot,
  type TaskProgressChildItem,
} from '../../services/session-task-progress.js';
import { redactLocalEndpointSpans, sanitizeLocalAddressText } from './local-address-policy.js';
import type { OpenTodos, TodoItem } from '../../services/todo-state.js';
import { repairCardStrongPunctuation } from './card-strong-punctuation.js';
import { stripCardMarkdownImages } from './md-card.js';

import {
  TASK_PROGRESS_TURN_ELEMENT_ID,
  TASK_PROGRESS_STREAM_ELEMENT_ID,
} from './task-progress-element-id.js';

// Re-exported so existing importers (and tests) keep importing the ids and
// predicate from the renderer module; the dependency-free home is
// task-progress-element-id.ts for the low-level text extractors.
export * from './task-progress-element-id.js';

const MAX_INLINE_STEPS_BEFORE_FOLD = 6;

/** Plain text only. The only prose inputs are plan labels and public updates,
 * never thinking, command arguments, tool output or the original prompt. */
export function codexProgressSummary(todos: OpenTodos | null | undefined, notes: readonly string[], en: boolean): string | undefined {
  const line = (raw: string) => {
    const prose = stripCardMarkdownImages(raw.replace(/```[\s\S]*?(?:```|$)/g, ' ')
      .replace(/!\[[^\]\n]*\]\([^\n)]*\)/g, ' ')
      .replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, ' ').replace(/<[^>]*>/g, ' '));
    const clean = sanitizeLocalAddressText(redactLocalEndpointSpans(prose, '…'))
      .replace(/\s+/g, ' ').trim();
    const chars = Array.from(clean);
    return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : clean;
  };
  if (todos?.total) {
    const rows: string[] = [];
    for (const status of ['completed', 'in_progress', 'pending'] as const) {
      const items = todos.items.filter(item => item.status === status);
      const chosen = status === 'completed' ? items.slice(-2) : items.slice(0, status === 'in_progress' ? 2 : 1);
      for (const item of chosen) {
        const label = line(item.text);
        if (!label) continue;
        const icon = item.failed ? '✕' : status === 'completed' ? '✓' : status === 'in_progress' ? '▶' : '○';
        rows.push(`${icon} ${label}`);
      }
    }
    if (rows.length) return [`${en ? 'Plan · completed' : '本轮计划 · 已完成'} ${todos.done}/${todos.total}`, ...rows].join('\n');
  }
  const recent: string[] = [];
  for (let i = notes.length - 1; i >= 0 && recent.length < 3; i--) {
    const text = line(notes[i]!);
    if (text && !recent.includes(text)) recent.unshift(text);
  }
  return recent.length ? [en ? 'Recent progress' : '本轮进展', ...recent.map(text => '• ' + text)].join('\n') : undefined;
}

function escapeCardInline(raw: string): string {
  return stripCardMarkdownImages(raw.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, '[mention]'))
    .replace(/\r?\n+/g, ' ')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/~~/g, '\\~\\~')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .trim();
}

function escapeLinkLabel(raw: string): string {
  return escapeCardInline(raw).replace(/\\\[/g, '（').replace(/\\\]/g, '）');
}

function renderTodoRow(item: TodoItem): string {
  const text = escapeCardInline(item.text);
  if (item.failed) {
    return `<font color='red'>✕</font> <font color='red'>${text}</font>`;
  }
  if (item.status === 'completed') {
    return `<font color='green'>✓</font> <font color='grey'>${text}</font>`;
  }
  if (item.status === 'in_progress') {
    const bolded = repairCardStrongPunctuation(`**${text.replace(/\*\*/g, '')}**`);
    return `<font color='blue'>●</font> ${bolded}`;
  }
  return `<font color='grey'>○ ${text}</font>`;
}

function renderTodoLines(items: readonly TodoItem[], en: boolean): string[] {
  if (items.length === 0) return [];
  if (items.length > MAX_INLINE_STEPS_BEFORE_FOLD) {
    let leadingDone = 0;
    while (leadingDone < items.length && items[leadingDone]!.status === 'completed' && !items[leadingDone]!.failed) {
      leadingDone++;
    }
    // Fold early completed items when at least 3 are done, keeping 1 immediate completed item for context
    // unless all items are completed (in which case keep the last 2 completed items).
    const keepCompletedContext = leadingDone === items.length ? 2 : 1;
    const foldCount = leadingDone - keepCompletedContext;
    if (foldCount >= 2) {
      const foldedLine = en
        ? `<font color='grey'>✓ Completed first ${foldCount} steps</font>`
        : `<font color='grey'>✓ 已完成前 ${foldCount} 步</font>`;
      return [foldedLine, ...items.slice(foldCount).map(renderTodoRow)];
    }
  }
  return items.map(renderTodoRow);
}

function childSymbol(state: TaskProgressChildItem['state']): string {
  switch (state) {
    case 'done':
      return "<font color='green'>✓</font>";
    case 'failed':
      return "<font color='red'>✕</font>";
    case 'reported':
      return "<font color='grey'>✓</font>";
    case 'waiting':
      return "<font color='orange'>●</font>";
    case 'closed':
      return "<font color='grey'>○</font>";
    case 'running':
    case 'dispatched':
    default:
      return "<font color='blue'>●</font>";
  }
}

function childStateHint(state: TaskProgressChildItem['state'], en: boolean): string | undefined {
  if (state === 'waiting') return en ? 'waiting' : '等待反馈';
  if (state === 'failed') return en ? 'failed' : '失败';
  if (state === 'reported') return en ? 'reported' : '已回报';
  if (state === 'dispatched') return en ? 'dispatched' : '已派发';
  return undefined;
}

function renderChildRow(child: TaskProgressChildItem, isLast: boolean, en: boolean): string {
  const branch = isLast ? '└─' : '├─';
  const symbol = childSymbol(child.state);
  const rawTitle = child.title.trim() || (en ? 'Subtask' : '子任务');
  const titlePart = child.kind === 'subtopic' && child.url
    ? `[${escapeLinkLabel(rawTitle)}](${child.url})`
    // Failed rows stay fully legible (red ✕ / 失败 hint already mark them);
    // only the successful/neutral terminal rows recede to grey.
    : isTaskProgressChildSettled(child) && child.state !== 'failed'
      ? `<font color='grey'>${escapeCardInline(rawTitle)}</font>`
      : escapeCardInline(rawTitle);

  const metaParts: string[] = [];
  if (child.assignee?.trim()) metaParts.push(escapeCardInline(child.assignee.trim()));
  if (child.todos && child.todos.total > 0) metaParts.push(`${child.todos.done}/${child.todos.total}`);
  const stateHint = childStateHint(child.state, en);
  if (stateHint) metaParts.push(stateHint);

  const metaSuffix = metaParts.length > 0
    ? ` <font color='grey'>· ${metaParts.join(' · ')}</font>`
    : '';
  return `<font color='grey'>${branch}</font> ${symbol} ${titlePart}${metaSuffix}`;
}

function summaryMeta(
  progress: SessionTaskProgressSnapshot,
  en: boolean,
): { tagColor: 'blue' | 'green' | 'red' | 'grey'; tagText: string; collapsedTitle: string } {
  const todos = progress.todos;
  const children = progress.children;
  const hasFailure = (todos?.items.some(i => i.failed) ?? false) || children.some(c => c.state === 'failed');
  const settled = isTaskProgressSettled(progress);

  const settledChildren = children.filter(isTaskProgressChildSettled).length;
  const childRatio = `${settledChildren}/${children.length}`;
  const reportedChildren = children.filter(c => c.state === 'reported').length;
  if (reportedChildren > 0 && !hasFailure) {
    const label = reportedChildren === settledChildren
      ? (en ? 'Reported' : '已回报')
      : (en ? 'Finished' : '已结束');
    const childSummary = `${label} · ${childRatio}`;
    const tagText = todos && todos.total > 0
      ? `${en ? 'Steps' : '步骤'} ${todos.done}/${todos.total} · ${childSummary}`
      : childSummary;
    return { tagColor: settled ? 'grey' : 'blue', tagText, collapsedTitle: tagText };
  }

  if (todos && todos.total > 0) {
    const ratio = `${todos.done}/${todos.total}`;
    const tagColor: 'blue' | 'green' | 'red' = hasFailure ? 'red' : settled ? 'green' : 'blue';
    const tagText = hasFailure
      ? (en ? `Attention · ${ratio}` : `存在异常 · ${ratio}`)
      : settled
        ? (en ? `Done · ${ratio}` : `已完成 · ${ratio}`)
        : (en ? `In progress · ${ratio}` : `进行中 · ${ratio}`);
    const childNote = children.length > 0
      ? (en ? ` · ${children.length} ${children.length === 1 ? 'subtask' : 'subtasks'}` : ` · ${children.length} 个子任务`)
      : '';
    const collapsedTitle = hasFailure
      ? (en ? `✕ Task progress (attention ${ratio}${childNote})` : `✕ 任务进度（存在异常 ${ratio}${childNote}）`)
      : en
        ? `✓ Task progress (done ${ratio}${childNote})`
        : `✓ 任务进度（已完成 ${ratio}${childNote}）`;
    return { tagColor, tagText, collapsedTitle };
  }

  const tagColor: 'blue' | 'green' | 'red' = hasFailure ? 'red' : settled ? 'green' : 'blue';
  const tagText = hasFailure
    ? (en ? `Subtasks · ${childRatio}` : `子任务异常 · ${childRatio}`)
    : settled
      ? (en ? `Done · ${childRatio}` : `已完成 · ${childRatio}`)
      : (en ? `Subtasks · ${childRatio}` : `子任务 · ${childRatio}`);
  const collapsedTitle = hasFailure
    ? (en ? `✕ Subtasks (attention ${childRatio})` : `✕ 任务进度（子任务异常 ${childRatio}）`)
    : en
      ? `✓ Subtasks (done ${childRatio})`
      : `✓ 任务进度（子任务已完成 ${childRatio}）`;
  return { tagColor, tagText, collapsedTitle };
}

export interface BuildTaskProgressElementsOptions {
  elementId: typeof TASK_PROGRESS_TURN_ELEMENT_ID | typeof TASK_PROGRESS_STREAM_ELEMENT_ID;
  collapsed?: boolean;
  codexSummary?: boolean;
  includeLeadingDivider?: boolean;
  locale?: 'zh' | 'en';
  /** Card 2.0 (unified reply card) supports <text_tag> and grey-50 panel chrome;
   *  Card 1.0 (wideCard streaming card) uses v1-safe <font> and v1 collapsible_panel. */
  schemaVersion?: '1.0' | '2.0';
}

export function buildTaskProgressElements(
  progress: SessionTaskProgressSnapshot,
  opts: BuildTaskProgressElementsOptions,
): Array<Record<string, unknown>> {
  const hasTodos = !!progress.todos && progress.todos.total > 0;
  const hasChildren = progress.children.length > 0;
  if (!hasTodos && !hasChildren) return [];

  const en = opts.locale === 'en';
  const summary = opts.codexSummary && !opts.collapsed && (progress.todos?.total ?? 0) > 5
    ? codexProgressSummary(progress.todos, [], en) : undefined;
  // The expanded view must still contain steps omitted by the live summary.
  const todoLines = !progress.todos ? []
    : summary ? progress.todos.items.map(renderTodoRow) : renderTodoLines(progress.todos.items, en);
  const childLines = progress.children.map((child, idx) =>
    renderChildRow(child, idx === progress.children.length - 1, en),
  );
  const detailBody = [...todoLines, ...childLines].join('\n');
  const { tagColor, tagText, collapsedTitle } = summaryMeta(progress, en);

  const isV1 = opts.schemaVersion === '1.0';
  if (opts.collapsed || summary) {
    const lead = summary ? [{ tag: 'div', element_id: opts.elementId, text: { tag: 'plain_text', content: summary } }] : [];
    const panelId = summary ? `${opts.elementId}_details` : opts.elementId;
    const panelTitle = !summary ? collapsedTitle : tagColor === 'red'
      ? (en ? '✕ A step or subtask failed' : '✕ 有步骤或子任务失败')
      : (en ? 'All steps and subtasks' : '全部步骤与子任务');
    if (isV1) {
      return [...lead, {
        tag: 'collapsible_panel',
        element_id: panelId,
        expanded: false,
        margin: '6px 0px 0px 0px',
        header: {
          title: { tag: 'plain_text', content: panelTitle },
          icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey' },
          icon_position: 'right',
          icon_expanded_angle: -180,
        },
        elements: [{ tag: 'markdown', content: detailBody }],
      }];
    }
    return [...lead, {
      tag: 'collapsible_panel',
      element_id: panelId,
      expanded: false,
      background_color: 'grey-50',
      padding: '4px 12px 10px 12px',
      margin: '4px 0px 0px 0px',
      border: { color: 'grey-50', corner_radius: '8px' },
      header: {
        title: { tag: 'plain_text', content: panelTitle },
        background_color: 'grey-50',
        padding: '8px 12px 8px 12px',
        icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey', size: '16px 16px' },
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      elements: [{ tag: 'markdown', content: detailBody }],
    }];
  }

  const titleLabel = en ? 'Task Progress' : '任务进度';
  const headerLine = isV1
    ? `**${titleLabel}** <font color='${tagColor}'>· ${tagText}</font>`
    : `**${titleLabel}** <text_tag color='${tagColor}'>${tagText}</text_tag>`;
  const out: Array<Record<string, unknown>> = [];
  if (opts.includeLeadingDivider) {
    out.push({ tag: 'hr', element_id: `${opts.elementId}_hr` });
  }
  out.push({
    tag: 'markdown',
    element_id: opts.elementId,
    content: `${headerLine}\n${detailBody}`,
  });
  return out;
}
