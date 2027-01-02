// 话题内任务与子会话进度概要（嵌入飞书 Card 2.0 流式卡与统一回复卡）。
//
// 视觉约束（对齐用户审阅结论）：
//   1. 保持极简、人类易读、低认知负担：不使用彩色底板容器、不刷 Emoji、中文不加删除线。
//   2. 整块至多 1 个 <text_tag> 胶囊表达汇总进度（如「进行中 · 2/4」）。
//   3. 步骤超过 6 步时自动折叠前序连续已完成项（「✓ 已完成前 N 步」），超长或乱序
//      清单在窗口之外折叠非活跃区间，始终保留当前执行中（或失败）的步骤与准确计数。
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
import { neutralizeLarkAtTags } from '../../services/send-policy.js';
import { boundToolActivityDetail, boundToolResultHint, toolActivityLabel, type LiveActivitySnapshot, type ToolActivity, type ToolProgressFact } from '../../services/task-progress-activity.js';

import {
  TASK_PROGRESS_TURN_ELEMENT_ID,
  TASK_PROGRESS_STREAM_ELEMENT_ID,
} from './task-progress-element-id.js';

// Re-exported so existing importers (and tests) keep importing the ids and
// predicate from the renderer module; the dependency-free home is
// task-progress-element-id.ts for the low-level text extractors.
export * from './task-progress-element-id.js';

const MAX_INLINE_STEPS_BEFORE_FOLD = 6;
const MAX_INLINE_WINDOW_STEPS = 8;
const MAX_EXTRA_SURFACED_STEPS = 2;
const COMPACT_TODO_TEXT_MAX_CHARS = 80;
const COMPACT_MAX_CHILDREN = 2;

function cleanProgressProse(raw: string): string {
  const prose = stripCardMarkdownImages(raw.replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/!\[[^\]\n]*\]\([^\n)]*\)/g, ' ')
    .replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, ' ').replace(/<[^>]*>/g, ' '));
  return sanitizeLocalAddressText(redactLocalEndpointSpans(prose, '…'))
    .replace(/\s+/g, ' ').trim();
}

function progressLine(raw: string): string {
  const text = cleanProgressProse(raw);
  const chars = Array.from(text);
  return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : text;
}

/** Reminder summary: structured plan states when available; otherwise the latest
 * public update verbatim. No semantic classification of free-form prose. */
export function codexProgressSummary(todos: OpenTodos | null | undefined, notes: readonly string[], en: boolean): string | undefined {
  if (todos?.total) {
    const rows: string[] = [];
    for (const status of ['completed', 'in_progress', 'pending'] as const) {
      const items = todos.items.filter(item => item.status === status);
      const chosen = status === 'completed' ? items.slice(-2) : items.slice(0, status === 'in_progress' ? 2 : 1);
      for (const item of chosen) {
        const label = progressLine(item.text);
        if (!label) continue;
        const icon = item.failed ? '✕' : status === 'completed' ? '✓' : status === 'in_progress' ? '▶' : '○';
        rows.push(`${icon} ${label}`);
      }
    }
    if (rows.length) return [`${en ? 'Plan · completed' : '本轮计划 · 已完成'} ${todos.done}/${todos.total}`, ...rows].join('\n');
  }
  for (let i = notes.length - 1; i >= 0; i--) {
    const line = progressLine(notes[i]!);
    if (line) return line;
  }
  return undefined;
}

/** Structured current-activity row (tool category + bounded descriptor; never derived from prose). */
export function buildActivityRowElements(label: string | undefined, en: boolean, elementId: string, detail?: string) {
  const cleanLabel = label ? cleanProgressProse(label) : '';
  if (!cleanLabel) return [];
  const cleanDetail = detail ? boundToolActivityDetail(cleanProgressProse(detail)) : undefined;
  const id = `${elementId}_activity`;
  return [{
    tag: 'column_set', element_id: id, flex_mode: 'none', horizontal_spacing: 'small',
    columns: [
      { tag: 'column', width: 'auto', vertical_align: 'top', elements: [
        { tag: 'markdown', content: `<font color='blue'>${en ? '▶ Now' : '▶ 当前'}</font>` },
      ] },
      { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'top', elements: [
        { tag: 'div', text: { tag: 'plain_text', content: cleanDetail ? `${cleanLabel} · ${cleanDetail}` : cleanLabel } },
      ] },
    ],
  }];
}

export function buildCurrentActivityElements(tool: ToolActivity | undefined, en: boolean, elementId: string, detail?: string) {
  return buildActivityRowElements(toolActivityLabel(tool, en), en, elementId, detail);
}

/** Bounded recent structured actions used when the model emits no narration.
 *  Result hints quote raw tool output, so they obey the same
 *  `thinkingCardToolResult` switch as the CoT bubble: when hidden, the row
 *  keeps its ✓/✕ status and descriptor only. */
export function buildRecentActivityElements(
  facts: readonly (ToolProgressFact & { hint?: string })[],
  en: boolean,
  showResultHints = true,
) {
  const rows: Array<Record<string, unknown>> = [];
  for (const fact of facts) {
    const label = toolActivityLabel(fact.activity, en);
    if (!label) continue;
    const detail = fact.detail ? boundToolActivityDetail(cleanProgressProse(fact.detail)) : undefined;
    const hint = showResultHints && fact.hint ? boundToolResultHint(cleanProgressProse(fact.hint)) : undefined;
    const icon = fact.state === 'failed' ? '✕' : fact.state === 'done' ? '✓' : '▶';
    const parts = [label, detail, hint].filter(Boolean).join(' · ');
    rows.push({ tag: 'div', text: { tag: 'plain_text', content: `${icon} ${parts}` } });
  }
  return rows;
}

const LIVE_ACTIVITY_COUNT_ORDER: readonly ToolActivity[] = [
  'command', 'read', 'edit', 'test', 'build', 'typecheck', 'lint', 'changes', 'pr', 'ci',
  'search', 'wait', 'subtask', 'plan', 'tool',
];

/** opencode-style finished-step tally, e.g. "已完成 34 步 · 执行命令 21 · 查阅代码 8 · 思考 6". */
export function activityCountsText(
  counts: Partial<Record<ToolActivity, number>> | undefined,
  thoughts: number | undefined,
  en: boolean,
): string | undefined {
  const parts: string[] = [];
  let total = 0;
  for (const activity of LIVE_ACTIVITY_COUNT_ORDER) {
    const count = counts?.[activity];
    if (!count || count <= 0) continue;
    const label = toolActivityLabel(activity, en);
    if (!label) continue;
    total += count;
    parts.push(`${label} ${count}`);
  }
  if (thoughts && thoughts > 0) {
    total += thoughts;
    parts.push(en ? `thinking ${thoughts}` : `思考 ${thoughts}`);
  }
  if (!parts.length) return undefined;
  return [en ? `${total} steps done` : `已完成 ${total} 步`, ...parts].join(' · ');
}

/** Small grey tally line under the recent actions. */
export function buildActivityCountsElements(counts: Partial<Record<ToolActivity, number>> | undefined, thoughts: number | undefined, en: boolean) {
  const text = activityCountsText(counts, thoughts, en);
  if (!text) return [];
  return [{
    tag: 'markdown',
    text_size: 'notation_small_v2',
    content: `<font color='grey'>${text}</font>`,
  }];
}

export interface LiveProgressView {
  current?: { activity: ToolActivity; detail?: string };
  recent: readonly (ToolProgressFact & { hint?: string })[];
  countsText?: string;
}

/** Pick the rich CoT-channel activity for the live rows, falling back to the
 *  category-only turn_progress facts until the CoT stream catches up. */
export function liveProgressView(
  usage: {
    liveActivity?: LiveActivitySnapshot;
    toolActivity?: ToolActivity;
    toolDetail?: string;
    toolActivityId?: string;
    activityStage?: 'model_output' | 'tool_started' | 'tool_returned';
    recentTools?: readonly ToolProgressFact[];
  } | undefined,
  opts: { working: boolean; showTools: boolean; en: boolean },
): LiveProgressView {
  const live = usage?.liveActivity;
  const stageTool = usage?.toolActivity;
  let current: LiveProgressView['current'];
  // The daemon only exposes a category while at least one call is still
  // running; the stage reflects the batch's last entry kind, which can be a
  // sibling's `tool_returned` while another call runs in parallel. Snapshots
  // that predate the stage field only carry toolActivity while a tool runs.
  const toolStage = !!stageTool || usage?.activityStage === 'tool_started';
  if (opts.working && opts.showTools && toolStage) {
    const rich = live?.current;
    // Compact CoT projection can buffer routine tools, leaving the rich
    // snapshot one or more calls behind the structured update. Matching call
    // ids (when both sides carry one) rejects that stale detail.
    const sameCall = !usage?.toolActivityId || !rich?.id || rich.id === usage.toolActivityId;
    if (rich && sameCall && (!stageTool || rich.activity === stageTool)) {
      current = { activity: rich.activity, ...(rich.detail ? { detail: rich.detail } : {}) };
    } else if (stageTool) {
      current = { activity: stageTool, ...(usage?.toolDetail ? { detail: usage.toolDetail } : {}) };
    } else if (rich) {
      current = { activity: rich.activity, ...(rich.detail ? { detail: rich.detail } : {}) };
    }
  }
  const recent = live?.recent?.length
    ? live.recent
    : (usage?.recentTools ?? []).filter(fact => !(current && fact.state === 'running'));
  return {
    ...(current ? { current } : {}),
    recent,
    ...(live ? { countsText: activityCountsText(live.counts, live.thoughts, opts.en) } : {}),
  };
}

const CHILD_LINK_URL_ENCODE_RE = /[()<>\\\s]/g;
const CHILD_LINK_URL_ENCODE_MAP: Record<string, string> = {
  '(': '%28',
  ')': '%29',
  '<': '%3C',
  '>': '%3E',
  '\\': '%5C',
};

/** Allow only http(s) URLs in task-progress child links and percent-encode
 * Markdown link-destination / tag delimiters so a crafted URL cannot break out
 * of `[label](url)` to inject forged links, `<font>`, or `<at id=all>`. */
export function sanitizeChildLinkUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  return parsed.href.replace(
    CHILD_LINK_URL_ENCODE_RE,
    ch => CHILD_LINK_URL_ENCODE_MAP[ch] ?? encodeURIComponent(ch),
  );
}

function findMatchingBacktickRun(text: string, from: number, length: number): number {
  for (let j = from; j < text.length;) {
    if (text[j] !== '`') {
      j++;
      continue;
    }
    let run = 0;
    while (text[j + run] === '`') run++;
    if (run === length) return j;
    j += run;
  }
  return -1;
}

/** Ensure no backtick run on this line can stay open and swallow subsequent
 * task-progress rows. Complete CommonMark code spans on the line stay intact;
 * a clipped trailing code span (when `closeTrailingRun` is true and no further
 * backticks remain) is closed, while any other unmatched backtick run is
 * backslash-escaped so it renders literally. */
function stabilizeInlineCodeSpans(text: string, closeTrailingRun: boolean): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    const char = text[i]!;
    if (char === '\\' && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (char !== '`') {
      out += char;
      i++;
      continue;
    }
    let length = 0;
    while (text[i + length] === '`') length++;
    const closeStart = findMatchingBacktickRun(text, i + length, length);
    if (closeStart !== -1) {
      out += text.slice(i, closeStart + length);
      i = closeStart + length;
      continue;
    }
    if (closeTrailingRun && !text.includes('`', i + length)) {
      out += `${text.slice(i)}${'`'.repeat(length)}`;
      break;
    }
    out += '\\`'.repeat(length);
    i += length;
  }
  return out;
}

function escapeCardInline(raw: string, maxChars?: number): string {
  const cleaned = neutralizeLarkAtTags(
    stripCardMarkdownImages(raw)
      .replace(/\r?\n+/g, ' ')
      .trim(),
  );
  const clipped = maxChars !== undefined ? clipInlineChars(cleaned, maxChars) : cleaned;
  const bounded = stabilizeInlineCodeSpans(clipped, clipped !== cleaned);
  return bounded
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/~~/g, '\\~\\~')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function escapeLinkLabel(raw: string, maxChars?: number): string {
  return escapeCardInline(raw, maxChars)
    .replace(/\\\[/g, '（')
    .replace(/\\\]/g, '）')
    .replace(/\\+$/, run => '\\'.repeat(run.length * 2));
}

function clipInlineChars(raw: string, maxChars: number): string {
  const chars = Array.from(raw);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : raw;
}

/** Escape `*` (with any preceding backslashes) and trailing `\` outside valid
 * inline code spans so wrapping the text in `**...**` cannot break the bold
 * closing boundary or leak emphasis across lines. */
function escapeBoldInline(text: string): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    const char = text[i]!;
    if (char === '\\') {
      let bsLen = 0;
      while (text[i + bsLen] === '\\') bsLen++;
      const next = i + bsLen;
      if (next === text.length) {
        out += '\\'.repeat(bsLen * 2);
        i = next;
      } else if (text[next] === '*') {
        out += `${'\\'.repeat(bsLen * 2)}\\*`;
        i = next + 1;
      } else if (bsLen % 2 === 1 && text[next] === '`') {
        out += text.slice(i, next + 1);
        i = next + 1;
      } else {
        out += text.slice(i, next);
        i = next;
      }
      continue;
    }
    if (char === '`') {
      let length = 0;
      while (text[i + length] === '`') length++;
      const closeStart = findMatchingBacktickRun(text, i + length, length);
      if (closeStart !== -1) {
        out += text.slice(i, closeStart + length);
        i = closeStart + length;
        continue;
      }
      out += text.slice(i, i + length);
      i += length;
      continue;
    }
    if (char === '*') {
      out += '\\*';
      i++;
      continue;
    }
    out += char;
    i++;
  }
  return out;
}

function renderTodoRow(item: TodoItem, maxChars?: number): string {
  const text = escapeCardInline(item.text, maxChars);
  if (item.failed) {
    return `<font color='red'>✕</font> <font color='red'>${text}</font>`;
  }
  if (item.status === 'completed') {
    return `<font color='green'>✓</font> <font color='grey'>${text}</font>`;
  }
  if (item.status === 'in_progress') {
    const bolded = repairCardStrongPunctuation(`**${escapeBoldInline(text)}**`);
    return `<font color='blue'>●</font> ${bolded}`;
  }
  return `<font color='grey'>○ ${text}</font>`;
}

function renderFoldedSpan(
  hidden: readonly TodoItem[],
  en: boolean,
  opts?: { allowSingle?: boolean; leading?: boolean },
): string[] {
  if (hidden.length === 0) return [];
  if (hidden.length === 1 && !opts?.allowSingle) {
    return [renderTodoRow(hidden[0]!)];
  }
  const count = hidden.length;
  const unit = count === 1 ? 'step' : 'steps';
  const allCompleted = hidden.every(item => item.status === 'completed' && !item.failed);
  if (allCompleted) {
    if (opts?.leading) {
      return [en
        ? `<font color='grey'>✓ Completed first ${count} ${unit}</font>`
        : `<font color='grey'>✓ 已完成前 ${count} 步</font>`];
    }
    return [en
      ? `<font color='grey'>✓ ${count} completed ${unit}</font>`
      : `<font color='grey'>✓ 已完成 ${count} 步</font>`];
  }
  const hasFailed = hidden.some(item => item.failed);
  if (hasFailed) {
    if (opts?.leading) {
      return [en
        ? `<font color='red'>✕</font> <font color='grey'>${count} earlier ${unit} (with failure)</font>`
        : `<font color='red'>✕</font> <font color='grey'>前序 ${count} 步（含异常）</font>`];
    }
    return [en
      ? `<font color='red'>✕</font> <font color='grey'>${count} more ${unit} (with failure)</font>`
      : `<font color='red'>✕</font> <font color='grey'>另有 ${count} 步（含异常）</font>`];
  }
  if (opts?.leading) {
    return [en
      ? `<font color='grey'>○ ${count} earlier ${unit}</font>`
      : `<font color='grey'>○ 前序 ${count} 步</font>`];
  }
  return [en
    ? `<font color='grey'>○ ${count} more ${unit}</font>`
    : `<font color='grey'>○ 另有 ${count} 步</font>`];
}

function renderTodoLines(items: readonly TodoItem[], en: boolean): string[] {
  if (items.length === 0) return [];
  if (items.length <= MAX_INLINE_STEPS_BEFORE_FOLD) {
    return items.map(item => renderTodoRow(item));
  }
  let leadingDone = 0;
  while (leadingDone < items.length && items[leadingDone]!.status === 'completed' && !items[leadingDone]!.failed) {
    leadingDone++;
  }
  // Fold early completed items when at least 3 are done, keeping 1 immediate completed item for context
  // unless all items are completed (in which case keep the last 2 completed items).
  const keepCompletedContext = leadingDone === items.length ? 2 : 1;
  const leadingFold = leadingDone - keepCompletedContext >= 2 ? leadingDone - keepCompletedContext : 0;
  const lines: string[] = [];
  if (leadingFold > 0) {
    lines.push(...renderFoldedSpan(items.slice(0, leadingFold), en, { leading: true }));
  }
  const tail = items.slice(leadingFold);
  if (tail.length <= MAX_INLINE_WINDOW_STEPS) {
    lines.push(...tail.map(item => renderTodoRow(item)));
    return lines;
  }
  const end = MAX_INLINE_WINDOW_STEPS;
  lines.push(...tail.slice(0, end).map(item => renderTodoRow(item)));
  // Out-of-order plans can leave an early step pending while the active (or failed)
  // step runs beyond the window: surface them below the window and fold hidden
  // spans honestly. A failure stays visible even when active steps are also shown.
  const extraIndices: number[] = [];
  for (let i = end; i < tail.length; i++) {
    if (tail[i]!.status === 'in_progress') {
      extraIndices.push(i);
      if (extraIndices.length >= MAX_EXTRA_SURFACED_STEPS) break;
    }
  }
  const failedIdx = tail.findIndex((item, idx) => idx >= end && item.failed);
  if (failedIdx >= end && !extraIndices.includes(failedIdx)) {
    extraIndices.push(failedIdx);
  }
  extraIndices.sort((a, b) => a - b);
  let cursor = end;
  for (const idx of extraIndices) {
    lines.push(...renderFoldedSpan(tail.slice(cursor, idx), en));
    lines.push(renderTodoRow(tail[idx]!));
    cursor = idx + 1;
  }
  lines.push(...renderFoldedSpan(tail.slice(cursor), en));
  return lines;
}

function renderCompactTodoLines(items: readonly TodoItem[], en: boolean): string[] {
  if (items.length === 0) return [];
  if (items.length <= 3) {
    return items.map(item => renderTodoRow(item, COMPACT_TODO_TEXT_MAX_CHARS));
  }
  const keyIndices: number[] = [];
  const activeIdx = items.findIndex(item => item.status === 'in_progress');
  if (activeIdx >= 0) keyIndices.push(activeIdx);
  const failedIdx = items.findIndex(item => item.failed);
  if (failedIdx >= 0 && !keyIndices.includes(failedIdx)) keyIndices.push(failedIdx);
  if (keyIndices.length === 0) {
    const pendingIdx = items.findIndex(item => item.status !== 'completed');
    keyIndices.push(pendingIdx >= 0 ? pendingIdx : items.length - 1);
  }
  keyIndices.sort((a, b) => a - b);

  const lines: string[] = [];
  let cursor = 0;
  for (const idx of keyIndices) {
    lines.push(...renderFoldedSpan(items.slice(cursor, idx), en, { allowSingle: true, leading: cursor === 0 }));
    lines.push(renderTodoRow(items[idx]!, COMPACT_TODO_TEXT_MAX_CHARS));
    cursor = idx + 1;
  }
  lines.push(...renderFoldedSpan(items.slice(cursor), en, { allowSingle: true }));
  return lines;
}

function renderCompactChildLines(children: readonly TaskProgressChildItem[], en: boolean): string[] {
  if (children.length <= COMPACT_MAX_CHILDREN) {
    return children.map((child, idx) =>
      renderChildRow(child, idx === children.length - 1, en, COMPACT_TODO_TEXT_MAX_CHARS));
  }
  const chosen = new Set<number>();
  const addFirst = (predicate: (child: TaskProgressChildItem) => boolean) => {
    for (let i = 0; i < children.length; i++) {
      if (!chosen.has(i) && predicate(children[i]!)) {
        chosen.add(i);
        return;
      }
    }
  };
  addFirst(child => child.state === 'failed');
  // Reserve a slot for live work even when several children have failed.
  addFirst(child => !isTaskProgressChildSettled(child));
  for (let i = children.length - 1; i >= 0 && chosen.size < COMPACT_MAX_CHILDREN; i--) {
    chosen.add(i);
  }
  const shownIndices = [...chosen].sort((a, b) => a - b);
  const hiddenChildren = children.filter((_, idx) => !chosen.has(idx));
  const lines = shownIndices.map(idx =>
    renderChildRow(children[idx]!, false, en, COMPACT_TODO_TEXT_MAX_CHARS));
  const count = hiddenChildren.length;
  const unit = count === 1 ? 'subtask' : 'subtasks';
  if (hiddenChildren.some(child => child.state === 'failed')) {
    lines.push(en
      ? `<font color='grey'>└─</font> <font color='red'>✕</font> <font color='grey'>${count} more ${unit} (with failure)</font>`
      : `<font color='grey'>└─</font> <font color='red'>✕</font> <font color='grey'>另有 ${count} 个子任务（含异常）</font>`);
  } else if (hiddenChildren.every(isTaskProgressChildSettled)) {
    lines.push(en
      ? `<font color='grey'>└─ ✓ ${count} more settled ${unit}</font>`
      : `<font color='grey'>└─ ✓ 另有 ${count} 个已结束子任务</font>`);
  } else {
    lines.push(en
      ? `<font color='grey'>└─ ○ ${count} more ${unit}</font>`
      : `<font color='grey'>└─ ○ 另有 ${count} 个子任务</font>`);
  }
  return lines;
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

function renderChildRow(child: TaskProgressChildItem, isLast: boolean, en: boolean, maxChars?: number): string {
  const branch = isLast ? '└─' : '├─';
  const symbol = childSymbol(child.state);
  const rawTitle = child.title.trim() || (en ? 'Subtask' : '子任务');
  const safeUrl = (child.kind === 'subtopic' || child.kind === 'superagent') && child.url
    ? sanitizeChildLinkUrl(child.url)
    : undefined;
  const titlePart = safeUrl
    ? `[${escapeLinkLabel(rawTitle, maxChars)}](${safeUrl})`
    // Failed rows stay fully legible (red ✕ / 失败 hint already mark them);
    // only the successful/neutral terminal rows recede to grey.
    : isTaskProgressChildSettled(child) && child.state !== 'failed'
      ? `<font color='grey'>${escapeCardInline(rawTitle, maxChars)}</font>`
      : escapeCardInline(rawTitle, maxChars);

  const metaParts: string[] = [];
  if (child.assignee?.trim()) metaParts.push(escapeCardInline(child.assignee.trim(), maxChars));
  if (child.todos && child.todos.total > 0) metaParts.push(`${child.todos.done}/${child.todos.total}`);
  const stateHint = childStateHint(child.state, en);
  if (stateHint) metaParts.push(stateHint);

  const metaSuffix = metaParts.length > 0
    ? ` <font color='grey'>· ${metaParts.join(' · ')}</font>`
    : '';
  return `<font color='grey'>${branch}</font> ${symbol} ${titlePart}${metaSuffix}`;
}

/** 本轮已经结束时的进度状态：`label` 是停止 / 失败 / 中断等对应的文案，正常结束不带。 */
export interface TaskProgressTurnEnd { label?: string }

function summaryMeta(
  progress: SessionTaskProgressSnapshot,
  en: boolean,
  turnEnd?: TaskProgressTurnEnd,
): { tagColor: 'blue' | 'green' | 'red' | 'grey'; tagText: string; collapsedTitle: string } {
  const todos = progress.todos;
  const children = progress.children;
  const hasFailure = (todos?.items.some(i => i.failed) ?? false) || children.some(c => c.state === 'failed');
  const settled = isTaskProgressSettled(progress);

  const settledChildren = children.filter(isTaskProgressChildSettled).length;
  const childRatio = `${settledChildren}/${children.length}`;
  const reportedChildren = children.filter(c => c.state === 'reported').length;
  // The reported-subtask aggregate is shared by the ordinary summary and the
  // terminal summary: a turn-end prefix must not hide a delivered child result.
  const reportedSummary = reportedChildren > 0 && !hasFailure
    ? (() => {
        const label = reportedChildren === settledChildren
          ? (en ? 'Reported' : '已回报')
          : (en ? 'Finished' : '已结束');
        const childSummary = `${label} · ${childRatio}`;
        return todos && todos.total > 0
          ? `${en ? 'Steps' : '步骤'} ${todos.done}/${todos.total} · ${childSummary}`
          : childSummary;
      })()
    : undefined;
  // The turn is over, so unfinished steps are no longer in progress. After an ordinary
  // completion its subagents may still run: with no step left over, that label stays.
  if (turnEnd && !settled && !hasFailure && (turnEnd.label || todos?.remaining || settledChildren === children.length)) {
    const label = turnEnd.label ?? (en ? 'Turn ended' : '本轮已结束');
    const steps = todos && todos.total > 0 ? `${todos.done}/${todos.total}` : undefined;
    const ratioPart = (todos?.remaining || !children.length) && steps ? steps : childRatio;
    const tagText = reportedSummary ? `${label} · ${reportedSummary}` : `${label} · ${ratioPart}`;
    return { tagColor: 'grey', tagText,
      collapsedTitle: en ? `Task progress (${tagText})` : `任务进度（${tagText}）` };
  }
  if (reportedSummary) {
    return { tagColor: settled ? 'grey' : 'blue', tagText: reportedSummary, collapsedTitle: reportedSummary };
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
  /** Tight-budget compact fallback: keeps the active/failed step and honest folded counts in minimal bytes. */
  compact?: boolean;
  turnEnd?: TaskProgressTurnEnd;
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
  const summary = opts.codexSummary && !opts.collapsed && !opts.compact && (progress.todos?.total ?? 0) > 5
    ? codexProgressSummary(progress.todos, [], en) : undefined;
  // The expanded view must still contain steps omitted by the live summary.
  const todoLines = !progress.todos ? []
    : opts.compact ? renderCompactTodoLines(progress.todos.items, en)
    : summary ? progress.todos.items.map(item => renderTodoRow(item)) : renderTodoLines(progress.todos.items, en);
  const childLines = opts.compact
    ? renderCompactChildLines(progress.children, en)
    : progress.children.map((child, idx) => renderChildRow(child, idx === progress.children.length - 1, en));
  const detailBody = [...todoLines, ...childLines].join('\n');
  const { tagColor, tagText, collapsedTitle } = summaryMeta(progress, en, opts.turnEnd);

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
    // Tags have no 'grey': Feishu calls it 'neutral' and paints unknown names blue.
    : `**${titleLabel}** <text_tag color='${tagColor === 'grey' ? 'neutral' : tagColor}'>${tagText}</text_tag>`;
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
