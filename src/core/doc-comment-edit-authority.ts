/** Decide using identities from this bot's own application, never comment text. */
export function decideDocCommentEdit(input: {
  ownerOpenId?: string;
  authorOpenId?: string;
  mentionsSelf?: boolean;
}): { canEdit: true } | { canEdit: false; reason: 'not-owner' | 'not-mentioned' } {
  if (!input.ownerOpenId || input.ownerOpenId !== input.authorOpenId) return { canEdit: false, reason: 'not-owner' };
  if (input.mentionsSelf !== true) return { canEdit: false, reason: 'not-mentioned' };
  return { canEdit: true };
}
