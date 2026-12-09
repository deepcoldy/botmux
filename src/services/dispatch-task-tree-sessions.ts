/**
 * The exact session lookup the dispatch task-tree card wires in the daemon:
 * a narrow root-indexed read across all bot stores (never a full
 * loadAllSessionsSnapshot — a card refresh runs on the per-report hot path),
 * projected to the minimal rows the tree builder consumes.
 *
 * Kept as a separately exported seam so tests exercise the real reader+projection
 * composition (including larkAppId backfill for rows missing it), rather than a
 * test-local listSessions double. `larkAppId` is guaranteed populated here:
 * readSessionsByRoots backfills it from the owning store (disk) or the process
 * app id (memory); callers must not assume raw stored rows carry it.
 */
import type { TaskTreeSessionRow } from '../core/dispatch-task-tree.js';
import type { SessionTaskFacts } from '../core/session-task-status.js';
import type { DaemonSession } from '../core/types.js';
import { listActiveSessions } from '../core/worker-pool.js';
import type { Session } from '../types.js';
import { readSessionsByRoots } from './session-store.js';

function epochMs(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value !== 'string' || !value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Same live-runtime projection as the dashboard row, restricted to fields
 *  already resident in memory. In particular this never reads transcripts for
 *  openTodos; a future persisted snapshot is passed through when present. */
function liveRuntimeStatus(ds: DaemonSession): string {
  if (ds.session.queued) return 'idle';
  if (!ds.worker || ds.worker.killed) return 'dormant';
  return ds.lastScreenStatus ?? (ds.workerReady === true ? 'working' : 'starting');
}

function projectTaskFacts(stored: Session, live: DaemonSession | undefined): SessionTaskFacts {
  const persisted = live?.session ?? stored;
  return {
    status: live ? liveRuntimeStatus(live) : persisted.status,
    closedAt: epochMs(persisted.closedAt),
    pendingRepo: live ? !!live.pendingRepo : undefined,
    tuiPromptActive: live ? (!!live.tuiPromptCardId || live.stuckWarningNonce !== undefined) : undefined,
    agentAttention: live?.agentAttention,
    busySinceAt: live?.busySinceAt,
    lastMessageAt: epochMs(persisted.lastMessageAt) ?? epochMs(live?.lastMessageAt),
    lastTurn: persisted.lastTurn,
    openTodos: (persisted as Session & SessionTaskFacts).openTodos,
  };
}

export function listDispatchTreeSessionRows(
  roots: ReadonlySet<string>,
  dataDir: string,
): TaskTreeSessionRow[] {
  const rows = readSessionsByRoots(roots, { dataDir });
  const liveBySessionId = new Map(listActiveSessions().map(ds => [ds.session.sessionId, ds]));
  return rows.map(s => ({
    sessionId: s.sessionId,
    larkAppId: s.larkAppId,
    rootMessageId: s.rootMessageId,
    status: s.status,
    taskFacts: projectTaskFacts(s, liveBySessionId.get(s.sessionId)),
  }));
}
