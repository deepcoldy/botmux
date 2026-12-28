import type { CardUsageSnapshot } from '../im/lark/md-card.js';
import type { GroupContextSharingStatus } from './group-context-settings-store.js';
import { truncateUtf16WellFormed } from '../utils/unicode.js';
import { normalizeReplyFooter, normalizeReplyFooterExtra, replyFooterTemplateRequirements, type ReplyFooterPreferences } from './reply-footer.js';

/** Display decisions and measured timing are separate from native usage facts. */
export interface ReplyCardPresentation {
  footerPreferences: ReplyFooterPreferences;
  /** 仅在开启时冻结 Botmux 会话短 ID，不依赖卡片操作菜单。 */
  shortSessionId?: string;
  /** 同一开关下冻结的会话名（手动改名或当前原生会话的 CLI 标题），已去除标记字符并限长。 */
  sessionName?: string;
  /** 本机器人在本群的上下文共享状态；私聊和发往别处的卡片不带。 */
  contextSharing?: GroupContextSharingStatus;
  /** Host-selected, credential-free console entry, frozen for delivery retries. */
  consoleUrl?: string;
  /** Host-selected, credential-free Data Insights trajectory deep link for this session. */
  traceUrl?: string;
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
// 末尾一组是名字后面的分隔符（精简页脚里名字在最前，后面可能直接是「 ·」加签名），去掉整段时用。
// 兼容旧格式「名字 (sid: 短ID)」：已发出的卡片再次更新时照样能去名。
// 只剩会话名一段时，名字和签名之间隔一个空格（见 md-card buildReplyCardFooter）；去名时连这个空格一起去掉，
// 结果和本来没有名字的页脚逐字节一致。
const SESSION_NAME_SEGMENT_RE = /( · )?(?:(?<!\u2063)|(?<!\u2063{5})(?<=\u2063{4}))\u2063\u2063(?!\u2063)[^\u2063<>]+\u2063\u2063(?: \(sid: ([^)]*)\)| (?=\u2063{4})|(?=\u2063{4}|[^\u2063]|$))( · | ·(?=\u2063{4}(?!\u2063)))?/g;
const SESSION_NAME_SEGMENT_PROBE_RE = new RegExp(SESSION_NAME_SEGMENT_RE.source);
// Fail-closed net for the one shape the structural regex cannot split —
// adjacent duplicate placeholders (`{session}{session}` render as
// `⁣⁣name⁣⁣⁣⁣name⁣⁣`, four delimiters between names). It requires two or more
// directly-adjacent segments, so the deliberately-excluded long invisible
// prefix / carrier shapes (a single name after a 5+ U+2063 run) are untouched.
// The whole run is collapsed to one replacement instead of `sid: xsid: x`.
const RESIDUAL_SESSION_RUN_RE = /(?:( · | \| ))?\u2063\u2063(?!\s)[^⁣<>]+?\u2063\u2063(?:\u2063\u2063(?!\s)[^⁣<>]+?\u2063\u2063)+/g;
const RESIDUAL_SESSION_RUN_PROBE_RE = /\u2063\u2063(?!\s)[^⁣<>]+?\u2063\u2063(?:\u2063\u2063(?!\s)[^⁣<>]+?\u2063\u2063)+/;

const sidSegment = (shortSessionId: string) => `sid: ${shortSessionId}`;

/** 页脚会话段：有名字只显示名字，没有名字才显示短 ID。名字两侧带不可见定界符，
 *  出口兜底凭它把名字换回短 ID。没有短 ID（会话 ID 不合规）时整段不显示。 */
export function replyFooterSessionSegment(sessionName: string | undefined, shortSessionId: string | undefined): string {
  if (!shortSessionId) return '';
  if (!sessionName || sessionName === shortSessionId) return sidSegment(shortSessionId);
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
 *  （旧格式自带短 ID；新格式用调用方给的 fallbackShortSessionId，没给就连同一侧的分隔符整段去掉，签名标记保留）。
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
      // Order: repair carrier/delimiter mis-linking (#6000), then collapse
      // adjacent duplicate runs (`{session}{session}`) before the structural
      // regex (which can mis-split their fused delimiters with a moved carrier).
      // The non-whitespace name guard keeps this off the footer separator /
      // signature-marker / timing bridge. Single-name shapes reach the
      // structural pass (master #6008 after-capture).
      const next = repairReplyFooterSessionName(record.content)
        .replace(RESIDUAL_SESSION_RUN_RE, (_m, sep: string | undefined) =>
          (shortId ? `${sep ?? ''}${sidSegment(shortId)}` : ''))
        .replace(SESSION_NAME_SEGMENT_RE, (_m, sep: string | undefined, id: string | undefined, after: string | undefined) => {
          const resolvedId = id ?? shortId;
          if (resolvedId) return `${sep ?? ''}${sidSegment(resolvedId)}${after ?? ''}`;
          return sep && after ? after : '';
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

/** 卡片发到别的群或私聊时去掉本群的上下文共享状态。 */
export function withoutReplyFooterContextSharing<T extends ReplyCardPresentation>(presentation: T): T {
  if (presentation.contextSharing === undefined) return presentation;
  const { contextSharing: _omitted, ...rest } = presentation;
  return rest as T;
}

/** 精简页脚的时长写法：'<1s'，或按 h/m/s 顺序拼接的整数单位。 */
export function compactReplyDuration(ms: number): string {
  if (ms > 0 && ms < 1000) return '<1s';
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  return (hours ? hours + 'h' : '') + (minutes ? minutes + 'm' : '')
    + (seconds || !total ? seconds + 's' : '');
}

const COMPACT_TIMING_SYMBOL = { waiting: '⏳', execution: '⏱' } as const;
type CompactTimingKind = keyof typeof COMPACT_TIMING_SYMBOL;

/** 精简页脚的计时段：等待 ⏳、执行 ⏱。 */
export function compactReplyTimingSegment(kind: CompactTimingKind, ms: number): string {
  return `${COMPACT_TIMING_SYMBOL[kind]} ${compactReplyDuration(ms)}`;
}

/** 反解出毫秒再用生成端重写一遍，写法一致才算；「Queued」「90s」这类生成端写不出来的都不算。 */
function isCompactReplyDuration(text: string): boolean {
  if (text === compactReplyDuration(1)) return true;
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(text);
  if (!match) return false;
  const [hours, minutes, seconds] = match.slice(1).map(value => Number(value ?? 0));
  return compactReplyDuration((hours * 3600 + minutes * 60 + seconds) * 1000) === text;
}

// 页脚只有一行，带换行的一律不认。
const LINE_BREAK_RE = /[\r\n\u2028\u2029]/;

/** 从行首取一段：匹配且内容合规，并且后面是行尾或「 · 」加下一段，才返回剩余文字。 */
function takeFooterSegment(line: string, pattern: RegExp, valid: (value: string) => boolean = () => true): string | undefined {
  const match = pattern.exec(line);
  if (!match || !valid(match[1])) return undefined;
  const rest = line.slice(match[0].length);
  if (!rest.trim()) return '';
  const separator = /^ +· +(?=\S)/.exec(rest);
  return separator ? rest.slice(separator[0].length) : undefined;
}

const takeSessionName = (line: string) => takeFooterSegment(line, /^\u2063\u2063([^\u2063<>]+)\u2063\u2063(?!\u2063)/,
  name => normalizeReplyFooterSessionName(name) === name);
const takeShortSessionId = (line: string) =>
  takeFooterSegment(line, /^sid:\s*([^\s·]+)/, id => replyFooterShortSessionId(id) === id);
const takeSession = (line: string) => takeSessionName(line) ?? takeShortSessionId(line);
// 早先的卡片名字在末尾时，右定界符和用途标记连成一串一起被剥掉，只剩左定界符；只在计时之后的行尾认。
const takeTrailingOpenSessionName = (line: string) => takeFooterSegment(line, /^\u2063\u2063([^\u2063<>]+)$/,
  name => normalizeReplyFooterSessionName(name) === name);
const takeTiming = (line: string, kind: CompactTimingKind) =>
  takeFooterSegment(line, new RegExp(`^${COMPACT_TIMING_SYMBOL[kind]}\\s*([^\\s·]+)`), isCompactReplyDuration);

const RECIPIENT_AT = String.raw`<at\s+id=(?:"[^"]+"|'[^']+'|[^\s>]+)\s*></at>`;
const LABELED_RECIPIENTS_RE = new RegExp(String.raw`^(?:发送给：|Sent to:)\s*(?:${RECIPIENT_AT}|@\S+)(?:\s+(?:${RECIPIENT_AT}|@\S+))*$`, 'i');
// 精简页脚的收件人没有「发送给」，只认 <at> 标签；裸的 @名字 分不清是不是正文，不认。
const BARE_RECIPIENTS_RE = new RegExp(String.raw`^${RECIPIENT_AT}(?:\s+${RECIPIENT_AT})*$`, 'i');

/** 带「发送给 / Sent to」的收件人段。 */
export function isLabeledReplyFooterRecipients(text: string): boolean {
  return LABELED_RECIPIENTS_RE.test(text);
}

/** 行首是带定界符的会话名段。定界符只有页脚生成端会写，单凭它就能认定这一行是页脚；带换行的不认。 */
export function startsWithReplyFooterSessionName(line: string): boolean {
  return !LINE_BREAK_RE.test(line.trim()) && takeSessionName(line.trimStart()) !== undefined;
}

// 精简页脚里短 ID 后面的用量和模型段，写法见 md-card 的 cardUsageFooterSegment、cardUsageRuntimeSegment，按生成顺序排列。
const PERCENT = String.raw`(?:100|\d{1,2})%`;
const TOKENS = String.raw`\d+(?:\.\d)?[KMB]?`;
const CONTEXT_USAGE_RE = new RegExp(`^(?:上下文|Context) ${TOKENS}(?:/${TOKENS})?(?: \\(${PERCENT}\\))?`);
// 推理强度只认各 CLI 目录的已知档位（Qoder 的 auto/ultracode 也在内；精简页脚把 medium→med、minimal→min）；
// 词尾边界防止 ultra 抢先匹配 ultracode 这类前缀。分不清档位的正文加粗仍整行保留。
const EFFORT = '(?:ultracode|auto|none|off|min|low|med|high|xhigh|max|ultra)(?:（已选）|（最近执行）| \\(selected\\)| \\(last run\\))?(?![\\p{L}\\p{N}])';
const AFTER_CONTEXT_USAGE = [
  new RegExp(`^5h ${PERCENT}`),
  new RegExp(`^7d ${PERCENT}`),
  /^\d+\.\d{2} credits/,
  /^(?:<[$¥]0\.01|[$¥]\d+\.\d{2}[KMB]?)/,
  // 「**模型名** med」（中间是不换行空格，可带 Standard / Max 规格）或「**显示名** (Med)」；名字里的普通空格已换成不换行空格。
  // strongRuntimeLabel 会把模型名末尾的标点（含 [1m] 转义后的 \]）移到加粗闭框之外，所以 ** 与强度之间允许一小段这种标点尾，
  // 且只认标点（\p{P}），不会把后面的中文正文跨段吞进来。
  new RegExp(`^\\*\\*(?:[^*\\\\ ]|\\\\.)+\\*\\*(?:\\\\[\\p{P}]|[\\p{P}]){0,8}?(?:\\u00a0(?:(?:Standard|Max) · )?${EFFORT}| \\(${EFFORT}\\))`, 'iu'),
];

// 写法见 i18n 的 card.context_sharing.*。新文案是「漏读提示：…」/「Missed-msg hint: …」；
// 历史已发卡片仍是「上下文共享：…」/「Context sharing: …」，两种都必须识别，旧页脚解析不能退化。
const CONTEXT_SHARING_RE = /^(?:漏读提示：(?:开（禁查历史）|开|关)|上下文共享：(?:开（严格）|开|关)|Missed-msg hint: (?:on \(no history\)|on|off)|Context sharing: (?:on \(strict\)|on|off))/;

/** 签名标记丢失时的兜底识别：整行必须能按生成顺序逐段认出来——会话段（精简在最前，标准在计时之后）、
 *  短 ID 后面的用量和模型、等待、执行、收件人，且至少有会话段或计时。各段用生成端同一套写法校验；
 *  有一段认不出（正文、自定义扩展段等）就整行当正文保留。行首是带定界符的会话名时不走这里，
 *  由 startsWithReplyFooterSessionName 单独认定。 */
export function isUnsignedReplyFooterLine(text: string): boolean {
  let rest = text.trim();
  if (LINE_BREAK_RE.test(rest)) return false;
  let recognized = false;
  const take = (next: string | undefined): boolean => {
    if (next === undefined) return false;
    rest = next;
    recognized = true;
    return true;
  };
  const sessionFirst = take(takeSession(rest));
  if (sessionFirst && take(takeFooterSegment(rest, CONTEXT_USAGE_RE))) {
    for (const segment of AFTER_CONTEXT_USAGE) take(takeFooterSegment(rest, segment));
  }
  take(takeTiming(rest, 'waiting'));
  take(takeTiming(rest, 'execution'));
  if (!sessionFirst) take(takeSession(rest) ?? (recognized ? takeTrailingOpenSessionName(rest) : undefined));
  // 状态段本身不足以认定页脚，只在前面已认出页脚段时跳过。
  if (recognized) take(takeFooterSegment(rest, CONTEXT_SHARING_RE));
  return recognized && (!rest || BARE_RECIPIENTS_RE.test(rest));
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

const CREDENTIAL_HASH_PARAMS = new Set(['t', 'token', 'auth', 'secret', 'key', 'password', 'access_token', 'api_key']);

/** A trajectory deep link points to the credential-free SSO `#/insights` view. */
export function normalizeReplyTraceUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\s()[\]<>"'`\\]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search) return undefined;
    if (url.pathname !== '/') return undefined;
    if (url.hash !== '#/insights' && !url.hash.startsWith('#/insights?')) return undefined;
    const qIdx = url.hash.indexOf('?');
    if (qIdx >= 0) {
      const hashParams = new URLSearchParams(url.hash.slice(qIdx + 1));
      for (const k of hashParams.keys()) {
        if (CREDENTIAL_HASH_PARAMS.has(k.toLowerCase())) return undefined;
      }
    }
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
  const traceUrl = normalizeReplyTraceUrl(raw.traceUrl);
  const footerExtra = normalizeReplyFooterExtra(raw.footerExtra);
  const contextSharing = (['on', 'strict', 'off'] as const).find(status => status === raw.contextSharing);
  return { ...replyFooterPresentation(normalizeReplyFooter(raw.footerPreferences), raw.shortSessionId, raw.sessionName),
    ...(consoleUrl ? { consoleUrl } : {}),
    ...(traceUrl ? { traceUrl } : {}),
    ...(footerExtra ? { footerExtra } : {}),
    ...(contextSharing ? { contextSharing } : {}),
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
