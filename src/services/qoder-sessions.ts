import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  promises as fs,
  readdirSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ResumableSession } from '../adapters/cli/types.js';
import { isBotmuxInjectedPrompt } from './resumable-session-discovery.js';
import { isBotmuxGoalObjective } from '../workflows/v3/contract.js';
import { stripBotmuxDisplayBlocks } from '../utils/prompt-display-strip.js';

const QODER_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const DEFAULT_DISCOVER_LIMIT = 50;
const TITLE_MAX = 80;
/** Bounded full-read ceiling before switching to head + tail slice reads. */
const MAX_FULL_READ_BYTES = 512 * 1024;
/** Head and tail window sizes for large JSONL transcripts (with bounded adaptive expansion). */
const HEAD_SLICE_BYTES = 256 * 1024;
const TAIL_SLICE_BYTES = 512 * 1024;
const MAX_ADAPTIVE_HEAD_BYTES = 2 * 1024 * 1024;
const MAX_ADAPTIVE_TAIL_BYTES = 2 * 1024 * 1024;
/** Smaller head/tail windows for synchronous cwd verification in resume preflight. */
const SYNC_CWD_FULL_READ_BYTES = 256 * 1024;
const SYNC_CWD_HEAD_BYTES = 128 * 1024;
const SYNC_CWD_TAIL_BYTES = 128 * 1024;
/** Hard ceiling on any single head/tail slice read (including optional 1-byte tail lead probe). */
const MAX_SLICE_READ_BYTES = Math.max(MAX_ADAPTIVE_HEAD_BYTES, MAX_ADAPTIVE_TAIL_BYTES) + 1;
/** A cut front line whose visible span in the default tail window reaches one
 *  head-window size is treated as an oversized record dominating the window;
 *  this triggers the bounded adaptive tail expansion even when a few small
 *  trailing records still parse. */
const TAIL_CUT_OVERSIZED_BYTES = HEAD_SLICE_BYTES;
/** Upper bound on project directories visited during synchronous fallback scans. */
const MAX_SYNC_PROJECT_DIRS_SCAN = 2_000;
/** Hard upper bounds for async discovery to prevent limit bypass and directory/candidate exhaustion. */
const MAX_DISCOVER_LIMIT = 500;
const MAX_ASYNC_PROJECT_DIRS_SCAN = 2_000;
const MAX_FILES_STAT_PER_PROJECT = 5_000;
const MAX_TOTAL_CANDIDATES_COLLECTED = 20_000;
const MAX_TARGET_ID_INSPECT = 200;
/** Hard upper bounds on cached per-session metadata to prevent heap OOM and realpath storms. */
const MAX_RECORDED_DIRS_PER_SESSION = 64;
const MAX_DIR_PATH_LENGTH = 4096;
const MAX_MODEL_LENGTH = 128;
/** Bounded parallel concurrency for async directory/file operations. */
const DIR_SCAN_CONCURRENCY = 16;
const FILE_INSPECT_CONCURRENCY = 16;
/** Bounded LRU cache ceilings for parsed Qoder JSONL metadata and resume preflight. */
const DISCOVER_META_CACHE_MAX_ENTRIES = 1024;
const RESUME_INSPECT_CACHE_MAX_ENTRIES = 512;

// Compute open(2) flags lazily rather than at module evaluation time so test
// suites that partially mock `node:fs` without `constants` can safely import
// this module (matching `atomcode-sessions.ts`).
function openNoFollowFlags(): number {
  return constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
}

interface FileStatSignature {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

type CachedDiscoverSummary =
  | {
    readonly kind: 'valid';
    readonly cwd: string;
    readonly recordedDirs: readonly string[];
    readonly title: string;
    readonly lastActivityAt: number;
    readonly model?: string;
  }
  | { readonly kind: 'skip' };

interface DiscoverMetaCacheEntry {
  readonly sig: FileStatSignature;
  readonly summary: CachedDiscoverSummary;
}

interface CachedSyncResumeSummary {
  readonly hasValidRecords: boolean;
  readonly truncated: boolean;
  readonly recordedDirs: readonly string[];
  readonly size: number;
  readonly mtimeMs: number;
}

interface ResumeInspectCacheEntry {
  readonly sig: FileStatSignature;
  readonly summary: CachedSyncResumeSummary;
}

export type QoderSessionsReadHookKind = 'discover' | 'resume';
export type QoderSessionsReadHook = (
  kind: QoderSessionsReadHookKind,
  filePath: string,
) => void | Promise<void>;

const discoverMetaCache = new Map<string, DiscoverMetaCacheEntry>();
const resumeInspectCache = new Map<string, ResumeInspectCacheEntry>();
let discoverCacheHits = 0;
let discoverCacheMisses = 0;
let resumeCacheHits = 0;
let resumeCacheMisses = 0;
let qoderSessionsReadHookForTest: QoderSessionsReadHook | undefined;

function fileStatSignature(st: BigIntStats): FileStatSignature {
  return {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
  };
}

function sameFileStatSignature(a: FileStatSignature, b: FileStatSignature): boolean {
  return (
    a.dev === b.dev
    && a.ino === b.ino
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs
  );
}

function bigintMtimeMs(mtimeNs: bigint): number {
  return Number(mtimeNs / 1_000_000n) + Number(mtimeNs % 1_000_000n) / 1e6;
}

function setBoundedCacheEntry<K, V>(map: Map<K, V>, maxEntries: number, key: K, entry: V): void {
  if (map.has(key)) {
    map.delete(key);
  } else {
    while (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, entry);
}

function touchCacheEntry<K, V>(map: Map<K, V>, key: K, entry: V): void {
  map.delete(key);
  map.set(key, entry);
}

/** Clear all in-memory Qoder session metadata and resume-preflight stat caches. */
export function clearQoderSessionsCache(): void {
  discoverMetaCache.clear();
  resumeInspectCache.clear();
  discoverCacheHits = 0;
  discoverCacheMisses = 0;
  resumeCacheHits = 0;
  resumeCacheMisses = 0;
}

/** Register or clear a test-only hook invoked between pre-read and post-read fstat checks. */
export function __setQoderSessionsReadHookForTest(
  hook: QoderSessionsReadHook | undefined,
): void {
  qoderSessionsReadHookForTest = hook;
}

/** Inspect bounded stat-cache sizes and hit/miss counters (intended for tests). */
export function __getQoderSessionsCacheStatsForTest(): {
  discoverSize: number;
  discoverHits: number;
  discoverMisses: number;
  resumeSize: number;
  resumeHits: number;
  resumeMisses: number;
  maxDiscoverEntries: number;
  maxResumeEntries: number;
} {
  return {
    discoverSize: discoverMetaCache.size,
    discoverHits: discoverCacheHits,
    discoverMisses: discoverCacheMisses,
    resumeSize: resumeInspectCache.size,
    resumeHits: resumeCacheHits,
    resumeMisses: resumeCacheMisses,
    maxDiscoverEntries: DISCOVER_META_CACHE_MAX_ENTRIES,
    maxResumeEntries: RESUME_INSPECT_CACHE_MAX_ENTRIES,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function isMissingFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Errors that deterministically prove the path cannot be a readable session
 *  file (missing path component or symlink loop). Other open/stat failures —
 *  e.g. EMLINK/ENXIO/EOPNOTSUPP on FUSE/network/special filesystems — are
 *  environment uncertainty and must stay `inconclusive` so the Tier-1
 *  preflight returns undefined and the worker's Tier-2 real resume attempt runs;
 *  treating them as definitive `invalid` can make a valid session bypass resume.
 *  Symlink/FIFO/non-regular rejections are handled earlier by lstat/fstat type
 *  checks, not by this error classification. */
function isNonRegularOrMissingFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
}

function resolveHome(env?: NodeJS.ProcessEnv): string {
  return env?.HOME?.trim() || homedir();
}

function expandTilde(dirPath: string, env?: NodeJS.ProcessEnv): string {
  const home = resolveHome(env);
  if (dirPath === '~') return home;
  if (dirPath.startsWith('~/')) return join(home, dirPath.slice(2));
  return dirPath;
}

function normalizePath(value: string): string {
  const normalized = process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  if (!normalized) return '';
  const stripped = normalized.replace(/\/+$/, '');
  return stripped.length > 0 ? stripped : '/';
}

function isValidProjectDirName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && !/[\\/\0]/.test(name);
}

function truncateTitle(text: string): string {
  const norm = text.replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
  if (!norm) return '';
  // Slice by Unicode code point to avoid splitting surrogate pairs.
  const chars = Array.from(norm);
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join('')}…` : norm;
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  const line = raw.trim();
  if (!line) return null;
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  }
  return null;
}

function normalizeRecordedDir(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_DIR_PATH_LENGTH) return null;
  return trimmed;
}

function addBoundedRecordedDir(out: Set<string>, raw: unknown): string | null {
  const dir = normalizeRecordedDir(raw);
  if (!dir) return null;
  if (!out.has(dir)) {
    if (out.size >= MAX_RECORDED_DIRS_PER_SESSION) return null;
    out.add(dir);
  }
  return dir;
}

function ensurePrimaryDirInSet(out: Set<string>, primaryDir: string | null): void {
  if (!primaryDir || out.has(primaryDir)) return;
  if (out.size >= MAX_RECORDED_DIRS_PER_SESSION) {
    let last: string | undefined;
    for (const item of out) last = item;
    if (last !== undefined) out.delete(last);
  }
  out.add(primaryDir);
}

function sanitizeModelName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= MAX_MODEL_LENGTH) return trimmed;
  // Slice by Unicode code point to avoid splitting surrogate pairs.
  const chars = Array.from(trimmed);
  return chars.length > MAX_MODEL_LENGTH ? chars.slice(0, MAX_MODEL_LENGTH).join('') : trimmed;
}

function canonicalDirVariants(dirPath: string, env?: NodeJS.ProcessEnv): Set<string> {
  const out = new Set<string>();
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.length > MAX_DIR_PATH_LENGTH) return out;
  const resolved = resolve(expandTilde(trimmed, env));
  out.add(normalizePath(resolved));
  try {
    out.add(normalizePath(realpathSync(resolved)));
  } catch {
    /* path may not exist on host */
  }
  return out;
}

function matchesCanonicalDirVariants(
  recorded: string,
  requestedVariants: ReadonlySet<string>,
  env?: NodeJS.ProcessEnv,
  realpathMemo?: Map<string, string | null>,
): boolean {
  if (requestedVariants.size === 0) return false;
  const trimmed = normalizeRecordedDir(recorded);
  if (!trimmed) return false;
  const resolved = resolve(expandTilde(trimmed, env));
  const normalizedResolved = normalizePath(resolved);
  // Pure-string fast path avoids blocking realpathSync when lexical/precomputed
  // realpath variants already match.
  if (requestedVariants.has(normalizedResolved)) return true;

  if (realpathMemo && realpathMemo.has(resolved)) {
    const cachedReal = realpathMemo.get(resolved);
    return cachedReal !== null && cachedReal !== undefined && requestedVariants.has(cachedReal);
  }

  let normalizedReal: string | null = null;
  try {
    normalizedReal = normalizePath(realpathSync(resolved));
  } catch {
    normalizedReal = null;
  }
  realpathMemo?.set(resolved, normalizedReal);
  return normalizedReal !== null && requestedVariants.has(normalizedReal);
}

function projectSlugVariants(workingDir: string, env?: NodeJS.ProcessEnv): string[] {
  const trimmed = workingDir.trim();
  if (!trimmed || trimmed.length > MAX_DIR_PATH_LENGTH) return [];
  const slugs = new Set<string>();
  const add = (dir: string): void => {
    const slug = qoderProjectSlug(dir);
    if (isValidProjectDirName(slug)) slugs.add(slug);
  };
  add(trimmed);
  const expanded = expandTilde(trimmed, env);
  add(expanded);
  const resolved = resolve(expanded);
  add(resolved);
  try {
    add(realpathSync(resolved));
  } catch {
    /* path may not exist on host */
  }
  return [...slugs];
}

function resolveEffectiveConfigDir(
  configDir?: string,
  env?: NodeJS.ProcessEnv,
): string {
  const explicit = configDir?.trim();
  if (explicit) {
    return resolve(expandTilde(explicit, env));
  }
  return resolveQoderConfigDir(env);
}

type DirParentInfo =
  | { readonly kind: 'dir'; readonly dev: bigint; readonly ino: bigint }
  | { readonly kind: 'missing' | 'symlink' | 'not_dir' | 'error' };

interface DeviceInode {
  readonly dev: bigint;
  readonly ino: bigint;
}

type ContainmentCheckResult = 'ok' | 'invalid' | 'inconclusive';

function verifyDirParentSync(dirPath: string): DirParentInfo {
  try {
    const st = lstatSync(dirPath, { bigint: true });
    if (st.isSymbolicLink()) return { kind: 'symlink' };
    if (!st.isDirectory()) return { kind: 'not_dir' };
    return { kind: 'dir', dev: st.dev, ino: st.ino };
  } catch (err) {
    return { kind: isMissingFsError(err) ? 'missing' : 'error' };
  }
}

async function verifyDirParentAsync(dirPath: string): Promise<DirParentInfo> {
  try {
    const st = await fs.lstat(dirPath, { bigint: true });
    if (st.isSymbolicLink()) return { kind: 'symlink' };
    if (!st.isDirectory()) return { kind: 'not_dir' };
    return { kind: 'dir', dev: st.dev, ino: st.ino };
  } catch (err) {
    return { kind: isMissingFsError(err) ? 'missing' : 'error' };
  }
}

async function isRealDirectoryAsync(dirPath: string): Promise<boolean> {
  return (await verifyDirParentAsync(dirPath)).kind === 'dir';
}

/** Verify post-open / pre-cache containment: projectsRoot, projectDir, and filePath
 *  must remain non-symlinks with unchanged (dev, ino) and realpath(filePath) must stay
 *  strictly anchored inside realpath(projectsRoot)/<projectSlug>/<filename>. */
function verifyOpenedFileContainmentSync(
  projectsRoot: string,
  projectDir: string,
  filePath: string,
  expectedRoot: DeviceInode,
  expectedDir: DeviceInode,
  expectedFile: DeviceInode,
): ContainmentCheckResult {
  const rootNow = verifyDirParentSync(projectsRoot);
  if (rootNow.kind === 'error') return 'inconclusive';
  if (
    rootNow.kind !== 'dir'
    || rootNow.dev !== expectedRoot.dev
    || rootNow.ino !== expectedRoot.ino
  ) {
    return 'invalid';
  }

  const dirNow = verifyDirParentSync(projectDir);
  if (dirNow.kind === 'error') return 'inconclusive';
  if (
    dirNow.kind !== 'dir'
    || dirNow.dev !== expectedDir.dev
    || dirNow.ino !== expectedDir.ino
  ) {
    return 'invalid';
  }

  let fileNow: BigIntStats;
  try {
    fileNow = lstatSync(filePath, { bigint: true });
  } catch (err) {
    return isNonRegularOrMissingFsError(err) ? 'invalid' : 'inconclusive';
  }
  if (
    fileNow.isSymbolicLink()
    || !fileNow.isFile()
    || fileNow.dev !== expectedFile.dev
    || fileNow.ino !== expectedFile.ino
  ) {
    return 'invalid';
  }

  let realRoot: string;
  let realFile: string;
  try {
    realRoot = realpathSync(projectsRoot);
    realFile = realpathSync(filePath);
  } catch (err) {
    return isNonRegularOrMissingFsError(err) ? 'invalid' : 'inconclusive';
  }

  const expectedRealPath = join(realRoot, basename(projectDir), basename(filePath));
  if (normalizePath(realFile) !== normalizePath(expectedRealPath)) {
    return 'invalid';
  }
  return 'ok';
}

async function verifyOpenedFileContainmentAsync(
  projectsRoot: string,
  projectDir: string,
  filePath: string,
  expectedRoot: DeviceInode,
  expectedDir: DeviceInode,
  expectedFile: DeviceInode,
): Promise<ContainmentCheckResult> {
  const rootNow = await verifyDirParentAsync(projectsRoot);
  if (rootNow.kind === 'error') return 'inconclusive';
  if (
    rootNow.kind !== 'dir'
    || rootNow.dev !== expectedRoot.dev
    || rootNow.ino !== expectedRoot.ino
  ) {
    return 'invalid';
  }

  const dirNow = await verifyDirParentAsync(projectDir);
  if (dirNow.kind === 'error') return 'inconclusive';
  if (
    dirNow.kind !== 'dir'
    || dirNow.dev !== expectedDir.dev
    || dirNow.ino !== expectedDir.ino
  ) {
    return 'invalid';
  }

  let fileNow: BigIntStats;
  try {
    fileNow = await fs.lstat(filePath, { bigint: true });
  } catch (err) {
    return isNonRegularOrMissingFsError(err) ? 'invalid' : 'inconclusive';
  }
  if (
    fileNow.isSymbolicLink()
    || !fileNow.isFile()
    || fileNow.dev !== expectedFile.dev
    || fileNow.ino !== expectedFile.ino
  ) {
    return 'invalid';
  }

  let realRoot: string;
  let realFile: string;
  try {
    realRoot = await fs.realpath(projectsRoot);
    realFile = await fs.realpath(filePath);
  } catch (err) {
    return isNonRegularOrMissingFsError(err) ? 'invalid' : 'inconclusive';
  }

  const expectedRealPath = join(realRoot, basename(projectDir), basename(filePath));
  if (normalizePath(realFile) !== normalizePath(expectedRealPath)) {
    return 'invalid';
  }
  return 'ok';
}

type RegularFileProbeSync =
  | { kind: 'ok'; size: number; mtimeMs: number }
  | { kind: 'absent_or_invalid' }
  | { kind: 'inconclusive' };

/** Symlink-safe regular file verification using lstat + O_NOFOLLOW|O_NONBLOCK open +
 *  fstat (dev, ino) match + realpath parent-directory containment verification. */
function probeRegularFileSync(filePath: string): RegularFileProbeSync {
  const projectDir = dirname(filePath);
  const projectsRoot = dirname(projectDir);
  const rootDir = verifyDirParentSync(projectsRoot);
  const projDir = verifyDirParentSync(projectDir);
  if (rootDir.kind === 'error' || projDir.kind === 'error') return { kind: 'inconclusive' };
  if (rootDir.kind !== 'dir' || projDir.kind !== 'dir') return { kind: 'absent_or_invalid' };

  let fd: number | undefined;
  try {
    const lst = lstatSync(filePath, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isFile()) return { kind: 'absent_or_invalid' };
    fd = openSync(filePath, openNoFollowFlags());
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== lst.dev || st.ino !== lst.ino) {
      return { kind: 'absent_or_invalid' };
    }
    const fileSize = Number(st.size);
    if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
      return { kind: 'absent_or_invalid' };
    }
    const containment = verifyOpenedFileContainmentSync(
      projectsRoot,
      projectDir,
      filePath,
      rootDir,
      projDir,
      st,
    );
    if (containment === 'inconclusive') return { kind: 'inconclusive' };
    if (containment !== 'ok') return { kind: 'absent_or_invalid' };
    return { kind: 'ok', size: fileSize, mtimeMs: bigintMtimeMs(st.mtimeNs) };
  } catch (err) {
    if (isNonRegularOrMissingFsError(err)) return { kind: 'absent_or_invalid' };
    return { kind: 'inconclusive' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// ─── Public Path & Validation Utilities ──────────────────────────────────────

/** Resolve Qoder's config root: `env.QODER_CONFIG_DIR` when non-empty, else `~/.qoder`. */
export function resolveQoderConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.QODER_CONFIG_DIR?.trim();
  if (configured) {
    return resolve(expandTilde(configured, env));
  }
  return join(resolveHome(env), '.qoder');
}

/** Encode a working directory into Qoder's `<configDir>/projects/<slug>` directory name
 *  (matching `qodercli 1.1.103`: replaces `/[^a-zA-Z0-9-]/g` with `'-'`). */
export function qoderProjectSlug(workingDir: string): string {
  const trimmed = workingDir.trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/[\\/]+$/, '');
  const normalized = stripped.length > 0 ? stripped : '/';
  return normalized.replace(/[^a-zA-Z0-9-]/g, '-');
}

/** Strict safe session ID check (UUID or `[a-zA-Z0-9_-]{1,128}`).
 *  Rejects path traversal (`..`, `/`, `\`, NUL) and whitespace. */
export function isValidQoderSessionId(id: string): boolean {
  return typeof id === 'string' && QODER_SESSION_ID_RE.test(id);
}

// ─── Sync Head/Tail JSONL Reading (for Resume Preflight CWD Verification) ────

function readRangeSync(fd: number, position: number, length: number): Buffer {
  if (!Number.isSafeInteger(length) || length <= 0) return Buffer.alloc(0);
  const clampedLength = Math.min(length, MAX_SLICE_READ_BYTES);
  const buf = Buffer.allocUnsafe(clampedLength);
  let total = 0;
  let pos = position;
  while (total < clampedLength) {
    const bytesRead = readSync(fd, buf, total, clampedLength - total, pos);
    if (bytesRead <= 0) break;
    total += bytesRead;
    pos += bytesRead;
  }
  return total === clampedLength ? buf : buf.subarray(0, total);
}

function splitHeadSliceLines(buf: Buffer, truncated: boolean): string[] {
  if (buf.length === 0) return [];
  if (!truncated) {
    return buf.toString('utf8').split(/\r?\n/);
  }
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl <= 0) return [];
  return buf.subarray(0, lastNl).toString('utf8').split(/\r?\n/);
}

function splitTailSliceLines(bufWithLeadingByte: Buffer, hasLeadingByte: boolean): string[] {
  if (bufWithLeadingByte.length === 0) return [];
  if (!hasLeadingByte) {
    return bufWithLeadingByte.toString('utf8').split(/\r?\n/);
  }
  // bufWithLeadingByte[0] is the byte immediately preceding the tail window.
  // If it is '\n', the tail window starts on a complete line boundary.
  if (bufWithLeadingByte[0] === 0x0a) {
    return bufWithLeadingByte.subarray(1).toString('utf8').split(/\r?\n/);
  }
  const firstNl = bufWithLeadingByte.indexOf(0x0a, 1);
  if (firstNl === -1 || firstNl + 1 >= bufWithLeadingByte.length) return [];
  return bufWithLeadingByte.subarray(firstNl + 1).toString('utf8').split(/\r?\n/);
}

/** Boundary-aware tail split for the async discovery path. In addition to the
 *  complete lines, reports `frontCutSpan`: the buffer index of the cut front
 *  line's terminating newline (0 when the window starts on a line boundary).
 *  A large span means the default tail window is dominated by one oversized
 *  line even though a few small trailing records may parse. */
function splitTailWindow(
  bufWithLeadingByte: Buffer,
  hasLeadingByte: boolean,
): { lines: string[]; frontCutSpan: number } {
  if (bufWithLeadingByte.length === 0) return { lines: [], frontCutSpan: 0 };
  if (!hasLeadingByte) {
    return {
      lines: bufWithLeadingByte.toString('utf8').split(/\r?\n/),
      frontCutSpan: 0,
    };
  }
  if (bufWithLeadingByte[0] === 0x0a) {
    return {
      lines: bufWithLeadingByte.subarray(1).toString('utf8').split(/\r?\n/),
      frontCutSpan: 0,
    };
  }
  const firstNl = bufWithLeadingByte.indexOf(0x0a, 1);
  if (firstNl === -1 || firstNl + 1 >= bufWithLeadingByte.length) {
    return { lines: [], frontCutSpan: bufWithLeadingByte.length };
  }
  return {
    lines: bufWithLeadingByte.subarray(firstNl + 1).toString('utf8').split(/\r?\n/),
    frontCutSpan: firstNl,
  };
}

function extractRecordedDirsFromRecord(
  rec: Record<string, unknown>,
  out: Set<string>,
): string | null {
  if (rec.isSidechain === true) return null;
  if (rec.type === 'workspace-directories' && Array.isArray(rec.directories)) {
    for (const entry of rec.directories) {
      addBoundedRecordedDir(out, entry);
    }
  }
  const cwd = normalizeRecordedDir(rec.cwd);
  if (cwd) {
    addBoundedRecordedDir(out, cwd);
  }
  return cwd;
}

type SyncJsonlResumeInspection =
  | { kind: 'match'; size: number; mtimeMs: number }
  | { kind: 'valid_no_dirs'; size: number; mtimeMs: number }
  | { kind: 'mismatch'; size: number; mtimeMs: number }
  | { kind: 'invalid'; unsafe?: true }
  | { kind: 'inconclusive' };

function evaluateSyncResumeSummary(
  summary: CachedSyncResumeSummary,
  requestedVariants?: ReadonlySet<string>,
  env?: NodeJS.ProcessEnv,
  realpathMemo?: Map<string, string | null>,
): SyncJsonlResumeInspection {
  if (!summary.hasValidRecords) {
    // A truncated huge file whose head/tail landed inside oversized lines stays conservative.
    return summary.truncated ? { kind: 'inconclusive' } : { kind: 'invalid' };
  }

  if (requestedVariants === undefined) {
    return { kind: 'match', size: summary.size, mtimeMs: summary.mtimeMs };
  }

  if (summary.recordedDirs.length > 0) {
    for (const dir of summary.recordedDirs) {
      if (matchesCanonicalDirVariants(dir, requestedVariants, env, realpathMemo)) {
        return { kind: 'match', size: summary.size, mtimeMs: summary.mtimeMs };
      }
    }
    // For a truncated file the head/tail reads are samples only: the matching
    // cwd may sit in the unread middle. A sampled non-match is not proof of
    // mismatch — report inconclusive so the tri-state preflight yields undefined
    // and the caller keeps the resume target instead of dropping the id as false.
    if (summary.truncated) {
      return { kind: 'inconclusive' };
    }
    return { kind: 'mismatch', size: summary.size, mtimeMs: summary.mtimeMs };
  }

  return summary.truncated
    ? { kind: 'inconclusive' }
    : { kind: 'valid_no_dirs', size: summary.size, mtimeMs: summary.mtimeMs };
}

function inspectJsonlForResumeSync(
  filePath: string,
  workingDir?: string,
  env?: NodeJS.ProcessEnv,
  precomputedRequestedVariants?: ReadonlySet<string>,
  realpathMemo?: Map<string, string | null>,
): SyncJsonlResumeInspection {
  const requestedVariants =
    precomputedRequestedVariants
    ?? (workingDir ? canonicalDirVariants(workingDir, env) : undefined);
  const cacheKey = resolve(filePath);
  const projectDir = dirname(filePath);
  const projectsRoot = dirname(projectDir);
  const rootBefore = verifyDirParentSync(projectsRoot);
  const dirBefore = verifyDirParentSync(projectDir);
  if (rootBefore.kind === 'error' || dirBefore.kind === 'error') return { kind: 'inconclusive' };
  if (rootBefore.kind !== 'dir' || dirBefore.kind !== 'dir') {
    resumeInspectCache.delete(cacheKey);
    return { kind: 'invalid', unsafe: true };
  }

  let lst: BigIntStats;
  try {
    lst = lstatSync(filePath, { bigint: true });
  } catch (err) {
    if (isNonRegularOrMissingFsError(err)) {
      resumeInspectCache.delete(cacheKey);
      return { kind: 'invalid', unsafe: true };
    }
    return { kind: 'inconclusive' };
  }

  if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0n) {
    resumeInspectCache.delete(cacheKey);
    return { kind: 'invalid', unsafe: true };
  }

  const lstatSig = fileStatSignature(lst);
  const cached = resumeInspectCache.get(cacheKey);
  if (cached && sameFileStatSignature(cached.sig, lstatSig)) {
    const cacheContainment = verifyOpenedFileContainmentSync(
      projectsRoot,
      projectDir,
      filePath,
      rootBefore,
      dirBefore,
      lst,
    );
    if (cacheContainment === 'inconclusive') return { kind: 'inconclusive' };
    if (cacheContainment !== 'ok') {
      resumeInspectCache.delete(cacheKey);
      return { kind: 'invalid', unsafe: true };
    }
    touchCacheEntry(resumeInspectCache, cacheKey, cached);
    resumeCacheHits += 1;
    return evaluateSyncResumeSummary(cached.summary, requestedVariants, env, realpathMemo);
  }

  resumeCacheMisses += 1;
  let fd: number | undefined;
  try {
    fd = openSync(filePath, openNoFollowFlags());
    const stBefore = fstatSync(fd, { bigint: true });
    if (
      !stBefore.isFile()
      || stBefore.size <= 0n
      || stBefore.dev !== lst.dev
      || stBefore.ino !== lst.ino
    ) {
      resumeInspectCache.delete(cacheKey);
      return { kind: 'invalid', unsafe: true };
    }
    const fileSize = Number(stBefore.size);
    if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
      resumeInspectCache.delete(cacheKey);
      return { kind: 'invalid', unsafe: true };
    }

    const preContainment = verifyOpenedFileContainmentSync(
      projectsRoot,
      projectDir,
      filePath,
      rootBefore,
      dirBefore,
      stBefore,
    );
    if (preContainment === 'inconclusive') {
      resumeInspectCache.delete(cacheKey);
      return { kind: 'inconclusive' };
    }
    if (preContainment !== 'ok') {
      resumeInspectCache.delete(cacheKey);
      return { kind: 'invalid', unsafe: true };
    }

    let validRecordCount = 0;
    let primaryCwd: string | null = null;
    const recordedDirs = new Set<string>();
    const collectLines = (lines: string[]): void => {
      for (const raw of lines) {
        const rec = parseJsonRecord(raw);
        if (!rec) continue;
        validRecordCount += 1;
        const cwdCandidate = extractRecordedDirsFromRecord(rec, recordedDirs);
        if (!primaryCwd && cwdCandidate) {
          primaryCwd = cwdCandidate;
        }
      }
    };

    const truncated = fileSize > SYNC_CWD_FULL_READ_BYTES;
    if (!truncated) {
      const fullBuf = readRangeSync(fd, 0, fileSize);
      collectLines(splitHeadSliceLines(fullBuf, false));
    } else {
      const headBuf = readRangeSync(fd, 0, SYNC_CWD_HEAD_BYTES);
      collectLines(splitHeadSliceLines(headBuf, true));
      const tailStart = Math.max(0, fileSize - SYNC_CWD_TAIL_BYTES);
      const hasLead = tailStart > 0;
      const tailBuf = readRangeSync(
        fd,
        hasLead ? tailStart - 1 : 0,
        SYNC_CWD_TAIL_BYTES + (hasLead ? 1 : 0),
      );
      collectLines(splitTailSliceLines(tailBuf, hasLead));
    }

    ensurePrimaryDirInSet(recordedDirs, primaryCwd);

    if (qoderSessionsReadHookForTest) {
      qoderSessionsReadHookForTest('resume', filePath);
    }

    const stAfter = fstatSync(fd, { bigint: true });
    if (!stAfter.isFile() || stAfter.dev !== stBefore.dev || stAfter.ino !== stBefore.ino) {
      resumeInspectCache.delete(cacheKey);
      return { kind: 'invalid', unsafe: true };
    }

    const postContainment = verifyOpenedFileContainmentSync(
      projectsRoot,
      projectDir,
      filePath,
      rootBefore,
      dirBefore,
      stAfter,
    );
    if (postContainment === 'inconclusive') {
      resumeInspectCache.delete(cacheKey);
      return { kind: 'inconclusive' };
    }
    if (postContainment !== 'ok') {
      resumeInspectCache.delete(cacheKey);
      return { kind: 'invalid', unsafe: true };
    }

    const sigBefore = fileStatSignature(stBefore);
    const sigAfter = fileStatSignature(stAfter);
    const summary: CachedSyncResumeSummary = {
      hasValidRecords: validRecordCount > 0,
      truncated,
      recordedDirs: Object.freeze([...recordedDirs]),
      size: fileSize,
      mtimeMs: bigintMtimeMs(stBefore.mtimeNs),
    };
    if (sameFileStatSignature(sigBefore, sigAfter)) {
      setBoundedCacheEntry(resumeInspectCache, RESUME_INSPECT_CACHE_MAX_ENTRIES, cacheKey, {
        sig: sigAfter,
        summary,
      });
    } else {
      resumeInspectCache.delete(cacheKey);
    }

    return evaluateSyncResumeSummary(summary, requestedVariants, env, realpathMemo);
  } catch (err) {
    resumeInspectCache.delete(cacheKey);
    if (isNonRegularOrMissingFsError(err)) return { kind: 'invalid', unsafe: true };
    return { kind: 'inconclusive' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// ─── Transcript Locator & Resume Preflight ───────────────────────────────────

/** Locate `<configDir>/projects/<projectSlug>/<sessionId>.jsonl` for a Qoder session.
 *  Checks direct `workingDir` slug + canonical `realpathSync(workingDir)` slug first,
 *  then falls back to a bounded scan across `<configDir>/projects/*`.
 *  Symlink-safe: rejects symlinked `projects/`, symlinked project dirs, and symlinked or
 *  non-regular `.jsonl` targets. */
export function findQoderSessionJsonlPath(
  sessionId: string,
  workingDir?: string,
  configDir?: string,
  env?: NodeJS.ProcessEnv,
): string | null {
  if (!isValidQoderSessionId(sessionId)) return null;

  const effectiveEnv = env ?? process.env;
  const effectiveConfigDir = resolveEffectiveConfigDir(configDir, effectiveEnv);
  const projectsRoot = join(effectiveConfigDir, 'projects');
  if (verifyDirParentSync(projectsRoot).kind !== 'dir') return null;

  const filename = `${sessionId}.jsonl`;
  const requestedCwd = workingDir?.trim() || undefined;
  const requestedVariants = requestedCwd
    ? canonicalDirVariants(requestedCwd, effectiveEnv)
    : undefined;
  const realpathMemo = requestedVariants ? new Map<string, string | null>() : undefined;
  const checkedSlugs = new Set<string>();
  let best: { path: string; cwdMatch: boolean; nonEmpty: boolean; mtimeMs: number } | null = null;

  const considerBest = (
    path: string,
    cwdMatch: boolean,
    nonEmpty: boolean,
    mtimeMs: number,
  ): void => {
    if (
      !best
      || (cwdMatch && !best.cwdMatch)
      || (cwdMatch === best.cwdMatch && (
        (nonEmpty && !best.nonEmpty)
        || (nonEmpty === best.nonEmpty && (
          mtimeMs > best.mtimeMs
          || (mtimeMs === best.mtimeMs && path < best.path)
        ))
      ))
    ) {
      best = { path, cwdMatch, nonEmpty, mtimeMs };
    }
  };

  if (requestedCwd) {
    for (const slug of projectSlugVariants(requestedCwd, effectiveEnv)) {
      checkedSlugs.add(slug);
      const candidate = join(projectsRoot, slug, filename);
      const probe = probeRegularFileSync(candidate);
      if (probe.kind !== 'ok') continue;
      if (probe.size > 0) {
        const inspected = inspectJsonlForResumeSync(
          candidate,
          requestedCwd,
          effectiveEnv,
          requestedVariants,
          realpathMemo,
        );
        if (inspected.kind === 'invalid' && inspected.unsafe) continue;
        // Only a verified cwd match is a cwd proof. A dir-less valid transcript
        // (valid_no_dirs) stays a loose candidate ranked below verified matches and
        // is still returned as a fallback when no better copy exists.
        const directMatch = inspected.kind === 'match';
        considerBest(candidate, directMatch, true, probe.mtimeMs);
      } else {
        considerBest(candidate, false, false, probe.mtimeMs);
      }
    }
    if (best !== null && (best as { cwdMatch: boolean; path: string }).cwdMatch) {
      return (best as { path: string }).path;
    }
  }

  let entries;
  try {
    entries = readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return best ? (best as { path: string }).path : null;
  }

  let scanned = 0;

  for (const entry of entries) {
    if (scanned >= MAX_SYNC_PROJECT_DIRS_SCAN) break;
    // Dirent.isDirectory() returns false for symlinks.
    if (!entry.isDirectory() || !isValidProjectDirName(entry.name)) continue;
    if (checkedSlugs.has(entry.name)) continue;
    scanned += 1;

    const candidate = join(projectsRoot, entry.name, filename);
    const probe = probeRegularFileSync(candidate);
    if (probe.kind !== 'ok') continue;

    const nonEmpty = probe.size > 0;
    let cwdMatch = false;
    if (requestedCwd && nonEmpty) {
      const inspected = inspectJsonlForResumeSync(
        candidate,
        requestedCwd,
        effectiveEnv,
        requestedVariants,
        realpathMemo,
      );
      if (inspected.kind === 'invalid' && inspected.unsafe) continue;
      cwdMatch = inspected.kind === 'match';
    }
    considerBest(candidate, cwdMatch, nonEmpty, probe.mtimeMs);
  }

  return best ? (best as { path: string }).path : null;
}

export interface QoderResumeTargetParams {
  sessionId?: string;
  cliSessionId?: string;
  workingDir?: string;
  configDir?: string;
  /** Optional alias for `configDir` (mirrors `CliAdapter.checkResumeTargetExists`). */
  dataDir?: string;
  scratchMode?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** Synchronous, conservative Tier-1 preflight check for Qoder resume targets.
 *  - `undefined`: scratch mode (COW overlay paths differ from host), missing session ID,
 *    or inconclusive filesystem/parse error (permission error, symlinked `projects/` root,
 *    or oversized lines exceeding bounded sync slices).
 *  - `true`: regular non-empty valid JSONL `<sessionId>.jsonl` exists and (when `workingDir`
 *    is provided) matches via verified project slug or recorded `workspace-directories`/`user.cwd`.
 *  - `false`: invalid session ID or provably absent/empty/corrupt/mismatched target. */
export function qoderResumeTargetExists(params: QoderResumeTargetParams): boolean | undefined {
  if (params.scratchMode) return undefined;

  const candidateId =
    params.cliSessionId !== undefined && params.cliSessionId.trim().length > 0
      ? params.cliSessionId
      : params.sessionId !== undefined && params.sessionId.trim().length > 0
        ? params.sessionId
        : undefined;

  if (candidateId === undefined) {
    return undefined;
  }
  if (!isValidQoderSessionId(candidateId)) {
    return false;
  }

  const effectiveEnv = params.env ?? process.env;
  const effectiveConfigDir = resolveEffectiveConfigDir(
    params.configDir?.trim() || params.dataDir?.trim(),
    effectiveEnv,
  );
  const projectsRoot = join(effectiveConfigDir, 'projects');

  const rootKind = verifyDirParentSync(projectsRoot).kind;
  if (rootKind === 'missing' || rootKind === 'not_dir') return false;
  if (rootKind === 'symlink' || rootKind === 'error') return undefined;

  const filename = `${candidateId}.jsonl`;
  const requestedCwd = params.workingDir?.trim() || undefined;
  const requestedVariants = requestedCwd
    ? canonicalDirVariants(requestedCwd, effectiveEnv)
    : undefined;
  const realpathMemo = requestedVariants ? new Map<string, string | null>() : undefined;
  const checkedSlugs = new Set<string>();
  let sawInconclusive = false;

  // Direct fast-path via raw + canonical workingDir slugs, still validating JSONL & recorded dirs
  // so lossy slug collisions (e.g. /tmp/foo_bar vs /tmp/foo/bar) and corrupt files cannot slip through.
  if (requestedCwd) {
    for (const slug of projectSlugVariants(requestedCwd, effectiveEnv)) {
      checkedSlugs.add(slug);
      const candidate = join(projectsRoot, slug, filename);
      const inspected = inspectJsonlForResumeSync(
        candidate,
        requestedCwd,
        effectiveEnv,
        requestedVariants,
        realpathMemo,
      );
      if (inspected.kind === 'match' || inspected.kind === 'valid_no_dirs') {
        return true;
      }
      if (inspected.kind === 'inconclusive') {
        sawInconclusive = true;
      }
    }
  }

  let entries;
  try {
    entries = readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }

  let scanned = 0;
  let hitScanCap = false;

  for (const entry of entries) {
    if (scanned >= MAX_SYNC_PROJECT_DIRS_SCAN) {
      hitScanCap = true;
      break;
    }
    if (!entry.isDirectory() || !isValidProjectDirName(entry.name)) continue;
    if (checkedSlugs.has(entry.name)) continue;
    scanned += 1;

    const candidate = join(projectsRoot, entry.name, filename);
    const inspected = inspectJsonlForResumeSync(
      candidate,
      requestedCwd,
      effectiveEnv,
      requestedVariants,
      realpathMemo,
    );
    if (inspected.kind === 'match') return true;
    if (inspected.kind === 'inconclusive') sawInconclusive = true;
  }

  return sawInconclusive || hitScanCap ? undefined : false;
}

// ─── `/adopt` Session Discovery ──────────────────────────────────────────────

export interface DiscoverQoderSessionsOptions {
  configDir?: string;
  workingDir?: string;
  targetId?: string;
  limit?: number;
  exclude?: ReadonlySet<string>;
  env?: NodeJS.ProcessEnv;
}

export interface QoderResumableSession extends ResumableSession {
  /** Latest model recorded in `runtime-config` or `assistant.message.model`, if any. */
  model?: string;
}

interface RawJsonlCandidate {
  sessionId: string;
  projectSlug: string;
  filePath: string;
  mtimeMs: number;
  directSlugMatch: boolean;
}

interface ParsedQoderTranscript {
  session: QoderResumableSession;
  directSlugMatch: boolean;
  filePath: string;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        results[index] = await worker(items[index]!);
      }
    }),
  );
  return results;
}

async function readRangeAsync(
  handle: fs.FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  if (!Number.isSafeInteger(length) || length <= 0) return Buffer.alloc(0);
  const clampedLength = Math.min(length, MAX_SLICE_READ_BYTES);
  const buf = Buffer.allocUnsafe(clampedLength);
  let total = 0;
  let pos = position;
  while (total < clampedLength) {
    const { bytesRead } = await handle.read(buf, total, clampedLength - total, pos);
    if (bytesRead <= 0) break;
    total += bytesRead;
    pos += bytesRead;
  }
  return total === clampedLength ? buf : buf.subarray(0, total);
}

function extractUserMessageText(message: unknown): string | null {
  if (!isRecord(message)) return null;
  if (message.role !== undefined && message.role !== 'user') return null;

  let text: string | null = null;
  if (typeof message.content === 'string') {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const item of message.content) {
      if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
        const trimmedPart = item.text.trim();
        if (trimmedPart) parts.push(trimmedPart);
      }
    }
    if (parts.length > 0) text = parts.join('\n');
  }

  const trimmed = text?.trim();
  return trimmed || null;
}

function cleanUserPromptForTitle(raw: string): string | null {
  if (raw.startsWith('<command-') || raw.startsWith('<local-command')) return null;
  const cleaned = stripBotmuxDisplayBlocks(raw).trim();
  return cleaned || null;
}

function materializeDiscoverCandidate(
  summary: CachedDiscoverSummary,
  candidate: RawJsonlCandidate,
  requestedVariants?: ReadonlySet<string>,
  env?: NodeJS.ProcessEnv,
  realpathMemo?: Map<string, string | null>,
): ParsedQoderTranscript | null {
  if (summary.kind !== 'valid') return null;

  // Always verify recordedDirs when workingDir is specified: qoderProjectSlug is lossy
  // (e.g. /tmp/foo_bar and /tmp/foo/bar collide), so directSlugMatch is never proof of cwd match.
  if (requestedVariants !== undefined) {
    let matched = false;
    for (const dir of summary.recordedDirs) {
      if (matchesCanonicalDirVariants(dir, requestedVariants, env, realpathMemo)) {
        matched = true;
        break;
      }
    }
    if (!matched) return null;
  }

  // Always return a fresh session object so callers mutating the result cannot
  // corrupt the cached summary.
  const session: QoderResumableSession = {
    cliSessionId: candidate.sessionId,
    cwd: summary.cwd,
    title: summary.title,
    lastActivityAt: summary.lastActivityAt,
    ...(summary.model ? { model: summary.model } : {}),
  };

  return {
    session,
    directSlugMatch: candidate.directSlugMatch,
    filePath: candidate.filePath,
  };
}

async function inspectQoderJsonlCandidate(
  candidate: RawJsonlCandidate,
  requestedVariants?: ReadonlySet<string>,
  env?: NodeJS.ProcessEnv,
  realpathMemo?: Map<string, string | null>,
): Promise<ParsedQoderTranscript | null> {
  const cacheKey = resolve(candidate.filePath);
  const projectDir = dirname(candidate.filePath);
  const projectsRoot = dirname(projectDir);
  const rootBefore = await verifyDirParentAsync(projectsRoot);
  const dirBefore = await verifyDirParentAsync(projectDir);
  if (rootBefore.kind !== 'dir' || dirBefore.kind !== 'dir') {
    discoverMetaCache.delete(cacheKey);
    return null;
  }

  // Symlink-safe lstat pre-check BEFORE ever consulting the cache: replacing a
  // previously cached regular file with a symlink, FIFO, dir, empty file, or
  // deleting it immediately evicts the stale entry and fails closed.
  let lst: BigIntStats;
  try {
    lst = await fs.lstat(candidate.filePath, { bigint: true });
  } catch {
    discoverMetaCache.delete(cacheKey);
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0n) {
    discoverMetaCache.delete(cacheKey);
    return null;
  }

  const lstatSig = fileStatSignature(lst);
  const cached = discoverMetaCache.get(cacheKey);
  if (cached && sameFileStatSignature(cached.sig, lstatSig)) {
    const cacheContainment = await verifyOpenedFileContainmentAsync(
      projectsRoot,
      projectDir,
      candidate.filePath,
      rootBefore,
      dirBefore,
      lst,
    );
    if (cacheContainment !== 'ok') {
      discoverMetaCache.delete(cacheKey);
      return null;
    }
    touchCacheEntry(discoverMetaCache, cacheKey, cached);
    discoverCacheHits += 1;
    return materializeDiscoverCandidate(
      cached.summary,
      candidate,
      requestedVariants,
      env,
      realpathMemo,
    );
  }

  discoverCacheMisses += 1;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(candidate.filePath, openNoFollowFlags());
    const stBefore = await handle.stat({ bigint: true });
    if (
      !stBefore.isFile()
      || stBefore.size <= 0n
      || stBefore.dev !== lst.dev
      || stBefore.ino !== lst.ino
    ) {
      discoverMetaCache.delete(cacheKey);
      return null;
    }
    const fileSize = Number(stBefore.size);
    if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
      discoverMetaCache.delete(cacheKey);
      return null;
    }

    const preContainment = await verifyOpenedFileContainmentAsync(
      projectsRoot,
      projectDir,
      candidate.filePath,
      rootBefore,
      dirBefore,
      stBefore,
    );
    if (preContainment !== 'ok') {
      discoverMetaCache.delete(cacheKey);
      return null;
    }

    let validRecordCount = 0;
    let userCwd: string | null = null;
    let firstWorkspaceDir: string | null = null;
    const recordedDirs = new Set<string>();
    let customTitle = '';
    let aiTitle = '';
    let firstUserPrompt = '';
    let botmuxOrigin = false;
    let model: string | undefined;
    let maxTimestampMs: number | null = null;

    const processRecord = (rec: Record<string, unknown>): void => {
      validRecordCount += 1;

      const ts = parseTimestampMs(rec.timestamp);
      if (ts !== null && (maxTimestampMs === null || ts > maxTimestampMs)) {
        maxTimestampMs = ts;
      }

      if (rec.isSidechain === true) return;

      if (rec.type === 'workspace-directories' && Array.isArray(rec.directories)) {
        for (const dir of rec.directories) {
          const trimmedDir = addBoundedRecordedDir(recordedDirs, dir);
          if (trimmedDir && !firstWorkspaceDir && isAbsolute(trimmedDir)) {
            firstWorkspaceDir = trimmedDir;
          }
        }
      }

      const trimmedCwd = normalizeRecordedDir(rec.cwd);
      if (trimmedCwd) {
        addBoundedRecordedDir(recordedDirs, trimmedCwd);
        if (!userCwd && isAbsolute(trimmedCwd)) {
          userCwd = trimmedCwd;
        }
      }

      if (rec.type === 'runtime-config') {
        const sanitizedModel = sanitizeModelName(rec.model);
        if (sanitizedModel) model = sanitizedModel;
      } else if (rec.type === 'assistant' && isRecord(rec.message)) {
        const sanitizedModel = sanitizeModelName(rec.message.model);
        if (sanitizedModel) model = sanitizedModel;
      }

      if (typeof rec.customTitle === 'string') {
        const t = truncateTitle(rec.customTitle);
        if (t) customTitle = t;
      }

      if (rec.type === 'ai-title') {
        const rawAiTitle =
          typeof rec.aiTitle === 'string'
            ? rec.aiTitle
            : typeof rec.title === 'string'
              ? rec.title
              : '';
        const t = truncateTitle(rawAiTitle);
        if (t) aiTitle = t;
      } else if (rec.type === 'title' && typeof rec.title === 'string') {
        const t = truncateTitle(rec.title);
        if (t) aiTitle = t;
      }

      if (rec.type === 'user' && !firstUserPrompt && !botmuxOrigin) {
        const rawText = extractUserMessageText(rec.message);
        if (!rawText) return;
        if (isBotmuxInjectedPrompt(rawText) || isBotmuxGoalObjective(rawText)) {
          botmuxOrigin = true;
          return;
        }
        if (rec.isMeta === true) return;
        const cleaned = cleanUserPromptForTitle(rawText);
        if (cleaned) {
          firstUserPrompt = truncateTitle(cleaned);
        }
      }
    };

    const processLines = (lines: string[]): number => {
      const before = validRecordCount;
      for (const raw of lines) {
        const rec = parseJsonRecord(raw);
        if (rec) processRecord(rec);
      }
      return validRecordCount - before;
    };

    if (fileSize <= MAX_FULL_READ_BYTES) {
      const fullBuf = await readRangeAsync(handle, 0, fileSize);
      processLines(splitHeadSliceLines(fullBuf, false));
    } else {
      // Bounded head read with adaptive expansion up to MAX_ADAPTIVE_HEAD_BYTES when a huge
      // initial record (e.g. pasted screenshot or large BotMux prompt) exceeds HEAD_SLICE_BYTES.
      const extractCompleteHead = (
        buf: Buffer,
        reachedEof: boolean,
      ): { lines: string[]; consumedBytes: number } => {
        if (buf.length === 0) return { lines: [], consumedBytes: 0 };
        if (reachedEof) {
          return { lines: buf.toString('utf8').split(/\r?\n/), consumedBytes: buf.length };
        }
        const lastNl = buf.lastIndexOf(0x0a);
        if (lastNl === -1) return { lines: [], consumedBytes: 0 };
        return {
          lines: buf.subarray(0, lastNl).toString('utf8').split(/\r?\n/),
          consumedBytes: lastNl + 1,
        };
      };

      let headBuf: Buffer | undefined = await readRangeAsync(
        handle,
        0,
        Math.min(fileSize, HEAD_SLICE_BYTES),
      );
      const initialHeadLen = headBuf.length;
      let headReachedEof = initialHeadLen >= fileSize;
      const initialHead = extractCompleteHead(headBuf, headReachedEof);
      let headConsumedBytes = initialHead.consumedBytes;
      processLines(initialHead.lines);

      if (
        !botmuxOrigin
        && !headReachedEof
        && (!firstUserPrompt || (!userCwd && !firstWorkspaceDir))
        && MAX_ADAPTIVE_HEAD_BYTES > initialHeadLen
      ) {
        const targetHeadBytes = Math.min(fileSize, MAX_ADAPTIVE_HEAD_BYTES);
        const deltaBuf = await readRangeAsync(
          handle,
          initialHeadLen,
          targetHeadBytes - initialHeadLen,
        );
        const combinedRemainder = Buffer.concat([
          headBuf.subarray(headConsumedBytes),
          deltaBuf,
        ]);
        headBuf = undefined;
        headReachedEof = initialHeadLen + deltaBuf.length >= fileSize;
        const expandedHead = extractCompleteHead(combinedRemainder, headReachedEof);
        headConsumedBytes += expandedHead.consumedBytes;
        processLines(expandedHead.lines);
      } else {
        headBuf = undefined;
      }

      // Bounded tail read strictly after headConsumedBytes (no overlap with the
      // head range). The default 512 KiB window is probed first; when it is
      // thwarted by an oversized line — either the cut front line already spans
      // >= 256 KiB, or no complete record is recovered — expand to the bounded
      // 2 MiB window. Each chosen slice's lines are JSON-parsed exactly once.
      if (!botmuxOrigin && !headReachedEof && headConsumedBytes < fileSize) {
        const readTailWindow = async (
          windowBytes: number,
        ): Promise<{ lines: string[]; reachedHead: boolean; frontCutSpan: number }> => {
          const tailStart = Math.max(headConsumedBytes, fileSize - windowBytes);
          const reachedHead = tailStart <= headConsumedBytes;
          // When tailStart === headConsumedBytes, headConsumedBytes is guaranteed to sit at
          // byte 0 or immediately after a '\n' boundary, so no leading-byte probe is needed.
          const hasLead = !reachedHead && tailStart > 0;
          const readPos = hasLead ? tailStart - 1 : tailStart;
          const tailBuf = await readRangeAsync(handle!, readPos, fileSize - readPos);
          const split = splitTailWindow(tailBuf, hasLead);
          return { ...split, reachedHead };
        };

        let initialTail:
          | { lines: string[]; reachedHead: boolean; frontCutSpan: number }
          | undefined = await readTailWindow(TAIL_SLICE_BYTES);
        const canExpandTail =
          !initialTail.reachedHead && MAX_ADAPTIVE_TAIL_BYTES > TAIL_SLICE_BYTES;

        if (canExpandTail && initialTail.frontCutSpan >= TAIL_CUT_OVERSIZED_BYTES) {
          // Oversized cut front line deterministically triggers expansion: drop
          // the initial slice immediately without parsing it.
          initialTail = undefined;
          const expandedTail = await readTailWindow(MAX_ADAPTIVE_TAIL_BYTES);
          processLines(expandedTail.lines);
        } else {
          const parsedInitialRecords: Record<string, unknown>[] = [];
          for (const raw of initialTail.lines) {
            const rec = parseJsonRecord(raw);
            if (rec) parsedInitialRecords.push(rec);
          }
          initialTail = undefined;

          if (canExpandTail && parsedInitialRecords.length === 0) {
            const expandedTail = await readTailWindow(MAX_ADAPTIVE_TAIL_BYTES);
            processLines(expandedTail.lines);
          } else {
            for (const rec of parsedInitialRecords) {
              processRecord(rec);
            }
          }
        }
      }
    }

    const cwd = userCwd ?? firstWorkspaceDir;
    ensurePrimaryDirInSet(recordedDirs, cwd);
    const title = customTitle || aiTitle || firstUserPrompt;
    const summary: CachedDiscoverSummary =
      botmuxOrigin || validRecordCount === 0 || !cwd || !title
        ? { kind: 'skip' }
        : {
          kind: 'valid',
          cwd,
          recordedDirs: Object.freeze([...recordedDirs]),
          title,
          lastActivityAt: maxTimestampMs ?? Math.round(bigintMtimeMs(stBefore.mtimeNs)),
          ...(model ? { model } : {}),
        };

    if (qoderSessionsReadHookForTest) {
      await qoderSessionsReadHookForTest('discover', candidate.filePath);
    }

    const stAfter = await handle.stat({ bigint: true });
    if (!stAfter.isFile() || stAfter.dev !== stBefore.dev || stAfter.ino !== stBefore.ino) {
      discoverMetaCache.delete(cacheKey);
      return null;
    }

    const postContainment = await verifyOpenedFileContainmentAsync(
      projectsRoot,
      projectDir,
      candidate.filePath,
      rootBefore,
      dirBefore,
      stAfter,
    );
    if (postContainment !== 'ok') {
      discoverMetaCache.delete(cacheKey);
      return null;
    }

    const sigBefore = fileStatSignature(stBefore);
    const sigAfter = fileStatSignature(stAfter);
    if (sameFileStatSignature(sigBefore, sigAfter)) {
      setBoundedCacheEntry(discoverMetaCache, DISCOVER_META_CACHE_MAX_ENTRIES, cacheKey, {
        sig: sigAfter,
        summary,
      });
    } else {
      discoverMetaCache.delete(cacheKey);
    }

    return materializeDiscoverCandidate(
      summary,
      candidate,
      requestedVariants,
      env,
      realpathMemo,
    );
  } catch {
    discoverMetaCache.delete(cacheKey);
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function statCandidateFileAsync(
  projectsRoot: string,
  projectSlug: string,
  sessionId: string,
  directSlugMatch: boolean,
): Promise<RawJsonlCandidate | null> {
  const projectDir = join(projectsRoot, projectSlug);
  const filePath = join(projectDir, `${sessionId}.jsonl`);
  const cacheKey = resolve(filePath);
  if (!(await isRealDirectoryAsync(projectDir))) {
    discoverMetaCache.delete(cacheKey);
    return null;
  }

  try {
    const st = await fs.lstat(filePath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0n) {
      discoverMetaCache.delete(cacheKey);
      return null;
    }
    return {
      sessionId,
      projectSlug,
      filePath,
      mtimeMs: bigintMtimeMs(st.mtimeNs),
      directSlugMatch,
    };
  } catch {
    discoverMetaCache.delete(cacheKey);
    return null;
  }
}

/** Discover resumable Qoder sessions on disk (compatible with both interactive `qodercli`
 *  and `qodercli --acp` JSONL transcripts).
 *  - Supports a targeted `targetId` fast-path (avoids scanning full project directories).
 *  - Uses bounded parallel filesystem I/O and head/tail slice reads for large JSONL files.
 *  - Filters BotMux-origin, empty, corrupt, and symlinked transcripts; deduplicates by
 *    session ID and sorts by `lastActivityAt` descending. */
export async function discoverQoderSessions(
  options: DiscoverQoderSessionsOptions = {},
): Promise<QoderResumableSession[]> {
  const rawLimit = options.limit !== undefined ? options.limit : DEFAULT_DISCOVER_LIMIT;
  if (!Number.isFinite(rawLimit)) return [];
  const effectiveLimit = Math.min(Math.floor(rawLimit), MAX_DISCOVER_LIMIT);
  if (effectiveLimit <= 0) return [];

  const targetId = options.targetId !== undefined ? options.targetId.trim() : undefined;
  if (options.targetId !== undefined && (!targetId || !isValidQoderSessionId(targetId))) {
    return [];
  }
  if (targetId && options.exclude?.has(targetId)) {
    return [];
  }

  const effectiveEnv = options.env ?? process.env;
  const effectiveConfigDir = resolveEffectiveConfigDir(options.configDir, effectiveEnv);
  const projectsRoot = join(effectiveConfigDir, 'projects');
  if (!(await isRealDirectoryAsync(projectsRoot))) return [];

  const requestedCwd = options.workingDir?.trim() || undefined;
  const requestedVariants = requestedCwd
    ? canonicalDirVariants(requestedCwd, effectiveEnv)
    : undefined;
  const realpathMemo = requestedVariants ? new Map<string, string | null>() : undefined;
  const directSlugs = requestedCwd
    ? new Set(projectSlugVariants(requestedCwd, effectiveEnv))
    : new Set<string>();

  const candidates: RawJsonlCandidate[] = [];

  if (targetId) {
    // Probe direct workingDir slug(s) first (works even if projectsRoot is execute-only
    // and guarantees direct workspace slugs are never starved by directory scan caps).
    if (directSlugs.size > 0) {
      const directHits = await mapWithConcurrency(
        [...directSlugs],
        FILE_INSPECT_CONCURRENCY,
        (slug) => statCandidateFileAsync(projectsRoot, slug, targetId, true),
      );
      for (const hit of directHits) {
        if (hit) candidates.push(hit);
      }
    }

    // Also stat only `<dir>/<targetId>.jsonl` across remaining project dirs (zero per-project
    // readdir) up to MAX_ASYNC_PROJECT_DIRS_SCAN so targetId mode stays consistent with full
    // scan on duplicates, collisions, or corrupt direct-slug files while remaining bounded.
    let projectDirents;
    try {
      projectDirents = await fs.readdir(projectsRoot, { withFileTypes: true });
    } catch {
      projectDirents = undefined;
    }
    if (projectDirents) {
      const remainingDirBudget = Math.max(0, MAX_ASYNC_PROJECT_DIRS_SCAN - directSlugs.size);
      const scanSlugs: string[] = [];
      for (const d of projectDirents) {
        if (scanSlugs.length >= remainingDirBudget) break;
        if (d.isDirectory() && isValidProjectDirName(d.name) && !directSlugs.has(d.name)) {
          scanSlugs.push(d.name);
        }
      }

      const hits = await mapWithConcurrency(
        scanSlugs,
        FILE_INSPECT_CONCURRENCY,
        (slug) => statCandidateFileAsync(projectsRoot, slug, targetId, false),
      );
      for (const hit of hits) {
        if (hit) {
          candidates.push(hit);
          if (candidates.length >= MAX_TOTAL_CANDIDATES_COLLECTED) break;
        }
      }
    }
  } else {
    let projectDirents;
    try {
      projectDirents = await fs.readdir(projectsRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    // Prioritize direct workingDir slugs ahead of MAX_ASYNC_PROJECT_DIRS_SCAN so large
    // hosts with thousands of unrelated projects cannot starve the active workspace.
    const directProjects: string[] = [];
    const otherProjects: string[] = [];
    for (const d of projectDirents) {
      if (!d.isDirectory() || !isValidProjectDirName(d.name)) continue;
      if (directSlugs.has(d.name)) {
        directProjects.push(d.name);
      } else {
        otherProjects.push(d.name);
      }
    }
    const projectsToScan = [
      ...directProjects,
      ...otherProjects.slice(0, Math.max(0, MAX_ASYNC_PROJECT_DIRS_SCAN - directProjects.length)),
    ];

    interface FileStatTask {
      readonly sessionId: string;
      readonly projectSlug: string;
      readonly filePath: string;
      readonly directSlugMatch: boolean;
    }

    // Phase 1: bounded directory enumeration (no nested lstat fan-out).
    const perProjectTasks = await mapWithConcurrency(
      projectsToScan,
      DIR_SCAN_CONCURRENCY,
      async (projectSlug): Promise<FileStatTask[]> => {
        const projectDir = join(projectsRoot, projectSlug);
        if (!(await isRealDirectoryAsync(projectDir))) return [];
        let fileDirents;
        try {
          fileDirents = await fs.readdir(projectDir, { withFileTypes: true });
        } catch {
          return [];
        }

        const isDirect = directSlugs.has(projectSlug);
        const tasks: FileStatTask[] = [];
        for (const f of fileDirents) {
          if (!f.name.endsWith('.jsonl')) continue;
          // Dirent.isFile() returns false for symlinks and directories. Eagerly
          // evict any stale cache entry if a previously regular file was swapped
          // to a symlink, FIFO, or directory.
          if (!f.isFile()) {
            discoverMetaCache.delete(resolve(join(projectDir, f.name)));
            continue;
          }
          const sid = f.name.slice(0, -'.jsonl'.length);
          if (!isValidQoderSessionId(sid)) continue;
          if (options.exclude?.has(sid)) continue;
          tasks.push({
            sessionId: sid,
            projectSlug,
            filePath: join(projectDir, f.name),
            directSlugMatch: isDirect,
          });
          if (tasks.length >= MAX_FILES_STAT_PER_PROJECT) break;
        }
        return tasks;
      },
    );

    const allTasks: FileStatTask[] = [];
    for (const group of perProjectTasks) {
      for (const task of group) {
        allTasks.push(task);
        if (allTasks.length >= MAX_TOTAL_CANDIDATES_COLLECTED) break;
      }
      if (allTasks.length >= MAX_TOTAL_CANDIDATES_COLLECTED) break;
    }

    // Phase 2: single global bounded lstat pool (strictly <= FILE_INSPECT_CONCURRENCY).
    const statted = await mapWithConcurrency(
      allTasks,
      FILE_INSPECT_CONCURRENCY,
      async (task): Promise<RawJsonlCandidate | null> => {
        const cacheKey = resolve(task.filePath);
        try {
          const st = await fs.lstat(task.filePath, { bigint: true });
          if (st.isSymbolicLink() || !st.isFile() || st.size <= 0n) {
            discoverMetaCache.delete(cacheKey);
            return null;
          }
          return {
            sessionId: task.sessionId,
            projectSlug: task.projectSlug,
            filePath: task.filePath,
            mtimeMs: bigintMtimeMs(st.mtimeNs),
            directSlugMatch: task.directSlugMatch,
          };
        } catch {
          discoverMetaCache.delete(cacheKey);
          return null;
        }
      },
    );

    for (const item of statted) {
      if (item) candidates.push(item);
    }
  }

  if (candidates.length === 0) return [];

  // Prioritize direct workingDir slug matches (when filtering) and newest mtime.
  candidates.sort((a, b) => {
    if (requestedCwd && a.directSlugMatch !== b.directSlugMatch) {
      return a.directSlugMatch ? -1 : 1;
    }
    return (
      b.mtimeMs - a.mtimeMs
      || (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0)
    );
  });

  // Bound the number of files inspected in both targetId and listing modes.
  const inspectBudget = targetId
    ? Math.min(candidates.length, MAX_TARGET_ID_INSPECT)
    : Math.min(candidates.length, Math.max(effectiveLimit * 10, 200));
  const toInspect = candidates.slice(0, inspectBudget);

  const inspected = await mapWithConcurrency(
    toInspect,
    FILE_INSPECT_CONCURRENCY,
    (candidate) =>
      inspectQoderJsonlCandidate(candidate, requestedVariants, effectiveEnv, realpathMemo),
  );

  // Deduplicate by sessionId, keeping the freshest (or direct-slug-matching) entry.
  const bySessionId = new Map<string, ParsedQoderTranscript>();
  for (const item of inspected) {
    if (!item) continue;
    const prev = bySessionId.get(item.session.cliSessionId);
    if (!prev) {
      bySessionId.set(item.session.cliSessionId, item);
      continue;
    }
    const replace =
      item.session.lastActivityAt > prev.session.lastActivityAt
      || (item.session.lastActivityAt === prev.session.lastActivityAt && (
        (item.directSlugMatch && !prev.directSlugMatch)
        || (item.directSlugMatch === prev.directSlugMatch && item.filePath < prev.filePath)
      ));
    if (replace) {
      bySessionId.set(item.session.cliSessionId, item);
    }
  }

  return [...bySessionId.values()]
    .map((entry) => entry.session)
    .sort((a, b) =>
      b.lastActivityAt - a.lastActivityAt
      || (a.cliSessionId < b.cliSessionId ? -1 : a.cliSessionId > b.cliSessionId ? 1 : 0))
    .slice(0, effectiveLimit);
}
