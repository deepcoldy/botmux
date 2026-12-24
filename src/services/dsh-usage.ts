import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import * as zlib from 'node:zlib';

export const MAX_COMPRESSED = 32 * 1024 * 1024;
export const MAX_DECOMPRESSED = 96 * 1024 * 1024;
const LOG_NAME = 'session.v4.jsonl.zstd';
/** Hard caps on the synchronous index scan so a huge sessions root cannot amplify work. */
const MAX_PROJECT_DIRS = 1024;
const MAX_READ_FILES = 64;
const MAX_TOTAL_COMPRESSED_BYTES = 256 * 1024 * 1024;
/** Coalesce burst card snapshots for an id that has no log; short on purpose. */
const NEGATIVE_TTL_MS = 1000;

/** A non-empty artifact at or under the compressed byte bound is readable. */
export function compressedSizeAllowed(size: number): boolean {
  return Number.isSafeInteger(size) && size > 0 && size <= MAX_COMPRESSED;
}
/** Decompressed output at or under the byte bound may be folded. */
export function decompressedSizeAllowed(size: number): boolean {
  return Number.isSafeInteger(size) && size <= MAX_DECOMPRESSED;
}
const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const;
type Counters = Record<typeof fields[number], number>;
const zero = (): Counters => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 });
type Context = { usedTokens: number; windowTokens?: number; percentUsed?: number };
export type DshSessionUsage = Counters & {
  /** Billable model calls (one per settled `assistant/message` or usage-bearing `assistant/attempt`). */
  turns: number;
  /** Distinct native user turns observed. */
  nativeTurns: number;
  /** Sum of every model call in the latest native turn (zero when that turn had no call). */
  latest: Counters;
  context?: Context;
};
const contentCache = new Map<string, { stamp: string; usage: DshSessionUsage | null }>();
const negativeCache = new Map<string, number>();

/**
 * Project directory key used by the native dsh JSONL persistence
 * (`projectKey` in @deepseek-ai/dsh-session-persistence-jsonl). The native
 * store groups logs under `sessions/<key>/<session-id>/`, so this must match
 * its encoding exactly: separators collapse to one `-`; every other code unit
 * outside `[A-Za-z0-9._-]` (including spaces and non-ASCII) is escaped as
 * `~XXXX`; the result is wrapped in `--…--` and bounded to 251 chars.
 * The encoding is stable across the 0.1.x–0.3.x dsh releases.
 */
export function dshProjectKey(cwd: string): string {
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

function countersFromUsage(u: any): Counters | null {
  if (!u || typeof u !== 'object') return null;
  // dsh's TokenUsage buckets are disjoint: inputTokens excludes cache reads.
  const buckets = [u.inputTokens, u.outputTokens, u.cacheReadTokens ?? 0, u.cacheWriteTokens ?? 0];
  if (buckets.some(n => !Number.isSafeInteger(n) || n < 0)) return null;
  return {
    inputTokens: buckets[0],
    outputTokens: buckets[1],
    cacheReadTokens: buckets[2],
    cacheCreateTokens: buckets[3],
  };
}

/** An `assistant/attempt` keeps its usage inside the compact stream's last usage chunk. */
function usageFromAttemptStream(stream: unknown): unknown {
  if (!Array.isArray(stream)) return undefined;
  let usage: unknown;
  for (const record of stream) {
    if (record?.type === 'chunk' && record.chunk?.type === 'usage' && record.chunk.usage) {
      usage = record.chunk.usage;
    }
  }
  return usage;
}

/**
 * Fold one native v4 JSONL log. Every model call is billed once: a successful
 * call settles as `assistant/message` (top-level `usage`), while a failed /
 * retried / cancelled try settles as `assistant/attempt` (usage in its stream).
 * Distinct attempts of the same turn/step are separate calls and all count.
 * Events sharing a durable `seq` are the same record re-read and count once.
 */
export function foldDshUsage(jsonl: string): DshSessionUsage | null {
  const turnCounters = new Map<number, Counters>();
  const knownTurns = new Set<number>();
  const seenSeq = new Set<number>();
  let calls = 0;
  let window: { model: string; size: number } | undefined;
  let context: Context | undefined;

  const addToTurn = (turn: number, c: Counters): void => {
    const bucket = turnCounters.get(turn) ?? zero();
    for (const k of fields) bucket[k] += c[k];
    turnCounters.set(turn, bucket);
  };

  for (const line of jsonl.split('\n')) {
    if (!line.includes('"assistant/') && !line.includes('"turn/start"') && !line.includes('"turn/end"')
      && !line.includes('"request/context"') && !line.includes('"model/selection"')
      && !line.includes('"compaction/prune"')) continue;
    let event: any;
    try { event = JSON.parse(line); } catch { continue; }
    const type = event?.type;
    const d = event?.data;

    if (type === 'turn/start' || type === 'turn/end') {
      if (Number.isSafeInteger(d?.turn) && d.turn >= 0) knownTurns.add(d.turn);
      continue;
    }
    if (type === 'model/selection' || type === 'compaction/prune') {
      context = undefined;
      if (type === 'model/selection') window = undefined;
      continue;
    }
    if (type === 'request/context') {
      window = typeof d?.model === 'string' && d.model && Number.isSafeInteger(d?.contextWindow) && d.contextWindow > 0
        ? { model: d.model, size: d.contextWindow } : undefined;
      context = undefined;
      continue;
    }

    if (type !== 'assistant/message' && type !== 'assistant/attempt') continue;
    if (!Number.isSafeInteger(d?.turn) || d.turn < 0 || !Number.isSafeInteger(d?.step) || d.step < 0) continue;

    const c = type === 'assistant/message'
      ? countersFromUsage(d?.usage)
      : countersFromUsage(usageFromAttemptStream(d?.stream));
    if (!c) continue;

    // Durable seq is unique per committed event; only dedup actual re-reads.
    if (Number.isSafeInteger(event?.seq)) {
      if (seenSeq.has(event.seq)) continue;
      seenSeq.add(event.seq);
    }

    calls += 1;
    knownTurns.add(d.turn);
    addToTurn(d.turn, c);

    // The live context gauge follows successful messages (they carry the model
    // source). Failed attempts do not establish a usable context measurement.
    if (type === 'assistant/message') {
      const usedTokens = c.inputTokens + c.cacheReadTokens + c.cacheCreateTokens;
      const model = d.message?.source?.model;
      if (typeof model === 'string' && model && usedTokens > 0) {
        context = window && model === window.model
          ? { usedTokens, windowTokens: window.size, percentUsed: Math.min(100, Math.round(usedTokens / window.size * 100)) }
          : { usedTokens };
      } else {
        context = undefined;
      }
    }
  }

  if (calls === 0) return null;

  let latestTurn = -1;
  for (const turn of knownTurns) if (turn > latestTurn) latestTurn = turn;
  if (latestTurn < 0) for (const turn of turnCounters.keys()) latestTurn = Math.max(latestTurn, turn);

  const total = zero();
  for (const bucket of turnCounters.values()) for (const k of fields) total[k] += bucket[k];
  const latest = latestTurn >= 0 ? (turnCounters.get(latestTurn) ?? zero()) : zero();
  if (!Number.isSafeInteger(Object.values(total).reduce((a, b) => a + b, 0))) return null;

  return {
    ...total,
    turns: calls,
    nativeTurns: knownTurns.size,
    latest,
    ...(context ? { context } : {}),
  };
}

interface SessionHeader { id: string; version: number; cwd?: string }

/** The first JSONL record is the immutable session header (see dsh persistence format). */
function readSessionHeader(text: string): SessionHeader | null {
  const nl = text.indexOf('\n');
  const first = nl < 0 ? text : text.slice(0, nl);
  if (!first.trim()) return null;
  try {
    const h = JSON.parse(first);
    if (h?.type !== 'session' || typeof h.id !== 'string' || typeof h.version !== 'number') return null;
    if (h.cwd !== undefined && (typeof h.cwd !== 'string' || !isAbsolute(h.cwd))) return null;
    return { id: h.id, version: h.version, ...(typeof h.cwd === 'string' ? { cwd: h.cwd } : {}) };
  } catch {
    return null;
  }
}

/** Canonical log path the upstream identity rule derives from a header. */
function canonicalPathForHeader(root: string, header: SessionHeader, nativeId: string): string {
  const projectDir = header.cwd === undefined
    ? join(root, '_no-cwd')
    : join(root, dshProjectKey(header.cwd));
  return join(projectDir, nativeId, LOG_NAME);
}

/**
 * Compare two paths physically. `same` admits a case/symlink alias;
 * `different` means a genuinely absent/mismatched path; `denied` means a
 * permission/unknown I/O failure that prevents proving identity (fail closed).
 */
export function resolvePhysicalRelation(a: string, b: string): 'same' | 'different' | 'denied' {
  let ra: string;
  let rb: string;
  try {
    ra = realpathSync(a);
  } catch (err) {
    return isAbsentPathError(err) ? 'different' : 'denied';
  }
  try {
    rb = realpathSync(b);
  } catch (err) {
    return isAbsentPathError(err) ? 'different' : 'denied';
  }
  return ra === rb ? 'same' : 'different';
}

/** Errno codes that mean the candidate path is absent or unresolvable, not a hidden copy. */
export function isAbsentPathError(err: any): boolean {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'ELOOP';
}

/**
 * Classify a filesystem failure while probing a candidate. Only a genuinely
 * absent/unresolvable path is `ignored`; permission (EACCES/EPERM) and unknown
 * I/O (EIO, …) errors mean a real candidate may exist but could not be
 * validated, so the scan must fail closed (`bound`/truncated).
 */
export function candidateErrorKind(err: any): 'ignored' | 'bound' {
  return isAbsentPathError(err) ? 'ignored' : 'bound';
}

type ScanResult =
  | { kind: 'valid'; fileKey: string; usage: DshSessionUsage | null; bytes: number }
  | { kind: 'ignored'; bytes: number }
  | { kind: 'bound'; bytes: number };

export interface DshScanLimits {
  maxProjectDirs: number;
  maxReadFiles: number;
  maxTotalBytes: number;
}
const DEFAULT_SCAN_LIMITS: DshScanLimits = {
  maxProjectDirs: MAX_PROJECT_DIRS,
  maxReadFiles: MAX_READ_FILES,
  maxTotalBytes: MAX_TOTAL_COMPRESSED_BYTES,
};

/**
 * Open and validate one candidate against the requested native id. A candidate
 * is `valid` only when its header binds the same id and its header cwd canonical
 * path resolves to this file (upstream assertStoredIdentity). Wrong/empty/torn
 * candidates are `ignored`, so they never mask a genuine candidate. A real file
 * skipped solely because of a work cap is `bound`: it could hide a duplicate.
 */
function scanCandidate(
  root: string,
  expected: string,
  nativeId: string,
  readBudget: { files: number; bytes: number },
  limits: DshScanLimits,
): ScanResult {
  let fd: number | undefined;
  try {
    // Reject symlinked session directories and anything escaping root. A path
    // that exists but is an unresolvable alias cannot be counted as a proven
    // unique copy -> bound (fail closed) rather than silently ignored.
    let dirReal: string;
    try {
      dirReal = realpathSync(dirname(expected));
    } catch (err) {
      // Absent / not-a-directory / symlink loop => no usable candidate. Any
      // permission or unknown I/O failure is a real path we could not validate:
      // it may hide a second copy, so fail closed (bound).
      return { kind: candidateErrorKind(err), bytes: 0 };
    }
    if (dirReal !== dirname(expected) || relative(root, expected).startsWith('..')) {
      return { kind: 'bound', bytes: 0 };
    }
    fd = openSync(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return { kind: 'ignored', bytes: 0 };
    if (!compressedSizeAllowed(st.size)) return { kind: 'bound', bytes: st.size };
    if (readBudget.files >= limits.maxReadFiles
      || readBudget.bytes + st.size > limits.maxTotalBytes) {
      return { kind: 'bound', bytes: st.size };
    }
    readBudget.files += 1;
    readBudget.bytes += st.size;
    const fileKey = `${st.dev}:${st.ino}`;
    const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    const cached = contentCache.get(expected);
    if (cached?.stamp === stamp) return { kind: 'valid', fileKey, usage: cached.usage, bytes: st.size };

    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (!n) return { kind: 'ignored', bytes: st.size };
      offset += n;
    }
    let data: Buffer;
    try {
      data = zlib.zstdDecompressSync(buf, { maxOutputLength: MAX_DECOMPRESSED });
    } catch (err) {
      // Hitting the output cap is a resource-bound refusal of a real file, not
      // corruption: it may be a second copy we cannot validate -> fail closed.
      if ((err as any)?.code === 'ERR_BUFFER_TOO_LARGE'
        || /buffer larger than|maxOutputLength|too large/i.test(String((err as any)?.message ?? ''))) {
        return { kind: 'bound', bytes: st.size };
      }
      return { kind: 'ignored', bytes: st.size }; // torn / unsupported frame
    }
    if (!decompressedSizeAllowed(data.length)) return { kind: 'bound', bytes: st.size };

    const text = data.toString('utf8');
    const header = readSessionHeader(text);
    if (!header || header.version !== 4 || header.id !== nativeId) return { kind: 'ignored', bytes: st.size };
    const canonical = canonicalPathForHeader(root, header, nativeId);
    if (expected !== canonical) {
      const relation = resolvePhysicalRelation(expected, canonical);
      if (relation === 'denied') return { kind: 'bound', bytes: st.size };
      if (relation !== 'same') return { kind: 'ignored', bytes: st.size };
    }

    const usage = foldDshUsage(text);
    if (contentCache.size >= 32) contentCache.delete(contentCache.keys().next().value!);
    contentCache.set(expected, { stamp, usage });
    return { kind: 'valid', fileKey, usage, bytes: st.size };
  } catch (err: any) {
    // open/read/fstat failures share the realpath classification: only a truly
    // absent/unresolvable candidate is ignored; EACCES/EPERM/EIO/unknown I/O
    // must fail closed so an unreadable duplicate cannot be hidden.
    return { kind: candidateErrorKind(err), bytes: 0 };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Project directories under root, bounded; cwd-derived paths are added first. */
function enumerateProjectCandidates(
  root: string,
  nativeId: string,
  seed: string[],
  maxProjectDirs: number,
): { paths: string[]; truncated: boolean } {
  const out = [...seed];
  const seen = new Set(out);
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    // Cannot enumerate project dirs -> uniqueness cannot be proven.
    return { paths: out, truncated: true };
  }
  // Do NOT filter by Dirent d_type: NFS/FUSE may report DT_UNKNOWN, and
  // isDirectory()/isSymbolicLink() are both false there, which would silently
  // drop a real project directory. Every entry is handed to scanCandidate's
  // realpath/open classification; non-directories resolve as absent/ignored.
  const projectEntries = entries;
  const truncated = projectEntries.length > maxProjectDirs;
  for (const entry of projectEntries.slice(0, maxProjectDirs)) {
    const p = join(root, entry.name, nativeId, LOG_NAME);
    if (!seen.has(p)) { seen.add(p); out.push(p); }
  }
  return { paths: out, truncated };
}

export interface DshRootScan {
  usage: DshSessionUsage | null;
  /** True when a work cap prevented proving there is no second copy. */
  truncated: boolean;
}

/**
 * Collect and identity-check every candidate for `nativeId` under a resolved
 * sessions root. Discovery mirrors upstream `findLog`; the caller owns the
 * negative cache and home resolution. Limits are injectable for deterministic
 * truncation tests.
 */
export function collectDshUsageAtRoot(
  root: string,
  nativeId: string,
  cwd: string | undefined,
  limits: DshScanLimits = DEFAULT_SCAN_LIMITS,
): DshRootScan {
  const seed: string[] = [];
  if (cwd && isAbsolute(cwd)) {
    const dirs = new Set([resolve(cwd)]);
    try { dirs.add(realpathSync(cwd)); } catch { /* lexical dir may have moved */ }
    for (const dir of dirs) seed.push(join(root, dshProjectKey(dir), nativeId, LOG_NAME));
  }

  const enumerated = enumerateProjectCandidates(root, nativeId, seed, limits.maxProjectDirs);
  const candidates = enumerated.paths;
  const budget = { files: 0, bytes: 0 };
  const matches = new Map<string, DshSessionUsage | null>();
  let truncated = enumerated.truncated;

  for (const expected of candidates) {
    if (budget.files >= limits.maxReadFiles || budget.bytes >= limits.maxTotalBytes) {
      truncated = true; // could not inspect every copy; uniqueness cannot be guaranteed
      break;
    }
    const result = scanCandidate(root, expected, nativeId, budget, limits);
    if (result.kind === 'valid' && !matches.has(result.fileKey)) {
      matches.set(result.fileKey, result.usage);
    }
    if (result.kind === 'bound') truncated = true;
  }

  // Fail closed on ambiguity or an incomplete bounded scan.
  if (matches.size > 1) return { usage: null, truncated };
  if (truncated) return { usage: null, truncated: true };
  if (matches.size === 1) return { usage: [...matches.values()][0], truncated: false };
  return { usage: null, truncated: false };
}

/**
 * Read the exact native session log. Discovery mirrors upstream `findLog`:
 * enumerate project dirs for the id, validate the immutable header identity and
 * canonical path, and fail closed when the same id has more than one physical
 * match. The cwd-derived spelling is tried first so the normal `/cd`-unchanged
 * case warms the stamp cache; the full scan still detects duplicates.
 */
export function readDshUsage(nativeId: string | undefined, cwd: string | undefined, env = process.env): DshSessionUsage | null {
  if (!nativeId || !/^session-[A-Za-z0-9_-]{1,160}$/.test(nativeId)
    || typeof zlib.zstdDecompressSync !== 'function') return null;

  const rawHome = env.DSH_HOME?.trim();
  let home: string;
  if (rawHome) {
    if (isAbsolute(rawHome)) {
      home = rawHome;
    } else {
      // dsh-runner resolves a relative DSH_HOME against its spawn cwd, which
      // botmux sets to the session working dir. Without an absolute cwd we
      // cannot reproduce that base: fail closed instead of guessing daemon cwd.
      if (!cwd || !isAbsolute(cwd)) return null;
      home = resolve(cwd, rawHome);
    }
  } else {
    home = join(env.HOME || homedir(), '.dsh');
  }
  if (!isAbsolute(home)) return null;

  let root: string;
  try {
    root = realpathSync(join(home, 'sessions'));
  } catch {
    return null; // absent native store
  }

  const negKey = `${root}\0${nativeId}`;
  const negUntil = negativeCache.get(negKey);
  if (negUntil !== undefined) {
    if (negUntil > Date.now()) return null;
    negativeCache.delete(negKey);
  }

  const scan = collectDshUsageAtRoot(root, nativeId, cwd);
  if (scan.truncated) return null;

  if (scan.usage) return scan.usage;

  if (negativeCache.size >= 64) negativeCache.delete(negativeCache.keys().next().value!);
  negativeCache.set(negKey, Date.now() + NEGATIVE_TTL_MS);
  return null;
}
