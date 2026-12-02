import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { getBot, getBotBrand } from '../bot-registry.js';
import { config } from '../config.js';
import { isNativeTopicId } from '../core/native-topic-id.js';
import { botOneShotEnv } from '../core/session-env-resolve.js';
import { triggerSessionTurn } from '../core/trigger-session.js';
import { findActiveBySessionId, getActiveSessionsRegistry, publishDutyReply } from '../core/worker-pool.js';
import { resolveDashboardAdminOpenIds } from '../dashboard/dashboard-admins.js';
import { getMessageDetail, resolveUserUnionId } from '../im/lark/client.js';
import { chatAppLink, threadAppLink } from '../im/lark/lark-hosts.js';
import { extractAuthoredMessageText, extractCardContent } from '../im/lark/message-parser.js';
import type { Session } from '../types.js';
import { computeCodexAppSteerable } from '../utils/codex-app-steerable.js';
import { readPrivateGuidanceMessages } from './codex-app-threads.js';
import { codexSessionsRootFromRolloutPath } from './codex-transcript.js';
import { privateGuidance } from './private-guidance.js';
import { hostRequiresCredentialIsolation } from './session-group-title.js';
import { updateSession } from './session-store.js';
import { resolveSessionTranscriptPath } from './transcript-resolver.js';

export async function handlePrivateGuidance(session: Session, body: unknown, operatorUnionId?: string) {
  const app = session.larkAppId!;
  if (operatorUnionId) {
    const operators = await Promise.all(resolveDashboardAdminOpenIds(app).map(id => resolveUserUnionId(app, id)));
    if (!operators.some(operator => operator.unionId === operatorUnionId)) throw new Error('仅本机器人的值班人员可以纠偏');
  }

  const request = body as { op?: unknown; text?: unknown } | null;
  if (request?.op === 'summary' || request?.op === 'append') {
    if (session.cliId !== 'codex-app' || session.chatType === 'p2p' || !session.chatId.startsWith('oc_')) {
      throw new Error('请选择 Codex App 群会话');
    }
    if (request.op === 'append') {
      const text = typeof request.text === 'string' ? request.text.trim() : '';
      if (!text || text.length > 8000) throw new Error('请输入 1 到 8000 字的补充');
      const result = await dispatchOperatorInput(session, text, 'reply');
      if (!result.ok) throw new Error(result.error || '未能追加到原会话');
      return { turnId: result.triggerId };
    }
    return openingQuestion(session);
  }
  return privateGuidance(config.session.dataDir, session, body, {
    context: () => openingQuestion(session),
    generate: text => correctOriginalSession(session, text),
    conversation: () => readPrivateGuidanceMessages(guidanceThread(session)),
    publish: (draft, id) => publishDutyReply(session.sessionId, draft, id),
  });
}

async function openingQuestion(session: Session) {
  const app = session.larkAppId!;
  const root = session.rootMessageId?.startsWith('om_')
    ? (await getMessageDetail(app, session.rootMessageId, { timeoutMs: 5000 }).catch(() => undefined))?.items?.[0] : undefined;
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

async function dispatchOperatorInput(session: Session, text: string, mode: 'draft' | 'reply') {
  const ds = findActiveBySessionId(session.sessionId);
  const activeSessions = getActiveSessionsRegistry();
  if (!ds || !activeSessions || ds.larkAppId !== session.larkAppId || !ds.session.cliSessionId) {
    throw new Error('原 Codex 会话未就绪');
  }
  const reply = mode === 'reply';
  const id = (reply ? 'trg_owner_duty_' : 'trg_duty_') + randomUUID();
  const steer = computeCodexAppSteerable({
    humanSender: true, adopted: !!ds.adoptedFrom, isForeignBot: false, isBotSenderType: false,
    explicitBotSteer: false, substituteTrigger: false, controlRewrite: false,
    messageListener: !!ds.session.messageListenerRun, vcMeetingReceiver: !!ds.session.vcMeetingReceiver,
    vcMeetingImTurnOrigin: false, crossChatFollowUp: false,
  });
  return triggerSessionTurn({
    source: { type: 'ui', connectorId: 'duty-sessions', requestId: id },
    target: { kind: 'turn', botId: ds.larkAppId, sessionId: session.sessionId },
    envelope: { format: 'text', sourceName: '值班人员', trusted: false, ...(reply ? {} : { rawText: text }) },
    ...(reply ? { actor: 'owner' as const } : {}),
    instruction: reply ? text : ['值班人员在后台纠正当前任务。请直接按补充继续排查，保留纠正后的上下文。',
      '此次交流只在后台展示。返回 JSON 对象，answer 是给值班人员的答复，draft 是供其确认的用户答复。公开草稿只写可以告诉提问人的内容。',
    ].join('\n'),
    presentation: { topicMessage: null, thinking: 'hidden' },
    options: reply ? { steer } : { steer, waitForFinalOutput: true, timeoutMs: 300_000 },
  }, { larkAppId: ds.larkAppId, activeSessions }, {
    stableTurnId: id, operatorMessage: reply ? undefined : text, persistInputHistory: false,
    validateBeforeDispatch: () => {
      if (!ds.session.dutyPrivateTranscript) {
        ds.session.dutyPrivateTranscript = true;
        updateSession(ds.session);
      }
    },
  });
}

export async function correctOriginalSession(session: Session, text: string) {
  const result = await dispatchOperatorInput(session, text, 'draft');
  if (!result.ok || !result.output?.content) throw new Error(result.error || '原会话未返回答复');
  const raw = result.output.content.trim();
  try {
    const parsed = JSON.parse(raw.replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/g, ''));
    if (typeof parsed.answer === 'string' && typeof parsed.draft === 'string') {
      return { answer: parsed.answer.trim(), draft: parsed.draft.trim() };
    }
  } catch { /* Unstructured replies stay private until a draft is available. */ }
  return { answer: raw, draft: '' };
}

function guidanceThread(session: Session) {
  if (!session.cliSessionId) throw new Error('原会话缺少 Codex 线程标识');
  const bot = getBot(session.larkAppId!).config;
  if (hostRequiresCredentialIsolation(bot.plugins)) {
    throw new Error('当前主机要求设备凭证隔离，无法启动本机值班会话。');
  }
  const env = botOneShotEnv(process.env, bot);
  const binding = session.cliInstanceBinding;
  const resolved = binding ? undefined : resolveSessionTranscriptPath({
    cliId: 'codex', sessionId: session.sessionId, cliSessionId: session.cliSessionId,
    cwd: session.workingDir, larkAppId: session.larkAppId, fresh: true,
  });
  const home = binding?.codexHome ?? (resolved ? dirname(codexSessionsRootFromRolloutPath(resolved.path)) : session.codexProfileHome || session.cliConfigDir);
  if (!home) throw new Error('找不到原会话的 Codex 配置');

  return {
    threadId: session.cliSessionId,
    codexBin: session.cliRuntime?.executable || session.cliPathOverride,
    env: { ...env, CODEX_HOME: home },
  };
}
