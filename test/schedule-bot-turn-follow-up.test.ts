import { describe, expect, it } from 'vitest';
import {
  assertScheduleBotTurnFollowUpGrantActive,
  isBotAuthoredTurnCaller,
  matchingScheduleBotTurnFollowUpGrant,
  scheduleBotTurnFollowUpGrantId,
  validateScheduleBotTurnFollowUp,
} from '../src/core/schedule-bot-turn-follow-up.js';
import { assertScheduleBotGrantActive } from '../src/core/schedule-bot-grant.js';
import { authorizeDelegatedScheduleRun, authorizeScheduleSelfManage } from '../src/core/schedule-delegated-runtime.js';
import type { ScheduleDelegationGlobalConfig } from '../src/global-config.js';
import type { ScheduleAuthorityRecord } from '../src/services/schedule-authority-store.js';
import type { ParsedSchedule, TrustedCaller } from '../src/types.js';

const grant = { id: 'workers', appIds: ['cli_worker'], controllerUnionId: 'on_admin' };
const policy: ScheduleDelegationGlobalConfig = {
  botTurnFollowUpGrants: [grant],
  botTurnFollowUpMaxDelayMinutes: 24 * 60,
  botTurnFollowUpMaxTasksPerTurn: 1,
};
const NOW = Date.parse('2026-12-15T08:00:00.000Z');
const once = (minutes: number): ParsedSchedule => ({
  kind: 'once', runAt: new Date(NOW + minutes * 60_000).toISOString(), display: 'once',
});
const request = (patch: Record<string, unknown> = {}) => ({
  larkAppId: 'cli_worker', chatId: 'oc_task', workingDir: '/work/task',
  executionPosition: 'top-level' as const, ...patch,
});
const decide = (patch: Record<string, unknown> = {}, opts: {
  policy?: ScheduleDelegationGlobalConfig; parsed?: ParsedSchedule; rootMessageId?: string;
} = {}) => validateScheduleBotTurnFollowUp({
  policy: 'policy' in opts ? opts.policy : policy,
  task: request(patch) as any,
  parsed: opts.parsed ?? once(120),
  larkAppId: 'cli_worker', chatId: 'oc_task', rootMessageId: opts.rootMessageId,
  workingDir: '/work/task', nowMs: NOW,
});

describe('bot-turn follow-up grant matching', () => {
  it('applies to exactly one listed bot and nothing else', () => {
    expect(matchingScheduleBotTurnFollowUpGrant(policy, 'cli_worker')).toEqual(grant);
    expect(matchingScheduleBotTurnFollowUpGrant(policy, 'cli_other')).toBeUndefined();
    expect(matchingScheduleBotTurnFollowUpGrant(undefined, 'cli_worker')).toBeUndefined();
    expect(matchingScheduleBotTurnFollowUpGrant({}, 'cli_worker')).toBeUndefined();
  });

  it('fails closed when two grants name the same bot (who is accountable is ambiguous)', () => {
    expect(matchingScheduleBotTurnFollowUpGrant({ ...policy,
      botTurnFollowUpGrants: [grant, { ...grant, id: 'other', controllerUnionId: 'on_other' }] },
    'cli_worker')).toBeUndefined();
  });

  it('is stopped by the delegated-run emergency switch', () => {
    expect(matchingScheduleBotTurnFollowUpGrant({ ...policy, runEnabled: false }, 'cli_worker')).toBeUndefined();
  });
});

describe('which turns may use a bot-turn follow-up grant', () => {
  const bot: TrustedCaller = { senderType: 'bot', requestLarkAppId: 'cli_worker', requestUserOpenId: 'ou_peer_bot' };
  it('accepts a live turn opened by an authenticated bot message in this app', () => {
    expect(isBotAuthoredTurnCaller(bot, 'cli_worker')).toBe(true);
  });
  it.each([
    ['no caller', undefined],
    ['a person', { ...bot, senderType: 'user' }],
    ['an unknown sender type', { requestLarkAppId: 'cli_worker', requestUserOpenId: 'ou_peer_bot' }],
    ['a scheduled turn', { ...bot, source: 'schedule_creator', taskId: 'a1b2c3d4' }],
    ['a failed-turn recovery', { ...bot, source: 'failed_turn_recovery' }],
    ['a listener observation', { ...bot, observedByListener: true }],
    ['another app\'s view of the sender', { ...bot, requestLarkAppId: 'cli_other' }],
  ] as const)('refuses %s', (_label, caller) => {
    expect(isBotAuthoredTurnCaller(caller as TrustedCaller | undefined, 'cli_worker')).toBe(false);
  });
});

describe('bot-turn follow-up scope', () => {
  it('admits a future one-shot at the chat top level or in the current topic', () => {
    expect(decide()).toMatchObject({ ok: true, value: { grant, maxTasksPerTurn: 1 } });
    expect(decide({ executionPosition: 'topic', rootMessageId: 'om_topic' }, { rootMessageId: 'om_topic' }))
      .toMatchObject({ ok: true });
  });

  // The current turn sits in topic om_topic unless a row says otherwise.
  it.each([
    ['another chat', { chatId: 'oc_elsewhere' }, 'om_topic'],
    ['another bot', { larkAppId: 'cli_other' }, 'om_topic'],
    ['another topic', { executionPosition: 'topic', rootMessageId: 'om_other' }, 'om_topic'],
    ['a topic when the turn has none', { executionPosition: 'topic', rootMessageId: 'om_topic' }, undefined],
    ['a root on a top-level task', { rootMessageId: 'om_topic' }, 'om_topic'],
    ['a new topic', { executionPosition: 'new-topic' }, 'om_topic'],
    ['a subdirectory', { workingDir: '/work/task/sub' }, 'om_topic'],
    ['local delivery', { deliver: 'local' }, 'om_topic'],
    ['personal delivery', { resultDelivery: { users: ['ou_someone'], chats: [] } }, 'om_topic'],
    ['follow-active', { followActive: true }, 'om_topic'],
    ['a topic title', { topicTitle: 'x' }, 'om_topic'],
    ['a work calendar', { calendar: 'cn' }, 'om_topic'],
    ['a calendar day type', { calendarDayType: 'workday' }, 'om_topic'],
    ['until-done', { untilDone: { deadline: '2026-12-16T00:00:00.000Z' } }, 'om_topic'],
    ['notifications', { notify: ['failing'] }, 'om_topic'],
  ] as const)('refuses %s', (_label, patch, rootMessageId) => {
    expect(decide(patch, { rootMessageId })).toEqual({ ok: false, error: 'schedule_bot_turn_follow_up_scope_invalid' });
  });

  it('requires a session working directory to compare against', () => {
    expect(validateScheduleBotTurnFollowUp({ policy, task: request({ workingDir: '' }) as any, parsed: once(60),
      larkAppId: 'cli_worker', chatId: 'oc_task', rootMessageId: undefined, workingDir: '', nowMs: NOW }))
      .toEqual({ ok: false, error: 'schedule_bot_turn_follow_up_scope_invalid' });
  });

  it('only accepts a single future run inside the host horizon', () => {
    expect(decide({}, { parsed: { kind: 'interval', minutes: 30, display: 'every 30m' } }))
      .toEqual({ ok: false, error: 'schedule_bot_turn_follow_up_requires_once' });
    expect(decide({}, { parsed: { kind: 'cron', expr: '0 9 * * *', display: 'daily' } }))
      .toEqual({ ok: false, error: 'schedule_bot_turn_follow_up_requires_once' });
    expect(decide({}, { parsed: once(0) })).toEqual({ ok: false, error: 'schedule_bot_turn_follow_up_in_past' });
    expect(decide({}, { parsed: once(24 * 60) })).toMatchObject({ ok: true });
    expect(decide({}, { parsed: once(24 * 60 + 1) }))
      .toEqual({ ok: false, error: 'schedule_bot_turn_follow_up_horizon_exceeded' });
    expect(decide({}, { parsed: once(3 * 24 * 60), policy: { ...policy, botTurnFollowUpMaxDelayMinutes: 7 * 24 * 60 } }))
      .toMatchObject({ ok: true });
  });

  it('grants nothing without a matching grant or normalized limits', () => {
    expect(decide({}, { policy: undefined })).toEqual({ ok: false, error: 'schedule_bot_turn_follow_up_disabled' });
    expect(decide({}, { policy: { ...policy, botTurnFollowUpGrants: [] } }))
      .toEqual({ ok: false, error: 'schedule_bot_turn_follow_up_disabled' });
    expect(decide({}, { policy: { botTurnFollowUpGrants: [grant] } }))
      .toEqual({ ok: false, error: 'schedule_bot_turn_follow_up_disabled' });
  });
});

describe('bot-turn follow-up runs', () => {
  const record = (patch: Partial<ScheduleAuthorityRecord> = {}): ScheduleAuthorityRecord => ({
    kind: 'delegated', state: 'active', selfManage: false, runScopes: [],
    controlOpenId: 'ou_admin_worker', controlUnionId: 'on_admin', credentialOpenId: 'ou_admin_worker',
    grantId: scheduleBotTurnFollowUpGrantId('workers', 'worker-session', 'om_report'),
    task: { id: 'f0f0f0f0', larkAppId: 'cli_worker', chatId: 'oc_task' } as any,
    ...patch,
  });
  const deps = (current: ScheduleDelegationGlobalConfig | undefined = policy) => ({
    runEnabled: true, hostRunScopes: [], triggerUserAuth: { enabled: true, tools: ['lark-cli', 'bytedcli'] as const },
    adminOpenIds: ['ou_admin_worker'], resolveTargetOpenId: async () => 'ou_admin_worker',
    listChatMemberOpenIds: async () => ['ou_admin_worker'],
    validateBotGrant: (r: ScheduleAuthorityRecord) => assertScheduleBotGrantActive(r, current),
  });

  it('runs anonymously while the same grant still covers the bot', async () => {
    const r = record();
    const run = await authorizeDelegatedScheduleRun(r.task, r, deps());
    expect(run).toMatchObject({ targetOpenId: 'ou_admin_worker', usesControllerToolActor: false });
    expect(run.task.ownerOpenId).toBeUndefined();
  });

  it.each([
    ['the grant is removed', { ...policy, botTurnFollowUpGrants: [] }],
    ['the grant is renamed', { ...policy, botTurnFollowUpGrants: [{ ...grant, id: 'renamed' }] }],
    ['the controller changes', { ...policy, botTurnFollowUpGrants: [{ ...grant, controllerUnionId: 'on_other' }] }],
    ['the bot leaves the grant', { ...policy, botTurnFollowUpGrants: [{ ...grant, appIds: ['cli_other'] }] }],
  ])('stops running when %s', async (_label, current) => {
    const r = record();
    await expect(authorizeDelegatedScheduleRun(r.task, r, deps(current))).rejects.toThrow('revoked');
  });

  it('refuses a record that gained run scopes or self-management', () => {
    expect(() => assertScheduleBotTurnFollowUpGrantActive(record({ runScopes: ['bytedcli'] }), policy)).toThrow('revoked');
    expect(() => assertScheduleBotTurnFollowUpGrantActive(record({ selfManage: true }), policy)).toThrow('revoked');
  });

  it('does not run on its stored controller alone when no grant validator is wired', async () => {
    const r = record();
    await expect(authorizeDelegatedScheduleRun(r.task, r, { ...deps(), validateBotGrant: undefined }))
      .rejects.toThrow('validator unavailable');
  });

  it('keeps the controller revalidation: a former administrator stops the run', async () => {
    const r = record();
    await expect(authorizeDelegatedScheduleRun(r.task, r, { ...deps(), adminOpenIds: [] }))
      .rejects.toThrow('no longer an allowed bot operator');
  });

  it('cannot manage itself, even with host self-management on', async () => {
    await expect(authorizeScheduleSelfManage(record(), { ...deps(), selfManageEnabled: true, targetChatId: 'oc_task' }))
      .rejects.toThrow('self-management is not allowed');
  });
});
