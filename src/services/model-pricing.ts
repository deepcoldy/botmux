/**
 * Model pricing — token→金额估算的内置公开价格表与解析函数。
 *
 * 价格采集日：2026-08-21。来源（USD / 1M token，公开标价）：
 *   - https://www.anthropic.com/pricing
 *   - https://openai.com/api/pricing/
 *   - https://ai.google.dev/pricing
 * 汇率默认 USD→CNY = 7.2（DEFAULT_USD_CNY），可被 bots.json 的 pricing.usdCny 覆盖。
 *
 * 纯函数模块：禁止 import bot-registry / daemon / lark client，保证
 * cost-calculator、usage-ledger 与单测的依赖图不被污染。未收录模型一律
 * fail-closed（resolveModelPrice 返回 null，绝不猜价），调用方据此省略金额
 * 字段而非错报。新模型发布需补 BUILT_IN_MODEL_PRICES。
 */

/** USD / 1M token。cacheRead/cacheWrite 缺省时回退 input 价。 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** bots.json `pricing` 块经宽松解析后的形态。 */
export interface PricingOverrides {
  usdCny?: number;
  /** 键为模型族前缀（如 'claude-sonnet-4'），整项替换内置同键。 */
  models?: Record<string, ModelPrice>;
}

/** 一次定价解析的结果：汇率 + 可选覆盖表。 */
export interface ResolvedModelPricing {
  usdCny: number;
  overrides?: PricingOverrides;
}

export type CardCostCurrency = 'usd' | 'cny';
export type CostDisplayMode = 'off' | CardCostCurrency;
export const DEFAULT_COST_DISPLAY: CostDisplayMode = 'off';

export function isCardCostCurrency(value: unknown): value is CardCostCurrency {
  return value === 'usd' || value === 'cny';
}

export function isCostDisplayMode(value: unknown): value is CostDisplayMode {
  return value === 'off' || isCardCostCurrency(value);
}

export interface CardCostSnapshot {
  amount: number;
  currency: CardCostCurrency;
}

/** estimateCostUsd / estimateCostCny 的输入（与 SessionTokenUsage 结构兼容）。 */
export interface TokenUsagePricingInput {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  model: string;
  models?: import('./model-token-usage.js').ModelTokenUsage[];
  /** Cumulative history cannot be attributed to its execution models. */
  modelAttributionIncomplete?: boolean;
}

export const DEFAULT_USD_CNY = 7.2;

/**
 * 把一个 bot 的 `pricing` 块（已经过 normalizePricingOverrides）提升为一次
 * 定价解析结果：填上汇率默认值。未配置 pricing 时返回 undefined，调用方据此
 * 省略金额字段（fail-closed，绝不猜价）。
 *
 * 这里刻意只接 pricing 对象、不接 larkAppId——本模块是纯函数模块，不能 import
 * bot-registry（会污染 cost-calculator / usage-ledger / 单测的依赖图）。各调用方
 * 自己做 `getBot(larkAppId).config.pricing` 查表，再把结果喂进来。
 */
export function resolvePricingConfig(pricing?: PricingOverrides): ResolvedModelPricing | undefined {
  if (!pricing) return undefined;
  return {
    usdCny: pricing.usdCny ?? DEFAULT_USD_CNY,
    overrides: pricing,
  };
}

/**
 * 卡片费用展示用的定价解析：始终启用内置价格表 + 默认汇率（即使 bots.json 未显式配置
 * `pricing` 块），同时在配置了 `pricing` 时合并 `pricing.models` / `pricing.usdCny` 覆盖。
 *
 * Usage Ledger 与 Budget Tracker 必须继续使用严格门控的 {@link resolvePricingConfig}，
 * 避免无 `pricing` 配置的 bot 突然开始记账或触发预算告警。
 */
export function resolveCardPricingConfig(pricing?: PricingOverrides): ResolvedModelPricing {
  return resolvePricingConfig(pricing) ?? { usdCny: DEFAULT_USD_CNY };
}

/**
 * 内置价格表，键用模型族前缀（resolveModelPrice 做精确 + 最长前缀匹配）。
 * 每项为 [input, output, cacheRead?, cacheWrite?]，单位 USD/1M token；
 * cacheWrite 缺省 = input。
 */
export const BUILT_IN_MODEL_PRICES: Record<string, ModelPrice> = {
  // ── Claude（anthropic.com/pricing，2026-12-16 复核）──
  // Opus 4.5–4.8 已降到 $5/$25 档；必须显式成行，否则最长前缀会错误继承
  // `claude-opus-4` 的 $15/$75（旧代高价）。cacheRead=0.1x、cacheWrite=1.25x。
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  // Sonnet 5 为 $2/$10 新档；Sonnet 4.5/4.6 仍与 sonnet-4 同价（$3/$15），前缀行已覆盖。
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-sonnet-4': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-4': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  'claude-3-5-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-5-haiku': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  'claude-3-opus': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  // ── GPT（openai.com/api/pricing）──
  'gpt-5.1-codex': { input: 2, output: 15, cacheRead: 0.5 },
  'gpt-5.1': { input: 2, output: 15, cacheRead: 0.5 },
  'gpt-5-codex': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gpt-5': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gpt-5-mini': { input: 0.25, output: 2, cacheRead: 0.025 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075 },
  'o3': { input: 2, output: 8 },
  'o4-mini': { input: 1.1, output: 4.4 },
  // ── Gemini（ai.google.dev/pricing）──
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheRead: 0.219 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.075 },
  'gemini-2.0-flash': { input: 0.1, output: 0.4, cacheRead: 0.025 },
  'gemini-1.5-pro': { input: 1.25, output: 5 },
};

// ─── 宽松解析 ─────────────────────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseModelPrice(raw: unknown): ModelPrice | null {
  if (!isPlainObject(raw)) return null;
  const { input, output } = raw;
  if (typeof input !== 'number' || !Number.isFinite(input) || input <= 0) return null;
  if (typeof output !== 'number' || !Number.isFinite(output) || output <= 0) return null;
  const price: ModelPrice = { input, output };
  // 非法 cache 字段直接丢弃（不写进结果），不影响 input/output 生效。
  for (const key of ['cacheRead', 'cacheWrite'] as const) {
    const v = raw[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) price[key] = v;
  }
  return price;
}

/**
 * 宽松解析 bots.json 的 `pricing` 块：对象才接受；usdCny 须为有限正数；
 * models 逐项校验（非法项丢弃）。没有任何有效字段时返回 undefined
 * （整体非法 → 功能关闭，fail-open 回退内置表），绝不抛错。
 */
export function normalizePricingOverrides(raw: unknown): PricingOverrides | undefined {
  if (!isPlainObject(raw)) return undefined;
  const result: PricingOverrides = {};
  const usdCny = raw.usdCny;
  if (typeof usdCny === 'number' && Number.isFinite(usdCny) && usdCny > 0) {
    result.usdCny = usdCny;
  }
  if (isPlainObject(raw.models)) {
    const models: Record<string, ModelPrice> = {};
    for (const [key, value] of Object.entries(raw.models)) {
      if (typeof key !== 'string' || key.trim() === '') continue;
      const price = parseModelPrice(value);
      if (price) models[key] = price;
    }
    if (Object.keys(models).length > 0) result.models = models;
  }
  if (result.usdCny === undefined && result.models === undefined) return undefined;
  return result;
}

// ─── 模型名归一化与匹配 ───────────────────────────────────────────────────────

/** provider 前缀：'model_hub/claude-...' → 'claude-...'。 */
const PROVIDER_PREFIX_RE = /^[a-z0-9][a-z0-9._-]*\//;
/** 日期后缀：'claude-sonnet-4-5-20250929' → 'claude-sonnet-4-5'。 */
const DATE_SUFFIX_RE = /-20\d{6}$/;

/** 剥掉 provider 前缀与日期后缀，得到可匹配内置表的规范形态。 */
export function normalizeModelId(modelId: string): string {
  return modelId.trim().replace(PROVIDER_PREFIX_RE, '').replace(DATE_SUFFIX_RE, '');
}

function exactPrice(table: Record<string, ModelPrice> | undefined, id: string): ModelPrice | null {
  const p = table?.[id];
  return p ? { ...p } : null;
}

/** 最长前缀匹配：id 须以 key + '-' 或 '.' 边界开头（如 'claude-sonnet-4'
 *  匹配 'claude-sonnet-4-5'，但不匹配 'claude-sonnet-40'）。返回拷贝。 */
function longestPrefixPrice(table: Record<string, ModelPrice> | undefined, id: string): ModelPrice | null {
  if (!table) return null;
  let bestKey: string | null = null;
  for (const key of Object.keys(table)) {
    if (id.length <= key.length) continue;
    if (!id.startsWith(key)) continue;
    const boundary = id.charAt(key.length);
    if (boundary !== '-' && boundary !== '.') continue;
    if (bestKey === null || key.length > bestKey.length) bestKey = key;
  }
  return bestKey ? { ...table[bestKey] } : null;
}

/**
 * 解析模型单价（USD/1M token）。匹配顺序：
 *   overrides 精确 → 内置精确 → overrides 最长前缀 → 内置最长前缀 → null。
 * 未定价模型返回 null（fail-closed，绝不猜价）。
 */
export function resolveModelPrice(modelId: string, overrides?: PricingOverrides): ModelPrice | null {
  if (typeof modelId !== 'string') return null;
  const id = normalizeModelId(modelId);
  if (!id) return null;
  return (
    exactPrice(overrides?.models, id)
    ?? exactPrice(BUILT_IN_MODEL_PRICES, id)
    ?? longestPrefixPrice(overrides?.models, id)
    ?? longestPrefixPrice(BUILT_IN_MODEL_PRICES, id)
  );
}

// ─── 金额估算 ─────────────────────────────────────────────────────────────────

/**
 * 按四桶 token × 单价估算美元金额：
 *   (input*p.input + output*p.output + cacheRead*p.cacheRead + cacheWrite*p.cacheWrite) / 1e6
 * cacheRead/cacheWrite 缺省回退 input 价。无 pricing 或模型未定价 → null
 * （调用方省略金额字段，绝不错报）。
 */
export function estimateCostUsd(usage: TokenUsagePricingInput, pricing?: ResolvedModelPricing): number | null {
  if (!pricing || usage.modelAttributionIncomplete === true) return null;
  if (usage.models) {
    let total = 0;
    for (const model of usage.models) {
      if (model.inputTokens === 0 && model.outputTokens === 0 && model.cacheReadTokens === 0 && model.cacheCreateTokens === 0) continue;
      const cost = estimateCostUsd(model, pricing);
      if (cost === null) return null;
      total += cost;
    }
    return total;
  }
  const price = resolveModelPrice(usage.model, pricing.overrides);
  if (!price) return null;
  const cacheRead = price.cacheRead ?? price.input;
  const cacheWrite = price.cacheWrite ?? price.input;
  return (
    usage.inputTokens * price.input
    + usage.outputTokens * price.output
    + usage.cacheReadTokens * cacheRead
    + usage.cacheCreateTokens * cacheWrite
  ) / 1e6;
}

/**
 * 按四桶 token × 单价估算人民币金额：复用 {@link estimateCostUsd} 并乘以汇率 `pricing.usdCny`。
 * 无 pricing 或模型未定价 → null（调用方省略金额字段，绝不错报）。
 */
export function estimateCostCny(usage: TokenUsagePricingInput, pricing?: ResolvedModelPricing): number | null {
  const usd = estimateCostUsd(usage, pricing);
  if (usd === null) return null;
  return usd * pricing!.usdCny;
}

/**
 * 从 Remote Runner 的缓存包含式 token 计数估算美元金额（`in` 包含 `cacheReadTokens`
 * 与 `cacheCreateTokens`）。无 token、无模型或模型未定价时返回 null。
 */
export function estimateRemoteTokensCostUsd(
  tokens: { in: number; out: number; cacheReadTokens?: number; cacheCreateTokens?: number } | null | undefined,
  model: string | undefined,
  pricing?: ResolvedModelPricing,
  attribution?: { modelAttributionIncomplete?: boolean },
): number | null {
  if (!tokens || !model || !pricing || attribution?.modelAttributionIncomplete === true) return null;
  const cacheReadTokens = tokens.cacheReadTokens ?? 0;
  const cacheCreateTokens = tokens.cacheCreateTokens ?? 0;
  // cache read / write 是 `in` 内两个互斥子集；二者之和超过 `in` 说明计数
  // 自相矛盾（正常 provider 不可能），此时无法还原未缓存输入，宁可省略费用，
  // 也不要把 uncached 钳成 0 后仍对 cache 桶计价造出一个看似合理的金额。
  if (cacheReadTokens + cacheCreateTokens > tokens.in) return null;
  const inputTokens = Math.max(0, tokens.in - cacheReadTokens - cacheCreateTokens);
  return estimateCostUsd(
    { inputTokens, outputTokens: tokens.out, cacheReadTokens, cacheCreateTokens, model },
    pricing,
  );
}

function positiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * 统一解析卡片展示用的会话累计费用：
 *   - `costDisplay === 'off'` → `undefined`
 *   - 优先采用 Claude Code statusline 原生 `cost.total_cost_usd`（`statuslineCostUsd`），
 *     其次采用会话快照里的估算 `costUsd`（或由 `costCny` 反推），最后按 `costDisplay`
 *     与生效汇率输出 `{ amount, currency }`。
 *   - 不可用或 `<= 0` 时返回 `undefined`（卡片省略）。
 */
export function resolveCardCost(input: {
  costDisplay: CostDisplayMode;
  pricing?: PricingOverrides;
  snapshot?: { costUsd?: number; costCny?: number } | null;
  statuslineCostUsd?: number;
}): CardCostSnapshot | undefined {
  if (input.costDisplay === 'off') return undefined;
  const effectivePricing = resolveCardPricingConfig(input.pricing);
  const nativeUsd = positiveFiniteNumber(input.statuslineCostUsd);
  const snapshotUsd = positiveFiniteNumber(input.snapshot?.costUsd);
  const snapshotCny = positiveFiniteNumber(input.snapshot?.costCny);

  let amount: number | undefined;
  if (input.costDisplay === 'usd') {
    amount = nativeUsd
      ?? snapshotUsd
      ?? (snapshotCny !== undefined ? snapshotCny / effectivePricing.usdCny : undefined);
  } else {
    amount = nativeUsd !== undefined
      ? nativeUsd * effectivePricing.usdCny
      : snapshotUsd !== undefined
        ? snapshotUsd * effectivePricing.usdCny
        : snapshotCny;
  }
  const validAmount = positiveFiniteNumber(amount);
  if (validAmount === undefined) return undefined;
  return { amount: validAmount, currency: input.costDisplay };
}
