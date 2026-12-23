/**
 * Worktree cleanup context retained while a group dismissal is incomplete.
 *
 * A record is written after every session close has been verified, before the
 * first disband attempt. A later retry merges into it; successful disbanding
 * consumes it. Reads and writes prune expired records so an abandoned group
 * does not leave cleanup state forever.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';

export const PENDING_DISMISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface PendingDismissRecord {
  workingDirs: string[];
  closedSessionCount: number;
  createdAt: number;
  updatedAt: number;
}

interface PendingDismissEntry extends PendingDismissRecord {
  chatId: string;
}

type Store = Record<string, PendingDismissEntry>;

function storePath(dataDir: string): string {
  return join(dataDir, 'pending-dismiss.json');
}

function validDirList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(dir => typeof dir === 'string' && dir.length > 0);
}

function readStore(path: string, now: number): Store {
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid pending dismiss store');
  }
  const store = parsed as Record<string, unknown>;
  for (const [chatId, value] of Object.entries(store)) {
    const entry = value as Partial<PendingDismissEntry> | null;
    if (!entry || entry.chatId !== chatId || !validDirList(entry.workingDirs)
      || !Number.isSafeInteger(entry.closedSessionCount) || (entry.closedSessionCount ?? -1) < 0
      || !Number.isFinite(entry.createdAt) || !Number.isFinite(entry.updatedAt)) {
      throw new Error('invalid pending dismiss record');
    }
  }
  return Object.fromEntries(Object.entries(store).filter(([, value]) =>
    now - (value as PendingDismissEntry).updatedAt <= PENDING_DISMISS_TTL_MS)) as Store;
}

function writeStore(path: string, store: Store): void {
  atomicWriteFileSync(path, `${JSON.stringify(store, null, 2)}\n`, {
    mode: 0o600,
    durable: true,
    followTargetSymlink: false,
  });
}

function normalizedDirs(dirs: readonly string[]): string[] {
  return [...new Set(dirs.map(dir => resolve(dir)))];
}

/** Merge one fully-closed attempt into the durable retry context. */
export function mergePendingDismiss(
  dataDir: string,
  chatId: string,
  workingDirs: readonly string[],
  closedSessionCount: number,
  now: number = Date.now(),
): PendingDismissRecord {
  if (!Number.isSafeInteger(closedSessionCount) || closedSessionCount < 0) {
    throw new Error('invalid pending dismiss close count');
  }
  mkdirSync(dataDir, { recursive: true });
  const path = storePath(dataDir);
  return withFileLockSync(path, () => {
    const store = readStore(path, now);
    const previous = store[chatId];
    const record: PendingDismissEntry = {
      chatId,
      workingDirs: normalizedDirs([...(previous?.workingDirs ?? []), ...workingDirs]),
      closedSessionCount: (previous?.closedSessionCount ?? 0) + closedSessionCount,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    store[chatId] = record;
    writeStore(path, store);
    const { chatId: _, ...result } = record;
    return result;
  });
}

/** Read one unexpired retry context without consuming it. */
export function getPendingDismiss(
  dataDir: string,
  chatId: string,
  now: number = Date.now(),
): PendingDismissRecord | undefined {
  const path = storePath(dataDir);
  return withFileLockSync(path, () => {
    const store = readStore(path, now);
    const record = store[chatId];
    if (!record) return undefined;
    const { chatId: _, ...result } = record;
    return result;
  });
}

/** Delete a retry context after the chat is gone (or explicitly abandoned). */
export function clearPendingDismiss(dataDir: string, chatId: string): boolean {
  const path = storePath(dataDir);
  if (!existsSync(path)) return false;
  return withFileLockSync(path, () => {
    const store = readStore(path, Date.now());
    if (!store[chatId]) return false;
    delete store[chatId];
    writeStore(path, store);
    return true;
  });
}
