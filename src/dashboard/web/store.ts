// Reactive client cache + SSE consumer for the botmux dashboard SPA.
import { isWecomSource } from './providers/registry.js';
import { DEFAULT_SESSION_TITLE_MODE, isSessionTitleMode, type SessionTitleMode } from '../../core/session-title-mode.js';
import { SESSIONS_PACKED_ACCEPT, unpackSessionPageResponse } from '../session-list-transport.js';

type Session = Record<string, any> & { sessionId: string; status: string };
type Schedule = Record<string, any> & { id: string };

export interface ContentSearchMatch { snippet: string; time: number | null; rank: number }
type ContentSearchStatus = 'loading' | 'ok' | 'not_allowed' | 'too_short' | 'unavailable';
export interface ContentSearchSnapshot {
  query: string;
  status: ContentSearchStatus;
  matches: ReadonlyMap<string, ContentSearchMatch>;
}
interface SessionPageResponse {
  sessions: Session[];
  closedCursor?: string | null;
  closedTotal?: number;
  contentMatches?: Array<{ sessionId: string; snippet: string; time: number | null }>;
  contentSearch?: string;
  wecomSessionIds?:string[];
}

export interface StoreSnapshot {
  sessionTitleMode: SessionTitleMode;
  sessions: ReadonlyMap<string, Session>;
  schedules: ReadonlyMap<string, Schedule>;
  online: boolean;
  version: number;
  /** Effective schedule timezone (IANA) the scheduler fires in — used to render
   *  schedule nextRunAt/lastRunAt in the SAME zone regardless of browser zone.
   *  Empty ⇒ fall back to the browser's local zone (legacy behavior). */
  scheduleTimeZone: string;
  /** P1-14：本次身份能否读到排程。Workbench-only（飞书 H5 / 平台 teammate|guest）
   *  身份对 `/api/schedules` 是明确的 401，取不到就是取不到——UI 该隐藏排程区块，
   *  而不是画一个永远为空的面板。false 同时覆盖「没有能力所以没请求」和「请求
   *  失败」两种情况。 */
  schedulesAvailable: boolean;
  /** True once the first schedules snapshot attempt has committed, including an
   * unavailable (`schedulesAvailable === false`) result. Stays true on later
   * reconciles so an established page does not return to a loading state. */
  schedulesReady: boolean;
  /** True once the first authoritative `/api/sessions` snapshot has been
   *  installed. UI uses it to hold a skeleton instead of flashing an empty
   *  list before the bootstrap fetch lands. Stays true forever after. */
  bootstrapped: boolean;
  /** Remaining closed-session history, loaded only on explicit request. */
  closedCursor: string | null;
  closedTotal: number;
  /** Changes only when an authoritative session snapshot replaces cached rows. */
  sessionSnapshotVersion: number;
  contentSearch: ReadonlyMap<string, ContentSearchSnapshot>;
}

/** A page read whose snapshot generation was replaced while it was in flight. */
const STALE_PAGE = Symbol('stale_session_page');
/** One click keeps paging past pages that add nothing new (rows already merged by
 *  a search, a deep link or a reconnect), bounded so a click never turns into a
 *  download of the whole archive. */
const HISTORY_PAGES_PER_CLICK = 20;
/** Mirrors the server's `q` bound (session-pagination.ts); longer input is cut, not rejected. */
const SESSION_QUERY_MAX_LENGTH = 200;
/** Upper bound on buffered SSE frames while a snapshot reconcile is in flight. */
export const MAX_BUFFERED_SSE_EVENTS = 1_000;
/** Upper bound on buffered session.* events tracked per in-flight page read. */
const MAX_PAGE_READ_EVENTS = 1_000;
/** Upper bound on retained tombstones in `rowObservations` / `scheduleObservations`. */
export const MAX_TOMBSTONE_ROW_OBSERVATIONS = 2_000;
export const MAX_TOMBSTONE_SCHEDULE_OBSERVATIONS = 2_000;
/** Upper bound on concurrently retained content-search owners. */
export const MAX_CONTENT_SEARCH_OWNERS = 32;

const UNSAFE_PATCH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function sanitizePatchObject(patch: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(patch)) {
    if (UNSAFE_PATCH_KEYS.has(key)) continue;
    clean[key] = patch[key];
  }
  return clean;
}

export function normalizeSessionSearchQuery(query: string): string {
  return query.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().replace(/\s+/g, ' ')
    .slice(0, SESSION_QUERY_MAX_LENGTH).trim();
}
const NO_CONTENT_MATCHES: ReadonlyMap<string, ContentSearchMatch> = new Map();
export function contentMatchesForQuery(
  snapshots: ReadonlyMap<string, ContentSearchSnapshot>, query: string, owner = 'default',
): ReadonlyMap<string, ContentSearchMatch> {
  return contentSearchForQuery(snapshots, query, owner)?.matches ?? NO_CONTENT_MATCHES;
}

export function contentSearchForQuery(
  snapshots: ReadonlyMap<string, ContentSearchSnapshot>, query: string, owner: string,
): ContentSearchSnapshot | undefined {
  const normalized = normalizeSessionSearchQuery(query);
  const snapshot = snapshots.get(owner);
  return normalized && snapshot?.query === normalized ? snapshot : undefined;
}

/** Merge a `session.update` patch onto a cached row, removing optional live
 *  fields (`credits`, `contextUsage`, `runtimeMode`, `qoderAvailableCommands`)
 *  cleanly when a patch sends explicit clear markers (`null`/`undefined`) so
 *  stale values never linger across a session switch/reset. */
export function mergeSessionUpdatePatch(
  cur: Session,
  patch: Record<string, unknown> | null | undefined,
): Session {
  if (!isPlainRecord(patch)) return cur;
  const safePatch = sanitizePatchObject(patch);
  const next: Session = { ...cur, ...safePatch, sessionId: cur.sessionId };
  const patchHas = (key: string) => Object.prototype.hasOwnProperty.call(safePatch, key);
  const routeIdentityChanged = (
    (patchHas('chatId') && safePatch.chatId !== cur.chatId)
    || (patchHas('rootMessageId') && safePatch.rootMessageId !== cur.rootMessageId)
    || (patchHas('scope') && safePatch.scope !== cur.scope)
  );
  if (routeIdentityChanged) {
    for (const key of ['feishuThreadLink', 'threadId', 'larkThreadId'] as const) {
      if (!patchHas(key)) delete next[key];
    }
  }
  if (patchHas('chatId') && safePatch.chatId !== cur.chatId) {
    if (!patchHas('feishuChatLink')) delete next.feishuChatLink;
    // A relay patch only carries the new route identity; the cached p2p peer
    // name belongs to the previous chat and must not survive the merge.
    if (!patchHas('chatDisplayName')) delete next.chatDisplayName;
  }
  if (patchHas('credits') && (safePatch.credits === null || safePatch.credits === undefined)) {
    delete next.credits;
  }
  if (patchHas('contextUsage') && (safePatch.contextUsage === null || safePatch.contextUsage === undefined)) {
    delete next.contextUsage;
  }
  if (patchHas('runtimeMode') && (safePatch.runtimeMode === null || safePatch.runtimeMode === undefined)) {
    delete next.runtimeMode;
  }
  if (patchHas('qoderModeBypassBlocked') && (safePatch.qoderModeBypassBlocked === null || safePatch.qoderModeBypassBlocked === undefined)) {
    delete next.qoderModeBypassBlocked;
  }
  if (patchHas('qoderAvailableCommands') && (safePatch.qoderAvailableCommands === null || safePatch.qoderAvailableCommands === undefined)) {
    delete next.qoderAvailableCommands;
  }
  return next;
}

const SESSION_PREVIEW_FIELDS = ['previewUserText', 'previewUserFullText', 'previewBotText', 'previewBotFullText'] as const;
const SESSION_PREVIEW_OBSERVATION_FIELDS = new Set<string>([
  ...SESSION_PREVIEW_FIELDS,
  'previewUserAt', 'previewBotAt', 'previewBotState', 'previewUserAvailable', 'previewBotAvailable',
]);

function sessionPreviewSignature(row: Record<string, unknown>, observation: number): string {
  return JSON.stringify([row.previewUserAt ?? null, row.previewBotAt ?? null, row.previewBotState ?? null,
    row.previewUserAvailable ?? null, row.previewBotAvailable ?? null, observation]);
}

function sessionPreviewNeedsHydration(row: Record<string, unknown>): boolean {
  // The list keeps the compact one-line snippets but omits the full transcripts.
  // Hydrate whenever a preview signal exists and the full text is absent; an
  // explicit `null` (cleared by SSE) is not `undefined` and must not refetch.
  const userSignal = !!(row.previewUserAt || row.previewUserAvailable || row.previewUserText);
  const botSignal = !!(row.previewBotAt || row.previewBotAvailable || row.previewBotText);
  const userMissingFull = userSignal && row.previewUserFullText === undefined;
  const botMissingFull = botSignal && row.previewBotFullText === undefined;
  return userMissingFull || botMissingFull;
}

export class Store {
  constructor(private readonly request: (path: string) => Promise<Response> = path => (
    path.includes('view=closed')
      ? fetch(path, { headers: { accept: SESSIONS_PACKED_ACCEPT } })
      : fetch(path)
  )) {}
  sessions = new Map<string, Session>();
  schedules = new Map<string, Schedule>();
  online = true;
  private sessionTitleMode: SessionTitleMode = DEFAULT_SESSION_TITLE_MODE;
  private titleModeRevision = 0;
  scheduleTimeZone = '';
  schedulesAvailable = true;
  private schedulesReady = false;
  private bootstrapped = false;
  private closedCursor: string | null = null;
  private closedTotal = 0;
  private sessionGeneration = 0;
  private providerSessionIds: Set<string> | null = null;
  private providerAvailabilityGeneration = 0;
  private sessionReads = new Map<string, Promise<number | typeof STALE_PAGE>>();
  private previewReads = new Map<string, { signature: string; generation: number; promise: Promise<void> }>();
  private previewHydrated = new Map<string, string>();
  private previewObservationSeq = 0;
  private previewObservations = new Map<string, number>();
  private historyLoad: Promise<void> | null = null;
  private sessionReadEvents = new Set<{
    events: Array<{ type: string; body: Record<string, unknown> }>;
    overflowed: boolean;
  }>();
  /** Monotonic sequence of page reads (pagination/search/deep-link) in start order. */
  private pageReadSeq = 0;
  /** Per-session sequence of the page response that last arbitrated its
   *  request-scoped `snapshotStale` flag, so an older concurrent response
   *  resolving late cannot overwrite a newer observation for the same row. */
  private rowFreshnessSeq = new Map<string, number>();
  /** Monotonic observation clock shared by snapshot request starts and live
   *  writes. Row watermarks are never cleared or moved backwards by a snapshot;
   *  evicted tombstones raise `rowTombstoneFloor` so memory stays bounded. */
  private rowObservationSeq = 0;
  private rowTombstoneFloor = 0;
  private rowObservations = new Map<string, number>();
  private contentRequest = 0;
  private contentRequests = new Map<string, number>();
  private contentSearch = new Map<string, ContentSearchSnapshot>();
  private version = 0;
  private snapshot: StoreSnapshot = {
    sessionTitleMode: this.sessionTitleMode,
    sessions: this.sessions,
    schedules: this.schedules,
    online: this.online,
    version: this.version,
    scheduleTimeZone: this.scheduleTimeZone,
    schedulesAvailable: this.schedulesAvailable,
    schedulesReady: this.schedulesReady,
    bootstrapped: false,
    closedCursor: null,
    closedTotal: 0,
    sessionSnapshotVersion: 0,
    contentSearch: this.contentSearch,
  };
  private listeners = new Set<() => void>();
  // Bot roster changes don't live in this cache (the Bot 配置 page owns its own
  // /api/bots fetch), so relay them through a dedicated listener set instead of
  // bumping the snapshot version. Signature-deduped server-side.
  private botsListeners = new Set<() => void>();
  // Run history is intentionally not part of Schedule rows. The schedules page
  // uses this narrow signal to refresh its task-local, read-only log preview.
  private scheduleRunLogListeners = new Set<(taskId?: string) => void>();
  private scheduleObservationSeq = 0;
  private scheduleSnapshotWatermark = 0;
  private scheduleObservations = new Map<string, number>();

  /** Local observation generation used to stop a delayed mutation response from
   * overwriting any newer SSE/snapshot/delete observation for the same task.
   * Never-seen task IDs stay at 0 so create mutations (`expectedVersion = 0`)
   * still succeed after earlier snapshots. */
  scheduleVersion(id: string): number {
    const observed = this.scheduleObservations.get(id);
    if (observed === undefined) return 0;
    return Math.max(observed, this.scheduleSnapshotWatermark);
  }

  private pruneScheduleObservations(activeIds?: ReadonlySet<string>): void {
    const activeCount = activeIds ? activeIds.size : this.schedules.size;
    let excess = this.scheduleObservations.size - activeCount - MAX_TOMBSTONE_SCHEDULE_OBSERVATIONS;
    if (excess <= 0) return;
    for (const id of this.scheduleObservations.keys()) {
      if (excess <= 0) break;
      if (activeIds ? activeIds.has(id) : this.schedules.has(id)) continue;
      this.scheduleObservations.delete(id);
      excess -= 1;
    }
  }

  private noteScheduleObservation(id: string): void {
    this.scheduleObservations.delete(id);
    this.scheduleObservations.set(id, ++this.scheduleObservationSeq);
    this.pruneScheduleObservations();
  }

  private noteScheduleSnapshot(schedules: Schedule[] | null): void {
    const watermark = ++this.scheduleObservationSeq;
    this.scheduleSnapshotWatermark = watermark;
    const activeIds = new Set<string>();
    for (const schedule of schedules ?? []) {
      if (!isPlainRecord(schedule) || !isNonEmptyString(schedule.id)) continue;
      activeIds.add(schedule.id);
      this.scheduleObservations.delete(schedule.id);
      this.scheduleObservations.set(schedule.id, watermark);
    }
    this.pruneScheduleObservations(activeIds);
  }

  setScheduleTimeZone(tz: string) {
    if (typeof tz === 'string' && tz && this.scheduleTimeZone !== tz) {
      this.scheduleTimeZone = tz;
      this.emit();
    }
  }

  /**
   * `schedules === null` ⇒ 本次身份读不到排程（无能力，或请求 401/403/非 JSON）。
   * 排程表清空并标记 {@link StoreSnapshot.schedulesAvailable} 为 false，但**会话
   * 快照照常落库**——P1-14 的整个要害就是别让排程的失败连累会话列表。
   */
  replaceSnapshot(rows: Session[], schedules: Schedule[] | null, scheduleTimeZone?: string,
    history?: { closedCursor?: string | null; closedTotal?: number; wecomSessionIds?: string[] }) {
    this.replaceSessionRows(rows, history);
    this.noteScheduleSnapshot(schedules);
    this.schedules.clear();
    for (const schedule of schedules ?? []) {
      if (isPlainRecord(schedule) && isNonEmptyString(schedule.id)) {
        this.schedules.set(schedule.id, schedule);
      }
    }
    this.schedulesAvailable = schedules !== null;
    this.schedulesReady = true;
    if (scheduleTimeZone) this.scheduleTimeZone = scheduleTimeZone;
    this.bootstrapped = true;
    this.emit();
    if (schedules !== null) {
      for (const fn of this.scheduleRunLogListeners) fn();
    }
  }
  /** Allocate a snapshot request's sequence BEFORE its slow read starts. Pass
   *  it to {@link replaceSessionsSnapshot} for per-row freshness arbitration. */
  sessionObservationSnapshot(): number {
    return ++this.rowObservationSeq;
  }

  private getRowObservation(sessionId: string): number {
    const observed = this.rowObservations.get(sessionId);
    if (observed !== undefined) return Math.max(observed, this.rowTombstoneFloor);
    return this.rowTombstoneFloor;
  }

  private setRowObservation(sessionId: string, seq: number): void {
    this.rowObservations.delete(sessionId);
    this.rowObservations.set(sessionId, seq);
  }

  private pruneRowObservations(): void {
    let excess = this.rowObservations.size - this.sessions.size - MAX_TOMBSTONE_ROW_OBSERVATIONS;
    if (excess <= 0) return;
    for (const [sessionId, seq] of this.rowObservations) {
      if (excess <= 0) break;
      if (this.sessions.has(sessionId)) continue;
      this.rowObservations.delete(sessionId);
      if (seq > this.rowTombstoneFloor) this.rowTombstoneFloor = seq;
      excess -= 1;
    }
  }

  private noteRowObservation(sessionId: string): void {
    this.setRowObservation(sessionId, ++this.rowObservationSeq);
    this.pruneRowObservations();
  }

  /** Commit the critical session list without waiting for optional schedules.
   *
   *  `requestSeq` orders this response by request start. Rows advanced beyond
   *  it by live writes or later-started snapshots are kept; all other rows are
   *  installed at that same sequence. Omit it for an immediate authoritative
   *  replacement, which allocates its sequence at commit time (#6270). */
  replaceSessionsSnapshot(
    rows: Session[],
    history?: { closedCursor?: string | null; closedTotal?: number; wecomSessionIds?: string[]; sessionTitleMode?: unknown },
    requestSeq?: number,
  ) {
    if (isSessionTitleMode(history?.sessionTitleMode)) {
      this.sessionTitleMode = history.sessionTitleMode;
      this.titleModeRevision++;
    }
    this.replaceSessionRows(rows, history, requestSeq);
    this.bootstrapped = true;
    this.emit();
  }

  replaceSchedulesSnapshot(schedules: Schedule[] | null, timezone?: string) {
    this.noteScheduleSnapshot(schedules);
    this.schedules.clear();
    for (const schedule of schedules ?? []) {
      if (isPlainRecord(schedule) && isNonEmptyString(schedule.id)) {
        this.schedules.set(schedule.id, schedule);
      }
    }
    this.schedulesAvailable = schedules !== null;
    this.schedulesReady = true;
    if (timezone) this.scheduleTimeZone = timezone;
    this.emit();
    if (schedules !== null) for (const fn of this.scheduleRunLogListeners) fn();
  }

  /** Install the authoritative composed row returned by a successful schedule
   * mutation only if no newer observation arrived after `expectedVersion`. */
  upsertSchedule(schedule: Schedule, expectedVersion?: number): boolean {
    if (!schedule || typeof schedule.id !== 'string' || !schedule.id
      || expectedVersion !== undefined && this.scheduleVersion(schedule.id) !== expectedVersion) return false;
    this.schedules.set(schedule.id, schedule);
    this.noteScheduleObservation(schedule.id);
    this.schedulesAvailable = true;
    this.schedulesReady = true;
    this.emit();
    return true;
  }

  private notePreviewObservation(sessionId: string): void {
    this.previewObservations.set(sessionId, ++this.previewObservationSeq);
  }

  private replaceSessionRows(rows: Session[], history?: { closedCursor?: string | null; closedTotal?: number; wecomSessionIds?: string[] }, requestSeq?: number) {
    this.sessionGeneration += 1;
    const snapshotSeq = requestSeq ?? ++this.rowObservationSeq;
    const previousSessionIds = new Set(this.sessions.keys());
    if (Array.isArray(history?.wecomSessionIds)) { this.providerSessionIds = new Set(history.wecomSessionIds); this.providerAvailabilityGeneration++; }
    this.closedCursor = history?.closedCursor ?? null;
    this.closedTotal = history?.closedTotal ?? 0;
    // A paginated snapshot only carries the newest closed rows. Older closed rows
    // the user already paged in, searched for or deep-linked stay across a
    // reconcile (tab back from the background, SSE watchdog) instead of vanishing
    // mid-read; the snapshot's own rows win. A legacy full snapshot (no cursor
    // field) is complete, so nothing is carried over.
    const keptClosed = history?.closedCursor === undefined
      ? []
      : [...this.sessions.values()].filter(row => row.status === 'closed' && (!isWecomSource(row) || !Array.isArray(history?.wecomSessionIds) || history.wecomSessionIds.includes(row.sessionId)));
    // Preserve every live row advanced beyond this request, including one absent
    // from the delayed snapshot. Tombstoned rows must not be rediscovered by an
    // older response either. Watermarks are collected before the map is cleared.
    const validRows = rows.filter(row => isPlainRecord(row) && isNonEmptyString(row.sessionId));
    const superseded = new Set<string>();
    const live = new Map<string, Session>();
    for (const row of validRows) {
      if (this.getRowObservation(row.sessionId) > snapshotSeq) superseded.add(row.sessionId);
    }
    for (const [sessionId, current] of this.sessions) {
      if (this.getRowObservation(sessionId) <= snapshotSeq) continue;
      superseded.add(sessionId);
      live.set(sessionId, current);
    }
    this.sessions.clear();
    // Snapshot replacement is generation-arbitrated and installs authoritative
    // rows; freshness ordering bookkeeping for the old map no longer applies.
    this.rowFreshnessSeq.clear();
    this.previewHydrated.clear();
    this.previewObservations.clear();
    for (const row of validRows) {
      if (!superseded.has(row.sessionId)) this.sessions.set(row.sessionId, row);
    }
    for (const row of live.values()) this.sessions.set(row.sessionId, row);
    for (const row of keptClosed) {
      if (!this.sessions.has(row.sessionId)) this.sessions.set(row.sessionId, row);
    }
    // Accepted rows and rows removed by this replacement share its request-start
    // sequence. Superseded live rows keep their higher watermark; no entry is
    // cleared or moved backwards, so an older skipped response cannot reopen a
    // window for another in-flight snapshot to roll back a live observation.
    for (const sessionId of this.sessions.keys()) {
      if (!superseded.has(sessionId)) this.setRowObservation(sessionId, snapshotSeq);
    }
    for (const sessionId of previousSessionIds) {
      if (!this.sessions.has(sessionId) && this.getRowObservation(sessionId) <= snapshotSeq) {
        this.setRowObservation(sessionId, snapshotSeq);
      }
    }
    this.pruneRowObservations();
  }
  /**
   * Load older closed history until at least one new row lands (or history ends).
   * Concurrent clicks share one load. A page made stale by a snapshot replacement
   * is retried once against the new snapshot instead of silently doing nothing.
   */
  loadMoreClosedSessions(): Promise<void> {
    if (this.closedCursor === null) return Promise.resolve();
    this.historyLoad ??= (async () => {
      for (let page = 0; page < HISTORY_PAGES_PER_CLICK; page += 1) {
        const added = await this.readCurrent(() => (
          this.closedCursor === null
            ? null
            : `/api/sessions?view=closed&cursor=${encodeURIComponent(this.closedCursor)}`
        ), true);
        if (added === null || added > 0 || this.closedCursor === null) return;
      }
    })().finally(() => { this.historyLoad = null; });
    return this.historyLoad;
  }

  /** Resolve a deep link without downloading the entire session archive. */
  ensureSession(sessionId: string): Promise<void> {
    if (this.sessions.has(sessionId)) return Promise.resolve();
    return this.readCurrent(() => (
      this.sessions.has(sessionId)
        ? null
        : `/api/sessions?view=single&sessionId=${encodeURIComponent(sessionId)}`
    ), false).then(() => undefined);
  }

  /** Hydrate only the exchange preview for a visible card. The list projection
   * deliberately omits these fields; a full single row supplies them on demand. */
  ensureSessionPreview(sessionId: string): Promise<void> {
    const current = this.sessions.get(sessionId);
    if (!current) return this.ensureSession(sessionId)
      .then(() => this.sessions.has(sessionId) ? this.ensureSessionPreview(sessionId) : undefined);
    if (!sessionPreviewNeedsHydration(current)) return Promise.resolve();
    const generation = this.sessionGeneration;
    const signature = sessionPreviewSignature(current, this.previewObservations.get(sessionId) ?? 0);
    if (this.previewHydrated.get(sessionId) === signature) return Promise.resolve();
    const existing = this.previewReads.get(sessionId);
    // An in-flight read from an older snapshot generation must not be reused by
    // the new generation even when its signature is identical: the old response
    // is discarded by the generation guard, which would leave the new row
    // unhydrated until a third call.
    if (existing?.signature === signature && existing.generation === generation) return existing.promise;
    const path = `/api/sessions?view=single&sessionId=${encodeURIComponent(sessionId)}`;
    const promise = (async () => {
      const response = await this.request(path);
      if (!response.ok) throw new Error('session_preview_unavailable');
      const page = unpackSessionPageResponse<SessionPageResponse>(await response.json());
      const detail = page.sessions.find(row => row.sessionId === sessionId);
      const latest = this.sessions.get(sessionId);
      if (!detail || !latest || generation !== this.sessionGeneration
        || sessionPreviewSignature(latest, this.previewObservations.get(sessionId) ?? 0) !== signature) return;
      const next = { ...latest };
      for (const key of SESSION_PREVIEW_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(detail, key)) next[key] = detail[key];
        else delete next[key];
      }
      this.sessions.set(sessionId, next);
      this.previewHydrated.set(sessionId, signature);
      this.emit();
    })().finally(() => {
      // Identity-based cleanup: an old-generation read must not delete a
      // newer-generation entry that replaced it under the same session id.
      if (this.previewReads.get(sessionId)?.promise === promise) this.previewReads.delete(sessionId);
    });
    this.previewReads.set(sessionId, { signature, generation, promise });
    return promise;
  }

  /**
   * ⌘K / Workbench keyword search: merge older closed sessions matching `query`
   * (server-side, over the whole closed archive) so the caller's own matcher can
   * rank them. Skipped when the browser already holds every closed row.
   */
  searchClosedSessions(query: string): Promise<void> {
    // The server rejects control characters and over-long queries; cut instead of failing.
    const q = normalizeSessionSearchQuery(query);
    if (!q) return Promise.resolve();
    // closedCursor null = every closed row is already in the browser: nothing to ask for.
    return this.readCurrent(() => (
      this.closedCursor === null ? null : `/api/sessions?view=closed&q=${encodeURIComponent(q)}`
    ), false).then(() => undefined);
  }

  /** Content can belong to active rows too; never gate it on the history cursor.
   * Each mounted consumer owns an independent query generation and snapshot. */
  searchContent(query: string, owner = 'default'): Promise<void> {
    const q = normalizeSessionSearchQuery(query);
    const request = ++this.contentRequest;
    this.trackContentOwner(owner, request);
    if (!q) {
      // Settle empty/cleared queries immediately (status: 'ok', not 'loading')
      // while keeping the owner slot bounded via LRU eviction.
      this.setContentSearch(owner, { query: '', status: 'ok', matches: NO_CONTENT_MATCHES });
      this.emit();
      return Promise.resolve();
    }
    this.setContentSearch(owner, { query: q, status: 'loading', matches: NO_CONTENT_MATCHES });
    this.emit();
    const noteUnavailable = () => {
      if (this.contentRequests.get(owner) !== request) return;
      this.setContentSearch(owner, { query: q, status: 'unavailable', matches: NO_CONTENT_MATCHES });
      this.emit();
    };
    return this.readCurrent(() => this.contentRequests.get(owner) === request
      ? `/api/sessions?view=content&q=${encodeURIComponent(q)}` : null, false, page => {
      if (this.contentRequests.get(owner) !== request) return false;
      const matches = new Map<string, ContentSearchMatch>();
      let status: ContentSearchStatus = 'unavailable';
      if (page.contentSearch === 'ok' && Array.isArray(page.contentMatches)) {
        status = 'ok';
        for (const [rank, match] of page.contentMatches.entries()) {
          if (!match || typeof match.sessionId !== 'string' || typeof match.snippet !== 'string') continue;
          matches.set(match.sessionId, { snippet: match.snippet, time: match.time, rank });
        }
      } else if (page.contentSearch === 'not_allowed' || page.contentSearch === 'too_short') {
        status = page.contentSearch;
      }
      this.setContentSearch(owner, { query: q, status, matches });
      return true;
    }, `${owner}:${request}`).then(result => {
      if (result === null) noteUnavailable();
    }).catch(noteUnavailable);
  }

  private trackContentOwner(owner: string, request: number): void {
    this.contentRequests.delete(owner);
    this.contentRequests.set(owner, request);
    if (this.contentRequests.size <= MAX_CONTENT_SEARCH_OWNERS) return;
    const evicted: string[] = [];
    for (const key of this.contentRequests.keys()) {
      if (this.contentRequests.size - evicted.length <= MAX_CONTENT_SEARCH_OWNERS) break;
      evicted.push(key);
    }
    for (const key of evicted) this.contentRequests.delete(key);
    if (evicted.some(key => this.contentSearch.has(key))) {
      const next = new Map(this.contentSearch);
      for (const key of evicted) next.delete(key);
      this.contentSearch = next;
    }
  }

  private setContentSearch(owner: string, result: ContentSearchSnapshot): void {
    // Search surfaces memoize matches by this map's identity.
    const next = new Map(this.contentSearch);
    next.delete(owner);
    next.set(owner, result);
    while (next.size > MAX_CONTENT_SEARCH_OWNERS) {
      const oldest = next.keys().next().value;
      if (oldest === undefined) break;
      next.delete(oldest);
      this.contentRequests.delete(oldest);
    }
    this.contentSearch = next;
  }

  /** Read one page; when a snapshot replacement made it stale, retry once against
   *  the new snapshot. Resolves to the number of rows added, or null when there is
   *  nothing left to read or the retry went stale too. */
  private async readCurrent(
    path: () => string | null, history: boolean,
    accept?: (page: SessionPageResponse) => boolean, dedupKey = '',
  ): Promise<number | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const next = path();
      if (next === null) return null;
      const result = await this.readSessionPage(next, history, accept, dedupKey);
      if (result !== STALE_PAGE) return result;
    }
    return null;
  }

  /** Merge missing rows, replay racing session events, and discard responses from an older snapshot. */
  private readSessionPage(
    path: string, history: boolean, accept?: (page: SessionPageResponse) => boolean, dedupKey = '',
  ): Promise<number | typeof STALE_PAGE> {
    const generation = this.sessionGeneration;
    const providerGeneration = this.providerAvailabilityGeneration;
    const key = `${generation}:${path}:${dedupKey}`;
    const existing = this.sessionReads.get(key);
    if (existing) return existing;
    const tracker = {
      events: [] as Array<{ type: string; body: Record<string, unknown> }>,
      overflowed: false,
    };
    this.sessionReadEvents.add(tracker);
    // Sequence at request START (not application time): concurrent page reads
    // may resolve out of order, and the earlier-started response is the older
    // freshness observation even if it lands last.
    const pageSeq = ++this.pageReadSeq;
    const request = (async (): Promise<number | typeof STALE_PAGE> => {
      const response = await this.request(path);
      if (!response.ok) throw new Error('session_page_unavailable');
      const page = unpackSessionPageResponse<SessionPageResponse>(await response.json());
      if (!Array.isArray(page.sessions)) throw new Error('invalid_session_page');
      if (generation !== this.sessionGeneration || tracker.overflowed || (accept && !accept(page))) return STALE_PAGE;
      // A current history page may discover a newly added source. Never let an
      // older in-flight page override a newer provider deletion snapshot.
      if (providerGeneration === this.providerAvailabilityGeneration && Array.isArray(page.wecomSessionIds)) {
        this.providerSessionIds = new Set(page.wecomSessionIds); this.providerAvailabilityGeneration++;
        for (const [id,row] of this.sessions) {
          if (isWecomSource(row) && !this.providerSessionIds.has(id)) {
            this.sessions.delete(id);
            this.rowFreshnessSeq.delete(id);
          }
        }
      }
      const added = new Set<string>();
      for (const row of page.sessions) {
        if (!isPlainRecord(row) || !isNonEmptyString(row.sessionId)) continue;
        if (isWecomSource(row) && this.providerSessionIds && !this.providerSessionIds.has(row.sessionId)) continue;
        const current = this.sessions.get(row.sessionId);
        if (!current) {
          this.sessions.set(row.sessionId, row);
          added.add(row.sessionId);
          this.rowFreshnessSeq.set(row.sessionId, pageSeq);
        } else {
          // Arbitrate the request-scoped snapshotStale flag per row by request
          // start sequence: an older concurrent response may still add rows and
          // its merge keeps SSE-updated fields, but it must not overwrite a
          // newer response's marker for a row the newer response covered.
          const appliedSeq = this.rowFreshnessSeq.get(row.sessionId) ?? 0;
          if (pageSeq >= appliedSeq) {
            if (current.snapshotStale !== row.snapshotStale) {
              // A page can revisit a row already advanced by SSE. Only the
              // request-scoped freshness belongs to this snapshot.
              this.sessions.set(row.sessionId, { ...current, snapshotStale: row.snapshotStale });
            }
            this.rowFreshnessSeq.set(row.sessionId, pageSeq);
          }
        }
      }
      this.sessionReadEvents.delete(tracker);
      for (const event of tracker.events) {
        if (typeof event.body.sessionId === 'string' && added.has(event.body.sessionId)) {
          this.applySseInternal(event.type, event.body, { recordForPageReads: false, emit: false });
        }
      }
      if (history) {
        this.closedCursor = page.closedCursor ?? null;
        this.closedTotal = page.closedTotal ?? this.closedTotal;
      }
      this.emit();
      return added.size;
    })().finally(() => {
      this.sessionReadEvents.delete(tracker);
      this.sessionReads.delete(key);
    });
    this.sessionReads.set(key, request);
    return request;
  }

  applySse(type: string, body: any) {
    this.applySseInternal(type, body, { recordForPageReads: true, emit: true });
  }

  private applySseInternal(
    type: string,
    body: any,
    options: { recordForPageReads: boolean; emit: boolean },
  ): void {
    if (typeof type !== 'string') return;
    if (options.recordForPageReads && type.startsWith('session.') && isPlainRecord(body)) {
      for (const tracker of this.sessionReadEvents) {
        if (tracker.events.length >= MAX_PAGE_READ_EVENTS) {
          tracker.overflowed = true;
        } else {
          tracker.events.push({ type, body });
        }
      }
    }
    if (type === 'session.spawned') {
      const session = isPlainRecord(body) ? body.session : null;
      if (!isPlainRecord(session) || !isNonEmptyString(session.sessionId)) return;
      this.sessions.set(session.sessionId, session as Session);
      this.noteRowObservation(session.sessionId);
      this.notePreviewObservation(session.sessionId);
    } else if (type === 'session.update') {
      if (!isPlainRecord(body) || !isNonEmptyString(body.sessionId) || !isPlainRecord(body.patch)) return;
      const cur = this.sessions.get(body.sessionId);
      if (!cur) return;
      this.sessions.set(body.sessionId, mergeSessionUpdatePatch(cur, body.patch));
      this.noteRowObservation(body.sessionId);
      if (Object.keys(body.patch).some(key => SESSION_PREVIEW_OBSERVATION_FIELDS.has(key))) {
        this.notePreviewObservation(body.sessionId);
      }
    } else if (type === 'session.exited') {
      if (!isPlainRecord(body) || !isNonEmptyString(body.sessionId)) return;
      const cur = this.sessions.get(body.sessionId);
      if (!cur) return;
      this.sessions.set(body.sessionId, mergeSessionUpdatePatch(cur, {
        status: 'closed',
        queuedActivationPending: null,
        queuedActivationTailCount: null,
        runtimeMode: null,
        qoderModeBypassBlocked: null,
        qoderAvailableCommands: null,
      }));
      this.noteRowObservation(body.sessionId);
    } else if (type === 'schedule.created') {
      const schedule = isPlainRecord(body) ? body.schedule : null;
      if (!isPlainRecord(schedule) || !isNonEmptyString(schedule.id)) return;
      this.noteScheduleObservation(schedule.id);
      this.schedules.set(schedule.id, schedule as Schedule);
    } else if (type === 'schedule.updated') {
      if (!isPlainRecord(body) || !isNonEmptyString(body.id) || !isPlainRecord(body.patch)) return;
      this.noteScheduleObservation(body.id);
      const cur = this.schedules.get(body.id);
      if (!cur) return;
      const safePatch = sanitizePatchObject(body.patch);
      this.schedules.set(body.id, { ...cur, ...safePatch, id: cur.id });
    } else if (type === 'schedule.deleted') {
      if (!isPlainRecord(body) || !isNonEmptyString(body.id)) return;
      this.noteScheduleObservation(body.id);
      this.schedules.delete(body.id);
    } else if (type === 'schedule.fired') {
      if (isPlainRecord(body) && isNonEmptyString(body.id)) {
        for (const fn of this.scheduleRunLogListeners) fn(body.id);
      }
      return; // history lives behind the task-scoped log endpoint
    } else if (type === 'dashboard.sessionTitleMode') {
      this.acceptTitleMode(isPlainRecord(body) ? body.mode : undefined);
      return;
    } else if (type === 'schedule.timezone') {
      // Effective schedule timezone changed (settings save → daemon realign) —
      // re-render all schedule times in the new zone without a page reload.
      if (isPlainRecord(body) && isNonEmptyString(body.timezone)) {
        this.scheduleTimeZone = body.timezone;
      } else {
        return;
      }
    } else if (type === 'bots.changed') {
      // Bot roster changed (bot added / removed / renamed). Notify subscribers
      // so the Bot 配置 page re-fetches /api/bots without a manual refresh.
      for (const fn of this.botsListeners) fn();
      return; // no snapshot mutation — bots aren't cached here
    } else {
      return; // heartbeat — no cache mutation
    }
    if (options.emit) this.emit();
  }
  /**
   * Bot 改名后把缓存里会话/排程行的 botName 换成当前名（按 larkAppId 现查）。
   * 行里的 botName 是快照：session.update 不带它，不改写的话直接读 row.botName 的
   * 渲染点（工作台分组/搜索/信息栏等）会一直显示旧名。只动内存缓存，不回写服务端。
   * 有变化才 emit，让按 version 记忆的派生数据重算。
   */
  relabelBots(nameOf: (larkAppId: string) => string | undefined): boolean {
    let changed = false;
    const relabel = <T extends Record<string, any>>(map: Map<string, T>) => {
      for (const [key, row] of map) {
        const appId = typeof row.larkAppId === 'string' ? row.larkAppId : '';
        const name = appId ? nameOf(appId) : undefined;
        if (name && row.botName !== name) {
          map.set(key, { ...row, botName: name });
          changed = true;
        }
      }
    };
    relabel(this.sessions);
    relabel(this.schedules);
    if (changed) this.emit();
    return changed;
  }
  /**
   * Replace the separately read native-provider rows without overwriting Lark SSE updates.
   * With `allIds` (a complete read) every open provider row is replaced and closed ones
   * not listed are dropped; without it nothing is deleted.
   */
  replaceProviderRows(rows: Session[], allIds?: readonly string[]): void {
    const available = allIds ? new Set(allIds) : undefined;
    if (available) {
      this.providerSessionIds = available;
      this.providerAvailabilityGeneration++;
      for (const [id, row] of this.sessions) {
        if (isWecomSource(row) && (!available.has(id) || row.status !== 'closed')) this.sessions.delete(id);
      }
    }
    for (const row of rows) {
      if (isPlainRecord(row) && isNonEmptyString(row.sessionId)
        && isWecomSource(row) && (!available || available.has(row.sessionId))) {
        this.sessions.set(row.sessionId, row);
        this.noteRowObservation(row.sessionId);
      }
    }
    this.pruneRowObservations();
    this.emit();
  }

  /** 缓存里是否有、或最近一次完整快照里是否列出了 provider 会话。 */
  hasProviderSessions(): boolean {
    if (this.providerSessionIds && this.providerSessionIds.size > 0) return true;
    for (const row of this.sessions.values()) {
      if (isWecomSource(row)) return true;
    }
    return false;
  }

  onBotsChanged(fn: () => void) { this.botsListeners.add(fn); return () => this.botsListeners.delete(fn); }
  onScheduleRunLogsChanged(fn: (taskId?: string) => void) {
    this.scheduleRunLogListeners.add(fn);
    return () => this.scheduleRunLogListeners.delete(fn);
  }
  setOnline(v: boolean) {
    if (this.online !== v) { this.online = v; this.emit(); }
  }
  /** A delayed settings response must not undo a newer change from another device. */
  get sessionTitleModeRevision() { return this.titleModeRevision; }
  acceptTitleMode(mode: unknown, expectedRevision = this.titleModeRevision) {
    if (expectedRevision !== this.titleModeRevision || !isSessionTitleMode(mode)) return;
    this.titleModeRevision++;
    if (this.sessionTitleMode === mode) return;
    this.sessionTitleMode = mode;
    this.emit();
  }
  on(fn: () => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  getSnapshot(): StoreSnapshot { return this.snapshot; }
  private emit() {
    this.version += 1;
    this.snapshot = {
      sessionTitleMode: this.sessionTitleMode,
      sessions: this.sessions,
      schedules: this.schedules,
      online: this.online,
      version: this.version,
      scheduleTimeZone: this.scheduleTimeZone,
      schedulesAvailable: this.schedulesAvailable,
      schedulesReady: this.schedulesReady,
      bootstrapped: this.bootstrapped,
      closedCursor: this.closedCursor,
      closedTotal: this.closedTotal,
      sessionSnapshotVersion: this.sessionGeneration,
      contentSearch: this.contentSearch,
    };
    for (const fn of this.listeners) fn();
  }
}

export const store = new Store();

export interface DashboardBootstrapOptions {
  /**
   * P1-14：本次身份是否具备 `/api/schedules` 读能力。
   *
   * 本机管理身份有；`publicReadOnly` 下的匿名访客有（脱敏版）；**Workbench-only
   * 身份没有**——飞书 H5 会话与平台 teammate/guest 走的是 `decideWorkbenchH5Auth`
   * 窄门禁，排程不在能力表里，服务端明确回 401 + HTML 登录页。所以这里先按能力
   * 决定要不要发这一跳请求，省掉一次注定 401 的往返。
   *
   * 缺省 true 只是保持既有调用方的行为：**无论返回真假，排程都不会拖垮会话
   * 快照**——那条容错在 {@link fetchSchedulesSnapshot} 里兜底。
   */
  canReadSchedules?: () => boolean;
  /** 本次身份能否读到 provider（企业微信）会话；不给就从不读 provider 会话。 */
  canReadProviderSessions?: () => boolean;
  /**
   * 每份看板快照（启动、对齐）和每次企业微信会话读取落库之后回调一次，供名册读取其中的
   * 附加字段（`wecomConnectionCount`）。来源让次级 provider 响应不会覆盖
   * 只有权威 board 快照才能提供的迁移状态。
   */
  onSessionSnapshot?: (body: Record<string, unknown>, source: 'board' | 'wecom') => void;
}

/**
 * 服务端有企业微信会话变化时，只往本机管理身份的 `/events` 推这个不带数据的提示帧
 * （dashboard/wecom/session-observer.ts 的 WECOM_SESSIONS_HINT_EVENT），浏览器收到后
 * 读一次 {@link WECOM_SESSIONS_PATH}。前端不能 import 服务端模块，两边的名字靠测试对齐。
 */
const WECOM_SESSIONS_HINT = 'wecom.sessions.changed';
const WECOM_SESSIONS_PATH = '/api/wecom/sessions';

interface SchedulesSnapshot {
  schedules: Schedule[];
  timezone?: string;
}

/**
 * 拉排程快照，且**永不 reject**。
 *
 * 这是 P1-14 的修复点：旧代码写 `fetch('/api/schedules').then(r => r.json())` 并
 * 塞进 `Promise.all`，于是 Workbench-only 身份拿到的那份 401 HTML 让 `.json()`
 * 抛 SyntaxError，整个 `Promise.all` 连同已经成功的 `/api/sessions` 一起废掉，
 * `replaceSnapshot` 永远不执行——生产环境的工作台一进去就是空会话列表。
 *
 * 现在任何形式的拿不到（非 2xx、网络错误、响应不是 JSON）统一降级成 `null`，
 * 由调用方标记「排程不可用」，会话快照照常落库。
 */
async function fetchSchedulesSnapshot(): Promise<SchedulesSnapshot | null> {
  try {
    const res = await fetch('/api/schedules');
    if (!res.ok) return null;
    const body = await res.json();
    return {
      schedules: Array.isArray(body?.schedules) ? body.schedules as Schedule[] : [],
      timezone: typeof body?.timezone === 'string' ? body.timezone : undefined,
    };
  } catch {
    return null;
  }
}

// ─── `/events` 的连接寿命 ─────────────────────────────────────────────────────
//
// 经中心化平台访问时，浏览器↔平台目前只协商到 HTTP/1.1，浏览器对同一 host 最多并发
// 6 条连接，而同一台机器的所有标签页共用一个机器子域。每个标签页常驻一条
// `/events`，开到第 7 个页面，它的 HTML / API 就全在浏览器里排队——表现为「新开的
// dashboard 连不上，关掉旧页才好」。下面两条规则让一个标签页只在「流确实活着、
// 确实有人在看」时才占着这条连接。

/**
 * 服务端每 15s 推一帧 `heartbeat`（dashboard.ts 的 `/events`）。OPEN 状态下连续
 * 这么久一帧都没有，就是僵尸流：连接还挂着，上游早没了。典型来源是 daemon 重启时
 * 平台反代没把上游中断传给浏览器——EventSource 自己看不出来，永远不会重连，页面
 * 停在旧数据上，还白占一条连接。
 */
export const SSE_STALE_MS = 45_000;
const SSE_WATCHDOG_TICK_MS = 5_000;
/** 标签页在后台待满这么久就关掉 `/events`；回到前台立即重连并重拉快照。 */
export const SSE_HIDDEN_SUSPEND_MS = 60_000;
/** `EventSource.OPEN`。不读静态常量，测试替身不必实现它。 */
const EVENT_SOURCE_OPEN = 1;

/** Active bootstrap cleanup closures keyed by store instance so re-bootstrapping
 *  the same store always tears down its previous EventSource, watchdog, and
 *  visibility listener instead of stacking duplicate connections. */
const activeBootstraps = new WeakMap<Store, () => void>();

/** Dispose the active SSE connection, watchdog timer, visibility listener, and
 *  suspend timer registered for `targetStore` by a previous {@link bootstrap}. */
export function disposeBootstrap(targetStore: Store = store): void {
  const dispose = activeBootstraps.get(targetStore);
  if (!dispose) return;
  activeBootstraps.delete(targetStore);
  dispose();
}

export async function bootstrap(options: DashboardBootstrapOptions = {}, targetStore: Store = store) {
  disposeBootstrap(targetStore);
  const canReadSchedules = options.canReadSchedules ?? (() => true);
  let disposed = false;
  // Establish SSE before fetching snapshots, then buffer events while each
  // authoritative snapshot is installed.
  const buffered: Array<{ type: string; body: any }> = [];
  let bufferOverflowed = false;
  let overflowReconcileNeeded = false;
  let snapshotReady = false;
  let sessionsReady = false;
  const types = [
    'session.spawned', 'session.update', 'session.exited', 'dashboard.sessionTitleMode',
    'schedule.created', 'schedule.updated', 'schedule.deleted',
    'schedule.fired', 'schedule.timezone', 'bots.changed', 'bots.roster', 'heartbeat',
    WECOM_SESSIONS_HINT,
  ];

  const applySseSafely = (type: string, body: any): void => {
    if (disposed) return;
    try {
      targetStore.applySse(type, body);
    } catch {
      // Isolate malformed frames or throwing subscribers so later buffered
      // events still replay in causal order.
    }
  };

  let syncInFlight: Promise<void> | null = null;
  // 企业微信会话读取（见 readProviderSessions）：在途的那一次，以及在途期间又来了提示。
  let providerRead: Promise<void> | null = null;
  let providerReadWanted = false;
  let requestedReconcile = 0;
  let completedReconcile = 0;
  const reconcileSnapshot = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    requestedReconcile += 1;
    if (syncInFlight) return syncInFlight;
    syncInFlight = (async () => {
      while (!disposed && completedReconcile < requestedReconcile) {
        const generation = requestedReconcile;
        bufferOverflowed = false;
        overflowReconcileNeeded = false;
        snapshotReady = false;
        sessionsReady = false;
        try {
          // 会话快照是**必需**资源：它失败仍然让 bootstrap reject，EventSource
          // 保持打开、下一次 open 重试（见文件末尾注释与对应测试）。排程是**可选**
          // 资源：拿不到只是这一块降级，绝不能反过来吃掉会话快照。
          // Row-level freshness arbitration (#6270): the board snapshot is
          // fetched while the SSE stream is live, so allocate its request-start
          // sequence now. A row advanced by a live event or a later-started
          // snapshot keeps its higher watermark instead of rolling back.
          const requestSeq = targetStore.sessionObservationSnapshot();
          const sessions = fetch('/api/sessions?view=board', { headers: { accept: SESSIONS_PACKED_ACCEPT } });
          const schedules = canReadSchedules() ? fetchSchedulesSnapshot() : Promise.resolve(null);
          const response = await sessions;
          if (disposed) return;
          if (!response.ok) throw new Error('session_snapshot_unavailable');
          const s = unpackSessionPageResponse<Record<string, any>>(await response.json());
          if (disposed) return;
          targetStore.replaceSessionsSnapshot(s.sessions ?? [], s, requestSeq);
          options.onSessionSnapshot?.(s, 'board');
          sessionsReady = true;
          // Session events must remain live even while an optional schedule
          // response hangs. Keep schedule events at the HEAD of `buffered`
          // BEFORE invoking synchronous listeners so any re-entrant schedule.*
          // event appends after them and causal order is preserved even if a
          // subscriber throws.
          const drained = buffered.splice(0);
          const scheduleEvents: Array<{ type: string; body: any }> = [];
          const nonScheduleEvents: Array<{ type: string; body: any }> = [];
          for (const event of drained) {
            if (event.type.startsWith('schedule.')) scheduleEvents.push(event);
            else nonScheduleEvents.push(event);
          }
          if (scheduleEvents.length > 0) {
            buffered.unshift(...scheduleEvents);
          }
          for (const event of nonScheduleEvents) {
            if (disposed) break;
            applySseSafely(event.type, event.body);
          }
          const sch = await schedules;
          if (disposed) return;
          targetStore.replaceSchedulesSnapshot(sch?.schedules ?? null, sch?.timezone);
          completedReconcile = generation;
          if (bufferOverflowed && !disposed) {
            bufferOverflowed = false;
            overflowReconcileNeeded = true;
          }
        } finally {
          if (disposed) {
            buffered.length = 0;
          } else {
            snapshotReady = true;
            sessionsReady = true;
            while (buffered.length > 0 && !disposed) {
              const batch = buffered.splice(0);
              for (const event of batch) {
                if (disposed) break;
                applySseSafely(event.type, event.body);
              }
            }
          }
        }
      }
    })().finally(() => {
      syncInFlight = null;
      if (disposed) return;
      if (overflowReconcileNeeded) {
        overflowReconcileNeeded = false;
        void reconcileSnapshot().catch(() => {
          // The live stream remains useful; the next open retries the snapshot.
        });
        return;
      }
      // 对齐期间到达的企业微信提示等快照落库之后再读（见 readProviderSessions）。
      if (providerReadWanted) readProviderSessions();
    });
    return syncInFlight;
  };

  // 企业微信会话不在 `/events` 里：服务端只给本机管理身份的流推一个不带数据的提示帧，收到后
  // 经 REST 读一次，能不能读由那条接口把关。读取在途时又来提示，结束后再读一次，不并发、不丢
  // 最后一次；全量对齐在途时等它落库之后再读，免得对齐里较早取的看板快照盖掉较新的企业微信行。
  // 断线期间漏掉的提示由每次重连的全量对齐补上。纯飞书部署收不到提示帧，这里一次都不会走到。
  const readProviderSessions = (): void => {
    if (disposed) return;
    const canRead = options.canReadProviderSessions;
    if (!canRead?.()) return;
    providerReadWanted = true;
    if (providerRead || syncInFlight) return;
    providerRead = (async () => {
      while (!disposed && providerReadWanted && !syncInFlight) {
        providerReadWanted = false;
        try {
          const response = await fetch(WECOM_SESSIONS_PATH);
          if (disposed || !response.ok) continue;
          const body = await response.json();
          if (disposed || !canRead() || !Array.isArray(body?.sessions)) continue;
          const providerIds = Array.isArray(body.wecomSessionIds) ? body.wecomSessionIds : undefined;
          targetStore.replaceProviderRows(body.sessions, providerIds);
          options.onSessionSnapshot?.(body, 'wecom');
        } catch {
          // 下一次提示或对齐会再读。
        }
      }
    })().finally(() => {
      providerRead = null;
    });
  };

  // 当前这条流及其活性记录；后台挂起期间为 null。流被替换后，旧流迟到的回调一律按
  // `live !== stream` 丢弃，免得已关掉的连接再改在线状态、往 store 里写帧。
  interface LiveStream {
    source: EventSource;
    /** 恢复出来的连接（看门狗判死 / 回到前台 / EventSource 原生重试），区别于页面打开时的首连。 */
    recovery: boolean;
    opened: boolean;
    lastFrameAt: number;
    lastHeartbeat: { ts: number; at: number } | null;
    /**
     * 看门狗只守**已证明逐帧实时**的流。判据是 dashboard 自己的相邻两帧心跳：到达间隔
     * 与服务端时间戳间隔相当，才说明链路在逐帧转发。缓冲型反代要么一帧不给（永不上岗），
     * 要么攒一批一起放——同一批里相邻心跳到达间隔≈0、时间戳却差 15s，判为非实时并撤岗，
     * 批次之间的静默就不会被当成僵尸。每条流各自重新证明，不继承上一条的结论：换了一条
     * 连接，链路行为未必相同。
     */
    realtime: boolean;
  }
  let live: LiveStream | null = null;
  // 最近一次得知的 Bot 名册摘要（`bots.roster` / `bots.changed` 带来）；null = 还没收到过。
  let rosterDigest: string | null = null;

  const deliver = (type: string, body: any): void => {
    if (disposed) return;
    if (snapshotReady || (sessionsReady && !type.startsWith('schedule.'))) {
      applySseSafely(type, body);
    } else {
      if (buffered.length >= MAX_BUFFERED_SSE_EVENTS) {
        buffered.shift();
        bufferOverflowed = true;
      }
      buffered.push({ type, body });
    }
  };

  const onFrame = (stream: LiveStream, type: string, body: any): void => {
    if (disposed || live !== stream) return;
    if (type === WECOM_SESSIONS_HINT) {
      readProviderSessions();
      return;
    }
    if (type === 'heartbeat') {
      // 只看 dashboard 自己的心跳：daemon 的心跳也经 aggregator 转发进来，几条挤在同一刻
      // 到达很正常，拿它们比节奏会把实时链路误判成「攒批」。心跳不改变缓存，绝不落入 buffered。
      const ts = body?.ts;
      if (body?.source === 'dashboard' && typeof ts === 'number') {
        const at = Date.now();
        const prev = stream.lastHeartbeat;
        if (prev && ts > prev.ts) stream.realtime = (at - prev.at) * 2 >= ts - prev.ts;
        stream.lastHeartbeat = { ts, at };
      }
      return;
    } else if (type === 'bots.roster') {
      // 服务端每次建流先推一份对账摘要（phase: connect）。Bot 名册不在快照里，断线 /
      // 后台挂起期间漏掉的 `bots.changed` 只能靠比对它补发；没变就不发——Bot 配置页重拉
      // 会卸掉编辑器、丢掉未保存的草稿。恢复时手里还没有基线（首份摘要没赶在断开前到达），
      // 就当它变了。连接期间的 live 摘要只同步基线，不触发刷新。
      const digest = body?.digest;
      if (typeof digest !== 'string') return;
      const changed = body?.phase === 'connect'
        && (rosterDigest === null ? stream.recovery : digest !== rosterDigest);
      rosterDigest = digest;
      if (changed) deliver('bots.changed', body);
      return;
    } else if (type === 'bots.changed' && typeof body?.digest === 'string') {
      rosterDigest = body.digest;
    }
    deliver(type, body);
  };

  const disconnect = (): void => {
    const stream = live;
    live = null;
    stream?.source.close();
  };
  const connect = (recovery: boolean): void => {
    if (disposed) return;
    disconnect();
    const source = new EventSource('/events');
    const stream: LiveStream = {
      source, recovery, opened: false, lastFrameAt: Date.now(), lastHeartbeat: null, realtime: false,
    };
    live = stream;
    for (const type of types) {
      source.addEventListener(type, e => {
        if (disposed || live !== stream) return;
        stream.lastFrameAt = Date.now();
        try {
          const data = JSON.parse((e as MessageEvent).data);
          if (data !== null && typeof data === 'object') {
            onFrame(stream, type, data.body ?? data);
          }
        } catch { /* skip malformed */ }
      });
    }
    source.onerror = () => {
      if (!disposed && live === stream) targetStore.setOnline(false);
    };
    source.onopen = () => {
      if (disposed || live !== stream) return;
      // EventSource 原生重试复用同一个对象、再触发一次 open：这是一次新的 HTTP 响应，
      // 活性证据得从头来过，不能拿上一次响应的心跳当证明；名册补发也按恢复处理。
      if (stream.opened) stream.recovery = true;
      stream.opened = true;
      stream.realtime = false;
      stream.lastHeartbeat = null;
      stream.lastFrameAt = Date.now();
      targetStore.setOnline(true);
      // Reconcile on EVERY open, first one included. Constructing an EventSource
      // does not mean the server-side listener exists yet, so a snapshot taken
      // before this point can miss whatever happened in that window; a reconnect
      // can additionally miss deletes, which only a fresh snapshot converges.
      // reconcileSnapshot coalesces, so overlapping calls collapse into one extra
      // round instead of a fetch per event.
      void reconcileSnapshot().catch(() => {
        // The live stream remains useful; the next open retries the snapshot.
      });
    };
  };
  // 重新建流（看门狗判死 / 回到前台）。快照不等新流 open：缓冲型反代可以把 open 一直
  // 压着，挂起或僵尸期间漏掉的变化得马上补拉；open 之后那一轮对齐照旧，兜住订阅建立
  // 之前的竞态。
  const reconnect = (): void => {
    if (disposed) return;
    connect(true);
    void reconcileSnapshot().catch(() => {
      // The next open retries the snapshot.
    });
  };

  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let suspendTimer: ReturnType<typeof setTimeout> | null = null;
  let visibilityDoc: Document | null = null;
  let onVisibilityChange: (() => void) | null = null;

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (activeBootstraps.get(targetStore) === dispose) {
      activeBootstraps.delete(targetStore);
    }
    providerReadWanted = false;
    bufferOverflowed = false;
    overflowReconcileNeeded = false;
    buffered.length = 0;
    disconnect();
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    if (suspendTimer !== null) {
      clearTimeout(suspendTimer);
      suspendTimer = null;
    }
    if (visibilityDoc && onVisibilityChange) {
      visibilityDoc.removeEventListener?.('visibilitychange', onVisibilityChange);
    }
    visibilityDoc = null;
    onVisibilityChange = null;
  };
  activeBootstraps.set(targetStore, dispose);

  connect(false);

  watchdogTimer = setInterval(() => {
    if (disposed || (typeof document !== 'undefined' && document.hidden)) return;
    const stream = live;
    if (!stream || !stream.realtime || stream.source.readyState !== EVENT_SOURCE_OPEN) return;
    if (Date.now() - stream.lastFrameAt < SSE_STALE_MS) return;
    // close() 会中止那条挂死的请求、把连接还给浏览器。
    disconnect();
    targetStore.setOnline(false);
    reconnect();
  }, SSE_WATCHDOG_TICK_MS);

  if (typeof document !== 'undefined') {
    visibilityDoc = document;
    onVisibilityChange = (): void => {
      if (disposed || !visibilityDoc) return;
      if (visibilityDoc.hidden) {
        if (live && !suspendTimer) {
          suspendTimer = setTimeout(() => {
            suspendTimer = null;
            // 挂起是主动的，不翻 online：后台页没人看，回前台立刻重连，翻了
            // 只会在切回来的那一下闪一次「离线」。重连失败自有 onerror 去翻。
            if (!disposed && visibilityDoc?.hidden) disconnect();
          }, SSE_HIDDEN_SUSPEND_MS);
        }
        return;
      }
      if (suspendTimer) {
        clearTimeout(suspendTimer);
        suspendTimer = null;
      }
      if (!live) reconnect();
    };
    visibilityDoc.addEventListener('visibilitychange', onVisibilityChange);
    // 在后台打开的标签页（中键 / 恢复会话）同样要计时。
    onVisibilityChange();
  }

  // Never gate the first snapshot on `onopen`: a buffering reverse proxy can
  // delay the stream indefinitely, and a board with slightly stale rows beats
  // an empty one. On failure the stream is deliberately left open so
  // EventSource keeps retrying on its own and the open handler above recovers
  // without a manual refresh.
  await reconcileSnapshot();
}
