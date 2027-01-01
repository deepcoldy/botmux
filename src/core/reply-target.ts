import { durableImRepliesEnabled } from '../bot-registry.js';
import type { DaemonSession } from './types.js';
import type { CodexAppDeliverySink, FrozenSessionReplyContext, FrozenSessionReplyTarget, LarkMention, ReplyTargetEntry, ReplyTargetsPrunedRecord, Session, TurnParticipant } from '../types.js';
import { clearStreamingCardPostSlots } from './streaming-card-post-slot.js';

/** Merge participants by open_id, keeping the richest label (a later entry can
 *  fill a missing name / promote isBot). Order-stable on first appearance so a
 *  candidate list reads in arrival order. */
export function dedupeParticipants(list: TurnParticipant[]): TurnParticipant[] {
  const byId = new Map<string, TurnParticipant>();
  for (const p of list) {
    if (!p?.openId) continue;
    const prev = byId.get(p.openId);
    if (!prev) { byId.set(p.openId, { openId: p.openId, ...(p.name ? { name: p.name } : {}), ...(p.isBot !== undefined ? { isBot: p.isBot } : {}) }); continue; }
    if (!prev.name && p.name) prev.name = p.name;
    if (prev.isBot === undefined && p.isBot !== undefined) prev.isBot = p.isBot;
    if (p.isBot === true) prev.isBot = true; // a bot signal from any message wins
  }
  return [...byId.values()];
}

/** Pure core of a message's turn-window contribution (daemon wraps it with live
 *  deps). Its sender plus everyone it @-mentioned, excluding the answering bot
 *  (by `selfOpenId` OR `selfAppId` — a self @ often arrives in app_id form, so
 *  open_id alone would miss it and wrongly mark a plain 1v1 incomplete).
 *  `participants` holds ONLY executable receiver-scoped open_id candidates (so
 *  `botmux send` can hand them back as `--mention <open_id>`), each labelled bot
 *  (`isMentionBot` proves a known peer, or sender is a platform-stamped bot) /
 *  unknown (NOT provably human — `isMentionBot=false` does not prove a person; a
 *  third-party bot isn't in the cross-ref). Returns `incomplete: true` when a
 *  real, NON-self @-mention could not be reduced to a usable open_id (app_id /
 *  user_id / union_id form — parser leaves `openId` undefined): that counterpart
 *  is NOT listed as a candidate but forces the window ambiguous so the gate
 *  demands an explicit decision rather than risk a wrong single-target @. Sender
 *  name is best-effort — omitted when unknown. */
export function buildTurnParticipantsFrom(
  sender: { openId?: string; isBot?: boolean; name?: string },
  mentions: LarkMention[] | undefined,
  selfOpenId: string | undefined,
  isMentionBot: (openId: string) => boolean,
  selfAppId?: string,
): { participants: TurnParticipant[]; incomplete: boolean } {
  const out: TurnParticipant[] = [];
  let incomplete = false;
  // A candidate open_id must be a real receiver-scoped user/bot id (`ou_`).
  // Pseudo-ids like `all` (structured `{open_id:'all'}` OR post inline
  // `user_id:'all'`) and any non-`ou_` shape are NOT executable `--mention`
  // targets — never list them; mark the window incomplete instead. One check
  // here covers BOTH the text (structured mentions) and post-at lanes.
  const isExecutableOpenId = (id: string | undefined): id is string => !!id && id.startsWith('ou_');
  if (isExecutableOpenId(sender.openId)) {
    if (sender.openId !== selfOpenId) {
      out.push({
        openId: sender.openId,
        ...(sender.name ? { name: sender.name } : {}),
        ...(sender.isBot !== undefined ? { isBot: sender.isBot } : {}),
      });
    }
  } else {
    // A real inbound message whose sender has no executable open_id (e.g. an
    // app_id-only bot sender routed via realtime/message-listener). The sender
    // is never the answering bot, so it is an unaccountable counterpart.
    incomplete = true;
  }
  for (const m of mentions ?? []) {
    // The answering bot itself — matched by open_id OR app_id (a self @ frequently
    // arrives as an app_id-form mention with no open_id).
    if (m.openId && m.openId === selfOpenId) continue;
    if (selfAppId && m.appId === selfAppId) continue;
    if (!isExecutableOpenId(m.openId)) {
      // A NON-self @ we can't reduce to a `--mention <open_id>` candidate: an
      // app_id / user_id / union_id-form @ (openId undefined), `all`, or any
      // other pseudo-id. Don't fake it into the candidate list; mark the window
      // incomplete so the gate fails toward an explicit decision.
      incomplete = true;
      continue;
    }
    out.push({
      openId: m.openId,
      ...(m.name ? { name: m.name } : {}),
      ...(isMentionBot(m.openId) ? { isBot: true } : {}),
    });
  }
  return { participants: out, incomplete };
}

export type SessionReplyTarget =
  | { mode: 'plain'; chatId: string }
  | { mode: 'thread'; rootMessageId: string; chatId?: string }
  | { mode: 'quote'; rootMessageId: string; chatId?: string };

/** Stable key for one visible Lark destination. Keep the reply mode in the key:
 * a quoted top-level reply and a reply inside that message's thread share the
 * same message id but are different visible surfaces. */
export function replyTargetKey(target: FrozenSessionReplyTarget): string {
  return target.mode === 'plain'
    ? `plain:${target.chatId}`
    : `${target.mode}:${target.rootMessageId}`;
}

/** Lark chat ids (`oc_…`) are never a valid reply/thread root. Chat-scope
 * card buttons carry the chat id as their `root_id`; letting one through as a
 * reply root freezes `{ mode: 'thread', rootMessageId: oc_… }` and every later
 * rootless post fails with 230001 (invalid message_id). Treat it as "no root". */
function isLarkChatId(id: string | undefined): id is string {
  return !!id && id.startsWith('oc_');
}

/** Freeze the visible Lark destination for one inbound turn before any
 * lifecycle mutation can replace or remove its session. `replyRootId` is
 * supplied only for a real chat-scope thread fold-back; quote-only turns keep
 * the same root but use ordinary reply semantics instead of reply_in_thread. */
export function resolveInboundReplyTarget(args: {
  scope: 'chat' | 'thread';
  chatId: string;
  threadRootId: string;
  replyRootId?: string;
  quoteOnly?: boolean;
}): SessionReplyTarget {
  if (args.scope === 'chat') {
    if (args.replyRootId && !isLarkChatId(args.replyRootId)) {
      return args.quoteOnly
        ? { mode: 'quote', rootMessageId: args.replyRootId }
        : { mode: 'thread', rootMessageId: args.replyRootId };
    }
    return { mode: 'plain', chatId: args.chatId };
  }
  return { mode: 'thread', rootMessageId: args.threadRootId };
}

/** Bound on `Session.replyTargets`: long-lived sessions could otherwise grow
 * without limit. An evicted turn may use a legacy slot only when its turnId
 * still matches exactly; it never borrows a later turn's sender. */
export const REPLY_TARGETS_MAX = 32;

/** Bound on the durable per-turn admission map. It only needs to outlive the
 *  replyTargets eviction window for late terminal receipts; a few hundred small
 *  entries are negligible. */
const EVICTED_ADMISSIONS_MAX = 512;

export type PrunedThroughField = string | ReplyTargetsPrunedRecord | undefined;

/** Milliseconds of the high-water mark (`through`) for participant-window logic.
 *  Accepts the legacy plain-ISO field and the structured prune record. */
export function parsePrunedThroughMs(field: PrunedThroughField): number {
  if (!field) return NaN;
  if (typeof field === 'string') return Date.parse(field);
  return Date.parse(field.through);
}

/** Exact admission time of a specific turn from a structured prune record. */
export function prunedEvictedAdmittedAtMs(field: PrunedThroughField, turnId: string): number | undefined {
  if (!field || typeof field === 'string') return undefined;
  const iso = field.evictedAt?.[turnId];
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Keep only the newest `max` admission entries (ISO timestamps sort lexically). */
function capEvictedAdmissions(evictedAt: Record<string, string>, max: number): Record<string, string> {
  const entries = Object.entries(evictedAt);
  if (entries.length <= max) return evictedAt;
  entries.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return Object.fromEntries(entries.slice(-max));
}

/** Prune `targets` down to REPLY_TARGETS_MAX oldest-first, IN PLACE, and return
 *  the structured prune result: `through` is the new high-water mark = max
 *  (previous watermark, latest evicted `updatedAt`), while `evictedAt` preserves
 *  the exact admission time of the batch's evicted turns. Both replyTargets
 *  writers (beginReplyTargetTurn + trigger-final-suppression's
 *  inheritTriggerReplyAnchor) route eviction through
 *  {@link commitReplyTargetPrune} so the ISO watermark stays a plain string for
 *  older readers and the evicted admissions accumulate in a separate field.
 *
 *  `pinnedTurnIds` lists turns whose routing record a LIVE built-in CronCreate
 *  task (or a running background task) still reports into (see
 *  {@link replyTargetPinnedTurnIds}): those entries are exempt from eviction even
 *  past REPLY_TARGETS_MAX, otherwise a task created in topic A loses its
 *  replyTargets record after 32 newer turns and its next scheduled fire falls
 *  back to the group top level — no restart required. */
export function pruneReplyTargets(
  targets: Record<string, ReplyTargetEntry>,
  prevPrunedThrough: string | undefined,
  pinnedTurnIds: ReadonlySet<string> = EMPTY_PINNED_SET,
): ReplyTargetsPrunedRecord | undefined {
  const keys = Object.keys(targets);
  if (keys.length <= REPLY_TARGETS_MAX) return undefined;
  // Pinned entries survive regardless of the bound; only unpinned records are
  // eviction candidates and they are merely brought DOWN to REPLY_TARGETS_MAX
  // (pinned ones are extra slots, so a session with P live cron tasks may hold
  // up to 32 + P records).
  const unpinned = keys
    .filter(k => !pinnedTurnIds.has(k))
    .sort((a, b) => (targets[a].updatedAt < targets[b].updatedAt ? -1 : 1));
  const overflow = unpinned.length - REPLY_TARGETS_MAX;
  const evict = overflow > 0 ? unpinned.slice(0, overflow) : [];
  if (evict.length === 0) return undefined;
  let through: string | undefined = prevPrunedThrough;
  const evictedAt: Record<string, string> = {};
  for (const k of evict) {
    const ts = targets[k].updatedAt;
    if (ts) {
      // Preserve the exact admission time so a late terminal receipt can bound
      // its same-position final even after this entry is gone from replyTargets.
      evictedAt[k] = ts;
      if (!through || through < ts) through = ts;
    }
    delete targets[k];
  }
  return { through: through ?? '', evictedAt: capEvictedAdmissions(evictedAt, EVICTED_ADMISSIONS_MAX) };
}

/** Merge older accumulated admissions with the just-evicted batch. The current
 *  batch is the set a late terminal receipt is most likely to still need, so it
 *  is retained in full first; history fills only the remaining slots (newest
 *  first). Trimming purely by timestamp could drop a freshly evicted old turn. */
function mergeEvictedAdmissions(
  history: Record<string, string>,
  batch: Record<string, string>,
  max: number,
): Record<string, string> {
  const batchKeys = Object.keys(batch);
  if (batchKeys.length >= max) return capEvictedAdmissions(batch, max);
  const historyBudget = max - batchKeys.length;
  const historyEntries = Object.entries(history)
    .filter(([key]) => !(key in batch))
    .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const keptHistory = Object.fromEntries(historyEntries.slice(-historyBudget));
  return { ...keptHistory, ...batch };
}

/** Migrate the brief R3 interim shape (an object stored in the watermark field)
 *  back to the plain ISO string + separate evicted-at map. Runs on every commit,
 *  even when nothing is newly evicted, so an upgraded session self-heals. */
function normalizeLegacyPruneField(
  session: Pick<Session, 'replyTargetsPrunedThrough' | 'replyTargetsEvictedAt'>,
): void {
  const current = session.replyTargetsPrunedThrough as unknown;
  if (!current || typeof current === 'string') return;
  const record = current as ReplyTargetsPrunedRecord;
  if (typeof record.through === 'string') session.replyTargetsPrunedThrough = record.through;
  if (record.evictedAt && Object.keys(record.evictedAt).length > 0) {
    session.replyTargetsEvictedAt = {
      ...(session.replyTargetsEvictedAt ?? {}),
      ...record.evictedAt,
    };
  }
}

/** Apply a prune to a persisted session: keep `replyTargetsPrunedThrough` as the
 *  original ISO high-water string (old daemon/CLI readers keep parsing it) and
 *  accumulate exact evicted admissions in the separate, new optional field. */
export function commitReplyTargetPrune(
  session: Pick<Session, 'replyTargetsPrunedThrough' | 'replyTargetsEvictedAt'>,
  targets: Record<string, ReplyTargetEntry>,
  pinnedTurnIds: ReadonlySet<string> = EMPTY_PINNED_SET,
): void {
  normalizeLegacyPruneField(session);
  const pruned = pruneReplyTargets(
    targets,
    session.replyTargetsPrunedThrough as string | undefined,
    pinnedTurnIds,
  );
  if (pruned) {
    if (pruned.through) session.replyTargetsPrunedThrough = pruned.through;
    session.replyTargetsEvictedAt = mergeEvictedAdmissions(
      session.replyTargetsEvictedAt ?? {},
      pruned.evictedAt ?? {},
      EVICTED_ADMISSIONS_MAX,
    );
  } else if (session.replyTargetsEvictedAt) {
    // No new eviction this call, but normalization may have migrated history;
    // keep the accumulated map bounded.
    session.replyTargetsEvictedAt = capEvictedAdmissions(
      session.replyTargetsEvictedAt, EVICTED_ADMISSIONS_MAX,
    );
  }
}

const EMPTY_PINNED_SET: ReadonlySet<string> = new Set();

/** Mirrors the worker's built-in CronCreate task → create-time Lark turnId
 *  map on the DAEMON side, persisted with the session. The worker knows which
 *  topic each task reports into only as a turnId; the daemon owns the
 *  turnId → visible-target resolution via `replyTargets`. A task with
 *  turnId null was created from a local-terminal turn (nothing to pin). */
export interface CronTaskReplyAnchor {
  turnId: string | null;
  createdAtMs: number;
}

/** Same bound as the worker's durable anchor store. CronCreate jobs expire
 *  after 7 days; oldest entries shed first. */
export const CRON_TASK_ANCHORS_MAX = 64;

/** The set of replyTargets turnIds currently referenced by a LIVE cron task.
 *  Pruning must not evict these or a later scheduled fire loses its topic. */
export function cronPinnedTurnIds(
  anchors: Record<string, CronTaskReplyAnchor> | undefined,
): Set<string> {
  const pinned = new Set<string>();
  if (!anchors) return pinned;
  for (const rec of Object.values(anchors)) {
    if (rec && typeof rec.turnId === 'string' && rec.turnId) pinned.add(rec.turnId);
  }
  return pinned;
}

/** Bound on {@link DaemonSession.backgroundTaskPinnedTurnIds}, newest kept: the
 *  worker reports only running tasks, so this caps a misbehaving snapshot,
 *  not a real session. Same order of magnitude as CRON_TASK_ANCHORS_MAX. */
export const BACKGROUND_TASK_PINS_MAX = 64;

/** Validate and bound a worker `background_task_pins_sync` snapshot. Returns
 *  undefined when nothing is pinned (the field is then cleared). */
export function normalizeBackgroundTaskPins(turnIds: unknown): string[] | undefined {
  if (!Array.isArray(turnIds)) return undefined;
  const ids = [...new Set(turnIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  const bounded = ids.length > BACKGROUND_TASK_PINS_MAX ? ids.slice(ids.length - BACKGROUND_TASK_PINS_MAX) : ids;
  return bounded.length > 0 ? bounded : undefined;
}

/** Every replyTargets turnId that eviction must keep: the create-time topic
 *  of each live CronCreate task, plus the launching turn of each background
 *  task the current worker still reports as running. All three replyTargets
 *  writers prune through this set. */
export function replyTargetPinnedTurnIds(
  ds: Pick<
    DaemonSession,
    'session' | 'backgroundTaskPinnedTurnIds' | 'acceptedInputTurns' | 'settledInputTurns'
  > & {
    managedTurnOrigin?: { turnId?: string };
    pendingAckReactions?: DaemonSession['pendingAckReactions'];
  },
): Set<string> {
  const pinned = cronPinnedTurnIds(ds.session.cronTaskReplyAnchors);
  for (const turnId of Object.keys(ds.session.scheduledWaitTurns ?? {})) pinned.add(turnId);
  for (const turnId of ds.backgroundTaskPinnedTurnIds ?? []) pinned.add(turnId);
  // Live and just-settled input turns can still be asked for their destination
  // by `thinking_superseded` / terminal settlement. Keep their routing records
  // past the 32/256 count windows so destination checks never mistake a pruned
  // topic anchor for a target-less chat-default trigger. Map keys are
  // `turnId\0dispatchAttempt`; accepted entries also carry `.turnId`.
  for (const entry of ds.acceptedInputTurns?.values() ?? []) {
    if (entry?.turnId) pinned.add(entry.turnId);
  }
  for (const key of ds.settledInputTurns?.keys() ?? []) {
    pinned.add(key.split('\0', 1)[0]!);
  }
  for (const ack of ds.pendingAckReactions ?? []) pinned.add(ack.turnId ?? ack.messageId);
  for (const [turnId, entry] of Object.entries(ds.session.replyTargets ?? {})) {
    // An unsettled owner-DM close receipt is a live write, not history. ACK
    // cleanup removes it from this pin set on the next ordinary prune.
    if (entry.ownerDmCardSettlement) pinned.add(turnId);
  }
  if (ds.managedTurnOrigin?.turnId) pinned.add(ds.managedTurnOrigin.turnId);
  return pinned;
}

/** Apply a worker full-snapshot sync of its task→turnId map. The worker is the
 *  authority: tasks absent from its snapshot have been shed there too. A
 *  task already known keeps its original createdAtMs so FIFO eviction order is
 *  stable across re-attaches; new tasks stamp `nowMs`. Returns the next record
 *  (bounded oldest-first) plus the distinct pinned-turn set for callers that
 *  need to re-run prune with the new exemptions. */
export function reconcileCronTaskReplyAnchors(
  current: Record<string, CronTaskReplyAnchor> | undefined,
  incoming: ReadonlyArray<{ taskId: string; turnId: string | null }>,
  nowMs = Date.now(),
): { anchors: Record<string, CronTaskReplyAnchor>; pinned: Set<string> } {
  const merged: Record<string, CronTaskReplyAnchor> = {};
  for (const { taskId, turnId } of incoming) {
    if (!taskId) continue;
    merged[taskId] = {
      turnId,
      createdAtMs: current?.[taskId]?.createdAtMs ?? nowMs,
    };
  }
  const ordered = Object.entries(merged)
    .sort((a, b) => a[1].createdAtMs - b[1].createdAtMs);
  const bounded = ordered.length > CRON_TASK_ANCHORS_MAX
    ? ordered.slice(ordered.length - CRON_TASK_ANCHORS_MAX)
    : ordered;
  const anchors = Object.fromEntries(bounded);
  return { anchors, pinned: cronPinnedTurnIds(anchors) };
}


export interface TurnReplyTarget extends Omit<ReplyTargetEntry, 'updatedAt'> {
  turnId: string;
  updatedAt?: string;
}

/** Whether `turnId`'s per-turn registry entry may authenticate schedule /
 * workflow mutations as a human caller. Shared by the daemon
 * (scheduleCallerForTurn) and the CLI-side provenance resolver so both enforce
 * ONE rule:
 * - `om_` turns are real Lark messages — the daemon writes their entry at turn
 *   begin with the real sender;
 * - `join_<uuid>` is the daemon-minted auto-start-on-join first turn — its
 *   entry is written at session birth with the operator who added the bot;
 * - recovery-minted continuations are excluded STRUCTURALLY, never by prefix:
 *   ordinary auto-recovery clones the original entry under a new turn id
 *   (ordinaryTurnRecovery.currentTurnId ≠ logicalTurnId), failed-turn recovery
 *   re-dispatches as failedTurnRecovery.turnId, and readonly task continuation
 *   clones the same way (readonlyTaskContinuation.currentTurnId ≠
 *   logicalTurnId). A copied identity is not a new human request —
 *   user-triggered retry included (fail-closed until a maintainer decides
 *   explicit retry should re-authenticate). The `!== logicalTurnId` half is
 *   load-bearing in all three: an ARMED-but-not-yet-continued recovery state
 *   keeps logicalTurnId === currentTurnId on the live turn;
 * - every other synthetic mint (trg_, bmx-*, …) is refused here regardless of
 *   what its registry entry carries. */
/** Whether `turnId` names a turn a human message opened (`om_…` inbound
 *  message, `join_…` auto-start join). Every synthetic turn — `schedule:…`,
 *  `trg_…`, `board:…`, `workflow-event:…` — has no human behind it. */
export function isHumanInboundTurnId(turnId: string | undefined): boolean {
  return typeof turnId === 'string' && (turnId.startsWith('om_') || turnId.startsWith('join_') || /^[1-9]\d{0,31}$/.test(turnId));
}

export function registryTurnMayAuthenticateHuman(
  s: {
    ordinaryTurnRecovery?: { logicalTurnId: string; currentTurnId: string };
    failedTurnRecovery?: { turnId: string };
    readonlyTaskContinuation?: { logicalTurnId: string; currentTurnId: string };
    replyTargets?: Record<string, { crossChatOrigin?: unknown; senderOpenId?: string }>;
    turnReplyContexts?: Record<string, { crossChatOrigin?: unknown; target?: unknown }>;
  },
  turnId: string,
): boolean {
  if (s.replyTargets?.[turnId]?.crossChatOrigin || s.turnReplyContexts?.[turnId]?.crossChatOrigin) return false;
  return turnIdIsFreshHumanInbound(s, turnId);
}

/** The recovery / synthetic-id half of registryTurnMayAuthenticateHuman, shared
 *  with the cross-chat opt-in below so both paths exclude the same clones. */
function turnIdIsFreshHumanInbound(
  s: {
    ordinaryTurnRecovery?: { logicalTurnId: string; currentTurnId: string };
    failedTurnRecovery?: { turnId: string };
    readonlyTaskContinuation?: { logicalTurnId: string; currentTurnId: string };
  },
  turnId: string,
): boolean {
  if (!isHumanInboundTurnId(turnId)) return false;
  const ordinary = s.ordinaryTurnRecovery;
  if (ordinary && ordinary.currentTurnId === turnId && turnId !== ordinary.logicalTurnId) return false;
  if (s.failedTurnRecovery?.turnId === turnId) return false;
  const readonly = s.readonlyTaskContinuation;
  if (readonly && readonly.currentTurnId === turnId && turnId !== readonly.logicalTurnId) return false;
  return true;
}

export interface CrossChatTurnOrigin {
  sourceChatId: string;
  followedChatId: string;
  followedRootMessageId: string;
}

function asCrossChatTurnOrigin(value: unknown): CrossChatTurnOrigin | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  const ok = (x: unknown): x is string => typeof x === 'string' && x.trim().length > 0;
  if (!ok(v.sourceChatId) || !ok(v.followedChatId) || !ok(v.followedRootMessageId)) return undefined;
  return { sourceChatId: v.sourceChatId, followedChatId: v.followedChatId, followedRootMessageId: v.followedRootMessageId };
}

/**
 * Opt-in counterpart of registryTurnMayAuthenticateHuman + registryEntryProvesHumanSender
 * for a turn the daemon routed in from a cross-chat followed thread.
 *
 * Those two helpers deliberately refuse such turns: the sender spoke in a
 * DIFFERENT chat, so they must never be published as "the human of this
 * session" to consumers that act on the session's chat or borrow the sender's
 * credentials. A narrow consumer that applies its own operator gate (allowlist)
 * and explicitly bounds every target may still need the sender's identity:
 * this returns it together with the followed-chat origin, and only when the
 * registry origin is the session's own chat, any retained reply context agrees,
 * the sender is a recorded non-bot participant, and the turn is a fresh human
 * inbound turn (no recovery clone / synthetic id). A pruned/missing context
 * does not erase an authoritative registry record; the source-chat anchor is
 * still mandatory in that case.
 */
export function registryCrossChatHumanSender(
  s: {
    chatId?: string;
    ordinaryTurnRecovery?: { logicalTurnId: string; currentTurnId: string };
    failedTurnRecovery?: { turnId: string };
    readonlyTaskContinuation?: { logicalTurnId: string; currentTurnId: string };
    replyTargets?: Record<string, {
      crossChatOrigin?: unknown;
      senderOpenId?: string;
      participants?: Array<{ openId?: string; isBot?: boolean }>;
    }>;
    turnReplyContexts?: Record<string, { crossChatOrigin?: unknown }>;
  },
  turnId: string,
): { senderOpenId: string; crossChatOrigin: CrossChatTurnOrigin } | undefined {
  if (!turnIdIsFreshHumanInbound(s, turnId)) return undefined;
  const entry = s.replyTargets?.[turnId];
  const origin = asCrossChatTurnOrigin(entry?.crossChatOrigin);
  if (!entry || !origin) return undefined;
  if (!s.chatId || origin.sourceChatId !== s.chatId || origin.followedChatId === s.chatId) return undefined;
  const contextRaw = s.turnReplyContexts?.[turnId]?.crossChatOrigin;
  if (contextRaw !== undefined) {
    const context = asCrossChatTurnOrigin(contextRaw);
    if (!context || context.sourceChatId !== origin.sourceChatId || context.followedChatId !== origin.followedChatId
      || context.followedRootMessageId !== origin.followedRootMessageId) return undefined;
  }
  const sender = entry.senderOpenId;
  if (typeof sender !== 'string' || !sender.trim()) return undefined;
  const senderRows = entry.participants?.filter(p => p.openId === sender) ?? [];
  if (senderRows.length === 0 || senderRows.some(p => p.isBot !== false)) return undefined;
  return { senderOpenId: sender, crossChatOrigin: origin };
}

/** Whether a per-turn registry entry proves a human opened its turn — the same
 * rule dispatchCallerFromReply applies daemon-side: the sender must appear in
 * the turn's own participant window as a non-bot. Entries predating the
 * participant window (or written without it) fail closed. */
export function registryEntryProvesHumanSender(
  entry: Pick<ReplyTargetEntry, 'senderOpenId' | 'participants' | 'crossChatOrigin'> | undefined,
): entry is ReplyTargetEntry & { senderOpenId: string } {
  if (entry?.crossChatOrigin) return false;
  const sender = entry?.senderOpenId;
  return !!sender && !!entry?.participants?.some(p => p.openId === sender && p.isBot === false);
}

/** Reply context for one exact turn. The per-turn entry is authoritative. Old
 * persisted sessions may fall back to the single slots only when those slots
 * explicitly identify the requested turn. */
export function pickTurnReplyTarget(
  s: Pick<Session, 'replyTargets' | 'currentReplyTarget' | 'quoteTargetId' | 'quoteTargetSenderOpenId'>,
  currentTurnId: string | undefined,
): TurnReplyTarget | undefined {
  if (currentTurnId) {
    const entry = s.replyTargets?.[currentTurnId];
    // Legacy single-slot sender is trusted only when it explicitly names THIS
    // turn (quoteTargetId === currentTurnId), so it never borrows a later
    // turn's attribution.
    const legacySender = s.quoteTargetId === currentTurnId
      ? s.quoteTargetSenderOpenId
      : undefined;
    if (entry) {
      const senderOpenId = entry.senderOpenId ?? legacySender;
      return { ...entry, turnId: currentTurnId, ...(senderOpenId ? { senderOpenId } : {}) };
    }
    const slot = s.currentReplyTarget?.turnId === currentTurnId
      ? s.currentReplyTarget
      : undefined;
    if (slot || legacySender) {
      return { ...slot, turnId: currentTurnId, ...(legacySender ? { senderOpenId: legacySender } : {}) };
    }
    return undefined;
  }
  return s.currentReplyTarget;
}

/** Notification identity from the exact inbound turn. A reply/quote author
 * may differ from the requester, even when the quote was frozen per turn. */
export function pickTurnReplyRequester(
  s: Pick<Session, 'replyTargets' | 'quoteTargetId' | 'quoteTargetSenderOpenId' | 'quoteTargetSenderIsBot'> & {
    turnReplyContexts?: Record<string, Pick<FrozenSessionReplyContext,
      'requesterOpenId' | 'requesterIsBot' | 'sourceMessageId' | 'quoteTargetId' | 'replyTargetSenderOpenId'
      | 'replyTargetSenderIsBot' | 'crossChatOrigin'>>;
  },
  turnId: string,
): { openId: string; isBot?: boolean } | undefined {
  const context = s.turnReplyContexts?.[turnId];
  const entry = s.replyTargets?.[turnId];
  const exactQuote = context?.quoteTargetId === turnId || (context?.sourceMessageId !== undefined
    && context.quoteTargetId === context.sourceMessageId);
  // Legacy cross-chat contexts used the reply-target fields for the actual
  // inbound sender. The paired flag only existed when ingestion knew that sender.
  const exactFollowedSender = context?.crossChatOrigin && context.sourceMessageId === turnId
    && context.replyTargetSenderIsBot !== undefined;
  const exactContextSender = exactQuote || exactFollowedSender;
  const openId = context?.requesterOpenId ?? entry?.senderOpenId
    ?? (exactContextSender ? context?.replyTargetSenderOpenId : undefined)
    ?? (s.quoteTargetId === turnId ? s.quoteTargetSenderOpenId : undefined);
  if (!openId?.startsWith('ou_')) return undefined;
  const requesterIsBot = context?.requesterOpenId === openId ? context.requesterIsBot : undefined;
  const participantIsBot = entry?.participants?.find(participant => participant.openId === openId)?.isBot;
  const exactReplyTargetIsBot = exactContextSender && context?.replyTargetSenderOpenId === openId
    ? context.replyTargetSenderIsBot : undefined;
  const exactLegacyQuoteIsBot = s.quoteTargetId === turnId && s.quoteTargetSenderOpenId === openId
    ? s.quoteTargetSenderIsBot : undefined;
  // Ordinary reply-target/quote flags are coarse "recognized peer bot" booleans:
  // false covers BOTH humans and unrecognized senders. Only requester/participant
  // tri-state false proves a human. Legacy followed-chat fields are the exception:
  // their paired flag came from the exact sender tri-state, so false stays valid.
  const isBot = requesterIsBot ?? participantIsBot
    ?? (exactFollowedSender ? exactReplyTargetIsBot : undefined)
    ?? (exactReplyTargetIsBot === true ? true : undefined)
    ?? (exactLegacyQuoteIsBot === true ? true : undefined);
  return { openId, isBot };
}

/** Whether `turnId` is a chat-scope substitute turn that disables the
 * streaming card. Thread-scope substitute turns keep their normal card. With
 * no turn context, falls back to the latest-accepted chat turn's flag; callers
 * with a turnId get an exact per-turn answer so queued normal/substitute turns
 * cannot inherit each other's card state. */
export function isSubstituteTurn(
  ds: Pick<DaemonSession, 'scope' | 'session' | 'currentReplyTarget'>,
  turnId?: string,
): boolean {
  // Personal replies have no public Bot work UI, even in a topic. An
  // explicit ordinary turn in the same session retains its own card policy.
  if (isPersonalSubstituteTurn(ds, turnId)) return true;
  if (ds.scope !== 'chat') return false;
  const slot = ds.currentReplyTarget ?? ds.session.currentReplyTarget;
  if (turnId) {
    const entry = ds.session.replyTargets?.[turnId];
    if (entry) return entry.substitute === true;
    // With explicit turn context, the single slot only speaks for ITS OWN
    // turn. It must not inherit a later turn's flag after that turn overwrote
    // the slot (and vice versa).
    return !!slot && slot.turnId === turnId && slot.substitute === true;
  }
  return slot?.substitute === true;
}

export function isPersonalSubstituteTurn(
  ds: Pick<DaemonSession, 'session' | 'currentTurnId' | 'scope'>,
  turnId?: string,
): boolean {
  const id = turnId ?? ds.currentTurnId;
  const entry = id ? ds.session.replyTargets?.[id] : undefined;
  if (entry) return entry.substituteOwnerPolicy?.personal === true;
  return ds.scope === 'thread' && ds.session.substitutePersonalSession === true;
}

export type SubstituteOwnerDeliveryDecision = 'required' | 'not_requested' | 'unknown';

export function substituteOwnerDeliveryDecision(
  ds: Pick<DaemonSession, 'session'>,
  turnId: string,
): SubstituteOwnerDeliveryDecision {
  const entry = ds.session.replyTargets?.[turnId];
  if (entry) return entry.substituteOwnerDelivery === true ? 'required' : 'not_requested';
  // A dedicated owner session must never reinterpret missing/pruned policy as
  // permission to post a Bot final. Ordinary sessions retain legacy behaviour.
  return ds.session.substituteOwnerSession === true ? 'unknown' : 'not_requested';
}

export function resolveSessionReplyTarget(
  ds: Pick<DaemonSession, 'scope' | 'chatId' | 'session' | 'currentReplyTarget'>,
  turnId?: string,
): SessionReplyTarget {
  if (ds.scope === 'chat') {
    // Exact per-turn anchor first: survives a later turn overwriting the
    // single slot while this turn is still executing/queued.
    const turnEntry = turnId ? ds.session.replyTargets?.[turnId] : undefined;
    if (turnEntry?.rootMessageId && !isLarkChatId(turnEntry.rootMessageId)) {
      return turnEntry.quoteOnly
        ? { mode: 'quote', rootMessageId: turnEntry.rootMessageId }
        : { mode: 'thread', rootMessageId: turnEntry.rootMessageId };
    }
    const target = ds.currentReplyTarget ?? ds.session.currentReplyTarget;
    if (target?.rootMessageId && !isLarkChatId(target.rootMessageId) && !!turnId && target.turnId === turnId) {
      return target.quoteOnly
        ? { mode: 'quote', rootMessageId: target.rootMessageId }
        : { mode: 'thread', rootMessageId: target.rootMessageId };
    }
    return { mode: 'plain', chatId: ds.chatId };
  }
  return { mode: 'thread', rootMessageId: ds.session.rootMessageId };
}

export function resolveSendTarget(opts: {
  into?: string;
  topLevel: boolean;
  chatScope: boolean;
  chatId: string;
  rootMessageId: string;
  replyTargetRootId?: string;
  replyTargetTurnId?: string;
  replyTargetQuoteOnly?: boolean;
  currentTurnId?: string;
}): SessionReplyTarget {
  if (opts.into) return { mode: 'thread', rootMessageId: opts.into };
  if (opts.topLevel) return { mode: 'plain', chatId: opts.chatId };
  if (opts.chatScope) {
    if (opts.replyTargetRootId && opts.replyTargetTurnId && opts.replyTargetTurnId === opts.currentTurnId) {
      return opts.replyTargetQuoteOnly
        ? { mode: 'quote', rootMessageId: opts.replyTargetRootId }
        : { mode: 'thread', rootMessageId: opts.replyTargetRootId };
    }
    return { mode: 'plain', chatId: opts.chatId };
  }
  return { mode: 'thread', rootMessageId: opts.rootMessageId };
}

/** Whether a send landed where this turn was asked. An explicit `--into` /
 * `--chat-id` / `--top-level` may still name that very place: a shared group
 * session answers each topic by naming its root. The turn's own message is a
 * member of its topic, so replying to it lands there too. Any other message id
 * is unproven and counts as elsewhere. */
export function sendReachesTurnConversation(opts: {
  own: SessionReplyTarget;
  sent: SessionReplyTarget;
  chatId: string;
  turnId?: string;
}): boolean {
  const { own, sent } = opts;
  if (sent.mode === 'thread') {
    return own.mode === 'thread'
      && (sent.rootMessageId === own.rootMessageId || sent.rootMessageId === opts.turnId);
  }
  if (own.mode === 'thread') return false;
  return sent.mode === 'plain' ? sent.chatId === opts.chatId : replyTargetKey(sent) === replyTargetKey(own);
}

let finalOutputOriginRecorder: ((
  ds: DaemonSession,
  turnId: string,
  context: FrozenSessionReplyContext,
  opts?: { noAnswerRequired?: true },
) => void) | undefined;
const TURN_REPLY_CONTEXTS_MAX = 256;

export function setFinalOutputOriginRecorder(recorder: typeof finalOutputOriginRecorder): void {
  finalOutputOriginRecorder = recorder;
}

/** The turn a voice summary takes its reply routing from: the session's last
 * CLI input, the source retry_last_task replays. Sessions restored from before
 * lastCliInputTurnId existed lack it but keep currentReplyTarget on the exact
 * turn their cards belong to, so that is the fallback only when the newer
 * field is absent. When present it stays authoritative: the single slot can be
 * stale after a scheduled fire, which must not beat the reply being summarised.
 *
 * `botmux send` stamps this value from the persisted session on the voice
 * button. The daemon records an input as it hands it to the worker, so a card
 * sent in reply already carries it; turns that record no input of their own
 * (automatic recovery, continuations, the voice turn) leave it unchanged. */
export function voiceSummarySourceTurnId(session: {
  lastCliInputTurnId?: string;
  currentReplyTarget?: { turnId?: string };
}): string | undefined {
  return session.lastCliInputTurnId ?? session.currentReplyTarget?.turnId;
}

/** Copy only the exact prior turn's destination, never its execution identity.
 * The returned rollback must run synchronously on dispatch refusal, before any
 * await. Restore evicted entries too; deleting only the new turn loses history.
 * The caller must persist the restored row because fork may have written it. */
export function inheritTurnReplyRouting(ds: DaemonSession, sourceTurnId: string | undefined, turnId: string): () => void {
  if (!sourceTurnId) return () => {};
  const previous = structuredClone({
    turnReplyContexts: ds.session.turnReplyContexts,
    replyTargets: ds.session.replyTargets,
    replyTargetsPrunedThrough: ds.session.replyTargetsPrunedThrough,
    replyTargetsEvictedAt: ds.session.replyTargetsEvictedAt,
  });
  const prior = pickTurnReplyTarget(ds.session, sourceTurnId);
  const context = frozenReplyContextForTurn(ds, sourceTurnId);
  const pinned = replyTargetPinnedTurnIds(ds);
  ds.session.turnReplyContexts = { ...ds.session.turnReplyContexts,
    [turnId]: { target: structuredClone(context.target),
      ...(context.quoteTargetId ? { quoteTargetId: context.quoteTargetId } : {}) } };
  for (const stale of Object.keys(ds.session.turnReplyContexts).slice(0,
    Math.max(0, Object.keys(ds.session.turnReplyContexts).length - TURN_REPLY_CONTEXTS_MAX))) {
    delete ds.session.turnReplyContexts[stale];
  }
  const targets = { ...ds.session.replyTargets, [turnId]: {
    ...(context.target.mode !== 'plain' ? { rootMessageId: context.target.rootMessageId } : {}),
    ...(context.target.mode === 'quote' ? { quoteOnly: true } : {}),
    ...(prior?.substitute ? { substitute: true } : {}),
    ...(prior?.substituteOwnerDelivery ? {
      substituteOwnerDelivery: true,
      ...(prior.substituteOwnerQuote ? { substituteOwnerQuote: true } : {}),
      ...(prior.substituteOwnerPolicy ? { substituteOwnerPolicy: structuredClone(prior.substituteOwnerPolicy) } : {}),
    } : {}),
    updatedAt: new Date().toISOString(),
  } };
  commitReplyTargetPrune(ds.session, targets, pinned);
  ds.session.replyTargets = targets;
  return () => { Object.assign(ds.session, previous); };
}

/** Validate a Feishu bot app_id (`cli_...`) carried on a trusted bot event. */
export function isValidBotAppId(id: string | undefined): id is string {
  return typeof id === 'string' && /^cli_[a-zA-Z0-9_-]+$/.test(id);
}

export interface InboundReplySenderInput {
  /** Platform sender_type (e.g. 'app', 'bot', 'user', or undefined). */
  senderType?: string;
  /** Receiver-scoped open_id if present (empty string treated as absent). */
  senderOpenId?: string;
  /** Platform-stamped sender_id.app_id if present. */
  senderAppId?: string;
  /** Platform-stamped sender_id.union_id if present. */
  senderUnionId?: string;
  /** Whether the sender was positively identified as a peer bot (e.g. cross-ref). */
  knownPeerBot?: boolean;
  /** Receiving bot's own open_id (prevents classifying self-echo as a foreign bot). */
  selfBotOpenId?: string;
  /** Receiving bot's own larkAppId (prevents classifying self-echo app_id as a foreign bot). */
  selfAppId?: string;
}

export interface InboundReplySenderIdentity {
  senderOpenId?: string;
  senderIsBot?: boolean;
  senderAppId?: string;
  senderUnionId?: string;
  isBotSenderType: boolean;
  isForeignBot: boolean;
  /** Resource-download/OAuth policy: includes self echoes and stamped app ids
   * even when Lark omits sender_type. Distinct from foreign-bot routing. */
  resourceSenderIsBot: boolean;
}

/**
 * Derive the minimal frozen sender identity from an inbound Lark event.
 *
 * - Platform-stamped bot `sender_type` (`'app' | 'bot'`) classifies the sender as
 *   a foreign bot even when Feishu omits `open_id` and supplies only `app_id`
 *   (excluding self-echoes matching `selfBotOpenId` or `selfAppId`).
 * - `senderAppId` and bot-locked `senderUnionId` are preserved ONLY when platform
 *   `sender_type` proves a bot (`'app' | 'bot'`) and it is not self; human,
 *   cross-ref-only, or untrusted senders never freeze `senderAppId`.
 */
export function resolveInboundReplySenderIdentity(
  input: InboundReplySenderInput,
): InboundReplySenderIdentity {
  const senderOpenId = typeof input.senderOpenId === 'string' && input.senderOpenId.trim()
    ? input.senderOpenId.trim()
    : undefined;
  const rawAppId = typeof input.senderAppId === 'string' && input.senderAppId.trim()
    ? input.senderAppId.trim()
    : undefined;
  const rawUnionId = typeof input.senderUnionId === 'string' && input.senderUnionId.trim()
    ? input.senderUnionId.trim()
    : undefined;
  const isBotSenderType = input.senderType === 'app' || input.senderType === 'bot';
  const isSelfBot = (Boolean(senderOpenId) && Boolean(input.selfBotOpenId) && senderOpenId === input.selfBotOpenId)
    || (Boolean(rawAppId) && Boolean(input.selfAppId) && rawAppId === input.selfAppId);
  const isForeignBot = !isSelfBot && (
    isBotSenderType
    || (Boolean(senderOpenId) && input.knownPeerBot === true)
  );
  const senderIsBot: boolean | undefined = isForeignBot || isBotSenderType
    ? true
    : input.senderType === 'user'
      ? false
      : undefined;
  const trustedBotAppId = isBotSenderType && !isSelfBot && isValidBotAppId(rawAppId) ? rawAppId : undefined;
  const trustedBotUnionId = isBotSenderType && !isSelfBot && rawUnionId ? rawUnionId : undefined;
  const resourceSenderIsBot = isForeignBot || isBotSenderType || isSelfBot || Boolean(rawAppId);
  return {
    ...(senderOpenId ? { senderOpenId } : {}),
    ...(senderIsBot !== undefined ? { senderIsBot } : {}),
    ...(trustedBotAppId ? { senderAppId: trustedBotAppId } : {}),
    ...(trustedBotUnionId ? { senderUnionId: trustedBotUnionId } : {}),
    isBotSenderType,
    isForeignBot,
    resourceSenderIsBot,
  };
}

export function beginReplyTargetTurn(
  ds: DaemonSession,
  replyRootId: string | undefined,
  turnId: string,
  nowIso = new Date().toISOString(),
  opts?: { quoteOnly?: boolean; substitute?: boolean; substituteReplyAsOwner?: boolean; substituteOwnerPolicy?: import('../types.js').SubstituteOwnerTurnPolicy; senderOpenId?: string; senderIsBot?: boolean; senderAppId?: string; senderUnionId?: string; participants?: TurnParticipant[]; participantsIncomplete?: boolean; inThread?: boolean; deliverySink?: CodexAppDeliverySink; foldedRootId?: string; sourceMessageId?: string; synthetic?: true; registerSharedTopic?: true; noAnswerRequired?: true; crossChatOrigin?: { sourceChatId: string; followedChatId: string; followedRootMessageId: string } },
): void {
  if (isLarkChatId(replyRootId)) replyRootId = undefined;
  // #597: the frozen per-turn dispatch context — the authoritative reply target
  // for THIS turn's Codex App dispatch (steer/queued/opening). Independent of the
  // mention-back participant record below; both are written per turn.
  const source = opts?.substituteOwnerPolicy?.personalBridge?.source;
  const planned = source?.replyTarget;
  if (source?.nativeP2p && planned && ds.scope === 'chat') {
    // Persist the same DM placement in the legacy fallback slots as in the
    // exact turn context, independent of the group quote preference.
    replyRootId = planned.mode === 'plain' ? undefined : planned.rootMessageId;
    opts = { ...opts, quoteOnly: planned.mode === 'quote' };
  }
  const exactTarget = planned ? { ...planned } : resolveInboundReplyTarget({
    scope: ds.scope,
    chatId: ds.chatId,
    threadRootId: ds.session.rootMessageId,
    replyRootId,
    quoteOnly: opts?.quoteOnly,
  });
  const exactContexts = { ...(ds.session.turnReplyContexts ?? {}) };
  const priorReplyContext = exactContexts[turnId];
  // Re-insertion keeps the newest turn at the end for deterministic bounding.
  delete exactContexts[turnId];
  const normalizedSenderOpenId = typeof opts?.senderOpenId === 'string' && opts.senderOpenId.trim()
    ? opts.senderOpenId.trim()
    : undefined;
  const normalizedSenderAppId = typeof opts?.senderAppId === 'string' && opts.senderAppId.trim()
    ? opts.senderAppId.trim()
    : undefined;
  const normalizedSenderUnionId = typeof opts?.senderUnionId === 'string' && opts.senderUnionId.trim()
    ? opts.senderUnionId.trim()
    : undefined;
  // Never promote an untrusted `senderAppId` into a bot identity when `senderIsBot`
  // is not explicitly true (platform-stamped bot).
  const resolvedRequesterIsBot = opts?.senderIsBot !== undefined
    ? opts.senderIsBot
    : normalizedSenderOpenId
      ? (opts?.participants?.some(p => p.openId === normalizedSenderOpenId)
          ? opts.participants.find(p => p.openId === normalizedSenderOpenId)!.isBot
          : ds.session.quoteTargetSenderOpenId === normalizedSenderOpenId && ds.session.quoteTargetSenderIsBot !== undefined
            ? ds.session.quoteTargetSenderIsBot
            : undefined)
      : undefined;
  const trustedSenderAppId = resolvedRequesterIsBot === true && isValidBotAppId(normalizedSenderAppId)
    ? normalizedSenderAppId
    : undefined;
  const trustedSenderUnionId = resolvedRequesterIsBot === true && normalizedSenderUnionId
    ? normalizedSenderUnionId
    : undefined;
  // Freeze requester identity whenever we have an open_id OR a known sender kind
  // (including incomplete bot/human senders with missing IDs so delivery fails
  // closed instead of falling back to a quoted author or skipping checks).
  const freezeRequesterIdentity = Boolean(
    (normalizedSenderOpenId || resolvedRequesterIsBot !== undefined)
    && (!opts?.synthetic || process.env.BOTMUX_FINAL_OUTPUT_HANDOFF === '1'
      || durableImRepliesEnabled(ds.larkAppId) || ds.initConfig?.finalOutputHandoff?.admitNew),
  );
  const deliverySink: CodexAppDeliverySink = opts?.deliverySink
    ?? (ds.pendingWaitPromises?.has(turnId)
      ? 'http_wait'
      : ds.asyncTriggerResults?.has(turnId)
        ? 'http_async'
        : ds.suppressedFinalOutputTurns?.has(turnId)
          ? 'suppressed'
          : 'lark');
  exactContexts[turnId] = {
    target: exactTarget,
    deliverySink,
    ...(priorReplyContext?.deliverySink === deliverySink
      && priorReplyContext.deliverySinkAttempt !== undefined
      ? { deliverySinkAttempt: priorReplyContext.deliverySinkAttempt }
      : {}),
    ...(priorReplyContext?.deliverySinkByAttempt
      ? { deliverySinkByAttempt: structuredClone(priorReplyContext.deliverySinkByAttempt) }
      : {}),
    ...(priorReplyContext?.deliverySinkOrder
      ? { deliverySinkOrder: [...priorReplyContext.deliverySinkOrder] }
      : {}),
    ...(freezeRequesterIdentity
      ? {
          ...(normalizedSenderOpenId ? { requesterOpenId: normalizedSenderOpenId } : {}),
          ...(resolvedRequesterIsBot !== undefined ? { requesterIsBot: resolvedRequesterIsBot } : {}),
          ...(trustedSenderAppId ? { requesterAppId: trustedSenderAppId } : {}),
          ...(trustedSenderUnionId ? { requesterUnionId: trustedSenderUnionId } : {}),
        }
      : {}),
    ...(opts?.sourceMessageId && /^om_[a-zA-Z0-9_-]+$/.test(opts.sourceMessageId)
      ? { sourceMessageId: opts.sourceMessageId } : {}),
    ...(!opts?.synthetic && ds.session.quoteTargetId && !opts?.crossChatOrigin ? { quoteTargetId: ds.session.quoteTargetId } : {}),
    ...(opts?.crossChatOrigin
      ? ((opts.senderOpenId ?? ds.session.quoteTargetSenderOpenId)
        ? { replyTargetSenderOpenId: (opts.senderOpenId ?? ds.session.quoteTargetSenderOpenId)! } : {})
      : (!opts?.synthetic && ds.session.quoteTargetSenderOpenId
        ? { replyTargetSenderOpenId: ds.session.quoteTargetSenderOpenId } : {})),
    ...(opts?.crossChatOrigin
      ? (opts.participants?.find(p => p.openId === opts.senderOpenId)?.isBot !== undefined
        ? { replyTargetSenderIsBot: opts.participants.find(p => p.openId === opts.senderOpenId)!.isBot }
        : {})
      : (!opts?.synthetic && ds.session.quoteTargetSenderIsBot !== undefined
        ? { replyTargetSenderIsBot: ds.session.quoteTargetSenderIsBot } : {})),
    ...(opts?.crossChatOrigin ? { crossChatOrigin: opts.crossChatOrigin } : {}),
    // Chat-scope only: distinguishes "answered flat AT TOP LEVEL" from
    // "answered flat but the inbound was already inside a topic" (a native
    // topic seed). Thread-scope turns route off session.rootMessageId and
    // never consult this, so recording it there would only be dead metadata.
    ...(ds.scope === 'chat' && opts?.inThread !== undefined
      ? { inThread: opts.inThread }
      : {}),
  };
  // The output owner records the authenticated origin before bounded UI
  // projections can prune it. Failure prevents admission, not a forged ACK.
  finalOutputOriginRecorder?.(
    ds,
    turnId,
    exactContexts[turnId],
    opts?.noAnswerRequired ? { noAnswerRequired: true } : undefined,
  );
  const pinnedTurnIds = replyTargetPinnedTurnIds(ds);
  const overflow = Object.keys(exactContexts).length - TURN_REPLY_CONTEXTS_MAX;
  if (overflow > 0) {
    for (const staleTurnId of Object.keys(exactContexts).slice(0, overflow)) {
      delete exactContexts[staleTurnId];
    }
  }
  ds.session.turnReplyContexts = exactContexts;
  // Sender attribution is written in ANY scope. The exact per-turn owner-send
  // choice is independent of scope and frozen separately; the legacy substitute
  // flag remains chat-only so card/footer semantics cannot change.
  const isChatScope = ds.scope === 'chat';
  const targets = { ...(ds.session.replyTargets ?? {}) };
  targets[turnId] = {
    ...(isChatScope && replyRootId ? { rootMessageId: replyRootId } : {}),
    updatedAt: nowIso,
    ...(isChatScope ? { quoteOnly: opts?.quoteOnly, substitute: opts?.substitute } : {}),
    ...(opts?.substitute && opts?.substituteReplyAsOwner === true ? {
      substituteOwnerDelivery: true,
      ...(!planned && opts.quoteOnly === true ? { substituteOwnerQuote: true } : {}),
      ...(opts.substituteOwnerPolicy ? { substituteOwnerPolicy: structuredClone(opts.substituteOwnerPolicy) } : {}),
    } : {}),
    ...(opts?.senderOpenId ? { senderOpenId: opts.senderOpenId } : {}),
    ...(opts?.participants?.length ? { participants: dedupeParticipants(opts.participants) } : {}),
    ...(opts?.participantsIncomplete ? { participantsIncomplete: true } : {}),
    ...(opts?.crossChatOrigin ? { crossChatOrigin: opts.crossChatOrigin } : {}),
  };
  commitReplyTargetPrune(ds.session, targets, pinnedTurnIds);
  ds.session.replyTargets = targets;

  if (ds.scope !== 'chat' || (opts?.synthetic && !opts?.registerSharedTopic)) return;
  if (replyRootId) {
    const aliases = { ...(ds.replyThreadAliases ?? ds.session.replyThreadAliases ?? {}) };
    aliases[replyRootId] = {
      createdAt: aliases[replyRootId]?.createdAt ?? nowIso,
      lastUsedAt: nowIso,
    };
    const target = { rootMessageId: replyRootId, turnId, updatedAt: nowIso, quoteOnly: opts?.quoteOnly, substitute: opts?.substitute };
    ds.replyThreadAliases = aliases;
    ds.currentReplyTarget = target;
    ds.session.replyThreadAliases = aliases;
    ds.session.currentReplyTarget = target;
    return;
  }
  // The turn folded into this chat-scope session from a Lark thread whose root
  // we deliberately did NOT anchor the visible reply to (an after-the-fact
  // topic — see chatSessionAnsweredRootAtTopLevel). Routing and display are
  // separate contracts: the reply stays flat, but this session must still be
  // discoverable by that root, or a later NON-@ message inside that topic
  // misses `findChatReplyAlias` and forks a brand-new thread-scope session
  // instead of folding back here (reachable under the never/topic/ambient
  // mention modes, which answer un-@'d messages).
  if (opts?.foldedRootId) {
    const aliases = { ...(ds.replyThreadAliases ?? ds.session.replyThreadAliases ?? {}) };
    aliases[opts.foldedRootId] = {
      createdAt: aliases[opts.foldedRootId]?.createdAt ?? nowIso,
      lastUsedAt: nowIso,
    };
    ds.replyThreadAliases = aliases;
    ds.session.replyThreadAliases = aliases;
  }
  ds.currentReplyTarget = undefined;
  ds.session.currentReplyTarget = undefined;
}

/** Resolve the real Feishu message_id (`om_…`) that a unified reply card for
 *  `turnId` anchors/replies against. Never returns a chat id (`oc_…`) or a
 *  synthetic turn id (`trg_…`, `schedule:…`, …). */
export function resolveReplyCardTargetMessageId(
  ds: Pick<DaemonSession, 'scope' | 'chatId' | 'session' | 'currentReplyTarget'>,
  turnId: string,
): string | undefined {
  const target = frozenReplyContextForTurn(ds, turnId).target;
  if (target.mode === 'thread' || target.mode === 'quote') {
    return target.rootMessageId.startsWith('om_') ? target.rootMessageId : undefined;
  }
  return undefined;
}

/** Resolve a turn's immutable inbound destination, falling back only for
 * legacy/non-Lark turns that predate the bounded registry. */
export function frozenReplyContextForTurn(
  ds: Pick<DaemonSession, 'scope' | 'chatId' | 'session' | 'currentReplyTarget'>,
  turnId?: string,
): FrozenSessionReplyContext {
  const frozen = turnId ? ds.session.turnReplyContexts?.[turnId] : undefined;
  // Heal contexts persisted before chat ids were rejected as reply roots.
  if (frozen && ds.scope === 'chat' && frozen.target.mode !== 'plain'
    && isLarkChatId(frozen.target.rootMessageId)) {
    return { ...frozen, target: { mode: 'plain', chatId: ds.chatId } };
  }
  return frozen ?? { target: resolveSessionReplyTarget(ds, turnId) };
}

/** Window within which sibling turn records are treated as the SAME turn for
 *  --mention-back ambiguity. Type-ahead follow-ups each land as their own
 *  per-turn record (distinct message_id), and the model may resolve
 *  BOTMUX_TURN_ID to whichever was processed last — so `botmux send` unions the
 *  participants of every record updated within this window of the resolved
 *  turn. Deliberate conservative approximation: uncertainty (an incomplete
 *  window, a pruned sibling, no window at all) fails toward explicit addressing,
 *  and erring wide can only over-suggest an explicit --mention, never wrongly
 *  auto-@ the wrong single counterpart. 90s comfortably spans a busy CLI batch
 *  while not bleeding into an unrelated later conversation. */
export const TURN_WINDOW_MS = 90_000;

export interface TurnWindow {
  /** Executable receiver-scoped open_id candidates in the window (deduped). */
  participants: TurnParticipant[];
  /** True when the set may be UNDER-counted — a non-open_id @ we couldn't
   *  resolve, a window-relevant sibling pruned by the bounded map, or the turn
   *  window itself is unknown. Callers must fail toward an explicit --mention. */
  incomplete: boolean;
}

/** The turn-window counterpart set for `currentTurnId`: the resolved turn's own
 *  participants unioned with those of any sibling turn record updated within
 *  TURN_WINDOW_MS (covers type-ahead follow-ups that folded into this model
 *  turn under different message_ids). `incomplete` is set when the set can't be
 *  proven complete — no anchor, a window record self-marked incomplete
 *  (unresolved @), or the prune watermark reaches into the window (a pruned
 *  sibling may have carried an unseen counterpart). */
export function collectTurnWindowParticipants(
  s: Pick<Session, 'replyTargets' | 'replyTargetsPrunedThrough'>,
  currentTurnId: string | undefined,
): TurnWindow {
  const map = s.replyTargets;
  if (!map || !currentTurnId) return { participants: [], incomplete: true };
  const anchor = map[currentTurnId];
  // No anchor record → we cannot bound the turn; a sender may still resolve from
  // legacy slots, so the caller must treat this as ambiguous (fail toward
  // explicit) rather than assume a lone counterpart.
  if (!anchor) return { participants: [], incomplete: true };
  const anchorMs = Date.parse(anchor.updatedAt);
  const collected: TurnParticipant[] = [];
  let incomplete = false;
  const windowLo = Number.isNaN(anchorMs) ? NaN : anchorMs - TURN_WINDOW_MS;
  for (const entry of Object.values(map)) {
    const ms = Date.parse(entry.updatedAt);
    // In-window if within ±TURN_WINDOW_MS of the anchor (a follow-up may be
    // stamped slightly before or after). Unparseable timestamps count as in.
    const inWindow = Number.isNaN(ms) || Number.isNaN(anchorMs) || Math.abs(ms - anchorMs) <= TURN_WINDOW_MS;
    if (!inWindow) continue;
    if (entry.participants) {
      collected.push(...entry.participants);
      if (entry.participantsIncomplete) incomplete = true;
    } else if (entry.senderOpenId) {
      // Pre-upgrade record (persisted before the participant set existed): it
      // knows its sender but never recorded mentions. Surface the sender as a
      // best-effort candidate AND mark incomplete — a hidden @-ed counterpart
      // may exist, so the gate must still fail toward an explicit decision.
      collected.push({ openId: entry.senderOpenId });
      incomplete = true;
    } else {
      // A window record with neither participants nor a sender we can name still
      // represents an in-flight turn we cannot fully account for.
      incomplete = true;
    }
  }
  // A prune whose watermark reaches into this window means an evicted sibling
  // could have carried a counterpart we can no longer see → under-count risk.
  const prunedMs = parsePrunedThroughMs(s.replyTargetsPrunedThrough);
  if (!Number.isNaN(prunedMs) && (Number.isNaN(windowLo) || prunedMs >= windowLo)) incomplete = true;
  return { participants: dedupeParticipants(collected), incomplete };
}


/**
 * Effective turnId for a daemon-side message. Callers that know their turn
 * (worker final_output, placeholder cards) pass it explicitly and the
 * stale-turn gate in resolveSessionReplyTarget stays authoritative. Callers
 * with NO turn context of their own (the worker's first streaming card,
 * crash notices) fall back to the session's current reply-target turn — in a
 * shared fold-back topic they then follow the conversation into the thread
 * instead of leaking to the chat top level.
 */
export function fallbackTurnId(
  ds: Pick<DaemonSession, 'session' | 'currentReplyTarget'>,
  turnId: string | undefined,
): string | undefined {
  return turnId ?? (ds.currentReplyTarget ?? ds.session.currentReplyTarget)?.turnId;
}

export function syncReplyTargetState(ds: DaemonSession, s?: Session): void {
  const source = s ?? ds.session;
  ds.replyThreadAliases = source.replyThreadAliases;
  ds.currentReplyTarget = source.currentReplyTarget;
}

/**
 * Rebind reply metadata after a live DaemonSession is moved to another Lark
 * destination or assigned a replacement Session record. Source-chat message
 * ids must never survive as routing authority in the new destination.
 *
 * Per-turn sender/participant attribution is retained for buffered inputs, but
 * every visible target is rewritten to the session's new canonical surface.
 * Callers detach/clear the old live card before invoking this helper, so its
 * persisted destination key is cleared as part of the same lifecycle boundary.
 */
export function rehomeReplyTargetState(ds: DaemonSession): void {
  const target = resolveInboundReplyTarget({
    scope: ds.scope,
    chatId: ds.chatId,
    threadRootId: ds.session.rootMessageId,
  });

  if (ds.session.turnReplyContexts) {
    const contexts: NonNullable<Session['turnReplyContexts']> = {};
    for (const [turnId, context] of Object.entries(ds.session.turnReplyContexts)) {
      contexts[turnId] = {
        target,
        ...(context.deliverySink
          ? {
              deliverySink: context.deliverySink,
              ...(context.deliverySinkAttempt !== undefined
                ? { deliverySinkAttempt: context.deliverySinkAttempt }
                : {}),
            }
          : {}),
        ...(context.deliverySinkByAttempt
          ? { deliverySinkByAttempt: structuredClone(context.deliverySinkByAttempt) }
          : {}),
        ...(context.deliverySinkOrder
          ? { deliverySinkOrder: [...context.deliverySinkOrder] }
          : {}),
        ...(context.replyTargetSenderOpenId
          ? { replyTargetSenderOpenId: context.replyTargetSenderOpenId }
          : {}),
        ...(context.replyTargetSenderIsBot !== undefined
          ? { replyTargetSenderIsBot: context.replyTargetSenderIsBot }
          : {}),
        // The followed thread remains an explicit destination after a move.
        // Preserve its requester evidence even when the short index is pruned.
        ...(context.crossChatOrigin ? {
          crossChatOrigin: context.crossChatOrigin,
          requesterOpenId: context.requesterOpenId,
          requesterIsBot: context.requesterIsBot,
          ...(context.requesterAppId ? { requesterAppId: context.requesterAppId } : {}),
          ...(context.requesterUnionId ? { requesterUnionId: context.requesterUnionId } : {}),
          sourceMessageId: context.sourceMessageId,
        } : {}),
        // `inThread` is deliberately NOT carried over: it describes the shape of
        // the inbound message in the SOURCE chat, which says nothing about the
        // new destination. Readers treat its absence as "unknown" and fall back
        // to pre-existing behavior, which is the safe direction here.
      };
    }
    ds.session.turnReplyContexts = contexts;
  }

  if (ds.session.replyTargets) {
    const targets: NonNullable<Session['replyTargets']> = {};
    for (const [turnId, entry] of Object.entries(ds.session.replyTargets)) {
      targets[turnId] = {
        updatedAt: entry.updatedAt,
        ...(entry.senderOpenId ? { senderOpenId: entry.senderOpenId } : {}),
        ...(entry.participants?.length ? { participants: entry.participants } : {}),
        ...(entry.participantsIncomplete ? { participantsIncomplete: true } : {}),
        ...(entry.crossChatOrigin ? { crossChatOrigin: entry.crossChatOrigin } : {}),
      };
    }
    ds.session.replyTargets = targets;
  }

  ds.replyThreadAliases = undefined;
  ds.currentReplyTarget = undefined;
  ds.session.replyThreadAliases = undefined;
  ds.session.currentReplyTarget = undefined;
  ds.session.quoteTargetId = undefined;
  ds.session.quoteTargetSenderOpenId = undefined;
  ds.session.quoteTargetSenderIsBot = undefined;
  ds.streamCardReplyTargetKey = undefined;
  ds.session.streamCardReplyTargetKey = undefined;
  clearStreamingCardPostSlots(ds);
}

/**
 * True when `rootId` is a message this chat-scope session ALREADY answered as a
 * flat turn **that arrived at the group's top level** — its frozen per-turn
 * record is `{ target.mode: 'plain', inThread: false }`.
 *
 * Lives beside `beginReplyTargetTurn`, the sole writer of the record it reads:
 * the two halves of this contract must not drift apart, and a predicate defined
 * next to its producer can be unit-tested against real records instead of being
 * re-implemented (and silently diverging) at the call site.
 *
 * Used by the regular-group fold to tell apart:
 *   • 顶层 @ 之后用户才在那条消息上「开启话题」 — Lark then delivers that topic's
 *     messages as root_id=<原顶层消息> + thread_id=<新建 omt_>. The turn still
 *     folds into the group chat-scope session, but the visible reply must NOT be
 *     anchored into a topic the user never @'d the bot in.
 *   • 用户真正开的原生话题 — must keep its existing topic anchoring.
 *
 * `mode === 'plain'` alone cannot separate the two: a native-topic seed is
 * recorded `plain` as well (its opening message carries thread_id but no
 * root_id, so neither the fold nor the shared-topic seeder supplies a
 * replyRootId). `inThread` is the load-bearing half. A record written before
 * `inThread` existed leaves it undefined — not `false` — so it reads as
 * "unknown" and keeps the pre-existing behavior rather than guessing.
 */
export function chatSessionAnsweredRootAtTopLevel(
  s: Pick<Session, 'scope' | 'turnReplyContexts'>,
  rootId: string,
): boolean {
  if (s.scope !== 'chat') return false;
  const context = s.turnReplyContexts?.[rootId];
  return context?.target?.mode === 'plain' && context.inThread === false;
}
