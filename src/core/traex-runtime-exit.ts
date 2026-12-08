/**
 * Classification of the worker exit codes that belong to the shared TRAE
 * skills-cache start gate.
 *
 * The daemon must distinguish "runtime retired" (79) from "start gate timed
 * out" (78):
 *   - 79 may auto-start a successor for handed-over inputs;
 *   - 78 must NOT, because the same occupant is still alive and the successor
 *     would immediately hit the same blocker (a restart storm). Its inputs wait
 *     for the next user message or a released occupant.
 */
import { WORKER_EXIT_RUNTIME_RETIRED, WORKER_EXIT_TRAEX_RUNTIME_BLOCKED } from './retired-runtime-exit.js';

export interface TraexRuntimeExitClass {
  /** A deliberate generation end: suppress crash/ambiguity notices. */
  deliberate: boolean;
  /** The bounded start gate timed out. */
  blocked: boolean;
  /** Whether the daemon may start a successor for handed-over inputs. */
  autoSuccessor: boolean;
}

export function classifyTraexRuntimeExit(code: number | null | undefined): TraexRuntimeExitClass {
  if (code === WORKER_EXIT_TRAEX_RUNTIME_BLOCKED) {
    return { deliberate: true, blocked: true, autoSuccessor: false };
  }
  if (code === WORKER_EXIT_RUNTIME_RETIRED) {
    return { deliberate: true, blocked: false, autoSuccessor: true };
  }
  return { deliberate: false, blocked: false, autoSuccessor: false };
}

/**
 * Dedupe key for the `traex_runtime_deferred` notice. Deliberately excludes the
 * worker generation so a respawn that hits the same blocker does not re-notify.
 */
export function traexRuntimeDeferredNoticeKey(detail: string): string {
  return detail;
}
