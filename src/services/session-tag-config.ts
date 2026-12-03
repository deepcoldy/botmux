/**
 * bots.json `sessionTag` 字段（会话归属卡）的配置形状与加载校验。
 *
 * 单独成文件、只依赖 logger：bot-registry 加载时要用它，而运行时逻辑
 * （services/session-tag.ts）依赖卡片构建与命令执行，放进 bot-registry 的
 * import 图会绕出循环。协议说明见 docs-site 的 bots-json 页 `sessionTag` 一节。
 */
import { logger } from '../utils/logger.js';

export interface SessionTagConfig {
  /** Explicit opt-in. Missing or false keeps the feature completely off. */
  enabled?: boolean;
  /** 新会话开始时运行，stdout 回一份选项 JSON。无 shell，按参数切分。 */
  optionsCommand: string;
  /** 用户每次改动选择后运行，stdin 带完整的当前选择。 */
  submitCommand: string;
  /** 两条命令各自的超时；缺省 5000ms。 */
  timeoutMs?: number;
  /** Opt-in compact catalog of related tagged topics injected into the prompt; independent of the attribution card. */
  relatedTopicsHint?: boolean;
}

/** 一级下拉里「不选 / 清空」那一项的值；provider 的选项值不得与它相同（解析时已滤掉）。 */
export const SESSION_TAG_CLEAR_VALUE = '__session_tag_clear__';
export const SESSION_TAG_PICK_ACTION = 'session_tag_pick';
export const SESSION_TAG_CHILD_ACTION = 'session_tag_child';
export const SESSION_TAG_TOGGLE_ACTION = 'session_tag_toggle';

export const SESSION_TAG_DEFAULT_TIMEOUT_MS = 5_000;
/** 超时上限：options 命令卡在会话开头，等太久卡片就失去意义。 */
export const SESSION_TAG_MAX_TIMEOUT_MS = 60_000;

/** 两条命令都是非空字符串才启用；否则整块忽略并告警（不阻断 bot 启动）。 */
export function normalizeSessionTagConfig(raw: unknown, botLabel = ''): SessionTagConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  const where = `[bot-registry${botLabel ? `:${botLabel}` : ''}] sessionTag`;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    logger.warn(`${where} ignored: expected an object`);
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const optionsCommand = typeof rec.optionsCommand === 'string' ? rec.optionsCommand.trim() : '';
  const submitCommand = typeof rec.submitCommand === 'string' ? rec.submitCommand.trim() : '';
  const enabled = rec.enabled === true;
  if (enabled && (!optionsCommand || !submitCommand)) {
    logger.warn(`${where} ignored: enabled sessionTag requires non-empty optionsCommand and submitCommand`);
    return undefined;
  }
  const out: SessionTagConfig = { enabled, optionsCommand, submitCommand };
  if (typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs) && rec.timeoutMs > 0) {
    out.timeoutMs = Math.min(Math.round(rec.timeoutMs), SESSION_TAG_MAX_TIMEOUT_MS);
  }
  if (rec.relatedTopicsHint === true) out.relatedTopicsHint = true;
  return out;
}

// ─── 持久形状（Session.sessionTag）。放这里是为了让 types.ts 只做 type import。 ───

export interface SessionTagChoice {
  value: string;
  text: string;
}

export interface SessionTagOption extends SessionTagChoice {
  recommended?: boolean;
  children?: SessionTagChoice[];
}

export interface SessionTagToggle {
  key: string;
  text: string;
  default?: boolean;
}

/** optionsCommand 的 stdout 经校验、截断后的快照；回调重绘卡片只读它，不再跑命令。 */
export interface SessionTagOptions {
  title?: string;
  note?: string;
  placeholder?: string;
  options: SessionTagOption[];
  toggles: SessionTagToggle[];
}

/** 上报给 submitCommand 的选择。path 为空 = 用户清空了选择。 */
export interface SessionTagSelection {
  path: string[];
  toggles: Record<string, boolean>;
}

export interface SessionTagState {
  /** 卡片回调必须带同一个 nonce，挡住别的会话 / 旧卡片。 */
  nonce: string;
  messageId: string;
  options: SessionTagOptions;
  selection: SessionTagSelection;
  /** 用户真正改动过的次数；随 submit 一起上报，供下游丢弃乱序到达的旧提交。 */
  seq: number;
  /** 最近一次 submitCommand 成功的 seq；缺省 = 0。seq > submittedSeq 即有改动还没送达，
   *  重启 / 重新 spawn 后会补交。 */
  submittedSeq?: number;
  /** 重试用尽仍失败的 seq；等于 seq 时卡片显示「同步失败」。 */
  failedSeq?: number;
  /** The stored message can no longer be edited (14-day window or withdrawal).
   * `/tag resend` rotates the nonce and posts a replacement card. */
  cardExpired?: boolean;
  /** Resolved session working directory captured when the card/options payload
   *  was built, so options and submit payloads share one working_dir source even
   *  for sessions whose raw `workingDir` is unset (the resolver falls back to the
   *  bot/default directory ladder). Optional for states created before this. */
  workingDir?: string;
  /** The provider accepted this seq but the final card refresh failed
   * transiently. The next spawn/restore repaints the existing card; submit is
   * never replayed. Cleared once a refresh succeeds. */
  cardSyncPending?: boolean;
  sentAt: string;
}

/** 卡片上的同步状态：从 seq / submittedSeq / failedSeq 推出来，不单独存。 */
export type SessionTagSyncStatus = 'none' | 'pending' | 'ok' | 'failed';

export interface SessionTagReadSnapshot {
  selection: SessionTagSelection;
  seq: number;
  submittedSeq: number;
  sync: SessionTagSyncStatus;
  cardExpired: boolean;
  sentAt: string;
}

export function sessionTagSyncStatus(state: Pick<SessionTagState, 'seq' | 'submittedSeq' | 'failedSeq'>): SessionTagSyncStatus {
  if (state.seq <= 0) return 'none';
  if ((state.submittedSeq ?? 0) >= state.seq) return 'ok';
  if (state.failedSeq === state.seq) return 'failed';
  return 'pending';
}
