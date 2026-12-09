import { describe, expect, it } from 'vitest';
import { buildTaskBoardCard, TASK_BOARD_ACTION_DONE } from '../src/core/decision-board/card.js';
import type { BoardItem, BoardLink, BoardState } from '../src/core/decision-board/model.js';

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
});
