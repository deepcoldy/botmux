import type { TurnReplyCardRecord } from './turn-reply-card.js';

/**
 * 已结束轮次的统一回复卡「执行过程」区怎么处理（bots.json `settledReplyCardProcess`）：
 * keep（默认）原样保留；strip 到点 PATCH 去掉执行过程区；recall 到点撤回整张卡，
 * 但只在这一轮没有答复要留在卡里时才撤，否则退化为 strip。
 */
export type SettledReplyCardProcessMode = 'keep' | 'strip' | 'recall';
export type SettledReplyCardProcessAction = 'strip' | 'recall';

export const DEFAULT_SETTLED_REPLY_CARD_PROCESS_DELAY_MS = 600_000;
/** recall 撤回的卡（卡里没有答复）单独用的延迟：这类卡留在话题里最容易让人困惑，默认 10 秒。 */
export const DEFAULT_SETTLED_REPLY_CARD_RECALL_DELAY_MS = 10_000;
export const MAX_SETTLED_REPLY_CARD_PROCESS_DELAY_MS = 7 * 24 * 3_600_000;
/** 重启后只补处理到期不超过这么久的卡；更早到期的卡保持原样，避免刚开启开关就批量撤旧卡。 */
export const SETTLED_REPLY_CARD_PROCESS_CATCH_UP_MS = 24 * 3_600_000;

export function normalizeSettledReplyCardProcess(value: unknown): SettledReplyCardProcessMode | undefined {
  return value === 'strip' || value === 'recall' ? value : undefined;
}

export function normalizeSettledReplyCardProcessDelayMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= 0 && value <= MAX_SETTLED_REPLY_CARD_PROCESS_DELAY_MS ? value : undefined;
}

export function resolveSettledReplyCardProcess(config: {
  settledReplyCardProcess?: unknown; settledReplyCardProcessDelayMs?: unknown; settledReplyCardRecallDelayMs?: unknown;
}): { mode: SettledReplyCardProcessMode; delayMs: number; recallDelayMs: number } {
  return {
    mode: normalizeSettledReplyCardProcess(config.settledReplyCardProcess) ?? 'keep',
    delayMs: normalizeSettledReplyCardProcessDelayMs(config.settledReplyCardProcessDelayMs)
      ?? DEFAULT_SETTLED_REPLY_CARD_PROCESS_DELAY_MS,
    recallDelayMs: normalizeSettledReplyCardProcessDelayMs(config.settledReplyCardRecallDelayMs)
      ?? DEFAULT_SETTLED_REPLY_CARD_RECALL_DELAY_MS,
  };
}

/** 这张卡该等多久：要整张撤回的（卡里没有答复）用 recallDelayMs，其余用 delayMs。 */
export function settledReplyCardProcessDelayFor(
  action: SettledReplyCardProcessAction, settings: { delayMs: number; recallDelayMs: number },
): number {
  return action === 'recall' ? settings.recallDelayMs : settings.delayMs;
}

/**
 * 这张卡此刻该做什么；undefined 表示不动。只处理正常结束（completed）且已发出的卡：
 * 失败、停止、状态待确认、仍有待回答的提问、已撤回或已处理过的卡一律不动；oncall 群里的卡
 * 带拉起 oncall 的按钮，也不动。
 * recall 只在「没有答复留在卡里」时成立：答复已作为独立消息发出（externalFinal），
 * 或 AI 判断无需回复（silentTurn，本来就没有答复）；卡上还挂着下一步按钮时同样退化为 strip。
 */
export function settledReplyCardProcessAction(
  record: TurnReplyCardRecord, mode: SettledReplyCardProcessMode, opts: { oncall?: boolean } = {},
): SettledReplyCardProcessAction | undefined {
  if (mode === 'keep' || opts.oncall) return undefined;
  if (!record.messageId || record.phase !== 'completed' || record.disconnected
    || record.withdrawn || record.processSettled) return undefined;
  if ((record.asks ?? []).some(entry => !entry.result && !entry.ask.settled)) return undefined;
  // 卡上既没有答复、也没有进度文字，又不是静默轮或答复已另发：卡上只剩「没有最终答复，请看下方过程记录」，
  // 执行过程是这一轮唯一的记录，去掉它反而让提示落空，保持原样。
  const nothingButProcess = !record.finalCard && !record.progress.length
    && record.externalFinal !== true && record.silentTurn !== true;
  if (nothingButProcess) return undefined;
  if (mode === 'strip') return 'strip';
  const answerlessCard = !record.finalCard && (record.externalFinal === true || record.silentTurn === true);
  // 进度文字太长时另发过附件消息（overflowMessageId），只撤卡会把附件孤零零留下：这种卡退化为 strip。
  return answerlessCard && !record.nextStep && !record.overflowMessageId ? 'recall' : 'strip';
}
