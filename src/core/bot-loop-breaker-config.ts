/**
 * Bot↔Bot 接收端熔断的配置解析（纯函数、无文件 IO，便于单测）。
 *
 * 生效优先级：单个 Bot 配置 > 全局 config.json 配置 > 旧环境变量
 * BOTMUX_BOT_LOOP_LIMIT > 内置默认。开关只由独立的 `enabled` 表达，
 * 绝不把 `limit=0` 当作关闭，以免弱化旧配置里「0 非法、回退默认」的语义。
 */

export const BOT_LOOP_BREAKER_DEFAULT_ENABLED = true;
/** 高阈值兜底线：正常多 Bot 派工/复审/回报一轮通常远低于此值。 */
export const BOT_LOOP_BREAKER_DEFAULT_LIMIT = 100;
export const BOT_LOOP_BREAKER_LIMIT_MIN = 1;
export const BOT_LOOP_BREAKER_LIMIT_MAX = 10_000;

export interface BotLoopBreakerConfig {
  enabled?: boolean;
  limit?: number;
}

export interface ResolvedBotLoopBreaker {
  enabled: boolean;
  limit: number;
}

/** 解析环境变量里的上限；未设置或非法时返回 undefined（由上层回退）。 */
export function parseBotLoopLimitEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.BOTMUX_BOT_LOOP_LIMIT?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value)
    && value >= BOT_LOOP_BREAKER_LIMIT_MIN
    && value <= BOT_LOOP_BREAKER_LIMIT_MAX
    ? value
    : undefined;
}

/** 兼容旧调用：环境变量缺失/非法时回退默认上限。 */
export function resolveBotLoopLimit(env: NodeJS.ProcessEnv = process.env): number {
  return parseBotLoopLimitEnv(env) ?? BOT_LOOP_BREAKER_DEFAULT_LIMIT;
}

/** 校验配置里的上限；非安全整数或越界返回 undefined。 */
export function coerceBotLoopLimit(value: unknown): number | undefined {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= BOT_LOOP_BREAKER_LIMIT_MIN
    && value <= BOT_LOOP_BREAKER_LIMIT_MAX
    ? value
    : undefined;
}

/** 宽松解析 config.json / bots.json 里的原始块：白名单字段，非法值丢弃。 */
export function normalizeBotLoopBreakerConfig(raw: unknown): BotLoopBreakerConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const out: BotLoopBreakerConfig = {};
  if (typeof value.enabled === 'boolean') out.enabled = value.enabled;
  const limit = coerceBotLoopLimit(value.limit);
  if (limit !== undefined) out.limit = limit;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 严格解析写入路径（Dashboard / /botconfig）：类型或范围错误直接抛错，
 *  由调用方转成 400；null / 空对象返回 undefined（表示清除本 bot 覆盖）。 */
export function strictNormalizeBotLoopBreakerConfig(raw: unknown): BotLoopBreakerConfig | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('botLoopBreaker must be an object');
  }
  const value = raw as Record<string, unknown>;
  const out: BotLoopBreakerConfig = {};
  if ('enabled' in value) {
    if (value.enabled !== null && typeof value.enabled !== 'boolean') {
      throw new Error('botLoopBreaker.enabled must be a boolean');
    }
    if (typeof value.enabled === 'boolean') out.enabled = value.enabled;
  }
  if ('limit' in value) {
    if (value.limit === null || value.limit === undefined) {
      // 显式 null 清除该字段（继承全局）。
    } else {
      const limit = coerceBotLoopLimit(value.limit);
      if (limit === undefined) {
        throw new Error(`botLoopBreaker.limit must be an integer ${BOT_LOOP_BREAKER_LIMIT_MIN}..${BOT_LOOP_BREAKER_LIMIT_MAX}`);
      }
      out.limit = limit;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 单 Bot 编辑器的 enabled 三态选择。 */
export type BotLoopBreakerChoice = 'inherit' | 'on' | 'off';

/**
 * 由编辑器状态构造要写入的**部分覆盖**块：inherit / 空上限表示该字段跟随全局
 * （不出现在块里）；两个字段都继承时返回 null（清除整个本 Bot 覆盖）。
 */
export function buildBotLoopBreakerPatch(
  choice: BotLoopBreakerChoice,
  limitDraft: string,
): BotLoopBreakerConfig | null {
  const block: BotLoopBreakerConfig = {};
  if (choice === 'on') block.enabled = true;
  else if (choice === 'off') block.enabled = false;
  const trimmed = limitDraft.trim();
  if (trimmed !== '') {
    const n = Number(trimmed);
    if (Number.isSafeInteger(n) && n >= BOT_LOOP_BREAKER_LIMIT_MIN && n <= BOT_LOOP_BREAKER_LIMIT_MAX) {
      block.limit = n;
    }
  }
  return Object.keys(block).length > 0 ? block : null;
}

/** 从已存覆盖推导三态选择。 */
export function botLoopBreakerChoiceFromOverride(enabled: boolean | undefined): BotLoopBreakerChoice {
  return enabled === true ? 'on' : enabled === false ? 'off' : 'inherit';
}

export function resolveBotLoopBreaker(options: {
  global?: BotLoopBreakerConfig | null;
  bot?: BotLoopBreakerConfig | null;
  env?: NodeJS.ProcessEnv;
}): ResolvedBotLoopBreaker {
  const { global: globalConfig, bot: botConfig, env = process.env } = options;
  const enabled = typeof botConfig?.enabled === 'boolean'
    ? botConfig.enabled
    : typeof globalConfig?.enabled === 'boolean'
      ? globalConfig.enabled
      : BOT_LOOP_BREAKER_DEFAULT_ENABLED;
  const limit = coerceBotLoopLimit(botConfig?.limit)
    ?? coerceBotLoopLimit(globalConfig?.limit)
    ?? parseBotLoopLimitEnv(env)
    ?? BOT_LOOP_BREAKER_DEFAULT_LIMIT;
  return { enabled, limit };
}
