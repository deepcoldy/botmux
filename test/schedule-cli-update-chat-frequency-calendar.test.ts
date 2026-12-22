import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { app, sid, describeBatched, setupScheduleCliUpdateTests, type Fixture } from './helpers/schedule-cli-update-fixture.js';

const { withFixture, managed, hostDaemon } = setupScheduleCliUpdateTests();

// #5259: a normal group chat-scope session freezes its FIRST sender as owner.
// A non-admin member A may open that session, while the bot administrator B
// (resolved allowedUsers) is the real caller of later turns and must be able to
// manage schedules there. The CLI preflight must mirror the daemon route's
// operator-first rule instead of locking every later caller to the frozen owner.
describeBatched('schedule chat-scope frozen-owner vs current administrator (#5259)', 2, it => {
  const ownerA = 'ou_membera';
  const adminB = 'ou_adminb';
  const memberC = 'ou_memberc';

  /** Attestation-backed (sandbox/read-isolation) shape: the daemon proof names
   *  the exact live-turn caller and carries its live allowlist verdict. */
  async function attestationChatScope(
    f: Fixture,
    callerOpenId: string,
    operatorOk: boolean,
    observed: Array<Record<string, unknown>>,
    ownerOpenId = ownerA,
  ) {
    await managed(f, proof => {
      proof.callerOpenId = callerOpenId;
      proof.scheduleOperator = operatorOk
        ? { ok: true }
        : { ok: false, error: 'caller_not_allowed' };
      proof.scheduleCreator = operatorOk
        ? { ok: true, ownerUnionId: 'on_admin_b' }
        : { ok: false, error: 'caller_not_allowed' };
    }, 'om_live', observed);
    seedPersistedSessionRows(f.dataDir, app, { [sid]: {
      sessionId: sid, status: 'active', larkAppId: app, chatId: 'oc_chat', rootMessageId: 'om_root',
      scope: 'chat', chatType: 'group', workingDir: f.root, cliId: 'codex',
      quoteTargetId: 'om_live', lastCallerOpenId: callerOpenId,
      ownerOpenId, ownerUnionId: 'on_a',
    } });
    writeFileSync(f.path, JSON.stringify({
      [f.task.id]: { ...f.task, ownerOpenId: adminB, ownerUnionId: 'on_admin_b' },
    }));
  }

  it.each([
    ['update', ['update', 'aabbccdd', '--prompt', 'B changed it']],
    ['resume', ['resume', 'aabbccdd']],
    ['pause', ['pause', 'aabbccdd']],
    ['remove', ['remove', 'aabbccdd']],
  ] satisfies ReadonlyArray<[string, string[]]>)('allows current administrator B to %s in a chat session frozen to member A', async (_verb, args) => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      await attestationChatScope(f, adminB, true, observed);
      const result = await f.run(args);
      expect(result.code, result.output).toBe(0);
      expect(observed.some(r => r.action === args[0])).toBe(true);
      if (args[0] === 'update') expect(f.read()[f.task.id].prompt).toBe('B changed it');
      if (args[0] === 'pause') expect(f.read()[f.task.id].enabled).toBe(false);
      if (args[0] === 'remove') expect(f.read()[f.task.id]).toBeUndefined();
    });
  });

  it('allows talker creator to update/resume/run in a chat-scope session frozen to another owner (#5281)', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      const talkerOpenId = 'ou_talkerc';
      await attestationChatScope(f, talkerOpenId, false, observed);
      const defaultBotsPath = join(f.root, '.botmux', 'bots.json');
      mkdirSync(join(f.root, '.botmux'), { recursive: true });
      writeFileSync(defaultBotsPath, JSON.stringify([{ larkAppId: app, larkAppSecret: 'test-secret', scheduleCreateByTalkers: true }]));
      writeFileSync(f.path, JSON.stringify({
        [f.task.id]: {
          ...f.task,
          chatId: 'oc_chat',
          ownerOpenId: talkerOpenId,
          ownerUnionId: 'on_talkerc',
          ownerAccess: 'talk',
        },
      }));
      const upd = await f.run(['update', f.task.id, '--prompt', 'talker update']);
      expect(observed.some(r => r.action === 'update'), upd.output).toBe(true);
      const res = await f.run(['resume', f.task.id]);
      expect(observed.some(r => r.action === 'resume'), res.output).toBe(true);
      const run = await f.run(['run', f.task.id]);
      expect(observed.some(r => r.action === 'run'), run.output).toBe(true);
    });
  });

  it('still sends a matching talker candidate when the pinned registry is sandbox-masked (#5281)', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      const talkerOpenId = 'ou_talkerc';
      await attestationChatScope(f, talkerOpenId, false, observed);
      // A Lark fs-sandbox masks the pinned bots config (ENOENT inside bwrap).
      // The CLI prefilter must not need the policy file: it defers to the
      // authoritative daemon route.
      f.env.BOTS_CONFIG = join(f.root, 'masked-bots.json');
      writeFileSync(f.path, JSON.stringify({
        [f.task.id]: {
          ...f.task,
          chatId: 'oc_chat',
          ownerOpenId: talkerOpenId,
          ownerUnionId: 'on_talkerc',
          ownerAccess: 'talk',
        },
      }));
      const res = await f.run(['resume', f.task.id]);
      expect(observed.some(r => r.action === 'resume'), res.output).toBe(true);
      // The mock daemon still applies its own verdict and rejects the
      // non-admin; the request reaching it is the behavior under test.
      expect(res.code).not.toBe(0);
    });
  });

  it('defers the talker policy switch (and personal-assistant exception) to the daemon', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      const talkerOpenId = 'ou_talkerc';
      await attestationChatScope(f, talkerOpenId, false, observed);
      // Readable registry with the bot switch explicitly off. The CLI must not
      // locally enforce the bare switch (the daemon additionally admits the
      // personal-assistant owner under effectiveTalkerSchedulePolicy); the
      // daemon route owns the policy decision and its refusal is tested there.
      writeFileSync(join(f.root, '.botmux', 'bots.json'), JSON.stringify([
        { larkAppId: app, larkAppSecret: 'test-secret' },
      ]));
      writeFileSync(f.path, JSON.stringify({
        [f.task.id]: {
          ...f.task,
          chatId: 'oc_chat',
          ownerOpenId: talkerOpenId,
          ownerUnionId: 'on_talkerc',
          ownerAccess: 'talk',
        },
      }));
      const res = await f.run(['resume', f.task.id]);
      expect(observed.some(r => r.action === 'resume'), res.output).toBe(true);
      expect(res.code).not.toBe(0);
      expect(res.output).toContain('not an allowed bot operator');
    });
  });

  it('defers a proof-only confined talker whose assistant sandbox masks the projection (#5281 P2)', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      const talkerOpenId = 'ou_talkerc';
      // No persisted session row: personal-assistant confinement denies the
      // session store, so `s` is built solely from the verified proof location.
      await managed(f, proof => {
        proof.callerOpenId = talkerOpenId;
        proof.scheduleOperator = { ok: false, error: 'caller_not_allowed' };
        proof.scheduleCreator = { ok: false, error: 'caller_not_allowed' };
        proof.session = {
          status: 'active', chatId: 'oc_chat', chatType: 'group', scope: 'chat',
          rootMessageId: 'om_root', ownerOpenId: 'ou_membera', ownerUnionId: 'on_membera',
        } as typeof proof.session;
      }, 'om_live', observed);
      // The bot-level schedules projection is masked by the assistant sandbox.
      rmSync(f.path, { force: true });
      const res = await f.run(['resume', f.task.id]);
      expect(observed.some(r => r.action === 'resume'), res.output).toBe(true);
      expect(res.code).not.toBe(0);
    });
  });

  it('lets administrator B add a task even though the frozen session owner is A', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      await attestationChatScope(f, adminB, true, observed);
      const result = await f.run(['add', '1m', 'remind me', '--id', '11223344']);
      expect(result.code, result.output).toBe(0);
      expect(observed.some(r => 'task' in r)).toBe(true);
      expect(f.read()['11223344']).toBeDefined();
    });
  });

  it('refuses non-admin C (neither frozen owner nor operator) locally and never reaches the daemon', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      await attestationChatScope(f, memberC, false, observed);
      const before = readFileSync(f.path, 'utf8');
      const result = await f.run(['update', f.task.id, '--prompt', 'C must not change B task']);
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain('not an allowed bot operator');
      expect(observed.some(r => r.action === 'update')).toBe(false);
      expect(readFileSync(f.path, 'utf8')).toBe(before);
    });
  });

  it('lets frozen owner A pass the CLI owner match but the daemon refuses A editing B task', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      // A is the frozen owner; the live allowlist still does not admit A.
      await attestationChatScope(f, ownerA, false, observed, ownerA);
      const before = readFileSync(f.path, 'utf8');
      const result = await f.run(['update', f.task.id, '--prompt', 'A tries to edit B task']);
      expect(result.code, result.output).not.toBe(0);
      // The request reached the authoritative daemon route, which rejects the
      // non-administrator; the task bytes are untouched.
      expect(observed.some(r => r.action === 'update')).toBe(true);
      expect(result.output).toMatch(/not an allowed bot operator|不是本 bot 管理员|schedule_mutation_operator_denied|schedule_mutation_current_human_required/);
      expect(readFileSync(f.path, 'utf8')).toBe(before);
    });
  });

  /** Unsandboxed host PTY shape: ancestor marker proves the current turn and
   *  the CLI reads the host bots.json allowlist (no origin attestation). */
  async function hostAncestorChatScope(
    f: Fixture,
    callerOpenId: string,
    allowedUsers: string[],
    observed: Array<Record<string, unknown>>,
  ) {
    const markers = join(f.dataDir, '.botmux-cli-pids');
    mkdirSync(markers, { recursive: true });
    writeFileSync(join(markers, String(process.pid)), JSON.stringify({
      sessionId: sid, turnId: 'om_live', procStart: readProcessStartIdentity(process.pid),
    }));
    seedPersistedSessionRows(f.dataDir, app, { [sid]: {
      sessionId: sid, status: 'active', larkAppId: app, chatId: 'oc_chat', rootMessageId: 'om_root',
      scope: 'chat', chatType: 'group', workingDir: f.root, cliId: 'codex',
      quoteTargetId: 'om_live', lastCallerOpenId: callerOpenId,
      ownerOpenId: ownerA, ownerUnionId: 'on_a',
    } });
    mkdirSync(join(f.root, '.botmux'), { recursive: true });
    writeFileSync(join(f.root, '.botmux', 'bots.json'), JSON.stringify([
      { larkAppId: app, larkAppSecret: 'test-secret', allowedUsers },
    ]));
    writeFileSync(f.path, JSON.stringify({
      [f.task.id]: { ...f.task, ownerOpenId: adminB, ownerUnionId: 'on_admin_b' },
    }));
    await hostDaemon(f, observed);
    f.env.BOTMUX_SESSION_ID = sid;
  }

  it('authorizes administrator B from the host allowlist when ancestry is visible', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      await hostAncestorChatScope(f, adminB, [adminB], observed);
      const result = await f.run(['update', f.task.id, '--prompt', 'host B update']);
      expect(result.code, result.output).toBe(0);
      expect(observed.some(r => r.action === 'update' && r.id === f.task.id)).toBe(true);
    });
  });

  it('fails closed for non-admin C against the host allowlist without contacting the daemon', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      await hostAncestorChatScope(f, memberC, [adminB], observed);
      const before = readFileSync(f.path, 'utf8');
      const result = await f.run(['update', f.task.id, '--prompt', 'host C update']);
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain('not an allowed bot operator');
      expect(observed).toHaveLength(0);
      expect(readFileSync(f.path, 'utf8')).toBe(before);
    });
  });

  // The worker pins the daemon's live registry onto CLI children via
  // BOTS_CONFIG. The host fallback must read that registry (loadBotConfigs),
  // not the hard-coded ~/.botmux/bots.json, otherwise a custom-config
  // deployment falsely denies the administrator even though BOTS_CONFIG admits
  // them (#5259 custom-registry shape).
  it('honors BOTS_CONFIG over the default HOME bots.json for the host operator verdict', async () => {
    await withFixture(async f => {
      const observed: Array<Record<string, unknown>> = [];
      // The default HOME registry admits only C — the wrong registry for B.
      await hostAncestorChatScope(f, adminB, [memberC], observed);
      const customConfig = join(f.root, 'custom-bots.json');
      writeFileSync(customConfig, JSON.stringify([
        { larkAppId: app, larkAppSecret: 'test-secret', allowedUsers: [adminB] },
      ]));
      f.env.BOTS_CONFIG = customConfig;
      const result = await f.run(['update', f.task.id, '--prompt', 'bots-config B update']);
      expect(result.code, result.output).toBe(0);
      expect(observed.some(r => r.action === 'update' && r.id === f.task.id)).toBe(true);
    });
  });
});

const STACK_FRAME = /^\s+at /m;

describeBatched('schedule CLI frequency updates', 2, it => {
  it('sends the new frequency with the prompt and prints the new rule and next run', () => withFixture(async f => {
    writeFileSync(f.path, JSON.stringify({ [f.task.id]: { ...f.task, enabled: true, disabledReason: undefined } }));
    const observed: Array<Record<string, unknown>> = [];
    await managed(f, undefined, 'om_live', observed);
    const result = await f.run(['update', f.task.id, '--schedule', ' every 4h ', '--prompt', 'new prompt']);
    expect(result.code, result.output).toBe(0);
    expect(observed.find(r => r.action === 'update')).toMatchObject({ schedule: 'every 4h', prompt: 'new prompt' });
    expect(f.read()[f.task.id]).toMatchObject({ id: f.task.id, schedule: 'every 4h', prompt: 'new prompt',
      lastRunAt: f.task.lastRunAt, ownerOpenId: 'ou_owner' });
    expect(result.output).toContain('every 4h');
    expect(result.output).toMatch(/下次执行: \S+/);
  }));

  it('tells the user a paused task stays paused', () => withFixture(async f => {
    await managed(f);
    const result = await f.run(['update', f.task.id, '--schedule=0 */4 * * *']);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('任务已暂停');
  }));

  it('points a finished one-shot at resume only when the daemon gave it a new frequency', () => withFixture(async f => {
    const { nextRunAt: _cleared, ...finished } = f.task;
    writeFileSync(f.path, JSON.stringify({ [f.task.id]: { ...finished, schedule: '30m',
      parsed: { kind: 'once', runAt: '2026-01-01T04:00:00.000Z', display: '30m' }, disabledReason: 'once_completed' } }));
    await managed(f);
    // Sent again unchanged, the expression is not re-registered: resume would
    // enable a task with no next run.
    const resent = await f.run(['update', f.task.id, '--schedule', '30m']);
    expect(resent.code, resent.output).toBe(0);
    expect(resent.output).toContain('任务已结束，不会自动执行');
    expect(resent.output).not.toContain('schedule resume');
    const rescheduled = await f.run(['update', f.task.id, '--schedule', 'every 4h']);
    expect(rescheduled.code, rescheduled.output).toBe(0);
    expect(rescheduled.output).toContain(`botmux schedule resume ${f.task.id}`);
    const promptOnly = await f.run(['update', f.task.id, '--prompt', 'new prompt']);
    expect(promptOnly.code, promptOnly.output).toBe(0);
    expect(promptOnly.output).toContain('任务已结束，不会自动执行');
    expect(promptOnly.output).not.toContain('schedule resume');
  }), 60_000);

  it.each([
    ['calendar_once_unsupported', '--calendar none'],
    ['schedule_precondition_update_failed', '已全部回滚'],
    ['schedule_mutation_operator_denied', '当前发起人不是本 bot 管理员'],
    ['schedule_mutation_current_human_required', '本轮不是由本 bot 管理员（真人）直接发起的'],
    ['until_done_retry_requires_once', '--retry-every 只用于一次性任务'],
    ['until_done_deadline_before_first_run', '--deadline 早于任务第一次执行的时间'],
  ])('turns the frequency refusal %s into Chinese text', (code, text) => withFixture(async f => {
    await managed(f, undefined, 'om_live', undefined, code);
    const result = await f.run(['update', f.task.id, '--schedule', 'every 4h']);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain(text);
    expect(result.output).not.toContain(code);
  }));

  it.each([
    ['remove', 'schedule_mutation_operator_denied', '当前发起人不是本 bot 管理员'],
    ['pause', 'schedule_mutation_operator_denied', '当前发起人不是本 bot 管理员'],
    ['remove', 'schedule_mutation_current_human_required', '本轮不是由本 bot 管理员（真人）直接发起的'],
  ] as const)('turns %s refusal %s into actionable Chinese text without mutating the task', (verb, code, text) => withFixture(async f => {
    await managed(f, undefined, 'om_live', undefined, code);
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run([verb, f.task.id]);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain(text);
    expect(result.output).not.toContain(code);
    expect(result.output).not.toMatch(STACK_FRAME);
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));

  it.each(['sometimes', '25:99', '* * *'])('refuses the unreadable frequency %s before contacting the daemon', raw => withFixture(async f => {
    const calls = await managed(f);
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run(['update', f.task.id, '--schedule', raw]);
    expect(result.code, result.output).toBe(2);
    expect(result.output).toContain(`无法解析频率 "${raw}"`);
    expect(result.output).toContain('every 2h');
    expect(result.output).not.toMatch(STACK_FRAME);
    expect(calls()).toBe(0);
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));

  it('reports an unmapped daemon refusal as one line and leaves the task as it was', () => withFixture(async f => {
    await managed(f, undefined, 'om_live', undefined, 'schedule_mutation_origin_unproven');
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run(['update', f.task.id, '--schedule', 'every 4h']);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('schedule_mutation_origin_unproven');
    expect(result.output).not.toMatch(STACK_FRAME);
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));

  it('does not claim a frequency change a pre-upgrade daemon ignored', () => withFixture(async f => {
    await managed(f);
    f.preFrequencyDaemon = true;
    const result = await f.run(['update', f.task.id, '--schedule', 'every 4h', '--prompt', 'new prompt']);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('未修改执行频率');
    expect(result.output).not.toContain('✅');
    expect(f.read()[f.task.id]).toMatchObject({ schedule: f.task.schedule, prompt: 'new prompt' });
  }));

  it.each([
    [['update', '--help']],
    [['update', '-h']],
    [['update', 'aabbccdd', '--schedule', 'every 4h', '--help']],
  ])('prints the update usage for %j without touching anything', args => withFixture(async f => {
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run(args);
    expect(result.code, result.output).toBe(0);
    for (const field of ['--schedule', '--prompt', '--prompt-file', '--calendar', '--calendar-day-type']) {
      expect(result.output).toContain(field);
    }
    expect(result.output).not.toMatch(STACK_FRAME);
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));

  it.each([
    [['update', 'aabbccdd', '--every', '4h'], '--every'],
    [['update', 'aabbccdd'], '没有要修改的字段'],
    [['update', 'aabbccdd', '--schedule'], '--schedule'],
  ])('answers bad update arguments %j with the reason and the usage', (args, reason) => withFixture(async f => {
    const result = await f.run(args);
    expect(result.code, result.output).toBe(2);
    expect(result.output).toContain(reason);
    expect(result.output).toContain('botmux schedule update <id>');
    expect(result.output).not.toMatch(STACK_FRAME);
  }));

  it('answers an unknown schedule subcommand with the usage', () => withFixture(async f => {
    const result = await f.run(['frobnicate', 'aabbccdd']);
    expect(result.code, result.output).toBe(2);
    expect(result.output).toContain('未知子命令: frobnicate');
    expect(result.output).toContain('schedule update');
  }));

  it.each([[['--help']], [['-h']], [['help']]])('prints the schedule usage for schedule %j', args => withFixture(async f => {
    const result = await f.run(args);
    expect(result.code, result.output).toBe(0);
    for (const sub of ['schedule add', 'schedule update', 'schedule remove', '--schedule']) {
      expect(result.output).toContain(sub);
    }
  }));
});

describeBatched('work calendar CLI configuration and persisted manual intent', 2, it => {
  it('lists the bundled CN region, coverage and official source without a local calendar file', () => withFixture(async f => {
    await managed(f);
    const listed = await f.run(['calendars']);
    expect(listed.code, listed.output).toBe(0);
    const cn = listed.output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).find(row => row.name === 'cn');
    expect(cn).toMatchObject({ name: 'cn', kind: 'builtin', region: 'CN', dataVersion: '2027.1',
      timeZone: 'Asia/Shanghai', coverage: { start: '2026-01-01', end: '2027-12-31' },
      source: { authority: '国务院办公厅', documentNo: '国办发明电〔2026〕10号' } });
    const updated = await f.run(['update', f.task.id, '--calendar', 'cn']);
    expect(updated.code, updated.output).toBe(0);
    expect(f.read()[f.task.id]).toMatchObject({ calendar: 'cn', ownerOpenId: f.task.ownerOpenId });
    const rest = await f.run(['update', f.task.id, '--calendar-day-type', 'restday']);
    expect(rest.code, rest.output).toBe(0);
    expect(f.read()[f.task.id]).toMatchObject({ calendar: 'cn', calendarDayType: 'restday' });
    const invalid = await f.run(['update', f.task.id, '--calendar-day-type', 'weekend']);
    expect(invalid.code).not.toBe(0);
    expect(f.read()[f.task.id].calendarDayType).toBe('restday');
    const local = join(f.root, '.botmux', 'bots', app, 'work-calendars.json');
    writeFileSync(local, JSON.stringify({ version: 1, calendars: { cn: {} } }));
    const shadowed = await f.run(['calendars']);
    expect(shadowed.code, shadowed.output).toBe(0);
    expect(shadowed.output).toContain('reserved_builtin_calendar');
    expect((await f.run(['update', f.task.id, '--calendar', 'none'])).code).toBe(0);
    expect(f.read()[f.task.id].calendarDayType).toBeUndefined();
  }), 60_000);
  it('binds, reads in another process and clears a calendar without changing routing/owner', () => withFixture(async f => {
    await managed(f);
    const before = f.read()[f.task.id];
    const updated = await f.run(['update', f.task.id, '--calendar', 'demo']);
    expect(updated.code, updated.output).toBe(0);
    expect(f.read()[f.task.id]).toMatchObject({ ...before, calendar: 'demo' });
    const definitions = JSON.parse(readFileSync(new URL('./fixtures/work-calendar/demo.json', import.meta.url), 'utf8'));
    writeFileSync(join(f.root, '.botmux', 'bots', app, 'work-calendars.json'), JSON.stringify(definitions));
    const [list, calendars] = await Promise.all([f.run(['list']), f.run(['calendars'])]);
    expect(list.code, list.output).toBe(0);
    expect(list.output).toContain('calendar: demo');
    expect(list.output).toContain('nextEligibleRunAt');
    expect(calendars.code, calendars.output).toBe(0);
    expect(calendars.output).toContain('"name":"demo"');
    expect((await f.run(['resume', f.task.id])).code).toBe(0);
    const requested = await f.run(['run', f.task.id]);
    expect(requested.code, requested.output).toBe(0);
    expect(f.read()[f.task.id].manualRunRequested).toBe(true);
    const cleared = await f.run(['update', f.task.id, '--calendar', 'none']);
    expect(cleared.code, cleared.output).toBe(0);
    expect(f.read()[f.task.id].calendar).toBeUndefined();
    expect(f.read()[f.task.id].ownerUnionId).toBe(before.ownerUnionId);
  }), 60_000);
  it('adds with --calendar and preserves exact prompt bytes', () => withFixture(async f => {
    await managed(f);
    const added = await f.run(['add', '0 9 * * *', 'fixture prompt', '--id', 'aabbcc01', '--calendar', 'demo', '--calendar-day-type', 'restday', '--chat-id', 'fixture_chat', '--new-topic', '--workdir', f.root]);
    expect(added.code, added.output).toBe(0);
    expect(f.read().aabbcc01).toMatchObject({ calendar: 'demo', calendarDayType: 'restday', prompt: 'fixture prompt', executionPosition: 'new-topic', larkAppId: app });
  }));
  it('refuses run on a paused task and tells the user to resume first', () => withFixture(async f => {
    await managed(f);
    expect((await f.run(['pause', f.task.id])).code).toBe(0);
    const paused = f.read()[f.task.id];
    const result = await f.run(['run', f.task.id]);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('已暂停');
    expect(result.output).toContain('先恢复');
    expect(f.read()[f.task.id]).toEqual(paused);
  }));
});
