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
import { toolActivityLabel, type ToolActivity } from '../../services/task-progress-activity.js';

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

function cleanSummaryProse(raw: string): string {
  const prose = stripCardMarkdownImages(raw.replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/!\[[^\]\n]*\]\([^\n)]*\)/g, ' ')
    .replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, ' ').replace(/<[^>]*>/g, ' '));
  return sanitizeLocalAddressText(redactLocalEndpointSpans(prose, '…'))
    .replace(/\s+/g, ' ').trim();
}

/** Plain text only. The only prose inputs are plan labels and public updates,
 * never thinking, command arguments, tool output or the original prompt. */
export function codexProgressSummary(todos: OpenTodos | null | undefined, notes: readonly string[], en: boolean): string | undefined {
  const line = (raw: string) => {
    const text = cleanSummaryProse(raw);
    const chars = Array.from(text);
    return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : text;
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
  // A reminder may have only one public update. Live cards already have a
  // separate latest-update view for this case.
  if (notes.length === 1) return line(notes[0]!) || undefined;
  const rows = summarizeUpdates(notes, en);
  if (rows.length) return [en ? 'Task summary' : '任务总结', ...rows.map(row => `${row.label} · ${row.text}`)].join('\n');
}

/** Keep the label in a separate column so only fixed text is ever Markdown. */
export function buildCodexSummaryElements(notes: readonly string[], en: boolean, elementId: string, tool?: ToolActivity, paused = false) {
  const rows = summarizeUpdates(notes, en, tool, paused);
  if (!rows.length) return [];
  const id = `${elementId}_summary`;
  return [
    ...(rows.length > 1 ? [{ tag: 'markdown', element_id: id, content: en ? '**Task summary**' : '**任务总结**' }] : []),
    ...rows.map(({ label, color, text }, index) => ({
      tag: 'column_set', element_id: `${id}_${index}`, flex_mode: 'none', horizontal_spacing: 'small',
      columns: [
        { tag: 'column', width: 'auto', vertical_align: 'top', elements: [
          { tag: 'markdown', content: `<font color='${color}'>${label}</font>` },
        ] },
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'top', elements: [
          { tag: 'div', text: { tag: 'plain_text', content: text } },
        ] },
      ],
    })),
  ];
}

/** Extract stated outcomes across updates. Only the newest update can say
 * what is still blocked, in progress or planned. Do not carry stale intent
 * forward, infer completion from activity, or shorten a claim mid-sentence. */
function summarizeUpdates(updates: readonly string[], en: boolean, tool?: ToolActivity, paused = false) {
  const notes = updates.slice(-5).map(cleanSummaryProse);
  const results = new Set<string>();
  let blocker = '', current = '', next = '';
  let waiting: { target: string; text: string } | undefined;
  let freshResult = false;
  for (const [index, note] of notes.entries()) {
    const latest = index === notes.length - 1;
    for (const sentence of note.split(/(?<=[。！？；;!?])|(?<=\.)\s+/u)) {
      const text = sentence.trim().replace(/^[-•]\s*|[。；;！!.]$/g, '').replace(/\*\*/g, '');
      if (!text || /[?？]|如果|假如|假设|是否|可能|也许|^若|\b(if|unless|may|might|would|could|whether)\b/i.test(text)) continue;
      // Keep qualifiers and numbers with their subject unless a new action
      // starts or a distinct failure follows an observed result.
      const parts = text.split(/[，,]\s*(?=我会|我正在|接下来|下一步|随后|正在|I\b|Next\b)/i);
      for (let part of parts.flatMap(splitTrailingFailure)) {
        part = part.trim().replace(/^(?:我(?=已|正在)|I(?:['’]m| am| have)?\s+)/i, '')
          .replace(/^(我会|正在|接下来我会|下一步会)?(?:使用|用|通过)\s*\x60[^\x60]+\x60\s*(?=\S)/u, '$1')
          .trim().replace(/\s+…$/, '');
        // Inline code can name a file, but its contents are not status signals.
        const prose = part.replace(/\x60[^\x60]*\x60/g, ' ').trim();
        part = part.replace(/\x60/g, '');
        if (!part || part.includes('…')) continue;
        // Counts and dependencies are snapshots. Never carry them into a
        // later update that might describe a different set or resolution.
        if (/^(?:GitHub 上)?(?:还|仍)?有\s*\d+\s*(?:个|条|项)?\s*(?:PR|请求|测试|任务|检查|用例)\s*(?:开着|未合入|未完成|排队中|在排队|待处理|在运行|进行中)$/i.test(prose)
          || /^\d+\s+(?:PRs?|pull requests?|checks?|jobs?|tests?)\s+(?:are |remain )?(?:open|queued|pending|running)$/i.test(prose)) {
          if (latest) {
            freshResult = true;
            results.add(prose.replace(/^GitHub 上/, ''));
          }
          continue;
        }
        const dependency = prose.match(/^(?:(.{1,20}?)(?:进程)?(?:也?在运行|已启动)[，,]\s*|([^，,]{1,20}?)(?=还在等|仍在等))?(?:仍|还)?(?:在等|等待|等候)\s*(.{1,32})$/u)
          ?? prose.match(/^(?:still )?waiting for (.{1,32})$/i);
        if (dependency && !/不再|无需|没在|已解决|已恢复/.test(prose)) {
          if (latest) waiting = { target: dependency.at(-1)!, text: dependency.slice(1).filter(Boolean).join(' · ') };
          continue;
        }
        const action = part.match(/^(?:(?:下一步|接下来|随后)(?:我?会)?|我会|I['’]ll\b|will\b|next\b)[，,:：\s]*(.+)/i);
        if (action) {
          if (latest && !next) next = compactAction(action[1]!);
          continue;
        }
        if (Array.from(part).length > 60) continue;
        const resolvedWait = latest && waiting && resolvesWait(prose, waiting.target);
        if (/^(?:正在|当前正在|目前正在|running\b|checking\b|testing\b|verifying\b|reviewing\b|investigating\b)/i.test(part)) {
          if (latest) current = part.replace(/^(?:当前|目前)?正在/, '').trim();
        } else if (reportsBlocker(prose)) {
          if (latest) blocker = part;
        } else if (resolvedWait || reportsResult(prose)) {
          if (latest) {
            freshResult = true;
            // A different check passing does not resolve the current failure.
            if (blocker && resolvesBlocker(prose, blocker)) blocker = '';
            if (resolvedWait) waiting = undefined;
          }
          results.add(part);
        }
      }
    }
  }
  current = paused ? '' : toolActivityLabel(tool, en) ?? current;
  if (!blocker && !waiting && !current && !next && !freshResult && !(paused && results.size)) return [];
  const rows = [];
  const facts = [...results].slice(-2);
  if (blocker) rows.push({ label: en ? '⚠ Blocked' : '⚠ 阻碍', color: 'orange', text: blocker });
  else if (waiting) rows.push({ label: en ? '○ Waiting' : '○ 等待', color: 'orange', text: waiting.text });
  if (current) rows.push({ label: en ? '▶ Now' : '▶ 当前', color: 'blue', text: current });
  if (facts.length) rows.push({ label: en ? '✓ Results' : '✓ 结果', color: 'green', text: facts.join(en ? ' / ' : '、') });
  if (next && next !== current && !results.has(next)) rows.push({ label: en ? '○ Next' : '○ 下一步', color: 'grey', text: next });
  return rows;
}

function compactAction(text: string): string {
  const action = text.replace(/^(?:用|使用|通过)\s*(?:GitHub CLI|gh|命令行|终端)\s*(?=[\u4e00-\u9fff])/i, '')
    .replace(/^(?:补查|核对|检查|查询)(?:插件|工具)(?:未|没有)(?:汇总|返回|覆盖)的/, '核对');
  if (Array.from(action).length <= 24) return action;
  // Keep a complete action, never a clipped sentence or part of a condition.
  const first = action.split(/[，,]\s*(?=区分|确认|核对|再|然后|随后)/, 1)[0]!;
  return Array.from(first).length <= 24 ? first : '';
}

// A resolved problem can precede a different, live failure. Keep the reverse
// order intact so “首次失败，重跑已通过” does not revive the initial failure.
function splitTrailingFailure(text: string): string[] {
  if (text.includes('\x60') || !/[，,]/.test(text)) return [text];
  const clauses = text.split(/[，,]\s*(?:(?:但(?:是)?|不过|然而|but\b)\s*)?/i);
  return reportsBlocker(clauses.at(-1)!) && clauses.slice(0, -1).some(reportsResult) ? clauses : [text];
}

function reportsNoRecurrence(text: string): boolean {
  return /超时|失败|异常|报错|错误|故障|问题/.test(text)
    && /(?:没(?:有)?|未|不)(?:再(?:次)?)?(?:出现|复现|发生|超时|失败|报错)/.test(text);
}

function resolvesWait(text: string, target: string): boolean {
  const normalize = (value: string) => value.trim().toLowerCase().replace(/^(?:the|an?)\s+/, '');
  const expected = normalize(target);
  if (/^(?:批准|审批|授权|approval)$/.test(expected) && reportsResult(text)
    && /已(?:获(?:得)?|通过)?(?:批准|审批|授权)|\b(?:approved|approval (?:was )?(?:granted|received))\b/i.test(text)) return true;

  // Keep an explicit outcome in the match: a PR passing review isn't a merge.
  const zh = text.match(/^(.+?)\s*已(?:经)?(?:全部)?(通过|合入|完成|就绪|恢复|解决|结束)了?$/u)
    ?? text.match(/^(.+?)\s*(通过|合入|完成|就绪|恢复|解决|结束)了$/u);
  if (zh) {
    const subject = normalize(zh[1]!);
    return expected === subject || expected === subject + zh[2] || expected === subject + ' ' + zh[2];
  }
  const en = text.match(/^(.+?)\s+(?:(?:is|was|has|has been)\s+)?(?:completed|merged|done|passed|ready|resolved|recovered)$/i);
  return !!en && expected === normalize(en[1]!);
}

function resolvesBlocker(text: string, blocker: string): boolean {
  const resolved = text.match(/^(.*?)(?:已(?:全部)?(?:恢复|解决|修复|通过)|\b(?:recovered|resolved|fixed|passed|did pass)\b)/i);
  if (!resolved) return false;
  const subject = resolved[1]!.trim().toLowerCase().replace(/\s+(?:has|was|is|now)$/, '');
  return !subject || /^(?:重跑|复跑|重试|rerun|retry)$/.test(subject) || blocker.toLowerCase().includes(subject);
}

function reportsBlocker(text: string): boolean {
  const failure = /\b(?:not pass(?:ing|ed)?|failed to)\b/i.exec(text);
  if (failure) return !/\b(?:now (?:passes|passing)|recovered|resolved|fixed|passed)\b/i.test(text.slice(failure.index + failure[0].length));
  if (reportsNoRecurrence(text) || /排除|避免|不再|已(?:全部)?(?:解决|恢复|修复|通过)|\b(no|not|resolved|fixed|recovered|passed)\b/i.test(text)) return false;
  if (/(?:没(?:有)?|未)(?:能|全部)?(?:解决|修复|恢复|通过)(?:$|[，,])/.test(text)) return true;
  if (/没有|并未/.test(text)) return false;
  return /被.*拒绝|受阻|卡在|权限不足|无权|只有读权限|需要.*授权|等待.*批准|未通过|失败|超时|\b(blocked|denied|failed|timed out|waiting for)\b/i.test(text)
    || /(?:测试|构建|检查|流水线|任务|执行)(?:在.+)?(?:停了|停住了|中断了)$/.test(text);
}

function reportsResult(text: string): boolean {
  if (reportsNoRecurrence(text) || /没变|未变|未发现|未复现|没有重复|没有变化/.test(text)) return true;
  if (/未|还没|没有|无法|尚待|计划|将要|待确认|\b(not|never|pending)\b/i.test(text)) return false;
  return /已|通过了|(?:测试|检查|用例|复跑|重跑|回归|构建)全部通过$|成功|一致|确认了|发现了/.test(text)
    || /\b(identified|isolated|found|reproduced|resolved|recovered|approved|approval (?:was )?(?:granted|received)|did pass|fixed|implemented|built|tested|passed|verified|validated|confirmed|completed|merged|deployed)\b/i.test(text);
}

function closeUnclosedInlineCode(text: string): string {
  let openLength = 0;
  for (let i = 0; i < text.length;) {
    const char = text[i]!;
    if (char === '\\' && openLength === 0 && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (char !== '`') {
      i++;
      continue;
    }
    let length = 0;
    while (text[i + length] === '`') length++;
    if (openLength === 0) openLength = length;
    else if (length === openLength) openLength = 0;
    i += length;
  }
  return openLength > 0 ? `${text}${'`'.repeat(openLength)}` : text;
}

function escapeCardInline(raw: string, maxChars?: number): string {
  const cleaned = stripCardMarkdownImages(raw.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, '[mention]'))
    .replace(/\r?\n+/g, ' ')
    .trim();
  const clipped = maxChars !== undefined ? clipInlineChars(cleaned, maxChars) : cleaned;
  // Only truncation can leave a delimiter unclosed; leave valid mixed backtick
  // runs untouched so markdown-it's own pairing remains authoritative.
  const bounded = clipped === cleaned ? clipped : closeUnclosedInlineCode(clipped);
  return bounded
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/~~/g, '\\~\\~')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function escapeLinkLabel(raw: string, maxChars?: number): string {
  return escapeCardInline(raw, maxChars).replace(/\\\[/g, '（').replace(/\\\]/g, '）');
}

function clipInlineChars(raw: string, maxChars: number): string {
  const chars = Array.from(raw);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : raw;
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
    const bolded = repairCardStrongPunctuation(`**${text.replace(/\*\*/g, '')}**`);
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
  const titlePart = child.kind === 'subtopic' && child.url
    ? `[${escapeLinkLabel(rawTitle, maxChars)}](${child.url})`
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
