import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** Bounded read of a regular file; the leaf symlink is never followed. */
export function readAuthorityFile(file: string, maxBytes: number): string {
  const flags = constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const fd = openSync(file, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('invalid_authority_file');
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= maxBytes) {
      const chunk = Buffer.allocUnsafe(Math.min(16_384, maxBytes + 1 - size));
      const count = readSync(fd, chunk, 0, chunk.byteLength, null);
      if (!count) break;
      chunks.push(chunk.subarray(0, count));
      size += count;
    }
    if (size > maxBytes) throw new Error('authority_file_too_large');
    return Buffer.concat(chunks).toString('utf8');
  } finally { closeSync(fd); }
}

function fsyncDirectory(file: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dirname(file), 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export class NativeGatewayAuthorityCommitError extends Error {
  override readonly name = 'NativeGatewayAuthorityCommitError';
  constructor(options: { cause: unknown }) {
    super('native_gateway_authority_commit_unconfirmed', options);
  }
}

/** 0600, crash-durable, atomic replacement without following a target symlink. */
export function writeAuthorityFileAtomic(
  file: string,
  data: string,
  syncDirectory: (file: string) => void = fsyncDirectory,
): void {
  let parent: string;
  try { parent = realpathSync(dirname(file)); } catch { parent = dirname(file); }
  const target = join(parent, basename(file));
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
      | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW), 0o600);
    writeFileSync(fd, data, 'utf8');
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, target);
    renamed = true;
    syncDirectory(target);
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* best effort */ } }
    try { unlinkSync(tmp); } catch { /* it may not have been created */ }
    if (renamed) throw new NativeGatewayAuthorityCommitError({ cause: error });
    throw error;
  }
}
