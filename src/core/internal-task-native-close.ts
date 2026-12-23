import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

interface NativeCloseExecution { eventId: string; workerGeneration: number; turnId: string }

/** Host-owned receipt, independent of the worker inbox transaction. Only
 * worker-pool's verified teardown may write it. Never treat it as a business
 * result, or use it for another turn on the same session. */
function receipt(dataDir: string, appId: string, sessionId: string, execution: NativeCloseExecution) {
  const { eventId, workerGeneration, turnId } = execution;
  if (!appId || !sessionId || !eventId || !turnId || !Number.isSafeInteger(workerGeneration) || workerGeneration < 1) {
    throw new Error('invalid_internal_native_close');
  }
  const payload = JSON.stringify({ version: 1, appId, sessionId, eventId, workerGeneration, turnId });
  const dir = join(dataDir, 'internal-native-close-v1');
  const path = join(dir, createHash('sha256').update(payload).digest('hex') + '.json');
  return { dir, path, payload };
}

export function recordInternalNativeClose(dataDir: string, appId: string, sessionId: string, execution: NativeCloseExecution): void {
  const { dir, path, payload } = receipt(dataDir, appId, sessionId, execution);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, payload, { mode: 0o600, durable: true, followTargetSymlink: false });
}

export function hasInternalNativeClose(dataDir: string, appId: string, sessionId: string, execution: NativeCloseExecution): boolean {
  const { path, payload } = receipt(dataDir, appId, sessionId, execution);
  if (!existsSync(path)) return false;
  if (readFileSync(path, 'utf8') !== payload) throw new Error('internal_native_close_receipt_mismatch');
  return true;
}
