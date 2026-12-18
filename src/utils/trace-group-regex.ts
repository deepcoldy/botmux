import type { BotDefaultOncall } from '../bot-registry.js';
import { isSafeRegex } from '../services/owner-group-follow-policy.js';
import { BoundedMap } from './bounded-map.js';

export const DEFAULT_TRACE_GROUP_NAME_REGEX = 'oncall|p0|p1|告警|报警|值班|故障|应急|incident';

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
export function normalizeTraceGroupSettings(settings?: BotDefaultOncall) {
  const pattern = settings?.traceGroupNameRegex;
  const enabled = settings?.traceGroupNameRegexEnabled;
  return {
    ...(validateTraceGroupNameRegex(pattern) ? { traceGroupNameRegex: pattern.trim() } : {}),
    ...(typeof enabled === 'boolean' ? { traceGroupNameRegexEnabled: enabled } : {}),
  };
}

export function matchesTraceGroupNameRegex(pattern: unknown, name: string | undefined): boolean {
  const groupName = name?.trim();
  return !!groupName && checkedRegex(pattern)?.test(groupName) === true;
}

export function hasTraceRecordingConfigured(
  settings: BotDefaultOncall | undefined,
): settings is BotDefaultOncall & { traceDir: string } {
  return !!settings?.traceDir?.trim() && (settings.enabled === true ||
    (settings.traceGroupNameRegexEnabled === true && validateTraceGroupNameRegex(settings.traceGroupNameRegex)));
}
