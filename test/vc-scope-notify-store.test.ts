import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beginVcScopeObservation, notifyVcMissingScopesOnce } from '../src/services/vc-scope-notify-store.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

describe('VC scope warning persistence', () => {
  let dataDir: string;
  const larkAppId = 'cli_vc_notify';
  const adminOpenId = 'ou_admin';
  const missingScopes = ['vc:meeting.bot.realtime:write'];
  const notify = vi.fn(async () => true);
  const check = (overrides: Partial<Parameters<typeof notifyVcMissingScopesOnce>[0]> = {}) =>
    notifyVcMissingScopesOnce({ dataDir, larkAppId, adminOpenId, missingScopes, notify, ...overrides });
  const recordPath = () => join(dataDir, `vc-scope-notified-${larkAppId}.json`);

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'vc-scope-notify-'));
    notify.mockReset().mockResolvedValue(true);
  });

  afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

  it('deduplicates through a real fresh process, not an in-memory cache', async () => {
    await check();
    const result = spawnSyncTsEvalWithRepoImports(`
      import { notifyVcMissingScopesOnce } from './src/services/vc-scope-notify-store.js';
      await notifyVcMissingScopesOnce({
        dataDir: ${JSON.stringify(dataDir)}, larkAppId: ${JSON.stringify(larkAppId)},
        adminOpenId: ${JSON.stringify(adminOpenId)}, missingScopes: ${JSON.stringify(missingScopes)},
        notify: async () => { console.log('NOTIFIED'); return true; },
      });
    `, { encoding: 'utf8', timeout: 10_000 });
    expect(result.status, String(result.stderr)).toBe(0);
    expect(String(result.stdout)).not.toContain('NOTIFIED');
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it.each(['{broken', 'null', '{}', '{"fingerprint":5}'])('recovers a damaged notification record %s', async record => {
    writeFileSync(recordPath(), record);
    await check();
    await check();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(recordPath(), 'utf8')).fingerprint).toBeTypeOf('string');
  });

  it('normalizes scope order and duplicates without silencing changes', async () => {
    await check({ missingScopes: ['scope:b', 'scope:a'] });
    await check({ missingScopes: ['scope:a', 'scope:b', 'scope:a'] });
    expect(notify).toHaveBeenCalledTimes(1);
    await check({ missingScopes: ['scope:a'] });
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('keeps applications and data directories independent', async () => {
    await check();
    await check({ larkAppId: 'cli_other' });
    await check({ dataDir: join(dataDir, 'other') });
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it('never records missing-admin or failed-send attempts', async () => {
    await check({ adminOpenId: undefined });
    expect(notify).not.toHaveBeenCalled();
    expect(existsSync(recordPath())).toBe(false);
    notify.mockResolvedValueOnce(false);
    await check();
    expect(existsSync(recordPath())).toBe(false);
    await check();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('lets a queued check retry after an earlier sender rejects', async () => {
    notify.mockRejectedValueOnce(new Error('delivery failed'));
    const first = check();
    const second = check();
    await expect(first).rejects.toThrow('delivery failed');
    await second;
    await check();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('does not silence delivery when the dedup record is unreadable, and retries after storage repair', async () => {
    mkdirSync(recordPath());
    await expect(check()).rejects.toThrow();
    expect(notify).toHaveBeenCalledTimes(1);
    rmSync(recordPath(), { recursive: true });
    await check();
    await check();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('preserves a healthy reset superseded by a queued regression before either transition runs', async () => {
    await check({ observationId: beginVcScopeObservation() });
    const healthy = check({ missingScopes: [], observationId: beginVcScopeObservation() });
    const regression = check({ observationId: beginVcScopeObservation() });
    await Promise.all([healthy, regression]);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('does not let an old in-flight delivery acknowledge a newer healthy reset', async () => {
    let releaseDelivery!: () => void;
    let deliveryStarted!: () => void;
    const started = new Promise<void>(resolve => { deliveryStarted = resolve; });
    const pending = new Promise<void>(resolve => { releaseDelivery = resolve; });
    notify.mockImplementationOnce(async () => { deliveryStarted(); await pending; return true; });
    const first = check({ observationId: beginVcScopeObservation() });
    await started;
    const healthy = check({ missingScopes: [], observationId: beginVcScopeObservation() });
    const regression = check({ observationId: beginVcScopeObservation() });
    releaseDelivery();
    await Promise.all([first, healthy, regression]);
    expect(notify).toHaveBeenCalledTimes(2);
    await check({ observationId: beginVcScopeObservation() });
    expect(notify).toHaveBeenCalledTimes(2);
  });
});
