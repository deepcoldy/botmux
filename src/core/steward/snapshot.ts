import type { BoardDecision, BoardState } from '../decision-board/model.js';
import { effectivePrimaryChat, summarizeBoardSteps } from '../decision-board/model.js';
import { boardCheckStatus } from '../decision-board/overview.js';
import type { PrMergeState } from '../decision-board/hints.js';
import type { ItemSummary } from '../../services/decision-board-store.js';
import { safeScrubAndTruncate } from '../../services/insight/scrub.js';
import type { StewardSessionMessage, StewardSessionSummary } from './session-read.js';

export const STEWARD_SNAPSHOT_VIEWS = ['all', 'active', 'waiting', 'decide', 'accept'] as const;
export type StewardSnapshotView = typeof STEWARD_SNAPSHOT_VIEWS[number];

export const STEWARD_SNAPSHOT_DEFAULT_STALE_HOURS = 72;
export const STEWARD_SNAPSHOT_DEFAULT_MESSAGE_PREVIEW_CHARS = 160;
export const STEWARD_SNAPSHOT_MAX_STALE_HOURS = 8_760;
export const STEWARD_SNAPSHOT_MAX_MESSAGE_PREVIEW_CHARS = 2_000;
export const STEWARD_SNAPSHOT_MAX_ITEMS = 50;
/** Native SQL candidate cap; final output still contains at most 50 items. */
export const STEWARD_SNAPSHOT_CANDIDATE_LIMIT = 200;
export const STEWARD_SNAPSHOT_MAX_SESSIONS_PER_ITEM = 12;
export const STEWARD_SNAPSHOT_MAX_MESSAGE_READS = 64;
export const STEWARD_SNAPSHOT_MAX_PR_READS = 40;
export const STEWARD_SNAPSHOT_MAX_BYTES = 1024 * 1024;
export const STEWARD_SNAPSHOT_READ_BUDGET_MS = 60_000;
export const STEWARD_SNAPSHOT_LEAF_TIMEOUT_MS = 8_000;
const SNAPSHOT_READ_CONCURRENCY = 4;

export interface StewardSnapshotRequest {
  view: StewardSnapshotView;
  staleHours: number;
  allMachines: boolean;
  includePr: boolean;
  messagePreviewChars: number;
}

export interface StewardSnapshotBoardQuery {
  view: StewardSnapshotView;
  staleHours: number;
  now: number;
  candidateLimit: number;
}

export interface StewardSnapshotOverview {
  total: number;
  decide: number;
  accept: number;
  active: number;
  waiting: number;
  /** Distinct unhandled decision batches on unfinished items. */
  pendingDecisions: number;
  overdueChecks: number;
  staleItems: number;
}

export interface StewardSnapshotBoardData {
  /** Bounded candidates in production; small fixtures may provide every open item. */
  items: readonly ItemSummary[];
  /** Legacy/small-fixture input. Production uses the aggregate instead of reading all decisions. */
  pendingDecisions: readonly BoardDecision[];
  /** SQLite-computed global counts and candidate-window size, when available. */
  overview?: StewardSnapshotOverview;
  omittedItems?: number;
}

export interface StewardSnapshotBoardReader {
  /** A missing board service is different from an empty, readable board. */
  snapshot(query: StewardSnapshotBoardQuery): StewardSnapshotBoardData | undefined | Promise<StewardSnapshotBoardData | undefined>;
  /** Existing read-only GitHub lookup. Never called unless includePr is true. */
  prState?(ref: string): Promise<PrMergeState | undefined>;
}

export interface StewardSnapshotStepSummary {
  completed: number;
  total: number;
  current?: { label: string; status: string };
}

export interface StewardSnapshotMessagePreview {
  messageId: string;
  createTime?: number;
  senderType?: string;
  text: string;
  truncated: boolean;
  protectedRedacted?: boolean;
}

export interface StewardSnapshotSession {
  sessionId: string;
  botName?: string;
  botAppId?: string;
  machineId?: string;
  turnState: string;
  lastActivityAt?: number;
  matched?: false;
  /** The session index was capped, so absence from it does not prove nonexistence. */
  indexTruncated?: true;
  messagePreview?: StewardSnapshotMessagePreview;
  messagePreviewOmitted?: boolean;
  messageError?: string;
}

export interface StewardSnapshotPr {
  ref: string;
  state: PrMergeState | 'unknown' | 'not_checked';
}

export interface StewardSnapshotItem {
  seq: number;
  title: string;
  state: BoardState;
  stage?: string;
  waitingOn?: string;
  nextCheckAt?: number;
  overdue: boolean;
  stale: boolean;
  idleHours: number;
  stepSummary?: StewardSnapshotStepSummary;
  chatId?: string;
  pendingDecisions: number;
  sessions: StewardSnapshotSession[];
  /** The session index was capped; this item's chat/thread links may have matches outside it. */
  sessionIndexTruncated?: boolean;
  prs?: StewardSnapshotPr[];
}

export interface StewardSnapshotDocument {
  ok: true;
  kind: 'steward_task_snapshot';
  schemaVersion: 1;
  generatedAt: number;
  view: StewardSnapshotView;
  staleHours: number;
  scope: 'local' | 'all-machines';
  machineId?: string;
  partial?: boolean;
  degraded?: string;
  /** True when the session index supplied by the reader was itself capped. */
  sessionIndexTruncated?: boolean;
  overview: StewardSnapshotOverview;
  items: StewardSnapshotItem[];
  truncated: {
    items: number;
    sessions: number;
    messagePreviews: number;
    prLookups: number;
    /** Items whose chat/thread/session links may be incomplete because the index was capped. */
    sessionIndexItems: number;
  };
}

export interface StewardSnapshotSessionsResult {
  machineId?: string;
  partial?: boolean;
  degraded?: string;
  sessions: readonly StewardSessionSummary[];
  /** The reader capped the session list; absence of a linked session is not proof it is gone. */
  truncated?: boolean;
}

export interface StewardSnapshotMessagesResult {
  messages: readonly StewardSessionMessage[];
}

export interface StewardSnapshotIo {
  sessions(allMachines: boolean): Promise<StewardSnapshotSessionsResult>;
  messages(session: Pick<StewardSessionSummary, 'sessionId' | 'machineId'>): Promise<StewardSnapshotMessagesResult>;
  prState?(ref: string): Promise<PrMergeState | undefined>;
}

export function isStewardSnapshotView(value: unknown): value is StewardSnapshotView {
  return typeof value === 'string' && (STEWARD_SNAPSHOT_VIEWS as readonly string[]).includes(value);
}

/** IPC accepts decimal strings from the CLI, but never floats, negatives or unbounded values. */
export function normalizeStewardSnapshotInteger(raw: unknown, fallback: number, max: number): number | undefined {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : undefined;
}

function openItem(item: ItemSummary): boolean {
  return item.state !== 'done' && item.state !== 'closed';
}

function idleMs(item: ItemSummary, now: number): number {
  return Math.max(0, now - Math.max(item.ownActivityAt, item.updatedAt, item.createdAt));
}

function stepSummary(item: ItemSummary): StewardSnapshotStepSummary | undefined {
  if (item.steps?.length) {
    const summary = summarizeBoardSteps(item.steps);
    const current = summary.current ?? summary.blocked;
    return {
      completed: summary.completed,
      total: summary.total,
      ...(current ? { current: { label: current.label, status: current.status } } : {}),
    };
  }
  if (!item.childStats) return undefined;
  const current = item.children?.find(child => child.state === 'active' || child.state === 'decide' || child.state === 'accept');
  return {
    completed: item.childStats.done + item.childStats.closed,
    total: item.childStats.total,
    ...(current ? { current: { label: current.title, status: current.state } } : {}),
  };
}

function sessionKey(session: Pick<StewardSessionSummary, 'sessionId' | 'machineId'>): string {
  return `${session.machineId ?? ''}\0${session.sessionId}`;
}

function projectSession(session: StewardSessionSummary): StewardSnapshotSession {
  return {
    sessionId: session.sessionId,
    ...(session.botName || session.botAppId ? { botName: session.botName ?? session.botAppId } : {}),
    ...(session.botAppId ? { botAppId: session.botAppId } : {}),
    ...(session.machineId ? { machineId: session.machineId } : {}),
    turnState: session.status,
    ...(session.lastActivityAt !== undefined ? { lastActivityAt: session.lastActivityAt } : {}),
  };
}

function sessionRank(session: StewardSnapshotSession): number {
  if (session.matched === false) return 6;
  if (session.turnState === 'working') return 0;
  if (session.turnState === 'pending') return 1;
  if (session.turnState === 'error') return 2;
  if (session.turnState === 'idle') return 3;
  if (session.turnState === 'closed') return 4;
  return 5;
}

function compareSessions(a: StewardSnapshotSession, b: StewardSnapshotSession): number {
  return sessionRank(a) - sessionRank(b)
    || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)
    || a.sessionId.localeCompare(b.sessionId)
    || (a.machineId ?? '').localeCompare(b.machineId ?? '');
}

interface ItemWork {
  output: StewardSnapshotItem;
  matches: StewardSnapshotSession[];
  prRefs: string[];
  rank: number;
}

function itemRank(item: StewardSnapshotItem, sessions: readonly StewardSnapshotSession[]): number {
  if (item.pendingDecisions > 0) return 0;
  if (item.overdue) return 1;
  if (item.state === 'decide' || item.state === 'accept' || item.stale
    || sessions.some(session => session.turnState === 'closed' || session.turnState === 'error')) return 2;
  if (item.state === 'active') return 3;
  return 4;
}

function safeErrorCode(error: unknown): string {
  const raw = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : error instanceof Error ? error.message : '';
  return /^[a-z][a-z0-9_:-]{0,127}$/.test(raw) ? raw : 'history_unavailable';
}

async function forEachWithConcurrency<T>(
  values: readonly T[],
  fn: (value: T) => Promise<void>,
  shouldStart: () => boolean,
): Promise<void> {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(SNAPSHOT_READ_CONCURRENCY, values.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= values.length || !shouldStart()) return;
      await fn(values[index]!);
    }
  }));
}

function messagePreview(message: StewardSessionMessage, maxChars: number): StewardSnapshotMessagePreview {
  // Flatten before the bounded scrub so the human view cannot be injected with extra rows.
  const flattened = message.content.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  const clipped = safeScrubAndTruncate(flattened, maxChars);
  return {
    messageId: message.messageId,
    ...(message.createTime !== undefined ? { createTime: message.createTime } : {}),
    ...(message.senderType ? { senderType: message.senderType } : {}),
    text: clipped.text,
    truncated: clipped.truncated || message.contentTruncated === true,
    ...(message.protectedRedacted === true ? { protectedRedacted: true } : {}),
  };
}

export interface StewardSnapshotBuildOptions {
  signal?: AbortSignal;
  /** Total wall-clock budget for remote/history reads. */
  readBudgetMs?: number;
  /** Per-read upper bound; the underlying standard read keeps its own lower timeout. */
  leafTimeoutMs?: number;
  /** Wall clock, separate from the fixed `now` used for item ages. Test seam. */
  clock?: () => number;
}

/**
 * Build one bounded, read-only task snapshot. The board data is captured first;
 * session/PR reads are best-effort per leaf and never promoted to inferred task state.
 */
export async function buildStewardSnapshot(
  request: StewardSnapshotRequest,
  board: StewardSnapshotBoardData,
  io: StewardSnapshotIo,
  now: number,
  options: StewardSnapshotBuildOptions = {},
): Promise<StewardSnapshotDocument> {
  const clock = options.clock ?? Date.now;
  const deadline = clock() + (options.readBudgetMs ?? STEWARD_SNAPSHOT_READ_BUDGET_MS);
  const leafTimeoutMs = options.leafTimeoutMs ?? STEWARD_SNAPSHOT_LEAF_TIMEOUT_MS;
  const shouldStart = (): boolean => options.signal?.aborted !== true && clock() < deadline;
  const withinReadBudget = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (options.signal?.aborted) throw Object.assign(new Error('steward_request_cancelled'), { code: 'steward_request_cancelled' });
    const remaining = Math.min(leafTimeoutMs, deadline - clock());
    if (remaining <= 0) throw Object.assign(new Error('snapshot_read_timeout'), { code: 'snapshot_read_timeout' });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectAbort: ((error: Error) => void) | undefined;
    const abortRace = options.signal ? new Promise<never>((_resolve, reject) => { rejectAbort = reject; }) : undefined;
    const abortListener = (): void => rejectAbort?.(Object.assign(new Error('steward_request_cancelled'), { code: 'steward_request_cancelled' }));
    options.signal?.addEventListener('abort', abortListener, { once: true });
    const work = Promise.resolve().then(operation);
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('snapshot_read_timeout'), { code: 'snapshot_read_timeout' })), remaining);
    });
    try {
      return await Promise.race([work, timeout, ...(abortRace ? [abortRace] : [])]);
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', abortListener);
    }
  };

  const open = board.items.filter(openItem);
  const stale = (item: ItemSummary): boolean => idleMs(item, now) > request.staleHours * 3_600_000;
  const overdue = (item: ItemSummary): boolean => boardCheckStatus(item, now) === 'due';
  const overview = board.overview ?? (() => {
    const openSeqs = new Set(open.map(item => item.seq));
    const pendingBatches = new Set(board.pendingDecisions.filter(decision => openSeqs.has(decision.seq)).map(decision => decision.batchId));
    const countState = (state: BoardState): number => open.filter(item => item.state === state).length;
    return {
      total: open.length,
      decide: countState('decide'),
      accept: countState('accept'),
      active: countState('active'),
      waiting: countState('waiting'),
      pendingDecisions: pendingBatches.size,
      overdueChecks: open.filter(overdue).length,
      staleItems: open.filter(stale).length,
    };
  })();

  const filtered = open.filter(item => request.view === 'all' || item.state === request.view);
  const sessionResult = await withinReadBudget(() => io.sessions(request.allMachines));
  const allSessions = sessionResult.sessions;
  const indexTruncated = sessionResult.truncated === true;
  const bySessionId = new Map<string, StewardSessionSummary[]>();
  const byChatId = new Map<string, StewardSessionSummary[]>();
  const byThread = new Map<string, StewardSessionSummary[]>();
  const index = (map: Map<string, StewardSessionSummary[]>, key: string, session: StewardSessionSummary): void => {
    const rows = map.get(key) ?? [];
    rows.push(session);
    map.set(key, rows);
  };
  for (const session of allSessions) {
    index(bySessionId, session.sessionId, session);
    index(byChatId, session.chatId, session);
    if (session.threadId) index(byThread, `${session.chatId}\0${session.threadId}`, session);
  }
  const work: ItemWork[] = filtered.map(item => {
    if (!shouldStart()) throw Object.assign(new Error('snapshot_read_timeout'), { code: 'snapshot_read_timeout' });
    const matchesByKey = new Map<string, StewardSnapshotSession>();
    const add = (session: StewardSessionSummary): void => {
      const projected = projectSession(session);
      matchesByKey.set(sessionKey(projected), projected);
    };
    let hasSessionLink = false;
    for (const link of item.links) {
      if (link.kind === 'session') {
        hasSessionLink = true;
        const hits = bySessionId.get(link.ref) ?? [];
        if (!hits.length) {
          // A capped index cannot distinguish "deleted" from "outside the window".
          // Never assert not_found in that case; keep the link visible as unresolved.
          matchesByKey.set(`\0${link.ref}`, {
            sessionId: link.ref,
            turnState: indexTruncated ? 'unknown' : 'not_found',
            matched: false,
            ...(indexTruncated ? { indexTruncated: true as const } : {}),
          });
        } else for (const hit of hits) add(hit);
      } else if (link.kind === 'chat') {
        hasSessionLink = true;
        for (const session of byChatId.get(link.ref) ?? []) add(session);
      } else if (link.kind === 'thread') {
        hasSessionLink = true;
        const [chatId, threadId] = link.ref.split('/');
        for (const session of byThread.get(`${chatId}\0${threadId}`) ?? []) add(session);
      }
    }
    const matches = [...matchesByKey.values()].sort(compareSessions);
    const output: StewardSnapshotItem = {
      seq: item.seq,
      title: item.title,
      state: item.state,
      ...(item.stage ? { stage: item.stage } : {}),
      ...(item.waitingOn ? { waitingOn: item.waitingOn } : {}),
      ...(item.nextCheckAt !== undefined ? { nextCheckAt: item.nextCheckAt } : {}),
      overdue: overdue(item),
      stale: stale(item),
      idleHours: Math.floor(idleMs(item, now) / 360_000) / 10,
      ...(() => { const summary = stepSummary(item); return summary ? { stepSummary: summary } : {}; })(),
      ...(() => { const chat = effectivePrimaryChat(item.links, item.primaryChat); return chat ? { chatId: chat.ref } : {}; })(),
      pendingDecisions: item.pendingDecisions,
      sessions: [],
      ...(indexTruncated && hasSessionLink ? { sessionIndexTruncated: true } : {}),
    };
    return {
      output,
      matches,
      prRefs: request.includePr ? [...new Set(item.links.filter(link => link.kind === 'pr').map(link => link.ref))] : [],
      rank: itemRank(output, matches),
    };
  });
  work.sort((a, b) => a.rank - b.rank || b.output.idleHours - a.output.idleHours || a.output.seq - b.output.seq);
  const selected = work.slice(0, STEWARD_SNAPSHOT_MAX_ITEMS);
  const truncated = {
    items: (board.omittedItems ?? 0) + work.length - selected.length,
    sessions: 0,
    messagePreviews: 0,
    prLookups: 0,
    sessionIndexItems: 0,
  };
  for (const entry of selected) {
    entry.output.sessions = entry.matches.slice(0, STEWARD_SNAPSHOT_MAX_SESSIONS_PER_ITEM);
    truncated.sessions += Math.max(0, entry.matches.length - entry.output.sessions.length);
  }
  truncated.sessionIndexItems = indexTruncated
    ? selected.filter(entry => entry.output.sessionIndexTruncated === true).length
    : 0;

  const prRefs = [...new Set(selected.flatMap(entry => entry.prRefs))];
  const queriedPrRefs = prRefs.slice(0, STEWARD_SNAPSHOT_MAX_PR_READS);
  truncated.prLookups = prRefs.length - queriedPrRefs.length;
  const prStates = new Map<string, PrMergeState | 'unknown'>();
  if (request.includePr) {
    await forEachWithConcurrency(queriedPrRefs, async ref => {
      let state: PrMergeState | undefined;
      try { state = await withinReadBudget(() => io.prState?.(ref) ?? Promise.resolve(undefined)); } catch { state = undefined; }
      prStates.set(ref, state ?? 'unknown');
    }, shouldStart);
    for (const entry of selected) {
      if (!entry.prRefs.length) continue;
      entry.output.prs = entry.prRefs.map(ref => ({
        ref,
        state: prStates.get(ref) ?? (queriedPrRefs.includes(ref) ? 'unknown' : 'not_checked'),
      }));
    }
  }

  const messageTargets = new Map<string, StewardSnapshotSession>();
  const messageAliases = new Map<string, StewardSnapshotSession[]>();
  if (request.messagePreviewChars > 0) {
    for (const entry of selected) {
      for (const session of entry.output.sessions) {
        if (session.matched === false) continue;
        const key = sessionKey(session);
        if (!messageTargets.has(key)) messageTargets.set(key, session);
        const aliases = messageAliases.get(key) ?? [];
        aliases.push(session);
        messageAliases.set(key, aliases);
      }
    }
  }
  const targets = [...messageTargets.values()];
  const readable = targets.slice(0, STEWARD_SNAPSHOT_MAX_MESSAGE_READS);
  truncated.messagePreviews = Math.max(0, targets.length - readable.length);
  const readableKeys = new Set(readable.map(sessionKey));
  for (const target of targets) if (!readableKeys.has(sessionKey(target))) target.messagePreviewOmitted = true;
  const completedMessageReads = new Set<string>();
  await forEachWithConcurrency(readable, async target => {
    try {
      const result = await withinReadBudget(() => io.messages(target));
      const latest = result.messages.at(-1);
      if (latest) target.messagePreview = messagePreview(latest, request.messagePreviewChars);
    } catch (error) {
      target.messageError = safeErrorCode(error);
    } finally {
      completedMessageReads.add(sessionKey(target));
    }
  }, shouldStart);
  for (const target of readable) {
    if (!completedMessageReads.has(sessionKey(target))) {
      target.messageError = options.signal?.aborted ? 'steward_request_cancelled' : 'snapshot_read_timeout';
    }
  }
  // A session can be linked from several items. Read once, then project the same
  // bounded result onto every item instead of leaving all but one alias blank.
  for (const target of targets) {
    for (const alias of messageAliases.get(sessionKey(target)) ?? []) {
      if (alias === target) continue;
      if (target.messagePreview) alias.messagePreview = target.messagePreview;
      if (target.messagePreviewOmitted) alias.messagePreviewOmitted = true;
      if (target.messageError) alias.messageError = target.messageError;
    }
  }

  const document: StewardSnapshotDocument = {
    ok: true,
    kind: 'steward_task_snapshot',
    schemaVersion: 1,
    generatedAt: now,
    view: request.view,
    staleHours: request.staleHours,
    scope: request.allMachines ? 'all-machines' : 'local',
    ...(sessionResult.machineId ? { machineId: sessionResult.machineId } : {}),
    ...(sessionResult.partial === true ? { partial: true } : {}),
    ...(sessionResult.degraded ? { degraded: sessionResult.degraded } : {}),
    ...(indexTruncated ? { sessionIndexTruncated: true } : {}),
    overview,
    items: selected.map(entry => entry.output),
    truncated,
  };
  // Hard backstop for hostile legacy data. Ordinary snapshots fit well below this;
  // drop lowest-priority whole items rather than emitting invalid/truncated JSON.
  while (document.items.length && Buffer.byteLength(JSON.stringify(document), 'utf8') > STEWARD_SNAPSHOT_MAX_BYTES) {
    document.items.pop();
    document.truncated.items++;
  }
  return document;
}

function oneLine(value: unknown): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
}

function iso(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '-';
  try { return new Date(value).toISOString(); } catch { return '-'; }
}

/** Compact terminal rendering; --json remains the stable machine interface. */
export function formatStewardSnapshot(document: StewardSnapshotDocument): string {
  const o = document.overview;
  const lines = [
    `任务快照 ${iso(document.generatedAt)} · view=${document.view} · scope=${document.scope}${document.degraded ? `（已降级为本机：${document.degraded}）` : ''}`,
    `概览 未结案=${o.total} decide=${o.decide} accept=${o.accept} active=${o.active} waiting=${o.waiting} · 待执行批次=${o.pendingDecisions} · 过复查=${o.overdueChecks} · 停滞=${o.staleItems}`,
  ];
  if (!document.items.length) lines.push('这个视图没有未结案事项。');
  for (const item of document.items) {
    const flags = [
      item.stage ? `stage=${oneLine(item.stage)}` : '',
      `idle=${item.idleHours.toFixed(1)}h`,
      item.pendingDecisions ? `pending=${item.pendingDecisions}` : '',
      item.overdue ? 'overdue' : '',
      item.stale ? 'stale' : '',
      item.nextCheckAt !== undefined ? `next=${iso(item.nextCheckAt)}` : '',
      item.waitingOn ? `waitingOn=${oneLine(item.waitingOn)}` : '',
      item.stepSummary ? `steps=${item.stepSummary.completed}/${item.stepSummary.total}${item.stepSummary.current ? `:${oneLine(item.stepSummary.current.label)}` : ''}` : '',
      item.chatId ? `chat=${item.chatId}` : '',
    ].filter(Boolean);
    lines.push(`#${item.seq} [${item.state}] ${oneLine(item.title)}${flags.length ? ` · ${flags.join(' · ')}` : ''}`);
    for (const session of item.sessions) {
      const identity = `${oneLine(session.botName ?? '?')}/${oneLine(session.sessionId.slice(0, 8))}`;
      const details = [
        oneLine(session.turnState),
        session.machineId ? `machine=${oneLine(session.machineId)}` : '',
        session.lastActivityAt !== undefined ? `last=${iso(session.lastActivityAt)}` : '',
        session.matched === false
          ? (session.indexTruncated ? '会话索引不完整，未确认该会话是否仍存在' : '未匹配到实时会话')
          : '',
        session.messagePreviewOmitted ? '预览因上限省略' : '',
        session.messageError ? `消息读取失败=${session.messageError}` : '',
      ].filter(Boolean);
      lines.push(`  ${identity} ${details.join(' · ')}`);
      if (session.messagePreview) lines.push(`    最新: ${session.messagePreview.text}`);
    }
    if (item.sessionIndexTruncated) lines.push('  会话索引不完整：关联群/话题可能还有未列出的会话');
    if (item.prs?.length) lines.push(`  PR ${item.prs.map(pr => `${pr.ref}=${pr.state}`).join(' · ')}`);
  }
  const t = document.truncated;
  if (t.items || t.sessions || t.messagePreviews || t.prLookups || t.sessionIndexItems) {
    lines.push(`上限省略: items=${t.items} sessions=${t.sessions} previews=${t.messagePreviews} prLookups=${t.prLookups} sessionIndexItems=${t.sessionIndexItems}`);
  }
  return `${lines.join('\n')}\n`;
}
