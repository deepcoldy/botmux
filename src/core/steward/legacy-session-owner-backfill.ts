import type { RoutingContext } from '../../im/lark/event-dispatcher.js';
import type { LarkMessage, Session } from '../../types.js';

export interface VerifiedDirectOwnerSender {
  openId: string;
  unionId?: string;
}

export interface StewardOwnerAuthority {
  steward?: { enabled: boolean; chatId?: string };
  configuredOwner: { openId?: string; unionId?: string };
}

export interface StewardOwnerBackfillPatch {
  ownerOpenId: string;
  ownerUnionId?: string;
}

/**
 * Accept only the original, mutually consistent Lark event as human evidence.
 * Internal continuations may retain the original event object, so each marker
 * that can turn it into a substitute, listener, recovery or replay turn is
 * explicitly disqualifying. Prepared registration-race handoffs are allowed:
 * their parsed sender must still exactly match the raw platform event.
 */
export function directLarkHumanMessageSender(
  data: any,
  ctx: RoutingContext,
  parsed: LarkMessage,
  options: { knownBot: boolean; replay: boolean },
): VerifiedDirectOwnerSender | undefined {
  if (options.replay || options.knownBot || data?.__durableRecovery
    || (ctx.durablePrimaryDispatch?.attempt ?? 1) > 1) return undefined;
  if (ctx.chatType !== 'group'
    || ctx.secretaryOrigin || ctx.substituteTrigger || ctx.personalBridgeInbound
    || ctx.personalSubstituteSessionLane || ctx.messageListener || ctx.crossChatThreadFollowUp
    || ctx.completionProposalContinuation || ctx.reactionEventTrigger || ctx.forwardSeedData || ctx.cascadeBodyReentry
    || ctx.effortTaskReentry || ctx.dormantRawPassthroughReentry || ctx.askTextReplyOnly
    || ctx.acceptedInput || ctx.sessionGroupBirth || ctx.ingressGapDelivery
    || ctx.oncallPrivateIntake || ctx.vcMeetingImTurnOrigin) return undefined;

  const messageId = data?.message?.message_id;
  const chatId = data?.message?.chat_id;
  const senderType = data?.sender?.sender_type;
  const openId = data?.sender?.sender_id?.open_id;
  const unionId = data?.sender?.sender_id?.union_id;
  if (senderType !== 'user' || parsed.senderType !== 'user'
    || typeof openId !== 'string' || !openId || parsed.senderId !== openId
    || typeof messageId !== 'string' || messageId !== ctx.messageId || parsed.messageId !== messageId
    || typeof chatId !== 'string' || chatId !== ctx.chatId
    || (unionId !== undefined && typeof unionId !== 'string')
    || parsed.senderUnionId !== unionId) return undefined;
  if (unionId && !/^on_[A-Za-z0-9_-]{1,200}$/.test(unionId)) return undefined;
  return { openId, ...(unionId ? { unionId } : {}) };
}

function directOwnerEvidence(input: {
  session: Pick<Session, 'chatId'>;
  chatId: string;
  sender: VerifiedDirectOwnerSender | undefined;
  authority: StewardOwnerAuthority;
}): { openId: string; unionId?: string } | undefined {
  const { session, chatId, sender, authority } = input;
  if (!sender || authority.steward?.enabled !== true
    || chatId !== authority.steward.chatId || session.chatId !== chatId) return undefined;
  const configuredOwner = authority.configuredOwner;
  if (!configuredOwner.openId || sender.openId !== configuredOwner.openId) return undefined;
  if (sender.unionId && configuredOwner.unionId && sender.unionId !== configuredOwner.unionId) return undefined;
  const unionId = sender.unionId ?? configuredOwner.unionId;
  return { openId: configuredOwner.openId, ...(unionId ? { unionId } : {}) };
}

/** Pure ownership decision shared by the admission check and the durable CAS. */
export function planLegacyStewardSessionOwnerBackfill(input: {
  session: Pick<Session, 'chatId' | 'ownerOpenId' | 'ownerUnionId'>;
  chatId: string;
  sender: VerifiedDirectOwnerSender | undefined;
  authority: StewardOwnerAuthority;
}): StewardOwnerBackfillPatch | undefined {
  const { session } = input;
  const evidence = directOwnerEvidence(input);
  if (!evidence) return undefined;
  const { openId, unionId } = evidence;

  if (session.ownerOpenId) {
    // A persisted principal is authoritative. Only its missing union_id may be
    // completed; neither a different open_id nor an existing union_id changes.
    if (session.ownerOpenId !== openId || session.ownerUnionId || !unionId) return undefined;
    return { ownerOpenId: session.ownerOpenId, ownerUnionId: unionId };
  }
  // A union-only row is already bound and must continue through the ordinary
  // mismatch fence rather than acquiring a potentially different open_id.
  if (session.ownerUnionId) return undefined;
  return { ownerOpenId: openId, ...(unionId ? { ownerUnionId: unionId } : {}) };
}

/**
 * Validate an already-persisted owner against a fresh direct-owner event and
 * current authority. This is the no-op/commit-outcome reconciliation path: a
 * missing new patch does not prove that the live daemon snapshot is current.
 */
export function verifiedLegacyStewardSessionOwner(input: {
  session: Pick<Session, 'chatId' | 'ownerOpenId' | 'ownerUnionId'>;
  chatId: string;
  sender: VerifiedDirectOwnerSender | undefined;
  authority: StewardOwnerAuthority;
}): StewardOwnerBackfillPatch | undefined {
  const evidence = directOwnerEvidence(input);
  const { session } = input;
  if (!evidence || !session.ownerOpenId || session.ownerOpenId !== evidence.openId) return undefined;
  if (session.ownerUnionId && evidence.unionId && session.ownerUnionId !== evidence.unionId) return undefined;
  return {
    ownerOpenId: session.ownerOpenId,
    ...(session.ownerUnionId ? { ownerUnionId: session.ownerUnionId } : {}),
  };
}

export type StewardOwnerSessionMutation = <T>(
  sessionIds: readonly string[],
  mutate: (fresh: Map<string, Session>) => T,
) => { result: T };

/**
 * Persist the narrow backfill against a fresh durable row. Authority is read
 * again inside the transaction so a concurrent owner/steward edit cannot be
 * overwritten by the earlier admission snapshot. The live session is changed
 * only after the store commits; callers may catch a write error and retain the
 * original fail-closed ownerless session.
 */
export function backfillLegacyStewardSessionOwnerFromVerifiedMessage(args: {
  session: Session;
  chatId: string;
  larkAppId: string;
  sender: VerifiedDirectOwnerSender | undefined;
  readAuthority(): StewardOwnerAuthority;
  mutate: StewardOwnerSessionMutation;
}): StewardOwnerBackfillPatch | undefined {
  if (args.session.status !== 'active'
    || (args.session.larkAppId !== undefined && args.session.larkAppId !== args.larkAppId)) return undefined;
  if (!planLegacyStewardSessionOwnerBackfill({
    session: args.session, chatId: args.chatId, sender: args.sender, authority: args.readAuthority(),
  })) return undefined;

  const { result } = args.mutate([args.session.sessionId], freshRows => {
    const fresh = freshRows.get(args.session.sessionId);
    if (!fresh || fresh.status !== 'active'
      || (fresh.larkAppId !== undefined && fresh.larkAppId !== args.larkAppId)) return undefined;
    const patch = planLegacyStewardSessionOwnerBackfill({
      session: fresh, chatId: args.chatId, sender: args.sender, authority: args.readAuthority(),
    });
    if (!patch) return undefined;
    fresh.ownerOpenId = patch.ownerOpenId;
    if (patch.ownerUnionId) fresh.ownerUnionId = patch.ownerUnionId;
    return patch;
  });
  if (!result) return undefined;
  args.session.ownerOpenId = result.ownerOpenId;
  if (result.ownerUnionId) args.session.ownerUnionId = result.ownerUnionId;
  return result;
}
