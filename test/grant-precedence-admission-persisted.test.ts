/**
 * bot-cross-auth：真实授权库（SQLite）+ 真实准入链路 enforceMessageQuotaForCliInput。
 * (a)  不限额全局授权 + 已用完的本群授权：放行，本群/全局计数持久值都不变。
 * (b1) 只有额度的全局授权：仍按本群授权计费，本群 used 1 → 2。
 * (b2) 只有有效期的全局授权：同上。
 * 会话群补测：出生后新增永久 global、global 有限化后切回来源 chat、以及 global
 * 耗尽撤销后来源 chat 的连续准入与耗尽撤销；全部重开 SQLite 断言持久计数/成员表。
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
const SESSION_GROUP = 'oc_prec_db_session_group';
const chatKey = `chat:${CHAT}:${BOT}`;
const globalKey = `global:${BOT}`;

let dir: string;
let savedMode: string | undefined;

async function boot(extra: {
  globalQuota?: boolean;
  globalExpiry?: boolean;
  chatUsed: number;
  chatLimit?: number;
  withChat?: boolean;
  withGlobal?: boolean;
}) {
  const quotaState: Record<string, { limit: number; used: number }> = {};
  if (extra.withChat !== false) quotaState[chatKey] = { limit: extra.chatLimit ?? 3, used: extra.chatUsed };
  if (extra.globalQuota) quotaState[globalKey] = { limit: 5, used: 0 };
  const grantExpiryState: Record<string, { expiresAt: number }> = {};
  if (extra.globalExpiry) grantExpiryState[globalKey] = { expiresAt: Date.now() + 3_600_000 };
  writeFileSync(join(dir, 'bots.json'), JSON.stringify([{
    larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['ou_owner'],
    chatGrants: extra.withChat === false ? {} : { [CHAT]: [BOT] },
    globalGrants: extra.withGlobal === false ? [] : [BOT], quotaState, grantExpiryState,
  }], null, 2));
  vi.resetModules();
  const registry = await import('../src/bot-registry.js');
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
  registry.getBot(APP).resolvedAllowedUsers = ['ou_owner'];
  const gss = await import('../src/services/grant-state-store.js');
  await gss.initGrantStateForDaemon({ larkAppId: APP, dataDir: dir });
  const sgs = await import('../src/services/session-groups-store.js');
  sgs.initSessionGroups(APP);
  const daemon = await import('../src/daemon.js');
  const ed = await import('../src/im/lark/event-dispatcher.js');
  const grants = await import('../src/services/grant-store.js');
  const readState = () => {
    const db = gss.SqliteGrantStateStore.open(dir);
    try { return db.loadState(APP); } finally { db.close(); }
  };
  const read = () => readState().quotaState ?? {};
  const admit = (msg: string, chatId = CHAT) => daemon.enforceMessageQuotaForCliInput(
    APP, chatId, BOT, msg, 'om_anchor', undefined, undefined, 'group', true,
  );
  return { admit, read, readState, sgs, ed, grants };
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

  it('session group: permanent global added after chat birth wins immediately without touching chat quota', async () => {
    const { admit, read, readState, sgs, ed, grants } = await boot({ chatUsed: 0, withGlobal: false });
    sgs.registerSessionGroup(SESSION_GROUP, {
      ownerOpenId: BOT, lastSessionId: '', originReason: 'chatGrant',
      originQuotaKey: chatKey, originChatId: CHAT,
    });
    expect(ed.evaluateTalk(APP, SESSION_GROUP, BOT)).toMatchObject({ reason: 'chatGrant', quotaKey: chatKey });

    await grants.addGlobalGrant(APP, BOT);
    expect(ed.evaluateTalk(APP, SESSION_GROUP, BOT)).toMatchObject({
      allowed: true, reason: 'globalGrant', quotaKey: globalKey,
    });

    const sequence: boolean[] = [];
    for (let i = 1; i <= 5; i++) sequence.push(await admit(`om_sg_a${i}`, SESSION_GROUP));
    expect(sequence).toEqual([true, true, true, true, true]);
    const quota = read();
    expect(quota[chatKey]).toEqual({ limit: 3, used: 0 });
    expect(quota[globalKey]).toBeUndefined();
    expect(readState().chatGrants?.[CHAT]).toContain(BOT);
    expect(readState().globalGrants).toContain(BOT);
  });

  it('session group: global-born provenance switches to source chat as soon as global becomes metered', async () => {
    // 提高 chat 上限以隔离优先级切换；chat 硬上限与来源撤销由下一条用例覆盖。
    const { admit, read, readState, sgs, ed, grants } = await boot({ chatUsed: 0, chatLimit: 10 });
    const birth = ed.evaluateTalk(APP, CHAT, BOT, undefined, undefined, 'p2p');
    expect(birth).toMatchObject({ reason: 'globalGrant', quotaKey: globalKey });
    sgs.registerSessionGroup(SESSION_GROUP, {
      ownerOpenId: BOT, lastSessionId: '', originReason: birth.reason,
      originQuotaKey: birth.quotaKey, originChatId: CHAT,
    });

    await grants.addGlobalGrant(APP, BOT, 1);
    expect(ed.evaluateTalk(APP, SESSION_GROUP, BOT)).toMatchObject({
      allowed: true, reason: 'chatGrant', quotaKey: chatKey, grantChatId: CHAT,
    });

    const sequence: boolean[] = [];
    for (let i = 1; i <= 4; i++) sequence.push(await admit(`om_sg_b${i}`, SESSION_GROUP));
    expect(sequence).toEqual([true, true, true, true]);
    const quota = read();
    expect(quota[chatKey]).toEqual({ limit: 10, used: 4 });
    expect(quota[globalKey]).toEqual({ limit: 1, used: 0 });
    expect(readState().chatGrants?.[CHAT]).toContain(BOT);
    expect(readState().globalGrants).toContain(BOT);
  });

  it('session group: after metered global is exhausted and revoked, a new source chat grant admits continuously', async () => {
    const { admit, read, readState, sgs, ed, grants } = await boot({ chatUsed: 0, withChat: false });
    const birth = ed.evaluateTalk(APP, CHAT, BOT, undefined, undefined, 'p2p');
    expect(birth).toMatchObject({ reason: 'globalGrant', quotaKey: globalKey });
    sgs.registerSessionGroup(SESSION_GROUP, {
      ownerOpenId: BOT, lastSessionId: '', originReason: birth.reason,
      originQuotaKey: birth.quotaKey, originChatId: CHAT,
    });

    await grants.addGlobalGrant(APP, BOT, 1);
    expect(ed.evaluateTalk(APP, SESSION_GROUP, BOT)).toMatchObject({ reason: 'globalGrant', quotaKey: globalKey });
    await expect(admit('om_sg_c1', SESSION_GROUP)).resolves.toBe(true);
    expect(read()[globalKey]).toEqual({ limit: 1, used: 1 });
    await expect(admit('om_sg_c2', SESSION_GROUP)).resolves.toBe(false);
    expect(read()[globalKey]).toBeUndefined();
    expect(readState().globalGrants ?? []).not.toContain(BOT);

    await grants.addChatGrant(APP, CHAT, BOT, 3);
    await expect(admit('om_sg_c3', SESSION_GROUP)).resolves.toBe(true);
    await expect(admit('om_sg_c4', SESSION_GROUP)).resolves.toBe(true);
    expect(read()[chatKey]).toEqual({ limit: 3, used: 2 });
    expect(ed.evaluateTalk(APP, SESSION_GROUP, BOT)).toMatchObject({
      allowed: true, reason: 'chatGrant', quotaKey: chatKey, grantChatId: CHAT,
    });

    await expect(admit('om_sg_c5', SESSION_GROUP)).resolves.toBe(true);
    await expect(admit('om_sg_c6', SESSION_GROUP)).resolves.toBe(false);
    expect(read()[chatKey]).toBeUndefined();
    expect(readState().chatGrants?.[CHAT] ?? []).not.toContain(BOT);
  });
});
