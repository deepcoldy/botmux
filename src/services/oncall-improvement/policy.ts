import { isAbsolute, normalize } from 'node:path';
import { isValidTimeZone, zonedDateParts } from '../../utils/timezone.js';
import { DEFAULT_ONCALL_REVIEW_PROMPT, MAX_ONCALL_REVIEW_PROMPT_CHARS } from './review-prompt.js';
import { FOLLOW_SCOPES, normalizeOwnerGroupFollowConfig, type OwnerGroupFollowConfig } from '../owner-group-follow-policy.js';

import { normalizeSkillRegistries, type SkillRegistry } from './skill-source.js';

export type AnalyzerConfig = { kind: 'isolated-cli' } | {
  kind: 'openai-compatible';
  endpoint: string;
  model: string;
  apiKeyEnv?: string;
} | { kind: 'bot-cli'; scope: 'current-bot' } | { kind: 'unsupported' };

export function validatePlaybookSkillName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,47}$/.test(name);
}

export interface OncallSelfImprovementConfig {
  enabled: boolean;
  time: string;
  timezone: string;
  /**
   * Days of the week the scheduled run happens on (0 = Sunday ... 6 =
   * Saturday). Absent means every day. Each run reviews everything since the
   * previous scheduled time, so a weekly run covers the whole week.
   */
  weekdays?: number[];
  /** The owner's review instructions; absent means the built-in default. */
  reviewPrompt?: string;
  analyzer: AnalyzerConfig;
  teamRole: boolean;
  skillPaths: string[];
  playbookSkillName?: string;
  skillRegistries?: Record<string, SkillRegistry>;
  expansion?: { kind: 'all' } | { kind: 'follow' } | { kind: 'rules'; rules: OwnerGroupFollowConfig };
  /**
   * Opt-in dual-track routing (default off): when enabled and the bot has a
   * validated `compiledWiki.root`, factual findings are separated into
   * `wikiNotes` and written atomically to `inbox/` only after approval.
   */
  wikiInboxEnabled?: boolean;
}

/** Bot-owned history reads need the existing tenant scope, never owner OAuth. */
export const ONCALL_APP_SCOPES = ['im:message.group_msg'] as const;
/** Only expansion needs owner consent, and only to enumerate the owner's groups. */
export function requiredScopes(config: OncallSelfImprovementConfig): string[] {
  return config.expansion ? ['im:chat:read', 'offline_access'] : [];
}

/** Consent can cover both enabled features. Running a review never requires invitation rights. */
export function authorizationScopes(config: OncallSelfImprovementConfig, follow?: OwnerGroupFollowConfig): string[] {
  return [...new Set([...requiredScopes(config), ...(follow?.enabled ? FOLLOW_SCOPES : [])])];
}

function record(raw: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !keys.includes(key))) {
    throw new Error('invalid_oncall_improvement_config');
  }
  return raw as Record<string, unknown>;
}

/** Trimmed custom instructions; blank or the default text is stored as absent. */
function normalizeReviewPrompt(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length > MAX_ONCALL_REVIEW_PROMPT_CHARS) throw new Error('invalid_oncall_improvement_config');
  const text = raw.trim();
  return text && text !== DEFAULT_ONCALL_REVIEW_PROMPT ? text : undefined;
}

/** Sorted, unique weekdays; every day is stored as absent so both spellings mean the same config. */
function normalizeWeekdays(raw: unknown): number[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.length || raw.some(day => !Number.isInteger(day) || day < 0 || day > 6)) {
    throw new Error('invalid_oncall_improvement_config');
  }
  const days = [...new Set(raw as number[])].sort((a, b) => a - b);
  return days.length === 7 ? undefined : days;
}

export function normalizeOncallSelfImprovementConfig(raw: unknown): OncallSelfImprovementConfig | undefined {
  if (raw == null) return undefined;
  const value = record(raw, ['enabled', 'time', 'timezone', 'weekdays', 'reviewPrompt', 'analyzer', 'teamRole', 'skillPaths', 'playbookSkillName', 'expansion', 'skillRegistries', 'wikiInboxEnabled']);
  const skillRegistries = normalizeSkillRegistries(value.skillRegistries);
  const weekdays = normalizeWeekdays(value.weekdays);
  const reviewPrompt = normalizeReviewPrompt(value.reviewPrompt);
  const { enabled, time, timezone, teamRole, skillPaths, playbookSkillName } = value;
  const wikiInboxEnabled = Object.hasOwn(value, 'wikiInboxEnabled') ? value.wikiInboxEnabled : undefined;
  if (typeof enabled !== 'boolean' || typeof teamRole !== 'boolean'
    || (wikiInboxEnabled !== undefined && typeof wikiInboxEnabled !== 'boolean')
    || typeof time !== 'string' || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(time)
    || typeof timezone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+\-/]{0,79}$/.test(timezone)
    || !isValidTimeZone(timezone) || !Array.isArray(skillPaths) || skillPaths.length > 12) {
    throw new Error('invalid_oncall_improvement_config');
  }
  const paths = [...new Set(skillPaths.map(rawPath => {
    if (typeof rawPath !== 'string' || rawPath.length > 4096 || !isAbsolute(rawPath)
      || rawPath.includes('\0') || normalize(rawPath) !== rawPath || !rawPath.endsWith('/SKILL.md')) {
      throw new Error('invalid_skill_path');
    }
    return rawPath;
  }))].sort();
  if (playbookSkillName !== undefined && (typeof playbookSkillName !== 'string' || !validatePlaybookSkillName(playbookSkillName))) {
    throw new Error('invalid_playbook_skill_name');
  }
  if (enabled && !teamRole && !paths.length && !playbookSkillName) throw new Error('target_required');

  const rawAnalyzer = value.analyzer ?? { kind: 'isolated-cli' };
  // The preview could route through another Bot or a host-wide CLI selection.
  // Only an explicit opt-in to the current Bot enables the isolated successor.
  const requestedBotCli = typeof rawAnalyzer === 'object' && !Array.isArray(rawAnalyzer)
    && (rawAnalyzer as Record<string, unknown>).kind === 'bot-cli';
  const a = requestedBotCli ? rawAnalyzer as Record<string, unknown>
    : record(rawAnalyzer, ['kind', 'endpoint', 'model', 'apiKeyEnv']);
  let analyzer: AnalyzerConfig;
  if (requestedBotCli) {
    analyzer = a.scope === 'current-bot' && Object.keys(a).every(key => key === 'kind' || key === 'scope')
      ? { kind: 'bot-cli', scope: 'current-bot' } : { kind: 'unsupported' };
  } else if ((a.kind === 'isolated-cli' || a.kind === 'unsupported') && Object.keys(a).length === 1) {
    analyzer = { kind: a.kind };
  } else if (a.kind === 'openai-compatible' && typeof a.endpoint === 'string' && a.endpoint.length <= 2048
    && typeof a.model === 'string' && a.model.trim().length > 0 && a.model.length <= 150
    && (a.apiKeyEnv === undefined || (typeof a.apiKeyEnv === 'string' && /^BOTMUX_ONCALL_MODEL_[A-Z0-9_]+$/.test(a.apiKeyEnv)))) {
    const url = new URL(a.endpoint);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
      || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/chat/completions')) {
      throw new Error('invalid_analyzer_endpoint');
    }
    analyzer = { kind: 'openai-compatible', endpoint: url.href, model: a.model.trim(),
      ...(typeof a.apiKeyEnv === 'string' ? { apiKeyEnv: a.apiKeyEnv } : {}) };
  } else {
    throw new Error('invalid_analyzer');
  }
  let expansion: OncallSelfImprovementConfig['expansion'];
  if (value.expansion !== undefined) {
    const e = record(value.expansion, ['kind', 'rules']);
    if ((e.kind === 'follow' || e.kind === 'all') && e.rules === undefined) expansion = { kind: e.kind };
    else if (e.kind === 'rules') {
      const rules = normalizeOwnerGroupFollowConfig(e.rules);
      if (!rules?.includeRules?.length) throw new Error('expansion_include_required');
      expansion = { kind: 'rules', rules };
    } else throw new Error('invalid_expansion');
  }
  return { enabled, time, timezone, ...(weekdays ? { weekdays } : {}), ...(reviewPrompt ? { reviewPrompt } : {}), analyzer, teamRole, skillPaths: paths, ...(skillRegistries ? { skillRegistries } : {}), ...(playbookSkillName ? { playbookSkillName } : {}), ...(expansion ? { expansion } : {}), ...(wikiInboxEnabled === true ? { wikiInboxEnabled: true } : {}) };
}

const minute = 60_000;
const day = 24 * 60 * minute;
const formatters = new Map<string, Intl.DateTimeFormat>();

function wallTime(timezone: string, instant: number): number {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    if (formatters.size >= 40) formatters.clear();
    formatter = new Intl.DateTimeFormat('en', { timeZone: timezone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    formatters.set(timezone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(p => [p.type, Number(p.value)]));
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!);
}

function instantForWall(timezone: string, target: number): number | undefined {
  const offsets = new Set([-day, 0, day].map(delta => wallTime(timezone, target + delta) - (target + delta)));
  const candidates = [...offsets].map(offset => target - offset).sort((a, b) => a - b);
  const exact = candidates.find(candidate => wallTime(timezone, candidate) === target);
  if (exact !== undefined) return exact;
  const end = (Math.floor(target / day) + 1) * day;
  for (let candidate = candidates[0]!; candidate <= candidates.at(-1)!; candidate += minute) {
    const wall = wallTime(timezone, candidate);
    if (wall >= target && wall < end) return candidate;
  }
  return undefined;
}

export interface ImprovementWindow { date: string; startAt: number; dueAt?: number; nextAt: number }

export function improvementWindow(
  config: Pick<OncallSelfImprovementConfig, 'timezone' | 'time' | 'weekdays'>, now: number,
): ImprovementWindow {
  const { timezone, time } = config;
  const scheduled = (wallMidnight: number) => !config.weekdays || config.weekdays.includes(new Date(wallMidnight).getUTCDay());
  const { year, month, day: date } = zonedDateParts(timezone, now);
  const localMidnight = Date.UTC(year, month - 1, date);
  const [hour, min] = time.split(':').map(Number);
  const target = localMidnight + (hour! * 60 + min!) * minute;
  // No scheduled run today: dueAt stays undefined, so only a manual run fires.
  const dueAt = scheduled(localMidnight) ? instantForWall(timezone, target) : undefined;
  let nextAt = dueAt;
  for (let offset = 1; nextAt === undefined || nextAt <= now; offset++) {
    nextAt = scheduled(localMidnight + offset * day) ? instantForWall(timezone, target + offset * day) : undefined;
  }
  let startAt: number | undefined;
  for (let offset = 1; startAt === undefined; offset++) {
    if (scheduled(localMidnight - offset * day)) startAt = instantForWall(timezone, target - offset * day);
  }
  return { date: new Date(localMidnight).toISOString().slice(0, 10),
    startAt, dueAt, nextAt };
}
