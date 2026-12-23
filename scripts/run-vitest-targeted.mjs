#!/usr/bin/env node
/**
 * Execute either:
 *   1. An exact list of targeted Vitest unit test files written by
 *      `scripts/ci-binary-trigger.mjs` (`--files-from <path>`), or
 *   2. The checked-in Vitest-only allowlist (`--vitest-only-allowlist`,
 *      optionally with `--shard=i/N` and `--dry-run`) to reproduce CI's
 *      split-engine Vitest leg locally without changing default `bun run test`.
 *
 * Safeguards:
 *   - Refuses missing/unreadable `--files-from`, empty target lists, invalid
 *     paths (non-unit-test or path traversal), or missing files on disk so a
 *     broken gate can never silently pass green.
 *   - Refuses missing, malformed, or stale entries in
 *     `test/vitest-only-allowlist.json` when running `--vitest-only-allowlist`.
 *     The completed empty allowlist is valid and explicitly passes with no tests.
 *   - Chunks long `--files-from` lists by both count and byte length to prevent
 *     OS argv overflow while keeping normal targeted runs in one Vitest call.
 *   - Passes `--passWithNoTests=false` whenever tests are expected so zero
 *     matched tests fails the step; only the completed empty allowlist opts out.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUnitTestFilePath } from './ci-binary-trigger.mjs';
import {
  VITEST_ONLY_ALLOWLIST_ENV,
  loadShardTimings,
  loadVitestOnlyAllowlist,
  planShards,
} from './duration-shards.mjs';

export const DEFAULT_CHUNK_MAX_FILES = 80;
export const DEFAULT_CHUNK_MAX_BYTES = 32 * 1024;

function normalizePath(raw) {
  return String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function parseShardSpec(value) {
  const match = /^(\d+)\/(\d+)$/.exec(String(value ?? ''));
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || count < 1 || index > count) {
    throw new Error(`invalid --shard ${value}; expected index/count with 1 <= index <= count`);
  }
  return { index, count };
}

/** Parse runner arguments while forwarding unrecognized Vitest flags verbatim. */
export function parseVitestTargetedArgs(argv) {
  let filesFrom;
  let vitestOnlyAllowlist = false;
  let shard;
  let dryRun = false;
  let chunkSize = DEFAULT_CHUNK_MAX_FILES;
  let chunkBytes = DEFAULT_CHUNK_MAX_BYTES;
  const extraArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      extraArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--vitest-only-allowlist') {
      vitestOnlyAllowlist = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--files-from' || arg.startsWith('--files-from=')) {
      const value = arg === '--files-from' ? argv[++i] : arg.slice('--files-from='.length);
      if (!value || value.startsWith('--')) throw new Error('--files-from requires a file path');
      if (filesFrom !== undefined) throw new Error('duplicate --files-from');
      filesFrom = value;
      continue;
    }
    if (arg === '--shard' || arg.startsWith('--shard=')) {
      const value = arg === '--shard' ? argv[++i] : arg.slice('--shard='.length);
      if (!value || value.startsWith('--')) throw new Error('--shard requires index/count');
      if (shard !== undefined) throw new Error('duplicate --shard');
      shard = parseShardSpec(value);
      continue;
    }
    if (arg === '--chunk-size' || arg.startsWith('--chunk-size=')) {
      const value = arg === '--chunk-size' ? argv[++i] : arg.slice('--chunk-size='.length);
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error(`invalid --chunk-size: ${value}`);
      }
      chunkSize = parsed;
      continue;
    }
    if (arg === '--chunk-bytes' || arg.startsWith('--chunk-bytes=')) {
      const value = arg === '--chunk-bytes' ? argv[++i] : arg.slice('--chunk-bytes='.length);
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 256) {
        throw new Error(`invalid --chunk-bytes: ${value}`);
      }
      chunkBytes = parsed;
      continue;
    }
    extraArgs.push(arg);
  }

  if (filesFrom && vitestOnlyAllowlist) {
    throw new Error('--files-from cannot be combined with --vitest-only-allowlist');
  }
  if (!filesFrom && !vitestOnlyAllowlist) {
    throw new Error(
      'usage: node scripts/run-vitest-targeted.mjs (--files-from <path> | --vitest-only-allowlist [--shard=i/N]) [--dry-run] [-- <vitest args...>]',
    );
  }
  if (shard && !vitestOnlyAllowlist) {
    throw new Error('--shard can only be used together with --vitest-only-allowlist');
  }
  return { filesFrom, vitestOnlyAllowlist, shard, dryRun, chunkSize, chunkBytes, extraArgs };
}

/**
 * Load, deduplicate, and strictly validate target unit test files from disk.
 * Rejects empty lists, invalid paths, and missing files rather than passing green.
 */
export function loadAndValidateTargetFiles(filesFrom, cwd = process.cwd()) {
  if (!existsSync(filesFrom)) {
    throw new Error(`target file list does not exist: ${filesFrom}`);
  }
  const raw = readFileSync(filesFrom, 'utf8');
  const seen = new Set();
  const files = [];
  const invalid = [];
  const missing = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const normalized = normalizePath(trimmed);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (normalized.startsWith('/') || normalized.split('/').includes('..') || !isUnitTestFilePath(normalized)) {
      invalid.push(normalized);
      continue;
    }
    if (!existsSync(join(cwd, normalized))) {
      missing.push(normalized);
      continue;
    }
    files.push(normalized);
  }

  if (invalid.length > 0) {
    throw new Error(`invalid targeted Vitest path(s): ${invalid.join(', ')}`);
  }
  if (missing.length > 0) {
    throw new Error(`missing targeted Vitest file(s) on disk: ${missing.join(', ')}`);
  }
  if (files.length === 0) {
    throw new Error(`refusing to pass with 0 targeted Vitest files in ${filesFrom}`);
  }

  files.sort();
  return files;
}

/** Split sorted target paths into argv-safe chunks bounded by count and byte size. */
export function chunkTargetFiles(
  files,
  { maxFiles = DEFAULT_CHUNK_MAX_FILES, maxBytes = DEFAULT_CHUNK_MAX_BYTES } = {},
) {
  const chunks = [];
  let current = [];
  let currentBytes = 0;

  for (const file of files) {
    const entryBytes = Buffer.byteLength(file, 'utf8') + 1;
    if (
      current.length > 0
      && (current.length >= maxFiles || currentBytes + entryBytes > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(file);
    currentBytes += entryBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function defaultSpawnVitest(args, cwd, envOverrides = {}) {
  const vitestEntry = resolve(cwd, 'node_modules/vitest/vitest.mjs');
  if (!existsSync(vitestEntry)) {
    throw new Error(`vitest entrypoint not found at ${vitestEntry}; run bun install first`);
  }
  const env = { ...process.env };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const command = process.versions.bun ? 'node' : process.execPath;
  const result = spawnSync(command, [vitestEntry, ...args], {
    cwd,
    stdio: 'inherit',
    env,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.signal) {
    return 128;
  }
  return result.status ?? 1;
}

/**
 * Execute targeted Vitest files in argv-safe chunks, or execute the checked-in
 * Vitest-only allowlist via `--vitest-only-allowlist [--shard=i/N]`.
 * Returns exit code (0 only when every batch succeeded with verified files).
 */
export function runVitestTargeted(
  argv,
  {
    cwd = process.cwd(),
    spawnVitest = defaultSpawnVitest,
    log = (msg) => console.log(msg),
    timings,
  } = {},
) {
  const options = parseVitestTargetedArgs(argv);

  if (options.vitestOnlyAllowlist) {
    const allowlistPath = join(cwd, 'test/vitest-only-allowlist.json');
    const allowlist = loadVitestOnlyAllowlist(allowlistPath);
    const missing = allowlist.filter((file) => !existsSync(join(cwd, file)));
    if (missing.length > 0) {
      throw new Error(
        `missing Vitest-only allowlist file(s) on disk (${missing.length}): ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}`,
      );
    }
    const shard = options.shard ?? { index: 1, count: 1 };
    const table = timings ?? loadShardTimings(join(cwd, 'test/shard-timings.json'));
    const plan = planShards(allowlist, table, shard.count)[shard.index - 1];
    if (plan.files.length === 0 && allowlist.length > 0) {
      throw new Error(`refusing to pass with 0 allowlist Vitest files in shard ${shard.index}/${shard.count}`);
    }
    log(
      `[vitest-allowlist] Shard ${shard.index}/${shard.count}: ${plan.files.length}/${allowlist.length} allowlist file(s), `
      + `planned load ${plan.load.toFixed(1)}s (${(plan.load / 60).toFixed(1)}m).`,
    );
    if (options.dryRun) {
      const preview = plan.files.slice(0, 5);
      log(`[vitest-allowlist] Dry-run only; heaviest files first: ${preview.join(', ')}`);
      return 0;
    }
    const vitestArgs = [
      'run',
      '--project',
      'unit',
      allowlist.length === 0 ? '--passWithNoTests=true' : '--passWithNoTests=false',
      `--shard=${shard.index}/${shard.count}`,
      ...options.extraArgs,
    ];
    const code = spawnVitest(vitestArgs, cwd, { [VITEST_ONLY_ALLOWLIST_ENV]: '1' });
    if (code !== 0) {
      return code;
    }
    log(`[vitest-allowlist] Shard ${shard.index}/${shard.count} (${plan.files.length} allowlist file(s)) passed.`);
    return 0;
  }

  const files = loadAndValidateTargetFiles(options.filesFrom, cwd);
  const chunks = chunkTargetFiles(files, {
    maxFiles: options.chunkSize,
    maxBytes: options.chunkBytes,
  });

  log(`[vitest-targeted] Running ${files.length} targeted unit test file(s) across ${chunks.length} batch(es).`);
  if (options.dryRun) {
    log(`[vitest-targeted] Dry-run only; first files: ${files.slice(0, 5).join(', ')}`);
    return 0;
  }
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (chunks.length > 1) {
      log(`[vitest-targeted] Batch ${i + 1}/${chunks.length} (${chunk.length} file(s))`);
    }
    const vitestArgs = [
      'run',
      '--project',
      'unit',
      '--passWithNoTests=false',
      ...options.extraArgs,
      ...chunk,
    ];
    const code = spawnVitest(vitestArgs, cwd, { [VITEST_ONLY_ALLOWLIST_ENV]: undefined });
    if (code !== 0) {
      return code;
    }
  }
  log(`[vitest-targeted] All ${files.length} targeted unit test file(s) passed.`);
  return 0;
}

function isMain() {
  try {
    return !!process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const exitCode = runVitestTargeted(process.argv.slice(2));
    process.exit(exitCode);
  } catch (error) {
    console.error(`[vitest-targeted] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
