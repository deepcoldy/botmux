/**
 * grant-store 安全边界加固行为测试：
 * - allowedChatGroups 末锚点防开放守卫（bots-json / sqlite + disk/live 漂移）
 * - 三处原子扣费函数（dispatch / collab admission / collab kickoff）过期校验
 * - revokeGrant 全别名单调撤销、锁内磁盘快照与 owner 保护
 * - addChatGrant / addGlobalGrant 非法 quota / expiresAt fail-closed
 * - 标识符冒号/空白/控制字符与原型键防护
 * - NaN / 非有限时钟与畸形 expiredGrant fail-closed
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

const resolveAllowedUsersWithMapMock = vi.hoisted(() => vi.fn());
vi.mock('../src/im/lark/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/im/lark/client.js')>()),
  resolveAllowedUsersWithMap: resolveAllowedUsersWithMapMock,
}));

import * as registry from '../src/bot-registry.js';
import * as grantStateStore from '../src/services/grant-state-store.js';
import * as grantStore from '../src/services/grant-store.js';
import { setBotAllowedUsers } from '../src/services/bot-config-store.js';
import { grantStateDbPath } from '../src/services/grant-state-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { evaluateTalk, canOperate } from '../src/im/lark/event-dispatcher.js';
import {
  readAllowedUsersResolveCache,
  writeAllowedUsersResolveCache,
} from '../src/utils/allowed-users-cache.js';

let configPath: string;
let dataDir: string;
let backend: 'bots-json' | 'sqlite';

function writeConfig(entry: Record<string, unknown>) {
  writeFileSync(
    configPath,
    JSON.stringify([{ larkAppId: 'a1', larkAppSecret: 's', cliId: 'claude-code', ...entry }], null, 2),
    'utf-8',
  );
}

function readConfig(): any {
  return JSON.parse(readFileSync(configPath, 'utf-8'))[0];
}

function stubAllowedUsersResolver(mapping: Record<string, string>, beforeResolve?: () => void) {
  resolveAllowedUsersWithMapMock.mockImplementation(async (_larkAppId: string, raw: string[]) => {
    beforeResolve?.();
    const map = new Map<string, string>();
    const entryStatus = new Map<string, 'resolved' | 'transient'>();
    for (const entry of raw) {
      const resolved = mapping[entry] ?? (entry.startsWith('ou_') ? entry : undefined);
      if (resolved) {
        map.set(entry, resolved);
        entryStatus.set(entry, 'resolved');
      } else {
        entryStatus.set(entry, 'transient');
      }
    }
    return {
      resolved: [...new Set(raw.map(entry => map.get(entry)).filter((id): id is string => id !== undefined))],
      map,
      errored: [...entryStatus.values()].includes('transient'),
      entryStatus,
      definitiveMisses: [],
    };
  });
}

function readGrants(): any {
  if (backend === 'bots-json') {
    const { chatGrants, globalGrants, quotaState, grantExpiryState, dispatchLaunchQuotaReceipts } = readConfig();
    return { chatGrants, globalGrants, quotaState, grantExpiryState, dispatchLaunchQuotaReceipts };
  }
  const db = grantStateStore.SqliteGrantStateStore.open(dataDir);
  try { return db.loadState('a1'); } finally { db.close(); }
}

async function resetAndLoad(kind: 'bots-json' | 'sqlite') {
  backend = kind;
  grantStateStore.__resetGrantStateForTest();
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
  if (kind === 'sqlite') {
    await grantStateStore.initGrantStateForDaemon({ larkAppId: 'a1', dataDir });
  }
}

beforeEach(() => {
  grantStateStore.__resetGrantStateForTest();
  registry.__testOnly_resetBotRegistry();
  const dir = mkdtempSync(join(tmpdir(), 'botmux-grant-hardening-'));
  configPath = join(dir, 'bots.json');
  dataDir = dir;
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('SESSION_DATA_DIR', dir);
  vi.stubEnv('BOTMUX_OWNER_OPEN_ID', '');
  stubAllowedUsersResolver({});
});

afterEach(() => {
  vi.useRealTimers();
  grantStateStore.__resetGrantStateForTest();
  registry.__testOnly_resetBotRegistry();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each(['bots-json', 'sqlite'] as const)('grant-store hardening [%s]', (kind) => {
  describe('allowedChatGroups last-anchor guard', () => {
    it('rejects removing the sole allowedChatGroups anchor and keeps strangers denied', async () => {
      writeConfig({ allowedUsers: [], allowedChatGroups: ['oc_solo'] });
      await resetAndLoad(kind);

      expect(evaluateTalk('a1', 'oc_solo', 'ou_anyone').allowed).toBe(true);
      expect(evaluateTalk('a1', 'oc_other', 'ou_stranger').allowed).toBe(false);
      expect(canOperate('a1', 'oc_other', 'ou_stranger')).toBe(false);

      const res = await grantStore.removeAllowedChatGroup('a1', 'oc_solo');
      expect(res).toEqual({ ok: false, reason: 'would_open_bot' });
      expect(readConfig().allowedChatGroups).toEqual(['oc_solo']);
      expect(registry.getBot('a1').config.allowedChatGroups).toEqual(['oc_solo']);
      expect(evaluateTalk('a1', 'oc_other', 'ou_stranger').allowed).toBe(false);
      expect(canOperate('a1', 'oc_other', 'ou_stranger')).toBe(false);
    });

    it('allows removing a non-final chat group and blocks removing the remaining last one', async () => {
      writeConfig({ allowedUsers: [], allowedChatGroups: ['oc_a', 'oc_b'] });
      await resetAndLoad(kind);

      expect(await grantStore.removeAllowedChatGroup('a1', 'oc_a')).toEqual({ ok: true, removed: true });
      expect(readConfig().allowedChatGroups).toEqual(['oc_b']);
      expect(registry.getBot('a1').config.allowedChatGroups).toEqual(['oc_b']);

      expect(await grantStore.removeAllowedChatGroup('a1', 'oc_b')).toEqual({ ok: false, reason: 'would_open_bot' });
      expect(readConfig().allowedChatGroups).toEqual(['oc_b']);
      expect(canOperate('a1', 'oc_other', 'ou_stranger')).toBe(false);
    });

    it('uses the locked disk entry when another writer already cleared allowedUsers on disk', async () => {
      writeConfig({ allowedUsers: ['ou_admin'], allowedChatGroups: ['oc_solo'] });
      await resetAndLoad(kind);

      // Simulate concurrent writer removing allowedUsers on disk before live replay.
      writeConfig({ allowedUsers: [], allowedChatGroups: ['oc_solo'] });

      const res = await grantStore.removeAllowedChatGroup('a1', 'oc_solo');
      expect(res).toEqual({ ok: false, reason: 'would_open_bot' });
      expect(readConfig().allowedChatGroups).toEqual(['oc_solo']);
      expect(registry.getBot('a1').config.allowedChatGroups).toEqual(['oc_solo']);
    });

    it('rejects when another anchor exists only on disk and has not been replayed into live memory', async () => {
      writeConfig({ allowedUsers: [], allowedChatGroups: ['oc_solo'] });
      await resetAndLoad(kind);

      // Another writer adds an anchor only on disk (or SQLite), unseen by live memory.
      if (kind === 'bots-json') {
        writeConfig({ allowedUsers: ['ou_admin'], allowedChatGroups: ['oc_solo'] });
      } else {
        const db = openDatabaseSyncOrThrow(grantStateDbPath(dataDir));
        try {
          db.prepare('INSERT OR IGNORE INTO grant_global_members (app_id, open_id, created_at) VALUES (?, ?, ?)')
            .run('a1', 'ou_disk_only', Date.now());
        } finally {
          db.close();
        }
      }

      const res = await grantStore.removeAllowedChatGroup('a1', 'oc_solo');
      expect(res).toEqual({ ok: false, reason: 'would_open_bot' });
      expect(registry.getBot('a1').config.allowedChatGroups).toEqual(['oc_solo']);
      expect(evaluateTalk('a1', 'oc_other', 'ou_stranger').allowed).toBe(false);
      expect(canOperate('a1', 'oc_other', 'ou_stranger')).toBe(false);
    });

    it('allows removing allowedChatGroups when globalGrants remains as an active anchor in both backends', async () => {
      writeConfig({ allowedUsers: [], allowedChatGroups: ['oc_solo'], globalGrants: ['ou_anchor'] });
      await resetAndLoad(kind);

      const res = await grantStore.removeAllowedChatGroup('a1', 'oc_solo');
      expect(res).toEqual({ ok: true, removed: true });
      expect(readConfig().allowedChatGroups).toBeUndefined();
      expect(registry.getBot('a1').config.allowedChatGroups).toBeUndefined();
      expect(readGrants().globalGrants).toEqual(['ou_anchor']);
      expect(evaluateTalk('a1', 'oc_other', 'ou_anchor').allowed).toBe(true);
      expect(evaluateTalk('a1', 'oc_other', 'ou_stranger').allowed).toBe(false);
      expect(canOperate('a1', 'oc_other', 'ou_stranger')).toBe(false);
    });
  });

  describe('atomic quota consumers enforce grant expiry', () => {
    const consumers: Array<{
      name: string;
      makeReceiptId: (ch: string) => string;
      chargeChat: (receiptId: string, quotaKey: string) => Promise<{ allow: boolean }>;
      chargeGlobal: (receiptId: string, quotaKey: string) => Promise<{ allow: boolean }>;
    }> = [
      {
        name: 'consumeDispatchLaunchQuotaOnce',
        makeReceiptId: ch => `quota_${ch.repeat(32)}`,
        chargeChat: (receiptId, quotaKey) => grantStore.consumeDispatchLaunchQuotaOnce({
          larkAppId: 'a1', quotaKey, receiptId, sourceOpenId: 'ou_g', grantChatId: 'oc_1',
        }),
        chargeGlobal: (receiptId, quotaKey) => grantStore.consumeDispatchLaunchQuotaOnce({
          larkAppId: 'a1', quotaKey, receiptId, sourceOpenId: 'ou_solo',
        }),
      },
      {
        name: 'consumeCollabAdmissionOnce',
        makeReceiptId: ch => `adm_${ch.repeat(64)}`,
        chargeChat: (receiptId, quotaKey) => grantStore.consumeCollabAdmissionOnce({
          larkAppId: 'a1', receiptId, quotaKey, sourceOpenId: 'ou_g', reason: 'chatGrant',
        }),
        chargeGlobal: (receiptId, quotaKey) => grantStore.consumeCollabAdmissionOnce({
          larkAppId: 'a1', receiptId, quotaKey, sourceOpenId: 'ou_solo', reason: 'globalGrant',
        }),
      },
      {
        name: 'consumeCollabKickoffOnce',
        makeReceiptId: ch => `kick_${ch.repeat(64)}`,
        chargeChat: (receiptId, quotaKey) => grantStore.consumeCollabKickoffOnce({
          larkAppId: 'a1', receiptId, quotaKey, sourceOpenId: 'ou_g', reason: 'chatGrant',
        }),
        chargeGlobal: (receiptId, quotaKey) => grantStore.consumeCollabKickoffOnce({
          larkAppId: 'a1', receiptId, quotaKey, sourceOpenId: 'ou_solo', reason: 'globalGrant',
        }),
      },
    ];

    it.each(consumers)('$name denies strictly expired chatGrant without mutating quota', async (consumer) => {
      vi.useFakeTimers();
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const qk = 'chat:oc_1:ou_g';

      writeConfig({
        allowedUsers: ['ou_owner'],
        chatGrants: { oc_1: ['ou_g'] },
        quotaState: { [qk]: { limit: 5, used: 1 } },
        grantExpiryState: { [qk]: { expiresAt: now - 1 } },
      });
      await resetAndLoad(kind);

      const rPastId = consumer.makeReceiptId('1');
      expect((await consumer.chargeChat(rPastId, qk)).allow).toBe(false);
      expect((await consumer.chargeChat(rPastId, qk)).allow).toBe(false);
      expect(readGrants().quotaState[qk]).toEqual({ limit: 5, used: 1 });
      expect(readGrants().dispatchLaunchQuotaReceipts[rPastId]).toMatchObject({ allow: false });
    });

    it.each(consumers)('$name denies exact boundary-expired (expiresAt === now) unlimited chatGrant', async (consumer) => {
      vi.useFakeTimers();
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const qk = 'chat:oc_1:ou_g';

      writeConfig({
        allowedUsers: ['ou_owner'],
        chatGrants: { oc_1: ['ou_g'] },
        grantExpiryState: { [qk]: { expiresAt: now } },
      });
      await resetAndLoad(kind);

      const rBoundaryId = consumer.makeReceiptId('2');
      expect((await consumer.chargeChat(rBoundaryId, qk)).allow).toBe(false);
      expect(readGrants().dispatchLaunchQuotaReceipts[rBoundaryId]).toMatchObject({ allow: false });
    });

    it.each(consumers)('$name still allows unexpired (expiresAt > now) chatGrant and charges once', async (consumer) => {
      vi.useFakeTimers();
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const qk = 'chat:oc_1:ou_g';

      writeConfig({
        allowedUsers: ['ou_owner'],
        chatGrants: { oc_1: ['ou_g'] },
        quotaState: { [qk]: { limit: 5, used: 1 } },
        grantExpiryState: { [qk]: { expiresAt: now + 1 } },
      });
      await resetAndLoad(kind);

      const rLiveId = consumer.makeReceiptId('3');
      expect((await consumer.chargeChat(rLiveId, qk)).allow).toBe(true);
      expect(readGrants().quotaState[qk]).toEqual({ limit: 5, used: 2 });
    });

    it.each(consumers)('$name denies an expired retained last-anchor globalGrant across fresh receipts', async (consumer) => {
      vi.useFakeTimers();
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const qk = 'global:ou_solo';

      writeConfig({
        allowedUsers: [],
        globalGrants: ['ou_solo'],
        grantExpiryState: { [qk]: { expiresAt: now - 10 } },
      });
      await resetAndLoad(kind);

      const r1 = consumer.makeReceiptId('a');
      const r2 = consumer.makeReceiptId('b');
      expect((await consumer.chargeGlobal(r1, qk)).allow).toBe(false);
      expect((await consumer.chargeGlobal(r2, qk)).allow).toBe(false);
      expect(readGrants().dispatchLaunchQuotaReceipts[r1]).toMatchObject({ allow: false });
      expect(readGrants().dispatchLaunchQuotaReceipts[r2]).toMatchObject({ allow: false });
      // Retained final anchor and expiry record remain intact, bot stays closed.
      expect(readGrants().globalGrants).toEqual(['ou_solo']);
      expect(readGrants().grantExpiryState).toEqual({ [qk]: { expiresAt: now - 10 } });
      expect(canOperate('a1', 'oc_x', 'ou_stranger')).toBe(false);
    });

    it.each(consumers)('$name uses the transaction-time clock when expiry passes while acquiring the lock', async (consumer) => {
      const now = 1_700_000_000_000;
      const qk = 'chat:oc_1:ou_g';
      writeConfig({
        allowedUsers: ['ou_owner'],
        chatGrants: { oc_1: ['ou_g'] },
        quotaState: { [qk]: { limit: 5, used: 1 } },
        grantExpiryState: { [qk]: { expiresAt: now + 50 } },
      });
      await resetAndLoad(kind);

      // First sample is before the lock wait; the transaction observes the second.
      vi.spyOn(Date, 'now').mockReturnValueOnce(now).mockReturnValue(now + 50);
      const receiptId = consumer.makeReceiptId('c');
      expect((await consumer.chargeChat(receiptId, qk)).allow).toBe(false);
      expect(readGrants().quotaState[qk]).toEqual({ limit: 5, used: 1 });
      expect(readGrants().dispatchLaunchQuotaReceipts[receiptId]).toMatchObject({ allow: false });
    });
  });

  describe('revokeGrant monotonic multi-alias removal and locked snapshot checks', () => {
    it('removes every alias and raw open_id for the revoked user across disk, memory, sidecar, and reload', async () => {
      writeConfig({
        allowedUsers: ['ou_owner', 'guest@x.com', 'guest.alias@x.com', 'ou_guest'],
        blockedUsers: ['banned@x.com'],
        chatGrants: { oc_1: ['ou_guest'] },
        globalGrants: ['ou_guest'],
      });
      await resetAndLoad(kind);

      const bot = registry.getBot('a1');
      bot.resolvedAllowedUsers = ['ou_owner', 'ou_guest'];
      bot.rawAllowedUserResolution = new Map([
        ['guest@x.com', 'ou_guest'],
        ['guest.alias@x.com', 'ou_guest'],
      ]);
      writeAllowedUsersResolveCache(dataDir, 'a1', {
        map: {
          'guest@x.com': 'ou_guest',
          'guest.alias@x.com': 'ou_guest',
          'banned@x.com': 'ou_banned',
        },
      });

      const res = await grantStore.revokeGrant('a1', 'oc_1', 'ou_guest');
      expect(res).toEqual({ ok: true, removed: { chat: true, global: true, globalTalk: true } });

      // Disk, memory, and resolution cache must have zero remnants of ou_guest.
      expect(readConfig().allowedUsers).toEqual(['ou_owner']);
      expect(bot.config.allowedUsers).toEqual(['ou_owner']);
      expect(bot.resolvedAllowedUsers).toEqual(['ou_owner']);
      expect(bot.rawAllowedUserResolution.has('guest@x.com')).toBe(false);
      expect(bot.rawAllowedUserResolution.has('guest.alias@x.com')).toBe(false);
      expect(readGrants().chatGrants).toBeUndefined();
      expect(readGrants().globalGrants).toBeUndefined();

      const cacheAfter = readAllowedUsersResolveCache(dataDir, 'a1');
      expect(cacheAfter['guest@x.com']).toBeUndefined();
      expect(cacheAfter['guest.alias@x.com']).toBeUndefined();
      expect(cacheAfter['banned@x.com']).toBe('ou_banned');

      // Reload from persisted state: revoked user must not revive.
      await resetAndLoad(kind);
      expect(canOperate('a1', 'oc_1', 'ou_guest')).toBe(false);
      expect(evaluateTalk('a1', 'oc_1', 'ou_guest').allowed).toBe(false);
      expect(canOperate('a1', 'oc_1', 'ou_owner')).toBe(true);
    });

    it('allows revoking a grant when an unrelated entry is definitively unresolvable', async () => {
      writeConfig({
        allowedUsers: ['ou_owner', 'left@x.com'],
        chatGrants: { oc_1: ['ou_guest'] },
      });
      await resetAndLoad(kind);
      const bot = registry.getBot('a1');
      bot.resolvedAllowedUsers = ['ou_owner'];
      bot.rawAllowedUserResolution = new Map([['ou_owner', 'ou_owner']]);
      resolveAllowedUsersWithMapMock.mockImplementationOnce(async (_appId, raw) => {
        const map = new Map<string, string>([['ou_owner', 'ou_owner']]);
        const entryStatus = new Map<string, 'resolved' | 'definitive'>([
          ['ou_owner', 'resolved'],
          ['left@x.com', 'definitive'],
        ]);
        for (const entry of raw) {
          if (!map.has(entry)) entryStatus.set(entry, 'definitive');
        }
        return {
          resolved: ['ou_owner'],
          map,
          errored: false,
          entryStatus,
          definitiveMisses: ['left@x.com'],
        };
      });

      const res = await grantStore.revokeGrant('a1', 'oc_1', 'ou_guest');
      expect(res).toEqual({ ok: true, removed: { chat: true, global: false, globalTalk: false } });
      expect(readConfig().allowedUsers).toEqual(['ou_owner', 'left@x.com']);
      expect(readGrants().chatGrants).toBeUndefined();
    });

    it('cleans a stale sidecar mapping for a definitive-miss alias even without removing allowedUsers', async () => {
      writeConfig({
        allowedUsers: ['ou_owner', 'left@x.com', 'unknown@x.com'],
        chatGrants: { oc_1: ['ou_guest'] },
      });
      await resetAndLoad(kind);
      const bot = registry.getBot('a1');
      bot.resolvedAllowedUsers = ['ou_owner'];
      bot.rawAllowedUserResolution = new Map([['ou_owner', 'ou_owner']]);
      writeAllowedUsersResolveCache(dataDir, 'a1', {
        map: { 'left@x.com': 'ou_guest' },
      });
      resolveAllowedUsersWithMapMock.mockImplementationOnce(async (_appId, raw) => {
        const map = new Map<string, string>([['ou_owner', 'ou_owner']]);
        const entryStatus = new Map<string, 'resolved' | 'definitive'>([
          ['ou_owner', 'resolved'],
          ['left@x.com', 'definitive'],
          ['unknown@x.com', 'definitive'],
        ]);
        for (const entry of raw) {
          if (!map.has(entry)) entryStatus.set(entry, 'definitive');
        }
        return {
          resolved: ['ou_owner'],
          map,
          errored: false,
          entryStatus,
          definitiveMisses: ['left@x.com', 'unknown@x.com'],
        };
      });

      const revoked = await grantStore.revokeGrant('a1', 'oc_1', 'ou_guest');
      expect(revoked).toEqual({ ok: true, removed: { chat: true, global: false, globalTalk: false } });
      expect(readAllowedUsersResolveCache(dataDir, 'a1')['left@x.com']).toBeUndefined();

      // A later transient degradation must not resurrect the target from stale cache.
      const refreshed = await setBotAllowedUsers(
        'a1',
        ['ou_owner', 'left@x.com', 'unknown@x.com'],
        'ou_owner',
      );
      expect(refreshed.ok).toBe(true);
      expect(canOperate('a1', 'oc_1', 'ou_guest')).toBe(false);
    });

    it('fails closed without partial writes when an alias is unresolved and the sidecar is cold, then revokes after resolution recovers', async () => {
      writeConfig({
        allowedUsers: ['ou_owner', 'guest@x.com'],
        chatGrants: { oc_1: ['ou_guest'] },
        globalGrants: ['ou_guest'],
      });
      await resetAndLoad(kind);
      const bot = registry.getBot('a1');
      bot.resolvedAllowedUsers = ['ou_owner'];
      bot.rawAllowedUserResolution = new Map([['ou_owner', 'ou_owner']]);

      const unresolved = await grantStore.revokeGrant('a1', 'oc_1', 'ou_guest');
      expect(unresolved).toEqual({ ok: false, reason: 'identity_unresolved' });
      expect(readConfig().allowedUsers).toEqual(['ou_owner', 'guest@x.com']);
      expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_guest'] });
      expect(readGrants().globalGrants).toEqual(['ou_guest']);

      stubAllowedUsersResolver({ 'guest@x.com': 'ou_guest' });
      const resolved = await grantStore.revokeGrant('a1', 'oc_1', 'ou_guest');
      expect(resolved).toEqual({ ok: true, removed: { chat: true, global: true, globalTalk: true } });
      expect(readConfig().allowedUsers).toEqual(['ou_owner']);
      expect(readGrants().chatGrants).toBeUndefined();
      expect(readGrants().globalGrants).toBeUndefined();
      await resetAndLoad(kind);
      expect(canOperate('a1', 'oc_1', 'ou_guest')).toBe(false);
      expect(evaluateTalk('a1', 'oc_1', 'ou_guest').allowed).toBe(false);
    });

    it('uses the sidecar to revoke an alias during a transient contact outage', async () => {
      writeConfig({ allowedUsers: ['ou_owner', 'guest@x.com'] });
      await resetAndLoad(kind);
      const bot = registry.getBot('a1');
      bot.resolvedAllowedUsers = ['ou_owner'];
      bot.rawAllowedUserResolution = new Map([['ou_owner', 'ou_owner']]);
      writeAllowedUsersResolveCache(dataDir, 'a1', { map: { 'guest@x.com': 'ou_guest' } });

      const res = await grantStore.revokeGrant('a1', 'oc_1', 'ou_guest');
      expect(res).toEqual({ ok: true, removed: { chat: false, global: true, globalTalk: false } });
      expect(readConfig().allowedUsers).toEqual(['ou_owner']);
      expect(readAllowedUsersResolveCache(dataDir, 'a1')['guest@x.com']).toBeUndefined();
    });

    it('rejects without partial writes when an unresolved alias appears on disk during pre-lock resolution', async () => {
      writeConfig({
        allowedUsers: ['ou_owner', 'guest@x.com'],
        chatGrants: { oc_1: ['ou_guest'] },
      });
      await resetAndLoad(kind);
      const bot = registry.getBot('a1');
      bot.resolvedAllowedUsers = ['ou_owner'];
      bot.rawAllowedUserResolution = new Map([['ou_owner', 'ou_owner']]);
      stubAllowedUsersResolver({ 'guest@x.com': 'ou_guest' }, () => {
        writeConfig({
          allowedUsers: ['ou_owner', 'guest@x.com', 'new@x.com'],
          chatGrants: { oc_1: ['ou_guest'] },
        });
      });

      const res = await grantStore.revokeGrant('a1', 'oc_1', 'ou_guest');
      expect(res).toEqual({ ok: false, reason: 'identity_unresolved' });
      expect(readConfig().allowedUsers).toEqual(['ou_owner', 'guest@x.com', 'new@x.com']);
      expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_guest'] });
    });

    it('discards stale preflight evidence when live resolution changes while the resolver is in flight', async () => {
      writeConfig({
        allowedUsers: ['ou_owner', 'shared@x.com'],
        chatGrants: { oc_1: ['ou_target'] },
      });
      await resetAndLoad(kind);
      const bot = registry.getBot('a1');
      bot.resolvedAllowedUsers = ['ou_owner'];
      bot.rawAllowedUserResolution = new Map([['ou_owner', 'ou_owner']]);
      stubAllowedUsersResolver({ 'shared@x.com': 'ou_other' }, () => {
        // A newer set/retry completes first with fresher evidence for the same raw.
        registry.publishAllowedUsersResolution(bot, ['ou_owner', 'ou_target'], new Map([
          ['ou_owner', 'ou_owner'],
          ['shared@x.com', 'ou_target'],
        ]));
        writeAllowedUsersResolveCache(dataDir, 'a1', { map: { 'shared@x.com': 'ou_target' } });
      });

      const stale = await grantStore.revokeGrant('a1', 'oc_1', 'ou_target');
      expect(stale).toEqual({ ok: false, reason: 'identity_unresolved' });
      expect(readConfig().allowedUsers).toEqual(['ou_owner', 'shared@x.com']);
      expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_target'] });
      expect(readAllowedUsersResolveCache(dataDir, 'a1')['shared@x.com']).toBe('ou_target');

      const retry = await grantStore.revokeGrant('a1', 'oc_1', 'ou_target');
      expect(retry).toEqual({ ok: true, removed: { chat: true, global: true, globalTalk: false } });
      expect(readConfig().allowedUsers).toEqual(['ou_owner']);
      expect(readGrants().chatGrants).toBeUndefined();
      expect(readAllowedUsersResolveCache(dataDir, 'a1')['shared@x.com']).toBeUndefined();
      await resetAndLoad(kind);
      expect(canOperate('a1', 'oc_1', 'ou_target')).toBe(false);
    });

    it('rejects stale preflight evidence after an A→B→A publication whose sidecar retains the target', async () => {
      writeConfig({
        allowedUsers: ['ou_owner', 'shared@x.com'],
        chatGrants: { oc_1: ['ou_target'] },
      });
      await resetAndLoad(kind);
      const bot = registry.getBot('a1');
      bot.resolvedAllowedUsers = ['ou_owner'];
      bot.rawAllowedUserResolution = new Map([['ou_owner', 'ou_owner']]);

      let finishOldResolve: ((value: any) => void) | undefined;
      resolveAllowedUsersWithMapMock.mockImplementationOnce(() => new Promise(resolve => {
        finishOldResolve = resolve;
      }));
      const pendingRevoke = grantStore.revokeGrant('a1', 'oc_1', 'ou_target');
      expect(finishOldResolve).toBeTypeOf('function');

      // B: a newer human write proves shared@x.com is the revoke target.
      stubAllowedUsersResolver({ 'shared@x.com': 'ou_target' });
      expect((await setBotAllowedUsers('a1', ['ou_owner', 'shared@x.com'], 'ou_owner')).ok).toBe(true);
      // A again: a degraded write restores the original live map content, but
      // the canonical transient cache merge deliberately retains B's mapping.
      stubAllowedUsersResolver({});
      expect((await setBotAllowedUsers('a1', ['ou_owner', 'shared@x.com'], 'ou_owner')).ok).toBe(true);
      expect([...bot.rawAllowedUserResolution.entries()]).toEqual([['ou_owner', 'ou_owner']]);
      expect(readAllowedUsersResolveCache(dataDir, 'a1')['shared@x.com']).toBe('ou_target');

      finishOldResolve!({
        resolved: ['ou_owner', 'ou_other'],
        map: new Map([['ou_owner', 'ou_owner'], ['shared@x.com', 'ou_other']]),
        errored: false,
        entryStatus: new Map([['ou_owner', 'resolved'], ['shared@x.com', 'resolved']]),
        definitiveMisses: [],
      });
      const stale = await pendingRevoke;
      expect(stale).toEqual({ ok: false, reason: 'identity_unresolved' });
      expect(readConfig().allowedUsers).toEqual(['ou_owner', 'shared@x.com']);
      expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_target'] });
      expect(readAllowedUsersResolveCache(dataDir, 'a1')['shared@x.com']).toBe('ou_target');

      const retry = await grantStore.revokeGrant('a1', 'oc_1', 'ou_target');
      expect(retry).toEqual({ ok: true, removed: { chat: true, global: true, globalTalk: false } });
      expect(readConfig().allowedUsers).toEqual(['ou_owner']);
      expect(readAllowedUsersResolveCache(dataDir, 'a1')['shared@x.com']).toBeUndefined();
      await resetAndLoad(kind);
      expect(canOperate('a1', 'oc_1', 'ou_target')).toBe(false);
    });

    it('removes a disk-only allowedUsers entry added concurrently before acquiring the lock', async () => {
      writeConfig({ allowedUsers: ['ou_owner'] });
      await resetAndLoad(kind);

      // Concurrent writer added ou_guest directly to bots.json before memory replay.
      writeConfig({ allowedUsers: ['ou_owner', 'ou_guest'] });

      const res = await grantStore.revokeGrant('a1', 'oc_1', 'ou_guest');
      expect(res).toEqual({ ok: true, removed: { chat: false, global: true, globalTalk: false } });
      expect(readConfig().allowedUsers).toEqual(['ou_owner']);
    });

    it('refuses revoking a user who became ownerOpenId on disk before the lock was acquired', async () => {
      writeConfig({ allowedUsers: ['ou_admin', 'ou_target'], chatGrants: { oc_1: ['ou_target'] } });
      await resetAndLoad(kind);

      // Another writer promoted ou_target to explicit ownerOpenId on disk.
      writeConfig({
        ownerOpenId: 'ou_target',
        allowedUsers: ['ou_admin', 'ou_target'],
        chatGrants: { oc_1: ['ou_target'] },
      });

      const res = await grantStore.revokeGrant('a1', 'oc_1', 'ou_target');
      expect(res).toEqual({ ok: false, reason: 'would_open_bot' });
      expect(readConfig().allowedUsers).toEqual(['ou_admin', 'ou_target']);
      expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_target'] });
    });

    it('refuses revoking a user promoted through a resolved ownerUnionId on disk before the lock', async () => {
      writeConfig({ allowedUsers: ['ou_admin', 'ou_target'], chatGrants: { oc_1: ['ou_target'] } });
      await resetAndLoad(kind);
      const bot = registry.getBot('a1');
      bot.resolvedAllowedUsers = ['ou_admin', 'ou_target'];
      bot.rawAllowedUserResolution = new Map([
        ['ou_admin', 'ou_admin'],
        ['ou_target', 'ou_target'],
        ['on_target', 'ou_target'],
      ]);
      writeConfig({
        ownerUnionId: 'on_target',
        allowedUsers: ['ou_admin', 'on_target'],
        chatGrants: { oc_1: ['ou_target'] },
      });

      const res = await grantStore.revokeGrant('a1', 'oc_1', 'ou_target');
      expect(res).toEqual({ ok: false, reason: 'would_open_bot' });
      expect(readConfig().ownerUnionId).toBe('on_target');
      expect(readConfig().allowedUsers).toEqual(['ou_admin', 'on_target']);
      expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_target'] });
    });

    it('refuses revoking when removing all aliases of the target would empty allowedUsers on disk', async () => {
      writeConfig({ ownerOpenId: 'ou_owner', allowedUsers: ['guest@x.com', 'ou_guest'] });
      await resetAndLoad(kind);

      const bot = registry.getBot('a1');
      bot.resolvedAllowedUsers = ['ou_owner', 'ou_guest'];
      bot.rawAllowedUserResolution = new Map([['guest@x.com', 'ou_guest']]);

      const res = await grantStore.revokeGrant('a1', 'oc_1', 'ou_guest');
      expect(res).toEqual({ ok: false, reason: 'would_open_bot' });
      expect(readConfig().allowedUsers).toEqual(['guest@x.com', 'ou_guest']);
    });
  });

  describe('addChatGrant / addGlobalGrant invalid quota and expiresAt fail-closed', () => {
    const invalidQuotas = [0, -1, -100, Number.NaN, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];
    const invalidExpiries = [0, -1, -1000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

    it('rejects non-positive / non-integer / non-finite quota without upgrading existing finite grants to unlimited', async () => {
      const future = Date.now() + 60_000;
      writeConfig({ allowedUsers: ['ou_owner'] });
      await resetAndLoad(kind);

      expect(await grantStore.addChatGrant('a1', 'oc_1', 'ou_g', 3, future)).toEqual({ ok: true, created: true });
      expect(await grantStore.addGlobalGrant('a1', 'ou_g', 4, future)).toEqual({ ok: true, created: true });

      for (const badQuota of invalidQuotas) {
        expect(await grantStore.addChatGrant('a1', 'oc_1', 'ou_g', badQuota, future)).toEqual({
          ok: false, reason: 'invalid_quota',
        });
        expect(await grantStore.addGlobalGrant('a1', 'ou_g', badQuota, future)).toEqual({
          ok: false, reason: 'invalid_quota',
        });
      }

      // Existing finite quota and expiry records must remain untouched.
      expect(readGrants().quotaState).toEqual({
        'chat:oc_1:ou_g': { limit: 3, used: 0 },
        'global:ou_g': { limit: 4, used: 0 },
      });
      expect(readGrants().grantExpiryState).toEqual({
        'chat:oc_1:ou_g': { expiresAt: future },
        'global:ou_g': { expiresAt: future },
      });
    });

    it('rejects non-positive / non-finite expiresAt without upgrading existing timed grants to permanent', async () => {
      const future = Date.now() + 60_000;
      writeConfig({ allowedUsers: ['ou_owner'] });
      await resetAndLoad(kind);

      expect(await grantStore.addChatGrant('a1', 'oc_1', 'ou_g', 3, future)).toEqual({ ok: true, created: true });
      expect(await grantStore.addGlobalGrant('a1', 'ou_g', 4, future)).toEqual({ ok: true, created: true });

      for (const badExpiry of invalidExpiries) {
        expect(await grantStore.addChatGrant('a1', 'oc_1', 'ou_g', 3, badExpiry)).toEqual({
          ok: false, reason: 'invalid_expires_at',
        });
        expect(await grantStore.addGlobalGrant('a1', 'ou_g', 4, badExpiry)).toEqual({
          ok: false, reason: 'invalid_expires_at',
        });
      }

      expect(readGrants().grantExpiryState).toEqual({
        'chat:oc_1:ou_g': { expiresAt: future },
        'global:ou_g': { expiresAt: future },
      });
      expect(readGrants().quotaState).toEqual({
        'chat:oc_1:ou_g': { limit: 3, used: 0 },
        'global:ou_g': { limit: 4, used: 0 },
      });
    });
  });

  describe('grant identifier validation and prototype key isolation', () => {
    const badIds = ['', 'oc_1:ou_a', 'ou_a:ou_b', 'oc 1', 'ou_a\n', 'ou_a\x00', '__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty'];

    it('rejects colon-delimited, empty, whitespace/control, and prototype identifiers across all mutation entrypoints', async () => {
      writeConfig({ allowedUsers: ['ou_owner'] });
      await resetAndLoad(kind);

      for (const bad of badIds) {
        expect(await grantStore.addChatGrant('a1', bad, 'ou_ok')).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.addChatGrant('a1', 'oc_ok', bad)).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.addGlobalGrant('a1', bad)).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.removeChatGrant('a1', bad, 'ou_ok')).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.removeChatGrant('a1', 'oc_ok', bad)).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.removeGlobalGrant('a1', bad)).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.removeExpiredGrant('a1', 'chat', bad, 'ou_ok', 1000, 2000)).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.removeExpiredGrant('a1', 'chat', 'oc_ok', bad, 1000, 2000)).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.removeExpiredGrant('a1', 'global', undefined, bad, 1000, 2000)).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.addAllowedChatGroup('a1', bad)).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.removeAllowedChatGroup('a1', bad)).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.revokeGrant('a1', bad, 'ou_ok')).toEqual({ ok: false, reason: 'invalid_grant_id' });
        expect(await grantStore.revokeGrant('a1', 'oc_ok', bad)).toEqual({ ok: false, reason: 'invalid_grant_id' });
      }

      expect(readGrants().chatGrants).toBeUndefined();
      expect(readGrants().globalGrants).toBeUndefined();
      expect(readConfig().allowedChatGroups).toBeUndefined();
      expect(Object.getPrototypeOf(registry.getBot('a1').config)).toBe(Object.prototype);
    });

    it('never leaks Object.prototype properties from getGrantExpiresAt or getCollabAdmissionReceipt', async () => {
      const receiptId = `adm_${'1'.repeat(64)}`;
      writeConfig({
        allowedUsers: ['ou_owner'],
        grantExpiryState: { 'chat:oc_1:ou_g': { expiresAt: Date.now() + 60_000 } },
        dispatchLaunchQuotaReceipts: {
          [receiptId]: { allow: true, chargedAt: new Date().toISOString(), used: 0, reason: 'allowedUser' },
        },
      });
      await resetAndLoad(kind);

      for (const protoKey of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'prototype']) {
        expect(grantStore.getGrantExpiresAt('a1', protoKey)).toBeUndefined();
        expect(grantStore.getCollabAdmissionReceipt('a1', protoKey)).toBeUndefined();
      }
      expect(grantStore.getCollabAdmissionReceipt('a1', receiptId)).toMatchObject({ allow: true, used: 0 });
    });

    it('fails closed when prototype keys are passed as receiptId or quotaKey to atomic charge helpers', async () => {
      writeConfig({ allowedUsers: ['ou_owner'] });
      await resetAndLoad(kind);

      await expect(grantStore.consumeDispatchLaunchQuotaOnce({
        larkAppId: 'a1', quotaKey: 'global:ou_g', receiptId: '__proto__', sourceOpenId: 'ou_g',
      })).rejects.toThrow();
      await expect(grantStore.consumeCollabAdmissionOnce({
        larkAppId: 'a1', receiptId: 'constructor', sourceOpenId: 'ou_owner', reason: 'allowedUser',
      })).rejects.toThrow();
      await expect(grantStore.consumeCollabKickoffOnce({
        larkAppId: 'a1', receiptId: 'toString', sourceOpenId: 'ou_owner', reason: 'allowedUser',
      })).rejects.toThrow();
      await expect(grantStore.consumeQuota('a1', '__proto__')).rejects.toThrow();
    });

    it('rejects an empty collaboration quotaKey instead of writing an unmetered allow receipt', async () => {
      writeConfig({ allowedUsers: ['ou_owner'] });
      await resetAndLoad(kind);
      const receiptIds = [`adm_${'e'.repeat(64)}`, `kick_${'e'.repeat(64)}`];

      await expect(grantStore.consumeCollabAdmissionOnce({
        larkAppId: 'a1', receiptId: receiptIds[0], quotaKey: '', sourceOpenId: 'ou_guest', reason: 'chatGrant',
      })).rejects.toThrow();
      await expect(grantStore.consumeCollabKickoffOnce({
        larkAppId: 'a1', receiptId: receiptIds[1], quotaKey: '', sourceOpenId: 'ou_guest', reason: 'chatGrant',
      })).rejects.toThrow();
      expect(readGrants().dispatchLaunchQuotaReceipts).toBeUndefined();
    });
  });

  describe('NaN / non-finite clock and malformed expiredGrant fail-closed', () => {
    it('does not delete live grants when sweepExpiredGrants or removeExpiredGrant receives NaN or non-finite timestamps', async () => {
      const future = Date.now() + 3_600_000;
      writeConfig({
        allowedUsers: ['ou_owner'],
        chatGrants: { oc_1: ['ou_live'] },
        globalGrants: ['ou_global_live'],
        grantExpiryState: {
          'chat:oc_1:ou_live': { expiresAt: future },
          'global:ou_global_live': { expiresAt: future },
        },
      });
      await resetAndLoad(kind);

      expect(await grantStore.sweepExpiredGrants('a1', Number.NaN)).toBe(0);
      expect(await grantStore.sweepExpiredGrants('a1', Number.POSITIVE_INFINITY)).toBe(0);
      expect(await grantStore.removeExpiredGrant('a1', 'chat', 'oc_1', 'ou_live', future, Number.NaN)).toEqual({
        ok: false, reason: 'invalid_expiry_args',
      });
      expect(await grantStore.removeExpiredGrant('a1', 'chat', 'oc_1', 'ou_live', Number.NaN, future + 1)).toEqual({
        ok: false, reason: 'invalid_expiry_args',
      });
      expect(await grantStore.removeExpiredGrant('a1', 'chat', 'oc_1', 'ou_live', 0, future + 1)).toEqual({
        ok: false, reason: 'invalid_expiry_args',
      });

      expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_live'] });
      expect(readGrants().globalGrants).toEqual(['ou_global_live']);
      expect(readGrants().grantExpiryState).toEqual({
        'chat:oc_1:ou_live': { expiresAt: future },
        'global:ou_global_live': { expiresAt: future },
      });
    });

    it('denies chat and global grants with malformed non-finite expiry instead of treating them as permanent', async () => {
      writeConfig({
        allowedUsers: ['ou_owner'],
        chatGrants: { oc_1: ['ou_bad'] },
        globalGrants: ['ou_bad'],
      });
      await resetAndLoad(kind);
      const bot = registry.getBot('a1');
      for (const expiresAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        bot.config.grantExpiryState = {
          'chat:oc_1:ou_bad': { expiresAt },
          'global:ou_bad': { expiresAt },
        };
        expect(evaluateTalk('a1', 'oc_1', 'ou_bad').allowed).toBe(false);
        expect(evaluateTalk('a1', 'oc_other', 'ou_bad').allowed).toBe(false);
      }
    });

    it('rejects an invalid explicit defaultLimit instead of silently making the grant untracked', async () => {
      writeConfig({ allowedUsers: ['ou_owner'] });
      await resetAndLoad(kind);
      for (const defaultLimit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(grantStore.consumeQuota('a1', 'chat:oc_1:ou_g', defaultLimit)).rejects.toThrow();
      }
      expect(readGrants().quotaState).toBeUndefined();
    });

    it('fails closed in consumeQuota on malformed chat expiredGrant without chatId or with NaN clock', async () => {
      const qk = 'chat:oc_1:ou_x';
      writeConfig({
        allowedUsers: ['ou_owner'],
        chatGrants: { oc_1: ['ou_x'] },
        globalGrants: ['ou_x'],
        grantExpiryState: { [qk]: { expiresAt: 1000 } },
      });
      await resetAndLoad(kind);

      await expect(grantStore.consumeQuota('a1', qk, 7, {
        scope: 'chat', chatId: undefined, openId: 'ou_x', now: 5000,
      })).rejects.toThrow();

      await expect(grantStore.consumeQuota('a1', qk, 7, {
        scope: 'chat', chatId: 'oc_1', openId: 'ou_x', now: Number.NaN,
      })).rejects.toThrow();

      // Malformed calls must leave persisted grant state untouched.
      expect(readGrants().chatGrants).toEqual({ oc_1: ['ou_x'] });
      expect(readGrants().globalGrants).toEqual(['ou_x']);
      expect(readGrants().grantExpiryState).toEqual({ [qk]: { expiresAt: 1000 } });
    });
  });
});
