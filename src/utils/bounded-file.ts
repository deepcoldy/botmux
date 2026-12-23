import { fstatSync, readSync } from 'node:fs';

/** Read an already-open regular file. A file that grows past the observed
 * size during the read is unavailable to this snapshot. */
export function readBoundedFileSync(fd: number, maxBytes: number): Buffer | undefined {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.size > maxBytes) return undefined;
  const data = Buffer.allocUnsafe(stat.size + 1);
  let offset = 0;
  while (offset < data.length) {
    const count = readSync(fd, data, offset, data.length - offset, offset);
    if (!count) return data.subarray(0, offset);
    offset += count;
  }
  return undefined;
}
