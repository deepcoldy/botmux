/**
 * Secretary v2 pre-fold inbound authorization & 4-scope visibility engine (SPEC r6 §2.3.1, §2.5).
 *
 * Key invariants:
 * - Scope is derived from the pre-fold host-verified inbound message `(inboundChatId, inboundTopicId?)`,
 *   NEVER from a folded `shared/chat` session container.
 * - Four distinct scopes: `root_dm`, `group_main`, `exact_topic`, `executor_task`.
 * - Every read/write/send dynamically recomputes the 4-way intersection:
 *     tree ancestry ∩ audience isolation ∩ host provenance ∩ live group membership.
 * - `schedule` turns (even with `senderType: 'user', source: 'schedule_creator'`) NEVER fall back to `owner`.
 * - Archive visibility checks the batch's frozen `(chatId, topicId)` BEFORE counting or returning.
 */

import { nodeIdFor } from './fs-atomic.js';
import { isDescendantOrSelf } from './store.js';
import {
  SecretaryV2Error,
  isTerminalTaskStatus,
  type ArchivedTaskItem,
  type LiveTurnToken,
  type PrincipalKind,
  type SecretaryBinding,
  type SecretaryNode,
  type SecretaryStateFile,
  type SecretaryTask,
  type TaskStatus,
  type TurnScopeKind,
} from './types.js';

export interface InboundTurnInput {
  secretaryAppId: string;
  inboundChatId: string;
  /** Pre-fold host-verified topic/root message id (undefined for DM or group main timeline). */
  inboundTopicId?: string;
  sessionId: string;
  turnId: string;
  workerGeneration: number;
  senderType: 'user' | 'app' | 'bot' | 'unknown';
  /** Undefined ONLY for direct live inbound human messages; e.g. 'schedule_creator' for schedules. */
  callerSource?: string;
  /** Host-verified union_id for human senders. */
  senderUnionId?: string;
  /** Host-verified bot appId: signed sender app_id cross-checked with the unionId roster mapping. */
  senderBotAppId?: string;
  /** Live schedule verification result from host scheduleAuthorityStore + live fire check. */
  scheduledTurn?: {
    verified: boolean;
    liveFire: boolean;
    creatorUnionId: string;
  };
  /** Live operator permission for group chats (`canOperate(appId, chatId, ownerOpenId)`). */
  ownerCanOperateInChat?: boolean;
  /** Live membership proof that both secretary and owner are in `inboundChatId` (always true for DM). */
  bothMembersInInboundChat?: boolean;
}

export interface LiveHostSnapshot {
  sessionId: string;
  turnId: string;
  workerGeneration: number;
  binding: SecretaryBinding | null;
  /** Real-time membership predicate: true iff both secretary and owner currently belong to `chatId` (and owner can operate). */
  hasChatAccess: (chatId: string) => boolean;
  /** Optional real-time topic provenance predicate: true iff `topicId` belongs to `chatId`. */
  verifyTopicInChat?: (chatId: string, topicId: string) => boolean;
}

/**
 * Resolve host-verified LiveTurnToken for an inbound message.
 * Returns null (zero injection, all commands refused) for any unauthorized caller.
 */
export function resolveLiveTurnToken(
  binding: SecretaryBinding | null,
  state: SecretaryStateFile | null,
  input: InboundTurnInput,
): LiveTurnToken | null {
  if (!binding || binding.status !== 'on' || binding.secretaryAppId !== input.secretaryAppId) {
    return null;
  }

  // 1. Scheduled turn (strictly Root DM only; NEVER falls back to `owner`).
  if (input.scheduledTurn) {
    if (
      !input.scheduledTurn.verified
      || !input.scheduledTurn.liveFire
      || input.scheduledTurn.creatorUnionId !== binding.ownerUnionId
      || input.inboundChatId !== binding.dmChatId
      || input.inboundTopicId !== undefined
    ) {
      return null;
    }
    return {
      secretaryAppId: binding.secretaryAppId,
      ownerUnionId: binding.ownerUnionId,
      inboundChatId: input.inboundChatId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      workerGeneration: input.workerGeneration,
      bindingRevision: binding.revision,
      principalKind: 'schedule',
      principalId: binding.ownerUnionId,
    };
  }

  // 2. Direct live human owner (`senderType === 'user' && !callerSource`).
  if (input.senderType === 'user' && !input.callerSource) {
    if (input.senderUnionId !== binding.ownerUnionId) return null;
    const isDm = input.inboundChatId === binding.dmChatId;
    if (!isDm) {
      if (input.ownerCanOperateInChat === false || input.bothMembersInInboundChat === false) {
        return null;
      }
    }
    return {
      secretaryAppId: binding.secretaryAppId,
      ownerUnionId: binding.ownerUnionId,
      inboundChatId: input.inboundChatId,
      ...(input.inboundTopicId ? { inboundTopicId: input.inboundTopicId } : {}),
      sessionId: input.sessionId,
      turnId: input.turnId,
      workerGeneration: input.workerGeneration,
      bindingRevision: binding.revision,
      principalKind: 'owner',
      principalId: binding.ownerUnionId,
    };
  }

  // 3. Executor bot `@` secretary (`senderType` is `'app'` OR `'bot'`, mapped by real open_id -> appId).
  if ((input.senderType === 'app' || input.senderType === 'bot') && input.senderBotAppId) {
    if (!state || input.bothMembersInInboundChat === false) return null;
    const exactNodeId = nodeIdFor(input.inboundChatId, input.inboundTopicId);
    const node = state.nodes[exactNodeId];
    if (!node) return null;
    const hasAssignedActiveTask = node.tasks.some(t => t.assignee.appId === input.senderBotAppId);
    if (!hasAssignedActiveTask) return null;

    return {
      secretaryAppId: binding.secretaryAppId,
      ownerUnionId: binding.ownerUnionId,
      inboundChatId: input.inboundChatId,
      ...(input.inboundTopicId ? { inboundTopicId: input.inboundTopicId } : {}),
      sessionId: input.sessionId,
      turnId: input.turnId,
      workerGeneration: input.workerGeneration,
      bindingRevision: binding.revision,
      principalKind: 'executor_bot',
      principalId: input.senderBotAppId,
    };
  }

  return null;
}

/** Derive exact scope kind from token (pre-fold inbound chat/topic + principal). */
export function resolveTurnScope(token: LiveTurnToken, dmChatId: string): TurnScopeKind {
  if (token.principalKind === 'executor_bot') return 'executor_task';
  if (token.inboundChatId === dmChatId && !token.inboundTopicId) return 'root_dm';
  if (token.inboundTopicId) return 'exact_topic';
  return 'group_main';
}

/** Current exact inbound nodeId for a token. */
export function tokenNodeId(token: LiveTurnToken): string {
  return nodeIdFor(token.inboundChatId, token.inboundTopicId);
}

/**
 * Re-verify all 8 token fields + live binding + inbound chat membership.
 * Must be called before returning read results, before disk commit, and before Feishu send.
 */
export function assertTokenLive(token: LiveTurnToken, host: LiveHostSnapshot): SecretaryBinding {
  const binding = host.binding;
  if (!binding || binding.status !== 'on' || binding.secretaryAppId !== token.secretaryAppId) {
    throw new SecretaryV2Error('secretary_binding_off', 'secretary binding is off');
  }
  if (binding.ownerUnionId !== token.ownerUnionId) {
    throw new SecretaryV2Error('secretary_unauthorized', 'binding owner mismatch');
  }
  if (binding.revision !== token.bindingRevision) {
    throw new SecretaryV2Error('secretary_binding_revision_changed', 'binding revision changed');
  }
  if (
    host.sessionId !== token.sessionId
    || host.turnId !== token.turnId
    || host.workerGeneration !== token.workerGeneration
  ) {
    throw new SecretaryV2Error('secretary_turn_stale', 'live turn no longer matches token');
  }
  if (token.principalKind === 'schedule' && token.inboundChatId !== binding.dmChatId) {
    throw new SecretaryV2Error('secretary_out_of_scope', 'schedule turn only allowed in root DM');
  }
  if (token.inboundChatId !== binding.dmChatId && !host.hasChatAccess(token.inboundChatId)) {
    throw new SecretaryV2Error('secretary_membership_revoked', `lost access to inbound chat ${token.inboundChatId}`);
  }
  return binding;
}

/**
 * Dynamic 4-way intersection check: can `token` view `targetNode`?
 *   tree ancestry ∩ audience isolation ∩ host provenance ∩ live target group membership.
 */
export function canViewNode(
  token: LiveTurnToken,
  state: SecretaryStateFile,
  host: LiveHostSnapshot,
  targetNode: SecretaryNode,
): boolean {
  const binding = host.binding;
  if (!binding || binding.status !== 'on' || binding.revision !== token.bindingRevision) return false;
  const scope = resolveTurnScope(token, binding.dmChatId);
  const currentId = tokenNodeId(token);

  // Live membership check for any non-DM target chat (including Root DM!).
  if (targetNode.chatId !== binding.dmChatId && !host.hasChatAccess(targetNode.chatId)) {
    return false;
  }

  // Provenance check for topic nodes if verifier supplied.
  if (targetNode.kind === 'topic' && targetNode.topicId && host.verifyTopicInChat) {
    if (!host.verifyTopicInChat(targetNode.chatId, targetNode.topicId)) return false;
  }

  switch (scope) {
    case 'root_dm':
      return isDescendantOrSelf(state.nodes, targetNode.id, state.rootId);
    case 'group_main':
      // Same-chat ONLY: group itself + same-chat topics; ZERO DM, ZERO ancestors, ZERO other chats.
      return targetNode.chatId === token.inboundChatId
        && isDescendantOrSelf(state.nodes, targetNode.id, currentId);
    case 'exact_topic':
      // Strictly this exact topic ONLY (even inside a folded shared/chat session).
      return targetNode.id === currentId;
    case 'executor_task':
      // Executor bot only views its own assigned tasks on exact inbound node (not full node/board).
      return targetNode.id === currentId
        && targetNode.tasks.some(t => t.assignee.appId === token.principalId);
  }
}

/** Can `token` view archived completion batch (frozen completion-time `(chatId, topicId)` audience)? */
export function canViewArchivedItem(
  token: LiveTurnToken,
  state: SecretaryStateFile,
  host: LiveHostSnapshot,
  item: ArchivedTaskItem,
): boolean {
  const binding = host.binding;
  if (!binding || binding.status !== 'on' || binding.revision !== token.bindingRevision) return false;
  const scope = resolveTurnScope(token, binding.dmChatId);

  if (scope === 'executor_task') return false;

  // Live target group membership check (even for Root DM!).
  if (item.chatId !== binding.dmChatId && !host.hasChatAccess(item.chatId)) {
    return false;
  }

  // Frozen audience check — reparenting/reopening NEVER expands historical batch readers.
  switch (scope) {
    case 'root_dm':
      return true;
    case 'group_main':
      return item.chatId === token.inboundChatId;
    case 'exact_topic':
      return item.chatId === token.inboundChatId && item.topicId === (token.inboundTopicId ?? null);
  }
}

/** Filter archive items strictly BEFORE computing counts or returning results. */
export function filterVisibleArchiveItems(
  token: LiveTurnToken,
  state: SecretaryStateFile,
  host: LiveHostSnapshot,
  items: ArchivedTaskItem[],
): ArchivedTaskItem[] {
  assertTokenLive(token, host);
  return items.filter(item => canViewArchivedItem(token, state, host, item));
}

export type SecretaryOperation =
  | { kind: 'binding_toggle'; chatType: 'p2p' | 'group' }
  | { kind: 'node_show'; targetNodeId: string }
  | { kind: 'node_summary'; targetNodeId: string }
  | { kind: 'node_archive'; targetNodeId: string }
  | { kind: 'node_attach'; targetNodeId: string; newParentId: string }
  | { kind: 'find' }
  | { kind: 'task_new'; targetNodeId: string }
  | { kind: 'task_update'; targetNodeId: string; task: SecretaryTask; nextStatus?: TaskStatus }
  | { kind: 'task_reopen'; batch: ArchivedTaskItem }
  | { kind: 'read'; targetNodeId: string }
  | { kind: 'read_chat'; chatId: string; topicId?: string }
  | { kind: 'inbox' }
  | { kind: 'nudge'; targetNodeId: string; task: SecretaryTask; mentionOpenIds: string[]; secretaryBotOpenId?: string };

/**
 * Authorize a concrete secretary operation against live host snapshot & state.
 * Throws typed `SecretaryV2Error` on any violation (fail-closed).
 */
export function authorizeOperation(
  token: LiveTurnToken,
  state: SecretaryStateFile,
  host: LiveHostSnapshot,
  op: SecretaryOperation,
): { scope: TurnScopeKind; principal: PrincipalKind } {
  const binding = assertTokenLive(token, host);
  const scope = resolveTurnScope(token, binding.dmChatId);

  const requireVisibleNode = (nodeId: string): SecretaryNode => {
    const node = state.nodes[nodeId];
    if (!node) throw new SecretaryV2Error('secretary_node_not_found', `node ${nodeId} not found`);
    if (!canViewNode(token, state, host, node)) {
      throw new SecretaryV2Error('secretary_out_of_scope', `node ${nodeId} is outside ${scope} scope`);
    }
    return node;
  };

  switch (op.kind) {
    case 'binding_toggle': {
      if (token.principalKind !== 'owner' || op.chatType !== 'p2p' || scope !== 'root_dm') {
        throw new SecretaryV2Error('secretary_unauthorized', '/secretary on|off is allowed only for owner in DM');
      }
      return { scope, principal: token.principalKind };
    }

    case 'find': {
      if (token.principalKind === 'executor_bot') {
        throw new SecretaryV2Error('secretary_unauthorized', 'executor bot cannot run secretary find');
      }
      return { scope, principal: token.principalKind };
    }

    case 'node_show': {
      if (token.principalKind === 'executor_bot') {
        throw new SecretaryV2Error('secretary_unauthorized', 'executor bot cannot run node show');
      }
      requireVisibleNode(op.targetNodeId);
      return { scope, principal: token.principalKind };
    }

    case 'node_summary': {
      if (token.principalKind === 'executor_bot') {
        throw new SecretaryV2Error('secretary_unauthorized', 'executor bot cannot update node summary');
      }
      requireVisibleNode(op.targetNodeId);
      return { scope, principal: token.principalKind };
    }

    case 'node_archive': {
      if (token.principalKind !== 'owner') {
        throw new SecretaryV2Error('secretary_unauthorized', 'only owner may archive nodes');
      }
      const node = requireVisibleNode(op.targetNodeId);
      if (node.kind === 'dm') {
        throw new SecretaryV2Error('secretary_out_of_scope', 'cannot archive root DM');
      }
      return { scope, principal: token.principalKind };
    }

    case 'node_attach': {
      if (token.principalKind !== 'owner' || scope === 'exact_topic') {
        throw new SecretaryV2Error('secretary_unauthorized', 'node attach denied for this scope/principal');
      }
      requireVisibleNode(op.targetNodeId);
      requireVisibleNode(op.newParentId);
      return { scope, principal: token.principalKind };
    }

    case 'task_new': {
      if (token.principalKind !== 'owner') {
        throw new SecretaryV2Error('secretary_unauthorized', 'only owner may create tasks');
      }
      requireVisibleNode(op.targetNodeId);
      return { scope, principal: token.principalKind };
    }

    case 'task_update': {
      const node = requireVisibleNode(op.targetNodeId);
      if (token.principalKind === 'executor_bot') {
        if (node.id !== tokenNodeId(token) || op.task.assignee.appId !== token.principalId) {
          throw new SecretaryV2Error('secretary_out_of_scope', 'executor bot may update only its own active task on this node');
        }
      }
      if (op.nextStatus !== undefined) {
        if (isTerminalTaskStatus(op.nextStatus) && token.principalKind !== 'owner') {
          throw new SecretaryV2Error('secretary_terminal_owner_only', `terminal status ${op.nextStatus} requires owner turn`);
        }
        if (op.task.status === 'delivered' && token.principalKind !== 'owner') {
          throw new SecretaryV2Error('secretary_delivered_locked', 'only owner may change status or reset timer after delivered');
        }
      }
      return { scope, principal: token.principalKind };
    }

    case 'task_reopen': {
      if (token.principalKind !== 'owner') {
        throw new SecretaryV2Error('secretary_unauthorized', 'only owner may reopen archived tasks');
      }
      if (!canViewArchivedItem(token, state, host, op.batch)) {
        throw new SecretaryV2Error('secretary_out_of_scope', 'archived batch is outside current scope');
      }
      return { scope, principal: token.principalKind };
    }

    case 'read': {
      if (token.principalKind === 'executor_bot') {
        throw new SecretaryV2Error('secretary_unauthorized', 'executor bot cannot run secretary read');
      }
      const node = requireVisibleNode(op.targetNodeId);
      if (node.kind === 'topic' && node.topicId && host.verifyTopicInChat) {
        if (!host.verifyTopicInChat(node.chatId, node.topicId)) {
          throw new SecretaryV2Error('secretary_topic_provenance_unverified', `topic ${node.topicId} not verified in ${node.chatId}`);
        }
      }
      return { scope, principal: token.principalKind };
    }

    case 'read_chat': {
      if (token.principalKind === 'executor_bot') {
        throw new SecretaryV2Error('secretary_unauthorized', 'executor bot cannot run secretary read');
      }
      if (scope === 'group_main' && op.chatId !== token.inboundChatId) {
        throw new SecretaryV2Error('secretary_out_of_scope', `chat ${op.chatId} is outside group_main scope`);
      }
      if (scope === 'exact_topic' && (op.chatId !== token.inboundChatId || op.topicId !== token.inboundTopicId)) {
        throw new SecretaryV2Error('secretary_out_of_scope', `target is outside exact_topic scope`);
      }
      if (op.chatId !== binding.dmChatId && !host.hasChatAccess(op.chatId)) {
        throw new SecretaryV2Error('secretary_membership_revoked', `lost access to target chat ${op.chatId}`);
      }
      if (op.topicId && host.verifyTopicInChat && !host.verifyTopicInChat(op.chatId, op.topicId)) {
        throw new SecretaryV2Error('secretary_topic_provenance_unverified', `topic ${op.topicId} not verified in ${op.chatId}`);
      }
      return { scope, principal: token.principalKind };
    }

    case 'inbox': {
      if (token.principalKind === 'executor_bot') {
        throw new SecretaryV2Error('secretary_unauthorized', 'executor bot cannot run secretary inbox');
      }
      if (scope !== 'root_dm') {
        throw new SecretaryV2Error('secretary_out_of_scope', `inbox is only allowed in root_dm scope (got ${scope})`);
      }
      return { scope, principal: token.principalKind };
    }

    case 'nudge': {
      if (token.principalKind === 'executor_bot') {
        throw new SecretaryV2Error('secretary_unauthorized', 'executor bot cannot run secretary nudge');
      }
      const node = requireVisibleNode(op.targetNodeId);
      if (node.kind === 'topic' && node.topicId && host.verifyTopicInChat) {
        if (!host.verifyTopicInChat(node.chatId, node.topicId)) {
          throw new SecretaryV2Error('secretary_topic_provenance_unverified', `topic ${node.topicId} not verified in ${node.chatId}`);
        }
      }
      if (op.secretaryBotOpenId && op.mentionOpenIds.includes(op.secretaryBotOpenId)) {
        throw new SecretaryV2Error('nudge_self_mention_forbidden', 'nudge cannot self-mention secretary bot');
      }
      return { scope, principal: token.principalKind };
    }
  }
}
