import type { CardUsageSnapshot } from '../im/lark/md-card.js';
import { truncateUtf16WellFormed } from '../utils/unicode.js';
import { normalizeReplyFooter, type ReplyFooterPreferences } from './reply-footer.js';

/** Display decisions and measured timing are separate from native usage facts. */
export interface ReplyCardPresentation {
  footerPreferences: ReplyFooterPreferences;
  /** 仅在开启时冻结 Botmux 会话短 ID，不依赖卡片操作菜单。 */
  shortSessionId?: string;
  /** Host-selected, credential-free console entry, frozen for delivery retries. */
  consoleUrl?: string;
  timing?: ReplyCardTiming;
}
export interface ReplyCardTiming {
  executionDurationMs?: number;
  waitingDurationMs?: number;
  /** A normal send can occur before the native turn completes. */
  executionInProgress?: boolean;
}
/** Freeze this entire object for final-output retries. */
export interface ReplyCardRenderSnapshot extends ReplyCardPresentation {
  remoteInterrupt?: boolean;
  usage: CardUsageSnapshot;
}

export function replyFooterPresentation(footerPreferences: ReplyFooterPreferences, sessionId: unknown): ReplyCardPresentation {
  const presentation: ReplyCardPresentation = { footerPreferences };
  if (footerPreferences.replyFooterSession === true && typeof sessionId === 'string') {
    // 原始 ID 和 IPC 快照共用此入口，禁止控制字符、页脚标记和 Markdown 注入。
    const id = sessionId.trim();
    if (!/\p{Cc}/u.test(sessionId) && /^[\p{L}\p{N}\p{Extended_Pictographic}._:-]+$/u.test(id)) {
      presentation.shortSessionId = truncateUtf16WellFormed(id, 8);
    }
  }
  return presentation;
}

/** A console entry is a URL, never a credential-bearing operation link. */
export function normalizeReplyConsoleUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\s()[\]<>"'`\\]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.search || url.hash) return undefined;
    return url.href;
  } catch { return undefined; }
}

export function normalizeReplyCardPresentation(value: unknown): ReplyCardPresentation {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const timing = raw.timing && typeof raw.timing === 'object' && !Array.isArray(raw.timing)
    ? raw.timing as Record<string, unknown> : {};
  const out: ReplyCardTiming = {};
  for (const key of ['executionDurationMs', 'waitingDurationMs'] as const) {
    const n = timing[key];
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) out[key] = n;
  }
  if (out.executionDurationMs !== undefined && timing.executionInProgress === true) out.executionInProgress = true;
  const consoleUrl = normalizeReplyConsoleUrl(raw.consoleUrl);
  return { ...replyFooterPresentation(normalizeReplyFooter(raw.footerPreferences), raw.shortSessionId),
    ...(consoleUrl ? { consoleUrl } : {}), ...(Object.keys(out).length ? { timing: out } : {}) };
}

/** Use only observed native starts/completions. Never count queue time as execution. */
export function measureReplyTiming(input: {
  startedAtMs?: number; receivedAtMs?: number; durationMs?: number; nowMs: number; completed: boolean;
}): ReplyCardTiming | undefined {
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const started = valid(input.startedAtMs) && input.startedAtMs <= input.nowMs ? input.startedAtMs : undefined;
  const duration = input.completed ? input.durationMs
    : valid(started) && started <= input.nowMs ? input.nowMs - started : undefined;
  const executionDurationMs = valid(duration) ? duration : undefined;
  const waiting = valid(started) && valid(input.receivedAtMs) ? started - input.receivedAtMs : undefined;
  const waitingDurationMs = valid(waiting) ? waiting : undefined;
  if (executionDurationMs === undefined && waitingDurationMs === undefined) return undefined;
  return { ...(executionDurationMs !== undefined ? { executionDurationMs, ...(!input.completed ? { executionInProgress: true } : {}) } : {}),
    ...(waitingDurationMs !== undefined ? { waitingDurationMs } : {}) };
}
