import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const hashes = new Map();
export class UnsupportedWorkerInput extends Error {}
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const ownedSnapshots = new Set();
let exitCleanupRegistered = false;

/** Uniform removal for normal teardown, creation failure and process exit. */
export function removeWorkerSnapshot(root) {
  if (!existsSync(root)) return;
  snapshotPermissions(root, false);
  rmSync(root, { recursive: true, force: true });
}

function disposeWorkerSnapshotsAtExit() {
  for (const root of [...ownedSnapshots]) removeWorkerSnapshot(root);
  ownedSnapshots.clear();
}

/** Return the normal teardown function. A failed removal stays registered so
 * the exit handler retries instead of silently dropping the last fallback. */
function registerWorkerSnapshot(root) {
  ownedSnapshots.add(root);
  if (!exitCleanupRegistered) {
    process.once('exit', disposeWorkerSnapshotsAtExit);
    exitCleanupRegistered = true;
  }
  let active = true;
  return () => {
    if (!active) return;
    removeWorkerSnapshot(root);
    active = false;
    ownedSnapshots.delete(root);
    if (ownedSnapshots.size === 0 && exitCleanupRegistered) {
      process.removeListener('exit', disposeWorkerSnapshotsAtExit);
      exitCleanupRegistered = false;
    }
  };
}

function fingerprint(root, directory, inputs) {
  const paths = [];
  function visit(relative) {
    for (const item of readdirSync(join(root, directory, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${item.name}` : item.name;
      if (item.isSymbolicLink()) throw new UnsupportedWorkerInput('worker fixture source/artifact symlinks require source execution');
      if (item.isDirectory()) visit(path);
      else if (item.isFile()) paths.push([path, join(root, directory, path)]);
    }
  }
  visit(''); paths.sort(([a], [b]) => a.localeCompare(b));
  for (const name of inputs) paths.push([`@root/${name}`, join(root, name)]);
  let settled = true;
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const signature = paths.map(([path, absolute]) => {
    const stat = statSync(absolute, { bigint: true });
    if (stat.mtimeNs === undefined || stat.ctimeNs === undefined) settled = false;
    else if (nowNs - stat.ctimeNs < 1_000_000_000n || nowNs - stat.mtimeNs < 1_000_000_000n) settled = false;
    return `${path}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  }).join('\n');
  const revision = createHash('sha256').update(signature).digest('hex');
  const key = `${root}\0${directory}`;
  const previous = hashes.get(key);
  if (settled && previous?.revision === revision) return previous;
  const hash = createHash('sha256');
  for (const [path, absolute] of paths) {
    const bytes = readFileSync(absolute);
    hash.update(`${Buffer.byteLength(path)}:${path}:${bytes.length}:`); hash.update(bytes);
  }
  const result = { id: hash.digest('hex'), revision };
  if (settled) hashes.set(key, result);
  else hashes.delete(key);
  return result;
}
export function workerSourceIdentity(root) {
  const inputs = ['package.json', 'bun.lock', ...readdirSync(root).filter(name => /^tsconfig.*\.json$/.test(name)).sort()];
  // Preserve the identity used by source execution when the normal build exists.
  if (existsSync(join(root, 'dist', '.runtime-build-id'))) inputs.push('dist/.runtime-build-id');
  return fingerprint(root, 'src', inputs);
}
export function workerArtifactIdentity(root) { return fingerprint(root, 'dist', ['package.json']); }

export function snapshotPermissions(root, readonly) {
  chmodSync(root, readonly ? 0o555 : 0o700);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) snapshotPermissions(path, readonly);
    else if (entry.isFile() && readonly) chmodSync(path, (statSync(path).mode & 0o111) | 0o444);
  }
}
function copyAssets(source, output) {
  mkdirSync(output, { recursive: true });
  for (const item of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, item.name), to = join(output, item.name);
    if (item.isDirectory()) copyAssets(from, to);
    else if (!/\.(?:[cm]?tsx?)$/.test(item.name)) cpSync(from, to);
  }
}

/**
 * Compiling the copied src tree can exceed 60s on an oversubscribed CI runner
 * (the Bun leg runs several file processes concurrently on 2-4 vCPUs). Runner
 * setup hooks must use the strictly larger shared budget below: the compiler's
 * own timeout first kills its detached process group and removes the temporary
 * snapshot, then Bun/Vitest may apply its outer hook timeout. A shorter or equal
 * outer budget instead lets the runner SIGTERM the fixture at 60s and leave a
 * dangling compiler, as in the traex-session-rename-hold failures (#4581).
 */
export const WORKER_SNAPSHOT_COMPILE_TIMEOUT_MS = 120_000;
export const WORKER_TEST_MODULES_SETUP_TIMEOUT_MS = WORKER_SNAPSHOT_COMPILE_TIMEOUT_MS + 60_000;

/** Emits into a private source copy, never the checkout's dist. */
export function createWorkerSnapshot(root, node, afterSourceCopy, shared) {
  const identity = workerSourceIdentity(root);
  const target = mkdtempSync(join(shared ?? tmpdir(), 'botmux-worker-modules-'));
  try {
    cpSync(join(root, 'src'), join(target, 'src'), { recursive: true });
    for (const name of ['package.json', 'bun.lock', ...readdirSync(root).filter(name => /^tsconfig.*\.json$/.test(name))]) {
      cpSync(join(root, name), join(target, name));
    }
    if (existsSync(join(root, 'dist', '.runtime-build-id'))) {
      mkdirSync(join(target, 'dist')); cpSync(join(root, 'dist', '.runtime-build-id'), join(target, 'dist', '.runtime-build-id'));
    }
    if (workerSourceIdentity(target).id !== identity.id || JSON.stringify(workerSourceIdentity(root)) !== JSON.stringify(identity)) {
      throw new Error('worker source changed while snapshotting; rerun the test');
    }
    snapshotPermissions(join(target, 'src'), true);
    afterSourceCopy?.(target);
    const dependencies = existsSync(join(root, 'node_modules')) ? join(root, 'node_modules') : join(repoRoot, 'node_modules');
    symlinkSync(dependencies, join(target, 'node_modules'), 'junction');
    const emitted = spawnSync(node, [join(repoRoot, 'scripts', 'tsc.mjs'), '--noCheck', '--noEmit', 'false',
      '--declaration', 'false', '--declarationMap', 'false', '--incremental', 'false',
      '--rootDir', join(target, 'src'), '--outDir', join(target, 'dist'), '-p', join(target, 'tsconfig.json')],
      { cwd: target, env: process.env, encoding: 'utf8', timeout: WORKER_SNAPSHOT_COMPILE_TIMEOUT_MS, detached: process.platform !== 'win32' });
    // The compiler wrapper launches its own child. A timeout must stop that
    // private process group before its temporary output is removed.
    if (emitted.error && process.platform !== 'win32' && emitted.pid) {
      try { process.kill(-emitted.pid, 'SIGKILL'); } catch { /* already exited */ }
    }
    if (emitted.error || emitted.status !== 0) throw new Error(`worker fixture emit failed (status=${emitted.status}, signal=${emitted.signal}): ${emitted.error ?? emitted.stderr + emitted.stdout}`);
    if (JSON.stringify(workerSourceIdentity(root)) !== JSON.stringify(identity)) {
      throw new Error('worker source changed during fixture compilation; rerun the test');
    }
    copyAssets(join(target, 'src'), join(target, 'dist'));
    snapshotPermissions(target, true);
    const snapshot = { root: target, source: identity, artifact: workerArtifactIdentity(target) };
    return { ...snapshot, cleanup: shared ? () => {} : registerWorkerSnapshot(target) };
  } catch (error) {
    removeWorkerSnapshot(target);
    throw error;
  }
}

function lockHolderAlive(lock) {
  try {
    const pid = Number(readFileSync(lock, 'utf8'));
    if (pid > 0) process.kill(pid, 0);
    return true; // empty while its owner is still writing the pid
  } catch (error) { return error.code !== 'ESRCH'; }
}

/**
 * One compiled snapshot per source identity for a whole Bun-leg run.
 *
 * Emitting src costs 60+ CPU seconds and every worker fixture file used to pay
 * it again. The runner names a run-private directory (and removes it at exit);
 * the first process compiles there under an exclusive lock, the others wait for
 * its ready record. The tree is read-only, and each consumer re-hashes it before
 * use, so a file never runs against anything but a compile of its own sources.
 */
export function sharedWorkerSnapshot(directory, root, node) {
  const source = workerSourceIdentity(root);
  const ready = join(directory, `${source.id}.json`), lock = join(directory, `${source.id}.lock`);
  const deadline = Date.now() + WORKER_SNAPSHOT_COMPILE_TIMEOUT_MS;
  mkdirSync(directory, { recursive: true });
  while (Date.now() < deadline) {
    if (existsSync(ready)) {
      const record = JSON.parse(readFileSync(ready, 'utf8'));
      const artifact = workerArtifactIdentity(record.root);
      if (artifact.id !== record.artifact) throw new Error('shared worker snapshot changed after it was published; rerun the test');
      return { root: record.root, source, artifact, cleanup() {} };
    }
    let owner = true;
    try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; owner = false; }
    if (owner) {
      try {
        const snapshot = createWorkerSnapshot(root, node, undefined, directory);
        writeFileSync(`${ready}.tmp`, JSON.stringify({ root: snapshot.root, artifact: snapshot.artifact.id }));
        renameSync(`${ready}.tmp`, ready);
        return snapshot;
      } finally { rmSync(lock, { force: true }); }
    }
    // A killed compiler leaves its lock. Two waiters clearing it at once only
    // costs a second compile: each emits privately and publishes by rename.
    if (!lockHolderAlive(lock)) rmSync(lock, { force: true });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  // The compiling process is starved: do not fail this file for it.
  return createWorkerSnapshot(root, node);
}
