import { describe, expect, it, vi } from 'vitest';
import { buildTaskBoardCard, taskBoardThreadIds, TaskBoardCard, TASK_BOARD_ACTION_DONE, type TaskBoardCardDeps } from '../src/core/decision-board/card.js';
import { BOARD_STATE_LABELS, type BoardItem, type BoardLink, type BoardState } from '../src/core/decision-board/model.js';
import { stampBotmuxCallbackMarkers } from '../src/im/lark/callback-button-marker.js';

const now = 1_800_000_000_000;
function entry(seq: number, minutes: number, state: BoardState = 'active', links: BoardLink[] = []) {
  return { item: { seq, title: `任务 ${seq}`, state, options: [], rev: 1, createdAt: now - minutes * 60_000, updatedAt: now, stateAt: now } satisfies BoardItem, links };
}
function card(items: ReturnType<typeof entry>[], extra: Record<string, unknown> = {}) {
  return buildTaskBoardCard({ appId: 'cli_s', locale: 'zh', now, items, summaryUrl: 'https://dash.example/#/board?bot=cli_s', ...extra }) as any;
}
function rows(value: any): any[] {
  return value.body.elements.filter((element: any) =>
    element.tag === 'column_set' && element.columns.at(-1)?.elements?.[0]?.behaviors?.[0]?.value?.kind !== 'task_done_group');
}
function groupHeaderTexts(elements: any[]): string[] {
  return elements.flatMap((el: any) => {
    if (el.tag === 'markdown') return [el.content];
    if (el.tag === 'column_set' && el.columns.at(-1)?.elements?.[0]?.behaviors?.[0]?.value?.kind === 'task_done_group') {
      return [el.columns[0].elements[0].content];
    }
    return [];
  });
}
function taskRowsIn(elements: any[]): any[] {
  return elements.filter((el: any) =>
    el.tag === 'column_set' && el.columns.at(-1)?.elements?.[0]?.behaviors?.[0]?.value?.kind !== 'task_done_group');
}
function left(row: any): string { return row.columns[0].elements[0].content; }
function button(row: any): any { return row.columns[1].elements[0]; }
function nodes(value: any): any[] {
  if (!value || typeof value !== 'object') return [];
  return [value, ...Object.values(value).flatMap(nodes)];
}
function buttons(value: any): any[] { return nodes(value).filter(node => node.tag === 'button'); }
function callbacks(value: any): any[] { return buttons(value).filter(node => node.behaviors?.[0]?.type === 'callback').map(node => node.behaviors[0].value); }
function taskCallbacks(value: any): any[] { return callbacks(value).filter(v => v.kind === 'task_done'); }
function groupDoneCallbacks(value: any): any[] { return callbacks(value).filter(v => v.kind === 'task_done_group'); }
function componentCount(value: any): number { return nodes(value).filter(node => typeof node.tag === 'string').length; }
function requestBytes(value: any): number {
  return Buffer.byteLength(JSON.stringify({ receive_id: 'oc_steward', msg_type: 'interactive',
    content: stampBotmuxCallbackMarkers(JSON.stringify(value)), uuid: '0'.repeat(40) }));
}
function table(items: ReturnType<typeof entry>[], boardCard: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return card(items, { stewardChatId: 'oc_steward', boardCard: { layout: 'table', ...boardCard }, ...extra });
}

describe('task board card', () => {
  it('filters ended items, sorts oldest first and renders links, durations and callback', () => {
    const result = card([
      entry(1, 20), entry(2, 180, 'active', [{ kind: 'thread', ref: 'oc_chat/omt_topic' }]),
      entry(3, 7200), entry(4, 10000, 'done'), entry(5, 10000, 'closed'),
    ]);
    const r = rows(result);
    expect(r.map(left)).toHaveLength(3);
    expect(r.map(left)).toEqual([expect.stringContaining('1️⃣ 任务 3'), expect.stringContaining('2️⃣ [任务 2]'), expect.stringContaining('3️⃣ 任务 1')]);
    expect(left(r[0])).toContain('5天');
    expect(left(r[1])).toContain('3小时');
    expect(left(r[2])).toContain('20分钟');
    expect(left(r[1])).toMatch(/\[任务 2\]\(https:\/\/applink\.feishu\.cn\/client\/thread\/open\?/);
    expect(left(r[2])).not.toContain('[任务 1]');
    expect(result.header).toBeUndefined();
    expect(result.body.elements[0].content).toContain('https://dash.example/#/board?bot=cli_s');
    expect(button(r[1])).toMatchObject({ size: 'small', behaviors: [{ type: 'callback', value: {
      action: TASK_BOARD_ACTION_DONE, app: 'cli_s', kind: 'task_done', seq: 2, card: 'task_board',
    } }] });
  });
  it('limits display to eight and shows the remaining count', () => {
    const result = card(Array.from({ length: 11 }, (_, i) => entry(i + 1, i)));
    expect(rows(result)).toHaveLength(8);
    expect(result.body.elements.at(-1).content).toContain('3');
    expect(left(rows(result)[0])).toContain('1️⃣ 任务 11');
    expect(left(rows(result)[7])).toContain('8️⃣ 任务 4');
  });
  it('renders explicit classic defaults exactly like the unconfigured compact card', () => {
    const task = entry(7, 60, 'active', [{ kind: 'thread', ref: 'oc_chat/omt_topic' }]);
    task.item.title = `验收（经典） [事项] ${'长标题'.repeat(58)}`;
    const legacy = card([task]);
    expect(left(rows(legacy)[0])).toContain('长标题'.repeat(58));
    expect(card([task], { boardCard: { layout: 'compact' } })).toEqual(legacy);
  });
  it('numbers the second row by position while keeping its ledger number in the button', () => {
    const r = rows(card([entry(42, 20), entry(7, 60)]));
    expect(left(r[1])).toMatch(/^2️⃣ 任务 42/);
    expect(button(r[1]).behaviors[0].value.seq).toBe(42);
  });
  it.each([
    { locale: 'zh', fresh: '刚刚', minute: '1分钟' },
    { locale: 'en', fresh: 'just now', minute: '1 minute' },
  ])('renders sub-minute durations in $locale', ({ locale, fresh, minute }) => {
    const r = rows(card([entry(31, 0), entry(32, 59 / 60), entry(33, 1)], { locale }));
    expect(left(r[0])).toContain(minute);
    expect(left(r[1])).toContain(fresh);
    expect(left(r[2])).toContain(fresh);
  });
  it('renders the empty, collapsed and disabled forms without buttons', () => {
    for (const result of [card([entry(1, 10, 'done')]), card([], { retired: 'collapsed' }), card([], { retired: 'disabled' })]) {
      expect(result.body.elements).toHaveLength(1);
      expect(rows(result)).toHaveLength(0);
    }
    expect(card([]).body.elements[0].content).toContain('没有未完成');
    expect(card([], { retired: 'collapsed' }).body.elements[0].content).toContain('见下方');
    expect(card([], { retired: 'disabled' }).body.elements[0].content).toContain('停用');
  });

  it('uses table columns and priority groups, keeping native done callbacks inside collapsed groups', () => {
    const result = table([entry(1, 20), entry(2, 30, 'decide'), entry(3, 40, 'accept'), entry(4, 50, 'waiting'), entry(5, 60, 'done')]);
    expect(result.schema).toBe('2.0');
    expect(rows(result)[0].columns).toHaveLength(5);
    expect(callbacks(result).map(value => value.seq)).toEqual([2, 3, 1, 4]);
    const panels = result.body.elements.filter((element: any) => element.tag === 'collapsible_panel');
    expect(panels).toHaveLength(2);
    expect(panels.map((panel: any) => panel.expanded)).toEqual([false, false]);
    expect(panels.map((panel: any) => callbacks(panel)[0].seq)).toEqual([1, 4]);
    expect(callbacks(panels[0])[0]).toEqual({ action: TASK_BOARD_ACTION_DONE, app: 'cli_s', kind: 'task_done', seq: 1, card: 'task_board' });
    expect(nodes(result).some(node => node.tag === 'table')).toBe(false);
  });

  it('renders linked board IDs, escaped status/stage, configured timezone and duration', () => {
    const task = entry(42, 180, 'decide');
    task.item.title = '[click](javascript:bad) <at id=all>';
    const item = { ...task, item: { ...task.item, stage: '<b>review</b>' }, itemUrl: 'https://dash.example/board/cli_s/42?a=(b)' };
    const result = table([item], {}, { timeZone: 'UTC' });
    const row = rows(result)[1];
    expect(row.columns[0].elements[0].content).toContain('[#42](https://dash.example/board/cli_s/42?a=%28b%29)');
    expect(row.columns[0].elements[0].content).toContain('\\[click\\]\\(javascript:bad\\) &lt;at id=all&gt;');
    expect(row.columns[1].elements[0].content).toContain("<text_tag color='orange'>");
    expect(row.columns[1].elements[0].content).toContain('&lt;b&gt;review&lt;/b&gt;');
    expect(row.columns[2].elements[0].content).toBe('更新 刚刚（01-15 08:00）\n已进行 3小时');
    expect(row.columns.at(-1).elements[0].behaviors[0].value.seq).toBe(42);
  });

  it.each([
    ['state', -1, '刚刚', 'just now'],
    ['originThread', 59_999, '刚刚', 'just now'],
    ['stateAndOriginThread', 60_000, '1分钟前', '1 minute ago'],
    ['state', 5 * 60_000, '5分钟前', '5 minutes ago'],
    ['originThread', 3_600_000, '1小时前', '1 hour ago'],
    ['stateAndOriginThread', 2 * 3_600_000, '2小时前', '2 hours ago'],
    ['state', 86_400_000, '1天前', '1 day ago'],
    ['originThread', 3 * 86_400_000, '3天前', '3 days ago'],
  ] as const)('renders update age and local clock for %s at %i ms independently of elapsed time', (groupBy, age, zh, en) => {
    const task = entry(42, 0, 'decide');
    const renderAt = task.item.updatedAt + age;
    task.item.createdAt = renderAt - 5 * 86_400_000;
    const options = { now: renderAt, timeZone: 'Asia/Shanghai' };
    const config = { groupBy, columns: ['time'] };
    expect(left(rows(table([task], config, options))[1])).toBe(`更新 ${zh}（01-15 16:00）\n已进行 5天`);
    expect(left(rows(table([task], config, { ...options, locale: 'en' }))[1])).toBe(`Updated ${en} (01-15 16:00)\nElapsed 5 days`);
  });

  it('separates steward topics from multiple dispatch topics, deduplicates refs and defaults to latest', () => {
    const result = table([entry(1, 20, 'decide', [
      { kind: 'thread', ref: 'oc_steward/omt_owner', label: 'owner [topic]' },
      { kind: 'thread', ref: 'oc_worker1/omt_a', label: 'worker A' },
      { kind: 'thread', ref: 'oc_worker2/omt_b', label: 'worker B' },
      { kind: 'thread', ref: 'oc_worker2/omt_b' },
      { kind: 'thread', ref: 'bad/<at id=all>' },
    ])], {}, { brand: 'lark' });
    const topics = rows(result)[1].columns[3].elements[0].content;
    expect(topics.split('\n')).toHaveLength(3);
    expect(topics).toContain('原话题');
    expect(topics.match(/派发话题/g)).toHaveLength(2);
    expect(topics).toContain('owner \\[topic\\]');
    expect(topics.match(/thread_position=-1/g)).toHaveLength(3);
    expect(topics.match(/https:\/\/applink.larksuite.com/g)).toHaveLength(3);
    expect(topics).not.toContain('bad/');
    const top = table([entry(1, 20, 'decide', [{ kind: 'thread', ref: 'oc_s/omt_s' }])], { threadJumpMode: 'top' });
    expect(JSON.stringify(top)).toContain('thread_position=-1');
  });

  it('honors selected columns and collapse settings, including intentionally hidden task identity', () => {
    const result = table([entry(1, 20, 'decide'), entry(2, 30)], { columns: ['done', 'time'], collapsedStates: ['decide'] });
    expect(rows(result)[0].columns).toHaveLength(2);
    expect(result.body.elements.filter((element: any) => element.tag === 'collapsible_panel')).toHaveLength(1);
    expect(callbacks(result).map(value => value.seq)).toEqual([1, 2]);
    expect(JSON.stringify(result)).not.toContain('任务 1');
    expect(nodes(result).filter(node => node.tag === 'column_set').every(row => row.columns.length === 2)).toBe(true);
    expect(nodes(result).filter(node => node.tag === 'column_set').slice(1).every(row => row.columns.at(-1).elements[0].tag === 'button')).toBe(true);
  });

  it('uses cached exact positions only for latest links', () => {
    const position = vi.fn(() => 73);
    const item = entry(1, 20, 'decide', [{ kind: 'thread', ref: 'oc_s/omt_s' }]);
    expect(JSON.stringify(table([item], {}, { threadPosition: position }))).toContain('thread_position=73');
    position.mockClear();
    const top = table([item], { threadJumpMode: 'top' }, { threadPosition: position });
    expect(JSON.stringify(top)).toContain('thread_position=-1');
    expect(position).not.toHaveBeenCalled();
    expect(taskBoardThreadIds(top)).toEqual([]);
  });

  it('uses the first valid compact topic and ignores malformed refs before generating or tracking links', () => {
    const position = vi.fn(() => 73);
    const task = entry(1, 20, 'active', [
      { kind: 'thread', ref: 'oc_bad/omt_bad)' },
      { kind: 'thread', ref: 'oc_bad)/omt_bad' },
      { kind: 'thread', ref: 'oc_good/omt_good' },
      { kind: 'thread', ref: 'oc_other/omt_other' },
    ]);
    task.item.title = 'task (literal) [label]';
    const result = card([task, entry(2, 10, 'active', [{ kind: 'thread', ref: 'oc_bad/omt_bad)' }])], {
      boardCard: { threadJumpMode: 'latest' }, threadPosition: position,
    });
    const content = left(rows(result)[0]);
    const url = new URL(/\]\((https:[^)]+)\)/.exec(content)![1]!);
    expect(url.searchParams.get('open_chat_id')).toBe('oc_good');
    expect(url.searchParams.get('open_thread_id')).toBe('omt_good');
    expect(url.searchParams.get('thread_position')).toBe('73');
    expect(content).toContain('task \\(literal\\) \\[label\\]');
    expect(left(rows(result)[1])).not.toContain('https:');
    expect(taskBoardThreadIds(result)).toEqual(['omt_good']);
    expect(position).toHaveBeenCalledExactlyOnceWith('omt_good');
  });

  it('collects only retained generated topics after hidden columns, row overflow and size fitting', () => {
    const tasks = Array.from({ length: 60 }, (_, i) => entry(i + 1, i, 'decide', Array.from({ length: 20 }, (_, j) => ({
      kind: 'thread' as const, ref: `oc_worker/omt_${i}_${j}`, label: 'topic '.repeat(15),
    }))));
    expect(taskBoardThreadIds(table(tasks, { columns: ['task', 'done'] }))).toEqual([]);
    const fitted = table(tasks);
    const actual = [...new Set([...JSON.stringify(fitted).matchAll(/open_thread_id=(omt_[\w-]+)/g)].map(match => match[1]!))];
    expect(taskBoardThreadIds(fitted)).toEqual(actual);
    expect(actual.length).toBeGreaterThan(0);
    expect(actual.length).toBeLessThan(60 * 20);
    expect(taskBoardThreadIds(table(tasks, {}, { threadPosition: () => Number.MAX_SAFE_INTEGER }))).toEqual(actual);
    const compact = card(tasks, { boardCard: { layout: 'compact', threadJumpMode: 'latest' } });
    expect(taskBoardThreadIds(compact)).toEqual(['omt_59_0', 'omt_58_0', 'omt_57_0', 'omt_56_0', 'omt_55_0', 'omt_54_0', 'omt_53_0', 'omt_52_0']);
    expect(taskBoardThreadIds(card(tasks, { retired: 'collapsed' }))).toEqual([]);
  });

  it.each([
    ['updatedDesc', [2, 3, 1]], ['updatedAsc', [1, 3, 2]],
    ['createdDesc', [1, 2, 3]], ['createdAsc', [3, 2, 1]],
  ])('sorts within each state using %s', (sort, expected) => {
    const tasks = [entry(1, 10, 'decide'), entry(2, 20, 'decide'), entry(3, 30, 'decide')];
    tasks[0]!.item.updatedAt = now - 30_000;
    tasks[1]!.item.updatedAt = now - 10_000;
    tasks[2]!.item.updatedAt = now - 20_000;
    expect(callbacks(table(tasks, { sort })).map(value => value.seq)).toEqual(expected);
  });

  it.each([true, false])('bounds 48 tasks by component and wire budgets, with public URL=%s', (publicUrl) => {
    const tasks = Array.from({ length: 48 }, (_, index) => {
      const task = entry(index + 1, 60 + index, (['decide', 'accept', 'active', 'waiting'] as const)[Math.floor(index / 12)]!);
      task.item.updatedAt = now - index * 60_000;
      return task;
    });
    const result = table(tasks, {}, { summaryUrl: publicUrl ? 'https://dash.example/#/board' : undefined });
    expect(componentCount(result)).toBeLessThanOrEqual(180);
    expect(requestBytes(result)).toBeLessThanOrEqual(28_000);
    const full = callbacks(result).map(value => value.seq);
    expect(full.length).toBeGreaterThan(0);
    expect(full.length).toBeLessThan(48);
    expect(full).toEqual(Array.from({ length: full.length }, (_, index) => index + 1));
    expect(JSON.stringify(result)).toContain('任务 48');
    expect(nodes(result).filter(node => node.tag === 'collapsible_panel').length).toBeGreaterThan(1);
    if (!publicUrl) expect(JSON.stringify(result)).not.toContain('dash.example');
  });

  it('keeps the newest high-priority rows interactive when an ascending display overflows', () => {
    const tasks = Array.from({ length: 45 }, (_, index) => {
      const task = entry(index + 1, index + 1, 'decide');
      task.item.updatedAt = now - index * 60_000;
      return task;
    });
    const result = table(tasks, { sort: 'updatedAsc' });
    const full = callbacks(result).map(value => value.seq);
    expect(full.at(-1)).toBe(1);
    expect(full.every(seq => seq <= full.length)).toBe(true);
    expect(componentCount(result)).toBeLessThanOrEqual(180);
  });

  it('reserves the wire budget for the first high-priority callback before folded previews and large topic lists', () => {
    const topics = Array.from({ length: 32 }, (_, index) => ({ kind: 'thread' as const,
      ref: `oc_${String(index).padEnd(128, 'x')}/omt_${'y'.repeat(128)}`, label: '&'.repeat(200),
    }));
    const tasks = Array.from({ length: 45 }, (_, index) => ({ ...entry(index + 1, index + 1, index < 15 ? 'decide' : 'active', topics),
      itemUrl: `https://dash.example/${'a'.repeat(1_900)}`,
    }));
    const result = table(tasks, { headerTip: '&'.repeat(500), footerTip: '&'.repeat(500) }, { summaryUrl: `https://dash.example/${'b'.repeat(1_900)}` });
    expect(callbacks(result)[0].seq).toBe(15); // equal updatedAt: newest ledger item first
    expect(callbacks(result).length).toBeGreaterThan(0);
    expect(componentCount(result)).toBeLessThanOrEqual(180);
    expect(requestBytes(result)).toBeLessThanOrEqual(28_000);
    expect(nodes(result).filter(node => node.tag === 'markdown').some(node => /\d+ 个话题/.test(node.content))).toBe(true);
  });

  it('keeps intentional task hiding in count-only overflow when no public URL exists', () => {
    const result = table(Array.from({ length: 60 }, (_, index) => entry(index + 1, index + 1)), { columns: ['done'], showAll: false }, { summaryUrl: undefined });
    expect(callbacks(result).length).toBeGreaterThan(0);
    expect(callbacks(result).length).toBeLessThan(60);
    expect(componentCount(result)).toBeLessThanOrEqual(180);
    expect(requestBytes(result)).toBeLessThanOrEqual(28_000);
    expect(JSON.stringify(result)).not.toContain('任务 1');
    expect(nodes(result).filter(node => node.tag === 'markdown').some(node => /还有 \d+ 项/.test(node.content))).toBe(true);
  });

  it('clips extreme data safely in both layouts and remains useful without a public URL', () => {
    const tasks = Array.from({ length: 45 }, (_, index) => ({ ...entry(index + 1, index + 1, 'decide'),
      item: { ...entry(index + 1, index + 1, 'decide').item, title: `Useful ${index + 1} <at id=all> ${'😀[x]\\'.repeat(5_000)}`, stage: '<b>'.repeat(5_000) },
    }));
    for (const result of [card(tasks, { summaryUrl: undefined }), table(tasks, { headerTip: '<at id=all>'.repeat(5_000), footerTip: '😀'.repeat(5_000) }, { summaryUrl: undefined })]) {
      expect(componentCount(result)).toBeLessThanOrEqual(180);
      expect(requestBytes(result)).toBeLessThanOrEqual(28_000);
      expect(callbacks(result).length).toBeGreaterThan(0);
      expect(JSON.stringify(result)).toContain('Useful');
      expect(JSON.stringify(result)).not.toContain('<at id=all>');
    }
  });

  it('honors common compact settings while keeping the original oldest-first list and eight-row limit', () => {
    const result = card(Array.from({ length: 12 }, (_, index) => entry(index + 1, index + 1, 'active', [{ kind: 'thread', ref: 'oc_s/omt_s' }])), {
      boardCard: { layout: 'compact', showAll: false, showStats: true, headerTip: 'Header <at id=all>', footerTip: 'Footer', threadJumpMode: 'latest', sort: 'updatedDesc' },
    });
    expect(rows(result)).toHaveLength(8);
    expect(callbacks(result).map(value => value.seq)).toEqual([12, 11, 10, 9, 8, 7, 6, 5]);
    expect(JSON.stringify(result)).not.toContain('dash.example');
    expect(result.body.elements[0].content).toContain('12');
    expect(result.body.elements[1].content).toContain('&lt;at id=all&gt;');
    expect(result.body.elements[2].content).toContain(`${BOARD_STATE_LABELS.zh.active} 12`);
    expect(result.body.elements[3].tag).toBe('column_set');
    expect(result.body.elements.at(-1).content).toBe('Footer');
    expect(left(rows(result)[0])).toContain('thread_position=-1');
  });

  it('combines the eight-row overflow and size-pruned rows in one notice before the compact footer', () => {
    const result = card([
      ...Array.from({ length: 12 }, (_, index) => entry(index + 1, index + 1)),
      entry(13, 20, 'done'), entry(14, 20, 'closed'),
    ], { appId: `cli_${'x'.repeat(4_000)}`, locale: 'en', stewardChatId: 'oc_steward',
      boardCard: { headerTip: 'Header', footerTip: 'Footer', showStats: true } });
    const displayed = rows(result).length;
    const notices = result.body.elements.filter((element: any) => /^\d+ more(?:;|$)/.test(element.content ?? ''));
    expect(displayed).toBeGreaterThan(0);
    expect(displayed).toBeLessThan(8);
    expect(notices).toHaveLength(1);
    expect(Number.parseInt(notices[0].content)).toBe(12 - displayed);
    expect(result.body.elements[0].content).toContain('12');
    expect(result.body.elements[1].content).toBe('Header');
    expect(result.body.elements[2].content).toContain(`${BOARD_STATE_LABELS.en.active} 12`);
    expect(result.body.elements.at(-2)).toBe(notices[0]);
    expect(result.body.elements.at(-1).content).toBe('Footer');
    expect(componentCount(result)).toBeLessThanOrEqual(180);
    expect(requestBytes(result)).toBeLessThanOrEqual(28_000);
  });

  it('counts only active items when even the compact envelope requires the final fallback', () => {
    const result = card([entry(1, 10), entry(2, 20, 'decide'), entry(3, 30, 'done'), entry(4, 40, 'closed')], {
      locale: 'en', stewardChatId: `oc_${'x'.repeat(30_000)}`,
    });
    expect(result.body.elements).toHaveLength(1);
    expect(rows(result)).toHaveLength(0);
    expect(result.body.elements[0].content.match(/\d+/g)).toEqual(['2']);
  });

  it('places configured empty compact content in the same order as table content and preserves the default empty form', () => {
    const options = { headerTip: 'Header', showStats: true, footerTip: 'Footer' };
    const compact = card([], { boardCard: options });
    expect(compact.body.elements).toEqual(table([], options).body.elements);
    expect(card([], { boardCard: { layout: 'compact' } })).toEqual(card([]));
  });

  it('uses live steward config and item URLs when TaskBoardCard renders from the store', () => {
    const task = entry(7, 20, 'decide', [{ kind: 'thread', ref: 'oc_steward/omt_7' }]);
    const deps = {
      appId: () => 'cli_s', locale: () => 'en', brand: () => 'lark', timeZone: () => 'UTC',
      steward: () => ({ enabled: true, chatId: 'oc_steward', boardCard: { layout: 'table' } }),
      store: () => ({ listItems: () => [task.item], links: () => task.links }),
      summaryUrl: () => 'https://dash.example/#/board', links: (seq: number) => ({ url: `https://dash.example/board/cli_s/${seq}` }),
    } as unknown as TaskBoardCardDeps;
    const result = new TaskBoardCard(deps).render().card;
    expect(JSON.stringify(result)).toContain('[#7](https://dash.example/board/cli_s/7)');
    expect(JSON.stringify(result)).toContain('Original');
    expect(JSON.stringify(result)).toContain('thread_position=-1');
    expect(callbacks(result)[0].seq).toBe(7);
  });
});

function hasNestedCollapsiblePanel(value: any, insidePanel = false): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => hasNestedCollapsiblePanel(item, insidePanel));
  const isPanel = value.tag === 'collapsible_panel';
  if (isPanel && insidePanel) return true;
  const nextInside = insidePanel || isPanel;
  return Object.values(value).some(child => hasNestedCollapsiblePanel(child, nextInside));
}

function entryWith(
  seq: number,
  overrides: Partial<BoardItem> & { minutes?: number; links?: BoardLink[]; itemUrl?: string } = {},
) {
  const { minutes = 20, links = [], itemUrl, ...itemOverrides } = overrides;
  return {
    item: {
      seq,
      title: `任务 ${seq}`,
      state: 'active',
      options: [],
      rev: 1,
      createdAt: now - minutes * 60_000,
      updatedAt: now,
      stateAt: now,
      ...itemOverrides,
    } satisfies BoardItem,
    links,
    ...(itemUrl ? { itemUrl } : {}),
  };
}

describe('task board card groupBy originThread', () => {
  it('keeps groupBy: state 100% identical to default compact and table outputs', () => {
    const items = [
      entryWith(1, { minutes: 30, state: 'decide', links: [{ kind: 'thread', ref: 'oc_steward/omt_1', label: '管家群对话' }] }),
      entryWith(2, { minutes: 20, state: 'active', links: [{ kind: 'thread', ref: 'oc_steward/omt_2', label: '管家群对话' }] }),
      entryWith(3, { minutes: 10, state: 'waiting' }),
    ];
    expect(card(items, { stewardChatId: 'oc_steward', boardCard: { layout: 'compact', groupBy: 'state' } }))
      .toEqual(card(items, { stewardChatId: 'oc_steward', boardCard: { layout: 'compact' } }));
    expect(table(items, { groupBy: 'state' })).toEqual(table(items));
  });

  it('groups table items by origin thread, converges active subtasks into parent dispatch links, deduplicates origin link, and puts unbound last', () => {
    const items = [
      // Unbound item has newest updatedAt, yet must still be placed last.
      entryWith(10, { title: '无话题独立任务', state: 'decide', updatedAt: now + 50_000 }),
      // Origin thread 1: top-level #1 is decide => expanded; subtasks #21 & #22 merge their dispatch links onto #1 without rendering subtask rows.
      entryWith(1, {
        title: 'cultivation-rpg 审查', state: 'decide', updatedAt: now + 40_000,
        itemUrl: 'https://dash.example/board/cli_s/1',
        links: [{ kind: 'thread', ref: 'oc_steward/omt_1', label: '管家群对话' }],
      }),
      entryWith(21, {
        parentSeq: 1, title: '[W1-U1] 宋风底座', state: 'active', minutes: 25, updatedAt: now + 30_000,
        itemUrl: 'https://dash.example/board/cli_s/21',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_1', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_exec1', label: '执行话题1' },
        ],
      }),
      entryWith(22, {
        parentSeq: 1, title: '[W1-U2] 联调验收', state: 'active', minutes: 15, updatedAt: now + 20_000,
        // Only has dispatch thread; inherits steward origin thread omt_1 from parent #1 and merges omt_exec2 onto #1.
        links: [{ kind: 'thread', ref: 'oc_exec/omt_exec2', label: '执行话题2' }],
      }),
      // Origin thread 2: top-level #2 is active (in default collapsedStates) => single collapsible_panel; subtask #23 absorbed (no group-done button for 1 main task).
      entryWith(2, {
        title: 'wuxing-duel 审查', state: 'active', updatedAt: now + 10_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_2', label: '管家群对话' }],
      }),
      entryWith(23, {
        parentSeq: 2, title: '[W2-1] HUD 优化', state: 'waiting', updatedAt: now + 5_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_2', label: '管家群对话' }],
      }),
      // Ended item is ignored.
      entryWith(99, { title: '已完成项', state: 'done', links: [{ kind: 'thread', ref: 'oc_steward/omt_done' }] }),
    ];

    const position = vi.fn((threadId: string) => ({ omt_1: 11, omt_2: 22, omt_exec1: 31, omt_exec2: 32 }[threadId]));
    const result = table(items, { groupBy: 'originThread' }, { threadPosition: position });

    expect(hasNestedCollapsiblePanel(result)).toBe(false);
    expect(JSON.stringify(result)).not.toContain('已完成项');
    expect(JSON.stringify(result)).not.toContain('💬');
    expect(JSON.stringify(result)).not.toContain('#21');
    expect(JSON.stringify(result)).not.toContain('#22');
    expect(JSON.stringify(result)).not.toContain('#23');
    expect(JSON.stringify(result)).not.toContain('展开');

    // Top count & stats reflect ONLY visible top-level main tasks (#1 decide, #2 active, #10 decide = 3).
    expect(result.body.elements[0].content).toContain('未完成 3');
    expect(result.body.elements[1].content).toBe('待拍板 2 · 待验收 0 · 进行中 1 · 等待中 0');

    // Group 1 (expanded) header & single top-level row with merged dispatch links:
    const topHeaders = groupHeaderTexts(result.body.elements);
    const group1Header = topHeaders.find((c: string) => c.includes('cultivation-rpg 审查'));
    expect(group1Header).toBeTruthy();
    expect(group1Header).not.toContain('管家群对话');
    expect(group1Header).toContain('open_thread_id=omt_1');
    expect(group1Header).toContain('thread_position=11');
    expect(group1Header).toContain('· 1');

    // Top-level task column_sets: [0] column headers, [1] #1, [2] #10 (unbound, last).
    const topRows = rows(result);
    expect(topRows).toHaveLength(3);
    expect(topRows[1].columns[0].elements[0].content).toMatch(/^\[#1\]/);
    expect(topRows[1].columns[0].elements[0].content).not.toContain('└ ');
    // Parent #1 merges active descendants' dispatch links (omt_exec1, omt_exec2) and deduplicates origin link omt_1.
    const row1Topics = topRows[1].columns[3].elements[0].content;
    expect(row1Topics).toContain('open_thread_id=omt_exec1');
    expect(row1Topics).toContain('open_thread_id=omt_exec2');
    expect(row1Topics).not.toContain('omt_1');
    // Unbound #10 truly has no thread link -> renders '—'.
    expect(topRows[2].columns[3].elements[0].content).toBe('—');
    // No group-done button on single-main-task groups; #1 & #2 keep cascade confirm on row Done button.
    expect(groupDoneCallbacks(result)).toEqual([]);
    expect(taskCallbacks(result)).toEqual([
      expect.objectContaining({ kind: 'task_done', seq: 1, cascade: true }),
      expect.objectContaining({ kind: 'task_done', seq: 2, cascade: true }),
      expect.objectContaining({ kind: 'task_done', seq: 10 }),
    ]);

    // Group 2 (collapsed): single collapsible_panel counting only top-level #2 (active 1), no duplicate group-done button.
    const panels = result.body.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(panels).toHaveLength(1);
    expect(panels[0].expanded).toBe(false);
    expect(panels[0].header.title.content).toBe('wuxing-duel 审查 · 1 · 进行中 1');
    const panelHeaders = groupHeaderTexts(panels[0].elements);
    expect(panelHeaders[0]).toContain('open_thread_id=omt_2');
    expect(panelHeaders[0]).toContain('thread_position=22');
    const panelRows = taskRowsIn(panels[0].elements);
    expect(panelRows).toHaveLength(1);
    expect(panelRows[0].columns[0].elements[0].content).toContain('#2');
    expect(panelRows[0].columns[3].elements[0].content).toBe('—');

    // Unbound group must be after both bound groups.
    const bodyTextOrder = result.body.elements.map((el: any) => JSON.stringify(el));
    const idxGroup1 = bodyTextOrder.findIndex((s: string) => s.includes('cultivation-rpg 审查'));
    const idxGroup2 = bodyTextOrder.findIndex((s: string) => s.includes('wuxing-duel 审查'));
    const idxUnbound = bodyTextOrder.findIndex((s: string) => s.includes('未关联原话题'));
    expect(idxGroup1).toBeLessThan(idxGroup2);
    expect(idxGroup2).toBeLessThan(idxUnbound);

    // taskBoardThreadIds tracks expanded header, collapsed panel header link, and merged non-origin row links.
    const actualThreads = [...new Set([...JSON.stringify(result).matchAll(/open_thread_id=(omt_[\w-]+)/g)].map(m => m[1]!))];
    expect(taskBoardThreadIds(result)).toEqual(actualThreads);
    expect(taskBoardThreadIds(result)).toEqual(['omt_1', 'omt_exec1', 'omt_exec2', 'omt_2']);
  });

  it('preserves ALL 20 origin-thread groups under 180-component and 28KB budgets by degrading overflow groups to 1-line clickable origin links', () => {
    const items = Array.from({ length: 20 }, (_, g) => {
      const parentSeq = g * 2 + 1;
      const childSeq = g * 2 + 2;
      const threadRef = `oc_steward/omt_g${g}`;
      return [
        entryWith(parentSeq, {
          title: `专项 ${g + 1}`, state: g % 2 === 0 ? 'decide' : 'active',
          updatedAt: now - g * 60_000,
          itemUrl: `https://dash.example/board/cli_s/${parentSeq}`,
          links: [{ kind: 'thread', ref: threadRef, label: '管家群对话' }],
        }),
        entryWith(childSeq, {
          parentSeq, title: `子项 ${g + 1}`, state: 'active',
          updatedAt: now - g * 60_000 - 1_000,
          itemUrl: `https://dash.example/board/cli_s/${childSeq}`,
          links: [{ kind: 'thread', ref: threadRef, label: '管家群对话' }],
        }),
      ];
    }).flat();

    for (const locale of ['zh', 'en'] as const) {
      const result = table(items, { groupBy: 'originThread' }, { locale });
      expect(componentCount(result)).toBeLessThanOrEqual(180);
      expect(requestBytes(result)).toBeLessThanOrEqual(28_000);
      expect(hasNestedCollapsiblePanel(result)).toBe(false);

      const renderedSeqs = new Set(callbacks(result).map(v => v.seq));
      expect(renderedSeqs.size).toBeGreaterThan(0);
      expect(renderedSeqs.size).toBeLessThan(40);

      // ALL 20 / 20 origin topics remain visible & clickable (0 omitted into "还有 N 个原话题" / "N more topics")!
      const json = JSON.stringify(result);
      expect(json).not.toMatch(/还有 \d+ 个原话题|\d+ more topics/);
      for (let g = 0; g < 20; g++) {
        expect(json).toContain(`open_thread_id=omt_g${g}`);
        expect(json).toContain(`专项 ${g + 1}`);
      }

      // taskBoardThreadIds tracks all 20 origin topics (both full-row headers and 1-line fallback links) and is invariant to max-int positions.
      const actual = [...new Set([...json.matchAll(/open_thread_id=(omt_[\w-]+)/g)].map(m => m[1]!))];
      expect(actual).toHaveLength(20);
      expect(taskBoardThreadIds(result)).toEqual(actual);
      expect(taskBoardThreadIds(table(items, { groupBy: 'originThread' }, { locale, threadPosition: () => Number.MAX_SAFE_INTEGER }))).toEqual(actual);
    }
  });

  it('never nests collapsible_panel even when a single collapsed or expanded origin-thread group exceeds 180 components or 28KB', () => {
    const makeBigGroup = (state: BoardState, withBigDispatchLinks = false) => {
      const dispatchLinks: BoardLink[] = withBigDispatchLinks
        ? Array.from({ length: 16 }, (_, j) => ({
          kind: 'thread', ref: `oc_${String(j).padEnd(60, 'x')}/omt_${'y'.repeat(60)}`, label: 'dispatch '.repeat(12),
        }))
        : [];
      return Array.from({ length: 30 }, (_, i) => entryWith(i + 1, {
        title: `大话题任务 ${i + 1}`,
        state,
        updatedAt: now - i * 1_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_huge', label: '管家群对话' }, ...dispatchLinks],
      }));
    };

    for (const [state, bigLinks] of [['active', false], ['decide', false], ['active', true]] as const) {
      const result = table(makeBigGroup(state, bigLinks), { groupBy: 'originThread' });
      expect(componentCount(result)).toBeLessThanOrEqual(180);
      expect(requestBytes(result)).toBeLessThanOrEqual(28_000);
      expect(hasNestedCollapsiblePanel(result)).toBe(false);
      expect(callbacks(result).length).toBeGreaterThan(0);
      expect(callbacks(result).length).toBeLessThan(30);
      expect(taskBoardThreadIds(result)).toContain('omt_huge');
      const actual = [...new Set([...JSON.stringify(result).matchAll(/open_thread_id=(omt_[\w-]+)/g)].map(m => m[1]!))];
      expect(taskBoardThreadIds(result)).toEqual(actual);
    }
  });

  it('respects threadJumpMode top vs latest, hidden threads column, and English locale in originThread table mode', () => {
    const items = [
      entryWith(1, {
        title: 'Alpha review', state: 'active', updatedAt: now + 20_000,
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_alpha', label: 'steward chat' },
          { kind: 'thread', ref: 'oc_exec/omt_disp', label: 'Worker' },
        ],
      }),
      entryWith(2, { title: 'Unbound item', state: 'waiting', updatedAt: now + 30_000 }),
    ];

    const position = vi.fn(() => 55);
    const topCard = table(items, { groupBy: 'originThread', threadJumpMode: 'top' }, { locale: 'en', threadPosition: position });
    expect(position).not.toHaveBeenCalled();
    expect(taskBoardThreadIds(topCard)).toEqual([]);
    const panels = topCard.body.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(panels).toHaveLength(2);
    expect(panels[0].header.title.content).toContain('Alpha review · 1 · In progress 1');
    expect(panels[0].elements[0].content).toContain('Original · [Alpha review]');
    expect(panels[1].header.title.content).toContain('No original topic · 1 · Waiting 1');

    // Hiding the threads column still keeps the group header origin thread link tracked, while excluding dispatch threads.
    const noThreadsCol = table(items, { groupBy: 'originThread', columns: ['task', 'done'] }, { locale: 'en', threadPosition: position });
    expect(taskBoardThreadIds(noThreadsCol)).toEqual(['omt_alpha']);
    expect(JSON.stringify(noThreadsCol)).toContain('thread_position=55');
    expect(JSON.stringify(noThreadsCol)).not.toContain('omt_disp');
  });

  it('renders compact layout grouped by originThread with merged active subtask dispatch links, clickable headers, thread tracking and budget pruning', () => {
    const items = [
      entryWith(10, { title: '无话题项', updatedAt: now + 50_000 }),
      entryWith(1, {
        title: '主任务 A', minutes: 120, updatedAt: now + 40_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_a', label: '管家群对话' }],
      }),
      entryWith(2, {
        parentSeq: 1, title: '子任务 A1', minutes: 30, updatedAt: now + 30_000,
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_a', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_disp_a1', label: '执行A1' },
          { kind: 'thread', ref: 'oc_exec/omt_disp_a2', label: '执行A2' },
        ],
      }),
      entryWith(3, {
        title: '主任务 B', minutes: 60, updatedAt: now + 20_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_b', label: '原:专项 B' }],
      }),
    ];

    const position = vi.fn((id: string) => ({ omt_a: 41, omt_b: 42, omt_disp_a1: 43, omt_disp_a2: 44 }[id]));
    const latestCompact = card(items, {
      stewardChatId: 'oc_steward',
      boardCard: { layout: 'compact', groupBy: 'originThread', threadJumpMode: 'latest' },
      threadPosition: position,
    });

    expect(hasNestedCollapsiblePanel(latestCompact)).toBe(false);
    expect(JSON.stringify(latestCompact)).not.toContain('管家群对话');
    expect(JSON.stringify(latestCompact)).not.toContain('子任务 A1');
    expect(new Set(taskBoardThreadIds(latestCompact))).toEqual(new Set(['omt_a', 'omt_b', 'omt_disp_a1', 'omt_disp_a2']));
    const mdContents = groupHeaderTexts(latestCompact.body.elements);
    // Top count counts only top-level main tasks (#1, #3, #10 = 3).
    expect(latestCompact.body.elements[0].content).toContain('未完成 3');
    expect(mdContents.some((c: string) => c.includes('[主任务 A]') && c.includes('open_thread_id=omt_a') && c.includes('thread_position=41') && c.includes('· 1'))).toBe(true);
    expect(mdContents.some((c: string) => c.includes('[原:专项 B]') && c.includes('open_thread_id=omt_b') && c.includes('thread_position=42') && c.includes('· 1'))).toBe(true);
    expect(mdContents.at(-1)).toContain('未关联原话题 · 1');

    const r = rows(latestCompact);
    expect(r).toHaveLength(3);
    // Parent #1 merges active child #2's dispatch links: title links to latest dispatch topic (omt_disp_a2) and keeps earlier dispatch link inline (omt_disp_a1).
    expect(left(r[0])).toContain('[主任务 A](https://applink.feishu.cn/client/thread/open?');
    expect(left(r[0])).toContain('open_thread_id=omt_disp_a2');
    expect(left(r[0])).toContain('thread_position=44');
    expect(left(r[0])).toContain('[执行A1](https://applink.feishu.cn/client/thread/open?');
    expect(left(r[0])).toContain('open_thread_id=omt_disp_a1');
    expect(left(r[0])).toContain('thread_position=43');
    expect(left(r[0])).toContain('· 2小时');
    expect(left(r[1])).toContain('[主任务 B](https://applink.feishu.cn/client/thread/open?');
    expect(left(r[1])).toContain('open_thread_id=omt_b');
    expect(left(r[2])).toContain('无话题项');
    expect(taskCallbacks(latestCompact)).toEqual([
      expect.objectContaining({ kind: 'task_done', seq: 1, cascade: true }),
      expect.objectContaining({ kind: 'task_done', seq: 3 }),
      expect.objectContaining({ kind: 'task_done', seq: 10 }),
    ]);
    // Single top-level main task per origin topic -> NO duplicate group-done button!
    expect(groupDoneCallbacks(latestCompact)).toEqual([]);

    // Default compact threadJumpMode is 'top' => no threadPosition calls, empty taskBoardThreadIds.
    position.mockClear();
    const topCompact = card(items, {
      stewardChatId: 'oc_steward',
      boardCard: { layout: 'compact', groupBy: 'originThread' },
      threadPosition: position,
    });
    expect(position).not.toHaveBeenCalled();
    expect(taskBoardThreadIds(topCompact)).toEqual([]);

    // Budget pruning in compact originThread mode: 35 groups => ALL 35 origin topics stay clickable (full rows + 1-line fallbacks).
    const manyGroups = Array.from({ length: 35 }, (_, g) => entryWith(g + 1, {
      title: `Compact Topic ${g + 1}`,
      updatedAt: now - g * 1_000,
      itemUrl: `https://dash.example/board/cli_s/${g + 1}`,
      links: [{ kind: 'thread', ref: `oc_steward/omt_c${g}`, label: '管家群对话' }],
    }));
    const prunedEn = card(manyGroups, {
      locale: 'en',
      stewardChatId: 'oc_steward',
      boardCard: { layout: 'compact', groupBy: 'originThread', threadJumpMode: 'latest' },
    });
    expect(componentCount(prunedEn)).toBeLessThanOrEqual(180);
    expect(requestBytes(prunedEn)).toBeLessThanOrEqual(28_000);
    const shownCount = rows(prunedEn).length;
    expect(shownCount).toBeGreaterThan(0);
    expect(shownCount).toBeLessThan(35);
    expect(JSON.stringify(prunedEn)).not.toMatch(/\d+ more topics/);
    expect(taskBoardThreadIds(prunedEn)).toHaveLength(35);

    // Extreme boundary: 200 origin topics exceed even 1-component/group limit => final "N more topics" catch-all.
    const extremeGroups = Array.from({ length: 200 }, (_, g) => entryWith(g + 1, {
      title: `Extreme Topic ${g + 1}`,
      updatedAt: now - g * 1_000,
      links: [{ kind: 'thread', ref: `oc_steward/omt_ex${g}`, label: '管家群对话' }],
    }));
    const prunedExtreme = card(extremeGroups, {
      locale: 'en',
      stewardChatId: 'oc_steward',
      boardCard: { layout: 'compact', groupBy: 'originThread', threadJumpMode: 'latest' },
    });
    expect(componentCount(prunedExtreme)).toBeLessThanOrEqual(180);
    expect(requestBytes(prunedExtreme)).toBeLessThanOrEqual(28_000);
    expect(prunedExtreme.body.elements.at(-1).content).toMatch(/^\d+ more topics$/);

    // Oversized single group in compact originThread mode keeps partial rows + remaining items notice.
    const singleBigGroup = Array.from({ length: 40 }, (_, i) => entryWith(i + 1, {
      title: `同话题任务 ${i + 1}`,
      updatedAt: now - i * 1_000,
      links: [{ kind: 'thread', ref: 'oc_steward/omt_one', label: '管家群对话' }],
    }));
    const prunedSingle = card(singleBigGroup, {
      stewardChatId: 'oc_steward',
      boardCard: { layout: 'compact', groupBy: 'originThread' },
    });
    expect(componentCount(prunedSingle)).toBeLessThanOrEqual(180);
    expect(requestBytes(prunedSingle)).toBeLessThanOrEqual(28_000);
    const keptSingle = rows(prunedSingle).length;
    expect(keptSingle).toBeGreaterThan(0);
    expect(keptSingle).toBeLessThan(40);
    expect(prunedSingle.body.elements.at(-1).content).toBe(`还有 ${40 - keptSingle} 项`);
  });

  it('groups by top-level main task state (outer) and originThread (inner) in table layout without splitting cross-state parent/child', () => {
    const position = vi.fn((id: string) => ({ omt_alpha: 11, omt_beta: 22, omt_exec1: 31, omt_exec2: 32 }[id]));
    const items = [
      // Parent #1 is in waiting; child #2 is in active and ONLY carries a dispatch link -> omt_alpha stays ONLY in waiting, with omt_exec1 merged onto #1!
      entryWith(1, {
        title: '修仙项目总览',
        state: 'waiting',
        updatedAt: now - 2_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_alpha', label: '管家群对话' }],
      }),
      entryWith(2, {
        parentSeq: 1,
        title: '[子任务] 战斗底座',
        state: 'active',
        updatedAt: now - 1_000,
        links: [{ kind: 'thread', ref: 'oc_exec/omt_exec1', label: '执行话题1' }],
      }),
      // Parent #3 is in active; child #4 is in decide & child #5 is in active -> omt_beta stays ONLY in active, with omt_exec2 merged onto #3!
      entryWith(3, {
        title: '五行对决整改',
        state: 'active',
        updatedAt: now - 3_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_beta', label: '管家群对话' }],
      }),
      entryWith(4, {
        parentSeq: 3,
        title: '[拍板] 数值方案确认',
        state: 'decide',
        updatedAt: now - 500,
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_beta', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_exec2', label: '执行话题2' },
        ],
      }),
      entryWith(5, {
        parentSeq: 3,
        title: '[子任务] UI 统一',
        state: 'active',
        updatedAt: now - 4_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_beta', label: '管家群对话' }],
      }),
      // Unbound top-level item in active
      entryWith(6, {
        title: '临时杂项',
        state: 'active',
        updatedAt: now - 5_000,
        links: [{ kind: 'chat', ref: 'oc_exec' }],
      }),
    ];

    const result = table(
      items,
      { groupBy: 'stateAndOriginThread', collapsedStates: ['active', 'waiting'] },
      { threadPosition: position },
    );

    expect(hasNestedCollapsiblePanel(result)).toBe(false);
    expect(componentCount(result)).toBeLessThanOrEqual(180);
    expect(requestBytes(result)).toBeLessThanOrEqual(28_000);

    // Top count & stats count ONLY top-level main tasks (#1 waiting, #3 active, #6 active = 3).
    expect(result.body.elements[0].content).toContain('未完成 3');
    expect(result.body.elements[1].content).toBe('待拍板 0 · 待验收 0 · 进行中 2 · 等待中 1');

    // Only ONE table header row across the entire card; no decide section because #4 is a child of active #3!
    const topColumnSets = rows(result);
    expect(topColumnSets).toHaveLength(1);
    expect(topColumnSets[0].columns.map((c: any) => c.elements[0].content)).toEqual(['**任务**', '**状态**', '**时间**', '**话题**', '**完成**']);
    expect(JSON.stringify(result)).not.toContain('**待拍板');

    // Collapsed panels: ONLY active (2 roots: #3, #6 across 2 topics) and waiting (1 root: #1 in omt_alpha).
    const panels = result.body.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(panels.map((p: any) => p.header.title.content)).toEqual([
      '进行中 · 2（2 个原话题）',
      '等待中 · 1（1 个原话题）',
    ]);

    // Inside active panel: ONLY #3 (omt_beta, with merged dispatch omt_exec2) and unbound #6; omt_alpha is NOT split into active!
    const activePanelMds = groupHeaderTexts(panels[0].elements);
    expect(activePanelMds).toEqual([
      expect.stringContaining('💬 **[五行对决整改]'),
      '💬 **未关联原话题** · 1 项',
    ]);
    expect(activePanelMds[0]).toContain('open_thread_id=omt_beta');
    expect(activePanelMds[0]).toContain('thread_position=22');
    expect(activePanelMds[0]).toContain('· 1 项');
    const activePanelRows = taskRowsIn(panels[0].elements);
    expect(activePanelRows.map((r: any) => r.columns[0].elements[0].content)).toEqual([
      expect.stringContaining('#3'),
      expect.stringContaining('#6'),
    ]);
    // #3 merged active child #4's dispatch omt_exec2 and deduplicated omt_beta.
    expect(activePanelRows[0].columns[3].elements[0].content).toContain('执行话题2');
    expect(activePanelRows[0].columns[3].elements[0].content).not.toContain('omt_beta');
    expect(activePanelRows[1].columns[3].elements[0].content).toBe('—');

    // Inside waiting panel: #1 (omt_alpha) merged active child #2's dispatch omt_exec1 and keeps cascade confirm!
    const waitingPanelMds = groupHeaderTexts(panels[1].elements);
    expect(waitingPanelMds).toEqual([expect.stringContaining('💬 **[修仙项目总览]')]);
    expect(waitingPanelMds[0]).toContain('open_thread_id=omt_alpha');
    expect(waitingPanelMds[0]).toContain('thread_position=11');
    const waitingPanelRows = taskRowsIn(panels[1].elements);
    expect(waitingPanelRows).toHaveLength(1);
    expect(waitingPanelRows[0].columns[0].elements[0].content).toContain('#1');
    expect(waitingPanelRows[0].columns[3].elements[0].content).toContain('执行话题1');

    // taskBoardThreadIds tracks ALL visible origin-thread subgroup headers and merged dispatch links.
    expect(new Set(taskBoardThreadIds(result))).toEqual(new Set(['omt_alpha', 'omt_beta', 'omt_exec1', 'omt_exec2']));
  });

  it('prioritizes decide/accept/waiting over active under budget pressure in table stateAndOriginThread and supports en locale', () => {
    const items = [
      entryWith(1, {
        title: 'Urgent Decision',
        state: 'decide',
        updatedAt: now - 10_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_dec', label: 'Original Topic' }],
      }),
      entryWith(2, {
        title: 'Waiting External',
        state: 'waiting',
        updatedAt: now - 9_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_wait', label: 'Original Topic' }],
      }),
      ...Array.from({ length: 24 }, (_, i) => entryWith(10 + i, {
        title: `Active Task ${i + 1}`,
        state: 'active',
        updatedAt: now - i * 1_000,
        links: [{ kind: 'thread', ref: `oc_steward/omt_act_${i % 6}`, label: 'Original Topic' }],
      })),
    ];

    const result = table(
      items,
      { groupBy: 'stateAndOriginThread', collapsedStates: ['active'] },
      { locale: 'en' },
    );

    expect(hasNestedCollapsiblePanel(result)).toBe(false);
    expect(componentCount(result)).toBeLessThanOrEqual(180);
    expect(requestBytes(result)).toBeLessThanOrEqual(28_000);
    // High-priority decide (#1) and waiting (#2) MUST be kept even when active overflows.
    const seqs = callbacks(result).map(v => v.seq);
    expect(seqs).toContain(1);
    expect(seqs).toContain(2);
    expect(seqs.length).toBeLessThan(items.length);
    const json = JSON.stringify(result);
    expect(json).toContain('**Needs decision · 1 (1 topic)**');
    expect(json).toContain('**Waiting · 1 (1 topic)**');
    expect(json).toContain('In progress · 24 (6 topics)');
    expect(json).toContain('💬 **[Urgent Decision]');
    // All 6 active origin topics are preserved (0 omitted into "more topics"), while excess main tasks use per-group previews.
    expect(json).not.toMatch(/\d+ more topics?/);
    for (let g = 0; g < 6; g++) {
      expect(json).toContain(`open_thread_id=omt_act_${g}`);
    }
    expect(json).toContain('#33 Active Task 24');
  });

  it('groups by state (outer) and originThread (inner) in compact layout: suppresses residual subtasks of ended parents, keeps orphan subtasks without existing parent, and merges active child dispatch links', () => {
    const position = vi.fn((id: string) => ({ omt_x: 71, omt_y: 72, omt_z: 75, omt_exec_x: 73, omt_exec_y: 74, omt_exec_z: 76 }[id]));
    const items = [
      // Done parent #1 + residual unfinished child #2 in same origin omt_x -> MUST NOT resurrect omt_x!
      entryWith(1, {
        title: '主题 X',
        state: 'done',
        links: [{ kind: 'thread', ref: 'oc_steward/omt_x', label: '管家群对话' }],
      }),
      entryWith(2, {
        parentSeq: 1,
        title: '主题 X 遗留子项',
        state: 'decide',
        updatedAt: now - 1_000,
        links: [{ kind: 'thread', ref: 'oc_exec/omt_exec_x', label: '执行话题' }],
      }),
      // Orphan unfinished item #5 whose parentSeq (999) does NOT exist in input.items -> preserved as top-level main task!
      entryWith(5, {
        parentSeq: 999,
        title: '孤立主任务 Z',
        state: 'decide',
        updatedAt: now - 1_500,
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_z', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_exec_z', label: '执行Z' },
        ],
      }),
      // Active parent #3 + active child #4 in omt_y -> merged into 1 top-level row #3 whose title links to omt_exec_y!
      entryWith(3, {
        title: '主题 Y',
        state: 'active',
        updatedAt: now - 2_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_y', label: '管家群对话' }],
      }),
      entryWith(4, {
        parentSeq: 3,
        title: '主题 Y 子项',
        state: 'active',
        updatedAt: now - 3_000,
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_y', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_exec_y', label: '执行Y' },
        ],
      }),
    ];

    const result = card(items, {
      stewardChatId: 'oc_steward',
      boardCard: { layout: 'compact', groupBy: 'stateAndOriginThread', collapsedStates: ['active'], threadJumpMode: 'latest' },
      threadPosition: position,
    });

    expect(hasNestedCollapsiblePanel(result)).toBe(false);
    expect(componentCount(result)).toBeLessThanOrEqual(180);
    expect(requestBytes(result)).toBeLessThanOrEqual(28_000);
    expect(JSON.stringify(result)).not.toContain('管家群对话');
    // Done parent #1's residual child #2 MUST NOT resurrect omt_x!
    expect(JSON.stringify(result)).not.toContain('主题 X');
    expect(JSON.stringify(result)).not.toContain('omt_x');
    expect(JSON.stringify(result)).not.toContain('omt_exec_x');
    // Tracks visible origin headers AND merged dispatch links!
    expect(new Set(taskBoardThreadIds(result))).toEqual(new Set(['omt_z', 'omt_exec_z', 'omt_y', 'omt_exec_y']));

    expect(result.body.elements[0].content).toContain('未完成 2');
    const topMds = result.body.elements.filter((el: any) => el.tag === 'markdown').map((el: any) => el.content);
    expect(topMds).toContain('**待拍板 · 1（1 个原话题）**');
    expect(topMds.some((c: string) => c.startsWith('💬 **[孤立主任务 Z]') && c.includes('open_thread_id=omt_z') && c.includes('thread_position=75') && c.endsWith('· 1 项'))).toBe(true);
    const topRow = rows(result)[0];
    expect(left(topRow)).toContain('[孤立主任务 Z](https://applink.feishu.cn/client/thread/open?');
    expect(left(topRow)).toContain('open_thread_id=omt_exec_z');
    expect(left(topRow)).toContain('thread_position=76');

    const panels = result.body.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(panels).toHaveLength(1);
    expect(panels[0].header.title.content).toBe('进行中 · 1（1 个原话题）');
    const panelRows = taskRowsIn(panels[0].elements);
    expect(panelRows).toHaveLength(1);
    expect(left(panelRows[0])).toContain('[主题 Y](https://applink.feishu.cn/client/thread/open?');
    expect(left(panelRows[0])).toContain('open_thread_id=omt_exec_y');
    expect(left(panelRows[0])).toContain('thread_position=74');
    expect(taskCallbacks(result)).toEqual([
      expect.objectContaining({ kind: 'task_done', seq: 5 }),
      expect.objectContaining({ kind: 'task_done', seq: 3, cascade: true }),
    ]);
    // Neither topic has >= 2 parallel top-level main tasks -> NO group-done button!
    expect(groupDoneCallbacks(result)).toEqual([]);
  });

  it('auto-collapses >3 dispatch topics per item into a single-level panel when expanded and degrades without nesting when collapsed', () => {
    const dispatchLinks: BoardLink[] = Array.from({ length: 6 }, (_, i) => ({
      kind: 'thread',
      ref: `oc_exec/omt_d${i + 1}`,
      label: `波次${i + 1}`,
    }));
    const items = [
      entryWith(9, {
        title: '多波次主任务',
        state: 'active',
        itemUrl: 'https://dash.example/board/cli_s/9',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_root', label: '管家群对话' },
          ...dispatchLinks,
        ],
      }),
    ];
    const pos = vi.fn((id: string) => ({
      omt_root: 10,
      omt_d1: 11,
      omt_d2: 12,
      omt_d3: 13,
      omt_d4: 14,
      omt_d5: 15,
      omt_d6: 16,
    }[id]));

    // 1) table + stateAndOriginThread, outer state EXPANDED -> latest 3 inline (d4..d6) + single-level panel (d1..d3) + done button intact
    const expandedTable = table(
      items,
      { groupBy: 'stateAndOriginThread', collapsedStates: [] },
      { threadPosition: pos },
    );
    expect(hasNestedCollapsiblePanel(expandedTable)).toBe(false);
    expect(componentCount(expandedTable)).toBeLessThanOrEqual(180);
    expect(requestBytes(expandedTable)).toBeLessThanOrEqual(28_000);
    const expandedRows = rows(expandedTable);
    expect(expandedRows).toHaveLength(2); // header + #9
    const inlineThreads = expandedRows[1].columns[3].elements[0].content;
    expect(inlineThreads).toContain('open_thread_id=omt_d4');
    expect(inlineThreads).toContain('open_thread_id=omt_d5');
    expect(inlineThreads).toContain('open_thread_id=omt_d6');
    expect(inlineThreads).not.toContain('open_thread_id=omt_d1');
    expect(inlineThreads).not.toContain('open_thread_id=omt_d3');
    // Done button is intact with valid callback.
    expect(callbacks(expandedTable)).toEqual([expect.objectContaining({ action: TASK_BOARD_ACTION_DONE, seq: 9 })]);
    // Overflow panel sits directly below row #9.
    const rowIdx = expandedTable.body.elements.findIndex((el: any) => el === expandedRows[1]);
    const overflowPanel = expandedTable.body.elements[rowIdx + 1];
    expect(overflowPanel.tag).toBe('collapsible_panel');
    expect(overflowPanel.expanded).toBe(false);
    expect(overflowPanel.header.title.content).toBe('#9 其余 3 个派发话题');
    const overflowContent = overflowPanel.elements[0].content;
    expect(overflowContent).toContain('open_thread_id=omt_d1');
    expect(overflowContent).toContain('thread_position=11');
    expect(overflowContent).toContain('open_thread_id=omt_d2');
    expect(overflowContent).toContain('open_thread_id=omt_d3');
    expect(overflowContent).not.toContain('open_thread_id=omt_d4');
    expect(new Set(taskBoardThreadIds(expandedTable))).toEqual(
      new Set(['omt_root', 'omt_d1', 'omt_d2', 'omt_d3', 'omt_d4', 'omt_d5', 'omt_d6']),
    );

    // 2) table + stateAndOriginThread, outer state COLLAPSED -> zero nested panels; latest 3 + clickable [还有 3 个派发话题](itemUrl)
    const collapsedTable = table(
      items,
      { groupBy: 'stateAndOriginThread', collapsedStates: ['active'] },
      { threadPosition: pos },
    );
    expect(hasNestedCollapsiblePanel(collapsedTable)).toBe(false);
    const outerPanels = collapsedTable.body.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(outerPanels).toHaveLength(1);
    expect(outerPanels[0].header.title.content).toBe('进行中 · 1（1 个原话题）');
    const collapsedRow = outerPanels[0].elements.find((el: any) => el.tag === 'column_set');
    const collapsedThreads = collapsedRow.columns[3].elements[0].content;
    expect(collapsedThreads).toContain('open_thread_id=omt_d4');
    expect(collapsedThreads).toContain('open_thread_id=omt_d5');
    expect(collapsedThreads).toContain('open_thread_id=omt_d6');
    expect(collapsedThreads).not.toContain('open_thread_id=omt_d1');
    expect(collapsedThreads).toContain('[还有 3 个派发话题](https://dash.example/board/cli_s/9)');
    expect(new Set(taskBoardThreadIds(collapsedTable))).toEqual(
      new Set(['omt_root', 'omt_d4', 'omt_d5', 'omt_d6']),
    );

    // 3) compact + stateAndOriginThread EXPANDED -> title links to latest (d6), inline extras (d4, d5), single-level panel (d1..d3)
    const expandedCompact = card(items, {
      stewardChatId: 'oc_steward',
      boardCard: { layout: 'compact', groupBy: 'stateAndOriginThread', collapsedStates: [], threadJumpMode: 'latest' },
      threadPosition: pos,
    });
    expect(hasNestedCollapsiblePanel(expandedCompact)).toBe(false);
    const compactRow = rows(expandedCompact)[0];
    expect(left(compactRow)).toContain('[多波次主任务](https://applink.feishu.cn/client/thread/open?');
    expect(left(compactRow)).toContain('open_thread_id=omt_d6');
    expect(left(compactRow)).toContain('open_thread_id=omt_d4');
    expect(left(compactRow)).toContain('open_thread_id=omt_d5');
    expect(left(compactRow)).not.toContain('open_thread_id=omt_d1');
    const compactPanels = expandedCompact.body.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(compactPanels).toHaveLength(1);
    expect(compactPanels[0].header.title.content).toBe('#9 其余 3 个派发话题');
    expect(compactPanels[0].elements[0].content).toContain('open_thread_id=omt_d1');
    expect(new Set(taskBoardThreadIds(expandedCompact))).toEqual(
      new Set(['omt_root', 'omt_d1', 'omt_d2', 'omt_d3', 'omt_d4', 'omt_d5', 'omt_d6']),
    );

    // 4) compact + stateAndOriginThread COLLAPSED -> zero nested panels, inline clickable [还有 3 个派发话题](itemUrl)
    const collapsedCompact = card(items, {
      stewardChatId: 'oc_steward',
      boardCard: { layout: 'compact', groupBy: 'stateAndOriginThread', collapsedStates: ['active'], threadJumpMode: 'latest' },
      threadPosition: pos,
    });
    expect(hasNestedCollapsiblePanel(collapsedCompact)).toBe(false);
    const compactOuter = collapsedCompact.body.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(compactOuter).toHaveLength(1);
    const collapsedCompactRow = compactOuter[0].elements.find((el: any) => el.tag === 'column_set');
    expect(left(collapsedCompactRow)).toContain('open_thread_id=omt_d6');
    expect(left(collapsedCompactRow)).toContain('[还有 3 个派发话题](https://dash.example/board/cli_s/9)');

    // 5) originThread mode (table expanded + collapsed, en locale) obeys the same >3 collapse / anti-nesting rule
    const originExpandedEn = table(
      items,
      { groupBy: 'originThread', collapsedStates: [] },
      { locale: 'en', threadPosition: pos },
    );
    expect(hasNestedCollapsiblePanel(originExpandedEn)).toBe(false);
    const enPanels = originExpandedEn.body.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(enPanels).toHaveLength(1);
    expect(enPanels[0].header.title.content).toBe('#9 · 3 more dispatched topics');
    expect(new Set(taskBoardThreadIds(originExpandedEn))).toEqual(
      new Set(['omt_root', 'omt_d1', 'omt_d2', 'omt_d3', 'omt_d4', 'omt_d5', 'omt_d6']),
    );

    const originCollapsedEn = table(
      items,
      { groupBy: 'originThread', collapsedStates: ['active'] },
      { locale: 'en', threadPosition: pos },
    );
    expect(hasNestedCollapsiblePanel(originCollapsedEn)).toBe(false);
    const enOuter = originCollapsedEn.body.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(enOuter).toHaveLength(1);
    expect(JSON.stringify(enOuter[0])).toContain('[3 more dispatched topics](https://dash.example/board/cli_s/9)');
  });

  it('preserves ALL 6 origin topics when first 2 large groups carry 6-8 subtasks and 10+ dispatch topics each (compressing dispatch links first)', () => {
    const makeDispatch = (prefix: string, count: number): BoardLink[] =>
      Array.from({ length: count }, (_, i) => ({
        kind: 'thread',
        ref: `oc_exec/omt_${prefix}_d${i + 1}`,
        label: `执行波次${i + 1}`,
      }));

    let seq = 1;
    const items: ReturnType<typeof entryWith>[] = [];
    const originMeta: Array<{ threadId: string; title: string }> = [];

    // Groups 1 & 2: large groups with 7 & 8 items and 12 dispatch links on roots + 6 on subtasks.
    for (const [gIdx, subCount] of [[1, 6], [2, 7]] as const) {
      const originTid = `omt_big_${gIdx}`;
      const rootSeq = seq++;
      const rootTitle = `大型专项 ${gIdx} 主控`;
      originMeta.push({ threadId: originTid, title: rootTitle });
      items.push(entryWith(rootSeq, {
        title: rootTitle,
        state: 'active',
        updatedAt: now - gIdx * 10_000,
        itemUrl: `https://dash.example/board/cli_s/${rootSeq}`,
        links: [
          { kind: 'thread', ref: `oc_steward/${originTid}`, label: gIdx === 2 ? '来源话题' : '管家群对话' },
          ...makeDispatch(`g${gIdx}_root`, 12),
        ],
      }));
      for (let s = 1; s <= subCount; s++) {
        const childSeq = seq++;
        items.push(entryWith(childSeq, {
          parentSeq: rootSeq,
          title: `[大型专项${gIdx}-子任务${s}] 并行执行模块`,
          state: 'active',
          updatedAt: now - gIdx * 10_000 - s * 100,
          itemUrl: `https://dash.example/board/cli_s/${childSeq}`,
          links: [
            { kind: 'thread', ref: `oc_steward/${originTid}`, label: gIdx === 2 ? '来源话题' : '管家群对话' },
            ...makeDispatch(`g${gIdx}_s${s}`, 5),
          ],
        }));
      }
    }

    // Groups 3..6: 4 additional origin topics with 1-2 items each that MUST NOT be omitted!
    for (let gIdx = 3; gIdx <= 6; gIdx++) {
      const originTid = `omt_tail_${gIdx}`;
      const rootSeq = seq++;
      const rootTitle = `尾部原话题专项 ${gIdx}`;
      originMeta.push({ threadId: originTid, title: rootTitle });
      items.push(entryWith(rootSeq, {
        title: rootTitle,
        state: 'active',
        updatedAt: now - gIdx * 10_000,
        itemUrl: `https://dash.example/board/cli_s/${rootSeq}`,
        links: [
          { kind: 'thread', ref: `oc_steward/${originTid}`, label: '管家群对话' },
          ...makeDispatch(`g${gIdx}_root`, 2),
        ],
      }));
    }

    for (const [layout, groupBy, collapsedStates] of [
      ['table', 'stateAndOriginThread', []],
      ['table', 'stateAndOriginThread', ['active']],
      ['table', 'originThread', []],
      ['compact', 'stateAndOriginThread', []],
      ['compact', 'originThread', []],
    ] as const) {
      const result = card(items, {
        stewardChatId: 'oc_steward',
        boardCard: { layout, groupBy, collapsedStates: [...collapsedStates], threadJumpMode: 'latest' },
      });
      const json = JSON.stringify(result);
      expect(componentCount(result), `${layout}/${groupBy}`).toBeLessThanOrEqual(180);
      expect(requestBytes(result), `${layout}/${groupBy}`).toBeLessThanOrEqual(28_000);
      expect(hasNestedCollapsiblePanel(result), `${layout}/${groupBy}`).toBe(false);
      // 0 origin topics omitted into "还有 N 个原话题"!
      expect(json, `${layout}/${groupBy}`).not.toMatch(/还有 \d+ 个原话题/);
      // Generic label "来源话题" must not appear as group title.
      expect(json, `${layout}/${groupBy}`).not.toContain('来源话题');
      // ALL 6 / 6 origin topics + clickable origin links MUST be preserved!
      for (const { threadId, title } of originMeta) {
        expect(json, `${layout}/${groupBy} missing ${title}`).toContain(title);
        expect(json, `${layout}/${groupBy} missing ${threadId}`).toContain(`open_thread_id=${threadId}`);
      }
      // Subtasks contribute dispatch links without using separate rows.
      if (layout === 'table') {
        expect(callbacks(result).length).toBeLessThan(items.length);
      }
    }
  });

  it('degrades excess origin-thread groups to 1-line clickable origin links in table stateAndOriginThread when 18 groups exceed 180 components', () => {
    const items = Array.from({ length: 18 }, (_, i) => entryWith(i + 1, {
      title: `独立专题 ${i + 1}`,
      state: 'active',
      updatedAt: now - i * 1_000,
      itemUrl: `https://dash.example/board/cli_s/${i + 1}`,
      links: [{ kind: 'thread', ref: `oc_steward/omt_ind_${i + 1}`, label: '管家群对话' }],
    }));

    const result = table(items, { groupBy: 'stateAndOriginThread', collapsedStates: [] });
    const json = JSON.stringify(result);
    expect(componentCount(result)).toBeLessThanOrEqual(180);
    expect(requestBytes(result)).toBeLessThanOrEqual(28_000);
    expect(hasNestedCollapsiblePanel(result)).toBe(false);
    expect(json).not.toMatch(/还有 \d+ 个原话题/);
    // All 18 / 18 origin topics are present and clickable (some full rows + remaining 1-line fallbacks).
    for (let i = 1; i <= 18; i++) {
      expect(json).toContain(`open_thread_id=omt_ind_${i}`);
      expect(json).toContain(`独立专题 ${i}`);
    }
    expect(taskBoardThreadIds(result)).toHaveLength(18);
  });

  it('adds cascade confirm to parent rows, keeps leaf rows instant, and shows group-done ONLY when >=2 parallel top-level main tasks share an origin topic', () => {
    // Two independent root trees (#9 -> #109 -> #110, #112 -> #114) sharing the same origin thread omt_shared
    // + 1 single-root tree (#372 -> #379) in omt_single_tree + 1 leaf-only root (#48) in omt_single.
    const items = [
      entryWith(9, {
        title: 'qinglv-town 审查', state: 'active', updatedAt: now - 1_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_shared', label: '管家群对话' }],
      }),
      entryWith(109, {
        parentSeq: 9, title: '[Wave6D] 复验', state: 'active', updatedAt: now - 2_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_shared', label: '管家群对话' }],
      }),
      entryWith(110, {
        parentSeq: 109, title: '[Wave6D-子项] 终验', state: 'waiting', updatedAt: now - 2_500,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_shared', label: '管家群对话' }],
      }),
      entryWith(111, {
        parentSeq: 9, title: '已完成子项', state: 'done', updatedAt: now - 2_600,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_shared', label: '管家群对话' }],
      }),
      entryWith(112, {
        title: 'qinglv-town 手机端优化', state: 'active', updatedAt: now - 3_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_shared', label: '管家群对话' }],
      }),
      entryWith(114, {
        parentSeq: 112, title: '[M2] 安全区', state: 'active', updatedAt: now - 4_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_shared', label: '管家群对话' }],
      }),
      entryWith(372, {
        title: '《一笔显灵》塔防回归', state: 'active', updatedAt: now - 4_500,
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_single_tree', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_372_exec', label: 'GameRestart执行话题' },
        ],
      }),
      entryWith(379, {
        parentSeq: 372, title: '《一笔显灵》Codex 子任务', state: 'active', updatedAt: now - 4_600,
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_single_tree', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_372_exec', label: 'GameRestart执行话题' },
        ],
      }),
      entryWith(48, {
        title: '单任务原话题', state: 'active', updatedAt: now - 5_000,
        links: [{ kind: 'thread', ref: 'oc_steward/omt_single', label: '管家群对话' }],
      }),
    ];

    // 1) zh table stateAndOriginThread: only top-level roots render (#9, #112, #372, #48 = 4 items across 3 topics; NO waiting section from child #110!).
    const zhTable = table(items, { groupBy: 'stateAndOriginThread', collapsedStates: [] });
    expect(hasNestedCollapsiblePanel(zhTable)).toBe(false);
    expect(componentCount(zhTable)).toBeLessThanOrEqual(180);
    expect(requestBytes(zhTable)).toBeLessThanOrEqual(28_000);
    expect(zhTable.body.elements[0].content).toContain('未完成 4');
    expect(zhTable.body.elements[1].content).toBe('待拍板 0 · 待验收 0 · 进行中 4 · 等待中 0');

    const allBtns = buttons(zhTable);
    const btnForSeq = (s: number) => allBtns.find(b => b.behaviors?.[0]?.value?.kind === 'task_done' && b.behaviors?.[0]?.value?.seq === s);

    // Subtasks (#109, #110, #114, #379) do NOT render as rows.
    for (const hiddenSeq of [109, 110, 114, 379]) {
      expect(btnForSeq(hiddenSeq)).toBeUndefined();
    }

    // Parent #9 has 2 unfinished descendants (#109 in active + #110 in waiting; done #111 excluded) -> cascade: true + Feishu native confirm!
    const btn9 = btnForSeq(9);
    expect(btn9.behaviors[0].value.cascade).toBe(true);
    expect(btn9.confirm).toEqual({
      title: { tag: 'plain_text', content: '确认完成任务及子任务' },
      text: { tag: 'plain_text', content: '将同时把 #9 及旗下 2 个未完成子任务标记为完成，确定继续吗？' },
    });

    // Parent #112 and #372 each have 1 unfinished descendant -> cascade: true + confirm.
    expect(btnForSeq(112).behaviors[0].value.cascade).toBe(true);
    expect(btnForSeq(112).confirm.text.content).toContain('#112 及旗下 1 个未完成子任务');
    expect(btnForSeq(372).behaviors[0].value.cascade).toBe(true);
    expect(btnForSeq(372).confirm.text.content).toContain('#372 及旗下 1 个未完成子任务');

    // Leaf root #48 -> instant click, NO cascade, NO confirm!
    expect(btnForSeq(48).behaviors[0].value.cascade).toBeUndefined();
    expect(btnForSeq(48).confirm).toBeUndefined();

    // Group-done button exists ONLY on omt_shared (>=2 parallel top-level roots: #9, #112), NOT on single-root #372+#379 or #48!
    // Callback seqs contain only the two main roots; totalCount still covers all five items including descendants.
    const groupBtns = allBtns.filter(b => b.behaviors?.[0]?.value?.kind === 'task_done_group');
    expect(groupBtns).toHaveLength(1);
    expect(groupBtns[0].text.content).toBe('整组完成');
    expect(groupBtns[0].confirm).toEqual({
      title: { tag: 'plain_text', content: '确认整组完成' },
      text: { tag: 'plain_text', content: '将该原话题下全部 5 个未完成事项（含子任务）标记为完成，确定继续吗？' },
    });
    expect(groupBtns[0].behaviors[0].value.seqs.slice(0, 2)).toEqual([9, 112]);
    expect(new Set(groupBtns[0].behaviors[0].value.seqs)).toEqual(new Set([9, 112]));
    expect(groupBtns[0].behaviors[0].value.origin).toBe('oc_steward/omt_shared');

    // 2) en compact stateAndOriginThread: verifies English confirm copy & Done group button.
    const enCompact = card(items, {
      locale: 'en',
      stewardChatId: 'oc_steward',
      boardCard: { layout: 'compact', groupBy: 'stateAndOriginThread', collapsedStates: [] },
    });
    const enBtns = buttons(enCompact);
    const enBtn9 = enBtns.find(b => b.behaviors?.[0]?.value?.kind === 'task_done' && b.behaviors?.[0]?.value?.seq === 9);
    expect(enBtn9.behaviors[0].value.cascade).toBe(true);
    expect(enBtn9.confirm.title.content).toBe('Complete task and subtasks?');
    expect(enBtn9.confirm.text.content).toContain('#9 and its 2 unfinished subtasks');
    const enGroupBtns = enBtns.filter(b => b.behaviors?.[0]?.value?.kind === 'task_done_group');
    expect(enGroupBtns).toHaveLength(1);
    expect(enGroupBtns[0].text.content).toBe('Done group');
    expect(enGroupBtns[0].confirm.title.content).toBe('Complete entire topic group?');
    expect(enGroupBtns[0].confirm.text.content).toContain('all 5 unfinished items');

    // 3) Hidden done column omits BOTH row done buttons and group-done buttons.
    const noDone = table(items, { groupBy: 'stateAndOriginThread', columns: ['task', 'status', 'threads'], collapsedStates: [] });
    expect(buttons(noDone)).toHaveLength(0);

    // 4) Default groupBy: 'state' never adds cascade or confirm (100% backward compatible).
    const defaultState = table(items, { groupBy: 'state', collapsedStates: [] });
    for (const b of buttons(defaultState)) {
      expect(b.confirm).toBeUndefined();
      expect(b.behaviors[0].value.cascade).toBeUndefined();
      expect(b.behaviors[0].value.kind).toBe('task_done');
    }
  });

  it.each(['table', 'compact'] as const)('offers one whole-topic completion across state sections in %s, never for unrelated unbound roots', layout => {
    const links: BoardLink[] = [{ kind: 'thread', ref: 'oc_steward/omt_shared' }];
    const items = [
      entryWith(1, { links }), entryWith(2, { links, state: 'waiting' }),
      entryWith(3, { parentSeq: 1, state: 'decide' }), entryWith(4, { parentSeq: 2, state: 'closed' }),
      entryWith(5, { parentSeq: 4 }), entryWith(6), entryWith(7),
    ];
    for (const groupBy of ['stateAndOriginThread', 'originThread']) {
      const result = table(items, { layout, groupBy, collapsedStates: [] });
      const actions = groupDoneCallbacks(result);
      expect(actions).toHaveLength(1);
      expect(new Set(actions[0].seqs)).toEqual(new Set([1, 2]));
      expect(actions[0].origin).toBe('oc_steward/omt_shared');
      expect(taskCallbacks(result).map(v => v.seq).sort()).toEqual([1, 2, 6, 7]);
    }
  });

  it.each(['table', 'compact'] as const)('keeps all roots within the group callback limit and refuses a partial group in %s', layout => {
    const links: BoardLink[] = [{ kind: 'thread', ref: 'oc_steward/omt_big' }];
    const roots = Array.from({ length: 201 }, (_, i) => entryWith(i + 1, { links }));
    const tree = [roots[0]!, roots[1]!, ...roots.slice(2).map(e => entryWith(e.item.seq, { parentSeq: 1 }))];
    for (const groupBy of ['stateAndOriginThread', 'originThread']) {
      const options = { layout, groupBy, collapsedStates: [] };
      const over = table(roots, options);
      expect(groupDoneCallbacks(over)).toEqual([]);
      expect(componentCount(over)).toBeLessThanOrEqual(180);
      expect(requestBytes(over)).toBeLessThanOrEqual(28_000);
      const result = table(tree, options);
      const [action] = groupDoneCallbacks(result);
      expect(action.seqs).toHaveLength(2);
      expect(action.seqs.slice(0, 2)).toEqual([1, 2]);
      expect(buttons(result).find(b => b.behaviors[0].value === action).confirm.text.content).toContain('201');
    }
  });

  it('inherits a non-steward origin through multiple dispatch levels even after the root ends', () => {
    const dispatch = (seq: number, parentSeq?: number) => entryWith(seq, {
      parentSeq, links: [{ kind: 'thread', ref: 'oc_external/omt_' + seq }],
    });
    const root = dispatch(1);
    const items = [dispatch(3, 2), dispatch(2, 1), root];
    for (const layout of ['table', 'compact']) {
      for (const groupBy of ['originThread', 'stateAndOriginThread']) {
        const options = { layout, groupBy, collapsedStates: [], threadJumpMode: 'latest' };
        const active = table(items, options);
        expect(taskCallbacks(active).map(v => v.seq)).toEqual([1]);
        expect(taskBoardThreadIds(active).sort()).toEqual(['omt_1', 'omt_2', 'omt_3']);
        const ended = table([...items.slice(0, 2), { ...root, item: { ...root.item, state: 'closed' as const } }], options);
        expect(taskCallbacks(ended)).toEqual([]);
        expect(taskBoardThreadIds(ended)).toEqual([]);
      }
    }
  });

  it('converges subtasks into parent dispatch links without subtask panels (keeping collapseSubtasks backward compatible) across table/compact and 10-project scale', () => {
    const pos = vi.fn((id: string) => ({ omt_p1: 11, omt_sub1: 21, omt_sub2: 22 }[id]));
    const items = [
      entryWith(1, {
        title: '项目一主任务',
        state: 'active',
        itemUrl: 'https://dash.example/board/cli_s/1',
        links: [{ kind: 'thread', ref: 'oc_steward/omt_p1', label: '管家群对话' }],
      }),
      entryWith(2, {
        parentSeq: 1,
        title: '子任务 1A',
        state: 'active',
        minutes: 30,
        itemUrl: 'https://dash.example/board/cli_s/2',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_p1', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_sub1', label: '执行1A' },
        ],
      }),
      entryWith(3, {
        parentSeq: 2,
        title: '孙任务 1A-1',
        state: 'active',
        minutes: 10,
        itemUrl: 'https://dash.example/board/cli_s/3',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_p1', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_sub2', label: '执行1A-1' },
        ],
      }),
    ];

    // Both collapseSubtasks: false and true render identically under Scheme A (no subtask rows/panels, merged dispatch links, backward-compatible config).
    const expandedTable = table(
      items,
      { groupBy: 'stateAndOriginThread', collapseSubtasks: true, collapsedStates: [] },
      { threadPosition: pos },
    );
    expect(expandedTable).toEqual(table(
      items,
      { groupBy: 'stateAndOriginThread', collapseSubtasks: false, collapsedStates: [] },
      { threadPosition: pos },
    ));
    expect(hasNestedCollapsiblePanel(expandedTable)).toBe(false);
    expect(componentCount(expandedTable)).toBeLessThanOrEqual(180);
    expect(requestBytes(expandedTable)).toBeLessThanOrEqual(28_000);
    expect(taskCallbacks(expandedTable)).toEqual([
      expect.objectContaining({ kind: 'task_done', seq: 1, cascade: true }),
    ]);
    // Single top-level main task -> NO group-done button, NO subtask collapse panel!
    expect(groupDoneCallbacks(expandedTable)).toEqual([]);
    expect(expandedTable.body.elements.filter((el: any) => el.tag === 'collapsible_panel')).toHaveLength(0);
    const json = JSON.stringify(expandedTable);
    expect(json).not.toContain('展开');
    expect(json).not.toContain('已折叠');
    expect(json).not.toContain('#2');
    expect(json).not.toContain('#3');
    expect(json).toContain('open_thread_id=omt_sub1');
    expect(json).toContain('thread_position=21');
    expect(json).toContain('open_thread_id=omt_sub2');
    expect(json).toContain('thread_position=22');
    expect(new Set(taskBoardThreadIds(expandedTable))).toEqual(new Set(['omt_p1', 'omt_sub1', 'omt_sub2']));

    // 2) Collapsed outer state -> strictly ZERO nested collapsible_panel, no "已折叠 N 个子任务" line.
    const collapsedTable = table(
      items,
      { groupBy: 'stateAndOriginThread', collapsedStates: ['active'] },
      { threadPosition: pos },
    );
    expect(hasNestedCollapsiblePanel(collapsedTable)).toBe(false);
    const outerPanels = collapsedTable.body.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(outerPanels).toHaveLength(1);
    expect(outerPanels[0].header.title.content).toBe('进行中 · 1（1 个原话题）');
    expect(JSON.stringify(outerPanels[0])).not.toContain('已折叠');
    expect(JSON.stringify(outerPanels[0])).toContain('open_thread_id=omt_sub1');
    expect(JSON.stringify(outerPanels[0])).toContain('open_thread_id=omt_sub2');

    // 3) Compact + originThread + en locale
    const enCompact = card(items, {
      locale: 'en',
      stewardChatId: 'oc_steward',
      boardCard: { layout: 'compact', groupBy: 'originThread', threadJumpMode: 'latest' },
      threadPosition: pos,
    });
    expect(hasNestedCollapsiblePanel(enCompact)).toBe(false);
    expect(enCompact.body.elements.filter((el: any) => el.tag === 'collapsible_panel')).toHaveLength(0);
    expect(JSON.stringify(enCompact)).not.toContain('Show 2 subtasks');
    expect(new Set(taskBoardThreadIds(enCompact))).toEqual(new Set(['omt_p1', 'omt_sub1', 'omt_sub2']));

    // 4) High concurrency: 10 parallel origin topics × (1 root + 5 subtasks = 60 items total!) ALL fit cleanly on 1 card with overflow dispatch panels (>3 merged dispatch links)!
    let seq = 1;
    const sixtyItems: ReturnType<typeof entryWith>[] = [];
    for (let g = 1; g <= 10; g++) {
      const rootSeq = seq++;
      sixtyItems.push(entryWith(rootSeq, {
        title: `并行项目 ${g}`,
        state: 'active',
        updatedAt: now - g * 1_000,
        itemUrl: `https://dash.example/board/cli_s/${rootSeq}`,
        links: [{ kind: 'thread', ref: `oc_steward/omt_proj_${g}`, label: '管家群对话' }],
      }));
      for (let s = 1; s <= 5; s++) {
        const subSeq = seq++;
        sixtyItems.push(entryWith(subSeq, {
          parentSeq: rootSeq,
          title: `子任务 ${g}-${s}`,
          state: 'active',
          minutes: 60 - s,
          updatedAt: now - g * 1_000 - s * 10,
          itemUrl: `https://dash.example/board/cli_s/${subSeq}`,
          links: [
            { kind: 'thread', ref: `oc_steward/omt_proj_${g}`, label: '管家群对话' },
            { kind: 'thread', ref: `oc_exec/omt_p${g}_s${s}`, label: `执行${g}-${s}` },
          ],
        }));
      }
    }
    const bigCard = table(sixtyItems, { groupBy: 'stateAndOriginThread', collapsedStates: [] });
    const bigJson = JSON.stringify(bigCard);
    expect(hasNestedCollapsiblePanel(bigCard)).toBe(false);
    expect(componentCount(bigCard)).toBeLessThanOrEqual(180);
    expect(requestBytes(bigCard)).toBeLessThanOrEqual(28_000);
    expect(bigJson).not.toMatch(/还有 \d+ 个原话题/);
    expect(bigJson).toContain('未完成 10');
    // ALL 10 / 10 parallel projects rendered as full top-level interactive rows with cascade confirm and ZERO group-done buttons!
    expect(taskCallbacks(bigCard)).toHaveLength(10);
    expect(groupDoneCallbacks(bigCard)).toHaveLength(0);
    for (let g = 1; g <= 10; g++) {
      expect(bigJson).toContain(`open_thread_id=omt_proj_${g}`);
      expect(bigJson).toContain(`并行项目 ${g}`);
    }
  });

  it('groups non-steward first_thread_link parent with dispatch-thread children into 1 top-level row, merging active child dispatch links while hiding ended child dispatch links', () => {
    const items = [
      entryWith(117, {
        title: '来源群大任务',
        state: 'active',
        itemUrl: 'https://dash.example/board/cli_s/117',
        links: [
          { kind: 'chat', ref: 'oc_source' },
          { kind: 'thread', ref: 'oc_source/omt_source117', label: '来源话题' },
        ],
      }),
      entryWith(314, {
        parentSeq: 117,
        title: '派发子任务 4C-1',
        state: 'active',
        itemUrl: 'https://dash.example/board/cli_s/314',
        links: [{ kind: 'thread', ref: 'oc_exec/omt_exec314', label: 'GameRestart执行话题' }],
      }),
      entryWith(315, {
        parentSeq: 117,
        title: '派发子任务 4C-2',
        state: 'done',
        itemUrl: 'https://dash.example/board/cli_s/315',
        links: [{ kind: 'thread', ref: 'oc_exec/omt_exec315', label: 'GameRestart执行话题' }],
      }),
    ];
    const pos = vi.fn((id: string) => ({ omt_source117: 11, omt_exec314: 21 }[id]));

    const result = table(items, { groupBy: 'stateAndOriginThread', collapsedStates: [] }, { threadPosition: pos });
    const json = JSON.stringify(result);
    expect(json).toContain('进行中 · 1（1 个原话题）');
    expect(hasNestedCollapsiblePanel(result)).toBe(false);
    expect(taskCallbacks(result)).toEqual([
      expect.objectContaining({ kind: 'task_done', seq: 117, cascade: true }),
    ]);
    expect(groupDoneCallbacks(result)).toEqual([]);
    expect(result.body.elements.filter((el: any) => el.tag === 'collapsible_panel')).toHaveLength(0);
    expect(json).toContain('open_thread_id=omt_exec314');
    expect(json).not.toContain('omt_exec315');
    expect(json).not.toContain('#314');
    expect(new Set(taskBoardThreadIds(result))).toEqual(new Set(['omt_source117', 'omt_exec314']));

    const compact = card(items, {
      stewardChatId: 'oc_steward',
      boardCard: { layout: 'compact', groupBy: 'originThread', threadJumpMode: 'latest' },
      threadPosition: pos,
    });
    const compactJson = JSON.stringify(compact);
    expect(compactJson).toContain('open_thread_id=omt_source117');
    expect(compactJson).toContain('open_thread_id=omt_exec314');
    expect(compactJson).not.toContain('展开 1 个子任务');
    expect(compactJson).not.toContain('omt_exec315');
    const compactOriginHeaders = groupHeaderTexts(compact.body.elements)
      .filter((content: string) => content.includes('来源群大任务') && content.includes('· 1'));
    expect(compactOriginHeaders).toHaveLength(1);
    expect(compactOriginHeaders[0]).toContain('open_thread_id=omt_source117');
  });

  it('returns empty board when all remaining unfinished items are residual subtasks of done/closed parents, and resolves 管家主话题 to the real task title', () => {
    const residualOnly = [
      entryWith(10, {
        title: '已结案主任务',
        state: 'done',
        links: [{ kind: 'thread', ref: 'oc_steward/omt_closed_root', label: '管家群对话' }],
      }),
      entryWith(11, {
        parentSeq: 10,
        title: '残留未关派发子任务',
        state: 'active',
        links: [{ kind: 'thread', ref: 'oc_exec/omt_residual_exec', label: '执行话题' }],
      }),
    ];
    for (const layout of ['table', 'compact'] as const) {
      for (const groupBy of ['stateAndOriginThread', 'originThread'] as const) {
        const res = card(residualOnly, { stewardChatId: 'oc_steward', boardCard: { layout, groupBy } });
        const json = JSON.stringify(res);
        expect(json, `${layout}/${groupBy}`).toContain('没有未完成的任务');
        expect(json, `${layout}/${groupBy}`).not.toContain('已结案主任务');
        expect(json, `${layout}/${groupBy}`).not.toContain('残留未关派发子任务');
        expect(callbacks(res), `${layout}/${groupBy}`).toEqual([]);
      }
    }

    // #378-style item with generic label "管家主话题" renders real task title instead of "💬 管家主话题".
    const item378 = [
      entryWith(378, {
        title: 'cultivation-rpg: main @ 755d08c6 打包体量实测与二次缩减空间深度分析（Wave 8）',
        state: 'active',
        links: [
          { kind: 'thread', ref: 'oc_src/omt_378_main', label: '管家主话题' },
          { kind: 'thread', ref: 'oc_exec/omt_378_codex', label: 'Codex热话题' },
        ],
      }),
    ];
    const card378 = table(item378, { groupBy: 'stateAndOriginThread', collapsedStates: [] });
    const headers378 = groupHeaderTexts(card378.body.elements);
    expect(headers378.some(h => h.includes('💬 **[cultivation-rpg: main @ 755d08c6'))).toBe(true);
    expect(headers378.some(h => h.includes('💬 **[管家主话题]'))).toBe(false);
    expect(JSON.stringify(card378)).toContain('open_thread_id=omt_378_codex');
  });

  it('merges >3 active descendant dispatch links onto top-level main task with single-level overflow panel when expanded and zero nesting when collapsed', () => {
    const items = [
      entryWith(48, {
        title: '主任务多子任务派发',
        state: 'active',
        itemUrl: 'https://dash.example/board/cli_s/48',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_48_root', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_48_d1', label: '派发1' },
          { kind: 'thread', ref: 'oc_exec/omt_48_done', label: '已结束派发' },
        ],
      }),
      entryWith(49, {
        parentSeq: 48, title: '已结束子任务', state: 'done', minutes: 50,
        links: [{ kind: 'thread', ref: 'oc_exec/omt_48_done', label: '已结束派发' }],
      }),
      ...Array.from({ length: 4 }, (_, i) => entryWith(50 + i, {
        parentSeq: 48,
        title: `活跃子任务 ${i + 2}`,
        state: i === 3 ? 'waiting' : 'active',
        minutes: 40 - i * 5,
        links: [{ kind: 'thread', ref: `oc_exec/omt_48_d${i + 2}`, label: `派发${i + 2}` }],
      })),
    ];

    const expanded = table(items, { groupBy: 'stateAndOriginThread', collapsedStates: [] });
    expect(hasNestedCollapsiblePanel(expanded)).toBe(false);
    expect(expanded.body.elements[0].content).toContain('未完成 1');
    const panels = expanded.body.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(panels).toHaveLength(1);
    expect(panels[0].header.title.content).toBe('#48 其余 2 个派发话题');
    // Done descendant link omt_48_done stays hidden; d1 & d2 in overflow panel; d3..d5 inline!
    const expandedJson = JSON.stringify(expanded);
    expect(expandedJson).not.toContain('omt_48_done');
    expect(panels[0].elements[0].content).toContain('open_thread_id=omt_48_d1');
    expect(panels[0].elements[0].content).toContain('open_thread_id=omt_48_d2');
    const row48 = rows(expanded)[1];
    expect(row48.columns[3].elements[0].content).toContain('open_thread_id=omt_48_d3');
    expect(row48.columns[3].elements[0].content).toContain('open_thread_id=omt_48_d4');
    expect(row48.columns[3].elements[0].content).toContain('open_thread_id=omt_48_d5');

    const collapsed = table(items, { groupBy: 'stateAndOriginThread', collapsedStates: ['active'] });
    expect(hasNestedCollapsiblePanel(collapsed)).toBe(false);
    expect(JSON.stringify(collapsed)).toContain('[还有 2 个派发话题](https://dash.example/board/cli_s/48)');
    expect(JSON.stringify(collapsed)).not.toContain('omt_48_done');
  });

  it('hides dispatch thread links belonging only to done/closed descendants across all layouts & grouping modes without hiding origin, shared active, or unrelated threads', () => {
    const items = [
      // Parent #9: has origin omt_root9 + done child #15 dispatch (omt_done15) + closed grandchild #16 dispatch (omt_closed16) + shared dispatch (omt_shared_active)
      entryWith(9, {
        title: 'qinglv-town 主控',
        state: 'active',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_root9', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_done15', label: '已完成波次15' },
          { kind: 'thread', ref: 'oc_exec/omt_closed16', label: '已关闭波次16' },
          { kind: 'thread', ref: 'oc_exec/omt_shared_active', label: '共享活跃波次' },
        ],
      }),
      entryWith(15, {
        parentSeq: 9,
        title: '已完成子项15',
        state: 'done',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_root9', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_done15', label: '已完成波次15' },
          { kind: 'thread', ref: 'oc_exec/omt_shared_active', label: '共享活跃波次' },
        ],
      }),
      entryWith(16, {
        parentSeq: 15,
        title: '已关闭孙项16',
        state: 'closed',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_root9', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_closed16', label: '已关闭波次16' },
        ],
      }),
      entryWith(17, {
        parentSeq: 9,
        title: '活跃子项17',
        state: 'active',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_root9', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_shared_active', label: '共享活跃波次' },
        ],
      }),
      // Parent #112: ALL dispatch links belong to done child #113 -> threads column returns cleanly to '—' in grouped table mode!
      entryWith(112, {
        title: '手机端主控',
        state: 'active',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_root112', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_done113', label: '已完成诊断' },
        ],
      }),
      entryWith(113, {
        parentSeq: 112,
        title: '已完成诊断113',
        state: 'done',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_root112', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_done113', label: '已完成诊断' },
        ],
      }),
      // Unrelated historical done task #200 shares thread omt_reused with independent active task #201 (NOT descendant!) -> MUST NOT be hidden on #201!
      entryWith(200, {
        title: '无关历史完成项',
        state: 'done',
        links: [{ kind: 'thread', ref: 'oc_exec/omt_reused', label: '复用话题' }],
      }),
      entryWith(201, {
        title: '独立活跃任务',
        state: 'active',
        links: [
          { kind: 'thread', ref: 'oc_steward/omt_root201', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_reused', label: '复用话题' },
        ],
      }),
    ];

    for (const layout of ['table', 'compact'] as const) {
      for (const groupBy of ['state', 'originThread', 'stateAndOriginThread'] as const) {
        const result = card(items, {
          stewardChatId: 'oc_steward',
          boardCard: { layout, groupBy, collapsedStates: [], threadJumpMode: 'latest' },
        });
        const json = JSON.stringify(result);
        const tracked = new Set(taskBoardThreadIds(result));

        // 1) Done/closed descendant-only dispatch threads MUST be hidden everywhere & excluded from taskBoardThreadIds!
        expect(json, `${layout}/${groupBy}`).not.toContain('open_thread_id=omt_done15');
        expect(json, `${layout}/${groupBy}`).not.toContain('open_thread_id=omt_closed16');
        expect(json, `${layout}/${groupBy}`).not.toContain('open_thread_id=omt_done113');
        expect(tracked.has('omt_done15'), `${layout}/${groupBy}`).toBe(false);
        expect(tracked.has('omt_closed16'), `${layout}/${groupBy}`).toBe(false);
        expect(tracked.has('omt_done113'), `${layout}/${groupBy}`).toBe(false);

        // 2) Origin threads MUST NEVER be hidden even when shared by done/closed descendants!
        expect(json, `${layout}/${groupBy}`).toContain('open_thread_id=omt_root9');
        expect(json, `${layout}/${groupBy}`).toContain('open_thread_id=omt_root112');
        expect(json, `${layout}/${groupBy}`).toContain('open_thread_id=omt_root201');

        // 3) Shared execution topic with active child #17 MUST be preserved!
        // Note: compact + groupBy:'state' only links each row to its first valid thread (steward origin), so check table & grouped modes for dispatch links.
        if (layout === 'table' || groupBy !== 'state') {
          expect(json, `${layout}/${groupBy}`).toContain('open_thread_id=omt_shared_active');
          expect(tracked.has('omt_shared_active'), `${layout}/${groupBy}`).toBe(true);
          // 4) Unrelated non-descendant done task #200's thread MUST NOT be hidden on #201!
          expect(json, `${layout}/${groupBy}`).toContain('open_thread_id=omt_reused');
          expect(tracked.has('omt_reused'), `${layout}/${groupBy}`).toBe(true);
        }

        // 5) In grouped table mode, #112 has all expired dispatch links hidden -> threads cell cleanly becomes '—'.
        if (layout === 'table' && groupBy !== 'state') {
          const row112 = rows(result).find((r: any) => r.columns[0].elements[0].content.includes('#112'));
          expect(row112.columns[3].elements[0].content).toBe('—');
        }
      }
    }
  });
});
