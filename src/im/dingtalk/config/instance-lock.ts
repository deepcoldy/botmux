import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { withFileLock } from '../../../utils/file-lock.js';

/**
 * Shared by the gateway's whole lifetime and temporary identify connections.
 * withFileLock appends ".lock": the actual pathname is <botRoot>/gateway.lock,
 * NOT gateway.lock.lock. Never signal a live owner to make room for pairing.
 */
export async function withDingtalkInstanceLock<T>(
  botRoot: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 100;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 5_000) {
    throw new Error('dingtalk_instance_lock_invalid_timeout');
  }
  if (typeof botRoot !== 'string' || !botRoot.trim()) {
    throw new Error('dingtalk_instance_lock_invalid_root');
  }
  const root = resolve(botRoot);
  await mkdir(root, { recursive: true, mode: 0o700 });
  return withFileLock(join(root, 'gateway'), fn, { maxWaitMs: timeoutMs });
}
