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
 * 落到通用「消息没有送达 CLI，请重发」文案。四种缺失形态（新话题无 endpoint/
 * sharedServer，以及会话行存在但 cliSessionId 缺失）都要在 spawn 前抛同一类型，
 * 且 target 与 CLI 对应。
 */
const originalDir = config.session.dataDir;
let dataDir: string;
const CODEX_APP = 'app_adopt_codex';
const AGY_APP = 'app_adopt_antigravity';
const AGY_SERVER_FILE = join(
  '~', '.gemini', 'antigravity-cli', 'daemon', 'cli-server.json',
);

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-adopt-guard-'));
  config.session.dataDir = dataDir;
  __testOnly_resetBotRegistry();
  for (const bot of parseBotConfigsFromText(JSON.stringify([
    {
      larkAppId: CODEX_APP,
      larkAppSecret: 'f',
      cliId: 'codex',
      workingDir: '/tmp',
      existingAppServer: { endpoint: 'unix:///tmp/codex-app-server.sock' },
    },
    {
      larkAppId: AGY_APP,
      larkAppSecret: 'f',
      cliId: 'antigravity',
      workingDir: '/tmp',
      existingAppServer: { serverFile: AGY_SERVER_FILE },
    },
  ]))) {
    registerBot(bot);
  }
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

function makeDs(
  larkAppId: string,
  cliId: 'codex' | 'antigravity',
  sessionOverrides: Record<string, unknown> = {},
) {
  const session = {
    sessionId: `sid-adopt-guard-${larkAppId}`, rootMessageId: 'om_root', chatId: 'oc_adopt', title: 't',
    status: 'active', createdAt: Date.now(), updatedAt: Date.now(), chatType: 'p2p', scope: 'thread',
    cliId, larkAppId, workingDir: '/tmp',
    ...sessionOverrides,
  } as any;
  return {
    session, larkAppId, chatId: 'oc_adopt', chatType: 'p2p', scope: 'thread',
    worker: null, workerGeneration: 1, spawnedAt: Date.now(), lastMessageAt: Date.now(),
    hasHistory: false, currentTurnId: 'om_adopt_input', workingDir: '/tmp',
  } as any;
}

function expectAdoptGuard(
  ds: ReturnType<typeof makeDs>,
  appId: string,
  target: 'codex' | 'antigravity',
): void {
  initSessionStore(appId);
  const spawner = vi.fn(() => { throw new Error('worker must not spawn for an adopt-only bot'); });
  pool.__testOnly_setWorkerSpawner(spawner);

  let thrown: unknown;
  try {
    pool.forkWorker(
      ds,
      { type: 'message', content: 'hi', turnId: 'om_adopt_input' } as any,
      false,
      {},
    );
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBeInstanceOf(ExistingAppServerAdoptRequiredError);
  expect((thrown as ExistingAppServerAdoptRequiredError).target).toBe(target);
  expect(spawner).not.toHaveBeenCalled();
}

describe('existingAppServer adopt-only guard', () => {
  it('refuses a new-topic codex fork without a selected endpoint before spawning', () => {
    expectAdoptGuard(makeDs(CODEX_APP, 'codex'), CODEX_APP, 'codex');
  });

  it('refuses a new-topic antigravity fork without a selected shared server before spawning', () => {
    expectAdoptGuard(makeDs(AGY_APP, 'antigravity'), AGY_APP, 'antigravity');
  });

  it('refuses a codex session whose endpoint has no selected thread id', () => {
    const ds = makeDs(CODEX_APP, 'codex', {
      existingAppServerEndpoint: 'unix:///tmp/codex-app-server.sock',
    });
    expectAdoptGuard(ds, CODEX_APP, 'codex');
  });

  it('refuses an antigravity session whose shared server has no conversation id', () => {
    const home = join(dataDir, 'agy-home');
    const ds = makeDs(AGY_APP, 'antigravity', {
      sharedServer: {
        transport: 'agy-connect',
        serverFile: join(home, '.gemini', 'antigravity-cli', 'daemon', 'cli-server.json'),
        home,
      },
    });
    expectAdoptGuard(ds, AGY_APP, 'antigravity');
  });
});
