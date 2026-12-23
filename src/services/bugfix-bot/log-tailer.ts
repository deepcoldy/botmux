// Incremental, rotation-aware reader for append-only daemon logs. It only
// ever yields complete lines, never re-reads bytes it already consumed, and
// starts from the end of a file it has never seen (baseline) so enabling the
// feature does not replay weeks of history into the bot.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';

export interface FileCursor {
  dev: number;
  ino: number;
  offset: number;
  /** Base64 of the file's first bytes when the cursor was taken. Detects an
   *  in-place truncate that regrew past `offset` before the next read, which
   *  size alone cannot tell apart from an append. */
  head?: string;
}

const HEAD_BYTES = 64;

function readHead(fd: number, size: number): string {
  const length = Math.min(HEAD_BYTES, size);
  if (length === 0) return '';
  const buffer = Buffer.alloc(length);
  const n = readSync(fd, buffer, 0, length, 0);
  return buffer.subarray(0, n).toString('base64');
}

function sameHead(fd: number, size: number, head: string | undefined): boolean {
  if (head === undefined) return true;
  const expectedLength = Buffer.from(head, 'base64').length;
  if (size < expectedLength) return false;
  const buffer = Buffer.alloc(expectedLength);
  const n = readSync(fd, buffer, 0, expectedLength, 0);
  return buffer.subarray(0, n).toString('base64') === head;
}

export interface TailResult {
  cursor: FileCursor;
  lines: string[];
  /** True when the file was first seen and only a baseline was recorded. */
  baselined: boolean;
  /** True when the per-call byte budget stopped the read early. */
  truncatedByBudget: boolean;
  /** True when the inode changed since the previous cursor (rename rotation). */
  rotated: boolean;
}

export interface TailOptions {
  /** A file with no cursor that appeared at runtime (after the initial
   *  baseline) must be read from offset 0, so an immediate startup FATAL is
   *  not skipped. The default baseline-at-EOF is for pre-existing history. */
  readNewFileFromStart?: boolean;
  /** For a no-cursor file, read from 0 when its birth time is at/after this
   *  epoch ms (a log created around supervisor/daemon startup). Old files are
   *  still baselined to avoid replaying history. */
  readIfBornAfterMs?: number;
  /** Emit a trailing line that has no newline when the read reaches EOF.
   *  Used for static rotated `.1` archives, whose final record is complete
   *  even without a trailing newline. Live files leave this false so a
   *  half-written line waits for the next append. */
  flushAtEof?: boolean;
}

export const DEFAULT_TAIL_BUDGET_BYTES = 1024 * 1024;

/**
 * Read the complete new lines of `path` after `previous`.
 *
 * - No previous cursor → baseline at the current size, yield nothing, unless
 *   `readNewFileFromStart` is set (a runtime-created file), in which case the
 *   whole file is read.
 * - Different inode (rotated by rename) → read the new file from 0 and set
 *   `rotated` so the caller can drain the old inode's `.1` sibling.
 * - Same inode but truncated (smaller than the offset, or the head bytes
 *   changed) → read from 0.
 * - A trailing partial line is left for the next call (offset stops before it).
 * - Returns `null` when the file does not exist; other I/O errors throw.
 */
export function tailNewLines(
  path: string,
  previous: FileCursor | undefined,
  budgetBytes: number = DEFAULT_TAIL_BUDGET_BYTES,
  options: TailOptions = {},
): TailResult | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    const identity = { dev: stat.dev, ino: stat.ino };
    let cursor = previous;
    if (!cursor) {
      const bornFresh = options.readIfBornAfterMs !== undefined
        && Number.isFinite(stat.birthtimeMs)
        && stat.birthtimeMs > 0
        && stat.birthtimeMs >= options.readIfBornAfterMs;
      if (options.readNewFileFromStart || bornFresh) {
        // Runtime-created / boot-fresh file: read from 0 so a startup FATAL
        // is not skipped by the baseline-to-EOF.
        cursor = { ...identity, offset: 0, head: readHead(fd, stat.size) };
      } else {
        return { cursor: { ...identity, offset: stat.size, head: readHead(fd, stat.size) }, lines: [], baselined: true, truncatedByBudget: false, rotated: false };
      }
    }
    const rotated = !!previous && (previous.dev !== stat.dev || previous.ino !== stat.ino);
    const sameFile = cursor.dev === stat.dev && cursor.ino === stat.ino;
    const continues = sameFile && stat.size >= cursor.offset && sameHead(fd, stat.size, cursor.head);
    const start = continues ? cursor.offset : 0;
    const head = continues && cursor.head !== undefined && Buffer.from(cursor.head, 'base64').length >= HEAD_BYTES
      ? cursor.head
      : readHead(fd, stat.size);
    const available = stat.size - start;
    if (available <= 0) {
      return { cursor: { ...identity, offset: start, head }, lines: [], baselined: false, truncatedByBudget: false, rotated };
    }
    const length = Math.min(available, budgetBytes);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    const reachedEof = available <= budgetBytes;
    const lastNewline = buffer.lastIndexOf(0x0a, read - 1);
    if (lastNewline < 0) {
      // A single line longer than the whole budget: skip it rather than stall
      // forever on it. A short read reaching EOF is either a partial live line
      // (wait) or, for a static archive with flushAtEof, its complete final line.
      if (read === budgetBytes) {
        return { cursor: { ...identity, offset: start + read, head }, lines: [], baselined: false, truncatedByBudget: true, rotated };
      }
      if (options.flushAtEof && read > 0) {
        return { cursor: { ...identity, offset: start + read, head }, lines: [buffer.subarray(0, read).toString('utf8')], baselined: false, truncatedByBudget: false, rotated };
      }
      return { cursor: { ...identity, offset: start, head }, lines: [], baselined: false, truncatedByBudget: false, rotated };
    }
    const consumed = lastNewline + 1;
    const text = buffer.subarray(0, consumed).toString('utf8');
    const lines = text.split('\n');
    lines.pop(); // the empty string after the final newline
    // A static archive may end with a complete record lacking a trailing newline.
    const trailing = buffer.subarray(consumed, read).toString('utf8');
    if (options.flushAtEof && reachedEof && trailing.length > 0) lines.push(trailing);
    return {
      cursor: { ...identity, offset: start + (options.flushAtEof && reachedEof ? read : consumed), head },
      lines,
      baselined: false,
      truncatedByBudget: available > length,
      rotated,
    };
  } finally {
    closeSync(fd);
  }
}

/** Size + mtime probe used by liveness (log silence). */
export function fileMtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}
