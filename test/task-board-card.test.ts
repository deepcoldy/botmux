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
function rows(value: any): any[] { return value.body.elements.filter((element: any) => element.tag === 'column_set'); }
function left(row: any): string { return row.columns[0].elements[0].content; }
function button(row: any): any { return row.columns[1].elements[0]; }
function nodes(value: any): any[] {
  if (!value || typeof value !== 'object') return [];
  return [value, ...Object.values(value).flatMap(nodes)];
}
function callbacks(value: any): any[] { return nodes(value).filter(node => node.tag === 'button' && node.behaviors?.[0]?.type === 'callback').map(node => node.behaviors[0].value); }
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
    expect(row.columns[2].elements[0].content).toContain('01-15 08:00');
    expect(row.columns[2].elements[0].content).toContain('3小时');
    expect(row.columns.at(-1).elements[0].behaviors[0].value.seq).toBe(42);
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
