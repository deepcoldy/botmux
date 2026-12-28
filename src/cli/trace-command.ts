import { createHash, randomBytes, timingSafeEqual, type Hash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { config } from '../config.js';
import { resolveBotsConfigFile } from '../core/config-dir.js';
import { snapshotNofollowFlags } from '../core/skills/snapshot.js';
import { ProtectedResultStore } from '../services/protected-result-store.js';
import { classifyStorePresence, sessionStoreSqliteDir } from '../services/session-store.js';
import { openDatabaseSyncOrThrow } from '../services/sqlite-compat.js';
import { atomicWriteFileAtSync, atomicWriteFileSync } from '../utils/atomic-write.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';
import { withFileLockSync } from '../utils/file-lock.js';
import {
  hasExplicitOncallMetaMarker,
  resolveStoredTraceMode,
  type TraceDisplayMode,
} from '../utils/trace-group-regex.js';
import {
  FEISHU_ID_EXACT_RE,
  FEISHU_ID_TEST_RE,
  FORBIDDEN_JSON_KEYS,
  MAX_BUNDLE_JSON_DEPTH,
  TraceRedactionLeakError,
  createExportRedactionBase,
  stripForbiddenKeys,
  type ExportRedactionBase,
  type TraceRedactor,
} from './trace-redaction.js';

export { TraceRedactionLeakError } from './trace-redaction.js';

export const TRACE_SESSION_BLOCKED_ERROR = '沙箱/会话内禁止导出写入文件或导入 Trace Hub 目录';
export const TRACE_BUNDLE_FORMAT = 'botmux-trace-bundle' as const;
export const TRACE_BUNDLE_SCHEMA_VERSION = 1 as const;
export const MAX_EXPORTED_EVENTS_PER_TRACE = 2000;
export const MAX_EXPORTED_EVENTS_BYTES_PER_TRACE = 2 * 1024 * 1024;
export const TRACE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 128 * 1024 * 1024;
export const MAX_EVENTS_SCAN_BYTES = 32 * 1024 * 1024;
export const MAX_PROTECTION_SCAN_BYTES = 128 * 1024 * 1024;
const MAX_HUB_RECORDS = 20_000;
const MAX_PATH_CHARS = 4096;
const MAX_TAG_CHARS = 128;
const MAX_META_BYTES = 1024 * 1024;
const MAX_REPORT_BYTES = 512 * 1024;
const MAX_BOTS_CONFIG_BYTES = 8 * 1024 * 1024;
const MAX_EVENT_LINE_BYTES = 256 * 1024;
const MAX_PROTECTION_EVENT_LINE_BYTES = 2 * 1024 * 1024;
const MAX_TRACES_SCAN = MAX_HUB_RECORDS;
const MAX_JSON_DEPTH = MAX_BUNDLE_JSON_DEPTH;
const MAX_SKILLS_PER_TRACE = 128;
const TOP_SKILLS_LIMIT = 20;
const EVENT_READ_CHUNK_BYTES = 64 * 1024;
const TAR_BLOCK_BYTES = 512;
const TYPE_KEY_NEEDLE = Buffer.from('"type"', 'utf8');
const TURN_REDACTED_VALUE_NEEDLE = Buffer.from('"turn_redacted"', 'utf8');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f-\x9f]/g;
const DAY_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOOL_FILES_INDEX_RE = /^tools\/[\w-]{1,80}-index-[a-f0-9]{32}\.json$/;
const SAFE_APP_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const FAILED_TURN_STATUSES = new Set(['failed', 'error', 'timeout', 'crashed', 'aborted']);
const SKIPPED_SCAN_DIRS = new Set(['.git', 'improvements', 'records', 'inputs', 'tools', 'skills', 'versions', 'changes', 'bytedcli', 'followups']);

const TRACE_USAGE = [
  'usage: botmux trace export --dir <traceDir> --out <bundle.json|bundle.tar.gz>',
  '         [--since <ISO>] [--mode oncall|general|unknown|all] [--contributor <tag>]',
  '         [--data-dir <dataDir>] [--redact] [--no-redact] [--keep-names] [--json]',
  '       botmux trace import --in <bundle.json|bundle.tar.gz> --dir <hubDir> [--verify] [--json]',
  '         (traces sha256 is always checked; --verify requires and checks envelopeSha256)',
  '       botmux trace stats --dir <traceDirOrHubDir> [--data-dir <dataDir>] [--json]',
  '       botmux trace --help',
].join('\n');

export type TraceModeFilter = 'oncall' | 'general' | 'unknown' | 'all';
export type TraceRecordMode = TraceDisplayMode;
export type TraceRecordScope = 'chat' | 'thread' | 'p2p';

export interface TraceMetrics {
  toolCallCount: number;
  errorCount: number;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface ExportedTraceRecord {
  traceId: string;
  sessionId: string;
  mode: TraceRecordMode;
  scope: TraceRecordScope;
  status: string;
  cliId?: string;
  chatRef: string;
  chatLabel?: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string | null;
  turnCount: number;
  loadedSkills: string[];
  meta: Record<string, unknown>;
  origin?: Record<string, unknown> | null;
  summary?: Record<string, unknown> | null;
  events: Array<Record<string, unknown>>;
  eventsTruncated?: boolean;
  metricsPartial?: boolean;
  invalidEventCount?: number;
  scanLimitReached?: boolean;
  metrics: TraceMetrics;
}

export interface TraceBundleV1 {
  schemaVersion: typeof TRACE_BUNDLE_SCHEMA_VERSION;
  format: typeof TRACE_BUNDLE_FORMAT;
  exportedAt: string;
  contributor: string;
  redacted: boolean;
  traceCount: number;
  sha256: string;
  envelopeSha256?: string;
  traces: ExportedTraceRecord[];
}

export type ProtectionSummaryStatus = 'verified' | 'partial' | 'unverified' | 'not_applicable';

export interface TraceStatsResult {
  ok: true;
  dir: string;
  sourceKind: 'hub' | 'trace_dir';
  totalTraces: number;
  byMode: { oncall: number; general: number; unknown: number };
  byStatus: Record<string, number>;
  byContributor: Record<string, number>;
  topSkills: Array<{ skill: string; count: number }>;
  avgTurns: number;
  avgTools: number;
  avgErrors: number;
  truncatedTraceCount: number;
  partialTraceCount: number;
  protectedTraceCount: number;
  unverifiedProtectionCount: number;
  protectionStatus?: ProtectionSummaryStatus;
}

export type TraceCommand =
  | { action: 'help' }
  | {
      action: 'export';
      dir: string;
      out: string;
      dataDir?: string;
      since?: string;
      sinceMs?: number;
      mode: TraceModeFilter;
      contributor: string;
      redact: boolean;
      keepNames: boolean;
      json: boolean;
    }
  | {
      action: 'import';
      input: string;
      dir: string;
      verify: boolean;
      json: boolean;
    }
  | {
      action: 'stats';
      dir: string;
      dataDir?: string;
      json: boolean;
    };

export interface TraceCommandExecutionResult {
  exitCode: number;
  output: string;
  data: unknown;
  stream?: 'stdout' | 'stderr';
}

export interface TraceCommandLimits {
  maxBundleBytes?: number;
  maxIndexBytes?: number;
  maxEventsScanBytes?: number;
  maxProtectionScanBytes?: number;
  maxHubRecords?: number;
  maxTraceScan?: number;
}

export interface TraceCommandRunOptions {
  isBlockedInSession?: boolean;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  now?: () => Date;
  salt?: Buffer;
  dataDir?: string;
  botsConfigPath?: string;
  limits?: TraceCommandLimits;
}

interface HubIndexEntry {
  traceId: string;
  sessionId: string;
  mode: TraceRecordMode;
  scope: TraceRecordScope;
  status: string;
  contributor: string;
  cliId?: string;
  chatRef: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string | null;
  turnCount: number;
  loadedSkills: string[];
  metrics: TraceMetrics;
  eventsTruncated?: boolean;
  metricsPartial?: boolean;
  invalidEventCount?: number;
  scanLimitReached?: boolean;
  redacted?: boolean;
  importedAt?: string;
}

interface StatsSample {
  mode: TraceRecordMode;
  status: string;
  contributor: string;
  turnCount: number;
  toolCallCount: number;
  errorCount: number;
  loadedSkills: string[];
  truncated?: boolean;
  partial?: boolean;
  protected?: boolean;
  unverifiedProtection?: boolean;
}

const VALUE_FLAGS = new Set(['--dir', '--out', '--in', '--since', '--mode', '--contributor', '--data-dir']);

function splitFlagToken(
  args: readonly string[],
  index: number,
): { flag: string; inlineValue?: string; hasInlineValue: boolean } {
  const raw = args[index]!;
  const eq = raw.indexOf('=');
  if (eq === -1) return { flag: raw, hasInlineValue: false };
  return { flag: raw.slice(0, eq), inlineValue: raw.slice(eq + 1), hasInlineValue: true };
}

function readFlagValue(
  args: readonly string[],
  index: number,
  flag: string,
  hasInlineValue: boolean,
  inlineValue: string | undefined,
): { value: string; nextIndex: number } {
  if (hasInlineValue) {
    if (!inlineValue) throw new Error(`${flag} requires a value`);
    return { value: inlineValue, nextIndex: index };
  }
  const next = args[index + 1];
  if (next === undefined || next.length === 0 || next.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return { value: next, nextIndex: index + 1 };
}

function validateSingleLine(raw: string, flag: string, maxLen: number): string {
  const value = raw.trim();
  if (!value || value.length > maxLen || CONTROL_CHAR_RE.test(value)) {
    throw new Error(`${flag} must be bounded single-line text without control characters (1..${maxLen})`);
  }
  return value;
}

function isMutatingTraceAction(action: string | undefined): boolean {
  return action === 'export' || action === 'import';
}

export function parseTraceCommandArgs(args: readonly string[]): TraceCommand {
  if (args.length === 0) return { action: 'help' };
  const action = args[0];
  if (action === '--help' || action === '-h' || action === 'help') return { action: 'help' };
  if (action !== 'export' && action !== 'import' && action !== 'stats') {
    throw new Error(`unknown trace subcommand: ${action}\n${TRACE_USAGE}`);
  }

  let dir: string | undefined;
  let out: string | undefined;
  let input: string | undefined;
  let dataDir: string | undefined;
  let since: string | undefined;
  let sinceMs: number | undefined;
  let mode: TraceModeFilter = 'all';
  let contributor = 'anonymous';
  let redact = true;
  let keepNames = false;
  let verify = false;
  let json = false;

  for (let i = 1; i < args.length; i += 1) {
    const raw = args[i]!;
    if (raw === '--help' || raw === '-h') return { action: 'help' };
    if (raw === '--json') { json = true; continue; }
    if (raw === '--redact') {
      if (action !== 'export') throw new Error('--redact is only valid for export');
      redact = true;
      continue;
    }
    if (raw === '--no-redact') {
      if (action !== 'export') throw new Error('--no-redact is only valid for export');
      redact = false;
      continue;
    }
    if (raw === '--keep-names') {
      if (action !== 'export') throw new Error('--keep-names is only valid for export');
      keepNames = true;
      continue;
    }
    if (raw === '--verify') {
      if (action !== 'import') throw new Error('--verify is only valid for import');
      verify = true;
      continue;
    }
    if (!raw.startsWith('-')) {
      throw new Error(`unexpected positional argument: ${raw}`);
    }
    const { flag, inlineValue, hasInlineValue } = splitFlagToken(args, i);
    if (!VALUE_FLAGS.has(flag)) throw new Error(`unknown trace argument: ${raw}`);
    const { value, nextIndex } = readFlagValue(args, i, flag, hasInlineValue, inlineValue);
    i = nextIndex;
    switch (flag) {
      case '--dir':
        dir = validateSingleLine(value, '--dir', MAX_PATH_CHARS);
        break;
      case '--out':
        if (action !== 'export') throw new Error('--out is only valid for export');
        out = validateSingleLine(value, '--out', MAX_PATH_CHARS);
        break;
      case '--in':
        if (action !== 'import') throw new Error('--in is only valid for import');
        input = validateSingleLine(value, '--in', MAX_PATH_CHARS);
        break;
      case '--since': {
        if (action !== 'export') throw new Error('--since is only valid for export');
        const cleaned = validateSingleLine(value, '--since', MAX_TAG_CHARS);
        const parsed = Date.parse(cleaned);
        if (!Number.isFinite(parsed)) throw new Error(`--since must be a valid ISO timestamp: ${cleaned}`);
        since = cleaned;
        sinceMs = parsed;
        break;
      }
      case '--mode':
        if (action !== 'export') throw new Error('--mode is only valid for export');
        if (value !== 'oncall' && value !== 'general' && value !== 'unknown' && value !== 'all') {
          throw new Error('--mode must be one of: oncall, general, unknown, all');
        }
        mode = value;
        break;
      case '--contributor':
        if (action !== 'export') throw new Error('--contributor is only valid for export');
        contributor = validateSingleLine(value, '--contributor', MAX_TAG_CHARS);
        break;
      case '--data-dir':
        if (action !== 'export' && action !== 'stats') throw new Error('--data-dir is only valid for export and stats');
        dataDir = validateSingleLine(value, '--data-dir', MAX_PATH_CHARS);
        break;
    }
  }

  if (action === 'export') {
    if (!dir) throw new Error('export requires --dir <traceDir>');
    if (!out) throw new Error('export requires --out <bundle.json|bundle.tar.gz>');
    return {
      action: 'export',
      dir,
      out,
      ...(dataDir ? { dataDir } : {}),
      ...(since ? { since, sinceMs } : {}),
      mode,
      contributor,
      redact,
      keepNames,
      json,
    };
  }
  if (action === 'import') {
    if (!input) throw new Error('import requires --in <bundle.json|bundle.tar.gz>');
    if (!dir) throw new Error('import requires --dir <hubDir>');
    return { action: 'import', input, dir, verify, json };
  }
  if (!dir) throw new Error('stats requires --dir <traceDirOrHubDir>');
  return { action: 'stats', dir, ...(dataDir ? { dataDir } : {}), json };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function updateCanonicalJsonHash(hash: Hash, value: unknown): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    hash.update(JSON.stringify(value));
    return;
  }
  if (typeof value === 'number') {
    hash.update(Number.isFinite(value) ? JSON.stringify(value) : 'null');
    return;
  }
  if (Array.isArray(value)) {
    hash.update('[');
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) hash.update(',');
      const item = value[i];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        hash.update('null');
      } else {
        updateCanonicalJsonHash(hash, item);
      }
    }
    hash.update(']');
    return;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareAscii);
    hash.update('{');
    let first = true;
    for (const key of keys) {
      const item = record[key];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
      if (!first) hash.update(',');
      first = false;
      hash.update(`${JSON.stringify(key)}:`);
      updateCanonicalJsonHash(hash, item);
    }
    hash.update('}');
    return;
  }
  hash.update('null');
}

export function computeTracesSha256(traces: readonly ExportedTraceRecord[]): string {
  const hash = createHash('sha256');
  updateCanonicalJsonHash(hash, traces);
  return hash.digest('hex');
}

export function computeBundleEnvelopeSha256(bundle: Record<string, unknown>): string {
  const envelope: Record<string, unknown> = {};
  for (const key of Object.keys(bundle)) {
    if (key === 'sha256' || key === 'envelopeSha256') continue;
    const value = bundle[key];
    if (value !== undefined) envelope[key] = value;
  }
  const hash = createHash('sha256');
  updateCanonicalJsonHash(hash, envelope);
  return hash.digest('hex');
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function assertNoParentSegments(rawPath: string, label: string): void {
  if (!rawPath || CONTROL_CHAR_RE.test(rawPath)) {
    throw new Error(`invalid ${label}: path must not be empty or contain control characters`);
  }
  if (rawPath.split(/[\\/]/).includes('..')) {
    throw new Error(`invalid ${label}: '..' path segments are not allowed`);
  }
  if (rawPath.split(/[\\/]/).includes('.git')) {
    throw new Error(`invalid ${label}: '.git' paths are not allowed`);
  }
}

function expandAndResolve(rawPath: string, label: string): string {
  assertNoParentSegments(rawPath, label);
  const trimmed = rawPath.trim();
  const expanded = trimmed === '~' ? homedir()
    : trimmed.startsWith('~/') ? resolve(homedir(), trimmed.slice(2))
    : resolve(trimmed);
  if (expanded === sep || expanded.split(sep).includes('.git')) {
    throw new Error(`invalid ${label}: unsafe path`);
  }
  return expanded;
}

function tryLstat(targetPath: string): Stats | undefined {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

function isPlatformSystemRootAlias(targetPath: string): boolean {
  if (process.platform !== 'darwin') return false;
  if (targetPath !== '/tmp' && targetPath !== '/var' && targetPath !== '/etc') return false;
  try {
    return realpathSync(targetPath) === `/private${targetPath}`;
  } catch {
    return false;
  }
}

function isInsideRoot(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function assertNoSymlinkAncestors(
  absPath: string,
  label: string,
): { deepestExisting: string; remaining: string[] } {
  const { root } = parse(absPath);
  const parts = absPath.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const next = join(current, part);
    const stat = tryLstat(next);
    if (!stat) {
      return { deepestExisting: current, remaining: parts.slice(i) };
    }
    const isLeaf = i === parts.length - 1;
    if (stat.isSymbolicLink()) {
      if (isPlatformSystemRootAlias(next)) {
        current = next;
        continue;
      }
      throw new Error(`invalid ${label}: refusing symlink ${isLeaf ? 'directory' : 'parent directory'}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`invalid ${label}: ${isLeaf ? 'path' : 'parent path'} is not a directory`);
    }
    current = next;
  }
  return { deepestExisting: absPath, remaining: [] };
}

function ensureSafeDirectory(rawDir: string, label: string, createIfMissing: boolean): string {
  const abs = expandAndResolve(rawDir, label);
  const { deepestExisting, remaining } = assertNoSymlinkAncestors(abs, label);
  if (remaining.length === 0) {
    const canonical = realpathSync(abs);
    if (canonical === sep || canonical.split(sep).includes('.git')) {
      throw new Error(`invalid ${label}: unsafe directory`);
    }
    return canonical;
  }
  if (!createIfMissing) {
    throw new Error(`invalid ${label}: directory does not exist`);
  }
  let current = realpathSync(deepestExisting);
  if (current.split(sep).includes('.git')) {
    throw new Error(`invalid ${label}: unsafe directory`);
  }
  for (const part of remaining) {
    if (part === '.' || part === '..' || part === '.git') {
      throw new Error(`invalid ${label}: unsafe directory`);
    }
    const next = join(current, part);
    try {
      mkdirSync(next, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    }
    const stat = lstatSync(next);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`invalid ${label}: created path is not a safe directory`);
    }
    const canonicalNext = realpathSync(next);
    if (canonicalNext !== next || canonicalNext === sep || canonicalNext.split(sep).includes('.git')) {
      throw new Error(`invalid ${label}: unsafe directory`);
    }
    current = canonicalNext;
  }
  return current;
}

interface AnchoredDirectory {
  dir: string;
  path: string;
  fd?: number;
}

function withAnchoredDirectory<T>(
  canonicalDir: string,
  expectedRoot: string | undefined,
  operation: (anchored: AnchoredDirectory) => T,
): T {
  if (!isAbsolute(canonicalDir) || canonicalDir === sep || canonicalDir.split(sep).includes('.git')) {
    throw new Error('unsafe directory');
  }
  if (expectedRoot && canonicalDir !== expectedRoot && !isInsideRoot(canonicalDir, expectedRoot)) {
    throw new Error('directory escapes root');
  }
  if (process.platform === 'linux') {
    let fd = openSync('/', constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      for (const part of canonicalDir.split('/').filter(Boolean)) {
        const next = openSync(`/proc/self/fd/${fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        closeSync(fd);
        fd = next;
      }
      const procDir = `/proc/self/fd/${fd}`;
      const actual = realpathSync(procDir);
      if (actual !== canonicalDir || (expectedRoot && actual !== expectedRoot && !isInsideRoot(actual, expectedRoot))) {
        throw new Error('directory changed during validation');
      }
      return operation({ dir: procDir, path: canonicalDir, fd });
    } finally {
      closeSync(fd);
    }
  }
  const fd = openSync(canonicalDir, constants.O_RDONLY | constants.O_DIRECTORY | snapshotNofollowFlags(process.platform));
  try {
    const stat = fstatSync(fd);
    const entry = lstatSync(canonicalDir);
    const actual = realpathSync(canonicalDir);
    if (!stat.isDirectory() || entry.isSymbolicLink() || stat.dev !== entry.dev || stat.ino !== entry.ino
      || actual !== canonicalDir || (expectedRoot && actual !== expectedRoot && !isInsideRoot(actual, expectedRoot))) {
      throw new Error('directory changed during validation');
    }
    return operation({ dir: canonicalDir, path: canonicalDir });
  } finally {
    closeSync(fd);
  }
}

function writeAnchoredFile(anchored: AnchoredDirectory, leaf: string, data: string | Buffer): void {
  if (!leaf || leaf !== basename(leaf) || leaf === '.' || leaf === '..' || CONTROL_CHAR_RE.test(leaf)) {
    throw new Error('unsafe target filename');
  }
  const opts = { mode: 0o600, durable: true, followTargetSymlink: false } as const;
  if (process.platform === 'linux' && anchored.fd !== undefined) {
    atomicWriteFileAtSync(anchored.fd, leaf, data, opts);
    return;
  }
  const target = join(anchored.path, leaf);
  const existing = tryLstat(target);
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
    throw new Error('unsafe target file');
  }
  if (realpathSync(anchored.path) !== anchored.path) {
    throw new Error('directory changed during write');
  }
  atomicWriteFileSync(target, data, opts);
}

function prepareSafeOutputFile(rawOut: string): string {
  const abs = expandAndResolve(rawOut, '--out');
  const leaf = basename(abs);
  if (!leaf || leaf === '.' || leaf === '..' || leaf === '.git') {
    throw new Error('invalid --out: unsafe filename');
  }
  const canonicalParent = ensureSafeDirectory(dirname(abs), '--out parent', true);
  const resolvedOut = join(canonicalParent, leaf);
  const check = tryLstat(resolvedOut);
  if (check) {
    if (check.isSymbolicLink()) throw new Error('invalid --out: refusing symlink target');
    if (!check.isFile()) throw new Error('invalid --out: target exists and is not a regular file');
    if (check.nlink !== 1) throw new Error('invalid --out: refusing hard-linked target');
  }
  return resolvedOut;
}

function openSafeRegularFile(
  filePath: string,
  expectedRoot?: string,
  allowRootEqual = false,
): { fd: number; stat: Stats } | undefined {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK | snapshotNofollowFlags(process.platform));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') throw new Error('refusing to follow symlink');
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    const entry = lstatSync(filePath);
    if (!stat.isFile() || entry.isSymbolicLink() || stat.nlink !== 1 || stat.dev !== entry.dev || stat.ino !== entry.ino) {
      throw new Error('unsafe trace file');
    }
    if (expectedRoot) {
      const actual = process.platform === 'linux' ? `/proc/self/fd/${fd}` : filePath;
      const canonical = realpathSync(actual);
      if (!(isInsideRoot(canonical, expectedRoot) || (allowRootEqual && canonical === expectedRoot))) {
        throw new Error('trace file escapes root');
      }
    }
    return { fd, stat };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function readSafeRegularFile(filePath: string, maxBytes: number, expectedRoot?: string): Buffer | undefined {
  const opened = openSafeRegularFile(filePath, expectedRoot);
  if (!opened) return undefined;
  try {
    const bytes = readBoundedFileSync(opened.fd, maxBytes);
    if (!bytes) throw new Error(`file exceeds size limit (${maxBytes} bytes)`);
    return bytes;
  } finally {
    closeSync(opened.fd);
  }
}

function readSafeInputFile(rawIn: string, maxBundleBytes: number): { path: string; bytes: Buffer } {
  const abs = expandAndResolve(rawIn, '--in');
  const leaf = basename(abs);
  if (!leaf || leaf === '.' || leaf === '..' || leaf === '.git') {
    throw new Error('invalid --in: unsafe filename');
  }
  const canonicalParent = ensureSafeDirectory(dirname(abs), '--in parent', false);
  const resolvedPath = join(canonicalParent, leaf);
  const existing = tryLstat(resolvedPath);
  if (!existing) throw new Error('invalid --in: file does not exist');
  if (existing.isSymbolicLink()) throw new Error('invalid --in: refusing symlink file');
  if (!existing.isFile()) throw new Error('invalid --in: path is not a regular file');
  const bytes = readSafeRegularFile(resolvedPath, maxBundleBytes, canonicalParent);
  if (!bytes) throw new Error('invalid --in: file does not exist');
  return { path: realpathSync(resolvedPath), bytes };
}

function parseJsonStrict(text: string): unknown {
  const parsed = JSON.parse(text, (key, value: unknown) => {
    if (FORBIDDEN_JSON_KEYS.has(key)) throw new Error(`forbidden JSON key: ${key}`);
    return value;
  });
  assertSafeJsonValue(parsed, 0);
  return parsed;
}

function assertSafeJsonValue(value: unknown, depth: number): void {
  if (depth > MAX_JSON_DEPTH) throw new Error('JSON nesting depth limit exceeded');
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertSafeJsonValue(item, depth + 1);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) throw new Error(`forbidden JSON key: ${key}`);
    assertSafeJsonValue((value as Record<string, unknown>)[key], depth + 1);
  }
}

type TraceProtectionState = 'protected' | 'unverifiable' | 'unverified' | 'verified';

interface HostProtectionContext {
  classify(meta: Record<string, unknown>, hasProtectedEvent: boolean): { state: TraceProtectionState; reason?: string };
  isBoundOncallChat(appId: string, chatId: string): boolean;
}

type SessionStoreCacheEntry = Map<string, boolean> | 'absent' | 'unverifiable';

function createHostProtectionContext(
  explicitDataDir?: string,
  explicitBotsConfigPath?: string,
): HostProtectionContext {
  let dataDir: string | undefined;
  let dataDirError = false;
  if (explicitDataDir !== undefined) {
    dataDir = ensureSafeDirectory(explicitDataDir, '--data-dir', false);
  } else {
    const candidate = config.session.dataDir;
    try {
      if (candidate && tryLstat(candidate)) {
        dataDir = ensureSafeDirectory(candidate, 'dataDir', false);
      }
    } catch {
      dataDirError = true;
    }
  }

  const configuredBots = new Set<string>();
  const protectedBots = new Set<string>();
  const boundOncallChats = new Set<string>();
  let botsConfigError = false;
  let hasBotsConfig = false;

  const candidateBotsPaths: string[] = [];
  if (explicitBotsConfigPath !== undefined) {
    candidateBotsPaths.push(explicitBotsConfigPath);
  } else if (process.env.BOTS_CONFIG?.trim()) {
    candidateBotsPaths.push(resolveBotsConfigFile());
  } else if (explicitDataDir !== undefined && dataDir) {
    candidateBotsPaths.push(join(dataDir, 'bots.json'), join(dirname(dataDir), 'bots.json'));
  } else {
    candidateBotsPaths.push(resolveBotsConfigFile());
  }

  for (const rawBotsPath of candidateBotsPaths) {
    const trimmed = rawBotsPath.trim();
    if (!trimmed) continue;
    let absBots: string;
    try {
      absBots = expandAndResolve(trimmed, 'bots.json');
    } catch {
      botsConfigError = true;
      break;
    }
    const parentRaw = dirname(absBots);
    const leaf = basename(absBots);
    if (!tryLstat(parentRaw)) continue;
    try {
      const canonicalParent = ensureSafeDirectory(parentRaw, 'bots.json parent', false);
      const resolvedBots = join(canonicalParent, leaf);
      const stat = tryLstat(resolvedBots);
      if (!stat) continue;
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
        botsConfigError = true;
        break;
      }
      const bytes = readSafeRegularFile(resolvedBots, MAX_BOTS_CONFIG_BYTES, canonicalParent);
      if (!bytes) continue;
      const parsed: unknown = JSON.parse(bytes.toString('utf8'));
      if (!Array.isArray(parsed)) {
        botsConfigError = true;
        break;
      }
      for (const entry of parsed) {
        if (!isPlainObject(entry) || typeof entry.larkAppId !== 'string' || !entry.larkAppId.trim()) continue;
        const appId = entry.larkAppId.trim();
        configuredBots.add(appId);
        if (entry.protectedResults === true) protectedBots.add(appId);
        if (Array.isArray(entry.oncallChats)) {
          for (const chat of entry.oncallChats) {
            if (isPlainObject(chat) && typeof chat.chatId === 'string' && chat.chatId.trim()) {
              boundOncallChats.add(`${appId}\0${chat.chatId.trim()}`);
            }
          }
        }
      }
      hasBotsConfig = true;
      break;
    } catch {
      botsConfigError = true;
      break;
    }
  }

  const store = dataDir ? new ProtectedResultStore(dataDir) : undefined;
  let protectionStoreError = false;
  const sessionStoreCache = new Map<string, SessionStoreCacheEntry>();
  const hasProtectionStoreDir = (() => {
    if (!dataDir) return false;
    try {
      return !!tryLstat(join(dataDir, 'protected-results-v1'));
    } catch {
      protectionStoreError = true;
      return false;
    }
  })();

  const loadSessionStore = (appId: string): SessionStoreCacheEntry => {
    if (!dataDir || !SAFE_APP_ID_RE.test(appId)) return 'absent';
    const cached = sessionStoreCache.get(appId);
    if (cached !== undefined) return cached;
    try {
      const presence = classifyStorePresence(appId, dataDir);
      if (presence === 'unmigrated') {
        sessionStoreCache.set(appId, 'unverifiable');
        return 'unverifiable';
      }
      if (presence === 'absent') {
        sessionStoreCache.set(appId, 'absent');
        return 'absent';
      }
      const sqliteDir = ensureSafeDirectory(sessionStoreSqliteDir(appId, dataDir), 'session store directory', false);
      if (!isInsideRoot(sqliteDir, dataDir)) {
        sessionStoreCache.set(appId, 'unverifiable');
        return 'unverifiable';
      }
      const dbPath = join(sqliteDir, 'sessions.db');
      const dbStat = tryLstat(dbPath);
      if (!dbStat || dbStat.isSymbolicLink() || !dbStat.isFile()) {
        sessionStoreCache.set(appId, 'unverifiable');
        return 'unverifiable';
      }
      const db = openDatabaseSyncOrThrow(dbPath, { readOnly: true });
      const map = new Map<string, boolean>();
      try {
        const rows = db.prepare('SELECT session_id, row FROM sessions').all() as Array<{ session_id: string; row: string }>;
        for (const r of rows) {
          if (typeof r.session_id !== 'string' || typeof r.row !== 'string') {
            sessionStoreCache.set(appId, 'unverifiable');
            return 'unverifiable';
          }
          const parsed: unknown = JSON.parse(r.row);
          if (!isPlainObject(parsed)) {
            sessionStoreCache.set(appId, 'unverifiable');
            return 'unverifiable';
          }
          map.set(r.session_id, parsed.protectedResults === true);
        }
      } finally {
        db.close();
      }
      sessionStoreCache.set(appId, map);
      return map;
    } catch {
      sessionStoreCache.set(appId, 'unverifiable');
      return 'unverifiable';
    }
  };

  const classify = (
    meta: Record<string, unknown>,
    hasProtectedEvent: boolean,
  ): { state: TraceProtectionState; reason?: string } => {
    if (meta.protectedGap === true || meta.protectedResults === true || meta.protected === true || hasProtectedEvent) {
      return { state: 'protected', reason: 'trace_marker' };
    }
    if (botsConfigError || dataDirError || protectionStoreError) {
      return { state: 'unverifiable', reason: 'protection_store_unreadable' };
    }
    const appId = typeof meta.larkAppId === 'string' ? meta.larkAppId.trim() : '';
    const sessionId = typeof meta.sessionId === 'string' ? meta.sessionId.trim() : '';
    if (appId && protectedBots.has(appId)) {
      return { state: 'protected', reason: 'bot_protected_results' };
    }
    if (store && appId && sessionId) {
      try {
        if (store.sessionHasProtection(appId, sessionId)) {
          return { state: 'protected', reason: 'protected_result_store' };
        }
      } catch {
        protectionStoreError = true;
        return { state: 'unverifiable', reason: 'protection_store_unreadable' };
      }
      const sessions = loadSessionStore(appId);
      if (sessions === 'unverifiable') {
        return { state: 'unverifiable', reason: 'session_store_unreadable' };
      }
      if (sessions instanceof Map) {
        const flag = sessions.get(sessionId);
        if (flag === true) return { state: 'protected', reason: 'session_protected_results' };
        if (flag === false) {
          if (!hasBotsConfig || !configuredBots.has(appId)) {
            return { state: 'unverified', reason: 'bots_config_missing' };
          }
          return { state: 'verified' };
        }
      }
      if (hasProtectionStoreDir || hasBotsConfig) {
        return { state: 'unverified', reason: 'session_not_found' };
      }
      return { state: 'unverified', reason: 'no_protection_context' };
    }
    return { state: 'unverified', reason: 'no_protection_context' };
  };

  return {
    classify,
    isBoundOncallChat: (appId, chatId) => !!appId && !!chatId && boundOncallChats.has(`${appId}\0${chatId}`),
  };
}

function discoverRawTraceDirs(root: string, maxScan: number): { dirs: string[]; truncated: boolean } {
  const found: string[] = [];
  let truncated = false;
  const checkCandidate = (dirPath: string): void => {
    const stat = tryLstat(dirPath);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return;
    const canonical = realpathSync(dirPath);
    if (!isInsideRoot(canonical, root)) return;
    const metaStat = tryLstat(join(canonical, 'meta.json'));
    if (!metaStat || metaStat.isSymbolicLink() || !metaStat.isFile()) return;
    if (found.length >= maxScan) {
      truncated = true;
      return;
    }
    found.push(canonical);
  };
  const topEntries = readdirSync(root, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  for (const entry of topEntries) {
    if (truncated) break;
    if (SKIPPED_SCAN_DIRS.has(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const first = join(root, entry.name);
    if (DAY_DIR_RE.test(entry.name)) {
      const canonicalDay = realpathSync(first);
      if (!isInsideRoot(canonicalDay, root)) continue;
      const children = readdirSync(canonicalDay, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
      for (const child of children) {
        if (truncated) break;
        if (SKIPPED_SCAN_DIRS.has(child.name) || child.isSymbolicLink() || !child.isDirectory()) continue;
        checkCandidate(join(canonicalDay, child.name));
      }
    } else {
      checkCandidate(first);
    }
  }
  return { dirs: found, truncated };
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function readToolIndexCount(traceDir: string, root: string, indexRel: string): number | undefined {
  if (!TOOL_FILES_INDEX_RE.test(indexRel)) return undefined;
  try {
    const bytes = readSafeRegularFile(join(traceDir, indexRel), MAX_META_BYTES, root);
    if (!bytes) return undefined;
    const parsed = JSON.parse(bytes.toString('utf8'));
    return Array.isArray(parsed?.toolFiles) ? parsed.toolFiles.length : undefined;
  } catch {
    return undefined;
  }
}

function extractTokenUsage(source: unknown): { input?: number; output?: number } {
  if (!isPlainObject(source)) return {};
  const usage = isPlainObject(source.usage) ? source.usage : source;
  const input = nonNegInt(usage.inputTokens) ?? nonNegInt(usage.input_tokens);
  const output = nonNegInt(usage.outputTokens) ?? nonNegInt(usage.output_tokens);
  return { ...(input !== undefined ? { input } : {}), ...(output !== undefined ? { output } : {}) };
}

function isErrorEvent(event: Record<string, unknown>): boolean {
  if (event.type === 'turn') {
    const status = typeof event.status === 'string' ? event.status.toLowerCase() : '';
    const terminal = typeof event.terminalStatus === 'string' ? event.terminalStatus.toLowerCase() : '';
    return FAILED_TURN_STATUSES.has(status) || FAILED_TURN_STATUSES.has(terminal);
  }
  if (event.type === 'error') return true;
  return event.error === true || (typeof event.error === 'string' && event.error.length > 0);
}

function isProtectedRedactionEvent(event: Record<string, unknown>): boolean {
  return event.type === 'turn_redacted'
    && (event.reason === undefined || event.reason === 'protected_results');
}

function isJsonWhitespaceByte(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/**
 * Linear, constant-state fallback for `"type" <JSON ws> : <JSON ws> "turn_redacted"`.
 * Used only after JSON.parse fails. Backslash parity prevents escaped JSON-string
 * examples matching; valid events always use decoded, top-level JSON semantics.
 */
class TurnRedactedMarkerScanner {
  private state: 'search' | 'type' | 'beforeColon' | 'afterColon' | 'value' = 'search';
  private matched = 0;
  private backslashRun = 0;
  private found = false;

  push(buf: Buffer): boolean {
    for (let i = 0; i < buf.length && !this.found; i += 1) this.consume(buf[i]!);
    return this.found;
  }

  private restart(byte: number): void {
    this.state = 'search';
    this.matched = 0;
    this.backslashRun = 0;
    this.consumeSearch(byte);
  }

  private consumeSearch(byte: number): void {
    if (byte === 0x22 && this.backslashRun % 2 === 0) {
      this.state = 'type';
      this.matched = 1;
      this.backslashRun = 0;
      return;
    }
    this.backslashRun = byte === 0x5c ? this.backslashRun + 1 : 0;
  }

  private consume(byte: number): void {
    if (this.state === 'search') {
      this.consumeSearch(byte);
      return;
    }
    if (this.state === 'type' || this.state === 'value') {
      const needle = this.state === 'type' ? TYPE_KEY_NEEDLE : TURN_REDACTED_VALUE_NEEDLE;
      if (byte === needle[this.matched]) {
        this.matched += 1;
        if (this.matched === needle.length) {
          if (this.state === 'value') this.found = true;
          else this.state = 'beforeColon';
        }
      } else {
        this.restart(byte);
      }
      return;
    }
    if (isJsonWhitespaceByte(byte)) return;
    if (this.state === 'beforeColon' && byte === 0x3a) {
      this.state = 'afterColon';
      return;
    }
    if (this.state === 'afterColon' && byte === TURN_REDACTED_VALUE_NEEDLE[0]) {
      this.state = 'value';
      this.matched = 1;
      return;
    }
    this.restart(byte);
  }
}

function readTraceEventsAndMetrics(
  traceDir: string,
  root: string,
  redactor: TraceRedactor | undefined,
  collectEvents: boolean,
  maxEventsScanBytes: number,
  maxProtectionScanBytes: number,
): {
  rawEvents: Array<Record<string, unknown>>;
  eventsTruncated: boolean;
  metricsPartial: boolean;
  invalidEventCount: number;
  scanLimitReached: boolean;
  hasProtectedEvent: boolean;
  toolCallCount: number;
  errorCount: number;
  inputTokens?: number;
  outputTokens?: number;
  firstEventAt?: number;
  lastEventAt?: number;
} {
  if (traceDir !== root && !isInsideRoot(traceDir, root)) {
    throw new Error('trace directory escapes root');
  }
  const eventsPath = join(traceDir, 'events.jsonl');
  const rawEvents: Array<Record<string, unknown>> = [];
  let rawEventsBytes = 0;
  let eventsCapReached = false;
  let eventsTruncated = false;
  let metricsPartial = false;
  let invalidEventCount = 0;
  let scanLimitReached = false;
  let hasProtectedEvent = false;
  let toolCallCount = 0;
  let errorCount = 0;
  let inputTokensSum = 0;
  let outputTokensSum = 0;
  let sawInputTokens = false;
  let sawOutputTokens = false;
  let firstEventAt: number | undefined;
  let lastEventAt: number | undefined;

  const opened = openSafeRegularFile(eventsPath, traceDir);
  if (!opened) {
    return {
      rawEvents,
      eventsTruncated,
      metricsPartial,
      invalidEventCount,
      scanLimitReached,
      hasProtectedEvent,
      toolCallCount,
      errorCount,
    };
  }
  const { fd, stat } = opened;
  const maxRawBufferBytes = MAX_EXPORTED_EVENTS_BYTES_PER_TRACE * 2;

  const processLine = (lineBuf: Buffer, protectionOnly = false) => {
    if (lineBuf.length === 0) return;
    const overExportLimit = lineBuf.length > MAX_EVENT_LINE_BYTES;
    if (overExportLimit && !protectionOnly) {
      eventsTruncated = true;
      metricsPartial = true;
    }
    if (lineBuf.length > MAX_PROTECTION_EVENT_LINE_BYTES) {
      // A line too large for semantic parsing is not provably unprotected.
      hasProtectedEvent = true;
      return;
    }
    let parsed: unknown;
    const text = lineBuf.toString('utf8');
    try {
      parsed = JSON.parse(text);
    } catch {
      // Only malformed lines need a raw fallback. Valid nested payloads and
      // explicit non-protection reasons never take this substring path.
      if (new TurnRedactedMarkerScanner().push(lineBuf) || /\\u/i.test(text)) hasProtectedEvent = true;
      if (!protectionOnly) {
        invalidEventCount += 1;
        metricsPartial = true;
      }
      return;
    }
    if (!isPlainObject(parsed)) {
      if (!protectionOnly) {
        invalidEventCount += 1;
        metricsPartial = true;
      }
      return;
    }
    if (isProtectedRedactionEvent(parsed)) {
      hasProtectedEvent = true;
    }
    if (protectionOnly || overExportLimit) return;
    if (redactor) {
      redactor.collect(parsed);
    }
    if (typeof parsed.at === 'string') {
      const ms = Date.parse(parsed.at);
      if (Number.isFinite(ms)) {
        if (firstEventAt === undefined || ms < firstEventAt) firstEventAt = ms;
        if (lastEventAt === undefined || ms > lastEventAt) lastEventAt = ms;
      }
    }
    if (parsed.type === 'turn') {
      const indexed = typeof parsed.toolFilesIndex === 'string'
        ? readToolIndexCount(traceDir, traceDir, parsed.toolFilesIndex)
        : undefined;
      const inlineCount = Array.isArray(parsed.toolFiles) ? parsed.toolFiles.length : 0;
      const omitted = nonNegInt(parsed.toolFilesOmitted) ?? 0;
      const bytedcli = nonNegInt(parsed.bytedcliFilesCount) ?? 0;
      toolCallCount += (indexed ?? inlineCount) + omitted + bytedcli;
    } else if (parsed.type === 'tool_call') {
      toolCallCount += 1;
    }
    if (isErrorEvent(parsed)) errorCount += 1;
    const tokens = extractTokenUsage(parsed);
    if (tokens.input !== undefined) { inputTokensSum += tokens.input; sawInputTokens = true; }
    if (tokens.output !== undefined) { outputTokensSum += tokens.output; sawOutputTokens = true; }

    if (collectEvents && !eventsCapReached) {
      if (rawEvents.length >= MAX_EXPORTED_EVENTS_PER_TRACE || rawEventsBytes + lineBuf.length > maxRawBufferBytes) {
        eventsCapReached = true;
        eventsTruncated = true;
        return;
      }
      rawEvents.push(parsed);
      rawEventsBytes += lineBuf.length;
    }
  };

  try {
    const chunk = Buffer.allocUnsafe(EVENT_READ_CHUNK_BYTES);
    const pendingParts: Buffer[] = [];
    let pendingBytes = 0;
    let skippingLine = false;
    let totalRead = 0;

    const flushPendingLine = (tailSlice: Buffer, protectionOnly: boolean): void => {
      const totalLen = pendingBytes + tailSlice.length;
      if (totalLen > MAX_PROTECTION_EVENT_LINE_BYTES + 1) {
        pendingParts.length = 0;
        pendingBytes = 0;
        if (!protectionOnly) {
          eventsTruncated = true;
          metricsPartial = true;
        }
        hasProtectedEvent = true;
        return;
      }
      if (tailSlice.length > 0) pendingParts.push(tailSlice);
      const lineBuf = pendingParts.length === 1 ? pendingParts[0]! : Buffer.concat(pendingParts, totalLen);
      pendingParts.length = 0;
      pendingBytes = 0;
      const end = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 13 ? lineBuf.length - 1 : lineBuf.length;
      processLine(lineBuf.subarray(0, end), protectionOnly);
    };

    for (;;) {
      const remainingBudget = maxEventsScanBytes - totalRead;
      if (remainingBudget <= 0) {
        if (totalRead < stat.size) {
          scanLimitReached = true;
          metricsPartial = true;
          eventsTruncated = true;
        }
        break;
      }
      const toRead = Math.min(chunk.length, remainingBudget);
      const count = readSync(fd, chunk, 0, toRead, null);
      if (count <= 0) break;
      totalRead += count;
      const data = chunk.subarray(0, count);
      let start = 0;
      for (;;) {
        const nl = data.indexOf(10, start);
        if (nl === -1) break;
        if (skippingLine) {
          skippingLine = false;
        } else if (pendingParts.length > 0) {
          flushPendingLine(data.subarray(start, nl), false);
        } else {
          const end = nl > start && data[nl - 1] === 13 ? nl - 1 : nl;
          processLine(data.subarray(start, end), false);
        }
        start = nl + 1;
      }
      if (!skippingLine && start < data.length) {
        const remLen = data.length - start;
        pendingBytes += remLen;
        if (pendingBytes > MAX_PROTECTION_EVENT_LINE_BYTES + 1) {
          eventsTruncated = true;
          metricsPartial = true;
          hasProtectedEvent = true;
          skippingLine = true;
          pendingParts.length = 0;
          pendingBytes = 0;
        } else {
          pendingParts.push(Buffer.from(data.subarray(start)));
        }
      }
      if (totalRead >= maxEventsScanBytes && totalRead < stat.size) {
        scanLimitReached = true;
        metricsPartial = true;
        eventsTruncated = true;
        break;
      }
    }
    if (!scanLimitReached && !skippingLine && pendingBytes > 0) {
      flushPendingLine(Buffer.alloc(0), false);
    } else if (scanLimitReached && !hasProtectedEvent) {
      // Continue protection-only parsing by complete JSONL lines after the
      // metrics budget, capped at maxProtectionScanBytes (fail-closed if exceeded).
      for (;;) {
        const remainingProtection = maxProtectionScanBytes - totalRead;
        if (remainingProtection <= 0) {
          const probe = readSync(fd, chunk, 0, 1, null);
          if (probe > 0) {
            hasProtectedEvent = true;
          }
          break;
        }
        const toRead = Math.min(chunk.length, remainingProtection);
        const count = readSync(fd, chunk, 0, toRead, null);
        if (count <= 0) break;
        totalRead += count;
        const data = chunk.subarray(0, count);
        let start = 0;
        for (;;) {
          const nl = data.indexOf(10, start);
          if (nl === -1) break;
          if (pendingParts.length > 0) {
            flushPendingLine(data.subarray(start, nl), true);
          } else {
            const end = nl > start && data[nl - 1] === 13 ? nl - 1 : nl;
            processLine(data.subarray(start, end), true);
          }
          if (hasProtectedEvent) break;
          start = nl + 1;
        }
        if (hasProtectedEvent) break;
        if (start < data.length) {
          const remLen = data.length - start;
          pendingBytes += remLen;
          if (pendingBytes > MAX_PROTECTION_EVENT_LINE_BYTES + 1) {
            pendingParts.length = 0;
            pendingBytes = 0;
            hasProtectedEvent = true;
            break;
          }
          pendingParts.push(Buffer.from(data.subarray(start)));
        }
      }
      if (!hasProtectedEvent && pendingBytes > 0) {
        flushPendingLine(Buffer.alloc(0), true);
      }
    }
  } finally {
    closeSync(fd);
  }

  return {
    rawEvents,
    eventsTruncated,
    metricsPartial,
    invalidEventCount,
    scanLimitReached,
    hasProtectedEvent,
    toolCallCount,
    errorCount,
    ...(sawInputTokens ? { inputTokens: inputTokensSum } : {}),
    ...(sawOutputTokens ? { outputTokens: outputTokensSum } : {}),
    ...(firstEventAt !== undefined ? { firstEventAt } : {}),
    ...(lastEventAt !== undefined ? { lastEventAt } : {}),
  };
}

function readOptionalJsonObject(filePath: string, maxBytes: number, root: string): Record<string, unknown> | null {
  try {
    const bytes = readSafeRegularFile(filePath, maxBytes, root);
    if (!bytes) return null;
    const parsed = JSON.parse(bytes.toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractSkillNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names = new Set<string>();
  for (const item of raw) {
    if (names.size >= MAX_SKILLS_PER_TRACE) break;
    const name = typeof item === 'string' ? item : isPlainObject(item) && typeof item.name === 'string' ? item.name : '';
    const trimmed = name.trim();
    if (trimmed && !CONTROL_CHAR_RE.test(trimmed)) names.add(trimmed.slice(0, 128));
  }
  return [...names];
}

function deriveTraceMode(
  meta: Record<string, unknown>,
  protection: HostProtectionContext,
): TraceRecordMode {
  const appId = typeof meta.larkAppId === 'string' ? meta.larkAppId.trim() : '';
  const chatId = typeof meta.chatId === 'string' ? meta.chatId.trim() : '';
  return resolveStoredTraceMode({
    traceMode: meta.traceMode,
    mode: meta.mode,
    chatType: meta.chatType,
    scope: meta.scope,
    isBoundOncallChat: meta.chatType !== 'p2p' && protection.isBoundOncallChat(appId, chatId),
    hasExplicitOncallMarker: hasExplicitOncallMetaMarker(meta),
  });
}

function deriveTraceScope(meta: Record<string, unknown>): TraceRecordScope {
  if (meta.chatType === 'p2p' || meta.scope === 'p2p') return 'p2p';
  if (meta.scope === 'thread') return 'thread';
  return 'chat';
}

function deriveStableTraceId(rawSessionId: string, relDir: string): string {
  const trimmed = rawSessionId.trim();
  const containsFeishuId = !!trimmed && FEISHU_ID_TEST_RE.test(trimmed);
  if (trimmed && trimmed !== '.' && trimmed !== '..' && TRACE_ID_PATTERN.test(trimmed) && !containsFeishuId) {
    return trimmed;
  }
  return `tr_${sha256Hex(trimmed || relDir).slice(0, 24)}`;
}

type LoadRawTraceResult =
  | { kind: 'missing' }
  | { kind: 'filtered' }
  | { kind: 'skipped_protected'; state: 'protected' | 'unverifiable' }
  | {
      kind: 'ok';
      record: ExportedTraceRecord;
      protectionState: TraceProtectionState;
      estimatedBytes: number;
    };

function loadRawTrace(
  traceDir: string,
  root: string,
  redactionBase: ExportRedactionBase | undefined,
  keepNames: boolean,
  collectFull: boolean,
  protection: HostProtectionContext,
  maxEventsScanBytes: number,
  maxProtectionScanBytes: number,
  filter?: { mode: TraceModeFilter; sinceMs?: number },
): LoadRawTraceResult {
  const metaBytes = readSafeRegularFile(join(traceDir, 'meta.json'), MAX_META_BYTES, traceDir);
  if (!metaBytes) return { kind: 'missing' };
  const rawMeta = JSON.parse(metaBytes.toString('utf8'));
  if (!isPlainObject(rawMeta) || rawMeta.expired === true) return { kind: 'missing' };

  const mode = deriveTraceMode(rawMeta, protection);
  const rawCreatedAt = typeof rawMeta.createdAt === 'string' && rawMeta.createdAt ? rawMeta.createdAt : new Date(0).toISOString();
  const rawUpdatedAt = typeof rawMeta.updatedAt === 'string' && rawMeta.updatedAt ? rawMeta.updatedAt : rawCreatedAt;
  if (filter) {
    if (filter.mode !== 'all' && mode !== filter.mode) {
      return { kind: 'filtered' };
    }
    if (filter.sinceMs !== undefined) {
      const ts = Date.parse(rawUpdatedAt || rawCreatedAt);
      if (!Number.isFinite(ts) || ts < filter.sinceMs) {
        return { kind: 'filtered' };
      }
    }
  }

  const preProtection = protection.classify(rawMeta, false);
  if (collectFull && (preProtection.state === 'protected' || preProtection.state === 'unverifiable')) {
    return { kind: 'skipped_protected', state: preProtection.state };
  }

  const rawSessionId = typeof rawMeta.sessionId === 'string' ? rawMeta.sessionId.trim() : '';
  const relDir = relative(root, traceDir).split(sep).join('/');
  const traceId = deriveStableTraceId(rawSessionId, relDir);
  const rawChatId = typeof rawMeta.chatId === 'string' ? rawMeta.chatId.trim() : '';
  const rawChatName = typeof rawMeta.chatName === 'string' ? rawMeta.chatName.trim() : '';
  const scope = deriveTraceScope(rawMeta);
  const rawStatusCandidate = typeof rawMeta.status === 'string' && rawMeta.status.trim()
    ? rawMeta.status.trim().slice(0, 64)
    : 'active';
  const rawStatus = CONTROL_CHAR_RE.test(rawStatusCandidate) ? 'invalid' : rawStatusCandidate;
  const rawCliId = typeof rawMeta.cliId === 'string' && rawMeta.cliId.trim() ? rawMeta.cliId.trim().slice(0, 64) : undefined;
  const rawClosedAt = typeof rawMeta.closedAt === 'string' ? rawMeta.closedAt : null;
  const turnCount = nonNegInt(rawMeta.turnCount) ?? 0;
  const rawLoadedSkills = extractSkillNames(rawMeta.loadedSkills);

  const redactor = collectFull && redactionBase
    ? redactionBase.forTrace(basename(traceDir), Boolean(rawChatName), rawMeta)
    : undefined;
  if (redactor) redactor.collect(rawMeta);

  const eventScan = readTraceEventsAndMetrics(
    traceDir,
    root,
    redactor,
    collectFull,
    maxEventsScanBytes,
    maxProtectionScanBytes,
  );
  const finalProtection = eventScan.hasProtectedEvent ? protection.classify(rawMeta, true) : preProtection;
  if (collectFull && (finalProtection.state === 'protected' || finalProtection.state === 'unverifiable')) {
    return { kind: 'skipped_protected', state: finalProtection.state };
  }

  const rawSummary = readOptionalJsonObject(join(traceDir, 'summary.json'), MAX_REPORT_BYTES, traceDir);
  const rawOrigin = collectFull ? readOptionalJsonObject(join(traceDir, 'origin.json'), MAX_REPORT_BYTES, traceDir) : null;
  if (redactor) {
    if (rawSummary) redactor.collect(rawSummary);
    if (rawOrigin) redactor.collect(rawOrigin);
  }

  const createdMs = Date.parse(rawCreatedAt);
  const endMs = rawClosedAt ? Date.parse(rawClosedAt) : Date.parse(rawUpdatedAt);
  let durationMs: number | undefined;
  if (Number.isFinite(createdMs) && Number.isFinite(endMs) && endMs >= createdMs) {
    durationMs = endMs - createdMs;
  } else if (eventScan.firstEventAt !== undefined && eventScan.lastEventAt !== undefined && eventScan.lastEventAt >= eventScan.firstEventAt) {
    durationMs = eventScan.lastEventAt - eventScan.firstEventAt;
  }
  const metaTokens = extractTokenUsage(rawMeta);
  const summaryTokens = extractTokenUsage(isPlainObject(rawSummary?.value) ? rawSummary.value : rawSummary);
  const inputTokens = eventScan.inputTokens ?? summaryTokens.input ?? metaTokens.input;
  const outputTokens = eventScan.outputTokens ?? summaryTokens.output ?? metaTokens.output;

  // The import validator requires non-negative safe integers, so exported
  // aggregates (per-event token sums, attacker-controlled count fields, and
  // timestamp spans) must be canonicalized to the same invariant. Saturating at
  // MAX_SAFE_INTEGER is the explicit partial-metrics semantics: callers see the
  // cap via metricsPartial instead of an unrepresentable value.
  const metricSources = [eventScan.toolCallCount, eventScan.errorCount, durationMs, inputTokens, outputTokens];
  const metricOverflow = metricSources.some(value => typeof value === 'number' && !isNonNegSafeInt(value));
  const metricsPartial = eventScan.metricsPartial || metricOverflow;
  const metrics: TraceMetrics = {
    toolCallCount: saturateNonNegSafeInt(eventScan.toolCallCount),
    errorCount: saturateNonNegSafeInt(eventScan.errorCount),
    ...(durationMs !== undefined ? { durationMs: saturateNonNegSafeInt(durationMs) } : {}),
    ...(inputTokens !== undefined ? { inputTokens: saturateNonNegSafeInt(inputTokens) } : {}),
    ...(outputTokens !== undefined ? { outputTokens: saturateNonNegSafeInt(outputTokens) } : {}),
  };

  const scanFlags = {
    ...(eventScan.eventsTruncated ? { eventsTruncated: true } : {}),
    ...(metricsPartial ? { metricsPartial: true } : {}),
    ...(eventScan.invalidEventCount > 0 ? { invalidEventCount: eventScan.invalidEventCount } : {}),
    ...(eventScan.scanLimitReached ? { scanLimitReached: true } : {}),
  };

  if (!collectFull) {
    const restricted = finalProtection.state === 'protected' || finalProtection.state === 'unverifiable';
    const safeStatus = restricted && rawStatus !== 'active' && rawStatus !== 'closed' ? 'restricted' : rawStatus;
    return {
      kind: 'ok',
      protectionState: finalProtection.state,
      estimatedBytes: 0,
      record: {
        traceId,
        sessionId: rawSessionId || traceId,
        mode,
        scope,
        status: safeStatus,
        ...(rawCliId ? { cliId: rawCliId } : {}),
        chatRef: rawChatId || 'unknown',
        createdAt: rawCreatedAt,
        updatedAt: rawUpdatedAt,
        closedAt: rawClosedAt,
        turnCount,
        loadedSkills: restricted ? [] : rawLoadedSkills,
        meta: {},
        events: [],
        ...scanFlags,
        metrics,
      },
    };
  }

  const events: Array<Record<string, unknown>> = [];
  let eventsBytes = 0;
  let eventsTruncated = eventScan.eventsTruncated;
  for (const rawEvent of eventScan.rawEvents) {
    if (events.length >= MAX_EXPORTED_EVENTS_PER_TRACE) {
      eventsTruncated = true;
      break;
    }
    const clean = (redactor ? redactor.sanitizeValue(rawEvent) : stripForbiddenKeys(rawEvent)) as Record<string, unknown>;
    const encodedBytes = Buffer.byteLength(JSON.stringify(clean), 'utf8');
    if (eventsBytes + encodedBytes > MAX_EXPORTED_EVENTS_BYTES_PER_TRACE) {
      eventsTruncated = true;
      break;
    }
    events.push(clean);
    eventsBytes += encodedBytes;
  }

  const sessionId = redactor
    ? (rawSessionId ? (FEISHU_ID_EXACT_RE.test(rawSessionId) ? redactor.pseudonymizeId(rawSessionId) : redactor.scrubText(rawSessionId)) : traceId)
    : (rawSessionId || traceId);
  const chatRef = redactor
    ? (rawChatId ? (FEISHU_ID_EXACT_RE.test(rawChatId) ? redactor.pseudonymizeId(rawChatId) : redactor.scrubText(rawChatId)) : `c_${sha256Hex(traceId).slice(0, 12)}`)
    : (rawChatId || 'unknown');
  const chatLabel = rawChatName
    ? (redactor ? (keepNames ? redactor.scrubText(rawChatName) : undefined) : rawChatName)
    : undefined;
  const status = redactor ? (redactor.scrubText(rawStatus).trim() || 'active') : rawStatus;
  const cliId = rawCliId ? (redactor ? redactor.scrubText(rawCliId).trim() || undefined : rawCliId) : undefined;
  const createdAt = redactor ? redactor.scrubText(rawCreatedAt) : rawCreatedAt;
  const updatedAt = redactor ? redactor.scrubText(rawUpdatedAt) : rawUpdatedAt;
  const closedAt = rawClosedAt !== null ? (redactor ? redactor.scrubText(rawClosedAt) : rawClosedAt) : null;
  const meta = (redactor ? redactor.sanitizeValue(rawMeta) : stripForbiddenKeys(rawMeta)) as Record<string, unknown>;
  const origin = rawOrigin ? (redactor ? redactor.sanitizeValue(rawOrigin) : stripForbiddenKeys(rawOrigin)) as Record<string, unknown> : null;
  const summary = rawSummary ? (redactor ? redactor.sanitizeValue(rawSummary) : stripForbiddenKeys(rawSummary)) as Record<string, unknown> : null;

  const record: ExportedTraceRecord = {
    traceId,
    sessionId,
    mode,
    scope,
    status,
    ...(cliId ? { cliId } : {}),
    chatRef,
    ...(chatLabel ? { chatLabel } : {}),
    createdAt,
    updatedAt,
    closedAt,
    turnCount,
    loadedSkills: redactor ? rawLoadedSkills.map(skill => redactor.scrubSkillOrToolName(skill)) : rawLoadedSkills,
    meta,
    origin,
    summary,
    events,
    ...(eventsTruncated ? { eventsTruncated: true } : {}),
    ...(metricsPartial ? { metricsPartial: true } : {}),
    ...(eventScan.invalidEventCount > 0 ? { invalidEventCount: eventScan.invalidEventCount } : {}),
    ...(eventScan.scanLimitReached ? { scanLimitReached: true } : {}),
    metrics,
  };

  if (redactor) {
    redactor.assertNoLeak(record);
  }
  const serializedRecord = JSON.stringify(record);
  return {
    kind: 'ok',
    record,
    protectionState: finalProtection.state,
    estimatedBytes: Buffer.byteLength(serializedRecord, 'utf8'),
  };
}

function buildSingleFileTar(filename: string, content: Buffer, mtimeSec: number): Buffer {
  const nameBytes = Buffer.from(filename, 'utf8');
  if (nameBytes.length > 100) throw new Error('tar entry name too long');
  const header = Buffer.alloc(TAR_BLOCK_BYTES, 0);
  nameBytes.copy(header, 0);
  header.write('0000600\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(content.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write(Math.max(0, Math.floor(mtimeSec)).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // '0' regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_BYTES; i += 1) checksum += header[i]!;
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const padLen = (TAR_BLOCK_BYTES - (content.length % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
  return Buffer.concat([header, content, Buffer.alloc(padLen, 0), Buffer.alloc(TAR_BLOCK_BYTES * 2, 0)]);
}

function readTarString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function extractBundleFromTar(tar: Buffer, maxBundleBytes: number): Buffer {
  if (tar.length < TAR_BLOCK_BYTES * 2 || tar.length % TAR_BLOCK_BYTES !== 0) {
    throw new Error('invalid tar archive size');
  }
  let offset = 0;
  let found: Buffer | undefined;
  while (offset + TAR_BLOCK_BYTES <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK_BYTES);
    offset += TAR_BLOCK_BYTES;
    if (header.every(byte => byte === 0)) break;
    const rawChecksum = readTarString(header, 148, 8).trim();
    if (!/^[0-7]{1,7}$/.test(rawChecksum)) throw new Error('invalid tar header checksum');
    const expected = parseInt(rawChecksum, 8);
    let actual = 0;
    for (let i = 0; i < TAR_BLOCK_BYTES; i += 1) {
      actual += i >= 148 && i < 156 ? 0x20 : header[i]!;
    }
    if (actual !== expected) throw new Error('tar header checksum mismatch');
    const typeFlag = header[156]!;
    if (typeFlag !== 0x30 && typeFlag !== 0) throw new Error('tar archive contains non-regular entry');
    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    if (!fullName || fullName.startsWith('/') || fullName.includes('\\') || fullName.split('/').includes('..')) {
      throw new Error('tar archive contains unsafe entry path');
    }
    const rawSize = readTarString(header, 124, 12).trim();
    if (!/^[0-7]{1,11}$/.test(rawSize)) throw new Error('invalid tar entry size');
    const size = parseInt(rawSize, 8);
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBundleBytes || offset + size > tar.length) {
      throw new Error('tar entry size out of bounds');
    }
    if (fullName === 'bundle.json') {
      if (found) throw new Error('tar archive contains duplicate bundle.json');
      found = Buffer.from(tar.subarray(offset, offset + size));
    }
    offset += Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
  }
  if (!found) throw new Error('tar archive does not contain bundle.json');
  return found;
}

function isTarGzPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Canonicalizes an aggregated metric to the same non-negative safe-integer
// invariant validateBundle enforces on import. Non-finite or oversized sums
// saturate at MAX_SAFE_INTEGER rather than producing a bundle the importer
// rejects; callers detect saturation via the overflow flag and mark partial.
function saturateNonNegSafeInt(value: number): number {
  if (!Number.isFinite(value) || value >= Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  if (value < 0) return 0;
  return Math.floor(value);
}

function isSafeTraceId(value: unknown): value is string {
  return typeof value === 'string' && value !== '.' && value !== '..' && TRACE_ID_PATTERN.test(value);
}

function validateBundle(
  raw: unknown,
  opts?: { requireEnvelope?: boolean },
): { bundle: TraceBundleV1; envelopeVerified: boolean } {
  if (!isPlainObject(raw)) throw new Error('bundle must be a JSON object');
  if (raw.schemaVersion !== TRACE_BUNDLE_SCHEMA_VERSION) {
    throw new Error(`unsupported bundle schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (raw.format !== TRACE_BUNDLE_FORMAT) {
    throw new Error(`unsupported bundle format: ${String(raw.format)}`);
  }
  if (typeof raw.exportedAt !== 'string' || !Number.isFinite(Date.parse(raw.exportedAt))) {
    throw new Error('invalid bundle exportedAt');
  }
  if (typeof raw.contributor !== 'string' || !raw.contributor.trim() || raw.contributor.length > MAX_TAG_CHARS || CONTROL_CHAR_RE.test(raw.contributor)) {
    throw new Error('invalid bundle contributor');
  }
  if (typeof raw.redacted !== 'boolean') throw new Error('invalid bundle redacted flag');
  if (!Array.isArray(raw.traces)) throw new Error('bundle traces must be an array');
  if (raw.traceCount !== raw.traces.length) {
    throw new Error(`bundle traceCount mismatch: expected ${raw.traceCount}, got ${raw.traces.length}`);
  }
  if (typeof raw.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.sha256)) {
    throw new Error('invalid bundle sha256');
  }
  if (raw.envelopeSha256 !== undefined && (typeof raw.envelopeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.envelopeSha256))) {
    throw new Error('invalid bundle envelopeSha256');
  }
  if (opts?.requireEnvelope && raw.envelopeSha256 === undefined) {
    throw new Error('bundle missing envelopeSha256 (required by --verify)');
  }
  for (let i = 0; i < raw.traces.length; i += 1) {
    const record = raw.traces[i];
    if (!isPlainObject(record)) throw new Error(`trace[${i}] must be an object`);
    if (!isSafeTraceId(record.traceId)) {
      throw new Error(`trace[${i}] has invalid traceId: ${String(record.traceId)}`);
    }
    if (typeof record.sessionId !== 'string' || !record.sessionId) throw new Error(`trace[${i}] missing sessionId`);
    if (record.mode !== 'oncall' && record.mode !== 'general' && record.mode !== 'unknown') throw new Error(`trace[${i}] invalid mode`);
    if (record.scope !== 'chat' && record.scope !== 'thread' && record.scope !== 'p2p') throw new Error(`trace[${i}] invalid scope`);
    if (typeof record.status !== 'string' || !record.status || record.status.length > 64 || CONTROL_CHAR_RE.test(record.status)) {
      throw new Error(`trace[${i}] invalid status`);
    }
    if (typeof record.chatRef !== 'string') throw new Error(`trace[${i}] invalid chatRef`);
    if (typeof record.createdAt !== 'string' || !record.createdAt) throw new Error(`trace[${i}] invalid createdAt`);
    if (typeof record.updatedAt !== 'string' || !record.updatedAt) throw new Error(`trace[${i}] invalid updatedAt`);
    if (typeof record.turnCount !== 'number' || !Number.isFinite(record.turnCount) || record.turnCount < 0) {
      throw new Error(`trace[${i}] invalid turnCount`);
    }
    if (!Array.isArray(record.loadedSkills) || record.loadedSkills.length > MAX_SKILLS_PER_TRACE
      || !record.loadedSkills.every(s => typeof s === 'string' && s.length <= 128 && !CONTROL_CHAR_RE.test(s))) {
      throw new Error(`trace[${i}] invalid loadedSkills`);
    }
    if (!isPlainObject(record.meta)) throw new Error(`trace[${i}] invalid meta`);
    if (record.origin !== undefined && record.origin !== null && !isPlainObject(record.origin)) {
      throw new Error(`trace[${i}] invalid origin`);
    }
    if (record.summary !== undefined && record.summary !== null && !isPlainObject(record.summary)) {
      throw new Error(`trace[${i}] invalid summary`);
    }
    if (!Array.isArray(record.events) || !record.events.every(isPlainObject)) {
      throw new Error(`trace[${i}] invalid events`);
    }
    if (record.eventsTruncated !== undefined && typeof record.eventsTruncated !== 'boolean') {
      throw new Error(`trace[${i}] invalid eventsTruncated`);
    }
    if (record.metricsPartial !== undefined && typeof record.metricsPartial !== 'boolean') {
      throw new Error(`trace[${i}] invalid metricsPartial`);
    }
    if (record.scanLimitReached !== undefined && typeof record.scanLimitReached !== 'boolean') {
      throw new Error(`trace[${i}] invalid scanLimitReached`);
    }
    if (record.invalidEventCount !== undefined && (!Number.isInteger(record.invalidEventCount) || (record.invalidEventCount as number) < 0)) {
      throw new Error(`trace[${i}] invalid invalidEventCount`);
    }
    if (
      !isPlainObject(record.metrics)
      || !isNonNegSafeInt(record.metrics.toolCallCount)
      || !isNonNegSafeInt(record.metrics.errorCount)
      || (record.metrics.durationMs !== undefined && !isNonNegSafeInt(record.metrics.durationMs))
      || (record.metrics.inputTokens !== undefined && !isNonNegSafeInt(record.metrics.inputTokens))
      || (record.metrics.outputTokens !== undefined && !isNonNegSafeInt(record.metrics.outputTokens))
    ) {
      throw new Error(`trace[${i}] invalid metrics`);
    }
  }
  const computed = computeTracesSha256(raw.traces as ExportedTraceRecord[]);
  if (!timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(raw.sha256, 'hex'))) {
    throw new Error('bundle sha256 mismatch');
  }
  let envelopeVerified = false;
  if (typeof raw.envelopeSha256 === 'string') {
    const computedEnvelope = computeBundleEnvelopeSha256(raw);
    if (!timingSafeEqual(Buffer.from(computedEnvelope, 'hex'), Buffer.from(raw.envelopeSha256, 'hex'))) {
      throw new Error('bundle envelopeSha256 mismatch');
    }
    envelopeVerified = true;
  }
  return { bundle: raw as unknown as TraceBundleV1, envelopeVerified };
}

function toIndexEntry(record: ExportedTraceRecord, contributor: string, redacted: boolean, importedAt: string): HubIndexEntry {
  return {
    traceId: record.traceId,
    sessionId: record.sessionId,
    mode: record.mode,
    scope: record.scope,
    status: record.status,
    contributor,
    ...(record.cliId ? { cliId: record.cliId } : {}),
    chatRef: record.chatRef,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    closedAt: record.closedAt ?? null,
    turnCount: record.turnCount,
    loadedSkills: record.loadedSkills,
    metrics: record.metrics,
    ...(record.eventsTruncated ? { eventsTruncated: true } : {}),
    ...(record.metricsPartial ? { metricsPartial: true } : {}),
    ...(record.invalidEventCount && record.invalidEventCount > 0 ? { invalidEventCount: record.invalidEventCount } : {}),
    ...(record.scanLimitReached ? { scanLimitReached: true } : {}),
    redacted,
    importedAt,
  };
}

function parseStoredHubRecord(
  recordsDir: string,
  recordsRoot: string,
  traceId: string,
  maxBundleBytes: number,
  fallbackImportedAt: string,
): HubIndexEntry | undefined {
  if (!isSafeTraceId(traceId)) return undefined;
  const recordPath = join(recordsDir, `${traceId}.json`);
  if (dirname(recordPath) !== recordsDir) return undefined;
  try {
    const bytes = readSafeRegularFile(recordPath, maxBundleBytes, recordsRoot);
    if (!bytes) return undefined;
    const parsed = parseJsonStrict(bytes.toString('utf8'));
    if (!isPlainObject(parsed) || parsed.traceId !== traceId) return undefined;
    const mode: TraceRecordMode = parsed.mode === 'oncall' || parsed.mode === 'general' ? parsed.mode : 'unknown';
    const scope: TraceRecordScope = parsed.scope === 'p2p' || parsed.scope === 'thread' ? parsed.scope : 'chat';
    const metricsRaw = isPlainObject(parsed.metrics) ? parsed.metrics : {};
    const metrics: TraceMetrics = {
      toolCallCount: nonNegInt(metricsRaw.toolCallCount) ?? 0,
      errorCount: nonNegInt(metricsRaw.errorCount) ?? 0,
      ...(nonNegInt(metricsRaw.durationMs) !== undefined ? { durationMs: nonNegInt(metricsRaw.durationMs) } : {}),
      ...(nonNegInt(metricsRaw.inputTokens) !== undefined ? { inputTokens: nonNegInt(metricsRaw.inputTokens) } : {}),
      ...(nonNegInt(metricsRaw.outputTokens) !== undefined ? { outputTokens: nonNegInt(metricsRaw.outputTokens) } : {}),
    };
    const contributor = typeof parsed.contributor === 'string' && parsed.contributor.trim()
      ? parsed.contributor.trim()
      : 'anonymous';
    const redacted = typeof parsed.redacted === 'boolean' ? parsed.redacted : true;
    const importedAt = typeof parsed.importedAt === 'string' && parsed.importedAt.trim()
      ? parsed.importedAt.trim()
      : fallbackImportedAt;
    const record: ExportedTraceRecord = {
      traceId,
      sessionId: typeof parsed.sessionId === 'string' && parsed.sessionId ? parsed.sessionId : traceId,
      mode,
      scope,
      status: typeof parsed.status === 'string' && parsed.status.trim() ? parsed.status.trim() : 'active',
      ...(typeof parsed.cliId === 'string' && parsed.cliId.trim() ? { cliId: parsed.cliId.trim() } : {}),
      chatRef: typeof parsed.chatRef === 'string' ? parsed.chatRef : 'unknown',
      createdAt: typeof parsed.createdAt === 'string' && parsed.createdAt ? parsed.createdAt : new Date(0).toISOString(),
      updatedAt: typeof parsed.updatedAt === 'string' && parsed.updatedAt
        ? parsed.updatedAt
        : (typeof parsed.createdAt === 'string' && parsed.createdAt ? parsed.createdAt : new Date(0).toISOString()),
      closedAt: typeof parsed.closedAt === 'string' ? parsed.closedAt : null,
      turnCount: nonNegInt(parsed.turnCount) ?? 0,
      loadedSkills: extractSkillNames(parsed.loadedSkills),
      meta: {},
      events: [],
      ...(parsed.eventsTruncated === true ? { eventsTruncated: true } : {}),
      ...(parsed.metricsPartial === true ? { metricsPartial: true } : {}),
      ...(nonNegInt(parsed.invalidEventCount) ? { invalidEventCount: nonNegInt(parsed.invalidEventCount) } : {}),
      ...(parsed.scanLimitReached === true ? { scanLimitReached: true } : {}),
      metrics,
    };
    return toIndexEntry(record, contributor, redacted, importedAt);
  } catch {
    return undefined;
  }
}

function listHubDiskRecordIds(
  recordsDir: string,
  maxRecords = MAX_HUB_RECORDS,
): { ids: string[]; truncated: boolean } {
  const ids: string[] = [];
  let truncated = false;
  const files = readdirSync(recordsDir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  for (const file of files) {
    if (!file.name.endsWith('.json') || file.isSymbolicLink() || !file.isFile()) continue;
    const id = file.name.slice(0, -5);
    if (!isSafeTraceId(id)) continue;
    if (ids.length >= maxRecords) {
      truncated = true;
      break;
    }
    ids.push(id);
  }
  return { ids, truncated };
}

function readHubIndex(
  hubDir: string,
  hubRoot: string,
  maxIndexBytes: number,
  maxHubRecords = MAX_HUB_RECORDS,
): { entries: Map<string, HubIndexEntry>; hadDuplicatesOrNoise: boolean; exists: boolean; truncated: boolean } {
  const indexPath = join(hubDir, 'index.jsonl');
  const bytes = readSafeRegularFile(indexPath, maxIndexBytes, hubRoot);
  if (!bytes) return { entries: new Map(), hadDuplicatesOrNoise: false, exists: false, truncated: false };
  const entries = new Map<string, HubIndexEntry>();
  let hadDuplicatesOrNoise = false;
  let truncated = false;
  let start = 0;
  while (start < bytes.length) {
    const nl = bytes.indexOf(10, start);
    const lineEnd = nl === -1 ? bytes.length : nl;
    const end = lineEnd > start && bytes[lineEnd - 1] === 13 ? lineEnd - 1 : lineEnd;
    if (end > start) {
      const line = bytes.subarray(start, end).toString('utf8').trim();
      if (line) {
        try {
          const parsed = JSON.parse(line);
          assertSafeJsonValue(parsed, 0);
          if (!isPlainObject(parsed) || !isSafeTraceId(parsed.traceId)) {
            hadDuplicatesOrNoise = true;
          } else if (entries.has(parsed.traceId)) {
            hadDuplicatesOrNoise = true;
          } else if (entries.size >= maxHubRecords) {
            truncated = true;
            break;
          } else {
            entries.set(parsed.traceId, stripForbiddenKeys(parsed) as unknown as HubIndexEntry);
          }
        } catch {
          hadDuplicatesOrNoise = true;
        }
      }
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return { entries, hadDuplicatesOrNoise, exists: true, truncated };
}

function reconcileHubIndex(
  anchoredHub: AnchoredDirectory,
  anchoredRecords: AnchoredDirectory,
  maxIndexBytes: number,
  maxBundleBytes: number,
  maxHubRecords: number,
  fallbackImportedAt: string,
): { entries: Map<string, HubIndexEntry>; dirty: boolean; reconciled: number; exists: boolean; diskRecordCount: number } {
  const index = readHubIndex(anchoredHub.dir, anchoredHub.path, maxIndexBytes, maxHubRecords);
  const { ids: diskIds, truncated } = listHubDiskRecordIds(anchoredRecords.dir, maxHubRecords);
  if (truncated) {
    throw new Error(`hub records count exceeds scan limit (${maxHubRecords}); refusing to prune index.jsonl`);
  }
  const diskIdSet = new Set(diskIds);
  let dirty = index.hadDuplicatesOrNoise || index.truncated;
  let reconciled = 0;

  if (index.hadDuplicatesOrNoise || index.truncated) {
    index.entries.clear();
  } else {
    for (const id of [...index.entries.keys()]) {
      if (!diskIdSet.has(id)) {
        index.entries.delete(id);
        dirty = true;
      }
    }
  }

  for (const id of diskIds) {
    if (index.entries.has(id)) continue;
    const recovered = parseStoredHubRecord(anchoredRecords.dir, anchoredRecords.path, id, maxBundleBytes, fallbackImportedAt);
    if (recovered) {
      index.entries.set(id, recovered);
      dirty = true;
      reconciled += 1;
    }
  }

  return { entries: index.entries, dirty, reconciled, exists: index.exists, diskRecordCount: diskIds.length };
}

function roundAvg(sum: number, total: number): number {
  return total > 0 ? Math.round((sum / total) * 100) / 100 : 0;
}

function summarizeProtectionStatus(
  verifiedCount: number,
  unverifiedCount: number,
  protectedCount: number,
): ProtectionSummaryStatus {
  if (verifiedCount === 0 && unverifiedCount === 0 && protectedCount === 0) return 'not_applicable';
  if (unverifiedCount === 0) return 'verified';
  if (verifiedCount > 0 || protectedCount > 0) return 'partial';
  return 'unverified';
}

function aggregateStats(
  dir: string,
  sourceKind: 'hub' | 'trace_dir',
  samples: readonly StatsSample[],
  verifiedProtectionCount = 0,
): TraceStatsResult {
  const byMode = { oncall: 0, general: 0, unknown: 0 };
  const byStatus: Record<string, number> = Object.create(null) as Record<string, number>;
  const byContributor: Record<string, number> = Object.create(null) as Record<string, number>;
  const skillCounts = new Map<string, number>();
  let turns = 0;
  let tools = 0;
  let errors = 0;
  let truncatedTraceCount = 0;
  let partialTraceCount = 0;
  let protectedTraceCount = 0;
  let unverifiedProtectionCount = 0;
  for (const sample of samples) {
    byMode[sample.mode] += 1;
    byStatus[sample.status] = (byStatus[sample.status] ?? 0) + 1;
    byContributor[sample.contributor] = (byContributor[sample.contributor] ?? 0) + 1;
    turns += sample.turnCount;
    tools += sample.toolCallCount;
    errors += sample.errorCount;
    if (sample.truncated) truncatedTraceCount += 1;
    if (sample.partial) partialTraceCount += 1;
    if (sample.protected) protectedTraceCount += 1;
    if (sample.unverifiedProtection) unverifiedProtectionCount += 1;
    for (const skill of new Set(sample.loadedSkills)) {
      if (skill) skillCounts.set(skill, (skillCounts.get(skill) ?? 0) + 1);
    }
  }
  const topSkills = [...skillCounts.entries()]
    .sort((a, b) => b[1] - a[1] || compareAscii(a[0], b[0]))
    .slice(0, TOP_SKILLS_LIMIT)
    .map(([skill, count]) => ({ skill, count }));
  const totalTraces = samples.length;
  return {
    ok: true,
    dir,
    sourceKind,
    totalTraces,
    byMode,
    byStatus,
    byContributor,
    topSkills,
    avgTurns: roundAvg(turns, totalTraces),
    avgTools: roundAvg(tools, totalTraces),
    avgErrors: roundAvg(errors, totalTraces),
    truncatedTraceCount,
    partialTraceCount,
    protectedTraceCount,
    unverifiedProtectionCount,
    ...(sourceKind === 'trace_dir'
      ? { protectionStatus: summarizeProtectionStatus(verifiedProtectionCount, unverifiedProtectionCount, protectedTraceCount) }
      : {}),
  };
}

function resolveLimits(limits?: TraceCommandLimits): {
  maxBundleBytes: number;
  maxIndexBytes: number;
  maxEventsScanBytes: number;
  maxProtectionScanBytes: number;
  maxHubRecords: number;
  maxTraceScan: number;
} {
  const positive = (value: number | undefined, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  const maxEventsScanBytes = positive(limits?.maxEventsScanBytes, MAX_EVENTS_SCAN_BYTES);
  const maxProtectionScanBytes = Math.max(
    maxEventsScanBytes,
    positive(limits?.maxProtectionScanBytes, MAX_PROTECTION_SCAN_BYTES),
  );
  return {
    maxBundleBytes: positive(limits?.maxBundleBytes, MAX_BUNDLE_BYTES),
    maxIndexBytes: positive(limits?.maxIndexBytes, MAX_INDEX_BYTES),
    maxEventsScanBytes,
    maxProtectionScanBytes,
    maxHubRecords: positive(limits?.maxHubRecords, MAX_HUB_RECORDS),
    maxTraceScan: positive(limits?.maxTraceScan, MAX_TRACES_SCAN),
  };
}

function runExport(
  command: Extract<TraceCommand, { action: 'export' }>,
  now: Date,
  opts?: Pick<TraceCommandRunOptions, 'salt' | 'dataDir' | 'botsConfigPath' | 'limits'>,
): TraceCommandExecutionResult {
  const { maxBundleBytes, maxEventsScanBytes, maxProtectionScanBytes, maxTraceScan } = resolveLimits(opts?.limits);
  const sourceRoot = ensureSafeDirectory(command.dir, '--dir', false);
  const outPath = prepareSafeOutputFile(command.out);
  const protection = createHostProtectionContext(command.dataDir ?? opts?.dataDir, opts?.botsConfigPath);
  const redactionBase = command.redact
    ? createExportRedactionBase(opts?.salt ?? randomBytes(32), command.keepNames, sourceRoot)
    : undefined;
  const contributor = redactionBase ? (redactionBase.scrubBaseText(command.contributor) || 'anonymous') : command.contributor;
  const discovery = discoverRawTraceDirs(sourceRoot, maxTraceScan);
  if (discovery.truncated) {
    throw new Error(`trace directory count exceeds scan limit (${maxTraceScan}); refusing incomplete export`);
  }
  const traceDirs = discovery.dirs;
  const byId = new Map<string, ExportedTraceRecord>();
  const byIdBytes = new Map<string, number>();
  const byIdProtection = new Map<string, TraceProtectionState>();
  let totalEstimatedBytes = 0;
  let skipped = 0;
  let skippedProtected = 0;
  let skippedUnverifiableProtection = 0;

  const exportFilter = { mode: command.mode, sinceMs: command.sinceMs };
  for (const traceDir of traceDirs) {
    try {
      const loaded = loadRawTrace(
        traceDir,
        sourceRoot,
        redactionBase,
        command.keepNames,
        true,
        protection,
        maxEventsScanBytes,
        maxProtectionScanBytes,
        exportFilter,
      );
      if (loaded.kind === 'filtered') continue;
      if (loaded.kind === 'missing') { skipped += 1; continue; }
      if (loaded.kind === 'skipped_protected') {
        skipped += 1;
        skippedProtected += 1;
        if (loaded.state === 'unverifiable') skippedUnverifiableProtection += 1;
        continue;
      }
      const { record, protectionState, estimatedBytes } = loaded;
      const existing = byId.get(record.traceId);
      if (!existing || Date.parse(record.updatedAt) > Date.parse(existing.updatedAt)) {
        const prevBytes = byIdBytes.get(record.traceId) ?? 0;
        const nextTotal = totalEstimatedBytes - prevBytes + estimatedBytes;
        if (nextTotal > maxBundleBytes) {
          throw new Error(`export bundle exceeds size limit (${maxBundleBytes} bytes)`);
        }
        byId.set(record.traceId, record);
        byIdBytes.set(record.traceId, estimatedBytes);
        byIdProtection.set(record.traceId, protectionState);
        totalEstimatedBytes = nextTotal;
      }
    } catch (error) {
      if (error instanceof TraceRedactionLeakError) throw error;
      if (error instanceof Error && error.message.startsWith('export bundle exceeds size limit')) throw error;
      skipped += 1;
    }
  }

  const traces = [...byId.values()].sort(
    (a, b) => compareAscii(a.createdAt, b.createdAt) || compareAscii(a.traceId, b.traceId),
  );
  const exportedAt = now.toISOString();
  const sha256 = computeTracesSha256(traces);
  const envelopeInput = {
    schemaVersion: TRACE_BUNDLE_SCHEMA_VERSION,
    format: TRACE_BUNDLE_FORMAT,
    exportedAt,
    contributor,
    redacted: command.redact,
    traceCount: traces.length,
    traces,
  };
  const envelopeSha256 = computeBundleEnvelopeSha256(envelopeInput);
  const bundle: TraceBundleV1 = {
    ...envelopeInput,
    sha256,
    envelopeSha256,
  };
  const serializedBuf = Buffer.from(JSON.stringify(bundle) + '\n', 'utf8');
  if (serializedBuf.length > maxBundleBytes) {
    throw new Error(`export bundle exceeds size limit (${maxBundleBytes} bytes)`);
  }
  const tarGz = isTarGzPath(outPath);
  let payload: Buffer = serializedBuf;
  if (tarGz) {
    const tarBuf = buildSingleFileTar('bundle.json', serializedBuf, now.getTime() / 1000);
    if (tarBuf.length > maxBundleBytes) {
      throw new Error(`export bundle exceeds size limit (${maxBundleBytes} bytes)`);
    }
    payload = gzipSync(tarBuf, { level: 6 });
    if (payload.length > maxBundleBytes) {
      throw new Error(`export bundle exceeds size limit (${maxBundleBytes} bytes)`);
    }
  }
  withAnchoredDirectory(dirname(outPath), undefined, anchored => {
    writeAnchoredFile(anchored, basename(outPath), payload);
  });

  let verifiedProtectionCount = 0;
  let unverifiedProtectionCount = 0;
  for (const state of byIdProtection.values()) {
    if (state === 'verified') verifiedProtectionCount += 1;
    else if (state === 'unverified') unverifiedProtectionCount += 1;
  }
  const protectionStatus = summarizeProtectionStatus(
    verifiedProtectionCount,
    unverifiedProtectionCount + skippedUnverifiableProtection,
    skippedProtected,
  );
  const data = {
    ok: true,
    out: outPath,
    format: tarGz ? 'tar.gz' : 'json',
    traceCount: bundle.traceCount,
    redacted: bundle.redacted,
    contributor: bundle.contributor,
    sha256: bundle.sha256,
    envelopeSha256: bundle.envelopeSha256,
    exportedAt,
    skipped,
    skippedProtected,
    skippedUnverifiableProtection,
    unverifiedProtectionCount,
    protectionStatus,
  };
  const text = `Exported ${bundle.traceCount} trace(s) to ${outPath} (format=${data.format}, redacted=${bundle.redacted}, sha256=${bundle.sha256.slice(0, 12)}, envelopeSha256=${envelopeSha256.slice(0, 12)}, protection=${protectionStatus}, skippedProtected=${skippedProtected})`;
  return { exitCode: 0, data, output: command.json ? JSON.stringify(data) : text, stream: 'stdout' };
}

function readAndValidateImportBundle(
  rawIn: string,
  maxBundleBytes: number,
  requireEnvelope: boolean,
): { bundle: TraceBundleV1; envelopeVerified: boolean } {
  let input: { path: string; bytes: Buffer } | undefined = readSafeInputFile(rawIn, maxBundleBytes);
  let jsonBytes: Buffer | undefined = isTarGzPath(input.path)
    ? extractBundleFromTar(gunzipSync(input.bytes, { maxOutputLength: maxBundleBytes }), maxBundleBytes)
    : input.bytes;
  input = undefined;
  let text: string | undefined = jsonBytes.toString('utf8');
  jsonBytes = undefined;
  const parsed = parseJsonStrict(text);
  text = undefined;
  return validateBundle(parsed, { requireEnvelope });
}

function runImport(
  command: Extract<TraceCommand, { action: 'import' }>,
  now: Date,
  opts?: Pick<TraceCommandRunOptions, 'limits'>,
): TraceCommandExecutionResult {
  const { maxBundleBytes, maxIndexBytes, maxHubRecords } = resolveLimits(opts?.limits);
  const { bundle, envelopeVerified } = readAndValidateImportBundle(command.input, maxBundleBytes, command.verify);
  const hubRoot = ensureSafeDirectory(command.dir, '--dir', true);
  const recordsDir = ensureSafeDirectory(join(hubRoot, 'records'), 'hub records directory', true);
  if (!isInsideRoot(recordsDir, hubRoot)) {
    throw new Error('hub records directory escapes hub root');
  }
  const importedAt = now.toISOString();
  const contributor = bundle.contributor.trim();

  const summary = withFileLockSync(join(hubRoot, '.trace-hub'), () =>
    withAnchoredDirectory(hubRoot, undefined, anchoredHub =>
      withAnchoredDirectory(recordsDir, hubRoot, anchoredRecords => {
        const reconciledState = reconcileHubIndex(
          anchoredHub,
          anchoredRecords,
          maxIndexBytes,
          maxBundleBytes,
          maxHubRecords,
          importedAt,
        );
        const entries = reconciledState.entries;
        let imported = 0;
        let skipped = 0;
        let indexDirty = reconciledState.dirty || (!reconciledState.exists && (bundle.traces.length > 0 || entries.size > 0));
        const seenInBatch = new Set<string>();
        const toWrite: Array<{ record: ExportedTraceRecord; entry: HubIndexEntry }> = [];

        for (const record of bundle.traces) {
          if (seenInBatch.has(record.traceId)) {
            skipped += 1;
            continue;
          }
          seenInBatch.add(record.traceId);
          const recordPath = join(anchoredRecords.dir, `${record.traceId}.json`);
          if (dirname(recordPath) !== anchoredRecords.dir) {
            throw new Error(`traceId escapes records directory: ${record.traceId}`);
          }
          const existing = tryLstat(recordPath);
          if (existing) {
            if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) {
              throw new Error(`existing record path is not a safe file: ${record.traceId}`);
            }
            skipped += 1;
            if (!entries.has(record.traceId)) {
              const recovered = parseStoredHubRecord(anchoredRecords.dir, anchoredRecords.path, record.traceId, maxBundleBytes, importedAt);
              if (recovered) {
                entries.set(record.traceId, recovered);
                indexDirty = true;
              }
            }
            continue;
          }
          toWrite.push({ record, entry: toIndexEntry(record, contributor, bundle.redacted, importedAt) });
        }

        let newUniqueCount = 0;
        for (const item of toWrite) {
          if (!entries.has(item.record.traceId)) {
            newUniqueCount += 1;
          }
        }
        const existingRecordCount = Math.max(entries.size, reconciledState.diskRecordCount);
        if (existingRecordCount + newUniqueCount > maxHubRecords) {
          throw new Error(`hub records count would exceed scan limit (${maxHubRecords})`);
        }

        let nextIndexBody = '';
        if (indexDirty || toWrite.length > 0) {
          const candidate = [...entries.values(), ...toWrite.map(item => item.entry)].sort(
            (a, b) => compareAscii(a.createdAt, b.createdAt) || compareAscii(a.traceId, b.traceId),
          );
          nextIndexBody = candidate.map(item => JSON.stringify(item)).join('\n') + (candidate.length ? '\n' : '');
          if (Buffer.byteLength(nextIndexBody, 'utf8') > maxIndexBytes) {
            throw new Error(`hub index.jsonl exceeds size limit (${maxIndexBytes} bytes)`);
          }
        }

        const preparedRecords: Array<{ item: { record: ExportedTraceRecord; entry: HubIndexEntry }; payload: string }> = [];
        for (const item of toWrite) {
          const stored = {
            ...item.record,
            contributor,
            redacted: bundle.redacted,
            bundleSha256: bundle.sha256,
            ...(bundle.envelopeSha256 ? { bundleEnvelopeSha256: bundle.envelopeSha256 } : {}),
            importedAt,
          };
          const payload = JSON.stringify(stored) + '\n';
          if (Buffer.byteLength(payload, 'utf8') > maxBundleBytes) {
            throw new Error(`hub record ${item.record.traceId} exceeds size limit (${maxBundleBytes} bytes)`);
          }
          preparedRecords.push({ item, payload });
        }

        for (const { item, payload } of preparedRecords) {
          writeAnchoredFile(anchoredRecords, `${item.record.traceId}.json`, payload);
          entries.set(item.record.traceId, item.entry);
          imported += 1;
          indexDirty = true;
        }

        if (indexDirty) {
          writeAnchoredFile(anchoredHub, 'index.jsonl', nextIndexBody);
        }
        return { imported, skipped, reconciled: reconciledState.reconciled };
      }),
    ),
  );

  const data = {
    ok: true,
    dir: hubRoot,
    verified: true,
    envelopeVerified,
    claimsUnauthenticated: true as const,
    imported: summary.imported,
    skipped: summary.skipped,
    reconciled: summary.reconciled,
    total: bundle.traces.length,
    sha256: bundle.sha256,
    ...(bundle.envelopeSha256 ? { envelopeSha256: bundle.envelopeSha256 } : {}),
  };
  const text = `Imported ${summary.imported} trace(s) into ${hubRoot} (skipped=${summary.skipped}, total=${bundle.traces.length}, verified=true, envelopeVerified=${envelopeVerified}, claimsUnauthenticated=true)`;
  return { exitCode: 0, data, output: command.json ? JSON.stringify(data) : text, stream: 'stdout' };
}

function normalizeStatsText(value: unknown, fallback: string, maxChars: number): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (CONTROL_CHAR_RE.test(trimmed)) return 'invalid';
  return trimmed.slice(0, maxChars);
}

function terminalSafeText(value: string, maxChars: number): string {
  return value.slice(0, maxChars).replace(CONTROL_CHAR_GLOBAL_RE, ch =>
    `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

function sampleFromRecordLike(raw: Record<string, unknown>, defaultContributor: string): StatsSample {
  const mode: TraceRecordMode = raw.mode === 'general' ? 'general' : raw.mode === 'oncall' ? 'oncall' : 'unknown';
  const status = normalizeStatsText(raw.status, 'active', 64);
  const contributor = normalizeStatsText(raw.contributor, defaultContributor, MAX_TAG_CHARS);
  const metrics = isPlainObject(raw.metrics) ? raw.metrics : {};
  const invalidCount = nonNegInt(raw.invalidEventCount) ?? 0;
  return {
    mode,
    status,
    contributor,
    turnCount: nonNegInt(raw.turnCount) ?? 0,
    toolCallCount: nonNegInt(metrics.toolCallCount) ?? 0,
    errorCount: nonNegInt(metrics.errorCount) ?? 0,
    loadedSkills: extractSkillNames(raw.loadedSkills),
    truncated: raw.eventsTruncated === true,
    partial: raw.metricsPartial === true || raw.scanLimitReached === true || invalidCount > 0,
  };
}

function formatStatsOutput(stats: TraceStatsResult): string {
  const lines = [
    `Trace stats (${stats.sourceKind}): ${terminalSafeText(stats.dir, MAX_PATH_CHARS)}`,
    `Total: ${stats.totalTraces} (oncall=${stats.byMode.oncall}, general=${stats.byMode.general}, unknown=${stats.byMode.unknown})`,
    `Status: ${Object.entries(stats.byStatus).map(([k, v]) => `${terminalSafeText(k, 64)}=${v}`).join(', ') || '(none)'}`,
    `Contributors: ${Object.entries(stats.byContributor).map(([k, v]) => `${terminalSafeText(k, MAX_TAG_CHARS)}=${v}`).join(', ') || '(none)'}`,
    `Averages: turns=${stats.avgTurns}, tools=${stats.avgTools}, errors=${stats.avgErrors}`,
    `Completeness: truncated=${stats.truncatedTraceCount}, partial=${stats.partialTraceCount}`,
    `Protection: protected=${stats.protectedTraceCount}, unverified=${stats.unverifiedProtectionCount}${stats.protectionStatus ? `, status=${stats.protectionStatus}` : ''}`,
    `Top skills: ${stats.topSkills.map(item => `${terminalSafeText(item.skill, 128)}(${item.count})`).join(', ') || '(none)'}`,
  ];
  return lines.join('\n');
}

function runStats(
  command: Extract<TraceCommand, { action: 'stats' }>,
  opts?: Pick<TraceCommandRunOptions, 'dataDir' | 'botsConfigPath' | 'limits'>,
): TraceCommandExecutionResult {
  const {
    maxBundleBytes,
    maxIndexBytes,
    maxEventsScanBytes,
    maxProtectionScanBytes,
    maxHubRecords,
    maxTraceScan,
  } = resolveLimits(opts?.limits);
  const root = ensureSafeDirectory(command.dir, '--dir', false);
  const indexStat = tryLstat(join(root, 'index.jsonl'));
  const recordsStat = tryLstat(join(root, 'records'));
  const isHub = (!!indexStat && !indexStat.isSymbolicLink() && indexStat.isFile())
    || (!!recordsStat && !recordsStat.isSymbolicLink() && recordsStat.isDirectory());

  const samples: StatsSample[] = [];
  let verifiedProtectionCount = 0;
  if (isHub) {
    const index = readHubIndex(root, root, maxIndexBytes, maxHubRecords);
    if (recordsStat && !recordsStat.isSymbolicLink() && recordsStat.isDirectory()) {
      const recordsDir = ensureSafeDirectory(join(root, 'records'), 'hub records directory', false);
      if (isInsideRoot(recordsDir, root)) {
        const { ids: diskIds, truncated } = listHubDiskRecordIds(recordsDir, maxHubRecords);
        if (truncated) {
          throw new Error(`hub records count exceeds scan limit (${maxHubRecords}); cannot compute complete hub stats`);
        }
        const nowIso = new Date().toISOString();
        for (const id of diskIds) {
          if (!index.hadDuplicatesOrNoise && !index.truncated && index.entries.has(id)) {
            samples.push(sampleFromRecordLike(index.entries.get(id)! as unknown as Record<string, unknown>, 'anonymous'));
            continue;
          }
          const recovered = parseStoredHubRecord(recordsDir, recordsDir, id, maxBundleBytes, nowIso);
          if (recovered) {
            samples.push(sampleFromRecordLike(recovered as unknown as Record<string, unknown>, 'anonymous'));
          }
        }
      }
    } else if (index.exists) {
      if (index.truncated) {
        throw new Error(`hub index records count exceeds scan limit (${maxHubRecords}); cannot compute complete hub stats`);
      }
      for (const entry of index.entries.values()) {
        samples.push(sampleFromRecordLike(entry as unknown as Record<string, unknown>, 'anonymous'));
      }
    }
  } else {
    const discovery = discoverRawTraceDirs(root, maxTraceScan);
    if (discovery.truncated) {
      throw new Error(`trace directory count exceeds scan limit (${maxTraceScan}); cannot compute complete trace stats`);
    }
    const protection = createHostProtectionContext(command.dataDir ?? opts?.dataDir, opts?.botsConfigPath);
    for (const traceDir of discovery.dirs) {
      try {
        const loaded = loadRawTrace(
          traceDir,
          root,
          undefined,
          false,
          false,
          protection,
          maxEventsScanBytes,
          maxProtectionScanBytes,
        );
        if (loaded.kind !== 'ok') continue;
        const { record, protectionState } = loaded;
        if (protectionState === 'verified') verifiedProtectionCount += 1;
        samples.push({
          mode: record.mode,
          status: record.status,
          contributor: 'local',
          turnCount: record.turnCount,
          toolCallCount: record.metrics.toolCallCount,
          errorCount: record.metrics.errorCount,
          loadedSkills: record.loadedSkills,
          truncated: record.eventsTruncated === true,
          partial: record.metricsPartial === true || record.scanLimitReached === true || (record.invalidEventCount ?? 0) > 0,
          protected: protectionState === 'protected',
          unverifiedProtection: protectionState === 'unverified' || protectionState === 'unverifiable',
        });
      } catch { /* Skip unreadable trace directory. */ }
    }
  }

  const stats = aggregateStats(root, isHub ? 'hub' : 'trace_dir', samples, verifiedProtectionCount);
  return { exitCode: 0, data: stats, output: command.json ? JSON.stringify(stats) : formatStatsOutput(stats), stream: 'stdout' };
}

export function executeTraceCommand(
  command: TraceCommand,
  opts?: Pick<TraceCommandRunOptions, 'isBlockedInSession' | 'now' | 'salt' | 'dataDir' | 'botsConfigPath' | 'limits'>,
): TraceCommandExecutionResult {
  if (command.action === 'help') {
    return { exitCode: 0, data: { ok: true, usage: TRACE_USAGE }, output: TRACE_USAGE, stream: 'stdout' };
  }
  if (opts?.isBlockedInSession && isMutatingTraceAction(command.action)) {
    const data = { ok: false, error: TRACE_SESSION_BLOCKED_ERROR };
    return {
      exitCode: 2,
      data,
      output: command.json ? JSON.stringify(data) : TRACE_SESSION_BLOCKED_ERROR,
      stream: command.json ? 'stdout' : 'stderr',
    };
  }
  const now = opts?.now ? opts.now() : new Date();
  if (command.action === 'export') return runExport(command, now, opts);
  if (command.action === 'import') return runImport(command, now, opts);
  return runStats(command, opts);
}

export async function runTraceCommand(
  args: readonly string[],
  opts?: TraceCommandRunOptions,
): Promise<number> {
  const out = opts?.stdout ?? ((line: string) => console.log(line));
  const err = opts?.stderr ?? ((line: string) => console.error(line));
  const jsonOutput = args.includes('--json');

  if (
    opts?.isBlockedInSession
    && isMutatingTraceAction(args[0])
    && !args.includes('--help')
    && !args.includes('-h')
  ) {
    if (jsonOutput) out(JSON.stringify({ ok: false, error: TRACE_SESSION_BLOCKED_ERROR }));
    else err(`botmux trace: ${TRACE_SESSION_BLOCKED_ERROR}`);
    return 2;
  }

  let command: TraceCommand;
  try {
    command = parseTraceCommandArgs(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (jsonOutput) out(JSON.stringify({ ok: false, error: message }));
    else err(`botmux trace: ${message}`);
    return 2;
  }

  try {
    const result = executeTraceCommand(command, {
      isBlockedInSession: opts?.isBlockedInSession,
      now: opts?.now,
      salt: opts?.salt,
      dataDir: opts?.dataDir,
      botsConfigPath: opts?.botsConfigPath,
      limits: opts?.limits,
    });
    if (result.stream === 'stderr') err(`botmux trace: ${result.output}`);
    else out(result.output);
    return result.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (command.action !== 'help' && command.json) out(JSON.stringify({ ok: false, error: message }));
    else err(`botmux trace: ${message}`);
    return 1;
  }
}
