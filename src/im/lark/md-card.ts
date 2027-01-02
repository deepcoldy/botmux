/**
 * Markdown → Feishu interactive card v2 body builder.
 *
 * Shared by `cli.ts` (`botmux send`) and `core/worker-pool.ts` (bridge
 * fallback final_output forwarding) so a model reply going through either
 * path renders identically in the Lark thread — same chrome, same markdown
 * rendering, same table widget.
 *
 * Implementation note: parsing is delegated to `markdown-it` (CommonMark +
 * GFM tables) instead of hand-rolled regex. The previous regex-based fence
 * splitter mis-fired on two real cases observed in production:
 *   1. Code fences directly adjacent to a prose line (no blank line) — Feishu's
 *      markdown widget needs blank lines around fences, and the old splitter
 *      didn't enforce them, so fences leaked through as literal `\`\`\`` text.
 *   2. Nested 3-backtick fences — the non-greedy regex closed the outer fence
 *      at the first inner one, garbling everything after it.
 * markdown-it tokenizes correctly per CommonMark and gives us blank-line
 * normalization for free. For nested fences users should use 4+ backticks for
 * the outer block (CommonMark spec).
 */

import { compactTokenCount, formatReplyCost, type ReplyCostSnapshot } from '../../services/reply-turn-cost.js';
import { normalizeReplyFooterExtra, renderReplyFooterTemplate, resolveReplyFooterPolicy } from '../../services/reply-footer.js';
import type { GroupContextSharingStatus } from '../../services/group-context-settings-store.js';
import { compactReplyTimingSegment, hasReplyFooterSessionName, normalizeReplyConsoleUrl, normalizeReplyFooterSessionName, normalizeReplyTraceUrl, replyFooterSessionSegment, type ReplyCardPresentation } from '../../services/reply-card-render.js';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import MarkdownIt from 'markdown-it';
import { repairCardStrongPunctuation } from './card-strong-punctuation.js';
import { protectCardMarkdownUrls } from './card-markdown-urls.js';
import { readGlobalConfigBestEffort } from '../../global-config.js';
import { normalizeBrand, type Brand } from './lark-hosts.js';
import type Token from 'markdown-it/lib/token.mjs';
import StateInline from 'markdown-it/lib/rules_inline/state_inline.mjs';
import { t, type Locale } from '../../i18n/index.js';
import type { ModelFallbackState } from '../../types.js';
import {
  REPLY_CARD_FOOTER_ELEMENT_ID,
  REPLY_CARD_FOOTER_MARKER,
  replyCardHeadingElementId,
} from './reply-card-footer-signature.js';
import { buildFeedbackElement } from './skill-feedback-card.js';
import { buildReplyCardActionOverflow, buildReplyCardChromeRow, type ReplyCardActionBinding } from './reply-card-actions.js';
import { buildCompletionProposalElement } from './completion-proposal-card.js';
import { composeFinalCardSections } from './final-card-sections.js';
import type { FeedbackPolicy } from '../../services/feedback-policy.js';
import { isCardCostCurrency, type CardCostCurrency, type CardCostSnapshot } from '../../services/model-pricing.js';
import type { StatuslineQuota } from '../../services/statusline-snapshot.js';
export type { CardCostCurrency, CardCostSnapshot };
import type { CompletionProposalRecord } from '../../core/completion-proposal.js';
import type { ReplyCardHeader } from './reply-card-style.js';
import { buildTableFromTokens } from './table-style.js';
import {
  DEGRADED_TABLE_MAX_ROWS,
  VEGA_LITE_FENCE_LANGS,
  convertVegaLiteFence,
  degradedVegaLiteElements,
  type CardRenderDiagnostic,
  type VegaLiteConversion,
} from './vega-lite-chart.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from './turn-reply-card-size.js';
import { logger } from '../../utils/logger.js';
import {
  cardMarkdownImageReferences,
  FEISHU_IMG_KEY,
} from './card-markdown-image-references.js';

/** Room kept for chrome that callers attach *after* a card is built and
 * fitted — today the on-call group button (≈483B of request body), added by
 * `attachOncallGroupButton` in both `botmux send` and the daemon, and a
 * workflow node session's「工作流 ›」entry (≈0.8KB raw, ≈1KB escaped, with a
 * 128-char run id; `attachWorkflowSidebarEntry`). Reserved unconditionally;
 * it costs nothing when no button is attached. */
export const CARD_LATE_CHROME_RESERVE_BYTES = 2_000;

export type { CardRenderDiagnostic } from './vega-lite-chart.js';

export { REPLY_CARD_FOOTER_MARKER } from './reply-card-footer-signature.js';

const md = new MarkdownIt({ html: false, linkify: false, breaks: false });
// This parser only classifies images for removal. Include schemes such as
// file: that the HTML renderer rejects but Feishu may still treat as images.
const imageScanMd = new MarkdownIt({ html: false, linkify: false, breaks: false });
imageScanMd.validateLink = () => true;
const imageRuleParser = new MarkdownIt();
imageRuleParser.inline.ruler.enableOnly('image');
const parseImage = imageRuleParser.inline.ruler.getRules('')[0];
const MAX_LOCAL_HOME_LINK_REPAIRS = 256;
/** Keep structured replies readable without letting heading-heavy model output
 *  multiply schema-v2 body elements without bound. Each promoted heading can
 *  split one prose buffer into another element, so six keeps ordinary cards
 *  bounded while still covering the sections in a typical result report. */
const MAX_PROMOTED_CARD_HEADINGS = 6;
/** Feishu recommends at most five charts per card. Byte size is not budgeted
 * here: the only real limit is the 30KB card request body, which can only be
 * measured once the whole card exists (see `fitChartsToCardBudget`). */
const MAX_CARD_CHARTS = 5;
// https://open.feishu.cn/document/feishu-cards/card-json-v2-components/content-components/table
const MAX_CARD_TABLES = 5;

interface CardLayoutBudget {
  promotedHeadings: number;
  charts: number;
  diagnostics?: CardRenderDiagnostic[];
}

/** Every element produced for one ```vega-lite fence is tagged with the same
 * group so the post-assembly budget pass can step it down without re-parsing.
 * Stage 0 = chart, 1 = notice + 50-row table, 2 = notice + 10-row table,
 * 3 = notice only. */
interface ChartGroup {
  stage: 0 | 1 | 2 | 3;
  degraded: Extract<VegaLiteConversion, { ok: false }>;
  diagnostics?: CardRenderDiagnostic[];
}
const chartGroups = new WeakMap<object, ChartGroup>();
const STAGE_ROWS = [DEGRADED_TABLE_MAX_ROWS, DEGRADED_TABLE_MAX_ROWS, 10, 0] as const;

function tagChartGroup(elements: any[], group: ChartGroup): any[] {
  for (const element of elements) chartGroups.set(element, group);
  return elements;
}

/** Canonical chrome for ordinary Bot Session reply cards. The CLI send path
 *  and daemon final-output fallback both spread this object so layout cannot
 *  drift between an explicit `botmux send` and an automatic fallback reply. */
export const REPLY_CARD_CONFIG = {
  update_multi: true,
  width_mode: 'fill',
} as const;

export interface ReplyCardV2 {
  schema: '2.0';
  config: { update_multi: true; width_mode: 'default' | 'fill' };
  header?: ReplyCardHeader;
  body: { direction: 'vertical'; padding?: string; vertical_spacing?: string; elements: any[] };
}

/** Single envelope shared by direct sends and fallback reply-card builders. */
export function createReplyCard(
  elements: any[],
  header?: ReplyCardHeader,
): ReplyCardV2 {
  return {
    schema: '2.0',
    config: { ...REPLY_CARD_CONFIG },
    ...(header ? { header } : {}),
    body: { direction: 'vertical', elements },
  };
}

// Unified diff previews share the ordinary Markdown reply-card envelope.
// Keep diff parsing, colored body elements and preview budgeting beside the
// existing body builder; do not construct a parallel schema/config shell.
export interface DiffRow {
  kind: string;
  text: string;
  truncated?: boolean;
}

export interface DiffFile {
  path: string;
  oldPath: string;
  newPath: string;
  rows: DiffRow[];
  notes: string[];
  added: number;
  removed: number;
  header: boolean;
  binary: boolean;
}

export interface DiffCardResult {
  card: ReplyCardV2;
  bytes: number;
  statsScope: 'full' | 'preview';
  stats: { files: number | null; added: number | null; removed: number | null };
  preview: { files: number; rows: number; truncated: boolean; omittedFiles: number | null; reason?: 'input_too_large'; inputBytes?: number };
}

export const MAX_DIFF_INPUT_BYTES = 2 * 1024 * 1024;
export const DIFF_PREVIEW_BUDGET_BYTES = 18_000;

function failDiffLine(line: number, detail: string): never {
  throw new Error(`diff 第 ${line} 行：${detail}`);
}

function decodeDiffPath(raw: string): string {
  if (!raw.startsWith('"')) return raw.split('\t')[0];
  const bytes: number[] = [];
  const escapes: Record<string, number> = {n: 10, r: 13, t: 9, b: 8, f: 12, v: 11, a: 7, '\\': 92, '"': 34};
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] === '"') return new TextDecoder('utf-8', {fatal: true}).decode(Uint8Array.from(bytes));
    if (raw[i] === '\\') {
      const char = raw[++i];
      if (/[0-7]/.test(char ?? '')) {
        const octal = raw.slice(i).match(/^[0-7]{1,3}/)![0];
        const value = parseInt(octal, 8);
        if (value > 255) throw new Error('Git 路径的八进制转义无效');
        bytes.push(value);
        i += octal.length - 1;
      } else if (Object.hasOwn(escapes, char)) bytes.push(escapes[char]);
      else throw new Error('Git 路径的转义无效');
    } else {
      const point = raw.codePointAt(i)!;
      bytes.push(...Buffer.from(String.fromCodePoint(point)));
      if (point > 0xffff) i++;
    }
  }
  throw new Error('Git 路径引号未闭合');
}

function diffPathLabel(raw: string): string {
  const decoded = decodeDiffPath(raw);
  return decoded === '/dev/null' ? decoded : decoded.replace(/^[ab]\//, '');
}

export function parseUnifiedDiff(input: string, { allowIncomplete = false }: { allowIncomplete?: boolean } = {}): DiffFile[] {
  if (Buffer.byteLength(input, 'utf8') > MAX_DIFF_INPUT_BYTES) throw new Error('diff 输入超过 2MiB');
  const lines = input.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let pendingOld: string | undefined;
  let oldRemaining = 0;
  let newRemaining = 0;

  const createFile = (): DiffFile => {
    const next: DiffFile = {path: '文件', oldPath: '', newPath: '', rows: [], notes: [], added: 0, removed: 0, header: false, binary: false};
    files.push(next);
    return next;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const partialTail = allowIncomplete && i === lines.length - 1 && !input.endsWith('\n');
    // A byte-bounded prefix may stop in a header. Keep preceding visible rows
    // without inventing the trailing file/path/hunk. Content rows are retained.
    if (partialTail && (pendingOld !== undefined || (!(oldRemaining || newRemaining)
      && (line.startsWith('diff ') || line.startsWith('--- ') || line.startsWith('@@'))))) break;
    if (pendingOld !== undefined) {
      if (!file) failDiffLine(i + 1, '文件头缺少旧路径');
      if (!line.startsWith('+++ ')) failDiffLine(i + 1, '缺少 +++ 文件头');
      file.oldPath = diffPathLabel(pendingOld);
      file.newPath = diffPathLabel(line.slice(4));
      file.path = file.newPath === '/dev/null' ? file.oldPath : file.newPath;
      file.header = true;
      if (file.oldPath === '/dev/null') file.notes.push('新增文件');
      if (file.newPath === '/dev/null') file.notes.push('删除文件');
      pendingOld = undefined;
      continue;
    }
    if (line === '\\ No newline at end of file') {
      if (!file?.rows.length || file.rows.at(-1)!.kind === '@') failDiffLine(i + 1, '换行标记缺少对应内容行');
      file.rows.push({kind: '\\', text: line});
      continue;
    }
    if (oldRemaining || newRemaining) {
      if (!file) failDiffLine(i + 1, 'hunk 缺少文件');
      const kind = line[0];
      if (!['+', '-', ' '].includes(kind)) failDiffLine(i + 1, 'hunk 内容行缺少 +、- 或空格前缀');
      if (kind !== '+' && oldRemaining-- <= 0) failDiffLine(i + 1, '旧版本行数超出 hunk 声明');
      if (kind !== '-' && newRemaining-- <= 0) failDiffLine(i + 1, '新版本行数超出 hunk 声明');
      file.rows.push({kind, text: line.slice(1), ...(partialTail ? { truncated: true } : {})});
      if (kind === '+') file.added++;
      if (kind === '-') file.removed++;
      continue;
    }
    if (line.startsWith('diff --git ')) {
      file = createFile();
      const match = line.match(/^diff --git ("(?:\\.|[^"\\])*"|\S+) ("(?:\\.|[^"\\])*"|\S+)$/);
      if (match) file.path = diffPathLabel(match[2]);
      continue;
    }
    if (line.startsWith('--- ')) {
      if (!file || file.header || file.rows.length) file = createFile();
      pendingOld = line.slice(4);
      continue;
    }
    if (line.startsWith('@@')) {
      if (!file?.header) failDiffLine(i + 1, 'hunk 缺少文件头');
      const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/);
      if (!match) failDiffLine(i + 1, 'hunk 头格式无效');
      const values = [match[1], match[2] ?? '1', match[3], match[4] ?? '1'].map(Number);
      if (!values.every(Number.isSafeInteger)) failDiffLine(i + 1, 'hunk 数字超出范围');
      oldRemaining = values[1];
      newRemaining = values[3];
      file.rows.push({kind: '@', text: line});
      continue;
    }
    if (line.startsWith('rename from ') || line.startsWith('copy from ')) {
      if (!file) failDiffLine(i + 1, '重命名元数据缺少文件');
      file.oldPath = decodeDiffPath(line.replace(/^(rename|copy) from /, ''));
      file.notes.push(`原路径：${file.oldPath}`);
      continue;
    }
    if (line.startsWith('rename to ') || line.startsWith('copy to ')) {
      if (!file) failDiffLine(i + 1, '重命名元数据缺少文件');
      file.path = file.newPath = decodeDiffPath(line.replace(/^(rename|copy) to /, ''));
      file.notes.push(line.startsWith('rename') ? '重命名文件' : '复制文件');
      continue;
    }
    if (/^(Binary files |GIT binary patch)/.test(line)) {
      if (!file) failDiffLine(i + 1, '二进制标记缺少文件');
      file.binary = true;
      file.notes.push('二进制变更，无法显示文本 diff');
      continue;
    }
    if (file?.binary) continue;
    if (/^(new file mode|deleted file mode|old mode|new mode) /.test(line)) {
      if (!file) failDiffLine(i + 1, '模式元数据缺少文件');
      file.notes.push(line);
      continue;
    }
    if (line === '' || line.startsWith('diff ') || /^index |^(dis)?similarity index /.test(line)) continue;
    failDiffLine(i + 1, '不支持的 unified diff 内容');
  }
  if (!allowIncomplete && (pendingOld !== undefined || oldRemaining || newRemaining)) failDiffLine(lines.length, '文件头或 hunk 不完整');
  if (!files.length && input.trim() && !allowIncomplete) throw new Error('输入没有 unified diff 文件头');
  return allowIncomplete ? files.filter(file => (file.header && file.rows.length > 0) || file.notes.length > 0) : files;
}

function escapeDiffMarkdown(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/\\/g, '\\\\').replace(/([*_`\[\]~<>])/g, '\\$1');
}

function displayDiffPath(value: string): string {
  const controls: Record<string, string> = {'\r': '\\r', '\n': '\\n', '\t': '\\t', '\0': '\\0'};
  return value.replace(/[\r\n\t\0]/g, char => controls[char]!);
}

function renderDiffRow(row: DiffRow): string {
  const color = row.kind === '+' ? 'green' : row.kind === '-' ? 'red' : 'grey';
  const prefix = ['+', '-'].includes(row.kind) ? row.kind : row.kind === ' ' ? '·' : '';
  let text = row.text.slice(0, 1024);
  const last = text.charCodeAt(text.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
  if (row.truncated || row.text.length > 1024) text += '…';
  let content = escapeDiffMarkdown(text);
  const indent = content.match(/^[ \t]*/)![0].replace(/\t/g, '    ');
  content = '&nbsp;'.repeat(indent.length) + content.slice(content.match(/^[ \t]*/)![0].length);
  return `<font color='${color}'>${prefix}${content}</font>`;
}

export function buildDiffCard(files: DiffFile[], {summary = '', maxLines = 60, inputBytes, inputName, previewBudgetBytes = DIFF_PREVIEW_BUDGET_BYTES}: { summary?: string; maxLines?: number; inputBytes?: number; inputName?: string; previewBudgetBytes?: number } = {}): DiffCardResult {
  if (Buffer.byteLength(summary, 'utf8') > 4_000) throw new Error('摘要过长');
  if (!Number.isInteger(maxLines) || maxLines < 1 || maxLines > 200) throw new Error('max-lines 需要为 1–200');
  if (!Number.isInteger(previewBudgetBytes) || previewBudgetBytes < 200) throw new Error('previewBudgetBytes 非法');
  // The custom final validator reserves botmux_* IDs for host sections.
  // Preserve the shared heading presentation without carrying those IDs.
  const summaryElements = summary
    ? buildCardBodyElements(summary).map(({ element_id: _elementId, ...element }) => element)
    : [];
  const partial = inputBytes !== undefined && inputBytes > MAX_DIFF_INPUT_BYTES;
  const stats = {files: files.length, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0)};
  let count = Math.min(files.length, 20);
  let limit = maxLines;
  function assemble(): DiffCardResult {
    const elements: Record<string, unknown>[] = [];
    elements.push(...summaryElements);
    if (!partial) elements.push({tag: 'markdown', content: files.length ? `共 ${stats.files} 个文件，+${stats.added} / -${stats.removed}。完整内容请查看原始 diff 文件。` : '未检测到内容差异。'});
    else if (count === 0) elements.push({tag: 'markdown', text_size: 'notation', content: `<font color='grey'>diff 超限，${inputName ? escapeDiffMarkdown(displayDiffPath(inputName)) + '的' : ''}当前片段暂无可展示行，完整差异请查看原始文件。</font>`});
    let truncated = partial || count < files.length;
    const previewStats = { files: count, added: 0, removed: 0 };
    let shownRows = 0;
    for (const f of files.slice(0, count)) {
      const shown = f.rows.slice(0, limit);
      shownRows += shown.length;
      const lines = [...f.notes.map(note => `<font color='grey'>${escapeDiffMarkdown(displayDiffPath(note))}</font>`), ...shown.map(renderDiffRow)];
      const added = partial ? shown.filter(row => row.kind === '+').length : f.added;
      const removed = partial ? shown.filter(row => row.kind === '-').length : f.removed;
      previewStats.added += added; previewStats.removed += removed;
      const longLine = shown.some(row => row.truncated || row.text.length > 1024);
      const limited = partial || shown.length < f.rows.length || longLine;
      truncated ||= limited;
      const caption = limited ? `diff 超限，仅显示前${shown.length}行${partial ? '（计数仅预览）' : ''}${longLine ? '，长行已截断' : ''}。` : '';
      if (!lines.length) lines.push("<font color='grey'>无文本内容变化。</font>");
      elements.push({
        tag: 'collapsible_panel', expanded: false,
        header: {
          title: {tag: 'markdown', content: `**${escapeDiffMarkdown(displayDiffPath(f.path))}** <font color='green'>+${added}</font> <font color='red'>-${removed}</font>`},
          icon: {tag: 'standard_icon', token: 'down-small-ccm_outlined'},
          icon_position: 'right', icon_expanded_angle: -180,
        },
        border: {color: 'grey', corner_radius: '5px'}, padding: '8px 8px 8px 8px',
        elements: [
          {tag: 'markdown', content: lines.join('\n')},
          ...(caption ? [{tag: 'markdown', text_size: 'notation', content: `<font color='grey'>${caption}</font>`}] : []),
        ],
      });
    }
    if (count < files.length) elements.push({tag: 'markdown', text_size: 'notation', content: `<font color='grey'>另有 ${files.length - count} 个已读取文件未展开预览，完整内容请查看原始 diff 文件。</font>`});
    const card = createReplyCard(elements);
    return {card, bytes: Buffer.byteLength(JSON.stringify(card), 'utf8'), statsScope: partial ? 'preview' : 'full', stats: partial ? previewStats : stats, preview: {files: count, rows: shownRows, truncated, omittedFiles: partial ? null : files.length - count, ...(partial ? { reason: 'input_too_large' as const, inputBytes } : {})}};
  }
  let result = assemble();
  while (result.bytes > previewBudgetBytes && (limit > 1 || count > 0)) {
    if (limit > 1) limit = Math.max(1, Math.floor(limit / 2));
    else count = Math.floor(count / 2);
    result = assemble();
  }
  if (result.bytes > previewBudgetBytes) throw new Error('卡片摘要超过预览预算');
  return result;
}

export type LocalHomeLinkMode = 'filesystem' | 'lexical' | 'disabled';

/** Native usage facts rendered in a Bot reply-card footer. Context is the
 * latest context-window measurement; tokens are cumulative for the Session.
 * Missing facts are omitted independently and must never be estimated. */
export interface CardUsageSnapshot {
  modelPin?: ReturnType<typeof import('../../core/model-pin.js').modelPinView>;
  commentary?: readonly string[];
  toolActivity?: import('../../services/task-progress-activity.js').ToolActivity;
  /** Bounded descriptor for the current tool activity (file, test, PR, …). */
  toolDetail?: string;
  /** Call id of the current running tool from the structured signal. */
  toolActivityId?: string;
  /** Latest execution stage; drives the live "thinking" row between tools. */
  activityStage?: 'model_output' | 'tool_started' | 'tool_returned';
  /** Latest reasoning heading (Codex-style status line) shown while thinking. */
  thought?: string;
  /** Recent structured tool actions shown when the model has no narration. */
  recentTools?: readonly import('../../services/task-progress-activity.js').ToolProgressFact[];
  /** Rich per-step activity from the CoT channel (readable command/file/result
   *  descriptors, finished-step counts); preferred over the category fallback. */
  liveActivity?: import('../../services/task-progress-activity.js').LiveActivitySnapshot;
  /** False when the bot hides tool results (`thinkingCardToolResult=false`):
   *  the card keeps the ✓/✕ status and descriptor but omits result hints. */
  toolResultHints?: boolean;
  /** 旁路提取的话题内任务步骤与关联子话题 / 原生 Subagent 进度（受开关与 >=N 步门控控制）。 */
  taskProgress?: import('../../services/session-task-progress.js').SessionTaskProgressSnapshot;
  context: {
    usedTokens: number;
    windowTokens?: number;
    percentUsed?: number;
  } | null;
  tokens: {
    in: number;
    out: number;
    /** Optional cumulative cache reads / writes, both subsets of `in`. */
    cacheReadTokens?: number;
    cacheCreateTokens?: number;
  } | null;
  /** Delta for the latest user turn (small, matches the CLI TUI's per-turn
   *  ↑↓). Null for dialects without per-turn tracking. Rendered on the live
   *  streaming card; the reply-card footer stays compact and omits it. */
  turnTokens?: {
    in: number;
    out: number;
  } | null;
  /** Observed runtime model, or the configured launch model when unavailable. */
  model?: string;
  /** Optional presentation label, bound to its exact runtime ID below. */
  modelDisplayName?: string;
  modelDisplayNameModel?: string;
  /** Observed reasoning effort. Non-Claude CLIs may fall back to session configuration. */
  reasoningEffort?: string;
  /** Native settings can change before the running turn adopts them. */
  reasoningEffortSource?: 'selected' | 'last-execution';
  /** Session-only configuration; separate from the last executor-reported effort. */
  reasoningControl?: {
    inline?: { cli: 'codex-app' | 'antigravity'; model: string };
    /** Native CLI menu accepted this setting for the next turn. */
    nextTurn?: boolean;
    choices: readonly import('../../services/codex-reasoning-effort.js').CodexReasoningEffort[];
    selected?: string;
    pending: boolean;
    onlyloops?: { modelPicker: boolean; launchModel?: string; currentModel?: string; models?: readonly string[] };
    /** Claude's session-only setting is applied by the next CLI launch;
     *  `applyNow` reloads the idle session in place right after a pick. */
    claude?: { model: string; disabledBy?: 'env' | 'startup'; applyNow?: true };
  };
  /** Frozen TraeX backend variant selected for this session. */
  modelBackendVariant?: string;
  /** Claude model fallback in effect, rendered as its own notice line on the
   *  live card. It rides this snapshot rather than a 23rd positional arg on
   *  buildStreamingCard: every call site already forwards the snapshot (locked
   *  by test/streaming-card-usage-arg.test.ts), so no call site can forget it.
   *  Not a usage metric, but the same class of runtime identity as `model`. */
  modelFallback?: ModelFallbackState;
  /** Claude Code / Antigravity statusline 快照（`botmux statusline` 落盘，daemon 合并）。存在时
   *  上下文段渲染 `ctx N%`（含同源 `contextUsedTokens` 时渲染 `ctx 265.9K/1M (27%)`），并追加
   *  `5h N%` / `7d N%` 账号配额段。缺省 / null ⇒ 与无 statusline 时逐字节相同（只看 `context`）。 */
  quota?: StatuslineQuota | null;
  /** Per-session idle auto-compact toggle (core/idle-auto-compact.ts). Rides
   *  this snapshot for the same reason as `modelFallback`: every live-card call
   *  site already forwards it. Absent ⇒ unsupported here, toggle not rendered. */
  idleAutoCompact?: { enabled: boolean; minutes: number };
  /** 本机器人在本群的漏读提示/历史查阅状态，实时状态卡用；私聊不带，off 不渲染。 */
  contextSharing?: GroupContextSharingStatus;
  codexAppFollowUpMode?: { mode: 'steer' | 'queue'; revision: number; groupLocked: boolean };
  /** Per-session 缓存过期自动压缩 toggle (core/kimi-cache-expiry.ts), Kimi
   *  Code only. Absent ⇒ unsupported here, toggle not rendered. */
  kimiCacheExpiryAutoCompact?: { enabled: boolean };
  /** bots.json `streamingCardCommandButtons` this session can run (a Claude
   *  Code session botmux launched). Rides the snapshot like the toggles above
   *  so every live-card call site gets it. Index = position in the bot config. */
  executionDetails?: { token: string; count: number };
  commandButtons?: { label: string; digest: string }[];
  /** Latest `/advisor` result in this conversation (bots.json `claudeAdvisorButton`
   *  on): advisor on with its display name, or the CLI's own words when it
   *  set but will not use it. Absent ⇒ no note line. */
  advisorNote?: { kind: 'on'; name: string } | { kind: 'text'; text: string };
  /** This session's Advisor picker (bots.json `claudeAdvisorButton` on, a
   *  Claude Code version that takes the per-launch flag). Values are
   *  `default` | `on:<model>` | `off`. `pending`: the running process does not
   *  carry the saved choice yet; `nextStart`: no live process, so the next
   *  start applies it. Absent ⇒ no picker. */
  advisorControl?: { choices: string[]; selected: string; pending: boolean; nextStart?: true };
  /** bots.json `cardFooterExtension` 命令给出的自定义段（已收成短单行纯文本），
   *  渲染时转义并接在用量段末尾。缺省 ⇒ 与未配置时逐字节相同。 */
  extensionSegments?: string[];
  /** Cumulative provider credit consumption (e.g. Qoder hosted subscription models). */
  credits?: number;
  /** Session-cumulative cost when bot `costDisplay` is `'usd'` or `'cny'`. */
  cost?: CardCostSnapshot;
  replyCost?: ReplyCostSnapshot;
}

export interface ReplyEffortMenu {
  rootId: string;
  sessionId: string;
  nonce: string;
  control: NonNullable<CardUsageSnapshot['reasoningControl']>;
}

export interface ReplyCardFooter {
  /** Fully wrapped markdown content, reusable inside the voice-button row. */
  content: string;
  /** Standalone footer element used by ordinary reply cards. */
  element: {
    tag: 'markdown';
    element_id: typeof REPLY_CARD_FOOTER_ELEMENT_ID;
    text_size: 'notation';
    content: string;
  };
}

interface LocalHomeCandidate {
  id: number;
  start: number;
  end: number;
  value: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Find home-prefix occurrences that are worth asking markdown-it about. The
 * scan deliberately over-matches prose and code: a unique, URL-safe marker is
 * injected before each occurrence and only markers that markdown-it returns
 * as the start of a real `link_open` href are accepted. This keeps CommonMark
 * semantics (containers, code, tables, and all newline styles) in one parser
 * instead of recreating source maps or inline rules here.
 */
function collectLocalHomeLinkCandidates(
  input: string,
  relativeHome: string,
): LocalHomeCandidate[] {
  const homeOccurrence = new RegExp(
    `${escapeRegExp(relativeHome)}(?=$|[/?#>:()\\s\\\\])`,
    'gi',
  );
  const candidates: LocalHomeCandidate[] = [];
  for (const match of input.matchAll(homeOccurrence)) {
    const start = match.index;
    candidates.push({
      id: candidates.length,
      start,
      end: start + match[0].length,
      value: '',
    });
  }
  return candidates;
}

function chooseLinkMarkerPrefix(input: string): string {
  let prefix: string;
  do {
    prefix = `bmxlocallink${randomBytes(12).toString('hex')}x`;
  } while (input.includes(prefix));
  return prefix;
}

/** Return only candidates that markdown-it confirms start a real link href. */
function validateLocalHomeLinkCandidates(
  input: string,
  candidates: LocalHomeCandidate[],
): LocalHomeCandidate[] {
  if (candidates.length === 0) return [];

  const markerPrefix = chooseLinkMarkerPrefix(input);
  const markedParts: string[] = [];
  let sourceCursor = 0;
  for (const candidate of candidates) {
    const marker = `${markerPrefix}${candidate.id}x/`;
    markedParts.push(input.slice(sourceCursor, candidate.start), marker);
    sourceCursor = candidate.start;
  }
  markedParts.push(input.slice(sourceCursor));
  const marked = markedParts.join('');

  const byId = new Map(candidates.map(candidate => [candidate.id, candidate]));
  const confirmed = new Set<number>();
  const markerPattern = new RegExp(`^${escapeRegExp(markerPrefix)}(\\d+)x/`);
  const anyMarkerPattern = new RegExp(`${escapeRegExp(markerPrefix)}\\d+x/`, 'g');
  for (const token of md.parse(marked, {})) {
    if (token.type !== 'inline') continue;
    for (const child of token.children ?? []) {
      if (child.type !== 'link_open') continue;
      const href = child.attrGet('href') ?? '';
      const markerMatch = href.match(markerPattern);
      if (!markerMatch) continue;
      const id = Number(markerMatch[1]);
      const candidate = byId.get(id);
      if (!candidate) continue;
      const marker = markerMatch[0];
      candidate.value = md.normalizeLinkText(
        href.slice(marker.length).replace(anyMarkerPattern, ''),
      );
      confirmed.add(id);
    }
  }
  return candidates.filter(candidate => confirmed.has(candidate.id));
}

/**
 * Restore the leading slash when a model emits the current user's home path
 * as a relative Markdown link destination. Codex file links are normally
 * absolute (`/Users/alice/...` or `/home/alice/...`); without the slash,
 * Feishu resolves the destination as a relative URL and cannot open it.
 *
 * The repair is intentionally narrow: it only matches the current host home
 * prefix and only in destinations markdown-it recognizes as real inline links.
 * Web links, existing absolute paths, other users' homes, and general
 * relative links are left unchanged. An ambiguous home-shaped target is only
 * repaired when the absolute file exists and the same target does not exist
 * relative to the current working directory.
 */
export function normalizeLocalHomeLinks(
  input: string,
  homeDir = homedir(),
  cwd = process.cwd(),
  pathExists: (path: string) => boolean = existsSync,
  mode: LocalHomeLinkMode = 'filesystem',
): string {
  if (mode === 'disabled') return input;
  const relativeHome = homeDir.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!relativeHome || relativeHome === homeDir) return input;

  const homePrefix = new RegExp(`^${escapeRegExp(relativeHome)}(?=$|[/?#])`, 'i');
  const normalizedHome = resolve(homeDir);
  const pathExistence = new Map<string, boolean>();
  const cachedPathExists = (path: string): boolean => {
    let exists = pathExistence.get(path);
    if (exists === undefined) {
      exists = pathExists(path);
      pathExistence.set(path, exists);
    }
    return exists;
  };

  const confirmedDestinations = validateLocalHomeLinkCandidates(
    input,
    collectLocalHomeLinkCandidates(input, relativeHome),
  );
  // Filesystem mode caps synchronous probes over untrusted model output.
  // Lexical mode performs no I/O, so it can repair every confirmed link.
  const destinations = mode === 'filesystem'
    ? confirmedDestinations.slice(0, MAX_LOCAL_HOME_LINK_REPAIRS)
    : confirmedDestinations;
  const repairs: Array<{ start: number; end: number }> = [];
  for (const destination of destinations) {
    const homeMatch = destination.value.match(homePrefix);
    if (!homeMatch) continue;

    const relativeTarget = destination.value.split(/[?#]/, 1)[0];
    const absoluteTargetText = `${relativeHome}${destination.value.slice(homeMatch[0].length)}`
      .split(/[?#]/, 1)[0];
    const strippedRelativeTarget = relativeTarget.replace(/:\d+(?::\d+)?$/, '');
    const strippedAbsoluteTargetText = absoluteTargetText.replace(/:\d+(?::\d+)?$/, '');
    const targetTexts = [{ relative: relativeTarget, absolute: absoluteTargetText }];
    const hasPositionSuffix = strippedRelativeTarget !== relativeTarget &&
      strippedAbsoluteTargetText !== absoluteTargetText;
    if (hasPositionSuffix) {
      targetTexts.push({ relative: strippedRelativeTarget, absolute: strippedAbsoluteTargetText });
    }

    const targetCandidates = targetTexts.map(target => ({
      relative: resolve(cwd, target.relative),
      absolute: resolve('/', target.absolute),
    }));
    if (targetCandidates[0].absolute !== normalizedHome &&
        !targetCandidates[0].absolute.startsWith(`${normalizedHome}/`)) continue;

    // A numeric suffix can be a Codex source position. Never let removing it
    // create a second candidate outside HOME (for example `..:123`). In
    // filesystem mode the exact literal filename remains eligible; lexical
    // mode cannot distinguish it safely, so it leaves the link unchanged.
    const strippedCandidateIsSafe = targetCandidates.length === 1 ||
      targetCandidates[1].absolute === normalizedHome ||
      targetCandidates[1].absolute.startsWith(`${normalizedHome}/`);
    if (mode === 'lexical' && !strippedCandidateIsSafe) continue;

    if (mode === 'filesystem') {
      const safeCandidates = strippedCandidateIsSafe ? targetCandidates : targetCandidates.slice(0, 1);
      // Preserve the source spelling/case for cwd-relative disambiguation. On
      // a case-sensitive filesystem, `Home/alice/a` and `home/alice/a` differ.
      if (safeCandidates.some(target => cachedPathExists(target.relative))) continue;
      if (!safeCandidates.some(target => cachedPathExists(target.absolute))) continue;
    }

    const rawHome = input.slice(destination.start, destination.end);
    if (rawHome.toLowerCase() !== homeMatch[0].toLowerCase()) continue;
    repairs.push({ start: destination.start, end: destination.end });
  }

  if (repairs.length === 0) return input;
  const outputParts: string[] = [];
  let outputCursor = 0;
  for (const repair of repairs) {
    outputParts.push(input.slice(outputCursor, repair.start), `/${relativeHome}`);
    outputCursor = repair.end;
  }
  outputParts.push(input.slice(outputCursor));
  return outputParts.join('');
}

/** Default footer brand when a bot has no custom `brandLabel` configured. */
export const DEFAULT_BRAND_LABEL = '[botmux](https://github.com/deepcoldy/botmux)';

/**
 * Resolve the brand segment to render in a card footer from a bot's configured
 * `brandLabel` (see {@link resolveBrandLabel}):
 *   • `undefined` (unset)  → the default botmux link
 *   • `''` / whitespace    → `null` (brand suppressed)
 *   • any other string     → one trimmed line (markdown allowed)
 * Returning `null` lets callers drop the brand — and, when there's also no
 * recipient, the whole footer (HR included) — so an empty brand reads clean.
 */
export function brandFooterSegment(brand: string | undefined): string | null {
  if (brand === undefined) return DEFAULT_BRAND_LABEL;
  const normalized = brand
    .trim()
    .replace(/[ \t]*(?:\r\n?|\n|\u2028|\u2029)+[ \t]*/g, ' ');
  return normalized || null;
}

const COST_UNITS = [
  { threshold: 1, suffix: '' },
  { threshold: 1_000, suffix: 'K' },
  { threshold: 1_000_000, suffix: 'M' },
  { threshold: 1_000_000_000, suffix: 'B' },
] as const;

/**
 * Format session-cumulative cost for card usage segments (both reply-card
 * footers and live streaming status cards):
 *   - non-finite or `<= 0` → `null` (omitted)
 *   - `0 < amount < 0.01` → `<$0.01` / `<¥0.01`
 *   - `>= 0.01` → rounded to 2 decimals, with compact `K`/`M`/`B` units and
 *     boundary promotion (`999.996` → `$1.00K`, `999_996` → `$1.00M`).
 */
export function formatCardCost(cost: CardCostSnapshot | null | undefined): string | null {
  if (!cost) return null;
  const { amount, currency } = cost;
  if (!isCardCostCurrency(currency)) return null;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return null;
  const symbol = currency === 'usd' ? '$' : '¥';
  if (amount < 0.01) return `<${symbol}0.01`;
  let unitIndex = 0;
  while (unitIndex + 1 < COST_UNITS.length && amount >= COST_UNITS[unitIndex + 1].threshold) {
    unitIndex++;
  }
  let scaled = amount / COST_UNITS[unitIndex].threshold;
  while (unitIndex + 1 < COST_UNITS.length && Number(scaled.toFixed(2)) >= 1_000) {
    unitIndex++;
    scaled = amount / COST_UNITS[unitIndex].threshold;
  }
  return `${symbol}${scaled.toFixed(2)}${COST_UNITS[unitIndex].suffix}`;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function compactRuntimeLabel(value: string | undefined, maxLength: number): string | undefined {
  const normalized = value
    ?.trim()
    .replace(/[ \t]*(?:\r\n?|\n|\u2028|\u2029)+[ \t]*/g, ' ');
  if (!normalized) return undefined;
  const compact = normalized.length > maxLength
    ? `${normalized.slice(0, Math.max(1, maxLength - 1))}…`
    : normalized;
  return compact
    .replace(/[*_~`\[\]\\<>]/g, char => `\\${char}`)
    .replace(/ /g, '\u00a0');
}

/** Strip a leading `provider/` routing namespace from a model id so the card
 *  shows the bare model name (e.g. `model_hub/es1_orange_o48` \u2192
 *  `es1_orange_o48`). Only a clean single-token prefix (alphanumerics, `.`, `_`,
 *  `-`) followed by one slash is removed, so a value with no slash
 *  (`gpt-5.6-sol`) or arbitrary text containing a slash is returned unchanged. */
function stripModelProviderPrefix(value: string | undefined): string | undefined {
  if (!value) return value;
  return value.replace(/^[A-Za-z0-9._-]+\//, '');
}

/** Format usage as one segment shared by reply-card footers and the live
 * streaming card. The caller supplies native facts; this module only formats
 * them (it may derive ratios between supplied counts) and never infers a
 * context window or token count. Returns null when no
 * valid native metric is available.
 *
 * `variant`:
 *   - `'footer'` (default): minimal — context only. Reply-card footers are
 *     cramped (brand · usage · 发送给), so the large cumulative token string is
 *     dropped here (it lives on the streaming card / usage ledger). 上下文占用
 *     is the one glanceable "how full am I" metric worth keeping.
 *   - `'streaming'`: rich — context + `本轮 ↑X ↓Y`(per-turn delta, matches the
 *     CLI TUI) + `累计 ↑A ↓B`(session total) + `缓存命中 N%`(session cache
 *     reads over the cache-inclusive prompt total). The live card has room and
 *     refreshes during execution. */
/**
 * True when a context snapshot is at/over the compact threshold — the single
 * source of truth for BOTH the `建议压缩` hint appended by
 * {@link cardUsageFooterSegment} and the streaming card's red line colour.
 *
 * ⚠️ Callers must NOT re-derive this by string-matching the rendered segment for
 * the hint text: the hint is user-customizable copy (an override may even be the
 * empty string, which makes `includes()` match unconditionally and paints every
 * card red), and coupling colour to copy means editing a translation silently
 * changes behaviour. Ask this predicate instead.
 *
 * No percentage (a CLI that reports usedTokens but no window — Claude Code's
 * transcript has no context-window field) or no threshold ⇒ false, so the hint
 * and the colour can never fire on a snapshot that cannot be over any limit.
 */
export function contextOverCompactThreshold(
  usage: CardUsageSnapshot,
  threshold: number | undefined,
): boolean {
  const pct = contextPercentUsed(usage);
  return pct !== undefined && isNonNegativeFinite(threshold) && pct >= threshold;
}

/** Rounded, clamped context percentage, or undefined when the CLI reports no
 *  window (⇒ no percentage to show). Shared so the footer text and
 *  {@link contextOverCompactThreshold} can never disagree on the value. */
export function contextPercentUsed(usage: CardUsageSnapshot): number | undefined {
  // statusline 给的 contextPercent 优先（Claude Code 的 transcript 本身没有窗口字段，
  // 这是它唯一的百分比来源）；当 quota 仅携带同源 contextUsedTokens（缺 contextPercent）时，
  // 不回退到不同来源的 usage.context.percentUsed，避免把两套口径混拼。
  const hasQuotaTokens = usage.quota != null
    && isNonNegativeFinite(usage.quota.contextUsedTokens)
    && usage.quota.contextUsedTokens > 0;
  const pct = hasQuotaTokens
    ? usage.quota?.contextPercent
    : (usage.quota?.contextPercent ?? usage.context?.percentUsed);
  return isNonNegativeFinite(pct)
    ? Math.min(100, Math.round(pct))
    : undefined;
}

/** 配额百分比（5h / 7d）：与上下文同口径 round + clamp；非法值 ⇒ undefined（省略该段）。 */
function quotaPercent(value: unknown): number | undefined {
  return isNonNegativeFinite(value) ? Math.min(100, Math.round(value)) : undefined;
}

/** Compact countdown to a future quota reset deadline (e.g. `<1m`, `42m`, `4h17m`, `2d3h`).
 *  Returns undefined for missing, non-finite, or already-elapsed deadlines. */
export function formatQuotaResetCountdown(
  resetsAtMs: number | undefined,
  nowMs: number = Date.now(),
): string | undefined {
  if (typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs) || !Number.isFinite(nowMs)) return undefined;
  const diffMs = resetsAtMs - nowMs;
  if (diffMs <= 0) return undefined;
  if (diffMs < 60_000) return '<1m';
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (totalHours < 24) return mins > 0 ? `${totalHours}h${mins}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d${hours}h` : `${days}d`;
}

function formatQuotaBucket(
  label: string,
  usedPercent: number,
  opts: { remaining: boolean; resetText?: string; locale?: Locale },
): string {
  const pctText = opts.remaining
    ? t('card.usage.quota_remaining', { pct: Math.max(0, Math.min(100, 100 - usedPercent)) }, opts.locale)
    : `${usedPercent}%`;
  return opts.resetText ? `${label} ${pctText} (${opts.resetText})` : `${label} ${pctText}`;
}

interface CardUsageFooterParts {
  context?: string;
  quota?: string;
  quotaRemaining?: string;
  quota5hPct?: string;
  quota5hRemainingPct?: string;
  quota5hReset?: string;
  quota7dPct?: string;
  quota7dRemainingPct?: string;
  quota7dReset?: string;
  credits?: string;
  cost?: string;
  extension?: string;
  turn?: string;
  tokens?: string;
  tokensRaw?: string;
  inputTokens?: string;
  outputTokens?: string;
  cacheHit?: string;
  cacheHitPct?: string;
}

function cardUsageFooterParts(
  usage: CardUsageSnapshot,
  locale?: Locale,
  variant: 'footer' | 'streaming' = 'footer',
  opts?: {
    compactHintThreshold?: number;
    includeTokens?: boolean;
    showQuotaRemaining?: boolean;
    includeQuotaReset?: boolean;
    nowMs?: number;
  },
): CardUsageFooterParts {
  const out: CardUsageFooterParts = {};
  const quota = usage.quota ?? undefined;
  const quotaUsedTokens = quota && isNonNegativeFinite(quota.contextUsedTokens) && quota.contextUsedTokens > 0
    ? quota.contextUsedTokens
    : undefined;
  const quotaPct = quota ? contextPercentUsed(usage) : undefined;
  if (quota && (quotaUsedTokens !== undefined || quotaPct !== undefined)) {
    // statusline 路径（Claude Code / Antigravity）：
    // 当 statusline 同源提供了 contextUsedTokens（或经同一会话 transcript + statusline 窗口回退）
    // 时，渲染 `ctx 265.9K/1M (27%)`（缺窗口时 `ctx 265.9K (27%)`，缺百分比时 `ctx 4.1K`），
    // 不回落到不同来源的 transcript 绝对值；缺省时保持纯百分比 `ctx 23%`。「建议压缩」提示同源同阈值。
    const overThreshold = contextOverCompactThreshold(usage, opts?.compactHintThreshold);
    const windowTokens = quota.contextWindowTokens;
    let ctxText: string;
    if (quotaUsedTokens !== undefined) {
      const used = compactTokenCount(quotaUsedTokens);
      const windowSuffix = isNonNegativeFinite(windowTokens) && windowTokens > 0
        ? `/${compactTokenCount(windowTokens)}`
        : '';
      const percentSuffix = quotaPct !== undefined ? ` (${quotaPct}%)` : '';
      ctxText = `${t('card.usage.ctx', undefined, locale)} ${used}${windowSuffix}${percentSuffix}`;
    } else {
      ctxText = `${t('card.usage.ctx', undefined, locale)} ${quotaPct}%`;
    }
    out.context = ctxText
      + (overThreshold ? ` · ${t('card.context.compact_hint', undefined, locale)}` : '');
  } else if (usage.context && isNonNegativeFinite(usage.context.usedTokens)) {
    const window = usage.context.windowTokens;
    const hasWindow = isNonNegativeFinite(window) && window > 0;
    const pct = contextPercentUsed(usage);
    // 「建议压缩」提示（streaming 卡片）。曾经它是**独立一行** `📊 上下文 N%`，
    // 与本 footer 同源（都读 percentUsed）⟹ 同一个百分比在一张卡上出现两次，
    // 且那一行还比这里少了绝对值。现在只在这一行的上下文段尾追加提示，不再多占一行。
    // 无百分比（Claude Code 的 transcript 没有上下文窗口字段）时天然不触发。
    const overThreshold = contextOverCompactThreshold(usage, opts?.compactHintThreshold);
    if (usage.context.usedTokens === 0 && !hasWindow && pct !== undefined) {
      // Ratio-only context measurement (e.g. Qoder hosted models that report
      // context_usage_ratio without exposing token counts): render `ctx 11%`
      // instead of a misleading `上下文 0 (11%)`.
      out.context = `${t('card.usage.ctx', undefined, locale)} ${pct}%`
        + (overThreshold ? ` · ${t('card.context.compact_hint', undefined, locale)}` : '');
    } else {
      const used = compactTokenCount(usage.context.usedTokens);
      const windowSuffix = hasWindow
        ? `/${compactTokenCount(window)}`
        : '';
      const percentSuffix = pct !== undefined ? ` (${pct}%)` : '';
      const suffix = `${windowSuffix}${percentSuffix}`;
      out.context = `${t('card.usage.context', undefined, locale)} ${used}${suffix}`
        + (overThreshold ? ` · ${t('card.context.compact_hint', undefined, locale)}` : '');
    }
  }
  // 账号级配额（statusline 独有）：5h / 7d 滚动窗口用量，footer 与 streaming 都渲染——
  // 它比 Token 累计更值得占 footer 的位置（用户关心的是「还能跑多久」）。
  // 窗口已滚动的桶在读取端已被丢弃（readStatuslineSnapshot），这里只看是否有值。
  if (quota) {
    const nowMs = opts?.nowMs ?? Date.now();
    const showRemaining = opts?.showQuotaRemaining === true;
    const includeReset = opts?.includeQuotaReset === true;
    const quotaParts: string[] = [];
    const remainingParts: string[] = [];
    const fiveHour = quotaPercent(quota.fiveHourPercent);
    if (fiveHour !== undefined) {
      const label5h = t('card.usage.quota_5h', undefined, locale);
      const reset5h = formatQuotaResetCountdown(quota.fiveHourResetsAtMs, nowMs);
      out.quota5hPct = `${fiveHour}%`;
      out.quota5hRemainingPct = `${Math.max(0, Math.min(100, 100 - fiveHour))}%`;
      if (reset5h) out.quota5hReset = reset5h;
      const resetArg = includeReset ? reset5h : undefined;
      quotaParts.push(formatQuotaBucket(label5h, fiveHour, { remaining: showRemaining, resetText: resetArg, locale }));
      remainingParts.push(formatQuotaBucket(label5h, fiveHour, { remaining: true, resetText: resetArg, locale }));
    }
    const sevenDay = quotaPercent(quota.sevenDayPercent);
    if (sevenDay !== undefined) {
      const label7d = t('card.usage.quota_7d', undefined, locale);
      const reset7d = formatQuotaResetCountdown(quota.sevenDayResetsAtMs, nowMs);
      out.quota7dPct = `${sevenDay}%`;
      out.quota7dRemainingPct = `${Math.max(0, Math.min(100, 100 - sevenDay))}%`;
      if (reset7d) out.quota7dReset = reset7d;
      const resetArg = includeReset ? reset7d : undefined;
      quotaParts.push(formatQuotaBucket(label7d, sevenDay, { remaining: showRemaining, resetText: resetArg, locale }));
      remainingParts.push(formatQuotaBucket(label7d, sevenDay, { remaining: true, resetText: resetArg, locale }));
    }
    if (quotaParts.length > 0) {
      out.quota = quotaParts.join(' · ');
      out.quotaRemaining = remainingParts.join(' · ');
    }
  }
  if (isNonNegativeFinite(usage.credits) && usage.credits > 0) {
    const formattedCredits = usage.credits.toFixed(2);
    if (Number(formattedCredits) > 0) {
      out.credits = `${formattedCredits} credits`;
    }
  }
  const formattedCost = variant === 'footer' && usage.replyCost
    ? formatReplyCost(usage.replyCost, {
        turn: t('card.usage.turn', undefined, locale),
        cache: t('card.usage.cache_hit', undefined, locale),
        total: t('card.usage.total', undefined, locale),
      })
    : formatCardCost(usage.cost);
  if (formattedCost) {
    out.cost = formattedCost;
  }
  // 自定义扩展段（cardFooterExtension）：footer 与 streaming 都渲染，排在账号配额之后。
  const extParts: string[] = [];
  for (const segment of usage.extensionSegments ?? []) {
    const text = segment.trim();
    if (text) extParts.push(escapeCardPlainText(text));
  }
  if (extParts.length > 0) out.extension = extParts.join(' · ');

  // Footer variant omits token breakdown by default to keep the reply-card
  // footer compact; opt in via `opts.includeTokens` (replyFooterTokens or
  // replyFooterTemplate) to include session cumulative tokens and cache hit rate.
  if (variant !== 'streaming' && !opts?.includeTokens) {
    return out;
  }
  // Per-turn delta (streaming only): small ↑↓ for the latest turn, labelled 本轮.
  const turn = variant === 'streaming' ? usage.turnTokens : undefined;
  if (turn
    && isNonNegativeFinite(turn.in)
    && isNonNegativeFinite(turn.out)
    && (turn.in > 0 || turn.out > 0)) {
    out.turn = `${t('card.usage.turn', undefined, locale)} `
      + `↑${compactTokenCount(turn.in)} ↓${compactTokenCount(turn.out)}`;
  }
  if (usage.tokens
    && isNonNegativeFinite(usage.tokens.in)
    && isNonNegativeFinite(usage.tokens.out)
    // Suppress an all-zero token line: a brand-new session (or a synthetic /
    // zero-usage transcript record read before the real turn lands) yields
    // in=out=0, which would render a meaningless "↑0 ↓0". Omit it like any
    // other missing metric until there is real usage to show.
    && (usage.tokens.in > 0 || usage.tokens.out > 0)) {
    const inputText = compactTokenCount(usage.tokens.in);
    const outputText = compactTokenCount(usage.tokens.out);
    out.inputTokens = inputText;
    out.outputTokens = outputText;
    out.tokensRaw = `↑${inputText} ↓${outputText}`;
    out.tokens = `${t('card.usage.total', undefined, locale)} ${out.tokensRaw}`;
    // Session cache hit rate: cache reads over the cache-inclusive prompt total.
    // Dialects without cache fields still fold to 0/0, which is "unknown", not
    // "0% hit" — so require one of the counters to be present and non-negative,
    // and some cache activity. A session whose cache is only written (a remote
    // provider reporting cacheCreate alone, or a first-turn Claude prompt) thus
    // honestly renders 0%.
    const cacheReadRaw = usage.tokens.cacheReadTokens;
    const cacheCreateRaw = usage.tokens.cacheCreateTokens;
    const cacheRead = isNonNegativeFinite(cacheReadRaw) ? cacheReadRaw : undefined;
    const cacheCreate = isNonNegativeFinite(cacheCreateRaw) ? cacheCreateRaw : undefined;
    if (usage.tokens.in > 0
      && (cacheRead !== undefined || cacheCreate !== undefined)
      && ((cacheRead ?? 0) > 0 || (cacheCreate ?? 0) > 0)) {
      // floor, not round: 99.6% must not read as "100%" (everything cached).
      // Multiply before dividing: (read / in) * 100 lands at x.99999… in
      // floating point for exact integer percentages (290000 / 1e6 → 28).
      // Token counts are integers far below 2^53 / 100, so read * 100 is exact.
      const pct = Math.min(100, Math.floor((cacheRead ?? 0) * 100 / usage.tokens.in));
      out.cacheHitPct = `${pct}%`;
      out.cacheHit = `${t('card.usage.cache_hit', undefined, locale)} ${pct}%`;
    }
  }
  return out;
}

export function cardUsageFooterSegment(
  usage: CardUsageSnapshot,
  locale?: Locale,
  variant: 'footer' | 'streaming' = 'footer',
  opts?: {
    compactHintThreshold?: number;
    includeTokens?: boolean;
    showQuotaRemaining?: boolean;
    includeQuotaReset?: boolean;
    nowMs?: number;
  },
): string | null {
  const p = cardUsageFooterParts(usage, locale, variant, opts);
  const parts = [
    p.context,
    p.quota,
    p.credits,
    p.cost,
    p.extension,
    p.turn,
    p.tokens,
    p.cacheHit,
  ].filter((part): part is string => Boolean(part));
  // Runtime identity is formatted separately by cardUsageRuntimeSegment. Keep
  // this function metric-only so callers can also render identity without usage.
  return parts.length > 0 ? parts.join(' · ') : null;
}

const COMPACT_EFFORT_LABELS: Readonly<Record<string, string>> = { medium: 'med', minimal: 'min' };

/** Format the effort token for the runtime identity segment and apply the
 *  provenance wording (`selected` vs `last-execution`) shared by the mapped and
 *  unmapped model-label branches. The mapped `Name (Effort)` form capitalizes
 *  the token (xhigh → XHigh); the raw branch keeps the executor's casing. */
function runtimeEffortLabel(
  reasoningEffort: string | undefined,
  source: CardUsageSnapshot['reasoningEffortSource'],
  locale: Locale | undefined,
  capitalize: boolean,
  showSource: boolean,
  abbreviate = false,
): string {
  const raw = compactRuntimeLabel(reasoningEffort, 10);
  if (!raw) return '';
  // 紧凑页脚只缩写超过 4 个字母的档位（medium → med、minimal → min），其余本来就短，原样保留。
  const compact = abbreviate ? (COMPACT_EFFORT_LABELS[raw.toLowerCase()] ?? raw) : raw;
  const effort = capitalize
    ? (compact === 'xhigh' ? 'XHigh' : compact.charAt(0).toUpperCase() + compact.slice(1))
    : compact;
  if (showSource && source === 'selected') return t('card.usage.effort_selected', { effort }, locale);
  if (showSource && source === 'last-execution') return t('card.usage.effort_last_execution', { effort }, locale);
  return effort;
}

/** Bold a compacted runtime label so the strong span closes no matter what
 * the caller puts right after it. A closing `**` preceded by punctuation only
 * closes when whitespace or punctuation follows; the signed footer appends an
 * invisible signature marker (U+2063, neither) directly after a model-only
 * segment, so a native label such as `Gemini 4 Hydrogen (Medium)` or a label
 * truncated to `…` rendered its asterisks literally. A trailing parenthesized
 * qualifier (ASCII or full-width) stays outside the bold, matching the mapped
 * `**Name** (Effort)` form; any other trailing punctuation run is moved past
 * the closer together with the whitespace before it. HTML entities (`&amp;`,
 * `&#35;`, `&#x23;`) move as one unit so splitting at their final `;` does
 * not corrupt the decoded text. An all-punctuation label is left unbolded
 * rather than emitting an unpairable delimiter. */
function strongRuntimeLabel(label: string): string {
  const { isMdAsciiPunct, isPunctChar } = md.utils;
  const punct = (char: string | undefined) => char !== undefined
    && (isMdAsciiPunct(char.codePointAt(0)!) || isPunctChar(char));
  // A complete trailing HTML entity (named / decimal / hex) is one unit:
  // moving only its `;` would leave `&amp` behind and change the visible text.
  const trailingEntity = /&(?:[A-Za-z][A-Za-z0-9]{1,31}|#\d{1,8}|#[xX][0-9A-Fa-f]{1,8});$/u;
  let head = label;
  let tail = '';
  for (let qualifier; (qualifier = /^(.*[^\s])(\u00a0\([^()]*\)|\u00a0?（[^（）]*）)$/su.exec(head));) {
    head = qualifier[1];
    tail = qualifier[2] + tail;
  }
  const chars = Array.from(head);
  let cut = chars.length;
  // An escape pair (`\]`) moves as one unit so no dangling backslash stays
  // inside the bold; whitespace (NBSP) left in front of the moved run would
  // stop the closer from closing, so it moves with it.
  for (;;) {
    const prefix = chars.slice(0, cut).join('');
    const entity = trailingEntity.exec(prefix);
    if (entity) {
      cut -= entity[0].length;
    } else if (cut >= 2 && chars[cut - 2] === '\\' && punct(chars[cut - 1])) {
      cut -= 2;
    } else if (cut > 0 && (punct(chars[cut - 1]) || /\s/u.test(chars[cut - 1]))) {
      cut--;
    } else {
      break;
    }
  }
  tail = chars.slice(cut).join('') + tail;
  head = chars.slice(0, cut).join('');
  if (!head) return label;
  return `**${head}**${tail}`;
}

/** Runtime identity shared by status and reply cards, independent of metrics.
 * Missing model/effort is never guessed. Keep the selected model ID intact
 * within the label budget: CLIs such as Cursor encode effort in that ID. */
export function cardUsageRuntimeSegment(
  usage: CardUsageSnapshot,
  locale?: Locale,
  options: { showEffortSource?: boolean; compact?: boolean } = {},
): string | null {
  // Strip a leading `provider/` routing prefix (e.g. `model_hub/es1_orange_o48`
  // \u2192 `es1_orange_o48`) so the card shows the bare model name, not the relay's
  // internal namespace. A value with no slash (e.g. `gpt-5.6-sol`) is untouched.
  // Keep the tail compact so the continuous usage paragraph wraps predictably.
  const mappedName = usage.model && usage.modelDisplayNameModel === usage.model
    ? compactRuntimeLabel(usage.modelDisplayName, 64) : null;
  const model = mappedName || compactRuntimeLabel(stripModelProviderPrefix(usage.model), 64);
  if (!model) return null;
  if (mappedName) {
    // Explicit labels own variant naming; the raw variant remains in the snapshot.
    // The effort-source qualifier is preserved exactly as on the raw-ID path.
    const label = runtimeEffortLabel(usage.reasoningEffort, usage.reasoningEffortSource, locale, true, options.showEffortSource !== false, options.compact === true);
    return `${strongRuntimeLabel(model)}${label ? ` (${label})` : ''}`;
  }
  const variant = usage.modelBackendVariant === 'standard'
    ? 'Standard'
    : usage.modelBackendVariant === 'max'
      ? 'Max'
      : '';
  const effortLabel = runtimeEffortLabel(usage.reasoningEffort, usage.reasoningEffortSource, locale, false, options.showEffortSource !== false, options.compact === true);
  const tail = [variant, effortLabel].filter(Boolean);
  return `${strongRuntimeLabel(model)}${tail.length > 0 ? `\u00a0${tail.join(' · ')}` : ''}`;
}

/** Friendly Claude model name for card copy: `claude-fable-5-1[1m]` → `Fable 5.1`,
 *  `claude-opus-5` → `Opus 5`, `claude-haiku-4-5-20251001` → `Haiku 4.5`.
 *  Anything that is not a recognised `claude-<family>-<major>[-<minor>][-<date>]`
 *  id keeps its raw form.
 *
 *  The minor is capped at TWO digits on purpose. Date-suffixed ids without a
 *  minor (`claude-opus-4-20250514`) otherwise let the minor group swallow the
 *  date and render "Opus 4.20250514"; with the cap the regex backtracks into
 *  the date branch and the id reads as plain "Opus 4". No real Claude minor has
 *  ever been longer than two digits. */
function claudeModelLabel(id: string): string {
  const bare = id.trim().replace(/\[[^\]]*\]$/, '').trim();
  const m = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{6,})?$/i.exec(bare);
  if (!m) return id.trim();
  const family = m[1].toLowerCase();
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}

/** Escape markdown control characters without the non-breaking-space rewrite
 *  compactRuntimeLabel applies — this notice is prose, not a compact tail. */
function escapeCardPlainText(value: string): string {
  return value.replace(/[*_~`\[\]\\<>]/g, char => `\\${char}`);
}

const MODEL_FALLBACK_LABEL_MAX = 32;
/** Tighter than the model cap: `trigger` / `apiRefusalCategory` are raw
 *  provider strings that ride in parentheses at the end of an already-full
 *  line, and unlike a model id nothing about them is worth more than a glance.
 *  Real values (`overloaded`, `model_not_found`, `cyber`) fit easily. */
const MODEL_FALLBACK_REASON_MAX = 24;

/** Bound one transcript-derived token of the notice and force it onto ONE line.
 *  Every token here comes from Claude's own record, so it can carry newlines,
 *  control characters or an arbitrarily long `/model` alias — any of which
 *  would break the single-line footnote the notice is. Real values are well
 *  under the caps (the longest Claude id, `claude-haiku-4-5-20251001`, is 25
 *  chars), so this only ever bites a pathological value. */
function compactNoticeToken(value: string, maxLength: number): string {
  const normalized = value
    // C0/C1 controls (newlines included) plus the Unicode line/paragraph
    // separators, flattened to a space before whitespace is collapsed.
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const compact = normalized.length > maxLength
    ? `${normalized.slice(0, Math.max(1, maxLength - 1))}\u2026`
    : normalized;
  return escapeCardPlainText(compact);
}

function fallbackModelText(id: string): string {
  return compactNoticeToken(claudeModelLabel(id), MODEL_FALLBACK_LABEL_MAX);
}

/** One-line notice for a model fallback still in effect, or null when there is
 *  none. Only the model ids and the reason are rendered — Claude's own record
 *  carries a full paragraph of prose, which would swamp a status line. */
export function cardModelFallbackNotice(
  fallback: ModelFallbackState | undefined,
  locale?: Locale,
): string | null {
  if (!fallback?.originalModel || !fallback.fallbackModel) return null;
  const rawReason = fallback.kind === 'refusal'
    ? fallback.apiRefusalCategory
    : fallback.kind === 'unavailable' ? fallback.trigger : undefined;
  // The reason is a raw provider string straight out of the transcript, so it
  // gets the same one-line + bounded + escaped treatment as the model labels;
  // a multi-line or novel-length trigger would otherwise wreck the footnote.
  const compactReason = rawReason
    ? compactNoticeToken(rawReason, MODEL_FALLBACK_REASON_MAX)
    : '';
  const reason = compactReason
    ? t('card.model_fallback.reason', { reason: compactReason }, locale)
    : t('card.model_fallback.no_reason', undefined, locale);
  return t(`card.model_fallback.${fallback.kind}`, {
    originalModel: fallbackModelText(fallback.originalModel),
    fallbackModel: fallbackModelText(fallback.fallbackModel),
    reason,
  }, locale);
}

function formatReplyDuration(durationMs: number, locale?: Locale): string {
  // Round before splitting units so seconds never overflow into 60.0.
  const tenths = Math.round(durationMs / 100);
  if (tenths < 600) {
    return t('card.duration_seconds', { seconds: (tenths / 10).toFixed(1) }, locale);
  }
  const hours = Math.floor(tenths / 36000);
  const minutes = Math.floor((tenths % 36000) / 600);
  const seconds = (tenths % 600) / 10;
  const parts: string[] = [];
  if (hours > 0) parts.push(t('card.duration_hours', { hours }, locale));
  if (minutes > 0) parts.push(t('card.duration_minutes', { minutes }, locale));
  if (seconds > 0) {
    parts.push(t('card.duration_seconds', { seconds: seconds.toFixed(1) }, locale));
  }
  return parts.join(' ');
}

/** Whether a custom brand already carries this machine's console entry.
 *  Compare normalized markdown-link targets rather than a raw substring: a
 *  hand-written brand may spell the same entry with an uppercase host or no
 *  trailing slash, and an exact-substring check then renders two links. */
function brandSegmentHasConsoleEntry(brandSeg: string, consoleUrl: string): boolean {
  const entry = consoleUrl.replace(/\/+$/, '');
  for (const match of brandSeg.matchAll(/\]\(([^()\s]+)\)/gu)) {
    const href = normalizeReplyConsoleUrl(match[1]);
    if (href && href.replace(/\/+$/, '') === entry) return true;
  }
  return false;
}

/** 本机器人在本群的漏读提示/历史查阅状态；off（群功能关闭）与无状态（私聊、旧快照）一样不渲染，
 *  避免默认状态在每张卡上制造噪音。on/strict 才展示。 */
export function contextSharingSegment(status: GroupContextSharingStatus | undefined, locale?: Locale): string | null {
  if (!status || status === 'off') return null;
  return t(`card.context_sharing.${status}`, undefined, locale);
}

/** Build the one canonical footer shared by all Bot Session reply cards.
 * Ordering, i18n, the parser marker, grey styling, and recipient rendering live
 * here so direct sends and daemon fallbacks cannot drift apart. */
export function buildReplyCardFooter(opts: {
  brand?: string;
  recipientOpenIds?: readonly string[];
  usage?: CardUsageSnapshot;
  executionDurationMs?: number;
  waitingDurationMs?: number;
  presentation?: ReplyCardPresentation;
  locale?: Locale;
}): ReplyCardFooter | null {
  const policy = resolveReplyFooterPolicy(opts.presentation?.footerPreferences);
  if (!policy.enabled) return null;
  const rawBrandSeg = !policy.brand ? null : brandFooterSegment(opts.brand);
  const brandText = rawBrandSeg
    ? (policy.compact ? rawBrandSeg.replace(/^(✨\s*)?Powered by\s+(?=\[)/i, '$1') : rawBrandSeg)
    : null;
  const consoleUrl = normalizeReplyConsoleUrl(opts.presentation?.consoleUrl);
  const consoleText = rawBrandSeg && policy.console && consoleUrl && !brandSegmentHasConsoleEntry(rawBrandSeg, consoleUrl)
    ? `[${t('card.reply_console', undefined, opts.locale)}](${consoleUrl})`
    : null;
  const traceUrl = normalizeReplyTraceUrl(opts.presentation?.traceUrl);
  const traceText = rawBrandSeg && policy.console && traceUrl
    ? `[${t('card.reply_trace', undefined, opts.locale)}](${traceUrl})`
    : null;
  const footerUsageOpts = {
    includeTokens: policy.tokens,
    showQuotaRemaining: policy.quotaRemaining,
    includeQuotaReset: policy.quotaReset,
  };
  const usageParts = opts.usage && policy.usage
    ? cardUsageFooterParts(opts.usage, opts.locale, 'footer', footerUsageOpts)
    : undefined;
  const usageSeg = opts.usage && policy.usage
    ? cardUsageFooterSegment(opts.usage, opts.locale, 'footer', footerUsageOpts)
    : null;
  const runtimeSeg = opts.usage && policy.model
    ? cardUsageRuntimeSegment(opts.usage, opts.locale, { showEffortSource: policy.effortSource, compact: policy.compact })
    : null;
  const durationMs = opts.presentation?.timing?.executionDurationMs ?? opts.executionDurationMs;
  const hasDuration = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0;
  const waitingMs = opts.presentation?.timing?.waitingDurationMs ?? opts.waitingDurationMs;
  const hasWaiting = typeof waitingMs === 'number' && Number.isFinite(waitingMs) && waitingMs >= 0;
  const waitingText = hasWaiting && (!policy.compact || waitingMs > 5000)
    ? (policy.compact
        ? compactReplyTimingSegment('waiting', waitingMs)
        : t('card.waiting_duration', { duration: formatReplyDuration(waitingMs, opts.locale) }, opts.locale))
    : null;
  const durationText = hasDuration
    ? (policy.compact
        ? compactReplyTimingSegment('execution', durationMs)
        : t(opts.presentation?.timing?.executionInProgress ? 'card.execution_until_reply' : 'card.execution_duration',
            { duration: formatReplyDuration(durationMs, opts.locale) }, opts.locale))
    : null;
  const timingSeg = [waitingText, durationText].filter((x): x is string => Boolean(x)).join(' · ') || null;
  const shortSessionId = policy.session && opts.presentation?.shortSessionId;
  // 有名字只显示名字，没有名字退回短 ID；发出本会话话题时由出口兜底换回短 ID。
  const sessionSeg = replyFooterSessionSegment(
    policy.session ? normalizeReplyFooterSessionName(opts.presentation?.sessionName) : undefined,
    shortSessionId || undefined);
  const sharingSeg = policy.contextSharing
    ? contextSharingSegment(opts.presentation?.contextSharing, opts.locale) : null;
  const extraSeg = normalizeReplyFooterExtra(opts.presentation?.footerExtra) ?? null;
  // 收件人必须排最后，确保 Format A 中的 @ 位于签名标记之后，或独占整段。
  const recipientOpenIds = !policy.recipients ? [] : [...new Set((opts.recipientOpenIds ?? []).filter(Boolean))];
  const hasRecipient = recipientOpenIds.length > 0;
  const recipientSeg = hasRecipient
    ? (policy.compact ? '' : t('card.sent_to', undefined, opts.locale))
      + recipientOpenIds.map(id => `<at id=${id}></at>`).join(' ')
    : null;

  let parts: string[];
  let signMarker: boolean;
  if (policy.template) {
    const rendered = renderReplyFooterTemplate(policy.template, {
      brand: brandText,
      console: consoleText,
      trace: traceText,
      model: runtimeSeg,
      usage: usageSeg,
      context: usageParts?.context,
      quota: usageParts?.quota,
      quotaRemaining: usageParts?.quotaRemaining,
      quota5hPct: usageParts?.quota5hPct,
      quota5hRemainingPct: usageParts?.quota5hRemainingPct,
      quota5hReset: usageParts?.quota5hReset,
      quota7dPct: usageParts?.quota7dPct,
      quota7dRemainingPct: usageParts?.quota7dRemainingPct,
      quota7dReset: usageParts?.quota7dReset,
      credits: usageParts?.credits,
      cost: usageParts?.cost,
      tokens: usageParts?.tokens,
      tokensRaw: usageParts?.tokensRaw,
      inputTokens: usageParts?.inputTokens,
      outputTokens: usageParts?.outputTokens,
      cacheHit: usageParts?.cacheHit,
      cacheHitPct: usageParts?.cacheHitPct,
      extension: usageParts?.extension,
      timing: timingSeg,
      waiting: waitingText,
      duration: durationText,
      session: sessionSeg || null,
      contextSharing: sharingSeg,
      extra: extraSeg,
    });
    parts = [rendered, recipientSeg].filter((s): s is string => Boolean(s));
    const hasNonBrandContent = Boolean(
      usageSeg || runtimeSeg || hasDuration || hasWaiting || hasRecipient || sessionSeg || sharingSeg || extraSeg
      || (rendered && rendered !== brandText
        && rendered !== [brandText, consoleText].filter(Boolean).join(' · ')
        && rendered !== [brandText, consoleText, traceText].filter(Boolean).join(' · ')),
    );
    signMarker = hasNonBrandContent;
  } else {
    parts = [];
    if (brandText) parts.push(brandText);
    if (consoleText) parts.push(consoleText);
    if (traceText) parts.push(traceText);
    if (usageSeg) parts.push(usageSeg);
    if (runtimeSeg) parts.push(runtimeSeg);
    if (waitingText) parts.push(waitingText);
    if (durationText) parts.push(durationText);
    // 精简页脚把会话放在最前（#6008），一行放不下时最后才被挤掉；标准页脚仍排在计时之后。
    if (sessionSeg && policy.compact) parts.unshift(sessionSeg);
    else if (sessionSeg) parts.push(sessionSeg);
    if (sharingSeg) parts.push(sharingSeg);
    if (extraSeg) parts.push(extraSeg);
    if (recipientSeg) parts.push(recipientSeg);
    signMarker = Boolean(usageSeg || runtimeSeg || hasDuration || hasWaiting || hasRecipient || sessionSeg || sharingSeg || extraSeg);
  }
  if (parts.length === 0) return null;

  // The marker lets the parser identify a card's footer (and strip it before a
  // bot-to-bot relay). Keep it as invisible text beside the first ordinary
  // separator: a Markdown-link marker makes Lark render the separator dot as a
  // clickable Botmux website link. But a BRAND-ONLY footer (no usage or
  // recipient — the common case now that usageDisplay defaults to the streaming
  // card body and the reply-card footer is context-only) needs no marker:
  // appending it renders a dangling "botmux ·". The default/repository brand is
  // plain link text with no mention, so it cannot trigger bot-to-bot pollution
  // and does not need the ownership marker (the parser already treats a bare
  // repo link as ordinary content, matching the long-standing "brand-only is
  // undecidable, keep it" contract). Any footer carrying usage, timing, or a recipient
  // is still signed.
  let signedContent: string;
  if (!signMarker) {
    signedContent = parts.join(' · '); // brand/console only — no marker
  } else if (parts.length > 1) {
    signedContent = `${parts[0]} ·${REPLY_CARD_FOOTER_MARKER} ${parts.slice(1).join(' · ')}`;
  } else {
    // usage-only / recipient-only / single-line template — still marked for parsing.
    // 尾部紧挨会话名右定界符（2 个 U+2063）时与签名之间隔一个空格，
    // 否则连成 6 个，用途标记替换后长度错位、去名后又少 2 个，卡片用途会被认错。
    const endsWithSessionName = Boolean(sessionSeg && hasReplyFooterSessionName(sessionSeg) && parts[0].endsWith(sessionSeg));
    signedContent = `${parts[0]}${endsWithSessionName ? ' ' : ''}${REPLY_CARD_FOOTER_MARKER}`;
  }
  const content = `<font color='grey'>${signedContent}</font>`;
  return {
    content,
    element: {
      tag: 'markdown',
      element_id: REPLY_CARD_FOOTER_ELEMENT_ID,
      text_size: 'notation',
      content,
    },
  };
}

/** Compose the entire footer once: text, divider and optional voice/menu
 * actions. Footer, voice and the per-bot reply-card action menu share one
 * chrome row (stable id `botmux_reply_actions`) so the on-call button, long
 * card degradation and group-context projection can locate them. */
export function buildReplyCardFooterElements(
  opts: Parameters<typeof buildReplyCardFooter>[0] & {
    voiceButton?: Record<string, unknown>;
    actionMenu?: Record<string, unknown>;
    effortMenu?: ReplyEffortMenu;
  },
): any[] {
  const policy = resolveReplyFooterPolicy(opts.presentation?.footerPreferences);
  if (!policy.enabled) return [];
  const controls: Array<Record<string, unknown>> = [];
  const menu = opts.effortMenu;
  const inline = menu?.control.inline;
  const runtime = policy.model && opts.usage && inline && opts.usage.model === inline.model
    ? cardUsageRuntimeSegment({ ...opts.usage, reasoningEffort: undefined }, opts.locale) : null;
  let footer = buildReplyCardFooter(opts);
  if (footer && menu && inline && runtime && opts.usage && menu.control.choices.length) {
    // Keep the executed model in the receipt. The text selector supplies the effort and native chevron.
    const rest = buildReplyCardFooter({ ...opts, usage: { ...opts.usage, model: undefined } });
    footer = rest ?? buildReplyCardFooter({ ...opts, usage: { ...opts.usage, reasoningEffort: undefined } });
    if (rest) {
      controls.push({ tag: 'markdown', text_size: 'notation', content: `<font color='grey'>${runtime}</font>` });
    }
    const effort = runtimeEffortLabel(opts.usage.reasoningEffort, opts.usage.reasoningEffortSource,
      opts.locale, false, policy.effortSource, policy.compact);
    controls.push({
      tag: 'select_static', type: 'text',
      placeholder: { tag: 'plain_text', content: effort || t('card.effort.select', undefined, opts.locale) },
      behaviors: [{ type: 'callback', value: {
        action: 'set_reasoning_effort', session_id: menu.sessionId, root_id: menu.rootId,
        cli_id: inline.cli, reply_effort_nonce: menu.nonce, expected_model: inline.model,
        expected_effort: menu.control.selected ?? '',
      } }],
      options: menu.control.choices.map(value => ({
        value, text: { tag: 'plain_text', content: value + (value === menu.control.selected && menu.control.pending
          ? ' · ' + t('card.effort.restart_pending', undefined, opts.locale) : '') },
      })),
    });
  }
  if (policy.voice && opts.voiceButton) controls.push(opts.voiceButton);
  if (opts.actionMenu) controls.push(opts.actionMenu);
  if (!footer && controls.length === 0) return [];
  return [{ tag: 'hr' }, ...(controls.length > 0
    ? [buildReplyCardChromeRow({ footer, controls })]
    : [footer!.element])];
}

/** Clone a caller-supplied schema-2 card and append the canonical reply
 * footer. Returns null for cards without a v2 `body.elements` array or when a
 * caller-owned element already occupies the globally unique footer id. */
export function appendReplyCardFooterToV2Card(
  card: Record<string, unknown>,
  opts: Parameters<typeof buildReplyCardFooter>[0],
): Record<string, unknown> | null {
  const cloned = JSON.parse(JSON.stringify(card)) as Record<string, unknown>;
  if (cloned.schema !== '2.0') return null;
  const body = cloned.body as { elements?: unknown } | undefined;
  if (!body || !Array.isArray(body.elements)) return null;
  const header = cloned.header as {
    text_tag_list?: unknown;
    i18n_text_tag_list?: unknown;
  } | undefined;
  const i18nHeaderTagLists = header?.i18n_text_tag_list
    && typeof header.i18n_text_tag_list === 'object'
    ? Object.values(header.i18n_text_tag_list as Record<string, unknown>)
    : [];
  if (
    containsReplyCardFooterId(body.elements)
    || containsReplyCardFooterId(header?.text_tag_list)
    || containsReplyCardFooterId(i18nHeaderTagLists)
  ) {
    return null;
  }
  body.elements.push(...buildReplyCardFooterElements(opts));
  return cloned;
}

function containsReplyCardFooterId(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsReplyCardFooterId);
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.element_id === REPLY_CARD_FOOTER_ELEMENT_ID) return true;
  // Follow only documented component-child slots. Callback `value`, behavior
  // payloads, and other arbitrary business JSON are deliberately outside the
  // card component tree even when they contain tag/element_id-shaped fields.
  return containsReplyCardFooterId(record.elements)
    || containsReplyCardFooterId(record.columns)
    || containsReplyCardFooterId(record.actions)
    || containsReplyCardFooterId(record.extra);
}

function sliceLines(lines: string[], map: [number, number]): string {
  return lines.slice(map[0], map[1]).join('\n');
}

/** Visual column of a line's leading whitespace, expanding tabs to the next
 *  four-column tab stop (CommonMark indentation rules). */
function leadingIndentColumns(line: string): number {
  let column = 0;
  for (const ch of line) {
    if (ch === ' ') column++;
    else if (ch === '\t') column = (Math.floor(column / 4) + 1) * 4;
    else break;
  }
  return column;
}

/** Remove up to `columns` leading indentation columns from one line. Lines
 *  whose own indent is shallower lose exactly their leading whitespace, so
 *  outer list markers never swallow content characters. */
function stripLeadingColumns(line: string, columns: number): string {
  let column = 0;
  let index = 0;
  while (index < line.length && column < columns) {
    const ch = line[index];
    if (ch === ' ') {
      column++;
      index++;
    } else if (ch === '\t') {
      const next = (Math.floor(column / 4) + 1) * 4;
      if (next > columns) {
        // The target column lies inside this tab. Keep the residual columns
        // as spaces instead of leaving the whole tab, which would undo the
        // dedent for the rest of the line.
        return ' '.repeat(next - columns) + line.slice(index + 1);
      }
      column = next;
      index++;
    } else {
      break;
    }
  }
  return line.slice(index);
}

/**
 * Normalize a source fragment lifted out of a list container so its first
 * non-blank line starts at column 0. Feishu's Markdown parser treats a fragment
 * beginning at 4+ spaces as an indented code block; later sibling markers keep
 * their relative indentation because every line is dedented by the same column
 * count. Shallower lines (outer list markers) only lose their own indent.
 */
function dedentMarkdownFragment(text: string): string {
  const lines = text.split('\n');
  let columns = 0;
  for (const line of lines) {
    if (line.trim() !== '') {
      columns = leadingIndentColumns(line);
      break;
    }
  }
  if (columns <= 0) return text;
  return lines
    .map(line => (line.trim() === '' ? line : stripLeadingColumns(line, columns)))
    .join('\n');
}

const LIST_MARKER_PREFIX = /^[ \t>]*(?:[-*+]|\d+[.)])[ \t]+/;

/** A bare run of three or more identical bullets reparses as a thematic break.
 *  Escape those literal bullets so the marker line stays a list paragraph. */
function escapeThematicBreakRun(prefix: string): string {
  return prefix.replace(/([-*])(?:[ \t]+\1){2,}$/, run => run.replace(/[-*]/g, '\\$&'));
}

/** Consume one source marker per list item opened on the block's own line.
 *  Further marker-like text can belong to a table header (e.g. `- 1. A | B`). */
function leadingListMarker(line: string, tokens: Token[], block: number): string | null {
  const start = tokens[block].map![0];
  let length = 0;
  for (let i = block - 1; i >= 0; i--) {
    const parent = tokens[i];
    if (parent.nesting !== 1 || parent.map?.[0] !== start) break;
    if (parent.type !== 'list_item_open') continue;
    const match = LIST_MARKER_PREFIX.exec(line.slice(length));
    if (!match) break;
    length += match[0].length;
  }
  if (!length) return null;
  return escapeThematicBreakRun(line.slice(0, length).trim());
}

/** Remove a list marker prefix from the first line of a lifted quote. Quotes
 *  that start on the same line as their list marker otherwise re-enter the
 *  same list/quote node after dedenting and recurse without shrinking. */
function stripListMarkerBeforeQuote(source: string): string {
  const firstLineEnd = source.indexOf('\n');
  const firstLine = firstLineEnd === -1 ? source : source.slice(0, firstLineEnd);
  if (!LIST_MARKER_PREFIX.test(firstLine)) return source;
  const quoteStart = firstLine.indexOf('>');
  if (quoteStart <= 0) return source;
  const columns = leadingIndentColumns(firstLine.slice(0, quoteStart).replace(/[^\t]/g, ' '));
  const rest = firstLineEnd === -1 ? '' : source.slice(firstLineEnd).split('\n')
    .map(line => stripLeadingColumns(line, columns)).join('\n');
  return firstLine.slice(quoteStart) + rest;
}

/**
 * Drop quote-marker-only separator lines at the edges of a fragment that was
 * split out of a lifted blockquote. Without this, a blank `>` line sitting
 * between a table/fence and the next prose becomes its own empty quote element.
 * Internal separator lines are preserved to keep paragraphs apart.
 */
function trimQuoteBoundaryLines(text: string): string {
  const lines = text.split('\n');
  const isSeparator = (line: string): boolean => /^[ \t>]*\r?$/.test(line);
  let start = 0;
  let end = lines.length;
  while (start < end && isSeparator(lines[start]!)) start++;
  while (end > start && isSeparator(lines[end - 1]!)) end--;
  return lines.slice(start, end).join('\n');
}

/** Find index of the matching close token at the same nesting depth. */
function findMatchingClose(tokens: Token[], openIdx: number): number {
  const open = tokens[openIdx];
  const close = open.type.replace(/_open$/, '_close');
  let depth = 1;
  for (let j = openIdx + 1; j < tokens.length; j++) {
    if (tokens[j].type === open.type) depth++;
    else if (tokens[j].type === close) {
      depth--;
      if (depth === 0) return j;
    }
  }
  return tokens.length - 1;
}

/**
 * Defensive unescape: when a line consists solely of 3+ backslash-escaped
 * backticks (with optional ≤3-space indent and an info string with no
 * backticks), strip the backslashes so markdown-it sees a real fence.
 *
 * This shields against a common LLM/shell bug: writing `botmux send "$(cat
 * <<'EOF' \`\`\` ... \`\`\` EOF)"` puts literal `\\\`` into the markdown
 * because the model over-escapes inside a single-quoted heredoc. markdown-it
 * then treats each `\\\`` as a CommonMark backslash-escape (literal backtick),
 * so no fence opens and the code block renders as flat text in the card.
 *
 * The regex is intentionally tight — only whole lines that are pure escaped
 * fences are touched. Inline `\\\`` and code-block bodies that mention
 * `\\\`\\\`\\\`` (e.g. a markdown tutorial) are unaffected.
 */
function unescapeFenceLines(input: string): string {
  return input.replace(/^[ ]{0,3}(?:\\`){3,}[^\n`]*$/gm, m => m.replace(/\\`/g, '`'));
}

/** Resolve real Markdown images, preserving code examples and untouched source.
 * The image-only rule supplies exact source spans; the full parser above
 * decides which occurrences are actually images rather than literal code. */
export async function resolveCardMarkdownImages(
  input: string,
  resolveSource: (source: string) => Promise<string | undefined>,
): Promise<string> {
  input = repairQuotedListFences(input);
  const references = cardMarkdownImageReferences(input);
  if (!references.length) return input;
  const env: Record<string, unknown> = {};
  imageScanMd.parse(input, env);
  const parts: string[] = [];
  let cursor = 0;
  for (const reference of references) {
    if (reference.position < cursor || FEISHU_IMG_KEY.test(reference.source)) continue;
    const state = new StateInline(input, imageScanMd, env, []);
    state.pos = reference.position;
    if (!parseImage(state, false)) continue;
    const token = state.tokens.at(-1);
    if (token?.type !== 'image' || token.attrGet('src') !== reference.source) continue;
    const key = await resolveSource(reference.source);
    if (!key || !FEISHU_IMG_KEY.test(key)) continue;
    parts.push(input.slice(cursor, reference.position), `![${token.content}](${key})`);
    cursor = state.pos;
  }
  return parts.join('') + input.slice(cursor);
}

function normalizeCardImages(input: string, omitAll = false): string {
  const unsupported = new Set(cardMarkdownImageReferences(input)
    .filter(image => omitAll || !FEISHU_IMG_KEY.test(image.source)).map(image => image.position));
  return input.replace(/!\[/g, (match: string, offset: number) =>
    unsupported.has(offset) ? '[Image omitted] [' : match);
}

/**
 * Omit-all normalization must reach a fixed point. One replacement pass can
 * resynchronize the parser: it inserts a bracketed notice (`[Image omitted] [`),
 * and the extra bracket text can change how an OUTER link's text/destination
 * parses — an image token that was inert inside the link's destination can
 * surface as a live image token when the output is re-parsed. A single pass
 * therefore does not guarantee "zero image tokens". Iterate until the scan
 * reports none. Termination is bounded by the input: every differing pass
 * replaces at least one literal `![` with text that contains no `!`, so the
 * count of `![` strictly decreases (fuzzed: nested-link carriers converge in
 * <=3 passes).
 */
function omitAllCardImagesToFixedPoint(input: string): string {
  let current = input;
  for (;;) {
    const next = normalizeCardImages(current, true);
    if (next === current) return current;
    current = next;
  }
}

/**
 * Neutralize every Markdown image token in display-only text (the turn
 * reply-card's process panel: progress narration, thinking, tool labels and
 * results). Such text has no upload/key-resolution path, so any image syntax —
 * `img:N` placeholders, local paths, URLs, even a well-formed Feishu key —
 * would be validated by Feishu as part of the *whole* card, collapsed panel
 * included. One bad key rejects the entire card (230099 / 200570 "card contains
 * invalid image keys"), and the whole-card image fallback then removes the
 * valid body images too. Code spans/fences, escaped syntax and ordinary links
 * are left intact; the body rendering pipeline keeps its own key-aware
 * normalization and is unaffected.
 */
export function stripCardMarkdownImages(input: string): string {
  return omitAllCardImagesToFixedPoint(input);
}

/** Last-resort image-free version of a rejected reply card. Keep the card
 * envelope, text, tables, code and controls so existing delivery accounting
 * can continue to use the same message type and provider UUID. */
export function omitReplyCardImages(cardJson: string): string {
  let card: unknown;
  try { card = JSON.parse(cardJson); } catch { return cardJson; }
  let changed = false;
  const visit = (value: unknown, markdownFields?: ReadonlySet<string>): unknown => {
    if (Array.isArray(value)) return value.map(child => visit(child, markdownFields));
    if (!value || typeof value !== 'object') return value;
    if ('tag' in value && value.tag === 'img') {
      changed = true;
      const alt = 'alt' in value ? value.alt : undefined;
      const text = typeof alt === 'string' ? alt
        : alt && typeof alt === 'object' && 'content' in alt && typeof alt.content === 'string'
          ? alt.content : '';
      return { tag: 'markdown', content: `[Image omitted] ${md.utils.escapeHtml(text).replace(/[\\`*_[\]<>!]/g, '\\$&')}`.trim() };
    }
    const tableFields = 'tag' in value && value.tag === 'table' && 'columns' in value && Array.isArray(value.columns)
      ? new Set<string>(value.columns.flatMap((column: unknown) =>
        column && typeof column === 'object' && 'data_type' in column && column.data_type === 'lark_md'
          && 'name' in column && typeof column.name === 'string' ? [column.name] : []))
      : undefined;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => {
      if (typeof child === 'string' && (markdownFields?.has(key)
        || ('tag' in value && (value.tag === 'markdown' || value.tag === 'lark_md') && key === 'content'))) {
        // Fixed-point like stripCardMarkdownImages: this fallback is the last
        // line before resending, and a single pass can leave a re-synced image
        // token (nested-link carrier) that rejects the retried card too.
        const content = omitAllCardImagesToFixedPoint(child);
        if (content !== child) changed = true;
        return [key, content];
      }
      return [key, visit(child, key === 'rows' ? tableFields : undefined)];
    }));
  };
  const result = visit(card);
  return changed ? JSON.stringify(result) : cardJson;
}

/** Normalize source bytes that must be settled before the card is rendered. */
export function prepareCardMarkdown(
  input: string,
  cwd = process.cwd(),
  localHomeLinkMode: LocalHomeLinkMode = 'filesystem',
): string {
  input = repairQuotedListFences(input);
  return normalizeLocalHomeLinks(input, homedir(), cwd, existsSync, localHomeLinkMode);
}

export interface ExtractedReplyCardHeading {
  /** Markdown body with the selected heading source line removed. */
  markdown: string;
  /** Plain visible text for `header.title`; absent when no eligible heading exists. */
  heading?: string;
}

function stripCodexCitationMarkers(input: string): string {
  // Feishu displays Codex's private citation markers as literal text.
  return input.replace(/\uE200cite(?:\uE202turn\d+[a-z]+\d+)+\uE201/g, '');
}

function inlineTokenPlainText(token: Token | undefined): string {
  if (!token) return '';
  if (!Array.isArray(token.children)) return token.content.trim();
  return token.children
    .map(child => {
      if (child.type === 'text' || child.type === 'code_inline') return child.content;
      if (child.type === 'softbreak' || child.type === 'hardbreak') return ' ';
      if (child.type === 'image') return child.content;
      return '';
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Consume the first heading that the ordinary body renderer would promote:
 * a top-level ATX H1/H2 outside code fences. The exact source line is removed
 * so the Card 2.0 header and body do not repeat it. No other markdown changes.
 */
export function extractFirstReplyCardHeading(input: string): ExtractedReplyCardHeading {
  if (!input) return { markdown: input };
  const parseInput = unescapeFenceLines(stripCodexCitationMarkers(input));
  const tokens = md.parse(parseInput, {});
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (
      token.level !== 0
      || token.type !== 'heading_open'
      || !/^h[12]$/.test(token.tag)
      || !/^#{1,2}$/.test(token.markup)
      || !token.map
    ) {
      continue;
    }
    const heading = inlineTokenPlainText(tokens[index + 1]);
    if (!heading) continue;
    const lines = input.split('\n');
    const [start, end] = token.map as [number, number];
    lines.splice(start, Math.max(1, end - start));
    return { markdown: lines.join('\n'), heading };
  }
  return { markdown: input };
}

/**
 * Split markdown into card v2 body elements:
 *   1. Pipe tables → native `table` widget (Feishu's markdown widget can't
 *      render them as a grid).
 *   2. H1/H2 → bounded standalone heading widgets; H3-H6 → bold (Feishu's
 *      markdown widget doesn't render ATX `#`).
 *   3. Code fences → re-emitted with the original backtick run, joined with
 *      blank lines on either side (Feishu's widget needs them to recognise the
 *      fence). Code nested in lists/quotes becomes a standalone element.
 *   4. Everything else → original source slice, glued by blank lines.
 *
 * Prose between promoted headings/tables/image rows is merged into one
 * `markdown` element to keep card element counts modest.
 */
export function buildCardBodyElements(
  input: string,
  cwd = process.cwd(),
  localHomeLinkMode: LocalHomeLinkMode = 'filesystem',
  imageMode = 'fit_horizontal',
  diagnostics?: CardRenderDiagnostic[],
  mermaidWidths?: ReadonlyMap<string, number>,
  larkBrand?: Brand,
): any[] {
  if (!input) return [];
  // JSON is data, including its quotes and URL delimiters. Feishu's Markdown
  // autolinker can absorb following JSON fields into a URL; plain text keeps
  // the complete serialized package intact in both display and API readback.
  if (/^\s*[\[{]/.test(input)) {
    try {
      JSON.parse(input);
      return [{ tag: 'div', text: { tag: 'plain_text', content: input } }];
    } catch { /* A JSON fragment inside prose continues through Markdown. */ }
  }
  input = stripCodexCitationMarkers(input);
  // Recover malformed quoted-list fences before any prose normalizer can
  // rewrite their future code contents. This also unescapes model-escaped
  // fences, so local-link normalization sees the repaired block structure.
  input = prepareCardMarkdown(input, cwd, localHomeLinkMode);
  // Only sanitize at the rendering boundary: sandbox relay preparation runs
  // before --images uploads resolve img:N placeholders to real image keys.
  input = normalizeCardImages(input);
  // Feishu's markdown component pairs `**` by CommonMark flanking rules, so a
  // label like `**说明：**正文` shows raw asterisks. Move the punctuation
  // across the delimiter; already-renderable markdown stays byte-identical.
  input = repairCardStrongPunctuation(input);
  // Protect HTTP(S) URLs with Markdown-special characters (both explicit
  // `[title](url)` destinations and bare URLs) so Feishu does not truncate
  // them or render underscores inside URLs as italics.
  const sidebarDomains = readGlobalConfigBestEffort().dashboard?.sidebarLinkDomains;
  input = protectCardMarkdownUrls(
    input,
    sidebarDomains?.length
      ? { domains: sidebarDomains, brand: normalizeBrand(larkBrand ?? process.env.BOTMUX_LARK_BRAND) }
      : undefined,
  );
  // Pre-pass: a line that is nothing but 2+ images renders as a side-by-side
  // image row (column_set) instead of stacked full-width images. Everything
  // else flows through the markdown element builder unchanged. Fence-aware so
  // image-looking lines inside ``` code blocks are left intact.
  const elements: any[] = [];
  const layoutBudget: CardLayoutBudget = { promotedHeadings: 0, charts: 0, diagnostics };
  for (const seg of splitImageRowSegments(input, imageMode, mermaidWidths)) {
    if (seg.type === 'imgrow') elements.push(imageRowElement(seg.keys));
    else if (seg.type === 'img' && seg.maxWidth) elements.push(mermaidImageColumn(seg.key, seg.maxWidth, elements.length));
    else if (seg.type === 'img') elements.push(singleImageLayout(seg.key, imageMode, seg.alt));
    else elements.push(...buildMarkdownElements(seg.content, layoutBudget));
  }
  limitCardTables(elements);
  return elements;
}

// Feishu rejects the entire card on the sixth table. Plain text also keeps
// chart data literal when a chart falls back to a table during byte fitting.
function limitCardTables(elements: any[]): void {
  let count = 0;
  for (const [index, element] of elements.entries()) {
    if (element.tag !== 'table') continue;
    count++;
    if (count <= MAX_CARD_TABLES) continue;
    const columns: { name: string; display_name: string }[] = element.columns;
    const lines = [columns.map(column => column.display_name).join(' | ')];
    for (const row of element.rows) {
      lines.push(columns.map(column => row[column.name]).join(' | '));
    }
    const fallback = { tag: 'div', text: { tag: 'plain_text', content: lines.join('\n') } };
    const group = chartGroups.get(element);
    if (group) chartGroups.set(fallback, group);
    elements[index] = fallback;
  }
}

interface BuildMarkdownElementsOptions {
  /**
   * This input is a blockquote lifted out of a list. Its own nested blocks
   * (tables, further quotes) are unsupported by Feishu while nested inside the
   * quote and must be split out as well. Top-level quotes are built without
   * this flag so their established rendering stays byte-identical.
   */
  liftedQuote?: boolean;
}

/** A complete fence normally owns its body. An unclosed numbered fence inside
 *  that body instead identifies the next malformed item: its opening line was
 *  swallowed before markdown-it could emit a token for it. */
function hasOpenNumberedListFence(content: string, closer: string): boolean {
  // An immediate sibling may already have a correctly indented body,
  // or its opener may have moved below the marker in an earlier pass.
  // Its matching close is either inside this token or at its end.
  const adjacent = /^\d{1,9}[.)](?:[ \t]+|\n)(`{3,}|~{3,})/.exec(content);
  if (adjacent && (closer.startsWith(adjacent[1]) || content.split('\n').some(
    row => row.startsWith(adjacent[1]) && /^(`+|~+)[ \t]*$/.test(row),
  ))) return true;
  const tokens = md.parse(content, {});
  for (let i = 0; i < tokens.length; i++) {
    const open = tokens[i];
    if (open.type !== 'fence' || !open.map || open.map[1] !== open.map[0] + 1) continue;
    const start = open.map[0];
    for (let j = i - 1; j >= 0; j--) {
      const parent = tokens[j];
      if (parent.nesting !== 1 || parent.map?.[0] !== start) break;
      if (parent.type === 'list_item_open' && /^\d/.test(parent.info)) return true;
    }
  }
  return false;
}

/** A quote can repeat its marker without repeating the list's indentation:
 *  "> 2. ```js", "> run()", "> ```". Markdown-it then sees two openers.
 *  Move the first fence below its number only when a bare matching delimiter
 *  follows in the same quote. Store the inserted newline within the
 *  original array slot, so sibling token positions remain valid. */
function separateQuotedListFences(lines: string[], tokens: Token[]): boolean {
  let changed = false;
  for (let i = 0; i < tokens.length; i++) {
    const open = tokens[i];
    if (open.type !== 'fence' || !open.map || open.map[1] !== open.map[0] + 1) continue;
    const line = lines[open.map[0]] ?? '';
    const marker = leadingListMarker(line, tokens, i);
    if (!marker?.includes('>') || !/\d/.test(marker)) continue;
    for (let j = i + 1; j < tokens.length; j++) {
      const next = tokens[j];
      if (next.type === 'blockquote_close' || next.type === 'blockquote_open' || next.type === 'list_item_open') break;
      if (next.type !== 'fence') continue;
      if (!next.map || next.info.trim() || !next.markup.startsWith(open.markup)) break;
      const [from, to] = next.map;
      const closer = lines[from];
      const prefix = closer.slice(0, closer.indexOf(next.markup));
      if (!/^[ \t>]*>[ \t]*$/.test(prefix)) break;
      const last = lines[to - 1].replace(/^[ \t>]+/, '').trimEnd();
      if (to > from + 1 && last.startsWith(next.markup) && /^(`+|~+)$/.test(last)
        && !hasOpenNumberedListFence(next.content, last)) break;
      const fenceAt = line.indexOf(open.markup);
      // Keep the source indentation (e.g. nested list columns) while escaping
      // a trailing `- - -`/`* * *` run that markdown-it would read as an hr.
      const sourcePrefix = escapeThematicBreakRun(line.slice(0, fenceAt).trimEnd());
      lines[open.map[0]] = `${sourcePrefix}\n${prefix}${line.slice(fenceAt)}`;
      changed = true;
      break;
    }
  }
  return changed;
}

/** Reparse after each batch of repairs. A repaired fence can expose the
 *  next malformed opener that was previously hidden inside a fence token. The
 *  original line count is a strict upper bound on the available openers. */
function repairQuotedListFences(input: string): string {
  input = unescapeFenceLines(input);
  if (!input.includes('>') || !/\d[.)][ \t]/.test(input)) return input;
  const maxRepairs = input.split('\n').length;
  for (let repair = 0; repair < maxRepairs; repair++) {
    const tokens = md.parse(input, {});
    const lines = input.split('\n');
    if (!separateQuotedListFences(lines, tokens)) break;
    input = lines.join('\n');
  }
  return input;
}

function buildMarkdownElements(
  input: string,
  layoutBudget: CardLayoutBudget,
  options: BuildMarkdownElementsOptions = {},
): any[] {
  if (!input) return [];
  input = unescapeFenceLines(input);
  const tokens = md.parse(input, {});
  const lines = input.split('\n');
  const elements: any[] = [];
  const buf: string[] = [];
  // Indexes of buf entries that are code blocks.
  const codeParts = new Set<number>();

  const flushBuf = () => {
    // Collapse extra blank lines in prose only: a code block keeps the blank
    // lines its author wrote (e.g. PEP 8's two between top-level functions).
    const text = buf
      .map((part, idx) => codeParts.has(idx)
        ? part
        : part.replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, ''))
      .filter(part => part !== '')
      .join('\n\n')
      .trim();
    if (text) elements.push({ tag: 'markdown', content: text });
    buf.length = 0;
    codeParts.clear();
  };

  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];

    if (t.level !== 0) { i++; continue; }

    if (t.type === 'table_open') {
      flushBuf();
      const j = findMatchingClose(tokens, i);
      const tableEl = buildTableFromTokens(tokens.slice(i, j + 1));
      if (tableEl) elements.push(tableEl);
      else if (t.map) buf.push(sliceLines(lines, t.map as [number, number]));
      i = j + 1;
      continue;
    }

    if (t.type === 'heading_open') {
      const inline = tokens[i + 1];
      const text = (inline?.content ?? '').replace(/^#{1,6}\s+/, '').trim();
      const level = Number.parseInt(t.tag.slice(1), 10);
      const promote = text
        && level <= 2
        && /^#{1,2}$/.test(t.markup)
        && layoutBudget.promotedHeadings < MAX_PROMOTED_CARD_HEADINGS;
      if (promote) {
        // Feishu's markdown widget does not render ATX markers. A standalone
        // Card JSON 2.0 20px heading restores hierarchy without making H1
        // model output dominate the card. The element id carries the original
        // ATX level because message reads strip `text_size` — without it the
        // heading would come back as bare glued text.
        flushBuf();
        layoutBudget.promotedHeadings++;
        elements.push({
          tag: 'markdown',
          element_id: replyCardHeadingElementId(
            level as 1 | 2,
            layoutBudget.promotedHeadings,
          ),
          text_size: 'heading-2',
          content: text,
        });
      } else if (text) {
        // H3-H6 and headings beyond the safety budget retain the established
        // compact fallback instead of increasing the component count further.
        buf.push(`**${text}**`);
      }
      i += 3; // heading_open, inline, heading_close
      continue;
    }

    if (t.type === 'fence' && VEGA_LITE_FENCE_LANGS.has((t.info || '').trim().split(/\s+/)[0]!.toLowerCase())) {
      // A chart fence becomes a native Card 2.0 chart, or a notice plus a
      // plain-text data table — never the raw spec (see vega-lite-chart.ts).
      flushBuf();
      elements.push(...buildVegaLiteElements(t.content, layoutBudget));
      i++;
      continue;
    }

    if (t.type === 'fence' || t.type === 'code_block') {
      const fence = t.markup || '```';
      const info = (t.info || '').trim();
      const content = t.content.replace(/\n+$/, '');
      codeParts.add(buf.length);
      buf.push(`${fence}${info}\n${content}\n${fence}`);
      i++;
      continue;
    }

    if (t.type === 'hr') {
      buf.push('---');
      i++;
      continue;
    }

    if (t.type === 'html_block') {
      if (t.map) buf.push(sliceLines(lines, t.map as [number, number]));
      i++;
      continue;
    }

    // Lark can omit fences, tables and blockquotes nested inside lists (and
    // fences nested inside quotes). Lift those unsupported blocks into
    // standalone elements; keep the surrounding source (and numbering) in
    // order instead of handing the unsupported container to its renderer.
    if (t.type.endsWith('_open') && t.map) {
      const isListContainer = t.type === 'bullet_list_open' || t.type === 'ordered_list_open';
      // A quote lifted out of a list is re-parsed below; tables/fences nested
      // inside it share the unsupported-container fate. Nested quotes are only
      // lifted from actual lists: re-entering a quote would keep its outer `>`
      // marker and recurse on the same nested quote forever. Top-level quotes
      // keep their original handling unless they were themselves lifted.
      const liftNestedBlocks = isListContainer || options.liftedQuote === true;
      const liftNestedQuotes = isListContainer;
      const end = findMatchingClose(tokens, i);
      const containerStart = t.map[0];
      let startLine = containerStart;
      // Only fragments truncated by an extraction need indent normalization:
      // the untouched list prefix starts at column 0 (or <=3 spaces) and must
      // keep its exact source layout.
      const pushSourceSlice = (from: number, to: number) => {
        let piece = sliceLines(lines, [from, to]);
        if (!piece) return;
        const normalized = liftNestedBlocks && from > containerStart
          ? dedentMarkdownFragment(piece)
          : piece;
        const cleaned = options.liftedQuote === true
          ? trimQuoteBoundaryLines(normalized)
          : normalized;
        if (cleaned.trim()) buf.push(cleaned);
      };
      for (let nested = i + 1; nested < end; nested++) {
        const code = tokens[nested];
        // A continuation paragraph has lost its opening list item/quote in
        // the previous element. Use the parsed text so its old indentation
        // cannot turn prose into an accidental indented code block. Inside a
        // quote lifted out of a list the source already starts at column 0
        // with `>` markers, so keep the source to preserve quote styling.
        if (startLine > t.map[0] && code.type === 'paragraph_open' && code.map
          && tokens[nested - 1].nesting !== 1) {
          if (options.liftedQuote === true && !isListContainer) {
            pushSourceSlice(startLine, code.map[1]);
          } else {
            pushSourceSlice(startLine, code.map[0]);
            buf.push(tokens[nested + 1].content);
          }
          startLine = code.map[1];
          continue;
        }
        if (liftNestedQuotes && code.type === 'blockquote_open' && code.map) {
          const quoteEnd = findMatchingClose(tokens, nested);
          pushSourceSlice(startLine, code.map[0]);
          const quoteFirstLine = lines[code.map[0]] ?? '';
          const listMarker = leadingListMarker(quoteFirstLine, tokens, nested);
          if (listMarker) buf.push(listMarker);
          flushBuf();
          // Strip the list-item indent so the quote starts at column 0; the
          // recursive build also lifts fences/tables nested in the quote.
          const quoteSource = stripListMarkerBeforeQuote(
            dedentMarkdownFragment(
              sliceLines(lines, [code.map[0], code.map[1]]),
            ),
          );
          if (quoteSource.trim()) {
            elements.push(...buildMarkdownElements(quoteSource, layoutBudget, { liftedQuote: true }));
          }
          startLine = code.map[1];
          nested = quoteEnd;
          continue;
        }
        if (liftNestedBlocks && code.type === 'table_open' && code.map) {
          const tableEnd = findMatchingClose(tokens, nested);
          const tableElement = buildTableFromTokens(tokens.slice(nested, tableEnd + 1));
          pushSourceSlice(startLine, code.map[0]);
          if (tableElement) {
            const tableFirstLine = lines[code.map[0]] ?? '';
            const listMarker = leadingListMarker(tableFirstLine, tokens, nested);
            if (listMarker) buf.push(listMarker);
            flushBuf();
            elements.push(tableElement);
          } else {
            // Never drop table content when the token stream cannot yield a
            // native widget: flush surrounding prose first, then emit the
            // dedented source (including its list marker) as prose.
            flushBuf();
            const fallback = dedentMarkdownFragment(
              sliceLines(lines, [code.map[0], code.map[1]]),
            );
            if (fallback.trim()) elements.push({ tag: 'markdown', content: fallback.trim() });
          }
          startLine = code.map[1];
          nested = tableEnd;
          continue;
        }
        if ((code.type !== 'fence' && code.type !== 'code_block') || !code.map) continue;
        pushSourceSlice(startLine, code.map[0]);
        // Preserve the full prefix when it contains a step number. Pure bullet
        // lists already lift code-only items without a separate empty bullet.
        const listMarker = leadingListMarker(lines[code.map[0]] ?? '', tokens, nested);
        if (listMarker && /\d/.test(listMarker)) buf.push(listMarker);
        flushBuf();
        const info = (code.info || '').trim();
        if (code.type === 'fence' && VEGA_LITE_FENCE_LANGS.has(info.split(/\s+/)[0]!.toLowerCase())) {
          elements.push(...buildVegaLiteElements(code.content, layoutBudget));
        } else {
          const fence = code.markup || '`'.repeat(Math.max(3,
            ...(code.content.match(/`+/g) ?? []).map(run => run.length + 1)));
          // Do not run code through flushBuf: its prose whitespace cleanup
          // would collapse intentional blank lines inside the code block.
          elements.push({ tag: 'markdown', content: `${fence}${info}\n${code.content}${fence}` });
        }
        startLine = code.map[1];
      }
      pushSourceSlice(startLine, t.map[1]);
      i = end + 1;
      continue;
    }

    i++;
  }

  flushBuf();
  return elements;
}

function buildVegaLiteElements(source: string, layoutBudget: CardLayoutBudget): any[] {
  let result = convertVegaLiteFence(source);
  if (result.ok) {
    const rows = (result.element.chart_spec as { data: { values: Record<string, string | number | boolean | null>[] } }).data.values;
    const fallback = { ok: false as const, reason: 'card_budget_exceeded', ...(result.title ? { title: result.title } : {}), rows };
    if (layoutBudget.charts < MAX_CARD_CHARTS) {
      layoutBudget.charts++;
      return tagChartGroup([result.element], { stage: 0, degraded: fallback, diagnostics: layoutBudget.diagnostics });
    }
    // Over the per-card chart count: keep the data as a table.
    result = { ...fallback, reason: 'too_many_charts' };
  }
  layoutBudget.diagnostics?.push({
    kind: 'chart_degraded',
    reason: result.reason,
    ...(result.title ? { title: result.title } : {}),
  });
  const group: ChartGroup = { stage: 1, degraded: result };
  return tagChartGroup(degradedVegaLiteElements(result), group);
}

/** Placeholder `receive_id` for sizing when the target chat is not known;
 * real chat ids have the same length. */
const SIZING_CHAT_ID = `oc_${'0'.repeat(32)}`;

export interface CardBudgetResult {
  /** Request body bytes after fitting, measured like the Feishu API call. */
  bytes: number;
  /** False when the card is still over budget after every chart group has
   * been stepped down (i.e. the excess is not chart content). */
  fits: boolean;
}

/**
 * Step chart groups down (chart → 50-row table → 10-row table → notice) until
 * the card's request body fits Feishu's 30KB card limit. Measures the real
 * request (`turnReplyCardRequestBytes`: callback markers, envelope and the
 * second JSON serialization of `content`), not the bare card JSON. Only
 * elements produced for ```vega-lite fences are touched; the card is edited in
 * place. `reserveBytes` leaves room for chrome added after this call.
 */
export function fitChartsToCardBudget(
  card: { body?: { elements?: any[] } },
  opts: { chatId?: string; reserveBytes?: number; diagnostics?: CardRenderDiagnostic[] } = {},
): CardBudgetResult {
  const elements = card.body?.elements;
  const limit = TURN_REPLY_CARD_MAX_BYTES - (opts.reserveBytes ?? 0);
  const measure = () => turnReplyCardRequestBytes(JSON.stringify(card), opts.chatId ?? SIZING_CHAT_ID);
  let bytes = measure();
  if (!elements || bytes <= limit) return { bytes, fits: bytes <= limit };
  for (;;) {
    // Collect contiguous runs belonging to one group that can still shrink.
    const runs: Array<{ group: ChartGroup; start: number; end: number; size: number }> = [];
    for (let index = 0; index < elements.length; index++) {
      const group = chartGroups.get(elements[index]);
      if (!group || group.stage >= 3) continue;
      let end = index;
      while (end + 1 < elements.length && chartGroups.get(elements[end + 1]) === group) end++;
      runs.push({ group, start: index, end, size: Buffer.byteLength(JSON.stringify(elements.slice(index, end + 1)), 'utf8') });
      index = end;
    }
    if (runs.length === 0) return { bytes, fits: false };
    const largest = runs.reduce((best, run) => (run.size > best.size ? run : best));
    const { group } = largest;
    if (group.stage === 0) {
      const sink = opts.diagnostics ?? group.diagnostics;
      sink?.push({
        kind: 'chart_degraded',
        reason: 'card_budget_exceeded',
        ...(group.degraded.title ? { title: group.degraded.title } : {}),
      });
      group.degraded = { ...group.degraded, reason: 'card_budget_exceeded' };
    }
    group.stage = (group.stage + 1) as ChartGroup['stage'];
    const replacement = tagChartGroup(degradedVegaLiteElements(group.degraded, STAGE_ROWS[group.stage]), group);
    elements.splice(largest.start, largest.end - largest.start + 1, ...replacement);
    limitCardTables(elements);
    bytes = measure();
    if (bytes <= limit) return { bytes, fits: true };
  }
}

/** Budget pass for cards built inside this module and delivered by the
 * daemon. Reserves room for late chrome (on-call button) and makes chart
 * degradation or an unfixable overflow observable in the daemon log. */
function fitBuiltCard(card: { body?: { elements?: any[] } }, label: string): boolean {
  const diagnostics: CardRenderDiagnostic[] = [];
  const result = fitChartsToCardBudget(card, { reserveBytes: CARD_LATE_CHROME_RESERVE_BYTES, diagnostics });
  if (!result.fits) {
    logger.warn(`[card] ${label}: request body ~${result.bytes}B still exceeds Feishu's 30KB card limit after chart degradation`);
  }
  if (diagnostics.length > 0) {
    logger.warn(`[card] ${label}: degraded charts: ${diagnostics.map(item => item.reason).join(', ')}`);
  }
  return result.fits;
}

// Existing multi-image rows retain their legacy payload for compatibility.
function singleImgElement(imgKey: string): any {
  return { tag: 'img', img_key: imgKey, alt: { tag: 'plain_text', content: '' }, mode: 'fit_horizontal', preview: true };
}

// Card v2 rejects the legacy img.custom_width + scale_type combination.
// Constrain the column, keeping the same previewable Markdown image as width 0.
function mermaidImageColumn(key: string, width: number, index: number) {
  return {
    tag: 'column_set', element_id: `bm_mermaid_${index}`, flex_mode: 'none', horizontal_align: 'center',
    columns: [{ tag: 'column', width: `${width}px`, elements: [{ tag: 'markdown', content: `![](${key})` }] }],
  };
}

/** Only unwrap our diagram columns. Preserve unrelated images, controls and card order. */
export function fullWidthMermaidCard(content: string): string {
  if (!content.includes('bm_mermaid_') && !content.includes('custom_width')) return content;
  let card;
  try { card = JSON.parse(content); } catch { return content; }
  const elements = card?.body?.elements;
  if (!Array.isArray(elements)) return content;
  let changed = false;
  for (const [i, el] of elements.entries()) {
    if (el?.tag === 'column_set' && /^bm_mermaid_\d+$/.test(el.element_id)
      && el.columns?.length === 1 && el.columns[0]?.elements?.length === 1) {
      const image = el.columns[0].elements[0];
      const key = image?.tag === 'markdown' && /^!\[\]\(([^)]+)\)$/.exec(image.content)?.[1];
      if (!key || !FEISHU_IMG_KEY.test(key)) continue;
      elements[i] = image;
    } else if (el?.tag === 'img' && el.alt?.content === 'Mermaid' && el.custom_width
      && el.scale_type === 'fit_horizontal' && FEISHU_IMG_KEY.test(el.img_key)) {
      // Pending cards written by the previous build can still reach the sender.
      elements[i] = { tag: 'markdown', content: `![](${el.img_key})` };
    } else continue;
    changed = true;
  }
  return changed ? JSON.stringify(card) : content;
}

/** Botmux width presets, not Feishu's square/cropping `size` presets. */
function singleImageLayout(imgKey: string, mode: string, alt: string): any {
  const img = {
    tag: 'img', img_key: imgKey, alt: { tag: 'plain_text', content: alt },
    scale_type: 'fit_horizontal', preview: true,
  };
  const columnCounts: Record<string, number> = { medium: 2, small: 3, tiny: 4 };
  const count = columnCounts[mode];
  if (!count) return img;
  // Feishu normalizes unequal weights to 1. Use N equal columns instead:
  // one image and N-1 empty columns. `none` preserves the fraction on narrow
  // screens; fit_horizontal keeps the entire image without a fixed height.
  return {
    tag: 'column_set', flex_mode: 'none', horizontal_spacing: '0px',
    columns: Array.from({ length: count }, (_, index) => ({
      tag: 'column', width: 'weighted', weight: 1,
      elements: index === 0 ? [img] : [],
    })),
  };
}

/**
 * One row of N images side by side, each scaled to fit its column (aspect ratio
 * preserved — wide menu cards keep their full content, just smaller). A
 * `column_set` with equal weighted columns is used instead of the native
 * `img_combination` widget because the latter crops images to fill square-ish
 * cells, which would lop the sides off landscape images.
 */
function imageRowElement(imgKeys: string[]): any {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: 'small',
    columns: imgKeys.map(k => ({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      vertical_align: 'center',
      elements: [singleImgElement(k)],
    })),
  };
}

/** A markdown image token: `![alt](src)`, capturing the src (img_key). */
const IMG_TOKEN_SRC = /!\[[^\]]*\]\(([^)\s]+)\)/g;
/**
 * A whole line that is nothing but 2+ image tokens (the "image row" form).
 * At most 3 leading spaces: a 4+-space indent is a CommonMark indented code
 * block, whose contents `markdown-it` protects — the pre-pass must not yank an
 * indented `![](k1) ![](k2)` line out of one and promote it to a native row.
 */
const IMG_ROW_LINE = /^ {0,3}(?:!\[[^\]]*\]\([^)\s]+\)\s*){2,}$/;
/**
 * Feishu-uploaded image keys look like `img_v2_<id>` / `img_v3_<id>` (the
 * `<id>` is alphanumerics, `-` and `_`). Only a line whose every src is a full
 * such key is promoted to a native `img` row — a model reply may emit a
 * `![](https://…) ![](…)` URL line (or other non-key src like `img_v2foo.png`),
 * and a native `img` element with a non-key as its "img_key" makes Feishu reject
 * the whole card. Non-key images are downgraded before this layout pass.
 */
type BodySegment = { type: 'text'; content: string } | { type: 'imgrow'; keys: string[] } | { type: 'img'; key: string; alt: string; maxWidth?: number };

/**
 * Split a markdown body into segments, pulling out lines that consist solely of
 * 2+ image tokens as `imgrow` segments (→ side-by-side row). Fence-aware: lines
 * inside ``` / ~~~ code blocks are never treated as image rows.
 *
 * A line can also be image-looking while being *code*: an inline code span
 * (`` ` `` … `` ` ``) may run across lines, and markdown-it then reads the
 * `![](…)` text in between as literal characters, not attachment tokens. The
 * pre-pass is line-based, so it has no such notion on its own; promote a line
 * only when the parser agrees those `![` occurrences are real image tokens.
 * Otherwise the row would carry a key-shaped-but-unusable src as a native
 * `img_key`, Feishu rejects the whole card (230099/200570), and the card falls
 * back to dropping every image — including its valid ones.
 */
function splitImageRowSegments(
  input: string, imageMode = 'fit_horizontal', mermaidWidths?: ReadonlyMap<string, number>,
): BodySegment[] {
  const segs: BodySegment[] = [];
  let buf: string[] = [];
  const flush = () => { if (buf.length) { segs.push({ type: 'text', content: buf.join('\n') }); buf = []; } };
  // Track the open fence's char AND run length so a 4-backtick outer block
  // isn't closed by an inner 3-backtick fence. Per CommonMark a closing fence
  // is the same char, length ≥ the opening run, and nothing but whitespace
  // after the run (no info string).
  let fenceChar = '';
  let fenceLen = 0;
  // Positions of the `![` occurrences markdown-it actually parses as images.
  // Parsed lazily: only a line that already looks like image-only needs it, so
  // ordinary prose pays nothing.
  let realImagePositions: Set<number> | null = null;
  const allImagesAreRealTokens = (line: string, lineOffset: number): boolean => {
    const positions = (realImagePositions ??= new Set(cardMarkdownImageReferences(input).map(r => r.position)));
    return Array.from(line.matchAll(IMG_TOKEN_SRC))
      .every(m => positions.has(lineOffset + (m.index ?? 0)));
  };
  let lineOffset = 0;
  for (const line of input.split('\n')) {
    const lineStart = lineOffset;
    lineOffset += line.length + 1;                  // + the '\n' we split on
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const run = fence[1];
      const ch = run[0];
      if (!fenceChar) {
        fenceChar = ch;                           // opening fence
        fenceLen = run.length;
      } else if (ch === fenceChar && run.length >= fenceLen && fence[2].trim() === '') {
        fenceChar = '';                           // valid closing fence
        fenceLen = 0;
      }
      buf.push(line);
      continue;
    }
    // A first diagram may follow an automatically inserted recipient mention.
    // Match only images produced by this delivery, never arbitrary Markdown alt text.
    if (!fenceChar && mermaidWidths?.size) {
      const diagram = line.match(/^ {0,3}((?:<at id=[^<>\s]+><\/at>[ \t]*)*)!\[Mermaid\]\(([^)\s]+)\)\s*$/);
      const maxWidth = diagram && mermaidWidths.get(diagram[2]);
      if (diagram && maxWidth && FEISHU_IMG_KEY.test(diagram[2]) && allImagesAreRealTokens(line, lineStart)) {
        if (diagram[1]) buf.push(diagram[1].trimEnd());
        flush();
        segs.push({ type: 'img', key: diagram[2], alt: 'Mermaid', maxWidth });
        continue;
      }
    }
    // Only promote standalone images for an explicit size override. Keep the
    // legacy Markdown output, inline prose, code blocks, and image grids intact.
    if (!fenceChar && imageMode !== 'fit_horizontal') {
      const single = line.match(/^ {0,3}!\[([^\]]*)\]\(([^)\s]+)\)\s*$/);
      if (single && FEISHU_IMG_KEY.test(single[2]) && allImagesAreRealTokens(line, lineStart)) {
        flush();
        segs.push({ type: 'img', key: single[2], alt: single[1] });
        continue;
      }
    }
    if (!fenceChar && IMG_ROW_LINE.test(line)) {
      const keys = Array.from(line.matchAll(IMG_TOKEN_SRC), m => m[1]);
      if (keys.every(k => FEISHU_IMG_KEY.test(k)) && allImagesAreRealTokens(line, lineStart)) {
        flush();
        segs.push({ type: 'imgrow', keys });
        continue;
      }
    }
    buf.push(line);
  }
  flush();
  return segs;
}

/**
 * Build card body elements from a `botmux send` body whose images were uploaded
 * via `--images` and referenced by `![alt](img:N)` placeholders (`N` is the
 * 0-based --images index):
 *
 *   - `![](img:3)`    — single index → full-width inline image.
 *   - `![](img:0,1)`  — 2+ comma-separated indices → one row of images side by
 *                       side. Row width = group size: `img:0,1` two per row,
 *                       `img:0,1,2` three per row. Each placeholder is one row.
 *   - any image not named by a placeholder is appended full-width at the end.
 *
 * Placeholders are resolved to plain `![](img_key)` markdown (grouped ones onto
 * a single line) and handed to {@link buildCardBodyElements}, whose image-row
 * pre-pass turns multi-image lines into the actual `column_set` rows. This keeps
 * one rendering path: a caller that embeds `![](img_key)` directly and puts two
 * on a line (e.g. the menu poster) gets the same grid without using `--images`.
 * `imageMode` overrides standalone single images only; inline Markdown images
 * and side-by-side rows retain their existing layout.
 */
export function buildImageCardElements(
  md: string,
  imageKeys: string[],
  cwd = process.cwd(),
  localHomeLinkMode: LocalHomeLinkMode = 'filesystem',
  imageMode?: string,
  diagnostics?: CardRenderDiagnostic[],
  mermaidWidths?: ReadonlyMap<string, number>,
  larkBrand?: Brand,
): any[] {
  if (imageKeys.length === 0) return md ? buildCardBodyElements(md, cwd, localHomeLinkMode, imageMode, diagnostics, mermaidWidths, larkBrand) : [];

  const used = new Set<number>();
  const keyAt = (idx: number): string | null =>
    Number.isInteger(idx) && idx >= 0 && idx < imageKeys.length ? imageKeys[idx] : null;

  // Grouped placeholder `![](img:0,1[,2…])` → space-joined image tokens on one
  // line so the row pre-pass picks them up.
  let resolved = md.replace(/!\[[^\]]*\]\(img:(\d+(?:\s*,\s*\d+)+)\)/g, (full, list: string) => {
    const keys: string[] = [];
    for (const part of list.split(',')) {
      const idx = Number(part.trim());
      const key = keyAt(idx);
      if (key) { used.add(idx); keys.push(key); }
    }
    if (keys.length === 0) return full;            // all out of range → literal
    return keys.map(k => `![](${k})`).join(' ');
  });
  // Single-index placeholder `![alt](img:N)` → inline image (legacy).
  resolved = resolved.replace(/!\[([^\]]*)\]\(img:(\d+)\)/g, (full, alt: string, idxStr: string) => {
    const key = keyAt(Number(idxStr));
    if (!key) return full;
    used.add(Number(idxStr));
    return `![${alt}](${key})`;
  });

  // Trailing: images never referenced by any placeholder → single full-width,
  // each on its own line (stacked, legacy behaviour).
  const trailing = imageKeys.map((k, i) => (used.has(i) ? '' : `![](${k})`)).filter(Boolean).join('\n\n');
  if (trailing) resolved = resolved ? `${resolved}\n\n${trailing}` : trailing;

  return buildCardBodyElements(resolved, cwd, localHomeLinkMode, imageMode, diagnostics, mermaidWidths, larkBrand);
}

/**
 * Build a complete Feishu interactive card (schema 2.0) from a markdown
 * body, with the same footer chrome `botmux send` uses: HR + small grey
 * brand segment + optional `发送给：@<owner>` mention.
 *
 * `recipientOpenId` (when given) renders as `<at id=…></at>` in the
 * footer — typically the session owner. Pass `undefined` to omit the
 * addressing line (e.g. top-level broadcasts have no specific recipient).
 *
 * `brand` is the sending bot's configured `brandLabel` (see
 * {@link brandFooterSegment}): unset → default botmux link, `''` → brand
 * suppressed, else custom.
 * 报告卡和监听预检共用此构建器，所有页脚段都为空时省略分隔线。
 */
export function buildMarkdownCard(
  md: string,
  recipientOpenId?: string,
  brand?: string,
  locale?: Locale,
  workingDir?: string,
  localHomeLinkMode: LocalHomeLinkMode = 'filesystem',
  usage?: CardUsageSnapshot,
  presentation?: ReplyCardPresentation,
  larkBrand?: Brand,
): string {
  const elements = md ? buildCardBodyElements(md, workingDir, localHomeLinkMode, undefined, undefined, undefined, larkBrand) : [];
  const footerElements = buildReplyCardFooterElements({
    brand,
    recipientOpenIds: recipientOpenId ? [recipientOpenId] : [],
    usage,
    locale,
    presentation,
  });
  elements.push(...footerElements);
  const card = createReplyCard(elements);
  fitBuiltCard(card, 'markdown_card');
  return JSON.stringify(card);
}

/** Build the canonical final-answer card. Streaming/progress/session cards
 * must keep using their existing builders and never call this helper. */
export function buildCanonicalFinalReplyCard(opts: {
  mermaidWidths?: ReadonlyMap<string, number>;
  markdown: string;
  /** Uploaded images use the same placement/append rules as `send --images`. */
  imageKeys?: string[];
  feedback?: { policy: FeedbackPolicy };
  completionProposal?: CompletionProposalRecord;
  recipientOpenId?: string;
  brand?: string;
  locale?: Locale;
  workingDir?: string;
  localHomeLinkMode?: LocalHomeLinkMode;
  usage?: CardUsageSnapshot;
  executionDurationMs?: number;
  waitingDurationMs?: number;
  presentation?: ReplyCardPresentation;
  effortMenu?: ReplyEffortMenu;
  /** Sending bot platform for sidebar AppLink hosts; distinct from footer `brand`. */
  larkBrand?: Brand;
  /** Per-bot opt-in reply-card action menu binding. */
  cardActions?: ReplyCardActionBinding;
}): string {
  const elements = opts.imageKeys?.length
    ? buildImageCardElements(opts.markdown, opts.imageKeys, opts.workingDir, opts.localHomeLinkMode ?? 'filesystem', undefined, undefined, opts.mermaidWidths, opts.larkBrand)
    : opts.markdown
      ? buildCardBodyElements(opts.markdown, opts.workingDir, opts.localHomeLinkMode ?? 'filesystem', undefined, undefined, opts.mermaidWidths, opts.larkBrand)
      : [];
  const footerElements = buildReplyCardFooterElements({
    brand: opts.brand,
    recipientOpenIds: opts.recipientOpenId ? [opts.recipientOpenId] : [],
    usage: opts.usage,
    presentation: opts.presentation,
    executionDurationMs: opts.executionDurationMs,
    waitingDurationMs: opts.waitingDurationMs,
    locale: opts.locale,
    effortMenu: opts.effortMenu,
    ...(opts.cardActions
      ? { actionMenu: buildReplyCardActionOverflow(opts.cardActions, opts.locale) }
      : {}),
  });
  elements.push(...footerElements);
  const card = createReplyCard(elements);
  composeFinalCardSections(card, {
    ...(opts.completionProposal
      ? { completionProposal: buildCompletionProposalElement(opts.completionProposal) }
      : {}),
    ...(opts.feedback
      ? { feedback: buildFeedbackElement(opts.feedback.policy), feedbackPlacement: opts.feedback.policy.buttonPlacement }
      : {}),
  });
  fitBuiltCard(card, 'final_reply');
  return JSON.stringify(card);
}

export function buildBtwReplyCard(opts: {
  presentation?: ReplyCardPresentation;
  question: string;
  answer: string;
  recipientOpenId?: string;
  brand?: string;
  locale?: Locale;
  workingDir?: string;
  localHomeLinkMode?: LocalHomeLinkMode;
  larkBrand?: Brand;
}): string {
  const question = opts.question.trim() || t('common.empty_paren', undefined, opts.locale);
  const firstLine = question.split(/\r\n?|\n/, 1)[0];
  const preview = Array.from(firstLine).slice(0, 22).join('').trimEnd();
  const expandable = preview !== question;
  const title = {
    tag: 'plain_text',
    content: `${t('card.btw_answer', undefined, opts.locale)} · ${preview}${expandable ? '…' : ''}`,
  };
  const titleRow = {
    tag: 'column_set',
    background_style: 'turquoise-50',
    columns: [{
      tag: 'column',
      width: 'weighted',
      weight: 1,
      padding: '4px 10px',
      elements: [{
        tag: 'div',
        text: { ...title, lines: 1 },
      }],
    }],
  };
  const questionPanel = {
    tag: 'collapsible_panel',
    expanded: false,
    padding: '0px 0px 8px 0px',
    header: {
      title,
      background_color: 'turquoise-50',
      padding: '4px 10px',
      width: 'fill',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'turquoise-700', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    elements: [{
      tag: 'div',
      margin: '8px 10px 0px 10px',
      text: { tag: 'plain_text', content: question },
    }],
  };
  const elements = [
    expandable ? questionPanel : titleRow,
    ...buildCardBodyElements(opts.answer, opts.workingDir, opts.localHomeLinkMode ?? 'filesystem', undefined, undefined, undefined, opts.larkBrand),
  ];
  elements.push(...buildReplyCardFooterElements({
    presentation: opts.presentation,
    brand: opts.brand,
    recipientOpenIds: opts.recipientOpenId ? [opts.recipientOpenId] : [],
    locale: opts.locale,
  }));

  const card = createReplyCard(elements);
  card.config.width_mode = 'default';
  card.body.padding = '14px 16px';
  card.body.vertical_spacing = '8px';
  if (!fitBuiltCard(card, 'btw_reply') && expandable) {
    // If the question would exceed the card budget, it is still available
    // in the original message that this card replies to.
    card.body.elements[0] = titleRow;
  }
  return JSON.stringify(card);
}

/** Prefix every line with `> ` so Feishu's markdown widget renders it as a
 *  blockquote even when the body contains blank lines. Empty lines become a
 *  bare `>` to keep the quote block contiguous. */
function quoteLines(text: string): string {
  return text
    .split('\n')
    .map(line => (line.length === 0 ? '>' : `> ${line}`))
    .join('\n');
}

/**
 * Build a contextual reply card: a title strip, an optional quoted user
 * prompt, and the assistant body rendered through the same markdown-it
 * pipeline as `buildMarkdownCard`. Used by:
 *   • `/adopt` 前最后一轮 preamble — surfaces the last turn of the
 *     adopted CLI session.
 *   • Local-terminal turns synced back to Lark — when the user types
 *     directly into the adopted pane, both sides of the exchange are
 *     posted so the thread sees a complete conversation.
 *
 * Empty `userText` is rendered as a `(空)` placeholder inside the quote so
 * the visual layout stays consistent; pass `undefined` to omit the user
 * section entirely (headless variant).
 */
export function buildContextualReplyCard(opts: {
  mermaidWidths?: ReadonlyMap<string, number>;
  title: string;
  userText?: string;
  assistantText: string;
  assistantLabel: string;
  recipientOpenId?: string;
  brand?: string;
  locale?: Locale;
  workingDir?: string;
  localHomeLinkMode?: LocalHomeLinkMode;
  usage?: CardUsageSnapshot;
  executionDurationMs?: number;
  waitingDurationMs?: number;
  presentation?: ReplyCardPresentation;
  feedback?: { policy: FeedbackPolicy };
  larkBrand?: Brand;
  /** Per-bot opt-in reply-card action menu binding. */
  cardActions?: ReplyCardActionBinding;
}): string {
  const {
    title,
    userText,
    assistantText,
    assistantLabel,
    recipientOpenId,
    brand,
    locale,
    workingDir,
    localHomeLinkMode = 'filesystem',
    usage,
  } = opts;
  const elements: any[] = [];

  elements.push({
    tag: 'markdown',
    text_size: 'heading-2',
    content: title,
  });

  if (userText !== undefined) {
    const u = userText.trim();
    elements.push({
      tag: 'markdown',
      content: normalizeCardImages(`**👤 ${t('card.you', undefined, locale)}**\n\n${quoteLines(u || t('common.empty_paren', undefined, locale))}`),
    });
  }

  elements.push({ tag: 'hr' });
  elements.push({
    tag: 'markdown',
    content: `**🤖 ${assistantLabel}**`,
  });

  const bodyElements = assistantText.trim()
    ? buildCardBodyElements(assistantText, workingDir, localHomeLinkMode, undefined, undefined, opts.mermaidWidths, opts.larkBrand)
    : [{ tag: 'markdown', content: `*${t('common.empty_paren', undefined, locale)}*` }];
  for (const el of bodyElements) elements.push(el);

  const footerElements = buildReplyCardFooterElements({
    brand,
    recipientOpenIds: recipientOpenId ? [recipientOpenId] : [],
    usage,
    locale,
    executionDurationMs: opts.executionDurationMs,
    waitingDurationMs: opts.waitingDurationMs,
    presentation: opts.presentation,
    ...(opts.cardActions
      ? { actionMenu: buildReplyCardActionOverflow(opts.cardActions, locale) }
      : {}),
  });
  elements.push(...footerElements);

  const card = createReplyCard(elements);
  if (opts.feedback) {
    composeFinalCardSections(card, {
      feedback: buildFeedbackElement(opts.feedback.policy),
      feedbackPlacement: opts.feedback.policy.buttonPlacement,
    });
  }
  fitBuiltCard(card, 'contextual_reply');
  return JSON.stringify(card);
}
