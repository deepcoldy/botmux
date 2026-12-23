import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';

let dataDir: string;
const transport = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { ...actual.config.session, get dataDir() { return dataDir; } } } };
});
vi.mock('../src/core/self-spawn.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/self-spawn.js')>();
  return { ...actual, spawnWorker: (...args: unknown[]) => transport.spawn(...args) };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import * as store from '../src/services/session-store.js';
import * as pool from '../src/core/worker-pool.js';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { sessionKey } from '../src/core/types.js';
import type { DaemonToWorker } from '../src/types.js';

const appId = 'qoder-pool-perm';
const messages: DaemonToWorker[] = [];
function child() {
  const worker = new EventEmitter() as any;
  Object.assign(worker, { killed: false, exitCode: null, signalCode: null, connected: true,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    send: vi.fn((message: DaemonToWorker, callback?: (error: null) => void) => { messages.push(message); callback?.(null); return true; }),
    kill: vi.fn(() => { worker.killed = true; return true; }),
  });
  return worker;
}

function setup(qoderConfig: Record<string, unknown> = {}, cliId: string = 'qodercli') {
  const row = store.createSession('chat-qoder', 'root-qoder', 'existing', 'group', 'thread');
  Object.assign(row, {
    cliId,
    promptInjection: 'default',
    workingDir: dataDir,
    backendType: 'tmux',
    sandbox: false,
  });
  store.updateSession(row);
  const ds = { session: row, larkAppId: appId, chatId: row.chatId, chatType: 'group', workingDir: dataDir,
    worker: child(), workerGeneration: 1, workerReady: true, cliReady: true, lastScreenStatus: 'idle',
    initConfig: { backendType: 'tmux', cliId },
  } as unknown as DaemonSession;
  pool.setActiveSessionsRegistry(new Map([[sessionKey(row.rootMessageId, appId), ds]]));
  registerBot({
    larkAppId: appId, larkAppSecret: '', apiOnly: true, cliId,
    backendType: 'tmux', sandbox: false, defaultWorkingDir: dataDir,
    qoderPermissionMode: 'auto',
    ...qoderConfig,
  } as any);
  return { row, ds };
}
async function tick() { await vi.advanceTimersByTimeAsync(1000); }
function initMessages() { return messages.filter((m): m is Extract<DaemonToWorker, { type: 'init' }> => m.type === 'init'); }

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'qoder-pool-perm-'));
  messages.length = 0; transport.spawn.mockReset().mockImplementation(child);
  __testOnly_resetBotRegistry(); store.init(appId);
  registerBot({ larkAppId: appId, larkAppSecret: '', apiOnly: true, cliId: 'qodercli', backendType: 'tmux', sandbox: false, defaultWorkingDir: dataDir });
  pool.initWorkerPool({ getSessionWorkingDir: () => dataDir, getActiveCount: () => 1, sessionReply: vi.fn(async () => undefined) } as any);
  pool.__testOnly_setSuspendBackingVerifier(() => true);
  pool.__testOnly_setWorkerSpawner((...args: any[]) => transport.spawn(...args));
  vi.useFakeTimers();
});
afterEach(() => {
  pool.__testOnly_stopPromptInjectionUpdates(); pool.__testOnly_setSuspendBackingVerifier(); pool.__testOnly_setWorkerSpawner();
  pool.setActiveSessionsRegistry(undefined); store.__testOnly_setBeforeRowPersist(undefined);
  vi.clearAllTimers(); vi.useRealTimers(); store.init('qoder-pool-cleanup');
  __testOnly_resetBotRegistry(); rmSync(dataDir, { recursive: true, force: true });
});

describe('real worker pool init carries qoderPermissionMode', () => {
  it('forwards the configured canonical mode on a cold respawn', async () => {
    setup({ qoderPermissionMode: 'auto' });
    await pool.updateExistingSessionPromptInjection(appId, 'none');
    await tick();
    expect(transport.spawn).toHaveBeenCalledTimes(1);
    expect(initMessages()[0]).toMatchObject({ type: 'init', cliId: 'qodercli', qoderPermissionMode: 'auto' });
  });

  it('keeps a safe configured mode under disableCliBypass', async () => {
    setup({ qoderPermissionMode: 'acceptEdits', disableCliBypass: true });
    await pool.updateExistingSessionPromptInjection(appId, 'none');
    await tick();
    expect(initMessages()[0]).toMatchObject({ qoderPermissionMode: 'acceptEdits', disableCliBypass: true });
  });

  it('isolates Qoder intent accounting from a non-Qoder fork (ledger failure cannot block Codex)', async () => {
    setup({}, 'codex');
    const realUpdate = store.updateSession.bind(store);
    const spy = vi.spyOn(store, 'updateSession').mockImplementation((s: any) => {
      // Fail ONLY if a Qoder intent was actually staged. A Codex fork must never
      // write the ledger, so this must never be hit.
      if (Array.isArray(s?.qoderStartupModeIntents) && s.qoderStartupModeIntents.length > 0) {
        throw new Error('injected_qoder_ledger_failure');
      }
      return realUpdate(s);
    });
    try {
      await pool.updateExistingSessionPromptInjection(appId, 'none');
      await tick();
      expect(transport.spawn).toHaveBeenCalledTimes(1);
      const init = initMessages()[0];
      expect(init).toMatchObject({ type: 'init', cliId: 'codex' });
      expect(init).not.toHaveProperty('qoderPermissionMode');
    } finally {
      spy.mockRestore();
    }
  });

  // The workflow-node -> yolo resolution itself is pinned at the leaf/adapter
  // level (qoder-startup-permission-modes.test.ts); workflow-node sessions do
  // not go through the prompt-injection cold-restart used by this harness.
});
