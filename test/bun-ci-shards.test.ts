import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { bunSuiteHash, createBunPostResultIdleMonitor, parseBunRunnerArgs, selectBunShard, selectBunTargetFiles } from '../scripts/bun-test-shards.mjs';
import { mergeBunShardReports } from '../scripts/merge-bun-test-timings.mjs';
import { evaluateExpression, format, isTruthy } from './helpers/github-expression.js';
import { spawnSyncNodeJsScript } from './helpers/ts-runner.js';

const names = Array.from({ length: 97 }, (_, i) => `test/file-${i}.test.ts`);

describe('Bun idle cleanup waits for the whole file to finish', () => {
  it('does not kill a silent long test after an earlier case passed', () => {
    let now = 0;
    const monitor = createBunPostResultIdleMonitor(() => now);
    monitor.noteOutput('(pass) quick case [2ms]\n');
    now = 250;
    expect(monitor.timedOut(180)).toBe(false);
    monitor.noteOutput('Ran 3 tests across 1 file. [250.00s]\n');
    now += 179;
    expect(monitor.timedOut(180)).toBe(false);
    now += 1;
    expect(monitor.timedOut(180)).toBe(true);
  });

  it('recognizes a fragmented final summary and still resets idle on later output', () => {
    let now = 0;
    const monitor = createBunPostResultIdleMonitor(() => now);
    monitor.noteOutput('(fail) one case\nRa');
    now += 200;
    expect(monitor.timedOut(180)).toBe(false);
    monitor.noteOutput('n 2 tests across 1 file. [1.00s]\n');
    now += 180;
    expect(monitor.timedOut(180)).toBe(true);
    monitor.noteOutput('cleanup in progress\n');
    expect(monitor.timedOut(180)).toBe(false);
  });

  it('keeps the final summary even when the same chunk contains a long cleanup log', () => {
    let now = 0;
    const monitor = createBunPostResultIdleMonitor(() => now);
    monitor.noteOutput('Ran 1 test across 1 file. [1.00s]\n' + 'cleanup detail\n'.repeat(100));
    now = 180;
    expect(monitor.timedOut(180)).toBe(true);
  });

  it('does not mistake embedded summary text for a line start after truncating a long log', () => {
    let now = 0;
    const monitor = createBunPostResultIdleMonitor(() => now);
    const summary = 'Ran 1 test across 1 file.';
    monitor.noteOutput('diagnostic prefix: ' + summary + 'x'.repeat(128 - summary.length));
    monitor.noteOutput(' still running\n');
    now = 250;
    expect(monitor.timedOut(180)).toBe(false);
  });
});

function reportsFor(files = names, count = 4) {
  return Array.from({ length: count }, (_, i) => {
    const selected = selectBunShard(files, { index: i + 1, count }, { files: {} });
    return {
      schemaVersion: 1, runtime: 'bun', revision: 'revision', runId: 'run', complete: true,
      shard: { index: i + 1, count }, suite: { count: files.length, hash: bunSuiteHash(files) },
      plannedCount: selected.length,
      files: selected.map(file => ({ file, seconds: 1, ok: true })),
    };
  });
}

describe('Bun runner arguments and duration shards', () => {
  it('consumes runner flags while preserving Bun test options', () => {
    for (const args of [
      ['--shard=2/4', '--timings-output=out.json', '--bail'],
      ['--shard', '2/4', '--timings-output', 'out.json', '--bail'],
    ]) {
      expect(parseBunRunnerArgs(args)).toEqual({
        selfCheck: false, shard: { index: 2, count: 4 }, timingsOutput: 'out.json', filesFrom: undefined, extraArgs: ['--bail'],
      });
    }
    expect(parseBunRunnerArgs(['--self-check']).selfCheck).toBe(true);
    for (const args of [
      ['--files-from=targets.txt', '--bail'],
      ['--files-from', 'targets.txt', '--bail'],
    ]) {
      expect(parseBunRunnerArgs(args)).toEqual({
        selfCheck: false, shard: undefined, timingsOutput: undefined, filesFrom: 'targets.txt', extraArgs: ['--bail'],
      });
    }
  });

  it('rejects invalid slices and refuses to label a self-check or targeted subset as full suite evidence', () => {
    for (const args of [
      ['--shard=0/4'], ['--shard=5/4'], ['--shard=1/0'], ['--shard=1.5/4'],
      ['--shard=1/9007199254740992'], ['--shard'], ['--shard='],
      ['--shard=1/4', '--shard=2/4'], ['--self-check', '--shard=1/4'],
      ['--self-check', '--timings-output=out.json'], ['--self-check', '--files-from=a.txt'],
      ['--files-from'], ['--files-from='], ['--files-from=a.txt', '--files-from=b.txt'],
      ['--files-from=a.txt', '--shard=1/2'], ['--files-from=a.txt', '--timings-output=out.json'],
      ['--timings-output'],
    ]) expect(() => parseBunRunnerArgs(args)).toThrow();
  });

  it('selects deduplicated runnable target files and reports absent/deferred entries', () => {
    const allRunnable = ['test/a.test.ts', 'test/b.test.ts', 'test/sub/c.test.ts'];
    expect(selectBunTargetFiles(allRunnable, [
      '# comment line',
      '',
      './test/b.test.ts',
      'test\\sub\\c.test.ts',
      'test/b.test.ts',
      'test/deferred-or-deleted.test.ts',
    ])).toEqual({
      selected: ['test/b.test.ts', 'test/sub/c.test.ts'],
      skipped: ['test/deferred-or-deleted.test.ts'],
    });
  });

  it('covers the current file list exactly once with missing, stale, or unequal weights', () => {
    for (const count of [2, 4]) {
      const indices = Array.from({ length: count }, (_, i) => i + 1);
      for (const table of [
        { files: {} },
        { files: { [names[0]!]: 600, [names[1]!]: 300, 'test/deleted.test.ts': 9000 } },
      ]) {
        const slices = indices.map(index => selectBunShard(names, { index, count }, table));
        expect(slices.flat()).toHaveLength(names.length);
        expect(new Set(slices.flat())).toEqual(new Set(names));
        expect(indices.map(index => selectBunShard([...names].reverse(), { index, count }, table))).toEqual(slices);
      }
    }
  });

  it('passes the serial-after critical-path model through Bun shard selection', () => {
    const serial = 'test/serial.test.ts';
    const normal = Array.from({ length: 8 }, (_, index) => `test/normal-${index}.test.ts`);
    const files = [serial, ...normal];
    const table = { files: Object.fromEntries(files.map(file => [file, 80])) };
    const slices = [1, 2].map(index => selectBunShard(files, { index, count: 2 }, table, {
      serialAfterFiles: new Set([serial]), parallelism: 4,
    }));
    const serialSlice = slices.find(slice => slice.includes(serial))!;
    const otherSlice = slices.find(slice => !slice.includes(serial))!;
    expect(serialSlice.filter(file => file !== serial)).toHaveLength(2);
    expect(otherSlice).toHaveLength(6);
    expect(slices.flat().sort()).toEqual([...files].sort());
  });

  it('starts long files first and preserves the unsharded command population', () => {
    const files = ['test/short.test.ts', 'test/long.test.ts', 'test/mid.test.ts'];
    expect(selectBunShard(files, undefined)).toEqual(files);
    expect(selectBunShard(files, { index: 1, count: 1 }, {
      files: { [files[0]!]: 1, [files[1]!]: 100, [files[2]!]: 10 },
    })).toEqual([files[1], files[2], files[0]]);
  });
});

describe('Bun timing evidence and complete coverage', () => {
  it('merges all completed slices into a separate runtime timing table', () => {
    const reports = reportsFor();
    reports[0]!.files[0]!.seconds = 0.00234;
    const merged = mergeBunShardReports(reports, 4);
    expect(Object.keys(merged.files).sort()).toEqual([...names].sort());
    expect(merged.files[reports[0]!.files[0]!.file]).toBe(0.002);
    expect(merged.perFileOverhead).toBe(0);
    expect(mergeBunShardReports([...reports].reverse(), 4)).toEqual(merged);
  });

  it('rejects missing or duplicate shards, incomplete runs, failures, and invalid durations', () => {
    const mutations = [
      (reports: ReturnType<typeof reportsFor>) => { reports.pop(); },
      (reports: ReturnType<typeof reportsFor>) => { reports[1] = reports[0]!; },
      (reports: ReturnType<typeof reportsFor>) => { reports[0]!.complete = false; },
      (reports: ReturnType<typeof reportsFor>) => { reports[0]!.files[0]!.ok = false; },
      (reports: ReturnType<typeof reportsFor>) => { reports[0]!.files[0]!.seconds = NaN; },
      (reports: ReturnType<typeof reportsFor>) => { reports[0]!.files[0]!.seconds = 0; },
      (reports: ReturnType<typeof reportsFor>) => { reports[0]!.revision = 'other'; },
      (reports: ReturnType<typeof reportsFor>) => { reports.forEach(report => { report.revision = ''; }); },
      (reports: ReturnType<typeof reportsFor>) => { reports[0]!.runId = 'other'; },
      (reports: ReturnType<typeof reportsFor>) => { reports[0]!.suite.hash = 'other'; },
      (reports: ReturnType<typeof reportsFor>) => { reports[0]!.plannedCount += 1; },
    ];
    for (const mutate of mutations) {
      const reports = reportsFor();
      mutate(reports);
      expect(() => mergeBunShardReports(reports, 4)).toThrow();
    }
  });

  it('detects duplicated execution and omissions even when each local count agrees', () => {
    const duplicate = reportsFor();
    duplicate[1]!.files[0]!.file = duplicate[0]!.files[0]!.file;
    expect(() => mergeBunShardReports(duplicate, 4)).toThrow(/more than once/);
    const omission = reportsFor();
    omission[0]!.files.pop();
    omission[0]!.plannedCount -= 1;
    expect(() => mergeBunShardReports(omission, 4)).toThrow(/cover/);
    const replacement = reportsFor();
    replacement[0]!.files[0]!.file = 'test/uncollected.test.ts';
    expect(() => mergeBunShardReports(replacement, 4)).toThrow(/cover/);
  });

  it('refuses unbound local evidence that could mix different source revisions', () => {
    const local = reportsFor().map(report => ({ ...report, revision: null, runId: null }));
    expect(() => mergeBunShardReports(local, 4)).toThrow(/identity/);
  });
});

// 源码结构护栏(K4)：核对 GitHub 执行的分片矩阵、命令、证据上传与必需检查的一致性。
describe('Bun CI matrix and stable required check', () => {
  const ci = parse(readFileSync(resolve(import.meta.dirname, '../.github/workflows/ci.yml'), 'utf8'));
  const shards = ci.jobs['bun-test-shards'];
  const aggregate = ci.jobs['bun-test'];
  const count = shards.strategy.matrix.shard.length;

  it('runs every slice and uploads a distinct artifact even on failure', () => {
    expect(shards.strategy.matrix.shard).toEqual(Array.from({ length: count }, (_, i) => i + 1));
    expect(shards.strategy['fail-fast']).toBe(false);
    expect(shards.name).toBe(`bun-test (\${{ matrix.shard }}/${count})`);
    const run = shards.steps.find((step: { run?: string }) => step.run?.includes('--shard='));
    expect(run.run.trim().split('\n').at(-1)).toBe(`bun run test:bun -- --shard=\${{ matrix.shard }}/${count} --timings-output=artifacts/bun-shard-\${{ matrix.shard }}.json`);
    const upload = shards.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'));
    const unwrap = (expr: string) => expr.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, '$1');
    const uploadIf = unwrap(String(upload.if ?? ''));
    // Must still invoke always() so partial timings upload even when a shard fails,
    // while skipping cleanly on docs-only or targeted PR fast-paths.
    expect(uploadIf).toMatch(/\balways\s*\(\s*\)/);
    const evalUpload = (docsOnly: string, bunMode: string) => isTruthy(evaluateExpression(uploadIf, {
      steps: { 'pr-gate': { outputs: { docs_only: docsOnly, bun_mode: bunMode } } },
    }, { format, always: () => true }));
    expect(evalUpload('false', 'full')).toBe(true);
    expect(evalUpload('false', '')).toBe(true);
    expect(evalUpload('', '')).toBe(true);
    expect(evalUpload('true', 'skip')).toBe(false);
    expect(evalUpload('false', 'targeted')).toBe(false);
    expect(evalUpload('false', 'skip')).toBe(false);
    expect(upload.with.name).toBe('bun-test-timings-${{ matrix.shard }}');
    expect(upload.with.path).toBe('artifacts/bun-shard-${{ matrix.shard }}.json');
    expect(upload.with['if-no-files-found']).toBe('error');
    // Re-run failed jobs must replace their partial evidence, not fail on an
    // artifact-name conflict or let the aggregator read the previous failure.
    expect(upload.with.overwrite).toBe(true);
  });

  it('keeps bun-test required and refuses any non-success shard result', () => {
    expect(aggregate.name ?? 'bun-test').toBe('bun-test');
    expect(aggregate.needs).toEqual(['build', 'bun-test-shards']);
    expect(aggregate.if).toBe('always()');
    const guard = aggregate.steps[0].run;
    expect(guard).toContain('${{ needs.bun-test-shards.result }}');
    expect(guard).toMatch(/^\s*success\) exit 0 ;;$/m);
    expect(guard).toMatch(/^\s*\*\).*exit 1 ;;$/m);
    expect(aggregate.steps[1].run).toContain('${{ needs.build.result }}');
    const checkout = aggregate.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/checkout@'));
    const setupNode = aggregate.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/setup-node@'));
    expect(aggregate.steps.some((step: { name?: string }) => step.name === 'Synthesize verified PR test merge')).toBe(false);
    expect(checkout.with.ref).toBe('${{ inputs.base_sha || github.event.pull_request.base.sha || github.sha }}');
    const download = aggregate.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/download-artifact@'));
    const merge = aggregate.steps.find((step: { run?: string }) => step.run?.includes('merge-bun-test-timings'));
    expect(merge.run).toBe(`node .ci-trusted-scripts/scripts/merge-bun-test-timings.mjs artifacts/bun-shards --shards=${count} --output=artifacts/bun-shard-timings.json`);
    const upload = aggregate.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload.with.overwrite).toBe(true);
    // On docs-only or targeted PRs, shards skip full-suite timings so the
    // aggregator skips download/merge/upload while still running full
    // verification on full PRs, master pushes, and fail-open (empty) outputs.
    const unwrap = (expr: string) => expr.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, '$1');
    for (const step of [checkout, setupNode, download, merge, upload]) {
      const expr = unwrap(String(step.if ?? ''));
      expect(expr).toBeTruthy();
      const evalStep = (docsOnly: string, bunMode: string) => isTruthy(evaluateExpression(expr, {
        needs: { build: { outputs: { docs_only: docsOnly, bun_mode: bunMode } } },
      }, { format }));
      expect(evalStep('false', 'full')).toBe(true);
      expect(evalStep('false', '')).toBe(true);
      expect(evalStep('', '')).toBe(true);
      expect(evalStep('true', 'skip')).toBe(false);
      expect(evalStep('false', 'targeted')).toBe(false);
      expect(evalStep('false', 'skip')).toBe(false);
    }
  });

  it('executes the timing merger with only the workflow sparse-checkout scripts and no dependency install', () => {
    const root = mkdtempSync(join(tmpdir(), 'bun-sparse-merge-'));
    try {
      const checkout = aggregate.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/checkout@'));
      const sparseFiles = String(checkout.with['sparse-checkout']).split(/\r?\n/).map((file: string) => file.trim()).filter(Boolean);
      expect(sparseFiles).toContain('scripts/merge-bun-test-timings.mjs');
      for (const file of sparseFiles) {
        mkdirSync(join(root, file, '..'), { recursive: true });
        copyFileSync(resolve(import.meta.dirname, '..', file), join(root, file));
      }

      const file = 'test/pass.test.ts';
      mkdirSync(join(root, 'artifacts/bun-shards'), { recursive: true });
      writeFileSync(join(root, 'artifacts/bun-shards/bun-shard-1.json'), JSON.stringify({
        schemaVersion: 1,
        runtime: 'bun',
        revision: 'trusted-revision',
        runId: 'trusted-run',
        complete: true,
        shard: { index: 1, count: 1 },
        suite: { count: 1, hash: bunSuiteHash([file]) },
        plannedCount: 1,
        files: [{ file, seconds: 1, ok: true }],
      }));
      const output = join(root, 'artifacts/bun-shard-timings.json');
      const result = spawnSyncNodeJsScript(join(root, 'scripts/merge-bun-test-timings.mjs'), [
        join(root, 'artifacts/bun-shards'), '--shards=1', `--output=${output}`,
      ], {
        // Match production exactly: plain Node, the sparse temp checkout as cwd,
        // no tsx loader, and no repository/node_modules fallback.
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, CI: 'true' },
        timeout: 10_000,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(Object.keys(JSON.parse(readFileSync(output, 'utf8')).files)).toEqual([file]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('cleans stale root shard reports before the isolated checkout downloads new ones', () => {
    const downloadIndex = aggregate.steps.findIndex((step: { uses?: string }) =>
      step.uses?.startsWith('actions/download-artifact@'));
    expect(downloadIndex).toBeGreaterThan(0);
    const download = aggregate.steps[downloadIndex] as { if?: string };
    const clean = aggregate.steps[downloadIndex - 1] as {
      name?: string; run?: string; if?: string;
    };

    expect(clean.name).toBe('Clean previous Bun shard artifacts');
    expect(clean.run).toBe('rm -rf -- artifacts/bun-shards');
    expect(clean.if).toBe(download.if);

    const root = mkdtempSync(join(tmpdir(), 'bun-stale-shards-'));
    try {
      for (const file of [
        'scripts/merge-bun-test-timings.mjs',
        'scripts/bun-test-shards.mjs',
        'scripts/duration-shards.mjs',
      ]) {
        mkdirSync(join(root, file, '..'), { recursive: true });
        copyFileSync(resolve(import.meta.dirname, '..', file), join(root, file));
      }

      const shardDir = join(root, 'artifacts/bun-shards');
      mkdirSync(shardDir, { recursive: true });
      for (const report of reportsFor(names, 13)) {
        const index = report.shard.index;
        writeFileSync(join(shardDir, `bun-shard-${index}.json`), JSON.stringify(report));
      }

      const output = join(root, 'artifacts/bun-shard-timings.json');
      const stale = spawnSyncNodeJsScript(join(root, 'scripts/merge-bun-test-timings.mjs'), [
        shardDir, '--shards=12', `--output=${output}`,
      ], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, CI: 'true' },
        timeout: 10_000,
      });
      expect(stale.status).not.toBe(0);
      expect(stale.stderr).toContain('expected 12 Bun shard reports, found 13');

      execFileSync('bash', ['-c', clean.run!], { cwd: root, stdio: 'pipe' });
      expect(existsSync(shardDir)).toBe(false);

      mkdirSync(shardDir, { recursive: true });
      for (const report of reportsFor(names, 12)) {
        writeFileSync(join(shardDir, `bun-shard-${report.shard.index}.json`), JSON.stringify(report));
      }
      const merged = spawnSyncNodeJsScript(join(root, 'scripts/merge-bun-test-timings.mjs'), [
        shardDir, '--shards=12', `--output=${output}`,
      ], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, CI: 'true' },
        timeout: 10_000,
      });
      expect(merged.status, merged.stderr).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
