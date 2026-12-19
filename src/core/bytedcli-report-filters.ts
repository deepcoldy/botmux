import type { BytedcliInvocationView } from './bytedcli-invocation-audit.js';

export type BytedcliReportIdentity = 'machine' | 'user' | 'none';
export type BytedcliReportResult = 'success' | 'failure' | 'unknown';
export interface BytedcliReportFilters {
  session?: string;
  identity?: BytedcliReportIdentity | BytedcliReportIdentity[];
  result?: BytedcliReportResult | BytedcliReportResult[];
}
function normalizeSelection<T extends string>(raw: unknown, allowed: readonly T[]): T | T[] | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string' && allowed.includes(raw as T)) return raw as T;
  if (!Array.isArray(raw) || raw.length > 12 || raw.some(value => typeof value !== 'string' || !allowed.includes(value as T)))
    throw new Error('invalid_report_filters');
  const selected = allowed.filter(value => raw.includes(value));
  return selected.length ? selected : undefined;
}
export function normalizeBytedcliReportFilters(raw: unknown): BytedcliReportFilters {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_report_filters');
  const v = raw as Record<string, unknown>;
  if (Object.keys(v).some(key => !['session', 'identity', 'result'].includes(key))
    || v.session !== undefined && (typeof v.session !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v.session) || v.session === '.' || v.session === '..')) throw new Error('invalid_report_filters');
  const identity = normalizeSelection(v.identity, ['machine', 'user', 'none'] as const);
  const result = normalizeSelection(v.result, ['success', 'failure', 'unknown'] as const);
  return { ...(v.session !== undefined ? { session: v.session as string } : {}),
    ...(identity !== undefined ? { identity } : {}), ...(result !== undefined ? { result } : {}) };
}
export function bytedcliReportResult(row: Pick<BytedcliInvocationView, 'success' | 'outcome'>): 'success' | 'failure' | 'unknown' {
  return row.outcome === 'write_outcome_unknown' || row.success == null ? 'unknown' : row.success ? 'success' : 'failure';
}
export function matchesBytedcliReportFilters(row: BytedcliInvocationView, filters: BytedcliReportFilters): boolean {
  const includes = <T extends string>(selection: T | T[] | undefined, value: T) => selection === undefined
    || (Array.isArray(selection) ? !selection.length || selection.includes(value) : selection === value);
  return (filters.session === undefined || row.sessionId === filters.session)
    && includes(filters.identity, row.executionIdentity === 'actor' ? 'user' : row.executionIdentity)
    && includes(filters.result, bytedcliReportResult(row));
}
