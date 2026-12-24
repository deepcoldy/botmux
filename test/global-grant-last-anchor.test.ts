/**
 * P1 回归：撤销「唯一限制态锚点」globalGrant 不得把 bot 翻成 open。
 * 用真实 bots.json / SQLite 授权存储 + 本 PR service + 真实 evaluateTalk/canOperate。
 *
 * 安全语义：当 globalGrants 是唯一白名单锚点时，撤销最后一条必须被 fail-closed 拒绝
 * （would_open_bot），授权保留、限制态不变；批量撤销也不能逐条穿过。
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
import * as grantStateStore from '../src/services/grant-state-store.js';
import * as grantStore from '../src/services/grant-store.js';
import { grantStateDbPath } from '../src/services/grant-state-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { applyGlobalTalkGrantRequest } from '../src/services/global-talk-grant.js';
import { evaluateTalk, canOperate } from '../src/im/lark/event-dispatcher.js';
import { getBot } from '../src/bot-registry.js';

let configPath: string;
let dataDir: string;
let backend: 'bots-json' | 'sqlite';

function setupConfig(entry: Record<string, unknown>) {
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: 'cli_probe',
    larkAppSecret: 's',
    cliId: 'claude-code',
    ...entry,
  }], null, 2), 'utf-8');
}

async function resetAndLoad(kind: 'bots-json' | 'sqlite') {
  backend = kind;
  grantStateStore.__resetGrantStateForTest();
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
  if (kind === 'sqlite') await grantStateStore.initGrantStateForDaemon({ larkAppId: 'cli_probe', dataDir });
}

function readPersistedGrants(): any {
  if (backend === 'bots-json') return JSON.parse(readFileSync(configPath, 'utf8'))[0];
  const db = grantStateStore.SqliteGrantStateStore.open(dataDir);
  try { return db.loadState('cli_probe'); } finally { db.close(); }
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-last-anchor-'));
  configPath = join(dir, 'bots.json');
  dataDir = dir;
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('SESSION_DATA_DIR', dir);
  vi.stubEnv('BOTMUX_OWNER_OPEN_ID', '');
});

afterEach(() => {
  grantStateStore.__resetGrantStateForTest();
  registry.__testOnly_resetBotRegistry();
  vi.unstubAllEnvs();
});

describe.each(['bots-json', 'sqlite'] as const)('last globalGrants anchor fail-closed [%s]', (kind) => {
  it('rejects revoking the sole global grant and keeps everyone non-open', async () => {
    setupConfig({ allowedUsers: [], globalGrants: ['ou_solo'] });
    await resetAndLoad(kind);

    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_solo').allowed).toBe(true);
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);

    const res = await applyGlobalTalkGrantRequest({
      operation: 'revoke', receiverLarkAppId: 'cli_probe', subjectOpenIds: ['ou_solo'],
    });
    expect(res).toMatchObject({ ok: false, status: 409, error: 'would_open_bot' });

    // 撤销被拒绝 → 授权仍在；限制态保持，陌生人 talk/operate 均不得放大。
    expect(getBot('cli_probe').config.globalGrants).toEqual(['ou_solo']);
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_solo').allowed).toBe(true);
    const strangerTalk = evaluateTalk('cli_probe', 'oc_x', 'ou_stranger');
    expect(strangerTalk.allowed).toBe(false);
    expect(strangerTalk.reason).not.toBe('open');
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(false);
  });

  it('batch revoke of all global grants cannot remove the final anchor', async () => {
    setupConfig({ allowedUsers: [], globalGrants: ['ou_a', 'ou_b'] });
    await resetAndLoad(kind);

    const res = await applyGlobalTalkGrantRequest({
      operation: 'revoke', receiverLarkAppId: 'cli_probe', subjectOpenIds: ['ou_a', 'ou_b'],
    });
    // 第一条可删（还剩 ou_b 锚点），删最后一条时被拒 → 整批失败但带 partial。
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toBe('would_open_bot');
      expect(res.partial?.map(s => s.subjectOpenId)).toEqual(['ou_a']);
    }
    expect(getBot('cli_probe').config.globalGrants).toEqual(['ou_b']);
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(false);
    // 留下的 ou_b 仍有效。
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_b').allowed).toBe(true);
  });

  it('rejects creating a new ownerless global grant before any write', async () => {
    setupConfig({ allowedUsers: [] });
    await resetAndLoad(kind);
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(true);

    const res = await applyGlobalTalkGrantRequest({
      operation: 'grant', receiverLarkAppId: 'cli_probe', subjectOpenIds: ['ou_solo'], quota: 1,
    });
    expect(res).toMatchObject({ ok: false, status: 422, error: 'receiver_owner_missing' });
    expect(readPersistedGrants().globalGrants).toBeUndefined();
    // No talk-only write means no transient operate restriction either.
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(true);
  });

  it('every quota consumer retains an exhausted final anchor and denies later charges', async () => {
    setupConfig({
      allowedUsers: [], globalGrants: ['ou_solo'],
      quotaState: { 'global:ou_solo': { limit: 1, used: 0 } },
    });
    await resetAndLoad(kind);
    const consumers: Array<{ prefix: 'adm' | 'kick' | 'quota'; charge(id: string): Promise<{ allow: boolean }> }> = [
      { prefix: 'adm', charge: receiptId => grantStore.consumeCollabAdmissionOnce({
        larkAppId: 'cli_probe', receiptId, quotaKey: 'global:ou_solo', sourceOpenId: 'ou_solo', reason: 'globalGrant',
      }) },
      { prefix: 'kick', charge: receiptId => grantStore.consumeCollabKickoffOnce({
        larkAppId: 'cli_probe', receiptId, quotaKey: 'global:ou_solo', sourceOpenId: 'ou_solo', reason: 'globalGrant',
      }) },
      { prefix: 'quota', charge: receiptId => grantStore.consumeDispatchLaunchQuotaOnce({
        larkAppId: 'cli_probe', receiptId, quotaKey: 'global:ou_solo', sourceOpenId: 'ou_solo',
      }) },
    ];
    for (const consumer of consumers) {
      await grantStore.addGlobalGrant('cli_probe', 'ou_solo', 1); // reset the legacy fixture for this consumer
      expect((await consumer.charge(`${consumer.prefix}_${'a'.repeat(consumer.prefix === 'quota' ? 32 : 64)}`)).allow).toBe(true);
      expect(readPersistedGrants().globalGrants).toEqual(['ou_solo']);
      expect(readPersistedGrants().quotaState['global:ou_solo']).toEqual({ limit: 1, used: 1 });
      expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);
      expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(false);
      // A different receipt is a new operation, not an idempotent replay: the cap still denies it.
      expect((await consumer.charge(`${consumer.prefix}_${'b'.repeat(consumer.prefix === 'quota' ? 32 : 64)}`)).allow).toBe(false);
      expect(readPersistedGrants().globalGrants).toEqual(['ou_solo']);
    }
  });

  it('expiry cleanup retains an expired final anchor without opening strangers', async () => {
    setupConfig({
      allowedUsers: [], globalGrants: ['ou_solo'],
      grantExpiryState: { 'global:ou_solo': { expiresAt: 4_000 } },
    });
    await resetAndLoad(kind);

    // The retained record remains expired, so the grantee is still denied.
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_solo').allowed).toBe(false);
    const direct = await grantStore.removeExpiredGrant('cli_probe', 'global', undefined, 'ou_solo', 4_000, 5_000);
    expect(direct).toEqual({ ok: false, reason: 'would_open_bot' });
    expect(await grantStore.sweepExpiredGrants('cli_probe', 5_000)).toBe(0);
    expect(readPersistedGrants().globalGrants).toEqual(['ou_solo']);
    expect(readPersistedGrants().grantExpiryState).toEqual({ 'global:ou_solo': { expiresAt: 4_000 } });
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(false);

    // The legacy expiredGrant adapter must not bypass the same anchor guard.
    const charged = await grantStore.consumeQuota('cli_probe', 'global:ou_solo', 7, {
      scope: 'global', openId: 'ou_solo', now: 5_000,
    });
    expect(charged).toMatchObject({ tracked: true, allow: false, exhausted: true });
    expect(readPersistedGrants().globalGrants).toEqual(['ou_solo']);
    expect(readPersistedGrants().grantExpiryState['global:ou_solo']).toEqual({ expiresAt: 4_000 });
  });

  it('legacy revokeGrant cannot remove the final global anchor through its direct transaction', async () => {
    setupConfig({ allowedUsers: [], globalGrants: ['ou_solo'], chatGrants: { oc_x: ['ou_solo'] } });
    await resetAndLoad(kind);
    const res = await grantStore.revokeGrant('cli_probe', 'oc_x', 'ou_solo');
    expect(res).toEqual({ ok: false, reason: 'would_open_bot' });
    expect(readPersistedGrants().globalGrants).toEqual(['ou_solo']);
    expect(readPersistedGrants().chatGrants).toEqual({ oc_x: ['ou_solo'] });
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(false);
  });

  it('uses the locked entry for non-global anchors when memory is stale', async () => {
    setupConfig({ allowedChatGroups: ['oc_anchor'], globalGrants: ['ou_solo'] });
    await resetAndLoad(kind);
    expect(getBot('cli_probe').config.allowedChatGroups).toEqual(['oc_anchor']);

    // Another writer has removed the other anchor on disk, while this process
    // has not replayed that change into its in-memory config yet.
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'cli_probe', larkAppSecret: 's', cliId: 'claude-code',
      allowedChatGroups: [], globalGrants: ['ou_solo'],
    }], null, 2), 'utf-8');

    const res = await grantStore.removeGlobalGrant('cli_probe', 'ou_solo');
    expect(res).toEqual({ ok: false, reason: 'would_open_bot' });
    expect(readPersistedGrants().globalGrants).toEqual(['ou_solo']);
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(false);
  });

  it('rejects when a disk-only admin anchor is not yet replayed into live memory', async () => {
    // Kimi P2 (review 6496302731): disk is restricted by a concurrent writer's
    // allowedUsers commit, but this process memory still has no anchor. Removing
    // the last live global must not leave the LIVE process open.
    setupConfig({ allowedUsers: [], globalGrants: ['ou_a'] });
    await resetAndLoad(kind);
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);

    // Simulate the other writer's disk commit before its memory replay.
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'cli_probe', larkAppSecret: 's', cliId: 'claude-code',
      allowedUsers: ['ou_admin'], globalGrants: ['ou_a'],
    }], null, 2), 'utf-8');

    const res = await grantStore.removeGlobalGrant('cli_probe', 'ou_a');
    expect(res).toMatchObject({ ok: false, reason: 'would_open_bot' });
    // Live gates must stay closed even though disk now carries the admin anchor.
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(false);
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_a').allowed).toBe(true);
  });

  it('rejects when a disk-only global member is not yet replayed into live memory', async () => {
    // Kimi P2 (review 6496440015): the live candidate must derive globalGrants from
    // live memory, not the transaction snapshot (which can contain a concurrent
    // writer's disk-only ou_b). Otherwise deleting ou_a replays to an empty live set.
    setupConfig({ allowedUsers: [], globalGrants: ['ou_a'] });
    await resetAndLoad(kind);

    if (kind === 'bots-json') {
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: 'cli_probe', larkAppSecret: 's', cliId: 'claude-code',
        allowedUsers: [], globalGrants: ['ou_a', 'ou_b'],
      }], null, 2), 'utf-8');
    } else {
      const db = openDatabaseSyncOrThrow(grantStateDbPath(dataDir));
      try {
        db.prepare('INSERT OR IGNORE INTO grant_global_members (app_id, open_id, created_at) VALUES (?, ?, ?)')
          .run('cli_probe', 'ou_b', Date.now());
      } finally {
        db.close();
      }
    }
    // Live memory still only knows ou_a (the disk-only ou_b was never replayed).
    expect(getBot('cli_probe').config.globalGrants).toEqual(['ou_a']);

    const res = await grantStore.removeGlobalGrant('cli_probe', 'ou_a');
    expect(res).toMatchObject({ ok: false, reason: 'would_open_bot' });
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(false);
  });

  it('expires a timed global grant normally when a resolved admin anchor remains', async () => {
    setupConfig({ allowedUsers: ['ou_admin'], globalGrants: [] });
    await resetAndLoad(kind);
    const grant = await applyGlobalTalkGrantRequest({
      operation: 'grant', receiverLarkAppId: 'cli_probe', subjectOpenIds: ['ou_solo'], durationMs: 3_600_000,
    });
    expect(grant).toMatchObject({ ok: true });

    expect(await grantStore.sweepExpiredGrants('cli_probe', Date.now() + 2 * 3_600_000)).toBeGreaterThanOrEqual(1);
    expect(readPersistedGrants().globalGrants).toBeUndefined();
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_admin')).toBe(true);
  });

  it('allows revoke when another restriction anchor (allowedUsers) remains', async () => {
    setupConfig({ allowedUsers: ['ou_admin'], globalGrants: ['ou_solo'] });
    await resetAndLoad(kind);

    const res = await applyGlobalTalkGrantRequest({
      operation: 'revoke', receiverLarkAppId: 'cli_probe', subjectOpenIds: ['ou_solo'],
    });
    expect(res).toMatchObject({ ok: true });
    expect(getBot('cli_probe').config.globalGrants ?? []).toEqual([]);
    // 仍有 allowedUsers 锚点 → 不是 open；solo 已收回，陌生人不放行。
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_solo').allowed).toBe(false);
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_admin')).toBe(true);
  });
});
