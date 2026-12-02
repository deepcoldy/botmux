import { dirname } from 'node:path';
import { resolveDashboardAdminOpenIds } from '../dashboard/dashboard-admins.js';
import { getBot, getBotBrand } from '../bot-registry.js';
import { botOneShotEnv } from '../core/session-env-resolve.js';
import { resolveSessionTranscriptPath } from './transcript-resolver.js';
import { codexSessionsRootFromRolloutPath } from './codex-transcript.js';
import { threadAppLink } from '../im/lark/lark-hosts.js';
import { isNativeTopicId } from '../core/native-topic-id.js';
import { config } from '../config.js';
import type { Session } from '../types.js';
import { hostRequiresCredentialIsolation } from './session-group-title.js';
import { privateGuidance } from './private-guidance.js';
import { generatePrivateGuidance, readPrivateGuidanceMessages } from './codex-app-threads.js';
import { getMessageDetail, listThreadMessages, replyMessage, resolveUserUnionId } from '../im/lark/client.js';
import { extractAuthoredMessageText, extractCardContent } from '../im/lark/message-parser.js';

export async function handlePrivateGuidance(session: Session, body: unknown, operatorUnionId?: string) {
  const app = session.larkAppId!;
  if (operatorUnionId) {
    const operators = await Promise.all(resolveDashboardAdminOpenIds(app).map(id => resolveUserUnionId(app, id)));
    if (!operators.some(operator => operator.unionId === operatorUnionId)) throw new Error('仅本机器人的值班人员可以纠偏');
  }
  return privateGuidance(config.session.dataDir, session, body, {
    async context(topic) {
      const root = (await getMessageDetail(app, topic)).items?.[0];
      if (!root || root.chat_id !== session.chatId) throw new Error('原消息已不可访问');
      const text = (message: typeof root): string => message.msg_type === 'interactive'
        ? extractCardContent(message.body?.content ?? '')
        : extractAuthoredMessageText(message.msg_type, message.body?.content ?? '');
      const messages = await listThreadMessages(app, session.chatId, topic, 30);
      const threadId = root.thread_id || (session.scope === 'thread' ? session.larkThreadId : undefined);
      return {
        topicUrl: isNativeTopicId(threadId) ? threadAppLink(session.chatId, threadId, getBotBrand(app)) : undefined,
        question: text(root) || '[非文本问题]',
        history: messages.filter(m => !m.deleted).map(text).filter(Boolean).slice(-20).map(t => t.slice(0, 2000)),
      };
    },
    async generate(prompt) {
      const { threadId, ...options } = guidanceThread(session);
      return generatePrivateGuidance({ ...options, model: session.model, timeoutMs: 120000 }, threadId, prompt);
    },
    conversation: () => readPrivateGuidanceMessages(guidanceThread(session)),
    publish: (topic, draft, id) => replyMessage(app, topic, draft, 'text', true, id, { chatId: session.chatId }),
  });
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
