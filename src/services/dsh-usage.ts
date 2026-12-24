import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import * as zlib from 'node:zlib';

const MAX_COMPRESSED = 32 * 1024 * 1024;
const MAX_DECOMPRESSED = 96 * 1024 * 1024;
const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const;
type Counters = Record<typeof fields[number], number>;
const zero = (): Counters => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 });
export type DshSessionUsage = Counters & { turns: number; latest: Counters };
const cache = new Map<string, { stamp: string; usage: DshSessionUsage | null }>();

/** One usage sample per native turn/step; totalTokens is redundant. */
export function foldDshUsage(jsonl: string): DshSessionUsage | null {
  const turns = new Map<number, Map<number, Counters>>();
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"assistant/message"')) continue;
    try {
      const event = JSON.parse(line);
      const d = event?.data;
      const u = d?.usage;
      if (event?.type !== 'assistant/message' || !u || !Number.isSafeInteger(d.turn) || d.turn < 0
        || !Number.isSafeInteger(d.step) || d.step < 0) continue;
      const buckets = [u.inputTokens, u.outputTokens, u.cacheReadTokens ?? 0, u.cacheWriteTokens ?? 0];
      if (buckets.some(n => !Number.isSafeInteger(n) || n < 0)) continue;
      const steps = turns.get(d.turn) ?? new Map<number, Counters>();
      steps.set(d.step, Object.fromEntries(fields.map((k, i) => [k, buckets[i]])) as Counters);
      turns.set(d.turn, steps);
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
  return { ...total, turns: turns.size, latest };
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
      const slug = dir.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
      if (!slug) continue;
      const name = 'session.v4.jsonl.zstd';
      const expected = join(root, `--${slug}--`, nativeId, name);
      let fd: number | undefined;
      try {
        if (realpathSync(dirname(expected)) !== dirname(expected) || relative(root, expected).startsWith('..')) continue;
        fd = openSync(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const st = fstatSync(fd);
        if (!st.isFile() || st.size <= 0 || st.size > MAX_COMPRESSED) return null;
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
        if (data.length > MAX_DECOMPRESSED) return null;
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
