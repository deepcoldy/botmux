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
import { removeGlobalGrant, sweepExpiredGrants } from '../src/services/grant-store.js';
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

  it('P2-1 guard reads one lock snapshot: a stale in-memory anchor cannot放行 the last removal', async () => {
    setupConfig({ allowedChatGroups: ['oc_anchor'], globalGrants: ['ou_solo'] });
    await resetAndLoad(kind);
    expect(getBot('cli_probe').config.allowedChatGroups).toEqual(['oc_anchor']);

    // 模拟并发写者已在磁盘删掉 chat-group 锚点、但本进程内存尚未回放的交错窗口。
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'cli_probe', larkAppSecret: 's', cliId: 'claude-code',
      allowedChatGroups: [], globalGrants: ['ou_solo'],
    }], null, 2), 'utf-8');

    const res = await removeGlobalGrant('cli_probe', 'ou_solo');
    expect(res).toMatchObject({ ok: false, reason: 'would_open_bot' });

    const onDisk = JSON.parse(readFileSync(configPath, 'utf8'))[0];
    expect(onDisk.globalGrants).toEqual(['ou_solo']);
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);
  });

  it('P2-2 rejects creating a timed global grant as the sole anchor without a durable owner', async () => {
    setupConfig({ allowedUsers: [], globalGrants: [] });
    await resetAndLoad(kind);

    const res = await applyGlobalTalkGrantRequest({
      operation: 'grant',
      receiverLarkAppId: 'cli_probe',
      subjectOpenIds: ['ou_solo'],
      durationMs: 3_600_000,
    });
    expect(res).toMatchObject({ ok: false, status: 409, error: 'anchor_required' });
    expect(getBot('cli_probe').config.globalGrants ?? []).toEqual([]);
  });

  it('P2-2 a timed global grant with a durable admin anchor stays restricted after expiry sweep', async () => {
    setupConfig({ allowedUsers: ['ou_admin'], globalGrants: [] });
    await resetAndLoad(kind);

    const grant = await applyGlobalTalkGrantRequest({
      operation: 'grant',
      receiverLarkAppId: 'cli_probe',
      subjectOpenIds: ['ou_solo'],
      durationMs: 3_600_000,
    });
    expect(grant).toMatchObject({ ok: true });

    const swept = await sweepExpiredGrants('cli_probe', Date.now() + 2 * 3_600_000);
    expect(swept).toBeGreaterThanOrEqual(1);

    // 到期回收删掉 global 后，allowedUsers 锚点仍在 → 不回退 open。
    expect(evaluateTalk('cli_probe', 'oc_x', 'ou_stranger').allowed).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_stranger')).toBe(false);
    expect(canOperate('cli_probe', 'oc_x', 'ou_admin')).toBe(true);
  });
});
