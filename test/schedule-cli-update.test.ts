import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { seedPersistedSessionRows, readPersistedSessionRows } from './helpers/session-store-disk.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import type { ManagedOriginAttestation } from '../src/core/managed-origin-attestation.js';
import { readScheduleUpdate } from '../src/cli/schedule-update.js';
import { app, sid, describeBatched, setupScheduleCliUpdateTests, type Fixture } from './helpers/schedule-cli-update-fixture.js';

const { withFixture, managed, hostDaemon } = setupScheduleCliUpdateTests();

describeBatched('schedule CLI prompt updates', 2, it => {
  it.each([
    ['add', 'schedule_working_dir_forbidden', '当前工作目录'],
    ['add', 'schedule_direct_task_limit', '已达上限'],
    ['update', 'schedule_mutation_scope_forbidden', '本会话所在群'],
    ['update', 'schedule_working_dir_forbidden', '当前工作目录'],
  ] as const)('turns a sandbox %s refusal %s into actionable text', (action, code, text) => withFixture(async f => {
    await managed(f, undefined, 'om_live', undefined, code);
    const result = action === 'add'
      ? await f.run(['add', '0 12 * * *', 'new task', '--id', '11223344'])
      : await f.run(['update', f.task.id, '--prompt', 'changed']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain(text);
    expect(result.output).not.toContain(code);
  }));

  // A bot-authored turn always fails the CLI's direct-human creator probe; the
  // owning daemon's verdict for that turn is the one the agent must read.
  it.each([
    ['schedule_delegation_disabled', 'botTurnFollowUpGrants'],
    ['schedule_delegation_missing', 'schedule:create 委托'],
    ['schedule_bot_turn_follow_up_requires_once', '一次性跟进'],
  ] as const)('shows the daemon refusal %s for a bot turn instead of the creator probe error', (code, text) => withFixture(async f => {
    await managed(f, proof => { proof.scheduleCreator = { ok: false, error: 'caller_not_allowed' }; },
      'om_live', undefined, code);
    const result = await f.run(['add', '2h', 'check the approval', '--id', '11223344']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain(text);
    expect(result.output).not.toContain('current turn caller is not an allowed bot operator');
    expect(f.read()['11223344']).toBeUndefined();
  }));

  it.each([
    ['spaced', ['--run-as', 'ou_victim']],
    ['equals', ['--run-as=ou_victim']],
  ])('refuses %s --run-as inside a session before reaching the delegated add route', (_label, flag) => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', observed);
    const result = await f.run(['add', '0 12 * * *', 'new task', ...flag, '--id', '11223344']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('只能在宿主终端');
    expect(f.read()['11223344']).toBeUndefined();
    // Session detection may hit the attestation endpoint, but the task body
    // must never reach SCHEDULE_DELEGATED_ADD_ROUTE.
    expect(observed.some(request => 'task' in request)).toBe(false);
  }));

  it.each([
    ['spaced', ['--run-as', 'ou_runner'], 'ou_runner'],
    ['equals', ['--run-as=ou_runner'], 'ou_runner'],
  ])('sends the host-terminal %s --run-as to the delegated add route', (_label, flag, expected) => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await hostDaemon(f, observed);
    const result = await f.run(['add', '0 12 * * *', 'new task', '--chat-id', 'oc_chat', ...flag, '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    expect(observed).toHaveLength(1);
    expect((observed[0].task as Record<string, unknown>).runAs).toBe(expected);
  }));

  it('omits runAs entirely when the host terminal names nobody', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await hostDaemon(f, observed);
    expect((await f.run(['add', '0 12 * * *', 'new task', '--chat-id', 'oc_chat', '--id', '11223344'])).code).toBe(0);
    expect(observed[0].task as Record<string, unknown>).not.toHaveProperty('runAs');
  }));

  it.each(['--topic', '--follow-active'])('binds %s to the current topic in a reused chat session', flag => withFixture(async f => {
    await managed(f);
    const rows = readPersistedSessionRows(f.dataDir, app);
    rows[sid] = { ...rows[sid], scope: 'chat', rootMessageId: 'om_unrelated_first_message',
      replyTargets: { om_live: { rootMessageId: 'om_current_topic', updatedAt: new Date().toISOString() } },
      currentReplyTarget: { turnId: 'om_queued', rootMessageId: 'om_queued_topic', updatedAt: new Date().toISOString() },
    };
    seedPersistedSessionRows(f.dataDir, app, rows);
    const result = await f.run(['add', '0 12 * * *', 'new task', flag, '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    expect(f.read()['11223344']).toMatchObject({ executionPosition: 'topic', rootMessageId: 'om_current_topic' });
  }));

  it('does not serialize an implicit workday calendar selector for a plain topic task', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', observed);
    const result = await f.run(['add', '2m', 'one-shot child', '--topic', '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    const request = observed.find(item => 'task' in item);
    expect(request).toBeDefined();
    expect(request!.task as Record<string, unknown>).not.toHaveProperty('calendar');
    expect(request!.task as Record<string, unknown>).not.toHaveProperty('calendarDayType');

    const explicit = await f.run(['add', '2m', 'explicit day type', '--topic', '--id', '11223345',
      '--calendar-day-type', 'restday']);
    expect(explicit.code, explicit.output).toBe(0);
    const explicitRequest = observed.filter(item => 'task' in item)[1];
    expect(explicitRequest.task as Record<string, unknown>).not.toHaveProperty('calendar');
    expect(explicitRequest.task as Record<string, unknown>).toHaveProperty('calendarDayType', 'restday');
  }));

  it.each(['missing', 'plain'])('refuses implicit --topic when the exact chat turn is %s', mode => withFixture(async f => {
    await managed(f);
    const rows = readPersistedSessionRows(f.dataDir, app);
    rows[sid] = { ...rows[sid], scope: 'chat', rootMessageId: 'om_unrelated_first_message',
      replyTargets: mode === 'plain' ? { om_live: { updatedAt: new Date().toISOString() } } : {},
      currentReplyTarget: { turnId: 'om_other', rootMessageId: 'om_other_topic', updatedAt: new Date().toISOString() },
    };
    seedPersistedSessionRows(f.dataDir, app, rows);
    const result = await f.run(['add', '0 12 * * *', 'new task', '--topic', '--id', '11223344']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('话题下执行需要');
    expect(f.read()['11223344']).toBeUndefined();
    const explicit = await f.run(['add', '0 12 * * *', 'new task', '--topic', '--root-msg-id', 'om_explicit', '--id', '11223344']);
    expect(explicit.code, explicit.output).toBe(0);
    expect(f.read()['11223344'].rootMessageId).toBe('om_explicit');
  }));

  it('keeps the bound root for an ordinary thread session', () => withFixture(async f => {
    await managed(f);
    const result = await f.run(['add', '0 12 * * *', 'new task', '--topic', '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    expect(f.read()['11223344'].rootMessageId).toBe('om_root');
  }));

  it('documents both update inputs without requiring a configured bot', () => withFixture(async f => {
    const result = await f.run(['update', '--help']);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('--prompt TEXT | --prompt-file FILE');
  }));
  it('fails explicitly instead of mutating JSON when the daemon route is unavailable', () => withFixture(async f => {
    const prompt = '新的完整提示词\n第二行\n';
    const file = join(f.root, 'prompt.md'); writeFileSync(file, prompt);
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run(['update', f.task.id, '--prompt-file', file]);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('daemon 不在线');
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));
  it('rejects missing, empty, conflicting and unknown input without touching the old task', () => withFixture(async f => {
    const before = readFileSync(f.path, 'utf8');
    const invalidCases = [
      ['update', f.task.id, '--prompt-file', join(f.root, 'missing')],
      ['update', f.task.id, '--prompt', '  '],
      ['update', f.task.id, '--prompt', 'new', '--prompt-file', 'file'],
      ['update', f.task.id, '--prompt', 'new', '--typo', 'x'],
      ['update', 'deadbeef', '--prompt', 'new'],
    ];
    const results: Array<{ code: number | null; output: string }> = [];
    for (let i = 0; i < invalidCases.length; i += 2) {
      results.push(...await Promise.all(invalidCases.slice(i, i + 2).map(args => f.run(args))));
    }
    for (const result of results) {
      expect(result.code, result.output).not.toBe(0);
      expect(readFileSync(f.path, 'utf8')).toBe(before);
    }
    expect(f.read()).toEqual({ [f.task.id]: f.task });
  }));
  it('supports literal prompt values and rejects duplicate flags', () => {
    expect(readScheduleUpdate(['id', '--prompt=--literal\nbody']).prompt).toBe('--literal\nbody');
    expect(() => readScheduleUpdate(['id', '--prompt', 'a', '--prompt', 'b'])).toThrow('duplicate');
  });
  it('parses --silent and --no-silent as the only boolean switches', () => {
    expect(readScheduleUpdate(['id', '--silent'])).toEqual({ silent: true });
    expect(readScheduleUpdate(['id', '--no-silent'])).toEqual({ silent: false });
    expect(readScheduleUpdate(['id', '--silent', '--prompt', 'p'])).toEqual({ silent: true, prompt: 'p' });
    expect(() => readScheduleUpdate(['id', '--silent', '--no-silent'])).toThrow('只能二选一');
    expect(() => readScheduleUpdate(['id', '--silent', '--silent'])).toThrow('duplicate');
    expect(() => readScheduleUpdate(['id', '--silent=true'])).toThrow('不接受取值');
    expect(() => readScheduleUpdate(['id'])).toThrow('没有要修改的字段');
  });
  it('sends silent on the wire and prints the receipt state', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', observed);
    const on = await f.run(['update', f.task.id, '--silent']);
    expect(on.code, on.output).toBe(0);
    expect(observed.filter(r => r.action === 'update').at(-1)?.silent).toBe(true);
    expect(on.output).toContain('静默执行: 已开启');

    const off = await f.run(['update', f.task.id, '--no-silent']);
    expect(off.code, off.output).toBe(0);
    expect(observed.filter(r => r.action === 'update').at(-1)?.silent).toBe(false);
    expect(off.output).toContain('静默执行: 已关闭');
    expect(f.read()[f.task.id].silent).toBeUndefined();
  }));
  it('refuses to confirm a silent change against a daemon whose receipt predates silent', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', observed, undefined, true);
    const onlySilent = await f.run(['update', f.task.id, '--silent']);
    expect(onlySilent.code, onlySilent.output).toBe(1);
    expect(observed.filter(r => r.action === 'update').at(-1)?.silent).toBe(true);
    expect(onlySilent.output).toContain('版本过旧');
    expect(onlySilent.output).toContain('未修改静默设置');
    expect(onlySilent.output).not.toContain('静默执行: 已开启');

    const combined = await f.run(['update', f.task.id, '--prompt', 'new prompt', '--silent']);
    expect(combined.code, combined.output).toBe(1);
    expect(combined.output).toMatch(/未修改静默设置（其余字段已更新）/);
  }));
  it('creates and updates from an ownerless managed session with no bots.json', () => withFixture(async f => {
    const calls = await managed(f);
    const add = await f.run(['add', '0 12 * * *', 'new task', '--new-topic', '--id', '11223344']);
    expect(add.code, add.output).toBe(0);
    expect(f.read()['11223344']).toMatchObject({ ownerOpenId: 'ou_owner', ownerUnionId: 'on_owner' });
    const update = await f.run(['update', f.task.id, '--prompt', 'new prompt']);
    expect(update.code, update.output).toBe(0);
    expect(f.read()[f.task.id]).toEqual({ ...f.task, prompt: 'new prompt' });
    expect(calls()).toBe(4);
    expect(readPersistedSessionRows(f.dataDir, app)[sid].ownerOpenId).toBeUndefined();
  }));
  it('runs an existing protected task with same-app open-id admission and no creator union id', () => withFixture(async f => {
    await managed(f, proof => { proof.scheduleCreator = { ok: false, error: 'caller_union_id_unresolved' }; });
    writeFileSync(f.path, JSON.stringify({ [f.task.id]: { ...f.task, enabled: true, preconditionRef: 'host-owned' } }));
    const result = await f.run(['run', f.task.id]);
    expect(result.code, result.output).toBe(0);
    expect(f.read()[f.task.id]).toMatchObject({ manualRunRequested: true, preconditionRef: 'host-owned' });
    expect(readPersistedSessionRows(f.dataDir, app)[sid].ownerOpenId).toBeUndefined();
    const create = await f.run(['add', '0 12 * * *', 'new task', '--id', '11223344']);
    expect(create.code, create.output).not.toBe(0);
    expect(create.output).toContain('cannot resolve the current turn caller union_id');
    expect(f.read()['11223344']).toBeUndefined();
  }));
  it('lets the worker-owned Remote Runner relay reach daemon authorization without a CLI pid marker', () => withFixture(async f => {
    const calls = await managed(f);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
    });
    const before = Object.keys(f.read());
    const result = await f.run([
      'add', '--schedule=10m', '--prompt=remote reminder', '--topic',
      '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('已创建定时任务');
    const added = Object.keys(f.read()).filter(id => !before.includes(id));
    expect(added).toHaveLength(1);
    expect(f.read()[added[0]]).toMatchObject({
      prompt: 'remote reminder',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      executionPosition: 'topic',
    });
    expect(calls()).toBe(1);
  }));
  it('rejects legacy positional schedule input from a Remote Runner relay', () => withFixture(async f => {
    const requests: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', requests);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
    });
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run([
      'add', '10m', 'legacy positional prompt', '--topic',
      '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('requires structured schedule/prompt values');
    expect(requests).toHaveLength(0);
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));
  it('forwards only a host-relayed Remote Runner controller to daemon authorization', () => withFixture(async f => {
    const requests: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', requests);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
      BOTMUX_REMOTE_RUNNER_CONTROLLER_OPEN_ID: 'ou_developer',
    });
    const result = await f.run([
      'add', '--schedule=10m', '--prompt=remote reminder', '--topic',
      '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).toBe(0);
    expect(requests).toContainEqual(expect.objectContaining({
      remoteRunnerSessionTool: true,
      remoteRunnerControllerOpenId: 'ou_developer',
    }));
  }));
  it('forwards the frozen Remote Runner controller on a structured mutation', () => withFixture(async f => {
    const requests: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', requests);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
      BOTMUX_REMOTE_RUNNER_CONTROLLER_OPEN_ID: 'ou_developer',
    });
    const result = await f.run([
      'remove', f.task.id, '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).toBe(0);
    expect(requests).toContainEqual(expect.objectContaining({
      action: 'remove',
      id: f.task.id,
      remoteRunnerSessionTool: true,
      remoteRunnerControllerOpenId: 'ou_developer',
    }));
    expect(f.read()[f.task.id]).toBeUndefined();
  }));
  it('rejects an invalid Remote Runner controller before contacting the daemon', () => withFixture(async f => {
    const requests: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', requests);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
      BOTMUX_REMOTE_RUNNER_CONTROLLER_OPEN_ID: 'bad value',
    });
    const result = await f.run([
      'add', '--schedule=10m', '--prompt=remote reminder', '--topic',
      '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('controller identity is invalid');
    expect(requests).toHaveLength(0);
  }));
  it('keeps Remote Runner values opaque and preserves the frozen session scope', () => withFixture(async f => {
    await managed(f);
    delete f.env.BOTMUX_ORIGIN_CHANNEL_ID;
    delete f.env.BOTMUX_READ_ISOLATION;
    Object.assign(f.env, {
      BOTMUX_HOST_RELAY_AUTHORIZED: '1',
      BOTMUX_SESSION_ID: sid,
      BOTMUX_TURN_ID: 'om_live',
    });
    const before = Object.keys(f.read());
    const result = await f.run([
      'add', '--schedule=10m', '--prompt=--workdir=/tmp/evil',
      '--name=--chat-id=oc_other_group', '--topic',
      '--remote-runner-session-tool',
    ]);
    expect(result.code, result.output).toBe(0);
    const added = Object.keys(f.read()).filter(id => !before.includes(id));
    expect(added).toHaveLength(1);
    expect(f.read()[added[0]]).toMatchObject({
      prompt: '--workdir=/tmp/evil',
      name: '--chat-id=oc_other_group',
      workingDir: f.root,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      executionPosition: 'topic',
    });
  }));
  it('rejects the hidden Remote Runner schedule flag without host relay authority', () => withFixture(async f => {
    const result = await f.run(['list', '--remote-runner-session-tool']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('requires the owning worker');
  }));
  it.each(['BOTMUX_SESSION_ID', 'BOTMUX_TURN_ID'] as const)(
    'rejects Remote Runner relay authority without frozen %s', missing => withFixture(async f => {
      Object.assign(f.env, {
        BOTMUX_HOST_RELAY_AUTHORIZED: '1',
        BOTMUX_SESSION_ID: sid,
        BOTMUX_TURN_ID: 'om_live',
      });
      delete f.env[missing];
      const result = await f.run(['list', '--remote-runner-session-tool']);
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain('missing its frozen session/turn');
    }),
  );
  it('keeps the original creator-auth error when delegated add returns non-OK', () => withFixture(async f => {
    await managed(f, proof => { proof.scheduleCreator = { ok: false, error: 'caller_not_allowed' }; });
    const result = await f.run(['add', '0 12 * * *', 'new task', '--id', '11223344']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('not an allowed bot operator');
    expect(result.output).not.toContain('unauthorized');
    expect(f.read()['11223344']).toBeUndefined();
  }));
  it('surfaces a structured child refusal even when the creator probe has no human actor', () => withFixture(async f => {
    await managed(f, proof => { proof.scheduleCreator = { ok: false, error: 'caller_not_allowed' }; },
      'schedule:aabbccdd:12345678-1234-1234-1234-123456789abc', undefined,
      'schedule_child_one_shot_descendant_denied');
    const result = await f.run(['add', '2m', 'grandchild', '--topic', '--id', '11223344']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('一次性子任务不能继续创建孙任务');
    expect(result.output).not.toContain('not an allowed bot operator');
    expect(f.read()['11223344']).toBeUndefined();
  }));
  it('lets a scheduled turn remove itself through the daemon without human creator auth', () => withFixture(async f => {
    const scheduledTurnId = `schedule:${f.task.id}:12345678-1234-1234-1234-123456789abc`;
    await managed(f, undefined, scheduledTurnId);
    const result = await f.run(['remove', 'self']);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('已删除任务 self');
    expect(f.read()[f.task.id]).toBeUndefined();
  }));
  it('uses the daemon proof when host ancestry is visible but bots.json is unavailable', () => withFixture(async f => {
    const calls = await managed(f);
    const markers = join(f.dataDir, '.botmux-cli-pids'); mkdirSync(markers, { recursive: true });
    writeFileSync(join(markers, String(process.pid)), JSON.stringify({
      sessionId: sid, turnId: 'om_live', procStart: readProcessStartIdentity(process.pid),
    }));
    const result = await f.run(['update', f.task.id, '--prompt', 'host-visible ancestry']);
    expect(result.code, result.output).toBe(0);
    expect(calls()).toBe(2);
    expect(f.read()[f.task.id].prompt).toBe('host-visible ancestry');
  }));
  it.each(['denied', 'old-daemon', 'turn-rotated', 'permission-revoked', 'cross-bot'] as const)(
    'preserves the old task when authorization is %s', mode => withFixture(async f => {
      await managed(f, (proof, index) => {
        if (mode === 'denied' || (mode === 'permission-revoked' && index > 1)) {
          proof.scheduleCreator = { ok: false, error: 'caller_not_allowed' };
          proof.scheduleOperator = { ok: false, error: 'caller_not_allowed' };
        }
        if (mode === 'old-daemon') delete proof.scheduleOperator;
        if (mode === 'turn-rotated' && index > 1) proof.turnId = 'om_next';
        if (mode === 'cross-bot') proof.larkAppId = 'cli_other';
      });
      const before = readFileSync(f.path, 'utf8');
      const result = await f.run(['update', f.task.id, '--prompt', 'new']);
      expect(result.code, result.output).not.toBe(0);
      const errors = { denied: 'not an allowed bot operator', 'old-daemon': 'upgrade the owning daemon',
        'turn-rotated': 'provenance changed before write', 'permission-revoked': 'not an allowed bot operator',
        'cross-bot': 'bot does not match the session' };
      expect(result.output).toContain(errors[mode]);
      expect(readFileSync(f.path, 'utf8')).toBe(before);
    }));
  it('never treats a bots-invite-scoped cross-chat grant as schedule authority', () => withFixture(async f => {
    await managed(f, proof => {
      delete proof.callerOpenId;
      delete proof.scheduleCreator;
      delete proof.scheduleOperator;
      proof.botsInviteCrossChat = {
        callerOpenId: 'ou_crosschat',
        crossChatOrigin: {
          sourceChatId: 'oc_chat', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed_root',
        },
        operator: { ok: true },
      };
    });
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run(['update', f.task.id, '--prompt', 'must not be written']);
    expect(result.code, result.output).not.toBe(0);
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));
});

describeBatched('schedule CLI pause/remove admission', 2, it => {
  // A bot turn cannot prove a current human operator, yet it may be cleaning
  // up a bot-policy task in that task's original topic. Only the owning daemon
  // can tell, so pause/remove must reach it instead of stopping at the CLI's
  // human-operator check; other management actions still stop there.
  it('leaves pause and remove from a turn without a human operator to the daemon', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, proof => { proof.scheduleOperator = { ok: false, error: 'caller_not_allowed' }; }, 'om_live', observed);
    await f.run(['pause', f.task.id]);
    await f.run(['remove', f.task.id]);
    const resumed = await f.run(['resume', f.task.id]);
    expect(resumed.code, resumed.output).not.toBe(0);
    expect(observed.filter(request => typeof request.action === 'string').map(request => request.action))
      .toEqual(['pause', 'remove']);
  }), 60_000);
});

const rootIgnoresWritePermissionBits = process.geteuid?.() === 0;

describeBatched('schedule CLI in an assistant-mode sandbox', 2, it => {
  /** Assistant mode denies the confined CLI the per-bot session store; the
   *  only source of the session's location is the daemon's attestation proof. */
  async function assistantSession(
    f: Fixture,
    observed: Array<Record<string, unknown>>,
    customize?: (proof: ManagedOriginAttestation) => void,
  ) {
    await managed(f, proof => {
      proof.session = { status: 'active', chatId: 'oc_chat', rootMessageId: 'om_root', scope: 'thread',
        chatType: 'group', workingDir: f.root, ownerOpenId: 'ou_owner', ownerUnionId: 'on_owner' };
      customize?.(proof);
    }, 'om_live', observed);
    rmSync(join(f.dataDir, 'session-stores'), { recursive: true, force: true });
  }

  it('creates a task in the current topic from the proof alone', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed);
    const result = await f.run(['add', '1m', 'remind me', '--topic', '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    const request = observed.find(item => 'task' in item)!;
    expect(request.sessionId).toBe(sid);
    expect(request.task).toMatchObject({ chatId: 'oc_chat', rootMessageId: 'om_root', executionPosition: 'topic' });
    expect(f.read()['11223344']).toMatchObject({ chatId: 'oc_chat', rootMessageId: 'om_root' });
  }));

  it('creates a task in a bot-delegated turn that has no human caller', () => withFixture(async f => {
    // The proof carries no callerOpenId, so only the confined session lookup
    // can locate the session; this pins that fallback against removal.
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed, proof => { delete proof.callerOpenId; });
    const result = await f.run(['add', '1m', 'remind me', '--topic', '--id', '11223344']);
    expect(result.code, result.output).toBe(0);
    const request = observed.find(item => 'task' in item)!;
    expect(request.sessionId).toBe(sid);
    expect(request.task).toMatchObject({ chatId: 'oc_chat', rootMessageId: 'om_root', executionPosition: 'topic' });
  }));

  it.skipIf(rootIgnoresWritePermissionBits)('reports an unreadable task store instead of listing no tasks', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed);
    writeFileSync(f.path, JSON.stringify({ [f.task.id]: { ...f.task, enabled: true } }));
    chmodSync(f.path, 0o000);
    try {
      const unreadable = await f.run(['list']);
      expect(unreadable.code).toBe(1);
      expect(unreadable.output).toContain('读不到定时任务列表');
      expect(unreadable.output).not.toContain('暂无定时任务');
    } finally { chmodSync(f.path, 0o600); }
    writeFileSync(f.path, '{not json');
    const corrupt = await f.run(['list']);
    expect(corrupt.code).toBe(1);
    expect(corrupt.output).not.toContain('暂无定时任务');
    rmSync(f.path);
    const missing = await f.run(['list']);
    expect(missing.code, missing.output).toBe(0);
    expect(missing.output).toContain('暂无定时任务');
  }));

  it('manages an existing task through the same proof-located session', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed);
    writeFileSync(f.path, JSON.stringify({ [f.task.id]: { ...f.task, enabled: true } }));
    const result = await f.run(['pause', f.task.id]);
    expect(result.code, result.output).toBe(0);
    expect(observed.find(item => item.action === 'pause')?.sessionId).toBe(sid);
    expect(f.read()[f.task.id]).toMatchObject({ enabled: false, disabledReason: 'manual' });
  }));

  it('updates a task, which needs the caller proven from the same proof', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed);
    const result = await f.run(['update', f.task.id, '--prompt', 'from the assistant']);
    expect(result.code, result.output).toBe(0);
    expect(f.read()[f.task.id].prompt).toBe('from the assistant');
  }));

  it('shows the daemon refusal instead of a missing chat-id, and never retries as a host task', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    // An old daemon: a valid proof without the session location.
    await assistantSession(f, observed, proof => { delete proof.session; });
    const implicit = await f.run(['add', '1m', 'remind me', '--id', '11223344']);
    expect(implicit.code, implicit.output).not.toBe(0);
    expect(implicit.output).toContain('authenticated schedule session is no longer active');
    expect(implicit.output).not.toContain('无法推断 chat-id');
    const explicit = await f.run(['add', '1m', 'remind me', '--chat-id', 'oc_chat', '--id', '11223344']);
    expect(explicit.code, explicit.output).not.toBe(0);
    expect(explicit.output).toContain('authenticated schedule session is no longer active');
    expect(observed.some(item => 'task' in item)).toBe(false);
    expect(f.read()['11223344']).toBeUndefined();
  }));

  it('ignores a proof location for a session that is no longer active', () => withFixture(async f => {
    const observed: Array<Record<string, unknown>> = [];
    await assistantSession(f, observed, proof => { proof.session!.status = 'closed'; });
    const result = await f.run(['add', '1m', 'remind me', '--id', '11223344']);
    expect(result.code, result.output).not.toBe(0);
    expect(observed.some(item => 'task' in item)).toBe(false);
  }));
});
