import type { FrozenSessionReplyContext, TrustedCaller, TrustedDaemonOperateContext } from '../types.js';

export interface RequesterAuthorizationIdentity {
  openId?: string;
  unionId?: string;
  botSender: boolean;
  senderAppId?: string;
  operate?: TrustedDaemonOperateContext;
}

/** A caller and its exact-turn frozen context may complete each other only when
 * they agree on at least one identity field and disagree on none. Otherwise the
 * caller remains incomplete; borrowing another session principal is forbidden. */
function compatibleCallerAndReplyContext(
  caller: TrustedCaller,
  replyContext: FrozenSessionReplyContext,
): boolean {
  if (caller.senderType !== undefined && replyContext.requesterIsBot !== undefined
    && (caller.senderType === 'bot') !== replyContext.requesterIsBot) return false;
  let matched = false;
  const pairs: Array<[string | undefined, string | undefined]> = [
    [caller.requestUserOpenId, replyContext.requesterOpenId],
    [caller.requestUserUnionId, replyContext.requesterUnionId],
    [caller.senderAppId, replyContext.requesterAppId],
  ];
  for (const [left, right] of pairs) {
    if (left && right && left !== right) return false;
    if (left && right && left === right) matched = true;
  }
  return matched;
}

/**
 * Resolve one atomic requester identity for a delayed authorization decision.
 * Session owner/lastCaller fallback is allowed only when both the authenticated
 * caller and the exact-turn reply context are absent. A present-but-incomplete
 * caller never inherits those unrelated session identities. Matching frozen
 * context may fill missing fields, but conflicting or unmatched evidence cannot.
 */
export function resolveRequesterAuthorizationIdentity(input: {
  caller?: TrustedCaller;
  replyContext?: FrozenSessionReplyContext;
  legacyOpenId?: string;
  legacyUnionId?: string;
}): RequesterAuthorizationIdentity {
  const { caller, replyContext } = input;
  if (!caller && !replyContext) {
    return {
      openId: input.legacyOpenId,
      unionId: input.legacyUnionId,
      botSender: false,
    };
  }
  if (!caller) {
    return {
      openId: replyContext!.requesterOpenId,
      unionId: replyContext!.requesterUnionId,
      botSender: replyContext!.requesterIsBot === true,
      senderAppId: replyContext!.requesterAppId,
    };
  }
  const compatible = replyContext !== undefined
    && compatibleCallerAndReplyContext(caller, replyContext);
  return {
    openId: caller.requestUserOpenId
      ?? (compatible ? replyContext!.requesterOpenId : undefined),
    unionId: caller.requestUserUnionId
      ?? (compatible ? replyContext!.requesterUnionId : undefined),
    botSender: caller.senderType === 'bot'
      || (compatible && replyContext!.requesterIsBot === true),
    senderAppId: caller.senderAppId
      ?? (compatible ? replyContext!.requesterAppId : undefined),
    operate: caller.daemonCommandOperate,
  };
}
