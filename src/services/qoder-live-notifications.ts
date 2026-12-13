/**
 * Pure normalization and merge helpers for live Qoder ACP notifications
 * (`usage_update`, `session_info_update`, `available_commands_update`, and
 * runtime `mode`) flowing from qoder-runner -> worker -> worker-pool/dashboard.
 */
import type { ObserveContext } from './session-observe.js';
import type {
  QoderAcpAvailableCommand,
  QoderAcpSessionInfo,
  QoderAcpUsageUpdate,
} from './qoder-acp.js';
import type { SessionContextUsage, SessionUsageSnapshot } from '../core/cost-calculator.js';
import {
  sanitizeSessionUsageContext,
  sanitizeSessionUsageCredits,
} from '../core/dashboard-usage-patch.js';

export const QODER_LIVE_MAX_SESSION_TITLE_CHARS = 512;
export const QODER_LIVE_MAX_SESSION_UPDATED_AT_CHARS = 128;
export const QODER_LIVE_MAX_COST_CURRENCY_CHARS = 16;
export const QODER_LIVE_MAX_RUNTIME_MODE_CHARS = 64;
export const QODER_LIVE_MAX_AVAILABLE_COMMANDS = 256;
export const QODER_LIVE_MAX_AVAILABLE_COMMANDS_JSON_BYTES = 64 * 1024;
export const QODER_LIVE_MAX_COMMAND_NAME_CHARS = 256;
export const QODER_LIVE_MAX_COMMAND_DESCRIPTION_CHARS = 512;
export const QODER_LIVE_MAX_COMMAND_INPUT_HINT_CHARS = 256;

export interface QoderAvailableCommandSummary {
  name: string;
  description?: string;
  inputHint?: string;
}

export const QODER_PERMISSION_MODES: readonly import('./qoder-acp.js').QoderAcpModeId[] = [
  'default',
  'acceptEdits',
  'auto',
  'dontAsk',
  'yolo',
];

/** Normalize user or API input into one of the 5 canonical Qoder ACP permission modes. */
export function normalizeQoderModeInput(raw: unknown): import('./qoder-acp.js').QoderAcpModeId | undefined {
  if (typeof raw !== 'string') return undefined;
  if (/[\x00-\x1f\x7f-\x9f]/.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if ((QODER_PERMISSION_MODES as readonly string[]).includes(trimmed)) {
    return trimmed as import('./qoder-acp.js').QoderAcpModeId;
  }
  const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  switch (normalized) {
    case 'default': return 'default';
    case 'acceptedits':
    case 'accept_edits': return 'acceptEdits';
    case 'auto': return 'auto';
    case 'dontask':
    case 'dont_ask': return 'dontAsk';
    case 'yolo':
    case 'bypass_permissions':
    case 'bypasspermissions': return 'yolo';
    default: return undefined;
  }
}

/** Validate and normalize a Qoder ACP runtime mode identifier (`currentModeId`).
 *  Rejects non-strings, control characters, empty/whitespace-only values, and
 *  values exceeding `QODER_LIVE_MAX_RUNTIME_MODE_CHARS`. */
export function sanitizeQoderRuntimeMode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (/[\x00-\x1f\x7f-\x9f]/.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > QODER_LIVE_MAX_RUNTIME_MODE_CHARS) return undefined;
  return trimmed;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidPercentUsed(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

function sanitizeSingleLine(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

/** Validate and compact a Qoder ACP `usage_update` payload for marker/IPC transport. */
export function compactQoderUsageUpdate(usage: QoderAcpUsageUpdate | undefined): QoderAcpUsageUpdate | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const out: QoderAcpUsageUpdate = {};

  const hasUsed = usage.used !== undefined;
  const hasSize = usage.size !== undefined;
  if (hasUsed && hasSize && isNonNegativeSafeInt(usage.used) && isNonNegativeSafeInt(usage.size)) {
    out.used = usage.used;
    out.size = usage.size;
  }

  if (isValidPercentUsed(usage.percentUsed)) {
    out.percentUsed = roundPercent(usage.percentUsed);
  } else if (out.used !== undefined && out.size !== undefined && out.size > 0) {
    out.percentUsed = Math.min(100, roundPercent((out.used / out.size) * 100));
  }

  if (isNonNegativeFinite(usage.costAmount)) {
    const currency = sanitizeSingleLine(usage.costCurrency, QODER_LIVE_MAX_COST_CURRENCY_CHARS);
    if (currency !== undefined) {
      out.costAmount = usage.costAmount;
      out.costCurrency = currency;
    }
  }

  if (isNonNegativeFinite(usage.credits)) {
    out.credits = usage.credits;
  }

  if (isNonNegativeSafeInt(usage.inputTokens)) out.inputTokens = usage.inputTokens;
  if (isNonNegativeSafeInt(usage.outputTokens)) out.outputTokens = usage.outputTokens;
  if (isNonNegativeSafeInt(usage.cacheReadTokens)) out.cacheReadTokens = usage.cacheReadTokens;
  if (isNonNegativeSafeInt(usage.cacheWriteTokens)) out.cacheWriteTokens = usage.cacheWriteTokens;

  return Object.keys(out).length > 0 ? out : undefined;
}

/** Validate and compact a Qoder ACP `session_info_update` patch, preserving
 *  explicit ACP v1 `null` clear markers while dropping malformed values. */
export function compactQoderSessionInfo(info: QoderAcpSessionInfo | undefined): QoderAcpSessionInfo | undefined {
  if (!info || typeof info !== 'object') return undefined;
  const out: QoderAcpSessionInfo = {};

  if (Object.hasOwn(info, 'title')) {
    if (info.title === null) {
      out.title = null;
    } else {
      const title = sanitizeSingleLine(info.title, QODER_LIVE_MAX_SESSION_TITLE_CHARS);
      if (title !== undefined) out.title = title;
    }
  }

  if (Object.hasOwn(info, 'updatedAt')) {
    if (info.updatedAt === null) {
      out.updatedAt = null;
    } else {
      const updatedAt = sanitizeSingleLine(info.updatedAt, QODER_LIVE_MAX_SESSION_UPDATED_AT_CHARS);
      if (updatedAt !== undefined) out.updatedAt = updatedAt;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/** Bound, sanitize, and deduplicate a Qoder ACP `available_commands_update` list
 *  for marker/IPC/dashboard transport:
 *  - `<= 256` commands
 *  - `<= 64 KiB` serialized UTF-8 JSON budget
 *  - `name <= 256`, `description <= 512`, `inputHint <= 256`
 *  - strips control characters and deduplicates by command name (preserving order)
 *  Returns `undefined` if `raw` is not an array (so malformed input never wipes state). */
export function boundQoderAvailableCommands(
  raw: readonly QoderAcpAvailableCommand[] | unknown,
): QoderAvailableCommandSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: QoderAvailableCommandSummary[] = [];
  const seen = new Set<string>();
  let usedBytes = 2; // "[]"

  for (const item of raw) {
    if (out.length >= QODER_LIVE_MAX_AVAILABLE_COMMANDS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const name = sanitizeSingleLine(record.name, QODER_LIVE_MAX_COMMAND_NAME_CHARS);
    if (!name || seen.has(name)) continue;

    const description = sanitizeSingleLine(record.description, QODER_LIVE_MAX_COMMAND_DESCRIPTION_CHARS);
    const nestedInput = record.input && typeof record.input === 'object' && !Array.isArray(record.input)
      ? (record.input as Record<string, unknown>)
      : undefined;
    const inputHint = sanitizeSingleLine(
      record.inputHint !== undefined ? record.inputHint : nestedInput?.hint,
      QODER_LIVE_MAX_COMMAND_INPUT_HINT_CHARS,
    );

    const entry: QoderAvailableCommandSummary = {
      name,
      ...(description !== undefined ? { description } : {}),
      ...(inputHint !== undefined ? { inputHint } : {}),
    };
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + (out.length > 0 ? 1 : 0);
    if (usedBytes + entryBytes > QODER_LIVE_MAX_AVAILABLE_COMMANDS_JSON_BYTES) break;

    seen.add(name);
    out.push(entry);
    usedBytes += entryBytes;
  }

  return out;
}

/** Strict fail-closed validator for `available_commands` OSC marker payloads
 *  crossing the runner -> worker boundary. Rejects malformed, control-char,
 *  oversized (> 256 commands or > 64 KiB JSON), or duplicate-name payloads. */
export function validateQoderAvailableCommandsPayload(
  raw: unknown,
): QoderAvailableCommandSummary[] | undefined {
  if (!Array.isArray(raw) || raw.length > QODER_LIVE_MAX_AVAILABLE_COMMANDS) return undefined;
  const out: QoderAvailableCommandSummary[] = [];
  const seen = new Set<string>();
  let usedBytes = 2; // "[]"

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const record = item as Record<string, unknown>;
    if (
      typeof record.name !== 'string'
      || record.name.length > QODER_LIVE_MAX_COMMAND_NAME_CHARS
      || /[\x00-\x1f\x7f-\x9f]/.test(record.name)
    ) {
      return undefined;
    }
    const name = record.name.trim();
    if (!name || seen.has(name)) return undefined;

    let description: string | undefined;
    if (record.description !== undefined) {
      if (
        typeof record.description !== 'string'
        || record.description.length > QODER_LIVE_MAX_COMMAND_DESCRIPTION_CHARS
        || /[\x00-\x1f\x7f-\x9f]/.test(record.description)
      ) {
        return undefined;
      }
      const trimmedDesc = record.description.trim();
      if (trimmedDesc) description = trimmedDesc;
    }

    let inputHint: string | undefined;
    if (record.inputHint !== undefined) {
      if (
        typeof record.inputHint !== 'string'
        || record.inputHint.length > QODER_LIVE_MAX_COMMAND_INPUT_HINT_CHARS
        || /[\x00-\x1f\x7f-\x9f]/.test(record.inputHint)
      ) {
        return undefined;
      }
      const trimmedHint = record.inputHint.trim();
      if (trimmedHint) inputHint = trimmedHint;
    }

    const entry: QoderAvailableCommandSummary = {
      name,
      ...(description !== undefined ? { description } : {}),
      ...(inputHint !== undefined ? { inputHint } : {}),
    };
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + (out.length > 0 ? 1 : 0);
    if (usedBytes + entryBytes > QODER_LIVE_MAX_AVAILABLE_COMMANDS_JSON_BYTES) return undefined;

    seen.add(name);
    out.push(entry);
    usedBytes += entryBytes;
  }

  return out;
}

export interface QoderLiveUsageState {
  nativeSessionId: string;
  measuredAtMs: number;
  contextUsage?: ObserveContext;
  credits?: number;
  costAmount?: number;
  costCurrency?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** Merge a live Qoder ACP `usage_update` into the session's live state.
 *  Preserves monotonic credits and prior context/cost fields when subsequent
 *  notifications omit them (never overwriting valid credits with undefined). */
export function mergeQoderLiveUsage(
  previous: QoderLiveUsageState | undefined,
  nativeSessionId: string,
  incoming: QoderAcpUsageUpdate,
  measuredAtMs = Date.now(),
): QoderLiveUsageState | undefined {
  if (!nativeSessionId) return previous;
  const normalized = compactQoderUsageUpdate(incoming);
  if (!normalized) return previous;

  const base = previous?.nativeSessionId === nativeSessionId ? previous : undefined;
  const timestamp = Number.isFinite(measuredAtMs) && measuredAtMs > 0 ? Math.round(measuredAtMs) : Date.now();

  let candidateContext: ObserveContext | undefined = base?.contextUsage;
  if (normalized.used !== undefined && normalized.size !== undefined) {
    if (normalized.size > 0) {
      const percentUsed = normalized.percentUsed
        ?? Math.min(100, roundPercent((normalized.used / normalized.size) * 100));
      candidateContext = {
        usedTokens: normalized.used,
        windowTokens: normalized.size,
        percentUsed,
        compactions: null,
        measuredAt: timestamp,
        source: 'qoder-acp',
      };
    } else if (normalized.used > 0 || normalized.percentUsed !== undefined) {
      // ACP v1 allows `size === 0` (unknown/zero window). Never divide by 0
      // and represent unknown window as `null` per ObserveContext contract.
      candidateContext = {
        usedTokens: normalized.used,
        windowTokens: null,
        ...(normalized.percentUsed !== undefined ? { percentUsed: normalized.percentUsed } : {}),
        compactions: null,
        measuredAt: timestamp,
        source: 'qoder-acp',
      };
    }
  } else if (normalized.percentUsed !== undefined) {
    candidateContext = {
      usedTokens: 0,
      windowTokens: null,
      percentUsed: normalized.percentUsed,
      compactions: null,
      measuredAt: timestamp,
      source: 'qoder-acp',
    };
  }
  const contextUsage = sanitizeSessionUsageContext(candidateContext);

  const prevCredits = sanitizeSessionUsageCredits(base?.credits);
  const nextCredits = sanitizeSessionUsageCredits(normalized.credits);
  const credits = prevCredits !== undefined && nextCredits !== undefined
    ? Math.max(prevCredits, nextCredits)
    : (nextCredits ?? prevCredits);

  let costAmount = base?.costAmount;
  let costCurrency = base?.costCurrency;
  if (normalized.costAmount !== undefined && normalized.costCurrency !== undefined) {
    if (base?.costCurrency === normalized.costCurrency && base.costAmount !== undefined) {
      costAmount = Math.max(base.costAmount, normalized.costAmount);
    } else {
      costAmount = normalized.costAmount;
    }
    costCurrency = normalized.costCurrency;
  }

  const maxInt = (a: number | undefined, b: number | undefined): number | undefined => {
    if (a !== undefined && b !== undefined) return Math.max(a, b);
    return b ?? a;
  };
  const inputTokens = maxInt(base?.inputTokens, normalized.inputTokens);
  const outputTokens = maxInt(base?.outputTokens, normalized.outputTokens);
  const cacheReadTokens = maxInt(base?.cacheReadTokens, normalized.cacheReadTokens);
  const cacheWriteTokens = maxInt(base?.cacheWriteTokens, normalized.cacheWriteTokens);

  if (
    contextUsage === undefined
    && credits === undefined
    && costAmount === undefined
    && inputTokens === undefined
    && outputTokens === undefined
    && cacheReadTokens === undefined
    && cacheWriteTokens === undefined
  ) {
    return base;
  }

  return {
    nativeSessionId,
    measuredAtMs: timestamp,
    ...(contextUsage !== undefined ? { contextUsage } : {}),
    ...(credits !== undefined ? { credits } : {}),
    ...(costAmount !== undefined && costCurrency !== undefined ? { costAmount, costCurrency } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

/** Merge live ACP usage onto a Dashboard SessionRow usage slice without
 *  clobbering fresher JSONL measurements or downgrading/clearing valid credits. */
export function mergeQoderLiveUsageWithRowUsage<
  T extends { contextUsage?: ObserveContext; credits?: number },
>(
  base: T,
  live: QoderLiveUsageState | undefined,
  cliSessionId: string | undefined,
): T {
  if (!live || !cliSessionId || live.nativeSessionId !== cliSessionId) return base;

  const baseCtx = sanitizeSessionUsageContext(base.contextUsage);
  const liveCtx = sanitizeSessionUsageContext(live.contextUsage);
  const contextUsage = liveCtx && (!baseCtx || liveCtx.measuredAt >= baseCtx.measuredAt)
    ? liveCtx
    : baseCtx;

  const baseCredits = sanitizeSessionUsageCredits(base.credits);
  const liveCredits = sanitizeSessionUsageCredits(live.credits);
  const credits = baseCredits !== undefined && liveCredits !== undefined
    ? Math.max(baseCredits, liveCredits)
    : (baseCredits ?? liveCredits);

  const next = { ...base };
  if (contextUsage !== undefined) next.contextUsage = contextUsage;
  else delete next.contextUsage;
  if (credits !== undefined) next.credits = credits;
  else delete next.credits;
  return next;
}

/** Merge live ACP usage onto a card-facing SessionUsageSnapshot while
 *  preserving JSONL monotonicity and valid credits. */
export function mergeQoderLiveUsageWithSnapshot(
  snapshot: SessionUsageSnapshot,
  live: QoderLiveUsageState | undefined,
  cliSessionId: string | undefined,
  snapshotMeasuredAtMs?: number,
): SessionUsageSnapshot {
  if (!live || !cliSessionId || live.nativeSessionId !== cliSessionId) return snapshot;

  const liveCtx = sanitizeSessionUsageContext(live.contextUsage);
  let context: SessionContextUsage | null = snapshot.context;
  if (
    liveCtx
    && (!snapshot.context || snapshotMeasuredAtMs === undefined || liveCtx.measuredAt >= snapshotMeasuredAtMs)
  ) {
    context = {
      usedTokens: liveCtx.usedTokens,
      ...(liveCtx.windowTokens !== null ? { windowTokens: liveCtx.windowTokens } : {}),
      ...(liveCtx.percentUsed !== undefined ? { percentUsed: liveCtx.percentUsed } : {}),
    };
  }

  const baseCredits = sanitizeSessionUsageCredits(snapshot.credits);
  const liveCredits = sanitizeSessionUsageCredits(live.credits);
  const credits = baseCredits !== undefined && liveCredits !== undefined
    ? Math.max(baseCredits, liveCredits)
    : (baseCredits ?? liveCredits);

  if (context === snapshot.context && credits === snapshot.credits) return snapshot;
  return {
    ...snapshot,
    context,
    ...(credits !== undefined ? { credits } : {}),
  };
}
