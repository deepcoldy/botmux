import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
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
const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

interface AtomcodeCachedUsage {
  at: number;
  snapshot: SessionUsageSnapshot | null;
  mtimeMs: number | null;
}

const usageCache = new Map<string, AtomcodeCachedUsage>();

const emptySnapshot = (): SessionUsageSnapshot => ({ context: null, tokens: null, turnTokens: null });
const cloneSnapshot = (snapshot: SessionUsageSnapshot | null): SessionUsageSnapshot | null =>
  snapshot ? structuredClone(snapshot) : null;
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

function isRealDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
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

/** Open and read a regular file strictly bounded to `maxBytes` without following
 *  a leaf symlink (closing TOCTOU swaps) or reading past the byte ceiling under
 *  concurrent writes. When `writableTreeRoot` is set (agent-writable BOT_HOME
 *  or scratch view), every intermediate directory below it is lstat-checked
 *  without following symlinks. Returns the content and the fd's `mtimeMs`. */
function readRegularFileBounded(
  path: string,
  maxBytes: number,
  writableTreeRoot?: string,
): { content: string; mtimeMs: number } | null {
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
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(stat.size, 64 * 1024);
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      total += read;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, read)));
    }
    if (total <= 0) return null;
    return { content: Buffer.concat(chunks, total).toString('utf8'), mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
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
  if (!isRealDirectory(sessionsRoot)) return null;

  let entries;
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  const filename = `${nativeId}.index`;
  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    // Dirent.isDirectory() returns false for symlinks, blocking bucket escapes.
    // Skip AtomCode's reserved `harness` journal directory inside `sessions/`.
    if (!entry.isDirectory()) continue;
    if (entry.name === '.' || entry.name === '..' || entry.name === 'harness' || /[\\/\0]/.test(entry.name)) continue;
    const candidate = join(sessionsRoot, entry.name, filename);
    try {
      const stat = lstatSync(candidate);
      if (stat.isFile() && stat.size > 0 && stat.size <= MAX_ATOMCODE_INDEX_BYTES) {
        candidates.push({ path: candidate, mtimeMs: stat.mtimeMs });
      }
    } catch { /* absent in this project bucket */ }
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!.path;

  // Disambiguate rare duplicate bucket copies by exact JSON id + working_dir,
  // then monotonic cumulative high-water and newest mtime.
  const targetCwds = new Set<string>();
  if (cwd?.trim()) {
    targetCwds.add(normalizePath(cwd.trim()));
    try { targetCwds.add(normalizePath(realpathSync(cwd.trim()))); } catch { /* unresolvable cwd */ }
  }

  let best: AtomcodeDuplicateCandidate | null = null;
  for (const candidate of candidates) {
    const parsed = parseJsonObject(readRegularFileBounded(candidate.path, MAX_ATOMCODE_INDEX_BYTES)?.content ?? null);
    if (!parsed || parsed.id !== nativeId) continue;
    if (parsed.v !== undefined && (!isNonNegativeInt(parsed.v) || parsed.v > MAX_ATOMCODE_META_VERSION)) continue;
    const wd = typeof parsed.working_dir === 'string' && parsed.working_dir.trim()
      ? normalizePath(parsed.working_dir.trim())
      : '';
    let cwdMatch = wd !== '' && targetCwds.has(wd);
    if (!cwdMatch && wd !== '') {
      try { cwdMatch = targetCwds.has(normalizePath(realpathSync(wd))); } catch { /* unresolvable working_dir */ }
    }
    const next: AtomcodeDuplicateCandidate = {
      path: candidate.path,
      cwdMatch,
      mtimeMs: candidate.mtimeMs,
      usage: atomcodeUsageVector(readAtomcodeUsage(candidate.path, nativeId, true)?.tokens),
    };
    if (!best || preferAtomcodeDuplicate(next, best)) best = next;
  }
  return best?.path ?? null;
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

  const key = `${indexPath}\0${nativeId}\0${writableTreeRoot ?? ''}`;
  const previous = usageCache.get(key);
  if (!fresh && previous && Date.now() - previous.at < CACHE_TTL_MS) {
    return { snapshot: cloneSnapshot(previous.snapshot), mtimeMs: previous.mtimeMs };
  }

  let snapshot: SessionUsageSnapshot | null = null;
  let mtimeMs: number | null = null;
  try {
    const read = readRegularFileBounded(indexPath, MAX_ATOMCODE_INDEX_BYTES, writableTreeRoot);
    const parsed = parseJsonObject(read?.content ?? null);
    if (!read || !parsed || parsed.id !== nativeId) return { snapshot: null, mtimeMs: null };
    if (parsed.v !== undefined && (!isNonNegativeInt(parsed.v) || parsed.v > MAX_ATOMCODE_META_VERSION)) {
      return { snapshot: null, mtimeMs: null };
    }
    mtimeMs = read.mtimeMs;

    const rawTurns = parsed.turn_stats;
    const rawDetached = parsed.detached_model_usage;
    if (rawTurns !== undefined && (!Array.isArray(rawTurns) || rawTurns.length > MAX_ATOMCODE_TURN_STATS)) {
      return { snapshot: null, mtimeMs: null };
    }
    if (rawDetached !== undefined && (!Array.isArray(rawDetached) || rawDetached.length > MAX_ATOMCODE_TURN_STATS)) {
      return { snapshot: null, mtimeMs: null };
    }

    const turnStats = rawTurns ?? [];
    snapshot = emptySnapshot();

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

    return { snapshot: cloneSnapshot(snapshot), mtimeMs };
  } catch {
    return { snapshot: null, mtimeMs: null };
  } finally {
    if (usageCache.size >= CACHE_MAX_ENTRIES && !usageCache.has(key)) {
      usageCache.delete(usageCache.keys().next().value!);
    }
    usageCache.set(key, { at: Date.now(), snapshot: cloneSnapshot(snapshot), mtimeMs });
  }
}

export function readAtomcodeUsage(
  indexPath: string,
  cliSessionId: string | undefined,
  fresh = false,
  writableTreeRoot?: string,
): SessionUsageSnapshot | null {
  return readAtomcodeUsageWithMtime(indexPath, cliSessionId, fresh, writableTreeRoot).snapshot;
}
