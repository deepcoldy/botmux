export const DOC_COMMENT_EDIT_POLICIES = ['owner', 'allowed-users', 'doc-editors', 'always'] as const;
export type DocCommentEditPolicy = (typeof DOC_COMMENT_EDIT_POLICIES)[number];
export const DEFAULT_DOC_COMMENT_EDIT_POLICY: DocCommentEditPolicy = 'owner';

export type DocCommentEditDenyReason =
  | 'not-owner'
  | 'not-allowed-user'
  | 'not-doc-editor'
  | 'missing-author'
  | 'not-mentioned'
  | 'blocked'
  | 'cli-actor-no-edit-permission';

export function parseDocCommentEditPolicy(raw: unknown): DocCommentEditPolicy | undefined {
  if (raw === 'owner' || raw === 'allowed-users' || raw === 'doc-editors' || raw === 'always') return raw;
  return undefined;
}

export function normalizeDocCommentEditPolicy(raw: unknown): DocCommentEditPolicy {
  return parseDocCommentEditPolicy(raw) ?? DEFAULT_DOC_COMMENT_EDIT_POLICY;
}

/** Decide using identities from this bot's own application, never comment text. */
export function decideDocCommentEdit(input: {
  policy?: DocCommentEditPolicy;
  ownerOpenId?: string;
  allowedUserOpenIds?: readonly string[];
  authorOpenId?: string;
  mentionsSelf?: boolean;
  authorCanEditDoc?: boolean;
  isBlocked?: boolean;
  /** Pre-verified Feishu edit permission for the current CLI execution identity (bot or actor). */
  cliActorCanEditDoc?: boolean;
}): { canEdit: true } | { canEdit: false; reason: DocCommentEditDenyReason } {
  const policy = normalizeDocCommentEditPolicy(input.policy);
  // blockedUsers 是全局否决腿，优先级高于一切 allow/owner/名单判定，与
  // evaluateTalk 里 blocked 先于 allowed 的顺序一致；否则同时在允许名单里的
  // 被拉黑者仍能触发修改。
  if (input.isBlocked === true) return { canEdit: false, reason: 'blocked' };
  if (policy === 'owner') {
    if (!input.ownerOpenId || !input.authorOpenId || input.ownerOpenId !== input.authorOpenId) {
      return { canEdit: false, reason: 'not-owner' };
    }
    if (input.mentionsSelf !== true) return { canEdit: false, reason: 'not-mentioned' };
    if (input.cliActorCanEditDoc === false) return { canEdit: false, reason: 'cli-actor-no-edit-permission' };
    return { canEdit: true };
  }
  if (policy === 'allowed-users') {
    if (!input.authorOpenId) return { canEdit: false, reason: 'not-allowed-user' };
    const isAllowed = (!!input.ownerOpenId && input.ownerOpenId === input.authorOpenId)
      || (input.allowedUserOpenIds?.includes(input.authorOpenId) === true);
    if (!isAllowed) return { canEdit: false, reason: 'not-allowed-user' };
    if (input.mentionsSelf !== true) return { canEdit: false, reason: 'not-mentioned' };
    if (input.cliActorCanEditDoc === false) return { canEdit: false, reason: 'cli-actor-no-edit-permission' };
    return { canEdit: true };
  }
  if (policy === 'doc-editors') {
    if (!input.authorOpenId) return { canEdit: false, reason: 'not-doc-editor' };
    if (input.mentionsSelf !== true) return { canEdit: false, reason: 'not-mentioned' };
    if (input.authorCanEditDoc !== true) return { canEdit: false, reason: 'not-doc-editor' };
    if (input.cliActorCanEditDoc === false) return { canEdit: false, reason: 'cli-actor-no-edit-permission' };
    return { canEdit: true };
  }
  if (!input.authorOpenId) return { canEdit: false, reason: 'missing-author' };
  if (input.mentionsSelf !== true) return { canEdit: false, reason: 'not-mentioned' };
  if (input.cliActorCanEditDoc === false) return { canEdit: false, reason: 'cli-actor-no-edit-permission' };
  return { canEdit: true };
}
