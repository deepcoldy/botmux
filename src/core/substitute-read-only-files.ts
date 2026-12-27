import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

/** Per-session attachment root shared by the trusted downloader and the
 * substitute-only PreToolUse read guard. Hashing keeps even a malformed legacy
 * session id from becoming path segments. */
export function substituteReadOnlyAttachmentsRoot(dataDir: string, sessionId: string): string {
  const key = createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
  return join(resolve(dataDir), 'substitute-read-only', key, 'attachments');
}
