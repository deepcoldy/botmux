import { createHash } from 'node:crypto';
import { getBot } from '../../bot-registry.js';
import { config } from '../../config.js';
import { readOncallDeploymentEnv } from '../../services/oncall-deployment-config.js';
import { OncallGroupApiError, resolveOncallGroupTarget, sameOncallGroupTarget, type OncallGroupTarget } from '../../services/oncall-group-client.js';
import type { OncallFormDraft } from '../../services/oncall-form-store.js';
import {
  effectiveOncallPolicySnapshot,
  resolveEffectiveOncallPolicy,
  type OncallGroupPolicy,
  type ResolvedOncallGroupPolicy,
} from '../../services/oncall-group-policy.js';
import { oncallSourceEnabled, sourceGroupChatId, type OncallGroupSource } from '../../services/oncall-group-store.js';
import { evaluatePrivateOncallAccess } from '../../services/oncall-private-access.js';
import { logger } from '../../utils/logger.js';
import type { CardActionData } from './card-handler.js';
import { findCurrentChatUserMembers } from './client.js';

export const PRIVATE_ONCALL_DESCRIPTION = '用户通过私聊发起人工 Oncall';

export interface OncallRoutePolicyContext {
  groupChatId: string;
  policy: OncallGroupPolicy | undefined;
  effectivePolicy: ResolvedOncallGroupPolicy | undefined;
  policySnapshot: string;
}

export function loadRouteTarget(
  appId: string,
  policy: OncallGroupPolicy | undefined,
  groupChatId?: string,
  env = readOncallDeploymentEnv(),
): OncallGroupTarget {
  return resolveOncallGroupTarget(config.session.dataDir, appId, policy, groupChatId, env);
}

export function readOncallRoutePolicy(
  appId: string,
  source: Pick<OncallGroupSource, 'chatId' | 'privateIntake'>,
): OncallRoutePolicyContext {
  const groupChatId = sourceGroupChatId(source);
  const policy = getBot(appId).config.oncallGroup;
  return {
    groupChatId,
    policy,
    effectivePolicy: resolveEffectiveOncallPolicy(policy, groupChatId),
    policySnapshot: effectiveOncallPolicySnapshot(policy, groupChatId),
  };
}

export function assertOncallRouteUnchanged(
  appId: string,
  groupChatId: string,
  expectedPolicySnapshot: string,
  expectedTargetFingerprint: string,
  message: string,
  source?: Pick<OncallGroupSource, 'chatId' | 'privateIntake'>,
): void {
  const latestPolicy = getBot(appId).config.oncallGroup;
  if ((source && !oncallSourceEnabled(latestPolicy, source))
    || effectiveOncallPolicySnapshot(latestPolicy, groupChatId) !== expectedPolicySnapshot
    || !sameOncallGroupTarget(loadRouteTarget(appId, latestPolicy, groupChatId), expectedTargetFingerprint)) {
    throw new Error(message);
  }
}

export function classifiedCardPolicy(
  policy: OncallGroupPolicy | undefined,
  draft: Pick<OncallFormDraft, 'source' | 'ownerOpenId'>,
): boolean {
  const effective = resolveEffectiveOncallPolicy(policy, sourceGroupChatId(draft.source));
  return oncallSourceEnabled(policy, draft.source)
    && effective?.flowMode === 'classify'
    && (draft.source.privateIntake
      ? draft.ownerOpenId === draft.source.privateIntake.ownerOpenId
      : effective.formDisplay === 'thread_card');
}

export function privateOncallSessionId(source: OncallGroupSource, ownerOpenId: string): string {
  return 'oncall-private-' + createHash('sha256')
    .update(JSON.stringify([source.appId, source.chatId, source.sessionId ?? source.questionId, ownerOpenId])).digest('hex');
}

export async function assertPrivateOncallCardAccess(
  source: OncallGroupSource,
  operator: NonNullable<CardActionData['operator']>,
): Promise<void> {
  if (!source.privateIntake) return;
  const openId = operator.open_id;
  if (!openId) throw new Error('暂时无法确认咨询权限，请联系原群管理员。');
  // Keep one-shot card rendering independent of the event runtime. Card actions
  // run after daemon initialization, and the module cache makes rechecks cheap.
  const { evaluateTalk } = await import('./event-dispatcher.js');
  const access = await evaluatePrivateOncallAccess(
    { appId: source.appId, chatId: source.chatId, privateIntake: source.privateIntake },
    { openId, unionId: operator.union_id },
    { policy: getBot(source.appId).config.oncallGroup, evaluateTalk, findCurrentChatUserMembers },
  );
  if (!access.allowed) throw new Error('暂时无法确认咨询权限，请联系原群管理员。');
}

/** Cards that can never be updated again: withdrawn (also as recorded by the
 * reply-card store, or blocked under the stop topic policy) or past Lark's edit window. */
export function oncallCardUnchangeable(error: unknown): 'expired' | 'gone' | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.name === 'MessageUpdateExpiredError') return 'expired';
  if (error.name === 'MessageWithdrawnError' || error.name === 'ReplyCardWithdrawnError') return 'gone';
  return error.name === 'TopicSendError' && (error as { code?: string }).code === 'TOPIC_SEND_BLOCKED' ? 'gone' : undefined;
}

export function oncallError(error: unknown): { toast: { type: 'error'; content: string } } {
  return { toast: { type: 'error', content: error instanceof Error ? error.message : 'Oncall 暂不可用，请重试' } };
}

export function logOncallCreationFailure(error: unknown, submittedAtMs = Date.now()): void {
  const reason = error instanceof OncallGroupApiError ? error.reason : 'unknown';
  const status = error instanceof OncallGroupApiError ? error.status : undefined;
  const apiCode = error instanceof OncallGroupApiError ? error.apiCode : undefined;
  // Never log gateway bodies, user data, or credentials from the original error.
  logger.warn(`[oncall-group] Create outcome reason=${reason} http=${status ?? 'none'} code=${apiCode ?? 'none'} elapsedMs=${Date.now() - submittedAtMs}`);
}
