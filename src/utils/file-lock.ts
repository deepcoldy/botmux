/**
 * Cross-process advisory lock for a single file. Used to serialize
 * read-modify-write of shared JSON config (e.g. `bots.json` from multiple
 * daemon processes + the dashboard).
 *
 * Acquisition: atomic `open(path + '.lock', 'wx')`. The filesystem makes
 * O_CREAT|O_EXCL atomic, so exactly one waiter wins.
 *
 * Stale-break: a holder that crashes mid-section leaves the lock file
 * behind with its PID + process-start identity (legacy plain PIDs remain
 * readable). A crash before the payload write leaves an empty lock, reclaimed
 * only after a longer grace. To reclaim either shape we create a generation-
 * scoped hard-link claim. Breaker ownership is an append-only epoch lease:
 * `owner-000...`, `owner-001...`, etc. A dead owner is replaced by atomically
 * creating the next epoch, so a crash at any point can be resumed without
 * reusing or deleting an active owner's pathname. Only the live highest epoch
 * may unlink the public lock, after proving the claim, its pinned observation,
 * and the public path are the same inode. This avoids both the classic delayed
 * pathname-unlink race and the old fixed `.stale-claim` crash wedge.
 *
 * Not reentrant. Don't nest `withFileLock` calls on the same path within
 * the same process — the inner call would wait MAX_WAIT_MS and then time
 * out. (We could allow reentrancy via PID-equal check, but our callers
 * don't need it and the equality check would re-open the stale-break race.)
 */
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  openSync,
  promises as fsp,
  readSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import {
  isLinuxZombie,
  readLinuxBootIdentity,
  readProcessStartIdentity,
} from './process-identity.js';
import { logger } from './logger.js';
import { pidIsSignalable } from './process-alive.js';

const MAX_WAIT_MS = 5_000;
const RETRY_BASE_MS = 25;
// Minimum age before we'll consider stale-breaking a lock with a dead PID.
// Prevents racing on freshly-acquired locks where the holder might not have
// finished writing its PID file yet.
const MIN_STALE_AGE_MS = 100;
// `open(..., 'wx')` creates the inode before the holder PID is written. A
// crash in that tiny window leaves an empty/invalid lock. Never steal a live
// writer's freshly-created file, but do reclaim an invalid holder after a more
// conservative grace period so crash recovery cannot deadlock forever.
const MIN_INVALID_HOLDER_STALE_AGE_MS = 1_000;
const MAX_LOCK_HOLDER_BYTES = 4096;
const OPEN_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
const STALE_CLAIM_PREFIX = '.botmux-stale-claim-';

/** Interruptible retry sleep built on the GLOBAL timer. Fake-timer harnesses
 * (Vitest and the Bun shim) patch the global `setTimeout` but not
 * `node:timers/promises`'s timer, so using `timers/promises.delay` here makes
 * fake-timer lock tests hang until their wall-clock timeout. Abort clears the
 * timer and rejects with the signal reason so a cancelled waiter leaves promptly. */
function sleepForLockRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
export function isFileLockArtifactName(name: string, target: string): boolean {
  return name === `${target}.lock` || name.startsWith(STALE_CLAIM_PREFIX);
}
const STALE_CLAIM_OWNER_SUFFIX = '.owner-';
const STALE_CLAIM_OWNER_WIDTH = 12;
const STALE_CLAIM_OWNER_CANDIDATE_SUFFIX = '.candidate-';

/** Deterministic filesystem interleavings for unit tests; never set in runtime code. */
export interface FileLockTestHooks {
  afterPinnedHolderFirstStat?: (path: string) => void | Promise<void>;
  afterPinnedHolderFirstStatSync?: (path: string) => void;
  afterObservedLockFirstStat?: (lockPath: string) => void | Promise<void>;
  afterObservedLockFirstStatSync?: (lockPath: string) => void;
  beforeLockHolderWrite?: (lockPath: string) => void;
  beforeLockHolderWriteSync?: (lockPath: string) => void;
  beforeStaleClaimLink?: (lockPath: string, claimPath: string) => void | Promise<void>;
  beforeStaleClaimLinkSync?: (lockPath: string, claimPath: string) => void;
  beforeStaleClaimLstat?: (claimPath: string) => void | Promise<void>;
  beforeStaleClaimLstatSync?: (claimPath: string) => void;
  beforeStaleClaimOwnerPublish?: (ownerPath: string) => void | Promise<void>;
  beforeStaleClaimOwnerPublishSync?: (ownerPath: string) => void;
  beforeStaleClaimOwnershipClean?: (claimPath: string, ownerPath: string) => void | Promise<void>;
  beforeStaleClaimOwnershipCleanSync?: (claimPath: string, ownerPath: string) => void;
  beforeStalePublicLockUnlink?: (lockPath: string) => void | Promise<void>;
  beforeStalePublicLockUnlinkSync?: (lockPath: string) => void;
}

let fileLockTestHooks: FileLockTestHooks | undefined;

export function __testOnly_setFileLockHooks(hooks?: FileLockTestHooks): void {
  fileLockTestHooks = hooks;
}

interface LockHolder {
  pid: number;
  procStart?: string;
  bootId?: string;
  parent?: LockHolder;
}

let selfBootIdResolved = false;
let selfBootId: string | undefined;

function currentLockHolderPayload(): string {
  const selfProcStart = readProcessStartIdentity(process.pid);
  if (!selfBootIdResolved) {
    selfBootId = readLinuxBootIdentity();
    selfBootIdResolved = true;
  }
  return selfProcStart || selfBootId
    ? JSON.stringify({
        pid: process.pid,
        ...(selfProcStart ? { procStart: selfProcStart } : {}),
        ...(selfBootId ? { bootId: selfBootId } : {}),
      })
    : String(process.pid);
}

/** Lend a lock to a child blocked on its start gate. Older callers still
 * understand the primary PID. New callers also keep the parent protected
 * until it finishes the transaction and releases the lock. */
export interface FileLockLease {
  lendToChild(pid: number): void;
}

function writeChildLockHolder(fd: number, pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid lock delegate PID');
  const parent = parseLockHolder(currentLockHolderPayload());
  const procStart = readProcessStartIdentity(pid);
  const payload = Buffer.from(JSON.stringify({ pid, procStart, bootId: selfBootId, parent }));
  let offset = 0;
  while (offset < payload.length) {
    const written = writeSync(fd, payload, offset, payload.length - offset, offset);
    if (written <= 0) throw new Error('Unable to publish lock delegate');
    offset += written;
  }
  ftruncateSync(fd, offset);
}

function parseLockHolder(raw: string): LockHolder | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) {
    const pid = Number(text);
    return Number.isSafeInteger(pid) && pid > 1 ? { pid } : undefined;
  }
  try {
    const value = JSON.parse(text) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (!Number.isSafeInteger(record.pid) || (record.pid as number) <= 1) return undefined;
    if (
      record.procStart !== undefined &&
      (typeof record.procStart !== 'string' || !record.procStart || record.procStart.length > 256)
    ) return undefined;
    if (
      record.bootId !== undefined &&
      (typeof record.bootId !== 'string' || !record.bootId || record.bootId.length > 256)
    ) return undefined;
    return {
      pid: record.pid as number,
      ...(typeof record.procStart === 'string' ? { procStart: record.procStart } : {}),
      ...(typeof record.bootId === 'string' ? { bootId: record.bootId } : {}),
      ...validatedParentLockHolder(record.parent),
    };
  } catch {
    return undefined;
  }
}

function validatedParentLockHolder(raw: unknown): Pick<LockHolder, 'parent'> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const { pid, procStart, bootId } = raw as Record<string, unknown>;
  const parent = parseLockHolder(JSON.stringify({ pid, procStart, bootId }));
  return parent ? { parent } : {};
}

async function isHolderAlive(holder: LockHolder): Promise<boolean> {
  if (holder.parent && await isHolderAlive(holder.parent)) return true;
  // A zombie has exited and released every userspace resource; its /proc birth
  // record stays readable and equal until reaped, so the identity check below
  // would otherwise call it alive and wedge stale-break until the parent reaps.
  // The live parent delegation above still protects a child the parent owns.
  if (isLinuxZombie(holder.pid)) return false;
  if (holder.bootId) {
    const liveBoot = readLinuxBootIdentity();
    if (liveBoot === undefined) return true;
    if (liveBoot !== holder.bootId) return false;
  }
  if (holder.procStart) {
    const liveStart = readProcessStartIdentity(holder.pid);
    if (liveStart !== undefined) return liveStart === holder.procStart;
  }
  const pid = holder.pid;
  if (!pid) return false;
  if (pid === process.pid) return true;
  return pidIsSignalable(pid);
}

function isHolderAliveSync(holder: LockHolder): boolean {
  if (holder.parent && isHolderAliveSync(holder.parent)) return true;
  if (isLinuxZombie(holder.pid)) return false;
  if (holder.bootId) {
    const liveBoot = readLinuxBootIdentity();
    if (liveBoot === undefined) return true;
    if (liveBoot !== holder.bootId) return false;
  }
  if (holder.procStart) {
    const liveStart = readProcessStartIdentity(holder.pid);
    if (liveStart !== undefined) return liveStart === holder.procStart;
  }
  const pid = holder.pid;
  if (!pid) return false;
  if (pid === process.pid) return true;
  return pidIsSignalable(pid);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sameInode(
  left: Pick<import('node:fs').Stats, 'dev' | 'ino'>,
  right: Pick<import('node:fs').Stats, 'dev' | 'ino'>,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function releaseOwnedLock(lockPath: string, owned: import('node:fs').Stats): Promise<boolean> {
  try {
    const current = await fsp.lstat(lockPath);
    if (current.isFile() && !current.isSymbolicLink() && sameInode(current, owned)) {
      await fsp.unlink(lockPath);
      return true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return false;
}

function releaseOwnedLockSync(lockPath: string, owned: import('node:fs').Stats): boolean {
  try {
    const current = lstatSync(lockPath);
    if (current.isFile() && !current.isSymbolicLink() && sameInode(current, owned)) {
      unlinkSync(lockPath);
      return true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return false;
}

function staleClaimPathFor(
  lockPath: string,
  observed: Pick<import('node:fs').Stats, 'dev' | 'ino' | 'birthtimeMs'>,
): string {
  // link(2) changes ctime, so the generation deliberately uses only identity
  // metadata that remains stable for the inode's entire lifetime. In
  // particular, size and mtime are excluded: a late holder write must not let
  // two breakers elect different claims for the same inode.
  // The digest keeps the sibling filename well below NAME_MAX even when the
  // target filename itself is long.
  const generation = createHash('sha256')
    .update([
      String(observed.dev),
      String(observed.ino),
      String(observed.birthtimeMs),
    ].join('\0'))
    .digest('hex')
    .slice(0, 24);
  return join(dirname(lockPath), `${STALE_CLAIM_PREFIX}${generation}`);
}

function staleClaimOwnerPath(claimPath: string, epoch: number): string {
  return `${claimPath}${STALE_CLAIM_OWNER_SUFFIX}${String(epoch).padStart(STALE_CLAIM_OWNER_WIDTH, '0')}`;
}

function parseStaleClaimOwnerEpoch(claimPath: string, name: string): number | undefined {
  const prefix = `${basename(claimPath)}${STALE_CLAIM_OWNER_SUFFIX}`;
  if (!name.startsWith(prefix)) return undefined;
  const raw = name.slice(prefix.length);
  if (raw.length !== STALE_CLAIM_OWNER_WIDTH || !/^\d+$/.test(raw)) return undefined;
  const epoch = Number(raw);
  return Number.isSafeInteger(epoch) ? epoch : undefined;
}

function staleClaimOwnerCandidatePath(ownerPath: string): string {
  return `${ownerPath}${STALE_CLAIM_OWNER_CANDIDATE_SUFFIX}${process.pid}-${randomUUID()}`;
}

interface ParsedStaleClaimCandidate {
  epoch: number;
  pid: number;
}

const STALE_CLAIM_OWNER_CANDIDATE_RE = new RegExp(
  `^(\\d{${STALE_CLAIM_OWNER_WIDTH}})\\${STALE_CLAIM_OWNER_CANDIDATE_SUFFIX}` +
  '(\\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
);

function parseStaleClaimOwnerCandidate(
  claimPath: string,
  name: string,
): ParsedStaleClaimCandidate | undefined {
  const prefix = `${basename(claimPath)}${STALE_CLAIM_OWNER_SUFFIX}`;
  if (!name.startsWith(prefix)) return undefined;
  const suffix = name.slice(prefix.length);
  const match = STALE_CLAIM_OWNER_CANDIDATE_RE.exec(suffix);
  if (!match) return undefined;
  const epoch = Number(match[1]);
  const pid = Number(match[2]);
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(pid)) return undefined;
  return { epoch, pid };
}

function isCandidatePidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  if (pid === process.pid) return true;
  if (isLinuxZombie(pid)) return false;
  return pidIsSignalable(pid);
}

async function listStaleClaimOwnerEpochs(claimPath: string): Promise<number[]> {
  return (await fsp.readdir(dirname(claimPath)))
    .map(name => parseStaleClaimOwnerEpoch(claimPath, name))
    .filter((epoch): epoch is number => epoch !== undefined)
    .sort((left, right) => left - right);
}

function listStaleClaimOwnerEpochsSync(claimPath: string): number[] {
  return readdirSync(dirname(claimPath))
    .map(name => parseStaleClaimOwnerEpoch(claimPath, name))
    .filter((epoch): epoch is number => epoch !== undefined)
    .sort((left, right) => left - right);
}

async function isPathMissing(path: string): Promise<boolean> {
  try {
    await fsp.lstat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function isPathMissingSync(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function nonRegularFileError(): Error {
  return new Error('file-lock target is not a regular file');
}

interface BoundedReadResult {
  oversized: boolean;
  text: string | undefined;
}

async function readBoundedRegularHandle(
  handle: import('node:fs/promises').FileHandle,
  expectedSize: number,
): Promise<BoundedReadResult> {
  if (expectedSize > MAX_LOCK_HOLDER_BYTES) {
    return { oversized: true, text: undefined };
  }
  const limit = MAX_LOCK_HOLDER_BYTES + 1;
  const buf = Buffer.allocUnsafe(limit);
  let total = 0;
  while (total < limit) {
    const { bytesRead } = await handle.read(buf, total, limit - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total > MAX_LOCK_HOLDER_BYTES) {
    return { oversized: true, text: undefined };
  }
  return { oversized: false, text: buf.toString('utf8', 0, total) };
}

function readBoundedRegularFd(
  fd: number,
  expectedSize: number,
): BoundedReadResult {
  if (expectedSize > MAX_LOCK_HOLDER_BYTES) {
    return { oversized: true, text: undefined };
  }
  const limit = MAX_LOCK_HOLDER_BYTES + 1;
  const buf = Buffer.allocUnsafe(limit);
  let total = 0;
  while (total < limit) {
    const bytesRead = readSync(fd, buf, total, limit - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total > MAX_LOCK_HOLDER_BYTES) {
    return { oversized: true, text: undefined };
  }
  return { oversized: false, text: buf.toString('utf8', 0, total) };
}

interface PinnedHolderObservation {
  holder: LockHolder | undefined;
  ageMs: number;
  stats: import('node:fs').Stats;
}

type PinnedHolderMetadataState = 'stable' | 'transient' | 'untrusted';

function pinnedHolderMetadataState(
  before: import('node:fs').Stats,
  after: import('node:fs').Stats,
): PinnedHolderMetadataState {
  if (!before.isFile() || !after.isFile() || !sameInode(before, after)) return 'untrusted';

  const sizeChanged = before.size !== after.size;
  const mtimeChanged = before.mtimeMs !== after.mtimeMs;
  const ctimeChanged = before.ctimeMs !== after.ctimeMs;
  const linkCountChanged = before.nlink !== after.nlink;

  // Compatibility with an older publisher that exposed the O_EXCL inode
  // before writing its identity. Never trust either snapshot, but let the
  // caller retry once the payload has become stable.
  if (before.size === 0 && (sizeChanged || mtimeChanged || ctimeChanged)) {
    return 'transient';
  }

  // Content-relevant metadata changing on a non-empty identity is not a
  // normal owner lifecycle transition. A size or mtime change fails closed
  // here. Note we cannot detect a same-size rewrite that also restores mtime
  // purely from metadata: ctime often does not advance within it at ms
  // resolution (e.g. ext4), so ctime is not a reliable content-tamper signal.
  // The legitimate owner protocol never rewrites an epoch in place (O_EXCL
  // once, then a new epoch pathname), so this residual window is defense in
  // depth rather than a live hazard.
  if (sizeChanged || mtimeChanged) return 'untrusted';

  // link(2)/unlink(2) legitimately change ctime and nlink without touching
  // bytes. This means the pinned inode lost a publication/cleanup race; do not
  // use the observation, and do not surface it as a business error.
  if (linkCountChanged) return 'transient';
  if (ctimeChanged) return 'untrusted';
  if (before.nlink < 1 || after.nlink < 1) return 'transient';
  return 'stable';
}

function pinnedHolderIntegrityError(): Error {
  return new Error('file-lock stale-claim owner changed while reading');
}

async function readPinnedHolder(path: string): Promise<PinnedHolderObservation | undefined> {
  const handle = await fsp.open(path, OPEN_READ_FLAGS);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw nonRegularFileError();
    if (fileLockTestHooks?.afterPinnedHolderFirstStat) {
      await fileLockTestHooks.afterPinnedHolderFirstStat(path);
    }
    const readResult = await readBoundedRegularHandle(handle, before.size);
    const after = await handle.stat();
    const pinnedState = pinnedHolderMetadataState(before, after);
    if (pinnedState === 'transient') return undefined;
    if (pinnedState === 'untrusted') throw pinnedHolderIntegrityError();

    let current: import('node:fs').Stats;
    try {
      current = await fsp.lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!current.isFile() || current.isSymbolicLink()) throw pinnedHolderIntegrityError();
    if (!sameInode(after, current)) return undefined;
    const pathnameState = pinnedHolderMetadataState(after, current);
    if (pathnameState === 'transient') return undefined;
    if (pathnameState === 'untrusted') throw pinnedHolderIntegrityError();
    return {
      holder: readResult.oversized || readResult.text === undefined
        ? undefined
        : parseLockHolder(readResult.text),
      ageMs: Date.now() - current.mtimeMs,
      stats: current,
    };
  } finally {
    await handle.close();
  }
}

function readPinnedHolderSync(path: string): PinnedHolderObservation | undefined {
  const fd = openSync(path, OPEN_READ_FLAGS);
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw nonRegularFileError();
    fileLockTestHooks?.afterPinnedHolderFirstStatSync?.(path);
    const readResult = readBoundedRegularFd(fd, before.size);
    const after = fstatSync(fd);
    const pinnedState = pinnedHolderMetadataState(before, after);
    if (pinnedState === 'transient') return undefined;
    if (pinnedState === 'untrusted') throw pinnedHolderIntegrityError();

    let current: import('node:fs').Stats;
    try {
      current = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!current.isFile() || current.isSymbolicLink()) throw pinnedHolderIntegrityError();
    if (!sameInode(after, current)) return undefined;
    const pathnameState = pinnedHolderMetadataState(after, current);
    if (pathnameState === 'transient') return undefined;
    if (pathnameState === 'untrusted') throw pinnedHolderIntegrityError();
    return {
      holder: readResult.oversized || readResult.text === undefined
        ? undefined
        : parseLockHolder(readResult.text),
      ageMs: Date.now() - current.mtimeMs,
      stats: current,
    };
  } finally {
    closeSync(fd);
  }
}

async function unlinkUnchangedPinnedPath(
  path: string,
  pinned: import('node:fs').Stats,
): Promise<boolean> {
  let current: import('node:fs').Stats;
  try {
    current = await fsp.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!current.isFile() || current.isSymbolicLink()) throw pinnedHolderIntegrityError();
  if (!sameInode(current, pinned)) return false;
  if (pinnedHolderMetadataState(pinned, current) !== 'stable') return false;
  await fsp.unlink(path);
  return true;
}

function unlinkUnchangedPinnedPathSync(
  path: string,
  pinned: import('node:fs').Stats,
): boolean {
  let current: import('node:fs').Stats;
  try {
    current = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!current.isFile() || current.isSymbolicLink()) throw pinnedHolderIntegrityError();
  if (!sameInode(current, pinned)) return false;
  if (pinnedHolderMetadataState(pinned, current) !== 'stable') return false;
  unlinkSync(path);
  return true;
}

interface StaleClaimOwnership {
  epoch: number;
  ownerPath: string;
  candidatePath: string;
  owned: import('node:fs').Stats;
  handle: import('node:fs/promises').FileHandle;
}

async function tryAcquireStaleClaimOwnership(
  claimPath: string,
  claimWasCreated: boolean,
  minStaleAgeMs: number,
): Promise<StaleClaimOwnership | undefined> {
  let claim: import('node:fs').Stats;
  try {
    claim = await fsp.lstat(claimPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!claim.isFile() || claim.isSymbolicLink()) {
    throw new Error('file-lock stale-claim is not a regular file');
  }

  const ownerEpochs = await listStaleClaimOwnerEpochs(claimPath);

  let nextEpoch = 0;
  const latestEpoch = ownerEpochs.at(-1);
  if (latestEpoch === undefined) {
    // The creator may still be between link(2) and owner publication. The
    // claim inode's ctime is refreshed by link(2), unlike its old mtime.
    const ownerlessAgeMs = Date.now() - claim.ctimeMs;
    if (!claimWasCreated && ownerlessAgeMs < Math.max(minStaleAgeMs, MIN_INVALID_HOLDER_STALE_AGE_MS)) {
      return undefined;
    }
  } else {
    let observedOwner: PinnedHolderObservation | undefined;
    try {
      observedOwner = await readPinnedHolder(staleClaimOwnerPath(claimPath, latestEpoch));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!observedOwner) return undefined;
    const staleAge = observedOwner.holder
      ? minStaleAgeMs
      : Math.max(minStaleAgeMs, MIN_INVALID_HOLDER_STALE_AGE_MS);
    if (observedOwner.ageMs < staleAge ||
        (observedOwner.holder && await isHolderAlive(observedOwner.holder))) {
      return undefined;
    }
    nextEpoch = latestEpoch + 1;
    if (!Number.isSafeInteger(nextEpoch) || nextEpoch >= 10 ** STALE_CLAIM_OWNER_WIDTH) {
      throw new Error('file-lock stale-claim owner epoch exhausted');
    }
  }

  const ownerPath = staleClaimOwnerPath(claimPath, nextEpoch);
  const candidatePath = staleClaimOwnerCandidatePath(ownerPath);
  let handle: import('node:fs/promises').FileHandle;
  try {
    handle = await fsp.open(candidatePath, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' ||
        (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let owned: import('node:fs').Stats | undefined;
  const abandonCandidate = async (): Promise<void> => {
    try { await handle.close(); } catch { /* tolerate */ }
    if (owned) {
      try { await releaseOwnedLock(ownerPath, owned); } catch { /* tolerate */ }
      try { await releaseOwnedLock(candidatePath, owned); } catch { /* tolerate */ }
    } else {
      try { await fsp.unlink(candidatePath); } catch { /* tolerate */ }
    }
  };
  try {
    owned = await handle.stat();
    if (!owned.isFile()) throw new Error('file-lock stale-claim owner candidate is not a regular file');
    writeFileSync(handle.fd, currentLockHolderPayload());

    const currentClaimBeforePublish = await fsp.lstat(claimPath);
    if (!sameInode(currentClaimBeforePublish, claim)) {
      await abandonCandidate();
      return undefined;
    }
    if (fileLockTestHooks?.beforeStaleClaimOwnerPublish) {
      await fileLockTestHooks.beforeStaleClaimOwnerPublish(ownerPath);
    }
    // link(2) is an atomic no-overwrite publication: readers can observe
    // either no epoch pathname or the complete identity, never an empty file.
    await fsp.link(candidatePath, ownerPath);
    const publishedOwner = await fsp.lstat(ownerPath);
    const currentClaim = await fsp.lstat(claimPath);
    if (!publishedOwner.isFile() || publishedOwner.isSymbolicLink() ||
        !sameInode(publishedOwner, owned) || !sameInode(currentClaim, claim)) {
      await abandonCandidate();
      return undefined;
    }
    const epochsAfterPublish = await listStaleClaimOwnerEpochs(claimPath);
    if (epochsAfterPublish.at(-1) !== nextEpoch) {
      await abandonCandidate();
      return undefined;
    }
    return { epoch: nextEpoch, ownerPath, candidatePath, owned, handle };
  } catch (error) {
    await abandonCandidate();
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' ||
        (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

interface StaleClaimOwnershipSync {
  epoch: number;
  ownerPath: string;
  candidatePath: string;
  owned: import('node:fs').Stats;
  fd: number;
}

function tryAcquireStaleClaimOwnershipSync(
  claimPath: string,
  claimWasCreated: boolean,
  minStaleAgeMs: number,
): StaleClaimOwnershipSync | undefined {
  let claim: import('node:fs').Stats;
  try {
    claim = lstatSync(claimPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!claim.isFile() || claim.isSymbolicLink()) {
    throw new Error('file-lock stale-claim is not a regular file');
  }

  const ownerEpochs = listStaleClaimOwnerEpochsSync(claimPath);

  let nextEpoch = 0;
  const latestEpoch = ownerEpochs.at(-1);
  if (latestEpoch === undefined) {
    const ownerlessAgeMs = Date.now() - claim.ctimeMs;
    if (!claimWasCreated && ownerlessAgeMs < Math.max(minStaleAgeMs, MIN_INVALID_HOLDER_STALE_AGE_MS)) {
      return undefined;
    }
  } else {
    let observedOwner: PinnedHolderObservation | undefined;
    try {
      observedOwner = readPinnedHolderSync(staleClaimOwnerPath(claimPath, latestEpoch));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (!observedOwner) return undefined;
    const staleAge = observedOwner.holder
      ? minStaleAgeMs
      : Math.max(minStaleAgeMs, MIN_INVALID_HOLDER_STALE_AGE_MS);
    if (observedOwner.ageMs < staleAge ||
        (observedOwner.holder && isHolderAliveSync(observedOwner.holder))) {
      return undefined;
    }
    nextEpoch = latestEpoch + 1;
    if (!Number.isSafeInteger(nextEpoch) || nextEpoch >= 10 ** STALE_CLAIM_OWNER_WIDTH) {
      throw new Error('file-lock stale-claim owner epoch exhausted');
    }
  }

  const ownerPath = staleClaimOwnerPath(claimPath, nextEpoch);
  const candidatePath = staleClaimOwnerCandidatePath(ownerPath);
  let fd: number;
  try {
    fd = openSync(candidatePath, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' ||
        (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let owned: import('node:fs').Stats | undefined;
  const abandonCandidate = (): void => {
    try { closeSync(fd); } catch { /* tolerate */ }
    if (owned) {
      try { releaseOwnedLockSync(ownerPath, owned); } catch { /* tolerate */ }
      try { releaseOwnedLockSync(candidatePath, owned); } catch { /* tolerate */ }
    } else {
      try { unlinkSync(candidatePath); } catch { /* tolerate */ }
    }
  };
  try {
    owned = fstatSync(fd);
    if (!owned.isFile()) throw new Error('file-lock stale-claim owner candidate is not a regular file');
    writeFileSync(fd, currentLockHolderPayload());

    const currentClaimBeforePublish = lstatSync(claimPath);
    if (!sameInode(currentClaimBeforePublish, claim)) {
      abandonCandidate();
      return undefined;
    }
    fileLockTestHooks?.beforeStaleClaimOwnerPublishSync?.(ownerPath);
    linkSync(candidatePath, ownerPath);
    const publishedOwner = lstatSync(ownerPath);
    const currentClaim = lstatSync(claimPath);
    if (!publishedOwner.isFile() || publishedOwner.isSymbolicLink() ||
        !sameInode(publishedOwner, owned) || !sameInode(currentClaim, claim)) {
      abandonCandidate();
      return undefined;
    }
    const epochsAfterPublish = listStaleClaimOwnerEpochsSync(claimPath);
    if (epochsAfterPublish.at(-1) !== nextEpoch) {
      abandonCandidate();
      return undefined;
    }
    return { epoch: nextEpoch, ownerPath, candidatePath, owned, fd };
  } catch (error) {
    abandonCandidate();
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' ||
        (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function verifyActiveStaleClaimOwnership(
  claimPath: string,
  ownership: StaleClaimOwnership,
): Promise<boolean> {
  let currentOwner: import('node:fs').Stats;
  try {
    currentOwner = await fsp.lstat(ownership.ownerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!currentOwner.isFile() || currentOwner.isSymbolicLink() ||
      !sameInode(currentOwner, ownership.owned)) {
    return false;
  }
  const epochs = await listStaleClaimOwnerEpochs(claimPath);
  return epochs.at(-1) === ownership.epoch;
}

function verifyActiveStaleClaimOwnershipSync(
  claimPath: string,
  ownership: StaleClaimOwnershipSync,
): boolean {
  let currentOwner: import('node:fs').Stats;
  try {
    currentOwner = lstatSync(ownership.ownerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!currentOwner.isFile() || currentOwner.isSymbolicLink() ||
      !sameInode(currentOwner, ownership.owned)) {
    return false;
  }
  const epochs = listStaleClaimOwnerEpochsSync(claimPath);
  return epochs.at(-1) === ownership.epoch;
}

async function cleanStaleClaimOwnership(claimPath: string, ownership: StaleClaimOwnership): Promise<void> {
  try { await ownership.handle.close(); } catch { /* tolerate */ }
  try { await releaseOwnedLock(ownership.ownerPath, ownership.owned); } catch { /* tolerate */ }
  try { await releaseOwnedLock(ownership.candidatePath, ownership.owned); } catch { /* tolerate */ }
  if (fileLockTestHooks?.beforeStaleClaimOwnershipClean) {
    await fileLockTestHooks.beforeStaleClaimOwnershipClean(claimPath, ownership.ownerPath);
  }
  // Never touch historical owner/candidate files if a concurrent breaker has
  // already recreated `claimPath` for the same generation. Even when the claim
  // is absent, only remove strictly older dead epochs and dead/expired
  // candidates by exact inode so an active breaker's lease can never be deleted.
  if (!(await isPathMissing(claimPath))) return;
  try {
    const dir = dirname(claimPath);
    const names = await fsp.readdir(dir);
    for (const name of names) {
      if (!(await isPathMissing(claimPath))) return;
      const entryPath = join(dir, name);
      const epoch = parseStaleClaimOwnerEpoch(claimPath, name);
      if (epoch !== undefined) {
        if (epoch >= ownership.epoch) continue;
        try {
          const observed = await readPinnedHolder(entryPath);
          if (!observed) continue;
          const stale = observed.holder
            ? !(await isHolderAlive(observed.holder))
            : observed.ageMs >= MIN_INVALID_HOLDER_STALE_AGE_MS;
          if (!stale || !(await isPathMissing(claimPath))) continue;
          await releaseOwnedLock(entryPath, observed.stats);
        } catch { /* tolerate */ }
        continue;
      }
      const candidate = parseStaleClaimOwnerCandidate(claimPath, name);
      if (!candidate) continue;
      try {
        const observed = await readPinnedHolder(entryPath);
        if (!observed) continue;
        const stale = observed.holder
          ? !(await isHolderAlive(observed.holder))
          : (!isCandidatePidAlive(candidate.pid) || observed.ageMs >= MIN_INVALID_HOLDER_STALE_AGE_MS);
        if (!stale || !(await isPathMissing(claimPath))) continue;
        await releaseOwnedLock(entryPath, observed.stats);
      } catch { /* tolerate */ }
    }
  } catch { /* tolerate */ }
}

function cleanStaleClaimOwnershipSync(claimPath: string, ownership: StaleClaimOwnershipSync): void {
  try { closeSync(ownership.fd); } catch { /* tolerate */ }
  try { releaseOwnedLockSync(ownership.ownerPath, ownership.owned); } catch { /* tolerate */ }
  try { releaseOwnedLockSync(ownership.candidatePath, ownership.owned); } catch { /* tolerate */ }
  fileLockTestHooks?.beforeStaleClaimOwnershipCleanSync?.(claimPath, ownership.ownerPath);
  if (!isPathMissingSync(claimPath)) return;
  try {
    const dir = dirname(claimPath);
    for (const name of readdirSync(dir)) {
      if (!isPathMissingSync(claimPath)) return;
      const entryPath = join(dir, name);
      const epoch = parseStaleClaimOwnerEpoch(claimPath, name);
      if (epoch !== undefined) {
        if (epoch >= ownership.epoch) continue;
        try {
          const observed = readPinnedHolderSync(entryPath);
          if (!observed) continue;
          const stale = observed.holder
            ? !isHolderAliveSync(observed.holder)
            : observed.ageMs >= MIN_INVALID_HOLDER_STALE_AGE_MS;
          if (!stale || !isPathMissingSync(claimPath)) continue;
          releaseOwnedLockSync(entryPath, observed.stats);
        } catch { /* tolerate */ }
        continue;
      }
      const candidate = parseStaleClaimOwnerCandidate(claimPath, name);
      if (!candidate) continue;
      try {
        const observed = readPinnedHolderSync(entryPath);
        if (!observed) continue;
        const stale = observed.holder
          ? !isHolderAliveSync(observed.holder)
          : (!isCandidatePidAlive(candidate.pid) || observed.ageMs >= MIN_INVALID_HOLDER_STALE_AGE_MS);
        if (!stale || !isPathMissingSync(claimPath)) continue;
        releaseOwnedLockSync(entryPath, observed.stats);
      } catch { /* tolerate */ }
    }
  } catch { /* tolerate */ }
}

async function resumeStaleBreak(
  lockPath: string,
  claimPath: string,
  observed: import('node:fs').Stats,
  claimWasCreated: boolean,
  minStaleAgeMs: number,
): Promise<boolean> {
  const ownership = await tryAcquireStaleClaimOwnership(claimPath, claimWasCreated, minStaleAgeMs);
  if (!ownership) return false;
  let claimRemoved = false;
  try {
    if (fileLockTestHooks?.beforeStaleClaimLstat) {
      await fileLockTestHooks.beforeStaleClaimLstat(claimPath);
    }
    let claim: import('node:fs').Stats;
    try {
      claim = await fsp.lstat(claimPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // Another breaker already completed and removed the claim.
        claimRemoved = true;
        return false;
      }
      throw error;
    }
    if (!claim.isFile() || claim.isSymbolicLink()) {
      throw new Error('file-lock stale-claim is not a regular file');
    }
    if (!sameInode(claim, observed)) {
      // The public stale inode may have been released and replaced after our
      // observation but before link(2). In that case link(2) pinned the newer
      // inode under the older generation name. Remove only that pinned claim;
      // never touch the public path, which may now be a live holder.
      if (await verifyActiveStaleClaimOwnership(claimPath, ownership)) {
        await releaseOwnedLock(claimPath, claim);
        claimRemoved = true;
      }
      return false;
    }

    let current: PinnedHolderObservation | undefined;
    let publicPathMissing = false;
    try {
      current = await readPinnedHolder(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (await verifyActiveStaleClaimOwnership(claimPath, ownership)) {
          try {
            await releaseOwnedLock(claimPath, claim);
            claimRemoved = true;
          } catch { /* preserve original error */ }
        }
        throw error;
      }
      publicPathMissing = true;
    }
    if (!current && !publicPathMissing) {
      // The pinned inode or its pathname changed during validation. Withdraw
      // this generation and retry from a fresh public-path observation.
      if (await verifyActiveStaleClaimOwnership(claimPath, ownership)) {
        await releaseOwnedLock(claimPath, claim);
        claimRemoved = true;
      }
      return false;
    }
    if (current && sameInode(current.stats, observed)) {
      const staleAge = current.holder
        ? minStaleAgeMs
        : Math.max(minStaleAgeMs, MIN_INVALID_HOLDER_STALE_AGE_MS);
      const stillBreakable = current.ageMs >= staleAge &&
        (!current.holder || !(await isHolderAlive(current.holder)));
      if (!stillBreakable) {
        // A once-empty holder may have finished publishing a live identity
        // while the claim was being elected. Withdraw the claim, never steal.
        if (await verifyActiveStaleClaimOwnership(claimPath, ownership)) {
          await releaseOwnedLock(claimPath, claim);
          claimRemoved = true;
        }
        return false;
      }
      if (fileLockTestHooks?.beforeStalePublicLockUnlink) {
        await fileLockTestHooks.beforeStalePublicLockUnlink(lockPath);
      }
      if (!(await verifyActiveStaleClaimOwnership(claimPath, ownership))) {
        return false;
      }
      if (!(await unlinkUnchangedPinnedPath(lockPath, current.stats))) {
        // A late holder publication or pathname replacement won the race.
        // The pinned bytes are no longer authority to remove the public name.
        if (await verifyActiveStaleClaimOwnership(claimPath, ownership)) {
          await releaseOwnedLock(claimPath, claim);
          claimRemoved = true;
        }
        return false;
      }
      logger.warn(
        `[file-lock] broke stale lock at ${lockPath} ` +
        `(${current.holder ? `dead/reused pid ${current.holder.pid}` : 'empty/invalid holder'}, age ${current.ageMs}ms)`,
      );
    }
    // If the public path is absent or names a newer inode, a previous owner
    // completed the destructive step and crashed before cleanup. Removing the
    // generation-scoped claim is the replay operation.
    if (!(await verifyActiveStaleClaimOwnership(claimPath, ownership))) {
      return false;
    }
    await releaseOwnedLock(claimPath, claim);
    claimRemoved = true;
    return true;
  } finally {
    // Only the elected live epoch may remove the claim. If claim cleanup
    // failed, keep owner history so another process can take over after this
    // process dies rather than allowing two concurrent breakers.
    if (claimRemoved) await cleanStaleClaimOwnership(claimPath, ownership);
    else {
      try { await ownership.handle.close(); } catch { /* tolerate */ }
      // This owner is returning synchronously and cannot later resume an
      // unlink. Withdraw its epoch so the same process does not look like a
      // permanently-live crashed breaker after a transient I/O error.
      try { await releaseOwnedLock(ownership.ownerPath, ownership.owned); } catch { /* tolerate */ }
      try { await releaseOwnedLock(ownership.candidatePath, ownership.owned); } catch { /* tolerate */ }
    }
  }
}

function resumeStaleBreakSync(
  lockPath: string,
  claimPath: string,
  observed: import('node:fs').Stats,
  claimWasCreated: boolean,
  minStaleAgeMs: number,
): boolean {
  const ownership = tryAcquireStaleClaimOwnershipSync(claimPath, claimWasCreated, minStaleAgeMs);
  if (!ownership) return false;
  let claimRemoved = false;
  try {
    fileLockTestHooks?.beforeStaleClaimLstatSync?.(claimPath);
    let claim: import('node:fs').Stats;
    try {
      claim = lstatSync(claimPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        claimRemoved = true;
        return false;
      }
      throw error;
    }
    if (!claim.isFile() || claim.isSymbolicLink()) {
      throw new Error('file-lock stale-claim is not a regular file');
    }
    if (!sameInode(claim, observed)) {
      if (verifyActiveStaleClaimOwnershipSync(claimPath, ownership)) {
        releaseOwnedLockSync(claimPath, claim);
        claimRemoved = true;
      }
      return false;
    }

    let current: PinnedHolderObservation | undefined;
    let publicPathMissing = false;
    try {
      current = readPinnedHolderSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (verifyActiveStaleClaimOwnershipSync(claimPath, ownership)) {
          try {
            releaseOwnedLockSync(claimPath, claim);
            claimRemoved = true;
          } catch { /* preserve original error */ }
        }
        throw error;
      }
      publicPathMissing = true;
    }
    if (!current && !publicPathMissing) {
      if (verifyActiveStaleClaimOwnershipSync(claimPath, ownership)) {
        releaseOwnedLockSync(claimPath, claim);
        claimRemoved = true;
      }
      return false;
    }
    if (current && sameInode(current.stats, observed)) {
      const staleAge = current.holder
        ? minStaleAgeMs
        : Math.max(minStaleAgeMs, MIN_INVALID_HOLDER_STALE_AGE_MS);
      const stillBreakable = current.ageMs >= staleAge &&
        (!current.holder || !isHolderAliveSync(current.holder));
      if (!stillBreakable) {
        if (verifyActiveStaleClaimOwnershipSync(claimPath, ownership)) {
          releaseOwnedLockSync(claimPath, claim);
          claimRemoved = true;
        }
        return false;
      }
      fileLockTestHooks?.beforeStalePublicLockUnlinkSync?.(lockPath);
      if (!verifyActiveStaleClaimOwnershipSync(claimPath, ownership)) {
        return false;
      }
      if (!unlinkUnchangedPinnedPathSync(lockPath, current.stats)) {
        if (verifyActiveStaleClaimOwnershipSync(claimPath, ownership)) {
          releaseOwnedLockSync(claimPath, claim);
          claimRemoved = true;
        }
        return false;
      }
      logger.warn(
        `[file-lock] broke stale lock at ${lockPath} ` +
        `(${current.holder ? `dead/reused pid ${current.holder.pid}` : 'empty/invalid holder'}, age ${current.ageMs}ms)`,
      );
    }
    if (!verifyActiveStaleClaimOwnershipSync(claimPath, ownership)) {
      return false;
    }
    releaseOwnedLockSync(claimPath, claim);
    claimRemoved = true;
    return true;
  } finally {
    if (claimRemoved) cleanStaleClaimOwnershipSync(claimPath, ownership);
    else {
      try { closeSync(ownership.fd); } catch { /* tolerate */ }
      try { releaseOwnedLockSync(ownership.ownerPath, ownership.owned); } catch { /* tolerate */ }
      try { releaseOwnedLockSync(ownership.candidatePath, ownership.owned); } catch { /* tolerate */ }
    }
  }
}

/**
 * Thrown ONLY when the lock could not be acquired within `maxWaitMs` — i.e.
 * somebody else holds it. Every other failure (EACCES/ENOSPC from `open`, a
 * failed holder write, an unreadable holder file, a stale-claim `link` error)
 * propagates as its original error.
 *
 * ⚠️ WHY A TYPE AND NOT A MESSAGE MATCH. Callers need to tell "busy, retry later"
 * apart from "the disk is full", and `acquired === false` cannot: it only proves
 * the callback never ran, which is equally true for all the pre-callback failures
 * above. `botmux update` was reporting every one of them as "another update is
 * already running" — hiding a real fault behind a benign message.
 *
 * The message text is DELIBERATELY UNCHANGED: several call sites still match it as
 * a string (`workflows/v3/host.ts`, `daemon.ts`, `services/session-store.ts`, …),
 * so altering it would silently break their handling. New code should test
 * `instanceof FileLockTimeoutError` (or `code === 'FILE_LOCK_TIMEOUT'`), which the
 * async and sync variants raise identically.
 */
export class FileLockTimeoutError extends Error {
  readonly code = 'FILE_LOCK_TIMEOUT';
  constructor(
    readonly lockPath: string,
    readonly holderPid: number | undefined,
    readonly lockAgeMs: number,
  ) {
    super(
      `file-lock timeout waiting for ${lockPath} ` +
      `(held by pid ${holderPid || '?'}, age ${Math.round(lockAgeMs)}ms)`,
    );
    this.name = 'FileLockTimeoutError';
  }
}

export interface FileLockOptions {
  /** Cancel asynchronous acquisition, leaving unrelated holders intact. */
  signal?: AbortSignal;
  /** Max time to wait for the lock before throwing (default MAX_WAIT_MS). */
  maxWaitMs?: number;
  /** Min lock age before a dead-PID lock is stale-breakable (default MIN_STALE_AGE_MS). */
  minStaleAgeMs?: number;
}

async function unlinkIfSameInode(
  path: string,
  expected: Pick<import('node:fs').Stats, 'dev' | 'ino'>,
): Promise<void> {
  try {
    const current = await fsp.lstat(path);
    if (sameInode(current, expected)) {
      await fsp.unlink(path);
    }
  } catch { /* tolerate ENOENT / races */ }
}

function unlinkIfSameInodeSync(
  path: string,
  expected: Pick<import('node:fs').Stats, 'dev' | 'ino'>,
): void {
  try {
    const current = lstatSync(path);
    if (sameInode(current, expected)) {
      unlinkSync(path);
    }
  } catch { /* tolerate ENOENT / races */ }
}

export async function withFileLock<T>(
  targetPath: string,
  fn: (lease: FileLockLease) => Promise<T>,
  opts: FileLockOptions = {},
): Promise<T> {
  const maxWaitMs = opts.maxWaitMs ?? MAX_WAIT_MS;
  const minStaleAgeMs = opts.minStaleAgeMs ?? MIN_STALE_AGE_MS;
  const lockPath = targetPath + '.lock';
  const start = Date.now();
  let transientRetries = 0;
  let staleBreaks = 0;
  const retryTransient = async (holderPid: number | undefined, ageMs: number): Promise<void> => {
    transientRetries++;
    const elapsedMs = Date.now() - start;
    if (elapsedMs >= maxWaitMs) {
      throw new FileLockTimeoutError(lockPath, holderPid, ageMs);
    }
    if (transientRetries >= 2) {
      const remainingMs = maxWaitMs - elapsedMs;
      const backoffMs = Math.min(remainingMs, Math.min(RETRY_BASE_MS, transientRetries * 2));
      await sleepForLockRetry(backoffMs, opts.signal);
    }
  };
  // Resolve the (potentially ps-backed on non-Linux) birth identity before
  // publishing an empty O_EXCL inode. The cached payload makes open→write a
  // tiny synchronous step rather than a seconds-long stale-break window.
  const holderPayload = currentLockHolderPayload();
  while (true) {
    opts.signal?.throwIfAborted();
    let fh: import('node:fs/promises').FileHandle | undefined;
    try {
      fh = await fsp.open(lockPath, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (fh) {
      let owned: import('node:fs').Stats | undefined;
      try {
        // Pin the inode before writing so a write failure (ENOSPC/EIO) always
        // cleans up the newly created empty/partial lock file.
        owned = fstatSync(fh.fd);
        fileLockTestHooks?.beforeLockHolderWrite?.(lockPath);
        // Synchronous fd write avoids yielding with a publicly-visible empty
        // lock between O_EXCL creation and holder publication.
        writeFileSync(fh.fd, holderPayload);
      } catch (writeErr) {
        try { await fh.close(); } catch { /* tolerate */ }
        if (owned) {
          try { await releaseOwnedLock(lockPath, owned); } catch { /* tolerate */ }
        }
        throw writeErr;
      }
      let released = false;
      try {
        opts.signal?.throwIfAborted();
        return await fn({
          lendToChild: pid => {
            if (released) throw new Error('Cannot lend released file lock');
            writeChildLockHolder(fh.fd, pid);
          },
        });
      } finally {
        released = true;
        try { if (owned) await releaseOwnedLock(lockPath, owned); } catch { /* tolerate */ }
        try { await fh.close(); } catch { /* tolerate */ }
      }
    }

    // EEXIST from open: someone holds the lock. Callback exceptions never
    // reach this branch, even when user code happens to use the same code.
    let holder: LockHolder | undefined;
    let lockAgeMs = Infinity;
    let observed: import('node:fs').Stats | undefined;
    let transientReadFailure = false;
    try {
      const observedHandle = await fsp.open(lockPath, OPEN_READ_FLAGS);
      try {
        const before = await observedHandle.stat();
        if (!before.isFile()) throw nonRegularFileError();
        if (fileLockTestHooks?.afterObservedLockFirstStat) {
          await fileLockTestHooks.afterObservedLockFirstStat(lockPath);
        }
        const readResult = await readBoundedRegularHandle(observedHandle, before.size);
        const after = await observedHandle.stat();
        if (!after.isFile()) throw nonRegularFileError();
        if (!sameInode(before, after) || before.size !== after.size ||
            before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
          transientReadFailure = true;
        } else {
          observed = after;
          holder = readResult.oversized || readResult.text === undefined
            ? undefined
            : parseLockHolder(readResult.text);
          lockAgeMs = Date.now() - after.mtimeMs;
        }
      } finally {
        await observedHandle.close();
      }
    } catch (re: any) {
      if (re.code === 'ENOENT') {
        transientReadFailure = true; // released between EEXIST and read
      } else {
        throw re;
      }
    }
    if (transientReadFailure || !observed) {
      await retryTransient(holder?.pid, lockAgeMs);
      continue;
    }

    const staleAge = holder
      ? minStaleAgeMs
      : Math.max(minStaleAgeMs, MIN_INVALID_HOLDER_STALE_AGE_MS);
    const breakable = lockAgeMs >= staleAge &&
      (!holder || !(await isHolderAlive(holder)));
    if (breakable) {
      opts.signal?.throwIfAborted();
      let preLink: import('node:fs').Stats;
      try {
        preLink = await fsp.lstat(lockPath);
      } catch (preLinkErr: any) {
        if (preLinkErr.code === 'ENOENT') {
          await retryTransient(holder?.pid, lockAgeMs);
          continue;
        }
        throw preLinkErr;
      }
      if (!preLink.isFile() || preLink.isSymbolicLink()) {
        throw nonRegularFileError();
      }
      if (!sameInode(preLink, observed)) {
        await retryTransient(holder?.pid, lockAgeMs);
        continue;
      }

      const stalePath = staleClaimPathFor(lockPath, observed);
      if (fileLockTestHooks?.beforeStaleClaimLink) {
        await fileLockTestHooks.beforeStaleClaimLink(lockPath, stalePath);
      }
      let claimWasCreated = false;
      try {
        await fsp.link(lockPath, stalePath);
        claimWasCreated = true;
      } catch (claimErr: any) {
        if (claimErr.code === 'ENOENT') {
          await retryTransient(holder?.pid, lockAgeMs);
          continue;
        }
        if (claimErr.code !== 'EEXIST') throw claimErr;
      }
      if (claimWasCreated) {
        let linkedClaim: import('node:fs').Stats | undefined;
        try {
          linkedClaim = await fsp.lstat(stalePath);
        } catch (postLinkErr: any) {
          if (postLinkErr.code !== 'ENOENT') throw postLinkErr;
        }
        if (!linkedClaim) {
          await retryTransient(holder?.pid, lockAgeMs);
          continue;
        }
        if (!linkedClaim.isFile() || linkedClaim.isSymbolicLink() ||
            !sameInode(linkedClaim, observed)) {
          await unlinkIfSameInode(stalePath, linkedClaim);
          await retryTransient(holder?.pid, lockAgeMs);
          continue;
        }
      }
      if (await resumeStaleBreak(
        lockPath,
        stalePath,
        observed,
        claimWasCreated,
        minStaleAgeMs,
      )) {
        staleBreaks++;
        const elapsedMs = Date.now() - start;
        if (elapsedMs >= maxWaitMs && (maxWaitMs > 0 || staleBreaks > 1)) {
          throw new FileLockTimeoutError(lockPath, holder?.pid, lockAgeMs);
        }
        if (staleBreaks > 1 && maxWaitMs > 0) {
          const remainingMs = maxWaitMs - elapsedMs;
          const backoffMs = Math.min(remainingMs, Math.min(RETRY_BASE_MS, staleBreaks * 2));
          await sleepForLockRetry(backoffMs, opts.signal);
        }
        continue;
      }
    }

    const elapsedMs = Date.now() - start;
    if (elapsedMs >= maxWaitMs) {
      throw new FileLockTimeoutError(lockPath, holder?.pid, lockAgeMs);
    }
    transientRetries = 0;
    const remainingMs = maxWaitMs - elapsedMs;
    await sleepForLockRetry(
      Math.min(remainingMs, RETRY_BASE_MS + Math.random() * RETRY_BASE_MS),
      opts.signal,
    );
  }
}

export interface FileLockSyncLease {
  /** Idempotent. Releases the pathname only when it still belongs to this lease. */
  release(): void;
}

/** Acquire the synchronous lock without tying its lifetime to one callback.
 * Callers that hold it across a larger synchronous transaction MUST release in
 * a finally block. Like withFileLockSync, this API is deliberately non-reentrant. */
export function acquireFileLockSync(
  targetPath: string,
  opts: FileLockOptions = {},
): FileLockSyncLease {
  const maxWaitMs = opts.maxWaitMs ?? MAX_WAIT_MS;
  const minStaleAgeMs = opts.minStaleAgeMs ?? MIN_STALE_AGE_MS;
  const lockPath = targetPath + '.lock';
  const start = Date.now();
  let transientRetries = 0;
  let staleBreaks = 0;
  const retryTransientSync = (holderPid: number | undefined, ageMs: number): void => {
    transientRetries++;
    const elapsedMs = Date.now() - start;
    if (elapsedMs >= maxWaitMs) {
      throw new FileLockTimeoutError(lockPath, holderPid, ageMs);
    }
    if (transientRetries >= 2) {
      const remainingMs = maxWaitMs - elapsedMs;
      const backoffMs = Math.min(remainingMs, Math.min(RETRY_BASE_MS, transientRetries * 2));
      sleepSync(backoffMs);
    }
  };
  const holderPayload = currentLockHolderPayload();
  while (true) {
    let fd: number | null = null;
    try {
      fd = openSync(lockPath, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (fd !== null) {
      const ownedFd = fd;
      let owned: import('node:fs').Stats | undefined;
      try {
        owned = fstatSync(ownedFd);
        fileLockTestHooks?.beforeLockHolderWriteSync?.(lockPath);
        writeFileSync(ownedFd, holderPayload);
      } catch (writeError) {
        try { closeSync(ownedFd); } catch { /* tolerate */ }
        if (owned) {
          try { releaseOwnedLockSync(lockPath, owned); } catch { /* tolerate */ }
        }
        throw writeError;
      }
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          try { if (owned) releaseOwnedLockSync(lockPath, owned); } catch { /* tolerate */ }
          try { closeSync(ownedFd); } catch { /* tolerate */ }
        },
      };
    }

    let holder: LockHolder | undefined;
    let lockAgeMs = Infinity;
    let observed: import('node:fs').Stats | undefined;
    let transientReadFailure = false;
    try {
      const observedFd = openSync(lockPath, OPEN_READ_FLAGS);
      try {
        const before = fstatSync(observedFd);
        if (!before.isFile()) throw nonRegularFileError();
        fileLockTestHooks?.afterObservedLockFirstStatSync?.(lockPath);
        const readResult = readBoundedRegularFd(observedFd, before.size);
        const after = fstatSync(observedFd);
        if (!after.isFile()) throw nonRegularFileError();
        if (!sameInode(before, after) || before.size !== after.size ||
            before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
          transientReadFailure = true;
        } else {
          observed = after;
          holder = readResult.oversized || readResult.text === undefined
            ? undefined
            : parseLockHolder(readResult.text);
          lockAgeMs = Date.now() - after.mtimeMs;
        }
      } finally {
        closeSync(observedFd);
      }
    } catch (re: any) {
      if (re.code === 'ENOENT') {
        transientReadFailure = true;
      } else {
        throw re;
      }
    }
    if (transientReadFailure || !observed) {
      retryTransientSync(holder?.pid, lockAgeMs);
      continue;
    }

    const staleAge = holder
      ? minStaleAgeMs
      : Math.max(minStaleAgeMs, MIN_INVALID_HOLDER_STALE_AGE_MS);
    const breakable = lockAgeMs >= staleAge &&
      (!holder || !isHolderAliveSync(holder));
    if (breakable) {
      let preLink: import('node:fs').Stats;
      try {
        preLink = lstatSync(lockPath);
      } catch (preLinkErr: any) {
        if (preLinkErr.code === 'ENOENT') {
          retryTransientSync(holder?.pid, lockAgeMs);
          continue;
        }
        throw preLinkErr;
      }
      if (!preLink.isFile() || preLink.isSymbolicLink()) {
        throw nonRegularFileError();
      }
      if (!sameInode(preLink, observed)) {
        retryTransientSync(holder?.pid, lockAgeMs);
        continue;
      }

      const stalePath = staleClaimPathFor(lockPath, observed);
      fileLockTestHooks?.beforeStaleClaimLinkSync?.(lockPath, stalePath);
      let claimWasCreated = false;
      try {
        linkSync(lockPath, stalePath);
        claimWasCreated = true;
      } catch (claimErr: any) {
        if (claimErr.code === 'ENOENT') {
          retryTransientSync(holder?.pid, lockAgeMs);
          continue;
        }
        if (claimErr.code !== 'EEXIST') throw claimErr;
      }
      if (claimWasCreated) {
        let linkedClaim: import('node:fs').Stats | undefined;
        try {
          linkedClaim = lstatSync(stalePath);
        } catch (postLinkErr: any) {
          if (postLinkErr.code !== 'ENOENT') throw postLinkErr;
        }
        if (!linkedClaim) {
          retryTransientSync(holder?.pid, lockAgeMs);
          continue;
        }
        if (!linkedClaim.isFile() || linkedClaim.isSymbolicLink() ||
            !sameInode(linkedClaim, observed)) {
          unlinkIfSameInodeSync(stalePath, linkedClaim);
          retryTransientSync(holder?.pid, lockAgeMs);
          continue;
        }
      }
      if (resumeStaleBreakSync(
        lockPath,
        stalePath,
        observed,
        claimWasCreated,
        minStaleAgeMs,
      )) {
        staleBreaks++;
        const elapsedMs = Date.now() - start;
        if (elapsedMs >= maxWaitMs && (maxWaitMs > 0 || staleBreaks > 1)) {
          throw new FileLockTimeoutError(lockPath, holder?.pid, lockAgeMs);
        }
        if (staleBreaks > 1 && maxWaitMs > 0) {
          const remainingMs = maxWaitMs - elapsedMs;
          const backoffMs = Math.min(remainingMs, Math.min(RETRY_BASE_MS, staleBreaks * 2));
          sleepSync(backoffMs);
        }
        continue;
      }
    }

    const elapsedMs = Date.now() - start;
    if (elapsedMs >= maxWaitMs) {
      throw new FileLockTimeoutError(lockPath, holder?.pid, lockAgeMs);
    }
    transientRetries = 0;
    const remainingMs = maxWaitMs - elapsedMs;
    sleepSync(Math.min(remainingMs, RETRY_BASE_MS + Math.random() * RETRY_BASE_MS));
  }
}

export function withFileLockSync<T>(
  targetPath: string,
  fn: () => T,
  opts: FileLockOptions = {},
): T {
  const lease = acquireFileLockSync(targetPath, opts);
  try {
    return fn();
  } finally {
    lease.release();
  }
}
