/**
 * Read-only identity helpers for TRAE snapshots created by older Botmux
 * versions.
 *
 * New sessions launch the configured executable directly and never materialize
 * a snapshot. These helpers remain so an upgrade can recognize a still-running
 * legacy snapshot, compare it with the install selected for that session, and
 * let the idle install-change reclaim retire it safely.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  promises as fsp,
  fstatSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';

import { resolveInstallIdentity, type ExecutableIdentity } from './cli-install-identity.js';

export const TRAEX_SNAPSHOT_MANIFEST = 'manifest.json';
export const TRAEX_SNAPSHOT_COMPLETE = '.complete';
const SNAPSHOT_VERSION = 1;

export interface TraexReleaseIdentity {
  releaseDir: string;
  traex: string;
  helper?: string;
  installation?: string;
  hashes: { traex: string; helper?: string; installation?: string };
  comboKey: string;
  /** Stat signature of the source files at capture time. */
  sourceSignature?: string;
  /** Identity of the source install entry captured with the content hashes. */
  sourceInstallIdentity?: ExecutableIdentity;
}

export interface TraexSnapshotManifest {
  version: number;
  comboKey: string;
  sourceReleaseDir: string;
  /** Stat signature of the source files when the legacy snapshot was created. */
  sourceSignature?: string;
  /** Older v1 manifests may lack the published copy's mtime. Such snapshots
   *  remain recognizable, but cannot prove a reattached install-change reclaim. */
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

/** Release directory for a resolved CLI executable. */
export function releaseDirForExecutable(executablePath: string): string {
  return join(executablePath, '..');
}

/** Content-only key recorded by legacy snapshot manifests. */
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

interface CachedReleaseIdentity {
  signature: string;
  identity: TraexReleaseIdentity;
}

const releaseIdentityCache = new Map<string, CachedReleaseIdentity>();

/** One release directory can be read through different leaves, so the cache
 *  key includes the exact main-executable path. */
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
 * (ENOENT/ENOTDIR → `-`). Any other stat failure makes the signature
 * unprovable, so callers cannot mistake an unreadable sibling for no content.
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

/** Resolve an optional release sibling without collapsing permission or I/O
 *  errors into "absent". */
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

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function isSha256Digest(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

/** A legacy manifest's comboKey must match its own recorded content hashes. */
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

/** Stronger change witness for the last-moment content proof. ctimeNs cannot
 *  be restored by userspace after a same-size rewrite with preserved mtime. */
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

/** Read provenance only from a complete, verified legacy snapshot. */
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

/** Capture source content for a legacy snapshot comparison. This hashes the
 *  selected install in place; it never copies or publishes executable files. */
export async function captureTraexReleaseIdentity(
  releaseDir: string,
  executablePath?: string,
  options: { attempt?: number; onBeforeHash?: () => Promise<void> | void; skipCache?: boolean } = {},
): Promise<TraexReleaseIdentity> {
  const traex = executablePath ?? join(releaseDir, 'traex');
  if (!existsSync(traex)) throw new Error(`TRAE release is missing its main executable: ${traex}`);
  const helperCandidate = join(releaseDir, 'traex-code-mode-host');
  const installationCandidate = join(releaseDir, 'trae-installation.json');
  const helper = resolveOptionalReleaseFile(helperCandidate);
  const installation = resolveOptionalReleaseFile(installationCandidate);

  const signature = statSignature([traex, helper, installation]);
  const sourceInstallIdentity = resolveInstallIdentity(traex);
  const cacheKey = releaseIdentityCacheKey(releaseDir, executablePath);
  if (signature) {
    const cached = options.skipCache ? undefined : releaseIdentityCache.get(cacheKey);
    if (cached && cached.signature === signature) {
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

function snapshotPaths(dir: string) {
  return {
    manifest: join(dir, TRAEX_SNAPSHOT_MANIFEST),
    complete: join(dir, TRAEX_SNAPSHOT_COMPLETE),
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
