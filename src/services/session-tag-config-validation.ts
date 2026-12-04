import { logger } from '../utils/logger.js';
import { SESSION_TAG_MAX_TIMEOUT_MS, type SessionTagConfig } from './session-tag-config.js';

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
  // #4485：关联话题目录提示是独立于归属卡片的紧凑开关，仅显式 true 时启用。
  if (rec.relatedTopicsHint === true) out.relatedTopicsHint = true;
  return out;
}
