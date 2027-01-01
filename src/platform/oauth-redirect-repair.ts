import { clearPlatformOAuthRedirectRepairThrough } from './binding.js';
import {
  repairOpenPlatformRedirects,
  type RepairOpenPlatformRedirectsResult,
} from '../setup/open-platform-redirect-repair.js';

export interface PlatformOAuthRedirectRepairDependencies {
  repair?: () => Promise<RepairOpenPlatformRedirectsResult>;
  clearThrough?: (revision: number) => number;
  log?: (message: string) => void;
  /** Test seam for deterministic backoff; production uses capped exponential delay. */
  retryDelayMs?: (consecutiveFailures: number) => number;
}

/**
 * Run the latest durable redirect-repair generation at a time. Requests arriving
 * during a remote batch coalesce into one follow-up. A failed generation re-arms
 * with capped backoff even on a stable control connection; a newer ACK can still
 * trigger an immediate attempt and supersedes older retry state.
 */
export function createPlatformOAuthRedirectRepairTrigger(
  dependencies: PlatformOAuthRedirectRepairDependencies = {},
): (revision: number) => void {
  const repair = dependencies.repair ?? (() => repairOpenPlatformRedirects());
  const clearThrough = dependencies.clearThrough ?? clearPlatformOAuthRedirectRepairThrough;
  const retryDelayMs = dependencies.retryDelayMs ?? (failures =>
    Math.min(30_000, 1_000 * 2 ** Math.min(Math.max(0, failures - 1), 5)));
  const log = dependencies.log ?? (message => console.warn(`[platform-oauth] ${message}`));
  const safeLog = (message: string): void => {
    try { log(message); } catch { /* logging must not stall the durable retry */ }
  };

  /** True only when the remote wanted set is complete and local cleanup ran. */
  const runOnce = async (revision: number): Promise<boolean> => {
    try {
      const outcome = await repair();
      if (!outcome.ok) {
        safeLog(`OAuth 回调白名单自动对账未完成（代际 ${revision}）：${outcome.message}`);
        return false;
      }
      const incomplete = outcome.results.filter(item => item.status !== 'fixed' && item.status !== 'unchanged');
      if (incomplete.length > 0) {
        safeLog(`OAuth 回调白名单自动对账部分完成（代际 ${revision}，${incomplete.length} 个 Bot 待处理）`);
        return false;
      }
      clearThrough(revision);
      return true;
    } catch (error) {
      safeLog(`OAuth 回调白名单自动对账失败（代际 ${revision}）：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  let running = false;
  let pendingRevision: number | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveFailures = 0;

  const clearRetryTimer = (): void => {
    if (!retryTimer) return;
    clearTimeout(retryTimer);
    retryTimer = null;
  };

  const armRetry = (revision: number): void => {
    pendingRevision = pendingRevision === undefined ? revision : Math.max(pendingRevision, revision);
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (pendingRevision !== undefined) trigger(pendingRevision);
    }, retryDelayMs(consecutiveFailures));
  };

  const pump = async (): Promise<void> => {
    try {
      while (pendingRevision !== undefined) {
        const revision = pendingRevision;
        pendingRevision = undefined;
        const repaired = await runOnce(revision);
        if (repaired) {
          consecutiveFailures = 0;
          continue;
        }
        consecutiveFailures += 1;
        if (pendingRevision === undefined) {
          // Requeue before sleeping. A newer request arriving after this point
          // cancels the timer and runs immediately; it is never lost.
          armRetry(revision);
          break;
        }
        // A newer generation already queued during this batch supersedes the
        // failed one, so run it immediately rather than sleeping on the old rev.
      }
    } finally {
      running = false;
      // Do not bypass an armed backoff. This path is only for unexpected exits
      // or requests that arrived without a timer being armed.
      if (pendingRevision !== undefined && !retryTimer) trigger(pendingRevision);
    }
  };

  const trigger = (revision: number): void => {
    clearRetryTimer();
    pendingRevision = pendingRevision === undefined ? revision : Math.max(pendingRevision, revision);
    if (running) return;
    running = true;
    void pump();
  };
  return trigger;
}
