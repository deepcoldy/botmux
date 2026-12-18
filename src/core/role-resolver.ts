/**
 * Per-bot, per-chat role file resolver.
 *
 * Role definitions live in botmux's session data directory, keyed by the bot's
 * Lark app id and the chat id:
 *   {config.session.dataDir}/roles/{larkAppId}/{chatId}.md
 *
 * Storing under the session data dir (rather than the bot's project workingDir)
 * keeps role config out of the user's code repo, makes it relocate together
 * with the rest of session state via SESSION_DATA_DIR, and keying on larkAppId
 * means two bots that share a workingDir still get independent personas. Role
 * content is injected into the CLI prompt as a <role> block, allowing the same
 * bot to adopt different personas in different Lark groups.
 */

import { existsSync, readFileSync, statSync, mkdirSync, unlinkSync } from 'node:fs';
import { withFileLockSync } from '../utils/file-lock.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { join, dirname } from 'node:path';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { sha256Hex } from '../utils/canonical-input-hash.js';
import { encodeTeamRoleMode, isRoleInjectMode, type RoleInjectMode } from './role-inject-mode.js';
export type { RoleInjectMode } from './role-inject-mode.js';

// Upper bound on a role definition. Raised from the original 4 KB to give room
// for richer personas; kept as a (generous) safety cap rather than removed
// outright because the role block is injected into the prompt — by default on
// every turn — so an accidental mega-paste would bloat every round. The
// per-chat "inject once" mode (see readRoleInjectMode) offsets the per-turn
// cost when a large role is intentional. Exported so all role write paths share
// one limit.
export const MAX_ROLE_BYTES = 32 * 1024; // 32 KB (~10k CJK chars)
const ROLE_CHAT_ID_RE = /^(?:oc|om)_[A-Za-z0-9_-]{1,128}$/;

interface CacheEntry {
  mtimeMs: number;
  content: string | null; // null = file not found (negative cache)
}

const cache = new Map<string, CacheEntry>();

function cacheKey(larkAppId: string, chatId: string): string {
  return `${larkAppId}::${chatId}`;
}

/** Absolute path to the role file for a given bot + chat. */
function roleFilePath(larkAppId: string, chatId: string): string {
  assertRoleChatId(chatId);
  return join(config.session.dataDir, 'roles', larkAppId, `${chatId}.md`);
}

/** Absolute path to the team-level (per-bot, chat-independent) role file. */
function teamRoleFilePath(larkAppId: string): string {
  return join(config.session.dataDir, 'team-roles', `${larkAppId}.md`);
}

function teamCacheKey(larkAppId: string): string {
  return `team::${larkAppId}`;
}

export function isValidRoleChatId(chatId: string): boolean {
  return ROLE_CHAT_ID_RE.test(chatId);
}

function assertRoleChatId(chatId: string): void {
  if (!isValidRoleChatId(chatId)) {
    throw new Error(`invalid chat id: ${chatId}`);
  }
}

/** Truncate `content` to at most MAX_ROLE_BYTES UTF-8 bytes, never splitting a
 *  multi-byte UTF-8 sequence. O(1)-ish (single buffer slice) rather than the
 *  old byte-at-a-time loop, which mattered once the limit was raised. */
function truncateToByteLimit(content: string): string {
  const buf = Buffer.from(content, 'utf-8');
  if (buf.length <= MAX_ROLE_BYTES) return content;
  // Back off past any UTF-8 continuation bytes (0b10xxxxxx = 0x80–0xBF) so the
  // cut lands on a character boundary instead of mid-codepoint.
  let end = MAX_ROLE_BYTES;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf-8');
}

/**
 * 与 writeRoleFile 同源的规范化函数（§6.1）：trim + UTF-8 32KB 截断。
 * 期望哈希按规范化后的**落盘字节**计算，不按原始输入 / JS 字符数 / 未截断内容。
 */
export function normalizeRoleContent(content: string): string {
  return truncateToByteLimit(content.trim());
}

/** roleContentHash = sha256(utf8Bytes(normalizeRoleContent(content)))。直接 hash 规范化后的
 *  UTF-8 字节（sha256Hex 内部按 utf-8 update），**不**先 toString('hex') 再 hash hex 文本。 */
export function roleContentHash(content: string): string {
  return sha256Hex(normalizeRoleContent(content));
}

export type StrictRoleRead =
  | { kind: 'missing' }                          // 文件不存在
  | { kind: 'empty' }                            // 存在但 normalize 后为空（等价 write '' 的显式清空）
  | { kind: 'readable'; content: string }        // 读取成功，content 已 normalize
  | { kind: 'read-error'; error: string };       // existsSync/statSync/readFileSync 抛错

/**
 * 严格读取（§6.1）：区分 missing / empty / readable / read-error。直接用
 * existsSync + readFileSync 读，**不**走带负缓存/吞异常的 readRoleFile——缺失≠读错，
 * read-error 不被归一成 missing。
 */
export function readRoleFileStrict(larkAppId: string, chatId: string): StrictRoleRead {
  if (!larkAppId || !chatId || !isValidRoleChatId(chatId)) {
    return { kind: 'read-error', error: 'invalid role chat id' };
  }
  const filePath = roleFilePath(larkAppId, chatId);
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (err: any) {
    // 仅 ENOENT（文件不存在）判 missing；其它错误（EACCES/EISDIR/ENOTDIR 等）保留 read-error，
    // 不把「不可遍历父目录」「不可读旧文件」误判成「缺失」。
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'read-error', error: err?.message ?? String(err) };
  }
  const content = normalizeRoleContent(raw);
  if (!content) return { kind: 'empty' };
  return { kind: 'readable', content };
}

/** Shared stat + cache + read + truncate logic for chat and team role files. */
function readRoleFile(filePath: string, key: string, logLabel: string): string | null {
  let stat: ReturnType<typeof statSync> | null = null;
  try {
    if (!existsSync(filePath)) {
      // Negative cache
      cache.set(key, { mtimeMs: 0, content: null });
      return null;
    }
    stat = statSync(filePath);
  } catch {
    cache.set(key, { mtimeMs: 0, content: null });
    return null;
  }

  // Cache hit — skip read if mtime unchanged
  const cached = cache.get(key);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return cached.content;
  }

  // Read & validate
  try {
    const raw = readFileSync(filePath, 'utf-8');

    // Truncate by UTF-8 byte length, not JS string length (CJK chars are 3 bytes each)
    let content = raw.trim();
    if (Buffer.byteLength(content, 'utf-8') > MAX_ROLE_BYTES) {
      logger.warn(`[role] ${filePath} exceeds ${MAX_ROLE_BYTES} UTF-8 bytes (${Buffer.byteLength(content, 'utf-8')}), truncating`);
      content = truncateToByteLimit(content);
    }

    if (!content) {
      cache.set(key, { mtimeMs: stat.mtimeMs, content: null });
      return null;
    }

    cache.set(key, { mtimeMs: stat.mtimeMs, content });
    logger.info(`[role] ${logLabel} file=${filePath} (${Buffer.byteLength(content, 'utf-8')} bytes)`);
    return content;
  } catch (err: any) {
    logger.warn(`[role] failed to read ${filePath}: ${err?.message ?? err}`);
    cache.set(key, { mtimeMs: 0, content: null });
    return null;
  }
}

/**
 * Resolve the per-chat role content for a given bot (larkAppId) and chat.
 * Returns the role markdown string, or null if no role file exists.
 */
export function resolveRoleFile(larkAppId: string, chatId: string): string | null {
  if (!larkAppId || !chatId) return null;
  if (!isValidRoleChatId(chatId)) return null;
  return readRoleFile(roleFilePath(larkAppId, chatId), cacheKey(larkAppId, chatId), `chat=${chatId}`);
}

/** Clear the in-memory cache (useful for testing or manual reload). */
export function clearRoleCache(): void {
  cache.clear();
}

/** Invalidate cache for a specific larkAppId + chatId pair. */
export function invalidateRoleCache(larkAppId: string, chatId: string): void {
  cache.delete(cacheKey(larkAppId, chatId));
}

/** Write or overwrite role content for a chat. Creates the parent directory if needed. */
export function writeRoleFile(larkAppId: string, chatId: string, content: string): void {
  const filePath = roleFilePath(larkAppId, chatId);
  mkdirSync(dirname(filePath), { recursive: true });
  // Truncate by UTF-8 byte length, not JS string length
  const trimmed = truncateToByteLimit(content.trim());
  atomicWriteFileSync(filePath, trimmed);
  cache.delete(cacheKey(larkAppId, chatId)); // invalidate so next read picks up the new content
  logger.info(`[role] wrote chat=${chatId} file=${filePath} (${Buffer.byteLength(trimmed, 'utf-8')} bytes)`);
}

/** Delete a role file for a chat. */
export function deleteRoleFile(larkAppId: string, chatId: string): boolean {
  if (!isValidRoleChatId(chatId)) return false;
  const filePath = roleFilePath(larkAppId, chatId);
  try {
    unlinkSync(filePath);
    cache.delete(cacheKey(larkAppId, chatId));
    logger.info(`[role] deleted chat=${chatId} file=${filePath}`);
    return true;
  } catch (err: any) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    logger.warn(`[role] failed to delete ${filePath}: ${err?.message ?? err}`);
    return false;
  }
}

export type RoleSource = 'chat' | 'team' | 'none';

/** Resolve the team-level (per-bot) role, or null. */
export function resolveTeamRoleFile(larkAppId: string): string | null {
  if (!larkAppId) return null;
  return readRoleFile(teamRoleFilePath(larkAppId), teamCacheKey(larkAppId), `team app=${larkAppId}`);
}

/** Paths and lock shared by interactive writers and batched role/skill writes. */
export function teamRolePaths(larkAppId: string, dataDir = config.session.dataDir) {
  if (!/^[A-Za-z0-9_-]+$/.test(larkAppId)) throw new Error('invalid_role_app');
  const dir = join(dataDir, 'team-roles');
  return { role: join(dir, `${larkAppId}.md`), meta: join(dir, `${larkAppId}.meta.json`) };
}

export function withTeamRoleLock<T>(larkAppId: string, operation: () => T, dataDir = config.session.dataDir): T {
  const path = teamRolePaths(larkAppId, dataDir).role;
  mkdirSync(dirname(path), { recursive: true });
  return withFileLockSync(path, operation);
}

export interface TeamRoleValue { role: string; injectMode: RoleInjectMode }

function readTeamRoleText(path: string): string | null {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export class TeamRoleReadError extends Error {
  constructor(cause: unknown) {
    super('role_read_failed', { cause });
  }
}

/** Call under the team role lock when a subsequent write depends on this value. */
export function readTeamRoleStrict(larkAppId: string, dataDir = config.session.dataDir): TeamRoleValue {
  if (!larkAppId) return { role: '', injectMode: 'every' };
  const paths = teamRolePaths(larkAppId, dataDir);
  try {
    return { role: readTeamRoleText(paths.role) ?? '', injectMode: readTeamRoleInjectModeStrict(larkAppId, dataDir) };
  } catch (cause) {
    throw new TeamRoleReadError(cause);
  }
}

/** Call under the team role lock to get a coherent display snapshot. */
export function readTeamRoleForDisplay(larkAppId: string, dataDir = config.session.dataDir): TeamRoleValue {
  if (!larkAppId) return { role: '', injectMode: 'every' };
  return { role: readTeamRoleText(teamRolePaths(larkAppId, dataDir).role) ?? '',
    injectMode: readTeamRoleInjectMode(larkAppId, dataDir) };
}

function setTeamRoleFile(path: string, text: string | null): boolean {
  if (text !== null) {
    atomicWriteFileSync(path, text);
    return true;
  }
  try { unlinkSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function invalidateTeamRoleCache(larkAppId: string): void {
  cache.delete(teamCacheKey(larkAppId));
}

export function updateTeamRole(larkAppId: string, update: Partial<TeamRoleValue>,
  expected?: TeamRoleValue, dataDir = config.session.dataDir): (TeamRoleValue & { deleted: boolean }) | null {
  return withTeamRoleLock(larkAppId, () => {
    const paths = teamRolePaths(larkAppId, dataDir);
    if (expected) {
      const before = readTeamRoleStrict(larkAppId, dataDir);
      if (before.role !== expected.role || before.injectMode !== expected.injectMode) return null;
    }
    let deleted = false;
    if (update.role !== undefined) {
      const role = normalizeRoleContent(update.role);
      const changed = setTeamRoleFile(paths.role, role || null);
      deleted = changed && !role;
      invalidateTeamRoleCache(larkAppId);
    }
    if (update.injectMode !== undefined) {
      setTeamRoleFile(paths.meta, encodeTeamRoleMode(update.injectMode));
    }
    const role = update.role === undefined ? readTeamRoleText(paths.role) ?? '' : normalizeRoleContent(update.role);
    const injectMode = update.injectMode ?? readTeamRoleInjectMode(larkAppId, dataDir);
    return { role, injectMode, deleted };
  }, dataDir);
}

export function writeTeamRoleFile(larkAppId: string, content: string): void {
  updateTeamRole(larkAppId, { role: content });
}

export function deleteTeamRoleFile(larkAppId: string): boolean {
  try { return updateTeamRole(larkAppId, { role: '' })?.deleted === true; }
  catch (error) {
    logger.warn(`[role] failed to delete team app=${larkAppId}: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}

export type RoleCompositionMode = 'replace' | 'append';

export function isRoleCompositionMode(value: unknown): value is RoleCompositionMode {
  return value === 'replace' || value === 'append';
}

interface ResolvedRole {
  content: string | null;
  source: RoleSource;
  compositionMode: RoleCompositionMode | null;
  effectiveTruncated: boolean;
}

/** 单角色详情可以传入严格读取的正文，让 raw 与生效值使用同一份群级内容。 */
export function resolveRole(larkAppId: string, chatId: string, chat = resolveRoleFile(larkAppId, chatId)): ResolvedRole {
  let compositionMode: RoleCompositionMode | null = 'replace';
  if (larkAppId && isValidRoleChatId(chatId)) {
    try {
      compositionMode = roleCompositionModeFromMeta(readRoleMetaStrict(larkAppId, chatId));
    } catch {
      compositionMode = null;
    }
  }

  if (chat !== null && compositionMode !== 'append') {
    return { content: chat, source: 'chat', compositionMode, effectiveTruncated: false };
  }
  const team = resolveTeamRoleFile(larkAppId);
  if (chat === null) {
    return { content: team, source: team === null ? 'none' : 'team', compositionMode, effectiveTruncated: false };
  }
  const combined = team === null ? chat : `${team}

${chat}`;
  const effectiveTruncated = Buffer.byteLength(combined, 'utf-8') > MAX_ROLE_BYTES;
  return {
    content: effectiveTruncated ? truncateToByteLimit(combined) : combined,
    source: 'chat',
    compositionMode,
    effectiveTruncated,
  };
}

// ─── Role injection mode (per bot + chat) ──────────────────────────────────
// Controls how often the resolved <role> block is injected into the CLI prompt
// for a given chat:
//   'every' (default) — inject on every turn (unchanged legacy behavior)
//   'once'            — inject only on the opening turn, skip follow-ups
//   'compact'         — opening and after observed native compaction
// Stored as a small sidecar next to the chat role file so it travels with the
// rest of session state. It is keyed on (larkAppId, chatId) and applies to
// whatever role is effective for the chat — a per-chat override OR the team
// default — because it is a property of *this chat's* injection, not of the
// role text's source.

interface RoleMeta {
  inject?: RoleInjectMode;
  replyPrivately?: true;
  privateReplyNotice?: string;
  dispatchCompletionEnabled?: true;
}

/** Absolute path to the per-chat role metadata sidecar. */
function roleMetaFilePath(larkAppId: string, chatId: string): string {
  assertRoleChatId(chatId);
  return join(config.session.dataDir, 'roles', larkAppId, `${chatId}.meta.json`);
}

function readRoleMetaStrict(larkAppId: string, chatId: string): Record<string, unknown> {
  const fp = roleMetaFilePath(larkAppId, chatId);
  let raw: string;
  try {
    raw = readFileSync(fp, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid chat role metadata');
  }
  return parsed as Record<string, unknown>;
}

function roleCompositionModeFromMeta(meta: Record<string, unknown>): RoleCompositionMode | null {
  if (!Object.hasOwn(meta, 'compositionMode')) return 'replace';
  return isRoleCompositionMode(meta.compositionMode) ? meta.compositionMode : null;
}

function readRoleMeta(larkAppId: string, chatId: string): RoleMeta {
  try {
    const raw = readRoleMetaStrict(larkAppId, chatId);
    return {
      ...(isRoleInjectMode(raw.inject) ? { inject: raw.inject } : {}),
      ...(raw.replyPrivately === true ? { replyPrivately: true as const } : {}),
      ...(typeof raw.privateReplyNotice === 'string' ? { privateReplyNotice: raw.privateReplyNotice.trim() } : {}),
      ...(raw.dispatchCompletionEnabled === true ? { dispatchCompletionEnabled: true as const } : {}),
    };
  } catch {
    return {};
  }
}

function writeRoleMeta(larkAppId: string, chatId: string, meta: Record<string, unknown>): void {
  const fp = roleMetaFilePath(larkAppId, chatId);
  if (Object.keys(meta).length === 0) {
    try { unlinkSync(fp); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    return;
  }
  mkdirSync(dirname(fp), { recursive: true });
  atomicWriteFileSync(fp, JSON.stringify(meta));
}

export class RoleContentRequiredError extends Error {
  constructor() {
    super('content_required');
  }
}

/** 同步更新生效方式与可选正文。只切模式时保留原文件字节。 */
export function writeRoleComposition(
  larkAppId: string,
  chatId: string,
  mode: RoleCompositionMode,
  content?: string,
): void {
  const meta = readRoleMetaStrict(larkAppId, chatId);
  const previousMode = roleCompositionModeFromMeta(meta);
  if (previousMode === null) throw new Error('invalid chat role composition mode');

  let writeContentFirst = false;
  if (content === undefined || (previousMode === 'append' && mode === 'replace')) {
    const existing = readRoleFileStrict(larkAppId, chatId);
    if (existing.kind === 'read-error') throw new Error(existing.error);
    if (content === undefined && existing.kind !== 'readable') throw new RoleContentRequiredError();
    // 有追加正文时先落正文，避免只改模式后把旧的追加片段当作完整角色。
    writeContentFirst = existing.kind === 'readable';
  }

  if (content !== undefined && writeContentFirst) writeRoleFile(larkAppId, chatId, content);
  if (previousMode !== mode) writeRoleMeta(larkAppId, chatId, { ...meta, compositionMode: mode });
  if (content !== undefined && !writeContentFirst) writeRoleFile(larkAppId, chatId, content);
}

/**
 * Strict bot-level injection-mode read for compare-and-set. Only an actually
 * absent sidecar means the legacy 'every' default: an unreadable or malformed
 * sidecar must not be mistaken for a matching expected value.
 */
export function readTeamRoleInjectModeStrict(larkAppId: string, dataDir = config.session.dataDir): RoleInjectMode {
  if (!larkAppId) return 'every';
  return decodeTeamRoleMode(readTeamRoleText(teamRolePaths(larkAppId, dataDir).meta));
}

function decodeTeamRoleMode(raw: string | null): RoleInjectMode {
  if (raw === null) return 'every';
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid team role inject mode metadata');
  }
  const inject = (parsed as { inject?: unknown }).inject;
  if (isRoleInjectMode(inject)) return inject;
  throw new Error('invalid team role inject mode metadata');
}

/**
 * Read the bot-level DEFAULT injection mode (applies to any chat that hasn't set
 * its own). Defaults to 'every' (legacy) when unset/unparseable. This is the
 * fallback consulted by readRoleInjectMode — it lets an operator make the bot's
 * default role inject-once across all its chats from the Bot config page,
 * without touching each chat individually. Display paths keep this tolerant
 * behavior; conditional writes use readTeamRoleInjectModeStrict instead.
 */
export function readTeamRoleInjectMode(larkAppId: string, dataDir = config.session.dataDir): RoleInjectMode {
  try {
    return readTeamRoleInjectModeStrict(larkAppId, dataDir);
  } catch {
    return 'every';
  }
}

/**
 * Read the injection mode for a (bot, chat). A chat that set its own mode via
 * 角色管理 wins; otherwise we fall back to the
 * bot-level default (readTeamRoleInjectMode), which itself defaults to 'every'
 * — so legacy behavior is unchanged until an operator opts in.
 */
export function readRoleInjectMode(larkAppId: string, chatId: string): RoleInjectMode {
  if (!larkAppId || !chatId || !isValidRoleChatId(chatId)) return 'every';
  const meta = readRoleMeta(larkAppId, chatId);
  return meta.inject ?? readTeamRoleInjectMode(larkAppId);
}

/**
 * Persist the injection mode as a per-chat override only when it differs from
 * the bot-level default. Matching values remove the override so future bot
 * default changes continue to flow through to the chat.
 */
export function writeRoleInjectMode(larkAppId: string, chatId: string, mode: RoleInjectMode): void {
  const meta = readRoleMetaStrict(larkAppId, chatId);
  if (mode !== readTeamRoleInjectMode(larkAppId)) meta.inject = mode;
  else delete meta.inject;
  writeRoleMeta(larkAppId, chatId, meta);
  logger.info(`[role] inject mode chat=${chatId} app=${larkAppId} => ${mode}`);
}

/** Whether dispatch completion additionally leaves a same-topic send copy after report. */
export function readRoleDispatchCompletionEnabled(larkAppId: string, chatId: string): boolean {
  if (!larkAppId || !chatId || !isValidRoleChatId(chatId)) return false;
  return readRoleMeta(larkAppId, chatId).dispatchCompletionEnabled === true;
}

export function writeRoleDispatchCompletionEnabled(
  larkAppId: string,
  chatId: string,
  enabled: boolean,
): void {
  const meta = readRoleMetaStrict(larkAppId, chatId);
  if (enabled) meta.dispatchCompletionEnabled = true;
  else delete meta.dispatchCompletionEnabled;
  writeRoleMeta(larkAppId, chatId, meta);
  logger.info(`[role] dispatch completion chat=${chatId} app=${larkAppId} => ${enabled}`);
}

/** Remove all per-chat role metadata when the chat role is deleted. */
export function deleteRoleMeta(larkAppId: string, chatId: string): void {
  if (!isValidRoleChatId(chatId)) return;
  try { unlinkSync(roleMetaFilePath(larkAppId, chatId)); } catch { /* already absent */ }
}

/**
 * Resolve the effective role content + source (like resolveRole) plus the
 * per-chat injection mode. The prompt builder uses this to decide whether to
 * emit the <role> block on follow-up turns.
 */
export function resolveRoleInjection(
  larkAppId: string,
  chatId: string,
): { content: string | null; source: RoleSource; injectMode: RoleInjectMode } {
  const { content, source } = resolveRole(larkAppId, chatId);
  return { content, source, injectMode: content ? readRoleInjectMode(larkAppId, chatId) : 'every' };
}

/** Private delivery is a per-group setting with no bot-level inheritance. */
export function readRoleReplyPrivately(larkAppId: string, chatId: string): boolean {
  return !!larkAppId && !!chatId && readRoleMeta(larkAppId, chatId).replyPrivately === true;
}

export function writeRoleReplyPrivately(larkAppId: string, chatId: string, enabled: boolean): void {
  const meta = readRoleMetaStrict(larkAppId, chatId);
  if (enabled) meta.replyPrivately = true;
  else delete meta.replyPrivately;
  writeRoleMeta(larkAppId, chatId, meta);
}

export function readRolePrivateReplyNotice(larkAppId: string, chatId: string): string {
  return readRoleMeta(larkAppId, chatId).privateReplyNotice ?? '';
}

export function writeRolePrivateReplyNotice(larkAppId: string, chatId: string, notice: string): void {
  if (notice.length > 500) throw new Error('Private reply notice exceeds 500 characters');
  const meta = readRoleMetaStrict(larkAppId, chatId);
  if (notice.trim()) meta.privateReplyNotice = notice.trim();
  else delete meta.privateReplyNotice;
  writeRoleMeta(larkAppId, chatId, meta);
}
