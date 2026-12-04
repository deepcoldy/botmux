/** Native DingTalk identities. Never substitute a Lark owner/open_id. */
export interface DingtalkReplyTarget {
  chatType: 'single' | 'group';
  corpId: string;
  conversationId: string;
  senderStaffId: string;
  robotCode: string;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
}

export interface DingtalkInboundMessage {
  messageId: string;
  userId: string;
  text: string;
  msgType: 'text' | 'unsupported';
  target: DingtalkReplyTarget;
}

export interface DingtalkIdentity {
  clientId: string;
  corpId: string;
  robotCode: string;
}

/** Messages intentionally omit URLs, response bodies, tokens and raw causes. */
export class DingtalkHaltedError extends Error {
  constructor() { super('dingtalk_state_unavailable'); }
}
export class DingtalkDeliveryUncertainError extends Error {
  constructor() { super('dingtalk_delivery_unconfirmed'); }
}
export class DingtalkRequestRejectedError extends Error {
  constructor(readonly status: number) { super('dingtalk_request_rejected'); }
}
/** A preparatory request failed; no business-message POST has been attempted. */
export class DingtalkRetryableError extends Error {
  constructor() { super('dingtalk_preparation_retryable'); }
}

export const ROBOT_TOPIC = '/v1.0/im/bot/messages/get';
