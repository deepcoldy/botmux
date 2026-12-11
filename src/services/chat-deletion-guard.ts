/**
 * Cross-daemon fence between durable session creation and a failed fork's chat
 * deletion. The lock covers the outer SQLite COMMIT, while the marker remains
 * after the lock is released so Lark's asynchronous delete cannot reopen the
 * scan-to-delete race. A successful deletion leaves a tombstone; an abort or a
 * definite delete failure removes only the operation-owned marker.
 *
 * A crash can leave a marker whose Lark outcome is unknown. Creation stays
 * fail-closed in that case: expiring the marker could recreate a session in a
 * chat whose delete actually committed. Operators can remove the orphaned group
 * and its marker together during manual recovery.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { acquireFileLockSync, type FileLockOptions, type FileLockSyncLease } from '../utils/file-lock.js';

interface DeletionMarker {
  version: 1;
  operationId: string;
  phase: 'pending' | 'completed';
  createdAt: string;
  completedAt?: string;
}

interface GuardPaths {
  root: string;
  lockTarget: string;
  marker: string;
  key: string;
}

export class ChatDeletionInProgressError extends Error {
  override readonly name = 'ChatDeletionInProgressError';

  constructor(readonly chatId: string) {
    super(`session creation refused because chat deletion is pending or completed: ${chatId}`);
  }
}

export class ChatDeletionGuardOwnershipError extends Error {
  override readonly name = 'ChatDeletionGuardOwnershipError';

  constructor(message: string) {
    super(message);
  }
}

export interface ChatDeletionGuard {
  readonly operationId: string;
  /** Preserve a tombstone after Lark confirms deletion. */
  complete(): void;
  /** Permit later creation only when deletion was definitively abandoned/failed. */
  abort(): void;
}

function pathsFor(dataDir: string, chatId: string): GuardPaths {
  const root = join(resolve(dataDir), 'chat-deletion-guards');
  const id = createHash('sha256').update(chatId).digest('hex');
  return {
    root,
    lockTarget: join(root, id),
    marker: join(root, `${id}.delete.json`),
    key: join(root, id),
  };
}

function readMarker(paths: GuardPaths): DeletionMarker | undefined {
  let raw: string;
  try {
    raw = readFileSync(paths.marker, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<DeletionMarker>;
  if (parsed.version !== 1 || typeof parsed.operationId !== 'string' || !parsed.operationId
      || (parsed.phase !== 'pending' && parsed.phase !== 'completed')
      || typeof parsed.createdAt !== 'string') {
    throw new ChatDeletionGuardOwnershipError(`invalid chat deletion marker: ${paths.marker}`);
  }
  return parsed as DeletionMarker;
}

function writeMarker(paths: GuardPaths, marker: DeletionMarker): void {
  const tmp = `${paths.marker}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(marker), { encoding: 'utf-8', mode: 0o600 });
  renameSync(tmp, paths.marker);
}

function withGuardLock<T>(paths: GuardPaths, action: () => T): T {
  mkdirSync(paths.root, { recursive: true });
  const lease = acquireFileLockSync(paths.lockTarget);
  try {
    return action();
  } finally {
    lease.release();
  }
}

interface CreationTransactionContext {
  leases: Map<string, FileLockSyncLease>;
  lockOptions?: FileLockOptions;
}

const creationTransactions: CreationTransactionContext[] = [];

/** Hold every new-active-row fence acquired by persistRow through the outermost
 * synchronous transaction's COMMIT/ROLLBACK. Releasing after the INSERT but
 * before COMMIT would let cleanup scan an empty snapshot and delete too early. */
export function withChatSessionCreationTransactionSync<T>(
  action: () => T,
  lockOptions?: FileLockOptions,
): T {
  const context: CreationTransactionContext = { leases: new Map(), lockOptions };
  creationTransactions.push(context);
  try {
    return action();
  } finally {
    creationTransactions.pop();
    for (const lease of [...context.leases.values()].reverse()) lease.release();
  }
}

/** Fence one first active-row write or a non-active→active transition. Autocommit
 * writes release on return; transactional writes transfer the lease to
 * withChatSessionCreationTransactionSync. */
export function withChatSessionCreationFenceSync<T>(
  dataDir: string,
  chatId: string,
  transactionOpen: boolean,
  action: () => T,
  lockOptions?: FileLockOptions,
): T {
  // The fence coordinates deletion of a real Lark chat. Rows without a chat id
  // (terminal/process-cleanup fixtures and chat-less sessions) have no deletion
  // target and must write through exactly as before the fence existed.
  if (typeof chatId !== 'string' || chatId.length === 0) return action();
  const paths = pathsFor(dataDir, chatId);
  // The explicit context also covers compatibility fakes that do not expose the
  // SQLite transaction flag; holding through its finally is still correct after COMMIT.
  const transactional = transactionOpen || creationTransactions.length > 0;
  let inheritedLockOptions: FileLockOptions | undefined;
  for (let i = creationTransactions.length - 1; i >= 0; i--) {
    inheritedLockOptions ??= creationTransactions[i].lockOptions;
    if (creationTransactions[i].leases.has(paths.key)) return action();
  }
  if (transactional && creationTransactions.length === 0) {
    throw new Error(`chat session creation transaction is not fenced: ${chatId}`);
  }

  mkdirSync(paths.root, { recursive: true });
  const lease = acquireFileLockSync(paths.lockTarget, lockOptions ?? inheritedLockOptions ?? {});
  let transferred = false;
  try {
    // Any marker — including a crash-left pending marker — fails closed.
    if (readMarker(paths)) throw new ChatDeletionInProgressError(chatId);
    if (transactional) {
      creationTransactions[creationTransactions.length - 1].leases.set(paths.key, lease);
      transferred = true;
    }
    return action();
  } finally {
    if (!transferred) lease.release();
  }
}

/** Publish the marker and verify inventory under one lock. `inventoryIsEmpty`
 * runs synchronously and may read every bot store. No Lark await occurs under
 * this lock, so peers never block their event loop behind network latency. */
function completeGuard(paths: GuardPaths, operationId: string): void {
  withGuardLock(paths, () => {
    const marker = readMarker(paths);
    if (marker?.operationId !== operationId) {
      throw new ChatDeletionGuardOwnershipError(`chat deletion guard changed before completion: ${paths.marker}`);
    }
    writeMarker(paths, { ...marker, phase: 'completed', completedAt: marker.completedAt ?? new Date().toISOString() });
  });
}

function abortGuard(paths: GuardPaths, operationId: string): void {
  withGuardLock(paths, () => {
    const marker = readMarker(paths);
    if (!marker) return;
    if (marker.operationId !== operationId || marker.phase !== 'pending') {
      throw new ChatDeletionGuardOwnershipError(`chat deletion guard changed before abort: ${paths.marker}`);
    }
    unlinkSync(paths.marker);
  });
}

export interface ChatDeletionGuardSnapshot extends ChatDeletionGuard {
  readonly phase: 'pending' | 'completed';
}

/** Return an operation-owned marker for explicit, authorized recovery. Callers
 * must still prove the chat outcome before aborting it; this is not a bypass for
 * ordinary session creation. */
export function getChatDeletionGuardSync(dataDir: string, chatId: string): ChatDeletionGuardSnapshot | undefined {
  const paths = pathsFor(dataDir, chatId);
  return withGuardLock(paths, () => {
    const marker = readMarker(paths);
    if (!marker) return undefined;
    return {
      operationId: marker.operationId,
      phase: marker.phase,
      complete: () => completeGuard(paths, marker.operationId),
      abort: () => abortGuard(paths, marker.operationId),
    };
  });
}

export function acquireChatDeletionGuardSync(
  dataDir: string,
  chatId: string,
  inventoryIsEmpty: () => boolean,
): ChatDeletionGuard | undefined {
  const paths = pathsFor(dataDir, chatId);
  return withGuardLock(paths, () => {
    if (readMarker(paths)) return undefined;
    const operationId = randomUUID();
    writeMarker(paths, { version: 1, operationId, phase: 'pending', createdAt: new Date().toISOString() });
    const abandonAfterInventory = () => {
      const marker = readMarker(paths);
      if (marker?.operationId === operationId) unlinkSync(paths.marker);
    };
    let empty = false;
    try {
      empty = inventoryIsEmpty();
    } catch (error) {
      try { abandonAfterInventory(); } catch { /* the marker remains fail-closed */ }
      throw error;
    }
    if (!empty) {
      abandonAfterInventory();
      return undefined;
    }

    return {
      operationId,
      complete: () => completeGuard(paths, operationId),
      abort: () => abortGuard(paths, operationId),
    };
  });
}
