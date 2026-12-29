import type { OnlineDaemonInfo } from '../utils/daemon-discovery.js';
import {
  isActiveLarkMonthlyQuotaExhausted,
  type LarkMonthlyQuotaHealth,
} from '../im/lark/monthly-quota-health.js';

export function activeLarkMonthlyQuota(
  row: { alive: boolean; pid: number },
  descriptor?: OnlineDaemonInfo,
): LarkMonthlyQuotaHealth | undefined {
  if (!row.alive || !descriptor || descriptor.pid !== row.pid) return undefined;
  return isActiveLarkMonthlyQuotaExhausted(descriptor.larkConnection, descriptor.larkMonthlyQuota)
    ? descriptor.larkMonthlyQuota
    : undefined;
}

export function formatLarkConnectionStatus(
  row: { alive: boolean; pid: number },
  descriptor?: OnlineDaemonInfo,
): string {
  if (!row.alive) return 'offline';
  if (!descriptor || descriptor.pid !== row.pid) return 'unknown';
  const health = descriptor.larkConnection;
  if (health === null) return 'disabled';
  if (!health) return 'unknown';
  const since = health.state === 'reconnecting' || health.state === 'connecting'
    ? ` since ${new Date(health.since).toISOString()}` : '';
  const inbound = health.lastInboundAt === null ? '—' : new Date(health.lastInboundAt).toISOString();
  const base = `${health.state}${since} attempts=${health.attempts} last-inbound=${inbound}`;
  const quota = activeLarkMonthlyQuota(row, descriptor);
  return quota ? `${base} [monthly-quota-exceeded code=${quota.code}]` : base;
}

export function formatLarkMonthlyQuotaNotes(
  rows: ReadonlyArray<{ name: string; appId: string; alive: boolean; pid: number }>,
  descriptorByApp: ReadonlyMap<string, OnlineDaemonInfo>,
): string[] {
  const notes: string[] = [];
  for (const row of rows) {
    if (!row.appId) continue;
    const quota = activeLarkMonthlyQuota(row, descriptorByApp.get(row.appId));
    if (!quota) continue;
    const sinceIso = new Date(quota.since).toISOString();
    const opSuffix = quota.op ? `，最近受阻操作=${quota.op}` : '';
    notes.push(
      `  ⚠️  ${row.name} (${row.appId}) 飞书月度 OpenAPI 调用额度已耗尽`
      + `（code=${quota.code}，自 ${sinceIso} 起${opSuffix}，非短期限流）：`
      + '长连接仍在线但主动发送/回复/更新卡片会被飞书拒绝；请由企业管理员在飞书/Lark 管理后台升级版本或等待次月刷新。',
    );
  }
  return notes;
}
