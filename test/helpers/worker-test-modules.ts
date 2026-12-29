import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { join } from 'node:path';
import { afterAll } from 'vitest';
// @ts-expect-error Build metadata helper is shared with the JavaScript build entry.
import { createWorkerSnapshot, sharedWorkerSnapshot, workerSourceIdentity, workerArtifactIdentity, UnsupportedWorkerInput, WORKER_SNAPSHOT_COMPILE_TIMEOUT_MS, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS } from './worker-module-snapshot.mjs';
export { WORKER_SNAPSHOT_COMPILE_TIMEOUT_MS, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS };
import { attachTargetPersistenceAck, resolveBunExecutable, resolveNodeExecutable, spawnBunScript, spawnNodeTsScript } from './ts-runner.js';

const snapshots = new Map<string, { root: string; source: { id: string; revision: string }; artifact: { id: string; revision: string }; cleanup(): void }>();
const failedSnapshots = new Map<string, unknown>();
export function disposeWorkerTestModules(): void {
  for (const snapshot of snapshots.values()) snapshot.cleanup();
  snapshots.clear();
  failedSnapshots.clear();
}
/** Owners register cleanup once per test file, after their worker teardown. */
export function useWorkerTestModulesCleanup(): void {
  afterAll(() => { disposeWorkerTestModules(); });
}

/** Resolve once per fixture: bootstrap and hooks share one frozen module tree. */
export function workerTestModules(options: { root?: string; forceSource?: boolean; runtime?: 'node' | 'bun'; afterSourceCopy?: (root: string) => void } = {}) {
  const root = options.root ?? process.cwd();
  const nodeCommand = resolveNodeExecutable();
  if (!nodeCommand) throw new Error('node not found on PATH; worker fixtures require Node');
  const command = options.runtime === 'bun' ? resolveBunExecutable() : nodeCommand;
  if (!command) throw new Error(`${options.runtime} not found on PATH; worker fixture runtime is unavailable`);
  let source: { id: string; revision: string } | undefined;
  if (!options.forceSource && process.env.BOTMUX_TEST_WORKER_SOURCE !== '1') {
    try { source = workerSourceIdentity(root); }
    catch (error) { if (!(error instanceof UnsupportedWorkerInput)) throw error; }
  }
  const compiled = !!source;
  const key = source ? JSON.stringify([root, source]) : '';
  let snapshot = source ? snapshots.get(key) : undefined;
  if (source && !snapshot) {
    if (failedSnapshots.has(key)) throw failedSnapshots.get(key);
    // Fixture roots stay private: their tests edit and tamper with the snapshot.
    const shared = options.root || options.afterSourceCopy ? undefined : process.env.BOTMUX_TEST_WORKER_SNAPSHOT_DIR;
    try { snapshot = shared ? sharedWorkerSnapshot(shared, root, nodeCommand) : createWorkerSnapshot(root, nodeCommand, options.afterSourceCopy); }
    catch (error) { failedSnapshots.set(key, error); throw error; }
    snapshots.set(key, snapshot!);
  }
  return {
    compiled,
    scriptExtension: compiled ? 'mjs' : 'mts',
    path(relative: string): string {
      const module = compiled ? relative.replace(/\.([cm]?)tsx?$/, (_match, prefix: string) => `.${prefix}js`) : relative;
      return join(snapshot?.root ?? root, compiled ? 'dist' : 'src', module);
    },
    spawn(script: string, args: readonly string[] = [], spawnOptions: SpawnOptions = {}): ChildProcess {
      const child = compiled
        ? (() => {
            if (JSON.stringify(workerSourceIdentity(root)) !== JSON.stringify(snapshot!.source)
              || JSON.stringify(workerArtifactIdentity(snapshot!.root)) !== JSON.stringify(snapshot!.artifact)) {
              throw new Error('worker fixture inputs changed after selection; rerun the test');
            }
            return spawn(command, [script, ...args], spawnOptions);
          })()
        : options.runtime === 'bun'
          ? spawnBunScript(script, args, spawnOptions)
          : spawnNodeTsScript(script, args, spawnOptions);
      attachTargetPersistenceAck(child);
      return child;
    },
  };
}
