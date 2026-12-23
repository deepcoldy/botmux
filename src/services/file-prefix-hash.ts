import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';

const PREFIX_READ_CHUNK_BYTES = 1024 * 1024;

/** Prove that the bytes before an incremental cursor are unchanged. A stat
 * match alone cannot distinguish append from a same-inode rewrite. Any open,
 * read, short-read or identity failure is unverifiable and must force a rescan. */
export function hashFilePrefix(
  path: string,
  endOffset: number,
  expected: { dev: number; ino: number },
): string | null {
  if (!Number.isSafeInteger(endOffset) || endOffset < 0) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size < endOffset) return null;
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(Math.min(PREFIX_READ_CHUNK_BYTES, Math.max(1, endOffset)));
    let offset = 0;
    while (offset < endOffset) {
      const wanted = Math.min(buffer.length, endOffset - offset);
      const bytes = readSync(fd, buffer, 0, wanted, offset);
      if (bytes <= 0) return null;
      hash.update(buffer.subarray(0, bytes));
      offset += bytes;
    }
    const after = fstatSync(fd);
    const pathAfter = statSync(path);
    if (after.dev !== expected.dev || after.ino !== expected.ino || after.size < endOffset
      || pathAfter.dev !== expected.dev || pathAfter.ino !== expected.ino || pathAfter.size < endOffset) return null;
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}
