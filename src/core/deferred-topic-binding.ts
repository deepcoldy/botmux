import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { withFileLock } from '../utils/file-lock.js';

export interface DeferredTopicBinding {
  sessionId: string;
  turnId: string;
  chatId: string;
  larkAppId: string;
  routingAnchor: string;
  rootMessageId: string;
  /** Native topic for display only. Replies still use rootMessageId. */
  threadId?: string;
  createdAt: string;
}

function bindingDir(dataDir: string): string {
  return join(dataDir, 'deferred-topics');
}

export function deferredTopicBindingPath(dataDir: string, sessionId: string): string {
  return join(bindingDir(dataDir), `${sessionId}.json`);
}

function parseDeferredTopicBinding(raw: string, sessionId: string): DeferredTopicBinding | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<DeferredTopicBinding>;
    if (
      parsed.sessionId !== sessionId
      || typeof parsed.turnId !== 'string'
      || typeof parsed.chatId !== 'string'
      || typeof parsed.larkAppId !== 'string'
      || typeof parsed.routingAnchor !== 'string'
      || typeof parsed.rootMessageId !== 'string'
      || !parsed.rootMessageId.startsWith('om_')
      || typeof parsed.createdAt !== 'string'
    ) return undefined;
    return parsed as DeferredTopicBinding;
  } catch {
    return undefined;
  }
}

export type DeferredTopicBindingObservation =
  | { status: 'present'; binding: DeferredTopicBinding }
  | { status: 'missing' }
  | { status: 'unobservable'; code?: string };

const UNOBSERVABLE_FS_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);

/**
 * Three-state observation of a deferred-topic binding sidecar.
 * Distinguishes confirmed absence (`missing`) from permission/sandbox masking
 * (`unobservable`) so CLI status/list views never claim a masked host binding
 * is permanently unmaterialized.
 */
export function observeDeferredTopicBinding(
  dataDir: string,
  sessionId: string,
  opts?: { hostFilesystemHidden?: boolean },
): DeferredTopicBindingObservation {
  const path = deferredTopicBindingPath(dataDir, sessionId);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      if (opts?.hostFilesystemHidden) {
        return { status: 'unobservable', code };
      }
      // Check whether the sidecar dir or dataDir itself is inaccessible (e.g.
      // chmod 000 or Seatbelt read-deny), which can surface as ENOENT or EACCES.
      for (const dir of [bindingDir(dataDir), dataDir]) {
        try {
          accessSync(dir, constants.R_OK | constants.X_OK);
          break;
        } catch (dirErr) {
          const dirCode = (dirErr as NodeJS.ErrnoException | null)?.code;
          if (dirCode && UNOBSERVABLE_FS_CODES.has(dirCode)) {
            return { status: 'unobservable', code: dirCode };
          }
          if (dirCode !== 'ENOENT' && dirCode !== 'ENOTDIR') {
            return { status: 'unobservable', code: dirCode };
          }
        }
      }
      return { status: 'missing' };
    }
    return { status: 'unobservable', code };
  }
  const binding = parseDeferredTopicBinding(raw, sessionId);
  return binding ? { status: 'present', binding } : { status: 'missing' };
}

export function readDeferredTopicBinding(
  dataDir: string,
  sessionId: string,
): DeferredTopicBinding | undefined {
  const path = deferredTopicBindingPath(dataDir, sessionId);
  if (!existsSync(path)) return undefined;
  try {
    return parseDeferredTopicBinding(readFileSync(path, 'utf8'), sessionId);
  } catch {
    return undefined;
  }
}

export function writeDeferredTopicBinding(
  dataDir: string,
  binding: DeferredTopicBinding,
): void {
  const path = deferredTopicBindingPath(dataDir, binding.sessionId);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(binding, null, 2), 'utf8');
  renameSync(tmp, path);
}

/** Serialize the first-message claim across concurrent `botmux send`
 * processes. The callback may hold the lock across the Lark request: that is
 * intentional, because releasing it before the provider returns would allow
 * two callers to create two roots for the same deferred run. */
export function withDeferredTopicBindingLock<T>(
  dataDir: string,
  sessionId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const path = deferredTopicBindingPath(dataDir, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  return withFileLock(path, fn, { maxWaitMs: 30_000 });
}

export function removeDeferredTopicBinding(dataDir: string, sessionId: string): void {
  const path = deferredTopicBindingPath(dataDir, sessionId);
  try { rmSync(path, { force: true }); } catch { /* best-effort lifecycle cleanup */ }
}

/** Whether this process can create files in the host binding sidecar. A
 * sandboxed / read-isolated CLI cannot (EPERM), and must route the claim
 * through the daemon instead. Probes with a real create because seatbelt and
 * bwrap deny on the write itself, not on `access()`. */
export function probeDeferredTopicBindingWritable(dataDir: string): boolean {
  const dir = bindingDir(dataDir);
  const probe = join(dir, `.probe-${process.pid}-${randomUUID()}`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(probe, '', { flag: 'wx' });
  } catch {
    return false;
  }
  try { rmSync(probe, { force: true }); } catch { /* best-effort */ }
  return true;
}
