import type { CardUsageSnapshot } from '../im/lark/md-card.js';
import { truncateUtf16WellFormed } from '../utils/unicode.js';
import { normalizeReplyFooter, normalizeReplyFooterExtra, replyFooterTemplateRequirements, type ReplyFooterPreferences } from './reply-footer.js';

/** Display decisions and measured timing are separate from native usage facts. */
export interface ReplyCardPresentation {
  footerPreferences: ReplyFooterPreferences;
  /** 仅在开启时冻结 Botmux 会话短 ID，不依赖卡片操作菜单。 */
  shortSessionId?: string;
  /** 同一开关下冻结的会话名（手动改名或当前原生会话的 CLI 标题），已去除标记字符并限长。 */
  sessionName?: string;
  /** Host-selected, credential-free console entry, frozen for delivery retries. */
  consoleUrl?: string;
  /** Sanitized per-reply custom footer text (`botmux send --footer-extra`). */
  footerExtra?: string;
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
  remoteInterrupt?: boolean;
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

/** 页脚短 ID：原始 ID 和 IPC 快照共用此入口，禁止控制字符、页脚标记和 Markdown 注入。 */
export function replyFooterShortSessionId(sessionId: unknown): string | undefined {
  if (typeof sessionId !== 'string') return undefined;
  const id = sessionId.trim();
  if (/\p{Cc}/u.test(sessionId) || !/^[\p{L}\p{N}\p{Extended_Pictographic}._:-]+$/u.test(id)) return undefined;
  return truncateUtf16WellFormed(id, 8);
}

export function replyFooterPresentation(
  footerPreferences: ReplyFooterPreferences, sessionId: unknown, sessionName?: unknown,
): ReplyCardPresentation {
  const presentation: ReplyCardPresentation = { footerPreferences };
  const wantsSession = footerPreferences.replyFooterSession === true
    || replyFooterTemplateRequirements(footerPreferences.replyFooterTemplate).needsSession;
  if (!wantsSession) return presentation;
  const shortSessionId = replyFooterShortSessionId(sessionId);
  if (shortSessionId) presentation.shortSessionId = shortSessionId;
  const name = normalizeReplyFooterSessionName(sessionName);
  if (name) presentation.sessionName = name;
  return presentation;
}

/** 页脚里会话名两侧的不可见定界符。名字清洗时已去掉全部格式字符，定界符不会出现在名字里；
 *  它与 4 个 U+2063 的页脚签名标记之间总隔着空格，不会连成签名（只剩名字一段时也补一个空格）。
 *  右定界符后面直接跟 4 个以上 U+2063 的情况仍能认出，作为兜底。 */
export const REPLY_FOOTER_SESSION_NAME_DELIMITER = '\u2063\u2063';
// 名字两侧各 2 个 U+2063；名字里的 < > 已换成全角，不会跨出所在的 font 标签。
// 兼容旧格式「名字 (sid: 短ID)」：已发出的卡片再次更新时照样能去名。
// 只剩会话名一段时，名字和签名之间隔一个空格（见 md-card buildReplyCardFooter）；去名时连这个空格一起去掉，
// 结果和本来没有名字的页脚逐字节一致。
const SESSION_NAME_SEGMENT_RE = /( · )?(?:(?<!\u2063)|(?<!\u2063{5})(?<=\u2063{4}))\u2063\u2063(?!\u2063)[^\u2063<>]+\u2063\u2063(?: \(sid: ([^)]*)\)| (?=\u2063{4})|(?=\u2063{4}|[^\u2063]|$))/g;
const SESSION_NAME_SEGMENT_PROBE_RE = new RegExp(SESSION_NAME_SEGMENT_RE.source);
// Fail-closed net for the one shape the structural regex cannot split —
// adjacent duplicate placeholders (`{session}{session}` render as
// `⁣⁣name⁣⁣⁣⁣name⁣⁣`, four delimiters between names). It requires two or more
// directly-adjacent segments, so the deliberately-excluded long invisible
// prefix / carrier shapes (a single name after a 5+ U+2063 run) are untouched.
// The whole run is collapsed to one replacement instead of `sid: xsid: x`.
const RESIDUAL_SESSION_RUN_RE = /(?:( · | \| ))?\u2063\u2063[^⁣<>]+?\u2063\u2063(?:\u2063\u2063[^⁣<>]+?\u2063\u2063)+/g;
const RESIDUAL_SESSION_RUN_PROBE_RE = /\u2063\u2063[^⁣<>]+?\u2063\u2063(?:\u2063\u2063[^⁣<>]+?\u2063\u2063)+/;

/** 页脚会话段：有名字只显示名字，没有名字才显示短 ID。名字两侧带不可见定界符，
 *  出口兜底凭它把名字换回短 ID。没有短 ID（会话 ID 不合规）时整段不显示。 */
export function replyFooterSessionSegment(sessionName: string | undefined, shortSessionId: string | undefined): string {
  if (!shortSessionId) return '';
  if (!sessionName || sessionName === shortSessionId) return `sid: ${shortSessionId}`;
  const d = REPLY_FOOTER_SESSION_NAME_DELIMITER;
  return `${d}${sessionName}${d}`;
}

/** 早先打用途标记时会和会话名定界符连成一串，留下两种错位；换名和重新打标前先还原：
 *  - 只有会话名的页脚打过两次标，签名写了两遍（4 + 4 + 左定界符 2），还原成 4 + 2；
 *  - 名字在末尾时右定界符与标记（12–14 个）相连，再打一次标还会丢掉右定界符。两种都补回右定界符和间隔；
 *    14 个时可能是「2 + 12」或「丢了 2 剩 14」，按前者处理，重新打标会整段换掉标记，不受影响。 */
export function repairReplyFooterSessionName(content: string): string {
  return content
    .replace(/(?<!\u2063)\u2063{10}(?=[^\u2063<>\s][^\u2063<>]*\u2063\u2063(?!\u2063))/g, '\u2063'.repeat(6))
    .replace(/((?<!\u2063)(?:\u2063{4})?\u2063\u2063[^\u2063<>\s][^\u2063<>]*)(\u2063{12,16})(?!\u2063)/g, (_m, name: string, run: string) =>
      `${name}${REPLY_FOOTER_SESSION_NAME_DELIMITER} ${run.length >= 14 ? run.slice(2) : run}`);
}

/** 只认带定界符的会话名段；普通带签名的页脚（4 个 U+2063）不算。
 *  残余 run 探针覆盖结构正则拆不开的紧邻重复段，避免门控误判为「无名字」而放行。 */
export function hasReplyFooterSessionName(content: string): boolean {
  return SESSION_NAME_SEGMENT_PROBE_RE.test(content) || RESIDUAL_SESSION_RUN_PROBE_RE.test(content);
}

/** 出口兜底：卡片要发到本会话所在群和话题以外时，把页脚元素里的会话名换成短 ID
 *  （旧格式自带短 ID；新格式用调用方给的 fallbackShortSessionId，没给就连同前面的分隔符整段去掉）。
 *  只改 element_id 为 botmux_reply_footer 的元素；不是卡片 JSON 的内容原样返回。 */
export function stripReplyFooterSessionName(content: string, fallbackShortSessionId?: string): string {
  if (!hasReplyFooterSessionName(content)) return content;
  let card: unknown;
  try { card = JSON.parse(content); } catch { return content; }
  let changed = false;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (record.element_id === 'botmux_reply_footer' && typeof record.content === 'string') {
      const shortId = fallbackShortSessionId;
      // Order matters: first repair carrier/delimiter mis-linking from older
      // stamps (#6000), then collapse adjacent duplicate runs (`{session}{session}`)
      // before the structural regex — otherwise it can mis-split the four
      // delimiters between adjacent names together with a moved carrier and eat
      // carrier characters. The run pass only matches >=2 directly-adjacent
      // segments, so single-name/long-prefix shapes reach the structural pass.
      const next = repairReplyFooterSessionName(record.content)
        .replace(RESIDUAL_SESSION_RUN_RE, (_m, sep: string | undefined) =>
          (shortId ? `${sep ?? ''}sid: ${shortId}` : ''))
        .replace(SESSION_NAME_SEGMENT_RE, (_m, sep: string | undefined, id: string | undefined) => {
          const resolvedId = id ?? shortId;
          return resolvedId ? `${sep ?? ''}sid: ${resolvedId}` : '';
        });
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
  const footerExtra = normalizeReplyFooterExtra(raw.footerExtra);
  return { ...replyFooterPresentation(normalizeReplyFooter(raw.footerPreferences), raw.shortSessionId, raw.sessionName),
    ...(consoleUrl ? { consoleUrl } : {}),
    ...(footerExtra ? { footerExtra } : {}),
    ...(Object.keys(out).length ? { timing: out } : {}) };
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
