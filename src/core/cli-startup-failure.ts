import { classifyBwrapNamespaceFailure, type BwrapNamespaceFailure } from './system-bwrap.js';

/** Classify an observed exit, never impose a startup timeout on a live CLI. */
export function isCliStartupFailure(input: {
  code: number | null;
  fresh: boolean;
  ready: boolean;
  argvTurnUnstarted: boolean;
  structuredInputWaiting: boolean;
  nativeInputSeen: boolean;
  elapsedMs: number;
}): boolean {
  if (!input.fresh || input.code == null || input.code === 0) return false;
  if (input.nativeInputSeen) return false;
  if (!input.ready || input.argvTurnUnstarted) return true;
  // A dead pane can pass a quiescence/timeout-based composer check before the
  // liveness probe detects its exit. With a pending structured turn, only real
  // native input evidence disproves a fast startup failure, not that heuristic.
  return input.elapsedMs < 30_000 && input.structuredInputWaiting;
}

/** Log fixed categories only. A terminal tail may contain prompts or secrets. */
export function startupExitHint(
  tail?: string,
  stderrFallback?: string,
  sandboxNamespace?: BwrapNamespaceFailure,
): string {
  if (!tail?.trim()) {
    if (!stderrFallback?.trim()) return sandboxNamespace ? 'sandbox_namespace' : 'no_output';
    tail = stderrFallback;
  }
  if (classifyBwrapNamespaceFailure(tail) || sandboxNamespace) return 'sandbox_namespace';
  if (/\bbwrap:/i.test(tail)) return 'sandbox_bwrap';
  if (/database is locked|SQLITE_BUSY|pool timed out while waiting for an open connection/i.test(tail)) return 'database_busy';
  if (/no space left on device|disk quota exceeded/i.test(tail)) return 'storage_full';
  if (/too many open files/i.test(tail)) return 'open_file_limit';
  if (/permission denied|operation not permitted/i.test(tail)) return 'permission_denied';
  if (/unexpected argument|unrecognized option/i.test(tail)) return 'invalid_argument';
  if (/timed out|deadline exceeded/i.test(tail)) return 'timeout';
  return 'unclassified';
}
