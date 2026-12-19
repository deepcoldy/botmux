import type { BytedcliInvocationView } from './bytedcli-invocation-audit.js';

export interface BytedcliReportFilters {
  session?: string;
  identity?: 'machine' | 'user' | 'none';
  result?: 'success' | 'failure' | 'unknown';
}
export function normalizeBytedcliReportFilters(raw: unknown): BytedcliReportFilters {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_report_filters');
  const v = raw as Record<string, unknown>;
  if (Object.keys(v).some(key => !['session', 'identity', 'result'].includes(key))
    || v.session !== undefined && (typeof v.session !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v.session) || v.session === '.' || v.session === '..')
    || v.identity !== undefined && !['machine', 'user', 'none'].includes(v.identity as string)
    || v.result !== undefined && !['success', 'failure', 'unknown'].includes(v.result as string)) throw new Error('invalid_report_filters');
  return { ...(v.session !== undefined ? { session: v.session as string } : {}),
    ...(v.identity !== undefined ? { identity: v.identity as BytedcliReportFilters['identity'] } : {}),
    ...(v.result !== undefined ? { result: v.result as BytedcliReportFilters['result'] } : {}) };
}
export function bytedcliReportResult(row: Pick<BytedcliInvocationView, 'success' | 'outcome'>): 'success' | 'failure' | 'unknown' {
  return row.outcome === 'write_outcome_unknown' || row.success == null ? 'unknown' : row.success ? 'success' : 'failure';
}
export function matchesBytedcliReportFilters(row: BytedcliInvocationView, filters: BytedcliReportFilters): boolean {
  return (filters.session === undefined || row.sessionId === filters.session)
    && (filters.identity === undefined || row.executionIdentity === (filters.identity === 'user' ? 'actor' : filters.identity))
    && (filters.result === undefined || bytedcliReportResult(row) === filters.result);
}
