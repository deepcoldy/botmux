/**
 * Interactive Feishu confirmation card & callback handler for unattended
 * bot-to-bot round governance (`botRounds.mode === 'confirm' | 'pause'`).
 *
 * Security invariants:
 *  - Never `<at>`-mentions any bot in the card body (prevents self-poking).
 *  - Only authorized humans (bot admin OR a non-blocked human with valid
 *    `canTalk` in the chat) may operate buttons; unauthorized/blocked users
 *    and bot identities are rejected with a toast and zero state mutation.
 *  - Strict binding of `(app_id, chat_id, topic_key, peer_key, nonce,
 *    card_message_id)` + 24h TTL prevents forgery, cross-chat replay, stale
 *    re-submission, and duplicate clicks.
 *  - Stopping or hitting the limit NEVER revokes talk authorization; it only
 *    gates unattended automatic rounds in the current topic until a trusted
 *    human speaks or approves continuation.
 */
import type { BotRoundMode } from '../../core/group-chat-policy.js';
import { localeForBot, t, type Locale } from '../../i18n/index.js';
import {
  getBotRoundGuardStore,
  type BotRoundConfirmAction,
  type BotRoundGuardStore,
  type CoHostedPeerPolicy,
} from '../../services/bot-round-guard.js';
import { cardHeaderTemplateFirst, larkMdDiv, wideCard } from './card-primitives.js';

export const BOT_ROUND_CONTINUE_ACTION = 'bot_round_continue';
export const BOT_ROUND_EXEMPT_ACTION = 'bot_round_exempt';
export const BOT_ROUND_STOP_ACTION = 'bot_round_stop';

export function isBotRoundConfirmAction(action: unknown): action is
  | typeof BOT_ROUND_CONTINUE_ACTION
  | typeof BOT_ROUND_EXEMPT_ACTION
  | typeof BOT_ROUND_STOP_ACTION {
  return action === BOT_ROUND_CONTINUE_ACTION
    || action === BOT_ROUND_EXEMPT_ACTION
    || action === BOT_ROUND_STOP_ACTION;
}

function escapeMd(raw: string): string {
  return raw.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

export interface BotRoundConfirmCardInput {
  appId: string;
  chatId: string;
  topicKey: string;
  peerKey: string;
  peerName?: string;
  nonce: string;
  completedRounds: number;
  budgetRounds: number;
  continueStep: number;
  heldCount: number;
  locale?: Locale;
}

export function buildBotRoundConfirmCard(input: BotRoundConfirmCardInput): string {
  const loc = input.locale;
  const peerLabel = escapeMd((input.peerName ?? '').trim() || input.peerKey.slice(0, 14));
  const baseValue = {
    app_id: input.appId,
    chat_id: input.chatId,
    topic_key: input.topicKey,
    peer_key: input.peerKey,
    nonce: input.nonce,
  };
  const body = t('card.bot_round.body', {
    peer: peerLabel,
    completed: input.completedRounds,
    budget: input.budgetRounds,
    held: input.heldCount,
  }, loc);
  const note = t('card.bot_round.note', undefined, loc);

  const card = wideCard({
    header: cardHeaderTemplateFirst('orange', t('card.bot_round.title', undefined, loc)),
    elements: [
      larkMdDiv(body),
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            type: 'primary',
            text: { tag: 'plain_text', content: t('card.bot_round.btn_continue', { step: input.continueStep }, loc) },
            value: { action: BOT_ROUND_CONTINUE_ACTION, ...baseValue },
          },
          {
            tag: 'button',
            type: 'default',
            text: { tag: 'plain_text', content: t('card.bot_round.btn_exempt', undefined, loc) },
            value: { action: BOT_ROUND_EXEMPT_ACTION, ...baseValue },
          },
          {
            tag: 'button',
            type: 'danger',
            text: { tag: 'plain_text', content: t('card.bot_round.btn_stop', undefined, loc) },
            value: { action: BOT_ROUND_STOP_ACTION, ...baseValue },
          },
        ],
      },
      {
        tag: 'note',
        elements: [{ tag: 'lark_md', content: note }],
      },
    ],
  });
  return JSON.stringify(card);
}

export function buildBotRoundResultCard(input: {
  action: BotRoundConfirmAction;
  completedRounds: number;
  newBudget?: number;
  continueStep?: number;
  peerName?: string;
  locale?: Locale;
}): Record<string, unknown> {
  const loc = input.locale;
  const peerLabel = escapeMd((input.peerName ?? '').trim() || '');
  let content: string;
  let template: 'green' | 'grey' = 'green';

  if (input.action === 'continue') {
    content = t('card.bot_round.result_continue', {
      peer: peerLabel,
      step: input.continueStep ?? 10,
      budget: input.newBudget ?? (input.completedRounds + (input.continueStep ?? 10)),
    }, loc);
  } else if (input.action === 'exempt') {
    content = t('card.bot_round.result_exempt', { peer: peerLabel }, loc);
  } else {
    template = 'grey';
    content = t('card.bot_round.result_stop', { peer: peerLabel }, loc);
  }

  return wideCard({
    header: cardHeaderTemplateFirst(template, t('card.bot_round.title', undefined, loc)),
    elements: [
      larkMdDiv(content),
      {
        tag: 'note',
        elements: [{ tag: 'lark_md', content: t('card.bot_round.result_note', undefined, loc) }],
      },
    ],
  });
}

export function buildBotRoundPauseNoticeText(input: {
  peerName?: string;
  peerKey: string;
  limit: number;
  locale?: Locale;
}): string {
  const peer = (input.peerName ?? '').trim() || input.peerKey.slice(0, 14);
  return t('bot_round.paused_notice', { peer, limit: input.limit }, input.locale);
}

export interface BotRoundCardActionDeps {
  dataDir: string;
  store?: BotRoundGuardStore;
  isAuthorizedHuman(input: {
    larkAppId: string;
    chatId: string;
    operatorOpenId: string;
    operatorUnionId?: string;
  }): boolean;
  /** Optional list of other co-hosted bots in this chat where this human is also authorized. */
  listAuthorizedCoHostedPeers?(input: {
    excludeAppId: string;
    chatId: string;
    operatorOpenId: string;
    operatorUnionId?: string;
  }): CoHostedPeerPolicy[];
  /** Optional live policy mode lookup; rejects stale cards when mode is no longer `'confirm'`. */
  getCurrentPolicyMode?(larkAppId: string, chatId: string): BotRoundMode | undefined;
  /** Optional cross-daemon trigger to wake a co-hosted peer bot to claim & replay its approved held rows. */
  notifyPeerReplay?(peerAppId: string, nonce: string): void;
  replayHeldMessage?(payload: unknown, larkAppId: string): void;
  localeForBot?: (larkAppId: string) => Locale;
  now?: () => number;
}

export interface BotRoundCardActionData {
  operator?: { open_id?: string; union_id?: string };
  action?: { value?: Record<string, unknown> };
  context?: { open_chat_id?: string; open_message_id?: string };
  open_message_id?: string;
}

function mapActionToGuardOp(action: string): BotRoundConfirmAction | null {
  if (action === BOT_ROUND_CONTINUE_ACTION) return 'continue';
  if (action === BOT_ROUND_EXEMPT_ACTION) return 'exempt';
  if (action === BOT_ROUND_STOP_ACTION) return 'stop';
  return null;
}

/**
 * Handle a Feishu interactive card click on a bot-round confirmation card.
 * Returns either a `{ toast }` error/rejection or an in-place updated card object.
 */
export function handleBotRoundConfirmCardAction(
  data: BotRoundCardActionData,
  larkAppId: string,
  deps: BotRoundCardActionDeps,
): any {
  const value = data.action?.value;
  const rawAction = typeof value?.action === 'string' ? value.action : '';
  const op = mapActionToGuardOp(rawAction);
  if (!op) return undefined;

  const loc = (deps.localeForBot ?? localeForBot)(larkAppId);
  const appId = typeof value?.app_id === 'string' ? value.app_id : '';
  const chatId = typeof value?.chat_id === 'string' ? value.chat_id : '';
  const topicKey = typeof value?.topic_key === 'string' ? value.topic_key : '';
  const peerKey = typeof value?.peer_key === 'string' ? value.peer_key : '';
  const nonce = typeof value?.nonce === 'string' ? value.nonce : '';

  if (!appId || !chatId || !topicKey || !peerKey || !nonce || appId !== larkAppId) {
    return { toast: { type: 'error', content: t('card.bot_round.toast_expired', undefined, loc) } };
  }

  const contextChatId = data.context?.open_chat_id;
  if (contextChatId && contextChatId !== chatId) {
    return { toast: { type: 'error', content: t('card.bot_round.toast_expired', undefined, loc) } };
  }

  const operatorOpenId = data.operator?.open_id;
  if (!operatorOpenId || !operatorOpenId.startsWith('ou_')) {
    return { toast: { type: 'error', content: t('card.bot_round.toast_unauthorized', undefined, loc) } };
  }

  if (!deps.isAuthorizedHuman({
    larkAppId,
    chatId,
    operatorOpenId,
    operatorUnionId: data.operator?.union_id,
  })) {
    return { toast: { type: 'error', content: t('card.bot_round.toast_unauthorized', undefined, loc) } };
  }

  const cardMessageId = data.open_message_id ?? data.context?.open_message_id;
  const store = deps.store ?? getBotRoundGuardStore(deps.dataDir);
  const currentPolicyMode = deps.getCurrentPolicyMode?.(appId, chatId);
  const coHostedPeers = deps.listAuthorizedCoHostedPeers?.({
    excludeAppId: appId,
    chatId,
    operatorOpenId,
    operatorUnionId: data.operator?.union_id,
  });
  const result = store.resolveConfirmAction({
    appId,
    chatId,
    topicKey,
    peerKey,
    nonce,
    action: op,
    cardMessageId,
    currentPolicyMode,
    coHostedPeers,
    now: deps.now?.(),
  });

  if (!result.ok) {
    return { toast: { type: 'error', content: t('card.bot_round.toast_expired', undefined, loc) } };
  }

  if (result.heldPayloads.length > 0 && deps.replayHeldMessage) {
    for (const payload of result.heldPayloads) {
      try {
        deps.replayHeldMessage(payload, larkAppId);
      } catch {
        // Replay errors are logged by the dispatcher callback; card settlement remains atomic.
      }
    }
  }
  if (result.peerReplayTargets && result.peerReplayTargets.length > 0) {
    for (const target of result.peerReplayTargets) {
      if (deps.notifyPeerReplay) {
        try {
          deps.notifyPeerReplay(target.appId, target.nonce);
        } catch { /* best effort cross-daemon wakeup; rows stay durable in SQLite */ }
      } else if (deps.replayHeldMessage) {
        const peerPayloads = store.claimApprovedHeldMessages(target.appId, target.nonce);
        for (const payload of peerPayloads) {
          try {
            deps.replayHeldMessage(payload, target.appId);
          } catch { /* ignore */ }
        }
      }
    }
  }

  return buildBotRoundResultCard({
    action: result.action,
    completedRounds: result.completedRounds,
    newBudget: result.newBudget,
    continueStep: result.continueStep,
    peerName: result.peerName,
    locale: loc,
  });
}
