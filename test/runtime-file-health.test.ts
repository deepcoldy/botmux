import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectRuntimeFiles, watchRuntimeFiles } from '../src/core/runtime-file-health.js';
import { RUNTIME_ENTRY_SCRIPTS } from '../src/core/self-spawn.js';

const directories: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function writeEntries(root: string, extension: '.js' | '.ts') {
  for (const script of ['cli.js', ...RUNTIME_ENTRY_SCRIPTS, 'worker-ipc-preload.js']) {
    const path = join(root, 'dist', script.replace(/\.js$/, extension));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'export {};');
  }
}
function runtime() {
  const root = mkdtempSync(join(tmpdir(), 'runtime-health-')); directories.push(root);
  mkdirSync(join(root, 'dist'));
  writeEntries(root, '.js');
  return { root, entry: join(root, 'dist/index-supervisor.js') };
}
describe('runtime file health', () => {
  it('detects the incident even though the supervisor entry still exists', () => {
    const f = runtime();
    expect(inspectRuntimeFiles(f.entry).status).toBe('healthy');
    rmSync(join(f.root, 'dist/worker.js'));
    expect(inspectRuntimeFiles(f.entry)).toMatchObject({ status: 'missing', paths: [join(f.root, 'dist/worker.js')] });
  });
  it.each(['index-dashboard.js', 'index-topic-indexer.js'])('checks the managed entry %s from the shared registry', file => {
    const f = runtime();
    rmSync(join(f.root, 'dist', file));
    expect(inspectRuntimeFiles(f.entry)).toEqual({ status: 'missing', paths: [join(f.root, 'dist', file)] });
  });
  it('checks a standalone executable without requiring source files on disk', () => {
    const f = runtime(); const binary = join(f.root, 'botmux'); writeFileSync(binary, 'binary');
    expect(inspectRuntimeFiles(binary).status).toBe('healthy');
    rmSync(binary); expect(inspectRuntimeFiles(binary).status).toBe('missing');
  });
  it('supports the direct Bun TypeScript supervisor entry', () => {
    const f = runtime();
    writeEntries(f.root, '.ts');
    const entry = join(f.root, 'dist/index-supervisor.ts');
    rmSync(join(f.root, 'dist/worker.js'));
    expect(inspectRuntimeFiles(entry).status).toBe('healthy');
    rmSync(join(f.root, 'dist/worker.ts'));
    expect(inspectRuntimeFiles(entry).status).toBe('missing');
  });
  it('reports disappearance once, detects recovery, and stops polling on shutdown', () => {
    vi.useFakeTimers(); const f = runtime(); const states: string[] = [];
    const watcher = watchRuntimeFiles({ entry: f.entry, intervalMs: 100, onChange: health => states.push(health.status) });
    rmSync(join(f.root, 'dist/worker.js')); vi.advanceTimersByTime(300);
    expect(states).toEqual(['missing']);
    writeFileSync(join(f.root, 'dist/worker.js'), 'export {};'); vi.advanceTimersByTime(100);
    expect(states).toEqual(['missing', 'healthy']);
    watcher.stop(); rmSync(join(f.root, 'dist/worker.js')); vi.advanceTimersByTime(100);
    expect(states).toEqual(['missing', 'healthy']);
  });
});
