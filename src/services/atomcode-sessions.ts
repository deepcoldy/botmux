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
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { ResumableSession } from '../adapters/cli/types.js';
import { atomcodeDataDir } from './atomcode-models.js';
import { isBotmuxInjectedPrompt } from './resumable-session-discovery.js';
import { isBotmuxGoalObjective } from '../workflows/v3/contract.js';
import { stripBotmuxDisplayBlocks } from '../utils/prompt-display-strip.js';

/** Matches AtomCode's native `META_VERSION` breaking-schema ceiling. */
const MAX_ATOMCODE_META_VERSION = 1;
/** Matches AtomCode 5.2.9's supported `.events` header schema version ceiling. */
const MAX_ATOMCODE_EVENTS_VERSION = 15;
/** Matches AtomCode's native `MAX_META_BYTES` persistence ceiling for `<id>.index`. */
const MAX_ATOMCODE_INDEX_BYTES = 4 * 1024 * 1024;
/** Bounded first-line read ceiling for synchronous `.events` header verification. */
const MAX_ATOMCODE_EVENTS_HEADER_BYTES = 512 * 1024;
/** Bounded prefix scan ceiling for `.events` origin & first-prompt discovery. */
const MAX_ATOMCODE_EVENTS_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_ATOMCODE_EVENTS_SCAN_LINES = 5_000;
const MIN_READ_CHUNK_BYTES = 4 * 1024;
const TITLE_MAX = 80;
const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** Bounded LRU cache ceilings for parsed `.index` metadata and `.events` inspections. */
const INDEX_META_CACHE_MAX_ENTRIES = 1024;
const EVENTS_INSPECT_CACHE_MAX_ENTRIES = 512;
/** Bounded Phase-1 concurrency ceilings for bucket enumeration and per-file lstat. */
const PHASE1_BUCKET_CONCURRENCY = 8;
const PHASE1_STAT_CONCURRENCY = 16;
/** Minimum mtime age before a file stat signature is eligible for cache reuse.
 *  Prevents caching brand-new writes within coarse filesystem mtime granularity
 *  windows (e.g. 1s/2s FAT/HFS+/ext3/NFS ticks) where a same-timestamp overwrite
 *  could otherwise serve stale cached results. */
const STABILITY_HORIZON_MS = 2_050;
/** Max retained chars for a cached native session id (the wire/filename grammar caps at 128). */
const CACHED_INDEX_ID_MAX_CHARS = 128;

// Compute open(2) flags lazily with optional chaining so test suites that
// partially mock `node:fs` without `constants` can safely import and invoke
// this module.
function openNoFollowFlags(): number {
  return (constants?.O_RDONLY ?? 0) | (constants?.O_NOFOLLOW ?? 0) | (constants?.O_NONBLOCK ?? 0);
}

interface FileStatSignature {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

interface ValidAtomcodeIndexSummary {
  readonly kind: 'valid';
  readonly id: string;
  readonly workingDir: string;
  readonly isAdoptableOwner: boolean;
  readonly isAdoptableOrigin: boolean;
  readonly isEmptyMessageCount: boolean;
  readonly nativeTitle: string;
  readonly activityMs: number | null;
}

type CachedAtomcodeIndexSummary =
  | ValidAtomcodeIndexSummary
  | { readonly kind: 'invalid' };

interface IndexMetaCacheEntry {
  readonly sig: FileStatSignature;
  readonly summary: CachedAtomcodeIndexSummary;
}

type EventsHeaderStatus = 'valid' | 'invalid' | 'inconclusive';

type EventsAdoptInspection =
  | { readonly kind: 'ok'; readonly firstUserPrompt: string }
  | { readonly kind: 'botmux' }
  | { readonly kind: 'skip' };

interface EventsInspectCacheEntry {
  readonly sig: FileStatSignature;
  readonly headerStatus?: EventsHeaderStatus;
  readonly adoptResult?: EventsAdoptInspection;
}

export type AtomcodeSessionsReadHookKind =
  | 'index-sync'
  | 'index-async'
  | 'events-sync'
  | 'events-async';

export type AtomcodeSessionsReadHook = (
  kind: AtomcodeSessionsReadHookKind,
  filePath: string,
) => void | Promise<void>;

const indexMetaCache = new Map<string, IndexMetaCacheEntry>();
const eventsInspectCache = new Map<string, EventsInspectCacheEntry>();
let indexCacheHits = 0;
let indexCacheMisses = 0;
let eventsCacheHits = 0;
let eventsCacheMisses = 0;
let atomcodeSessionsReadHookForTest: AtomcodeSessionsReadHook | undefined;
let wallClockNowMs: () => number = () => Date.now();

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

function bigintNsToMs(ns: bigint): number {
  return Number(ns / 1_000_000n) + Number(ns % 1_000_000n) / 1e6;
}

function isStatPastStabilityHorizon(st: BigIntStats, nowMs: number = wallClockNowMs()): boolean {
  // Both clocks must be past the coarse-granularity window. mtime can be moved
  // backward with utimes(), but ctime records the last content/metadata change
  // and cannot be restored; checking mtime alone lets a same-size rewrite with a
  // restored mtime reuse a stale summary on filesystems with coarse ctime ticks.
  return nowMs - bigintNsToMs(st.mtimeNs) >= STABILITY_HORIZON_MS
    && nowMs - bigintNsToMs(st.ctimeNs) >= STABILITY_HORIZON_MS;
}

/**
 * Whether a stat's timestamps sit on a coarse quantum that makes
 * stat-signature-only reuse unsafe. Mirrors the conservative check in
 * `atomcode-usage.ts`: sub-second residues aligned to whole milliseconds
 * indicate ms / 10ms / 1s / 2s timestamp quanta (exFAT/FAT/HFS+/ext3/NFS),
 * where a same-size rewrite with a re-pinned mtime can keep the signature
 * unchanged. On such stamps the cache is bypassed (every call re-reads); a
 * false positive only costs the cache hit, never correctness.
 *
 * Equality of mtimeNs and ctimeNs is NOT itself a coarse signal: on ordinary
 * ext4 the kernel stamps both from the same write clock with equal
 * fine-grained (non-millisecond-aligned) values, and blocking those would
 * disable the cache on the production filesystem.
 */
function hasCoarseTimestampQuantum(st: BigIntStats): boolean {
  const mSubNs = st.mtimeNs % 1_000_000_000n;
  const cSubNs = st.ctimeNs % 1_000_000_000n;
  return mSubNs % 1_000_000n === 0n && cSubNs % 1_000_000n === 0n;
}

/** Cache-eligibility threshold for a retained working directory. Oversized
 *  values are still kept in full for cwd matching and `/adopt` results, but the
 *  summary is not cached: truncating the string would both change matching
 *  semantics and, via V8 sliced-string backing stores, fail to release memory. */
const CACHED_WORKING_DIR_MAX_CHARS = 4096;

function isIndexSummaryCacheable(summary: CachedAtomcodeIndexSummary): boolean {
  // `invalid` entries carry no retained strings (negative cache); valid
  // summaries already have id length bounded by the parser.
  return summary.kind === 'invalid' || summary.workingDir.length <= CACHED_WORKING_DIR_MAX_CHARS;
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

function evictCacheEntriesUnderDir(dirPath: string): void {
  const resolvedDir = resolve(dirPath);
  const prefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`;
  for (const key of indexMetaCache.keys()) {
    if (key.startsWith(prefix)) indexMetaCache.delete(key);
  }
  for (const key of eventsInspectCache.keys()) {
    if (key.startsWith(prefix)) eventsInspectCache.delete(key);
  }
}

/** Clear all in-memory AtomCode `.index` and `.events` stat-caches and reset counters (intended for tests). */
export function resetAtomcodeSessionsCacheForTests(): void {
  indexMetaCache.clear();
  eventsInspectCache.clear();
  indexCacheHits = 0;
  indexCacheMisses = 0;
  eventsCacheHits = 0;
  eventsCacheMisses = 0;
}

/** Register or clear a test-only hook invoked between pre-read and post-read fstat checks. */
export function __setAtomcodeSessionsReadHookForTest(
  hook: AtomcodeSessionsReadHook | undefined,
): void {
  atomcodeSessionsReadHookForTest = hook;
}

/** Override or restore the wall-clock source used for stability-horizon evaluation (intended for tests). */
export function __setAtomcodeSessionsNowForTest(
  clock: (() => number) | undefined,
): void {
  wallClockNowMs = clock ?? (() => Date.now());
}

/** Inspect bounded stat-cache sizes, hit/miss counters, and ceilings (intended for tests). */
export function __getAtomcodeSessionsCacheStatsForTest(): {
  indexSize: number;
  indexHits: number;
  indexMisses: number;
  eventsSize: number;
  eventsHits: number;
  eventsMisses: number;
  maxIndexEntries: number;
  maxEventsEntries: number;
  stabilityHorizonMs: number;
} {
  return {
    indexSize: indexMetaCache.size,
    indexHits: indexCacheHits,
    indexMisses: indexCacheMisses,
    eventsSize: eventsInspectCache.size,
    eventsHits: eventsCacheHits,
    eventsMisses: eventsCacheMisses,
    maxIndexEntries: INDEX_META_CACHE_MAX_ENTRIES,
    maxEventsEntries: EVENTS_INSPECT_CACHE_MAX_ENTRIES,
    stabilityHorizonMs: STABILITY_HORIZON_MS,
  };
}

/** Test-only: maximum retained character lengths of cached strings, proving the
 *  count-bounded LRU is also byte-bounded (prompts/paths/ids are capped). */
export function __getAtomcodeSessionsCacheRetentionForTest(): {
  indexIdMaxChars: number;
  indexWorkingDirMaxChars: number;
  eventsPromptMaxChars: number;
} {
  let indexIdMaxChars = 0;
  let indexWorkingDirMaxChars = 0;
  let eventsPromptMaxChars = 0;
  for (const entry of indexMetaCache.values()) {
    if (entry.summary.kind === 'valid') {
      indexIdMaxChars = Math.max(indexIdMaxChars, entry.summary.id.length);
      indexWorkingDirMaxChars = Math.max(indexWorkingDirMaxChars, entry.summary.workingDir.length);
    }
  }
  for (const entry of eventsInspectCache.values()) {
    if (entry.adoptResult?.kind === 'ok') {
      eventsPromptMaxChars = Math.max(eventsPromptMaxChars, entry.adoptResult.firstUserPrompt.length);
    }
  }
  return { indexIdMaxChars, indexWorkingDirMaxChars, eventsPromptMaxChars };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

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

function normalizePath(value: string): string {
  const normalized = process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function isTitleWhitespaceOrControl(cp: number): boolean {
  if (cp <= 0x20) return true;
  if (cp < 0x7f) return false;
  return (
    cp === 0x7f
    || cp === 0x00a0
    || cp === 0x1680
    || (cp >= 0x2000 && cp <= 0x200a)
    || cp === 0x2028
    || cp === 0x2029
    || cp === 0x202f
    || cp === 0x205f
    || cp === 0x3000
    || cp === 0xfeff
  );
}

function truncateTitle(text: string): string {
  // Single-pass streaming Unicode code-point collapse and truncation.
  // Avoids full-string regex copies and multi-million-element Array.from()
  // allocations on near-4 MiB names/prompts, and builds an independent short
  // flat string so V8 sliced strings cannot retain the multi-MB backing buffer.
  const out: string[] = [];
  let pendingSpace = false;

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;

    if (isTitleWhitespaceOrControl(cp)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }

    if (pendingSpace) {
      pendingSpace = false;
      if (out.length >= TITLE_MAX) {
        return `${out.slice(0, TITLE_MAX - 1).join('')}…`;
      }
      out.push(' ');
    }

    if (out.length >= TITLE_MAX) {
      return `${out.slice(0, TITLE_MAX - 1).join('')}…`;
    }

    out.push(String.fromCodePoint(cp));
  }

  return out.length === 0 ? '' : out.join('');
}

/** Normalize a direct `/adopt <id>` target — the strict `acp-<nativeId>` wire
 *  id or the bare native id printed by `atomcode resume` — to the on-disk native
 *  id. Returns null for anything that is not a valid session id (the caller then
 *  falls back to the capped list / not-found path). */
function normalizeAdoptTargetId(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return parseAtomcodeWireSessionId(trimmed) ?? (NATIVE_SESSION_ID_RE.test(trimmed) ? trimmed : null);
}

function isValidBucketName(name: string): boolean {
  return name !== '.' && name !== '..' && name !== 'harness' && !/[\\/\0]/.test(name);
}

/** True when Tier-1 host-side resume preflight must be skipped because an ACP
 *  session runs in `scratch` mode (its native transcript lives inside the COW
 *  overlay mounted later in spawnCli, not the real host CLI home). Applies to
 *  both AtomCode and Qoder; probing the lower host tree can falsely demote a
 *  valid overlay-only conversation to fresh. */
export function shouldSkipScratchResumeProbe(
  cliId: string | undefined,
  scratchRequested: boolean,
): boolean {
  return scratchRequested && (cliId === 'atomcode' || cliId === 'qodercli');
}

/** Strict validator for AtomCode ACP wire session IDs (`acp-<nativeId>`).
 *  AtomCode 5.2.9 `session/resume` requires the exact `acp-` prefix with no
 *  surrounding whitespace and rejects bare native IDs as `unknown session`. */
export function parseAtomcodeWireSessionId(raw: string | undefined): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('acp-')) return null;
  const nativeId = raw.slice(4);
  return NATIVE_SESSION_ID_RE.test(nativeId) ? nativeId : null;
}

function expandTilde(dirPath: string, env?: NodeJS.ProcessEnv): string {
  const home = env?.HOME?.trim() || homedir();
  if (dirPath === '~') return home;
  if (dirPath.startsWith('~/')) return join(home, dirPath.slice(2));
  return dirPath;
}

function canonicalDirVariants(dirPath: string, env?: NodeJS.ProcessEnv): Set<string> {
  const out = new Set<string>();
  const trimmed = dirPath.trim();
  if (!trimmed) return out;
  const resolved = resolve(expandTilde(trimmed, env));
  out.add(normalizePath(resolved));
  try {
    out.add(normalizePath(realpathSync(resolved)));
  } catch { /* unresolvable / not yet present */ }
  return out;
}

/** Compare two working directories using AtomCode's canonicalization semantics:
 *  `~` expansion, trailing slashes, and symlink aliases to the same directory
 *  match, while distinct directories fail (AtomCode ACP rejects cwd mismatches
 *  with -32602). */
export function atomcodeWorkingDirsMatch(
  recorded: string,
  requested: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  const a = canonicalDirVariants(recorded, env);
  const b = canonicalDirVariants(requested, env);
  if (a.size === 0 || b.size === 0) return false;
  for (const candidate of a) {
    if (b.has(candidate)) return true;
  }
  return false;
}

type ReadIndexSyncResult =
  | { kind: 'ok'; summary: ValidAtomcodeIndexSummary }
  | { kind: 'invalid' }
  | { kind: 'inconclusive' };

interface DirIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

type RealDirSyncCheck =
  | { readonly kind: 'dir'; readonly id: DirIdentity }
  | { readonly kind: 'missing' | 'symlink' | 'not_dir' | 'error' };

function sameDirIdentity(a: DirIdentity, b: DirIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function inspectRealDirectorySync(path: string): RealDirSyncCheck {
  try {
    const st = lstatSync(path, { bigint: true });
    if (st.isSymbolicLink()) return { kind: 'symlink' };
    return st.isDirectory()
      ? { kind: 'dir', id: { dev: st.dev, ino: st.ino } }
      : { kind: 'not_dir' };
  } catch (err) {
    return isMissingFsError(err) ? { kind: 'missing' } : { kind: 'error' };
  }
}

function verifyParentDirsUnchangedSync(
  sessionsDir: string,
  bucketDir: string,
  expectedSessionsId: DirIdentity,
  expectedBucketId: DirIdentity,
): 'ok' | 'invalid' | 'inconclusive' {
  const sessionsCheck = inspectRealDirectorySync(sessionsDir);
  if (sessionsCheck.kind === 'error') return 'inconclusive';
  if (sessionsCheck.kind === 'symlink') {
    evictCacheEntriesUnderDir(sessionsDir);
    return 'inconclusive';
  }
  if (sessionsCheck.kind !== 'dir' || !sameDirIdentity(sessionsCheck.id, expectedSessionsId)) {
    evictCacheEntriesUnderDir(sessionsDir);
    return 'invalid';
  }

  const bucketCheck = inspectRealDirectorySync(bucketDir);
  if (bucketCheck.kind === 'error') return 'inconclusive';
  if (bucketCheck.kind !== 'dir' || !sameDirIdentity(bucketCheck.id, expectedBucketId)) {
    evictCacheEntriesUnderDir(bucketDir);
    return 'invalid';
  }

  return 'ok';
}

function parseAtomcodeIndexSummary(raw: string): CachedAtomcodeIndexSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'invalid' };
  }
  if (
    !isRecord(parsed)
    || typeof parsed.id !== 'string'
    || parsed.id.length === 0
    || parsed.id.length > CACHED_INDEX_ID_MAX_CHARS
  ) {
    return { kind: 'invalid' };
  }
  if (parsed.v !== undefined && (!isNonNegativeInt(parsed.v) || parsed.v > MAX_ATOMCODE_META_VERSION)) {
    return { kind: 'invalid' };
  }
  if (typeof parsed.working_dir !== 'string') {
    return { kind: 'invalid' };
  }
  const nativeTitle = (parsed.user_renamed === true || parsed.ai_named === true)
    && typeof parsed.name === 'string'
    ? truncateTitle(parsed.name)
    : '';
  let activityMs: number | null = null;
  for (const field of [parsed.updated_at, parsed.created_at]) {
    if (typeof field === 'number' && Number.isFinite(field) && field > 0) {
      activityMs = Math.round(field);
      break;
    }
  }
  return Object.freeze({
    kind: 'valid' as const,
    id: parsed.id,
    workingDir: parsed.working_dir,
    isAdoptableOwner: parsed.owner === undefined || parsed.owner === 'native',
    isAdoptableOrigin: parsed.origin === undefined || parsed.origin === 'manual',
    isEmptyMessageCount: parsed.message_count === 0,
    nativeTitle,
    activityMs,
  });
}

function matchExpectedIndexSummary(
  summary: CachedAtomcodeIndexSummary,
  expectedNativeId: string,
): ValidAtomcodeIndexSummary | null {
  return summary.kind === 'valid' && summary.id === expectedNativeId ? summary : null;
}

function resumableWorkingDir(workingDirRaw: string): string | null {
  const wd = workingDirRaw.trim();
  return wd && isAbsolute(wd) ? wd : null;
}

function readAtomcodeIndexSync(indexPath: string, expectedNativeId: string): ReadIndexSyncResult {
  const cacheKey = resolve(indexPath);
  const bucketDir = dirname(indexPath);
  const sessionsDir = dirname(bucketDir);
  const sessionsCheck = inspectRealDirectorySync(sessionsDir);
  const bucketCheck = inspectRealDirectorySync(bucketDir);
  if (sessionsCheck.kind === 'error' || bucketCheck.kind === 'error') return { kind: 'inconclusive' };
  if (sessionsCheck.kind === 'symlink') {
    evictCacheEntriesUnderDir(sessionsDir);
    return { kind: 'inconclusive' };
  }
  if (sessionsCheck.kind !== 'dir' || bucketCheck.kind !== 'dir') {
    if (sessionsCheck.kind !== 'dir') evictCacheEntriesUnderDir(sessionsDir);
    else evictCacheEntriesUnderDir(bucketDir);
    indexMetaCache.delete(cacheKey);
    return { kind: 'invalid' };
  }

  let lst: BigIntStats;
  try {
    lst = lstatSync(indexPath, { bigint: true });
  } catch (err) {
    if (isNonRegularOrMissingFsError(err)) {
      indexMetaCache.delete(cacheKey);
      return { kind: 'invalid' };
    }
    return { kind: 'inconclusive' };
  }

  if (
    lst.isSymbolicLink()
    || !lst.isFile()
    || lst.size <= 0n
    || lst.size > BigInt(MAX_ATOMCODE_INDEX_BYTES)
  ) {
    indexMetaCache.delete(cacheKey);
    return { kind: 'invalid' };
  }

  const lstatSig = fileStatSignature(lst);
  const cached = indexMetaCache.get(cacheKey);
  if (
    cached
    && sameFileStatSignature(cached.sig, lstatSig)
    && isStatPastStabilityHorizon(lst)
    && !hasCoarseTimestampQuantum(lst)
  ) {
    touchCacheEntry(indexMetaCache, cacheKey, cached);
    indexCacheHits += 1;
    const matched = matchExpectedIndexSummary(cached.summary, expectedNativeId);
    return matched ? { kind: 'ok', summary: matched } : { kind: 'invalid' };
  }

  indexCacheMisses += 1;
  let fd: number | undefined;
  try {
    fd = openSync(indexPath, openNoFollowFlags());
    const postOpenParentStatus = verifyParentDirsUnchangedSync(
      sessionsDir,
      bucketDir,
      sessionsCheck.id,
      bucketCheck.id,
    );
    if (postOpenParentStatus !== 'ok') {
      indexMetaCache.delete(cacheKey);
      return { kind: postOpenParentStatus };
    }

    const stBefore = fstatSync(fd, { bigint: true });
    if (!stBefore.isFile() || stBefore.size > BigInt(MAX_ATOMCODE_INDEX_BYTES)) {
      indexMetaCache.delete(cacheKey);
      return { kind: 'invalid' };
    }
    if (stBefore.size <= 0n) {
      // lstatSync just observed a non-empty regular file; a zero size right
      // after open points to a concurrent in-place truncate/rewrite.
      indexMetaCache.delete(cacheKey);
      return { kind: 'inconclusive' };
    }
    const fileSize = Number(stBefore.size);
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(fileSize, MIN_READ_CHUNK_BYTES), 64 * 1024));
    while (true) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      total += read;
      if (total > MAX_ATOMCODE_INDEX_BYTES) {
        indexMetaCache.delete(cacheKey);
        return { kind: 'invalid' };
      }
      chunks.push(Buffer.from(buf.subarray(0, read)));
    }
    if (total <= 0) {
      // stBefore.size > 0n yet readSync hit immediate EOF (concurrent truncate).
      indexMetaCache.delete(cacheKey);
      return { kind: 'inconclusive' };
    }

    const summary = parseAtomcodeIndexSummary(Buffer.concat(chunks, total).toString('utf8'));
    if (atomcodeSessionsReadHookForTest) {
      atomcodeSessionsReadHookForTest('index-sync', indexPath);
    }

    const postReadParentStatus = verifyParentDirsUnchangedSync(
      sessionsDir,
      bucketDir,
      sessionsCheck.id,
      bucketCheck.id,
    );
    if (postReadParentStatus !== 'ok') {
      indexMetaCache.delete(cacheKey);
      return { kind: postReadParentStatus };
    }

    const stAfter = fstatSync(fd, { bigint: true });
    const sigBefore = fileStatSignature(stBefore);
    const sigAfter = fileStatSignature(stAfter);
    const stableRead = stAfter.isFile() && sameFileStatSignature(sigBefore, sigAfter);
    if (
      stableRead
      && isStatPastStabilityHorizon(stAfter)
      && !hasCoarseTimestampQuantum(stAfter)
      && isIndexSummaryCacheable(summary)
    ) {
      setBoundedCacheEntry(indexMetaCache, INDEX_META_CACHE_MAX_ENTRIES, cacheKey, {
        sig: sigAfter,
        summary,
      });
    } else {
      indexMetaCache.delete(cacheKey);
    }

    const matched = matchExpectedIndexSummary(summary, expectedNativeId);
    if (matched) return { kind: 'ok', summary: matched };
    const tornRead = !stableRead || !sameFileStatSignature(lstatSig, sigBefore);
    return tornRead ? { kind: 'inconclusive' } : { kind: 'invalid' };
  } catch (err) {
    indexMetaCache.delete(cacheKey);
    if (isNonRegularOrMissingFsError(err)) return { kind: 'invalid' };
    return { kind: 'inconclusive' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** Validate AtomCode `.events` line-1 header against AtomCode 5.2.9's parser:
 *  requires object `header`, numeric `version <= 15`, non-empty string `id`,
 *  and non-negative integer `created_at` (without rejecting forked sessions
 *  whose `header.id` differs from filename). */
function isValidEventsHeaderRecord(rec: unknown): boolean {
  if (!isRecord(rec) || !isRecord(rec.header)) return false;
  if (!isNonNegativeInt(rec.header.version) || rec.header.version > MAX_ATOMCODE_EVENTS_VERSION) {
    return false;
  }
  if (typeof rec.header.id !== 'string' || rec.header.id.length === 0) {
    return false;
  }
  if (!isNonNegativeInt(rec.header.created_at)) {
    return false;
  }
  return true;
}

function parseEventsHeaderLine(rawLine: string): boolean {
  // Trim only ASCII JSON whitespace (never JS `.trim()`, which strips U+FEFF BOM);
  // AtomCode 5.2.9's serde JSON parser rejects both leading BOM and ` \uFEFF{...}`.
  const trimmed = rawLine.replace(/^[ \t\r]+|[ \t\r]+$/g, '');
  if (!trimmed || trimmed.charCodeAt(0) === 0xfeff) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  return isValidEventsHeaderRecord(parsed);
}

/** Verify synchronously that `<nativeId>.events` is a non-empty regular file
 *  whose newline-terminated first NDJSON line contains a valid AtomCode `header`
 *  object without a leading UTF-8 BOM (matching AtomCode 5.2.9 empirically). */
function checkAtomcodeEventsHeaderSync(eventsPath: string): EventsHeaderStatus {
  const cacheKey = resolve(eventsPath);
  const bucketDir = dirname(eventsPath);
  const sessionsDir = dirname(bucketDir);
  const sessionsCheck = inspectRealDirectorySync(sessionsDir);
  const bucketCheck = inspectRealDirectorySync(bucketDir);
  if (sessionsCheck.kind === 'error' || bucketCheck.kind === 'error') return 'inconclusive';
  if (sessionsCheck.kind === 'symlink') {
    evictCacheEntriesUnderDir(sessionsDir);
    return 'inconclusive';
  }
  if (sessionsCheck.kind !== 'dir' || bucketCheck.kind !== 'dir') {
    if (sessionsCheck.kind !== 'dir') evictCacheEntriesUnderDir(sessionsDir);
    else evictCacheEntriesUnderDir(bucketDir);
    eventsInspectCache.delete(cacheKey);
    return 'invalid';
  }

  let lst: BigIntStats;
  try {
    lst = lstatSync(eventsPath, { bigint: true });
  } catch (err) {
    if (isNonRegularOrMissingFsError(err)) {
      eventsInspectCache.delete(cacheKey);
      return 'invalid';
    }
    return 'inconclusive';
  }

  if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0n) {
    eventsInspectCache.delete(cacheKey);
    return 'invalid';
  }

  const lstatSig = fileStatSignature(lst);
  const cached = eventsInspectCache.get(cacheKey);
  if (
    cached
    && cached.headerStatus !== undefined
    && sameFileStatSignature(cached.sig, lstatSig)
    && isStatPastStabilityHorizon(lst)
    && !hasCoarseTimestampQuantum(lst)
  ) {
    touchCacheEntry(eventsInspectCache, cacheKey, cached);
    eventsCacheHits += 1;
    return cached.headerStatus;
  }

  eventsCacheMisses += 1;
  let fd: number | undefined;
  try {
    fd = openSync(eventsPath, openNoFollowFlags());
    const postOpenParentStatus = verifyParentDirsUnchangedSync(
      sessionsDir,
      bucketDir,
      sessionsCheck.id,
      bucketCheck.id,
    );
    if (postOpenParentStatus !== 'ok') {
      eventsInspectCache.delete(cacheKey);
      return postOpenParentStatus;
    }

    const stBefore = fstatSync(fd, { bigint: true });
    if (!stBefore.isFile()) {
      eventsInspectCache.delete(cacheKey);
      return 'invalid';
    }
    if (stBefore.size <= 0n) {
      // lstatSync just observed a non-empty regular file; a zero size right
      // after open points to a concurrent in-place truncate/rewrite.
      eventsInspectCache.delete(cacheKey);
      return 'inconclusive';
    }

    const sizeHint = stBefore.size > 16_384n ? 16_384 : Number(stBefore.size);
    const chunks: Buffer[] = [];
    let total = 0;
    let bytesReadAny = 0;
    let foundNewline = false;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(sizeHint, MIN_READ_CHUNK_BYTES), 16 * 1024));
    while (total < MAX_ATOMCODE_EVENTS_HEADER_BYTES) {
      const remaining = MAX_ATOMCODE_EVENTS_HEADER_BYTES - total;
      const toRead = Math.min(buf.length, remaining);
      const read = readSync(fd, buf, 0, toRead, null);
      if (read <= 0) break;
      bytesReadAny += read;
      const slice = buf.subarray(0, read);
      const nl = slice.indexOf(0x0a);
      if (nl !== -1) {
        if (nl > 0) chunks.push(Buffer.from(slice.subarray(0, nl)));
        total += nl;
        foundNewline = true;
        break;
      }
      chunks.push(Buffer.from(slice));
      total += read;
    }
    if (bytesReadAny <= 0) {
      // stBefore.size > 0n yet readSync hit immediate EOF (concurrent truncate).
      eventsInspectCache.delete(cacheKey);
      return 'inconclusive';
    }

    let status: EventsHeaderStatus;
    if (!foundNewline) {
      // Header line reached bounded probe budget without newline: stay conservative.
      // Otherwise EOF without '\n' on line 1 is rejected by AtomCode 5.2.9 (`no header`).
      status = total >= MAX_ATOMCODE_EVENTS_HEADER_BYTES ? 'inconclusive' : 'invalid';
    } else {
      const rawLine = Buffer.concat(chunks, total).toString('utf8');
      status = parseEventsHeaderLine(rawLine) ? 'valid' : 'invalid';
    }

    if (atomcodeSessionsReadHookForTest) {
      atomcodeSessionsReadHookForTest('events-sync', eventsPath);
    }

    const postReadParentStatus = verifyParentDirsUnchangedSync(
      sessionsDir,
      bucketDir,
      sessionsCheck.id,
      bucketCheck.id,
    );
    if (postReadParentStatus !== 'ok') {
      eventsInspectCache.delete(cacheKey);
      return postReadParentStatus;
    }

    const stAfter = fstatSync(fd, { bigint: true });
    const sigBefore = fileStatSignature(stBefore);
    const sigAfter = fileStatSignature(stAfter);
    const stableRead = stAfter.isFile() && sameFileStatSignature(sigBefore, sigAfter);
    if (
      stableRead
      && isStatPastStabilityHorizon(stAfter)
      && !hasCoarseTimestampQuantum(stAfter)
    ) {
      const prev = eventsInspectCache.get(cacheKey);
      const nextEntry: EventsInspectCacheEntry =
        prev && sameFileStatSignature(prev.sig, sigAfter)
          ? {
            sig: sigAfter,
            headerStatus: status,
            ...(prev.adoptResult !== undefined ? { adoptResult: prev.adoptResult } : {}),
          }
          : { sig: sigAfter, headerStatus: status };
      setBoundedCacheEntry(eventsInspectCache, EVENTS_INSPECT_CACHE_MAX_ENTRIES, cacheKey, nextEntry);
    } else {
      eventsInspectCache.delete(cacheKey);
    }

    if (status !== 'invalid') return status;
    const tornRead = !stableRead || !sameFileStatSignature(lstatSig, sigBefore);
    return tornRead ? 'inconclusive' : 'invalid';
  } catch (err) {
    eventsInspectCache.delete(cacheKey);
    if (isNonRegularOrMissingFsError(err)) return 'invalid';
    return 'inconclusive';
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** Synchronous, conservative Tier-1 preflight check for `CliAdapter.checkResumeTargetExists`.
 *  Returns:
 *   - `true`: a single unambiguous `<bucket>/<nativeId>.index` + valid
 *     `<bucket>/<nativeId>.events` header exist for `cliSessionId` and match
 *     `workingDir` (when supplied).
 *   - `false`: session is provably unresumable by `atomcode acp` `session/resume`
 *     (invalid/bare ID, missing/corrupt `.index` or `.events`, ambiguous duplicate
 *     across >= 2 buckets, or `working_dir` mismatch).
 *   - `undefined`: inconclusive due to permission/IO error, symlinked `sessions/`
 *     root, or oversized header line (defers to the worker's Tier-2 guard). */
export function atomcodeResumeTargetExists(opts: {
  cliSessionId?: string;
  workingDir?: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
}): boolean | undefined {
  const nativeId = parseAtomcodeWireSessionId(opts.cliSessionId);
  if (!nativeId) return false;

  const effectiveEnv = opts.env ?? process.env;
  const effectiveDataDir = opts.dataDir?.trim()
    ? resolve(expandTilde(opts.dataDir.trim(), effectiveEnv))
    : atomcodeDataDir(effectiveEnv);
  const sessionsRoot = join(effectiveDataDir, 'sessions');

  const rootCheck = inspectRealDirectorySync(sessionsRoot);
  if (rootCheck.kind === 'missing' || rootCheck.kind === 'not_dir') {
    evictCacheEntriesUnderDir(sessionsRoot);
    return false;
  }
  if (rootCheck.kind === 'symlink') {
    evictCacheEntriesUnderDir(sessionsRoot);
    return undefined;
  }
  if (rootCheck.kind === 'error') return undefined;

  let entries;
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }

  const indexFilename = `${nativeId}.index`;
  const eventsFilename = `${nativeId}.events`;
  const requestedCwd = opts.workingDir?.trim() || undefined;
  let sawInconclusive = false;
  const validIndexes: Array<{ bucketDir: string; workingDir: string }> = [];

  for (const entry of entries) {
    // Dirent.isDirectory() returns false for symlinks, blocking bucket escapes.
    if (!entry.isDirectory() || !isValidBucketName(entry.name)) {
      if (isValidBucketName(entry.name)) {
        evictCacheEntriesUnderDir(join(sessionsRoot, entry.name));
      }
      continue;
    }
    const bucketDir = join(sessionsRoot, entry.name);
    const indexPath = join(bucketDir, indexFilename);

    const indexRes = readAtomcodeIndexSync(indexPath, nativeId);
    if (indexRes.kind === 'inconclusive') {
      sawInconclusive = true;
      continue;
    }
    if (indexRes.kind !== 'ok') continue;

    validIndexes.push({
      bucketDir,
      workingDir: indexRes.summary.workingDir.trim(),
    });
    // AtomCode 5.2.9 rejects any session ID present as a valid `.index` in >= 2
    // project buckets with `-32603: session query "<id>" is ambiguous across N locations`.
    if (validIndexes.length >= 2) return false;
  }

  if (validIndexes.length === 0) {
    return sawInconclusive ? undefined : false;
  }

  const target = validIndexes[0]!;
  if (!target.workingDir || !isAbsolute(target.workingDir)) {
    return false;
  }
  if (requestedCwd && !atomcodeWorkingDirsMatch(target.workingDir, requestedCwd, effectiveEnv)) {
    return false;
  }

  const eventsStatus = checkAtomcodeEventsHeaderSync(join(target.bucketDir, eventsFilename));
  if (eventsStatus === 'valid') {
    // A same-id index copy in another bucket was unreadable / IO-inconclusive, so
    // the ambiguity picture is incomplete. Defer to the worker's Tier-2 real
    // resume attempt (which either resumes the good copy or hits AtomCode's own
    // error and falls back) instead of returning a definitive `true`.
    return sawInconclusive ? undefined : true;
  }
  if (eventsStatus === 'inconclusive') return undefined;
  return false;
}

// ─── `/adopt` resumable-session discovery ────────────────────────────────────

interface RawIndexEntry {
  nativeId: string;
  wireId: string;
  bucketDir: string;
  indexPath: string;
  eventsPath: string;
  mtimeMs: number;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      await worker(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}

async function inspectRealDirectoryAsync(path: string): Promise<DirIdentity | null> {
  try {
    const st = await fs.lstat(path, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

async function verifyParentDirsUnchangedAsync(
  sessionsDir: string,
  bucketDir: string,
  expectedSessionsId: DirIdentity,
  expectedBucketId: DirIdentity,
): Promise<boolean> {
  const sessionsId = await inspectRealDirectoryAsync(sessionsDir);
  if (!sessionsId || !sameDirIdentity(sessionsId, expectedSessionsId)) {
    evictCacheEntriesUnderDir(sessionsDir);
    return false;
  }
  const bucketId = await inspectRealDirectoryAsync(bucketDir);
  if (!bucketId || !sameDirIdentity(bucketId, expectedBucketId)) {
    evictCacheEntriesUnderDir(bucketDir);
    return false;
  }
  return true;
}

type ReadIndexAsyncResult =
  | { readonly kind: 'ok'; readonly summary: ValidAtomcodeIndexSummary }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'inconclusive' };

async function readAtomcodeIndexAsync(
  indexPath: string,
  expectedNativeId: string,
): Promise<ReadIndexAsyncResult> {
  const cacheKey = resolve(indexPath);
  // Re-validate the path's directory components immediately before cache lookup
  // or open on EVERY read, and re-verify their (dev, ino) identities after open
  // and after read: O_NOFOLLOW only guards the final file component, so a parent
  // symlink swap across an await boundary must fail closed and never poison cache.
  const bucketDir = dirname(indexPath);
  const sessionsDir = dirname(bucketDir);
  const sessionsId = await inspectRealDirectoryAsync(sessionsDir);
  const bucketId = sessionsId ? await inspectRealDirectoryAsync(bucketDir) : null;
  if (!sessionsId || !bucketId) {
    if (!sessionsId) evictCacheEntriesUnderDir(sessionsDir);
    else evictCacheEntriesUnderDir(bucketDir);
    indexMetaCache.delete(cacheKey);
    return { kind: 'invalid' };
  }

  // Symlink-safe lstat pre-check BEFORE consulting the cache: replacing a
  // previously cached regular file with a symlink, FIFO, dir, empty/oversized
  // file, or deleting it immediately evicts the stale entry and fails closed.
  let lst: BigIntStats;
  try {
    lst = await fs.lstat(indexPath, { bigint: true });
  } catch (err) {
    indexMetaCache.delete(cacheKey);
    return isNonRegularOrMissingFsError(err) ? { kind: 'invalid' } : { kind: 'inconclusive' };
  }
  if (
    lst.isSymbolicLink()
    || !lst.isFile()
    || lst.size <= 0n
    || lst.size > BigInt(MAX_ATOMCODE_INDEX_BYTES)
  ) {
    indexMetaCache.delete(cacheKey);
    return { kind: 'invalid' };
  }

  const lstatSig = fileStatSignature(lst);
  const cached = indexMetaCache.get(cacheKey);
  if (
    cached
    && sameFileStatSignature(cached.sig, lstatSig)
    && isStatPastStabilityHorizon(lst)
    && !hasCoarseTimestampQuantum(lst)
  ) {
    touchCacheEntry(indexMetaCache, cacheKey, cached);
    indexCacheHits += 1;
    const matched = matchExpectedIndexSummary(cached.summary, expectedNativeId);
    return matched ? { kind: 'ok', summary: matched } : { kind: 'invalid' };
  }

  indexCacheMisses += 1;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(indexPath, openNoFollowFlags());
    if (!(await verifyParentDirsUnchangedAsync(sessionsDir, bucketDir, sessionsId, bucketId))) {
      indexMetaCache.delete(cacheKey);
      return { kind: 'invalid' };
    }

    const stBefore = await handle.stat({ bigint: true });
    if (
      !stBefore.isFile()
      || stBefore.size <= 0n
      || stBefore.size > BigInt(MAX_ATOMCODE_INDEX_BYTES)
    ) {
      indexMetaCache.delete(cacheKey);
      return { kind: 'invalid' };
    }
    const fileSize = Number(stBefore.size);
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(fileSize, MIN_READ_CHUNK_BYTES), 64 * 1024));
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > MAX_ATOMCODE_INDEX_BYTES) {
        indexMetaCache.delete(cacheKey);
        return { kind: 'invalid' };
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    if (total <= 0) {
      indexMetaCache.delete(cacheKey);
      return { kind: 'invalid' };
    }

    const summary = parseAtomcodeIndexSummary(Buffer.concat(chunks, total).toString('utf8'));
    if (atomcodeSessionsReadHookForTest) {
      await atomcodeSessionsReadHookForTest('index-async', indexPath);
    }

    if (!(await verifyParentDirsUnchangedAsync(sessionsDir, bucketDir, sessionsId, bucketId))) {
      indexMetaCache.delete(cacheKey);
      return { kind: 'invalid' };
    }

    const stAfter = await handle.stat({ bigint: true });
    const sigBefore = fileStatSignature(stBefore);
    const sigAfter = fileStatSignature(stAfter);
    if (
      stAfter.isFile()
      && sameFileStatSignature(sigBefore, sigAfter)
      && isStatPastStabilityHorizon(stAfter)
      && !hasCoarseTimestampQuantum(stAfter)
      && isIndexSummaryCacheable(summary)
    ) {
      setBoundedCacheEntry(indexMetaCache, INDEX_META_CACHE_MAX_ENTRIES, cacheKey, {
        sig: sigAfter,
        summary,
      });
    } else {
      indexMetaCache.delete(cacheKey);
    }

    const matched = matchExpectedIndexSummary(summary, expectedNativeId);
    return matched ? { kind: 'ok', summary: matched } : { kind: 'invalid' };
  } catch (err) {
    indexMetaCache.delete(cacheKey);
    return isNonRegularOrMissingFsError(err) ? { kind: 'invalid' } : { kind: 'inconclusive' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Stream bounded NDJSON lines from `<nativeId>.events` via an `O_NOFOLLOW | O_NONBLOCK`
 *  descriptor. Validates newline-terminated line 1 `header` (rejecting UTF-8 BOM),
 *  checks the FIRST meaningful `user_message` for BotMux origin markers, and returns
 *  its cleaned text as the fallback title. */
async function inspectAtomcodeEventsForAdopt(
  eventsPath: string,
): Promise<EventsAdoptInspection> {
  const cacheKey = resolve(eventsPath);
  // Re-validate the directory components immediately before cache lookup or
  // open on EVERY events read, and re-verify their (dev, ino) identities after
  // open and after read so a bucket/sessions parent symlink swap cannot escape
  // the sessions tree or poison the cache.
  const bucketDir = dirname(eventsPath);
  const sessionsDir = dirname(bucketDir);
  const sessionsId = await inspectRealDirectoryAsync(sessionsDir);
  const bucketId = sessionsId ? await inspectRealDirectoryAsync(bucketDir) : null;
  if (!sessionsId || !bucketId) {
    if (!sessionsId) evictCacheEntriesUnderDir(sessionsDir);
    else evictCacheEntriesUnderDir(bucketDir);
    eventsInspectCache.delete(cacheKey);
    return { kind: 'skip' };
  }

  let lst: BigIntStats;
  try {
    lst = await fs.lstat(eventsPath, { bigint: true });
  } catch {
    eventsInspectCache.delete(cacheKey);
    return { kind: 'skip' };
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0n) {
    eventsInspectCache.delete(cacheKey);
    return { kind: 'skip' };
  }

  const lstatSig = fileStatSignature(lst);
  const cached = eventsInspectCache.get(cacheKey);
  if (
    cached
    && cached.adoptResult !== undefined
    && sameFileStatSignature(cached.sig, lstatSig)
    && isStatPastStabilityHorizon(lst)
    && !hasCoarseTimestampQuantum(lst)
  ) {
    touchCacheEntry(eventsInspectCache, cacheKey, cached);
    eventsCacheHits += 1;
    return cached.adoptResult;
  }

  eventsCacheMisses += 1;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(eventsPath, openNoFollowFlags());
    if (!(await verifyParentDirsUnchangedAsync(sessionsDir, bucketDir, sessionsId, bucketId))) {
      eventsInspectCache.delete(cacheKey);
      return { kind: 'skip' };
    }

    const stBefore = await handle.stat({ bigint: true });
    if (!stBefore.isFile() || stBefore.size <= 0n) {
      eventsInspectCache.delete(cacheKey);
      return { kind: 'skip' };
    }

    const fileSizeHint = stBefore.size > 65_536n ? 65_536 : Number(stBefore.size);
    // Header + first user_message nearly always fit in the first 4 KB; start
    // small to avoid over-reading 64 KB on every `.events` file, and grow to
    // 64 KB only if the first chunk does not yield a verdict.
    let buf = Buffer.allocUnsafe(Math.min(fileSizeHint, MIN_READ_CHUNK_BYTES));
    let totalBytes = 0;
    let lineCount = 0;
    let reachedEof = false;
    let headerChecked = false;
    let headerStatus: EventsHeaderStatus | undefined;
    let lineParts: Buffer[] = [];
    let lineBytes = 0;
    let adoptResult: EventsAdoptInspection | null = null;

    const processLine = (
      rawLine: string,
      terminatedByNewline: boolean,
      rawLineBytes: number,
    ): EventsAdoptInspection | null => {
      lineCount += 1;
      if (!headerChecked) {
        headerChecked = true;
        // AtomCode 5.2.9 rejects an unterminated line-1 header or a leading BOM.
        const validHeader = terminatedByNewline && parseEventsHeaderLine(rawLine);
        headerStatus = rawLineBytes < MAX_ATOMCODE_EVENTS_HEADER_BYTES
          ? (validHeader ? 'valid' : 'invalid')
          : 'inconclusive';
        if (!validHeader) return { kind: 'skip' };
        return null;
      }
      const trimmed = rawLine.trim();
      if (!trimmed) return null;
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); } catch { return null; }
      if (!isRecord(parsed) || !isRecord(parsed.event)) return null;
      if (parsed.event.kind !== 'user_message' || typeof parsed.event.text !== 'string') return null;

      const rawText = parsed.event.text.trim();
      if (!rawText) return null;
      if (isBotmuxInjectedPrompt(rawText) || isBotmuxGoalObjective(rawText)) {
        return { kind: 'botmux' };
      }
      const cleaned = stripBotmuxDisplayBlocks(rawText).trim();
      if (!cleaned) return null;
      // Only the 80-char title is ever consumed from this result (see the
      // `nativeTitle || truncateTitle(firstUserPrompt)` fallback), so store the
      // bounded title rather than a multi-MB prompt in the 512-entry cache.
      return { kind: 'ok', firstUserPrompt: truncateTitle(cleaned) };
    };

    while (
      adoptResult === null
      && totalBytes < MAX_ATOMCODE_EVENTS_SCAN_BYTES
      && lineCount < MAX_ATOMCODE_EVENTS_SCAN_LINES
    ) {
      const remaining = MAX_ATOMCODE_EVENTS_SCAN_BYTES - totalBytes;
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, remaining), null);
      if (bytesRead <= 0) {
        reachedEof = true;
        break;
      }
      totalBytes += bytesRead;

      let offset = 0;
      while (offset < bytesRead && lineCount < MAX_ATOMCODE_EVENTS_SCAN_LINES) {
        const nl = buf.indexOf(0x0a, offset);
        if (nl === -1 || nl >= bytesRead) {
          const piece = Buffer.from(buf.subarray(offset, bytesRead));
          lineParts.push(piece);
          lineBytes += piece.length;
          break;
        }
        const piece = buf.subarray(offset, nl);
        if (piece.length > 0) {
          lineParts.push(Buffer.from(piece));
          lineBytes += piece.length;
        }
        const currentLineBytes = lineBytes;
        const line = Buffer.concat(lineParts, currentLineBytes).toString('utf8');
        lineParts = [];
        lineBytes = 0;
        offset = nl + 1;

        const verdict = processLine(line, true, currentLineBytes);
        if (verdict) {
          adoptResult = verdict;
          break;
        }
      }

      if (adoptResult !== null) break;

      if (buf.length < 64 * 1024 && BigInt(totalBytes) !== stBefore.size) {
        const remainingBig = stBefore.size - BigInt(totalBytes);
        const nextSize = remainingBig > 0n
          ? Math.min(
            Math.max(remainingBig > 65_536n ? 65_536 : Number(remainingBig), MIN_READ_CHUNK_BYTES),
            64 * 1024,
          )
          : 64 * 1024;
        if (nextSize > buf.length) {
          buf = Buffer.allocUnsafe(nextSize);
        }
      }
    }

    // Handle a complete trailing non-header line without a final newline when EOF was reached.
    if (
      adoptResult === null
      && reachedEof
      && headerChecked
      && lineBytes > 0
      && lineCount < MAX_ATOMCODE_EVENTS_SCAN_LINES
    ) {
      adoptResult = processLine(Buffer.concat(lineParts, lineBytes).toString('utf8'), false, lineBytes);
    }

    if (!headerChecked) {
      headerStatus = totalBytes >= MAX_ATOMCODE_EVENTS_HEADER_BYTES ? 'inconclusive' : 'invalid';
    }

    const finalResult: EventsAdoptInspection = Object.freeze(adoptResult ?? { kind: 'skip' });

    if (atomcodeSessionsReadHookForTest) {
      await atomcodeSessionsReadHookForTest('events-async', eventsPath);
    }

    if (!(await verifyParentDirsUnchangedAsync(sessionsDir, bucketDir, sessionsId, bucketId))) {
      eventsInspectCache.delete(cacheKey);
      return { kind: 'skip' };
    }

    const stAfter = await handle.stat({ bigint: true });
    const sigBefore = fileStatSignature(stBefore);
    const sigAfter = fileStatSignature(stAfter);
    if (
      stAfter.isFile()
      && sameFileStatSignature(sigBefore, sigAfter)
      && isStatPastStabilityHorizon(stAfter)
      && !hasCoarseTimestampQuantum(stAfter)
    ) {
      const prev = eventsInspectCache.get(cacheKey);
      const nextEntry: EventsInspectCacheEntry =
        prev && sameFileStatSignature(prev.sig, sigAfter)
          ? {
            sig: sigAfter,
            adoptResult: finalResult,
            ...(headerStatus !== undefined
              ? { headerStatus }
              : prev.headerStatus !== undefined
                ? { headerStatus: prev.headerStatus }
                : {}),
          }
          : {
            sig: sigAfter,
            adoptResult: finalResult,
            ...(headerStatus !== undefined ? { headerStatus } : {}),
          };
      setBoundedCacheEntry(eventsInspectCache, EVENTS_INSPECT_CACHE_MAX_ENTRIES, cacheKey, nextEntry);
    } else {
      eventsInspectCache.delete(cacheKey);
    }

    return finalResult;
  } catch {
    eventsInspectCache.delete(cacheKey);
    return { kind: 'skip' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    return (await fs.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

/** Discover standalone AtomCode sessions on disk for `/adopt` resume-import.
 *  Pure filesystem (no subprocess), most-recent first, capped to `limit`.
 *  Stats `.index` files first so file reads stay bounded to the most-recent
 *  candidates (keeping Lark's 3s callback budget safe on large hosts). Excludes
 *  botmux-managed IDs (both `acp-<id>` and bare `<id>`) BEFORE reading `.index`
 *  or `.events`, drops ambiguous multi-bucket duplicates, filters out
 *  botmux-origin prompts and empty/non-manual/missing-cwd sessions, and returns
 *  `acp-<nativeId>` wire IDs ready for `atomcode acp` `session/resume`. */
export async function discoverAtomcodeSessions(opts: {
  limit: number;
  exclude?: ReadonlySet<string>;
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  /** Exact direct `/adopt <id>` target (`acp-<nativeId>` wire id or bare native
   *  id). When set, the Phase-1 sweep only collects that id's `.index` across
   *  buckets, so the display `limit` cap cannot hide an older target; the usual
   *  ambiguity/origin/cwd/event validation still applies. An unparseable id
   *  yields `[]` instead of falling back to a full scan. An ambiguous argument
   *  that is both a valid wire id after one `acp-` strip and a valid literal
   *  native id (a bare native id itself starting with `acp-`) is tried
   *  wire-first; if that interpretation completes validation without a
   *  session (a missing index OR a present but corrupt/ambiguous/filtered
   *  index), the whole argument is retried as the literal bare native id. */
  targetId?: string;
}): Promise<ResumableSession[]> {
  // All scan budgets, batch sizes and the final slice assume an integer cap.
  // A fractional `limit` (e.g. 20.000000000000004 from a probe) would make
  // the batch remainder a sub-integer and let `cursor` advance by tiny steps
  // without ever reaching the cap; production callers always pass an integer.
  const limit = Math.floor(opts.limit);
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const rawTarget = opts.targetId;
  const primaryNative = rawTarget !== undefined ? normalizeAdoptTargetId(rawTarget) : null;
  if (rawTarget !== undefined && !primaryNative) return [];
  // Explicit target interpretations in priority order. Wire-first normalization
  // strips one "acp-" prefix; when the whole trimmed argument is itself a
  // distinct valid native id (a bare native that starts with "acp-", e.g.
  // native "acp-demo" -> wire "acp-acp-demo"), it is tried as a literal bare
  // id after the primary interpretation fails full validation.
  const targetCandidates: string[] = [];
  if (primaryNative) targetCandidates.push(primaryNative);
  const literalNative = rawTarget?.trim() ?? '';
  if (NATIVE_SESSION_ID_RE.test(literalNative) && literalNative !== primaryNative) {
    targetCandidates.push(literalNative);
  }
  // Exclude decisions are per interpretation: the wire form of native id X is
  // "acp-X" and its bare form is X. A bare "demo" exclusion must not block the
  // literal "acp-demo" interpretation (whose forms are "acp-acp-demo" and
  // "acp-demo").
  const isExcludedNative = (nativeId: string): boolean =>
    opts.exclude?.has(`acp-${nativeId}`) === true || opts.exclude?.has(nativeId) === true;
  // Zero-I/O fast path: every interpretation is excluded (the common exact-id
  // exclusion case asserted by the targeted discovery tests).
  if (targetCandidates.length > 0 && targetCandidates.every(isExcludedNative)) return [];

  const effectiveEnv = opts.env ?? process.env;
  const effectiveDataDir = opts.dataDir?.trim()
    ? resolve(expandTilde(opts.dataDir.trim(), effectiveEnv))
    : atomcodeDataDir(effectiveEnv);
  const sessionsRoot = join(effectiveDataDir, 'sessions');

  if (!(await inspectRealDirectoryAsync(sessionsRoot))) {
    evictCacheEntriesUnderDir(sessionsRoot);
    return [];
  }

  let bucketDirents;
  try {
    bucketDirents = await fs.readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  // Phase 1: parallel stat-only sweep across buckets (zero JSON reads yet).
  const validBuckets: typeof bucketDirents = [];
  for (const b of bucketDirents) {
    if (b.isDirectory() && isValidBucketName(b.name)) {
      validBuckets.push(b);
    } else if (isValidBucketName(b.name)) {
      evictCacheEntriesUnderDir(join(sessionsRoot, b.name));
    }
  }

  type OrderedRawGroup = { entries: RawIndexEntry[]; maxMtimeMs: number; key: string };
  // Order unique native IDs by their newest `.index` mtime so Phase 2 inspects
  // only the freshest candidates.
  const orderRawGroups = (map: Map<string, RawIndexEntry[]>): OrderedRawGroup[] =>
    [...map.values()]
      .map(entries => {
        entries.sort((a, b) =>
          b.mtimeMs - a.mtimeMs
          || (a.indexPath < b.indexPath ? -1 : a.indexPath > b.indexPath ? 1 : 0));
        return { entries, maxMtimeMs: entries[0]!.mtimeMs, key: entries[0]!.indexPath };
      })
      .sort((a, b) =>
        b.maxMtimeMs - a.maxMtimeMs
        || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  // Direct-ID sweep for one native id: lstat `<bucket>/<nativeId>.index` in
  // every valid bucket (no per-bucket readdir) with bounded concurrency,
  // keeping symlink/FIFO/size guards and multi-bucket grouping. If any bucket
  // lstat fails with a non-missing error (e.g. EACCES/EMFILE/EIO), uniqueness
  // across buckets cannot be proven so fail closed for this candidate.
  const sweepTargetNative = async (
    nativeId: string,
    map: Map<string, RawIndexEntry[]>,
  ): Promise<void> => {
    const targetWireId = `acp-${nativeId}`;
    const targetIndexName = `${nativeId}.index`;
    const targetEventsName = `${nativeId}.events`;
    let sawUncertain = false;

    await runWithConcurrency(validBuckets, PHASE1_STAT_CONCURRENCY, async (bucket) => {
      const bucketDir = join(sessionsRoot, bucket.name);
      const indexPath = join(bucketDir, targetIndexName);
      const indexCacheKey = resolve(indexPath);
      let indexStat: BigIntStats;
      try {
        indexStat = await fs.lstat(indexPath, { bigint: true });
      } catch (err) {
        indexMetaCache.delete(indexCacheKey);
        if (!isNonRegularOrMissingFsError(err)) {
          sawUncertain = true;
        }
        return;
      }
      if (
        indexStat.isSymbolicLink()
        || !indexStat.isFile()
        || indexStat.size <= 0n
        || indexStat.size > BigInt(MAX_ATOMCODE_INDEX_BYTES)
      ) {
        indexMetaCache.delete(indexCacheKey);
        return;
      }
      const entry: RawIndexEntry = {
        nativeId,
        wireId: targetWireId,
        bucketDir,
        indexPath,
        eventsPath: join(bucketDir, targetEventsName),
        mtimeMs: bigintNsToMs(indexStat.mtimeNs),
      };
      const group = map.get(nativeId);
      if (group) group.push(entry);
      else map.set(nativeId, [entry]);
    });

    if (sawUncertain) {
      map.delete(nativeId);
    }
  };

  // Phase 2: bounded lazy inspection in ordered parallel batches. Keep a wide
  // cap on cheap `.index` metadata filters (so hundreds of subagent/empty
  // `.index` files never starve valid external sessions) and a tighter cap
  // specifically on `.events` stream reads. Processing batches strictly in
  // `orderedGroups` order preserves exact deterministic caps and results.
  // Bounded group concurrency. Each inspected group can hold multi-MB index
  // contents plus an events scan buffer, so peak RSS scales with this batch
  // size times the per-file read caps (a 12-way batch with near-cap files was
  // measured at ~+101 MiB peak RSS). 4-way still overlaps the many small
  // reads of a full store scan; the targeted single-id paths inspect one
  // group and are unaffected.
  const PHASE2_BATCH_SIZE = 4;
  // Neither the bucket real-directory verdict nor the working-dir existence
  // is memoized across candidates: file readers re-validate the sessions/bucket
  // components immediately before every open (parent-symlink swap guard),
  // and directoryExists(workingDir) runs per candidate so a cwd deleted
  // mid-scan filters every session pointing at it.

  const inspectCandidateGroup = async (
    entries: RawIndexEntry[],
  ): Promise<{ inspectedEvents: boolean; session: ResumableSession | null }> => {
    const parsedValid: Array<{ entry: RawIndexEntry; summary: ValidAtomcodeIndexSummary }> = [];
    for (const entry of entries) {
      const indexRes = await readAtomcodeIndexAsync(entry.indexPath, entry.nativeId);
      if (indexRes.kind === 'inconclusive') {
        // Multi-bucket ambiguity cannot be ruled out when another copy failed
        // with a non-missing IO/permission error; fail closed for this group.
        return { inspectedEvents: false, session: null };
      }
      if (indexRes.kind !== 'ok') continue;
      parsedValid.push({ entry, summary: indexRes.summary });
      // AtomCode 5.2.9 rejects any native ID with >= 2 deserializable `.index`
      // locations as ambiguous, so drop it unconditionally.
      if (parsedValid.length >= 2) break;
    }
    if (parsedValid.length !== 1) return { inspectedEvents: false, session: null };

    const { entry, summary } = parsedValid[0]!;
    // Restrict /adopt to native interactive user sessions (skip subagent/scheduled/internal).
    if (!summary.isAdoptableOwner) return { inspectedEvents: false, session: null };
    if (!summary.isAdoptableOrigin) return { inspectedEvents: false, session: null };
    // Fast-skip empty sessions that never recorded any messages.
    if (summary.isEmptyMessageCount) return { inspectedEvents: false, session: null };

    const workingDir = resumableWorkingDir(summary.workingDir);
    if (!workingDir) return { inspectedEvents: false, session: null };

    const eventsResult = await inspectAtomcodeEventsForAdopt(entry.eventsPath);
    if (eventsResult.kind !== 'ok') return { inspectedEvents: true, session: null };

    if (!(await directoryExists(workingDir))) return { inspectedEvents: true, session: null };

    const title = summary.nativeTitle || truncateTitle(eventsResult.firstUserPrompt);
    if (!title) return { inspectedEvents: true, session: null };

    return {
      inspectedEvents: true,
      session: {
        cliSessionId: entry.wireId,
        cwd: workingDir,
        title,
        lastActivityAt: summary.activityMs ?? Math.round(entry.mtimeMs),
      },
    };
  };

  const inspectOrderedGroups = async (orderedGroups: OrderedRawGroup[]): Promise<ResumableSession[]> => {
    const targetPool = Math.max(limit * 3, 30);
    const maxIndexInspected = Math.max(limit * 50, 1_000);
    const maxEventsInspected = Math.max(limit * 10, 100);
    const collected: ResumableSession[] = [];
    let indexInspected = 0;
    let eventsInspected = 0;
    let cursor = 0;

    while (
      cursor < orderedGroups.length
      && collected.length < targetPool
      && indexInspected < maxIndexInspected
      && eventsInspected < maxEventsInspected
    ) {
      const remainingIndex = maxIndexInspected - indexInspected;
      const remainingEvents = maxEventsInspected - eventsInspected;
      const batchCount = Math.min(PHASE2_BATCH_SIZE, orderedGroups.length - cursor, remainingIndex, remainingEvents);
      const batch = orderedGroups.slice(cursor, cursor + batchCount);
      cursor += batchCount;

      const results = await Promise.all(batch.map(group => inspectCandidateGroup(group.entries)));
      for (const res of results) {
        indexInspected += 1;
        if (res.inspectedEvents) eventsInspected += 1;
        if (res.session) {
          collected.push(res.session);
          if (collected.length >= targetPool) break;
        }
        if (indexInspected >= maxIndexInspected || eventsInspected >= maxEventsInspected) break;
      }
    }

    return collected
      .sort((a, b) =>
        b.lastActivityAt - a.lastActivityAt
        || (a.cliSessionId < b.cliSessionId ? -1 : a.cliSessionId > b.cliSessionId ? 1 : 0))
      .slice(0, limit);
  };

  if (targetCandidates.length > 0) {
    // Targeted lookup: try interpretations in priority order. An interpretation
    // only yields to the next one after its FULL validation produces no
    // session (corrupt/ambiguous/filtered index, unreadable events, missing
    // cwd or title all count as a miss), so a bad primary `demo` index does
    // not hide a valid literal `acp-demo` session. The first interpretation
    // that returns a session wins, preserving wire-first priority.
    for (const nativeId of targetCandidates) {
      if (isExcludedNative(nativeId)) continue;
      const candidateMap = new Map<string, RawIndexEntry[]>();
      await sweepTargetNative(nativeId, candidateMap);
      const sessions = await inspectOrderedGroups(orderRawGroups(candidateMap));
      if (sessions.length > 0) return sessions;
    }
    return [];
  }

  // Full store scan (no explicit target): enumerate every bucket's `.index`
  // with bounded readdir and lstat concurrency so large hosts never exhaust
  // directory/file descriptors (EMFILE).
  interface PendingIndexStat {
    nativeId: string;
    wireId: string;
    bucketDir: string;
    indexPath: string;
  }
  const pendingStats: PendingIndexStat[] = [];

  await runWithConcurrency(validBuckets, PHASE1_BUCKET_CONCURRENCY, async (bucket) => {
    const bucketDir = join(sessionsRoot, bucket.name);
    let fileDirents;
    try {
      fileDirents = await fs.readdir(bucketDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const file of fileDirents) {
      // Dirent.isFile() returns false for symlinks. Eagerly evict any stale
      // cache entry if a previously regular file was swapped to a symlink, FIFO, or dir.
      if (!file.isFile()) {
        if (file.name.endsWith('.index')) {
          indexMetaCache.delete(resolve(join(bucketDir, file.name)));
        } else if (file.name.endsWith('.events')) {
          eventsInspectCache.delete(resolve(join(bucketDir, file.name)));
        }
        continue;
      }
      if (!file.name.endsWith('.index')) continue;
      const nativeId = file.name.slice(0, -'.index'.length);
      if (!NATIVE_SESSION_ID_RE.test(nativeId)) continue;
      const wireId = `acp-${nativeId}`;
      if (opts.exclude?.has(wireId) || opts.exclude?.has(nativeId)) continue;

      pendingStats.push({
        nativeId,
        wireId,
        bucketDir,
        indexPath: join(bucketDir, file.name),
      });
    }
  });

  const rawByNativeId = new Map<string, RawIndexEntry[]>();
  const uncertainNativeIds = new Set<string>();

  await runWithConcurrency(pendingStats, PHASE1_STAT_CONCURRENCY, async (item) => {
    const indexCacheKey = resolve(item.indexPath);
    let indexStat: BigIntStats;
    try {
      indexStat = await fs.lstat(item.indexPath, { bigint: true });
    } catch (err) {
      indexMetaCache.delete(indexCacheKey);
      if (!isNonRegularOrMissingFsError(err)) {
        uncertainNativeIds.add(item.nativeId);
      }
      return;
    }
    if (
      indexStat.isSymbolicLink()
      || !indexStat.isFile()
      || indexStat.size <= 0n
      || indexStat.size > BigInt(MAX_ATOMCODE_INDEX_BYTES)
    ) {
      indexMetaCache.delete(indexCacheKey);
      return;
    }
    const entry: RawIndexEntry = {
      nativeId: item.nativeId,
      wireId: item.wireId,
      bucketDir: item.bucketDir,
      indexPath: item.indexPath,
      eventsPath: join(item.bucketDir, `${item.nativeId}.events`),
      mtimeMs: bigintNsToMs(indexStat.mtimeNs),
    };
    const group = rawByNativeId.get(item.nativeId);
    if (group) group.push(entry);
    else rawByNativeId.set(item.nativeId, [entry]);
  });

  for (const nativeId of uncertainNativeIds) {
    rawByNativeId.delete(nativeId);
  }

  return inspectOrderedGroups(orderRawGroups(rawByNativeId));
}
