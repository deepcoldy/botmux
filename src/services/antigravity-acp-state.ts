/** ACP has a data-directory option that the native TUI does not expose.
 * Keep its restart recovery database private to one Botmux topic. HOME and
 * ~/.gemini/config (rules, MCP and provider configuration) stay unchanged. */
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow } from './sqlite-compat.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { FileLockTimeoutError, withFileLock } from '../utils/file-lock.js';
import { readProcessStartIdentity } from '../utils/process-identity.js';

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/** Native ACP expects a RELATIVE name below ~/.gemini, not an absolute path. */
export function antigravityAcpStateName(sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) throw new Error('Invalid Antigravity topic identity');
  return `antigravity-cli/botmux-acp/${sessionId}`;
}

export function antigravityAcpStateDir(sessionId: string, home = homedir()): string {
  return join(home, '.gemini', antigravityAcpStateName(sessionId));
}

/** An isolated store is authoritative once created; never fall back to global
 * history on a missing/corrupt isolated file. Used by host-side readers too. */
export function antigravitySessionStateDir(sessionId: string, home = homedir(), mapPath = (path: string) => path): string {
  const isolated = antigravityAcpStateDir(sessionId, home);
  return existsSync(mapPath(join(isolated, '.store-ready'))) ? isolated : join(home, '.gemini', 'antigravity-cli');
}

/** Called under the topic's process lease. Import only its exact saved native
 * conversation, with a SQLite snapshot that includes committed WAL data.
 * Publish the DB last so a failed/interrupted import can safely be retried. */
export function prepareAntigravityAcpState(input: {
  sessionId: string;
  nativeSessionId?: string;
  home?: string;
}): string {
  const home = input.home ?? homedir();
  const root = antigravityAcpStateDir(input.sessionId, home);
  const shared = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const ready = (): string => {
    if (!existsSync(join(root, '.store-ready'))) atomicWriteFileSync(join(root, '.store-ready'), '1\n');
    return root;
  };
  // The CLI's file-fallback OAuth identity and user settings remain shared;
  // never link conversations, summaries, presence locks or the brain tree.
  for (const file of ['antigravity-oauth-token', 'settings.json', 'installation_id']) {
    const source = join(shared, file);
    const target = join(root, file);
    if (existsSync(source) && !existsSync(target)) symlinkSync(source, target);
  }
  const id = input.nativeSessionId;
  const conversations = join(root, 'conversations');
  if (!id) {
    if (existsSync(conversations) && readdirSync(conversations).some(file => file.endsWith('.db'))) {
      throw new Error('Antigravity topic already has saved conversations; its exact native session ID is required');
    }
    return ready();
  }
  if (!SAFE_ID.test(id)) throw new Error('Invalid Antigravity native session identity');
  const target = join(conversations, `${id}.db`);
  if (existsSync(target)) return ready();
  if (existsSync(join(root, '.store-ready'))) {
    throw new Error('Antigravity isolated conversation is unavailable; refusing to restore stale global history');
  }
  const source = join(shared, 'conversations', `${id}.db`);
  if (!existsSync(source)) throw new Error('Antigravity saved conversation is unavailable; refusing to start a replacement conversation');
  const stage = join(root, `.import-${randomUUID()}`);
  mkdirSync(stage, { mode: 0o700 });
  try {
    // agy's closed WAL-format snapshots can lack their WAL index. SQLite needs
    // a normal connection to initialize those read locks (readOnly fails with
    // SQLITE_CANTOPEN); VACUUM INTO does not mutate the source conversation.
    const db = openDatabaseSyncOrThrow(source);
    try { db.exec(`VACUUM INTO '${join(stage, 'conversation.db').replace(/'/g, "''")}'`); }
    finally { db.close(); }
    const brain = join(shared, 'brain', id);
    if (existsSync(brain)) {
      cpSync(brain, join(stage, 'brain'), { recursive: true });
      mkdirSync(join(root, 'brain'), { recursive: true });
      // A brain without its published DB can only be an unfinished import.
      rmSync(join(root, 'brain', id), { recursive: true, force: true });
      renameSync(join(stage, 'brain'), join(root, 'brain', id));
    }
    mkdirSync(conversations, { recursive: true });
    renameSync(join(stage, 'conversation.db'), target);
  } finally { rmSync(stage, { recursive: true, force: true }); }
  return ready();
}

/** Lease the native group, including its owner-death cleanup, before opening
 * a topic's state. A runner PID alone dies before its native child is reaped. */
export async function withAntigravityAcpState<T>(input: {
  sessionId: string;
  nativeSessionId?: string;
  home?: string;
  signal: AbortSignal;
}, run: (name: string, beforeStart: (pid: number) => void) => Promise<T>): Promise<T> {
  input.signal.throwIfAborted();
  const root = antigravityAcpStateDir(input.sessionId, input.home);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const marker = join(root, 'native-owner.json');
  const deadline = Date.now() + 5_000;
  while (true) {
    input.signal.throwIfAborted();
    let entered = false;
    try {
      return await withFileLock(join(root, 'process'), async () => {
        entered = true;
        while (existsSync(marker)) {
          input.signal.throwIfAborted();
          const owner = JSON.parse(readFileSync(marker, 'utf8')) as { pid?: unknown; start?: unknown };
          if (!Number.isSafeInteger(owner.pid) || Number(owner.pid) <= 1) throw new Error('Invalid Antigravity native process lease');
          const pid = Number(owner.pid);
          let alive = true;
          try { process.kill(pid, 0); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
          }
          const current = alive && typeof owner.start === 'string' ? readProcessStartIdentity(pid) : undefined;
          if (!alive || (current !== undefined && current !== owner.start)) break;
          if (Date.now() >= deadline) throw new Error('Previous Antigravity native process is still shutting down');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        input.signal.throwIfAborted();
        prepareAntigravityAcpState(input);
        let ownLease = false;
        try {
          return await run(antigravityAcpStateName(input.sessionId), pid => {
            input.signal.throwIfAborted();
            const start = readProcessStartIdentity(pid);
            atomicWriteFileSync(marker, JSON.stringify({ pid, ...(start ? { start } : {}) }), { mode: 0o600 });
            ownLease = true;
          });
        } finally {
          // run() resolves/rejects only after the owned native group is reaped.
          if (ownLease) rmSync(marker, { force: true });
        }
      }, { maxWaitMs: 100 });
    } catch (error) {
      // Short lock waits let cancellation win while another turn owns the
      // topic. Never retry errors thrown after entering the business callback.
      if (entered) throw error;
      input.signal.throwIfAborted();
      if (!(error instanceof FileLockTimeoutError) || Date.now() >= deadline) throw error;
    }
  }
}
