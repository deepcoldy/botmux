/**
 * 同一 owner 的同机 Bot 可以对本 bot 执行管理命令（canOperate）。
 *
 * 身份：飞书盖章的 union_id 精确对上本机 bots.json 里唯一的兄弟应用（与跨部署团队 peer
 * 同一口径，不看名字 / cross-ref）。同一 owner：对方的每个管理员都是本 bot 的管理员，按各自
 * 发布的管理员 union_id 比（管理员在两边可以写成不同形态）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

import { getBot, registerBot, loadBotConfigs } from '../src/bot-registry.js';
import {
  canOperate, canTalk, canRunAuthenticatedLocalBotDaemonCommand, evaluateAuthenticatedLocalBotTalk, evaluateBotTalk, evaluateTalk, isTrustedSameOwnerSiblingBot, isVerifiedLocalSiblingBot,
  learnSameOwnerSiblingCrossRef, trustsSameOwnerSiblingApp,
} from '../src/im/lark/event-dispatcher.js';
import { ensureBotChatGrantMatrix } from '../src/cli/exact-chat-grant-client.js';
import { computeBotAdminUnions, writeBotAdminUnions } from '../src/services/bot-admin-unions-store.js';
import { recordTeamBot } from '../src/services/team-bots-store.js';

const RECV = 'cli_recv';
const SIB = 'cli_sib';
const OTHER = 'cli_other';
/** 兄弟 bot 在本 bot（RECV）视角下的 open_id，以及它们各自的 bot union_id。 */
const SIB_OPEN = 'ou_sib_in_recv';
const SIB_UNION = 'on_sib_bot';
const OTHER_OPEN = 'ou_other_in_recv';
const OTHER_UNION = 'on_other_bot';

let dir: string;

function writeBots(entries: any[]): void {
  writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify(entries, null, 2), 'utf-8');
}

/** 模拟某个 bot 的 daemon 用自己的凭证发布管理员 union_id。 */
async function publishAdmins(appId: string, raw: string[], unionOf: Record<string, string>): Promise<void> {
  const { snapshot } = await computeBotAdminUnions(
    raw,
    new Map(raw.map(r => [r, `ou_${appId}_${r}`])),
    async (ou) => unionOf[ou.replace(`ou_${appId}_`, '')],
  );
  writeBotAdminUnions(dir, appId, snapshot);
}

const BOTS = [
  // 本 bot 的 owner 写成邮箱，兄弟 bot 写成 on_ —— 同一个人，形态不同。
  { larkAppId: RECV, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['me@example.com'] },
  { larkAppId: SIB, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['on_me'] },
  { larkAppId: OTHER, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['someone@example.com'] },
];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-same-owner-'));
  process.env.BOTS_CONFIG = join(dir, 'bots.json');
  process.env.SESSION_DATA_DIR = dir;
  writeBots(BOTS);
  // 每个 daemon 只注册自己的 bot；兄弟只在 bots.json 里。
  const recv = registerBot(loadBotConfigs().find(c => c.larkAppId === RECV)!);
  recv.resolvedAllowedUsers = ['ou_me_in_recv'];
  // 兄弟 bot 自己学到的 union_id（bot-union-ids-store）。
  writeFileSync(join(dir, 'bot-union-ids.json'), JSON.stringify({
    [SIB]: { unionId: SIB_UNION, learnedAt: 1 },
    [OTHER]: { unionId: OTHER_UNION, learnedAt: 1 },
  }));
  // 本 bot 的 cross-ref 认识两个兄弟（talk 腿用）。
  writeFileSync(join(dir, `bot-openids-${RECV}.json`), JSON.stringify({ sib: SIB_OPEN, other: OTHER_OPEN }));
  await publishAdmins(RECV, ['me@example.com'], { 'me@example.com': 'on_me' });
  await publishAdmins(SIB, ['on_me'], {});
  await publishAdmins(OTHER, ['someone@example.com'], { 'someone@example.com': 'on_someone' });
});

afterEach(() => {
  delete process.env.BOTS_CONFIG;
  delete process.env.SESSION_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe('same-owner sibling bot can operate', () => {
  it('a sibling owned by the same person operates; a sibling of another owner stays talk-only', () => {
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(true);
    expect(canOperate(RECV, 'oc_1', OTHER_OPEN, OTHER_UNION)).toBe(false);
    // 对话权不变：两个兄弟都能对话（cross-ref peer 腿）。
    expect(canTalk(RECV, 'oc_1', OTHER_OPEN)).toBe(true);
  });

  it('authenticated local IPC reuses the same target-owned union trust without caller testimony', () => {
    // /restart isolates the same-owner operate leg from the narrow /repo
    // sibling exception. The production topicStart call uses /repo below.
    expect(canRunAuthenticatedLocalBotDaemonCommand({
      larkAppId: RECV, chatId: 'oc_1', senderOpenId: SIB_OPEN,
      senderAppId: SIB, cmd: '/restart', chatType: 'group',
    })).toBe(true);
    expect(canRunAuthenticatedLocalBotDaemonCommand({
      larkAppId: RECV, chatId: 'oc_1', senderOpenId: OTHER_OPEN,
      senderAppId: OTHER, cmd: '/restart', chatType: 'group',
    })).toBe(false);
    expect(canRunAuthenticatedLocalBotDaemonCommand({
      larkAppId: RECV, chatId: 'oc_1', senderOpenId: SIB_OPEN,
      senderAppId: SIB, cmd: '/repo', chatType: 'group',
    })).toBe(true);

    writeFileSync(join(dir, `bot-openids-${RECV}.json`), '{}');
    expect(evaluateBotTalk(RECV, 'oc_1', SIB_OPEN)).toEqual({ allowed: false, reason: 'none' });
    expect(evaluateAuthenticatedLocalBotTalk({
      larkAppId: RECV, chatId: 'oc_1', senderOpenId: SIB_OPEN, senderAppId: SIB,
    })).toEqual({ allowed: true, reason: 'sameOwnerBot' });
  });

  it('a bot whose display name matches a sibling but whose identity is another app is not trusted', () => {
    // cross-ref 按名字学到「sib」= 这个 open_id（名字可被冒用），但飞书盖章的 union_id
    // 不属于 bots.json 里任何一个兄弟应用 → 不放行管理命令。
    writeFileSync(join(dir, `bot-openids-${RECV}.json`), JSON.stringify({ sib: 'ou_impostor' }));
    expect(canTalk(RECV, 'oc_1', 'ou_impostor')).toBe(true);
    expect(canOperate(RECV, 'oc_1', 'ou_impostor', 'on_impostor_bot')).toBe(false);
  });

  it('identity is the union_id, not the cross-ref: a cold (not yet learned) sibling still operates', () => {
    writeFileSync(join(dir, `bot-openids-${RECV}.json`), '{}');
    expect(canOperate(RECV, 'oc_1', 'ou_not_learned_yet', SIB_UNION)).toBe(true);
  });

  it('no union_id (human path / card clicks) never hits the sibling leg', () => {
    expect(canOperate(RECV, 'oc_1', SIB_OPEN)).toBe(false);
    expect(isTrustedSameOwnerSiblingBot(dir, RECV, undefined)).toBe(false);
  });

  it('two configured siblings that learned the same union_id are ambiguous → not trusted', async () => {
    // 两个都是同一个 owner：哪个都「够格」，但身份对不上唯一一个应用就不认。
    writeBots(BOTS.map(b => (b.larkAppId === OTHER ? { ...b, allowedUsers: ['on_me'] } : b)));
    await publishAdmins(OTHER, ['on_me'], {});
    expect(canOperate(RECV, 'oc_1', OTHER_OPEN, OTHER_UNION)).toBe(true);
    writeFileSync(join(dir, 'bot-union-ids.json'), JSON.stringify({
      [SIB]: { unionId: SIB_UNION, learnedAt: 1 },
      [OTHER]: { unionId: SIB_UNION, learnedAt: 1 },
    }));
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
  });

  it('bots.json edits take effect on the next check (the parsed config is cached by content)', () => {
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(true);
    writeBots(BOTS.map(b => (b.larkAppId === SIB ? { ...b, apiOnly: true } : b)));
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
    writeBots(BOTS);
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(true);
  });

  it('a sibling removed from bots.json, marked apiOnly, or disabled is no longer a sibling', () => {
    writeBots(BOTS.filter(b => b.larkAppId !== SIB));
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
    writeBots(BOTS.map(b => (b.larkAppId === SIB ? { ...b, apiOnly: true } : b)));
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
    writeBots(BOTS.map(b => (b.larkAppId === SIB ? { ...b, disabled: true } : b)));
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
    expect(evaluateAuthenticatedLocalBotTalk({
      larkAppId: RECV, chatId: 'oc_1', senderOpenId: SIB_OPEN, senderAppId: SIB,
    }).reason).not.toBe('sameOwnerBot');
    // Re-enabling the exact row restores canOperate; the positive sameOwnerBot
    // talk path is covered by the dedicated cases above.
    writeBots(BOTS);
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(true);
  });

  it('owner changed but not yet republished (either side) → treated as a different owner', async () => {
    writeBots(BOTS.map(b => (b.larkAppId === SIB ? { ...b, allowedUsers: ['on_new_owner'] } : b)));
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
    writeBots(BOTS);
    getBot(RECV).config.allowedUsers = ['new-owner@example.com'];
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
  });

  it("one extra sibling admin this bot does not recognize is enough to refuse (order does not matter)", async () => {
    // 否则 bob（只是兄弟 bot 的管理员）就能借兄弟 bot 操作本 bot。
    for (const admins of [['on_me', 'on_bob'], ['on_bob', 'on_me']]) {
      writeBots(BOTS.map(b => (b.larkAppId === SIB ? { ...b, allowedUsers: admins } : b)));
      await publishAdmins(SIB, admins, {});
      expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
    }
  });

  it('a sibling admin whose union_id could not be resolved makes the sibling untrusted', async () => {
    writeBots(BOTS.map(b => (b.larkAppId === SIB ? { ...b, allowedUsers: ['on_me', 'ou_unresolvable'] } : b)));
    await publishAdmins(SIB, ['on_me', 'ou_unresolvable'], {});
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
  });

  it('a sibling without any effective admin (open mode / nothing resolved) is not trusted', async () => {
    writeBots(BOTS.map(b => (b.larkAppId === SIB ? { ...b, allowedUsers: [] } : b)));
    await publishAdmins(SIB, [], {});
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
    writeBots(BOTS.map(b => (b.larkAppId === SIB ? { ...b, allowedUsers: ['gone@example.com'] } : b)));
    const { snapshot } = await computeBotAdminUnions(['gone@example.com'], new Map(), async () => undefined);
    writeBotAdminUnions(dir, SIB, snapshot);
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
  });

  it('any of this bot\'s admins counts on the receiving side', async () => {
    getBot(RECV).config.allowedUsers = ['boss@example.com', 'me@example.com'];
    await publishAdmins(RECV, ['boss@example.com', 'me@example.com'], { 'boss@example.com': 'on_boss', 'me@example.com': 'on_me' });
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(true);
  });

  it('trustSameOwnerBots=false turns the sibling leg off', () => {
    getBot(RECV).config.trustSameOwnerBots = false;
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
    expect(canTalk(RECV, 'oc_1', SIB_OPEN)).toBe(true);
  });

  it('a blocked sibling cannot operate', () => {
    getBot(RECV).resolvedBlockedUsers = [SIB_OPEN];
    expect(canOperate(RECV, 'oc_1', SIB_OPEN, SIB_UNION)).toBe(false);
  });

  it('the narrow /repo sibling exception still also requires the cross-ref hit (unchanged)', () => {
    // isVerifiedLocalSiblingBot 改为复用 resolveLocalSiblingBotByUnionId 后，原有的
    // 「cross-ref 也要认识这个 open_id」要求保持不变。
    expect(isVerifiedLocalSiblingBot(dir, RECV, OTHER_OPEN, OTHER_UNION)).toBe(true);
    expect(isVerifiedLocalSiblingBot(dir, RECV, 'ou_not_in_cross_ref', OTHER_UNION)).toBe(false);
    expect(isVerifiedLocalSiblingBot(dir, RECV, OTHER_OPEN, 'on_unknown_bot')).toBe(false);
  });

  it('team peer bots keep operating regardless of the switch (unchanged)', () => {
    recordTeamBot(dir, { unionId: 'on_team_bot' });
    expect(canOperate(RECV, 'oc_1', 'ou_team_in_recv', 'on_team_bot')).toBe(true);
    getBot(RECV).config.trustSameOwnerBots = false;
    expect(canOperate(RECV, 'oc_1', 'ou_team_in_recv', 'on_team_bot')).toBe(true);
  });
});

describe('same-owner sibling bot can talk before this bot has recognized it', () => {
  // 「还没认出」= 本 bot 的 cross-ref 里没有它（按名字从 @ 里学，可能还没学到）。免 @ 的话题
  // 种子分支没有冷启动自愈，以前只能靠 create-group 预写的两两本群授权。
  const COLD_SIB = 'ou_sib_not_learned_yet';
  const COLD_OTHER = 'ou_other_not_learned_yet';
  beforeEach(() => { writeFileSync(join(dir, `bot-openids-${RECV}.json`), '{}'); });

  it('the same-owner sibling is let through by the sameOwnerBot leg, unmetered, with no chat grant', () => {
    expect(getBot(RECV).config.chatGrants).toBeUndefined();
    expect(evaluateBotTalk(RECV, 'oc_new', COLD_SIB, SIB_UNION)).toEqual({ allowed: true, reason: 'sameOwnerBot' });
  });

  it('trustSameOwnerBots=false turns the talk leg off as well', () => {
    getBot(RECV).config.trustSameOwnerBots = false;
    expect(evaluateBotTalk(RECV, 'oc_new', COLD_SIB, SIB_UNION)).toEqual({ allowed: false, reason: 'none' });
  });

  it('a sibling with another owner is unaffected: still needs to be recognized (or granted)', () => {
    expect(evaluateBotTalk(RECV, 'oc_new', COLD_OTHER, OTHER_UNION)).toEqual({ allowed: false, reason: 'none' });
    getBot(RECV).config.chatGrants = { oc_new: [COLD_OTHER] };
    expect(evaluateBotTalk(RECV, 'oc_new', COLD_OTHER, OTHER_UNION)).toMatchObject({ allowed: true, reason: 'chatGrant' });
    writeFileSync(join(dir, `bot-openids-${RECV}.json`), JSON.stringify({ other: OTHER_OPEN }));
    expect(evaluateBotTalk(RECV, 'oc_x', OTHER_OPEN, OTHER_UNION)).toEqual({ allowed: true, reason: 'peer' });
  });

  it('a recognized same-owner sibling keeps hitting the peer leg first', () => {
    writeFileSync(join(dir, `bot-openids-${RECV}.json`), JSON.stringify({ sib: SIB_OPEN }));
    expect(evaluateBotTalk(RECV, 'oc_new', SIB_OPEN, SIB_UNION)).toEqual({ allowed: true, reason: 'peer' });
  });

  it('the block list still wins over the same-owner leg', () => {
    getBot(RECV).resolvedBlockedUsers = [COLD_SIB];
    expect(evaluateBotTalk(RECV, 'oc_new', COLD_SIB, SIB_UNION)).toEqual({ allowed: false, reason: 'blocked' });
  });

  it('without a Lark-stamped bot union_id (human path) the leg never fires', () => {
    expect(evaluateTalk(RECV, 'oc_new', COLD_SIB, undefined, SIB_UNION, 'group')).toEqual({ allowed: false, reason: 'none' });
    expect(canTalk(RECV, 'oc_new', COLD_SIB)).toBe(false);
  });

  it('the gate then teaches the cross-ref by union_id, so the next message hits the peer leg', () => {
    writeFileSync(join(dir, 'bots-info.json'), JSON.stringify([
      { larkAppId: RECV, botName: 'Recv' }, { larkAppId: SIB, botName: 'SibBot' }, { larkAppId: OTHER, botName: 'OtherBot' },
    ]));
    expect(learnSameOwnerSiblingCrossRef(dir, RECV, COLD_SIB, SIB_UNION)).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, `bot-openids-${RECV}.json`), 'utf-8'))).toEqual({ SibBot: COLD_SIB });
    expect(evaluateBotTalk(RECV, 'oc_new', COLD_SIB, SIB_UNION)).toEqual({ allowed: true, reason: 'peer' });
  });

  it('does not teach the cross-ref under a name another local bot also uses, or for an unknown union_id', () => {
    writeFileSync(join(dir, 'bots-info.json'), JSON.stringify([
      { larkAppId: RECV, botName: 'Recv' }, { larkAppId: SIB, botName: 'Twin' }, { larkAppId: OTHER, botName: 'twin' },
    ]));
    expect(learnSameOwnerSiblingCrossRef(dir, RECV, COLD_SIB, SIB_UNION)).toBe(false);
    expect(learnSameOwnerSiblingCrossRef(dir, RECV, 'ou_x', 'on_unknown_bot')).toBe(false);
    expect(readFileSync(join(dir, `bot-openids-${RECV}.json`), 'utf-8')).toBe('{}');
  });

  it('an unknown or ambiguous union_id is not a sibling', () => {
    expect(evaluateBotTalk(RECV, 'oc_new', 'ou_stranger', 'on_unknown_bot')).toEqual({ allowed: false, reason: 'none' });
    writeFileSync(join(dir, 'bot-union-ids.json'), JSON.stringify({
      [SIB]: { unionId: SIB_UNION, learnedAt: 1 },
      [OTHER]: { unionId: SIB_UNION, learnedAt: 1 },
    }));
    expect(evaluateBotTalk(RECV, 'oc_new', COLD_SIB, SIB_UNION)).toEqual({ allowed: false, reason: 'none' });
  });
});

describe('trustsSameOwnerSiblingApp: the talk leg predicted by app_id (create-group)', () => {
  it('true exactly when the receiver would let the sibling talk as a same-owner bot', () => {
    expect(trustsSameOwnerSiblingApp(dir, RECV, SIB)).toBe(true);
    expect(trustsSameOwnerSiblingApp(dir, RECV, OTHER)).toBe(false);
    expect(trustsSameOwnerSiblingApp(dir, RECV, RECV)).toBe(false);
    getBot(RECV).config.trustSameOwnerBots = false;
    expect(trustsSameOwnerSiblingApp(dir, RECV, SIB)).toBe(false);
  });

  it('false while the sibling has not learned its own union_id, or when that union_id is ambiguous', () => {
    writeFileSync(join(dir, 'bot-union-ids.json'), JSON.stringify({ [OTHER]: { unionId: OTHER_UNION, learnedAt: 1 } }));
    expect(trustsSameOwnerSiblingApp(dir, RECV, SIB)).toBe(false);
    writeFileSync(join(dir, 'bot-union-ids.json'), JSON.stringify({
      [SIB]: { unionId: SIB_UNION, learnedAt: 1 },
      [OTHER]: { unionId: SIB_UNION, learnedAt: 1 },
    }));
    expect(trustsSameOwnerSiblingApp(dir, RECV, SIB)).toBe(false);
  });

  it('false (keep writing the grant) when the receiver is not registered in this process', () => {
    expect(trustsSameOwnerSiblingApp(dir, 'cli_not_registered_here', SIB)).toBe(false);
  });
});

describe('create-group grant matrix: no pairwise grant between same-owner bots on this machine', () => {
  const RECV_UNION = 'on_recv_bot';
  const daemonOf = (larkAppId: string) => ({ ipcPort: 1, larkAppId });

  beforeEach(() => {
    // create-group 在一个进程里注册所有参与的 bot，每个都可能是接收方。
    for (const cfg of loadBotConfigs()) {
      const st = registerBot(cfg);
      if (cfg.larkAppId === SIB) st.resolvedAllowedUsers = ['ou_me_in_sib'];
      if (cfg.larkAppId === OTHER) st.resolvedAllowedUsers = ['ou_someone_in_other'];
    }
    getBot(RECV).resolvedAllowedUsers = ['ou_me_in_recv'];
    writeFileSync(join(dir, 'bot-union-ids.json'), JSON.stringify({
      [RECV]: { unionId: RECV_UNION, learnedAt: 1 },
      [SIB]: { unionId: SIB_UNION, learnedAt: 1 },
      [OTHER]: { unionId: OTHER_UNION, learnedAt: 1 },
    }));
  });

  const run = async (participants: string[]) => {
    const written: Array<[string, string[]]> = [];
    const looked: string[] = [];
    const secret = vi.fn(() => 'secret');
    await ensureBotChatGrantMatrix('oc_new', participants, {
      findDaemon: appId => { looked.push(appId); return daemonOf(appId); },
      secret,
      needsGrant: (receiver, subject) => !trustsSameOwnerSiblingApp(dir, receiver, subject),
      request: async input => { written.push([input.receiverLarkAppId, input.subjectLarkAppIds ?? []]); return { ok: true }; },
      retryDelaysMs: [],
    });
    return { written, looked, secret };
  };

  it('writes only the pairs involving a bot of another owner', async () => {
    const { written } = await run([RECV, SIB, OTHER]);
    expect(written).toEqual([
      [RECV, [OTHER]],
      [SIB, [OTHER]],
      [OTHER, [RECV, SIB]],
    ]);
  });

  it('an all-same-owner group writes nothing and needs neither a daemon nor the secret', async () => {
    const { written, looked, secret } = await run([RECV, SIB]);
    expect(written).toEqual([]);
    expect(looked).toEqual([]);
    expect(secret).not.toHaveBeenCalled();
  });

  it('with the switch off on a receiver, that receiver gets its grants again', async () => {
    getBot(SIB).config.trustSameOwnerBots = false;
    const { written } = await run([RECV, SIB]);
    expect(written).toEqual([[SIB, [RECV]]]);
  });
});
