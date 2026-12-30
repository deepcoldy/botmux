import { matchesPersonalPeer, personalBridgeAudience } from './personal-substitute-reply-plan.js';
import { createHash } from 'node:crypto';
import { getBot } from '../bot-registry.js';
import { readGlobalConfig } from '../global-config.js';
import type { SubstituteOwnerTurnPolicy } from '../types.js';
import { logger } from '../utils/logger.js';
import { resolveEffectivePluginIds } from './plugins/effective.js';
import { createImUserBridgeGateway, type ImUserBridgeGateway } from './plugins/im-user-bridge/gateway.js';
import type { DaemonSession } from './types.js';

interface Target {
  appId: string;
  chatId: string;
  messageId: string;
  bridgePluginId: string;
}

interface Turn extends Target {
  turnKey: string;
  sessionId?: string;
  tail: Promise<void>;
  probe?: AbortController;
  attempted: boolean;
  reactionId?: string;
  stopped: boolean;
  delivered: boolean;
  interrupted?: boolean;
  expiry?: NodeJS.Timeout;
}

function target(appId: string, chatId: string, policy?: SubstituteOwnerTurnPolicy): Target | undefined {
  const bridge = policy?.personalBridge;
  const source = bridge?.source;
  const audience = source ? personalBridgeAudience(source, true) : undefined;
  const allowOwnerInColleagueChat = source?.nativeP2p === true
    && source.prefixedRequest === true
    && !source.ownerSelfChat
    && audience === 'internal'
    && !!policy?.personalOwner?.openId
    && source.senderOpenId === policy.personalOwner.openId;
  if (!policy?.personal || policy.transport !== 'platform' || !bridge || !source || !audience || !source.reactionPluginId
    || (source.chatType !== 'group' && !source.ownerSelfChat && !source.p2pPeer)
    || (source.p2pPeer && (source.chatType !== 'p2p' || source.chatId !== chatId || bridge.providerChatId !== chatId
      || !matchesPersonalPeer(source.p2pPeer, chatId,
      source.senderOpenId, policy.personalOwner?.openId, !!source.ownerSelfChat, {
        external: audience === 'external', allowExternal: true, allowOwnerInColleagueChat,
      })))
    || (bridge.openChatId ?? bridge.providerChatId) !== chatId) return;
  return { appId, chatId, messageId: source.messageId, bridgePluginId: source.reactionPluginId };
}

const key = (appId: string, chatId: string, messageId: string) => JSON.stringify([appId, chatId, messageId]);
const timeoutMs = 5000;

/** Presentation only. A receipt may arrive after a pending approval, a worker
 * terminal or recovery. Only the frozen original message can be upgraded. */
export class PersonalSubstituteReactions {
  private readonly turns = new Map<string, Turn>();

  constructor(
    private readonly react: ImUserBridgeGateway['react'] = (...args) => createImUserBridgeGateway().react(...args),
    private readonly enabled = (appId: string) => resolveEffectivePluginIds(getBot(appId).config, readGlobalConfig()),
  ) {}

  private remember(input: Target, sessionId?: string): Turn {
    const id = key(input.appId, input.chatId, input.messageId);
    const turn: Turn = {
      ...input, sessionId, turnKey: createHash('sha256').update(id).digest('hex'),
      tail: Promise.resolve(), stopped: false, attempted: false, delivered: false,
    };
    this.turns.set(id, turn);
    // Bound unfinished UI state even for a lost terminal, before the plugin's
    // 24-hour ownership horizon. Keep settled keys across inbound replay.
    turn.expiry = setTimeout(() => this.stop(turn), 23 * 3600_000);
    turn.expiry.unref();
    return turn;
  }

  begin(appId: string, chatId: string, messageId: string, policy?: SubstituteOwnerTurnPolicy, sessionId?: string): void {
    const input = target(appId, chatId, policy);
    if (!input || input.messageId !== messageId || this.turns.has(key(appId, chatId, messageId))) return;
    const turn = this.remember(input, sessionId);
    turn.tail = turn.tail.then(async () => {
      if (!turn.stopped) await this.issue(turn, 'add', 'OnIt');
    });
  }

  /** Never treat CLI completion, a card, or a journal ACK as platform success. */
  delivered(appId: string, chatId: string, policy?: SubstituteOwnerTurnPolicy): void {
    const input = target(appId, chatId, policy);
    if (!input) return;
    const turn = this.turns.get(key(appId, chatId, input.messageId)) ?? this.remember(input);
    if (turn.delivered || turn.interrupted || turn.bridgePluginId !== input.bridgePluginId) return;
    this.stop(turn);
    turn.delivered = true;
    turn.tail = turn.tail.then(async () => {
      if (!turn.interrupted) await this.issue(turn, 'add', 'DONE');
    });
  }

  end(appId: string, chatId: string, messageId: string): void {
    const turn = this.turns.get(key(appId, chatId, messageId));
    if (turn) this.stop(turn);
  }

  endWorkerTurn(ds: DaemonSession, turnId: string, interrupted = false): void {
    if (!ds.session.substitutePersonalBridge) return;
    const source = ds.session.replyTargets?.[turnId]?.substituteOwnerPolicy?.personalBridge?.source;
    const turn = this.turns.get(key(ds.larkAppId, ds.chatId, source?.messageId ?? turnId));
    if (!turn || turn.sessionId !== ds.session.sessionId) return;
    if (interrupted) turn.interrupted = true;
    this.stop(turn);
  }

  endSession(sessionId: string): void {
    for (const turn of this.turns.values()) if (turn.sessionId === sessionId) this.stop(turn);
  }

  private stop(turn: Turn): void {
    if (turn.stopped) return;
    turn.stopped = true;
    clearTimeout(turn.expiry);
    turn.expiry = setTimeout(() => this.turns.delete(key(turn.appId, turn.chatId, turn.messageId)), 24 * 3600_000);
    turn.expiry.unref();
    // Until the actual POST, cancellation costs no write and needs no undo.
    if (!turn.attempted) turn.probe?.abort();
    else turn.tail = turn.tail.then(async () => {
      // An ambiguous add is not proof of ownership. A legacy plugin may
      // interpret remove without a handle as removing any matching emoji.
      if (turn.reactionId) await this.issue(turn, 'remove', 'OnIt');
    });
  }

  private async issue(turn: Turn, action: 'add' | 'remove', emojiType: 'OnIt' | 'DONE'): Promise<void> {
    const opening = action === 'add' && emojiType === 'OnIt';
    const controller = new AbortController();
    if (opening) turn.probe = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    try {
      const { signal } = controller;
      const result = await Promise.race([
        new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
        this.react('lark', {
          platform: 'lark', chatId: turn.chatId, messageId: turn.messageId,
          emojiType, action, turnKey: turn.turnKey,
          ...(action === 'remove' && turn.reactionId ? { reactionId: turn.reactionId } : {}),
        }, {
          enabledPluginIds: this.enabled(turn.appId), bridgePluginId: turn.bridgePluginId, signal, timeoutMs,
          ...(opening ? { onDispatch: () => { turn.attempted = true; } } : {}),
        }),
      ]);
      if (result.ok) {
        if (opening) turn.reactionId = result.reactionId;
      } else logger.debug('[personal-substitute] status reaction unavailable');
    } catch {
      // Never propagate arbitrary provider/CLI errors or user identifiers.
      logger.debug('[personal-substitute] status reaction skipped');
    } finally {
      clearTimeout(timer);
      if (opening) turn.probe = undefined;
    }
  }
}

export const personalSubstituteReactions = new PersonalSubstituteReactions();
