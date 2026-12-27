import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { logger } from '../../utils/logger.js';
import { openDatabaseSyncOrThrow, sqliteEngineAvailable, type DatabaseSyncLike } from '../sqlite-compat.js';
import { isUserRejectionText, normalizeToolName, phaseForTool } from './classify.js';
import { safePromptPreview } from './prompt.js';
import { isSecretIdentifier, safeScrubAndTruncate, scrubSecrets } from './scrub.js';
import type {
  AgentSay,
  InsightParseResult,
  InsightReaderOptions,
  InsightReportQuery,
  ParsedTurnPrompt,
  RawInsightSpan,
  TurnContextPoint,
} from './types.js';

const execFileAsync = promisify(execFile);

const MAX_INSIGHT_MESSAGES = 2000;
const MAX_INSIGHT_TOOL_CALLS = 3000;
const MAX_TRAJECTORY_TEXT_CHARS = 32_000;
const MAX_TRAJECTORY_THINKING_CHARS = 32_000;
const MAX_TRAJECTORY_TOOL_IO_CHARS = 24_000;
const AGENT_SAY_MAX_CHARS = 600;
const COMMAND_PREVIEW_MAX = 240;
const OUTPUT_PREVIEW_MAX = 400;

export interface AgentsViewPathsOptions {
  dataDir?: string;
  homeDir?: string;
}

export function resolveAgentsViewDataDir(opts: AgentsViewPathsOptions = {}): string {
  if (opts.dataDir) return opts.dataDir;
  const envDir = process.env.AGENTSVIEW_DATA_DIR?.trim();
  if (envDir) return envDir;
  return join(opts.homeDir ?? homedir(), '.agentsview');
}

export function resolveAgentsViewDbPath(opts: AgentsViewPathsOptions = {}): string {
  return join(resolveAgentsViewDataDir(opts), 'sessions.db');
}

export function resolveAgentsViewConfigPath(opts: AgentsViewPathsOptions = {}): string {
  return join(resolveAgentsViewDataDir(opts), 'config.toml');
}

export function resolveAgentsViewBinary(opts: { homeDir?: string } = {}): string | null {
  const home = opts.homeDir ?? homedir();
  const candidates = [
    process.env.AGENTSVIEW_BIN?.trim(),
    join(home, '.local', 'bin', 'agentsview'),
    '/usr/local/bin/agentsview',
    '/opt/homebrew/bin/agentsview',
  ].filter((x): x is string => Boolean(x));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function discoverAntigravityBotmuxDirs(opts: { homeDir?: string } = {}): {
  dirs: string[];
  botmuxTerminalCount: number;
} {
  const home = opts.homeDir ?? homedir();
  const agyRoot = join(home, '.gemini', 'antigravity-cli');
  const btRoot = join(agyRoot, 'botmux-terminal');
  const dirs: string[] = [];
  if (existsSync(agyRoot)) dirs.push(agyRoot);
  let botmuxTerminalCount = 0;
  if (existsSync(btRoot)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(btRoot).sort();
    } catch {
      entries = [];
    }
    for (const name of entries) {
      if (name.startsWith('.')) continue;
      const full = join(btRoot, name);
      try {
        if (!statSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
      if (existsSync(join(full, 'conversations')) || existsSync(join(full, 'brain'))) {
        dirs.push(full);
        botmuxTerminalCount += 1;
      }
    }
  }
  return { dirs, botmuxTerminalCount };
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\'') inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === '\'') inSingle = true;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function hasUnquotedChar(line: string, target: string): boolean {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\'') inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === '\'') inSingle = true;
    else if (ch === '#') return false;
    else if (ch === target) return true;
  }
  return false;
}

function parseExistingSectionDirs(bodyLines: string[]): string[] {
  const dirs: string[] = [];
  let inDirs = false;
  const extractStrings = (segment: string) => {
    const code = stripTomlComment(segment);
    for (const m of code.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)) {
      if (m[1] !== undefined) {
        try { dirs.push(JSON.parse(`"${m[1]}"`) as string); } catch { /* ignore */ }
      } else if (m[2] !== undefined) {
        dirs.push(m[2]);
      }
    }
  };
  for (const line of bodyLines) {
    if (!inDirs && /^\s*dirs\s*=/.test(line)) {
      const rest = line.replace(/^\s*dirs\s*=\s*/, '');
      extractStrings(rest);
      if (hasUnquotedChar(rest, '[') && !hasUnquotedChar(rest, ']')) inDirs = true;
      continue;
    }
    if (inDirs) {
      extractStrings(line);
      if (hasUnquotedChar(line, ']')) inDirs = false;
    }
  }
  return dirs;
}

export function updateAntigravityConfigToml(existingText: string, dirs: string[]): string {
  const sectionHeader = '[agents.antigravity-cli]';

  if (!existingText || !existingText.trim()) {
    const renderedDirs = dirs.length === 0
      ? 'dirs = []'
      : `dirs = [\n${dirs.map(d => `  ${JSON.stringify(d)},`).join('\n')}\n]`;
    return `${sectionHeader}\n${renderedDirs}\n`;
  }

  const lines = existingText.split(/\r?\n/);
  const secStart = lines.findIndex(line => /^\s*\[agents\.antigravity-cli\]\s*(?:#.*)?$/.test(line));
  if (secStart === -1) {
    const renderedDirs = dirs.length === 0
      ? 'dirs = []'
      : `dirs = [\n${dirs.map(d => `  ${JSON.stringify(d)},`).join('\n')}\n]`;
    const trimmed = existingText.replace(/\s+$/, '');
    return `${trimmed}\n\n${sectionHeader}\n${renderedDirs}\n`;
  }

  let secEnd = lines.length;
  for (let i = secStart + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i]!)) {
      secEnd = i;
      break;
    }
  }

  const before = lines.slice(0, secStart + 1);
  const body = lines.slice(secStart + 1, secEnd);
  const after = lines.slice(secEnd);

  // Preserve custom user-configured non-botmux-terminal dirs while refreshing discovered dirs
  const existingCustomDirs = parseExistingSectionDirs(body).filter(d => !d.includes('/botmux-terminal/') && !dirs.includes(d));
  const mergedDirs = [...new Set([...dirs, ...existingCustomDirs])];
  const renderedDirs = mergedDirs.length === 0
    ? 'dirs = []'
    : `dirs = [\n${mergedDirs.map(d => `  ${JSON.stringify(d)},`).join('\n')}\n]`;

  const filteredBody: string[] = [];
  let inDirsArray = false;
  for (const line of body) {
    if (!inDirsArray && /^\s*dirs\s*=/.test(line)) {
      const rest = line.replace(/^\s*dirs\s*=\s*/, '');
      if (hasUnquotedChar(rest, '[') && !hasUnquotedChar(rest, ']')) inDirsArray = true;
      continue;
    }
    if (inDirsArray) {
      if (hasUnquotedChar(line, ']')) inDirsArray = false;
      continue;
    }
    filteredBody.push(line);
  }
  while (filteredBody.length > 0 && filteredBody[filteredBody.length - 1]!.trim() === '') {
    filteredBody.pop();
  }

  const merged = [...before, renderedDirs, ...filteredBody];
  if (after.length > 0) {
    merged.push('');
    merged.push(...after);
  }
  return `${merged.join('\n').replace(/\n+$/, '')}\n`;
}

export function syncAntigravityBotmuxDirsToConfig(opts: AgentsViewPathsOptions = {}): {
  changed: boolean;
  totalDirs: number;
  botmuxTerminalCount: number;
  configPath: string;
} {
  const { dirs, botmuxTerminalCount } = discoverAntigravityBotmuxDirs(opts);
  const dataDir = resolveAgentsViewDataDir(opts);
  const configPath = resolveAgentsViewConfigPath(opts);
  mkdirSync(dataDir, { recursive: true });
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf-8') : '';
  const updated = updateAntigravityConfigToml(existing, dirs);
  const changed = updated !== existing;
  if (changed) {
    // Preserve symlinked dotfiles configs and original file permissions via atomic replace
    let writeTarget = configPath;
    let existingMode: number | undefined;
    try {
      if (existsSync(configPath)) {
        if (lstatSync(configPath).isSymbolicLink()) {
          writeTarget = realpathSync(configPath);
        }
        existingMode = statSync(writeTarget).mode & 0o777;
      }
    } catch {
      // fall back to configPath if broken symlink
    }
    const tmpPath = `${writeTarget}.tmp.${process.pid}.${Date.now()}`;
    try {
      writeFileSync(tmpPath, updated, { encoding: 'utf-8', ...(existingMode !== undefined ? { mode: existingMode } : {}) });
      renameSync(tmpPath, writeTarget);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      throw err;
    }
  }
  return { changed, totalDirs: dirs.length, botmuxTerminalCount, configPath };
}

export function extractBotmuxSessionIdFromAgentsView(avSessionId: string, filePath?: string | null): string | null {
  if (avSessionId) {
    const dshMatch = /^deepseek-harness:session-([0-9a-f-]{36})$/i.exec(avSessionId);
    if (dshMatch) return dshMatch[1]!.toLowerCase();
  }
  if (filePath) {
    const ompMatch = /\/\.omp\/agent\/sessions\/botmux\/([0-9a-f-]{36})\//i.exec(filePath);
    if (ompMatch) return ompMatch[1]!.toLowerCase();
    const btMatch = /\/\.gemini\/antigravity-cli\/botmux-terminal\/([0-9a-f-]{36})\//i.exec(filePath);
    if (btMatch) return btMatch[1]!.toLowerCase();
  }
  return null;
}

export function extractBotNameFromMessage(text?: string | null): string | null {
  if (!text) return null;
  const m1 = /你是飞书群机器人「([^」]{1,40})」/.exec(text);
  if (m1) return m1[1]!.trim();
  const m2 = /<identity>\s*<name>([^<]{1,40})<\/name>/s.exec(text);
  if (m2) return m2[1]!.trim();
  const m3 = /你是「([^」]{1,40})」/.exec(text);
  if (m3) return m3[1]!.trim();
  return null;
}

function compactTitle(text: string): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length <= 96 ? single : `${single.slice(0, 95)}…`;
}

export function cleanTrajectoryTitle(firstMessage?: string | null, displayName?: string | null): string {
  const raw = (firstMessage && firstMessage.trim()) ? firstMessage : (displayName ?? '');
  if (!raw) return '(无标题会话)';

  const userMsgMatch = /<user_message>\s*([\s\S]*?)\s*<\/user_message>/.exec(raw);
  if (userMsgMatch && userMsgMatch[1]?.trim()) {
    return compactTitle(userMsgMatch[1]);
  }

  let cleaned = raw
    .replace(/<botmux_routing>[\s\S]*?<\/botmux_routing>/g, ' ')
    .replace(/<botmux_builtin_skills>[\s\S]*?<\/botmux_builtin_skills>/g, ' ')
    .replace(/<botmux_skills[\s\S]*?<\/botmux_skills>/g, ' ')
    .replace(/<identity>[\s\S]*?<\/identity>/g, ' ')
    .replace(/<role\b[^>]*>[\s\S]*?<\/role>/g, ' ')
    .replace(/<persona-context\b[^>]*>[\s\S]*?<\/persona-context>/g, ' ')
    .replace(/<botmux_identity>[\s\S]*?<\/botmux_identity>/g, ' ')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
    .replace(/<available_bots\b[^>]*>[\s\S]*?<\/available_bots>/g, ' ')
    .replace(/<session_id>[\s\S]*?<\/session_id>/g, ' ')
    .replace(/<botmux_formatting>[\s\S]*?<\/botmux_formatting>/g, ' ')
    .replace(/<sender\b[^>]*\/>/g, ' ')
    .replace(/<mentions>[\s\S]*?<\/mentions>/g, ' ')
    .replace(/<message_location\b[^>]*\/>/g, ' ')
    .replace(/<botmux_reminder>[\s\S]*?<\/botmux_reminder>/g, ' ')
    .replace(/<\/?mark>/g, '');

  cleaned = cleaned.replace(/<[^>]*>?/g, ' ').replace(/\s+/g, ' ').trim();
  const isBoilerplate =
    !cleaned
    || cleaned.startsWith('你运行在飞书（Lark）会话中')
    || cleaned.startsWith('你是飞书群机器人')
    || /^role\s+cont/i.test(cleaned);
  if (isBoilerplate) {
    const cleanDisplay = String(displayName ?? '').replace(/<[^>]*>?/g, ' ').replace(/\s+/g, ' ').trim();
    if (
      cleanDisplay
      && !String(displayName ?? '').startsWith('<botmux_')
      && !String(displayName ?? '').startsWith('<persona-')
      && !String(displayName ?? '').startsWith('<role')
      && !/^role\s+cont/i.test(cleanDisplay)
    ) {
      return compactTitle(cleanDisplay);
    }
    const botName = extractBotNameFromMessage(raw);
    return botName ? `${botName} 会话` : '(Botmux 会话)';
  }
  return compactTitle(cleaned);
}

function openAgentsViewDbReadOnly(opts: AgentsViewPathsOptions = {}): DatabaseSyncLike | null {
  if (!sqliteEngineAvailable()) return null;
  const dbPath = resolveAgentsViewDbPath(opts);
  if (!existsSync(dbPath)) return null;
  try {
    return openDatabaseSyncOrThrow(dbPath, { readOnly: true });
  } catch (err) {
    logger.debug(`[agentsview-reader] failed to open ${dbPath}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

interface RawSessionRow {
  id: string;
  project?: string | null;
  machine?: string | null;
  agent: string;
  first_message?: string | null;
  display_name?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  message_count?: number | null;
  user_message_count?: number | null;
  file_path?: string | null;
  parent_session_id?: string | null;
  total_output_tokens?: number | null;
  peak_context_tokens?: number | null;
  compaction_count?: number | null;
  tool_failure_signal_count?: number | null;
  health_grade?: string | null;
  health_score?: number | null;
  cwd?: string | null;
  git_branch?: string | null;
  source_session_id?: string | null;
}

interface RawMessageRow {
  id: number;
  ordinal: number;
  role: string;
  content?: string | null;
  thinking_text?: string | null;
  timestamp?: string | null;
  has_thinking?: number | null;
  has_tool_use?: number | null;
  model?: string | null;
  token_usage?: string | null;
  context_tokens?: number | null;
  output_tokens?: number | null;
  is_system?: number | null;
  source_type?: string | null;
}

interface RawToolCallRow {
  id: number;
  message_id: number;
  tool_name?: string | null;
  category?: string | null;
  tool_use_id?: string | null;
  input_json?: string | null;
  result_content_length?: number | null;
  result_content?: string | null;
  file_path?: string | null;
  call_index?: number | null;
  observed_outcome?: string | null;
}

const JSON_KEY_PREFIX_RE = /"([A-Za-z0-9_.-]{1,64})"\s*:\s*/g;
const BEARER_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const TRAJECTORY_SCRUB_OVERSCAN = 256;
const MAX_TRAJECTORY_SCRUB_INPUT = 256 * 1024;

/** Return the end of one JSON-ish value, or input length for an open/malformed
 * value so a sensitive key fails closed. Strings and nested containers are each
 * scanned once; delimiters belonging to the parent value are preserved. */
function jsonValueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === '"') {
    let i = start + 1;
    while (i < text.length) {
      if (text[i] === '\\') i += 2;
      else if (text[i] === '"') return i + 1;
      else i += 1;
    }
    return text.length;
  }
  if (first === '[' || first === '{') {
    const closers = [first === '[' ? ']' : '}'];
    let inString = false;
    let i = start + 1;
    while (i < text.length) {
      const ch = text[i]!;
      if (inString) {
        if (ch === '\\') i += 2;
        else {
          if (ch === '"') inString = false;
          i += 1;
        }
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '[') closers.push(']');
      else if (ch === '{') closers.push('}');
      else if (ch === closers[closers.length - 1]) {
        closers.pop();
        if (closers.length === 0) return i + 1;
      } else if (ch === ']' || ch === '}') {
        return text.length; // Mismatched container: redact the sensitive tail.
      }
      i += 1;
    }
    return text.length;
  }
  let end = start;
  while (end < text.length && !/[\s,\]}]/.test(text[end]!)) end += 1;
  return end;
}

/** Redact string, number, array, object and open-tail values for sensitive JSON
 * keys. Non-secret values are not reparsed, and a redacted value is skipped so
 * total work stays linear even for nested or malformed inputs. */
function redactJsonSecretValues(text: string): string {
  JSON_KEY_PREFIX_RE.lastIndex = 0;
  let out = '';
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_KEY_PREFIX_RE.exec(text)) !== null) {
    const key = match[1]!;
    if (key.toLowerCase() !== 'authorization' && !isSecretIdentifier(key)) continue;
    const valueStart = JSON_KEY_PREFIX_RE.lastIndex;
    if (valueStart >= text.length) continue;
    const valueEnd = jsonValueEnd(text, valueStart);
    if (valueEnd <= valueStart) continue;
    out += `${text.slice(last, match.index)}"${key}":"<redacted>"`;
    last = valueEnd;
    JSON_KEY_PREFIX_RE.lastIndex = valueEnd;
  }
  return last === 0 ? text : out + text.slice(last);
}

/** Redact the complete candidate before any display cut. jsonValueEnd handles
 * an input ending inside a string/container instead of requiring a closing
 * delimiter that the cut may already have removed. */
function redactTrajectorySecrets(text: string): string {
  const standard = scrubSecrets(text);
  const jsonScrubbed = redactJsonSecretValues(standard);
  return jsonScrubbed.replace(BEARER_HEADER_RE, (_m, scheme: string) => `${scheme} <redacted>`);
}

/** Keep the bounded scan contract of safeScrubAndTruncate while adding JSON and
 * auth-header redaction. Overscan plus open-tail redaction prevents a display
 * boundary from manufacturing a syntactically valid-looking secret prefix. */
export function scrubTrajectoryText(text: string, maxChars: number): string {
  const max = Number.isFinite(maxChars) ? Math.max(0, maxChars) : 0;
  const cap = Math.min(max + TRAJECTORY_SCRUB_OVERSCAN, MAX_TRAJECTORY_SCRUB_INPUT);
  const capped = text.length > cap ? text.slice(0, cap) : text;
  const scrubbed = redactTrajectorySecrets(capped);
  const truncated = scrubbed.length > max || capped.length < text.length;
  return truncated ? `${scrubbed.slice(0, Math.max(0, max - 1))}…` : scrubbed;
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`);
}

function findSessionRowForQuery(
  db: DatabaseSyncLike,
  query: { sessionId: string; cliSessionId?: string },
): RawSessionRow | null {
  const sid = query.sessionId.trim();
  const cliSid = query.cliSessionId?.trim();
  if (!sid && !cliSid) return null;
  const selectCols = `
    SELECT id, project, machine, agent, first_message, display_name, started_at, ended_at,
           message_count, user_message_count, file_path, parent_session_id,
           total_output_tokens, peak_context_tokens, compaction_count,
           tool_failure_signal_count, health_grade, health_score, cwd, git_branch, source_session_id
    FROM sessions
  `;

  if (sid) {
    // 1. Direct AgentsView ID match (e.g. from /api/insights/trajectory/by-session/:avId)
    const exact = db.prepare(`${selectCols} WHERE id = ? LIMIT 1`).get(sid) as RawSessionRow | undefined;
    if (exact) return exact;

    // 2. Deterministic Botmux session ID mappings across dsh, omp, and antigravity-cli
    const dshId = `deepseek-harness:session-${sid}`;
    const byDsh = db.prepare(`${selectCols} WHERE id = ? LIMIT 1`).get(dshId) as RawSessionRow | undefined;
    if (byDsh) return byDsh;

    const escapedSid = escapeSqlLike(sid);
    const byBotmuxPath = db.prepare(
      `${selectCols} WHERE file_path LIKE ? ESCAPE '\\' OR file_path LIKE ? ESCAPE '\\' ORDER BY ended_at DESC LIMIT 1`,
    ).get(
      `%/.omp/agent/sessions/botmux/${escapedSid}/%`,
      `%/.gemini/antigravity-cli/botmux-terminal/${escapedSid}/%`,
    ) as RawSessionRow | undefined;
    if (byBotmuxPath) return byBotmuxPath;
  }

  // 3. Match by cliSessionId (Claude, Codex, TraeX, Pi, OpenCode, Antigravity conversation ID, etc.)
  if (cliSid) {
    const escapedCliSid = escapeSqlLike(cliSid);
    const byCli = db.prepare(
      `${selectCols} WHERE id = ? OR source_session_id = ? OR id LIKE ? ESCAPE '\\' ORDER BY ended_at DESC LIMIT 1`,
    ).get(cliSid, cliSid, `%:${escapedCliSid}`) as RawSessionRow | undefined;
    if (byCli) return byCli;
  }

  if (!sid) return null;
  // 4. Match by source_session_id or suffix of sid
  const escapedSid = escapeSqlLike(sid);
  const byFallback = db.prepare(
    `${selectCols} WHERE source_session_id = ? OR id LIKE ? ESCAPE '\\' ORDER BY ended_at DESC LIMIT 1`,
  ).get(sid, `%:${escapedSid}`) as RawSessionRow | undefined;
  return byFallback ?? null;
}

function parseTimestampMs(iso?: string | null): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function extractCommandAndFilesFromToolInput(inputJson?: string | null, fallbackFilePath?: string | null): {
  command?: string;
  filePaths?: string[];
} {
  const filePaths: string[] = [];
  if (fallbackFilePath && fallbackFilePath.trim()) filePaths.push(fallbackFilePath.trim());
  if (!inputJson) return filePaths.length ? { filePaths } : {};
  let command: string | undefined;
  try {
    const obj = JSON.parse(inputJson) as Record<string, unknown>;
    const cmdCandidate = obj.CommandLine ?? obj.command ?? obj.cmd;
    if (typeof cmdCandidate === 'string' && cmdCandidate.trim()) {
      command = cmdCandidate.trim();
    }
    for (const key of ['Path', 'path', 'file_path', 'filePath', 'target_file', 'TargetFile']) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim() && !filePaths.includes(val.trim())) {
        filePaths.push(val.trim());
      }
    }
  } catch {
    // non-JSON input
  }
  return {
    ...(command ? { command } : {}),
    ...(filePaths.length ? { filePaths } : {}),
  };
}

function detectToolCallError(tc: RawToolCallRow): boolean {
  const result = tc.result_content ?? '';
  if (isUserRejectionText(result)) return false;
  if (tc.observed_outcome && /error|fail|timeout/i.test(tc.observed_outcome)) return true;
  if (/\[exit code:\s*[1-9]\d*\]/i.test(result)) return true;
  if (/^Command exited with code [1-9]\d*/m.test(result)) return true;
  if (/^Encountered error in tool execution:/m.test(result)) return true;
  return false;
}

/**
 * Native Botmux Insight fallback adapter powered by local AgentsView SQLite.
 * Converts any AgentsView-indexed session (DeepSeek Harness `dsh`, OhMyPi `omp`,
 * Pi, Antigravity, OpenCode, Cursor, etc.) into a standard `InsightParseResult`
 * so Botmux's Overview / Flow / Distribution / Hotspots / Detail views cover all agents.
 */
export function parseAgentsViewInsight(
  q: InsightReportQuery,
  opts: InsightReaderOptions & AgentsViewPathsOptions = {},
): InsightParseResult | null {
  const db = openAgentsViewDbReadOnly(opts);
  if (!db) return null;
  try {
    const sessionRow = findSessionRowForQuery(db, q);
    if (!sessionRow) return null;

    const msgRows = db.prepare(
      `SELECT id, ordinal, role, content, thinking_text, timestamp, has_thinking, has_tool_use,
              model, token_usage, context_tokens, output_tokens, is_system, source_type
       FROM messages
       WHERE session_id = ?
       ORDER BY ordinal ASC
       LIMIT ?`,
    ).all(sessionRow.id, MAX_INSIGHT_MESSAGES) as unknown as RawMessageRow[];

    const tcRows = db.prepare(
      `SELECT id, message_id, tool_name, category, tool_use_id, input_json,
              result_content_length, result_content, file_path, call_index, observed_outcome
       FROM tool_calls
       WHERE session_id = ?
       ORDER BY message_id ASC, call_index ASC, id ASC
       LIMIT ?`,
    ).all(sessionRow.id, MAX_INSIGHT_TOOL_CALLS) as unknown as RawToolCallRow[];

    const tcByMsg = new Map<number, RawToolCallRow[]>();
    for (const tc of tcRows) {
      const list = tcByMsg.get(tc.message_id) ?? [];
      list.push(tc);
      tcByMsg.set(tc.message_id, list);
    }

    const spans: RawInsightSpan[] = [];
    const turnPrompts: ParsedTurnPrompt[] = [];
    const turnContext: TurnContextPoint[] = [];
    const turnAgentSay: AgentSay[] = [];
    const turnActivityMs: Array<number | undefined> = [];

    let currentTurn = -1;
    let firstEventMs: number | undefined;

    for (const msg of msgRows) {
      const tsMs = parseTimestampMs(msg.timestamp);
      if (tsMs !== undefined && firstEventMs === undefined) firstEventMs = tsMs;

      if (msg.role === 'user' && !msg.is_system) {
        currentTurn += 1;
        if (tsMs !== undefined) turnActivityMs[currentTurn] = tsMs;
        const preview = safePromptPreview(msg.content ?? undefined, opts);
        if (preview) turnPrompts[currentTurn] = preview;
        continue;
      }

      if (msg.role !== 'assistant') continue;
      const turnIndex = currentTurn >= 0 ? currentTurn : 0;
      if (tsMs !== undefined && turnActivityMs[turnIndex] === undefined) {
        turnActivityMs[turnIndex] = tsMs;
      }

      if ((msg.context_tokens ?? 0) > 0 || (msg.output_tokens ?? 0) > 0 || msg.token_usage) {
        const ctx = Math.max(0, Number(msg.context_tokens ?? 0));
        let inputTokens = 0;
        let outputTokens = Math.max(0, Number(msg.output_tokens ?? 0));
        let cacheReadTokens = 0;
        let cacheCreateTokens = 0;
        if (msg.token_usage) {
          try {
            const u = JSON.parse(msg.token_usage) as Record<string, unknown>;
            if (typeof u.input_tokens === 'number' && u.input_tokens >= 0) inputTokens = u.input_tokens;
            if (typeof u.output_tokens === 'number' && u.output_tokens >= 0) outputTokens = u.output_tokens;
            if (typeof u.cache_read_input_tokens === 'number' && u.cache_read_input_tokens >= 0) cacheReadTokens = u.cache_read_input_tokens;
            if (typeof u.cache_creation_input_tokens === 'number' && u.cache_creation_input_tokens >= 0) cacheCreateTokens = u.cache_creation_input_tokens;
          } catch {
            // ignore malformed token_usage json
          }
        }
        const contextTokens = ctx > 0 ? ctx : (inputTokens + cacheReadTokens + cacheCreateTokens);
        turnContext[turnIndex] = {
          turnIndex,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreateTokens,
          contextTokens,
          totalTokens: contextTokens + outputTokens,
          ...(msg.model ? { model: msg.model } : {}),
        };
      }

      const contentText = (msg.content ?? '').trim();
      if (contentText) {
        turnAgentSay[turnIndex] = safeScrubAndTruncate(contentText, AGENT_SAY_MAX_CHARS);
      }

      const calls = tcByMsg.get(msg.id) ?? [];
      for (const tc of calls) {
        const tool = normalizeToolName(tc.tool_name);
        const phase = phaseForTool(tool);
        const isErr = detectToolCallError(tc);
        const { command, filePaths } = extractCommandAndFilesFromToolInput(tc.input_json, tc.file_path);
        const outputPreview = tc.result_content
          ? safeScrubAndTruncate(tc.result_content, OUTPUT_PREVIEW_MAX)
          : undefined;
        const cmdPreview = command
          ? safeScrubAndTruncate(command, COMMAND_PREVIEW_MAX)
          : undefined;

        spans.push({
          tool,
          phase,
          turnIndex,
          ...(tsMs !== undefined ? { startMs: tsMs } : {}),
          status: isErr ? 'error' : 'ok',
          ...(cmdPreview || outputPreview
            ? {
                evidence: {
                  ...(cmdPreview ? { command: cmdPreview } : {}),
                  ...(outputPreview ? { output: outputPreview } : {}),
                },
              }
            : {}),
          ...(filePaths?.length ? { filePaths } : {}),
        });
      }
    }

    const totalMsgs = Number(sessionRow.message_count ?? msgRows.length);
    return {
      spans,
      compactions: Math.max(0, Number(sessionRow.compaction_count ?? 0)),
      partial: msgRows.length < totalMsgs || tcRows.length >= MAX_INSIGHT_TOOL_CALLS,
      ...(sessionRow.ended_at ? { asOf: sessionRow.ended_at } : {}),
      ...(firstEventMs !== undefined ? { firstEventMs } : {}),
      turnActivityMs,
      turnPrompts,
      turnContext,
      turnAgentSay,
    };
  } catch (err) {
    logger.debug(`[agentsview-reader] parseAgentsViewInsight error for ${q.sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

export interface TrajectoryBotmuxMeta {
  sessionId: string | null;
  botName: string | null;
  larkAppId?: string | null;
  cliId?: string | null;
  status?: string | null;
}

export interface TrajectorySessionSummary {
  id: string;
  agent: string;
  project: string | null;
  cleanTitle: string;
  startedAt: string | null;
  endedAt: string | null;
  messageCount: number;
  userMessageCount: number;
  totalOutputTokens: number;
  peakContextTokens: number;
  compactionCount: number;
  toolFailureCount: number;
  healthGrade: string | null;
  healthScore: number | null;
  cwd: string | null;
  gitBranch: string | null;
  models: string[];
  botmuxSessionId: string | null;
  botmux: TrajectoryBotmuxMeta | null;
}

export interface TrajectoryToolCall {
  id: number;
  toolName: string;
  category: string;
  toolUseId: string | null;
  inputJson: string | null;
  resultContent: string | null;
  resultContentLength: number;
  filePath: string | null;
  observedOutcome: string | null;
}

export interface TrajectoryMessage {
  id: number;
  ordinal: number;
  role: string;
  content: string;
  thinkingText: string;
  timestamp: string | null;
  hasThinking: boolean;
  hasToolUse: boolean;
  model: string | null;
  contextTokens: number;
  outputTokens: number;
  isSystem: boolean;
  sourceType: string | null;
  toolCalls: TrajectoryToolCall[];
}

export interface TrajectorySessionDetail {
  found: boolean;
  available: boolean;
  session: TrajectorySessionSummary | null;
  messages: TrajectoryMessage[];
  messageTotal: number;
  hasMore: boolean;
  toolCallTotal: number;
  thinkingCount: number;
  aggregates: {
    byTool: Array<{ toolName: string; count: number }>;
    byCategory: Array<{ category: string; count: number }>;
  };
  children: TrajectorySessionSummary[];
}

export interface BotmuxSessionLookup {
  get(sessionId: string): {
    botName?: string;
    larkAppId?: string;
    cliId?: string;
    title?: string;
    status?: string;
  } | undefined;
}

function getSessionModelsMap(db: DatabaseSyncLike, sessionIds: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (sessionIds.length === 0) return out;
  const placeholders = sessionIds.map(() => '?').join(',');
  try {
    const rows = db.prepare(
      `SELECT DISTINCT session_id, model FROM messages
       WHERE session_id IN (${placeholders}) AND model IS NOT NULL AND model != ''`,
    ).all(...sessionIds) as unknown as Array<{ session_id: string; model: string }>;
    for (const r of rows) {
      const list = out.get(r.session_id) ?? [];
      if (!list.includes(r.model)) list.push(r.model);
      out.set(r.session_id, list);
    }
  } catch {
    // ignore
  }
  return out;
}

function toSessionSummary(
  row: RawSessionRow,
  models: string[],
  botmuxLookup?: BotmuxSessionLookup,
): TrajectorySessionSummary {
  const botmuxSessionId = extractBotmuxSessionIdFromAgentsView(row.id, row.file_path);
  const live = botmuxSessionId ? botmuxLookup?.get(botmuxSessionId) : undefined;
  const botName = live?.botName ?? extractBotNameFromMessage(row.first_message);
  // Authorization invariant: message-derived names are presentation only. Only
  // deterministic Botmux ID/path mappings (optionally enriched by live lookup)
  // may mark a session as linked and visible to a non-owner co-manager.
  const isBotmux = Boolean(botmuxSessionId);
  const rawTitle = live?.title && live.title.trim() ? live.title.trim() : cleanTrajectoryTitle(row.first_message, row.display_name);
  return {
    id: row.id,
    agent: row.agent,
    project: row.project ?? null,
    cleanTitle: scrubTrajectoryText(rawTitle, 140),
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at ?? null,
    messageCount: Number(row.message_count ?? 0),
    userMessageCount: Number(row.user_message_count ?? 0),
    totalOutputTokens: Number(row.total_output_tokens ?? 0),
    peakContextTokens: Number(row.peak_context_tokens ?? 0),
    compactionCount: Number(row.compaction_count ?? 0),
    toolFailureCount: Number(row.tool_failure_signal_count ?? 0),
    healthGrade: row.health_grade ?? null,
    healthScore: row.health_score !== undefined && row.health_score !== null ? Number(row.health_score) : null,
    cwd: row.cwd ?? null,
    gitBranch: row.git_branch ?? null,
    models,
    botmuxSessionId,
    botmux: isBotmux
      ? {
          sessionId: botmuxSessionId,
          botName: botName ?? null,
          larkAppId: live?.larkAppId ?? null,
          cliId: live?.cliId ?? null,
          status: live?.status ?? 'archived',
        }
      : null,
  };
}

export function getAgentsViewTrajectoryStatus(opts: AgentsViewPathsOptions & { botmuxOnly?: boolean } = {}): {
  available: boolean;
  dbPath: string;
  binaryPath: string | null;
  totalSessions: number;
  agents: Array<{ name: string; sessionCount: number }>;
  botmuxAntigravityDirs: number;
} {
  const dbPath = resolveAgentsViewDbPath(opts);
  const binaryPath = resolveAgentsViewBinary(opts);
  const { botmuxTerminalCount } = discoverAntigravityBotmuxDirs(opts);
  const db = openAgentsViewDbReadOnly(opts);
  if (!db) {
    return {
      available: false,
      dbPath,
      binaryPath,
      totalSessions: 0,
      agents: [],
      botmuxAntigravityDirs: botmuxTerminalCount,
    };
  }
  try {
    let rows: Array<{ name: string; sessionCount: number }>;
    if (opts.botmuxOnly) {
      const counts = new Map<string, number>();
      const linkedRows = db.prepare('SELECT id, file_path, agent FROM sessions').all() as unknown as Array<Pick<RawSessionRow, 'id' | 'file_path' | 'agent'>>;
      for (const row of linkedRows) {
        if (!extractBotmuxSessionIdFromAgentsView(row.id, row.file_path)) continue;
        counts.set(row.agent, (counts.get(row.agent) ?? 0) + 1);
      }
      rows = [...counts].map(([name, sessionCount]) => ({ name, sessionCount }))
        .sort((a, b) => b.sessionCount - a.sessionCount || a.name.localeCompare(b.name));
    } else {
      rows = (db.prepare(
        `SELECT agent AS name, COUNT(*) AS sessionCount FROM sessions GROUP BY agent ORDER BY sessionCount DESC`,
      ).all() as unknown as Array<{ name: string; sessionCount: number }>).map(r => ({ name: r.name, sessionCount: Number(r.sessionCount ?? 0) }));
    }
    const totalSessions = rows.reduce((sum, r) => sum + Number(r.sessionCount ?? 0), 0);
    return {
      available: true,
      dbPath,
      binaryPath,
      totalSessions,
      agents: rows,
      botmuxAntigravityDirs: botmuxTerminalCount,
    };
  } catch {
    return {
      available: false,
      dbPath,
      binaryPath,
      totalSessions: 0,
      agents: [],
      botmuxAntigravityDirs: botmuxTerminalCount,
    };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

export function listAgentsViewTrajectorySessions(
  opts: AgentsViewPathsOptions & {
    agent?: string;
    limit?: number;
    offset?: number;
    botmuxOnly?: boolean;
    q?: string;
    botmuxLookup?: BotmuxSessionLookup;
  } = {},
): { available: boolean; total: number; sessions: TrajectorySessionSummary[] } {
  const db = openAgentsViewDbReadOnly(opts);
  if (!db) return { available: false, total: 0, sessions: [] };
  try {
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 80) || 80, 1), 200);
    const offset = Math.max(Math.floor(opts.offset ?? 0) || 0, 0);
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.agent && opts.agent.trim()) {
      where.push('agent = ?');
      params.push(opts.agent.trim());
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const q = opts.q?.trim().toLowerCase() ?? '';
    const requiresFullMatchScan = Boolean(opts.botmuxOnly || q);
    const pageStmt = db.prepare(
      `SELECT id, project, machine, agent, first_message, display_name, started_at, ended_at,
              message_count, user_message_count, file_path, parent_session_id,
              total_output_tokens, peak_context_tokens, compaction_count,
              tool_failure_signal_count, health_grade, health_score, cwd, git_branch, source_session_id
       FROM sessions ${whereSql}
       ORDER BY COALESCE(ended_at, started_at) DESC, id DESC
       LIMIT ? OFFSET ?`,
    );
    const mapRows = (rows: RawSessionRow[]): TrajectorySessionSummary[] => {
      const modelsMap = getSessionModelsMap(db, rows.map(r => r.id));
      return rows.map(r => toSessionSummary(r, modelsMap.get(r.id) ?? [], opts.botmuxLookup));
    };

    if (!requiresFullMatchScan) {
      const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM sessions ${whereSql}`).get(...params) as { cnt?: number } | undefined;
      const rows = pageStmt.all(...params, limit, offset) as unknown as RawSessionRow[];
      const sessions = mapRows(rows);
      return { available: true, total: Number(totalRow?.cnt ?? sessions.length), sessions };
    }

    // Botmux mapping and cleaned/live titles are not native SQLite columns. Scan
    // stably ordered bounded batches to compute exact totals and offsets without
    // the former 400-row ceiling or materializing the entire archive in memory.
    const batchSize = 500;
    let scanned = 0;
    let total = 0;
    const sessions: TrajectorySessionSummary[] = [];
    for (;;) {
      const rows = pageStmt.all(...params, batchSize, scanned) as unknown as RawSessionRow[];
      if (rows.length === 0) break;
      scanned += rows.length;
      const linkedRows = opts.botmuxOnly
        ? rows.filter(r => Boolean(extractBotmuxSessionIdFromAgentsView(r.id, r.file_path)))
        : rows;
      for (const summary of mapRows(linkedRows)) {
        if (q && !(
          summary.cleanTitle.toLowerCase().includes(q)
          || (summary.botmux?.botName ?? '').toLowerCase().includes(q)
          || summary.id.toLowerCase().includes(q)
          || (summary.botmuxSessionId ?? '').toLowerCase().includes(q)
          || (summary.project ?? '').toLowerCase().includes(q)
          || summary.agent.toLowerCase().includes(q)
        )) continue;
        const matchIndex = total;
        total += 1;
        if (matchIndex >= offset && sessions.length < limit) sessions.push(summary);
      }
      if (rows.length < batchSize) break;
    }
    return { available: true, total, sessions };
  } catch (err) {
    logger.warn(`[agentsview-reader] listAgentsViewTrajectorySessions failed: ${err instanceof Error ? err.message : String(err)}`);
    return { available: false, total: 0, sessions: [] };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

export function getAgentsViewSessionTrajectory(
  sessionIdOrAvId: string,
  opts: AgentsViewPathsOptions & {
    cliSessionId?: string;
    limit?: number;
    offset?: number;
    botmuxOnly?: boolean;
    botmuxLookup?: BotmuxSessionLookup;
  } = {},
): TrajectorySessionDetail {
  const empty: TrajectorySessionDetail = {
    found: false,
    available: false,
    session: null,
    messages: [],
    messageTotal: 0,
    hasMore: false,
    toolCallTotal: 0,
    thinkingCount: 0,
    aggregates: { byTool: [], byCategory: [] },
    children: [],
  };
  const db = openAgentsViewDbReadOnly(opts);
  if (!db) return empty;
  try {
    const row = findSessionRowForQuery(db, { sessionId: sessionIdOrAvId, cliSessionId: opts.cliSessionId });
    if (!row) return { ...empty, available: true };

    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 100) || 100, 1), 300);
    const offset = Math.max(Math.floor(opts.offset ?? 0) || 0, 0);

    const msgCountRow = db.prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ?`).get(row.id) as { cnt?: number } | undefined;
    const messageTotal = Number(msgCountRow?.cnt ?? row.message_count ?? 0);
    const thinkCountRow = db.prepare(
      `SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ? AND (has_thinking = 1 OR (thinking_text IS NOT NULL AND thinking_text != ''))`,
    ).get(row.id) as { cnt?: number } | undefined;

    const msgRows = db.prepare(
      `SELECT id, ordinal, role, content, thinking_text, timestamp, has_thinking, has_tool_use,
              model, context_tokens, output_tokens, is_system, source_type
       FROM messages
       WHERE session_id = ?
       ORDER BY ordinal ASC
       LIMIT ? OFFSET ?`,
    ).all(row.id, limit, offset) as unknown as RawMessageRow[];

    const aggRows = db.prepare(
      `SELECT COALESCE(NULLIF(tool_name, ''), 'unknown') AS toolName,
              COALESCE(NULLIF(category, ''), 'Other') AS category,
              COUNT(*) AS cnt
       FROM tool_calls
       WHERE session_id = ?
       GROUP BY toolName, category`,
    ).all(row.id) as unknown as Array<{ toolName: string; category: string; cnt: number }>;

    const byToolMap = new Map<string, number>();
    const byCatMap = new Map<string, number>();
    let toolCallTotal = 0;
    for (const r of aggRows) {
      const cnt = Number(r.cnt ?? 0);
      toolCallTotal += cnt;
      byToolMap.set(r.toolName, (byToolMap.get(r.toolName) ?? 0) + cnt);
      byCatMap.set(r.category, (byCatMap.get(r.category) ?? 0) + cnt);
    }

    const tcByMsg = new Map<number, TrajectoryToolCall[]>();
    if (msgRows.length > 0) {
      const placeholders = msgRows.map(() => '?').join(',');
      const pageTcRows = db.prepare(
        `SELECT id, message_id, tool_name, category, tool_use_id, input_json,
                result_content_length, result_content, file_path, call_index, observed_outcome
         FROM tool_calls
         WHERE session_id = ? AND message_id IN (${placeholders})
         ORDER BY message_id ASC, call_index ASC, id ASC`,
      ).all(row.id, ...msgRows.map(m => m.id)) as unknown as RawToolCallRow[];

      for (const tc of pageTcRows) {
        const toolName = tc.tool_name || 'unknown';
        const category = tc.category || 'Other';
        const list = tcByMsg.get(tc.message_id) ?? [];
        list.push({
          id: tc.id,
          toolName,
          category,
          toolUseId: tc.tool_use_id ?? null,
          inputJson: tc.input_json ? scrubTrajectoryText(tc.input_json, MAX_TRAJECTORY_TOOL_IO_CHARS) : null,
          resultContent: tc.result_content ? scrubTrajectoryText(tc.result_content, MAX_TRAJECTORY_TOOL_IO_CHARS) : null,
          resultContentLength: Number(tc.result_content_length ?? (tc.result_content?.length ?? 0)),
          filePath: tc.file_path ?? null,
          observedOutcome: tc.observed_outcome ?? null,
        });
        tcByMsg.set(tc.message_id, list);
      }
    }

    const childRows = db.prepare(
      `SELECT id, project, machine, agent, first_message, display_name, started_at, ended_at,
              message_count, user_message_count, file_path, parent_session_id,
              total_output_tokens, peak_context_tokens, compaction_count,
              tool_failure_signal_count, health_grade, health_score, cwd, git_branch, source_session_id
       FROM sessions
       WHERE parent_session_id = ?
       ORDER BY started_at ASC
       LIMIT 30`,
    ).all(row.id) as unknown as RawSessionRow[];

    const visibleChildRows = opts.botmuxOnly
      ? childRows.filter(c => Boolean(extractBotmuxSessionIdFromAgentsView(c.id, c.file_path)))
      : childRows;
    const modelsMap = getSessionModelsMap(db, [row.id, ...visibleChildRows.map(c => c.id)]);
    const firstUserMsg = msgRows.find(m => m.role === 'user' && !m.is_system)?.content ?? null;
    const combinedFirst = [row.first_message, firstUserMsg].filter(Boolean).join('\n');
    const enrichedRow: RawSessionRow = combinedFirst
      ? { ...row, first_message: combinedFirst }
      : row;
    const session = toSessionSummary(enrichedRow, modelsMap.get(row.id) ?? [], opts.botmuxLookup);
    const children = visibleChildRows.map(c => toSessionSummary(c, modelsMap.get(c.id) ?? [], opts.botmuxLookup));

    const messages: TrajectoryMessage[] = msgRows.map(m => ({
      id: m.id,
      ordinal: Number(m.ordinal ?? 0),
      role: m.role,
      content: m.content ? scrubTrajectoryText(m.content, MAX_TRAJECTORY_TEXT_CHARS) : '',
      thinkingText: m.thinking_text ? scrubTrajectoryText(m.thinking_text, MAX_TRAJECTORY_THINKING_CHARS) : '',
      timestamp: m.timestamp ?? null,
      hasThinking: Boolean(m.has_thinking || (m.thinking_text && m.thinking_text.length > 0)),
      hasToolUse: Boolean(m.has_tool_use || (tcByMsg.get(m.id)?.length ?? 0) > 0),
      model: m.model ?? null,
      contextTokens: Number(m.context_tokens ?? 0),
      outputTokens: Number(m.output_tokens ?? 0),
      isSystem: Boolean(m.is_system),
      sourceType: m.source_type ?? null,
      toolCalls: tcByMsg.get(m.id) ?? [],
    }));

    return {
      found: true,
      available: true,
      session,
      messages,
      messageTotal,
      hasMore: offset + messages.length < messageTotal,
      toolCallTotal,
      thinkingCount: Number(thinkCountRow?.cnt ?? 0),
      aggregates: {
        byTool: [...byToolMap.entries()].sort((a, b) => b[1] - a[1]).map(([toolName, count]) => ({ toolName, count })),
        byCategory: [...byCatMap.entries()].sort((a, b) => b[1] - a[1]).map(([category, count]) => ({ category, count })),
      },
      children,
    };
  } catch (err) {
    logger.warn(`[agentsview-reader] getAgentsViewSessionTrajectory failed for ${sessionIdOrAvId}: ${err instanceof Error ? err.message : String(err)}`);
    return empty;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

export interface TrajectorySearchResult {
  sessionId: string;
  botmuxSessionId: string | null;
  botName: string | null;
  agent: string;
  cleanTitle: string;
  snippet: string;
  endedAt: string | null;
}

export function searchAgentsViewTrajectories(
  query: string,
  opts: AgentsViewPathsOptions & {
    agent?: string;
    botmuxOnly?: boolean;
    limit?: number;
    botmuxLookup?: BotmuxSessionLookup;
  } = {},
): { available: boolean; query: string; results: TrajectorySearchResult[] } {
  const q = query.trim();
  const db = openAgentsViewDbReadOnly(opts);
  if (!db) return { available: false, query: q, results: [] };
  if (!q) {
    try { db.close(); } catch { /* ignore */ }
    return { available: true, query: '', results: [] };
  }
  try {
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 30) || 30, 1), 80);
    const agentClause = opts.agent?.trim() ? 'AND s.agent = ?' : '';
    const likePattern = `%${escapeSqlLike(q)}%`;
    const batchSize = opts.botmuxOnly ? Math.max(80, Math.min(limit * 4, 240)) : limit;
    const params: Array<string | number> = [likePattern, likePattern];
    if (opts.agent?.trim()) params.push(opts.agent.trim());

    // Redact the complete candidate before choosing the visible snippet. A
    // window cut from inside a credential must never become the scrubber input.
    const stmt = db.prepare(
      `SELECT s.id, s.agent, s.first_message, s.display_name, s.file_path, s.ended_at,
              m.content, m.thinking_text
       FROM messages m
       JOIN sessions s ON s.id = m.session_id
       WHERE (m.content LIKE ? ESCAPE '\\' OR m.thinking_text LIKE ? ESCAPE '\\')
       ${agentClause}
       GROUP BY s.id
       ORDER BY COALESCE(s.ended_at, s.started_at) DESC, s.id DESC
       LIMIT ? OFFSET ?`,
    );

    const lowerQ = q.toLowerCase();
    const mapped: TrajectorySearchResult[] = [];
    let scanned = 0;
    for (;;) {
      const rows = stmt.all(...params, batchSize, scanned) as unknown as Array<{
        id: string;
        agent: string;
        first_message?: string | null;
        display_name?: string | null;
        file_path?: string | null;
        ended_at?: string | null;
        content?: string | null;
        thinking_text?: string | null;
      }>;
      if (rows.length === 0) break;
      scanned += rows.length;
      for (const r of rows) {
        const botmuxSessionId = extractBotmuxSessionIdFromAgentsView(r.id, r.file_path);
        const live = botmuxSessionId ? opts.botmuxLookup?.get(botmuxSessionId) : undefined;
        const botName = live?.botName ?? extractBotNameFromMessage(r.first_message);
        if (opts.botmuxOnly && !botmuxSessionId) continue;
        const inThinking = (r.thinking_text ?? '').toLowerCase().includes(lowerQ);
        const sourceText = inThinking ? (r.thinking_text ?? '') : (r.content ?? '');
        const scrubbedSource = redactTrajectorySecrets(sourceText);
        const matchInScrubbed = scrubbedSource.toLowerCase().indexOf(lowerQ);
        const snippetStart = matchInScrubbed >= 0 ? Math.max(0, matchInScrubbed - 50) : 0;
        const rawSnippet = `${inThinking ? '[Thinking] ' : ''}${scrubbedSource.slice(snippetStart, snippetStart + 210)}`;
        mapped.push({
          sessionId: r.id,
          botmuxSessionId,
          botName: botName ?? null,
          agent: r.agent,
          cleanTitle: scrubTrajectoryText(live?.title || cleanTrajectoryTitle(r.first_message, r.display_name), 120),
          snippet: rawSnippet.replace(/\s+/g, ' ').trim().slice(0, 220),
          endedAt: r.ended_at ?? null,
        });
        if (mapped.length >= limit) break;
      }
      if (mapped.length >= limit || rows.length < batchSize) break;
    }
    return { available: true, query: q, results: mapped };
  } catch (err) {
    logger.warn(`[agentsview-reader] searchAgentsViewTrajectories failed: ${err instanceof Error ? err.message : String(err)}`);
    return { available: true, query: q, results: [] };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

interface AgentsViewUsageSummary {
  available: boolean;
  totals: {
    sessions: number;
    messages: number;
    outputTokens: number;
    peakContextTokensMax: number;
  };
  byAgent: Array<{ agent: string; sessions: number; messages: number; outputTokens: number }>;
  byModel: Array<{ model: string; messages: number; outputTokens: number }>;
  daily: Array<{ date: string; sessions: number; outputTokens: number }>;
}

function buildScopedAgentsViewUsage(db: DatabaseSyncLike, sessions: RawSessionRow[]): AgentsViewUsageSummary {
  const byAgentMap = new Map<string, { agent: string; sessions: number; messages: number; outputTokens: number }>();
  const dailyMap = new Map<string, { date: string; sessions: number; outputTokens: number }>();
  let messages = 0;
  let outputTokens = 0;
  let peakContextTokensMax = 0;
  for (const row of sessions) {
    const rowMessages = Number(row.message_count ?? 0);
    const rowOutput = Number(row.total_output_tokens ?? 0);
    messages += rowMessages;
    outputTokens += rowOutput;
    peakContextTokensMax = Math.max(peakContextTokensMax, Number(row.peak_context_tokens ?? 0));
    const agent = row.agent || 'unknown';
    const agentRow = byAgentMap.get(agent) ?? { agent, sessions: 0, messages: 0, outputTokens: 0 };
    agentRow.sessions += 1;
    agentRow.messages += rowMessages;
    agentRow.outputTokens += rowOutput;
    byAgentMap.set(agent, agentRow);
    const timestamp = row.ended_at ?? row.started_at;
    if (timestamp && timestamp.length >= 10) {
      const date = timestamp.slice(0, 10);
      const day = dailyMap.get(date) ?? { date, sessions: 0, outputTokens: 0 };
      day.sessions += 1;
      day.outputTokens += rowOutput;
      dailyMap.set(date, day);
    }
  }

  const byModelMap = new Map<string, { model: string; messages: number; outputTokens: number }>();
  const ids = sessions.map(s => s.id);
  // Portable SQLite variable-limit chunking; each statement remains read-only.
  for (let start = 0; start < ids.length; start += 200) {
    const chunk = ids.slice(start, start + 200);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT model, COUNT(*) AS messages, COALESCE(SUM(output_tokens), 0) AS outputTokens
       FROM messages
       WHERE session_id IN (${placeholders}) AND model IS NOT NULL AND model != ''
       GROUP BY model`,
    ).all(...chunk) as unknown as Array<Record<string, unknown>>;
    for (const row of rows) {
      const model = String(row.model ?? 'unknown');
      const current = byModelMap.get(model) ?? { model, messages: 0, outputTokens: 0 };
      current.messages += Number(row.messages ?? 0);
      current.outputTokens += Number(row.outputTokens ?? 0);
      byModelMap.set(model, current);
    }
  }

  return {
    available: true,
    totals: { sessions: sessions.length, messages, outputTokens, peakContextTokensMax },
    byAgent: [...byAgentMap.values()].sort((a, b) => b.outputTokens - a.outputTokens || b.sessions - a.sessions || a.agent.localeCompare(b.agent)),
    byModel: [...byModelMap.values()].sort((a, b) => b.outputTokens - a.outputTokens || b.messages - a.messages || a.model.localeCompare(b.model)).slice(0, 15),
    daily: [...dailyMap.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 14),
  };
}

export function getAgentsViewUsageSummary(opts: AgentsViewPathsOptions & { botmuxOnly?: boolean } = {}): AgentsViewUsageSummary {
  const empty: AgentsViewUsageSummary = {
    available: false,
    totals: { sessions: 0, messages: 0, outputTokens: 0, peakContextTokensMax: 0 },
    byAgent: [],
    byModel: [],
    daily: [],
  };
  const db = openAgentsViewDbReadOnly(opts);
  if (!db) return empty;
  try {
    if (opts.botmuxOnly) {
      const rows = db.prepare(
        `SELECT id, file_path, agent, message_count, total_output_tokens, peak_context_tokens, started_at, ended_at
         FROM sessions`,
      ).all() as unknown as RawSessionRow[];
      return buildScopedAgentsViewUsage(db, rows.filter(row => Boolean(extractBotmuxSessionIdFromAgentsView(row.id, row.file_path))));
    }

    const totalsRow = db.prepare(
      `SELECT COUNT(*) AS sessions,
              COALESCE(SUM(message_count), 0) AS messages,
              COALESCE(SUM(total_output_tokens), 0) AS outputTokens,
              COALESCE(MAX(peak_context_tokens), 0) AS peakContextTokensMax
       FROM sessions`,
    ).get() as Record<string, number> | undefined;

    const byAgent = (db.prepare(
      `SELECT agent, COUNT(*) AS sessions,
              COALESCE(SUM(message_count), 0) AS messages,
              COALESCE(SUM(total_output_tokens), 0) AS outputTokens
       FROM sessions
       GROUP BY agent
       ORDER BY outputTokens DESC, sessions DESC`,
    ).all() as unknown as Array<Record<string, unknown>>).map(r => ({
      agent: String(r.agent ?? 'unknown'),
      sessions: Number(r.sessions ?? 0),
      messages: Number(r.messages ?? 0),
      outputTokens: Number(r.outputTokens ?? 0),
    }));

    const byModel = (db.prepare(
      `SELECT model, COUNT(*) AS messages,
              COALESCE(SUM(output_tokens), 0) AS outputTokens
       FROM messages
       WHERE model IS NOT NULL AND model != ''
       GROUP BY model
       ORDER BY outputTokens DESC, messages DESC
       LIMIT 15`,
    ).all() as unknown as Array<Record<string, unknown>>).map(r => ({
      model: String(r.model ?? 'unknown'),
      messages: Number(r.messages ?? 0),
      outputTokens: Number(r.outputTokens ?? 0),
    }));

    const daily = (db.prepare(
      `SELECT substr(COALESCE(ended_at, started_at), 1, 10) AS date,
              COUNT(*) AS sessions,
              COALESCE(SUM(total_output_tokens), 0) AS outputTokens
       FROM sessions
       WHERE COALESCE(ended_at, started_at) IS NOT NULL AND length(COALESCE(ended_at, started_at)) >= 10
       GROUP BY date
       ORDER BY date DESC
       LIMIT 14`,
    ).all() as unknown as Array<Record<string, unknown>>).map(r => ({
      date: String(r.date ?? ''),
      sessions: Number(r.sessions ?? 0),
      outputTokens: Number(r.outputTokens ?? 0),
    }));

    return {
      available: true,
      totals: {
        sessions: Number(totalsRow?.sessions ?? 0),
        messages: Number(totalsRow?.messages ?? 0),
        outputTokens: Number(totalsRow?.outputTokens ?? 0),
        peakContextTokensMax: Number(totalsRow?.peakContextTokensMax ?? 0),
      },
      byAgent,
      byModel,
      daily,
    };
  } catch (err) {
    logger.warn(`[agentsview-reader] getAgentsViewUsageSummary failed: ${err instanceof Error ? err.message : String(err)}`);
    return empty;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

export async function triggerAgentsViewNativeSync(opts: AgentsViewPathsOptions = {}): Promise<{
  ok: boolean;
  configChanged: boolean;
  botmuxTerminalCount: number;
  method: 'http_sync' | 'cli_sync' | 'config_only' | 'unavailable';
  detail?: string;
}> {
  const cfg = syncAntigravityBotmuxDirsToConfig(opts);
  const bin = resolveAgentsViewBinary(opts);
  // Only probe default loopback daemon ports when targeting the default data directory
  const isCustomDataDir = Boolean(opts.dataDir || process.env.AGENTSVIEW_DATA_DIR?.trim());
  if (!cfg.changed && !isCustomDataDir) {
    for (const port of [19368, 8080]) {
      try {
        const base = `http://127.0.0.1:${port}`;
        const pingResp = await fetch(`${base}/api/ping`, { signal: AbortSignal.timeout(1000) });
        if (!pingResp.ok) continue;
        const pingJson = await pingResp.json().catch(() => null) as { service?: unknown } | null;
        if (pingJson?.service !== 'agentsview') continue;
        const resp = await fetch(`${base}/api/v1/sync`, {
          method: 'POST',
          headers: { origin: base, referer: `${base}/` },
          signal: AbortSignal.timeout(4000),
        });
        if (resp.ok) {
          return {
            ok: true,
            configChanged: false,
            botmuxTerminalCount: cfg.botmuxTerminalCount,
            method: 'http_sync',
          };
        }
      } catch {
        // try next
      }
    }
  }
  if (!bin) {
    return {
      ok: true,
      configChanged: cfg.changed,
      botmuxTerminalCount: cfg.botmuxTerminalCount,
      method: 'config_only',
      detail: 'agentsview binary not found in PATH or ~/.local/bin',
    };
  }
  try {
    await execFileAsync(bin, ['source', 'sync'], {
      timeout: 45_000,
      env: { ...process.env, AGENTSVIEW_NO_DAEMON: '1', AGENTSVIEW_DATA_DIR: resolveAgentsViewDataDir(opts) },
      maxBuffer: 4 * 1024 * 1024,
    });
    return {
      ok: true,
      configChanged: cfg.changed,
      botmuxTerminalCount: cfg.botmuxTerminalCount,
      method: 'cli_sync',
    };
  } catch (err: unknown) {
    return {
      ok: false,
      configChanged: cfg.changed,
      botmuxTerminalCount: cfg.botmuxTerminalCount,
      method: 'cli_sync',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
