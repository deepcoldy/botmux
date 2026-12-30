/**
 * Lark sender-kind checks shared by resource downloads and human OAuth
 * offers.
 *
 * Lark stamps application senders as `app` or `bot`. A known peer can
 * occasionally arrive with `sender_type: 'user'`; callers therefore pass a
 * positively resolved `senderIsBot` flag in addition to the raw type.
 */
export interface LarkSenderIdentity {
  senderType?: string;
  senderIsBot?: boolean;
}

export interface ResourceSenderIdentity extends LarkSenderIdentity {
  senderOpenId?: string;
  /** Receiver bot's own open_id; self echoes are still application senders. */
  selfBotOpenId?: string;
  /** Platform-stamped app id from the sender_id domain. */
  senderAppId?: string;
}

export function isBotLarkSenderType(senderType?: string | null): boolean {
  return senderType === 'app' || senderType === 'bot';
}

/**
 * Whether a resource request belongs to a non-human sender. An explicit
 * positive bot classification wins over a mislabeled `user` type. A stamped
 * app id or the receiver bot's own open id is also conclusive even when
 * `sender_type` is absent. Missing identity remains unknown and keeps the
 * pre-existing human fallback path.
 */
export function isNonHumanLarkSender(sender: LarkSenderIdentity): boolean {
  if (sender.senderIsBot === true) return true;
  return typeof sender.senderType === 'string'
    && sender.senderType.length > 0
    && sender.senderType !== 'user';
}

export function isNonHumanResourceSender(sender: ResourceSenderIdentity): boolean {
  if (isNonHumanLarkSender(sender)) return true;
  if (sender.senderOpenId && sender.selfBotOpenId && sender.senderOpenId === sender.selfBotOpenId) {
    return true;
  }
  return typeof sender.senderAppId === 'string' && sender.senderAppId.trim().length > 0;
}
