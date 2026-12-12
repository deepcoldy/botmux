/**
 * 频道 Super-Agent（Ticket = 帖子）的连接配置：类型、上限与归一化。
 *
 * 放在 config 层：`config.ts` 解析连接配置时要校验它，而 config 不能依赖
 * gateway（`identify` 等命令只加载 config，不该把网关模块一起拉进来）。
 * 网关侧的路由（gateway/topic-agent/router.ts）从这里取用。
 */
export const WECOM_TOPIC_AGENT_LIMITS = {
  /** 一个频道最多保留多少工单（超出淘汰最久未活跃的已结束工单）。 */
  maxTicketsPerTopic: 200,
  /** 注入 Router 上下文的活跃工单条数上限。 */
  maxInlineTickets: 12,
  maxTitleChars: 120,
  maxSummaryChars: 300,
} as const;

export type WecomTopicAgentConfig = {
  /** 总开关：缺省或非 true 完全不介入（对现有频道行为零变化）。 */
  enabled: boolean;
  /** 允许充当全局入口的频道 ID 列表；缺省表示任意频道都可作为入口。 */
  entryTopicIds?: string[];
  /** 子任务帖子落到哪个频道；缺省落在入口频道自身。 */
  workerTopicId?: string;
  /** 注入 Router 的活跃工单上限。 */
  maxInlineTickets?: number;
  /** 单活跃工单粘性窗口（毫秒），0 关闭。 */
  stickySingleActiveWindowMs?: number;
  /** 追加给 Router 的路由偏好。 */
  routerPrompt?: string;
};

/** 校验并归一化 `topicAgent` 配置；非法值 fail-closed。 */
export function normalizeWecomTopicAgentConfig(
  raw: unknown,
): { ok: true; value: WecomTopicAgentConfig | null } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'topicAgent 必须是对象' };
  const obj = raw as Record<string, unknown>;
  if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') {
    return { ok: false, reason: 'topicAgent.enabled 必须是布尔值' };
  }
  if (obj.enabled !== true) return { ok: true, value: null };

  const strings = (name: string): string[] | undefined | { error: string } => {
    const value = obj[name];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
      return { error: `topicAgent.${name} 必须是非空字符串数组` };
    }
    return [...new Set(value.map(item => (item as string).trim()))];
  };
  const entryTopicIds = strings('entryTopicIds');
  if (entryTopicIds && !Array.isArray(entryTopicIds)) return { ok: false, reason: entryTopicIds.error };

  const workerTopicId = obj.workerTopicId;
  if (workerTopicId !== undefined && (typeof workerTopicId !== 'string' || !workerTopicId.trim())) {
    return { ok: false, reason: 'topicAgent.workerTopicId 必须是非空字符串' };
  }

  const intInRange = (name: string, min: number, max: number, fallback: number): number | { error: string } => {
    const value = obj[name];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      return { error: `topicAgent.${name} 必须是 ${min}..${max} 的整数` };
    }
    return value;
  };
  const maxInlineTickets = intInRange('maxInlineTickets', 1, 50, WECOM_TOPIC_AGENT_LIMITS.maxInlineTickets);
  if (typeof maxInlineTickets === 'object') return { ok: false, reason: maxInlineTickets.error };
  const sticky = intInRange('stickySingleActiveWindowMs', 0, 86_400_000, 0);
  if (typeof sticky === 'object') return { ok: false, reason: sticky.error };

  const routerPrompt = obj.routerPrompt;
  if (routerPrompt !== undefined && (typeof routerPrompt !== 'string' || routerPrompt.length > 4_000)) {
    return { ok: false, reason: 'topicAgent.routerPrompt 必须是不超过 4000 字符的字符串' };
  }

  return {
    ok: true,
    value: {
      enabled: true,
      ...(entryTopicIds ? { entryTopicIds: entryTopicIds as string[] } : {}),
      ...(typeof workerTopicId === 'string' ? { workerTopicId: workerTopicId.trim() } : {}),
      maxInlineTickets,
      stickySingleActiveWindowMs: sticky,
      ...(typeof routerPrompt === 'string' && routerPrompt.trim() ? { routerPrompt: routerPrompt.trim() } : {}),
    },
  };
}
