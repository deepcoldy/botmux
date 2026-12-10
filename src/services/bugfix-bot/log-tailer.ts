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
}

export const DEFAULT_TAIL_BUDGET_BYTES = 1024 * 1024;

/**
 * Read the complete new lines of `path` after `previous`.
 *
 * - No previous cursor → baseline at the current size, yield nothing.
 * - Different inode (rotated by rename) → read the new file from 0.
 * - Same inode but truncated (smaller than the offset, or the head bytes
 *   changed) → read from 0.
 * - A trailing partial line is left for the next call (offset stops before it).
 * - Returns `null` when the file does not exist; other I/O errors throw.
 */
export function tailNewLines(
  path: string,
  previous: FileCursor | undefined,
  budgetBytes: number = DEFAULT_TAIL_BUDGET_BYTES,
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
    if (!previous) {
      return { cursor: { ...identity, offset: stat.size, head: readHead(fd, stat.size) }, lines: [], baselined: true, truncatedByBudget: false };
    }
    const sameFile = previous.dev === stat.dev && previous.ino === stat.ino;
    const continues = sameFile && stat.size >= previous.offset && sameHead(fd, stat.size, previous.head);
    const start = continues ? previous.offset : 0;
    const head = continues && previous.head !== undefined && Buffer.from(previous.head, 'base64').length >= HEAD_BYTES
      ? previous.head
      : readHead(fd, stat.size);
    const available = stat.size - start;
    if (available <= 0) {
      return { cursor: { ...identity, offset: start, head }, lines: [], baselined: false, truncatedByBudget: false };
    }
    const length = Math.min(available, budgetBytes);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    const lastNewline = buffer.lastIndexOf(0x0a, read - 1);
    if (lastNewline < 0) {
      // A single line longer than the whole budget: skip it rather than stall
      // forever on it; a partial line within budget just waits.
      const skip = read === budgetBytes ? read : 0;
      return { cursor: { ...identity, offset: start + skip, head }, lines: [], baselined: false, truncatedByBudget: skip > 0 };
    }
    const consumed = lastNewline + 1;
    const text = buffer.subarray(0, consumed).toString('utf8');
    const lines = text.split('\n');
    lines.pop(); // the empty string after the final newline
    return {
      cursor: { ...identity, offset: start + consumed, head },
      lines,
      baselined: false,
      truncatedByBudget: available > length,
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
