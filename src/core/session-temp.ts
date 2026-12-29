import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { chmod, lstat, readdir, rm } from 'node:fs/promises';
import type { ChildProcess } from 'node:child_process';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { readSessionTempConfig } from '../global-config.js';
import { mountsAtOrUnder } from '../utils/mounts.js';
import {
  defaultSessionTempCacheRoot,
  ensureCustomSessionTmpRoot,
  hasSessionTmpRootMarker,
  normalizeSessionTmpRoot,
  resolveSessionTmpRoot,
  sessionTmpRootInsideBotmuxHome,
} from './session-temp-config.js';

const SAFE_SESSION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function sessionTempSegment(sessionId: string): string {
  if (SAFE_SESSION_SEGMENT.test(sessionId) && sessionId !== '.' && sessionId !== '..') {
    return sessionId;
  }
  return `sha256-${createHash('sha256').update(sessionId).digest('hex')}`;
}

let workerSessionTempRoot: string | undefined;

/** A worker serves exactly one logical session. Its daemon-pinned backing root
 * is trusted init data, not child env, and survives later global config edits. */
export function setWorkerSessionTempRoot(root: string | undefined): void {
  if (root === undefined) {
    workerSessionTempRoot = undefined;
    return;
  }
  const normalized = normalizeSessionTmpRoot(root);
  if (!normalized) throw new Error('invalid session root pinned by daemon');
  workerSessionTempRoot = resolveSessionTmpRoot(normalized);
}

export function sessionTempCacheRoot(): string {
  return sessionTempLocation().cacheRoot;
}

interface SessionTempLocation {
  cacheRoot: string;
  root: string;
  /** A non-default override must already exist; the legacy default may be created. */
  custom: boolean;
}

/** Read the setting once per operation so a hot config flip cannot pair one
 * root's alias with another root's validation or live-probe spellings. */
function sessionTempLocation(settings?: ReturnType<typeof readSessionTempConfig>): SessionTempLocation {
  const configured = workerSessionTempRoot ?? (settings ?? readSessionTempConfig()).sessionTmpRoot;
  const fallback = defaultSessionTempCacheRoot();
  const cacheRoot = configured ? resolveSessionTmpRoot(configured) : fallback;
  const custom = !!configured && resolve(cacheRoot) !== resolve(fallback);
  if (custom && resolve(cacheRoot) === parse(resolve(cacheRoot)).root) {
    throw new Error('sessionTmpRoot must not be a filesystem root');
  }
  if (custom && sessionTmpRootInsideBotmuxHome(cacheRoot)) {
    throw new Error(`sessionTmpRoot must stay outside BOTMUX_HOME: ${cacheRoot}`);
  }
  return {
    cacheRoot,
    root: sessionTempRoot(cacheRoot),
    custom,
  };
}

/**
 * uid-wide hub that holds one short alias per cache root: `/tmp/bm<uid>`.
 *
 * Private (0700) because it is shared by every cache root the same uid uses
 * (one per HOME, see {@link sessionTempRoot}) and names them in the clear:
 * another user who could list it would learn which HOMEs this uid serves, and
 * could pre-create an alias name to redirect a session into their own tree.
 */
function sessionTempHub(): string | undefined {
  if (!process.getuid) return undefined;
  return join('/tmp', `bm${process.getuid()}`);
}

/**
 * Short lexical path for one cache root: `<hub>/<8-hex of the cache path>`.
 *
 * Without a uid there is no shared /tmp to be careful about, so the cache root
 * itself is used and no alias exists.
 */
function sessionTempRoot(cacheRoot: string = sessionTempCacheRoot()): string {
  const hub = sessionTempHub();
  if (!hub) return cacheRoot;
  return join(hub, createHash('sha256').update(resolve(cacheRoot)).digest('hex').slice(0, 8));
}

/**
 * Make `/tmp/bm<uid>` exist and be private to this uid.
 *
 * WRITERS OTHER THAN THIS FUNCTION CREATE IT TOO. The identity wrapper
 * (`renderIdentityWrapper`, cli-identity.ts) `mkdir -p`s a per-person HOME that
 * lexically passes through this hub, and `mkdir -p -m` applies the mode to the
 * LAST component only: with the usual umask 022 every intermediate level lands
 * 0755 — including this hub — before any daemon code has run since the last
 * /tmp wipe. So "it exists but is not 0700" is an EXPECTED state that this
 * function repairs, not evidence of tampering: the hub is ours, nobody else can
 * write into a 0700-only-ours path for long, and the entry mode carries no
 * secrets (the alias it holds does). Only the three facts that would mean
 * someone else owns the path stay fatal — see below.
 */
function ensureSessionTempHub(hub: string): void {
  const uid = process.getuid!();
  try { mkdirSync(hub, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const entry = lstatSync(hub);
  // Someone else's directory, or a symlink to one: fail closed rather than
  // chmod a path we do not own (and rather than write aliases through a link).
  if (!entry.isDirectory() || entry.isSymbolicLink() || entry.uid !== uid) {
    throw new Error(`session temp alias parent is not a private owned directory: ${hub}`);
  }
  // Widened by the wrapper's `mkdir -p`: ours to tighten back down.
  if ((entry.mode & 0o777) !== 0o700) chmodSync(hub, 0o700);
}

/**
 * Create the short alias for this cache root if it is missing, and check that
 * whatever is there points at the cache root.
 *
 * A REAL DIRECTORY where the alias belongs means the wrapper got there first:
 * its `mkdir -p` crossed this name while creating a per-person HOME, so the
 * subtree under it was created in `/tmp` rather than in the cache tree. That
 * defeats the reason for the alias — on the Linux hosts this targets `/tmp` is
 * tmpfs, and agent turns clone repositories and build dependency trees of many
 * GiB — so the subtree has to move to the cache root before the alias is put in
 * place over its name.
 *
 * Everything under such a directory was created by our own wrapper moments ago:
 * nothing is executing from it yet (the exec that would have created it did not
 * get this far, and a session that finished would have had its scratch retired),
 * and `ensureSessionTempDir` recreates whatever a caller then asks for. So this
 * renames the contents away rather than failing or silently leaving them on
 * tmpfs.
 */
function ensureSessionTempAlias(alias: string, cache: string): void {
  const uid = process.getuid!();
  const target = resolve(cache);
  // Two processes can race here on their first boot: one creates the link while
  // the other is still deciding what the entry is. Re-observe instead of
  // failing on the transient ENOENT that a rename/rmdir in between produces.
  for (let attempt = 0; attempt < 5; attempt++) {
    try { symlinkSync(target, alias, 'dir'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    let entry;
    try { entry = lstatSync(alias); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (entry.isSymbolicLink()) {
      // A link that does not name this cache root is a redirect someone else set
      // up: writing sessions through it would put this uid's scratch wherever it
      // points. A broken link we own can be relinked; a link to a DIFFERENT place
      // is not ours to repoint.
      let pointsTo: string | undefined;
      try { pointsTo = readlinkSync(alias); } catch { pointsTo = undefined; }
      if (pointsTo === undefined) continue; // unlinked mid-read: observe again
      if (entry.uid !== uid || pointsTo !== target) {
        throw new Error(`session temp alias does not point to its cache directory: ${alias}`);
      }
      return;
    }
    if (!entry.isDirectory() || entry.uid !== uid) {
      throw new Error(`session temp alias does not point to its cache directory: ${alias}`);
    }
    adoptDirectoryOntoCacheRoot(alias, target);
    return;
  }
  throw new Error(`session temp alias could not be settled: ${alias}`);
}

/**
 * Move a wrapper-created subtree off `/tmp` into the cache root, then link the
 * alias to the cache root.
 *
 * SERIALISED PER HUB. Several processes boot at once (a daemon and the CLIs it
 * spawns, or a test runner's forks) and all of them reach this on their first
 * session; without a lock two of them walk the same `/tmp` tree while the other
 * renames entries out of it, which showed up as ENOENT inside lstat/rename and
 * as entries silently lost. The lock is a `mkdir` — atomic on every filesystem
 * this runs on, and unlike a lock FILE it needs no cleanup contract: a crashed
 * holder's directory is cleared by the next one that notices it is stale.
 */
function adoptDirectoryOntoCacheRoot(alias: string, target: string): void {
  mkdirSync(target, { recursive: true, mode: 0o700 });
  withAdoptionLock(alias, () => {
    // Another process may have finished the whole adoption while we waited.
    const entry = lstatSync(alias);
    if (entry.isSymbolicLink()) return;
    mergeIntoCacheRoot(alias, target);
    try { rmdirSync(alias); } catch { /* not empty (a concurrent writer won): reported below */ }
    // A concurrent first-writer may have linked it (or re-created the directory)
    // between the rmdir and here; EEXIST is not an error, the check follows.
    try { symlinkSync(target, alias, 'dir'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  });
  const link = lstatSync(alias);
  if (!link.isSymbolicLink() || link.uid !== process.getuid!() || readlinkSync(alias) !== target) {
    throw new Error(`session temp alias does not point to its cache directory: ${alias}`);
  }
}

const ADOPTION_LOCK_STALE_MS = 60_000;

/** Run `body` holding an exclusive lock next to the alias. */
function withAdoptionLock(alias: string, body: () => void): void {
  const lock = `${alias}.adopt-lock`;
  const deadline = Date.now() + ADOPTION_LOCK_STALE_MS;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // A holder that died mid-adoption must not wedge every future boot.
      // Its tree is the one under `alias`, so anything older than the window
      // below belongs to a process that is gone (adoption is a local rename or
      // copy, not a network wait).
      let ageMs = 0;
      try { ageMs = Date.now() - lstatSync(lock).mtimeMs; } catch { continue; }
      if (ageMs > ADOPTION_LOCK_STALE_MS) {
        try { rmSync(lock, { recursive: true, force: true }); } catch { /* raced */ }
        continue;
      }
      if (Date.now() > deadline) throw new Error(`session temp alias adoption is locked: ${lock}`);
      // Short spins: the critical section is a handful of renames.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { body(); }
  finally { try { rmSync(lock, { recursive: true, force: true }); } catch { /* best effort */ } }
}

/** Merge every entry under `from` into `to`, recursing where both are dirs. */
function mergeIntoCacheRoot(from: string, to: string): void {
  let names: string[];
  try { names = readdirSync(from); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    const source = join(from, name);
    const destination = join(to, name);
    // `from` can resolve INTO `to` if a concurrent adoption already replaced
    // the alias with a symlink to the cache root while this walk was running:
    // the two names are then the same entry, and "merge source into itself"
    // would delete what it was carrying. Stop instead — the other process has
    // finished the job.
    if (resolve(source) === resolve(destination)) continue;
    if (!existsSync(destination)) {
      moveEntry(source, destination);
      continue;
    }
    // Both names exist. Two directories still have to be merged, or the /tmp
    // side's children are lost with the directory that held them.
    let sourceEntry, destinationEntry;
    try { sourceEntry = lstatSync(source); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (existsSync(destination)) { destinationEntry = lstatSync(destination); } else continue;
    if (sourceEntry.isDirectory() && !sourceEntry.isSymbolicLink()
      && destinationEntry.isDirectory() && !destinationEntry.isSymbolicLink()) {
      // Same hazard one level down: the resolved paths can coincide here too.
      if (resolve(source) === resolve(destination)) continue;
      mergeIntoCacheRoot(source, destination);
      try { rmdirSync(source); } catch { /* raced with a writer; the parent rmdir reports leftovers */ }
      continue;
    }
    // A genuine name collision at the same level (a file, a symlink, or
    // dir-vs-file): the cache copy is the one published paths point at.
    try { rmSync(source, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/**
 * Move one entry to the cache root. `rename` is the fast path and preserves
 * everything, but it cannot cross filesystems — which is exactly the case here
 * on the hosts this targets (`/tmp` is tmpfs, the cache root is disk) — so an
 * EXDEV falls back to copy-then-remove.
 *
 * Deliberately verbose over clever: the source tree is one a wrapper created
 * seconds ago and never executed anything from, so a reflink-less copy costs
 * nothing that matters, and a failure here must not leave the caller believing
 * a tmpfs tree is the session's home.
 */
function moveEntry(from: string, to: string): void {
  try { renameSync(from, to); return; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Gone already: another process adopted it. Nothing left to do.
    if (code === 'ENOENT') return;
    if (code !== 'EXDEV') throw error;
  }
  copyEntry(from, to);
  try { rmSync(from, { recursive: true, force: true }); } catch { /* best effort */ }
}

/**
 * Copy one entry across filesystems, preserving its TYPE.
 *
 * A session scratch is not just files. It is the CLI's TMPDIR, so it holds unix
 * sockets (a listener's `SingletonSocket`, ad-hoc servers) and can hold FIFOs
 * (a tool's named pipe). Neither can be copied as a regular file:
 *
 *  - `copyFileSync` on a FIFO OPENS it and blocks until a writer appears —
 *    measured: `rc=124` after a 12s timeout, with no end in sight. Worse, that
 *    happens inside the adoption lock, so every other first-boot on the host
 *    queues behind it.
 *  - `copyFileSync` on a unix socket throws ENXIO (measured), which used to
 *    abort adoption and leave the real-directory alias in place — so every
 *    later boot hit the same entry and failed again, with no self-healing path.
 *
 * What to do with each is decided by what the thing IS after the move:
 *
 *  - a FIFO is SKIPPED. Recreating one (`mkfifo`) would not restore anything:
 *    a FIFO carries no data outside a live reader/writer pair, and both ends
 *    hold fds on the OLD inode, so a new empty FIFO at the new path has no
 *    peer. The tool that made it re-creates it if it still needs one, exactly
 *    as after a /tmp wipe.
 *  - a socket is SKIPPED for the same reason: its endpoint lives in the kernel
 *    bound to the old path, and the listener rebinds once it notices.
 *  - a device or anything else non-regular is skipped too: opening one to copy
 *    it is exactly the blocking/block-device hazard above.
 *
 * Skipping is the safe direction here because the whole subtree is a scratch
 * tree belonging to processes that are not running (adoption happens at boot,
 * before the session's CLI starts). The one thing that must never happen is
 * blocking inside the adoption lock or failing the adoption — that is what
 * turned a stale entry into a permanently unbootable host.
 */
function copyEntry(from: string, to: string): void {
  const entry = lstatSync(from);
  if (entry.isDirectory()) {
    mkdirSync(to, { mode: entry.mode & 0o777 });
    for (const name of readdirSync(from)) copyEntry(join(from, name), join(to, name));
    return;
  }
  // Symlinks inside a session scratch are the CLI's own (a sandbox view);
  // copy the link, never what it points at.
  if (entry.isSymbolicLink()) {
    try { symlinkSync(readlinkSync(from), to); } catch { /* destination raced in; keep it */ }
    return;
  }
  if (!entry.isFile()) return; // FIFO, socket, device: see above
  copyFileSync(from, to);
  try { chmodSync(to, entry.mode & 0o777); } catch { /* best effort */ }
}

function ensureSessionTempRoot(location: SessionTempLocation = sessionTempLocation()): void {
  // A configured data-disk path is an assertion, not a mkdir request: creating
  // its missing mountpoint would silently put GiB of scratch back on `/`.
  if (location.custom) {
    try { ensureCustomSessionTmpRoot(location.cacheRoot); }
    catch (error) {
      throw new Error(`configured sessionTmpRoot is not an existing private writable directory: ${location.cacheRoot}`, { cause: error });
    }
  }
  // Keep large scratch trees on the cache filesystem, but expose a bounded
  // lexical path to tools. Chrome appends ~40 bytes for its SingletonSocket;
  // shortening only the session/profile segments cannot bound a long HOME.
  const hub = sessionTempHub();
  if (!hub) return;
  ensureSessionTempHub(hub);
  if (!location.custom) mkdirSync(location.cacheRoot, { recursive: true, mode: 0o700 });
  ensureSessionTempAlias(location.root, location.cacheRoot);
}

/**
 * Put the short-alias layout in place: `/tmp/bm<uid>` at 0700 and the per-cache
 * alias pointing at the cache root. Idempotent and cheap; safe to call from
 * anything that is about to name a path inside the scratch.
 *
 * Callers that only COMPUTE a path (rather than create the leaf) still need it:
 * `bytedcliTurnHome` resolves the lexical path through realpath, and with the
 * alias missing the realpath of every existing ancestor stops at the hub — the
 * published HOME would then be the long `/tmp/bm<uid>/<hash>/…` spelling and the
 * executor's `mkdir -p` would be the thing that creates the layout, at umask
 * modes. Creating it first keeps the published path short, disk-backed, and
 * made by this code rather than by a shell.
 *
 * THROWS when the hub is not ours to fix (foreign owner, symlink planted at it).
 * Callers MUST NOT fall back to a lexical `<hub>/...` path: the hub is then a
 * link somebody else controls, and `mkdir -p` follows links — the write would
 * land in their tree. See {@link sessionTempDirWithoutAlias}.
 */
export function ensureSessionTempLayout(): void {
  ensureSessionTempRoot();
}

/**
 * The same path {@link sessionTempDir} would produce, spelled through the cache
 * root instead of the short alias — i.e. never through `/tmp/bm<uid>`.
 *
 * This is the fail-closed fallback for a caller whose alias layout could not be
 * trusted. It trades path length for the guarantee that no component can be a
 * link someone else planted: the backing root is either the user's own cache or
 * the validated sessionTmpRoot, and this fallback never changes that setting.
 */
export function sessionTempDirWithoutAlias(dataDir: string, sessionId: string): string {
  return sessionTempDir(dataDir, sessionId, sessionTempCacheRoot());
}

function sessionTempProfile(dataDir: string, length: number): string {
  return createHash('sha256').update(resolve(dataDir)).digest('hex').slice(0, length);
}

function sessionTempKey(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
}

/** Detect the scratch a pre-configuration session already owns before pinning
 * it. Both current and pre-shortening layouts count; existence is lstat-based
 * through the backing root, never through a replaceable short alias. */
export function sessionTempCacheHasSession(dataDir: string, sessionId: string, cacheRoot: string): boolean {
  const cache = resolveSessionTmpRoot(cacheRoot);
  return existsSync(sessionTempDir(dataDir, sessionId, cache))
    || existsSync(join(cache, sessionTempProfile(dataDir, 16), sessionTempSegment(sessionId)));
}

/** Select once at the daemon boundary; persistence is the caller's job. */
export function sessionTempRootForSession(
  dataDir: string,
  sessionId: string,
  pinnedRoot: string | undefined,
  configuredRoot: string | undefined,
  opts: { preserveMissingPin?: boolean } = {},
): string | undefined {
  const fallback = resolve(defaultSessionTempCacheRoot());
  if (pinnedRoot !== undefined) {
    const normalized = normalizeSessionTmpRoot(pinnedRoot);
    if (!normalized) throw new Error(`Invalid pinned sessionTmpRoot for ${sessionId}`);
    const pinned = resolveSessionTmpRoot(normalized);
    if (opts.preserveMissingPin || sessionTempCacheHasSession(dataDir, sessionId, pinned)) return pinned;
    // Normal close and idle detachment prove that the old tree is gone. The
    // stored pin is then only a historical locator, not a permanent obligation
    // to remount that disk; cold resume follows the current configured root.
    return configuredRoot ? resolveSessionTmpRoot(configuredRoot) : fallback;
  }
  if (!configuredRoot) return undefined;
  return sessionTempCacheHasSession(dataDir, sessionId, fallback)
    ? fallback
    : resolveSessionTmpRoot(configuredRoot);
}

/** Records which SESSION_DATA_DIR a profile belongs to. The profile name is a
 *  one-way hash, so without it another daemon can never tell that a profile's
 *  data dir (and with it every session row that could resume into it) is gone. */
const PROFILE_DATA_DIR_MARKER = '.data-dir';

/**
 * Stable scratch path owned by one logical session. It lives in the user's
 * cache tree, keyed by SESSION_DATA_DIR, through a short private /tmp alias:
 * production Linux hosts commonly mount /tmp as tmpfs, while agent turns clone
 * repositories and build dependency trees that can be many GiB.
 *
 * The path becomes the CLI's TMPDIR, and tools create Unix sockets under it
 * (Python multiprocessing, ad-hoc servers, …). AF_UNIX paths are capped at
 * 104 bytes on macOS (108 on Linux), so both segments are short hashes: a raw
 * UUID session id here left too little room for any socket name.
 */
export function sessionTempDir(dataDir: string, sessionId: string, root: string = sessionTempRoot()): string {
  // Keep scratch outside BOTMUX_HOME. Core-only sandboxes deliberately freeze
  // that whole authority root, so placing temp under ~/.botmux would either be
  // denied or require a dangerous writable carve-out beside credentials.
  return join(root, sessionTempProfile(dataDir, 8), sessionTempKey(sessionId));
}

/** Create and validate the session scratch directory before exposing it. */
export function ensureSessionTempDir(dataDir: string, sessionId: string, root?: string): string {
  let path: string;
  if (root === undefined) {
    const location = sessionTempLocation();
    ensureSessionTempRoot(location);
    path = sessionTempDir(dataDir, sessionId, location.root);
  } else {
    const location = sessionTempLocation();
    if (root === location.root) ensureSessionTempRoot(location);
    path = sessionTempDir(dataDir, sessionId, root);
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return withSessionTempClaimLock(path, () => {
    let existed = true;
    try {
      const existing = lstatSync(path);
      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        throw new Error(`session temp path is not a real directory: ${path}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      existed = false;
    }
    if (existed) {
      // Fresh mtime = "just claimed": the orphan sweep's grace window then covers
      // a resume that lands after the sweep read the store.
      try { const now = new Date(); utimesSync(path, now, now); } catch { /* best-effort */ }
    } else {
      try { mkdirSync(path, { recursive: true, mode: 0o700 }); }
      catch (error) {
        // The sweep may rmdir an empty profile between our parent and leaf mkdir.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        mkdirSync(path, { recursive: true, mode: 0o700 });
      }
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`session temp path is not a real directory: ${path}`);
      }
    }
    writeProfileDataDirMarker(dirname(path), dataDir);
    return path;
  });
}

function writeProfileDataDirMarker(profileDir: string, dataDir: string): void {
  const marker = join(profileDir, PROFILE_DATA_DIR_MARKER);
  if (existsSync(marker)) return;
  try { writeFileSync(marker, `${resolve(dataDir)}\n`, { mode: 0o600, flag: 'wx' }); }
  catch { /* best-effort: a concurrent writer won; without a marker only emptiness is decidable */ }
}

function sessionTempRetentionLocations(
  settings: ReturnType<typeof readSessionTempConfig>,
  pinnedRoot?: string,
): SessionTempLocation[] {
  const current = sessionTempLocation(settings);
  const fallback = resolve(defaultSessionTempCacheRoot());
  const locations: SessionTempLocation[] = [];
  const seen = new Set<string>();
  const candidates = [pinnedRoot, current.cacheRoot, ...(settings.sessionTmpRootHistory ?? []), fallback];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const normalized = normalizeSessionTmpRoot(candidate);
    if (!normalized) {
      if (candidate === pinnedRoot) throw new Error(`Invalid pinned sessionTmpRoot: ${candidate}`);
      continue;
    }
    const cacheRoot = resolveSessionTmpRoot(normalized);
    const custom = cacheRoot !== fallback;
    if (custom && (cacheRoot === parse(cacheRoot).root || sessionTmpRootInsideBotmuxHome(cacheRoot))) {
      if (candidate === pinnedRoot || candidate === current.cacheRoot) throw new Error(`Unsafe sessionTmpRoot: ${cacheRoot}`);
      continue;
    }
    if (seen.has(cacheRoot)) continue;
    seen.add(cacheRoot);
    // Old custom roots are never created by cleanup/sweep and require proof of
    // dedication. The current root is prepared by its caller before this list.
    if (custom && !hasSessionTmpRootMarker(cacheRoot)) continue;
    locations.push({ cacheRoot, root: sessionTempRoot(cacheRoot), custom });
  }
  return locations;
}

/** Best-effort caller decides when the logical session is durably closed. Both
 * the selected root and the historical default are reclaimed after a switch.
 *
 * `beforeRetire` is re-invoked inside each path's claim lock immediately before
 * the rename, for EVERY root/layout the fan-out visits. A close cleanup awaits
 * each root's whole-tree removal before moving to the next one, so a resume can
 * rotate the pin to a later root (e.g. A → B) and create a fresh tree there in
 * the middle of the fan-out. The one-shot gate in the caller is not enough: the
 * ownership predicate must be re-evaluated per path so that later roots refuse
 * to retire the resumed generation's tree. Returning false aborts that path. */
export async function cleanupSessionTempDir(
  dataDir: string,
  sessionId: string,
  pinnedRoot?: string,
  options: { beforeRetire?: (heartbeat: () => void) => boolean | Promise<boolean> } = {},
): Promise<void> {
  const locations = sessionTempRetentionLocations(readSessionTempConfig(), pinnedRoot);
  const cacheRoots = locations.map(location => location.cacheRoot);
  const caches: string[] = [];
  const errors: unknown[] = [];
  for (const candidate of cacheRoots) {
    try {
      const cache = realpathSync(candidate);
      if (!caches.includes(cache)) caches.push(cache);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(error);
    }
  }
  for (const cache of caches) {
    // A short alias can be replaced while asynchronous removal is in progress.
    // Delete through the fixed backing path, including the pre-shortening layout.
    for (const path of [
      sessionTempDir(dataDir, sessionId, cache),
      join(cache, sessionTempProfile(dataDir, 16), sessionTempSegment(sessionId)),
    ]) {
      try { await retireSessionTempPath(path, options.beforeRetire); }
      catch (error) { errors.push(error); }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'session temp cleanup failed');
}

const SESSION_TEMP_WALK_YIELD_EVERY = 64;
const SESSION_TEMP_WALK_HEARTBEAT_EVERY = 256;

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function hasMountAtOrUnder(mounts: readonly string[], path: string): boolean {
  if (mounts.length === 0) return false;
  const prefix = path.endsWith('/') ? path : `${path}/`;
  return mounts.some(mp => mp === path || mp.startsWith(prefix));
}

/** Repair only a tree already selected for deletion. Never follow a symlink
 * into an external tree and never cross a filesystem boundary; read-only
 * snapshot fixtures otherwise survive rm as EACCES/EPERM forever on non-root hosts. */
async function makeSessionTempTreeWritable(path: string): Promise<void> {
  let rootEntry;
  try { rootEntry = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (rootEntry.isSymbolicLink()) return;
  const rootDev = rootEntry.dev;
  await chmod(path, (rootEntry.mode & 0o7777) | 0o700);
  if (!rootEntry.isDirectory()) return;
  const stack: string[] = [path];
  let opsSinceYield = 1;
  while (stack.length > 0) {
    const current = stack.pop()!;
    let names: string[];
    try { names = await readdir(current); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    if (++opsSinceYield >= SESSION_TEMP_WALK_YIELD_EVERY) {
      opsSinceYield = 0;
      await yieldToEventLoop();
    }
    for (const name of names) {
      const child = join(current, name);
      let entry;
      try { entry = await lstat(child); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      if (entry.isSymbolicLink()) continue;
      if (entry.dev !== rootDev) {
        throw Object.assign(new Error(`session temp tree crosses filesystem boundary during permission repair: ${child}`), { code: 'EBUSY' });
      }
      await chmod(child, (entry.mode & 0o7777) | 0o700);
      if (++opsSinceYield >= SESSION_TEMP_WALK_YIELD_EVERY) {
        opsSinceYield = 0;
        await yieldToEventLoop();
      }
      if (entry.isDirectory()) stack.push(child);
    }
  }
}

function assertSessionTempTreeUnmounted(path: string): void {
  const mounts = mountsAtOrUnder(path);
  if (mounts === null || mounts.length > 0) {
    throw Object.assign(new Error(`session temp tree is mounted or mount state is unknown: ${path}`), { code: 'EBUSY' });
  }
}

async function removeSessionTempTree(path: string): Promise<void> {
  assertSessionTempTreeUnmounted(path);
  try { await rm(path, { recursive: true, force: true }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM') throw error;
    await makeSessionTempTreeWritable(path);
    assertSessionTempTreeUnmounted(path);
    await rm(path, { recursive: true, force: true });
  }
}

const SESSION_TEMP_CLAIM_LOCK_STALE_MS = 5 * 60_000;
const SESSION_TEMP_CLAIM_RECLAIM_STALE_MS = 30_000;
const SESSION_TEMP_CLAIM_OWNER_FILE = 'owner';
const CLAIM_OWNER_PID_PATTERN = /^(\d+)-[0-9a-f]{24}$/;

function isClaimPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function readClaimOwner(ownerFile: string): string | undefined {
  try { return readFileSync(ownerFile, 'utf8').trim(); } catch { return undefined; }
}

function isClaimLockStale(
  lock: string,
  nowMs: number,
  staleMs: number = SESSION_TEMP_CLAIM_LOCK_STALE_MS,
): boolean {
  let stat;
  try { stat = lstatSync(lock); } catch { return false; }
  // Preserve symlinks / non-directories fail-closed; never delete them.
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  const ageMs = nowMs - stat.mtimeMs;
  if (ageMs > staleMs) return true;
  const owner = readClaimOwner(join(lock, SESSION_TEMP_CLAIM_OWNER_FILE));
  if (!owner) return false;
  const match = CLAIM_OWNER_PID_PATTERN.exec(owner);
  if (!match) return false;
  return !isClaimPidAlive(Number.parseInt(match[1]!, 10));
}

function tryAcquireClaimLockOnce(lock: string, ownerFile: string, token: string): boolean {
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  }
  try {
    writeFileSync(ownerFile, token, { mode: 0o600, flag: 'wx' });
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Never rmSync recursively here: a rival may already hold `lock` with its
    // own `owner` file. rmdirSync only cleans up an empty dir we just created.
    try { rmdirSync(lock); } catch { /* non-empty or already replaced */ }
    if (code === 'EEXIST' || code === 'ENOENT') return false;
    throw error;
  }
}

function releaseClaimLock(lock: string, ownerFile: string, token: string, expectedIno?: number): void {
  try {
    const stat = lstatSync(lock);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    if (expectedIno !== undefined && stat.ino !== expectedIno) return;
  } catch { return; }
  if (readClaimOwner(ownerFile) !== token) return;
  try { unlinkSync(ownerFile); } catch { /* already gone */ }
  try { rmdirSync(lock); } catch { /* non-empty: successor took over */ }
}

/** Serialize stale `.claim-lock` reclamation so two concurrent claimants cannot
 * delete each other's newly created successor lock. */
function tryReclaimStaleClaimLock(
  lock: string,
  nowMs: number,
  staleMs: number = SESSION_TEMP_CLAIM_LOCK_STALE_MS,
): boolean {
  const reclaim = `${lock}.reclaim`;
  const reclaimOwnerFile = join(reclaim, SESSION_TEMP_CLAIM_OWNER_FILE);
  const reclaimToken = `${process.pid}-${randomBytes(12).toString('hex')}`;
  let acquired = tryAcquireClaimLockOnce(reclaim, reclaimOwnerFile, reclaimToken);
  if (!acquired && isClaimLockStale(reclaim, nowMs, SESSION_TEMP_CLAIM_RECLAIM_STALE_MS)) {
    const staleReclaimOwner = readClaimOwner(reclaimOwnerFile);
    let staleReclaimIno: number | undefined;
    try {
      const stat = lstatSync(reclaim);
      if (stat.isDirectory() && !stat.isSymbolicLink()) staleReclaimIno = stat.ino;
    } catch { /* vanished */ }
    if (staleReclaimIno !== undefined) {
      if (staleReclaimOwner !== undefined) {
        releaseClaimLock(reclaim, reclaimOwnerFile, staleReclaimOwner, staleReclaimIno);
      } else {
        try { rmdirSync(reclaim); } catch { /* raced or non-empty */ }
      }
    }
    acquired = tryAcquireClaimLockOnce(reclaim, reclaimOwnerFile, reclaimToken);
  }
  if (!acquired) return false;
  let reclaimIno: number | undefined;
  try { reclaimIno = lstatSync(reclaim).ino; } catch { /* vanished */ }
  try {
    if (!isClaimLockStale(lock, nowMs, staleMs)) return false;
    if (readClaimOwner(reclaimOwnerFile) !== reclaimToken) return false;
    try { rmSync(lock, { recursive: true, force: true }); } catch { return false; }
    return true;
  } finally {
    releaseClaimLock(reclaim, reclaimOwnerFile, reclaimToken, reclaimIno);
  }
}

/** Serialize a normal claim with the final path-based rename. Asynchronous rm
 * happens OUTSIDE it; a final whole-tree scan may hold it, with heartbeat.
 *
 * The lock directory alone carries no owner identity: a holder stalled past the
 * stale window can have its lock reclaimed by a successor, and an unconditional
 * `rmSync(lock)` in the old holder's `finally` would then delete the
 * successor's fresh lock and let a third party walk in. Every acquisition writes
 * an unforgeable token into `lock/owner`; heartbeat and release only act while
 * the token still matches, so a displaced holder can neither refresh nor remove
 * the successor's lock. */
export function withSessionTempClaimLock<T>(path: string, body: (heartbeat: () => void) => T): T {
  const lock = `${path}.claim-lock`;
  const ownerFile = join(lock, SESSION_TEMP_CLAIM_OWNER_FILE);
  const token = `${process.pid}-${randomBytes(12).toString('hex')}`;
  const deadline = performance.now() + SESSION_TEMP_CLAIM_LOCK_STALE_MS;
  for (;;) {
    if (tryAcquireClaimLockOnce(lock, ownerFile, token)) break;
    let present = true;
    try { lstatSync(lock); } catch { present = false; }
    if (present && isClaimLockStale(lock, Date.now())) {
      if (tryReclaimStaleClaimLock(lock, Date.now())) continue;
    }
    if (present) {
      if (performance.now() > deadline) throw new Error(`session temp claim is locked: ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  let lockIno: number | undefined;
  try { lockIno = lstatSync(lock).ino; } catch { /* vanished */ }
  const heartbeat = () => {
    // A disappearing/replaced lock is not a healthy cleanup lease: fail the
    // operation instead of continuing an unprotected final scan or refreshing
    // a successor's lock mtime.
    if (readClaimOwner(ownerFile) !== token) throw new Error(`session temp claim lock ownership lost: ${lock}`);
    utimesSync(lock, new Date(), new Date());
  };
  try { return body(heartbeat); }
  finally {
    // Release only a lock this acquisition still owns. A stale takeover may
    // already have replaced `lock` with a successor's directory/token.
    releaseClaimLock(lock, ownerFile, token, lockIno);
  }
}

function renameToRetired(path: string, retiredPath: string): boolean {
  // Claim the old tree synchronously. A resume during asynchronous removal
  // recreates `path`, and the remover can only traverse the detached tree.
  try { renameSync(path, retiredPath); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Acquire the claim lock without blocking the event loop on contention or async
 * bodies, while staying synchronous on the uncontended + synchronous-body fast
 * path so close cleanup detaches the old tree AND releases the lock before its
 * first `await` (preventing same-process immediate resume from spinning on its
 * own pending microtask).
 */
function withSessionTempClaimLockMaybeAsync<T>(
  path: string,
  body: (heartbeat: () => void) => T | Promise<T>,
): T | Promise<T> {
  const lock = `${path}.claim-lock`;
  const ownerFile = join(lock, SESSION_TEMP_CLAIM_OWNER_FILE);
  const token = `${process.pid}-${randomBytes(12).toString('hex')}`;
  let lockIno: number | undefined;
  const heartbeat = () => {
    if (readClaimOwner(ownerFile) !== token) throw new Error(`session temp claim lock ownership lost: ${lock}`);
    utimesSync(lock, new Date(), new Date());
  };
  const release = () => {
    releaseClaimLock(lock, ownerFile, token, lockIno);
  };
  const runBody = (): T | Promise<T> => {
    try { lockIno = lstatSync(lock).ino; } catch { /* vanished */ }
    let result: T | Promise<T>;
    try { result = body(heartbeat); }
    catch (error) { release(); throw error; }
    if (result instanceof Promise) {
      return result.finally(release);
    }
    release();
    return result;
  };

  if (tryAcquireClaimLockOnce(lock, ownerFile, token)) {
    return runBody();
  }

  return (async () => {
    const deadline = performance.now() + SESSION_TEMP_CLAIM_LOCK_STALE_MS;
    for (;;) {
      if (tryAcquireClaimLockOnce(lock, ownerFile, token)) break;
      let present = true;
      try { lstatSync(lock); } catch { present = false; }
      if (present && isClaimLockStale(lock, Date.now())) {
        if (tryReclaimStaleClaimLock(lock, Date.now())) continue;
      }
      if (present) {
        if (performance.now() > deadline) throw new Error(`session temp claim is locked: ${lock}`);
        await new Promise<void>(resolve => setTimeout(resolve, 10));
      }
    }
    return await runBody();
  })();
}

/** Async counterpart of {@link withSessionTempClaimLock} for daemon retirement
 * paths: waits with a timer instead of `Atomics.wait` and allows async
 * `beforeRetire` verification without freezing the daemon event loop. */
export async function withSessionTempClaimLockAsync<T>(
  path: string,
  body: (heartbeat: () => void) => Promise<T>,
): Promise<T> {
  return await withSessionTempClaimLockMaybeAsync(path, body);
}

async function retireSessionTempPath(
  path: string,
  beforeRetire?: (heartbeat: () => void) => boolean | Promise<boolean>,
): Promise<boolean> {
  const retiredPath = `${path}.retired-${process.pid}-${randomBytes(8).toString('hex')}`;
  let claimed: boolean;
  try {
    const claimResult = withSessionTempClaimLockMaybeAsync(path, heartbeat => {
      assertSessionTempTreeUnmounted(path);
      if (!beforeRetire) {
        return renameToRetired(path, retiredPath);
      }
      const decision = beforeRetire(heartbeat);
      if (typeof decision === 'boolean') {
        return decision ? renameToRetired(path, retiredPath) : false;
      }
      return decision.then(allowed => {
        if (!allowed) return false;
        // Re-verify lock ownership and mount state synchronously right before
        // renameSync so no stale takeover or mount can land across the await.
        heartbeat();
        assertSessionTempTreeUnmounted(path);
        return renameToRetired(path, retiredPath);
      });
    });
    claimed = claimResult instanceof Promise ? await claimResult : claimResult;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!claimed) return false;
  await removeSessionTempTree(retiredPath);
  return true;
}

/** Cleanup must wait for actual worker exit: its close ACK precedes teardown.
 *  `alsoRemove` runs synchronously behind the same ownership check, for other
 *  per-session runtime state with the same lifetime (the Gateway directory). */
export function cleanupSessionTempDirAfterExit(
  dataDir: string,
  sessionId: string,
  worker: ChildProcess | undefined,
  onError: (error: unknown) => void,
  mayCleanup: () => boolean = () => true,
  alsoRemove?: () => void,
  pinnedRoot?: string,
): void {
  const cleanup = () => {
    try {
      if (!mayCleanup()) return;
      // Re-check ownership inside every path's claim lock: the multi-root
      // fan-out awaits each root's removal, and a resume can rotate the pin to
      // a root the fan-out has not visited yet and recreate its tree there.
      void cleanupSessionTempDir(dataDir, sessionId, pinnedRoot, {
        beforeRetire: () => mayCleanup(),
      }).catch(onError);
      alsoRemove?.();
    } catch (error) { onError(error); }
  };
  if (worker && worker.exitCode === null && worker.signalCode === null) {
    worker.once('exit', cleanup);
  } else {
    cleanup();
  }
}

export interface SessionTempSweepOptions {
  /** Defaults to a short alias of ~/.cache/botmux/session-tmp. */
  root?: string;
  now?: number;
  /** Directories touched more recently than this are never removed. */
  graceMs?: number;
  /** Which of `paths` a live process still uses (see findLiveProcessReferences);
   *  `null` = cannot tell, and then nothing is removed this round. */
  liveReferences: (paths: readonly string[]) => Promise<ReadonlySet<string> | null>;
  /** Default 0/OFF: positive values also admit protected active sessions whose
   *  whole scratch tree has been untouched for this many days. */
  idleMaxDays?: number;
}

const SESSION_TEMP_SWEEP_GRACE_MS = 60_000;
const RETIRED_ENTRY = /\.retired-\d+-[0-9a-f]{16}$/;
const SESSION_TEMP_PROFILE = /^(?:[0-9a-f]{8}|[0-9a-f]{16})$/;
const SESSION_TEMP_CLAIM_LOCK = /\.claim-lock(?:\.reclaim)?$/;

function isRealDir(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch { return false; }
}

/** The data dir a foreign profile recorded is gone, so no session row can ever
 *  resume into it. Any other answer (no marker, unreadable, still there) keeps it. */
function profileDataDirGone(profileDir: string): boolean {
  let recorded: string;
  try { recorded = readFileSync(join(profileDir, PROFILE_DATA_DIR_MARKER), 'utf8').trim(); }
  catch { return false; }
  if (!recorded.startsWith('/')) return false;
  try { statSync(recorded); return false; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * Reconcile session scratch trees against the session store (#1748). Normal
 * close removes a session's scratch once its worker exits, but a daemon crash
 * or SIGKILL, and close paths that bypass the worker pool, leave trees behind
 * that nothing would ever collect.
 *
 * A session directory of THIS data dir (current and pre-shortening layout) is
 * removed only when its session is not in `protectedSessionIds` (every active
 * row of every bot — a worker:null row still resumes into its scratch), it is
 * older than the grace window, and no live process references it. The optional
 * idleMaxDays arm additionally admits an active row only when its WHOLE tree
 * exceeds that threshold and passes a second whole-tree check after the probe.
 * A closed or opted-in idle session loses no durable session record: resume
 * recreates an empty directory.
 *
 * Other profiles belong to other data dirs, whose rows this daemon cannot see.
 * They are touched only when that is decidable without the rows: the profile's
 * recorded data dir no longer exists, an entry is an already-detached
 * `.retired-*` tree a crashed remover left, or the profile is empty.
 */
const SESSION_TEMP_DAY_MS = 24 * 60 * 60_000;

/**
 * True only when every entry at or below `path` (via lstat, never following
 * symlinks and never crossing a filesystem boundary) is strictly older than
 * `idleMaxMs` relative to `now`. A directory's own mtime does not change when
 * an existing grandchild file is rewritten, so root-only age is not an idle
 * proof.
 *
 * Short-circuits immediately on the first fresh entry (including `path` itself
 * at depth 0), any filesystem boundary crossing (`entry.dev !== rootDev`), or
 * any unreadable/vanishing entry. Uses async fs + periodic macrotask yields so
 * a large dormant tree never blocks the daemon event loop.
 */
async function isSessionTempTreeIdle(
  path: string,
  now: number,
  idleMaxMs: number,
  heartbeat?: () => void,
): Promise<boolean> {
  let rootEntry;
  try { rootEntry = await lstat(path); } catch { return false; }
  if (now - rootEntry.mtimeMs <= idleMaxMs) return false;
  if (!rootEntry.isDirectory() || rootEntry.isSymbolicLink()) return true;
  const rootDev = rootEntry.dev;
  const stack: string[] = [path];
  let visited = 1;
  let opsSinceYield = 1;
  while (stack.length > 0) {
    const current = stack.pop()!;
    let names: string[];
    try { names = await readdir(current); } catch { return false; }
    // A many-GiB tree can spend seconds in this walk. Refresh only the adjacent
    // lock (never the scratch tree) so it is not mistaken for a corpse.
    if (++visited % SESSION_TEMP_WALK_HEARTBEAT_EVERY === 0) heartbeat?.();
    if (++opsSinceYield >= SESSION_TEMP_WALK_YIELD_EVERY) {
      opsSinceYield = 0;
      await yieldToEventLoop();
    }
    for (const name of names) {
      const child = join(current, name);
      let entry;
      try { entry = await lstat(child); } catch { return false; }
      if (entry.dev !== rootDev) return false;
      if (now - entry.mtimeMs <= idleMaxMs) return false;
      if (++visited % SESSION_TEMP_WALK_HEARTBEAT_EVERY === 0) heartbeat?.();
      if (++opsSinceYield >= SESSION_TEMP_WALK_YIELD_EVERY) {
        opsSinceYield = 0;
        await yieldToEventLoop();
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(child);
      }
    }
  }
  return true;
}

interface SessionTempCandidate {
  path: string;
  detached: boolean;
  idleActive: boolean;
}

async function sweepSessionTempRoot(
  dataDir: string,
  protectedSessionIds: ReadonlySet<string>,
  opts: SessionTempSweepOptions,
  location: SessionTempLocation,
): Promise<string[]> {
  let root: string;
  try { root = realpathSync(location.cacheRoot); } catch { return []; }
  // Snapshot mounts under this backing root once before scanning entries or
  // walking any active tree. A mounted tree (e.g. a sandbox overlayfs with
  // lowerdir=/ or lowerdir=/data00, or a same-fs bind mount) can never be
  // retired anyway, and descending into it would walk the host filesystem.
  // Unreadable mountinfo (null) fails closed: neither walk nor retire.
  const rootMounts = mountsAtOrUnder(root);
  if (rootMounts === null) return [];
  const now = opts.now ?? Date.now();
  const graceMs = opts.graceMs ?? SESSION_TEMP_SWEEP_GRACE_MS;
  const idleMaxMs = (opts.idleMaxDays ?? 0) * SESSION_TEMP_DAY_MS;
  let profiles: string[];
  try { profiles = await readdir(root); } catch { return []; }
  const isOld = (path: string): boolean => {
    try { return now - lstatSync(path).mtimeMs > graceMs; } catch { return false; }
  };
  const isIdle = (path: string, heartbeat?: () => void): Promise<boolean> =>
    isSessionTempTreeIdle(path, now, idleMaxMs, heartbeat);
  const keepByProfile = new Map<string, Set<string>>([
    [sessionTempProfile(dataDir, 8), new Set([...protectedSessionIds].map(sessionTempKey))],
    [sessionTempProfile(dataDir, 16), new Set([...protectedSessionIds].map(sessionTempSegment))],
  ]);
  const candidates: SessionTempCandidate[] = [];
  const profileDirs: string[] = [];
  let scannedEntries = 0;
  for (const profile of profiles) {
    if (!SESSION_TEMP_PROFILE.test(profile)) continue;
    const profileDir = join(root, profile);
    if (!isRealDir(profileDir)) continue;
    profileDirs.push(profileDir);
    let entries: string[];
    try { entries = await readdir(profileDir); } catch { continue; }
    const keep = keepByProfile.get(profile);
    const foreignGone = !keep && profileDataDirGone(profileDir);
    for (const entry of entries) {
      if (++scannedEntries % SESSION_TEMP_WALK_YIELD_EVERY === 0) await yieldToEventLoop();
      if (entry === PROFILE_DATA_DIR_MARKER || SESSION_TEMP_CLAIM_LOCK.test(entry)) continue;
      const path = join(profileDir, entry);
      let stat;
      try { stat = await lstat(path); } catch { continue; }
      if (!stat.isDirectory() || stat.isSymbolicLink() || now - stat.mtimeMs <= graceMs) continue;
      if (hasMountAtOrUnder(rootMounts, path)) continue;
      if (RETIRED_ENTRY.test(entry)) {
        candidates.push({ path, detached: true, idleActive: false });
      } else if (keep?.has(entry)) {
        // Default OFF: no active tree is walked or considered unless opted in.
        // Depth-0 mtime fast-reject avoids walking active trees touched recently.
        if (idleMaxMs > 0 && now - stat.mtimeMs > idleMaxMs && await isIdle(path)) {
          candidates.push({ path, detached: false, idleActive: true });
        }
      } else if (keep || foreignGone) {
        candidates.push({ path, detached: false, idleActive: false });
      }
    }
  }
  const removed: string[] = [];
  if (candidates.length > 0) {
    // A session without a store row (a v3 workflow attempt) is protected only
    // by its running CLI; when no process can be seen, nothing is provably dead.
    // Each backing root has its OWN alias hash after sessionTmpRoot changes.
    const spellings = new Map(candidates.map(({ path }) => [path, opts.root === undefined
      ? [...new Set([
          path,
          join(location.root, relative(root, path)),
          join(location.cacheRoot, relative(root, path)),
        ])]
      : [path]]));
    const live = await opts.liveReferences([...new Set([...spellings.values()].flat())]);
    for (const { path, detached, idleActive } of live ? candidates : []) {
      if (spellings.get(path)!.some(spelling => live!.has(spelling)) || !isOld(path)) continue;
      try {
        const observed = idleActive ? lstatSync(path) : undefined;
        const rootUnchanged = (): boolean => {
          if (!observed) return true;
          const current = lstatSync(path);
          return current.dev === observed.dev && current.ino === observed.ino && current.mtimeMs === observed.mtimeMs;
        };
        const beforeRetire = idleActive
          ? async (heartbeat: () => void): Promise<boolean> => {
              // Mount state is checked immediately before this callback and
              // again synchronously before renameSync. A fresh nested write
              // must fail a FINAL whole-tree scan, not merely a root mtime
              // comparison that cannot observe existing-file rewrites.
              if (!isOld(path) || !rootUnchanged()) return false;
              if (!(await isIdle(path, heartbeat))) return false;
              return isOld(path) && rootUnchanged();
            }
          : (): boolean => isOld(path);
        const didRemove = detached
          ? await removeSessionTempTree(path).then(() => true)
          : await retireSessionTempPath(path, beforeRetire);
        if (didRemove) removed.push(path);
      } catch { /* best-effort: the next round retries */ }
    }
  }
  for (const profileDir of profileDirs) {
    let entries: string[];
    try { entries = readdirSync(profileDir); } catch { continue; }
    // A crashed claimant cannot run its finally. Fresh locks (including the
    // heartbeat of a long final scan) stay untouched; stale real directories
    // (including dead-PID locks even across backward clock steps) are reclaimed
    // through the serialized reclaim guard before deciding emptiness.
    for (const entry of entries) {
      if (!SESSION_TEMP_CLAIM_LOCK.test(entry)) continue;
      const lock = join(profileDir, entry);
      try {
        if (entry.endsWith('.claim-lock.reclaim')) {
          if (isClaimLockStale(lock, now, SESSION_TEMP_CLAIM_RECLAIM_STALE_MS)) {
            const ownerFile = join(lock, SESSION_TEMP_CLAIM_OWNER_FILE);
            const owner = readClaimOwner(ownerFile);
            const ino = lstatSync(lock).ino;
            if (owner !== undefined) releaseClaimLock(lock, ownerFile, owner, ino);
            else rmdirSync(lock);
          }
        } else if (isClaimLockStale(lock, now)) {
          tryReclaimStaleClaimLock(lock, now);
        }
      } catch { /* vanished or not safely removable; retry next round */ }
    }
    try { entries = readdirSync(profileDir); } catch { continue; }
    if (entries.some(entry => entry !== PROFILE_DATA_DIR_MARKER) || !isOld(profileDir)) continue;
    try {
      if (entries.length > 0) unlinkSync(join(profileDir, PROFILE_DATA_DIR_MARKER));
      rmdirSync(profileDir);
    } catch { /* a session claimed it meanwhile */ }
  }
  return removed;
}

export async function sweepOrphanSessionTempDirs(
  dataDir: string,
  protectedSessionIds: ReadonlySet<string>,
  opts: SessionTempSweepOptions,
): Promise<string[]> {
  if (opts.root !== undefined) {
    return sweepSessionTempRoot(dataDir, protectedSessionIds, opts, {
      cacheRoot: opts.root, root: opts.root, custom: false,
    });
  }
  const settings = readSessionTempConfig();
  const current = sessionTempLocation(settings);
  let currentAvailable = true;
  if (current.custom) {
    // A missing/unwritable data disk must not starve independently valid old
    // roots. It is still never created or silently replaced for new sessions.
    try { ensureSessionTempRoot(current); } catch { currentAvailable = false; }
  } else {
    ensureSessionTempRoot(current);
  }
  const locations = sessionTempRetentionLocations(settings)
    .filter(location => currentAvailable || resolve(location.cacheRoot) !== resolve(current.cacheRoot));
  const removed: string[] = [];
  const scanned = new Set<string>();
  for (const location of locations) {
    let physical: string;
    try { physical = realpathSync(location.cacheRoot); } catch { continue; }
    if (scanned.has(physical)) continue;
    scanned.add(physical);
    removed.push(...await sweepSessionTempRoot(dataDir, protectedSessionIds, opts, location));
  }
  return removed;
}

export function applySessionTempEnv(env: NodeJS.ProcessEnv, path: string): void {
  env.TMPDIR = path;
  env.TMP = path;
  env.TEMP = path;
}

const SESSION_TEMP_ENV_KEYS = ['TMPDIR', 'TMP', 'TEMP'] as const;
const HEX8_SEGMENT = /^[0-9a-f]{8}$/;
const HEX16_SEGMENT = /^[0-9a-f]{16}$/;

/**
 * Recognise a session scratch path from its deterministic layout, independent
 * of the HOME of the process doing the scrubbing.
 *
 * The scratch is minted by the worker under the WORKER's HOME, but a supported
 * per-bot `env.HOME` override (core/per-bot-env.ts: HOME may be overridden,
 * never unset) makes the nested `botmux plugin ...` process — and the
 * plugin-supervisor chain it launches — run with a different HOME while
 * TMPDIR still names the worker's scratch. Recomputing the alias/cache roots
 * from the current `homedir()` then misses the path whenever the two HOMEs
 * differ. The layout is unambiguous and private to botmux:
 *   - backing cache spelling under ANY home:
 *     `<home>/.cache/botmux/session-tmp/<profile8>/<sessionKey16>`
 *     (the legacy `<profile16>/<sessionSegment>` cleanup spelling lives under
 *     the same `session-tmp` prefix);
 *   - Linux short-alias spelling through the uid-private hub:
 *     `/tmp/bm<uid>/<cacheAlias8>/<profile8>/<sessionKey16>`, where
 *     `<cacheAlias8>` is the per-HOME hash of the cache root and cannot be
 *     recomputed from the scrubber's own HOME.
 *
 * Separator handling is platform-native: the path has already been through
 * `resolve`, and on POSIX a backslash is a legal filename character rather
 * than a separator, so segment splitting uses `sep` only.
 */
function isSessionTempScratchPath(path: string, currentRoots: readonly string[] = []): boolean {
  // A configured root has no fixed `.cache/botmux/session-tmp` literal. Match
  // both its short alias and backing spelling before structural fallbacks.
  if (currentRoots.some(root => path === root || path.startsWith(`${root}${sep}`))) return true;
  const parts = path.split(sep);
  // Backing cache spelling: ANY `.cache/botmux/session-tmp` three-component
  // sequence in the path marks a botmux cache root. Scan every occurrence rather
  // than the last `session-tmp` segment: a scratch descendant may itself contain
  // a directory named `session-tmp` (e.g. `<root>/<profile>/<key>/session-tmp/nested`,
  // or the legacy layout whose session segment is literally `session-tmp`), and
  // the later same-named segment must not shadow the real root.
  const hasCacheRootSequence = parts.some((part, index) =>
    part === 'session-tmp'
    && index >= 2
    && parts[index - 1] === 'botmux'
    && parts[index - 2] === '.cache');
  if (hasCacheRootSequence) {
    return true;
  }
  // Short-alias spelling under the uid-private hub:
  // /tmp/bm<uid>/<cacheAlias8>/<profile8>/<sessionKey16>[/<descendants>].
  const hub = sessionTempHub();
  if (hub) {
    const hubParts = hub.split(sep);
    if (parts.length > hubParts.length && hubParts.every((part, index) => parts[index] === part)) {
      const rest = parts.slice(hubParts.length);
      if (rest.length >= 3 && HEX8_SEGMENT.test(rest[0]) && HEX8_SEGMENT.test(rest[1]) && HEX16_SEGMENT.test(rest[2])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Drop TMPDIR/TMP/TEMP values that point into the session scratch tree.
 *
 * A `botmux restart` run from a session shell inherits that session's scratch
 * as TMPDIR. Carried into the fleet, every worker would pin it as its Gateway
 * socket root and g.sock would again exceed the AF_UNIX limit. Only scratch
 * paths are removed: an operator's own short TMPDIR is kept.
 *
 * Matching is two-layered: the roots derived from the current HOME cover the
 * ordinary same-HOME boundary, and {@link isSessionTempScratchPath} recognises
 * the layout across a per-bot HOME override where the two HOMEs differ.
 *
 * `cwd` is the working directory the spawned child will use. A plugin manifest
 * may pair a relative TMPDIR with its own absolute `cwd`
 * (`FleetBotSpec.external.cwd`); the relative value must be resolved against
 * that cwd rather than the scrubber process's cwd, or a relative session
 * spelling resolves to the real scratch only in the child and evades the
 * check. When omitted, the scrubber's own cwd is used — but it is read lazily
 * only for relative values, so a process whose cwd was deleted still scrubs
 * absolute values and empty envs without throwing uv_cwd.
 */
export function scrubSessionTempEnv(env: NodeJS.ProcessEnv, cwd?: string): void {
  const location = sessionTempLocation();
  const roots = [location.root, location.cacheRoot];
  for (const key of SESSION_TEMP_ENV_KEYS) {
    const value = env[key]?.trim();
    if (!value) continue;
    const path = isAbsolute(value) ? resolve(value) : resolve(cwd ?? process.cwd(), value);
    const underCurrentRoots = roots.some(root => path === root || path.startsWith(`${root}${sep}`));
    if (underCurrentRoots || isSessionTempScratchPath(path, roots)) delete env[key];
  }
}
