// src/dashboard/aggregator.ts
import type { DaemonInfo } from './registry.js';
import type { DashboardEvent } from '../core/dashboard-events.js';
import { loopbackFetchImpl } from '../core/loopback-fetch.js';

type Row = { sessionId: string; larkAppId: string; [k: string]: unknown };
type Sched = { id: string; [k: string]: unknown };
const SESSION_PRESENTATION_FIELDS = ['botAvatarUrl', 'repoName', 'gitBranch', 'workspace'] as const;

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  let definedA = 0;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (objA[k] === undefined) continue;
    definedA++;
    if (!deepEqual(objA[k], objB[k])) return false;
  }
  let definedB = 0;
  for (let i = 0; i < keysB.length; i++) {
    if (objB[keysB[i]] !== undefined) definedB++;
  }
  return definedA === definedB;
}

function mergeSpawnedRow(current: Row | undefined, incoming: Row, larkAppId: string): Row {
  const next: Row = { ...incoming, larkAppId };
  if (current && current.workingDir === next.workingDir && current.backendType === next.backendType) {
    for (const field of SESSION_PRESENTATION_FIELDS) {
      if (next[field] === undefined && current[field] !== undefined) {
        next[field] = current[field];
      }
    }
  }
  return next;
}

function mergeSessionPatch(cur: Row, patch: Record<string, unknown>): Row {
  const next: Row = { ...cur, ...patch };
  if (Object.prototype.hasOwnProperty.call(patch, 'chatId') && patch.chatId !== cur.chatId
    && !Object.prototype.hasOwnProperty.call(patch, 'chatDisplayName')) {
    delete next.chatDisplayName;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'credits') && (patch.credits === null || patch.credits === undefined)) {
    delete next.credits;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'contextUsage') && (patch.contextUsage === null || patch.contextUsage === undefined)) {
    delete next.contextUsage;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'runtimeMode') && (patch.runtimeMode === null || patch.runtimeMode === undefined)) {
    delete next.runtimeMode;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'qoderModeBypassBlocked') && (patch.qoderModeBypassBlocked === null || patch.qoderModeBypassBlocked === undefined)) {
    delete next.qoderModeBypassBlocked;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'qoderAvailableCommands') && (patch.qoderAvailableCommands === null || patch.qoderAvailableCommands === undefined)) {
    delete next.qoderAvailableCommands;
  }
  return next;
}

/**
 * Aggregates session and schedule state across all online daemons.
 * Pure state machine — no I/O. The dashboard process feeds it events from
 * each daemon's SSE stream (via subscribeDaemon below) and from initial
 * hydration calls (via GET /api/sessions /api/schedules).
 */
export class Aggregator {
  private sessions = new Map<string, Row>();
  private schedules = new Map<string, Sched>();
  private listeners = new Set<(e: DashboardEvent & { larkAppId: string }) => void>();
  /** Internal observers of authoritative snapshot rows. Unlike public events,
   * these also fire for unchanged rows so consumers can seed per-row state. */
  private sessionHydrationListeners = new Set<(rows: readonly Row[], larkAppId: string) => void>();
  /** Monotonic observation clock shared by snapshot request starts and live
   *  writes. Each row stores the sequence of the newest observation applied to
   *  it, so responses can be ordered by request start rather than completion. */
  private rowObservationSeq = 0;
  private rowObservations = new Map<string, number>();
  /** Active SSE subscription count per daemon (managed by subscribeDaemon). */
  private activeSubscriptions = new Map<string, number>();
  /** Daemons that have ever had an SSE subscription opened on this Aggregator. */
  private everSubscribed = new Set<string>();
  /** Daemons with an unconsumed pre-subscribe initial sessions hydrate marker. */
  private pendingInitialSessionHydrations = new Set<string>();
  /** Sessions created or modified by a live/re-attach hydrateSessions call
   *  whose next SSE `session.spawned` replay must still be broadcast once to
   *  notify listeners (browsers, preview teardown, presentation). */
  private pendingSpawnBroadcasts = new Set<string>();

  /** @internal Mark a daemon subscription active and consume any pending
   *  pre-subscribe initial hydration marker. */
  beginSubscription(larkAppId: string): boolean {
    this.activeSubscriptions.set(larkAppId, (this.activeSubscriptions.get(larkAppId) ?? 0) + 1);
    this.everSubscribed.add(larkAppId);
    return this.pendingInitialSessionHydrations.delete(larkAppId);
  }

  /** @internal Mark a daemon subscription ended. */
  endSubscription(larkAppId: string): void {
    const next = (this.activeSubscriptions.get(larkAppId) ?? 0) - 1;
    if (next > 0) this.activeSubscriptions.set(larkAppId, next);
    else this.activeSubscriptions.delete(larkAppId);
  }

  private noteRowObservation(sessionId: string): void {
    this.rowObservations.set(sessionId, ++this.rowObservationSeq);
  }

  /** Allocate a snapshot request's sequence BEFORE its slow read starts. Pass
   *  it back to {@link hydrateSessions} to arbitrate the response per row. */
  sessionObservationSnapshot(): number {
    return ++this.rowObservationSeq;
  }

  applyEvent(larkAppId: string, ev: DashboardEvent): void {
    let emitted = ev;
    switch (ev.type) {
      case 'session.spawned': {
        const r = ev.body.session as Row;
        const prev = this.sessions.get(r.sessionId);
        const next = mergeSpawnedRow(prev, r, larkAppId);
        const wasPendingBroadcast = this.pendingSpawnBroadcasts.delete(r.sessionId);
        const unchanged = prev !== undefined && deepEqual(prev, next);
        if (!unchanged) {
          this.sessions.set(r.sessionId, next);
        }
        this.noteRowObservation(r.sessionId);
        if (unchanged && !wasPendingBroadcast) {
          return;
        }
        emitted = { ...ev, body: { session: unchanged ? prev : next } };
        break;
      }
      case 'session.update': {
        const cur = this.sessions.get(ev.body.sessionId);
        if (cur) {
          const patch = { ...ev.body.patch };
          if (
            (Object.prototype.hasOwnProperty.call(patch, 'workingDir') && patch.workingDir !== cur.workingDir)
            || (Object.prototype.hasOwnProperty.call(patch, 'backendType') && patch.backendType !== cur.backendType)
          ) {
            patch.repoName = null;
            patch.gitBranch = null;
            patch.workspace = null;
          }
          this.sessions.set(ev.body.sessionId, mergeSessionPatch(cur, patch));
          this.noteRowObservation(ev.body.sessionId);
          emitted = { ...ev, body: { ...ev.body, patch } };
        }
        break;
      }
      case 'session.exited': {
        const cur = this.sessions.get(ev.body.sessionId);
        this.pendingSpawnBroadcasts.delete(ev.body.sessionId);
        if (cur) {
          this.sessions.set(ev.body.sessionId, mergeSessionPatch(cur, {
            status: 'closed',
            queuedActivationPending: null,
            queuedActivationTailCount: null,
            runtimeMode: null,
            qoderModeBypassBlocked: null,
            qoderAvailableCommands: null,
          }));
          this.noteRowObservation(ev.body.sessionId);
        }
        break;
      }
      case 'schedule.created': {
        const schedule = ev.body.schedule as Sched & { larkAppId?: string };
        // Tag ownerless rows with the reporting daemon so scoped reconcile
        // (hydrateSchedules) can account for them.
        this.schedules.set(schedule.id, {
          ...schedule,
          larkAppId: schedule.larkAppId ?? larkAppId,
        });
        break;
      }
      case 'schedule.updated': {
        const cur = this.schedules.get(ev.body.id);
        if (cur) this.schedules.set(ev.body.id, { ...cur, ...ev.body.patch });
        break;
      }
      case 'schedule.deleted':
        this.schedules.delete(ev.body.id);
        break;
      // schedule.fired and heartbeat are pass-through (no cache mutation)
    }
    for (const fn of this.listeners) {
      try { fn({ ...emitted, larkAppId } as any); } catch { /* swallow */ }
    }
  }

  /** Bulk-load on dashboard start before SSE catches up. Idempotent.
   *
   *  `requestSeq` comes from {@link sessionObservationSnapshot} BEFORE the read
   *  that produced `rows`. A row with a newer watermark — from a live event or
   *  a later-started snapshot — is kept; other rows apply at this request's
   *  start sequence. Snapshot writes never allocate a fresh completion-time
   *  sequence, so response order cannot invert request order (#6270). */
  hydrateSessions(larkAppId: string, rows: Row[], requestSeq?: number): void {
    const snapshotSeq = requestSeq ?? ++this.rowObservationSeq;
    const isLiveSubscription = (this.activeSubscriptions.get(larkAppId) ?? 0) > 0;
    const notifyChangedRows = isLiveSubscription || this.everSubscribed.has(larkAppId);
    if (!isLiveSubscription) {
      this.pendingInitialSessionHydrations.add(larkAppId);
    }
    const observedRows: Row[] = [];
    for (const r of rows) {
      if ((this.rowObservations.get(r.sessionId) ?? 0) > snapshotSeq) continue;
      const prev = this.sessions.get(r.sessionId);
      const next = mergeSpawnedRow(prev, r, larkAppId);
      const changed = !prev || !deepEqual(prev, next);
      if (changed) {
        this.sessions.set(r.sessionId, next);
        if (notifyChangedRows) {
          this.pendingSpawnBroadcasts.add(r.sessionId);
        }
      }
      this.rowObservations.set(r.sessionId, snapshotSeq);
      observedRows.push(changed ? next : prev!);
    }
    if (observedRows.length > 0) {
      for (const fn of this.sessionHydrationListeners) {
        try { fn(observedRows, larkAppId); } catch { /* observer failures do not block hydration */ }
      }
    }
  }
  /**
   * Per-daemon reconcile for schedules. Upserts `rows` and REMOVES schedules
   * owned by `larkAppId` that are absent from the snapshot: a
   * `schedule.deleted` missed while the SSE stream was down would otherwise
   * ghost forever, since upsert alone can't delete. Schedules owned by other
   * daemons (and ownerless rows) are untouched. Rows missing `larkAppId`
   * are tagged with the hydrating daemon, which is authoritative for them
   * (they came from its /api/schedules).
   */
  hydrateSchedules(larkAppId: string, rows: Sched[]): void {
    const incoming = new Set(rows.map(r => r.id));
    for (const r of rows) {
      const owner = (r as { larkAppId?: string }).larkAppId ?? larkAppId;
      this.schedules.set(r.id, { ...r, larkAppId: owner });
    }
    for (const [id, cur] of this.schedules) {
      if (cur.larkAppId === larkAppId && !incoming.has(id)) this.schedules.delete(id);
    }
  }

  getSessions(): Row[] { return [...this.sessions.values()]; }
  getSession(sessionId: string): Row | undefined { return this.sessions.get(sessionId); }
  getSchedules(): Sched[] { return [...this.schedules.values()]; }

  /** sessionId → owning daemon's larkAppId (used for write routing). */
  ownerOf(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.larkAppId;
  }

  /** sessionId → owning bot daemon's terminal reverse-proxy port. Used by the
   *  dashboard `/s/*` bridge to route a terminal request to the right daemon's
   *  proxy (each bot daemon runs its own terminal proxy on proxyBasePort+idx).
   *  undefined when the session is unknown or its daemon's proxy isn't up.
   *  A dormant in-memory row keeps its proxyPort on purpose: the daemon proxy
   *  cold-starts the worker on demand (#2062 F1). */
  terminalProxyPortOf(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.proxyPort as number | undefined;
  }

  /** #2062: whether this replica's row for the Session has a live worker.
   *  Only primary multi-replica routing asks this, to decide whether a local
   *  terminal can be served without first consulting the shared owner route. */
  hasLiveTerminalWorker(sessionId: string): boolean {
    const row = this.sessions.get(sessionId);
    return row?.status !== 'closed' && row?.status !== 'dormant'
      && typeof row?.webPort === 'number' && row.webPort > 0
      && typeof row.proxyPort === 'number' && row.proxyPort > 0;
  }

  /** Whether a session row with this id exists at all in the aggregator,
   *  regardless of `larkAppId` presence. Mirrors `scheduleExists`; lets
   *  the Route B write gate tell apart "legacy row with no owner" from
   *  "unknown id" so the close/resume/locate handler can route legacy rows
   *  to the caller's bot instead of 404'ing them. */
  sessionExists(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }
  scheduleOwnerOf(id: string): string | undefined {
    return (this.schedules.get(id) as { larkAppId?: string } | undefined)?.larkAppId;
  }

  /** Whether a schedule row with this id exists at all in the aggregator,
   *  regardless of `larkAppId` presence. Used by the Route B write gate to
   *  distinguish a "legacy row with no owner" from a genuinely "unknown id"
   *  — the former should still proxy somewhere (the caller's bot), the
   *  latter is a 404 (codex 2026-06-10 schedules slice 2a blocker). */
  scheduleExists(id: string): boolean {
    return this.schedules.has(id);
  }

  /** Observe each accepted snapshot batch after freshness arbitration, including
   * unchanged rows. This is an internal side-channel for per-row consumer state
   * (for example preview fingerprints and terminal-route publication); it does
   * not rebroadcast hydrated rows to the dashboard's public event listeners. */
  onSessionHydrated(fn: (rows: readonly Row[], larkAppId: string) => void): () => void {
    this.sessionHydrationListeners.add(fn);
    return () => this.sessionHydrationListeners.delete(fn);
  }

  on(fn: (e: DashboardEvent & { larkAppId: string }) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export interface DaemonConnectedContext {
  /** The initial sessions snapshot was hydrated before subscribing, so the
   * caller may skip that duplicate fetch. Schedules have no SSE replay and MUST
   * still be reconciled on this connection. */
  readonly skipSessionFetch: boolean;
}

/**
 * Subscribe to one daemon's SSE stream and feed events into the aggregator.
 * Auto-reconnects on error OR clean EOF with 1s backoff. Returns an abort
 * function.
 *
 * `onConnected` runs after EVERY successful stream establishment and BEFORE
 * any frame is read. On the initial connection after a pre-subscribe sessions
 * hydrate, `context.skipSessionFetch` is true so the caller can skip only the
 * redundant sessions fetch while still installing a fresh schedules barrier.
 * On retries, reconnects, or when no initial sessions hydrate exists, it is
 * false and the caller installs the full snapshot. While `onConnected` runs,
 * incoming frames stay queued in the stream; once it resolves, reading begins
 * and the queued frames are applied in order, so a slow snapshot response can
 * never clobber state that a faster SSE event already delivered, and reconnects
 * recover events missed while the stream was down.
 *
 * The signal is also the generation arbitration: if this subscription is
 * aborted (daemon offline, superseded by a newer generation) while the
 * callback is in flight, the callback MUST discard its result instead of
 * applying it — otherwise the stale generation's snapshot reverse-clobbers
 * the newer one. The callback should fetch with
 * `AbortSignal.any([signal, timeout])` and re-check `signal.aborted` before
 * every aggregator mutation. If `onConnected` throws, frames are still read
 * (best-effort).
 */
export function subscribeDaemon(
  d: DaemonInfo,
  agg: Aggregator,
  onError: (e: Error) => void,
  fetchImpl: typeof fetch = loopbackFetchImpl,
  onConnected?: (signal: AbortSignal, context: DaemonConnectedContext) => Promise<void> | void,
): () => void {
  const ctrl = new AbortController();
  const url = `http://127.0.0.1:${d.ipcPort}/api/events`;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  const hasInitialSessionSnapshot = agg.beginSubscription(d.larkAppId);

  // Clear the reconnect backoff immediately on abort so the loop exits
  // without waiting the full second.
  ctrl.signal.addEventListener('abort', () => {
    agg.endSubscription(d.larkAppId);
    if (reconnectTimer) clearTimeout(reconnectTimer);
  }, { once: true });

  const applyFrame = (evt: string, body: unknown): void => {
    if (evt === 'session.spawned' && d.botAvatarUrl && (body as { session?: unknown })?.session) {
      const session = (body as { session: Record<string, unknown> }).session;
      (body as { session: unknown }).session = { ...session, botAvatarUrl: d.botAvatarUrl };
    }
    agg.applyEvent(d.larkAppId, { type: evt, body } as any);
  };

  (async () => {
    let attempt = 0;
    while (!ctrl.signal.aborted) {
      try {
        const res = await fetchImpl(url, { signal: ctrl.signal });
        if (!res.ok || !res.body) throw new Error(`bad status ${res.status}`);

        // Snapshot barrier: install authoritative state before any frame is
        // applied. A pre-hydrated initial connection can skip only sessions;
        // schedules still need their barrier because SSE never replays them.
        if (onConnected) {
          try {
            await onConnected(ctrl.signal, {
              skipSessionFetch: attempt === 0 && hasInitialSessionSnapshot,
            });
          } catch (e) {
            onError(e instanceof Error ? e : new Error(String(e)));
          }
        }
        if (ctrl.signal.aborted) break;

        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let evt = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            // Clean EOF of an established stream means the daemon went away.
            // Treat it as a disconnect: fall through to the backoff +
            // barrier re-run path instead of silently tight-looping.
            throw new Error('sse stream ended (clean EOF)');
          }
          buf += dec.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line.startsWith('event:')) evt = line.slice(6).trim();
            else if (line.startsWith('data:') && evt) {
              const data = line.slice(5).trim();
              try {
                applyFrame(evt, JSON.parse(data));
              } catch {
                // Skip malformed frame
              }
              evt = '';
            }
          }
        }
      } catch (e) {
        if (ctrl.signal.aborted) break;
        attempt++;
        onError(e as Error);
        await new Promise(r => { reconnectTimer = setTimeout(r, 1_000); });
        reconnectTimer = undefined;
      }
    }
  })();

  return () => ctrl.abort();
}
