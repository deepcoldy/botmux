import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { bytedcliInvocationRoot, queryBytedcliInvocations } from '../core/bytedcli-invocation-audit.js';
import { resolveVerifiedUserIdentityByUnionId } from '../im/lark/identity-cache.js';
import { sendUserMessageReceipt } from '../im/lark/client.js';
import { buildBytedcliDailyCard, buildBytedcliDailyOverviewCard } from '../im/lark/bytedcli-daily-card.js';
import { BytedcliDailyStore } from './bytedcli-daily-store.js';
import { BytedcliDailyRuntime } from './bytedcli-daily-runtime.js';
import { createBytedcliDailyPolicy } from './bytedcli-daily-policy.js';
import { readSessionRowFromDisk } from './session-store.js';
import { readSessionTurn } from './session-turns.js';
import { reportOwnerStatus } from './bytedcli-report-admins.js';

export function bytedcliDailyAuditRoots(dataDir: string, brokerRoot: string): string[] {
  const roots = [brokerRoot];
  try {
    for (const session of readdirSync(join(dataDir, 'bytedcli-audit'))) {
      if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(session) && session !== '.' && session !== '..') roots.push(bytedcliInvocationRoot(dataDir, session));
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return roots;
}
export function createBytedcliDailyHost(botAppId: string, dataDir: string) {
  const store = new BytedcliDailyStore(), policy = createBytedcliDailyPolicy(botAppId);
  const runtime = new BytedcliDailyRuntime({ botAppId, store, policy: policy.read, apply: policy.apply,
    scan: () => queryBytedcliInvocations(bytedcliDailyAuditRoots(dataDir, policy.brokerAuditRoot), { botAppId, limit: null }),
    scenario: row => {
      const session = readSessionRowFromDisk(row.sessionId, botAppId, dataDir);
      if (!session || session.larkAppId !== botAppId) return { text: '场景信息不足：历史会话不可读取' };
      const turn = row.turnId ? readSessionTurn(dataDir, row.sessionId, row.turnId) : undefined;
      if (turn?.inbound.length) return { text: turn.inbound.map(i => i.text).join(' / '),
        source: turn.inbound.map(i => `${i.via} 消息 ${i.messageId}`).join(' / ') };
      return { text: `会话标题（非轮次摘要）：${session.title}`, source: `会话 ${session.scope ?? 'thread'} · ${session.chatId}` };
    },
    resolveOwner: unionId => resolveVerifiedUserIdentityByUnionId(botAppId, unionId),
    ownerStatus: unionId => reportOwnerStatus(dataDir, botAppId, unionId),
    send: async (ownerOpenId, report, page, uuid, guard) => (await sendUserMessageReceipt(botAppId, ownerOpenId,
      JSON.stringify(report.deliveryMode === 'single-card' ? buildBytedcliDailyOverviewCard(report, store.approvals(botAppId).filter(a => a.reportId === report.id))
        : buildBytedcliDailyCard(report, page, store.approvals(botAppId).filter(a => a.reportId === report.id))), 'interactive', uuid,
      { timeoutMs: 15_000 }, { beforeWrite: guard })).messageId,
  });
  return { botAppId, runtime, close: () => store.close() };
}
