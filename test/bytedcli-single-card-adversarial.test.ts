import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliDailyStore, type DailyDeliveryState } from '../src/services/bytedcli-daily-store.js';
import { BytedcliDailyRuntime, type BytedcliDailyRuntimeDeps, type DailyCardSubmission } from '../src/services/bytedcli-daily-runtime.js';
import { buildBytedcliDailyReport, DEFAULT_BYTEDCLI_DAILY_SETTINGS, type BytedcliDailyReport, type DailyPolicySnapshot } from '../src/core/bytedcli-daily-report.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { dailyReportPageItems, dailyReportPages } from '../src/im/lark/bytedcli-daily-card.js';
import { handleBytedcliDailyCardAction } from '../src/im/lark/bytedcli-daily-card-handler.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';

const roots: string[] = [], stores: BytedcliDailyStore[] = [];
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks();
  stores.splice(0).forEach(store => store.close());
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
function fixture() {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-19T01:00:00Z'));
  const root = mkdtempSync(join(tmpdir(), 'single-card-adversarial-')); roots.push(root);
  const store = new BytedcliDailyStore(root); stores.push(store);
  const initial = store.settings('cli_fixture');
  store.saveSettings('cli_fixture', { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS, enabled: true, ownerUnionId: 'on_owner', allowWrite: true }, initial.revision);
  let snapshot: DailyPolicySnapshot = { revision: 'config-A', registry: createBytedcliRegistrySeed(), mixed: true };
  const rows: BytedcliInvocationView[] = Array.from({ length: 20 }, (_, i) => ({
    schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: 'cli_fixture', sessionId: 'session-fixture',
    requestId: `request-${i}`, invocationId: `invocation-${i}`, startedAt: '2026-12-18T10:00:00Z', timestamp: '2026-12-18T10:00:00Z',
    command: i ? ['fixture', `command-${i}`] : ['codebase', 'mr', 'create', '--repo', 'demo/service'],
    operationId: i ? undefined : 'codebase.mr.create', executionIdentity: 'actor', executionMode: 'mixed', effect: 'write',
    success: false, errorCode: 'actor_auth_required',
  }));
  const apply = vi.fn<BytedcliDailyRuntimeDeps['apply']>(async (target, expected, guard) => {
    guard(); if (snapshot.revision !== expected) throw new Error('config_changed');
    snapshot = { ...snapshot, botPolicy: target, revision: 'config-applied' };
  });
  const send = vi.fn<BytedcliDailyRuntimeDeps['send']>(async (_owner, _report, _page, _uuid, guard) => { guard(); return 'om_summary'; });
  const deps: BytedcliDailyRuntimeDeps = { botAppId: 'cli_fixture', store, scan: () => rows, policy: () => snapshot, apply, send,
    scenario: () => ({ text: 'Fixture scenario' }), ownerStatus: () => 'valid',
    resolveOwner: async unionId => ({ unionId, openId: 'ou_owner' }) };
  const peer = () => { const other = new BytedcliDailyStore(root); stores.push(other); return other; };
  const edit = (change: Partial<typeof DEFAULT_BYTEDCLI_DAILY_SETTINGS>) => {
    const current = store.settings('cli_fixture'); return store.saveSettings('cli_fixture', { ...current.settings, ...change }, current.revision);
  };
  return { root, store, peer, deps, rows, send, apply, runtime: new BytedcliDailyRuntime(deps), edit,
    snapshot: () => snapshot, setSnapshot: (next: DailyPolicySnapshot) => { snapshot = next; } };
}
function seedLegacy(f: ReturnType<typeof fixture>) {
  const settings = f.edit({ cron: '0 10 * * *' });
  const dirty = f.store.ingest('cli_fixture', settings.settings.timezone, f.rows); f.store.clearDirty('cli_fixture', dirty);
  return f.store.saveReport(buildBytedcliDailyReport({ botAppId: 'cli_fixture', date: '2026-12-18', settings: settings.settings,
    settingsRevision: settings.revision, snapshot: f.snapshot(), rows: f.rows, now: Date.now(), scenario: f.deps.scenario, deliveryMode: 'legacy-paged' }));
}
function input(report: BytedcliDailyReport, page = 0): DailyCardSubmission {
  return { action: 'summary', reportId: report.id, revision: report.revision, nonce: report.nonce, page,
    messageId: 'om_summary', operatorOpenId: 'ou_owner' };
}
function callback(f: ReturnType<typeof fixture>, report: BytedcliDailyReport, page: number, patch: Record<string, string> = {}, messageId = 'om_summary', operator = 'ou_owner') {
  return handleBytedcliDailyCardAction({ operator: { open_id: operator }, context: { open_message_id: messageId },
    action: { value: { action: 'bytedcli_daily_page', report: report.id, revision: report.revision, nonce: report.nonce,
      page: String(page), target: String(page), ...patch } } }, f.runtime);
}

describe('single-card migration and owner boundary adversarial sequences', () => {
  it('rolls back the report replacement when deleting legacy delivery rows fails, then recovers once', async () => {
    const f = fixture(), old = seedLegacy(f); f.store.delivery(old, { page: 0, state: 'pending' });
    const db = openDatabaseSyncOrThrow(join(f.root, 'daily.sqlite'));
    try {
      db.exec("CREATE TRIGGER reject_delivery_delete BEFORE DELETE ON deliveries BEGIN SELECT RAISE(ABORT, 'delivery_delete_failed'); END");
      await expect(f.runtime.tick()).rejects.toThrow('delivery_delete_failed');
      const peer = f.peer(); expect(peer.report(old.id)).toEqual(old);
      expect(peer.deliveries(old)).toMatchObject([{ page: 0, state: 'pending' }]); expect(f.send).not.toHaveBeenCalled();
      db.exec('DROP TRIGGER reject_delivery_delete');
      await new BytedcliDailyRuntime({ ...f.deps, store: peer }).tick();
      const latest = peer.report(old.id)!; expect(latest.deliveryMode).toBe('single-card'); expect(latest.nonce).not.toBe(old.nonce);
      expect(peer.deliveries(latest)).toMatchObject([{ page: 0, state: 'sent', messageId: 'om_summary' }]);
      await new BytedcliDailyRuntime(f.deps).tick(); expect(f.send).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });

  it('rolls back a conversion if the configuration changes after the report update and before commit', async () => {
    const f = fixture(), old = seedLegacy(f); f.store.delivery(old, { page: 0, state: 'pending' });
    f.deps.policy = () => f.store.report(old.id)?.deliveryMode === 'single-card' ? { ...f.snapshot(), revision: 'config-human' } : f.snapshot();
    await expect(f.runtime.tick()).rejects.toThrow('config_changed');
    const peer = f.peer(); expect(peer.report(old.id)).toEqual(old);
    expect(peer.deliveries(old)).toMatchObject([{ page: 0, state: 'pending' }]); expect(f.send).not.toHaveBeenCalled();
  });

  it('rechecks durable evidence inserted between the initial delivery read and conversion', async () => {
    const f = fixture(), old = seedLegacy(f), adopt = f.store.adoptSingleCardReport.bind(f.store);
    vi.spyOn(f.store, 'adoptSingleCardReport').mockImplementation((report, guard) => {
      f.store.delivery(old, { page: 0, state: 'sent', messageId: 'om_legacy' }); return adopt(report, guard);
    });
    await f.runtime.tick(); expect(f.store.report(old.id)).toEqual(old); expect(f.send).not.toHaveBeenCalled();
    await f.runtime.submit({ ...input(old), messageId: 'om_legacy' });
    await expect(f.runtime.submit(input(old, 1))).rejects.toThrow('daily_card_expired');
  });

  it.each(['sent', 'sending', 'unknown'] satisfies DailyDeliveryState[])('preserves %s legacy evidence and rejects binding it to another page', async state => {
    const f = fixture(), old = seedLegacy(f);
    f.store.delivery(old, { page: 0, state, ...(state === 'sent' ? { messageId: 'om_legacy' } : {}) });
    f.store.delivery(old, { page: 1, state: 'pending' });
    await new BytedcliDailyRuntime({ ...f.deps, store: f.peer() }).tick();
    expect(f.send).not.toHaveBeenCalled(); expect(f.store.report(old.id)).toEqual(old);
    expect(f.store.deliveries(old)).toMatchObject([{ page: 0, state: state === 'sending' ? 'unknown' : state }, { page: 1, state: 'pending' }]);
    await expect(f.runtime.submit({ ...input(old, 1), messageId: 'om_legacy' })).rejects.toThrow('daily_card_expired');
    f.store.request('cli_fixture', old.date); await f.runtime.tick();
    const next = f.store.report(old.id)!; expect(next.deliveryMode).toBe('single-card'); expect(next.nonce).not.toBe(old.nonce);
    expect(f.send).toHaveBeenCalledTimes(1); await expect(f.runtime.submit({ ...input(old), messageId: 'om_legacy' })).rejects.toThrow('daily_card_expired');
  });

  it('keeps legacy message bindings when rescanning changes audit metadata but leaves report content unchanged', async () => {
    const f = fixture(), old = seedLegacy(f);
    f.store.delivery(old, { page: 0, state: 'sent', messageId: 'om_legacy' });
    f.rows[0] = { ...f.rows[0], durationMs: 1000 };
    await f.runtime.tick(); expect(f.store.report(old.id)).toEqual(old); expect(f.send).not.toHaveBeenCalled();
    await f.runtime.submit({ ...input(old), messageId: 'om_legacy' });
  });

  it('turns a genuine late result correction of a legacy report into exactly one new message and expires old callbacks', async () => {
    const f = fixture(), old = seedLegacy(f); f.store.delivery(old, { page: 0, state: 'sent', messageId: 'om_legacy' });
    f.rows[0] = { ...f.rows[0], success: true }; await f.runtime.tick();
    const next = f.store.report(old.id)!; expect(next).toMatchObject({ deliveryMode: 'single-card', failures: old.failures - 1, successes: 1 });
    expect(next.nonce).not.toBe(old.nonce); expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.store.deliveries(next)).toMatchObject([{ page: 0, state: 'sent', messageId: 'om_summary' }]);
    await expect(f.runtime.submit({ ...input(old), messageId: 'om_legacy' })).rejects.toThrow('daily_card_expired');
    await new BytedcliDailyRuntime({ ...f.deps, store: f.peer() }).tick(); expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each(['pause', 'owner', 'config'] as const)('refuses a converted report after a human %s edit during owner resolution', async change => {
    const f = fixture(), old = seedLegacy(f), entered = deferred(), gate = deferred();
    f.deps.resolveOwner = async unionId => { entered.release(); await gate.promise; return { unionId, openId: 'ou_owner' }; };
    const work = f.runtime.tick(); void work.catch(() => {}); await entered.promise;
    expect(f.store.report(old.id)?.deliveryMode).toBe('single-card');
    await vi.advanceTimersByTimeAsync(95_000); await f.runtime.tick();
    await expect(new BytedcliDailyRuntime({ ...f.deps, store: f.peer() }).tick()).rejects.toThrow('daily_busy');
    if (change === 'config') f.setSnapshot({ ...f.snapshot(), revision: 'config-human' });
    else f.edit(change === 'pause' ? { enabled: false } : { ownerUnionId: 'on_replacement' });
    gate.release(); await expect(work).rejects.toThrow(change === 'config' ? 'config_changed' : 'daily_card_expired');
    expect(f.send).not.toHaveBeenCalled(); expect(f.store.deliveries(f.store.report(old.id)!)).toHaveLength(0);
  });

  it('retains sending as unknown without replay when the successful send receipt cannot be persisted', async () => {
    const f = fixture(), delivery = f.store.delivery.bind(f.store); let failing = true;
    vi.spyOn(f.store, 'delivery').mockImplementation((report, next) => {
      if (failing && next.state !== 'sending') throw new Error('receipt_db_failed'); delivery(report, next);
    });
    await expect(f.runtime.tick()).rejects.toThrow('receipt_db_failed');
    const report = f.store.reports('cli_fixture')[0]; expect(f.store.deliveries(report)[0].state).toBe('sending');
    failing = false; await new BytedcliDailyRuntime({ ...f.deps, store: f.peer() }).tick();
    expect(f.store.deliveries(report)).toMatchObject([{ page: 0, state: 'unknown' }]); expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each(['config', 'pause', 'owner', 'admin'] as const)('settles an unresolved single-card send after an intervening human %s edit without transport replay', async change => {
    const f = fixture(), delivery = f.store.delivery.bind(f.store); let failing = true;
    vi.spyOn(f.store, 'delivery').mockImplementation((report, next) => {
      if (failing && next.state !== 'sending') throw new Error('receipt_db_failed'); delivery(report, next);
    });
    await expect(f.runtime.tick()).rejects.toThrow('receipt_db_failed');
    const report = f.store.reports('cli_fixture')[0]; expect(f.store.deliveries(report)[0].state).toBe('sending');
    failing = false; await vi.advanceTimersByTimeAsync(60_000);
    if (change === 'config') f.setSnapshot({ ...f.snapshot(), revision: 'config-human' });
    else if (change === 'admin') f.deps.ownerStatus = () => 'invalid';
    else f.edit(change === 'pause' ? { enabled: false } : { ownerUnionId: 'on_replacement' });
    await new BytedcliDailyRuntime({ ...f.deps, store: f.peer() }).tick().catch(() => {});
    expect(f.store.deliveries(report)).toMatchObject([{ page: 0, state: 'unknown' }]); expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each(['config', 'pause', 'owner', 'admin'] as const)('settles legacy sending after a human %s edit while preserving sent anchors and the old nonce', async change => {
    const f = fixture(), old = seedLegacy(f);
    f.store.delivery(old, { page: 0, state: 'sending' }); f.store.delivery(old, { page: 1, state: 'sent', messageId: 'om_legacy_1' });
    await vi.advanceTimersByTimeAsync(60_000);
    if (change === 'config') f.setSnapshot({ ...f.snapshot(), revision: 'config-human' });
    else if (change === 'admin') f.deps.ownerStatus = () => 'invalid';
    else f.edit(change === 'pause' ? { enabled: false } : { ownerUnionId: 'on_replacement' });
    await new BytedcliDailyRuntime({ ...f.deps, store: f.peer() }).tick().catch(() => {});
    expect(f.store.report(old.id)).toEqual(old);
    expect(f.store.deliveries(old)).toMatchObject([{ page: 0, state: 'unknown' }, { page: 1, state: 'sent', messageId: 'om_legacy_1' }]);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('recovers only this bot unresolved reports while reporting is paused', async () => {
    const f = fixture(), own = seedLegacy(f);
    const { nonce: _nonce, revision: _revision, ...raw } = own;
    const other = f.store.saveReport({ ...raw, id: 'other-bot-report', botAppId: 'cli_other' });
    f.store.delivery(own, { page: 0, state: 'sending' }); f.store.delivery(other, { page: 0, state: 'sending' });
    f.edit({ enabled: false }); await new BytedcliDailyRuntime({ ...f.deps, store: f.peer() }).tick();
    expect(f.store.deliveries(own)).toMatchObject([{ page: 0, state: 'unknown' }]);
    expect(f.store.deliveries(other)).toMatchObject([{ page: 0, state: 'sending' }]); expect(f.send).not.toHaveBeenCalled();
  });

  it('checks the same unique message, report nonce, bot and owner on every command page through real callbacks', async () => {
    const f = fixture(); await f.runtime.tick(); const report = f.store.reports('cli_fixture')[0];
    expect(dailyReportPages(report)).toBeGreaterThan(1);
    for (let page = 0; page < dailyReportPages(report); page++) {
      expect((await callback(f, report, page)).card?.type).toBe('raw');
      for (const args of [
        [{}, 'om_forwarded', 'ou_owner'], [{}, 'om_summary', 'ou_other'], [{ nonce: 'stale' }], [{ revision: 'stale' }], [{ report: 'another-bot' }],
      ] as const) {
        const result = await callback(f, report, page, args[0], args[1], args[2]);
        expect(result.card).toBeUndefined(); expect(result.toast?.type).toBe('warning');
      }
      const current = dailyReportPageItems(report, page)[0], other = report.items.find(item => !dailyReportPageItems(report, page).some(i => i.id === item.id))!;
      await expect(f.runtime.submit({ ...input(report, page), action: 'ignore', formValue: { [`c_${other.id}`]: true } })).rejects.toThrow('invalid_daily_selection');
      expect((await f.runtime.submit({ ...input(report, page), action: 'ignore', formValue: { [`c_${current.id}`]: true } })).approval?.state).toBe('ignored');
    }
    expect(f.store.approvals('cli_fixture')).toHaveLength(dailyReportPages(report)); expect(f.apply).not.toHaveBeenCalled(); expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each(['pause', 'owner', 'admin'] as const)('rejects %s during a later page callback before recording any approval', async change => {
    const f = fixture(); await f.runtime.tick(); const report = f.store.reports('cli_fixture')[0], page = dailyReportPages(report) - 1;
    const entered = deferred(), gate = deferred(); let admin = true;
    f.deps.ownerStatus = () => admin ? 'valid' : 'invalid';
    f.deps.resolveOwner = async unionId => { entered.release(); await gate.promise; return { unionId, openId: 'ou_owner' }; };
    const work = f.runtime.submit({ ...input(report, page), action: 'ignore', formValue: { [`c_${dailyReportPageItems(report, page)[0].id}`]: true } });
    void work.catch(() => {}); await entered.promise; await vi.advanceTimersByTimeAsync(65_000);
    if (change === 'admin') admin = false; else f.edit(change === 'pause' ? { enabled: false } : { ownerUnionId: 'on_replacement' });
    gate.release(); await expect(work).rejects.toThrow(change === 'admin' ? 'daily_owner_not_admin' : 'daily_card_expired');
    expect(f.store.approvals('cli_fixture')).toHaveLength(0); expect(f.apply).not.toHaveBeenCalled();
  });
});
