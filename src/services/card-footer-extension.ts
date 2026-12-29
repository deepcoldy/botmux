/**
 * card-footer-extension.ts — bots.json `cardFooterExtension`：卡片用量段末尾追加
 * 外部命令给出的自定义文本段。
 *
 * botmux 只负责「定时跑命令、取输出、接到用量段后面」，不理解内容：额度、构建状态、
 * 值班人……都由命令自己决定。命令在 daemon 进程里按 bot 跑（同一 bot 的所有会话共用
 * 一份结果），所以对所有 CLI 都生效，也不依赖 Claude Code 的 statusline。
 *
 * 读取永不阻塞卡片：`getCardFooterExtensionSegments` 只返回缓存，过期时在后台发起一次
 * 刷新；失败 / 超时沿用上次成功的结果，上次成功早于 STALE_MS 就不显示（宁缺勿错）。
 *
 * 输出约定（stdout，UTF-8）：
 *   - JSON：`{"segments": ["a", "b"]}`
 *   - 否则按行，一行一段（空行忽略）
 * 每段收成单行、去控制字符、截断到 MAX_SEGMENT_CHARS；最多 MAX_SEGMENTS 段。
 * markdown 转义在渲染端做（md-card），这里只保证是短的纯文本。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { waitAllWithin } from '../core/producer-quiescence.js';

export interface CardFooterExtensionConfig {
  /** 交给 `/bin/sh -c` 执行的命令。 */
  command: string;
  /** 刷新间隔（秒），默认 DEFAULT_REFRESH_SECONDS，限制在 [MIN, MAX]。 */
  refreshSeconds?: number;
}

export const DEFAULT_REFRESH_SECONDS = 60;
export const MIN_REFRESH_SECONDS = 10;
export const MAX_REFRESH_SECONDS = 3600;
export const MAX_COMMAND_LENGTH = 1024;
export const MAX_SEGMENTS = 4;
export const MAX_SEGMENT_CHARS = 40;
export const COMMAND_TIMEOUT_MS = 3_000;
export const MAX_OUTPUT_BYTES = 16 * 1024;
/**
 * 命令退出后等 stdout 读到 EOF 的上限。正常命令退出时 stdout 随之 EOF，按 'end' 当场
 * 结算，用不到它；只有后台 / setsid 逃逸的进程还持着写端、EOF 不来时才等满。退出前写进
 * 管道的输出已在内核缓冲区，一次 I/O 轮询就能读完，到点后还会再让出一次轮询，所以
 * 这个值不决定会不会丢输出，只决定逃逸者持管时多等多久：取 100ms，比 COMMAND_TIMEOUT_MS
 * 和最短刷新间隔小一到两个数量级，只推迟这一次后台刷新。
 */
export const EXIT_DRAIN_MS = 100;
/** 上次成功超过这么久就不再显示。 */
export const STALE_MS = 10 * 60_000;

/** bots.json 宽松校验：command 缺失 / 非字符串 / 过长 ⇒ undefined（等同未配置）。 */
export function normalizeCardFooterExtension(raw: unknown): CardFooterExtensionConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const command = typeof o.command === 'string' ? o.command.trim() : '';
  if (!command || command.length > MAX_COMMAND_LENGTH) return undefined;
  const out: CardFooterExtensionConfig = { command };
  if (typeof o.refreshSeconds === 'number' && Number.isFinite(o.refreshSeconds)) {
    out.refreshSeconds = Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, Math.round(o.refreshSeconds)));
  }
  return out;
}

function cleanSegment(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  const chars = [...text];
  return chars.length > MAX_SEGMENT_CHARS ? `${chars.slice(0, MAX_SEGMENT_CHARS - 1).join('')}\u2026` : text;
}

/** 命令输出 → 文本段。没有可用段 ⇒ 空数组（表示「命令成功，但这次没有要显示的」）。 */
export function parseCardFooterExtensionOutput(stdout: string): string[] {
  const trimmed = stdout.trim();
  let items: unknown[] | undefined;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { segments?: unknown };
      if (Array.isArray(parsed.segments)) items = parsed.segments;
    } catch { /* 不是 JSON，按行处理 */ }
  }
  items ??= trimmed.split(/\r?\n/);
  const out: string[] = [];
  for (const item of items) {
    const segment = cleanSegment(item);
    if (segment) out.push(segment);
    if (out.length === MAX_SEGMENTS) break;
  }
  return out;
}

export type CardFooterExtensionRunner = (
  command: string,
  env: NodeJS.ProcessEnv,
) => Promise<string>;

/** stdio 管道运行时是 Socket：解引用读端，避免在跑的命令吊住进程正常退出。
 * 类型层面是 Readable（无 unref），按可选方法调用即可。 */
function unrefStream(stream: Readable | Writable | null): void {
  try {
    (stream as ((Readable | Writable) & { unref?: () => void }) | null)?.unref?.();
  } catch { /* 非 Socket 形态：无需处理 */ }
}

/**
 * 默认执行器：`/bin/sh -c`，关 stdin、限时、限输出；非 0 退出视为失败。
 *
 * 必须用 spawn（不是 execFile）起独立进程组：execFile 的 timeout / maxBuffer
 * 只把信号发给直接子进程 sh，sh fork 出去的命令（查网关时挂起的 curl 等）会
 * 成孤儿常驻——已在 node 与 bun 下用真实函数实证三种命令形态都残留。
 *
 * 超时 / 超限杀整个进程组，且**立即结算**、destroy 自己的管道读端，不等
 * stdio `'close'`：命令若 setsid / 双 fork 逃出进程组，组 kill 打不到它，
 * 而它仍继承着管道写端，等 close 会让这次刷新永久挂起。范式见
 * core/update-check.ts 的 spawnNpmConfigRegistry。
 *
 * 正常退出（0）则等 stdout 读到 EOF 再结算：'exit' 可以先于管道里最后一段输出
 * 递到 'data'（Node 文档写明 exit 时 stdio 可能仍开着，两种运行时的 CI 都出现过
 * 拿到空串），在 exit 当场结算就会丢掉命令的全部输出。逃逸者持着写端、EOF 不来时，
 * 最多再等 EXIT_DRAIN_MS，原有的「不被逃逸者拖住」不变。
 *
 * `spawnImpl` 只给测试换成受控的子进程：exit 与输出谁先到，真实进程给不出确定顺序。
 */
/** 本进程所有默认 runner 的活动命令：poller 与发卡惰性刷新共用退出清理。 */
const activeCardFooterExtensionCommands = new Set<() => void>();

export const runCardFooterExtensionCommand = (
  command: string,
  env: NodeJS.ProcessEnv,
  spawnImpl: typeof spawn = spawn,
): Promise<string> => {
  let cancel: (() => void) | undefined;
  const promise = new Promise<string>((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stdoutEnded = false;
    let exited = false;
    let child: ChildProcess;
    let timer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          process.kill(-child.pid, 'SIGKILL');
        }
      } catch { /* 已退出，或命令 setsid 逃出了本进程组 */ }
    };

    const finish = (error: Error | null, output?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      // 释放读端：逃出进程组的孙进程可能仍持有写端，不 destroy 会吊住 event loop。
      try { child.stdout?.destroy(); } catch { /* already closed */ }
      try { child.stderr?.destroy(); } catch { /* already closed */ }
      if (error) reject(error);
      else resolve(output ?? '');
    };

    const cancelCommand = () => {
      if (settled) return;
      killGroup();
      finish(new Error('cardFooterExtension command cancelled'));
    };

    try {
      child = spawnImpl('/bin/sh', ['-c', command], {
        env,
        // POSIX 下让 sh 当新进程组 leader，超时才能连它的后代一起杀。
        detached: process.platform !== 'win32',
        // stdin 直接 ignore：不主动 end 的话，读 stdin 的命令会一直挂到超时。
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    // 在跑的命令不吊住 daemon 正常退出：只 unref child 不够，piped 读端也要解引用。
    child.unref();
    unrefStream(child.stdout);
    unrefStream(child.stderr);

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout, 'utf8') > MAX_OUTPUT_BYTES) {
        killGroup();
        finish(new Error('cardFooterExtension output exceeded the size limit'));
      }
    });
    // EOF：退出前写进管道的输出都已读到。
    child.stdout?.on('end', () => {
      stdoutEnded = true;
      if (exited) finish(null, stdout);
    });
    child.stderr?.resume();
    child.on('error', (error) => finish(error));
    // 不等 close（setsid 逃逸者持管时 close 可能永远不来），只等 stdout EOF，且有上限。
    child.on('exit', (code, signal) => {
      if (code !== 0) {
        finish(new Error(`cardFooterExtension command exited with ${code ?? signal}`));
        return;
      }
      exited = true;
      if (stdoutEnded || !child.stdout) {
        finish(null, stdout);
        return;
      }
      // 命令已结束，不再需要超时杀组：剩下的等待只由 drain 上限约束。
      if (timer) clearTimeout(timer);
      drainTimer = setTimeout(() => {
        // 到点后再隔一个定时器才结算：定时器回调里新排的定时器，Node 与 Bun 都要等事件
        // 循环先轮询一次 I/O 才会执行（setImmediate 在 Bun 下排在 I/O 之前，不能用）。
        // 这样事件循环被同步任务卡住超过上限时，管道里已有的输出也先读完。
        drainTimer = setTimeout(() => finish(null, stdout), 0);
        drainTimer.unref();
      }, EXIT_DRAIN_MS);
      drainTimer.unref();
    });

    timer = setTimeout(() => {
      killGroup();
      finish(new Error('cardFooterExtension command timed out'));
    }, COMMAND_TIMEOUT_MS);
    timer.unref();
    cancel = cancelCommand;
  });
  if (cancel) {
    const tracked = cancel;
    activeCardFooterExtensionCommands.add(tracked);
    // 派生链同时处理成功与失败；原始拒绝仍由调用方结算，不能制造 unhandled rejection。
    void promise.then(
      () => { activeCardFooterExtensionCommands.delete(tracked); },
      () => { activeCardFooterExtensionCommands.delete(tracked); },
    );
  }
  return promise;
};

interface CacheEntry {
  command: string;
  segments?: string[];
  okAt?: number;
  attemptAt?: number;
  running?: Promise<void>;
}

const cache = new Map<string, CacheEntry>();

export interface CardFooterExtensionContext {
  larkAppId: string;
  cliId?: string;
  botName?: string;
}

/**
 * 当前可显示的自定义段（只读缓存，不等命令）。到了刷新时间就在后台跑一次命令。
 * 未配置 / 还没成功过 / 已陈旧 ⇒ undefined。
 */
export function getCardFooterExtensionSegments(
  ctx: CardFooterExtensionContext,
  extension: CardFooterExtensionConfig | undefined,
  opts?: { now?: number; runner?: CardFooterExtensionRunner; env?: NodeJS.ProcessEnv },
): string[] | undefined {
  if (!extension) {
    cache.delete(ctx.larkAppId);
    return undefined;
  }
  const now = opts?.now ?? Date.now();
  let entry = cache.get(ctx.larkAppId);
  if (!entry || entry.command !== extension.command) {
    entry = { command: extension.command };
    cache.set(ctx.larkAppId, entry);
  }
  const refreshMs = (extension.refreshSeconds ?? DEFAULT_REFRESH_SECONDS) * 1000;
  if (!entry.running && (entry.attemptAt === undefined || now - entry.attemptAt >= refreshMs)) {
    const target = entry;
    target.attemptAt = now;
    const env: NodeJS.ProcessEnv = {
      ...(opts?.env ?? process.env),
      BOTMUX_LARK_APP_ID: ctx.larkAppId,
      ...(ctx.cliId ? { BOTMUX_CLI_ID: ctx.cliId } : {}),
      ...(ctx.botName ? { BOTMUX_BOT_NAME: ctx.botName } : {}),
    };
    target.running = (opts?.runner ?? runCardFooterExtensionCommand)(extension.command, env)
      .then((stdout) => {
        target.segments = parseCardFooterExtensionOutput(stdout);
        target.okAt = Date.now();
      })
      .catch(() => { /* 沿用上次结果 */ })
      .finally(() => { target.running = undefined; });
  }
  if (entry.okAt === undefined || now - entry.okAt > STALE_MS) return undefined;
  return entry.segments && entry.segments.length > 0 ? [...entry.segments] : undefined;
}

/**
 * Merge bot-level `cardFooterExtension` segments into a usage snapshot. Shared by
 * the daemon snapshot reader and the `botmux send` offline/old-daemon fallback so
 * the latter does not silently drop `{extension}`. Best-effort: any producer
 * failure or missing config returns the snapshot untouched. The producer is
 * cache-only and never blocks (a cold cache kicks off a background refresh).
 */
export function mergeCardFooterExtensionSegments<T extends { extensionSegments?: string[] }>(
  snapshot: T,
  ctx: CardFooterExtensionContext,
  extension: CardFooterExtensionConfig | undefined,
  opts?: { now?: number; runner?: CardFooterExtensionRunner; env?: NodeJS.ProcessEnv },
): T {
  try {
    const segments = getCardFooterExtensionSegments(ctx, extension, opts);
    return segments ? { ...snapshot, extensionSegments: segments } : snapshot;
  } catch {
    return snapshot;
  }
}

export interface CardFooterExtensionTarget {
  ctx: CardFooterExtensionContext;
  extension: CardFooterExtensionConfig | undefined;
}

export interface CardFooterExtensionPollerOptions {
  runner?: CardFooterExtensionRunner;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface CardFooterExtensionPoller {
  /** 当前启动/热重载轮次的活动刷新；失败或轮次被新 kick 取代都会结算。 */
  readonly ready: Promise<void>;
  /** 立即重读目标并重排定时器；不会重复启动仍在运行的同一缓存项。 */
  kick: () => Promise<void>;
  /** bots 配置热重载入口：只有扩展字段变化时才 kick。 */
  handleConfigReload: (changedKeys: readonly string[]) => Promise<void>;
  /** 幂等停止调度，并同步取消进程内 poller/惰性读取启动的默认 runner 活动进程组。 */
  stop: () => void;
}

/** 定时器提前 1~5ms 唤醒时的最小补齐间隔，避免错过整轮 refreshSeconds。 */
const POLLER_MIN_RESCHEDULE_MS = 50;

/**
 * 在 daemon 生命周期内后台预热并按各 bot 的 `refreshSeconds` 定时保活
 * `cardFooterExtension` 缓存。
 *
 * `getCardFooterExtensionSegments` 本身是只读缓存 + 惰性触发：对于关闭流式进度卡
 * （`disableStreamingCard: true`）或两次发卡间隔超过 `STALE_MS`（10 分钟）的低频
 * bot，仅靠发卡瞬间触发会先命中冷缓存/陈旧门槛返回 `undefined`，后台跑完时卡片
 * 已发出。启动时立即预热一次，并按最近到期时间自调度 `setTimeout`（已 `unref`），
 * 没有 bot 配置扩展时不挂定时器；热重载可经 `handleConfigReload` 重新启动调度。
 */
export function startCardFooterExtensionPoller(
  getTargets: () => readonly CardFooterExtensionTarget[],
  opts?: CardFooterExtensionPollerOptions,
): CardFooterExtensionPoller {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ready: Promise<void> = Promise.resolve();
  let supersedeReady: (() => void) | undefined;
  const runner = opts?.runner ?? runCardFooterExtensionCommand;

  const tick = (): Promise<void> => {
    timer = undefined;
    if (stopped) return Promise.resolve();

    let targets: readonly CardFooterExtensionTarget[];
    try {
      targets = getTargets();
    } catch {
      return Promise.resolve();
    }

    const now = opts?.now ? opts.now() : Date.now();
    let nextDelayMs: number | undefined;
    const pending: Promise<void>[] = [];

    for (const target of targets) {
      getCardFooterExtensionSegments(target.ctx, target.extension, {
        now,
        runner,
        env: opts?.env,
      });
      const running = cache.get(target.ctx.larkAppId)?.running;
      if (running) pending.push(running);
      if (!target.extension) continue;
      const rawRefreshSec = target.extension.refreshSeconds;
      const refreshSec = typeof rawRefreshSec === 'number' && Number.isFinite(rawRefreshSec)
        ? Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, Math.round(rawRefreshSec)))
        : DEFAULT_REFRESH_SECONDS;
      const refreshMs = refreshSec * 1000;
      const entry = cache.get(target.ctx.larkAppId);
      const remaining = entry?.attemptAt !== undefined
        ? refreshMs - (now - entry.attemptAt)
        : refreshMs;
      const targetDelay = remaining > 0 ? Math.max(POLLER_MIN_RESCHEDULE_MS, remaining) : refreshMs;
      if (nextDelayMs === undefined || targetDelay < nextDelayMs) {
        nextDelayMs = targetDelay;
      }
    }

    if (!stopped && nextDelayMs !== undefined) {
      timer = setTimeout(() => { void tick(); }, nextDelayMs);
      timer.unref?.();
    }
    return Promise.all(pending).then(() => undefined);
  };

  const kick = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    // 先释放等待旧代的 gate；微任务在本次 kick 同步完成后才运行，因此会看到新 ready。
    supersedeReady?.();
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const current = tick();
    let supersede!: () => void;
    const superseded = new Promise<void>(resolve => { supersede = resolve; });
    supersedeReady = supersede;
    ready = Promise.race([current, superseded]);
    return ready;
  };

  ready = kick();

  return {
    get ready() { return ready; },
    kick,
    handleConfigReload: changedKeys => changedKeys.includes('cardFooterExtension') ? kick() : Promise.resolve(),
    stop: () => {
      stopped = true;
      supersedeReady?.();
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const cancel of activeCardFooterExtensionCommands) cancel();
      activeCardFooterExtensionCommands.clear();
    },
  };
}

export interface CardFooterExtensionStartupGateOptions {
  /** 测试可缩小预算；生产默认覆盖命令超时、EOF drain 与少量调度余量。 */
  waitMs?: number;
  now?: () => number;
  onTimeout?: () => void;
}

/**
 * 首轮扩展预热完成后才执行产卡启动回调；失败仍算已结算，超时才降级放行。
 * 热重载若在等待期间替换 `ready`，用同一个绝对 deadline 改等最新一轮。
 * 这只约束 daemon 启动放行，不改变运行期每次卡片读取的 cache-only 语义。
 */
export async function withCardFooterExtensionStartupGate<T>(
  poller: Pick<CardFooterExtensionPoller, 'ready'> | undefined,
  releaseCardProducingStartup: () => T | Promise<T>,
  opts?: CardFooterExtensionStartupGateOptions,
): Promise<T> {
  if (poller) {
    const now = opts?.now ?? Date.now;
    const deadlineMs = now() + (opts?.waitMs ?? COMMAND_TIMEOUT_MS + EXIT_DRAIN_MS + 100);
    for (;;) {
      const ready = poller.ready;
      if (!await waitAllWithin([ready], deadlineMs, now)) {
        opts?.onTimeout?.();
        break;
      }
      if (ready === poller.ready) break;
    }
  }
  return releaseCardProducingStartup();
}

/** 测试用：清空缓存；返回进行中的刷新，便于 await。 */
export function __testOnly_cardFooterExtensionCache(): {
  reset: () => void;
  pending: (larkAppId: string) => Promise<void> | undefined;
} {
  return {
    reset: () => cache.clear(),
    pending: (larkAppId) => cache.get(larkAppId)?.running,
  };
}
