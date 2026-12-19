import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliDailyStore } from '../src/services/bytedcli-daily-store.js';
import { BytedcliDailyRuntime, type BytedcliDailyRuntimeDeps, type DailyCardSubmission } from '../src/services/bytedcli-daily-runtime.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { buildBytedcliDailyReport, DEFAULT_BYTEDCLI_DAILY_SETTINGS, type DailyPolicySnapshot } from '../src/core/bytedcli-daily-report.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';
import { adminListFingerprint, writeBotAdminUnions } from '../src/services/bot-admin-unions-store.js';
import { reportOwnerStatus } from '../src/services/bytedcli-report-admins.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const roots: string[] = [], stores: BytedcliDailyStore[] = [];
const bot = 'cli_review_fixture';
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  stores.splice(0).forEach(store => store.close());
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
function fixture(initialTime = '2026-12-19T01:00:00Z') {
  vi.useFakeTimers(); vi.setSystemTime(new Date(initialTime));
  const root = mkdtempSync(join(tmpdir(), 'scheduled-report-review-')); roots.push(root);
  const store = new BytedcliDailyStore(join(root, 'report-store')); stores.push(store);
  const users = ['admin@example.test'];
  const botsFile = join(root, 'bots.json');
  writeFileSync(botsFile, JSON.stringify([{ larkAppId: bot, larkAppSecret: 'fixture', allowedUsers: users, cliId: 'codex' }]));
  vi.stubEnv('BOTS_CONFIG', botsFile);
  const setAdmins = (admins: string[], exact = true) => writeBotAdminUnions(root, bot,
    { fingerprint: adminListFingerprint(users), admins, exact, updatedAt: Date.now() });
  setAdmins(['on_owner']);
  const current = store.settings(bot);
  store.saveSettings(bot, { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS, enabled: true, ownerUnionId: 'on_owner', allowWrite: true }, current.revision);
  let snapshot: DailyPolicySnapshot = { revision: 'config-A', registry: createBytedcliRegistrySeed(), mixed: true };
  const rows: BytedcliInvocationView[] = [{ schema: 'botmux.bytedcli-invocation.v1', phase: 'result', botAppId: bot,
    sessionId: 'session-A', requestId: 'request-A', invocationId: 'invocation-A', timestamp: '2026-12-18T10:00:00Z',
    startedAt: '2026-12-18T10:00:00Z', command: ['codebase', 'mr', 'create', '--repo', 'demo/service', '--title', 'fixture'],
    operationId: 'codebase.mr.create', effect: 'write', executionIdentity: 'actor', executionMode: 'mixed', success: false }];
  const apply = vi.fn<BytedcliDailyRuntimeDeps['apply']>(async (target, expected, guard) => {
    guard(); if (snapshot.revision !== expected) throw new Error('config_changed');
    snapshot = { ...snapshot, botPolicy: target, revision: 'config-applied' };
  });
  const send = vi.fn<BytedcliDailyRuntimeDeps['send']>(async (_owner, _report, page, _uuid, guard) => { guard(); return `om_review_${page}`; });
  const deps: BytedcliDailyRuntimeDeps = { botAppId: bot, store, scan: () => rows, policy: () => snapshot,
    apply, send, scenario: () => ({ text: 'fixture scene' }), ownerStatus: union => reportOwnerStatus(root, bot, union),
    resolveOwner: async unionId => ({ unionId, openId: 'ou_owner' }) };
  const input = (): DailyCardSubmission => {
    const report = store.reports(bot)[0];
    return { action: 'apply', reportId: report.id, revision: report.revision, nonce: report.nonce, page: 0,
      messageId: 'om_review_0', operatorOpenId: 'ou_owner', formValue: { [`c_${report.items[0].id}`]: true } };
  };
  return { root, store, rows, deps, input, setAdmins, send, apply, runtime: new BytedcliDailyRuntime(deps), snapshot: () => snapshot,
    setSnapshot: (next: DailyPolicySnapshot) => { snapshot = next; },
    editSettings: (change: Partial<typeof DEFAULT_BYTEDCLI_DAILY_SETTINGS>) => {
      const old = store.settings(bot); return store.saveSettings(bot, { ...old.settings, ...change }, old.revision);
    },
    build: (date: string, scheduledAt?: number, ranges?: Array<{ start: string; end: string }>) => buildBytedcliDailyReport({ botAppId: bot, date, settings: store.settings(bot).settings,
      settingsRevision: store.settings(bot).revision, snapshot, rows, now: Date.now(), scenario: () => ({ text: 'fixture scene' }),
      ...(ranges ? { ranges } : {}),
      ...(scheduledAt !== undefined ? { scheduledAt } : {}) }) };
}

describe('scheduled report durable adversarial sequences', () => {
  it('recovers the latest weekly slot on the next day when settings committed but no cursor exists', async () => {
    const f = fixture('2026-12-18T00:00:00Z');
    f.editSettings({ cron: '0 9 * * 5', period: { kind: 'recent-days', days: 3 } });
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    await new BytedcliDailyRuntime(f.deps).tick();
    expect(f.store.reports(bot)[0]).toMatchObject({ scheduledAt: Date.parse('2026-12-18T01:00:00Z'),
      ranges: [{ start: '2026-12-15', end: '2026-12-17' }] });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('rechecks the real administrator roster after a slow approval writer waits', async () => {
    const f = fixture(), entered = deferred(), gate = deferred();
    f.deps.apply = vi.fn(async (target, _expected, guard) => {
      entered.release(); await gate.promise; guard();
      f.setSnapshot({ ...f.snapshot(), botPolicy: target, revision: 'config-applied' });
    });
    await f.runtime.tick();
    const work = f.runtime.submit(f.input()); await entered.promise;
    await vi.advanceTimersByTimeAsync(65_000);
    f.setAdmins([]);
    expect(reportOwnerStatus(f.root, bot, 'on_owner')).toBe('invalid');
    gate.release(); await work;
    expect(f.snapshot().botPolicy).toBeUndefined();
    expect(f.store.approvals(bot)[0]).not.toMatchObject({ state: 'applied' });
  });

  it('refuses recovery of an uncommitted applying record after its owner loses administrator membership', async () => {
    const f = fixture(); await f.runtime.tick();
    f.deps.apply = vi.fn(async () => { throw new Error('writer_pre_commit_failure'); });
    const save = f.store.saveApproval.bind(f.store);
    vi.spyOn(f.store, 'saveApproval').mockImplementation(approval => {
      if (approval.state === 'failed') throw new Error('settlement_io_failure');
      save(approval);
    });
    await expect(f.runtime.submit(f.input())).rejects.toThrow('settlement_io_failure');
    expect(f.store.approvals(bot)[0].state).toBe('applying');
    vi.restoreAllMocks();
    f.deps.apply = f.apply; f.setAdmins([]);
    await expect(new BytedcliDailyRuntime(f.deps).tick()).rejects.toThrow('daily_owner_not_admin');
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.snapshot().botPolicy).toBeUndefined();
  });

  it('rolls back replacement, deliveries, schedule and request confirmation when the final durable guard fails', () => {
    const f = fixture(), original = f.store.saveReport(f.build('2026-12-18'));
    f.store.delivery(original, { page: 0, state: 'sent', messageId: 'om_original' });
    const settings = f.store.settings(bot), request = f.store.enqueueReport(bot,
      [{ start: '2026-12-18', end: '2026-12-18' }], settings.revision, Date.now());
    const previousCursor = f.store.schedule(bot, settings.revision);
    const scheduled = { at: Date.now(), wall: '2026-12-19T09:00' };
    expect(() => f.store.saveReport({ ...f.build('2026-12-18'), failures: 2 }, true,
      { scheduled, request: request.token, guard: () => { if (f.store.report(original.id)?.nonce !== original.nonce) throw Error('final_guard_failure'); } }))
      .toThrow('final_guard_failure');
    expect(f.store.report(original.id)).toEqual(original);
    expect(f.store.deliveries(original)).toEqual([{ page: 0, state: 'sent', messageId: 'om_original', error: null }]);
    expect(f.store.schedule(bot, settings.revision)).toEqual(previousCursor);
    expect(f.store.requestedReport(bot)).toEqual(request);
  });

  it('recovers a legacy delivered report and legacy request without changing settings revision or duplicating the delivery', async () => {
    const f = fixture(), db = openDatabaseSyncOrThrow(join(f.store.root, 'daily.sqlite'));
    const legacy = { enabled: true, ownerUnionId: 'on_owner', time: '09:00', timezone: 'Asia/Shanghai', allowWrite: true, allowUnknown: false };
    db.prepare('UPDATE settings SET body=? WHERE bot=?').run(JSON.stringify(legacy), bot); db.close();
    const before = f.store.settings(bot), old = f.store.saveReport(f.build('2026-12-18'));
    f.store.delivery(old, { page: 0, state: 'sent', messageId: 'om_legacy' });
    await new BytedcliDailyRuntime(f.deps).tick();
    expect(f.store.settings(bot).revision).toBe(before.revision);
    expect(f.store.report(old.id)?.nonce).toBe(old.nonce); expect(f.send).not.toHaveBeenCalled();
    expect(f.store.schedule(bot, before.revision)?.at).toBe(Date.now());
    f.store.request(bot, '2026-12-17');
    await new BytedcliDailyRuntime(f.deps).tick();
    expect(f.store.requested(bot)).toBeUndefined(); expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.store.reports(bot).map(report => report.date)).toContain('2026-12-17');
  });

  it('coalesces several cron slots while delivery waits and rejects duplicates after restart and clock rollback', async () => {
    const f = fixture(), gate = deferred(), entered = deferred();
    f.editSettings({ cron: '* * * * *' });
    f.deps.send = vi.fn(async (_owner, _report, _page, _uuid, guard) => {
      entered.release(); await gate.promise; guard(); return 'om_slow';
    });
    const work = f.runtime.tick(); await entered.promise;
    await vi.advanceTimersByTimeAsync(3 * 60_000); await f.runtime.tick();
    await expect(new BytedcliDailyRuntime(f.deps).tick()).rejects.toThrow('daily_busy');
    gate.release(); await work;
    await f.runtime.tick(); await new BytedcliDailyRuntime(f.deps).tick();
    const latest = f.store.reports(bot)[0];
    expect(latest.scheduledAt).toBe(Date.parse('2026-12-19T01:03:00Z'));
    expect(f.deps.send).toHaveBeenCalledTimes(2);
    vi.setSystemTime(new Date('2026-12-19T01:02:00Z'));
    await new BytedcliDailyRuntime(f.deps).tick();
    expect(f.store.report(latest.id)?.nonce).toBe(latest.nonce);
    expect(f.deps.send).toHaveBeenCalledTimes(2);
  });

  it('recovers pending reports beyond the latest thirty summaries while they remain within the approval window', async () => {
    const f = fixture('2026-12-18T00:00:00Z');
    const period = { start: '2026-12-01', end: '2026-12-01' };
    const settings = f.editSettings({ period: { kind: 'custom', ranges: [period] } });
    vi.setSystemTime(new Date('2026-12-19T00:00:00Z'));
    const scheduled = { at: Date.parse('2026-12-18T01:00:00Z'), wall: '2026-12-18T09:00' };
    const pending = f.store.saveReport(f.build('2026-12-01', scheduled.at, [period]), false, { scheduled });
    f.deps.send = vi.fn(async () => { throw Error('delivery_timeout'); });
    for (let index = 0; index < 30; index++) {
      vi.setSystemTime(new Date(Date.parse('2026-12-19T00:00:01Z') + index * 1000));
      f.store.enqueueReport(bot, [{ start: '2026-11-01', end: `2026-11-${String(index + 1).padStart(2, '0')}` }], settings.revision, Date.now());
      await expect(f.runtime.tick()).rejects.toThrow('delivery_timeout');
    }
    f.deps.send = f.send;
    await new BytedcliDailyRuntime(f.deps).tick();
    expect(f.store.deliveries(pending)).toMatchObject([{ state: 'sent' }]);
    expect(f.send).toHaveBeenCalledTimes(1);
  });
});
