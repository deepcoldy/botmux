import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliDailyStore, bytedcliDailyStoreRoot } from '../src/services/bytedcli-daily-store.js';
import { DEFAULT_BYTEDCLI_DAILY_SETTINGS } from '../src/core/bytedcli-daily-report.js';
const roots: string[] = [], stores: BytedcliDailyStore[] = [];
function fixture() { const root = mkdtempSync(join(tmpdir(), 'daily-store-')); roots.push(root); const store = new BytedcliDailyStore(root); stores.push(store); return { root, store }; }
afterEach(() => { stores.splice(0).forEach(s => s.close()); roots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true })); });
describe('durable bytedcli daily store', () => {
  it('uses the physical HOME for a host selected through a symlink', () => {
    const { root } = fixture(), alias = join(root, 'home-alias'); symlinkSync(root, alias);
    const selected = bytedcliDailyStoreRoot(alias), actual = new BytedcliDailyStore(selected); stores.push(actual);
    expect(selected).toBe(join(root, '.botmux', 'host-authority', 'bytedcli-daily'));
    expect(actual.settings('cli_fixture').settings.enabled).toBe(false);
  });
  it('serializes settings writers and rejects stale A-B-A forms', () => {
    const { root, store } = fixture(), peer = new BytedcliDailyStore(root); stores.push(peer);
    const first = store.settings('cli_fixture');
    const second = store.saveSettings('cli_fixture', { ...first.settings, time: '10:00' }, first.revision);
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
