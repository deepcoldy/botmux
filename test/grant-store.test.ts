/**
 * grant-store 持久化语义单测。两个持久层后端（bots.json / SQLite 授权库）跑同一套用例：
 * 预置状态一律写进 bots.json —— SQLite 后端在 initGrantStateForDaemon 时把它并入授权库，
 * 因此每条用例也顺带走了一遍迁移导入。授权字段的断言经 readGrants() 读当前后端。
 * Run: bun run vitest run test/grant-store.test.ts
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

import * as registry from '../src/bot-registry.js';
import * as store from '../src/services/grant-store.js';
import * as grantStateStore from '../src/services/grant-state-store.js';
import * as btwQuota from '../src/services/codex-app-btw-quota.js';

let configPath: string;
let dataDir: string;
let backend: 'bots-json' | 'sqlite';

async function freshModules() {
  grantStateStore.__resetGrantStateForTest();
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
  if (backend === 'sqlite') await grantStateStore.initGrantStateForDaemon({ larkAppId: 'a1', dataDir });
  return { registry, store };
}

function writeConfig(entry: Record<string, unknown>) {
  writeFileSync(configPath, JSON.stringify([{ larkAppId: 'a1', larkAppSecret: 's', cliId: 'claude-code', ...entry }], null, 2), 'utf-8');
}
function readConfig(): any { return JSON.parse(readFileSync(configPath, 'utf-8'))[0]; }
/** 当前后端里持久化的授权状态（bots.json 后端直接取条目上的原始字段）。 */
function readGrants(): any {
  if (backend === 'bots-json') {
    const { chatGrants, globalGrants, quotaState, grantExpiryState, dispatchLaunchQuotaReceipts } = readConfig();
    return { chatGrants, globalGrants, quotaState, grantExpiryState, dispatchLaunchQuotaReceipts };
  }
  const db = grantStateStore.SqliteGrantStateStore.open(dataDir);
  try { return db.loadState('a1'); } finally { db.close(); }
}

beforeEach(() => {
  grantStateStore.__resetGrantStateForTest();
  registry.__testOnly_resetBotRegistry();
  const dir = mkdtempSync(join(tmpdir(), 'botmux-grant-store-'));
  configPath = join(dir, 'bots.json');
  dataDir = dir;
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('SESSION_DATA_DIR', dir); // isolate allowedUsers sidecar (revokeGrant writes it) + grants.sqlite
});
afterEach(() => {
  grantStateStore.__resetGrantStateForTest();
  registry.__testOnly_resetBotRegistry();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each(['bots-json', 'sqlite'] as const)('grant-store [%s]', (kind) => {
  beforeEach(() => { backend = kind; });

  it('addChatGrant persists & syncs in-memory; only affects given chat', async () => {
    writeConfig({
      allowedUsers: ['ou_owner'],
      allowedChatGroups: ['oc_existing'],
      globalGrants: ['ou_existing_global'],
    });
    const { registry, store } = await freshModules();
    const r = await store.addChatGrant('a1', 'oc_1', 'ou_guest');
    expect(r).toEqual({ ok: true, created: true });
    expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_guest'] });
    expect(registry.getBot('a1').config.chatGrants).toEqual({ oc_1: ['ou_guest'] });
    expect(readConfig().allowedUsers).toEqual(['ou_owner']);
    expect(readConfig().allowedChatGroups).toEqual(['oc_existing']);
    expect(readGrants().globalGrants).toEqual(['ou_existing_global']);
    // idempotent
    expect(await store.addChatGrant('a1', 'oc_1', 'ou_guest')).toEqual({ ok: true, created: false });
  });

  it('reads an expired exact chat grant as inactive without removing the manageable grant', async () => {
    const now = Date.now();
    writeConfig({
      chatGrants: {
        oc_1: ['ou_expired', 'ou_boundary', 'ou_future', 'ou_permanent'],
        oc_other: ['ou_expired'],
      },
      globalGrants: ['ou_expired'],
      quotaState: { 'chat:oc_1:ou_expired': { limit: 3, used: 1 } },
      grantExpiryState: {
        'chat:oc_1:ou_expired': { expiresAt: now - 1 },
        'chat:oc_1:ou_boundary': { expiresAt: now },
        'chat:oc_1:ou_future': { expiresAt: now + 60_000 },
        'global:ou_permanent': { expiresAt: now - 1 },
      },
    });
    const { store } = await freshModules();
    const { applyExactChatGrantRequest } = await import('../src/services/exact-chat-grant.js');
    const stored = readGrants();
    const read = (chatId: string, subjectOpenIds: string[]) => applyExactChatGrantRequest({
      operation: 'readback', receiverLarkAppId: 'a1', chatId, subjectOpenIds,
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const result = await read('oc_1', ['ou_expired', 'ou_boundary', 'ou_future', 'ou_permanent', 'ou_absent']);
    clock.mockRestore();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.subjects.map(row => [row.subjectOpenId, row.chatGrantActive, row.grantsTalk])).toEqual([
      ['ou_expired', false, false], ['ou_boundary', false, false],
      ['ou_future', true, true], ['ou_permanent', true, true], ['ou_absent', false, false],
    ]);
    expect(result.grantsTalk).toBe(false);
    expect(result.subjects.every(row => !row.changed && !row.grantsOperate)).toBe(true);
    expect(await read('oc_other', ['ou_expired'])).toMatchObject({ grantsTalk: true });
    expect(await read('oc_1', ['ou_expired'])).toMatchObject({ grantsTalk: false });
    expect(readGrants()).toEqual(stored);
    expect(await store.addChatGrant('a1', 'oc_1', 'ou_boundary', undefined, now + 60_000)).toMatchObject({ ok: true });
    expect(await read('oc_1', ['ou_boundary'])).toMatchObject({ grantsTalk: true });
    expect(await applyExactChatGrantRequest({
      operation: 'revoke', receiverLarkAppId: 'a1', chatId: 'oc_1', subjectOpenIds: ['ou_expired'],
    })).toMatchObject({ ok: true, subjects: [{ changed: true }] });
    expect(readGrants().chatGrants.oc_other).toEqual(['ou_expired']);
  });

  it('revokeGrant refuses to empty resolvedAllowedUsers (would_open_bot)', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { store } = await freshModules();
    const r = await store.revokeGrant('a1', 'oc_1', 'ou_owner');
    expect(r).toEqual({ ok: false, reason: 'would_open_bot' });
  });

  it('revokeGrant refuses to revoke the owner even when others remain (#2)', async () => {
    writeConfig({ allowedUsers: ['ou_owner', 'ou_guest'] });
    const { store } = await freshModules();
    const r = await store.revokeGrant('a1', 'oc_1', 'ou_owner');
    expect(r).toEqual({ ok: false, reason: 'would_open_bot' });
  });

  it('revokeGrant atomically removes chat+global for a normal user', async () => {
    writeConfig({ allowedUsers: ['ou_owner', 'ou_guest'], chatGrants: { oc_1: ['ou_guest'] } });
    const { registry, store } = await freshModules();
    const r = await store.revokeGrant('a1', 'oc_1', 'ou_guest');
    expect(r).toEqual({ ok: true, removed: { chat: true, global: true, globalTalk: false } });
    expect(readConfig().allowedUsers).toEqual(['ou_owner']);
    expect(readGrants().chatGrants).toBeUndefined();
    expect(registry.getBot('a1').resolvedAllowedUsers).toEqual(['ou_owner']);
    expect(registry.getBot('a1').config.chatGrants).toBeUndefined();
  });

  it('revokeGrant deletes email raw entry via resolution map', async () => {
    writeConfig({ allowedUsers: ['owner@x.com', 'guest@x.com'] });
    const { registry, store } = await freshModules();
    const bot = registry.getBot('a1');
    // simulate post-startup email resolution
    bot.resolvedAllowedUsers = ['ou_owner', 'ou_guest'];
    bot.rawAllowedUserResolution = new Map([['owner@x.com', 'ou_owner'], ['guest@x.com', 'ou_guest']]);
    const r = await store.revokeGrant('a1', 'oc_1', 'ou_guest');
    expect(r.ok).toBe(true);
    expect(readConfig().allowedUsers).toEqual(['owner@x.com']);
    expect(bot.resolvedAllowedUsers).toEqual(['ou_owner']);
  });

  it('revokeGrant prunes only the revoked allowed key, never blockedUsers keys in shared sidecar (P1c)', async () => {
    writeConfig({ allowedUsers: ['owner@x.com', 'guest@x.com'], blockedUsers: ['banned@x.com'] });
    const { registry, store } = await freshModules();
    const bot = registry.getBot('a1');
    bot.resolvedAllowedUsers = ['ou_owner', 'ou_guest'];
    bot.rawAllowedUserResolution = new Map([['owner@x.com', 'ou_owner'], ['guest@x.com', 'ou_guest']]);
    bot.resolvedBlockedUsers = ['ou_banned'];
    // Seed the shared sidecar with BOTH legs' raw→ou_ cache (as a healthy prior
    // resolve would leave it).
    const dataDir = process.env.SESSION_DATA_DIR!;
    const { writeAllowedUsersResolveCache, readAllowedUsersResolveCache } = await import('../src/utils/allowed-users-cache.js');
    writeAllowedUsersResolveCache(dataDir, 'a1', {
      map: { 'owner@x.com': 'ou_owner', 'guest@x.com': 'ou_guest', 'banned@x.com': 'ou_banned' },
    });

    const r = await store.revokeGrant('a1', 'oc_1', 'ou_guest');
    expect(r.ok).toBe(true);

    const cacheAfter = readAllowedUsersResolveCache(dataDir, 'a1');
    // revoked allowed key is pruned …
    expect(cacheAfter['guest@x.com']).toBeUndefined();
    // … but the blockedUsers key (shared sidecar) must survive the /revoke write.
    expect(cacheAfter['banned@x.com']).toBe('ou_banned');
    expect(cacheAfter['owner@x.com']).toBe('ou_owner');
  });

  it('addGlobalGrant persists & syncs in-memory; idempotent; never touches allowedUsers', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { registry, store } = await freshModules();
    const r = await store.addGlobalGrant('a1', 'ou_peer_bot');
    expect(r).toEqual({ ok: true, created: true });
    expect(readGrants().globalGrants).toEqual(['ou_peer_bot']);
    expect(registry.getBot('a1').config.globalGrants).toEqual(['ou_peer_bot']);
    expect(readConfig().allowedUsers).toEqual(['ou_owner']);  // talk-only: operate tier untouched
    // idempotent
    expect(await store.addGlobalGrant('a1', 'ou_peer_bot')).toEqual({ ok: true, created: false });
    expect(readGrants().globalGrants).toEqual(['ou_peer_bot']);
  });

  it('revokeGrant removes a globalGrants-only target (globalTalk), not blocked by would_open guard', async () => {
    // ou_peer 只在 globalGrants 里、不在 allowedUsers → would_open_bot 守卫不该拦它。
    writeConfig({ allowedUsers: ['ou_owner'], globalGrants: ['ou_peer', 'ou_other'] });
    const { registry, store } = await freshModules();
    const r = await store.revokeGrant('a1', 'oc_x', 'ou_peer');
    expect(r).toEqual({ ok: true, removed: { chat: false, global: false, globalTalk: true } });
    expect(readGrants().globalGrants).toEqual(['ou_other']);
    expect(registry.getBot('a1').config.globalGrants).toEqual(['ou_other']);
    expect(readConfig().allowedUsers).toEqual(['ou_owner']);  // untouched
  });

  it('revokeGrant deletes the globalGrants key entirely when it becomes empty', async () => {
    writeConfig({ allowedUsers: ['ou_owner'], globalGrants: ['ou_solo'] });
    const { registry, store } = await freshModules();
    const r = await store.revokeGrant('a1', 'oc_x', 'ou_solo');
    expect(r.ok).toBe(true);
    expect(readGrants().globalGrants).toBeUndefined();
    expect(registry.getBot('a1').config.globalGrants).toBeUndefined();
  });

  it('addAllowedChatGroup persists the chat_id & syncs in-memory; idempotent', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { registry, store } = await freshModules();
    const r = await store.addAllowedChatGroup('a1', 'oc_team');
    expect(r).toEqual({ ok: true, created: true });
    expect(readConfig().allowedChatGroups).toEqual(['oc_team']);
    expect(registry.getBot('a1').config.allowedChatGroups).toEqual(['oc_team']);
    // idempotent
    expect(await store.addAllowedChatGroup('a1', 'oc_team')).toEqual({ ok: true, created: false });
    expect(readConfig().allowedChatGroups).toEqual(['oc_team']);
  });

  it('removeAllowedChatGroup removes the chat_id from disk & memory', async () => {
    writeConfig({ allowedUsers: ['ou_owner'], allowedChatGroups: ['oc_team', 'oc_other'] });
    const { registry, store } = await freshModules();
    const r = await store.removeAllowedChatGroup('a1', 'oc_team');
    expect(r).toEqual({ ok: true, removed: true });
    expect(readConfig().allowedChatGroups).toEqual(['oc_other']);
    expect(registry.getBot('a1').config.allowedChatGroups).toEqual(['oc_other']);
    // removing one that isn't there
    expect(await store.removeAllowedChatGroup('a1', 'oc_team')).toEqual({ ok: true, removed: false });
  });

});

describe.each(['bots-json', 'sqlite'] as const)('grant-store message quota [%s]', (kind) => {
  beforeEach(() => { backend = kind; });

  it('charges a dispatch launch receipt exactly once across repeated calls', async () => {
    const quotaKey = 'chat:oc_1:ou_g';
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_g'] },
      quotaState: { [quotaKey]: { limit: 3, used: 0 } },
    });
    const { registry, store } = await freshModules();
    const input = {
      larkAppId: 'a1', quotaKey, receiptId: `quota_${'1'.repeat(32)}`, sourceOpenId: 'ou_g', grantChatId: 'oc_1',
    };
    expect(await store.consumeDispatchLaunchQuotaOnce(input)).toEqual({ allow: true });
    expect(await store.consumeDispatchLaunchQuotaOnce(input)).toEqual({ allow: true });
    expect(readGrants().quotaState[quotaKey]).toEqual({ limit: 3, used: 1 });
    expect(readGrants().dispatchLaunchQuotaReceipts[`quota_${'1'.repeat(32)}`]).toMatchObject({ allow: true });
    expect(registry.getBot('a1').config.quotaState?.[quotaKey]).toEqual({ limit: 3, used: 1 });
  });

  it('persists a denied dispatch receipt without changing exhausted quota', async () => {
    const quotaKey = 'chat:oc_1:ou_g';
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_g'] },
      quotaState: { [quotaKey]: { limit: 2, used: 2 } },
    });
    const { store } = await freshModules();
    const input = {
      larkAppId: 'a1', quotaKey, receiptId: `quota_${'2'.repeat(32)}`, sourceOpenId: 'ou_g', grantChatId: 'oc_1',
    };
    expect(await store.consumeDispatchLaunchQuotaOnce(input)).toEqual({ allow: false });
    expect(await store.consumeDispatchLaunchQuotaOnce(input)).toEqual({ allow: false });
    expect(readGrants().quotaState[quotaKey]).toEqual({ limit: 2, used: 2 });
    expect(readGrants().dispatchLaunchQuotaReceipts[`quota_${'2'.repeat(32)}`]).toMatchObject({ allow: false });
  });

  it('fails closed when the frozen dispatch quota key no longer has its grant', async () => {
    const quotaKey = 'chat:oc_1:ou_g';
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { store } = await freshModules();
    expect(await store.consumeDispatchLaunchQuotaOnce({
      larkAppId: 'a1', quotaKey, receiptId: `quota_${'4'.repeat(32)}`, sourceOpenId: 'ou_g', grantChatId: 'oc_1',
    })).toEqual({ allow: false });
    expect(readGrants().dispatchLaunchQuotaReceipts[`quota_${'4'.repeat(32)}`]).toMatchObject({ allow: false });
    expect(readGrants().quotaState).toBeUndefined();
  });

  it('atomically exhausts finite dispatch quota and revokes the matching chat grant', async () => {
    const quotaKey = 'chat:oc_1:ou_g';
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_g', 'ou_other'] },
      quotaState: { [quotaKey]: { limit: 1, used: 0 } },
      grantExpiryState: { [quotaKey]: { expiresAt: Date.now() + 60_000 } },
    });
    const { registry, store } = await freshModules();
    expect(await store.consumeDispatchLaunchQuotaOnce({
      larkAppId: 'a1', quotaKey, receiptId: `quota_${'3'.repeat(32)}`, sourceOpenId: 'ou_g', grantChatId: 'oc_1',
    })).toEqual({ allow: true });
    expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_other'] });
    expect(readGrants().quotaState).toBeUndefined();
    expect(readGrants().grantExpiryState).toBeUndefined();
    expect(registry.getBot('a1').config.chatGrants).toEqual({ oc_1: ['ou_other'] });
    expect(registry.getBot('a1').config.dispatchLaunchQuotaReceipts?.[`quota_${'3'.repeat(32)}`]).toMatchObject({ allow: true });
  });

  it('F1: consumeCollabAdmissionOnce 扣费+回执同事务，重复调用 used 不再增', async () => {
    const quotaKey = 'chat:oc_1:ou_g';
    const receiptId = `adm_${'a'.repeat(64)}`;
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_g'] },
      quotaState: { [quotaKey]: { limit: 3, used: 0 } },
    });
    const { registry, store } = await freshModules();
    const input = { larkAppId: 'a1', receiptId, quotaKey, sourceOpenId: 'ou_g', reason: 'chatGrant' };
    const r1 = await store.consumeCollabAdmissionOnce(input);
    expect(r1.allow).toBe(true);
    expect(r1.used).toBe(1);
    expect(r1.chargedAt).toBeTruthy();
    // 重复调用（崩溃重投）：同 receiptId，used 不再增，且 facts 恒等（G2）
    const r2 = await store.consumeCollabAdmissionOnce(input);
    expect(r2.allow).toBe(true);
    expect(r2.used).toBe(1);
    expect(r2.chargedAt).toBe(r1.chargedAt); // chargedAt 从持久回执回放，不漂移
    expect(r2.reason).toBe('chatGrant');
    expect(readGrants().quotaState[quotaKey]).toEqual({ limit: 3, used: 1 });
    expect(readGrants().dispatchLaunchQuotaReceipts[receiptId]).toMatchObject({ allow: true, used: 1, reason: 'chatGrant', quotaKey });
    expect(registry.getBot('a1').config.dispatchLaunchQuotaReceipts?.[receiptId]).toMatchObject({ allow: true, used: 1 });
  });

  it('G1: globalGrant 来源（quotaKey=global:）不靠 grantChatId，正常扣费 + origin 正确', async () => {
    const quotaKey = 'global:ou_g';
    const receiptId = `adm_${'d'.repeat(64)}`;
    writeConfig({
      allowedUsers: ['ou_owner'],
      globalGrants: ['ou_g'],
      quotaState: { [quotaKey]: { limit: 3, used: 0 } },
    });
    const { store } = await freshModules();
    // sourceOpenId=ou_g，quotaKey=global:ou_g，无 grantChatId 也应命中 globalGrant
    const r = await store.consumeCollabAdmissionOnce({ larkAppId: 'a1', receiptId, quotaKey, sourceOpenId: 'ou_g', reason: 'globalGrant' });
    expect(r.allow).toBe(true);
    expect(r.used).toBe(1);
    expect(readGrants().quotaState[quotaKey]).toEqual({ limit: 3, used: 1 });
    expect(readGrants().dispatchLaunchQuotaReceipts[receiptId]).toMatchObject({ allow: true, reason: 'globalGrant', quotaKey });
  });

  it('G1: globalGrant 当前 DM 无 chatGrant 也不被误拒（不再写 allow=false 拒绝回执）', async () => {
    const quotaKey = 'global:ou_g';
    const receiptId = `adm_${'e'.repeat(64)}`;
    writeConfig({
      allowedUsers: ['ou_owner'],
      globalGrants: ['ou_g'],
      quotaState: { [quotaKey]: { limit: 1, used: 0 } },
    });
    const { store } = await freshModules();
    const r = await store.consumeCollabAdmissionOnce({ larkAppId: 'a1', receiptId, quotaKey, sourceOpenId: 'ou_g', reason: 'globalGrant' });
    expect(r.allow).toBe(true);
    // 耗尽后撤销 global grant
    expect(readGrants().globalGrants).toBeUndefined();
  });

  it('F2: 免额度授权（无 quotaKey）consumeCollabAdmissionOnce 写 used=0 回执，reason 准确', async () => {
    const receiptId = `adm_${'b'.repeat(64)}`;
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { store } = await freshModules();
    const r = await store.consumeCollabAdmissionOnce({ larkAppId: 'a1', receiptId, sourceOpenId: 'ou_owner', reason: 'allowedUser' });
    expect(r.allow).toBe(true);
    expect(r.used).toBe(0);
    expect(r.quotaKey).toBeUndefined();
    expect(readGrants().dispatchLaunchQuotaReceipts[receiptId]).toMatchObject({ allow: true, reason: 'allowedUser' });
    expect(readGrants().dispatchLaunchQuotaReceipts[receiptId].used ?? 0).toBe(0);
    expect(readGrants().quotaState).toBeUndefined();
  });

  it('F1: 半写后从 durable receipt 重建 provenance（getCollabAdmissionReceipt）', async () => {
    const quotaKey = 'chat:oc_1:ou_g';
    const receiptId = `adm_${'c'.repeat(64)}`;
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_g'] },
      quotaState: { [quotaKey]: { limit: 3, used: 0 } },
    });
    const { store } = await freshModules();
    await store.consumeCollabAdmissionOnce({ larkAppId: 'a1', receiptId, quotaKey, sourceOpenId: 'ou_g', reason: 'chatGrant' });
    const durable = store.getCollabAdmissionReceipt('a1', receiptId);
    expect(durable).toMatchObject({ allow: true, used: 1, reason: 'chatGrant', quotaKey });
  });

  it('G2: 同 receiptId 重投 facts 恒等（假时钟控制 chargedAt 不漂移，来源变更仍回放原 provenance）', async () => {
    const quotaKey = 'chat:oc_1:ou_g';
    const receiptId = `adm_${'f'.repeat(64)}`;
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_g'] },
      quotaState: { [quotaKey]: { limit: 3, used: 0 } },
    });
    const { store } = await freshModules();
    const r1 = await store.consumeCollabAdmissionOnce({ larkAppId: 'a1', receiptId, quotaKey, sourceOpenId: 'ou_g', reason: 'chatGrant' });
    // 来源变更（reason 换成 globalGrant），同 receiptId 仍回放原 chatGrant provenance
    const r2 = await store.consumeCollabAdmissionOnce({ larkAppId: 'a1', receiptId, quotaKey, sourceOpenId: 'ou_g', reason: 'globalGrant' });
    expect(r2.allow).toBe(true);
    expect(r2.used).toBe(1);
    expect(r2.reason).toBe('chatGrant'); // 回放原 provenance，不拼接当前输入
    expect(r2.chargedAt).toBe(r1.chargedAt);
    expect(r2.quotaKey).toBe(quotaKey);
  });

  it('PR-3a: consumeCollabKickoffOnce kick_<64hex> 幂等不二扣', async () => {
    const quotaKey = 'chat:oc_1:ou_g';
    const receiptId = `kick_${'a'.repeat(64)}`;
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_g'] },
      quotaState: { [quotaKey]: { limit: 3, used: 0 } },
    });
    const { store } = await freshModules();
    const input = { larkAppId: 'a1', receiptId, quotaKey, sourceOpenId: 'ou_g', reason: 'chatGrant' };
    const r1 = await store.consumeCollabKickoffOnce(input);
    expect(r1.allow).toBe(true);
    expect(r1.used).toBe(1);
    // 重复 prepare/query：同 receiptId 不二扣
    const r2 = await store.consumeCollabKickoffOnce(input);
    expect(r2.allow).toBe(true);
    expect(r2.used).toBe(1);
    expect(readGrants().quotaState[quotaKey]).toEqual({ limit: 3, used: 1 });
    expect(readGrants().dispatchLaunchQuotaReceipts[receiptId]).toMatchObject({ allow: true, used: 1, reason: 'chatGrant' });
  });

  it('persists expiry and re-granting as permanent clears only the expiry record', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { registry, store } = await freshModules();
    const expiresAt = Date.now() + 60_000;
    await store.addChatGrant('a1', 'oc_1', 'ou_g', 3, expiresAt);
    expect(readGrants().grantExpiryState).toEqual({ 'chat:oc_1:ou_g': { expiresAt } });
    expect(registry.getBot('a1').config.grantExpiryState).toEqual({ 'chat:oc_1:ou_g': { expiresAt } });
    await store.addChatGrant('a1', 'oc_1', 'ou_g', 3);
    expect(readGrants().grantExpiryState).toBeUndefined();
    expect(registry.getBot('a1').config.grantExpiryState).toBeUndefined();
  });

  it('expired cleanup is conditional and cannot remove a freshly renewed grant', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { registry, store } = await freshModules();
    const expiredAt = Date.now() - 1;
    await store.addChatGrant('a1', 'oc_1', 'ou_g', 3, expiredAt);
    const renewedAt = Date.now() + 60_000;
    await store.addChatGrant('a1', 'oc_1', 'ou_g', 3, renewedAt);
    expect(await store.removeExpiredGrant('a1', 'chat', 'oc_1', 'ou_g', expiredAt))
      .toEqual({ ok: true, removed: false });
    expect(registry.getBot('a1').config.chatGrants).toEqual({ oc_1: ['ou_g'] });
    expect(await store.removeExpiredGrant('a1', 'chat', 'oc_1', 'ou_g', renewedAt, renewedAt))
      .toEqual({ ok: true, removed: true });
    expect(readGrants().chatGrants).toBeUndefined();
    expect(readGrants().quotaState).toBeUndefined();
    expect(readGrants().grantExpiryState).toBeUndefined();
  });

  it('expired cleanup holding a stale observed expiry cannot remove a grant renewed as permanent', async () => {
    // 清理方（下一条消息 / 定时清扫）观察到旧的过期值后，owner 把授权续成永久：有效期记录已删，
    // 当前值为空 ≠ 观察值 → 绝不能删成员。只判「当前是否在未来」的实现会在这里误删。
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { registry, store } = await freshModules();
    const expiredAt = Date.now() - 1;
    await store.addChatGrant('a1', 'oc_1', 'ou_g', undefined, expiredAt);
    await store.addChatGrant('a1', 'oc_1', 'ou_g'); // 续成永久
    expect(await store.removeExpiredGrant('a1', 'chat', 'oc_1', 'ou_g', expiredAt)).toEqual({ ok: true, removed: false });
    expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_g'] });
    expect(registry.getBot('a1').config.chatGrants).toEqual({ oc_1: ['ou_g'] });
    // 同理覆盖 global scope
    await store.addGlobalGrant('a1', 'ou_g', undefined, expiredAt);
    await store.addGlobalGrant('a1', 'ou_g');
    expect(await store.removeExpiredGrant('a1', 'global', undefined, 'ou_g', expiredAt)).toEqual({ ok: true, removed: false });
    expect(readGrants().globalGrants).toEqual(['ou_g']);
  });

  it('addChatGrant with quota writes a scope-aware quotaState record (disk + memory)', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { registry, store } = await freshModules();
    await store.addChatGrant('a1', 'oc_1', 'ou_g', 5);
    expect(readGrants().quotaState).toEqual({ 'chat:oc_1:ou_g': { limit: 5, used: 0 } });
    expect(registry.getBot('a1').config.quotaState).toEqual({ 'chat:oc_1:ou_g': { limit: 5, used: 0 } });
  });

  it('re-granting with a new quota resets used to 0 (refill); without quota deletes the record', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { store } = await freshModules();
    await store.addChatGrant('a1', 'oc_1', 'ou_g', 5);
    await store.consumeQuota('a1', 'chat:oc_1:ou_g');
    await store.consumeQuota('a1', 'chat:oc_1:ou_g');
    expect(readGrants().quotaState['chat:oc_1:ou_g'].used).toBe(2);
    await store.addChatGrant('a1', 'oc_1', 'ou_g', 3); // refill
    expect(readGrants().quotaState['chat:oc_1:ou_g']).toEqual({ limit: 3, used: 0 });
    await store.addChatGrant('a1', 'oc_1', 'ou_g'); // no quota → unlimited (record gone)
    expect(readGrants().quotaState).toBeUndefined();
  });

  it('addGlobalGrant with quota uses the global key', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { store } = await freshModules();
    await store.addGlobalGrant('a1', 'ou_g', 7);
    expect(readGrants().quotaState).toEqual({ 'global:ou_g': { limit: 7, used: 0 } });
  });

  it('consumeQuota: tracked=false when no record; increments; exhausted on last; allow=false past limit', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { store } = await freshModules();
    expect(await store.consumeQuota('a1', 'chat:oc_1:ou_none')).toMatchObject({ tracked: false, allow: true });
    await store.addChatGrant('a1', 'oc_1', 'ou_g', 2);
    expect(await store.consumeQuota('a1', 'chat:oc_1:ou_g')).toMatchObject({ tracked: true, allow: true, exhausted: false, used: 1, limit: 2 });
    expect(await store.consumeQuota('a1', 'chat:oc_1:ou_g')).toMatchObject({ tracked: true, allow: true, exhausted: true, used: 2, limit: 2 });
    // already at/over limit → allow:false (block + heal)
    expect(await store.consumeQuota('a1', 'chat:oc_1:ou_g')).toMatchObject({ tracked: true, allow: false });
  });

  it('consumeQuota(expiredGrant) current expiry <= now: atomically clears membership+quota+expiry AND falls to default', async () => {
    // codex delta round-5: oncall ∩ 过期 chatGrant。清理+额度决策收口进 consumeQuota 同一把锁。
    // CAS 命中(磁盘 expiry==observed 且过期) → 原子清「成员+quota+expiry」+ 回落 default {7,1}。
    // 断言成员被删（否则重启当永久授权=提权）+ 陈旧 {2,2} 不再误拒。
    const qk = 'chat:oc_1:ou_x';
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_x'] },
      quotaState: { [qk]: { limit: 2, used: 2 } },              // 陈旧已耗尽
      grantExpiryState: { [qk]: { expiresAt: 1000 } },          // 已过期
    });
    const { registry, store } = await freshModules();
    const r = await store.consumeQuota('a1', qk, 7, { scope: 'chat', chatId: 'oc_1', openId: 'ou_x', now: 5000 });
    expect(r).toMatchObject({ tracked: true, allow: true, used: 1, limit: 7 }); // 回落 default，不再看到 {2,2}
    expect(readGrants().chatGrants).toBeUndefined();                 // 成员原子清掉（磁盘）
    expect(registry.getBot('a1').config.chatGrants).toBeUndefined(); // 内存一致
    expect(readGrants().grantExpiryState).toBeUndefined();
    expect(readGrants().quotaState).toEqual({ [qk]: { limit: 7, used: 1 } });
  });

  it('consumeQuota(expiredGrant) renewed-to-UNLIMITED (future expiry, still member): stays unlimited, def NOT applied', async () => {
    // codex delta round-5 关键角落：evaluate 观察到旧 expiry→给 expiredGrantCleanup(observed=1000)，
    // 但 owner 并发把 grant 续成永久/不限（清 quota + 清 expiry）。锁内 CAS 用旧 observed 不命中当前
    //（当前 expiry 已 undefined）→ grant 仍 live → **绝不兜 default**：无 quota 记录 → tracked:false 不限。
    const qk = 'chat:oc_1:ou_x';
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_x'] },
      // 续期为永久不限后的磁盘态：无 quota 记录、无 expiry 记录
    });
    const { store } = await freshModules();
    const r = await store.consumeQuota('a1', qk, 7, { scope: 'chat', chatId: 'oc_1', openId: 'ou_x', now: 5000 });
    expect(r).toMatchObject({ tracked: false, allow: true });    // 保持不限，未被 def=7 套回
    expect(readGrants().quotaState).toBeUndefined();             // 没被 lazy-init 成 {7,1}
    expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_x'] }); // live 成员保留（续期未过期，不误清）
  });

  it('consumeQuota(expiredGrant) renewed-to-FINITE-N (future expiry): consumes existing record, def NOT applied', async () => {
    // 续期为「有限 N」：expiry 变新 + quota 记录重置。旧 observed CAS 不命中 → 按现有 {5,1} 记录消费，
    // 不兜 default（不会把 5 覆盖成 7）。
    const qk = 'chat:oc_1:ou_x';
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_x'] },
      quotaState: { [qk]: { limit: 5, used: 1 } },               // 续期后的新有限记录
      grantExpiryState: { [qk]: { expiresAt: 99999 } },          // 续期到未来
    });
    const { store } = await freshModules();
    const r = await store.consumeQuota('a1', qk, 7, { scope: 'chat', chatId: 'oc_1', openId: 'ou_x', now: 5000 });
    expect(r).toMatchObject({ tracked: true, allow: true, used: 2, limit: 5 }); // 消费现有 {5}，非 7
    expect(readGrants().grantExpiryState).toEqual({ [qk]: { expiresAt: 99999 } }); // 新 expiry 未动
  });

  it('consumeQuota(expiredGrant) grant ALREADY CLEANED (member absent, no expiry) + no rec → falls to default {7,1}', async () => {
    // codex delta round-6：CAS miss 的第三态——过期 grant 已被别处整条清（revoke / 另一清理者）。
    // 此时用户已非成员 = 只是普通 oncall 访客，本条必须按 oncall default 计数，绝不能误判「不限」放行免费。
    const qk = 'chat:oc_1:ou_x';
    writeConfig({
      allowedUsers: ['ou_owner'],
      // 无 chatGrants 成员、无 quota、无 expiry（整条已被清）
    });
    const { store } = await freshModules();
    const r = await store.consumeQuota('a1', qk, 7, { scope: 'chat', chatId: 'oc_1', openId: 'ou_x', now: 5000 });
    expect(r).toMatchObject({ tracked: true, allow: true, used: 1, limit: 7 }); // 回落 oncall default，非免费不限
    expect(readGrants().quotaState).toEqual({ [qk]: { limit: 7, used: 1 } });
  });

  it('consumeQuota(expiredGrant) member absent + existing oncall rec → normal increment (not reset)', async () => {
    // 同第三态，但已有 oncall counter：按现有记录正常递增，不因陈旧 descriptor 重置/误判不限。
    const qk = 'chat:oc_1:ou_x';
    writeConfig({
      allowedUsers: ['ou_owner'],
      quotaState: { [qk]: { limit: 7, used: 3 } },  // 已有 oncall 计数，非成员（无 chatGrants）
    });
    const { store } = await freshModules();
    const r = await store.consumeQuota('a1', qk, 7, { scope: 'chat', chatId: 'oc_1', openId: 'ou_x', now: 5000 });
    expect(r).toMatchObject({ tracked: true, allow: true, used: 4, limit: 7 }); // 正常 +1
  });

  it('consumeQuota(expiredGrant) current expiry != observed but ALSO expired + stale exhausted rec → cleans + default {7,1} (NOT wrongly rejected)', async () => {
    // codex delta round-7：descriptor observed=1000，但锁内当前 expiry 已换成 2000（也 <= now）、
    // 仍是成员、残留已耗尽 {2,2}。清理决策以**当前 expiry <= now** 为准（不再严格 CAS 等于 observed），
    // 否则陈旧 {2,2} 会误拒本条合法 oncall 消息（+误发已用尽通知）——正是 round-3 要消除的窗口。
    const qk = 'chat:oc_1:ou_x';
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_x'] },                     // 仍是成员
      quotaState: { [qk]: { limit: 2, used: 2 } },        // 陈旧已耗尽
      grantExpiryState: { [qk]: { expiresAt: 2000 } },    // 当前 expiry != observed(1000)，但也已过期
    });
    const { registry, store } = await freshModules();
    const r = await store.consumeQuota('a1', qk, 7, { scope: 'chat', chatId: 'oc_1', openId: 'ou_x', now: 5000 });
    // 本条即清三样并回落 default，绝不被陈旧 {2,2} 误拒
    expect(r).toMatchObject({ tracked: true, allow: true, used: 1, limit: 7 });
    expect(readGrants().chatGrants).toBeUndefined();                 // 成员清掉（磁盘）
    expect(registry.getBot('a1').config.chatGrants).toBeUndefined(); // 内存一致
    expect(readGrants().quotaState).toEqual({ [qk]: { limit: 7, used: 1 } });
    expect(readGrants().grantExpiryState).toBeUndefined();
  });

  it('consumeQuota(expiredGrant) current expiry in the FUTURE (renewed) + no rec → stays unlimited (live, def NOT applied)', async () => {
    // 对照：当前 expiry 在未来 = 已续期 live → 不清、不兜 default，无记录保持不限。
    const qk = 'chat:oc_1:ou_x';
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_x'] },
      grantExpiryState: { [qk]: { expiresAt: 99999 } },   // 续期到未来
    });
    const { store } = await freshModules();
    const r = await store.consumeQuota('a1', qk, 7, { scope: 'chat', chatId: 'oc_1', openId: 'ou_x', now: 5000 });
    expect(r).toMatchObject({ tracked: false, allow: true });    // live 续期，保持不限
    expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_x'] }); // 成员保留（未误清）
    expect(readGrants().grantExpiryState).toEqual({ [qk]: { expiresAt: 99999 } });
  });

  it('removeExpiredGrant standalone still atomically clears finite/unlimited (grantNotExpired path)', async () => {
    // pure chatGrant/globalGrant 过期走 grantNotExpired→removeExpiredGrant（fire-and-forget）。
    // 该 API 未变，仍原子清「成员+quota+expiry」，CAS 保护。
    const qk = 'chat:oc_1:ou_y';
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_y'] },
      quotaState: { [qk]: { limit: 2, used: 2 } },
      grantExpiryState: { [qk]: { expiresAt: 1000 } },
    });
    const { store } = await freshModules();
    expect(await store.removeExpiredGrant('a1', 'chat', 'oc_1', 'ou_y', 1000, 5000))
      .toEqual({ ok: true, removed: true });
    expect(readGrants().chatGrants).toBeUndefined();
    expect(readGrants().quotaState).toBeUndefined();
    expect(readGrants().grantExpiryState).toBeUndefined();
    // CAS no-op 反向保护：旧 observed 不误删续期授权
    writeConfig({ allowedUsers: ['ou_owner'], chatGrants: { oc_2: ['ou_z'] }, grantExpiryState: { 'chat:oc_2:ou_z': { expiresAt: 9999 } } });
    const { store: store2 } = await freshModules();
    expect(await store2.removeExpiredGrant('a1', 'chat', 'oc_2', 'ou_z', 1000, 5000))
      .toEqual({ ok: true, removed: false });
    expect(readGrants().chatGrants).toEqual({ oc_2: ['ou_z'] });
  });

  it('sweepExpiredGrants clears every expired grant (member + quota + expiry) and keeps live/permanent ones', async () => {
    writeConfig({
      allowedUsers: ['ou_owner'],
      chatGrants: { oc_1: ['ou_old', 'ou_live'], oc_2: ['ou_perm'] },
      globalGrants: ['ou_gold'],
      quotaState: { 'chat:oc_1:ou_old': { limit: 3, used: 1 }, 'global:ou_gold': { limit: 2, used: 0 } },
      grantExpiryState: {
        'chat:oc_1:ou_old': { expiresAt: 1000 },
        'chat:oc_1:ou_live': { expiresAt: 9000 },
        'global:ou_gold': { expiresAt: 2000 },
        'chat:oc_3:ou_gone': { expiresAt: 1500 }, // 成员早已不在，只剩有效期记录
      },
    });
    const { registry, store } = await freshModules();
    expect(await store.sweepExpiredGrants('a1', 5000)).toBe(2); // 只剩有效期记录的那条照样清掉，但不算撤销
    const grants = readGrants();
    expect(grants.chatGrants).toEqual({ oc_1: ['ou_live'], oc_2: ['ou_perm'] });
    expect(grants.globalGrants).toBeUndefined();
    expect(grants.quotaState).toBeUndefined();
    expect(grants.grantExpiryState).toEqual({ 'chat:oc_1:ou_live': { expiresAt: 9000 } });
    expect(registry.getBot('a1').config.chatGrants).toEqual({ oc_1: ['ou_live'], oc_2: ['ou_perm'] });
    expect(registry.getBot('a1').config.globalGrants).toBeUndefined();
    expect(await store.sweepExpiredGrants('a1', 5000)).toBe(0);
  });

  it('removeChatGrant clears only the chat grant + its quota key, leaves global intact', async () => {
    writeConfig({ allowedUsers: ['ou_owner'], chatGrants: { oc_1: ['ou_g'] }, globalGrants: ['ou_g'],
      quotaState: { 'chat:oc_1:ou_g': { limit: 5, used: 1 }, 'global:ou_g': { limit: 9, used: 2 } } });
    const { registry, store } = await freshModules();
    const r = await store.removeChatGrant('a1', 'oc_1', 'ou_g');
    expect(r).toEqual({ ok: true, removed: true });
    const disk = readGrants();
    expect(disk.chatGrants).toBeUndefined();
    expect(disk.globalGrants).toEqual(['ou_g']);       // global untouched
    expect(disk.quotaState).toEqual({ 'global:ou_g': { limit: 9, used: 2 } });
    expect(registry.getBot('a1').config.quotaState).toEqual({ 'global:ou_g': { limit: 9, used: 2 } });
  });

  it('removeGlobalGrant clears only the global grant + its quota key', async () => {
    writeConfig({ allowedUsers: ['ou_owner'], globalGrants: ['ou_g', 'ou_other'],
      quotaState: { 'global:ou_g': { limit: 9, used: 2 } } });
    const { store } = await freshModules();
    const r = await store.removeGlobalGrant('a1', 'ou_g');
    expect(r).toEqual({ ok: true, removed: true });
    expect(readGrants().globalGrants).toEqual(['ou_other']);
    expect(readGrants().quotaState).toBeUndefined();
  });

  it('manual revokeGrant also clears both scope quota keys for the target', async () => {
    writeConfig({ allowedUsers: ['ou_owner', 'ou_g'], chatGrants: { oc_1: ['ou_g'] }, globalGrants: ['ou_g'],
      quotaState: { 'chat:oc_1:ou_g': { limit: 5, used: 1 }, 'global:ou_g': { limit: 9, used: 2 } } });
    const { store } = await freshModules();
    const r = await store.revokeGrant('a1', 'oc_1', 'ou_g');
    expect(r.ok).toBe(true);
    expect(readGrants().quotaState).toBeUndefined();
  });

  async function prepareBtw(limit?: number) {
    const quotaKey = store.chatQuotaKey('oc_1', 'ou_g');
    writeConfig({
      allowedUsers: ['ou_owner'], chatGrants: { oc_1: ['ou_g'] },
      ...(limit === undefined ? {} : { quotaState: { [quotaKey]: { limit, used: 0 } } }),
    });
    const env = await freshModules();
    const reserve = (messageId: string) => btwQuota.reserveCodexAppBtwQuota({
      larkAppId: 'a1', messageId, quotaKey, sourceOpenId: 'ou_g', reason: 'chatGrant',
    });
    return { ...env, reserve, quotaKey };
  }

  it('releases a busy /btw once and preserves other reservations across an ordinary charge', async () => {
    const { store, reserve, quotaKey } = await prepareBtw(3);
    await expect(reserve('om_btw_answered')).resolves.toMatchObject({ allow: true, used: 1 });
    await expect(btwQuota.markCodexAppBtwQuotaDispatched('a1', 'om_btw_answered')).resolves.toBe(true);
    await expect(reserve('om_btw_busy')).resolves.toMatchObject({ allow: true, used: 2 });
    const [answeredId, busyId] = readGrants().quotaState[quotaKey].reservationIds;

    // A normal prompt is charged while both side questions are outstanding.
    await expect(store.consumeQuota('a1', quotaKey)).resolves.toMatchObject({ allow: true, used: 3 });
    expect(readGrants().quotaState[quotaKey].reservationIds).toEqual([answeredId, busyId]);

    await expect(btwQuota.settleCodexAppBtwQuota('a1', 'om_btw_busy', 'released')).resolves.toBe(true);
    expect(readGrants().quotaState[quotaKey]).toEqual({ limit: 3, used: 2, reservationIds: [answeredId] });
    // Duplicate busy cannot refund a second unit after another charge landed.
    await expect(btwQuota.settleCodexAppBtwQuota('a1', 'om_btw_busy', 'released')).resolves.toBe(false);
    expect(readGrants().quotaState[quotaKey].used).toBe(2);

    await expect(btwQuota.settleCodexAppBtwQuota('a1', 'om_btw_answered', 'answered')).resolves.toBe(true);
    expect(readGrants().quotaState[quotaKey]).toEqual({ limit: 3, used: 2 });
    expect(readGrants().dispatchLaunchQuotaReceipts[busyId]).toMatchObject({ btwState: 'released' });
    expect(readGrants().dispatchLaunchQuotaReceipts[answeredId]).toMatchObject({ btwState: 'answered' });
  });

  it('releases the unique quota of a second user whose concurrent /btw is busy', async () => {
    const aKey = store.chatQuotaKey('oc_1', 'ou_a');
    const bKey = store.chatQuotaKey('oc_1', 'ou_b');
    writeConfig({
      allowedUsers: ['ou_owner'], chatGrants: { oc_1: ['ou_a', 'ou_b'] },
      quotaState: { [aKey]: { limit: 1, used: 0 }, [bKey]: { limit: 1, used: 0 } },
    });
    await freshModules();
    const reserveFor = (messageId: string, sourceOpenId: string, quotaKey: string) => btwQuota.reserveCodexAppBtwQuota({
      larkAppId: 'a1', messageId, quotaKey, sourceOpenId, reason: 'chatGrant',
    });
    await Promise.all([
      expect(reserveFor('om_user_a', 'ou_a', aKey)).resolves.toMatchObject({ allow: true, used: 1 }),
      expect(reserveFor('om_user_b', 'ou_b', bKey)).resolves.toMatchObject({ allow: true, used: 1 }),
    ]);
    await expect(btwQuota.markCodexAppBtwQuotaDispatched('a1', 'om_user_a')).resolves.toBe(true);
    await expect(btwQuota.markCodexAppBtwQuotaDispatched('a1', 'om_user_b')).resolves.toBe(true);

    // The worker single-flight accepts A and immediately rejects B as busy.
    await expect(btwQuota.settleCodexAppBtwQuota('a1', 'om_user_b', 'released')).resolves.toBe(true);
    await expect(btwQuota.settleCodexAppBtwQuota('a1', 'om_user_a', 'answered')).resolves.toBe(true);
    expect(readGrants().quotaState[aKey]).toEqual({ limit: 1, used: 1 });
    expect(readGrants().quotaState[bKey]).toEqual({ limit: 1, used: 0 });
  });

  it('expires overdue active /btw reservations as charged-unknown and blocks their replay', async () => {
    vi.useFakeTimers();
    try {
      const { reserve, quotaKey } = await prepareBtw(4);
      vi.setSystemTime(1_000_000);
      await reserve('om_dead_dispatched');
      const deadDispatchedId = readGrants().quotaState[quotaKey].reservationIds.at(-1);
      await btwQuota.markCodexAppBtwQuotaDispatched('a1', 'om_dead_dispatched');
      await reserve('om_dead_reserved');
      const deadReservedId = readGrants().quotaState[quotaKey].reservationIds.at(-1);

      // These reservations are younger than their leases when the sweep runs.
      vi.setSystemTime(1_100_000);
      await reserve('om_live_reserved');
      const liveId = readGrants().quotaState[quotaKey].reservationIds.at(-1);
      await reserve('om_current_reserved');
      const currentId = readGrants().quotaState[quotaKey].reservationIds.at(-1);

      await expect(btwQuota.recoverCodexAppBtwQuotaReservations({
        larkAppId: 'a1', now: 1_250_000,
      })).resolves.toEqual({ recovered: 2 });

      // Both pre-dispatch and dispatched expiry are conservative charges;
      // unexpired reservations retain their active state unchanged.
      expect(readGrants().quotaState[quotaKey]).toEqual({ limit: 4, used: 4, reservationIds: [liveId, currentId] });
      expect(readGrants().dispatchLaunchQuotaReceipts[deadDispatchedId]).toMatchObject({ btwState: 'unknown' });
      expect(readGrants().dispatchLaunchQuotaReceipts[deadReservedId]).toMatchObject({ btwState: 'unknown' });
      expect(readGrants().dispatchLaunchQuotaReceipts[liveId]).toMatchObject({ btwState: 'reserved' });
      expect(readGrants().dispatchLaunchQuotaReceipts[currentId]).toMatchObject({ btwState: 'reserved' });

      await expect(reserve('om_dead_dispatched')).resolves.toMatchObject({ allow: false, duplicate: true });
      await expect(btwQuota.settleCodexAppBtwQuota('a1', 'om_dead_reserved', 'released')).resolves.toBe(false);
      expect(readGrants().quotaState[quotaKey].used).toBe(4);

      await expect(btwQuota.settleCodexAppBtwQuota('a1', 'om_current_reserved', 'released')).resolves.toBe(true);
      await expect(btwQuota.settleCodexAppBtwQuota('a1', 'om_live_reserved', 'answered')).resolves.toBe(true);
      expect(readGrants().quotaState[quotaKey]).toEqual({ limit: 4, used: 3 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not refund a late /btw release into a revoked-and-regranted quota cycle', async () => {
    const { store, reserve, quotaKey } = await prepareBtw(1);
    await reserve('om_old_cycle');
    const oldId = readGrants().quotaState[quotaKey].reservationIds[0];

    // Regrant resets the record and therefore the reservation incarnation.
    expect(await store.addChatGrant('a1', 'oc_1', 'ou_g', 1)).toMatchObject({ ok: true });
    expect(readGrants().quotaState[quotaKey]).toEqual({ limit: 1, used: 0 });
    await expect(btwQuota.settleCodexAppBtwQuota('a1', 'om_old_cycle', 'released')).resolves.toBe(true);
    expect(readGrants().quotaState[quotaKey]).toEqual({ limit: 1, used: 0 });
    expect(readGrants().dispatchLaunchQuotaReceipts[oldId]).toMatchObject({ btwState: 'released' });

    await expect(reserve('om_new_cycle')).resolves.toMatchObject({ allow: true, used: 1 });
    await expect(btwQuota.settleCodexAppBtwQuota('a1', 'om_old_cycle', 'released')).resolves.toBe(false);
    expect(readGrants().quotaState[quotaKey].used).toBe(1);
  });

  it('uses a durable /btw receipt for unmetered grants and revalidates membership', async () => {
    const { store, reserve } = await prepareBtw();
    await expect(reserve('om_unmetered')).resolves.toMatchObject({ allow: true, tracked: false });
    await expect(reserve('om_unmetered')).resolves.toMatchObject({ allow: false, duplicate: true });
    await expect(btwQuota.settleCodexAppBtwQuota('a1', 'om_unmetered', 'answered')).resolves.toBe(true);
    expect(readGrants().quotaState).toBeUndefined();
    expect(Object.values(readGrants().dispatchLaunchQuotaReceipts ?? {})).toHaveLength(1);

    expect(await store.removeChatGrant('a1', 'oc_1', 'ou_g')).toMatchObject({ ok: true, removed: true });
    await expect(reserve('om_after_revoke')).resolves.toMatchObject({ allow: false, revoked: true });
    expect(Object.values(readGrants().dispatchLaunchQuotaReceipts ?? {})).toHaveLength(1);
  });

  it('exposes scope-aware key builders', async () => {
    writeConfig({ allowedUsers: ['ou_owner'] });
    const { store } = await freshModules();
    expect(store.chatQuotaKey('oc_1', 'ou_g')).toBe('chat:oc_1:ou_g');
    expect(store.globalQuotaKey('ou_g')).toBe('global:ou_g');
  });
});
