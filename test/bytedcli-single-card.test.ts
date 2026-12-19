import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliDailyStore } from '../src/services/bytedcli-daily-store.js';
import { BytedcliDailyRuntime, type DailyCardSubmission } from '../src/services/bytedcli-daily-runtime.js';
import { buildBytedcliDailyReport, DEFAULT_BYTEDCLI_DAILY_SETTINGS, type BytedcliDailyReport, type DailyPolicySnapshot } from '../src/core/bytedcli-daily-report.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { dailyReportPageItems, dailyReportPages } from '../src/im/lark/bytedcli-daily-card.js';
import { handleBytedcliDailyCardAction } from '../src/im/lark/bytedcli-daily-card-handler.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';

const roots: string[] = [], stores: BytedcliDailyStore[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); stores.splice(0).forEach(store => store.close()); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
function nodes(card: unknown): Record<string, any>[] {
  if (!card || typeof card !== 'object') return [];
  if (Array.isArray(card)) return card.flatMap(nodes);
  return [card as Record<string, any>, ...Object.values(card).flatMap(nodes)];
}
function fixture() {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-19T01:00Z'));
  const root = mkdtempSync(join(tmpdir(), 'single-report-')); roots.push(root);
  const store = new BytedcliDailyStore(root); stores.push(store);
  const initial = store.settings('cli_fixture');
  store.saveSettings('cli_fixture', { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS, enabled: true, ownerUnionId: 'on_owner', allowWrite: true }, initial.revision);
  let snapshot: DailyPolicySnapshot = { revision: 'config-A', registry: createBytedcliRegistrySeed(), mixed: true };
  const rows: BytedcliInvocationView[] = Array.from({ length: 99 }, (_, i) => ({ schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: 'cli_fixture',
    sessionId: 'session-fixture', requestId: `request-${i}`, invocationId: `invocation-${i}`, turnId: `turn-${i}`, timestamp: '2026-12-18T10:00Z',
    command: i ? ['fixture', `command-${i}`] : ['codebase', 'mr', 'create', '--repo', 'demo/service'],
    operationId: i ? undefined : 'codebase.mr.create', executionIdentity: 'actor', executionMode: 'mixed', effect: 'write', success: false, errorCode: 'actor_auth_required' }));
  const apply = vi.fn(async (target, _expected, guard) => { guard(); snapshot = { ...snapshot, botPolicy: target, revision: 'config-B' }; });
  const send = vi.fn(async (_owner, _report, _page, _uuid, guard) => { guard(); return 'om_summary'; });
  const deps = { botAppId: 'cli_fixture', store, scan: () => rows, policy: () => snapshot, apply, send,
    scenario: () => ({ text: 'Fixture scenario' }), ownerStatus: () => 'valid' as const,
    resolveOwner: async (unionId: string) => ({ unionId, openId: 'ou_owner' }) };
  return { store, runtime: new BytedcliDailyRuntime(deps), deps, rows, send, apply, snapshot: () => snapshot };
}
function input(report: BytedcliDailyReport, page = 0): DailyCardSubmission {
  return { action: 'summary', reportId: report.id, revision: report.revision, nonce: report.nonce, page, messageId: 'om_summary', operatorOpenId: 'ou_owner' };
}
function legacy(f: ReturnType<typeof fixture>) {
  const current = f.store.settings('cli_fixture');
  const saved = f.store.saveSettings('cli_fixture', { ...current.settings, cron: '0 10 * * *' }, current.revision);
  f.store.ingest('cli_fixture', saved.settings.timezone, f.rows);
  return f.store.saveReport({ ...buildBytedcliDailyReport({ botAppId: 'cli_fixture', date: '2026-12-18', settings: saved.settings,
    settingsRevision: saved.revision, snapshot: f.snapshot(), rows: f.rows, now: Date.now(), scenario: f.deps.scenario }), deliveryMode: undefined });
}

it('sends one durable summary for 99 command groups and keeps every page accessible from that message', async () => {
  const f = fixture(); await f.runtime.tick();
  const report = f.store.reports('cli_fixture')[0]; expect(report.items).toHaveLength(99);
  expect(f.send).toHaveBeenCalledTimes(1); expect(f.store.deliveries(report)).toHaveLength(1);
  const overview = await f.runtime.submit({ ...input(report), action: 'overview' });
  expect(nodes(overview.card).filter(node => node.tag === 'checker')).toHaveLength(0);
  expect(nodes(overview.card).some(node => node.type === 'callback' && node.value?.action === 'bytedcli_daily_page')).toBe(true);
  const seen: string[] = [];
  for (let page = 0; page < dailyReportPages(report); page++) {
    const viewed = await f.runtime.submit({ ...input(report, Math.max(0, page - 1)), action: 'page', targetPage: page });
    const checkers = nodes(viewed.card).filter(node => node.tag === 'checker').map(node => node.name);
    expect(checkers).toEqual(dailyReportPageItems(report, page).map(item => `c_${item.id}`)); seen.push(...checkers);
  }
  expect(new Set(seen).size).toBe(report.items.length);
  await new BytedcliDailyRuntime(f.deps).tick(); expect(f.send).toHaveBeenCalledTimes(1); expect(f.apply).not.toHaveBeenCalled();
});

it('routes real navigation callbacks on the summary message and preserves page-scoped approval', async () => {
  const f = fixture(); await f.runtime.tick(); const report = f.store.reports('cli_fixture')[0];
  const candidate = report.items.find(item => item.change)!;
  const page = Array.from({ length: dailyReportPages(report) }, (_, page) => page).find(page => dailyReportPageItems(report, page).some(item => item.id === candidate.id))!;
  const result = await handleBytedcliDailyCardAction({ operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_summary' },
    action: { value: { action: 'bytedcli_daily_page', report: report.id, revision: report.revision, nonce: report.nonce, page: '0', target: String(page) } } }, f.runtime);
  expect(result.card?.type).toBe('raw'); expect(f.send).toHaveBeenCalledTimes(1); expect(f.apply).not.toHaveBeenCalled();
  await expect(f.runtime.submit({ ...input(report, page), action: 'apply', formValue: { c_forged: true } })).rejects.toThrow();
  const applied = await f.runtime.submit({ ...input(report, page), action: 'apply', formValue: { [`c_${candidate.id}`]: true } });
  expect(applied.approval?.state).toBe('applied'); expect(f.snapshot().botPolicy?.rules).toEqual({ 'codebase.mr.create': 'machine' });
  expect(f.apply).toHaveBeenCalledTimes(1); expect(f.send).toHaveBeenCalledTimes(1);
  await f.runtime.submit({ ...input(report, page), action: 'overview' }); expect(f.apply).toHaveBeenCalledTimes(1);
});

it('refuses forged navigation, forwarded messages, another owner and stale report versions without writing policy', async () => {
  const f = fixture(); await f.runtime.tick(); const report = f.store.reports('cli_fixture')[0];
  for (const patch of [{ targetPage: -1 }, { targetPage: dailyReportPages(report) }, { targetPage: 1.5 },
    { messageId: 'om_forwarded' }, { operatorOpenId: 'ou_other' }, { nonce: 'stale' }, { reportId: 'another-bot' }])
    await expect(f.runtime.submit({ ...input(report), action: 'page', targetPage: 1, ...patch })).rejects.toThrow();
  expect(f.apply).not.toHaveBeenCalled(); expect(f.send).toHaveBeenCalledTimes(1);
});

it('does not resume legacy page notifications and keeps their original message bindings', async () => {
  const f = fixture(), report = legacy(f);
  f.store.delivery(report, { page: 0, state: 'sent', messageId: 'om_legacy_0' });
  f.store.delivery(report, { page: 1, state: 'sent', messageId: 'om_legacy_1' });
  await f.runtime.tick(); expect(f.send).not.toHaveBeenCalled();
  const item = dailyReportPageItems(report, 1)[0];
  await expect(f.runtime.submit({ ...input(report, 1), action: 'detail', item: item.id, offset: 0, messageId: 'om_legacy_0' })).rejects.toThrow();
  await f.runtime.submit({ ...input(report, 1), action: 'detail', item: item.id, offset: 0, messageId: 'om_legacy_1' });
  expect(f.store.report(report.id)?.nonce).toBe(report.nonce);
});

it('converts a legacy report that has not attempted delivery into one summary and recovers without duplicate sends', async () => {
  const f = fixture(), old = legacy(f); f.store.delivery(old, { page: 0, state: 'pending' });
  await f.runtime.tick(); const report = f.store.report(old.id)!;
  expect(report.deliveryMode).toBe('single-card'); expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.store.deliveries(report)).toMatchObject([{ page: 0, state: 'sent', messageId: 'om_summary' }]);
  await new BytedcliDailyRuntime(f.deps).tick(); expect(f.send).toHaveBeenCalledTimes(1);
});

it.each(['sending', 'unknown'] as const)('does not replay a legacy report with %s delivery evidence', async state => {
  const f = fixture(), report = legacy(f); f.store.delivery(report, { page: 0, state });
  await f.runtime.tick(); expect(f.send).not.toHaveBeenCalled();
  expect(f.store.deliveries(report)[0].state).toBe('unknown');
});
