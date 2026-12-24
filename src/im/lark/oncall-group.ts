import { join } from 'node:path';
import { getBot } from '../../bot-registry.js';
import { config } from '../../config.js';
import { coordinationModeIsPrimary } from '../../services/durable-coordination-runtime.js';
import { readOncallDeploymentEnv } from '../../services/oncall-deployment-config.js';
import { createOncallGroup, OncallGroupApiError } from '../../services/oncall-group-client.js';
import { oncallGroupEnabled, oncallPrivateIntakeEnabled, resolveEffectiveOncallPolicy } from '../../services/oncall-group-policy.js';
import { OncallGroupStore, pendingOncallMessageIds, sourceGroupChatId, type OncallGroupSource } from '../../services/oncall-group-store.js';
import { OncallPrivateIntakeStore, privateIntakeDeliveryId } from '../../services/oncall-private-intake.js';
import { withFileLock } from '../../utils/file-lock.js';
import { logger } from '../../utils/logger.js';
import type { CardActionData } from './card-handler.js';
import { getMessageDetail, replyMessage } from './client.js';
import { chatAppLink } from './lark-hosts.js';
import { parseApiMessage } from './message-parser.js';
import { prepareNativeOncallCard } from './oncall-card-button.js';
import {
  assertOncallRouteUnchanged,
  assertPrivateOncallCardAccess,
  loadRouteTarget,
  logOncallCreationFailure,
  oncallError,
  PRIVATE_ONCALL_DESCRIPTION,
  privateOncallSessionId,
  readOncallRoutePolicy,
} from './oncall-context.js';
import { handleOncallFormAction, openOncallForm } from './oncall-form-lifecycle.js';
import {
  forwardOncallConversation,
  prepareOncallGroupInvite,
  refreshOncallSessionCard,
  snapshotOncallConversation,
  type OncallCardRefreshOutcome,
} from './oncall-handoff.js';
import { resolveOncallUsername } from './oncall-identity.js';

export { buildOncallGroupColumn } from './oncall-card-actions.js';
export {
  attachOncallGroupButton,
  prepareNativeOncallCard,
  recordOncallGroupDelivery,
  stripOncallGroupButton,
  type OncallCardContext,
} from './oncall-card-button.js';
export { handleOncallFormAction, refreshOncallFormCard } from './oncall-form-lifecycle.js';
export {
  forwardOncallConversation,
  prepareOncallGroupInvite,
  reconcileOncallReplyCard,
  refreshOncallSessionCard,
  snapshotOncallConversation,
} from './oncall-handoff.js';
export {
  reconcileNativeOncallSubmissions,
  retryPendingOncallHandoffs,
  startOncallHandoffRecovery,
} from './oncall-recovery.js';

/** Cards that already received a fallback reply because the card itself expired. */
const oncallInviteReplies = new Set<string>();

export async function handleOncallGroupAction(data: CardActionData, appId: string): Promise<any> {
  if (String(data.action?.value?.action ?? '').startsWith('oncall_group_form_')) return handleOncallFormAction(data, appId);
  const store = new OncallGroupStore(config.session.dataDir);
  const source = data.context?.open_message_id ? store.findSource(appId, data.context.open_message_id) : undefined;
  if (source?.privateIntake) {
    if (!data.operator?.open_id || data.operator.open_id !== source.privateIntake.ownerOpenId
      || (data.context?.open_chat_id && data.context.open_chat_id !== source.chatId)) {
      return oncallError(new Error('仅原私聊咨询人可操作此卡片'));
    }
    try { await assertPrivateOncallCardAccess(source, data.operator); }
    catch (error) { return oncallError(error); }
  }
  if (data.action?.value?.action === 'oncall_group_join') {
    if (!source || (data.context?.open_chat_id && data.context.open_chat_id !== source.chatId)
      || !data.operator?.open_id?.startsWith('ou_') || store.getRequest(source)?.status !== 'succeeded') {
      return oncallError(new Error('人工群入口已失效，请从原结果卡进入'));
    }
    const replyKey = JSON.stringify([config.session.dataDir, appId, source.messageId]);
    if (oncallInviteReplies.has(replyKey) && store.getRequest(source)?.inviteLink) {
      return { toast: { type: 'info', content: '入群邀请已回复在本卡下方，请点击该链接进入人工群' } };
    }
    if (source.privateIntake) {
      return {
        toast: { type: 'info', content: '请从当前私聊结果卡打开人工群' },
        afterAck: () => refreshOncallSessionCard(source),
      };
    }
    try {
      await prepareOncallGroupInvite(source);
      return {
        toast: { type: 'success', content: '入群邀请已就绪，请再次点击进入人工群' },
        afterAck: async () => {
          // Callback completion can restore the old view if this patch precedes its ACK.
          // A clicked card that can no longer change still has to deliver the link.
          let replyWithLink = !source.cardJson && !source.sessionId;
          try {
            await refreshOncallSessionCard(source, { onExpired: messageId => { if (messageId === source.messageId) replyWithLink = true; } });
          } finally {
            const link = store.getRequest(source)?.inviteLink;
            // The in-flight dedupe ends at ACK, so repeated or concurrent clicks reach here.
            if (replyWithLink && link && !oncallInviteReplies.has(replyKey)) {
              if (oncallInviteReplies.size >= 10_000) oncallInviteReplies.clear();
              oncallInviteReplies.add(replyKey);
              try { await replyMessage(appId, source.messageId, `人工 Oncall 群入群邀请：${link}`, 'text', true); }
              catch (error) { oncallInviteReplies.delete(replyKey); throw error; }
            }
          }
        },
      };
    } catch { return oncallError(new Error('人工群入群邀请暂不可用，请联系管理员将机器人加入人工群并允许分享群')); }
  }
  const bot = getBot(appId).config;
  if (!source || (source.privateIntake && source.privateIntake.chatId !== source.chatId)
    || (data.context?.open_chat_id && data.context.open_chat_id !== source.chatId)) {
    return oncallError(new Error('找不到原回答卡，请从最新回答卡发起转人工'));
  }
  const route = readOncallRoutePolicy(appId, source);
  if (!oncallGroupEnabled(route.policy, route.groupChatId)) {
    return { toast: { type: 'info', content: '管理员已关闭本群转人工，请联系管理员确认' } };
  }
  if (!data.operator?.open_id?.startsWith('ou_')) return { toast: { type: 'error', content: '无法确认点击者身份' } };
  const existingRequest = store.getRequest(source);
  if (!source.privateIntake && (oncallPrivateIntakeEnabled(route.policy, source.chatId)
    || store.latest(appId, privateOncallSessionId(source, data.operator.open_id)))
    && (!existingRequest || existingRequest.status === 'failed') && data.action?.value?.action === 'oncall_group_create') {
    try { return await continueOncallInPrivate(source, data.operator); }
    catch (error) { return oncallError(error); }
  }
  if (data.action?.value?.action === 'oncall_group_forward') {
    if (!existingRequest || existingRequest.status !== 'succeeded' || existingRequest.operatorOpenId !== data.operator.open_id) {
      return oncallError(new Error('仅原提单人可重试转交对话'));
    }
    if (existingRequest.forwardMode === 'none') return { toast: { type: 'info', content: '本次建群未启用对话交接' } };
    await forwardOncallConversation(source);
    let refreshOutcome: OncallCardRefreshOutcome | undefined;
    try {
      refreshOutcome = await refreshOncallSessionCard(source);
    } catch (error) {
      // A partial patch failure carries the per-card outcome on the AggregateError.
      refreshOutcome = (error as { refreshOutcome?: OncallCardRefreshOutcome } | null)?.refreshOutcome;
    }
    const after = store.getRequest(source);
    if (after?.handoffError === 'restricted_merge') {
      const restrictedContent = '对话含受限消息，无法合并转交';
      // Suppress the generic slow-toast DM only when the clicked card itself was
      // actually patched with this status. If the patch failed or the card is
      // expired/withdrawn, omit afterAck so the wrapper fallback still notifies.
      const clickedCardPatched = refreshOutcome?.patchedMessageIds.includes(source.messageId) === true;
      return clickedCardPatched
        ? { toast: { type: 'error' as const, content: restrictedContent }, afterAck: () => {} }
        : { toast: { type: 'error' as const, content: restrictedContent } };
    }
    return after?.conversationScopePending || pendingOncallMessageIds(after).length
      ? oncallError(new Error(after?.forwardingBlocked ? '转发结果未知且已超出去重窗口，请管理员核对，勿重复转发' : '部分对话尚未转交，请检查机器人在 Oncall 群内的权限后重试'))
      : { toast: { type: 'success', content: '对话交接已完成' } };
  }
  if (route.effectivePolicy?.flowMode === 'classify' && (!existingRequest || existingRequest.status === 'failed')) {
    try {
      if (source.privateIntake || (route.effectivePolicy.formDisplay ?? 'native') === 'thread_card') {
        return await openOncallForm(source, data.operator);
      }
      const targetSnapshot = JSON.stringify(loadRouteTarget(appId, route.policy, route.groupChatId));
      const href = await prepareNativeOncallCard(appId, source.chatId, source.questionId);
      if (!href) throw new Error('原生提单入口暂不可用，请检查连接配置');
      const original = source;
      const beforeWrite = () => {
        assertOncallRouteUnchanged(appId, route.groupChatId, route.policySnapshot, targetSnapshot, '配置已变更，请重新打开入口');
        const current = store.findSource(appId, original.messageId);
        if (!current || current.questionId !== original.questionId || current.chatId !== original.chatId) throw new Error('原回答卡已失效');
        const request = store.getRequest(current);
        if (request && request.status !== 'failed') throw new Error('此会话已有请求，请从原回答卡继续');
      };
      return {
        toast: { type: 'info', content: '请点击原回答卡的转人工按钮打开飞书侧栏' },
        afterAck: async () => {
          beforeWrite();
          const current = { ...store.findSource(appId, original.messageId)!, nativeLink: href };
          store.recordSource(current);
          await refreshOncallSessionCard(current, { prepareInvite: false, beforeWrite });
        },
      };
    } catch (error) { return oncallError(error); }
  }
  let text: string;
  try {
    let result = store.getRequest(source);
    if (!result || result.status === 'failed') {
      const deployment = readOncallDeploymentEnv();
      const target = loadRouteTarget(appId, route.policy, route.groupChatId, deployment);
      if (!target.typeId || !target.region) throw new Error('直接建群需要配置固定区域和分类');
      const secret = deployment.ONCALL_SERVICE_SECRET?.trim();
      if (!secret) throw new Error('Oncall 服务账号凭据尚未配置，请联系机器人管理员设置 ONCALL_SERVICE_SECRET');
      const username = await resolveOncallUsername(appId, data.operator, target, deployment);
      let message = PRIVATE_ONCALL_DESCRIPTION;
      if (!source.privateIntake) {
        let question = '';
        if (source.questionId.startsWith('om_')) {
          try {
            const detail = await getMessageDetail(appId, source.questionId);
            question = parseApiMessage(detail?.items?.[0] ?? detail ?? {}).content;
          } catch { throw new Error('无法读取原问题，请稍后重试'); }
        }
        message = [
          `问题：${question.slice(0, 8000)}`,
          `回答：${source.answer.slice(0, 16000)}`,
          `来源群：${chatAppLink(source.chatId, bot.brand)}\n原消息：${source.questionId}`,
        ].join('\n\n');
      }
      const targetSnapshot = JSON.stringify(target);
      assertOncallRouteUnchanged(appId, route.groupChatId, route.policySnapshot, targetSnapshot, '配置已变更，请重新发起', source);
      const snapshot = source.sessionId ? await snapshotOncallConversation(source) : undefined;
      if (source.privateIntake) await assertPrivateOncallCardAccess(source, data.operator);
      assertOncallRouteUnchanged(appId, route.groupChatId, route.policySnapshot, targetSnapshot, '配置已变更，请重新发起', source);
      if (store.claim(source, data.operator.open_id, snapshot, { target, username, region: target.region, typeId: target.typeId })) {
        const attemptId = store.getRequest(source)?.attemptId;
        try {
          const created = await createOncallGroup(target, secret, username, message, fetch, undefined, attemptId);
          store.finish(source, { status: 'succeeded', ...created }, attemptId);
          if (source.sessionId) await forwardOncallConversation(source);
        } catch (error) {
          logOncallCreationFailure(error, store.getRequest(source)?.submittedAtMs);
          store.finish(source, { status: error instanceof OncallGroupApiError && !error.uncertain ? 'failed' : 'unknown' }, attemptId);
          if (error instanceof OncallGroupApiError) throw error;
        }
      }
      result = store.getRequest(source);
    }
    if (result?.status === 'succeeded') await prepareOncallGroupInvite(source).catch(() => {});
    const invite = store.getRequest(source)?.inviteLink;
    text = result?.status === 'succeeded' && result.openChatId ? `Oncall 群：${invite ?? chatAppLink(result.openChatId, bot.brand)}`
      : result?.status === 'failed' ? '拉起 Oncall 群失败，可再次点击重试'
        : '建群请求已提交，暂未确认结果，请勿重复创建；若长时间无结果，请联系管理员核对';
  } catch (error) {
    if (source.sessionId) return oncallError(error);
    text = error instanceof Error ? error.message : 'Oncall 建群暂不可用';
  }
  if (source.sessionId) await refreshOncallSessionCard(source).catch(() => logger.warn('[oncall-group] Latest card refresh pending'));
  else {
    if (store.getRequest(source)?.status === 'succeeded') await refreshOncallSessionCard(source).catch(() => {});
    await replyMessage(appId, source.messageId, text, 'text', true);
  }
}

/** A delivered public card remains a valid entry after switching to private
 * intake. Only a neutral receipt crosses into the DM; the old conversation is
 * never copied, and each clicker has their own persistent handoff session. */
async function continueOncallInPrivate(source: OncallGroupSource, operator: NonNullable<CardActionData['operator']>): Promise<any> {
  if (coordinationModeIsPrimary()) throw new Error('当前部署暂不支持私聊接待，请联系该群管理员');
  const ownerOpenId = operator.open_id!;
  const groups = new OncallGroupStore(config.session.dataDir);
  const sessionId = privateOncallSessionId(source, ownerOpenId);
  const beforeWrite = () => {
    if (!oncallGroupEnabled(getBot(source.appId).config.oncallGroup, source.chatId)) {
      throw new Error('管理员已关闭本群转人工，请联系管理员确认');
    }
  };
  // The source's existing index creates this parent directory. Serialize the
  // receipt and form publication across repeated clicks, cards and processes.
  return withFileLock(join(config.session.dataDir, 'oncall-groups', sessionId), async () => {
    beforeWrite();
    const originalRequest = groups.getRequest(source);
    if (originalRequest && originalRequest.status !== 'failed') {
      return {
        toast: { type: 'info', content: '本会话已有 Oncall 请求，请从原回答卡继续' },
        afterAck: () => refreshOncallSessionCard(source),
      };
    }
    let current = groups.latest(source.appId, sessionId);
    if (!current) {
      const anchor = groups.sessionSources(source)[0] ?? source;
      const intakes = new OncallPrivateIntakeStore(config.session.dataDir);
      const delivery = intakes.findDelivery(source.appId, ownerOpenId, anchor.messageId);
      let binding = delivery?.binding;
      const cardJson = JSON.stringify({
        schema: '2.0',
        body: { elements: [{ tag: 'markdown', content: '请在此私聊继续转人工，建群后按对话交接设置处理本次咨询。' }] },
      });
      if (!binding) {
        // A provider timeout is retryable only inside its deduplication window.
        if (delivery && Date.now() - delivery.startedAtMs > 55 * 60_000) {
          throw new Error('私聊投递结果尚待核对，请联系管理员，避免重复发送');
        }
        if (!delivery) intakes.beginDelivery(source.appId, ownerOpenId, anchor.messageId);
        const client = await import('./client.js');
        const receipt = await client.sendUserMessageReceipt(
          source.appId,
          ownerOpenId,
          cardJson,
          'interactive',
          privateIntakeDeliveryId(source.appId, sessionId),
          { timeoutMs: 15_000 },
          { beforeWrite },
        );
        binding = intakes.record({
          appId: source.appId,
          groupChatId: source.chatId,
          groupMessageId: anchor.messageId,
          chatId: receipt.chatId ?? '',
          rootMessageId: receipt.messageId,
          ownerOpenId,
          createdAtMs: Date.now(),
        });
      }
      // Rebuild the source from the durable receipt if indexing was interrupted.
      current = {
        appId: source.appId,
        sessionId,
        chatId: binding.chatId,
        rootId: binding.rootMessageId,
        messageId: binding.rootMessageId,
        questionId: binding.rootMessageId,
        publicQuestionId: source.questionId,
        answer: '',
        cardJson,
        privateIntake: binding,
      };
      groups.recordSource(current);
    }
    // This also settles a crash after source indexing but before delivery finish.
    new OncallPrivateIntakeStore(config.session.dataDir).finishDelivery(current.privateIntake!);
    beforeWrite();
    const request = groups.getRequest(current);
    if (current.privateIntake) await assertPrivateOncallCardAccess(current, operator);
    const effective = resolveEffectiveOncallPolicy(getBot(source.appId).config.oncallGroup, sourceGroupChatId(current));
    if (effective?.flowMode !== 'classify' || (request && request.status !== 'failed')) {
      await refreshOncallSessionCard(current);
    } else await openOncallForm(current, operator);
    return { toast: { type: 'info', content: '已在机器人私聊中继续转人工，请打开私聊查看' } };
  });
}
