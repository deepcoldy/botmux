import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BytedcliRegistryStore } from '../src/core/bytedcli-registry-store.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { handleBytedcliConfigApi } from '../src/dashboard/bytedcli-config-api.js';

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'bytedcli-history-')); roots.push(root);
  const bots = join(root, 'bots.json'); writeFileSync(bots, '[]'); vi.stubEnv('BOTS_CONFIG', bots);
  const store = new BytedcliRegistryStore(root, createBytedcliRegistrySeed);
  const active = store.read();
  const registry = structuredClone(active.registry);
  const template = registry.business.find(row => row.execution === 'isolated-native')!;
  registry.business = [...registry.business, ...[['history'], ['history', 'inspect']].map((path, index) => ({
    ...template, id: `history.conflict.${index}`, path, aliases: [], flags: {}, required: [], positional: [], inputFlags: [],
    match: undefined, validate: undefined, normalize: undefined,
  }))];
  const revision = createHash('sha256').update(JSON.stringify(registry)).digest('hex');
  const file = join(store.versions, revision + '.json');
  const createdAt = '2026-12-18T09:48:46.416Z';
  const version = { schema: 'botmux.bytedcli-registry-version.v1', revision, registry, createdAt, migration: { state: 'configured' } };
  writeFileSync(file, JSON.stringify(version), { mode: 0o600 });
  return { store, active, revision, file, version, createdAt };
}
async function api(store: BytedcliRegistryStore, method = 'GET', body?: unknown, path = '/api/bytedcli-config') {
  let status = 0, response = '';
  await handleBytedcliConfigApi({ method } as any, {
    writeHead(value: number) { status = value; }, end(value: string) { response = value; },
  } as any, new URL(path, 'http://localhost'), { hostAdmin: true, csrfValid: true, readBody: async () => body, store });
  return { status, body: JSON.parse(response) };
}

it('loads the active configuration and retains incompatible history without allowing rollback', async () => {
  const f = fixture(), before = readFileSync(f.store.active, 'utf8'), bytes = readFileSync(f.file, 'utf8');
  const response = await api(f.store);
  expect(response.status).toBe(200);
  expect(response.body.storeRevision).toBe(f.active.revision);
  expect(response.body.registry).toEqual(f.active.registry);
  expect(response.body.history).toContainEqual({ revision: f.revision, createdAt: f.createdAt, valid: false });
  expect(response.body.history).toContainEqual({ revision: f.active.revision, createdAt: f.active.createdAt, valid: true });
  const rejected = await api(f.store, 'POST', { revision: f.revision, expectedRevision: response.body.revision }, '/api/bytedcli-config/rollback');
  expect(rejected.status).toBe(400);
  expect(rejected.body.details).toEqual(['ambiguous_command_declaration']);
  expect(readFileSync(f.store.active, 'utf8')).toBe(before);
  expect(readFileSync(f.file, 'utf8')).toBe(bytes);

  const registry = structuredClone(f.active.registry); registry.unmatched.identity = 'deny';
  const applied = await api(f.store, 'PUT', { registry, expectedRevision: response.body.revision });
  expect(applied.status).toBe(200);
  expect(applied.body.registry.unmatched.identity).toBe('deny');
  const restored = await api(f.store, 'POST', { revision: f.active.revision, expectedRevision: applied.body.revision }, '/api/bytedcli-config/rollback');
  expect(restored.status).toBe(200);
  expect(restored.body.storeRevision).toBe(f.active.revision);
});

it.each(['json', 'digest', 'symlink'] as const)('isolates %s failures in inactive history', async kind => {
  const f = fixture();
  if (kind === 'json') writeFileSync(f.file, '{broken');
  if (kind === 'digest') writeFileSync(f.file, JSON.stringify({ ...f.version, registry: f.active.registry }));
  if (kind === 'symlink') { rmSync(f.file); symlinkSync(f.store.active, f.file); }
  const response = await api(f.store);
  expect(response.status).toBe(200);
  expect(response.body.history.find((row: any) => row.revision === f.revision)?.valid).toBe(false);
  expect(response.body.storeRevision).toBe(f.active.revision);
});

it('still rejects an incompatible active version', async () => {
  const f = fixture();
  writeFileSync(f.store.active, JSON.stringify({ schema: 'botmux.bytedcli-registry-active.v1', revision: f.revision, generation: 2 }));
  const response = await api(f.store);
  expect(response.status).toBe(400);
  expect(response.body.details).toEqual(['ambiguous_command_declaration']);
});
