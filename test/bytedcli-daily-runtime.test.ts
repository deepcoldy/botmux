import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliDailyStore } from '../src/services/bytedcli-daily-store.js';
import { BytedcliDailyRuntime, type BytedcliDailyRuntimeDeps, type DailyCardSubmission } from '../src/services/bytedcli-daily-runtime.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { DEFAULT_BYTEDCLI_DAILY_SETTINGS, type DailyPolicySnapshot } from '../src/core/bytedcli-daily-report.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';
import { handleBytedcliDailyCardAction } from '../src/im/lark/bytedcli-daily-card-handler.js';
import { buildBytedcliDailyCard, dailyReportPages, dailyReportPageItems, parseDailySelections } from '../src/im/lark/bytedcli-daily-card.js';
const roots: string[] = [], stores: BytedcliDailyStore[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); stores.splice(0).forEach(s => s.close()); roots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true })); });
function fixture(overrides: Partial<BytedcliDailyRuntimeDeps> = {}) {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-19T01:00:00Z'));
  const root = mkdtempSync(join(tmpdir(), 'daily-runtime-')); roots.push(root); const store = new BytedcliDailyStore(root); stores.push(store);
  const current = store.settings('cli_fixture'); store.saveSettings('cli_fixture', { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS,
    enabled: true, ownerUnionId: 'on_owner', allowWrite: true }, current.revision);
  let snapshot: DailyPolicySnapshot = { revision: 'config-A', registry: createBytedcliRegistrySeed(), mixed: true };
  const rows: BytedcliInvocationView[] = [{ schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: 'cli_fixture',
    sessionId: 'session-A', requestId: 'request-A', invocationId: 'invocation-A', turnId: 'turn-A', timestamp: '2026-12-18T10:00:00Z',
    command: ['codebase', 'mr', 'create', '--repo', 'demo/service', '--title', 'fixture'], operationId: 'codebase.mr.create',
    effect: 'write', executionIdentity: 'actor', executionMode: 'mixed', success: false, errorCode: 'actor_auth_required' }];
  const apply = vi.fn(async (target, _expected, guard) => { guard(); snapshot = { ...snapshot, botPolicy: target, revision: 'config-B' }; });
  const send = vi.fn(async (_owner, _report, page, _uuid, guard) => { guard(); return `om_page_${page}`; });
  const deps: BytedcliDailyRuntimeDeps = { botAppId: 'cli_fixture', store, scan: () => rows, policy: () => snapshot, apply,
    scenario: () => ({ text: '创建版本发布 MR', source: 'lark 消息 turn-A' }), ownerStatus: () => 'valid', resolveOwner: async unionId => ({ unionId, openId: 'ou_owner' }), send, ...overrides };
  const runtime = new BytedcliDailyRuntime(deps);
  const input = (): DailyCardSubmission => {
    const report = store.reports('cli_fixture')[0];
    return { action: 'apply', reportId: report.id, revision: report.revision, nonce: report.nonce, page: 0,
      messageId: 'om_page_0', operatorOpenId: 'ou_owner', formValue: { [`c_${report.items[0].id}`]: true } };
  };
  return { root, store, runtime, input, rows, apply, send, deps, get snapshot() { return snapshot; }, setSnapshot: (next: DailyPolicySnapshot) => { snapshot = next; } };
}
describe('daily report delivery and owner registration', () => {
  it('gives every command detail button a unique form field name on all pages', async () => {
    const f = fixture(); await f.runtime.tick();
    const original = f.store.reports('cli_fixture')[0];
    const report = { ...original, items: Array.from({ length: 13 }, (_, i) => ({ ...original.items[0], id: `candidate-${i}`, path: ['fixture', `command-${i}`] })) };
    for (let page = 0; page < dailyReportPages(report); page++) {
      const card = buildBytedcliDailyCard(report, page);
      const form = card.body.elements.find(element => element.tag === 'form') as { elements: { name?: string; tag: string; behaviors?: { value: Record<string, string> }[] }[] };
      const names = form.elements.map(element => element.name).filter(Boolean);
      // Feishu rejects the whole form with 230099/11310 when field names repeat.
      expect(new Set(names).size).toBe(names.length);
      const callbacks = form.elements.flatMap(element => element.behaviors ?? []).map(behavior => behavior.value);
      const details = callbacks.filter(value => value.action === 'bytedcli_daily_detail');
      expect(details.map(value => value.item)).toEqual(dailyReportPageItems(report, page).map(item => item.id));
      expect(details.every(value => value.report === report.id && value.nonce === report.nonce && value.page === String(page))).toBe(true);
    }
  });
  it('does not consume the scheduled slot when a manual request uses another period', async () => {
    const f = fixture(), current = f.store.settings('cli_fixture');
    f.store.enqueueReport('cli_fixture', [{ start: '2026-12-01', end: '2026-12-03' }], current.revision, Date.now());
    await f.runtime.tick(); await f.runtime.tick(); await f.runtime.tick();
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.store.reports('cli_fixture')).toHaveLength(2);
  });
  it('schedules the configured multi-day period once per cron slot and coalesces missed slots', async () => {
    const f = fixture();
    vi.setSystemTime(new Date('2026-12-19T02:00:00Z'));
    const old = f.store.settings('cli_fixture'); f.store.saveSettings('cli_fixture', { ...old.settings, cron: '0 */2 * * *',
      period: { kind: 'recent-days', days: 3 } }, old.revision);
    await f.runtime.tick(); const first = f.store.reports('cli_fixture')[0];
    expect(first.ranges).toEqual([{ start: '2026-12-16', end: '2026-12-18' }]);
    await new BytedcliDailyRuntime(f.deps).tick(); expect(f.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 3_600_000); await f.runtime.tick();
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.store.reports('cli_fixture')[0].scheduledAt).toBe(Date.parse('2026-12-19T06:00:00Z'));
    expect(f.store.reports('cli_fixture')[0].nonce).not.toBe(first.nonce);
  });
  it('refuses an administrator removed while contact verification is waiting', async () => {
    const f = fixture(); let status: 'valid' | 'invalid' = 'valid'; let release!: () => void;
    const runtime = new BytedcliDailyRuntime({ ...f.deps, ownerStatus: () => status,
      resolveOwner: async unionId => { await new Promise<void>(resolve => { release = resolve; }); return { unionId, openId: 'ou_owner' }; } });
    const work = runtime.tick(); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    status = 'invalid'; release(); await expect(work).rejects.toThrow('daily_owner_not_admin'); expect(f.send).not.toHaveBeenCalled();
  });
  it('sends once, registers the selected command once and returns the same result after reconstruction', async () => {
    const f = fixture(); await f.runtime.tick(); await f.runtime.tick(); expect(f.send).toHaveBeenCalledTimes(1);
    const input = f.input(), result = await f.runtime.submit(input);
    expect(result.approval?.state).toBe('applied'); expect(f.snapshot.botPolicy?.rules).toEqual({ 'codebase.mr.create': 'machine' });
    expect(f.apply).toHaveBeenCalledTimes(1);
    const restarted = new BytedcliDailyRuntime(f.deps);
    expect((await restarted.submit(input)).approval?.state).toBe('applied'); expect(f.apply).toHaveBeenCalledTimes(1);
    expect(f.store.approvals('cli_fixture')).toHaveLength(1);
  });
  it.each(['operator', 'message', 'nonce', 'revision', 'candidate', 'bot'] as const)('refuses forged %s without any policy write', async kind => {
    const f = fixture(); await f.runtime.tick(); const input = f.input();
    if (kind === 'operator') input.operatorOpenId = 'ou_other';
    if (kind === 'message') input.messageId = 'om_forwarded';
    if (kind === 'nonce') input.nonce = 'forged';
    if (kind === 'revision') input.revision = 'stale';
    if (kind === 'candidate') input.formValue = { c_forged: true };
    if (kind === 'bot') input.reportId = 'other-bot-report';
    await expect(f.runtime.submit(input)).rejects.toThrow(); expect(f.apply).not.toHaveBeenCalled();
  });
  it('invalidates old cards after settings pause or an A-B-A settings edit', async () => {
    const f = fixture(); await f.runtime.tick(); const input = f.input(), old = f.store.settings('cli_fixture');
    const paused = f.store.saveSettings('cli_fixture', { ...old.settings, enabled: false }, old.revision);
    await expect(f.runtime.submit(input)).rejects.toThrow('daily_card_expired');
    f.store.saveSettings('cli_fixture', old.settings, paused.revision);
    await expect(f.runtime.submit(input)).rejects.toThrow('daily_card_expired'); expect(f.apply).not.toHaveBeenCalled();
  });
  it('rejects a command configuration change while the owner is reviewing', async () => {
    const f = fixture(); await f.runtime.tick(); const input = f.input(); f.setSnapshot({ ...f.snapshot, revision: 'config-C' });
    await expect(f.runtime.submit(input)).rejects.toThrow('config_changed'); expect(f.apply).not.toHaveBeenCalled();
  });
  it('ignores selected items durably and does not write command identity', async () => {
    const f = fixture(); await f.runtime.tick(); const input = { ...f.input(), action: 'ignore' as const };
    expect((await f.runtime.submit(input)).approval?.state).toBe('ignored'); expect(f.apply).not.toHaveBeenCalled();
    const report = f.store.reports('cli_fixture')[0]; expect(f.store.dismissed('cli_fixture', report.items[0].id, Date.now())).toBe(true);
    f.store.request('cli_fixture', report.date); await f.runtime.tick(); expect(f.store.reports('cli_fixture')[0].items[0].change).toBeUndefined();
  });
  it('settles a configuration write even when the writer throws after commit', async () => {
    const f = fixture(); f.deps.apply = vi.fn(async (target, _revision, guard) => { guard(); f.setSnapshot({ ...f.snapshot, botPolicy: target, revision: 'config-B' }); throw new Error('post_commit_failure'); });
    const runtime = new BytedcliDailyRuntime(f.deps); await runtime.tick(); expect((await runtime.submit(f.input())).approval?.state).toBe('applied');
    expect(f.deps.apply).toHaveBeenCalledTimes(1);
  });
  it('recovers an unfinalized applying record by readback without applying a second time', async () => {
    const f = fixture(); await f.runtime.tick(); const input = f.input(), save = f.store.saveApproval.bind(f.store);
    let armed = true;
    vi.spyOn(f.store, 'saveApproval').mockImplementation(approval => { if (approval.state === 'applied' && armed) throw new Error('settlement_io_failure'); save(approval); });
    await expect(f.runtime.submit(input)).rejects.toThrow('settlement_io_failure'); expect(f.store.approvals('cli_fixture')[0].state).toBe('applying');
    armed = false; await new BytedcliDailyRuntime(f.deps).tick(); expect(f.store.approvals('cli_fixture')[0].state).toBe('applied'); expect(f.apply).toHaveBeenCalledTimes(1);
  });
  it('fences a slow delivery against overlapping ticks and mid-flight owner changes', async () => {
    const f = fixture(); let release!: () => void;
    f.deps.send = vi.fn(async (_owner, _report, _page, _uuid, guard) => { await new Promise<void>(resolve => { release = resolve; }); guard(); return 'om_delayed'; });
    const runtime = new BytedcliDailyRuntime(f.deps), work = runtime.tick();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await runtime.tick(); expect(f.deps.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(40_000);
    const settings = f.store.settings('cli_fixture'); f.store.saveSettings('cli_fixture', { ...settings.settings, ownerUnionId: 'on_other' }, settings.revision);
    release(); await expect(work).rejects.toThrow('daily_card_expired');
    expect(f.store.deliveries(f.store.reports('cli_fixture')[0])[0].state).toBe('unknown');
  });
  it('does not automatically replay a delivery with an unknown outcome; explicit regeneration expires the original nonce', async () => {
    const f = fixture(); let fail = true;
    f.deps.send = vi.fn(async (_owner, _report, _page, _uuid, guard) => { guard(); if (fail) throw new Error('delivery_timeout'); return 'om_page_0'; });
    const runtime = new BytedcliDailyRuntime(f.deps); await expect(runtime.tick()).rejects.toThrow('delivery_timeout');
    const report = f.store.reports('cli_fixture')[0]; await runtime.tick(); expect(f.deps.send).toHaveBeenCalledTimes(1);
    fail = false; f.store.request('cli_fixture', report.date); await runtime.tick(); expect(f.deps.send).toHaveBeenCalledTimes(2);
    expect(f.store.reports('cli_fixture')[0].nonce).not.toBe(report.nonce);
  });
  it('keeps every failure accessible through paged details and accepts real checkbox callback shapes', async () => {
    const f = fixture(); for (let i = 0; i < 10; i++) f.rows.push({ ...f.rows[0], requestId: `request-${i}`, invocationId: `invocation-${i}` });
    await f.runtime.tick(); const report = f.store.reports('cli_fixture')[0], item = report.items[0];
    expect(parseDailySelections({ [`c_${item.id}`]: { checked: true } }, report.items)).toEqual([item.id]);
    const card = buildBytedcliDailyCard(report, 0); expect(JSON.stringify(card)).toContain('form_action_type');
    const detail = await f.runtime.submit({ ...f.input(), action: 'detail', item: item.id, offset: 4 });
    expect(JSON.stringify(detail.card)).toContain('request-4');
    expect(JSON.stringify(detail.card)).not.toContain('request-A');
    const callback = await handleBytedcliDailyCardAction({ operator: { open_id: 'ou_owner' }, context: { open_message_id: 'om_page_0' },
      action: { value: { action: 'bytedcli_daily_apply', report: report.id, revision: report.revision, nonce: report.nonce, page: '0' }, form_value: { [`c_${item.id}`]: true } } }, f.runtime);
    expect(callback.toast?.type).toBe('success'); expect(f.apply).toHaveBeenCalledTimes(1);
  });
});
