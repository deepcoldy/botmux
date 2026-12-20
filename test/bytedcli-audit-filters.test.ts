import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { appendBytedcliInvocation, bytedcliInvocationRoot, queryBytedcliInvocations, type BytedcliInvocationRecord } from '../src/core/bytedcli-invocation-audit.js';
import { readDashboardBytedcliAudit, handleBytedcliAuditApi } from '../src/dashboard/bytedcli-audit-api.js';
import { buildBytedcliFailureReport, normalizeFailureReportQuery } from '../src/core/bytedcli-failure-report.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'audit-filter-')); roots.push(root);
  const audit = bytedcliInvocationRoot(root, 'session-A'); mkdirSync(audit, { recursive: true, mode: 0o700 });
  const write = (requestId: string, timestamp: string, extra: Partial<BytedcliInvocationRecord> = {}) => appendBytedcliInvocation(audit, {
    schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: 'cli_fixture', sessionId: 'session-A', requestId,
    timestamp, command: ['codebase', 'mr', 'create'], executionMode: 'mixed', executionIdentity: 'actor', success: false, ...extra,
  });
  return { root, audit, write };
}
it('uses the same merged periods, local start dates, and multiselect filters for records and report groups', () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-20T12:00:00Z'));
  const f = fixture();
  f.write('cross-midnight', '2026-12-17T23:30:00Z', { phase: 'intent' });
  f.write('cross-midnight', '2026-12-18T01:30:00Z');
  f.write('none', '2026-12-19T20:00:00Z', { executionIdentity: 'none', success: null });
  f.write('gap', '2026-12-18T12:00:00Z');
  f.write('success', '2026-12-19T12:00:00Z', { success: true });
  f.write('machine', '2026-12-19T12:00:00Z', { executionIdentity: 'machine' });
  const query = normalizeFailureReportQuery({ ranges: [{ start: '2026-12-17', end: '2026-12-17' }, { start: '2026-12-19', end: '2026-12-19' }],
    timezone: 'America/Los_Angeles', filters: { identity: ['user', 'none'], result: ['failure', 'unknown'] } }, Date.now());
  const params = new URLSearchParams({ ranges: JSON.stringify(query.ranges), timezone: query.timezone, bot: 'cli_fixture' });
  for (const identity of ['user', 'none']) params.append('identity', identity);
  for (const result of ['failure', 'unknown']) params.append('result', result);
  const audit = readDashboardBytedcliAudit(new URL('http://fixture/?' + params), f.root, join(f.root, 'missing'));
  const report = buildBytedcliFailureReport({ botAppId: 'cli_fixture', query, rows: queryBytedcliInvocations([f.audit], { limit: null }),
    snapshot: { registry: createBytedcliRegistrySeed(), revision: 'fixture', mixed: true }, now: Date.now(), scenario: () => ({ text: '' }) });
  expect(audit.records.map(row => row.requestId).sort()).toEqual(['cross-midnight', 'none']);
  expect(report.items.flatMap(item => item.invocations.map(row => row.requestId)).sort()).toEqual(['cross-midnight', 'none']);
  expect(report).toMatchObject({ failures: 1, unknown: 1, successes: 0 });
});
it('filters complete audit evidence before applying the display limit', () => {
  const f = fixture();
  f.write('matching', '2026-12-17T10:00:00Z');
  for (let i = 0; i < 205; i++) f.write('newer-' + i, '2026-12-19T10:00:00Z', { executionIdentity: 'machine' });
  const url = new URL('http://fixture/?limit=1&identity=user&ranges=' + encodeURIComponent(JSON.stringify([{ start: '2026-12-17', end: '2026-12-17' }])));
  expect(readDashboardBytedcliAudit(url, f.root, join(f.root, 'missing')).records.map(row => row.requestId)).toEqual(['matching']);
});
it('rejects malformed dates and invalid multiselect members through the public API', () => {
  const f = fixture();
  for (const suffix of ['identity=user&identity=invalid', 'result=failure&result=invalid', 'ranges=invalid-json',
    'ranges=' + encodeURIComponent(JSON.stringify([{ start: '2026-02-30', end: '2026-03-01' }]))]) {
    let status = 0, body = '';
    handleBytedcliAuditApi({ setHeader: () => {}, writeHead: (value: number) => { status = value; }, end: (value: string) => { body = value; } } as never,
      new URL('http://fixture/?' + suffix), f.root, true);
    expect(status).toBe(400); expect(JSON.parse(body)).toEqual({ error: 'invalid_audit_query' });
  }
});
