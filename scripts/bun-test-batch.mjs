import { resolve } from 'node:path';

export const DEFAULT_BUN_TEST_BATCH_SIZE = 50;
export const MAX_BUN_TEST_BATCH_SIZE = 200;

export function resolveBunTestBatchSize(raw = process.env.BOTMUX_BUN_TEST_BATCH_SIZE) {
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_BUN_TEST_BATCH_SIZE;
  const size = Number(raw);
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_BUN_TEST_BATCH_SIZE) {
    throw new Error(`BOTMUX_BUN_TEST_BATCH_SIZE must be an integer in 1..${MAX_BUN_TEST_BATCH_SIZE}; got ${raw}`);
  }
  return size;
}

/**
 * Duration-cap batches without giving up startup amortisation for tiny files.
 * `size` remains the hard file-count cap; `targetSeconds` closes a non-empty
 * batch before adding a file would exceed the recorded-duration budget. A single
 * file heavier than the target stays alone rather than being split or dropped.
 * Unknown files receive the shard planner's median weight through `weightOf`.
 */
export function chunkBunTestFilesByDuration(files, size, weightOf, targetSeconds = 10) {
  if (!Number.isSafeInteger(size) || size < 1) throw new Error(`invalid Bun batch size ${size}`);
  if (!Number.isFinite(targetSeconds) || targetSeconds <= 0) throw new Error(`invalid Bun batch duration target ${targetSeconds}`);
  const groups = [];
  let current = [];
  let seconds = 0;
  for (const file of files) {
    const duration = weightOf(file);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error(`invalid Bun batch duration for ${file}: ${duration}`);
    if (current.length > 0 && (current.length >= size || seconds + duration > targetSeconds)) {
      groups.push(current);
      current = [];
      seconds = 0;
    }
    current.push(file);
    seconds += duration;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

function decodeXml(value) {
  return value.replace(/&(?:#(\d+)|#x([\da-f]+)|amp|lt|gt|quot|apos);/gi, (entity, decimal, hex) => {
    if (decimal) return String.fromCodePoint(Number(decimal));
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    return ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" })[entity.toLowerCase()];
  });
}

function xmlAttributes(tag) {
  const attributes = {};
  for (const match of tag.matchAll(/([:\w-]+)\s*=\s*"([^"]*)"/g)) {
    attributes[match[1]] = decodeXml(match[2]);
  }
  return attributes;
}

/**
 * Validate Bun's JUnit evidence at FILE granularity. A successful process-wide
 * `Ran N tests across M files` line still cannot reveal an empty file in a batch
 * (Bun counts M from argv), so exit code + the aggregate summary is not enough.
 */
export function parseBunBatchJunit(xml, expectedFiles) {
  const expected = new Set(expectedFiles);
  const byResolvedPath = new Map(expectedFiles.map(file => [resolve(file), file]));
  const times = {};
  let suiteDepth = 0;
  for (const match of xml.matchAll(/<\/?testsuite\b[^>]*>/g)) {
    const tag = match[0];
    if (tag.startsWith('</')) {
      suiteDepth -= 1;
      if (suiteDepth < 0) throw new Error('invalid Bun JUnit nesting');
      continue;
    }
    const topLevel = suiteDepth === 0;
    const selfClosing = tag.endsWith('/>');
    if (!selfClosing) suiteDepth += 1;
    if (!topLevel) continue;
    const attributes = xmlAttributes(tag);
    const reportedPath = attributes.file ?? attributes.name;
    const file = expected.has(reportedPath)
      ? reportedPath
      : byResolvedPath.get(reportedPath ? resolve(reportedPath) : '');
    if (!file) throw new Error(`unexpected or missing file in Bun JUnit suite: ${reportedPath ?? '<none>'}`);
    if (Object.hasOwn(times, file)) throw new Error(`duplicate Bun JUnit suite for ${file}`);
    const tests = Number(attributes.tests);
    const skipped = Number(attributes.skipped);
    const seconds = Number(attributes.time);
    const failures = Number(attributes.failures);
    if (!Number.isSafeInteger(tests) || tests < 1
      || !Number.isSafeInteger(skipped) || skipped < 0 || skipped > tests) {
      throw new Error(`invalid Bun JUnit test/skip counts for ${file}`);
    }
    if (!Number.isFinite(seconds) || seconds < 0 || !Number.isFinite(failures) || failures !== 0) {
      throw new Error(`invalid Bun JUnit timing/failure count for ${file}`);
    }
    times[file] = seconds;
  }
  if (suiteDepth !== 0) throw new Error('unterminated Bun JUnit testsuite');
  for (const file of expectedFiles) {
    if (!Object.hasOwn(times, file)) throw new Error(`Bun JUnit omitted ${file}; refusing to count it as collected`);
  }
  return times;
}

/**
 * Preserve the batch's total wall time while giving shard planning useful
 * per-file weights. JUnit time measures test execution; the remaining process
 * startup/preload time is shared evenly. If clock domains disagree, scale the
 * relative weights instead of inventing a larger total.
 */
export function allocateBunBatchDurations(files, wallSeconds, fileTimes) {
  if (!Number.isFinite(wallSeconds) || wallSeconds <= 0) throw new Error('invalid Bun batch wall time');
  const measured = files.map(file => {
    const seconds = fileTimes[file];
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`missing Bun JUnit time for ${file}`);
    return seconds;
  });
  const sum = measured.reduce((total, seconds) => total + seconds, 0);
  const scale = sum > wallSeconds && sum > 0 ? wallSeconds / sum : 1;
  const overhead = sum <= wallSeconds ? (wallSeconds - sum) / files.length : 0;
  return Object.fromEntries(files.map((file, index) => [
    file, Math.max(0.001, measured[index] * scale + overhead),
  ]));
}

/** Bound a wedged batch to two legacy file walls instead of 50 × 12 minutes. */
export function bunBatchWallLimit(fileCount, fileWallMs) {
  if (!Number.isSafeInteger(fileCount) || fileCount < 1
    || !Number.isFinite(fileWallMs) || fileWallMs <= 0) throw new Error('invalid Bun batch wall inputs');
  return Math.min(fileWallMs * fileCount, fileWallMs * 2);
}

export function parseBunBatchSummary(output, fileCount) {
  const matches = [...output.matchAll(/^Ran (\d+) tests? across (\d+) files?\./gm)];
  const summary = matches.at(-1);
  if (!summary) throw new Error('no aggregate "Ran N tests across M files" summary');
  if (Number(summary[1]) < 1) throw new Error('the batch collected zero tests');
  if (Number(summary[2]) !== fileCount) {
    throw new Error(`batch summary covers ${summary[2]} files, expected ${fileCount}`);
  }
}

export const BUN_BATCH_ONLY_FAILURE_MESSAGE = 'BATCH-ONLY FAILURE (possible hidden cross-file state pollution): '
  + 'the batch failed or could not be verified, but every file passed in its own process. '
  + 'This run is FAILED, not green. Diagnose the interaction and add the implicated file(s) '
  + 'to BUN_ISOLATED_FILES in scripts/bun-test-shards.mjs.';

/**
 * Execute one batch, with automatic one-process-per-file attribution on any
 * failure. Isolated passes cannot erase the original red batch: when every
 * retry passes, every file receives a batch-only failure verdict.
 */
export async function runBunGroup(files, { runBatch, runOne, onBatchFailure = () => {}, onRetryResult = () => {} }) {
  if (files.length === 0) throw new Error('refusing to execute an empty Bun file group');
  if (files.length === 1) return { results: [await runOne(files[0])], batch: undefined, batchOnlyFailure: false };

  const batch = await runBatch(files);
  if (batch.ok) {
    const results = files.map(file => {
      const seconds = batch.fileSeconds?.[file];
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`batch omitted a valid duration for ${file}`);
      return { file, ok: true, seconds, mode: 'batch' };
    });
    return { results, batch, batchOnlyFailure: false };
  }

  onBatchFailure(batch);
  if (!Number.isFinite(batch.seconds) || batch.seconds <= 0) throw new Error('invalid failed-batch duration');
  const batchShare = batch.seconds / files.length;
  const results = [];
  for (const file of files) {
    const result = await runOne(file);
    if (!Number.isFinite(result.seconds) || result.seconds <= 0) throw new Error(`invalid isolated duration for ${file}`);
    const timedResult = { ...result, seconds: result.seconds + batchShare, mode: 'isolated-retry' };
    results.push(timedResult);
    // Stream provisional results so cancellation retains completed retry
    // timings. If every retry passes, these SAME objects turn red below and the
    // caller updates their checkpoint entries instead of appending duplicates.
    onRetryResult(timedResult);
  }
  if (results.some(result => !result.ok)) return { results, batch, batchOnlyFailure: false };
  for (const result of results) {
    result.ok = false;
    result.failureKind = 'batch-only';
    result.out = BUN_BATCH_ONLY_FAILURE_MESSAGE;
  }
  return { results, batch, batchOnlyFailure: true };
}
