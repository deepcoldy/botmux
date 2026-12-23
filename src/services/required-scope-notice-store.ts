import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';

// Keep the latest result in this process if the data directory is read-only.
// A successful write or removal brings the persisted receipt up to date.
const temporaryReceipts = new Map<string, string | null>();

export function requiredScopeNoticeKey(adminOpenId: string, missingScopes: readonly string[]): string {
  const scopes = [...new Set(missingScopes)].sort();
  return createHash('sha256').update(JSON.stringify([adminOpenId, scopes])).digest('hex');
}

function noticePath(dataDir: string, larkAppId: string): string {
  return join(dataDir, `required-scope-notified-${larkAppId}.sha256`);
}

export function wasRequiredScopeNoticeDelivered(dataDir: string, larkAppId: string, key: string): boolean {
  const path = noticePath(dataDir, larkAppId);
  if (temporaryReceipts.has(path)) return temporaryReceipts.get(path) === key;
  try {
    return readFileSync(path, 'utf8').trim() === key;
  } catch {
    return false;
  }
}

/** Store only after a successful DM. */
export function recordRequiredScopeNoticeDelivered(dataDir: string, larkAppId: string, key: string): void {
  const path = noticePath(dataDir, larkAppId);
  try {
    mkdirSync(dataDir, { recursive: true });
    atomicWriteFileSync(path, `${key}\n`, { mode: 0o600, followTargetSymlink: false });
    temporaryReceipts.delete(path);
  } catch {
    temporaryReceipts.set(path, key);
    logger.warn(`[${larkAppId}] Could not store the required-scope notice receipt.`);
  }
}

/** A confirmed healthy check ends the previous missing-scope episode. */
export function clearRequiredScopeNotice(dataDir: string, larkAppId: string): void {
  const path = noticePath(dataDir, larkAppId);
  try {
    rmSync(path, { force: true });
    temporaryReceipts.delete(path);
  } catch {
    temporaryReceipts.set(path, null);
    logger.warn(`[${larkAppId}] Could not clear the previous required-scope notice receipt.`);
  }
}
