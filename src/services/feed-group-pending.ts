/**
 * Durable feed-group work waiting for an owner OAuth grant. Reminder throttling
 * is deliberately a separate concern: a suppressed second card must never drop
 * the second chat's continuation.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';

export type FeedGroupAuthorizationContinuation =
  | { operation: 'tag'; chatId: string }
  | { operation: 'close'; chatId: string; sessionId: string };

interface PendingFile {
  version: 1;
  appId: string;
  ownerOpenId: string;
  items: FeedGroupAuthorizationContinuation[];
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/;

export function feedGroupContinuation(value: unknown): FeedGroupAuthorizationContinuation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.chatId !== 'string' || !candidate.chatId || candidate.chatId.length > 512) return null;
  if (candidate.operation === 'tag') {
    return Object.keys(candidate).every(key => ['operation', 'chatId'].includes(key))
      ? { operation: 'tag', chatId: candidate.chatId } : null;
  }
  if (candidate.operation === 'close' && typeof candidate.sessionId === 'string'
    && candidate.sessionId.length > 0 && candidate.sessionId.length <= 512
    && Object.keys(candidate).every(key => ['operation', 'chatId', 'sessionId'].includes(key))) {
    return { operation: 'close', chatId: candidate.chatId, sessionId: candidate.sessionId };
  }
  return null;
}

function pendingPath(appId: string, ownerOpenId: string): string {
  if (!SAFE_ID.test(appId) || !SAFE_ID.test(ownerOpenId)) throw new Error('invalid feed-group continuation owner');
  return join(config.session.dataDir, 'feed-group-pending', `${appId}-${ownerOpenId}.json`);
}

function readPending(appId: string, ownerOpenId: string): PendingFile {
  const empty: PendingFile = { version: 1, appId, ownerOpenId, items: [] };
  try {
    const value = JSON.parse(readFileSync(pendingPath(appId, ownerOpenId), 'utf8')) as PendingFile;
    if (value.version !== 1 || value.appId !== appId || value.ownerOpenId !== ownerOpenId || !Array.isArray(value.items)) return empty;
    const items = value.items.map(feedGroupContinuation).filter((item): item is FeedGroupAuthorizationContinuation => !!item);
    return { ...value, items };
  } catch { return empty; }
}

function writePending(path: string, pending: PendingFile): void {
  mkdirSync(join(config.session.dataDir, 'feed-group-pending'), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, JSON.stringify(pending), { mode: 0o600, durable: true, followTargetSymlink: false });
}

function sameContinuation(a: FeedGroupAuthorizationContinuation, b: FeedGroupAuthorizationContinuation): boolean {
  return a.operation === b.operation && a.chatId === b.chatId
    && (a.operation !== 'close' || (b.operation === 'close' && a.sessionId === b.sessionId));
}

/** Register before checking nudge throttling. Duplicate births are idempotent. */
export function registerPendingFeedGroupContinuation(
  appId: string,
  ownerOpenId: string,
  continuation: FeedGroupAuthorizationContinuation,
): void {
  const path = pendingPath(appId, ownerOpenId);
  mkdirSync(join(config.session.dataDir, 'feed-group-pending'), { recursive: true, mode: 0o700 });
  withFileLockSync(path, () => {
    const pending = readPending(appId, ownerOpenId);
    if (pending.items.some(item => sameContinuation(item, continuation))) return;
    pending.items.push(continuation);
    writePending(path, pending);
  });
}

export function listPendingFeedGroupContinuations(
  appId: string,
  ownerOpenId: string,
): FeedGroupAuthorizationContinuation[] {
  return readPending(appId, ownerOpenId).items.map(item => ({ ...item }));
}

/** Remove only the exact completed operation; concurrent registrations survive. */
export function completePendingFeedGroupContinuation(
  appId: string,
  ownerOpenId: string,
  continuation: FeedGroupAuthorizationContinuation,
): void {
  const path = pendingPath(appId, ownerOpenId);
  mkdirSync(join(config.session.dataDir, 'feed-group-pending'), { recursive: true, mode: 0o700 });
  withFileLockSync(path, () => {
    const pending = readPending(appId, ownerOpenId);
    pending.items = pending.items.filter(item => !sameContinuation(item, continuation));
    writePending(path, pending);
  });
}
