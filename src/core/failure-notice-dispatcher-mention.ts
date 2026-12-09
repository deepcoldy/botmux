/**
 * 失败兜底通知要不要顺带 @ 派活的 Bot。
 *
 * 背景：A Bot 在话题里 @ B Bot 派活，B 这一轮模型报错时，失败兜底通知原来只 @ 真人管理员，
 * 不 @ 任何 Bot（怕触发对方新一轮）。A 只在被 @ 时才会醒，于是 B 失败后整条流水线静默停住，
 * 直到真人看到。
 *
 * 规则：这一轮的请求方**确证是 Bot**（证据为 `bot`，`unknown` 不算）、不是自己、不走已验证的
 * dispatch report 通道时，失败通知正文再 @ 它一次，让派活方当场重派或换人。
 *
 * 防乒乓：两个 Bot 共用同一个故障网关时，A 被失败通知唤醒后自己也可能失败，再 @ 回 B。
 * 所以同一会话对同一个 Bot 的失败 @，30 分钟内只发一次（同一 turn 的投递重试不算第二次）。
 * 接收端另有 Bot↔Bot 熔断（bot-loop-breaker）兜底。
 *
 * 冷却只在卡片**确实发出**（拿到 message_id）后登记：发送前被拦、投递失败都不占用名额，
 * 下一轮失败仍会 @。冷却只记在内存：daemon 重启后清零，最坏多发一次，不需要落盘。
 *
 * 已知局限：`replyCardMode: unified` 的 Bot 把失败写进已发出的卡片（编辑消息），
 * 飞书编辑事件不会唤醒对方 Bot，这时这条 @ 只是展示，不起唤醒作用。
 */

export const FAILURE_DISPATCHER_MENTION_COOLDOWN_MS = 30 * 60_000;

export type RequesterEvidence = 'bot' | 'human' | 'unknown';

export interface FailureDispatcherMentionInput {
  turnFailed: boolean;
  managedReceiver: boolean;
  /** 零注入的已验证派活话题：结果走 dispatch report 回到派活方会话，不再 @。 */
  reportInsteadOfAt: boolean;
  /** 话题有签名的派活回报绑定（任何 CLI）：派活方会话不在这个话题里，@ 会在这里新起一个没上下文的会话。 */
  dispatchReportBound: boolean;
  requesterOpenId: string | undefined;
  requesterEvidence: RequesterEvidence;
  /** 本 Bot 自己的 open_id，避免 @ 自己。 */
  selfBotOpenId: string | undefined;
  sessionId: string;
  turnId: string;
  nowMs: number;
}

interface LastMention { atMs: number; turnId: string }
interface InFlightMention {
  turnId: string;
  done: Promise<void>;
  finish: () => void;
}

const lastMentions = new Map<string, LastMention>();
const inFlightMentions = new Map<string, InFlightMention>();

function cooldownKey(sessionId: string, openId: string): string {
  return `${sessionId}|${openId}`;
}

function finishInFlightMention(key: string, turnId: string): void {
  const inFlight = inFlightMentions.get(key);
  if (!inFlight || inFlight.turnId !== turnId) return;
  inFlightMentions.delete(key);
  inFlight.finish();
}

/**
 * 本次失败通知要额外 @ 的派活 Bot open_id；不该 @ 时返回 undefined。无副作用：
 * 卡片发出后调用 {@link recordFailureDispatcherMention} 才开始冷却。
 * 同一 turn 已登记过时仍返回同一个 id，供投递重试复用。
 */
export function decideFailureDispatcherMention(input: FailureDispatcherMentionInput): string | undefined {
  if (!input.turnFailed || input.managedReceiver || input.reportInsteadOfAt || input.dispatchReportBound) return undefined;
  if (input.requesterEvidence !== 'bot') return undefined;
  const openId = input.requesterOpenId;
  if (!openId || !openId.startsWith('ou_')) return undefined;
  if (input.selfBotOpenId && openId === input.selfBotOpenId) return undefined;
  const last = lastMentions.get(cooldownKey(input.sessionId, openId));
  if (last && last.turnId !== input.turnId
    && input.nowMs - last.atMs < FAILURE_DISPATCHER_MENTION_COOLDOWN_MS) {
    return undefined;
  }
  return openId;
}

/**
 * 为一次失败通知取得派活方 @ 的 in-flight ownership。不同 turn 在同一 session×bot 下串行：
 * 前一个 turn 成功登记或彻底失败释放之前，后续 turn 等待，而不是同时携带 @。
 * 同一 turn 的投递重试直接复用 ownership；已发出卡片的同 turn 重放无需再占 ownership。
 */
export async function acquireFailureDispatcherMention(
  input: Omit<FailureDispatcherMentionInput, 'nowMs'>,
  nowMs: () => number = Date.now,
): Promise<string | undefined> {
  while (true) {
    const openId = decideFailureDispatcherMention({ ...input, nowMs: nowMs() });
    if (!openId) return undefined;
    const key = cooldownKey(input.sessionId, openId);
    const inFlight = inFlightMentions.get(key);
    if (inFlight?.turnId === input.turnId) return openId;
    if (inFlight) {
      await inFlight.done;
      continue;
    }
    // 已发出的同 turn 重放保留原 @，但无需阻止其他 turn 读取既有冷却。
    if (lastMentions.get(key)?.turnId === input.turnId) return openId;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    inFlightMentions.set(key, { turnId: input.turnId, done, finish });
    return openId;
  }
}

/** 带派活方 @ 的失败卡片已发出（拿到 message_id）后登记冷却。同一 turn 重复登记不刷新时间。 */
export function recordFailureDispatcherMention(sessionId: string, openId: string, turnId: string, nowMs: number): void {
  const key = cooldownKey(sessionId, openId);
  if (lastMentions.get(key)?.turnId === turnId) {
    finishInFlightMention(key, turnId);
    return;
  }
  for (const [k, value] of lastMentions) {
    if (nowMs - value.atMs >= FAILURE_DISPATCHER_MENTION_COOLDOWN_MS) lastMentions.delete(k);
  }
  lastMentions.set(key, { atMs: nowMs, turnId });
  finishInFlightMention(key, turnId);
}

/** 带派活方 @ 的卡片彻底未发出时释放 ownership；等待中的其他 turn 会重新判定。 */
export function releaseFailureDispatcherMention(sessionId: string, openId: string, turnId: string): void {
  finishInFlightMention(cooldownKey(sessionId, openId), turnId);
}

/** 测试隔离用。 */
export function resetFailureDispatcherMentionsForTest(): void {
  for (const inFlight of inFlightMentions.values()) inFlight.finish();
  inFlightMentions.clear();
  lastMentions.clear();
}
