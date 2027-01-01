export type SubstituteOwnerFailureNoticeKey =
  | 'worker.substitute_owner_send_failed'
  | 'worker.substitute_owner_send_failed_network'
  | 'worker.substitute_owner_send_failed_authorization';

const TERMINAL_OWNER_SEND_CODES = new Set([
  'delivery_uncertain',
  'not_enabled',
  'owner_not_authorized',
  'owner_not_teammate',
  'owner_union_id_required',
  'platform_unbound',
  'platform_not_deployed',
  'transport_changed',
  'credential_grant_failed',
  'credential_expired',
  'session_not_current',
  'turn_policy_unavailable',
  'chat_paused',
  'attachments_unsupported',
  'bot_mention_reply_unsupported',
  'invalid_mentions',
  'reply_target_missing',
  'text_too_large',
  'invalid_timeout',
  'steward_request_cancelled',
  'steward_authority_changed',
  'request_aborted',
  'lark_send_rejected',
  'outbound_check_blocked',
]);

const AUTHORIZATION_NOTICE_CODES = new Set([
  'not_enabled',
  'owner_not_authorized',
  'owner_not_teammate',
  'owner_union_id_required',
  'platform_unbound',
  'platform_not_deployed',
  'transport_changed',
  'credential_grant_failed',
  'credential_expired',
  'chat_paused',
]);

const RETRYABLE_HTTP_STATUSES = new Set([408, 429]);

function larkHttpStatus(code: string): number | undefined {
  const match = /^lark_send_http_(\d{3})$/.exec(code);
  return match ? Number(match[1]) : undefined;
}

function isTransientLarkBusinessCode(code: string): boolean {
  return /^lark_send_transient_\d+$/.test(code);
}

/** A second outer attempt is useful only while the failure may recover. In
 * particular, an ambiguous journal result and deterministic provider/config
 * rejections must go straight to the single durable failure notice. */
export function terminalSubstituteOwnerSendFailure(code: string): boolean {
  if (TERMINAL_OWNER_SEND_CODES.has(code)) return true;
  if (isTransientLarkBusinessCode(code)) return false;
  const status = larkHttpStatus(code);
  return status !== undefined
    && !RETRYABLE_HTTP_STATUSES.has(status)
    && (status < 500 || status > 599);
}

/** The request may already have reached Feishu, but repeating it under the same
 * uuid cannot create a second message and may still succeed. Any other answer
 * from the provider would come back unchanged, so it ends the delivery. */
export function resendableOwnerSendFailure(code: string): boolean {
  const status = larkHttpStatus(code);
  return code === 'lark_send_network' || code === 'lark_invalid_response' || code === 'receipt_persist_failed' || isTransientLarkBusinessCode(code)
    || (status !== undefined && !terminalSubstituteOwnerSendFailure(code));
}

export function substituteOwnerFailureNoticeKey(code: string): SubstituteOwnerFailureNoticeKey {
  if (AUTHORIZATION_NOTICE_CODES.has(code)) return 'worker.substitute_owner_send_failed_authorization';
  const status = larkHttpStatus(code);
  if (code === 'delivery_uncertain' || code === 'lark_send_network'
    || code === 'steward_send_timeout' || code === 'credential_grant_unavailable'
    || code === 'plugin_im_user_bridge_timeout'
    || isTransientLarkBusinessCode(code)
    || status === 408 || status === 429 || (status !== undefined && status >= 500 && status <= 599)) {
    return 'worker.substitute_owner_send_failed_network';
  }
  return 'worker.substitute_owner_send_failed';
}
