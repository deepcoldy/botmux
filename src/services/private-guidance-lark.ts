import { guidanceQueueSnapshot, guidanceReceipt } from '../utils/duty-steering.js';
import { materializeDashboardImages } from '../core/dashboard-images.js';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { getBot, getBotBrand, getStrictOwnerOpenId, ownerResolutionAllowsAnonymous } from '../bot-registry.js';
import { stripBotmuxEnvelopeBlocks } from '../utils/prompt-display-strip.js';
import { config } from '../config.js';
import { withBotSteerDirective } from '../core/bot-steer-directive.js';
import { isNativeTopicId } from '../core/native-topic-id.js';
import { botInjectedEnv } from '../core/env-policy.js';
import { botOneShotEnv } from '../core/session-env-resolve.js';
import { privateReplyEnabled } from '../core/private-reply.js';
import { fallbackTurnId, resolveSessionReplyTarget } from '../core/reply-target.js';
import { triggerSessionTurn } from '../core/trigger-session.js';
import { findActiveBySessionId, getActiveSessionsRegistry, guideCodexAppQueue, publishDutyReply } from '../core/worker-pool.js';
import { resolveDashboardAdminOpenIds } from '../dashboard/dashboard-admins.js';
import { resolveVerifiedUserIdentityByUnionId, type ResolvedSender } from '../im/lark/identity-cache.js';
import { getMessageDetail, resolveUserUnionId } from '../im/lark/client.js';
import { chatAppLink, threadAppLink } from '../im/lark/lark-hosts.js';
import { extractAuthoredMessageText, extractCardContent } from '../im/lark/message-parser.js';
import type { FrozenSessionReplyTarget, LarkAttachment, Session } from '../types.js';
import { computeCodexAppSteerable } from '../utils/codex-app-steerable.js';
import { readPrivateGuidanceMessages } from './codex-app-threads.js';
import { drainTranscript, extractAssistantText, extractTurnStartText, isMeaningfulUserEvent, pickAssistantTextEvents } from './claude-transcript.js';
import { codexSessionsRootFromRolloutPath, drainCodexRollout } from './codex-transcript.js';
import { effectiveCodexInstanceBinding, resolveSessionFrozenCodexHome } from './codex-instance-pool.js';
import { dutyHistoryTurnPrefix, dutyPublishTurnPrefix, dutyTurnTimeoutMs, privateGuidanceCliId, supportsSessionPrivateGuidance } from '../utils/duty-turn.js';
import { drainGrokUpdates } from './grok-transcript.js';
import { drainPiTranscript, resetPiPendingTurnState } from './pi-transcript.js';
import { resolveTraexChildHome } from './traex-paths.js';
import { readTraexRolloutEvents } from './traex-transcript.js';
import { privateGuidance, parseGuidanceDraftContent, recordGuidanceReplyTarget, recordLateGuidanceFailure, recordLateGuidanceFinal, type GuidanceMessage } from './private-guidance.js';
import { hostRequiresCredentialIsolation } from './session-group-title.js';
import { updateSession } from './session-store.js';
import { resolveSessionTranscriptPath } from './transcript-resolver.js';

const guidanceDependencies = {
  getBotConfig: (app: string) => getBot(app).config,
  getStrictOwnerOpenId, ownerResolutionAllowsAnonymous, resolveVerifiedUserIdentityByUnionId, resolveDashboardAdminOpenIds, resolveUserUnionId, getMessageDetail,
  findActiveBySessionId, getActiveSessionsRegistry, guideCodexAppQueue, publishDutyReply, triggerSessionTurn,
};
type GuidanceDependencies = typeof guidanceDependencies;

export async function handlePrivateGuidance(
  session: Session, body: unknown, operatorUnionId?: string, deps: GuidanceDependencies = guidanceDependencies,
) {
  const app = session.larkAppId;
  const bot = app ? deps.getBotConfig(app) : undefined;
  if (!app || !bot || !supportsSessionPrivateGuidance(session, bot)) {
    throw new Error('此飞书群会话无法在后台接收本轮答复。');
  }
  if (operatorUnionId) {
    const operators = await Promise.all(deps.resolveDashboardAdminOpenIds(app).map(id => deps.resolveUserUnionId(app, id)));
    if (!operators.some(operator => operator.unionId === operatorUnionId)) throw new Error('仅本机器人的值班人员可以纠偏');
  }

  const request = body as { op?: unknown; target?: unknown; allowPublish?: unknown; coManager?: { unionId?: string } } | null;
  if (request?.op === 'summary') return openingQuestion(session, deps.getMessageDetail);

  const canAgentPublish = !request?.coManager && !privateReplyEnabled(session);
  if (request?.allowPublish === true && !canAgentPublish) {
    throw new Error('此会话配置为私聊回复，无法发布到原群或话题。');
  }
  const ds = deps.findActiveBySessionId(session.sessionId);
  const native = privateGuidanceCliId(ds?.session ?? session) === 'codex-app';
  const canGuideNatively = !request?.coManager && native && !bot.groupSerialInput?.[session.chatId];
  if (request?.op === 'guide') {
    if (!canGuideNatively || !ds || typeof request.target !== 'string'
      || await deps.guideCodexAppQueue(ds, request.target) !== 'delivered') {
      throw new Error('轮次或队列已更新，请刷新后再引导。');
    }
    body = { op: 'open' };
  }
  // Resolve the co-manager's person identity BEFORE enqueueing the append so
  // an unverifiable identity fails the HTTP request (400) instead of dispatching
  // an actorless turn that downstream context could re-attribute to the
  // persisted owner.
  let resolvedCoManagerSender: ResolvedSender | undefined;
  if (request?.op === 'append' && request.coManager) {
    if (!request.coManager.unionId) throw new Error('协管者身份缺少 union_id，未派发');
    resolvedCoManagerSender = await deps.resolveVerifiedUserIdentityByUnionId(app, request.coManager.unionId);
    if (!resolvedCoManagerSender) throw new Error('无法验证协管者身份，请稍后重试或联系管理员');
  }
  const view = await privateGuidance(config.session.dataDir, session, body, {
    context: () => openingQuestion(session, deps.getMessageDetail),
    generate: async (text, images, allowPublish, dispatchTurnId) => {
      if (request?.op !== 'append') return correctOriginalSession(session, text, deps, dispatchTurnId);
      const attachments = materializeDashboardImages(app, images ?? [], session.assistantOwnerOpenId);
      // A queued turn can outlive its dashboard waiter. The attachment sweep owns the worker copy.
      const result = await dispatchOperatorInput(session, text, 'history', deps, attachments, allowPublish, dispatchTurnId, request.coManager, resolvedCoManagerSender);
      if (!result.ok) {
        if (result.errorCode === 'wait_timeout') return { answer: '', draft: '', waiting: true, target: result.replyTarget };
        throw new Error(result.error || '原会话未返回答复');
      }
      if (!result.output?.content?.trim()) throw new Error('原会话未返回答复');
      if (result.output.content === guidanceReceipt(result.triggerId!)) return { answer: '', draft: '', guided: true };
      return { answer: result.output.content.trim(), draft: '', target: result.replyTarget };
    },
    conversation: () => readGuidanceConversation(session, deps),
    publish: (draft, id, target, beforeWrite) => deps.publishDutyReply(session.sessionId, draft, id, target, beforeWrite),
  });
  view.canAgentPublish = canAgentPublish;
  const target = native ? ds?.codexAppInterruptTarget : undefined;
  if (target) {
    const ledger = ds?.session.codexAppDispatchLedger ?? [];
    const root = ledger.find(entry => entry.turnId === target.replyTurnId);
    const guide = canGuideNatively ? guidanceQueueSnapshot(target, ledger) : undefined;
    view.active = { question: root?.codexAppInput?.text || session.title || '当前会话',
      ...guide };
  } else if (!native && ds?.lastScreenStatus && ['starting', 'working', 'analyzing', 'stalled'].includes(ds.lastScreenStatus)) {
    view.active = { question: session.title || '当前会话' };
  }
  return view;
}

async function openingQuestion(session: Session, readMessage: typeof getMessageDetail) {
  const app = session.larkAppId!;
  const root = session.rootMessageId?.startsWith('om_')
    ? (await readMessage(app, session.rootMessageId, { timeoutMs: 5000 }).catch(() => undefined))?.items?.[0] : undefined;
  if (root && root.chat_id !== session.chatId) throw new Error('原问题不在当前群');
  const text = root?.msg_type === 'interactive' ? extractCardContent(root.body?.content ?? '')
    : root && extractAuthoredMessageText(root.msg_type, root.body?.content ?? '');
  const threadId = session.scope !== 'chat' ? session.larkThreadId || root?.thread_id : undefined;
  const brand = getBotBrand(app);
  return {
    question: text || session.title || '原问题暂不可用',
    topicUrl: isNativeTopicId(threadId) ? threadAppLink(session.chatId, threadId, brand) : chatAppLink(session.chatId, brand),
  };
}

async function dispatchOperatorInput(
  session: Session, text: string, mode: 'draft' | 'history', deps: GuidanceDependencies,
  attachments?: LarkAttachment[], allowPublish?: true, stableTurnId?: string, coManager?: { unionId?: string },
  coManagerSender?: ResolvedSender,
) {
  const ds = deps.findActiveBySessionId(session.sessionId);
  const activeSessions = deps.getActiveSessionsRegistry();
  if (!ds || !activeSessions || ds.larkAppId !== session.larkAppId || !ds.session.cliSessionId) {
    throw new Error('原 AI 会话未就绪');
  }
  const history = mode === 'history';
  const strictOwnerOpenId = deps.getStrictOwnerOpenId(ds.larkAppId);
  let dashboardOperator: { sender?: { openId: string; type: 'user' | 'bot'; name?: string; email?: string }; anonymous?: boolean } | undefined;
  if (history) {
    if (coManager) {
      // The Dashboard only admits a co-manager carrying a validated on_ union
      // id, and handlePrivateGuidance resolves it before enqueueing; resolve
      // here too for direct callers. A personless/unresolvable co-manager turn
      // must not be dispatched, because downstream context builders could
      // re-attribute its missing sender to the persisted owner.
      const sender = coManagerSender
        ?? (coManager.unionId ? await deps.resolveVerifiedUserIdentityByUnionId(ds.larkAppId, coManager.unionId) : undefined);
      if (!coManager.unionId || !sender) throw new Error('无法验证协管者身份，请稍后重试或联系管理员');
      dashboardOperator = { sender };
    } else if (!strictOwnerOpenId) {
      // No resolvable strict owner. Only a positively clean ownerless /
      // multi-operator configuration runs an explicit anonymous turn (flagged
      // so Super-Agent never inherits the persisted owner). Any declared owner
      // or unresolved email/union candidate leaves dashboardOperator unset so
      // the actor:'owner' path runs and trigger fails closed with
      // owner_unresolved instead of guessing an identity.
      if (deps.ownerResolutionAllowsAnonymous?.(ds.larkAppId)) {
        dashboardOperator = { sender: undefined, anonymous: true };
      } else {
        dashboardOperator = undefined;
      }
    }
  }
  const prefix = history ? (allowPublish ? dutyPublishTurnPrefix : dutyHistoryTurnPrefix) : 'trg_duty_';
  const id = stableTurnId ?? prefix + (allowPublish ? `${Date.now() + dutyTurnTimeoutMs}_` : '') + randomUUID();
  const hasNativeSteering = privateGuidanceCliId(ds.session) === 'codex-app';
  const native = hasNativeSteering && !deps.getBotConfig(ds.larkAppId).groupSerialInput?.[ds.session.chatId];
  const steer = native && computeCodexAppSteerable({
    humanSender: true, adopted: !!ds.adoptedFrom, isForeignBot: false, isBotSenderType: false,
    explicitBotSteer: false, substituteTrigger: false, controlRewrite: false,
    messageListener: !!ds.session.messageListenerRun, vcMeetingReceiver: !!ds.session.vcMeetingReceiver,
    vcMeetingImTurnOrigin: false, crossChatFollowUp: false,
  });
  const instruction = history ? text : ['值班人员在后台纠正当前任务。请直接按补充继续排查，保留纠正后的上下文。',
    '此次交流只在后台展示。返回 JSON 对象，answer 是给值班人员的答复，draft 是供其确认的用户答复。公开草稿只写可以告诉提问人的内容。',
    ...(hasNativeSteering ? [] : [text]),
  ].join('\n');
  let replyTarget: FrozenSessionReplyTarget | undefined;
  const result = await deps.triggerSessionTurn({
    source: { type: 'ui', connectorId: 'duty-sessions', requestId: id },
    target: { kind: 'turn', botId: ds.larkAppId, sessionId: session.sessionId },
    envelope: { format: 'text', sourceName: '值班人员', trusted: false, ...(history ? {} : { rawText: text }) },
    ...(!dashboardOperator && (history || !hasNativeSteering) ? { actor: 'owner' as const } : {}),
    instruction: native ? instruction : withBotSteerDirective(instruction),
    presentation: { topicMessage: null, thinking: 'hidden' },
    options: { steer: !history && steer, waitForFinalOutput: true, timeoutMs: dutyTurnTimeoutMs },
  }, { larkAppId: ds.larkAppId, activeSessions }, {
    dashboardOperator, operatorAttachments: attachments, stableTurnId: id,
    operatorMessage: history ? undefined : text, operatorCorrection: native ? undefined : true,
    persistInputHistory: false,
    onLateFinalOutput: content => {
      if (!recordLateGuidanceFinal(config.session.dataDir, session, id, content)) {
        throw new Error('后台指导记录已不可用，迟到答复未回写');
      }
    },
    onLateFailure: () => {
      if (!recordLateGuidanceFailure(config.session.dataDir, session, id)) {
        throw new Error('后台指导记录已不可用，迟到失败未回写');
      }
    },
    validateBeforeDispatch: () => {
      if (history) {
        replyTarget = resolveSessionReplyTarget(ds, dashboardOperator ? fallbackTurnId(ds, undefined) : id);
        if (!recordGuidanceReplyTarget(config.session.dataDir, session, id, replyTarget)) {
          throw new Error('后台指导记录已不可用，未派发');
        }
      }
      if (!ds.session.dutyPrivateTranscript) {
        ds.session.dutyPrivateTranscript = true;
        updateSession(ds.session);
      }
    },
  });
  return { ...result, replyTarget };
}

export async function correctOriginalSession(session: Session, text: string, deps: GuidanceDependencies = guidanceDependencies, stableTurnId?: string) {
  const result = await dispatchOperatorInput(session, text, 'draft', deps, undefined, undefined, stableTurnId);
  if (!result.ok) {
    if (result.errorCode === 'wait_timeout') return { answer: '', draft: '', waiting: true as const, target: result.replyTarget };
    throw new Error(result.error || '原会话未返回答复');
  }
  if (!result.output?.content) throw new Error('原会话未返回答复');
  return parseGuidanceDraftContent(result.output.content);
}

async function readGuidanceConversation(session: Session, deps: GuidanceDependencies): Promise<GuidanceMessage[]> {
  const cliId = privateGuidanceCliId(session);
  if (cliId === 'codex-app') return readPrivateGuidanceMessages(guidanceThread(session, deps.getBotConfig));

  const init = cliId === 'traex' ? deps.findActiveBySessionId(session.sessionId)?.initConfig : undefined;
  const traeHome = init && resolveTraexChildHome({
    baseEnv: process.env, envPolicy: init.envPolicy, envUnset: init.envUnset,
    perBotEnv: botInjectedEnv(init.env, init.envPolicy, init.protectedMcpPolicy),
  });
  const transcript = resolveSessionTranscriptPath({
    cliId, sessionId: session.sessionId, cliSessionId: session.cliSessionId,
    cwd: session.workingDir, larkAppId: session.larkAppId, fresh: true, traeHome,
  });
  if (!transcript) return [];

  const { path } = transcript;
  const offset = Math.max(0, statSync(path).size - 512 * 1024);
  const messages: GuidanceMessage[] = [];
  if (transcript.kind === 'claude') {
    const { events } = drainTranscript(path, offset);
    const assistant = new Set(pickAssistantTextEvents(events));
    for (const event of events) {
      if (assistant.has(event)) messages.push({ role: 'assistant', text: extractAssistantText(event) });
      if (!event.isSidechain && isMeaningfulUserEvent(event)) {
        messages.push({ role: 'user', text: extractTurnStartText(event) });
      }
    }
  } else {
    const events = transcript.kind === 'codex' ? drainCodexRollout(path, offset).events
      : transcript.kind === 'traex' ? readTraexRolloutEvents(path, offset)
      : transcript.kind === 'grok' ? drainGrokUpdates(path, offset).events
      : transcript.kind === 'pi' ? readPiGuidanceEvents(path, offset) : [];
    for (const event of events) {
      if (event.kind === 'user') messages.push({ role: 'user', text: event.text ?? '' });
      if (event.kind === 'assistant_final') messages.push({ role: 'assistant', text: event.text ?? '' });
    }
  }
  return messages.map(({ role, text }) => ({
    role, text: (role === 'user' ? stripBotmuxEnvelopeBlocks(text) : text).trim().slice(0, 4000),
  })).filter(message => message.text).slice(-12);
}

function readPiGuidanceEvents(path: string, offset: number) {
  resetPiPendingTurnState(path);
  try {
    return drainPiTranscript(path, offset).events;
  } finally {
    resetPiPendingTurnState(path);
  }
}

function guidanceThread(session: Session, getBotConfig: GuidanceDependencies['getBotConfig']) {
  if (!session.cliSessionId) throw new Error('原会话缺少 Codex 线程标识');
  const bot = getBotConfig(session.larkAppId!);
  if (hostRequiresCredentialIsolation(bot.plugins)) {
    throw new Error('当前主机要求设备凭证隔离，无法启动本机值班会话。');
  }
  const env = botOneShotEnv(process.env, bot);
  const binding = effectiveCodexInstanceBinding(session.cliInstanceBinding, session);
  const resolved = binding ? undefined : resolveSessionTranscriptPath({
    cliId: 'codex', sessionId: session.sessionId, cliSessionId: session.cliSessionId,
    cwd: session.workingDir, larkAppId: session.larkAppId, fresh: true,
  });
  const home = binding?.codexHome
    ?? (resolved ? dirname(codexSessionsRootFromRolloutPath(resolved.path)) : resolveSessionFrozenCodexHome(session));
  if (!home) throw new Error('找不到原会话的 Codex 配置');

  return {
    threadId: session.cliSessionId,
    codexBin: session.cliRuntime?.executable || session.cliPathOverride,
    env: { ...env, CODEX_HOME: home },
  };
}
