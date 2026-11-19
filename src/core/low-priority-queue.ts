/**
 * 低优队列（11-19 需求）：故障机分析群等低优群的新会话在 fleet 饱和期主动挂起，
 * 给正常咨询让路；压力回落后按 FIFO 放行，消息不丢失（daemon 重启除外）。
 *
 * 挂起点在 handleNewTopic 顶部、任何 bot 级 admission 锁之前：park 的 promise 只占用
 * 自己 anchor 的串行槽（serializeByAnchor 有 5s cap，不会堵别的 anchor），正常咨询
 * 完全不受影响。放行后原 data/ctx 原样走正常开-session 流程。
 *
 * 配置：~/.botmux/low-priority-queue.json（mtime 缓存 60s，改完无需重启）：
 *   { "enabled": true,
 *     "groupChatIds": ["oc_..."],           // 显式 chat_id 列表
 *     "groupNamePatterns": ["故障机分析群"], // 群名前缀匹配（daemon 启动后首次遇到才查名字并缓存）
 *     "saturateRunning": 18,                // 引擎总 running >= 此值 → 饱和
 *     "saturateWaiting": 3,                 // 任一引擎 waiting >= 此值 → 饱和
 *     "releaseRunning": 10,                  // 总 running <= 此值连续 releaseProbes 次接触发放行
 *     "releaseProbes": 2,
 *     "probeIntervalMs": 30000,
 *     "maxQueue": 60,
 *     "ack": true,                          // 挂起时给群里回一条排队提示
 *     "releaseBatch": 3 }                   // 每次放行最多几条（防惊群）
 */
import { readFile } from 'node:fs/promises';
import { logger } from '../utils/logger.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface LowPriorityQueueDeps {
  /** 拉取 metrics 文本（注入便于测试）。 */
  fetchText?: (url: string) => Promise<string>;
  now?: () => number;
  /** 群名解析（daemon 注入，带缓存）；仅 groupNamePatterns 非空时使用。 */
  resolveChatName?: (larkAppId: string, chatId: string) => Promise<string | undefined>;
}

export interface LowPriorityQueueConfig {
  enabled: boolean;
  groupChatIds: string[];
  groupNamePatterns: string[];
  /** 派单 bot 等调用对象（sender_type=app/bot 才生效，人永不因 sender 被挂起）。 */
  senderOpenIds: string[];
  saturateRunning: number;
  saturateWaiting: number;
  releaseRunning: number;
  releaseProbes: number;
  probeIntervalMs: number;
  maxQueue: number;
  ack: boolean;
  releaseBatch: number;
  routerMetricsUrl: string;
  engineMetricsUrls: string[];
}

const DEFAULTS: LowPriorityQueueConfig = {
  enabled: false,
  groupChatIds: [],
  groupNamePatterns: [],
  senderOpenIds: [],
  saturateRunning: 18,
  saturateWaiting: 3,
  releaseRunning: 10,
  releaseProbes: 2,
  probeIntervalMs: 30_000,
  maxQueue: 60,
  ack: true,
  releaseBatch: 3,
  routerMetricsUrl: 'http://127.0.0.1:30001/metrics',
  engineMetricsUrls: [
    'http://[fdbd:dccd:cde2:2101:0:f8d:abd0:2a57]:8000/metrics',
    'http://[fdbd:dccd:cde2:2101:0:f8d:abd0:2a57]:8001/metrics',
  ],
};

const CONFIG_PATH = process.env.BOTMUX_LOW_PRIORITY_QUEUE_CONFIG
  ?? join(homedir(), '.botmux', 'low-priority-queue.json');

interface HeldEntry {
  resolve: () => void;
  label: string;
}

/** 已确认低优的 chat（name 匹配结果缓存；显式 id 永远低优）。 */
const lowPriByChatId = new Map<string, boolean>();
/** 已发过 ack 的 anchor（一锚一次，避免重复刷屏）。 */
const ackedAnchors = new Set<string>();

let held: HeldEntry[] = [];
let probeTimer: ReturnType<typeof setInterval> | null = null;
let consecutiveLow = 0;
let lastReleaseTick = 0;

let cfgCache: { cfg: LowPriorityQueueConfig; mtimeMs: number; readAt: number } | null = null;

export function __testOnly_reset(): void {
  held = [];
  consecutiveLow = 0;
  lowPriByChatId.clear();
  ackedAnchors.clear();
  cfgCache = null;
  if (probeTimer) {
    clearInterval(probeTimer);
    probeTimer = null;
  }
}

export function __testOnly_state(): { held: number; consecutiveLow: number } {
  return { held: held.length, consecutiveLow };
}

async function loadConfig(deps: LowPriorityQueueDeps): Promise<LowPriorityQueueConfig> {
  const now = (deps.now ?? Date.now)();
  if (cfgCache && now - cfgCache.readAt < 60_000) return cfgCache.cfg;
  let cfg = { ...DEFAULTS };
  try {
    const raw = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
    cfg = { ...DEFAULTS, ...raw };
    cfgCache = { cfg, mtimeMs: 0, readAt: now };
  } catch {
    cfgCache = { cfg, mtimeMs: 0, readAt: now };
  }
  return cfg;
}

async function fetchText(url: string, timeoutMs = 1500): Promise<string> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

/** 解析引擎 /metrics 的 running/waiting（vLLM 原生指标）。 */
export function parseEngineMetrics(text: string): { running: number; waiting: number } {
  let running = -1;
  let waiting = -1;
  for (const line of text.split('\n')) {
    if (line.startsWith('vllm:num_requests_running')) {
      const v = Number.parseFloat(line.slice(line.lastIndexOf(' ') + 1));
      if (Number.isFinite(v)) running = v;
    } else if (line.startsWith('vllm:num_requests_waiting')) {
      const v = Number.parseFloat(line.slice(line.lastIndexOf(' ') + 1));
      if (Number.isFinite(v)) waiting = v;
    }
  }
  return { running: Math.max(running, 0), waiting: Math.max(waiting, 0) };
}

async function fleetPressure(
  cfg: LowPriorityQueueConfig,
  deps: LowPriorityQueueDeps,
): Promise<{ running: number; waiting: number }> {
  const doFetch = deps.fetchText ?? ((url: string) => fetchText(url));
  let running = 0;
  let waiting = 0;
  let okEngines = 0;
  for (const url of cfg.engineMetricsUrls) {
    try {
      const { running: r, waiting: w } = parseEngineMetrics(await doFetch(url));
      running += r;
      waiting = Math.max(waiting, w);
      okEngines += 1;
    } catch {
      // 引擎探不通按缺省计入（不阻塞放行判定），记 debug。
      logger.debug(`[low-pri] engine probe failed: ${url}`);
    }
  }
  // 全部引擎都探不通：返回 -1 让调用方放行（fail-open，绝不让探针故障卡死正常咨询）。
  if (okEngines === 0) return { running: -1, waiting: -1 };
  return { running, waiting };
}

function stopProbeLoop(): void {
  if (probeTimer && held.length === 0) {
    clearInterval(probeTimer);
    probeTimer = null;
  }
}

function ensureProbeLoop(
  cfg: LowPriorityQueueConfig,
  deps: LowPriorityQueueDeps,
): void {
  if (probeTimer) return;
  probeTimer = setInterval(() => {
    void (async () => {
      const now = (deps.now ?? Date.now)();
      const pressure = await fleetPressure(cfg, deps);
      if (pressure.running < 0) {
        // 探针故障：fail-open 放行剩余队列（消息不能因监控坏了而永远挂起）。
        if (held.length > 0) {
          logger.warn(`[low-pri] all engine probes failed; releasing ${held.length} held entries (fail-open)`);
          release(cfg);
        }
        return;
      }
      if (pressure.running <= cfg.releaseRunning) {
        consecutiveLow += 1;
        if (consecutiveLow >= cfg.releaseProbes && held.length > 0 && now - lastReleaseTick >= cfg.probeIntervalMs) {
          lastReleaseTick = now;
          release(cfg);
        }
      } else {
        consecutiveLow = 0;
      }
      stopProbeLoop();
    })().catch(err => logger.warn(`[low-pri] probe loop error: ${err}`));
  }, cfg.probeIntervalMs);
  probeTimer.unref?.();
}

function release(cfg: LowPriorityQueueConfig): void {
  const batch = held.splice(0, Math.min(cfg.releaseBatch, held.length));
  for (const entry of batch) {
    logger.info(`[low-pri] releasing held new-topic ${entry.label} (queue ${held.length} left)`);
    entry.resolve();
  }
  if (held.length === 0) {
    consecutiveLow = 0;
  }
}

async function isLowPriorityGroup(
  ctx: { larkAppId: string; chatId: string; chatType?: string },
  cfg: LowPriorityQueueConfig,
  deps: LowPriorityQueueDeps,
): Promise<boolean> {
  if (cfg.groupChatIds.includes(ctx.chatId)) return true;
  if (cfg.groupNamePatterns.length === 0) return false;
  if (lowPriByChatId.has(ctx.chatId)) return lowPriByChatId.get(ctx.chatId)!;
  let matched = false;
  try {
    const name = (await deps.resolveChatName?.(ctx.larkAppId, ctx.chatId)) ?? '';
    matched = cfg.groupNamePatterns.some(p => name.startsWith(p));
  } catch {
    matched = false;
  }
  lowPriByChatId.set(ctx.chatId, matched);
  return matched;
}

/**
 * 挂起判定。返回 true = 发生过挂起（已释放，继续正常流程）；false = 无需挂起。
 * 绝不抛错（探针/配置失败一律 fail-open 放行）。
 */
export async function maybeHoldLowPriorityNewTopic(
  ctx: {
    larkAppId: string;
    chatId: string;
    chatType?: string;
    anchor: string;
    messageId?: string;
    senderOpenId?: string;
    senderType?: string;
  },
  deps: LowPriorityQueueDeps & {
    ack?: (ctx: { anchor: string; chatId: string; larkAppId: string; messageId?: string }, position: number) => Promise<void>;
  } = {},
): Promise<boolean> {
  try {
    const cfg = await loadConfig(deps);
    if (!cfg.enabled) return false;
    if ((ctx.chatType ?? 'group') !== 'group') return false;
    // 调用对象维度：sender 命中（仅 bot/app 身份）也算低优，与群名单取或。
    const senderLowPri = !!ctx.senderOpenId
      && cfg.senderOpenIds.includes(ctx.senderOpenId)
      && (ctx.senderType === 'app' || ctx.senderType === 'bot');
    if (!senderLowPri && !(await isLowPriorityGroup(ctx, cfg, deps))) return false;
    const pressure = await fleetPressure(cfg, deps);
    if (pressure.running < 0) return false;
    const saturated = pressure.running >= cfg.saturateRunning || pressure.waiting >= cfg.saturateWaiting;
    if (!saturated) return false;
    if (held.length >= cfg.maxQueue) {
      logger.warn(`[low-pri] queue full (${held.length}); admitting ${ctx.anchor} to avoid unbounded hold`);
      return false;
    }
    const label = `${ctx.anchor}/${ctx.messageId ?? ''}`.slice(0, 60);
    const position = held.length + 1;
    logger.info(`[low-pri] holding new-topic ${label} (position ${position}, running=${pressure.running} waiting=${pressure.waiting})`);
    if (cfg.ack && !ackedAnchors.has(ctx.anchor)) {
      ackedAnchors.add(ctx.anchor);
      try {
        await deps.ack?.(ctx, position);
      } catch {
        logger.warn(`[low-pri] ack delivery failed for ${label}`);
      }
    }
    ensureProbeLoop(cfg, deps);
    await new Promise<void>(resolve => {
      held.push({ resolve, label });
    });
    return true;
  } catch (err) {
    logger.warn(`[low-pri] hold decision failed (fail-open): ${err}`);
    return false;
  }
}
