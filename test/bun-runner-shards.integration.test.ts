import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnTsScript } from './helpers/ts-runner.js';
import { mergeBunShardReports } from '../scripts/merge-bun-test-timings.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const temporary: string[] = [];
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'bun-shard-fixture-'));
  temporary.push(dir);
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(join(dir, 'test/helpers'), { recursive: true });
  for (const file of ['run-bun-tests.mjs', 'bun-test-shards.mjs', 'bun-test-batch.mjs', 'bun-test-lanes.mjs', 'duration-shards.mjs', 'test-concurrency.mjs', 'merge-bun-test-timings.mjs', 'test-process-reaper.mjs']) {
    copyFileSync(join(ROOT, 'scripts', file), join(dir, 'scripts', file));
  }
  copyFileSync(join(ROOT, 'test/helpers/bun-leg-selectors.ts'), join(dir, 'test/helpers/bun-leg-selectors.ts'));
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'junction');
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), source);
  }
  return dir;
}

const passing = `import { test, expect } from 'bun:test'; test('passes', () => expect(1).toBe(1));`;

function launch(dir: string, args: string[], script = 'run-bun-tests.mjs', extraEnv: Record<string, string> = {}) {
  const env = { ...process.env };
  delete env.BOTMUX_BUN_TEST_SERIAL_AFTER_FILES; // Each fixture uses the default or supplies its own override.
  const child = spawnTsScript(join(dir, 'scripts', script), args, {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    // This fixture has a handful of pure files. CI avoids nesting the local
    // whole-machine test slot while exercising the runner inside a unit test.
    env: {
      ...env, CI: 'true', BOTMUX_BUN_TEST_CONCURRENCY: '2',
      GITHUB_SHA: 'fixture-revision', GITHUB_RUN_ID: dir, ...extraEnv,
    },
  });
  let output = '';
  child.stdout!.on('data', data => { output += data.toString(); });
  child.stderr!.on('data', data => { output += data.toString(); });
  const completed = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => resolve({ code, output }));
  });
  return { child, completed };
}

describe('real Bun runner shard execution', () => {
  it('runs every eligible file once and writes real per-process durations', async () => {
    const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`test/pass-${i}.test.ts`, passing]));
    files['test/nested/example.spec.ts'] = passing;
    files['test/ignored.e2e.ts'] = 'throw new Error("e2e must not run")';
    files['test/e2e-browser/ignored.test.ts'] = 'throw new Error("browser must not run")';
    files['test/deferred.test.ts'] = "import { vi } from 'vitest'; vi." + "doUnmock('./x.js'); throw new Error('deferred must not run');";
    const dir = fixture(files);
    const reports = [];
    for (const index of [1, 2, 3, 4]) {
      const output = join(dir, `bun-shard-${index}.json`);
      const result = await launch(dir, [`--shard=${index}/4`, `--timings-output=${output}`]).completed;
      expect(result.code, result.output).toBe(0);
      reports.push(JSON.parse(readFileSync(output, 'utf8')));
    }
    const table = mergeBunShardReports(reports, 4);
    expect(Object.keys(table.files).sort()).toEqual(Object.keys(files).filter(file => file.includes('pass-') || file.includes('nested')).sort());
    expect(Object.values(table.files).every(seconds => seconds > 0)).toBe(true);
    const mergedOutput = join(dir, 'merged.json');
    const merged = await launch(dir, [dir, '--shards=4', `--output=${mergedOutput}`], 'merge-bun-test-timings.mjs').completed;
    expect(merged.code, merged.output).toBe(0);
    expect(JSON.parse(readFileSync(mergedOutput, 'utf8'))).toEqual(table);
    symlinkSync(join(dir, 'scripts/merge-bun-test-timings.mjs'), join(dir, 'scripts/merge-link.mjs'));
    const linkedOutput = join(dir, 'merged-link.json');
    const viaLink = await launch(dir, [dir, '--shards=4', `--output=${linkedOutput}`], 'merge-link.mjs').completed;
    expect(viaLink.code, viaLink.output).toBe(0);
    expect(JSON.parse(readFileSync(linkedOutput, 'utf8'))).toEqual(table);
  });

  it('records failing and zero-test files without turning them into green evidence', async () => {
    const dir = fixture({
      'test/pass.test.ts': passing,
      'test/fail.test.ts': `import { test, expect } from 'bun:test'; test('fails', () => expect(1).toBe(2));`,
      'test/empty.test.ts': 'export {};',
    });
    const output = join(dir, 'bun-shard-1.json');
    const result = await launch(dir, [`--timings-output=${output}`]).completed;
    expect(result.code).toBe(1);
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(report.complete).toBe(true);
    expect(report.files).toHaveLength(3);
    expect(report.files.filter((file: { ok: boolean }) => !file.ok)).toHaveLength(2);
    expect(() => mergeBunShardReports([report], 1)).toThrow(/failing/);
    const mergedOutput = join(dir, 'previous.json');
    writeFileSync(mergedOutput, '{"previous":"timings"}');
    symlinkSync(join(dir, 'scripts/merge-bun-test-timings.mjs'), join(dir, 'scripts/merge-link.mjs'));
    const merged = await launch(dir, [dir, '--shards=1', `--output=${mergedOutput}`], 'merge-link.mjs').completed;
    expect(merged.code).toBe(1);
    expect(JSON.parse(readFileSync(mergedOutput, 'utf8'))).toEqual({ previous: 'timings' });
  });

  it('rejects a green-looking batch that omits an empty file, then attributes it in isolation', async () => {
    const dir = fixture({
      'test/pass.test.ts': passing,
      'test/empty.test.ts': 'export {};',
    });
    const output = join(dir, 'bun-shard-1.json');
    const result = await launch(dir, [`--timings-output=${output}`]).completed;
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('invalid batch execution evidence');
    expect(result.output).toContain('BATCH FALLBACK');
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(report.files.find((file: { file: string }) => file.file === 'test/pass.test.ts').ok).toBe(true);
    expect(report.files.find((file: { file: string }) => file.file === 'test/empty.test.ts').ok).toBe(false);
    expect(() => mergeBunShardReports([report], 1)).toThrow(/failing/);
  });

  it('accepts legitimate conditionally skipped files in batched and isolated modes', async () => {
    const dir = fixture({
      'test/pass.test.ts': passing,
      'test/conditional-skip.test.ts': `import { test, expect } from 'bun:test'; test.skipIf(process.platform !== 'linux')('Linux-only coverage', () => { expect(1).toBe(1); });`,
    });
    for (const batchSize of ['50', '1']) {
      const output = join(dir, `bun-shard-${batchSize}.json`);
      const result = await launch(dir, [`--timings-output=${output}`], 'run-bun-tests.mjs', { BOTMUX_BUN_TEST_BATCH_SIZE: batchSize }).completed;
      expect(result.code, result.output).toBe(0);
      const report = JSON.parse(readFileSync(output, 'utf8'));
      expect(report.complete).toBe(true);
      expect(report.files.every((file: { ok: boolean }) => file.ok)).toBe(true);
      expect(() => mergeBunShardReports([report], 1)).not.toThrow();
    }
  });

  it('uses the final Bun summary when test output contains a summary-like line', async () => {
    const dir = fixture({
      'test/pass.test.ts': `${passing}\nconsole.log('Ran 0 tests across 99 files.');`,
    });
    const result = await launch(dir, []).completed;
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('1/1 files green');
  });

  it('marks a batch-only failure red even when every isolated retry passes', async () => {
    // The batch-only verdict needs a batch that fails while every one-file
    // retry passes. An env write at the second file's module top level is a
    // scheduling race: under a loaded CI shard Bun ran the first file's test
    // before evaluating the second file's side effect, so the batch went green
    // and this assertion saw exit 0 (CI run 46841795291, job 143324027432).
    // Binding the SAME loopback port from both files is order-independent: the
    // kernel grants the bind to exactly one listener, so the other file's claim
    // rejects with EADDRINUSE inside the shared batch; each file alone binds
    // cleanly in its isolated retry (the batch process has exited and released
    // the port). A random port per fixture keeps unrelated CI listeners out.
    const port = 41000 + Math.floor(Math.random() * 10000);
    const portHelper = `import { createServer } from 'node:net';
const held: unknown[] = [];
export function claimSharedPort(port: number): Promise<'claimed'> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      held.push(server);
      resolve('claimed');
    });
  });
}
`;
    const claimTest = (label: string) => `import { test, expect } from 'bun:test';
import { claimSharedPort } from './helpers/port-claim';
test(${JSON.stringify(label)}, async () => {
  expect(await claimSharedPort(${port})).toBe('claimed');
});
`;
    const dir = fixture({
      'test/helpers/port-claim.ts': portHelper,
      'test/a.test.ts': claimTest('co-batch shared-port claim A'),
      'test/b.test.ts': claimTest('co-batch shared-port claim B'),
    });
    const output = join(dir, 'bun-shard-1.json');
    const result = await launch(dir, [`--timings-output=${output}`]).completed;
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('BATCH-ONLY FAILURE');
    expect(result.output).toContain('BUN_ISOLATED_FILES');
    expect(result.output).toContain('0/2 files green');
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(report.complete).toBe(true);
    expect(report.files).toHaveLength(2);
    expect(report.files.every((file: { ok: boolean; failureKind: string }) => !file.ok && file.failureKind === 'batch-only')).toBe(true);
    expect(() => mergeBunShardReports([report], 1)).toThrow(/failing/);
  });

  it('batches only the selected --files-from targets alongside isolated files', async () => {
    const dir = fixture({
      'test/a.test.ts': passing,
      'test/b.test.ts': passing,
      'test/c.test.ts': `import { test } from 'bun:test'; test('unrequested failure', () => { throw new Error('must not run'); });`,
      'test/d.integration.test.ts': passing,
    });
    const targets = join(dir, 'targets.txt');
    writeFileSync(targets, 'test/a.test.ts\ntest/b.test.ts\ntest/d.integration.test.ts\n');
    const result = await launch(dir, [`--files-from=${targets}`]).completed;
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('2 batchable in 1 batch(es) of <=50, 1 isolated');
    expect(result.output).toContain('3/3 files green');
    expect(result.output).not.toContain('unrequested failure');
  });

  it('uses recorded durations to split medium-weight files into separate real batches', async () => {
    const dir = fixture({
      'test/a.test.ts': passing,
      'test/b.test.ts': passing,
      'test/c.test.ts': passing,
      'test/bun-shard-timings.json': JSON.stringify({
        perFileOverhead: 0,
        files: { 'test/a.test.ts': 6, 'test/b.test.ts': 6, 'test/c.test.ts': 6 },
      }),
    });
    const result = await launch(dir, []).completed;
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('3 batchable in 3 batch(es) of <=50, 0 isolated');
    expect(result.output).toContain('3/3 files green');
  });

  it('keeps completed-file timings after cancellation and leaves the report incomplete', async () => {
    const dir = fixture({
      'test/a.test.ts': passing,
      'test/b.test.ts': `import { test } from 'bun:test'; test('waiting', async () => { await new Promise(r => setTimeout(r, 30000)); });`,
    });
    const output = join(dir, 'bun-shard-1.json');
    const running = launch(dir, [`--timings-output=${output}`], 'run-bun-tests.mjs', { BOTMUX_BUN_TEST_BATCH_SIZE: '1' });
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(output) || JSON.parse(readFileSync(output, 'utf8')).files.length === 0) {
        if (Date.now() > deadline) throw new Error('first file did not finish before cancellation');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      running.child.kill('SIGTERM');
      const result = await running.completed;
      expect(result.code).not.toBe(0);
      const report = JSON.parse(readFileSync(output, 'utf8'));
      expect(report.complete).toBe(false);
      expect(report.files.some((file: { file: string }) => file.file === 'test/a.test.ts')).toBe(true);
      expect(() => mergeBunShardReports([report], 1)).toThrow(/incomplete/);
    } finally {
      running.child.kill('SIGTERM');
      await running.completed;
    }
  });

  it('checkpoints each completed retry before cancellation finishes a failed batch fallback', async () => {
    // Bun does not execute explicit argv files in argv order: it enumerates the
    // directory (getdents/readdir), whose order is ext4 dir_index hash order and
    // varies with the filesystem seed. On a freshly formatted runner disk z can
    // run FIRST inside the initial shared batch; the old "clean env => hang" gate
    // then slept 30s in the batch itself and hit this deadline before any isolated
    // retry existed (#5278, reproduced deterministically on such a disk). z thus
    // tells its two lives apart with a marker in the fixture root: its first run
    // is always the initial batch (write the marker, pass immediately), and the
    // second run is the sorted a -> b -> z isolated retry (marker present plus a
    // fresh clean process env => hang). a/b still make the batch red via shared
    // env pollution: whichever runs second observes polluted-* and fails, while
    // each alone sees a clean env in its own isolated retry.
    const dir = fixture({
      'test/helpers/state.ts': 'export const setValue = next => { process.env.BUN_BATCH_RETRY_FIXTURE = next; }; export const getValue = () => process.env.BUN_BATCH_RETRY_FIXTURE ?? "clean";',
      'test/a.test.ts': `import { test, expect } from 'bun:test'; import { getValue, setValue } from './helpers/state'; test('passes alone and pollutes the next file', () => { expect(getValue()).toBe('clean'); setValue('polluted-a'); });`,
      'test/b.test.ts': `import { test, expect } from 'bun:test'; import { getValue, setValue } from './helpers/state'; test('passes alone and pollutes the next file', () => { expect(getValue()).toBe('clean'); setValue('polluted-b'); });`,
      'test/z.test.ts': `import { test, expect } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getValue } from './helpers/state';
// The first z run is always the shared initial batch (the selector only reads
// source text and never executes this file); the run after the marker exists is
// the one-file isolated retry after the batch failed.
const marker = join(import.meta.dir, '..', 'z-batch-seen');
test('hangs only in its clean isolated retry', async () => {
  if (!existsSync(marker)) {
    writeFileSync(marker, 'batch');
    return;
  }
  if (getValue() === 'clean') await new Promise(r => setTimeout(r, 30000));
  expect(1).toBe(1);
});`,
    });
    const output = join(dir, 'bun-shard-1.json');
    const running = launch(dir, [`--timings-output=${output}`]);
    try {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const report = existsSync(output) ? JSON.parse(readFileSync(output, 'utf8')) : { files: [] };
        if (report.files.length >= 2) break;
        if (Date.now() > deadline) {
          running.child.kill('SIGTERM');
          const stopped = await running.completed;
          throw new Error(`first two isolated retries did not checkpoint before cancellation\n${stopped.output}`);
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      running.child.kill('SIGTERM');
      const result = await running.completed;
      expect(result.code).not.toBe(0);
      const report = JSON.parse(readFileSync(output, 'utf8'));
      expect(report.complete).toBe(false);
      expect(report.files.map((file: { file: string }) => file.file)).toEqual(['test/a.test.ts', 'test/b.test.ts']);
      expect(report.files.every((file: { ok: boolean }) => file.ok)).toBe(true);
      expect(() => mergeBunShardReports([report], 1)).toThrow(/incomplete/);
    } finally {
      running.child.kill('SIGTERM');
      await running.completed;
    }
  });

  it('refuses to call an empty shard a green run and leaves its report incomplete', async () => {
    const dir = fixture({
      'test/a.test.ts': passing,
      'test/b.test.ts': passing,
    });
    const output = join(dir, 'bun-shard-3.json');
    const result = await launch(dir, ['--shard=3/4', `--timings-output=${output}`]).completed;
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('contains no runnable files');
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(report.complete).toBe(false);
    expect(report.plannedCount).toBe(0);
    expect(report.files).toEqual([]);
  });

  it('fails closed on a truncated timing report without writing merge output', async () => {
    const dir = fixture({ 'test/pass.test.ts': passing });
    const artifactDir = join(dir, 'artifacts');
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, 'bun-shard-1.json'), '{"complete": true, "files": [');
    const output = join(artifactDir, 'merged.json');
    const result = await launch(dir, [artifactDir, '--shards=1', `--output=${output}`], 'merge-bun-test-timings.mjs').completed;
    expect(result.code, result.output).toBe(1);
    expect(existsSync(output)).toBe(false);
  });

  it('invalidates previous green timings before rejecting an invalid batch size', async () => {
    const dir = fixture({ 'test/pass.test.ts': passing });
    const output = join(dir, 'bun-shard-1.json');
    const passed = await launch(dir, [`--timings-output=${output}`]).completed;
    expect(passed.code, passed.output).toBe(0);
    expect(JSON.parse(readFileSync(output, 'utf8')).complete).toBe(true);
    const failed = await launch(dir, [`--timings-output=${output}`], 'run-bun-tests.mjs', { BOTMUX_BUN_TEST_BATCH_SIZE: '0' }).completed;
    expect(failed.code, failed.output).toBe(2);
    expect(failed.output).toContain('BOTMUX_BUN_TEST_BATCH_SIZE');
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(report.complete).toBe(false);
    expect(report.files).toEqual([]);
    expect(() => mergeBunShardReports([report], 1)).toThrow(/incomplete/);
  });

  it('fails closed when an explicit --files-from target is deferred/absent instead of silently skipping it (R3 guard-eligibility hole)', async () => {
    const dir = fixture({
      'test/pass.test.ts': passing,
      'test/deferred.test.ts': "import { vi } from 'vitest'; vi." + "doUnmock('./x.js'); throw new Error('deferred must not run');",
    });
    const listFile = join(dir, 'targets.txt');
    writeFileSync(listFile, 'test/pass.test.ts\ntest/deferred.test.ts\n');
    const result = await launch(dir, ['--files-from', listFile]).completed;
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('deferred or absent');
    expect(result.output).toContain('test/deferred.test.ts');
  });
  it('invalidates old successful evidence before selector startup can fail', async () => {
    const dir = fixture({ 'test/pass.test.ts': passing });
    const output = join(dir, 'bun-shard-1.json');
    const passed = await launch(dir, [`--timings-output=${output}`]).completed;
    expect(passed.code, passed.output).toBe(0);
    expect(JSON.parse(readFileSync(output, 'utf8')).complete).toBe(true);
    writeFileSync(join(dir, 'test/helpers/bun-leg-selectors.ts'), 'throw new Error("selector startup failed");');
    const failed = await launch(dir, [`--timings-output=${output}`]).completed;
    expect(failed.code).toBe(1);
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(report.complete).toBe(false);
    expect(report.files).toEqual([]);
    expect(() => mergeBunShardReports([report], 1)).toThrow(/incomplete/);
  });

  it('schedules the native capacity guard after the parallel pool by default', async () => {
    const guard = 'test/guard-adequacy-224a.test.ts';
    const other = 'test/z.integration.test.ts';
    const dir = fixture({ [guard]: passing, [other]: passing });
    const output = join(dir, 'timings.json');
    const run = await launch(dir, [`--timings-output=${output}`]).completed;
    expect(run.code, run.output).toBe(0);
    expect(run.output).toContain('Serial-after phase: 1 file(s)');
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(report.complete).toBe(true);
    expect(report.files.map((entry: { file: string }) => entry.file)).toEqual([other, guard]);
  }, 30_000);

  it('runs a serial-after file once after parallel groups, across selection modes', async () => {
    const normal = (name: string) => `import { test } from 'bun:test';
test('${name}', async () => {
  await new Promise(resolve => setTimeout(resolve, ${name === 'a' ? 100 : 2000}));
});`;
    const serial = `import { test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
test('serial', () => {
  const run = process.env.FIXTURE_RUN_ID ?? 'full';
  const countPath = join(process.env.FIXTURE_DIR!, run + '-serial.count');
  const count = existsSync(countPath) ? Number(readFileSync(countPath, 'utf8')) : 0;
  writeFileSync(countPath, String(count + 1));
});`;
    const dir = fixture({
      'test/a.integration.test.ts': normal('a'),
      'test/b.integration.test.ts': normal('b'),
      'test/z.integration.test.ts': serial,
    });
    const serialEnv = { BOTMUX_BUN_TEST_SERIAL_AFTER_FILES: 'test/z.integration.test.ts', FIXTURE_DIR: dir };
    const fullOutput = join(dir, 'full.json');
    const full = await launch(dir, [`--timings-output=${fullOutput}`], 'run-bun-tests.mjs', {
      ...serialEnv, FIXTURE_RUN_ID: 'full',
    }).completed;
    expect(full.code, full.output).toBe(0);
    expect(readFileSync(join(dir, 'full-serial.count'), 'utf8')).toBe('1');
    const fullReport = JSON.parse(readFileSync(fullOutput, 'utf8'));
    expect(fullReport.plannedCount).toBe(3);
    expect(fullReport.complete).toBe(true);
    expect(fullReport.files.map((file: { file: string }) => file.file).sort()).toEqual([
      'test/a.integration.test.ts', 'test/b.integration.test.ts', 'test/z.integration.test.ts',
    ]);
    expect(fullReport.files.at(-1).file).toBe('test/z.integration.test.ts');
    expect(fullReport.files.every((file: { seconds: number; ok: boolean }) => file.ok && file.seconds > 0)).toBe(true);

    const targets = join(dir, 'targets.txt');
    writeFileSync(targets, 'test/a.integration.test.ts\n');
    const targeted = await launch(dir, [`--files-from=${targets}`], 'run-bun-tests.mjs', {
      ...serialEnv, FIXTURE_RUN_ID: 'targeted',
    }).completed;
    expect(targeted.code, targeted.output).toBe(0);
    expect(existsSync(join(dir, 'targeted-serial.count'))).toBe(false);

    const shardFiles: string[] = [];
    for (const index of [1, 2]) {
      const output = join(dir, `shard-${index}.json`);
      const result = await launch(dir, [`--shard=${index}/2`, `--timings-output=${output}`], 'run-bun-tests.mjs', {
        ...serialEnv, FIXTURE_RUN_ID: `shard-${index}`,
      }).completed;
      expect(result.code, result.output).toBe(0);
      const report = JSON.parse(readFileSync(output, 'utf8'));
      expect(report.complete).toBe(true);
      shardFiles.push(...report.files.map((file: { file: string }) => file.file));
    }
    expect(shardFiles.sort()).toEqual([
      'test/a.integration.test.ts', 'test/b.integration.test.ts', 'test/z.integration.test.ts',
    ]);
    const serialRuns = [1, 2].reduce((total, index) => {
      const path = join(dir, `shard-${index}-serial.count`);
      return total + (existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0);
    }, 0);
    expect(serialRuns).toBe(1);
  });

  it('reports INCOMPLETE when every base worker crashes with work still queued', async () => {
    const dir = fixture(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`test/p${i}.integration.test.ts`, passing])));
    // Replace only the group executor with a rejecting test double. The real
    // runner still owns the queue, lane controller, completeness ledger and exit.
    copyFileSync(join(dir, 'scripts/bun-test-batch.mjs'), join(dir, 'scripts/bun-test-batch-real.mjs'));
    writeFileSync(join(dir, 'scripts/bun-test-batch.mjs'), `
      export {
        allocateBunBatchDurations, BUN_BATCH_ONLY_FAILURE_MESSAGE, bunBatchWallLimit,
        chunkBunTestFilesByDuration, parseBunBatchJunit, parseBunBatchSummary, resolveBunTestBatchSize,
      } from './bun-test-batch-real.mjs';
      export async function runBunGroup() { throw new Error('probe worker crash'); }
    `);

    const output = join(dir, 'crashed.json');
    const running = launch(dir, [`--timings-output=${output}`], 'run-bun-tests.mjs', {
      BOTMUX_BUN_TEST_CONCURRENCY: '', BOTMUX_BUN_TEST_EXTRA_LANES: '1', BOTMUX_BUN_TEST_SERIAL_AFTER_FILES: '',
    });
    let deadline: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        running.completed,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('runner did not settle after every base worker crashed')), 10_000);
        }),
      ]);
      expect(result.code, result.output).toBe(1);
      expect(result.output).toContain('bun test: INCOMPLETE — 0/12 files ran');
      expect(result.output).toContain('worker crashed: Error: probe worker crash');
      const report = JSON.parse(readFileSync(output, 'utf8'));
      expect(report.complete).toBe(false);
      expect(report.plannedCount).toBe(12);
      expect(report.files).toEqual([]);
    } finally {
      if (deadline) clearTimeout(deadline);
      running.child.kill('SIGTERM');
      await running.completed;
    }
  }, 20_000);

  it('shares the transpiler cache with test processes but never a compile cache written on exit', async () => {
    const dir = fixture({
      'test/caches.integration.test.ts': `import { test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const read = 'JSON.stringify([process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ?? null, process.env.NODE_COMPILE_CACHE ?? null])';
test('records what this process and its children inherit', () => {
  const child = spawnSync(process.execPath, ['-e', 'console.log(' + read + ')'], { encoding: 'utf8' });
  writeFileSync(process.env.FIXTURE_DIR! + '/caches', JSON.stringify([eval(read), child.stdout.trim()]));
});`,
    });
    // Even one the caller's shell exports must not reach the children.
    const result = await launch(dir, [], 'run-bun-tests.mjs', {
      FIXTURE_DIR: dir, NODE_COMPILE_CACHE: join(dir, 'compile-cache'),
    }).completed;
    expect(result.code, result.output).toBe(0);
    const [own, child] = (JSON.parse(readFileSync(join(dir, 'caches'), 'utf8')) as string[]).map(row => JSON.parse(row));
    expect(own).toEqual([expect.stringContaining('botmux-bun-cache-'), null]);
    expect(child).toEqual(own);
  });

  it('runs every file once and keeps the serial-after boundary when extra lanes may open', async () => {
    // Opted in, without an explicit concurrency: the default lanes plus those the idle CPUs allow.
    const marker = (name: string) => `import { test } from 'bun:test';
import { writeFileSync } from 'node:fs';
test('${name}', async () => {
  const events = process.env.FIXTURE_DIR! + '/events';
  writeFileSync(events, '${name}:start\\n', { flag: 'a' });
  await new Promise(resolve => setTimeout(resolve, 1500));
  writeFileSync(events, '${name}:end\\n', { flag: 'a' });
});`;
    const parallel = Array.from({ length: 12 }, (_, i) => `test/p${i}.integration.test.ts`);
    const serial = ['test/y.integration.test.ts', 'test/z.integration.test.ts'];
    const dir = fixture(Object.fromEntries([...parallel, ...serial].map(file => [file, marker(file)])));
    const output = join(dir, 'lanes.json');
    const result = await launch(dir, [`--timings-output=${output}`], 'run-bun-tests.mjs', {
      FIXTURE_DIR: dir, BOTMUX_BUN_TEST_CONCURRENCY: '', BOTMUX_BUN_TEST_EXTRA_LANES: '1', BOTMUX_BUN_TEST_SERIAL_AFTER_FILES: serial.join(','),
    }).completed;
    expect(result.code, result.output).toBe(0);
    const events = readFileSync(join(dir, 'events'), 'utf8').trim().split('\n');
    expect(events.filter(event => event.endsWith(':start')).sort()).toEqual([...parallel, ...serial].map(file => `${file}:start`).sort());
    const lastParallelEnd = Math.max(...parallel.map(file => events.indexOf(`${file}:end`)));
    for (const file of serial) expect(events.indexOf(`${file}:start`)).toBeGreaterThan(lastParallelEnd);
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(report.complete).toBe(true);
    expect(report.files).toHaveLength(14);
    expect(result.output).toContain('Extra lanes: at most');
  });

  it('keeps the fixed concurrency unless extra lanes are asked for', async () => {
    const dir = fixture({ 'test/p.integration.test.ts': passing, 'test/z.integration.test.ts': passing });
    const result = await launch(dir, [], 'run-bun-tests.mjs', {
      BOTMUX_BUN_TEST_CONCURRENCY: '', BOTMUX_BUN_TEST_EXTRA_LANES: '', BOTMUX_BUN_TEST_SERIAL_AFTER_FILES: 'test/z.integration.test.ts',
    }).completed;
    expect(result.code, result.output).toBe(0);
    expect(result.output).not.toContain('Extra lanes: at most');
  });

  it('runs the deployment-continuation readiness suite after parallel files by default', async () => {
    const marker = (name: string, waitMs = 0) => `import { test } from 'bun:test';
import { writeFileSync } from 'node:fs';
test('${name}', async () => {
  const events = process.env.FIXTURE_DIR! + '/events';
  writeFileSync(events, '${name}:start\\n', { flag: 'a' });
  if (${waitMs}) await new Promise(resolve => setTimeout(resolve, ${waitMs}));
  writeFileSync(events, '${name}:end\\n', { flag: 'a' });
});`;
    const dir = fixture({
      'test/a.integration.test.ts': marker('parallel', 300),
      'test/worker-deployment-continuation.integration.test.ts': marker('deployment'),
    });
    const output = join(dir, 'deployment.json');
    const result = await launch(dir, [`--timings-output=${output}`], 'run-bun-tests.mjs', { FIXTURE_DIR: dir }).completed;
    expect(result.code, result.output).toBe(0);
    const events = readFileSync(join(dir, 'events'), 'utf8').trim().split('\n');
    expect(events.indexOf('deployment:start')).toBeGreaterThan(events.indexOf('parallel:end'));
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(report.complete).toBe(true);
    expect(report.files.at(-1).file).toBe('test/worker-deployment-continuation.integration.test.ts');
  });

  it('keeps serial-after failure output, exit status, and complete timings in the shared ledger', async () => {
    const dir = fixture({
      'test/a.integration.test.ts': passing,
      'test/z.integration.test.ts': `import { test } from 'bun:test'; test('serial fails', () => { throw new Error('serial failure'); });`,
    });
    const output = join(dir, 'failed.json');
    const result = await launch(dir, [`--timings-output=${output}`], 'run-bun-tests.mjs', {
      BOTMUX_BUN_TEST_SERIAL_AFTER_FILES: 'test/z.integration.test.ts',
    }).completed;
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('Failing files:');
    expect(result.output).toContain('test/z.integration.test.ts');
    const report = JSON.parse(readFileSync(output, 'utf8'));
    expect(report.complete).toBe(true);
    expect(report.plannedCount).toBe(2);
    expect(report.files).toHaveLength(2);
    expect(report.files.find((file: { file: string }) => file.file === 'test/a.integration.test.ts')).toMatchObject({ ok: true });
    expect(report.files.find((file: { file: string }) => file.file === 'test/z.integration.test.ts')).toMatchObject({ ok: false });
    expect(report.files.every((file: { seconds: number }) => file.seconds > 0)).toBe(true);
  });
});
