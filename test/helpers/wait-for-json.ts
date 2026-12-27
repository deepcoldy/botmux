/**
 * Cross-runner (Bun test + Vitest) helpers for polling files written by child
 * processes without racing the truncate-create-before-write window.
 *
 * Uses a plain deadline loop — NEVER `expect.poll`, which is Vitest-only and
 * throws `expect.poll is not a function` under `bun test`.
 *
 * Semantic boundary: for a single JSON file there is no atomic EOF delimiter
 * separating "still being written" from "finished writing invalid JSON".
 * Therefore `waitForJson` retries parse failures until timeout and surfaces
 * the last observed byte count, content preview, parse error, and optional
 * caller diagnostics on timeout. Tests that intentionally assert a file
 * contains invalid JSON MUST NOT use `waitForJson`.
 */
import { readFileSync } from 'node:fs';

export interface WaitForJsonOptions {
  /** Maximum wait duration in milliseconds (default: 10_000). */
  timeoutMs?: number;
  /** Poll interval in milliseconds (default: 25). */
  intervalMs?: number;
  /** Optional static or lazy diagnostics appended to the timeout error. */
  diagnostics?: string | (() => string);
  /** Optional early-stop predicate (e.g. child process exited). */
  stopWhen?: () => boolean;
}

export type WaitForFileContentOptions = WaitForJsonOptions;

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_INTERVAL_MS = 25;
const PREVIEW_LIMIT = 200;

function formatDiagnostics(diagnostics: string | (() => string) | undefined): string {
  if (diagnostics === undefined) return '';
  let text: string;
  if (typeof diagnostics === 'function') {
    try {
      text = diagnostics();
    } catch (err) {
      text = `<diagnostics failed: ${err instanceof Error ? err.message : String(err)}>`;
    }
  } else {
    text = diagnostics;
  }
  return text ? `\n${text}` : '';
}

function previewText(raw: string): string {
  if (raw.length > PREVIEW_LIMIT) {
    return `${JSON.stringify(raw.slice(0, PREVIEW_LIMIT))}…`;
  }
  return JSON.stringify(raw);
}

/**
 * Best-effort synchronous read of a complete JSON file.
 * Returns `undefined` when the file does not exist yet (ENOENT), is empty, or
 * contains truncated/unparseable JSON. Other filesystem errors are rethrown.
 */
export function readJsonFile<T = unknown>(path: string): T | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (raw.length === 0) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/**
 * Poll until `path` contains a complete, parseable JSON value.
 * Throws a diagnostic error carrying `last observed` (byte count, content
 * preview, parse/read error) and optional caller diagnostics on timeout.
 */
export async function waitForJson<T = unknown>(
  path: string,
  opts: WaitForJsonOptions = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  let lastObserved = '<missing>';
  let stoppedEarly = false;

  const tryOnce = (): { ok: true; value: T } | { ok: false } => {
    try {
      const raw = readFileSync(path, 'utf8');
      try {
        return { ok: true, value: JSON.parse(raw) as T };
      } catch (parseErr) {
        const bytes = Buffer.byteLength(raw, 'utf8');
        const parseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
        lastObserved = `${bytes} bytes (${previewText(raw)}); parse error: ${parseMsg}`;
        return { ok: false };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        lastObserved = `<read error: ${err instanceof Error ? err.message : String(err)}>`;
      }
      return { ok: false };
    }
  };

  for (;;) {
    const attempt = tryOnce();
    if (attempt.ok) return attempt.value;
    if (opts.stopWhen?.()) {
      // One final read closes the window where the writer finished right
      // before the stop signal (e.g. child process exiting after writeFileSync).
      const finalAttempt = tryOnce();
      if (finalAttempt.ok) return finalAttempt.value;
      stoppedEarly = true;
      break;
    }
    if (Date.now() >= deadline) break;
    await new Promise<void>(resolve => setTimeout(resolve, intervalMs));
  }

  const detail = formatDiagnostics(opts.diagnostics);
  const prefix = stoppedEarly
    ? `Stopped waiting for valid JSON in ${path}`
    : `Timed out waiting for valid JSON in ${path} after ${timeoutMs}ms`;
  throw new Error(`${prefix}; last observed ${lastObserved}${detail}`);
}

/**
 * Best-effort synchronous read of a non-empty UTF-8 text file.
 * Returns `undefined` when the file does not exist yet (ENOENT) or is empty.
 * Other filesystem errors are rethrown.
 */
export function readNonEmptyFile(path: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  return raw.length > 0 ? raw : undefined;
}

/**
 * Poll until `path` is readable and satisfies the content requirement:
 * - omitted / `undefined`: any non-empty UTF-8 text;
 * - `string`: exact equality with the expected string;
 * - `(content: string) => boolean`: custom predicate returning true.
 *
 * Throws a diagnostic error carrying `last observed` and optional diagnostics
 * on timeout.
 */
export async function waitForFileContent(
  path: string,
  opts?: WaitForFileContentOptions,
): Promise<string>;
export async function waitForFileContent(
  path: string,
  expectedOrPredicate: string | ((content: string) => boolean) | undefined,
  opts?: WaitForFileContentOptions,
): Promise<string>;
export async function waitForFileContent(
  path: string,
  expectedOrPredicateOrOpts?: string | ((content: string) => boolean) | WaitForFileContentOptions,
  maybeOpts?: WaitForFileContentOptions,
): Promise<string> {
  let expectedOrPredicate: string | ((content: string) => boolean) | undefined;
  let opts: WaitForFileContentOptions;

  if (
    expectedOrPredicateOrOpts !== null
    && typeof expectedOrPredicateOrOpts === 'object'
  ) {
    expectedOrPredicate = undefined;
    opts = expectedOrPredicateOrOpts;
  } else {
    expectedOrPredicate = expectedOrPredicateOrOpts;
    opts = maybeOpts ?? {};
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;

  const matches = typeof expectedOrPredicate === 'string'
    ? (value: string) => value === expectedOrPredicate
    : typeof expectedOrPredicate === 'function'
      ? expectedOrPredicate
      : (value: string) => value.length > 0;

  const expectation = typeof expectedOrPredicate === 'string'
    ? `to contain ${JSON.stringify(expectedOrPredicate)}`
    : typeof expectedOrPredicate === 'function'
      ? 'to satisfy content predicate'
      : 'to be non-empty';

  let lastObserved = '<missing>';
  let stoppedEarly = false;

  const tryOnce = (): { ok: true; value: string } | { ok: false } => {
    try {
      const value = readFileSync(path, 'utf8');
      lastObserved = previewText(value);
      if (matches(value)) return { ok: true, value };
      return { ok: false };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        lastObserved = `<read error: ${err instanceof Error ? err.message : String(err)}>`;
      }
      return { ok: false };
    }
  };

  for (;;) {
    const attempt = tryOnce();
    if (attempt.ok) return attempt.value;
    if (opts.stopWhen?.()) {
      const finalAttempt = tryOnce();
      if (finalAttempt.ok) return finalAttempt.value;
      stoppedEarly = true;
      break;
    }
    if (Date.now() >= deadline) break;
    await new Promise<void>(resolve => setTimeout(resolve, intervalMs));
  }

  const detail = formatDiagnostics(opts.diagnostics);
  const prefix = stoppedEarly
    ? `Stopped waiting for ${path} ${expectation}`
    : `Timed out waiting for ${path} ${expectation}`;
  throw new Error(`${prefix}; last observed ${lastObserved}${detail}`);
}
