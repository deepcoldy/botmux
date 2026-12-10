/**
 * bot-cross-auth：真实授权库（SQLite）+ 真实准入链路 enforceMessageQuotaForCliInput。
 * (a)  不限额全局授权 + 已用完的本群授权：放行，本群/全局计数持久值都不变。
 * (b1) 只有额度的全局授权：仍按本群授权计费，本群 used 1 → 2。
 * (b2) 只有有效期的全局授权：同上。
 *
 * Run: bunx vitest run test/grant-precedence-admission-persisted.test.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    getChatInfo: vi.fn(async () => ({ userCount: 1, botCount: 2 })),
    getChatMode: vi.fn(async () => 'group'),
    listChatBotMembers: vi.fn(async () => []),
    replyMessage: vi.fn(async () => 'om_reply'),
    sendMessage: vi.fn(async () => 'om_send'),
    sendUserMessage: vi.fn(async () => 'om_dm'),
    updateMessage: vi.fn(async () => undefined),
    resolveAllowedUsersWithMap: vi.fn(async (_a: string, users: string[]) => ({ resolved: users, map: new Map() })),
  };
});

const APP = 'prec_db_app';
const CHAT = 'oc_prec_db';
const BOT = 'ou_cross_host_bot';
const chatKey = `chat:${CHAT}:${BOT}`;
const globalKey = `global:${BOT}`;

let dir: string;
let savedMode: string | undefined;

async function boot(extra: { globalQuota?: boolean; globalExpiry?: boolean; chatUsed: number }) {
  const quotaState: Record<string, { limit: number; used: number }> = { [chatKey]: { limit: 3, used: extra.chatUsed } };
  if (extra.globalQuota) quotaState[globalKey] = { limit: 5, used: 0 };
  const grantExpiryState: Record<string, { expiresAt: number }> = {};
  if (extra.globalExpiry) grantExpiryState[globalKey] = { expiresAt: Date.now() + 3_600_000 };
  writeFileSync(join(dir, 'bots.json'), JSON.stringify([{
    larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['ou_owner'],
    chatGrants: { [CHAT]: [BOT] }, globalGrants: [BOT], quotaState, grantExpiryState,
  }], null, 2));
  vi.resetModules();
  const registry = await import('../src/bot-registry.js');
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
  registry.getBot(APP).resolvedAllowedUsers = ['ou_owner'];
  const gss = await import('../src/services/grant-state-store.js');
  await gss.initGrantStateForDaemon({ larkAppId: APP, dataDir: dir });
  const daemon = await import('../src/daemon.js');
  const read = () => {
    const db = gss.SqliteGrantStateStore.open(dir);
    try { return db.loadState(APP).quotaState ?? {}; } finally { db.close(); }
  };
  const admit = (msg: string) => daemon.enforceMessageQuotaForCliInput(
    APP, CHAT, BOT, msg, 'om_anchor', undefined, undefined, 'group', true,
  );
  return { admit, read };
}

describe('global-over-chat precedence on the persisted admission path', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-prec-db-'));
    process.env.BOTS_CONFIG = join(dir, 'bots.json');
    process.env.SESSION_DATA_DIR = dir;
    // 固定为非 primary：primary 模式会选 bots.json 后端并在准入处 fail closed（见 initGrantStateForDaemon）。
    savedMode = process.env.BOTMUX_COORDINATION_MODE;
    process.env.BOTMUX_COORDINATION_MODE = 'disabled';
  });
  afterEach(() => {
    delete process.env.BOTS_CONFIG;
    delete process.env.SESSION_DATA_DIR;
    if (savedMode === undefined) delete process.env.BOTMUX_COORDINATION_MODE;
    else process.env.BOTMUX_COORDINATION_MODE = savedMode;
    rmSync(dir, { recursive: true, force: true });
  });

  it('(a) unmetered global: admitted, exhausted chat row and global key unchanged', async () => {
    const { admit, read } = await boot({ chatUsed: 3 });
    await expect(admit('om_a1')).resolves.toBe(true);
    await expect(admit('om_a2')).resolves.toBe(true);
    const q = read();
    expect(q[chatKey]).toEqual({ limit: 3, used: 3 });
    expect(q[globalKey]).toBeUndefined();
  });

  it('(b1) quota-only global: chat row charged 1 -> 2', async () => {
    const { admit, read } = await boot({ chatUsed: 1, globalQuota: true });
    await expect(admit('om_b1')).resolves.toBe(true);
    const q = read();
    expect(q[chatKey]).toEqual({ limit: 3, used: 2 });
    expect(q[globalKey]).toEqual({ limit: 5, used: 0 });
  });

  it('(b2) expiry-only global: chat row charged 1 -> 2', async () => {
    const { admit, read } = await boot({ chatUsed: 1, globalExpiry: true });
    await expect(admit('om_b2')).resolves.toBe(true);
    expect(read()[chatKey]).toEqual({ limit: 3, used: 2 });
  });
});
