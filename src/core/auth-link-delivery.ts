/**
 * Authorization links go to the person who asked, privately — never into a
 * group.
 *
 * A device-code or OAuth link is bound to a pending authorization flow, not to
 * a person: whoever opens it and approves hands THEIR identity to the bot.
 * Posted in a group (one public topic in a ~5000-member group did exactly this),
 * any reader can complete someone else's request with their own account.
 *
 * So in any chat that is not a one-to-one chat with the bot, the link is sent
 * as a direct message to the initiator (Lark opens the 1:1 chat on first send)
 * and the group only learns that it was sent. When Feishu refuses the DM
 * because the person is outside the bot's availability, the same message goes
 * to the person from the platform bot (bound hosts). Otherwise the link goes in
 * a card only the initiator can see in this group, where the chat supports one
 * (plain groups; topic groups refuse it). Failing all of these, the group is
 * told why — for an availability refusal, that the bot's admins were asked to
 * add the person; for a card or message Feishu rejected, the error code to pass
 * on to them — and the link itself is never posted.
 */
import { t, type Locale } from '../i18n/index.js';
import { logger } from '../utils/logger.js';
import { getLarkGatePriorAttemptErrors } from '../im/lark/api-gate.js';
import { larkContentRejectionCode } from '../im/lark/content-audit.js';
import { extractLarkBusinessCode, LARK_CODE_USER_OUT_OF_AVAILABILITY } from '../im/lark/lark-errors.js';

export type AuthLinkDelivery = 'inline' | 'dm' | 'platform_dm' | 'ephemeral' | 'dm_failed' | 'content_rejected' | 'out_of_range' | 'cancelled_before_write';

/** A queued egress fence refused before any provider write. Other errors
 * may follow provider acceptance and must retain the delivery claim. */
export class AuthLinkWriteCancelledError extends Error {
  constructor() { super('authorization context changed before write'); }
}

export interface OutOfRangeEscalation {
  /** This bot's name, as the person knows it. */
  botName: string;
  /** Hand `text` to the platform bot for a DM to the person (bound hosts only). */
  relayViaPlatform?: (text: string) => Promise<'sent' | 'undeliverable' | 'unavailable'>;
  /** Ask the bot's admins to add the person; true when at least one admin was told. */
  notifyAdmins: () => Promise<boolean>;
}

export interface AuthLinkDeliveryInput {
  /** True only for a one-to-one chat between the initiator and the bot. */
  privateChat: boolean;
  /** The initiator: the only person the link may reach. */
  openId: string | undefined;
  /** The full message carrying the link. */
  text: string;
  /** Reply in the conversation the request came from. */
  replyInPlace: (text: string) => Promise<unknown>;
  /** Send a direct message to `openId`. */
  sendDirect: (openId: string, text: string) => Promise<unknown>;
  /** Optional interactive card used for DM/ephemeral delivery. Platform relay
   *  remains text-only and still receives `text`. */
  card?: string;
  /** Send `cardJson` to `openId` only, inside the current group. */
  sendEphemeral?: (openId: string, cardJson: string) => Promise<unknown>;
  /** Out-of-availability escalation for this bot and person, built only after a 230013 refusal. */
  outOfRange?: () => OutOfRangeEscalation;
  locale?: Locale;
  /** The command the person should send in a private chat if the DM fails. */
  privateCommand?: string;
  /** Checked immediately before each provider write. No check is made after a
   * write starts: an error after provider acceptance has an unknown outcome. */
  isCurrent?: () => boolean;
}

export async function deliverAuthLink(input: AuthLinkDeliveryInput): Promise<AuthLinkDelivery> {
  if (input.privateChat) {
    if (input.isCurrent?.() === false) return 'cancelled_before_write';
    await input.replyInPlace(input.text);
    return 'inline';
  }
  // A failed write has an unknown outcome. Only cancellation before the first
  // attempted provider write is safe for callers to retry without dedup state.
  let providerAttempted = false;
  let lastError: unknown;
  // Kept from whichever attempt hit it: a later one can fail for another reason
  // (a topic group refuses every ephemeral card) and would hide the real cause.
  let rejectedCode: number | undefined;
  const attempt = async (send: () => Promise<unknown>): Promise<'sent' | 'failed' | 'cancelled'> => {
    if (input.isCurrent?.() === false) return 'cancelled';
    const previouslyAttempted=providerAttempted;
    providerAttempted = true;
    try { await send(); return 'sent'; }
    catch (error) {
      lastError = error;
      const code = larkContentRejectionCode(error);
      if (code !== undefined) {
        // Codes only: Feishu's message can quote the card, link included.
        const detail = /\bErrCode:\s*(\d+)/.exec(error instanceof Error ? error.message : String(error))?.[1];
        logger.warn(`[auth-link] Feishu rejected the authorization message: code=${code}${detail ? ` ErrCode=${detail}` : ''}`);
        rejectedCode ??= code;
      }
      // A retry fence can cancel after an earlier transient provider write.
      // That write has an unknown outcome, so its delivery claim must survive.
      if (error instanceof AuthLinkWriteCancelledError && getLarkGatePriorAttemptErrors(error).length === 0) {
        providerAttempted=previouslyAttempted; return 'cancelled';
      }
      return 'failed';
    }
  };
  let outOfRange: OutOfRangeEscalation | undefined;
  if (input.openId) {
    const openId = input.openId;
    // The link reached the person; failing to say so in the group must not
    // turn into "I could not message you".
    const direct = await attempt(() => input.sendDirect(openId, input.text));
    if (direct === 'sent') {
      await input.replyInPlace(t('auth_link.sent_privately', undefined, input.locale)).catch(() => undefined);
      return 'dm';
    }
    if (direct === 'cancelled') return 'cancelled_before_write';
    if (extractLarkBusinessCode(lastError) === LARK_CODE_USER_OUT_OF_AVAILABILITY) outOfRange = input.outOfRange?.();
    const relay = outOfRange?.relayViaPlatform;
    if (relay) {
      const relayed = await attempt(async () => {
        if (await relay(input.text) !== 'sent') throw new Error('platform relay not delivered');
      });
      if (relayed === 'sent') {
        await input.replyInPlace(t('auth_link.sent_by_platform', undefined, input.locale)).catch(() => undefined);
        return 'platform_dm';
      }
    }
    if (input.sendEphemeral) {
      const ephemeral = await attempt(() => input.sendEphemeral!(openId, input.card ?? authLinkCard(input.text)));
      if (ephemeral === 'sent') {
        await input.replyInPlace(t('auth_link.sent_ephemeral', undefined, input.locale)).catch(() => undefined);
        return 'ephemeral';
      }
    }
  }
  if (input.isCurrent?.() === false) return providerAttempted ? 'dm_failed' : 'cancelled_before_write';
  if (outOfRange) {
    const told = await outOfRange.notifyAdmins().catch(() => false);
    await input.replyInPlace(t(told ? 'auth_link.out_of_range_admins_told' : 'auth_link.out_of_range',
      { bot: outOfRange.botName }, input.locale));
    return 'out_of_range';
  }
  const command = input.privateCommand ?? '/login';
  if (rejectedCode !== undefined) {
    await input.replyInPlace(t('auth_link.content_rejected', { code: rejectedCode, command }, input.locale));
    return 'content_rejected';
  }
  await input.replyInPlace(t('auth_link.dm_failed', { command }, input.locale));
  return 'dm_failed';
}

/**
 * A private send for runs nobody attends: a direct message, and when that
 * cannot be delivered a card only `openId` sees in the task's chat. Throws when
 * neither could be sent (or no card is possible), so the caller can log it and
 * keep its retry state.
 */
export function directOrEphemeral(
  sendDirect: (openId: string, text: string) => Promise<unknown>,
  sendEphemeral?: (openId: string, cardJson: string) => Promise<unknown>,
): (openId: string, text: string, isCurrent?: () => boolean) => Promise<unknown> {
  return async (openId, text, isCurrent) => {
    if (isCurrent?.() === false) throw new AuthLinkWriteCancelledError();
    try {
      return await sendDirect(openId, text);
    } catch (error) {
      if (!sendEphemeral || isCurrent?.() === false) {
        if (isCurrent?.() === false) throw new AuthLinkWriteCancelledError();
        throw error;
      }
      return sendEphemeral(openId, authLinkCard(text));
    }
  };
}

/** The ephemeral API takes cards only (msg_type=text → 10003). */
export function authLinkCard(text: string): string {
  return JSON.stringify({
    config: { wide_screen_mode: true },
    elements: [{ tag: 'markdown', content: text }],
  });
}
