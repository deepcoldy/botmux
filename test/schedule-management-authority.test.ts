import { describe, expect, it, vi } from 'vitest';
import { authorizeScheduleTaskManagement } from '../src/core/schedule-management-authority.js';
import type { ScheduledTask } from '../src/types.js';

const APP = 'cli_schedule_auth';
const CHAT = 'oc_target';
const CREATOR = { openId: 'ou_creator', unionId: 'on_creator' };
const CLAIMANT = { openId: 'ou_claimant', unionId: 'on_claimant' };
const OTHER = { openId: 'ou_other', unionId: 'on_other' };

function task(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'task1',
    name: 'test',
    schedule: 'every hour',
    parsed: {} as ScheduledTask['parsed'],
    prompt: 'test',
    workingDir: '/tmp',
    chatId: CHAT,
    larkAppId: APP,
    ownerOpenId: CREATOR.openId,
    ownerUnionId: CREATOR.unionId,
    enabled: true,
    createdAt: '2026-12-13T00:00:00.000Z',
    ...overrides,
  } as ScheduledTask;
}

function deps(overrides: Parameters<typeof authorizeScheduleTaskManagement>[0]['deps'] = {}) {
  return {
    canOperate: vi.fn(() => false),
    canOperateBotSender: vi.fn(() => false),
    canTalk: vi.fn(() => true),
    listChatMemberOpenIds: vi.fn(async () => [CREATOR.openId, CLAIMANT.openId]),
    ...overrides,
  };
}

describe('authorizeScheduleTaskManagement', () => {
  it('requires an existing task and a verified human actor', async () => {
    expect(await authorizeScheduleTaskManagement({
      appId: APP, task: undefined, senderOpenId: CREATOR.openId, deps: deps(),
    })).toEqual({ allowed: false, reason: 'task_not_found' });
    expect(await authorizeScheduleTaskManagement({
      appId: APP, task: task(), deps: deps(),
    })).toEqual({ allowed: false, reason: 'actor_missing' });
  });

  it('allows any current bot operator, including another operator', async () => {
    const d = deps({ canOperate: vi.fn(() => true) });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(), senderOpenId: OTHER.openId, senderUnionId: OTHER.unionId, deps: d,
    })).resolves.toEqual({ allowed: true, reason: 'operator' });
    expect(d.canOperate).toHaveBeenCalledWith(APP, CHAT, OTHER.openId, OTHER.unionId);
  });

  it('allows the creator who can still talk in and remain a member of the target group', async () => {
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(), senderOpenId: CREATOR.openId, senderUnionId: CREATOR.unionId, deps: deps(),
    })).resolves.toEqual({ allowed: true, reason: 'creator' });
  });

  it('denies a non-target-group member', async () => {
    const d = deps({ listChatMemberOpenIds: vi.fn(async () => [CREATOR.openId]) });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(), senderOpenId: OTHER.openId, senderUnionId: OTHER.unionId, deps: d,
    })).resolves.toEqual({ allowed: false, reason: 'identity_mismatch' });

    const creatorDeps = deps({ listChatMemberOpenIds: vi.fn(async () => ['ou_someone_else']) });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(), senderOpenId: CREATOR.openId, senderUnionId: CREATOR.unionId, deps: creatorDeps,
    })).resolves.toEqual({ allowed: false, reason: 'not_target_chat_member' });
  });

  it('denies a creator whose live talk access was revoked', async () => {
    const d = deps({ canTalk: vi.fn(() => false) });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(), senderOpenId: CREATOR.openId, senderUnionId: CREATOR.unionId, deps: d,
    })).resolves.toEqual({ allowed: false, reason: 'target_talk_forbidden' });
  });

  it('fails closed when target membership cannot be checked', async () => {
    const d = deps({ listChatMemberOpenIds: vi.fn(async () => { throw new Error('lark unavailable'); }) });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(), senderOpenId: CREATOR.openId, senderUnionId: CREATOR.unionId, deps: d,
    })).resolves.toEqual({ allowed: false, reason: 'target_membership_unknown' });
  });

  it('allows the current claimant under the claimant app and checks target membership', async () => {
    const claimed = task({
      ownerOpenId: CREATOR.openId,
      runAsClaim: { ...CLAIMANT, larkAppId: APP, claimedAt: '2026-12-12T00:00:00.000Z' },
    });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: claimed, senderOpenId: CLAIMANT.openId, senderUnionId: CLAIMANT.unionId, deps: deps(),
    })).resolves.toEqual({ allowed: true, reason: 'claimant' });

    const outsider = deps({ listChatMemberOpenIds: vi.fn(async () => [CREATOR.openId]) });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: claimed, senderOpenId: CLAIMANT.openId, senderUnionId: CLAIMANT.unionId, deps: outsider,
    })).resolves.toEqual({ allowed: false, reason: 'not_target_chat_member' });
  });

  it('does not accept an open_id recorded for another bot app', async () => {
    const otherApp = task({ creatorLarkAppId: 'cli_other', larkAppId: 'cli_other' });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: otherApp, senderOpenId: CREATOR.openId, deps: deps(),
    })).resolves.toEqual({ allowed: false, reason: 'identity_app_mismatch' });
  });

  it('gates talker tasks with the live talker policy', async () => {
    const talker = task({ ownerAccess: 'talk' });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: talker, senderOpenId: CREATOR.openId, senderUnionId: CREATOR.unionId,
      deps: deps({ talkerPolicyEnabled: true }),
    })).resolves.toEqual({ allowed: true, reason: 'talker_creator' });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: talker, senderOpenId: CREATOR.openId, senderUnionId: CREATOR.unionId,
      deps: deps({ talkerPolicyEnabled: false }),
    })).resolves.toEqual({ allowed: false, reason: 'talker_policy_disabled' });
  });

  it('denies a creator whose live union_id disagrees with the recorded one', async () => {
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(), senderOpenId: CREATOR.openId, senderUnionId: 'on_other_union', deps: deps(),
    })).resolves.toEqual({ allowed: false, reason: 'union_mismatch' });
  });

  it('denies a claimant whose live union_id disagrees with the claim', async () => {
    const claimed = task({
      ownerOpenId: CREATOR.openId,
      runAsClaim: { ...CLAIMANT, larkAppId: APP, claimedAt: '2026-12-12T00:00:00.000Z' },
    });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: claimed, senderOpenId: CLAIMANT.openId, senderUnionId: 'on_other_union', deps: deps(),
    })).resolves.toEqual({ allowed: false, reason: 'union_mismatch' });
  });

  it('allows a creator when no union_id is present (same-app open_id match suffices)', async () => {
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(), senderOpenId: CREATOR.openId, deps: deps(),
    })).resolves.toEqual({ allowed: true, reason: 'creator' });
  });

  it('skips the group membership probe for p2p tasks', async () => {
    const listMembers = vi.fn(async () => []);
    const d = deps({ listChatMemberOpenIds: listMembers });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task({ chatType: 'p2p' }), senderOpenId: CREATOR.openId, senderUnionId: CREATOR.unionId, deps: d,
    })).resolves.toEqual({ allowed: true, reason: 'creator' });
    expect(listMembers).not.toHaveBeenCalled();
  });

  it('admits a Lark-stamped bot only through operate-level bot trust', async () => {
    const trusted = deps({ canOperateBotSender: vi.fn(() => true) });
    const bot = { openId: 'ou_bot', unionId: 'on_bot', appId: 'cli_bot' };
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(), botSender: bot, deps: trusted,
    })).resolves.toEqual({ allowed: true, reason: 'operator' });
    expect(trusted.canOperateBotSender).toHaveBeenCalledWith(APP, CHAT, bot.openId, bot.unionId, bot.appId);
  });

  it('denies a talk-only bot that fails operate trust even under a talk downgrade', async () => {
    const d = deps({ canOperateBotSender: vi.fn(() => false) });
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(),
      botSender: { openId: 'ou_external_bot', unionId: 'on_external_bot', appId: 'cli_external' },
      deps: d,
    })).resolves.toEqual({ allowed: false, reason: 'bot_operate_required' });
  });

  it('fails closed when an identity-less caller has no bot identity at all', async () => {
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(), deps: deps(),
    })).resolves.toEqual({ allowed: false, reason: 'actor_missing' });
  });

  it('revalidates ownership against a task reloaded after the membership wait (TOCTOU)', async () => {
    const snapshot = task();
    const fresh = task({ ownerOpenId: 'ou_bob', ownerUnionId: 'on_bob' });
    let releaseMembers: (members: readonly string[]) => void = () => {};
    const members = new Promise<readonly string[]>(resolve => { releaseMembers = resolve; });
    const reloadTask = vi.fn(() => fresh);
    const decisionP = authorizeScheduleTaskManagement({
      appId: APP, task: snapshot, senderOpenId: CREATOR.openId, senderUnionId: CREATOR.unionId,
      deps: deps({ listChatMemberOpenIds: () => members, reloadTask }),
    });
    releaseMembers([CREATOR.openId]);
    await expect(decisionP).resolves.toEqual({ allowed: false, reason: 'identity_mismatch' });
    expect(reloadTask).toHaveBeenCalledWith('task1');
  });

  it('allows when the reloaded task still matches the actor', async () => {
    const fresh = task();
    const reloadTask = vi.fn(() => fresh);
    await expect(authorizeScheduleTaskManagement({
      appId: APP, task: task(), senderOpenId: CREATOR.openId, senderUnionId: CREATOR.unionId,
      deps: deps({ reloadTask }),
    })).resolves.toEqual({ allowed: true, reason: 'creator' });
  });

  it('rechecks live canTalk after the membership wait', async () => {
    let talkAllowed = true;
    let releaseMembers: (members: readonly string[]) => void = () => {};
    const members = new Promise<readonly string[]>(resolve => { releaseMembers = resolve; });
    const decisionP = authorizeScheduleTaskManagement({
      appId: APP, task: task(), senderOpenId: CREATOR.openId, senderUnionId: CREATOR.unionId,
      deps: deps({
        canTalk: vi.fn(() => talkAllowed),
        listChatMemberOpenIds: () => members,
      }),
    });
    talkAllowed = false; // revoked while the member query is in flight
    releaseMembers([CREATOR.openId]);
    await expect(decisionP).resolves.toEqual({ allowed: false, reason: 'target_talk_forbidden' });
  });

  it('rechecks a live talker-policy getter after the membership wait', async () => {
    let policyEnabled = true;
    let releaseMembers: (members: readonly string[]) => void = () => {};
    const members = new Promise<readonly string[]>(resolve => { releaseMembers = resolve; });
    const decisionP = authorizeScheduleTaskManagement({
      appId: APP, task: task({ ownerAccess: 'talk' }), senderOpenId: CREATOR.openId, senderUnionId: CREATOR.unionId,
      deps: deps({
        talkerPolicyEnabled: () => policyEnabled,
        listChatMemberOpenIds: () => members,
      }),
    });
    policyEnabled = false; // switched off during the wait
    releaseMembers([CREATOR.openId]);
    await expect(decisionP).resolves.toEqual({ allowed: false, reason: 'talker_policy_disabled' });
  });
});
