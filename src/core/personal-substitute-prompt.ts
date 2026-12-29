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

export function personalAnswerInstruction(policy?: SubstituteOwnerTurnPolicy): string {
  if (!policy?.personal) return '';
  const self = personalSelfChat(policy);
  const signed = policy.ownerSendSignature === undefined || !!policy.ownerSendSignature.trim();
  if (!self && !signed) return '';
  return [
    self ? '主人本人在自聊中直接向你提问。请直接回答，不要提及或称呼自己。' : '',
    '只输出答案正文。不要添加代答前缀、手写提及标签或重复署名。',
    signed ? '系统会自动附加统一的 AI 署名。' : '',
  ].filter(Boolean).join('');
}
