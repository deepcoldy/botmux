/**
 * 最终回复投递方式（per-bot `replyDelivery`）与 solo 会话判定。
 *
 * 纯函数层：不 import im/lark，不碰 daemon 状态，daemon / session-manager /
 * worker-pool 都从这里取同一套判定，避免三处各写一份白名单。
 *
 * - `send`：模型必须自己 `botmux send`，系统提示与每轮 reminder 都这么要求。
 * - `transcript`（自动转发最终回复）：daemon 从 CLI 会话记录自动取本轮最后的 assistant
 *   文本发最终回复卡（bridge fallback 升为主通道）；系统提示不再把 `botmux send` 当成
 *   必填回复通道、不注入每轮 reminder（仅在多 bot 协作提示里保留 `--mention` /
 *   `--mention-back`）；solo 会话去掉 `<user_message>` 壳与 `<sender/>`。
 *
 * 缺省按 CLI 区分（`defaultReplyDeliveryFor`）：doubao 缺省 `transcript`（账号级常驻
 * service 进程使 `botmux send` 归属不可靠，见该函数注释），其余 CLI 缺省 `send`、与
 * 既有行为一致；bots.json 显式写 `transcript` / `send` 都覆盖缺省。所有判定
 * fail-closed：拿不准就回到 `send` / 非 solo。
 */
import { getBot, getOwnerOpenId, resolveReplyDelivery } from '../bot-registry.js';
import { resolveSandboxMode } from '../adapters/cli/sandbox-mode.js';
import { logger } from '../utils/logger.js';
import { zeroPromptInjectionForBot, type PromptInjection } from './prompt-injection.js';
import { openCodeTranscriptEnvironment, supportsTranscriptReplyDeliveryForBot, supportsZeroPromptInjection, type OpenCodeTranscriptEnvOverrides, type ZeroPromptSandboxValue } from './zero-prompt-support.js';
import { resolveSessionEnv, type SessionEnvBotInput } from './session-env-resolve.js';

// 缺省值与类型在叶子模块（无 bot-registry 依赖），企微网关等独立进程也能直接用；这里原样转出。
import { defaultReplyDeliveryFor, type ReplyDelivery } from './reply-delivery-default.js';
export { defaultReplyDeliveryFor };
export type { ReplyDelivery };

/** 能力判据在 zero-prompt-support（无 bot-registry 依赖的叶子模块）实现，这里原样
 *  转出：daemon / worker-pool / dashboard / 测试的既有导入路径不变，且 config 写盘
 *  不变量可以直接用叶子模块而不必经本文件绕回 bot-registry 形成 import 环。 */
export { supportsTranscriptReplyDelivery } from '../services/structured-bridge-clis.js';
export { supportsTranscriptReplyDeliveryForBot, openCodeTranscriptEnvironment } from './zero-prompt-support.js';
export type { TranscriptDeliveryCapabilityOpts } from './zero-prompt-support.js';

/** New-session/config view: compose the same global + bot sessionEnv layers that
 * forkWorker sends in init. Reading only bot.env misses a global XDG override and
 * can generate a transcript prompt before the worker degrades to send. */
export function openCodeTranscriptEnvironmentForBot(
  bot: SessionEnvBotInput,
): ReturnType<typeof openCodeTranscriptEnvironment> {
  const resolved = resolveSessionEnv({ bot, backendType: bot.backendType ?? 'tmux' });
  return openCodeTranscriptEnvironment(process.env, {
    env: resolved.env,
    envUnset: resolved.envUnset,
  });
}

/** Pre-snapshot default (before BOTMUX_REPLY_DELIVERY existed in pane env):
 *  doubao transcript (#2828), everything else send. Used only when re-attaching
 *  a legacy persistent pane without a launch env snapshot (see
 *  services/pane-reply-delivery.ts) — never to decide a new spawn. */
export function legacyDefaultReplyDeliveryFor(cliId: string | undefined): ReplyDelivery {
  return cliId === 'doubao' ? 'transcript' : 'send';
}

const warnedUnsupported = new Set<string>();

/** 运行时生效值：显式配置（send / transcript）优先，未配置按 CLI 缺省；结果为
 *  transcript 但当前 CLI / 沙盒组合不支持时回落 send（显式配置的才 warn，每个
 *  bot+cli 组合只 warn 一次，避免每轮刷日志）。无 larkAppId / registry 异常 → send
 *  （fail-closed）。
 *
 * opts.sessionSandbox：为**已存活会话的续轮**传该会话 spawn 时冻结的沙箱
 * （session.sandbox）。信封判定必须按「这个会话的 worker 实际有没有采集」来，
 * 而不是 live bot config——sandbox 改动 next-session-only：会话以 scratch 起、
 * 运维随后关掉 sandbox 再开 transcript 时，live 解析会放 transcript（改口不
 * send），但该会话的 worker 仍在 COW overlay 里采集关闭 = 静默轮。新会话/首轮
 * 不传，走 live config + BOTMUX_SANDBOX env 的实时解析。
 *
 * opts.legacyDefault：未显式配置时按改动前的缺省（legacyDefaultReplyDeliveryFor）
 * 解析，只给 worker 判断「旧版 botmux 起的 pane 用的是哪套提示」，不决定新 spawn。 */
export function effectiveReplyDelivery(
  larkAppId: string | undefined,
  cliId: string | undefined,
  promptInjection?: PromptInjection,
  opts?: { sessionSandbox?: ZeroPromptSandboxValue; sessionEnv?: OpenCodeTranscriptEnvOverrides; legacyDefault?: boolean },
): ReplyDelivery {
  if (!larkAppId) return 'send';
  const zeroPrompt = zeroPromptInjectionForBot(larkAppId, cliId, promptInjection);
  let configured: ReplyDelivery | undefined;
  let sandbox: ZeroPromptSandboxValue | undefined;
  let openCodeEnv: ReturnType<typeof openCodeTranscriptEnvironment>;
  let transportEnv: Record<string, string> | undefined;
  try {
    const cfg = getBot(larkAppId).config;
    const sessionEnv = opts?.sessionEnv ?? resolveSessionEnv({ bot: cfg, backendType: cfg.backendType ?? 'tmux' });
    transportEnv = sessionEnv.env;
    openCodeEnv = openCodeTranscriptEnvironment(process.env, sessionEnv);
    configured = resolveReplyDelivery(larkAppId);
    if (opts?.sessionSandbox !== undefined) {
      // 冻结值是该会话 spawn 时的 config 侧决策，但 worker 实际跑的沙盒还要
      // 并上进程级 BOTMUX_SANDBOX：freezeSessionSandboxDecision 只看 cfg 不看
      // env，所以全局 =scratch 时 session.sandbox 会冻成 false、而 worker 经
      // resolveLocalSandboxMode 实际跑在 scratch（采集关闭）。只信冻结值会在
      // 续轮把 transcript 错放回去（改口不 send + 采集关 = 静默）。任一源为
      // scratch 即按 scratch 降级；env=0 不追溯翻案已冻成 scratch 的会话
      // （spawn 时它确实在 scratch 里）。oncall 按宿主挂载白名单判定；env 非法值
      // 由 envSandboxMode throw，落到外层 catch fail-closed → send。
      const frozen = opts.sessionSandbox;
      const envResolved = resolveSandboxMode({ configSandbox: undefined, envValue: process.env.BOTMUX_SANDBOX });
      // 任一来源为 scratch 即按 scratch 降级；任一来源为 oncall 即按 oncall
      // 做宿主挂载能力判定。冻结 off 只证明 config 未显式开沙盒，不能抵消
      // 机器级 BOTMUX_SANDBOX=oncall 强制启用后的真实运行形态。
      sandbox = frozen === 'scratch' || envResolved === 'scratch'
        ? 'scratch'
        : frozen === 'oncall' || envResolved === 'oncall'
          ? 'oncall'
          : frozen;
    } else {
      // 机器级 BOTMUX_SANDBOX 开关不会 materialise 进 cfg（与零注入同一约定，见
      // zero-prompt-support.ts 的 resolveLocalSandboxMode 说明）：只看 cfg.sandbox
      // 会在 BOTMUX_SANDBOX=scratch 时把 transcript 下发给一个采集已关的 cursor，
      // 系统提示改口「不用 send」而转写桥在 merged overlay 外读不到 = 整轮静默。
      // 用与 spawnCli 同一个 resolveSandboxMode 把 env / readIsolation 一并解析，
      // 让 init 冻结值在 daemon 这一处就判死（worker spawnCli 另有 resolved-mode
      // 权威复核兜底）。
      sandbox = resolveSandboxMode({
        configSandbox: cfg.sandbox,
        readIsolation: cfg.readIsolation === true,
        envValue: process.env.BOTMUX_SANDBOX,
      });
    }
  } catch { return 'send'; }
  // 零注入强制 transcript，但仍受同一宿主采集能力约束；否则 Hermes oncall
  // 会绕过下面的运行时回落，再次形成「提示不 send、宿主也采不到」的静默轮。
  if (zeroPrompt) return supportsZeroPromptInjection(cliId, { sandbox, env: transportEnv }) ? 'transcript' : 'send';
  const wanted: ReplyDelivery = configured
    ?? (opts?.legacyDefault ? legacyDefaultReplyDeliveryFor(cliId) : defaultReplyDeliveryFor(cliId));
  if (wanted !== 'transcript') return 'send';
  if (supportsTranscriptReplyDeliveryForBot(cliId, { sandbox, env: transportEnv, ...openCodeEnv })) return 'transcript';
  // 缺省值回落是预期内的（如 scratch 沙盒下的 cursor / doubao），不告警；只有使用者
  // 显式写了 transcript 却用不上时才提示一次。
  if (configured !== 'transcript') return 'send';
  const key = `${larkAppId}:${cliId ?? ''}`;
  if (!warnedUnsupported.has(key)) {
    warnedUnsupported.add(key);
    logger.warn(`[reply-delivery] bot ${larkAppId} 配置 replyDelivery=transcript，但 cliId=${cliId ?? '(none)'} 在当前沙盒配置下没有转写采集，回落 send`);
  }
  return 'send';
}

export interface LegacyReplyDeliverySession {
  replyDeliveryLegacy?: { cliId: string; mode: ReplyDelivery };
}

/** Resolve the pre-snapshot fallback exactly once per CLI generation. Without
 * this freeze, every worker re-fork re-reads today's explicit config and can
 * contradict the prompt still running in a legacy pane. The first inference is
 * necessarily heuristic for a pane whose config was edited BEFORE the first
 * post-upgrade reattach (no launch evidence survives); operators should restart
 * that CLI. Later edits must never move the frozen value again. */
export function resolveLegacyReplyDeliveryForSession(
  session: LegacyReplyDeliverySession,
  larkAppId: string,
  cliId: string,
  promptInjection: PromptInjection | undefined,
  persist: () => void,
): ReplyDelivery {
  const frozen = session.replyDeliveryLegacy;
  if (frozen?.cliId === cliId && (frozen.mode === 'send' || frozen.mode === 'transcript')) {
    return frozen.mode;
  }
  const mode = effectiveReplyDelivery(larkAppId, cliId, promptInjection, { legacyDefault: true });
  const previous = session.replyDeliveryLegacy;
  session.replyDeliveryLegacy = { cliId, mode };
  try {
    persist();
  } catch (error) {
    // Do not leave a value that only LOOKS frozen in memory: the next fork must
    // still resolve/persist it instead of silently skipping the durable write.
    session.replyDeliveryLegacy = previous;
    throw error;
  }
  return mode;
}

export interface SoloSessionInput {
  chatType: 'group' | 'p2p' | undefined;
  /** `getChatMode` 结果：'group' 普通群 / 'topic' 话题群；undefined = 未知。 */
  chatMode: 'group' | 'topic' | undefined;
  /** `getGroupStats` 结果；API 失败时上游返回 {999,999}，天然非 solo。 */
  stats: { userCount: number; botCount: number } | undefined;
  senderType: 'user' | 'bot' | undefined;
  senderOpenId: string | undefined;
  ownerOpenId: string | undefined;
}

/**
 * solo = 只有 owner 和本 bot 两个参与者的会话：
 *  - p2p 私聊恒为 solo；
 *  - 普通群（非话题群）且 user_count ≤ 1 且 bot_count ≤ 1，且本轮发言者是 owner；
 *  - 其余（话题群、未知群模式、成员数未知、非 owner、bot 发言）一律非 solo。
 * 这是判定「可以去掉 sender/壳」的门，宁可漏判也不误判。
 */
export function computeSoloSession(input: SoloSessionInput): boolean {
  if (input.chatType === 'p2p') return true;
  if (input.chatType !== 'group') return false;
  if (input.chatMode !== 'group') return false;
  if (!input.stats || input.stats.userCount > 1 || input.stats.botCount > 1) return false;
  if (input.senderType !== 'user') return false;
  if (!input.senderOpenId || !input.ownerOpenId) return false;
  return input.senderOpenId === input.ownerOpenId;
}

/** 便捷封装：owner 从 registry 取。 */
export function computeSoloSessionForBot(
  larkAppId: string,
  input: Omit<SoloSessionInput, 'ownerOpenId'>,
): boolean {
  let ownerOpenId: string | undefined;
  try { ownerOpenId = getOwnerOpenId(larkAppId); } catch { ownerOpenId = undefined; }
  return computeSoloSession({ ...input, ownerOpenId });
}
