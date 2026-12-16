/**
 * 不限额、不过期的全局对话授权优先于有额度的本群授权（bot-cross-auth）。
 * 有限额（只有额度 / 只有有效期）的全局授权维持原优先级：本群授权先命中并计费。
 *
 * Run: bunx vitest run test/grant-precedence-global-over-chat.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let tempDir: string;

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      session: { ...actual.config.session, get dataDir() { return tempDir; } },
    },
  };
});

import { registerBot, getBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { evaluateTalk, evaluateBotTalk, canOperate } from '../src/im/lark/event-dispatcher.js';

const APP = 'prec_app';
const CHAT = 'oc_prec_chat';
const SENDER = 'ou_cross_host_bot';
const OWNER = 'ou_owner';
const chatKey = `chat:${CHAT}:${SENDER}`;
const globalKey = `global:${SENDER}`;

function setup(opts: { globalQuota?: boolean; globalExpiry?: boolean; blocked?: boolean; chatUsed?: number }) {
  const bot = registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [OWNER] });
  bot.resolvedAllowedUsers = [OWNER];
  if (opts.blocked) bot.resolvedBlockedUsers = [SENDER];
  const cfg = getBot(APP).config;
  cfg.chatGrants = { [CHAT]: [SENDER] };
  cfg.globalGrants = [SENDER];
  cfg.quotaState = { [chatKey]: { limit: 3, used: opts.chatUsed ?? 3 } };
  if (opts.globalQuota) cfg.quotaState[globalKey] = { limit: 5, used: 0 };
  if (opts.globalExpiry) cfg.grantExpiryState = { [globalKey]: { expiresAt: Date.now() + 3_600_000 } };
}

describe('unmetered global grant precedence over metered chat grant', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'grant-prec-'));
    __testOnly_resetBotRegistry();
  });
  afterEach(() => {
    __testOnly_resetBotRegistry();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('(a) unmetered global wins over an exhausted chat grant and is charged to the untracked global key', () => {
    setup({});
    for (const ev of [evaluateTalk(APP, CHAT, SENDER), evaluateBotTalk(APP, CHAT, SENDER)]) {
      expect(ev.allowed).toBe(true);
      expect(ev.reason).toBe('globalGrant');
      expect(ev.quotaKey).toBe(globalKey);
    }
    expect(getBot(APP).config.quotaState?.[globalKey]).toBeUndefined();
    expect(getBot(APP).config.quotaState?.[chatKey]).toEqual({ limit: 3, used: 3 });
  });

  it('(b1) quota-only global keeps chat grant first', () => {
    setup({ globalQuota: true, chatUsed: 1 });
    const ev = evaluateTalk(APP, CHAT, SENDER);
    expect(ev.reason).toBe('chatGrant');
    expect(ev.quotaKey).toBe(chatKey);
  });

  it('(b2) expiry-only global keeps chat grant first', () => {
    setup({ globalExpiry: true, chatUsed: 1 });
    const ev = evaluateTalk(APP, CHAT, SENDER);
    expect(ev.reason).toBe('chatGrant');
    expect(ev.quotaKey).toBe(chatKey);
  });

  it('(c) blocked still vetoes', () => {
    setup({ blocked: true });
    expect(evaluateBotTalk(APP, CHAT, SENDER)).toMatchObject({ allowed: false, reason: 'blocked' });
  });

  it('(d) talk-only: no operate', () => {
    setup({});
    expect(canOperate(APP, CHAT, SENDER)).toBe(false);
  });
});
