import { isNativeTopicId } from './native-topic-id.js';
import { larkThreadReply } from '../im/lark/thread-placement.js';
import type { FrozenSessionReplyTarget, Session, SubstituteOwnerTurnPolicy } from '../types.js';
import { DEFAULT_PERSONAL_SUBSTITUTE_REPLY_FORMAT, type PersonalSubstituteGlobalConfig } from './personal-substitute-config.js';

export interface PersonalReplyPosition {
  chatId: string;
  messageId: string;
  chatType: 'group' | 'p2p';
  chatMode: 'group' | 'topic' | 'direct';
  rootMessageId?: string;
  parentMessageId?: string;
  threadId?: string;
  /** Internal-only provider root proof, never inferred from id equality alone. */
  nativeTopicRoot?: true;
  ownerSelfChat?: boolean;
}

export interface PersonalReplyPlan {
  scope: 'chat' | 'thread';
  anchor: string;
  target: FrozenSessionReplyTarget;
}

type PersonalPeer = {
  chatId: string;
  peerOpenId: string;
  isOwnerSelfChat: boolean;
  isExternal: boolean;
};
type PersonalBridgeSource = Omit<NonNullable<NonNullable<SubstituteOwnerTurnPolicy['personalBridge']>['source']>, 'p2pPeer'> & {
  p2pPeer?: PersonalPeer;
};

/** Distinguish authenticated external evidence from absence or contradiction.
 * External applies to peer-attested DMs and allowlisted native groups. */
export function personalBridgeAudience(
  source: NonNullable<PersonalBridgeSource>, allowExternal = false,
): 'internal' | 'external' | undefined {
  if (source.internal === true) return source.p2pPeer?.isExternal === true ? undefined : 'internal';
  if (allowExternal !== true) return undefined;
  if (source.chatType === 'p2p' && source.p2pPeer?.isExternal === true) return 'external';
  if (source.nativeGroup === true && source.external === true) return 'external';
  return undefined;
}

/** A format preference alone never upgrades a legacy turn or a Bot answer.
 * Missing replyFormat on an eligible turn defaults to the shared Markdown post. */
export function personalFinalFormat(policy?: SubstituteOwnerTurnPolicy): 'card' | 'post' | undefined {
  const source = policy?.personalBridge?.source;
  if (!policy?.personal || policy.transport !== 'platform' || !policy.personalOwner?.openId || !source
      || !personalBridgeAudience(source, true) || !source.replyTarget
      || (source.nativeP2p !== true && source.nativeGroup !== true && !source.prefixedRequest
        && !(source.unprefixedRequest && source.internal))) return;
  if (policy.replyFormat === 'legacy') return undefined;
  return policy.replyFormat ?? DEFAULT_PERSONAL_SUBSTITUTE_REPLY_FORMAT;
}

/** Keep the CLI isolation key independent of the Lark reply operation. Only a
 * native topic group supplies topic evidence without a thread identifier. */
export function planPersonalReply(config: PersonalSubstituteGlobalConfig, source: PersonalReplyPosition): PersonalReplyPlan | undefined {
  const { chatId, messageId, chatType, chatMode, rootMessageId, parentMessageId, threadId } = source;
  const native = larkThreadReply({ root_id: rootMessageId, parent_id: parentMessageId, thread_id: threadId });
  // Ordinary-group thread roots and topic-group openings are group-scoped.
  // Generic direct P2P must keep its stricter root evidence contract (see the
  // native P2P planner and #6924): a bare threadId without root/parent is not
  // an admitted topic opening.
  const topicOpening = chatType === 'group'
    && typeof threadId === 'string' && !!threadId.trim()
    && parentMessageId === undefined
    && (rootMessageId === undefined || rootMessageId === messageId)
    && /^om_[\w-]+$/.test(messageId);
  if (threadId !== undefined && !topicOpening && (!native || !threadId.trim() || native.rootMessageId === messageId
      || parentMessageId === messageId || (config.transport === 'platform' && !/^om_[\w-]+$/.test(native.rootMessageId)))) return;
  // Older topic-group readers may only supply a parent. Keep that anchor
  // local to topic groups so a timeline quote never becomes a thread. A native
  // omt_ root in an ordinary replyMode=thread group is equally message-scoped.
  const root = native?.rootMessageId ?? (topicOpening
    ? messageId
    : chatMode === 'topic' ? rootMessageId ?? parentMessageId ?? messageId : undefined);
  const dm = chatType === 'p2p';
  // Legacy self DMs were plain. Other DMs quoted unless the group preference
  // was thread; an explicit dmReplyMode still takes precedence below.
  const legacyDm = source.ownerSelfChat || config.replyMode === 'thread' ? 'plain' : 'quote';
  const mode = root ? 'thread' : dm ? config.dmReplyMode ?? legacyDm : config.replyMode ?? 'quote';
  const target: FrozenSessionReplyTarget = mode === 'plain'
    ? { mode, chatId } : { mode, rootMessageId: root ?? messageId };
  const isolated = !!root || (dm && mode === 'thread');
  // A plain guest DM can refer back to a previous question without
  // converting a timeline quote into a Lark thread. Self chat stays chat-wide.
  const previous = dm && mode === 'plain' && isolated ? rootMessageId ?? parentMessageId : undefined;
  return { scope: isolated ? 'thread' : 'chat', anchor: root ?? previous ?? (isolated ? messageId : chatId), target };
}

/** Reused at admission, in a persisted approval, at reaction selection and at
 * the grant/POST boundary. This is the self-chat/peer-authored relation; the
 * separate owner-colleague relation below never weakens it. */
export function matchesPersonalPeer(peer: PersonalPeer | undefined, chatId: string,
  sender: string | undefined, owner: string | undefined, self: boolean,
  audience: { external: boolean; allowExternal?: boolean } = { external: false },
): boolean {
  return !!peer && peer.chatId === chatId && peer.isExternal === audience.external
    && (!audience.external || audience.allowExternal === true) && !!owner
    && /^ou_[\w-]{1,125}$/.test(peer.peerOpenId) && peer.peerOpenId === sender
    && peer.isOwnerSelfChat === self && self === (owner === sender);
}

/** Native owner-authored colleague DMs have a different sender/peer relation,
 * but the same exact-chat and internal-human proof. The sender must be the
 * canonical owner and the visible audience must be a different human peer. */
export function matchesPersonalOwnerColleaguePeer(
  peer: PersonalPeer | undefined,
  chatId: string,
  sender: string | undefined,
  owner: string | undefined,
): boolean {
  return !!peer && !!owner && sender === owner && peer.chatId === chatId
    && peer.isExternal === false && peer.isOwnerSelfChat === false
    && /^ou_[\w-]{1,125}$/.test(peer.peerOpenId) && peer.peerOpenId !== owner;
}

/** Shared by admission, daemon revalidation and the final send. Native
 * direct DMs keep chat continuity unless opening or following a real thread. */
export function planPersonalReplyForAdmission(
  config: PersonalSubstituteGlobalConfig,
  source: PersonalReplyPosition,
  options: { nativeP2p?: true; nativeGroup?: true } = {},
): PersonalReplyPlan | undefined {
  if (options.nativeP2p !== true) {
    const plan = planPersonalReply(config, source);
    // A native ordinary-group thread reply must be message-scoped from the very
    // first trigger, before Lark has created/returned omt_. Its later replies can
    // then resume this exact root instead of opening an isolated second Session.
    if (options.nativeGroup === true && source.chatType === 'group' && plan?.target.mode === 'thread') {
      return { ...plan, scope: 'thread', anchor: plan.target.rootMessageId };
    }
    return plan;
  }
  const { chatId, messageId, rootMessageId, parentMessageId, threadId } = source;
  if (source.chatType !== 'p2p' || source.chatMode !== 'direct') return;
  if (threadId !== undefined) {
    // The chat reader marks a verified root and normalizes it to itself. Id
    // equality without that internal proof remains malformed, never a plain DM.
    const verifiedRoot = source.nativeTopicRoot === true;
    // Inside a topic the parent is whichever message was replied to. Only the
    // root decides where the answer goes.
    if (!isNativeTopicId(threadId) || !rootMessageId || !/^om_[\w-]+$/.test(rootMessageId)
        || verifiedRoot !== (rootMessageId === messageId)
        || (verifiedRoot ? parentMessageId !== undefined && parentMessageId !== rootMessageId
          : parentMessageId === messageId)) return;
    return { scope: 'thread', anchor: rootMessageId, target: { mode: 'thread', rootMessageId } };
  }
  const mode = config.dmReplyMode ?? (config.replyMode === 'thread' ? 'plain' : 'quote');
  if (mode === 'thread') {
    if (!/^om_[\w-]+$/.test(messageId)) return;
    return { scope: 'thread', anchor: messageId, target: { mode, rootMessageId: messageId } };
  }
  return { scope: 'chat', anchor: chatId, target: mode === 'plain' ? { mode, chatId } : { mode, rootMessageId: messageId } };
}

export function samePersonalTarget(a: FrozenSessionReplyTarget, b: FrozenSessionReplyTarget): boolean {
  return a.mode === 'plain' ? b.mode === 'plain' && b.chatId === a.chatId
    : b.mode === a.mode && b.rootMessageId === a.rootMessageId;
}

/** The chat of a personal substitute, as its owner knows it. */
export function substituteChatName(session: Session, turnId: string | undefined): string | undefined {
  return session.replyTargets?.[turnId ?? '']?.substituteOwnerPolicy?.ownerDmCard?.chatName ?? session.chatDisplayName;
}
