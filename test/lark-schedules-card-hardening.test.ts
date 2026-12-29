import { describe, expect, it, vi } from 'vitest';

import type { ScheduleCardTaskInput, ScheduleDetailDto } from '../src/dashboard/schedule-card-model.js';
import { Aggregator } from '../src/dashboard/aggregator.js';
import { t } from '../src/i18n/index.js';
import { toScheduleDetailDto } from '../src/dashboard/schedule-card-model.js';
import type { CardActionData } from '../src/im/lark/card-handler.js';
import {
  buildSchedulesCard,
  buildSchedulesDetailCard,
  handleSchedulesCardAction,
  parseSchedulesListBody,
  SCHEDULES_ACTION_DELIVERY,
  SCHEDULES_ACTION_DETAIL,
  SCHEDULES_ACTION_PAGE,
  SCHEDULES_ACTION_PAUSE,
  SCHEDULES_ACTION_REFRESH,
  SCHEDULES_ACTION_RESUME,
  synthesizeScheduleDeliveryFallback,
} from '../src/im/lark/schedules-card.js';

const INVOKER = 'ou_owner';
const LARK_APP_ID = 'cli_hardening_test';
const NOW = Date.parse('2026-06-09T12:00:00.000Z');

function makeTask(over: Partial<ScheduleCardTaskInput> = {}): ScheduleCardTaskInput {
  return {
    id: 'sch_valid',
    name: 'daily report',
    prompt: 'check status',
    parsed: { kind: 'cron', display: '0 9 * * *', expr: '0 9 * * *' } as ScheduleCardTaskInput['parsed'],
    enabled: true,
    deliver: 'origin',
    larkAppId: LARK_APP_ID,
    chatId: 'oc_chat_1',
    nextRunAt: '2026-06-09T13:00:00.000Z',
    lastRunAt: '2026-06-08T13:00:00.000Z',
    lastStatus: 'ok',
    repeat: { times: null, completed: 2 },
    ...over,
  };
}

function makeAction(
  value: Record<string, unknown>,
  operatorOpenId: unknown = INVOKER,
  actionExtra: Record<string, unknown> = {},
): CardActionData {
  return {
    operator: { open_id: operatorOpenId },
    action: { value, ...actionExtra },
    context: { open_message_id: 'om_card' },
  } as unknown as CardActionData;
}

describe('schedules-card hardening: fail-closed Route B responses & error handling', () => {
  it.each([
    ['HTTP 403 with empty string error', { status: 403, body: { error: '' } }, 'http_403'],
    ['HTTP 500 with whitespace error', { status: 500, body: { error: '   \t\n ' } }, 'http_500'],
    ['HTTP 200 with ok:false and empty error', { status: 200, body: { ok: false, error: '' } }, 'ok_false'],
    ['HTTP 200 with ok:false and whitespace error', { status: 200, body: { ok: false, error: '   ' } }, 'ok_false'],
    ['HTTP 200 with ok:false and Symbol error', { status: 200, body: { ok: false, error: Symbol('x') } }, 'ok_false'],
    ['HTTP 200 with HTML string body', { status: 200, body: '<html>error</html>' }, 'invalid_response'],
    ['HTTP 200 without success ack', { status: 200, body: {} }, 'invalid_response'],
    ['HTTP 200 with numeric false ack', { status: 200, body: { ok: 0 } }, 'invalid_response'],
    ['HTTP 200 with string false ack', { status: 200, body: { ok: 'false' } }, 'invalid_response'],
    ['HTTP 200 with null body', { status: 200, body: null }, 'invalid_response'],
    ['HTTP 200 with array body', { status: 200, body: [] }, 'invalid_response'],
    ['nullish response object', null, 'invalid_response'],
  ])('PAUSE fails closed on %s (returns error toast and never redraws card)', async (_label, postResp, expectedReason) => {
    const requestSpy = vi.fn(async (req: { method: string; path: string }) => {
      if (req.method === 'GET') {
        return { status: 200, body: { schedules: [makeTask({ id: 'sch_a', enabled: true })] }, raw: '' };
      }
      return postResp as never;
    });
    const r = await handleSchedulesCardAction(
      makeAction({ action: SCHEDULES_ACTION_PAUSE, invoker_open_id: INVOKER, schedule_id: 'sch_a' }),
      LARK_APP_ID,
      {
        createClient: () => ({ request: requestSpy }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );
    expect(r.card).toBeUndefined();
    expect(r.toast?.type).toBe('error');
    expect(r.toast?.content).toContain(expectedReason);
  });

  it('RESUME and DELIVERY also fail closed when HTTP 200 ok:false has blank error', async () => {
    const resumeSpy = vi.fn(async (req: { method: string }) => {
      if (req.method === 'GET') {
        return { status: 200, body: { schedules: [makeTask({ id: 'sch_res', enabled: false })] }, raw: '' };
      }
      return { status: 200, body: { ok: false, error: '  ' }, raw: '' };
    });
    const resumeResult = await handleSchedulesCardAction(
      makeAction({ action: SCHEDULES_ACTION_RESUME, invoker_open_id: INVOKER, schedule_id: 'sch_res' }),
      LARK_APP_ID,
      {
        createClient: () => ({ request: resumeSpy }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );
    expect(resumeResult.card).toBeUndefined();
    expect(resumeResult.toast?.type).toBe('error');
    expect(resumeResult.toast?.content).toContain('ok_false');
    expect(resumeSpy).toHaveBeenCalledTimes(2);

    const deliverySpy = vi.fn(async (req: { method: string }) => {
      if (req.method === 'GET') {
        return {
          status: 200,
          body: { schedules: [makeTask({ id: 'sch_del', scope: 'chat', executionPosition: 'top-level' })] },
          raw: '',
        };
      }
      return { status: 403, body: { error: '' }, raw: '' };
    });
    const deliveryResult = await handleSchedulesCardAction(
      makeAction({
        action: SCHEDULES_ACTION_DELIVERY,
        invoker_open_id: INVOKER,
        schedule_id: 'sch_del',
        target_position: 'new-topic',
      }),
      LARK_APP_ID,
      {
        createClient: () => ({ request: deliverySpy }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );
    expect(deliveryResult.card).toBeUndefined();
    expect(deliveryResult.toast?.type).toBe('error');
    expect(deliveryResult.toast?.content).toContain('http_403');
    expect(deliverySpy).toHaveBeenCalledTimes(2);
  });

  it.each([
    [SCHEDULES_ACTION_RESUME, 'sch_res_ack', false, undefined],
    [SCHEDULES_ACTION_DELIVERY, 'sch_del_ack', true, 'new-topic'],
  ] as const)('%s requires an explicit success ack before redraw', async (action, scheduleId, enabled, targetPosition) => {
    const requestSpy = vi.fn(async (req: { method: string }) => {
      if (req.method === 'GET') {
        return {
          status: 200,
          body: { schedules: [makeTask({ id: scheduleId, enabled, scope: 'chat', executionPosition: 'top-level' })] },
          raw: '',
        };
      }
      return { status: 200, body: {}, raw: '' };
    });
    const result = await handleSchedulesCardAction(
      makeAction({
        action,
        invoker_open_id: INVOKER,
        schedule_id: scheduleId,
        ...(targetPosition ? { target_position: targetPosition } : {}),
      }),
      LARK_APP_ID,
      {
        createClient: () => ({ request: requestSpy }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );

    expect(result.card).toBeUndefined();
    expect(result.toast?.type).toBe('error');
    expect(result.toast?.content).toContain('invalid_response');
    expect(requestSpy.mock.calls.filter(call => call[0].method === 'POST')).toHaveLength(1);
  });

  it.each([
    ['ok:false with empty error', { status: 200, body: { ok: false, error: '' } }, 'ok_false'],
    ['non-array schedules field', { status: 200, body: { schedules: { bad: true } } }, 'invalid_schedules'],
    ['missing schedules field', { status: 200, body: { ok: true } }, 'invalid_schedules'],
    ['non-object body on 200', { status: 200, body: 'not json' }, 'invalid_response'],
    ['null response', null, 'invalid_response'],
  ])('list fetch fails closed on %s instead of rendering fake empty list or throwing', async (_label, resp, expectedReason) => {
    const r = await handleSchedulesCardAction(
      makeAction({ action: SCHEDULES_ACTION_REFRESH, invoker_open_id: INVOKER }),
      LARK_APP_ID,
      {
        createClient: () => ({ request: async () => resp as never }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );
    expect(r.card).toBeUndefined();
    expect(r.toast?.type).toBe('error');
    expect(r.toast?.content).toContain(expectedReason);
  });

  it.each([
    ['null', null, 'unknown_error'],
    ['undefined', undefined, 'unknown_error'],
    ['Symbol', Symbol('boom'), 'unknown_error'],
    ['plain string', 'upstream timeout', 'upstream timeout'],
  ])('catch blocks safely handle non-Error throw (%s) without crashing', async (_label, thrown, expectedReason) => {
    const listRes = await handleSchedulesCardAction(
      makeAction({ action: SCHEDULES_ACTION_REFRESH, invoker_open_id: INVOKER }),
      LARK_APP_ID,
      {
        createClient: () => ({ request: async () => { throw thrown; } }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );
    expect(listRes.card).toBeUndefined();
    expect(listRes.toast?.type).toBe('error');
    expect(listRes.toast?.content).toContain(expectedReason);

    let call = 0;
    const pauseRes = await handleSchedulesCardAction(
      makeAction({ action: SCHEDULES_ACTION_PAUSE, invoker_open_id: INVOKER, schedule_id: 'sch_err' }),
      LARK_APP_ID,
      {
        createClient: () => ({
          request: async () => {
            call += 1;
            if (call === 1) return { status: 200, body: { schedules: [makeTask({ id: 'sch_err', enabled: true })] }, raw: '' };
            throw thrown;
          },
        }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );
    expect(pauseRes.card).toBeUndefined();
    expect(pauseRes.toast?.type).toBe('error');
    expect(pauseRes.toast?.content).toContain(expectedReason);
  });
  it('callback list keeps valid row ids and explicitly marks malformed rows as partial data', async () => {
    const result = await handleSchedulesCardAction(
      makeAction({ action: SCHEDULES_ACTION_REFRESH, invoker_open_id: INVOKER }),
      LARK_APP_ID,
      {
        createClient: () => ({
          request: async () => ({ status: 200, body: { schedules: [makeTask({ id: 'sch_good' }), null] }, raw: '' }),
        }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );

    expect(result.toast).toBeUndefined();
    const card = JSON.parse(JSON.stringify(result.card?.data));
    const detailIds = card.elements
      .filter((element: any) => element.tag === 'action')
      .flatMap((element: any) => element.actions ?? [])
      .filter((action: any) => action.value?.schedule_id)
      .map((action: any) => action.value.schedule_id);
    expect(detailIds).toEqual(['sch_good']);
    const notes = card.elements
      .filter((element: any) => element.tag === 'note')
      .flatMap((element: any) => element.elements ?? [])
      .map((element: any) => element.content);
    expect(notes).toContain(t('card.dashboard.schedules.partial_data', { count: '1' }, 'zh'));
  });
});

describe('schedules-card hardening: lark_md link, newline, backtick & repeat injection defense', () => {
  it('escapes markdown links/images and folds newlines/controls in list rows', () => {
    const evil = makeTask({
      id: 'sch_link',
      name: '[Click](https://evil.example)\n🔴 **FAKE ALERT**',
      botName: '![img](https://evil.example/x.png)\r\nfake-bot',
      parsed: { kind: 'cron', display: '[expr](https://evil.example)\u0007', expr: '0 9 * * *' } as ScheduleCardTaskInput['parsed'],
      repeat: { completed: 1, times: '</font><at id=all></at>' as unknown as number },
    });
    const parsed = JSON.parse(buildSchedulesCard([evil], { invokerOpenId: INVOKER, locale: 'zh', page: 1, scope: 'global' }, NOW));
    const rowDiv = (parsed.elements as Array<{ tag: string; text?: { content?: string } }>).find(
      e => e.tag === 'div' && String(e.text?.content ?? '').includes('evil.example'),
    );
    expect(rowDiv).toBeDefined();
    const content = rowDiv!.text!.content!;
    // Exactly two lines: title line + grey secondary line (newlines inside user data folded).
    expect(content.split('\n')).toHaveLength(2);
    // No unescaped markdown link syntax `[...](...)`.
    expect(content).not.toMatch(/(?<!\\)\[[^\]]*\](?<!\\)\(/);
    expect(content).toContain('\\[Click\\]\\(https://evil.example\\)');
    // No raw <at> tag or extra </font> closing tag from dirty repeat.
    expect(content).not.toMatch(/<at\b/);
    expect((content.match(/<\/font>/g) ?? []).length).toBe(2);
  });

  it('prevents backtick breakout in detail.id and escapes links/newlines/dirty repeat in detail card', () => {
    const raw = makeTask({
      id: '`id`[phish](https://evil.example)`</font><at id=all></at>',
      name: '[Verify Now](https://evil.example)\nFake Header',
      prompt: 'Visit [portal](https://evil.example)\nNext line',
      executionPosition: 'new-topic',
      topicTitle: '[Topic](https://evil.example)\r\nInjected',
      botName: '[Bot](https://evil.example)',
      repeat: { completed: 2, times: '</font><at id=all></at>' as unknown as number },
    });
    const detail = toScheduleDetailDto(raw, { nowMs: NOW });
    detail.nextRuns = ['2026-06-10T00:00:00Z\n[Fake](https://evil.example)'];

    const parsed = JSON.parse(buildSchedulesDetailCard(detail, { invokerOpenId: INVOKER, locale: 'zh', scope: 'global' }));
    const divs = (parsed.elements as Array<{ tag: string; text?: { content?: string } }>).filter(e => e.tag === 'div');
    const titleContent = divs[0]!.text!.content!;
    const titleLines = titleContent.split('\n');
    expect(titleLines).toHaveLength(2);
    // Title line: link escaped and newline folded.
    expect(titleLines[0]).toContain('\\[Verify Now\\]\\(https://evil.example\\)');
    expect(titleLines[0]).not.toMatch(/(?<!\\)\[Verify Now\]\(/);
    // Code span line: fenced with `` (longer than single backtick in id) with space padding, and no naked <at>.
    expect(titleLines[1].startsWith('`` ')).toBe(true);
    expect(titleLines[1].endsWith(' ``')).toBe(true);
    expect(titleLines[1]).not.toMatch(/<at\b/);
    expect(titleLines[1]).not.toContain('</font>');

    // Info block: every line strictly wrapped in single <font color="grey">...</font> with no naked <at> or links.
    const infoContent = divs[1]!.text!.content!;
    expect(infoContent).not.toMatch(/<at\b/);
    expect(infoContent).not.toMatch(/(?<!\\)\[[^\]]+\]\(https?:\/\//);
    for (const line of infoContent.split('\n')) {
      expect(line.startsWith('<font color="grey">')).toBe(true);
      expect(line.endsWith('</font>')).toBe(true);
      expect((line.match(/<\/font>/g) ?? []).length).toBe(1);
    }

    // Next runs block: newline folded and link escaped.
    const nextRunsContent = divs[2]!.text!.content!;
    expect(nextRunsContent.split('\n')).toHaveLength(2);
    expect(nextRunsContent).not.toMatch(/(?<!\\)\[Fake\]\(/);
  });
});

describe('schedules-card hardening: callback path traversal, prototype safety & page_size clamping', () => {
  it.each([
    '..',
    '.',
    '../admin',
    'sch/sub',
    'sch\\sub',
    'sch?scope=global',
    'sch#frag',
    'sch%2f1',
    'sch with space',
    'sch\nnewline',
    'a'.repeat(257),
  ])('rejects unsafe schedule_id %j before any Route B daemon call', async (badId) => {
    for (const action of [
      SCHEDULES_ACTION_DETAIL,
      SCHEDULES_ACTION_PAUSE,
      SCHEDULES_ACTION_RESUME,
      SCHEDULES_ACTION_DELIVERY,
    ]) {
      const createClient = vi.fn();
      const r = await handleSchedulesCardAction(
        makeAction({
          action,
          invoker_open_id: INVOKER,
          schedule_id: badId,
          target_position: 'new-topic',
        }),
        LARK_APP_ID,
        {
          createClient: createClient as never,
          getOwnerOpenId: () => INVOKER,
          locale: 'zh',
          nowMs: () => NOW,
        },
      );
      expect(r.card).toBeUndefined();
      expect(r.toast?.type).toBe('error');
      expect(createClient).not.toHaveBeenCalled();
    }
  });

  it('rejects malformed envelopes and prototype-inherited value fields (fail-closed)', async () => {
    const createClient = vi.fn();
    const deps = {
      createClient: createClient as never,
      getOwnerOpenId: () => INVOKER,
      locale: 'zh' as const,
      nowMs: () => NOW,
    };

    const nullRes = await handleSchedulesCardAction(null as unknown as CardActionData, LARK_APP_ID, deps);
    expect(nullRes.card).toBeUndefined();
    expect(nullRes.toast).toBeDefined();

    const arrayValRes = await handleSchedulesCardAction(
      { operator: { open_id: INVOKER }, action: { value: [] } } as unknown as CardActionData,
      LARK_APP_ID,
      deps,
    );
    expect(arrayValRes.card).toBeUndefined();
    expect(arrayValRes.toast).toBeDefined();

    const protoValue = Object.create({
      action: SCHEDULES_ACTION_REFRESH,
      invoker_open_id: INVOKER,
    }) as Record<string, unknown>;
    const protoRes = await handleSchedulesCardAction(makeAction(protoValue), LARK_APP_ID, deps);
    expect(protoRes.card).toBeUndefined();
    expect(protoRes.toast).toBeDefined();
    expect(createClient).not.toHaveBeenCalled();
  });

  it('clamps oversized page_size and threads one effective cap through list, detail, and handler navigation', async () => {
    const manyTasks = Array.from({ length: 30 }, (_, i) =>
      makeTask({ id: `sch_${String(i).padStart(2, '0')}`, name: `task-${i}` }),
    );

    const built = JSON.parse(buildSchedulesCard(manyTasks, { invokerOpenId: INVOKER, locale: 'zh', page: 1, pageSize: 5000 }, NOW));
    const builtDetailBtns = (built.elements as Array<{ tag: string; actions?: Array<{ value?: Record<string, string> }> }>)
      .filter(e => e.tag === 'action')
      .flatMap(e => e.actions ?? [])
      .filter(a => a.value?.action === SCHEDULES_ACTION_DETAIL);
    expect(builtDetailBtns.length).toBeGreaterThan(0);
    const listCaps = new Set(builtDetailBtns.map(btn => Number(btn.value?.page_size)));
    expect(listCaps.size).toBe(1);
    const effectiveCap = Number(builtDetailBtns[0]!.value?.page_size);
    expect(Number.isInteger(effectiveCap)).toBe(true);
    expect(effectiveCap).toBeGreaterThan(0);
    expect(effectiveCap).toBeLessThan(5000);
    expect(builtDetailBtns.length).toBeLessThanOrEqual(effectiveCap);

    const detailBuilt = JSON.parse(
      buildSchedulesDetailCard(toScheduleDetailDto(manyTasks[0]!, { nowMs: NOW }), {
        invokerOpenId: INVOKER,
        locale: 'zh',
        pageSize: 9999,
      }),
    );
    const detailCaps = (detailBuilt.elements as Array<{ actions?: Array<{ value?: Record<string, string> }> }>)
      .flatMap(e => e.actions ?? [])
      .map(action => action.value?.page_size)
      .filter((value): value is string => value !== undefined);
    expect(detailCaps.length).toBeGreaterThan(0);
    expect(new Set(detailCaps)).toEqual(new Set([String(effectiveCap)]));

    const r = await handleSchedulesCardAction(
      makeAction({
        action: SCHEDULES_ACTION_PAGE,
        invoker_open_id: INVOKER,
        page: '3abc',
        page_size: '5000',
      }),
      LARK_APP_ID,
      {
        createClient: () => ({ request: async () => ({ status: 200, body: { schedules: manyTasks }, raw: '' }) }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );
    const handlerDetailBtns = ((r.card?.data as any).elements as Array<{ tag: string; actions?: Array<{ value?: Record<string, string> }> }>)
      .filter(e => e.tag === 'action')
      .flatMap(e => e.actions ?? [])
      .filter(a => a.value?.action === SCHEDULES_ACTION_DETAIL);
    expect(handlerDetailBtns.length).toBeGreaterThan(0);
    expect(handlerDetailBtns.length).toBeLessThanOrEqual(effectiveCap);
    for (const button of handlerDetailBtns) {
      expect(button.value?.page).toBe('1');
      expect(button.value?.page_size).toBe(String(effectiveCap));
    }
    expect(JSON.stringify(r.card?.data)).not.toContain('"page_size":"5000"');
  });

  it('uses action.option for select_static page jump even when value.page is an empty string', async () => {
    const tasks = Array.from({ length: 15 }, (_, i) => makeTask({ id: `sch_${i}`, name: `t-${i}` }));
    const r = await handleSchedulesCardAction(
      makeAction(
        { action: SCHEDULES_ACTION_PAGE, invoker_open_id: INVOKER, page: '', page_size: '5' },
        INVOKER,
        { option: '3' },
      ),
      LARK_APP_ID,
      {
        createClient: () => ({ request: async () => ({ status: 200, body: { schedules: tasks }, raw: '' }) }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );
    const card = JSON.parse(JSON.stringify(r.card?.data));
    const renderedIds = card.elements
      .filter((element: any) => element.tag === 'action')
      .flatMap((element: any) => element.actions ?? [])
      .filter((action: any) => action.value?.action === SCHEDULES_ACTION_DETAIL)
      .map((action: any) => action.value.schedule_id);
    const expectedLastPage = tasks.map(task => task.id).sort().slice(10);
    expect(renderedIds).toEqual(expectedLastPage);
  });
});

describe('schedules-card hardening: concurrent write lock & delivery fallback root cleanup', () => {
  it('blocks concurrent writes on the same schedule and releases lock after completion or failure', async () => {
    let releaseFirstGet!: () => void;
    const firstGetGate = new Promise<void>(resolve => {
      releaseFirstGet = resolve;
    });
    let failFirstPost = false;

    const requestSpy = vi.fn(async (req: { method: string; path: string }) => {
      if (req.method === 'GET') {
        await firstGetGate;
        return { status: 200, body: { schedules: [makeTask({ id: 'sch_race', enabled: true })] }, raw: '' };
      }
      if (failFirstPost) throw new Error('post_boom');
      return { status: 200, body: { ok: true }, raw: '' };
    });

    const deps = {
      createClient: () => ({ request: requestSpy }) as never,
      getOwnerOpenId: () => INVOKER,
      locale: 'zh' as const,
      nowMs: () => NOW,
    };

    const p1 = handleSchedulesCardAction(
      makeAction({ action: SCHEDULES_ACTION_PAUSE, invoker_open_id: INVOKER, schedule_id: 'sch_race' }),
      LARK_APP_ID,
      deps,
    );
    // Concurrent duplicate PAUSE and mutually-exclusive DELIVERY on the same schedule both fail closed with 0 daemon calls.
    const r2Pause = await handleSchedulesCardAction(
      makeAction({ action: SCHEDULES_ACTION_PAUSE, invoker_open_id: INVOKER, schedule_id: 'sch_race' }),
      LARK_APP_ID,
      deps,
    );
    expect(r2Pause.card).toBeUndefined();
    expect(r2Pause.toast?.type).toBe('info');

    const r2Delivery = await handleSchedulesCardAction(
      makeAction({ action: SCHEDULES_ACTION_DELIVERY, invoker_open_id: INVOKER, schedule_id: 'sch_race', target_position: 'new-topic' }),
      LARK_APP_ID,
      deps,
    );
    expect(r2Delivery.card).toBeUndefined();
    expect(r2Delivery.toast?.type).toBe('info');
    expect(requestSpy).toHaveBeenCalledTimes(1);

    failFirstPost = true;
    releaseFirstGet();
    const r1 = await p1;
    expect(r1.card).toBeUndefined();
    expect(r1.toast?.type).toBe('error');
    expect(requestSpy.mock.calls.filter(c => c[0].method === 'POST')).toHaveLength(1);

    // Lock must be released after failure so a subsequent write succeeds.
    failFirstPost = false;
    const r3 = await handleSchedulesCardAction(
      makeAction({ action: SCHEDULES_ACTION_PAUSE, invoker_open_id: INVOKER, schedule_id: 'sch_race' }),
      LARK_APP_ID,
      deps,
    );
    expect(r3.toast).toBeUndefined();
    expect(r3.card?.type).toBe('raw');
  });

  it.each([
    ['global then unscoped', 'global', undefined],
    ['unscoped then global', undefined, 'global'],
  ])('serializes %s writes despite the dashboard_scope suffix', async (_label, firstScope, secondScope) => {
    let releaseFirstGet!: () => void;
    const firstGetGate = new Promise<void>(resolve => {
      releaseFirstGet = resolve;
    });
    const requestSpy = vi.fn(async (req: { method: string }) => {
      if (req.method === 'GET') {
        await firstGetGate;
        return { status: 200, body: { schedules: [makeTask({ id: 'sch_scope_race', enabled: true })] }, raw: '' };
      }
      return { status: 200, body: { ok: true }, raw: '' };
    });
    const deps = {
      createClient: () => ({ request: requestSpy }) as never,
      getOwnerOpenId: () => INVOKER,
      locale: 'zh' as const,
      nowMs: () => NOW,
    };
    const valueFor = (scope: string | undefined) => ({
      action: SCHEDULES_ACTION_PAUSE,
      invoker_open_id: INVOKER,
      schedule_id: 'sch_scope_race',
      ...(scope ? { dashboard_scope: scope } : {}),
    });

    const p1 = handleSchedulesCardAction(makeAction(valueFor(firstScope)), LARK_APP_ID, deps);
    const p2 = handleSchedulesCardAction(makeAction(valueFor(secondScope)), LARK_APP_ID, deps);
    releaseFirstGet();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(requestSpy.mock.calls.filter(c => c[0].method === 'GET')).toHaveLength(1);
    expect(requestSpy.mock.calls.filter(c => c[0].method === 'POST')).toHaveLength(1);
    expect(r1.card?.type).toBe('raw');
    expect(r2.card).toBeUndefined();
    expect(r2.toast?.type).toBe('info');
  });

  it('clears inherited rootMessageId when new-topic -> task delivery falls back after empty refetch', async () => {
    const before = makeTask({
      id: 'sch_fresh_to_task',
      scope: 'chat',
      executionPosition: 'new-topic',
      rootMessageId: 'om_inherited_root',
      topicTitle: '每日巡检',
    });
    let getCalls = 0;
    const requestSpy = vi.fn(async (req: { method: string }) => {
      if (req.method === 'GET') {
        getCalls += 1;
        if (getCalls === 1) {
          return {
            status: 200,
            body: {
              schedules: [before],
            },
            raw: '',
          };
        }
        // Simulate refetch missing the updated row so fallback synthesis runs.
        return { status: 200, body: { schedules: [] }, raw: '' };
      }
      return { status: 200, body: { ok: true, executionPosition: 'task' }, raw: '' };
    });

    const r = await handleSchedulesCardAction(
      makeAction({
        action: SCHEDULES_ACTION_DELIVERY,
        invoker_open_id: INVOKER,
        schedule_id: 'sch_fresh_to_task',
        target_position: 'task',
      }),
      LARK_APP_ID,
      {
        createClient: () => ({ request: requestSpy }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );

    expect(r.toast).toBeUndefined();
    expect(r.card?.type).toBe('raw');
    expect(getCalls).toBe(2);
    const synthesized = synthesizeScheduleDeliveryFallback(before, 'task');
    expect(synthesized.executionPosition).toBe('task');
    expect(synthesized.scope).toBe('thread');
    expect(synthesized.rootMessageId).toBeUndefined();
  });
});

describe('schedules-card hardening: chronological timestamp sort & malformed data resilience', () => {
  it('sorts by parsed epoch timestamp across timezone offsets, fractional seconds, and invalid dates', () => {
    const tasks: ScheduleCardTaskInput[] = [
      makeTask({ id: 'sch_invalid', name: 'invalid-ts', nextRunAt: 'not-a-timestamp' }),
      makeTask({ id: 'sch_utc_late', name: 'utc-0900', nextRunAt: '2026-06-09T09:00:00.000Z' }),
      makeTask({ id: 'sch_offset_early', name: 'cst-1000-is-0200z', nextRunAt: '2026-06-09T10:00:00+08:00' }),
      makeTask({ id: 'sch_frac_later', name: 'utc-1200-500ms', nextRunAt: '2026-06-09T12:00:00.500Z' }),
      makeTask({ id: 'sch_whole_earlier', name: 'utc-1200-000ms', nextRunAt: '2026-06-09T12:00:00Z' }),
    ];

    const parsed = JSON.parse(buildSchedulesCard(tasks, { invokerOpenId: INVOKER, locale: 'zh', page: 1 }, NOW));
    const renderedIds = (parsed.elements as Array<{ tag: string; actions?: Array<{ value?: Record<string, string> }> }>)
      .filter(e => e.tag === 'action')
      .flatMap(e => e.actions ?? [])
      .filter(a => a.value?.action === SCHEDULES_ACTION_DETAIL)
      .map(a => a.value?.schedule_id);

    expect(renderedIds).toEqual([
      'sch_offset_early',
      'sch_utc_late',
      'sch_whole_earlier',
      'sch_frac_later',
      'sch_invalid',
    ]);
  });

  it('keeps valid row ids, counts malformed rows, and marks the list as partial data', () => {
    const dirtyTasks = [
      null,
      undefined,
      { id: 'missing_parsed', name: 'broken', enabled: true },
      { id: 'bad_kind', name: 'broken2', enabled: true, parsed: { kind: 'bogus', display: 'x' } },
      makeTask({ id: 'sch_good', name: 'survivor' }),
    ] as unknown as ScheduleCardTaskInput[];

    const card = JSON.parse(buildSchedulesCard(dirtyTasks, { invokerOpenId: INVOKER, locale: 'zh', page: 1 }, Number.NaN));
    const renderedIds = card.elements
      .filter((element: any) => element.tag === 'action')
      .flatMap((element: any) => element.actions ?? [])
      .filter((action: any) => action.value?.action === SCHEDULES_ACTION_DETAIL)
      .map((action: any) => action.value.schedule_id);
    expect(renderedIds).toEqual(['sch_good']);
    const notes = card.elements
      .filter((element: any) => element.tag === 'note')
      .flatMap((element: any) => element.elements ?? [])
      .map((element: any) => element.content);
    expect(notes).toContain(t('card.dashboard.schedules.partial_data', { count: '4' }, 'zh'));
  });

  it('rejects malformed interval rows at the response boundary and safely projects direct bad DTO input', async () => {
    const malformed = makeTask({
      id: 'sch_bad_interval',
      parsed: { kind: 'interval', display: 'bad', minutes: 'bad' } as unknown as ScheduleCardTaskInput['parsed'],
    });
    const result = await handleSchedulesCardAction(
      makeAction({ action: SCHEDULES_ACTION_DETAIL, invoker_open_id: INVOKER, schedule_id: 'sch_bad_interval' }),
      LARK_APP_ID,
      {
        createClient: () => ({ request: async () => ({ status: 200, body: { schedules: [malformed] }, raw: '' }) }) as never,
        getOwnerOpenId: () => INVOKER,
        locale: 'zh',
        nowMs: () => NOW,
      },
    );
    expect(result.card).toBeUndefined();
    expect(result.toast?.type).toBe('error');
    expect(result.toast?.content).toContain('invalid_schedule_rows');

    // Keep the pure projection defensive even when a caller bypasses the
    // response normalizer and supplies a malformed task directly.
    const detail = toScheduleDetailDto(malformed, { nowMs: NOW });
    expect(detail.nextRuns).toEqual([]);
  });

  it.each(['rootMessageId', 'chatIds'] as const)('accepts Aggregator null clear marker for %s without dropping the task', (field) => {
    const aggregator = new Aggregator();
    const original = makeTask({
      id: 'sch_clear_marker',
      rootMessageId: 'om_before',
      chatIds: ['oc_a', 'oc_b'],
    });
    aggregator.applyEvent(LARK_APP_ID, {
      type: 'schedule.created',
      body: { schedule: original as any },
    });
    aggregator.applyEvent(LARK_APP_ID, {
      type: 'schedule.updated',
      body: { id: original.id, patch: { [field]: null } as any },
    });

    // The real Aggregator keeps null as the explicit clear marker. The card
    // boundary canonicalizes it to an absent optional field, not a bad row.
    expect(aggregator.getSchedules()[0]?.[field]).toBeNull();
    const parsed = parseSchedulesListBody({ schedules: aggregator.getSchedules() });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.droppedTaskCount).toBe(0);
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.tasks[0]?.[field]).toBeUndefined();
  });

  it('counts a non-boolean enabled value as malformed instead of coercing its truthiness', () => {
    const parsed = parseSchedulesListBody({
      schedules: [makeTask({ enabled: 'false' as unknown as boolean })],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.tasks).toEqual([]);
    expect(parsed.droppedTaskCount).toBe(1);
  });

  it('renders buildSchedulesDetailCard without throwing when optional/nested DTO fields are malformed', () => {
    const brokenDetail = {
      id: 'sch_broken_detail',
      name: 12345,
      enabled: true,
      kind: 'cron',
      displayExpr: undefined,
      deliver: 'origin',
      executionPlacement: 'chat',
      promptTruncated: false,
      nextRuns: 'not-an-array',
      errorIndicator: false,
      actions: null,
      raw: { notify: 'not-an-array', topicTitle: 999 },
    } as unknown as ScheduleDetailDto;

    const json = buildSchedulesDetailCard(brokenDetail, { invokerOpenId: INVOKER, locale: 'zh', scope: 'global' });
    const parsed = JSON.parse(json);
    expect(parsed.header?.title?.tag).toBe('plain_text');
    expect(json).toContain('sch_broken_detail');
  });
});
