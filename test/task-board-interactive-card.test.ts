import { describe, expect, it } from 'vitest';
import {
  buildInteractiveTaskBoardCard,
  decodeTaskBoardUi,
  encodeTaskBoardUi,
  TASK_BOARD_ACTION_INTERACT,
  TASK_BOARD_CHOICE_FIELD,
  TASK_BOARD_CLOSE_REASON_FIELD,
  TASK_BOARD_MAX_BYTES,
  TASK_BOARD_MAX_COMPONENTS,
  TASK_BOARD_QUERY_FIELD,
  TASK_BOARD_TEXT_FIELD,
  type InteractiveTaskBoardDetail,
  type InteractiveTaskBoardEntry,
  type InteractiveTaskBoardInput,
  type TaskBoardUiState,
} from '../src/core/decision-board/interactive-card.js';
import type { BoardItem, BoardState } from '../src/core/decision-board/model.js';
import { stampBotmuxCallbackMarkers } from '../src/im/lark/callback-button-marker.js';
import { findCardFormNameIssue } from './helpers/card-form-name-validator.js';

const NOW = Date.parse('2026-12-27T12:00:00Z');
function ui(patch: Partial<TaskBoardUiState> = {}): TaskBoardUiState {
  return {
    revision: 0, view: 'all', page: 1, query: '', sort: 'updatedDesc', showSearch: false, showCloseForm: false,
    showHistory: false, itemNonce: '12345678-item', batchNonce: '12345678-batch', ...patch,
  };
}
function entry(seq: number, state: BoardState = 'active', patch: any = {}): InteractiveTaskBoardEntry {
  const { links = [], itemUrl, openDescendants = 0, ...fields } = patch;
  return {
    item: {
      seq, title: `Task ${seq}`, state, options: [], rev: 1,
      createdAt: NOW - seq * 60_000, updatedAt: NOW - seq * 1_000, stateAt: NOW - seq * 1_000,
      hasDraft: false, pendingDecisions: 0, unseen: false, lastActivityAt: NOW - seq * 1_000, ownActivityAt: NOW - seq * 1_000,
      ...fields,
    },
    links,
    openDescendants,
    ...(itemUrl === null ? {} : { itemUrl: itemUrl ?? `https://dash.example/board/cli_s/${seq}` }),
  };
}
function detailFor(value: InteractiveTaskBoardEntry, patch: any = {}): InteractiveTaskBoardDetail {
  const { events = [], files = [], pendingDecisions = [], children = [], parent, draft, ...rest } = patch;
  return {
    item: value.item as BoardItem,
    links: value.links,
    events, files, pendingDecisions, children,
    lastActivityAt: value.item.updatedAt, ownActivityAt: value.item.updatedAt,
    ...(parent ? { parent } : {}), ...(draft ? { draft } : {}),
    itemUrl: value.itemUrl, appLink: 'https://applink.feishu.cn/client/chat/open',
    ...rest,
  };
}
function input(entries: InteractiveTaskBoardEntry[], patch: Partial<InteractiveTaskBoardInput> = {}): InteractiveTaskBoardInput {
  const counts = Object.fromEntries(['decide', 'accept', 'active', 'waiting', 'done', 'closed'].map(state =>
    [state, entries.filter(entry => entry.item.state === state).length])) as InteractiveTaskBoardInput['counts'];
  return {
    appId: 'cli_s', locale: 'zh', now: NOW, timeZone: 'UTC', brand: 'feishu', stewardChatId: 'oc_steward',
    summaryUrl: 'https://dash.example/#/board?bot=cli_s', items: entries, counts, drafts: [], batches: [],
    ui: ui(), ...patch,
  };
}
function nodes(value: any): any[] {
  if (!value || typeof value !== 'object') return [];
  return [value, ...Object.values(value).flatMap(nodes)];
}
function buttons(card: any): any[] { return nodes(card).filter(node => node.tag === 'button'); }
function callbacks(card: any, kind?: string): any[] {
  return buttons(card).flatMap(button => (button.behaviors ?? []).map((behavior: any) => behavior.value))
    .filter(value => value?.action === TASK_BOARD_ACTION_INTERACT && (!kind || value.kind === kind));
}
function componentCount(card: any): number { return nodes(card).filter(node => typeof node.tag === 'string').length; }
function requestBytes(card: any): number {
  return Buffer.byteLength(JSON.stringify({ receive_id: 'oc_steward', msg_type: 'interactive',
    content: stampBotmuxCallbackMarkers(JSON.stringify(card)), uuid: '0'.repeat(40) }));
}
function expectCard2WithinBudget(card: any): void {
  expect(card.schema).toBe('2.0');
  expect(componentCount(card)).toBeLessThanOrEqual(TASK_BOARD_MAX_COMPONENTS);
  expect(requestBytes(card)).toBeLessThanOrEqual(TASK_BOARD_MAX_BYTES);
  expect(nodes(card).some(node => node.tag === 'action')).toBe(false);
}

describe('interactive task board rendering', () => {
  it('renders six real rows per page, live view counts, and a working next-page callback', () => {
    const entries = [
      ...Array.from({ length: 13 }, (_, index) => entry(index + 1, index === 0 ? 'waiting' : 'active')),
      entry(20, 'decide'), entry(21, 'accept'), entry(22, 'done'), entry(23, 'closed'),
    ];
    const card = buildInteractiveTaskBoardCard(input(entries));
    expect(callbacks(card, 'detail')).toHaveLength(6);
    expect(callbacks(card, 'page')).toEqual([expect.objectContaining({ page: 2 })]);
    expect(JSON.stringify(card)).toContain('共 15 项');
    expect(JSON.stringify(card)).toContain('全部未完成 15');
    expect(JSON.stringify(card)).toContain('待拍板 1');
    expect(JSON.stringify(card)).toContain('待验收 1');
    expect(JSON.stringify(card)).toContain('已结束 2');
    expect(JSON.stringify(card)).not.toContain('还有 9 项');
    expect(buttons(card).filter(button => button.behaviors?.[0]?.value?.kind === 'task_done')).toHaveLength(6);
  });

  it('keeps every item reachable on later pages and hides impossible page navigation', () => {
    const entries = Array.from({ length: 8 }, (_, index) => entry(index + 1));
    const second = buildInteractiveTaskBoardCard(input(entries, { ui: ui({ page: 2 }) }));
    expect(callbacks(second, 'detail').map(value => value.seq)).toEqual([7, 8]);
    expect(callbacks(second, 'page')).toEqual([expect.objectContaining({ page: 1 })]);
    expect(JSON.stringify(second)).toContain('第 2 / 2 页');
    const created = buildInteractiveTaskBoardCard(input(entries, { ui: ui({ sort: 'createdDesc' }) }));
    expect(callbacks(created, 'detail')[0].seq).toBe(1);
  });

  it('switches decide/accept/active/done views and marks waiting items inside active', () => {
    const entries = [entry(1, 'decide'), entry(2, 'accept'), entry(3, 'active'), entry(4, 'waiting'), entry(5, 'done'), entry(6, 'closed')];
    for (const [view, expected] of [['decide', [1]], ['accept', [2]], ['active', [3, 4]], ['done', [5, 6]]] as const) {
      const card = buildInteractiveTaskBoardCard(input(entries, { ui: ui({ view }) }));
      expect(callbacks(card, 'detail').map(value => value.seq)).toEqual([...expected]);
      expect(buttons(card).find(button => button.behaviors?.[0]?.value?.view === view)?.type).toBe('primary');
    }
    const active = buildInteractiveTaskBoardCard(input(entries, { ui: ui({ view: 'active' }) }));
    expect(JSON.stringify(active)).toContain('等待中');
  });

  it('expands search, carries the query and exposes clear/sort/refresh controls', () => {
    const card = buildInteractiveTaskBoardCard(input([entry(1)], { ui: ui({ showSearch: true, query: 'review' }) }));
    const field = nodes(card).find(node => node.tag === 'input' && node.name === TASK_BOARD_QUERY_FIELD);
    expect(field).toMatchObject({ default_value: 'review', max_length: 200 });
    expect(callbacks(card, 'search_clear')).toHaveLength(1);
    expect(callbacks(card, 'search')).toHaveLength(1);
    expect(callbacks(card, 'refresh')).toHaveLength(1);
    expect(callbacks(card, 'sort').map(value => value.sort)).toEqual(['updatedDesc', 'createdDesc']);
    expect(JSON.stringify(card)).toContain('review');
  });

  it('renders full detail, parent/child navigation, steps, waiting metadata, links and history', () => {
    const value = entry(8, 'decide', {
      title: 'Release candidate', stage: 'review', summary: 'Summary text', question: 'Ship now?',
      recommend: 'A', recommendReason: 'Tests are green', waitingOn: 'release owner', nextCheckAt: NOW,
      steps: [{ label: 'Build', status: 'done' }, { label: 'Verify', status: 'active', note: 'running' }],
    });
    const detail = detailFor(value, {
      parent: { seq: 2, title: 'Parent', state: 'active' },
      children: [{ seq: 9, title: 'Child', state: 'waiting', stage: 'deploy' }],
      events: [
        { id: 99, seq: 8, at: NOW + 1, actor: 'owner', kind: 'draft', text: 'ARCHIVED PRIVATE DRAFT', fileIds: [] },
        ...Array.from({ length: 6 }, (_, index) => ({ id: index + 1, seq: 8, at: NOW - index, actor: 'steward', kind: 'note', text: `event ${index}`, fileIds: [] })),
      ],
      links: [{ kind: 'pr', ref: 'deepcoldy/botmux#8', text: 'PR #8', url: 'https://github.com/deepcoldy/botmux/pull/8' }],
      pendingDecisions: [{ batchId: 4, seq: 8, text: 'wait', fileIds: [], itemRev: 1 }],
      draft: { seq: 8, author: 'owner', text: 'saved note', fileIds: [], baseRev: 1, updatedAt: NOW },
    });
    const card = buildInteractiveTaskBoardCard(input([value], { detail, ui: ui({ selectedSeq: 8, showHistory: true }) }));
    const json = JSON.stringify(card);
    for (const expected of ['Release candidate', 'Summary text', 'Ship now?', 'Tests are green', 'Build', 'Verify', 'release owner', 'PR #8', 'event 5', '批次']) {
      expect(json).toContain(expected);
    }
    expect(json).not.toContain('ARCHIVED PRIVATE DRAFT');
    expect(json).not.toContain('saved note');
    expect(callbacks(card, 'detail').map(value => value.seq)).toEqual([2, 9]);
    expect(callbacks(card, 'back')).toHaveLength(1);
    expect(callbacks(card, 'history_toggle')).toHaveLength(1);
    expect(nodes(card).some(node => node.tag === 'collapsible_panel')).toBe(true);
    expect(nodes(card).some(node => node.tag === 'button' && node.behaviors?.[0]?.type === 'open_url')).toBe(true);
  });

  it('keeps option selection in the native form and exposes only immediate submit', () => {
    const options = Array.from({ length: 6 }, (_, index) => ({ key: `A${index}`, label: `Option ${index}` }));
    const secret = 'PRIVATE_SAVED_DRAFT_NEVER_RENDER';
    const sixEntry = entry(1, 'decide', { options });
    const sixDetail = detailFor(sixEntry, { draft: { seq: 1, author: 'owner', choice: 'A1', text: secret, fileIds: [], baseRev: 1, updatedAt: NOW } });
    const six = buildInteractiveTaskBoardCard(input([sixEntry], { detail: sixDetail, ui: ui({ selectedSeq: 1 }) }));
    const sixSelect = nodes(six).find(node => node.tag === 'select_static');
    expect(sixSelect).toMatchObject({ name: TASK_BOARD_CHOICE_FIELD });
    expect(sixSelect?.options).toHaveLength(6);
    expect(sixSelect).not.toHaveProperty('initial_option');
    expect(callbacks(six, 'choose')).toHaveLength(0);
    expect(callbacks(six, 'save_draft')).toHaveLength(0);
    expect(callbacks(six, 'clear_draft')).toHaveLength(0);
    expect(callbacks(six, 'submit_item')).toHaveLength(1);
    expect(callbacks(six, 'submit_item')[0]).toMatchObject({ rev: 1, ask: expect.any(String), nonce: '12345678-item' });
    expect(callbacks(six, 'submit_item')[0]).not.toHaveProperty('choice');
    expect(nodes(six).find(node => node.tag === 'input' && node.name === TASK_BOARD_TEXT_FIELD)).toMatchObject({ input_type: 'multiline_text', max_length: 1000 });
    expect(JSON.stringify(six)).not.toContain(secret);

    const sevenEntry = entry(2, 'decide', { options: [...options, { key: 'A6', label: 'Option 6' }] });
    const seven = buildInteractiveTaskBoardCard(input([sevenEntry], { detail: detailFor(sevenEntry), ui: ui({ selectedSeq: 2 }) }));
    expect(nodes(seven).find(node => node.tag === 'select_static')?.options).toHaveLength(7);
    expect(callbacks(seven, 'submit_item')).toHaveLength(1);

    const activeEntry = entry(3, 'active', { options: [...options, { key: 'A6', label: 'Stale option' }] });
    const active = buildInteractiveTaskBoardCard(input([activeEntry], { detail: detailFor(activeEntry), ui: ui({ selectedSeq: 3 }) }));
    expect(nodes(active).some(node => node.tag === 'select_static')).toBe(false);
    expect(nodes(active).some(node => node.tag === 'input' && node.name === TASK_BOARD_TEXT_FIELD)).toBe(true);
  });

  it('renders draft counts and failed-batch actions without exposing saved draft content', () => {
    const secret = 'PRIVATE_DRAFT_NEVER_RENDER';
    const drafts = [{ seq: 1, author: 'owner', text: secret, fileIds: [], baseRev: 1, updatedAt: NOW }];
    const batches = [{ id: 7, author: 'owner', createdAt: NOW, delivery: 'failed' as const, attempts: 1, error: 'offline' }];
    const card = buildInteractiveTaskBoardCard(input([entry(1)], { drafts, batches }));
    expect(callbacks(card, 'submit_drafts')[0]).toMatchObject({ nonce: '12345678-batch', drafts: expect.any(String) });
    expect(callbacks(card, 'redeliver')).toEqual([expect.objectContaining({ batchId: 7 })]);
    expect(JSON.stringify(card)).not.toContain(secret);
    const submit = buttons(card).find(button => button.behaviors?.[0]?.value?.kind === 'submit_drafts');
    expect(submit.confirm.text.content).toContain('1');
    const withDraft = entry(1, 'decide', { options: [{ key: 'A', label: 'Go' }] });
    const detail = buildInteractiveTaskBoardCard(input([withDraft], { drafts, detail: detailFor(withDraft, { draft: drafts[0] }), ui: ui({ selectedSeq: 1 }) }));
    expect(callbacks(detail, 'clear_draft')).toHaveLength(0);
    expect(callbacks(detail, 'save_draft')).toHaveLength(0);
    expect(JSON.stringify(detail)).not.toContain(secret);
  });

  it('shows a close form with optional reason, single/cascade confirmation and cancel', () => {
    const parent = entry(1, 'active');
    const detail = detailFor(parent, { children: [{ seq: 2, title: 'Child', state: 'active' }, { seq: 3, title: 'Done child', state: 'done' }] });
    const card = buildInteractiveTaskBoardCard(input([parent], { detail, ui: ui({ selectedSeq: 1, showCloseForm: true }) }));
    expect(nodes(card).find(node => node.name === TASK_BOARD_CLOSE_REASON_FIELD)).toMatchObject({ max_length: 200, required: false });
    expect(callbacks(card, 'close').map(value => value.closeChildren)).toEqual([false, true]);
    for (const button of buttons(card).filter(button => button.behaviors?.[0]?.value?.kind === 'close')) expect(button.confirm).toBeTruthy();
    expect(callbacks(card, 'close_toggle')).toHaveLength(1);
    expect(buttons(card).some(button => button.behaviors?.[0]?.value?.kind === 'task_done' && button.behaviors[0].value.cascade)).toBe(true);
  });

  it('names every control inside each form so Feishu accepts submission (error 200530)', () => {
    const optionEntry = entry(1, 'decide', { options: [{ key: 'A', label: 'Go' }] });
    const closeWithChildren = detailFor(entry(1, 'active'), {
      children: [{ seq: 2, title: 'Child', state: 'active' }],
    });
    const closeOnly = detailFor(entry(3, 'active'), { children: [] });
    const variants: Array<[string, any]> = [
      ['search form', input([entry(1)], { ui: ui({ showSearch: true, query: 'x' }) })],
      ['decision item form', input([optionEntry], {
        detail: detailFor(optionEntry), ui: ui({ selectedSeq: 1 }),
      })],
      ['close form with cascade', input([entry(1)], {
        detail: closeWithChildren, ui: ui({ selectedSeq: 1, showCloseForm: true }),
      })],
      ['close form without children', input([entry(3)], {
        detail: closeOnly, ui: ui({ selectedSeq: 3, showCloseForm: true }),
      })],
    ];
    for (const [label, builtInput] of variants) {
      const card = buildInteractiveTaskBoardCard(builtInput);
      expect(findCardFormNameIssue(card), label).toBeNull();
    }

    // Exact, stable, card-unique identifiers for every form button.
    const searchCard = buildInteractiveTaskBoardCard(input([entry(1)], { ui: ui({ showSearch: true }) }));
    expect(nodes(searchCard).find(n => n.tag === 'form' && n.name === 'board_task_search_form')).toBeTruthy();
    expect(buttons(searchCard).map(b => b.name)).toContain('board_task_search_submit');

    const itemCard = buildInteractiveTaskBoardCard(input([optionEntry], {
      detail: detailFor(optionEntry), ui: ui({ selectedSeq: 1 }),
    }));
    expect(buttons(itemCard).map(b => b.name)).toEqual(expect.arrayContaining([
      'board_task_item_submit_1',
    ]));

    const closeCard = buildInteractiveTaskBoardCard(input([entry(1)], {
      detail: closeWithChildren, ui: ui({ selectedSeq: 1, showCloseForm: true }),
    }));
    expect(buttons(closeCard).map(b => b.name)).toEqual(expect.arrayContaining([
      'board_task_close_only_1',
      'board_task_close_cascade_1',
      'board_task_close_cancel_1',
    ]));
    // The cancel button is inside the close form and must declare submit so
    // Feishu accepts the form interaction (the reason field stays optional).
    const cancelButton = buttons(closeCard).find(b => b.name === 'board_task_close_cancel_1');
    expect(cancelButton?.form_action_type).toBe('submit');

    const singleCloseCard = buildInteractiveTaskBoardCard(input([entry(3)], {
      detail: closeOnly, ui: ui({ selectedSeq: 3, showCloseForm: true }),
    }));
    const closeNames = buttons(singleCloseCard).map(b => b.name);
    expect(closeNames).toContain('board_task_close_only_3');
    expect(closeNames).toContain('board_task_close_cancel_3');
    expect(closeNames).not.toContain('board_task_close_cascade_3');

    // The item and close forms coexist on one detail card: names must not collide.
    const bothFormsCard = buildInteractiveTaskBoardCard(input([optionEntry], {
      detail: detailFor(optionEntry, {
        children: [{ seq: 2, title: 'Child', state: 'active' }],
      }),
      ui: ui({ selectedSeq: 1, showCloseForm: true }),
    }));
    expect(findCardFormNameIssue(bothFormsCard)).toBeNull();
    const formNames = nodes(bothFormsCard).filter(n => n.tag === 'form').map(n => n.name);
    expect(new Set(formNames).size).toBe(formNames.length);
  });

  it('renders English controls, forms, empty state and native-capability fallback', () => {
    const value = entry(1, 'accept');
    const list = buildInteractiveTaskBoardCard(input([], { locale: 'en', ui: ui({ showSearch: true, query: 'none' }) }));
    expect(JSON.stringify(list)).toContain('No items match this filter');
    expect(JSON.stringify(list)).toContain('Clear filter');
    const detail = detailFor(value);
    const card = buildInteractiveTaskBoardCard(input([value], { locale: 'en', detail, ui: ui({ selectedSeq: 1, showCloseForm: true }) }));
    const json = JSON.stringify(card);
    for (const expected of ['Back to list', 'Accept', 'Submit now', 'Close only this item', 'Open in Dashboard (images / HTML / video)']) expect(json).toContain(expected);
  });

  it('escapes Markdown/HTML injection and refuses non-HTTP link destinations', () => {
    const value = entry(1, 'decide', { title: '[click](javascript:bad) <at id=all>', summary: '**fake**\n<script>', stage: '<b>x</b>' });
    const detail = detailFor(value, { links: [{ kind: 'url', ref: 'javascript:bad', label: '[bad](javascript:bad)', url: 'javascript:bad' }] });
    const card = buildInteractiveTaskBoardCard(input([value], { detail, ui: ui({ selectedSeq: 1 }) }));
    const json = JSON.stringify(card);
    const markdownText = nodes(card).filter(node => node.tag === 'markdown').map(node => node.content).join('\n');
    expect(markdownText).not.toContain('<at id=all>');
    expect(markdownText).not.toContain('<script>');
    expect(markdownText).not.toContain('[bad](javascript:bad)');
    expect(markdownText).toContain('&lt;');
  });

  it('bounds large lists and extreme details by wire/component budgets with deterministic degradation', () => {
    const many = Array.from({ length: 60 }, (_, index) => entry(index + 1, index % 2 ? 'active' : 'decide', {
      title: `${index + 1} ${'😀[x]\\'.repeat(2_000)}`, stage: '<b>'.repeat(2_000),
    }));
    const list = buildInteractiveTaskBoardCard(input(many));
    expectCard2WithinBudget(list);
    expect(callbacks(list, 'detail').length).toBeGreaterThan(0);
    expect(callbacks(list, 'page').length).toBeGreaterThan(0);

    const huge = entry(1, 'decide', {
      title: 'huge '.repeat(10_000), summary: 'summary '.repeat(10_000), question: 'question '.repeat(10_000),
      recommendReason: 'reason '.repeat(10_000), options: Array.from({ length: 8 }, (_, index) => ({ key: `A${index}`, label: 'option '.repeat(500) })),
      steps: Array.from({ length: 20 }, (_, index) => ({ label: `step ${index} ${'x'.repeat(80)}`, status: 'active', note: 'y'.repeat(200) })),
    });
    const detail = detailFor(huge, {
      events: Array.from({ length: 200 }, (_, index) => ({ id: index + 1, seq: 1, at: NOW, actor: 'steward', kind: 'note', text: 'event '.repeat(2_000), fileIds: [] })),
      children: Array.from({ length: 40 }, (_, index) => ({ seq: index + 2, title: 'child '.repeat(100), state: 'active' })),
      links: Array.from({ length: 32 }, (_, index) => ({ kind: 'url', ref: `https://example.test/${index}/${'z'.repeat(250)}`, label: 'link '.repeat(100), url: `https://example.test/${index}/${'z'.repeat(250)}` })),
    });
    const card = buildInteractiveTaskBoardCard(input([huge], { detail, ui: ui({ selectedSeq: 1, showHistory: true }) }));
    expectCard2WithinBudget(card);
    expect(callbacks(card, 'back').length + (JSON.stringify(card).includes('返回列表') ? 1 : 0)).toBeGreaterThan(0);
  });

  it('adopts legacy navigation snapshots while discarding private form text and choice', () => {
    const legacy = Buffer.from(JSON.stringify([
      4, 'decide', 2, 8, 'release', 'createdDesc', 7, 'A', 'LEGACY_PRIVATE_TEXT', '12345678-item', '12345678-batch',
    ])).toString('base64url');
    const decoded = decodeTaskBoardUi(legacy);
    expect(decoded).toEqual(ui({
      revision: 4, view: 'decide', page: 2, selectedSeq: 8, query: 'release', sort: 'createdDesc',
      showSearch: true, showCloseForm: true, showHistory: true,
    }));
    expect(JSON.stringify(decoded)).not.toContain('LEGACY_PRIVATE_TEXT');
    const roundTrip = JSON.parse(Buffer.from(encodeTaskBoardUi(decoded!), 'base64url').toString('utf8'));
    expect(roundTrip).toHaveLength(9);
    expect(JSON.stringify(roundTrip)).not.toContain('LEGACY_PRIVATE_TEXT');
  });

  it('falls back safely when callback identity alone cannot fit the wire budget', () => {
    const card = buildInteractiveTaskBoardCard(input([entry(1)], { appId: `cli_${'a'.repeat(20_000)}` }));
    expectCard2WithinBudget(card);
    expect(JSON.stringify(card)).toContain('超出单张飞书卡片上限');
    expect(callbacks(card, 'back')).toHaveLength(1);
  });
});
