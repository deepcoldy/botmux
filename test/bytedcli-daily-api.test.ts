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
    { ...permissions, dataDir: f.root, store: f.store, ...(configuredBot ? {} : { validateBot: () => {} }), now: () => Date.parse('2026-12-19T01:00Z'), readBody: async () => body });
  return { status, body: JSON.parse(output) };
}
describe('daily report host administration API', () => {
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
    expect(f.store.requested('cli_fixture')).toBe('2026-12-18');
  });
});
