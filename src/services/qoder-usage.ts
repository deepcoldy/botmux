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
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  SessionContextUsage,
  SessionTokenUsage,
  SessionUsageSnapshot,
} from '../core/cost-calculator.js';
import type { ModelTokenUsage } from './model-token-usage.js';
import {
  isClaudeUserInterruptEvent,
  isPureToolResultUserEvent,
  isSyntheticUserPrefixEvent,
  type TranscriptEvent,
} from './claude-transcript.js';

/** Hard byte ceiling for reading one Qoder session JSONL file (matches cost-calculator). */
export const MAX_QODER_JSONL_BYTES = 64 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const CACHE_THROTTLE_MS = 1_000;
const PATH_MISS_TTL_MS = 1_000;
const USAGE_CACHE_MAX_ENTRIES = 128;
const PROJECTS_DIR_CACHE_MAX_ENTRIES = 64;
const SESSION_PATH_CACHE_MAX_ENTRIES = 256;
const MAX_MODEL_BUCKETS = 256;
const QODER_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

interface UsageCacheEntry {
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  checkedAtMs: number;
  snapshot: SessionUsageSnapshot;
}

interface DirStatSignature {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface ProjectsDirCacheEntry {
  sig: DirStatSignature;
  dirNames: string[];
}

interface SessionPathCacheEntry {
  path: string | null;
  checkedAtMs: number;
  projectsSig: DirStatSignature;
}

const usageCache = new Map<string, UsageCacheEntry>();
const projectsDirCache = new Map<string, ProjectsDirCacheEntry>();
const sessionPathCache = new Map<string, SessionPathCacheEntry>();

const emptySnapshot = (): SessionUsageSnapshot => ({
  context: null,
  tokens: null,
  turnTokens: null,
});

const cloneSnapshot = (snapshot: SessionUsageSnapshot): SessionUsageSnapshot =>
  structuredClone(snapshot);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isPositiveNumericOverflow = (value: unknown): boolean =>
  typeof value === 'number' && !Number.isNaN(value) && value > Number.MAX_SAFE_INTEGER;

const isSafeMicroCredits = (value: number): boolean =>
  Number.isFinite(value) && Number.isSafeInteger(Math.round(value * 1e6));

function isWithinTtl(nowMs: number, checkedAtMs: number, ttlMs: number): boolean {
  const elapsed = nowMs - checkedAtMs;
  return elapsed >= 0 && elapsed < ttlMs;
}

function trimLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 256) : undefined;
}

function addSafe(a: number, b: number): number | null {
  const sum = a + b;
  return Number.isSafeInteger(sum) ? sum : null;
}

function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

function expandHomePath(raw: string, homeDir: string = homedir()): string {
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return join(homeDir, raw.slice(2));
  }
  return raw;
}

/** Resolve the active Qoder config directory (`QODER_CONFIG_DIR` or `~/.qoder`).
 *  A relative override is anchored at the CLI worker's cwd (the session working
 *  directory), not the daemon's cwd. Absolute and ~ paths ignore baseCwd. */
export function defaultQoderConfigDir(env: NodeJS.ProcessEnv = process.env, baseCwd?: string): string {
  const homeDir = resolveHomeDir(env);
  const override = env.QODER_CONFIG_DIR?.trim();
  if (override) {
    return resolve(baseCwd?.trim() || process.cwd(), expandHomePath(override, homeDir));
  }
  return join(homeDir, '.qoder');
}

/** Validate and normalize a Qoder session ID fail-closed. Rejects path
 *  separators, traversal tokens, whitespace, NUL bytes, and oversized IDs. */
export function normalizeQoderSessionId(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return QODER_SESSION_ID_RE.test(trimmed) ? trimmed : null;
}

/** Compute Qoder's project directory slug for a working directory:
 *  canonicalize with `realpathSync` (falling back to lexical `resolve`), then
 *  replace every character outside `[a-zA-Z0-9-]` with `-`. */
export function qoderProjectSlug(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return '';
  const expanded = expandHomePath(trimmed);
  let canonical: string;
  try {
    canonical = realpathSync(expanded);
  } catch {
    canonical = resolve(expanded);
  }
  return canonical.replace(/[^a-zA-Z0-9-]/g, '-');
}

function candidateProjectSlugs(cwd: string): string[] {
  const trimmed = cwd.trim();
  if (!trimmed) return [];
  const expanded = expandHomePath(trimmed);
  const slugs: string[] = [];
  try {
    const realSlug = realpathSync(expanded).replace(/[^a-zA-Z0-9-]/g, '-');
    if (realSlug) slugs.push(realSlug);
  } catch {
    /* path may not exist on disk yet; fall through to lexical slug */
  }
  const lexicalSlug = resolve(expanded).replace(/[^a-zA-Z0-9-]/g, '-');
  if (lexicalSlug && !slugs.includes(lexicalSlug)) {
    slugs.push(lexicalSlug);
  }
  return slugs;
}

function lstatBigInt(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch {
    return null;
  }
}

function isRealDirectory(path: string): boolean {
  const st = lstatBigInt(path);
  return st !== null && st.isDirectory();
}

function dirSignature(st: BigIntStats): DirStatSignature {
  return {
    dev: st.dev,
    ino: st.ino,
    nlink: st.nlink,
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
  };
}

function sameDirSignature(a: DirStatSignature, b: DirStatSignature): boolean {
  return a.dev === b.dev
    && a.ino === b.ino
    && a.nlink === b.nlink
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs;
}

function evictOldestIfFull<K, V>(map: Map<K, V>, maxEntries: number, key: K): void {
  if (map.has(key)) {
    map.delete(key);
    return;
  }
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function touchCacheEntry<K, V>(map: Map<K, V>, key: K, entry: V): void {
  map.delete(key);
  map.set(key, entry);
}

function isSafeParentDirs(jsonlPath: string): boolean {
  const projectDir = dirname(jsonlPath);
  if (!isRealDirectory(projectDir)) return false;
  const projectsDir = dirname(projectDir);
  if (basename(projectsDir) === 'projects' && !isRealDirectory(projectsDir)) {
    return false;
  }
  return true;
}

function statSafeRegularJsonl(path: string): BigIntStats | null {
  if (!isSafeParentDirs(path)) return null;
  const st = lstatBigInt(path);
  if (!st || !st.isFile() || st.size > BigInt(MAX_QODER_JSONL_BYTES)) return null;
  return st;
}

function listProjectDirNamesCached(
  projectsRoot: string,
  projectsSt: BigIntStats,
  forceRefresh: boolean,
): string[] | null {
  const sig = dirSignature(projectsSt);
  const cached = projectsDirCache.get(projectsRoot);
  if (!forceRefresh && cached && sameDirSignature(cached.sig, sig)) {
    touchCacheEntry(projectsDirCache, projectsRoot, cached);
    return cached.dirNames;
  }
  let entries;
  try {
    entries = readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    projectsDirCache.delete(projectsRoot);
    return null;
  }
  const dirNames: string[] = [];
  for (const entry of entries) {
    // Dirent.isDirectory() returns false for symlinks, preventing directory escapes.
    if (!entry.isDirectory()) continue;
    if (entry.name === '.' || entry.name === '..' || /[\\/\0]/.test(entry.name)) continue;
    dirNames.push(entry.name);
  }
  evictOldestIfFull(projectsDirCache, PROJECTS_DIR_CACHE_MAX_ENTRIES, projectsRoot);
  projectsDirCache.set(projectsRoot, { sig, dirNames });
  return dirNames;
}

function selectNewestSafeJsonl(candidates: readonly string[]): string | null {
  let bestPath: string | null = null;
  let bestMtimeNs = -1n;
  for (const candidate of candidates) {
    const st = statSafeRegularJsonl(candidate);
    if (!st) continue;
    if (bestPath === null || st.mtimeNs > bestMtimeNs || (st.mtimeNs === bestMtimeNs && candidate < bestPath)) {
      bestPath = candidate;
      bestMtimeNs = st.mtimeNs;
    }
  }
  return bestPath;
}

function scanProjectDirsForSession(
  projectsRoot: string,
  dirNames: readonly string[],
  filename: string,
): string | null {
  return selectNewestSafeJsonl(dirNames.map(dirName => join(projectsRoot, dirName, filename)));
}

/** Locate `<configDir>/projects/<slug>/<sessionId>.jsonl` for a Qoder session.
 *  Tries canonicalized (`realpathSync`) and lexical `cwd` slugs first, then
 *  falls back to a directory-mtime-cached scan across `<configDir>/projects/*`.
 *  Rejects symlinked `projects/`, symlinked project dirs, and symlinked leaves. */
export function findQoderSessionJsonlPath(
  configDir: string,
  sessionId: string | undefined,
  cwd?: string,
  opts?: { fresh?: boolean },
): string | null {
  const id = normalizeQoderSessionId(sessionId);
  if (!id || !configDir) return null;

  const projectsRoot = join(configDir, 'projects');
  const projectsSt = lstatBigInt(projectsRoot);
  if (!projectsSt || !projectsSt.isDirectory()) return null;

  const filename = `${id}.jsonl`;
  const projectsSig = dirSignature(projectsSt);
  const cacheKey = `${projectsRoot}\0${id}`;
  const now = Date.now();

  // 1. Direct lookup via cwd slug(s) (realpath + lexical fallback). Both slugs
  //    can retain a copy of the same session, so use the same newest-mtime rule
  //    as fallback discovery instead of pinning the first existing candidate.
  if (cwd?.trim()) {
    const candidate = selectNewestSafeJsonl(
      candidateProjectSlugs(cwd).map(slug => join(projectsRoot, slug, filename)),
    );
    if (candidate) {
      evictOldestIfFull(sessionPathCache, SESSION_PATH_CACHE_MAX_ENTRIES, cacheKey);
      sessionPathCache.set(cacheKey, { path: candidate, checkedAtMs: now, projectsSig });
      return candidate;
    }
  }

  // 2. Ordinary lookups can retain a verified positive hit. A fresh lookup must
  //    recompare every duplicate: another project copy may have become active
  //    since the path was cached even when `projects/` itself did not change.
  const cached = sessionPathCache.get(cacheKey);
  if (cached) {
    if (cached.path !== null && !opts?.fresh) {
      if (statSafeRegularJsonl(cached.path)) {
        touchCacheEntry(sessionPathCache, cacheKey, cached);
        return cached.path;
      }
      sessionPathCache.delete(cacheKey);
    } else if (cached.path === null) {
      if (
        !opts?.fresh
        && sameDirSignature(cached.projectsSig, projectsSig)
        && isWithinTtl(now, cached.checkedAtMs, PATH_MISS_TTL_MS)
      ) {
        touchCacheEntry(sessionPathCache, cacheKey, cached);
        return null;
      }
    }
  }

  // 3. Fallback scan across `<configDir>/projects/*/<sessionId>.jsonl`. Fresh
  //    lookups also refresh the directory list so a same-timestamp new project
  //    cannot remain hidden behind either directory or positive-path caches.
  const dirNames = listProjectDirNamesCached(projectsRoot, projectsSt, opts?.fresh === true);
  const found = dirNames ? scanProjectDirsForSession(projectsRoot, dirNames, filename) : null;

  evictOldestIfFull(sessionPathCache, SESSION_PATH_CACHE_MAX_ENTRIES, cacheKey);
  sessionPathCache.set(cacheKey, { path: found, checkedAtMs: now, projectsSig });
  return found;
}

// Darwin's O_NOFOLLOW covers only the leaf; O_NOFOLLOW_ANY atomically rejects
// symlinks in every component. Do not combine the two flags (Darwin returns
// EINVAL). Keep in sync with the platform value used by core/skills/snapshot.
const O_NOFOLLOW_ANY_DARWIN = 0x20000000;

/** Lexically prove that candidate is strictly below the host-trusted writable
 *  tree root and return every component that the anchored open must walk. */
function qoderPathComponentsUnderRoot(root: string, candidate: string): string[] | null {
  if (!root || root.includes('\0') || !candidate || candidate.includes('\0')) return null;
  const resolvedRoot = resolve(root);
  const suffix = relative(resolvedRoot, resolve(candidate));
  if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) return null;
  const parts = suffix.split(sep).filter(Boolean);
  return parts.length > 0 ? parts : null;
}

/** Cache hits do not open the leaf, so revalidate every agent-writable ancestor
 *  before trusting their stat signature. The anchored open below still closes
 *  the check→open race when a reparse is required. */
function validateQoderNoFollowUnderRoot(root: string, candidate: string): boolean {
  const components = qoderPathComponentsUnderRoot(root, candidate);
  if (!components) return false;
  const resolvedRoot = resolve(root);
  if (!isRealDirectory(resolvedRoot)) return false;
  let current = resolvedRoot;
  for (let i = 0; i < components.length; i++) {
    current = join(current, components[i]!);
    const st = lstatBigInt(current);
    if (!st) return false;
    if (i === components.length - 1) return st.isFile();
    if (!st.isDirectory()) return false;
  }
  return false;
}

/** Open a transcript below an agent-writable BOT_HOME/scratch tree without
 *  canonicalizing any component below the trusted root. Linux pins every
 *  directory inode before descending, so a concurrent rename/symlink swap
 *  either fails closed or keeps reading the originally pinned tree. */
function openQoderJsonlUnderWritableRoot(jsonlPath: string, writableTreeRoot: string): number {
  if (!jsonlPath || jsonlPath.includes('\0') || !writableTreeRoot || writableTreeRoot.includes('\0')) {
    throw new Error('invalid Qoder JSONL or writable-tree root path');
  }
  const resolvedRoot = resolve(writableTreeRoot);
  const components = qoderPathComponentsUnderRoot(resolvedRoot, jsonlPath);
  if (!components || !isRealDirectory(resolvedRoot)) {
    throw new Error('Qoder JSONL is not strictly below its trusted writable-tree root');
  }

  if (process.platform === 'darwin') {
    // Only the host-trusted root is canonicalized (its ancestors may include a
    // supported symlinked HOME). O_NOFOLLOW_ANY protects every component below
    // it, including the Qoder config root; that root itself is never realpath'd.
    const canonicalRoot = realpathSync(resolvedRoot);
    return openSync(
      join(canonicalRoot, ...components),
      constants.O_RDONLY | constants.O_NONBLOCK | O_NOFOLLOW_ANY_DARWIN,
    );
  }
  if (process.platform !== 'linux') {
    throw new Error(`unsupported secure Qoder JSONL platform: ${process.platform}`);
  }

  let directoryFd = openSync(
    resolvedRoot,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    for (let i = 0; i < components.length - 1; i++) {
      const nextFd = openSync(
        `/proc/self/fd/${directoryFd}/${components[i]}`,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try { closeSync(directoryFd); } catch { /* best effort */ }
      directoryFd = nextFd;
    }
    return openSync(
      `/proc/self/fd/${directoryFd}/${components[components.length - 1]}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } finally {
    try { closeSync(directoryFd); } catch { /* best effort */ }
  }
}

function qoderMtimeMs(mtimeNs: bigint): number | undefined {
  const value = Number(mtimeNs) / 1e6;
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

interface QoderJsonlOpenPlan {
  /** Canonical parent above the security boundary, plus the non-followed root. */
  authorityRoot: string;
  /** Project directory below `projects/`, when the path has that shape. */
  projectDir?: string;
  leafName: string;
}

function qoderJsonlOpenPlan(jsonlPath: string): QoderJsonlOpenPlan {
  if (!jsonlPath || jsonlPath.includes('\0')) {
    throw new Error('invalid Qoder JSONL path');
  }
  const normalized = resolve(jsonlPath);
  const parentDir = dirname(normalized);
  const leafName = basename(normalized);
  if (parentDir === normalized || !leafName) {
    throw new Error('Qoder JSONL path must point to a file below a directory');
  }
  const projectsDir = dirname(parentDir);
  const underProjects = basename(projectsDir) === 'projects';
  const authorityRoot = underProjects ? projectsDir : parentDir;
  // Only ancestors ABOVE `projects/` (or above the direct parent for a generic
  // JSONL path) are canonicalized. This preserves the supported symlinked-HOME
  // layout while leaving the security-critical directory itself to O_NOFOLLOW.
  const canonicalAuthorityParent = realpathSync(dirname(authorityRoot));
  return {
    authorityRoot: join(canonicalAuthorityParent, basename(authorityRoot)),
    ...(underProjects ? { projectDir: basename(parentDir) } : {}),
    leafName,
  };
}

function openQoderJsonlDirectNoSymlinks(jsonlPath: string): number {
  const plan = qoderJsonlOpenPlan(jsonlPath);
  const parentPath = plan.projectDir
    ? join(plan.authorityRoot, plan.projectDir)
    : plan.authorityRoot;
  if (process.platform === 'darwin') {
    return openSync(
      join(parentPath, plan.leafName),
      constants.O_RDONLY | constants.O_NONBLOCK | O_NOFOLLOW_ANY_DARWIN,
    );
  }
  if (process.platform !== 'linux') {
    throw new Error(`unsupported secure Qoder JSONL platform: ${process.platform}`);
  }

  let authorityFd: number | undefined;
  let projectFd: number | undefined;
  try {
    authorityFd = openSync(
      plan.authorityRoot,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const leafParentFd = plan.projectDir
      ? (projectFd = openSync(
        `/proc/self/fd/${authorityFd}/${plan.projectDir}`,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      ))
      : authorityFd;
    return openSync(
      `/proc/self/fd/${leafParentFd}/${plan.leafName}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } finally {
    if (projectFd !== undefined) {
      try { closeSync(projectFd); } catch { /* best effort */ }
    }
    if (authorityFd !== undefined) {
      try { closeSync(authorityFd); } catch { /* best effort */ }
    }
  }
}

/** Open a regular JSONL leaf without a check-then-open window on its protected
 *  parents. Linux holds directory capabilities and opens through /proc/self/fd,
 *  so later renames/symlink swaps cannot redirect the leaf. Darwin checks every
 *  path component atomically with O_NOFOLLOW_ANY. Verifies `fstatSync(fd).isFile()`
 *  before returning so FIFOs, directories, and device nodes fail closed with
 *  zero descriptor leaks. */
export function openQoderJsonlNoSymlinks(jsonlPath: string, writableTreeRoot?: string): number {
  const fd = writableTreeRoot !== undefined
    ? openQoderJsonlUnderWritableRoot(jsonlPath, writableTreeRoot)
    : openQoderJsonlDirectNoSymlinks(jsonlPath);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error('refusing to open non-regular Qoder JSONL file');
    }
    return fd;
  } catch (err) {
    try { closeSync(fd); } catch { /* best effort */ }
    throw err;
  }
}

interface QoderJsonlReadResult {
  content: string;
  stat: BigIntStats;
  measuredAtMs?: number;
}

type QoderJsonlReadOutcome =
  | { status: 'stable'; result: QoderJsonlReadResult }
  | { status: 'unstable' }
  | null;

function readRegularJsonlBoundedOnce(
  jsonlPath: string,
  writableTreeRoot?: string,
): QoderJsonlReadOutcome {
  let fd: number | undefined;
  try {
    fd = openQoderJsonlNoSymlinks(jsonlPath, writableTreeRoot);
    const openedFd = fd;
    const stat = fstatSync(openedFd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_QODER_JSONL_BYTES)) return null;
    if (stat.size === 0n) {
      // Keep the empty content paired with the pre-read stat. A later append is
      // visible to the next path stat instead of stamping its mtime onto ''.
      const measuredAtMs = qoderMtimeMs(stat.mtimeNs);
      return {
        status: 'stable',
        result: { content: '', stat, ...(measuredAtMs !== undefined ? { measuredAtMs } : {}) },
      };
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Number(stat.size), READ_CHUNK_BYTES);
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const bytesRead = readSync(openedFd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > MAX_QODER_JSONL_BYTES) return null;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }

    const content = Buffer.concat(chunks, total).toString('utf8');
    const current = fstatSync(openedFd, { bigint: true });
    if (!current.isFile() || current.size > BigInt(MAX_QODER_JSONL_BYTES)) return null;
    // A non-empty read is a snapshot only when the same descriptor retained its
    // full signature across the read. This covers same-size rewrites as well as
    // append/truncate interleavings. Even when every appended byte was consumed,
    // retrying once from that new boundary is preferable to pairing content with
    // a stat observed before some of those bytes were written. As with the
    // existing unchanged-cache contract, a same-size rewrite that restores mtime
    // and stays within the inode clock's ctime granularity is not observable from
    // stat alone; this guard does not claim content-level detection of that case.
    const stable = current.dev === stat.dev
      && current.ino === stat.ino
      && current.size === stat.size
      && current.size === BigInt(total)
      && current.mtimeNs === stat.mtimeNs
      && current.ctimeNs === stat.ctimeNs;
    if (!stable) return { status: 'unstable' };
    const measuredAtMs = qoderMtimeMs(current.mtimeNs);
    return {
      status: 'stable',
      result: {
        content,
        stat: current,
        ...(measuredAtMs !== undefined ? { measuredAtMs } : {}),
      },
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** Open and read a regular JSONL file strictly bounded to `MAX_QODER_JSONL_BYTES`
 *  without following protected-parent/leaf symlinks or stalling on a FIFO. Retry
 *  concurrent non-empty mutations a bounded number of times. Report persistent
 *  instability separately so the caller can retain a compatible stable cache;
 *  malformed, oversized, or unsafe opens still fail closed. */
function readRegularJsonlBounded(
  jsonlPath: string,
  writableTreeRoot?: string,
): QoderJsonlReadOutcome {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = readRegularJsonlBoundedOnce(jsonlPath, writableTreeRoot);
    if (result === null) return null;
    if (result.status === 'stable') return result;
  }
  return { status: 'unstable' };
}

interface QoderContextRatio {
  value: number;
  /** Context-relevant token total captured on the SAME JSONL line as ratio. */
  usedTokens: number;
  order: number;
}

interface AssistantUsageRecord {
  aliases: Set<string>;
  turnIndex: number;
  createdOrder: number;
  order: number;
  model: string;
  modelOrder: number;
  fallbackModel?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  credits?: number;
  creditsOverflow?: boolean;
  /** Last positive assignment OR explicit non-billable clear. */
  creditsOrder: number;
  billable?: boolean;
  billableOrder: number;
  contextOverflow?: boolean;
  contextRatio?: QoderContextRatio;
  contextWindow?: number;
  contextWindowOrder: number;
}

function contextRelevantTokens(rec: AssistantUsageRecord): number | null {
  if (rec.contextOverflow) return null;
  const used = rec.inputTokens + rec.cacheReadTokens + rec.cacheCreateTokens;
  return Number.isSafeInteger(used) ? used : null;
}

function hasMeaningfulUserContentBlock(blocks: readonly unknown[]): boolean {
  for (const block of blocks) {
    if (typeof block === 'string') {
      if (block.trim().length > 0) return true;
      continue;
    }
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
      return true;
    }
    if (block.type === 'image' || block.type === 'document') {
      return true;
    }
    // Mirror the ACP prompt-block contract for resource-only human prompts.
    if (block.type === 'resource_link') {
      if (typeof block.uri === 'string' && block.uri.trim().length > 0
        && typeof block.name === 'string') {
        return true;
      }
    }
    if (block.type === 'resource') {
      const resource = block.resource;
      if (isRecord(resource)
        && typeof resource.uri === 'string' && resource.uri.trim().length > 0
        && (typeof resource.text === 'string' || typeof resource.blob === 'string')) {
        return true;
      }
    }
  }
  return false;
}

function isMeaningfulQoderUserEvent(ev: Record<string, unknown>): boolean {
  if (ev.isMeta === true || ev.isCompactSummary === true || ev.isSidechain === true) {
    return false;
  }
  const msg = isRecord(ev.message) ? ev.message : undefined;
  if (!msg) return false;
  const transcriptEvent = ev as TranscriptEvent;
  if (isClaudeUserInterruptEvent(transcriptEvent)) return false;
  const content = msg.content;
  if (typeof content === 'string') {
    return content.trim().length > 0 && !isSyntheticUserPrefixEvent(transcriptEvent);
  }
  if (Array.isArray(content)) {
    if (content.length === 0 || isPureToolResultUserEvent(content)) return false;
    // Tool results are intra-turn transport. Require at least one substantive
    // non-tool payload block, then classify it against Claude's interrupt and
    // synthetic-prefix lists rather than treating empty/whitespace arrays as a
    // fresh human prompt.
    const nonToolContent = content.filter(block => !(isRecord(block) && block.type === 'tool_result'));
    if (nonToolContent.length === 0 || !hasMeaningfulUserContentBlock(nonToolContent)) {
      return false;
    }
    // Bare string items follow the same interrupt/synthetic classification as
    // the scalar string branch; the shared Claude classifiers only inspect text
    // and content fields on object blocks.
    const normalizedNonToolContent = nonToolContent.map(block =>
      typeof block === 'string' ? { type: 'text', text: block } : block
    );
    const nonToolEvent = {
      ...ev,
      message: { ...msg, content: normalizedNonToolContent },
    } as TranscriptEvent;
    return !isClaudeUserInterruptEvent(nonToolEvent) && !isSyntheticUserPrefixEvent(nonToolEvent);
  }
  return false;
}

function clampPercentFromRatio(ratio: number): number {
  return Math.min(100, Math.max(0, Math.round(ratio * 100)));
}

function roundCredits(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** Merge two records when a later line proves that independently-seen message
 *  and request aliases identify the same assistant message. Every "last value"
 *  field carries its own order so merging cannot depend on which alias happened
 *  to be encountered first. Moving the smaller alias set keeps repeated unions
 *  bounded rather than repeatedly rewriting one large alias namespace. */
function mergeQoderUsageRecords(
  a: AssistantUsageRecord,
  b: AssistantUsageRecord,
  recordByAlias: Map<string, AssistantUsageRecord>,
  records: Set<AssistantUsageRecord>,
): AssistantUsageRecord {
  const [target, source] = a.aliases.size >= b.aliases.size ? [a, b] : [b, a];
  const earliest = a.createdOrder <= b.createdOrder ? a : b;
  target.turnIndex = earliest.turnIndex;
  target.createdOrder = earliest.createdOrder;
  target.fallbackModel = earliest.fallbackModel;
  target.order = Math.max(a.order, b.order);

  const latestModel = a.modelOrder >= b.modelOrder ? a : b;
  target.model = latestModel.model;
  target.modelOrder = latestModel.modelOrder;

  target.inputTokens = Math.max(a.inputTokens, b.inputTokens);
  target.outputTokens = Math.max(a.outputTokens, b.outputTokens);
  target.cacheReadTokens = Math.max(a.cacheReadTokens, b.cacheReadTokens);
  target.cacheCreateTokens = Math.max(a.cacheCreateTokens, b.cacheCreateTokens);

  const latestCredits = a.creditsOrder >= b.creditsOrder ? a : b;
  target.credits = latestCredits.credits;
  target.creditsOverflow = latestCredits.creditsOverflow;
  target.creditsOrder = latestCredits.creditsOrder;
  const latestBillable = a.billableOrder >= b.billableOrder ? a : b;
  target.billable = latestBillable.billable;
  target.billableOrder = latestBillable.billableOrder;

  target.contextOverflow = (a.contextOverflow || b.contextOverflow) ? true : undefined;
  const latestRatio = (a.contextRatio?.order ?? -1) >= (b.contextRatio?.order ?? -1) ? a : b;
  target.contextRatio = latestRatio.contextRatio;
  const latestWindow = a.contextWindowOrder >= b.contextWindowOrder ? a : b;
  target.contextWindow = latestWindow.contextWindow;
  target.contextWindowOrder = latestWindow.contextWindowOrder;

  for (const alias of source.aliases) {
    recordByAlias.set(alias, target);
    target.aliases.add(alias);
  }
  source.aliases.clear();
  records.delete(source);
  records.add(target);
  return target;
}

/** Parse raw Qoder JSONL content into a normalized `SessionUsageSnapshot`.
 *  Deduplicates multi-block assistant lines sharing the same `message.id` or
 *  `request_id` so credits and token counts are never double-counted. */
export function parseQoderUsageJsonl(content: string): SessionUsageSnapshot {
  const snapshot = emptySnapshot();
  if (!content) return snapshot;

  let runtimeModel: string | undefined;
  let runtimeReasoningEffort: string | undefined;
  let runtimeContextWindow: number | undefined;
  let currentTurnIndex = 0;
  let tokenOverflow = false;

  const recordByAlias = new Map<string, AssistantUsageRecord>();
  const records = new Set<AssistantUsageRecord>();

  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]?.trim();
    if (!rawLine) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      // Tolerate truncated trailing partial lines or corrupt lines without failing the session.
      continue;
    }
    if (!isRecord(parsed)) continue;

    const eventType = parsed.type;
    if (eventType === 'runtime-config') {
      if ('model' in parsed) {
        runtimeModel = trimLabel(parsed.model);
      }
      if ('reasoningEffort' in parsed) {
        runtimeReasoningEffort = trimLabel(parsed.reasoningEffort);
      }
      if ('contextWindow' in parsed) {
        runtimeContextWindow = isPositiveInt(parsed.contextWindow)
          ? parsed.contextWindow
          : undefined;
      }
      continue;
    }

    if (eventType === 'user') {
      if (isMeaningfulQoderUserEvent(parsed)) {
        currentTurnIndex += 1;
      }
      continue;
    }

    if (eventType !== 'assistant' || parsed.isSidechain === true) continue;
    const msg = isRecord(parsed.message) ? parsed.message : null;
    if (!msg) continue;
    const usage = isRecord(msg.usage) ? msg.usage : null;
    if (!usage) continue;

    const messageId = trimLabel(msg.id);
    const requestId = trimLabel(usage.request_id)
      ?? trimLabel(parsed.requestId)
      ?? trimLabel(parsed.request_id);

    const aliasKeys = [
      ...(messageId ? [`mid:${messageId}`] : []),
      ...(requestId ? [`rid:${requestId}`] : []),
    ];
    const linked = [...new Set(
      aliasKeys
        .map(alias => recordByAlias.get(alias))
        .filter((record): record is AssistantUsageRecord => record !== undefined),
    )];
    let rec = linked[0];
    if (!rec) {
      rec = {
        aliases: new Set(),
        turnIndex: currentTurnIndex,
        createdOrder: i,
        order: i,
        model: '',
        modelOrder: -1,
        ...(runtimeModel !== undefined ? { fallbackModel: runtimeModel } : {}),
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        creditsOrder: -1,
        billableOrder: -1,
        contextWindowOrder: -1,
      };
    } else {
      for (let j = 1; j < linked.length; j++) {
        rec = mergeQoderUsageRecords(rec, linked[j]!, recordByAlias, records);
      }
    }
    records.add(rec);
    rec.order = i;
    for (const alias of aliasKeys) {
      recordByAlias.set(alias, rec);
      rec.aliases.add(alias);
    }
    if (runtimeContextWindow !== undefined) {
      rec.contextWindow = runtimeContextWindow;
      rec.contextWindowOrder = i;
    }

    const msgModel = trimLabel(msg.model);
    if (msgModel && msgModel !== '<synthetic>') {
      rec.model = msgModel;
      rec.modelOrder = i;
    }

    if (isNonNegativeInt(usage.input_tokens)) {
      rec.inputTokens = Math.max(rec.inputTokens, usage.input_tokens);
    } else if (isPositiveNumericOverflow(usage.input_tokens)) {
      tokenOverflow = true;
      rec.contextOverflow = true;
    }
    if (isNonNegativeInt(usage.output_tokens)) {
      rec.outputTokens = Math.max(rec.outputTokens, usage.output_tokens);
    } else if (isPositiveNumericOverflow(usage.output_tokens)) {
      tokenOverflow = true;
    }
    if (isNonNegativeInt(usage.cache_read_input_tokens)) {
      rec.cacheReadTokens = Math.max(rec.cacheReadTokens, usage.cache_read_input_tokens);
    } else if (isPositiveNumericOverflow(usage.cache_read_input_tokens)) {
      tokenOverflow = true;
      rec.contextOverflow = true;
    }
    if (isNonNegativeInt(usage.cache_creation_input_tokens)) {
      rec.cacheCreateTokens = Math.max(rec.cacheCreateTokens, usage.cache_creation_input_tokens);
    } else if (isPositiveNumericOverflow(usage.cache_creation_input_tokens)) {
      tokenOverflow = true;
      rec.contextOverflow = true;
    }

    if (usage.billable === false) {
      rec.billable = false;
      rec.billableOrder = i;
      rec.credits = undefined;
      rec.creditsOverflow = undefined;
      rec.creditsOrder = i;
    } else {
      if (usage.billable === true) {
        rec.billable = true;
        rec.billableOrder = i;
      }
      if (
        isPositiveNumericOverflow(usage.credits)
        || (typeof usage.credits === 'number' && !Number.isNaN(usage.credits) && usage.credits > 0 && !isSafeMicroCredits(usage.credits))
      ) {
        rec.credits = undefined;
        rec.creditsOverflow = true;
        rec.creditsOrder = i;
      } else if (isNonNegativeFinite(usage.credits) && usage.credits > 0) {
        rec.credits = usage.credits;
        rec.creditsOverflow = undefined;
        rec.creditsOrder = i;
      }
    }

    if (isNonNegativeFinite(usage.context_usage_ratio)) {
      const usedTokens = contextRelevantTokens(rec);
      // A native ratio is valid only with the token measurement on this line.
      // Later token-only blocks may advance the maxima; final rendering then
      // recomputes from a known window or omits the now-stale percentage.
      rec.contextRatio = usedTokens === null ? undefined : {
        value: usage.context_usage_ratio,
        usedTokens,
        order: i,
      };
    }
  }

  const orderedRecords = [...records].sort((a, b) => a.order - b.order);

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreateTokens = 0;
  let tokenTurns = 0;
  let turnInputTokens = 0;
  let turnOutputTokens = 0;
  let latestAssistantModel: string | undefined;
  let totalCredits = 0;
  let creditsOverflow = false;
  const byModel = new Map<string, ModelTokenUsage>();

  for (const rec of orderedRecords) {
    if (rec.model) latestAssistantModel = rec.model;
    if (rec.billable !== false) {
      if (rec.creditsOverflow) {
        creditsOverflow = true;
      } else if (rec.credits !== undefined && rec.credits > 0) {
        totalCredits += rec.credits;
        if (!isSafeMicroCredits(totalCredits)) {
          creditsOverflow = true;
        }
      }
    }

    const hasTokens = rec.inputTokens > 0
      || rec.outputTokens > 0
      || rec.cacheReadTokens > 0
      || rec.cacheCreateTokens > 0;
    if (!hasTokens || tokenOverflow) continue;

    const nextIn = addSafe(inputTokens, rec.inputTokens);
    const nextOut = addSafe(outputTokens, rec.outputTokens);
    const nextCacheRead = addSafe(cacheReadTokens, rec.cacheReadTokens);
    const nextCacheCreate = addSafe(cacheCreateTokens, rec.cacheCreateTokens);
    if (nextIn === null || nextOut === null || nextCacheRead === null || nextCacheCreate === null) {
      tokenOverflow = true;
      continue;
    }
    inputTokens = nextIn;
    outputTokens = nextOut;
    cacheReadTokens = nextCacheRead;
    cacheCreateTokens = nextCacheCreate;
    tokenTurns += 1;

    if (rec.turnIndex === currentTurnIndex) {
      const nextTurnIn = addSafe(turnInputTokens, rec.inputTokens + rec.cacheCreateTokens);
      const nextTurnOut = addSafe(turnOutputTokens, rec.outputTokens);
      if (nextTurnIn === null || nextTurnOut === null) {
        tokenOverflow = true;
        continue;
      }
      turnInputTokens = nextTurnIn;
      turnOutputTokens = nextTurnOut;
    }

    const modelKey = rec.model || rec.fallbackModel || '';
    const existing = byModel.get(modelKey);
    if (existing) {
      const mIn = addSafe(existing.inputTokens, rec.inputTokens);
      const mOut = addSafe(existing.outputTokens, rec.outputTokens);
      const mRead = addSafe(existing.cacheReadTokens, rec.cacheReadTokens);
      const mCreate = addSafe(existing.cacheCreateTokens, rec.cacheCreateTokens);
      if (mIn === null || mOut === null || mRead === null || mCreate === null) {
        tokenOverflow = true;
        continue;
      }
      existing.inputTokens = mIn;
      existing.outputTokens = mOut;
      existing.cacheReadTokens = mRead;
      existing.cacheCreateTokens = mCreate;
    } else if (byModel.size <= MAX_MODEL_BUCKETS) {
      byModel.set(modelKey, {
        model: modelKey,
        inputTokens: rec.inputTokens,
        outputTokens: rec.outputTokens,
        cacheReadTokens: rec.cacheReadTokens,
        cacheCreateTokens: rec.cacheCreateTokens,
      });
    }
  }

  if (!tokenOverflow) {
    const cacheTotal = addSafe(cacheReadTokens, cacheCreateTokens);
    const totalIn = cacheTotal !== null ? addSafe(inputTokens, cacheTotal) : null;
    if (totalIn !== null && (totalIn > 0 || outputTokens > 0)) {
      const models = byModel.size > 0 && byModel.size <= MAX_MODEL_BUCKETS
        ? [...byModel.values()].sort((a, b) => a.model.localeCompare(b.model))
        : undefined;
      const tokens: SessionTokenUsage = {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreateTokens,
        in: totalIn,
        out: outputTokens,
        model: latestAssistantModel ?? runtimeModel ?? '',
        turns: tokenTurns > 0 ? tokenTurns : 1,
        ...(models ? { models } : {}),
      };
      snapshot.tokens = tokens;
      if (turnInputTokens > 0 || turnOutputTokens > 0) {
        snapshot.turnTokens = { in: turnInputTokens, out: turnOutputTokens };
      }
    }
  }

  // Latest context occupancy: walk newest-first to skip trailing empty/thinking-only
  // records without erasing the last valid context measurement.
  for (let i = orderedRecords.length - 1; i >= 0; i--) {
    const rec = orderedRecords[i]!;
    const usedTokens = contextRelevantTokens(rec);
    // Known-positive but unsafe arithmetic is not a ratio-only measurement.
    // Fail closed instead of displaying 0% or reviving an older context value.
    if (usedTokens === null) break;
    if (usedTokens > 0) {
      const windowTokens = rec.contextWindow ?? runtimeContextWindow;
      const context: SessionContextUsage = { usedTokens };
      if (windowTokens !== undefined) {
        context.windowTokens = windowTokens;
      }
      if (rec.contextRatio?.usedTokens === usedTokens) {
        context.percentUsed = clampPercentFromRatio(rec.contextRatio.value);
      } else if (windowTokens !== undefined) {
        context.percentUsed = clampPercentFromRatio(usedTokens / windowTokens);
      }
      snapshot.context = context;
      break;
    }
    if (rec.contextRatio?.usedTokens === 0) {
      snapshot.context = {
        usedTokens: 0,
        percentUsed: clampPercentFromRatio(rec.contextRatio.value),
      };
      break;
    }
  }

  const effectiveModel = runtimeModel ?? latestAssistantModel;
  if (effectiveModel) snapshot.model = effectiveModel;
  if (runtimeReasoningEffort) snapshot.reasoningEffort = runtimeReasoningEffort;

  if (!creditsOverflow && totalCredits > 0 && isSafeMicroCredits(totalCredits)) {
    const rounded = roundCredits(totalCredits);
    if (Number.isFinite(rounded) && rounded > 0) snapshot.credits = rounded;
  }

  return snapshot;
}

/** Read one Qoder session usage snapshot from `<sessionId>.jsonl`.
 *  Uses a symlink-safe `O_NOFOLLOW | O_NONBLOCK` bounded reader with
 *  `dev + ino + mtimeNs + ctimeNs + size` stat-caching:
 *  - Unchanged file (`dev + ino + mtimeNs + ctimeNs + size`) short-circuits
 *    immediately, even when `fresh` is true.
 *  - Grown file within `CACHE_THROTTLE_MS` reuses cache when `!fresh`, and
 *    reparses immediately when `fresh` is true or when the file shrank/truncated.
 *  `writableTreeRoot` marks an agent-writable BOT_HOME/scratch tree: every
 *  component below that trusted root is revalidated on cache hits and opened
 *  through pinned directory descriptors on reads. The returned mtime comes
 *  from the same opened descriptor as the content, never a second path open. */
export function readQoderUsageWithMtime(
  rawJsonlPath: string,
  opts: { fresh?: boolean; writableTreeRoot?: string } = {},
): { snapshot: SessionUsageSnapshot; measuredAtMs?: number } | null {
  if (!rawJsonlPath || rawJsonlPath.includes('\0')) return null;
  if (opts.writableTreeRoot !== undefined && (!opts.writableTreeRoot || opts.writableTreeRoot.includes('\0'))) {
    return null;
  }
  const jsonlPath = resolve(rawJsonlPath);
  const fresh = opts.fresh === true;

  if (opts.writableTreeRoot !== undefined && !validateQoderNoFollowUnderRoot(opts.writableTreeRoot, jsonlPath)) {
    usageCache.delete(jsonlPath);
    return null;
  }

  if (!isSafeParentDirs(jsonlPath)) {
    usageCache.delete(jsonlPath);
    return null;
  }

  const st = lstatBigInt(jsonlPath);
  if (!st || !st.isFile() || st.size > BigInt(MAX_QODER_JSONL_BYTES)) {
    usageCache.delete(jsonlPath);
    return null;
  }

  const now = Date.now();
  const cached = usageCache.get(jsonlPath);
  const cachedResult = (entry: UsageCacheEntry) => {
    const measuredAtMs = qoderMtimeMs(entry.mtimeNs);
    return {
      snapshot: cloneSnapshot(entry.snapshot),
      ...(measuredAtMs !== undefined ? { measuredAtMs } : {}),
    };
  };
  if (cached && cached.dev === st.dev && cached.ino === st.ino) {
    const unchanged = cached.mtimeNs === st.mtimeNs
      && cached.ctimeNs === st.ctimeNs
      && cached.size === st.size;
    if (unchanged) {
      touchCacheEntry(usageCache, jsonlPath, cached);
      return cachedResult(cached);
    }
    const truncated = st.size < cached.size;
    if (!fresh && !truncated && isWithinTtl(now, cached.checkedAtMs, CACHE_THROTTLE_MS)) {
      touchCacheEntry(usageCache, jsonlPath, cached);
      return cachedResult(cached);
    }
  }

  const readOutcome = readRegularJsonlBounded(jsonlPath, opts.writableTreeRoot);
  if (readOutcome === null) {
    usageCache.delete(jsonlPath);
    return null;
  }
  if (readOutcome.status === 'unstable') {
    // A writer that never stabilizes must not erase a newer compatible JSONL
    // snapshot and thereby let an older live ACP context win by default. Keep
    // both the last stable content and its original stat/timestamp; do not
    // re-anchor checkedAtMs, so a later lookup retries rather than extending
    // this fallback as a fresh observation. A missing/inode-mismatched cache
    // has no such safe fallback and remains fail-closed.
    if (cached && cached.dev === st.dev && cached.ino === st.ino) {
      touchCacheEntry(usageCache, jsonlPath, cached);
      return cachedResult(cached);
    }
    usageCache.delete(jsonlPath);
    return null;
  }
  const read = readOutcome.result;

  const snapshot = parseQoderUsageJsonl(read.content);
  evictOldestIfFull(usageCache, USAGE_CACHE_MAX_ENTRIES, jsonlPath);
  usageCache.set(jsonlPath, {
    dev: read.stat.dev,
    ino: read.stat.ino,
    mtimeNs: read.stat.mtimeNs,
    ctimeNs: read.stat.ctimeNs,
    size: read.stat.size,
    checkedAtMs: now,
    snapshot: cloneSnapshot(snapshot),
  });
  return {
    snapshot: cloneSnapshot(snapshot),
    ...(read.measuredAtMs !== undefined ? { measuredAtMs: read.measuredAtMs } : {}),
  };
}

/** Compatibility entry point for callers that only need the usage snapshot. */
export function readQoderUsage(
  rawJsonlPath: string,
  freshOrOpts: boolean | { fresh?: boolean; writableTreeRoot?: string } = false,
): SessionUsageSnapshot | null {
  const opts = typeof freshOrOpts === 'boolean' ? { fresh: freshOrOpts } : freshOrOpts;
  return readQoderUsageWithMtime(rawJsonlPath, opts)?.snapshot ?? null;
}

/** Resolve and read usage for a Qoder session by `sessionId` + optional `cwd`
 *  and `configDir` (defaults to `defaultQoderConfigDir()`). */
export function readQoderSessionUsage(query: {
  configDir?: string;
  sessionId: string | undefined;
  cwd?: string;
  fresh?: boolean;
}): SessionUsageSnapshot | null {
  const configDir = query.configDir || defaultQoderConfigDir();
  const jsonlPath = findQoderSessionJsonlPath(
    configDir,
    query.sessionId,
    query.cwd,
    { fresh: query.fresh },
  );
  if (!jsonlPath) return null;
  return readQoderUsage(jsonlPath, { fresh: query.fresh });
}

/** Reset all in-memory file and directory caches (test helper). */
export function __resetQoderUsageCacheForTest(): void {
  usageCache.clear();
  projectsDirCache.clear();
  sessionPathCache.clear();
}

/** Inspect bounded cache sizes (test helper). */
export function __qoderUsageCacheSizesForTest(): {
  usage: number;
  projectsDir: number;
  sessionPath: number;
} {
  return {
    usage: usageCache.size,
    projectsDir: projectsDirCache.size,
    sessionPath: sessionPathCache.size,
  };
}
