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
import { basename, dirname, join, resolve } from 'node:path';
import type {
  SessionContextUsage,
  SessionTokenUsage,
  SessionUsageSnapshot,
} from '../core/cost-calculator.js';
import type { ModelTokenUsage } from './model-token-usage.js';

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

/** Resolve the active Qoder config directory (`QODER_CONFIG_DIR` or `~/.qoder`). */
export function defaultQoderConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const homeDir = resolveHomeDir(env);
  const override = env.QODER_CONFIG_DIR?.trim();
  if (override) return resolve(expandHomePath(override, homeDir));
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

function scanProjectDirsForSession(
  projectsRoot: string,
  dirNames: readonly string[],
  filename: string,
): string | null {
  let bestPath: string | null = null;
  let bestMtimeNs = -1n;
  for (const dirName of dirNames) {
    const candidate = join(projectsRoot, dirName, filename);
    const st = statSafeRegularJsonl(candidate);
    if (!st) continue;
    if (bestPath === null || st.mtimeNs > bestMtimeNs || (st.mtimeNs === bestMtimeNs && candidate < bestPath)) {
      bestPath = candidate;
      bestMtimeNs = st.mtimeNs;
    }
  }
  return bestPath;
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

  // 1. Direct lookup via cwd slug(s) (realpath + lexical fallback).
  if (cwd?.trim()) {
    for (const slug of candidateProjectSlugs(cwd)) {
      const candidate = join(projectsRoot, slug, filename);
      if (statSafeRegularJsonl(candidate)) {
        evictOldestIfFull(sessionPathCache, SESSION_PATH_CACHE_MAX_ENTRIES, cacheKey);
        sessionPathCache.set(cacheKey, { path: candidate, checkedAtMs: now, projectsSig });
        return candidate;
      }
    }
  }

  // 2. Check cached discovery result before scanning all project dirs.
  const cached = sessionPathCache.get(cacheKey);
  if (cached) {
    if (cached.path !== null) {
      if (statSafeRegularJsonl(cached.path)) {
        touchCacheEntry(sessionPathCache, cacheKey, cached);
        return cached.path;
      }
      sessionPathCache.delete(cacheKey);
    } else if (
      !opts?.fresh
      && sameDirSignature(cached.projectsSig, projectsSig)
      && now - cached.checkedAtMs < PATH_MISS_TTL_MS
    ) {
      touchCacheEntry(sessionPathCache, cacheKey, cached);
      return null;
    }
  }

  // 3. Fallback scan across `<configDir>/projects/*/<sessionId>.jsonl` with
  //    directory-mtime caching on `projects/`.
  const dirNames = listProjectDirNamesCached(projectsRoot, projectsSt, false);
  let found = dirNames ? scanProjectDirsForSession(projectsRoot, dirNames, filename) : null;

  // On a fresh miss, re-read `projects/` once in case a new project directory
  // was created within the same coarse filesystem timestamp tick.
  if (!found && opts?.fresh) {
    const refreshedSt = lstatBigInt(projectsRoot);
    if (refreshedSt && refreshedSt.isDirectory()) {
      const refreshedDirs = listProjectDirNamesCached(projectsRoot, refreshedSt, true);
      if (refreshedDirs) {
        found = scanProjectDirsForSession(projectsRoot, refreshedDirs, filename);
      }
    }
  }

  evictOldestIfFull(sessionPathCache, SESSION_PATH_CACHE_MAX_ENTRIES, cacheKey);
  sessionPathCache.set(cacheKey, { path: found, checkedAtMs: now, projectsSig });
  return found;
}

/** Open and read a regular JSONL file strictly bounded to `MAX_QODER_JSONL_BYTES`
 *  without following a leaf symlink or stalling on a FIFO. */
function readRegularJsonlBounded(
  jsonlPath: string,
): { content: string; stat: BigIntStats } | null {
  let fd: number | undefined;
  try {
    if (!isSafeParentDirs(jsonlPath)) return null;
    // O_NOFOLLOW blocks leaf symlink swaps; O_NONBLOCK prevents an agent-planted
    // FIFO from stalling openSync before fstatSync runs.
    fd = openSync(
      jsonlPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_QODER_JSONL_BYTES)) return null;
    if (stat.size === 0n) return { content: '', stat };

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Number(stat.size), READ_CHUNK_BYTES);
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > MAX_QODER_JSONL_BYTES) return null;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return {
      content: total > 0 ? Buffer.concat(chunks, total).toString('utf8') : '',
      stat,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

interface AssistantUsageRecord {
  turnIndex: number;
  order: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  credits?: number;
  contextUsageRatio?: number;
  contextWindow?: number;
}

const QODER_SYNTHETIC_USER_WRAPPER_RE = /^\s*<(?:command-message|command-name|local-command-caveat|local-command-stdout)\b/;

function isPureToolResultContent(content: unknown): boolean {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every(block => isRecord(block) && block.type === 'tool_result');
}

function isMeaningfulQoderUserEvent(ev: Record<string, unknown>): boolean {
  if (ev.isMeta === true || ev.isCompactSummary === true || ev.isSidechain === true) {
    return false;
  }
  const msg = isRecord(ev.message) ? ev.message : undefined;
  if (!msg) return false;
  const content = msg.content;
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (!trimmed || QODER_SYNTHETIC_USER_WRAPPER_RE.test(trimmed)) return false;
    return true;
  }
  if (Array.isArray(content)) {
    if (content.length === 0 || isPureToolResultContent(content)) return false;
    return true;
  }
  return false;
}

function clampPercentFromRatio(ratio: number): number {
  return Math.min(100, Math.max(0, Math.round(ratio * 100)));
}

function roundCredits(value: number): number {
  return Math.round(value * 1e6) / 1e6;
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

  const recordsByKey = new Map<string, AssistantUsageRecord>();
  const requestIdToKey = new Map<string, string>();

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

    let key: string;
    if (messageId && recordsByKey.has(`mid:${messageId}`)) {
      key = `mid:${messageId}`;
    } else if (requestId && requestIdToKey.has(requestId)) {
      key = requestIdToKey.get(requestId)!;
    } else if (messageId) {
      key = `mid:${messageId}`;
    } else if (requestId) {
      key = `rid:${requestId}`;
    } else {
      key = `line:${i}`;
    }

    if (requestId) requestIdToKey.set(requestId, key);

    let rec = recordsByKey.get(key);
    if (!rec) {
      rec = {
        turnIndex: currentTurnIndex,
        order: i,
        model: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        ...(runtimeContextWindow !== undefined ? { contextWindow: runtimeContextWindow } : {}),
      };
      recordsByKey.set(key, rec);
    } else {
      rec.order = i;
      if (runtimeContextWindow !== undefined) {
        rec.contextWindow = runtimeContextWindow;
      }
    }

    const msgModel = trimLabel(msg.model);
    if (msgModel && msgModel !== '<synthetic>') {
      rec.model = msgModel;
    }

    if (isNonNegativeInt(usage.input_tokens)) {
      rec.inputTokens = Math.max(rec.inputTokens, usage.input_tokens);
    }
    if (isNonNegativeInt(usage.output_tokens)) {
      rec.outputTokens = Math.max(rec.outputTokens, usage.output_tokens);
    }
    if (isNonNegativeInt(usage.cache_read_input_tokens)) {
      rec.cacheReadTokens = Math.max(rec.cacheReadTokens, usage.cache_read_input_tokens);
    }
    if (isNonNegativeInt(usage.cache_creation_input_tokens)) {
      rec.cacheCreateTokens = Math.max(rec.cacheCreateTokens, usage.cache_creation_input_tokens);
    }

    if (usage.billable === false) {
      rec.credits = undefined;
    } else if (isNonNegativeFinite(usage.credits) && usage.credits > 0) {
      rec.credits = usage.credits;
    }

    if (isNonNegativeFinite(usage.context_usage_ratio)) {
      rec.contextUsageRatio = usage.context_usage_ratio;
    }
  }

  const orderedRecords = [...recordsByKey.values()].sort((a, b) => a.order - b.order);

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreateTokens = 0;
  let tokenTurns = 0;
  let turnInputTokens = 0;
  let turnOutputTokens = 0;
  let latestAssistantModel: string | undefined;
  let totalCredits = 0;
  let tokenOverflow = false;
  const byModel = new Map<string, ModelTokenUsage>();

  for (const rec of orderedRecords) {
    if (rec.model) latestAssistantModel = rec.model;
    if (rec.credits !== undefined && rec.credits > 0) {
      totalCredits += rec.credits;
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

    const modelKey = rec.model || runtimeModel || '';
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
    const usedTokens = rec.inputTokens + rec.cacheReadTokens + rec.cacheCreateTokens;
    if (usedTokens > 0 && Number.isSafeInteger(usedTokens)) {
      const windowTokens = rec.contextWindow ?? runtimeContextWindow;
      const context: SessionContextUsage = { usedTokens };
      if (windowTokens !== undefined) {
        context.windowTokens = windowTokens;
      }
      if (rec.contextUsageRatio !== undefined) {
        context.percentUsed = clampPercentFromRatio(rec.contextUsageRatio);
      } else if (windowTokens !== undefined) {
        context.percentUsed = clampPercentFromRatio(usedTokens / windowTokens);
      }
      snapshot.context = context;
      break;
    }
    if (rec.contextUsageRatio !== undefined) {
      snapshot.context = {
        usedTokens: 0,
        percentUsed: clampPercentFromRatio(rec.contextUsageRatio),
      };
      break;
    }
  }

  const effectiveModel = runtimeModel ?? latestAssistantModel;
  if (effectiveModel) snapshot.model = effectiveModel;
  if (runtimeReasoningEffort) snapshot.reasoningEffort = runtimeReasoningEffort;

  if (Number.isFinite(totalCredits) && totalCredits > 0) {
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
 *    reparses immediately when `fresh` is true or when the file shrank/truncated. */
export function readQoderUsage(
  rawJsonlPath: string,
  freshOrOpts: boolean | { fresh?: boolean } = false,
): SessionUsageSnapshot | null {
  if (!rawJsonlPath) return null;
  const jsonlPath = resolve(rawJsonlPath);
  const fresh = typeof freshOrOpts === 'boolean' ? freshOrOpts : freshOrOpts?.fresh === true;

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
  if (cached && cached.dev === st.dev && cached.ino === st.ino) {
    const unchanged = cached.mtimeNs === st.mtimeNs
      && cached.ctimeNs === st.ctimeNs
      && cached.size === st.size;
    if (unchanged) {
      touchCacheEntry(usageCache, jsonlPath, cached);
      return cloneSnapshot(cached.snapshot);
    }
    const truncated = st.size < cached.size;
    if (!fresh && !truncated && now - cached.checkedAtMs < CACHE_THROTTLE_MS) {
      touchCacheEntry(usageCache, jsonlPath, cached);
      return cloneSnapshot(cached.snapshot);
    }
  }

  const read = readRegularJsonlBounded(jsonlPath);
  if (!read) {
    usageCache.delete(jsonlPath);
    return null;
  }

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
  return cloneSnapshot(snapshot);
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
