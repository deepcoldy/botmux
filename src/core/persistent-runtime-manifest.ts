import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isRuntimeBuildId } from '../utils/runtime-build-id.js';

export const PERSISTENT_RUNTIME_MANIFEST = '.botmux-runtime.json';
export const PERSISTENT_RUNTIME_SCHEMA_VERSION = 2;

const FINGERPRINT = /^[a-f0-9]{64}$/;
const BIGINT = /^\d+$/;

export interface PersistentRuntimeContentCheck {
  path: string;
  ctimeNs: string;
  sha256: string;
}

export interface PersistentRuntimeManifest {
  schemaVersion: typeof PERSISTENT_RUNTIME_SCHEMA_VERSION;
  buildId: string;
  /** Canonical development checkout captured before any staging work. */
  sourceRoot: string;
  sourceFingerprint: string;
  /** Content checks for source files that were inside the filesystem's
   * same-timestamp rewrite window at the initial inventory. */
  sourceContentChecks: PersistentRuntimeContentCheck[];
  artifactFingerprint: string;
  /** Content checks for files still inside the same-timestamp rewrite window at
   * the final private-staging inventory. Later writes must advance ctime. */
  artifactContentChecks: PersistentRuntimeContentCheck[];
  /** Effective source version captured at staging; used after the checkout is gone. */
  effectiveVersion: string;
}

/** The identity is path-shaped so deletion cannot silently downgrade a release
 * to a source checkout. Manifest readers additionally validate the real target. */
export function isPersistentRuntime(root: string): boolean {
  return /^[a-f0-9]{64}-[a-f0-9]{64}$/.test(basename(resolve(root)));
}

function validContentChecks(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 1_000_000 && value.every(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const check = item as Record<string, unknown>;
    return typeof check.path === 'string' && check.path.length > 0 && !isAbsolute(check.path)
      && check.path !== '..' && !check.path.startsWith('../') && !check.path.startsWith('..\\')
      && typeof check.ctimeNs === 'string' && BIGINT.test(check.ctimeNs)
      && typeof check.sha256 === 'string' && FINGERPRINT.test(check.sha256);
  });
}

/** Read only the manifest's identity, not the full artifact. Callers that need
 * integrity must still run assertPersistentRuntime; this lightweight read is for
 * update/ownership/version routing and fails closed on malformed metadata. */
export function readPersistentRuntimeManifest(root: string): PersistentRuntimeManifest | undefined {
  try {
    if (!isPersistentRuntime(root)) return undefined;
    const raw: unknown = JSON.parse(readFileSync(join(root, PERSISTENT_RUNTIME_MANIFEST), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const value = raw as Record<string, unknown>;
    if (value.schemaVersion !== PERSISTENT_RUNTIME_SCHEMA_VERSION
      || !isRuntimeBuildId(value.buildId)
      || typeof value.sourceRoot !== 'string' || !isAbsolute(value.sourceRoot)
      || typeof value.sourceFingerprint !== 'string' || !FINGERPRINT.test(value.sourceFingerprint)
      || !validContentChecks(value.sourceContentChecks)
      || typeof value.artifactFingerprint !== 'string' || !FINGERPRINT.test(value.artifactFingerprint)
      || !validContentChecks(value.artifactContentChecks)
      || typeof value.effectiveVersion !== 'string' || value.effectiveVersion.length === 0
      || value.effectiveVersion.length > 128 || value.effectiveVersion.includes('\0')) return undefined;
    if (basename(realpathSync(root)) !== value.buildId + '-' + value.sourceFingerprint) return undefined;
    return value as unknown as PersistentRuntimeManifest;
  } catch {
    return undefined;
  }
}

/** Map a direct dist entry in a validated release back to its source entry.
 * Only `<release>/dist/<file>` is accepted; arbitrary files and malformed or
 * unrelated release-looking directories never acquire source ownership. */
export function persistentRuntimeSourceEntry(entry: string): string | undefined {
  if (!isAbsolute(entry)) return undefined;
  const normalized = resolve(entry);
  if (basename(dirname(normalized)) !== 'dist') return undefined;
  const releaseRoot = dirname(dirname(normalized));
  const manifest = readPersistentRuntimeManifest(releaseRoot);
  return manifest ? join(manifest.sourceRoot, 'dist', basename(normalized)) : undefined;
}
