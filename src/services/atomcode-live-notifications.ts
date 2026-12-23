/**
 * Pure normalization and merge helpers for live AtomCode ACP notifications
 * (`usage_update` and `session_info_update`) flowing from atomcode-runner ->
 * worker -> worker-pool/dashboard.
 */
import type { ObserveContext } from './session-observe.js';
import type {
  AtomcodeAcpSessionInfo,
  AtomcodeAcpUsageUpdate,
} from './atomcode-acp.js';
import type { SessionContextUsage, SessionUsageSnapshot } from '../core/cost-calculator.js';
import {
  sanitizeSessionUsageContext,
  sanitizeSessionUsageCredits,
} from '../core/dashboard-usage-patch.js';

export const ATOMCODE_LIVE_MAX_SESSION_TITLE_CHARS = 512;
export const ATOMCODE_LIVE_MAX_SESSION_UPDATED_AT_CHARS = 128;
export const ATOMCODE_LIVE_MAX_COST_CURRENCY_CHARS = 16;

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

/** Validate and compact an AtomCode ACP `usage_update` payload for marker/IPC transport. */
export function compactAtomcodeUsageUpdate(usage: AtomcodeAcpUsageUpdate | undefined): AtomcodeAcpUsageUpdate | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const out: AtomcodeAcpUsageUpdate = {};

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
    const currency = sanitizeSingleLine(usage.costCurrency, ATOMCODE_LIVE_MAX_COST_CURRENCY_CHARS);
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

/** Validate and compact an AtomCode ACP `session_info_update` patch, preserving
 *  explicit ACP v1 `null` clear markers while dropping malformed values. */
export function compactAtomcodeSessionInfo(info: AtomcodeAcpSessionInfo | undefined): AtomcodeAcpSessionInfo | undefined {
  if (!info || typeof info !== 'object') return undefined;
  const out: AtomcodeAcpSessionInfo = {};

  if (Object.hasOwn(info, 'title')) {
    if (info.title === null) {
      out.title = null;
    } else {
      const title = sanitizeSingleLine(info.title, ATOMCODE_LIVE_MAX_SESSION_TITLE_CHARS);
      if (title !== undefined) out.title = title;
    }
  }

  if (Object.hasOwn(info, 'updatedAt')) {
    if (info.updatedAt === null) {
      out.updatedAt = null;
    } else {
      const updatedAt = sanitizeSingleLine(info.updatedAt, ATOMCODE_LIVE_MAX_SESSION_UPDATED_AT_CHARS);
      if (updatedAt !== undefined) out.updatedAt = updatedAt;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export interface AtomcodeLiveUsageState {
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

/** Merge a live AtomCode ACP `usage_update` into the session's live state.
 *  Preserves monotonic credits and prior context/cost fields when subsequent
 *  notifications omit them (never overwriting valid credits with undefined). */
export function mergeAtomcodeLiveUsage(
  previous: AtomcodeLiveUsageState | undefined,
  nativeSessionId: string,
  incoming: AtomcodeAcpUsageUpdate,
  measuredAtMs = Date.now(),
): AtomcodeLiveUsageState | undefined {
  if (!nativeSessionId) return previous;
  const normalized = compactAtomcodeUsageUpdate(incoming);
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
        source: 'atomcode-acp',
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
        source: 'atomcode-acp',
      };
    }
  } else if (normalized.percentUsed !== undefined) {
    candidateContext = {
      usedTokens: 0,
      windowTokens: null,
      percentUsed: normalized.percentUsed,
      compactions: null,
      measuredAt: timestamp,
      source: 'atomcode-acp',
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
 *  clobbering fresher `.index` measurements or downgrading/clearing valid credits. */
export function mergeAtomcodeLiveUsageWithRowUsage<
  T extends { contextUsage?: ObserveContext; credits?: number },
>(
  base: T,
  live: AtomcodeLiveUsageState | undefined,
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
 *  preserving `.index` monotonicity and valid credits. */
export function mergeAtomcodeLiveUsageWithSnapshot(
  snapshot: SessionUsageSnapshot,
  live: AtomcodeLiveUsageState | undefined,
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
