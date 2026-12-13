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
  | 'bot_operate_required'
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

/** Internal outcome: the synchronous pass reached the membership step and
 *  needs the (async) live member list before it can decide. */
type SyncOutcome = ScheduleManagementDecision | { needMembers: true };

export interface ScheduleManagementAuthorityDeps {
  canOperate: (
    appId: string,
    chatId: string,
    openId: string,
    unionId?: string,
  ) => boolean;
  /** Operate gate for a Lark-stamped bot sender. Identity-less callers are
   *  bots (the handler strips bot identity from the human-owner creation path);
   *  chat-dimension talk legs must not grant them task management, so they are
   *  admitted only through this strong bot-trust predicate. */
  canOperateBotSender?: (
    appId: string,
    chatId: string,
    openId: string | undefined,
    unionId: string | undefined,
    senderAppId: string | undefined,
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
  /** Live talker policy for the task under evaluation. A boolean is used once
   *  by pure unit tests; a getter is re-invoked on the post-wait revalidation so
   *  a policy switch during the membership read is observed. */
  talkerPolicyEnabled?: boolean | ((task: ScheduledTask) => boolean);
  /** Re-read the current task after the membership await. The handler wires
   *  this to the live scheduler read; without it the snapshot is used (tests). */
  reloadTask?: (id: string) => ScheduledTask | undefined;
}

export interface ScheduleManagementBotSender {
  openId?: string;
  unionId?: string;
  appId?: string;
}

/**
 * The operate identity the daemon's outer command gate actually narrowed for
 * this invocation. The two ingress entries differ for cross-ref peers: the
 * thread entry treats an isForeignBot peer as a bot for operate (and passes its
 * union as the bot-locked trust union), while the new-topic entry only does so
 * for a Feishu-stamped app/bot sender. Re-deriving this from senderType inside
 * the handler cannot reproduce both, so the entry passes the exact tuple it
 * gave canRunDaemonCommand.
 */
export interface ScheduleOperateContext {
  botSender: boolean;
  /** The same sender open_id the ingress entry supplied to its outer gate.
   *  Used only to construct management identity, never as a task-owner stamp. */
  openId?: string;
  trustUnionId?: string;
  trustAppId?: string;
}

export interface AuthorizeScheduleTaskManagementInput {
  appId?: string;
  task: ScheduledTask | undefined;
  senderOpenId?: string;
  senderUnionId?: string;
  /** Lark-stamped identity of a non-human sender. Present only when the
   *  caller is a bot/app; such callers never match a task creator/claimant. */
  botSender?: ScheduleManagementBotSender;
  deps: ScheduleManagementAuthorityDeps;
}

function targetChatType(task: ScheduledTask): 'group' | 'p2p' {
  return task.chatType === 'p2p' ? 'p2p' : 'group';
}

function policyEnabled(
  deps: ScheduleManagementAuthorityDeps,
  task: ScheduledTask,
): boolean | undefined {
  const p = deps.talkerPolicyEnabled;
  if (typeof p === 'function') return p(task);
  return p;
}

/**
 * Synchronous decision against one task generation. `members` is undefined on
 * the first pass, which stops at the membership step with `needMembers`; the
 * caller fetches the list and runs this again with the live list and a
 * post-wait reloaded task.
 */
function evaluateSync(
  input: AuthorizeScheduleTaskManagementInput,
  task: ScheduledTask,
  members: readonly string[] | undefined,
): SyncOutcome {
  const { appId, senderOpenId, senderUnionId, botSender, deps } = input;
  if (!appId) return { allowed: false, reason: 'actor_missing' };

  // Non-human senders reach the handler without a human open_id (the call site
  // strips bot identity so a bot can never be stamped as a task creator). They
  // may manage a task only through operate-level bot trust; a talk-only
  // downgrade admits bots via sender-independent chat legs, which is not enough
  // for id-addressed management. A completely unidentified actor fails closed.
  if (!senderOpenId) {
    if (botSender
      && deps.canOperateBotSender?.(
        appId, task.chatId, botSender.openId, botSender.unionId, botSender.appId,
      )) {
      return { allowed: true, reason: 'operator' };
    }
    return { allowed: false, reason: botSender ? 'bot_operate_required' : 'actor_missing' };
  }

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
  if (talkerTask && policyEnabled(deps, task) === false) {
    return { allowed: false, reason: 'talker_policy_disabled' };
  }

  const chatType = targetChatType(task);
  if (deps.canTalk && !deps.canTalk(task.chatId, senderOpenId, senderUnionId, chatType)) {
    return { allowed: false, reason: 'target_talk_forbidden' };
  }

  if (chatType === 'group' && deps.listChatMemberOpenIds) {
    if (members === undefined) return { needMembers: true };
    if (!members.includes(senderOpenId)) {
      return { allowed: false, reason: 'not_target_chat_member' };
    }
  }

  if (isClaimant && !isCreator) return { allowed: true, reason: 'claimant' };
  return { allowed: true, reason: talkerTask ? 'talker_creator' : 'creator' };
}

/**
 * Task-level gate for `/schedule remove|enable|disable|run`.
 *
 * The outer command gate has already decided whether the caller may reach
 * `/schedule`. This gate narrows the id-addressed management verbs: bot
 * operators retain global management power, while a talk-only creator or
 * claimant must still hold a live identity in the task's target chat.
 *
 * The membership read is the one network wait. After it resolves the gate
 * re-reads the live task and re-runs the whole decision against that generation
 * (and re-checks live policy/canTalk), so an ownership/claim/talk change
 * during the wait cannot authorize the mutation. The handler calls the
 * synchronous scheduler mutator immediately after this promise resolves with no
 * further await, so the final check and the write run in one microtask drain.
 */
export async function authorizeScheduleTaskManagement(
  input: AuthorizeScheduleTaskManagementInput,
): Promise<ScheduleManagementDecision> {
  const { task } = input;
  if (!task) return { allowed: false, reason: 'task_not_found' };

  const first = evaluateSync(input, task, undefined);
  if (!('needMembers' in first)) return first;

  let members: readonly string[];
  try {
    members = await input.deps.listChatMemberOpenIds!(task.chatId);
  } catch {
    return { allowed: false, reason: 'target_membership_unknown' };
  }

  // Revalidate against the current task generation after the network wait.
  const fresh = input.deps.reloadTask ? input.deps.reloadTask(task.id) : task;
  if (!fresh) return { allowed: false, reason: 'task_not_found' };

  // The fetched roster belongs to the snapshot chat. If the target chat moved,
  // read the roster for the fresh chat before deciding.
  let freshMembers = members;
  if (fresh.chatId !== task.chatId && input.deps.listChatMemberOpenIds) {
    try {
      freshMembers = await input.deps.listChatMemberOpenIds(fresh.chatId);
    } catch {
      return { allowed: false, reason: 'target_membership_unknown' };
    }
  }

  const final = evaluateSync(input, fresh, freshMembers);
  if ('needMembers' in final) {
    // Supplying a member list should always resolve the membership step; this is
    // a defensive fail-closed for an unexpected evaluator path.
    return { allowed: false, reason: 'target_membership_unknown' };
  }
  return final;
}
