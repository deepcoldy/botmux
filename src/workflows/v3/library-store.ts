/**
 * Filesystem store for v3 Saved Workflows.
 *
 * The caller always supplies `dataDir`; this store never consults HOME/cwd and
 * therefore cannot accidentally mix the new library with the legacy workflow
 * search paths. Mutable metadata updates are locked + atomic. Revision files
 * are immutable, content-addressed, and installed without replacement.
 */

import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  promises as fs,
  readSync,
  realpathSync,
  statSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, sep } from 'node:path';

import { atomicWriteFile, atomicWriteFileAtSync } from '../../utils/atomic-write.js';
import {
  fsyncDirectorySyncPortable,
  fsyncRegularFileSync,
} from '../../utils/fs-durability.js';
import { withFileLock } from '../../utils/file-lock.js';
import {
  SAVED_WORKFLOW_ID_RE,
  SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
  SAVED_WORKFLOW_REVISION_ID_RE,
  buildSavedWorkflowRevision,
  isWrittenSavedWorkflowRevisionSchema,
  canonicalJsonStringify,
  loadSavedWorkflowRevision,
  mintSavedWorkflowId,
  validateSavedWorkflowMetadata,
  type LoadedSavedWorkflowRevision,
  type SavedWorkflowMetadata,
  type SavedWorkflowOwner,
  type SavedWorkflowRevisionDraft,
  type SavedWorkflowRevisionPayloadV1,
  type SavedWorkflowScope,
  type StoredSavedWorkflowRevision,
} from './library-schema.js';

const LIBRARY_DIR = 'workflow-library';
const METADATA_FILE = 'metadata.json';
const REVISIONS_DIR = 'revisions';
const READ_CHUNK_BYTES = 64 * 1024;

export const MAX_SAVED_WORKFLOW_METADATA_BYTES = 256 * 1024;
export const MAX_SAVED_WORKFLOW_REVISION_BYTES = 4 * 1024 * 1024;

const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_STORED_REVISION_KEYS = new Set([
  'contentHash', 'payload', 'revisionId', 'schemaVersion',
]);

export class SavedWorkflowNotFoundError extends Error {
  constructor(public readonly workflowId: string) {
    super(`Saved workflow '${workflowId}' not found`);
    this.name = 'SavedWorkflowNotFoundError';
  }
}

export class SavedWorkflowPermissionError extends Error {
  constructor(public readonly workflowId: string) {
    super(`Only the owner may modify saved workflow '${workflowId}'`);
    this.name = 'SavedWorkflowPermissionError';
  }
}

export class SavedWorkflowConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SavedWorkflowConflictError';
  }
}

export interface CreateSavedWorkflowInput {
  displayName: string;
  aliases?: string[];
  owner: SavedWorkflowOwner;
  scope: SavedWorkflowScope;
  revision: SavedWorkflowRevisionDraft;
  /** true => immediately runnable; false => draft-only. Defaults to true. */
  publish?: boolean;
  /** Test/import seam. Production callers let the store mint the id. */
  workflowId?: string;
  now?: Date;
}

export interface AppendSavedWorkflowRevisionInput {
  actor: SavedWorkflowOwner;
  revision: SavedWorkflowRevisionDraft;
  publish?: boolean;
  /** Optimistic concurrency guard. */
  expectedLatestRevision?: string;
  now?: Date;
}

export interface SavedWorkflowWriteResult {
  metadata: SavedWorkflowMetadata;
  revision: LoadedSavedWorkflowRevision;
}

/**
 * Fully allocated deterministic library object used by crash-recoverable
 * host-owned publishers. Unlike `createSavedWorkflow`, this API never adopts
 * or removes a partial final directory: an existing target must be the exact
 * canonical object the caller expected.
 */
export interface CreateOrRecoverExactSavedWorkflowInput {
  expectedMetadata: SavedWorkflowMetadata;
  expectedRevision: StoredSavedWorkflowRevision;
  /** Committed-state verification sets this false so missing bytes stay fatal. */
  createIfMissing?: boolean;
}

export interface ExactSavedWorkflowWriteResult extends SavedWorkflowWriteResult {
  created: boolean;
}

export interface ListSavedWorkflowOptions {
  chatId?: string;
  actor?: SavedWorkflowOwner;
  includeArchived?: boolean;
  /** Draft-only workflows are owner-visible by default; this can suppress them. */
  includeDrafts?: boolean;
}

export interface SavedWorkflowListResult {
  entries: SavedWorkflowMetadata[];
  invalid: Array<{ workflowId: string; error: string }>;
}

export function workflowLibraryRoot(dataDir: string): string {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') {
    throw new Error('dataDir is required');
  }
  if (dataDir.includes('\0')) {
    throw new Error('Invalid dataDir: contains NUL byte');
  }
  return join(dataDir, LIBRARY_DIR);
}

function isWithinRealRoot(realRoot: string, candidateRealPath: string): boolean {
  if (candidateRealPath === realRoot) return true;
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  return candidateRealPath.startsWith(prefix);
}

interface ManagedDirectoryAnchor {
  /** Open on POSIX; Windows cannot open directories through Node's fs API. */
  fd?: number;
  /** Linux: /proc/self/fd/<fd>. Other platforms: canonical directory path. */
  path: string;
  realPath: string;
  stats: Stats;
  pinned: boolean;
}

function sameInode(left: Pick<Stats, 'dev' | 'ino'>, right: Pick<Stats, 'dev' | 'ino'>): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function directoryOpenFlags(): number {
  return fsConstants.O_RDONLY
    | (fsConstants.O_DIRECTORY ?? 0)
    | (fsConstants.O_NOFOLLOW ?? 0)
    | (fsConstants.O_NONBLOCK ?? 0);
}

/**
 * Node exposes no portable linkat/unlinkat. Linux therefore keeps every leaf
 * operation beneath /proc/self/fd/<dirfd>. On other POSIX platforms require an
 * ancestor chain that an unrelated user cannot replace and re-check the pinned
 * inode around each mutation; this is the same conservative fallback used by
 * the host credential store rather than silently pretending /dev/fd supports
 * child lookup.
 */
function assertNonReplaceableAncestorChain(canonicalPath: string): void {
  if (process.platform === 'win32' || !process.getuid) return;
  const uid = process.getuid();
  const trustedOwner = (owner: number): boolean => owner === uid || owner === 0;
  let childPath = canonicalPath;
  let childStats = statSync(childPath);
  while (true) {
    const ancestorPath = dirname(childPath);
    if (ancestorPath === childPath) return;
    const ancestorStats = statSync(ancestorPath);
    if (!ancestorStats.isDirectory()) {
      throw new SavedWorkflowConflictError('Saved Workflow ancestor is not a directory');
    }
    const untrustedOwnerCanWrite = !trustedOwner(ancestorStats.uid)
      && (ancestorStats.mode & 0o200) !== 0;
    const groupOrOtherCanWrite = (ancestorStats.mode & 0o022) !== 0;
    if (untrustedOwnerCanWrite || groupOrOtherCanWrite) {
      const stickyProtectsChild = (ancestorStats.mode & 0o1000) !== 0
        && trustedOwner(ancestorStats.uid)
        && trustedOwner(childStats.uid);
      if (!stickyProtectsChild) {
        throw new SavedWorkflowConflictError(
          'Saved Workflow directory has a replaceable ancestor; descriptor-safe writes are unavailable',
        );
      }
    }
    childPath = ancestorPath;
    childStats = ancestorStats;
  }
}

function openManagedDirectoryAnchor(path: string, label: string): ManagedDirectoryAnchor {
  const before = lstatSync(path);
  if (before.isSymbolicLink() || !before.isDirectory()) {
    throw new SavedWorkflowConflictError(`Saved Workflow ${label} has unsafe directory topology`);
  }
  const realPath = realpathSync(path);
  const canonical = statSync(realPath);
  if (!canonical.isDirectory() || !sameInode(before, canonical)) {
    throw new SavedWorkflowConflictError(`Saved Workflow ${label} changed while being opened`);
  }

  if (process.platform === 'win32') {
    return { path: realPath, realPath, stats: canonical, pinned: false };
  }

  let fd: number;
  try {
    fd = openSync(path, directoryOpenFlags());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'EISDIR') {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} has unsafe directory topology`);
    }
    throw error;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isDirectory() || !sameInode(before, opened) || !sameInode(canonical, opened)) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} changed while being opened`);
    }
    if (process.platform === 'linux') {
      const anchoredPath = join('/proc/self/fd', String(fd));
      let anchored: Stats;
      try {
        anchored = statSync(anchoredPath);
      } catch (error) {
        throw new SavedWorkflowConflictError(
          `Saved Workflow ${label} requires a procfs directory anchor: ${(error as Error).message}`,
        );
      }
      if (!anchored.isDirectory() || !sameInode(opened, anchored)) {
        throw new SavedWorkflowConflictError(`Saved Workflow ${label} directory anchor is inconsistent`);
      }
      return { fd, path: anchoredPath, realPath, stats: opened, pinned: true };
    }
    assertNonReplaceableAncestorChain(realPath);
    return { fd, path: realPath, realPath, stats: opened, pinned: false };
  } catch (error) {
    try { closeSync(fd); } catch { /* best effort */ }
    throw error;
  }
}

function closeManagedDirectoryAnchor(anchor: ManagedDirectoryAnchor | undefined): void {
  if (anchor?.fd === undefined) return;
  try { closeSync(anchor.fd); } catch { /* best effort */ }
  anchor.fd = undefined;
}

function assertManagedDirectoryStillNamed(anchor: ManagedDirectoryAnchor): void {
  // The descriptor pins the write target; the named-path identity check also
  // prevents acknowledging a commit that an attacker has hidden by swapping
  // the managed pathname after the descriptor was opened.
  let current: Stats;
  try {
    current = lstatSync(anchor.realPath);
  } catch (error) {
    throw new SavedWorkflowConflictError(
      `Saved Workflow directory changed during a write: ${(error as Error).message}`,
    );
  }
  if (current.isSymbolicLink() || !current.isDirectory() || !sameInode(anchor.stats, current)) {
    throw new SavedWorkflowConflictError('Saved Workflow directory changed during a write');
  }
}

function chmodManagedDirectory(anchor: ManagedDirectoryAnchor): void {
  if (anchor.fd !== undefined) fchmodSync(anchor.fd, 0o700);
  else chmodSync(anchor.path, 0o700);
}

async function mkdirManagedDirectory(
  parent: ManagedDirectoryAnchor,
  name: string,
  label: string,
): Promise<ManagedDirectoryAnchor> {
  assertManagedDirectoryStillNamed(parent);
  await fs.mkdir(join(parent.path, name), { mode: 0o700 });
  const child = openManagedDirectoryAnchor(join(parent.path, name), label);
  try {
    chmodManagedDirectory(child);
    assertManagedDirectoryStillNamed(parent);
    return child;
  } catch (error) {
    closeManagedDirectoryAnchor(child);
    throw error;
  }
}

interface SafeManagedPathOptions {
  leafFile?: string;
  allowMissing?: boolean;
  allowMissingLeaf?: boolean;
}

/**
 * Validate only managed path segments underneath `dataDir` (`workflow-library`,
 * `<workflowId>`, `revisions`, and optional leaf file). Ancestors of `dataDir`
 * itself are intentionally never rejected (e.g. macOS `/var -> /private/var`),
 * while every managed segment is lstat-checked against symlinks and non-expected
 * file types and bounded inside `realpath(dataDir)`.
 */
async function assertSafeManagedPath(
  dataDir: string,
  dirSegments: readonly string[],
  options: SafeManagedPathOptions = {},
): Promise<{ exists: boolean }> {
  workflowLibraryRoot(dataDir);
  let realDataDir: string;
  try {
    realDataDir = await fs.realpath(dataDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && options.allowMissing) {
      return { exists: false };
    }
    throw err;
  }

  let current = dataDir;
  for (const segment of dirSegments) {
    current = join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && options.allowMissing) return { exists: false };
      if (code === 'ENOTDIR') {
        throw new SavedWorkflowConflictError(
          `Saved Workflow path '${segment}' has unsafe directory topology`,
        );
      }
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new SavedWorkflowConflictError(
        `Saved Workflow path '${segment}' has unsafe directory topology`,
      );
    }
  }

  let realDir: string;
  try {
    realDir = await fs.realpath(current);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && options.allowMissing) {
      try {
        await fs.lstat(current);
      } catch (lstatError) {
        if ((lstatError as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
        throw lstatError;
      }
      throw new SavedWorkflowConflictError('Saved Workflow directory changed during path validation');
    }
    throw err;
  }
  if (!isWithinRealRoot(realDataDir, realDir)) {
    throw new SavedWorkflowConflictError('Saved Workflow directory escapes dataDir');
  }

  if (options.leafFile !== undefined) {
    const leafPath = join(current, options.leafFile);
    try {
      const leafStat = await fs.lstat(leafPath);
      if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
        throw new SavedWorkflowConflictError(
          `Saved Workflow file '${options.leafFile}' has unsafe file topology`,
        );
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        if (options.allowMissing || options.allowMissingLeaf) return { exists: false };
        throw err;
      }
      if (code === 'ENOTDIR') {
        throw new SavedWorkflowConflictError(
          `Saved Workflow file '${options.leafFile}' has unsafe file topology`,
        );
      }
      throw err;
    }
  }

  return { exists: true };
}

function assertSafeManagedPathSync(
  dataDir: string,
  dirSegments: readonly string[],
  options: SafeManagedPathOptions = {},
): { exists: boolean } {
  workflowLibraryRoot(dataDir);
  let realDataDir: string;
  try {
    realDataDir = realpathSync(dataDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && options.allowMissing) {
      return { exists: false };
    }
    throw err;
  }

  let current = dataDir;
  for (const segment of dirSegments) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && options.allowMissing) return { exists: false };
      if (code === 'ENOTDIR') {
        throw new SavedWorkflowConflictError(
          `Saved Workflow path '${segment}' has unsafe directory topology`,
        );
      }
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new SavedWorkflowConflictError(
        `Saved Workflow path '${segment}' has unsafe directory topology`,
      );
    }
  }

  let realDir: string;
  try {
    realDir = realpathSync(current);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && options.allowMissing) {
      try {
        lstatSync(current);
      } catch (lstatError) {
        if ((lstatError as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
        throw lstatError;
      }
      throw new SavedWorkflowConflictError('Saved Workflow directory changed during path validation');
    }
    throw err;
  }
  if (!isWithinRealRoot(realDataDir, realDir)) {
    throw new SavedWorkflowConflictError('Saved Workflow directory escapes dataDir');
  }

  if (options.leafFile !== undefined) {
    const leafPath = join(current, options.leafFile);
    try {
      const leafStat = lstatSync(leafPath);
      if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
        throw new SavedWorkflowConflictError(
          `Saved Workflow file '${options.leafFile}' has unsafe file topology`,
        );
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        if (options.allowMissing || options.allowMissingLeaf) return { exists: false };
        throw err;
      }
      if (code === 'ENOTDIR') {
        throw new SavedWorkflowConflictError(
          `Saved Workflow file '${options.leafFile}' has unsafe file topology`,
        );
      }
      throw err;
    }
  }

  return { exists: true };
}

function safeReadOpenFlags(): number {
  const noFollow = process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
  const nonBlock = process.platform === 'win32' ? 0 : (fsConstants.O_NONBLOCK ?? 0);
  return fsConstants.O_RDONLY | noFollow | nonBlock;
}

function isUnsafeOpenTopologyCode(code: string | undefined): boolean {
  return code === 'ELOOP' || code === 'ENXIO' || code === 'EISDIR' || code === 'ENOTDIR';
}

async function readHandleBounded(
  handle: fs.FileHandle,
  maxBytes: number,
  expectedSize: number,
  label: string,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  const limit = maxBytes + 1;
  const initialChunk = Math.min(READ_CHUNK_BYTES, Math.max(expectedSize + 1, 4096));
  while (total < limit) {
    const toRead = Math.min(chunks.length === 0 ? initialChunk : READ_CHUNK_BYTES, limit - total);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw new SavedWorkflowConflictError(
        `Saved Workflow ${label} exceeds maximum size of ${maxBytes} bytes`,
      );
    }
    chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function readFdBoundedSync(
  fd: number,
  maxBytes: number,
  expectedSize: number,
  label: string,
): string {
  const chunks: Buffer[] = [];
  let total = 0;
  const limit = maxBytes + 1;
  const initialChunk = Math.min(READ_CHUNK_BYTES, Math.max(expectedSize + 1, 4096));
  while (total < limit) {
    const toRead = Math.min(chunks.length === 0 ? initialChunk : READ_CHUNK_BYTES, limit - total);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw new SavedWorkflowConflictError(
        `Saved Workflow ${label} exceeds maximum size of ${maxBytes} bytes`,
      );
    }
    chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function readBoundedRegularFile(
  path: string,
  maxBytes: number,
  label: string,
  notFoundError: () => Error,
): Promise<string> {
  let before;
  try {
    before = await fs.lstat(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw notFoundError();
    if (code === 'ENOTDIR') {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} has unsafe file topology`);
    }
    throw err;
  }
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new SavedWorkflowConflictError(`Saved Workflow ${label} has unsafe file topology`);
  }
  if (before.size > maxBytes) {
    throw new SavedWorkflowConflictError(
      `Saved Workflow ${label} exceeds maximum size of ${maxBytes} bytes`,
    );
  }

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(path, safeReadOpenFlags());
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw notFoundError();
    if (isUnsafeOpenTopologyCode(code)) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} has unsafe file topology`);
    }
    throw err;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} changed or is not a regular file`);
    }
    if (opened.size > maxBytes) {
      throw new SavedWorkflowConflictError(
        `Saved Workflow ${label} exceeds maximum size of ${maxBytes} bytes`,
      );
    }
    return await readHandleBounded(handle, maxBytes, opened.size, label);
  } finally {
    await handle.close();
  }
}

function readBoundedRegularFileSync(
  path: string,
  maxBytes: number,
  label: string,
  notFoundError: () => Error,
): string {
  let before;
  try {
    before = lstatSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw notFoundError();
    if (code === 'ENOTDIR') {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} has unsafe file topology`);
    }
    throw err;
  }
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new SavedWorkflowConflictError(`Saved Workflow ${label} has unsafe file topology`);
  }
  if (before.size > maxBytes) {
    throw new SavedWorkflowConflictError(
      `Saved Workflow ${label} exceeds maximum size of ${maxBytes} bytes`,
    );
  }

  let fd: number;
  try {
    fd = openSync(path, safeReadOpenFlags());
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw notFoundError();
    if (isUnsafeOpenTopologyCode(code)) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} has unsafe file topology`);
    }
    throw err;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} changed or is not a regular file`);
    }
    if (opened.size > maxBytes) {
      throw new SavedWorkflowConflictError(
        `Saved Workflow ${label} exceeds maximum size of ${maxBytes} bytes`,
      );
    }
    return readFdBoundedSync(fd, maxBytes, opened.size, label);
  } finally {
    closeSync(fd);
  }
}

function parseSafeJson(raw: string, label: string): unknown {
  const parsed: unknown = JSON.parse(raw);
  assertNoDangerousKeys(parsed, label);
  return parsed;
}

function isSavedWorkflowParamDefaultPath(path: readonly string[]): boolean {
  if (path.length === 3) return path[0] === 'inputs' && path[2] === 'default';
  return path.length === 4 && path[0] === 'payload' && path[1] === 'inputs' && path[3] === 'default';
}

function assertNoDangerousKeys(
  value: unknown,
  label: string,
  seen: Set<object> = new Set(),
  path: readonly string[] = [],
): void {
  if (typeof value !== 'object' || value === null) return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const key of Object.getOwnPropertyNames(value)) {
      if (DANGEROUS_OBJECT_KEYS.has(key)) {
        throw new SavedWorkflowConflictError(
          `Saved Workflow ${label} contains forbidden key ${JSON.stringify(key)}`,
        );
      }
    }
    for (const [index, item] of value.entries()) {
      assertNoDangerousKeys(item, label, seen, [...path, String(index)]);
    }
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (DANGEROUS_OBJECT_KEYS.has(key)) {
      throw new SavedWorkflowConflictError(
        `Saved Workflow ${label} contains forbidden key ${JSON.stringify(key)}`,
      );
    }
    const childPath = [...path, key];
    // Parameter defaults are arbitrary JSON *data*, not structural authority.
    // Preserve historical values verbatim; parameter names and all surrounding
    // structure remain guarded, and inputPath merge segments have their own
    // existing __proto__/prototype/constructor denylist in library-params.ts.
    if (isSavedWorkflowParamDefaultPath(childPath)) continue;
    assertNoDangerousKeys((value as Record<string, unknown>)[key], label, seen, childPath);
  }
}

function assertEncodedSize(encoded: string, maxBytes: number, label: string): void {
  const bytes = Buffer.byteLength(encoded, 'utf8');
  if (bytes > maxBytes) {
    throw new SavedWorkflowConflictError(
      `Saved Workflow ${label} exceeds maximum size of ${maxBytes} bytes`,
    );
  }
}

interface EncodedSavedWorkflowMetadata {
  metadata: SavedWorkflowMetadata;
  bytes: string;
}

function encodeSavedWorkflowMetadata(metadata: SavedWorkflowMetadata): EncodedSavedWorkflowMetadata {
  const normalized = validateSavedWorkflowMetadata(metadata);
  const bytes = `${canonicalJsonStringify(normalized)}\n`;
  assertEncodedSize(bytes, MAX_SAVED_WORKFLOW_METADATA_BYTES, `${normalized.workflowId}/${METADATA_FILE}`);
  return { metadata: normalized, bytes };
}

function encodeSavedWorkflowRevision(revision: StoredSavedWorkflowRevision): string {
  const bytes = `${canonicalJsonStringify(revision)}\n`;
  assertEncodedSize(
    bytes,
    MAX_SAVED_WORKFLOW_REVISION_BYTES,
    `${(revision.payload as SavedWorkflowRevisionPayloadV1).workflowId}/${REVISIONS_DIR}/${revision.revisionId}.json`,
  );
  return bytes;
}

function assertAllowedStoredRevisionTopLevelKeys(raw: unknown, label: string): void {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_STORED_REVISION_KEYS.has(key)) {
      throw new SavedWorkflowConflictError(
        `Saved Workflow ${label} has unsupported top-level field ${JSON.stringify(key)}`,
      );
    }
  }
}

function assertValidDate(value: Date, label: string): number {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new SavedWorkflowConflictError(`${label} must be a valid Date`);
  }
  return value.getTime();
}

function resolveCreateTimestamp(now: Date | undefined): string {
  if (now === undefined) return new Date().toISOString();
  return new Date(assertValidDate(now, 'now')).toISOString();
}

function resolveMutationTimestamp(
  now: Date | undefined,
  metadata: Pick<SavedWorkflowMetadata, 'workflowId' | 'createdAt' | 'updatedAt'>,
): string {
  const createdMs = Date.parse(metadata.createdAt);
  const updatedMs = Date.parse(metadata.updatedAt);
  const floorMs = Math.max(
    Number.isFinite(createdMs) ? createdMs : -Infinity,
    Number.isFinite(updatedMs) ? updatedMs : -Infinity,
  );
  if (now !== undefined) {
    const explicitMs = assertValidDate(now, 'now');
    if (Number.isFinite(floorMs) && explicitMs < floorMs) {
      throw new SavedWorkflowConflictError(
        `Saved workflow '${metadata.workflowId}' timestamp cannot move backwards`,
      );
    }
    return new Date(explicitMs).toISOString();
  }
  const currentMs = Date.now();
  const effectiveMs = Number.isFinite(floorMs) ? Math.max(currentMs, floorMs) : currentMs;
  return new Date(effectiveMs).toISOString();
}

export function savedWorkflowDir(dataDir: string, workflowId: string): string {
  assertWorkflowId(workflowId);
  return join(workflowLibraryRoot(dataDir), workflowId);
}

export function savedWorkflowMetadataPath(dataDir: string, workflowId: string): string {
  return join(savedWorkflowDir(dataDir, workflowId), METADATA_FILE);
}

/**
 * Existing workflows take both the stable library lock and the pre-v3.1
 * metadata lock. This preserves mutual exclusion during a coordinated rolling
 * upgrade while keeping the stable lock available before a workflow directory
 * exists. Lock order is always stable -> legacy metadata; no new caller takes
 * the reverse order. Both lock paths stay beneath pinned directory anchors so
 * a path swap cannot redirect lock creation outside the managed tree.
 */
async function withExistingSavedWorkflowMutationLock<T>(
  dataDir: string,
  workflowId: string,
  fn: (workflow: ManagedDirectoryAnchor) => Promise<T>,
): Promise<T> {
  assertWorkflowId(workflowId);
  const rootCheck = await assertSafeManagedPath(dataDir, [LIBRARY_DIR], { allowMissing: true });
  if (!rootCheck.exists) throw new SavedWorkflowNotFoundError(workflowId);
  const root = openManagedDirectoryAnchor(workflowLibraryRoot(dataDir), LIBRARY_DIR);
  try {
    assertManagedDirectoryStillNamed(root);
    return await withFileLock(join(root.path, `.mutation-${workflowId}`), async () => {
      const dirCheck = await assertSafeManagedPath(dataDir, [LIBRARY_DIR, workflowId], { allowMissing: true });
      if (!dirCheck.exists) throw new SavedWorkflowNotFoundError(workflowId);
      const workflow = openManagedDirectoryAnchor(savedWorkflowDir(dataDir, workflowId), workflowId);
      try {
        assertManagedDirectoryStillNamed(workflow);
        return await withFileLock(join(workflow.path, METADATA_FILE), () => fn(workflow));
      } finally {
        closeManagedDirectoryAnchor(workflow);
      }
    });
  } finally {
    closeManagedDirectoryAnchor(root);
  }
}

export function savedWorkflowRevisionPath(dataDir: string, workflowId: string, revisionId: string): string {
  assertRevisionId(revisionId);
  return join(savedWorkflowDir(dataDir, workflowId), REVISIONS_DIR, `${revisionId}.json`);
}

function assertWorkflowId(workflowId: string): void {
  if (!SAVED_WORKFLOW_ID_RE.test(workflowId)) {
    throw new Error(`Invalid saved workflow id: ${JSON.stringify(workflowId)}`);
  }
}

function assertRevisionId(revisionId: string): void {
  if (!SAVED_WORKFLOW_REVISION_ID_RE.test(revisionId)) {
    throw new Error(`Invalid saved workflow revision id: ${JSON.stringify(revisionId)}`);
  }
}

function readOwnNonEmptyString(obj: unknown, key: string): string | undefined {
  if (typeof obj !== 'object' || obj === null) return undefined;
  if (!Object.hasOwn(obj, key)) return undefined;
  const value = (obj as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function sameOwner(a: SavedWorkflowOwner | undefined, b: SavedWorkflowOwner | undefined): boolean {
  const aOpenId = readOwnNonEmptyString(a, 'openId');
  const aAppId = readOwnNonEmptyString(a, 'larkAppId');
  const bOpenId = readOwnNonEmptyString(b, 'openId');
  const bAppId = readOwnNonEmptyString(b, 'larkAppId');
  return aOpenId !== undefined && aAppId !== undefined && aOpenId === bOpenId && aAppId === bAppId;
}

function assertOwner(metadata: SavedWorkflowMetadata, actor: SavedWorkflowOwner): void {
  if (!sameOwner(metadata.owner, actor)) throw new SavedWorkflowPermissionError(metadata.workflowId);
}

function buildRevisionPayload(
  workflowId: string,
  humanVersion: number,
  createdAt: string,
  createdBy: SavedWorkflowOwner,
  draft: SavedWorkflowRevisionDraft,
): SavedWorkflowRevisionPayloadV1 {
  return {
    ...draft,
    workflowId,
    humanVersion,
    createdAt,
    createdBy,
  };
}

function assertCurrentDagAuthoringVersion(draft: SavedWorkflowRevisionDraft): void {
  if (draft.dagTemplate.schemaVersion !== 2) {
    throw new Error(
      'new Saved Workflow revision requires dagTemplate.schemaVersion=2 and stable outputs/output keys',
    );
  }
}

function loadedFromStored(stored: StoredSavedWorkflowRevision): LoadedSavedWorkflowRevision {
  return loadSavedWorkflowRevision(stored, {
    workflowId: (stored.payload as SavedWorkflowRevisionPayloadV1).workflowId,
    revisionId: stored.revisionId,
  });
}

function exactLibraryBytes(input: CreateOrRecoverExactSavedWorkflowInput): {
  metadata: SavedWorkflowMetadata;
  revision: StoredSavedWorkflowRevision;
  metadataBytes: string;
  revisionBytes: string;
  loadedRevision: LoadedSavedWorkflowRevision;
} {
  assertNoDangerousKeys(input.expectedMetadata, 'expectedMetadata');
  assertNoDangerousKeys(input.expectedRevision, 'expectedRevision');
  const metadata = validateSavedWorkflowMetadata(input.expectedMetadata);
  if (canonicalJsonStringify(metadata) !== canonicalJsonStringify(input.expectedMetadata)) {
    throw new SavedWorkflowConflictError('Expected Saved Workflow metadata is not canonical');
  }
  const revisionKeys = Object.keys(input.expectedRevision).sort();
  if (canonicalJsonStringify(revisionKeys) !== canonicalJsonStringify([
    'contentHash', 'payload', 'revisionId', 'schemaVersion',
  ])) {
    throw new SavedWorkflowConflictError('Expected Saved Workflow revision has unsupported fields');
  }
  const loadedRevision = loadSavedWorkflowRevision(input.expectedRevision, {
    workflowId: metadata.workflowId,
    revisionId: input.expectedRevision.revisionId,
  });
  if (!Number.isSafeInteger(loadedRevision.payload.humanVersion) || loadedRevision.payload.humanVersion < 1) {
    throw new SavedWorkflowConflictError('Expected Saved Workflow humanVersion exceeds safe integer range');
  }
  const rebuiltRevision = isWrittenSavedWorkflowRevisionSchema(input.expectedRevision.schemaVersion)
    ? buildSavedWorkflowRevision(loadedRevision.payload)
    : input.expectedRevision;
  if (canonicalJsonStringify(rebuiltRevision) !== canonicalJsonStringify(input.expectedRevision)) {
    throw new SavedWorkflowConflictError('Expected Saved Workflow revision is not canonical');
  }
  if (
    metadata.latestRevision !== loadedRevision.revisionId ||
    (metadata.publishedRevision !== undefined && metadata.publishedRevision !== loadedRevision.revisionId)
  ) {
    throw new SavedWorkflowConflictError('Expected Saved Workflow metadata/revision pointers do not match');
  }
  const metadataBytes = `${canonicalJsonStringify(metadata)}\n`;
  const revisionBytes = `${canonicalJsonStringify(input.expectedRevision)}\n`;
  assertEncodedSize(metadataBytes, MAX_SAVED_WORKFLOW_METADATA_BYTES, `${metadata.workflowId}/${METADATA_FILE}`);
  assertEncodedSize(
    revisionBytes,
    MAX_SAVED_WORKFLOW_REVISION_BYTES,
    `${metadata.workflowId}/${REVISIONS_DIR}/${loadedRevision.revisionId}.json`,
  );
  return {
    metadata,
    revision: input.expectedRevision,
    metadataBytes,
    revisionBytes,
    loadedRevision,
  };
}

function exactMode(stat: { mode: number }, expected: number): boolean {
  return process.platform === 'win32' || (stat.mode & 0o777) === expected;
}

async function assertExactPrivateDirectory(path: string, label: string): Promise<void> {
  let stat;
  try {
    stat = await fs.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SavedWorkflowNotFoundError(label);
    }
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || !exactMode(stat, 0o700)) {
    throw new SavedWorkflowConflictError(`Saved Workflow ${label} has unsafe directory topology or permissions`);
  }
}

async function readPrivateFileBytes(
  path: string,
  label: string,
  maxBytes: number,
): Promise<string> {
  let before;
  try {
    before = await fs.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} is missing`);
    }
    throw error;
  }
  if (
    !before.isFile() || before.isSymbolicLink() || !exactMode(before, 0o600) ||
    (process.platform !== 'win32' && before.nlink !== 1)
  ) {
    throw new SavedWorkflowConflictError(`Saved Workflow ${label} has unsafe file topology or permissions`);
  }
  if (before.size > maxBytes) {
    throw new SavedWorkflowConflictError(
      `Saved Workflow ${label} exceeds maximum size of ${maxBytes} bytes`,
    );
  }
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(path, safeReadOpenFlags());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} is missing`);
    }
    if (isUnsafeOpenTopologyCode(code)) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} has unsafe file topology or permissions`);
    }
    throw error;
  }
  try {
    const opened = await handle.stat();
    if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile()) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} changed while being verified`);
    }
    if (opened.size > maxBytes) {
      throw new SavedWorkflowConflictError(
        `Saved Workflow ${label} exceeds maximum size of ${maxBytes} bytes`,
      );
    }
    const bytes = await readHandleBounded(handle, maxBytes, opened.size, label);
    const after = await handle.stat();
    const finalPath = await fs.lstat(path);
    if (
      after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
      finalPath.dev !== opened.dev || finalPath.ino !== opened.ino ||
      !finalPath.isFile() || finalPath.isSymbolicLink() ||
      !exactMode(finalPath, 0o600) ||
      (process.platform !== 'win32' && finalPath.nlink !== 1)
    ) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} changed while being verified`);
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function readExactPrivateFile(
  path: string,
  expected: string,
  label: string,
  maxBytes: number,
): Promise<void> {
  if (await readPrivateFileBytes(path, label, maxBytes) !== expected) {
    throw new SavedWorkflowConflictError(`Saved Workflow ${label} bytes do not match the expected object`);
  }
}

async function assertExactSavedWorkflowDirectory(
  dataDir: string,
  expected: ReturnType<typeof exactLibraryBytes>,
): Promise<void> {
  const workflowId = expected.metadata.workflowId;
  await assertSafeManagedPath(dataDir, [LIBRARY_DIR]);
  const dir = savedWorkflowDir(dataDir, workflowId);
  const revisionsDir = join(dir, REVISIONS_DIR);
  await assertExactPrivateDirectory(dir, workflowId);
  const rootEntries = (await fs.readdir(dir)).sort();
  if (canonicalJsonStringify(rootEntries) !== canonicalJsonStringify([METADATA_FILE, REVISIONS_DIR])) {
    throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' has unexpected entries`);
  }
  await assertExactPrivateDirectory(revisionsDir, `${workflowId}/${REVISIONS_DIR}`);
  const revisionName = `${expected.revision.revisionId}.json`;
  const revisionEntries = await fs.readdir(revisionsDir);
  if (revisionEntries.length !== 1 || revisionEntries[0] !== revisionName) {
    throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' has unexpected revisions`);
  }
  await readExactPrivateFile(
    savedWorkflowMetadataPath(dataDir, workflowId),
    expected.metadataBytes,
    `${workflowId}/${METADATA_FILE}`,
    MAX_SAVED_WORKFLOW_METADATA_BYTES,
  );
  await readExactPrivateFile(
    savedWorkflowRevisionPath(dataDir, workflowId, expected.revision.revisionId),
    expected.revisionBytes,
    `${workflowId}/${REVISIONS_DIR}/${revisionName}`,
    MAX_SAVED_WORKFLOW_REVISION_BYTES,
  );
}

async function writePrivateStagedFile(path: string, bytes: string): Promise<void> {
  await fs.writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  await fs.chmod(path, 0o600);
  fsyncRegularFileSync(path);
}

/**
 * Publish one deterministic Saved Workflow as an all-or-nothing directory.
 * The final target is never cleaned up or repaired in place. Recovery accepts
 * it only after exact topology, permission, and canonical-byte verification.
 */
export async function createOrRecoverExactSavedWorkflow(
  dataDir: string,
  input: CreateOrRecoverExactSavedWorkflowInput,
): Promise<ExactSavedWorkflowWriteResult> {
  const expected = exactLibraryBytes(input);
  const workflowId = expected.metadata.workflowId;
  const rootPath = workflowLibraryRoot(dataDir);
  await fs.mkdir(rootPath, { recursive: true, mode: 0o700 });
  await assertSafeManagedPath(dataDir, [LIBRARY_DIR]);
  const root = openManagedDirectoryAnchor(rootPath, LIBRARY_DIR);
  try {
    fsyncDirectorySyncPortable(dataDir);
    return await withFileLock(join(root.path, `.mutation-${workflowId}`), async () => {
      await assertSafeManagedPath(dataDir, [LIBRARY_DIR]);
      assertManagedDirectoryStillNamed(root);
      try {
        await assertExactSavedWorkflowDirectory(dataDir, expected);
        // A prior process may have renamed the final directory and crashed
        // before fsyncing the library root. Recovery must close that durability
        // window before it reports the exact object as committed.
        fsyncRegularFileSync(savedWorkflowMetadataPath(dataDir, workflowId));
        fsyncRegularFileSync(savedWorkflowRevisionPath(
          dataDir, workflowId, expected.revision.revisionId,
        ));
        fsyncDirectorySyncPortable(join(savedWorkflowDir(dataDir, workflowId), REVISIONS_DIR));
        fsyncDirectorySyncPortable(savedWorkflowDir(dataDir, workflowId));
        fsyncDirectorySyncPortable(root.path);
        return { metadata: expected.metadata, revision: expected.loadedRevision, created: false };
      } catch (error) {
        if (!(error instanceof SavedWorkflowNotFoundError)) throw error;
        if (input.createIfMissing === false) throw error;
      }

      const stageName = `.staging-exact-${workflowId}-${randomUUID()}`;
      const stage = join(root.path, stageName);
      let stageOwned = false;
      let stageStats: Stats | undefined;
      let stageAnchor: ManagedDirectoryAnchor | undefined;
      let stagedRevisions: ManagedDirectoryAnchor | undefined;
      try {
        await fs.mkdir(stage, { mode: 0o700 });
        stageOwned = true;
        stageStats = lstatSync(stage);
        stageAnchor = openManagedDirectoryAnchor(stage, stageName);
        chmodManagedDirectory(stageAnchor);
        stagedRevisions = await mkdirManagedDirectory(
          stageAnchor,
          REVISIONS_DIR,
          `${stageName}/${REVISIONS_DIR}`,
        );
        await writePrivateStagedFile(join(stageAnchor.path, METADATA_FILE), expected.metadataBytes);
        await writePrivateStagedFile(
          join(stagedRevisions.path, `${expected.revision.revisionId}.json`),
          expected.revisionBytes,
        );
        fsyncDirectorySyncPortable(stagedRevisions.path);
        fsyncDirectorySyncPortable(stageAnchor.path);
        if (process.platform === 'win32') {
          closeManagedDirectoryAnchor(stagedRevisions);
          closeManagedDirectoryAnchor(stageAnchor);
        }

        // The workflow-specific lock serializes cooperating publishers. Refuse
        // any pre-existing final path; in particular, never rm or adopt a
        // foreign partial directory.
        assertManagedDirectoryStillNamed(root);
        const finalPath = join(root.path, workflowId);
        try {
          await fs.lstat(finalPath);
          throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' already exists incompletely`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        try {
          await fs.rename(stage, finalPath);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR') {
            throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' already exists incompletely`);
          }
          throw error;
        }
        stageOwned = false;
        fsyncDirectorySyncPortable(root.path);
        await assertExactSavedWorkflowDirectory(dataDir, expected);
        return { metadata: expected.metadata, revision: expected.loadedRevision, created: true };
      } finally {
        if (stageOwned) {
          closeManagedDirectoryAnchor(stagedRevisions);
          closeManagedDirectoryAnchor(stageAnchor);
          try {
            if (stageStats) {
              const current = await fs.lstat(stage);
              if (!current.isSymbolicLink() && current.isDirectory() && sameInode(stageStats, current)) {
                await fs.rm(stage, { recursive: true, force: true });
              }
            }
          } catch { /* best effort: owned staging only */ }
        }
        closeManagedDirectoryAnchor(stagedRevisions);
        closeManagedDirectoryAnchor(stageAnchor);
      }
    });
  } finally {
    closeManagedDirectoryAnchor(root);
  }
}

/**
 * Recover an exact publisher after its original single-revision directory was
 * legitimately advanced by ordinary owner mutations. The immutable origin
 * revision must still have the exact canonical bytes and private topology that
 * were approved; current metadata and later revisions are read under the same
 * workflow mutation lock and must themselves remain canonical private files.
 */
export async function verifyExactSavedWorkflowOrigin(
  dataDir: string,
  input: CreateOrRecoverExactSavedWorkflowInput,
): Promise<SavedWorkflowWriteResult> {
  const expected = exactLibraryBytes(input);
  const workflowId = expected.metadata.workflowId;
  return withExistingSavedWorkflowMutationLock(dataDir, workflowId, async () => {
    const dir = savedWorkflowDir(dataDir, workflowId);
    const revisionsDir = join(dir, REVISIONS_DIR);
    await assertExactPrivateDirectory(dir, workflowId);
    const rootEntries = (await fs.readdir(dir)).sort();
    // This verifier deliberately holds the legacy metadata lock as the inner
    // half of the rolling-upgrade dual lock. Stale-break protocols may leave
    // rigorously named, inert hard-link/owner artifacts after the public lock
    // is gone. They never participate in metadata/revision reads, but rejecting
    // them here would permanently wedge deterministic commit recovery.
    const requiredRootEntries = [
      METADATA_FILE,
      `${METADATA_FILE}.lock`,
      REVISIONS_DIR,
    ];
    const allowedLockArtifact = (name: string): boolean =>
      name === `${METADATA_FILE}.lock.stale-claim` ||
      /^\.botmux-stale-claim-[0-9a-f]{24}(?:\.owner-[0-9]{12})?$/.test(name);
    const unexpected = rootEntries.filter((name) =>
      !requiredRootEntries.includes(name) && !allowedLockArtifact(name));
    if (unexpected.length > 0 || requiredRootEntries.some((name) => !rootEntries.includes(name))) {
      throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' has unexpected entries`);
    }
    for (const name of rootEntries.filter(allowedLockArtifact)) {
      const artifact = await fs.lstat(join(dir, name));
      if (!artifact.isFile() || artifact.isSymbolicLink()) {
        throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' has unsafe lock artifacts`);
      }
    }
    await assertExactPrivateDirectory(revisionsDir, `${workflowId}/${REVISIONS_DIR}`);

    const metadataBytes = await readPrivateFileBytes(
      savedWorkflowMetadataPath(dataDir, workflowId),
      `${workflowId}/${METADATA_FILE}`,
      MAX_SAVED_WORKFLOW_METADATA_BYTES,
    );
    let metadata: SavedWorkflowMetadata;
    try {
      metadata = validateSavedWorkflowMetadata(parseSafeJson(metadataBytes, `${workflowId}/${METADATA_FILE}`));
    } catch {
      throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' metadata is invalid`);
    }
    if (metadataBytes !== `${canonicalJsonStringify(metadata)}\n`) {
      throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' metadata is not canonical`);
    }

    const revisionNames = (await fs.readdir(revisionsDir)).sort();
    const expectedName = `${expected.revision.revisionId}.json`;
    if (!revisionNames.includes(expectedName)) {
      throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' origin revision is missing`);
    }
    const loadedRevisions: LoadedSavedWorkflowRevision[] = [];
    for (const name of revisionNames) {
      const revisionId = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (!SAVED_WORKFLOW_REVISION_ID_RE.test(revisionId)) {
        throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' has an invalid revision entry`);
      }
      const path = savedWorkflowRevisionPath(dataDir, workflowId, revisionId);
      const revLabel = `${workflowId}/${REVISIONS_DIR}/${name}`;
      if (name === expectedName) {
        await readExactPrivateFile(
          path,
          expected.revisionBytes,
          revLabel,
          MAX_SAVED_WORKFLOW_REVISION_BYTES,
        );
        loadedRevisions.push(expected.loadedRevision);
        continue;
      }
      const bytes = await readPrivateFileBytes(path, revLabel, MAX_SAVED_WORKFLOW_REVISION_BYTES);
      try {
        const parsed = parseSafeJson(bytes, revLabel);
        assertAllowedStoredRevisionTopLevelKeys(parsed, revLabel);
        const loaded = loadSavedWorkflowRevision(parsed, { workflowId, revisionId });
        const canonical = isWrittenSavedWorkflowRevisionSchema((parsed as StoredSavedWorkflowRevision).schemaVersion)
          ? buildSavedWorkflowRevision(loaded.payload)
          : parsed;
        if (bytes !== `${canonicalJsonStringify(canonical)}\n`) {
          throw new Error('non-canonical');
        }
        loadedRevisions.push(loaded);
      } catch {
        throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' has an invalid revision`);
      }
    }
    const minVersion = expected.loadedRevision.payload.humanVersion;
    if (!Number.isSafeInteger(minVersion) || minVersion < 1) {
      throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' revision lineage is invalid`);
    }
    const expectedOwner = canonicalJsonStringify(expected.metadata.owner);
    const versions = new Map<number, StoredSavedWorkflowRevision>();
    let actualMin = Infinity;
    let actualMax = -Infinity;
    for (const revision of loadedRevisions) {
      const version = revision.payload.humanVersion;
      if (
        !Number.isSafeInteger(version) ||
        version < 1 ||
        canonicalJsonStringify(revision.payload.createdBy) !== expectedOwner ||
        versions.has(version)
      ) {
        throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' revision lineage is invalid`);
      }
      versions.set(version, revision);
      if (version < actualMin) actualMin = version;
      if (version > actualMax) actualMax = version;
    }
    if (
      versions.size === 0 ||
      actualMin !== minVersion ||
      actualMax - minVersion + 1 !== versions.size
    ) {
      throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' revision lineage is incomplete`);
    }
    const latest = versions.get(actualMax)!;
    const stableMetadata =
      metadata.workflowId === expected.metadata.workflowId &&
      metadata.displayName === expected.metadata.displayName &&
      canonicalJsonStringify(metadata.aliases) === canonicalJsonStringify(expected.metadata.aliases) &&
      canonicalJsonStringify(metadata.owner) === expectedOwner &&
      canonicalJsonStringify(metadata.scope) === canonicalJsonStringify(expected.metadata.scope) &&
      metadata.createdAt === expected.metadata.createdAt;
    if (
      !stableMetadata ||
      (metadata.status !== 'active' && metadata.status !== 'archived') ||
      metadata.latestRevision !== latest.revisionId ||
      !metadata.publishedRevision ||
      !revisionNames.includes(`${metadata.publishedRevision}.json`)
    ) {
      throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' metadata lineage is invalid`);
    }
    fsyncRegularFileSync(savedWorkflowMetadataPath(dataDir, workflowId));
    for (const name of revisionNames) {
      fsyncRegularFileSync(join(revisionsDir, name));
    }
    fsyncDirectorySyncPortable(revisionsDir);
    fsyncDirectorySyncPortable(dir);
    fsyncDirectorySyncPortable(workflowLibraryRoot(dataDir));
    return { metadata, revision: expected.loadedRevision };
  });
}

export async function createSavedWorkflow(
  dataDir: string,
  input: CreateSavedWorkflowInput,
): Promise<SavedWorkflowWriteResult> {
  const workflowId = input.workflowId ?? mintSavedWorkflowId();
  assertWorkflowId(workflowId);
  assertNoDangerousKeys(input.owner, 'owner');
  assertNoDangerousKeys(input.scope, 'scope');
  assertNoDangerousKeys(input.revision, 'revision');
  const ownerOpenId = readOwnNonEmptyString(input.owner, 'openId');
  const ownerAppId = readOwnNonEmptyString(input.owner, 'larkAppId');
  const owner: SavedWorkflowOwner = {
    openId: ownerOpenId ?? '',
    larkAppId: ownerAppId ?? '',
  };
  const now = resolveCreateTimestamp(input.now);
  assertCurrentDagAuthoringVersion(input.revision);
  const stored = buildSavedWorkflowRevision(
    buildRevisionPayload(workflowId, 1, now, owner, input.revision),
  );
  const revisionBytes = encodeSavedWorkflowRevision(stored);
  const publish = input.publish !== false;
  const metadata = validateSavedWorkflowMetadata({
    schemaVersion: SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
    workflowId,
    displayName: input.displayName,
    aliases: input.aliases ?? [],
    owner,
    scope: input.scope,
    status: publish ? 'active' : 'draft',
    latestRevision: stored.revisionId,
    ...(publish ? { publishedRevision: stored.revisionId } : {}),
    createdAt: now,
    updatedAt: now,
  });
  const encodedMetadata = encodeSavedWorkflowMetadata(metadata);

  const rootPath = workflowLibraryRoot(dataDir);
  await fs.mkdir(rootPath, { recursive: true, mode: 0o700 });
  await assertSafeManagedPath(dataDir, [LIBRARY_DIR]);
  const root = openManagedDirectoryAnchor(rootPath, LIBRARY_DIR);
  try {
    fsyncDirectorySyncPortable(dataDir);
    return await withFileLock(join(root.path, `.mutation-${workflowId}`), async () => {
      await assertSafeManagedPath(dataDir, [LIBRARY_DIR]);
      assertManagedDirectoryStillNamed(root);
      const dir = join(root.path, workflowId);
      let dirOwned = false;
      let dirStats: Stats | undefined;
      let workflow: ManagedDirectoryAnchor | undefined;
      let revisions: ManagedDirectoryAnchor | undefined;
      try {
        await fs.mkdir(dir, { mode: 0o700 });
        dirOwned = true;
        dirStats = lstatSync(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' already exists`);
        }
        throw err;
      }

      try {
        workflow = openManagedDirectoryAnchor(dir, workflowId);
        chmodManagedDirectory(workflow);
        fsyncDirectorySyncPortable(root.path);
        revisions = await mkdirManagedDirectory(workflow, REVISIONS_DIR, `${workflowId}/${REVISIONS_DIR}`);
        fsyncDirectorySyncPortable(workflow.path);
        const installedRevision = await writeImmutableRevisionAt(revisions, workflowId, stored, revisionBytes);
        await writeMetadataAt(workflow, encodedMetadata, installedRevision);
        return { metadata, revision: loadedFromStored(stored) };
      } catch (err) {
        closeManagedDirectoryAnchor(revisions);
        closeManagedDirectoryAnchor(workflow);
        // Remove only the still-identical directory allocated by this call.
        if (dirOwned && dirStats) {
          try {
            const current = await fs.lstat(dir);
            if (!current.isSymbolicLink() && current.isDirectory() && sameInode(dirStats, current)) {
              await fs.rm(dir, { recursive: true, force: true });
            }
          } catch { /* best effort */ }
        }
        throw err;
      } finally {
        closeManagedDirectoryAnchor(revisions);
        closeManagedDirectoryAnchor(workflow);
      }
    });
  } finally {
    closeManagedDirectoryAnchor(root);
  }
}

export async function readSavedWorkflowMetadata(
  dataDir: string,
  workflowId: string,
): Promise<SavedWorkflowMetadata> {
  const path = savedWorkflowMetadataPath(dataDir, workflowId);
  const check = await assertSafeManagedPath(dataDir, [LIBRARY_DIR, workflowId], { allowMissing: true });
  if (!check.exists) throw new SavedWorkflowNotFoundError(workflowId);
  const label = `${workflowId}/${METADATA_FILE}`;
  const raw = await readBoundedRegularFile(
    path,
    MAX_SAVED_WORKFLOW_METADATA_BYTES,
    label,
    () => new SavedWorkflowNotFoundError(workflowId),
  );
  return validateSavedWorkflowMetadata(parseSafeJson(raw, label));
}

/** Synchronous metadata read, for a re-check inside a synchronous lock. */
export function readSavedWorkflowMetadataSync(dataDir: string, workflowId: string): SavedWorkflowMetadata {
  const path = savedWorkflowMetadataPath(dataDir, workflowId);
  const check = assertSafeManagedPathSync(dataDir, [LIBRARY_DIR, workflowId], { allowMissing: true });
  if (!check.exists) throw new SavedWorkflowNotFoundError(workflowId);
  const label = `${workflowId}/${METADATA_FILE}`;
  const raw = readBoundedRegularFileSync(
    path,
    MAX_SAVED_WORKFLOW_METADATA_BYTES,
    label,
    () => new SavedWorkflowNotFoundError(workflowId),
  );
  return validateSavedWorkflowMetadata(parseSafeJson(raw, label));
}

export async function readSavedWorkflowRevision(
  dataDir: string,
  workflowId: string,
  revisionId: string,
): Promise<LoadedSavedWorkflowRevision> {
  const path = savedWorkflowRevisionPath(dataDir, workflowId, revisionId);
  const check = await assertSafeManagedPath(
    dataDir,
    [LIBRARY_DIR, workflowId, REVISIONS_DIR],
    { allowMissing: true },
  );
  if (!check.exists) throw new SavedWorkflowNotFoundError(`${workflowId}@${revisionId}`);
  const label = `${workflowId}/${REVISIONS_DIR}/${revisionId}.json`;
  const raw = await readBoundedRegularFile(
    path,
    MAX_SAVED_WORKFLOW_REVISION_BYTES,
    label,
    () => new SavedWorkflowNotFoundError(`${workflowId}@${revisionId}`),
  );
  const parsed = parseSafeJson(raw, label);
  assertAllowedStoredRevisionTopLevelKeys(parsed, label);
  return loadSavedWorkflowRevision(parsed, { workflowId, revisionId });
}

export async function loadCurrentSavedWorkflow(
  dataDir: string,
  workflowId: string,
  opts: { revision?: 'latest' | 'published'; requireActive?: boolean } = {},
): Promise<{ metadata: SavedWorkflowMetadata; revision: LoadedSavedWorkflowRevision }> {
  const metadata = await readSavedWorkflowMetadata(dataDir, workflowId);
  const usePublished = (opts.revision ?? 'published') === 'published';
  if (opts.requireActive !== false && (metadata.status !== 'active' || !metadata.publishedRevision)) {
    throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' is not active`);
  }
  const revisionId = usePublished ? metadata.publishedRevision : metadata.latestRevision;
  if (!revisionId) throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' has no published revision`);
  return { metadata, revision: await readSavedWorkflowRevision(dataDir, workflowId, revisionId) };
}

export async function appendSavedWorkflowRevision(
  dataDir: string,
  workflowId: string,
  input: AppendSavedWorkflowRevisionInput,
): Promise<SavedWorkflowWriteResult> {
  assertNoDangerousKeys(input.actor, 'actor');
  assertNoDangerousKeys(input.revision, 'revision');
  if (input.now !== undefined) assertValidDate(input.now, 'now');
  return withExistingSavedWorkflowMutationLock(dataDir, workflowId, async (workflow) => {
    const metadata = await readSavedWorkflowMetadata(dataDir, workflowId);
    assertOwner(metadata, input.actor);
    if (metadata.status === 'archived') {
      throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' is archived`);
    }
    if (input.expectedLatestRevision !== undefined && metadata.latestRevision !== input.expectedLatestRevision) {
      throw new SavedWorkflowConflictError(
        `Saved workflow '${workflowId}' changed: expected latest ${input.expectedLatestRevision}, got ${metadata.latestRevision}`,
      );
    }
    const now = resolveMutationTimestamp(input.now, metadata);
    assertCurrentDagAuthoringVersion(input.revision);
    const previous = await readSavedWorkflowRevision(dataDir, workflowId, metadata.latestRevision);
    const prevVersion = previous.payload.humanVersion;
    if (!Number.isSafeInteger(prevVersion) || prevVersion < 1 || prevVersion >= Number.MAX_SAFE_INTEGER) {
      throw new SavedWorkflowConflictError(
        `Saved workflow '${workflowId}' humanVersion exceeds safe integer range`,
      );
    }
    const actor: SavedWorkflowOwner = {
      openId: readOwnNonEmptyString(input.actor, 'openId')!,
      larkAppId: readOwnNonEmptyString(input.actor, 'larkAppId')!,
    };
    const stored = buildSavedWorkflowRevision(
      buildRevisionPayload(
        workflowId,
        prevVersion + 1,
        now,
        actor,
        input.revision,
      ),
    );
    const publish = input.publish === true;
    const next = validateSavedWorkflowMetadata({
      ...metadata,
      latestRevision: stored.revisionId,
      ...(publish ? { publishedRevision: stored.revisionId } : {}),
      status: publish || metadata.publishedRevision ? 'active' : 'draft',
      updatedAt: now,
    });
    // Preflight both objects before either can become an orphan or advance a pointer.
    const revisionBytes = encodeSavedWorkflowRevision(stored);
    const encodedMetadata = encodeSavedWorkflowMetadata(next);
    const revisions = openManagedDirectoryAnchor(
      join(workflow.path, REVISIONS_DIR),
      `${workflowId}/${REVISIONS_DIR}`,
    );
    try {
      const installedRevision = await writeImmutableRevisionAt(revisions, workflowId, stored, revisionBytes);
      await writeMetadataAt(workflow, encodedMetadata, installedRevision);
      return { metadata: next, revision: loadedFromStored(stored) };
    } finally {
      closeManagedDirectoryAnchor(revisions);
    }
  });
}

/** Publish an already-saved latest draft without creating a new revision. */
export async function publishLatestSavedWorkflow(
  dataDir: string,
  workflowId: string,
  input: { actor: SavedWorkflowOwner; expectedLatestRevision?: string; now?: Date },
): Promise<SavedWorkflowMetadata> {
  assertNoDangerousKeys(input.actor, 'actor');
  if (input.now !== undefined) assertValidDate(input.now, 'now');
  return withExistingSavedWorkflowMutationLock(dataDir, workflowId, async (workflow) => {
    const metadata = await readSavedWorkflowMetadata(dataDir, workflowId);
    assertOwner(metadata, input.actor);
    if (metadata.status === 'archived') throw new SavedWorkflowConflictError(`Saved workflow '${workflowId}' is archived`);
    if (input.expectedLatestRevision !== undefined && input.expectedLatestRevision !== metadata.latestRevision) {
      throw new SavedWorkflowConflictError(
        `Saved workflow '${workflowId}' changed: expected latest ${input.expectedLatestRevision}, got ${metadata.latestRevision}`,
      );
    }
    const now = resolveMutationTimestamp(input.now, metadata);
    // Validate the target before exposing it as runnable.
    await readSavedWorkflowRevision(dataDir, workflowId, metadata.latestRevision);
    const next = validateSavedWorkflowMetadata({
      ...metadata,
      status: 'active',
      publishedRevision: metadata.latestRevision,
      updatedAt: now,
    });
    const encodedMetadata = encodeSavedWorkflowMetadata(next);
    await writeMetadataAt(workflow, encodedMetadata);
    return next;
  });
}

function hasUnknownDirentType(dirent: Dirent): boolean {
  return !(
    dirent.isFile() || dirent.isDirectory() || dirent.isSymbolicLink() ||
    dirent.isBlockDevice?.() || dirent.isCharacterDevice?.() ||
    dirent.isFIFO?.() || dirent.isSocket?.()
  );
}

export async function listSavedWorkflows(
  dataDir: string,
  opts: ListSavedWorkflowOptions = {},
): Promise<SavedWorkflowListResult> {
  const root = workflowLibraryRoot(dataDir);
  const rootCheck = await assertSafeManagedPath(dataDir, [LIBRARY_DIR], { allowMissing: true });
  if (!rootCheck.exists) return { entries: [], invalid: [] };
  let dirents;
  try {
    dirents = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], invalid: [] };
    throw err;
  }
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const entries: SavedWorkflowMetadata[] = [];
  const invalid: Array<{ workflowId: string; error: string }> = [];
  for (const dirent of dirents) {
    const workflowId = dirent.name;
    if (!SAVED_WORKFLOW_ID_RE.test(workflowId)) continue;
    try {
      if (dirent.isSymbolicLink() || (!dirent.isDirectory() && !hasUnknownDirentType(dirent))) {
        throw new SavedWorkflowConflictError(
          `Saved Workflow '${workflowId}' has unsafe directory topology`,
        );
      }
      const metadata = await readSavedWorkflowMetadata(dataDir, workflowId);
      if (!isVisible(metadata, opts)) continue;
      entries.push(metadata);
    } catch (err) {
      invalid.push({ workflowId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  entries.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.workflowId.localeCompare(b.workflowId));
  return { entries, invalid };
}

function isVisible(metadata: SavedWorkflowMetadata, opts: ListSavedWorkflowOptions): boolean {
  // Every saved workflow is namespaced by the app that created it. `global`
  // means global to that bot/app, not global to every bot sharing dataDir.
  const actor = Object.hasOwn(opts, 'actor') ? opts.actor : undefined;
  const actorAppId = readOwnNonEmptyString(actor, 'larkAppId');
  const ownerAppId = readOwnNonEmptyString(metadata.owner, 'larkAppId');
  if (!actorAppId || !ownerAppId || ownerAppId !== actorAppId) return false;
  const includeArchived = Object.hasOwn(opts, 'includeArchived') ? opts.includeArchived === true : false;
  if (metadata.status === 'archived' && !includeArchived) return false;
  if (metadata.scope.kind === 'chat') {
    const optChatId = readOwnNonEmptyString(opts, 'chatId');
    const scopeChatId = readOwnNonEmptyString(metadata.scope, 'chatId');
    if (!optChatId || !scopeChatId || scopeChatId !== optChatId) return false;
  }
  if (metadata.status === 'draft') {
    const includeDrafts = Object.hasOwn(opts, 'includeDrafts') ? opts.includeDrafts : undefined;
    if (includeDrafts === false) return false;
    if (!sameOwner(actor, metadata.owner)) return false;
  }
  return true;
}

/** Every revision of one workflow, oldest first (version history, §5.3).
 *  Each file is verified exactly as a single read is. */
export async function listSavedWorkflowRevisions(
  dataDir: string,
  workflowId: string,
): Promise<LoadedSavedWorkflowRevision[]> {
  const dir = join(savedWorkflowDir(dataDir, workflowId), REVISIONS_DIR);
  const check = await assertSafeManagedPath(
    dataDir,
    [LIBRARY_DIR, workflowId, REVISIONS_DIR],
    { allowMissing: true },
  );
  if (!check.exists) throw new SavedWorkflowNotFoundError(workflowId);
  let dirents;
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new SavedWorkflowNotFoundError(workflowId);
    throw err;
  }
  const out: LoadedSavedWorkflowRevision[] = [];
  for (const dirent of dirents) {
    const name = dirent.name;
    if (!name.endsWith('.json')) continue;
    const revisionId = name.slice(0, -'.json'.length);
    if (!SAVED_WORKFLOW_REVISION_ID_RE.test(revisionId)) continue;
    if (dirent.isSymbolicLink() || (!dirent.isFile() && !hasUnknownDirentType(dirent))) {
      throw new SavedWorkflowConflictError(
        `Saved Workflow '${workflowId}' revision '${revisionId}' has unsafe file topology`,
      );
    }
    out.push(await readSavedWorkflowRevision(dataDir, workflowId, revisionId));
  }
  return out.sort((a, b) => a.payload.humanVersion - b.payload.humanVersion || a.revisionId.localeCompare(b.revisionId));
}

/**
 * Every workflow of every bot sharing `dataDir`, without a chat (the
 * Dashboard catalog, §5.3 / I9: a Dashboard admin sees all, chat-scoped ones
 * labelled). Archived ones are owner management state and stay out.
 */
export async function listSavedWorkflowCatalog(dataDir: string): Promise<SavedWorkflowListResult> {
  const root = workflowLibraryRoot(dataDir);
  const rootCheck = await assertSafeManagedPath(dataDir, [LIBRARY_DIR], { allowMissing: true });
  if (!rootCheck.exists) return { entries: [], invalid: [] };
  let dirents;
  try {
    dirents = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], invalid: [] };
    throw err;
  }
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const entries: SavedWorkflowMetadata[] = [];
  const invalid: Array<{ workflowId: string; error: string }> = [];
  for (const dirent of dirents) {
    const workflowId = dirent.name;
    if (!SAVED_WORKFLOW_ID_RE.test(workflowId)) continue;
    try {
      if (dirent.isSymbolicLink() || (!dirent.isDirectory() && !hasUnknownDirentType(dirent))) {
        throw new SavedWorkflowConflictError(
          `Saved Workflow '${workflowId}' has unsafe directory topology`,
        );
      }
      const metadata = await readSavedWorkflowMetadata(dataDir, workflowId);
      if (metadata.status !== 'archived') entries.push(metadata);
    } catch (err) {
      invalid.push({ workflowId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  entries.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.workflowId.localeCompare(b.workflowId));
  return { entries, invalid };
}

interface VerifiedRevisionTarget {
  path: string;
  stats: Stats;
}

function assertVerifiedRevisionTargetStillPrivate(target: VerifiedRevisionTarget): void {
  const current = lstatSync(target.path);
  if (
    current.isSymbolicLink() || !current.isFile() || !exactMode(current, 0o600) ||
    (process.platform !== 'win32' && current.nlink !== 1) ||
    !sameInode(target.stats, current) ||
    current.size !== target.stats.size ||
    current.mtimeMs !== target.stats.mtimeMs ||
    current.ctimeMs !== target.stats.ctimeMs
  ) {
    throw new SavedWorkflowConflictError('Saved Workflow revision changed before metadata commit');
  }
}

async function writeMetadataAt(
  workflow: ManagedDirectoryAnchor,
  encoded: EncodedSavedWorkflowMetadata,
  revisionTarget?: VerifiedRevisionTarget,
): Promise<void> {
  const workflowId = encoded.metadata.workflowId;
  const target = join(workflow.path, METADATA_FILE);
  const preRename = (resolvedTarget: string): void => {
    assertManagedDirectoryStillNamed(workflow);
    if (revisionTarget) assertVerifiedRevisionTargetStillPrivate(revisionTarget);
    try {
      const stat = lstatSync(resolvedTarget);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new SavedWorkflowConflictError(
          `Saved Workflow ${workflowId}/${METADATA_FILE} has unsafe file topology`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  };
  assertManagedDirectoryStillNamed(workflow);
  if (workflow.pinned && workflow.fd !== undefined) {
    atomicWriteFileAtSync(workflow.fd, METADATA_FILE, encoded.bytes, {
      mode: 0o600,
      followTargetSymlink: false,
      durable: true,
      preRename,
    });
  } else {
    await atomicWriteFile(target, encoded.bytes, {
      mode: 0o600,
      followTargetSymlink: false,
      durable: true,
      preRename,
    });
  }
  assertManagedDirectoryStillNamed(workflow);
  fsyncRegularFileSync(target);
  fsyncDirectorySyncPortable(workflow.path);
}

interface OwnedRevisionTemp {
  path: string;
  stats: Stats;
  linkedToTarget: boolean;
}

/**
 * Recover owned post-link and pre-link temp states. A same-inode temp is the
 * post-link remnant; a private nlink=1 temp with the expected bytes is an
 * unlinked pre-link remnant. Different-inode multiply linked entries, wrong
 * bytes, loose modes and foreign names remain fatal.
 */
async function recoverOwnedRevisionTemps(
  revisions: ManagedDirectoryAnchor,
  target: string,
  currentTmpName: string,
  revisionFile: string,
  encoded: string,
  workflowId: string,
): Promise<void> {
  const targetStat = await fs.lstat(target);
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) return;
  const escapedRevisionFile = revisionFile.replaceAll('.', '\\.');
  const tmpPattern = new RegExp(
    `^${escapedRevisionFile}\\.[0-9]+\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$`,
  );
  const names = (await fs.readdir(revisions.path)).sort();
  const owned: OwnedRevisionTemp[] = [];
  for (const name of names) {
    if (name === currentTmpName || !tmpPattern.test(name)) continue;
    const path = join(revisions.path, name);
    const label = `${workflowId}/${REVISIONS_DIR}/${name}`;
    const stat = await fs.lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile() || !exactMode(stat, 0o600)) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} is not an owned crash remnant`);
    }
    const linkedToTarget = sameInode(targetStat, stat);
    if (
      process.platform !== 'win32' &&
      ((linkedToTarget && targetStat.nlink === 1) || (!linkedToTarget && stat.nlink !== 1))
    ) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} is an unexplained hard-link remnant`);
    }
    if (!linkedToTarget) {
      // A differently-inode nlink=1 temp never influenced the installed target.
      // It may be a legitimately truncated pre-link write, so its bytes are not
      // evidence of target integrity and must not permanently block recovery.
      const after = await fs.lstat(path);
      if (!sameInode(stat, after) || !exactMode(after, 0o600)) {
        throw new SavedWorkflowConflictError(`Saved Workflow ${label} changed during recovery`);
      }
      owned.push({ path, stats: after, linkedToTarget: false });
      continue;
    }
    // Only same-inode/post-link remnants are authoritative for the target's bytes.
    const bytes = await readBoundedRegularFile(
      path,
      MAX_SAVED_WORKFLOW_REVISION_BYTES,
      label,
      () => new SavedWorkflowConflictError(`Saved Workflow ${label} changed during recovery`),
    );
    if (bytes !== encoded) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} is not the expected crash remnant`);
    }
    const after = await fs.lstat(path);
    if (!sameInode(stat, after) || !exactMode(after, 0o600)) {
      throw new SavedWorkflowConflictError(`Saved Workflow ${label} changed during recovery`);
    }
    owned.push({ path, stats: after, linkedToTarget: true });
  }
  for (const candidate of owned) {
    const current = await fs.lstat(candidate.path);
    const linkedNow = sameInode(targetStat, current);
    if (
      !sameInode(candidate.stats, current) || !exactMode(current, 0o600) ||
      (process.platform !== 'win32' && (
        linkedNow !== candidate.linkedToTarget ||
        (linkedNow ? current.nlink < 2 : current.nlink !== 1)
      ))
    ) {
      throw new SavedWorkflowConflictError('Saved Workflow crash remnant changed before cleanup');
    }
    await fs.unlink(candidate.path);
  }
}

/**
 * Install and verify a completed sibling temp file via hard-link beneath a
 * pinned parent. Every successful path ends with private-byte verification;
 * metadata receives a final synchronous identity guard before its rename.
 */
async function writeImmutableRevisionAt(
  revisions: ManagedDirectoryAnchor,
  workflowId: string,
  revision: StoredSavedWorkflowRevision,
  encoded: string,
): Promise<VerifiedRevisionTarget> {
  assertManagedDirectoryStillNamed(revisions);
  const revisionFile = `${revision.revisionId}.json`;
  const target = join(revisions.path, revisionFile);
  const tmpName = `${revisionFile}.${process.pid}.${randomUUID()}.tmp`;
  const tmp = join(revisions.path, tmpName);
  let operationError: unknown;
  try {
    await fs.writeFile(tmp, encoded, { flag: 'wx', mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    fsyncRegularFileSync(tmp);
    try {
      await fs.link(tmp, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    await recoverOwnedRevisionTemps(revisions, target, tmpName, revisionFile, encoded, workflowId);
  } catch (err) {
    operationError = err;
    throw err;
  } finally {
    try {
      await fs.unlink(tmp);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && operationError === undefined) throw err;
    }
  }

  assertManagedDirectoryStillNamed(revisions);
  await fs.access(target, fsConstants.R_OK);
  const installed = await readPrivateFileBytes(
    target,
    `${workflowId}/${REVISIONS_DIR}/${revisionFile}`,
    MAX_SAVED_WORKFLOW_REVISION_BYTES,
  );
  if (installed !== encoded) {
    throw new SavedWorkflowConflictError(
      `Immutable revision ${revision.revisionId} already exists with different content`,
    );
  }
  fsyncRegularFileSync(target);
  fsyncDirectorySyncPortable(revisions.path);
  assertManagedDirectoryStillNamed(revisions);
  return { path: target, stats: await fs.lstat(target) };
}
