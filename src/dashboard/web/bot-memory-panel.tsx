import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { isCurrentBotCliFailure } from '../../services/oncall-improvement/cli-diagnostics.js';
import type { BotDefaultsRow } from './bot-defaults.js';
import type { PatchBot } from './bot-defaults-page.js';
import { providerBotKey } from './providers/registry.js';
import { WIKI_L1_HARD_MAX_BYTES, WIKI_L1_HARD_MAX_LINES } from '../../core/wiki/types.js';
import { setLeaveGuard } from './leave-guard.js';
import { useT } from './react-hooks.js';
import { ui } from './ui.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { DashboardRequestError, requestJson } from './dashboard-api.js';
import { ModalDialog } from './modal-dialog.js';
import { confirm } from './confirm-modal.js';
import { toast } from './toast.js';
import { previewMarkdownHtml } from './preview-markdown.js';
import {
  memoryErrorKey,
  type BotMemoryApprovalMode,
  type BotMemoryAutoCompileConfig,
  type BotMemoryCategory,
  type BotMemoryOverview,
  type BotMemoryPageDetail,
  type BotMemoryEntrySummary,
  type BotMemoryHistoryResult,
  type BotMemoryProposal,
  type BotMemoryScheduleMode,
  type CompileBotMemoryResponse,
  type BotMemoryCompilerStatus,
  type LintBotMemoryResult,
  type ResolveBotMemoryProposalResponse,
  type UpdateBotMemorySettingsRequest,
  type EnableBotMemoryRequest,
  type AddBotMemoryNoteRequest,
  type SaveBotMemoryPageRequest,
} from './bot-memory-types.js';

type Props = {
  bot: BotDefaultsRow;
  active: boolean;
  patchBot: PatchBot;
  refreshBot?(): void;
  dirtyRef?: { current: boolean };
  /** 高级页折叠条展示真实生效状态（含继承全局记忆），不是只看本 Bot 是否有目录覆盖。 */
  onEnabledChange?(enabled: boolean): void;
};
type ConfigResult = BotMemoryOverview & Pick<BotDefaultsRow, 'compiledWiki'>;
type Draft = { title: string; body: string; category: BotMemoryCategory };
type ObservedRun = Pick<BotMemoryCompilerStatus, 'runId' | 'runSeq'>;
const categories: BotMemoryCategory[] = ['topic', 'preference', 'decision', 'entity', 'pattern'];
const groups = ['inbox', 'preference', 'topic', 'decision', 'entity', 'pattern'] as const;
const group = (e: BotMemoryEntrySummary) => (e.kind === 'page' ? (e.category ?? 'topic') : e.kind);
const blank: Draft = { title: '', body: '', category: 'topic' };
const valid = (d: Draft) => !!d.title.trim() && !!d.body.trim();
const idleCompiler: BotMemoryCompilerStatus = {
  mode: 'bot-cli',
  available: true,
  status: 'idle',
  runSeq: 0,
  startedAt: null,
  lastError: null,
  lastErrorAt: null,
  lastResult: null,
};
function isCompilerRunning(status?: BotMemoryCompilerStatus) {
  return status?.running ?? (status?.status === undefined ? undefined : status.status === 'running');
}
function hasSettled(status: BotMemoryCompilerStatus | undefined, run: ObservedRun): status is BotMemoryCompilerStatus {
  return !!status && isCompilerRunning(status) === false && (
    (!!run.runId && status.runId === run.runId) ||
    (run.runSeq !== undefined && status.runSeq !== undefined && status.runSeq > run.runSeq)
  );
}
function reasonKey(reason?: string) {
  switch (reason) {
    case 'isolated_cli_adapter':
      return 'unsupported';
    case 'isolated_cli_login_required':
      return 'login';
    case 'analyzer_network_policy_unsupported':
      return 'network';
    default:
      if (reason && (isCurrentBotCliFailure(reason) || reason === 'isolated_cli_unsupported'
        || reason === 'isolated_cli_unavailable' || reason === 'isolated_cli_no_tool_mode_unverified')) {
        return `reason.${reason}`;
      }
      return 'error.compiler_unavailable';
  }
}
const weekdayOrder = [1, 2, 3, 4, 5, 6, 0] as const;
const VALID_SCHEDULE_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const VALID_CSRF_TOKEN_RE = /^[A-Za-z0-9_-]{1,512}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const URL_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const STRICT_INT_RE = /^\d+$/;

export const POLL_BASE_DELAY_MS = 2500;
export const POLL_MAX_DELAY_MS = 30_000;
export const POLL_MAX_CONSECUTIVE_FAILURES = 5;

export class InvalidOverviewPayloadError extends Error {
  constructor() {
    super('Invalid memory overview payload');
    this.name = 'InvalidOverviewPayloadError';
  }
}

export function advanceOverviewSeq(seqRef: { current: number }): number {
  seqRef.current += 1;
  return seqRef.current;
}

export function isLatestOverviewSeq(seqRef: { current: number }, expectedSeq: number): boolean {
  return seqRef.current === expectedSeq;
}

export function shouldResetDraftForOverview(
  overview: Pick<BotMemoryOverview, 'enabled' | 'needsRepair'>,
  hasDraft: boolean,
): boolean {
  return hasDraft && (!overview.enabled || overview.needsRepair);
}

export type PollOutcome =
  | { action: 'retry'; delayMs: number; consecutiveFailures: number }
  | { action: 'stop'; reason: 'fatal' | 'max_retries' };

export function isFatalPollError(error: unknown): boolean {
  if (error instanceof DashboardRequestError) {
    return (
      error.status === 400 ||
      error.status === 401 ||
      error.status === 403 ||
      error.status === 404 ||
      error.status === 422
    );
  }
  return error instanceof InvalidOverviewPayloadError;
}

export function nextPollOutcome(error: unknown, consecutiveFailures: number): PollOutcome {
  const nextFailures = Math.max(1, Math.floor(consecutiveFailures) + 1);
  if (isFatalPollError(error)) {
    return { action: 'stop', reason: 'fatal' };
  }
  if (nextFailures > POLL_MAX_CONSECUTIVE_FAILURES) {
    return { action: 'stop', reason: 'max_retries' };
  }
  const delayMs = Math.min(POLL_MAX_DELAY_MS, POLL_BASE_DELAY_MS * 2 ** (nextFailures - 1));
  return { action: 'retry', delayMs, consecutiveFailures: nextFailures };
}

export function resolveCsrfRetry(
  cachedToken: string,
  error: unknown,
  method: string,
  aborted: boolean,
): { retry: boolean; nextCachedToken: string } {
  if (
    aborted ||
    method === 'GET' ||
    !(error instanceof DashboardRequestError) ||
    error.status !== 403 ||
    error.body?.error !== 'control_csrf_invalid'
  ) {
    return { retry: false, nextCachedToken: cachedToken };
  }
  const token = error.body?.renewedCsrf;
  if (typeof token === 'string' && VALID_CSRF_TOKEN_RE.test(token)) {
    return { retry: true, nextCachedToken: token };
  }
  return { retry: false, nextCachedToken: '' };
}

export function isValidScheduleTime(time: unknown): time is string {
  return typeof time === 'string' && VALID_SCHEDULE_TIME_RE.test(time);
}

export function effectiveWeekdays(ac: Pick<BotMemoryAutoCompileConfig, 'weekdays'>): number[] {
  if (!Array.isArray(ac.weekdays)) return [1, 3, 5];
  const cleaned = [
    ...new Set(
      ac.weekdays.filter((d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6),
    ),
  ].sort((a, b) => a - b);
  return cleaned.length > 0 ? cleaned : [1, 3, 5];
}

export function effectiveTime(ac: Pick<BotMemoryAutoCompileConfig, 'time'>): string {
  return isValidScheduleTime(ac.time) ? ac.time : '22:00';
}

export type StorageSettingsValidationResult =
  | {
      ok: true;
      value: {
        root: string;
        maxIndexLines?: number;
        maxIndexBytes?: number;
      };
    }
  | {
      ok: false;
      field: 'root' | 'maxIndexLines' | 'maxIndexBytes';
      code: 'invalid_root' | 'invalid_max_index_lines' | 'invalid_max_index_bytes';
    };

export function validateStorageSettings(input: {
  root: string;
  maxIndexLines?: string | number | null;
  maxIndexBytes?: string | number | null;
}): StorageSettingsValidationResult {
  if (typeof input.root !== 'string' || CONTROL_CHAR_RE.test(input.root)) {
    return { ok: false, field: 'root', code: 'invalid_root' };
  }
  const trimmedRoot = input.root.trim();
  if (!trimmedRoot || CONTROL_CHAR_RE.test(trimmedRoot)) {
    return { ok: false, field: 'root', code: 'invalid_root' };
  }

  let maxIndexLines: number | undefined;
  if (input.maxIndexLines !== undefined && input.maxIndexLines !== null && String(input.maxIndexLines).trim() !== '') {
    const raw = String(input.maxIndexLines).trim();
    if (!STRICT_INT_RE.test(raw)) {
      return { ok: false, field: 'maxIndexLines', code: 'invalid_max_index_lines' };
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > WIKI_L1_HARD_MAX_LINES) {
      return { ok: false, field: 'maxIndexLines', code: 'invalid_max_index_lines' };
    }
    maxIndexLines = parsed;
  }

  let maxIndexBytes: number | undefined;
  if (input.maxIndexBytes !== undefined && input.maxIndexBytes !== null && String(input.maxIndexBytes).trim() !== '') {
    const raw = String(input.maxIndexBytes).trim();
    if (!STRICT_INT_RE.test(raw)) {
      return { ok: false, field: 'maxIndexBytes', code: 'invalid_max_index_bytes' };
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1024 || parsed > WIKI_L1_HARD_MAX_BYTES) {
      return { ok: false, field: 'maxIndexBytes', code: 'invalid_max_index_bytes' };
    }
    maxIndexBytes = parsed;
  }

  return {
    ok: true,
    value: {
      root: trimmedRoot,
      maxIndexLines,
      maxIndexBytes,
    },
  };
}

export function formatRelativeTime(
  date: string,
  locale: string,
  nowLabel: string,
  nowMs = Date.now(),
): string {
  const parsed = Date.parse(date);
  if (!Number.isFinite(parsed)) return nowLabel;
  const minutes = Math.floor((nowMs - parsed) / 60000);
  if (!Number.isFinite(minutes) || minutes < 1) return nowLabel;
  const unit: Intl.RelativeTimeFormatUnit = minutes < 60 ? 'minute' : minutes < 1440 ? 'hour' : 'day';
  const value = -Math.floor(minutes / (unit === 'day' ? 1440 : unit === 'hour' ? 60 : 1));
  try {
    return new Intl.RelativeTimeFormat(locale || 'en').format(value, unit);
  } catch {
    try {
      return new Intl.RelativeTimeFormat('en').format(value, unit);
    } catch {
      return `${Math.abs(value)}${unit[0]}`;
    }
  }
}

function formatLocaleTimestamp(date: string, locale: string): string {
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return date;
  try {
    return parsed.toLocaleString(locale || 'en');
  } catch {
    return parsed.toISOString();
  }
}

const ALLOWED_HTML_TAGS = new Set([
  'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 's', 'del', 'ins', 'u', 'mark', 'code', 'pre',
  'blockquote', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'span', 'div', 'sub', 'sup', 'kbd', 'a',
]);
const VOID_HTML_TAGS = new Set(['br', 'hr']);
const DROP_CONTENT_HTML_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'svg', 'math', 'template', 'noscript', 'title', 'xmp',
  'applet', 'textarea', 'frameset',
]);
const SAFE_CLASS_RE = /^[A-Za-z0-9 _-]+$/;
const SAFE_ALIGN_VALUES = new Set(['left', 'center', 'right']);
const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  colon: ':',
  tab: '\t',
  newline: '\n',
  nbsp: '\u00a0',
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));?/g, (match, hex, dec, named) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '\ufffd';
      return String.fromCodePoint(code);
    }
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '\ufffd';
      return String.fromCodePoint(code);
    }
    if (named !== undefined) {
      const mapped = NAMED_HTML_ENTITIES[String(named).toLowerCase()];
      if (mapped !== undefined) return mapped;
    }
    return match;
  });
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function sanitizeSafeMemoryUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const decoded = decodeHtmlEntities(raw);
  if (URL_CONTROL_CHAR_RE.test(decoded)) return null;
  const trimmed = decoded.trim();
  if (!trimmed || URL_CONTROL_CHAR_RE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    // Reject scheme-relative/malformed forms like "http:evil", "http:///evil", or "http:\\evil"
    // that WHATWG URL silently coerces into a host.
    if (!/^https?:\/\/[^/\\]/i.test(trimmed)) return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  }
  if (parsed.protocol === 'mailto:') {
    if (!/^mailto:/i.test(trimmed)) return null;
    const recipient = trimmed.slice('mailto:'.length).split('?')[0]?.trim() ?? '';
    if (!recipient || /\s/.test(recipient)) return null;
    return parsed.href;
  }
  return null;
}

function parseTagAttributes(attrSource: string): Array<[string, string]> {
  const attrs: Array<[string, string]> = [];
  let i = 0;
  const len = attrSource.length;
  while (i < len) {
    while (i < len && /[\s/]/.test(attrSource[i]!)) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrSource[i]!)) i++;
    const name = attrSource.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/.test(attrSource[i]!)) i++;
    let value = '';
    if (i < len && attrSource[i] === '=') {
      i++;
      while (i < len && /\s/.test(attrSource[i]!)) i++;
      if (i < len && (attrSource[i] === '"' || attrSource[i] === "'")) {
        const quote = attrSource[i]!;
        i++;
        const valStart = i;
        while (i < len && attrSource[i] !== quote) i++;
        value = attrSource.slice(valStart, i);
        if (i < len && attrSource[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(attrSource[i]!)) i++;
        value = attrSource.slice(valStart, i);
      }
    }
    if (name) attrs.push([name, value]);
  }
  return attrs;
}

function sanitizeMemoryHtmlOnce(html: string): string {
  const out: string[] = [];
  const droppedStack: string[] = [];
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      if (droppedStack.length === 0) out.push(html.slice(i));
      break;
    }
    if (lt > i && droppedStack.length === 0) {
      out.push(html.slice(i, lt));
    }

    // HTML comments: <!-- ... -->
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // Declarations / processing instructions: <! ... > or <? ... >
    const nextChar = html[lt + 1];
    if (nextChar === '!' || nextChar === '?') {
      const end = html.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Not a tag start; keep literal '<' when not inside a dropped container.
    if (!nextChar || !/[A-Za-z/]/.test(nextChar)) {
      if (droppedStack.length === 0) out.push('<');
      i = lt + 1;
      continue;
    }

    // Scan to closing '>' while respecting quoted attribute values.
    let j = lt + 1;
    let quote: string | null = null;
    while (j < len) {
      const ch = html[j]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    if (j >= len) {
      // Unclosed tag at EOF: drop it.
      break;
    }

    const rawTag = html.slice(lt + 1, j).trim();
    i = j + 1;

    const isClosing = rawTag.startsWith('/');
    const body = isClosing ? rawTag.slice(1).trim() : rawTag;
    const nameMatch = /^([A-Za-z][A-Za-z0-9:-]*)/.exec(body);
    if (!nameMatch) continue;
    const tag = nameMatch[1]!.toLowerCase();
    const rest = body.slice(nameMatch[0].length);
    const isSelfClosing = !isClosing && /\/\s*$/.test(rest);

    if (droppedStack.length > 0) {
      if (isClosing) {
        const idx = droppedStack.lastIndexOf(tag);
        if (idx !== -1) droppedStack.length = idx;
      } else if (DROP_CONTENT_HTML_TAGS.has(tag) && !isSelfClosing) {
        droppedStack.push(tag);
      }
      continue;
    }

    if (DROP_CONTENT_HTML_TAGS.has(tag)) {
      if (!isClosing && !isSelfClosing) droppedStack.push(tag);
      continue;
    }

    if (!ALLOWED_HTML_TAGS.has(tag)) {
      continue;
    }

    if (isClosing) {
      if (!VOID_HTML_TAGS.has(tag)) out.push(`</${tag}>`);
      continue;
    }

    if (VOID_HTML_TAGS.has(tag)) {
      out.push(`<${tag}>`);
      continue;
    }

    const attrs = parseTagAttributes(rest);
    const safeAttrs: string[] = [];

    if (tag === 'a') {
      let safeHref: string | null = null;
      let safeTitle: string | null = null;
      for (const [attrName, attrVal] of attrs) {
        if (attrName === 'href' && safeHref === null) {
          safeHref = sanitizeSafeMemoryUrl(attrVal);
        } else if (attrName === 'title' && safeTitle === null) {
          const decodedTitle = decodeHtmlEntities(attrVal);
          if (!CONTROL_CHAR_RE.test(decodedTitle)) safeTitle = decodedTitle;
        }
      }
      if (safeHref) {
        safeAttrs.push(`href="${escapeHtmlAttr(safeHref)}"`);
        safeAttrs.push('target="_blank"');
        safeAttrs.push('rel="noopener noreferrer nofollow"');
      }
      if (safeTitle) {
        safeAttrs.push(`title="${escapeHtmlAttr(safeTitle)}"`);
      }
    } else if (tag === 'span' || tag === 'code' || tag === 'pre') {
      for (const [attrName, attrVal] of attrs) {
        if (attrName === 'class') {
          const cls = decodeHtmlEntities(attrVal).trim();
          if (cls && SAFE_CLASS_RE.test(cls)) {
            safeAttrs.push(`class="${escapeHtmlAttr(cls)}"`);
          }
          break;
        }
      }
    } else if (tag === 'th' || tag === 'td') {
      for (const [attrName, attrVal] of attrs) {
        if (attrName === 'align') {
          const align = decodeHtmlEntities(attrVal).trim().toLowerCase();
          if (SAFE_ALIGN_VALUES.has(align)) {
            safeAttrs.push(`align="${align}"`);
          }
          break;
        }
      }
    } else if (tag === 'ol') {
      for (const [attrName, attrVal] of attrs) {
        if (attrName === 'start') {
          const start = decodeHtmlEntities(attrVal).trim();
          if (STRICT_INT_RE.test(start)) {
            safeAttrs.push(`start="${start}"`);
          }
          break;
        }
      }
    }

    out.push(safeAttrs.length > 0 ? `<${tag} ${safeAttrs.join(' ')}>` : `<${tag}>`);
  }

  return out.join('');
}

export function sanitizeMemoryHtml(html: string): string {
  let current = String(html ?? '');
  for (let pass = 0; pass < 4; pass++) {
    const next = sanitizeMemoryHtmlOnce(current);
    if (next === current) return next;
    current = next;
  }
  return current;
}

export function renderSafeMemoryHtml(body: string): string {
  return sanitizeMemoryHtml(previewMarkdownHtml(body));
}

const defaultTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};
function effectiveScheduleMode(ac: BotMemoryAutoCompileConfig): BotMemoryScheduleMode {
  return ac.scheduleMode ?? 'interval';
}
function effectiveTimeZone(ac: BotMemoryAutoCompileConfig): string {
  return ac.timezone || defaultTimeZone();
}
function effectiveApprovalMode(ac: BotMemoryAutoCompileConfig): BotMemoryApprovalMode {
  return ac.approvalMode ?? 'manual';
}
function intervalLabel(n: number, t: ReturnType<typeof useMemoryText>) {
  if (n === 1440) return t('daily');
  return n === 60 ? t('hour') : n % 60 ? t('minutes', { n }) : t('hours', { n: n / 60 });
}
function scheduleBadgeLabel(ac: BotMemoryAutoCompileConfig, t: ReturnType<typeof useMemoryText>) {
  const mode = effectiveScheduleMode(ac);
  if (mode === 'daily') return t('scheduleDailyBadge', { time: effectiveTime(ac) });
  if (mode === 'weekly') {
    const order = new Map<number, number>(weekdayOrder.map((d, i) => [d, i]));
    const days = [...new Set(effectiveWeekdays(ac))]
      .sort((a, b) => (order.get(a) ?? 7) - (order.get(b) ?? 7))
      .map((d) => t(`weekday.${d}`))
      .join('、');
    return t('scheduleWeeklyBadge', { days, time: effectiveTime(ac) });
  }
  return t('schedule', { interval: intervalLabel(ac.intervalMinutes, t) });
}
function diffLineClass(line: string): string {
  if (line.startsWith('@@')) return 'bm-mem-diff-line bm-mem-diff-hunk';
  if (line.startsWith('+') && !line.startsWith('+++')) return 'bm-mem-diff-line bm-mem-diff-add';
  if (line.startsWith('-') && !line.startsWith('---')) return 'bm-mem-diff-line bm-mem-diff-del';
  return 'bm-mem-diff-line bm-mem-diff-ctx';
}
function useMemoryText() {
  const tr = useT();
  return (key: string, args?: Record<string, string | number>) => tr(`botMemory.${key}`, args);
}

export function BotMemoryPanel(props: Props) {
  const t = useMemoryText();
  return props.bot.apiOnly ? (
    <div className="bm-mem-empty">{t('api')}</div>
  ) : (
    <Notebook key={props.bot.larkAppId} {...props} />
  );
}

function Notebook({ bot, active, patchBot, refreshBot, dirtyRef, onEnabledChange }: Props) {
  const tr = useT(),
    t = useMemoryText();
  const [overview, setOverview] = useState<BotMemoryOverview>();
  const compiler = overview?.compiler ?? idleCompiler;
  const [observedRun, setObservedRun] = useState<ObservedRun>();
  const running = !!observedRun || isCompilerRunning(compiler) === true;
  const compilerError = compiler.lastErrorCode ?? compiler.lastError;
  const [error, setError] = useState('');
  const [pageError, setPageError] = useState('');
  const [page, setPage] = useState<BotMemoryPageDetail>();
  const [path, setPath] = useState('');
  const [edit, setEdit] = useState<Draft>();
  const [adding, setAdding] = useState<Draft>();
  const [later, setLater] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [includePrivate, setPrivate] = useState(false);
  const privateHintId = useId();
  const [query, setQuery] = useState('');
  const [system, setSystem] = useState(false);
  const [history, setHistory] = useState<BotMemoryHistoryResult>();
  const [lint, setLint] = useState<LintBotMemoryResult>();
  const [busy, setBusy] = useState('');
  const [actionError, setActionError] = useState('');
  const overviewSeqRef = useRef(0);
  const selectSeqRef = useRef(0);
  const lastRequestedPathRef = useRef('');
  const lastLoadErrorRef = useRef('');
  const draftOpenRef = useRef(false);
  const leavingRef = useRef(false);
  const controller = useRef(new AbortController());
  const tab = useRef(new AbortController());
  const renewed = useRef('');
  const locked = useRef(false);
  draftOpenRef.current = Boolean(edit || adding);
  const base = '/api/bots/' + encodeURIComponent(bot.larkAppId) + '/memory';
  const dirty =
    !!(adding?.title.trim() || adding?.body.trim()) ||
    (!!edit && !!page &&
      (edit.body !== page.body || edit.title !== page.title || edit.category !== (page.category ?? 'topic')));
  function message(e: unknown) {
    if (e instanceof DashboardRequestError && e.body?.error === 'compiler_unavailable')
      return t(reasonKey(e.body.reason));
    return tr(e instanceof DashboardRequestError ? memoryErrorKey(e.body?.error, e.status) : memoryErrorKey(undefined));
  }
  async function request<T extends { ok: true }>(
    route: string,
    method = 'GET',
    payload?: unknown,
    signal = controller.current.signal,
  ): Promise<T> {
    const send = () =>
      requestJson<T>(base + route, {
        method,
        signal,
        headers:
          method === 'GET'
            ? undefined
            : renewed.current
              ? { 'x-botmux-csrf': renewed.current }
              : controlCsrfHeaders(),
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    // As in useOncallWrite, only a pre-dispatch CSRF rejection can be retried.
    const result = await send().catch((e) => {
      const decision = resolveCsrfRetry(renewed.current, e, method, signal.aborted);
      renewed.current = decision.nextCachedToken;
      if (!decision.retry) throw e;
      return send().catch((retryErr) => {
        const retryDecision = resolveCsrfRetry(renewed.current, retryErr, method, signal.aborted);
        if (!retryDecision.retry) renewed.current = retryDecision.nextCachedToken;
        throw retryErr;
      });
    });
    signal.throwIfAborted();
    if (result?.ok !== true) throw new Error();
    return result;
  }
  function ask(title: string, description: string, name = '') {
    return confirm({
      title: t(title),
      message: t(description, { name }),
      danger: true,
      confirmLabel: t(title),
      cancelLabel: t('cancel'),
      signal: tab.current.signal,
    });
  }
  async function leave() {
    if (leavingRef.current) return false;
    if (dirty) {
      leavingRef.current = true;
      try {
        if (!(await ask('discard', 'discardHint'))) return false;
      } finally {
        leavingRef.current = false;
      }
    }
    setEdit(undefined);
    setAdding(undefined);
    draftOpenRef.current = false;
    setActionError('');
    return true;
  }
  function closeDraft() {
    if (!busy) return leave();
  }
  function closeHistory() {
    if (!busy) {
      setHistory(undefined);
      setActionError('');
    }
  }
  async function select(next: string) {
    const seq = ++selectSeqRef.current;
    const { signal } = tab.current;
    setPath(next);
    setPage(undefined);
    setPageError('');
    if (!next) return;
    try {
      const data = await request<BotMemoryPageDetail>('/page?path=' + encodeURIComponent(next), 'GET', undefined, signal);
      if (!signal.aborted && seq === selectSeqRef.current) setPage(data);
    } catch (e) {
      if (!signal.aborted && seq === selectSeqRef.current) setPageError(message(e));
    }
  }
  function announce(status: BotMemoryCompilerStatus) {
    const code = status.lastErrorCode ?? status.lastError;
    if (code) {
      toast(tr(memoryErrorKey(code)), { kind: 'error' });
      return;
    }
    const result = status.lastResult;
    if (!result) return;
    const summary = !result.changed && (result.processedTraces > 0 || result.skippedTraces > 0)
      ? t('checked')
      : t('compiled', { n: result.processedInbox, m: result.processedTraces, pages: result.touchedPages.length });
    toast(summary, { kind: 'success' });
  }
  function apply(
    data: BotMemoryOverview,
    preferred = '',
    preservePage = false,
    run = observedRun,
    expectedSeq?: number,
  ): boolean {
    if (expectedSeq !== undefined && !isLatestOverviewSeq(overviewSeqRef, expectedSeq)) {
      return false;
    }
    if (!data || !Array.isArray(data.entries) || !data.stats || !data.autoCompile) {
      throw new InvalidOverviewPayloadError();
    }
    advanceOverviewSeq(overviewSeqRef);
    setOverview(data);
    onEnabledChange?.(data.enabled);
    setError('');
    lastLoadErrorRef.current = '';
    const status = data.compiler;
    if (status && isCompilerRunning(status)) {
      run = { runSeq: run?.runSeq ?? status.runSeq, runId: run?.runId ?? status.runId };
    } else if (run && hasSettled(status, run)) {
      run = undefined;
      setLint(undefined);
      if (active) announce(status);
    } else if (!run) {
      setLint(undefined);
    }
    setObservedRun(run);
    const leavesWorkspace = !data.enabled || data.needsRepair;
    if (leavesWorkspace) {
      const hadDraft = draftOpenRef.current;
      setEdit(undefined);
      setAdding(undefined);
      draftOpenRef.current = false;
      setHistory(undefined);
      setActionError('');
      if (shouldResetDraftForOverview(data, hadDraft)) {
        toast(tr(memoryErrorKey('configuration_changed')), { kind: 'error' });
      }
      void select('');
      setAdvanced(false);
      setQuery('');
      setSystem(false);
      setPrivate(false);
      return true;
    }
    if (preservePage) return true;
    const entries = data.entries;
    const next =
      entries.find((e) => e.path === preferred) ??
      groups.map((g) => entries.find((e) => group(e) === g)).find(Boolean) ??
      entries.find((e) => e.path === 'index.md');
    void select(next?.path ?? '');
    return true;
  }
  async function load(preferred = '', preservePage = false): Promise<boolean> {
    setError('');
    lastLoadErrorRef.current = '';
    lastRequestedPathRef.current = preferred;
    const { signal } = tab.current;
    const seq = advanceOverviewSeq(overviewSeqRef);
    try {
      const data = await request<BotMemoryOverview>('', 'GET', undefined, signal);
      if (signal.aborted || !isLatestOverviewSeq(overviewSeqRef, seq)) return false;
      return apply(data, preferred, preservePage, observedRun, seq);
    } catch (e) {
      if (!signal.aborted && isLatestOverviewSeq(overviewSeqRef, seq)) {
        const msg = message(e);
        lastLoadErrorRef.current = msg;
        setError(msg);
      }
      return false;
    }
  }
  useEffect(() => {
    controller.current = new AbortController();
    return () => {
      controller.current.abort();
      tab.current.abort();
      advanceOverviewSeq(overviewSeqRef);
      selectSeqRef.current++;
    };
  }, []);
  useEffect(() => {
    if (!active) {
      tab.current.abort();
      setObservedRun(undefined);
      return;
    }
    tab.current = new AbortController();
    if (!edit && !adding && (!locked.current || busy === 'compile')) {
      setOverview(undefined);
      void load(path);
    }
    return () => {
      tab.current.abort();
      advanceOverviewSeq(overviewSeqRef);
      selectSeqRef.current++;
    };
  }, [active]);
  // 记忆目录覆盖和原生记忆现在同在「高级」页：在相邻折叠区保存/清除覆盖后，生效配置
  // （根目录与 L1 行数/字节上限，含继承全局记忆）会变，而 active 不变，不会触发上面的加载。
  // 按完整覆盖签名变化重新拉取，刷新徽章、列表与「高级设置」表单；有未保存草稿时保留当前页，
  // 只更新概览/状态。只监听 root 会漏掉同 root 改上限：旧表单仍显示旧上限，下次保存会回写覆盖新值。
  const overrideSignature = JSON.stringify([
    bot.compiledWiki?.root ?? null,
    bot.compiledWiki?.maxIndexLines ?? null,
    bot.compiledWiki?.maxIndexBytes ?? null,
  ]);
  const overrideSignatureRef = useRef(overrideSignature);
  useEffect(() => {
    if (!active || overrideSignatureRef.current === overrideSignature) return;
    overrideSignatureRef.current = overrideSignature;
    void load(path, Boolean(edit || adding));
    // load/path/edit/adding 均为该次渲染的闭包值；只需在 active 或覆盖签名变化时重跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, overrideSignature]);
  // Read the selection and draft at response time, even if the user switched pages mid-request.
  const receivePoll = useEffectEvent((data: BotMemoryOverview, pollSeq: number) => {
    if (!active || !running || locked.current || !isLatestOverviewSeq(overviewSeqRef, pollSeq)) return false;
    const waiting = observedRun ? !hasSettled(data.compiler, observedRun) : isCompilerRunning(data.compiler) !== false;
    return apply(data, path, !!edit || !!adding || waiting, observedRun, pollSeq);
  });
  const failPoll = useEffectEvent((err: unknown) => {
    setObservedRun(undefined);
    const msg = message(err);
    lastLoadErrorRef.current = msg;
    setError(msg);
  });
  useEffect(() => {
    if (!active || !running || busy || error) return;
    const poll = new AbortController();
    const { signal } = poll;
    let timer: ReturnType<typeof setTimeout>;
    let consecutiveFailures = 0;
    async function tick() {
      let nextDelay = POLL_BASE_DELAY_MS;
      const pollSeq = overviewSeqRef.current;
      try {
        const data = await request<BotMemoryOverview>('', 'GET', undefined, signal);
        if (!signal.aborted) {
          receivePoll(data, pollSeq);
          consecutiveFailures = 0;
        }
      } catch (err) {
        if (signal.aborted) return;
        const outcome = nextPollOutcome(err, consecutiveFailures);
        if (outcome.action === 'stop') {
          failPoll(err);
          return;
        }
        consecutiveFailures = outcome.consecutiveFailures;
        nextDelay = outcome.delayMs;
      }
      if (!signal.aborted) timer = setTimeout(tick, nextDelay);
    }
    timer = setTimeout(tick, POLL_BASE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      poll.abort();
    };
  }, [active, running, busy, base, error]);
  useEffect(() => {
    if (!dirty) return;
    return setLeaveGuard(() => ({
      title: t('discard'),
      message: t('discardHint'),
      confirmLabel: t('discard'),
    }));
  }, [dirty]);
  useEffect(() => {
    if (!dirtyRef) return;
    dirtyRef.current = dirty;
    return () => {
      dirtyRef.current = false;
    };
  }, [dirty, dirtyRef]);
  useEffect(() => {
    if (!dirty || typeof window === 'undefined') return;
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  async function run(key: string, work: () => Promise<void>) {
    if (locked.current || controller.current.signal.aborted) return;
    const signal = key === 'compile' ? tab.current.signal : controller.current.signal;
    locked.current = true;
    setBusy(key);
    setActionError('');
    try {
      await work();
    } catch (e) {
      if (!signal.aborted) {
        setActionError(message(e));
        toast(message(e), { kind: 'error' });
      }
    } finally {
      locked.current = false;
      setBusy('');
    }
  }
  async function configure(
    action: 'enable' | 'disable' | 'settings',
    body: UpdateBotMemorySettingsRequest | EnableBotMemoryRequest,
  ) {
    await run(action, async () => {
      const data = await request<ConfigResult>('/' + action, action === 'settings' ? 'PUT' : 'POST', body);
      if (data.compiledWiki !== undefined) patchBot(providerBotKey(bot), { compiledWiki: data.compiledWiki });
      apply(data, path);
      if (action === 'settings') toast(t('updated'), { kind: 'success' });
      if (action !== 'settings') refreshBot?.();
    });
  }
  async function disable() {
    if (await ask(disableLabel, useSharedMemory ? 'useSharedMemoryHint' : 'disableHint'))
      await configure('disable', {});
  }
  function save(d: Draft, original?: BotMemoryPageDetail) {
    if (!valid(d)) return;
    void run('save', async () => {
      const result =
        !original && later
          ? await request<{ ok: true; path: string; entry: BotMemoryEntrySummary }>('/notes', 'POST', {
              title: d.title,
              body: d.body,
              kind: d.category,
            } satisfies AddBotMemoryNoteRequest)
          : await request<BotMemoryPageDetail>('/page', 'PUT', {
              ...d,
              ...(original ? { path: original.path, expectedEtag: original.etag } : {}),
              ...(original && d.body === original.body && d.title === original.title
                ? { summary: original.summary }
                : {}),
            } satisfies SaveBotMemoryPageRequest);
      setAdding(undefined);
      setEdit(undefined);
      draftOpenRef.current = false;
      setQuery('');
      const refreshed = await load(result.path);
      if (refreshed) {
        toast(t('saved'), { kind: 'success' });
      } else if (!tab.current.signal.aborted) {
        toast(lastLoadErrorRef.current || tr(memoryErrorKey(undefined)), { kind: 'error' });
      }
    });
  }
  const handleSaveShortcut = useEffectEvent((e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!busy && edit && page && valid(edit)) {
        save(edit, page);
      }
    }
  });
  const shortcutActive = active && !!edit && !!page;
  useEffect(() => {
    if (!shortcutActive || typeof window === 'undefined') return;
    const shortcut = (e: KeyboardEvent) => handleSaveShortcut(e);
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [shortcutActive]);
  function relative(date: string) {
    return formatRelativeTime(date, ui.locale, t('now'));
  }
  const problem = actionError && (
    <div className="bm-mem-error" role="alert">
      {actionError}
    </div>
  );
  if (error)
    return (
      <div className="bm-mem-empty" role="alert">
        {error}
        <button onClick={() => void load(lastRequestedPathRef.current)}>{t('retry')}</button>
      </div>
    );
  if (!overview)
    return (
      <div className="bm-mem-empty" role="status">
        <span className="bm-mem-spinner" />
        {t('loading')}
      </div>
    );
  const o = overview;
  const pendingProposal = o.pendingProposal?.status === 'pending' ? o.pendingProposal : null;
  const proposalStoreCorrupted = o.issueCode === 'proposal_store_corrupted';
  const useSharedMemory = o.source === 'bot' && !!o.inheritedGlobalRoot;
  const disableLabel = useSharedMemory ? 'useSharedMemory' : o.needsRepair ? 'unbind' : 'disable';
  const blocked = !!busy || !!edit;
  const reason = t(reasonKey(compiler.unavailableReason));
  const notice = !compiler.available && (
    <div className="bm-mem-notice" role="status">{reason}{t(o.enabled ? 'manual' : 'manualIntro')}</div>
  );
  function resolveProposal(proposal: BotMemoryProposal, decision: 'approve' | 'reject') {
    return run(`proposal-${decision}`, async () => {
      try {
        const result = await request<ResolveBotMemoryProposalResponse>(
          `/proposals/${encodeURIComponent(proposal.id)}/${decision}`,
          'POST',
          {},
        );
        apply(result.overview, path);
        toast(t(decision === 'approve' ? 'proposalApproved' : 'proposalRejected'), { kind: 'success' });
      } catch (e) {
        if (e instanceof DashboardRequestError && (e.body?.error === 'proposal_conflict' || e.body?.error === 'proposal_not_pending')) {
          await load(path);
        }
        throw e;
      }
    });
  }
  function compile() {
    return run('compile', async () => {
      const baseline = overview?.compiler?.runSeq;
      const result = await request<CompileBotMemoryResponse>('/compile', 'POST', {}, tab.current.signal);
      const status = result.overview.compiler;
      if (result.started) {
        apply(result.overview, path, true, {
          runSeq: baseline,
          runId: isCompilerRunning(status) || status?.runId !== compiler.runId ? status?.runId : undefined,
        });
      } else {
        apply(result.overview, path, true);
        if (isCompilerRunning(status) !== true) toast(t('unchanged'), { kind: 'success' });
      }
    });
  }
  if (!o.enabled || o.needsRepair) {
    const repair = o.needsRepair;
    const offer = o.traceSupported && !o.traceEnabled && !o.hasSavedTracePolicy;
    return (
      <div className="bm-mem-onboarding">
        <div className="bm-mem-book" data-repair={repair}>
          <svg
            width="25"
            height="25"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14" />
          </svg>
        </div>
        <h2>{repair ? t('repair') : t('start', { name: bot.botName || bot.larkAppId })}</h2>
        {(repair || compiler.available) && <p>{t(repair ? 'repairHint' : 'intro')}</p>}
        {notice}
        {o.traceSupported &&
          (offer ? (
            <div className="bm-mem-toggle-field">
              <label>
                <input
                  type="checkbox"
                  checked={includePrivate}
                  disabled={blocked}
                  aria-describedby={privateHintId}
                  onChange={(e) => setPrivate(e.target.checked)}
                />
                {t('private')}
              </label>
              <small id={privateHintId} className="bm-mem-field-hint">{t('privateHint')}</small>
            </div>
          ) : (
            <span>{t('preserve')}</span>
          ))}
        {o.globalConfigUnreadable && (
          <div role="alert" className="bm-mem-error">
            {t('error.global_config_unreadable')}
          </div>
        )}
        {problem}
        <div className="bm-mem-row">
          <button
            className="bm-mem-primary"
            disabled={blocked || o.globalConfigUnreadable}
            onClick={() => void configure('enable', offer ? { includePrivate } : {})}
          >
            {t(busy === 'enable' ? 'enabling' : repair ? 'rebuild' : 'enable')}
          </button>
          {repair && o.source === 'bot' && (
            <button disabled={blocked || running} onClick={disable}>
              {t(disableLabel)}
            </button>
          )}
        </div>
        <small>{t(repair && o.source === 'global' ? 'global' : 'hint')}</small>
      </div>
    );
  }
  const pending = o.stats.inboxCount + o.stats.pendingTraceCount;
  const search = query.trim().toLowerCase();
  const matches = o.entries.filter((e) =>
    [e.title, e.summary, e.path === 'index.md' ? t('index') : ''].some((s) => s.toLowerCase().includes(search)),
  );
  const visible = matches.filter((e) => e.kind !== 'meta');
  const index = matches.find((e) => e.path === 'index.md');
  const files = matches.filter((e) => e.kind === 'meta' && e.path !== 'index.md');
  const item = (e: BotMemoryEntrySummary) => (
    <button
      key={e.path}
      className="bm-mem-item"
      aria-current={e.path === path}
      disabled={!!busy && busy !== 'compile'}
      onClick={async () => {
        if (await leave()) void select(e.path);
      }}
    >
      <span>{e.path === 'index.md' ? t('index') : e.title}</span>
      {e.kind !== 'meta' && <small>{e.summary || relative(e.updatedAt)}</small>}
    </button>
  );
  return (
    <>
      <header className="bm-mem-header">
        <div className="bm-mem-row">
          <span className="bm-mem-enabled">{t('enabled')}</span>
          {o.autoCompile.enabled && compiler.available && (
            <span className="bm-mem-badge">{scheduleBadgeLabel(o.autoCompile, t)}</span>
          )}
          {running && (
            <span className="bm-mem-running" role="status">
              <span className="bm-mem-spinner" aria-hidden="true" />{t('running')}
            </span>
          )}
          {o.source === 'global' && <span className="bm-mem-badge">{t('shared')}</span>}
          <span>{t('count', { n: o.stats.pageCount })}</span>
          <span aria-hidden="true">·</span>
          <span className={pending ? 'bm-mem-highlight' : ''}>{t('pending', { n: pending })}</span>
          <span aria-hidden="true">·</span>
          <span className="bm-mem-last">
            {o.stats.lastCompiledAt
              ? t('last', { time: relative(o.stats.lastCompiledAt) })
              : t('neverCompiled')}
          </span>
        </div>
        <div className="bm-mem-row">
          <button
            className="bm-mem-primary"
            disabled={blocked}
            onClick={() => {
              setLater(false);
              setAdding(blank);
              setActionError('');
            }}
          >
            {t('add')}
          </button>
          <button
            disabled={blocked || running || !compiler.available || !!pendingProposal || proposalStoreCorrupted}
            title={
              !compiler.available
                ? reason
                : proposalStoreCorrupted
                  ? tr(memoryErrorKey('proposal_store_corrupted'))
                  : pendingProposal
                    ? t('proposalPendingHint')
                    : undefined
            }
            onClick={compile}
          >
            {t(running || busy === 'compile' ? 'compiling' : 'compile')}
            {pending > 0 && <span className="bm-mem-count">{pending}</span>}
          </button>
          <button type="button" aria-expanded={advanced} data-action="memory-advanced-settings" onClick={() => setAdvanced(!advanced)}>
            {t('advanced')}
          </button>
        </div>
      </header>
      {notice}
      {proposalStoreCorrupted && (
        <div className="bm-mem-notice" role="alert">
          <span>{tr(memoryErrorKey('proposal_store_corrupted'))}</span>
        </div>
      )}
      {compiler.available && !running && compilerError && (
        <div className="bm-mem-notice" role="alert">
          <span>{tr(memoryErrorKey(compilerError))}</span>
          <button disabled={blocked} onClick={compile}>{t('retry')}</button>
        </div>
      )}
      {!adding && !history && problem}
      {pendingProposal && (
        <ProposalCard
          key={pendingProposal.id}
          proposal={pendingProposal}
          blocked={blocked}
          relative={relative}
          onApprove={() => void resolveProposal(pendingProposal, 'approve')}
          onReject={() => void resolveProposal(pendingProposal, 'reject')}
        />
      )}
      {advanced && (
        <Settings
          key={JSON.stringify([o.root, o.maxIndexLines, o.maxIndexBytes])}
          o={o}
          blocked={blocked}
          save={(body) => configure('settings', body)}
          disable={disable}
          disableLabel={disableLabel}
          history={() => run('history', async () => setHistory(await request<BotMemoryHistoryResult>('/history')))}
          check={() => run('lint', async () => setLint(await request<LintBotMemoryResult>('/lint', 'POST', {})))}
          lint={lint}
        />
      )}
      <div className="bm-mem-workspace">
        <aside className="bm-mem-sidebar">
          <div className="bm-mem-search">
            <input
              aria-label={t('search')}
              placeholder={t('search')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button aria-label={t('clear')} onClick={() => setQuery('')}>
                ×
              </button>
            )}
          </div>
          <div className="bm-mem-list">
            {!visible.length && <p>{t(search ? 'noMatch' : 'empty')}</p>}
            {groups.map((g) => {
              const rows = visible.filter((e) => group(e) === g);
              return rows.length ? (
                <div key={g}>
                  <h3>{t(g)}</h3>
                  {rows.map(item)}
                </div>
              ) : null;
            })}
            <div className="bm-mem-meta">
              {index && item(index)}
              {files.length > 0 && (
                <button className="bm-mem-link" onClick={() => setSystem(!system)}>
                  {t(system ? 'hide' : 'show')}
                </button>
              )}
              {system && files.map(item)}
            </div>
          </div>
        </aside>
        <div className="bm-mem-editor-pane">
          {pageError ? (
            <div className="bm-mem-empty" role="alert">
              {pageError}
              <button onClick={() => select(path)}>{t('retry')}</button>
            </div>
          ) : !page ? (
            <div className="bm-mem-empty">{t(path ? 'loading' : 'select')}</div>
          ) : edit ? (
            <fieldset disabled={!!busy} className="bm-mem-edit">
              <div className="bm-mem-row">
                <input
                  required
                  aria-label={t('name')}
                  value={edit.title}
                  onChange={(e) => setEdit({ ...edit, title: e.target.value })}
                />
                <select
                  aria-label={t('category')}
                  value={edit.category}
                  onChange={(e) => setEdit({ ...edit, category: e.target.value as BotMemoryCategory })}
                >
                  {categories.map((c) => (
                    <option key={c} value={c}>
                      {t(c)}
                    </option>
                  ))}
                </select>
                <button onClick={() => void leave()}>{t('cancel')}</button>
                <button disabled={!valid(edit)} className="bm-mem-primary" onClick={() => save(edit, page)}>
                  {t('save')}
                </button>
              </div>
              <textarea
                aria-label={t('body')}
                value={edit.body}
                onChange={(e) => setEdit({ ...edit, body: e.target.value })}
              />
            </fieldset>
          ) : (
            <>
              <div className="bm-mem-heading">
                <div>
                  <h2>{page.path === 'index.md' ? t('index') : page.title}</h2>
                  <div className="bm-mem-row">
                    <span className="bm-mem-badge">{t(group(page))}</span>
                    {t('pageUpdated', { time: relative(page.updatedAt), n: page.lineCount })}
                  </div>
                </div>
                <div className="bm-mem-row">
                  {page.editable && (
                    <button
                      disabled={blocked}
                      onClick={() => {
                        setActionError('');
                        setEdit({ title: page.title, body: page.body, category: page.category ?? 'topic' });
                      }}
                    >
                      {t('edit')}
                    </button>
                  )}
                  {page.deletable && (
                    <button
                      disabled={blocked}
                      className="bm-mem-danger"
                      onClick={async () => {
                        if (await ask('delete', 'deleteHint', page.title))
                          void run('delete', async () => {
                            await request(
                              '/page?path=' +
                                encodeURIComponent(page.path) +
                                '&etag=' +
                                encodeURIComponent(page.etag),
                              'DELETE',
                            );
                            await load('');
                          });
                      }}
                    >
                      {t('delete')}
                    </button>
                  )}
                </div>
              </div>
              <article
                className="bm-mem-body"
                key={page.path}
                dangerouslySetInnerHTML={{ __html: renderSafeMemoryHtml(page.body) }}
              />
            </>
          )}
        </div>
      </div>
      {adding && (
        <ModalDialog
          className="bm-mem-dialog"
          open={active}
          aria-label={t('new')}
          onRequestClose={closeDraft}
        >
          <fieldset className="bm-mem-stack" disabled={!!busy}>
            <h2>{t('new')}</h2>
            <label>
              {t('name')}
              <input
                autoFocus
                required
                value={adding.title}
                placeholder={t('example')}
                onChange={(e) => setAdding({ ...adding, title: e.target.value })}
              />
            </label>
            <label>
              {t('body')}
              <textarea
                rows={6}
                required
                placeholder={t('placeholder')}
                value={adding.body}
                onChange={(e) => setAdding({ ...adding, body: e.target.value })}
              />
            </label>
            <div role="group" aria-label={t('category')} className="bm-mem-row">
              {categories.map((c) => (
                <button
                  key={c}
                  aria-pressed={adding.category === c}
                  onClick={() => setAdding({ ...adding, category: c })}
                >
                  {t(c)}
                </button>
              ))}
            </div>
            <label>
              <input type="checkbox" checked={later} onChange={(e) => setLater(e.target.checked)} />
              {t('later')}
            </label>
            {problem}
            <footer className="bm-mem-row">
              <button onClick={closeDraft}>
                {t('cancel')}
              </button>
              <button className="bm-mem-primary" disabled={!valid(adding)} onClick={() => save(adding)}>
                {t('saveNew')}
              </button>
            </footer>
          </fieldset>
        </ModalDialog>
      )}
      {history && (
        <ModalDialog
          className="bm-mem-dialog"
          open={active}
          aria-label={t('history')}
          onRequestClose={closeHistory}
        >
          <div className="bm-mem-stack">
            <h2>{t('history')}</h2>
            {problem}
            {!history.commits.length && t('emptyHistory')}
            {history.commits.slice(0, 30).map((c) => (
              <div className="bm-mem-version" key={c.sha}>
                <div>
                  <small>{formatLocaleTimestamp(c.date, ui.locale)}</small>
                  <div>{c.message}</div>
                </div>
                <button
                  disabled={blocked || running}
                  onClick={async () => {
                    if (await ask('restore', 'restoreHint'))
                      void run('rollback', async () => {
                        const result = await request<{
                          ok: true;
                          overview: BotMemoryOverview;
                          restoredSha: string;
                          newCommitSha: string;
                        }>('/rollback', 'POST', { sha: c.sha });
                        setHistory(undefined);
                        setActionError('');
                        apply(result.overview, path);
                      });
                  }}
                >
                  {t('restore')}
                </button>
              </div>
            ))}
            <button disabled={blocked} onClick={closeHistory}>
              {t('close')}
            </button>
          </div>
        </ModalDialog>
      )}
    </>
  );
}

function ProposalCard({
  proposal,
  blocked,
  relative,
  onApprove,
  onReject,
}: {
  proposal: BotMemoryProposal;
  blocked: boolean;
  relative(date: string): string;
  onApprove(): void;
  onReject(): void;
}) {
  const t = useMemoryText();
  const [expanded, setExpanded] = useState<Record<number, boolean>>(() => {
    const init: Record<number, boolean> = {};
    proposal.changes.forEach((_, idx) => {
      if (idx < 2) init[idx] = true;
    });
    return init;
  });
  const createdCount = proposal.changes.filter((c) => c.action === 'create').length;
  const updatedCount = proposal.changes.filter((c) => c.action === 'update').length;
  return (
    <section className="bm-mem-proposal" aria-label={t('proposalTitle')}>
      <div className="bm-mem-proposal-header">
        <div>
          <h3 className="bm-mem-proposal-title">{t('proposalTitle')}</h3>
          <div className="bm-mem-row">
            <span>
              {t('proposalSummary', {
                created: createdCount,
                updated: updatedCount,
                traces: proposal.processedTraceSessionIds.length,
                inbox: proposal.processedInboxPaths.length,
              })}
            </span>
            <span aria-hidden="true">·</span>
            <small>{relative(proposal.createdAt)}</small>
            {proposal.cardMessageId && (
              <span className="bm-mem-badge">{t('proposalCardSent')}</span>
            )}
          </div>
        </div>
        <div className="bm-mem-row">
          <button
            type="button"
            className="bm-mem-primary"
            disabled={blocked}
            onClick={onApprove}
          >
            {t('proposalApprove')}
          </button>
          <button type="button" disabled={blocked} onClick={onReject}>
            {t('proposalReject')}
          </button>
        </div>
      </div>
      <div className="bm-mem-proposal-list">
        {proposal.changes.map((change, idx) => {
          const isOpen = !!expanded[idx];
          const diffLines = change.diffPreview ? change.diffPreview.split('\n') : [];
          return (
            <div className="bm-mem-proposal-item" key={`${change.path}-${idx}`}>
              <div className="bm-mem-proposal-item-head">
                <div className="bm-mem-proposal-item-meta">
                  <span
                    className={`bm-mem-badge ${
                      change.action === 'create' ? 'bm-mem-diff-badge-create' : 'bm-mem-diff-badge-update'
                    }`}
                  >
                    {t(change.action === 'create' ? 'proposalCreate' : 'proposalUpdate')}
                  </span>
                  <span>{t(change.category)}</span>
                  <strong>{change.title}</strong>
                  <code>{change.path}</code>
                  <span className="bm-mem-diff-stats">
                    (+{change.addedLines} / -{change.removedLines})
                  </span>
                </div>
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setExpanded((prev) => ({ ...prev, [idx]: !prev[idx] }))}
                >
                  {t(isOpen ? 'proposalCollapseDiff' : 'proposalExpandDiff')}
                </button>
              </div>
              {change.summary && <p className="bm-mem-proposal-summary">{change.summary}</p>}
              {isOpen && (
                diffLines.length > 0 ? (
                  <pre className="bm-mem-diff">
                    {diffLines.map((line, lineIdx) => (
                      <span key={lineIdx} className={diffLineClass(line)}>
                        {line}
                      </span>
                    ))}
                  </pre>
                ) : (
                  <div className="bm-mem-proposal-empty-diff">{t('proposalEmptyDiff')}</div>
                )
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Settings({
  o,
  blocked,
  save,
  disable,
  disableLabel,
  history,
  check,
  lint,
}: {
  o: BotMemoryOverview;
  blocked: boolean;
  save(body: UpdateBotMemorySettingsRequest): void;
  disable(): void;
  disableLabel: string;
  history(): void;
  check(): void;
  lint?: LintBotMemoryResult;
}) {
  const t = useMemoryText();
  const privateHintId = useId();
  const [root, setRoot] = useState(o.root ?? '');
  const [lines, setLines] = useState(String(o.maxIndexLines ?? ''));
  const [bytes, setBytes] = useState(String(o.maxIndexBytes ?? ''));
  const [storageError, setStorageError] = useState('');
  const ac = o.autoCompile;
  const scheduleMode = effectiveScheduleMode(ac);
  const weekdays = effectiveWeekdays(ac);
  const time = effectiveTime(ac);
  const timezone = effectiveTimeZone(ac);
  const approvalMode = effectiveApprovalMode(ac);
  const [timeDraft, setTimeDraft] = useState(time);
  useEffect(() => {
    setTimeDraft(time);
  }, [time]);
  const trimmedRoot = root.trim();
  const canSaveStorage = !!trimmedRoot && (
    trimmedRoot !== (o.root ?? '') ||
    lines !== String(o.maxIndexLines ?? '') ||
    bytes !== String(o.maxIndexBytes ?? '')
  );
  const intervals = [...new Set([15, 30, 60, 180, 360, 720, 1440, ac.intervalMinutes])].sort((a, b) => a - b);
  function updateAutoCompile(patch: Partial<BotMemoryAutoCompileConfig>) {
    save({ autoCompile: { ...ac, ...patch } });
  }
  function toggleWeekday(day: number) {
    const exists = weekdays.includes(day);
    if (exists && weekdays.length <= 1) return;
    const next = exists ? weekdays.filter((d) => d !== day) : [...weekdays, day].sort((a, b) => a - b);
    updateAutoCompile({ scheduleMode: 'weekly', weekdays: next, time, timezone });
  }
  return (
    <fieldset className="bm-mem-advanced" disabled={blocked}>
      <div className="bm-mem-schedule-group">
        <div className="bm-mem-row">
          <label>
            <input
              type="checkbox"
              role="switch"
              checked={ac.enabled}
              onChange={(e) => updateAutoCompile({ enabled: e.target.checked })}
            />
            {t('auto')}
          </label>
          {o.compiler?.available === false && <small>{t(reasonKey(o.compiler.unavailableReason))}</small>}
        </div>
        <div className="bm-mem-row">
          <span>{t('scheduleMode')}</span>
          <div className="bm-mem-segmented" role="group" aria-label={t('scheduleMode')}>
            {(['daily', 'weekly', 'interval'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={scheduleMode === mode}
                onClick={() => {
                  if (mode === scheduleMode) return;
                  if (mode === 'daily') {
                    updateAutoCompile({ scheduleMode: 'daily', time, timezone });
                  } else if (mode === 'weekly') {
                    updateAutoCompile({ scheduleMode: 'weekly', weekdays, time, timezone });
                  } else {
                    updateAutoCompile({ scheduleMode: 'interval', intervalMinutes: ac.intervalMinutes });
                  }
                }}
              >
                {t(mode === 'daily' ? 'scheduleDaily' : mode === 'weekly' ? 'scheduleWeekly' : 'scheduleInterval')}
              </button>
            ))}
          </div>
        </div>
        {scheduleMode === 'interval' ? (
          <div className="bm-mem-row">
            <span className="bm-mem-interval">
              <select
                aria-label={t('auto')}
                value={ac.intervalMinutes}
                onChange={(e) => updateAutoCompile({ intervalMinutes: Number(e.target.value) })}
              >
                {intervals.map((n) => (
                  <option key={n} value={n}>
                    {intervalLabel(n, t)}
                  </option>
                ))}
              </select>
            </span>
          </div>
        ) : (
          <>
            {scheduleMode === 'weekly' && (
              <div className="bm-mem-weekdays" role="group" aria-label={t('weekdays')}>
                {weekdayOrder.map((day) => {
                  const selected = weekdays.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => toggleWeekday(day)}
                    >
                      {t(`weekday.${day}`)}
                    </button>
                  );
                })}
                <small>{t('weekdaysMin')}</small>
              </div>
            )}
            <div className="bm-mem-time-row">
              <label>
                {t('scheduleTime')}
                <input
                  type="time"
                  value={timeDraft}
                  onChange={(e) => {
                    const next = e.target.value;
                    setTimeDraft(next);
                    if (isValidScheduleTime(next)) {
                      updateAutoCompile({ scheduleMode, time: next, timezone, ...(scheduleMode === 'weekly' ? { weekdays } : {}) });
                    }
                  }}
                />
              </label>
              <span>{t('scheduleTimezone', { tz: timezone })}</span>
            </div>
          </>
        )}
        <div className="bm-mem-row">
          <span>{t('approvalMode')}</span>
          <div className="bm-mem-approval-options" role="group" aria-label={t('approvalMode')}>
            {(['manual', 'auto'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={approvalMode === mode}
                onClick={() => {
                  if (mode !== approvalMode) updateAutoCompile({ approvalMode: mode });
                }}
              >
                {t(mode === 'manual' ? 'approvalManual' : 'approvalAuto')}
              </button>
            ))}
          </div>
        </div>
      </div>
      {o.traceSupported && (
        <div className="bm-mem-toggle-field">
          <label>
            <input
              type="checkbox"
              role="switch"
              checked={o.traceIncludePrivate}
              aria-describedby={privateHintId}
              onChange={(e) => save({ traceIncludePrivate: e.target.checked })}
            />
            {t('private')}
          </label>
          <small id={privateHintId} className="bm-mem-field-hint">{t('privateHint')}</small>
        </div>
      )}
      <details>
        <summary>{t('custom')}</summary>
        <div className="bm-mem-root-row">
          <span>{t('currentRoot')}</span>
          <code>{o.root}</code>
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(o.root ?? '');
                toast(t('copied'));
              } catch {
                toast(t('copyError'), { kind: 'error' });
              }
            }}
          >
            {t('copy')}
          </button>
        </div>
        <form
          className="bm-mem-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!canSaveStorage) return;
            const validated = validateStorageSettings({
              root,
              maxIndexLines: lines,
              maxIndexBytes: bytes,
            });
            if (!validated.ok) {
              const msg =
                validated.field === 'root'
                  ? t('error.invalid_path')
                  : validated.field === 'maxIndexLines'
                    ? `${t('lines')}: 1–${WIKI_L1_HARD_MAX_LINES}`
                    : `${t('bytes')}: 1024–${WIKI_L1_HARD_MAX_BYTES}`;
              setStorageError(msg);
              return;
            }
            setStorageError('');
            save({ compiledWiki: validated.value });
          }}
        >
          <label>
            {t('root')}
            <input
              required
              value={root}
              onChange={(e) => {
                setRoot(e.target.value);
                setStorageError('');
              }}
            />
          </label>
          <label>
            {t('lines')}
            <input
              type="number"
              min={1}
              max={WIKI_L1_HARD_MAX_LINES}
              value={lines}
              data-input="memorySettingsMaxLines"
              onChange={(e) => {
                setLines(e.target.value);
                setStorageError('');
              }}
            />
          </label>
          <label>
            {t('bytes')}
            <input
              type="number"
              min={1024}
              max={WIKI_L1_HARD_MAX_BYTES}
              value={bytes}
              onChange={(e) => {
                setBytes(e.target.value);
                setStorageError('');
              }}
            />
          </label>
          <button type="submit" disabled={!canSaveStorage}>{t('save')}</button>
        </form>
        {storageError && (
          <div className="bm-mem-error" role="alert">
            {storageError}
          </div>
        )}
      </details>
      <div className="bm-mem-row">
        <button onClick={history}>{t('history')}</button>
        <button onClick={check}>{t('lint')}</button>
        {o.source === 'bot' ? (
          <button className="bm-mem-danger" disabled={o.compiler?.status === 'running'} onClick={disable}>
            {t(disableLabel)}
          </button>
        ) : (
          t('global')
        )}
      </div>
      {lint && (
        <div role="status">
          {lint.passed
            ? t('pass', { n: lint.warnings.length })
            : t('fail', { n: lint.errors.length, m: lint.warnings.length })}
          {[...lint.errors, ...lint.warnings].map((issue, i) => (
            <div key={i}>
              {issue.file} {issue.message}
            </div>
          ))}
        </div>
      )}
    </fieldset>
  );
}
