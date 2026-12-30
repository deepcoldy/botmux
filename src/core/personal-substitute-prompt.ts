import type { LarkMention, SubstituteOwnerTurnPolicy } from '../types.js';

export function personalSelfChat(policy?: SubstituteOwnerTurnPolicy): boolean {
  const source = policy?.personalBridge?.source;
  return !!(policy?.personal && policy.transport === 'platform' && source?.internal
    && source.chatType === 'p2p' && source.ownerSelfChat && source.senderOpenId
    && source.senderOpenId === policy.personalOwner?.openId);
}

/** Keep authenticated identity for routing and audit, out of the model view. */
export function modelMentions(mentions?: LarkMention[], policy?: SubstituteOwnerTurnPolicy): LarkMention[] | undefined {
  return personalSelfChat(policy) ? mentions?.filter(m => m.openId !== policy?.personalOwner?.openId) : mentions;
}

/** Body-only answer rule shared by every personal-substitute turn. Exported so
 *  trigger renderers can still emit it when a synthetic trigger carries the
 *  personal flag without a frozen owner policy. */
export const PERSONAL_SUBSTITUTE_ANSWER_INSTRUCTION =
  '只输出答案正文。不要添加“我是替某某值班的替身/代答”之类的自我介绍前缀，不要手写提及标签，也不要重复署名。';

export function personalSharedAudienceOwnerTrigger(policy?: SubstituteOwnerTurnPolicy): boolean {
  const source = policy?.personalBridge?.source;
  const ownerOpenId = policy?.personalOwner?.openId;
  if (!policy?.personal || !source || !ownerOpenId || source.senderOpenId !== ownerOpenId) return false;
  if (source.chatType === 'p2p') {
    return !source.ownerSelfChat && (source.nativeP2p === true || !!source.p2pPeer);
  }
  return source.chatType === 'group' && source.nativeGroup === true;
}

export function personalAnswerInstruction(policy?: SubstituteOwnerTurnPolicy): string {
  if (!policy?.personal) return '';
  const self = personalSelfChat(policy);
  const sharedAudienceOwner = !self && personalSharedAudienceOwnerTrigger(policy);
  const signed = policy.ownerSendSignature === undefined || !!policy.ownerSendSignature.trim();
  // A personal turn always carries an explicit answer rule: with an empty
  // signature and a non-self peer/group chat it must not fall back to the
  // legacy "disclose that you are answering for them" substitute instruction.
  return [
    self ? '主人本人在自聊中直接向你提问。请直接回答，不要提及或称呼自己。' : '',
    sharedAudienceOwner ? '当前回复会直接发在对同事可见的会话中，请仅输出可向对方披露的内容，不得泄露主人私密信息或内部凭据。' : '',
    PERSONAL_SUBSTITUTE_ANSWER_INSTRUCTION,
    signed ? '系统会自动附加统一的 AI 署名。' : '',
  ].filter(Boolean).join('');
}
