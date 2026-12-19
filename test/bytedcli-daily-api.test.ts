import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleBytedcliDailyApi } from '../src/dashboard/bytedcli-daily-api.js';
import { BytedcliDailyStore } from '../src/services/bytedcli-daily-store.js';
const roots: string[] = [], stores: BytedcliDailyStore[] = [];
afterEach(() => { vi.unstubAllEnvs(); stores.splice(0).forEach(s => s.close()); roots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true })); });
function fixture() { const root = mkdtempSync(join(tmpdir(), 'daily-api-')); roots.push(root); const store = new BytedcliDailyStore(root); stores.push(store); return { root, store }; }
async function request(f: ReturnType<typeof fixture>, method: string, body?: unknown, permissions = { hostAdmin: true, csrfValid: true }, path = '', configuredBot = false) {
  let status = 0, output = '';
  const response = { writeHead: (code: number) => { status = code; }, end: (data: string) => { output = data; } };
  await handleBytedcliDailyApi({ method } as never, response as never, new URL(`http://local/api/bytedcli-daily${path}?bot=cli_fixture`),
    { ...permissions, dataDir: f.root, store: f.store, readAdmins: () => ({ complete: true, admins: [{ unionId: 'on_owner', label: 'Fixture' }] }),
      ...(configuredBot ? {} : { validateBot: () => {} }), now: () => Date.parse('2026-12-19T01:00Z'), readBody: async () => body });
  return { status, body: JSON.parse(output) };
}
describe('daily report host administration API', () => {
  it('captures session, identity and result filters without accepting invalid selectors', async () => {
    const f = fixture(), initial = await request(f, 'GET');
    const saved = await request(f, 'PUT', { settings: { ...initial.body.settings, enabled: true, ownerUnionId: 'on_owner' }, expectedRevision: initial.body.revision });
    const filters = { session: 'session-A', identity: 'none', result: 'failure' };
    expect(await request(f, 'POST', { filters, date: '2026-12-18', expectedRevision: saved.body.revision }, undefined, '/generate'))
      .toMatchObject({ status: 202, body: { filters } });
    expect(f.store.requestedReport('cli_fixture')?.filters).toEqual(filters);
    const pending = f.store.requested('cli_fixture');
    for (const invalid of [{ identity: 'actor' }, { result: 'failed' }, { session: '../other' }, { bot: 'another' }, null]) {
      expect(await request(f, 'POST', { filters: invalid, date: '2026-12-18', expectedRevision: saved.body.revision }, undefined, '/generate'))
        .toMatchObject({ status: 400, body: { error: 'invalid_report_filters' } });
      expect(f.store.requested('cli_fixture')).toBe(pending);
    }
  });

  it('exposes administrator choices and refuses an owner outside that roster', async () => {
    const f = fixture(), current = await request(f, 'GET');
    expect(current.body.admins.map((admin: { unionId: string }) => admin.unionId)).toEqual(['on_owner']);
    const denied = await request(f, 'PUT', { settings: { ...current.body.settings, enabled: true, ownerUnionId: 'on_other' }, expectedRevision: current.body.revision });
    expect(denied).toMatchObject({ status: 400, body: { error: 'invalid_report_owner' } });
    expect(f.store.settings('cli_fixture').revision).toBe(current.body.revision);
  });
  it('queues relative month and disjoint date periods as one deduplicated request', async () => {
    const f = fixture(), current = await request(f, 'GET');
    const saved = await request(f, 'PUT', { settings: { ...current.body.settings, enabled: true, ownerUnionId: 'on_owner' }, expectedRevision: current.body.revision });
    const previous = await request(f, 'POST', { period: { kind: 'previous-month' }, expectedRevision: saved.body.revision }, undefined, '/generate');
    expect(previous).toMatchObject({ status: 202, body: { ranges: [{ start: '2026-11-01', end: '2026-11-30' }] } });
    const response = await request(f, 'POST', { period: { kind: 'custom', ranges: [{ start: '2026-12-01', end: '2026-12-03' },
      { start: '2026-12-02', end: '2026-12-05' }, { start: '2026-12-10', end: '2026-12-12' }] }, expectedRevision: saved.body.revision }, undefined, '/generate');
    expect(response.status).toBe(202);
    expect(f.store.requestedReport('cli_fixture')?.ranges).toEqual([{ start: '2026-12-01', end: '2026-12-05' }, { start: '2026-12-10', end: '2026-12-12' }]);
  });
  it('uses bound configuration in a standalone dashboard and rejects removed bots before writing', async () => {
    const f = fixture(), botsFile = join(f.root, 'bots.json');
    writeFileSync(botsFile, JSON.stringify([{ larkAppId: 'cli_fixture', larkAppSecret: 'fixture-secret', botName: 'Fixture bot', cliId: 'codex' }]));
    vi.stubEnv('BOTS_CONFIG', botsFile);
    const initial = await request(f, 'GET', undefined, undefined, '', true);
    expect(initial.status).toBe(200);
    expect(initial.body.settings).toEqual(f.store.settings('cli_fixture').settings);
    writeFileSync(botsFile, '[]');
    const rejected = await request(f, 'PUT', { settings: { ...initial.body.settings, enabled: true, ownerUnionId: 'on_owner' },
      expectedRevision: initial.body.revision }, undefined, '', true);
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe('invalid_daily_bot');
    expect(f.store.settings('cli_fixture').settings.enabled).toBe(false);
  });
  it('requires host administration and CSRF before writing settings or requesting delivery', async () => {
    const f = fixture(); expect((await request(f, 'GET', undefined, { hostAdmin: false, csrfValid: true })).status).toBe(403);
    expect((await request(f, 'PUT', {}, { hostAdmin: true, csrfValid: false })).status).toBe(403);
    expect(f.store.settings('cli_fixture').settings.enabled).toBe(false); expect(f.store.requested('cli_fixture')).toBeUndefined();
  });
  it('saves settings with CAS and queues only completed dates', async () => {
    const f = fixture(), initial = await request(f, 'GET');
    const saved = await request(f, 'PUT', { settings: { ...initial.body.settings, enabled: true, ownerUnionId: 'on_owner' }, expectedRevision: initial.body.revision });
    expect(saved.status).toBe(200);
    expect((await request(f, 'PUT', { settings: initial.body.settings, expectedRevision: initial.body.revision })).status).toBe(409);
    expect((await request(f, 'POST', { date: '2026-12-20', expectedRevision: saved.body.revision }, undefined, '/generate')).status).toBe(400);
    expect((await request(f, 'POST', { date: '2026-12-18', expectedRevision: saved.body.revision }, undefined, '/generate')).status).toBe(202);
    expect(f.store.requestedReport('cli_fixture')?.ranges).toEqual([{ start: '2026-12-18', end: '2026-12-18' }]);
  });
});
