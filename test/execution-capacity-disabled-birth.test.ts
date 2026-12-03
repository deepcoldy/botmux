import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
let dataDir: string;
vi.mock('../src/config.js', async original => { const a = await original<typeof import('../src/config.js')>(); return { ...a, config: { ...a.config, session: { get dataDir() { return dataDir; } } } }; });
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const { spawnWorkerMock } = vi.hoisted(() => ({ spawnWorkerMock: vi.fn() }));
vi.mock('../src/core/self-spawn.js', async original => ({ ...await original<typeof import('../src/core/self-spawn.js')>(), spawnWorker: (...a: unknown[]) => spawnWorkerMock(...a) }));
vi.mock('../src/core/worker-budget.js', async original => ({ ...await original<typeof import('../src/core/worker-budget.js')>(), checkWorkerAdmission: () => ({ allowed: true, reasons: [], pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] }, policy: {} }) }));
vi.mock('../src/core/session-controller.js', async original => ({ ...await original<typeof import('../src/core/session-controller.js')>(), controllerForSession: () => undefined }));
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { initWorkerPool, setActiveSessionsRegistry, forkWorker } from '../src/core/worker-pool.js';
import { spawnDashboardSession } from '../src/core/session-manager.js';
const APP = 'capacity_disabled_off';
const active = new Map<string, DaemonSession>();
const bot = (enabled?: boolean) => ({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex' as const,
  ...(enabled !== undefined ? { executionConcurrency: { enabled, totalPerBot: 1, defaultPerInitiator: 1 } } : {}) });
function configure(global?: boolean, local?: boolean) {
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify(global === undefined ? {} : { executionConcurrency: { enabled: global, totalPerBot: 1, defaultPerInitiator: 1 } }));
  invalidateGlobalConfigCache(); registerBot(bot(local));
}
function authorityTables() {
  const db = openDatabaseSyncOrThrow(join(dataDir, 'session-stores', APP, 'sessions.db'), { readOnly: true });
  try { return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('creator_birth_authority','execution_creator_births','execution_birth_authorizations') ORDER BY name").all(); }
  finally { db.close(); }
}
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'capacity-disabled-off-')); process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'global.json');
  configure(); store.init(APP); active.clear(); setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_no_external_reply', getSessionWorkingDir: () => dataDir, getActiveCount: () => active.size, closeSession: () => {} });
  spawnWorkerMock.mockClear(); spawnWorkerMock.mockImplementation(() => Object.assign(new EventEmitter(), { pid: 99999999, killed: false, connected: true,
    send: vi.fn(() => true), kill: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter() }));
});
afterEach(() => { setActiveSessionsRegistry(undefined); delete process.env.BOTMUX_GLOBAL_CONFIG_FILE; invalidateGlobalConfigCache(); rmSync(dataDir, { recursive: true, force: true }); });
for (const [global, local, enabled] of [[undefined, undefined, false], [undefined, false, false], [true, false, false], [false, true, true], [true, undefined, true]] as const) {
  it(`keeps optional creator birth gated by effective policy global=${global} local=${local}`, () => {
    configure(global, local);
    const row = store.createSession('oc_native', 'om_native', 'legacy metadata', 'group', 'thread', {
      source: 'ordinary-feishu', freezeCreator: true, creatorFacts: { receiverBot: APP, kind: 'person', stableId: 'ou_native', source: 'im', evidenceId: 'om_native' } });
    expect(row.creationSource).toBe('ordinary-feishu');
    if (enabled) expect(row.creatorBirth).toMatchObject({ kind: 'person', stableId: 'ou_native' });
    else { expect(row.creatorBirth).toBeUndefined(); expect(authorityTables()).toEqual([]); }
  });
}
it('preserves legacy Dashboard assigned-owner display with no default-off birth side effects', async () => {
  const result = await spawnDashboardSession(active, undefined, { larkAppId: APP, chatId: 'oc_dashboard', content: 'legacy display', column: 'backlog', role: 'solo', ownerOpenId: 'ou_assigned' });
  expect(result.ok).toBe(true); if (!result.ok) throw new Error(result.error);
  const row = store.getSession(result.sessionId)!; expect(row.ownerOpenId).toBe('ou_assigned'); expect(row.creatorOpenId).toBe('ou_assigned');
  expect(row.creatorBirth).toBeUndefined(); expect(row.queued).toBe(true); expect(spawnWorkerMock).not.toHaveBeenCalled(); expect(authorityTables()).toEqual([]);
});
it('keeps enabled Dashboard legacy display distinct from its capped unattributed allocation', async () => {
  configure(undefined, true);
  for (const index of [1, 2]) {
    const result = await spawnDashboardSession(active, undefined, { larkAppId: APP, chatId: `oc_enabled_${index}`, content: 'native quota', column: 'backlog', role: 'solo', ownerOpenId: 'ou_assigned' });
    if (!result.ok) throw new Error(result.error);
    const ds = [...active.values()].find(d => d.session.sessionId === result.sessionId)!;
    expect(ds.session.creatorOpenId).toBe('ou_assigned'); expect(ds.session.creatorBirth).toMatchObject({ kind: 'unattributed' });
    expect(forkWorker(ds, 'native quota', `om_enabled_${index}`)).toBe(true);
  }
  const records = Object.values(store.readExecutionCapacityState(APP)!.records);
  expect(records.filter(r => r.token)).toHaveLength(1);
  expect(records.every(r => r.initiator === JSON.stringify([APP, 'unattributed', '__unattributed__']))).toBe(true);
  expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
});
