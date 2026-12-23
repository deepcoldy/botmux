import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, type Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BotConfig } from '../bot-registry.js';
import { atomicWriteFileAtSync, atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { configuredWorkingDirs, expandHomePath } from '../utils/working-dir.js';
import { workspaceAgentsSaveContent } from './workspace-agents-format.js';

export const MAX_WORKSPACE_AGENTS_BYTES = 256 * 1024;

export interface WorkspaceAgentsSnapshot {
  path: string;
  directoryRevision: string;
  revision: string;
  exists: boolean;
  content: string;
  maxBytes: number;
}

export interface WorkspaceAgentsEdit {
  directoryRevision: string;
  revision: string;
  content: string;
  /**
   * The final formatted text the client predicts from the snapshot its revision
   * is bound to (BOM/CRLF convention applied via the shared format helper).
   * Used by the stale-revision retry path to recognize the first attempt's
   * result after a lost response: the server must not re-derive the target from
   * the current file, whose BOM convention the first write may have migrated.
   */
  expectedContent?: string;
}

export class WorkspaceAgentsError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code); }
}

type WorkspaceConfig = Pick<BotConfig, 'defaultWorkingDir' | 'defaultOncall' | 'workingDir' | 'workingDirs'>;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const inode = (stat: Stats) => `${stat.dev}:${stat.ino}`;

function directoryFor(config: WorkspaceConfig): string {
  const preferred = config.defaultWorkingDir || (config.defaultOncall?.enabled ? config.defaultOncall.workingDir : undefined);
  const dirs = preferred ? [preferred] : configuredWorkingDirs(config);
  if (dirs.length !== 1) throw new WorkspaceAgentsError(dirs.length ? 'workspace_ambiguous' : 'workspace_unconfigured');
  try {
    const path = realpathSync(resolve(expandHomePath(dirs[0])));
    if (!lstatSync(path).isDirectory()) throw new Error();
    return path;
  } catch { throw new WorkspaceAgentsError('workspace_unavailable', 404); }
}

// Pin the containing directory on Linux, where worktrees can be renamed while
// the Dashboard is running. Never follow a leaf link or create a missing root.
function withDirectory<T>(config: WorkspaceConfig, operation: (path: string, leaf: string, stat: Stats, fd?: number) => T): T {
  const path = directoryFor(config);
  const fd = openSync(path, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_DIRECTORY | constants.O_NOFOLLOW));
  try {
    const stat = fstatSync(fd);
    if (!stat.isDirectory() || inode(stat) !== inode(lstatSync(path))) throw new WorkspaceAgentsError('workspace_changed', 409);
    const leaf = join(process.platform === 'linux' ? `/proc/self/fd/${fd}` : path, 'AGENTS.md');
    return operation(path, leaf, stat, process.platform === 'linux' ? fd : undefined);
  } finally { closeSync(fd); }
}

function readLeaf(leaf: string): { content: string; version: string; mode: number } | null {
  let fd: number;
  try { fd = openSync(leaf, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new WorkspaceAgentsError('agents_unreadable', 403);
  }
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1) throw new WorkspaceAgentsError('agents_unsafe', 403);
    if (before.size > MAX_WORKSPACE_AGENTS_BYTES) throw new WorkspaceAgentsError('agents_too_large', 413);
    const buffer = Buffer.alloc(MAX_WORKSPACE_AGENTS_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > MAX_WORKSPACE_AGENTS_BYTES) throw new WorkspaceAgentsError('agents_too_large', 413);
    const after = fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
      || inode(after) !== inode(lstatSync(leaf))) throw new WorkspaceAgentsError('agents_changed', 409);
    const bytes = buffer.subarray(0, size);
    let content: string;
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new WorkspaceAgentsError('agents_not_utf8'); }
    if (content.includes('\0')) throw new WorkspaceAgentsError('agents_not_utf8');
    return { content, mode: after.mode & 0o777, version: hash(`${inode(after)}:${after.mode}:${after.mtimeMs}:${after.ctimeMs}:${hash(bytes)}`) };
  } finally { closeSync(fd); }
}

function snapshot(path: string, directory: Stats, file: ReturnType<typeof readLeaf>): WorkspaceAgentsSnapshot {
  const directoryRevision = hash(`${path}:${inode(directory)}`);
  return { path: join(path, 'AGENTS.md'), directoryRevision, revision: hash(`${directoryRevision}:${file?.version ?? 'missing'}`),
    exists: file !== null, content: file?.content ?? '', maxBytes: MAX_WORKSPACE_AGENTS_BYTES };
}

// rename may have succeeded before the writer's directory fsync failed. A
// retry must confirm durability again instead of treating matching bytes as
// proof that the previous write reached disk.
function confirmDurable(leaf: string, path: string, directory: Stats, directoryFd?: number): void {
  const fileFd = openSync(leaf, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const stat = fstatSync(fileFd);
    if (!stat.isFile() || stat.nlink !== 1) throw new WorkspaceAgentsError('agents_unsafe', 403);
    fsyncSync(fileFd);
  } finally { closeSync(fileFd); }
  if (process.platform === 'win32') return;
  const fd = directoryFd ?? openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (inode(fstatSync(fd)) !== inode(directory)) throw new WorkspaceAgentsError('workspace_changed', 409);
    fsyncSync(fd);
  } finally { if (directoryFd === undefined) closeSync(fd); }
}

export function readWorkspaceAgents(config: WorkspaceConfig): WorkspaceAgentsSnapshot {
  return withDirectory(config, (path, leaf, directory) => snapshot(path, directory, readLeaf(leaf)));
}

/** Resolve configuration again after acquiring the shared file lock. A stale
 * editor must never write into a newly configured directory, even if empty. */
export function saveWorkspaceAgents(getConfig: () => WorkspaceConfig, edit: WorkspaceAgentsEdit): WorkspaceAgentsSnapshot {
  if (typeof edit?.content !== 'string' || typeof edit.revision !== 'string' || typeof edit.directoryRevision !== 'string') {
    throw new WorkspaceAgentsError('invalid_agents_edit');
  }
  if (edit.expectedContent !== undefined
    && (typeof edit.expectedContent !== 'string'
      || Buffer.byteLength(edit.expectedContent, 'utf8') > MAX_WORKSPACE_AGENTS_BYTES * 2 + 64)) {
    throw new WorkspaceAgentsError('invalid_agents_edit');
  }
  const bytes = Buffer.from(edit.content, 'utf8');
  if (bytes.length > MAX_WORKSPACE_AGENTS_BYTES) throw new WorkspaceAgentsError('agents_too_large', 413);
  if (bytes.toString('utf8') !== edit.content || edit.content.includes('\0')) throw new WorkspaceAgentsError('agents_not_utf8');
  return withDirectory(getConfig(), (path, leaf, directory, fd) => withFileLockSync(leaf, () => {
    if (directoryFor(getConfig()) !== path || inode(lstatSync(path)) !== inode(directory)) throw new WorkspaceAgentsError('workspace_changed', 409);
    const before = readLeaf(leaf);
    const current = snapshot(path, directory, before);
    if (current.directoryRevision !== edit.directoryRevision) throw new WorkspaceAgentsError('workspace_changed', 409);
    // Keep an existing CRLF convention when a browser textarea normalizes it.
    const content = workspaceAgentsSaveContent(before?.content ?? null, edit.content);
    const verifiedSnapshot = (expected: string = content) => {
      if (directoryFor(getConfig()) !== path || inode(lstatSync(path)) !== inode(directory)) throw new WorkspaceAgentsError('workspace_changed', 409);
      const after = readLeaf(leaf);
      if (!after || after.content !== expected) throw new WorkspaceAgentsError('agents_changed', 409);
      return snapshot(path, directory, after);
    };
    if (current.revision !== edit.revision) {
      // A lost response is retried with the same revision. The intended bytes
      // are bound to the snapshot that revision refers to: the client sends the
      // formatted expectation computed from that old snapshot. Comparing the
      // current file against a re-derivation from the CURRENT file would
      // double-restore the BOM when the first write migrated the BOM convention
      // (e.g. a no-BOM file whose draft starts with U+FEFF).
      const retryTarget = typeof edit.expectedContent === 'string' ? edit.expectedContent : content;
      if (before?.content === retryTarget) { confirmDurable(leaf, path, directory, fd); return verifiedSnapshot(retryTarget); }
      throw new WorkspaceAgentsError('agents_changed', 409);
    }
    // The size guard belongs to the revision-matched first-write/no-op paths:
    // those write `content`. The stale retry above never writes the re-derived
    // `content`; gating on its size here would reject a legal max-size BOM
    // migration retry, where re-derivation from the now-BOM-leading current file
    // adds a BOM the first write already accounted for.
    if (Buffer.byteLength(content, 'utf8') > MAX_WORKSPACE_AGENTS_BYTES) throw new WorkspaceAgentsError('agents_too_large', 413);
    if (before?.content === content) { confirmDurable(leaf, path, directory, fd); return verifiedSnapshot(); }
    const options = { mode: before?.mode ?? 0o644, durable: true, followTargetSymlink: false };
    if (fd !== undefined) atomicWriteFileAtSync(fd, 'AGENTS.md', content, options);
    else atomicWriteFileSync(leaf, content, options);
    return verifiedSnapshot();
  }, { maxWaitMs: 250 }));
}
