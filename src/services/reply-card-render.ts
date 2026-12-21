import type { CardUsageSnapshot } from '../im/lark/md-card.js';
import { truncateUtf16WellFormed } from '../utils/unicode.js';
import { normalizeReplyFooter, type ReplyFooterPreferences } from './reply-footer.js';

/** Display decisions and measured timing are separate from native usage facts. */
export interface ReplyCardPresentation {
  footerPreferences: ReplyFooterPreferences;
  /** 仅在开启时冻结 Botmux 会话短 ID，不依赖卡片操作菜单。 */
  shortSessionId?: string;
  /** 同一开关下冻结的会话名（手动改名或当前原生会话的 CLI 标题），已去除标记字符并限长。 */
  sessionName?: string;
  /** Host-selected, credential-free console entry, frozen for delivery retries. */
  consoleUrl?: string;
  timing?: ReplyCardTiming;
}
export interface ReplyCardTiming {
  executionDurationMs?: number;
  waitingDurationMs?: number;
  /** A normal send can occur before the native turn completes. */
  executionInProgress?: boolean;
}
/** Freeze this entire object for final-output retries. */
export interface ReplyCardRenderSnapshot extends ReplyCardPresentation {
  usage: CardUsageSnapshot;
}

export const REPLY_FOOTER_SESSION_NAME_MAX_CHARS = 40;

// 页脚是飞书 Markdown：会改变渲染的 ASCII 符号换成同形全角字符，名字照样可读但不会变成链接、@、加粗或代码。
const SESSION_NAME_INERT: Readonly<Record<string, string>> = {
  '\\': '＼', '`': '｀', '*': '＊', '_': '＿', '~': '～', '#': '＃', '|': '｜', '!': '！',
  '[': '［', ']': '］', '(': '（', ')': '）', '<': '＜', '>': '＞', '&': '＆', ':': '：',
};

/** 会话名只用于展示：去掉控制、格式字符（含页脚签名标记）和换行，转义 Markdown 后按字符限长。 */
export function normalizeReplyFooterSessionName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.slice(0, 1024).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]+/gu, ' ')
    .replace(/\s+/g, ' ').trim().replace(/[\\`*_~#|![\]()<>&:]/g, ch => SESSION_NAME_INERT[ch] ?? ch);
  if (!text) return undefined;
  const chars = Array.from(text);
  return chars.length > REPLY_FOOTER_SESSION_NAME_MAX_CHARS
    ? chars.slice(0, REPLY_FOOTER_SESSION_NAME_MAX_CHARS - 1).join('').trimEnd() + '…'
    : text;
}

export function replyFooterPresentation(
  footerPreferences: ReplyFooterPreferences, sessionId: unknown, sessionName?: unknown,
): ReplyCardPresentation {
  const presentation: ReplyCardPresentation = { footerPreferences };
  if (footerPreferences.replyFooterSession !== true) return presentation;
  if (typeof sessionId === 'string') {
    // 原始 ID 和 IPC 快照共用此入口，禁止控制字符、页脚标记和 Markdown 注入。
    const id = sessionId.trim();
    if (!/\p{Cc}/u.test(sessionId) && /^[\p{L}\p{N}\p{Extended_Pictographic}._:-]+$/u.test(id)) {
      presentation.shortSessionId = truncateUtf16WellFormed(id, 8);
    }
  }
  const name = normalizeReplyFooterSessionName(sessionName);
  if (name) presentation.sessionName = name;
  return presentation;
}

/** 页脚里会话名两侧的不可见定界符。名字清洗时已去掉全部格式字符，定界符不会出现在名字里；
 *  它与 4 个 U+2063 的页脚签名标记之间总隔着空格或括号，不会连成签名。 */
export const REPLY_FOOTER_SESSION_NAME_DELIMITER = '\u2063\u2063';
const SESSION_NAME_SEGMENT_RE = /(?<!\u2063)\u2063\u2063(?!\u2063)[^\u2063]+\u2063\u2063 \(sid: ([^)]*)\)/g;
const SESSION_NAME_SEGMENT_PROBE_RE = new RegExp(SESSION_NAME_SEGMENT_RE.source);

/** 页脚会话段：名字必须和短 ID 一起出现，出口兜底才能只凭格式把名字去掉。 */
export function replyFooterSessionSegment(sessionName: string | undefined, shortSessionId: string | undefined): string {
  if (!shortSessionId) return '';
  if (!sessionName || sessionName === shortSessionId) return `sid: ${shortSessionId}`;
  const d = REPLY_FOOTER_SESSION_NAME_DELIMITER;
  return `${d}${sessionName}${d} (sid: ${shortSessionId})`;
}

/** 出口兜底：卡片要发到本会话所在群和话题以外时，把页脚元素里的会话名去掉、只留短 ID。
 *  只改 element_id 为 botmux_reply_footer 的元素；不是卡片 JSON 的内容原样返回。 */
/** 只认带短 ID 的会话名标记；普通带签名的页脚（4 个 U+2063）不算。 */
export function hasReplyFooterSessionName(content: string): boolean {
  return SESSION_NAME_SEGMENT_PROBE_RE.test(content);
}

export function stripReplyFooterSessionName(content: string): string {
  if (!hasReplyFooterSessionName(content)) return content;
  let card: unknown;
  try { card = JSON.parse(content); } catch { return content; }
  let changed = false;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (record.element_id === 'botmux_reply_footer' && typeof record.content === 'string') {
      const next = record.content.replace(SESSION_NAME_SEGMENT_RE, (_m, id: string) => `sid: ${id}`);
      if (next !== record.content) { record.content = next; changed = true; }
    }
    for (const value of Object.values(record)) visit(value);
  };
  visit(card);
  return changed ? JSON.stringify(card) : content;
}

/** 卡片发出本会话所在话题时（别的群、群顶层、别的话题）只留短 ID，会话名不跟着出去。 */
export function withoutReplyFooterSessionName<T extends ReplyCardPresentation>(presentation: T): T {
  if (presentation.sessionName === undefined) return presentation;
  const { sessionName: _omitted, ...rest } = presentation;
  return rest as T;
}

/** A console entry is a URL, never a credential-bearing operation link. */
export function normalizeReplyConsoleUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\s()[\]<>"'`\\]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.search || url.hash) return undefined;
    return url.href;
  } catch { return undefined; }
}

export function normalizeReplyCardPresentation(value: unknown): ReplyCardPresentation {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const timing = raw.timing && typeof raw.timing === 'object' && !Array.isArray(raw.timing)
    ? raw.timing as Record<string, unknown> : {};
  const out: ReplyCardTiming = {};
  for (const key of ['executionDurationMs', 'waitingDurationMs'] as const) {
    const n = timing[key];
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) out[key] = n;
  }
  if (out.executionDurationMs !== undefined && timing.executionInProgress === true) out.executionInProgress = true;
  const consoleUrl = normalizeReplyConsoleUrl(raw.consoleUrl);
  return { ...replyFooterPresentation(normalizeReplyFooter(raw.footerPreferences), raw.shortSessionId, raw.sessionName),
    ...(consoleUrl ? { consoleUrl } : {}), ...(Object.keys(out).length ? { timing: out } : {}) };
}

/** Use only observed native starts/completions. Never count queue time as execution. */
export function measureReplyTiming(input: {
  startedAtMs?: number; receivedAtMs?: number; durationMs?: number; nowMs: number; completed: boolean;
}): ReplyCardTiming | undefined {
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const started = valid(input.startedAtMs) && input.startedAtMs <= input.nowMs ? input.startedAtMs : undefined;
  const duration = input.completed ? input.durationMs
    : valid(started) && started <= input.nowMs ? input.nowMs - started : undefined;
  const executionDurationMs = valid(duration) ? duration : undefined;
  const waiting = valid(started) && valid(input.receivedAtMs) ? started - input.receivedAtMs : undefined;
  const waitingDurationMs = valid(waiting) ? waiting : undefined;
  if (executionDurationMs === undefined && waitingDurationMs === undefined) return undefined;
  return { ...(executionDurationMs !== undefined ? { executionDurationMs, ...(!input.completed ? { executionInProgress: true } : {}) } : {}),
    ...(waitingDurationMs !== undefined ? { waitingDurationMs } : {}) };
}
