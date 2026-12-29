import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  getBot,
  getLoadedConfigPath,
  getStrictOwnerOpenId,
  loadBotConfigs,
  type BotConfig,
  type BotDefaultOncall,
} from '../bot-registry.js';
import { config } from '../config.js';
import { resolveBotsConfigFile } from '../core/config-dir.js';
import { normalizeTraceFollowup } from '../core/oncall-trace-followup.js';
import { sanitizeWikiSingleLine } from '../core/wiki/inbox-format.js';
import {
  extractWikiFrontmatterV2Fields,
  formatWikiStatusPrefix,
  initCompiledWiki,
  lintCompiledWiki,
  normalizeCompiledWikiConfig,
  renderWikiInboxNote,
  renderWikiL1Index,
  validateCompiledWikiHostRoot,
  writeWikiInboxNote,
  WIKI_INBOX_KINDS,
  WIKI_INBOX_MAX_LINES,
  WIKI_L1_HARD_MAX_BYTES,
  WIKI_L1_HARD_MAX_LINES,
  WIKI_TEMPLATES,
  type CompiledWikiConfig,
  type WikiFrontmatterV2Fields,
  type WikiInboxKind,
  type WikiPageStatus,
  type WikiTemplateId,
} from '../core/wiki/index.js';
import {
  parseWikiFrontmatter,
  type DetailedWikiLintReport,
  type WikiLintIssueDetail,
} from '../core/wiki/linter.js';
import { canonicalWikiRealpath, sameCanonicalWikiPath } from '../core/wiki/store.js';
import { buildWikiTemplateBundle } from '../core/wiki/templates.js';
import {
  countWikiLines,
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_L1_DEFAULT_MAX_LINES,
  WIKI_PAGE_DIRS,
  WIKI_PAGE_TYPES,
} from '../core/wiki/types.js';
import { normalizeBrand } from '../im/lark/lark-hosts.js';
import { BOT_MEMORY_DEFAULT_EXTRACTION_RULES, BOT_MEMORY_MAX_EXTRACTION_RULE_BYTES,
  readMemoryExtractionRules, writeMemoryExtractionRules } from './bot-memory-rules.js';
import { addedMemoryLines, readMemoryRejections, writeMemoryRejections, type MemoryRejection, type MemorySuppression } from './bot-memory-rejections.js';
import { readOwnerNoteRecords, writeOwnerNoteRecords } from './bot-memory-owner-notes.js';
import {
  applyMemoryProgressUpdates,
  excludeIgnoredMemoryTurns,
  finalizeMemoryProgress,
  hasNewMemoryTurn,
  migrateLegacyMemoryBoundary,
  migrateLegacyMemoryHistory,
  memoryProgressHasPending,
  parseMemoryProgressUpdates,
  parseMemoryTraceTurns,
  readMemoryProgress,
  selectMemoryTraceBatch,
  splitMemoryTraceTurns,
  writeMemoryProgress,
  type MemoryProgressEntry,
  type MemoryProgressUpdate,
  type MemoryTurnCursor,
  type MemoryTraceTurns,
} from './bot-memory-progress.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';
import { FileLockTimeoutError, withFileLock } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import {
  applyTraceScopePatch,
  hasInvalidTraceScope,
  hasTraceRecordingConfigured,
  resolveEffectiveTraceScope,
  validateTraceGroupNameRegex,
  validateTraceScopePatchTypes,
} from '../utils/trace-group-regex.js';
import { hostLocalTimeZone, isValidTimeZone, zonedDateParts } from '../utils/timezone.js';
import {
  notifyBotCompiledWikiChanged,
  readGlobalCompiledWikiStatus,
  registerBotCompiledWikiTransitionWrapper,
  resolveDashboardCompiledWikiHostDenyRoots,
  updateBotCompiledWikiConfig,
  type GlobalCompiledWikiStatus,
} from './compiled-wiki-config-store.js';
import { rmwBotEntry } from './config-store.js';
import { registerOncallTraceSettingsCoordinator } from './oncall-store.js';
import {
  resolveOncallTraceLockTarget,
  resolveOncallTraceMode,
  validateOncallTraceDir,
  withOncallTraceLocks,
  type OncallTraceMeta,
} from './oncall-trace.js';
import { readOncallTraces, type TraceList } from './oncall-trace-view.js';
import {
  ProtectedResultStore,
  registerProtectedResultBeginObserver,
} from './protected-result-store.js';
import {
  abortBotMemoryCompile,
  getActiveBotMemoryCompileStateDir,
  getBotMemoryCompileJobState,
  getMemoryFixedRules,
  getBotMemoryPersistFailure,
  inspectBotMemoryCompilerAvailability,
  resolveBotMemoryAnalyzer,
  triggerBotMemoryCompile,
  waitForBotMemoryAbortOrCommitSettlement,
  type BotMemoryAnalyzerFactory,
  type BotMemoryCompileJobState,
  type BotMemoryCompilerAvailability,
  type BotMemoryCompilerStatus,
  type BotMemoryCompileSummary,
  type BotMemoryTracePolicySnapshot,
  type CompileBotMemoryAcceptedResult,
  type CompileBotMemoryResult,
  type CompileBotMemorySyncResult,
  type PendingTraceCandidate,
  type PendingTraceMaterial,
  type TraceFileFingerprint,
  type TraceSessionSnapshot,
  type TriggerBotMemoryCompileOptions,
} from './bot-memory-compiler.js';

export {
  abortBotMemoryCompile,
  getBotMemoryCompileJobState,
  inspectBotMemoryCompilerAvailability,
  resolveBotMemoryAnalyzer,
  triggerBotMemoryCompile,
  waitForBotMemoryAbortOrCommitSettlement,
  type BotMemoryAnalyzerFactory,
  type BotMemoryCompileJobState,
  type BotMemoryCompilerAvailability,
  type BotMemoryCompilerStatus,
  type BotMemoryCompileSummary,
  type CompileBotMemoryAcceptedResult,
  type CompileBotMemoryResult,
  type CompileBotMemorySyncResult,
  type TriggerBotMemoryCompileOptions,
};

export type BotMemoryCategory = 'topic' | 'preference' | 'decision' | 'entity' | 'pattern';
export type BotMemoryEntryKind = 'page' | 'inbox' | 'meta';
export type BotMemorySource = 'bot' | 'global' | 'none';
export type BotMemoryScheduleMode = 'daily' | 'weekly' | 'interval';
export type BotMemoryApprovalMode = 'manual' | 'auto';

export interface BotMemoryAutoCompileConfig {
  enabled: boolean;
  /** 调度模式：按天 / 按周 / 按间隔；默认 'daily' */
  scheduleMode: BotMemoryScheduleMode;
  /** 'HH:MM'，daily/weekly 模式使用，默认 '22:00' */
  time: string;
  /** 0=周日 .. 6=周六，weekly 模式使用（去重升序），默认 [1, 3, 5] */
  weekdays?: number[];
  /** IANA 时区，默认本机时区 */
  timezone: string;
  /** 允许范围：15–1440，默认 60（interval 模式使用） */
  intervalMinutes: number;
  /** 审批模式：默认 'manual'（需人工确认） */
  approvalMode: BotMemoryApprovalMode;
}

export type BotMemoryProposalStatus = 'pending' | 'applied' | 'rejected' | 'conflict';
// `skip` is retained only for previously sent cards and saved choices.
export type BotMemoryProposalChoice = 'write' | 'skip' | 'never';

export interface BotMemoryProposalChange {
  action: 'create' | 'update';
  path: string;
  category: BotMemoryCategory;
  title: string;
  summary: string;
  beforeSummary?: string;
  sources: string[];
  sourceTraceSessionIds?: string[];
  sourceInboxPaths?: string[];
  /** create 时为 '' */
  beforeBody: string;
  afterBody: string;
  /** update 时为磁盘当前页面 etag；create 时为 null */
  beforeEtag: string | null;
  /** 精简行级 diff（+/- 前缀，限 2000 字符） */
  diffPreview: string;
  addedLines: number;
  removedLines: number;
}

export interface BotMemoryProposal {
  id: string;
  /** 16 字节随机 hex，用于飞书卡片回调防伪 */
  nonce: string;
  /** 固定创建时的 canonicalRoot */
  wikiRoot: string;
  createdAt: string;
  trigger: 'manual' | 'scheduled';
  status: BotMemoryProposalStatus;
  resolvedAt?: string;
  /** 'dashboard' | 'lark:<openId>' */
  resolvedBy?: string;
  commitSha?: string | null;
  error?: string;
  conflictPaths?: string[];
  cardMessageId?: string;
  ownerOpenId?: string;
  processedInboxPaths: string[];
  processedTraceSessionIds: string[];
  skippedTraceSessionIds: string[];
  /** 内部精确去重键（兼容 open 会话的 @tN 键，避免重复触发） */
  processedInboxKeys?: string[];
  skippedInboxKeys?: string[];
  processedTraceKeys?: string[];
  skippedTraceKeys?: string[];
  memoryProgress?: MemoryProgressUpdate[];
  changes: BotMemoryProposalChange[];
  suppressed?: MemorySuppression[];
  submittedChoices?: BotMemoryProposalChoice[];
  submittedAt?: string;
  submittedBy?: string;
  rejectionsRecorded?: boolean;
  retryResetPending?: boolean;
}

export interface BotMemoryProposalCardRef {
  cardMessageId?: string;
  ownerOpenId?: string;
}

export interface BotMemoryProposalHooks {
  onCreated?: (
    appId: string,
    proposal: BotMemoryProposal,
  ) => Promise<BotMemoryProposalCardRef | void> | BotMemoryProposalCardRef | void;
  onResolved?: (
    appId: string,
    proposal: BotMemoryProposal,
  ) => Promise<void> | void;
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
  extractionRules: string;
  extractionRulesCustomized: boolean;
  fixedExtractionRules: string;
  rejections: MemoryRejection[];
  lastSuppressed: MemorySuppression[];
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
  compiler: BotMemoryCompilerStatus;
  pendingProposal: BotMemoryProposal | null;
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

export interface UpdateBotMemorySettingsRequest {
  extractionRules?: string | null;
  removeRejectionId?: string;
  autoCompile?: {
    enabled: boolean;
    scheduleMode?: BotMemoryScheduleMode;
    time?: string;
    weekdays?: number[];
    timezone?: string;
    intervalMinutes?: number;
    approvalMode?: BotMemoryApprovalMode;
  };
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
  analyzerFactory?: BotMemoryAnalyzerFactory;
  now?: () => Date;
  lockWaitMs?: number;
  /** Optional override for trace scan directory budget (defaults to 20,000). */
  maxTraceDirVisits?: number;
  /** Optional override for trace scan time budget in ms (defaults to 5,000). */
  maxTraceScanTimeMs?: number;
  /** Optional per-call callback invoked after a manual-mode pending proposal is persisted. */
  onProposalCreated?: BotMemoryProposalHooks['onCreated'];
  /** Set only by the authenticated notes endpoint after verifying the bot owner. */
  ownerNoteVerified?: boolean;
}

export const BOT_MEMORY_APP_HEADER = 'x-botmux-memory-app';
export const BOT_MEMORY_ACTOR_HEADER = 'x-botmux-memory-actor';
export const BOT_MEMORY_MAX_FILE_BYTES = 256 * 1024;
export const BOT_MEMORY_MIN_INTERVAL_MINUTES = 15;
export const BOT_MEMORY_MAX_INTERVAL_MINUTES = 1440;
export const BOT_MEMORY_DEFAULT_INTERVAL_MINUTES = 60;
export const BOT_MEMORY_DEFAULT_SCHEDULE_MODE: BotMemoryScheduleMode = 'daily';
export const BOT_MEMORY_DEFAULT_APPROVAL_MODE: BotMemoryApprovalMode = 'manual';
export const BOT_MEMORY_DEFAULT_TIME = '22:00';
export const BOT_MEMORY_DEFAULT_WEEKDAYS: readonly number[] = [1, 3, 5];

const SCHEDULE_TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const TIMEZONE_FORMAT_RE = /^[A-Za-z][A-Za-z0-9_+\-/]{0,79}$/;
const VALID_SCHEDULE_MODES = new Set<BotMemoryScheduleMode>(['daily', 'weekly', 'interval']);
const VALID_APPROVAL_MODES = new Set<BotMemoryApprovalMode>(['manual', 'auto']);
const MAX_PROPOSAL_STORE_BYTES = 4 * 1024 * 1024;

export function defaultBotMemoryTimeZone(): string {
  return hostLocalTimeZone();
}

function isValidScheduleTime(raw: unknown): raw is string {
  return typeof raw === 'string' && SCHEDULE_TIME_RE.test(raw);
}

function isValidScheduleTimeZone(raw: unknown): raw is string {
  return typeof raw === 'string' && TIMEZONE_FORMAT_RE.test(raw) && isValidTimeZone(raw);
}

function parseNormalizedWeekdays(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item > 6) {
      return undefined;
    }
    out.push(item);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

const MEMORY_MINUTE_MS = 60_000;
const MEMORY_DAY_MS = 24 * 60 * MEMORY_MINUTE_MS;
const memoryWallFormatters = new Map<string, Intl.DateTimeFormat>();

function memoryWallTime(timezone: string, instantMs: number): number {
  let formatter = memoryWallFormatters.get(timezone);
  if (!formatter) {
    if (memoryWallFormatters.size >= 40) memoryWallFormatters.clear();
    formatter = new Intl.DateTimeFormat('en', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    memoryWallFormatters.set(timezone, formatter);
  }
  const parts: Record<string, number> = {};
  for (const p of formatter.formatToParts(instantMs)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!);
}

function memoryInstantForWall(timezone: string, targetWallMs: number): number | undefined {
  const offsets = new Set(
    [-MEMORY_DAY_MS, 0, MEMORY_DAY_MS].map(
      (delta) => memoryWallTime(timezone, targetWallMs + delta) - (targetWallMs + delta),
    ),
  );
  const candidates = [...offsets].map((offset) => targetWallMs - offset).sort((a, b) => a - b);
  const exact = candidates.find((candidate) => memoryWallTime(timezone, candidate) === targetWallMs);
  if (exact !== undefined) return exact;
  const dayEnd = (Math.floor(targetWallMs / MEMORY_DAY_MS) + 1) * MEMORY_DAY_MS;
  for (let candidate = candidates[0]!; candidate <= candidates.at(-1)!; candidate += MEMORY_MINUTE_MS) {
    const wall = memoryWallTime(timezone, candidate);
    if (wall >= targetWallMs && wall < dayEnd) return candidate;
  }
  return undefined;
}

/**
 * Pure predicate deciding whether a Bot Memory auto-compile schedule is due at `nowMs`.
 * - `interval`: `nowMs - lastMs >= intervalMinutes * 60_000`
 * - `daily` / `weekly`: computes today's wall-clock `time` in `timezone` as UTC ms;
 *   checks weekday membership for `weekly`; returns true when `nowMs >= dueAt` and
 *   `lastTriggeredAtIso` is missing/invalid or `< dueAt`.
 */
export function isBotMemoryScheduleDue(
  autoCompile: Pick<BotMemoryAutoCompileConfig, 'scheduleMode' | 'time' | 'weekdays' | 'timezone' | 'intervalMinutes'>,
  lastTriggeredAtIso: string | null | undefined,
  nowMs: number,
): boolean {
  if (!Number.isFinite(nowMs)) return false;
  const mode = autoCompile.scheduleMode;
  if (mode === 'interval') {
    if (!lastTriggeredAtIso) return true;
    const lastMs = Date.parse(lastTriggeredAtIso);
    if (!Number.isFinite(lastMs)) return true;
    const interval = Number.isFinite(autoCompile.intervalMinutes)
      ? Math.min(BOT_MEMORY_MAX_INTERVAL_MINUTES, Math.max(BOT_MEMORY_MIN_INTERVAL_MINUTES, Math.floor(autoCompile.intervalMinutes)))
      : BOT_MEMORY_DEFAULT_INTERVAL_MINUTES;
    return nowMs - lastMs >= interval * MEMORY_MINUTE_MS;
  }
  if (mode !== 'daily' && mode !== 'weekly') return false;
  if (!isValidScheduleTime(autoCompile.time) || !isValidScheduleTimeZone(autoCompile.timezone)) {
    return false;
  }
  const { year, month, day } = zonedDateParts(autoCompile.timezone, nowMs);
  const localMidnight = Date.UTC(year, month - 1, day);
  if (mode === 'weekly') {
    const allowedDays = parseNormalizedWeekdays(autoCompile.weekdays) ?? [...BOT_MEMORY_DEFAULT_WEEKDAYS];
    const dow = new Date(localMidnight).getUTCDay();
    if (!allowedDays.includes(dow)) return false;
  }
  const [hourStr, minStr] = autoCompile.time.split(':');
  const hour = Number(hourStr);
  const min = Number(minStr);
  const targetWallMs = localMidnight + (hour * 60 + min) * MEMORY_MINUTE_MS;
  const dueAt = memoryInstantForWall(autoCompile.timezone, targetWallMs);
  if (dueAt === undefined || nowMs < dueAt) return false;
  if (!lastTriggeredAtIso) return true;
  const lastMs = Date.parse(lastTriggeredAtIso);
  if (!Number.isFinite(lastMs)) return true;
  return lastMs < dueAt;
}

let registeredProposalHooks: BotMemoryProposalHooks = {};

export function registerBotMemoryProposalHooks(hooks: BotMemoryProposalHooks): void {
  registeredProposalHooks = { ...registeredProposalHooks, ...hooks };
}

export function __testOnly_resetBotMemoryProposalHooks(): void {
  registeredProposalHooks = {};
}

function getEffectiveProposalOnCreatedHook(opts?: BotMemoryOptions): BotMemoryProposalHooks['onCreated'] {
  return opts?.onProposalCreated ?? registeredProposalHooks.onCreated;
}

function getEffectiveProposalOnResolvedHook(): BotMemoryProposalHooks['onResolved'] {
  return registeredProposalHooks.onResolved;
}

const MAX_REL_PATH_LENGTH = 512;
const MAX_SLUG_LENGTH = 40;
const MAX_COLLISION_ATTEMPTS = 32;
const MAX_SUMMARY_CHARS = 140;
const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_STATE_WRITE_BYTES = Math.floor(1.5 * 1024 * 1024);
const MAX_STATE_HISTORY = 5000;
const MAX_SKIPPED_TRACE_HISTORY = 10_000;
const MAX_ROOT_LOCK_RETRIES = 3;
const GIT_INIT_TXN_MARKER = '.botmux-init-txn';
const JOURNAL_TXN_MARKER = '.botmux-journal-txn';
const JOURNAL_BATCH_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const JOURNAL_BACKUP_NAME_RE = /^f-\d+\.bak$/;
const MAX_TRACE_META_BYTES = 512 * 1024;
const MAX_PENDING_TRACE_CANDIDATES = 200;
const MAX_TRACE_DIR_VISITS = 20_000;
const MAX_TRACE_SCAN_TIME_MS = 5_000;
const LOG_ROTATE_KEEP_TAIL_BYTES = 128 * 1024;
const GIT_TIMEOUT_MS = 5000;
const GIT_TEXT_MAX_BUFFER = 4 * 1024 * 1024;
const GIT_BLOB_MAX_BUFFER = BOT_MEMORY_MAX_FILE_BYTES + 4096;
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

export interface TraceScanCursor {
  traceDir: string;
  day: string;
  folder: string;
}

export interface PendingSettlementPreIndexEntry {
  mode: string;
  blobSha: string;
}

export interface PendingSettlementFileExpectation {
  relPath: string;
  postSha256: string | null;
  postBlobSha?: string | null;
}

export interface PendingSettlementArchivedInbox {
  from: string;
  to: string;
  postSha256: string;
}

export interface PendingSettlementJournalEntry {
  relPath: string;
  existedBefore: boolean;
  mode?: number;
  backupFileName?: string;
  preSha256: string | null;
  postSha256: string | null;
  postBlobSha?: string | null;
}

export interface PendingCompileSettlement {
  batchId: string;
  stage?: 'applying' | 'committing';
  repoMode?: 'git' | 'plain';
  runId: string;
  runGeneration?: number;
  wikiRoot: string;
  preCommitHead: string | null;
  preCommitHeadStatus?: 'present' | 'unborn';
  hasGitRepo: boolean;
  compiledAt: string;
  newlyProcessedInbox: string[];
  blockedInboxKeys?: string[];
  proposalResolution?: { proposalId: string; resolvedAt: string; resolvedBy: string };
  suppressed?: MemorySuppression[];
  consumedTraceKeys: string[];
  skippedTraceKeys: string[];
  memoryProgress?: MemoryProgressUpdate[];
  touchedPages: string[];
  expectedFiles: PendingSettlementFileExpectation[];
  stagedPaths: string[];
  preIndexEntries?: Record<string, PendingSettlementPreIndexEntry | null>;
  archivedInboxPaths: PendingSettlementArchivedInbox[];
  journalDir?: string;
  journalDirIdentity?: { dev: number; ino: number };
  journalEntries?: PendingSettlementJournalEntry[];
  createdDirs?: string[];
  rootIdentity?: { dev: number; ino: number };
  lintWarnings: number;
  hasWikiMutations: boolean;
  summary: BotMemoryCompileSummary;
  isFinalBatch: boolean;
}

export interface UnverifiablePendingSettlement {
  unverifiable: true;
  raw: unknown;
}

export type StoredPendingSettlement = PendingCompileSettlement | UnverifiablePendingSettlement;

export function isUnverifiablePendingSettlement(
  pending: StoredPendingSettlement | null | undefined,
): pending is UnverifiablePendingSettlement {
  return Boolean(pending && 'unverifiable' in pending && pending.unverifiable === true);
}

interface PersistedBotMemoryState {
  version: 1;
  autoCompile: BotMemoryAutoCompileConfig;
  /** Migration gate (#5678): persisted `autoCompile.enabled: true` is only honored
   *  when explicitly armed by `enableBotMemory` or `updateBotMemorySettings`. */
  autoCompileArmed: boolean;
  autoCompileUserDisabled: boolean;
  lastSuppressed: MemorySuppression[];
  processedInbox: string[];
  skippedInbox: string[];
  processedTraces: string[];
  skippedTraces: string[];
  skippedTraceWatermark: TraceScanCursor | null;
  traceScanCursor: TraceScanCursor | null;
  lastCompiledAt: string | null;
  lastScheduledTriggerAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastResult: BotMemoryCompileSummary | null;
  runSeq: number;
  latestRunGeneration: number;
  activeRunId: string | null;
  lastRunId: string | null;
  lastSettledProposalId: string | null;
  lastProgressTransactionId: string | null;
  pendingSettlement: StoredPendingSettlement | null;
  lastLint: {
    status: 'unknown' | 'pass' | 'fail';
    warnings: number;
    errors: number;
  };
}

interface BotMemoryProposalPendingSettlement {
  proposalId: string;
  kind: 'applied' | 'rejected';
  processedInbox: string[];
  skippedInbox: string[];
  processedTraces: string[];
  skippedTraces: string[];
  memoryProgress?: MemoryProgressUpdate[];
  compiledAt?: string;
  summary?: BotMemoryCompileSummary;
  lintWarnings?: number;
}

interface PersistedBotMemoryProposalStore {
  version: 1;
  pending: BotMemoryProposal | null;
  lastResolved: BotMemoryProposal | null;
  pendingSettlement?: BotMemoryProposalPendingSettlement | null;
}

interface ResolvedOptions {
  homeDir: string;
  dataDir: string;
  stateDir: string;
  loadedBotsConfigPath?: string;
  extraDenyRoots?: readonly string[];
  current?: () => boolean;
  listSessions?: () => Parameters<typeof readOncallTraces>[1];
  analyzerFactory?: BotMemoryAnalyzerFactory;
  now: () => Date;
  lockWaitMs?: number;
  maxTraceDirVisits?: number;
  maxTraceScanTimeMs?: number;
  onProposalCreated?: BotMemoryProposalHooks['onCreated'];
}

const inProcessLockQueues = new Map<string, Promise<unknown>>();
const lastResolvedDirsByBot = new WeakMap<
  BotConfig,
  { homeDir: string; dataDir: string; stateDir: string; lockWaitMs?: number }
>();

function rememberBotMemoryDirs(bot: BotConfig, resolved: ResolvedOptions): void {
  lastResolvedDirsByBot.set(bot, {
    homeDir: resolved.homeDir,
    dataDir: resolved.dataDir,
    stateDir: resolved.stateDir,
    lockWaitMs: resolved.lockWaitMs,
  });
}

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
    analyzerFactory: opts?.analyzerFactory,
    now: opts?.now ?? (() => new Date()),
    lockWaitMs: opts?.lockWaitMs,
    maxTraceDirVisits: opts?.maxTraceDirVisits,
    maxTraceScanTimeMs: opts?.maxTraceScanTimeMs,
    onProposalCreated: opts?.onProposalCreated,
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
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  } catch {
    throw new BotMemoryError(500, 'state_write_failed');
  }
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
      if (err instanceof BotMemoryError) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOTDIR' || code === 'ENOENT') {
        throw new BotMemoryError(500, 'state_write_failed');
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

function skippedLedgerPath(stateDir: string, appId: string): string {
  return join(stateDir, `bot-memory-skipped-${sha256Hex(appId).slice(0, 16)}.txt`);
}

function proposalFilePath(stateDir: string, appId: string): string {
  return join(stateDir, `bot-memory-proposal-${sha256Hex(appId).slice(0, 16)}.json`);
}

function normalizeAutoCompileConfig(
  rawAuto: Record<string, unknown> | undefined,
  opts?: { legacyInferInterval?: boolean },
): BotMemoryAutoCompileConfig {
  const rawInterval = rawAuto?.intervalMinutes;
  const hasExplicitValidInterval =
    typeof rawInterval === 'number'
    && Number.isInteger(rawInterval)
    && rawInterval >= BOT_MEMORY_MIN_INTERVAL_MINUTES
    && rawInterval <= BOT_MEMORY_MAX_INTERVAL_MINUTES;
  const intervalMinutes =
    typeof rawInterval === 'number' && Number.isInteger(rawInterval)
      ? Math.min(BOT_MEMORY_MAX_INTERVAL_MINUTES, Math.max(BOT_MEMORY_MIN_INTERVAL_MINUTES, rawInterval))
      : BOT_MEMORY_DEFAULT_INTERVAL_MINUTES;

  const rawMode = rawAuto?.scheduleMode;
  let scheduleMode: BotMemoryScheduleMode;
  if (typeof rawMode === 'string' && VALID_SCHEDULE_MODES.has(rawMode as BotMemoryScheduleMode)) {
    scheduleMode = rawMode as BotMemoryScheduleMode;
  } else if (opts?.legacyInferInterval && hasExplicitValidInterval) {
    // Smooth backward compatibility for legacy state files that only had intervalMinutes.
    scheduleMode = 'interval';
  } else {
    scheduleMode = BOT_MEMORY_DEFAULT_SCHEDULE_MODE;
  }

  const time = isValidScheduleTime(rawAuto?.time) ? rawAuto.time : BOT_MEMORY_DEFAULT_TIME;
  const timezone = isValidScheduleTimeZone(rawAuto?.timezone) ? rawAuto.timezone : defaultBotMemoryTimeZone();
  const parsedWeekdays = parseNormalizedWeekdays(rawAuto?.weekdays);
  const weekdays = parsedWeekdays ?? (scheduleMode === 'weekly' ? [...BOT_MEMORY_DEFAULT_WEEKDAYS] : undefined);
  const rawApproval = rawAuto?.approvalMode;
  const approvalMode: BotMemoryApprovalMode =
    typeof rawApproval === 'string' && VALID_APPROVAL_MODES.has(rawApproval as BotMemoryApprovalMode)
      ? (rawApproval as BotMemoryApprovalMode)
      : BOT_MEMORY_DEFAULT_APPROVAL_MODE;

  return {
    enabled: rawAuto?.enabled === true,
    scheduleMode,
    time,
    ...(weekdays ? { weekdays } : {}),
    timezone,
    intervalMinutes,
    approvalMode,
  };
}

function defaultState(): PersistedBotMemoryState {
  return {
    version: 1,
    // Maintainer R1 #2: Legacy compiledWiki bindings without an explicit Bot Memory
    // opt-in MUST NOT be armed for auto-compile by default. Calling `enableBotMemory()`
    // or explicitly updating autoCompile settings opts in and arms `enabled: true`.
    autoCompile: {
      enabled: false,
      scheduleMode: BOT_MEMORY_DEFAULT_SCHEDULE_MODE,
      time: BOT_MEMORY_DEFAULT_TIME,
      timezone: defaultBotMemoryTimeZone(),
      intervalMinutes: BOT_MEMORY_DEFAULT_INTERVAL_MINUTES,
      approvalMode: BOT_MEMORY_DEFAULT_APPROVAL_MODE,
    },
    autoCompileArmed: false,
    autoCompileUserDisabled: false,
    lastSuppressed: [],
    processedInbox: [],
    skippedInbox: [],
    processedTraces: [],
    skippedTraces: [],
    skippedTraceWatermark: null,
    traceScanCursor: null,
    lastCompiledAt: null,
    lastScheduledTriggerAt: null,
    lastError: null,
    lastErrorAt: null,
    lastResult: null,
    runSeq: 0,
    latestRunGeneration: 0,
    activeRunId: null,
    lastRunId: null,
    lastSettledProposalId: null,
    lastProgressTransactionId: null,
    pendingSettlement: null,
    lastLint: { status: 'unknown', warnings: 0, errors: 0 },
  };
}

function parseTraceScanCursor(raw: unknown): TraceScanCursor | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.traceDir === 'string' && raw.traceDir.length > 0
    && typeof raw.day === 'string' && DAY_DIR_RE.test(raw.day)
    && typeof raw.folder === 'string' && raw.folder.length > 0
  ) {
    return { traceDir: raw.traceDir, day: raw.day, folder: raw.folder };
  }
  return null;
}

function parsePendingSettlement(raw: unknown): StoredPendingSettlement | null {
  if (raw === null || raw === undefined) return null;
  if (isPlainObject(raw) && raw.unverifiable === true) {
    return { unverifiable: true, raw: raw.raw };
  }
  if (!isPlainObject(raw)) {
    return { unverifiable: true, raw };
  }
  const rawSummary = isPlainObject(raw.summary) ? raw.summary : undefined;
  if (
    typeof raw.batchId !== 'string' || !JOURNAL_BATCH_ID_RE.test(raw.batchId)
    || typeof raw.runId !== 'string' || !raw.runId
    || typeof raw.wikiRoot !== 'string' || !raw.wikiRoot
    || (raw.preCommitHead !== null && typeof raw.preCommitHead !== 'string')
    || typeof raw.hasGitRepo !== 'boolean'
    || typeof raw.compiledAt !== 'string'
    || !Array.isArray(raw.newlyProcessedInbox)
    || !Array.isArray(raw.consumedTraceKeys)
    || !Array.isArray(raw.skippedTraceKeys)
    || !Array.isArray(raw.touchedPages)
    || typeof raw.lintWarnings !== 'number'
    || typeof raw.hasWikiMutations !== 'boolean'
    || !rawSummary
    || typeof rawSummary.compiledAt !== 'string'
    || typeof rawSummary.changed !== 'boolean'
    || typeof rawSummary.processedInbox !== 'number'
    || typeof rawSummary.processedTraces !== 'number'
    || typeof rawSummary.skippedTraces !== 'number'
    || !Array.isArray(rawSummary.touchedPages)
    || (raw.proposalResolution !== undefined && (!isPlainObject(raw.proposalResolution)
      || typeof raw.proposalResolution.proposalId !== 'string'
      || typeof raw.proposalResolution.resolvedAt !== 'string'
      || typeof raw.proposalResolution.resolvedBy !== 'string'))
    || (raw.suppressed !== undefined && !parseMemorySuppressions(raw.suppressed))
  ) {
    // R4-P1-12: Preserve legacy (e.g. missing `batchId`) or malformed non-null pendingSettlement
    // records instead of coercing to null so upgrades NEVER silently drop unresolved settlements.
    return { unverifiable: true, raw };
  }

  const expectedFiles: PendingSettlementFileExpectation[] = Array.isArray(raw.expectedFiles)
    ? raw.expectedFiles
        .filter(
          (item): item is { relPath: string; postSha256: string | null; postBlobSha?: string | null } =>
            isPlainObject(item)
            && typeof item.relPath === 'string'
            && item.relPath.length > 0
            && (item.postSha256 === null || typeof item.postSha256 === 'string'),
        )
        .map((item) => ({
          relPath: item.relPath,
          postSha256: item.postSha256,
          ...(item.postBlobSha === null || typeof item.postBlobSha === 'string'
            ? { postBlobSha: item.postBlobSha }
            : {}),
        }))
    : [];

  const stagedPaths = Array.isArray(raw.stagedPaths)
    ? raw.stagedPaths.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];

  let preIndexEntries: Record<string, PendingSettlementPreIndexEntry | null> | undefined;
  if (isPlainObject(raw.preIndexEntries)) {
    preIndexEntries = {};
    for (const [k, v] of Object.entries(raw.preIndexEntries)) {
      if (!k) continue;
      if (v === null) {
        preIndexEntries[k] = null;
      } else if (isPlainObject(v) && typeof v.mode === 'string' && typeof v.blobSha === 'string') {
        preIndexEntries[k] = { mode: v.mode, blobSha: v.blobSha };
      }
    }
  }

  const archivedInboxPaths: PendingSettlementArchivedInbox[] = Array.isArray(raw.archivedInboxPaths)
    ? raw.archivedInboxPaths
        .filter(
          (item): item is PendingSettlementArchivedInbox =>
            isPlainObject(item)
            && typeof item.from === 'string'
            && item.from.length > 0
            && typeof item.to === 'string'
            && item.to.length > 0
            && typeof item.postSha256 === 'string'
            && item.postSha256.length > 0,
        )
        .map((item) => ({ from: item.from, to: item.to, postSha256: item.postSha256 }))
    : [];

  const journalEntries: PendingSettlementJournalEntry[] | undefined = Array.isArray(raw.journalEntries)
    ? raw.journalEntries
        .filter(
          (item): item is PendingSettlementJournalEntry =>
            isPlainObject(item)
            && typeof item.relPath === 'string'
            && item.relPath.length > 0
            && typeof item.existedBefore === 'boolean'
            && (item.preSha256 === null || typeof item.preSha256 === 'string')
            && (item.postSha256 === null || typeof item.postSha256 === 'string'),
        )
        .map((item) => ({
          relPath: item.relPath,
          existedBefore: item.existedBefore,
          ...(typeof item.mode === 'number' && Number.isFinite(item.mode) ? { mode: item.mode } : {}),
          ...(typeof item.backupFileName === 'string' && JOURNAL_BACKUP_NAME_RE.test(item.backupFileName)
            ? { backupFileName: item.backupFileName }
            : {}),
          preSha256: item.preSha256,
          postSha256: item.postSha256,
          ...(item.postBlobSha === null || typeof item.postBlobSha === 'string'
            ? { postBlobSha: item.postBlobSha }
            : {}),
        }))
    : undefined;

  const rawRootId = isPlainObject(raw.rootIdentity) ? raw.rootIdentity : undefined;
  const rootIdentity =
    rawRootId && typeof rawRootId.dev === 'number' && typeof rawRootId.ino === 'number'
      ? { dev: rawRootId.dev, ino: rawRootId.ino }
      : undefined;

  const rawJournalId = isPlainObject(raw.journalDirIdentity) ? raw.journalDirIdentity : undefined;
  const journalDirIdentity =
    rawJournalId && typeof rawJournalId.dev === 'number' && typeof rawJournalId.ino === 'number'
      ? { dev: rawJournalId.dev, ino: rawJournalId.ino }
      : undefined;

  const createdDirs = Array.isArray(raw.createdDirs)
    ? raw.createdDirs.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : undefined;

  return {
    batchId: raw.batchId,
    ...(raw.stage === 'applying' || raw.stage === 'committing' ? { stage: raw.stage } : {}),
    ...(raw.repoMode === 'git' || raw.repoMode === 'plain' ? { repoMode: raw.repoMode } : {}),
    runId: raw.runId,
    ...(typeof raw.runGeneration === 'number' && Number.isSafeInteger(raw.runGeneration) && raw.runGeneration >= 0
      ? { runGeneration: raw.runGeneration }
      : {}),
    wikiRoot: raw.wikiRoot,
    preCommitHead: raw.preCommitHead,
    ...(raw.preCommitHeadStatus === 'present' || raw.preCommitHeadStatus === 'unborn'
      ? { preCommitHeadStatus: raw.preCommitHeadStatus }
      : {}),
    hasGitRepo: raw.hasGitRepo,
    compiledAt: raw.compiledAt,
    newlyProcessedInbox: raw.newlyProcessedInbox.filter((v): v is string => typeof v === 'string'),
    ...(Array.isArray(raw.blockedInboxKeys) ? { blockedInboxKeys: raw.blockedInboxKeys.filter((v): v is string => typeof v === 'string') } : {}),
    ...(isPlainObject(raw.proposalResolution) ? { proposalResolution: {
      proposalId: raw.proposalResolution.proposalId as string,
      resolvedAt: raw.proposalResolution.resolvedAt as string,
      resolvedBy: raw.proposalResolution.resolvedBy as string,
    } } : {}),
    ...(raw.suppressed !== undefined ? { suppressed: parseMemorySuppressions(raw.suppressed)! } : {}),
    consumedTraceKeys: raw.consumedTraceKeys.filter((v): v is string => typeof v === 'string'),
    skippedTraceKeys: raw.skippedTraceKeys.filter((v): v is string => typeof v === 'string'),
    ...(raw.memoryProgress !== undefined ? { memoryProgress: parseMemoryProgressUpdates(raw.memoryProgress) } : {}),
    touchedPages: raw.touchedPages.filter((v): v is string => typeof v === 'string'),
    expectedFiles,
    stagedPaths,
    ...(preIndexEntries ? { preIndexEntries } : {}),
    archivedInboxPaths,
    ...(journalDirIdentity ? { journalDirIdentity } : {}),
    ...(journalEntries ? { journalEntries } : {}),
    ...(createdDirs ? { createdDirs } : {}),
    ...(rootIdentity ? { rootIdentity } : {}),
    lintWarnings: Math.max(0, Math.floor(raw.lintWarnings)),
    hasWikiMutations: raw.hasWikiMutations,
    isFinalBatch: raw.isFinalBatch === true,
    summary: {
      compiledAt: rawSummary.compiledAt,
      changed: rawSummary.changed,
      processedInbox: Math.max(0, Math.floor(rawSummary.processedInbox)),
      processedTraces: Math.max(0, Math.floor(rawSummary.processedTraces)),
      skippedTraces: Math.max(0, Math.floor(rawSummary.skippedTraces)),
      touchedPages: rawSummary.touchedPages.filter((v): v is string => typeof v === 'string').slice(0, 100),
    },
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

function readSkippedLedger(stateDir: string, appId: string): string[] {
  const path = skippedLedgerPath(stateDir, appId);
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return [];
    throw new BotMemoryError(500, 'state_file_unreadable');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new BotMemoryError(500, 'state_file_unreadable');
    }
    const maxLedgerBytes = 16 * 1024 * 1024;
    if (stat.size > maxLedgerBytes) {
      throw new BotMemoryError(500, 'state_file_unreadable');
    }
    const buf = readBoundedFileSync(fd, maxLedgerBytes);
    if (!buf) {
      throw new BotMemoryError(500, 'state_file_unreadable');
    }
    return buf
      .toString('utf8')
      .split('\n')
      .filter((line) => line.length > 0);
  } catch (err) {
    if (err instanceof BotMemoryError) throw err;
    throw new BotMemoryError(500, 'state_file_unreadable');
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
    // R3-P2-05 & R4: ONLY ENOENT falls back to defaultState(). ENOTDIR or any other
    // read/permission/symlink error MUST fail closed so state is never clobbered.
    if (code === 'ENOENT') {
      const state = defaultState();
      reconcileProposalSettlementInMemory(stateDir, appId, state);
      return state;
    }
    logger.warn(`[bot-memory] state file unreadable (${code ?? 'unknown'}); failing closed`);
    throw new BotMemoryError(500, 'state_file_unreadable');
  }
  let buf: Buffer | undefined;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES) {
      throw new BotMemoryError(500, 'state_file_unreadable');
    }
    buf = readBoundedFileSync(fd, MAX_STATE_BYTES);
  } catch (err) {
    if (err instanceof BotMemoryError) throw err;
    throw new BotMemoryError(500, 'state_file_unreadable');
  } finally {
    closeSync(fd);
  }
  if (!buf) {
    throw new BotMemoryError(500, 'state_file_unreadable');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    logger.warn('[bot-memory] state file JSON corrupted; failing closed');
    throw new BotMemoryError(500, 'state_file_unreadable');
  }
  if (!isPlainObject(parsed)) {
    throw new BotMemoryError(500, 'state_file_unreadable');
  }

  const rawAuto = isPlainObject(parsed.autoCompile) ? parsed.autoCompile : undefined;
  const autoCompileArmed = parsed.autoCompileArmed === true;
  const normalizedAutoCompile = normalizeAutoCompileConfig(rawAuto, { legacyInferInterval: true });
  if (!autoCompileArmed) {
    normalizedAutoCompile.enabled = false;
  }
  const processedInbox = Array.isArray(parsed.processedInbox)
    ? parsed.processedInbox.filter((v): v is string => typeof v === 'string').slice(-MAX_STATE_HISTORY)
    : [];
  const skippedInbox = Array.isArray(parsed.skippedInbox)
    ? parsed.skippedInbox.filter((v): v is string => typeof v === 'string').slice(-MAX_STATE_HISTORY)
    : [];
  const processedTraces = Array.isArray(parsed.processedTraces)
    ? parsed.processedTraces.filter((v): v is string => typeof v === 'string').slice(-MAX_STATE_HISTORY)
    : [];
  const jsonSkippedTraces = Array.isArray(parsed.skippedTraces)
    ? parsed.skippedTraces.filter((v): v is string => typeof v === 'string')
    : [];
  const ledgerSkippedTraces = readSkippedLedger(stateDir, appId);
  const skippedTraces = ledgerSkippedTraces.length > 0
    ? [...new Set([...ledgerSkippedTraces, ...jsonSkippedTraces])]
    : [...new Set(jsonSkippedTraces)];
  const skippedTraceWatermark = parseTraceScanCursor(parsed.skippedTraceWatermark);
  const traceScanCursor = parseTraceScanCursor(parsed.traceScanCursor);
  const activeRunId = typeof parsed.activeRunId === 'string' && parsed.activeRunId.length > 0 ? parsed.activeRunId : null;
  const lastRunId = typeof parsed.lastRunId === 'string' && parsed.lastRunId.length > 0 ? parsed.lastRunId : null;
  const lastSettledProposalId =
    typeof parsed.lastSettledProposalId === 'string' && parsed.lastSettledProposalId.length > 0
      ? parsed.lastSettledProposalId
      : null;
  const pendingSettlement = parsePendingSettlement(parsed.pendingSettlement);
  const lastCompiledAt = typeof parsed.lastCompiledAt === 'string' ? parsed.lastCompiledAt : null;
  const lastScheduledTriggerAt = typeof parsed.lastScheduledTriggerAt === 'string' ? parsed.lastScheduledTriggerAt : null;
  const rawLint = isPlainObject(parsed.lastLint) ? parsed.lastLint : undefined;
  const lintStatus = rawLint?.status === 'pass' || rawLint?.status === 'fail' ? rawLint.status : 'unknown';
  const lastError = typeof parsed.lastError === 'string' && /^[a-z0-9_]+$/i.test(parsed.lastError)
    ? parsed.lastError
    : null;
  const lastErrorAt = typeof parsed.lastErrorAt === 'string' ? parsed.lastErrorAt : null;
  const rawLastResult = isPlainObject(parsed.lastResult) ? parsed.lastResult : undefined;
  const lastResult: BotMemoryCompileSummary | null =
    rawLastResult
    && typeof rawLastResult.compiledAt === 'string'
    && typeof rawLastResult.changed === 'boolean'
    && typeof rawLastResult.processedInbox === 'number'
    && typeof rawLastResult.processedTraces === 'number'
    && typeof rawLastResult.skippedTraces === 'number'
    && Array.isArray(rawLastResult.touchedPages)
    && rawLastResult.touchedPages.every((p): p is string => typeof p === 'string')
      ? {
          compiledAt: rawLastResult.compiledAt,
          changed: rawLastResult.changed,
          processedInbox: Math.max(0, Math.floor(rawLastResult.processedInbox)),
          processedTraces: Math.max(0, Math.floor(rawLastResult.processedTraces)),
          skippedTraces: Math.max(0, Math.floor(rawLastResult.skippedTraces)),
          touchedPages: rawLastResult.touchedPages.slice(0, 100),
        }
      : null;
  const runSeq =
    typeof parsed.runSeq === 'number' && Number.isSafeInteger(parsed.runSeq) && parsed.runSeq >= 0
      ? parsed.runSeq
      : 0;
  const latestRunGeneration =
    typeof parsed.latestRunGeneration === 'number'
    && Number.isSafeInteger(parsed.latestRunGeneration)
    && parsed.latestRunGeneration >= 0
      ? parsed.latestRunGeneration
      : runSeq;
  const state: PersistedBotMemoryState = {
    version: 1,
    autoCompile: normalizedAutoCompile,
    autoCompileArmed,
    autoCompileUserDisabled: parsed.autoCompileUserDisabled === true,
    lastSuppressed: parseMemorySuppressions(parsed.lastSuppressed) ?? [],
    processedInbox,
    skippedInbox,
    processedTraces,
    skippedTraces,
    skippedTraceWatermark,
    traceScanCursor,
    lastCompiledAt,
    lastScheduledTriggerAt,
    lastError,
    lastErrorAt,
    lastResult,
    runSeq,
    latestRunGeneration,
    activeRunId,
    lastRunId,
    lastSettledProposalId,
    lastProgressTransactionId: typeof parsed.lastProgressTransactionId === 'string' ? parsed.lastProgressTransactionId : null,
    pendingSettlement,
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
  reconcileProposalSettlementInMemory(stateDir, appId, state);
  return state;
}

type BotMemoryStateWriter = typeof atomicWriteFileSync;
let botMemoryStateWriter: BotMemoryStateWriter = atomicWriteFileSync;

/** Test-only fault seam for the final state.json write; proposal/journal writes stay real. */
export function __testOnly_setBotMemoryStateWriter(writer?: BotMemoryStateWriter): void {
  botMemoryStateWriter = writer ?? atomicWriteFileSync;
}

function writeBotMemoryState(stateDir: string, appId: string, state: PersistedBotMemoryState): void {
  ensureStateDir(stateDir);
  const path = stateFilePath(stateDir, appId);
  const ledgerPath = skippedLedgerPath(stateDir, appId);
  const allSkippedTraces = [...new Set(state.skippedTraces.filter((k) => typeof k === 'string' && k.length > 0 && !k.includes('\n')))];
  const trimmed: PersistedBotMemoryState = {
    version: 1,
    autoCompile: normalizeAutoCompileConfig(state.autoCompile as unknown as Record<string, unknown>),
    autoCompileArmed: state.autoCompileArmed === true,
    autoCompileUserDisabled: state.autoCompileUserDisabled === true,
    lastSuppressed: state.lastSuppressed,
    processedInbox: [...new Set(state.processedInbox)].slice(-MAX_STATE_HISTORY),
    skippedInbox: [...new Set(state.skippedInbox)].slice(-MAX_STATE_HISTORY),
    processedTraces: [...new Set(state.processedTraces)].slice(-MAX_STATE_HISTORY),
    skippedTraces: allSkippedTraces.slice(-MAX_SKIPPED_TRACE_HISTORY),
    skippedTraceWatermark: state.skippedTraceWatermark,
    traceScanCursor: state.traceScanCursor,
    lastCompiledAt: state.lastCompiledAt,
    lastScheduledTriggerAt: state.lastScheduledTriggerAt ?? null,
    lastError: state.lastError && /^[a-z0-9_]+$/i.test(state.lastError) ? state.lastError : null,
    lastErrorAt: state.lastError ? state.lastErrorAt : null,
    lastResult: state.lastResult,
    runSeq: Number.isSafeInteger(state.runSeq) && state.runSeq >= 0 ? state.runSeq : 0,
    latestRunGeneration:
      Number.isSafeInteger(state.latestRunGeneration) && state.latestRunGeneration >= 0
        ? state.latestRunGeneration
        : (Number.isSafeInteger(state.runSeq) && state.runSeq >= 0 ? state.runSeq : 0),
    activeRunId: state.activeRunId ?? null,
    lastRunId: state.lastRunId ?? null,
    lastSettledProposalId: state.lastSettledProposalId ?? null,
    lastProgressTransactionId: state.lastProgressTransactionId ?? null,
    pendingSettlement: state.pendingSettlement ?? null,
    lastLint: state.lastLint,
  };

  // R3-P2-05 & R4-P2-1: Enforce a strict <= 1.5 MiB UTF-8 serialized byte budget on state.json
  // while spilling any uncovered `skippedTraces` keys beyond state.json's budget into a companion
  // ledger file so a blocked watermark NEVER drops uncovered skip keys and re-feeds old sessions.
  let serialized = JSON.stringify(trimmed, null, 2) + '\n';
  if (Buffer.byteLength(serialized, 'utf8') > MAX_STATE_WRITE_BYTES) {
    serialized = JSON.stringify(trimmed) + '\n';
  }
  while (
    Buffer.byteLength(serialized, 'utf8') > MAX_STATE_WRITE_BYTES
    && (
      trimmed.processedInbox.length > 0
      || trimmed.skippedInbox.length > 0
      || trimmed.processedTraces.length > 0
      || trimmed.skippedTraces.length > 0
    )
  ) {
    const inboxBytes = Buffer.byteLength(JSON.stringify(trimmed.processedInbox), 'utf8');
    const skippedInboxBytes = Buffer.byteLength(JSON.stringify(trimmed.skippedInbox), 'utf8');
    const traceBytes = Buffer.byteLength(JSON.stringify(trimmed.processedTraces), 'utf8');
    const skippedBytes = Buffer.byteLength(JSON.stringify(trimmed.skippedTraces), 'utf8');
    if (
      inboxBytes >= skippedInboxBytes
      && inboxBytes >= traceBytes
      && inboxBytes >= skippedBytes
      && trimmed.processedInbox.length > 0
    ) {
      const drop = Math.max(1, Math.ceil(trimmed.processedInbox.length * 0.25));
      trimmed.processedInbox = trimmed.processedInbox.slice(drop);
    } else if (
      skippedInboxBytes >= traceBytes
      && skippedInboxBytes >= skippedBytes
      && trimmed.skippedInbox.length > 0
    ) {
      const drop = Math.max(1, Math.ceil(trimmed.skippedInbox.length * 0.25));
      trimmed.skippedInbox = trimmed.skippedInbox.slice(drop);
    } else if (traceBytes >= skippedBytes && trimmed.processedTraces.length > 0) {
      const drop = Math.max(1, Math.ceil(trimmed.processedTraces.length * 0.25));
      trimmed.processedTraces = trimmed.processedTraces.slice(drop);
    } else if (trimmed.skippedTraces.length > 0) {
      const drop = Math.max(1, Math.ceil(trimmed.skippedTraces.length * 0.25));
      trimmed.skippedTraces = trimmed.skippedTraces.slice(drop);
    }
    serialized = JSON.stringify(trimmed) + '\n';
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_STATE_WRITE_BYTES) {
    throw new BotMemoryError(500, 'state_write_failed');
  }

  const inJsonSkipped = new Set(trimmed.skippedTraces);
  const spilledSkipped = allSkippedTraces.filter((k) => !inJsonSkipped.has(k));
  if (spilledSkipped.length > 0) {
    atomicWriteFileSync(ledgerPath, `${spilledSkipped.join('\n')}\n`, {
      mode: 0o600,
      followTargetSymlink: false,
    });
  } else {
    try {
      const ledgerSt = tryLstat(ledgerPath);
      if (ledgerSt && ledgerSt.isFile() && !ledgerSt.isSymbolicLink()) {
        unlinkSync(ledgerPath);
      }
    } catch { /* best effort */ }
  }

  botMemoryStateWriter(path, serialized, {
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

function readPersistedSettledProposalId(stateDir: string, appId: string): string | null {
  try {
    const raw: unknown = JSON.parse(readBoundedRegularFile(stateFilePath(stateDir, appId), MAX_STATE_BYTES).buf.toString('utf8'));
    return isPlainObject(raw) && typeof raw.lastSettledProposalId === 'string' ? raw.lastSettledProposalId : null;
  } catch (error) {
    if (error instanceof BotMemoryError && error.code === 'page_not_found') return null;
    if (error instanceof BotMemoryError) throw error;
    throw new BotMemoryError(500, 'state_file_unreadable');
  }
}

async function updateBotMemoryStateLocked(
  stateDir: string,
  appId: string,
  lockWaitMs: number | undefined,
  mutator: (state: PersistedBotMemoryState) => PersistedBotMemoryState | void,
): Promise<PersistedBotMemoryState> {
  return withQueuedLock(stateDir, stateLockStem(appId), lockWaitMs, async () => {
    const persistedSettlement = readPersistedSettledProposalId(stateDir, appId);
    const current = readBotMemoryState(stateDir, appId);
    let proposalStoreReadable = true;
    let pendingProposalSettlement: BotMemoryProposalPendingSettlement | null | undefined;
    let store: PersistedBotMemoryProposalStore | undefined;
    try { store = readBotMemoryProposalStore(stateDir, appId); }
    catch { proposalStoreReadable = false; }
    if (store) {
      if (store.pending?.retryResetPending) {
        finishProposalRetryReset(stateDir, appId, store);
      } else if (store.pending?.submittedChoices && !store.pending.rejectionsRecorded) {
        persistProposalRejections(stateDir, appId, store.pending);
        store.pending.rejectionsRecorded = true;
        writeBotMemoryProposalStore(stateDir, appId, store);
      }
      pendingProposalSettlement = store.pendingSettlement;
    }
    if (pendingProposalSettlement?.memoryProgress && persistedSettlement !== pendingProposalSettlement.proposalId) {
      applyMemoryProgressUpdates(stateDir, appId, pendingProposalSettlement.proposalId, pendingProposalSettlement.memoryProgress);
      current.lastProgressTransactionId = pendingProposalSettlement.proposalId;
      writeBotMemoryState(stateDir, appId, current);
    }
    if (proposalStoreReadable && current.lastProgressTransactionId) {
      finalizeMemoryProgress(stateDir, appId, current.lastProgressTransactionId);
    }
    const next = mutator(current) ?? current;
    writeBotMemoryState(stateDir, appId, next);
    if (proposalStoreReadable && next.lastProgressTransactionId) {
      try { finalizeMemoryProgress(stateDir, appId, next.lastProgressTransactionId); }
      catch (error) { logger.warn(`[bot-memory] failed to finalize progress transaction: ${String(error)}`); }
    }
    if (next.lastSettledProposalId) {
      clearReconciledProposalSettlementBestEffort(stateDir, appId, next.lastSettledProposalId);
    }
    return next;
  });
}

function defaultProposalStore(): PersistedBotMemoryProposalStore {
  return { version: 1, pending: null, lastResolved: null, pendingSettlement: null };
}

function parseMemorySuppressions(value: unknown): MemorySuppression[] | null {
  if (!Array.isArray(value)) return null;
  const result: MemorySuppression[] = [];
  for (const item of value) {
    if (!isPlainObject(item) || typeof item.title !== 'string' || !Array.isArray(item.matches)) return null;
    const matches: MemorySuppression['matches'] = [];
    for (const match of item.matches) {
      if (!isPlainObject(match) || typeof match.rejectionId !== 'string' || typeof match.rejectionTitle !== 'string') return null;
      matches.push({ rejectionId: match.rejectionId, rejectionTitle: match.rejectionTitle });
    }
    result.push({ title: item.title, matches });
  }
  return result;
}

function parseProposalPendingSettlement(raw: unknown): BotMemoryProposalPendingSettlement | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.proposalId !== 'string' || !raw.proposalId
    || (raw.kind !== 'applied' && raw.kind !== 'rejected')
    || !Array.isArray(raw.processedInbox)
    || !Array.isArray(raw.skippedInbox)
    || !Array.isArray(raw.processedTraces)
    || !Array.isArray(raw.skippedTraces)
  ) {
    return null;
  }
  const rawSummary = isPlainObject(raw.summary) ? raw.summary : undefined;
  const summary: BotMemoryCompileSummary | undefined =
    rawSummary
    && typeof rawSummary.compiledAt === 'string'
    && typeof rawSummary.changed === 'boolean'
    && typeof rawSummary.processedInbox === 'number'
    && typeof rawSummary.processedTraces === 'number'
    && typeof rawSummary.skippedTraces === 'number'
    && Array.isArray(rawSummary.touchedPages)
    && rawSummary.touchedPages.every((p): p is string => typeof p === 'string')
      ? {
          compiledAt: rawSummary.compiledAt,
          changed: rawSummary.changed,
          processedInbox: Math.max(0, Math.floor(rawSummary.processedInbox)),
          processedTraces: Math.max(0, Math.floor(rawSummary.processedTraces)),
          skippedTraces: Math.max(0, Math.floor(rawSummary.skippedTraces)),
          touchedPages: rawSummary.touchedPages.slice(0, 100),
        }
      : undefined;
  return {
    proposalId: raw.proposalId,
    kind: raw.kind,
    processedInbox: raw.processedInbox.filter((v): v is string => typeof v === 'string'),
    skippedInbox: raw.skippedInbox.filter((v): v is string => typeof v === 'string'),
    processedTraces: raw.processedTraces.filter((v): v is string => typeof v === 'string'),
    skippedTraces: raw.skippedTraces.filter((v): v is string => typeof v === 'string'),
    ...(raw.memoryProgress !== undefined ? { memoryProgress: parseMemoryProgressUpdates(raw.memoryProgress) } : {}),
    ...(typeof raw.compiledAt === 'string' ? { compiledAt: raw.compiledAt } : {}),
    ...(summary ? { summary } : {}),
    ...(typeof raw.lintWarnings === 'number' && Number.isFinite(raw.lintWarnings) && raw.lintWarnings >= 0
      ? { lintWarnings: Math.floor(raw.lintWarnings) }
      : {}),
  };
}

function applyProposalSettlementToState(
  state: PersistedBotMemoryState,
  settlement: BotMemoryProposalPendingSettlement,
): boolean {
  if (state.lastSettledProposalId === settlement.proposalId) {
    return false;
  }
  if (settlement.processedInbox.length > 0) {
    state.processedInbox = [...new Set([...state.processedInbox, ...settlement.processedInbox])];
  }
  if (settlement.skippedInbox.length > 0) {
    state.skippedInbox = [...new Set([...state.skippedInbox, ...settlement.skippedInbox])];
  }
  if (settlement.processedTraces.length > 0) {
    state.processedTraces = [...new Set([...state.processedTraces, ...settlement.processedTraces])];
  }
  if (settlement.skippedTraces.length > 0) {
    state.skippedTraces = [...new Set([...state.skippedTraces, ...settlement.skippedTraces])];
  }
  if (settlement.kind === 'applied') {
    if (settlement.compiledAt) {
      state.lastCompiledAt = settlement.compiledAt;
    }
    state.lastError = null;
    state.lastErrorAt = null;
    if (settlement.summary) {
      state.lastResult = settlement.summary;
    }
    if (typeof settlement.lintWarnings === 'number') {
      state.lastLint = { status: 'pass', warnings: settlement.lintWarnings, errors: 0 };
    }
  }
  state.lastSettledProposalId = settlement.proposalId;
  return true;
}

function reconcileProposalSettlementInMemory(
  stateDir: string,
  appId: string,
  state: PersistedBotMemoryState,
): void {
  let store: PersistedBotMemoryProposalStore;
  try {
    store = readBotMemoryProposalStore(stateDir, appId);
  } catch {
    return;
  }
  if (!store.pendingSettlement) return;
  applyProposalSettlementToState(state, store.pendingSettlement);
}

function clearReconciledProposalSettlementBestEffort(
  stateDir: string,
  appId: string,
  settledProposalId: string,
): void {
  try {
    const store = readBotMemoryProposalStore(stateDir, appId);
    if (store.pendingSettlement?.proposalId !== settledProposalId) return;
    store.pendingSettlement = null;
    writeBotMemoryProposalStore(stateDir, appId, store);
  } catch {
    // Best-effort cleanup: state.lastSettledProposalId already guarantees idempotency.
  }
}

async function reconcilePendingProposalSettlementIfNeeded(
  stateDir: string,
  appId: string,
  lockWaitMs: number | undefined,
): Promise<void> {
  let store: PersistedBotMemoryProposalStore;
  try {
    store = readBotMemoryProposalStore(stateDir, appId);
  } catch {
    return;
  }
  if (!store.pendingSettlement && !store.pending?.retryResetPending
    && !(store.pending?.submittedChoices && !store.pending.rejectionsRecorded)) return;
  try {
    await updateBotMemoryStateLocked(stateDir, appId, lockWaitMs, () => undefined);
  } catch {
    // Best effort: readBotMemoryState continues reconciling in memory until disk recovers.
  }
}

function parseProposalRecord(raw: unknown): BotMemoryProposal | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.id !== 'string' || !raw.id
    || typeof raw.nonce !== 'string' || !raw.nonce
    || typeof raw.wikiRoot !== 'string' || !raw.wikiRoot
    || typeof raw.createdAt !== 'string' || !raw.createdAt
    || (raw.trigger !== 'manual' && raw.trigger !== 'scheduled')
    || (raw.status !== 'pending' && raw.status !== 'applied' && raw.status !== 'rejected' && raw.status !== 'conflict')
    || !Array.isArray(raw.processedInboxPaths)
    || !Array.isArray(raw.processedTraceSessionIds)
    || !Array.isArray(raw.skippedTraceSessionIds)
    || !Array.isArray(raw.changes)
  ) {
    return null;
  }
  const changes: BotMemoryProposalChange[] = [];
  for (const rawChange of raw.changes) {
    if (!isPlainObject(rawChange)) return null;
    if (
      (rawChange.action !== 'create' && rawChange.action !== 'update')
      || typeof rawChange.path !== 'string' || !rawChange.path
      || !isCategory(rawChange.category)
      || typeof rawChange.title !== 'string'
      || typeof rawChange.summary !== 'string'
      || !Array.isArray(rawChange.sources)
      || typeof rawChange.beforeBody !== 'string'
      || typeof rawChange.afterBody !== 'string'
      || (rawChange.beforeEtag !== null && typeof rawChange.beforeEtag !== 'string')
      || typeof rawChange.diffPreview !== 'string'
      || typeof rawChange.addedLines !== 'number'
      || typeof rawChange.removedLines !== 'number'
    ) {
      return null;
    }
    changes.push({
      action: rawChange.action,
      path: rawChange.path,
      category: rawChange.category,
      title: rawChange.title,
      summary: rawChange.summary,
      ...(typeof rawChange.beforeSummary === 'string' ? { beforeSummary: rawChange.beforeSummary } : {}),
      sources: rawChange.sources.filter((s): s is string => typeof s === 'string'),
      ...(Array.isArray(rawChange.sourceTraceSessionIds) ? { sourceTraceSessionIds: rawChange.sourceTraceSessionIds.filter((s): s is string => typeof s === 'string') } : {}),
      ...(Array.isArray(rawChange.sourceInboxPaths) ? { sourceInboxPaths: rawChange.sourceInboxPaths.filter((s): s is string => typeof s === 'string') } : {}),
      beforeBody: rawChange.beforeBody,
      afterBody: rawChange.afterBody,
      beforeEtag: rawChange.beforeEtag,
      diffPreview: rawChange.diffPreview,
      addedLines: Math.max(0, Math.floor(rawChange.addedLines)),
      removedLines: Math.max(0, Math.floor(rawChange.removedLines)),
    });
  }
  if (raw.submittedChoices !== undefined && (!Array.isArray(raw.submittedChoices)
    || raw.submittedChoices.length !== changes.length
    || !raw.submittedChoices.every((choice) => choice === 'write' || choice === 'skip' || choice === 'never'))) return null;
  return {
    id: raw.id,
    nonce: raw.nonce,
    wikiRoot: raw.wikiRoot,
    createdAt: raw.createdAt,
    trigger: raw.trigger,
    status: raw.status,
    ...(typeof raw.resolvedAt === 'string' ? { resolvedAt: raw.resolvedAt } : {}),
    ...(typeof raw.resolvedBy === 'string' ? { resolvedBy: raw.resolvedBy } : {}),
    ...(raw.commitSha === null || typeof raw.commitSha === 'string' ? { commitSha: raw.commitSha } : {}),
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    ...(Array.isArray(raw.conflictPaths)
      ? { conflictPaths: raw.conflictPaths.filter((p): p is string => typeof p === 'string') }
      : {}),
    ...(typeof raw.cardMessageId === 'string' ? { cardMessageId: raw.cardMessageId } : {}),
    ...(typeof raw.ownerOpenId === 'string' ? { ownerOpenId: raw.ownerOpenId } : {}),
    processedInboxPaths: raw.processedInboxPaths.filter((v): v is string => typeof v === 'string'),
    processedTraceSessionIds: raw.processedTraceSessionIds.filter((v): v is string => typeof v === 'string'),
    skippedTraceSessionIds: raw.skippedTraceSessionIds.filter((v): v is string => typeof v === 'string'),
    ...(Array.isArray(raw.processedInboxKeys)
      ? { processedInboxKeys: raw.processedInboxKeys.filter((v): v is string => typeof v === 'string') }
      : {}),
    ...(Array.isArray(raw.skippedInboxKeys)
      ? { skippedInboxKeys: raw.skippedInboxKeys.filter((v): v is string => typeof v === 'string') }
      : {}),
    ...(Array.isArray(raw.processedTraceKeys)
      ? { processedTraceKeys: raw.processedTraceKeys.filter((v): v is string => typeof v === 'string') }
      : {}),
    ...(Array.isArray(raw.skippedTraceKeys)
      ? { skippedTraceKeys: raw.skippedTraceKeys.filter((v): v is string => typeof v === 'string') }
      : {}),
    ...(raw.memoryProgress !== undefined ? { memoryProgress: parseMemoryProgressUpdates(raw.memoryProgress) } : {}),
    changes,
    ...(raw.suppressed !== undefined ? { suppressed: parseMemorySuppressions(raw.suppressed) ?? [] } : {}),
    ...(Array.isArray(raw.submittedChoices) && raw.submittedChoices.length === changes.length
      && raw.submittedChoices.every((choice) => choice === 'write' || choice === 'skip' || choice === 'never')
      ? { submittedChoices: raw.submittedChoices as BotMemoryProposalChoice[] } : {}),
    ...(typeof raw.submittedAt === 'string' ? { submittedAt: raw.submittedAt } : {}),
    ...(typeof raw.submittedBy === 'string' ? { submittedBy: raw.submittedBy } : {}),
    ...(raw.rejectionsRecorded === true ? { rejectionsRecorded: true } : {}),
    ...(raw.retryResetPending === true ? { retryResetPending: true } : {}),
  };
}

/** Complete an interrupted retry reset under the state lock. */
function finishProposalRetryReset(stateDir: string, appId: string, store: PersistedBotMemoryProposalStore): void {
  const pending = store.pending;
  if (!pending?.retryResetPending) return;
  const ownIds = new Set(pending.changes.map((_change, index) => `${pending.id}:${index}`));
  const entries = readMemoryRejections(stateDir, appId);
  const kept = entries.filter((entry) => !ownIds.has(entry.id));
  if (kept.length !== entries.length) writeMemoryRejections(stateDir, appId, kept);
  delete pending.submittedChoices;
  delete pending.submittedAt;
  delete pending.submittedBy;
  delete pending.rejectionsRecorded;
  delete pending.retryResetPending;
  writeBotMemoryProposalStore(stateDir, appId, store);
}

function persistProposalRejections(stateDir: string, appId: string, proposal: BotMemoryProposal): void {
  if (!proposal.submittedChoices?.includes('never')) return;
  const entries = readMemoryRejections(stateDir, appId);
  const ids = new Set(entries.map((entry) => entry.id));
  for (let index = 0; index < proposal.changes.length; index += 1) {
    if (proposal.submittedChoices[index] !== 'never') continue;
    const change = proposal.changes[index]!;
    const id = `${proposal.id}:${index}`;
    if (ids.has(id)) continue;
    entries.push({ id, category: change.category, title: change.title,
      scope: change.action,
      summary: change.action === 'update' ? (change.beforeSummary === undefined ? '' : addedMemoryLines(change.beforeSummary, change.summary)) : change.summary,
      body: change.action === 'update' ? addedMemoryLines(change.beforeBody, change.afterBody) : change.afterBody,
      createdAt: proposal.submittedAt ?? proposal.createdAt,
      sourceSessions: proposal.processedTraceSessionIds.filter((sessionId) => proposalChangeReferencesTrace(proposal, change, sessionId)) });
  }
  writeMemoryRejections(stateDir, appId, entries);
}

function proposalChangeReferencesTrace(proposal: BotMemoryProposal, change: BotMemoryProposalChange, sessionId: string): boolean {
  if (change.sourceTraceSessionIds) return change.sourceTraceSessionIds.includes(sessionId);
  const index = proposal.processedTraceSessionIds.indexOf(sessionId);
  const key = index >= 0 ? proposal.processedTraceKeys?.[index] ?? sessionId : sessionId;
  return change.sources.includes(`trace:${sanitizeSourceRef(key)}`) || change.sources.includes(`trace:${sanitizeSourceRef(sessionId)}`);
}

function removeUnwrittenProposalLinks(root: string, pagePath: string, body: string, unwritten: ReadonlySet<string>): string {
  if (!unwritten.size) return body;
  let fence: string | null = null;
  return body.split('\n').map((line) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker[0]!;
      else if (marker[0] === fence) fence = null;
      return line;
    }
    if (fence) return line;
    return line.split(/(`+[^`]*`+)/g).map((segment, index) => {
      if (index % 2) return segment;
      return segment.replace(INLINE_MD_LINK_RE, (full, _bang: string, label: string, target: string) => {
        let bare = target.trim().replace(/^<|>$/g, '').split(/[?#]/)[0] ?? '';
        try { bare = decodeURIComponent(bare); } catch { return full; }
        if (!bare || isAbsolute(bare) || /^[a-z]+:/i.test(bare)) return full;
        const targetAbs = resolve(root, dirname(pagePath), bare);
        const targetRel = relative(root, targetAbs).split(sep).join('/');
        return unwritten.has(targetRel) ? label : full;
      });
    }).join('');
  }).join('\n');
}

function readBotMemoryProposalStore(stateDir: string, appId: string): PersistedBotMemoryProposalStore {
  const path = proposalFilePath(stateDir, appId);
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return defaultProposalStore();
    logger.warn(`[bot-memory] proposal store unreadable (${code ?? 'unknown'}); failing closed`);
    throw new BotMemoryError(500, 'state_file_unreadable');
  }
  let buf: Buffer | undefined;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_PROPOSAL_STORE_BYTES) {
      throw new BotMemoryError(500, 'state_file_unreadable');
    }
    buf = readBoundedFileSync(fd, MAX_PROPOSAL_STORE_BYTES);
  } catch (err) {
    if (err instanceof BotMemoryError) throw err;
    throw new BotMemoryError(500, 'state_file_unreadable');
  } finally {
    closeSync(fd);
  }
  if (!buf) {
    throw new BotMemoryError(500, 'state_file_unreadable');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    logger.warn('[bot-memory] proposal store JSON corrupted; failing closed');
    throw new BotMemoryError(500, 'state_file_unreadable');
  }
  if (!isPlainObject(parsed)) {
    throw new BotMemoryError(500, 'state_file_unreadable');
  }
  const pending = parsed.pending == null ? null : parseProposalRecord(parsed.pending);
  if (parsed.pending != null && !pending) {
    throw new BotMemoryError(500, 'state_file_unreadable');
  }
  const lastResolved = parsed.lastResolved == null ? null : parseProposalRecord(parsed.lastResolved);
  const pendingSettlement = parsed.pendingSettlement == null
    ? null
    : parseProposalPendingSettlement(parsed.pendingSettlement);
  return {
    version: 1,
    pending: pending && pending.status === 'pending' ? pending : null,
    lastResolved,
    pendingSettlement,
  };
}

function writeBotMemoryProposalStore(
  stateDir: string,
  appId: string,
  store: PersistedBotMemoryProposalStore,
): void {
  ensureStateDir(stateDir);
  const path = proposalFilePath(stateDir, appId);
  const serialized = JSON.stringify({
    version: 1,
    pending: store.pending ?? null,
    lastResolved: store.lastResolved ?? null,
    ...(store.pendingSettlement ? { pendingSettlement: store.pendingSettlement } : {}),
  }, null, 2) + '\n';
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PROPOSAL_STORE_BYTES) {
    throw new BotMemoryError(500, 'state_write_failed');
  }
  atomicWriteFileSync(path, serialized, {
    mode: 0o600,
    followTargetSymlink: false,
  });
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function verifyProposalCallbackRef(
  proposal: BotMemoryProposal,
  opts?: { cardNonce?: string; cardMessageId?: string },
): void {
  if (opts?.cardNonce !== undefined) {
    if (typeof opts.cardNonce !== 'string' || !safeEqualString(opts.cardNonce, proposal.nonce)) {
      throw new BotMemoryError(403, 'invalid_card_nonce');
    }
  }
  if (opts?.cardMessageId !== undefined) {
    if (
      typeof opts.cardMessageId !== 'string'
      || !proposal.cardMessageId
      || !safeEqualString(opts.cardMessageId, proposal.cardMessageId)
    ) {
      throw new BotMemoryError(403, 'invalid_card_message');
    }
  }
}

export function getBotMemoryProposal(
  appId: string,
  proposalId: string,
  opts?: BotMemoryOptions,
): BotMemoryProposal | null {
  if (!proposalId || typeof proposalId !== 'string') return null;
  const resolved = resolveOptions(opts);
  const store = readBotMemoryProposalStore(resolved.stateDir, appId);
  if (store.pending?.id === proposalId) return store.pending;
  if (store.lastResolved?.id === proposalId) return store.lastResolved;
  return null;
}

export function setBotMemoryProposalCardRef(
  appId: string,
  proposalId: string,
  ref: { cardMessageId: string; ownerOpenId: string },
  opts?: BotMemoryOptions,
): void {
  if (!proposalId || typeof proposalId !== 'string') return;
  const resolved = resolveOptions(opts);
  const store = readBotMemoryProposalStore(resolved.stateDir, appId);
  if (store.pending?.id === proposalId) {
    store.pending = {
      ...store.pending,
      ...(ref.cardMessageId ? { cardMessageId: ref.cardMessageId } : {}),
      ...(ref.ownerOpenId ? { ownerOpenId: ref.ownerOpenId } : {}),
    };
    writeBotMemoryProposalStore(resolved.stateDir, appId, store);
    return;
  }
  // If card creation finished after the proposal was already resolved (e.g. approved in Dashboard),
  // record the card ref on lastResolved and immediately trigger a refresh so no live buttons remain.
  if (store.lastResolved?.id === proposalId) {
    const updatedResolved: BotMemoryProposal = {
      ...store.lastResolved,
      ...(ref.cardMessageId ? { cardMessageId: ref.cardMessageId } : {}),
      ...(ref.ownerOpenId ? { ownerOpenId: ref.ownerOpenId } : {}),
    };
    store.lastResolved = updatedResolved;
    writeBotMemoryProposalStore(resolved.stateDir, appId, store);
    if (ref.cardMessageId) {
      void notifyProposalResolvedBestEffort(appId, updatedResolved);
    }
  }
}

async function notifyProposalResolvedBestEffort(appId: string, proposal: BotMemoryProposal): Promise<void> {
  const onResolved = getEffectiveProposalOnResolvedHook();
  if (!onResolved) return;
  try {
    await onResolved(appId, proposal);
  } catch (err) {
    logger.warn(`[bot-memory] proposal onResolved hook failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export type ResolveBotMemoryProposalOptions = BotMemoryOptions & {
  resolvedBy?: string;
  cardNonce?: string;
  cardMessageId?: string;
  choices?: BotMemoryProposalChoice[];
};

export interface ResolveBotMemoryProposalResult {
  ok: true;
  proposal: BotMemoryProposal;
  overview: BotMemoryOverview;
}

let proposalAfterCommitHook: (() => void) | undefined;
export function __testOnly_setProposalAfterCommitHook(hook?: () => void): void {
  proposalAfterCommitHook = hook;
}

export async function approveBotMemoryProposal(
  appId: string,
  proposalId: string,
  opts?: ResolveBotMemoryProposalOptions,
): Promise<ResolveBotMemoryProposalResult> {
  if (!proposalId || typeof proposalId !== 'string') {
    throw new BotMemoryError(400, 'invalid_proposal_id');
  }
  const resolved = resolveOptions(opts);
  const resolvedBy = opts?.resolvedBy ?? 'dashboard';
  let resolvedProposal: BotMemoryProposal | null = null;
  let conflictErr: BotMemoryError | null = null;

  const markConflictLocked = async (
    proposal: BotMemoryProposal,
    conflictPaths: string[],
    resolvedAt: string,
  ): Promise<{ proposal: BotMemoryProposal; updated: boolean; latestStatus?: BotMemoryProposalStatus }> => {
    let persistedConflict: BotMemoryProposal = {
      ...proposal,
      status: 'conflict',
      resolvedAt,
      resolvedBy,
      conflictPaths,
    };
    let updated = false;
    let latestStatus: BotMemoryProposalStatus | undefined;
    await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, () => {
      if (resolved.current && !resolved.current()) throw new BotMemoryError(409, 'configuration_changed');
      const store = readBotMemoryProposalStore(resolved.stateDir, appId);
      if (store.pending?.id === proposal.id) {
        persistedConflict = {
          ...proposal,
          ...(store.pending.cardMessageId ? { cardMessageId: store.pending.cardMessageId } : {}),
          ...(store.pending.ownerOpenId ? { ownerOpenId: store.pending.ownerOpenId } : {}),
          status: 'conflict',
          resolvedAt,
          resolvedBy,
          conflictPaths,
        };
        store.pending = null;
        store.lastResolved = persistedConflict;
        writeBotMemoryProposalStore(resolved.stateDir, appId, store);
        updated = true;
      } else {
        latestStatus = store.lastResolved?.id === proposal.id ? store.lastResolved.status : undefined;
      }
    });
    return { proposal: persistedConflict, updated, latestStatus };
  };

  try {
    await withPinnedWikiLock(appId, opts, async ({ bot, inspected }) => {
      let choicesPersisted = false;
      let passedCommit = false;
      try {
        const recoveredState = await reconcilePendingSettlement(appId, inspected.canonicalRoot, resolved);
        if (recoveredState.pendingSettlement) throw new BotMemoryError(409, 'pending_settlement_unresolved');
        const store = readBotMemoryProposalStore(resolved.stateDir, appId);
        const proposal = store.pending?.id === proposalId
          ? store.pending
          : (store.lastResolved?.id === proposalId ? store.lastResolved : null);
        if (!proposal) {
          throw new BotMemoryError(404, 'proposal_not_found');
        }
        if (proposal.status !== 'pending') {
          throw new BotMemoryError(409, 'proposal_not_pending', { status: proposal.status });
        }
        verifyProposalCallbackRef(proposal, opts);

        const choices = opts?.choices ?? proposal.changes.map(() => 'write' as const);
        if ((opts?.choices?.length === 0 && !proposal.submittedChoices) || !Array.isArray(choices) || choices.length !== proposal.changes.length
          || !choices.every((choice) => choice === 'write' || choice === 'skip' || choice === 'never')) {
          throw new BotMemoryError(400, 'invalid_proposal_choices');
        }
        if (proposal.submittedChoices && JSON.stringify(proposal.submittedChoices) !== JSON.stringify(choices)) {
          throw new BotMemoryError(409, 'proposal_choices_conflict');
        }
        await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, () => {
          assertBotCurrent(appId, bot, resolved);
          const freshStore = readBotMemoryProposalStore(resolved.stateDir, appId);
          const pending = freshStore.pending;
          if (!pending || pending.id !== proposal.id) throw new BotMemoryError(409, 'proposal_not_pending');
          if (pending.submittedChoices && JSON.stringify(pending.submittedChoices) !== JSON.stringify(choices)) {
            throw new BotMemoryError(409, 'proposal_choices_conflict');
          }
          pending.submittedChoices = [...choices];
          pending.submittedAt ??= resolved.now().toISOString();
          pending.submittedBy ??= resolvedBy;
          writeBotMemoryProposalStore(resolved.stateDir, appId, freshStore);
          choicesPersisted = true;
          if (!pending.rejectionsRecorded) {
            persistProposalRejections(resolved.stateDir, appId, pending);
            pending.rejectionsRecorded = true;
            writeBotMemoryProposalStore(resolved.stateDir, appId, freshStore);
          }
          proposal.submittedChoices = pending.submittedChoices;
          proposal.submittedAt = pending.submittedAt;
          proposal.submittedBy = pending.submittedBy;
          proposal.rejectionsRecorded = pending.rejectionsRecorded;
        });
        const selectedChanges = proposal.changes.filter((_change, index) => choices[index] === 'write');

        const now = resolved.now();
        const resolvedAt = now.toISOString();
        const dateStr = formatUtcDate(now);
        const canonicalRoot = inspected.canonicalRoot;

        if (proposal.changes.length > 0 && selectedChanges.length === 0) {
          const settlement: BotMemoryProposalPendingSettlement = {
            proposalId: proposal.id, kind: 'rejected', processedInbox: [],
            skippedInbox: [...(proposal.processedInboxKeys ?? []), ...(proposal.skippedInboxKeys ?? [])],
            processedTraces: [],
            skippedTraces: [...(proposal.processedTraceKeys ?? proposal.processedTraceSessionIds),
              ...(proposal.skippedTraceKeys ?? proposal.skippedTraceSessionIds)],
            memoryProgress: proposal.memoryProgress?.map((update) => ({ ...update, kind: 'ignored' as const })),
          };
          const rejected: BotMemoryProposal = { ...proposal, status: 'rejected', resolvedAt,
            resolvedBy: proposal.submittedBy ?? resolvedBy };
          await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
            const freshStore = readBotMemoryProposalStore(resolved.stateDir, appId);
            if (freshStore.pending?.id !== proposal.id) throw new BotMemoryError(409, 'proposal_not_pending');
            freshStore.pending = null;
            freshStore.lastResolved = rejected;
            freshStore.pendingSettlement = settlement;
            writeBotMemoryProposalStore(resolved.stateDir, appId, freshStore);
            applyMemoryProgressUpdates(resolved.stateDir, appId, proposal.id, settlement.memoryProgress ?? []);
            if (settlement.memoryProgress?.length) fresh.lastProgressTransactionId = proposal.id;
            applyProposalSettlementToState(fresh, settlement);
          });
          resolvedProposal = rejected;
          return;
        }

        if (!sameCanonicalWikiPath(proposal.wikiRoot, canonicalRoot)) {
          const res = await markConflictLocked(proposal, [proposal.wikiRoot], resolvedAt);
          if (!res.updated) {
            throw new BotMemoryError(409, 'proposal_not_pending', { status: res.latestStatus ?? 'resolved' });
          }
          resolvedProposal = res.proposal;
          conflictErr = new BotMemoryError(409, 'proposal_conflict', {
            conflictPaths: [proposal.wikiRoot],
            proposal: res.proposal,
          });
          return;
        }

        // Re-verify every target path before touching disk.
        const conflictPaths: string[] = [];
        for (const change of selectedChanges) {
          try {
            if (change.action === 'create') {
              const verified = resolveAndVerifyRelativePath(canonicalRoot, change.path, { mustExist: false });
              if (verified.stat) {
                conflictPaths.push(change.path);
              }
            } else {
              const verified = resolveAndVerifyRelativePath(canonicalRoot, change.path, { mustExist: true });
              const raw = readBoundedRegularFile(verified.absPath, BOT_MEMORY_MAX_FILE_BYTES).buf.toString('utf8');
              if (!change.beforeEtag || sha256Hex(raw) !== change.beforeEtag) {
                conflictPaths.push(change.path);
              }
            }
          } catch {
            conflictPaths.push(change.path);
          }
        }

        if (conflictPaths.length > 0) {
          const res = await markConflictLocked(proposal, conflictPaths, resolvedAt);
          if (!res.updated) {
            throw new BotMemoryError(409, 'proposal_not_pending', { status: res.latestStatus ?? 'resolved' });
          }
          resolvedProposal = res.proposal;
          conflictErr = new BotMemoryError(409, 'proposal_conflict', {
            conflictPaths,
            proposal: res.proposal,
          });
          return;
        }

        const preState = readBotMemoryState(resolved.stateDir, appId);
        if (preState.pendingSettlement) {
          throw new BotMemoryError(409, 'pending_settlement_unresolved');
        }

        // Render pages and prepare inbox archives before disk mutations.
        const plannedDirs = new Set<string>();
        const plannedPageWrites: Array<{ relPath: string; rendered: string }> = [];
        const touchedPageSet = new Set<string>();
        const touchedGitSet = new Set<string>();
        const unwrittenPaths = new Set(proposal.changes.filter((change, index) =>
          change.action === 'create' && choices[index] !== 'write').map((change) => change.path));

        for (const change of selectedChanges) {
          const dir = dirname(change.path);
          if (dir && dir !== '.') plannedDirs.add(dir);
          let existingV2: WikiFrontmatterV2Fields | undefined;
          if (change.action === 'update') {
            try {
              const existingRaw = readBoundedRegularFile(
                join(canonicalRoot, ...change.path.split('/')),
                BOT_MEMORY_MAX_FILE_BYTES,
              ).buf.toString('utf8');
              const parsedExisting = parseWikiFrontmatter(existingRaw);
              existingV2 = extractWikiFrontmatterV2Fields(parsedExisting.ok ? parsedExisting.data : undefined);
            } catch {
              // If unreadable, proceed with v1 fields only.
            }
          }
          const rendered = renderFormalPageMarkdown({
            title: change.title,
            type: change.category,
            updated: dateStr,
            summary: removeUnwrittenProposalLinks(canonicalRoot, change.path, change.summary, unwrittenPaths),
            sources: change.sources,
            v2: existingV2,
            body: removeUnwrittenProposalLinks(canonicalRoot, change.path, change.afterBody, unwrittenPaths),
          });
          if (Buffer.byteLength(rendered, 'utf8') > BOT_MEMORY_MAX_FILE_BYTES) {
            throw new BotMemoryError(413, 'file_too_large');
          }
          plannedPageWrites.push({ relPath: change.path, rendered });
          touchedPageSet.add(change.path);
          touchedGitSet.add(change.path);
        }

        const plannedArchives: Array<{
          relPath: string;
          absPath: string;
          raw: string;
          archiveRel: string;
          archivedRaw: string;
          key: string;
        }> = [];
        const allocatedArchivePaths = new Set<string>();
        const selectedInboxPaths = proposal.changes.length === 0 ? new Set(proposal.processedInboxPaths)
          : new Set(proposal.processedInboxPaths.filter((path) => {
            const stem = basename(path, '.md');
            return selectedChanges.some((change) => change.sourceInboxPaths
              ? change.sourceInboxPaths.includes(path) : change.sources.includes(`inbox:${sanitizeSourceRef(stem)}`));
          }));
        const expectedInboxKeys = proposal.processedInboxKeys !== undefined
          ? new Set(proposal.processedInboxKeys)
          : null;
        for (const relPath of proposal.processedInboxPaths) {
          if (!selectedInboxPaths.has(relPath)) continue;
          try {
            const verified = resolveAndVerifyRelativePath(canonicalRoot, relPath, { mustExist: true });
            const st = tryLstat(verified.absPath);
            if (!st || st.isSymbolicLink() || !st.isFile()) continue;
            const raw = readBoundedRegularFile(verified.absPath, BOT_MEMORY_MAX_FILE_BYTES).buf.toString('utf8');
            const key = inboxItemKey(relPath, raw);
            // Skip archiving if the user edited this inbox note after proposal creation so new edits are never lost.
            if (expectedInboxKeys && !expectedInboxKeys.has(key)) {
              continue;
            }
            plannedDirs.add('inbox/archive');
            let archiveRel = allocateArchivePath(canonicalRoot, basename(relPath));
            let suffixIdx = 2;
            while (allocatedArchivePaths.has(archiveRel)) {
              const stem = basename(relPath).replace(/\.md$/, '');
              archiveRel = `inbox/archive/${stem}-${suffixIdx}.md`;
              suffixIdx += 1;
            }
            allocatedArchivePaths.add(archiveRel);
            const archivedRaw = sanitizeCompiledText(
              rewriteArchivedInboxRelativeLinks(canonicalRoot, relPath, raw),
            );
            plannedArchives.push({
              relPath,
              absPath: verified.absPath,
              raw,
              archiveRel,
              archivedRaw,
              key,
            });
            touchedGitSet.add(relPath);
            touchedGitSet.add(archiveRel);
          } catch (err) {
            if (err instanceof BotMemoryError && err.code === 'page_not_found') continue;
            throw err;
          }
        }

        const touchedPages = [...touchedPageSet].sort(compareAscii);
        const writtenSessionIds = new Set(proposal.processedTraceSessionIds.filter((id) =>
          proposal.changes.length === 0 || selectedChanges.some((change) => proposalChangeReferencesTrace(proposal, change, id))));
        const consumedTraceKeys = proposal.processedTraceSessionIds.flatMap((id, index) => writtenSessionIds.has(id)
          ? [proposal.processedTraceKeys?.[index] ?? id] : []);
        const skippedTraceKeys = [
          ...(proposal.skippedTraceKeys ?? proposal.skippedTraceSessionIds),
          ...proposal.processedTraceSessionIds.flatMap((id, index) => !writtenSessionIds.has(id)
            ? [proposal.processedTraceKeys?.[index] ?? id] : []),
        ];
        const skippedInboxKeys = [...(proposal.skippedInboxKeys ?? []), ...(proposal.processedInboxKeys ?? [])
          .filter((key) => ![...selectedInboxPaths].some((path) => key.startsWith(`${path}@`)))];
        const selectedProgress = proposal.memoryProgress?.map((update) => ({ ...update,
          kind: writtenSessionIds.has(update.sessionId) ? 'written' as const : 'ignored' as const }));
        const newlyProcessedInbox = plannedArchives.map((a) => a.key);
        const pageRefs = touchedPages.map((p) => `\`${p}\``).join(', ');
        const logSummary = [
          `Approved proposal ${proposal.id}: ${newlyProcessedInbox.length} inbox note(s) and ${consumedTraceKeys.length} trace(s)`,
          skippedTraceKeys.length > 0 ? `(skipped ${skippedTraceKeys.length})` : '',
          touchedPages.length > 0 ? `into ${pageRefs}` : '(no page updates)',
        ].filter(Boolean).join(' ') + '.';
        const nextLogContent = appendLogEntry(canonicalRoot, dateStr, logSummary);
        touchedGitSet.add('index.md');
        touchedGitSet.add('log.md');
        const touchedGitPaths = [...touchedGitSet].sort(compareAscii);

        const repoState = await inspectGitRepoState(canonicalRoot, resolved.homeDir);
        if (repoState === 'git_error') {
          throw new BotMemoryError(500, 'git_commit_failed');
        }
        const hasGitRepo = repoState === 'git_repo';
        let preCommitHead: string | null = null;
        let preCommitHeadStatus: 'present' | 'unborn' | undefined;
        let preIndexEntries: Record<string, PendingSettlementPreIndexEntry | null> | undefined;
        if (hasGitRepo) {
          const headProbe = await probeGitHead(canonicalRoot, resolved.homeDir);
          if (headProbe.status === 'error') {
            throw new BotMemoryError(500, 'git_commit_failed');
          }
          const conflictCheck = await checkGitStagedConflicts(
            canonicalRoot,
            resolved.homeDir,
            touchedGitPaths,
            headProbe.status,
          );
          if (!conflictCheck.ok) {
            throw new BotMemoryError(conflictCheck.status, conflictCheck.error);
          }
          preCommitHeadStatus = headProbe.status;
          preCommitHead = headProbe.status === 'present' ? headProbe.sha : null;
          const preIndex = await readGitIndexEntries(canonicalRoot, resolved.homeDir, touchedGitPaths);
          if (!preIndex.ok) throw new BotMemoryError(500, 'git_commit_failed');
          preIndexEntries = preIndex.entries;
        }

        const backup = new WikiBackupTracker(canonicalRoot);
        for (const w of plannedPageWrites) {
          backup.snapshot(w.relPath);
          backup.recordWritten(w.relPath, w.rendered);
        }
        for (const arch of plannedArchives) {
          backup.snapshot(arch.relPath);
          backup.snapshot(arch.archiveRel);
          backup.recordDeleted(arch.relPath);
          backup.recordWritten(arch.archiveRel, arch.archivedRaw);
        }
        backup.snapshot('index.md');
        backup.snapshot('log.md');
        backup.recordWritten('log.md', nextLogContent);

        const summary: BotMemoryCompileSummary = {
          compiledAt: resolvedAt,
          changed: touchedPages.length > 0 || newlyProcessedInbox.length > 0,
          processedInbox: newlyProcessedInbox.length,
          processedTraces: consumedTraceKeys.length,
          skippedTraces: skippedTraceKeys.length,
          touchedPages,
        };
        const journal = backup.writeRecoveryJournal(resolved.stateDir, proposal.id, { includeUnwrittenSnapshots: true });
        let journalEntries = journal.entries;
        const pending: PendingCompileSettlement = {
          batchId: proposal.id, stage: 'applying', repoMode: hasGitRepo ? 'git' : 'plain',
          runId: `proposal-${proposal.id}`, wikiRoot: canonicalRoot, preCommitHead,
          ...(preCommitHeadStatus ? { preCommitHeadStatus } : {}), hasGitRepo, compiledAt: resolvedAt,
          newlyProcessedInbox, blockedInboxKeys: skippedInboxKeys,
          proposalResolution: { proposalId: proposal.id, resolvedAt, resolvedBy: proposal.submittedBy ?? resolvedBy },
          consumedTraceKeys, skippedTraceKeys, memoryProgress: selectedProgress, touchedPages,
          expectedFiles: journal.expectedFiles, stagedPaths: [], ...(preIndexEntries ? { preIndexEntries } : {}),
          archivedInboxPaths: plannedArchives.map((arch) => ({ from: arch.relPath, to: arch.archiveRel, postSha256: sha256Hex(arch.archivedRaw) })),
          journalDirIdentity: journal.journalDirIdentity, journalEntries: journal.entries,
          createdDirs: [], rootIdentity: journal.rootIdentity, lintWarnings: 0, hasWikiMutations: true,
          summary, isFinalBatch: false,
        };
        try {
          await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
            if (fresh.pendingSettlement) throw new BotMemoryError(409, 'pending_settlement_unresolved');
            fresh.pendingSettlement = pending;
          });
        } catch (error) {
          cleanupTrustedJournalDir(resolved.stateDir, proposal.id, journal.entries, journal.journalDirIdentity);
          backup.dispose();
          throw error;
        }

        let lintWarnings = 0;
        let commitSha: string | null = null;
        try {
          assertBotCurrent(appId, bot, resolved);
          for (const dir of [...plannedDirs].sort(compareAscii)) {
            backup.ensureDir(dir);
          }
          for (const w of plannedPageWrites) {
            writeWikiFileSafe(canonicalRoot, w.relPath, w.rendered);
          }
          for (const arch of plannedArchives) {
            const archiveAbs = join(canonicalRoot, ...arch.archiveRel.split('/'));
            if (arch.archivedRaw === arch.raw) {
              renameSync(arch.absPath, archiveAbs);
            } else {
              writeWikiFileSafe(canonicalRoot, arch.archiveRel, arch.archivedRaw);
              unlinkSync(arch.absPath);
            }
          }
          writeWikiFileSafe(canonicalRoot, 'log.md', nextLogContent);
          const rebuilt = rebuildIndexMarkdown(canonicalRoot);
          backup.recordWritten('index.md', rebuilt.content);
          const beforeIndex = backup.buildUpdatedJournalExpectations(journalEntries);
          journalEntries = beforeIndex.entries;
          await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
            if (!fresh.pendingSettlement || isUnverifiablePendingSettlement(fresh.pendingSettlement)
              || fresh.pendingSettlement.batchId !== proposal.id) throw new BotMemoryError(409, 'pending_settlement_unresolved');
            fresh.pendingSettlement = { ...fresh.pendingSettlement, expectedFiles: beforeIndex.expectedFiles,
              journalEntries: beforeIndex.entries, createdDirs: beforeIndex.createdDirs };
          });
          writeWikiFileSafe(canonicalRoot, 'index.md', rebuilt.content);

          const lint = lintCompiledWiki(canonicalRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES });
          const lintIssues = lintReportIssues(lint);
          if (lintIssues.length > 0) {
            throw new BotMemoryError(409, 'lint_failed', { errors: lintIssues });
          }
          lintWarnings = lint.warnings.length;
          assertBotCurrent(appId, bot, resolved);

          const committing = backup.buildUpdatedJournalExpectations(journalEntries);
          journalEntries = committing.entries;
          await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
            if (!fresh.pendingSettlement || isUnverifiablePendingSettlement(fresh.pendingSettlement)
              || fresh.pendingSettlement.batchId !== proposal.id) throw new BotMemoryError(409, 'pending_settlement_unresolved');
            fresh.pendingSettlement = { ...fresh.pendingSettlement, stage: 'committing',
              expectedFiles: committing.expectedFiles, stagedPaths: hasGitRepo ? touchedGitPaths : [],
              journalEntries: committing.entries, createdDirs: committing.createdDirs, lintWarnings };
          });

          if (hasGitRepo) {
            const commitRes = await gitCommitExactPaths(
              canonicalRoot,
              resolved.homeDir,
              touchedGitPaths,
              `memory proposal ${proposal.id}: ${touchedPages.length} page(s)`,
              { trailer: `Botmux-Memory-Batch: ${proposal.id}`, requireGitRepo: true },
            );
            if (!commitRes.ok) {
              if (commitRes.error === 'git_reset_failed') {
                throw new BotMemoryError(commitRes.status, 'git_reset_failed', {
                  paths: commitRes.failedPaths,
                  indexDirty: true,
                });
              }
              throw new BotMemoryError(commitRes.status, commitRes.error);
            }
            if (!commitRes.committed) {
              throw new BotMemoryError(500, 'git_commit_failed');
            }
            commitSha = commitRes.sha;
          }
          backup.dispose();
        } catch (err) {
          if (!(err instanceof BotMemoryError && err.code === 'git_reset_failed')) {
            backup.restore();
            try { await reconcilePendingSettlement(appId, canonicalRoot, resolved); } catch { /* preserve journal for retry */ }
          }
          throw err;
        }

        passedCommit = true;
        proposalAfterCommitHook?.();

        const settlement: BotMemoryProposalPendingSettlement = {
          proposalId: proposal.id,
          kind: 'applied',
          processedInbox: newlyProcessedInbox,
          skippedInbox: skippedInboxKeys,
          processedTraces: consumedTraceKeys,
          skippedTraces: skippedTraceKeys,
          memoryProgress: selectedProgress,
          compiledAt: resolvedAt,
          summary,
          lintWarnings,
        };
        let persistedApplied: BotMemoryProposal = {
          ...proposal,
          status: 'applied',
          resolvedAt,
          resolvedBy: proposal.submittedBy ?? resolvedBy,
          commitSha,
        };

        await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
          const freshStore = readBotMemoryProposalStore(resolved.stateDir, appId);
          if (freshStore.pending?.id === proposal.id) {
            persistedApplied = {
              ...proposal,
              ...(freshStore.pending.cardMessageId ? { cardMessageId: freshStore.pending.cardMessageId } : {}),
              ...(freshStore.pending.ownerOpenId ? { ownerOpenId: freshStore.pending.ownerOpenId } : {}),
              status: 'applied',
              resolvedAt,
              resolvedBy: freshStore.pending.submittedBy ?? proposal.submittedBy ?? resolvedBy,
              commitSha,
            };
            freshStore.pending = null;
            freshStore.lastResolved = persistedApplied;
            freshStore.pendingSettlement = settlement;
            writeBotMemoryProposalStore(resolved.stateDir, appId, freshStore);
          }
          applyMemoryProgressUpdates(resolved.stateDir, appId, proposal.id, settlement.memoryProgress ?? []);
          if (settlement.memoryProgress?.length) fresh.lastProgressTransactionId = proposal.id;
          applyProposalSettlementToState(fresh, settlement);
          if (fresh.pendingSettlement && !isUnverifiablePendingSettlement(fresh.pendingSettlement)
            && fresh.pendingSettlement.batchId === proposal.id) fresh.pendingSettlement = null;
        });

        cleanupTrustedJournalDir(resolved.stateDir, proposal.id, journalEntries, journal.journalDirIdentity);
        activeOwnerNoteKeys(canonicalRoot, resolved.stateDir, appId);

        resolvedProposal = persistedApplied;
      } catch (error) {
        // Only release choices after rollback is verifiably complete. A persisted
        // reset marker makes removal of this proposal's rejections restartable.
        if (choicesPersisted && !passedCommit && !(error instanceof BotMemoryError && error.code === 'git_reset_failed')) {
          try {
            const state = await reconcilePendingSettlement(appId, inspected.canonicalRoot, resolved);
            if (!state.pendingSettlement) {
              await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, () => {
                const freshStore = readBotMemoryProposalStore(resolved.stateDir, appId);
                if (freshStore.pending?.id !== proposalId || freshStore.pending.status !== 'pending') return;
                freshStore.pending.retryResetPending = true;
                writeBotMemoryProposalStore(resolved.stateDir, appId, freshStore);
                finishProposalRetryReset(resolved.stateDir, appId, freshStore);
              });
            }
          } catch { /* Keep the journal or reset marker for recovery. */ }
        }
        throw error;
      }
    });
  } catch (err) {
    // If wiki became disabled/invalid after proposal creation, mark pending proposal as conflict.
    if (
      err instanceof BotMemoryError
      && (err.code === 'memory_not_enabled' || err.code === 'wiki_root_invalid' || err.code === 'wiki_not_initialized')
    ) {
      const store = readBotMemoryProposalStore(resolved.stateDir, appId);
      if (store.pending?.id === proposalId) {
        verifyProposalCallbackRef(store.pending, opts);
        const choices = opts?.choices ?? store.pending.changes.map(() => 'write' as const);
        if ((opts?.choices?.length === 0 && !store.pending.submittedChoices) || !Array.isArray(choices) || choices.length !== store.pending.changes.length
          || !choices.every((choice) => choice === 'write' || choice === 'skip' || choice === 'never')) {
          throw new BotMemoryError(400, 'invalid_proposal_choices');
        }
        await withQueuedLock(resolved.stateDir, wikiLockStem(store.pending.wikiRoot), resolved.lockWaitMs, async () => {
          await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, () => {
            if (resolved.current && !resolved.current()) throw new BotMemoryError(409, 'configuration_changed');
            const latest = readBotMemoryProposalStore(resolved.stateDir, appId);
            if (latest.pending?.id !== proposalId) throw new BotMemoryError(409, 'proposal_not_pending');
            if (latest.pending.submittedChoices && JSON.stringify(latest.pending.submittedChoices) !== JSON.stringify(choices)) {
              throw new BotMemoryError(409, 'proposal_choices_conflict');
            }
            latest.pending.submittedChoices = [...choices];
            latest.pending.submittedAt ??= resolved.now().toISOString();
            latest.pending.submittedBy ??= resolvedBy;
            writeBotMemoryProposalStore(resolved.stateDir, appId, latest);
            persistProposalRejections(resolved.stateDir, appId, latest.pending);
            latest.pending.rejectionsRecorded = true;
            writeBotMemoryProposalStore(resolved.stateDir, appId, latest);
          });
        });
        const latest = readBotMemoryProposalStore(resolved.stateDir, appId).pending;
        if (!latest || latest.id !== proposalId) throw new BotMemoryError(409, 'proposal_not_pending');
        const res = await markConflictLocked(
          latest,
          [latest.wikiRoot],
          resolved.now().toISOString(),
        );
        if (!res.updated) {
          throw new BotMemoryError(409, 'proposal_not_pending', { status: res.latestStatus ?? 'resolved' });
        }
        await notifyProposalResolvedBestEffort(appId, res.proposal);
        throw new BotMemoryError(409, 'proposal_conflict', {
          conflictPaths: [store.pending.wikiRoot],
          proposal: res.proposal,
        });
      }
    }
    throw err;
  }

  if (resolvedProposal) {
    await notifyProposalResolvedBestEffort(appId, resolvedProposal);
  }
  if (conflictErr) {
    throw conflictErr;
  }
  const overview = await getBotMemoryOverview(appId, opts);
  return {
    ok: true,
    proposal: resolvedProposal!,
    overview,
  };
}

export async function rejectBotMemoryProposal(
  appId: string,
  proposalId: string,
  opts?: ResolveBotMemoryProposalOptions,
): Promise<ResolveBotMemoryProposalResult> {
  if (!proposalId || typeof proposalId !== 'string') {
    throw new BotMemoryError(400, 'invalid_proposal_id');
  }
  const resolved = resolveOptions(opts);
  const resolvedBy = opts?.resolvedBy ?? 'dashboard';
  const initialBot = getRegisteredBotOrThrow(appId);
  let rejectedProposal!: BotMemoryProposal;

  const rejectUnderStateLock = () => updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
    assertBotCurrent(appId, initialBot, resolved);
    const store = readBotMemoryProposalStore(resolved.stateDir, appId);
    const proposal = store.pending?.id === proposalId
      ? store.pending
      : (store.lastResolved?.id === proposalId ? store.lastResolved : null);
    if (!proposal) {
      throw new BotMemoryError(404, 'proposal_not_found');
    }
    if (proposal.status !== 'pending') {
      throw new BotMemoryError(409, 'proposal_not_pending', { status: proposal.status });
    }
    verifyProposalCallbackRef(proposal, opts);
    if (proposal.submittedChoices) throw new BotMemoryError(409, 'proposal_choices_conflict');

    const traceKeysToSkip = [
      ...(proposal.processedTraceKeys ?? proposal.processedTraceSessionIds),
      ...(proposal.skippedTraceKeys ?? proposal.skippedTraceSessionIds),
    ];
    const inboxKeysToSkip = [...(proposal.processedInboxKeys ?? []), ...(proposal.skippedInboxKeys ?? [])];
    const settlement: BotMemoryProposalPendingSettlement = {
      proposalId: proposal.id,
      kind: 'rejected',
      processedInbox: [],
      skippedInbox: inboxKeysToSkip,
      processedTraces: [],
      skippedTraces: traceKeysToSkip,
      memoryProgress: proposal.memoryProgress?.map((update) => ({ ...update, kind: 'ignored' as const })),
    };

    rejectedProposal = {
      ...proposal,
      status: 'rejected',
      resolvedAt: resolved.now().toISOString(),
      resolvedBy,
    };
    store.pending = null;
    store.lastResolved = rejectedProposal;
    store.pendingSettlement = settlement;
    writeBotMemoryProposalStore(resolved.stateDir, appId, store);
    applyMemoryProgressUpdates(resolved.stateDir, appId, proposal.id, settlement.memoryProgress ?? []);
    if (settlement.memoryProgress?.length) fresh.lastProgressTransactionId = proposal.id;
    applyProposalSettlementToState(fresh, settlement);
  });

  // approve holds this wiki lock across page/inbox/Git mutations and its final state CAS.
  // Use the proposal's original canonical root so rejection remains available after disable.
  const snapshot = readBotMemoryProposalStore(resolved.stateDir, appId);
  const proposal = snapshot.pending?.id === proposalId
    ? snapshot.pending
    : (snapshot.lastResolved?.id === proposalId ? snapshot.lastResolved : null);
  if (proposal) {
    await withQueuedLock(
      resolved.stateDir,
      wikiLockStem(proposal.wikiRoot),
      resolved.lockWaitMs,
      rejectUnderStateLock,
    );
  } else {
    await rejectUnderStateLock();
  }

  await notifyProposalResolvedBestEffort(appId, rejectedProposal);
  const overview = await getBotMemoryOverview(appId, opts);
  return {
    ok: true,
    proposal: rejectedProposal,
    overview,
  };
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

interface DirIdentity {
  dev: number;
  ino: number;
}

function captureDirIdentity(absDir: string): DirIdentity {
  const st = tryLstat(absDir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new BotMemoryError(400, 'invalid_path');
  }
  return { dev: st.dev, ino: st.ino };
}

function resolveAndVerifyRelativePath(
  canonicalRoot: string,
  rawPath: unknown,
  opts?: {
    mustExist?: boolean;
    checkParentSymlinks?: boolean;
    expectedDirIdentities?: ReadonlyMap<string, DirIdentity>;
  },
): {
  relPath: string;
  absPath: string;
  stat: Stats | undefined;
  dirIdentities: Map<string, DirIdentity>;
} {
  const relPath = validateRelativeMemoryPathSyntax(rawPath);
  if (!relPath) {
    throw new BotMemoryError(400, 'invalid_path');
  }
  const dirIdentities = new Map<string, DirIdentity>();
  const rootStat = tryLstat(canonicalRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new BotMemoryError(409, 'configuration_changed');
  }
  const expectedRoot = opts?.expectedDirIdentities?.get('');
  if (expectedRoot && (rootStat.dev !== expectedRoot.dev || rootStat.ino !== expectedRoot.ino)) {
    throw new BotMemoryError(409, 'configuration_changed');
  }
  dirIdentities.set('', { dev: rootStat.dev, ino: rootStat.ino });

  const segments = relPath.split('/');
  let cursor = canonicalRoot;
  let relCursor = '';
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = join(cursor, segments[i]!);
    relCursor = relCursor ? `${relCursor}/${segments[i]!}` : segments[i]!;
    const st = tryLstat(cursor);
    if (!st) {
      if (opts?.expectedDirIdentities?.has(relCursor)) {
        throw new BotMemoryError(409, 'configuration_changed');
      }
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new BotMemoryError(400, 'invalid_path');
    }
    const expectedDir = opts?.expectedDirIdentities?.get(relCursor);
    if (expectedDir && (st.dev !== expectedDir.dev || st.ino !== expectedDir.ino)) {
      throw new BotMemoryError(409, 'configuration_changed');
    }
    const real = canonicalWikiRealpath(cursor);
    if (!isPathInsideRoot(real, canonicalRoot)) {
      throw new BotMemoryError(400, 'invalid_path');
    }
    dirIdentities.set(relCursor, { dev: st.dev, ino: st.ino });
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
  return { relPath, absPath, stat, dirIdentities };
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
  env.GIT_LITERAL_PATHSPECS = '1';
  return env;
}

function execGitText(
  canonicalRoot: string,
  homeDir: string,
  args: readonly string[],
  opts?: { maxBuffer?: number },
): Promise<{ ok: true; stdout: string } | { ok: false; stderr: string; code: number | string | null }> {
  const fullArgs = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.quotepath=false',
    '--literal-pathspecs',
    '-c',
    'user.name=Botmux Memory',
    '-c',
    'user.email=botmux-memory@localhost',
    '-C',
    canonicalRoot,
    ...args,
  ];
  return new Promise((resolvePromise) => {
    try {
      execFile(
        'git',
        fullArgs,
        {
          encoding: 'utf8',
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: opts?.maxBuffer ?? GIT_TEXT_MAX_BUFFER,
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
    } catch (syncErr) {
      const code = (syncErr as NodeJS.ErrnoException & { code?: number | string })?.code ?? null;
      resolvePromise({
        ok: false,
        stderr: syncErr instanceof Error ? syncErr.message : String(syncErr),
        code,
      });
    }
  });
}

function execGitBuffer(
  canonicalRoot: string,
  homeDir: string,
  args: readonly string[],
  opts?: { maxBuffer?: number },
): Promise<{ ok: true; stdout: Buffer } | { ok: false; stderr: string }> {
  const fullArgs = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.quotepath=false',
    '--literal-pathspecs',
    '-C',
    canonicalRoot,
    ...args,
  ];
  return new Promise((resolvePromise) => {
    try {
      execFile(
        'git',
        fullArgs,
        {
          encoding: 'buffer',
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: opts?.maxBuffer ?? GIT_BLOB_MAX_BUFFER,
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
    } catch (syncErr) {
      resolvePromise({
        ok: false,
        stderr: syncErr instanceof Error ? syncErr.message : String(syncErr),
      });
    }
  });
}

export type GitRepoState = 'git_repo' | 'no_git' | 'git_error';
export type GitHeadState =
  | { status: 'present'; sha: string }
  | { status: 'unborn' }
  | { status: 'error'; detail: string };

export async function inspectGitRepoState(canonicalRoot: string, homeDir: string): Promise<GitRepoState> {
  let gitEntry: Stats;
  try {
    gitEntry = lstatSync(join(canonicalRoot, '.git'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'no_git';
    return 'git_error';
  }
  if (gitEntry.isSymbolicLink() || !gitEntry.isDirectory()) {
    return 'git_error';
  }
  const top = await execGitText(canonicalRoot, homeDir, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return 'git_error';
  const topTrimmed = top.stdout.trim();
  if (!topTrimmed) return 'git_error';
  const resolvedTop = canonicalizeMaybeMissing(topTrimmed);
  if (!sameCanonicalWikiPath(resolvedTop, canonicalRoot)) {
    return 'git_error';
  }
  return 'git_repo';
}

/**
 * Tri-state Git HEAD probe distinguishing:
 * - `present`: HEAD resolves to a valid commit SHA
 * - `unborn`: HEAD is a valid symbolic branch ref whose target ref does not exist yet
 * - `error`: subprocess/timeout/corrupt/detached-broken/inconsistent failure (must NEVER mutate index)
 */
export async function probeGitHead(canonicalRoot: string, homeDir: string): Promise<GitHeadState> {
  const rev = await execGitText(canonicalRoot, homeDir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (rev.ok) {
    const sha = rev.stdout.trim();
    if (GIT_SHA_RE.test(sha)) {
      return { status: 'present', sha };
    }
    return { status: 'error', detail: 'invalid_head_sha' };
  }
  const sym = await execGitText(canonicalRoot, homeDir, ['symbolic-ref', '--quiet', 'HEAD']);
  if (!sym.ok) {
    return { status: 'error', detail: rev.stderr.trim() || sym.stderr.trim() || 'head_probe_failed' };
  }
  const ref = sym.stdout.trim();
  if (!ref.startsWith('refs/heads/')) {
    return { status: 'error', detail: 'unexpected_head_ref' };
  }
  const showRef = await execGitText(canonicalRoot, homeDir, ['show-ref', '--verify', '--quiet', ref]);
  // Exit code 1 means the symbolic target branch genuinely does not exist yet (unborn HEAD).
  // Exit code 0 means the branch ref exists even though rev-parse HEAD failed -> treat as error!
  if (!showRef.ok && showRef.code === 1) {
    return { status: 'unborn' };
  }
  return {
    status: 'error',
    detail: showRef.ok ? 'head_probe_inconsistent' : (showRef.stderr.trim() || 'show_ref_failed'),
  };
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

async function gitResetExactPaths(
  canonicalRoot: string,
  homeDir: string,
  paths: readonly string[],
  headStatus: 'present' | 'unborn',
): Promise<boolean> {
  if (paths.length === 0) return true;
  if (headStatus === 'unborn') {
    const rm = await execGitText(canonicalRoot, homeDir, [
      'rm',
      '--cached',
      '--ignore-unmatch',
      '--quiet',
      '--',
      ...paths,
    ]);
    if (rm.ok) return true;
    const resetFallback = await execGitText(canonicalRoot, homeDir, ['reset', '--quiet', '--', ...paths]);
    if (!resetFallback.ok) {
      logger.warn(`[bot-memory] git index cleanup failed on unborn HEAD: ${rm.stderr.trim() || resetFallback.stderr.trim()}`);
      return false;
    }
    return true;
  }
  const reset = await execGitText(canonicalRoot, homeDir, ['reset', '--quiet', '--', ...paths]);
  if (!reset.ok) {
    logger.warn(`[bot-memory] git reset cleanup failed: ${reset.stderr.trim()}`);
    return false;
  }
  return true;
}

function hashRegularFileStreamBounded(absPath: string): { sha256: string; stat: Stats } | undefined {
  let fd: number;
  try {
    fd = openSync(
      absPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
    return { sha256: hash.digest('hex'), stat };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

async function readGitIndexEntries(
  canonicalRoot: string,
  homeDir: string,
  paths: readonly string[],
): Promise<{ ok: true; entries: Record<string, PendingSettlementPreIndexEntry | null> } | { ok: false }> {
  const unique = [...new Set(paths)].filter((p) => p.length > 0 && !hasDotGitSegment(p) && !p.startsWith('/'));
  const entries: Record<string, PendingSettlementPreIndexEntry | null> = {};
  for (const p of unique) entries[p] = null;
  if (unique.length === 0) return { ok: true, entries };
  const res = await execGitText(canonicalRoot, homeDir, ['ls-files', '--stage', '-z', '--', ...unique]);
  if (!res.ok) return { ok: false };
  for (const raw of res.stdout.split('\0')) {
    if (!raw) continue;
    const tabIdx = raw.indexOf('\t');
    if (tabIdx <= 0) continue;
    const metaParts = raw.slice(0, tabIdx).split(' ');
    const relPath = raw.slice(tabIdx + 1);
    const mode = metaParts[0] ?? '';
    const blobSha = metaParts[1] ?? '';
    if (mode && blobSha) {
      entries[relPath] = { mode, blobSha };
    }
  }
  return { ok: true, entries };
}

async function checkGitStagedConflicts(
  canonicalRoot: string,
  homeDir: string,
  paths: readonly string[],
  headStatus: 'present' | 'unborn',
): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
  const unique = [...new Set(paths)].filter((p) => p.length > 0 && !hasDotGitSegment(p) && !p.startsWith('/'));
  if (unique.length === 0) return { ok: true };
  if (headStatus === 'present') {
    const cachedDiff = await execGitText(canonicalRoot, homeDir, [
      'diff',
      '--cached',
      '--name-only',
      '-z',
      '--',
      ...unique,
    ]);
    if (!cachedDiff.ok) {
      logger.warn(`[bot-memory] git diff --cached failed: ${cachedDiff.stderr.trim()}`);
      return { ok: false, error: 'git_commit_failed', status: 500 };
    }
    if (cachedDiff.stdout.length > 0) {
      return { ok: false, error: 'git_staged_conflict', status: 409 };
    }
  } else {
    const stagedFiles = await execGitText(canonicalRoot, homeDir, [
      'ls-files',
      '--stage',
      '-z',
      '--',
      ...unique,
    ]);
    if (!stagedFiles.ok) {
      logger.warn(`[bot-memory] git ls-files --stage failed: ${stagedFiles.stderr.trim()}`);
      return { ok: false, error: 'git_commit_failed', status: 500 };
    }
    if (stagedFiles.stdout.length > 0) {
      return { ok: false, error: 'git_staged_conflict', status: 409 };
    }
  }
  const unmerged = await execGitText(canonicalRoot, homeDir, [
    'ls-files',
    '--unmerged',
    '-z',
    '--',
    ...unique,
  ]);
  if (!unmerged.ok) {
    logger.warn(`[bot-memory] git ls-files --unmerged failed: ${unmerged.stderr.trim()}`);
    return { ok: false, error: 'git_commit_failed', status: 500 };
  }
  if (unmerged.stdout.length > 0) {
    return { ok: false, error: 'git_staged_conflict', status: 409 };
  }
  return { ok: true };
}

async function gitInitAndCommitInitial(
  canonicalRoot: string,
  homeDir: string,
  createdFiles: readonly string[],
  tx?: InitWikiTransaction | null,
): Promise<string> {
  const preState = await inspectGitRepoState(canonicalRoot, homeDir);
  if (preState === 'git_error') {
    throw new BotMemoryError(409, 'wiki_dir_not_empty');
  }
  let createdGitHere = false;
  if (preState === 'git_repo') {
    const headState = await probeGitHead(canonicalRoot, homeDir);
    if (headState.status === 'error') {
      throw new BotMemoryError(500, 'git_commit_failed');
    }
    if (headState.status === 'present') {
      return headState.sha;
    }
  } else {
    // R4-P1-09: Refuse `git init` if `.git` already exists in any form before claiming ownership.
    const gitAbs = join(canonicalRoot, '.git');
    if (tryLstat(gitAbs)) {
      throw new BotMemoryError(409, 'wiki_dir_not_empty');
    }
    createdGitHere = true;
    const init = await execGitText(canonicalRoot, homeDir, ['init', '-b', 'main']);
    if (!init.ok) {
      const fallback = await execGitText(canonicalRoot, homeDir, ['init']);
      if (!fallback.ok) {
        logger.warn(`[bot-memory] git init failed: ${fallback.stderr.trim()}`);
        throw new BotMemoryError(500, 'git_commit_failed');
      }
    }
    // R3-P1-06: Record `.git` (dev, ino) AND write a unique ownership marker file
    // `.git/.botmux-init-txn` immediately after `git init` succeeds so cleanup can
    // prove exclusive ownership and never delete a user-replaced `.git` directory.
    const gitSt = tryLstat(gitAbs);
    if (!gitSt || gitSt.isSymbolicLink() || !gitSt.isDirectory() || !isPathInsideRoot(canonicalWikiRealpath(gitAbs), canonicalRoot)) {
      throw new BotMemoryError(500, 'git_commit_failed');
    }
    const token = randomBytes(16).toString('hex');
    atomicWriteFileSync(join(gitAbs, GIT_INIT_TXN_MARKER), `${token}\n`, {
      mode: 0o600,
      followTargetSymlink: false,
    });
    if (tx) {
      tx.createdGitDir = true;
      tx.gitDirIdentity = { dev: gitSt.dev, ino: gitSt.ino };
      tx.gitInitToken = token;
    }
  }

  const stage = await execGitText(canonicalRoot, homeDir, ['ls-files', '--stage', '-z']);
  if (!stage.ok) {
    logger.warn(`[bot-memory] git ls-files --stage failed during init: ${stage.stderr.trim()}`);
    throw new BotMemoryError(500, 'git_commit_failed');
  }
  if (stage.stdout.length > 0) {
    if (tx) tx.gitHasExternalIndexOrObjects = true;
    throw new BotMemoryError(409, 'git_index_not_empty');
  }
  if (createdGitHere && hasAnyGitIndexOrObjects(join(canonicalRoot, '.git'))) {
    if (tx) tx.gitHasExternalIndexOrObjects = true;
    throw new BotMemoryError(409, 'git_index_not_empty');
  }

  const safeFiles = createdFiles.filter((f) => f.length > 0 && !hasDotGitSegment(f));
  if (safeFiles.length === 0) {
    throw new BotMemoryError(500, 'git_commit_failed');
  }

  const safeFileSet = new Set(safeFiles);
  if (createdGitHere && tx) {
    tx.stagedByInitFiles = [...safeFiles];
  }

  const verifyOnlyInitFilesStaged = async (): Promise<void> => {
    if (!createdGitHere || !tx) return;
    const postStage = await execGitText(canonicalRoot, homeDir, ['ls-files', '--stage', '-z']);
    if (!postStage.ok) {
      tx.gitHasExternalIndexOrObjects = true;
      return;
    }
    for (const raw of postStage.stdout.split('\0')) {
      if (!raw) continue;
      const tabIdx = raw.indexOf('\t');
      const relPath = tabIdx > 0 ? raw.slice(tabIdx + 1) : '';
      if (!safeFileSet.has(relPath)) {
        tx.gitHasExternalIndexOrObjects = true;
        return;
      }
    }
  };

  const add = await execGitText(canonicalRoot, homeDir, ['add', '--', ...safeFiles]);
  if (!add.ok) {
    logger.warn(`[bot-memory] git add failed during init: ${add.stderr.trim()}`);
    if (createdGitHere) {
      await verifyOnlyInitFilesStaged();
    } else {
      const resetOk = await gitResetExactPaths(canonicalRoot, homeDir, safeFiles, 'unborn');
      if (!resetOk) {
        throw new BotMemoryError(500, 'git_reset_failed', { paths: safeFiles, indexDirty: true });
      }
    }
    throw new BotMemoryError(500, 'git_commit_failed');
  }

  const commit = await execGitText(canonicalRoot, homeDir, [
    'commit',
    '--no-gpg-sign',
    '--only',
    '-m',
    'init: bot memory',
    '--',
    ...safeFiles,
  ]);
  if (!commit.ok) {
    logger.warn(`[bot-memory] git commit failed during init: ${commit.stderr.trim()}`);
    if (createdGitHere) {
      await verifyOnlyInitFilesStaged();
    } else {
      const resetOk = await gitResetExactPaths(canonicalRoot, homeDir, safeFiles, 'unborn');
      if (!resetOk) {
        throw new BotMemoryError(500, 'git_reset_failed', { paths: safeFiles, indexDirty: true });
      }
    }
    throw new BotMemoryError(500, 'git_commit_failed');
  }

  const head = await probeGitHead(canonicalRoot, homeDir);
  if (head.status !== 'present') {
    logger.warn(`[bot-memory] git rev-parse HEAD failed during init: ${head.status === 'error' ? head.detail : 'unborn'}`);
    throw new BotMemoryError(500, 'git_read_failed');
  }

  // R3-P1-06: Initial commit succeeded — remove the temporary init ownership marker.
  if (createdGitHere && tx?.gitDirIdentity) {
    try {
      const gitAbs = join(canonicalRoot, '.git');
      const curGitSt = tryLstat(gitAbs);
      if (
        curGitSt
        && !curGitSt.isSymbolicLink()
        && curGitSt.isDirectory()
        && curGitSt.dev === tx.gitDirIdentity.dev
        && curGitSt.ino === tx.gitDirIdentity.ino
      ) {
        const markerAbs = join(gitAbs, GIT_INIT_TXN_MARKER);
        const markerSt = tryLstat(markerAbs);
        if (markerSt && markerSt.isFile() && !markerSt.isSymbolicLink()) {
          unlinkSync(markerAbs);
        }
      }
    } catch { /* best effort */ }
  }
  return head.sha;
}

type GitCommitResult =
  | { ok: true; sha: string | null; committed: boolean; headLookupFailed?: boolean }
  | { ok: false; error: string; status: number; failedPaths?: string[] };

async function gitCommitExactPaths(
  canonicalRoot: string,
  homeDir: string,
  paths: readonly string[],
  message: string,
  opts?: { trailer?: string; requireGitRepo?: boolean },
): Promise<GitCommitResult> {
  const repoState = await inspectGitRepoState(canonicalRoot, homeDir);
  if (repoState === 'no_git') {
    // R4-P1-08: When a batch locked `repoMode='git'`, disappearing `.git` MUST fail closed.
    if (opts?.requireGitRepo) {
      logger.warn(`[bot-memory] git repo disappeared before commit for ${canonicalRoot}`);
      return { ok: false, error: 'git_commit_failed', status: 500 };
    }
    return { ok: true, sha: null, committed: false };
  }
  if (repoState === 'git_error') {
    logger.warn(`[bot-memory] git repo state error for ${canonicalRoot}`);
    return { ok: false, error: 'git_commit_failed', status: 500 };
  }
  const unique = [...new Set(paths)].filter((p) => p.length > 0 && !hasDotGitSegment(p) && !p.startsWith('/'));
  if (unique.length === 0) return { ok: true, sha: null, committed: false };

  // R2-P1-06: Tri-state HEAD probe — on probe error NEVER touch the Git index or worktree.
  const headState = await probeGitHead(canonicalRoot, homeDir);
  if (headState.status === 'error') {
    logger.warn(`[bot-memory] git HEAD probe failed (${headState.detail}); refusing to mutate index`);
    return { ok: false, error: 'git_commit_failed', status: 500 };
  }
  const conflictCheck = await checkGitStagedConflicts(canonicalRoot, homeDir, unique, headState.status);
  if (!conflictCheck.ok) {
    return conflictCheck;
  }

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
      return { ok: false, error: 'git_commit_failed', status: 500 };
    }
    trackedMissing = ls.stdout.split('\0').filter((s) => s.length > 0);
  }

  const commitTargets = [...existing, ...trackedMissing];
  if (commitTargets.length === 0) return { ok: true, sha: null, committed: false };

  if (existing.length > 0) {
    const add = await execGitText(canonicalRoot, homeDir, ['add', '--', ...existing]);
    if (!add.ok) {
      logger.warn(`[bot-memory] git add failed: ${add.stderr.trim()}`);
      const resetOk = await gitResetExactPaths(canonicalRoot, homeDir, existing, headState.status);
      if (!resetOk) {
        return { ok: false, error: 'git_reset_failed', status: 500, failedPaths: existing };
      }
      return { ok: false, error: 'git_commit_failed', status: 500 };
    }
  }
  if (trackedMissing.length > 0) {
    const rm = await execGitText(canonicalRoot, homeDir, ['rm', '--cached', '--ignore-unmatch', '--', ...trackedMissing]);
    if (!rm.ok) {
      logger.warn(`[bot-memory] git rm --cached failed: ${rm.stderr.trim()}`);
      const resetOk = await gitResetExactPaths(canonicalRoot, homeDir, commitTargets, headState.status);
      if (!resetOk) {
        return { ok: false, error: 'git_reset_failed', status: 500, failedPaths: commitTargets };
      }
      return { ok: false, error: 'git_commit_failed', status: 500 };
    }
  }

  const status = await execGitText(canonicalRoot, homeDir, ['status', '--porcelain', '-z', '--', ...commitTargets]);
  if (!status.ok) {
    logger.warn(`[bot-memory] git status failed: ${status.stderr.trim()}`);
    const resetOk = await gitResetExactPaths(canonicalRoot, homeDir, commitTargets, headState.status);
    if (!resetOk) {
      return { ok: false, error: 'git_reset_failed', status: 500, failedPaths: commitTargets };
    }
    return { ok: false, error: 'git_commit_failed', status: 500 };
  }
  if (status.stdout.length === 0) return { ok: true, sha: null, committed: false };

  const cleanMsg = sanitizeWikiSingleLine(message) || 'update: bot memory';
  const cleanTrailer = opts?.trailer ? sanitizeWikiSingleLine(opts.trailer) : '';
  const commitArgs = [
    'commit',
    '--no-gpg-sign',
    '--only',
    '-m',
    cleanMsg,
    ...(cleanTrailer ? ['-m', cleanTrailer] : []),
    '--',
    ...commitTargets,
  ];
  const commit = await execGitText(canonicalRoot, homeDir, commitArgs);
  if (!commit.ok) {
    logger.warn(`[bot-memory] git commit failed: ${commit.stderr.trim()}`);
    const resetOk = await gitResetExactPaths(canonicalRoot, homeDir, commitTargets, headState.status);
    if (!resetOk) {
      return { ok: false, error: 'git_reset_failed', status: 500, failedPaths: commitTargets };
    }
    return { ok: false, error: 'git_commit_failed', status: 500 };
  }

  const postHead = await probeGitHead(canonicalRoot, homeDir);
  if (postHead.status !== 'present') {
    logger.warn(`[bot-memory] git commit succeeded but HEAD lookup failed: ${postHead.status === 'error' ? postHead.detail : 'unborn'}`);
    return { ok: true, sha: null, committed: true, headLookupFailed: true };
  }
  return { ok: true, sha: postHead.sha, committed: true };
}

type BackupEntry =
  | { existed: true; content: Buffer; sha256: string; mode: number; tempBackupPath?: undefined; tempBackupDir?: undefined }
  | { existed: true; content?: undefined; sha256: string; mode: number; tempBackupPath: string; tempBackupDir: string }
  | { existed: false; sha256?: undefined };

type PostWriteExpectation =
  | { existed: true; sha256: string; blobSha: string }
  | { existed: false; sha256?: undefined; blobSha?: undefined };

class WikiBackupTracker {
  private readonly files = new Map<string, BackupEntry>();
  private readonly postWrite = new Map<string, PostWriteExpectation>();
  private readonly createdDirs: Array<{ relDir: string; identity: DirIdentity }> = [];
  private readonly dirIdentities = new Map<string, DirIdentity>();
  private preservedTempDirs: string[] = [];

  constructor(private readonly canonicalRoot: string) {
    this.dirIdentities.set('', captureDirIdentity(canonicalRoot));
  }

  getDirIdentities(): ReadonlyMap<string, DirIdentity> {
    return this.dirIdentities;
  }

  getPreservedBackupDirs(): readonly string[] {
    return this.preservedTempDirs;
  }

  recordWritten(relPath: string, content: string | Buffer): void {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    this.postWrite.set(relPath, {
      existed: true,
      sha256: sha256Hex(buf),
      blobSha: computeGitBlobObjectId(buf, 40),
    });
  }

  recordDeleted(relPath: string): void {
    this.postWrite.set(relPath, { existed: false });
  }

  snapshot(relPath: string, maxBytes = BOT_MEMORY_MAX_FILE_BYTES): void {
    if (this.files.has(relPath)) return;
    const verified = resolveAndVerifyRelativePath(this.canonicalRoot, relPath, {
      mustExist: false,
      expectedDirIdentities: this.dirIdentities,
    });
    for (const [dirKey, id] of verified.dirIdentities.entries()) {
      if (!this.dirIdentities.has(dirKey)) {
        this.dirIdentities.set(dirKey, id);
      }
    }
    const st = verified.stat;
    if (!st) {
      this.files.set(relPath, { existed: false });
      return;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new BotMemoryError(400, 'invalid_path');
    }
    // R2-P2-07: Oversized log.md uses a file-level temp backup instead of loading multi-MiB into RAM.
    if (relPath === 'log.md' && st.size > BOT_MEMORY_MAX_FILE_BYTES) {
      const tempBackupDir = mkdtempSync(join(tmpdir(), 'botmux-wiki-log-bak-'));
      const tempBackupPath = join(tempBackupDir, 'log.md');
      try {
        copyFileSync(verified.absPath, tempBackupPath);
      } catch (err) {
        try { rmSync(tempBackupDir, { recursive: true, force: true }); } catch { /* ignore */ }
        throw err;
      }
      const hashed = hashRegularFileStreamBounded(tempBackupPath);
      if (!hashed) {
        try { rmSync(tempBackupDir, { recursive: true, force: true }); } catch { /* ignore */ }
        throw new BotMemoryError(500, 'file_unreadable');
      }
      this.files.set(relPath, {
        existed: true,
        sha256: hashed.sha256,
        mode: st.mode & 0o777,
        tempBackupPath,
        tempBackupDir,
      });
      return;
    }
    const { buf } = readBoundedRegularFile(verified.absPath, maxBytes);
    this.files.set(relPath, { existed: true, content: buf, sha256: sha256Hex(buf), mode: st.mode & 0o777 });
  }

  /**
   * R3-P1-05 & R4-P1-04 & R4-P1-07: Materializes a crash-safe write-ahead recovery journal
   * under trusted `stateDir/journals/<batchId>` BEFORE (or updated after) disk mutations.
   * Writes `.botmux-journal-txn` ownership marker and verifies every copied backup SHA-256.
   */
  writeRecoveryJournal(
    stateDir: string,
    batchId: string,
    opts?: { includeUnwrittenSnapshots?: boolean },
  ): {
    journalDir: string;
    journalDirIdentity: DirIdentity;
    entries: PendingSettlementJournalEntry[];
    expectedFiles: PendingSettlementFileExpectation[];
    createdDirs: string[];
    rootIdentity: DirIdentity;
  } {
    const journalDir = resolveTrustedJournalDir(stateDir, batchId);
    if (!journalDir) {
      throw new BotMemoryError(500, 'state_write_failed');
    }
    const journalsRoot = join(stateDir, 'journals');
    mkdirSync(journalsRoot, { recursive: true, mode: 0o700 });
    const rootSt = tryLstat(journalsRoot);
    if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      throw new BotMemoryError(500, 'state_write_failed');
    }
    mkdirSync(journalDir, { recursive: true, mode: 0o700 });
    const jSt = tryLstat(journalDir);
    if (!jSt || jSt.isSymbolicLink() || !jSt.isDirectory()) {
      throw new BotMemoryError(500, 'state_write_failed');
    }
    atomicWriteFileSync(join(journalDir, JOURNAL_TXN_MARKER), `${batchId}\n`, {
      mode: 0o600,
      followTargetSymlink: false,
    });
    const entries: PendingSettlementJournalEntry[] = [];
    const expectedFiles: PendingSettlementFileExpectation[] = [];
    let fileIdx = 0;
    for (const [relPath, pre] of this.files.entries()) {
      const post = this.postWrite.get(relPath);
      if (!post && !opts?.includeUnwrittenSnapshots) continue;
      let backupFileName: string | undefined;
      if (pre.existed) {
        backupFileName = `f-${fileIdx}.bak`;
        fileIdx += 1;
        const dst = join(journalDir, backupFileName);
        if (pre.tempBackupPath !== undefined) {
          copyFileSync(pre.tempBackupPath, dst);
        } else {
          atomicWriteFileSync(dst, pre.content!, { mode: 0o600, followTargetSymlink: false });
        }
        const verified = hashRegularFileStreamBounded(dst);
        if (!verified || verified.sha256 !== pre.sha256) {
          throw new BotMemoryError(500, 'state_write_failed');
        }
      }
      const postSha256 = post ? (post.existed ? post.sha256 : null) : null;
      const postBlobSha = post ? (post.existed ? post.blobSha : null) : null;
      entries.push({
        relPath,
        existedBefore: pre.existed,
        ...(pre.existed ? { mode: pre.mode } : {}),
        ...(backupFileName ? { backupFileName } : {}),
        preSha256: pre.existed ? pre.sha256 : null,
        postSha256,
        postBlobSha,
      });
      if (post) {
        expectedFiles.push({ relPath, postSha256, postBlobSha });
      }
    }
    return {
      journalDir,
      journalDirIdentity: { dev: jSt.dev, ino: jSt.ino },
      entries,
      expectedFiles,
      createdDirs: this.createdDirs.map((d) => d.relDir),
      rootIdentity: this.dirIdentities.get('')!,
    };
  }

  /**
   * Builds updated post-write journal entries/expectations reusing previously written
   * pre-write backup filenames so Phase 3 can write WAL before disk mutations and then
   * advance pendingSettlement to `stage: 'committing'` once writes finish.
   */
  buildUpdatedJournalExpectations(
    priorEntries: readonly PendingSettlementJournalEntry[],
  ): {
    entries: PendingSettlementJournalEntry[];
    expectedFiles: PendingSettlementFileExpectation[];
    createdDirs: string[];
  } {
    const backupNameByPath = new Map<string, string>();
    for (const e of priorEntries) {
      if (e.backupFileName) backupNameByPath.set(e.relPath, e.backupFileName);
    }
    const entries: PendingSettlementJournalEntry[] = [];
    const expectedFiles: PendingSettlementFileExpectation[] = [];
    for (const [relPath, pre] of this.files.entries()) {
      const post = this.postWrite.get(relPath);
      if (!post) continue;
      const postSha256 = post.existed ? post.sha256 : null;
      const postBlobSha = post.existed ? post.blobSha : null;
      const backupFileName = backupNameByPath.get(relPath);
      entries.push({
        relPath,
        existedBefore: pre.existed,
        ...(pre.existed ? { mode: pre.mode } : {}),
        ...(backupFileName ? { backupFileName } : {}),
        preSha256: pre.existed ? pre.sha256 : null,
        postSha256,
        postBlobSha,
      });
      expectedFiles.push({ relPath, postSha256, postBlobSha });
    }
    return {
      entries,
      expectedFiles,
      createdDirs: this.createdDirs.map((d) => d.relDir),
    };
  }

  ensureDir(relDir: string): string {
    const rootNow = captureDirIdentity(this.canonicalRoot);
    const rootExpected = this.dirIdentities.get('')!;
    if (rootNow.dev !== rootExpected.dev || rootNow.ino !== rootExpected.ino) {
      throw new BotMemoryError(409, 'configuration_changed');
    }
    const segments = relDir.split('/').filter((s) => s.length > 0 && s !== '.');
    let cursor = this.canonicalRoot;
    let relCursor = '';
    for (const seg of segments) {
      if (seg === '..' || isDotGitSegment(seg)) throw new BotMemoryError(400, 'invalid_path');
      cursor = join(cursor, seg);
      relCursor = relCursor ? `${relCursor}/${seg}` : seg;
      const st = tryLstat(cursor);
      let actualId: DirIdentity;
      if (st) {
        if (st.isSymbolicLink() || !st.isDirectory()) throw new BotMemoryError(400, 'invalid_path');
        actualId = { dev: st.dev, ino: st.ino };
        const prev = this.dirIdentities.get(relCursor);
        if (prev && (prev.dev !== actualId.dev || prev.ino !== actualId.ino)) {
          throw new BotMemoryError(409, 'configuration_changed');
        }
      } else {
        mkdirSync(cursor, { mode: 0o755 });
        const createdSt = lstatSync(cursor);
        actualId = { dev: createdSt.dev, ino: createdSt.ino };
        this.createdDirs.push({ relDir: relCursor, identity: actualId });
      }
      const real = canonicalWikiRealpath(cursor);
      if (!isPathInsideRoot(real, this.canonicalRoot)) throw new BotMemoryError(400, 'invalid_path');
      this.dirIdentities.set(relCursor, actualId);
    }
    return cursor;
  }

  dispose(): void {
    for (const state of this.files.values()) {
      if (state.existed && state.tempBackupDir) {
        try { rmSync(state.tempBackupDir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    }
  }

  /**
   * R3-P1-07: Non-destructive rollback restore.
   * - Verifies root and pinned parent directory (dev, ino) before touching any path.
   * - For every mutated file, verifies current disk content STILL matches this
   *   transaction's post-write SHA-256 (or deleted state). Any external edit is
   *   preserved untouched and marks `restorationIncomplete = true`.
   * - On incomplete restoration (or `preserveTempBackups`), NEVER disposes temp backup
   *   material in `finally` and throws `BotMemoryError(409, 'recovery_incomplete')`.
   */
  restore(opts?: { preserveTempBackups?: boolean }): void {
    let restorationIncomplete = false;
    const skippedPaths: string[] = [];
    let fatalError: unknown = null;

    const recordTempBackups = (): void => {
      this.preservedTempDirs = [];
      for (const state of this.files.values()) {
        if (state.existed && state.tempBackupDir) {
          this.preservedTempDirs.push(state.tempBackupDir);
        }
      }
    };

    try {
      const rootNow = tryLstat(this.canonicalRoot);
      const rootExpected = this.dirIdentities.get('')!;
      if (
        !rootNow
        || rootNow.isSymbolicLink()
        || !rootNow.isDirectory()
        || rootNow.dev !== rootExpected.dev
        || rootNow.ino !== rootExpected.ino
      ) {
        logger.warn('[bot-memory] rollback restore aborted: wiki root directory identity changed');
        restorationIncomplete = true;
        recordTempBackups();
        throw new BotMemoryError(409, 'recovery_incomplete', {
          restorationIncomplete: true,
          reason: 'root_identity_changed',
          preservedBackups: this.preservedTempDirs,
        });
      }

      for (const [relPath, state] of this.files.entries()) {
        let verified: ReturnType<typeof resolveAndVerifyRelativePath>;
        try {
          verified = resolveAndVerifyRelativePath(this.canonicalRoot, relPath, {
            mustExist: false,
            expectedDirIdentities: this.dirIdentities,
          });
        } catch (err) {
          logger.warn(`[bot-memory] rollback restore skipped ${relPath}: parent directory identity changed`);
          restorationIncomplete = true;
          skippedPaths.push(relPath);
          if (fatalError === null) fatalError = err;
          continue;
        }
        const abs = verified.absPath;
        const post = this.postWrite.get(relPath);
        const cur = tryLstat(abs);

        // If the file is already at its exact pre-transaction state (e.g. an error
        // occurred before this planned file was mutated), leave it untouched.
        if (state.existed) {
          if (cur && !cur.isSymbolicLink() && cur.isFile()) {
            const preCheck = hashRegularFileStreamBounded(abs);
            if (preCheck && preCheck.sha256 === state.sha256) {
              continue;
            }
          }
        } else if (!cur) {
          continue;
        }

        if (post) {
          if (post.existed) {
            if (!cur || cur.isSymbolicLink() || !cur.isFile()) {
              logger.warn(`[bot-memory] rollback restore skipped ${relPath}: file missing or replaced externally`);
              restorationIncomplete = true;
              skippedPaths.push(relPath);
              continue;
            }
            const hashed = hashRegularFileStreamBounded(abs);
            if (!hashed || hashed.sha256 !== post.sha256) {
              logger.warn(`[bot-memory] rollback restore skipped ${relPath}: external edit detected`);
              restorationIncomplete = true;
              skippedPaths.push(relPath);
              continue;
            }
          } else if (cur) {
            logger.warn(`[bot-memory] rollback restore skipped ${relPath}: file recreated externally after deletion`);
            restorationIncomplete = true;
            skippedPaths.push(relPath);
            continue;
          }
        } else {
          // Caller snapshotted this path but never recorded a write/delete for it.
          // Confirm it wasn't externally modified, then leave untouched.
          if (state.existed) {
            if (!cur || cur.isSymbolicLink() || !cur.isFile()) {
              restorationIncomplete = true;
              skippedPaths.push(relPath);
              continue;
            }
            const hashed = hashRegularFileStreamBounded(abs);
            if (!hashed || hashed.sha256 !== state.sha256) {
              restorationIncomplete = true;
              skippedPaths.push(relPath);
            }
          } else if (cur) {
            restorationIncomplete = true;
            skippedPaths.push(relPath);
          }
          continue;
        }

        if (state.existed) {
          if (cur && (cur.isSymbolicLink() || !cur.isFile())) {
            restorationIncomplete = true;
            skippedPaths.push(relPath);
            continue;
          }
          if (state.tempBackupPath !== undefined) {
            const tmpDest = `${abs}.restore-${process.pid}-${randomBytes(4).toString('hex')}`;
            try {
              copyFileSync(state.tempBackupPath, tmpDest);
              try { chmodSync(tmpDest, state.mode); } catch { /* best effort */ }
              renameSync(tmpDest, abs);
            } catch (err) {
              try { unlinkSync(tmpDest); } catch { /* ignore */ }
              restorationIncomplete = true;
              skippedPaths.push(relPath);
              if (fatalError === null) fatalError = err;
            }
          } else {
            atomicWriteFileSync(abs, state.content!, { mode: state.mode, followTargetSymlink: false });
            try { chmodSync(abs, state.mode); } catch { /* best effort */ }
          }
        } else {
          if (cur && cur.isFile() && !cur.isSymbolicLink()) {
            unlinkSync(abs);
          }
        }
      }

      for (let i = this.createdDirs.length - 1; i >= 0; i -= 1) {
        const { relDir, identity } = this.createdDirs[i]!;
        const segments = relDir.split('/');
        let cursor = this.canonicalRoot;
        let relCursor = '';
        let chainValid = true;
        for (let s = 0; s < segments.length; s += 1) {
          cursor = join(cursor, segments[s]!);
          relCursor = relCursor ? `${relCursor}/${segments[s]!}` : segments[s]!;
          const st = tryLstat(cursor);
          const expected = this.dirIdentities.get(relCursor);
          if (
            !st
            || st.isSymbolicLink()
            || !st.isDirectory()
            || (expected && (st.dev !== expected.dev || st.ino !== expected.ino))
          ) {
            chainValid = false;
            break;
          }
        }
        if (!chainValid) {
          logger.warn(`[bot-memory] rollback dir cleanup aborted: directory identity changed (${relDir})`);
          restorationIncomplete = true;
          skippedPaths.push(relDir);
          continue;
        }
        try {
          const cur = tryLstat(cursor);
          if (
            cur
            && cur.isDirectory()
            && !cur.isSymbolicLink()
            && cur.dev === identity.dev
            && cur.ino === identity.ino
            && isDirEmpty(cursor)
          ) {
            rmdirSync(cursor);
          }
        } catch {
          // Best-effort cleanup of empty created dirs.
        }
      }

      if (restorationIncomplete) {
        recordTempBackups();
        throw new BotMemoryError(409, 'recovery_incomplete', {
          restorationIncomplete: true,
          skippedPaths,
          preservedBackups: this.preservedTempDirs,
        });
      }
      if (!opts?.preserveTempBackups) {
        this.dispose();
      } else {
        recordTempBackups();
      }
    } catch (err) {
      recordTempBackups();
      throw err;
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
  v2?: WikiFrontmatterV2Fields;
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
  const v2 = opts.v2;
  if (v2) {
    if (v2.aliases && v2.aliases.length > 0) {
      const seenAliases = new Set<string>();
      const cleanAliases: string[] = [];
      for (const entry of v2.aliases) {
        const cleaned = sanitizeWikiSingleLine(entry);
        if (!cleaned) continue;
        const key = cleaned.toLowerCase();
        if (seenAliases.has(key)) continue;
        seenAliases.add(key);
        cleanAliases.push(cleaned);
      }
      if (cleanAliases.length > 0) {
        lines.push('aliases:');
        for (const alias of cleanAliases) {
          lines.push(`  - ${JSON.stringify(alias)}`);
        }
      }
    }
    if (v2.status) {
      lines.push(`status: ${v2.status}`);
    }
    if (v2.status === 'superseded' && v2.superseded_by) {
      const cleanTarget = sanitizeWikiSingleLine(v2.superseded_by);
      if (cleanTarget) {
        lines.push(`superseded_by: ${JSON.stringify(cleanTarget)}`);
      }
    }
    if (v2.assumptions && v2.assumptions.length > 0) {
      const cleanAssumptions = v2.assumptions
        .map((s) => sanitizeWikiSingleLine(s))
        .filter((s) => s.length > 0);
      if (cleanAssumptions.length > 0) {
        lines.push('assumptions:');
        for (const item of cleanAssumptions) {
          lines.push(`  - ${JSON.stringify(item)}`);
        }
      }
    }
    if (v2.review_after) {
      const cleanReview = sanitizeWikiSingleLine(v2.review_after);
      if (cleanReview) {
        lines.push(`review_after: ${cleanReview}`);
      }
    }
    if (v2.owners && v2.owners.length > 0) {
      const cleanOwners = v2.owners
        .map((s) => sanitizeWikiSingleLine(s))
        .filter((s) => s.length > 0);
      if (cleanOwners.length > 0) {
        lines.push('owners:');
        for (const owner of cleanOwners) {
          lines.push(`  - ${JSON.stringify(owner)}`);
        }
      }
    }
    if (v2.scope) {
      const cleanScope = sanitizeWikiSingleLine(v2.scope);
      if (cleanScope) {
        lines.push(`scope: ${JSON.stringify(cleanScope)}`);
      }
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
  status: WikiPageStatus;
  supersededBy?: string;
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
      const v2 = extractWikiFrontmatterV2Fields(fm);
      const status: WikiPageStatus = v2.status ?? 'active';
      pages.push({
        relPath: file.relPath,
        type: pageType,
        title,
        summary,
        status,
        ...(v2.superseded_by ? { supersededBy: v2.superseded_by } : {}),
      });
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
  _limits?: { maxLines?: number; maxBytes?: number },
): { content: string; truncated: boolean; lineCount: number } {
  // P2-05: Always build on-disk index.md against the full formal-page set and core
  // hard limits (WIKI_L1_HARD_MAX_LINES / WIKI_L1_HARD_MAX_BYTES) so session
  // injection budgets (`maxIndexLines` / `maxIndexBytes`) never break Gate 2 bijection.
  const maxLines = WIKI_L1_HARD_MAX_LINES;
  const maxBytes = WIKI_L1_HARD_MAX_BYTES;

  // Reuse core L1 index renderer for deterministic formal-page ranking.
  const l1Lines = renderWikiL1Index(canonicalRoot, {
    maxLines,
    maxBytes,
    maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES,
  });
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

  if (pages.length > maxLines) {
    throw new BotMemoryError(409, 'index_capacity_exceeded', {
      pageCount: pages.length,
      maxLines,
      maxBytes,
    });
  }

  const heading = readExistingIndexHeading(canonicalRoot);
  if (pages.length === 0) {
    const emptyContent = `${heading}\n\nNo formal pages yet.\n`;
    return { content: emptyContent, truncated: false, lineCount: countWikiLines(emptyContent) };
  }

  const formatEntry = (page: FormalPageMeta): string => {
    const label = escapeMarkdownBracketText(page.title);
    const target = encodeMarkdownLinkTarget(page.relPath);
    const statusPrefix = formatWikiStatusPrefix(page.status, page.supersededBy);
    const summary = escapeMarkdownBracketText(page.summary);
    return `- [${label}](${target}) — ${statusPrefix}${summary}`;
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

  // Link-only fallback: drop summaries before rejecting capacity to preserve Gate 2 bijection.
  const formatLinkOnly = (page: FormalPageMeta, maxTitleChars?: number): string => {
    const rawTitle = maxTitleChars !== undefined ? truncateChars(page.title, maxTitleChars) : page.title;
    const label = escapeMarkdownBracketText(rawTitle);
    const target = encodeMarkdownLinkTarget(page.relPath);
    return `- [${label}](${target})`;
  };
  const linkOnlyContent = `${pages.map((p) => formatLinkOnly(p)).join('\n')}\n`;
  if (countWikiLines(linkOnlyContent) <= maxLines && Buffer.byteLength(linkOnlyContent, 'utf8') <= maxBytes) {
    return { content: linkOnlyContent, truncated: false, lineCount: countWikiLines(linkOnlyContent) };
  }

  const shortLinkOnlyContent = `${pages.map((p) => formatLinkOnly(p, 40)).join('\n')}\n`;
  if (countWikiLines(shortLinkOnlyContent) <= maxLines && Buffer.byteLength(shortLinkOnlyContent, 'utf8') <= maxBytes) {
    return { content: shortLinkOnlyContent, truncated: false, lineCount: countWikiLines(shortLinkOnlyContent) };
  }

  throw new BotMemoryError(409, 'index_capacity_exceeded', {
    pageCount: pages.length,
    maxLines,
    maxBytes,
  });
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

function lintReportIssues(report: DetailedWikiLintReport): BotMemoryLintIssue[] {
  if (Array.isArray(report.issueDetails)) {
    return report.issueDetails.map((d: WikiLintIssueDetail) => ({
      ...(d.file ? { file: d.file } : {}),
      ...(d.code ? { code: d.code } : {}),
      message: d.message,
    }));
  }
  return report.errors.map(parseLintIssue);
}

function diffNewLintIssues(
  before: readonly BotMemoryLintIssue[],
  after: readonly BotMemoryLintIssue[],
): BotMemoryLintIssue[] {
  const counts = new Map<string, number>();
  for (const issue of before) counts.set(issue.message, (counts.get(issue.message) ?? 0) + 1);
  const added: BotMemoryLintIssue[] = [];
  for (const issue of after) {
    const c = counts.get(issue.message) ?? 0;
    if (c > 0) counts.set(issue.message, c - 1);
    else added.push(issue);
  }
  return added;
}

function sanitizeSourceRef(raw: string): string {
  const safe = sanitizeCompiledText(sanitizeWikiSingleLine(raw));
  return safe.replace(/[^a-zA-Z0-9._:/-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120) || 'source';
}

function rotateLogTailAndAppend(
  tailUtf8: string,
  dateStr: string,
  safeLine: string,
): string {
  const normalized = tailUtf8.replace(/\r\n?/g, '\n');
  const firstNl = normalized.indexOf('\n');
  const completeTail = (firstNl >= 0 ? normalized.slice(firstNl + 1) : normalized)
    .replace(/^\n+/, '')
    .replace(/\s+$/, '');
  const base = completeTail
    ? `# Wiki Change Log\n\n${completeTail}`
    : '# Wiki Change Log';
  const sectionHeader = `## ${dateStr}`;
  if (base.includes(`\n${sectionHeader}\n`) || base.endsWith(`\n${sectionHeader}`)) {
    return `${base}\n${safeLine}\n`;
  }
  return `${base}\n\n${sectionHeader}\n\n${safeLine}\n`;
}

function appendLogEntry(canonicalRoot: string, dateStr: string, entryText: string): string {
  const logAbs = join(canonicalRoot, 'log.md');
  const safeLine = `- ${sanitizeCompiledText(sanitizeWikiSingleLine(entryText))}`;
  let fd: number;
  try {
    fd = openSync(
      logAbs,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return `# Wiki Change Log\n\n## ${dateStr}\n\n${safeLine}\n`;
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

    if (stat.size > BOT_MEMORY_MAX_FILE_BYTES) {
      const keepBytes = Math.min(stat.size, LOG_ROTATE_KEEP_TAIL_BYTES);
      const startPos = Math.max(0, stat.size - keepBytes);
      const buf = Buffer.allocUnsafe(keepBytes);
      let offset = 0;
      while (offset < keepBytes) {
        const n = readSync(fd, buf, offset, keepBytes - offset, startPos + offset);
        if (n <= 0) break;
        offset += n;
      }
      return rotateLogTailAndAppend(buf.subarray(0, offset).toString('utf8'), dateStr, safeLine);
    }

    const fullBuf = readBoundedFileSync(fd, BOT_MEMORY_MAX_FILE_BYTES);
    if (!fullBuf) {
      throw new BotMemoryError(500, 'file_unreadable');
    }
    const existing = fullBuf.toString('utf8');
    if (!existing.trim()) {
      return `# Wiki Change Log\n\n## ${dateStr}\n\n${safeLine}\n`;
    }
    const normalized = existing.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
    const sectionHeader = `## ${dateStr}`;
    const candidate =
      normalized.includes(`\n${sectionHeader}\n`) || normalized.endsWith(`\n${sectionHeader}`)
        ? `${normalized}\n${safeLine}\n`
        : `${normalized}\n\n${sectionHeader}\n\n${safeLine}\n`;

    if (Buffer.byteLength(candidate, 'utf8') > BOT_MEMORY_MAX_FILE_BYTES) {
      const rawBuf = Buffer.from(normalized, 'utf8');
      const keepBytes = Math.min(rawBuf.byteLength, LOG_ROTATE_KEEP_TAIL_BYTES);
      const tailSlice = rawBuf.subarray(rawBuf.byteLength - keepBytes).toString('utf8');
      return rotateLogTailAndAppend(tailSlice, dateStr, safeLine);
    }
    return candidate;
  } catch (err) {
    if (err instanceof BotMemoryError) throw err;
    throw new BotMemoryError(500, 'file_unreadable');
  } finally {
    closeSync(fd);
  }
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

function safeReadTraceMetaWithFingerprint(
  sessionDir: string,
): { meta: OncallTraceMeta; fingerprint: TraceFileFingerprint } | undefined {
  const metaAbs = join(sessionDir, 'meta.json');
  const st = tryLstat(metaAbs);
  if (!st || st.isSymbolicLink() || !st.isFile()) return undefined;
  let buf: Buffer;
  let stat: Stats;
  try {
    const read = readBoundedRegularFile(metaAbs, MAX_TRACE_META_BYTES);
    buf = read.buf;
    stat = read.stat;
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(buf.toString('utf8'));
    if (!isPlainObject(parsed)) return undefined;
    if (typeof parsed.sessionId !== 'string' || !parsed.sessionId.trim()) return undefined;
    if (typeof parsed.larkAppId !== 'string' || !parsed.larkAppId.trim()) return undefined;
    return {
      meta: parsed as unknown as OncallTraceMeta,
      fingerprint: {
        exists: true,
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        sha256: sha256Hex(buf),
      },
    };
  } catch {
    return undefined;
  }
}

function fingerprintRegularFileOptional(absPath: string, maxBytes: number): TraceFileFingerprint | undefined {
  const st = tryLstat(absPath);
  if (!st) return { exists: false };
  if (st.isSymbolicLink() || !st.isFile()) return undefined;
  try {
    const { buf, stat } = readBoundedRegularFile(absPath, maxBytes);
    return {
      exists: true,
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: sha256Hex(buf),
    };
  } catch {
    return undefined;
  }
}

let memoryTraceFullReadObserver: ((path: string) => void) | undefined;
export function __testOnly_setMemoryTraceFullReadObserver(observer?: (path: string) => void): void {
  memoryTraceFullReadObserver = observer;
}

function readMemoryTraceEvents(sessionDir: string): { trace: MemoryTraceTurns; fingerprint: TraceFileFingerprint } | undefined {
  try {
    memoryTraceFullReadObserver?.(sessionDir);
    const { buf, stat } = readBoundedRegularFile(join(sessionDir, 'events.jsonl'), Number.MAX_SAFE_INTEGER);
    return {
      trace: parseMemoryTraceTurns(buf.toString('utf8')),
      fingerprint: { exists: true, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, sha256: sha256Hex(buf) },
    };
  } catch (error) {
    if (error instanceof BotMemoryError && error.code === 'page_not_found') {
      return { trace: { turns: [], complete: true }, fingerprint: { exists: false } };
    }
    return undefined;
  }
}

function indexLegacyTraceCounts(keys: ReadonlySet<string>): Map<string, number[]> {
  const counts = new Map<string, number[]>();
  for (const key of keys) {
    const match = /^(.*)(?:@t|-t)(\d+)$/.exec(key);
    if (!match || !match[1] || !Number.isSafeInteger(Number(match[2]))) continue;
    const values = counts.get(match[1]) ?? [];
    values.push(Number(match[2]));
    counts.set(match[1], values);
  }
  return counts;
}

interface ReadableInboxFile {
  relPath: string;
  absPath: string;
  raw: string;
  stat: Stats;
  key: string;
}

function collectReadablePendingInboxFiles(
  canonicalRoot: string,
  processedInboxSet: ReadonlySet<string>,
): { readable: ReadableInboxFile[]; skippedPaths: string[] } {
  const readable: ReadableInboxFile[] = [];
  const skippedPaths: string[] = [];

  // Also detect top-level/nested symlinks or non-regular `.md` files under inbox/ (excluding archive & README)
  // so problem notes are logged and skipped without blocking valid notes.
  const inboxAbs = join(canonicalRoot, 'inbox');
  const inboxSt = tryLstat(inboxAbs);
  if (inboxSt && !inboxSt.isSymbolicLink() && inboxSt.isDirectory()) {
    const recordNonRegularInboxMd = (dirAbs: string): void => {
      let entries;
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
      } catch {
        return;
      }
      for (const entry of entries) {
        if (isDotGitSegment(entry.name) || entry.name === 'node_modules') continue;
        const abs = join(dirAbs, entry.name);
        const rel = toPosix(relative(canonicalRoot, abs));
        if (rel === 'inbox/archive' || rel.startsWith('inbox/archive/')) continue;
        if (entry.isSymbolicLink()) {
          if (entry.name.endsWith('.md') && rel.toLowerCase() !== 'inbox/readme.md') {
            logger.warn(`[bot-memory] skipping symlink inbox note: ${rel}`);
            skippedPaths.push(rel);
          }
          continue;
        }
        if (entry.isDirectory()) {
          try {
            if (isPathInsideRoot(canonicalWikiRealpath(abs), canonicalRoot)) {
              recordNonRegularInboxMd(abs);
            }
          } catch {
            continue;
          }
        } else if (!entry.isFile() && entry.name.endsWith('.md')) {
          logger.warn(`[bot-memory] skipping non-regular inbox note: ${rel}`);
          skippedPaths.push(rel);
        }
      }
    };
    recordNonRegularInboxMd(inboxAbs);
  }

  for (const file of collectMarkdownFilesUnder(canonicalRoot, 'inbox', {
    excludeInboxArchive: true,
    excludeInboxReadme: true,
  })) {
    let raw: string;
    let stat: Stats;
    try {
      const read = readBoundedRegularFile(file.absPath, BOT_MEMORY_MAX_FILE_BYTES);
      raw = read.buf.toString('utf8');
      stat = read.stat;
    } catch (err) {
      const reason = err instanceof BotMemoryError ? err.code : 'unreadable';
      logger.warn(`[bot-memory] skipping unreadable/oversized inbox note ${file.relPath}: ${reason}`);
      skippedPaths.push(file.relPath);
      continue;
    }
    // R2-P2-03: Also skip external inbox notes exceeding the 50-line budget so they never block valid notes.
    if (countWikiLines(raw) > WIKI_INBOX_MAX_LINES) {
      logger.warn(`[bot-memory] skipping overlong inbox note ${file.relPath}: exceeds ${WIKI_INBOX_MAX_LINES} lines`);
      skippedPaths.push(file.relPath);
      continue;
    }
    const key = inboxItemKey(file.relPath, raw);
    if (processedInboxSet.has(key)) continue;
    readable.push({
      relPath: file.relPath,
      absPath: file.absPath,
      raw,
      stat,
      key,
    });
  }

  return { readable, skippedPaths };
}

function captureTracePolicySnapshot(bot: BotConfig, homeDir: string): BotMemoryTracePolicySnapshot {
  const traceState = resolveTraceState(bot, homeDir);
  const boundOncallChatIds = (bot.oncallChats ?? [])
    .map((c) => c.chatId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
    .sort(compareAscii);
  return {
    traceDir: traceState.resolvedTraceDir,
    defaultOncallEnabled: bot.defaultOncall?.enabled === true,
    traceScope: bot.defaultOncall?.traceScope,
    traceScopeInvalid: hasInvalidTraceScope(bot.defaultOncall),
    traceGroupNameRegexEnabled: bot.defaultOncall?.traceGroupNameRegexEnabled,
    traceGroupNameRegex: bot.defaultOncall?.traceGroupNameRegex,
    traceIncludePrivate: bot.defaultOncall?.traceIncludePrivate === true,
    protectedResults: bot.protectedResults === true,
    boundOncallChatIds,
  };
}

function traceScopeRank(scope: ReturnType<typeof resolveEffectiveTraceScope>): number {
  if (scope === 'all_chats') return 3;
  if (scope === 'group_regex') return 2;
  return 1; // oncall_only
}

function isTraceEligibleUnderPolicy(
  bot: BotConfig,
  policy: BotMemoryTracePolicySnapshot,
  trace: Pick<PendingTraceMaterial, 'chatId' | 'chatType' | 'chatName'>,
): boolean {
  if (policy.protectedResults || !policy.traceDir || policy.traceScopeInvalid) {
    return false;
  }
  // R2-P1-01: Missing chatType (not recoverable from trusted session store) fails closed.
  if (trace.chatType !== 'group' && trace.chatType !== 'p2p') {
    return false;
  }
  // R2-P1-01: Delegate directly to canonical resolveOncallTraceMode() so oncall_only,
  // group_regex, all_chats, bound oncall chats, cached chat names, and p2p obey exact core rules.
  return resolveOncallTraceMode(bot, {
    chatId: trace.chatId ?? '',
    chatType: trace.chatType,
    chatDisplayName: trace.chatName,
  }) !== undefined;
}

function hasTracePolicyTightened(
  before: BotMemoryTracePolicySnapshot,
  after: BotMemoryTracePolicySnapshot,
): boolean {
  if (after.protectedResults) return true;
  if (after.traceScopeInvalid) return true;
  if (before.traceDir && !after.traceDir) return true;
  if (before.traceDir && after.traceDir && !sameCanonicalWikiPath(before.traceDir, after.traceDir)) {
    return true;
  }
  if (before.defaultOncallEnabled && !after.defaultOncallEnabled) return true;
  if (before.traceIncludePrivate && !after.traceIncludePrivate) return true;
  if (before.boundOncallChatIds.length > 0) {
    const afterBound = new Set(after.boundOncallChatIds);
    for (const id of before.boundOncallChatIds) {
      if (!afterBound.has(id)) return true;
    }
  }
  const beforeScope = resolveEffectiveTraceScope({
    traceScope: before.traceScope as BotDefaultOncall['traceScope'],
    traceScopeInvalid: before.traceScopeInvalid || undefined,
    traceGroupNameRegexEnabled: before.traceGroupNameRegexEnabled,
    traceIncludePrivate: before.traceIncludePrivate,
  });
  const afterScope = resolveEffectiveTraceScope({
    traceScope: after.traceScope as BotDefaultOncall['traceScope'],
    traceScopeInvalid: after.traceScopeInvalid || undefined,
    traceGroupNameRegexEnabled: after.traceGroupNameRegexEnabled,
    traceIncludePrivate: after.traceIncludePrivate,
  });
  if (traceScopeRank(afterScope) < traceScopeRank(beforeScope)) return true;
  if (afterScope === 'group_regex' && before.traceGroupNameRegex !== after.traceGroupNameRegex) {
    return true;
  }
  return false;
}

function compareCursorPos(aDay: string, aFolder: string, bDay: string, bFolder: string): number {
  const dayCmp = compareAscii(aDay, bDay);
  return dayCmp !== 0 ? dayCmp : compareAscii(aFolder, bFolder);
}

function sameTraceScanCursor(a: TraceScanCursor | null, b: TraceScanCursor | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return sameCanonicalWikiPath(a.traceDir, b.traceDir) && a.day === b.day && a.folder === b.folder;
}

type StoredSessionList = Parameters<typeof readOncallTraces>[1];
type StoredSessionItem = StoredSessionList[number];

export type TrustedSessionMatch =
  | { status: 'matched'; session: StoredSessionItem }
  | { status: 'absent' }
  | { status: 'conflict'; reason: string };

export interface TrustedSessionIndex {
  byId: Map<string, StoredSessionItem>;
  byDir: Map<string, StoredSessionItem>;
  conflictedDirs: Set<string>;
}

function normalizeTraceDirKey(dirPath: string): string {
  const canon = canonicalizeMaybeMissing(dirPath.trim());
  return process.platform === 'darwin' || process.platform === 'win32'
    ? canon.toLowerCase()
    : canon;
}

function buildTrustedSessionIndex(sessions: StoredSessionList): {
  restrictedSessions: Set<string>;
  trustedIndex: TrustedSessionIndex;
} {
  const restrictedSessions = new Set<string>();
  const byId = new Map<string, StoredSessionItem>();
  const byDir = new Map<string, StoredSessionItem>();
  const conflictedDirs = new Set<string>();
  for (const s of sessions) {
    if (typeof s.sessionId !== 'string' || !s.sessionId) continue;
    if (s.protectedResults === true) {
      restrictedSessions.add(s.sessionId);
    }
    // R3-P1-01 & R4-P1-01: Index ALL stored sessions by BOTH sessionId AND canonical
    // `oncallTraceDir` (including other apps) so renaming sessionId inside a known
    // directory or cross-app/cross-chat collisions ALWAYS yield `conflict`.
    byId.set(s.sessionId, s);
    if (typeof s.oncallTraceDir === 'string' && s.oncallTraceDir.trim().length > 0) {
      const dirKey = normalizeTraceDirKey(s.oncallTraceDir);
      const existing = byDir.get(dirKey);
      if (existing && existing.sessionId !== s.sessionId) {
        conflictedDirs.add(dirKey);
      } else {
        byDir.set(dirKey, s);
      }
    }
  }
  return {
    restrictedSessions,
    trustedIndex: { byId, byDir, conflictedDirs },
  };
}

/**
 * R3-P1-01 & R4-P1-01: Bidirectional tri-state trusted-session identity verifier.
 * Checks BOTH `sessionId` -> session AND canonical `realSessionDir` -> session.
 * Any conflict on `larkAppId`, `sessionId`, `chatId`, `chatType`, or `oncallTraceDir`
 * (including a trusted directory whose `meta.json` was altered to claim an unregistered
 * sessionId) MUST be rejected outright — callers never fall back to trusting disk meta.
 */
function recoverTrustedSessionForTrace(
  appId: string,
  meta: OncallTraceMeta,
  realSessionDir: string,
  trustedIndex: TrustedSessionIndex,
): TrustedSessionMatch {
  const dirKey = normalizeTraceDirKey(realSessionDir);
  if (trustedIndex.conflictedDirs.has(dirKey)) {
    return { status: 'conflict', reason: 'trace_dir_ambiguous' };
  }
  const byDir = trustedIndex.byDir.get(dirKey);
  const byId = trustedIndex.byId.get(meta.sessionId);
  if (byDir) {
    if (byDir.sessionId !== meta.sessionId) {
      return { status: 'conflict', reason: 'trace_dir_owner_mismatch' };
    }
    if (byDir.larkAppId && byDir.larkAppId !== appId) {
      return { status: 'conflict', reason: 'lark_app_mismatch' };
    }
  }
  const s = byId ?? byDir;
  if (!s) return { status: 'absent' };
  if (s.sessionId !== meta.sessionId) {
    return { status: 'conflict', reason: 'session_id_mismatch' };
  }
  if (s.larkAppId && s.larkAppId !== appId) {
    return { status: 'conflict', reason: 'lark_app_mismatch' };
  }
  if (meta.larkAppId !== appId) {
    return { status: 'conflict', reason: 'lark_app_mismatch' };
  }
  if (meta.chatId && s.chatId && meta.chatId !== s.chatId) {
    return { status: 'conflict', reason: 'chat_id_mismatch' };
  }
  if (
    (meta.chatType === 'group' || meta.chatType === 'p2p')
    && (s.chatType === 'group' || s.chatType === 'p2p')
    && meta.chatType !== s.chatType
  ) {
    return { status: 'conflict', reason: 'chat_type_mismatch' };
  }
  if (typeof s.oncallTraceDir === 'string' && s.oncallTraceDir.trim().length > 0) {
    const registeredDir = canonicalizeMaybeMissing(s.oncallTraceDir.trim());
    if (!sameCanonicalWikiPath(registeredDir, realSessionDir)) {
      return { status: 'conflict', reason: 'trace_dir_mismatch' };
    }
  }
  return { status: 'matched', session: s };
}

interface TraceDiscoveryResult {
  candidates: PendingTraceCandidate[];
  nextCursor: TraceScanCursor | null;
  lastVisitedCursor: TraceScanCursor | null;
  completedFullPass: boolean;
  existingSkippedKeysOnDisk: Set<string>;
  safeSkippedWatermark: TraceScanCursor | null;
  coveredSkippedKeys: Set<string>;
  restrictedSessions: Set<string>;
  trustedIndex: TrustedSessionIndex;
  migrations: Map<string, MemoryProgressEntry>;
  expiredProgress: Map<string, string>;
  emptyProgress: Map<string, { sessionDir: string; dirDev: number; dirIno: number;
    from: MemoryTurnCursor | null; to: MemoryTurnCursor; meta: TraceFileFingerprint; events: TraceFileFingerprint }>;
}

/**
 * R2-P1-02 / R2-P1-08 / R2-P2-02 / R3-P1-01 / R3-P1-08 / R3-P2-01 / R4-P1-01 / R4-P2-02:
 * Lightweight candidate discovery strictly separated from content loading:
 * - `readOncallTraces()` is used ONLY for restricted-session discovery and topic/dir clues;
 *   every candidate MUST pass disk `meta.json` validation (`!expired`, `!protectedGap`,
 *   no `pendingAppend`, `larkAppId === appId`, bidirectional trusted-session match with zero
 *   conflict, policy eligibility, unified loadable content check).
 * - Persisted `traceScanCursor` resumes across 20,000-dir / 5s budgets and wraps cleanly.
 * - Computes a strictly safe contiguous prefix `safeSkippedWatermark` before ANY active,
 *   unadmitted, protected, unreadable, or unprocessed session so `skippedTraces` compaction
 *   never skips future-eligible traces or drops uncovered keys prematurely.
 */
async function discoverPendingTraceCandidates(
  appId: string,
  bot: BotConfig,
  resolved: ResolvedOptions,
  traceState: ReturnType<typeof resolveTraceState>,
  processedTraces: ReadonlySet<string>,
  skippedTraces: ReadonlySet<string>,
  skippedWatermark: TraceScanCursor | null,
  initialCursor: TraceScanCursor | null,
): Promise<TraceDiscoveryResult> {
  const emptyTrustedIndex: TrustedSessionIndex = {
    byId: new Map(),
    byDir: new Map(),
    conflictedDirs: new Set(),
  };
  const empty: TraceDiscoveryResult = {
    candidates: [],
    nextCursor: initialCursor,
    lastVisitedCursor: null,
    completedFullPass: false,
    existingSkippedKeysOnDisk: new Set(),
    safeSkippedWatermark: null,
    coveredSkippedKeys: new Set(),
    restrictedSessions: new Set(),
    trustedIndex: emptyTrustedIndex,
    migrations: new Map(),
    expiredProgress: new Map(),
    emptyProgress: new Map(),
  };
  if (!traceState.traceSupported || !traceState.traceEnabled || !traceState.resolvedTraceDir) {
    return empty;
  }
  if (bot.protectedResults) return empty;
  const policy = captureTracePolicySnapshot(bot, resolved.homeDir);
  if (policy.traceScopeInvalid) return empty;

  const protection = new ProtectedResultStore(resolved.dataDir);
  const isProtectedSession = (sessionId: string): boolean => {
    try {
      return protection.sessionHasProtection(appId, sessionId);
    } catch {
      return true;
    }
  };

  let restrictedSessions = new Set<string>();
  let trustedIndex: TrustedSessionIndex = emptyTrustedIndex;
  const topicHintBySessionId = new Map<string, string>();
  const hintedTraceDirs: Array<{ day: string; folder: string; sessionAbs: string }> = [];

  let sessions: StoredSessionList = [];
  if (resolved.listSessions) {
    try {
      sessions = resolved.listSessions();
    } catch {
      return empty;
    }
    const built = buildTrustedSessionIndex(sessions);
    restrictedSessions = built.restrictedSessions;
    trustedIndex = built.trustedIndex;
  }

  const rootAbs = traceState.resolvedTraceDir;

  // Consult readOncallTraces strictly as clues (restricted markers + topic/directory hints).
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
          if (row.topic) {
            topicHintBySessionId.set(row.sessionId, row.topic);
          }
          const sess = trustedIndex.byId.get(row.sessionId);
          if (sess?.oncallTraceDir && (!sess.larkAppId || sess.larkAppId === appId)) {
            const folder = basename(sess.oncallTraceDir);
            const day = basename(dirname(sess.oncallTraceDir));
            if (DAY_DIR_RE.test(day) && folder) {
              hintedTraceDirs.push({ day, folder, sessionAbs: join(rootAbs, day, folder) });
            }
          }
        }
      }
    } catch {
      // Fall back to directory scan below while keeping restrictedSessions intact.
    }
  }

  const candidatesBySession = new Map<string, PendingTraceCandidate>();
  const progress = readMemoryProgress(resolved.stateDir, appId);
  const processedCounts = indexLegacyTraceCounts(processedTraces);
  const skippedCounts = indexLegacyTraceCounts(skippedTraces);
  const migrations = new Map<string, MemoryProgressEntry>();
  const expiredProgress = new Map<string, string>();
  const emptyProgress: TraceDiscoveryResult['emptyProgress'] = new Map();
  const seenSessionDirs = new Map<string, string>();
  const ambiguousSessionIds = new Set<string>();
  let incompleteSessionIdentityScan = false;
  const existingSkippedKeysOnDisk = new Set<string>();
  const activeWatermark =
    skippedWatermark && sameCanonicalWikiPath(skippedWatermark.traceDir, rootAbs)
      ? skippedWatermark
      : null;

  const startCursor =
    initialCursor && sameCanonicalWikiPath(initialCursor.traceDir, rootAbs)
      ? initialCursor
      : null;

  // R3-P2-01 & R4-P2-02: Only advance `skippedTraceWatermark` when our ordered scan starts at or
  // before `activeWatermark` (zero unvisited prefix gap), and stop strictly before ANY active,
  // unadmitted, protected, unreadable, or pending session.
  const canAdvanceSkippedWatermark =
    startCursor === null
    || (activeWatermark !== null && compareCursorPos(startCursor.day, startCursor.folder, activeWatermark.day, activeWatermark.folder) <= 0);
  let earliestUnresolvedPos: { day: string; folder: string } | null = null;
  let maxSafeClosedSkippedPos: { day: string; folder: string } | null = null;
  const closedSkippedPrefixEntries: Array<{ day: string; folder: string; keys: string[] }> = [];

  const markEarliestUnresolved = (day: string, folder: string, fromOrderedScan: boolean): void => {
    if (!fromOrderedScan || !canAdvanceSkippedWatermark) return;
    if (
      !earliestUnresolvedPos
      || compareCursorPos(day, folder, earliestUnresolvedPos.day, earliestUnresolvedPos.folder) < 0
    ) {
      earliestUnresolvedPos = { day, folder };
    }
  };

  const inspectDir = (day: string, folder: string, sessionAbs: string, fromOrderedScan: boolean): void => {
    const dirSt = tryLstat(sessionAbs);
    if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return;
    let realSessionDir: string;
    try {
      realSessionDir = canonicalWikiRealpath(sessionAbs);
      if (!isPathInsideRoot(realSessionDir, rootAbs)) return;
    } catch {
      incompleteSessionIdentityScan = true;
      markEarliestUnresolved(day, folder, fromOrderedScan);
      return;
    }
    const metaRead = safeReadTraceMetaWithFingerprint(realSessionDir);
    if (!metaRead) {
      incompleteSessionIdentityScan = true;
      // Unreadable / temporarily corrupt meta.json could recover later; watermark must not cross it.
      markEarliestUnresolved(day, folder, fromOrderedScan);
      return;
    }
    const { meta } = metaRead;
    if (meta.larkAppId !== appId) return;
    const previouslySeen = seenSessionDirs.get(meta.sessionId);
    if (previouslySeen && previouslySeen !== realSessionDir) ambiguousSessionIds.add(meta.sessionId);
    else seenSessionDirs.set(meta.sessionId, realSessionDir);
    if (meta.expired === true) {
      if (progress.sessions[meta.sessionId] && !expiredProgress.has(meta.sessionId)) {
        expiredProgress.set(meta.sessionId, realSessionDir);
      }
      return;
    }
    if (
      (meta as { protectedGap?: boolean }).protectedGap === true
      || (meta as { pendingAppend?: unknown }).pendingAppend !== undefined
    ) {
      markEarliestUnresolved(day, folder, fromOrderedScan);
      return;
    }

    const traceKey = meta.status === 'closed'
      ? meta.sessionId
      : `${meta.sessionId}@t${typeof meta.turnCount === 'number' ? meta.turnCount : 0}`;
    const isSkippedBySet =
      skippedTraces.has(meta.sessionId)
      || skippedTraces.has(traceKey)
      || skippedTraces.has(sanitizeSourceRef(traceKey))
      || skippedTraces.has(sanitizeSourceRef(meta.sessionId));
    if (isSkippedBySet) {
      existingSkippedKeysOnDisk.add(meta.sessionId);
      existingSkippedKeysOnDisk.add(traceKey);
      existingSkippedKeysOnDisk.add(sanitizeSourceRef(traceKey));
      existingSkippedKeysOnDisk.add(sanitizeSourceRef(meta.sessionId));
    }

    // Active (non-closed) traces may receive future turns, so the skipped watermark must stay strictly before them.
    if (meta.status !== 'closed') {
      markEarliestUnresolved(day, folder, fromOrderedScan);
    }

    const coveredByWatermark =
      activeWatermark !== null
      && meta.status === 'closed'
      && compareCursorPos(day, folder, activeWatermark.day, activeWatermark.folder) <= 0;

    if (
      meta.status === 'closed'
      && (isSkippedBySet || coveredByWatermark)
      && fromOrderedScan
      && canAdvanceSkippedWatermark
      && earliestUnresolvedPos === null
    ) {
      if (
        !maxSafeClosedSkippedPos
        || compareCursorPos(day, folder, maxSafeClosedSkippedPos.day, maxSafeClosedSkippedPos.folder) > 0
      ) {
        maxSafeClosedSkippedPos = { day, folder };
      }
      if (isSkippedBySet) {
        closedSkippedPrefixEntries.push({
          day,
          folder,
          keys: [meta.sessionId, traceKey, sanitizeSourceRef(traceKey), sanitizeSourceRef(meta.sessionId)],
        });
      }
    }

    if (restrictedSessions.has(meta.sessionId) || isProtectedSession(meta.sessionId)) {
      markEarliestUnresolved(day, folder, fromOrderedScan);
      return;
    }

    const trust = recoverTrustedSessionForTrace(appId, meta, realSessionDir, trustedIndex);
    if (trust.status === 'conflict') {
      markEarliestUnresolved(day, folder, fromOrderedScan);
      return;
    }
    const trustedSess = trust.status === 'matched' ? trust.session : undefined;
    const recoveredChatType =
      meta.chatType === 'p2p' || meta.chatType === 'group'
        ? meta.chatType
        : trustedSess?.chatType === 'p2p' || trustedSess?.chatType === 'group'
          ? trustedSess.chatType
          : undefined;
    if (recoveredChatType !== 'group' && recoveredChatType !== 'p2p') {
      markEarliestUnresolved(day, folder, fromOrderedScan);
      return;
    }
    const chatId = trustedSess?.chatId || meta.chatId;
    const chatName = meta.chatName || trustedSess?.chatDisplayName;
    if (!isTraceEligibleUnderPolicy(bot, policy, { chatId, chatType: recoveredChatType, chatName })) {
      // R4-P2-02: A closed session currently excluded by policy (e.g. private chat while
      // `traceIncludePrivate=false`) may become eligible if policy later relaxes — watermark
      // MUST NOT cross it!
      markEarliestUnresolved(day, folder, fromOrderedScan);
      return;
    }
    const existingProgress = progress.sessions[meta.sessionId];
    if (existingProgress?.cursor && hasNewMemoryTurn(join(realSessionDir, 'events.jsonl'), existingProgress.cursor) === false) {
      return;
    }
    const eventRead = readMemoryTraceEvents(realSessionDir);
    if (!eventRead) {
      markEarliestUnresolved(day, folder, fromOrderedScan);
      return;
    }
    const { trace } = eventRead;
    let entry = progress.sessions[meta.sessionId];
    if (!entry) {
      const safeId = sanitizeSourceRef(meta.sessionId);
      const snapshotOnly = coveredByWatermark || processedTraces.has(meta.sessionId) || processedTraces.has(safeId)
        || skippedTraces.has(meta.sessionId) || skippedTraces.has(safeId);
      const legacyProcessed = [...(processedCounts.get(meta.sessionId) ?? []),
        ...(safeId === meta.sessionId ? [] : processedCounts.get(safeId) ?? [])];
      const legacySkipped = [...(skippedCounts.get(meta.sessionId) ?? []),
        ...(safeId === meta.sessionId ? [] : skippedCounts.get(safeId) ?? [])];
      const counts = [...legacyProcessed, ...legacySkipped];
      if (snapshotOnly || counts.length) {
        const migration = migrateLegacyMemoryBoundary({
          trace, turnCount: meta.turnCount, retentionBoundary: meta.retentionBoundary,
          legacyCounts: counts, snapshotOnly, now: resolved.now().toISOString(),
        });
        const isIgnored = coveredByWatermark || skippedTraces.has(meta.sessionId) || skippedTraces.has(safeId)
          || skippedCounts.has(meta.sessionId) || skippedCounts.has(safeId);
        const history = migrateLegacyMemoryHistory({ trace, boundary: migration, processedCounts: legacyProcessed,
          skippedCounts: legacySkipped, snapshotOnly, fallbackIgnored: isIgnored });
        entry = { cursor: migration.cursor, ...(history.length ? { history } : {}) };
        progress.sessions[meta.sessionId] = entry;
        migrations.set(meta.sessionId, entry);
        if (migration.reason) logger.warn(`[bot-memory] legacy trace migration: session=${safeId} reason=${migration.reason} skippedTurns=${migration.skippedTurns}`);
      }
    }
    const split = splitMemoryTraceTurns(trace.turns, entry?.cursor ?? null);
    const eligible = excludeIgnoredMemoryTurns(trace.turns, entry?.history ?? []);
    const allowed = new Set(eligible.flatMap((turn) => turn.records.map((record) => record.cursor.recordHash + ':' + record.cursor.endOffset)));
    if (!split.added.some((turn) => turn.records.some((record) =>
      record.messages.length > 0 && allowed.has(record.cursor.recordHash + ':' + record.cursor.endOffset)))) {
      if ((existingProgress || !entry) && trace.complete && split.added.length > 0
        && split.added.every((turn) => turn.records.every((record) => record.messages.length === 0))) {
        emptyProgress.set(meta.sessionId, { sessionDir: realSessionDir, dirDev: dirSt.dev, dirIno: dirSt.ino,
          from: existingProgress?.cursor ?? null, to: split.added.at(-1)!.cursor, meta: metaRead.fingerprint, events: eventRead.fingerprint });
      }
      return;
    }
    if (!fingerprintRegularFileOptional(join(realSessionDir, 'summary.json'), MAX_TRACE_META_BYTES)) {
      markEarliestUnresolved(day, folder, fromOrderedScan);
      return;
    }

    markEarliestUnresolved(day, folder, fromOrderedScan);
    candidatesBySession.set(meta.sessionId, {
      memoryCursor: entry?.cursor ?? null,
      memoryHistory: entry?.history,
      traceKey,
      sessionId: meta.sessionId,
      sessionDir: realSessionDir,
      dayDir: day,
      folderName: folder,
      createdAt: meta.createdAt || day,
      chatId,
      chatType: recoveredChatType,
      chatName,
      topicHint: topicHintBySessionId.get(meta.sessionId),
    });
  };

  // Directory scan with persistent cursor & wrap-around.
  let dayEntries;
  try {
    dayEntries = readdirSync(rootAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  } catch {
    return {
      candidates: [],
      nextCursor: null,
      lastVisitedCursor: null,
      completedFullPass: false,
      existingSkippedKeysOnDisk,
      safeSkippedWatermark: null,
      coveredSkippedKeys: new Set(),
      restrictedSessions,
      trustedIndex,
      migrations,
      expiredProgress,
      emptyProgress: new Map(),
    };
  }

  const maxDirVisits = resolved.maxTraceDirVisits ?? MAX_TRACE_DIR_VISITS;
  const maxScanTimeMs = resolved.maxTraceScanTimeMs ?? MAX_TRACE_SCAN_TIME_MS;

  let dirVisits = 0;
  const scanStartedMs = resolved.now().getTime();
  let scanBudgetExhausted = false;
  const scanProgress: { lastVisited: { day: string; folder: string } | null } = { lastVisited: null };

  const isTimeBudgetExceeded = (): boolean => {
    if (dirVisits <= 0) return false;
    if (maxScanTimeMs < 5_000 || dirVisits % 64 === 0) {
      return resolved.now().getTime() - scanStartedMs >= maxScanTimeMs;
    }
    return false;
  };

  const scanRange = (
    afterCursor: { day: string; folder: string } | null,
    upToCursor: { day: string; folder: string } | null,
    trackWatermark: boolean,
  ): void => {
    for (const dayEntry of dayEntries) {
      if (candidatesBySession.size >= MAX_PENDING_TRACE_CANDIDATES || scanBudgetExhausted) break;
      if (dayEntry.isSymbolicLink() || !dayEntry.isDirectory()) continue;
      if (!DAY_DIR_RE.test(dayEntry.name)) continue;
      if (afterCursor && compareAscii(dayEntry.name, afterCursor.day) < 0) continue;
      if (upToCursor && compareAscii(dayEntry.name, upToCursor.day) > 0) break;

      const dayAbs = join(rootAbs, dayEntry.name);
      try {
        if (!isPathInsideRoot(canonicalWikiRealpath(dayAbs), rootAbs)) continue;
      } catch {
        incompleteSessionIdentityScan = true;
        continue;
      }
      let sessionEntries;
      try {
        sessionEntries = readdirSync(dayAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
      } catch {
        incompleteSessionIdentityScan = true;
        continue;
      }
      for (const sessionEntry of sessionEntries) {
        if (candidatesBySession.size >= MAX_PENDING_TRACE_CANDIDATES) break;
        if (afterCursor && compareCursorPos(dayEntry.name, sessionEntry.name, afterCursor.day, afterCursor.folder) <= 0) {
          continue;
        }
        if (upToCursor && compareCursorPos(dayEntry.name, sessionEntry.name, upToCursor.day, upToCursor.folder) > 0) {
          break;
        }
        if (dirVisits >= maxDirVisits || isTimeBudgetExceeded()) {
          scanBudgetExhausted = true;
          break;
        }
        if (sessionEntry.isSymbolicLink() || !sessionEntry.isDirectory()) continue;
        dirVisits += 1;
        scanProgress.lastVisited = { day: dayEntry.name, folder: sessionEntry.name };
        inspectDir(dayEntry.name, sessionEntry.name, join(dayAbs, sessionEntry.name), trackWatermark);
      }
    }
  };

  // Pass 1: strictly after saved cursor (or from beginning if null).
  scanRange(startCursor, null, canAdvanceSkippedWatermark);

  // Pass 2 (wrap-around): if we started mid-way and reached the end with budget & quota left,
  // scan the prefix up to `startCursor` so the scan completes a full cycle cleanly.
  if (startCursor && !scanBudgetExhausted && candidatesBySession.size < MAX_PENDING_TRACE_CANDIDATES) {
    scanRange(null, startCursor, false);
  }

  // Also verify any hinted trace directories from readOncallTraces if still under candidate cap.
  if (candidatesBySession.size < MAX_PENDING_TRACE_CANDIDATES) {
    for (const hint of hintedTraceDirs) {
      if (candidatesBySession.size >= MAX_PENDING_TRACE_CANDIDATES) break;
      inspectDir(hint.day, hint.folder, hint.sessionAbs, false);
    }
  }

  const candidates = [...candidatesBySession.values()].sort((a, b) => {
    const cmp = compareAscii(a.createdAt, b.createdAt);
    return cmp !== 0 ? cmp : compareAscii(a.sessionId, b.sessionId);
  });

  let safeSkippedWatermark: TraceScanCursor | null = null;
  const coveredSkippedKeys = new Set<string>();
  if (canAdvanceSkippedWatermark && maxSafeClosedSkippedPos) {
    const safePos = maxSafeClosedSkippedPos as { day: string; folder: string };
    const strictlyBeforeUnresolved =
      earliestUnresolvedPos === null
      || compareCursorPos(
        safePos.day,
        safePos.folder,
        (earliestUnresolvedPos as { day: string; folder: string }).day,
        (earliestUnresolvedPos as { day: string; folder: string }).folder,
      ) < 0;
    const strictlyAdvancesWatermark =
      activeWatermark === null
      || compareCursorPos(safePos.day, safePos.folder, activeWatermark.day, activeWatermark.folder) > 0;
    if (strictlyBeforeUnresolved && strictlyAdvancesWatermark) {
      safeSkippedWatermark = {
        traceDir: rootAbs,
        day: safePos.day,
        folder: safePos.folder,
      };
      for (const entry of closedSkippedPrefixEntries) {
        if (compareCursorPos(entry.day, entry.folder, safePos.day, safePos.folder) <= 0) {
          for (const k of entry.keys) coveredSkippedKeys.add(k);
        }
      }
    }
  }

  const completedFullPass = !scanBudgetExhausted && candidates.length < MAX_PENDING_TRACE_CANDIDATES;
  if (!completedFullPass || incompleteSessionIdentityScan) emptyProgress.clear();
  for (const sessionId of ambiguousSessionIds) emptyProgress.delete(sessionId);
  const lastVisitedCursor: TraceScanCursor | null = scanProgress.lastVisited
    ? { traceDir: rootAbs, day: scanProgress.lastVisited.day, folder: scanProgress.lastVisited.folder }
    : null;
  let nextCursor: TraceScanCursor | null;
  if (completedFullPass) {
    nextCursor = null;
  } else if (scanBudgetExhausted && candidates.length === 0 && lastVisitedCursor) {
    nextCursor = lastVisitedCursor;
  } else {
    nextCursor = startCursor;
  }

  return {
    candidates,
    nextCursor,
    lastVisitedCursor,
    completedFullPass,
    existingSkippedKeysOnDisk,
    safeSkippedWatermark,
    coveredSkippedKeys,
    restrictedSessions,
    trustedIndex,
    migrations,
    expiredProgress,
    emptyProgress,
  };
}

/**
 * Loads full verified trace content (`summary.json` + unified 400-line head/tail `events.jsonl`)
 * and captures immutable Phase 1 file/directory fingerprints for Phase 3 re-verification.
 */
function loadPendingTraceMaterial(
  candidate: PendingTraceCandidate,
  appId: string,
  bot: BotConfig,
  policy: BotMemoryTracePolicySnapshot,
  restrictedSessions: ReadonlySet<string>,
  trustedIndex: TrustedSessionIndex,
  protection: ProtectedResultStore,
  traceRoot: string,
): PendingTraceMaterial | undefined {
  const dirSt = tryLstat(candidate.sessionDir);
  if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return undefined;
  let realSessionDir: string;
  try {
    realSessionDir = canonicalWikiRealpath(candidate.sessionDir);
    if (!isPathInsideRoot(realSessionDir, traceRoot)) return undefined;
  } catch {
    return undefined;
  }

  const metaRead = safeReadTraceMetaWithFingerprint(realSessionDir);
  if (!metaRead) return undefined;
  const { meta, fingerprint: metaFp } = metaRead;
  if (meta.larkAppId !== appId || meta.sessionId !== candidate.sessionId) return undefined;
  if (
    meta.expired === true
    || (meta as { protectedGap?: boolean }).protectedGap === true
    || (meta as { pendingAppend?: unknown }).pendingAppend !== undefined
  ) {
    return undefined;
  }
  if (restrictedSessions.has(meta.sessionId)) return undefined;
  try {
    if (protection.sessionHasProtection(appId, meta.sessionId)) return undefined;
  } catch {
    return undefined;
  }

  const trust = recoverTrustedSessionForTrace(appId, meta, realSessionDir, trustedIndex);
  if (trust.status === 'conflict') return undefined;
  const trustedSess = trust.status === 'matched' ? trust.session : undefined;

  const chatType =
    meta.chatType === 'p2p' || meta.chatType === 'group'
      ? meta.chatType
      : trustedSess?.chatType === 'p2p' || trustedSess?.chatType === 'group'
        ? trustedSess.chatType
        : candidate.chatType;
  const chatId = trustedSess?.chatId || meta.chatId || candidate.chatId;
  const chatName = meta.chatName || trustedSess?.chatDisplayName || candidate.chatName;
  if (!isTraceEligibleUnderPolicy(bot, policy, { chatId, chatType, chatName })) {
    return undefined;
  }

  const summaryFp = fingerprintRegularFileOptional(join(realSessionDir, 'summary.json'), MAX_TRACE_META_BYTES);
  if (!summaryFp) return undefined;

  const eventRead = readMemoryTraceEvents(realSessionDir);
  if (!eventRead) return undefined;
  const memoryOwnerOpenId = getStrictOwnerOpenId(appId) ?? null;
  const selected = selectMemoryTraceBatch({
    turns: eventRead.trace.turns,
    cursor: candidate.memoryCursor ?? null,
    ownerOpenId: memoryOwnerOpenId ?? undefined,
    sanitize: sanitizeCompiledText,
    maxChars: 12_000,
    history: candidate.memoryHistory,
  });
  if (!selected.cursor) return undefined;
  const eventsFingerprint = eventRead.fingerprint;

  const traceKey = meta.status === 'closed'
    ? meta.sessionId
    : `${meta.sessionId}@t${typeof meta.turnCount === 'number' ? meta.turnCount : 0}`;
  const chatLabel = chatName && chatName !== chatId
    ? sanitizeCompiledText(sanitizeWikiSingleLine(chatName))
    : '';
  const rawTitle = candidate.topicHint || chatLabel || '对话整理';
  const title = truncateChars(sanitizeCompiledText(sanitizeWikiSingleLine(rawTitle)) || '对话整理', 60);

  const snapshot: TraceSessionSnapshot = {
    sessionDir: realSessionDir,
    dirDev: dirSt.dev,
    dirIno: dirSt.ino,
    meta: metaFp,
    summary: summaryFp,
    events: eventsFingerprint,
  };

  return {
    traceKey,
    sessionId: meta.sessionId,
    title,
    createdAt: meta.createdAt || candidate.createdAt,
    chatLabel,
    chatType,
    chatId,
    chatName,
    dayDir: candidate.dayDir,
    folderName: candidate.folderName,
    promptText: selected.text,
    memoryCursor: selected.cursor,
    memoryFromCursor: candidate.memoryCursor ?? null,
    memoryOwnerOpenId,
    memoryHasMore: selected.hasMore,
    snapshot,
  };
}

function sameFileFingerprint(a: TraceFileFingerprint, b: TraceFileFingerprint): boolean {
  if (a.exists !== b.exists) return false;
  if (!a.exists) return true;
  if (a.dev !== b.dev || a.ino !== b.ino || a.size !== b.size) return false;
  if (a.sha256 !== undefined || b.sha256 !== undefined) {
    return a.sha256 === b.sha256;
  }
  return a.mtimeMs === b.mtimeMs && a.headSha256 === b.headSha256 && a.tailSha256 === b.tailSha256;
}

/**
 * R2-P1-02 & R3-P1-01: Re-verifies every snapshotted trace's directory identity, `meta.json`,
 * `summary.json`, `events.jsonl`, latest trusted-session identity (tri-state conflict check),
 * live policy eligibility, and protection right before Phase 3 writes.
 */
function verifyTraceSessionSnapshot(
  trace: PendingTraceMaterial,
  appId: string,
  liveBot: BotConfig,
  livePolicy: BotMemoryTracePolicySnapshot,
  liveRestrictedSessions: ReadonlySet<string>,
  liveTrustedIndex: TrustedSessionIndex,
  liveProtection: ProtectedResultStore,
): void {
  if (!livePolicy.traceDir) {
    throw new BotMemoryError(409, 'configuration_changed');
  }
  if (trace.memoryOwnerOpenId !== undefined && (getStrictOwnerOpenId(appId) ?? null) !== trace.memoryOwnerOpenId) {
    throw new BotMemoryError(409, 'configuration_changed');
  }
  if (!isTraceEligibleUnderPolicy(liveBot, livePolicy, trace)) {
    throw new BotMemoryError(409, 'configuration_changed');
  }
  if (liveRestrictedSessions.has(trace.sessionId)) {
    throw new BotMemoryError(409, 'configuration_changed');
  }
  let sessionProtected = true;
  try {
    sessionProtected = liveProtection.sessionHasProtection(appId, trace.sessionId);
  } catch {
    sessionProtected = true;
  }
  if (sessionProtected) {
    throw new BotMemoryError(409, 'configuration_changed');
  }

  const snap = trace.snapshot;
  if (!snap) {
    throw new BotMemoryError(409, 'conflict');
  }

  const dirSt = tryLstat(snap.sessionDir);
  if (
    !dirSt
    || dirSt.isSymbolicLink()
    || !dirSt.isDirectory()
    || dirSt.dev !== snap.dirDev
    || dirSt.ino !== snap.dirIno
  ) {
    throw new BotMemoryError(409, 'conflict');
  }
  let realSessionDir: string;
  try {
    realSessionDir = canonicalWikiRealpath(snap.sessionDir);
    if (!isPathInsideRoot(realSessionDir, livePolicy.traceDir)) {
      throw new BotMemoryError(409, 'conflict');
    }
  } catch (err) {
    if (err instanceof BotMemoryError) throw err;
    throw new BotMemoryError(409, 'conflict');
  }

  const metaRead = safeReadTraceMetaWithFingerprint(realSessionDir);
  if (!metaRead) {
    throw new BotMemoryError(409, 'conflict');
  }
  const { meta, fingerprint: liveMetaFp } = metaRead;
  if (
    meta.larkAppId !== appId
    || meta.sessionId !== trace.sessionId
    || meta.expired === true
    || (meta as { protectedGap?: boolean }).protectedGap === true
    || (meta as { pendingAppend?: unknown }).pendingAppend !== undefined
  ) {
    throw new BotMemoryError(409, 'conflict');
  }
  if (!sameFileFingerprint(snap.meta, liveMetaFp)) {
    throw new BotMemoryError(409, 'conflict');
  }

  // R3-P1-01 & R4-P1-01: Re-check latest trusted session store bidirectionally for any conflict.
  const trust = recoverTrustedSessionForTrace(appId, meta, realSessionDir, liveTrustedIndex);
  if (trust.status === 'conflict') {
    throw new BotMemoryError(409, 'configuration_changed');
  }
  const trustedSess = trust.status === 'matched' ? trust.session : undefined;
  const effectiveChatType =
    meta.chatType === 'p2p' || meta.chatType === 'group'
      ? meta.chatType
      : trustedSess?.chatType === 'p2p' || trustedSess?.chatType === 'group'
        ? trustedSess.chatType
        : undefined;
  const effectiveChatId = trustedSess?.chatId || meta.chatId;
  const effectiveChatName = meta.chatName || trustedSess?.chatDisplayName;
  if (
    effectiveChatType !== trace.chatType
    || (effectiveChatId ?? '') !== (trace.chatId ?? '')
    || !isTraceEligibleUnderPolicy(liveBot, livePolicy, {
      chatId: effectiveChatId,
      chatType: effectiveChatType,
      chatName: effectiveChatName,
    })
  ) {
    throw new BotMemoryError(409, 'configuration_changed');
  }

  const liveSummaryFp = fingerprintRegularFileOptional(join(realSessionDir, 'summary.json'), MAX_TRACE_META_BYTES);
  if (!liveSummaryFp || !sameFileFingerprint(snap.summary, liveSummaryFp)) {
    throw new BotMemoryError(409, 'conflict');
  }

  const liveEventsFp = readMemoryTraceEvents(realSessionDir)?.fingerprint;
  if (!liveEventsFp || !sameFileFingerprint(snap.events, liveEventsFp)) {
    throw new BotMemoryError(409, 'conflict');
  }
}

async function persistTraceScanStateIfChanged(
  resolved: ResolvedOptions,
  appId: string,
  prevState: PersistedBotMemoryState,
  discovery: TraceDiscoveryResult,
  resolvedTraceDir: string | null,
): Promise<PersistedBotMemoryState> {
  const cursorChanged = !sameTraceScanCursor(prevState.traceScanCursor, discovery.nextCursor);
  const shouldAdvanceSkippedWatermark =
    discovery.migrations.size === 0
    && discovery.safeSkippedWatermark !== null
    && resolvedTraceDir !== null
    && (
      prevState.skippedTraces.length >= MAX_STATE_HISTORY
      || discovery.coveredSkippedKeys.size >= MAX_STATE_HISTORY
    );
  const needsSkippedCompaction =
    discovery.migrations.size === 0
    && discovery.completedFullPass
    && resolvedTraceDir !== null
    && prevState.skippedTraces.length > MAX_STATE_HISTORY;
  if (!cursorChanged && !shouldAdvanceSkippedWatermark && !needsSkippedCompaction) {
    return prevState;
  }
  try {
    return await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
      if (cursorChanged) {
        fresh.traceScanCursor = discovery.nextCursor;
      }
      if (shouldAdvanceSkippedWatermark && discovery.safeSkippedWatermark) {
        const curWm = fresh.skippedTraceWatermark;
        const nextWm = discovery.safeSkippedWatermark;
        const advances =
          !curWm
          || !sameCanonicalWikiPath(curWm.traceDir, nextWm.traceDir)
          || compareCursorPos(nextWm.day, nextWm.folder, curWm.day, curWm.folder) > 0;
        if (advances) {
          fresh.skippedTraceWatermark = nextWm;
          if (discovery.coveredSkippedKeys.size > 0) {
            fresh.skippedTraces = fresh.skippedTraces.filter((k) => !discovery.coveredSkippedKeys.has(k));
          }
        }
      }
      if (needsSkippedCompaction && resolvedTraceDir && fresh.skippedTraces.length > MAX_STATE_HISTORY) {
        // R2-P1-08: Prune skipped keys that no longer exist on disk first so active skipped traces never roll off.
        const stillOnDisk = fresh.skippedTraces.filter((k) => discovery.existingSkippedKeysOnDisk.has(k));
        fresh.skippedTraces = stillOnDisk;
      }
    });
  } catch (err) {
    logger.warn(`[bot-memory] failed to persist trace scan cursor: ${String(err)}`);
    return prevState;
  }
}

async function persistMemoryTraceMigrations(
  resolved: ResolvedOptions, appId: string, migrations: Map<string, MemoryProgressEntry>,
): Promise<void> {
  if (!migrations.size) return;
  await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, () => {
    const progress = readMemoryProgress(resolved.stateDir, appId);
    let changed = false;
    for (const [sessionId, entry] of migrations) {
      const existing = progress.sessions[sessionId];
      if (existing && JSON.stringify(existing) !== JSON.stringify(entry)) {
        throw new BotMemoryError(409, 'conflict');
      }
      if (!existing) { progress.sessions[sessionId] = entry; changed = true; }
    }
    if (changed) writeMemoryProgress(resolved.stateDir, appId, progress);
  });
}

/** Advance only content-free records, after revalidating the exact trace under its writer lock. */
async function persistEmptyTraceProgress(
  resolved: ResolvedOptions, appId: string, bot: BotConfig, traceDir: string | null,
  candidates: TraceDiscoveryResult['emptyProgress'],
): Promise<void> {
  if (!traceDir || !candidates.size) return;
  const items = [...candidates];
  const rotation = persistEmptyTraceProgress as typeof persistEmptyTraceProgress & { offsets?: Map<string, number> };
  const offsets = rotation.offsets ??= new Map();
  const rotationKey = JSON.stringify([appId, resolved.dataDir]);
  const start = (offsets.get(rotationKey) ?? 0) % items.length;
  const selected = Array.from({ length: Math.min(items.length, 32) }, (_, i) => items[(start + i) % items.length]!);
  offsets.set(rotationKey, (start + selected.length) % items.length);
  for (const [sessionId, candidate] of selected) {
    const targets = [resolveOncallTraceLockTarget(appId, sessionId, resolved.dataDir)];
    if (existsSync(config.session.dataDir) && resolve(config.session.dataDir) !== resolve(resolved.dataDir)) {
      targets.push(resolveOncallTraceLockTarget(appId, sessionId, config.session.dataDir));
    }
    try {
      await withOncallTraceLocks(targets, async () => {
        assertBotCurrent(appId, bot, resolved);
        if (resolveTraceState(bot, resolved.homeDir).resolvedTraceDir !== traceDir) return;
        const dir = tryLstat(candidate.sessionDir);
        if (!dir || dir.isSymbolicLink() || !dir.isDirectory() || dir.dev !== candidate.dirDev || dir.ino !== candidate.dirIno) return;
        const meta = safeReadTraceMetaWithFingerprint(candidate.sessionDir);
        const events = fingerprintRegularFileOptional(join(candidate.sessionDir, 'events.jsonl'), Number.MAX_SAFE_INTEGER);
        if (!meta || !events || !sameFileFingerprint(candidate.meta, meta.fingerprint)
          || !sameFileFingerprint(candidate.events, events)) return;
        if (new ProtectedResultStore(resolved.dataDir).sessionHasProtection(appId, sessionId)) return;
        await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
          assertBotCurrent(appId, bot, resolved);
          if (fresh.pendingSettlement || readBotMemoryProposalStore(resolved.stateDir, appId).pending
            || memoryProgressHasPending(resolved.stateDir, appId)) return;
          const progress = readMemoryProgress(resolved.stateDir, appId);
          const entry = progress.sessions[sessionId];
          if (JSON.stringify(entry?.cursor ?? null) !== JSON.stringify(candidate.from)) return;
          progress.sessions[sessionId] = { ...entry, cursor: candidate.to,
            history: [...(entry?.history ?? []), { from: candidate.from, to: candidate.to, kind: 'ignored' }] };
          writeMemoryProgress(resolved.stateDir, appId, progress);
        });
      }, { maxWaitMs: Math.min(resolved.lockWaitMs ?? 1000, 1000) });
    } catch (error) {
      logger.warn(`[bot-memory] could not advance empty trace progress: ${String(error)}`);
    }
  }
}

let expiredProgressPruneOffset = 0;

/** Prune only while the trace writer locks prove the expired archive cannot
 * contain or race with a resumable copy of the same session. Any incomplete
 * directory scan, duplicate identity, or retained events leaves progress intact. */
async function pruneExpiredMemoryProgress(
  resolved: ResolvedOptions, appId: string, bot: BotConfig, traceDir: string | null,
  expired: ReadonlyMap<string, string>,
): Promise<void> {
  if (!traceDir || !expired.size) return;
  const candidates = [...expired];
  const start = expiredProgressPruneOffset % candidates.length;
  const selected = new Map(Array.from({ length: Math.min(candidates.length, 32) }, (_, i) => candidates[(start + i) % candidates.length]!));
  // An unprovable entry must not indefinitely prevent later entries from being checked.
  expiredProgressPruneOffset = (start + selected.size) % candidates.length;
  const targets = [...selected.keys()].map(sessionId => resolveOncallTraceLockTarget(appId, sessionId, resolved.dataDir));
  try {
    await withOncallTraceLocks(targets, async () => {
      assertBotCurrent(appId, bot, resolved);
      if (resolveTraceState(bot, resolved.homeDir).resolvedTraceDir !== traceDir) return;
      const root = canonicalWikiRealpath(traceDir);
      if (!sameCanonicalWikiPath(root, traceDir)) return;
      const seen = new Set<string>();
      const unsafe = new Set<string>();
      const started = Date.now();
      let visits = 0;
      for (const day of readdirSync(root, { withFileTypes: true })) {
        if (!DAY_DIR_RE.test(day.name) || day.isSymbolicLink() || !day.isDirectory()) continue;
        const dayPath = join(root, day.name);
        const dayStat = lstatSync(dayPath);
        if (dayStat.isSymbolicLink() || !dayStat.isDirectory()
          || !isPathInsideRoot(canonicalWikiRealpath(dayPath), root)) return;
        for (const child of readdirSync(dayPath, { withFileTypes: true })) {
          if (child.isSymbolicLink() || !child.isDirectory()) continue;
          visits += 1;
          if (visits > MAX_TRACE_DIR_VISITS || Date.now() - started > MAX_TRACE_SCAN_TIME_MS) return;
          const dir = join(dayPath, child.name);
          const stat = lstatSync(dir);
          if (stat.isSymbolicLink() || !stat.isDirectory()) return;
          const canonical = canonicalWikiRealpath(dir);
          if (!isPathInsideRoot(canonical, root)) return;
          const read = safeReadTraceMetaWithFingerprint(canonical);
          // An unreadable directory could later reveal another copy of a target session.
          if (!read) return;
          const { meta } = read;
          if (meta.larkAppId !== appId || !selected.has(meta.sessionId)) continue;
          if (seen.has(meta.sessionId) || !sameCanonicalWikiPath(canonical, selected.get(meta.sessionId)!)) {
            unsafe.add(meta.sessionId); continue;
          }
          seen.add(meta.sessionId);
          if (meta.expired !== true || meta.retentionBoundary !== true || meta.status !== 'closed'
            || meta.turnCount !== 0 || (meta as { pendingAppend?: unknown }).pendingAppend !== undefined) {
            unsafe.add(meta.sessionId); continue;
          }
          try { lstatSync(join(canonical, 'events.jsonl')); unsafe.add(meta.sessionId); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unsafe.add(meta.sessionId); }
        }
      }
      const safe = [...selected.keys()].filter(sessionId => seen.has(sessionId) && !unsafe.has(sessionId));
      if (!safe.length) return;
      await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, () => {
        assertBotCurrent(appId, bot, resolved);
        if (resolveTraceState(bot, resolved.homeDir).resolvedTraceDir !== traceDir) return;
        const progress = readMemoryProgress(resolved.stateDir, appId);
        let changed = false;
        for (const sessionId of safe) {
          if (progress.sessions[sessionId]) { delete progress.sessions[sessionId]; changed = true; }
        }
        if (changed) writeMemoryProgress(resolved.stateDir, appId, progress);
      });
    }, { maxWaitMs: Math.min(resolved.lockWaitMs ?? 1000, 1000) });
  } catch {
    // Cleanup is best-effort; an uncertain trace identity or busy lock must never remove progress.
  }
}

function resolveTrustedJournalDir(stateDir: string, batchId: string): string | null {
  if (typeof batchId !== 'string' || !JOURNAL_BATCH_ID_RE.test(batchId)) {
    return null;
  }
  const resolvedState = resolve(stateDir);
  const journalsRoot = join(resolvedState, 'journals');
  const candidate = join(journalsRoot, batchId);
  if (!isPathInsideRoot(candidate, journalsRoot) || candidate === journalsRoot) {
    return null;
  }
  return candidate;
}

function verifyTrustedJournalDir(
  stateDir: string,
  batchId: string,
  expectedIdentity?: { dev: number; ino: number },
): string | null {
  const dir = resolveTrustedJournalDir(stateDir, batchId);
  if (!dir) return null;
  const resolvedState = resolve(stateDir);
  const journalsRoot = join(resolvedState, 'journals');
  const stateSt = tryLstat(resolvedState);
  const journalsSt = tryLstat(journalsRoot);
  const dirSt = tryLstat(dir);
  if (
    !stateSt || stateSt.isSymbolicLink() || !stateSt.isDirectory()
    || !journalsSt || journalsSt.isSymbolicLink() || !journalsSt.isDirectory()
    || !dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()
  ) {
    return null;
  }
  if (expectedIdentity && (dirSt.dev !== expectedIdentity.dev || dirSt.ino !== expectedIdentity.ino)) {
    return null;
  }
  let realJournals: string;
  let realDir: string;
  try {
    realJournals = canonicalWikiRealpath(journalsRoot);
    realDir = canonicalWikiRealpath(dir);
  } catch {
    return null;
  }
  if (!isPathInsideRoot(realDir, realJournals) || realDir === realJournals) {
    return null;
  }
  const markerAbs = join(dir, JOURNAL_TXN_MARKER);
  const markerSt = tryLstat(markerAbs);
  if (!markerSt || markerSt.isSymbolicLink() || !markerSt.isFile() || markerSt.size > 256) {
    return null;
  }
  try {
    const token = readBoundedRegularFile(markerAbs, 256).buf.toString('utf8').trim();
    if (token !== batchId) return null;
  } catch {
    return null;
  }
  return dir;
}

/**
 * R4-P1-07: Safe, ownership-verified journal cleanup.
 * Derives path strictly from trusted `stateDir` + validated `batchId`, verifies parent chain,
 * directory identity, and `.botmux-journal-txn` marker, unlinks ONLY registered batch backup
 * files + marker, and removes the directory ONLY if empty (unknown files are NEVER deleted).
 */
function cleanupTrustedJournalDir(
  stateDir: string,
  batchId: string,
  entries?: readonly PendingSettlementJournalEntry[],
  expectedIdentity?: { dev: number; ino: number },
): void {
  const dir = verifyTrustedJournalDir(stateDir, batchId, expectedIdentity);
  if (!dir) return;
  const registeredNames = new Set<string>([JOURNAL_TXN_MARKER]);
  if (entries) {
    for (const e of entries) {
      if (e.backupFileName && JOURNAL_BACKUP_NAME_RE.test(e.backupFileName)) {
        registeredNames.add(e.backupFileName);
      }
    }
  }
  for (const name of registeredNames) {
    try {
      const abs = join(dir, name);
      const st = tryLstat(abs);
      if (st && !st.isSymbolicLink() && st.isFile()) {
        unlinkSync(abs);
      }
    } catch { /* best effort */ }
  }
  try {
    if (isDirEmpty(dir)) {
      rmdirSync(dir);
    }
  } catch { /* best effort: preserve any unknown files */ }
}

interface ValidatedJournalRestorePlan {
  journalDir: string | null;
  sourcesToRestore: Array<{
    entry: PendingSettlementJournalEntry;
    absPath: string;
    backupAbsPath: string;
  }>;
  createdFilesToDelete: Array<{
    entry: PendingSettlementJournalEntry;
    absPath: string;
  }>;
}

/**
 * R4-P1-06: Phase A (zero-mutation pre-validation) for journal restoration.
 * Verifies root identity, trusted journal ownership, EVERY target file's current disk state,
 * AND every required backup file's existence and exact `preSha256` BEFORE modifying or deleting
 * a single file (so an untracked inbox archive is NEVER deleted if source backup is missing/corrupt).
 */
function validatePendingSettlementJournalRestore(
  canonicalRoot: string,
  pending: PendingCompileSettlement,
  stateDir: string,
): ValidatedJournalRestorePlan | null {
  if (pending.rootIdentity) {
    const rootNow = tryLstat(canonicalRoot);
    if (
      !rootNow
      || rootNow.isSymbolicLink()
      || !rootNow.isDirectory()
      || rootNow.dev !== pending.rootIdentity.dev
      || rootNow.ino !== pending.rootIdentity.ino
    ) {
      logger.warn('[bot-memory] pendingSettlement journal restore aborted: root directory identity changed');
      return null;
    }
  }

  const entries = pending.journalEntries;
  if (!entries || entries.length === 0) {
    for (const exp of pending.expectedFiles) {
      let abs: string;
      try {
        abs = resolveAndVerifyRelativePath(canonicalRoot, exp.relPath, { mustExist: false }).absPath;
      } catch {
        return null;
      }
      const cur = tryLstat(abs);
      if (exp.postSha256 !== null && cur && cur.isFile() && !cur.isSymbolicLink()) {
        const hashed = hashRegularFileStreamBounded(abs);
        if (hashed && hashed.sha256 === exp.postSha256) {
          return null;
        }
      }
    }
    return { journalDir: null, sourcesToRestore: [], createdFilesToDelete: [] };
  }

  const needsBackupDir = entries.some((e) => e.existedBefore);
  let trustedJournalDir: string | null = null;
  if (needsBackupDir) {
    trustedJournalDir = verifyTrustedJournalDir(stateDir, pending.batchId, pending.journalDirIdentity);
    if (!trustedJournalDir) {
      logger.warn(`[bot-memory] pendingSettlement journal ownership check failed for batch=${pending.batchId}`);
      return null;
    }
  }

  const sourcesToRestore: ValidatedJournalRestorePlan['sourcesToRestore'] = [];
  const createdFilesToDelete: ValidatedJournalRestorePlan['createdFilesToDelete'] = [];
  const isApplyingStage = pending.stage === 'applying';

  for (const entry of entries) {
    let verified: ReturnType<typeof resolveAndVerifyRelativePath>;
    try {
      verified = resolveAndVerifyRelativePath(canonicalRoot, entry.relPath, { mustExist: false });
    } catch {
      return null;
    }
    const abs = verified.absPath;
    const cur = tryLstat(abs);
    let curSha256: string | null = null;
    if (cur) {
      if (cur.isSymbolicLink() || !cur.isFile()) {
        return null;
      }
      const hashed = hashRegularFileStreamBounded(abs);
      if (!hashed) {
        return null;
      }
      curSha256 = hashed.sha256;
    }

    // Already at pre-transaction state -> nothing to mutate for this file.
    if (curSha256 === entry.preSha256) {
      continue;
    }

    // Non-destructive guard: in 'committing' stage, current disk content MUST match this
    // batch's exact postSha256 (otherwise external edit occurred). In 'applying' stage
    // (crash mid-write), if postSha256 is recorded it must match postSha256.
    if (!isApplyingStage || entry.postSha256 !== null) {
      if (curSha256 !== entry.postSha256) {
        logger.warn(`[bot-memory] pendingSettlement restore aborted: external edit detected on ${entry.relPath}`);
        return null;
      }
    } else if (curSha256 !== null && entry.existedBefore) {
      // Applying stage crashed before postSha256 was recorded on an existing file that changed;
      // fail closed rather than risking overwriting an external edit.
      return null;
    }

    if (entry.existedBefore) {
      if (
        !trustedJournalDir
        || !entry.backupFileName
        || !JOURNAL_BACKUP_NAME_RE.test(entry.backupFileName)
        || entry.preSha256 === null
      ) {
        return null;
      }
      const src = join(trustedJournalDir, entry.backupFileName);
      const srcSt = tryLstat(src);
      if (!srcSt || srcSt.isSymbolicLink() || !srcSt.isFile()) {
        return null;
      }
      const bakHashed = hashRegularFileStreamBounded(src);
      if (!bakHashed || bakHashed.sha256 !== entry.preSha256) {
        logger.warn(`[bot-memory] pendingSettlement backup digest mismatch for ${entry.relPath}; aborting restore`);
        return null;
      }
      sourcesToRestore.push({ entry, absPath: abs, backupAbsPath: src });
    } else if (cur && cur.isFile() && !cur.isSymbolicLink()) {
      createdFilesToDelete.push({ entry, absPath: abs });
    }
  }

  return {
    journalDir: trustedJournalDir,
    sourcesToRestore,
    createdFilesToDelete,
  };
}

function executePendingSettlementJournalRestore(
  canonicalRoot: string,
  pending: PendingCompileSettlement,
  plan: ValidatedJournalRestorePlan,
): boolean {
  // Phase B: Restore ALL pre-existing source files FIRST and verify each restored SHA-256.
  // If ANY source restore fails, STOP immediately without deleting any created/archived copy!
  for (const item of plan.sourcesToRestore) {
    const parentAbs = dirname(item.absPath);
    try {
      mkdirSync(parentAbs, { recursive: true, mode: 0o755 });
      const tmpDest = `${item.absPath}.jrestore-${process.pid}-${randomBytes(4).toString('hex')}`;
      try {
        copyFileSync(item.backupAbsPath, tmpDest);
        if (item.entry.mode !== undefined) {
          try { chmodSync(tmpDest, item.entry.mode); } catch { /* best effort */ }
        }
        renameSync(tmpDest, item.absPath);
      } catch (err) {
        try { unlinkSync(tmpDest); } catch { /* ignore */ }
        throw err;
      }
      const postCheck = hashRegularFileStreamBounded(item.absPath);
      if (!postCheck || postCheck.sha256 !== item.entry.preSha256) {
        return false;
      }
    } catch {
      return false;
    }
  }

  // Phase C: Only AFTER every source file is restored & verified, delete newly created/archived files.
  for (const item of plan.createdFilesToDelete) {
    try {
      const cur = tryLstat(item.absPath);
      if (cur && !cur.isSymbolicLink() && cur.isFile()) {
        unlinkSync(item.absPath);
      }
    } catch {
      return false;
    }
  }

  if (pending.createdDirs) {
    for (let i = pending.createdDirs.length - 1; i >= 0; i -= 1) {
      try {
        const dirAbs = join(canonicalRoot, ...pending.createdDirs[i]!.split('/'));
        const st = tryLstat(dirAbs);
        if (
          st
          && !st.isSymbolicLink()
          && st.isDirectory()
          && isPathInsideRoot(canonicalWikiRealpath(dirAbs), canonicalRoot)
          && isDirEmpty(dirAbs)
        ) {
          rmdirSync(dirAbs);
        }
      } catch { /* best effort */ }
    }
  }

  return true;
}

function samePreIndexEntry(
  a: PendingSettlementPreIndexEntry | null | undefined,
  b: PendingSettlementPreIndexEntry | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.mode === b.mode && a.blobSha === b.blobSha;
}

/**
 * R4-P1-08: Verifies a Git commit by parsing exact Git commit trailers (`Botmux-Memory-Batch`)
 * — NEVER substring `--grep` — AND verifies that the matched commit's tree matches the batch's
 * expected files/blobs.
 */
async function verifyGitCommitTrailerAndTree(
  canonicalRoot: string,
  homeDir: string,
  pending: PendingCompileSettlement,
): Promise<{ status: 'matched' | 'not_found' | 'error' }> {
  const logRes = await execGitText(canonicalRoot, homeDir, [
    'log',
    '-n',
    '20',
    '--format=%H%x1e%(trailers:key=Botmux-Memory-Batch,valueonly=true,separator=%x1f)%x1d',
  ]);
  if (!logRes.ok) {
    return { status: 'error' };
  }
  const matchingShas: string[] = [];
  for (const rec of logRes.stdout.split('\x1d')) {
    const trimmedRec = rec.trim();
    if (!trimmedRec) continue;
    const sepIdx = trimmedRec.indexOf('\x1e');
    if (sepIdx <= 0) continue;
    const sha = trimmedRec.slice(0, sepIdx).trim();
    const trailerBlock = trimmedRec.slice(sepIdx + 1);
    if (!GIT_SHA_RE.test(sha)) continue;
    const values = trailerBlock.split('\x1f').map((v) => v.trim()).filter((v) => v.length > 0);
    if (values.includes(pending.batchId)) {
      matchingShas.push(sha);
    }
  }
  if (matchingShas.length === 0) {
    return { status: 'not_found' };
  }

  const expectedPaths = pending.expectedFiles.map((e) => e.relPath);
  for (const sha of matchingShas) {
    if (expectedPaths.length === 0) {
      return { status: 'matched' };
    }
    const treeRes = await execGitText(canonicalRoot, homeDir, [
      'ls-tree',
      '-r',
      '-z',
      sha,
      '--',
      ...expectedPaths,
    ]);
    if (!treeRes.ok) {
      return { status: 'error' };
    }
    const treeMap = new Map<string, string>();
    for (const entry of treeRes.stdout.split('\0')) {
      if (!entry) continue;
      const tabIdx = entry.indexOf('\t');
      if (tabIdx <= 0) continue;
      const metaParts = entry.slice(0, tabIdx).split(' ');
      const relPath = entry.slice(tabIdx + 1);
      const blobSha = metaParts[2] ?? '';
      if (blobSha) treeMap.set(relPath, blobSha);
    }
    let treeMatches = true;
    for (const exp of pending.expectedFiles) {
      const actualBlob = treeMap.get(exp.relPath);
      if (exp.postSha256 === null) {
        if (actualBlob !== undefined) {
          treeMatches = false;
          break;
        }
      } else {
        if (!actualBlob) {
          treeMatches = false;
          break;
        }
        if (exp.postBlobSha && actualBlob !== exp.postBlobSha) {
          treeMatches = false;
          break;
        }
      }
    }
    if (treeMatches) {
      return { status: 'matched' };
    }
  }
  return { status: 'not_found' };
}

/**
 * R4-P1-05 & R4-P2-03: Reverts ONLY Git index entries proven to belong to this uncommitted
 * batch, preserving any pre-existing or post-crash user-staged index entry X.
 * Throws `BotMemoryError(500, 'git_reset_failed', { paths, indexDirty: true })` on Git failure.
 */
async function restoreGitIndexForPendingBatch(
  canonicalRoot: string,
  homeDir: string,
  pending: PendingCompileSettlement,
  headStatus: 'present' | 'unborn',
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const paths = pending.stagedPaths;
  if (paths.length === 0) return { ok: true };

  const curRes = await readGitIndexEntries(canonicalRoot, homeDir, paths);
  if (!curRes.ok) {
    throw new BotMemoryError(500, 'git_reset_failed', { paths, indexDirty: true });
  }

  const headEntries = new Map<string, PendingSettlementPreIndexEntry>();
  if (headStatus === 'present') {
    const headTree = await execGitText(canonicalRoot, homeDir, ['ls-tree', '-r', '-z', 'HEAD', '--', ...paths]);
    if (!headTree.ok) {
      throw new BotMemoryError(500, 'git_reset_failed', { paths, indexDirty: true });
    }
    for (const raw of headTree.stdout.split('\0')) {
      if (!raw) continue;
      const tabIdx = raw.indexOf('\t');
      if (tabIdx <= 0) continue;
      const metaParts = raw.slice(0, tabIdx).split(' ');
      const relPath = raw.slice(tabIdx + 1);
      const mode = metaParts[0] ?? '';
      const blobSha = metaParts[2] ?? '';
      if (mode && blobSha) headEntries.set(relPath, { mode, blobSha });
    }
  }

  const expectedPostBlobByPath = new Map<string, string | null>();
  for (const exp of pending.expectedFiles) {
    if (exp.postSha256 === null) {
      expectedPostBlobByPath.set(exp.relPath, null);
    } else if (exp.postBlobSha) {
      expectedPostBlobByPath.set(exp.relPath, exp.postBlobSha);
    }
  }
  if (pending.journalEntries) {
    for (const je of pending.journalEntries) {
      if (!expectedPostBlobByPath.has(je.relPath)) {
        if (je.postSha256 === null) {
          expectedPostBlobByPath.set(je.relPath, null);
        } else if (je.postBlobSha) {
          expectedPostBlobByPath.set(je.relPath, je.postBlobSha);
        }
      }
    }
  }

  const resetToHeadPaths: string[] = [];
  const restoreExactCacheInfo: Array<{ relPath: string; entry: PendingSettlementPreIndexEntry }> = [];

  for (const relPath of paths) {
    const cur = curRes.entries[relPath] ?? null;
    const headEntry = headEntries.get(relPath) ?? null;
    const pre = pending.preIndexEntries && Object.prototype.hasOwnProperty.call(pending.preIndexEntries, relPath)
      ? pending.preIndexEntries[relPath] ?? null
      : headEntry;

    // Already at pre-batch index state — nothing to revert.
    if (samePreIndexEntry(cur, pre)) {
      continue;
    }

    // If crashed during 'applying' stage, this batch had NOT started staging yet -> any index diff is external.
    if (pending.stage === 'applying') {
      return { ok: false, reason: 'external_staged_edit' };
    }

    // Verify the current staged entry matches THIS batch's expected post-write blob (or deletion).
    if (!expectedPostBlobByPath.has(relPath)) {
      return { ok: false, reason: 'unverifiable_staged_entry' };
    }
    const expectedBlob = expectedPostBlobByPath.get(relPath);
    if (expectedBlob === null) {
      if (cur !== null) {
        return { ok: false, reason: 'external_staged_edit' };
      }
    } else if (!cur || cur.blobSha !== expectedBlob) {
      return { ok: false, reason: 'external_staged_edit' };
    }

    if (samePreIndexEntry(pre, headEntry)) {
      resetToHeadPaths.push(relPath);
    } else if (pre !== null) {
      restoreExactCacheInfo.push({ relPath, entry: pre });
    } else {
      resetToHeadPaths.push(relPath);
    }
  }

  if (resetToHeadPaths.length > 0) {
    const resetOk = await gitResetExactPaths(canonicalRoot, homeDir, resetToHeadPaths, headStatus);
    if (!resetOk) {
      throw new BotMemoryError(500, 'git_reset_failed', { paths: resetToHeadPaths, indexDirty: true });
    }
  }
  for (const item of restoreExactCacheInfo) {
    const updateRes = await execGitText(canonicalRoot, homeDir, [
      'update-index',
      '--add',
      '--cacheinfo',
      `${item.entry.mode},${item.entry.blobSha},${item.relPath}`,
    ]);
    if (!updateRes.ok) {
      throw new BotMemoryError(500, 'git_reset_failed', { paths: [item.relPath], indexDirty: true });
    }
  }
  return { ok: true };
}

/**
 * R2-P1-04 & R3-P1-05 & R3-P2-04 & R4-P1-04..08,12 & R4-P2-03:
 * Reconciles any `pendingSettlement` written before/during Phase 3 mutations or `git commit`.
 * - Preserves unverifiable/legacy pending records intact so upgrades never silently drop them.
 * - Verifies root identity BEFORE touching Git index or files.
 * - Git repos verify exact `Botmux-Memory-Batch` trailer AND commit tree; uncommitted batches
 *   pre-validate ALL WAL backups & disk digests, revert ONLY batch-owned index entries (preserving
 *   any user-staged index entry X and throwing `git_reset_failed` on Git reset failure), and
 *   restore all source files before deleting any archive.
 * - Cleans up ONLY registered files inside trusted `stateDir/journals/<batchId>`.
 * MUST be called inside `wikiLock(canonicalRoot)` (obeying `wikiLock -> stateLock`).
 */
async function reconcilePendingSettlement(
  appId: string,
  canonicalRoot: string,
  resolved: ResolvedOptions,
): Promise<PersistedBotMemoryState> {
  const state = readBotMemoryState(resolved.stateDir, appId);
  const pending = state.pendingSettlement;
  if (!pending) {
    return state;
  }
  if (isUnverifiablePendingSettlement(pending)) {
    // R4-P1-12: Keep unverifiable/legacy pending record unresolved so callers fail closed.
    return state;
  }
  if (!sameCanonicalWikiPath(pending.wikiRoot, canonicalRoot)) {
    return state;
  }
  const activeJob = getBotMemoryCompileJobState(appId);
  if (activeJob.status === 'running' && activeJob.runId === pending.runId) {
    return state;
  }

  let committed = false;
  let recoveredUncommitted = false;

  const isGitMode = pending.repoMode === 'git' || (pending.repoMode === undefined && pending.hasGitRepo);

  if (isGitMode) {
    const repoState = await inspectGitRepoState(canonicalRoot, resolved.homeDir);
    if (repoState !== 'git_repo') {
      return state;
    }
    const head = await probeGitHead(canonicalRoot, resolved.homeDir);
    if (head.status === 'error') {
      return state;
    }
    if (head.status === 'present' && pending.stage !== 'applying') {
      const verifyRes = await verifyGitCommitTrailerAndTree(canonicalRoot, resolved.homeDir, pending);
      if (verifyRes.status === 'error') {
        return state;
      }
      if (verifyRes.status === 'matched') {
        committed = true;
      }
    }

    if (!committed) {
      // R4-P1-05 & R4-P1-06: Validate root identity, WAL backups, and disk files FIRST
      // before touching Git index or any file on disk.
      const restorePlan = validatePendingSettlementJournalRestore(canonicalRoot, pending, resolved.stateDir);
      if (!restorePlan) {
        logger.warn(`[bot-memory] pendingSettlement journal validation failed for batch=${pending.batchId}; keeping pending`);
        return state;
      }
      const indexRes = await restoreGitIndexForPendingBatch(
        canonicalRoot,
        resolved.homeDir,
        pending,
        head.status,
      );
      if (!indexRes.ok) {
        logger.warn(`[bot-memory] pendingSettlement index restore skipped (${indexRes.reason}) for batch=${pending.batchId}; keeping pending`);
        return state;
      }
      const restoredOk = executePendingSettlementJournalRestore(canonicalRoot, pending, restorePlan);
      if (!restoredOk) {
        logger.warn(`[bot-memory] pendingSettlement journal restore incomplete for batch=${pending.batchId}; keeping pending`);
        return state;
      }
      recoveredUncommitted = true;
    }
  } else {
    // Plain (no-git) wiki: only settle as committed if stage !== 'applying' AND non-empty
    // `expectedFiles` + all `archivedInboxPaths` match exact post-write SHA-256 on disk.
    let allMatched = pending.stage !== 'applying' && pending.expectedFiles.length > 0;
    if (allMatched) {
      for (const exp of pending.expectedFiles) {
        let abs: string;
        try {
          abs = resolveAndVerifyRelativePath(canonicalRoot, exp.relPath, { mustExist: false }).absPath;
        } catch {
          allMatched = false;
          break;
        }
        const cur = tryLstat(abs);
        if (exp.postSha256 === null) {
          if (cur) {
            allMatched = false;
            break;
          }
        } else {
          if (!cur || cur.isSymbolicLink() || !cur.isFile()) {
            allMatched = false;
            break;
          }
          const hashed = hashRegularFileStreamBounded(abs);
          if (!hashed || hashed.sha256 !== exp.postSha256) {
            allMatched = false;
            break;
          }
        }
      }
    }
    if (allMatched) {
      for (const arch of pending.archivedInboxPaths) {
        let fromAbs: string;
        let toAbs: string;
        try {
          fromAbs = resolveAndVerifyRelativePath(canonicalRoot, arch.from, { mustExist: false }).absPath;
          toAbs = resolveAndVerifyRelativePath(canonicalRoot, arch.to, { mustExist: false }).absPath;
        } catch {
          allMatched = false;
          break;
        }
        if (tryLstat(fromAbs)) {
          allMatched = false;
          break;
        }
        const toSt = tryLstat(toAbs);
        if (!toSt || toSt.isSymbolicLink() || !toSt.isFile()) {
          allMatched = false;
          break;
        }
        const hashed = hashRegularFileStreamBounded(toAbs);
        if (!hashed || hashed.sha256 !== arch.postSha256) {
          allMatched = false;
          break;
        }
      }
    }
    if (allMatched) {
      committed = true;
    } else {
      const restorePlan = validatePendingSettlementJournalRestore(canonicalRoot, pending, resolved.stateDir);
      if (!restorePlan) {
        return state;
      }
      const restoredOk = executePendingSettlementJournalRestore(canonicalRoot, pending, restorePlan);
      if (!restoredOk) {
        return state;
      }
      recoveredUncommitted = true;
    }
  }

  if (!committed && !recoveredUncommitted) {
    return state;
  }

  const nextState = await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
    if (
      !fresh.pendingSettlement
      || isUnverifiablePendingSettlement(fresh.pendingSettlement)
      || fresh.pendingSettlement.batchId !== pending.batchId
    ) {
      return;
    }
    if (committed) {
      if (pending.proposalResolution) {
        const resolution = pending.proposalResolution;
        const store = readBotMemoryProposalStore(resolved.stateDir, appId);
        if (store.pending?.id === resolution.proposalId) {
          store.lastResolved = { ...store.pending, status: 'applied', resolvedAt: resolution.resolvedAt,
            resolvedBy: resolution.resolvedBy };
          store.pending = null;
          store.pendingSettlement = { proposalId: resolution.proposalId, kind: 'applied',
            processedInbox: pending.newlyProcessedInbox, skippedInbox: pending.blockedInboxKeys ?? [],
            processedTraces: pending.consumedTraceKeys, skippedTraces: pending.skippedTraceKeys,
            memoryProgress: pending.memoryProgress, compiledAt: pending.compiledAt,
            summary: pending.summary, lintWarnings: pending.lintWarnings };
          writeBotMemoryProposalStore(resolved.stateDir, appId, store);
        } else if (store.lastResolved?.id !== resolution.proposalId || store.lastResolved.status !== 'applied') {
          throw new BotMemoryError(409, 'pending_settlement_unresolved');
        }
        fresh.lastSettledProposalId = resolution.proposalId;
      }
      applyMemoryProgressUpdates(resolved.stateDir, appId, pending.batchId, pending.memoryProgress ?? []);
      if (pending.memoryProgress?.length) fresh.lastProgressTransactionId = pending.batchId;
      fresh.processedInbox.push(...pending.newlyProcessedInbox);
      fresh.skippedInbox.push(...(pending.blockedInboxKeys ?? []));
      fresh.processedTraces.push(...pending.consumedTraceKeys);
      fresh.skippedTraces.push(...pending.skippedTraceKeys);
      fresh.lastCompiledAt = pending.compiledAt;
      fresh.lastResult = pending.summary;
      if (pending.suppressed?.length) fresh.lastSuppressed = pending.suppressed;
      fresh.lastError = null;
      fresh.lastErrorAt = null;
      if (pending.hasWikiMutations) {
        fresh.lastLint = { status: 'pass', warnings: pending.lintWarnings, errors: 0 };
      }
      if (pending.isFinalBatch && fresh.lastRunId !== pending.runId) {
        fresh.runSeq = (fresh.runSeq ?? 0) + 1;
        fresh.lastRunId = pending.runId;
      }
      if (fresh.activeRunId === pending.runId) {
        fresh.activeRunId = null;
      }
    } else if (recoveredUncommitted) {
      if (fresh.activeRunId === pending.runId) {
        fresh.activeRunId = null;
      }
    }
    fresh.pendingSettlement = null;
  });

  cleanupTrustedJournalDir(
    resolved.stateDir,
    pending.batchId,
    pending.journalEntries,
    pending.journalDirIdentity,
  );
  return nextState;
}

function buildCompilerStatus(
  appId: string,
  bot: BotConfig,
  resolved: ResolvedOptions,
  state: PersistedBotMemoryState,
): BotMemoryCompilerStatus {
  const availability = inspectBotMemoryCompilerAvailability(bot, resolved.dataDir, resolved);
  const jobState = getBotMemoryCompileJobState(appId);
  const persistFailure = getBotMemoryPersistFailure(appId);
  const usePersistFailure =
    jobState.status === 'idle'
    && persistFailure !== undefined
    && persistFailure.runGeneration >= state.latestRunGeneration
    && state.lastRunId !== persistFailure.runId;
  const runId = jobState.status === 'running'
    ? jobState.runId
    : usePersistFailure
      ? persistFailure.runId
      : (state.lastRunId ?? undefined);
  return {
    mode: 'bot-cli',
    available: availability.available,
    ...(availability.available ? {} : { unavailableReason: availability.unavailableReason }),
    status: jobState.status,
    startedAt: jobState.startedAt,
    ...(runId ? { runId } : {}),
    lastError: usePersistFailure ? persistFailure.error : state.lastError,
    lastErrorAt: usePersistFailure ? persistFailure.errorAt : state.lastErrorAt,
    lastResult: state.lastResult,
    runSeq: state.runSeq,
  };
}

async function buildOverview(
  appId: string,
  bot: BotConfig,
  resolved: ResolvedOptions,
  globalStatus: GlobalCompiledWikiStatus,
  state?: PersistedBotMemoryState,
  persistMigrations = false,
): Promise<BotMemoryOverview> {
  const inspected = inspectEffectiveWiki(bot, resolved, globalStatus);
  const traceState = resolveTraceState(bot, resolved.homeDir);
  let currentState = state ?? readBotMemoryState(resolved.stateDir, appId);
  let pendingProposal: BotMemoryProposal | null = null;
  let proposalStoreCorrupted = false;
  try {
    pendingProposal = readBotMemoryProposalStore(resolved.stateDir, appId).pending;
  } catch {
    pendingProposal = null;
    proposalStoreCorrupted = true;
  }
  // A damaged proposal store cannot safely participate in recovery. Keep its
  // journal intact while still allowing the user to inspect and change settings.
  if (inspected.valid && !state && !proposalStoreCorrupted) {
    currentState = await reconcilePendingSettlement(appId, inspected.canonicalRoot, resolved);
    try { pendingProposal = readBotMemoryProposalStore(resolved.stateDir, appId).pending; }
    catch { pendingProposal = null; proposalStoreCorrupted = true; }
  }
  const compiler = buildCompilerStatus(appId, bot, resolved, currentState);
  const effectiveIssueCode = proposalStoreCorrupted
    ? 'proposal_store_corrupted'
    : (inspected.valid ? undefined : inspected.issueCode);
  const processedInboxSet = new Set([...currentState.processedInbox, ...currentState.skippedInbox]);
  const processedTraceSet = new Set(currentState.processedTraces);
  const skippedTraceSet = new Set(currentState.skippedTraces);
  const inheritedGlobalRoot = globalStatus.status === 'ok' ? (globalStatus.compiledWiki?.root ?? null) : null;
  const globalConfigUnreadable = globalStatus.status === 'unreadable';
  const customExtractionRules = readMemoryExtractionRules(resolved.stateDir, appId);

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
      extractionRules: customExtractionRules ?? BOT_MEMORY_DEFAULT_EXTRACTION_RULES,
      extractionRulesCustomized: customExtractionRules !== null,
      fixedExtractionRules: getMemoryFixedRules(),
      rejections: readMemoryRejections(resolved.stateDir, appId),
      lastSuppressed: currentState.lastSuppressed,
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
      compiler,
      pendingProposal,
      ...(effectiveIssueCode ? { issueCode: effectiveIssueCode } : {}),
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

  const { readable: readableInbox } = collectReadablePendingInboxFiles(
    inspected.canonicalRoot,
    processedInboxSet,
  );
  for (const file of readableInbox) {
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
  const discovery = await discoverPendingTraceCandidates(
    appId,
    bot,
    resolved,
    traceState,
    processedTraceSet,
    skippedTraceSet,
    currentState.skippedTraceWatermark,
    currentState.traceScanCursor,
  );
  if (!state && !proposalStoreCorrupted && !currentState.pendingSettlement) {
    await pruneExpiredMemoryProgress(resolved, appId, bot, traceState.resolvedTraceDir, discovery.expiredProgress);
    await persistEmptyTraceProgress(resolved, appId, bot, traceState.resolvedTraceDir, discovery.emptyProgress);
  }
  if (persistMigrations) {
    await persistMemoryTraceMigrations(resolved, appId, discovery.migrations);
  }
  if (!state) {
    currentState = await persistTraceScanStateIfChanged(
      resolved,
      appId,
      currentState,
      discovery,
      traceState.resolvedTraceDir,
    );
  }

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
    extractionRules: customExtractionRules ?? BOT_MEMORY_DEFAULT_EXTRACTION_RULES,
    extractionRulesCustomized: customExtractionRules !== null,
    fixedExtractionRules: getMemoryFixedRules(),
    rejections: readMemoryRejections(resolved.stateDir, appId),
    lastSuppressed: currentState.lastSuppressed,
    stats: {
      pageCount,
      inboxCount,
      pendingTraceCount: discovery.candidates.length,
      indexLines,
      indexMaxLines,
      lastCompiledAt: currentState.lastCompiledAt,
      lastLintStatus: currentState.lastLint.status,
      lastLintWarnings: currentState.lastLint.warnings,
      lastLintErrors: currentState.lastLint.errors,
    },
    entries,
    compiler,
    pendingProposal,
    ...(proposalStoreCorrupted ? { issueCode: 'proposal_store_corrupted' } : {}),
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
  rememberBotMemoryDirs(initialBot, resolved);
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
    const status =
      msg === 'owner_required'
        ? 403
        : msg === 'configuration_changed' || msg === 'invalid_trace_scope'
          ? 409
          : 400;
    return new BotMemoryError(status, msg);
  }
  return new BotMemoryError(500, 'trace_settings_failed');
}

function validateSavedTracePolicyBeforeEnable(bot: BotConfig): void {
  const oncall = bot.defaultOncall;
  if (!oncall) return;
  if (hasInvalidTraceScope(oncall)) {
    throw new BotMemoryError(409, 'invalid_trace_scope');
  }
  if (resolveEffectiveTraceScope(oncall) === 'group_regex' && !validateTraceGroupNameRegex(oncall.traceGroupNameRegex)) {
    throw new BotMemoryError(400, 'invalid_trace_group_regex');
  }
}

interface CoordinatedWikiLockOptions {
  abortBeforeLock: boolean;
  includeStateLock: boolean;
  rejectUnresolvedPending?: boolean;
}

/**
 * R3-P1-03 & R3-P1-05: Unified lock coordinator enforcing global lock order:
 *   [allocLock (if caller holds it)] -> wikiLock(liveOldRoot) -> [stateLock(appId)] -> bots.json
 * Never trusts a pre-lock root decision: reads current `oldRoot`, aborts active jobs outside
 * `wikiLock`, acquires `wikiLock(oldRoot)`, and re-verifies inside the lock that current root
 * is STILL `oldRoot` (retrying up to `MAX_ROOT_LOCK_RETRIES` times before failing with
 * `409 configuration_changed`).
 */
async function withCoordinatedCurrentWikiLock<T>(
  appId: string,
  bot: BotConfig,
  resolved: ResolvedOptions,
  lockOpts: CoordinatedWikiLockOptions,
  fn: (ctx: { currentRoot: string | null }) => Promise<T>,
): Promise<T> {
  rememberBotMemoryDirs(bot, resolved);
  for (let attempt = 0; attempt <= MAX_ROOT_LOCK_RETRIES; attempt += 1) {
    assertBotCurrent(appId, bot, resolved);
    const globalStatus = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
    const inspected = inspectEffectiveWiki(bot, resolved, globalStatus);
    const observedRoot = inspected.valid ? inspected.canonicalRoot : null;

    if (lockOpts.abortBeforeLock) {
      abortBotMemoryCompile(appId);
    }

    if (!observedRoot) {
      await waitForBotMemoryAbortOrCommitSettlement(appId);
      const runWithoutWikiLock = async (): Promise<{ retry: true } | { retry: false; value: T }> => {
        assertBotCurrent(appId, bot, resolved);
        const freshGlobal = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
        const freshInspected = inspectEffectiveWiki(bot, resolved, freshGlobal);
        if (freshInspected.valid) {
          return { retry: true };
        }
        if (lockOpts.rejectUnresolvedPending) {
          const st = readBotMemoryState(resolved.stateDir, appId);
          if (st.pendingSettlement) {
            throw new BotMemoryError(409, 'pending_settlement_unresolved');
          }
        }
        return { retry: false, value: await fn({ currentRoot: null }) };
      };
      const outcome = lockOpts.includeStateLock
        ? await withQueuedLock(resolved.stateDir, stateLockStem(appId), resolved.lockWaitMs, runWithoutWikiLock)
        : await runWithoutWikiLock();
      if (!outcome.retry) return outcome.value;
      continue;
    }

    const outcome = await withQueuedLock(
      resolved.stateDir,
      wikiLockStem(observedRoot),
      resolved.lockWaitMs,
      async (): Promise<{ retry: true } | { retry: false; value: T }> => {
        assertBotCurrent(appId, bot, resolved);
        const freshGlobal = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
        const freshInspected = inspectEffectiveWiki(bot, resolved, freshGlobal);
        if (
          !freshInspected.valid
          || !sameCanonicalWikiPath(freshInspected.canonicalRoot, observedRoot)
        ) {
          return { retry: true };
        }
        if (lockOpts.abortBeforeLock) {
          abortBotMemoryCompile(appId);
        }
        await waitForBotMemoryAbortOrCommitSettlement(appId);
        // Re-verify root once more after waiting on any commit barrier.
        const postWaitGlobal = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
        const postWaitInspected = inspectEffectiveWiki(bot, resolved, postWaitGlobal);
        if (
          !postWaitInspected.valid
          || !sameCanonicalWikiPath(postWaitInspected.canonicalRoot, observedRoot)
        ) {
          return { retry: true };
        }
        if (lockOpts.rejectUnresolvedPending) {
          const reconciled = await reconcilePendingSettlement(appId, observedRoot, resolved);
          if (reconciled.pendingSettlement) {
            throw new BotMemoryError(409, 'pending_settlement_unresolved');
          }
        }
        if (lockOpts.includeStateLock) {
          const value = await withQueuedLock(
            resolved.stateDir,
            stateLockStem(appId),
            resolved.lockWaitMs,
            async () => {
              if (lockOpts.rejectUnresolvedPending) {
                const freshState = readBotMemoryState(resolved.stateDir, appId);
                if (freshState.pendingSettlement) {
                  throw new BotMemoryError(409, 'pending_settlement_unresolved');
                }
              }
              return fn({ currentRoot: observedRoot });
            },
          );
          return { retry: false, value };
        }
        return { retry: false, value: await fn({ currentRoot: observedRoot }) };
      },
    );
    if (!outcome.retry) return outcome.value;
  }
  throw new BotMemoryError(409, 'configuration_changed');
}

interface CreatedInitFileRecord {
  relPath: string;
  absPath: string;
  dev: number;
  ino: number;
  size: number;
  sha256: string;
}

interface InitWikiTransaction {
  rootDir: string;
  rootIdentity: DirIdentity | null;
  createdRootDir: boolean;
  createdSubdirs: Array<{ relDir: string; identity: DirIdentity }>;
  createdFiles: CreatedInitFileRecord[];
  createdGitDir: boolean;
  gitDirIdentity: DirIdentity | null;
  gitInitToken: string | null;
  stagedByInitFiles: string[];
  gitHasExternalIndexOrObjects?: boolean;
}

function beginInitWikiTransaction(
  targetDir: string,
  template: WikiTemplateId,
  now: Date,
  txRef?: { current: InitWikiTransaction | null },
): { initRes: ReturnType<typeof initCompiledWiki>; tx: InitWikiTransaction } {
  // R3-P1-06: Create InitWikiTransaction BEFORE invoking `initCompiledWiki()` and
  // record root identity, created subdirs, and created files incrementally so even
  // a mid-template failure cleans up partial template artifacts safely.
  const tx: InitWikiTransaction = {
    rootDir: canonicalizeMaybeMissing(targetDir),
    rootIdentity: null,
    createdRootDir: false,
    createdSubdirs: [],
    createdFiles: [],
    createdGitDir: false,
    gitDirIdentity: null,
    gitInitToken: null,
    stagedByInitFiles: [],
  };
  if (txRef) txRef.current = tx;

  const initRes = initCompiledWiki(targetDir, {
    template,
    now,
    // R3-P3-01: Forward unified 256 KiB file budget to internal lintCompiledWiki().
    maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES,
    onRootReady: (canonicalRoot, createdRootDir) => {
      tx.rootDir = canonicalRoot;
      tx.createdRootDir = createdRootDir;
      try {
        tx.rootIdentity = captureDirIdentity(canonicalRoot);
      } catch {
        tx.rootIdentity = null;
      }
    },
    onSubdirCreated: (relDir, absDir) => {
      try {
        const st = lstatSync(absDir);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          tx.createdSubdirs.push({ relDir, identity: { dev: st.dev, ino: st.ino } });
        }
      } catch { /* ignore */ }
    },
    onFileWritten: (relPath, absPath) => {
      try {
        const { buf, stat } = readBoundedRegularFile(absPath, BOT_MEMORY_MAX_FILE_BYTES);
        tx.createdFiles.push({
          relPath,
          absPath,
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          sha256: sha256Hex(buf),
        });
      } catch {
        // If a template file disappeared immediately, do not attempt blind deletion later.
      }
    },
  });
  return { initRes, tx };
}

function hasAnyExternalGitRefs(gitAbs: string): boolean {
  const hasFilesUnder = (dirAbs: string): boolean => {
    const st = tryLstat(dirAbs);
    if (!st) return false;
    if (st.isSymbolicLink() || !st.isDirectory()) return true;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return true;
      const abs = join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        if (hasFilesUnder(abs)) return true;
      } else {
        return true;
      }
    }
    return false;
  };
  if (hasFilesUnder(join(gitAbs, 'refs', 'heads'))) return true;
  if (hasFilesUnder(join(gitAbs, 'refs', 'tags'))) return true;
  if (hasFilesUnder(join(gitAbs, 'refs', 'remotes'))) return true;
  const packedRefs = tryLstat(join(gitAbs, 'packed-refs'));
  if (packedRefs) {
    if (packedRefs.isSymbolicLink() || !packedRefs.isFile() || packedRefs.size > 0) return true;
  }
  return false;
}

function hasAnyGitIndexOrObjects(gitAbs: string): boolean {
  // R4-P1-09: If `.git/index` exists or `.git/objects` holds any loose object/pack,
  // a user has staged files or written Git objects into the repository — NEVER delete `.git`.
  if (tryLstat(join(gitAbs, 'index'))) return true;
  const objectsAbs = join(gitAbs, 'objects');
  const objSt = tryLstat(objectsAbs);
  if (!objSt) return false;
  if (objSt.isSymbolicLink() || !objSt.isDirectory()) return true;
  let entries;
  try {
    entries = readdirSync(objectsAbs, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) return true;
    const abs = join(objectsAbs, entry.name);
    if (entry.name === 'info' || entry.name === 'pack') {
      if (!entry.isDirectory()) return true;
      try {
        if (readdirSync(abs).length > 0) return true;
      } catch {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

/**
 * R2-P1-05 & R2-P2-01 & R3-P1-06 & R4-P1-09: Non-destructive init cleanup.
 * - Verifies root directory (dev, ino) before touching ANYTHING.
 * - For `.git`, refuses deletion unless root (dev, ino), `.git` (dev, ino), the unique
 *   `.git/.botmux-init-txn` token, absence of any refs/branches/tags, AND absence of any
 *   user index or object data are all verified; otherwise preserves `.git` intact and throws
 *   `BotMemoryError(500, 'recovery_incomplete')`.
 * - Only removes template files verified by (dev, ino, size, sha256) and empty created subdirs
 *   matching recorded (dev, ino).
 */
function cleanupInitWikiTransaction(tx: InitWikiTransaction | null): void {
  if (!tx) return;
  let preservedTamperedRepo = false;

  const rootSt = tryLstat(tx.rootDir);
  if (
    !rootSt
    || rootSt.isSymbolicLink()
    || !rootSt.isDirectory()
    || (tx.rootIdentity && (rootSt.dev !== tx.rootIdentity.dev || rootSt.ino !== tx.rootIdentity.ino))
  ) {
    if (tx.rootIdentity && rootSt) {
      logger.warn('[bot-memory] init cleanup aborted: wiki root directory identity changed; preserving contents');
      throw new BotMemoryError(500, 'recovery_incomplete', {
        restorationIncomplete: true,
        reason: 'root_identity_changed',
      });
    }
    return;
  }

  if (tx.createdGitDir) {
    const gitAbs = join(tx.rootDir, '.git');
    const gitSt = tryLstat(gitAbs);
    let safeToRemoveGit = false;
    if (
      gitSt
      && !gitSt.isSymbolicLink()
      && gitSt.isDirectory()
      && tx.gitDirIdentity !== null
      && tx.gitInitToken !== null
      && gitSt.dev === tx.gitDirIdentity.dev
      && gitSt.ino === tx.gitDirIdentity.ino
    ) {
      try {
        const realGit = canonicalWikiRealpath(gitAbs);
        const markerAbs = join(gitAbs, GIT_INIT_TXN_MARKER);
        const markerSt = tryLstat(markerAbs);
        if (
          isPathInsideRoot(realGit, tx.rootDir)
          && markerSt
          && !markerSt.isSymbolicLink()
          && markerSt.isFile()
          && markerSt.size <= 256
        ) {
          const markerRaw = readBoundedRegularFile(markerAbs, 256).buf.toString('utf8').trim();
          const indexAndObjectsOwned =
            !tx.gitHasExternalIndexOrObjects
            && (tx.stagedByInitFiles.length > 0 || !hasAnyGitIndexOrObjects(gitAbs));
          if (
            markerRaw === tx.gitInitToken
            && !hasAnyExternalGitRefs(gitAbs)
            && indexAndObjectsOwned
          ) {
            safeToRemoveGit = true;
          }
        }
      } catch {
        safeToRemoveGit = false;
      }
    }

    if (safeToRemoveGit) {
      try {
        rmSync(gitAbs, { recursive: true, force: true });
      } catch {
        preservedTamperedRepo = true;
      }
    } else if (gitSt) {
      logger.warn('[bot-memory] init cleanup preserved .git: ownership marker, dev/ino, or refs check failed');
      preservedTamperedRepo = true;
    }
  }

  for (const rec of tx.createdFiles) {
    try {
      const curSt = tryLstat(rec.absPath);
      if (
        !curSt
        || curSt.isSymbolicLink()
        || !curSt.isFile()
        || curSt.dev !== rec.dev
        || curSt.ino !== rec.ino
        || curSt.size !== rec.size
      ) {
        continue;
      }
      const { buf } = readBoundedRegularFile(rec.absPath, BOT_MEMORY_MAX_FILE_BYTES);
      if (sha256Hex(buf) !== rec.sha256) {
        continue;
      }
      unlinkSync(rec.absPath);
    } catch { /* best effort */ }
  }
  for (let i = tx.createdSubdirs.length - 1; i >= 0; i -= 1) {
    try {
      const { relDir, identity } = tx.createdSubdirs[i]!;
      const subAbs = join(tx.rootDir, ...relDir.split('/'));
      const subSt = tryLstat(subAbs);
      if (
        subSt
        && !subSt.isSymbolicLink()
        && subSt.isDirectory()
        && subSt.dev === identity.dev
        && subSt.ino === identity.ino
        && isDirEmpty(subAbs)
      ) {
        rmdirSync(subAbs);
      }
    } catch { /* best effort */ }
  }
  if (tx.createdRootDir) {
    try {
      const curRootSt = tryLstat(tx.rootDir);
      if (
        curRootSt
        && !curRootSt.isSymbolicLink()
        && curRootSt.isDirectory()
        && (!tx.rootIdentity || (curRootSt.dev === tx.rootIdentity.dev && curRootSt.ino === tx.rootIdentity.ino))
        && isDirEmpty(tx.rootDir)
      ) {
        rmdirSync(tx.rootDir);
      }
    } catch { /* best effort */ }
  }

  if (preservedTamperedRepo) {
    throw new BotMemoryError(500, 'recovery_incomplete', {
      restorationIncomplete: true,
      preservedGit: true,
    });
  }
}

function buildNextDefaultOncallForRmw(
  prior: BotDefaultOncall | undefined,
  opts: {
    traceDir: string;
    days: number;
    traceScope?: 'oncall_only' | 'group_regex' | 'all_chats';
    traceIncludePrivate?: boolean;
  },
): BotDefaultOncall {
  const traceDir = opts.traceDir.trim();
  const days = opts.days;
  if (!VALID_RETENTION_DAYS.has(days) || (!traceDir && days)) {
    throw new BotMemoryError(400, 'invalid_trace_retention');
  }
  const typeError = validateTraceScopePatchTypes({
    traceScope: opts.traceScope,
    traceIncludePrivate: opts.traceIncludePrivate,
  });
  if (typeError) {
    throw new BotMemoryError(typeError === 'invalid_trace_scope' ? 409 : 400, typeError);
  }
  const workingDir = typeof prior?.workingDir === 'string' ? prior.workingDir : '';
  const next: BotDefaultOncall = {
    ...prior,
    enabled: prior?.enabled === true && !!workingDir,
    workingDir,
    since: prior ? prior.since ?? 0 : Date.now(),
  };
  const scopeResult = applyTraceScopePatch(next, prior, {
    traceScope: opts.traceScope,
    traceIncludePrivate: opts.traceIncludePrivate,
    requireRegexIfGroupScope: Boolean(traceDir),
    rejectUnrepairedInvalidPrior: Boolean(traceDir),
  });
  if (!scopeResult.ok) {
    throw new BotMemoryError(scopeResult.error === 'invalid_trace_scope' ? 409 : 400, scopeResult.error);
  }
  const followup = normalizeTraceFollowup(next.traceThreadFollowup);
  if (followup) next.traceThreadFollowup = followup;
  else delete next.traceThreadFollowup;
  const chatFollowup = normalizeTraceFollowup(next.traceChatFollowup);
  if (chatFollowup) next.traceChatFollowup = chatFollowup;
  else delete next.traceChatFollowup;
  if (traceDir) next.traceDir = traceDir;
  else delete next.traceDir;
  if (days) next.traceRetentionDays = days;
  else delete next.traceRetentionDays;
  return next;
}

export async function getBotMemoryOverview(
  appId: string,
  opts?: BotMemoryOptions,
  persistMigrations = false,
): Promise<BotMemoryOverview> {
  const resolved = resolveOptions(opts);
  const bot = getRegisteredBotOrThrow(appId);
  await reconcilePendingProposalSettlementIfNeeded(resolved.stateDir, appId, resolved.lockWaitMs);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assertBotCurrent(appId, bot, resolved);
    const globalStatus = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
    const inspected = inspectEffectiveWiki(bot, resolved, globalStatus);
    if (!inspected.valid) {
      return buildOverview(appId, bot, resolved, globalStatus);
    }
    const locked = await withQueuedLock(resolved.stateDir, wikiLockStem(inspected.canonicalRoot), resolved.lockWaitMs, async () => {
      assertBotCurrent(appId, bot, resolved);
      const freshGlobal = readGlobalCompiledWikiStatus({ homeDir: resolved.homeDir });
      const freshInspected = inspectEffectiveWiki(bot, resolved, freshGlobal);
      if (freshInspected.valid && !sameCanonicalWikiPath(freshInspected.canonicalRoot, inspected.canonicalRoot)) {
        return null;
      }
      return buildOverview(appId, bot, resolved, freshGlobal, undefined, persistMigrations);
    });
    if (locked !== null) return locked;
  }
  throw new BotMemoryError(409, 'configuration_changed');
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

  const committedMeta = await withQueuedLock(resolved.stateDir, 'bot-memory-alloc', resolved.lockWaitMs, async () => {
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
    const initTxRef: { current: InitWikiTransaction | null } = { current: null };
    let pendingWikiBind: CompiledWikiConfig | null = null;

    // Pre-validate saved trace policy BEFORE creating any wiki directory or .git repository.
    const preTraceState = resolveTraceState(initialBot, resolved.homeDir);
    if (preTraceState.traceSupported && !preTraceState.traceEnabled && preTraceState.hasSavedTracePolicy) {
      validateSavedTracePolicyBeforeEnable(initialBot);
    }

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
            const started = beginInitWikiTransaction(check.expandedRoot, template, resolved.now(), initTxRef);
            chosenWikiCanonical = started.initRes.root;
            createdWiki = true;
            await gitInitAndCommitInitial(
              started.initRes.root,
              resolved.homeDir,
              started.initRes.createdFiles,
              initTxRef.current,
            );
          } else {
            const canonical = canonicalWikiRealpath(check.expandedRoot);
            const indexSt = tryLstat(join(canonical, 'index.md'));
            if (!indexSt || indexSt.isSymbolicLink() || !indexSt.isFile()) {
              throw new BotMemoryError(409, 'wiki_dir_not_empty');
            }
            const repoState = await inspectGitRepoState(canonical, resolved.homeDir);
            if (repoState === 'git_error') {
              throw new BotMemoryError(500, 'git_commit_failed');
            }
            if (repoState === 'git_repo') {
              const headState = await probeGitHead(canonical, resolved.homeDir);
              if (headState.status === 'present') {
                chosenWikiCanonical = canonical;
              } else if (headState.status === 'error') {
                throw new BotMemoryError(500, 'git_commit_failed');
              } else {
                throw new BotMemoryError(409, 'wiki_dir_not_empty');
              }
            } else {
              const starterFiles = isStarterOnlyWiki(canonical);
              const lint = lintCompiledWiki(canonical, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES });
              if (starterFiles && lint.ok) {
                initTxRef.current = {
                  rootDir: canonical,
                  rootIdentity: captureDirIdentity(canonical),
                  createdRootDir: false,
                  createdSubdirs: [],
                  createdFiles: [],
                  createdGitDir: false,
                  gitDirIdentity: null,
                  gitInitToken: null,
                  stagedByInitFiles: [],
                };
                await gitInitAndCommitInitial(
                  canonical,
                  resolved.homeDir,
                  starterFiles,
                  initTxRef.current,
                );
                chosenWikiCanonical = canonical;
              } else if (lint.ok) {
                // Existing hand-initialized valid wiki without git: allow read/write/compile without mis-committing user files.
                chosenWikiCanonical = canonical;
              } else {
                throw new BotMemoryError(409, 'wiki_dir_not_empty');
              }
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
          const started = beginInitWikiTransaction(allocated.expanded, template, resolved.now(), initTxRef);
          chosenWikiCanonical = started.initRes.root;
          createdWiki = true;
          await gitInitAndCommitInitial(
            started.initRes.root,
            resolved.homeDir,
            started.initRes.createdFiles,
            initTxRef.current,
          );
          pendingWikiBind = { root: allocated.expanded };
        } else {
          throw new BotMemoryError(409, globalCheck.issueCode ?? 'wiki_unavailable');
        }
      } else {
        const extraReserved = globalStatus.compiledWiki
          ? [...reservedCanonical, canonicalizeMaybeMissing(expandHome(globalStatus.compiledWiki.root, resolved.homeDir))]
          : reservedCanonical;
        const allocated = allocateDefaultDir('botmux-wiki-', botSlug, resolved, denyRoots, extraReserved, 'wiki');
        const started = beginInitWikiTransaction(allocated.expanded, template, resolved.now(), initTxRef);
        chosenWikiCanonical = started.initRes.root;
        createdWiki = true;
        await gitInitAndCommitInitial(
          started.initRes.root,
          resolved.homeDir,
          started.initRes.createdFiles,
          initTxRef.current,
        );
        pendingWikiBind = { root: allocated.expanded };
      }
    } catch (err) {
      cleanupInitWikiTransaction(initTxRef.current);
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
        cleanupInitWikiTransaction(initTxRef.current);
        throw err;
      }
    } else if (traceState.traceSupported && traceState.traceEnabled) {
      preservedTracePolicy = true;
    }

    const cleanupNewTrace = (): void => {
      if (newlyCreatedTraceDir) {
        try {
          const st = tryLstat(newlyCreatedTraceDir);
          if (st && !st.isSymbolicLink() && st.isDirectory() && isDirEmpty(newlyCreatedTraceDir)) {
            rmdirSync(newlyCreatedTraceDir);
          }
        } catch { /* best effort */ }
      }
    };

    if (pendingWikiBind) {
      const hostCheck = validateCompiledWikiHostRoot(pendingWikiBind.root, {
        homeDir: resolved.homeDir,
        extraDenyRoots: denyRoots,
      });
      if (!hostCheck.ok) {
        cleanupNewTrace();
        cleanupInitWikiTransaction(initTxRef.current);
        throw new BotMemoryError(
          400,
          hostCheck.reason === 'wiki_root_denied' ? 'compiled_wiki_denied_root' : 'invalid_compiled_wiki',
        );
      }
    }

    const expectedExistingWikiRoot = initialBot.compiledWiki?.root;

    const persistUnderStateLock = async (): Promise<void> => {
      assertBotCurrent(appId, initialBot, resolved);
      if (initialBot.compiledWiki?.root !== expectedExistingWikiRoot) {
        throw new BotMemoryError(409, 'configuration_changed');
      }

      const willChangeRoot = Boolean(pendingWikiBind) && (initialBot.compiledWiki?.root ?? null) !== (pendingWikiBind?.root ?? null);
      const needTraceWrite = Boolean(traceState.traceSupported && !traceState.traceEnabled && targetTraceDir);
      if (pendingWikiBind || needTraceWrite) {
        const previousWiki = initialBot.compiledWiki ? { ...initialBot.compiledWiki } : null;
        if (willChangeRoot) {
          await notifyBotCompiledWikiChanged({
            larkAppId: appId,
            previous: previousWiki,
            next: pendingWikiBind ? { ...pendingWikiBind } : null,
            phase: 'before',
            homeDir: resolved.homeDir,
            dataDir: resolved.dataDir,
            stateDir: resolved.stateDir,
            lockWaitMs: resolved.lockWaitMs,
            wikiLockHeld: true,
            stateLockHeld: true,
          });
        }

        let committedOncall: BotDefaultOncall | undefined;
        let committedPreserved = preservedTracePolicy;
        const rmwRes = await rmwBotEntry(
          appId,
          (entry) => {
            assertBotCurrent(appId, initialBot, resolved);
            if (initialBot.compiledWiki?.root !== expectedExistingWikiRoot) {
              throw new BotMemoryError(409, 'configuration_changed');
            }
            if (pendingWikiBind) {
              entry.compiledWiki = pendingWikiBind;
            }
            if (needTraceWrite && targetTraceDir) {
              if (traceState.hasSavedTracePolicy) {
                const savedDays = entry.defaultOncall?.traceRetentionDays;
                const days = typeof savedDays === 'number' && VALID_RETENTION_DAYS.has(savedDays) ? savedDays : 0;
                committedOncall = buildNextDefaultOncallForRmw(entry.defaultOncall, {
                  traceDir: targetTraceDir,
                  days,
                });
                committedPreserved = true;
              } else {
                committedOncall = buildNextDefaultOncallForRmw(entry.defaultOncall, {
                  traceDir: targetTraceDir,
                  days: 0,
                  traceScope: 'all_chats',
                  traceIncludePrivate: body.includePrivate === true,
                });
                committedPreserved = false;
              }
              entry.defaultOncall = committedOncall;
            }
            return { write: true, result: undefined };
          },
          {
            beforeCommit: () => {
              assertBotCurrent(appId, initialBot, resolved);
              if (initialBot.compiledWiki?.root !== expectedExistingWikiRoot) {
                throw new BotMemoryError(409, 'configuration_changed');
              }
            },
            onCommitted: () => {
              if (pendingWikiBind) {
                initialBot.compiledWiki = pendingWikiBind;
              }
              if (needTraceWrite && committedOncall) {
                initialBot.defaultOncall = committedOncall;
              }
            },
          },
        );
        if (!rmwRes.ok) {
          throw new BotMemoryError(
            rmwRes.reason === 'bot_not_in_config' ? 404 : 400,
            rmwRes.reason,
          );
        }
        if (needTraceWrite) {
          createdTrace = true;
          preservedTracePolicy = committedPreserved;
        }
        if (willChangeRoot) {
          await notifyBotCompiledWikiChanged({
            larkAppId: appId,
            previous: previousWiki,
            next: pendingWikiBind ? { ...pendingWikiBind } : null,
            phase: 'after',
            homeDir: resolved.homeDir,
            dataDir: resolved.dataDir,
            stateDir: resolved.stateDir,
            lockWaitMs: resolved.lockWaitMs,
            wikiLockHeld: true,
            stateLockHeld: true,
          });
        }
      }

      // First enable or re-enable after system disable: restore default autoCompile unless user manually disabled it.
      const currentState = readBotMemoryState(resolved.stateDir, appId);
      if (!currentState.autoCompileUserDisabled && (!currentState.autoCompile.enabled || !currentState.autoCompileArmed)) {
        currentState.autoCompile.enabled = true;
        currentState.autoCompileArmed = true;
        writeBotMemoryState(resolved.stateDir, appId, currentState);
      }
    };

    try {
      // Strict global lock order: [1] allocLock -> [2] wikiLock(liveOldRoot) -> [3] stateLock(appId) -> [4] rmwBotEntry
      if (pendingWikiBind) {
        await withCoordinatedCurrentWikiLock(
          appId,
          initialBot,
          resolved,
          { abortBeforeLock: true, includeStateLock: true, rejectUnresolvedPending: true },
          persistUnderStateLock,
        );
      } else {
        await withQueuedLock(resolved.stateDir, stateLockStem(appId), resolved.lockWaitMs, persistUnderStateLock);
      }
    } catch (err) {
      cleanupNewTrace();
      if (pendingWikiBind && !initialBot.compiledWiki) {
        cleanupInitWikiTransaction(initTxRef.current);
      }
      throw mapOncallStoreError(err);
    }

    return {
      compiledWiki: initialBot.compiledWiki ?? null,
      createdWiki,
      createdTrace,
      preservedTracePolicy,
    };
  });

  // R2-P2-04: Build overview AFTER releasing allocLock/wikiLock/stateLock via locked getBotMemoryOverview().
  const overview = await getBotMemoryOverview(appId, opts);
  return {
    ...overview,
    ...committedMeta,
  };
}

export async function disableBotMemory(
  appId: string,
  opts?: BotMemoryOptions,
): Promise<DisableBotMemoryResult> {
  const resolved = resolveOptions(opts);
  const initialBot = getRegisteredBotOrThrow(appId);
  assertBotCurrent(appId, initialBot, resolved);

  // Strict global lock order: [1] allocLock -> [2] wikiLock(liveOldRoot) -> [3] stateLock(appId) -> [4] rmwBotEntry.
  const preservedPath = await withQueuedLock(resolved.stateDir, 'bot-memory-alloc', resolved.lockWaitMs, () =>
    withCoordinatedCurrentWikiLock(
      appId,
      initialBot,
      resolved,
      { abortBeforeLock: true, includeStateLock: true, rejectUnresolvedPending: true },
      async () => {
        assertBotCurrent(appId, initialBot, resolved);
        abortBotMemoryCompile(appId);
        const preserved = initialBot.compiledWiki?.root ?? null;
        if (initialBot.compiledWiki !== undefined) {
          const writeRes = await updateBotCompiledWikiConfig(appId, null, {
            homeDir: resolved.homeDir,
            dataDir: resolved.dataDir,
            stateDir: resolved.stateDir,
            lockWaitMs: resolved.lockWaitMs,
            loadedBotsConfigPath: resolved.loadedBotsConfigPath,
            extraDenyRoots: resolved.extraDenyRoots,
            wikiLockHeld: true,
            stateLockHeld: true,
          });
          if (!writeRes.ok) {
            throw new BotMemoryError(writeRes.reason === 'bot_not_registered' ? 404 : 400, writeRes.reason);
          }
        }
        const state = readBotMemoryState(resolved.stateDir, appId);
        if (state.autoCompile.enabled) {
          // System disable turns off autoCompile without setting autoCompileUserDisabled.
          state.autoCompile.enabled = false;
          writeBotMemoryState(resolved.stateDir, appId, state);
        }
        return preserved;
      },
    ),
  );

  // R2-P2-04: Build overview AFTER releasing stateLock and old wikiLock via locked getBotMemoryOverview().
  const overview = await getBotMemoryOverview(appId, opts);
  return {
    ...overview,
    compiledWiki: null,
    preservedPath,
  };
}

export async function getBotMemoryPage(
  appId: string,
  rawPath: unknown,
  opts?: BotMemoryOptions,
): Promise<BotMemoryPageDetail> {
  return withPinnedWikiLock(appId, opts, async ({ inspected }) => {
    const { relPath } = resolveAndVerifyRelativePath(inspected.canonicalRoot, rawPath, { mustExist: true });
    return readPageDetailFromDisk(inspected.canonicalRoot, relPath);
  });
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
        const existingV2 = extractWikiFrontmatterV2Fields(parsed.ok ? parsed.data : undefined);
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
          v2: existingV2,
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
          backup.recordWritten(targetRelPath, rendered);
          deleteWikiFileSafe(canonicalRoot, relPath);
          backup.recordDeleted(relPath);
          touchedGitPaths.push(relPath, targetRelPath, 'index.md');
        } else {
          targetRelPath = relPath;
          backup.snapshot(relPath);
          backup.snapshot('index.md');
          writeWikiFileSafe(canonicalRoot, relPath, rendered);
          backup.recordWritten(relPath, rendered);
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
        backup.recordWritten(targetRelPath, rendered);
        touchedGitPaths.push(targetRelPath, 'index.md');
        commitMessage = `add: ${title}`;
      }

      const rebuilt = rebuildIndexMarkdown(canonicalRoot);
      writeWikiFileSafe(canonicalRoot, 'index.md', rebuilt.content);
      backup.recordWritten('index.md', rebuilt.content);

      const lint = lintCompiledWiki(canonicalRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES });
      if (!lint.ok) {
        throw new BotMemoryError(409, 'lint_failed', {
          errors: lintReportIssues(lint),
        });
      }
    } catch (err) {
      backup.restore();
      throw err;
    }

    const commitRes = await gitCommitExactPaths(canonicalRoot, resolved.homeDir, touchedGitPaths, commitMessage);
    if (!commitRes.ok) {
      const isResetFailed = commitRes.error === 'git_reset_failed';
      backup.restore({ preserveTempBackups: isResetFailed });
      throw new BotMemoryError(
        commitRes.status,
        commitRes.error,
        isResetFailed ? { paths: commitRes.failedPaths, indexDirty: true } : undefined,
      );
    }
    backup.dispose();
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

    const beforeLintIssues = classified.kind === 'page'
      ? lintReportIssues(lintCompiledWiki(canonicalRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES }))
      : [];
    const backup = new WikiBackupTracker(canonicalRoot);
    const touchedGitPaths: string[] = [relPath];
    try {
      backup.snapshot(relPath);
      if (classified.kind === 'page') {
        backup.snapshot('index.md');
      }
      deleteWikiFileSafe(canonicalRoot, relPath);
      backup.recordDeleted(relPath);
      if (classified.kind === 'page') {
        const rebuilt = rebuildIndexMarkdown(canonicalRoot);
        writeWikiFileSafe(canonicalRoot, 'index.md', rebuilt.content);
        backup.recordWritten('index.md', rebuilt.content);
        touchedGitPaths.push('index.md');
        // Reject only newly introduced lint errors (e.g. broken backlinks) so users can still delete broken pages.
        const addedIssues = diffNewLintIssues(
          beforeLintIssues,
          lintReportIssues(lintCompiledWiki(canonicalRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES })),
        );
        if (addedIssues.length > 0) {
          throw new BotMemoryError(409, 'lint_failed', {
            errors: addedIssues,
          });
        }
      }
    } catch (err) {
      backup.restore();
      throw err;
    }

    const commitRes = await gitCommitExactPaths(canonicalRoot, resolved.homeDir, touchedGitPaths, `delete: ${relPath}`);
    if (!commitRes.ok) {
      const isResetFailed = commitRes.error === 'git_reset_failed';
      backup.restore({ preserveTempBackups: isResetFailed });
      throw new BotMemoryError(
        commitRes.status,
        commitRes.error,
        isResetFailed ? { paths: commitRes.failedPaths, indexDirty: true } : undefined,
      );
    }
    backup.dispose();
    activeOwnerNoteKeys(canonicalRoot, resolved.stateDir, appId);
    return { ok: true, deleted: relPath };
  });
}

/** Call while holding the wiki lock. Corrupt records never grant an exemption. */
function activeOwnerNoteKeys(canonicalRoot: string, stateDir: string, appId: string): Set<string> {
  try {
    const records = readOwnerNoteRecords(stateDir, appId);
    const retained = records.filter((item) => {
      if (item.root !== canonicalRoot) return true;
      try {
        const file = resolveAndVerifyRelativePath(canonicalRoot, item.path, { mustExist: true });
        return sha256Hex(readBoundedRegularFile(file.absPath, BOT_MEMORY_MAX_FILE_BYTES).buf) === item.hash;
      } catch { return false; }
    });
    if (retained.length !== records.length) writeOwnerNoteRecords(stateDir, appId, retained);
    return new Set(retained.filter((item) => item.root === canonicalRoot).map((item) => `${item.path}\0${item.hash}`));
  } catch (error) {
    logger.warn(`[bot-memory] owner note records unavailable; exemption disabled: ${String(error)}`);
    return new Set();
  }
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
    // R3-P2-04 & R3-P1-05: Reconcile any pending settlement BEFORE publishing a new inbox note
    // so an unsettled historical batch cannot later re-insert the same `processedInbox` key and
    // hide a same-day identical note. Fail closed if pending settlement remains unresolved.
    const reconciledState = await reconcilePendingSettlement(appId, canonicalRoot, resolved);
    if (reconciledState.pendingSettlement) {
      throw new BotMemoryError(409, 'pending_settlement_unresolved');
    }

    const rootStat = statSync(canonicalRoot);
    const denyRoots = resolveDenyRoots(bot, resolved, globalStatus);
    if (!denyRoots) {
      throw new BotMemoryError(409, 'deny_roots_unavailable');
    }
    const beforeLintIssues = lintReportIssues(
      lintCompiledWiki(canonicalRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES }),
    );
    // Cap to 32 chars so core writeWikiInboxNote does not truncate the trailing 8-hex hash.
    const entitySlug = toMemorySlug(title, 'note-', 32);
    const noteInput = {
      source: 'dashboard',
      entity: entitySlug,
      kind,
      title,
      body,
      createdAt: resolved.now().toISOString(),
    };
    // P1-09: Reject notes exceeding the 50-line inbox hard budget rather than silently truncating.
    let preview;
    try {
      preview = renderWikiInboxNote(noteInput);
    } catch {
      throw new BotMemoryError(400, 'invalid_note');
    }
    if (preview.truncated) {
      throw new BotMemoryError(400, 'note_too_long', { maxLines: WIKI_INBOX_MAX_LINES });
    }

    let noteRes;
    try {
      noteRes = writeWikiInboxNote(
        canonicalRoot,
        noteInput,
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
      if (code === 'slug_exhausted') throw new BotMemoryError(409, 'slug_exhausted');
      throw new BotMemoryError(400, 'invalid_note');
    }

    const writtenRead = readBoundedRegularFile(noteRes.path, BOT_MEMORY_MAX_FILE_BYTES);
    const writtenRaw = writtenRead.buf.toString('utf8');
    const writtenSha256 = sha256Hex(writtenRead.buf);
    const writtenDev = writtenRead.stat.dev;
    const writtenIno = writtenRead.stat.ino;
    const relPath = toPosix(relative(canonicalRoot, noteRes.path));

    // R4-P1-10: Unified non-destructive cleanup guard shared by ALL failure exits
    // (truncated note, lint failure, state lock/write failure, and Git failure).
    const removeNoteIfUnmodified = (): boolean => {
      const curSt = tryLstat(noteRes.path);
      if (!curSt) return true;
      if (curSt.isSymbolicLink() || !curSt.isFile() || curSt.dev !== writtenDev || curSt.ino !== writtenIno) {
        return false;
      }
      const hashed = hashRegularFileStreamBounded(noteRes.path);
      if (!hashed || hashed.sha256 !== writtenSha256) {
        return false;
      }
      try {
        unlinkSync(noteRes.path);
        return true;
      } catch {
        return false;
      }
    };

    if (noteRes.truncated) {
      if (!removeNoteIfUnmodified()) {
        throw new BotMemoryError(409, 'recovery_incomplete', { restorationIncomplete: true, path: relPath });
      }
      throw new BotMemoryError(400, 'note_too_long', { maxLines: WIKI_INBOX_MAX_LINES });
    }

    const addedIssues = diffNewLintIssues(
      beforeLintIssues,
      lintReportIssues(lintCompiledWiki(canonicalRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES })),
    );
    if (addedIssues.length > 0) {
      if (!removeNoteIfUnmodified()) {
        throw new BotMemoryError(409, 'recovery_incomplete', { restorationIncomplete: true, path: relPath });
      }
      throw new BotMemoryError(409, 'lint_failed', {
        errors: addedIssues,
      });
    }

    // R2-P2-06: Clear any matching historical processedInbox key inside the same save
    // transaction BEFORE committing to Git. Never swallow failure and return success.
    const newKey = inboxItemKey(relPath, writtenRaw);
    let removedPriorKey = false;
    const preState = readBotMemoryState(resolved.stateDir, appId);
    if (preState.processedInbox.includes(newKey) || preState.skippedInbox.includes(newKey)) {
      try {
        await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
          if (fresh.processedInbox.includes(newKey)) {
            fresh.processedInbox = fresh.processedInbox.filter((k) => k !== newKey);
            removedPriorKey = true;
          }
          if (fresh.skippedInbox.includes(newKey)) {
            fresh.skippedInbox = fresh.skippedInbox.filter((k) => k !== newKey);
          }
        });
      } catch (stateErr) {
        if (!removeNoteIfUnmodified()) {
          throw new BotMemoryError(409, 'recovery_incomplete', { restorationIncomplete: true, path: relPath });
        }
        if (stateErr instanceof BotMemoryError) throw stateErr;
        throw new BotMemoryError(500, 'state_write_failed');
      }
    }

    const commitRes = await gitCommitExactPaths(canonicalRoot, resolved.homeDir, [relPath], `note: ${title}`);
    if (!commitRes.ok) {
      const isResetFailed = commitRes.error === 'git_reset_failed';
      const cleaned = removeNoteIfUnmodified();
      if (removedPriorKey) {
        try {
          await updateBotMemoryStateLocked(resolved.stateDir, appId, resolved.lockWaitMs, (fresh) => {
            if (!fresh.processedInbox.includes(newKey)) {
              fresh.processedInbox.push(newKey);
            }
          });
        } catch { /* best effort */ }
      }
      if (!cleaned && !isResetFailed) {
        throw new BotMemoryError(409, 'recovery_incomplete', { restorationIncomplete: true, path: relPath });
      }
      throw new BotMemoryError(
        commitRes.status,
        commitRes.error,
        isResetFailed ? { paths: commitRes.failedPaths, indexDirty: true } : undefined,
      );
    }

    const entry = buildEntrySummary(relPath, noteRes.path);
    if (!entry) {
      throw new BotMemoryError(500, 'file_unreadable');
    }
    if (opts?.ownerNoteVerified) {
      try {
        assertBotCurrent(appId, bot, resolved);
        activeOwnerNoteKeys(canonicalRoot, resolved.stateDir, appId);
        const records = readOwnerNoteRecords(resolved.stateDir, appId);
        writeOwnerNoteRecords(resolved.stateDir, appId, [
          ...records.filter((item) => item.root !== canonicalRoot || item.path !== relPath),
          { root: canonicalRoot, path: relPath, hash: writtenSha256 },
        ]);
      } catch (error) {
        logger.warn(`[bot-memory] could not record owner note; exemption disabled: ${String(error)}`);
      }
    }
    return { ok: true, path: relPath, entry };
  });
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
): Promise<CompileBotMemorySyncResult> {
  const result = await triggerBotMemoryCompile(appId, opts, { wait: true, trigger: 'manual' });
  if (result.started) {
    throw new BotMemoryError(500, 'compiler_failed');
  }
  return result;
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
  const hasExtractionRules = Object.prototype.hasOwnProperty.call(req, 'extractionRules') && req.extractionRules !== undefined;
  const hasRemoveRejection = Object.prototype.hasOwnProperty.call(req, 'removeRejectionId') && req.removeRejectionId !== undefined;
  const hasTraceIncludePrivate = Object.prototype.hasOwnProperty.call(req, 'traceIncludePrivate') && req.traceIncludePrivate !== undefined;
  const hasCompiledWiki = Object.prototype.hasOwnProperty.call(req, 'compiledWiki') && req.compiledWiki !== undefined;

  if (hasExtractionRules && req.extractionRules !== null) {
    if (typeof req.extractionRules !== 'string' || !req.extractionRules.trim()) {
      throw new BotMemoryError(400, 'empty_extraction_rules');
    }
    if (Buffer.byteLength(req.extractionRules, 'utf8') > BOT_MEMORY_MAX_EXTRACTION_RULE_BYTES) {
      throw new BotMemoryError(400, 'extraction_rules_too_long');
    }
  }
  if (hasRemoveRejection && (typeof req.removeRejectionId !== 'string' || !req.removeRejectionId)) {
    throw new BotMemoryError(400, 'invalid_rejection_id');
  }

  if (hasAutoCompile) {
    if (!isPlainObject(req.autoCompile) || typeof req.autoCompile.enabled !== 'boolean') {
      throw new BotMemoryError(400, 'invalid_settings');
    }
    if (req.autoCompile.scheduleMode !== undefined) {
      if (
        typeof req.autoCompile.scheduleMode !== 'string'
        || !VALID_SCHEDULE_MODES.has(req.autoCompile.scheduleMode)
      ) {
        throw new BotMemoryError(400, 'invalid_schedule_mode');
      }
    }
    if (req.autoCompile.time !== undefined && !isValidScheduleTime(req.autoCompile.time)) {
      throw new BotMemoryError(400, 'invalid_time');
    }
    if (req.autoCompile.timezone !== undefined && !isValidScheduleTimeZone(req.autoCompile.timezone)) {
      throw new BotMemoryError(400, 'invalid_timezone');
    }
    if (req.autoCompile.weekdays !== undefined && !parseNormalizedWeekdays(req.autoCompile.weekdays)) {
      throw new BotMemoryError(400, 'invalid_weekdays');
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
    if (req.autoCompile.approvalMode !== undefined) {
      if (
        typeof req.autoCompile.approvalMode !== 'string'
        || !VALID_APPROVAL_MODES.has(req.autoCompile.approvalMode)
      ) {
        throw new BotMemoryError(400, 'invalid_approval_mode');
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

  const willTightenPrivate = hasTraceIncludePrivate && req.traceIncludePrivate === false;

  const runUpdate = async (wikiLockHeld: boolean): Promise<void> => {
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
      const hostCheck = validateCompiledWikiHostRoot(normalizedWiki.root, {
        homeDir: resolved.homeDir,
        extraDenyRoots: denyRoots,
      });
      if (!hostCheck.ok) {
        throw new BotMemoryError(
          400,
          hostCheck.reason === 'wiki_root_denied' ? 'compiled_wiki_denied_root' : 'invalid_compiled_wiki',
        );
      }
    }

    // R2-P1-09 & R3-P1-03: Combined defaultOncall + compiledWiki changes execute in ONE atomic
    // `rmwBotEntry` transaction while holding live `wikiLock(currentRoot)` + `stateLock`.
    if (hasTraceIncludePrivate || hasCompiledWiki) {
      const priorWiki = initialBot.compiledWiki ? { ...initialBot.compiledWiki } : null;
      const nextWiki = hasCompiledWiki ? (normalizedWiki ? { ...normalizedWiki } : null) : priorWiki;
      const rootChangedNow = hasCompiledWiki && (priorWiki?.root ?? null) !== (nextWiki?.root ?? null);
      if (rootChangedNow || willTightenPrivate) {
        abortBotMemoryCompile(appId);
      }
      if (rootChangedNow) {
        await notifyBotCompiledWikiChanged({
          larkAppId: appId,
          previous: priorWiki,
          next: nextWiki,
          phase: 'before',
          homeDir: resolved.homeDir,
          dataDir: resolved.dataDir,
          stateDir: resolved.stateDir,
          lockWaitMs: resolved.lockWaitMs,
          wikiLockHeld,
          stateLockHeld: true,
        });
      }

      let committedOncall: BotDefaultOncall | undefined;
      try {
        const rmwRes = await rmwBotEntry(
          appId,
          (entry) => {
            assertBotCurrent(appId, initialBot, resolved);
            if (hasTraceIncludePrivate) {
              const prior: BotDefaultOncall | undefined = entry.defaultOncall;
              const traceDir = prior?.traceDir?.trim() ?? '';
              const savedDays = prior?.traceRetentionDays;
              const days = traceDir && typeof savedDays === 'number' && VALID_RETENTION_DAYS.has(savedDays) ? savedDays : 0;
              committedOncall = buildNextDefaultOncallForRmw(prior, {
                traceDir,
                days,
                traceIncludePrivate: req.traceIncludePrivate,
              });
              entry.defaultOncall = committedOncall;
            }
            if (hasCompiledWiki) {
              if (normalizedWiki) {
                entry.compiledWiki = normalizedWiki;
              } else {
                delete entry.compiledWiki;
              }
            }
            return { write: true, result: undefined };
          },
          {
            beforeCommit: () => {
              assertBotCurrent(appId, initialBot, resolved);
            },
            onCommitted: () => {
              if (hasTraceIncludePrivate && committedOncall) {
                initialBot.defaultOncall = committedOncall;
              }
              if (hasCompiledWiki) {
                if (normalizedWiki) {
                  initialBot.compiledWiki = normalizedWiki;
                } else {
                  delete initialBot.compiledWiki;
                }
              }
            },
          },
        );
        if (!rmwRes.ok) {
          throw new BotMemoryError(
            rmwRes.reason === 'bot_not_in_config' ? 404 : 400,
            rmwRes.reason,
          );
        }
      } catch (err) {
        throw mapOncallStoreError(err);
      }

      if (rootChangedNow) {
        await notifyBotCompiledWikiChanged({
          larkAppId: appId,
          previous: priorWiki,
          next: nextWiki,
          phase: 'after',
          homeDir: resolved.homeDir,
          dataDir: resolved.dataDir,
          stateDir: resolved.stateDir,
          lockWaitMs: resolved.lockWaitMs,
          wikiLockHeld,
          stateLockHeld: true,
        });
      }
    }

    if (hasAutoCompile && req.autoCompile) {
      const state = readBotMemoryState(resolved.stateDir, appId);
      const nextScheduleMode = req.autoCompile.scheduleMode ?? state.autoCompile.scheduleMode;
      const normalizedWeekdays = req.autoCompile.weekdays !== undefined
        ? parseNormalizedWeekdays(req.autoCompile.weekdays)
        : (nextScheduleMode === 'weekly'
            ? (state.autoCompile.weekdays?.length ? state.autoCompile.weekdays : [...BOT_MEMORY_DEFAULT_WEEKDAYS])
            : state.autoCompile.weekdays);
      const nextState: PersistedBotMemoryState = {
        ...state,
        autoCompile: {
          enabled: req.autoCompile.enabled,
          scheduleMode: nextScheduleMode,
          time: req.autoCompile.time ?? state.autoCompile.time,
          ...(normalizedWeekdays ? { weekdays: normalizedWeekdays } : {}),
          timezone: req.autoCompile.timezone ?? state.autoCompile.timezone,
          intervalMinutes: req.autoCompile.intervalMinutes ?? state.autoCompile.intervalMinutes,
          approvalMode: req.autoCompile.approvalMode ?? state.autoCompile.approvalMode,
        },
        autoCompileArmed: req.autoCompile.enabled ? true : state.autoCompileArmed,
        autoCompileUserDisabled: !req.autoCompile.enabled,
      };
      writeBotMemoryState(resolved.stateDir, appId, nextState);
    }
    if (hasExtractionRules) {
      writeMemoryExtractionRules(resolved.stateDir, appId, req.extractionRules ?? null);
    }
    if (hasRemoveRejection) {
      const store = readBotMemoryProposalStore(resolved.stateDir, appId);
      if (store.pending?.retryResetPending) {
        finishProposalRetryReset(resolved.stateDir, appId, store);
      } else if (store.pending?.submittedChoices && !store.pending.rejectionsRecorded) {
        persistProposalRejections(resolved.stateDir, appId, store.pending);
        store.pending.rejectionsRecorded = true;
        writeBotMemoryProposalStore(resolved.stateDir, appId, store);
      }
      const entries = readMemoryRejections(resolved.stateDir, appId);
      writeMemoryRejections(resolved.stateDir, appId, entries.filter((entry) => entry.id !== req.removeRejectionId));
    }
  };

  // R3-P1-03: Never trust a pre-lock root comparison (`needsPriorWikiLock` / `rootChanged`).
  // Strict global lock order: [1] allocLock (all `compiledWiki` writes) -> [2] wikiLock(liveOldRoot) -> [3] stateLock -> [4] rmwBotEntry.
  if (hasCompiledWiki) {
    await withQueuedLock(resolved.stateDir, 'bot-memory-alloc', resolved.lockWaitMs, () =>
      withCoordinatedCurrentWikiLock(
        appId,
        initialBot,
        resolved,
        { abortBeforeLock: true, includeStateLock: true, rejectUnresolvedPending: true },
        () => runUpdate(true),
      ),
    );
  } else if (hasTraceIncludePrivate || hasRemoveRejection) {
    await withCoordinatedCurrentWikiLock(
      appId,
      initialBot,
      resolved,
      { abortBeforeLock: willTightenPrivate, includeStateLock: true },
      () => runUpdate(true),
    );
  } else {
    await withQueuedLock(resolved.stateDir, stateLockStem(appId), resolved.lockWaitMs, () => runUpdate(false));
  }

  // R2-P2-04: Always build overview AFTER releasing stateLock & prior wikiLock via locked getBotMemoryOverview().
  const overview = await getBotMemoryOverview(appId, opts);
  return {
    ...overview,
    compiledWiki: initialBot.compiledWiki ?? null,
  };
}

export async function lintBotMemory(
  appId: string,
  opts?: BotMemoryOptions,
): Promise<LintBotMemoryResult> {
  return withPinnedWikiLock(appId, opts, async ({ resolved, inspected }) => {
    const report = lintCompiledWiki(inspected.canonicalRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES });
    const errors = lintReportIssues(report);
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
  return withPinnedWikiLock(appId, opts, async ({ resolved, inspected }) => {
    const repoState = await inspectGitRepoState(inspected.canonicalRoot, resolved.homeDir);
    if (repoState === 'no_git') {
      return { ok: true, commits: [] };
    }
    if (repoState === 'git_error') {
      throw new BotMemoryError(409, 'git_unavailable');
    }
    const headState = await probeGitHead(inspected.canonicalRoot, resolved.homeDir);
    if (headState.status === 'unborn') {
      return { ok: true, commits: [] };
    }
    if (headState.status === 'error') {
      throw new BotMemoryError(409, 'git_unavailable');
    }
    const log = await execGitText(inspected.canonicalRoot, resolved.homeDir, [
      'log',
      '-n',
      '30',
      '--format=%H%x1f%h%x1f%s%x1f%aI',
    ]);
    if (!log.ok) {
      throw new BotMemoryError(409, 'git_unavailable');
    }
    const commits: BotMemoryHistoryResult['commits'] = [];
    for (const line of log.stdout.split('\n')) {
      if (!line.trim()) continue;
      const [sha, shortSha, message, date] = line.split('\x1f');
      if (!sha || !shortSha || !date) continue;
      commits.push({ sha, shortSha, message: message ?? '', date });
    }
    return { ok: true, commits };
  });
}

function validateGitTreeRelPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || CONTROL_CHAR_RE.test(relPath)) {
    return false;
  }
  const segs = relPath.split('/');
  return !segs.some((s) => s.length === 0 || s === '.' || s === '..' || isDotGitSegment(s));
}

const MANAGED_MEMORY_ROOT_FILES = new Set(['index.md', 'SCHEMA.md', 'log.md']);
const MANAGED_MEMORY_DIRS = new Set<string>([...Object.values(WIKI_PAGE_DIRS), 'inbox']);

function isManagedMemoryRelPath(relPath: string): boolean {
  if (!validateGitTreeRelPath(relPath)) return false;
  if (MANAGED_MEMORY_ROOT_FILES.has(relPath)) return true;
  if (!relPath.endsWith('.md')) return false;
  const slashIdx = relPath.indexOf('/');
  if (slashIdx <= 0) return false;
  return MANAGED_MEMORY_DIRS.has(relPath.slice(0, slashIdx));
}

function computeGitBlobObjectId(buf: Buffer, expectedHashHexLen: number): string {
  const algo = expectedHashHexLen === 64 ? 'sha256' : 'sha1';
  return createHash(algo)
    .update(`blob ${buf.byteLength}\0`)
    .update(buf)
    .digest('hex');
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
    const reconciled = await reconcilePendingSettlement(appId, canonicalRoot, resolved);
    if (reconciled.pendingSettlement) {
      throw new BotMemoryError(409, 'pending_settlement_unresolved');
    }
    const repoState = await inspectGitRepoState(canonicalRoot, resolved.homeDir);
    if (repoState !== 'git_repo') {
      throw new BotMemoryError(409, 'git_unavailable');
    }
    const headState = await probeGitHead(canonicalRoot, resolved.homeDir);
    if (headState.status !== 'present') {
      throw new BotMemoryError(409, 'git_unavailable');
    }
    const currentHead = headState.sha;

    const verified = await execGitText(canonicalRoot, resolved.homeDir, ['rev-parse', '--verify', `${sha}^{commit}`]);
    if (!verified.ok) {
      throw new BotMemoryError(404, 'commit_not_found');
    }
    const restoredSha = verified.stdout.trim();

    const targetTree = await execGitText(canonicalRoot, resolved.homeDir, ['ls-tree', '-r', '-z', restoredSha]);
    const headTree = await execGitText(canonicalRoot, resolved.homeDir, ['ls-tree', '-r', '-z', 'HEAD']);
    if (!targetTree.ok || !headTree.ok) {
      throw new BotMemoryError(500, 'git_read_failed');
    }

    type TreeEntry = { mode: string; blobSha: string };
    const parseTree = (raw: string): Map<string, TreeEntry> => {
      const map = new Map<string, TreeEntry>();
      for (const entry of raw.split('\0')) {
        if (!entry) continue;
        const tabIdx = entry.indexOf('\t');
        if (tabIdx <= 0) continue;
        const metaParts = entry.slice(0, tabIdx).split(' ');
        const relPath = entry.slice(tabIdx + 1);
        const mode = metaParts[0] ?? '';
        const blobSha = metaParts[2] ?? '';
        map.set(relPath, { mode, blobSha });
      }
      return map;
    };

    const allTargetFiles = parseTree(targetTree.stdout);
    const allHeadFiles = parseTree(headTree.stdout);

    // P1-06: Restrict rollback strictly to managed memory paths; never touch personal/unrelated repo files.
    const targetFiles = new Map<string, TreeEntry>();
    for (const [relPath, entry] of allTargetFiles.entries()) {
      if (!isManagedMemoryRelPath(relPath)) continue;
      if ((entry.mode !== '100644' && entry.mode !== '100755') || !GIT_SHA_RE.test(entry.blobSha)) {
        throw new BotMemoryError(400, 'invalid_commit_tree');
      }
      if (!validateRelativeMemoryPathSyntax(relPath)) {
        throw new BotMemoryError(400, 'invalid_commit_tree');
      }
      targetFiles.set(relPath, entry);
    }
    const headFiles = new Map<string, TreeEntry>();
    for (const [relPath, entry] of allHeadFiles.entries()) {
      if (!isManagedMemoryRelPath(relPath)) continue;
      headFiles.set(relPath, entry);
    }

    if (!targetFiles.has('index.md')) {
      throw new BotMemoryError(400, 'invalid_commit_tree');
    }

    // R2-P1-07: Compute ONLY managed paths that actually differ between target and HEAD.
    const toWrite = new Map<string, TreeEntry>();
    for (const [relPath, targetEntry] of targetFiles.entries()) {
      const headEntry = headFiles.get(relPath);
      if (!headEntry || headEntry.blobSha !== targetEntry.blobSha || headEntry.mode !== targetEntry.mode) {
        toWrite.set(relPath, targetEntry);
      }
    }
    const toDelete: Array<{ relPath: string; headEntry: TreeEntry }> = [];
    for (const [relPath, headEntry] of headFiles.entries()) {
      if (!targetFiles.has(relPath)) {
        toDelete.push({ relPath, headEntry });
      }
    }

    // R2-P2-07: Check EVERY target blob size via `git cat-file -s` BEFORE reading into memory,
    // and collect all target blobs asynchronously BEFORE checking dirty worktree & mutating disk.
    const collectedBlobs = new Map<string, { buf: Buffer; mode: number }>();
    for (const [relPath, entry] of toWrite.entries()) {
      const sizeRes = await execGitText(canonicalRoot, resolved.homeDir, ['cat-file', '-s', entry.blobSha]);
      if (!sizeRes.ok) {
        throw new BotMemoryError(500, 'git_read_failed');
      }
      const declaredSize = Number(sizeRes.stdout.trim());
      if (!Number.isSafeInteger(declaredSize) || declaredSize < 0) {
        throw new BotMemoryError(500, 'git_read_failed');
      }
      if (declaredSize > BOT_MEMORY_MAX_FILE_BYTES) {
        throw new BotMemoryError(413, 'file_too_large');
      }
      const blob = await execGitBuffer(
        canonicalRoot,
        resolved.homeDir,
        ['cat-file', 'blob', entry.blobSha],
        { maxBuffer: GIT_BLOB_MAX_BUFFER },
      );
      if (!blob.ok) {
        throw new BotMemoryError(500, 'git_read_failed');
      }
      if (blob.stdout.byteLength > BOT_MEMORY_MAX_FILE_BYTES || blob.stdout.byteLength !== declaredSize) {
        throw new BotMemoryError(blob.stdout.byteLength > BOT_MEMORY_MAX_FILE_BYTES ? 413 : 500, blob.stdout.byteLength > BOT_MEMORY_MAX_FILE_BYTES ? 'file_too_large' : 'git_read_failed');
      }
      collectedBlobs.set(relPath, {
        buf: blob.stdout,
        mode: entry.mode === '100755' ? 0o755 : 0o644,
      });
    }

    // Check dirty worktree across all managed paths AFTER all async blob reads finish.
    const affectedManagedPaths = [...new Set([...targetFiles.keys(), ...headFiles.keys()])].sort(compareAscii);
    if (affectedManagedPaths.length > 0) {
      const dirtyStatus = await execGitText(canonicalRoot, resolved.homeDir, [
        'status',
        '--porcelain=v1',
        '-z',
        '-uall',
        '--',
        ...affectedManagedPaths,
      ]);
      if (!dirtyStatus.ok) {
        throw new BotMemoryError(500, 'git_read_failed');
      }
      if (dirtyStatus.stdout.length > 0) {
        throw new BotMemoryError(409, 'rollback_dirty_worktree');
      }
    }

    const backup = new WikiBackupTracker(canonicalRoot);
    const touchedPaths: string[] = [];
    // Synchronous write/delete phase: zero awaits between per-file HEAD verification and write/delete.
    try {
      for (const [relPath, collected] of collectedBlobs.entries()) {
        const verifiedPath = resolveAndVerifyRelativePath(canonicalRoot, relPath, {
          mustExist: false,
          expectedDirIdentities: backup.getDirIdentities(),
        });
        const headEntry = headFiles.get(relPath);
        if (headEntry) {
          if (!verifiedPath.stat) {
            throw new BotMemoryError(409, 'rollback_dirty_worktree');
          }
          let curBuf: Buffer;
          try {
            curBuf = readBoundedRegularFile(verifiedPath.absPath, BOT_MEMORY_MAX_FILE_BYTES).buf;
          } catch {
            throw new BotMemoryError(409, 'rollback_dirty_worktree');
          }
          if (computeGitBlobObjectId(curBuf, headEntry.blobSha.length) !== headEntry.blobSha) {
            throw new BotMemoryError(409, 'rollback_dirty_worktree');
          }
        } else if (verifiedPath.stat) {
          // Untracked file appeared after `git status` — never overwrite!
          throw new BotMemoryError(409, 'rollback_dirty_worktree');
        }

        const parentRel = toPosix(dirname(relPath));
        if (parentRel && parentRel !== '.') {
          backup.ensureDir(parentRel);
        }
        backup.snapshot(relPath);
        const reVerified = resolveAndVerifyRelativePath(canonicalRoot, relPath, {
          mustExist: false,
          expectedDirIdentities: backup.getDirIdentities(),
        });
        atomicWriteFileSync(reVerified.absPath, collected.buf, {
          mode: collected.mode,
          followTargetSymlink: false,
        });
        try { chmodSync(reVerified.absPath, collected.mode); } catch { /* best effort */ }
        backup.recordWritten(relPath, collected.buf);
        touchedPaths.push(relPath);
      }

      for (const { relPath, headEntry } of toDelete) {
        // Section 7: Full relative path + parent directory dev/ino verification before deleting HEAD-only files.
        const verifiedPath = resolveAndVerifyRelativePath(canonicalRoot, relPath, {
          mustExist: false,
          expectedDirIdentities: backup.getDirIdentities(),
        });
        if (!verifiedPath.stat) {
          throw new BotMemoryError(409, 'rollback_dirty_worktree');
        }
        let curBuf: Buffer;
        try {
          curBuf = readBoundedRegularFile(verifiedPath.absPath, BOT_MEMORY_MAX_FILE_BYTES).buf;
        } catch {
          throw new BotMemoryError(409, 'rollback_dirty_worktree');
        }
        if (computeGitBlobObjectId(curBuf, headEntry.blobSha.length) !== headEntry.blobSha) {
          throw new BotMemoryError(409, 'rollback_dirty_worktree');
        }
        backup.snapshot(relPath);
        unlinkSync(verifiedPath.absPath);
        backup.recordDeleted(relPath);
        touchedPaths.push(relPath);
      }

      if (touchedPaths.length > 0) {
        const lint = lintCompiledWiki(canonicalRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES });
        if (!lint.ok) {
          throw new BotMemoryError(409, 'lint_failed', {
            errors: lintReportIssues(lint),
          });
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
      const isResetFailed = commitRes.error === 'git_reset_failed';
      backup.restore({ preserveTempBackups: isResetFailed });
      throw new BotMemoryError(
        commitRes.status,
        commitRes.error,
        isResetFailed ? { paths: commitRes.failedPaths, indexDirty: true } : undefined,
      );
    }
    backup.dispose();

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
        fresh.skippedInbox = fresh.skippedInbox.filter((k) => !activeInboxKeys.has(k));
      }
      fresh.processedTraces = fresh.processedTraces.filter((k) => {
        const sessionId = k.replace(/@t\d+$/, '');
        return retainedTraceSources.has(k) || retainedTraceSources.has(sanitizeSourceRef(k))
          || retainedTraceSources.has(sessionId) || retainedTraceSources.has(sanitizeSourceRef(sessionId));
      });
      const progress = readMemoryProgress(resolved.stateDir, appId);
      const knownSessionIds = new Set(Object.keys(progress.sessions).map(sanitizeSourceRef));
      const previous: Record<string, MemoryProgressEntry | null> = Object.create(null);
      let rewound = false;
      for (const [sessionId, entry] of Object.entries(progress.sessions)) {
        const safeId = sanitizeSourceRef(sessionId);
        const retained = [...retainedTraceSources].some((source) => {
          if (source === sessionId || source === safeId) return true;
          // An exact known session ID ending in -tN must not be treated as a
          // turn suffix belonging to a different, shorter session ID.
          if (knownSessionIds.has(source)) return false;
          return source.startsWith(`${safeId}-t`) && /^\d+$/.test(source.slice(safeId.length + 2))
            || source.startsWith(`${sessionId}@t`) && /^\d+$/.test(source.slice(sessionId.length + 2));
        });
        if (retained) continue;
        const firstWritten = entry.history?.find((interval) => interval.kind === 'written');
        if (!firstWritten) continue;
        previous[sessionId] = { ...entry, ...(entry.history ? { history: [...entry.history] } : {}) };
        entry.cursor = firstWritten.from;
        entry.history = entry.history?.filter((interval) => interval.kind === 'ignored');
        rewound = true;
      }
      if (rewound) {
        const transactionId = `rollback-${randomBytes(12).toString('hex')}`;
        writeMemoryProgress(resolved.stateDir, appId, { ...progress, pending: { transactionId, previous } });
        fresh.lastProgressTransactionId = transactionId;
      }
      fresh.traceScanCursor = null;
    });

    // R2-P2-01: Distinguish commit-succeeded-but-HEAD-unreadable from no-op commit;
    // never silently return the OLD HEAD as the new commit SHA.
    if (commitRes.committed && commitRes.headLookupFailed) {
      throw new BotMemoryError(500, 'git_read_failed', { committed: true });
    }
    const newCommitSha = commitRes.sha ?? currentHead;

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
  analyzerFactory?: BotMemoryAnalyzerFactory;
  pollIntervalMs?: number;
  now?: () => Date;
  onCompileError?: (err: unknown) => void;
}

export interface BotMemorySchedulerHandle {
  stop: () => Promise<void>;
  tick: () => Promise<void>;
}

/**
 * Periodic unref'd auto-compiler bound to a single daemon's `cachedLarkAppId`.
 * Polls every 60s by default; silently skips when disabled, compiler unavailable,
 * interval has not elapsed, no pending inbox/trace items exist, or another
 * compile job is already in flight.
 */
export function startBotMemoryScheduler(opts: BotMemorySchedulerOptions): BotMemorySchedulerHandle {
  let stopping = false;
  let stopGeneration = 0;
  let inFlight = false;
  let consecutiveFailures = 0;
  let nextAllowedAfterFailureMs = 0;
  let lastKnownAppId = '';
  const inFlightTriggers = new Set<Promise<void>>();
  const nowFn = opts.now ?? (() => new Date());

  const tick = async (): Promise<void> => {
    if (stopping || inFlight) return;
    const nowMs = nowFn().getTime();
    if (nowMs < nextAllowedAfterFailureMs) return;
    const appId = opts.getAppId();
    if (!appId) return;
    lastKnownAppId = appId;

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
    let state: PersistedBotMemoryState;
    try {
      state = readBotMemoryState(stateDir, appId);
    } catch (err) {
      opts.onCompileError?.(err);
      return;
    }
    // Resume a decision that was durably submitted before interruption, even
    // when automatic compilation itself is disabled.
    try {
      await reconcilePendingProposalSettlementIfNeeded(stateDir, appId, undefined);
      const pending = readBotMemoryProposalStore(stateDir, appId).pending;
      if (pending?.submittedChoices) {
        inFlight = true;
        const task = (async () => {
          try {
            await approveBotMemoryProposal(appId, pending.id, {
              homeDir, dataDir, stateDir, now: nowFn, choices: [...pending.submittedChoices!],
              current: () => {
                try { return opts.getAppId() === appId && getBot(appId).config === botCfg; }
                catch { return false; }
              },
            });
          } catch (err) { opts.onCompileError?.(err); }
          finally { inFlight = false; }
        })();
        inFlightTriggers.add(task);
        try { await task; } finally { inFlightTriggers.delete(task); }
        return;
      }
      if (pending) {
        return;
      }
    } catch (err) {
      opts.onCompileError?.(err);
      return;
    }
    if (!state.autoCompile.enabled) return;

    const availability = inspectBotMemoryCompilerAvailability(botCfg, dataDir, {
      analyzerFactory: opts.analyzerFactory,
    });
    if (!availability.available) {
      // Silently skip when the bot's own no-tool sandbox model is unavailable.
      return;
    }

    if (getBotMemoryCompileJobState(appId).status === 'running') {
      return;
    }

    const lastTriggeredAt = state.lastScheduledTriggerAt ?? state.lastCompiledAt;
    if (!isBotMemoryScheduleDue(state.autoCompile, lastTriggeredAt, nowMs)) {
      return;
    }

    const tickGen = stopGeneration;
    const isStopping = (): boolean => stopping || stopGeneration !== tickGen;

    // R2-P1-04: `current()` checks bot identity ONLY — NOT `stopping` — so an in-flight
    // Phase 3 Git commit can still finish state settlement cleanly when `scheduler.stop()` runs.
    const current = (): boolean => {
      if (opts.getAppId() !== appId) return false;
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
      analyzerFactory: opts.analyzerFactory,
      now: nowFn,
    };

    inFlight = true;
    const runTask = (async (): Promise<void> => {
      try {
        const overview = await getBotMemoryOverview(appId, callOpts);
        if (isStopping()) return;
        if (!overview.enabled || !overview.compiler.available) {
          consecutiveFailures = 0;
          nextAllowedAfterFailureMs = 0;
          return;
        }
        if (overview.stats.inboxCount === 0 && overview.stats.pendingTraceCount === 0) {
          consecutiveFailures = 0;
          nextAllowedAfterFailureMs = 0;
          return;
        }
        if (isStopping() || !current()) return;
        await triggerBotMemoryCompile(appId, callOpts, {
          wait: true,
          trigger: 'scheduled',
          isStopping,
        });
        consecutiveFailures = 0;
        nextAllowedAfterFailureMs = 0;
      } catch (err) {
        if (err instanceof BotMemoryError && err.code === 'compile_aborted') {
          return;
        }
        consecutiveFailures += 1;
        const backoffMinutes = Math.min(60, 2 ** (consecutiveFailures - 1));
        nextAllowedAfterFailureMs = nowFn().getTime() + backoffMinutes * 60_000;
        logger.warn(`[bot-memory] scheduled compile failed (${err instanceof BotMemoryError ? err.code : 'compiler_failed'})`);
        opts.onCompileError?.(err);
      } finally {
        inFlight = false;
      }
    })();

    inFlightTriggers.add(runTask);
    try {
      await runTask;
    } finally {
      inFlightTriggers.delete(runTask);
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  timer.unref?.();

  return {
    stop: async () => {
      stopping = true;
      stopGeneration += 1;
      clearInterval(timer);
      const currentAppId = opts.getAppId() || lastKnownAppId;
      if (currentAppId) {
        abortBotMemoryCompile(currentAppId);
      }
      // R3-P1-04: Wait for ALL in-flight trigger pre-checks and compile jobs, then ensure
      // any active Phase 3 commit barrier has settled before returning.
      while (inFlightTriggers.size > 0) {
        await Promise.allSettled([...inFlightTriggers]);
      }
      if (currentAppId) {
        abortBotMemoryCompile(currentAppId);
        await waitForBotMemoryAbortOrCommitSettlement(currentAppId);
      }
    },
    tick,
  };
}

// Centralized around-hook (R2-P1-03 & R3-P1-03): for ANY entry point that writes `compiledWiki`
// (including legacy `PUT /api/bot-compiled-wiki`), enforce strict global lock order:
//   [1] allocLock -> [2] wikiLock(liveOldRoot, re-verified inside lock) -> waitForSettlement -> [3] stateLock(appId) -> [4] rmwBotEntry
registerBotCompiledWikiTransitionWrapper(async <T>(
  ctx: Parameters<Parameters<typeof registerBotCompiledWikiTransitionWrapper>[0]>[0],
  proceed: () => Promise<T>,
): Promise<T> => {
  let botCfg: BotConfig | undefined;
  try {
    botCfg = getBot(ctx.larkAppId).config;
  } catch {
    botCfg = undefined;
  }
  const remembered = botCfg ? lastResolvedDirsByBot.get(botCfg) : undefined;
  const effectiveStateDir =
    ctx.stateDir
    ?? getActiveBotMemoryCompileStateDir(ctx.larkAppId)
    ?? remembered?.stateDir
    ?? resolveBotMemoryStateDir(ctx.dataDir, ctx.homeDir);

  const runUnderStateLock = async (): Promise<T> => {
    if (ctx.stateLockHeld) {
      return await proceed();
    }
    return withQueuedLock(effectiveStateDir, stateLockStem(ctx.larkAppId), ctx.lockWaitMs, proceed);
  };

  if (ctx.wikiLockHeld) {
    abortBotMemoryCompile(ctx.larkAppId);
    return runUnderStateLock();
  }

  if (!botCfg) {
    abortBotMemoryCompile(ctx.larkAppId);
    await waitForBotMemoryAbortOrCommitSettlement(ctx.larkAppId);
    return runUnderStateLock();
  }

  const resolved = resolveOptions({
    homeDir: ctx.homeDir,
    dataDir: ctx.dataDir,
    stateDir: effectiveStateDir,
    lockWaitMs: ctx.lockWaitMs,
  });

  const runCoordinated = (): Promise<T> =>
    withCoordinatedCurrentWikiLock(
      ctx.larkAppId,
      botCfg!,
      resolved,
      {
        abortBeforeLock: true,
        includeStateLock: !ctx.stateLockHeld,
        rejectUnresolvedPending: true,
      },
      proceed,
    );

  if (!ctx.stateLockHeld) {
    return withQueuedLock(effectiveStateDir, 'bot-memory-alloc', ctx.lockWaitMs, runCoordinated);
  }
  return runCoordinated();
});

// Centralized around-coordinator (R3-P1-02): legacy `setOncallTraceSettings()` (e.g.
// `PUT /api/oncall-self-improvement/traces`) MUST coordinate with in-flight Bot Memory
// compilation by aborting active jobs and holding live `wikiLock(currentRoot)` across
// the `rmwBotEntry` transaction so privacy tightening cannot race ahead of Phase 3 commits.
registerOncallTraceSettingsCoordinator(async <T>(
  appId: string,
  proceed: () => Promise<T>,
): Promise<T> => {
  let botCfg: BotConfig | undefined;
  try {
    botCfg = getBot(appId).config;
  } catch {
    botCfg = undefined;
  }
  if (!botCfg) {
    abortBotMemoryCompile(appId);
    await waitForBotMemoryAbortOrCommitSettlement(appId);
    return proceed();
  }
  const remembered = lastResolvedDirsByBot.get(botCfg);
  const activeStateDir = getActiveBotMemoryCompileStateDir(appId);
  const resolved = resolveOptions({
    homeDir: remembered?.homeDir,
    dataDir: remembered?.dataDir,
    stateDir: activeStateDir ?? remembered?.stateDir,
    lockWaitMs: remembered?.lockWaitMs,
  });
  return withCoordinatedCurrentWikiLock(
    appId,
    botCfg,
    resolved,
    { abortBeforeLock: true, includeStateLock: false },
    proceed,
  );
});

// R4-P1-02: Abort any in-flight Bot Memory compile immediately when a session registers protection.
registerProtectedResultBeginObserver((ctx) => {
  if (ctx.appId) {
    abortBotMemoryCompile(ctx.appId, 'configuration_changed');
  }
});

/**
 * Internal runtime bridge for `src/services/bot-memory-compiler.ts`.
 * Keeps lock/wiki/git/state primitives in one place while letting the compiler
 * module own model invocation, validation, batching, and single-flight job control.
 */
export const __botMemoryCompilerBridge = {
  activeOwnerNoteKeys,
  resolveOptions,
  formatUtcDate,
  getRegisteredBotOrThrow,
  assertBotCurrent,
  readGlobalCompiledWikiStatus,
  inspectEffectiveWiki,
  requireValidWikiForOperation,
  withPinnedWikiLock,
  readBotMemoryState,
  updateBotMemoryStateLocked,
  readBotMemoryProposalStore,
  writeBotMemoryProposalStore,
  getEffectiveProposalOnCreatedHook,
  reconcilePendingSettlement,
  cleanupTrustedJournalDir,
  isUnverifiablePendingSettlement,
  buildTrustedSessionIndex,
  resolveTraceState,
  captureTracePolicySnapshot,
  isTraceEligibleUnderPolicy,
  hasTracePolicyTightened,
  collectMarkdownFilesUnder,
  collectReadablePendingInboxFiles,
  readBoundedRegularFile,
  inboxItemKey,
  extractFirstHeading,
  deriveSummary,
  extractValidSources,
  sanitizeCompiledText,
  sanitizeSourceRef,
  collectFormalPageTraceSources,
  discoverPendingTraceCandidates,
  loadPendingTraceMaterial,
  verifyTraceSessionSnapshot,
  persistTraceScanStateIfChanged,
  persistMemoryTraceMigrations,
  persistEmptyTraceProgress,
  pruneExpiredMemoryProgress,
  applyMemoryProgressUpdates,
  resolveAndVerifyRelativePath,
  WikiBackupTracker,
  renderFormalPageMarkdown,
  writeWikiFileSafe,
  allocateArchivePath,
  rewriteArchivedInboxRelativeLinks,
  rebuildIndexMarkdown,
  appendLogEntry,
  lintReportIssues,
  inspectGitRepoState,
  probeGitHead,
  readGitIndexEntries,
  checkGitStagedConflicts,
  gitCommitExactPaths,
  ProtectedResultStore,
  resolveOncallTraceLockTarget,
  withOncallTraceLocks,
  compareCursorPos,
  MAX_STATE_HISTORY,
  MAX_SKIPPED_TRACE_HISTORY,
};
