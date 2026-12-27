import { createHmac } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubSecrets } from '../services/insight/scrub.js';
import { isTraceSecretKey, scrubTraceArtifactText } from '../services/oncall-trace-scrub.js';

export const MAX_BUNDLE_JSON_DEPTH = 64;
export const MAX_EXPORT_INNER_DEPTH = 56;
export const MAX_REDACTION_DEPTH = MAX_EXPORT_INNER_DEPTH;
const MAX_NESTED_JSON_CHARS = 512 * 1024;
const MAX_NESTED_JSON_DEPTH = 6;
const MAX_COLLECTED_NAMES = 512;
const MAX_NAME_ARRAY_ITEMS = 64;

// Allow leading underscore (e.g. prefix_ou_123) and 1+ suffix chars to match
// FEISHU_ID_EXACT_RE with no boundary gap across all 6 Feishu ID prefixes.
export const FEISHU_ID_SOURCE = '(?<![A-Za-z0-9])(cli|ou|oc|on|omt|om)_[A-Za-z0-9_-]{1,128}';
export const FEISHU_ID_RE = new RegExp(FEISHU_ID_SOURCE, 'g');
export const FEISHU_ID_TEST_RE = new RegExp(FEISHU_ID_SOURCE);
export const FEISHU_ID_EXACT_RE = /^(cli|ou|oc|on|omt|om)_[A-Za-z0-9_-]{1,128}$/;

const PATH_DELIM_CLASS = `\\s"'` + '`' + `<>()[\\]{},;:，。；！？（）【】「」`;
const PATH_TAIL = `[^${PATH_DELIM_CLASS}]*`;
const HOST_USER_SEG = `[^\\/${PATH_DELIM_CLASS}\\\\]+`;
const WIN_PATH_SEP = `(?:\\\\{1,7}|\\/)`;
const WIN_HOST_ROOT = `(?:[Uu][Ss][Ee][Rr][Ss]|[Pp][Rr][Oo][Gg][Rr][Aa][Mm][Dd][Aa][Tt][Aa]|[Tt][Ee][Mm][Pp])`;
const WIN_PATH_TAIL = `(?:[^${PATH_DELIM_CLASS}\\\\]|\\\\(?!["']))*`;
// Colon is allowed before the path (e.g. cwd:/Users/..., PATH=/opt/a:/srv/b)
// while alphanumeric/dot/slash/backslash prefixes stay excluded so URL paths
// such as https://example.com/opt/a remain intact.
const HOST_PATH_SOURCE =
  `(?<![A-Za-z0-9_./\\\\])(?:file:\\/\\/)?(?:` +
    `\\/(?:Users|home|Volumes)\\/${HOST_USER_SEG}(?:\\/${PATH_TAIL})?` +
    `|\\/root(?:\\/${PATH_TAIL}|(?=$|[${PATH_DELIM_CLASS}]))` +
    `|\\/(?:srv|opt|mnt|var|etc|private|tmp)\\/${PATH_TAIL}` +
  `)|(?<![A-Za-z0-9_./\\\\])(?:file:\\/{2,3})?[A-Za-z]:${WIN_PATH_SEP}${WIN_HOST_ROOT}${WIN_PATH_SEP}${WIN_PATH_TAIL}`;
export const HOST_PATH_RE = new RegExp(HOST_PATH_SOURCE, 'g');

const LS_OWNER_RE = /^([dlcbps-][rwxstST-]{9}[@+]?\s+\d+\s+)\S+(\s+)\S+/gm;
const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/)([^\s/@"'`<>]+)@/g;
const PSEUDONYM_RE = /^(?:app|u|c|m|t)_[a-f0-9]{12}$/;
const TRACE_DIR_BASENAME_RE = /^\d{8}-\d{6}-(.+)-[A-Za-z0-9_-]{4,16}$/;
const FALLBACK_CHAT_SLUG_RE = /^chat-[A-Za-z0-9_-]+$/;
const PLACEHOLDER_RE = /^<[^>]{1,48}>$/;
const ASCII_ONLY_RE = /^[\x00-\x7f]+$/;
const PURE_PUNCT_OR_DIGIT_RE = /^[\d\s\-_./:+@#$%^&*=~`'".,!?()[\]{}<>|\\]+$/;

export const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALWAYS_REDACT_PATH_KEYS = new Set([
  'workingDir', 'transcriptPath', 'root', 'oncallTraceDir', 'oncallTraceRoot', 'transcript', 'cwd',
  'working_dir', 'transcript_path', 'homeDir', 'home_dir',
]);
const PATH_VALUE_KEYS = new Set(['path', 'filePath', 'file_path']);
const STRUCTURAL_ID_KEYS = new Set([
  'id', 'sessionId', 'cliSessionId', 'originalSessionId', 'forkSourceSessionId', 'traceId', 'turnId',
  'chatId', 'chatRef', 'rootMessageId', 'messageId', 'rootId', 'parentId', 'threadId',
  'feedbackId', 'supersedesFeedbackId', 'deliveryId', 'callId', 'larkAppId',
  'senderOpenId', 'ownerOpenId', 'openId', 'unionId', 'openChatId', 'appId',
  'reasonKey', 'versionsFile', 'repoVersionsFile', 'inputFile', 'toolFilesIndex',
  'snapshot', 'file', 'recordedFeedbackKeys', 'interruptedFeedbackKeys', 'messageKeys',
]);
// Explicit whitelist of Botmux-owned metadata child containers allowed to
// keep STRUCTURAL_ID_KEYS credential exemption. All other nested objects
// (including tool_call.input, output, args, data, payload, evidence,
// conversationDelta, and any unlisted business object) default to false.
const TRUSTED_ENVELOPE_CHILD_KEYS = new Set([
  'threadFollowup', 'chatFollowup', 'startVersions', 'repos',
  'messageCursor', 'artifactCursor', 'loadedSkills', 'skillsHash',
  'toolFiles', 'usage', 'metrics',
]);
const SKILL_OR_TOOL_VALUE_KEYS = new Set(['toolName', 'tool_name', 'skillName', 'skill_name']);
const SKILL_OR_TOOL_ARRAY_KEYS = new Set(['loadedSkills', 'skills', 'tools']);
const SKILL_OR_TOOL_OBJECT_PARENT_KEYS = new Set([
  'loadedSkills', 'skills', 'skill', 'tools', 'tool', 'toolFiles', 'toolCalls', 'tool_calls',
]);
// Fixed Botmux Trace & bundle protocol keys skipped by leak-check key scanning
// so a chatName like "events" never triggers a false residual-name error on
// structural envelope keys.
const PROTOCOL_KEYS = new Set([
  'schemaVersion', 'format', 'exportedAt', 'contributor', 'redacted', 'traceCount', 'sha256', 'envelopeSha256', 'traces',
  'traceId', 'sessionId', 'cliSessionId', 'originalSessionId', 'forkSourceSessionId',
  'mode', 'traceMode', 'scope', 'status', 'terminalStatus', 'cliId', 'model',
  'chatRef', 'chatLabel', 'chatId', 'chatType', 'larkAppId', 'rootMessageId', 'messageId', 'rootId', 'parentId', 'threadId', 'turnId',
  'createdAt', 'updatedAt', 'closedAt', 'at', 'timestamp', 'turnCount', 'loadedSkills',
  'meta', 'origin', 'summary', 'events', 'metrics',
  'eventsTruncated', 'metricsPartial', 'invalidEventCount', 'scanLimitReached',
  'toolCallCount', 'errorCount', 'durationMs', 'inputTokens', 'outputTokens', 'totalTokens',
  'cachedTokens', 'reasoningTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens',
  'input_tokens', 'output_tokens', 'total_tokens', 'usage',
  'type', 'kind', 'value', 'text', 'note', 'prompt', 'reason', 'reasonKey', 'error', 'seq', 'truncated', 'skipped',
  'senderOpenId', 'ownerOpenId', 'openId', 'unionId', 'openChatId', 'appId', 'senderId', 'senderType',
  'workingDir', 'transcriptPath', 'transcript', 'cwd', 'root', 'path', 'filePath', 'file_path', 'file',
  'toolFiles', 'toolFilesIndex', 'toolFilesOmitted', 'bytedcliFilesCount', 'toolName', 'tool_name', 'skillName', 'skill_name',
  'callId', 'toolCallId', 'recordedTurnIds', 'recordedFeedbackKeys', 'interruptedFeedbackKeys', 'messageKeys',
  'artifactCursor', 'messageCursor', 'offset', 'versionsFile', 'repoVersionsFile', 'inputFile', 'snapshot',
  'threadFollowup', 'chatFollowup', 'followupAfter', 'protectedGap', 'protectedResults', 'protected', 'expired',
  'conversationDelta', 'messages', 'author', 'event', 'evidence', 'output', 'input', 'result',
  'skills', 'skill', 'tools', 'tool', 'name', 'id', 'deliveryId', 'feedbackId', 'supersedesFeedbackId',
  'senderName', 'sender_name', 'displayName', 'display_name', 'userName', 'user_name', 'username',
  'authorName', 'author_name', 'realName', 'real_name', 'nickName', 'nick_name', 'nickname',
  'enName', 'en_name', 'cnName', 'cn_name', 'fullName', 'full_name', 'memberName', 'member_name',
  'ownerName', 'owner_name', 'creatorName', 'creator_name', 'operatorName', 'operator_name',
  'assigneeName', 'assignee_name', 'inviterName', 'inviter_name', 'requesterName', 'requester_name',
  'mentionName', 'mention_name', 'senderDisplayName', 'sender_display_name',
  'from_user', 'fromUser', 'to_chatters', 'toChatters',
  'chatName', 'chat_name', 'groupName', 'group_name', 'chatDisplayName', 'chat_display_name',
  'openChatName', 'open_chat_name', 'conversationName', 'conversation_name',
]);
const KNOWN_ID_VALUE_KEYS = new Set([
  'larkAppId', 'chatId', 'chatRef', 'senderOpenId', 'ownerOpenId', 'openId', 'unionId',
  'openChatId', 'appId', 'rootMessageId', 'messageId', 'rootId', 'parentId', 'threadId',
  'senderId', 'open_id', 'user_id', 'union_id', 'chat_id', 'open_chat_id', 'sender_id',
  'sender_open_id', 'owner_open_id', 'message_id', 'root_id', 'parent_id', 'thread_id', 'app_id',
]);
const NUMERIC_METRIC_KEYS = new Set([
  'inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'reasoningTokens',
  'cacheReadInputTokens', 'cacheCreationInputTokens',
  'input_tokens', 'output_tokens', 'total_tokens',
]);

const PERSON_NAME_KEYS = new Set([
  'senderName', 'sender_name',
  'displayName', 'display_name',
  'userName', 'user_name', 'username',
  'authorName', 'author_name',
  'realName', 'real_name',
  'nickName', 'nick_name', 'nickname',
  'enName', 'en_name', 'cnName', 'cn_name', 'fullName', 'full_name',
  'memberName', 'member_name',
  'ownerName', 'owner_name',
  'creatorName', 'creator_name',
  'operatorName', 'operator_name',
  'assigneeName', 'assignee_name',
  'inviterName', 'inviter_name',
  'requesterName', 'requester_name',
  'mentionName', 'mention_name',
  'senderDisplayName', 'sender_display_name',
]);
const PERSON_NAME_ARRAY_KEYS = new Set([
  'from_user', 'fromUser', 'to_chatters', 'toChatters',
]);
const CHAT_NAME_KEYS = new Set([
  'chatName', 'chat_name',
  'groupName', 'group_name',
  'chatDisplayName', 'chat_display_name',
  'openChatName', 'open_chat_name',
  'conversationName', 'conversation_name',
]);
const PERSON_SIBLING_KEYS = new Set([
  'open_id', 'openId', 'senderOpenId', 'sender_open_id',
  'user_id', 'userId', 'union_id', 'unionId',
  'senderId', 'sender_id', 'senderType', 'sender_type',
  'member_id', 'memberId', 'employee_id', 'employeeId',
  'tenant_key', 'avatar', 'avatar_url', 'email', 'mobile',
]);
const PERSON_PARENT_KEYS = new Set([
  'sender', 'user', 'users', 'author', 'member', 'members',
  'mention', 'mentions', 'mentioned', 'owner', 'creator', 'operator',
  'participants', 'recipients', 'atUsers', 'at_users', 'from',
  'assignee', 'reviewers', 'collaborators', 'person', 'people', 'actor',
  'requester', 'inviter', 'operator_info', 'from_user', 'fromUser',
  'to_chatters', 'toChatters',
]);
const CHAT_SIBLING_KEYS = new Set([
  'chat_id', 'chatId', 'open_chat_id', 'openChatId', 'chat_mode', 'group_message_type',
]);
const CHAT_PARENT_KEYS = new Set(['chat', 'chats', 'group', 'groups']);
const NON_PERSON_PARENT_KEYS = new Set([
  'loadedSkills', 'skills', 'skill', 'tools', 'tool', 'toolFiles', 'toolCalls', 'tool_calls',
  'plugins', 'plugin', 'repositories', 'repos', 'files', 'headers', 'parameters', 'args',
  'arguments', 'commands', 'command', 'functions', 'function',
]);
const NON_PERSON_SIBLING_KEYS = new Set([
  'toolName', 'tool_name', 'sha256', 'skipped', 'callId', 'toolCallId',
  'arguments', 'parameters', 'inputSchema', 'input_schema',
]);

const CHAT_FREE_TEXT_STOP_WORDS = new Set([
  '测试', '调试', '告警', '报警', '值班', '故障', '应急', '问题', '日志', '系统',
  '服务', '运维', '研发', '开发', '后端', '前端', '产品', '项目', '团队', '日常',
  '闲聊', '群聊', '私聊', '通知', '消息', '文档', '助手', '发布', '上线', '巡检',
  '监控', '反馈', '工单', '支持', '咨询', '讨论', '汇总', '同步', '工作', '任务',
  '配置', '数据', '平台', '接口', '核心', '临时', '内部', '外部', '公共', '默认',
]);
const GENERIC_USERNAMES = new Set([
  'root', 'user', 'admin', 'test', 'runner', 'node', 'bun', 'ubuntu', 'debian', 'alpine',
  'coder', 'dev', 'app', 'bot', 'botmux', 'staff', 'wheel', 'nobody', 'ci', 'agent',
]);
const NAME_STOP_WORDS = new Set([
  'oncall', 'bot', 'chat', 'group', 'ops', 'dev', 'prod', 'test', 'team', 'general',
  'trace', 'alert', 'p0', 'p1', 'p2', 'p3', 'api', 'web', 'app', 'service', 'system',
  'server', 'db', 'sync', 'info', 'warn', 'error', 'debug', 'log', 'logs', 'file',
  'tool', 'skill', 'task', 'issue', 'pr', 'ci', 'cd', 'repo', 'code', 'work', 'data',
  'user', 'assistant', 'admin', 'root', 'help', 'support', 'incident', 'daily', 'weekly',
  'feishu', 'lark', 'private', 'public', 'secret', 'default', 'active', 'closed',
  'success', 'failed', 'status', 'value', 'name', 'text', 'content', 'message', 'type',
  'kind', 'event', 'turn', 'session', 'thread', 'parent', 'origin', 'summary', 'output',
  'input', 'result', 'time', 'date', 'true', 'false', 'null', 'undefined', 'unknown',
  'anonymous', 'none', 'local', 'ok', 'p2p', 'workspace', 'person', 'redacted',
  'codex', 'claude', 'gemini', 'antigravity', 'grok', 'cursor', 'copilot', 'bash',
  'read', 'write', 'edit', 'grep', 'glob', 'exec', 'shell', 'python', 'node', 'bun',
  'git', 'triage', 'deploy', 'build', 'release', 'infra', 'backend', 'frontend',
  'platform', 'core', 'main', 'master', 'topic', 'channel', 'project', 'folder',
  'script', 'config', 'report', 'metric', 'metrics', 'model', 'prompt', 'answer',
  'reply', 'query', 'search', 'update', 'create', 'delete', 'check', 'verify',
  'watch', 'monitor', 'agent', 'worker', 'daemon', 'client', 'hub', 'wiki', 'doc',
  'docs', 'note', 'notes',
]);

export type RedactionLeakCategory =
  | 'feishu_id'
  | 'private_key'
  | 'person_name'
  | 'chat_name';

export class TraceRedactionLeakError extends Error {
  readonly category: RedactionLeakCategory;
  constructor(category: RedactionLeakCategory) {
    super(`redaction leak check failed: residual ${category}`);
    this.name = 'TraceRedactionLeakError';
    this.category = category;
  }
}

export interface TraceRedactor {
  pseudonymizeId(raw: string): string;
  collect(value: unknown, key?: string, depth?: number, jsonDepth?: number, parentKey?: string): void;
  scrubText(raw: string): string;
  scrubSkillOrToolName(raw: string): string;
  sanitizeValue(value: unknown, key?: string, depth?: number, jsonDepth?: number, parentKey?: string): unknown;
  assertNoLeak(target: unknown): void;
}

export interface ExportRedactionBase {
  pseudonymizeId(raw: string): string;
  scrubBaseText(raw: string): string;
  forTrace(dirBasename?: string, hasMetaChatName?: boolean, traceMeta?: Record<string, unknown>): TraceRedactor;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildPrefixPathRegex(prefix: string | undefined): RegExp | null {
  if (!prefix || prefix === sep || prefix.length <= 1) return null;
  const trimmed = prefix.replace(/[/\\]+$/, '');
  if (!trimmed || trimmed.length <= 1) return null;
  return new RegExp(
    `(?<![A-Za-z0-9_./\\\\])(?:file:\\/\\/)?${escapeRegExp(trimmed)}(?:[/\\\\]${PATH_TAIL}|(?=$|[${PATH_DELIM_CLASS}]))`,
    'g',
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isAsciiWhitespaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function isHorizontalWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9;
}

function isAsciiAlphaNumCode(code: number): boolean {
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57);
}

function isPemLabelCharCode(upper: string, cur: number, fwd: number): boolean {
  const code = upper.charCodeAt(cur);
  if ((code >= 65 && code <= 90)
    || (code >= 48 && code <= 57)
    || code === 32
    || code === 9
    || code === 95) {
    return true;
  }
  // Allow single hyphen inside labels (e.g. PRIVATE-KEY, PUTTY-USER-KEY-FILE-2,
  // NIST P-256 PRIVATE KEY) while stopping at `--` closing fences (`-----`).
  return code === 45 && cur > fwd && upper.charCodeAt(cur + 1) !== 45;
}

function endsWithPrivateOrSecretKeyword(upper: string, fwd: number, cur: number): boolean {
  let end = cur;
  while (end > fwd) {
    const ch = upper.charCodeAt(end - 1);
    if (isAsciiAlphaNumCode(ch)) break;
    end -= 1;
  }
  for (const kw of ['PRIVATE', 'SECRET']) {
    const kwStart = end - kw.length;
    if (kwStart >= fwd
      && upper.startsWith(kw, kwStart)
      && (kwStart === fwd || !isAsciiAlphaNumCode(upper.charCodeAt(kwStart - 1)))) {
      return true;
    }
  }
  return false;
}

function matchesKeyTokenAt(upper: string, pos: number): boolean {
  return pos + 3 <= upper.length
    && upper.charCodeAt(pos) === 75
    && upper.charCodeAt(pos + 1) === 69
    && upper.charCodeAt(pos + 2) === 89
    && (pos + 3 === upper.length || !isAsciiAlphaNumCode(upper.charCodeAt(pos + 3)));
}

function hasDashedPemPrefix(upper: string, keywordPos: number, allowNewline: boolean): boolean {
  let back = keywordPos - 1;
  while (back >= 0 && (allowNewline ? isAsciiWhitespaceCode(upper.charCodeAt(back)) : isHorizontalWhitespaceCode(upper.charCodeAt(back)))) {
    back -= 1;
  }
  return back >= 2
    && upper.charCodeAt(back) === 45
    && upper.charCodeAt(back - 1) === 45
    && upper.charCodeAt(back - 2) === 45;
}

function scanPemMarkerLabelForKey(upper: string, fwd: number, requirePrivateOrSecret: boolean): boolean {
  const maxEnd = Math.min(upper.length, fwd + 43);
  let cur = fwd;
  while (cur < maxEnd) {
    const ch = upper.charCodeAt(cur);
    if (cur - fwd <= 40 && matchesKeyTokenAt(upper, cur)) {
      if (!requirePrivateOrSecret || endsWithPrivateOrSecretKeyword(upper, fwd, cur)) {
        return true;
      }
    }
    if (ch === 10 || ch === 13) {
      if (endsWithPrivateOrSecretKeyword(upper, fwd, cur)) {
        let next = cur + 1;
        while (next < upper.length && isAsciiWhitespaceCode(upper.charCodeAt(next))) next += 1;
        if (next - fwd <= 40 && matchesKeyTokenAt(upper, next)) return true;
      }
      break;
    }
    if (!isPemLabelCharCode(upper, cur, fwd)) break;
    cur += 1;
  }
  return false;
}

/** Linear-time PEM private/secret key header & footer detector. */
export function hasPemKeyLeak(text: string): boolean {
  if (!text.includes('---')) return false;
  const upper = text.toUpperCase();
  let pos = upper.indexOf('BEGIN');
  while (pos !== -1) {
    if (hasDashedPemPrefix(upper, pos, true)) {
      let fwd = pos + 5;
      while (fwd < upper.length && isAsciiWhitespaceCode(upper.charCodeAt(fwd))) fwd += 1;
      if (fwd > pos + 5 && scanPemMarkerLabelForKey(upper, fwd, false)) return true;
      pos = upper.indexOf('BEGIN', fwd);
    } else {
      pos = upper.indexOf('BEGIN', pos + 5);
    }
  }
  pos = upper.indexOf('END');
  while (pos !== -1) {
    if (hasDashedPemPrefix(upper, pos, false)) {
      let fwd = pos + 3;
      while (fwd < upper.length && isHorizontalWhitespaceCode(upper.charCodeAt(fwd))) fwd += 1;
      if (fwd > pos + 3 && scanPemMarkerLabelForKey(upper, fwd, true)) return true;
      pos = upper.indexOf('END', fwd);
    } else {
      pos = upper.indexOf('END', pos + 3);
    }
  }
  return false;
}

function isPreservedSkillOrToolNameField(key: string | undefined, parentKey: string | undefined): boolean {
  if (key && SKILL_OR_TOOL_VALUE_KEYS.has(key)) return true;
  if (key === undefined && parentKey && SKILL_OR_TOOL_ARRAY_KEYS.has(parentKey)) return true;
  return false;
}

function isSkillOrToolObject(obj: Record<string, unknown>, parentKey: string | undefined): boolean {
  if (parentKey && SKILL_OR_TOOL_OBJECT_PARENT_KEYS.has(parentKey)) return true;
  for (const k of Object.keys(obj)) {
    if (NON_PERSON_SIBLING_KEYS.has(k)) return true;
  }
  return false;
}

export function stripForbiddenKeys(value: unknown, depth = 0): unknown {
  if (depth > MAX_EXPORT_INNER_DEPTH) return null;
  if (value === null || typeof value !== 'object') {
    return typeof value === 'number' && !Number.isFinite(value) ? null : value;
  }
  if (Array.isArray(value)) return value.map(item => stripForbiddenKeys(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_JSON_KEYS.has(k) || v === undefined || k === 'pendingAppend') continue;
    out[k] = stripForbiddenKeys(v, depth + 1);
  }
  return out;
}

function looksLikeHostPath(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith('/')
    || trimmed === '~'
    || trimmed.startsWith('~/')
    || /^file:\/\//i.test(trimmed)
    || /^[A-Za-z]:[\\/]/.test(trimmed);
}

function looksLikeJsonContainer(trimmed: string): boolean {
  if (trimmed.length < 2 || trimmed.length > MAX_NESTED_JSON_CHARS) return false;
  return (trimmed[0] === '{' && trimmed[trimmed.length - 1] === '}')
    || (trimmed[0] === '[' && trimmed[trimmed.length - 1] === ']');
}

function tryParseJsonContainer(trimmed: string): unknown {
  if (!looksLikeJsonContainer(trimmed)) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function decodeJsonEscapesOnce(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw
      .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\(["\\/])/g, '$1')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t');
  }
}

function escapeLevelFromBackslashes(bsLen: number): number {
  if (bsLen === 0) return 0;
  if (bsLen === 1) return 1;
  if (bsLen === 3) return 2;
  if (bsLen === 7) return 3;
  return -1;
}

function decodeEscapedString(rawInner: string, level: number): string {
  let current = rawInner;
  for (let i = 0; i <= level; i += 1) {
    current = decodeJsonEscapesOnce(current);
  }
  return current;
}

function readEscapedJsonString(
  text: string,
  start: number,
  bs: string,
): { rawInner: string; valueEnd: number; terminated: boolean } | null {
  const delim = bs + '"';
  if (!text.startsWith(delim, start)) return null;
  const contentStart = start + delim.length;
  const n = bs.length;
  let i = contentStart;
  if (n === 0) {
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        return { rawInner: text.slice(contentStart, i), valueEnd: i + 1, terminated: true };
      }
      i += 1;
    }
    return { rawInner: text.slice(contentStart), valueEnd: text.length, terminated: false };
  }
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      let run = 1;
      while (i + run < text.length && text[i + run] === '\\') run += 1;
      if (text[i + run] === '"') {
        if (run === n) {
          return { rawInner: text.slice(contentStart, i), valueEnd: i + run + 1, terminated: true };
        }
        i += run + 1;
        continue;
      }
      i += run;
      continue;
    }
    if (ch === '"') {
      // Unescaped outer JSON string delimiter terminates this embedded level early.
      return { rawInner: text.slice(contentStart, i), valueEnd: i, terminated: false };
    }
    i += 1;
  }
  return { rawInner: text.slice(contentStart), valueEnd: text.length, terminated: false };
}

function skipWs(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13) i += 1;
    else break;
  }
  return i;
}

const JSON_KEY_RE = /(\\{0,7})"([A-Za-z_][A-Za-z0-9_]{1,40})\\{0,7}"\s*:/g;

function shallowObjectWindow(text: string, keyStart: number, valueEnd: number): string {
  const minPos = Math.max(0, keyStart - 512);
  let left = keyStart;
  let depth = 0;
  while (left > minPos) {
    left -= 1;
    const ch = text[left];
    if (ch === '}' || ch === ']') depth += 1;
    else if (ch === '{' || ch === '[') {
      if (depth === 0) break;
      depth -= 1;
    }
  }
  const maxPos = Math.min(text.length, valueEnd + 512);
  let right = valueEnd;
  depth = 0;
  while (right < maxPos) {
    const ch = text[right];
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      if (depth === 0) break;
      depth -= 1;
    }
    right += 1;
  }
  return text.slice(left, right);
}

function classifyEmbeddedNameKey(text: string, keyStart: number, valueEnd: number): 'person' | 'chat' | undefined {
  const window = shallowObjectWindow(text, keyStart, valueEnd);
  const keys = window.matchAll(JSON_KEY_RE);
  let sawPerson = false;
  let sawChat = false;
  for (const m of keys) {
    const sibling = m[2]!;
    if (NON_PERSON_SIBLING_KEYS.has(sibling)) return undefined;
    if (PERSON_SIBLING_KEYS.has(sibling)) sawPerson = true;
    else if (CHAT_SIBLING_KEYS.has(sibling)) sawChat = true;
  }
  if (sawPerson) return 'person';
  if (sawChat) return 'chat';
  return undefined;
}

function processEmbeddedJsonIdentityFields(
  text: string,
  keepNames: boolean,
  onName: (kind: 'person' | 'chat', raw: string) => void,
  replace: boolean,
  onOverflow?: (kind: 'person' | 'chat') => void,
): string {
  if (!text.includes('"')) return text;
  const keyScan = /(\\{0,7})"([A-Za-z_][A-Za-z0-9_]{1,40})(\\{0,7})"\s*:/g;
  if (text.length > MAX_NESTED_JSON_CHARS) {
    if (onOverflow) {
      const overflowKeyScan = new RegExp(keyScan.source, keyScan.flags);
      let match: RegExpExecArray | null;
      while ((match = overflowKeyScan.exec(text)) !== null) {
        const key = match[2]!;
        if (PERSON_NAME_KEYS.has(key) || PERSON_NAME_ARRAY_KEYS.has(key) || key === 'name') {
          onOverflow('person');
        } else if (!keepNames && CHAT_NAME_KEYS.has(key)) {
          onOverflow('chat');
        }
      }
    }
    return text;
  }
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = keyScan.exec(text)) !== null) {
    const bs = match[1]!;
    const key = match[2]!;
    const closeBs = match[3]!;
    if (bs !== closeBs) continue;
    const level = escapeLevelFromBackslashes(bs.length);
    if (level < 0) continue;
    const isPerson = PERSON_NAME_KEYS.has(key);
    const isPersonArray = PERSON_NAME_ARRAY_KEYS.has(key);
    const isChat = !keepNames && CHAT_NAME_KEYS.has(key);
    const isName = key === 'name';
    if (!isPerson && !isPersonArray && !isChat && !isName) continue;

    const valStart = skipWs(text, match.index + match[0].length);
    if (valStart >= text.length) break;

    if (isPersonArray) {
      if (text[valStart] !== '[') continue;
      let pos = skipWs(text, valStart + 1);
      const replacements: Array<{ start: number; end: number; text: string }> = [];
      let items = 0;
      let terminated = false;
      while (pos < text.length && items < MAX_NAME_ARRAY_ITEMS) {
        if (text[pos] === ']') { terminated = true; pos += 1; break; }
        const str = readEscapedJsonString(text, pos, bs);
        if (!str) break;
        items += 1;
        const decoded = decodeEscapedString(str.rawInner, level).trim();
        if (decoded && !PLACEHOLDER_RE.test(decoded)) {
          onName('person', decoded);
          if (replace) {
            const delim = bs + '"';
            replacements.push({
              start: pos,
              end: str.valueEnd,
              text: str.terminated ? `${delim}<person>${delim}` : `${delim}<person>${bs ? '' : '"'}`,
            });
          }
        }
        pos = skipWs(text, str.valueEnd);
        if (!str.terminated) break;
        if (text[pos] === ',') pos = skipWs(text, pos + 1);
      }
      if (items >= MAX_NAME_ARRAY_ITEMS && !terminated && pos < text.length && text[pos] !== ']') {
        onOverflow?.('person');
      }
      if (replace && replacements.length > 0) {
        out += text.slice(cursor, valStart);
        let segCursor = valStart;
        for (const rep of replacements) {
          out += text.slice(segCursor, rep.start) + rep.text;
          segCursor = rep.end;
        }
        out += text.slice(segCursor, pos);
        cursor = pos;
        keyScan.lastIndex = pos;
      } else if (terminated) {
        keyScan.lastIndex = pos;
      }
      continue;
    }

    const str = readEscapedJsonString(text, valStart, bs);
    if (!str) continue;
    let kind: 'person' | 'chat' | undefined = isPerson ? 'person' : isChat ? 'chat' : undefined;
    if (isName) {
      const classified = classifyEmbeddedNameKey(text, match.index, str.valueEnd);
      if (classified === 'person' || (classified === 'chat' && !keepNames)) kind = classified;
    }
    if (!kind) continue;

    const decoded = decodeEscapedString(str.rawInner, level).trim();
    if (decoded && !PLACEHOLDER_RE.test(decoded)) {
      onName(kind, decoded);
      if (replace) {
        const delim = bs + '"';
        const placeholder = kind === 'chat' ? '<chat>' : '<person>';
        const replacement = str.terminated ? `${delim}${placeholder}${delim}` : `${delim}${placeholder}${bs ? '' : '"'}`;
        out += text.slice(cursor, valStart) + replacement;
        cursor = str.valueEnd;
        keyScan.lastIndex = str.valueEnd;
      }
    }
  }
  if (!replace || cursor === 0) return text;
  return out + text.slice(cursor);
}

const SENDER_TAG_RE = /<sender\b[^>]{0,1024}>/g;
const AT_TAG_RE = /<at\b[^>]{0,512}\b(?:user_id|open_id|id)\s*=\s*(?:"[^">]{1,128}"|'[^'>]{1,128}'|(\\{1,7})"[^"\\>]{1,128}\1")[^>]{0,512}>([^<]{1,128})(<\\{0,7}\/at>)/g;
const TAG_ATTR_RE = /\b(name|sender_name|senderName|display_name|displayName|chat_name|chatName)\s*=\s*(?:"((?:[^"\\>]|\\[^>\r\n]){0,256})"|'((?:[^'\\>]|\\[^>\r\n]){0,256})'|(\\{1,7})")/g;

function decodeTagValue(raw: string, bsLen: number): string {
  if (bsLen > 0) {
    const level = escapeLevelFromBackslashes(bsLen);
    return decodeEscapedString(raw, level > 0 ? level : 1).trim();
  }
  if (!raw.includes('\\')) return raw.trim();
  return decodeJsonEscapesOnce(raw.replace(/\\'/g, "'")).trim();
}

function processTagAttributes(
  tag: string,
  keepNames: boolean,
  onName: (kind: 'person' | 'chat', raw: string) => void,
  replace: boolean,
): string {
  const attrRe = new RegExp(TAG_ATTR_RE.source, TAG_ATTR_RE.flags);
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(tag)) !== null) {
    const attr = match[1]!;
    const dqVal = match[2];
    const sqVal = match[3];
    const escBs = match[4];
    const isChat = attr === 'chat_name' || attr === 'chatName';
    let rawVal: string;
    let delim: string;
    let matchEnd = match.index + match[0].length;
    let bsLen = 0;
    if (dqVal !== undefined) {
      rawVal = dqVal;
      delim = '"';
    } else if (sqVal !== undefined) {
      rawVal = sqVal;
      delim = "'";
    } else if (escBs !== undefined) {
      bsLen = escBs.length;
      const quoteStart = matchEnd - bsLen - 1;
      const str = readEscapedJsonString(tag, quoteStart, escBs);
      if (!str || !str.terminated || str.rawInner.length > 256) continue;
      rawVal = str.rawInner;
      delim = `${escBs}"`;
      matchEnd = str.valueEnd;
      attrRe.lastIndex = matchEnd;
    } else {
      continue;
    }
    if (isChat && keepNames) continue;
    const decoded = decodeTagValue(rawVal, bsLen);
    if (!decoded || PLACEHOLDER_RE.test(decoded)) continue;
    onName(isChat ? 'chat' : 'person', decoded);
    if (replace) {
      out += tag.slice(cursor, match.index) + `${attr}=${delim}${isChat ? '<chat>' : '<person>'}${delim}`;
      cursor = matchEnd;
    }
  }
  if (!replace || cursor === 0) return tag;
  return out + tag.slice(cursor);
}

function processIdentityTags(
  text: string,
  keepNames: boolean,
  onName: (kind: 'person' | 'chat', raw: string) => void,
  replace: boolean,
): string {
  if (!text.includes('<')) return text;
  let result = text;
  if (result.includes('<sender')) {
    result = result.replace(SENDER_TAG_RE, tag => processTagAttributes(tag, keepNames, onName, replace));
  }
  if (result.includes('<at')) {
    result = result.replace(AT_TAG_RE, (full, escBs: string | undefined, inner: string, closeTag: string) => {
      const openEnd = full.indexOf('>');
      const openTagRaw = full.slice(0, openEnd + 1);
      const openTag = processTagAttributes(openTagRaw, keepNames, onName, replace);
      const decoded = decodeTagValue(inner, escBs ? escBs.length : 0);
      if (!decoded || PLACEHOLDER_RE.test(decoded)) {
        return replace && openTag !== openTagRaw ? `${openTag}${full.slice(openEnd + 1)}` : full;
      }
      onName('person', decoded);
      if (!replace) return full;
      return `${openTag}<person>${closeTag}`;
    });
  }
  return result;
}

function classifyNameFieldInObject(
  obj: Record<string, unknown>,
  parentKey: string | undefined,
  keepNames: boolean,
): 'person' | 'chat' | undefined {
  if (parentKey && NON_PERSON_PARENT_KEYS.has(parentKey)) return undefined;
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (NON_PERSON_SIBLING_KEYS.has(k)) return undefined;
  }
  for (const k of keys) {
    if (PERSON_SIBLING_KEYS.has(k)) return 'person';
  }
  if (parentKey && PERSON_PARENT_KEYS.has(parentKey)) return 'person';
  if (!keepNames) {
    for (const k of keys) {
      if (CHAT_SIBLING_KEYS.has(k)) return 'chat';
    }
    if (parentKey && CHAT_PARENT_KEYS.has(parentKey)) return 'chat';
  }
  return undefined;
}

function toJsonUnicodeEscapePattern(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out += code > 0x7f
      ? `\\\\{1,7}u${code.toString(16).padStart(4, '0')}`
      : escapeRegExp(value[i]!);
  }
  return out;
}

function compileNameRegex(names: ReadonlySet<string>, unicodeEscaped = false): RegExp | null {
  if (names.size === 0) return null;
  const sorted = [...names].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  const parts: string[] = [];
  for (const raw of sorted) {
    if (unicodeEscaped) {
      if (ASCII_ONLY_RE.test(raw)) continue;
      parts.push(toJsonUnicodeEscapePattern(raw));
      continue;
    }
    const escaped = escapeRegExp(raw);
    if (ASCII_ONLY_RE.test(raw)) {
      parts.push(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`);
    } else {
      parts.push(escaped);
    }
  }
  if (parts.length === 0) return null;
  return new RegExp(parts.join('|'), unicodeEscaped ? 'gi' : 'g');
}

function isCollectibleName(raw: string, kind: 'person' | 'chat', allowShortAscii: boolean): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > 160) return false;
  if (PLACEHOLDER_RE.test(trimmed)) return false;
  if (PURE_PUNCT_OR_DIGIT_RE.test(trimmed)) return false;
  if (FEISHU_ID_EXACT_RE.test(trimmed) || PSEUDONYM_RE.test(trimmed)) return false;
  if (NAME_STOP_WORDS.has(trimmed.toLowerCase())) return false;
  if (kind === 'chat' && CHAT_FREE_TEXT_STOP_WORDS.has(trimmed)) return false;
  if (ASCII_ONLY_RE.test(trimmed) && !allowShortAscii && trimmed.length < 4 && !/\s/.test(trimmed)) return false;
  return true;
}

function resolveOsUsernameRegex(): RegExp | null {
  try {
    const name = userInfo().username?.trim();
    if (!name || name.length < 3 || GENERIC_USERNAMES.has(name.toLowerCase())) return null;
    return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(name)}(?![A-Za-z0-9])`, 'g');
  } catch {
    return null;
  }
}

export function createExportRedactionBase(salt: Buffer, keepNames: boolean, sourceRoot?: string): ExportRedactionBase {
  const home = homedir();
  const prefixRegexes: RegExp[] = [];
  const seenPrefixes = new Set<string>();
  const addPrefix = (raw: string | undefined) => {
    if (!raw) return;
    const candidates = [raw];
    try {
      const real = realpathSync(raw);
      if (real !== raw) candidates.push(real);
    } catch { /* Ignore unresolved prefix. */ }
    for (const candidate of candidates) {
      if (seenPrefixes.has(candidate)) continue;
      seenPrefixes.add(candidate);
      const re = buildPrefixPathRegex(candidate);
      if (re) prefixRegexes.push(re);
    }
  };
  addPrefix(sourceRoot);
  addPrefix(home);
  const osUsernameRe = resolveOsUsernameRegex();
  const cache = new Map<string, string>();

  const pseudonymizeId = (raw: string): string => {
    const cached = cache.get(raw);
    if (cached) return cached;
    const match = /^(cli|ou|oc|on|omt|om)_/.exec(raw);
    if (!match) return raw;
    const digest = createHmac('sha256', salt).update(raw).digest('hex').slice(0, 12);
    const kind = match[1]!;
    const prefix = kind === 'cli' ? 'app'
      : kind === 'oc' ? 'c'
      : kind === 'om' ? 'm'
      : kind === 'omt' ? 't'
      : 'u';
    const next = `${prefix}_${digest}`;
    cache.set(raw, next);
    return next;
  };

  const scrubBaseText = (raw: string): string => {
    let text = scrubSecrets(scrubTraceArtifactText(raw));
    text = text.replace(URL_USERINFO_RE, (full, scheme: string, userinfo: string) =>
      userinfo === '<redacted>' ? full : `${scheme}<redacted>@`);
    for (const re of prefixRegexes) {
      re.lastIndex = 0;
      text = text.replace(re, '<workspace>');
    }
    text = text.replace(HOST_PATH_RE, '<workspace>');
    text = text.replace(LS_OWNER_RE, '$1<user>$2<group>');
    if (osUsernameRe) {
      osUsernameRe.lastIndex = 0;
      text = text.replace(osUsernameRe, '<user>');
    }
    text = text.replace(FEISHU_ID_RE, token => pseudonymizeId(token));
    return text;
  };

  const forTrace = (dirBasename?: string, hasMetaChatName = false, traceMeta?: Record<string, unknown>): TraceRedactor => {
    const tracePrefixRegexes: RegExp[] = [];
    const seenTracePrefixes = new Set<string>();
    const addTracePrefix = (raw: unknown) => {
      if (typeof raw !== 'string') return;
      const prefix = raw.trim();
      if (!prefix || prefix.length > 4096 || !looksLikeHostPath(prefix)) return;
      const candidates = [prefix];
      if (/^file:\/\//i.test(prefix)) {
        try {
          const asPath = fileURLToPath(prefix);
          if (asPath !== prefix) candidates.push(asPath);
        } catch { /* Keep the URL spelling when it cannot be converted. */ }
      }
      for (const candidate of [...candidates]) {
        try {
          const real = realpathSync(candidate);
          if (real !== candidate) candidates.push(real);
        } catch { /* Ignore unresolved trace-local prefix. */ }
      }
      for (const candidate of candidates) {
        if (seenTracePrefixes.has(candidate)) continue;
        seenTracePrefixes.add(candidate);
        const re = buildPrefixPathRegex(candidate);
        if (re) tracePrefixRegexes.push(re);
      }
    };
    if (traceMeta) {
      for (const key of [...ALWAYS_REDACT_PATH_KEYS, ...PATH_VALUE_KEYS]) addTracePrefix(traceMeta[key]);
    }
    const scrubTraceBaseText = (raw: string): string => {
      let text = scrubBaseText(raw);
      for (const re of tracePrefixRegexes) {
        re.lastIndex = 0;
        text = text.replace(re, '<workspace>');
      }
      return text;
    };

    const personNames = new Set<string>();
    const chatNames = new Set<string>();
    const incompleteKinds = new Set<'person_name' | 'chat_name'>();
    let dirty = true;
    let personRe: RegExp | null = null;
    let personEscRe: RegExp | null = null;
    let chatRe: RegExp | null = null;
    let chatEscRe: RegExp | null = null;

    const addName = (kind: 'person' | 'chat', raw: string, includeSegments = false) => {
      if (kind === 'chat' && keepNames) return;
      const target = kind === 'chat' ? chatNames : personNames;
      const overflowKind = kind === 'chat' ? 'chat_name' as const : 'person_name' as const;
      const addOne = (value: string, allowShortAscii: boolean): void => {
        const cleaned = value.trim();
        if (!isCollectibleName(cleaned, kind, allowShortAscii) || target.has(cleaned)) return;
        if (target.size >= MAX_COLLECTED_NAMES) {
          incompleteKinds.add(overflowKind);
          return;
        }
        target.add(cleaned);
        dirty = true;
      };
      const trimmed = raw.trim();
      addOne(trimmed, kind === 'person');
      if (includeSegments) {
        for (const seg of trimmed.split(/[-_/|｜、，,\s()（）【】[\]]+/)) {
          if (incompleteKinds.has(overflowKind)) break;
          addOne(seg, false);
        }
      }
    };

    if (dirBasename && !keepNames) {
      const m = TRACE_DIR_BASENAME_RE.exec(dirBasename);
      if (m) {
        addName('chat', dirBasename, false);
        const slug = m[1]!;
        // Only treat the folder slug as a chat-name source when meta.chatName
        // exists; otherwise sessionTracePath embeds the session's prompt title.
        if (hasMetaChatName && !FALLBACK_CHAT_SLUG_RE.test(slug)) {
          addName('chat', slug, slug.split(/[-_]+/).filter(Boolean).length <= 3);
        }
      }
    }

    const ensureCompiled = () => {
      if (!dirty) return;
      personRe = compileNameRegex(personNames, false);
      personEscRe = compileNameRegex(personNames, true);
      chatRe = keepNames ? null : compileNameRegex(chatNames, false);
      chatEscRe = keepNames ? null : compileNameRegex(chatNames, true);
      dirty = false;
    };

    const collectString = (value: string, key: string | undefined, jsonDepth: number) => {
      if (key && PERSON_NAME_KEYS.has(key)) addName('person', value, false);
      else if (key && CHAT_NAME_KEYS.has(key)) addName('chat', value, true);
      if (jsonDepth < MAX_NESTED_JSON_DEPTH) {
        const trimmed = value.trim();
        const parsed = tryParseJsonContainer(trimmed);
        if (parsed !== undefined) {
          collect(parsed, undefined, 0, jsonDepth + 1, undefined);
          return;
        }
      }
      processEmbeddedJsonIdentityFields(value, keepNames, (kind, raw) => addName(kind, raw, kind === 'chat'), false,
        kind => incompleteKinds.add(kind === 'chat' ? 'chat_name' : 'person_name'));
      processIdentityTags(value, keepNames, (kind, raw) => addName(kind, raw, kind === 'chat'), false);
    };

    const collect = (
      value: unknown,
      key?: string,
      depth = 0,
      jsonDepth = 0,
      parentKey?: string,
    ): void => {
      if (depth > MAX_REDACTION_DEPTH || value === null || value === undefined) return;
      if (typeof value === 'string') {
        collectString(value, key, jsonDepth);
        return;
      }
      if (Array.isArray(value)) {
        const isPersonArray = key !== undefined && PERSON_NAME_ARRAY_KEYS.has(key);
        for (const item of value) {
          if (isPersonArray && typeof item === 'string') {
            addName('person', item, false);
          } else {
            collect(item, undefined, depth + 1, jsonDepth, key ?? parentKey);
          }
        }
        return;
      }
      if (isPlainRecord(value)) {
        const nameKind = typeof value.name === 'string'
          ? classifyNameFieldInObject(value, key ?? parentKey, keepNames)
          : undefined;
        if (nameKind && typeof value.name === 'string') {
          addName(nameKind, value.name, nameKind === 'chat');
        }
        for (const [entryKey, entryVal] of Object.entries(value)) {
          if (FORBIDDEN_JSON_KEYS.has(entryKey) || entryVal === undefined || entryKey === 'pendingAppend') continue;
          if (entryKey === 'name' && nameKind) continue;
          collect(entryVal, entryKey, depth + 1, jsonDepth, key ?? parentKey);
        }
      }
    };

    const replaceKnownNames = (input: string): string => {
      ensureCompiled();
      let text = input;
      if (chatRe) text = text.replace(chatRe, '<chat>');
      if (personRe) text = text.replace(personRe, '<person>');
      if (text.includes('\\u') || text.includes('\\U')) {
        if (chatEscRe) text = text.replace(chatEscRe, '<chat>');
        if (personEscRe) text = text.replace(personEscRe, '<person>');
      }
      return text;
    };

    const scrubText = (raw: string): string => {
      let text = processEmbeddedJsonIdentityFields(raw, keepNames, (kind, val) => addName(kind, val, kind === 'chat'), true,
        kind => incompleteKinds.add(kind === 'chat' ? 'chat_name' : 'person_name'));
      text = processIdentityTags(text, keepNames, (kind, val) => addName(kind, val, kind === 'chat'), true);
      text = scrubTraceBaseText(text);
      text = replaceKnownNames(text);
      return text;
    };

    const scrubSkillOrToolName = (raw: string): string => scrubTraceBaseText(raw);

    const sanitizeObjectKey = (entryKey: string, preserveProtocolKey: boolean): string => {
      if (preserveProtocolKey && PROTOCOL_KEYS.has(entryKey)) return entryKey;
      const cleaned = scrubText(entryKey);
      return FORBIDDEN_JSON_KEYS.has(cleaned) ? '<redacted-key>' : cleaned;
    };

    const sanitizeValue = (
      value: unknown,
      key?: string,
      depth = 0,
      jsonDepth = 0,
      parentKey?: string,
      inTrustedEnvelope = true,
    ): unknown => {
      if (depth > MAX_EXPORT_INNER_DEPTH) return '<truncated>';
      if (value === null || value === undefined) return value;
      if (typeof value === 'number') return Number.isFinite(value) ? value : null;
      if (typeof value === 'boolean') return value;
      if (typeof value === 'string') {
        if (key && ALWAYS_REDACT_PATH_KEYS.has(key)) return '<workspace>';
        if (key && PATH_VALUE_KEYS.has(key) && looksLikeHostPath(value)) return '<workspace>';
        if (key && PERSON_NAME_KEYS.has(key)) return value.trim() ? '<person>' : '';
        if (key && KNOWN_ID_VALUE_KEYS.has(key) && FEISHU_ID_EXACT_RE.test(value)) {
          return pseudonymizeId(value);
        }
        if (isPreservedSkillOrToolNameField(key, parentKey)) {
          return scrubSkillOrToolName(value);
        }
        if (jsonDepth < MAX_NESTED_JSON_DEPTH) {
          const trimmed = value.trim();
          const parsed = tryParseJsonContainer(trimmed);
          if (parsed !== undefined) {
            const cleaned = sanitizeValue(parsed, undefined, depth + 1, jsonDepth + 1, undefined, false);
            return JSON.stringify(cleaned);
          }
        }
        return scrubText(value);
      }
      if (Array.isArray(value)) {
        const isPersonArray = key !== undefined && PERSON_NAME_ARRAY_KEYS.has(key);
        const itemTrusted = jsonDepth === 0
          && inTrustedEnvelope
          && key !== undefined
          && TRUSTED_ENVELOPE_CHILD_KEYS.has(key);
        return value.map(item => {
          if (isPersonArray && typeof item === 'string') return item.trim() ? '<person>' : '';
          return sanitizeValue(item, undefined, depth + 1, jsonDepth, key ?? parentKey, itemTrusted);
        });
      }
      if (typeof value === 'object') {
        const record = value as Record<string, unknown>;
        const effectiveParent = key ?? parentKey;
        const nameKind = typeof record.name === 'string'
          ? classifyNameFieldInObject(record, effectiveParent, keepNames)
          : undefined;
        const preserveSkillOrToolName = typeof record.name === 'string'
          && !nameKind
          && isSkillOrToolObject(record, effectiveParent);
        const allowStructuralExemption = jsonDepth === 0 && inTrustedEnvelope;
        const preserveProtocolKey = jsonDepth === 0;
        const out: Record<string, unknown> = {};
        let collisionNextSuffix: Map<string, number> | undefined;
        for (const [entryKey, entryVal] of Object.entries(record)) {
          if (FORBIDDEN_JSON_KEYS.has(entryKey) || entryVal === undefined) continue;
          if (CHAT_NAME_KEYS.has(entryKey) && !keepNames) continue;
          if (entryKey === 'pendingAppend') continue;
          const cleanKeyBase = sanitizeObjectKey(entryKey, preserveProtocolKey);
          let cleanKey = cleanKeyBase;
          if (Object.prototype.hasOwnProperty.call(out, cleanKey)) {
            collisionNextSuffix ??= new Map<string, number>();
            let suffix = collisionNextSuffix.get(cleanKeyBase) ?? 2;
            while (Object.prototype.hasOwnProperty.call(out, `${cleanKeyBase}#${suffix}`)) suffix += 1;
            collisionNextSuffix.set(cleanKeyBase, suffix + 1);
            cleanKey = `${cleanKeyBase}#${suffix}`;
          }
          if (entryKey === 'name' && typeof entryVal === 'string') {
            if (nameKind) {
              if (nameKind === 'chat' && !keepNames) continue;
              out[cleanKey] = entryVal.trim() ? '<person>' : '';
              continue;
            }
            if (preserveSkillOrToolName) {
              out[cleanKey] = scrubSkillOrToolName(entryVal);
              continue;
            }
          }
          if (isTraceSecretKey(entryKey)
            && !(allowStructuralExemption && STRUCTURAL_ID_KEYS.has(entryKey))
            && !(NUMERIC_METRIC_KEYS.has(entryKey) && typeof entryVal === 'number')) {
            out[cleanKey] = '<redacted>';
            continue;
          }
          const childTrusted = jsonDepth === 0
            && inTrustedEnvelope
            && TRUSTED_ENVELOPE_CHILD_KEYS.has(entryKey);
          out[cleanKey] = sanitizeValue(entryVal, entryKey, depth + 1, jsonDepth, effectiveParent, childTrusted);
        }
        return out;
      }
      return null;
    };

    const checkStringForSecretsAndIds = (text: string): void => {
      if (FEISHU_ID_TEST_RE.test(text)) throw new TraceRedactionLeakError('feishu_id');
      if (hasPemKeyLeak(text)) throw new TraceRedactionLeakError('private_key');
    };

    const checkStringForKnownNames = (text: string): void => {
      if (personRe) {
        personRe.lastIndex = 0;
        if (personRe.test(text)) throw new TraceRedactionLeakError('person_name');
      }
      if (!keepNames && chatRe) {
        chatRe.lastIndex = 0;
        if (chatRe.test(text)) throw new TraceRedactionLeakError('chat_name');
      }
      if (text.includes('\\u') || text.includes('\\U')) {
        if (personEscRe) {
          personEscRe.lastIndex = 0;
          if (personEscRe.test(text)) throw new TraceRedactionLeakError('person_name');
        }
        if (!keepNames && chatEscRe) {
          chatEscRe.lastIndex = 0;
          if (chatEscRe.test(text)) throw new TraceRedactionLeakError('chat_name');
        }
      }
    };

    const assertNoLeakValue = (
      value: unknown,
      key: string | undefined,
      depth: number,
      parentKey: string | undefined,
      jsonDepth: number,
    ): void => {
      if (depth > MAX_BUNDLE_JSON_DEPTH + 16 || value === null || value === undefined) return;
      if (typeof value === 'string') {
        checkStringForSecretsAndIds(value);
        if (isPreservedSkillOrToolNameField(key, parentKey)) return;
        if (jsonDepth < MAX_NESTED_JSON_DEPTH) {
          const parsed = tryParseJsonContainer(value.trim());
          if (parsed !== undefined) {
            assertNoLeakValue(parsed, undefined, depth + 1, undefined, jsonDepth + 1);
            return;
          }
        }
        checkStringForKnownNames(value);
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          assertNoLeakValue(item, undefined, depth + 1, key ?? parentKey, jsonDepth);
        }
        return;
      }
      if (typeof value === 'object') {
        const record = value as Record<string, unknown>;
        const effectiveParent = key ?? parentKey;
        const preserveSkillOrToolName = isSkillOrToolObject(record, effectiveParent);
        for (const [entryKey, entryVal] of Object.entries(record)) {
          if (jsonDepth > 0 || !PROTOCOL_KEYS.has(entryKey)) {
            checkStringForSecretsAndIds(entryKey);
            checkStringForKnownNames(entryKey);
          }
          if (preserveSkillOrToolName && entryKey === 'name' && typeof entryVal === 'string') {
            checkStringForSecretsAndIds(entryVal);
            continue;
          }
          assertNoLeakValue(entryVal, entryKey, depth + 1, effectiveParent, jsonDepth);
        }
      }
    };

    const assertNoLeak = (target: unknown): void => {
      ensureCompiled();
      if (incompleteKinds.has('person_name')) throw new TraceRedactionLeakError('person_name');
      if (incompleteKinds.has('chat_name')) throw new TraceRedactionLeakError('chat_name');
      if (typeof target === 'string') {
        const parsed = tryParseJsonContainer(target.trim());
        if (parsed !== undefined) {
          assertNoLeakValue(parsed, undefined, 0, undefined, 0);
          return;
        }
        checkStringForSecretsAndIds(target);
        checkStringForKnownNames(target);
        return;
      }
      assertNoLeakValue(target, undefined, 0, undefined, 0);
    };

    return { pseudonymizeId, collect, scrubText, scrubSkillOrToolName, sanitizeValue, assertNoLeak };
  };

  return { pseudonymizeId, scrubBaseText, forTrace };
}
