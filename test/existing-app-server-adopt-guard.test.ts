import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as pool from '../src/core/worker-pool.js';
import { init as initSessionStore } from '../src/services/session-store.js';
import { parseBotConfigsFromText, registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { ExistingAppServerAdoptRequiredError } from '../src/core/existing-app-server.js';

/**
 * existingAppServer 默认 adopt-only：真实 forkWorker 必须在 spawn 前抛出可分类
 * 的 ExistingAppServerAdoptRequiredError，让 ingress 收口回 /adopt 指引，而不是
 * 落到通用「消息没有送达 CLI，请重发」文案。
 */
const originalDir = config.session.dataDir;
let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-adopt-guard-'));
  config.session.dataDir = dataDir;
  __testOnly_resetBotRegistry();
  registerBot(parseBotConfigsFromText(JSON.stringify([
    {
      larkAppId: 'app_adopt_codex',
      larkAppSecret: 'f',
      cliId: 'codex',
      workingDir: '/tmp',
      existingAppServer: { endpoint: 'unix:///tmp/codex-app-server.sock' },
    },
  ]))[0]!);
  initSessionStore('app_adopt_codex');
  pool.initWorkerPool({
    sessionReply: async () => 'om_noop',
    getSessionWorkingDir: () => '/tmp',
    getActiveCount: () => 1,
    closeSession: async () => ({ ok: true }),
  } as never);
});

afterAll(() => {
  config.session.dataDir = originalDir;
  rmSync(dataDir, { recursive: true, force: true });
  pool.__testOnly_setWorkerSpawner(undefined);
  pool.__testOnly_resetOrdinaryImDeliveries();
});

function makeDs() {
  const session = {
    sessionId: 'sid-adopt-guard', rootMessageId: 'om_root', chatId: 'oc_adopt', title: 't',
    status: 'active', createdAt: Date.now(), updatedAt: Date.now(), chatType: 'p2p', scope: 'thread',
    cliId: 'codex', larkAppId: 'app_adopt_codex', workingDir: '/tmp',
  } as any;
  return {
    session, larkAppId: 'app_adopt_codex', chatId: 'oc_adopt', chatType: 'p2p', scope: 'thread',
    worker: null, workerGeneration: 1, spawnedAt: Date.now(), lastMessageAt: Date.now(),
    hasHistory: false, currentTurnId: 'om_adopt_input', workingDir: '/tmp',
  } as any;
}

describe('existingAppServer adopt-only guard', () => {
  it('refuses a new-topic fork with the typed adopt-required error before spawning', () => {
    const spawner = vi.fn(() => { throw new Error('worker must not spawn for an adopt-only bot'); });
    pool.__testOnly_setWorkerSpawner(spawner);

    expect(() => pool.forkWorker(
      makeDs(),
      { type: 'message', content: 'hi', turnId: 'om_adopt_input' } as any,
      false,
      {},
    )).toThrowError(ExistingAppServerAdoptRequiredError);

    expect(spawner).not.toHaveBeenCalled();
  });
});
