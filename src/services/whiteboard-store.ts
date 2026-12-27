import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { readGlobalConfig } from '../global-config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { withManagedDirectories } from './managed-directory-retention.js';
import { fetchDaemonIpc, loadDaemonIpcSecret } from '../core/daemon-ipc-auth.js';
import { findOnlineDaemon } from '../utils/daemon-discovery.js';
import { loadAllSessionsSnapshot } from './session-store.js';
import { applySessionCommandAsHost } from './session-command-host.js';
import { SESSION_ROW_MISSING_APP_ID, formatStoreHoldMessage, formatUnmigratedMessage } from './session-store-copy.js';
import { knownBotAppIds } from './known-bot-app-ids.js';
import { CREDENTIAL_TOKEN_PATTERNS, redactJwtRuns } from '../core/credential-shapes.js';
import { maskCredentialShapes } from '../core/stuck-page-catalog.js';

export type WhiteboardScope = 'chat' | 'project' | 'custom';

export interface WhiteboardMeta {
  id: string;
  title: string;
  scope: WhiteboardScope;
  larkAppId?: string;
  chatId?: string;
  workingDir?: string;
  createdFromSessionId?: string;
  createdAt: string;
  updatedAt: string;
  archived?: boolean;
}

interface WhiteboardIndex {
  version: 1;
  boards: Record<string, WhiteboardMeta>;
  bindings: Record<string, string>;
}

export interface WhiteboardBindingInput {
  larkAppId?: string;
  chatId?: string;
  workingDir?: string;
}

export interface EnsureWhiteboardInput extends WhiteboardBindingInput {
  sessionId?: string;
  title?: string;
}

export interface WhiteboardSummary extends WhiteboardMeta {
  path: string;
  preview: string;
  searchText: string;
  logCount: number;
}

export interface WhiteboardLogEntry {
  kind: string;
  at: string;
  actor?: string;
  to?: string;
  content?: string;
}

const INDEX_VERSION = 1 as const;
const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_ARCHIVE_COUNT = 3;
const DEFAULT_LOG_READ_LIMIT = 100;
const MAX_LOG_READ_LIMIT = 500;
const DEFAULT_SEARCH_TEXT_MAX_CHARS = 32_768;
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

function positiveEnvInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function whiteboardLogMaxBytes(): number {
  return positiveEnvInt('BOTMUX_WHITEBOARD_LOG_MAX_BYTES', DEFAULT_LOG_MAX_BYTES);
}

export function whiteboardEnabled(): boolean {
  return readGlobalConfig().whiteboard?.enabled === true;
}

export function whiteboardsRoot(): string {
  return join(config.session.dataDir, 'whiteboards');
}

function indexPath(): string {
  return join(whiteboardsRoot(), 'index.json');
}

function boardDir(id: string): string {
  return join(whiteboardsRoot(), id);
}

export function whiteboardBoardPath(id: string): string {
  return join(boardDir(id), 'board.md');
}

function metaPath(id: string): string {
  return join(boardDir(id), 'meta.json');
}

export function whiteboardLogPath(id: string): string {
  return join(boardDir(id), 'log.jsonl');
}

function ensureRoot(): void {
  mkdirSync(whiteboardsRoot(), { recursive: true });
}

function emptyIndex(): WhiteboardIndex {
  return { version: INDEX_VERSION, boards: {}, bindings: {} };
}

function readIndex(): WhiteboardIndex {
  const fp = indexPath();
  if (!existsSync(fp)) return emptyIndex();
  try {
    const parsed = JSON.parse(readFileSync(fp, 'utf-8')) as Partial<WhiteboardIndex>;
    return {
      version: INDEX_VERSION,
      boards: parsed.boards && typeof parsed.boards === 'object' ? parsed.boards as Record<string, WhiteboardMeta> : {},
      bindings: parsed.bindings && typeof parsed.bindings === 'object' ? parsed.bindings as Record<string, string> : {},
    };
  } catch {
    return emptyIndex();
  }
}

function writeIndex(index: WhiteboardIndex): void {
  ensureRoot();
  withManagedDirectories(index, () =>
    atomicWriteFileSync(indexPath(), JSON.stringify(index, null, 2) + '\n'));
}

// Locks reuse the cross-process file-lock primitive (utils/file-lock.ts): it
// writes the holder PID + acquire time and stale-breaks a lock whose holder
// PID is dead (atomic rename — exactly one waiter wins). This is the recovery
// the previous mkdir-based `withDirLock` lacked: a daemon killed by OOM/SIGKILL
// mid-section used to leave a `.index.lock` dir behind that blocked every
// subsequent caller for the full timeout. Each lock targets a real file path
// so the `.lock` sibling sits beside it (index.json.lock / board.md.lock /
// log.jsonl.lock) and is cleaned up in the holder's `finally`.
const INDEX_LOCK_TIMEOUT_MS = 5_000;
const BOARD_LOCK_TIMEOUT_MS = 10_000;
const LOG_LOCK_TIMEOUT_MS = 5_000;

function withIndexLock<T>(fn: () => T): T {
  ensureRoot();
  return withFileLockSync(indexPath(), fn, { maxWaitMs: INDEX_LOCK_TIMEOUT_MS });
}

function withLogLock<T>(id: string, fn: () => T): T {
  mkdirSync(boardDir(id), { recursive: true });
  return withFileLockSync(whiteboardLogPath(id), fn, { maxWaitMs: LOG_LOCK_TIMEOUT_MS });
}

// Per-board content lock serializes the read-modify-write of board.md so two
// agents updating the same shared board can't blind-overwrite each other (the
// board is a single current-state snapshot shared across the whole chat). The
// log already had a lock; the board content did not — last writer won silently
// and the loser's update vanished with no error and no history.
function withBoardLock<T>(id: string, fn: () => T): T {
  mkdirSync(boardDir(id), { recursive: true });
  return withFileLockSync(whiteboardBoardPath(id), fn, { maxWaitMs: BOARD_LOCK_TIMEOUT_MS });
}

function safeId(id: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}$/.test(id)) throw new Error('invalid_whiteboard_id');
  return id;
}

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export function normalizeWhiteboardWorkingDir(workingDir?: string): string | undefined {
  const raw = workingDir?.trim();
  if (!raw) return undefined;
  try { return resolve(expandHome(raw)); } catch { return raw; }
}

export function whiteboardBindingKey(input: WhiteboardBindingInput): string {
  const chat = input.chatId?.trim();
  if (chat) return `chat:${chat}:default`;
  const wd = normalizeWhiteboardWorkingDir(input.workingDir) ?? '-';
  return `local:${wd}`;
}

/** 初始 board.md 模板：固定中文结构，引导 agent 把白板当作「当前项目的全局上下文
 *  快照」来维护（项目目标 / 组织方式 / 核心方案 / 关键进展 / 下一步），而不是过程
 *  日志或零散备忘录。与 botmux-whiteboard skill 的结构示例保持一致。 */
const DEFAULT_WHITEBOARD_TEMPLATE = `# 当前状态

## 项目目标

- ...

## 组织方式

- ...

## 核心方案

- ...

## 关键进展

- ...

## 下一步

- ...
`;

function defaultTitle(input: EnsureWhiteboardInput): string {
  const wd = normalizeWhiteboardWorkingDir(input.workingDir);
  if (wd) return `白板：${wd.split('/').filter(Boolean).pop() ?? wd}`;
  if (input.chatId) return `白板：${input.chatId.substring(0, 12)}`;
  return '白板';
}

function writeMeta(meta: WhiteboardMeta): void {
  mkdirSync(dirname(metaPath(meta.id)), { recursive: true });
  withManagedDirectories(meta, () =>
    atomicWriteFileSync(metaPath(meta.id), JSON.stringify(meta, null, 2) + '\n'));
}

function syncMetaFromDisk(id: string, fallback?: WhiteboardMeta): WhiteboardMeta | undefined {
  const fp = metaPath(id);
  if (!existsSync(fp)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(fp, 'utf-8')) as WhiteboardMeta;
    return parsed?.id ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function getWhiteboard(id: string): WhiteboardMeta | undefined {
  const clean = safeId(id);
  const index = readIndex();
  return syncMetaFromDisk(clean, index.boards[clean]);
}

export function ensureDefaultWhiteboard(input: EnsureWhiteboardInput): WhiteboardMeta {
  if (!whiteboardEnabled()) throw new Error('whiteboard_disabled');
  return withIndexLock(() => {
    const index = readIndex();
    const key = whiteboardBindingKey(input);
    const existingId = index.bindings[key];
    if (existingId) {
      const existing = syncMetaFromDisk(existingId, index.boards[existingId]);
      if (existing && !existing.archived) return existing;
    }

    const now = new Date().toISOString();
    const id = `wb_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const normalizedWorkingDir = normalizeWhiteboardWorkingDir(input.workingDir);
    const meta: WhiteboardMeta = {
      id,
      title: input.title?.trim() || defaultTitle(input),
      scope: normalizedWorkingDir ? 'project' : 'chat',
      larkAppId: input.larkAppId,
      chatId: input.chatId,
      workingDir: normalizedWorkingDir,
      createdFromSessionId: input.sessionId,
      createdAt: now,
      updatedAt: now,
    };
    mkdirSync(boardDir(id), { recursive: true });
    atomicWriteFileSync(whiteboardBoardPath(id), DEFAULT_WHITEBOARD_TEMPLATE);
    writeFileSync(whiteboardLogPath(id), '', { flag: 'a' });
    writeMeta(meta);
    index.boards[id] = meta;
    index.bindings[key] = id;
    writeIndex(index);
    return meta;
  });
}

export function createWhiteboard(input: EnsureWhiteboardInput & { id?: string; scope?: WhiteboardScope }): WhiteboardMeta {
  if (!whiteboardEnabled()) throw new Error('whiteboard_disabled');
  return withIndexLock(() => {
    const index = readIndex();
    const id = input.id ? safeId(input.id) : `wb_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    if (index.boards[id] || existsSync(boardDir(id))) throw new Error('whiteboard_exists');
    const now = new Date().toISOString();
    const normalizedWorkingDir = normalizeWhiteboardWorkingDir(input.workingDir);
    const meta: WhiteboardMeta = {
      id,
      title: input.title?.trim() || defaultTitle(input),
      scope: input.scope ?? (normalizedWorkingDir ? 'project' : input.chatId ? 'chat' : 'custom'),
      larkAppId: input.larkAppId,
      chatId: input.chatId,
      workingDir: normalizedWorkingDir,
      createdFromSessionId: input.sessionId,
      createdAt: now,
      updatedAt: now,
    };
    mkdirSync(boardDir(id), { recursive: true });
    atomicWriteFileSync(whiteboardBoardPath(id), DEFAULT_WHITEBOARD_TEMPLATE);
    writeFileSync(whiteboardLogPath(id), '', { flag: 'a' });
    writeMeta(meta);
    index.boards[id] = meta;
    writeIndex(index);
    return meta;
  });
}

function touchWhiteboard(id: string): WhiteboardMeta {
  return withIndexLock(() => {
    const index = readIndex();
    const meta = syncMetaFromDisk(id, index.boards[id]);
    if (!meta) throw new Error('whiteboard_not_found');
    meta.updatedAt = new Date().toISOString();
    index.boards[id] = meta;
    writeMeta(meta);
    writeIndex(index);
    return meta;
  });
}

function redactWhiteboardText(text: string): string {
  let out = redactJwtRuns(text.replace(PRIVATE_KEY_BLOCK_RE, '[REDACTED]'));
  for (const pattern of CREDENTIAL_TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, '[REDACTED]');
  }
  return maskCredentialShapes(out);
}

function buildWhiteboardSearchText(redactedBoard: string, maxChars = DEFAULT_SEARCH_TEXT_MAX_CHARS): string {
  return redactedBoard.replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function normalizeLogReadLimit(limit?: number): number {
  if (limit === undefined || typeof limit !== 'number' || Number.isNaN(limit)) return DEFAULT_LOG_READ_LIMIT;
  if (limit <= 0) return 0;
  if (!Number.isFinite(limit)) return MAX_LOG_READ_LIMIT;
  return Math.min(Math.floor(limit), MAX_LOG_READ_LIMIT);
}

function parseWhiteboardLogLine(line: string): WhiteboardLogEntry | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.kind !== 'string' || !record.kind.trim()) return null;
    return {
      kind: record.kind,
      at: typeof record.at === 'string' ? record.at : '',
      ...(typeof record.actor === 'string' ? { actor: record.actor } : {}),
      ...(typeof record.to === 'string' ? { to: record.to } : {}),
      ...(typeof record.content === 'string' ? { content: record.content } : {}),
    };
  } catch {
    return null;
  }
}

export function listWhiteboards(opts?: { query?: string }): WhiteboardSummary[] {
  const index = readIndex();
  const ids = new Set([...Object.keys(index.boards)]);
  const root = whiteboardsRoot();
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== '.index.lock') ids.add(entry.name);
    }
  } catch { /* ignore */ }
  const query = opts?.query?.trim().toLowerCase() ?? '';
  const out: WhiteboardSummary[] = [];
  for (const id of ids) {
    const meta = syncMetaFromDisk(id, index.boards[id]);
    if (!meta) continue;
    const board = readWhiteboard(id, { allowDisabled: true, missingAsEmpty: true });
    const redacted = redactWhiteboardText(board);
    const preview = redacted.trim().slice(0, 500);
    const searchText = buildWhiteboardSearchText(redacted);
    if (query) {
      const haystack = [
        meta.title,
        meta.id,
        meta.scope,
        meta.workingDir,
        meta.chatId,
        meta.createdFromSessionId,
        searchText,
      ].filter(Boolean).join('\n').toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    const logCount = readLogLines(id).length;
    out.push({ ...meta, path: whiteboardBoardPath(id), preview, searchText, logCount });
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function readWhiteboardLogs(id: string, limit?: number): WhiteboardLogEntry[] {
  const clean = safeId(id);
  const maxEntries = normalizeLogReadLimit(limit);
  if (maxEntries === 0) return [];
  const lines = readLogLines(clean);
  const entries: WhiteboardLogEntry[] = [];
  for (let i = lines.length - 1; i >= 0 && entries.length < maxEntries; i--) {
    const entry = parseWhiteboardLogLine(lines[i]!);
    if (entry) entries.push(entry);
  }
  return entries;
}

export function readWhiteboard(id: string, opts?: { allowDisabled?: boolean; missingAsEmpty?: boolean }): string {
  if (!opts?.allowDisabled && !whiteboardEnabled()) throw new Error('whiteboard_disabled');
  const clean = safeId(id);
  const fp = whiteboardBoardPath(clean);
  if (!existsSync(fp)) {
    if (opts?.missingAsEmpty) return '';
    throw new Error('whiteboard_not_found');
  }
  return readFileSync(fp, 'utf-8');
}

function readLogLines(id: string): string[] {
  const dir = boardDir(id);
  const files: string[] = [];
  try {
    for (const entry of readdirSync(dir)) {
      if (entry === 'log.jsonl' || /^log\.[1-3]\.jsonl$/.test(entry)) {
        files.push(entry);
      }
    }
  } catch {
    return [];
  }
  // Read oldest → newest: log.3 (oldest archive) … log.1 (newest archive) …
  // log.jsonl (current). The previous order fn mapped log.1→1, log.2→2, log.3→3
  // which read the *newest* archive first and the *oldest* last — the rotated
  // history came out in reverse chronological order. Invert the archive index.
  const order = (name: string) => {
    if (name === 'log.jsonl') return LOG_ARCHIVE_COUNT + 1;
    const n = Number(name.match(/^log\.(\d)\.jsonl$/)?.[1] ?? 0);
    return LOG_ARCHIVE_COUNT - n + 1;
  };
  return files
    .sort((a, b) => order(a) - order(b))
    .flatMap(file => {
      try {
        return readFileSync(join(dir, file), 'utf-8')
          .split(/\r?\n/)
          .filter(line => line.trim().length > 0);
      } catch {
        return [];
      }
    });
}

function rotateWhiteboardLogIfNeeded(id: string, incomingBytes = 0): void {
  const fp = whiteboardLogPath(id);
  if (!existsSync(fp)) return;
  const maxBytes = whiteboardLogMaxBytes();
  let size = 0;
  try { size = statSync(fp).size; } catch { return; }
  if (size + incomingBytes <= maxBytes) return;

  const dir = boardDir(id);
  try { unlinkSync(join(dir, `log.${LOG_ARCHIVE_COUNT}.jsonl`)); } catch { /* ignore */ }
  for (let i = LOG_ARCHIVE_COUNT - 1; i >= 1; i--) {
    const from = join(dir, `log.${i}.jsonl`);
    if (!existsSync(from)) continue;
    renameSync(from, join(dir, `log.${i + 1}.jsonl`));
  }
  renameSync(fp, join(dir, 'log.1.jsonl'));
}

export function writeWhiteboard(id: string, content: string, opts?: { actor?: string; kind?: string; expectedUpdatedAt?: string }): WhiteboardMeta {
  if (!whiteboardEnabled()) throw new Error('whiteboard_disabled');
  const clean = safeId(id);
  // Reject empty/whitespace-only content at the store boundary so no caller
  // (CLI flag misuse, future dashboard writes) can silently blank a shared
  // board. The board is the chat-wide current-state snapshot — wiping it to
  // "" loses everyone's context with no history trail.
  if (!content.trim()) throw new Error('whiteboard_empty_content');
  mkdirSync(boardDir(clean), { recursive: true });
  return withBoardLock(clean, () => {
    const existing = getWhiteboard(clean);
    if (!existing) throw new Error('whiteboard_not_found');
    // Optional compare-and-set: if the caller read the board at updatedAt X
    // and it has since changed, refuse the blind overwrite so the caller can
    // re-read and merge. Wired as a store primitive; CLI opts in later.
    if (opts?.expectedUpdatedAt && existing.updatedAt !== opts.expectedUpdatedAt) {
      throw new Error('whiteboard_cas_mismatch');
    }
    atomicWriteFileSync(whiteboardBoardPath(clean), content.endsWith('\n') ? content : content + '\n', { followTargetSymlink: false });
    appendLog(clean, { kind: opts?.kind ?? 'write', actor: opts?.actor, content: `[overwrite ${content.length} chars]` });
    return touchWhiteboard(clean);
  });
}

export function appendLog(id: string, entry: { kind: string; actor?: string; to?: string; content?: string }): void {
  const clean = safeId(id);
  const line = JSON.stringify({ ...entry, at: new Date().toISOString() }) + '\n';
  withLogLock(clean, () => {
    rotateWhiteboardLogIfNeeded(clean, Buffer.byteLength(line, 'utf-8'));
    appendFileSync(whiteboardLogPath(clean), line, 'utf-8');
  });
}

type SessionWhiteboardRef = {
  sessionId: string;
  larkAppId?: string;
  whiteboardId?: string;
};

/** A loopback daemon that answers its heartbeat but not its socket must not
 *  hold the caller's HTTP request open. Generous for a same-host call, short
 *  enough that a wedged daemon degrades to the offline path. */
const UNBIND_IPC_TIMEOUT_MS = 5_000;

/** `cleared` — this call removed the binding. `already_changed` — the row no
 *  longer pointed at this board (someone rebound it first); nothing to do.
 *  `unresolved` — the row was deliberately left alone: the owning daemon was
 *  visible but unusable (writing behind its live cache is not allowed), or the
 *  row was gone by the time the write ran. */
type UnbindOutcome = 'cleared' | 'already_changed' | 'unresolved';
type UnbindResult = { status: UnbindOutcome; reason?: string };

/**
 * Clear one session's binding to a board that is being deleted.
 *
 * Daemon up: send the command, so the row that persists is the daemon's own.
 * Daemon down: apply the same command here, under the store's write exclusion
 * and the occupancy re-check in {@link applySessionCommandAsHost}.
 *
 * Both paths are compare-and-set against `boardId`. Deletion has already
 * removed the board from the index by the time this runs, so the daemon's
 * `ensureSessionWhiteboard` will mint a REPLACEMENT board for the session on
 * its very next turn — an unconditional clear would drop that fresh binding
 * and orphan the board the daemon just created.
 */
async function unbindSessionWhiteboard(
  session: SessionWhiteboardRef,
  boardId: string,
  dataDir: string,
): Promise<UnbindResult> {
  const larkAppId = session.larkAppId;
  // Snapshot rows always carry the store's appId (loadAllSessionsSnapshot
  // stamps it); a row without one names no store and is left alone.
  if (!larkAppId) return { status: 'unresolved', reason: SESSION_ROW_MISSING_APP_ID };
  try {
    const daemon = findOnlineDaemon(larkAppId, dataDir);
    if (daemon) {
      const res = await fetchDaemonIpc(
        daemon.ipcPort,
        `/api/sessions/${encodeURIComponent(session.sessionId)}/whiteboard`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ whiteboardId: null, expectWhiteboardId: boardId }),
          signal: AbortSignal.timeout(UNBIND_IPC_TIMEOUT_MS),
        },
        loadDaemonIpcSecret(),
      );
      // Any HTTP answer is terminal — the daemon is alive and authoritative.
      if (res.status === 409) return { status: 'already_changed' };
      if (res.ok) return { status: 'cleared' };
      return { status: 'unresolved' };
    }
  } catch { /* connection failed: the re-probe below decides whether we may write */ }
  const published = applySessionCommandAsHost(
    { sessionId: session.sessionId, larkAppId },
    { type: 'whiteboard', whiteboardId: null, expectWhiteboardId: boardId },
    { dataDir },
  );
  switch (published.outcome) {
    case 'applied': return { status: 'cleared' };
    case 'noop':
    case 'refused': return { status: 'already_changed' };
    case 'owned':
      return { status: 'unresolved', reason: formatStoreHoldMessage(published.heldBy) };
    case 'unmigrated':
      return { status: 'unresolved', reason: formatUnmigratedMessage() };
    case 'missing':
    case 'contended':
      return { status: 'unresolved' };
  }
}

/**
 * Drop a deleted board's id from every session row that still points at it.
 *
 * Used to enumerate `sessions*.json` and rewrite whole files — a second writer
 * outside the store gate, and a no-op once rows moved into SQLite. Now it goes
 * through {@link unbindSessionWhiteboard} per row. A store this process cannot
 * read skips that one session.
 */
async function clearSessionWhiteboardRefs(
  id: string,
): Promise<{ cleared: number; unresolved: number; reasons: string[] }> {
  const dataDir = config.session.dataDir;
  let snapshot: ReturnType<typeof loadAllSessionsSnapshot>;
  try {
    snapshot = loadAllSessionsSnapshot({ dataDir, knownAppIds: knownBotAppIds({ dataDir }) });
  } catch { return { cleared: 0, unresolved: 0, reasons: [] }; }
  const reasons: string[] = [];
  if (snapshot.unmigratedAppIds.length > 0) {
    reasons.push(formatUnmigratedMessage());
  }
  let cleared = 0;
  let unresolved = 0;
  for (const session of snapshot.values()) {
    if (session?.whiteboardId !== id) continue;
    let result: UnbindResult;
    try { result = await unbindSessionWhiteboard(session as unknown as SessionWhiteboardRef, id, dataDir); }
    catch { result = { status: 'unresolved' }; }
    if (result.reason && !reasons.includes(result.reason)) reasons.push(result.reason);
    if (result.status === 'cleared') cleared++;
    else if (result.status === 'unresolved') unresolved++;
  }
  return { cleared, unresolved, reasons };
}

/**
 * `unresolvedSessions` counts rows this call could NOT clear — the owning
 * daemon was visible but its IPC was unusable, or the row vanished between the
 * snapshot and the write. Those rows are not corrupt: the binding points at a
 * board that no longer exists, and the daemon's `ensureSessionWhiteboard`
 * replaces it on the session's next turn. The count exists so a caller can say
 * that instead of reporting a bare `clearedSessions: 0`.
 */
export async function deleteWhiteboard(
  id: string,
): Promise<{ ok: true; id: string; clearedSessions: number; unresolvedSessions: number; reasons?: string[] }> {
  const clean = safeId(id);
  withIndexLock(() => {
    const index = readIndex();
    delete index.boards[clean];
    for (const [key, boardId] of Object.entries(index.bindings)) {
      if (boardId === clean) delete index.bindings[key];
    }
    // Persist the index removal BEFORE touching files on disk. The old order
    // (rmSync → clearSessionWhiteboardRefs → writeIndex) left a window where a
    // crash between rmSync and writeIndex kept the on-disk index referencing a
    // board whose dir was already gone — a "ghost" board that
    // ensureDefaultWhiteboard would resurrect from the stale binding, pointing
    // sessions at a missing board.md. Index-first means a crash can at worst
    // leave an orphaned dir with no index entry (harmless), never a ghost.
    writeIndex(index);
    rmSync(boardDir(clean), { recursive: true, force: true });
  });
  // Outside the index lock: unbinding awaits daemon IPC, and the lock is
  // synchronous. Nothing here reads the index.
  const { cleared, unresolved, reasons } = await clearSessionWhiteboardRefs(clean);
  return {
    ok: true,
    id: clean,
    clearedSessions: cleared,
    unresolvedSessions: unresolved,
    ...(reasons.length > 0 ? { reasons } : {}),
  };
}

export function whiteboardPath(id: string): { dir: string; board: string; log: string; meta: string } {
  const clean = safeId(id);
  return { dir: boardDir(clean), board: whiteboardBoardPath(clean), log: whiteboardLogPath(clean), meta: metaPath(clean) };
}
