import { matchesPersonalPeer, personalBridgeAudience } from './personal-substitute-reply-plan.js';
import { getBot } from '../bot-registry.js';
import { readGlobalConfig } from '../global-config.js';
import type { SubstituteOwnerTurnPolicy } from '../types.js';
import { logger } from '../utils/logger.js';
import {
  DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI,
  DEFAULT_NATIVE_P2P_REACTION_EMOJI,
  resolvePersonalSubstituteReactionConfig,
  type ResolvedPersonalSubstituteReactionConfig,
} from './personal-substitute-config.js';
import * as ownerBotUserSend from './owner-bot-user-send.js';
import type {
  addOwnerReactionViaPrivateBot,
  deleteOwnerReactionViaPrivateBot,
  OwnerBotUserBot,
} from './owner-bot-user-send.js';
import type { DaemonSession } from './types.js';

interface Target {
  appId: string;
  chatId: string;
  messageId: string;
  ownerOpenId: string;
  frozenReaction?: ResolvedPersonalSubstituteReactionConfig;
}

interface Turn extends Target {
  reaction: ResolvedPersonalSubstituteReactionConfig;
  sessionId?: string;
  turnId?: string;
  tail: Promise<void>;
  attempted: boolean;
  deliveryInFlight: number;
  reactionId?: string;
  addedEmojiType?: string;
  stopped: boolean;
  delivered: boolean;
  interrupted?: boolean;
  /** Questions its CLI took into this turn; they get no answer of their own. */
  folded?: Turn[];
  expiry?: NodeJS.Timeout;
}

export interface PersonalSubstituteReactionsDeps {
  addReaction?: typeof addOwnerReactionViaPrivateBot;
  deleteReaction?: typeof deleteOwnerReactionViaPrivateBot;
  getBotConfig?: (appId: string) => (OwnerBotUserBot & { silentTurnReactions?: boolean }) | undefined;
  readReactionConfig?: () => ResolvedPersonalSubstituteReactionConfig;
  timeoutMs?: number;
}

function frozenReactionFromPolicy(
  policy: SubstituteOwnerTurnPolicy,
): ResolvedPersonalSubstituteReactionConfig | undefined {
  if (policy.personalReaction) return policy.personalReaction;
  if (policy.privateBotReactionEmoji) {
    return {
      enabled: true,
      processingEmoji: policy.privateBotReactionEmoji,
      doneEmoji: policy.privateBotDoneReactionEmoji !== undefined
        ? (policy.privateBotDoneReactionEmoji.trim() || null)
        : DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI,
    };
  }
  return undefined;
}

function target(
  appId: string,
  chatId: string,
  messageId: string | undefined,
  policy?: SubstituteOwnerTurnPolicy,
): Target | undefined {
  if (!policy?.personal) return;
  const ownerOpenId = policy.personalOwner?.openId?.trim();
  if (!ownerOpenId) return;
  if (policy.transport !== 'platform' && policy.transport !== 'private-bot' && policy.transport !== 'plugin') return;
  const frozenReaction = frozenReactionFromPolicy(policy);
  const bridge = policy.personalBridge;
  if (bridge) {
    if ((bridge.openChatId ?? bridge.providerChatId) !== chatId) return;
    const source = bridge.source;
    if (source) {
      const isNative = source.nativeP2p === true || source.nativeGroup === true;
      if (!isNative) {
        const audience = personalBridgeAudience(source, true);
        if (!audience) return;
        if (source.chatType !== 'group' && !source.ownerSelfChat && !source.p2pPeer) return;
        if (source.p2pPeer && (source.chatType !== 'p2p' || source.chatId !== chatId || bridge.providerChatId !== chatId
          || !matchesPersonalPeer(source.p2pPeer, chatId,
            source.senderOpenId, ownerOpenId, !!source.ownerSelfChat, {
              external: audience === 'external', allowExternal: true,
            }))) return;
      }
      const boundMessageId = source.messageId;
      if (!boundMessageId?.startsWith('om_')) return;
      if (messageId !== undefined && boundMessageId !== messageId) return;
      return { appId, chatId, messageId: boundMessageId, ownerOpenId, frozenReaction };
    }
    // Bridge without structured source (e.g. legacy transport: 'plugin' without replyPlan).
    if (!messageId?.startsWith('om_')) return;
    return { appId, chatId, messageId, ownerOpenId, frozenReaction };
  }
  if (!messageId?.startsWith('om_')) return;
  return { appId, chatId, messageId, ownerOpenId, frozenReaction };
}

const key = (appId: string, chatId: string, messageId: string) => JSON.stringify([appId, chatId, messageId]);
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Presentation-only status reactions for personal-substitute turns, issued
 * strictly by BotMux through the target private Bot's owner `user_access_token`
 * (`addOwnerReactionViaPrivateBot` / `deleteOwnerReactionViaPrivateBot`).
 *
 * Prerequisites & guarantees:
 * - Requires owner OAuth scope `im:message.reactions:write_only` (or `im:message`)
 *   on the private Bot; missing scope/token fails closed locally without network
 *   I/O, never throws, never blocks reply delivery, and never falls back to the
 *   Bot's `tenant_access_token`.
 * - Feishu OpenAPI `POST/DELETE /open-apis/im/v1/messages/:id/reactions` with
 *   `user_access_token` only requires the owner user to belong to the chat, not
 *   the private Bot — so bot-less groups received from pure `["status","inbound"]`
 *   plugins work identically to native P2P/group turns without plugin `/react`.
 * - Only removes reactions by the exact `reactionId` returned for this turn.
 */
export class PersonalSubstituteReactions {
  private readonly turns = new Map<string, Turn>();
  private readonly addReaction: typeof addOwnerReactionViaPrivateBot;
  private readonly deleteReaction: typeof deleteOwnerReactionViaPrivateBot;
  private readonly getBotConfig: (appId: string) => (OwnerBotUserBot & { silentTurnReactions?: boolean }) | undefined;
  private readonly readReactionConfig: () => ResolvedPersonalSubstituteReactionConfig;
  private readonly timeoutMs: number;

  constructor(deps: PersonalSubstituteReactionsDeps = {}) {
    this.addReaction = deps.addReaction ?? ((...args) => ownerBotUserSend.addOwnerReactionViaPrivateBot(...args));
    this.deleteReaction = deps.deleteReaction ?? ((...args) => ownerBotUserSend.deleteOwnerReactionViaPrivateBot(...args));
    this.getBotConfig = deps.getBotConfig ?? (appId => {
      try { return getBot(appId).config; } catch { return undefined; }
    });
    this.readReactionConfig = deps.readReactionConfig ?? (() =>
      resolvePersonalSubstituteReactionConfig(readGlobalConfig().personalSubstitute));
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private resolveReaction(input: Target): ResolvedPersonalSubstituteReactionConfig {
    const bot = this.getBotConfig(input.appId);
    if (bot?.silentTurnReactions === true) {
      return { enabled: false, processingEmoji: DEFAULT_NATIVE_P2P_REACTION_EMOJI, doneEmoji: null };
    }
    return input.frozenReaction ?? this.readReactionConfig();
  }

  private remember(
    input: Target,
    reaction: ResolvedPersonalSubstituteReactionConfig,
    sessionId?: string,
    turnId?: string,
  ): Turn {
    const id = key(input.appId, input.chatId, input.messageId);
    const turn: Turn = {
      ...input, reaction, sessionId, turnId: turnId ?? input.messageId,
      tail: Promise.resolve(), stopped: false, attempted: false, deliveryInFlight: 0, delivered: false,
    };
    this.turns.set(id, turn);
    // Bound unfinished UI state even for a lost terminal. Keep settled keys
    // across inbound replay for 24h.
    turn.expiry = setTimeout(() => this.stop(turn), 23 * 3600_000);
    turn.expiry.unref();
    return turn;
  }

  private findWorkerTurn(ds: DaemonSession, turnId: string): Turn | undefined {
    if (!ds.session.substitutePersonalBridge && !ds.session.substitutePersonalSession) return undefined;
    const source = ds.session.replyTargets?.[turnId]?.substituteOwnerPolicy?.personalBridge?.source;
    const direct = this.turns.get(key(ds.larkAppId, ds.chatId, source?.messageId ?? turnId));
    if (direct && direct.sessionId === ds.session.sessionId) return direct;
    for (const candidate of this.turns.values()) {
      if (candidate.sessionId === ds.session.sessionId
          && candidate.appId === ds.larkAppId
          && candidate.chatId === ds.chatId
          && (candidate.turnId === turnId || candidate.messageId === turnId)) {
        return candidate;
      }
    }
    return undefined;
  }

  begin(
    appId: string,
    chatId: string,
    messageId: string,
    policy?: SubstituteOwnerTurnPolicy,
    sessionId?: string,
    turnId?: string,
  ): void {
    const input = target(appId, chatId, messageId, policy);
    if (!input || this.turns.has(key(appId, chatId, input.messageId))) return;
    const reaction = this.resolveReaction(input);
    const turn = this.remember(input, reaction, sessionId, turnId);
    if (!reaction.enabled) return;
    turn.tail = turn.tail.then(async () => {
      if (!turn.stopped) await this.issueAdd(turn, turn.reaction.processingEmoji, true);
    });
  }

  /** Hold non-interrupted idle/terminal cleanup while a final owner delivery
   * HTTP request is still in flight, so same-emoji reactions stay in place and
   * DONE is never raced away by an early screen_update(idle). */
  beginWorkerDelivery(ds: DaemonSession, turnId: string): () => void {
    const turn = this.findWorkerTurn(ds, turnId);
    if (!turn) return () => {};
    turn.deliveryInFlight += 1;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      turn.deliveryInFlight = Math.max(0, turn.deliveryInFlight - 1);
      if (turn.deliveryInFlight === 0) this.stop(turn);
    };
  }

  /** Never treat CLI completion, a card, a draft, or a journal ACK as platform success. */
  delivered(appId: string, chatId: string, policy?: SubstituteOwnerTurnPolicy, messageId?: string): void {
    const input = target(appId, chatId, messageId, policy);
    if (!input) return;
    const existing = this.turns.get(key(appId, chatId, input.messageId));
    const turn = existing ?? this.remember(input, this.resolveReaction(input));
    if (turn.ownerOpenId === input.ownerOpenId) this.settleDelivered(turn);
  }

  private settleDelivered(turn: Turn): void {
    if (turn.delivered || turn.interrupted) return;
    for (const member of turn.folded ?? []) this.settleDelivered(member);
    if (!turn.reaction.enabled) {
      this.stop(turn);
      turn.delivered = true;
      return;
    }
    this.markSettled(turn);
    turn.delivered = true;
    turn.tail = turn.tail.then(async () => {
      const doneEmoji = turn.reaction.doneEmoji;
      if (turn.interrupted) {
        if (turn.reactionId) await this.issueRemove(turn);
        return;
      }
      // Same emoji already placed on the message: keep it in place without a
      // redundant delete + re-add. Clear reactionId so a late end() cannot remove it.
      if (doneEmoji !== null && turn.reactionId && turn.addedEmojiType === doneEmoji) {
        turn.reactionId = undefined;
        turn.addedEmojiType = undefined;
        return;
      }
      const processingRemoved = !turn.reactionId || await this.issueRemove(turn);
      // Never leave two different status markers on the source message. The
      // exact processing reaction id remains available for bounded retry.
      if (!processingRemoved) return;
      if (!turn.interrupted && doneEmoji !== null) {
        await this.issueAdd(turn, doneEmoji, false);
      }
    });
  }

  end(appId: string, chatId: string, messageId: string): void {
    const turn = this.turns.get(key(appId, chatId, messageId));
    if (turn) this.stop(turn);
  }

  endWorkerTurn(ds: DaemonSession, turnId: string, interrupted = false): void {
    const turn = this.findWorkerTurn(ds, turnId);
    if (!turn) return;
    if (interrupted) {
      if (!turn.delivered) turn.interrupted = true;
      this.stop(turn);
      return;
    }
    // Defer ordinary idle/terminal removal while deliverFinalOutput is still
    // awaiting sendOwner(); the delivery callback settles either delivered() or stop().
    if (turn.deliveryInFlight > 0) return;
    this.stop(turn);
  }

  /** Whether this daemon has seen the turn, finished or not. */
  isKnown(ds: DaemonSession, turnId: string): boolean {
    return this.findWorkerTurn(ds, turnId) !== undefined;
  }

  /** The answer of `hostTurnId`, sent already or not, is the answer of these too. */
  fold(ds: DaemonSession, hostTurnId: string, turnIds: readonly string[]): void {
    const host = this.findWorkerTurn(ds, hostTurnId);
    if (!host) return;
    host.folded = turnIds.map(turnId => this.findWorkerTurn(ds, turnId))
      .filter((turn): turn is Turn => !!turn && turn !== host && !turn.folded);
    if (host.delivered) for (const member of host.folded) this.settleDelivered(member);
  }

  foldedTurnIds(ds: DaemonSession, hostTurnId: string): string[] {
    return (this.findWorkerTurn(ds, hostTurnId)?.folded ?? []).map(turn => turn.turnId ?? turn.messageId);
  }

  /** `sending` also counts an answer that is on its way out. */
  isAnswered(ds: DaemonSession, turnId: string, sending = false): boolean {
    const source = ds.session.replyTargets?.[turnId]?.substituteOwnerPolicy?.personalBridge?.source;
    const turn = this.turns.get(key(ds.larkAppId, ds.chatId, source?.messageId ?? turnId));
    return turn?.delivered === true || (sending && !!turn?.deliveryInFlight);
  }

  /** The CLI says which turn it is on. One accepted before this daemon started is
   * not known here until then. `waiting`: the next worker is about to write it,
   * so it is open again although the worker that took it ended. */
  track(ds: DaemonSession, turnId: string, waiting = false): void {
    const policy = ds.session.replyTargets?.[turnId]?.substituteOwnerPolicy;
    const input = target(ds.larkAppId, ds.chatId, policy?.personalBridge?.source?.messageId ?? turnId, policy);
    if (!input) return;
    const known = this.turns.get(key(input.appId, input.chatId, input.messageId));
    if (known && !(waiting && known.stopped && !known.delivered && !known.interrupted)) return;
    clearTimeout(known?.expiry);
    this.remember(input, this.resolveReaction(input), ds.session.sessionId, turnId);
  }

  /** Its CLI failed it and is given it once more. */
  reopen(ds: DaemonSession, turnId: string): void {
    const turn = this.findWorkerTurn(ds, turnId);
    if (!turn) { this.track(ds, turnId); return; }
    if (turn.delivered) return;
    turn.stopped = false;
    turn.interrupted = undefined;
    clearTimeout(turn.expiry);
    turn.expiry = setTimeout(() => this.stop(turn), 23 * 3600_000);
    turn.expiry.unref();
  }

  /** Turns this session accepted and has not finished: neither answered, nor
   * being answered right now, nor ended by its CLI. Read it before the worker is
   * retired, which ends them all. */
  unanswered(ds: DaemonSession): string[] {
    return [...this.turns.values()]
      .filter(turn => turn.sessionId === ds.session.sessionId && !turn.stopped && !turn.delivered && turn.deliveryInFlight === 0)
      .map(turn => turn.turnId ?? turn.messageId);
  }

  endSession(sessionId: string): void {
    for (const turn of this.turns.values()) if (turn.sessionId === sessionId) this.stop(turn);
  }

  private markSettled(turn: Turn): void {
    if (turn.stopped) return;
    turn.stopped = true;
    clearTimeout(turn.expiry);
    turn.expiry = setTimeout(() => this.turns.delete(key(turn.appId, turn.chatId, turn.messageId)), 24 * 3600_000);
    turn.expiry.unref();
  }

  private stop(turn: Turn): void {
    if (turn.stopped) return;
    this.markSettled(turn);
    // If the opening POST has not started yet, turn.stopped suppresses it in
    // turn.tail without issuing any write. Once started, wait for the bounded
    // add attempt to settle and delete only by its exact returned reactionId.
    if (turn.attempted) {
      turn.tail = turn.tail.then(async () => {
        if (turn.reactionId) await this.issueRemove(turn);
      });
    }
  }

  private async issueAdd(turn: Turn, emojiType: string, opening: boolean): Promise<void> {
    const bot = this.getBotConfig(turn.appId);
    if (!bot) return;
    const controller = new AbortController();
    if (opening) turn.attempted = true;
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref();
    try {
      const { signal } = controller;
      const result = await Promise.race([
        new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
        this.addReaction({
          bot,
          openId: turn.ownerOpenId,
          messageId: turn.messageId,
          emojiType,
          signal,
          timeoutMs: this.timeoutMs,
        }),
      ]);
      if (result?.ok) {
        if (opening && result.reactionId) {
          turn.reactionId = result.reactionId;
          turn.addedEmojiType = emojiType;
        }
      } else {
        logger.debug('[personal-substitute] status reaction unavailable');
      }
    } catch {
      // Never propagate provider errors or user/message identifiers.
      logger.debug('[personal-substitute] status reaction skipped');
    } finally {
      clearTimeout(timer);
    }
  }

  private async issueRemove(turn: Turn): Promise<boolean> {
    const reactionId = turn.reactionId;
    if (!reactionId) return true;
    const bot = this.getBotConfig(turn.appId);
    if (!bot) return false;
    // DELETE is idempotent by the exact provider reaction id. Retain that id
    // until removal is acknowledged so a transient 429/network/timeout cannot
    // strand the processing marker or lose its only cleanup handle.
    const retryDelaysMs = [1_000, 2_000] as const;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      if (attempt > 0) {
        await new Promise<void>(resolve => {
          const retry = setTimeout(resolve, retryDelaysMs[attempt - 1]);
          retry.unref();
        });
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref();
      try {
        const { signal } = controller;
        const result = await Promise.race([
          new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
          this.deleteReaction({
            bot,
            openId: turn.ownerOpenId,
            messageId: turn.messageId,
            reactionId,
            signal,
            timeoutMs: this.timeoutMs,
          }),
        ]);
        if (result?.ok) {
          if (turn.reactionId === reactionId) {
            turn.reactionId = undefined;
            turn.addedEmojiType = undefined;
          }
          return true;
        }
      } catch {
        // Retry below; provider details and user/message ids stay out of logs.
      } finally {
        clearTimeout(timer);
      }
    }
    logger.debug('[personal-substitute] status reaction removal unavailable after bounded retries');
    return false;
  }
}

export const personalSubstituteReactions = new PersonalSubstituteReactions();
