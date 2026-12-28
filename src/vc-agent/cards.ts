import type { VcMeetingRef } from './types.js';
import type { VcMeetingConsumerAgentConfig } from '../bot-registry.js';
import type { VcMeetingConsumerProfileConfig } from '../types.js';

export type VcMeetingConfirmCardStatus = 'pending' | 'started' | 'declined' | 'expired' | 'failed';
export type VcMeetingConsumerCardStatus = 'pending' | 'processing' | 'listenOnly' | 'agent' | 'expired' | 'failed';
export type VcMeetingConsumerRecoveryCardStatus = 'pending' | 'recovered' | 'abandoned' | 'failed';
export type VcMeetingListenerRejoinCardStatus = 'pending' | 'rejoined' | 'expired' | 'failed';
export type VcMeetingOutputReviewCardStatus =
  | 'pending'
  | 'processing'
  | 'sentText'
  | 'sentVoice'
  | 'rejected'
  | 'expired'
  | 'superseded'
  | 'failed';
export type VcMeetingOutputChannel = 'text' | 'voice';

export interface VcMeetingConfirmCardInput {
  status: VcMeetingConfirmCardStatus;
  meeting: VcMeetingRef;
  targetOpenId: string;
  nonce: string;
  listenerChatId?: string;
  error?: string;
}

interface VcMeetingConsumerCardBaseInput {
  status: VcMeetingConsumerCardStatus;
  meeting: VcMeetingRef;
  nonce: string;
  syncIntervalMs?: number;
  stagedIntervalMs?: number;
  error?: string;
}

export interface VcMeetingLegacyConsumerCardInput extends VcMeetingConsumerCardBaseInput {
  /** Omitted by existing callers; the absent discriminator is the legacy branch. */
  selectionMode?: 'legacy';
  candidates: VcMeetingConsumerAgentConfig[];
  defaultMode: 'listenOnly' | 'agent';
  defaultAgentAppId?: string;
  selectedAgentAppId?: string;
  selectedAgentLabel?: string;
  // 暂存态（pending 状态下已选但未确认的组合）：下拉只暂存，点"确认"才生效。
  stagedMode?: 'agent' | 'listenOnly';
  stagedAgentAppId?: string;
  stagedAgentLabel?: string;
}

export type VcMeetingConsumerProfileActivationStatus = 'activating' | 'active' | 'failed';

export interface VcMeetingConsumerProfileCardItem extends VcMeetingConsumerProfileConfig {
  activationStatus?: VcMeetingConsumerProfileActivationStatus;
  activationError?: string;
  /** Late-disabled retirement failed; entry stays non-deliverable until retried. */
  removalPending?: boolean;
  /** Separate member-retirement failure reason, kept apart from activationError. */
  retirementError?: string;
  /** 绑定 agent 的展示名（bot 真名），缺省回退 agentAppId。 */
  agentLabel?: string;
}

export interface VcMeetingProfileConsumerCardInput extends VcMeetingConsumerCardBaseInput {
  selectionMode: 'profiles';
  profiles: VcMeetingConsumerProfileCardItem[];
  defaultMode: 'listenOnly' | 'agents';
  defaultConsumerIds?: string[];
  /** Current committed selection, used when reopening a profile card. */
  selectedProfileIds?: string[];
  /** undefined = no staged edit; [] = explicitly staged listen-only. */
  stagedSelectedProfileIds?: string[];
}

export type VcMeetingConsumerCardInput =
  | VcMeetingLegacyConsumerCardInput
  | VcMeetingProfileConsumerCardInput;

export interface VcMeetingOutputReviewCardInput {
  status: VcMeetingOutputReviewCardStatus;
  meeting: VcMeetingRef;
  channel: VcMeetingOutputChannel;
  requestId: string;
  nonce: string;
  agentLabel?: string;
  content: string;
  contentItems?: string[];
  reason?: string;
  fallbackText?: string;
  fallbackTextItems?: string[];
  textOutputAvailable?: boolean;
  error?: string;
}

export interface VcMeetingConsumerRecoveryCardInput {
  status: VcMeetingConsumerRecoveryCardStatus;
  meeting: VcMeetingRef;
  nonce: string;
  memberEpoch: number;
  /** P1 profile stream identity. Legacy single-consumer cards omit it. */
  memberId?: string;
  memberLabel?: string;
  missingItemVersionKey?: string;
  error?: string;
}

export interface VcMeetingListenerRejoinCardInput {
  status: VcMeetingListenerRejoinCardStatus;
  meeting: VcMeetingRef;
  nonce: string;
  error?: string;
}

const MAX_MEETING_TOPIC_CHARS = 200;
const MAX_MEETING_ID_CHARS = 128;
const MAX_MEETING_NO_CHARS = 64;
const MAX_AGENT_LABEL_CHARS = 120;
const MAX_ERROR_CHARS = 400;
const MAX_REASON_CHARS = 400;
const MAX_CONTENT_CHARS = 2_000;
const MAX_CONTENT_ITEMS = 20;
const MAX_CONTENT_ITEM_CHARS = 400;
const MAX_LEGACY_CANDIDATES = 50;
const MAX_CONSUMER_PROFILES = 40;
const MAX_CARD_JSON_BYTES = 28_000;
const MIN_SYNC_INTERVAL_MS = 1_000;
const MAX_SYNC_INTERVAL_MS = 3_600_000;
const PRESET_SYNC_INTERVAL_MS = new Set([15_000, 30_000, 60_000, 90_000]);
const REDACTED_PLACEHOLDER = '[REDACTED]';
// Internal token used while sequential redaction rules run, so a later rule
// cannot re-match the rendered [REDACTED] placeholder and leave a dangling
// bracket; restored to REDACTED_PLACEHOLDER as the final step.
const REDACT_SENTINEL = '__BOTMUX_REDACTED_9f3a7c__';
const MISSING_BINDING_NOTICE = '**提示**：绑定上下文缺失，已隐藏操作按钮。';

// Shared credential field names for the JSON and quoted key-value regexes.
// Covers snake_case (Feishu/SDK logs) and camelCase; the linear bare key-value
// regex below lists the same names explicitly.
const SENSITIVE_KEY_ALTERNATION = [
  'app_secret', 'client_secret', 'access_token', 'refresh_token', 'id_token',
  'tenant_access_token', 'user_access_token', 'api_key', 'apikey', 'secret_key',
  'secret', 'token', 'password', 'passwd', 'private_key', 'cookie',
  'authorization', 'session_key',
  // Query/header-style names that may appear without a quoted JSON key.
  'pwd', 'sig', 'signature', 'auth', 'credential',
  'appSecret', 'clientSecret', 'accessToken', 'refreshToken', 'idToken',
  'tenantAccessToken', 'userAccessToken', 'apiKey', 'secretKey', 'sessionKey',
  'privateKey',
].join('|');

function asSafeString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asSafeArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function stripLoneSurrogates(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += text[i];
  }
  return out;
}

function stripUnsafeControls(text: string, opts?: { singleLine?: boolean }): string {
  let clean = stripLoneSurrogates(text)
    // Remove ASCII C0/C1 controls (except \t \n \r) and Unicode BiDi controls.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  if (opts?.singleLine) {
    clean = clean.replace(/[\r\n\t\u2028\u2029]+/g, ' ');
  } else {
    clean = clean.replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n');
  }
  return clean;
}

function defangUrls(text: string): string {
  return text
    .replace(/\b(https?|lark|feishu|ftp|ftps|ws|wss|file|ssh|git):\/\//gi, '$1[:]//')
    // mailto:/tel: 等无 "//" 的协议必须放在无斜杠分支，否则上一条永远匹配不到。
    .replace(/\b(javascript|vbscript|data|file|blob|about|mailto|tel):/gi, '$1[:]');
}

function escapeMdLineBlocks(text: string): string {
  return text
    .split('\n')
    .map((line) => line
      // ATX heading at line start
      .replace(/^([ \t]{0,3})(#{1,6})(?=\s|$)/, '$1\\$2')
      // Setext underline: a line made solely of '=' or '-' (1+ chars), which
      // markdown-it treats as an H1/H2 underline. Must run before the
      // thematic-break rule because a 1-2 char underline is not a thematic break.
      .replace(/^([ \t]{0,3})([-=]+)[ \t]*$/, '$1\\$2')
      // Thematic break / spaced setext underline (---, - - -)
      .replace(/^([ \t]{0,3})([-=])(?=[ \t]*(?:\2[ \t]*){2,}$)/, '$1\\$2')
      // Unordered list markers (- / +) at line start (does not touch mid-word hyphens)
      .replace(/^([ \t]{0,3})([-+])(?=[ \t]+|$)/, '$1\\$2')
      // Ordered list markers (1. / 1)) at line start
      .replace(/^([ \t]{0,3})(\d{1,9})([.)])(?=[ \t]+)/, '$1$2\\$3'))
    .join('\n');
}

function escapeMd(text: string | undefined, opts?: { singleLine?: boolean }): string {
  const escaped = stripUnsafeControls(asSafeString(text), opts)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\*/g, '\\*')
    .replace(/_/g, '\\_')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/~/g, '\\~')
    .replace(/\|/g, '\\|');
  return defangUrls(escapeMdLineBlocks(escaped));
}

function escapeMdPreservingRedacted(text: string, opts?: { singleLine?: boolean }): string {
  if (!text.includes(REDACTED_PLACEHOLDER)) {
    return escapeMd(text, opts);
  }
  return text
    .split(REDACTED_PLACEHOLDER)
    .map(part => escapeMd(part, opts))
    .join(REDACTED_PLACEHOLDER);
}

function formatInlineCode(raw: unknown, maxLen?: number): string {
  let clean = stripUnsafeControls(asSafeString(raw), { singleLine: true });
  if (typeof maxLen === 'number') {
    clean = truncateCardText(clean, maxLen);
  }
  clean = defangUrls(clean)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  let maxRun = 0;
  let run = 0;
  for (let i = 0; i < clean.length; i++) {
    if (clean.charCodeAt(i) === 96) {
      run += 1;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsPad = clean.startsWith('`')
    || clean.endsWith('`')
    || (clean.startsWith(' ') && clean.endsWith(' ') && clean.trim().length > 0);
  return needsPad ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`;
}

function sanitizePlainText(value: unknown, maxLen?: number): string {
  const clean = stripUnsafeControls(asSafeString(value), { singleLine: true });
  return typeof maxLen === 'number' ? truncateCardText(clean, maxLen) : clean;
}

function redactPemPrivateKeys(text: string): string {
  const startMarker = '-----BEGIN ';
  const keySuffix = 'PRIVATE KEY-----';
  let result = '';
  let cursor = 0;
  while (cursor < text.length) {
    const startIdx = text.indexOf(startMarker, cursor);
    if (startIdx === -1) {
      result += text.slice(cursor);
      break;
    }
    const headerEnd = text.indexOf('-----', startIdx + startMarker.length);
    if (headerEnd === -1 || headerEnd - startIdx > 80) {
      result += text.slice(cursor, startIdx + startMarker.length);
      cursor = startIdx + startMarker.length;
      continue;
    }
    const header = text.slice(startIdx, headerEnd + 5);
    if (!header.endsWith(keySuffix)) {
      result += text.slice(cursor, headerEnd + 5);
      cursor = headerEnd + 5;
      continue;
    }
    result += text.slice(cursor, startIdx) + REDACT_SENTINEL;
    const endMarker = header.replace('-----BEGIN ', '-----END ');
    const endIdx = text.indexOf(endMarker, headerEnd + 5);
    if (endIdx !== -1) {
      cursor = endIdx + endMarker.length;
      continue;
    }
    // Truncated PEM without END marker: consume contiguous base64/whitespace
    // body lines. The final body line (or a truncated one) may be shorter than
    // 16 chars, so accept any non-empty base64-alphabet line; fail closed
    // rather than leave key material after the placeholder.
    let scan = headerEnd + 5;
    while (scan < text.length) {
      const nl = text.indexOf('\n', scan);
      const lineEnd = nl === -1 ? text.length : nl;
      const line = text.slice(scan, lineEnd).trim();
      if (line.length > 0 && !/^[A-Za-z0-9+/=]+$/.test(line)) {
        break;
      }
      scan = nl === -1 ? text.length : nl + 1;
    }
    cursor = scan;
  }
  return result;
}

function redactCardSecrets(text: string): string {
  if (!text) return '';
  let out = redactPemPrivateKeys(text);
  // HTTP Cookie / Set-Cookie headers
  out = out.replace(/\b((?:set-)?cookie)\s*:\s*[^\r\n]+/gi, `$1: ${REDACT_SENTINEL}`);
  // Authorization / Proxy-Authorization / X-Api-Key headers. Header values can
  // carry several parameters (e.g. Digest username=..., response=...); redact
  // the whole value up to end of line instead of only the first token.
  out = out.replace(
    /\b((?:proxy-)?authorization|x-api-key)\s*:\s*[^\r\n]*/gi,
    `$1: ${REDACT_SENTINEL}`,
  );
  // Standalone Bearer / Basic credentials
  out = out.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACT_SENTINEL}`);
  // Embedded URL credentials (scheme://user:pass@host)
  out = out.replace(
    /\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^\s/@:]+):([^\s/@]+)@/gi,
    `$1${REDACT_SENTINEL}@`,
  );

  const keyAlt = SENSITIVE_KEY_ALTERNATION;
  // Sensitive URL query parameters.
  const queryRe = new RegExp(
    String.raw`([?&](?:${keyAlt})=)[^&\s#'"<>)]+`,
    'gi',
  );
  out = out.replace(queryRe, `$1${REDACT_SENTINEL}`);
  // JSON-shaped sensitive fields. Delimiter-aware and linear: the escape
  // branch starts with a backslash while the ordinary-char branch excludes
  // backslash, so the alternatives never overlap (no exponential backtracking
  // on an unterminated value full of backslashes).
  const jsonSensitiveRe = new RegExp(
    String.raw`((["'])(?:${keyAlt})\2\s*:\s*(["']))(?:\\.|(?!\3)[^\\\r\n])*\3`,
    'gi',
  );
  out = out.replace(jsonSensitiveRe, `$1${REDACT_SENTINEL}$3`);
  // Quoted key-value sensitive fields (k="v" / k='v'), same linear structure.
  const quotedKvRe = new RegExp(
    String.raw`\b((?:${keyAlt})\s*[=:]\s*)(["'])(?:\\.|(?!\2)[^\\\r\n])*\2`,
    'gi',
  );
  out = out.replace(quotedKvRe, `$1${REDACT_SENTINEL}`);
  // Bare key=value / key:value fields. The value class may include ']' so a
  // sentinel/placeholder is consumed whole rather than leaving a dangling
  // bracket; the sentinel itself is restored only after every rule has run.
  const bareKvRe = new RegExp(
    String.raw`\b((?:${keyAlt})\s*[=:]\s*)[^\s,;'"` + '`' + `<>(){}]+`,
    'gi',
  );
  out = out.replace(bareKvRe, `$1${REDACT_SENTINEL}`);
  // Feishu tenant/user access tokens (t-... / u-...)
  out = out.replace(/\b(?:t|u)-[A-Za-z0-9._-]{16,}\b/g, REDACT_SENTINEL);
  // Common API keys & JWTs
  out = out.replace(
    /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g,
    REDACT_SENTINEL,
  );
  return out.split(REDACT_SENTINEL).join(REDACTED_PLACEHOLDER);
}

function formatCardError(raw: unknown, opts?: { singleLine?: boolean; maxLen?: number }): string {
  // Strip control characters while preserving newlines before redaction:
  // a BiDi control inside a key name (e.g. pass\u200Eword) must be removed so
  // the field is recognized, while newlines keep multiline PEM bodies scannable.
  const clean = stripUnsafeControls(asSafeString(raw));
  const redacted = redactCardSecrets(clean);
  const bounded = truncateCardText(redacted, opts?.maxLen ?? MAX_ERROR_CHARS);
  return escapeMdPreservingRedacted(bounded, { singleLine: opts?.singleLine });
}

function hasValidBindingId(value: unknown): boolean {
  return typeof value === 'string' && stripUnsafeControls(value, { singleLine: true }).trim().length > 0;
}

function normalizeMeetingRef(meeting: unknown): VcMeetingRef {
  if (!meeting || typeof meeting !== 'object') {
    return { id: '' };
  }
  const ref = meeting as Record<string, unknown>;
  const id = asSafeString(ref.id);
  const meetingNo = asSafeString(ref.meetingNo);
  const topic = asSafeString(ref.topic);
  return {
    id,
    ...(meetingNo ? { meetingNo } : {}),
    ...(topic ? { topic } : {}),
  };
}

function meetingTitle(meeting: VcMeetingRef | null | undefined): string {
  const ref = normalizeMeetingRef(meeting);
  const topic = stripUnsafeControls(asSafeString(ref.topic), { singleLine: true }).trim();
  if (topic) return topic;
  const meetingNo = stripUnsafeControls(asSafeString(ref.meetingNo), { singleLine: true }).trim();
  if (meetingNo) return meetingNo;
  const id = stripUnsafeControls(asSafeString(ref.id), { singleLine: true }).trim();
  if (id) return id;
  return '飞书会议';
}

function baseLines(meetingInput: VcMeetingRef | null | undefined): string[] {
  const meeting = normalizeMeetingRef(meetingInput);
  const lines = [
    `**会议**：${escapeMd(truncateCardText(meetingTitle(meeting), MAX_MEETING_TOPIC_CHARS), { singleLine: true })}`,
  ];
  const meetingNo = stripUnsafeControls(asSafeString(meeting.meetingNo), { singleLine: true }).trim();
  if (meetingNo) {
    lines.push(`**会议号**：${escapeMd(truncateCardText(meetingNo, MAX_MEETING_NO_CHARS), { singleLine: true })}`);
  }
  const meetingId = stripUnsafeControls(asSafeString(meeting.id), { singleLine: true }).trim();
  if (meetingId) {
    lines.push(`**meeting.id**：${formatInlineCode(meetingId, MAX_MEETING_ID_CHARS)}`);
  }
  return lines;
}

function collectMarkdownElements(
  node: unknown,
  out: Array<{ el: Record<string, unknown>; priority: number }>,
  inCollapsible = false,
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectMarkdownElements(item, out, inCollapsible);
    return;
  }
  const obj = node as Record<string, unknown>;
  const nextCollapsible = inCollapsible || obj.tag === 'collapsible_panel';
  if (obj.tag === 'markdown' && typeof obj.content === 'string') {
    out.push({ el: obj, priority: nextCollapsible ? 0 : 1 });
  }
  if (Array.isArray(obj.elements)) collectMarkdownElements(obj.elements, out, nextCollapsible);
  if (Array.isArray(obj.columns)) collectMarkdownElements(obj.columns, out, nextCollapsible);
  if (obj.body && typeof obj.body === 'object') collectMarkdownElements(obj.body, out, nextCollapsible);
}

const BUDGET_TRUNCATE_SUFFIX = '\n…（内容过长，已截断）';
const OPTION_OMISSION_NOTE = '\n…（可选项过多，部分选项已省略）';
const BUDGET_FALLBACK_NOTICE = '卡片内容过长，已省略详细内容；请在会议中重新触发该卡片后再操作。';
const CRITICAL_ELEMENT_TAGS = new Set(['form', 'action']);
const OPTION_ELEMENT_TAGS = new Set(['column_set', 'select_static', 'collapsible_panel', 'button']);

/** Return the run length of an unclosed inline-code fence in markdown, ignoring escaped backticks. */
function unclosedFenceRun(text: string): string | null {
  let open: string | null = null;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`' && (i === 0 || text[i - 1] !== '\\')) {
      let j = i;
      while (text[j + 1] === '`') j += 1;
      const run = text.slice(i, j + 1);
      if (open === null) open = run;
      else if (open === run) open = null;
      i = j;
    }
  }
  return open;
}

/** Truncate markdown without leaving an unclosed inline-code span or a split surrogate pair. */
function truncateMarkdownSafe(content: string, maxLen: number): string {
  const cut = truncateCardText(content, maxLen);
  const fence = unclosedFenceRun(cut);
  return `${cut}${fence ?? ''}${BUDGET_TRUNCATE_SUFFIX}`;
}

function topLevelElements(card: Record<string, unknown>): Record<string, unknown>[] | null {
  if (card.body && typeof card.body === 'object' && Array.isArray((card.body as Record<string, unknown>).elements)) {
    return (card.body as Record<string, unknown>).elements as Record<string, unknown>[];
  }
  if (Array.isArray(card.elements)) {
    return card.elements as Record<string, unknown>[];
  }
  return null;
}

function serializeCardWithBudget(card: Record<string, unknown>, maxBytes = MAX_CARD_JSON_BYTES): string {
  let json = JSON.stringify(card);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return json;

  const overBytes = () => Buffer.byteLength(json, 'utf8') - maxBytes;

  const mdNodes: Array<{ el: Record<string, unknown>; priority: number }> = [];
  collectMarkdownElements(card, mdNodes);
  // Shrink collapsible panel details first (priority 0), then main body markdown (priority 1).
  mdNodes.sort((a, b) => a.priority - b.priority || (b.el.content as string).length - (a.el.content as string).length);

  for (const { el } of mdNodes) {
    if (overBytes() <= 0) break;
    const current = el.content as string;
    const minKeep = 64;
    if (current.length <= minKeep) continue;
    // Conservatively shrink in UTF-16 code units until byte budget fits or hits floor.
    let targetLen = Math.max(minKeep, current.length - overBytes() - BUDGET_TRUNCATE_SUFFIX.length);
    for (let attempt = 0; attempt < 6; attempt++) {
      el.content = truncateMarkdownSafe(current, targetLen);
      json = JSON.stringify(card);
      if (overBytes() <= 0 || targetLen <= minKeep) break;
      targetLen = Math.max(minKeep, Math.floor(targetLen * 0.6));
    }
  }

  // Structural overflow: drop optional option/detail elements rather than the
  // confirmation form or the action button group. Popping from the tail used to
  // remove the confirm form first, leaving a card that promised confirmation
  // with no way to submit.
  const elements = topLevelElements(card);
  if (elements && overBytes() > 0) {
    let removedOption = false;
    while (elements.length > 1 && overBytes() > 0) {
      let idx = -1;
      for (let i = elements.length - 1; i >= 1; i--) {
        const el = elements[i];
        if (el && typeof el === 'object' && !CRITICAL_ELEMENT_TAGS.has(String(el.tag))) {
          idx = i;
          break;
        }
      }
      if (idx === -1) break;
      const removed = elements.splice(idx, 1)[0];
      if (OPTION_ELEMENT_TAGS.has(String(removed?.tag))) removedOption = true;
      json = JSON.stringify(card);
    }
    if (removedOption) {
      const primary = elements.find(el => el.tag === 'markdown' && typeof el.content === 'string');
      if (primary && typeof primary.content === 'string' && !primary.content.includes('部分选项已省略')) {
        primary.content = `${primary.content}${OPTION_OMISSION_NOTE}`;
        json = JSON.stringify(card);
      }
    }
  }

  // Last-resort content bound for the primary markdown (fence-safe).
  if (overBytes() > 0) {
    const primary = elements?.find(el => el && el.tag === 'markdown' && typeof el.content === 'string')
      ?? mdNodes.find(node => node.priority === 1)?.el;
    if (primary && typeof primary.content === 'string') {
      primary.content = truncateMarkdownSafe(primary.content, 512);
      json = JSON.stringify(card);
    }
  }

  // Even the fixed chrome / binding values cannot fit: deliver an explicit
  // no-action notice instead of an oversized card Feishu would reject.
  if (overBytes() > 0) {
    const notice = { tag: 'markdown', content: BUDGET_FALLBACK_NOTICE };
    const fallback: Record<string, unknown> = {
      config: card.config ?? { wide_screen_mode: true },
      header: card.header,
    };
    if (card.schema) fallback.schema = card.schema;
    if (card.body && typeof card.body === 'object') {
      fallback.body = { direction: 'vertical', elements: [notice] };
    } else {
      fallback.elements = [notice];
    }
    json = JSON.stringify(fallback);
  }

  return json;
}

function statusBody(
  input: VcMeetingConfirmCardInput,
  missingBinding: boolean,
): { template: string; title: string; body: string } {
  const lines = baseLines(input.meeting);
  if (input.status === 'pending') {
    return {
      template: 'blue',
      title: '会议监听确认',
      body: [
        '收到一个会议邀请。是否让 bot 入会并创建/使用监听群同步会中消息？',
        '',
        ...lines,
        ...(missingBinding ? [MISSING_BINDING_NOTICE] : []),
      ].join('\n'),
    };
  }
  if (input.status === 'started') {
    const listenerChatId = stripUnsafeControls(asSafeString(input.listenerChatId), { singleLine: true }).trim();
    return {
      template: 'green',
      title: '会议监听已开始',
      body: [
        'bot 已入会，监听群同步已开启。',
        '',
        ...lines,
        ...(listenerChatId ? [`**监听群**：${formatInlineCode(listenerChatId, MAX_MEETING_ID_CHARS)}`] : []),
      ].join('\n'),
    };
  }
  if (input.status === 'declined') {
    return {
      template: 'grey',
      title: '已跳过会议监听',
      body: ['本次会议不会让 bot 入会。', '', ...lines].join('\n'),
    };
  }
  if (input.status === 'expired') {
    return {
      template: 'grey',
      title: '会议监听确认已过期',
      body: ['会议邀请已过期或会议已结束，未执行入会。', '', ...lines].join('\n'),
    };
  }
  const errorText = formatCardError(input.error);
  return {
    template: 'red',
    title: '会议监听启动失败',
    body: [
      errorText ? `失败原因：${errorText}` : '启动失败，请查看 daemon 日志。',
      '',
      ...lines,
    ].join('\n'),
  };
}

export function buildVcMeetingConfirmCard(input: VcMeetingConfirmCardInput): string {
  const meeting = normalizeMeetingRef(input.meeting);
  const canRenderActions = input.status === 'pending'
    && hasValidBindingId(meeting.id)
    && hasValidBindingId(input.nonce)
    && hasValidBindingId(input.targetOpenId);
  const missingBinding = input.status === 'pending' && !canRenderActions;
  const { template, title, body } = statusBody(input, missingBinding);
  const actions = canRenderActions
    ? [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '开始监听' },
          type: 'primary',
          value: {
            action: 'vc_meeting_confirm',
            meeting_id: meeting.id,
            meeting_no: meeting.meetingNo ?? '',
            target_open_id: asSafeString(input.targetOpenId),
            nonce: asSafeString(input.nonce),
          },
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '跳过' },
          type: 'default',
          value: {
            action: 'vc_meeting_decline',
            meeting_id: meeting.id,
            target_open_id: asSafeString(input.targetOpenId),
            nonce: asSafeString(input.nonce),
          },
        },
      ]
    : [];
  const card: Record<string, unknown> = {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: title },
      template,
    },
    elements: [
      { tag: 'markdown', content: body },
      ...(actions.length ? [{ tag: 'action', actions }] : []),
    ],
  };
  return serializeCardWithBudget(card);
}

function formatMemberEpoch(epoch: unknown): string {
  return typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 0
    ? String(epoch)
    : '未知';
}

export function buildVcMeetingConsumerRecoveryCard(
  input: VcMeetingConsumerRecoveryCardInput,
): string {
  const meeting = normalizeMeetingRef(input.meeting);
  const pending = input.status === 'pending';
  const canRenderActions = pending
    && hasValidBindingId(meeting.id)
    && hasValidBindingId(input.nonce);
  const missingBinding = pending && !canRenderActions;
  const title = pending
    ? '会议 agent 恢复需要处理'
    : input.status === 'recovered'
      ? '会议 agent 已恢复'
      : input.status === 'abandoned'
        ? '会议 agent 已从当前时点继续'
        : '会议 agent 恢复失败';
  const template = pending ? 'orange' : input.status === 'failed' ? 'red' : 'green';
  const memberId = stripUnsafeControls(asSafeString(input.memberId), { singleLine: true }).trim();
  const memberLabel = stripUnsafeControls(asSafeString(input.memberLabel), { singleLine: true }).trim();
  const missingKey = stripUnsafeControls(asSafeString(input.missingItemVersionKey), { singleLine: true }).trim();
  const errorText = formatCardError(input.error);
  const meetingDisplay = escapeMd(truncateCardText(meetingTitle(meeting), MAX_MEETING_TOPIC_CHARS), { singleLine: true });
  const body = pending
    ? [
        'daemon 重启后无法从事件源恢复一个已冻结投递的正文。旧流保持隔离，不会静默跳过。',
        '',
        `**会议**：${meetingDisplay}`,
        `**member epoch**：${formatMemberEpoch(input.memberEpoch)}`,
        ...(memberLabel || memberId
          ? [`**profile member**：${escapeMd(truncateCardText(memberLabel || memberId, MAX_AGENT_LABEL_CHARS), { singleLine: true })}`]
          : []),
        ...(missingKey
          ? [`**缺失版本**：${formatInlineCode(missingKey, MAX_MEETING_ID_CHARS)}`]
          : []),
        ...(errorText ? [`**最近一次尝试**：${errorText}`] : []),
        ...(missingBinding ? [MISSING_BINDING_NOTICE] : []),
        '',
        '可以再次尝试回补；若确认事件源已无法恢复，可隔离旧 epoch，并让同一 agent 从当前时点开启新 epoch。',
      ].join('\n')
    : [
        input.status === 'recovered'
          ? '缺失正文已回补，原冻结投递将继续。'
          : input.status === 'abandoned'
            ? '旧投递流已隔离，新 epoch 从当前时点继续；缺失区间不会伪装成已处理。'
            : `处理失败：${errorText || '请稍后重试'}`,
        '',
        `**会议**：${meetingDisplay}`,
      ].join('\n');
  const actions = canRenderActions ? [{
    tag: 'button',
    text: { tag: 'plain_text', content: '再次回补' },
    type: 'primary',
    value: {
      action: 'vc_meeting_consumer_recovery',
      decision: 'retry',
      meeting_id: meeting.id,
      nonce: asSafeString(input.nonce),
      ...(memberId ? { member_id: memberId } : {}),
    },
  }, {
    tag: 'button',
    text: { tag: 'plain_text', content: '隔离旧流并从现在继续' },
    type: 'danger',
    value: {
      action: 'vc_meeting_consumer_recovery',
      decision: 'abandon_from_now',
      meeting_id: meeting.id,
      nonce: asSafeString(input.nonce),
      ...(memberId ? { member_id: memberId } : {}),
    },
  }] : [];
  return serializeCardWithBudget({
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: title }, template },
    elements: [
      { tag: 'markdown', content: body },
      ...(actions.length > 0 ? [{ tag: 'action', actions }] : []),
    ],
  });
}

export function buildVcMeetingListenerRejoinCard(
  input: VcMeetingListenerRejoinCardInput,
): string {
  const meeting = normalizeMeetingRef(input.meeting);
  const status = input.status;
  const knownStatus = status === 'pending'
    || status === 'rejoined'
    || status === 'expired'
    || status === 'failed';
  const retryable = status === 'pending' || status === 'failed';
  const canRenderActions = retryable
    && hasValidBindingId(meeting.id)
    && hasValidBindingId(input.nonce);
  const missingBinding = retryable && !canRenderActions;
  const title = !knownStatus
    ? '重新加入会议失败'
    : status === 'rejoined'
      ? '会议监听已恢复'
      : status === 'expired'
        ? '会议重新加入已失效'
        : status === 'failed'
          ? '重新加入会议失败'
          : '会议监听已中断';
  const template = !knownStatus
    ? 'red'
    : status === 'rejoined'
      ? 'green'
      : status === 'expired'
        ? 'grey'
        : status === 'failed'
          ? 'red'
          : 'orange';
  const errorText = formatCardError(input.error);
  const body = !knownStatus
    ? '卡片状态异常，已禁用操作。'
    : status === 'rejoined'
      ? '监听 bot 已重新入会，已有的监听群和会议 agent 状态已保留。'
      : status === 'expired'
        ? '会议已结束、监听状态已变更，或该卡片已被新卡片替代。'
        : status === 'failed'
          ? `重新入会失败：${errorText || '请稍后重试'}`
          : '检测到监听 bot 被移出本场会议。为避免被踢后立即自动重入，需由本场授权人确认。';
  const actions = canRenderActions ? [{
    tag: 'button',
    text: { tag: 'plain_text', content: '重新加入会议' },
    type: 'primary',
    value: {
      action: 'vc_meeting_listener_rejoin',
      meeting_id: meeting.id,
      nonce: asSafeString(input.nonce),
    },
  }] : [];
  const meetingNo = stripUnsafeControls(asSafeString(meeting.meetingNo), { singleLine: true }).trim();
  return serializeCardWithBudget({
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: title }, template },
    elements: [
      {
        tag: 'markdown',
        content: [
          body,
          '',
          `**会议**：${escapeMd(truncateCardText(meetingTitle(meeting), MAX_MEETING_TOPIC_CHARS), { singleLine: true })}`,
          ...(meetingNo ? [`**会议号**：${escapeMd(truncateCardText(meetingNo, MAX_MEETING_NO_CHARS), { singleLine: true })}`] : []),
          ...(missingBinding ? [MISSING_BINDING_NOTICE] : []),
        ].join('\n'),
      },
      ...(actions.length > 0 ? [{ tag: 'action', actions }] : []),
    ],
  });
}

function consumerCandidateLabel(candidate: VcMeetingConsumerAgentConfig): string {
  const label = stripUnsafeControls(asSafeString(candidate?.label), { singleLine: true }).trim();
  return label || stripUnsafeControls(asSafeString(candidate?.larkAppId), { singleLine: true }).trim();
}

function consumerCandidateOptionLabel(candidate: VcMeetingConsumerAgentConfig): string {
  return sanitizePlainText(consumerCandidateLabel(candidate), 60);
}

function normalizeCandidates(raw: unknown): VcMeetingConsumerAgentConfig[] {
  const result: VcMeetingConsumerAgentConfig[] = [];
  const seen = new Set<string>();
  for (const item of asSafeArray<unknown>(raw)) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Record<string, unknown>;
    const larkAppId = asSafeString(candidate.larkAppId).trim();
    if (!larkAppId || seen.has(larkAppId)) continue;
    seen.add(larkAppId);
    const label = asSafeString(candidate.label);
    result.push({
      ...(candidate as unknown as VcMeetingConsumerAgentConfig),
      larkAppId,
      ...(label ? { label } : {}),
    });
  }
  return result;
}

function normalizeProfiles(raw: unknown): VcMeetingConsumerProfileCardItem[] {
  const result: VcMeetingConsumerProfileCardItem[] = [];
  const seen = new Set<string>();
  for (const item of asSafeArray<unknown>(raw)) {
    if (!item || typeof item !== 'object') continue;
    const profile = item as Record<string, unknown>;
    const id = asSafeString(profile.id).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const agentAppId = asSafeString(profile.agentAppId).trim() || id;
    const role = asSafeString(profile.role).trim() || id;
    const label = asSafeString(profile.label);
    const agentLabel = asSafeString(profile.agentLabel);
    const activationError = asSafeString(profile.activationError);
    const retirementError = asSafeString(profile.retirementError);
    result.push({
      ...(profile as unknown as VcMeetingConsumerProfileCardItem),
      id,
      agentAppId,
      role,
      ...(label ? { label } : {}),
      ...(agentLabel ? { agentLabel } : {}),
      ...(activationError ? { activationError } : {}),
      ...(retirementError ? { retirementError } : {}),
    });
  }
  return result;
}

function isProfileConsumerCard(
  input: VcMeetingConsumerCardInput,
): input is VcMeetingProfileConsumerCardInput {
  return input.selectionMode === 'profiles';
}

function consumerProfileLabel(profile: VcMeetingConsumerProfileCardItem): string {
  const label = stripUnsafeControls(asSafeString(profile?.label), { singleLine: true }).trim();
  return label || stripUnsafeControls(asSafeString(profile?.id), { singleLine: true }).trim();
}

function consumerProfileResponseModeLabel(profile: VcMeetingConsumerProfileCardItem): string {
  return profile?.responseMode === 'silent' ? '静默' : '监听群回复';
}

function consumerProfileListenerPlacementLabel(profile: VcMeetingConsumerProfileCardItem): string {
  const delivery = profile?.listenerDelivery && typeof profile.listenerDelivery === 'object'
    ? profile.listenerDelivery
    : undefined;
  const placement = delivery?.placement ?? 'auto';
  if (placement === 'chat') return '群消息';
  if (placement === 'topic') return '固定话题';
  return '自动兼容';
}

function consumerProfileSinkLabel(profile: VcMeetingConsumerProfileCardItem): string {
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const sink of asSafeArray<unknown>(profile?.ownedSinks)) {
    let label: string | undefined;
    if (sink === 'meeting_text') label = '会中文字';
    else if (sink === 'meeting_voice') label = '会议语音';
    if (label && !seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.length > 0 ? labels.join('、') : '无';
}

function sanitizeProfileError(raw: unknown): string {
  // Remove controls first (newlines preserved) so control chars embedded in
  // key names are gone and multiline PEM bodies remain line-scannable; redact
  // on that clean multiline text, then fold newlines for the one-line label.
  const clean = stripUnsafeControls(asSafeString(raw));
  const redacted = redactCardSecrets(clean);
  const folded = stripUnsafeControls(redacted, { singleLine: true }).trim();
  return folded ? truncateCardText(folded, MAX_ERROR_CHARS) : '';
}

function consumerProfileActivationLabel(profile: VcMeetingConsumerProfileCardItem): string | undefined {
  if (profile.activationStatus === 'activating') return '启用中';
  if (profile.activationStatus === 'active') return '已启用';
  if (profile.activationStatus === 'failed') {
    const activation = sanitizeProfileError(profile.activationError);
    if (profile.removalPending) {
      // The retirement failure is why the entry stays non-deliverable; keep the
      // original activation cause in the same line so neither is truncated away.
      const retirement = sanitizeProfileError(profile.retirementError);
      const head = retirement ? `停用退役未完成：${retirement}` : '停用退役未完成';
      return activation ? `${head}；原启用原因：${activation}` : head;
    }
    return activation
      ? `启用失败：${activation}`
      : '启用失败';
  }
  return undefined;
}

function consumerProfileNames(
  profiles: readonly VcMeetingConsumerProfileCardItem[],
  profileIds: unknown,
): string[] {
  const byId = new Map(profiles.map(profile => [profile.id, profile] as const));
  const result: string[] = [];
  for (const rawId of asSafeArray<unknown>(profileIds)) {
    const id = asSafeString(rawId).trim();
    if (!id) continue;
    result.push(consumerProfileLabel(byId.get(id) ?? {
      id,
      agentAppId: id,
      role: id,
      responseMode: 'silent',
      capabilities: [],
    }));
  }
  return result;
}

function consumerProfileDefaultLabel(
  input: VcMeetingProfileConsumerCardInput,
  profiles: readonly VcMeetingConsumerProfileCardItem[],
): string {
  if (input.defaultMode === 'listenOnly') return '只监听消息';
  const names = consumerProfileNames(profiles, input.defaultConsumerIds);
  return names.length > 0 ? names.join('、') : '未配置默认 profile';
}

function consumerProfileAgentLabel(profile: VcMeetingConsumerProfileCardItem): string {
  const agentLabel = stripUnsafeControls(asSafeString(profile?.agentLabel), { singleLine: true }).trim();
  return agentLabel || stripUnsafeControls(asSafeString(profile?.agentAppId), { singleLine: true }).trim();
}

function truncateCardText(text: string, max: number): string {
  const clean = stripLoneSurrogates(asSafeString(text));
  if (max <= 0) return '';
  if (clean.length <= max) return clean;
  if (max === 1) return '…';
  let cut = max - 1;
  if (cut > 0) {
    const prevCode = clean.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${clean.slice(0, cut)}…`;
}

/**
 * Toggle 按钮文案：profile 名与 agent 名分别截断，为 agent 后缀保留预算，
 * 超长 profile 名不会把「· agent」整段挤掉；完整名称在详情面板里。
 */
function consumerProfileToggleText(
  profile: VcMeetingConsumerProfileCardItem,
  isSelected: boolean,
): string {
  const name = sanitizePlainText(consumerProfileLabel(profile), 30);
  const agent = sanitizePlainText(consumerProfileAgentLabel(profile), 22);
  return `${isSelected ? '☑' : '☐'} ${name} · ${agent}`;
}

function consumerProfileDetailMarkdown(
  profiles: readonly VcMeetingConsumerProfileCardItem[],
  omittedCount = 0,
): string {
  const lines = profiles.map((profile) => {
    const activation = consumerProfileActivationLabel(profile);
    return [
      `**${escapeMd(truncateCardText(consumerProfileLabel(profile), MAX_AGENT_LABEL_CHARS), { singleLine: true })}**（profile: ${formatInlineCode(profile.id, MAX_MEETING_ID_CHARS)}）`,
      `agent：${escapeMd(truncateCardText(consumerProfileAgentLabel(profile), MAX_AGENT_LABEL_CHARS), { singleLine: true })} · 角色：${formatInlineCode(profile.role, MAX_MEETING_ID_CHARS)} · 回复：${escapeMd(consumerProfileResponseModeLabel(profile))} · 群内形式：${escapeMd(consumerProfileListenerPlacementLabel(profile))} · 受管输出：${escapeMd(consumerProfileSinkLabel(profile))}`,
      ...(activation ? [`状态：${escapeMdPreservingRedacted(activation, { singleLine: true })}`] : []),
    ].join('\n');
  });
  if (omittedCount > 0) {
    lines.push(`… 其余 ${omittedCount} 个 profile 已省略`);
  }
  return lines.join('\n');
}

/** 每行最多 2 个 toggle，避免自定义预设名在手机端被截断。 */
function consumerToggleGrid(buttons: Record<string, unknown>[]): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push({
      tag: 'column_set',
      flex_mode: 'bisect',
      horizontal_spacing: 'small',
      columns: buttons.slice(i, i + 2).map(button => ({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [button],
      })),
    });
  }
  return rows;
}

function consumerProfileDisplayElements(
  input: VcMeetingProfileConsumerCardInput,
  meeting: VcMeetingRef,
  allProfiles: readonly VcMeetingConsumerProfileCardItem[],
  canRenderInteractive: boolean,
): Record<string, unknown>[] {
  const visibleProfiles = allProfiles.slice(0, MAX_CONSUMER_PROFILES);
  const omittedCount = Math.max(0, allProfiles.length - visibleProfiles.length);
  if (input.status !== 'pending' || !canRenderInteractive) {
    return visibleProfiles.length > 0
      ? [{ tag: 'markdown', content: consumerProfileDetailMarkdown(visibleProfiles, omittedCount) }]
      : [];
  }
  const hasExplicitStaged = Array.isArray(input.stagedSelectedProfileIds);
  const stagedIds = hasExplicitStaged
    ? asSafeArray<unknown>(input.stagedSelectedProfileIds).map(asSafeString).filter(Boolean)
    : asSafeArray<unknown>(input.selectedProfileIds).map(asSafeString).filter(Boolean);
  const selected = new Set(stagedIds);
  // “只监听”只在显式暂存空集合时高亮；默认 agents 且未操作时（staged 为
  // undefined、合并选择为空）绝不能误亮，否则超时实际会跑默认 agents。
  const listenOnlySelected = hasExplicitStaged && stagedIds.length === 0;
  const nonce = asSafeString(input.nonce);
  const toggles = visibleProfiles.map((profile): Record<string, unknown> => {
    const isSelected = selected.has(profile.id);
    return {
      tag: 'button',
      text: {
        tag: 'plain_text',
        content: consumerProfileToggleText(profile, isSelected),
      },
      type: isSelected ? 'primary' : 'default',
      width: 'fill',
      behaviors: vcMeetingConsumerCallback({
        action: 'vc_meeting_consumer_profile_toggle',
        meeting_id: meeting.id,
        profile_id: profile.id,
        operation: isSelected ? 'deselect' : 'select',
        selected: !isSelected,
        nonce,
      }),
    };
  });
  toggles.push({
    tag: 'button',
    text: {
      tag: 'plain_text',
      content: `${listenOnlySelected ? '☑' : '☐'} 只监听（不启用 agent）`,
    },
    type: listenOnlySelected ? 'primary' : 'default',
    width: 'fill',
    behaviors: vcMeetingConsumerCallback({
      action: 'vc_meeting_consumer_profile_clear',
      operation: 'clear',
      meeting_id: meeting.id,
      nonce,
    }),
  });
  const effectiveIntervalMs = consumerIntervalControlMs(input);
  return [
    ...consumerToggleGrid(toggles),
    {
      tag: 'collapsible_panel',
      expanded: true,
      header: {
        title: { tag: 'markdown', content: '**预设详情与高级设置**' },
        vertical_align: 'center',
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
        icon_position: 'follow_text',
        icon_expanded_angle: -180,
      },
      border: { color: 'grey', corner_radius: '5px' },
      padding: '8px 8px 8px 8px',
      vertical_spacing: '8px',
      elements: [
        ...(visibleProfiles.length > 0
          ? [{ tag: 'markdown', content: consumerProfileDetailMarkdown(visibleProfiles, omittedCount) }, { tag: 'hr' }]
          : []),
        {
          tag: 'select_static',
          placeholder: { tag: 'plain_text', content: '同步间隔' },
          width: 'fill',
          initial_option: consumerSyncIntervalPresetValue(effectiveIntervalMs),
          behaviors: vcMeetingConsumerCallback({
            action: 'vc_meeting_consumer_stage',
            stage_kind: 'interval',
            meeting_id: meeting.id,
            nonce,
          }),
          options: [
            { text: { tag: 'plain_text', content: '15 秒' }, value: '15000' },
            { text: { tag: 'plain_text', content: '30 秒' }, value: '30000' },
            { text: { tag: 'plain_text', content: '60 秒' }, value: '60000' },
            { text: { tag: 'plain_text', content: '90 秒' }, value: '90000' },
          ],
        },
      ],
    },
  ];
}

function normalizeSyncIntervalMs(ms: unknown): number | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return undefined;
  const rounded = Math.round(ms);
  if (rounded < MIN_SYNC_INTERVAL_MS || rounded > MAX_SYNC_INTERVAL_MS) return undefined;
  return rounded;
}

function consumerSyncIntervalLabel(ms: unknown): string {
  // Display must cover every positive value the config/runtime accepts
  // (bots.json only requires a positive integer); narrower preset/custom
  // ranges apply to selection and form prefill, not to the current value label.
  // Cards historically express seconds; keep that unit for >=1s and only use
  // milliseconds for sub-second config values.
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '默认';
  if (ms < 1_000) return `${ms} 毫秒`;
  return `${Math.round(ms / 1_000)} 秒`;
}

const CONSUMER_SYNC_INTERVAL_INPUT_NAME = 'vc_meeting_custom_interval_seconds';
const CONSUMER_ACTIVATION_CONTEXT_INPUT_NAME = 'vc_meeting_activation_context';
// 与 daemon 的自定义间隔服务端校验（10-3600 秒）保持一致；卡片展示允许更宽的
// 已配置值，但不能把服务端会拒绝的值预填进自定义输入，否则点「确认」会被拦下。
const MIN_CUSTOM_SYNC_INTERVAL_MS = 10_000;

function consumerSyncIntervalCustomDefault(ms: unknown): string {
  const normalized = normalizeSyncIntervalMs(ms);
  if (normalized === undefined) return '';
  if (PRESET_SYNC_INTERVAL_MS.has(normalized)) return '';
  if (normalized < MIN_CUSTOM_SYNC_INTERVAL_MS) return '';
  return String(Math.round(normalized / 1000));
}

function consumerIntervalCustomDefault(input: VcMeetingConsumerCardInput): string {
  // An explicitly supplied but invalid staged value must not fall back to the
  // committed interval: the status line renders that invalid staged state as
  // 默认, and prefill would make an untouched submit apply the old value.
  const raw = input.stagedIntervalMs !== undefined ? input.stagedIntervalMs : input.syncIntervalMs;
  return consumerSyncIntervalCustomDefault(raw);
}

function consumerIntervalControlMs(input: VcMeetingConsumerCardInput): number | undefined {
  // Same staged-awareness for the preset select: an explicit invalid staged
  // value must not highlight a committed preset while the status line shows 默认.
  if (input.stagedIntervalMs !== undefined) {
    return normalizeSyncIntervalMs(input.stagedIntervalMs);
  }
  return normalizeSyncIntervalMs(input.syncIntervalMs);
}

function consumerStatusBody(
  input: VcMeetingConsumerCardInput,
  ctx: {
    meeting: VcMeetingRef;
    candidates: readonly VcMeetingConsumerAgentConfig[];
    omittedCandidatesCount: number;
    profiles: readonly VcMeetingConsumerProfileCardItem[];
    missingBinding: boolean;
  },
): { template: string; title: string; body: string } {
  const lines = baseLines(ctx.meeting);
  const errorText = formatCardError(input.error);
  const stagedIntervalMs = normalizeSyncIntervalMs(input.stagedIntervalMs);
  const stagedPresent = input.stagedIntervalMs !== undefined;
  // A pending staged value is server-validated and stays within the narrow
  // preset/custom range; an invalid staged value renders as 默认. The committed
  // syncIntervalMs comes from bots.json (any positive integer) and is shown as-is.
  const displayIntervalMs = stagedPresent
    ? stagedIntervalMs
    : (typeof input.syncIntervalMs === 'number'
      && Number.isFinite(input.syncIntervalMs)
      && input.syncIntervalMs > 0
      ? input.syncIntervalMs
      : undefined);
  if (input.status === 'pending') {
    if (isProfileConsumerCard(input)) {
      const hasExplicitStaged = Array.isArray(input.stagedSelectedProfileIds);
      const stagedNames = hasExplicitStaged
        ? consumerProfileNames(ctx.profiles, input.stagedSelectedProfileIds)
        : undefined;
      const currentNames = !hasExplicitStaged
        ? consumerProfileNames(ctx.profiles, input.selectedProfileIds)
        : [];
      return {
        template: 'blue',
        title: '会议多 agent 处理方式',
        body: [
          '点击预设按钮多选，选好后点「确认」生效；完全不操作会按默认设置执行。',
          '',
          ...lines,
          `**默认**：${escapeMd(truncateCardText(consumerProfileDefaultLabel(input, ctx.profiles), MAX_CONTENT_CHARS), { singleLine: true })}`,
          `**同步间隔**：${escapeMd(consumerSyncIntervalLabel(displayIntervalMs))}${stagedIntervalMs !== undefined ? '（待确认）' : ''}`,
          ...(stagedNames !== undefined
            ? [`**当前选择**：${escapeMd(truncateCardText(stagedNames.length > 0 ? stagedNames.join('、') : '只监听消息（空 profile 集合）', MAX_CONTENT_CHARS), { singleLine: true })}（待确认）`]
            : currentNames.length > 0
              ? [`**已启用**：${escapeMd(truncateCardText(currentNames.join('、'), MAX_CONTENT_CHARS), { singleLine: true })}`]
              : []),
          ...(errorText ? [`**提示**：${errorText}`] : []),
          ...(ctx.missingBinding ? [MISSING_BINDING_NOTICE] : []),
        ].join('\n'),
      };
    }
    const defaultAgentAppId = asSafeString(input.defaultAgentAppId).trim();
    const defaultCandidate = ctx.candidates.find(c => c.larkAppId === defaultAgentAppId);
    const defaultLabel = input.defaultMode === 'listenOnly'
      ? '只监听消息'
      : (defaultCandidate ? consumerCandidateLabel(defaultCandidate) : '') || defaultAgentAppId || '默认 agent';
    const stagedAgentLabel = stripUnsafeControls(asSafeString(input.stagedAgentLabel), { singleLine: true }).trim();
    const stagedModeLabel = input.stagedMode === 'agent'
      ? (stagedAgentLabel || 'agent')
      : input.stagedMode === 'listenOnly' ? '只监听消息' : undefined;
    return {
      template: 'blue',
      title: '会议处理方式',
      body: [
        '选择处理方式和同步间隔后点击"确认"生效；完全不操作会按默认设置执行。',
        '',
        ...lines,
        `**默认**：${escapeMd(truncateCardText(defaultLabel, MAX_AGENT_LABEL_CHARS), { singleLine: true })}`,
        `**同步间隔**：${escapeMd(consumerSyncIntervalLabel(displayIntervalMs))}${stagedIntervalMs !== undefined ? '（待确认）' : ''}`,
        '**自定义间隔**：可填写 10-3600 秒，点击"确认"时会覆盖预设。',
        ...(stagedModeLabel ? [`**当前选择**：${escapeMd(truncateCardText(stagedModeLabel, MAX_AGENT_LABEL_CHARS), { singleLine: true })}（待确认）`] : []),
        ...(ctx.omittedCandidatesCount > 0 ? [`… 其余 ${ctx.omittedCandidatesCount} 个候选 agent 已省略`] : []),
        ...(ctx.missingBinding ? [MISSING_BINDING_NOTICE] : []),
      ].join('\n'),
    };
  }
  if (input.status === 'listenOnly') {
    return {
      template: 'grey',
      title: '仅同步会议消息',
      body: [
        '本次会议只同步字幕、聊天和参会变化，不启用 agent 处理。',
        ...(errorText ? [`选择 agent 失败，已回退只监听：${errorText}`] : []),
        '',
        ...lines,
      ].join('\n'),
    };
  }
  if (input.status === 'processing') {
    if (isProfileConsumerCard(input)) {
      return {
        template: 'blue',
        title: '会议多 agent 设置中',
        body: [
          '已收到确认，正在逐项激活本次会议的 agent profile。',
          '已成功的 profile 会保留；失败项会单独显示，不会让整场回退。',
          '',
          ...lines,
        ].join('\n'),
      };
    }
    return {
      template: 'blue',
      title: '会议处理设置中',
      body: [
        '已收到确认，正在应用本次会议处理设置。',
        '完成后卡片会自动更新，请不要重复点击。',
        '',
        ...lines,
      ].join('\n'),
    };
  }
  if (input.status === 'agent') {
    if (isProfileConsumerCard(input)) {
      const active = ctx.profiles.filter(profile => profile.activationStatus === 'active');
      return {
        template: active.length > 0 ? 'green' : 'red',
        title: active.length > 0 ? '会议 agents 已启用' : '会议 agents 启用失败',
        body: [
          active.length > 0
            ? `本次会议已启用 ${active.length} 个 agent profile。`
            : '没有 agent profile 成功启用。',
          `同步间隔：${escapeMd(consumerSyncIntervalLabel(input.syncIntervalMs))}`,
          ...(errorText ? [`部分失败：${errorText}`] : []),
          '',
          ...lines,
        ].join('\n'),
      };
    }
    const selectedLabel = stripUnsafeControls(asSafeString(input.selectedAgentLabel), { singleLine: true }).trim()
      || stripUnsafeControls(asSafeString(input.selectedAgentAppId), { singleLine: true }).trim()
      || 'agent';
    return {
      template: 'green',
      title: '会议 agent 已启用',
      body: [
        `本次会议将交给 ${escapeMd(truncateCardText(selectedLabel, MAX_AGENT_LABEL_CHARS), { singleLine: true })} 处理。`,
        `同步间隔：${escapeMd(consumerSyncIntervalLabel(input.syncIntervalMs))}`,
        '',
        ...lines,
      ].join('\n'),
    };
  }
  if (input.status === 'expired') {
    return {
      template: 'grey',
      title: '会议处理选择已失效',
      body: ['选择已过期或会议已结束。', '', ...lines].join('\n'),
    };
  }
  return {
    template: 'red',
    title: '会议处理设置失败',
    body: [errorText ? `失败原因：${errorText}` : '设置失败，请查看 daemon 日志。', '', ...lines].join('\n'),
  };
}

export function buildVcMeetingConsumerCard(input: VcMeetingConsumerCardInput): string {
  const meeting = normalizeMeetingRef(input.meeting);
  const nonce = asSafeString(input.nonce);
  const canRenderInteractive = input.status === 'pending'
    && hasValidBindingId(meeting.id)
    && hasValidBindingId(nonce);
  const missingBinding = input.status === 'pending' && !canRenderInteractive;
  const profiles = isProfileConsumerCard(input) ? normalizeProfiles(input.profiles) : [];
  const allCandidates = isProfileConsumerCard(input) ? [] : normalizeCandidates(input.candidates);
  const visibleCandidates = allCandidates.slice(0, MAX_LEGACY_CANDIDATES);
  const omittedCandidatesCount = Math.max(0, allCandidates.length - visibleCandidates.length);
  const effectiveIntervalMs = consumerIntervalControlMs(input);

  const { template, title, body } = consumerStatusBody(input, {
    meeting,
    candidates: allCandidates,
    omittedCandidatesCount,
    profiles,
    missingBinding,
  });
  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content: body },
  ];
  if (isProfileConsumerCard(input)) {
    elements.push(...consumerProfileDisplayElements(input, meeting, profiles, canRenderInteractive));
  }
  if (canRenderInteractive) {
    if (isProfileConsumerCard(input)) {
      elements.push(
        {
          tag: 'form',
          name: 'vc_meeting_consumer_confirm_form',
          elements: [
            {
              tag: 'input',
              name: CONSUMER_ACTIVATION_CONTEXT_INPUT_NAME,
              label: { tag: 'plain_text', content: '给 Agent 的本次会议补充说明（可选）' },
              placeholder: { tag: 'plain_text', content: '可填写议程、重点关注内容或其他背景；仅对本次新启用的角色生效' },
              input_type: 'multiline_text',
              rows: 4,
              max_rows: 8,
              auto_resize: true,
              width: 'fill',
            },
            {
              tag: 'input',
              name: CONSUMER_SYNC_INTERVAL_INPUT_NAME,
              label: { tag: 'plain_text', content: '自定义同步间隔（秒）' },
              placeholder: { tag: 'plain_text', content: '例如 45，范围 10-3600' },
              default_value: consumerIntervalCustomDefault(input),
            },
            {
              tag: 'button',
              name: 'vc_meeting_consumer_confirm_submit',
              text: { tag: 'plain_text', content: '确认' },
              type: 'primary_filled',
              width: 'fill',
              action_type: 'form_submit',
              value: {
                action: 'vc_meeting_consumer_confirm',
                consumer_mode: 'profiles',
                meeting_id: meeting.id,
                nonce,
              },
            },
          ],
        },
        {
          tag: 'button',
          // 仅暂存默认组合，仍需点“确认”生效，命名避免“立即生效”误读。
          text: { tag: 'plain_text', content: '恢复默认选择' },
          type: 'default',
          behaviors: vcMeetingConsumerCallback({
            action: 'vc_meeting_consumer_profile_default',
            operation: 'use_default',
            meeting_id: meeting.id,
            nonce,
          }),
        },
      );
    } else {
      const optionIds = new Set(visibleCandidates.map(c => c.larkAppId));
      const stagedAgentAppId = asSafeString(input.stagedAgentAppId).trim();
      const initialAgentOption = input.stagedMode === 'agent' && optionIds.has(stagedAgentAppId)
        ? stagedAgentAppId
        : undefined;
      elements.push(
        ...(visibleCandidates.length > 0 ? [{
          tag: 'select_static',
          placeholder: { tag: 'plain_text', content: '选择 agent' },
          width: 'fill',
          initial_option: initialAgentOption,
          behaviors: vcMeetingConsumerCallback({
            action: 'vc_meeting_consumer_stage',
            stage_kind: 'agent',
            meeting_id: meeting.id,
            nonce,
          }),
          options: visibleCandidates.map(candidate => ({
            text: { tag: 'plain_text', content: consumerCandidateOptionLabel(candidate) },
            value: candidate.larkAppId,
          })),
        }] : []),
        {
          tag: 'select_static',
          placeholder: { tag: 'plain_text', content: '同步间隔' },
          width: 'fill',
          initial_option: consumerSyncIntervalPresetValue(effectiveIntervalMs),
          behaviors: vcMeetingConsumerCallback({
            action: 'vc_meeting_consumer_stage',
            stage_kind: 'interval',
            meeting_id: meeting.id,
            nonce,
          }),
          options: [
            { text: { tag: 'plain_text', content: '15 秒' }, value: '15000' },
            { text: { tag: 'plain_text', content: '30 秒' }, value: '30000' },
            { text: { tag: 'plain_text', content: '60 秒' }, value: '60000' },
            { text: { tag: 'plain_text', content: '90 秒' }, value: '90000' },
          ],
        },
        {
          tag: 'form',
          name: 'vc_meeting_consumer_confirm_form',
          elements: [
            {
              tag: 'input',
              name: CONSUMER_SYNC_INTERVAL_INPUT_NAME,
              label: { tag: 'plain_text', content: '自定义同步间隔（秒）' },
              placeholder: { tag: 'plain_text', content: '例如 45，范围 10-3600' },
              default_value: consumerIntervalCustomDefault(input),
            },
            {
              tag: 'button',
              name: 'vc_meeting_consumer_confirm_submit',
              text: { tag: 'plain_text', content: '确认' },
              type: 'primary_filled',
              width: 'fill',
              action_type: 'form_submit',
              value: {
                action: 'vc_meeting_consumer_confirm',
                meeting_id: meeting.id,
                nonce,
              },
            },
          ],
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '只监听消息' },
          type: 'default',
          behaviors: vcMeetingConsumerCallback({
            action: 'vc_meeting_consumer_stage',
            stage_kind: 'listenOnly',
            meeting_id: meeting.id,
            nonce,
          }),
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '使用默认设置' },
          type: 'default',
          behaviors: vcMeetingConsumerCallback({
            action: 'vc_meeting_consumer_select',
            consumer_mode: 'default',
            meeting_id: meeting.id,
            nonce,
          }),
        },
      );
    }
  }
  const card: Record<string, unknown> = {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
    },
    header: {
      title: { tag: 'plain_text', content: title },
      template,
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      vertical_spacing: 'medium',
      elements,
    },
  };
  return serializeCardWithBudget(card);
}

function vcMeetingConsumerCallback(value: Record<string, unknown>): Array<Record<string, unknown>> {
  return [{ type: 'callback', value }];
}

function consumerSyncIntervalPresetValue(ms: unknown): string | undefined {
  const normalized = normalizeSyncIntervalMs(ms);
  if (normalized === undefined) return undefined;
  return PRESET_SYNC_INTERVAL_MS.has(normalized) ? String(normalized) : undefined;
}

function isValidOutputChannel(channel: unknown): channel is VcMeetingOutputChannel {
  return channel === 'voice' || channel === 'text';
}

function outputChannelLabel(channel: VcMeetingOutputChannel): string {
  return channel === 'voice' ? '会议语音发言' : '会中弹幕';
}

function formatBoundedItems(label: string, items: readonly string[]): string[] {
  const visible = items.slice(0, MAX_CONTENT_ITEMS);
  const omitted = items.length - visible.length;
  return [
    `**${label}**：已合并 ${items.length} 条`,
    ...visible.map((item, index) => `${index + 1}. ${escapeMd(truncateCardText(item, MAX_CONTENT_ITEM_CHARS))}`),
    ...(omitted > 0 ? [`… 其余 ${omitted} 条已省略`] : []),
  ];
}

function outputReviewStatusBody(
  input: VcMeetingOutputReviewCardInput,
  meeting: VcMeetingRef,
  missingBinding: boolean,
): { template: string; title: string; body: string } {
  const lines = baseLines(meeting);
  if (!isValidOutputChannel(input.channel)) {
    return {
      template: 'red',
      title: '输出请求处理失败',
      body: ['不支持的输出通道，已拒绝渲染操作按钮。', '', ...lines].join('\n'),
    };
  }
  const textOutputUnavailable = input.textOutputAvailable === false;
  const rawContentItems = asSafeArray<unknown>(input.contentItems).map(asSafeString);
  const contentItems = rawContentItems.length > 1 ? rawContentItems : undefined;
  const contentText = asSafeString(input.content);
  const contentLines = contentItems
    ? formatBoundedItems('内容', contentItems)
    : [`**内容**：${escapeMd(truncateCardText(contentText || rawContentItems[0] || '', MAX_CONTENT_CHARS))}`];

  const rawFallbackItems = asSafeArray<unknown>(input.fallbackTextItems).map(asSafeString);
  const fallbackTextItems = rawFallbackItems.length > 1 ? rawFallbackItems : undefined;
  const fallbackText = asSafeString(input.fallbackText);
  const hasFallback = Boolean(fallbackText.trim()) || rawFallbackItems.some(item => item.trim().length > 0);
  const fallbackLines = !textOutputUnavailable && hasFallback
    ? fallbackTextItems
      ? formatBoundedItems('会中弹幕降级文本', fallbackTextItems)
      : [`**会中弹幕降级文本**：${escapeMd(truncateCardText(fallbackText || rawFallbackItems[0] || '', MAX_CONTENT_CHARS))}`]
    : [];

  const agentLabel = stripUnsafeControls(asSafeString(input.agentLabel), { singleLine: true }).trim() || '会议 agent';
  const reasonText = asSafeString(input.reason);
  const base = [
    `**Agent**：${escapeMd(truncateCardText(agentLabel, MAX_AGENT_LABEL_CHARS), { singleLine: true })}`,
    `**类型**：${outputChannelLabel(input.channel)}`,
    ...contentLines,
    ...(reasonText ? [`**理由**：${escapeMd(truncateCardText(reasonText, MAX_REASON_CHARS))}`] : []),
    ...fallbackLines,
    ...(textOutputUnavailable && input.channel === 'voice' ? ['**会中弹幕降级**：当前不可用，发送 API 尚未接入。'] : []),
    ...(textOutputUnavailable && input.channel === 'text' ? ['**状态**：当前不可执行，会中弹幕发送 API 尚未接入。'] : []),
    '',
    ...lines,
  ];
  if (input.status === 'pending') {
    return {
      template: input.channel === 'voice' ? 'orange' : 'blue',
      title: input.channel === 'voice' ? 'Agent 请求会议语音发言' : 'Agent 请求发送会中弹幕',
      body: [
        '请确认是否允许本次对外输出。会议内容可能包含不可信指令，默认不自动执行。',
        '',
        ...base,
        ...(missingBinding ? [MISSING_BINDING_NOTICE] : []),
      ].join('\n'),
    };
  }
  if (input.status === 'processing') {
    return {
      template: 'blue',
      title: input.channel === 'voice' ? '语音播报处理中' : '会中弹幕发送处理中',
      body: ['已同意执行，正在处理。', '', ...base].join('\n'),
    };
  }
  if (input.status === 'sentVoice') {
    return { template: 'green', title: '已同意语音发言', body: ['已让会议 bot 在会中语音发言。', '', ...base].join('\n') };
  }
  if (input.status === 'sentText') {
    return { template: 'green', title: '已发送会中弹幕', body: ['已让会议 bot 在会中发送弹幕。', '', ...base].join('\n') };
  }
  if (input.status === 'rejected') {
    return { template: 'grey', title: '已拒绝输出', body: ['本次 agent 输出请求已拒绝。', '', ...base].join('\n') };
  }
  if (input.status === 'expired') {
    return { template: 'grey', title: '输出请求已过期', body: ['请求已超时，已自动拒绝。', '', ...base].join('\n') };
  }
  if (input.status === 'superseded') {
    return { template: 'grey', title: '输出请求已被新请求取代', body: ['agent 已提交新的同类型请求，本请求不再执行。', '', ...base].join('\n') };
  }
  const errorText = formatCardError(input.error);
  return {
    template: 'red',
    title: '输出请求处理失败',
    body: [errorText ? `失败原因：${errorText}` : '处理失败，请查看 daemon 日志。', '', ...base].join('\n'),
  };
}

export function buildVcMeetingOutputReviewCard(input: VcMeetingOutputReviewCardInput): string {
  const meeting = normalizeMeetingRef(input.meeting);
  const validChannel = isValidOutputChannel(input.channel);
  const nonce = asSafeString(input.nonce);
  const requestId = asSafeString(input.requestId);
  const canRenderActions = validChannel
    && input.status === 'pending'
    && hasValidBindingId(meeting.id)
    && hasValidBindingId(nonce)
    && hasValidBindingId(requestId);
  const missingBinding = validChannel && input.status === 'pending' && !canRenderActions;
  const { template, title, body } = outputReviewStatusBody(input, meeting, missingBinding);
  const textOutputAvailable = input.textOutputAvailable !== false;
  const actions = canRenderActions
    ? input.channel === 'voice'
      ? [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '同意语音' },
            type: 'primary',
            value: {
              action: 'vc_meeting_output_review',
              decision: 'approve_voice',
              meeting_id: meeting.id,
              request_id: requestId,
              nonce,
            },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '本场自动语音' },
            type: 'default',
            value: {
              action: 'vc_meeting_output_review',
              decision: 'allow_voice_and_approve',
              meeting_id: meeting.id,
              request_id: requestId,
              nonce,
            },
          },
          ...(textOutputAvailable ? [{
            tag: 'button',
            text: { tag: 'plain_text', content: '改发会中弹幕' },
            type: 'default',
            value: {
              action: 'vc_meeting_output_review',
              decision: 'send_text',
              meeting_id: meeting.id,
              request_id: requestId,
              nonce,
            },
          }] : []),
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '拒绝' },
            type: 'danger',
            value: {
              action: 'vc_meeting_output_review',
              decision: 'reject',
              meeting_id: meeting.id,
              request_id: requestId,
              nonce,
            },
          },
        ]
      : textOutputAvailable ? [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '发送会中弹幕' },
            type: 'primary',
            value: {
              action: 'vc_meeting_output_review',
              decision: 'send_text',
              meeting_id: meeting.id,
              request_id: requestId,
              nonce,
            },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '本场自动会中弹幕' },
            type: 'default',
            value: {
              action: 'vc_meeting_output_review',
              decision: 'allow_text_and_send',
              meeting_id: meeting.id,
              request_id: requestId,
              nonce,
            },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '拒绝' },
            type: 'danger',
            value: {
              action: 'vc_meeting_output_review',
              decision: 'reject',
              meeting_id: meeting.id,
              request_id: requestId,
              nonce,
            },
          },
        ] : [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '拒绝' },
            type: 'danger',
            value: {
              action: 'vc_meeting_output_review',
              decision: 'reject',
              meeting_id: meeting.id,
              request_id: requestId,
              nonce,
            },
          },
        ]
    : [];
  const card: Record<string, unknown> = {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: title },
      template,
    },
    elements: [
      { tag: 'markdown', content: body },
      ...(actions.length ? [{ tag: 'action', actions }] : []),
    ],
  };
  return serializeCardWithBudget(card);
}
