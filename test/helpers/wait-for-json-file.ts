import { readFileSync } from 'node:fs';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_INTERVAL_MS = 20;
const PREVIEW_LIMIT = 200;

export interface WaitForJsonOptions {
  /** Maximum wait duration in milliseconds (default: 60_000). */
  timeoutMs?: number;
  /** Poll interval in milliseconds (default: 20). */
  intervalMs?: number;
  /** Optional static or lazy diagnostics appended to the failure error. */
  diagnostics?: string | (() => string);
  /**
   * 每轮「尝试读取之后」调用；返回 true 时停止轮询并按当前状态报错。用于在生产方
   * （通常是 spawn 出来的子进程）已退出时提前失败，而不是空转到超时。
   *
   * 调用时机在 read/parse 之后：即使生产方已退出，只要文件里已经是完整 JSON，
   * 仍会先成功返回，不会把已落盘的结果丢掉。每轮最多调用一次，结果存入局部
   * 变量供失败诊断复用，不会重复回调。
   */
  shouldStop?: () => boolean;
}

export type WaitForFileContentOptions = WaitForJsonOptions;

type ReadResult<T> =
  | { ok: true; value: T }
  | { ok: false; err?: unknown; raw?: string };

interface PollFailure {
  path: string;
  timeoutMs: number;
  sawFile: boolean;
  stopped: boolean;
  lastErr: unknown;
  lastObserved: string;
  diagnostics: WaitForJsonOptions['diagnostics'];
}

/** 这类系统错误意味着目标永远不会变成合法内容，重试无意义，立即抛出。 */
function isFatalReadError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EISDIR' || code === 'EACCES' || code === 'ENOTDIR';
}

/** 文件还没创建（readFileSync 抛 ENOENT），可重试；其余读取错误说明文件已出现。 */
function isNotCreatedError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function previewText(raw: string): string {
  if (raw.length > PREVIEW_LIMIT) {
    return `${JSON.stringify(raw.slice(0, PREVIEW_LIMIT))}…`;
  }
  return JSON.stringify(raw);
}

function formatDiagnostics(diagnostics: WaitForJsonOptions['diagnostics']): string {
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

function describeAttempt(attempt: Extract<ReadResult<unknown>, { ok: false }>): string {
  if (attempt.raw !== undefined) {
    const preview = `${Buffer.byteLength(attempt.raw, 'utf8')} bytes (${previewText(attempt.raw)})`;
    return attempt.err === undefined
      ? previewText(attempt.raw)
      : `${preview}; parse error: ${attempt.err instanceof Error ? attempt.err.message : String(attempt.err)}`;
  }
  if (isNotCreatedError(attempt.err)) return '<missing>';
  return `<read error: ${attempt.err instanceof Error ? attempt.err.message : String(attempt.err)}>`;
}

/**
 * Shared polling core. The final read after deadline / early stop is deliberate:
 * the writer may finish during the last sleep or immediately before shouldStop
 * flips, and throwing while a complete result is already on disk is a flake.
 */
async function pollFile<T>(
  path: string,
  opts: WaitForJsonOptions,
  tryOnce: () => ReadResult<T>,
  describeFailure: (failure: PollFailure) => Error,
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  let lastObserved = '<missing>';
  let sawFile = false;
  let stopped = false;

  while (Date.now() < deadline) {
    const attempt = tryOnce();
    if (attempt.ok) return attempt.value;
    lastErr = attempt.err;
    lastObserved = describeAttempt(attempt);
    if (isFatalReadError(attempt.err)) throw attempt.err;
    if (attempt.raw !== undefined || !isNotCreatedError(attempt.err)) sawFile = true;

    if (opts.shouldStop?.()) { stopped = true; break; }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }

  const finalAttempt = tryOnce();
  if (finalAttempt.ok) return finalAttempt.value;
  lastErr = finalAttempt.err;
  lastObserved = describeAttempt(finalAttempt);
  if (isFatalReadError(finalAttempt.err)) throw finalAttempt.err;
  if (finalAttempt.raw !== undefined || !isNotCreatedError(finalAttempt.err)) sawFile = true;

  throw describeFailure({
    path,
    timeoutMs,
    sawFile,
    stopped,
    lastErr,
    lastObserved,
    diagnostics: opts.diagnostics,
  });
}

function tryReadJson<T>(path: string): ReadResult<T> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    return { ok: false, err };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as T };
  } catch (err) {
    return { ok: false, err, raw };
  }
}

function describeJsonFailure(failure: PollFailure): Error {
  const prefix = failure.stopped ? '生产方已停止等待' : `等待 ${failure.timeoutMs}ms 超时`;
  const detail = !failure.sawFile
    ? '文件始终未创建'
    : `文件已出现但内容始终无法完整解析（最后一次错误：${String((failure.lastErr as Error)?.message ?? failure.lastErr)}）`;
  return new Error(
    `waitForJsonFile ${prefix}，未能从 ${failure.path} 读到完整 JSON：${detail}`
    + `; last observed ${failure.lastObserved}${formatDiagnostics(failure.diagnostics)}`,
  );
}

/**
 * 等到 `path` 上的文件能被完整解析成 JSON 再返回解析结果。
 *
 * 不做 `existsSync` 预检——直接 read/parse：`existsSync` 为真不代表内容写完
 * （writeFileSync 在 create/truncate 后、flush 完成前文件已存在，立刻读会拿到
 * 空/半截内容，JSON.parse 抛 Unexpected EOF，高负载 CI 上被放大成 flake，#3692）；
 * 而且 existsSync 对 ENOTDIR 这类永久错误只返回 false，会让立即失败退化成空等超时。
 *
 * 每轮：read/parse（成功即返回，fatal 系统错误立即抛）→ 记录停止状态（shouldStop
 * 只调一次）→ sleep 轮询。循环因 deadline / shouldStop 退出后**再读一次**，兜住
 * writer 在最后一轮 sleep 期间刚写完或停止信号翻转前刚好落盘的边界。
 *
 * Semantic boundary: a JSON file has no atomic EOF delimiter separating "still
 * being written" from "finished writing invalid JSON". Tests that intentionally
 * assert a file contains invalid JSON MUST NOT use this helper.
 */
export async function waitForJsonFile<T = unknown>(
  path: string,
  opts: WaitForJsonOptions = {},
): Promise<T> {
  return pollFile(path, opts, () => tryReadJson<T>(path), describeJsonFailure);
}

function tryReadMatchingContent(
  path: string,
  matches: (content: string) => boolean,
): ReadResult<string> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    return { ok: false, err };
  }
  // Predicate exceptions are caller bugs, not transient read failures: let them
  // propagate instead of hiding them behind a polling timeout.
  if (matches(raw)) return { ok: true, value: raw };
  return { ok: false, raw };
}

/**
 * Poll until `path` is readable and satisfies the content requirement:
 * - omitted / `undefined`: any non-empty UTF-8 text;
 * - `string`: exact equality with the expected string;
 * - `(content: string) => boolean`: custom predicate returning true.
 *
 * Like waitForJsonFile, permanent filesystem errors fail immediately and the
 * deadline / early-stop path performs one final read before reporting failure.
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

  const matches = typeof expectedOrPredicate === 'string'
    ? (value: string) => value === expectedOrPredicate
    : typeof expectedOrPredicate === 'function'
      ? expectedOrPredicate
      : (value: string) => value.length > 0;

  const expectation = typeof expectedOrPredicate === 'string'
    ? `to equal ${JSON.stringify(expectedOrPredicate)}`
    : typeof expectedOrPredicate === 'function'
      ? 'to satisfy content predicate'
      : 'to be non-empty';

  return pollFile(path, opts, () => tryReadMatchingContent(path, matches), failure => {
    const prefix = failure.stopped
      ? `Stopped waiting for ${failure.path} ${expectation}`
      : `Timed out waiting for ${failure.path} ${expectation} after ${failure.timeoutMs}ms`;
    return new Error(
      `${prefix}; last observed ${failure.lastObserved}${formatDiagnostics(failure.diagnostics)}`,
    );
  });
}
