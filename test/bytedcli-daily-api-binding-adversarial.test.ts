import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleBytedcliDailyApi } from '../src/dashboard/bytedcli-daily-api.js';
import { BytedcliDailyStore } from '../src/services/bytedcli-daily-store.js';

const roots: string[] = [], stores: BytedcliDailyStore[] = [];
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
function fixture() {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-19T01:00:00Z'));
  const root = mkdtempSync(join(tmpdir(), 'daily-api-binding-')); roots.push(root);
  const store = new BytedcliDailyStore(root); stores.push(store);
  const botsFile = join(root, 'bots.json');
  const config = [{ larkAppId: 'cli_fixture', larkAppSecret: 'fixture-secret', botName: 'Fixture bot', cliId: 'codex' }];
  writeFileSync(botsFile, JSON.stringify(config)); vi.stubEnv('BOTS_CONFIG', botsFile);
  return { root, store, botsFile, config };
}
async function request(f: ReturnType<typeof fixture>, method: string, body?: unknown, path = '', readBody?: () => Promise<unknown>) {
  let status = 0, output = '';
  await handleBytedcliDailyApi({ method } as never, {
    writeHead: (code: number) => { status = code; }, end: (data: string) => { output = data; },
  } as never, new URL(`http://local/api/bytedcli-daily${path}?bot=cli_fixture`), {
    hostAdmin: true, csrfValid: true, dataDir: f.root, store: f.store,
    readAdmins: () => ({ complete: true, admins: ['on_owner', 'on_old', 'on_new'].map(unionId => ({ unionId, label: unionId })) }),
    now: () => Date.now(), readBody: readBody ?? (async () => body),
  });
  return { status, body: JSON.parse(output) };
}
async function enable(f: ReturnType<typeof fixture>) {
  const first = await request(f, 'GET');
  return request(f, 'PUT', { settings: { ...first.body.settings, enabled: true, ownerUnionId: 'on_owner' }, expectedRevision: first.body.revision });
}

describe('daily administration bound configuration interleavings', () => {
  it('does not save settings when the bot is removed while the request body is pending', async () => {
    const f = fixture(), first = await request(f, 'GET'), entered = deferred(), gate = deferred();
    const work = request(f, 'PUT', undefined, '', async () => {
      entered.release(); await gate.promise;
      return { settings: { ...first.body.settings, enabled: true, ownerUnionId: 'on_owner' }, expectedRevision: first.body.revision };
    });
    await entered.promise; await vi.advanceTimersByTimeAsync(65_000);
    writeFileSync(f.botsFile, '[]'); gate.release();
    const result = await work;
    expect(await request(f, 'GET')).toMatchObject({ status: 400, body: { error: 'invalid_daily_bot' } });
    expect({ status: result.status, error: result.body.error, stored: f.store.settings('cli_fixture') }).toEqual({
      status: 400, error: 'invalid_daily_bot', stored: { settings: first.body.settings, revision: first.body.revision },
    });
  });

  it('does not queue a report when the bot is removed during a slow generation request', async () => {
    const f = fixture(), saved = await enable(f), entered = deferred(), gate = deferred();
    const work = request(f, 'POST', undefined, '/generate', async () => {
      entered.release(); await gate.promise;
      return { date: '2026-12-18', expectedRevision: saved.body.revision };
    });
    await entered.promise; await vi.advanceTimersByTimeAsync(65_000);
    writeFileSync(f.botsFile, '[]'); gate.release();
    const result = await work;
    expect(await request(f, 'GET')).toMatchObject({ status: 400, body: { error: 'invalid_daily_bot' } });
    expect({ status: result.status, error: result.body.error, requested: f.store.requested('cli_fixture') }).toEqual({
      status: 400, error: 'invalid_daily_bot', requested: undefined,
    });
  });

  it('preserves a later settings edit when an older PUT completes after a long wait', async () => {
    const f = fixture(), first = await request(f, 'GET'), entered = deferred(), gate = deferred();
    const old = request(f, 'PUT', undefined, '', async () => {
      entered.release(); await gate.promise;
      return { settings: { ...first.body.settings, enabled: true, ownerUnionId: 'on_old' }, expectedRevision: first.body.revision };
    });
    await entered.promise; await vi.advanceTimersByTimeAsync(65_000);
    const latest = await request(f, 'PUT', { settings: { ...first.body.settings, enabled: true, ownerUnionId: 'on_new' }, expectedRevision: first.body.revision });
    gate.release(); expect((await old).status).toBe(409);
    expect(f.store.settings('cli_fixture')).toEqual({ settings: latest.body.settings, revision: latest.body.revision });
  });

  it('rejects an old generate request after settings are paused during its body wait', async () => {
    const f = fixture(), saved = await enable(f), entered = deferred(), gate = deferred();
    const old = request(f, 'POST', undefined, '/generate', async () => {
      entered.release(); await gate.promise;
      return { date: '2026-12-18', expectedRevision: saved.body.revision };
    });
    await entered.promise; await vi.advanceTimersByTimeAsync(65_000);
    const paused = await request(f, 'PUT', { settings: { ...saved.body.settings, enabled: false }, expectedRevision: saved.body.revision });
    expect(paused.status).toBe(200); gate.release(); expect((await old).status).toBe(409);
    expect(f.store.requested('cli_fixture')).toBeUndefined();
  });

  it('exposes a committed settings revision after its acknowledgement fails and prevents stale retry', async () => {
    const f = fixture(), first = await request(f, 'GET'), save = f.store.saveSettings.bind(f.store);
    const settings = { ...first.body.settings, enabled: true, ownerUnionId: 'on_owner' };
    vi.spyOn(f.store, 'saveSettings').mockImplementation((bot, next, expected) => {
      save(bot, next, expected); throw new Error('settings_ack_lost');
    });
    expect((await request(f, 'PUT', { settings, expectedRevision: first.body.revision })).status).toBe(503);
    const peer = new BytedcliDailyStore(f.root); stores.push(peer);
    expect(peer.settings('cli_fixture').settings).toEqual(settings);
    expect((await request(f, 'GET')).body.revision).toBe(peer.settings('cli_fixture').revision);
    expect((await request(f, 'PUT', { settings, expectedRevision: first.body.revision })).status).toBe(409);
  });

  it('retains one durable generate request when queue persistence succeeds but acknowledgement fails', async () => {
    const f = fixture(), saved = await enable(f), queue = f.store.enqueueReport.bind(f.store);
    vi.spyOn(f.store, 'enqueueReport').mockImplementation((...args) => {
      queue(...args); throw new Error('request_ack_lost');
    });
    expect((await request(f, 'POST', { date: '2026-12-18', expectedRevision: saved.body.revision }, '/generate')).status).toBe(503);
    const peer = new BytedcliDailyStore(f.root); stores.push(peer);
    expect(peer.requestedReport('cli_fixture')?.ranges).toEqual([{ start: '2026-12-18', end: '2026-12-18' }]);
    vi.restoreAllMocks();
    expect((await request(f, 'POST', { date: '2026-12-18', expectedRevision: saved.body.revision }, '/generate')).status).toBe(202);
    expect(peer.requestedReport('cli_fixture')?.ranges).toEqual([{ start: '2026-12-18', end: '2026-12-18' }]);
    peer.completeRequest('cli_fixture', peer.requested('cli_fixture')!); expect(f.store.requested('cli_fixture')).toBeUndefined();
  });
});
