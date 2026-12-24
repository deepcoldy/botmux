import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, constants, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { collectCompiledRuntimeEntries, computeRuntimeBuildId, isRuntimeBuildId } from '../utils/runtime-build-id.js';
import { canFleetIdentityProvePidReuse, readFleetDurableProcessIdentity } from '../utils/process-identity.js';
import { resolveCurrentVersionAt } from '../utils/install-diagnostics.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { inspectRuntimeFiles } from './runtime-file-health.js';
import {
  isPersistentRuntime,
  PERSISTENT_RUNTIME_MANIFEST,
  PERSISTENT_RUNTIME_SCHEMA_VERSION,
  readPersistentRuntimeManifest,
} from './persistent-runtime-manifest.js';
import type { DeploymentValidationPermit } from './deployment-validation.js';
import type { PersistentRuntimeContentCheck, PersistentRuntimeManifest } from './persistent-runtime-manifest.js';

export { isPersistentRuntime };

export function guardPersistentDeployment(permit: DeploymentValidationPermit, root: string): DeploymentValidationPermit {
  const persistent = isPersistentRuntime(root);
  const assertCurrent = () => {
    permit.assertCurrent();
    if (persistent) assertPersistentRuntime(root);
  };
  assertCurrent();
  return { report: permit.report, assertCurrent };
}

const MANIFEST = PERSISTENT_RUNTIME_MANIFEST;
const STAGING_OWNER = '.botmux-staging-owner.json';
const DEPENDENCY_CACHES = new Set(['.cache', '.vite', '.vite-temp']);
const OWNED = new Set(['src', 'dist', 'scripts', 'test', 'docs', 'packages', 'licenses', '.github',
  'package.json', 'bun.lock', 'bunfig.toml', 'LICENSE', 'THIRD_PARTY_NOTICES.md']);
function owned(name: string): boolean {
  return OWNED.has(name) || /^tsconfig.*\.json$/.test(name) || /^vitest.*\.config\.ts$/.test(name);
}

/** ctime cannot be rolled back by utimes. Once a file is older than the most
 * conservative common filesystem timestamp granularity, a later write must
 * advance ctime and is visible to the stable metadata fingerprint. Within that
 * window, only a content digest distinguishes a same-size/same-timestamp write. */
const CONTENT_CHECK_WINDOW_NS = 2_000_000_000n;
interface InventoryResult {
  fingerprint: string;
  contentChecks: PersistentRuntimeContentCheck[];
}

function inventory(root: string, contentMode: 'none' | 'recent'): InventoryResult {
  const hash = createHash('sha256');
  const contentChecks: PersistentRuntimeContentCheck[] = [];
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const ancestors = new Set<string>();
  const visit = (path: string, dependencies: boolean, actualParent?: string) => {
    const link = lstatSync(path, { bigint: true });
    const stat = link.isSymbolicLink() ? statSync(path, { bigint: true }) : link;
    const actual = link.isSymbolicLink() ? realpathSync(path) : actualParent ?? path;
    const rel = relative(root, path);
    const metadata = [rel, relative(root, actual), String(stat.dev), String(stat.ino), String(stat.mode),
      ...(stat.isDirectory() ? [] : [String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)])];
    hash.update(JSON.stringify(metadata));
    if (stat.isFile() && contentMode === 'recent' && nowNs <= stat.ctimeNs + CONTENT_CHECK_WINDOW_NS) {
      contentChecks.push({
        path: rel, ctimeNs: String(stat.ctimeNs),
        sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
      });
    }
    if (!stat.isDirectory()) return;
    if (ancestors.has(actual)) return;
    ancestors.add(actual);
    for (const name of readdirSync(path).sort()) {
      if (!dependencies && (name === 'node_modules' || name === '.git')) continue;
      if (dependencies && path === join(root, 'node_modules') && DEPENDENCY_CACHES.has(name)) continue;
      visit(join(path, name), dependencies, join(actual, name));
    }
    ancestors.delete(actual);
  };
  for (const name of readdirSync(root).sort()) if (owned(name) || name === 'node_modules') visit(join(root, name), name === 'node_modules');
  return { fingerprint: hash.digest('hex'), contentChecks };
}

function verifyContentChecks(root: string, checks: readonly PersistentRuntimeContentCheck[], includeExpired: boolean): PersistentRuntimeContentCheck[] {
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const remaining: PersistentRuntimeContentCheck[] = [];
  for (const check of checks) {
    const file = resolve(root, check.path);
    const rel = relative(root, file);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('persistent_runtime_release_changed');
    const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
    if (actual !== check.sha256) throw new Error('persistent_runtime_release_changed');
    // Expiry does not erase evidence: the first post-window comparison is
    // mandatory and only its successful result may durably retire the check.
    if (includeExpired || nowNs <= BigInt(check.ctimeNs) + CONTENT_CHECK_WINDOW_NS) remaining.push(check);
  }
  return remaining;
}

function assertArtifactInventory(root: string, manifest: {
  artifactFingerprint: string;
  artifactContentChecks: readonly PersistentRuntimeContentCheck[];
}): PersistentRuntimeContentCheck[] {
  const stable = inventory(root, 'none');
  if (stable.fingerprint !== manifest.artifactFingerprint) throw new Error('persistent_runtime_release_changed');
  return verifyContentChecks(root, manifest.artifactContentChecks, false);
}

function retireVerifiedContentChecks(
  root: string,
  manifest: PersistentRuntimeManifest,
  sourceContentChecks: readonly PersistentRuntimeContentCheck[],
  artifactContentChecks: readonly PersistentRuntimeContentCheck[],
): void {
  if (sourceContentChecks.length === manifest.sourceContentChecks.length
    && artifactContentChecks.length === manifest.artifactContentChecks.length) return;
  // Atomic replacement means a crash leaves either the old checks (and therefore
  // another full comparison) or the successfully verified retirement, never a
  // half-written manifest that silently disables the boundary.
  atomicWriteFileSync(join(root, MANIFEST), JSON.stringify({
    ...manifest, sourceContentChecks, artifactContentChecks,
  }) + '\n', { mode: 0o600, followTargetSymlink: false });
}

function existingRelease(root: string, sourceFingerprint: string, sourceRoot: string): boolean {
  if (!existsSync(root)) return false;
  try {
    const manifest = readPersistentRuntimeManifest(root);
    if (!manifest || manifest.sourceFingerprint !== sourceFingerprint) throw new Error('changed');
    const sourceContentChecks = verifyContentChecks(sourceRoot, manifest.sourceContentChecks, false);
    const artifactContentChecks = assertArtifactInventory(root, manifest);
    retireVerifiedContentChecks(root, manifest, sourceContentChecks, artifactContentChecks);
  } catch { throw new Error('persistent_runtime_release_changed'); }
  return true;
}

/** Keep links within the dependency tree (notably .bin entrypoints) relative to
 * the copied tree. External workspace packages are copied, so no runtime link
 * escapes back into a development checkout or a shared dependency directory. */
function copyDependencies(source: string, target: string, afterCopy?: (source: string) => void): void {
  const boundary = realpathSync(source);
  const outside = (path: string) => {
    const rel = relative(boundary, path);
    return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
  };
  const locations: { actual: string; target: string }[] = [];
  const collecting = new Set<string>();
  const collect = (from: string, to: string) => {
    const stat = lstatSync(from);
    if (!stat.isSymbolicLink() && !stat.isDirectory()) return;
    const actual = realpathSync(from);
    if (stat.isSymbolicLink()) {
      if (!statSync(actual).isDirectory() || !outside(actual)) return;
      locations.push({ actual, target: to });
    } else if (!stat.isDirectory()) return;
    if (collecting.has(actual)) return;
    collecting.add(actual);
    for (const name of readdirSync(actual).sort()) {
      if (actual === boundary && DEPENDENCY_CACHES.has(name)) continue;
      collect(join(actual, name), join(to, name));
    }
    collecting.delete(actual);
  };
  collect(boundary, target);
  locations.sort((a, b) => b.actual.length - a.actual.length || a.target.length - b.target.length);
  const copy = (from: string, to: string) => {
    // GNU cp shares the same no-dereference/symlink-preserving contract but
    // avoids Node's per-entry cpSync overhead on the large Linux dependency
    // tree. BusyBox/invalid copies remove the partial target and fall back.
    const sourceStat = statSync(from);
    if (!sourceStat.isDirectory()) {
      cpSync(from, to, { dereference: false, mode: constants.COPYFILE_FICLONE });
      afterCopy?.(from);
      return;
    }
    const names = readdirSync(from).filter(name => !(from === boundary && DEPENDENCY_CACHES.has(name)));
    if (process.platform === 'linux' && names.length > 0) {
      const mode = sourceStat.mode & 0o7777;
      mkdirSync(to, { mode });
      const result = spawnSync('cp', ['-a', '--reflink=auto', '--', ...names.map(name => join(from, name)), to], { stdio: 'ignore' });
      if (!result.error && result.status === 0) {
        chmodSync(to, mode);
        afterCopy?.(from);
        return;
      }
      rmSync(to, { recursive: true, force: true });
    }
    cpSync(from, to, { recursive: true, dereference: false,
      verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
      filter: path => !(dirname(path) === boundary && DEPENDENCY_CACHES.has(basename(path))) });
    afterCopy?.(from);
  };
  copy(boundary, target);
  const ancestors = new Set<string>();
  const links = (from: string, to: string) => {
    const stat = lstatSync(from);
    if (stat.isSymbolicLink()) {
      const actual = realpathSync(from);
      const inside = relative(boundary, actual);
      unlinkSync(to);
      if (inside !== '..' && !inside.startsWith('..' + sep) && !isAbsolute(inside)) {
        // A link resolving to the dependency root itself (e.g. node_modules ->
        // node_modules) makes relative(...) empty; symlinkSync rejects an empty
        // target with ENOENT, and '.' is the correct link to its containing dir.
        const linkTarget = relative(dirname(to), join(target, inside)) || '.';
        symlinkSync(linkTarget, to, statSync(actual).isDirectory() ? 'dir' : 'file');
      } else {
        const location = locations.find(item => {
          const rel = relative(item.actual, actual);
          return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
        });
        const mapped = location ? join(location.target, relative(location.actual, actual)) : undefined;
        if (mapped && mapped !== to) {
          symlinkSync(relative(dirname(to), mapped) || '.', to, statSync(actual).isDirectory() ? 'dir' : 'file');
        } else {
          copy(actual, to);
          links(actual, to);
        }
      }
      return;
    }
    if (!stat.isDirectory()) return;
    const actual = realpathSync(from);
    if (ancestors.has(actual)) throw new Error('persistent_runtime_external_symlink_cycle');
    ancestors.add(actual);
    for (const name of readdirSync(from)) {
      if (from === boundary && DEPENDENCY_CACHES.has(name)) continue;
      links(join(from, name), join(to, name));
    }
    ancestors.delete(actual);
  };
  links(boundary, target);
}
export function runtimeReleasesDir(): string { return join(homedir(), '.botmux', 'releases'); }

export function assertPersistentRuntime(root: string): void {
  try {
    const manifest = readPersistentRuntimeManifest(root);
    if (!manifest || readFileSync(join(root, 'dist/.runtime-build-id'), 'utf8').trim() !== manifest.buildId) throw new Error('changed');
    const artifactContentChecks = assertArtifactInventory(root, manifest);
    retireVerifiedContentChecks(root, manifest, manifest.sourceContentChecks, artifactContentChecks);
  } catch { throw new Error('persistent_runtime_release_changed'); }
}

interface StagingProcessProbes {
  alive(pid: number): boolean;
  identity(pid: number): string | undefined;
}

function liveProcess(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException)?.code === 'EPERM'; }
}
function durableIdentity(pid: number): string | undefined {
  try { return readFleetDurableProcessIdentity(pid); } catch { return undefined; }
}

/** Reap only staging owned by a dead process, or by an old incarnation of a now
 * reused PID. Missing/invalid owner data and identity read failures stay inert:
 * a concurrent copy must never be deleted merely because cleanup cannot prove
 * it is dead. The owner file is deliberately outside inventory(). */
export function cleanupOrphanedPersistentStaging(releasesDir: string, probes: StagingProcessProbes = {
  alive: liveProcess, identity: durableIdentity,
}): void {
  for (const entry of readdirSync(releasesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.includes('.staging-')) continue;
    const staging = join(releasesDir, entry.name);
    let owner: { pid: number; identity: string };
    try {
      const raw: unknown = JSON.parse(readFileSync(join(staging, STAGING_OWNER), 'utf8'));
      const value = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
      if (!Number.isSafeInteger(value.pid) || (value.pid as number) <= 1
        || typeof value.identity !== 'string' || !value.identity) continue;
      owner = { pid: value.pid as number, identity: value.identity };
    } catch { continue; }
    try {
      if (probes.alive(owner.pid)) {
        const current = probes.identity(owner.pid);
        if (!current || current === owner.identity) continue;
        if (!canFleetIdentityProvePidReuse(owner.identity) || !canFleetIdentityProvePidReuse(current)) continue;
      }
      rmSync(staging, { recursive: true, force: true });
    } catch { /* A later deployment can retry; never fail closed by guessing. */ }
  }
}

function compiledBuildId(root: string): string {
  const declared = readFileSync(join(root, 'dist/.runtime-build-id'), 'utf8').trim();
  if (!isRuntimeBuildId(declared)) throw new Error('persistent_runtime_build_unknown');
  const health = inspectRuntimeFiles(join(root, 'dist/index-supervisor.js'));
  if (health.status === 'missing') throw new Error('persistent_runtime_files_missing: ' + health.paths.join(', '));
  const entries = collectCompiledRuntimeEntries(join(root, 'src'), join(root, 'dist'));
  if (!entries.length || computeRuntimeBuildId(entries) !== declared) throw new Error('persistent_runtime_build_changed');
  return declared;
}

const activeStagingCleanups = new Map<symbol, () => void>();
let stagingSignalsInstalled = false;
let stagingSignalDetach: ReturnType<typeof setImmediate> | undefined;

function onStagingSignal(code: number): void {
  if (stagingSignalDetach) { clearImmediate(stagingSignalDetach); stagingSignalDetach = undefined; }
  if (stagingSignalsInstalled) {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    stagingSignalsInstalled = false;
  }
  for (const cleanup of [...activeStagingCleanups.values()]) {
    try { cleanup(); } catch { /* Continue cleaning the other unique staging paths. */ }
  }
  process.exit(code);
}
function onSigint(): void { onStagingSignal(130); }
function onSigterm(): void { onStagingSignal(143); }
function detachStagingSignals(): void {
  if (stagingSignalDetach) { clearImmediate(stagingSignalDetach); stagingSignalDetach = undefined; }
  if (activeStagingCleanups.size > 0 || !stagingSignalsInstalled) return;
  process.removeListener('SIGINT', onSigint);
  process.removeListener('SIGTERM', onSigterm);
  stagingSignalsInstalled = false;
}

/** One shared pair of signal listeners covers every staging generation in this
 * process. Completed generations unregister their cleanup immediately; listeners
 * alone stay until the check phase so a signal queued during synchronous copying
 * is still acted on rather than swallowed by finally. */
function registerStagingCleanup(cleanup: () => void): (completed: boolean) => void {
  if (stagingSignalDetach) { clearImmediate(stagingSignalDetach); stagingSignalDetach = undefined; }
  if (!stagingSignalsInstalled) {
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    stagingSignalsInstalled = true;
  }
  const token = Symbol('staging');
  activeStagingCleanups.set(token, cleanup);
  return completed => {
    activeStagingCleanups.delete(token);
    if (!completed) { detachStagingSignals(); return; }
    if (activeStagingCleanups.size === 0 && stagingSignalsInstalled && !stagingSignalDetach) {
      stagingSignalDetach = setImmediate(() => {
        stagingSignalDetach = undefined;
        detachStagingSignals();
      });
      stagingSignalDetach.unref();
    }
  };
}

/** Copy runtime files and dependencies, never link them back to a checkout.
 * Publish only a completely copied and checked generation. Existing generations
 * remain available to workers and deferred hooks until explicitly retired. */
export function stagePersistentRuntime(options: {
  sourceRoot: string;
  releasesDir?: string;
  /** Test seam invoked after each completed copy operation, independent of backend. */
  afterCopy?: (source: string) => void;
}): { root: string; buildId: string } {
  const sourceRoot = realpathSync(options.sourceRoot);
  const buildId = compiledBuildId(sourceRoot);
  if (isPersistentRuntime(sourceRoot)) { assertPersistentRuntime(sourceRoot); return { root: sourceRoot, buildId }; }
  let releasesDir = resolve(options.releasesDir ?? runtimeReleasesDir());
  mkdirSync(releasesDir, { recursive: true, mode: 0o700 });
  if (lstatSync(releasesDir).isSymbolicLink()) throw new Error('persistent_runtime_destination_symlink');
  releasesDir = realpathSync(releasesDir);
  const insideSource = relative(sourceRoot, releasesDir);
  if (!insideSource || (!isAbsolute(insideSource) && !insideSource.startsWith('..' + sep) && insideSource !== '..')) throw new Error('persistent_runtime_destination_inside_source');
  cleanupOrphanedPersistentStaging(releasesDir);
  const sourceBefore = inventory(sourceRoot, 'recent');
  const sourceFingerprint = createHash('sha256').update(sourceRoot).update(sourceBefore.fingerprint).digest('hex');
  const root = join(releasesDir, buildId + '-' + sourceFingerprint);
  if (existingRelease(root, sourceFingerprint, sourceRoot)) return { root, buildId };
  const staging = root + '.staging-' + randomUUID();
  let stagingMayExist = true;
  let completed = false;
  const cleanup = () => { if (stagingMayExist) rmSync(staging, { recursive: true, force: true }); };
  const unregister = registerStagingCleanup(cleanup);
  try {
    mkdirSync(staging, { mode: 0o700 });
    writeFileSync(join(staging, STAGING_OWNER), JSON.stringify({ pid: process.pid, identity: durableIdentity(process.pid) ?? '' }) + '\n', { mode: 0o600 });
    for (const name of readdirSync(sourceRoot)) {
      if (!owned(name)) continue;
      cpSync(join(sourceRoot, name), join(staging, name), { recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE,
        filter: path => basename(path) !== 'node_modules' && basename(path) !== '.git' });
      options.afterCopy?.(join(sourceRoot, name));
    }
    const dependencies = join(sourceRoot, 'node_modules');
    if (!existsSync(dependencies)) throw new Error('persistent_runtime_dependencies_missing');
    copyDependencies(dependencies, join(staging, 'node_modules'), options.afterCopy);
    if (compiledBuildId(staging) !== buildId || compiledBuildId(sourceRoot) !== buildId) throw new Error('persistent_runtime_build_changed');
    const sourceAfter = inventory(sourceRoot, 'none');
    if (sourceBefore.fingerprint !== sourceAfter.fingerprint) throw new Error('persistent_runtime_source_changed');
    try { verifyContentChecks(sourceRoot, sourceBefore.contentChecks, true); }
    catch { throw new Error('persistent_runtime_source_changed'); }
    const artifact = inventory(staging, 'recent');
    const effectiveVersion = resolveCurrentVersionAt(sourceRoot);
    writeFileSync(join(staging, MANIFEST), JSON.stringify({
      schemaVersion: PERSISTENT_RUNTIME_SCHEMA_VERSION, buildId, sourceRoot, sourceFingerprint,
      sourceContentChecks: sourceBefore.contentChecks,
      artifactFingerprint: artifact.fingerprint,
      artifactContentChecks: artifact.contentChecks,
      effectiveVersion,
    }) + '\n', { mode: 0o600 });
    try {
      renameSync(staging, root);
      stagingMayExist = false;
    } catch (error) {
      if (!existingRelease(root, sourceFingerprint, sourceRoot)) throw error;
      cleanup();
      stagingMayExist = false;
    }
    // The owner is useful only while the staging suffix exists. It is excluded
    // from inventory, so best-effort removal cannot invalidate the publication.
    try { unlinkSync(join(root, STAGING_OWNER)); } catch { /* already absent */ }
    completed = true;
    return { root, buildId };
  } catch (error) {
    try { cleanup(); } catch { /* preserve the original deployment failure */ }
    throw error;
  } finally {
    unregister(completed);
  }
}
