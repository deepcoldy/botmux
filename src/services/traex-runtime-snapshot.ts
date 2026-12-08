/**
 * Content-addressed stable snapshots of a TRAE release.
 *
 * Why a snapshot at all: the CLI's shared `.system` cache is rebuilt from the
 * skills bundle of whatever executable actually runs. If BotMux spawns the
 * install entry (`current -> releases/...`), an upgrade between the last stat
 * and exec can make an "old" runtime start the new content (or the reverse).
 * Executing a private, verified copy removes that window: the snapshot inode
 * cannot change under a running process, and the gate keys overlap decisions
 * on the same content identity.
 *
 * Identity closure (round-4 review): capture the three expected SHA-256 values
 * ONCE, derive `comboKey` from those captured values, copy, then verify every
 * copy against the captured values AND recompute the key from the copies. If
 * the install switches between capture and copy, the copies disagree and the
 * temporary directory is discarded — content B is never published under A's
 * identity.
 *
 * Cost: one snapshot per content combination, shared by every bot/generation
 * with identical bytes. Never one 670 MB copy per generation.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  promises as fsp,
  lstatSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { withExclusiveFileLockAsync } from '../utils/file-flock.js';
import { findProcessesRunningUnder } from '../utils/process-identity.js';
import { resolveInstallIdentity, type ExecutableIdentity } from './cli-install-identity.js';

export const TRAEX_SNAPSHOT_MANIFEST = 'manifest.json';
export const TRAEX_SNAPSHOT_COMPLETE = '.complete';
const SNAPSHOT_VERSION = 1;
const MAX_MATERIALIZE_ATTEMPTS = 5;
const SNAPSHOT_LOCK_TIMEOUT_MS = 120_000;

export interface TraexReleaseIdentity {
  releaseDir: string;
  traex: string;
  helper?: string;
  installation?: string;
  hashes: { traex: string; helper?: string; installation?: string };
  comboKey: string;
  /** Stat signature of the source files at capture time. */
  sourceSignature?: string;
  /** Identity of the SOURCE install entry captured together with the content
   *  hashes above. It is the "install at spawn" fact: the worker must attest
   *  this value, never a later fresh stat of the mutable entry. */
  sourceInstallIdentity?: ExecutableIdentity;
}

export interface TraexSnapshotManifest {
  version: number;
  comboKey: string;
  sourceReleaseDir: string;
  /** Stat signature of the three source files at capture time. Lets a reader
   *  prove whether the mutable install entry still names the content this
   *  snapshot was built from without re-hashing the large binaries. */
  sourceSignature?: string;
  /** Older v1 manifests may lack the published copy's mtime. Such snapshots
   *  remain usable, but cannot prove a reattached install-change reclaim. */
  traex: { sha256: string; size: number; devIno: string; mtimeNs?: string };
  helper?: { sha256: string; size: number; devIno: string };
  installation?: { sha256: string; size: number; devIno: string };
  createdAt: string;
  verified: true;
}

export interface TraexSnapshotProvenance {
  snapshotDir: string;
  manifest: TraexSnapshotManifest;
  sourceReleaseDir: string;
  sourceSignature?: string;
}

/**
 * The executable content a gate may start.
 *
 * `snapshot: true` means the paths point into a verified private copy whose
 * inode cannot change under the process. `snapshot: false` is the operator's
 * pinned executable: it is hashed for identity and still occupies the domain,
 * but it is never copied (the operator chose that exact path deliberately).
 */
export interface TraexRuntimeContent {
  comboKey: string;
  dir: string;
  traexPath: string;
  helperPath?: string;
  installationPath?: string;
  manifest?: TraexSnapshotManifest;
  reused: boolean;
  snapshot: boolean;
  /** Identity of the configured install entry observed in the SAME capture
   *  that produced `comboKey`. Source observation and exec content are then
   *  atomically consistent: an entry switch after the lease cannot relabel
   *  which install this runtime was admitted from. */
  sourceInstallIdentity?: ExecutableIdentity;
  /** Source stat signature captured atomically with comboKey. For reused
   *  snapshots this is the CURRENT capture, not the historical manifest. */
  sourceSignature?: string;
}

export interface TraexSnapshot extends TraexRuntimeContent {
  manifest: TraexSnapshotManifest;
  snapshot: true;
}

export function defaultTraexSnapshotRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.BOTMUX_TRAEX_SNAPSHOT_DIR?.trim();
  return configured && configured.length > 0 ? configured : join(homedir(), '.botmux', 'traex-snapshots');
}

/** Release directory for a resolved CLI executable (diagnostic symlink already
 *  resolved by the caller). The paired helper and installation metadata are
 *  siblings of the main binary in every published release layout. */
export function releaseDirForExecutable(executablePath: string): string {
  return join(executablePath, '..');
}

/**
 * `comboKey` deliberately hashes only content, never path text: two byte-equal
 * copies of the same release (different bot homes, restore) share one snapshot.
 */
export function comboKeyFromHashes(hashes: { traex: string; helper?: string; installation?: string }): string {
  return createHash('sha256')
    .update(`traex ${hashes.traex}\nhelper ${hashes.helper ?? '-'}\ninstall ${hashes.installation ?? '-'}\n`)
    .digest('hex');
}

function readBoundedRegularFile(file: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > 1024 * 1024) return undefined;
    const bytes = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) return undefined;
      offset += count;
    }
    return fstatSync(fd).size === bytes.length ? bytes : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * A separate, bounded formatting identity, never a snapshot/copy identity.
 * Only JSON whitespace OUTSIDE strings is ignored. Token spelling, key order,
 * duplicate keys, numeric precision, escapes and every policy value remain
 * significant. In particular, do not round-trip through JSON.stringify.
 */
export function traexInstallationFormatKey(file: string, expectedRawHash?: string): string | undefined {
  try {
    const bytes = readBoundedRegularFile(file);
    if (!bytes) return undefined;
    const rawHash = createHash('sha256').update(bytes).digest('hex');
    if (expectedRawHash !== undefined && rawHash !== expectedRawHash) return undefined;
    const raw = bytes.toString('utf8');
    if (!Buffer.from(raw, 'utf8').equals(bytes)) return undefined;
    JSON.parse(raw); // Validate, but never use the parsed/rounded values for equality.
    const compact = raw.replace(/"(?:\\.|[^"\\])*"|[ \t\r\n]+/g, token => token[0] === '"' ? token : '');
    return createHash('sha256').update(compact).digest('hex');
  } catch {
    return undefined; // Missing, corrupt or unreadable metadata is not compatibility proof.
  }
}

export function traexSnapshotFormatStamp(dir: string): string | undefined {
  const parts: string[] = [];
  for (const name of ['traex', 'traex-code-mode-host', 'trae-installation.json']) {
    try {
      const stat = lstatSync(join(dir, name), { bigint: true });
      if (!stat.isFile() || (name === 'trae-installation.json' && (stat.size === 0n || stat.size > 1024n * 1024n))) return undefined;
      parts.push(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
    } catch (error) {
      if (name !== 'traex-code-mode-host' || (error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      parts.push('-');
    }
  }
  return parts.join('|');
}

/**
 * Byte-level re-verification of a snapshot directory against the raw hashes
 * captured by the gate's outside-lock proof. The stat stamp in
 * `traexSnapshotFormatStamp` is only a fast pre-filter: on coarse-timestamp
 * filesystems a same-size rewrite inside one timestamp tick keeps
 * dev/ino/size/mtimeNs/ctimeNs identical (measured 97.6% of tight rewrite
 * loops on this host's ext4 with ~1ms timestamp quantization; HFS+ is coarser).
 * The final in-lock freshness check therefore re-hashes the files. Any error,
 * missing file or layout drift returns false (fail-closed).
 */
export async function traexSnapshotBytesStillMatch(
  dir: string,
  expected: { traex: string; helper?: string; installation?: string },
): Promise<boolean> {
  try {
    if ((await sha256File(join(dir, 'traex'))) !== expected.traex) return false;
    const helperPath = join(dir, 'traex-code-mode-host');
    if (expected.helper) {
      if ((await sha256File(helperPath)) !== expected.helper) return false;
    } else if (existsSync(helperPath)) {
      return false;
    }
    const installationPath = join(dir, 'trae-installation.json');
    if (expected.installation) {
      if ((await sha256File(installationPath)) !== expected.installation) return false;
    } else if (existsSync(installationPath)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

interface ReleaseFileStat {
  devIno: string;
  size: number;
  mtimeNs: string;
}

interface CachedReleaseIdentity {
  signature: string;
  identity: TraexReleaseIdentity;
}

const releaseIdentityCache = new Map<string, CachedReleaseIdentity>();

/** One release directory can be read through different leaves (the configured
 *  `traex` entry or an operator-pinned executable with another name), so the
 *  cache key must include the exact main-executable path. */
function releaseIdentityCacheKey(releaseDir: string, executablePath?: string): string {
  return `${releaseDir}\0${executablePath ?? 'traex'}`;
}

function statSignature(files: Array<string | undefined>): string | undefined {
  const parts: string[] = [];
  for (const file of files) {
    if (!file) { parts.push('-'); continue; }
    try {
      const st = statSync(file, { bigint: true });
      parts.push(`${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`);
    } catch {
      return undefined;
    }
  }
  return parts.join('|');
}

/**
 * Stat signature of the three files in a release directory. The main
 * executable is required; the two optional siblings may be absent
 * (ENOENT/ENOTDIR → `-`). Any other stat failure (EACCES/ELOOP/EIO/…) makes
 * the signature unprovable and returns `undefined`: callers must fail closed
 * instead of treating an unreadable sibling as missing content. The value can
 * be recomputed after an upgrade and compared with a snapshot's recorded
 * source signature.
 */
export function traexReleaseSignature(releaseDir: string, executablePath?: string): string | undefined {
  const traex = executablePath ?? join(releaseDir, 'traex');
  const helperCandidate = join(releaseDir, 'traex-code-mode-host');
  const installationCandidate = join(releaseDir, 'trae-installation.json');
  const parts: string[] = [];
  for (const [file, optional] of [
    [traex, false],
    [helperCandidate, true],
    [installationCandidate, true],
  ] as const) {
    try {
      const st = statSync(file, { bigint: true });
      parts.push(`${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (optional && (code === 'ENOENT' || code === 'ENOTDIR')) {
        parts.push('-');
        continue;
      }
      return undefined;
    }
  }
  return parts.join('|');
}

/**
 * Resolve an optional release sibling path. Returns the path when it stats
 * successfully, and `undefined` only when the path is genuinely absent
 * (ENOENT/ENOTDIR). Other filesystem errors (permission, symlink loops, I/O)
 * propagate: `existsSync` would collapse them into "absent" and let identity
 * capture hash a helper-less combination, which can read as a content change.
 */
function resolveOptionalReleaseFile(file: string): string | undefined {
  try {
    statSync(file);
    return file;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** SHA-256 digests are lowercase hex (node createHash). A strict shape check
 *  prevents malformed manifest entries (empty string, null, wrong type) from
 *  being silently treated as "sibling absent" by truthiness tests. */
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function isSha256Digest(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

/**
 * A manifest's `comboKey` must equal the combination derived from the three
 * SHA-256 values the manifest itself records. The runtime-object stat fields
 * only bind the running copy's inode; a parseable manifest with a tampered or
 * malformed combo/optional entry must never authorize a reclaim.
 *
 * Presence is structural: if `helper`/`installation` keys exist they must be
 * well-formed records carrying a valid digest; only an absent property is the
 * legitimate "this release had no such sibling" layout. Recomputation uses the
 * validated digests, never truthiness of the hash strings.
 */
export function traexManifestComboIsConsistent(manifest: TraexSnapshotManifest): boolean {
  if (!manifest.traex || !isSha256Digest(manifest.traex.sha256)) return false;
  if (manifest.helper !== undefined
    && (!manifest.helper || !isSha256Digest(manifest.helper.sha256))) {
    return false;
  }
  if (manifest.installation !== undefined
    && (!manifest.installation || !isSha256Digest(manifest.installation.sha256))) {
    return false;
  }
  const expected = comboKeyFromHashes({
    traex: manifest.traex.sha256,
    ...(manifest.helper ? { helper: manifest.helper.sha256 } : {}),
    ...(manifest.installation ? { installation: manifest.installation.sha256 } : {}),
  });
  return typeof manifest.comboKey === 'string' && manifest.comboKey === expected;
}

/**
 * Stronger change witness for the last-moment content proof: the
 * `dev:ino:size:mtimeNs` signature can miss a same-size rewrite whose mtime is
 * restored with utimes. `ctimeNs` changes on every content/metadata write and
 * cannot be reset to an arbitrary value by userspace, so including it makes a
 * rewrite inside the fresh-capture window visible. Optional siblings follow
 * the same strict ENOENT/ENOTDIR classification as `traexReleaseSignature`.
 */
export function traexReleaseStabilityStamp(releaseDir: string, executablePath?: string): string | undefined {
  const traex = executablePath ?? join(releaseDir, 'traex');
  const helperCandidate = join(releaseDir, 'traex-code-mode-host');
  const installationCandidate = join(releaseDir, 'trae-installation.json');
  const parts: string[] = [];
  for (const [file, optional] of [
    [traex, false],
    [helperCandidate, true],
    [installationCandidate, true],
  ] as const) {
    try {
      const st = statSync(file, { bigint: true });
      parts.push(`${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (optional && (code === 'ENOENT' || code === 'ENOTDIR')) {
        parts.push('-');
        continue;
      }
      return undefined;
    }
  }
  return parts.join('|');
}

/**
 * Read the provenance a published snapshot records about its source install.
 *
 * `executablePath` may be the snapshot's `traex` leaf (what an attestation
 * reports) or its directory. Returns `undefined` when the path is not inside a
 * verified snapshot.
 */
export function readTraexSnapshotProvenance(executablePath: string): TraexSnapshotProvenance | undefined {
  const snapshotDir = existsSync(join(executablePath, TRAEX_SNAPSHOT_MANIFEST))
    ? executablePath
    : releaseDirForExecutable(executablePath);
  if (!existsSync(join(snapshotDir, TRAEX_SNAPSHOT_COMPLETE))) return undefined;
  const manifest = readManifest(snapshotDir);
  if (!manifest) return undefined;
  if (typeof manifest.sourceReleaseDir !== 'string' || manifest.sourceReleaseDir.length === 0) return undefined;
  return {
    snapshotDir,
    manifest,
    sourceReleaseDir: manifest.sourceReleaseDir,
    ...(typeof manifest.sourceSignature === 'string' ? { sourceSignature: manifest.sourceSignature } : {}),
  };
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  const handle = await fsp.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`Not a regular TRAE release file: ${file}`);
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

/**
 * Capture one release identity. The returned hashes are the expectation the
 * copies are later verified against; they are never re-read from the source.
 */
export async function captureTraexReleaseIdentity(
  releaseDir: string,
  executablePath?: string,
  options: { attempt?: number; onBeforeHash?: () => Promise<void> | void; skipCache?: boolean } = {},
): Promise<TraexReleaseIdentity> {
  // An operator-pinned executable may not be called `traex` (renamed or
  // installed under a custom name). It is still the main executable of the
  // snapshot; only the source leaf changes.
  const traex = executablePath ?? join(releaseDir, 'traex');
  if (!existsSync(traex)) throw new Error(`TRAE release is missing its main executable: ${traex}`);
  const helperCandidate = join(releaseDir, 'traex-code-mode-host');
  const installationCandidate = join(releaseDir, 'trae-installation.json');
  // Strict classification: an unreadable sibling (EACCES/ELOOP/…) throws and
  // fails the capture instead of being silently treated as absent.
  const helper = resolveOptionalReleaseFile(helperCandidate);
  const installation = resolveOptionalReleaseFile(installationCandidate);

  const signature = statSignature([traex, helper, installation]);
  // Captured in the SAME pass as the content hashes. The worker must attest
  // this value instead of statting the mutable entry again after the lease.
  const sourceInstallIdentity = resolveInstallIdentity(traex);
  const cacheKey = releaseIdentityCacheKey(releaseDir, executablePath);
  if (signature) {
    const cached = options.skipCache ? undefined : releaseIdentityCache.get(cacheKey);
    if (cached && cached.signature === signature) {
      // A stat signature can collide when two rewrites land in the same
      // timestamp tick (small files such as installation.json are the likely
      // case). Re-hash the cheap metadata file so a changed install can never
      // reuse the previous identity; the large binaries are covered by the
      // copy verification + retry below.
      const cachedInstallation = cached.identity.hashes.installation;
      if (installation === undefined || cachedInstallation === undefined) {
        return cached.identity;
      }
      if ((await sha256File(installation)) === cachedInstallation) return cached.identity;
      releaseIdentityCache.delete(cacheKey);
    }
  }

  if (options.onBeforeHash && (options.attempt ?? 0) === 0) await options.onBeforeHash();
  const hashes = {
    traex: await sha256File(traex),
    ...(helper ? { helper: await sha256File(helper) } : {}),
    ...(installation ? { installation: await sha256File(installation) } : {}),
  };
  const layoutChanged = existsSync(helperCandidate) !== !!helper
    || existsSync(installationCandidate) !== !!installation;
  if (layoutChanged || (signature && statSignature([traex, helper, installation]) !== signature)) {
    if ((options.attempt ?? 0) >= 1) throw new Error('TRAE release changed repeatedly during identity capture');
    return captureTraexReleaseIdentity(releaseDir, executablePath, { ...options, attempt: (options.attempt ?? 0) + 1 });
  }
  const identity: TraexReleaseIdentity = {
    releaseDir,
    traex,
    ...(helper ? { helper } : {}),
    ...(installation ? { installation } : {}),
    hashes,
    comboKey: comboKeyFromHashes(hashes),
    ...(signature ? { sourceSignature: signature } : {}),
    ...(sourceInstallIdentity ? { sourceInstallIdentity } : {}),
  };
  if (signature) releaseIdentityCache.set(cacheKey, { signature, identity });
  return identity;
}

/** Test seam: the cache is process-wide and must not leak fixtures. */
export function __testOnly_resetTraexSnapshotCache(): void {
  releaseIdentityCache.clear();
}

/**
 * Hash the executable an operator pinned, WITHOUT copying it.
 *
 * Fixed-path launches must still take part in the shared domain: they are the
 * exact bytes that will write the cache, so their content identity decides
 * whether another runtime may start. They are exempt only from automatic
 * switching, never from coordination. Siblings are optional because a pinned
 * binary need not sit in a full release layout.
 */
export async function captureTraexExecutableIdentity(executablePath: string): Promise<TraexRuntimeContent> {
  const dir = releaseDirForExecutable(executablePath);
  const helperCandidate = join(dir, 'traex-code-mode-host');
  const installationCandidate = join(dir, 'trae-installation.json');
  const helper = resolveOptionalReleaseFile(helperCandidate);
  const installation = resolveOptionalReleaseFile(installationCandidate);
  const sourceSignature = statSignature([executablePath, helper, installation]);
  const hashes = {
    traex: await sha256File(executablePath),
    ...(helper ? { helper: await sha256File(helper) } : {}),
    ...(installation ? { installation: await sha256File(installation) } : {}),
  };
  const sourceInstallIdentity = resolveInstallIdentity(executablePath);
  return {
    comboKey: comboKeyFromHashes(hashes),
    dir,
    traexPath: executablePath,
    ...(sourceSignature ? { sourceSignature } : {}),
    ...(sourceInstallIdentity ? { sourceInstallIdentity } : {}),
    ...(helper ? { helperPath: helper } : {}),
    ...(installation ? { installationPath: installation } : {}),
    reused: false,
    snapshot: false,
  };
}

function snapshotPaths(dir: string) {
  return {
    manifest: join(dir, TRAEX_SNAPSHOT_MANIFEST),
    complete: join(dir, TRAEX_SNAPSHOT_COMPLETE),
    traex: join(dir, 'traex'),
    helper: join(dir, 'traex-code-mode-host'),
    installation: join(dir, 'trae-installation.json'),
  };
}

function readManifest(dir: string): TraexSnapshotManifest | undefined {
  try {
    const bytes = readBoundedRegularFile(snapshotPaths(dir).manifest);
    if (!bytes) return undefined;
    const parsed = JSON.parse(bytes.toString('utf8')) as TraexSnapshotManifest;
    if (parsed.version !== SNAPSHOT_VERSION || parsed.verified !== true) return undefined;
    if (typeof parsed.comboKey !== 'string' || parsed.comboKey.length === 0) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function manifestMatches(manifest: TraexSnapshotManifest, identity: TraexReleaseIdentity): boolean {
  if (manifest.comboKey !== identity.comboKey) return false;
  if (manifest.traex.sha256 !== identity.hashes.traex) return false;
  if ((manifest.helper?.sha256 ?? undefined) !== identity.hashes.helper) return false;
  if ((manifest.installation?.sha256 ?? undefined) !== identity.hashes.installation) return false;
  return true;
}

function snapshotFromDir(
  dir: string,
  manifest: TraexSnapshotManifest,
  reused: boolean,
  sourceInstallIdentity?: ExecutableIdentity,
  sourceSignature?: string,
): TraexSnapshot {
  const paths = snapshotPaths(dir);
  return {
    comboKey: manifest.comboKey,
    dir,
    traexPath: paths.traex,
    ...(manifest.helper ? { helperPath: paths.helper } : {}),
    ...(manifest.installation ? { installationPath: paths.installation } : {}),
    manifest,
    reused,
    snapshot: true,
    ...(sourceInstallIdentity ? { sourceInstallIdentity } : {}),
    ...(sourceSignature ? { sourceSignature } : {}),
  };
}

/** Reuse only when the published snapshot still carries the same verified
 *  identity. Size/ino drift means an external rewrite; re-materialise. */
function reusableSnapshot(dir: string, identity: TraexReleaseIdentity): TraexSnapshot | undefined {
  const paths = snapshotPaths(dir);
  if (!existsSync(paths.complete)) return undefined;
  const manifest = readManifest(dir);
  if (!manifest || !manifestMatches(manifest, identity)) return undefined;
  try {
    const st = statSync(paths.traex, { bigint: true });
    if (`${st.dev}:${st.ino}` !== manifest.traex.devIno) return undefined;
    if (Number(st.size) !== manifest.traex.size) return undefined;
    if (manifest.helper && !existsSync(paths.helper)) return undefined;
    if (manifest.installation && !existsSync(paths.installation)) return undefined;
  } catch {
    return undefined;
  }
  return snapshotFromDir(dir, manifest, true, identity.sourceInstallIdentity, identity.sourceSignature);
}

/**
 * Load a historical snapshot by content identity for cohort-following.
 *
 * A new start may follow the exact content an in-flight runtime already runs
 * (same `comboKey`), which is safe because they share identical bytes. The
 * path comes from the registry, so it must never be trusted blindly: the
 * resolved directory must be a direct child of the snapshot root named by the
 * expected key, and its manifest/stat/hash proof must all still hold. Any
 * failure returns `undefined` (the caller then keeps the bounded wait).
 *
 * The returned snapshot deliberately carries NO `sourceInstallIdentity`: it is
 * not the current disk install, and copying that identity onto the follower's
 * attestation would make the install watcher treat the old content as current
 * and never upgrade.
 */
export async function loadVerifiedTraexSnapshot(input: {
  snapshotDir: string;
  expectedComboKey: string;
  snapshotsRoot?: string;
}): Promise<TraexSnapshot | undefined> {
  if (!input.expectedComboKey) return undefined;
  let realRoot: string;
  let realDir: string;
  try {
    realRoot = realpathSync(input.snapshotsRoot ?? defaultTraexSnapshotRoot());
    realDir = realpathSync(input.snapshotDir);
  } catch {
    return undefined;
  }
  // Trust boundary: only a direct child of the snapshot root, named exactly by
  // the content key. Rejects traversal, symlinked install dirs, and anything
  // that is not a BotMux snapshot.
  if (dirname(realDir) !== realRoot || basename(realDir) !== input.expectedComboKey) return undefined;
  const paths = snapshotPaths(realDir);
  try {
    if (readFileSync(paths.complete, 'utf8').trim() !== input.expectedComboKey) return undefined;
  } catch {
    return undefined;
  }
  const manifest = readManifest(realDir);
  if (!manifest || !traexManifestComboIsConsistent(manifest) || manifest.comboKey !== input.expectedComboKey) {
    return undefined;
  }
  try {
    const traexStat = statSync(paths.traex, { bigint: true });
    if (`${traexStat.dev}:${traexStat.ino}` !== manifest.traex.devIno
      || Number(traexStat.size) !== manifest.traex.size) return undefined;
    if (manifest.helper) {
      const helperStat = statSync(paths.helper, { bigint: true });
      if (`${helperStat.dev}:${helperStat.ino}` !== manifest.helper.devIno
        || Number(helperStat.size) !== manifest.helper.size) return undefined;
    }
    if (manifest.installation) {
      const installationStat = statSync(paths.installation, { bigint: true });
      if (`${installationStat.dev}:${installationStat.ino}` !== manifest.installation.devIno
        || Number(installationStat.size) !== manifest.installation.size) return undefined;
    }
  } catch {
    return undefined;
  }
  const hashes = {
    traex: manifest.traex.sha256,
    ...(manifest.helper ? { helper: manifest.helper.sha256 } : {}),
    ...(manifest.installation ? { installation: manifest.installation.sha256 } : {}),
  };
  if (!(await traexSnapshotBytesStillMatch(realDir, hashes))) return undefined;
  return snapshotFromDir(realDir, manifest, true);
}

function fileStat(path: string): ReleaseFileStat {
  const st = statSync(path, { bigint: true });
  return { devIno: `${st.dev}:${st.ino}`, size: Number(st.size), mtimeNs: st.mtimeNs.toString() };
}

interface CopyResult {
  ok: boolean;
  mismatch?: string;
}

async function copyAndVerify(
  tmpDir: string,
  identity: TraexReleaseIdentity,
): Promise<CopyResult> {
  const target = snapshotPaths(tmpDir);
  const files: Array<{ src: string; dst: string; expected: string; mode: number }> = [
    { src: identity.traex, dst: target.traex, expected: identity.hashes.traex, mode: 0o755 },
  ];
  if (identity.helper && identity.hashes.helper) {
    files.push({ src: identity.helper, dst: target.helper, expected: identity.hashes.helper, mode: 0o755 });
  }
  if (identity.installation && identity.hashes.installation) {
    files.push({ src: identity.installation, dst: target.installation, expected: identity.hashes.installation, mode: 0o644 });
  }
  for (const file of files) {
    await fsp.copyFile(file.src, file.dst);
    await fsp.chmod(file.dst, file.mode);
  }
  const copied = {
    traex: await sha256File(target.traex),
    ...(identity.helper ? { helper: await sha256File(target.helper) } : {}),
    ...(identity.installation ? { installation: await sha256File(target.installation) } : {}),
  };
  if (copied.traex !== identity.hashes.traex) return { ok: false, mismatch: 'traex' };
  if (copied.helper !== identity.hashes.helper) return { ok: false, mismatch: 'helper' };
  if (copied.installation !== identity.hashes.installation) return { ok: false, mismatch: 'installation' };
  const copiedKey = comboKeyFromHashes(copied);
  if (copiedKey !== identity.comboKey) return { ok: false, mismatch: 'comboKey' };
  return { ok: true };
}

function buildManifest(
  identity: TraexReleaseIdentity,
  tmpDir: string,
  installation?: { sha256: string; size: number; devIno: string },
): TraexSnapshotManifest {
  const paths = snapshotPaths(tmpDir);
  return {
    version: SNAPSHOT_VERSION,
    comboKey: identity.comboKey,
    sourceReleaseDir: identity.releaseDir,
    ...(identity.sourceSignature ? { sourceSignature: identity.sourceSignature } : {}),
    traex: { sha256: identity.hashes.traex, ...fileStat(paths.traex) },
    ...(identity.helper && identity.hashes.helper
      ? { helper: { sha256: identity.hashes.helper, ...fileStat(paths.helper) } }
      : {}),
    ...(identity.installation && installation
      ? { installation }
      : {}),
    createdAt: new Date().toISOString(),
    verified: true,
  };
}

/**
 * Materialise (or reuse) the snapshot for the current content of `releaseDir`.
 *
 * Throws on unprovable identity, lock failure, copy failure or a source that
 * keeps changing. Callers must treat any throw as "do not start the CLI".
 */
export async function materializeTraexSnapshot(input: {
  releaseDir: string;
  /** Exact main executable to snapshot. Defaults to `<releaseDir>/traex`; an
   *  operator-pinned binary may live under another name. */
  executablePath?: string;
  snapshotsRoot?: string;
  /** Test seam: runs after the expected hashes are captured and before the
   *  copy starts, which is exactly the window an install switch can hit. */
  __testOnly_onCaptured?: (identity: TraexReleaseIdentity, attempt: number) => Promise<void> | void;
  /** Test seam: a real process may exec the outstanding lease in the narrow
   *  window between the first live-writer scan and quarantine. */
  __testOnly_beforeQuarantine?: () => Promise<void> | void;
}): Promise<TraexSnapshot> {
  const configuredRoot = input.snapshotsRoot ?? defaultTraexSnapshotRoot();
  await fsp.mkdir(configuredRoot, { recursive: true });
  // Sandboxes mount the physical exec directory, without necessarily exposing
  // host aliases such as /home/u -> /data00/home/u. The CLI and its lazily
  // spawned code-mode host must both use paths visible inside that mount.
  const root = await fsp.realpath(configuredRoot);

  for (let attempt = 1; attempt <= MAX_MATERIALIZE_ATTEMPTS; attempt += 1) {
    const identity = await captureTraexReleaseIdentity(input.releaseDir, input.executablePath);
    await input.__testOnly_onCaptured?.(identity, attempt);
    const finalDir = join(root, identity.comboKey);
    const existing = reusableSnapshot(finalDir, identity);
    if (existing) return existing;

    const lock = await withExclusiveFileLockAsync(
      join(root, `.lock-${identity.comboKey}`),
      SNAPSHOT_LOCK_TIMEOUT_MS,
      async (): Promise<{ kind: 'snapshot'; snapshot: TraexSnapshot } | { kind: 'retry' }> => {
        const raced = reusableSnapshot(finalDir, identity);
        if (raced) return { kind: 'snapshot', snapshot: raced };

        const tmpDir = join(
          root,
          `.tmp-${identity.comboKey}-${process.pid}-${Date.now()}-${attempt}`,
        );
        try {
          await fsp.rm(tmpDir, { recursive: true, force: true });
          await fsp.mkdir(tmpDir, { recursive: true });
          const copied = await copyAndVerify(tmpDir, identity);
          if (!copied.ok) {
            await fsp.rm(tmpDir, { recursive: true, force: true });
            return { kind: 'retry' };
          }
          const installation = identity.installation
            ? { sha256: identity.hashes.installation!, ...fileStat(snapshotPaths(tmpDir).installation) }
            : undefined;
          const manifest = buildManifest(identity, tmpDir, installation);
          writeFileSync(snapshotPaths(tmpDir).manifest, JSON.stringify(manifest), 'utf8');
          writeFileSync(snapshotPaths(tmpDir).complete, `${identity.comboKey}\n`, 'utf8');
          const winner = reusableSnapshot(finalDir, identity);
          if (winner) {
            await fsp.rm(tmpDir, { recursive: true, force: true });
            return { kind: 'snapshot', snapshot: winner };
          }
          // A corrupt/drifting finalDir must be quarantined, not deleted. Any
          // live writer (or an unreadable /proc) blocks this repair so a proc
          // path move cannot make an old runtime look gone.
          const finalDirPresent = (() => {
            try {
              lstatSync(finalDir);
              return true;
            } catch (err) {
              const code = (err as NodeJS.ErrnoException).code;
              if (code === 'ENOENT' || code === 'ENOTDIR') return false;
              throw err;
            }
          })();
          const writers = finalDirPresent ? findProcessesRunningUnder(finalDir) : [];
          if (finalDirPresent && (writers === undefined || writers.length > 0)) {
            throw new Error(`snapshot publish blocked by a live writer or unprovable process scan at ${finalDir}`);
          }
          const staleDir = join(root, `.stale-${identity.comboKey}-${randomUUID()}`);
          await input.__testOnly_beforeQuarantine?.();
          let quarantined = false;
          try {
            try {
              renameSync(finalDir, staleDir);
              quarantined = true;
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
            }
            if (quarantined) {
              // A pre-existing lease is not covered by this materialization
              // lock and may have exec'd after the first scan. Its executable
              // now resolves under staleDir. Never publish/delete over that
              // live image: put the original path back and fail this repair.
              const racedWriters = findProcessesRunningUnder(staleDir);
              if (racedWriters === undefined || racedWriters.length > 0) {
                try {
                  renameSync(staleDir, finalDir);
                  quarantined = false;
                } catch { /* keep the quarantined recovery evidence */ }
                throw new Error(`snapshot publish blocked by an exec during quarantine at ${finalDir}`);
              }
            }
            try {
              renameSync(tmpDir, finalDir);
            } catch (err) {
              // Another process published the same combination first. That is
              // fine only if its manifest is the identity we verified.
              const code = (err as NodeJS.ErrnoException).code;
              if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EISDIR') {
                await fsp.rm(tmpDir, { recursive: true, force: true });
                const raced = reusableSnapshot(finalDir, identity);
                if (raced) {
                  if (quarantined) { try { rmSync(staleDir, { recursive: true, force: true }); } catch { /* best effort */ } }
                  return { kind: 'snapshot', snapshot: raced };
                }
              }
              if (quarantined && !existsSync(finalDir)) {
                try { renameSync(staleDir, finalDir); } catch { /* keep backup */ }
              }
              throw err;
            }
            if (quarantined) { try { rmSync(staleDir, { recursive: true, force: true }); } catch { /* best effort */ } }
          } catch (err) {
            if (quarantined && !existsSync(finalDir)) {
              try { renameSync(staleDir, finalDir); } catch { /* keep backup */ }
            }
            throw err;
          }
          return { kind: 'snapshot', snapshot: snapshotFromDir(finalDir, manifest, false, identity.sourceInstallIdentity, identity.sourceSignature) };
        } catch (err) {
          try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
          throw err;
        }
      },
    );
    if (!lock.acquired) {
      throw new Error(
        `cannot coordinate TRAE snapshot materialisation for ${basename(identity.releaseDir)}: `
        + (lock.reason === 'error' ? lock.detail ?? 'lock error' : lock.reason),
      );
    }
    if (lock.value.kind === 'snapshot') return lock.value.snapshot;
    // The copies disagreed with the captured identity. Drop the stat-keyed
    // cache so the next attempt hashes the source again instead of repeating
    // the same stale expectation, then capture again.
    releaseIdentityCache.delete(releaseIdentityCacheKey(input.releaseDir, input.executablePath));
  }
  throw new Error(
    `TRAE install content kept changing while snapshotting ${input.releaseDir}; refusing to start`,
  );
}
