import type { TrustedCaller } from '../types.js';

export interface InboundTrustedCallerInput {
  larkAppId: string;
  senderOpenId?: string;
  senderUnionId?: string;
  senderIsBot?: boolean;
  /** Feishu-stamped bot sender app_id. Callers must not fill this from
   * cross-ref, bot configuration, or the receiving app's own id. */
  senderAppId?: string;
  /** Exact operate narrowing supplied by the ingress route. */
  daemonCommandOperate?: TrustedCaller['daemonCommandOperate'];
  /** Exact signed inbound Lark message that opened the turn. */
  messageId?: string;
  /** Skip the Bot-token message GET used to repair a missing union_id.
   * Authenticated user-token/native-P2P ingress may come from a human P2P chat
   * the Bot is not a member of: the lookup deterministically fails with
   * 230002 ("Bot/User can NOT be out of the chat"), and the bridge/poller
   * envelope is already the identity authority for that turn. */
  skipMessageUnionRepair?: boolean;
}

export interface InboundTrustedCallerDeps {
  resolveMessageSenderUnionId(
    larkAppId: string,
    messageId: string,
  ): Promise<string | null>;
  resolveVerifiedUserEmail?(
    larkAppId: string,
    openId: string,
  ): Promise<string | undefined>;
}

const UNION_ID_RE = /^on_[A-Za-z0-9_-]{4,128}$/;
const BOT_APP_ID_RE = /^cli_[A-Za-z0-9_-]{1,200}$/;

/**
 * Build the host-owned caller snapshot for an ordinary inbound turn.
 *
 * Some Lark message events omit `sender.sender_id.union_id` even for a human.
 * Only a provably-human event may repair that omission, and only by asking
 * Lark for the sender of the exact signed message with `user_id_type=union_id`.
 * Unknown/bot senders never enter this fallback, so the lookup cannot turn a
 * peer bot into a human database principal.
 */
export async function trustedCallerFromInbound(
  input: InboundTrustedCallerInput,
  deps: InboundTrustedCallerDeps,
): Promise<TrustedCaller | undefined> {
  let unionId = input.senderUnionId;
  if (!unionId
    && !input.skipMessageUnionRepair
    && input.senderIsBot === false
    && input.senderOpenId
    && input.messageId?.startsWith('om_')) {
    try {
      const resolved = await deps.resolveMessageSenderUnionId(
        input.larkAppId,
        input.messageId,
      );
      if (resolved && UNION_ID_RE.test(resolved)) unionId = resolved;
    } catch {
      // Best-effort repair. The caller remains open_id-only and consumers that
      // require union_id continue to fail closed.
    }
  }

  let email: string | undefined;
  if (input.senderIsBot === false
    && input.senderOpenId
    && deps.resolveVerifiedUserEmail) {
    try {
      email = await deps.resolveVerifiedUserEmail(input.larkAppId, input.senderOpenId);
    } catch {
      // A missing Contact scope or transient lookup failure must not turn into
      // an asserted principal. Reads remain available; credential consumers
      // fail closed because the email field stays absent.
    }
  }

  const stampedBotAppId = input.senderIsBot === true && input.senderAppId && BOT_APP_ID_RE.test(input.senderAppId)
    ? input.senderAppId : undefined;
  if (!input.senderOpenId && !unionId && !stampedBotAppId) return undefined;
  return {
    ...(input.senderOpenId ? { requestUserOpenId: input.senderOpenId } : {}),
    ...(unionId ? { requestUserUnionId: unionId } : {}),
    ...(email ? { verifiedEmail: email } : {}),
    requestLarkAppId: input.larkAppId,
    ...(input.senderIsBot === undefined
      ? {}
      : { senderType: input.senderIsBot ? 'bot' as const : 'user' as const }),
    ...(stampedBotAppId ? { senderAppId: stampedBotAppId } : {}),
    ...(input.daemonCommandOperate
      ? { daemonCommandOperate: { ...input.daemonCommandOperate } }
      : {}),
  };
}
