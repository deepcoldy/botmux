import { createHash } from 'node:crypto';
import type { BytedcliInvocationView } from './bytedcli-invocation-audit.js';
import type { BytedcliCommandRegistry } from './bytedcli-config-types.js';
import { bytedcliRegistryCatalog } from './bytedcli-command-registry.js';
import { withBytedcliRegistrySync } from './bytedcli-registry-context.js';
import { resolveBytedcliOperationRule, resolveBytedcliCustomCommandRule, type BytedcliOperationPolicy } from './bytedcli-operation-policy-config.js';
import { bytedcliCustomCommandMatches } from './bytedcli-custom-commands.js';
import { bytedcliCommandFlagArity, type BytedcliCustomCommandRule } from './bytedcli-command-declaration.js';
import { bytedcliAuditCommand } from './bytedcli-audit-command.js';
import { maskCredentialShapes } from './stuck-page-catalog.js';
import { redactJwtRuns } from './credential-shapes.js';
import { currentReportTimezone, normalizeReportPeriod, normalizeReportRanges, reportRangeContains, reportLocalDate,
  resolveReportRanges, type BytedcliReportRange } from './bytedcli-report-period.js';
import { bytedcliReportResult, matchesBytedcliReportFilters, normalizeBytedcliReportFilters, type BytedcliReportFilters } from './bytedcli-report-filters.js';

export const failureReportDigest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
export function safeFailureReportText(text: string, max = 300): string {
  return maskCredentialShapes(redactJwtRuns(text)).replace(/\bBearer\s+\S+/gi, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
}
export type FailureReportCategory = 'personal_auth' | 'declaration' | 'permission' | 'parameters' | 'transient' | 'blocked' | 'unknown';
export function failureReportCategory(row: BytedcliInvocationView): FailureReportCategory {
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
export interface FailureReportPolicySnapshot {
  revision: string;
  registry: BytedcliCommandRegistry;
  globalPolicy?: BytedcliOperationPolicy;
  botPolicy?: BytedcliOperationPolicy;
  mixed: boolean;
}
export interface FailureReportCommandChange {
  operationId?: string;
  declaration?: BytedcliCustomCommandRule;
}
export interface FailureReportInvocation {
  id: string; requestId: string; sessionId: string; turnId?: string; at: string;
  command: readonly string[]; scenario: string; source?: string;
  identity: string; mode: string; errorCode?: string; exitCode?: number;
  result?: 'success' | 'failure' | 'unknown';
  upstream?: BytedcliInvocationView['upstream'];
}
export interface FailureReportItem {
  id: string; path: readonly string[]; operationId?: string; effect: 'read' | 'write' | 'unknown';
  category: FailureReportCategory; identity: string; count: number; sessions: number;
  result?: 'success' | 'failure' | 'unknown';
  change?: FailureReportCommandChange; blockedReason?: string; invocations: FailureReportInvocation[];
}
export interface BytedcliFailureReportQuery {
  ranges: BytedcliReportRange[]; timezone: string; filters: BytedcliReportFilters;
}
export interface BytedcliFailureReport {
  botAppId: string; query: BytedcliFailureReportQuery; policyRevision: string; revision: string; generatedAt: number;
  failures: number; unknown: number; successes: number; items: FailureReportItem[];
}
export function normalizeFailureReportQuery(raw: unknown, now: number): BytedcliFailureReportQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_report_query');
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some(key => !['period', 'ranges', 'timezone', 'filters'].includes(key))
    || input.period !== undefined && input.ranges !== undefined) throw new Error('invalid_report_query');
  const timezone = input.timezone ?? currentReportTimezone();
  if (typeof timezone !== 'string' || timezone.length > 64) throw new Error('invalid_report_timezone');
  let today: string;
  try { today = reportLocalDate(now, timezone); } catch { throw new Error('invalid_report_timezone'); }
  const period = input.ranges !== undefined ? {kind:'custom' as const,ranges:normalizeReportRanges(input.ranges)}
    : normalizeReportPeriod(input.period ?? {kind:'recent-days',days:1});
  const ranges = resolveReportRanges(period, today);
  const supplied = normalizeBytedcliReportFilters(input.filters ?? {});
  return {ranges,timezone,filters:supplied};
}
export function matchesBytedcliReportQuery(row: BytedcliInvocationView, query: BytedcliFailureReportQuery): boolean {
  const at = row.startedAt ?? row.timestamp;
  return Number.isFinite(Date.parse(at)) && reportRangeContains(query.ranges, reportLocalDate(at, query.timezone))
    && matchesBytedcliReportFilters(row, query.filters);
}
export function failureReportCommandCandidate(row: BytedcliInvocationView, botAppId: string,
  snapshot: FailureReportPolicySnapshot): Pick<FailureReportItem, 'path' | 'operationId' | 'effect' | 'change' | 'blockedReason'> {
  return withBytedcliRegistrySync(snapshot.registry, () => {
    const entry = bytedcliRegistryCatalog(snapshot.registry).find(c => c.id === row.operationId && c.source !== 'custom');
    const declarations = snapshot.botPolicy?.customCommands ?? [];
    const matchedBot = declarations.filter(d => bytedcliCustomCommandMatches(d.path, row.command, bytedcliCommandFlagArity(d)));
    const declaration = [...matchedBot].sort((a, b) => b.path.length - a.path.length)[0];
    const path = entry?.path ?? declaration?.path ?? [];
    const prefix = (a: readonly string[], b: readonly string[]) => a.length > 0 && a.length <= b.length && a.every((word, i) => word === b[i]);
    const matching = [...snapshot.globalPolicy?.customCommands ?? [], ...declarations].filter(d =>
      bytedcliCustomCommandMatches(d.path, row.command, bytedcliCommandFlagArity(d))
      || prefix(path, d.path) || entry && [entry.path, ...entry.aliases].some(alias => failureReportDigest(alias) === failureReportDigest(d.path)));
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
    const effect: FailureReportItem['effect'] = effects.includes('unknown') ? 'unknown' : effects.includes('write') ? 'write' : 'read';
    const base = { path, operationId: entry?.id ?? row.operationId, effect };
    const blocked = (blockedReason: string) => ({ ...base, blockedReason });
    if (!snapshot.mixed || row.executionMode !== 'mixed') return blocked('mixed_mode_required');
    if (bytedcliReportResult(row) !== 'failure') return blocked('confirmed_failure_required');
    if (!path.length || !entry && !declaration) return blocked('declaration_required');
    if (entry && (!['read', 'write'].includes(entry.effect) || entry.execution === 'host-git')) return blocked('control_command');
    if (effects.includes('unknown')) return blocked('effect_declaration_required');
    try {
      const id = entry?.id ?? row.operationId;
      const current = entry ? resolveBytedcliOperationRule(entry.id, snapshot.globalPolicy, snapshot.botPolicy, row.command)
        : resolveBytedcliCustomCommandRule(row.command, snapshot.globalPolicy, snapshot.botPolicy);
      if (!current.enabled) return blocked('operation_disabled');
      const host = entry ? resolveBytedcliOperationRule(entry.id, snapshot.globalPolicy, undefined, row.command)
        : resolveBytedcliCustomCommandRule(row.command, snapshot.globalPolicy);
      // Default write identity is actor; only explicit host rules restrict a Bot override.
      const explicitHost = snapshot.globalPolicy?.rules[id ?? ''] === 'actor' || snapshot.globalPolicy?.rules[id ?? ''] === 'deny'
        || snapshot.globalPolicy?.customCommands?.some(d => d.rule !== 'machine'
          && bytedcliCustomCommandMatches(d.path, row.command, bytedcliCommandFlagArity(d)));
      if (!host.enabled || explicitHost) return blocked('host_restriction');
      if (current.identity === 'machine') return blocked('already_machine');
      if (!entry && matchedBot.some(d => d !== declaration && d.rule === 'actor')) return blocked('declaration_identity_conflict');
      // Existing path restrictions remain authoritative; do not override them through an ID rule.
      return { ...base, change: entry ? { operationId: entry.id, ...(declaration?.rule === 'actor' ? {declaration:{...declaration,rule:'machine' as const}} : {}) }
        : { declaration: { ...declaration!, rule: 'machine' } } };
    } catch { return blocked('declaration_required'); }
  });
}
export function buildBytedcliFailureReport(input: {
  botAppId: string; query: BytedcliFailureReportQuery; snapshot: FailureReportPolicySnapshot;
  rows: readonly BytedcliInvocationView[]; now: number;
  scenario: (row: BytedcliInvocationView) => {text:string;source?:string};
}): BytedcliFailureReport {
  const {filters}=input.query;
  const groups = new Map<string, FailureReportItem>(), seen = new Set<string>(); let failures = 0, unknown = 0, successes = 0;
  for (const row of input.rows) {
    if (row.botAppId !== input.botAppId || !matchesBytedcliReportQuery(row, input.query)) continue;
    const invocationId = row.invocationId ?? failureReportDigest([row.botAppId, row.sessionId, row.requestId]);
    if (seen.has(invocationId)) continue;
    seen.add(invocationId);
    const result = bytedcliReportResult(row);
    if (result === 'success') successes++;
    else if (result === 'unknown') unknown++;
    else failures++;
    if (filters === undefined && result !== 'failure') continue;
    const candidate = failureReportCommandCandidate(row, input.botAppId, input.snapshot), category = failureReportCategory(row);
    const id = failureReportDigest([candidate.operationId ?? candidate.path, candidate.path.length ? null : row.command, row.executionIdentity, category,
      ...(filters !== undefined ? [result] : [])]);
    let group = groups.get(id);
    if (!group) { group = { ...candidate, id, category, identity: row.executionIdentity, ...(filters !== undefined ? { result } : {}), count: 0, sessions: 0, invocations: [] }; groups.set(id, group); }
    const scene = input.scenario(row);
    group.invocations.push({ id: row.invocationId ?? failureReportDigest([row.botAppId, row.sessionId, row.requestId]), requestId: row.requestId,
      sessionId: row.sessionId, turnId: row.turnId, at: row.timestamp, command: bytedcliAuditCommand(row.command),
      scenario: safeFailureReportText(scene.text), source: scene.source, identity: row.executionIdentity, mode: row.executionMode,
      errorCode: row.failureCode ?? row.errorCode, exitCode: row.exitCode, upstream: row.upstream, ...(filters !== undefined ? { result } : {}) });
    group.count++; group.sessions = new Set(group.invocations.map(v => v.sessionId)).size;
    if (!candidate.change) { group.change = undefined; group.blockedReason = candidate.blockedReason; }
  }
  const items=[...groups.values()].sort((a,b)=>b.count-a.count || a.id.localeCompare(b.id));
  return {botAppId:input.botAppId,query:input.query,policyRevision:input.snapshot.revision,generatedAt:input.now,
    revision:failureReportDigest([input.botAppId,input.query,items]),failures,unknown,successes,items};
}
