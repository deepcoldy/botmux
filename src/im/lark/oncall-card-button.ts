import { createHash } from 'node:crypto';
import { getBot } from '../../bot-registry.js';
import { config } from '../../config.js';
import { readOncallDeploymentEnv } from '../../services/oncall-deployment-config.js';
import {
  oncallGroupEnabled,
  resolveEffectiveOncallPolicy,
  type OncallGroupPolicy,
} from '../../services/oncall-group-policy.js';
import {
  OncallGroupStore,
  oncallSourceEnabled,
  pendingOncallMessageIds,
  type OncallGroupSource,
} from '../../services/oncall-group-store.js';
import { createNativeOncallLink } from '../../services/oncall-platform.js';
import { readOncallPresetOptions } from '../../services/oncall-preset-options.js';
import { logger } from '../../utils/logger.js';
import { getMessageDetail } from './client.js';
import { chatAppLink } from './lark-hosts.js';
import { parseApiMessage } from './message-parser.js';
import { buildOncallGroupColumn } from './oncall-card-actions.js';
import { loadRouteTarget } from './oncall-context.js';

export interface OncallCardContext {
  appId: string;
  sessionId?: string;
  questionId: string;
  phase: 'first' | 'final';
  nativeLink?: string;
  messageId?: string;
  privateIntake?: OncallGroupSource['privateIntake'];
}

export function stripOncallGroupButton(raw: string): string {
  const card = JSON.parse(raw);
  if (!Array.isArray(card.body?.elements)) return raw;
  card.body.elements = card.body.elements.filter((item: any) => item.element_id !== 'botmux_oncall_group');
  for (const item of card.body.elements) if (Array.isArray(item.columns)) {
    item.columns = item.columns.filter((column: any) => column.element_id !== 'botmux_oncall_group_column');
  }
  return JSON.stringify(card);
}

export function attachOncallGroupButton(
  raw: string,
  policy: OncallGroupPolicy | undefined,
  chatId: string,
  chatType?: string,
  context?: OncallCardContext,
): string {
  let options: Parameters<typeof buildOncallGroupColumn>[0] = {};
  const privateIntake = context?.privateIntake;
  const groupChatId = privateIntake?.groupChatId ?? chatId;
  const effectivePolicy = resolveEffectiveOncallPolicy(policy, groupChatId);
  const canShow = (chatType !== 'p2p' || !!privateIntake) && oncallSourceEnabled(policy, { chatId, privateIntake });
  if (context) {
    raw = stripOncallGroupButton(raw);
    const store = new OncallGroupStore(config.session.dataDir);
    const request = store.getRequest({ ...context, chatId, messageId: '', answer: '' });
    if ((chatType === 'p2p' && !privateIntake) || (!canShow && request?.status !== 'succeeded')) return raw;
    const turnNumber = context.sessionId ? store.registerTurn(context.appId, context.sessionId, context.questionId, { chatId }) : 1;
    if (request?.status === 'succeeded' && request.openChatId) options = {
      href: privateIntake ? chatAppLink(request.openChatId, getBot(context.appId).config.brand) : request.inviteLink,
      joinGroup: true,
      status: '进入人工 Oncall 群',
      retryForward: request.forwardMode !== 'none' && request.handoffError !== 'restricted_merge'
        && (request.conversationScopePending === true || pendingOncallMessageIds(request).length > 0),
      handoffStatus: request.forwardMode === 'none' ? undefined
        : request.handoffError === 'restricted_merge' ? '对话含受限消息，无法合并转交'
          : request.handoffError === 'waiting_for_bot' ? '等待机器人入群，原对话尚未转交' : undefined,
    };
    else {
      // A migrated entry was already visible on the source group's answer.
      const continuedEntry = privateIntake && context.sessionId?.startsWith('oncall-private-');
      if (!canShow
        || (!continuedEntry && turnNumber < (effectivePolicy?.button?.minTurns ?? 1))
        || ((effectivePolicy?.button?.timing ?? 'final') === 'final' && context.phase !== 'final')) return raw;
      if (request && request.status !== 'failed') options = {
        disabled: true,
        status: request.status === 'pending' ? '正在发起人工 Oncall' : '建群结果待确认',
      };
      else if (effectivePolicy?.flowMode === 'classify' && (effectivePolicy.formDisplay ?? 'native') === 'native' && context.nativeLink) {
        try {
          const page = new URL(new URL(context.nativeLink).searchParams.get('url') ?? '');
          if (page.searchParams.get('tenant') === String(loadRouteTarget(context.appId, policy, groupChatId).tenantId)) options.href = context.nativeLink;
        } catch { /* Rebuild unavailable or outdated links through the original button. */ }
      }
    }
  } else if (!canShow) return raw;
  if ((effectivePolicy?.flowMode ?? 'direct') === 'direct' && !options.href && !options.joinGroup && !options.disabled) {
    let destination = '使用管理员预设的业务线、区域和问题分类。';
    if (context) {
      try {
        const target = loadRouteTarget(context.appId, policy, groupChatId);
        const presentation = readOncallPresetOptions(config.session.dataDir, context.appId, target);
        const region = presentation?.regions.find(item => item.value === target.region);
        const category = region?.categories.find(item => item.value === String(target.typeId));
        if (presentation && region && category) destination = `业务线：${presentation.tenantName}\n受理区域：${region.label}\n问题分类：${category.label}`;
      } catch { /* Confirmation still explains the consequences when labels are unavailable. */ }
    }
    const handoff = effectivePolicy?.forwardMode === 'none'
      ? '不自动转发对话记录'
      : `转交提交前的当前会话对话及附件（${effectivePolicy?.forwardMode === 'merge' ? '合并为聊天记录' : '逐条消息'}）`;
    options.confirmText = `${destination}\n对话交接：${handoff}。\n确认后将创建人工群并通知对应值班人员；取消不会发起 Oncall。`;
  }
  const card = JSON.parse(raw);
  const elements = card.body?.elements;
  if (!Array.isArray(elements) || elements.some((item: any) => item.element_id === 'botmux_oncall_group'
    || item.columns?.some((column: any) => column.element_id === 'botmux_oncall_group_column'))) return raw;
  const control = buildOncallGroupColumn(options);
  const chrome = elements.find((item: any) => item.element_id === 'botmux_reply_actions' && Array.isArray(item.columns));
  const footerIndex = elements.findIndex((item: any) => item.element_id === 'botmux_reply_footer');
  if (chrome) chrome.columns.push(control);
  else if (footerIndex >= 0) {
    const footer = elements[footerIndex];
    elements[footerIndex] = {
      tag: 'column_set', element_id: 'botmux_reply_actions', flex_mode: 'none',
      horizontal_spacing: '8px', vertical_align: 'center', columns: [
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [footer] }, control,
      ],
    };
  } else elements.push({
    tag: 'column_set', element_id: 'botmux_oncall_group', flex_mode: 'none',
    horizontal_spacing: '8px', vertical_align: 'center', columns: [
      { tag: 'column', width: 'weighted', weight: 1, elements: [] }, control,
    ],
  });
  return JSON.stringify(card);
}

export function recordOncallGroupDelivery(dataDir: string, { card, ...source }: OncallGroupSource & { card: Record<string, any> }): void {
  if (!source.sessionId && !card.body?.elements?.some((item: any) => item.element_id === 'botmux_oncall_group'
    || item.columns?.some((column: any) => column.element_id === 'botmux_oncall_group_column'))) return;
  try {
    const store = new OncallGroupStore(dataDir);
    if (source.sessionId && !oncallSourceEnabled(getBot(source.appId).config.oncallGroup, source) && !store.getRequest(source)) return;
    store.recordSource({ ...source, cardJson: JSON.stringify(card) });
  }
  catch { logger.warn('[oncall-group] Could not index the delivered card; the answer must not be resent'); }
}

const nativeLinks = new Map<string, Promise<string | undefined>>();
/** A read-only preload, shared by the daemon and CLI final delivery. A platform
 * launch URL is never recorded as a created ticket or a successful handoff. */
export async function prepareNativeOncallCard(appId: string, chatId: string, questionId: string, sessionId?: string): Promise<string | undefined> {
  if (!questionId.startsWith('om_')) return undefined;
  const bot = getBot(appId).config;
  const effectivePolicy = resolveEffectiveOncallPolicy(bot.oncallGroup, chatId);
  if (!oncallGroupEnabled(bot.oncallGroup, chatId) || effectivePolicy?.flowMode !== 'classify'
    || (effectivePolicy.formDisplay ?? 'native') !== 'native') return undefined;
  let target, deployment;
  try {
    deployment = readOncallDeploymentEnv();
    target = loadRouteTarget(appId, bot.oncallGroup, chatId, deployment);
  } catch { return undefined; }
  const secret = deployment.ONCALL_SERVICE_SECRET?.trim() ?? '';
  if (!secret && sessionId) {
    const prior = new OncallGroupStore(config.session.dataDir).latest(appId, sessionId);
    if (prior?.questionId === questionId && prior.nativeLink) {
      try {
        const page = new URL(new URL(prior.nativeLink).searchParams.get('url') ?? '');
        if (page.searchParams.get('tenant') === String(target.tenantId)) return prior.nativeLink;
      } catch { /* untrusted or outdated cached link */ }
    }
    return undefined;
  }
  const key = JSON.stringify([appId, chatId, questionId, target.endpoint, target.tenantId, createHash('sha256').update(secret).digest('hex')]);
  const existing = nativeLinks.get(key);
  if (existing) return existing;
  const operation = (async () => {
    try {
      const detail = await getMessageDetail(appId, questionId);
      const question = parseApiMessage(detail?.items?.[0] ?? detail ?? {}).content;
      return await createNativeOncallLink(target, secret, '', question, bot.brand);
    } catch {
      nativeLinks.delete(key);
      logger.warn('[oncall-group] Native launch URL is unavailable; credentials and response bodies are not logged');
      return undefined;
    }
  })();
  nativeLinks.set(key, operation);
  if (nativeLinks.size > 512) nativeLinks.delete(nativeLinks.keys().next().value!);
  return operation;
}
