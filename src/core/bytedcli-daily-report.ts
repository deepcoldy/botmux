import { createHash } from 'node:crypto';
import type { BytedcliInvocationView } from './bytedcli-invocation-audit.js';
import type { BytedcliCommandRegistry } from './bytedcli-config-types.js';
import { bytedcliRegistryCatalog } from './bytedcli-command-registry.js';
import { withBytedcliRegistrySync } from './bytedcli-registry-context.js';
import { resolveBytedcliOperationRule, type BytedcliOperationPolicy } from './bytedcli-operation-policy-config.js';
import { bytedcliCustomCommandMatches } from './bytedcli-custom-commands.js';
import { bytedcliCommandFlagArity, type BytedcliCustomCommandRule } from './bytedcli-command-declaration.js';
import { bytedcliAuditCommand } from './bytedcli-audit-command.js';
import { maskCredentialShapes } from './stuck-page-catalog.js';
import { redactJwtRuns } from './credential-shapes.js';
import { latestReportCronSlot, normalizeReportPeriod, normalizeReportRanges, reportCron, reportRangeContains, reportLocalDate,
  type BytedcliReportPeriod, type BytedcliReportRange } from './bytedcli-report-period.js';
import { bytedcliReportResult, matchesBytedcliReportFilters, normalizeBytedcliReportFilters, type BytedcliReportFilters } from './bytedcli-report-filters.js';

export const dailyDigest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
export interface BytedcliDailySettings {
  enabled: boolean;
  ownerUnionId: string;
  cron: string;
  period: BytedcliReportPeriod;
  timezone: string;
  allowWrite: boolean;
  allowUnknown: boolean;
  filters?: BytedcliReportFilters;
}
export const DEFAULT_BYTEDCLI_DAILY_SETTINGS: BytedcliDailySettings = {
  enabled: false, ownerUnionId: '', cron: '0 9 * * *', period: { kind: 'recent-days', days: 1 }, timezone: 'Asia/Shanghai', allowWrite: false, allowUnknown: false,
};
export function normalizeBytedcliDailySettings(raw: unknown): BytedcliDailySettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_daily_settings');
  const v = raw as Record<string, unknown>;
  const legacy = !Object.hasOwn(v, 'cron') && !Object.hasOwn(v, 'period');
  if (Object.keys(v).some(key => key !== 'filters' && !Object.hasOwn(DEFAULT_BYTEDCLI_DAILY_SETTINGS, key) && !(legacy && key === 'time'))
    || ['enabled', 'allowWrite', 'allowUnknown'].some(key => typeof v[key] !== 'boolean')
    || typeof v.ownerUnionId !== 'string' || v.ownerUnionId !== '' && !/^on_[A-Za-z0-9_-]{1,128}$/.test(v.ownerUnionId)
    || v.enabled && !v.ownerUnionId || legacy && (typeof v.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v.time))
    || typeof v.timezone !== 'string' || v.timezone.length > 64) throw new Error('invalid_daily_settings');
  try { new Intl.DateTimeFormat('en', { timeZone: v.timezone }).format(); } catch { throw new Error('invalid_daily_settings'); }
  const cron = legacy ? `${Number((v.time as string).slice(3))} ${Number((v.time as string).slice(0, 2))} * * *` : v.cron;
  const period = legacy ? { kind: 'recent-days' as const, days: 1 } : normalizeReportPeriod(v.period);
  return { enabled: v.enabled as boolean, ownerUnionId: v.ownerUnionId, cron: reportCron(cron, v.timezone).expression, period, timezone: v.timezone,
    allowWrite: v.allowWrite as boolean, allowUnknown: v.allowUnknown as boolean,
    ...(v.filters !== undefined ? { filters: normalizeBytedcliReportFilters(v.filters) } : {}) };
}
export function dailyLocalDate(at: number | string, timezone: string): string {
  return reportLocalDate(at, timezone);
}
export function dailyPreviousDate(date: string): string {
  return new Date(Date.parse(date + 'T12:00:00Z') - 86_400_000).toISOString().slice(0, 10);
}
export function dailyDueDate(now: number, settings: BytedcliDailySettings): string | undefined {
  const slot = latestReportCronSlot(settings.cron, settings.timezone, now);
  return slot !== undefined && dailyLocalDate(slot, settings.timezone) === dailyLocalDate(now, settings.timezone)
    ? dailyPreviousDate(dailyLocalDate(slot, settings.timezone)) : undefined;
}
export function safeDailyText(text: string, max = 300): string {
  return maskCredentialShapes(redactJwtRuns(text)).replace(/\bBearer\s+\S+/gi, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
}
export type DailyFailureCategory = 'personal_auth' | 'declaration' | 'permission' | 'parameters' | 'transient' | 'blocked' | 'unknown';
export function dailyFailureCategory(row: BytedcliInvocationView): DailyFailureCategory {
  const code = row.failureCode ?? row.errorCode;
  if (['actor_required', 'actor_auth_required', 'actor_identity_unverified', 'personal_auth_control_required'].includes(code ?? '')) return 'personal_auth';
  if (code === 'unsupported_operation') return 'declaration';
  if (code === 'invalid_request' || code === 'input_limit') return 'parameters';
  if (['operation_disabled', 'operation_policy_invalid', 'unsupported_cli_version', 'policy_changed', 'broker_containment_unavailable',
    'broker_disabled', 'execution_unverified', 'execution_stale', 'authorization_revoked'].includes(code ?? '')) return 'blocked';
  if (code === 'permission_denied' || row.upstream?.httpStatus === 403) return 'permission';
  if (['busy', 'timeout', 'cancelled', 'executor_unavailable'].includes(code ?? '') || (row.upstream?.httpStatus ?? 0) >= 500
    || row.upstream?.httpStatus === 429) return 'transient';
  return 'unknown';
}
export interface DailyPolicySnapshot {
  revision: string;
  registry: BytedcliCommandRegistry;
  globalPolicy?: BytedcliOperationPolicy;
  botPolicy?: BytedcliOperationPolicy;
  mixed: boolean;
}
export interface DailyCommandChange {
  operationId?: string;
  declaration?: BytedcliCustomCommandRule;
}
export interface DailyInvocation {
  id: string; requestId: string; sessionId: string; turnId?: string; at: string;
  command: readonly string[]; scenario: string; source?: string;
  identity: string; mode: string; errorCode?: string; exitCode?: number;
  result?: 'success' | 'failure' | 'unknown';
  upstream?: BytedcliInvocationView['upstream'];
}
export interface DailyReportItem {
  id: string; path: readonly string[]; operationId?: string; effect: 'read' | 'write' | 'unknown';
  category: DailyFailureCategory; identity: string; count: number; sessions: number;
  result?: 'success' | 'failure' | 'unknown';
  change?: DailyCommandChange; blockedReason?: string; invocations: DailyInvocation[];
}
export interface BytedcliDailyReport {
  id: string; botAppId: string; date: string; timezone: string; ownerUnionId: string;
  settingsRevision: string; configRevision: string; nonce: string; revision: string;
  generatedAt: number; failures: number; unknown: number; successes: number;
  items: DailyReportItem[];
  ranges?: BytedcliReportRange[];
  scheduledAt?: number;
  deliveryMode?: 'single-card';
  filters?: BytedcliReportFilters;
}
export function dailyReportRanges(report: Pick<BytedcliDailyReport, 'date' | 'ranges'>): BytedcliReportRange[] {
  return report.ranges ?? [{ start: report.date, end: report.date }];
}
export function dailyReportId(bot: string, ranges: readonly BytedcliReportRange[], timezone: string, filters?: BytedcliReportFilters): string {
  if (filters !== undefined) return dailyDigest([bot, ranges, timezone, normalizeBytedcliReportFilters(filters)]);
  return dailyDigest(ranges.length === 1 && ranges[0].start === ranges[0].end
    ? [bot, ranges[0].end, timezone] : [bot, ranges, timezone]);
}
export function dailyCommandCandidate(row: BytedcliInvocationView, botAppId: string,
  snapshot: DailyPolicySnapshot, settings: BytedcliDailySettings): Pick<DailyReportItem, 'path' | 'operationId' | 'effect' | 'change' | 'blockedReason'> {
  return withBytedcliRegistrySync(snapshot.registry, () => {
    const entry = bytedcliRegistryCatalog(snapshot.registry).find(c => c.id === row.operationId && c.source !== 'custom');
    const declarations = snapshot.botPolicy?.customCommands ?? [];
    const matchedBot = declarations.filter(d => bytedcliCustomCommandMatches(d.path, row.command, bytedcliCommandFlagArity(d)));
    const declaration = [...matchedBot].sort((a, b) => b.path.length - a.path.length)[0];
    const path = entry?.path ?? declaration?.path ?? [];
    const prefix = (a: readonly string[], b: readonly string[]) => a.length > 0 && a.length <= b.length && a.every((word, i) => word === b[i]);
    const matching = [...snapshot.globalPolicy?.customCommands ?? [], ...declarations].filter(d =>
      bytedcliCustomCommandMatches(d.path, row.command, bytedcliCommandFlagArity(d))
      || prefix(path, d.path) || entry && [entry.path, ...entry.aliases].some(alias => dailyDigest(alias) === dailyDigest(d.path)));
    // Identity rules authorize the whole declaration, including future argument
    // combinations. An observed read must never authorize its write branches.
    const effects: Array<'read' | 'write' | 'unknown'> = entry?.effect === 'read' || entry?.effect === 'write' ? [entry.effect] : [];
    if (!entry) for (const c of bytedcliRegistryCatalog(snapshot.registry)) {
      if ([c.path, ...c.aliases ?? []].some(child => prefix(path, child)) && (c.effect === 'read' || c.effect === 'write')) effects.push(c.effect);
    }
    for (const d of matching) {
      if (typeof d.effect === 'object') effects.push(d.effect.default, ...d.effect.rules.map(rule => rule.effect));
      else if (d.effect) effects.push(d.effect);
      else if (!entry || d.parameters) effects.push('unknown');
    }
    if (!effects.length) effects.push('unknown');
    const effect: DailyReportItem['effect'] = effects.includes('unknown') ? 'unknown' : effects.includes('write') ? 'write' : 'read';
    const base = { path, operationId: entry?.id ?? row.operationId, effect };
    const blocked = (blockedReason: string) => ({ ...base, blockedReason });
    if (!snapshot.mixed || row.executionMode !== 'mixed') return blocked('mixed_mode_required');
    if (row.executionIdentity === 'machine') return blocked('already_machine');
    if (row.executionIdentity !== 'none') return blocked('identity_already_used');
    if (bytedcliReportResult(row) !== 'failure') return blocked('confirmed_failure_required');
    if (!path.length || !entry && !declaration) return blocked('declaration_required');
    if (entry && (!['read', 'write'].includes(entry.effect) || entry.execution === 'host-git')) return blocked('control_command');
    if (effects.includes('write') && !settings.allowWrite || effects.includes('unknown') && !settings.allowUnknown) return blocked('effect_not_authorized');
    try {
      const id = entry?.id ?? row.operationId;
      if (!id) return blocked('declaration_required');
      const current = resolveBytedcliOperationRule(id, snapshot.globalPolicy, snapshot.botPolicy, row.command);
      if (!current.enabled) return blocked('operation_disabled');
      const host = resolveBytedcliOperationRule(id, snapshot.globalPolicy, undefined, row.command);
      // Default write identity is actor; only explicit host rules restrict a Bot override.
      const explicitHost = snapshot.globalPolicy?.rules[id] === 'actor' || snapshot.globalPolicy?.rules[id] === 'deny'
        || snapshot.globalPolicy?.customCommands?.some(d => d.rule !== 'machine'
          && bytedcliCustomCommandMatches(d.path, row.command, bytedcliCommandFlagArity(d)));
      if (!host.enabled || explicitHost) return blocked('host_restriction');
      if (current.identity === 'machine') return blocked('already_machine');
      if (!entry && matchedBot.some(d => d !== declaration && d.rule === 'actor')) return blocked('declaration_identity_conflict');
      // Existing path restrictions remain authoritative; do not override them through an ID rule.
      if (entry && declaration?.rule === 'actor') return blocked('declaration_identity_conflict');
      return { ...base, change: entry ? { operationId: entry.id } : { declaration: { ...declaration!, rule: 'machine' } } };
    } catch { return blocked('declaration_required'); }
  });
}
export function buildBytedcliDailyReport(input: {
  botAppId: string; date: string; settings: BytedcliDailySettings; settingsRevision: string;
  snapshot: DailyPolicySnapshot; rows: readonly BytedcliInvocationView[]; now: number;
  ranges?: BytedcliReportRange[]; scheduledAt?: number; deliveryMode?: 'legacy-paged';
  filters?: BytedcliReportFilters;
  scenario: (row: BytedcliInvocationView) => { text: string; source?: string };
}): Omit<BytedcliDailyReport, 'nonce' | 'revision'> {
  const ranges = normalizeReportRanges(input.ranges ?? [{ start: input.date, end: input.date }]);
  const filters = input.filters === undefined ? undefined : normalizeBytedcliReportFilters(input.filters);
  const groups = new Map<string, DailyReportItem>(), seen = new Set<string>(); let failures = 0, unknown = 0, successes = 0;
  for (const row of input.rows) {
    if (row.botAppId !== input.botAppId || !Number.isFinite(Date.parse(row.startedAt ?? row.timestamp))
      || !reportRangeContains(ranges, dailyLocalDate(row.startedAt ?? row.timestamp, input.settings.timezone))
      || filters !== undefined && !matchesBytedcliReportFilters(row, filters)) continue;
    const invocationId = row.invocationId ?? dailyDigest([row.botAppId, row.sessionId, row.requestId]);
    if (seen.has(invocationId)) continue;
    seen.add(invocationId);
    const result = bytedcliReportResult(row);
    if (result === 'success') successes++;
    else if (result === 'unknown') unknown++;
    else failures++;
    if (filters === undefined && result !== 'failure') continue;
    const candidate = dailyCommandCandidate(row, input.botAppId, input.snapshot, input.settings), category = dailyFailureCategory(row);
    const id = dailyDigest([candidate.operationId ?? candidate.path, candidate.path.length ? null : row.command, row.executionIdentity, category,
      ...(filters !== undefined ? [result] : [])]);
    let group = groups.get(id);
    if (!group) { group = { ...candidate, id, category, identity: row.executionIdentity, ...(filters !== undefined ? { result } : {}), count: 0, sessions: 0, invocations: [] }; groups.set(id, group); }
    const scene = input.scenario(row);
    group.invocations.push({ id: row.invocationId ?? dailyDigest([row.botAppId, row.sessionId, row.requestId]), requestId: row.requestId,
      sessionId: row.sessionId, turnId: row.turnId, at: row.timestamp, command: bytedcliAuditCommand(row.command),
      scenario: safeDailyText(scene.text), source: scene.source, identity: row.executionIdentity, mode: row.executionMode,
      errorCode: row.failureCode ?? row.errorCode, exitCode: row.exitCode, upstream: row.upstream, ...(filters !== undefined ? { result } : {}) });
    group.count++; group.sessions = new Set(group.invocations.map(v => v.sessionId)).size;
    if (!candidate.change) { group.change = undefined; group.blockedReason = candidate.blockedReason; }
  }
  return { id: dailyReportId(input.botAppId, ranges, input.settings.timezone, filters), botAppId: input.botAppId,
    ...(filters !== undefined ? { filters } : {}),
    date: ranges.at(-1)!.end, ...(input.ranges ? { ranges } : {}), ...(input.scheduledAt !== undefined ? { scheduledAt: input.scheduledAt } : {}),
    timezone: input.settings.timezone, ownerUnionId: input.settings.ownerUnionId,
    settingsRevision: input.settingsRevision, configRevision: input.snapshot.revision, generatedAt: input.now,
    failures, unknown, successes, items: [...groups.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)),
    ...(input.deliveryMode !== 'legacy-paged' ? { deliveryMode: 'single-card' as const } : {}) };
}
