/**
 * Pure Dashboard SSE `session.update` usage patch builder & change-detection.
 *
 * Keeps status-edge and mid-turn SSE usage patches aligned with the full
 * SessionRow usage contract (`tokenUsage`, optional validated `contextUsage`,
 * optional validated positive finite `credits`), including explicit `null`
 * clearing markers whenever a previously-published `contextUsage` or `credits`
 * disappears after a session switch/reset.
 */
import type { ObserveContext } from '../services/session-observe.js';
import type { SessionTokenUsage } from './cost-calculator.js';

export interface SessionUsagePatchInput {
  tokenUsage?: SessionTokenUsage | null;
  contextUsage?: ObserveContext | null;
  credits?: number | null;
}

export interface SessionUsagePatch {
  tokenUsage: SessionTokenUsage | null;
  contextUsage?: ObserveContext | null;
  credits?: number | null;
}

export interface SessionUsageState {
  tokenUsage: SessionTokenUsage | null;
  contextUsage?: ObserveContext;
  credits?: number;
  signature: string;
}

function validPercentUsed(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : undefined;
}

export function sanitizeSessionUsageCredits(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

export function sanitizeSessionUsageContext(value: unknown): ObserveContext | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const usedTokens = raw.usedTokens;
  if (typeof usedTokens !== 'number' || !Number.isFinite(usedTokens) || usedTokens < 0) {
    return undefined;
  }
  const hasPositiveUsedTokens = usedTokens > 0;
  const percentUsed = validPercentUsed(raw.percentUsed);
  const ratioOnlyPercent = !hasPositiveUsedTokens && usedTokens === 0 ? percentUsed : undefined;
  if (!hasPositiveUsedTokens && ratioOnlyPercent === undefined) return undefined;

  const rawWindow = raw.windowTokens;
  const windowTokens = rawWindow === null
    ? null
    : typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0
      ? rawWindow
      : undefined;
  if (windowTokens === undefined) return undefined;

  const rawCompactions = raw.compactions;
  const compactions = rawCompactions === null
    ? null
    : typeof rawCompactions === 'number' && Number.isFinite(rawCompactions) && rawCompactions >= 0
      ? rawCompactions
      : undefined;
  if (compactions === undefined) return undefined;

  const measuredAt = raw.measuredAt;
  if (typeof measuredAt !== 'number' || !Number.isFinite(measuredAt)) return undefined;

  const source = raw.source;
  if (typeof source !== 'string' || !source) return undefined;

  return {
    usedTokens,
    windowTokens,
    ...(percentUsed !== undefined ? { percentUsed } : {}),
    compactions,
    measuredAt,
    source,
  };
}

function tokenUsageSignature(tokenUsage: SessionTokenUsage | null | undefined): unknown {
  if (!tokenUsage) return null;
  return [
    tokenUsage.in ?? null,
    tokenUsage.out ?? null,
    tokenUsage.inputTokens ?? null,
    tokenUsage.outputTokens ?? null,
    tokenUsage.cacheReadTokens ?? null,
    tokenUsage.cacheCreateTokens ?? null,
    tokenUsage.turns ?? null,
    tokenUsage.model ?? null,
  ];
}

/** Deterministic usage fingerprint for mid-turn SSE dedup.
 *  Deliberately ignores `contextUsage.measuredAt` so mtime-only re-reads without
 *  any change in tokens, context usage, or credits do not spam SSE frames. */
export function sessionUsageSignature(input: SessionUsagePatchInput): string {
  const contextUsage = sanitizeSessionUsageContext(input.contextUsage);
  const credits = sanitizeSessionUsageCredits(input.credits);
  return JSON.stringify([
    tokenUsageSignature(input.tokenUsage),
    contextUsage
      ? [
          contextUsage.usedTokens,
          contextUsage.windowTokens,
          contextUsage.percentUsed ?? null,
          contextUsage.compactions,
          contextUsage.source,
        ]
      : null,
    credits ?? null,
  ]);
}

const EMPTY_SESSION_USAGE_SIGNATURE = sessionUsageSignature({ tokenUsage: null });

export function buildSessionUsagePatch(
  input: SessionUsagePatchInput,
  opts?: { previous?: SessionUsageState | null },
): SessionUsagePatch {
  const tokenUsage = input.tokenUsage ?? null;
  const contextUsage = sanitizeSessionUsageContext(input.contextUsage);
  const credits = sanitizeSessionUsageCredits(input.credits);
  const clearContextUsage = contextUsage === undefined && opts?.previous?.contextUsage !== undefined;
  const clearCredits = credits === undefined && opts?.previous?.credits !== undefined;
  return {
    tokenUsage,
    ...(contextUsage !== undefined
      ? { contextUsage }
      : clearContextUsage
        ? { contextUsage: null }
        : {}),
    ...(credits !== undefined
      ? { credits }
      : clearCredits
        ? { credits: null }
        : {}),
  };
}

const publishedSessionUsage = new WeakMap<object, SessionUsageState>();

function toSessionUsageState(input: SessionUsagePatchInput): SessionUsageState {
  const contextUsage = sanitizeSessionUsageContext(input.contextUsage);
  const credits = sanitizeSessionUsageCredits(input.credits);
  return {
    tokenUsage: input.tokenUsage ?? null,
    ...(contextUsage !== undefined ? { contextUsage } : {}),
    ...(credits !== undefined ? { credits } : {}),
    signature: sessionUsageSignature(input),
  };
}

/** Record the usage already delivered by a full row (e.g. `session.spawned`)
 *  so later mid-turn refreshes dedup unchanged snapshots and clear stale fields. */
export function rememberSessionUsage(
  sessionKeyObj: object,
  input: SessionUsagePatchInput,
): SessionUsageState {
  const state = toSessionUsageState(input);
  publishedSessionUsage.set(sessionKeyObj, state);
  return state;
}

export function clearRememberedSessionUsage(sessionKeyObj: object): void {
  publishedSessionUsage.delete(sessionKeyObj);
}

/** Build a status-edge usage patch against the session's last published usage
 *  and update the baseline for subsequent mid-turn refreshes. */
export function buildSessionUsagePatchForSession(
  sessionKeyObj: object,
  input: SessionUsagePatchInput,
): SessionUsagePatch {
  const previous = publishedSessionUsage.get(sessionKeyObj) ?? null;
  const patch = buildSessionUsagePatch(input, { previous });
  publishedSessionUsage.set(sessionKeyObj, toSessionUsageState(input));
  return patch;
}

/** Build a mid-turn usage patch ONLY when tokens, contextUsage, or credits
 *  changed from the last published state (or from empty baseline). Returns
 *  `null` when unchanged so periodic ticks never spam duplicate SSE frames. */
export function buildChangedSessionUsagePatchForSession(
  sessionKeyObj: object,
  input: SessionUsagePatchInput,
): SessionUsagePatch | null {
  const previous = publishedSessionUsage.get(sessionKeyObj) ?? null;
  const next = toSessionUsageState(input);
  const prevSignature = previous?.signature ?? EMPTY_SESSION_USAGE_SIGNATURE;
  if (next.signature === prevSignature) return null;
  const patch = buildSessionUsagePatch(input, { previous });
  publishedSessionUsage.set(sessionKeyObj, next);
  return patch;
}

/** Project the last remembered usage onto an active bulk row without I/O.
 *  GET snapshots and SSE attach replays share this projection, so neither can
 *  erase live values merely because transcript scans were intentionally skipped.
 *  No remembered entry means the original empty bulk row (important after a
 *  daemon restart); an empty remembered entry explicitly stays empty too. */
export function projectRememberedSessionUsage<T extends SessionUsagePatchInput>(
  sessionKeyObj: object,
  row: T,
): T {
  const previous = publishedSessionUsage.get(sessionKeyObj);
  if (!previous) return row;
  const next = { ...row, tokenUsage: previous.tokenUsage };
  delete next.contextUsage;
  delete next.credits;
  if (previous.contextUsage !== undefined) next.contextUsage = previous.contextUsage;
  if (previous.credits !== undefined) next.credits = previous.credits;
  return next;
}
