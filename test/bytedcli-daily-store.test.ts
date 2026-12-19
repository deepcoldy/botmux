import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliDailyStore, bytedcliDailyStoreRoot } from '../src/services/bytedcli-daily-store.js';
import { DEFAULT_BYTEDCLI_DAILY_SETTINGS } from '../src/core/bytedcli-daily-report.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { createHash } from 'node:crypto';
const roots: string[] = [], stores: BytedcliDailyStore[] = [];
function fixture() { const root = mkdtempSync(join(tmpdir(), 'daily-store-')); roots.push(root); const store = new BytedcliDailyStore(root); stores.push(store); return { root, store }; }
afterEach(() => { stores.splice(0).forEach(s => s.close()); roots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true })); });
describe('durable bytedcli daily store', () => {
  it('preserves a stored legacy settings revision while projecting cron and periods', () => {
    const { root, store } = fixture(), db = openDatabaseSyncOrThrow(join(root, 'daily.sqlite'));
    const old = { enabled: true, ownerUnionId: 'on_owner', time: '10:15', timezone: 'Asia/Shanghai', allowWrite: false, allowUnknown: false };
    db.prepare('INSERT INTO settings(bot,generation,body) VALUES(?,?,?)').run('cli_fixture', 2, JSON.stringify(old)); db.close();
    expect(store.settings('cli_fixture').settings.cron).toBe('15 10 * * *');
    expect(store.settings('cli_fixture').revision).toBe(createHash('sha256').update(JSON.stringify([2, old])).digest('hex'));
  });
  it('commits reports and schedule cursors together and does not rotate a duplicate slot', () => {
    const { store } = fixture(), settings = store.settings('cli_fixture');
    const raw = { id: 'fixture-report', botAppId: 'cli_fixture', date: '2026-12-18', timezone: 'Asia/Shanghai', ownerUnionId: 'on_owner',
      settingsRevision: settings.revision, configRevision: 'config', generatedAt: 1000, failures: 0, successes: 0, unknown: 0, items: [] };
    const scheduled = { at: 1000, wall: '2026-12-19T09:00' };
    expect(() => store.saveReport(raw, true, { scheduled, guard: () => { if (store.report(raw.id)) throw Error('settings_changed'); } })).toThrow('settings_changed');
    expect(store.report(raw.id)).toBeUndefined(); expect(store.schedule('cli_fixture', settings.revision)).toBeUndefined();
    const saved = store.saveReport(raw, true, { scheduled });
    expect(store.schedule('cli_fixture', settings.revision)).toEqual(scheduled);
    expect(store.saveReport(raw, true, { scheduled }).nonce).toBe(saved.nonce);
  });
  it('does not erase a later manual range request while completing an earlier report', () => {
    const { store } = fixture(), settings = store.settings('cli_fixture');
    const first = store.enqueueReport('cli_fixture', [{ start: '2026-12-01', end: '2026-12-03' }], settings.revision, 1000);
    store.enqueueReport('cli_fixture', [{ start: '2026-12-10', end: '2026-12-12' }], settings.revision, 2000);
    const newer = store.requestedReport('cli_fixture')!;
    const raw = { id: 'fixture-report', botAppId: 'cli_fixture', date: '2026-12-03', timezone: 'Asia/Shanghai', ownerUnionId: 'on_owner',
      settingsRevision: settings.revision, configRevision: 'config', generatedAt: 1000, failures: 0, successes: 0, unknown: 0, items: [], ranges: first.ranges };
    store.saveReport(raw, true, { request: first.token });
    expect(store.requestedReport('cli_fixture')).toEqual(newer);
  });
  it('uses the physical HOME for a host selected through a symlink', () => {
    const { root } = fixture(), alias = join(root, 'home-alias'); symlinkSync(root, alias);
    const selected = bytedcliDailyStoreRoot(alias), actual = new BytedcliDailyStore(selected); stores.push(actual);
    expect(selected).toBe(join(root, '.botmux', 'host-authority', 'bytedcli-daily'));
    expect(actual.settings('cli_fixture').settings.enabled).toBe(false);
  });
  it('serializes settings writers and rejects stale A-B-A forms', () => {
    const { root, store } = fixture(), peer = new BytedcliDailyStore(root); stores.push(peer);
    const first = store.settings('cli_fixture');
    const second = store.saveSettings('cli_fixture', { ...first.settings, cron: '0 10 * * *' }, first.revision);
    peer.saveSettings('cli_fixture', first.settings, second.revision);
    expect(store.settings('cli_fixture').settings).toEqual(first.settings);
    expect(() => store.saveSettings('cli_fixture', first.settings, first.revision)).toThrow('settings_changed');
    expect(statSync(join(root, 'daily.sqlite')).mode & 0o777).toBe(0o600);
  });
  it('uses lease tokens so expired workers cannot release or renew a successor', () => {
    const { root, store } = fixture(), peer = new BytedcliDailyStore(root); stores.push(peer);
    const token = store.acquire('cli_fixture', 1000)!;
    expect(peer.acquire('cli_fixture', 1100)).toBeUndefined();
    const successor = peer.acquire('cli_fixture', 32_000)!;
    expect(successor).toBeTruthy(); expect(store.renew('cli_fixture', token, 32_000)).toBe(false);
    store.release('cli_fixture', token); expect(peer.owns('cli_fixture', successor, 32_000)).toBe(true);
  });
  it('persists requests and settings across connections', () => {
    const { root, store } = fixture(); const initial = store.settings('cli_fixture');
    store.saveSettings('cli_fixture', { ...DEFAULT_BYTEDCLI_DAILY_SETTINGS, enabled: true, ownerUnionId: 'on_owner' }, initial.revision);
    store.request('cli_fixture', '2026-12-18'); const peer = new BytedcliDailyStore(root); stores.push(peer);
    expect(peer.settings('cli_fixture').settings.ownerUnionId).toBe('on_owner'); expect(peer.requested('cli_fixture')).toBe('2026-12-18');
    peer.completeRequest('cli_fixture', '2026-12-17'); expect(peer.requested('cli_fixture')).toBe('2026-12-18');
  });
  it('rejects a symlink or public existing database', () => {
    const root = mkdtempSync(join(tmpdir(), 'daily-unsafe-')); roots.push(root);
    const target = join(root, 'target'); writeFileSync(target, '', { mode: 0o600 }); symlinkSync(target, join(root, 'daily.sqlite'));
    expect(() => new BytedcliDailyStore(root)).toThrow(); rmSync(join(root, 'daily.sqlite'));
    writeFileSync(join(root, 'daily.sqlite'), '', { mode: 0o600 }); chmodSync(join(root, 'daily.sqlite'), 0o644);
    expect(() => new BytedcliDailyStore(root)).toThrow('unsafe_daily_store');
  });
});
