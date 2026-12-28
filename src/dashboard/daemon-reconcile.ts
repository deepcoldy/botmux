// src/dashboard/daemon-reconcile.ts
import type { DaemonInfo } from './registry.js';
import type { Aggregator } from './aggregator.js';
import { fetchDaemonIpc } from '../core/daemon-ipc-auth.js';
import { logger } from '../utils/logger.js';

export type DaemonSnapshot = { sessions: any[]; schedules: any[] };
export type SnapshotFetcher = (port: number, signal: AbortSignal) => Promise<DaemonSnapshot>;
export type SessionSnapshotFetcher = (port: number, signal: AbortSignal) => Promise<{ sessions: any[] }>;
export type ScheduleSnapshotFetcher = (port: number, signal: AbortSignal) => Promise<{ schedules: any[] }>;

const defaultFetchSessions: SessionSnapshotFetcher = async (port, signal) => {
  const response = await fetchDaemonIpc(port, '/api/sessions', { signal });
  if (!response.ok) throw new Error(`daemon session snapshot returned HTTP ${response.status}`);
  const body = await response.json() as { sessions?: unknown };
  if (!Array.isArray(body.sessions)) throw new Error('daemon session snapshot has invalid shape');
  return { sessions: body.sessions };
};

const defaultFetchSnapshot: SnapshotFetcher = async (port, signal) => {
  const [sRes, schRes] = await Promise.all([
    fetchDaemonIpc(port, '/api/sessions', { signal }),
    fetchDaemonIpc(port, '/api/schedules', { signal }),
  ]);
  const s = await sRes.json() as { sessions: any[] };
  const sch = await schRes.json() as { schedules: any[] };
  return { sessions: s.sessions ?? [], schedules: sch.schedules ?? [] };
};

const defaultFetchSchedules: ScheduleSnapshotFetcher = async (port, signal) => {
  const response = await fetchDaemonIpc(port, '/api/schedules', { signal });
  if (!response.ok) throw new Error(`daemon schedule snapshot returned HTTP ${response.status}`);
  const body = await response.json() as { schedules?: unknown };
  if (!Array.isArray(body.schedules)) throw new Error('daemon schedule snapshot has invalid shape');
  return { schedules: body.schedules };
};

/**
 * Refresh only one daemon's schedule projection. Unlike sessions, schedules
 * have no SSE replay, so this barrier is still required on the initial stream
 * establishment even when the pre-subscribe sessions hydrate lets us skip the
 * duplicate sessions fetch. The subscription signal supplies the same epoch
 * arbitration as the full snapshot path.
 */
export async function reconcileDaemonSchedules(
  d: DaemonInfo,
  agg: Aggregator,
  signal: AbortSignal,
  fetchSchedules: ScheduleSnapshotFetcher = defaultFetchSchedules,
): Promise<any[] | undefined> {
  try {
    const snapshot = await fetchSchedules(
      d.ipcPort,
      AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    );
    if (signal.aborted) return undefined;
    agg.hydrateSchedules(d.larkAppId, snapshot.schedules);
    return snapshot.schedules;
  } catch (e: any) {
    if (signal.aborted) return undefined;
    logger.warn(`[dashboard] reconcile schedules ${d.larkAppId}: ${e?.message ?? e}`);
    return undefined;
  }
}

/**
 * Refresh only one daemon's Session projection. The standalone Dashboard uses
 * this before serving `/api/sessions` in primary mode: canonical Session
 * changes can be committed by another TCE replica and therefore do not appear
 * on this Pod's daemon SSE stream.
 *
 * Fetch every row before mutating the aggregator, and discard the result if
 * the caller's generation/request was aborted while the snapshot was in
 * flight. A failed refresh never replaces the last known-good projection.
 *
 * Row-level freshness arbitration (#6270): unlike the subscribeDaemon barrier
 * this read runs while SSE frames are being applied, so the request-level
 * `signal` is not enough. The aggregator allocates a sequence BEFORE the fetch;
 * a row advanced beyond it by an SSE event or a later-started snapshot keeps
 * its newer state. Accepted rows commit at the request-start sequence, so two
 * overlapping REST responses cannot invert their request order either. The
 * returned rows stay the snapshot rows (callers only derive coverage and
 * presentation from them); the aggregator is what serves the board.
 */
export async function reconcileDaemonSessions(
  d: DaemonInfo,
  agg: Aggregator,
  signal: AbortSignal,
  fetchSessions: SessionSnapshotFetcher = defaultFetchSessions,
): Promise<any[] | undefined> {
  const requestSeq = agg.sessionObservationSnapshot();
  try {
    const snapshot = await fetchSessions(
      d.ipcPort,
      AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    );
    if (signal.aborted) return undefined;
    const rows = snapshot.sessions.map((row: any) => (
      d.botAvatarUrl ? { ...row, botAvatarUrl: d.botAvatarUrl } : row
    ));
    agg.hydrateSessions(d.larkAppId, rows, requestSeq);
    return rows;
  } catch (e: any) {
    if (signal.aborted) return undefined;
    logger.warn(`[dashboard] reconcile sessions ${d.larkAppId}: ${e?.message ?? e}`);
    return undefined;
  }
}

/**
 * Primary-mode refresh of every daemon before serving `/api/sessions`. A
 * replica that times out or is mid-restart keeps its last known-good rows in
 * the aggregator instead of failing the whole board; only when no daemon
 * answered is there nothing fresh to serve (undefined).
 */
export async function reconcileAllDaemonSessions(
  daemons: readonly DaemonInfo[],
  agg: Aggregator,
  timeoutMs: number,
  fetchSessions: SessionSnapshotFetcher = defaultFetchSessions,
): Promise<Array<{ daemon: DaemonInfo; rows: any[] }> | undefined> {
  const snapshots = await Promise.all(daemons.map(daemon =>
    reconcileDaemonSessions(daemon, agg, AbortSignal.timeout(timeoutMs), fetchSessions)));
  const refreshed = daemons.flatMap((daemon, index) => {
    const rows = snapshots[index];
    return rows ? [{ daemon, rows }] : [];
  });
  return refreshed.length > 0 ? refreshed : undefined;
}

/**
 * Install one daemon's authoritative snapshot into the aggregator. Runs as
 * the subscribeDaemon barrier — BEFORE any SSE frame is read — on both
 * initial attach and reconnect, so the snapshot can never clobber fresher
 * SSE-delivered state.
 *
 * Epoch arbitration: `signal` is the subscription's abort signal. If this
 * subscription was aborted (daemon offline, superseded by a newer
 * generation) while the fetches were in flight, the result is discarded
 * entirely — applying it would reverse-clobber the newer generation's
 * state. The aggregator's hydrate paths have no version arbitration, so the
 * subscription generation (this signal) is the arbitration: abort ⟺ this
 * generation is no longer authoritative for the daemon. The check-then-
 * mutate sequence below has no await in between, so no abort can interleave.
 *
 * Best-effort: on failure the live SSE stream remains the source of truth.
 *
 * The same row-level arbitration as reconcileDaemonSessions applies: no frame
 * of THIS subscription is applied during the barrier, while concurrent
 * primary-mode reconciles are ordered by their request-start sequences.
 */
export async function reconcileDaemonSnapshot(
  d: DaemonInfo,
  agg: Aggregator,
  signal: AbortSignal,
  fetchSnapshot: SnapshotFetcher = defaultFetchSnapshot,
): Promise<DaemonSnapshot | undefined> {
  const requestSeq = agg.sessionObservationSnapshot();
  try {
    const snapshot = await fetchSnapshot(
      d.ipcPort,
      AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    );
    if (signal.aborted) return undefined;
    const rows = snapshot.sessions.map((row: any) => (
      d.botAvatarUrl ? { ...row, botAvatarUrl: d.botAvatarUrl } : row
    ));
    agg.hydrateSessions(d.larkAppId, rows, requestSeq);
    agg.hydrateSchedules(d.larkAppId, snapshot.schedules);
    return snapshot;
  } catch (e: any) {
    if (signal.aborted) return undefined;
    logger.warn(`[dashboard] reconcile ${d.larkAppId}: ${e?.message ?? e}`);
    return undefined;
  }
}
