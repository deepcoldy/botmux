/**
 * Lark OpenAPI 网关：per-larkAppId 的全局限流 + 429 退避重试 + 熔断器。
 *
 * 背景：client.ts 原本只有 per-session 串行队列，挡不住多会话卡片更新风暴
 * （50 会话 × 0.5 QPS PATCH ≈ 25 QPS 打同一 app 配额），且 429/失败被调用方
 * 静默 catch。本模块在 client.ts 的写原语内部收口，不改变任何函数签名与调用方
 * 语义：gate 内部重试后仍失败则抛原始错误，调用方无感知。
 *
 * 三层机制（均以 larkAppId 为 key，多 bot 互不影响）：
 *   1. Token bucket —— 默认 15 QPS / burst 15，采用单调时间槽预约平滑多会话并发写
 *      （消除多协程同刻唤醒争抢的惊群效应），且支持运行时按 env 动态更新 QPS/burst；
 *      等待 >100ms 打 warn 日志（带 larkAppId + op），让限流可见。
 *   2. 429/瞬时错误指数退避重试 —— 默认最多 3 次（500ms 起，上限 8s，带 20% 有界
 *      随机抖动 [0.8x, 1.0x] 避免多 bot 共振且不突破指数阶梯上界），尊重
 *      Retry-After / x-ogw-ratelimit-reset 头（取 max，cap 到 32s）。
 *   3. 熔断器 —— 30s 窗口内连续 5 次失败跳闸，跳闸期间所有写快速失败
 *      （LarkCircuitOpenError）；30s 后进入半开单飞探测（仅放行 1 个探测请求，
 *      其余并发请求继续快速失败），成功即恢复（info 日志），失败则重新跳闸。
 *
 * 与 ask-card.ts 的关系：ask-card 的 classifyAskDispatchError + broker backoff
 * 是业务层重试（gate 失败之后），本模块是 HTTP 层重试（错误到达调用方之前）。
 * 分类逻辑镜像 ask-card 的核心规则但自包含，不互相导入。
 *
 * 配置：resolveLarkGateConfig 每次调用直接读 env（live getter，无需重启即可
 * 调 QPS）。env 旋钮：BOTMUX_LARK_QPS、BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS、
 * BOTMUX_LARK_GATE_CIRCUIT_FAILURE_THRESHOLD、
 * BOTMUX_LARK_GATE_CIRCUIT_PROBE_INTERVAL_MS。
 */
import { logger } from '../../utils/logger.js';
import {
  LARK_CODE_CHAT_RATE_LIMITED,
  LARK_CODE_FREQUENCY_LIMITED,
  LARK_CODE_MESSAGE_BEING_SENT,
  extractLarkBusinessCode,
} from './lark-errors.js';

// 规范实现已迁到 lark-errors.ts；此处保留再导出，老 import 路径（content-audit、测试）不变。
export { extractLarkBusinessCode };

export interface LarkGateConfig {
  /** token bucket 填充速率（req/s），默认 15。 */
  qps: number;
  /** 桶容量，默认 = qps。 */
  burst: number;
  /** 429/瞬时错误最大重试次数，默认 3。 */
  retryMaxAttempts: number;
  /** 退避基数（ms），默认 500。 */
  retryBaseMs: number;
  /** 退避上限（ms），默认 8000。 */
  retryMaxMs: number;
  /** 熔断阈值（连续失败次数），默认 5。 */
  circuitFailureThreshold: number;
  /** 失败计数窗口（ms），默认 30000。 */
  circuitWindowMs: number;
  /** 熔断后半开探测间隔（ms），默认 30000。 */
  circuitProbeIntervalMs: number;
}

/**
 * Feishu business error codes that mean "the request is transient — retry
 * later", per the official IM v1 send/reply error table + frequency-control
 * guide (codex P1-3). These must be retryable EVEN when the HTTP status is a
 * 4xx (some legacy freq-control surfaces as HTTP 400) or a 2xx-body business
 * error — otherwise a same-uuid partial-success convergence (the second request
 * arriving while the first is still "being sent") is wrongly given up on.
 *
 *   230049  the message is being sent — official "please retry"
 *   230020  message API per-chat rate limit
 *   99991400 generic OpenAPI frequency control (modern = HTTP 429, legacy = 400)
 *
 * NOT included: 11232 / 11233 are the old V4 message API; the current im.v1
 * create/reply path never returns them, so mixing them in would only widen the
 * whitelist without cause.
 *
 * Rate-limit codes (99991400 / HTTP 429) ideally honour `x-ogw-ratelimit-reset`
 * as the retry delay — the broker's short fixed backoff can't outlast a long
 * official reset window. Plumbing that through AskDispatchError.retryAfterMs is
 * a follow-up (see PR notes); 230049/230020 converge within the short backoff.
 */
export const TRANSIENT_LARK_CODES: ReadonlySet<number> = new Set([
  LARK_CODE_MESSAGE_BEING_SENT,
  LARK_CODE_CHAT_RATE_LIMITED,
  LARK_CODE_FREQUENCY_LIMITED,
]);

function positiveFinite(raw: string | undefined, fallback: number): number {
  if (raw == null || raw.trim() === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

function nonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw.trim() === '') return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 0) return fallback;
  return Math.floor(v);
}

function positiveInt(raw: string | undefined, fallback: number, min: number): number {
  const v = Math.floor(positiveFinite(raw, fallback));
  return v >= min ? v : fallback;
}

/**
 * 读 env 构建 gate 配置。每次调用都重新读 process.env（或传入的 env），
 * 所以 daemon 运行期间改 env 即可调 QPS，无需重启。非法值回退默认。
 */
export function resolveLarkGateConfig(env: NodeJS.ProcessEnv = process.env): LarkGateConfig {
  const qps = positiveFinite(env.BOTMUX_LARK_QPS, 15);
  return {
    qps,
    burst: qps,
    retryMaxAttempts: nonNegativeInt(env.BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS, 3),
    retryBaseMs: 500,
    retryMaxMs: 8000,
    circuitFailureThreshold: positiveInt(env.BOTMUX_LARK_GATE_CIRCUIT_FAILURE_THRESHOLD, 5, 1),
    circuitWindowMs: 30_000,
    circuitProbeIntervalMs: nonNegativeInt(env.BOTMUX_LARK_GATE_CIRCUIT_PROBE_INTERVAL_MS, 30_000),
  };
}

/** 熔断器跳闸期间由 executeWithLarkGate 直接抛出：写操作未触达网络。 */
export class LarkCircuitOpenError extends Error {
  constructor(readonly larkAppId: string, readonly openedAt: number) {
    super(`Lark circuit open for ${larkAppId} (opened at ${new Date(openedAt).toISOString()})`);
    this.name = 'LarkCircuitOpenError';
  }
}

// ─── Token bucket ─────────────────────────────────────────────────────────────

const TOKEN_EPSILON = 1e-9;

class TokenBucket {
  private tokens: number;
  private lastRefillMs: number;
  constructor(
    private capacity: number,
    private refillRatePerSec: number,
    now = Date.now(),
  ) {
    this.tokens = capacity;
    this.lastRefillMs = now;
  }
  /** 动态同步新的容量与速率：先按旧速率结算截至 now 的余额，再截断不超过新容量。 */
  configure(capacity: number, refillRatePerSec: number, now: number): void {
    if (this.capacity === capacity && this.refillRatePerSec === refillRatePerSec) return;
    this.refill(now);
    this.capacity = capacity;
    this.refillRatePerSec = refillRatePerSec;
    if (this.tokens > this.capacity) {
      this.tokens = this.capacity;
    }
  }
  /**
   * 原子预约一个令牌并返回需要等待的 ms（0 = 立即放行）。
   * 余额允许为负以表示未来时间槽预约，确保并发请求获得单调递增的独立时间槽，
   * 避免多协程同刻醒来循环争抢（thundering herd）。
   */
  reserveWaitMs(now: number): number {
    this.refill(now);
    this.tokens -= 1;
    if (this.tokens >= -TOKEN_EPSILON) return 0;
    return Math.ceil((-this.tokens / this.refillRatePerSec) * 1000);
  }
  /** 预约者在等待期间被 AbortSignal 取消时归还未使用的令牌，避免无效占位。 */
  releaseUnused(now: number): void {
    this.refill(now);
    this.tokens = Math.min(this.capacity, this.tokens + 1);
  }
  private refill(now: number): void {
    const elapsedSec = (now - this.lastRefillMs) / 1000;
    if (elapsedSec > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillRatePerSec);
      this.lastRefillMs = now;
    }
  }
}

// ─── Circuit breaker ──────────────────────────────────────────────────────────

interface CircuitState {
  status: 'closed' | 'open' | 'half-open';
  consecutiveFailures: number;
  windowStartMs: number;
  openedAtMs: number;
  /** 半开状态下是否已有单飞探测请求在途，避免冷却期满瞬间并发打穿限流。 */
  probeInFlight: boolean;
}

function newCircuit(now: number): CircuitState {
  return {
    status: 'closed',
    consecutiveFailures: 0,
    windowStartMs: now,
    openedAtMs: 0,
    probeInFlight: false,
  };
}

// ─── 模块级 per-app 状态 ──────────────────────────────────────────────────────

const buckets = new Map<string, TokenBucket>();
const circuits = new Map<string, CircuitState>();

function getBucket(larkAppId: string, cfg: LarkGateConfig, now = Date.now()): TokenBucket {
  let bucket = buckets.get(larkAppId);
  if (!bucket) {
    bucket = new TokenBucket(cfg.burst, cfg.qps, now);
    buckets.set(larkAppId, bucket);
  } else {
    bucket.configure(cfg.burst, cfg.qps, now);
  }
  return bucket;
}

function getCircuit(larkAppId: string): CircuitState {
  let circuit = circuits.get(larkAppId);
  if (!circuit) {
    circuit = newCircuit(Date.now());
    circuits.set(larkAppId, circuit);
  }
  return circuit;
}

/** 测试隔离：清空所有 app 的 bucket / 熔断器状态。 */
export function __testOnly_resetLarkGate(): void {
  buckets.clear();
  circuits.clear();
}

// ─── 错误分类（镜像 ask-card.classifyAskDispatchError，自包含） ────────────────

/**
 * 判断错误是否为飞书限流 / 频控响应（HTTP 429、通用频控 99991400、单会话频控 230020）。
 * 排除 230049（消息发送中）、HTTP 5xx 与网络断连，后几类仍走常规重试策略。
 */
export function isLarkRateLimitError(err: unknown): boolean {
  const code = extractLarkBusinessCode(err);
  if (code === LARK_CODE_FREQUENCY_LIMITED || code === LARK_CODE_CHAT_RATE_LIMITED) return true;
  const e = err as { response?: { status?: unknown }; status?: unknown } | null | undefined;
  const status = e?.response?.status ?? e?.status;
  return status === 429;
}

/** 是否为限流响应或本 app 熔断冷却（两者都属于调用方应按窗口退避、不硬撞重试的场景）。 */
export function isLarkRateLimitOrCooldownError(err: unknown): boolean {
  if (err instanceof LarkCircuitOpenError) return true;
  if (err && typeof err === 'object' && (err as { name?: unknown }).name === 'LarkCircuitOpenError') return true;
  return isLarkRateLimitError(err);
}

/** 进度更新自主退避基数（ms）与无头指数退避上限（ms）。 */
const PROGRESS_RATE_LIMIT_BASE_MS = 1_000;
const PROGRESS_RATE_LIMIT_MAX_MS = 30_000;

/**
 * 计算进度类更新收到 429 / 熔断冷却后的自主退避时长：
 *   - 熔断开路：优先对齐至下一次半开探测窗口（不绕过全局冷却，也不做 0ms 忙等）；
 *   - 带 Retry-After / x-ogw-ratelimit-reset 头：遵循服务端重置时间（与网关同上限 cap）；
 *   - 无头：指数退避 1s, 2s, 4s, 8s, 16s, 30s...
 */
export function computeLarkProgressRateLimitBackoffMs(
  err: unknown,
  streak: number,
  now = Date.now(),
  cfg: Pick<LarkGateConfig, 'circuitProbeIntervalMs' | 'retryMaxMs'> = resolveLarkGateConfig(),
): number {
  const maxMs = Math.max(PROGRESS_RATE_LIMIT_MAX_MS, cfg.retryMaxMs * 4);
  if (err instanceof LarkCircuitOpenError
    || (!!err && typeof err === 'object' && (err as { name?: unknown }).name === 'LarkCircuitOpenError')) {
    const openedAt = typeof (err as { openedAt?: unknown }).openedAt === 'number'
      ? (err as { openedAt: number }).openedAt
      : now;
    const remaining = openedAt + cfg.circuitProbeIntervalMs - now;
    if (remaining > 0) return Math.min(Math.max(100, remaining), maxMs);
  }
  const headerMs = larkRetryAfterMs(err);
  if (headerMs !== undefined) {
    return Math.min(Math.max(100, headerMs), maxMs);
  }
  const safeStreak = Math.max(1, Math.floor(streak));
  const exp = PROGRESS_RATE_LIMIT_BASE_MS * 2 ** Math.min(safeStreak - 1, 10);
  return Math.min(exp, PROGRESS_RATE_LIMIT_MAX_MS);
}

/**
 * 判断错误是否值得重试：
 *   - 命中 TRANSIENT_LARK_CODES 的业务码 → 重试（即使 HTTP 4xx）
 *   - axios 形态：无 response（网络错误）→ 重试；429 / 5xx → 重试；其他 4xx → 不重试
 *   - 非 axios 且无瞬时码（MessageWithdrawnError、LarkTransportDisabledError 等
 *     确定性错误）→ 不重试
 */
export function isRetryableLarkError(err: unknown): boolean {
  const code = extractLarkBusinessCode(err);
  if (code !== undefined && TRANSIENT_LARK_CODES.has(code)) return true;

  const e = err as {
    isAxiosError?: boolean;
    name?: string;
    config?: unknown;
    response?: { status?: number };
    status?: number;
  } | null | undefined;
  const looksAxios = !!e && (
    e.isAxiosError === true
    || e.name === 'AxiosError'
    || (!!e.config && (!!e.response || e.status != null))
  );
  if (!looksAxios) return false;
  const status = e.response?.status ?? e.status;
  if (status === undefined) return true; // 网络错误（无 response）
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  return false;
}

/** 从 Retry-After / x-ogw-ratelimit-reset 头解析等待 ms（头值单位为秒）。 */
export function larkRetryAfterMs(err: unknown): number | undefined {
  const e = err as {
    response?: { headers?: Record<string, unknown> };
    headers?: Record<string, unknown>;
  } | null | undefined;
  const headers = e?.response?.headers ?? e?.headers;
  if (!headers) return undefined;
  let waitMs = 0;
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (key !== 'retry-after' && key !== 'x-ogw-ratelimit-reset') continue;
    if (typeof value !== 'number' && typeof value !== 'string') continue;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds > 0) waitMs = Math.max(waitMs, seconds * 1000);
  }
  return waitMs || undefined;
}

const BACKOFF_JITTER_RATIO = 0.2;

/**
 * 计算指数退避等待时长（ms）：
 *   - 指数基数按 [1 - 20%, 100%]（即 [0.8x, 1.0x]）做有界随机抖动（不低于 0、
 *     不超过当前指数阶梯与 cfg.retryMaxMs 上限），消除多 bot 重试共振同时不突破
 *     既有 500ms 首阶梯等待契约；
 *   - 若响应携带 Retry-After / x-ogw-ratelimit-reset 头，取 max 后 cap 至 4 * retryMaxMs。
 * 可注入 rng（返回 [0, 1]）便于确定性测试，默认使用 Math.random。
 */
export function computeBackoffMs(
  cfg: LarkGateConfig,
  attempt: number,
  err: unknown,
  rng: () => number = Math.random,
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const rawBase = Math.min(cfg.retryBaseMs * 2 ** safeAttempt, cfg.retryMaxMs);
  const sample = rng();
  const clampedRng = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 1;
  const jitterFactor = 1 - BACKOFF_JITTER_RATIO + clampedRng * BACKOFF_JITTER_RATIO;
  const jitteredBase = Math.min(
    cfg.retryMaxMs,
    Math.max(0, Math.round(rawBase * jitterFactor)),
  );
  const headerMs = larkRetryAfterMs(err);
  if (headerMs === undefined) return jitteredBase;
  return Math.min(Math.max(jitteredBase, headerMs), cfg.retryMaxMs * 4);
}

// ─── 等待 / 中止 ───────────────────────────────────────────────────────────────

function gateAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  // Node 22 的默认 abort reason 是 DOMException 且 instanceof Error 为 true，
  // 不判掉会透出 'This operation was aborted' 而非网关自己的错误语义。
  // 调用方显式 abort(err) 传入的自定义 reason 仍然原样透传。
  if (reason instanceof Error && reason.constructor.name !== 'DOMException') return reason;
  const err = new Error('lark-gate operation aborted');
  err.name = 'AbortError';
  return err;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(gateAbortError(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(gateAbortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function acquireToken(
  larkAppId: string,
  op: string,
  cfg: LarkGateConfig,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw gateAbortError(signal);
  const now = Date.now();
  const bucket = getBucket(larkAppId, cfg, now);
  const waitMs = bucket.reserveWaitMs(now);
  if (waitMs === 0) return;
  // 限流等待可见：>100ms 的等待打 warn（带 larkAppId + op），让多会话
  // 卡片更新风暴在日志里可观测，而不是静默排队。
  if (waitMs > 100) {
    logger.warn(`[lark-gate] ${larkAppId} rate-limit wait ${waitMs}ms op=${op}`);
  }
  try {
    await sleep(waitMs, signal);
  } catch (err) {
    bucket.releaseUnused(Date.now());
    throw err;
  }
  if (signal?.aborted) {
    bucket.releaseUnused(Date.now());
    throw gateAbortError(signal);
  }
}

function recordFailure(
  circuit: CircuitState,
  larkAppId: string,
  op: string,
  cfg: LarkGateConfig,
  now: number,
): void {
  if (circuit.status === 'half-open') {
    // 探测请求失败 → 立即重新跳闸，探测时钟重置。
    circuit.status = 'open';
    circuit.openedAtMs = now;
    circuit.probeInFlight = false;
    circuit.consecutiveFailures += 1;
    logger.warn(`[lark-gate] ${larkAppId} circuit OPEN after ${circuit.consecutiveFailures} failures op=${op}`);
    return;
  }
  if (now - circuit.windowStartMs > cfg.circuitWindowMs) {
    // 窗口外的失败不累计：旧失败已过期，重新开窗口。
    circuit.windowStartMs = now;
    circuit.consecutiveFailures = 1;
  } else {
    circuit.consecutiveFailures += 1;
  }
  if (circuit.consecutiveFailures >= cfg.circuitFailureThreshold) {
    circuit.status = 'open';
    circuit.openedAtMs = now;
    logger.warn(`[lark-gate] ${larkAppId} circuit OPEN after ${circuit.consecutiveFailures} failures op=${op}`);
  }
}

// ─── 主入口 ───────────────────────────────────────────────────────────────────

/**
 * 在 per-app 限流/熔断网关内执行一次 Lark 写操作。
 *
 * 流程：熔断器检查（open 且未到探测间隔 → 快速失败；到期 → half-open 放行）→
 * token bucket 获取令牌 → 执行 fn → 成功则清零失败计数（half-open → closed）；
 * 失败且可重试 → 指数退避（尊重 Retry-After 头）后重试；不可重试或重试耗尽 →
 * 累计失败计数（可能触发熔断）并抛原始错误。
 *
 * 不传 signal / retryMaxAttempts 的调用方行为与直接调用 fn 完全一致（除限流/重试引入的延迟外）。
 * retryMaxAttempts 用于有外部使用次数预算的操作按调用覆盖全局重试上限。
 */
const gatePriorAttemptErrors = new WeakMap<object, readonly unknown[]>();

/**
 * Return earlier retryable attempt errors observed inside the same
 * `executeWithLarkGate` call before `err` terminated the loop (e.g. Attempt #0
 * hit HTTP 500 `code=2200` after server-side commit, then Attempt #1 hit
 * `LarkCircuitOpenError`, `TOPIC_SEND_CHECK_FAILED`, or `beforeWrite`).
 */
export function getLarkGatePriorAttemptErrors(err: unknown): readonly unknown[] {
  if (!err || typeof err !== 'object') return [];
  return gatePriorAttemptErrors.get(err) ?? [];
}

function attachPriorAttemptErrors(err: unknown, priorAttemptErrors: readonly unknown[]): void {
  if (priorAttemptErrors.length === 0 || !err || typeof err !== 'object') return;
  if (!gatePriorAttemptErrors.has(err)) {
    gatePriorAttemptErrors.set(err, Object.freeze([...priorAttemptErrors]));
  }
}

export async function executeWithLarkGate<T>(
  larkAppId: string,
  op: string,
  fn: () => Promise<T>,
  options?: {
    signal?: AbortSignal;
    retryMaxAttempts?: number;
    /** 仅对限流响应（429 / 99991400 / 230020）生效的重试上限（如进度更新传 0，将等待移交给可取消的进度定时器）。 */
    maxRateLimitRetries?: number;
    singleAttempt?: boolean;
  },
): Promise<T> {
  const cfg = resolveLarkGateConfig();
  const signal = options?.signal;
  const retryMaxAttempts = options?.retryMaxAttempts ?? cfg.retryMaxAttempts;
  const maxRateLimitRetries = options?.maxRateLimitRetries !== undefined
    ? Math.max(0, Math.floor(options.maxRateLimitRetries))
    : undefined;
  const priorAttemptErrors: unknown[] = [];
  let attempt = 0;
  const throwWithHistory = (err: unknown): never => {
    attachPriorAttemptErrors(err, priorAttemptErrors);
    throw err;
  };
  let probeCircuit: CircuitState | undefined;
  try {
    for (;;) {
      if (signal?.aborted) throwWithHistory(gateAbortError(signal));
      const now = Date.now();
      const circuit = getCircuit(larkAppId);
      if (circuit.status === 'open') {
        if (now - circuit.openedAtMs < cfg.circuitProbeIntervalMs) {
          throwWithHistory(new LarkCircuitOpenError(larkAppId, circuit.openedAtMs));
        }
        circuit.status = 'half-open';
        circuit.probeInFlight = true;
        probeCircuit = circuit;
      } else if (circuit.status === 'half-open') {
        if (probeCircuit !== circuit) {
          if (circuit.probeInFlight) {
            throwWithHistory(new LarkCircuitOpenError(larkAppId, circuit.openedAtMs));
          }
          circuit.probeInFlight = true;
          probeCircuit = circuit;
        }
      }
      try {
        await acquireToken(larkAppId, op, cfg, signal);
      } catch (tokenErr) {
        throwWithHistory(tokenErr);
      }
      // acquireToken 的 await 会让出事件循环——调用方的 abort() 可能在这期间
      // 到达。此处必须复查：已 aborted 的 signal 上后注册的监听不会触发，
      // 不提前抛出会让 fn 内的请求永远挂起。
      if (signal?.aborted) throwWithHistory(gateAbortError(signal));
      try {
        const result = await fn();
        circuit.consecutiveFailures = 0;
        if (circuit.status === 'half-open') {
          circuit.status = 'closed';
          circuit.probeInFlight = false;
          logger.info(`[lark-gate] ${larkAppId} circuit closed (recovered) op=${op}`);
        }
        return result;
      } catch (err) {
        const retryable = isRetryableLarkError(err);
        const effectiveMaxAttempts = isLarkRateLimitError(err) && maxRateLimitRetries !== undefined
          ? Math.min(retryMaxAttempts, maxRateLimitRetries)
          : retryMaxAttempts;
        if (retryable && !options?.singleAttempt && attempt < effectiveMaxAttempts) {
          priorAttemptErrors.push(err);
          const backoffMs = computeBackoffMs(cfg, attempt, err);
          attempt += 1;
          logger.warn(`[lark-gate] ${larkAppId} retry ${attempt}/${effectiveMaxAttempts} op=${op} backoff=${backoffMs}ms`);
          if (signal?.aborted) throwWithHistory(gateAbortError(signal));
          try {
            await sleep(backoffMs, signal);
          } catch (sleepErr) {
            throwWithHistory(sleepErr);
          }
          continue;
        }
        // 熔断器只对瞬态错误（429/5xx/网络）计数：确定性错误（密钥错误、参数
        // 错误）重试无意义，也不该影响电路——否则调用方注入的失败会误跳闸。
        if (retryable) recordFailure(circuit, larkAppId, op, cfg, Date.now());
        throwWithHistory(err);
      }
    }
  } finally {
    if (probeCircuit) {
      probeCircuit.probeInFlight = false;
    }
  }
}
