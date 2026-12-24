import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import * as zlib from 'node:zlib';

export const MAX_COMPRESSED = 32 * 1024 * 1024;
export const MAX_DECOMPRESSED = 96 * 1024 * 1024;
const LOG_NAME = 'session.v4.jsonl.zstd';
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
const cache = new Map<string, { stamp: string; usage: DshSessionUsage | null }>();
/** native session id → resolved log path, so a `/cd`-moved cwd never rescans every project dir. */
const nativeLocation = new Map<string, string>();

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

type CandidateResult = { ok: true; usage: DshSessionUsage | null } | { ok: false };

/** Open and fold one exact log path. `ok:false` means the candidate is unusable and the caller should try another. */
function readCandidate(root: string, expected: string): CandidateResult {
  let fd: number | undefined;
  try {
    // Reject symlinked session/project directories and anything escaping root.
    if (realpathSync(dirname(expected)) !== dirname(expected)
      || relative(root, expected).startsWith('..')) return { ok: false };
    fd = openSync(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || !compressedSizeAllowed(st.size)) return { ok: false };
    const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    const saved = cache.get(expected);
    if (saved?.stamp === stamp) return { ok: true, usage: saved.usage };

    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (!n) return { ok: false }; // truncated read: try the next candidate
      offset += n;
    }
    let data: Buffer;
    try {
      data = zlib.zstdDecompressSync(buf, { maxOutputLength: MAX_DECOMPRESSED });
    } catch {
      return { ok: false }; // torn / unsupported frame: try the next candidate
    }
    if (!decompressedSizeAllowed(data.length)) return { ok: false };
    const usage = foldDshUsage(data.toString('utf8'));
    if (cache.size >= 32) cache.delete(cache.keys().next().value!);
    cache.set(expected, { stamp, usage });
    return { ok: true, usage };
  } catch {
    return { ok: false }; // missing file, unavailable codec, or a concurrent/incomplete frame
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Find `<root>/<projectKey>/<nativeId>/<LOG_NAME>` across project dirs. nativeId is regex-safe. */
function enumerateNativeLogs(root: string, nativeId: string): string[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    out.push(join(root, entry.name, nativeId, LOG_NAME));
  }
  return out;
}

/**
 * Read the exact native session log. Location is derived from the current cwd
 * first (lexical + canonical), then — because `/cd` repins botmux's cwd while
 * dsh keeps the immutable creation-time project key — the exact native id is
 * located by a bounded index over the native sessions root. It never selects
 * a sibling or the newest transcript: every candidate must contain this id.
 */
export function readDshUsage(nativeId: string | undefined, cwd: string | undefined, env = process.env): DshSessionUsage | null {
  if (!nativeId || !/^session-[A-Za-z0-9_-]{1,160}$/.test(nativeId)
    || typeof zlib.zstdDecompressSync !== 'function') return null;
  const home = env.DSH_HOME?.trim() || join(env.HOME || homedir(), '.dsh');
  if (!isAbsolute(home)) return null;

  let root: string;
  try {
    root = realpathSync(join(home, 'sessions'));
  } catch {
    return null; // absent native store
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (p: string): void => { if (!seen.has(p)) { seen.add(p); candidates.push(p); } };

  // Keyed by the resolved sessions root too: different bots can use different DSH_HOME.
  const locationKey = `${root}\0${nativeId}`;
  const remembered = nativeLocation.get(locationKey);
  if (remembered) addCandidate(remembered);

  if (cwd && isAbsolute(cwd)) {
    const dirs = new Set([resolve(cwd)]);
    try { dirs.add(realpathSync(cwd)); } catch { /* the lexical dir may have moved */ }
    for (const dir of dirs) addCandidate(join(root, dshProjectKey(dir), nativeId, LOG_NAME));
  }

  // Candidate-level failures (empty/oversized shadow file, truncated read, …)
  // must not block a later valid candidate (e.g. canonical realpath).
  for (const expected of candidates) {
    const result = readCandidate(root, expected);
    if (result.ok) {
      if (nativeLocation.size >= 32) nativeLocation.delete(nativeLocation.keys().next().value!);
      nativeLocation.set(locationKey, expected);
      return result.usage;
    }
  }

  // `/cd` moved the botmux cwd away from the immutable creation cwd: index by exact id.
  for (const expected of enumerateNativeLogs(root, nativeId)) {
    const result = readCandidate(root, expected);
    if (result.ok) {
      if (nativeLocation.size >= 32) nativeLocation.delete(nativeLocation.keys().next().value!);
      nativeLocation.set(locationKey, expected);
      return result.usage;
    }
  }
  return null;
}
