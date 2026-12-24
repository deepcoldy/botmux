import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import * as zlib from 'node:zlib';

export const MAX_COMPRESSED = 32 * 1024 * 1024;
export const MAX_DECOMPRESSED = 96 * 1024 * 1024;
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
export type DshSessionUsage = Counters & { turns: number; latest: Counters; context?: Context };
const cache = new Map<string, { stamp: string; usage: DshSessionUsage | null }>();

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

/** One usage sample per native turn/step; totalTokens is redundant. */
export function foldDshUsage(jsonl: string): DshSessionUsage | null {
  const turns = new Map<number, Map<number, Counters>>();
  let window: { model: string; size: number } | undefined;
  let context: Context | undefined;
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"assistant/message"') && !line.includes('"request/context"')
      && !line.includes('"model/selection"') && !line.includes('"compaction/prune"')) continue;
    try {
      const event = JSON.parse(line);
      const d = event?.data;
      if (event?.type === 'model/selection' || event?.type === 'compaction/prune') {
        context = undefined;
        if (event.type === 'model/selection') window = undefined;
        continue;
      }
      if (event?.type === 'request/context') {
        window = typeof d?.model === 'string' && d.model && Number.isSafeInteger(d?.contextWindow) && d.contextWindow > 0
          ? { model: d.model, size: d.contextWindow } : undefined;
        context = undefined;
        continue;
      }
      const u = d?.usage;
      if (event?.type !== 'assistant/message' || !u || !Number.isSafeInteger(d.turn) || d.turn < 0
        || !Number.isSafeInteger(d.step) || d.step < 0) continue;
      const buckets = [u.inputTokens, u.outputTokens, u.cacheReadTokens ?? 0, u.cacheWriteTokens ?? 0];
      if (buckets.some(n => !Number.isSafeInteger(n) || n < 0)) continue;
      const steps = turns.get(d.turn) ?? new Map<number, Counters>();
      steps.set(d.step, Object.fromEntries(fields.map((k, i) => [k, buckets[i]])) as Counters);
      turns.set(d.turn, steps);
      // The most recent native call's input includes cached and uncached prompt
      // tokens, not output or the sum of earlier calls in a multi-step turn.
      const usedTokens = buckets[0] + buckets[2] + buckets[3];
      const model = d.message?.source?.model;
      if (typeof model === 'string' && model && usedTokens > 0 && Number.isSafeInteger(usedTokens)) {
        context = window && model === window.model
          ? { usedTokens, windowTokens: window.size, percentUsed: Math.min(100, Math.round(usedTokens / window.size * 100)) }
          : { usedTokens };
      } else {
        context = undefined;
      }
    } catch { /* A torn or non-JSON event is not usage evidence. */ }
  }
  if (!turns.size) return null;
  const total = zero();
  let latestTurn = -1;
  let latest = zero();
  for (const [turn, steps] of turns) {
    const delta = zero();
    for (const step of steps.values()) for (const k of fields) delta[k] += step[k];
    for (const k of fields) total[k] += delta[k];
    if (turn > latestTurn) { latestTurn = turn; latest = delta; }
  }
  if (!Number.isSafeInteger(Object.values(total).reduce((a, b) => a + b, 0))) return null;
  return { ...total, turns: turns.size, latest, ...(context ? { context } : {}) };
}

/** Only read the exact native session, never a sibling or the newest transcript. */
export function readDshUsage(nativeId: string | undefined, cwd: string | undefined, env = process.env): DshSessionUsage | null {
  if (!nativeId || !/^session-[A-Za-z0-9_-]{1,160}$/.test(nativeId) || !cwd || !isAbsolute(cwd)
    || typeof zlib.zstdDecompressSync !== 'function') return null;
  const home = env.DSH_HOME?.trim() || join(env.HOME || homedir(), '.dsh');
  if (!isAbsolute(home)) return null;
  try {
    const root = realpathSync(join(home, 'sessions'));
    const paths = new Set([resolve(cwd)]);
    try { paths.add(realpathSync(cwd)); } catch { /* The lexical directory may have moved. */ }
    for (const dir of paths) {
      const slug = dshProjectKey(dir);
      const name = 'session.v4.jsonl.zstd';
      const expected = join(root, slug, nativeId, name);
      let fd: number | undefined;
      try {
        if (realpathSync(dirname(expected)) !== dirname(expected) || relative(root, expected).startsWith('..')) continue;
        fd = openSync(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const st = fstatSync(fd);
        if (!st.isFile() || !compressedSizeAllowed(st.size)) return null;
        const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
        const saved = cache.get(expected);
        if (saved?.stamp === stamp) return saved.usage;
        const buf = Buffer.alloc(st.size);
        let offset = 0;
        while (offset < buf.length) {
          const n = readSync(fd, buf, offset, buf.length - offset, offset);
          if (!n) return null;
          offset += n;
        }
        const data = zlib.zstdDecompressSync(buf, { maxOutputLength: MAX_DECOMPRESSED });
        if (!decompressedSizeAllowed(data.length)) return null;
        const usage = foldDshUsage(data.toString('utf8'));
        if (cache.size >= 32) cache.delete(cache.keys().next().value!);
        cache.set(expected, { stamp, usage });
        return usage;
      } catch { /* Missing session, unavailable codec, or concurrent/incomplete frame. */ }
      finally { if (fd !== undefined) closeSync(fd); }
    }
  } catch { /* Absent native store. */ }
  return null;
}
