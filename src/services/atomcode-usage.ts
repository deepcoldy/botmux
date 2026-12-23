import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { SessionContextUsage, SessionTokenUsage, SessionUsageSnapshot } from '../core/cost-calculator.js';
import type { ModelTokenUsage } from './model-token-usage.js';

/** Matches AtomCode's native `META_VERSION` breaking-schema ceiling. */
const MAX_ATOMCODE_META_VERSION = 1;
/** Matches AtomCode's native `MAX_META_BYTES` persistence ceiling for `<id>.index`. */
const MAX_ATOMCODE_INDEX_BYTES = 4 * 1024 * 1024;
/** Matches AtomCode's native `MAX_META_TURN_STATS` ceiling. */
const MAX_ATOMCODE_TURN_STATS = 100_000;
const CACHE_TTL_MS = 1_000;
const CACHE_MAX_ENTRIES = 128;
const SESSIONS_DIR_CACHE_MAX_ENTRIES = 64;
/**
 * Monotonic stability horizon for stat-only cache reuse. A stamp-equal hit
 * may skip all file reads / readdir only after the same stamp has been
 * content-verified and observed for at least this long on the LOCAL monotonic
 * clock. The value covers the largest timestamp quantum the cache explicitly
 * supports (Apple msdosfs/FAT 2-second DOS ticks) plus margin. Basing the
 * decision on monotonic age — rather than comparing the file's absolute
 * timestamp to `Date.now()` — is immune to the timestamp source's clock offset
 * and quantum width: a lagging NFS server or a sub-second-quantum filesystem
 * can never make a freshly written file look "stable" on its first observation.
 */
const STABILITY_HORIZON_MS = 2_050;
const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

interface FileStamp {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface DirStamp {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface AtomcodeCachedUsage {
  at: number;
  snapshot: SessionUsageSnapshot | null;
  mtimeMs: number | null;
  workingDir: string;
  validMeta: boolean;
  stamp: FileStamp | null;
  /**
   * Monotonic ms at which the current stamp's stability period started.
   * Reset only on a new stamp, a content change, or an observed wall-clock
   * rollback. Ordinary young digest/readdir checks do not reset it, so
   * continuous polling can still age past the horizon and seal.
   */
  stabilityStartMono?: number;
  /** Wall-clock high-water mark of observations (forward advances; a rollback
   *  observation is detected against this mark without lowering it). */
  wallMs?: number;
  /** True after a post-horizon content verification of the current stamp succeeded. */
  sealed?: boolean;
  /** SHA-256 of the verified bytes for the current stamp; parse-free hit check. */
  contentDigest?: Buffer;
}

interface SessionsDirCacheEntry {
  stamp: DirStamp;
  buckets: string[];
  stabilityStartMono?: number;
  wallMs?: number;
  sealed?: boolean;
}

const usageCache = new Map<string, AtomcodeCachedUsage>();
const sessionsDirCache = new Map<string, SessionsDirCacheEntry>();

/** Reset all AtomCode usage/directory caches (intended for tests). */
export function __resetAtomcodeUsageCacheForTest(): void {
  usageCache.clear();
  sessionsDirCache.clear();
}

const emptySnapshot = (): SessionUsageSnapshot => ({ context: null, tokens: null, turnTokens: null });

/** Fast deep-clone preserving full caller mutation isolation without the
 *  serialization overhead of `structuredClone`. */
function cloneSnapshot(snapshot: SessionUsageSnapshot | null): SessionUsageSnapshot | null {
  if (!snapshot) return null;
  const context = snapshot.context ? { ...snapshot.context } : null;
  const turnTokens = snapshot.turnTokens ? { ...snapshot.turnTokens } : null;
  const tokens = snapshot.tokens
    ? {
        ...snapshot.tokens,
        ...(snapshot.tokens.models
          ? { models: snapshot.tokens.models.map(m => ({ ...m })) }
          : {}),
      }
    : null;
  return {
    context,
    tokens,
    turnTokens,
    ...(snapshot.costUsd !== undefined ? { costUsd: snapshot.costUsd } : {}),
    ...(snapshot.costCny !== undefined ? { costCny: snapshot.costCny } : {}),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function trimModelLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 256) : undefined;
}

function normalizePath(value: string): string {
  const normalized = value.replace(/\\/g, '/');
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

/** Normalize an AtomCode ACP wire session ID (`acp-<nativeId>`) or bare native
 *  ID to the exact on-disk `<nativeId>` stem. Rejects path separators, traversal
 *  tokens, and oversized IDs fail-closed. */
export function normalizeAtomcodeNativeSessionId(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const nativeId = trimmed.startsWith('acp-') ? trimmed.slice(4) : trimmed;
  return NATIVE_SESSION_ID_RE.test(nativeId) ? nativeId : null;
}

function fileStampFromBigIntStats(stat: BigIntStats): FileStamp {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  };
}

function fileStampsEqual(a: FileStamp | null, b: FileStamp): boolean {
  return a !== null
    && a.dev === b.dev
    && a.ino === b.ino
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs;
}

function dirStampFromBigIntStats(stat: BigIntStats): DirStamp {
  return {
    dev: stat.dev,
    ino: stat.ino,
    nlink: stat.nlink,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  };
}

function dirStampsEqual(a: DirStamp, b: DirStamp): boolean {
  return a.dev === b.dev
    && a.ino === b.ino
    && a.nlink === b.nlink
    && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs;
}

/** Monotonic clock for cache-stability decisions. `performance.now()` is the
 *  local monotonic clock in both Bun and Node; the seam lets deterministic
 *  tests advance stability time without real waits. */
let monotonicNowMs: () => number = () => performance.now();

/** Test seam: override the monotonic clock; pass null to restore production. */
export function __setAtomcodeUsageMonotonicClockForTest(clock: (() => number) | null): void {
  monotonicNowMs = clock ?? (() => performance.now());
}

/**
 * Whether a stat's timestamps sit on a coarse quantum: sub-second residues
 * aligned to whole milliseconds (1 ms jiffy-ish quanta, 10 ms exFAT/FAT-ish
 * ticks, 1 s HFS+/ext3/NFS ticks, 2 s DOS ticks). Nanosecond-precision local
 * filesystems (ext4/xfs/APFS) carry arbitrary sub-millisecond residues and
 * return false. This is conservative: a false positive only disables the
 * stat-only fast path (content is still verified via digest / rescan), never
 * causes stale data.
 */
function hasCoarseTimestampQuantum(stat: BigIntStats): boolean {
  const mSubNs = stat.mtimeNs % 1_000_000_000n;
  const cSubNs = stat.ctimeNs % 1_000_000_000n;
  return mSubNs % 1_000_000n === 0n && cSubNs % 1_000_000n === 0n;
}

/**
 * After a successful same-stamp content verification (digest match or
 * directory readdir), decide whether the stamp may be sealed for stat-only
 * reuse. The stability period start is NOT moved by ordinary verifications;
 * sealing requires the period to have aged at least STABILITY_HORIZON_MS.
 * Callers reset `stabilityStartMono`/`sealed` on stamp change, content
 * change, or observed wall rollback.
 */
function sealAfterVerification(
  stabilityStartMono: number | undefined,
  nowMonoMs: number,
): boolean {
  if (stabilityStartMono === undefined) return false;
  return nowMonoMs - stabilityStartMono >= STABILITY_HORIZON_MS;
}

/**
 * Update the wall-clock high-water mark. Forward observations advance it; a
 * rollback observation (now below the stored mark) keeps the previous
 * high-water so later partial rollbacks remain detectable. Returns the mark
 * to store and whether the current observation is a backward jump.
 */
function observeWallHighWater(
  previousWallMs: number | undefined,
  nowWallMs: number,
): { wallMs: number; rolledBack: boolean } {
  return {
    wallMs: previousWallMs === undefined ? nowWallMs : Math.max(previousWallMs, nowWallMs),
    rolledBack: previousWallMs !== undefined && nowWallMs < previousWallMs,
  };
}

function lstatBigIntOrNull(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch {
    return null;
  }
}

function isRealDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function setBoundedMap<K, V>(map: Map<K, V>, maxEntries: number, key: K, value: V): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

interface BoundedFileRead {
  buf: Buffer;
  stamp: FileStamp;
  mtimeMs: number;
}

function finalizeBoundedRead(
  fd: number,
  buf: Buffer,
  maxBytes: number,
): BoundedFileRead | null {
  // Always re-stat after the reads: post-read metadata is the authoritative
  // upper bound for the bytes actually read. A same-size concurrent replace
  // between the pre-read fstat and readSync must not pair the new content
  // with the old pre-read mtime. The cache entry built from this read starts
  // unsealed, so a concurrent modification is re-verified on the next hit.
  const postStat = fstatSync(fd, { bigint: true });
  if (!postStat.isFile() || postStat.size <= 0n || postStat.size > BigInt(maxBytes)) return null;
  return {
    buf,
    stamp: fileStampFromBigIntStats(postStat),
    mtimeMs: Number(postStat.mtimeNs) / 1e6,
  };
}

function validateNoFollowUnderRoot(root: string, candidate: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  const suffix = relative(resolvedRoot, resolvedCandidate);
  if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) return false;
  if (!isRealDirectory(resolvedRoot)) return false;
  const components = suffix.split(sep).filter(Boolean);
  let current = resolvedRoot;
  for (let i = 0; i < components.length - 1; i++) {
    current = join(current, components[i]!);
    if (!isRealDirectory(current)) return false;
  }
  return true;
}

/** Open and read a regular file into a single bounded buffer without following
 *  a leaf symlink (closing TOCTOU swaps) or reading past `maxBytes` under
 *  concurrent writes. When `writableTreeRoot` is set (agent-writable BOT_HOME
 *  or scratch view), every intermediate directory below it is lstat-checked
 *  without following symlinks. Also validates `sessions/` and `<bucket>/` parents. */
function readRegularFileBounded(
  path: string,
  maxBytes: number,
  writableTreeRoot?: string,
): BoundedFileRead | null {
  let fd: number | undefined;
  try {
    if (writableTreeRoot && !validateNoFollowUnderRoot(writableTreeRoot, path)) {
      return null;
    }
    // Reject symlinked bucket/sessions parents under ATOMCODE_HOME while still
    // permitting a symlinked $HOME above ATOMCODE_HOME.
    const bucketDir = dirname(path);
    const sessionsDir = dirname(bucketDir);
    if (!isRealDirectory(sessionsDir) || !isRealDirectory(bucketDir)) return null;

    // O_NOFOLLOW blocks leaf symlink swaps; O_NONBLOCK prevents an agent-planted
    // FIFO from stalling openSync on the daemon's main event loop before fstatSync runs.
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size <= 0n || stat.size > BigInt(maxBytes)) return null;

    // Single allocation sized to file + 1 sentinel byte (capped at maxBytes + 1)
    // to detect concurrent growth past maxBytes without intermediate chunk copies.
    const expectedBytes = Number(stat.size);
    const bufSize = Math.min(expectedBytes + 1, maxBytes + 1);
    const buf = Buffer.allocUnsafe(bufSize);
    let total = 0;
    while (true) {
      const toRead = buf.length - total;
      if (toRead === 0) {
        if (total >= maxBytes) {
          // Probe 1 extra byte to fail closed if file grew past maxBytes.
          const extra = Buffer.allocUnsafe(1);
          const more = readSync(fd, extra, 0, 1, null);
          if (more > 0) return null;
          break;
        }
        // File grew since fstatSync but is still below maxBytes: grow once up to maxBytes + 1.
        const grown = Buffer.allocUnsafe(maxBytes + 1);
        buf.copy(grown, 0, 0, total);
        let grownTotal = total;
        while (grownTotal < grown.length) {
          const read = readSync(fd, grown, grownTotal, grown.length - grownTotal, null);
          if (read <= 0) break;
          grownTotal += read;
        }
        if (grownTotal <= 0 || grownTotal > maxBytes) return null;
        return finalizeBoundedRead(fd, grown.subarray(0, grownTotal), maxBytes);
      }
      const read = readSync(fd, buf, total, toRead, null);
      if (read <= 0) break;
      total += read;
      if (total > maxBytes) return null;
    }
    if (total <= 0) return null;
    return finalizeBoundedRead(fd, buf.subarray(0, total), maxBytes);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function sha256Digest(buf: Buffer): Buffer {
  return createHash('sha256').update(buf).digest();
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

type AtomcodeUsageVector = readonly [number, number, number, number];

interface AtomcodeDuplicateCandidate {
  path: string;
  cwdMatch: boolean;
  mtimeMs: number;
  usage: AtomcodeUsageVector | null;
}

function atomcodeUsageVector(usage: SessionTokenUsage | null | undefined): AtomcodeUsageVector | null {
  return usage
    ? [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheCreateTokens]
    : null;
}

/** Prefer the cumulative high-water inside the same cwd-match class. AtomCode's
 *  detached usage makes these buckets monotonic, so a lower stale copy must not
 *  retake selection merely because its mtime changed (which would make the
 *  ledger interpret a bucket switch as a reset and bill the higher copy again). */
function preferAtomcodeDuplicate(
  candidate: AtomcodeDuplicateCandidate,
  best: AtomcodeDuplicateCandidate,
): boolean {
  if (candidate.cwdMatch !== best.cwdMatch) return candidate.cwdMatch;
  if (candidate.usage && best.usage) {
    let higher = false;
    let lower = false;
    for (let i = 0; i < candidate.usage.length; i++) {
      if (candidate.usage[i]! > best.usage[i]!) higher = true;
      else if (candidate.usage[i]! < best.usage[i]!) lower = true;
    }
    if (higher !== lower) return higher;
    // Divergent copies with incomparable buckets are ambiguous. A stable path
    // tie-break avoids mtime-driven resets/rebilling; equal vectors may safely
    // follow mtime below because they cannot produce a negative ledger delta.
    if (higher && lower) return candidate.path < best.path;
  } else if (candidate.usage || best.usage) {
    return candidate.usage !== null;
  }
  return candidate.mtimeMs > best.mtimeMs
    || (candidate.mtimeMs === best.mtimeMs && candidate.path < best.path);
}

/** List real (non-symlink) bucket directories under `sessionsRoot`, reusing a
 *  directory-stamp cache when `sessionsRoot` (`dev/ino/nlink/mtimeNs/ctimeNs`)
 *  has not changed. On POSIX, adding or removing any bucket subdirectory
 *  atomically mutates `nlink`. */
function listSessionBucketsCached(
  sessionsRoot: string,
  sessionsStat: BigIntStats,
  nowMs: number,
): string[] | null {
  const stamp = dirStampFromBigIntStats(sessionsStat);
  const nowMono = monotonicNowMs();
  const cached = sessionsDirCache.get(sessionsRoot);
  const sameStamp = cached !== undefined && dirStampsEqual(cached.stamp, stamp);
  const wall = observeWallHighWater(cached?.wallMs, nowMs);

  // Stat-only reuse of the bucket list only for a sealed fine-local stamp
  // with no observed wall rollback. The wall high-water advances on forward
  // observations and is never lowered by a rollback.
  if (
    cached
    && sameStamp
    && cached.sealed === true
    && !hasCoarseTimestampQuantum(sessionsStat)
    && !wall.rolledBack
  ) {
    cached.wallMs = wall.wallMs;
    setBoundedMap(sessionsDirCache, SESSIONS_DIR_CACHE_MAX_ENTRIES, sessionsRoot, cached);
    return cached.buckets;
  }

  let entries;
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    sessionsDirCache.delete(sessionsRoot);
    return null;
  }

  const buckets: string[] = [];
  for (const entry of entries) {
    // Dirent.isDirectory() returns false for symlinks, blocking bucket escapes.
    // Skip AtomCode's reserved `harness` journal directory inside `sessions/`.
    if (!entry.isDirectory()) continue;
    if (entry.name === '.' || entry.name === '..' || entry.name === 'harness' || /[\\/\0]/.test(entry.name)) {
      continue;
    }
    buckets.push(entry.name);
  }
  // Reset the stability period on a new stamp or an observed wall rollback.
  // Ordinary same-stamp rescans (e.g. continuous 1 Hz fresh polling) keep the
  // existing start, so polling can still age past the horizon and seal.
  const resetPeriod = !sameStamp || wall.rolledBack;
  const stabilityStartMono = resetPeriod ? nowMono : (cached?.stabilityStartMono ?? nowMono);
  const sealed = !resetPeriod && sealAfterVerification(stabilityStartMono, nowMono);
  setBoundedMap(sessionsDirCache, SESSIONS_DIR_CACHE_MAX_ENTRIES, sessionsRoot, {
    stamp,
    buckets,
    stabilityStartMono,
    wallMs: wall.wallMs,
    sealed,
  });
  return buckets;
}

function buildTargetCwdSet(cwd: string | undefined): Set<string> {
  const targetCwds = new Set<string>();
  if (cwd?.trim()) {
    targetCwds.add(normalizePath(cwd.trim()));
    try { targetCwds.add(normalizePath(realpathSync(cwd.trim()))); } catch { /* unresolvable cwd */ }
  }
  return targetCwds;
}

function workingDirMatchesTargets(workingDir: string, targetCwds: Set<string>): boolean {
  if (!workingDir || targetCwds.size === 0) return false;
  if (targetCwds.has(workingDir)) return true;
  try {
    return targetCwds.has(normalizePath(realpathSync(workingDir)));
  } catch {
    return false;
  }
}

function disambiguateCandidates(
  candidates: Array<{ path: string; mtimeMs: number }>,
  nativeId: string,
  targetCwds: Set<string>,
): string | null {
  let best: AtomcodeDuplicateCandidate | null = null;
  for (const candidate of candidates) {
    // Single cached/stat-stamped read provides validMeta, workingDir, and usage
    // tokens in one pass — eliminating the previous 2M+1 re-read amplification.
    const entry = readAtomcodeIndexEntry(candidate.path, nativeId, true);
    if (!entry || !entry.validMeta) continue;
    const cwdMatch = workingDirMatchesTargets(entry.workingDir, targetCwds);
    const next: AtomcodeDuplicateCandidate = {
      path: candidate.path,
      cwdMatch,
      mtimeMs: entry.mtimeMs ?? candidate.mtimeMs,
      usage: atomcodeUsageVector(entry.snapshot?.tokens),
    };
    if (!best || preferAtomcodeDuplicate(next, best)) best = next;
  }
  return best?.path ?? null;
}

/** Locate the exact `<ATOMCODE_HOME>/sessions/<bucket>/<nativeId>.index` file
 *  for an AtomCode session without reimplementing Rust's `DefaultHasher` bucket
 *  hash or following symlinks inside `sessions/`. Never substitutes another
 *  session's index file. */
export function findAtomcodeSessionIndexPath(
  dataDir: string,
  cliSessionId: string | undefined,
  cwd?: string,
): string | null {
  const nativeId = normalizeAtomcodeNativeSessionId(cliSessionId);
  if (!nativeId || !dataDir) return null;
  const sessionsRoot = join(dataDir, 'sessions');
  const sessionsStat = lstatBigIntOrNull(sessionsRoot);
  if (!sessionsStat || !sessionsStat.isDirectory()) return null;

  const nowMs = Date.now();
  const buckets = listSessionBucketsCached(sessionsRoot, sessionsStat, nowMs);
  if (!buckets) return null;

  const filename = `${nativeId}.index`;
  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  for (const bucketName of buckets) {
    const bucketDir = join(sessionsRoot, bucketName);
    const candidate = join(bucketDir, filename);
    const st = lstatBigIntOrNull(candidate);
    if (!st || !st.isFile() || st.size <= 0n || st.size > BigInt(MAX_ATOMCODE_INDEX_BYTES)) {
      continue;
    }
    // Re-check bucket dir is still non-symlink when using a cached bucket list.
    if (!isRealDirectory(bucketDir)) continue;
    candidates.push({ path: candidate, mtimeMs: Number(st.mtimeNs) / 1e6 });
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!.path;

  const targetCwds = buildTargetCwdSet(cwd);
  return disambiguateCandidates(candidates, nativeId, targetCwds);
}

interface TokenAccumulator {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  latestModel: string;
  byModel: Map<string, ModelTokenUsage>;
}

function addSafe(a: number, b: number): number | null {
  const sum = a + b;
  return Number.isSafeInteger(sum) ? sum : null;
}

/** Fold one AtomCode `ModelUsageStat[]` array (`tokens: { input, output, cached_input }`).
 *  AtomCode already stores `input` as non-cached prompt tokens (`prompt - cached`),
 *  so `input + cached_input` is the exact cache-inclusive prompt total without
 *  double-counting. Returns false on any malformed/negative/fractional entry. */
function foldModelUsageList(
  rawList: unknown,
  acc: TokenAccumulator,
  turnOut?: { input: number; output: number; cached: number },
): { ok: boolean; hadNonZero: boolean } {
  if (rawList === undefined) return { ok: true, hadNonZero: false };
  if (!Array.isArray(rawList) || rawList.length > MAX_ATOMCODE_TURN_STATS) {
    return { ok: false, hadNonZero: false };
  }
  let hadNonZero = false;
  for (const item of rawList) {
    if (!isRecord(item) || !isRecord(item.tokens)) return { ok: false, hadNonZero: false };
    // Omitted fields default to 0 (matching Rust #[serde(default)]), whereas
    // explicit JSON null is corrupt and must fail closed.
    const rawInput = item.tokens.input === undefined ? 0 : item.tokens.input;
    const rawOutput = item.tokens.output === undefined ? 0 : item.tokens.output;
    const rawCached = item.tokens.cached_input === undefined ? 0 : item.tokens.cached_input;
    if (!isNonNegativeInt(rawInput) || !isNonNegativeInt(rawOutput) || !isNonNegativeInt(rawCached)) {
      return { ok: false, hadNonZero: false };
    }
    const nextInput = addSafe(acc.inputTokens, rawInput);
    const nextOutput = addSafe(acc.outputTokens, rawOutput);
    const nextCached = addSafe(acc.cacheReadTokens, rawCached);
    if (nextInput === null || nextOutput === null || nextCached === null) {
      return { ok: false, hadNonZero: false };
    }
    acc.inputTokens = nextInput;
    acc.outputTokens = nextOutput;
    acc.cacheReadTokens = nextCached;

    if (turnOut) {
      const tIn = addSafe(turnOut.input, rawInput);
      const tOut = addSafe(turnOut.output, rawOutput);
      const tCached = addSafe(turnOut.cached, rawCached);
      if (tIn === null || tOut === null || tCached === null) {
        return { ok: false, hadNonZero: false };
      }
      turnOut.input = tIn;
      turnOut.output = tOut;
      turnOut.cached = tCached;
    }

    const modelLabel = trimModelLabel(item.model_id) ?? trimModelLabel(item.provider_id) ?? '';
    if (modelLabel) acc.latestModel = modelLabel;

    if (rawInput > 0 || rawOutput > 0 || rawCached > 0) {
      hadNonZero = true;
      const existing = acc.byModel.get(modelLabel);
      if (existing) {
        const mIn = addSafe(existing.inputTokens, rawInput);
        const mOut = addSafe(existing.outputTokens, rawOutput);
        const mCache = addSafe(existing.cacheReadTokens, rawCached);
        if (mIn === null || mOut === null || mCache === null) {
          return { ok: false, hadNonZero: false };
        }
        existing.inputTokens = mIn;
        existing.outputTokens = mOut;
        existing.cacheReadTokens = mCache;
      } else {
        acc.byModel.set(modelLabel, {
          model: modelLabel,
          inputTokens: rawInput,
          outputTokens: rawOutput,
          cacheReadTokens: rawCached,
          cacheCreateTokens: 0,
        });
      }
    }
  }
  return { ok: true, hadNonZero };
}

function parseAtomcodeIndexSnapshot(
  rawText: string,
  nativeId: string,
): { snapshot: SessionUsageSnapshot | null; workingDir: string; validMeta: boolean } {
  const parsed = parseJsonObject(rawText);
  if (!parsed || parsed.id !== nativeId) {
    return { snapshot: null, workingDir: '', validMeta: false };
  }
  if (parsed.v !== undefined && (!isNonNegativeInt(parsed.v) || parsed.v > MAX_ATOMCODE_META_VERSION)) {
    return { snapshot: null, workingDir: '', validMeta: false };
  }
  const workingDir = typeof parsed.working_dir === 'string' && parsed.working_dir.trim()
    ? normalizePath(parsed.working_dir.trim())
    : '';

  const rawTurns = parsed.turn_stats;
  const rawDetached = parsed.detached_model_usage;
  if (rawTurns !== undefined && (!Array.isArray(rawTurns) || rawTurns.length > MAX_ATOMCODE_TURN_STATS)) {
    return { snapshot: null, workingDir, validMeta: true };
  }
  if (rawDetached !== undefined && (!Array.isArray(rawDetached) || rawDetached.length > MAX_ATOMCODE_TURN_STATS)) {
    return { snapshot: null, workingDir, validMeta: true };
  }

  const turnStats = rawTurns ?? [];
  const snapshot = emptySnapshot();

  // 1. Cumulative tokens (live turns + archived/detached usage) + latest-turn delta.
  const acc: TokenAccumulator = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    latestModel: '',
    byModel: new Map(),
  };
  let tokensInvalid = false;
  let attributedTurns = 0;
  let lastTurnDelta: { in: number; out: number } | null = null;

  // Fold detached usage first so `latestModel` is overwritten by newer live turns.
  if (!foldModelUsageList(rawDetached, acc).ok) {
    tokensInvalid = true;
  }

  for (let i = 0; i < turnStats.length && !tokensInvalid; i++) {
    const turn = turnStats[i];
    if (!isRecord(turn)) {
      tokensInvalid = true;
      break;
    }
    const isLast = i === turnStats.length - 1;
    const turnTotals = isLast ? { input: 0, output: 0, cached: 0 } : undefined;
    const folded = foldModelUsageList(turn.model_usage, acc, turnTotals);
    if (!folded.ok) {
      tokensInvalid = true;
      break;
    }
    if (folded.hadNonZero) attributedTurns += 1;
    if (isLast && turnTotals) {
      const turnIn = addSafe(turnTotals.input, turnTotals.cached);
      if (turnIn === null) {
        tokensInvalid = true;
        break;
      }
      if (turnIn > 0 || turnTotals.output > 0) {
        lastTurnDelta = { in: turnIn, out: turnTotals.output };
      }
    }
  }

  if (!tokensInvalid) {
    const totalIn = addSafe(acc.inputTokens, acc.cacheReadTokens);
    if (totalIn !== null && (totalIn > 0 || acc.outputTokens > 0)) {
      const models = acc.byModel.size > 0 && acc.byModel.size <= 256
        ? [...acc.byModel.values()].sort((a, b) => a.model.localeCompare(b.model))
        : undefined;
      const tokens: SessionTokenUsage = {
        inputTokens: acc.inputTokens,
        outputTokens: acc.outputTokens,
        cacheReadTokens: acc.cacheReadTokens,
        cacheCreateTokens: 0,
        in: totalIn,
        out: acc.outputTokens,
        model: acc.latestModel,
        turns: attributedTurns > 0 ? attributedTurns : 1,
        ...(models ? { models } : {}),
      };
      snapshot.tokens = tokens;
      snapshot.turnTokens = lastTurnDelta;
    }
  }

  // 2. Live context occupancy from the latest turn that recorded provider occupancy.
  // Skip turns with used_tokens === 0 (e.g. cancelled before first provider reply)
  // without fabricating context from cumulative totals.
  for (let i = turnStats.length - 1; i >= 0; i--) {
    const turn = turnStats[i];
    if (!isRecord(turn)) break;
    const used = turn.used_tokens;
    const win = turn.ctx_window;
    if (used === undefined || used === 0) continue;
    if (!isNonNegativeInt(used)) break;
    if (win !== undefined && !isNonNegativeInt(win)) break;
    const context: SessionContextUsage = { usedTokens: used };
    if (win !== undefined && win > 0) {
      context.windowTokens = win;
      context.percentUsed = Math.round(Math.max(0, Math.min(1, used / win)) * 100);
    }
    snapshot.context = context;
    break;
  }

  return { snapshot, workingDir, validMeta: true };
}

/** Internal shared reader powering both `readAtomcodeUsage*` and duplicate-bucket
 *  disambiguation in `findAtomcodeSessionIndexPath`. Cache layers:
 *   1. Short 1s TTL fast path for `fresh === false` (zero syscalls; bounded
 *      staleness by design for Dashboard polling).
 *   2. Writable-tree ancestor no-follow (when `writableTreeRoot` is set) +
 *      sessions/bucket parent no-follow + leaf `lstat` stamp check
 *      (`dev/ino/size/mtimeNs/ctimeNs`) for `fresh === true` and TTL-expired
 *      reads. A stamp-equal hit is served stat-only (ZERO file reads/parse)
 *      only when the entry is sealed on a fine local timestamp quantum with no
 *      observed wall-clock rollback.
 *   3. Every other stamp-equal hit reads bounded bytes and compares SHA-256:
 *      a matching digest returns the cached snapshot without JSON.parse or
 *      turn-folding; a mismatch (same-stamp overwrite) re-parses. Every
 *      content read arms `contentDigest` for the current stamp. */
function readAtomcodeIndexEntry(
  indexPath: string,
  nativeId: string,
  fresh: boolean,
  writableTreeRoot?: string,
): AtomcodeCachedUsage | null {
  const key = `${indexPath}\0${nativeId}\0${writableTreeRoot ?? ''}`;
  const now = Date.now();
  const nowMono = monotonicNowMs();
  const previous = usageCache.get(key);

  if (!fresh && previous && now >= previous.at && now - previous.at < CACHE_TTL_MS) {
    // TTL observations maintain the wall-clock high-water so a later partial
    // rollback on a fresh read is detected against the most advanced wall time.
    previous.wallMs = observeWallHighWater(previous.wallMs, now).wallMs;
    setBoundedMap(usageCache, CACHE_MAX_ENTRIES, key, previous);
    return previous;
  }

  // Validate writable-tree ancestors (when set) and sessions/bucket parents
  // without following symlinks before stating or opening the leaf.
  const bucketDir = dirname(indexPath);
  const sessionsDir = dirname(bucketDir);
  if (
    (writableTreeRoot && !validateNoFollowUnderRoot(writableTreeRoot, indexPath))
    || !isRealDirectory(sessionsDir)
    || !isRealDirectory(bucketDir)
  ) {
    setBoundedMap(usageCache, CACHE_MAX_ENTRIES, key, {
      at: now,
      snapshot: null,
      mtimeMs: null,
      workingDir: '',
      validMeta: false,
      stamp: null,
      stabilityStartMono: nowMono,
      wallMs: now,
    });
    return null;
  }

  const leafStat = lstatBigIntOrNull(indexPath);
  if (!leafStat || !leafStat.isFile() || leafStat.size <= 0n || leafStat.size > BigInt(MAX_ATOMCODE_INDEX_BYTES)) {
    setBoundedMap(usageCache, CACHE_MAX_ENTRIES, key, {
      at: now,
      snapshot: null,
      mtimeMs: null,
      workingDir: '',
      validMeta: false,
      stamp: null,
      stabilityStartMono: nowMono,
      wallMs: now,
    });
    return null;
  }

  const leafStamp = fileStampFromBigIntStats(leafStat);
  if (previous && fileStampsEqual(previous.stamp, leafStamp)) {
    const wall = observeWallHighWater(previous.wallMs, now);
    const wallRolledBack = wall.rolledBack;
    if (
      previous.sealed === true
      && !hasCoarseTimestampQuantum(leafStat)
      && !wallRolledBack
    ) {
      previous.at = now;
      previous.wallMs = wall.wallMs;
      setBoundedMap(usageCache, CACHE_MAX_ENTRIES, key, previous);
      return previous;
    }

    // Content verification (digest) for unsealed/young/coarse/skew/rollback
    // hits. A matching digest proves unchanged content and skips parse/folding;
    // a mismatch is a same-stamp overwrite and starts a fresh period.
    const read = readRegularFileBounded(indexPath, MAX_ATOMCODE_INDEX_BYTES, writableTreeRoot);
    if (!read) {
      const negative: AtomcodeCachedUsage = {
        at: now,
        snapshot: null,
        mtimeMs: null,
        workingDir: '',
        validMeta: false,
        stamp: null,
        stabilityStartMono: nowMono,
        wallMs: wall.wallMs,
      };
      setBoundedMap(usageCache, CACHE_MAX_ENTRIES, key, negative);
      return null;
    }
    const digest = sha256Digest(read.buf);
    if (
      fileStampsEqual(previous.stamp, read.stamp)
      && previous.contentDigest !== undefined
      && previous.contentDigest.equals(digest)
    ) {
      // Same-stamp content unchanged. An observed wall rollback unconditionally
      // reopens the stability period (old age must not re-seal immediately);
      // ordinary verifications keep the existing start so continuous polling
      // can still age past the horizon and seal.
      if (wallRolledBack) {
        previous.stabilityStartMono = nowMono;
        previous.sealed = false;
      } else {
        previous.sealed = sealAfterVerification(previous.stabilityStartMono, nowMono);
      }
      previous.at = now;
      previous.wallMs = wall.wallMs;
      previous.mtimeMs = read.mtimeMs;
      setBoundedMap(usageCache, CACHE_MAX_ENTRIES, key, previous);
      return previous;
    }
    const parsed = parseAtomcodeIndexSnapshot(read.buf.toString('utf8'), nativeId);
    const entry: AtomcodeCachedUsage = {
      at: now,
      snapshot: parsed.snapshot,
      mtimeMs: read.mtimeMs,
      workingDir: parsed.workingDir,
      validMeta: parsed.validMeta,
      stamp: read.stamp,
      contentDigest: digest,
      stabilityStartMono: nowMono,
      wallMs: now,
      sealed: false,
    };
    setBoundedMap(usageCache, CACHE_MAX_ENTRIES, key, entry);
    return entry;
  }

  const read = readRegularFileBounded(indexPath, MAX_ATOMCODE_INDEX_BYTES, writableTreeRoot);
  if (!read) {
    setBoundedMap(usageCache, CACHE_MAX_ENTRIES, key, {
      at: now,
      snapshot: null,
      mtimeMs: null,
      workingDir: '',
      validMeta: false,
      stamp: null,
      stabilityStartMono: nowMono,
      wallMs: now,
    });
    return null;
  }
  const parsed = parseAtomcodeIndexSnapshot(read.buf.toString('utf8'), nativeId);
  const entry: AtomcodeCachedUsage = {
    at: now,
    snapshot: parsed.snapshot,
    mtimeMs: read.mtimeMs,
    workingDir: parsed.workingDir,
    validMeta: parsed.validMeta,
    stamp: read.stamp,
    contentDigest: sha256Digest(read.buf),
    stabilityStartMono: nowMono,
    wallMs: now,
    sealed: false,
  };
  setBoundedMap(usageCache, CACHE_MAX_ENTRIES, key, entry);
  return entry;
}

/** Read one frozen native AtomCode usage snapshot + its fd-verified `mtimeMs`
 *  from `<nativeId>.index`. Matches AtomCode's own `aggregate_session_cost` by
 *  summing both `turn_stats` and `detached_model_usage` (preserving monotonic
 *  cumulative totals across compaction/rewind) while keeping latest-turn
 *  `turnTokens` and live `context` (`used_tokens` / `ctx_window`) strictly
 *  separate from cumulative totals. */
export function readAtomcodeUsageWithMtime(
  indexPath: string,
  cliSessionId: string | undefined,
  fresh = false,
  writableTreeRoot?: string,
): { snapshot: SessionUsageSnapshot | null; mtimeMs: number | null } {
  const nativeId = normalizeAtomcodeNativeSessionId(cliSessionId);
  if (!indexPath || !nativeId) return { snapshot: null, mtimeMs: null };
  try {
    const entry = readAtomcodeIndexEntry(indexPath, nativeId, fresh, writableTreeRoot);
    if (!entry || !entry.snapshot) return { snapshot: null, mtimeMs: null };
    return {
      snapshot: cloneSnapshot(entry.snapshot),
      mtimeMs: entry.mtimeMs,
    };
  } catch {
    return { snapshot: null, mtimeMs: null };
  }
}

/** Read one frozen native AtomCode usage snapshot from `<nativeId>.index`. */
export function readAtomcodeUsage(
  indexPath: string,
  cliSessionId: string | undefined,
  fresh = false,
  writableTreeRoot?: string,
): SessionUsageSnapshot | null {
  return readAtomcodeUsageWithMtime(indexPath, cliSessionId, fresh, writableTreeRoot).snapshot;
}
