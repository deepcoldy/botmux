import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { nativeSessionRenameTitleMatches } from '../utils/session-rename-text.js';

/**
 * Codex-family CLIs record a native rename as one appended line of
 * `<home>/session_index.jsonl` — `{"id","thread_name","updated_at"}` —
 * written when `/rename <title>` executes (recorded on Codex 0.167.0 and
 * TRAE 0.216.0). It is the rename's durable receipt: unlike the screen it
 * does not depend on footer or placeholder copy.
 */

/** Byte length now; 0 when the index does not exist yet. */
export function nativeSessionIndexSize(path: string): number {
  try { return statSync(path).size; } catch { return 0; }
}

/** Appended renames are a few hundred bytes; never read more than this. */
const MAX_DELTA_BYTES = 1024 * 1024;

/**
 * Whether a line appended after `fromByte` is a receipt for `sessionId`.
 *
 * A live watcher has an append baseline captured immediately before typing the
 * command. On that path the exact native thread id plus any non-empty new title
 * is the receipt: terminal input normalization, rewriting or truncation must not
 * make an already-executed rename wait for a timeout. A historical scan has no
 * such baseline and still requires a normalized title match.
 *
 * A partial first line (the file was rewritten) or malformed lines are skipped;
 * an unreadable or not-yet-grown index proves nothing.
 */
export function nativeSessionIndexNamedSince(
  path: string,
  fromByte: number,
  title: string,
  sessionId: string,
  mode: 'live' | 'historical' = 'historical',
): boolean {
  const wanted = title.trim();
  if (!wanted || !sessionId.trim()) return false;
  let size: number;
  try { size = statSync(path).size; } catch { return false; }
  if (size <= fromByte) return false;
  const start = Math.max(fromByte, size - MAX_DELTA_BYTES);
  const buffer = Buffer.alloc(size - start);
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* best effort */ }
  }
  for (const line of buffer.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
      // Codex/TRAE thread ids are UUIDs; persisted configuration may carry a
      // different case from the index writer without denoting another thread.
      if (typeof record.id !== 'string' || record.id.toLowerCase() !== sessionId.toLowerCase()
        || typeof record.thread_name !== 'string') continue;
      if (mode === 'live' ? record.thread_name.trim().length > 0
        : nativeSessionRenameTitleMatches(record.thread_name, wanted)) return true;
    } catch { /* partial or foreign line */ }
  }
  return false;
}

/**
 * A probe armed right before the rename command is typed: in live mode, true
 * once this exact native thread appends any non-empty title after that moment.
 * The explicit `fromByte: 0` recovery probe is historical instead and requires
 * a normalized title match. Without a native id there is no safe shared-file
 * fallback: another thread's rename must never release this session's input.
 */
export function watchNativeSessionIndex(
  path: string,
  title: string,
  getSessionId: () => string | undefined,
  fromByte?: number,
): () => boolean {
  const baseline = fromByte ?? nativeSessionIndexSize(path);
  // Zero is a real live baseline when the index was absent/empty at arm time;
  // only the explicitly requested full-history recovery scan uses title match.
  const mode = fromByte === 0 ? 'historical' : 'live';
  let confirmedThread: string | undefined;
  return () => {
    // Identity can be proven AFTER a persistent reattach armed this probe.
    // Keep the original baseline so the valid receipt written meanwhile still
    // counts; while no id is proven, no record can release input.
    const sessionId = getSessionId()?.toLowerCase();
    if (!sessionId?.trim()) return false;
    // Rotation or unrelated appends can push a confirmed rename out of the
    // bounded history scan. Keep that proof for this watcher and thread only.
    if (sessionId === confirmedThread) return true;
    const recorded = nativeSessionIndexNamedSince(path, baseline, title, sessionId, mode);
    if (recorded && mode === 'historical') confirmedThread = sessionId;
    return recorded;
  };
}
