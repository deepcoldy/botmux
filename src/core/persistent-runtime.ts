import { createHash, randomUUID } from 'node:crypto';
import { constants, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { collectCompiledRuntimeEntries, computeRuntimeBuildId, isRuntimeBuildId } from '../utils/runtime-build-id.js';
import { inspectRuntimeFiles } from './runtime-file-health.js';
import type { DeploymentValidationPermit } from './deployment-validation.js';

export function guardPersistentDeployment(permit: DeploymentValidationPermit, root: string): DeploymentValidationPermit {
  const persistent = isPersistentRuntime(root);
  const assertCurrent = () => {
    permit.assertCurrent();
    if (persistent) assertPersistentRuntime(root);
  };
  assertCurrent();
  return { report: permit.report, assertCurrent };
}

const MANIFEST = '.botmux-runtime.json';
const DEPENDENCY_CACHES = new Set(['.cache', '.vite', '.vite-temp']);
const OWNED = new Set(['src', 'dist', 'scripts', 'test', 'docs', 'packages', 'licenses', '.github',
  'package.json', 'bun.lock', 'bunfig.toml', 'LICENSE', 'THIRD_PARTY_NOTICES.md']);
function owned(name: string): boolean {
  return OWNED.has(name) || /^tsconfig.*\.json$/.test(name) || /^vitest.*\.config\.ts$/.test(name);
}

/** Metadata includes ctime and inode as well as mtime: an in-place edit or a
 * dependency-directory replacement invalidates the source generation. atime is
 * excluded so normal execution and validation can reuse one claim. */
function inventory(root: string): string {
  const hash = createHash('sha256');
  const ancestors = new Set<string>();
  const visit = (path: string, dependencies: boolean) => {
    const actual = realpathSync(path);
    const stat = statSync(path, { bigint: true });
    const change = stat.isDirectory() ? [] : [String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)];
    hash.update(JSON.stringify([relative(root, path), relative(root, actual),
      String(stat.dev), String(stat.ino), String(stat.mode), ...change]));
    if (!stat.isDirectory()) return;
    if (ancestors.has(actual)) return;
    ancestors.add(actual);
    for (const name of readdirSync(path).sort()) {
      if (!dependencies && (name === 'node_modules' || name === '.git')) continue;
      if (dependencies && path === join(root, 'node_modules') && DEPENDENCY_CACHES.has(name)) continue;
      visit(join(path, name), dependencies);
    }
    ancestors.delete(actual);
  };
  for (const name of readdirSync(root).sort()) if (owned(name) || name === 'node_modules') visit(join(root, name), name === 'node_modules');
  return hash.digest('hex');
}

function existingRelease(root: string, sourceFingerprint: string): boolean {
  if (!existsSync(root)) return false;
  const manifest = JSON.parse(readFileSync(join(root, MANIFEST), 'utf8'));
  if (!isPersistentRuntime(root) || manifest.sourceFingerprint !== sourceFingerprint || manifest.artifactFingerprint !== inventory(root)) {
    throw new Error('persistent_runtime_release_changed');
  }
  return true;
}

/** Keep links within the dependency tree (notably .bin entrypoints) relative to
 * the copied tree. External workspace packages are copied, so no runtime link
 * escapes back into a development checkout or a shared dependency directory. */
function copyDependencies(source: string, target: string): void {
  const boundary = realpathSync(source);
  const outside = (path: string) => {
    const rel = relative(boundary, path);
    return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
  };
  const locations: { actual: string; target: string }[] = [];
  const collecting = new Set<string>();
  const collect = (from: string, to: string) => {
    const stat = lstatSync(from);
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
  const copy = (from: string, to: string) => cpSync(from, to, { recursive: true, dereference: false,
    verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
    filter: path => !(dirname(path) === boundary && DEPENDENCY_CACHES.has(basename(path))) });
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

export function isPersistentRuntime(root: string): boolean {
  // Identity is fixed by the selected path. Deletion or symlink replacement
  // must fail integrity checks, never downgrade a release to a source checkout.
  return /^[a-f0-9]{64}-[a-f0-9]{64}$/.test(basename(resolve(root)));
}

export function assertPersistentRuntime(root: string): void {
  try {
    const manifest = JSON.parse(readFileSync(join(root, MANIFEST), 'utf8'));
    if (manifest.schemaVersion !== 1 || !isRuntimeBuildId(manifest.buildId)
      || basename(realpathSync(root)) !== manifest.buildId + '-' + manifest.sourceFingerprint
      || readFileSync(join(root, 'dist/.runtime-build-id'), 'utf8').trim() !== manifest.buildId
      || manifest.artifactFingerprint !== inventory(root)) throw new Error('changed');
  } catch { throw new Error('persistent_runtime_release_changed'); }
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

/** Copy runtime files and dependencies, never link them back to a checkout.
 * Publish only a completely copied and checked generation. Existing generations
 * remain available to workers and deferred hooks until explicitly retired. */
export function stagePersistentRuntime(options: { sourceRoot: string; releasesDir?: string }): { root: string; buildId: string } {
  const sourceRoot = realpathSync(options.sourceRoot);
  const buildId = compiledBuildId(sourceRoot);
  if (isPersistentRuntime(sourceRoot)) { assertPersistentRuntime(sourceRoot); return { root: sourceRoot, buildId }; }
  let releasesDir = resolve(options.releasesDir ?? runtimeReleasesDir());
  mkdirSync(releasesDir, { recursive: true, mode: 0o700 });
  if (lstatSync(releasesDir).isSymbolicLink()) throw new Error('persistent_runtime_destination_symlink');
  releasesDir = realpathSync(releasesDir);
  const insideSource = relative(sourceRoot, releasesDir);
  if (!insideSource || (!isAbsolute(insideSource) && !insideSource.startsWith('..' + sep) && insideSource !== '..')) throw new Error('persistent_runtime_destination_inside_source');
  const sourceFingerprint = createHash('sha256').update(sourceRoot).update(inventory(sourceRoot)).digest('hex');
  const root = join(releasesDir, buildId + '-' + sourceFingerprint);
  if (existingRelease(root, sourceFingerprint)) return { root, buildId };
  const staging = root + '.staging-' + randomUUID();
  mkdirSync(staging, { mode: 0o700 });
  try {
    for (const name of readdirSync(sourceRoot)) {
      if (!owned(name)) continue;
      cpSync(join(sourceRoot, name), join(staging, name), { recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE,
        filter: path => basename(path) !== 'node_modules' && basename(path) !== '.git' });
    }
    const dependencies = join(sourceRoot, 'node_modules');
    if (!existsSync(dependencies)) throw new Error('persistent_runtime_dependencies_missing');
    copyDependencies(dependencies, join(staging, 'node_modules'));
    if (compiledBuildId(staging) !== buildId || compiledBuildId(sourceRoot) !== buildId) throw new Error('persistent_runtime_build_changed');
    const after = createHash('sha256').update(sourceRoot).update(inventory(sourceRoot)).digest('hex');
    if (sourceFingerprint !== after) throw new Error('persistent_runtime_source_changed');
    const artifactFingerprint = inventory(staging);
    writeFileSync(join(staging, MANIFEST), JSON.stringify({ schemaVersion: 1, buildId, sourceRoot, sourceFingerprint, artifactFingerprint }) + '\n', { mode: 0o600 });
    try { renameSync(staging, root); }
    catch (error) {
      if (!existingRelease(root, sourceFingerprint)) throw error;
      rmSync(staging, { recursive: true, force: true });
    }
    return { root, buildId };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}
