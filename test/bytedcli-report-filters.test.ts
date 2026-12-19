import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBytedcliDailyReport, DEFAULT_BYTEDCLI_DAILY_SETTINGS, type DailyPolicySnapshot } from '../src/core/bytedcli-daily-report.js';
import { BytedcliDailyStore } from '../src/services/bytedcli-daily-store.js';
import { BytedcliDailyRuntime } from '../src/services/bytedcli-daily-runtime.js';
import { buildBytedcliDailyCard, parseDailySelections } from '../src/im/lark/bytedcli-daily-card.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import type { BytedcliReportFilters } from '../src/core/bytedcli-report-filters.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';
const stores: BytedcliDailyStore[] = [], roots: string[] = [];
afterEach(() => { vi.useRealTimers(); stores.splice(0).forEach(s => s.close()); roots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true })); });
const settings = { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS, enabled: true, ownerUnionId: 'on_owner', allowWrite: true };
const snapshot: DailyPolicySnapshot = { registry: createBytedcliRegistrySeed(), revision: 'config-A', mixed: true };
const row: BytedcliInvocationView = { schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: 'cli_fixture', sessionId: 'session-A', requestId: 'request-A', timestamp: '2026-12-18T10:00:00Z',
  command: ['--site', 'cn', 'codebase', 'mr', 'create', '--repo', 'demo/service', '--title', 'fixture'], operationId: 'codebase.mr.create', effect: 'write', executionIdentity: 'none', executionMode: 'mixed', success: false };
function build(rows: BytedcliInvocationView[], filters: BytedcliReportFilters = {}) {
  return buildBytedcliDailyReport({ botAppId: row.botAppId, date: '2026-12-18', settings, settingsRevision: 'settings-A', snapshot, rows, now: Date.parse('2026-12-19T01:00Z'), scenario: () => ({ text: 'fixture' }), filters });
}
const rows = [row, { ...row, requestId: 'actor', executionIdentity: 'actor' as const }, { ...row, requestId: 'machine', executionIdentity: 'machine' as const },
  { ...row, requestId: 'success', success: true }, { ...row, requestId: 'unknown', success: null }, { ...row, requestId: 'other', sessionId: 'session-B' }];
it.each([
  [{ identity: 'none', result: 'failure', session: 'session-A' }, ['request-A']],
  [{ identity: 'machine', result: 'failure' }, ['machine']],
  [{ identity: 'user' }, ['actor']],
  [{ result: 'success' }, ['success']],
  [{ result: 'unknown' }, ['unknown']],
  [{}, ['request-A', 'actor', 'machine', 'success', 'unknown', 'other']],
] as const)('reports only records matching %j and retains their outcomes', (filters, ids) => {
  const report = build(rows, filters);
  expect(report.items.flatMap(item => item.invocations.map(v => v.requestId)).sort()).toEqual([...ids].sort());
  expect(report.failures + report.successes + report.unknown).toBe(ids.length);
  expect(report.filters).toEqual(filters);
});
it('keeps reports from the same period with different filters independent', () => {
  expect(new Set([build(rows, {}), build(rows, { identity: 'none' }), build(rows, { result: 'failure' })].map(r => r.id)).size).toBe(3);
});
it('only permits no-identity confirmed failures to be selected for machine registration', () => {
  const raw = build(rows);
  const report = { ...raw, nonce: 'nonce', revision: 'revision' };
  const eligible = report.items.filter(item => item.change);
  expect(eligible.flatMap(item => item.invocations.map(v => v.requestId)).sort()).toEqual(['other', 'request-A']);
  const card = buildBytedcliDailyCard(report, 0);
  const form = card.body.elements.find(e => e.tag === 'form') as any;
  expect(form.elements.filter((e: any) => e.tag === 'checker').map((e: any) => e.name)).toEqual(eligible.map(item => 'c_' + item.id));
  for (const item of report.items.filter(item => !item.change)) expect(() => parseDailySelections({ ['c_' + item.id]: true }, report.items)).toThrow('invalid_daily_selection');
});
it('reconstructs queued filters, isolates subsequent reports, and retains filters on late corrections', async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-19T01:00Z'));
  const root = mkdtempSync(join(tmpdir(), 'report-filters-')); roots.push(root); const store = new BytedcliDailyStore(root); stores.push(store);
  const initial = store.settings(row.botAppId), current = store.saveSettings(row.botAppId, settings, initial.revision);
  const filters = { identity: 'none', result: 'failure', session: 'session-A' };
  const enqueue = (value: BytedcliReportFilters) => store.enqueueReport(row.botAppId, [{ start: '2026-12-18', end: '2026-12-18' }], current.revision, Date.now(), undefined, value);
  enqueue(filters); store.close(); stores.splice(stores.indexOf(store), 1);
  const reopened = new BytedcliDailyStore(root); stores.push(reopened);
  expect(reopened.requestedReport(row.botAppId)?.filters).toEqual(filters);
  const source = [...rows]; const sent: any[] = [];
  const deps = { botAppId: row.botAppId, store: reopened, scan: () => source, policy: () => snapshot, apply: async () => {}, scenario: () => ({ text: 'fixture' }),
    ownerStatus: () => 'valid' as const, resolveOwner: async (unionId: string) => ({ unionId, openId: 'ou_owner' }), send: async (_: string, r: any) => { sent.push(r); return 'om_' + sent.length; } };
  await new BytedcliDailyRuntime(deps).tick();
  const first = sent[0]; expect(first.items.flatMap((i: any) => i.invocations.map((v: any) => v.requestId))).toEqual(['request-A']);
  reopened.enqueueReport(row.botAppId, [{ start: '2026-12-18', end: '2026-12-18' }], current.revision, Date.now(), undefined, { identity: 'machine', result: 'failure' });
  await new BytedcliDailyRuntime(deps).tick(); expect(sent[1].items[0].identity).toBe('machine'); expect(sent[1].id).not.toBe(first.id);
  source.push({ ...row, requestId: 'late' }); await vi.advanceTimersByTimeAsync(16 * 60_000); await new BytedcliDailyRuntime(deps).tick();
  const corrected = reopened.report(first.id)!; expect(corrected.filters).toEqual(filters);
  expect(corrected.items.flatMap(i => i.invocations.map(v => v.requestId)).sort()).toEqual(['late', 'request-A']);
});
it('refuses an uncommitted legacy approval whose invocation explicitly has an unknown result', async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-19T01:00Z'));
  const root = mkdtempSync(join(tmpdir(), 'legacy-unknown-')); roots.push(root); const store = new BytedcliDailyStore(root); stores.push(store);
  const initial = store.settings(row.botAppId), current = store.saveSettings(row.botAppId, settings, initial.revision);
  const raw = build([row], { identity: 'none', result: 'failure' });
  const item = { ...raw.items[0], result: undefined, invocations: raw.items[0].invocations.map(v => ({ ...v, result: 'unknown' as const })) };
  const report = store.saveReport({ ...raw, settingsRevision: current.revision, items: [item] });
  store.saveApproval({ id: 'legacy-unknown', reportId: report.id, reportRevision: report.revision, botAppId: row.botAppId,
    ownerUnionId: settings.ownerUnionId, selected: [item.id], action: 'apply', state: 'applying', expectedRevision: snapshot.revision,
    settingsRevision: current.revision, createdAt: Date.now(), targetPolicy: { schema: 'botmux.bytedcli-operation-policy.v2', cliVersion: snapshot.registry.cliVersion,
      catalogVersion: snapshot.registry.catalogVersion, rules: { 'codebase.mr.create': 'machine' } } });
  const apply = vi.fn(async () => {});
  await new BytedcliDailyRuntime({ botAppId: row.botAppId, store, scan: () => [], policy: () => snapshot, apply, scenario: () => ({ text: 'fixture' }),
    ownerStatus: () => 'valid', resolveOwner: async unionId => ({ unionId, openId: 'ou_owner' }), send: async () => 'om_fixture' }).tick();
  expect(apply).not.toHaveBeenCalled();
  expect(store.approval('legacy-unknown')).toMatchObject({ state: 'conflicted', error: 'candidate_not_authorized' });
});
