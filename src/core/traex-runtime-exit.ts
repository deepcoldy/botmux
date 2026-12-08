/**
 * Classification of the worker exit codes that belong to the shared TRAE
 * skills-cache start gate.
 *
 * The daemon must distinguish "runtime retired" (79) from "start gate timed
 * out" (78) and "RPC viewer timed out after opening dispatch" (77):
 *   - 79 may auto-start a successor for handed-over inputs;
 *   - 78 keeps the uncommitted opening and queued inputs in the journal;
 *   - 77 leaves the dispatched opening to exact RPC teardown recovery and only
 *     journals later unwritten inputs;
 *   - 78 and 77 must NOT auto-start a successor into the same live blocker.
 */
import type { TraexRuntimeBlocker } from '../services/traex-runtime-registry.js';
import {
  WORKER_EXIT_RUNTIME_RETIRED,
  WORKER_EXIT_TRAEX_RPC_VIEWER_BLOCKED,
  WORKER_EXIT_TRAEX_RUNTIME_BLOCKED,
} from './retired-runtime-exit.js';

/** The bounded main start gate expired before the opening input was dispatched. */
export class TraexRuntimeGateBlockedError extends Error {
  constructor(readonly detail: string, readonly blockers: TraexRuntimeBlocker[] = []) {
    super(`TRAE runtime gate stayed blocked: ${detail}`);
    this.name = 'TraexRuntimeGateBlockedError';
  }
}

/** The RPC viewer peer gate expired after engagement; freshness of the opening
 * dispatch is decided by the init catch, not assumed by this error alone. */
export class TraexRuntimeViewerBlockedError extends Error {
  constructor(readonly detail: string, readonly blockers: TraexRuntimeBlocker[] = []) {
    super(`TRAE runtime gate refused the RPC viewer: ${detail}`);
    this.name = 'TraexRuntimeViewerBlockedError';
  }
}

export interface TraexRuntimeExitClass {
  /** A deliberate generation end: suppress crash/ambiguity notices. */
  deliberate: boolean;
  /** A bounded runtime gate timed out, before or after RPC opening dispatch. */
  blocked: boolean;
  /** Whether the daemon may start a successor for handed-over inputs. */
  autoSuccessor: boolean;
  /** Which exact mechanism owns inputs the worker already received. */
  inputRecovery: 'deferred-journal' | 'rpc-teardown' | 'successor-journal' | 'none';
}

export function classifyTraexRuntimeExit(code: number | null | undefined): TraexRuntimeExitClass {
  if (code === WORKER_EXIT_TRAEX_RUNTIME_BLOCKED) {
    return { deliberate: true, blocked: true, autoSuccessor: false, inputRecovery: 'deferred-journal' };
  }
  if (code === WORKER_EXIT_TRAEX_RPC_VIEWER_BLOCKED) {
    return { deliberate: true, blocked: true, autoSuccessor: false, inputRecovery: 'rpc-teardown' };
  }
  if (code === WORKER_EXIT_RUNTIME_RETIRED) {
    return { deliberate: true, blocked: false, autoSuccessor: true, inputRecovery: 'successor-journal' };
  }
  return { deliberate: false, blocked: false, autoSuccessor: false, inputRecovery: 'none' };
}

/**
 * Dedupe key for a runtime-deferred notice. Deliberately excludes the worker
 * generation so a respawn that hits the same blocker does not re-notify. The
 * caller prefixes the IPC kind so a post-dispatch terminal is not hidden by an
 * earlier pre-dispatch wait with the same blocker detail.
 */
export function traexRuntimeDeferredNoticeKey(detail: string): string {
  return detail;
}

export interface TraexRuntimeDeferredNoticeEntry {
  key: string;
  notifiedAtMs: number;
}

export type TraexRuntimeDeferredNoticeCache = Map<string, TraexRuntimeDeferredNoticeEntry>;

const TRAEX_RUNTIME_NOTICE_TTL_MS = 10 * 60_000;
const TRAEX_RUNTIME_NOTICE_CACHE_MAX = 256;

/** Remember one visible notice with a bounded TTL/LRU. Returns false only when
 * this exact session+kind+blocker signature is still inside its dedupe window.
 * Different blocker signatures and post-dispatch terminals remain visible. */
export function shouldPublishTraexRuntimeDeferredNotice(
  cache: TraexRuntimeDeferredNoticeCache,
  sessionId: string,
  key: string,
  now = Date.now(),
): boolean {
  for (const [id, entry] of cache) {
    if (now < entry.notifiedAtMs || now - entry.notifiedAtMs >= TRAEX_RUNTIME_NOTICE_TTL_MS) cache.delete(id);
  }
  if (cache.get(sessionId)?.key === key) return false;
  cache.delete(sessionId);
  cache.set(sessionId, { key, notifiedAtMs: now });
  while (cache.size > TRAEX_RUNTIME_NOTICE_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return true;
}

/** Roll back only the exact pending notice whose send failed. Object identity
 *  distinguishes two sends even when a frozen/coarse clock gives them the same
 *  millisecond; an old rejection cannot erase a newer successful entry. */
export function forgetTraexRuntimeDeferredNotice(
  cache: TraexRuntimeDeferredNoticeCache,
  sessionId: string,
  expected: TraexRuntimeDeferredNoticeEntry,
): void {
  if (cache.get(sessionId) === expected) cache.delete(sessionId);
}
