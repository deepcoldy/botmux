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
 * and the group only learns that it was sent. When the DM cannot be delivered
 * (the person is outside the app's availability range, etc.) the link goes in
 * a card only the initiator can see in this group, where the chat supports one
 * (plain groups; topic groups refuse it). Failing both, the group is told where
 * the person can get it — the link itself is never posted.
 */
import { t, type Locale } from '../i18n/index.js';
import { getLarkGatePriorAttemptErrors } from '../im/lark/api-gate.js';

export type AuthLinkDelivery = 'inline' | 'dm' | 'ephemeral' | 'dm_failed' | 'cancelled_before_write';

/** A queued egress fence refused before any provider write. Other errors
 * may follow provider acceptance and must retain the delivery claim. */
export class AuthLinkWriteCancelledError extends Error {
  constructor() { super('authorization context changed before write'); }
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
  /** Send `cardJson` to `openId` only, inside the current group. */
  sendEphemeral?: (openId: string, cardJson: string) => Promise<unknown>;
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
  const attempt = async (send: () => Promise<unknown>): Promise<'sent' | 'failed' | 'cancelled'> => {
    if (input.isCurrent?.() === false) return 'cancelled';
    const previouslyAttempted=providerAttempted;
    providerAttempted = true;
    try { await send(); return 'sent'; }
    catch (error) {
      // A retry fence can cancel after an earlier transient provider write.
      // That write has an unknown outcome, so its delivery claim must survive.
      if (error instanceof AuthLinkWriteCancelledError && getLarkGatePriorAttemptErrors(error).length === 0) {
        providerAttempted=previouslyAttempted; return 'cancelled';
      }
      return 'failed';
    }
  };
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
    if (input.sendEphemeral) {
      const ephemeral = await attempt(() => input.sendEphemeral!(openId, authLinkCard(input.text)));
      if (ephemeral === 'sent') {
        await input.replyInPlace(t('auth_link.sent_ephemeral', undefined, input.locale)).catch(() => undefined);
        return 'ephemeral';
      }
    }
  }
  if (input.isCurrent?.() === false) return providerAttempted ? 'dm_failed' : 'cancelled_before_write';
  await input.replyInPlace(t('auth_link.dm_failed', { command: input.privateCommand ?? '/login' }, input.locale));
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
): (openId: string, text: string) => Promise<unknown> {
  return async (openId, text) => {
    try {
      return await sendDirect(openId, text);
    } catch (error) {
      if (!sendEphemeral) throw error;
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
