import type { ScheduledTask } from '../types.js';
import { isTalkerScheduledTask } from './schedule-talker.js';
import { parseScheduleRunAsClaim } from './schedule-run-as.js';

export type ScheduleManagementAllowReason =
  | 'operator'
  | 'creator'
  | 'claimant'
  | 'talker_creator';

export type ScheduleManagementDenyReason =
  | 'task_not_found'
  | 'actor_missing'
  | 'identity_mismatch'
  | 'identity_app_mismatch'
  | 'union_mismatch'
  | 'talker_policy_disabled'
  | 'target_talk_forbidden'
  | 'target_membership_unknown'
  | 'not_target_chat_member';

export type ScheduleManagementDecision =
  | { allowed: true; reason: ScheduleManagementAllowReason }
  | { allowed: false; reason: ScheduleManagementDenyReason };

export interface ScheduleManagementAuthorityDeps {
  canOperate: (
    appId: string,
    chatId: string,
    openId: string,
    unionId?: string,
  ) => boolean;
  /** Human talk gate. The production adapter passes the human union as the
   *  memberUnionId leg, not the bot-trust senderUnionId leg. */
  canTalk?: (
    chatId: string,
    openId: string,
    unionId: string | undefined,
    chatType: 'group' | 'p2p',
  ) => boolean;
  listChatMemberOpenIds?: (chatId: string) => Promise<readonly string[]>;
  /** Live talker policy for this actor and target chat. Omit in pure unit
   *  tests when policy gating is not under test. */
  talkerPolicyEnabled?: boolean;
}

export interface AuthorizeScheduleTaskManagementInput {
  appId?: string;
  task: ScheduledTask | undefined;
  senderOpenId?: string;
  senderUnionId?: string;
  deps: ScheduleManagementAuthorityDeps;
}

function targetChatType(task: ScheduledTask): 'group' | 'p2p' {
  return task.chatType === 'p2p' ? 'p2p' : 'group';
}

/**
 * Task-level gate for `/schedule remove|enable|disable|run`.
 *
 * The outer command gate has already decided whether the caller may reach
 * `/schedule`. This gate narrows the id-addressed management verbs: bot
 * operators retain global management power, while a talk-only creator or
 * claimant must still hold a live identity in the task's target chat.
 */
export async function authorizeScheduleTaskManagement(
  input: AuthorizeScheduleTaskManagementInput,
): Promise<ScheduleManagementDecision> {
  const { appId, task, senderOpenId, senderUnionId, deps } = input;
  if (!task) return { allowed: false, reason: 'task_not_found' };
  if (!appId || !senderOpenId) return { allowed: false, reason: 'actor_missing' };

  if (deps.canOperate(appId, task.chatId, senderOpenId, senderUnionId)) {
    return { allowed: true, reason: 'operator' };
  }

  const identityAppId = task.creatorLarkAppId ?? task.larkAppId ?? appId;
  if (identityAppId !== appId) {
    return { allowed: false, reason: 'identity_app_mismatch' };
  }

  const claim = parseScheduleRunAsClaim(task.runAsClaim);
  const isCreator = task.ownerOpenId === senderOpenId;
  const isClaimant = claim?.larkAppId === appId && claim.openId === senderOpenId;
  if (!isCreator && !isClaimant) {
    return { allowed: false, reason: 'identity_mismatch' };
  }

  if (senderUnionId) {
    if (isCreator && task.ownerUnionId && task.ownerUnionId !== senderUnionId) {
      return { allowed: false, reason: 'union_mismatch' };
    }
    if (isClaimant && claim?.unionId && claim.unionId !== senderUnionId) {
      return { allowed: false, reason: 'union_mismatch' };
    }
  }

  const talkerTask = isTalkerScheduledTask(task);
  if (talkerTask && deps.talkerPolicyEnabled === false) {
    return { allowed: false, reason: 'talker_policy_disabled' };
  }

  const chatType = targetChatType(task);
  if (deps.canTalk && !deps.canTalk(task.chatId, senderOpenId, senderUnionId, chatType)) {
    return { allowed: false, reason: 'target_talk_forbidden' };
  }

  if (chatType === 'group' && deps.listChatMemberOpenIds) {
    let members: readonly string[];
    try {
      members = await deps.listChatMemberOpenIds(task.chatId);
    } catch {
      return { allowed: false, reason: 'target_membership_unknown' };
    }
    if (!members.includes(senderOpenId)) {
      return { allowed: false, reason: 'not_target_chat_member' };
    }
  }

  if (isClaimant && !isCreator) return { allowed: true, reason: 'claimant' };
  return { allowed: true, reason: talkerTask ? 'talker_creator' : 'creator' };
}
