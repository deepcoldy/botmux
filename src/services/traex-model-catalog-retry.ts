import { parseTestMsEnv } from '../utils/timing.js';

/** One flow, one in-flight read. No unbounded polling or background schedule.
 * The owning worker supplies its generation/input/cancellation fence. The value
 * is generic so callers can retain read provenance alongside a snapshot. */
export async function readTraexCatalogWithRetry<T>(input: {
  read: () => Promise<T | null>;
  isCurrent: () => boolean;
  isSuccess?: (value: T) => boolean;
  wait?: (delayMs: number) => Promise<void>;
  /** The owner already performed (and failed) the first read. */
  firstReadFailed?: boolean;
}): Promise<T | null> {
  const wait = input.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const isSuccess = input.isSuccess ?? (() => true);
  const retryWaitMs = parseTestMsEnv('BOTMUX_TEST_TRAEX_CATALOG_RETRY_WAIT_MS') ?? 30_000;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!input.isCurrent()) return null;
    let result: T | null = null;
    if (!(attempt === 0 && input.firstReadFailed)) {
      try { result = await input.read(); } catch { /* query failure is inconclusive */ }
    }
    if (!input.isCurrent()) return null;
    if (result !== null && isSuccess(result)) return result;
    if (attempt < 2) await wait(retryWaitMs);
  }
  return null;
}
