import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  getBot,
  getLoadedConfigPath,
  loadBotConfigs,
  type BotConfig,
  type BotDefaultOncall,
} from '../bot-registry.js';
import { config } from '../config.js';
import { resolveBotsConfigFile } from '../core/config-dir.js';
import { sanitizeWikiSingleLine } from '../core/wiki/inbox-format.js';
import {
  initCompiledWiki,
  lintCompiledWiki,
  normalizeCompiledWikiConfig,
  renderWikiL1Index,
  validateCompiledWikiHostRoot,
  writeWikiInboxNote,
  WIKI_INBOX_KINDS,
  WIKI_L1_HARD_MAX_BYTES,
  WIKI_L1_HARD_MAX_LINES,
  WIKI_TEMPLATES,
  type CompiledWikiConfig,
  type WikiInboxKind,
  type WikiTemplateId,
} from '../core/wiki/index.js';
import { parseWikiFrontmatter } from '../core/wiki/linter.js';
import { canonicalWikiRealpath, sameCanonicalWikiPath } from '../core/wiki/store.js';
import { buildWikiTemplateBundle } from '../core/wiki/templates.js';
import {
  countWikiLines,
  truncateUtf8Bytes,
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_L1_DEFAULT_MAX_BYTES,
  WIKI_L1_DEFAULT_MAX_LINES,
  WIKI_PAGE_DIRS,
  WIKI_PAGE_TYPES,
} from '../core/wiki/types.js';
import { normalizeBrand } from '../im/lark/lark-hosts.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';
import { FileLockTimeoutError, withFileLock } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import {
  hasInvalidTraceScope,
  hasTraceRecordingConfigured,
  resolveEffectiveTraceScope,
  validateTraceGroupNameRegex,
} from '../utils/trace-group-regex.js';
import {
  readGlobalCompiledWikiStatus,
  resolveDashboardCompiledWikiHostDenyRoots,
  updateBotCompiledWikiConfig,
  type GlobalCompiledWikiStatus,
} from './compiled-wiki-config-store.js';
import { setOncallTraceSettings } from './oncall-store.js';
import { readTraceSummary } from './oncall-trace-report.js';
import { validateOncallTraceDir, type OncallTraceMeta } from './oncall-trace.js';
import { readOncallTraces, type TraceList } from './oncall-trace-view.js';
import { ProtectedResultStore } from './protected-result-store.js';

export type BotMemoryCategory = 'topic' | 'preference' | 'decision' | 'entity' | 'pattern';
export type BotMemoryEntryKind = 'page' | 'inbox' | 'meta';
export type BotMemorySource = 'bot' | 'global' | 'none';

export interface BotMemoryAutoCompileConfig {
  enabled: boolean;
  /** 允许范围：15–1440，默认 60 */
  intervalMinutes: number;
}

export interface BotMemoryEntrySummary {
  path: string;
  title: string;
  kind: BotMemoryEntryKind;
  category?: BotMemoryCategory;
  summary: string;
  updatedAt: string;
  lineCount: number;
  bytes: number;
  editable: boolean;
  deletable: boolean;
}

export interface BotMemoryOverview {
  ok: true;
  enabled: boolean;
  needsRepair: boolean;
  source: BotMemorySource;
  root: string | null;
  inheritedGlobalRoot: string | null;
  globalConfigUnreadable: boolean;
  maxIndexLines: number | null;
  maxIndexBytes: number | null;
  traceSupported: boolean;
  traceEnabled: boolean;
  hasSavedTracePolicy: boolean;
  traceIncludePrivate: boolean;
  traceDir: string | null;
  autoCompile: BotMemoryAutoCompileConfig;
  stats: {
    pageCount: number;
    inboxCount: number;
    pendingTraceCount: number;
    indexLines: number;
    indexMaxLines: number;
    lastCompiledAt: string | null;
    lastLintStatus: 'unknown' | 'pass' | 'fail';
    lastLintWarnings: number;
    lastLintErrors: number;
  };
  entries: BotMemoryEntrySummary[];
  issueCode?: string;
}

export interface BotMemoryPageDetail {
  ok: true;
  path: string;
  title: string;
  kind: BotMemoryEntryKind;
  category?: BotMemoryCategory;
  summary: string;
  body: string;
  raw: string;
  updatedAt: string;
  lineCount: number;
  bytes: number;
  editable: boolean;
  deletable: boolean;
  etag: string;
}

export interface EnableBotMemoryRequest {
  includePrivate?: boolean;
  template?: 'personal' | 'team' | 'research';
  forceSeparate?: boolean;
}

export type EnableBotMemoryResult = BotMemoryOverview & {
  compiledWiki: CompiledWikiConfig | null;
  createdWiki: boolean;
  createdTrace: boolean;
  preservedTracePolicy: boolean;
};

export type DisableBotMemoryResult = BotMemoryOverview & {
  compiledWiki: null;
  preservedPath: string | null;
};

export interface SaveBotMemoryPageRequest {
  path?: string;
  title: string;
  category?: BotMemoryCategory;
  summary?: string;
  body: string;
  expectedEtag?: string;
}

export interface AddBotMemoryNoteRequest {
  title: string;
  body: string;
  kind?: BotMemoryCategory | 'human_feedback' | 'corrected';
}

export interface AddBotMemoryNoteResult {
  ok: true;
  path: string;
  entry: BotMemoryEntrySummary;
}

export interface CompileBotMemoryResult {
  ok: true;
  changed: boolean;
  processedInbox: number;
  processedTraces: number;
  touchedPages: string[];
  commitSha: string | null;
  compiledAt: string;
  overview: BotMemoryOverview;
}

export interface UpdateBotMemorySettingsRequest {
  autoCompile?: { enabled: boolean; intervalMinutes?: number };
  traceIncludePrivate?: boolean;
  compiledWiki?: { root: string; maxIndexLines?: number; maxIndexBytes?: number } | null;
}

export type UpdateBotMemorySettingsResult = BotMemoryOverview & {
  compiledWiki?: CompiledWikiConfig | null;
};

export interface BotMemoryLintIssue {
  file?: string;
  code?: string;
  message: string;
}

export interface LintBotMemoryResult {
  ok: true;
  passed: boolean;
  errors: BotMemoryLintIssue[];
  warnings: BotMemoryLintIssue[];
  indexLines: number;
  indexMaxLines: number;
}

export interface BotMemoryHistoryResult {
  ok: true;
  commits: Array<{ sha: string; shortSha: string; message: string; date: string }>;
}

export interface RollbackBotMemoryResult {
  ok: true;
  restoredSha: string;
  newCommitSha: string;
  overview: BotMemoryOverview;
}

export class BotMemoryError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra?: Record<string, unknown>,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'BotMemoryError';
  }
}

export interface BotMemoryOptions {
  homeDir?: string;
  dataDir?: string;
  stateDir?: string;
  loadedBotsConfigPath?: string;
  extraDenyRoots?: readonly string[];
  current?: () => boolean;
  listSessions?: () => Parameters<typeof readOncallTraces>[1];
  now?: () => Date;
  lockWaitMs?: number;
}

export const BOT_MEMORY_APP_HEADER = 'x-botmux-memory-app';
export const BOT_MEMORY_MAX_FILE_BYTES = 256 * 1024;
export const BOT_MEMORY_MIN_INTERVAL_MINUTES = 15;
export const BOT_MEMORY_MAX_INTERVAL_MINUTES = 1440;
export const BOT_MEMORY_DEFAULT_INTERVAL_MINUTES = 60;

const MAX_REL_PATH_LENGTH = 512;
const MAX_SLUG_LENGTH = 40;
const MAX_COLLISION_ATTEMPTS = 32;
const MAX_SUMMARY_CHARS = 140;
const MAX_COMPILED_ITEM_LINES = 40;
const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_STATE_HISTORY = 5000;
const MAX_TRACE_META_BYTES = 512 * 1024;
const MAX_TRACE_EVENTS_BYTES = 512 * 1024;
const MAX_TRACE_SCAN = 500;
const MAX_TRACE_EVENTS_LINES = 400;
const MAX_TRACE_BULLETS = 12;
const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const VALID_RETENTION_DAYS = new Set([0, 7, 30, 90]);
const PROTECTED_DELETE_PATHS_LOWER = new Set(['index.md', 'schema.md', 'log.md', 'inbox/readme.md']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const BODY_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const ETAG_RE = /^[0-9a-f]{64}$/i;
const DAY_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
const PRIVATE_IM_ID_RE = /(?<![A-Za-z0-9_])(oc|ou|om|omt|on|cli)_[A-Za-z0-9]{12,}\b/g;

// Minimal baseline credential redaction aligned with src/core/wiki/linter.ts Gate 4,
// applied only to auto-compiled excerpts so ordinary text and URLs stay intact.
const BASIC_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
  /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /(?<![A-Za-z0-9_])(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])AKLT[A-Za-z0-9_-]{16,}\b/g,
  /(?<![A-Za-z0-9-])xox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi,
  /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|sqlserver):\/\/[^\s:@/]*:)[^\s@/]+(@[^\s/]+)/gi,
  /([?&](?:X-Amz-Signature|X-Tos-Signature|X-Goog-Signature|Signature|token)=)[^&\s"'<>)]+/gi,
  /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|private[_-]?key|token|secret)\s*[:=]\s*(['"`]))(?![\s*]*\2)[^'"`\r\n]{6,}(\2)/gi,
  /\b((?:set-cookie|cookie)\s*:\s*)[^\s;][^\r\n]{6,}/gi,
  /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|private[_-]?key|secret|token)\s*[:=]\s*)(?!\s|[*]{2,}|<|\[|\{|your[_-]|example|placeholder|changeme|REDACTED)[A-Za-z0-9_./+=-]{12,}\b/gi,
];

const GIT_ALLOWED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'TZ',
  'TMPDIR',
]);

const SECTION_TITLES: Record<BotMemoryCategory, string> = {
  entity: 'Entities',
  topic: 'Topics',
  decision: 'Decisions',
  preference: 'Preferences',
  pattern: 'Patterns',
};

const CATEGORY_ORDER: readonly BotMemoryCategory[] = [
  'entity',
  'topic',
  'decision',
  'preference',
  'pattern',
];

const STARTER_TEMPLATE_FILE_SETS: readonly ReadonlySet<string>[] = WIKI_TEMPLATES.map(
  (tpl) => new Set(Object.keys(buildWikiTemplateBundle(tpl).files)),
);

interface PersistedBotMemoryState {
  version: 1;
  autoCompile: BotMemoryAutoCompileConfig;
  processedInbox: string[];
  processedTraces: string[];
  lastCompiledAt: string | null;
  lastLint: {
    status: 'unknown' | 'pass' | 'fail';
    warnings: number;
    errors: number;
  };
}

interface PendingTraceItem {
  traceKey: string;
  sessionId: string;
  title: string;
  createdAt: string;
  lines: string[];
}

interface ResolvedOptions {
  homeDir: string;
  dataDir: string;
  stateDir: string;
  loadedBotsConfigPath?: string;
  extraDenyRoots?: readonly string[];
  current?: () => boolean;
  listSessions?: () => Parameters<typeof readOncallTraces>[1];
  now: () => Date;
  lockWaitMs?: number;
}

const inProcessLockQueues = new Map<string, Promise<unknown>>();

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function formatUtcDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function expandHome(raw: string, homeDir: string): string {
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/')) return join(homeDir, raw.slice(2));
  return raw;
}

function isDotGitSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (lower === '.git') return true;
  // Guard trailing dots/spaces that Windows silently strips when resolving `.git`.
  return segment.trim().replace(/\.+$/, '').toLowerCase() === '.git';
}

function hasDotGitSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).some((seg) => isDotGitSegment(seg));
}

function isPathInsideRoot(candidateAbs: string, rootAbs: string): boolean {
  const rel = process.platform === 'darwin' || process.platform === 'win32'
    ? relative(rootAbs.toLowerCase(), candidateAbs.toLowerCase())
    : relative(rootAbs, candidateAbs);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false;
  return !isAbsolute(rel);
}

function pathsOverlap(a: string, b: string): boolean {
  return sameCanonicalWikiPath(a, b) || isPathInsideRoot(a, b) || isPathInsideRoot(b, a);
}

function canonicalizeMaybeMissing(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return canonicalWikiRealpath(abs);
  } catch {
    // Walk upward until an existing ancestor is found.
  }
  const trailing: string[] = [];
  let cursor = abs;
  for (;;) {
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    trailing.unshift(cursor.slice(parent.length).replace(/^[\\/]+/, ''));
    cursor = parent;
    if (existsSync(cursor)) {
      try {
        return join(canonicalWikiRealpath(cursor), ...trailing);
      } catch {
        return abs;
      }
    }
  }
}

function isHomeOrRootOrAncestor(candidate: string, homeDir: string): boolean {
  const resolvedHome = resolve(homeDir);
  const canonicalHome = canonicalizeMaybeMissing(resolvedHome);
  const abs = resolve(candidate);
  const canon = canonicalizeMaybeMissing(abs);
  for (const target of [abs, canon]) {
    if (target === '/' || target === resolvedHome || target === canonicalHome) return true;
    for (const h of [resolvedHome, canonicalHome]) {
      if (isPathInsideRoot(h, target)) return true;
    }
  }
  return false;
}

/**
 * Default state directory sits alongside `dataDir` (`join(dirname(dataDir), 'bot-memory')`),
 * falling back to `join(dataDir, 'bot-memory')` when `dirname(dataDir)` is home/root/ancestor.
 */
export function resolveBotMemoryStateDir(dataDir: string, homeDir = homedir()): string {
  const resolvedDataDir = resolve(dataDir);
  const parent = dirname(resolvedDataDir);
  if (isHomeOrRootOrAncestor(parent, homeDir)) {
    return join(resolvedDataDir, 'bot-memory');
  }
  return join(parent, 'bot-memory');
}

function resolveOptions(opts?: BotMemoryOptions): ResolvedOptions {
  const homeDir = resolve(opts?.homeDir ?? homedir());
  const dataDir = resolve(opts?.dataDir ?? config.session.dataDir);
  const stateDir = resolve(opts?.stateDir ?? resolveBotMemoryStateDir(dataDir, homeDir));
  return {
    homeDir,
    dataDir,
    stateDir,
    loadedBotsConfigPath: opts?.loadedBotsConfigPath,
    extraDenyRoots: opts?.extraDenyRoots,
    current: opts?.current,
    listSessions: opts?.listSessions,
    now: opts?.now ?? (() => new Date()),
    lockWaitMs: opts?.lockWaitMs,
  };
}

function tryLstat(targetPath: string): Stats | undefined {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw err;
  }
}

function ensureStateDir(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
}

async function withQueuedLock<T>(
  stateDir: string,
  lockStem: string,
  lockWaitMs: number | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  ensureStateDir(stateDir);
  const target = join(stateDir, lockStem);
  const previous = inProcessLockQueues.get(target);
  const task = (async () => {
    await previous?.catch(() => undefined);
    try {
      return await withFileLock(target, () => fn(), lockWaitMs !== undefined ? { maxWaitMs: lockWaitMs } : {});
    } catch (err) {
      if (err instanceof FileLockTimeoutError) {
        throw new BotMemoryError(409, 'lock_timeout');
      }
      throw err;
    }
  })();
  inProcessLockQueues.set(target, task);
  try {
    return await task;
  } finally {
    if (inProcessLockQueues.get(target) === task) {
      inProcessLockQueues.delete(target);
    }
  }
}

function wikiLockStem(canonicalRoot: string): string {
  const key = process.platform === 'darwin' || process.platform === 'win32'
    ? canonicalRoot.toLowerCase()
    : canonicalRoot;
  return `bot-memory-wiki-${sha256Hex(key).slice(0, 16)}`;
}

function stateFilePath(stateDir: string, appId: string): string {
  return join(stateDir, `bot-memory-state-${sha256Hex(appId).slice(0, 16)}.json`);
}

function defaultState(): PersistedBotMemoryState {
  return {
    version: 1,
    autoCompile: { enabled: false, intervalMinutes: BOT_MEMORY_DEFAULT_INTERVAL_MINUTES },
    processedInbox: [],
    processedTraces: [],
    lastCompiledAt: null,
    lastLint: { status: 'unknown', warnings: 0, errors: 0 },
  };
}

function readBoundedRegularFile(absPath: string, maxBytes: number): { buf: Buffer; stat: Stats } {
  let fd: number;
  try {
    fd = openSync(
      absPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new BotMemoryError(404, 'page_not_found');
    }
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new BotMemoryError(400, 'invalid_path');
    }
    throw new BotMemoryError(500, 'file_unreadable');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new BotMemoryError(400, 'invalid_path');
    }
    if (stat.size > maxBytes) {
      throw new BotMemoryError(413, 'file_too_large');
    }
    const buf = readBoundedFileSync(fd, maxBytes);
    if (!buf) {
      throw new BotMemoryError(413, 'file_too_large');
    }
    return { buf, stat };
  } finally {
    closeSync(fd);
  }
}

function readBotMemoryState(stateDir: string, appId: string): PersistedBotMemoryState {
  const path = stateFilePath(stateDir, appId);
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return defaultState();
    logger.warn(`[bot-memory] state file unreadable (${code ?? 'unknown'}); using defaults`);
    return defaultState();
  }
  let buf: Buffer | undefined;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return defaultState();
    buf = readBoundedFileSync(fd, MAX_STATE_BYTES);
  } catch {
    return defaultState();
  } finally {
    closeSync(fd);
  }
  if (!buf) return defaultState();

  try {
    const parsed: unknown = JSON.parse(buf.toString('utf8'));
    if (!isPlainObject(parsed)) return defaultState();
    const rawAuto = isPlainObject(parsed.autoCompile) ? parsed.autoCompile : undefined;
    const rawInterval = rawAuto?.intervalMinutes;
    const intervalMinutes =
      typeof rawInterval === 'number' && Number.isInteger(rawInterval)
        ? Math.min(BOT_MEMORY_MAX_INTERVAL_MINUTES, Math.max(BOT_MEMORY_MIN_INTERVAL_MINUTES, rawInterval))
        : BOT_MEMORY_DEFAULT_INTERVAL_MINUTES;
    const processedInbox = Array.isArray(parsed.processedInbox)
      ? parsed.processedInbox.filter((v): v is string => typeof v === 'string').slice(-MAX_STATE_HISTORY)
      : [];
    const processedTraces = Array.isArray(parsed.processedTraces)
      ? parsed.processedTraces.filter((v): v is string => typeof v === 'string').slice(-MAX_STATE_HISTORY)
      : [];
    const lastCompiledAt = typeof parsed.lastCompiledAt === 'string' ? parsed.lastCompiledAt : null;
    const rawLint = isPlainObject(parsed.lastLint) ? parsed.lastLint : undefined;
    const lintStatus = rawLint?.status === 'pass' || rawLint?.status === 'fail' ? rawLint.status : 'unknown';
    return {
      version: 1,
      autoCompile: { enabled: rawAuto?.enabled === true, intervalMinutes },
      processedInbox,
      processedTraces,
      lastCompiledAt,
      lastLint: {
        status: lintStatus,
        warnings: typeof rawLint?.warnings === 'number' && Number.isFinite(rawLint.warnings) && rawLint.warnings >= 0
          ? Math.floor(rawLint.warnings)
          : 0,
        errors: typeof rawLint?.errors === 'number' && Number.isFinite(rawLint.errors) && rawLint.errors >= 0
          ? Math.floor(rawLint.errors)
          : 0,
      },
    };
  } catch {
    logger.warn('[bot-memory] state file corrupted; using defaults');
    return defaultState();
  }
}

function writeBotMemoryState(stateDir: string, appId: string, state: PersistedBotMemoryState): void {
  ensureStateDir(stateDir);
  const path = stateFilePath(stateDir, appId);
  const trimmed: PersistedBotMemoryState = {
    version: 1,
    autoCompile: {
      enabled: state.autoCompile.enabled === true,
      intervalMinutes: Math.min(
        BOT_MEMORY_MAX_INTERVAL_MINUTES,
        Math.max(BOT_MEMORY_MIN_INTERVAL_MINUTES, Math.floor(state.autoCompile.intervalMinutes)),
      ),
    },
    processedInbox: state.processedInbox.slice(-MAX_STATE_HISTORY),
    processedTraces: state.processedTraces.slice(-MAX_STATE_HISTORY),
    lastCompiledAt: state.lastCompiledAt,
    lastLint: state.lastLint,
  };
  atomicWriteFileSync(path, JSON.stringify(trimmed, null, 2) + '\n', {
    mode: 0o600,
    followTargetSymlink: false,
  });
}

function stateLockStem(appId: string): string {
  return `bot-memory-state-${sha256Hex(appId).slice(0, 16)}`;
}

function inboxItemKey(relPath: string, raw: string): string {
  return `${relPath}@${sha256Hex(raw).slice(0, 16)}`;
}

async function updateBotMemoryStateLocked(
  stateDir: string,
  appId: string,
  lockWaitMs: number | undefined,
  mutator: (state: PersistedBotMemoryState) => PersistedBotMemoryState | void,
): Promise<PersistedBotMemoryState> {
  return withQueuedLock(stateDir, stateLockStem(appId), lockWaitMs, async () => {
    const current = readBotMemoryState(stateDir, appId);
    const next = mutator(current) ?? current;
    writeBotMemoryState(stateDir, appId, next);
    return next;
  });
}

function isCategory(value: unknown): value is BotMemoryCategory {
  return typeof value === 'string' && (WIKI_PAGE_TYPES as readonly string[]).includes(value);
}

function isInboxKind(value: unknown): value is WikiInboxKind {
  return typeof value === 'string' && (WIKI_INBOX_KINDS as readonly string[]).includes(value);
}

function isTemplateId(value: unknown): value is WikiTemplateId {
  return typeof value === 'string' && (WIKI_TEMPLATES as readonly string[]).includes(value);
}

/**
 * Shared syntax check for relative memory Markdown paths (used by both proxy and service).
 * Rejects empty paths, leading `/`, `..`, `.`, `.git`, `\`, `\0`, control chars,
 * empty segments, and paths not ending in `.md`.
 */
export function validateRelativeMemoryPathSyntax(rawPath: unknown): string | undefined {
  if (typeof rawPath !== 'string') return undefined;
  if (rawPath.length === 0 || rawPath.length > MAX_REL_PATH_LENGTH) return undefined;
  if (rawPath.startsWith('/') || rawPath.includes('\\') || CONTROL_CHAR_RE.test(rawPath)) {
    return undefined;
  }
  if (!rawPath.endsWith('.md')) return undefined;
  const segments = rawPath.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..' || isDotGitSegment(seg))) {
    return undefined;
  }
  return rawPath;
}

export function isValidMemoryEtag(raw: unknown): raw is string {
  return typeof raw === 'string' && ETAG_RE.test(raw);
}

function classifyMemoryPath(relPath: string): {
  kind: BotMemoryEntryKind;
  category?: BotMemoryCategory;
  editable: boolean;
  deletable: boolean;
} {
  if (PROTECTED_DELETE_PATHS_LOWER.has(relPath.toLowerCase())) {
    return { kind: 'meta', editable: false, deletable: false };
  }
  const slashIdx = relPath.indexOf('/');
  if (slashIdx > 0) {
    const topDir = relPath.slice(0, slashIdx);
    const pageType = WIKI_DIR_TO_PAGE_TYPE[topDir];
    if (pageType) {
      return { kind: 'page', category: pageType, editable: true, deletable: true };
    }
    if (topDir === 'inbox') {
      return { kind: 'inbox', editable: false, deletable: true };
    }
  }
  return { kind: 'meta', editable: false, deletable: false };
}

function resolveAndVerifyRelativePath(
  canonicalRoot: string,
  rawPath: unknown,
  opts?: { mustExist?: boolean; checkParentSymlinks?: boolean },
): { relPath: string; absPath: string; stat: Stats | undefined } {
  const relPath = validateRelativeMemoryPathSyntax(rawPath);
  if (!relPath) {
    throw new BotMemoryError(400, 'invalid_path');
  }
  const segments = relPath.split('/');
  let cursor = canonicalRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = join(cursor, segments[i]!);
    const st = tryLstat(cursor);
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new BotMemoryError(400, 'invalid_path');
    }
    const real = canonicalWikiRealpath(cursor);
    if (!isPathInsideRoot(real, canonicalRoot)) {
      throw new BotMemoryError(400, 'invalid_path');
    }
  }
  const absPath = join(canonicalRoot, ...segments);
  if (!isPathInsideRoot(absPath, canonicalRoot)) {
    throw new BotMemoryError(400, 'invalid_path');
  }
  const stat = tryLstat(absPath);
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new BotMemoryError(400, 'invalid_path');
    }
    const real = canonicalWikiRealpath(absPath);
    if (!isPathInsideRoot(real, canonicalRoot) || real !== absPath) {
      throw new BotMemoryError(400, 'invalid_path');
    }
  } else if (opts?.mustExist) {
    throw new BotMemoryError(404, 'page_not_found');
  } else if (opts?.checkParentSymlinks !== false) {
    const parentAbs = dirname(absPath);
    if (existsSync(parentAbs)) {
      const realParent = canonicalWikiRealpath(parentAbs);
      if (!isPathInsideRoot(realParent, canonicalRoot)) {
        throw new BotMemoryError(400, 'invalid_path');
      }
    }
  }
  return { relPath, absPath, stat };
}

/**
 * Collision-resistant slug with NFC normalization.
 * Pure ASCII stays clean; strings containing any non-ASCII character append an
 * 8-hex-char SHA-256 hash after the ASCII stem (or `fallbackPrefix` when empty).
 */
export function toMemorySlug(raw: string, fallbackPrefix = 'note-', maxLen = MAX_SLUG_LENGTH): string {
  const nfc = raw.normalize('NFC');
  const ascii = nfc
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  if (ascii.length === 0) {
    const hash = sha256Hex(nfc.trim()).slice(0, 8);
    return `${fallbackPrefix}${hash}`.slice(0, maxLen);
  }
  if (!/[^\x00-\x7f]/.test(nfc)) {
    return ascii;
  }
  const normalized = nfc.trim().replace(/\s+/g, ' ').toLowerCase();
  const hash = sha256Hex(normalized).slice(0, 8);
  const prefixBudget = maxLen - hash.length - 1;
  const stem = ascii.slice(0, Math.max(0, prefixBudget)).replace(/-+$/g, '');
  return stem ? `${stem}-${hash}` : `${fallbackPrefix}${hash}`.slice(0, maxLen);
}

function getRegisteredBotOrThrow(appId: string): BotConfig {
  let state: ReturnType<typeof getBot>;
  try {
    state = getBot(appId);
  } catch {
    throw new BotMemoryError(404, 'bot_not_found');
  }
  if (state.config.apiOnly) {
    throw new BotMemoryError(404, 'feature_unavailable');
  }
  return state.config;
}

function assertBotCurrent(appId: string, initialBot: BotConfig, resolved: ResolvedOptions): void {
  try {
    if (resolved.current && !resolved.current()) {
      throw new BotMemoryError(409, 'configuration_changed');
    }
    if (getBot(appId).config !== initialBot) {
      throw new BotMemoryError(409, 'configuration_changed');
    }
  } catch (err) {
    if (err instanceof BotMemoryError) throw err;
    throw new BotMemoryError(409, 'configuration_changed');
  }
}

function computeHasSavedTracePolicy(oncall: BotDefaultOncall | undefined): boolean {
  if (!oncall) return false;
  return (
    oncall.traceScopeInvalid === true
    || oncall.traceScope !== undefined
    || oncall.traceGroupNameRegexEnabled !== undefined
    || (typeof oncall.traceGroupNameRegex === 'string' && oncall.traceGroupNameRegex.length > 0)
    || oncall.traceIncludePrivate !== undefined
    || oncall.traceRetentionDays !== undefined
  );
}

function isTraceSupported(bot: BotConfig): boolean {
  return normalizeBrand(bot.brand) === 'feishu' && bot.apiOnly !== true;
}

function resolveTraceState(bot: BotConfig, homeDir: string): {
  traceSupported: boolean;
  traceEnabled: boolean;
  hasSavedTracePolicy: boolean;
  traceIncludePrivate: boolean;
  traceDir: string | null;
  resolvedTraceDir: string | null;
} {
  const supported = isTraceSupported(bot);
  const hasSavedTracePolicy = computeHasSavedTracePolicy(bot.defaultOncall);
  const traceIncludePrivate = bot.defaultOncall?.traceIncludePrivate === true;
  const rawTraceDir = bot.defaultOncall?.traceDir?.trim() || '';
  if (!supported || !rawTraceDir) {
    return {
      traceSupported: supported,
      traceEnabled: false,
      hasSavedTracePolicy,
      traceIncludePrivate,
      traceDir: rawTraceDir || null,
      resolvedTraceDir: null,
    };
  }
  const expanded = expandHome(rawTraceDir, homeDir);
  if (hasDotGitSegment(rawTraceDir) || hasDotGitSegment(expanded)) {
    return {
      traceSupported: supported,
      traceEnabled: false,
      hasSavedTracePolicy,
      traceIncludePrivate,
      traceDir: rawTraceDir,
      resolvedTraceDir: null,
    };
  }
  const check = validateOncallTraceDir(expanded);
  return {
    traceSupported: supported,
    traceEnabled: check.ok,
    hasSavedTracePolicy,
    traceIncludePrivate,
    traceDir: check.ok ? check.resolvedPath : rawTraceDir,
    resolvedTraceDir: check.ok ? check.resolvedPath : null,
  };
}

function resolveDenyRoots(
  bot: BotConfig,
  resolved: ResolvedOptions,
  globalStatus: GlobalCompiledWikiStatus,
): string[] | undefined {
  return resolveDashboardCompiledWikiHostDenyRoots({
    homeDir: resolved.homeDir,
    dataDir: resolved.dataDir,
    loadedBotsConfigPath: resolved.loadedBotsConfigPath,
    sandboxDenyPaths: bot.sandboxPaths?.deny,
    readDenyExtraPaths: bot.readDenyExtraPaths,
    protectedMcpCapabilities: globalStatus.protectedMcpCapabilities,
    extraDenyRoots: resolved.extraDenyRoots,
  });
}

function validateWikiRootCandidate(
  rawRoot: string,
  resolved: ResolvedOptions,
  denyRoots: readonly string[],
): { ok: true; expandedRoot: string; canonicalRoot: string } | { ok: false; code: string } {
  if (hasDotGitSegment(rawRoot)) {
    return { ok: false, code: 'wiki_root_denied' };
  }
  const check = validateCompiledWikiHostRoot(rawRoot, {
    homeDir: resolved.homeDir,
    extraDenyRoots: denyRoots,
  });
  if (!check.ok) {
    return { ok: false, code: check.reason };
  }
  if (hasDotGitSegment(check.expandedRoot) || hasDotGitSegment(check.canonicalRoot)) {
    return { ok: false, code: 'wiki_root_denied' };
  }
  return { ok: true, expandedRoot: check.expandedRoot, canonicalRoot: check.canonicalRoot };
}

type InspectedWikiRoot =
  | {
      valid: true;
      source: Exclude<BotMemorySource, 'none'>;
      config: CompiledWikiConfig;
      expandedRoot: string;
      canonicalRoot: string;
    }
  | {
      valid: false;
      source: BotMemorySource;
      config?: CompiledWikiConfig;
      root: string | null;
      issueCode?: string;
    };

function inspectEffectiveWiki(
  bot: BotConfig,
  resolved: ResolvedOptions,
  globalStatus: GlobalCompiledWikiStatus,
): InspectedWikiRoot {
  let source: BotMemorySource = 'none';
  let effectiveConfig: CompiledWikiConfig | undefined;
  if (bot.compiledWiki) {
    source = 'bot';
    effectiveConfig = bot.compiledWiki;
  } else if (globalStatus.status === 'ok' && globalStatus.compiledWiki) {
    source = 'global';
    effectiveConfig = globalStatus.compiledWiki;
  }
  if (source === 'none' || !effectiveConfig) {
    return { valid: false, source: 'none', root: null };
  }
  // Fail closed when global config cannot be read so protectedMcpCapabilities deny roots are never silently dropped.
  if (globalStatus.status === 'unreadable') {
    return {
      valid: false,
      source,
      config: effectiveConfig,
      root: effectiveConfig.root,
      issueCode: 'global_config_unreadable',
    };
  }

  const denyRoots = resolveDenyRoots(bot, resolved, globalStatus);
  if (!denyRoots) {
    return {
      valid: false,
      source,
      config: effectiveConfig,
      root: effectiveConfig.root,
      issueCode: 'deny_roots_unavailable',
    };
  }
  const rootCheck = validateWikiRootCandidate(effectiveConfig.root, resolved, denyRoots);
  if (!rootCheck.ok) {
    return {
      valid: false,
      source,
      config: effectiveConfig,
      root: effectiveConfig.root,
      issueCode: rootCheck.code,
    };
  }

  let st: Stats | undefined;
  try {
    st = lstatSync(rootCheck.expandedRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      valid: false,
      source,
      config: effectiveConfig,
      root: effectiveConfig.root,
      issueCode: code === 'ENOENT' ? 'wiki_root_missing' : code === 'ENOTDIR' ? 'wiki_root_not_directory' : 'wiki_root_invalid',
    };
  }
  if (st.isSymbolicLink()) {
    return {
      valid: false,
      source,
      config: effectiveConfig,
      root: effectiveConfig.root,
      issueCode: 'wiki_root_denied',
    };
  }
  if (!st.isDirectory()) {
    return {
      valid: false,
      source,
      config: effectiveConfig,
      root: effectiveConfig.root,
      issueCode: 'wiki_root_not_directory',
    };
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = canonicalWikiRealpath(rootCheck.expandedRoot);
  } catch {
    return {
      valid: false,
      source,
      config: effectiveConfig,
      root: effectiveConfig.root,
      issueCode: 'wiki_root_invalid',
    };
  }
  const postCheck = validateWikiRootCandidate(canonicalRoot, resolved, denyRoots);
  if (!postCheck.ok) {
    return {
      valid: false,
      source,
      config: effectiveConfig,
      root: effectiveConfig.root,
      issueCode: postCheck.code,
    };
  }

  const indexStat = tryLstat(join(canonicalRoot, 'index.md'));
  if (!indexStat) {
    return {
      valid: false,
      source,
      config: effectiveConfig,
      root: canonicalRoot,
      issueCode: 'wiki_index_missing',
    };
  }
  if (indexStat.isSymbolicLink() || !indexStat.isFile()) {
    return {
      valid: false,
      source,
      config: effectiveConfig,
      root: canonicalRoot,
      issueCode: 'wiki_index_invalid',
    };
  }

  return {
    valid: true,
    source,
    config: effectiveConfig,
    expandedRoot: rootCheck.expandedRoot,
    canonicalRoot,
  };
}

function collectOtherBotsReservedPaths(
  appId: string,
  homeDir: string,
  loadedBotsConfigPath: string | undefined,
): string[] {
  const configPath = loadedBotsConfigPath ?? getLoadedConfigPath() ?? resolveBotsConfigFile();
  let bots: BotConfig[];
  try {
    bots = loadBotConfigs();
  } catch {
    if (existsSync(configPath)) {
      throw new BotMemoryError(409, 'config_unreadable');
    }
    bots = [];
  }
  const reserved: string[] = [];
  for (const other of bots) {
    if (other.larkAppId === appId) continue;
    if (other.compiledWiki?.root) {
      reserved.push(canonicalizeMaybeMissing(expandHome(other.compiledWiki.root, homeDir)));
    }
    if (other.defaultOncall?.traceDir?.trim()) {
      reserved.push(canonicalizeMaybeMissing(expandHome(other.defaultOncall.traceDir.trim(), homeDir)));
    }
  }
  return reserved;
}

function isDirEmpty(absDir: string): boolean {
  return readdirSync(absDir).length === 0;
}

function allocateDefaultDir(
  prefix: string,
  slug: string,
  resolved: ResolvedOptions,
  denyRoots: readonly string[],
  reservedCanonical: readonly string[],
  kind: 'wiki' | 'trace',
): { expanded: string; canonical: string } {
  for (let i = 1; i <= MAX_COLLISION_ATTEMPTS; i += 1) {
    const suffix = i === 1 ? '' : `-${i}`;
    const candidate = join(resolved.homeDir, `${prefix}${slug}${suffix}`);
    const wikiCheck = validateWikiRootCandidate(candidate, resolved, denyRoots);
    if (!wikiCheck.ok) continue;
    if (reservedCanonical.some((r) => pathsOverlap(r, wikiCheck.canonicalRoot))) continue;
    if (kind === 'trace') {
      const traceCheck = validateOncallTraceDir(wikiCheck.expandedRoot);
      if (!traceCheck.ok && traceCheck.error !== 'traceDir_not_found') continue;
    }
    const st = tryLstat(wikiCheck.expandedRoot);
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      try {
        if (!isDirEmpty(wikiCheck.expandedRoot)) continue;
      } catch {
        continue;
      }
    }
    return { expanded: wikiCheck.expandedRoot, canonical: wikiCheck.canonicalRoot };
  }
  throw new BotMemoryError(409, kind === 'wiki' ? 'wiki_dir_not_empty' : 'trace_dir_unavailable');
}

function buildGitEnv(homeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (GIT_ALLOWED_ENV_KEYS.has(k) || k.startsWith('LC_')) {
      env[k] = v;
    }
  }
  env.HOME = homeDir;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function execGitText(
  canonicalRoot: string,
  homeDir: string,
  args: readonly string[],
): Promise<{ ok: true; stdout: string } | { ok: false; stderr: string; code: number | string | null }> {
  const fullArgs = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'user.name=Botmux Memory',
    '-c',
    'user.email=botmux-memory@localhost',
    '-C',
    canonicalRoot,
    ...args,
  ];
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      fullArgs,
      {
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        env: buildGitEnv(homeDir),
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException & { code?: number | string }).code ?? null;
          resolvePromise({ ok: false, stderr: String(stderr ?? err.message), code });
          return;
        }
        resolvePromise({ ok: true, stdout: String(stdout ?? '') });
      },
    );
  });
}

function execGitBuffer(
  canonicalRoot: string,
  homeDir: string,
  args: readonly string[],
): Promise<{ ok: true; stdout: Buffer } | { ok: false; stderr: string }> {
  const fullArgs = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-C',
    canonicalRoot,
    ...args,
  ];
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      fullArgs,
      {
        encoding: 'buffer',
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        env: buildGitEnv(homeDir),
      },
      (err, stdout, stderr) => {
        if (err) {
          resolvePromise({ ok: false, stderr: String(stderr ?? err.message) });
          return;
        }
        resolvePromise({ ok: true, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) });
      },
    );
  });
}

async function hasOwnGitRepo(canonicalRoot: string, homeDir: string): Promise<boolean> {
  const gitEntry = tryLstat(join(canonicalRoot, '.git'));
  if (!gitEntry || gitEntry.isSymbolicLink() || !gitEntry.isDirectory()) return false;
  const top = await execGitText(canonicalRoot, homeDir, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return false;
  const resolvedTop = canonicalizeMaybeMissing(top.stdout.trim());
  return sameCanonicalWikiPath(resolvedTop, canonicalRoot);
}

async function hasGitHead(canonicalRoot: string, homeDir: string): Promise<boolean> {
  const res = await execGitText(canonicalRoot, homeDir, ['rev-parse', '--verify', 'HEAD']);
  return res.ok && res.stdout.trim().length > 0;
}

function listAllRelativeFiles(canonicalRoot: string): string[] {
  const out: string[] = [];
  const visit = (dirAbs: string): void => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
    for (const entry of entries) {
      if (isDotGitSegment(entry.name)) continue;
      if (entry.isSymbolicLink()) {
        out.push(`__symlink__:${toPosix(relative(canonicalRoot, join(dirAbs, entry.name)))}`);
        continue;
      }
      const abs = join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        visit(abs);
      } else if (entry.isFile()) {
        out.push(toPosix(relative(canonicalRoot, abs)));
      } else {
        out.push(`__other__:${toPosix(relative(canonicalRoot, abs))}`);
      }
    }
  };
  visit(canonicalRoot);
  return out;
}

function isStarterOnlyWiki(canonicalRoot: string): string[] | null {
  const files = listAllRelativeFiles(canonicalRoot);
  if (files.length === 0) return null;
  if (files.some((f) => f.startsWith('__symlink__:') || f.startsWith('__other__:'))) return null;
  for (const templateSet of STARTER_TEMPLATE_FILE_SETS) {
    if (files.length === templateSet.size && files.every((f) => templateSet.has(f))) {
      return files;
    }
  }
  return null;
}

async function gitInitAndCommitInitial(
  canonicalRoot: string,
  homeDir: string,
  createdFiles: readonly string[],
): Promise<string | null> {
  const gitEntry = tryLstat(join(canonicalRoot, '.git'));
  if (gitEntry) {
    if (gitEntry.isSymbolicLink() || !gitEntry.isDirectory()) {
      throw new BotMemoryError(409, 'wiki_dir_not_empty');
    }
    if (!(await hasOwnGitRepo(canonicalRoot, homeDir))) {
      throw new BotMemoryError(409, 'wiki_dir_not_empty');
    }
    if (await hasGitHead(canonicalRoot, homeDir)) {
      return null;
    }
  } else {
    const init = await execGitText(canonicalRoot, homeDir, ['init', '-b', 'main']);
    if (!init.ok) {
      const fallback = await execGitText(canonicalRoot, homeDir, ['init']);
      if (!fallback.ok) {
        logger.warn(`[bot-memory] git init failed: ${fallback.stderr.trim()}`);
        return null;
      }
    }
  }

  const stage = await execGitText(canonicalRoot, homeDir, ['ls-files', '--stage', '-z']);
  if (!stage.ok) return null;
  if (stage.stdout.length > 0) {
    throw new BotMemoryError(409, 'git_index_not_empty');
  }

  const safeFiles = createdFiles.filter((f) => f.length > 0 && !hasDotGitSegment(f));
  if (safeFiles.length === 0) return null;

  const add = await execGitText(canonicalRoot, homeDir, ['add', '--', ...safeFiles]);
  if (!add.ok) return null;

  const commit = await execGitText(canonicalRoot, homeDir, [
    'commit',
    '--no-gpg-sign',
    '--only',
    '-m',
    'init: bot memory',
    '--',
    ...safeFiles,
  ]);
  if (!commit.ok) return null;

  const head = await execGitText(canonicalRoot, homeDir, ['rev-parse', 'HEAD']);
  return head.ok ? head.stdout.trim() : null;
}

type GitCommitResult = { ok: true; sha: string | null } | { ok: false; error: string };

async function gitResetExactPathsQuiet(
  canonicalRoot: string,
  homeDir: string,
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return;
  await execGitText(canonicalRoot, homeDir, ['reset', '--quiet', '--', ...paths]);
}

async function gitCommitExactPaths(
  canonicalRoot: string,
  homeDir: string,
  paths: readonly string[],
  message: string,
): Promise<GitCommitResult> {
  if (!(await hasOwnGitRepo(canonicalRoot, homeDir))) return { ok: true, sha: null };
  const unique = [...new Set(paths)].filter((p) => p.length > 0 && !hasDotGitSegment(p) && !p.startsWith('/'));
  if (unique.length === 0) return { ok: true, sha: null };

  const existing: string[] = [];
  const missing: string[] = [];
  for (const rel of unique) {
    const st = tryLstat(join(canonicalRoot, ...rel.split('/')));
    if (st && st.isFile() && !st.isSymbolicLink()) existing.push(rel);
    else missing.push(rel);
  }

  let trackedMissing: string[] = [];
  if (missing.length > 0) {
    const ls = await execGitText(canonicalRoot, homeDir, ['ls-files', '-z', '--', ...missing]);
    if (!ls.ok) {
      logger.warn(`[bot-memory] git ls-files failed: ${ls.stderr.trim()}`);
      return { ok: false, error: 'git_commit_failed' };
    }
    trackedMissing = ls.stdout.split('\0').filter((s) => s.length > 0);
  }

  const commitTargets = [...existing, ...trackedMissing];
  if (commitTargets.length === 0) return { ok: true, sha: null };

  if (existing.length > 0) {
    const add = await execGitText(canonicalRoot, homeDir, ['add', '--', ...existing]);
    if (!add.ok) {
      logger.warn(`[bot-memory] git add failed: ${add.stderr.trim()}`);
      await gitResetExactPathsQuiet(canonicalRoot, homeDir, existing);
      return { ok: false, error: 'git_commit_failed' };
    }
  }
  if (trackedMissing.length > 0) {
    const rm = await execGitText(canonicalRoot, homeDir, ['rm', '--cached', '--ignore-unmatch', '--', ...trackedMissing]);
    if (!rm.ok) {
      logger.warn(`[bot-memory] git rm --cached failed: ${rm.stderr.trim()}`);
      await gitResetExactPathsQuiet(canonicalRoot, homeDir, commitTargets);
      return { ok: false, error: 'git_commit_failed' };
    }
  }

  const status = await execGitText(canonicalRoot, homeDir, ['status', '--porcelain', '-z', '--', ...commitTargets]);
  if (!status.ok) {
    logger.warn(`[bot-memory] git status failed: ${status.stderr.trim()}`);
    await gitResetExactPathsQuiet(canonicalRoot, homeDir, commitTargets);
    return { ok: false, error: 'git_commit_failed' };
  }
  if (status.stdout.length === 0) return { ok: true, sha: null };

  const cleanMsg = sanitizeWikiSingleLine(message) || 'update: bot memory';
  const commit = await execGitText(canonicalRoot, homeDir, [
    'commit',
    '--no-gpg-sign',
    '--only',
    '-m',
    cleanMsg,
    '--',
    ...commitTargets,
  ]);
  if (!commit.ok) {
    logger.warn(`[bot-memory] git commit failed: ${commit.stderr.trim()}`);
    await gitResetExactPathsQuiet(canonicalRoot, homeDir, commitTargets);
    return { ok: false, error: 'git_commit_failed' };
  }

  const head = await execGitText(canonicalRoot, homeDir, ['rev-parse', 'HEAD']);
  if (!head.ok) {
    logger.warn(`[bot-memory] git rev-parse HEAD failed: ${head.stderr.trim()}`);
    return { ok: true, sha: null };
  }
  return { ok: true, sha: head.stdout.trim() };
}

class WikiBackupTracker {
  private readonly files = new Map<string, { existed: true; content: Buffer; mode: number } | { existed: false }>();
  private readonly createdDirs: string[] = [];

  constructor(private readonly canonicalRoot: string) {}

  snapshot(relPath: string): void {
    if (this.files.has(relPath)) return;
    const abs = join(this.canonicalRoot, ...relPath.split('/'));
    const st = tryLstat(abs);
    if (!st) {
      this.files.set(relPath, { existed: false });
      return;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new BotMemoryError(400, 'invalid_path');
    }
    const { buf } = readBoundedRegularFile(abs, BOT_MEMORY_MAX_FILE_BYTES * 2);
    this.files.set(relPath, { existed: true, content: buf, mode: st.mode & 0o777 });
  }

  ensureDir(relDir: string): string {
    const segments = relDir.split('/').filter((s) => s.length > 0 && s !== '.');
    let cursor = this.canonicalRoot;
    let relCursor = '';
    for (const seg of segments) {
      if (seg === '..' || isDotGitSegment(seg)) throw new BotMemoryError(400, 'invalid_path');
      cursor = join(cursor, seg);
      relCursor = relCursor ? `${relCursor}/${seg}` : seg;
      const st = tryLstat(cursor);
      if (st) {
        if (st.isSymbolicLink() || !st.isDirectory()) throw new BotMemoryError(400, 'invalid_path');
      } else {
        mkdirSync(cursor, { mode: 0o755 });
        this.createdDirs.push(relCursor);
      }
      const real = canonicalWikiRealpath(cursor);
      if (!isPathInsideRoot(real, this.canonicalRoot)) throw new BotMemoryError(400, 'invalid_path');
    }
    return cursor;
  }

  restore(): void {
    for (const [relPath, state] of this.files.entries()) {
      const abs = join(this.canonicalRoot, ...relPath.split('/'));
      try {
        if (state.existed) {
          const parent = dirname(abs);
          if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
          const cur = tryLstat(abs);
          if (cur?.isSymbolicLink()) continue;
          atomicWriteFileSync(abs, state.content, { mode: state.mode, followTargetSymlink: false });
          try { chmodSync(abs, state.mode); } catch { /* best effort */ }
        } else {
          const cur = tryLstat(abs);
          if (cur && cur.isFile() && !cur.isSymbolicLink()) {
            unlinkSync(abs);
          }
        }
      } catch (err) {
        logger.warn(`[bot-memory] rollback restore failed for ${relPath}: ${String(err)}`);
      }
    }
    for (let i = this.createdDirs.length - 1; i >= 0; i -= 1) {
      const abs = join(this.canonicalRoot, ...this.createdDirs[i]!.split('/'));
      try {
        const cur = tryLstat(abs);
        if (cur && cur.isDirectory() && !cur.isSymbolicLink() && isDirEmpty(abs)) {
          rmdirSync(abs);
        }
      } catch {
        // Best-effort cleanup of empty created dirs.
      }
    }
  }
}

function writeWikiFileSafe(canonicalRoot: string, relPath: string, content: string | Buffer): void {
  const { absPath } = resolveAndVerifyRelativePath(canonicalRoot, relPath, { mustExist: false });
  atomicWriteFileSync(absPath, content, { mode: 0o644, followTargetSymlink: false });
}

function deleteWikiFileSafe(canonicalRoot: string, relPath: string): void {
  const { absPath } = resolveAndVerifyRelativePath(canonicalRoot, relPath, { mustExist: true });
  unlinkSync(absPath);
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return '…';
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

function extractFirstHeading(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const m = /^#\s+(.+)$/.exec(line.trim());
    if (m?.[1]) return sanitizeWikiSingleLine(m[1]);
  }
  return '';
}

function deriveSummary(body: string, fallbackTitle: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    if (/^```/.test(trimmed)) continue;
    const stripped = trimmed.replace(/^(?:[-*+]|\d+\.)\s+/, '').replace(/^>\s+/, '');
    const clean = sanitizeWikiSingleLine(stripped);
    if (clean) return truncateChars(clean, MAX_SUMMARY_CHARS);
  }
  return truncateChars(sanitizeWikiSingleLine(fallbackTitle), MAX_SUMMARY_CHARS);
}

function escapeMarkdownBracketText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/`/g, '\\`');
}

function encodeMarkdownLinkTarget(relPath: string): string {
  return relPath
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/\(/g, '%28').replace(/\)/g, '%29'))
    .join('/');
}

function renderFormalPageMarkdown(opts: {
  title: string;
  type: BotMemoryCategory;
  updated: string;
  summary: string;
  sources?: readonly string[];
  body: string;
}): string {
  const title = sanitizeWikiSingleLine(opts.title);
  const summary = truncateChars(sanitizeWikiSingleLine(opts.summary) || title, MAX_SUMMARY_CHARS);
  const lines = [
    '---',
    `title: ${JSON.stringify(title)}`,
    `type: ${opts.type}`,
    `updated: ${opts.updated}`,
    `summary: ${JSON.stringify(summary)}`,
  ];
  const cleanSources = (opts.sources ?? [])
    .map((s) => sanitizeWikiSingleLine(s))
    .filter((s) => s.length > 0);
  if (cleanSources.length > 0) {
    lines.push('sources:');
    for (const src of [...new Set(cleanSources)]) {
      lines.push(`  - ${JSON.stringify(src)}`);
    }
  }
  lines.push('---', '');
  const cleanBody = opts.body
    .replace(/\r\n?/g, '\n')
    .replace(BODY_CONTROL_RE, '')
    .replace(/^\n+/, '')
    .replace(/\s+$/, '');
  if (cleanBody) {
    lines.push(cleanBody, '');
  }
  return lines.join('\n');
}

interface FormalPageMeta {
  relPath: string;
  type: BotMemoryCategory;
  title: string;
  summary: string;
}

function collectMarkdownFilesUnder(
  canonicalRoot: string,
  subDir: string,
  opts?: { excludeInboxArchive?: boolean; excludeInboxReadme?: boolean },
): Array<{ relPath: string; absPath: string }> {
  const startAbs = join(canonicalRoot, subDir);
  const st = tryLstat(startAbs);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  const realStart = canonicalWikiRealpath(startAbs);
  if (!isPathInsideRoot(realStart, canonicalRoot)) return [];

  const results: Array<{ relPath: string; absPath: string }> = [];
  const visited = new Set<string>([canonicalRoot, realStart]);

  const visit = (dirAbs: string): void => {
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (isDotGitSegment(entry.name) || entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
      const abs = join(dirAbs, entry.name);
      const rel = toPosix(relative(canonicalRoot, abs));
      if (entry.isDirectory()) {
        if (opts?.excludeInboxArchive && (rel === 'inbox/archive' || rel.startsWith('inbox/archive/'))) {
          continue;
        }
        try {
          const realChild = canonicalWikiRealpath(abs);
          if (isPathInsideRoot(realChild, canonicalRoot) && !visited.has(realChild)) {
            visited.add(realChild);
            visit(abs);
          }
        } catch {
          continue;
        }
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        if (opts?.excludeInboxReadme && rel.toLowerCase() === 'inbox/readme.md') continue;
        results.push({ relPath: rel, absPath: abs });
      }
    }
  };

  visit(startAbs);
  results.sort((a, b) => compareAscii(a.relPath, b.relPath));
  return results;
}

function scanFormalPages(canonicalRoot: string): FormalPageMeta[] {
  const pages: FormalPageMeta[] = [];
  for (const dirName of Object.values(WIKI_PAGE_DIRS)) {
    const expectedType = WIKI_DIR_TO_PAGE_TYPE[dirName]!;
    for (const file of collectMarkdownFilesUnder(canonicalRoot, dirName)) {
      let raw: string;
      try {
        raw = readBoundedRegularFile(file.absPath, BOT_MEMORY_MAX_FILE_BYTES).buf.toString('utf8');
      } catch {
        continue;
      }
      const parsed = parseWikiFrontmatter(raw);
      const fm = parsed.ok ? parsed.data : undefined;
      const stem = basename(file.relPath, '.md');
      const pageType: BotMemoryCategory = isCategory(fm?.type) ? fm.type : expectedType;
      const title = sanitizeWikiSingleLine(fm?.title) || extractFirstHeading(parsed.body) || stem;
      const summary = truncateChars(
        sanitizeWikiSingleLine(fm?.summary) || deriveSummary(parsed.body, title),
        MAX_SUMMARY_CHARS,
      );
      pages.push({ relPath: file.relPath, type: pageType, title, summary });
    }
  }
  pages.sort((a, b) => compareAscii(a.relPath, b.relPath));
  return pages;
}

function readExistingIndexHeading(canonicalRoot: string): string {
  try {
    const raw = readBoundedRegularFile(join(canonicalRoot, 'index.md'), BOT_MEMORY_MAX_FILE_BYTES).buf.toString('utf8');
    const first = raw.split(/\r?\n/)[0]?.trim() ?? '';
    if (first.startsWith('# ') && !first.includes('](') && !first.includes('[') && !first.includes('`')) {
      return first;
    }
  } catch {
    // Missing or unreadable index.md; use default heading.
  }
  return '# Compiled Wiki Index';
}

function rebuildIndexMarkdown(
  canonicalRoot: string,
  limits: { maxLines?: number; maxBytes?: number },
): { content: string; truncated: boolean; lineCount: number } {
  const maxLines = Math.min(
    WIKI_L1_HARD_MAX_LINES,
    Math.max(1, limits.maxLines ?? WIKI_L1_DEFAULT_MAX_LINES),
  );
  const maxBytes = Math.min(
    WIKI_L1_HARD_MAX_BYTES,
    Math.max(256, limits.maxBytes ?? WIKI_L1_DEFAULT_MAX_BYTES),
  );

  // Reuse core L1 index renderer for deterministic formal-page ranking.
  const l1Lines = renderWikiL1Index(canonicalRoot, { maxLines, maxBytes });
  const l1Rank = new Map<string, number>();
  for (let i = 0; i < l1Lines.length; i += 1) {
    const m = /^\[(?!inbox\])([a-z]+)\]\s+(.+?)\s+—\s+/.exec(l1Lines[i]!);
    if (m?.[2]) l1Rank.set(m[2], i);
  }

  const pages = scanFormalPages(canonicalRoot).sort((a, b) => {
    const ra = l1Rank.get(a.relPath);
    const rb = l1Rank.get(b.relPath);
    if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return compareAscii(a.relPath, b.relPath);
  });

  const heading = readExistingIndexHeading(canonicalRoot);
  if (pages.length === 0) {
    const emptyContent = `${heading}\n\nNo formal pages yet.\n`;
    return { content: emptyContent, truncated: false, lineCount: countWikiLines(emptyContent) };
  }

  const formatEntry = (page: FormalPageMeta): string => {
    const label = escapeMarkdownBracketText(page.title);
    const target = encodeMarkdownLinkTarget(page.relPath);
    const summary = escapeMarkdownBracketText(page.summary);
    return `- [${label}](${target}) — ${summary}`;
  };

  // Standard grouped layout (matches starter templates).
  const groupedLines: string[] = [
    heading,
    '',
    'Read-only L1 map of curated formal pages. Open linked L2 pages on demand; see `SCHEMA.md` for conventions and `inbox/` for uncurated notes.',
    '',
  ];
  const byType = new Map<BotMemoryCategory, FormalPageMeta[]>();
  for (const page of pages) {
    const list = byType.get(page.type) ?? [];
    list.push(page);
    byType.set(page.type, list);
  }
  for (const type of CATEGORY_ORDER) {
    const list = byType.get(type);
    if (!list || list.length === 0) continue;
    groupedLines.push(`## ${SECTION_TITLES[type]}`, '');
    for (const page of list) groupedLines.push(formatEntry(page));
    groupedLines.push('');
  }
  const groupedContent = `${groupedLines.join('\n').replace(/\n+$/, '')}\n`;
  if (countWikiLines(groupedContent) <= maxLines && Buffer.byteLength(groupedContent, 'utf8') <= maxBytes) {
    return { content: groupedContent, truncated: false, lineCount: countWikiLines(groupedContent) };
  }

  // Compact layout when the grouped layout exceeds line/byte budget.
  const compactLines = [heading, ...pages.map(formatEntry)];
  const compactContent = `${compactLines.join('\n')}\n`;
  if (countWikiLines(compactContent) <= maxLines && Buffer.byteLength(compactContent, 'utf8') <= maxBytes) {
    return { content: compactContent, truncated: false, lineCount: countWikiLines(compactContent) };
  }

  // Ultra-compact: omit heading if that makes room for the exact page count.
  const bareLines = pages.map(formatEntry);
  const bareContent = `${bareLines.join('\n')}\n`;
  if (countWikiLines(bareContent) <= maxLines && Buffer.byteLength(bareContent, 'utf8') <= maxBytes) {
    return { content: bareContent, truncated: false, lineCount: countWikiLines(bareContent) };
  }

  // Link-only fallback: drop summaries before dropping any formal-page link to preserve Gate 2 bijection.
  const formatLinkOnly = (page: FormalPageMeta): string => {
    const label = escapeMarkdownBracketText(page.title);
    const target = encodeMarkdownLinkTarget(page.relPath);
    return `- [${label}](${target})`;
  };
  const linkOnlyLines = pages.map(formatLinkOnly);
  const linkOnlyContent = `${linkOnlyLines.join('\n')}\n`;
  if (countWikiLines(linkOnlyContent) <= maxLines && Buffer.byteLength(linkOnlyContent, 'utf8') <= maxBytes) {
    return { content: linkOnlyContent, truncated: false, lineCount: countWikiLines(linkOnlyContent) };
  }

  // Tail truncation preserving whole Markdown links and valid UTF-8.
  const kept: string[] = [];
  let usedBytes = 0;
  for (const line of linkOnlyLines) {
    if (kept.length >= maxLines) break;
    const needed = Buffer.byteLength(line, 'utf8') + 1;
    if (usedBytes + needed > maxBytes) {
      if (kept.length === 0) {
        const clipped = truncateUtf8Bytes(line, Math.max(1, maxBytes - 1)).text;
        if (clipped) kept.push(clipped);
      }
      break;
    }
    kept.push(line);
    usedBytes += needed;
  }
  const truncatedContent = `${kept.join('\n')}\n`;
  return { content: truncatedContent, truncated: true, lineCount: countWikiLines(truncatedContent) };
}

const EXTERNAL_OR_ANCHOR_LINK_RE = /^(?:https?|mailto|tel|data):|^#/i;
const INLINE_MD_LINK_RE = /(!?)\[([^\]\n]*)\]\(([^)\n]+)\)/g;

function sanitizeCompiledText(raw: string): string {
  let out = raw.replace(/\r\n?/g, '\n').replace(BODY_CONTROL_RE, '');
  for (const pattern of BASIC_SECRET_PATTERNS) {
    if (pattern.source.includes('postgres')) {
      out = out.replace(pattern, '$1<redacted>$2');
    } else if (pattern.source.includes('X-Amz-Signature')) {
      out = out.replace(pattern, '$1<redacted>');
    } else if (pattern.source.includes("(['\"`])")) {
      out = out.replace(pattern, '$1<redacted>$3');
    } else if (pattern.source.includes('set-cookie') || pattern.source.includes('your[_-]')) {
      out = out.replace(pattern, '$1<redacted>');
    } else {
      out = out.replace(pattern, '<redacted>');
    }
  }
  out = out.replace(PRIVATE_IM_ID_RE, '[redacted-$1]');
  return out;
}

/**
 * Escapes non-external Markdown inline links in auto-extracted trace prose so
 * casual chat snippets like `[cfg](foo.md)` do not trip Gate 3 broken-link lint.
 */
function escapeNonExternalMarkdownLinks(text: string): string {
  return text.replace(INLINE_MD_LINK_RE, (full, _bang: string, label: string, dest: string) => {
    const trimmed = dest.trim().replace(/^<|>$/g, '');
    if (EXTERNAL_OR_ANCHOR_LINK_RE.test(trimmed)) return full;
    const cleanLabel = label.trim() || 'link';
    return `${cleanLabel} (${trimmed})`;
  });
}

/**
 * When moving `inbox/<file>.md` one directory deeper into `inbox/archive/`,
 * adjust only valid relative links that already resolved inside `canonicalRoot`
 * (prepending `../`). Pre-existing broken links stay untouched so Gate 3 rejects them.
 */
function rewriteArchivedInboxRelativeLinks(canonicalRoot: string, srcRelPath: string, raw: string): string {
  const srcDirAbs = dirname(join(canonicalRoot, ...srcRelPath.split('/')));
  const archiveDirAbs = join(canonicalRoot, 'inbox', 'archive');
  return raw.replace(INLINE_MD_LINK_RE, (full, bang: string, label: string, dest: string) => {
    const trimmed = dest.trim();
    if (!trimmed || EXTERNAL_OR_ANCHOR_LINK_RE.test(trimmed) || trimmed.startsWith('/') || trimmed.includes('\\')) {
      return full;
    }
    const suffixIdx = trimmed.search(/[?#]/);
    const bare = suffixIdx >= 0 ? trimmed.slice(0, suffixIdx) : trimmed;
    const suffix = suffixIdx >= 0 ? trimmed.slice(suffixIdx) : '';
    if (!bare) return full;
    let decoded = bare;
    try { decoded = decodeURIComponent(bare); } catch { /* keep raw */ }
    const resolvedTarget = resolve(srcDirAbs, decoded);
    if (!isPathInsideRoot(resolvedTarget, canonicalRoot)) return full;
    const st = tryLstat(resolvedTarget);
    if (!st || st.isSymbolicLink()) return full;
    const relFromArchive = toPosix(relative(archiveDirAbs, resolvedTarget));
    return `${bang}[${label}](${encodeMarkdownLinkTarget(relFromArchive)}${suffix})`;
  });
}

function collectFormalPageTraceSources(canonicalRoot: string): Set<string> {
  const keys = new Set<string>();
  for (const dirName of Object.values(WIKI_PAGE_DIRS)) {
    for (const file of collectMarkdownFilesUnder(canonicalRoot, dirName)) {
      let raw: string;
      try {
        raw = readBoundedRegularFile(file.absPath, BOT_MEMORY_MAX_FILE_BYTES).buf.toString('utf8');
      } catch {
        continue;
      }
      const parsed = parseWikiFrontmatter(raw);
      const sources = extractValidSources(parsed.ok ? parsed.data : undefined);
      if (!sources) continue;
      for (const src of sources) {
        if (src.startsWith('trace:')) keys.add(src.slice('trace:'.length));
      }
    }
  }
  return keys;
}

function diffNewLintErrors(before: readonly string[], after: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const e of before) counts.set(e, (counts.get(e) ?? 0) + 1);
  const added: string[] = [];
  for (const e of after) {
    const c = counts.get(e) ?? 0;
    if (c > 0) counts.set(e, c - 1);
    else added.push(e);
  }
  return added;
}

function sanitizeSourceRef(raw: string): string {
  const safe = sanitizeCompiledText(sanitizeWikiSingleLine(raw));
  return safe.replace(/[^a-zA-Z0-9._:/-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120) || 'source';
}

function compactLinesForCompile(rawBody: string, titleToStrip?: string): string[] {
  const sanitized = sanitizeCompiledText(rawBody);
  const rawLines = sanitized.split('\n');
  const lines: string[] = [];
  let prevBlank = true;
  let strippedHeading = false;
  const normalizedTitle = titleToStrip ? sanitizeWikiSingleLine(titleToStrip).toLowerCase() : '';

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (!prevBlank) {
        lines.push('');
        prevBlank = true;
      }
      continue;
    }
    if (!strippedHeading && normalizedTitle && /^#\s+/.test(trimmed)) {
      const headingText = sanitizeWikiSingleLine(trimmed.slice(1)).toLowerCase();
      strippedHeading = true;
      if (headingText === normalizedTitle) continue;
    }
    strippedHeading = true;
    lines.push(rawLine.trimEnd());
    prevBlank = false;
    if (lines.length >= MAX_COMPILED_ITEM_LINES) break;
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function appendLogEntry(canonicalRoot: string, dateStr: string, entryText: string): string {
  const logAbs = join(canonicalRoot, 'log.md');
  let existing = '';
  try {
    existing = readBoundedRegularFile(logAbs, BOT_MEMORY_MAX_FILE_BYTES).buf.toString('utf8');
  } catch {
    existing = '';
  }
  const safeLine = `- ${sanitizeCompiledText(sanitizeWikiSingleLine(entryText))}`;
  if (!existing.trim()) {
    return `# Wiki Change Log\n\n## ${dateStr}\n\n${safeLine}\n`;
  }
  const normalized = existing.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  const sectionHeader = `## ${dateStr}`;
  if (normalized.includes(`\n${sectionHeader}\n`) || normalized.endsWith(`\n${sectionHeader}`)) {
    return `${normalized}\n${safeLine}\n`;
  }
  return `${normalized}\n\n${sectionHeader}\n\n${safeLine}\n`;
}

export function parseLintIssue(raw: string): BotMemoryLintIssue {
  const gateMatch = /^Gate\s+(\d+):\s*(.*)$/i.exec(raw.trim());
  const code = gateMatch ? `gate_${gateMatch[1]}` : undefined;
  const rest = gateMatch ? gateMatch[2]! : raw;
  const fileMatch = /([A-Za-z0-9_./-]+\.md)(?::\d+)?/.exec(rest);
  const file = fileMatch?.[1];
  return {
    ...(file ? { file } : {}),
    ...(code ? { code } : {}),
    message: raw,
  };
}

function buildEntrySummary(
  relPath: string,
  absPath: string,
): BotMemoryEntrySummary | undefined {
  let raw: string;
  let stat: Stats;
  try {
    const read = readBoundedRegularFile(absPath, BOT_MEMORY_MAX_FILE_BYTES);
    raw = read.buf.toString('utf8');
    stat = read.stat;
  } catch {
    return undefined;
  }
  const classified = classifyMemoryPath(relPath);
  const stem = basename(relPath, '.md');
  const parsed = parseWikiFrontmatter(raw);
  const fm = parsed.ok ? parsed.data : undefined;
  const title = sanitizeWikiSingleLine(fm?.title) || extractFirstHeading(parsed.ok ? parsed.body : raw) || stem;
  const summary = truncateChars(
    sanitizeWikiSingleLine(fm?.summary) || deriveSummary(parsed.ok ? parsed.body : raw, title),
    MAX_SUMMARY_CHARS,
  );
  let category = classified.category;
  if (classified.kind === 'page' && isCategory(fm?.type)) {
    category = fm.type;
  } else if (classified.kind === 'inbox' && isCategory(fm?.kind)) {
    category = fm.kind;
  }
  return {
    path: relPath,
    title,
    kind: classified.kind,
    ...(category ? { category } : {}),
    summary,
    updatedAt: stat.mtime.toISOString(),
    lineCount: countWikiLines(raw),
    bytes: stat.size,
    editable: classified.editable,
    deletable: classified.deletable,
  };
}

function readPageDetailFromDisk(canonicalRoot: string, relPath: string): BotMemoryPageDetail {
  const { absPath } = resolveAndVerifyRelativePath(canonicalRoot, relPath, { mustExist: true });
  const { buf, stat } = readBoundedRegularFile(absPath, BOT_MEMORY_MAX_FILE_BYTES);
  const raw = buf.toString('utf8');
  const etag = sha256Hex(raw);
  const classified = classifyMemoryPath(relPath);
  const stem = basename(relPath, '.md');
  const parsed = parseWikiFrontmatter(raw);
  const fm = parsed.ok ? parsed.data : undefined;
  const hasFrontmatter = parsed.ok && fm !== undefined;
  const body = hasFrontmatter ? parsed.body.replace(/^\n+/, '') : raw;
  const title = sanitizeWikiSingleLine(fm?.title) || extractFirstHeading(body) || stem;
  const summary = truncateChars(
    sanitizeWikiSingleLine(fm?.summary) || deriveSummary(body, title),
    MAX_SUMMARY_CHARS,
  );
  let category = classified.category;
  if (classified.kind === 'page' && isCategory(fm?.type)) {
    category = fm.type;
  } else if (classified.kind === 'inbox' && isCategory(fm?.kind)) {
    category = fm.kind;
  }
  return {
    ok: true,
    path: relPath,
    title,
    kind: classified.kind,
    ...(category ? { category } : {}),
    summary,
    body,
    raw,
    updatedAt: stat.mtime.toISOString(),
    lineCount: countWikiLines(raw),
    bytes: stat.size,
    editable: classified.editable,
    deletable: classified.deletable,
    etag,
  };
}

function extractTraceEventBullets(sessionDir: string): string[] {
  const eventsAbs = join(sessionDir, 'events.jsonl');
  const st = tryLstat(eventsAbs);
  if (!st || st.isSymbolicLink() || !st.isFile()) return [];
  let text: string;
  try {
    text = readBoundedRegularFile(eventsAbs, MAX_TRACE_EVENTS_BYTES).buf.toString('utf8');
  } catch {
    return [];
  }
  const bullets: string[] = [];
  const rawLines = text.split('\n').slice(0, MAX_TRACE_EVENTS_LINES);
  for (const line of rawLines) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) continue;
    if (parsed.type === 'turn_redacted') continue;
    if (parsed.type !== 'turn') continue;
    const delta = isPlainObject(parsed.conversationDelta) ? parsed.conversationDelta : undefined;
    const messages = Array.isArray(delta?.messages) ? delta.messages : [];
    for (const msg of messages) {
      if (!isPlainObject(msg)) continue;
      const role = typeof msg.role === 'string' ? msg.role : '';
      if (role !== 'user' && role !== 'assistant') continue;
      const msgText = typeof msg.text === 'string' ? sanitizeWikiSingleLine(sanitizeCompiledText(msg.text)) : '';
      if (!msgText) continue;
      const prefix = role === 'user' ? '用户' : '助手';
      bullets.push(`- ${prefix}：${truncateChars(msgText, 200)}`);
      if (bullets.length >= MAX_TRACE_BULLETS) return bullets;
    }
  }
  return bullets;
}

function safeReadTraceMeta(sessionDir: string): OncallTraceMeta | undefined {
  const metaAbs = join(sessionDir, 'meta.json');
  const st = tryLstat(metaAbs);
  if (!st || st.isSymbolicLink() || !st.isFile()) return undefined;
  let buf: Buffer;
  try {
    buf = readBoundedRegularFile(metaAbs, MAX_TRACE_META_BYTES).buf;
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(buf.toString('utf8'));
    if (!isPlainObject(parsed)) return undefined;
    if (typeof parsed.sessionId !== 'string' || !parsed.sessionId.trim()) return undefined;
    if (typeof parsed.larkAppId !== 'string' || !parsed.larkAppId.trim()) return undefined;
    return parsed as unknown as OncallTraceMeta;
  } catch {
    return undefined;
  }
}

async function collectPendingTraces(
  appId: string,
  bot: BotConfig,
  resolved: ResolvedOptions,
  traceState: ReturnType<typeof resolveTraceState>,
  processedTraces: ReadonlySet<string>,
): Promise<PendingTraceItem[]> {
  if (!traceState.traceSupported || !traceState.traceEnabled || !traceState.resolvedTraceDir) {
    return [];
  }
  if (bot.protectedResults) return [];

  const protection = new ProtectedResultStore(resolved.dataDir);
  const isProtectedSession = (sessionId: string): boolean => {
    try {
      return protection.sessionHasProtection(appId, sessionId);
    } catch {
      // Fail closed on trust/integrity/read errors (ProtectedResultStore already returns [] on ENOENT).
      return true;
    }
  };

  const itemsBySession = new Map<string, PendingTraceItem>();
  const restrictedSessions = new Set<string>();

  // 1. Always collect protectedResults across ALL sessions before scanning traceDir.
  // If listSessions is provided and throws, fail closed so protected sessions cannot leak.
  let sessions: Parameters<typeof readOncallTraces>[1] = [];
  if (resolved.listSessions) {
    try {
      sessions = resolved.listSessions();
    } catch {
      return [];
    }
    for (const s of sessions) {
      if (s.protectedResults === true && typeof s.sessionId === 'string') {
        restrictedSessions.add(s.sessionId);
      }
    }
  }

  // Consult readOncallTraces when session records exist.
  if (sessions.length > 0 && hasTraceRecordingConfigured(bot.defaultOncall)) {
    try {
      const result = await readOncallTraces(bot, sessions, protection);
      const list = result && 'rows' in result ? (result as TraceList) : undefined;
      if (list) {
        for (const row of list.rows) {
          if (row.restricted) {
            restrictedSessions.add(row.sessionId);
            continue;
          }
          const traceKey = row.status === 'closed'
            ? row.sessionId
            : `${row.sessionId}@t${typeof row.turnCount === 'number' ? row.turnCount : 0}`;
          if (processedTraces.has(row.sessionId) || processedTraces.has(traceKey)) continue;
          if (row.chatType === 'p2p' && bot.defaultOncall?.traceIncludePrivate !== true) continue;
          const lines: string[] = [];
          if (row.signal) lines.push(`- 信号：${escapeNonExternalMarkdownLinks(sanitizeCompiledText(sanitizeWikiSingleLine(row.signal)))}`);
          if (row.problem) lines.push(`- 问题：${escapeNonExternalMarkdownLinks(sanitizeCompiledText(sanitizeWikiSingleLine(row.problem)))}`);
          const rawTitle = row.topic || row.signal || (row.chatName !== row.chatId ? row.chatName : '') || '对话整理';
          const title = truncateChars(sanitizeCompiledText(sanitizeWikiSingleLine(rawTitle)) || '对话整理', 60);
          if (lines.length > 0) {
            itemsBySession.set(row.sessionId, {
              traceKey,
              sessionId: row.sessionId,
              title,
              createdAt: row.createdAt || '',
              lines,
            });
          }
        }
      }
    } catch {
      // Fall back to safe directory scan below on ENOENT/ENOTDIR while keeping restrictedSessions intact.
    }
  }

  // 2. Safe directory scan under traceDir (<YYYY-MM-DD>/<sessionDir>/meta.json),
  // strictly verifying meta.larkAppId === appId and tolerating ENOENT/ENOTDIR/missing summary.
  const rootAbs = traceState.resolvedTraceDir;
  let dayEntries;
  try {
    dayEntries = readdirSync(rootAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  } catch {
    return [...itemsBySession.values()].sort((a, b) => compareAscii(a.createdAt || a.sessionId, b.createdAt || b.sessionId));
  }

  let scanned = 0;
  for (const dayEntry of dayEntries) {
    if (scanned >= MAX_TRACE_SCAN) break;
    if (dayEntry.isSymbolicLink() || !dayEntry.isDirectory()) continue;
    if (!DAY_DIR_RE.test(dayEntry.name)) continue;
    const dayAbs = join(rootAbs, dayEntry.name);
    try {
      if (!isPathInsideRoot(canonicalWikiRealpath(dayAbs), rootAbs)) continue;
    } catch {
      continue;
    }
    let sessionEntries;
    try {
      sessionEntries = readdirSync(dayAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
    } catch {
      continue;
    }
    for (const sessionEntry of sessionEntries) {
      if (scanned >= MAX_TRACE_SCAN) break;
      if (sessionEntry.isSymbolicLink() || !sessionEntry.isDirectory()) continue;
      scanned += 1;
      const sessionAbs = join(dayAbs, sessionEntry.name);
      try {
        if (!isPathInsideRoot(canonicalWikiRealpath(sessionAbs), rootAbs)) continue;
      } catch {
        continue;
      }
      const meta = safeReadTraceMeta(sessionAbs);
      if (!meta) continue;
      // Strict cross-bot isolation and skip expired / protected / mid-append traces.
      if (meta.larkAppId !== appId) continue;
      if (
        meta.expired === true
        || (meta as { protectedGap?: boolean }).protectedGap === true
        || (meta as { pendingAppend?: unknown }).pendingAppend !== undefined
      ) {
        continue;
      }
      const traceKey = meta.status === 'closed'
        ? meta.sessionId
        : `${meta.sessionId}@t${typeof meta.turnCount === 'number' ? meta.turnCount : 0}`;
      const sanitizedKey = sanitizeSourceRef(traceKey);
      const sanitizedSessionId = sanitizeSourceRef(meta.sessionId);
      if (
        restrictedSessions.has(meta.sessionId)
        || processedTraces.has(meta.sessionId)
        || processedTraces.has(traceKey)
        || processedTraces.has(sanitizedKey)
        || processedTraces.has(sanitizedSessionId)
      ) {
        continue;
      }
      if (isProtectedSession(meta.sessionId)) continue;
      if (meta.chatType === 'p2p' && bot.defaultOncall?.traceIncludePrivate !== true) continue;

      const lines: string[] = [];
      let titleHint = '';
      try {
        const report = readTraceSummary({ dir: sessionAbs }, {
          sessionId: meta.sessionId,
          chatId: meta.chatId ?? '',
          larkAppId: meta.larkAppId,
        });
        if (report) {
          if (report.signal) {
            const clean = escapeNonExternalMarkdownLinks(sanitizeCompiledText(sanitizeWikiSingleLine(report.signal)));
            if (clean) {
              lines.push(`- 信号：${clean}`);
              titleHint = titleHint || sanitizeCompiledText(sanitizeWikiSingleLine(report.signal));
            }
          }
          if (report.finding) {
            const clean = escapeNonExternalMarkdownLinks(sanitizeCompiledText(sanitizeWikiSingleLine(report.finding)));
            if (clean) lines.push(`- 结论：${clean}`);
          }
          if (report.problem) {
            const clean = escapeNonExternalMarkdownLinks(sanitizeCompiledText(sanitizeWikiSingleLine(report.problem)));
            if (clean) {
              lines.push(`- 问题：${clean}`);
              titleHint = titleHint || sanitizeCompiledText(sanitizeWikiSingleLine(report.problem));
            }
          }
          if (report.notes) {
            const clean = escapeNonExternalMarkdownLinks(sanitizeCompiledText(sanitizeWikiSingleLine(report.notes)));
            if (clean) lines.push(`- 备注：${clean}`);
          }
        }
      } catch {
        // Missing or unreadable summary.json is tolerated.
      }

      if (lines.length === 0) {
        lines.push(...extractTraceEventBullets(sessionAbs).map(escapeNonExternalMarkdownLinks));
      }
      if (lines.length === 0) continue;

      const chatLabel = meta.chatName && meta.chatName !== meta.chatId
        ? sanitizeCompiledText(sanitizeWikiSingleLine(meta.chatName))
        : '';
      const rawTitle = titleHint || chatLabel || '对话整理';
      const title = truncateChars(sanitizeCompiledText(sanitizeWikiSingleLine(rawTitle)) || '对话整理', 60);
      itemsBySession.set(meta.sessionId, {
        traceKey,
        sessionId: meta.sessionId,
        title,
        createdAt: meta.createdAt || dayEntry.name,
        lines,
      });
    }
  }

  return [...itemsBySession.values()].sort((a, b) => {
    const cmp = compareAscii(a.createdAt, b.createdAt);
    return cmp !== 0 ? cmp : compareAscii(a.sessionId, b.sessionId);
  });
}

async function buildOverview(
  appId: string,
  bot: BotConfig,
  resolved: ResolvedOptions,
  globalStatus: GlobalCompiledWikiStatus,
  state?: PersistedBotMemoryState,
): Promise<BotMemoryOverview> {
  const inspected = inspectEffectiveWiki(bot, resolved, globalStatus);
  const traceState = resolveTraceState(bot, resolved.homeDir);
  const currentState = state ?? readBotMemoryState(resolved.stateDir, appId);
  const processedInboxSet = new Set(currentState.processedInbox);
  const processedTraceSet = new Set(currentState.processedTraces);
  const inheritedGlobalRoot = globalStatus.status === 'ok' ? (globalStatus.compiledWiki?.root ?? null) : null;
  const globalConfigUnreadable = globalStatus.status === 'unreadable';

  const effectiveCfg = inspected.config;
  const indexMaxLines = effectiveCfg?.maxIndexLines ?? WIKI_L1_DEFAULT_MAX_LINES;

  if (!inspected.valid) {
    return {
      ok: true,
      enabled: false,
      needsRepair: inspected.source !== 'none',
      source: inspected.source,
      root: inspected.root,
      inheritedGlobalRoot,
      globalConfigUnreadable,
      maxIndexLines: effectiveCfg?.maxIndexLines ?? null,
      maxIndexBytes: effectiveCfg?.maxIndexBytes ?? null,
      traceSupported: traceState.traceSupported,
      traceEnabled: traceState.traceEnabled,
      hasSavedTracePolicy: traceState.hasSavedTracePolicy,
      traceIncludePrivate: traceState.traceIncludePrivate,
      traceDir: traceState.traceDir,
      autoCompile: { ...currentState.autoCompile },
      stats: {
        pageCount: 0,
        inboxCount: 0,
        pendingTraceCount: 0,
        indexLines: 0,
        indexMaxLines,
        lastCompiledAt: currentState.lastCompiledAt,
        lastLintStatus: currentState.lastLint.status,
        lastLintWarnings: currentState.lastLint.warnings,
        lastLintErrors: currentState.lastLint.errors,
      },
      entries: [],
      ...(inspected.issueCode ? { issueCode: inspected.issueCode } : {}),
    };
  }

  const entries: BotMemoryEntrySummary[] = [];
  let pageCount = 0;
  let inboxCount = 0;

  for (const dirName of Object.values(WIKI_PAGE_DIRS)) {
    for (const file of collectMarkdownFilesUnder(inspected.canonicalRoot, dirName)) {
      const summary = buildEntrySummary(file.relPath, file.absPath);
      if (summary) {
        entries.push(summary);
        pageCount += 1;
      }
    }
  }

  for (const file of collectMarkdownFilesUnder(inspected.canonicalRoot, 'inbox', {
    excludeInboxArchive: true,
    excludeInboxReadme: true,
  })) {
    let raw: string;
    try {
      raw = readBoundedRegularFile(file.absPath, BOT_MEMORY_MAX_FILE_BYTES).buf.toString('utf8');
    } catch {
      continue;
    }
    if (processedInboxSet.has(inboxItemKey(file.relPath, raw))) continue;
    const summary = buildEntrySummary(file.relPath, file.absPath);
    if (summary) {
      entries.push(summary);
      inboxCount += 1;
    }
  }

  for (const metaFile of ['index.md', 'SCHEMA.md', 'log.md']) {
    const abs = join(inspected.canonicalRoot, metaFile);
    const st = tryLstat(abs);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    const summary = buildEntrySummary(metaFile, abs);
    if (summary) entries.push(summary);
  }

  const kindOrder: Record<BotMemoryEntryKind, number> = { inbox: 0, page: 1, meta: 2 };
  entries.sort((a, b) => {
    const ko = kindOrder[a.kind] - kindOrder[b.kind];
    if (ko !== 0) return ko;
    return compareAscii(a.path, b.path);
  });

  let indexLines = 0;
  try {
    const indexRaw = readBoundedRegularFile(join(inspected.canonicalRoot, 'index.md'), BOT_MEMORY_MAX_FILE_BYTES)
      .buf.toString('utf8');
    indexLines = countWikiLines(indexRaw);
  } catch {
    indexLines = 0;
  }

  const traceSources = collectFormalPageTraceSources(inspected.canonicalRoot);
  for (const s of traceSources) processedTraceSet.add(s);
  const pendingTraces = await collectPendingTraces(appId, bot, resolved, traceState, processedTraceSet);

  return {
    ok: true,
    enabled: true,
    needsRepair: false,
    source: inspected.source,
    root: inspected.canonicalRoot,
    inheritedGlobalRoot,
    globalConfigUnreadable,
    maxIndexLines: effectiveCfg?.maxIndexLines ?? null,
    maxIndexBytes: effectiveCfg?.maxIndexBytes ?? null,
    traceSupported: traceState.traceSupported,
    traceEnabled: traceState.traceEnabled,
    hasSavedTracePolicy: traceState.hasSavedTracePolicy,
    traceIncludePrivate: traceState.traceIncludePrivate,
    traceDir: traceState.traceDir,
    autoCompile: { ...currentState.autoCompile },
    stats: {
      pageCount,
      inboxCount,
      pendingTraceCount: pendingTraces.length,
      indexLines,
      indexMaxLines,
      lastCompiledAt: currentState.lastCompiledAt,
      lastLintStatus: currentState.lastLint.status,
      lastLintWarnings: currentState.lastLint.warnings,
      lastLintErrors: currentState.lastLint.errors,
    },
    entries,
  };
}

function requireValidWikiForOperation(
  bot: BotConfig,
  resolved: ResolvedOptions,
  globalStatus: GlobalCompiledWikiStatus,
): Extract<InspectedWikiRoot, { valid: true }> {
  const inspected = inspectEffectiveWiki(bot, resolved, globalStatus);
  if (!inspected.valid) {
    if (inspected.source === 'none') {
      throw new BotMemoryError(409, 'memory_not_enabled');
    }
    throw new BotMemoryError(409, inspected.issueCode ?? 'wiki_unavailable');
  }
  return inspected;
}

async function withPinnedWikiLock<T>(
  appId: string,
  opts: BotMemoryOptions | undefined,
  fn: (ctx: {
    bot: BotConfig;
    resolved: ResolvedOptions;
    globalStatus: GlobalCompiledWikiStatus;
    inspected: Extract<InspectedWikiRoot, { valid: true }>;
  }) => Promise<T>,
): Promise<T> {
  const resolved = resolveOptions(opts);
  const initialBot = getRegisteredBotOrThrow(appId);
  assertBotCurrent(appId, initialBot, resolved);
  const initialGlobal = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
  const initialInspected = requireValidWikiForOperation(initialBot, resolved, initialGlobal);

  return withQueuedLock(resolved.stateDir, wikiLockStem(initialInspected.canonicalRoot), resolved.lockWaitMs, async () => {
    assertBotCurrent(appId, initialBot, resolved);
    const freshGlobal = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
    const freshInspected = requireValidWikiForOperation(initialBot, resolved, freshGlobal);
    if (!sameCanonicalWikiPath(freshInspected.canonicalRoot, initialInspected.canonicalRoot)) {
      throw new BotMemoryError(409, 'configuration_changed');
    }
    return fn({
      bot: initialBot,
      resolved,
      globalStatus: freshGlobal,
      inspected: freshInspected,
    });
  });
}

function mapOncallStoreError(err: unknown): BotMemoryError {
  if (err instanceof BotMemoryError) return err;
  const msg = err instanceof Error ? err.message : '';
  if (/^[a-z_]+$/.test(msg)) {
    const status = msg === 'owner_required' ? 403 : msg === 'configuration_changed' ? 409 : 400;
    return new BotMemoryError(status, msg);
  }
  return new BotMemoryError(500, 'trace_settings_failed');
}

function validateSavedTracePolicyBeforeEnable(bot: BotConfig): void {
  const oncall = bot.defaultOncall;
  if (!oncall) return;
  if (hasInvalidTraceScope(oncall)) {
    throw new BotMemoryError(400, 'invalid_trace_scope');
  }
  if (resolveEffectiveTraceScope(oncall) === 'group_regex' && !validateTraceGroupNameRegex(oncall.traceGroupNameRegex)) {
    throw new BotMemoryError(400, 'invalid_trace_group_regex');
  }
}

export async function getBotMemoryOverview(
  appId: string,
  opts?: BotMemoryOptions,
): Promise<BotMemoryOverview> {
  const resolved = resolveOptions(opts);
  const bot = getRegisteredBotOrThrow(appId);
  assertBotCurrent(appId, bot, resolved);
  const globalStatus = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
  return buildOverview(appId, bot, resolved, globalStatus);
}

export async function enableBotMemory(
  appId: string,
  rawBody: unknown = {},
  opts?: BotMemoryOptions,
): Promise<EnableBotMemoryResult> {
  if (!isPlainObject(rawBody)) {
    throw new BotMemoryError(400, 'bad_json');
  }
  const body = rawBody as EnableBotMemoryRequest;
  if (body.includePrivate !== undefined && typeof body.includePrivate !== 'boolean') {
    throw new BotMemoryError(400, 'invalid_trace_include_private');
  }
  if (body.forceSeparate !== undefined && typeof body.forceSeparate !== 'boolean') {
    throw new BotMemoryError(400, 'invalid_request');
  }
  const template: WikiTemplateId = body.template ?? 'personal';
  if (!isTemplateId(template)) {
    throw new BotMemoryError(400, 'invalid_template');
  }

  const resolved = resolveOptions(opts);
  const initialBot = getRegisteredBotOrThrow(appId);
  assertBotCurrent(appId, initialBot, resolved);

  return withQueuedLock(resolved.stateDir, 'bot-memory-alloc', resolved.lockWaitMs, async () => {
    assertBotCurrent(appId, initialBot, resolved);

    const globalStatus = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
    if (globalStatus.status === 'unreadable') {
      throw new BotMemoryError(409, 'global_config_unreadable');
    }

    const denyRoots = resolveDenyRoots(initialBot, resolved, globalStatus);
    if (!denyRoots) {
      throw new BotMemoryError(409, 'deny_roots_unavailable');
    }

    const reservedCanonical = collectOtherBotsReservedPaths(
      appId,
      resolved.homeDir,
      resolved.loadedBotsConfigPath,
    );
    const botSlug = toMemorySlug(initialBot.name?.trim() || initialBot.larkAppId, 'bot-');

    let createdWiki = false;
    let chosenWikiCanonical: string | null = null;
    let newlyCreatedWikiDir: string | null = null;
    let pendingWikiBind: CompiledWikiConfig | null = null;

    const cleanupNewWiki = (): void => {
      if (newlyCreatedWikiDir) {
        try { rmSync(newlyCreatedWikiDir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    };

    try {
      if (initialBot.compiledWiki) {
        const check = validateWikiRootCandidate(initialBot.compiledWiki.root, resolved, denyRoots);
        if (!check.ok) {
          throw new BotMemoryError(400, check.code);
        }
        if (reservedCanonical.some((r) => pathsOverlap(r, check.canonicalRoot))) {
          throw new BotMemoryError(409, 'wiki_dir_conflict');
        }
        const st = tryLstat(check.expandedRoot);
        if (st && (st.isSymbolicLink() || !st.isDirectory())) {
          throw new BotMemoryError(400, st.isSymbolicLink() ? 'wiki_root_denied' : 'wiki_root_not_directory');
        }
        await withQueuedLock(resolved.stateDir, wikiLockStem(check.canonicalRoot), resolved.lockWaitMs, async () => {
          assertBotCurrent(appId, initialBot, resolved);
          const curSt = tryLstat(check.expandedRoot);
          if (!curSt || isDirEmpty(check.expandedRoot)) {
            const existedBefore = Boolean(curSt);
            const initRes = initCompiledWiki(check.expandedRoot, { template, now: resolved.now() });
            chosenWikiCanonical = initRes.root;
            if (!existedBefore) newlyCreatedWikiDir = initRes.root;
            createdWiki = true;
            await gitInitAndCommitInitial(initRes.root, resolved.homeDir, initRes.createdFiles);
          } else {
            const canonical = canonicalWikiRealpath(check.expandedRoot);
            const indexSt = tryLstat(join(canonical, 'index.md'));
            if (!indexSt || indexSt.isSymbolicLink() || !indexSt.isFile()) {
              throw new BotMemoryError(409, 'wiki_dir_not_empty');
            }
            const ownGit = await hasOwnGitRepo(canonical, resolved.homeDir);
            if (ownGit && await hasGitHead(canonical, resolved.homeDir)) {
              chosenWikiCanonical = canonical;
            } else if (!ownGit) {
              const starterFiles = isStarterOnlyWiki(canonical);
              const lint = lintCompiledWiki(canonical);
              if (starterFiles && lint.ok) {
                await gitInitAndCommitInitial(canonical, resolved.homeDir, starterFiles);
                chosenWikiCanonical = canonical;
              } else if (lint.ok) {
                // Existing hand-initialized valid wiki without git: allow read/write/compile without mis-committing user files.
                chosenWikiCanonical = canonical;
              } else {
                throw new BotMemoryError(409, 'wiki_dir_not_empty');
              }
            } else {
              throw new BotMemoryError(409, 'wiki_dir_not_empty');
            }
          }
        });
      } else if (globalStatus.compiledWiki && body.forceSeparate !== true) {
        const globalCheck = inspectEffectiveWiki(initialBot, resolved, globalStatus);
        if (globalCheck.valid) {
          chosenWikiCanonical = globalCheck.canonicalRoot;
        } else if (globalCheck.issueCode === 'wiki_root_missing' || globalCheck.issueCode === 'wiki_index_missing') {
          const extraReserved = [
            ...reservedCanonical,
            canonicalizeMaybeMissing(expandHome(globalStatus.compiledWiki.root, resolved.homeDir)),
          ];
          const allocated = allocateDefaultDir('botmux-wiki-', botSlug, resolved, denyRoots, extraReserved, 'wiki');
          const existedBefore = existsSync(allocated.expanded);
          const initRes = initCompiledWiki(allocated.expanded, { template, now: resolved.now() });
          chosenWikiCanonical = initRes.root;
          if (!existedBefore) newlyCreatedWikiDir = initRes.root;
          createdWiki = true;
          await gitInitAndCommitInitial(initRes.root, resolved.homeDir, initRes.createdFiles);
          pendingWikiBind = { root: allocated.expanded };
        } else {
          throw new BotMemoryError(409, globalCheck.issueCode ?? 'wiki_unavailable');
        }
      } else {
        const extraReserved = globalStatus.compiledWiki
          ? [...reservedCanonical, canonicalizeMaybeMissing(expandHome(globalStatus.compiledWiki.root, resolved.homeDir))]
          : reservedCanonical;
        const allocated = allocateDefaultDir('botmux-wiki-', botSlug, resolved, denyRoots, extraReserved, 'wiki');
        const existedBefore = existsSync(allocated.expanded);
        const initRes = initCompiledWiki(allocated.expanded, { template, now: resolved.now() });
        chosenWikiCanonical = initRes.root;
        if (!existedBefore) newlyCreatedWikiDir = initRes.root;
        createdWiki = true;
        await gitInitAndCommitInitial(initRes.root, resolved.homeDir, initRes.createdFiles);
        pendingWikiBind = { root: allocated.expanded };
      }
    } catch (err) {
      cleanupNewWiki();
      throw err;
    }

    // Pre-validate trace settings before persisting wiki config to avoid partial writes.
    const traceState = resolveTraceState(initialBot, resolved.homeDir);
    let targetTraceDir: string | null = null;
    let newlyCreatedTraceDir: string | null = null;
    let preservedTracePolicy = false;
    let createdTrace = false;

    if (traceState.traceSupported && !traceState.traceEnabled) {
      try {
        if (traceState.hasSavedTracePolicy) {
          validateSavedTracePolicyBeforeEnable(initialBot);
        }
        const rawExisting = initialBot.defaultOncall?.traceDir?.trim() || '';
        if (rawExisting) {
          const expandedExisting = expandHome(rawExisting, resolved.homeDir);
          const rootCheck = validateWikiRootCandidate(expandedExisting, resolved, denyRoots);
          if (!rootCheck.ok) {
            throw new BotMemoryError(400, 'invalid_trace_dir');
          }
          const pre = validateOncallTraceDir(expandedExisting);
          if (!pre.ok && pre.error !== 'traceDir_not_found') {
            throw new BotMemoryError(400, pre.error);
          }
          const existed = existsSync(expandedExisting);
          const created = validateOncallTraceDir(expandedExisting, { createIfMissing: true });
          if (!created.ok) {
            throw new BotMemoryError(400, created.error);
          }
          targetTraceDir = created.resolvedPath;
          if (!existed) newlyCreatedTraceDir = created.resolvedPath;
        } else {
          const traceReserved = [
            ...reservedCanonical,
            ...(chosenWikiCanonical ? [chosenWikiCanonical] : []),
          ];
          const allocated = allocateDefaultDir('botmux-trace-', botSlug, resolved, denyRoots, traceReserved, 'trace');
          const existed = existsSync(allocated.expanded);
          const created = validateOncallTraceDir(allocated.expanded, { createIfMissing: true });
          if (!created.ok) {
            throw new BotMemoryError(400, created.error);
          }
          targetTraceDir = created.resolvedPath;
          if (!existed) newlyCreatedTraceDir = created.resolvedPath;
        }
      } catch (err) {
        cleanupNewWiki();
        throw err;
      }
    } else if (traceState.traceSupported && traceState.traceEnabled) {
      preservedTracePolicy = true;
    }

    const cleanupNewTrace = (): void => {
      if (newlyCreatedTraceDir) {
        try { rmSync(newlyCreatedTraceDir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    };

    let wroteWikiBind = false;
    let bindingLost = false;
    const expectedExistingWikiRoot = initialBot.compiledWiki?.root;
    try {
      await withQueuedLock(resolved.stateDir, stateLockStem(appId), resolved.lockWaitMs, async () => {
        assertBotCurrent(appId, initialBot, resolved);
        if (initialBot.compiledWiki?.root !== expectedExistingWikiRoot) {
          throw new BotMemoryError(409, 'configuration_changed');
        }
        if (pendingWikiBind) {
          const writeRes = await updateBotCompiledWikiConfig(appId, pendingWikiBind, {
            homeDir: resolved.homeDir,
            dataDir: resolved.dataDir,
            loadedBotsConfigPath: resolved.loadedBotsConfigPath,
            protectedMcpCapabilities: globalStatus.protectedMcpCapabilities ?? {},
            extraDenyRoots: resolved.extraDenyRoots,
          });
          if (!writeRes.ok) {
            throw new BotMemoryError(
              writeRes.reason === 'compiled_wiki_denied_root' ? 400 : writeRes.reason === 'bot_not_registered' ? 404 : 400,
              writeRes.reason,
            );
          }
          wroteWikiBind = true;
        }

        if (traceState.traceSupported && !traceState.traceEnabled && targetTraceDir) {
          const expectedRootAfterBind = pendingWikiBind ? pendingWikiBind.root : expectedExistingWikiRoot;
          const currentGuard = () => {
            try {
              assertBotCurrent(appId, initialBot, resolved);
              if (initialBot.compiledWiki?.root !== expectedRootAfterBind) {
                bindingLost = true;
                return false;
              }
              return true;
            } catch {
              bindingLost = true;
              return false;
            }
          };
          if (traceState.hasSavedTracePolicy) {
            const savedDays = initialBot.defaultOncall?.traceRetentionDays;
            const days = typeof savedDays === 'number' && VALID_RETENTION_DAYS.has(savedDays) ? savedDays : 0;
            await setOncallTraceSettings(appId, targetTraceDir, days, currentGuard);
            preservedTracePolicy = true;
          } else {
            await setOncallTraceSettings(
              appId,
              targetTraceDir,
              0,
              currentGuard,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              'all_chats',
              body.includePrivate === true,
            );
            preservedTracePolicy = false;
          }
          createdTrace = true;
        }
      });
    } catch (err) {
      cleanupNewTrace();
      if (wroteWikiBind) {
        try {
          await updateBotCompiledWikiConfig(appId, null, {
            homeDir: resolved.homeDir,
            dataDir: resolved.dataDir,
            loadedBotsConfigPath: resolved.loadedBotsConfigPath,
            extraDenyRoots: resolved.extraDenyRoots,
          });
        } catch (rollbackErr) {
          logger.warn(`[bot-memory] failed to roll back compiledWiki bind after trace error: ${String(rollbackErr)}`);
        }
      }
      if (pendingWikiBind && !initialBot.compiledWiki) {
        cleanupNewWiki();
      }
      if (bindingLost) {
        throw new BotMemoryError(409, 'configuration_changed');
      }
      throw mapOncallStoreError(err);
    }

    const overview = await buildOverview(appId, initialBot, resolved, globalStatus);
    return {
      ...overview,
      compiledWiki: initialBot.compiledWiki ?? null,
      createdWiki,
      createdTrace,
      preservedTracePolicy,
    };
  });
}

export async function disableBotMemory(
  appId: string,
  opts?: BotMemoryOptions,
): Promise<DisableBotMemoryResult> {
  const resolved = resolveOptions(opts);
  const initialBot = getRegisteredBotOrThrow(appId);
  assertBotCurrent(appId, initialBot, resolved);

  return withQueuedLock(resolved.stateDir, stateLockStem(appId), resolved.lockWaitMs, async () => {
    assertBotCurrent(appId, initialBot, resolved);
    const preservedPath = initialBot.compiledWiki?.root ?? null;
    if (initialBot.compiledWiki !== undefined) {
      const writeRes = await updateBotCompiledWikiConfig(appId, null, {
        homeDir: resolved.homeDir,
        dataDir: resolved.dataDir,
        loadedBotsConfigPath: resolved.loadedBotsConfigPath,
        extraDenyRoots: resolved.extraDenyRoots,
      });
      if (!writeRes.ok) {
        throw new BotMemoryError(writeRes.reason === 'bot_not_registered' ? 404 : 400, writeRes.reason);
      }
    }
    const state = readBotMemoryState(resolved.stateDir, appId);
    if (state.autoCompile.enabled) {
      state.autoCompile.enabled = false;
      writeBotMemoryState(resolved.stateDir, appId, state);
    }
    const globalStatus = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
    const overview = await buildOverview(appId, initialBot, resolved, globalStatus, state);
    return {
      ...overview,
      compiledWiki: null,
      preservedPath,
    };
  });
}

export async function getBotMemoryPage(
  appId: string,
  rawPath: unknown,
  opts?: BotMemoryOptions,
): Promise<BotMemoryPageDetail> {
  const resolved = resolveOptions(opts);
  const bot = getRegisteredBotOrThrow(appId);
  assertBotCurrent(appId, bot, resolved);
  const globalStatus = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
  const inspected = requireValidWikiForOperation(bot, resolved, globalStatus);
  const { relPath } = resolveAndVerifyRelativePath(inspected.canonicalRoot, rawPath, { mustExist: true });
  return readPageDetailFromDisk(inspected.canonicalRoot, relPath);
}

function allocateUniquePagePath(
  canonicalRoot: string,
  category: BotMemoryCategory,
  baseSlug: string,
): string {
  const dir = WIKI_PAGE_DIRS[category];
  for (let i = 1; i <= MAX_COLLISION_ATTEMPTS; i += 1) {
    const suffix = i === 1 ? '' : `-${i}`;
    const candidate = `${dir}/${baseSlug}${suffix}.md`;
    const abs = join(canonicalRoot, dir, `${baseSlug}${suffix}.md`);
    if (!tryLstat(abs)) return candidate;
  }
  throw new BotMemoryError(409, 'slug_exhausted');
}

function extractValidSources(fm: Record<string, unknown> | undefined): string[] | undefined {
  if (!fm || !Array.isArray(fm.sources)) return undefined;
  const list = fm.sources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
  return list.length > 0 ? list : undefined;
}

export async function saveBotMemoryPage(
  appId: string,
  rawBody: unknown,
  opts?: BotMemoryOptions,
): Promise<BotMemoryPageDetail> {
  if (!isPlainObject(rawBody)) {
    throw new BotMemoryError(400, 'bad_json');
  }
  const req = rawBody as Partial<SaveBotMemoryPageRequest>;
  if (typeof req.title !== 'string') {
    throw new BotMemoryError(400, 'invalid_title');
  }
  const title = sanitizeWikiSingleLine(req.title);
  if (!title) {
    throw new BotMemoryError(400, 'invalid_title');
  }
  if (typeof req.body !== 'string') {
    throw new BotMemoryError(400, 'invalid_body');
  }
  const bodyText = req.body;
  if (req.summary !== undefined && typeof req.summary !== 'string') {
    throw new BotMemoryError(400, 'invalid_summary');
  }
  if (req.category !== undefined && !isCategory(req.category)) {
    throw new BotMemoryError(400, 'invalid_category');
  }
  const isUpdate = req.path !== undefined;
  if (isUpdate && typeof req.path !== 'string') {
    throw new BotMemoryError(400, 'invalid_path');
  }
  if (isUpdate && !validateRelativeMemoryPathSyntax(req.path)) {
    throw new BotMemoryError(400, 'invalid_path');
  }
  if (isUpdate && (typeof req.expectedEtag !== 'string' || !req.expectedEtag)) {
    throw new BotMemoryError(409, 'conflict');
  }

  return withPinnedWikiLock(appId, opts, async ({ resolved, inspected }) => {
    const canonicalRoot = inspected.canonicalRoot;
    const dateStr = formatUtcDate(resolved.now());
    const backup = new WikiBackupTracker(canonicalRoot);
    let targetRelPath: string;
    const touchedGitPaths: string[] = [];
    let commitMessage: string;

    try {
      if (isUpdate) {
        const { relPath } = resolveAndVerifyRelativePath(canonicalRoot, req.path, { mustExist: true });
        const classified = classifyMemoryPath(relPath);
        if (!classified.editable || !classified.category) {
          throw new BotMemoryError(403, 'page_not_editable');
        }
        const existingRaw = readBoundedRegularFile(
          join(canonicalRoot, ...relPath.split('/')),
          BOT_MEMORY_MAX_FILE_BYTES,
        ).buf.toString('utf8');
        const currentEtag = sha256Hex(existingRaw);
        if (currentEtag !== req.expectedEtag!.toLowerCase()) {
          throw new BotMemoryError(409, 'conflict');
        }
        const parsed = parseWikiFrontmatter(existingRaw);
        const existingSources = extractValidSources(parsed.ok ? parsed.data : undefined);
        const nextCategory: BotMemoryCategory = req.category ?? classified.category;
        const summary = req.summary !== undefined && sanitizeWikiSingleLine(req.summary)
          ? sanitizeWikiSingleLine(req.summary)
          : deriveSummary(bodyText, title);
        const rendered = renderFormalPageMarkdown({
          title,
          type: nextCategory,
          updated: dateStr,
          summary,
          sources: existingSources,
          body: bodyText,
        });
        if (Buffer.byteLength(rendered, 'utf8') > BOT_MEMORY_MAX_FILE_BYTES) {
          throw new BotMemoryError(413, 'file_too_large');
        }

        if (nextCategory !== classified.category) {
          const stem = basename(relPath, '.md');
          const nextDir = WIKI_PAGE_DIRS[nextCategory];
          backup.ensureDir(nextDir);
          targetRelPath = allocateUniquePagePath(canonicalRoot, nextCategory, stem);
          backup.snapshot(relPath);
          backup.snapshot(targetRelPath);
          backup.snapshot('index.md');
          writeWikiFileSafe(canonicalRoot, targetRelPath, rendered);
          deleteWikiFileSafe(canonicalRoot, relPath);
          touchedGitPaths.push(relPath, targetRelPath, 'index.md');
        } else {
          targetRelPath = relPath;
          backup.snapshot(relPath);
          backup.snapshot('index.md');
          writeWikiFileSafe(canonicalRoot, relPath, rendered);
          touchedGitPaths.push(relPath, 'index.md');
        }
        commitMessage = `update: ${title}`;
      } else {
        const category: BotMemoryCategory = req.category ?? 'topic';
        const dir = WIKI_PAGE_DIRS[category];
        backup.ensureDir(dir);
        const slug = toMemorySlug(title, 'note-');
        targetRelPath = allocateUniquePagePath(canonicalRoot, category, slug);
        const summary = req.summary !== undefined && sanitizeWikiSingleLine(req.summary)
          ? sanitizeWikiSingleLine(req.summary)
          : deriveSummary(bodyText, title);
        const rendered = renderFormalPageMarkdown({
          title,
          type: category,
          updated: dateStr,
          summary,
          body: bodyText,
        });
        if (Buffer.byteLength(rendered, 'utf8') > BOT_MEMORY_MAX_FILE_BYTES) {
          throw new BotMemoryError(413, 'file_too_large');
        }
        backup.snapshot(targetRelPath);
        backup.snapshot('index.md');
        writeWikiFileSafe(canonicalRoot, targetRelPath, rendered);
        touchedGitPaths.push(targetRelPath, 'index.md');
        commitMessage = `add: ${title}`;
      }

      const rebuilt = rebuildIndexMarkdown(canonicalRoot, {
        maxLines: inspected.config.maxIndexLines,
        maxBytes: inspected.config.maxIndexBytes,
      });
      writeWikiFileSafe(canonicalRoot, 'index.md', rebuilt.content);

      const lint = lintCompiledWiki(canonicalRoot);
      if (!lint.ok) {
        throw new BotMemoryError(409, 'lint_failed', {
          errors: lint.errors.map(parseLintIssue),
        });
      }
    } catch (err) {
      backup.restore();
      throw err;
    }

    const commitRes = await gitCommitExactPaths(canonicalRoot, resolved.homeDir, touchedGitPaths, commitMessage);
    if (!commitRes.ok) {
      backup.restore();
      throw new BotMemoryError(500, commitRes.error);
    }
    return readPageDetailFromDisk(canonicalRoot, targetRelPath);
  });
}

export async function deleteBotMemoryPage(
  appId: string,
  rawPath: unknown,
  rawEtag?: unknown,
  opts?: BotMemoryOptions,
): Promise<{ ok: true; deleted: string }> {
  if (!validateRelativeMemoryPathSyntax(rawPath)) {
    throw new BotMemoryError(400, 'invalid_path');
  }
  const hasEtag = rawEtag !== undefined && rawEtag !== null;
  if (hasEtag && !isValidMemoryEtag(rawEtag)) {
    throw new BotMemoryError(400, 'invalid_etag');
  }

  return withPinnedWikiLock(appId, opts, async ({ resolved, inspected }) => {
    const canonicalRoot = inspected.canonicalRoot;
    const { relPath } = resolveAndVerifyRelativePath(canonicalRoot, rawPath, { mustExist: true });
    const classified = classifyMemoryPath(relPath);
    if (!classified.deletable) {
      throw new BotMemoryError(403, 'protected_page');
    }
    if (hasEtag) {
      const existingRaw = readBoundedRegularFile(
        join(canonicalRoot, ...relPath.split('/')),
        BOT_MEMORY_MAX_FILE_BYTES,
      ).buf.toString('utf8');
      if (sha256Hex(existingRaw) !== (rawEtag as string).toLowerCase()) {
        throw new BotMemoryError(409, 'conflict');
      }
    }

    const beforeLintErrors = classified.kind === 'page' ? lintCompiledWiki(canonicalRoot).errors : [];
    const backup = new WikiBackupTracker(canonicalRoot);
    const touchedGitPaths: string[] = [relPath];
    try {
      backup.snapshot(relPath);
      if (classified.kind === 'page') {
        backup.snapshot('index.md');
      }
      deleteWikiFileSafe(canonicalRoot, relPath);
      if (classified.kind === 'page') {
        const rebuilt = rebuildIndexMarkdown(canonicalRoot, {
          maxLines: inspected.config.maxIndexLines,
          maxBytes: inspected.config.maxIndexBytes,
        });
        writeWikiFileSafe(canonicalRoot, 'index.md', rebuilt.content);
        touchedGitPaths.push('index.md');
        // Reject only newly introduced lint errors (e.g. broken backlinks) so users can still delete broken pages.
        const addedErrors = diffNewLintErrors(beforeLintErrors, lintCompiledWiki(canonicalRoot).errors);
        if (addedErrors.length > 0) {
          throw new BotMemoryError(409, 'lint_failed', {
            errors: addedErrors.map(parseLintIssue),
          });
        }
      }
    } catch (err) {
      backup.restore();
      throw err;
    }

    const commitRes = await gitCommitExactPaths(canonicalRoot, resolved.homeDir, touchedGitPaths, `delete: ${relPath}`);
    if (!commitRes.ok) {
      backup.restore();
      throw new BotMemoryError(500, commitRes.error);
    }
    return { ok: true, deleted: relPath };
  });
}

export async function addBotMemoryNote(
  appId: string,
  rawBody: unknown,
  opts?: BotMemoryOptions,
): Promise<AddBotMemoryNoteResult> {
  if (!isPlainObject(rawBody)) {
    throw new BotMemoryError(400, 'bad_json');
  }
  const req = rawBody as Partial<AddBotMemoryNoteRequest>;
  const title = typeof req.title === 'string' ? sanitizeWikiSingleLine(req.title) : '';
  if (!title) {
    throw new BotMemoryError(400, 'invalid_title');
  }
  const body = typeof req.body === 'string' ? req.body.trim() : '';
  if (!body) {
    throw new BotMemoryError(400, 'invalid_body');
  }
  const kind: WikiInboxKind = req.kind ?? 'topic';
  if (!isInboxKind(kind)) {
    throw new BotMemoryError(400, 'invalid_kind');
  }

  return withPinnedWikiLock(appId, opts, async ({ bot, resolved, globalStatus, inspected }) => {
    const canonicalRoot = inspected.canonicalRoot;
    const rootStat = statSync(canonicalRoot);
    const denyRoots = resolveDenyRoots(bot, resolved, globalStatus);
    if (!denyRoots) {
      throw new BotMemoryError(409, 'deny_roots_unavailable');
    }
    const beforeLintErrors = lintCompiledWiki(canonicalRoot).errors;
    // Cap to 32 chars so core writeWikiInboxNote does not truncate the trailing 8-hex hash.
    const entitySlug = toMemorySlug(title, 'note-', 32);
    let noteRes;
    try {
      noteRes = writeWikiInboxNote(
        canonicalRoot,
        {
          source: 'dashboard',
          entity: entitySlug,
          kind,
          title,
          body,
          createdAt: resolved.now().toISOString(),
        },
        {
          createRoot: false,
          expectedRoot: { canonicalPath: canonicalRoot, dev: rootStat.dev, ino: rootStat.ino },
          validateRoot: (cand) => validateWikiRootCandidate(cand, resolved, denyRoots).ok,
        },
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'wiki_root_changed') throw new BotMemoryError(409, 'configuration_changed');
      if (code === 'wiki_root_denied') throw new BotMemoryError(400, 'wiki_root_denied');
      if (code === 'wiki_root_missing') throw new BotMemoryError(409, 'wiki_root_missing');
      throw new BotMemoryError(400, 'invalid_note');
    }

    const relPath = toPosix(relative(canonicalRoot, noteRes.path));
    const addedErrors = diffNewLintErrors(beforeLintErrors, lintCompiledWiki(canonicalRoot).errors);
    if (addedErrors.length > 0) {
      try { unlinkSync(noteRes.path); } catch { /* best effort */ }
      throw new BotMemoryError(409, 'lint_failed', {
        errors: addedErrors.map(parseLintIssue),
      });
    }
    const commitRes = await gitCommitExactPaths(canonicalRoot, resolved.homeDir, [relPath], `note: ${title}`);
    if (!commitRes.ok) {
      try { unlinkSync(noteRes.path); } catch { /* best effort */ }
      throw new BotMemoryError(500, commitRes.error);
    }
    const entry = buildEntrySummary(relPath, noteRes.path);
    if (!entry) {
      throw new BotMemoryError(500, 'file_unreadable');
    }
    return { ok: true, path: relPath, entry };
  });
}

function mapInboxKindToCategory(kind: unknown): BotMemoryCategory {
  if (isCategory(kind)) return kind;
  if (kind === 'human_feedback' || kind === 'corrected') return 'preference';
  return 'topic';
}

function allocateArchivePath(canonicalRoot: string, filename: string): string {
  const stem = filename.endsWith('.md') ? filename.slice(0, -3) : filename;
  for (let i = 1; i <= MAX_COLLISION_ATTEMPTS; i += 1) {
    const suffix = i === 1 ? '' : `-${i}`;
    const candidate = `inbox/archive/${stem}${suffix}.md`;
    if (!tryLstat(join(canonicalRoot, 'inbox', 'archive', `${stem}${suffix}.md`))) {
      return candidate;
    }
  }
  return `inbox/archive/${stem}-${randomBytes(4).toString('hex')}.md`;
}

export async function compileBotMemory(
  appId: string,
  opts?: BotMemoryOptions,
): Promise<CompileBotMemoryResult> {
  return withPinnedWikiLock(appId, opts, async ({ bot, resolved, globalStatus, inspected }) => {
    const canonicalRoot = inspected.canonicalRoot;
    const now = resolved.now();
    const compiledAt = now.toISOString();
    const dateStr = formatUtcDate(now);
    const state = readBotMemoryState(resolved.stateDir, appId);
    const processedInboxSet = new Set(state.processedInbox);
    const processedTraceSet = new Set(state.processedTraces);
    const traceState = resolveTraceState(bot, resolved.homeDir);

    const pendingInboxFiles: Array<{ relPath: string; absPath: string; raw: string; key: string }> = [];
    for (const file of collectMarkdownFilesUnder(canonicalRoot, 'inbox', {
      excludeInboxArchive: true,
      excludeInboxReadme: true,
    })) {
      const raw = readBoundedRegularFile(file.absPath, BOT_MEMORY_MAX_FILE_BYTES).buf.toString('utf8');
      const key = inboxItemKey(file.relPath, raw);
      if (processedInboxSet.has(key)) continue;
      pendingInboxFiles.push({ ...file, raw, key });
    }

    const traceSources = collectFormalPageTraceSources(inspected.canonicalRoot);
  for (const s of traceSources) processedTraceSet.add(s);
  const pendingTraces = await collectPendingTraces(appId, bot, resolved, traceState, processedTraceSet);

    // Re-verify binding and canonical wiki root after async trace scan before mutating disk.
    assertBotCurrent(appId, bot, resolved);
    const postScanGlobal = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
    const postScanInspected = requireValidWikiForOperation(bot, resolved, postScanGlobal);
    if (!sameCanonicalWikiPath(postScanInspected.canonicalRoot, canonicalRoot)) {
      throw new BotMemoryError(409, 'configuration_changed');
    }

    if (pendingInboxFiles.length === 0 && pendingTraces.length === 0) {
      const overview = await buildOverview(appId, bot, resolved, globalStatus, state);
      return {
        ok: true,
        changed: false,
        processedInbox: 0,
        processedTraces: 0,
        touchedPages: [],
        commitSha: null,
        compiledAt,
        overview,
      };
    }

    const backup = new WikiBackupTracker(canonicalRoot);
    const touchedPageSet = new Set<string>();
    const touchedGitSet = new Set<string>();
    const newlyProcessedInbox: string[] = [];
    const newlyProcessedTraces: string[] = [];
    let lastLintWarnings = 0;
    let finalTouchedPages: string[] = [];

    const mergeItemIntoPage = (item: {
      title: string;
      category: BotMemoryCategory;
      lines: string[];
      sourceRef: string;
    }): void => {
      if (item.lines.length === 0) return;
      const cleanTitle = sanitizeCompiledText(sanitizeWikiSingleLine(item.title)) || '未命名记忆';
      const dir = WIKI_PAGE_DIRS[item.category];
      backup.ensureDir(dir);
      const slug = toMemorySlug(cleanTitle, 'note-');
      const relPath = `${dir}/${slug}.md`;
      const absPath = join(canonicalRoot, dir, `${slug}.md`);
      const excerpt = item.lines.join('\n').trim();
      if (!excerpt) return;

      backup.snapshot(relPath);
      const existingStat = tryLstat(absPath);
      if (existingStat && existingStat.isFile() && !existingStat.isSymbolicLink()) {
        const existingRaw = readBoundedRegularFile(absPath, BOT_MEMORY_MAX_FILE_BYTES).buf.toString('utf8');
        const parsed = parseWikiFrontmatter(existingRaw);
        const fm = parsed.ok ? parsed.data : undefined;
        const keptTitle = sanitizeWikiSingleLine(fm?.title) || cleanTitle;
        const keptSummary = sanitizeWikiSingleLine(fm?.summary) || deriveSummary(parsed.ok ? parsed.body : existingRaw, keptTitle);
        const keptSources = extractValidSources(fm) ?? [];
        const keptBody = (parsed.ok ? parsed.body : existingRaw).replace(/\r\n?/g, '\n').replace(/\s+$/, '');
        const nextBody = `${keptBody}\n\n### ${dateStr} · ${cleanTitle}\n\n${excerpt}\n`;
        const rendered = renderFormalPageMarkdown({
          title: keptTitle,
          type: item.category,
          updated: dateStr,
          summary: keptSummary,
          sources: [...keptSources, item.sourceRef],
          body: nextBody,
        });
        if (Buffer.byteLength(rendered, 'utf8') > BOT_MEMORY_MAX_FILE_BYTES) {
          throw new BotMemoryError(413, 'file_too_large');
        }
        writeWikiFileSafe(canonicalRoot, relPath, rendered);
      } else {
        const body = `# ${cleanTitle}\n\n${excerpt}\n`;
        const summary = deriveSummary(excerpt, cleanTitle);
        const rendered = renderFormalPageMarkdown({
          title: cleanTitle,
          type: item.category,
          updated: dateStr,
          summary,
          sources: [item.sourceRef],
          body,
        });
        if (Buffer.byteLength(rendered, 'utf8') > BOT_MEMORY_MAX_FILE_BYTES) {
          throw new BotMemoryError(413, 'file_too_large');
        }
        writeWikiFileSafe(canonicalRoot, relPath, rendered);
      }
      touchedPageSet.add(relPath);
      touchedGitSet.add(relPath);
    };

    try {
      for (const file of pendingInboxFiles) {
        const raw = file.raw;
        const parsed = parseWikiFrontmatter(raw);
        const fm = parsed.ok ? parsed.data : undefined;
        const stem = basename(file.relPath, '.md');
        const title = sanitizeWikiSingleLine(fm?.title) || extractFirstHeading(parsed.ok ? parsed.body : raw) || stem;
        const category = mapInboxKindToCategory(fm?.kind);
        const bodySource = parsed.ok ? parsed.body : raw;
        const lines = compactLinesForCompile(bodySource, title);
        const sourceRef = sanitizeSourceRef(`inbox:${stem}`);

        mergeItemIntoPage({ title, category, lines, sourceRef });

        backup.ensureDir('inbox/archive');
        const archiveRel = allocateArchivePath(canonicalRoot, basename(file.relPath));
        backup.snapshot(file.relPath);
        backup.snapshot(archiveRel);
        const archiveAbs = join(canonicalRoot, ...archiveRel.split('/'));
        const archivedRaw = sanitizeCompiledText(
          rewriteArchivedInboxRelativeLinks(canonicalRoot, file.relPath, raw),
        );
        if (archivedRaw === raw) {
          renameSync(file.absPath, archiveAbs);
        } else {
          writeWikiFileSafe(canonicalRoot, archiveRel, archivedRaw);
          unlinkSync(file.absPath);
        }
        touchedGitSet.add(file.relPath);
        touchedGitSet.add(archiveRel);
        newlyProcessedInbox.push(file.key);
      }

      for (const trace of pendingTraces) {
        const lines = compactLinesForCompile(trace.lines.join('\n'), trace.title);
        const sourceRef = `trace:${sanitizeSourceRef(trace.traceKey)}`;
        mergeItemIntoPage({
          title: trace.title,
          category: 'topic',
          lines,
          sourceRef,
        });
        newlyProcessedTraces.push(trace.traceKey);
      }

      const rebuilt = rebuildIndexMarkdown(canonicalRoot, {
        maxLines: inspected.config.maxIndexLines,
        maxBytes: inspected.config.maxIndexBytes,
      });
      backup.snapshot('index.md');
      writeWikiFileSafe(canonicalRoot, 'index.md', rebuilt.content);
      touchedGitSet.add('index.md');

      const touchedPages = [...touchedPageSet].sort(compareAscii);
      const pageRefs = touchedPages.map((p) => `\`${p}\``).join(', ');
      const logSummary = [
        `Compiled ${newlyProcessedInbox.length} inbox note(s) and ${newlyProcessedTraces.length} trace(s)`,
        touchedPages.length > 0 ? `into ${pageRefs}` : '(no page updates)',
        rebuilt.truncated ? '(index truncated to budget)' : '',
      ].filter(Boolean).join(' ') + '.';

      backup.snapshot('log.md');
      writeWikiFileSafe(canonicalRoot, 'log.md', appendLogEntry(canonicalRoot, dateStr, logSummary));
      touchedGitSet.add('log.md');

      const lint = lintCompiledWiki(canonicalRoot);
      if (!lint.ok) {
        throw new BotMemoryError(409, 'lint_failed', {
          errors: lint.errors.map(parseLintIssue),
        });
      }
      lastLintWarnings = lint.warnings.length;
      finalTouchedPages = touchedPages;
    } catch (err) {
      backup.restore();
      throw err;
    }

    const commitRes = await gitCommitExactPaths(
      canonicalRoot,
      resolved.homeDir,
      [...touchedGitSet].sort(compareAscii),
      `compile: ${newlyProcessedInbox.length} notes, ${newlyProcessedTraces.length} traces`,
    );
    if (!commitRes.ok) {
      backup.restore();
      throw new BotMemoryError(500, commitRes.error);
    }
    const commitSha = commitRes.sha;

    const nextState = await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
      // Do not pollute another wiki root's state if the bot switched roots while committing.
      assertBotCurrent(appId, bot, resolved);
      const stateGlobal = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
      const stateInspected = inspectEffectiveWiki(bot, resolved, stateGlobal);
      if (!stateInspected.valid || !sameCanonicalWikiPath(stateInspected.canonicalRoot, canonicalRoot)) {
        throw new BotMemoryError(409, 'configuration_changed');
      }
      fresh.processedInbox.push(...newlyProcessedInbox);
      fresh.processedTraces.push(...newlyProcessedTraces);
      fresh.lastCompiledAt = compiledAt;
      fresh.lastLint = { status: 'pass', warnings: lastLintWarnings, errors: 0 };
    });

    const overview = await buildOverview(appId, bot, resolved, globalStatus, nextState);
    return {
      ok: true,
      changed: finalTouchedPages.length > 0 || newlyProcessedInbox.length > 0 || newlyProcessedTraces.length > 0,
      processedInbox: newlyProcessedInbox.length,
      processedTraces: newlyProcessedTraces.length,
      touchedPages: finalTouchedPages,
      commitSha,
      compiledAt,
      overview,
    };
  });
}

export async function updateBotMemorySettings(
  appId: string,
  rawBody: unknown,
  opts?: BotMemoryOptions,
): Promise<UpdateBotMemorySettingsResult> {
  if (!isPlainObject(rawBody)) {
    throw new BotMemoryError(400, 'bad_json');
  }
  const req = rawBody as UpdateBotMemorySettingsRequest;
  const hasAutoCompile = Object.prototype.hasOwnProperty.call(req, 'autoCompile') && req.autoCompile !== undefined;
  const hasTraceIncludePrivate = Object.prototype.hasOwnProperty.call(req, 'traceIncludePrivate') && req.traceIncludePrivate !== undefined;
  const hasCompiledWiki = Object.prototype.hasOwnProperty.call(req, 'compiledWiki') && req.compiledWiki !== undefined;

  if (hasAutoCompile) {
    if (!isPlainObject(req.autoCompile) || typeof req.autoCompile.enabled !== 'boolean') {
      throw new BotMemoryError(400, 'invalid_settings');
    }
    if (req.autoCompile.intervalMinutes !== undefined) {
      const iv = req.autoCompile.intervalMinutes;
      if (
        typeof iv !== 'number'
        || !Number.isFinite(iv)
        || !Number.isInteger(iv)
        || iv < BOT_MEMORY_MIN_INTERVAL_MINUTES
        || iv > BOT_MEMORY_MAX_INTERVAL_MINUTES
      ) {
        throw new BotMemoryError(400, 'invalid_interval');
      }
    }
  }
  if (hasTraceIncludePrivate && typeof req.traceIncludePrivate !== 'boolean') {
    throw new BotMemoryError(400, 'invalid_trace_include_private');
  }

  let normalizedWiki: CompiledWikiConfig | null | undefined;
  if (hasCompiledWiki) {
    if (req.compiledWiki === null) {
      normalizedWiki = null;
    } else {
      const parsed = normalizeCompiledWikiConfig(req.compiledWiki, { strictBounds: true });
      if (!parsed) {
        throw new BotMemoryError(400, 'invalid_compiled_wiki');
      }
      if (hasDotGitSegment(parsed.root)) {
        throw new BotMemoryError(400, 'wiki_root_denied');
      }
      normalizedWiki = parsed;
    }
  }

  const resolved = resolveOptions(opts);
  const initialBot = getRegisteredBotOrThrow(appId);
  assertBotCurrent(appId, initialBot, resolved);

  if (hasTraceIncludePrivate && !isTraceSupported(initialBot)) {
    throw new BotMemoryError(400, 'trace_not_supported');
  }

  const runUpdate = async (): Promise<UpdateBotMemorySettingsResult> => {
    assertBotCurrent(appId, initialBot, resolved);
    const globalStatus = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });

    if (normalizedWiki !== undefined && normalizedWiki !== null) {
      if (globalStatus.status === 'unreadable') {
        throw new BotMemoryError(409, 'global_config_unreadable');
      }
      const denyRoots = resolveDenyRoots(initialBot, resolved, globalStatus);
      if (!denyRoots) {
        throw new BotMemoryError(409, 'deny_roots_unavailable');
      }
      const rootCheck = validateWikiRootCandidate(normalizedWiki.root, resolved, denyRoots);
      if (!rootCheck.ok) {
        throw new BotMemoryError(400, rootCheck.code);
      }
      const st = tryLstat(rootCheck.expandedRoot);
      if (st?.isSymbolicLink()) {
        throw new BotMemoryError(400, 'wiki_root_denied');
      }
      if (st && !st.isDirectory()) {
        throw new BotMemoryError(400, 'wiki_root_not_directory');
      }
      const reserved = collectOtherBotsReservedPaths(appId, resolved.homeDir, resolved.loadedBotsConfigPath);
      if (reserved.some((r) => pathsOverlap(r, rootCheck.canonicalRoot))) {
        throw new BotMemoryError(409, 'wiki_dir_conflict');
      }
    }

    const priorTraceIncludePrivate = initialBot.defaultOncall?.traceIncludePrivate;
    let wroteTracePrivate = false;
    if (hasTraceIncludePrivate) {
      const traceDir = initialBot.defaultOncall?.traceDir?.trim() ?? '';
      const savedDays = initialBot.defaultOncall?.traceRetentionDays;
      const days = traceDir && typeof savedDays === 'number' && VALID_RETENTION_DAYS.has(savedDays) ? savedDays : 0;
      let bindingLost = false;
      const currentGuard = () => {
        try {
          assertBotCurrent(appId, initialBot, resolved);
          return true;
        } catch {
          bindingLost = true;
          return false;
        }
      };
      try {
        await setOncallTraceSettings(
          appId,
          traceDir,
          days,
          currentGuard,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          req.traceIncludePrivate,
        );
        wroteTracePrivate = true;
      } catch (err) {
        if (bindingLost) throw new BotMemoryError(409, 'configuration_changed');
        throw mapOncallStoreError(err);
      }
    }

    if (hasCompiledWiki) {
      const writeRes = await updateBotCompiledWikiConfig(appId, normalizedWiki ?? null, {
        homeDir: resolved.homeDir,
        dataDir: resolved.dataDir,
        loadedBotsConfigPath: resolved.loadedBotsConfigPath,
        protectedMcpCapabilities: globalStatus.protectedMcpCapabilities ?? {},
        extraDenyRoots: resolved.extraDenyRoots,
      });
      if (!writeRes.ok) {
        if (wroteTracePrivate && typeof priorTraceIncludePrivate === 'boolean') {
          try {
            const traceDir = initialBot.defaultOncall?.traceDir?.trim() ?? '';
            const savedDays = initialBot.defaultOncall?.traceRetentionDays;
            const days = traceDir && typeof savedDays === 'number' && VALID_RETENTION_DAYS.has(savedDays) ? savedDays : 0;
            await setOncallTraceSettings(
              appId, traceDir, days, () => true,
              undefined, undefined, undefined, undefined, undefined, undefined, priorTraceIncludePrivate,
            );
          } catch (rollbackErr) {
            logger.warn(`[bot-memory] failed to restore traceIncludePrivate: ${String(rollbackErr)}`);
          }
        }
        throw new BotMemoryError(
          writeRes.reason === 'bot_not_registered' ? 404 : 400,
          writeRes.reason,
        );
      }
    }

    let state = readBotMemoryState(resolved.stateDir, appId);
    if (hasAutoCompile && req.autoCompile) {
      state = {
        ...state,
        autoCompile: {
          enabled: req.autoCompile.enabled,
          intervalMinutes: req.autoCompile.intervalMinutes ?? state.autoCompile.intervalMinutes,
        },
      };
      writeBotMemoryState(resolved.stateDir, appId, state);
    }

    const overview = await buildOverview(appId, initialBot, resolved, globalStatus, state);
    return {
      ...overview,
      compiledWiki: initialBot.compiledWiki ?? null,
    };
  };

  if (normalizedWiki !== undefined && normalizedWiki !== null) {
    return withQueuedLock(resolved.stateDir, 'bot-memory-alloc', resolved.lockWaitMs, () =>
      withQueuedLock(resolved.stateDir, stateLockStem(appId), resolved.lockWaitMs, runUpdate),
    );
  }
  return withQueuedLock(
    resolved.stateDir,
    stateLockStem(appId),
    resolved.lockWaitMs,
    runUpdate,
  );
}

export async function lintBotMemory(
  appId: string,
  opts?: BotMemoryOptions,
): Promise<LintBotMemoryResult> {
  return withPinnedWikiLock(appId, opts, async ({ resolved, inspected }) => {
    const report = lintCompiledWiki(inspected.canonicalRoot);
    const errors = report.errors.map(parseLintIssue);
    const warnings = report.warnings.map(parseLintIssue);
    await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (state) => {
      state.lastLint = {
        status: report.ok ? 'pass' : 'fail',
        warnings: warnings.length,
        errors: errors.length,
      };
    });
    return {
      ok: true,
      passed: report.ok,
      errors,
      warnings,
      indexLines: report.stats.indexLines,
      indexMaxLines: inspected.config.maxIndexLines ?? WIKI_L1_DEFAULT_MAX_LINES,
    };
  });
}

export async function getBotMemoryHistory(
  appId: string,
  opts?: BotMemoryOptions,
): Promise<BotMemoryHistoryResult> {
  const resolved = resolveOptions(opts);
  const bot = getRegisteredBotOrThrow(appId);
  assertBotCurrent(appId, bot, resolved);
  const globalStatus = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
  const inspected = requireValidWikiForOperation(bot, resolved, globalStatus);

  if (!(await hasOwnGitRepo(inspected.canonicalRoot, resolved.homeDir))) {
    return { ok: true, commits: [] };
  }
  if (!(await hasGitHead(inspected.canonicalRoot, resolved.homeDir))) {
    return { ok: true, commits: [] };
  }
  const log = await execGitText(inspected.canonicalRoot, resolved.homeDir, [
    'log',
    '-n',
    '30',
    '--format=%H%x1f%h%x1f%s%x1f%aI',
  ]);
  if (!log.ok) {
    return { ok: true, commits: [] };
  }
  const commits: BotMemoryHistoryResult['commits'] = [];
  for (const line of log.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [sha, shortSha, message, date] = line.split('\x1f');
    if (!sha || !shortSha || !date) continue;
    commits.push({ sha, shortSha, message: message ?? '', date });
  }
  return { ok: true, commits };
}

function validateGitTreeRelPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || CONTROL_CHAR_RE.test(relPath)) {
    return false;
  }
  const segs = relPath.split('/');
  return !segs.some((s) => s.length === 0 || s === '.' || s === '..' || isDotGitSegment(s));
}

export async function rollbackBotMemory(
  appId: string,
  rawBody: unknown,
  opts?: BotMemoryOptions,
): Promise<RollbackBotMemoryResult> {
  if (!isPlainObject(rawBody)) {
    throw new BotMemoryError(400, 'bad_json');
  }
  const sha = typeof rawBody.sha === 'string' ? rawBody.sha.trim() : '';
  if (!GIT_SHA_RE.test(sha)) {
    throw new BotMemoryError(400, 'invalid_sha');
  }

  return withPinnedWikiLock(appId, opts, async ({ bot, resolved, globalStatus, inspected }) => {
    const canonicalRoot = inspected.canonicalRoot;
    if (!(await hasOwnGitRepo(canonicalRoot, resolved.homeDir)) || !(await hasGitHead(canonicalRoot, resolved.homeDir))) {
      throw new BotMemoryError(409, 'git_unavailable');
    }
    const verified = await execGitText(canonicalRoot, resolved.homeDir, ['rev-parse', '--verify', `${sha}^{commit}`]);
    if (!verified.ok) {
      throw new BotMemoryError(404, 'commit_not_found');
    }
    const restoredSha = verified.stdout.trim();
    const headRes = await execGitText(canonicalRoot, resolved.homeDir, ['rev-parse', 'HEAD']);
    if (!headRes.ok) {
      throw new BotMemoryError(409, 'git_unavailable');
    }
    const currentHead = headRes.stdout.trim();

    const targetTree = await execGitText(canonicalRoot, resolved.homeDir, ['ls-tree', '-r', '-z', restoredSha]);
    const headTree = await execGitText(canonicalRoot, resolved.homeDir, ['ls-tree', '-r', '-z', 'HEAD']);
    if (!targetTree.ok || !headTree.ok) {
      throw new BotMemoryError(500, 'git_read_failed');
    }

    const parseTree = (raw: string): Map<string, string> => {
      const map = new Map<string, string>();
      for (const entry of raw.split('\0')) {
        if (!entry) continue;
        const tabIdx = entry.indexOf('\t');
        if (tabIdx <= 0) continue;
        const meta = entry.slice(0, tabIdx);
        const relPath = entry.slice(tabIdx + 1);
        const mode = meta.split(' ')[0] ?? '';
        map.set(relPath, mode);
      }
      return map;
    };

    const targetFiles = parseTree(targetTree.stdout);
    const headFiles = parseTree(headTree.stdout);

    if (!targetFiles.has('index.md')) {
      throw new BotMemoryError(400, 'invalid_commit_tree');
    }
    for (const [relPath, mode] of targetFiles.entries()) {
      if (mode !== '100644' && mode !== '100755') {
        throw new BotMemoryError(400, 'invalid_commit_tree');
      }
      if (!validateGitTreeRelPath(relPath)) {
        throw new BotMemoryError(400, 'invalid_commit_tree');
      }
    }
    for (const relPath of headFiles.keys()) {
      if (!validateGitTreeRelPath(relPath)) {
        throw new BotMemoryError(400, 'invalid_commit_tree');
      }
    }

    const backup = new WikiBackupTracker(canonicalRoot);
    const touchedPaths: string[] = [];
    try {
      for (const relPath of targetFiles.keys()) {
        const blob = await execGitBuffer(canonicalRoot, resolved.homeDir, ['show', `${restoredSha}:${relPath}`]);
        if (!blob.ok) {
          throw new BotMemoryError(500, 'git_read_failed');
        }
        if (blob.stdout.byteLength > BOT_MEMORY_MAX_FILE_BYTES * 2) {
          throw new BotMemoryError(413, 'file_too_large');
        }
        const parentRel = toPosix(dirname(relPath));
        if (parentRel && parentRel !== '.') {
          backup.ensureDir(parentRel);
        }
        backup.snapshot(relPath);
        const abs = join(canonicalRoot, ...relPath.split('/'));
        const cur = tryLstat(abs);
        if (cur?.isSymbolicLink()) {
          throw new BotMemoryError(400, 'invalid_path');
        }
        atomicWriteFileSync(abs, blob.stdout, { mode: 0o644, followTargetSymlink: false });
        touchedPaths.push(relPath);
      }

      for (const relPath of headFiles.keys()) {
        if (targetFiles.has(relPath)) continue;
        backup.snapshot(relPath);
        const abs = join(canonicalRoot, ...relPath.split('/'));
        const cur = tryLstat(abs);
        if (cur) {
          if (cur.isSymbolicLink() || !cur.isFile()) {
            throw new BotMemoryError(400, 'invalid_path');
          }
          unlinkSync(abs);
          touchedPaths.push(relPath);
        }
      }
    } catch (err) {
      backup.restore();
      throw err;
    }

    const shortSha = restoredSha.slice(0, 7);
    const commitRes = await gitCommitExactPaths(
      canonicalRoot,
      resolved.homeDir,
      touchedPaths,
      `rollback: restore ${shortSha}`,
    );
    if (!commitRes.ok) {
      backup.restore();
      throw new BotMemoryError(500, commitRes.error);
    }
    const newCommitSha = commitRes.sha ?? currentHead;

    // Reconcile state so restored inbox notes and rolled-back traces can be seen and compiled again.
    const activeInboxKeys = new Set<string>();
    for (const file of collectMarkdownFilesUnder(canonicalRoot, 'inbox', {
      excludeInboxArchive: true,
      excludeInboxReadme: true,
    })) {
      try {
        const raw = readBoundedRegularFile(file.absPath, BOT_MEMORY_MAX_FILE_BYTES).buf.toString('utf8');
        activeInboxKeys.add(inboxItemKey(file.relPath, raw));
      } catch {
        // Ignore unreadable/oversized files.
      }
    }
    const retainedTraceSources = collectFormalPageTraceSources(canonicalRoot);
    const nextState = await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
      if (activeInboxKeys.size > 0) {
        fresh.processedInbox = fresh.processedInbox.filter((k) => !activeInboxKeys.has(k));
      }
      fresh.processedTraces = fresh.processedTraces.filter((k) =>
        retainedTraceSources.has(k) || retainedTraceSources.has(sanitizeSourceRef(k)),
      );
    });

    const overview = await buildOverview(appId, bot, resolved, globalStatus, nextState);
    return {
      ok: true,
      restoredSha,
      newCommitSha,
      overview,
    };
  });
}

export interface BotMemorySchedulerOptions {
  getAppId: () => string;
  getDataDir: () => string;
  getHomeDir?: () => string;
  stateDir?: string;
  listSessions?: () => Parameters<typeof readOncallTraces>[1];
  pollIntervalMs?: number;
  now?: () => Date;
  onCompileError?: (err: unknown) => void;
}

export interface BotMemorySchedulerHandle {
  stop: () => void;
  tick: () => Promise<void>;
}

/**
 * Periodic unref'd auto-compiler bound to a single daemon's `cachedLarkAppId`.
 * Polls every 60s by default; skips when disabled, interval has not elapsed,
 * no pending inbox/trace items exist, or another compile is already in flight.
 */
export function startBotMemoryScheduler(opts: BotMemorySchedulerOptions): BotMemorySchedulerHandle {
  let stopped = false;
  let inFlight = false;
  let consecutiveFailures = 0;
  let nextAllowedAfterFailureMs = 0;
  const nowFn = opts.now ?? (() => new Date());

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    const nowMs = nowFn().getTime();
    if (nowMs < nextAllowedAfterFailureMs) return;
    const appId = opts.getAppId();
    if (!appId) return;

    let botCfg: BotConfig;
    try {
      botCfg = getBot(appId).config;
    } catch {
      return;
    }
    if (botCfg.apiOnly) return;

    const homeDir = resolve(opts.getHomeDir?.() ?? homedir());
    const dataDir = resolve(opts.getDataDir());
    const stateDir = resolve(opts.stateDir ?? resolveBotMemoryStateDir(dataDir, homeDir));
    const state = readBotMemoryState(stateDir, appId);
    if (!state.autoCompile.enabled) return;

    if (state.lastCompiledAt) {
      const lastMs = Date.parse(state.lastCompiledAt);
      if (Number.isFinite(lastMs) && nowMs - lastMs < state.autoCompile.intervalMinutes * 60_000) {
        return;
      }
    }

    const current = (): boolean => {
      if (stopped || opts.getAppId() !== appId) return false;
      try {
        return getBot(appId).config === botCfg;
      } catch {
        return false;
      }
    };

    const callOpts: BotMemoryOptions = {
      homeDir,
      dataDir,
      stateDir,
      current,
      listSessions: opts.listSessions,
      now: nowFn,
    };

    inFlight = true;
    try {
      const overview = await getBotMemoryOverview(appId, callOpts);
      if (!overview.enabled || (overview.stats.inboxCount === 0 && overview.stats.pendingTraceCount === 0)) {
        consecutiveFailures = 0;
        nextAllowedAfterFailureMs = 0;
        return;
      }
      if (!current()) return;
      await compileBotMemory(appId, callOpts);
      consecutiveFailures = 0;
      nextAllowedAfterFailureMs = 0;
    } catch (err) {
      consecutiveFailures += 1;
      const backoffMinutes = Math.min(60, 2 ** (consecutiveFailures - 1));
      nextAllowedAfterFailureMs = nowFn().getTime() + backoffMinutes * 60_000;
      logger.warn(`[bot-memory] scheduled compile skipped/failed: ${err instanceof Error ? err.message : String(err)}`);
      opts.onCompileError?.(err);
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  timer.unref?.();

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    tick,
  };
}
