import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

const RECEIPT_FILE = 'botmux-system-prompt.json';
const MAX_RECEIPT_BYTES = 1024;
const validNativeSessionId = (id: string) => /^[\w-][\w.-]{0,127}$/.test(id);

function receiptPath(sessionsDir: string | undefined, nativeSessionId: string): string | undefined {
  if (!sessionsDir || !validNativeSessionId(nativeSessionId)) return undefined;
  return join(sessionsDir, nativeSessionId, RECEIPT_FILE);
}

function promptDigest(appendSystemPrompt: string): string {
  return createHash('sha256').update(appendSystemPrompt, 'utf8').digest('hex');
}

/**
 * A legacy ACP prompt is durable native history only after session/prompt succeeds.
 * The hash proves that this exact host prompt reached the native session without
 * storing the prompt (which can contain credential policy) in another plaintext file.
 */
export function hasOnlyLoopsSystemPromptReceipt(
  sessionsDir: string | undefined,
  nativeSessionId: string,
  appendSystemPrompt: string,
): boolean {
  const path = receiptPath(sessionsDir, nativeSessionId);
  if (!path) return false;
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES) return false;
    const value: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    return !!value && typeof value === 'object'
      && (value as { version?: unknown }).version === 1
      && (value as { promptSha256?: unknown }).promptSha256 === promptDigest(appendSystemPrompt);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Best effort: callers retain a pending flag and retry after later successful turns. */
export function recordOnlyLoopsSystemPromptReceipt(
  sessionsDir: string | undefined,
  nativeSessionId: string,
  appendSystemPrompt: string,
): boolean {
  const path = receiptPath(sessionsDir, nativeSessionId);
  if (!path) return false;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(path, JSON.stringify({ version: 1, promptSha256: promptDigest(appendSystemPrompt) }), {
      mode: 0o600,
      followTargetSymlink: false,
      durable: true,
    });
    return true;
  } catch {
    // Failure to prove injection must not fail a completed native turn.
    return false;
  }
}
