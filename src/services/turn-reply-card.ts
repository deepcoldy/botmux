import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock, withFileLockSync } from '../utils/file-lock.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from '../im/lark/turn-reply-card-size.js';
import { applyImageFallback, replyWithImageFallback } from '../im/lark/card-image-fallback.js';
import type { AskResult, PendingAsk } from '../core/ask-types.js';
import { settledReplyCardProcessAction, type SettledReplyCardProcessAction, type SettledReplyCardProcessMode } from './settled-reply-card-process.js';

export type ReplyCardMode = 'legacy' | 'unified';
export { supportsUnifiedReplyCardCli } from '../utils/unified-reply-card-cli.js';
/** Retain quiet delivery only for persisted turns accepted by older versions. */
export type TurnReplyCardMode = ReplyCardMode | 'final-only';
export class ReplyCardWithdrawnError extends Error {
  constructor() { super('Reply card was withdrawn; automatic recreation is disabled'); this.name = 'ReplyCardWithdrawnError'; }
}
export function normalizeReplyCardMode(value: unknown): ReplyCardMode {
  return value === 'unified' || value === 'final-only' ? 'unified' : 'legacy';
}

export interface TurnReplyCardKey {
  larkAppId: string;
  sessionId: string;
  turnId: string;
  dispatchAttempt?: number;
}

/**
 * Evidence about what the transport actually published during one
 * `TurnReplyCardStore.update` call, consumed by the CLI provenance wiring to
 * choose the durable card owner. It distinguishes a fresh create, a replay of
 * an unresolved pendingCreate (whose body/owner belong to the original
 * attempt), and a subsequent replacement PATCH that genuinely publishes a
 * different card under the current event's plugin (Kimi reviews
 * 6252876691 P2-A/P2-B).
 */
export interface ReplyCardDeliveryEvidence {
  action: 'created' | 'create-replayed' | 'patched' | 'none';
  /** Owner plugin of the content actually published, when known. */
  senderPluginId?: string;
  /** A pre-owner-field legacy pendingCreate was replayed with no known owner. */
  legacyReplayWithoutOwner?: boolean;
}

export type ReplyCardPhase = 'queued' | 'working' | 'waiting' | 'stopping' | 'completed' | 'failed' | 'cancelled' | 'ambiguous' | 'superseded';
/** Preparation/execution sub-stage shown before the first explicit progress. */
export type ReplyCardStage = 'worktree_preparing' | 'session_starting' | 'input_submitting' | 'model_running' | 'tool_running';
export interface ReplyCardTool {
  id: string; name: string; subject: string; completed?: boolean; failed?: true; result?: string;
  /** Compact summaries can represent several calls. Preserve the outcome even with result bodies off. */
  compactStatus?: 'pending' | 'done' | 'succeeded' | 'failed' | 'unknown';
}
export type ReplyCardActivity =
  | { kind: 'thinking' | 'progress'; id: string; text: string }
  | { kind: 'tool' | 'ask'; id: string };
export interface ReplyCardAsk { ask: PendingAsk; result?: AskResult; confirmEmptyArmed?: boolean; runtimeInvalidated?: boolean }
export interface TurnReplyCardRecord extends TurnReplyCardKey {
  version: 1;
  mode: Exclude<TurnReplyCardMode, 'legacy'>;
  /** Frozen at admission; native thinking must precede the first answer POST. */
  nativeCot?: boolean;
  /** Durable release: retries/recovery never create another thinking display. */
  nativeCotReady?: boolean;
  /** Set with nativeCotReady: the native thinking display really exists, so it
   * (not an early answer card) carries passive progress. Absent → card fallback.
   * Cleared for good once the daemon sees that display retired mid-turn. */
  nativeCotVisible?: boolean;
  /** That hand-back happened: the card owns progress for the rest of the turn,
   * so native thinking is not resumed if the channel is switched on again. */
  nativeCotHandedBack?: boolean;
  /** This turn's final went out as a separate message in the same chat (for
   * example to notify others), so a completed turn needs no summary card. */
  externalFinal?: boolean;
  /** That separate message is this bot's policy (`replyCardFinalAsNewMessageAfterMs`), so
   * the card is only a receipt: earlier progress stays in the collapsed activity. */
  answerApart?: boolean;
  /** The automatic answer sent apart. A replayed final keeps its receipts on this
   * message, not on the card. */
  externalFinalMessageId?: string;
  /** SHA-256 of the answer text sent apart. A short-lived CLI may reuse the message
   * only when its final text has the same hash; old records without it fail closed. */
  externalFinalTextHash?: string;
  /** Original receipt time used to rebuild a pruned turn-send ledger entry. */
  externalFinalSentAtMs?: number;
  /** For a CLI-apart final, SHA-256 of its complete canonical request identity.
   * Daemon-apart records intentionally omit this and use a narrow default replay. */
  externalFinalRequestHash?: string;
  chatId: string;
  rootId: string;
  phase: ReplyCardPhase;
  /** Latest preparation sub-stage; display-only, cleared at the terminal edge. */
  stage?: ReplyCardStage;
  /** True when this exact turn had user-visible progress before its terminal
   * edge (card progress or a progress send marker). Distinguishes "partial
   * result delivered, final receipt missing" from "nothing was produced". */
  progressDelivered?: boolean;
  /** True when the terminal edge itself carried an explanatory notice (failure
   * reason / inactivity / stop). The renderer must not append the generic
   * missing-final warning on top of that already-specific explanation. */
  terminalNotice?: boolean;
  createdAtMs: number;
  updatedAtMs?: number;
  startedAtMs?: number;
  durationMs?: number;
  completedAtMs?: number;
  progress: string[];
  tools: ReplyCardTool[];
  /** Ordered by receipt; source IDs keep cumulative CLI snapshots idempotent. */
  activity?: ReplyCardActivity[];
  asks?: ReplyCardAsk[];
  finalCard?: string;
  finalText?: string;
  finalSource?: 'explicit' | 'bridge';
  /** The authoritative final is a failure diagnostic, not a successful answer.
   * Persisted so crash recovery cannot turn it into a completed turn before the
   * authoritative failed terminal arrives. */
  failureFinal?: true;
  /**
   * Plugin attribution (`--plugin-card-action`) of the process that actually
   * published the authoritative final card. Persisted in the same record commit
   * as finalCard/finalDelivered so a crash-recovery retry that hits the
   * finalDelivered early-return can recover the REAL card owner from durable
   * evidence instead of trusting the retry invocation's plugin argument
   * (Kimi review 6252471190 P2-2: a same-text/different-card retry must not
   * attribute the still-visible old card to the retry party). Absent for
   * pre-feature records; recovery then fails closed (no provenance write).
   */
  senderPluginId?: string;
  feedback?: { policy: import('./feedback-policy.js').FeedbackPolicy; requesterSubjectId?: string };
  finalDelivered?: boolean;
  /** Persist a provider-confirmed image rejection across publishers/retries. */
  omitImages?: boolean;
  /** The provider refused a diagram layout. Keep the accepted image keys. */
  mermaidFullWidth?: boolean;
  messageId?: string;
  pendingCreate?: { content: string; atMs: number; /** Owner of the create whose acceptance is uncertain; reused on replay (Kimi 6252876691 P2-2). */ senderPluginId?: string };
  lastCard?: string;
  /** Exact PATCH awaiting provider acknowledgement; replay never creates a card. */
  pendingPatch?: { content: string; final: boolean; /** Target owner of the patch content, snapshotted before the uncertain PATCH (Kimi 6253156567). */ senderPluginId?: string };
  /** A final PATCH was superseded by a newer render while its provider result was
   * unresolved. Unlike pendingPatch content, this historical uncertainty survives
   * re-rendering and is cleared only by positive final-delivery evidence. */
  finalPatchMayHaveCommitted?: true;
  /** A failed or superseded PATCH can hold this turn's newest checklist even
   * when the rest of its body is stale. Keep that body only as the checklist
   * source for a corrective re-render; never replay it verbatim. Cleared after
   * a successful publication. */
  taskProgressSourceCard?: string;
  /** The published card must be re-PATCHed once even when the rendered body is
   *  unchanged: a forcePatch attempt (provider ACK can restore the pre-click
   *  view) failed and its same-content pendingPatch was invalidated by a later
   *  render revision such as externalFinal. Cleared only after a PATCH lands. */
  forceRepublish?: boolean;
  /** State changed but its rendered update has not been acknowledged yet. */
  publishPending?: boolean;
  /** Preserve a recovery's final visibility decision across partial writes. */
  recoveryHideFinal?: boolean;
  withdrawn?: boolean;
  disconnected?: boolean;
  /** Capture expiry closed only the display, without proving native failure. */
  displayRetired?: boolean;
  /** The turn ended by deliberately sending nothing (worker terminal
   *  outputDisposition `nothing_to_send`), so the card is not a missing answer. */
  silentTurn?: boolean;
  /** `settledReplyCardProcess` 已处理过这张卡：stripped=执行过程区已去掉，recalled=整张卡已撤回。 */
  processSettled?: 'stripped' | 'recalled';
  /** 渲染时不再带「执行过程」区；之后的任何重绘都保持去掉。 */
  processStripped?: boolean;
  overflowMessageId?: string;
  usage?: import('../im/lark/md-card.js').CardUsageSnapshot;
  /** The CLI's next-input suggestion shown on a completed turn's card. */
  nextStep?: import('../im/lark/next-step-card.js').NextStepButton;
  /** The「本轮回顾」panel body shown on a completed turn's card. */
  recap?: { markdown: string };
  /** Visible Lark destination where the card was initially created (when
   *  created by `botmux send`, which may target a consumed mid-turn follow-up
   *  in chat scope rather than the host turn's original topic). */
  deliveredTarget?: import('../core/reply-target.js').SessionReplyTarget;
  /** Number of unshown queued/absorbed follow-up turns folded into this turn's
   *  failure card so the user knows those messages were also not processed. */
  unprocessedQueuedCount?: number;
}

/** Display history may adopt a broker snapshot only for the exact same card and session. */
export function replyCardAskSnapshotMatches(
  record: Pick<TurnReplyCardRecord, 'larkAppId' | 'sessionId' | 'chatId'>,
  stored: PendingAsk,
  live: PendingAsk,
): boolean {
  return live.askId === stored.askId && live.nonce === stored.nonce
    && live.larkAppId === record.larkAppId && live.sessionId === record.sessionId && live.chatId === record.chatId;
}

export type TurnReplyCardEvent =
  | { kind: 'start' }
  | { kind: 'tools'; tools: ReplyCardTool[]; activity?: ReplyCardActivity[]; allowWhileTerminal?: boolean }
  | { kind: 'ask'; entry: ReplyCardAsk }
  | { kind: 'progress'; text: string; requireMessageId?: boolean }
  | { kind: 'final'; text: string; card: string; source: 'explicit' | 'bridge'; feedback?: TurnReplyCardRecord['feedback']; /** Attributed sending plugin for the authoritative final delivery (crash-recovery owner evidence). */ senderPluginId?: string; /** The final is a failure diagnostic (e.g. a turnFailed card that precedes its failed terminal). It must not eagerly settle the phase to completed; the authoritative terminal owns the outcome. */ failure?: boolean }
  | { kind: 'phase'; phase: 'working' | 'waiting' | 'stopping'; existingOnly?: boolean }
  | { kind: 'stage'; stage: ReplyCardStage }
  | { kind: 'terminal'; phase: 'completed' | 'failed' | 'cancelled' | 'ambiguous' | 'superseded'; notice?: string; durationMs?: number; completedAtMs?: number; disconnected?: boolean; orphanAskIds?: string[]; silent?: boolean; unprocessedQueuedCount?: number; progressDelivered?: boolean }
  | { kind: 'display_retired'; notice?: string; silent?: boolean; phase?: 'completed' | 'failed' | 'cancelled' | 'ambiguous'; durationMs?: number; completedAtMs?: number }
  | { kind: 'refresh' }
  /** Set or clear the next-step row; valid after the terminal edge too. */
  | { kind: 'next_step'; nextStep?: import('../im/lark/next-step-card.js').NextStepButton }
  | { kind: 'next_step_sent'; messageId: string; payload: string; sig: string; prompt: string }
  /** Set or clear the「本轮回顾」panel; valid after the terminal edge too. */
  | { kind: 'recap'; markdown?: string }
  | { kind: 'recover'; beforeMs?: number; orphanAskIds?: string[]; /** Durable turn-send evidence reconciles an interrupted card to a delivered final. */ finalDelivery?: 'card' | 'external' };

/** Display-only view over the canonical stored activity. Blank thinking is
 *  always dropped, and a thinking paragraph is shown once per stage segment: a
 *  run of thinking items bounded by tool / progress / ask items, which delimit
 *  distinct execution stages whose repeated paragraphs must stay visible. Text
 *  is compared after whitespace normalization, so the same paragraph re-emitted
 *  with different line breaks still collapses. The first occurrence keeps its
 *  id. This never mutates the stored sequence, so collapsing the same record
 *  twice yields the same view.
 *
 *  The store merges snapshots with `dedupe: false` (blank filtering only): it
 *  cannot see store-only progress/ask delimiters inside an incoming cumulative
 *  snapshot, and must keep every source id for idempotent replay. Segment
 *  dedupe runs here, where the full merged sequence and its real delimiters are
 *  visible. */
export function collapseThinkingActivity(items: readonly ReplyCardActivity[], dedupe = true): ReplyCardActivity[] {
  const normalizedText = (text: string) => text.trim().replace(/\s+/g, ' ');
  const result: ReplyCardActivity[] = [];
  const seenInSegment = new Set<string>();
  for (const item of items) {
    if (item.kind === 'thinking') {
      const text = normalizedText(item.text);
      if (!text) continue;
      if (dedupe && seenInSegment.has(text)) continue;
      seenInSegment.add(text);
    } else {
      // A tool, progress narration or ask opens a new stage segment.
      seenInSegment.clear();
    }
    result.push(item);
  }
  return result;
}

export function replyCardIsTerminal(record: Pick<TurnReplyCardRecord, 'phase'>): boolean {
  return ['completed', 'failed', 'cancelled', 'ambiguous', 'superseded'].includes(record.phase);
}

/** Task-progress boundary of this card's own turn; admission time until it starts. */
export function replyCardTurnStartedAtMs(record: Pick<TurnReplyCardRecord, 'startedAtMs' | 'createdAtMs'>): number {
  return record.startedAtMs ?? record.createdAtMs;
}

/** Stable content proof for a short-lived sender and the daemon without storing
 * another copy of the answer text. */
export function replyCardFinalTextHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Editing a card notifies nobody. Once a turn has run for
 * `replyCardFinalAsNewMessageAfterMs` its answer therefore skips a card that is
 * already on screen; a card not sent yet is itself a new message, and one that
 * already holds the answer keeps it. Feishu refuses an answer `card` above its size
 * limit, so that one takes the card's attachment route, and the attachment is a new
 * message too. */
export function replyCardAnswerGoesApart(
  overdue: boolean, record: TurnReplyCardRecord | undefined, card?: string,
): boolean {
  return overdue && !!record && !record.withdrawn
    && (!!record.messageId || !!record.pendingCreate) && !record.finalCard
    && (card === undefined || turnReplyCardRequestBytes(card, record.chatId) <= TURN_REPLY_CARD_MAX_BYTES);
}

export interface TurnReplyCardTransport {
  render(record: TurnReplyCardRecord): string;
  /** Daemon recovery reads the current broker snapshot while holding the store write lock. */
  getLiveAsk?(askId: string): PendingAsk | undefined;
  /** Exact display-only result from the durable receipt after handoff release. */
  getDurableAskResult?(ask: PendingAsk, messageId?: string): AskResult | undefined;
  send(content: string, uuid: string): Promise<string>;
  patch(messageId: string, content: string): Promise<void>;
  beforeEffect(): void | Promise<void>;
  /** Runs under the publication lock, before the first answer POST. Resolves
   * true only when the native thinking display is live for this turn. */
  beforeCreate?(): void | boolean | Promise<void | boolean>;
  /** Daemon only (it owns the display state): whether native thinking still
   * carries this turn. A retired display hands progress back to the card. */
  nativeThinkingLive?(): boolean;
  isWithdrawn(error: unknown): boolean;
  /** A full answer that does not fit is delivered once as a native file. */
  sendOverflow?(text: string, uuid: string): Promise<string>;
  forceVisible?: boolean;
  /** Card callback ACK may restore the pre-click view despite an earlier PATCH. */
  forcePatch?: boolean;
  /** Visible destination used if `send()` creates a fresh card in this update. */
  deliveredTarget?(): import('../core/reply-target.js').SessionReplyTarget | undefined;
  usage?: import('../im/lark/md-card.js').CardUsageSnapshot;
}

/** Owner hints come from the live Ask broker, not a durable permission snapshot.
 * Also strips the field from records written before this projection existed. */
function withoutRuntimeAskOwners(record: TurnReplyCardRecord): TurnReplyCardRecord {
  if (!record.asks) return record;
  return { ...record, asks: record.asks.map(entry => {
    const { ownerAnswererOpenId: _owner, ...ask } = entry.ask;
    return { ...entry, ask };
  }) };
}

function normalizePluginId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lstatIfExists(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

function renderBoundedCard(
  record: TurnReplyCardRecord,
  renderFn: (record: TurnReplyCardRecord) => string,
): string {
  const finish = (body: string) => applyImageFallback(body, record);
  const body = finish(renderFn(record));
  // The「本轮回顾」panel and the「下一步」row are optional chrome, sized
  // before the transport adds its own (the on-call control): when only
  // they make the card too big, leave them off (the panel first) rather
  // than move the answer into an attachment.
  const fits = (candidate: string) => turnReplyCardRequestBytes(candidate, record.chatId) <= TURN_REPLY_CARD_MAX_BYTES;
  if ((!record.nextStep && !record.recap) || fits(body)) return body;
  if (record.recap) {
    const withoutPanel = finish(renderFn({ ...record, recap: undefined }));
    if (!record.nextStep || fits(withoutPanel)) return withoutPanel;
  }
  return finish(renderFn({ ...record, recap: undefined, nextStep: undefined }));
}

function replyImageState(record: TurnReplyCardRecord) {
  return {
    omitImages: record.omitImages === true,
    mermaidFullWidth: record.mermaidFullWidth === true,
    // A pending body left by a prior send may already be visible on Feishu.
    hadUncertainCardAttempt: !!record.pendingCreate || !!record.pendingPatch || record.finalPatchMayHaveCommitted === true,
  };
}

// Persist the replacement before sending it. After a lost acknowledgement the
// exact downgraded body must be replayed with the original provider UUID.
function rememberImageFallback(record: TurnReplyCardRecord, state: ReturnType<typeof replyImageState>): boolean {
  if ((!state.omitImages || record.omitImages) && (!state.mermaidFullWidth || record.mermaidFullWidth)) return false;
  if (state.omitImages) record.omitImages = true;
  if (state.mermaidFullWidth) record.mermaidFullWidth = true;
  if (record.finalCard) record.finalCard = applyImageFallback(record.finalCard, record);
  if (record.pendingCreate) record.pendingCreate.content = applyImageFallback(record.pendingCreate.content, record);
  if (record.pendingPatch) record.pendingPatch.content = applyImageFallback(record.pendingPatch.content, record);
  return true;
}

/** One durable publisher shared by the daemon and short-lived `botmux send`
 * processes. The lock covers provider calls, so a late progress PATCH cannot
 * overtake the final answer. The only recall path through this store is
 * {@link TurnReplyCardStore.settleProcess} for already-settled cards under the
 * `settledReplyCardProcess` config; the streaming-card recall machinery lives
 * in worker-pool's `recallFrozenCards`. */
export class TurnReplyCardStore {
  readonly directory: string;
  constructor(dataDir: string) { this.directory = join(dataDir, 'turn-reply-cards'); }

  id(key: TurnReplyCardKey): string {
    return createHash('sha256').update(JSON.stringify([
      key.larkAppId, key.sessionId, key.turnId, key.dispatchAttempt ?? null,
    ])).digest('hex').slice(0, 32);
  }

  private path(key: TurnReplyCardKey): string { return join(this.directory, `${this.id(key)}.json`); }

  private parseRecordJson(raw: string, expectedId: string): TurnReplyCardRecord {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) throw new Error('Invalid reply-card record');
    const record = parsed as unknown as TurnReplyCardRecord;
    if (record.version !== 1 || this.id(record) !== expectedId
      || !['unified', 'final-only'].includes(record.mode)
      || !Array.isArray(record.progress) || !Array.isArray(record.tools)) {
      throw new Error('Invalid reply-card record');
    }
    return withoutRuntimeAskOwners(record);
  }

  findByMessageId(larkAppId: string, messageId: string): TurnReplyCardRecord | undefined {
    const dirStat = lstatIfExists(this.directory);
    if (!dirStat) return undefined;
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('Unsafe reply-card directory');
    for (const file of readdirSync(this.directory)) {
      if (!/^[0-9a-f]{32}\.json$/.test(file)) continue;
      try {
        const path = join(this.directory, file);
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        const expectedId = file.slice(0, -5);
        const record = this.parseRecordJson(readFileSync(path, 'utf8'), expectedId);
        if (record.larkAppId !== larkAppId) continue;
        if (record.messageId === messageId && !record.withdrawn) return record;
      } catch { /* An unrelated damaged record must not block other cards. */ }
    }
    return undefined;
  }

  read(key: TurnReplyCardKey): TurnReplyCardRecord | undefined {
    const dirStat = lstatIfExists(this.directory);
    if (!dirStat) return undefined;
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('Unsafe reply-card record');
    const path = this.path(key);
    const stat = lstatIfExists(path);
    if (!stat) return undefined;
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Unsafe reply-card record');
    return this.parseRecordJson(readFileSync(path, 'utf8'), this.id(key));
  }

  /** Whether this turn's question has waited `afterMs` (0: always, unset: never).
   * The wait starts when the question was admitted, which is persisted: a restart
   * does not reset it. A dispatch retry gets its own, later record, so the record
   * made at admission decides. */
  answerOverdue(key: TurnReplyCardKey, afterMs: number | undefined): boolean {
    if (afterMs === undefined) return false;
    const askedAtMs = [this.read(key), this.read({ ...key, dispatchAttempt: undefined })]
      .flatMap(record => record ? [record.createdAtMs] : []);
    return askedAtMs.length > 0 && Math.max(0, Date.now() - Math.min(...askedAtMs)) >= afterMs;
  }

  private write(key: TurnReplyCardKey, record: TurnReplyCardRecord): void {
    atomicWriteFileSync(this.path(key), JSON.stringify(withoutRuntimeAskOwners(record)), {
      mode: 0o600, followTargetSymlink: false, durable: true,
    });
  }

  async prepare(key: TurnReplyCardKey, input: Pick<TurnReplyCardRecord, 'mode' | 'chatId' | 'rootId' | 'nativeCot'>): Promise<TurnReplyCardRecord> {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (lstatSync(this.directory).isSymbolicLink()) throw new Error('Unsafe reply-card directory');
    return withFileLock(this.path(key), async () => {
      const existing = this.read(key);
      if (existing) {
        if (existing.chatId !== input.chatId || existing.rootId !== input.rootId) throw new Error('Reply-card destination changed');
        return existing;
      }
      const record: TurnReplyCardRecord = {
        ...key, ...input, version: 1, phase: 'queued', createdAtMs: Date.now(), progress: [], tools: [],
      };
      this.write(key, record);
      return record;
    }, { maxWaitMs: 60_000 });
  }

  /** Admission reservation contains no network I/O. It must exist before the
   * worker receives input, including a CLI that sends before its ready event. */
  prepareSync(key: TurnReplyCardKey, input: Pick<TurnReplyCardRecord, 'mode' | 'chatId' | 'rootId' | 'nativeCot'>): TurnReplyCardRecord {
    const existing = this.read(key);
    if (existing) {
      if (existing.chatId !== input.chatId || existing.rootId !== input.rootId) throw new Error('Reply-card destination changed');
      return existing;
    }
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (lstatSync(this.directory).isSymbolicLink()) throw new Error('Unsafe reply-card directory');
    return withFileLockSync(this.path(key), () => {
      const current = this.read(key);
      if (current) {
        if (current.chatId !== input.chatId || current.rootId !== input.rootId) throw new Error('Reply-card destination changed');
        return current;
      }
      const record: TurnReplyCardRecord = {
        ...key, ...input, version: 1, phase: 'queued', createdAtMs: Date.now(), progress: [], tools: [],
      };
      this.write(key, record);
      return record;
    });
  }

  /** Persist buffered tool/activity progress directly into the durable record
   *  without touching Lark. Used right before an authoritative final/terminal
   *  update so pending or rate-limit-backed-off progress stays in the card's
   *  process panel without issuing a stale working PATCH into the rate limit. */
  async absorbPendingTools(
    key: TurnReplyCardKey,
    input: { tools: ReplyCardTool[]; activity?: ReplyCardActivity[]; allowWhileTerminal?: boolean },
    beforeEffect?: () => void | Promise<void>,
  ): Promise<boolean> {
    if (!this.read(key)) return false;
    return withFileLock(this.path(key), async () => {
      const record = this.read(key);
      if (!record || record.withdrawn) return false;
      await beforeEffect?.();
      const terminal = replyCardIsTerminal(record) && !record.disconnected;
      const allowBackgroundTools = input.allowWhileTerminal === true
        && record.phase === 'completed'
        && !record.displayRetired;
      if (terminal && !allowBackgroundTools) return false;
      // A duplicate final may be the only publisher left after the timer is
      // cancelled. Preserve every terminal background revision for repaint,
      // not just revisions that happened to replace a pending PATCH.
      if (terminal) record.publishPending = true;
      record.activity ??= [
        ...record.progress.map((text, i) => ({ kind: 'progress' as const, id: `progress:${i}`, text })),
        ...record.tools.map(tool => ({ kind: 'tool' as const, id: tool.id })),
      ];
      record.tools = input.tools;
      if (!terminal && !record.finalDelivered) record.stage = 'tool_running';
      const incoming = collapseThinkingActivity(
        input.activity ?? input.tools.map(tool => ({ kind: 'tool' as const, id: tool.id })),
        false,
      );
      const ids = new Set(record.activity.map(item => `${item.kind}:${item.id}`));
      for (const item of incoming) {
        const itemKey = `${item.kind}:${item.id}`;
        if (!ids.has(itemKey)) {
          ids.add(itemKey);
          record.activity.push(item);
        }
      }
      if (record.pendingPatch) {
        // Absorption supersedes every older PATCH, including final=true. The
        // authoritative finalCard/finalText are already durable; re-rendering
        // will reassert finalDelivered after the replacement PATCH lands.
        // Preserve the old body only as checklist/force-republish evidence.
        if (record.pendingPatch.final === true) {
          // The deleted final PATCH may already have been accepted by Lark.
          // Carry the uncertainty like the render-invalidation path so a later
          // clean 230099 cannot fall back to a second plain-text answer (#6136).
          record.finalPatchMayHaveCommitted = true;
        }
        if (record.pendingPatch.content === record.lastCard) record.forceRepublish = true;
        else record.taskProgressSourceCard = record.pendingPatch.content;
        delete record.pendingPatch;
      }
      record.updatedAtMs = Date.now();
      this.write(key, record);
      return true;
    }, { maxWaitMs: 60_000 });
  }

  /** Record that this turn's final was delivered as a separate message in the
   * card's chat. Persistence only: no provider I/O, no card creation. A turn
   * without a reply-card record, a different destination or an answer already
   * on the card is left untouched. Returns whether the record was marked.
   *
   * When the mark lands AFTER the card has already settled and been published,
   * the published card still shows the silence/missing-answer body because this
   * short-lived CLI process has no transport. Flag it publishPending so the
   * daemon-side publisher's next recover/sweep re-renders and PATCHes the card
   * (the renderer now treats externalFinal as delivery fact and empties that
   * body); a mark arriving before the terminal needs no flag, as that terminal
   * update renders the card with the flag already present.
   *
   * A pendingPatch left by a failed terminal PATCH holds a body rendered from
   * the PRE-externalFinal record, so replaying it verbatim would pin the wrong
   * silence/missing-answer text and clear the refresh evidence on success. This
   * mark is a render revision: invalidate that stale pendingPatch so recover
   * re-renders from the latest record. Safe here because a record that can be
   * marked has no finalCard (guarded above), hence pendingPatch.final is always
   * false and dropping it cannot affect final-delivery accounting. A failed
   * re-render re-persists a fresh, correct pendingPatch and keeps publishPending,
   * so the evidence clears only after the new body is actually PATCHed.
   *
   * A same-content pendingPatch (its content equals lastCard) is different: it
   * carries a forcePatch republish intent — the provider may have restored the
   * pre-click view, so that body must be re-PATCHed even though re-rendering
   * produces identical text (an unresolved Ask makes externalFinal a no-op for
   * the body). Dropping it would let recover skip the PATCH and clear the
   * evidence, so preserve the intent as forceRepublish. */
  async noteExternalFinal(key: TurnReplyCardKey, chatId: string, answerApart = false, messageId?: string, answerText?: string, requestIdentity?: string): Promise<boolean> {
    if (!this.read(key)) return false;
    return withFileLock(this.path(key), async () => {
      const record = this.read(key);
      if (!record || record.chatId !== chatId || record.finalCard || record.withdrawn) return false;
      if (record.externalFinal) return true;
      record.externalFinal = true;
      if (answerApart) record.answerApart = true;
      if (messageId) {
        record.externalFinalMessageId = messageId;
        record.externalFinalSentAtMs = Date.now();
        if (answerText !== undefined) record.externalFinalTextHash = replyCardFinalTextHash(answerText);
        if (requestIdentity !== undefined) record.externalFinalRequestHash = replyCardFinalTextHash(requestIdentity);
      }
      if (record.messageId && replyCardIsTerminal(record)) {
        if (record.pendingPatch && record.pendingPatch.content === record.lastCard) {
          record.forceRepublish = true;
        } else if (record.pendingPatch) {
          // The pending body has the turn's latest checklist but a stale
          // pre-externalFinal receipt. Preserve only the former for re-rendering.
          record.taskProgressSourceCard = record.pendingPatch.content;
        }
        delete record.pendingPatch;
        record.publishPending = true;
      }
      this.write(key, record);
      return true;
    }, { maxWaitMs: 8_000 });
  }

  /** Record that a bridge final card was deterministically rejected by Lark
   *  (e.g. 230099) and handled outside the unified card (either delivered in
   *  place as plain text when `delivered=true`, or settled via a permanent
   *  rejection notice when `delivered=false`).
   *
   *  Clears the rejected `finalCard` and pending create/patch payload so a
   *  subsequent `terminal` or `recover` update neither replays the rejected
   *  card nor leaves an existing working card stuck forever. When no card was
   *  created yet (`!record.messageId`), discards `pendingCreate` (safe because
   *  Lark deterministically rejected it) and retires the unshown display so a
   *  trailing terminal does not mint an empty card below the fallback message. */
  async noteRejectedFinalDeliveredExternally(
    key: TurnReplyCardKey,
    chatId: string,
    options: { delivered?: boolean; /** Whose answer was refused. */ source?: 'explicit' | 'bridge';
      /** The caller sends this answer apart. An attachment already carrying it is handed
       * over, so that no later answer of this turn is taken for the attached one. */ apart?: boolean } = {},
  ): Promise<{ updated: boolean; hadMessageId: boolean; terminal: boolean; attachmentMessageId?: string }> {
    if (!this.read(key)) return { updated: false, hadMessageId: false, terminal: false };
    return withFileLock(this.path(key), async () => {
      const record = this.read(key);
      if (!record || record.chatId !== chatId || record.finalDelivered || record.withdrawn) {
        return { updated: false, hadMessageId: !!record?.messageId, terminal: !!record && replyCardIsTerminal(record) };
      }
      if (record.finalSource && record.finalSource !== (options.source ?? 'bridge')) {
        return { updated: false, hadMessageId: !!record.messageId, terminal: replyCardIsTerminal(record) };
      }
      delete record.finalCard;
      delete record.finalText;
      delete record.finalSource;
      delete record.failureFinal;
      delete record.feedback;
      delete record.senderPluginId;
      delete record.pendingPatch;
      const attachmentMessageId = options.apart ? record.overflowMessageId : undefined;
      if (options.apart) {
        record.answerApart = true;
        delete record.overflowMessageId;
      }
      const delivered = options.delivered !== false;
      if (delivered) record.externalFinal = true;
      const hadMessageId = !!record.messageId;
      if (!hadMessageId) {
        delete record.pendingCreate;
        delete record.publishPending;
        delete record.forceRepublish;
        record.displayRetired = true;
      } else {
        record.publishPending = true;
      }
      record.updatedAtMs = Date.now();
      this.write(key, record);
      return { updated: true, hadMessageId, terminal: replyCardIsTerminal(record), attachmentMessageId };
    }, { maxWaitMs: 8_000 });
  }

  async update(key: TurnReplyCardKey, inputEvent: TurnReplyCardEvent | (() => TurnReplyCardEvent), io: TurnReplyCardTransport): Promise<{
    messageId?: string; delivered: boolean; card?: string; record: TurnReplyCardRecord; delivery?: ReplyCardDeliveryEvidence;
  }> {
    return withFileLock(this.path(key), async () => {
      const record = this.read(key);
      if (!record) throw new Error('Reply-card turn was not prepared by the daemon');
      await io.beforeEffect();
      let event = typeof inputEvent === 'function' ? inputEvent() : inputEvent;
      if (event.kind === 'next_step_sent' && (record.messageId !== event.messageId
        || record.nextStep?.payload !== event.payload || record.nextStep?.sig !== event.sig)) {
        return { messageId: record.messageId, delivered: false, record };
      }
      // Quiet-window ticks may only repaint an existing live message. Check
      // inside the writer lock so a racing terminal or Ask always wins.
      if (event.kind === 'phase' && event.existingOnly && (!record.messageId || record.withdrawn
        || (record.phase !== 'working' && record.phase !== 'waiting') || record.finalCard
        || (event.phase === 'waiting' && record.asks?.some(a => !a.result && !a.ask.settled))
        || record.phase === event.phase)) {
        return { messageId: record.messageId, delivered: false, record };
      }
      const recovering = event.kind === 'recover';
      let hideUndeliveredFinal = false;
      if (record.withdrawn && event.kind === 'recover') return { messageId: record.messageId, delivered: false, record };
      if (record.withdrawn) throw new ReplyCardWithdrawnError();
      if (event.kind === 'recover') {
        const provisionalAsk = (record.asks ?? []).some(entry => entry.runtimeInvalidated);
        const cleanTerminal = replyCardIsTerminal(record) && record.phase !== 'ambiguous'
          && !record.pendingPatch && !record.publishPending;
        const needsFinalDeliveryReconciliation =
          (event.finalDelivery === 'external' && !record.externalFinal && !record.finalCard)
          || (event.finalDelivery === 'card' && !!record.finalCard && !record.finalDelivered);
        // Selection must happen after acquiring the same lock as live writers.
        if (!record.messageId || (event.beforeMs !== undefined && (record.updatedAtMs ?? record.createdAtMs) >= event.beforeMs)
          || (cleanTerminal && !provisionalAsk && !needsFinalDeliveryReconciliation)) {
          return { messageId: record.messageId, delivered: false, record };
        }
        // Reconcile the broker's durable outcome and derive orphans from the SAME
        // live view while holding the store write lock. A caller-side askId-only
        // list can be stale after lock waiting and ignores the card/session binding.
        let reconciledAsk = false;
        let orphanAskIds = event.orphanAskIds ?? [];
        if (io.getLiveAsk) {
          orphanAskIds = [];
          for (const entry of record.asks ?? []) {
            if (entry.result && !entry.runtimeInvalidated) continue;
            const live = io.getLiveAsk(entry.ask.askId);
            if (!live || !replyCardAskSnapshotMatches(record, entry.ask, live)) {
              const result = entry.ask.larkAppId === record.larkAppId && entry.ask.sessionId === record.sessionId
                && entry.ask.chatId === record.chatId ? io.getDurableAskResult?.(entry.ask, record.messageId) : undefined;
              if (result) {
                entry.ask = { ...entry.ask, settled: true, result };
                entry.result = result;
                delete entry.runtimeInvalidated;
                reconciledAsk = true;
                continue;
              }
              orphanAskIds.push(entry.ask.askId);
              continue;
            }
            entry.ask = live;
            if (live.result) {
              entry.result = live.result;
              delete entry.runtimeInvalidated;
            }
            reconciledAsk = true;
          }
        }
        // A final already proven by the send ledger (or by an earlier card
        // acknowledgement) outranks a stale active/ambiguous/disconnected
        // display. This is startup/sweep reconciliation: no new answer is
        // fabricated, and a separate final is represented by externalFinal.
        let reconciledDeliveredFinal = false;
        const reconcilablePhase = record.failureFinal !== true
          && (!replyCardIsTerminal(record)
            || record.phase === 'ambiguous'
            || (record.disconnected === true && !['failed', 'cancelled', 'superseded'].includes(record.phase)));
        // On the card itself, or as the separate message whose id is on record.
        const answerDelivered = (record.finalDelivered === true && !!record.finalCard) || !!record.externalFinalMessageId;
        if (event.finalDelivery || (answerDelivered && reconcilablePhase)) {
          if (event.finalDelivery === 'external' && !record.finalCard) record.externalFinal = true;
          if ((event.finalDelivery === 'card' || record.finalDelivered === true) && record.finalCard) {
            record.finalDelivered = true;
            delete record.finalPatchMayHaveCommitted;
          }
          if (reconcilablePhase && (record.finalDelivered || record.externalFinal)) {
            record.phase = record.phase === 'stopping' ? 'cancelled' : 'completed';
            delete record.disconnected;
            delete record.stage;
            record.completedAtMs ??= Date.now();
            for (const entry of record.asks ?? []) {
              if (!entry.result && orphanAskIds.includes(entry.ask.askId)) {
                entry.result = { kind: 'invalidated', reason: 'Task no longer awaiting this answer', selected: null, by: null, comment: null, timedOut: false };
                entry.runtimeInvalidated = true;
              }
            }
            reconciledDeliveredFinal = true;
          } else if (event.finalDelivery && record.failureFinal !== true && (record.finalDelivered || record.externalFinal)) {
            // A destination/external-final mark is still a render revision on
            // an already-terminal card (it suppresses the missing-answer body).
            reconciledDeliveredFinal = true;
          }
          if (reconciledDeliveredFinal) record.publishPending = true;
        }
        // A pending or freshly reconciled Ask includes live responder state.
        // Re-render instead of replaying a body cached before that state changed.
        const pendingAsk = (record.asks ?? []).some(entry => !entry.result && !entry.ask.settled);
        if (replyCardIsTerminal(record) && record.pendingPatch && !pendingAsk && !reconciledAsk && !reconciledDeliveredFinal) {
          const delivery = await this.retryPendingPatchLocked(key, record, io);
          return { messageId: record.messageId, delivered: true, card: record.lastCard, record, delivery };
        }
        if (cleanTerminal && !pendingAsk && !reconciledDeliveredFinal) {
          // A confirmed terminal phase was already acknowledged. Reconcile only
          // the provisional Ask display; do not rewrite it as disconnected.
          hideUndeliveredFinal = false;
          event = { kind: 'refresh' };
        } else {
          hideUndeliveredFinal = reconciledDeliveredFinal ? false
            : record.recoveryHideFinal ?? (!replyCardIsTerminal(record) || !!record.disconnected || !record.publishPending);
          event = !hideUndeliveredFinal
            ? { kind: 'refresh' }
            : { kind: 'terminal', phase: 'ambiguous', disconnected: true, orphanAskIds };
        }
      }
      if (event.kind === 'display_retired' && event.silent) {
        const retiredPhase = event.phase ?? 'completed';
        // A genuinely unshown display needs no provider write, including when
        // an earlier ambiguous retirement is later resolved to a confirmed
        // terminal. The worker deliberately permits ambiguous → completed /
        // failed / cancelled; a phase mismatch must not push this record through
        // the terminal publication path and create the blank card we just hid.
        // Contradictory confirmed phases still keep the first terminal facts.
        const mayApplyPhase = !replyCardIsTerminal(record)
          || record.phase === retiredPhase
          || record.phase === 'ambiguous';
        if ((!replyCardIsTerminal(record) || record.displayRetired)
          && !record.messageId && !record.pendingCreate && !record.finalCard) {
          record.displayRetired = true;
          if (mayApplyPhase) {
            record.phase = retiredPhase;
            if (event.durationMs !== undefined) record.durationMs = event.durationMs;
            if (event.completedAtMs !== undefined) record.completedAtMs = event.completedAtMs;
            if (retiredPhase !== 'completed') delete record.silentTurn;
          }
          delete record.pendingPatch;
          delete record.taskProgressSourceCard;
          delete record.publishPending;
          delete record.forceRepublish;
          this.write(key, record);
          return { delivered: false, record };
        }
      }
      const displayRetirement = event.kind === 'display_retired';
      let silentVisibleTerminalFallback = false;
      if (event.kind === 'display_retired') {
        if (event.silent && event.phase && event.phase !== 'completed' && !record.finalDelivered) {
          // A concurrent start POST beat us to the lock and created a visible
          // card for this failed/non-completed turn. Settle that visible card in
          // place with its real terminal phase rather than painting it completed
          // or blanking its body via displayRetired.
          silentVisibleTerminalFallback = true;
          event = {
            kind: 'terminal',
            phase: event.phase,
            ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            ...(event.completedAtMs !== undefined ? { completedAtMs: event.completedAtMs } : {}),
          };
        } else {
          if (!replyCardIsTerminal(record) || record.displayRetired) record.displayRetired = true;
          event = {
            kind: 'terminal',
            phase: record.finalDelivered || event.silent ? 'completed' : 'ambiguous',
            ...(record.finalDelivered || event.silent ? {} : { notice: event.notice }),
            ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            ...(event.completedAtMs !== undefined ? { completedAtMs: event.completedAtMs } : {}),
          };
        }
      }
      const terminal = replyCardIsTerminal(record) && !record.disconnected;
      record.updatedAtMs = Date.now();
      if (io.usage) record.usage = io.usage;
      if (event.kind === 'progress' && (terminal || record.finalDelivered)) {
        throw new Error('This turn has finished; progress was not delivered');
      }
      const allowBackgroundTools = event.kind === 'tools'
        && event.allowWhileTerminal === true
        && record.phase === 'completed'
        && !record.displayRetired;
      // A late authoritative final (or a retry of an already-delivered one)
      // settles an interrupted/queued display instead of leaving it visually
      // ambiguous forever. Failed/cancelled/superseded outcomes are not rewritten.
      const finalPhaseReconciliation = event.kind === 'final'
        && event.failure !== true && record.failureFinal !== true
        && (record.phase === 'ambiguous'
          // A normal fast turn can emit its final before `start`; that first
          // final must not lock the phase to completed before a failed terminal
          // arrives. Only an already-published queued card is a zombie display
          // being repaired by a late final.
          || (record.phase === 'queued' && record.finalDelivered !== true && !!record.messageId)
          || (record.disconnected === true && !['failed', 'cancelled', 'superseded'].includes(record.phase)));
      if (event.kind === 'final' && record.finalDelivered && event.source === 'explicit'
        && record.finalText !== event.text) {
        throw new Error('This turn already delivered a different final answer');
      }
      // A duplicate final is still the active publisher for a revision absorbed
      // from terminal background progress. Repaint only an existing card; never
      // turn this repair into a fresh create.
      const repaintDeliveredFinal = event.kind === 'final' && record.finalDelivered === true
        && !!record.messageId && record.publishPending === true;
      if ((event.kind === 'final' && record.finalDelivered && !finalPhaseReconciliation && !repaintDeliveredFinal)
        || (terminal && !allowBackgroundTools && ['tools', 'phase', 'start', 'stage'].includes(event.kind))) {
        return { messageId: record.messageId, delivered: !!record.messageId, card: record.lastCard, record };
      }
      if (finalPhaseReconciliation) {
        record.phase = 'completed';
        delete record.disconnected;
        delete record.stage;
        record.completedAtMs ??= Date.now();
      }
      record.activity ??= [
        ...record.progress.map((text, i) => ({ kind: 'progress' as const, id: `progress:${i}`, text })),
        ...record.tools.map(tool => ({ kind: 'tool' as const, id: tool.id })),
      ];
      const priorOverflowText = record.overflowMessageId ? record.finalText ?? record.progress.join('\n\n') : undefined;
      let appliedFinalEvent = false;
      let appliedFinalOwner: string | undefined;
      if (event.kind === 'ask') {
        record.asks ??= [];
        const prior = record.asks.find(item => item.ask.askId === event.entry.ask.askId);
        if (!prior && (terminal || record.finalDelivered) && !event.entry.result) throw new Error('Cannot ask after turn completion');
        if (prior) {
          // A late initial send/toggle cannot resurrect a resolved question.
          if (!prior.result || (prior.runtimeInvalidated && event.entry.result)) {
            Object.assign(prior, event.entry);
            delete prior.runtimeInvalidated;
          }
        } else {
          record.asks.push(event.entry);
          record.activity.push({ kind: 'ask', id: event.entry.ask.askId });
        }
      } else if (event.kind === 'final') {
        // The first explicit final is authoritative. Transcript fallback and
        // command retries may acknowledge it, but must not replace it.
        if (!record.finalDelivered && (record.finalSource !== 'explicit' || event.source === 'explicit')) {
          appliedFinalEvent = true;
          appliedFinalOwner = normalizePluginId(event.senderPluginId);
          // An unresolved pendingCreate means a prior create was accepted by
          // Lark but its response was lost; the publish block below replays
          // the STORED create body (and its idempotency key), so the retry
          // event's card/plugin must not replace the persisted owner —
          // otherwise A's pending-create replay gets attributed to retry
          // party B (Kimi 6252876691 P2-2).
          const replayingPendingCreate = !!record.pendingCreate;
          record.finalCard = event.card;
          record.finalText = event.text;
          record.finalSource = event.source;
          if (event.failure === true) record.failureFinal = true;
          else delete record.failureFinal;
          record.feedback = event.feedback;
          if (!replayingPendingCreate) {
            // Bind the durable owner to the authoritative final card commit. A
            // later retry that reaches the finalDelivered early-return (same
            // text, different card/plugin) does NOT re-apply this event, so the
            // original owner survives and crash recovery can attribute the
            // visible card correctly (Kimi 6252471190 P2-2).
            record.senderPluginId = appliedFinalOwner;
          }
          if (record.displayRetired && record.phase === 'ambiguous') {
            record.phase = 'completed';
            delete record.disconnected;
          }
          delete record.stage;
        }
      } else if (event.kind === 'next_step') {
        // Submission is terminal for this row, including publications already
        // preparing outside the store lock with a different signed token.
        if (!record.nextStep?.sent) {
          if (event.nextStep) record.nextStep = event.nextStep;
          else delete record.nextStep;
        }
      } else if (event.kind === 'next_step_sent') {
        record.nextStep = { ...record.nextStep!, text: event.prompt, sent: true };
      } else if (event.kind === 'recap') {
        if (event.markdown) record.recap = { markdown: event.markdown };
        else delete record.recap;
      } else if (event.kind === 'terminal') {
        // Capture pre-terminal output before this event's own failure notice is
        // appended to progress (a failure explanation is not a partial answer).
        const progressBeforeTerminal = record.progress.some(text => text.trim().length > 0);
        // Monotonic OR: an explicit false must not override real progress already
        // observed (or a prior true), which would render a "no reply produced"
        // warning contradicting the progress text. A genuinely empty record with
        // an explicit false still resolves to false.
        record.progressDelivered = record.progressDelivered === true
          || event.progressDelivered === true
          || progressBeforeTerminal;
        for (const entry of record.asks ?? []) {
          if (!entry.result && (!event.disconnected || event.orphanAskIds?.includes(entry.ask.askId))) {
            entry.result = { kind: 'invalidated', reason: 'Task no longer awaiting this answer', selected: null, by: null, comment: null, timedOut: false };
            // A broker answer accepted before this terminal edge may still be
            // waiting for the publish lock; its confirmed result wins later.
            entry.runtimeInvalidated = true;
          }
        }
        // A persisted terminal phase does not prove its provider PATCH was
        // acknowledged. Keep rendering it on retry without changing its facts.
        // Narrow reconciliation: historical fail-closed evidence proving that a
        // completed silent turn actually owed a required reply and never sent
        // it downgrades the record to failed. Deliberately tight — same card key
        // already pins turn/dispatchAttempt, no final delivery evidence, and a
        // silent completed record only — every other terminal keeps the
        // idempotent gate below.
        const silentFailureReconciliation = terminal
          && record.phase === 'completed' && record.silentTurn === true
          && event.phase === 'failed'
          && !record.finalDelivered && !record.finalCard && !record.displayRetired;
        const queuedCount = typeof event.unprocessedQueuedCount === 'number'
          && Number.isInteger(event.unprocessedQueuedCount)
          && event.unprocessedQueuedCount > 0
          ? event.unprocessedQueuedCount
          : undefined;
        const queuedCountUpgrade = terminal
          && (record.phase === 'failed' || record.phase === 'ambiguous')
          && (event.phase === 'failed' || event.phase === 'ambiguous')
          && queuedCount !== undefined
          && queuedCount > (record.unprocessedQueuedCount ?? 0);
        // A recovery terminal can positively prove completion after an earlier
        // ambiguous disconnect. Only upgrade when an explicit final was already
        // acknowledged; an arbitrary completed status alone cannot erase an
        // ambiguous side-effect warning.
        const deliveredFinalCompletion = terminal
          && record.phase === 'ambiguous' && event.phase === 'completed'
          && record.finalDelivered === true && record.failureFinal !== true;
        // A provider-authoritative failure may correct an earlier ambiguous
        // observation even after a failure diagnostic was delivered. This is
        // deliberately narrower than the completed upgrade above: no bare
        // completed terminal may erase the unconfirmed side-effect warning.
        const authoritativeFailureTerminal = terminal
          && record.phase === 'ambiguous' && event.phase === 'failed';
        // A late final may already have reconciled the phase before the
        // recovery terminal arrives. Still persist its execution timing once.
        const terminalTimingUpdate = terminal && event.phase === record.phase && (
          (record.durationMs === undefined && event.durationMs !== undefined)
          || (record.completedAtMs === undefined && event.completedAtMs !== undefined)
        );
        if (!terminal || silentFailureReconciliation || queuedCountUpgrade || deliveredFinalCompletion
          || authoritativeFailureTerminal || terminalTimingUpdate
          || (record.displayRetired && (!displayRetirement || record.finalDelivered))) {
          if (silentFailureReconciliation) {
            record.phase = 'failed';
            delete record.silentTurn;
            if (queuedCount !== undefined) record.unprocessedQueuedCount = queuedCount;
          } else if (queuedCountUpgrade && !authoritativeFailureTerminal) {
            record.unprocessedQueuedCount = queuedCount;
          } else {
            // Publish a retirement notice with its terminal edge under one lock.
            // A duplicate retirement must never append progress after completion
            // or turn an already-delivered answer into a missing-output warning.
            if (event.notice?.trim()) record.terminalNotice = true;
            if (!record.finalDelivered && event.notice?.trim() && record.progress.at(-1) !== event.notice) {
              record.progress.push(event.notice);
              record.activity.push({ kind: 'progress', id: `progress:${record.progress.length - 1}`, text: event.notice });
            }
            record.phase = record.phase === 'stopping' && event.phase === 'completed' ? 'cancelled' : event.phase;
            delete record.stage;
            record.durationMs = event.durationMs;
            record.completedAtMs = event.completedAtMs;
            record.disconnected = event.disconnected;
            // silentTurn is meaningful only while the persisted phase is
            // completed: judge the persisted phase, not the event's (a stopping
            // turn whose terminal arrives as completed is recorded as
            // cancelled), and drop the marker on every non-completed outcome so
            // a failed/cancelled card can never also read "no reply needed".
            if (event.silent && record.phase === 'completed') record.silentTurn = true;
            else if (record.phase !== 'completed') delete record.silentTurn;
            if ((record.phase === 'failed' || record.phase === 'ambiguous') && queuedCount !== undefined) {
              record.unprocessedQueuedCount = queuedCount;
            } else if (record.phase !== 'failed' && record.phase !== 'ambiguous') {
              delete record.unprocessedQueuedCount;
            }
            if ((!displayRetirement || silentVisibleTerminalFallback) && !recovering) delete record.displayRetired;
          }
        }
      } else if (!terminal || allowBackgroundTools) {
        if (event.kind === 'tools') {
          record.tools = event.tools;
          if (!terminal) record.stage = 'tool_running';
          // The stored activity is the canonical, un-collapsed sequence: blank
          // thinking is filtered at the edge, but segment dedupe happens only
          // at render time. Merging by source id keeps an identical cumulative
          // snapshot replay idempotent — a paragraph collapsed for display must
          // not lose its id here and get resurrected by the next replay.
          const incoming = collapseThinkingActivity(event.activity ?? event.tools.map(tool => ({ kind: 'tool' as const, id: tool.id })), false);
          const ids = new Set(record.activity.map(item => `${item.kind}:${item.id}`));
          for (const item of incoming) {
            const itemKey = `${item.kind}:${item.id}`;
            if (!ids.has(itemKey)) {
              ids.add(itemKey);
              record.activity.push(item);
            }
          }
        } else if (event.kind === 'start' && !record.finalDelivered) {
          record.phase = 'working';
          record.stage = 'model_running';
          record.startedAtMs ??= Date.now();
        } else if (event.kind === 'stage' && !record.finalDelivered) {
          record.phase = 'working';
          record.stage = event.stage;
        } else if (event.kind === 'progress' && event.text.trim() && record.progress.at(-1) !== event.text) {
          record.progress.push(event.text);
          record.activity.push({ kind: 'progress', id: `progress:${record.progress.length - 1}`, text: event.text });
        } else if (event.kind === 'phase' && record.phase !== 'stopping') {
          record.phase = event.phase;
        }
      }
      const hideFinalText = hideUndeliveredFinal && !record.finalDelivered;
      const overflowText = hideFinalText ? record.progress.join('\n\n') : (record.finalText ?? record.progress.join('\n\n'));
      // A late final (or a corrected, still-undelivered final) must not keep
      // pointing at an attachment containing the previous progress/answer.
      if (record.overflowMessageId && overflowText !== priorOverflowText) delete record.overflowMessageId;
      if (record.finalCard) record.finalCard = applyImageFallback(record.finalCard, record);
      // A recovered same-content pending PATCH carries a forced repair intent:
      // preserve it even when the newly rendered body still equals lastCard.
      if (recovering && record.pendingPatch?.content === record.lastCard) record.forceRepublish = true;
      // An external answer makes every newer pending body potential sole evidence
      // of this turn's latest checklist, including a second failed corrective PATCH.
      // Advance that source before discarding the body; only its progress block is
      // carried into the fresh render, never its stale receipt text.
      if (record.externalFinal && record.pendingPatch) {
        record.taskProgressSourceCard = record.pendingPatch.content;
      }
      // Keep the historical uncertainty when a newer render invalidates the body.
      // A crash after this write must still fail closed even though pendingPatch is gone.
      if (record.pendingPatch?.final) record.finalPatchMayHaveCommitted = true;
      // A pending payload belongs to the previous revision; never replay it
      // after newer state is persisted but rendering/attachment delivery fails.
      delete record.pendingPatch;
      record.publishPending = true;
      if (recovering) record.recoveryHideFinal = hideUndeliveredFinal;
      else delete record.recoveryHideFinal;
      this.write(key, record);
      // Retire an unshown merged turn under the publication lock. A delayed
      // start must not resurrect it, while an unknown POST still needs its
      // original UUID replayed and the resulting card patched to superseded.
      if (record.phase === 'superseded' && !record.messageId && !record.pendingCreate && !record.finalCard) {
        return { delivered: false, record };
      }
      // If a turn's final was already delivered externally (for example, a
      // rejected initial final card delivered in place as plain text) and no
      // card was ever created, a trailing terminal must not mint an empty card
      // below the delivered answer.
      if (record.externalFinal && !record.messageId && !record.pendingCreate && !record.finalCard
        && replyCardIsTerminal(record)
        && !(record.asks ?? []).some(entry => !entry.result && !entry.ask.settled)) {
        delete record.publishPending;
        this.write(key, record);
        return { delivered: false, record };
      }
      const requireMessageId = event.kind === 'progress' && event.requireMessageId;
      const visible = record.mode === 'unified' || io.forceVisible || requireMessageId || !!record.finalCard || terminal || event.kind === 'terminal';
      if (!visible) return { delivered: false, record };

      if (!record.messageId && record.nativeCot && !record.nativeCotReady) {
        if (!io.beforeCreate) throw new Error('Native thinking publication requires its ordering barrier');
        const nativeVisible = await io.beforeCreate();
        await io.beforeEffect();
        record.nativeCotReady = true;
        if (nativeVisible === true) record.nativeCotVisible = true;
        this.write(key, record);
      }

      const render = () => {
        const visibleRecord = hideUndeliveredFinal && !record.finalDelivered ? { ...record, finalCard: undefined } : record;
        const shown: TurnReplyCardRecord = visibleRecord.displayRetired && visibleRecord.finalCard && visibleRecord.phase === 'ambiguous'
          ? { ...visibleRecord, phase: 'completed' } : visibleRecord;
        return renderBoundedCard(shown, io.render);
      };
      // The display can retire before this turn ends (a newer turn replaced
      // it, a push failed, the channel was switched off, or a restart lost it).
      // Persist the hand-back so CLI senders, which cannot see the daemon's
      // display state, publish progress on the card again. Once the turn has
      // ended there is no progress left to hand back.
      // An explicit provider receipt also transfers subsequent progress to
      // this card. Unlike /cot show, it must not keep both surfaces active.
      if (record.nativeCotVisible && !replyCardIsTerminal(record)
          && (requireMessageId || (io.nativeThinkingLive && !io.nativeThinkingLive()))) {
        delete record.nativeCotVisible;
        record.nativeCotHandedBack = true;
        this.write(key, record);
      }
      let card = render();
      // A live native thinking display already carries passive progress. An
      // answer card is needed for a final, an error, an actionable Ask/Oncall
      // control, or a completed turn whose final did not go out separately.
      // Without a confirmed display the card keeps its fallback role. An
      // existing card and an uncertain POST keep their publication protocol.
      if (record.nativeCot && record.nativeCotVisible && !record.messageId && !record.pendingCreate && !record.finalCard
        && !io.forceVisible && !['failed', 'cancelled', 'ambiguous'].includes(record.phase)
        && !(record.asks ?? []).some(entry => !entry.result && !entry.ask.settled)) {
        if (record.phase === 'completed') {
          if (record.externalFinal) return { delivered: false, record };
        } else {
          const elements = JSON.parse(card).body?.elements ?? [];
          const hasOncallControl = elements.some((element: any) => element.element_id === 'botmux_oncall_group'
            || element.columns?.some((column: any) => column.element_id === 'botmux_oncall_group_column'));
          if (!hasOncallControl) return { delivered: false, record };
        }
      }
      // An answer sent apart is complete there, whatever the size of the progress kept here.
      const completeRecordNeedsFile = replyCardIsTerminal(record) && !record.disconnected && !record.finalCard && !record.answerApart
        && Buffer.byteLength(record.progress.join('\n\n'), 'utf8') > 6000;
      if (turnReplyCardRequestBytes(card, record.chatId) > TURN_REPLY_CARD_MAX_BYTES || completeRecordNeedsFile) {
        if (!io.sendOverflow) throw new Error('Reply exceeds card size limit');
        if (!record.overflowMessageId) {
          await io.beforeEffect();
          // Same content retries share a UUID; different content must not be
          // deduplicated by Feishu to the previously uploaded attachment.
          const digest = createHash('sha256').update(JSON.stringify([this.id(key), overflowText])).digest('hex').slice(0, 32);
          record.overflowMessageId = await io.sendOverflow(overflowText, `brf_${digest}`);
          this.write(key, record);
        }
        card = render();
        if (turnReplyCardRequestBytes(card, record.chatId) > TURN_REPLY_CARD_MAX_BYTES) throw new Error('Reply-card summary exceeds size limit');
      }

      const imageFallback = replyImageState(record);
      const publish = <T>(content: string, effect: (body: string) => Promise<T>): Promise<T> =>
        replyWithImageFallback(content, 'interactive', async body => {
          if (rememberImageFallback(record, imageFallback)) {
            card = applyImageFallback(card, record);
            this.write(key, record);
          }
          await io.beforeEffect();
          return effect(body);
        }, imageFallback);

      const delivery: ReplyCardDeliveryEvidence = { action: 'none' };
      try {
        if (!record.messageId) {
          // Reuse the exact first POST body and provider UUID after an unknown
          // send result. Beyond Feishu's dedupe window we fail rather than mint
          // a second message whose predecessor may already be visible.
          const replayingPendingCreate = !!record.pendingCreate;
          const pendingOwner = normalizePluginId(record.pendingCreate?.senderPluginId);
          const currentOwner = normalizePluginId(record.senderPluginId);
          record.pendingCreate ??= {
            content: card,
            atMs: Date.now(),
            ...(currentOwner ? { senderPluginId: currentOwner } : {}),
          };
          const createdAt = record.pendingCreate.atMs;
          const checkWindow = () => {
            if (Date.now() - createdAt > 4 * 60_000) {
              throw new Error('Reply-card send result is unknown; automatic resend window expired');
            }
          };
          checkWindow();
          this.write(key, record);
          record.messageId = await publish(record.pendingCreate.content, body => {
            checkWindow(); // The first request or the ownership fence may have taken minutes.
            return io.send(body, `brc_${this.id(key)}`);
          });
          imageFallback.hadUncertainCardAttempt = record.finalPatchMayHaveCommitted === true;
          if (!record.messageId) throw new Error('Missing reply-card message ID');
          const createdTarget = io.deliveredTarget?.();
          if (createdTarget) record.deliveredTarget = createdTarget;
          record.lastCard = record.pendingCreate.content;
          const createOwner = replayingPendingCreate ? pendingOwner : currentOwner;
          if (replayingPendingCreate) record.senderPluginId = createOwner;
          delete record.pendingCreate;
          delivery.action = replayingPendingCreate ? 'create-replayed' : 'created';
          delivery.senderPluginId = createOwner;
          if (replayingPendingCreate && !createOwner) delivery.legacyReplayWithoutOwner = true;
          this.write(key, record);
        }
        const contentChanged = record.lastCard !== card;
        if (contentChanged || io.forcePatch || record.forceRepublish) {
          const messageId = record.messageId;
          const effectivePatchOwner = appliedFinalEvent ? appliedFinalOwner : normalizePluginId(record.senderPluginId);
          record.pendingPatch = {
            content: card,
            final: !!record.finalCard && !(event.kind === 'terminal' && event.disconnected),
            ...(effectivePatchOwner ? { senderPluginId: effectivePatchOwner } : {}),
          };
          this.write(key, record);
          await publish(card, body => io.patch(messageId, body));
          record.lastCard = card;
          // Only an applied authoritative final may change the card owner
          // (including clearing it when an ownerless final replaces an older
          // plugin card). Non-final updates and ignored non-authoritative
          // bridge finals preserve the existing durable owner.
          if (contentChanged) {
            if (appliedFinalEvent) record.senderPluginId = appliedFinalOwner;
            delivery.action = 'patched';
          }
          const finalOwner = normalizePluginId(record.senderPluginId);
          delivery.senderPluginId = finalOwner;
          if ((contentChanged && appliedFinalEvent && !appliedFinalOwner) || !finalOwner) {
            delivery.legacyReplayWithoutOwner = true;
          } else {
            delete delivery.legacyReplayWithoutOwner;
          }
        }
        delete record.pendingPatch;
        delete record.taskProgressSourceCard;
        delete record.publishPending;
        delete record.forceRepublish;
        delete record.recoveryHideFinal;
        if (record.finalCard && !(event.kind === 'terminal' && event.disconnected)) {
          record.finalDelivered = true;
          delete record.finalPatchMayHaveCommitted;
          if (record.displayRetired && record.phase === 'ambiguous') {
            record.phase = 'completed';
            delete record.disconnected;
          }
        }
        this.write(key, record);
        return { messageId: record.messageId, delivered: true, card, record, delivery };
      } catch (error) {
        if (record.messageId && io.isWithdrawn(error)) {
          record.withdrawn = true;
          this.write(key, record);
          throw new ReplyCardWithdrawnError();
        }
        throw error;
      }
    }, { maxWaitMs: 60_000 });
  }

  /** 按 `settledReplyCardProcess` 处理一张已结束的卡：strip 重绘成不带执行过程区的版本，
   * recall 撤回整张卡。资格在锁内重新判定（见 settledReplyCardProcessAction），中途出了
   * 失败、提问等变化就不动；只重绘、撤回已有的卡，从不新建。撤回失败（超出撤回时限等）
   * 退化为 strip。返回实际做了什么，没动返回 undefined。
   * 按 recall 的短延迟排上（scheduledFor 为 recall）、锁内却已只该 strip（答复晚到了）时，不在短延迟点
   * 收起：持锁返回 { deferMs, record }，不碰飞书，由调用方按普通延迟的剩余时间重排。 */
  async settleProcess(key: TurnReplyCardKey, mode: SettledReplyCardProcessMode, io: {
    beforeEffect(): void | Promise<void>;
    render(record: TurnReplyCardRecord): string;
    patch(messageId: string, content: string): Promise<void>;
    recall(messageId: string): Promise<boolean>;
    isWithdrawn(error: unknown): boolean;
    oncall?: boolean | ((record: TurnReplyCardRecord) => boolean);
    scheduledFor?: SettledReplyCardProcessAction;
    delayMs?: number;
    /** Re-read live bot settings after lock waiting (for example recall → keep). */
    resolveSettings?(): { mode: SettledReplyCardProcessMode; delayMs: number };
  }): Promise<SettledReplyCardProcessAction | { deferMs: number; record: TurnReplyCardRecord } | undefined> {
    if (!this.read(key)) return undefined;
    return withFileLock(this.path(key), async () => {
      const record = this.read(key);
      if (!record) return undefined;
      const settings = io.resolveSettings?.();
      const oncall = typeof io.oncall === 'function' ? io.oncall(record) : io.oncall;
      let action = settledReplyCardProcessAction(record, settings?.mode ?? mode, { oncall });
      if (!action) return undefined;
      const delayMs = settings?.delayMs ?? io.delayMs;
      if (io.scheduledFor === 'recall' && action !== 'recall' && delayMs !== undefined) {
        const settledAt = record.completedAtMs ?? record.updatedAtMs ?? record.createdAtMs;
        const remaining = settledAt + delayMs - Date.now();
        if (remaining > 0) return { deferMs: remaining, record };
      }
      await io.beforeEffect();
      // The handoff store has its own lock and may commit while an async transport
      // gate waits. Recheck after that wait, immediately before any provider effect.
      const oncallBeforeEffect = typeof io.oncall === 'function' ? io.oncall(record) : io.oncall;
      if (oncallBeforeEffect) return undefined;
      const messageId = record.messageId!;
      const finishLocked = (settledAction: SettledReplyCardProcessAction) => {
        // 仅在 strip 完成且卡上带有最终答复时记为已送达；recall 撤回整张卡不得误置。
        if (settledAction === 'strip' && record.finalCard) {
          record.finalDelivered = true;
          delete record.finalPatchMayHaveCommitted;
        }
        delete record.pendingPatch;
        delete record.taskProgressSourceCard;
        delete record.publishPending;
        delete record.forceRepublish;
        delete record.recoveryHideFinal;
        record.updatedAtMs = Date.now();
        this.write(key, record);
      };
      if (action === 'recall') {
        let recalled = false;
        try { recalled = await io.recall(messageId); } catch (error) {
          if (!io.isWithdrawn(error)) throw error;
          recalled = true;
        }
        if (recalled) {
          record.withdrawn = true;
          record.processSettled = 'recalled';
          finishLocked('recall');
          return 'recall';
        }
        action = 'strip';
      }
      const strippedRecord: TurnReplyCardRecord = {
        ...record,
        ...(record.finalCard ? { finalCard: applyImageFallback(record.finalCard, record) } : {}),
        processStripped: true,
      };
      let card = renderBoundedCard(strippedRecord, io.render);
      if (card !== record.lastCard || record.forceRepublish) {
        const imageFallback = replyImageState(record);
        if (record.finalCard && !record.finalDelivered) {
          const pendingOwner = normalizePluginId(record.senderPluginId);
          record.pendingPatch = {
            content: card,
            final: true,
            ...(pendingOwner ? { senderPluginId: pendingOwner } : {}),
          };
          this.write(key, record);
        }
        try {
          await replyWithImageFallback(card, 'interactive', async body => {
            if (rememberImageFallback(record, imageFallback)) {
              card = applyImageFallback(card, record);
              this.write(key, record);
            }
            await io.beforeEffect();
            await io.patch(messageId, body);
          }, imageFallback);
        } catch (error) {
          if (io.isWithdrawn(error)) {
            record.withdrawn = true;
            this.write(key, record);
            throw new ReplyCardWithdrawnError();
          }
          throw error;
        }
        record.lastCard = card;
      }
      record.processStripped = true;
      record.processSettled = 'stripped';
      finishLocked('strip');
      return 'strip';
    }, { maxWaitMs: 60_000 });
  }

  /** The caller holds the publication lock; replay never uploads or creates. */
  private async retryPendingPatchLocked(key: TurnReplyCardKey, record: TurnReplyCardRecord, io: Pick<TurnReplyCardTransport, 'beforeEffect' | 'patch' | 'isWithdrawn'>): Promise<ReplyCardDeliveryEvidence> {
    const pending = record.pendingPatch!;
    // Compare against the pre-replay lastCard (the failed PATCH never updated
    // it) to decide whether this replay publishes a genuinely different card.
    const contentChanged = record.lastCard !== pending.content;
    const evidence: ReplyCardDeliveryEvidence = { action: 'patched' };
    const imageFallback = replyImageState(record);
    try {
      await replyWithImageFallback(pending.content, 'interactive', async content => {
        if (rememberImageFallback(record, imageFallback)) this.write(key, record);
        await io.beforeEffect();
        await io.patch(record.messageId!, content);
      }, imageFallback);
      record.lastCard = pending.content;
      if (contentChanged) {
        // The recovered PATCH publishes the replacement card; commit the owner
        // snapshotted with the pendingPatch (symmetric to pendingCreate). A
        // legacy pendingPatch without an owner commits undefined so later
        // finalDelivered recovery fails closed (Kimi 6253156567).
        const targetOwner = normalizePluginId(pending.senderPluginId);
        record.senderPluginId = targetOwner;
        evidence.senderPluginId = targetOwner;
        if (!targetOwner) evidence.legacyReplayWithoutOwner = true;
      } else {
        // Same-content/force replay: preserve the existing durable owner.
        const existingOwner = normalizePluginId(record.senderPluginId);
        evidence.senderPluginId = existingOwner;
        if (!existingOwner) evidence.legacyReplayWithoutOwner = true;
      }
      if (pending.final) {
        record.finalDelivered = true;
        delete record.finalPatchMayHaveCommitted;
        if (record.displayRetired && record.phase === 'ambiguous') {
          record.phase = 'completed';
          delete record.disconnected;
        }
      }
      delete record.pendingPatch;
      delete record.taskProgressSourceCard;
      delete record.publishPending;
      delete record.forceRepublish;
      delete record.recoveryHideFinal;
      record.updatedAtMs = Date.now();
      this.write(key, record);
    } catch (error) {
      if (io.isWithdrawn(error)) {
        record.withdrawn = true;
        this.write(key, record);
        throw new ReplyCardWithdrawnError();
      }
      throw error;
    }
    return evidence;
  }
}
