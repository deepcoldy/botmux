import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import {
  VITEST_ONLY_ALLOWLIST_ENV,
  VITEST_RESOURCE_SPREAD_GROUPS,
  createDurationWeigher,
  filterSpecsToAllowlist,
  isVitestAllowlistOnlyMode,
  loadShardTimings,
  loadVitestOnlyAllowlist,
  planShards,
  selectShard,
  sortSpecsByRecordedDuration,
} from '../scripts/duration-shards.mjs';
import { mergeShardTimings, parseShardLogs } from '../scripts/update-shard-timings.mjs';
import vitestConfig from '../vitest.config.ts';

/**
 * CI runs the unit suite as N jobs, each computing the same duration-balanced
 * plan on its own (scripts/duration-shards.mjs, wired in vitest.config.ts) and
 * running its slice. Nothing cross-checks the jobs at runtime: if the plan ever
 * left a file out, or gave it to two shards, every check would stay green while
 * a file silently stopped running. These tests pin that every file lands in
 * exactly one shard — on the real file list and table, and when the table is
 * stale, empty, or describes files that no longer exist.
 */
const ROOT = resolve(import.meta.dirname, '..');

// Mirrors the unit project's include/exclude in vitest.config.ts.
function unitTestFiles(dir = 'test'): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (path !== 'test/e2e-browser' && entry.name !== 'node_modules') found.push(...unitTestFiles(path));
    } else if (/\.(test|spec)\.ts$/.test(entry.name) && !entry.name.endsWith('.e2e.ts')) {
      found.push(path);
    }
  }
  return found;
}

const spec = (file: string, project = 'unit') => ({ moduleId: join(ROOT, file), project });

function shardsOf(files: string[], table: Parameters<typeof planShards>[1], count: number) {
  const specs = files.map(file => spec(file));
  return Array.from({ length: count }, (_, i) =>
    selectShard(specs, { root: ROOT, shard: { index: i + 1, count } }, table).map(s => s.moduleId),
  );
}

function expectExactCover(shards: string[][], files: string[]) {
  const all = shards.flat();
  expect(all).toHaveLength(files.length);
  expect(new Set(all)).toEqual(new Set(files.map(file => join(ROOT, file))));
}

const shuffled = <T,>(items: T[], seed: number) => {
  const out = [...items];
  let state = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

describe('duration-balanced unit shards', () => {
  const files = unitTestFiles();
  const table = loadShardTimings();

  it('reads the committed timings table', () => {
    expect(Object.keys(table.files).length).toBeGreaterThan(0);
  });

  it('puts every unit test file in exactly one shard, for any shard count', () => {
    for (const count of [1, 2, 3, 4, 5, 6]) expectExactCover(shardsOf(files, table, count), files);
  });

  it('is what vitest itself uses to pick the files of `--shard=i/N`', async () => {
    const previousAllowlistEnv = process.env[VITEST_ONLY_ALLOWLIST_ENV];
    delete process.env[VITEST_ONLY_ALLOWLIST_ENV];
    try {
      const Sequencer = vitestConfig.test!.sequence!.sequencer! as unknown as new (ctx: unknown) => {
        shard(specs: unknown[]): Promise<unknown[]>;
      };
      const specs = files.map(file => spec(file));
      for (const count of [3, 4]) {
        for (let index = 1; index <= count; index += 1) {
          const ctx = { config: { root: ROOT, shard: { index, count } } };
          expect(await new Sequencer(ctx).shard(specs)).toEqual(
            selectShard(specs, ctx.config, undefined, { spreadGroups: VITEST_RESOURCE_SPREAD_GROUPS }),
          );
        }
      }
    } finally {
      if (previousAllowlistEnv === undefined) delete process.env[VITEST_ONLY_ALLOWLIST_ENV];
      else process.env[VITEST_ONLY_ALLOWLIST_ENV] = previousAllowlistEnv;
    }
  });

  it('still covers every file exactly once when the table is stale, empty or unreadable', () => {
    const stale = { perFileOverhead: 0.5, files: { 'test/deleted-long-ago.test.ts': 900, [files[0]!]: 300 } };
    const unreadable = loadShardTimings(join(ROOT, 'test/no-such-shard-timings.json'));
    for (const t of [stale, { files: {} }, unreadable]) expectExactCover(shardsOf(files, t, 4), files);
  });

  it('gives every shard job the same plan whatever order vitest lists the files in', () => {
    const reference = planShards(files, table, 4);
    for (const seed of [1, 2, 3]) expect(planShards(shuffled(files, seed), table, 4)).toEqual(reference);
  });

  it('keeps the busiest shard within one file of the average load', () => {
    for (const count of [3, 4, 5]) {
      const plan = planShards(files, table, count);
      const loads = plan.map(shard => shard.load);
      const total = loads.reduce((sum, load) => sum + load, 0);
      // Unrecorded files weigh the median, never more than the heaviest recorded one.
      const heaviest = Math.max(...Object.values(table.files)) + table.perFileOverhead;
      expect(Math.max(...loads)).toBeLessThanOrEqual(total / count + heaviest + 1e-9);
    }
  });

  it('balances recorded time, not file count', () => {
    const t = {
      files: {
        'test/long.test.ts': 600,
        'test/mid-1.test.ts': 300,
        'test/mid-2.test.ts': 300,
        'test/short-1.test.ts': 1,
        'test/short-2.test.ts': 1,
        'test/short-3.test.ts': 1,
        'test/short-4.test.ts': 1,
      },
    };
    const plan = planShards(Object.keys(t.files), t, 2);
    // Both medium files go opposite the long one; an even split by count
    // would pair the long file with a medium one (900s against 300s).
    expect(plan.map(shard => shard.files.filter(file => !file.includes('short')))).toEqual([
      ['test/long.test.ts'],
      ['test/mid-1.test.ts', 'test/mid-2.test.ts'],
    ]);
    expect(plan.map(shard => shard.load)).toEqual([602, 602]);
  });

  it('balances the critical path when a file must run after the parallel groups', () => {
    const serial = 'test/serial.test.ts';
    const normal = Array.from({ length: 8 }, (_, index) => `test/normal-${index}.test.ts`);
    const t = { files: Object.fromEntries([serial, ...normal].map(file => [file, 80])) };
    const plan = planShards([serial, ...normal], t, 2, { serialAfterFiles: new Set([serial]), parallelism: 4 });
    const serialShard = plan.find(shard => shard.files.includes(serial))!;
    const otherShard = plan.find(shard => !shard.files.includes(serial))!;
    // The serial file weighs 4 × 80 only for planning. Its shard therefore gets
    // two normal files while the other gets six: 160/4 + 80 == 480/4 == 120.
    expect(serialShard.files.filter(file => file !== serial)).toHaveLength(2);
    expect(otherShard.files).toHaveLength(6);
    expect(serialShard.load / 4).toBe(otherShard.load / 4);
    expect(serialShard.load / 4).toBe(120);
    expect(t.files[serial]).toBe(80);
    expect(() => planShards([serial], t, 1, { serialAfterFiles: new Set([serial]), parallelism: 0 })).toThrow();
  });

  it('weighs a new integration file like the known integration files, not like the median unit file', () => {
    const recorded = { 'test/a.test.ts': 1, 'test/b.test.ts': 1, 'test/c.test.ts': 1, 'test/x.integration.test.ts': 90, 'test/y.integration.test.ts': 110 };
    const weigh = createDurationWeigher([...Object.keys(recorded), 'test/new.integration.test.ts', 'test/new.test.ts'], { files: recorded });
    expect(weigh('test/new.integration.test.ts')).toBe(100);
    expect(weigh('test/new.test.ts')).toBe(1);
    // Without a measured file of its kind the overall median still applies.
    expect(createDurationWeigher(['test/a.test.ts'], { files: { 'test/a.test.ts': 3 } })('test/new.integration.test.ts')).toBe(3);
  });

  it('weighs a file the table has never seen at the median recorded duration, plus start-up cost', () => {
    const t = { perFileOverhead: 0.5, files: { 'test/a.test.ts': 10, 'test/b.test.ts': 2, 'test/c.test.ts': 1, 'test/gone.test.ts': 1000 } };
    const plan = planShards(['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/new.test.ts'], t, 1);
    // Median of the files being planned (10, 2, 1) is 2; the deleted file's 1000 must not count.
    expect(plan[0]!.load).toBe(10 + 2 + 1 + 2 + 4 * 0.5);
  });

  it('looks a collected file up in the table by its repo-relative path', () => {
    // vitest hands in absolute module ids; the table is keyed by repo path. If
    // the two stopped matching, every file would weigh the same and the split
    // would silently fall back to counting files.
    const names = Array.from({ length: 40 }, (_, i) => `test/f${String(i).padStart(2, '0')}.test.ts`);
    const t = { files: Object.fromEntries(names.map((file, i) => [file, i === 0 ? 10_000 : 1])) };
    const sizes = shardsOf(names, t, 4).map(shard => shard.length);
    expect(sizes).toEqual([1, 13, 13, 13]);
  });

  it('plans a path listed twice once', () => {
    const t = { files: { 'test/a.test.ts': 5, 'test/b.test.ts': 5 } };
    const plan = planShards(['test/a.test.ts', 'test/b.test.ts', 'test/a.test.ts'], t, 2);
    expect(plan.map(shard => shard.files)).toEqual([['test/a.test.ts'], ['test/b.test.ts']]);
  });

  it('keeps a file listed by two projects in one shard', () => {
    const specs = [spec('test/a.test.ts', 'unit'), spec('test/a.test.ts', 'e2e'), spec('test/b.test.ts'), spec('test/c.test.ts')];
    const t = { files: { 'test/a.test.ts': 5, 'test/b.test.ts': 5, 'test/c.test.ts': 5 } };
    const picked = [1, 2, 3].map(index => selectShard(specs, { root: ROOT, shard: { index, count: 3 } }, t));
    const withA = picked.filter(shard => shard.some(s => s.moduleId.endsWith('a.test.ts')));
    expect(withA).toHaveLength(1);
    expect(withA[0]!.map(s => s.project).sort()).toEqual(['e2e', 'unit']);
    expect(picked.flat()).toHaveLength(specs.length);
  });

  it('rejects a shard index outside 1..count', () => {
    for (const index of [0, 5]) {
      expect(() => selectShard([spec('test/a.test.ts')], { root: ROOT, shard: { index, count: 4 } }, { files: {} })).toThrow();
    }
  });

  it('spreads a correlated resource group evenly across shards', () => {
    const group = Array.from({ length: 5 }, (_, i) => `test/race-${i}.test.ts`);
    const fillers = Array.from({ length: 40 }, (_, i) => `test/normal-${i}.test.ts`);
    const t = { files: Object.fromEntries([...group, ...fillers].map((file, i) => [file, i < 5 ? 80 - i * 5 : 1])) };
    const plan = planShards([...group, ...fillers], t, 2, { spreadGroups: [group] });
    const perShard = plan.map(shard => shard.files.filter(file => group.includes(file)));
    // 5 members over 2 shards -> 3/2, never the 5/0 clustering the greedy
    // duration balance produced for the real execution-capacity race group.
    expect(perShard.map(members => members.length).sort()).toEqual([2, 3]);
    expect(plan.flatMap(shard => shard.files)).toHaveLength(group.length + fillers.length);
  });

  it('keeps the spread plan independent of input order', () => {
    const group = ['test/race-a.test.ts', 'test/race-b.test.ts', 'test/race-c.test.ts'];
    const files = [...group, ...Array.from({ length: 20 }, (_, i) => `test/n-${i}.test.ts`)];
    const t = { files: Object.fromEntries(files.map((file, i) => [file, i < 3 ? 50 : 2])) };
    const reference = planShards(files, t, 2, { spreadGroups: [group] });
    for (const seed of [1, 2, 3]) {
      expect(planShards(shuffled(files, seed), t, 2, { spreadGroups: [group] })).toEqual(reference);
    }
  });

  it('rejects a file listed in two spread groups', () => {
    expect(() => planShards(['test/a.test.ts'], { files: {} }, 2, {
      spreadGroups: [['test/a.test.ts'], ['test/a.test.ts']],
    })).toThrow(/more than one spread group/);
  });

});

describe('Vitest allowlist-only CI sharding and duration ordering', () => {
  const files = unitTestFiles();
  const table = loadShardTimings();
  const tempDirs: string[] = [];
  afterEach(() => {
    delete process.env[VITEST_ONLY_ALLOWLIST_ENV];
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to full-suite sharding when BOTMUX_VITEST_ALLOWLIST_ONLY is unset and filters strictly when set', async () => {
    const allowlist = loadVitestOnlyAllowlist();
    expect(isVitestAllowlistOnlyMode({})).toBe(false);
    expect(isVitestAllowlistOnlyMode({ [VITEST_ONLY_ALLOWLIST_ENV]: '0' })).toBe(false);
    expect(isVitestAllowlistOnlyMode({ [VITEST_ONLY_ALLOWLIST_ENV]: '1' })).toBe(true);
    expect(isVitestAllowlistOnlyMode({ [VITEST_ONLY_ALLOWLIST_ENV]: 'true' })).toBe(true);

    const Sequencer = vitestConfig.test!.sequence!.sequencer! as unknown as new (ctx: unknown) => {
      shard(specs: unknown[]): Promise<Array<{ moduleId: string }>>;
    };
    const specs = files.map(file => spec(file));

    // Unset: local `vitest --shard=1/1` keeps the full unit suite (zero breakchange).
    delete process.env[VITEST_ONLY_ALLOWLIST_ENV];
    const fullPicked = await new Sequencer({ config: { root: ROOT, shard: { index: 1, count: 1 } } }).shard(specs);
    expect(fullPicked).toHaveLength(files.length);

    // Enabled: CI allowlist-only mode runs ONLY the checked-in allowlist across 1, 2, or 3 shards.
    process.env[VITEST_ONLY_ALLOWLIST_ENV] = '1';
    for (const count of [1, 2, 3]) {
      const slices = [];
      for (let index = 1; index <= count; index += 1) {
        const ctx = { config: { root: ROOT, shard: { index, count } } };
        const picked = await new Sequencer(ctx).shard(specs);
        slices.push(picked.map(s => s.moduleId));
      }
      expectExactCover(slices, allowlist);
    }
    // Keep positive allowlist-only coverage after the checked-in list reaches
    // zero: every synthetic allowed spec is selected exactly once, and the
    // Bun-only sibling never leaks into a Vitest shard.
    const syntheticAllowlist = files.slice(0, 3);
    const syntheticSpecs = files.slice(0, 4).map(file => spec(file));
    expect(syntheticAllowlist).toHaveLength(3);
    for (const count of [1, 2, 3]) {
      const slices = [];
      for (let index = 1; index <= count; index += 1) {
        const picked = selectShard(syntheticSpecs, { root: ROOT, shard: { index, count } }, table, {
          allowlistOnly: true,
          allowlist: syntheticAllowlist,
        });
        slices.push(picked.map(s => s.moduleId));
      }
      expectExactCover(slices, syntheticAllowlist);
    }
  });

  it('accepts a fully migrated empty allowlist but fails closed when the file is missing, malformed, or omits a collected spec', () => {
    const dir = mkdtempSync(join(tmpdir(), 'duration-allowlist-'));
    tempDirs.push(dir);
    expect(() => loadVitestOnlyAllowlist(join(dir, 'missing.json'))).toThrow(/failed to read/);

    const emptyPath = join(dir, 'empty.json');
    writeFileSync(emptyPath, '[]', 'utf8');
    expect(loadVitestOnlyAllowlist(emptyPath)).toEqual([]);
    expect(filterSpecsToAllowlist([spec('test/a.test.ts')], ROOT, [])).toEqual([]);

    for (const [name, content] of [
      ['not-array.json', '{}'],
      ['bad-json.json', '{'],
      ['dup.json', '["test/a.test.ts","test/a.test.ts"]'],
      ['bad-path.json', '["test/foo.e2e.ts"]'],
      ['traversal.json', '["../escape.test.ts"]'],
    ] as const) {
      const p = join(dir, name);
      writeFileSync(p, content, 'utf8');
      expect(() => loadVitestOnlyAllowlist(p), name).toThrow();
    }

    expect(() => filterSpecsToAllowlist([spec('test/a.test.ts')], ROOT, ['test/a.test.ts', 'test/missing.test.ts'])).toThrow(/missing from collected Vitest specs/);
  });

  it('sorts sharded specs heaviest-first by recorded duration while preserving project order', () => {
    const allowlist = loadVitestOnlyAllowlist();
    const ordered = sortSpecsByRecordedDuration(
      [
        spec('test/fast.test.ts', 'unit'),
        spec('test/slow.test.ts', 'unit'),
        spec('test/mid.test.ts', 'unit'),
        spec('test/e2e-item.e2e.ts', 'e2e'),
      ],
      ROOT,
      {
        perFileOverhead: 0.5,
        files: { 'test/fast.test.ts': 0.1, 'test/mid.test.ts': 10, 'test/slow.test.ts': 250 },
      },
    );
    expect(ordered.map(s => s.moduleId)).toEqual([
      join(ROOT, 'test/e2e-item.e2e.ts'),
      join(ROOT, 'test/slow.test.ts'),
      join(ROOT, 'test/mid.test.ts'),
      join(ROOT, 'test/fast.test.ts'),
    ]);

    // Once the real allowlist is empty, keep exercising the same non-empty
    // duration-ordering behavior with recorded unit files instead of reducing
    // these assertions to a vacuous empty-array check.
    const sortingFiles = allowlist.length > 0
      ? allowlist
      : Object.keys(table.files).filter(file => files.includes(file)).slice(0, 10);
    expect(sortingFiles.length).toBeGreaterThan(0);
    const allowSpecs = sortingFiles.map(file => spec(file));
    const sortedAllow = sortSpecsByRecordedDuration(allowSpecs, ROOT, table);
    // Timings keys are POSIX-style; normalize `relative()` on Windows or every
    // lookup misses and the monotonic assertion below degenerates to all-zero.
    const durations = sortedAllow.map(item => table.files[relative(ROOT, item.moduleId).split(sep).join('/')] ?? 0);
    expect(durations).toHaveLength(sortingFiles.length);
    expect(durations.every(value => value > 0)).toBe(true);
    expect(durations).toEqual([...durations].sort((a, b) => b - a));
    expect(durations[0]).toBe(Math.max(...durations));
  });
});

describe('refreshing the timings table from CI logs', () => {
  const log = [
    '2026-10-27T20:56:01.1Z  \x1b[32m✓\x1b[39m \x1b[30;46m unit \x1b[49;39m test/a.test.ts \x1b[2m(3 tests)\x1b[22m\x1b[33m 1234\x1b[2mms\x1b[22m\x1b[39m',
    '2026-10-27T20:56:02.1Z  ❯ unit  test/b.test.ts (5 tests | 1 failed | 1 skipped) 2.5s',
    '2026-10-27T20:56:03.1Z  ✓ unit  test/a.test.ts (3 tests) 900ms',
    '2026-10-27T20:56:04.1Z  ✓ unit  test/tiny.test.ts (1 test) 2ms',
    '2026-10-27T21:06:47.7Z  Test Files  1 failed | 2 passed (3)',
    '2026-10-27T21:06:47.7Z    Duration  9.89s (transform 1.00s, setup 500ms, import 1.50s, tests 4.61s, environment 78ms)',
  ].join('\n');

  it('takes each file’s duration (the slower one if it appears twice) and the per-file start-up cost', () => {
    expect(parseShardLogs([log])).toEqual({
      files: { 'test/a.test.ts': 1.234, 'test/b.test.ts': 2.5, 'test/tiny.test.ts': 0.002 },
      perFileOverhead: 1,
    });
  });

  it('overwrites measured files, keeps unmeasured ones, drops deleted ones', () => {
    const previous = { perFileOverhead: 0.4, files: { 'test/a.test.ts': 50, 'test/kept.test.ts': 7, 'test/deleted.test.ts': 9 } };
    const next = mergeShardTimings(previous, parseShardLogs([log]), {
      source: 'run 1',
      exists: (file: string) => file !== 'test/deleted.test.ts',
    });
    expect(next).toEqual({
      source: 'run 1',
      perFileOverhead: 1,
      // A millisecond file is recorded as the smallest positive value, not 0
      // (which the planner would read as unrecorded).
      files: { 'test/a.test.ts': 1.23, 'test/b.test.ts': 2.5, 'test/kept.test.ts': 7, 'test/tiny.test.ts': 0.01 },
    });
  });

  it('records a near-zero per-file overhead as 0, not as the file floor', () => {
    // Unlike a file's duration, an overhead of 0 is a real measurement.
    const next = mergeShardTimings(undefined, { files: {}, perFileOverhead: 0.004 }, { source: 'run 2', exists: () => true });
    expect(next.perFileOverhead).toBe(0);
  });
});
