import { describe, expect, it } from 'vitest';
import { matchesBytedcliReportFilters, normalizeBytedcliReportFilters } from '../src/core/bytedcli-report-filters.js';
import { normalizeFailureReportQuery } from '../src/core/bytedcli-failure-report.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';

const row = (executionIdentity: BytedcliInvocationView['executionIdentity'], success: boolean | null, sessionId = 'session-A'): BytedcliInvocationView => ({
  schema: 'botmux.bytedcli-invocation.v1', phase: 'result', requestId: 'request-A', botAppId: 'cli_fixture', sessionId,
  timestamp: '2026-12-19T10:00:00Z', command: ['codebase', 'mr', 'create'], executionMode: 'mixed', executionIdentity, success,
});
describe('shared invocation and aggregate report filters', () => {
  it('matches any selected identity and result, while requiring both fields and the session', () => {
    const filters = normalizeBytedcliReportFilters({ session: 'session-A', identity: ['none', 'user'], result: ['unknown', 'failure'] });
    const rows = [row('actor', false), row('none', null), row('machine', false), row('actor', true), row('actor', false, 'session-B')];
    expect(rows.map(value => matchesBytedcliReportFilters(value, filters))).toEqual([true, true, false, false, false]);
    expect(matchesBytedcliReportFilters({ ...row('actor', false), outcome: 'write_outcome_unknown' }, { result: ['failure'] })).toBe(false);
  });
  it('canonicalizes reordered selections, treats an empty selection as all, and accepts legacy single values', () => {
    expect(normalizeBytedcliReportFilters({ identity: ['none', 'user', 'none'], result: ['unknown', 'success', 'unknown'] }))
      .toEqual({ identity: ['user', 'none'], result: ['success', 'unknown'] });
    expect(normalizeBytedcliReportFilters({ identity: [], result: [] })).toEqual({});
    expect(matchesBytedcliReportFilters(row('actor', true), { identity: 'user', result: 'success' })).toBe(true);
  });
  it('rejects invalid members rather than silently expanding the requested scope', () => {
    for (const filters of [{ identity: ['user', 'actor'] }, { result: ['failure', 1] }, { result: 'all' }, { identity: {} }])
      expect(() => normalizeBytedcliReportFilters(filters)).toThrow('invalid_report_filters');
  });
  it('defaults to the current timezone and all results instead of adding a hidden failure filter', () => {
    const query = normalizeFailureReportQuery({}, Date.parse('2026-12-19T12:00:00Z'));
    expect(query.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(query.filters).toEqual({});
    expect([row('machine', true), row('actor', false), row('none', null)].every(value => matchesBytedcliReportFilters(value, query.filters))).toBe(true);
  });
});
