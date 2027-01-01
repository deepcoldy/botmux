// Duration-balanced test sharding for CI (`vitest --shard=i/N`).
//
// Vitest's own sharding hashes each file path and cuts the sorted list into N
// runs of equal FILE COUNT. A handful of multi-minute integration files decide
// a shard's wall clock, so equal counts gave walls of 8 to 19 minutes on the
// same run — the slowest one brushing the 20-minute job limit.
//
// planShards() instead deals files out by recorded duration: heaviest first,
// each into the currently lightest shard (longest-processing-time greedy).
// Fully deterministic — every shard job computes the same plan independently
// from the same inputs, so the shards never overlap and never miss a file.
//
// Durations come from test/shard-timings.json (seconds per file, as vitest
// reports them). A file without a recorded duration — new, renamed, or simply
// absent from the last measurement — is weighed at the median of the known
// durations of its kind: an `.integration.` file runs real processes and takes
// some 40 times as long as the median unit file. A stale table can only make the
// shards less even; it can never drop or duplicate a file, because the plan is
// built from the files vitest actually collected, not from the table. Refresh the
// table with scripts/update-shard-timings.mjs.

import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SHARD_TIMINGS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'shard-timings.json');
export const VITEST_ONLY_ALLOWLIST_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'vitest-only-allowlist.json');
export const VITEST_ONLY_ALLOWLIST_ENV = 'BOTMUX_VITEST_ALLOWLIST_ONLY';

/**
 * Groups of Vitest-only files that each spawn many real receiver/PTY/child
 * processes and are sensitive to concurrent startup contention under the
 * self-hosted pool (#5402 family: `receiver fixture start bound` timeouts).
 * Duration weights alone let the greedy planner cluster a whole correlated
 * group into one shard (the refreshed 2026-12-17 table put all five
 * `execution-capacity-v3-startup-races*` files in shard 1). `planShards`
 * spreads each group across shards so one worker pool never bursts the whole
 * group at once. Extend this list when a new real-process race family appears.
 */
export const VITEST_RESOURCE_SPREAD_GROUPS = Object.freeze([
  Object.freeze([
    'test/execution-capacity-v3-startup-races.test.ts',
    'test/execution-capacity-v3-startup-races-pool.test.ts',
    'test/execution-capacity-v3-startup-races-restore.test.ts',
    'test/execution-capacity-v3-startup-races-loop.test.ts',
    'test/execution-capacity-v3-startup-races-progress.test.ts',
  ]),
]);

/**
 * Explicit opt-in switch for Vitest CI allowlist-only sharding.
 * Local `bun run test` / `npx vitest run <file>` leaves this unset and keeps
 * full unit-project discovery untouched.
 */
export function isVitestAllowlistOnlyMode(env = process.env) {
  const raw = String(env?.[VITEST_ONLY_ALLOWLIST_ENV] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function normalizeRepoPath(raw) {
  return String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function isValidAllowlistUnitTestPath(normalized) {
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) return false;
  if (!normalized.startsWith('test/') || normalized.startsWith('test/e2e-browser/')) return false;
  if (normalized.endsWith('.e2e.ts')) return false;
  return /\.(?:test|spec)\.ts$/.test(normalized);
}

/**
 * Load and strictly validate `test/vitest-only-allowlist.json`.
 * Unlike the advisory timings table, a missing, unreadable, or malformed
 * allowlist MUST fail closed so CI can never silently skip Vitest-only tests.
 * An empty array is the valid fully migrated state: Bun then owns every unit
 * test, and the required Vitest shards explicitly pass with no collected files.
 */
export function loadVitestOnlyAllowlist(path = VITEST_ONLY_ALLOWLIST_PATH) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(
      `failed to read Vitest-only allowlist at ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Vitest-only allowlist at ${path} must be a JSON array of unit test paths`);
  }
  const seen = new Set();
  const files = [];
  for (const entry of parsed) {
    if (typeof entry !== 'string') {
      throw new Error(`Vitest-only allowlist at ${path} contains a non-string entry: ${JSON.stringify(entry)}`);
    }
    const normalized = normalizeRepoPath(entry);
    if (!isValidAllowlistUnitTestPath(normalized)) {
      throw new Error(`Vitest-only allowlist at ${path} contains an invalid unit test path: ${entry}`);
    }
    if (seen.has(normalized)) {
      throw new Error(`Vitest-only allowlist at ${path} contains duplicate entry: ${normalized}`);
    }
    seen.add(normalized);
    files.push(normalized);
  }
  return files;
}

/**
 * Filter collected Vitest specs to the checked-in Vitest-only allowlist.
 * Fails closed when `requireComplete` is true and any allowlist entry was not
 * collected by Vitest (e.g. a deleted file left in JSON or broken include glob).
 *
 * @template {{ moduleId: string }} Spec
 * @param {readonly Spec[]} specs
 * @param {string} root
 * @param {readonly string[]} allowlist
 * @param {{ requireComplete?: boolean }} [options]
 * @returns {Spec[]}
 */
export function filterSpecsToAllowlist(specs, root, allowlist, { requireComplete = true } = {}) {
  const allowlistSet = new Set(allowlist.map(normalizeRepoPath));
  const seen = new Set();
  const matched = [];
  for (const spec of specs) {
    const file = relative(root, spec.moduleId).split(sep).join('/');
    if (allowlistSet.has(file)) {
      seen.add(file);
      matched.push(spec);
    }
  }
  if (requireComplete) {
    const missing = [...allowlistSet].filter(file => !seen.has(file)).sort();
    if (missing.length > 0) {
      throw new Error(
        `${missing.length} Vitest-only allowlist file(s) missing from collected Vitest specs `
        + `(${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''})`,
      );
    }
  }
  return matched;
}

/** The recorded table: seconds per file, keyed by repo-relative posix path,
 *  plus the per-file start-up cost (transform + setup + import) vitest only
 *  reports as shard totals. A missing or unreadable table yields no entries —
 *  every file then weighs the same and the plan is an even split by count. */
export function loadShardTimings(path = SHARD_TIMINGS_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return normalizeTimings(parsed);
  } catch {
    return { perFileOverhead: 0, files: {} };
  }
}

function normalizeTimings(table) {
  const files = {};
  const raw = table && typeof table === 'object' ? table.files : undefined;
  if (raw && typeof raw === 'object') {
    for (const [file, seconds] of Object.entries(raw)) {
      if (isPositive(seconds)) files[file] = seconds;
    }
  }
  const overhead = table && typeof table === 'object' ? table.perFileOverhead : undefined;
  return { perFileOverhead: isPositive(overhead) ? overhead : 0, files };
}

const isPositive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;

function median(values) {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Return the exact per-file weight used by the shard planner, including the
 * per-kind median fallback for new files and the configured per-file overhead.
 * The Bun batcher uses this same function so batching cannot drift to a second
 * interpretation of missing/stale timings.
 *
 * @param {readonly string[]} files files being planned
 * @param {{ perFileOverhead?: number; files?: Record<string, number> }} table timing table
 * @returns {(file: string) => number} positive duration weight in seconds
 */
export function createDurationWeigher(files, table) {
  const { perFileOverhead, files: recorded } = normalizeTimings(table);
  const known = [...new Set(files)].filter(file => isPositive(recorded[file]));
  const medianOf = subset => median(subset.map(file => recorded[file]));
  const overall = medianOf(known);
  const [integration, unit] = [true, false].map(wanted => {
    const kind = known.filter(file => isIntegration(file) === wanted);
    return kind.length > 0 ? medianOf(kind) : overall;
  });
  return file => (recorded[file] ?? (isIntegration(file) ? integration : unit)) + perFileOverhead;
}

const isIntegration = file => file.includes('.integration.');

/**
 * Split `files` into `count` shards balanced by duration.
 *
 * @param {readonly string[]} files repo-relative posix paths vitest collected
 * @param {{ perFileOverhead?: number; files?: Record<string, number> }} table see loadShardTimings
 * @param {number} count number of shards (>= 1)
 * @param {{ serialAfterFiles?: ReadonlySet<string>; parallelism?: number }} [options]
 *   Optional serial-tail model: a serial-after file weighs its measured seconds
 *   times parallelism ONLY during planning. Since the other files in that shard
 *   run in parallel before the serial tail, `load / parallelism` then estimates
 *   the shard's actual critical path. The timing table and execution stay real.
 * @returns {{ files: string[]; load: number }[]} one entry per shard, in shard order
 */
export function planShards(files, table, count, options = {}) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`invalid shard count: ${count}`);
  const serialAfterFiles = options.serialAfterFiles ?? new Set();
  const parallelism = options.parallelism ?? 1;
  if (!Number.isSafeInteger(parallelism) || parallelism < 1) throw new Error(`invalid shard parallelism: ${parallelism}`);
  // Correlated resource-heavy groups (real receiver/PTY process probes) must not
  // all land in one shard: a single vitest worker pool then bursts their child
  // processes together and blows the startup windows under self-hosted load.
  // Members of a group are assigned to the shard with the fewest group members
  // (ties broken by total load); files outside a group keep plain least-load
  // greedy balancing.
  const spreadGroups = options.spreadGroups ?? [];
  const fileToGroup = new Map();
  for (const group of spreadGroups) {
    for (const file of group) {
      if (fileToGroup.has(file)) throw new Error(`file ${file} belongs to more than one spread group`);
      fileToGroup.set(file, group);
    }
  }
  const unique = [...new Set(files)];
  const measuredWeight = createDurationWeigher(unique, table);
  const weightOf = file => measuredWeight(file) * (serialAfterFiles.has(file) ? parallelism : 1);
  const weighed = unique
    .map(file => ({ file, weight: weightOf(file) }))
    // Heaviest first; equal weights in path order, so the plan never depends
    // on the order vitest happened to list the files in.
    .sort((a, b) => b.weight - a.weight || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const shards = Array.from({ length: count }, () => ({ files: [], load: 0 }));
  const groupCount = Array.from({ length: count }, () => new Map());
  for (const { file, weight } of weighed) {
    const group = fileToGroup.get(file);
    let target = 0;
    if (group) {
      // Spread correlated members as evenly as possible: fewest group members
      // first, then least total load to keep duration balance.
      for (let i = 1; i < count; i += 1) {
        const ci = groupCount[i].get(group) ?? 0;
        const cb = groupCount[target].get(group) ?? 0;
        if (ci < cb || (ci === cb && shards[i].load < shards[target].load)) target = i;
      }
      groupCount[target].set(group, (groupCount[target].get(group) ?? 0) + 1);
    } else {
      for (let i = 1; i < count; i += 1) {
        if (shards[i].load < shards[target].load) target = i;
      }
    }
    shards[target].files.push(file);
    shards[target].load += weight;
  }
  return shards;
}

/**
 * The test specifications vitest's `--shard=index/count` should run: the
 * sequencer hook (vitest.config.ts) hands every collected specification in,
 * and gets back the ones planned for this shard. Specifications that share a
 * file (the same file in two projects) stay together.
 *
 * When `options.allowlistOnly` is true (CI split-engine mode via
 * `BOTMUX_VITEST_ALLOWLIST_ONLY=1`), specs are strictly filtered to
 * `test/vitest-only-allowlist.json` before duration-balanced sharding so
 * Bun-compatible files are never executed twice.
 *
 * @template {{ moduleId: string }} Spec
 * @param {readonly Spec[]} specs
 * @param {{ root: string; shard: { index: number; count: number } }} config
 * @param {{ perFileOverhead?: number; files?: Record<string, number> }} [table]
 * @param {{ allowlistOnly?: boolean; allowlist?: readonly string[]; allowlistPath?: string; requireComplete?: boolean; spreadGroups?: readonly (readonly string[])[] }} [options]
 * @returns {Spec[]}
 */
export function selectShard(specs, { root, shard }, table = loadShardTimings(), options = {}) {
  const { index, count } = shard;
  if (!Number.isInteger(index) || index < 1 || index > count) throw new Error(`invalid shard ${index}/${count}`);
  const activeSpecs = options?.allowlistOnly
    ? filterSpecsToAllowlist(
        specs,
        root,
        options.allowlist ?? loadVitestOnlyAllowlist(options.allowlistPath),
        { requireComplete: options.requireComplete ?? true },
      )
    : specs;
  const byFile = new Map();
  for (const spec of activeSpecs) {
    const file = relative(root, spec.moduleId).split(sep).join('/');
    const group = byFile.get(file);
    if (group) group.push(spec);
    else byFile.set(file, [spec]);
  }
  return planShards([...byFile.keys()], table, count, { spreadGroups: options.spreadGroups })[index - 1].files.flatMap(file => byFile.get(file));
}

/**
 * Sort sharded specs heaviest-first by recorded duration (preserving Vitest's
 * project/groupOrder/isolate ordering) so slow integration files launch at t=0
 * on fresh CI runners instead of falling back to file-size order.
 *
 * @template {{ moduleId: string; project?: { name?: string; config?: { isolate?: boolean; sequence?: { groupOrder?: number } } } | string }} Spec
 * @param {readonly Spec[]} specs
 * @param {string} root
 * @param {{ perFileOverhead?: number; files?: Record<string, number> }} [table]
 * @returns {Spec[]}
 */
export function sortSpecsByRecordedDuration(specs, root, table = loadShardTimings()) {
  const { perFileOverhead, files: recorded } = normalizeTimings(table);
  const relBySpec = new Map();
  const known = [];
  for (const spec of specs) {
    const file = relative(root, spec.moduleId).split(sep).join('/');
    relBySpec.set(spec, file);
    if (isPositive(recorded[file])) known.push(recorded[file]);
  }
  const fallback = median(known);
  const weightOf = spec => (recorded[relBySpec.get(spec)] ?? fallback) + perFileOverhead;
  const projectNameOf = spec => (typeof spec.project === 'string' ? spec.project : (spec.project?.name ?? ''));
  const groupOrderOf = spec => (typeof spec.project === 'object' ? (spec.project?.config?.sequence?.groupOrder ?? 0) : 0);
  const isolateOf = spec => (typeof spec.project === 'object' ? Boolean(spec.project?.config?.isolate) : false);

  return [...specs].sort((a, b) => {
    const groupDiff = groupOrderOf(a) - groupOrderOf(b);
    if (groupDiff !== 0) return groupDiff;
    const nameA = projectNameOf(a);
    const nameB = projectNameOf(b);
    if (nameA !== nameB) return nameA < nameB ? -1 : 1;
    const isoA = isolateOf(a);
    const isoB = isolateOf(b);
    if (isoA !== isoB) return isoA ? -1 : 1;
    const weightDiff = weightOf(b) - weightOf(a);
    if (weightDiff !== 0) return weightDiff;
    const fileA = relBySpec.get(a);
    const fileB = relBySpec.get(b);
    return fileA < fileB ? -1 : fileA > fileB ? 1 : 0;
  });
}
