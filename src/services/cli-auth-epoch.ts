/**
 * Generation counter for one person's local CLI homes.
 *
 * Revoking deletes `~/.botmux/data/{lark-cli,bytedcli}-home/<openId>`, but a
 * CLI can rewrite its session files after that delete, and an in-flight login
 * can stamp a fresh HOME with the credential we just forgot. The epoch file
 * is the authority: revoke bumps it before logout, and a HOME is usable only
 * when its `.botmux-auth-epoch` stamp equals the current epoch.
 *
 * A missing stamp is valid only at epoch 0, so upgrading does not force every
 * existing login to scan again.
 */
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { isUsableOpenId } from '../utils/user-token.js';

export const CLI_AUTH_EPOCH_ROOT = join(homedir(), '.botmux', 'data', 'cli-auth-epoch');
export const CLI_AUTH_EPOCH_STAMP = '.botmux-auth-epoch';
// A failed disk write must still retire this daemon's cached and in-flight
// identities. A successful explicit retry persists the floor for other daemons.
const pendingEpochFloors = new Map<string, number>();

function epochPath(openId: string): string {
  return join(CLI_AUTH_EPOCH_ROOT, openId);
}

function parseEpoch(text: string): number | null {
  const n = Number(text.trim());
  return Number.isInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER ? n : null;
}

function readEpochFile(path: string): number {
  try {
    return parseEpoch(readFileSync(path, 'utf8')) ?? 0;
  } catch {
    return 0;
  }
}

/** Current epoch. Unusable ids and a missing file are 0 (legacy logins stay valid). */
export function readCliAuthEpoch(openId: string): number {
  if (!isUsableOpenId(openId)) return 0;
  return Math.max(readEpochFile(epochPath(openId)), pendingEpochFloors.get(openId) ?? 0);
}

/** Run a read/compare/write section against the same lock used by revocation. */
export function withCliAuthEpochLock<T>(key: string, fn: (currentEpoch: number) => T): T {
  if (!isUsableOpenId(key)) throw new Error(`[cli-auth-epoch] unusable key: ${JSON.stringify(key)}`);
  const path = epochPath(key);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return withFileLockSync(path, () => fn(Math.max(readEpochFile(path), pendingEpochFloors.get(key) ?? 0)));
}

/**
 * Advance this person's epoch by one. The read stays inside the lock and must
 * not take it again — `withFileLockSync` is not reentrant.
 */
export function bumpCliAuthEpoch(openId: string): number {
  if (!isUsableOpenId(openId)) throw new Error('cli_auth_epoch_invalid_key');
  const fallback = readCliAuthEpoch(openId) + 1;
  try {
    return withCliAuthEpochLock(openId, current => {
      const next = current + 1;
      pendingEpochFloors.set(openId, next);
      atomicWriteFileSync(epochPath(openId), String(next), { mode: 0o600 });
      pendingEpochFloors.delete(openId);
      return next;
    });
  } catch (error) {
    // Directory/lock failures happen before the callback, and still must
    // prevent this daemon from republishing a credential already revoked.
    pendingEpochFloors.set(openId, Math.max(pendingEpochFloors.get(openId) ?? 0, fallback));
    throw error;
  }
}

/** When the epoch of `key` last moved (a revocation); -Infinity when it never did. */
export function cliAuthEpochChangedAt(key: string): number {
  if (!isUsableOpenId(key)) return Number.NEGATIVE_INFINITY;
  try { return statSync(epochPath(key)).mtimeMs; } catch { return Number.NEGATIVE_INFINITY; }
}

/** True when this HOME may still authenticate `openId`. */
export function cliAuthEpochAllows(openId: string, home: string): boolean {
  const epoch = readCliAuthEpoch(openId);
  let stamp: number | null;
  try {
    stamp = parseEpoch(readFileSync(join(home, CLI_AUTH_EPOCH_STAMP), 'utf8'));
  } catch {
    stamp = null;
  }
  if (stamp === null) return epoch === 0;
  return stamp === epoch;
}

/** Record the epoch that was current when this HOME became a login. */
export function stampCliAuthEpoch(openId: string, home: string): void {
  atomicWriteFileSync(join(home, CLI_AUTH_EPOCH_STAMP), String(readCliAuthEpoch(openId)), { mode: 0o600 });
}

/** A file-backed wrapper must read a live directory entry, including epoch 0.
 * Missing or corrupt authority is a refusal rather than a valid legacy stamp. */
export function captureCliAuthEpochFile(key: string): { path: string; epoch: number } {
  return withCliAuthEpochLock(key, () => {
    const path = epochPath(key);
    let value: number | null;
    try { value = parseEpoch(readFileSync(path, 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      value = 0;
      atomicWriteFileSync(path, '0', { mode: 0o600 });
    }
    if (value === null) throw new Error('cli_auth_epoch_invalid');
    return { path: join(realpathSync(CLI_AUTH_EPOCH_ROOT), key), epoch: value };
  });
}
