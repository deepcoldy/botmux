import type { BotDefaultOncall } from '../bot-registry.js';
import { isSafeRegex } from '../services/owner-group-follow-policy.js';
import { BoundedMap } from './bounded-map.js';

export const DEFAULT_TRACE_GROUP_NAME_REGEX = 'oncall|p0|p1|告警|报警|值班|故障|应急|incident';
export const TRACE_SCOPES = ['oncall_only', 'group_regex', 'all_chats'] as const;
export type TraceScope = (typeof TRACE_SCOPES)[number];
export type TraceMode = 'oncall' | 'general';
export type TraceDisplayMode = TraceMode | 'unknown';
export type TraceScopeDiagnostic = 'invalid_trace_scope' | 'invalid_trace_include_private';

export function isTraceScope(value: unknown): value is TraceScope {
  return value === 'oncall_only' || value === 'group_regex' || value === 'all_chats';
}

export function isTraceDisplayMode(value: unknown): value is TraceDisplayMode {
  return value === 'oncall' || value === 'general' || value === 'unknown';
}

export function hasInvalidTraceScope(
  settings?: Pick<BotDefaultOncall, 'traceScope' | 'traceScopeInvalid' | 'traceIncludePrivate'>,
): boolean {
  return settings?.traceScopeInvalid === true
    || (settings?.traceScope !== undefined && !isTraceScope(settings.traceScope))
    || (settings?.traceIncludePrivate !== undefined && typeof settings.traceIncludePrivate !== 'boolean');
}

export interface TraceScopeInspection {
  scope: TraceScope;
  valid: boolean;
  invalidRaw?: unknown;
  diagnostic?: TraceScopeDiagnostic;
}

export function inspectTraceScope(
  settings?: Pick<BotDefaultOncall, 'traceScope' | 'traceScopeInvalid' | 'traceGroupNameRegexEnabled' | 'traceIncludePrivate'>,
): TraceScopeInspection {
  if (settings?.traceScopeInvalid === true) {
    return { scope: 'oncall_only', valid: false, diagnostic: 'invalid_trace_scope' };
  }
  if (settings?.traceIncludePrivate !== undefined && typeof settings.traceIncludePrivate !== 'boolean') {
    return { scope: 'oncall_only', valid: false, invalidRaw: settings.traceIncludePrivate, diagnostic: 'invalid_trace_include_private' };
  }
  if (settings?.traceScope !== undefined) {
    if (isTraceScope(settings.traceScope)) return { scope: settings.traceScope, valid: true };
    return {
      scope: 'oncall_only',
      valid: false,
      invalidRaw: settings.traceScope,
      diagnostic: 'invalid_trace_scope',
    };
  }
  if (settings?.traceGroupNameRegexEnabled === true) return { scope: 'group_regex', valid: true };
  return { scope: 'oncall_only', valid: true };
}

export function resolveEffectiveTraceScope(
  settings?: Pick<BotDefaultOncall, 'traceScope' | 'traceScopeInvalid' | 'traceGroupNameRegexEnabled' | 'traceIncludePrivate'>,
): TraceScope {
  return inspectTraceScope(settings).scope;
}

export function hasConflictingTraceScope(
  traceScope: unknown,
  traceGroupNameRegexEnabled: unknown,
): boolean {
  return traceScope !== undefined
    && isTraceScope(traceScope)
    && typeof traceGroupNameRegexEnabled === 'boolean'
    && traceGroupNameRegexEnabled !== (traceScope === 'group_regex');
}

// Eligibility is rechecked on each write. Cache both accepted and rejected
// patterns, keyed by value so a settings change takes effect immediately.
const patterns = new BoundedMap<string, RegExp | null>(128);

function checkedRegex(raw: unknown): RegExp | null {
  const pattern = typeof raw === 'string' ? raw.trim() : '';
  if (!pattern || pattern.length > 256) return null;
  const cached = patterns.get(pattern);
  if (cached !== undefined) return cached;
  let regex: RegExp | null = null;
  try {
    if (isSafeRegex(pattern)) regex = new RegExp(pattern, 'i');
  } catch { /* Invalid hand-edited configurations never match. */ }
  patterns.set(pattern, regex);
  return regex;
}

export function validateTraceGroupNameRegex(pattern: unknown): pattern is string {
  return checkedRegex(pattern) !== null;
}

// Preserve explicit false across reloads and changes of working directory mode.
// When an explicit traceScope is invalid, fail closed without falling back to
// legacy traceGroupNameRegexEnabled or traceIncludePrivate.
export function normalizeTraceGroupSettings(
  settings?: BotDefaultOncall,
  onInvalid?: (diagnostic: TraceScopeDiagnostic, rawValue: unknown) => void,
) {
  const pattern = settings?.traceGroupNameRegex;
  const enabled = settings?.traceGroupNameRegexEnabled;
  const scope = settings?.traceScope;
  const includePrivate = settings?.traceIncludePrivate;
  const scopeInvalid = hasInvalidTraceScope(settings);
  if (scopeInvalid) {
    if (scope !== undefined && !isTraceScope(scope)) onInvalid?.('invalid_trace_scope', scope);
    if (includePrivate !== undefined && typeof includePrivate !== 'boolean') {
      onInvalid?.('invalid_trace_include_private', includePrivate);
    }
    return {
      ...(validateTraceGroupNameRegex(pattern) ? { traceGroupNameRegex: pattern.trim() } : {}),
      traceScopeInvalid: true as const,
    };
  }
  return {
    ...(validateTraceGroupNameRegex(pattern) ? { traceGroupNameRegex: pattern.trim() } : {}),
    ...(typeof enabled === 'boolean' ? { traceGroupNameRegexEnabled: enabled } : {}),
    ...(isTraceScope(scope) ? { traceScope: scope } : {}),
    ...(typeof includePrivate === 'boolean' ? { traceIncludePrivate: includePrivate } : {}),
  };
}

export interface TraceScopeWritePatch {
  traceScope?: unknown;
  traceIncludePrivate?: unknown;
  traceGroupNameRegex?: unknown;
  traceGroupNameRegexEnabled?: unknown;
  requireRegexIfGroupScope: boolean;
  rejectUnrepairedInvalidPrior?: boolean;
}

export function validateTraceScopePatchTypes(
  patch: Pick<TraceScopeWritePatch, 'traceScope' | 'traceIncludePrivate' | 'traceGroupNameRegex' | 'traceGroupNameRegexEnabled'>,
): string | undefined {
  if (patch.traceScope !== undefined && !isTraceScope(patch.traceScope)) return 'invalid_trace_scope';
  if (patch.traceIncludePrivate !== undefined && typeof patch.traceIncludePrivate !== 'boolean') {
    return 'invalid_trace_include_private';
  }
  if (patch.traceGroupNameRegexEnabled !== undefined && typeof patch.traceGroupNameRegexEnabled !== 'boolean') {
    return 'invalid_trace_group_regex';
  }
  if (patch.traceGroupNameRegex !== undefined && typeof patch.traceGroupNameRegex !== 'string') {
    return 'invalid_trace_group_regex';
  }
  if (hasConflictingTraceScope(patch.traceScope, patch.traceGroupNameRegexEnabled)) {
    return 'conflicting_trace_scope';
  }
  return undefined;
}

export function applyTraceScopePatch(
  next: BotDefaultOncall,
  prior: BotDefaultOncall | undefined,
  patch: TraceScopeWritePatch,
): { ok: true } | { ok: false; error: string } {
  const typeError = validateTraceScopePatchTypes(patch);
  if (typeError) return { ok: false, error: typeError };
  const priorInvalid = hasInvalidTraceScope(prior);

  if (patch.traceScope !== undefined && isTraceScope(patch.traceScope)) {
    next.traceScope = patch.traceScope;
    next.traceGroupNameRegexEnabled = patch.traceScope === 'group_regex';
    if (priorInvalid && typeof patch.traceIncludePrivate !== 'boolean') delete next.traceIncludePrivate;
    delete next.traceScopeInvalid;
  } else if (typeof patch.traceGroupNameRegexEnabled === 'boolean') {
    next.traceGroupNameRegexEnabled = patch.traceGroupNameRegexEnabled;
    if (prior?.traceScope !== undefined && isTraceScope(prior.traceScope)) {
      // Legacy callers toggle only the regex switch; never leave all_chats silently active.
      next.traceScope = patch.traceGroupNameRegexEnabled ? 'group_regex' : 'oncall_only';
    } else if (priorInvalid) {
      delete next.traceScope;
    }
    // Legacy clients cannot see or edit this field. A scope write must not
    // silently preserve private capture that the client cannot disable.
    delete next.traceIncludePrivate;
    delete next.traceScopeInvalid;
  } else if (priorInvalid) {
    if (patch.rejectUnrepairedInvalidPrior) return { ok: false, error: 'invalid_trace_scope' };
    delete next.traceScope;
    delete next.traceGroupNameRegexEnabled;
    delete next.traceIncludePrivate;
    next.traceScopeInvalid = true;
  }

  if (typeof patch.traceIncludePrivate === 'boolean') {
    next.traceIncludePrivate = patch.traceIncludePrivate;
  }

  if (typeof patch.traceGroupNameRegex === 'string') {
    const pattern = patch.traceGroupNameRegex.trim();
    if (pattern && !validateTraceGroupNameRegex(pattern)) return { ok: false, error: 'invalid_trace_group_regex' };
    if (pattern) next.traceGroupNameRegex = pattern;
    else delete next.traceGroupNameRegex;
  }

  if (
    resolveEffectiveTraceScope(next) === 'group_regex'
    && (patch.requireRegexIfGroupScope || patch.traceScope === 'group_regex' || patch.traceGroupNameRegex !== undefined)
    && !validateTraceGroupNameRegex(next.traceGroupNameRegex)
  ) {
    return { ok: false, error: 'invalid_trace_group_regex' };
  }
  return { ok: true };
}

export function matchesTraceGroupNameRegex(pattern: unknown, name: string | undefined): boolean {
  const groupName = name?.trim();
  return !!groupName && checkedRegex(pattern)?.test(groupName) === true;
}

export function needsGroupNameForTraceScope(
  settings: Pick<BotDefaultOncall, 'traceScope' | 'traceScopeInvalid' | 'traceGroupNameRegexEnabled' | 'traceGroupNameRegex'> | undefined,
): boolean {
  return resolveEffectiveTraceScope(settings) === 'group_regex'
    && validateTraceGroupNameRegex(settings?.traceGroupNameRegex);
}

export function hasTraceRecordingConfigured(
  settings: BotDefaultOncall | undefined,
): settings is BotDefaultOncall & { traceDir: string } {
  if (!settings?.traceDir?.trim()) return false;
  if (settings.enabled === true) return true;
  const scope = resolveEffectiveTraceScope(settings);
  if (scope === 'all_chats') return true;
  if (scope === 'group_regex') {
    return validateTraceGroupNameRegex(settings.traceGroupNameRegex);
  }
  return false;
}

export interface StoredTraceModeInput {
  traceMode?: unknown;
  /** Legacy persisted mode field, consulted after traceMode. */
  mode?: unknown;
  chatType?: unknown;
  scope?: unknown;
  isBoundOncallChat?: boolean;
  hasExplicitOncallMarker?: boolean;
}

export function hasExplicitOncallMetaMarker(meta: Record<string, unknown> | undefined): boolean {
  if (!meta) return false;
  return meta.oncallBound === true || meta.traceSource === 'oncall' || meta.isOncall === true;
}

/**
 * Single resolver for the mode of a persisted trace meta, shared by the
 * Dashboard/CLI stored view and the trace.settled observation. Precedence:
 * explicit `traceMode`, then legacy `mode`, then structural fallback
 * (p2p / current oncall binding / persisted oncall marker). An explicit value
 * that is present but invalid pins the result to 'unknown' instead of being
 * overridden by the chat's current binding, so the two surfaces never disagree
 * about the same historical record.
 */
export function resolveStoredTraceMode(input: StoredTraceModeInput): TraceDisplayMode {
  for (const candidate of [input.traceMode, input.mode]) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate !== 'string') return 'unknown';
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (trimmed === 'oncall' || trimmed === 'general' || trimmed === 'unknown') return trimmed;
    return 'unknown';
  }
  if (input.chatType === 'p2p' || input.scope === 'p2p') return 'general';
  if (input.isBoundOncallChat === true || input.hasExplicitOncallMarker === true) return 'oncall';
  return 'unknown';
}
