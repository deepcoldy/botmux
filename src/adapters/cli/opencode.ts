import { existsSync, realpathSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { openDatabaseSyncNow } from '../../services/sqlite-compat.js';
import { resolveCommand } from './registry.js';
import { detectModelsViaExec } from './model-catalog-json.js';
import { BOTMUX_SHELL_HINTS } from './shared-hints.js';
import { wrapBracketedPaste } from './tui-input.js';
import { TMUX_INITIAL_PROMPT_ARG_BUDGET, type CliAdapter, type CliLaunchNotice, type CliLaunchResolution, type CliModelDetectionOptions, type PtyHandle, type ResumableSession } from './types.js';
import { opencodeDbPath } from '../../services/opencode-paths.js';

import { delay, scaleMs } from '../../utils/timing.js';

/**
 * OpenCode 会话存储：1.17+ 是一个全局 SQLite 库（opencode.db），session 表一行一个
 * 会话（id 形如 `ses_…`，带 directory/title/时间戳），message/part 表存对话内容。
 * TUI 用 `-s/--session <id>` 精确续接既有会话（实测 1.17.11：同目录重启后历史完整
 * 加载、新消息落在同一 session 行；不存在的 id 会立即 exit 1 "Session not found"，
 * 所以 checkResumeTargetExists 必须先探测，否则 daemon 自动重启路径会 crash-loop）。
 *
 * 会话 id 的发现走 traex 同款两条路：
 *   - writeInput 后到 DB 里验证 user part 是否落库（顺带拿到 session_id 持久化）；
 *   - 兜底：botmux 每条 prompt 都嵌 `<session_id>` 块，直接在 part 表按文本反查。
 */

const OPENCODE_SESSION_ID_RE = /^ses_[0-9A-Za-z_-]+$/;
const OPENCODE_PASTE_THRESHOLD = 150;

/** OpenCode 1.x 输入框：左边框是一列 `┃`，下边沿是 `╹▀▀▀…`，首页和会话页、空闲和
 *  忙碌时都画着。下边沿只在主题的 backgroundElement 不透明时画，透明主题（如
 *  lucent-orng）那一行是空格；左边框所有主题都画。画出来之前屏幕是空的，这时打
 *  进去的字会被整段丢掉，不落库、也不发请求。 */
const OPENCODE_COMPOSER_RE = /^[ \t]*(?:┃|╹▀{8,})/m;
/** 启动可能比 worker 的静默窗口长（每次启动都要装插件依赖）。给足但有界：
 *  输入框长相变了也只是首条消息晚这么久，不会卡住。 */
const OPENCODE_COMPOSER_WAIT_MS = 45_000;
const OPENCODE_COMPOSER_POLL_MS = 250;

/** 等到终端里出现 OpenCode 的输入框或超时。只有 tmux 能读到当前画面，读不到画面的
 *  后端不等。若因 `isCurrent()` 翻为 false 提前中止，返回 `'cancelled'` 以便调用方
 *  清理等待状态，避免后续有效写入误跳过等待。 */
async function waitForOpenCodeComposer(pty: PtyHandle, isCurrent?: () => boolean): Promise<'ready' | 'cancelled'> {
  if (!pty.captureViewportAsync) return 'ready';
  const deadline = Date.now() + scaleMs(OPENCODE_COMPOSER_WAIT_MS);
  while (Date.now() < deadline) {
    if (isCurrent && !isCurrent()) return 'cancelled';
    const screen = await pty.captureViewportAsync().catch(() => '');
    if (OPENCODE_COMPOSER_RE.test(screen)) return 'ready';
    if (isCurrent && !isCurrent()) return 'cancelled';
    await delay(OPENCODE_COMPOSER_POLL_MS);
  }
  return isCurrent && !isCurrent() ? 'cancelled' : 'ready';
}

/** `models` 列表里一行模型 id 的形态：provider/name（允许多级，如 openrouter/anthropic/claude-sonnet-4），
 *  禁止前导 `-`（避免注入 CLI 选项）以及空白和 C0/DEL/C1 控制字符。 */
const MODEL_ID_RE = /^(?!-)[^\s/\u0000-\u001f\u007f-\u009f]+(?:\/[^\s\u0000-\u001f\u007f-\u009f]+)+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MODEL_ARG_FORBIDDEN_CHAR_RE = /[\s\u0000-\u001f\u007f-\u009f]/;
// 逐行剥离 7-bit/8-bit OSC 与 CSI 转义序列，防止未闭合转义跨行吞噬后续内容。
const ANSI_OSC_RE = /(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)/g;
const ANSI_CSI_RE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;

/**
 * 校验传给 `--model` 的模型参数：拒绝空串、前导 `-`（防 CLI 选项注入）、
 * 任意空白以及 C0/DEL/C1 控制字符；兼容 `provider/name` 及自定义单段模型名。
 */
export function isValidOpenCodeModelArg(value: string): boolean {
  return value.length > 0 && !value.startsWith('-') && !MODEL_ARG_FORBIDDEN_CHAR_RE.test(value);
}

/**
 * 解析 `opencode models` / `mimo models` 的纯文本输出为模型 id 列表。
 * 输出每行一个模型，可带 ` — window 1.05M, compacts at 944K` 这类展示元数据
 * （实测 mimo 1.x）；管道下无 ANSI 颜色，但 TTY 直出时可能带 CSI/OSC，先剥掉。
 * 容错：只保留符合 provider/name 且无前导 `-`/控制字符的行，标题/空行/坏行一律跳过
 * （一条坏数据不影响其余模型）；去重并保持出现顺序。
 */
export function parseModelList(stdout: string): string[] {
  return [...new Set(stdout
    .split(/\r?\n/)
    .map((line) => line
      .replace(ANSI_OSC_RE, '')
      .replace(ANSI_CSI_RE, '')
      .replace(/\s+—.*$/, '')
      .replace(/^[ \t]+|[ \t]+$/g, ''))
    .filter((line) => MODEL_ID_RE.test(line) && isValidOpenCodeModelArg(line)))];
}

/** 判断是否 OpenCode 原生会话 id（`ses_…`）。opencode2 复用同一套 id 规则。 */
export function isOpenCodeSessionId(value: string | undefined): value is string {
  return typeof value === 'string' && OPENCODE_SESSION_ID_RE.test(value);
}

function normaliseText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// Prompt-only discovery needs a per-spawn capability, not just user text: a
// delayed previous CLI generation can write the same <session_id> + user body.
// The marker is appended to argv by this adapter and is never copied into a
// deferred/queued prompt (resolveInitialPromptDelivery returns the original).
const OPENCODE_OPENING_ATTEMPT_RE = /<botmux_opening_attempt>[0-9a-f]{32}<\/botmux_opening_attempt>$/;
function createOpenCodeOpeningAttemptPrompt(initialPrompt: string): string {
  return `${initialPrompt}\n\n<botmux_opening_attempt>${randomBytes(16).toString('hex')}</botmux_opening_attempt>`;
}

function tryRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function isExistingDirectory(path: string): boolean {
  if (!path) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function textMatches(actual: string, expected: string): boolean {
  const na = normaliseText(actual);
  const ne = normaliseText(expected);
  if (na.length === 0 || ne.length === 0) return false;
  if (na === ne) return true;
  // 多行内容在 TUI 里可能被嵌入换行提前提交（只提交了前若干完整行）：
  // 仅允许按完整行边界前缀匹配，阻断并发会话的短消息/单字符误匹配。
  if (ne.includes('\n') && ne.startsWith(`${na}\n`)) return true;
  // OpenCode 只会在原始输入前加 Directory Context；BotMux 信封本身必须作为
  // 完整、不变的后缀落库。把 user_message 内容视为不透明文本，不解析其中可能
  // 出现的 XML-looking 字符串。
  return na.endsWith(ne);
}

// -- SQLite helpers (node:sqlite, Node 22+ experimental) -----------------

/**
 * 存储层版本选择。opencode 1.x 写 V1 表（session/message/part）；opencode2
 * （next-17135 起实测）把新会话写入 V2 表（session_v2/session_message），V1 表
 * 冻结不再更新。两套表字段高度同构（id/directory/title/time_created 等一致），
 * 查询差异集中在 user 文本行的定位方式：
 *   - V1：part JOIN message，role 从 message.data 解析，text 在 part.data
 *   - V2：session_message 自带 type 列，user 文本在 data 的 $.text
 * 各 helper 按 kind 切换 SQL；opencode 适配器恒走 v1（默认），opencode2 传 v2。
 */
export type OpenCodeDbKind = 'v1' | 'v2';

type DatabaseSyncLike = {
  prepare(sql: string): StatementSyncLike;
  close(): void;
};
type StatementSyncLike = {
  get(...params: unknown[]): any;
  all(...params: unknown[]): any[];
};

/** 只读打开 opencode.db 执行一次查询。DB 是 WAL 模式且被活跃 OpenCode 进程持有，
 *  read-only 连接可并发读；任何失败（模块缺失/文件不存在/短暂锁忙）都回落 null，
 *  上层按"无法验证"降级，不影响输入投递本身。opencode2 与 opencode 共用该库。 */
export function withDb<T>(fn: (db: DatabaseSyncLike) => T, dbPath = opencodeDbPath()): T | null {
  if (!existsSync(dbPath)) return null;
  // Runtime-agnostic open: node:sqlite on Node, bun:sqlite on the compiled
  // binary (node:sqlite is absent under Bun). Returns null if neither loads,
  // matching the best-effort degrade below.
  const db = openDatabaseSyncNow(dbPath, { readOnly: true }) as DatabaseSyncLike | null;
  if (!db) return null;
  try {
    return fn(db);
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** 提交验证基线：当前存储层最大 time_created（epoch ms，与 worker 同机同钟）。
 *  之后只认 >= 基线的新行，避免历史消息误配。 */
export function snapPartBaseline(kind: OpenCodeDbKind = 'v1', dbPath = opencodeDbPath()): number | null {
  const table = kind === 'v2' ? 'session_message' : 'part';
  return withDb((db) => {
    const row = db.prepare(`SELECT COALESCE(MAX(time_created), 0) AS ts FROM ${table}`).get() as { ts: number } | undefined;
    return row?.ts ?? 0;
  }, dbPath);
}

/**
 * 基线之后是否出现文本匹配的 user 行；命中则带回其 session_id（= OpenCode 原生
 * 会话 id）。全局 DB 多实例并发写也安全：靠文本相等排除别的会话的行。
 * 严格 `>` 基线：`>=` 会在"用户因疑似丢失而重发同一段文本"时误配上一条的行，
 * 把真丢失误报为已提交；同毫秒漏检的窗口可忽略（新行时间戳必然晚于既有最大值）。
 */
function detectNewSubmit(
  baseline: number,
  expectedText: string,
  kind: OpenCodeDbKind,
  dbPath: string,
): { found: boolean; cliSessionId?: string; unreadable?: true } {
  const q = kind === 'v2'
    ? "SELECT session_id AS sid, CASE WHEN json_valid(data) THEN json_extract(data, '$.text') END AS text " +
      "FROM session_message WHERE type = 'user' " +
      '  AND time_created > ? ' +
      "  AND CASE WHEN json_valid(data) THEN json_extract(data, '$.text') END IS NOT NULL " +
      'ORDER BY time_created DESC LIMIT 20'
    : "SELECT p.session_id AS sid, CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.text') END AS text " +
      'FROM part p JOIN message m ON m.id = p.message_id ' +
      'WHERE p.time_created > ? ' +
      "  AND CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') END = 'user' " +
      "  AND CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.type') END = 'text' " +
      'ORDER BY p.time_created DESC LIMIT 20';
  return withDb((db) => {
    const rows = db.prepare(q).all(baseline) as { sid?: string; text?: unknown }[];
    for (const r of rows) {
      if (!isOpenCodeSessionId(r.sid)) continue;
      if (typeof r.text === 'string' && textMatches(r.text, expectedText)) {
        return { found: true, cliSessionId: r.sid };
      }
    }
    return { found: false };
  }, dbPath) ?? { found: false, unreadable: true };
}

// Unlike a submit recheck, --prompt starts a new root session. Require both
// this worker's logical session and this physical spawn's unique attempt marker;
// otherwise a same-text session from an earlier generation is indistinguishable
// until after an incorrect first-attach-wins binding has already happened.
export function findOpenCodeOpeningSession(
  baseline: number,
  content: string,
  workingDir: string,
  botmuxSessionId: string,
): string | undefined {
  if (!botmuxSessionId || !botmuxSessionId.trim()) return undefined;
  const prompt = normaliseText(content);
  const sessionMarker = `<session_id>${botmuxSessionId}</session_id>`;
  if (!prompt.split('\n').includes(sessionMarker) || !OPENCODE_OPENING_ATTEMPT_RE.test(prompt)) return undefined;
  const resolvedWorkingDir = tryRealpath(workingDir);
  return withDb(db => {
    const rows = db.prepare(`
      SELECT s.id AS sid,
        CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.text') END AS text
      FROM session s JOIN part p ON p.session_id = s.id
      WHERE s.time_created > ? AND s.parent_id IS NULL AND s.directory IN (?, ?)
        AND p.message_id = (
          SELECT m.id FROM message m WHERE m.session_id = s.id
            AND CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') END = 'user'
          ORDER BY m.id LIMIT 1
        )
        AND CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.type') END = 'text'
    `).all(baseline, workingDir, resolvedWorkingDir) as { sid?: string; text?: unknown }[];
    const matches = rows.filter(row => {
      if (!isOpenCodeSessionId(row.sid) || typeof row.text !== 'string') return false;
      const text = normaliseText(row.text);
      return text === prompt || (text.startsWith('[Directory Context: ') && text.endsWith('\n' + prompt));
    });
    // Count distinct sessions, not rows: one opening user message can carry
    // several matching text parts, which must not look like two candidates.
    const sids = new Set(matches.map(row => row.sid!));
    return sids.size === 1 ? [...sids][0] : undefined;
  }) ?? undefined;
}

/** 提交验证轮询（writeInput 共用实现，opencode2 复用）：基线已由调用方采样，
 *  之后只认 > 基线的新 user 行；命中则带回 cliSessionId。斜杠命令基线为 null
 *  （不产生 user message 行），直接视为已提交。kind 选存储层（v1/v2）。 */
export async function detectOpenCodeSubmit(
  pty: PtyHandle,
  baseline: number | null,
  content: string,
  delayFn: (ms: number) => Promise<void> = delay,
  kind: OpenCodeDbKind = 'v1',
  dbPath = opencodeDbPath(),
  retryEnter = true,
): Promise<{ submitted: boolean; cliSessionId?: string; recheck?: () => { submitted: boolean; cliSessionId?: string } | false }> {
  const trySendEnter = (): boolean => {
    try {
      if (pty.sendSpecialKeys) pty.sendSpecialKeys('Enter');
      else pty.write('\r');
      return true;
    } catch {
      return false;
    }
  };

  if (baseline === null) return { submitted: true };

  for (let attempt = 0; attempt < 3; attempt++) {
    const match = detectNewSubmit(baseline, content, kind, dbPath);
    if (match.found) {
      return match.cliSessionId
        ? { submitted: true, cliSessionId: match.cliSessionId }
        : { submitted: true };
    }
    await delayFn(800);
    // 等待期间记录可能已落库：发送重试 Enter 前先复查，命中就不再补发 Enter
    // （避免对已提交的内容多按一次回车，把输入框里本已提交的行再触发一次）。
    const afterWait = detectNewSubmit(baseline, content, kind, dbPath);
    if (afterWait.found) {
      return afterWait.cliSessionId
        ? { submitted: true, cliSessionId: afterWait.cliSessionId }
        : { submitted: true };
    }
    if (retryEnter && !trySendEnter()) return { submitted: false };
  }
  const finalMatch = detectNewSubmit(baseline, content, kind, dbPath);
  if (finalMatch.found) {
    return finalMatch.cliSessionId
      ? { submitted: true, cliSessionId: finalMatch.cliSessionId }
      : { submitted: true };
  }
  const recheck = () => {
    const late = detectNewSubmit(baseline, content, kind, dbPath);
    return late.found
      ? { submitted: true, cliSessionId: late.cliSessionId }
      : false;
  };
  return { submitted: false, recheck };
}

/** 兜底反查：botmux 每条 prompt 都带 `<session_id>xxx</session_id>` 块，按该精确标记
 *  在合法 JSON 的 user 文本字段里找最近命中的 OpenCode 会话。用于 cliSessionId 尚未
 *  持久化时的 resume（典型：首条消息经输入队列投递、没走 writeInput 验证就被 suspend/重启）。 */
export function latestOpenCodeSessionForBotmuxSession(botmuxSessionId: string, kind: OpenCodeDbKind = 'v1', dbPath = opencodeDbPath()): string | undefined {
  if (!botmuxSessionId || !botmuxSessionId.trim()) return undefined;
  const marker = `<session_id>${botmuxSessionId}</session_id>`;
  const q = kind === 'v2'
    ? 'SELECT session_id AS sid FROM session_message ' +
      "WHERE type = 'user' " +
      "  AND CASE WHEN json_valid(data) THEN CASE WHEN json_type(data, '$.text') = 'text' " +
      "      THEN instr(json_extract(data, '$.text'), ?) END END > 0 " +
      'ORDER BY time_created DESC LIMIT 50'
    : 'SELECT p.session_id AS sid ' +
      'FROM part p JOIN message m ON m.id = p.message_id ' +
      "WHERE CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') END = 'user' " +
      "  AND CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.type') END = 'text' " +
      "  AND CASE WHEN json_valid(p.data) THEN CASE WHEN json_type(p.data, '$.text') = 'text' " +
      "      THEN instr(json_extract(p.data, '$.text'), ?) END END > 0 " +
      'ORDER BY p.time_created DESC LIMIT 50';
  return withDb((db) => {
    const rows = db.prepare(q).all(marker) as { sid?: string }[];
    for (const row of rows) {
      if (isOpenCodeSessionId(row.sid)) return row.sid;
    }
    return undefined;
  }, dbPath) ?? undefined;
}

export function sessionRowExists(cliSessionId: string, kind: OpenCodeDbKind = 'v1', dbPath = opencodeDbPath()): boolean | null {
  const table = kind === 'v2' ? 'session_v2' : 'session';
  return withDb((db) => {
    const row = db.prepare(`SELECT 1 AS ok FROM ${table} WHERE id = ? LIMIT 1`).get(cliSessionId) as { ok?: number } | undefined;
    return !!row?.ok;
  }, dbPath);
}

/** 会话忙碌态判断的时效窗口（毫秒）。超过此窗口未更新的异常/孤儿记录不判忙，避免进程异常终止导致死锁。 */
export const OPENCODE_BUSY_FRESHNESS_MS = 120_000;

/**
 * 探测 OpenCode 会话当前是否处于执行中（时效内的工具调用中或模型生成中）。
 *
 * 判 busy 准则（必须在 freshnessWindowMs 时效窗口内，满足任一即为 busy）：
 *  1. 存在属于该 session、状态为 `status: "running"` 的 tool part；
 *  2. 该 session 最新的一条 assistant message 处于未完成状态（没有 completed 时间戳）。
 */
export function isOpenCodeInitialPromptComplete(
  baseline: number,
  cliSessionId: string,
  kind: OpenCodeDbKind = 'v1',
  dbPath = opencodeDbPath(),
): boolean {
  return withDb((db) => {
    if (kind === 'v2') {
      // 候选 completed assistant（坏行/非 assistant 行不参与候选）。以其
      // time_created=t 为界：t 之后若存在不可解析的 message，说明候选完成之后的
      // 状态无法确认（即使其后又有有效 user 行也不能证明坏行所属回合已结束），
      // 继续等待；t 之前的旧坏行属于历史噪声，保留容错。
      const assistant = db.prepare(
        "SELECT time_created AS t, rowid AS tRowid, " +
        "CASE WHEN json_valid(data) THEN json_extract(data, '$.time.completed') END AS completed " +
        "FROM session_message WHERE session_id = ? AND type = 'assistant' AND time_created > ? " +
        'ORDER BY time_created DESC, rowid DESC LIMIT 1',
      ).get(cliSessionId, baseline) as { t?: number; tRowid?: number; completed?: number | null } | undefined;
      if (assistant?.t === undefined || assistant.tRowid === undefined
        || assistant.completed === undefined || assistant.completed === null) return false;
      // 用 (time_created, rowid) 元组界定候选之后的行，避免同毫秒后插入的坏行漏检。
      const newerMalformed = db.prepare(
        'SELECT 1 AS bad FROM session_message ' +
        'WHERE session_id = ? ' +
        '  AND (time_created > ? OR (time_created = ? AND rowid > ?)) ' +
        '  AND json_valid(data) = 0 LIMIT 1',
      ).get(cliSessionId, assistant.t, assistant.t, assistant.tRowid) as { bad?: number } | undefined;
      if (newerMalformed?.bad) return false;
      const topLevelRunning = db.prepare(
        'SELECT 1 AS busy FROM session_message ' +
        'WHERE session_id = ? AND (time_created > ? OR time_updated > ?) ' +
        "  AND CASE WHEN json_valid(data) THEN json_extract(data, '$.state.status') END = 'running' " +
        'LIMIT 1',
      ).get(cliSessionId, baseline, baseline) as { busy?: number } | undefined;
      if (topLevelRunning?.busy) return false;
      const nestedRunning = db.prepare(
        'SELECT 1 AS busy FROM session_message AS m, ' +
        "json_each(CASE WHEN json_valid(m.data) THEN CASE WHEN json_type(m.data, '$.content') = 'array' " +
        "THEN json_extract(m.data, '$.content') ELSE json_array() END ELSE json_array() END) AS p " +
        'WHERE m.session_id = ? AND (m.time_created > ? OR m.time_updated > ?) ' +
        // 只认 content 里真实的 object part；字符串元素（即使其文本恰好是一段
        // JSON）是模型输出，不能二次解析成工具状态误判忙。
        "  AND p.type = 'object' " +
        "  AND CASE WHEN json_valid(p.value) THEN json_extract(p.value, '$.state.status') END = 'running' " +
        'LIMIT 1',
      ).get(cliSessionId, baseline, baseline) as { busy?: number } | undefined;
      return !nestedRunning?.busy;
    }

    // 候选 completed assistant 同理：以其 time_created=t 为界，t 之后的
    // message/part 若有不可解析行，不能跳过它复用旧完成态（后续有效 user 行
    // 或 CASE 过滤都会掩盖坏行），继续等待；t 之前的旧坏行保留容错。
    const assistant = db.prepare(
      "SELECT time_created AS t, rowid AS tRowid, " +
      "CASE WHEN json_valid(data) THEN json_extract(data, '$.time.completed') END AS completed " +
      'FROM message ' +
      'WHERE session_id = ? AND time_created > ? ' +
      "  AND CASE WHEN json_valid(data) THEN json_extract(data, '$.role') END = 'assistant' " +
      'ORDER BY time_created DESC, rowid DESC LIMIT 1',
    ).get(cliSessionId, baseline) as { t?: number; tRowid?: number; completed?: number | null } | undefined;
    if (assistant?.t === undefined || assistant.tRowid === undefined
      || assistant.completed === undefined || assistant.completed === null) return false;
    // 候选之后的 message：语法损坏，或合法 JSON 但缺/空 role（角色不可判定），
    // 都视为未知状态；元组边界保留同毫秒内先于候选插入的旧行容错。
    const newerBadMessage = db.prepare(
      'SELECT 1 AS bad FROM message ' +
      'WHERE session_id = ? ' +
      '  AND (time_created > ? OR (time_created = ? AND rowid > ?)) ' +
      '  AND CASE WHEN json_valid(data) = 0 THEN 1 ' +
      '           WHEN json_extract(data, \'$.role\') IS NULL THEN 1 ELSE 0 END = 1 LIMIT 1',
    ).get(cliSessionId, assistant.t, assistant.t, assistant.tRowid) as { bad?: number } | undefined;
    if (newerBadMessage?.bad) return false;
    // part 表与 message 不共享 rowid 序列；同毫秒先后无法证明时保守等待，
    // 故对 t 及更晚的损坏 part 一律视为未知（t 之前的旧坏行仍容错）。
    const newerBadPart = db.prepare(
      'SELECT 1 AS bad FROM part ' +
      'WHERE session_id = ? AND time_created >= ? AND json_valid(data) = 0 LIMIT 1',
    ).get(cliSessionId, assistant.t) as { bad?: number } | undefined;
    if (newerBadPart?.bad) return false;
    const runningTool = db.prepare(
      'SELECT 1 AS busy FROM part ' +
      'WHERE session_id = ? AND time_created > ? ' +
      "  AND CASE WHEN json_valid(data) THEN json_extract(data, '$.type') END = 'tool' " +
      "  AND CASE WHEN json_valid(data) THEN json_extract(data, '$.state.status') END = 'running' " +
      'LIMIT 1',
    ).get(cliSessionId, baseline) as { busy?: number } | undefined;
    return !runningTool?.busy;
  }, dbPath) ?? false;
}

export function isOpenCodeSessionBusy(
  cliSessionId: string,
  kind: OpenCodeDbKind = 'v1',
  freshnessWindowMs: number = OPENCODE_BUSY_FRESHNESS_MS,
  dbPath = opencodeDbPath(),
  /** 由 worker 注入：本会话 CLI 子进程是否存活；undefined = 无法判断（无 pid）。 */
  isCliProcessAlive?: () => boolean | undefined,
): boolean {
  const freshBaseline = Date.now() - freshnessWindowMs;

  if (kind === 'v2') {
    return withDb((db) => {
      // V2 的权威「整轮结束」标记：OpenCode 2 在每个执行回合（成功 / 失败 /
      // interrupted）彻底 drain 后，都会写入一条 type='idle' 的 session_message
      // （实测 2.0.x：`{ time: { created }, outcome: 'succeeded' | 'failed' | … }`，
      // 落在最后一条 assistant completed 之后数毫秒）。该标记不参与插件事件流
      // （`session.idle` 只在 TUI 本地 bus 上），但在 TUI / serve / run 三种模式下
      // 都会持久化，因此是区分「整轮结束」与「步骤间等待」的唯一权威存储依据。
      const lastIdle = db.prepare(
        "SELECT COALESCE(MAX(time_created), 0) AS t FROM session_message " +
        "WHERE session_id = ? AND type = 'idle'"
      ).get(cliSessionId) as { t?: number } | undefined;
      // 各结构信号统一用「严格晚于 turnCutoff」做回合内隔离（time_updated /
      // time_created > turnCutoff）。若某行的更新时刻与 idle 标记恰好同毫秒，该行
      // 会被划到上一回合而漏判一步；实测 idle 落在最后一条 assistant completed
      // 之后数毫秒，该窗口概率极低，且即使误判也只多等一个探测周期、下一条 idle
      // 即可自愈，故保留严格大于（不用 >=）以免把刚闭合回合的收尾行重新判忙。
      const turnCutoff = lastIdle?.t ?? 0;

      // V1 导入记录没有 idle。仅在全部消息可追溯到已完成的旧回合时放行；原生 V2 回合继续等待 idle。
      if (!turnCutoff && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message'").get()) {
        const nativeV2 = db.prepare(
          "SELECT 1 FROM session_message m WHERE m.session_id=? AND m.type IN ('user','assistant') " +
          "AND NOT EXISTS (SELECT 1 FROM message v1 WHERE v1.id=m.id AND v1.session_id=m.session_id) LIMIT 1"
        ).get(cliSessionId);
        const invalidLegacy = db.prepare('SELECT 1 FROM message WHERE session_id=? AND NOT json_valid(data) LIMIT 1').get(cliSessionId);
        if (!nativeV2 && !invalidLegacy) {
          const user = db.prepare("SELECT id FROM message WHERE session_id=? AND CASE WHEN json_valid(data) THEN json_extract(data,'$.role') END='user' ORDER BY time_created DESC, rowid DESC LIMIT 1").get(cliSessionId) as { id: string } | undefined;
          const last = db.prepare("SELECT data FROM message WHERE session_id=? AND CASE WHEN json_valid(data) THEN json_extract(data,'$.role') END='assistant' ORDER BY time_created DESC, rowid DESC LIMIT 1").get(cliSessionId) as { data: string } | undefined;
          const newest = db.prepare('SELECT MAX(time_updated) AS t FROM message WHERE session_id=?').get(cliSessionId) as { t?: number } | undefined;
          if (user && last && (newest?.t ?? Date.now()) < freshBaseline) {
            const terminal = JSON.parse(last.data);
            if (terminal && typeof terminal === 'object' && terminal.parentID === user.id
              && typeof terminal.time?.completed === 'number'
              && (terminal.finish === 'stop' || terminal.error)) return false;
          }
        }
      }

      // 第一步：纯结构性地判断回合是否尚未闭合，**不做任何时效筛选**。
      // 「回合是否结束」与「进程是否还活着」必须分开：前台长工具期间 DB 可以
      // 数分钟零写入（实测 opencode 2.0.32 前台 sleep 150：工具 running 期间
      // 连续 149s 无任何行创建/更新；tool.progress 是 ephemeral 事件不落库，
      // session_inbox/session_pending 也为空），用 DB 静默推断死亡必然误杀。
      //
      // 1. 工具仍在运行。V2 把 part 嵌在 assistant message 的 `content[]` 里
      //    （`content[*].state.status='running'`，实测 2.0.x 行形状），旧查询只
      //    查消息顶层 `$.state.status`，而顶层恒为 NULL —— 该判据在 2.0.32 实测
      //    100% 漏检。按行 time_updated 落在 idle 标记之后做回合内隔离：长工具
      //    的 time_created 可能很旧，但完成时 time_updated 会刷新；顶层查询保留
      //    作旧/未来行形状的防御性兜底。
      //
      //    坏数据隔离：同一会话里任意一行 data 非法、`content` 不是数组、或
      //    content 元素是非 JSON 文本（实测 2.0.x 最终回复行 content 可能是纯
      //    字符串标量、数组里也可能混普通字符串），都不能让整条 busy 查询抛错
      //    而 fail-open——withDb 会把异常吞成 null → busy=false，恰好退回本函数
      //    要修的假空闲。两道防护：
      //    a) json_each 入口只对「合法 data 且 content 是数组」展开，否则给空数组
      //       （坏 data / 标量 content 不产生任何元素）；
      //    b) 元素取值用 CASE：json_each 对对象元素返回的 p.value 也是该对象的
      //       JSON 文本（typeof 恒为 'text'），故 json_valid(p.value) 同时覆盖
      //       真实对象 part 与「字符串元素里包着 JSON 文本」两种形状；普通字符串
      //       /数字/null/布尔/嵌套数组由 json_valid 或 json_extract 返回 NULL 自然
      //       排除。注意不要改成 json_type(p.value)='object'：它会把裸 JSON 文本
      //       二次解析成 object 而转去取路径值，在字符串元素上路径为 NULL 反致漏检。
      //    status 用 = 'running' 精确匹配：大小写变体（"Running"）或数值（42）不
      //    算运行中（2.0.32 实测线形状恒为小写）；要容忍大小写须显式 lower()。
      const nestedRunningTool = db.prepare(
        'SELECT 1 AS busy FROM session_message AS m, ' +
        "json_each(CASE WHEN json_valid(m.data) THEN CASE WHEN json_type(m.data, '$.content') = 'array' " +
        "THEN json_extract(m.data, '$.content') ELSE json_array() END ELSE json_array() END) AS p " +
        'WHERE m.session_id = ? AND m.time_updated > ? ' +
        "  AND CASE WHEN json_valid(p.value) THEN json_extract(p.value, '$.state.status') END = 'running' " +
        'LIMIT 1'
      ).get(cliSessionId, turnCutoff) as { busy?: number } | undefined;

      // 顶层 running 兜底：json_extract 必须包在顺序无关的 CASE 里（不能写
      // `json_valid(data) AND json_extract(...)`——SQLite 不保证 AND 求值顺序，
      // 反序或在 SELECT 投影里会对坏 data 抛 malformed JSON）。
      const topLevelRunning = db.prepare(
        "SELECT 1 AS busy FROM session_message " +
        "WHERE session_id = ? AND time_updated > ? " +
        "  AND CASE WHEN json_valid(data) THEN json_extract(data, '$.state.status') END = 'running' " +
        "LIMIT 1"
      ).get(cliSessionId, turnCutoff) as { busy?: number } | undefined;

      // 2. 回合内已有 assistant message 但尚未 completed（模型生成中）。同样用
      //    顺序无关 CASE 包住 json_extract，避免坏 data 行抛错毒化整个回调。
      const incompleteAssistant = db.prepare(
        "SELECT 1 AS busy FROM session_message " +
        "WHERE session_id = ? AND type = 'assistant' AND time_updated > ? " +
        "  AND CASE WHEN json_valid(data) THEN json_extract(data, '$.time.completed') IS NULL ELSE 0 END " +
        "LIMIT 1"
      ).get(cliSessionId, turnCutoff) as { busy?: number } | undefined;

      // 3. idle 之后存在 user message：回合已提交但 idle 标记尚未写入。
      //    覆盖两类屏幕启发式必误判的空档（旧逻辑在这两处都返回 false）：
      //    a) 提交后、首条 assistant 落库前（relay 首 token 延迟）；
      //    b) 上一条 assistant 已 completed、下一步 assistant 尚未创建
      //       （步骤间等待；实测 relay 下 2–8s，超过 IdleDetector 的 2s 静默
      //       窗口 + 3.5s db-busy 探测周期，卡片会翻成「等待输入」并提前放行
      //       回合权威 / 推进排队输入）。
      const openTurnUserMessage = db.prepare(
        "SELECT 1 AS busy FROM session_message " +
        "WHERE session_id = ? AND type = 'user' AND time_created > ? " +
        "LIMIT 1"
      ).get(cliSessionId, turnCutoff) as { busy?: number } | undefined;

      const turnOpen = !!(nestedRunningTool?.busy || topLevelRunning?.busy
        || incompleteAssistant?.busy || openTurnUserMessage?.busy);
      if (!turnOpen) return false;

      // 第二步：回合未闭合时，用「进程是否存活」区分长任务与崩溃孤儿。
      //  - 进程存活：无条件判忙。DB 静默不等于空闲（长工具 / 长 relay 等待），
      //    闭合信号只有 idle 标记，等待本身是回合的一部分。
      //  - 进程已退出：fail-open（与旧版孤儿保护意图一致）。opencode 下次打开
      //    该会话会自行对账：实测被杀会话残留的 running part 在 resume 时被
      //    改写为 tool/error、补齐 assistant completed，再正常写 idle 标记。
      //
      // 已知取舍（无上界）：若库里从无 idle 标记（旧版本写过的历史会话，或某次
      // idle 落库失败）而 CLI 进程一直存活，turnCutoff=0、上面的结构信号恒真，
      // busy 会一直保持——「从未 idle + 行全部陈旧 + 末条已 completed」与「长 relay
      // 步骤间空档」仅凭 DB 无法区分（后者本就要求进程存活时继续判忙），故不做
      // DB 侧超时兜底；进程退出即靠上面的 fail-open 解除。90s 首次就绪硬超时是
      // worker 侧的独立逃生阀。如未来需要更早放行，应叠加「屏幕已出现 composer」
      // 之类非 DB 信号，而不是给结构判据加时效。
      const liveness = isCliProcessAlive?.();
      if (liveness === true) return true;
      if (liveness === false) return false;

      // 拿不到进程信号时（无 pid 的 adopt 等）回退到旧的 DB 存活性窗口：
      // freshnessWindowMs 内没有任何行被创建或更新，视为异常 / 孤儿，fail-open。
      const alive = db.prepare(
        "SELECT 1 AS alive FROM session_message " +
        "WHERE session_id = ? AND (time_created > ? OR time_updated > ?) " +
        "LIMIT 1"
      ).get(cliSessionId, freshBaseline, freshBaseline) as { alive?: number } | undefined;
      return !!alive?.alive;
    }, dbPath) ?? false;
  }

  return withDb((db) => {
    // 1. 检查是否存在时效内处于 running 状态的 tool part（CASE WHEN json_valid 隔离单行坏 JSON）
    const runningTool = db.prepare(
      'SELECT 1 AS busy FROM part ' +
      'WHERE session_id = ? AND time_created > ? ' +
      "  AND CASE WHEN json_valid(data) THEN json_extract(data, '$.type') END = 'tool' " +
      "  AND CASE WHEN json_valid(data) THEN json_extract(data, '$.state.status') END = 'running' " +
      'LIMIT 1'
    ).get(cliSessionId, freshBaseline) as { busy?: number } | undefined;
    if (runningTool?.busy) return true;

    // 2. 检查最新 assistant message 是否处于时效内的未完成态（无 completed 时间戳）
    const lastMsg = db.prepare(
      "SELECT CASE WHEN json_valid(data) THEN json_extract(data, '$.time.completed') END AS completed " +
      'FROM message ' +
      'WHERE session_id = ? AND time_created > ? ' +
      "  AND CASE WHEN json_valid(data) THEN json_extract(data, '$.role') END = 'assistant' " +
      'ORDER BY time_created DESC LIMIT 1'
    ).get(cliSessionId, freshBaseline) as { completed?: number | null } | undefined;

    if (!lastMsg) return false;
    if (lastMsg.completed === undefined || lastMsg.completed === null) return true;
    return false;
  }, dbPath) ?? false;
}

/** Import path（/adopt 第二过滤器）共用实现：从当前存储层的会话表列出可续接的
 *  顶层会话（parent_id 非空的是子代理会话，跳过）。opencode2 与 opencode 共用
 *  同一库文件，kind 区分表空间。 */
export function listOpenCodeResumableSessions(opts: { limit: number; exclude?: ReadonlySet<string> }, kind: OpenCodeDbKind = 'v1', dbPath = opencodeDbPath()): ResumableSession[] {
  const { limit, exclude } = opts;
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const targetLimit = Math.floor(limit);
  if (targetLimit <= 0) return [];
  const table = kind === 'v2' ? 'session_v2' : 'session';
  const excludeCount = exclude?.size ?? 0;
  // 单页拉取上限（控制内存）；总扫描预算必须完整覆盖 exclude 集合——这些行只做
  // Set 查找、不触发 stat。若预算小于 exclude 数量，大量较新的已接管会话会耗尽
  // 游标，让 /adopt 漏掉排在后面的外部会话（旧实现一次取 limit + exclude.size）。
  // 另留非法 id / 已删除目录行的余量，避免顶部坏行再次饿死 limit。
  const pageSize = Math.min(Math.max(targetLimit + excludeCount, 32), 200);
  const maxScanRows = targetLimit + excludeCount + Math.max(targetLimit * 20, 1000);
  return withDb((db) => {
    const stmt = db.prepare(
      `SELECT id, directory, title, time_updated AS timeUpdated FROM ${table} ` +
      'WHERE parent_id IS NULL AND time_archived IS NULL ' +
      'ORDER BY time_updated DESC, id ASC LIMIT ? OFFSET ?',
    );
    const out: ResumableSession[] = [];
    let offset = 0;
    while (out.length < targetLimit && offset < maxScanRows) {
      const fetchCount = Math.min(pageSize, maxScanRows - offset);
      const rows = stmt.all(fetchCount, offset) as {
        id?: string;
        directory?: string;
        title?: string;
        timeUpdated?: number;
      }[];
      if (rows.length === 0) break;
      for (const r of rows) {
        if (out.length >= targetLimit) break;
        if (!isOpenCodeSessionId(r.id)) continue;
        if (exclude?.has(r.id)) continue;
        if (typeof r.directory !== 'string' || !isExistingDirectory(r.directory)) continue;
        out.push({
          cliSessionId: r.id,
          cwd: r.directory,
          title: typeof r.title === 'string' ? r.title.trim() : '',
          lastActivityAt: typeof r.timeUpdated === 'number' && Number.isFinite(r.timeUpdated) ? r.timeUpdated : 0,
        });
      }
      if (rows.length < fetchCount) break;
      offset += rows.length;
    }
    return out;
  }, dbPath) ?? [];
}

// -------------------------------------------------------------------------

export interface OpenCodeLikeAdapterOptions {
  id: CliAdapter['id'];
  defaultBin: string;
  dataRoot: string;
  authPaths?: readonly string[];
  dbPath: () => string;
  skillsDir: string;
  hookConfigPath: string;
  resumeFindsOwnSession?: boolean;
  modelChoices: readonly string[] | undefined;
  /** live 模型枚举的子命令参数（opencode / mimo 都是 `models` 纯文本列表）。 */
  modelListArgs: readonly string[];
  startupArgs?: readonly string[];
  /**
   * 该 CLI 的原生「自动放行」标志（如 opencode 的 `--auto`）。
   *
   * 托管态里 TUI 的权限确认没人看得见：turn 会静默卡在 `once/always/reject`
   * 上直到有人在终端点一次。opencode 自带只放行「本来要 ask」的 `--auto`
   * （显式 deny 仍生效），所以 `disableCliBypass` 未开时按其它 adapter
   * （copilot `--allow-all-tools`、claude `--dangerously-skip-permissions`）
   * 的既有约定带上它。
   *
   * 留空表示该 CLI 没有等价标志（mimo 就没有），保持原样不注入。
   */
  autoApproveArg?: string;
  /**
   * `autoApproveArg` 的最低可用版本（含）。给了就必须能证明版本够新才注入：
   * 版本未知 / 解析不出来一律按「不支持」处理，保持旧 argv。
   *
   * opencode v1 的 `--auto` 是 1.17.12 才加的，老版本收到未知 flag 会打帮助并
   * exit 1，而 daemon 的自动重启会把它放大成 crash-loop —— 比静默卡死更难查，
   * 所以这里宁可不加也不赌。
   */
  autoApproveMinVersion?: string;
  /**
   * 进程起来后的第一次写入先等输入框画出来（见 waitForOpenCodeComposer）。
   * 首条消息超出启动参数预算、resume、带启动命令时都改成启动后打字，
   * 打早了会被吞。只给确认过输入框长相的 CLI 打开。
   */
  waitsForComposer?: boolean;
}

/**
 * 版本门控：`>= min` 返回 true。版本未知 / 解析失败 / 主次版本缺失返回 undefined
 * （= 当作不支持），调用方据此保持旧 argv。只比较 major.minor.patch，
 * 允许 `v` 前缀和 `-beta.1` 这类预发布后缀。
 */
function versionAtLeast(version: string | undefined, min: string): boolean | undefined {
  const parse = (value: string): number[] | null => {
    const core = value.trim().replace(/^[^0-9]*/, '').split(/[-+]/, 1)[0];
    const parts = core.split('.');
    if (parts.length < 2) return null;
    const nums = parts.map(part => (/^\d+$/.test(part) ? Number(part) : Number.NaN));
    return nums.some(n => !Number.isFinite(n)) ? null : nums;
  };
  const have = parse(version ?? '');
  const want = parse(min);
  if (!have || !want) return undefined;
  for (let i = 0; i < Math.max(have.length, want.length); i++) {
    const a = have[i] ?? 0;
    const b = want[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export function createOpenCodeLikeAdapter(pathOverride: string | undefined, runtime: OpenCodeLikeAdapterOptions): CliAdapter {
  // resolvedBin is lazy: setup constructs adapters only to read static
  // modelChoices and must not shell out (see resolveCommand); the binary path
  // is a spawn-time concern.
  const rawBin = pathOverride ?? runtime.defaultBin;
  let cachedBin: string | undefined;
  let launchNotice: CliLaunchNotice | undefined;
  let launchResolution: CliLaunchResolution | undefined;
  // 已等过或正在等待输入框的终端句柄：每次 spawn 都是新的 backend 句柄，所以只有
  // 启动后的第一次写入会等；并发调用复用同一在途 Promise 直到输入框就绪或超时；
  // 若因 isCurrent() 提前中止则清掉记录，避免后续写操作跳过等待向空白 TUI 盲写。
  const composerChecked = new WeakMap<PtyHandle, Promise<'ready' | 'cancelled'>>();
  async function waitForFirstComposer(pty: PtyHandle, isCurrent?: () => boolean): Promise<void> {
    while (true) {
      if (isCurrent && !isCurrent()) return;
      const existing = composerChecked.get(pty);
      if (existing) {
        const outcome = await existing;
        if (outcome === 'ready') return;
        continue;
      }
      const pending = waitForOpenCodeComposer(pty, isCurrent).then(
        (outcome) => {
          if (outcome === 'cancelled' && composerChecked.get(pty) === pending) {
            composerChecked.delete(pty);
          }
          return outcome;
        },
        (err) => {
          if (composerChecked.get(pty) === pending) {
            composerChecked.delete(pty);
          }
          throw err;
        },
      );
      composerChecked.set(pty, pending);
      const outcome = await pending;
      if (outcome === 'ready' || (isCurrent && !isCurrent())) return;
    }
  }

  return {
    id: runtime.id,
    // Whole dir kept REAL, not just auth.json: opencode keeps its global SQLite DB
    // (opencode.db, WAL mode) here. Under the deny-by-default file sandbox a path
    // not in authPaths doesn't exist, so the DB is unreachable / can't get the
    // POSIX fcntl locks SQLite needs (same failure as codex, see codex.ts).
    authPaths: [...(runtime.authPaths ?? [runtime.dataRoot])],
    get resolvedBin(): string { return (cachedBin ??= resolveCommand(rawBin)); },

    launchNotice: () => launchNotice,
    launchResolution: () => launchResolution,
    ...(runtime.id === 'opencode' ? {
      prepareInitialPromptArg({ initialPrompt }: { initialPrompt: string }) {
        return { initialPrompt: createOpenCodeOpeningAttemptPrompt(initialPrompt) };
      },
    } : {}),
    buildArgs({ sessionId, resume, resumeSessionId, initialPrompt, model, disableCliBypass, cliVersion }) {
      launchNotice = undefined;
      launchResolution = undefined;
      const args: string[] = [...(runtime.startupArgs ?? [])];
      // 权限确认放行：不传 `--auto` 时，OpenCode 的默认 `ask`（V1 是
      // external_directory / .env 等）会停在 TUI 里等确认，而飞书侧完全看不到，
      // 整个 turn 静默卡死。`disableCliBypass` 显式打开时保持现状让人工把关；
      // 声明了最低版本的 flag 还要版本够新（探测不到就不加，见
      // autoApproveMinVersion）。
      if (runtime.autoApproveArg && !disableCliBypass) {
        const minVersion = runtime.autoApproveMinVersion;
        const supported = minVersion ? versionAtLeast(cliVersion, minVersion) : true;
        if (supported) {
          args.push(runtime.autoApproveArg);
          if (cliVersion) {
            launchResolution = {
              kind: 'opencode_auto_needs_newer_cli', flag: runtime.autoApproveArg, version: cliVersion,
            };
          }
        } else if (supported === false && cliVersion && minVersion) {
          launchNotice = { kind: 'opencode_auto_needs_newer_cli', flag: runtime.autoApproveArg, version: cliVersion, minVersion };
        }
      }
      if (model !== undefined) {
        if (CONTROL_CHAR_RE.test(model)) {
          throw new RangeError(`Invalid OpenCode model argument: ${JSON.stringify(model)}`);
        }
        const trimmedModel = model.trim();
        if (trimmedModel) {
          if (!isValidOpenCodeModelArg(trimmedModel)) {
            throw new RangeError(`Invalid OpenCode model argument: ${JSON.stringify(trimmedModel)}`);
          }
          args.push('--model', trimmedModel);
        }
      }
      // Resume：优先用持久化的 cliSessionId，否则按 botmux session id 文本反查。
      // 找不到或 DB 返回非法 id 就退化为全新会话（与旧行为一致）——绝不带无效 id 启动，
      // `opencode -s <不存在的id>` 会立即 exit 1 → daemon 自动重启 crash-loop。
      const openCodeSessionId = resume
        ? (isOpenCodeSessionId(resumeSessionId) ? resumeSessionId : latestOpenCodeSessionForBotmuxSession(sessionId, 'v1', runtime.dbPath()))
        : undefined;
      if (openCodeSessionId && isOpenCodeSessionId(openCodeSessionId)) {
        args.push('--session', openCodeSessionId);
      }
      // Use --prompt for the initial prompt.  OpenCode's Bubble Tea TUI
      // has an async startup phase; writing to stdin during this window
      // may be lost.  --prompt injects it once the TUI is ready.
      // 注意：`-s` resume 下 --prompt 会被 OpenCode 忽略（实测 1.17.11），worker 靠
      // initialPromptArgsIgnoredOnResume 在 resume 时把 prompt 改走输入队列，
      // 所以这里 resume 分支收到的 initialPrompt 恒为 undefined。
      if (initialPrompt) {
        args.push('--prompt', initialPrompt);
      }
      return args;
    },

    passesInitialPromptViaArgs: true,
    // OpenCode bakes the full first-round prompt into `--prompt <content>`.
    // The 8 KB budget came from the old inline tmux launch, but tmux panes now
    // load their full argv from a private pane-launch file, so that limit no
    // longer binds. Keep the budget unchanged so short prompts retain the
    // reliable cold-start path and longer prompts retain the post-start queue.
    maxInitialPromptArgBytes: TMUX_INITIAL_PROMPT_ARG_BUDGET,
    // OpenCode 只在"新会话"应用 --prompt，`-s` 续接时静默忽略（消息会丢）。
    // 置位后 worker 在 resume spawn 时把初始 prompt 转入常规输入队列。
    initialPromptArgsIgnoredOnResume: true,
    durableInitialPromptViaArgs: true,
    captureInitialPromptArgSubmission() {
      return snapPartBaseline('v1', runtime.dbPath());
    },
    async confirmInitialPromptArgSubmission(baseline, content) {
      return detectOpenCodeSubmit({ write() {} }, baseline, content, delay, 'v1', runtime.dbPath(), false);
    },
    findInitialPromptArgSubmission(baseline, content) {
      if (baseline === null) return { submitted: false };
      const result = detectNewSubmit(baseline, content, 'v1', runtime.dbPath());
      if (result.unreadable) return { submitted: false, unreadable: true };
      return result.cliSessionId
        ? { submitted: result.found, cliSessionId: result.cliSessionId }
        : { submitted: result.found };
    },
    isInitialPromptComplete(baseline, cliSessionId) {
      return baseline !== null && isOpenCodeInitialPromptComplete(baseline, cliSessionId, 'v1', runtime.dbPath());
    },
    rawCommandInputMode: 'paste-line',
    rawCommandSettleMs: 300,

    buildResumeCommand({ sessionId, cliSessionId }) {
      const sid = isOpenCodeSessionId(cliSessionId) ? cliSessionId : latestOpenCodeSessionForBotmuxSession(sessionId, 'v1', runtime.dbPath());
      if (!sid || !isOpenCodeSessionId(sid)) return null;
      return `${runtime.defaultBin} -s ${sid}`;
    },

    resumeFindsOwnSession: runtime.resumeFindsOwnSession,

    /** Resume 目标预检：id 不在 session 表 → false（worker 落回全新会话并提示），
     *  避免 `Session not found` exit 1 被放大成自动重启 crash-loop。DB 读不了
     *  （node:sqlite 缺失 / 首次运行 / sandbox 未授权该 DB 路径）→ undefined，交给
     *  worker 的二级重启护栏。 */
    checkResumeTargetExists({ sessionId, cliSessionId }) {
      const sid = isOpenCodeSessionId(cliSessionId) ? cliSessionId : latestOpenCodeSessionForBotmuxSession(sessionId, 'v1', runtime.dbPath());
      if (!sid) {
        // 反查也找不到 → buildArgs 会退化为全新会话，spawn 本身不会失败。
        // 返回 undefined 让 spawn 正常走（fresh），不触发"无法恢复"提示误报。
        return withDb(() => true, runtime.dbPath()) === null ? undefined : false;
      }
      const exists = sessionRowExists(sid, 'v1', runtime.dbPath());
      return exists === null ? undefined : exists;
    },

    /** Import path（/adopt 第二过滤器）：从全局 session 表列出可续接的顶层会话
     *  （parent_id 非空的是子代理会话，跳过）。title 是 OpenCode 自动生成的摘要。 */
    listResumableSessions(opts) {
      return Promise.resolve(listOpenCodeResumableSessions(opts, 'v1', runtime.dbPath()));
    },

    waitForStartupCommandInput: runtime.waitsForComposer ? waitForFirstComposer : undefined,
    async writeInput(pty: PtyHandle, content: string) {
      if (runtime.waitsForComposer) await waitForFirstComposer(pty);
      // 提交验证基线先于写入采样（traex 同款）。斜杠命令是 TUI 命令面板输入，
      // 不产生 user message 行，跳过验证（重试 Enter 还可能误触面板项）。
      const isSlashCommand = content.startsWith('/');
      const needsPaste = !isSlashCommand && (content.length > OPENCODE_PASTE_THRESHOLD || content.includes('\n'));
      const baseline = isSlashCommand ? null : snapPartBaseline('v1', runtime.dbPath());

      try {
        if (pty.sendText && pty.sendSpecialKeys) {
          const written = needsPaste && pty.pasteText ? pty.pasteText(content) : pty.sendText(content);
          // A rejected (possibly partial) write must not be submitted.
          if (written === false) throw new Error('opencode input write rejected');
          await delay(200);
          pty.sendSpecialKeys('Enter');
        } else {
          // Raw PTY has no tmux paste-buffer to add these markers. Without
          // them, long/deferred or multiline prompts are parsed as individual
          // key events and can be dropped instead of submitted as one message.
          pty.write(needsPaste ? wrapBracketedPaste(content) : content);
          await delay(1000);
          pty.write('\r');
        }
      } catch {
        return { submitted: false };
      }

      // DB-backed submit verification + cliSessionId 捕获。node:sqlite 不可用或
      // DB 缺失（首次运行 / sandbox 未授权该 DB 路径）→ 维持旧行为：盲发、假定成功。
      if (baseline === null) return undefined;

      const result = await detectOpenCodeSubmit(pty, baseline, content, delay, 'v1', runtime.dbPath());
      if (result.submitted) {
        return result.cliSessionId
          ? { submitted: true, cliSessionId: result.cliSessionId }
          : { submitted: true };
      }
      return { submitted: false, recheck: result.recheck };
    },

    completionPattern: undefined,   // quiescence only — no explicit completion marker
    readyPattern: undefined,        // Bubble Tea TUI — no reliable prompt indicator; rely on quiescence + spinner guard
    // No reliable prompt anchor: require 4s of silence before the FIRST paste
    // so cold start / resume→fresh cannot type into a still-booting TUI; later
    // cycles return to the normal 2s window.
    firstPromptQuiescenceMs: 4_000,
    busyPattern: undefined,
    isSessionBusy({ sessionId, cliSessionId }) {
      const sid = isOpenCodeSessionId(cliSessionId)
        ? cliSessionId
        : latestOpenCodeSessionForBotmuxSession(sessionId, 'v1', runtime.dbPath());
      if (!sid) return false;
      return isOpenCodeSessionBusy(sid, 'v1', OPENCODE_BUSY_FRESHNESS_MS, runtime.dbPath());
    },
    systemHints: BOTMUX_SHELL_HINTS,
    altScreen: true,                // Bubble Tea renders in alternate screen buffer
    readOnlyRemoteScroll: true,
    skillsDir: runtime.skillsDir,
    // botmux hook 安装：spawn 时写入 OpenCode 插件文件，
    // 使 question.asked 事件自动转发到 `botmux hook opencode`。
    hookInstall: {
      configPath: runtime.hookConfigPath,
      format: 'opencode-plugin',
    },
    asksViaHook: true,
    // Live 模型枚举：`<bin> models` 输出纯文本列表（每行 provider/name，可带
    // 展示元数据，见 parseModelList）。仅 dashboard 在用户选中该 CLI 时按需调用，
    // 不在 daemon/worker 启动路径上；任何异常（spawn 失败/超时/输出为空）一律
    // fail-soft 返回 null，picker 回退到下面的 modelChoices。
    // 命令始终按 login shell 解析（resolvedBin）。子进程环境默认沿用本进程；
    // 只有调用方声明 isolatedEnv（为另行启动的 core 探测，如企微托管 core）
    // 时才改用传入的 env。
    async detectModels(options?: CliModelDetectionOptions): Promise<readonly string[] | null> {
      if (options?.isolatedEnv) {
        if (!options.env) return null;
        return detectModelsViaExec(this.resolvedBin, runtime.modelListArgs, parseModelList, { ...options.env });
      }
      return detectModelsViaExec(this.resolvedBin, runtime.modelListArgs, parseModelList, undefined);
    },
    // OpenCode model 通常 provider/name 形式（anthropic/claude-sonnet-4、openai/gpt-5），
    // 自由度高，候选只做引导，setup 时选 Other 自定义最常见。
    modelChoices: runtime.modelChoices ? [...runtime.modelChoices] : undefined,
  };
}

export function createOpenCodeAdapter(pathOverride?: string): CliAdapter {
  return createOpenCodeLikeAdapter(pathOverride, {
    id: 'opencode',
    defaultBin: 'opencode',
    dataRoot: '~/.local/share/opencode',
    dbPath: opencodeDbPath,
    skillsDir: '~/.config/opencode/skills',
    hookConfigPath: '~/.config/opencode/plugin/botmux-ask.js',
    resumeFindsOwnSession: true,
    // Data root + the global config dir: opencode.json (providers / model), the
    // botmux ask plugin written above and global skills. Under the oncall
    // sandbox the config dir was absent, so OpenCode fell back to its built-in
    // hosted model and the botmux ask hook never loaded. Read-write, like
    // MiMoCode's: OpenCode installs plugin dependencies into it on every start
    // (package.json / node_modules) and exits on a read-only mount.
    authPaths: ['~/.local/share/opencode', '~/.config/opencode'],
    modelListArgs: ['models'],
    autoApproveArg: '--auto',
    autoApproveMinVersion: '1.17.12',
    waitsForComposer: true,
    modelChoices: CLI_MODEL_CHOICES['opencode'],
  });
}
