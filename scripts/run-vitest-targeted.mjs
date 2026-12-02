#!/usr/bin/env node
/**
 * Execute an exact list of targeted Vitest unit test files written by
 * `scripts/ci-binary-trigger.mjs` (`VITEST_TARGET_FILES_OUT`).
 *
 * Safeguards:
 *   - Refuses missing/unreadable `--files-from`, empty target lists, invalid
 *     paths (non-unit-test or path traversal), or missing files on disk so a
 *     broken gate can never silently pass green.
 *   - Chunks long file lists by both count and byte length to prevent OS argv
 *     overflow while keeping normal targeted runs in a single Vitest invocation.
 *   - Passes `--passWithNoTests=false` on every invocation so zero matched tests
 *     always fails the step.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUnitTestFilePath } from './ci-binary-trigger.mjs';

export const DEFAULT_CHUNK_MAX_FILES = 80;
export const DEFAULT_CHUNK_MAX_BYTES = 32 * 1024;

function normalizePath(raw) {
  return String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Parse runner arguments while forwarding unrecognized Vitest flags verbatim. */
export function parseVitestTargetedArgs(argv) {
  let filesFrom;
  let chunkSize = DEFAULT_CHUNK_MAX_FILES;
  let chunkBytes = DEFAULT_CHUNK_MAX_BYTES;
  const extraArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      extraArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--files-from' || arg.startsWith('--files-from=')) {
      const value = arg === '--files-from' ? argv[++i] : arg.slice('--files-from='.length);
      if (!value || value.startsWith('--')) throw new Error('--files-from requires a file path');
      if (filesFrom !== undefined) throw new Error('duplicate --files-from');
      filesFrom = value;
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

  if (!filesFrom) {
    throw new Error('usage: node scripts/run-vitest-targeted.mjs --files-from <path> [-- <vitest args...>]');
  }
  return { filesFrom, chunkSize, chunkBytes, extraArgs };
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

function defaultSpawnVitest(args, cwd) {
  const vitestEntry = resolve(cwd, 'node_modules/vitest/vitest.mjs');
  if (!existsSync(vitestEntry)) {
    throw new Error(`vitest entrypoint not found at ${vitestEntry}; run bun install first`);
  }
  const command = process.versions.bun ? 'node' : process.execPath;
  const result = spawnSync(command, [vitestEntry, ...args], {
    cwd,
    stdio: 'inherit',
    env: process.env,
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
 * Execute targeted Vitest files in argv-safe chunks. Returns exit code (0 only
 * when every chunk succeeded with non-empty verified files).
 */
export function runVitestTargeted(
  argv,
  {
    cwd = process.cwd(),
    spawnVitest = defaultSpawnVitest,
    log = (msg) => console.log(msg),
  } = {},
) {
  const options = parseVitestTargetedArgs(argv);
  const files = loadAndValidateTargetFiles(options.filesFrom, cwd);
  const chunks = chunkTargetFiles(files, {
    maxFiles: options.chunkSize,
    maxBytes: options.chunkBytes,
  });

  log(`[vitest-targeted] Running ${files.length} targeted unit test file(s) across ${chunks.length} batch(es).`);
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
    const code = spawnVitest(vitestArgs, cwd);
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
