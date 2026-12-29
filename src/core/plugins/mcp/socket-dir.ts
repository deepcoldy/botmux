/**
 * Where a session's MCP Gateway socket directory lives, and when it goes away.
 * Kept free of the Gateway server itself so the daemon can name and remove
 * these directories without loading the MCP SDK.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import { withFileLock, withFileLockSync } from '../../../utils/file-lock.js';
import { clearMcpGatewayLaunchRecord, readMcpGatewayLaunchRecord } from './launch-record.js';

/** Root for every Gateway socket directory.
 *
 * spawnCli repoints the worker's own TMPDIR at the per-session scratch tree
 * (~/.cache/botmux/session-tmp/<profile>/<sessionId>, #1592) before the host
 * binds. Following tmpdir() after that would place g.sock ~125 bytes deep on
 * macOS and listen() fails with EINVAL, so the worker pins the inherited root
 * first. Unpinned callers keep the plain tmpdir() behaviour. */
let pinnedGatewaySocketRoot: string | undefined;

export function pinSessionMcpGatewaySocketRoot(root: string): void {
  pinnedGatewaySocketRoot ??= root;
}

export function sessionMcpGatewaySocketRoot(): string {
  return pinnedGatewaySocketRoot ?? tmpdir();
}

/** Deterministic per-session Gateway socket directory.
 *
 * The name is a pure function of (dataDir, sessionId) — NO random component —
 * so a replacement worker (daemon restart / upgrade) re-serves the socket at
 * the exact path a surviving persistent pane's relay already holds in its
 * environment, and the relay can simply reconnect instead of the worker having
 * to kill the pane and cold-resume the CLI.
 *
 * Stays under sessionMcpGatewaySocketRoot() (not dataDir, and not the session
 * scratch TMPDIR) to keep the Unix socket below macOS's short sun_path limit,
 * and keeps the `bmcp-<uid>-` prefix so the existing Seatbelt
 * deny regex (sessionMcpGatewayPathRegex) covers it unchanged. The predictable
 * name is safe because ensurePrivateGatewayDir fails closed unless the
 * directory is a real 0700 directory owned by this uid — a squatter can only
 * DoS session startup, never observe traffic (connections still require the
 * rotating auth token). */
export function sessionMcpGatewaySocketDir(sessionId: string, dataDir: string): string {
  return join(sessionMcpGatewaySocketRoot(), gatewayDirName(sessionId, dataDir, process.getuid?.() ?? 0));
}

/** Deterministic per-session Gateway socket path (see sessionMcpGatewaySocketDir). */
export function sessionMcpGatewaySocketPath(sessionId: string, dataDir: string): string {
  return join(sessionMcpGatewaySocketDir(sessionId, dataDir), 'g.sock');
}

/** Deterministic protected HTTP egress socket beside the session MCP socket. */
export function sessionProtectedHttpEgressSocketPath(sessionId: string, dataDir: string): string {
  return join(sessionMcpGatewaySocketDir(sessionId, dataDir), 'e.sock');
}

/** Create-or-verify the deterministic session socket directory. */
export function ensurePrivateGatewayDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
    return;
  } catch (err: any) {
    if (err?.code !== 'EEXIST') throw err;
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) {
    throw new Error(`Gateway socket dir ${dir} exists and is not a directory (planted symlink/file?)`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(`Gateway socket dir ${dir} is owned by uid ${stat.uid} (expected ${uid})`);
  }
  if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

function gatewayDirName(sessionId: string, dataDir: string, uid: number): string {
  const sessionKey = createHash('sha256')
    .update(dataDir)
    .update('\0')
    .update(sessionId)
    .digest('hex')
    .slice(0, 16);
  return `bmcp-${uid}-${sessionKey}`;
}

/** Serialize every cooperative mutation of one session's Gateway directory.
 * Daemon retirement and worker MCP/egress initialization share this lock even
 * when they run in different processes. The lock lives under dataDir rather
 * than the socket root so independently pinned tmpdir aliases cannot diverge. */
function gatewayLifecycleLockTarget(sessionId: string, dataDir: string): string {
  return join(
    resolvePath(dataDir),
    'mcp-gateway-lifecycle',
    gatewayDirName(sessionId, dataDir, process.getuid?.() ?? 0),
  );
}

/** Async host startup must not block the worker event loop while waiting. */
export async function withSessionMcpGatewayLifecycleLock<T>(
  sessionId: string,
  dataDir: string,
  action: () => Promise<T>,
): Promise<T> {
  const target = gatewayLifecycleLockTarget(sessionId, dataDir);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  return withFileLock(target, action);
}

export function withSessionMcpGatewayLifecycleSync<T>(
  sessionId: string,
  dataDir: string,
  action: () => T,
): T {
  const target = gatewayLifecycleLockTarget(sessionId, dataDir);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  return withFileLockSync(target, action);
}

function isOwnRealDir(path: string, uid: number): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === uid;
  } catch { return false; }
}

/**
 * Retire a durably closed session's Gateway directory (socket, auth token) and
 * its launch record (#1937). `beforeRemove` runs under the same cross-process
 * lifecycle lock used by host initialization. The old directory is renamed and
 * removed in that critical section: a replacement that was still closed at the
 * check can only recreate a fresh directory after retirement, while an
 * already-active replacement makes the callback refuse it. A deletion failure
 * is rolled back while the lock is still held, and the launch record is cleared
 * only after every selected directory has been removed.
 *
 * Only for logical close after worker exit. The recorded path is honoured only
 * when its name is this session's own deterministic name. Returns false when
 * the ownership callback rejects removal.
 */
export function removeSessionMcpGatewayDir(
  sessionId: string,
  dataDir: string,
  beforeRemove: () => boolean = () => true,
): boolean {
  const uid = process.getuid?.();
  if (uid === undefined) return true;
  return withSessionMcpGatewayLifecycleSync(sessionId, dataDir, () => {
    if (!beforeRemove()) return false;
    const name = gatewayDirName(sessionId, dataDir, uid);
    const dirs = new Set([join(sessionMcpGatewaySocketRoot(), name)]);
    const recorded = readMcpGatewayLaunchRecord(dataDir, sessionId)?.socketPath;
    if (recorded && basename(dirname(recorded)) === name) dirs.add(dirname(recorded));
    const renamed: Array<{ dir: string; retiredPath: string }> = [];
    try {
      for (const dir of dirs) {
        if (!isOwnRealDir(dir, uid)) continue;
        const retiredPath = `${dir}.retired-${process.pid}-${randomBytes(8).toString('hex')}`;
        try {
          renameSync(dir, retiredPath);
          renamed.push({ dir, retiredPath });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      for (const { retiredPath } of renamed) rmSync(retiredPath, { recursive: true, force: true });
    } catch (error) {
      // Do not strand random retired suffixes that the orphan sweep cannot
      // recognize. No cooperative creator can race this rollback: the same
      // lifecycle lock is still held here.
      for (const { dir, retiredPath } of renamed.reverse()) {
        try {
          if (existsSync(retiredPath) && !existsSync(dir)) renameSync(retiredPath, dir);
        } catch { /* preserve the original deletion error */ }
      }
      throw error;
    }
    clearMcpGatewayLaunchRecord(dataDir, sessionId);
    return true;
  });
}

/** Whether something accepts connections on the Unix socket at `path`. */
export function unixSocketAccepting(path: string, timeoutMs = 1_000): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection(path);
    const done = (accepting: boolean) => { socket.destroy(); resolve(accepting); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export interface GatewayDirSweepOptions {
  /** Defaults to sessionMcpGatewaySocketRoot(). */
  root?: string;
  now?: number;
  graceMs?: number;
  /** Which of `needles` (full resolved/real directory paths plus bare directory
   *  names) a live process references; `null` = cannot tell, and then nothing
   *  is removed this round. */
  liveReferences: (needles: readonly string[]) => Promise<ReadonlySet<string> | null>;
  socketAccepting?: (socketPath: string) => Promise<boolean>;
}

const GATEWAY_DIR_SWEEP_GRACE_MS = 60_000;

/**
 * Reclaim Gateway directories nobody serves or uses any more (#1937): a
 * crashed worker, a close that bypassed the worker pool, or a build that
 * predates removeSessionMcpGatewayDir left them behind.
 *
 * Every `bmcp-<uid>-*` directory under the socket root qualifies, whichever
 * data dir it was named for, unless: it belongs to an active session of this
 * data dir; it is younger than the grace window; its socket accepts
 * connections (a live host); or a live process references it — a bwrap
 * sandbox binds the directory BY INODE and a relay carries the socket path, so
 * a surviving persistent pane keeps its directory. Anything else holds only a
 * stale socket file and a token nobody can use; the next host recreates it.
 */
export async function sweepOrphanSessionMcpGatewayDirs(
  dataDir: string,
  protectedSessionIds: ReadonlySet<string>,
  opts: GatewayDirSweepOptions,
): Promise<string[]> {
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  const root = opts.root ?? sessionMcpGatewaySocketRoot();
  const now = opts.now ?? Date.now();
  const graceMs = opts.graceMs ?? GATEWAY_DIR_SWEEP_GRACE_MS;
  const accepting = opts.socketAccepting ?? unixSocketAccepting;
  const pattern = new RegExp(`^bmcp-${uid}-[0-9a-f]{16}$`);
  const keep = new Set([...protectedSessionIds].map(id => gatewayDirName(id, dataDir, uid)));
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  const candidates: Array<{ dir: string; needles: string[] }> = [];
  for (const name of names) {
    if (!pattern.test(name) || keep.has(name)) continue;
    const dir = join(root, name);
    if (!isOwnRealDir(dir, uid)) continue;
    try { if (now - lstatSync(dir).mtimeMs <= graceMs) continue; } catch { continue; }
    const socketPath = join(dir, 'g.sock');
    if (existsSync(socketPath) && await accepting(socketPath)) continue;
    // Pass the full resolved / real directory path so Linux /proc/<pid>/fd/*
    // and /proc/<pid>/cwd prefix checks (insideAny) match open sockets/files
    // even when argv/environ do not mention the directory name; also keep the
    // bare directory name for alias-path argv/environ references and callers
    // that match by basename (#5058).
    const needles = new Set<string>([resolvePath(dir), dir]);
    try { needles.add(realpathSync(dir)); } catch { /* gone — resolved path + name still apply */ }
    needles.add(name);
    candidates.push({ dir, needles: [...needles] });
  }
  if (candidates.length === 0) return [];
  const live = await opts.liveReferences([...new Set(candidates.flatMap(candidate => candidate.needles))]);
  if (!live) return [];
  const removed: string[] = [];
  for (const { dir, needles } of candidates) {
    if (needles.some(needle => live.has(needle))) continue;
    const socketPath = join(dir, 'g.sock');
    try {
      // A host may have bound this directory since the batch probe (a resume
      // reusing the deterministic path). Re-prove this one directory, then
      // remove it with no await in between.
      if (existsSync(socketPath) && await accepting(socketPath)) continue;
      if (now - lstatSync(dir).mtimeMs <= graceMs) continue;
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch { /* best-effort: the next round retries */ }
  }
  return removed;
}
