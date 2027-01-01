/**
 * Confirmed dismissal of an owner-scoped, DM-born session group, or of an
 * ordinary group this bot provably owns, and closing this bot's sessions once
 * a chat is gone (disbanded, or the bot was removed).
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Session } from '../types.js';
import type { DaemonSession } from './types.js';
import { config } from '../config.js';
import { withBotTurnMutation } from './bot-turn-mutation-gate.js';
import { isSharedAdoptPersistedSession, isSharedAdoptSession } from './shared-adopt.js';
import { describeCloseResidual, parseCloseResidual } from './close-residual.js';
import { closeSession } from './worker-pool.js';
import { cleanupClosedSessionTemp } from './closed-session-temp.js';
import { fetchDaemonIpc } from './daemon-ipc-auth.js';
import { findOnlineDaemon, type OnlineDaemonInfo } from '../utils/daemon-discovery.js';
import { getSessionGroup, removeSessionGroup } from '../services/session-groups-store.js';
import { listSessionsStrict, findActiveSessionsByChatStrict, findClosedSessionsByChatStrict } from '../services/session-store.js';
import { acquireChatDeletionGuardSync, getChatDeletionGuardSync, type ChatDeletionGuard } from '../services/chat-deletion-guard.js';
import { disbandChat, probeChatGone, probeChatRetained, proveLocalBotOnlyChat, type LocalBotOnlyChatProof } from '../services/groups-store.js';
import { clearPendingDismiss, getPendingDismiss, mergePendingDismiss, type PendingDismissRecord } from '../services/pending-dismiss-store.js';
import { coordinationModeIsPrimary } from '../services/durable-coordination-runtime.js';
import { isNativeGroupSubstituteSession } from './personal-substitute-native-ownership.js';
import { withFileLock } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';

/** A peer daemon that has not answered by then is treated as an unverified close. */
const PEER_CLOSE_TIMEOUT_MS = 60_000;
const DISMISS_LOCK_WAIT_MS = 180_000;
const HISTORICAL_CLEANUP_GROUP_CONCURRENCY = 4;

/** Serialize the whole dismissal across every local daemon sharing a data dir.
 *  Always acquire this BEFORE a per-Bot mutation gate: peer close IPC needs the
 *  peer's gate, so the opposite order can deadlock two cross-Bot dismissals. */
function withDismissChatLock<T>(dataDir: string, chatId: string, fn: () => Promise<T>): Promise<T> {
  const key = createHash('sha256').update(chatId).digest('hex');
  const target = join(dataDir, 'dismiss-locks', key);
  mkdirSync(dirname(target), { recursive: true });
  return withFileLock(target, fn, { maxWaitMs: DISMISS_LOCK_WAIT_MS });
}

/** One session dismissal closes. Peers belong to other bots on this machine. */
export interface DismissSession {
  larkAppId: string;
  session: Session;
  /** The session the group was registered for, as opposed to a co-resident one. */
  resident: boolean;
}

interface DismissClosure {
  /** Includes earlier failed-disband attempts once a disband really succeeds. */
  workingDirs: string[];
  closedSessionCount: number;
  /** Host-only clean-only cleanup is restricted to this invocation's targets. */
  cleanupWorkingDirs?: string[];
  disbandedByAppId?: string;
  ordinaryGroup?: true;
}

/** Outcomes never conflate successful session teardown with group deletion. */
export type DismissResult =
  /** `ordinaryGroup`: the chat has no session-group registration. */
  /** `state` selects the requested mode; the card gets both isolated hashes. */
  | {
    status: 'confirm';
    state: string;
    disbandState: string;
    keepChatState: string;
    sessions: DismissSession[];
    ordinaryGroup?: true;
  }
  | { status: 'close_failed' | 'residual'; detail?: string }
  | { status: 'peer_offline'; larkAppIds: string[] }
  | ({ status: 'dismissed' | 'closed' } & DismissClosure)
  | ({ status: 'disband_failed' | 'retention_failed'; error?: string } & DismissClosure)
  | { status: 'unsupported' | 'owner_only' | 'no_permission' | 'shared_adopt' | 'changed' | 'unavailable' };

type CloseFailure = { kind: 'failed' | 'residual'; reason: string };

interface ChatSession { larkAppId: string; session: Session; live?: DaemonSession }

const keyOf = (larkAppId: string, sessionId: string) => `${larkAppId}\0${sessionId}`;

/** Keep the legacy disband hash stable for cards sent before an upgrade, while
 *  domain-separating the new keep-chat action so the modes cannot be mixed. */
function confirmationStates(identity: unknown[]): { disbandState: string; keepChatState: string } {
  return {
    disbandState: createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
    keepChatState: createHash('sha256').update(JSON.stringify([...identity, 'keep_chat'])).digest('hex'),
  };
}

/** Every active session any local bot holds in the chat, keyed by owning bot + id. */
function chatInventory(larkAppId: string, chatId: string, activeSessions: ReadonlyMap<string, DaemonSession>): Map<string, ChatSession> {
  const found = new Map<string, ChatSession>();
  for (const s of findActiveSessionsByChatStrict(chatId)) {
    // Own-store rows may predate larkAppId persistence; peers are stamped by the store.
    const app = s.larkAppId ?? larkAppId;
    found.set(keyOf(app, s.sessionId), { larkAppId: app, session: s });
  }
  for (const ds of activeSessions.values()) {
    if (ds.chatId === chatId) found.set(keyOf(ds.larkAppId, ds.session.sessionId), { larkAppId: ds.larkAppId, session: ds.session, live: ds });
  }
  return found;
}

/** Outcome of closing one target. `alreadyClosed` means the session was already
 *  closed by another path before this close reached it, so this dismissal did
 *  not perform that close (it must not count as newly closed). */
interface CloseOneOutcome {
  failure?: CloseFailure;
  alreadyClosed: boolean;
}

/** Close one session; the outcome carries the verified failure or the
 *  alreadyClosed flag from the close result (own closeSession or peer IPC).
 *  Success is represented by `failure` being absent. */
async function closeOne(ownAppId: string, target: ChatSession, cardVisibility?: 'private'): Promise<CloseOneOutcome> {
  const id = target.session.sessionId;
  if (target.larkAppId === ownAppId) {
    const closed = await closeSession(id, cardVisibility ? { cardVisibility } : undefined);
    if (!closed.ok) return { alreadyClosed: false, failure: { kind: 'failed', reason: [closed.error, closed.taskId].filter(Boolean).join(' · ') } };
    if (!closed.known) return { alreadyClosed: false, failure: { kind: 'failed', reason: 'unknown_session' } };
    if (closed.outcome !== 'closed') return { alreadyClosed: false, failure: { kind: 'residual', reason: describeCloseResidual(closed.residual) } };
    return { alreadyClosed: closed.alreadyClosed === true };
  }
  // Each bot's daemon owns its own workers; ask it, as /close wt does for siblings.
  const daemon = findOnlineDaemon(target.larkAppId);
  if (!daemon) return { alreadyClosed: false, failure: { kind: 'failed', reason: 'daemon_offline' } };
  const res = await fetchDaemonIpc(daemon.ipcPort, `/api/sessions/${encodeURIComponent(id)}/close`, {
    method: 'POST',
    signal: AbortSignal.timeout(PEER_CLOSE_TIMEOUT_MS),
    ...(cardVisibility ? {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cardVisibility }),
    } : {}),
  });
  const body = await res.json().catch(() => undefined) as Record<string, unknown> | undefined;
  if (!res.ok || body?.ok !== true) {
    return { alreadyClosed: false, failure: { kind: 'failed', reason: typeof body?.error === 'string' ? body.error : `http_${res.status}` } };
  }
  if (body.known === false) return { alreadyClosed: false, failure: { kind: 'failed', reason: 'unknown_session' } };
  const residual = parseCloseResidual(body);
  if (residual) return { alreadyClosed: false, failure: { kind: 'residual', reason: describeCloseResidual(residual) } };
  // The peer endpoint serializes CloseSessionResult, including alreadyClosed.
  return { alreadyClosed: body.alreadyClosed === true };
}

/** Sessions dismissal cannot close for the group, found before anything is closed. */
function inventoryBlocker(ownAppId: string, targets: ChatSession[]): DismissResult | undefined {
  // BotMux does not own an adopted source conversation, so it cannot end it for the group.
  if (targets.some(s => isSharedAdoptPersistedSession(s.session) || (s.live && isSharedAdoptSession(s.live)))) {
    return { status: 'shared_adopt' };
  }
  const offline = [...new Set(targets.map(s => s.larkAppId))]
    .filter(app => app !== ownAppId && !findOnlineDaemon(app));
  return offline.length > 0 ? { status: 'peer_offline', larkAppIds: offline } : undefined;
}

/** Close own sessions in turn and peers' in parallel. On any verified failure
 *  the caller aborts before disbanding and receives the DismissResult; on full
 *  success `newlyClosed` counts only targets this invocation closed from an open
 *  state (targets already closed by a concurrent path are excluded). */
async function closeAll(
  ownAppId: string,
  targets: ChatSession[],
  botName: (larkAppId: string) => string = app => app,
  cardVisibility?: 'private',
): Promise<{ failure?: DismissResult; newlyClosed: number }> {
  const settle = async (s: ChatSession): Promise<[ChatSession, CloseOneOutcome]> => {
    try { return [s, await closeOne(ownAppId, s, cardVisibility)]; }
    catch (err) { return [s, { alreadyClosed: false, failure: { kind: 'failed', reason: err instanceof Error ? err.message : String(err) } }]; }
  };
  const settled: Array<[ChatSession, CloseOneOutcome]> = [];
  for (const s of targets.filter(s => s.larkAppId === ownAppId)) settled.push(await settle(s));
  settled.push(...await Promise.all(targets.filter(s => s.larkAppId !== ownAppId).map(settle)));
  const failures = settled.filter(([, r]) => r.failure);
  if (failures.length === 0) {
    return { newlyClosed: settled.filter(([, r]) => !r.alreadyClosed).length };
  }
  return {
    newlyClosed: 0,
    failure: {
      status: failures.some(([, r]) => r.failure!.kind === 'failed') ? 'close_failed' : 'residual',
      detail: failures.map(([s, r]) => `${botName(s.larkAppId)} · ${s.session.title || s.session.sessionId}: ${r.failure!.reason}`).join('\n'),
    },
  };
}

const workingDirOf = (s: ChatSession) => s.live?.workingDir ?? s.session.workingDir;

/** Reclaim only rows that were already closed before this dismissal started.
 *  The canonical close path owns sessions closed by this invocation. Every
 *  historical candidate is revalidated by its owning daemon immediately before
 *  each scratch-path retirement, so a resume or retiring worker keeps it. */
async function cleanupHistoricalClosedSessions(
  request: DismissRequest,
  activeBefore: ReadonlySet<string>,
): Promise<void> {
  let closed: Session[];
  try {
    closed = findClosedSessionsByChatStrict(request.chatId);
  } catch (error) {
    logger.warn(`[dismiss] historical closed-session inventory unavailable: ${error}`);
    return;
  }
  const activeNow = new Set([...request.activeSessions.values()]
    .map(ds => keyOf(ds.larkAppId, ds.session.sessionId)));
  const candidates = closed.filter(session => {
    const app = session.larkAppId ?? request.larkAppId;
    const key = keyOf(app, session.sessionId);
    return !activeBefore.has(key) && !activeNow.has(key);
  });
  const byOwner = new Map<string, Session[]>();
  for (const session of candidates) {
    const app = session.larkAppId ?? request.larkAppId;
    const group = byOwner.get(app) ?? [];
    group.push(session);
    byOwner.set(app, group);
  }
  // Bound cross-daemon work and keep each peer serial. Hundreds of historical
  // topics in one chat must not create hundreds of simultaneous IPC mutations
  // or repeat a peer-wide network failure once per row.
  const groups = [...byOwner.entries()];
  let nextGroup = 0;
  await Promise.all(Array.from({
    length: Math.min(HISTORICAL_CLEANUP_GROUP_CONCURRENCY, groups.length),
  }, async () => {
    for (;;) {
      const index = nextGroup++;
      if (index >= groups.length) return;
      const [app, sessions] = groups[index]!;
      if (app === request.larkAppId) {
        for (const session of sessions) {
          try {
            await cleanupClosedSessionTemp(session.sessionId, request.dataDir ?? config.session.dataDir);
          } catch (error) {
            logger.warn(`[dismiss] historical session scratch cleanup failed for ${session.sessionId.slice(0, 8)}: ${error}`);
          }
        }
        continue;
      }
      let peer: ReturnType<typeof findOnlineDaemon>;
      try { peer = findOnlineDaemon(app); }
      catch (error) {
        logger.warn(`[dismiss] historical peer discovery failed: ${error}`);
        continue;
      }
      if (!peer) continue;
      for (const session of sessions) {
        const id = session.sessionId;
        try {
          const path = `/api/sessions/${encodeURIComponent(id)}/cleanup-closed-temp`;
          const response = await fetchDaemonIpc(peer.ipcPort, path, {
            method: 'POST',
            signal: AbortSignal.timeout(PEER_CLOSE_TIMEOUT_MS),
          });
          const body = await response.json().catch(() => undefined) as { ok?: unknown; error?: unknown } | undefined;
          // A resume/retirement race is per-session and does not poison the
          // remaining rows owned by this peer.
          if (response.status === 409 && body?.error === 'session_not_closed_or_busy') continue;
          if (!response.ok || body?.ok !== true) {
            logger.warn(`[dismiss] historical peer cleanup rejected for ${id.slice(0, 8)}: ${typeof body?.error === 'string' ? body.error : `http_${response.status}`}`);
            break;
          }
        } catch (error) {
          logger.warn(`[dismiss] historical peer cleanup failed for ${id.slice(0, 8)}; skipping its remaining rows: ${error}`);
          break;
        }
      }
    }
  }));
}

async function withHistoricalClosedCleanup(
  request: DismissRequest,
  activeBefore: ReadonlySet<string>,
  operation: Promise<DismissResult>,
): Promise<DismissResult> {
  const result = await operation;
  if (result.status === 'dismissed' || result.status === 'closed') {
    await cleanupHistoricalClosedSessions(request, activeBefore);
  }
  return result;
}

interface DismissRequest {
  larkAppId: string;
  chatId: string;
  rootId: string;
  /** A DM is never dismissed. */
  chatType?: string;
  senderId: string;
  confirmedState?: string;
  activeSessions: ReadonlyMap<string, DaemonSession>;
  /** Display name for failure details; defaults to the app id. */
  botName?: (larkAppId: string) => string;
  /** Trusted host IPC executes directly; it never fabricates a Feishu user. */
  trustedHost?: boolean;
  /** Defaults to true. False closes sessions but preserves the chat/registration. */
  disbandChat?: boolean;
  cardVisibility?: 'private';
  /** Test/store isolation; production uses the daemon's configured data dir. */
  dataDir?: string;
  /** Test-only post-commit fault injection; production uses clearPendingDismiss. */
  clearPending?: typeof clearPendingDismiss;
}

function closeOwnSession(sessionId: string, cardVisibility?: 'private') {
  return cardVisibility ? closeSession(sessionId, { cardVisibility }) : closeSession(sessionId);
}

async function disbandWithLocalPeers(
  larkAppId: string,
  chatId: string,
  peers: readonly OnlineDaemonInfo[],
): Promise<{ ok: true; larkAppId: string } | { ok: false; error: string }> {
  const own = await disbandChat(larkAppId, chatId);
  if (own.ok) return { ok: true, larkAppId };
  const errors = [own.error];
  for (const peer of peers) {
    try {
      const response = await fetchDaemonIpc(peer.ipcPort, `/api/groups/${encodeURIComponent(chatId)}/disband`, {
        method: 'POST',
        signal: AbortSignal.timeout(PEER_CLOSE_TIMEOUT_MS),
      });
      const body = await response.json().catch(() => undefined) as { ok?: unknown; error?: unknown } | undefined;
      if (response.ok && body?.ok === true) return { ok: true, larkAppId: peer.larkAppId };
      errors.push(typeof body?.error === 'string' ? body.error : `http_${response.status}`);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { ok: false, error: errors.filter(Boolean).join('; ') };
}

function completeDismissal(args: {
  request: DismissRequest;
  dataDir: string;
  deletionGuard: ChatDeletionGuard;
  pending: PendingDismissRecord;
  ordinaryGroup?: true;
  cleanupWorkingDirs?: string[];
  disbandedByAppId?: string;
  afterDisbanded?: () => void;
}): DismissResult {
  const { request, dataDir, deletionGuard, pending, ordinaryGroup } = args;
  try { deletionGuard.complete(); }
  catch (error) { logger.warn(`[dismiss] cannot finalize deletion tombstone: ${error}`); }
  args.afterDisbanded?.();
  try {
    clearPendingDismiss(dataDir, request.chatId);
  } catch (error) {
    // The chat is already gone. Keep the successful outcome truthful and leave
    // the stale record to expire rather than hiding the completed dismissal.
    logger.warn(`[dismiss] cannot clear retry context: ${error}`);
  }
  return {
    status: 'dismissed',
    workingDirs: pending.workingDirs,
    closedSessionCount: pending.closedSessionCount,
    ...(request.trustedHost ? { cleanupWorkingDirs: args.cleanupWorkingDirs ?? [] } : {}),
    ...(request.trustedHost && args.disbandedByAppId ? { disbandedByAppId: args.disbandedByAppId } : {}),
    ...(ordinaryGroup ? { ordinaryGroup } : {}),
  };
}

/** Recover an already-finished deletion before ordinary ownership is checked:
 * a dissolved chat can no longer prove Bot ownership, but its operation-owned
 * marker and authoritative read-back still prove the successful outcome. */
async function recoverDismissedGroup(args: DismissRequest): Promise<DismissResult | undefined> {
  const dataDir = args.dataDir ?? config.session.dataDir;
  const previousGuard = getChatDeletionGuardSync(dataDir, args.chatId);
  if (!previousGuard) return undefined;
  const pending = getPendingDismiss(dataDir, args.chatId);
  // A completed tombstone is permanent history, not a reason to send a second
  // receipt. Recover it only while a failed-disband journal still needs settling.
  if (previousGuard.phase === 'completed' && !pending) return undefined;
  const pendingContext = pending ?? {
    workingDirs: [], closedSessionCount: 0, createdAt: Date.now(), updatedAt: Date.now(),
  };
  if (previousGuard.phase === 'pending') {
    const gone = await probeChatGone(args.larkAppId, args.chatId);
    if (gone !== 'disbanded') {
      const retained = gone === 'bot_removed' || await probeChatRetained(args.larkAppId, args.chatId) === true;
      if (retained) return undefined;
      return {
        status: 'disband_failed', error: 'deletion_guard_unconfirmed',
        workingDirs: pendingContext.workingDirs, closedSessionCount: pendingContext.closedSessionCount,
        ...(args.trustedHost ? { cleanupWorkingDirs: [] } : {}),
      };
    }
  }
  const entry = getSessionGroup(args.chatId);
  return completeDismissal({
    request: args,
    dataDir,
    deletionGuard: previousGuard,
    pending: pendingContext,
    ordinaryGroup: entry ? undefined : true,
    cleanupWorkingDirs: [],
    afterDisbanded: entry ? () => removeSessionGroup(args.chatId) : undefined,
  });
}

export type ChatRetentionOutcome = 'retained' | 'disbanded' | 'unconfirmed';

/** Shared authoritative read-back for core completion and a private fallback
 *  after the group write failed. Bot removal is not group deletion; dissolution
 *  stays distinct, while every error/ambiguous state remains unconfirmed. */
export async function proveChatRetention(larkAppId: string, chatId: string): Promise<ChatRetentionOutcome> {
  const gone = await probeChatGone(larkAppId, chatId);
  if (gone === 'disbanded') return 'disbanded';
  if (gone === 'bot_removed') return 'retained';
  return await probeChatRetained(larkAppId, chatId) === true
    ? 'retained'
    : 'unconfirmed';
}

function retainedClosure(args: {
  request: DismissRequest;
  pending?: PendingDismissRecord;
  currentDirs: readonly string[];
  newlyClosed: number;
  ordinaryGroup?: true;
  /** The journal already includes currentDirs/newlyClosed. */
  pendingIncludesCurrent?: boolean;
}): DismissClosure & { ordinaryGroup?: true } {
  return {
    workingDirs: args.pendingIncludesCurrent
      ? [...(args.pending?.workingDirs ?? [])]
      : [...new Set([...(args.pending?.workingDirs ?? []), ...args.currentDirs])],
    closedSessionCount: (args.pending?.closedSessionCount ?? 0)
      + (args.pendingIncludesCurrent ? 0 : args.newlyClosed),
    ...(args.request.trustedHost ? { cleanupWorkingDirs: [...args.currentDirs] } : {}),
    ...(args.ordinaryGroup ? { ordinaryGroup: true } : {}),
  };
}

function retentionFailed(args: {
  request: DismissRequest;
  error: string;
  pending?: PendingDismissRecord;
  currentDirs?: readonly string[];
  newlyClosed?: number;
  ordinaryGroup?: true;
  pendingIncludesCurrent?: boolean;
}): DismissResult {
  return {
    status: 'retention_failed',
    error: args.error,
    ...retainedClosure({
      request: args.request,
      ...(args.pending ? { pending: args.pending } : {}),
      currentDirs: args.currentDirs ?? [],
      newlyClosed: args.newlyClosed ?? 0,
      ...(args.ordinaryGroup ? { ordinaryGroup: true } : {}),
      ...(args.pendingIncludesCurrent ? { pendingIncludesCurrent: true } : {}),
    }),
  };
}

/** A previous unknown disband must be reconciled before keep-chat can close
 * more sessions. A definite retained chat is safe to continue; a definite
 * disband becomes a tombstone for the normal dismissal recovery receipt. An
 * unconfirmed outcome keeps its fail-closed fence and is never a keep success. */
async function refuseUnrecoveredKeepChat(request: DismissRequest): Promise<DismissResult | undefined> {
  const dataDir = request.dataDir ?? config.session.dataDir;
  const guard = getChatDeletionGuardSync(dataDir, request.chatId);
  const pending = getPendingDismiss(dataDir, request.chatId);
  if (!guard && !pending) return undefined;
  if (guard?.phase === 'completed') {
    return retentionFailed({ request, error: 'chat_already_disbanded', ...(pending ? { pending } : {}) });
  }
  const outcome = await proveChatRetention(request.larkAppId, request.chatId);
  if (outcome === 'retained') return undefined;
  if (outcome === 'disbanded' && guard?.phase === 'pending') {
    try { guard.complete(); }
    catch {
      return retentionFailed({ request, error: 'deletion_guard_complete_failed', ...(pending ? { pending } : {}) });
    }
  }
  return retentionFailed({
    request,
    error: outcome === 'disbanded' ? 'chat_already_disbanded' : 'chat_retention_unconfirmed',
    ...(pending ? { pending } : {}),
  });
}

/** Commit the user-visible keep-chat outcome only after an authoritative
 * retained read-back. The current attempt is journaled before any post-close
 * failure can escape. A new temporary guard fences peer admissions across the
 * Lark await and is always aborted on an unconfirmed outcome; an older pending
 * guard keeps its fail-closed semantics until a retained outcome is proven. */
async function finishRetainedDismissal(args: {
  request: DismissRequest;
  currentDirs: string[];
  newlyClosed: number;
  ordinaryGroup?: true;
  inventorySettled: () => boolean;
}): Promise<DismissResult> {
  const { request, currentDirs, newlyClosed, ordinaryGroup } = args;
  const dataDir = request.dataDir ?? config.session.dataDir;
  let pending: PendingDismissRecord;
  try {
    // Ordinary groups no longer list these closed rows on retry. Merge before
    // inventory, Lark, guard and journal-failure returns so no closed count or
    // worktree cleanup offer can disappear between attempts.
    pending = mergePendingDismiss(dataDir, request.chatId, currentDirs, newlyClosed);
  } catch {
    return retentionFailed({
      request, error: 'pending_store_unavailable', currentDirs, newlyClosed,
      ...(ordinaryGroup ? { ordinaryGroup } : {}),
    });
  }
  const failed = (error: string) => retentionFailed({
    request, error, pending, currentDirs, newlyClosed, pendingIncludesCurrent: true,
    ...(ordinaryGroup ? { ordinaryGroup } : {}),
  });
  if (!args.inventorySettled()) return { status: 'changed' };

  const existingGuard = getChatDeletionGuardSync(dataDir, request.chatId);
  if (existingGuard?.phase === 'completed') return failed('chat_already_disbanded');
  let guard: ChatDeletionGuard;
  let temporaryGuard = false;
  if (existingGuard) {
    guard = existingGuard;
  } else {
    const acquired = acquireChatDeletionGuardSync(dataDir, request.chatId, args.inventorySettled);
    if (!acquired) return { status: 'changed' };
    guard = acquired;
    temporaryGuard = true;
  }
  const abandonTemporaryGuard = (): string | undefined => {
    if (!temporaryGuard) return undefined;
    try { guard.abort(); return undefined; }
    catch { return 'deletion_guard_abort_failed'; }
  };

  let outcome: ChatRetentionOutcome;
  try {
    outcome = await proveChatRetention(request.larkAppId, request.chatId);
  } catch {
    return failed(abandonTemporaryGuard() ?? 'chat_retention_unconfirmed');
  }
  // The shared fence blocks cooperating peer writes throughout the await. The
  // second check also catches non-cooperating fixtures and registration edits.
  if (!args.inventorySettled()) {
    const error = abandonTemporaryGuard();
    return error ? failed(error) : { status: 'changed' };
  }
  if (outcome === 'disbanded') {
    try { guard.complete(); }
    catch { return failed('deletion_guard_complete_failed'); }
    return failed('chat_already_disbanded');
  }
  if (outcome !== 'retained') {
    return failed(abandonTemporaryGuard() ?? 'chat_retention_unconfirmed');
  }
  try { guard.abort(); }
  catch { return failed('deletion_guard_abort_failed'); }
  try { (request.clearPending ?? clearPendingDismiss)(dataDir, request.chatId); }
  catch {
    // rename() may have committed before directory fsync failed. Only an empty
    // read-back proves that outcome; an existing or unreadable journal remains
    // a failure so a later retry can finish without losing the receipt context.
    try {
      if (getPendingDismiss(dataDir, request.chatId) !== undefined) {
        return failed('pending_store_unavailable');
      }
    } catch {
      return failed('pending_store_unavailable');
    }
  }
  return {
    status: 'closed',
    ...retainedClosure({
      request, pending, currentDirs, newlyClosed, pendingIncludesCurrent: true,
      ...(ordinaryGroup ? { ordinaryGroup } : {}),
    }),
  };
}

/** Persist the fully-closed context before disbanding, then merge every failed
 *  attempt into the eventual receipt. Keep-chat returns above after merging its
 *  current attempt into the same retry journal and clearing it only on success. */
async function finishDismissal(args: {
  request: DismissRequest;
  targets: ChatSession[];
  newlyClosed: number;
  ordinaryGroup?: true;
  ownership?: Extract<LocalBotOnlyChatProof, { ok: true }>;
  registrationUnchanged?: () => boolean;
  afterDisbanded?: () => void;
}): Promise<DismissResult> {
  const { request, targets, newlyClosed, ordinaryGroup } = args;
  const currentDirs = [...new Set(targets.map(workingDirOf).filter((dir): dir is string => !!dir))];
  const hostFields = request.trustedHost ? { cleanupWorkingDirs: currentDirs } : {};
  const inventorySettled = () => chatInventory(request.larkAppId, request.chatId, request.activeSessions).size === 0
    && (args.registrationUnchanged?.() ?? true);
  if (request.disbandChat === false) {
    return finishRetainedDismissal({
      request, currentDirs, newlyClosed, inventorySettled,
      ...(ordinaryGroup ? { ordinaryGroup } : {}),
    });
  }

  const dataDir = request.dataDir ?? config.session.dataDir;
  let pending: PendingDismissRecord = getPendingDismiss(dataDir, request.chatId) ?? {
    workingDirs: currentDirs,
    closedSessionCount: newlyClosed,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const failed = (error: string): DismissResult => ({
    status: 'disband_failed', error,
    workingDirs: pending.workingDirs, closedSessionCount: pending.closedSessionCount,
    ...hostFields, ...(ordinaryGroup ? { ordinaryGroup } : {}),
  });

  // An earlier invocation may have failed with an unknown Lark outcome. Only a
  // new explicit dismissal (already serialized by withDismissChatLock) may
  // recover that marker, after an authoritative read-back. Ordinary creators
  // still treat every pending/completed marker as a hard refusal.
  let deletionGuard: ChatDeletionGuard | undefined;
  let recoveredDisbanded: { ok: true; larkAppId?: string } | undefined;
  const previousGuard = getChatDeletionGuardSync(dataDir, request.chatId);
  if (previousGuard?.phase === 'completed') {
    deletionGuard = previousGuard;
    recoveredDisbanded = { ok: true };
  } else if (previousGuard) {
    const gone = await probeChatGone(request.larkAppId, request.chatId);
    if (gone === 'disbanded') {
      deletionGuard = previousGuard;
      recoveredDisbanded = { ok: true };
    } else {
      const retained = gone === 'bot_removed' || await probeChatRetained(request.larkAppId, request.chatId) === true;
      if (!retained) return failed('deletion_guard_unconfirmed');
      try { previousGuard.abort(); }
      catch (error) {
        logger.warn(`[dismiss] cannot take over stale deletion guard: ${error}`);
        return failed('deletion_guard_abort_failed');
      }
    }
  }

  if (deletionGuard && recoveredDisbanded) {
    return completeDismissal({
      request, dataDir, deletionGuard, pending, ordinaryGroup,
      cleanupWorkingDirs: currentDirs,
      afterDisbanded: args.afterDisbanded,
    });
  }

  // The durable marker, not a repeated inventory read, closes the async window
  // through pending writes, membership revalidation and peer disband fallback.
  // Any creator that committed before this fence is visible to inventorySettled;
  // later create/resume/transfer writes fail at the session-store boundary.
  if (!deletionGuard && !recoveredDisbanded) {
    deletionGuard = acquireChatDeletionGuardSync(dataDir, request.chatId, inventorySettled);
    if (!deletionGuard) return { status: 'changed' };
  }
  if (!deletionGuard) return { status: 'unavailable' };
  const abortGuard = (): boolean => {
    try { deletionGuard.abort(); return true; }
    catch (error) {
      logger.warn(`[dismiss] cannot release deletion guard: ${error}`);
      return false;
    }
  };

  try {
    pending = mergePendingDismiss(dataDir, request.chatId, currentDirs, newlyClosed);
  } catch (error) {
    logger.warn(`[dismiss] cannot persist retry context: ${error}`);
    const released = abortGuard();
    return {
      status: 'disband_failed', error: released ? 'pending_store_unavailable' : 'deletion_guard_abort_failed',
      workingDirs: currentDirs, closedSessionCount: newlyClosed,
      ...hostFields, ...(ordinaryGroup ? { ordinaryGroup } : {}),
    };
  }

  let ownership = args.ownership;
  if (ownership?.multiBot) {
    const fresh = await proveLocalBotOnlyChat(request.larkAppId, request.chatId);
    if (!fresh.ok) {
      const released = abortGuard();
      return failed(released ? fresh.reason : 'deletion_guard_abort_failed');
    }
    ownership = fresh;
  }
  let disbanded: { ok: true; larkAppId?: string } | { ok: false; error: string } = await disbandWithLocalPeers(
    request.larkAppId,
    request.chatId,
    ordinaryGroup ? ownership?.onlinePeers ?? [] : [],
  );
  if (!disbanded.ok) {
    logger.warn(`[dismiss] group deletion failed: ${disbanded.error}`);
    // A missing/negative ACK is not proof that the group survived. Preserve the
    // marker on an unknown outcome; reopen admissions only on positive read-back
    // that the chat was retained (or this Bot was merely removed from it).
    const gone = await probeChatGone(request.larkAppId, request.chatId);
    if (gone === 'disbanded') {
      disbanded = { ok: true };
    } else {
      const retained = gone === 'bot_removed' || await probeChatRetained(request.larkAppId, request.chatId) === true;
      if (retained) {
        const released = abortGuard();
        return failed(released ? disbanded.error : 'deletion_guard_abort_failed');
      }
      return failed(disbanded.error);
    }
  }
  return completeDismissal({
    request,
    dataDir,
    deletionGuard,
    pending,
    ordinaryGroup,
    cleanupWorkingDirs: currentDirs,
    disbandedByAppId: disbanded.ok ? disbanded.larkAppId : undefined,
    afterDisbanded: args.afterDisbanded,
  });
}

/**
 * A group without session-group registration, from any topic in it. Feishu
 * cannot dry-run a disband, so nothing is touched unless this bot provably
 * owns the group.
 */
async function dismissOrdinaryGroup(args: DismissRequest): Promise<DismissResult> {
  if (args.chatType === 'p2p') return { status: 'unsupported' };
  const ownership = await proveLocalBotOnlyChat(args.larkAppId, args.chatId);
  if (!ownership.ok) {
    if (ownership.reason === 'multi_bot_unverified') {
      const targets = [...chatInventory(args.larkAppId, args.chatId, args.activeSessions).values()];
      const blocked = inventoryBlocker(args.larkAppId, targets);
      if (blocked?.status === 'peer_offline') return blocked;
    }
    return { status: 'no_permission' };
  }
  const targets = [...chatInventory(args.larkAppId, args.chatId, args.activeSessions).values()];
  const blocked = inventoryBlocker(args.larkAppId, targets);
  if (blocked) return blocked;
  const states = confirmationStates([
    args.larkAppId, args.chatId, args.trustedHost ? 'trusted_host' : args.senderId,
    targets.map(s => keyOf(s.larkAppId, s.session.sessionId)).sort(),
  ]);
  const state = args.disbandChat === false ? states.keepChatState : states.disbandState;
  if (!args.trustedHost && args.confirmedState !== state) {
    return {
      status: 'confirm',
      state,
      ...states,
      sessions: targets.map(s => ({ larkAppId: s.larkAppId, session: s.session, resident: false })),
      ordinaryGroup: true,
    };
  }
  const closeOutcome = await closeAll(args.larkAppId, targets, args.botName, args.cardVisibility);
  if (closeOutcome.failure) return closeOutcome.failure;
  return await withHistoricalClosedCleanup(args, new Set(targets.map(s => keyOf(s.larkAppId, s.session.sessionId))), finishDismissal({
    request: args,
    targets,
    newlyClosed: closeOutcome.newlyClosed,
    ordinaryGroup: true,
    ownership,
  }));
}

/**
 * Validate the current group and explicit confirmation, close every local
 * bot's session in it, and only then disband it. The caller authenticates the
 * human operator first. The bot mutation gate prevents same-bot
 * admission/resume during this sequence; the cross-daemon deletion fence
 * prevents peer admissions from the final inventory check through disband.
 */
export async function dismissSessionGroup(args: DismissRequest): Promise<DismissResult> {
  try {
    return await withDismissChatLock(args.dataDir ?? config.session.dataDir, args.chatId, async () => {
      if (args.disbandChat === false) {
        const refused = await refuseUnrecoveredKeepChat(args);
        if (refused) return refused;
      } else {
        const recovered = await recoverDismissedGroup(args);
        if (recovered) {
          if (recovered.status === 'dismissed') await cleanupHistoricalClosedSessions(args, new Set());
          return recovered;
        }
      }
      return withBotTurnMutation(args.larkAppId, async (): Promise<DismissResult> => {
      const entry = getSessionGroup(args.chatId);
      if (!entry) return await dismissOrdinaryGroup(args);
      if (args.rootId !== args.chatId) return { status: 'unsupported' };
      if (!args.trustedHost && entry.ownerOpenId !== args.senderId) return { status: 'owner_only' };
      const live = [...args.activeSessions.values()].find(ds =>
        ds.larkAppId === args.larkAppId && ds.session.sessionId === entry.lastSessionId);
      const session = listSessionsStrict().find(s => s.sessionId === entry.lastSessionId);
      if (!session || session.chatId !== args.chatId || session.scope !== 'chat'
        || isSharedAdoptPersistedSession(session) || (session.larkAppId && session.larkAppId !== args.larkAppId)
        || (session.status !== 'active' && session.status !== 'closed')
        || (live && (live.chatId !== args.chatId || live.scope !== 'chat' || isSharedAdoptSession(live)))) {
        return { status: 'unsupported' };
      }
      const residentKey = keyOf(args.larkAppId, session.sessionId);
      const inventory = chatInventory(args.larkAppId, args.chatId, args.activeSessions);
      const others = [...inventory.entries()].filter(([key]) => key !== residentKey).map(([, s]) => s);
      const blocked = inventoryBlocker(args.larkAppId, others);
      if (blocked) return blocked;

      const states = confirmationStates([
        args.larkAppId, args.chatId, args.trustedHost ? 'trusted_host' : args.senderId, session.sessionId,
        session.createdAt, session.status, session.closedAt, live?.spawnedAt,
        // A session that appears after the card was shown must be confirmed again.
        others.map(s => keyOf(s.larkAppId, s.session.sessionId)).sort(),
      ]);
      const state = args.disbandChat === false ? states.keepChatState : states.disbandState;
      if (!args.trustedHost && args.confirmedState !== state) {
        const residentRow = inventory.get(residentKey);
        return {
          status: 'confirm',
          state,
          ...states,
          sessions: [
            ...(residentRow ? [{ larkAppId: args.larkAppId, session: residentRow.session, resident: true }] : []),
            ...others.map(s => ({ larkAppId: s.larkAppId, session: s.session, resident: false })),
          ],
        };
      }

      // Co-resident sessions first: if any refuses, the group's own session stays up.
      const othersOutcome = await closeAll(args.larkAppId, others, args.botName, args.cardVisibility);
      if (othersOutcome.failure) return othersOutcome.failure;

      const closed = await closeOwnSession(session.sessionId, args.cardVisibility);
      if (!closed.ok) return { status: 'close_failed', detail: [closed.error, closed.taskId].filter(Boolean).join(' · ') };
      if (!closed.known) return { status: 'close_failed' };
      if (closed.outcome !== 'closed') return { status: 'residual', detail: describeCloseResidual(closed.residual) };
      return await withHistoricalClosedCleanup(args, new Set(inventory.keys()), finishDismissal({
        request: args,
        targets: [
          { larkAppId: args.larkAppId, session, live },
          ...others,
        ],
        newlyClosed: othersOutcome.newlyClosed + (closed.alreadyClosed ? 0 : 1),
        registrationUnchanged: () => {
          const current = getSessionGroup(args.chatId);
          return !!current && current.lastSessionId === session.sessionId
            && current.ownerOpenId === (args.trustedHost ? entry.ownerOpenId : args.senderId);
        },
        afterDisbanded: () => removeSessionGroup(args.chatId),
      }));
    });
    });
  } catch (err) {
    logger.warn(`[dismiss] group preserved or deletion unconfirmed: ${err}`);
    return { status: 'unavailable' };
  }
}

/**
 * The chat was disbanded or this bot was removed from it: close this bot's
 * sessions there as /close does (resumable, worktrees kept). Nothing is posted
 * to the chat, and peers close their own sessions on their own event. Sessions
 * that answer as the owner in a group without the Bot survive its removal.
 */
export async function closeSessionsInGoneChat(args: {
  larkAppId: string;
  chatId: string;
  reason: 'disbanded' | 'bot_removed';
  activeSessions: ReadonlyMap<string, DaemonSession>;
}): Promise<void> {
  const tag = `[chat-gone] ${args.reason} chat=${args.chatId.slice(0, 12)}`;
  if (coordinationModeIsPrimary()) {
    logger.warn(`${tag}: durable primary keeps its sessions; close them through the primary control path`);
    return;
  }
  // A substitute session of a group without the Bot reads and answers as the
  // owner. User-token polling may have opened it just now, for the same removal.
  const outlivesBot = (session: Session, pending?: DaemonSession['pendingSubstituteTrigger']): boolean =>
    args.reason === 'bot_removed' && isNativeGroupSubstituteSession(session, pending);
  try {
    await withDismissChatLock(config.session.dataDir, args.chatId, async () =>
      withBotTurnMutation(args.larkAppId, async () => {
      const own = new Set<string>();
      const stored = listSessionsStrict();
      // Collect native identity before selecting anything to close. A live
      // opening may carry the only evidence for its already-stored row.
      const preserved = new Set<string>();
      for (const s of stored) {
        if (s.chatId === args.chatId && s.status === 'active' && (s.larkAppId ?? args.larkAppId) === args.larkAppId
            && outlivesBot(s)) preserved.add(s.sessionId);
      }
      for (const ds of args.activeSessions.values()) {
        if (ds.larkAppId === args.larkAppId && ds.chatId === args.chatId
            && outlivesBot(ds.session, ds.pendingSubstituteTrigger)) preserved.add(ds.session.sessionId);
      }
      for (const s of stored) {
        if (s.chatId === args.chatId && s.status === 'active' && (s.larkAppId ?? args.larkAppId) === args.larkAppId
            && !preserved.has(s.sessionId)) own.add(s.sessionId);
      }
      for (const ds of args.activeSessions.values()) {
        if (ds.larkAppId === args.larkAppId && ds.chatId === args.chatId
            && !preserved.has(ds.session.sessionId)) own.add(ds.session.sessionId);
      }
      for (const id of own) {
        try {
          // 'private' skips patching the closed card into a chat that can no longer take it.
          const closed = await closeSession(id, { cardVisibility: 'private', awaitWorkerExit: false });
          if (!closed.ok) logger.warn(`${tag}: session ${id.slice(0, 8)} close refused: ${closed.error}`);
          else if (closed.outcome !== 'closed') logger.warn(`${tag}: session ${id.slice(0, 8)} closed with residual: ${describeCloseResidual(closed.residual)}`);
          else logger.info(`${tag}: closed session ${id.slice(0, 8)}`);
        } catch (err) {
          logger.warn(`${tag}: session ${id.slice(0, 8)} close failed: ${err}`);
        }
      }
      if (getSessionGroup(args.chatId)) removeSessionGroup(args.chatId);
      if (args.reason === 'disbanded') {
        try { clearPendingDismiss(config.session.dataDir, args.chatId); }
        catch (error) { logger.warn(`${tag}: cannot clear dismiss retry context: ${error}`); }
      }
    }));
  } catch (err) {
    logger.warn(`${tag}: sessions not closed: ${err}`);
  }
}

/** Events missed while this daemon was offline: close sessions in chats that are gone. */
export async function closeSessionsInGoneChatsOnStartup(args: {
  larkAppId: string;
  activeSessions: ReadonlyMap<string, DaemonSession>;
}): Promise<void> {
  if (coordinationModeIsPrimary()) return;
  const chats = new Set<string>();
  try {
    for (const s of listSessionsStrict()) {
      if (s.status === 'active' && s.chatType !== 'p2p' && (s.larkAppId ?? args.larkAppId) === args.larkAppId) chats.add(s.chatId);
    }
  } catch (err) {
    logger.warn(`[chat-gone] startup check skipped: ${err}`);
    return;
  }
  for (const ds of args.activeSessions.values()) {
    if (ds.larkAppId === args.larkAppId && ds.chatType !== 'p2p') chats.add(ds.chatId);
  }
  for (const chatId of chats) {
    // Doc-comment, HTTP and headless sessions carry synthetic chat ids that Feishu can only reject.
    if (!chatId.startsWith('oc_')) continue;
    const reason = await probeChatGone(args.larkAppId, chatId);
    if (reason) await closeSessionsInGoneChat({ larkAppId: args.larkAppId, chatId, reason, activeSessions: args.activeSessions });
  }
}
