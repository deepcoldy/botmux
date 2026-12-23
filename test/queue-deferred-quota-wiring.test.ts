/**
 * /queue deferred quota wiring.
 *
 * The handler passes `deferredQuota: 'codex-app-queue'`; the daemon dependency
 * must translate that into the durable Codex App BTW receipt reservation. This
 * test drives the REAL `commandDeps.admitTaskPrompt` (not a mock) against the
 * bots.json grant backend so the queue -> reserve -> replay-duplicate path is
 * pinned end to end. Removing `'codex-app-queue'` from the daemon mapping makes
 * the second admission return `true` (ordinary in-memory charge dedup) instead
 * of the durable receipt `duplicate -> false`, and this test goes red.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

import * as registry from '../src/bot-registry.js';
import * as grantStateStore from '../src/services/grant-state-store.js';
import { __testOnly_commandAdmitTaskPrompt } from '../src/daemon.js';

let dir: string;
let configPath: string;

function writeBotConfig() {
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: 'a1',
    larkAppSecret: 's',
    cliId: 'codex-app',
    allowedUsers: ['ou_owner'],
    chatGrants: { oc_1: ['ou_g'] },
    quotaState: { 'chat:oc_1:ou_g': { limit: 3, used: 0 } },
  }]), 'utf-8');
}

beforeEach(() => {
  grantStateStore.__resetGrantStateForTest();
  registry.__testOnly_resetBotRegistry();
  dir = mkdtempSync(join(tmpdir(), 'botmux-queue-wiring-'));
  configPath = join(dir, 'bots.json');
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('SESSION_DATA_DIR', dir);
  writeBotConfig();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
});

afterEach(() => {
  grantStateStore.__resetGrantStateForTest();
  registry.__testOnly_resetBotRegistry();
  vi.unstubAllEnvs();
});

function queueAdmission(messageId: string) {
  return {
    larkAppId: 'a1',
    anchor: 'om_root',
    content: 'first line\n/restart',
    deferredQuota: 'codex-app-queue' as const,
    message: {
      messageId,
      senderType: 'user',
      senderId: 'ou_g',
      senderUnionId: undefined,
      chatId: 'oc_1',
      chatType: 'group',
      content: '/queue first line\n/restart',
    } as any,
  };
}

describe('/queue deferred quota wiring', () => {
  it('reserves one durable receipt and rejects replay of the same inbound message', async () => {
    expect(await __testOnly_commandAdmitTaskPrompt(queueAdmission('om_queue_1'))).toBe(true);

    const bot = registry.getBot('a1');
    const receipts = bot.config.dispatchLaunchQuotaReceipts ?? {};
    expect(Object.keys(receipts)).toHaveLength(1);
    const receipt = Object.values(receipts)[0] as any;
    expect(receipt.btwState).toBe('reserved');
    expect(receipt.quotaKey).toBe('chat:oc_1:ou_g');
    expect(bot.config.quotaState?.['chat:oc_1:ou_g']).toMatchObject({ limit: 3, used: 1 });

    // Same Lark message redelivered: the durable receipt owns idempotency.
    expect(await __testOnly_commandAdmitTaskPrompt(queueAdmission('om_queue_1'))).toBe(false);
    expect(registry.getBot('a1').config.quotaState?.['chat:oc_1:ou_g']).toMatchObject({ used: 1 });

    // A distinct message reserves a second unit.
    expect(await __testOnly_commandAdmitTaskPrompt(queueAdmission('om_queue_2'))).toBe(true);
    expect(registry.getBot('a1').config.quotaState?.['chat:oc_1:ou_g']).toMatchObject({ used: 2 });
  });
});
