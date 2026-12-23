import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';

let dataDir: string;
vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { registerBot } from '../src/bot-registry.js';
const { spawnWorkerMock } = vi.hoisted(() => ({ spawnWorkerMock: vi.fn() }));
vi.mock('../src/core/self-spawn.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/self-spawn.js')>(),
  spawnWorker: (...args: unknown[]) => spawnWorkerMock(...args),
}));
vi.mock('../src/core/worker-budget.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/worker-budget.js')>(),
  checkWorkerAdmission: () => ({ allowed: true, reasons: [], pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] }, policy: {} }),
}));
// These synthetic workers speak the supported legacy/unscoped IPC protocol.
// Contract-envelope validation remains real in session-lifecycle-start controls;
// this fixture substitutes only that external protocol endpoint, not capacity.
vi.mock('../src/core/session-controller.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/session-controller.js')>(),
  controllerForSession: () => undefined,
}));
import { initWorkerPool, setActiveSessionsRegistry, forkWorker } from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';

const sessions = new Map<string, DaemonSession>();
const botConfig = () => ({ larkAppId: 'local_capacity_test', larkAppSecret: '', apiOnly: true, cliId: 'codex' as const });
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-execution-capacity-'));
  sessions.clear();
  registerBot(botConfig());
  sessionStore.init('local_capacity_test');
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
});
afterEach(() => { setActiveSessionsRegistry(undefined); rmSync(dataDir, { recursive: true, force: true }); });

import { createHeadlessSession, spawnDashboardSession } from '../src/core/session-manager.js';
import { triggerSessionTurn } from '../src/core/trigger-session.js';
import { validateTriggerRequest } from '../src/services/trigger-types.js';

describe('capacity creator at non-IM birth boundaries', () => {
  it('does not manufacture a Dashboard creator from an assigned owner', async () => {
    const result = await spawnDashboardSession(sessions, undefined, {
      larkAppId: 'local_capacity_test', chatId: 'oc_created', content: 'task',
      role: 'solo', column: 'backlog', ownerOpenId: 'ou_assigned_owner',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    const row = sessionStore.getSession(result.sessionId)!;
    expect(row.ownerOpenId).toBe('ou_assigned_owner');
    // Legacy assigned-owner display is not a receiving-app birth proof.
    expect(row.creatorOpenId).toBe('ou_assigned_owner');
    expect(row.creatorBirth).toBeUndefined();
  });
  it('control: local headless creation has no authenticated Lark creator and shares the capped missing bucket', async () => {
    registerBot({ ...botConfig(), executionConcurrency: { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 } });
    spawnWorkerMock.mockClear();
    spawnWorkerMock.mockImplementation(() => Object.assign(new EventEmitter(), {
      pid: 99999999, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    }));
    for (let index = 0; index < 2; index++) {
      const result = await createHeadlessSession(sessions, undefined, { larkAppId: 'local_capacity_test', workingDir: dataDir });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      const ds = [...sessions.values()].find(ds => ds.session.sessionId === result.sessionId)!;
      expect(ds.session.creatorOpenId).toBeUndefined();
      expect(forkWorker(ds, 'headless-input', `headless-${index}`)).toBe(true);
    }
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
    expect([...sessions.values()].filter(ds => ds.session.executionCapacity?.phase === 'waiting_for_capacity')).toHaveLength(1);
  });
  it('control: public HTTP identity assertions never become authenticated creators', async () => {
    const valid = validateTriggerRequest({
      source: { type: 'webhook', connectorId: 'probe' },
      target: { kind: 'turn', botId: 'local_capacity_test' },
      envelope: { format: 'json', sourceName: 'probe', trusted: false, payload: { creatorOpenId: 'ou_forged' } },
      instruction: 'task', options: { asyncReturnSessionId: true }, creatorOpenId: 'ou_forged',
    });
    expect(valid.ok).toBe(true);
    if (!valid.ok) throw new Error(JSON.stringify(valid));
    spawnWorkerMock.mockClear();
    spawnWorkerMock.mockImplementation(() => Object.assign(new EventEmitter(), {
      pid: 99999999, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    }));
    const result = await triggerSessionTurn(valid.request, { larkAppId: 'local_capacity_test', activeSessions: sessions });
    expect(result.ok).toBe(true);
    const created = [...sessions.values()][0];
    expect(created.session.creatorOpenId).toBeUndefined();
  });
  it('internal app-scoped creator is frozen at birth and cross-app proof is refused', async () => {
    const valid = validateTriggerRequest({
      source: { type: 'webhook', connectorId: 'internal-proof' },
      target: { kind: 'turn', botId: 'local_capacity_test' },
      envelope: { format: 'json', sourceName: 'internal-proof', trusted: false, payload: {} },
      instruction: 'task', options: { asyncReturnSessionId: true },
    });
    if (!valid.ok) throw new Error(JSON.stringify(valid));
    spawnWorkerMock.mockClear();
    spawnWorkerMock.mockImplementation(() => Object.assign(new EventEmitter(), {
      pid: 99999999, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    }));
    const deps = { larkAppId: 'local_capacity_test', activeSessions: sessions };
    const refused = await triggerSessionTurn(valid.request, deps, {
      authenticatedCreator: { larkAppId: 'other-app', openId: 'ou_first' },
    });
    expect(refused).toMatchObject({ ok: false, errorCode: 'bad_request' });
    expect(spawnWorkerMock).not.toHaveBeenCalled();
    const result = await triggerSessionTurn(valid.request, deps, {
      authenticatedCreator: { larkAppId: deps.larkAppId, openId: 'ou_first' },
    });
    expect(result.ok).toBe(true);
    const created = [...sessions.values()][0];
    expect(created.session.creatorOpenId).toBe('ou_first');
    expect(sessionStore.getSession(created.session.sessionId)?.creatorOpenId).toBe('ou_first');
    await triggerSessionTurn({ ...valid.request, target: { ...valid.request.target, sessionId: created.session.sessionId } }, deps, {
      authenticatedCreator: { larkAppId: deps.larkAppId, openId: 'ou_second' },
    });
    expect(sessionStore.getSession(created.session.sessionId)?.creatorOpenId).toBe('ou_first');
  });
});
