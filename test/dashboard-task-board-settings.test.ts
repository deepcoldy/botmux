import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StewardSection } from '../src/dashboard/web/bot-defaults-page.js';
import { stewardFormFrom, stewardPayload, type StewardConfig } from '../src/dashboard/web/decision-board-model.js';
import { DropdownField } from '../src/dashboard/web/field-controls.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { normalizeStewardConfig } from '../src/core/decision-board/model.js';
import { BOARD_CARD_COLUMNS, TASK_BOARD_STATES } from '../src/core/decision-board/task-board-config.js';

let renderer: TestRenderer.ReactTestRenderer | undefined;
let failSave = false;
const puts: Array<{ url: string; body: { steward: StewardConfig } }> = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', { querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal('window', { dispatchEvent: () => true, localStorage: { getItem: () => null, setItem: () => {} } });
  puts.length = 0;
  failSave = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      puts.push({ url: String(url), body });
      const normalized = normalizeStewardConfig(body.steward);
      return failSave || !normalized.ok
        ? Response.json({ ok: false, error: 'invalid_steward: invalid card' }, { status: 400 })
        : Response.json({ ok: true, steward: normalized.value });
    }
    return Response.json({});
  }));
});

afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

async function mount(steward: StewardConfig, active = false, cliId?: string) {
  const patchBot = vi.fn((_appId: string, patch: { steward: StewardConfig }) => {
    steward = patch.steward;
    renderer!.update(element());
  });
  const element = () => React.createElement(StewardSection, { bot: { larkAppId: 'cli_settings', cliId, steward }, patchBot, active });
  await act(async () => { renderer = TestRenderer.create(element()); });
  return { patchBot, saved: () => steward, setActive: (next: boolean) => { active = next; renderer!.update(element()); } };
}

const action = (name: string) => renderer!.root.find(node => node.type === 'input' && node.props['data-action'] === name);
const input = (key: string) => renderer!.root.findByProps({ 'data-input': key });
const dropdown = (key: string) => renderer!.root.findAllByType(DropdownField).find(node => node.props.dataInput === key)!;
const column = (key: string) => renderer!.root.findByProps({ 'data-board-card-column': key });
const collapse = (key: string) => renderer!.root.findByProps({ 'data-board-card-collapse': key });
const saveButton = () => renderer!.root.findByProps({ 'data-action': 'save-board-card' });
const click = (name: string) => act(async () => renderer!.root.findByProps({ 'data-action': name }).props.onClick());
const open = () => click('open-board-card');
const check = (node: TestRenderer.ReactTestInstance, checked: boolean) => act(async () => node.props.onChange({ currentTarget: { checked } }));
const choose = (key: string, value: string) => act(async () => dropdown(key).props.onChange(value));
const type = (key: string, value: string) => act(async () => input(key).props.onChange({ currentTarget: { value } }));
const save = () => act(async () => saveButton().props.onClick());

describe('Dashboard task board card settings', () => {
  it('round trips explicit card settings and leaves absent settings absent on unrelated edits', () => {
    const cfg: StewardConfig = { enabled: true, boardCard: {
      layout: 'table', groupBy: 'originThread', columns: ['done', 'task'], collapsedStates: [], sort: 'createdAsc', threadJumpMode: 'top',
      showStats: false, showAll: false, headerTip: ' <header> ', footerTip: 'footer\nnext',
    } };
    expect(stewardPayload(stewardFormFrom(cfg))).toEqual(cfg);
    expect(stewardPayload({ ...stewardFormFrom(cfg), taskHints: true })).toEqual({ ...cfg, taskHints: true });
    expect(stewardPayload({ ...stewardFormFrom({ enabled: true }), taskHints: true })).toEqual({ enabled: true, taskHints: true });
  });

  it('supports configuring, saving, summarizing and resetting boardCard.groupBy with compact and table layouts', async () => {
    const tr = createDashboardTranslator('zh');
    const h = await mount({ enabled: true, taskBoardCard: true });
    await open();
    expect(dropdown('boardCardGroupBy').props.value).toBe('state');
    expect(dropdown('boardCardGroupBy').props.options.map((o: { value: string }) => o.value))
      .toEqual(['state', 'stateAndOriginThread', 'originThread']);
    expect(saveButton().props.disabled).toBe(true);

    await choose('boardCardGroupBy', 'stateAndOriginThread');
    await save();
    expect(puts.at(-1)!.body).toEqual({
      steward: { enabled: true, taskBoardCard: true, boardCard: { groupBy: 'stateAndOriginThread' } },
    });
    expect(h.saved().boardCard).toEqual({ groupBy: 'stateAndOriginThread' });
    expect(renderer!.root.findByProps({ 'data-steward-card-summary': true }).props.children)
      .toContain(tr('botDefaults.boardCardGroupBy.stateAndOriginThread'));

    await choose('boardCardGroupBy', 'originThread');
    await save();
    expect(puts.at(-1)!.body).toEqual({
      steward: { enabled: true, taskBoardCard: true, boardCard: { groupBy: 'originThread' } },
    });
    expect(h.saved().boardCard).toEqual({ groupBy: 'originThread' });
    expect(renderer!.root.findByProps({ 'data-steward-card-summary': true }).props.children)
      .toContain(tr('botDefaults.boardCardGroupBy.originThread'));

    await choose('boardCardLayout', 'table');
    await save();
    expect(puts.at(-1)!.body).toEqual({
      steward: { enabled: true, taskBoardCard: true, boardCard: { groupBy: 'originThread', layout: 'table' } },
    });
    const summaryText = renderer!.root.findByProps({ 'data-steward-card-summary': true }).props.children;
    expect(summaryText).toContain(tr('botDefaults.boardCardLayout.table'));
    expect(summaryText).toContain(tr('botDefaults.boardCardGroupBy.originThread'));

    await click('reset-board-card');
    expect(h.saved().boardCard).toBeUndefined();
    expect(dropdown('boardCardGroupBy').props.value).toBe('state');
    expect(renderer!.root.findByProps({ 'data-steward-card-summary': true }).props.children)
      .toBe(tr('botDefaults.boardCardDefault'));
  });

  it('shows collapseSubtasks toggle only in origin-thread grouping modes, saves/summarizes/resets cleanly in zh and en', async () => {
    const tr = createDashboardTranslator('zh');
    const h = await mount({ enabled: true, taskBoardCard: true });
    await open();

    // Hidden when groupBy === 'state' (default).
    expect(renderer!.root.findAllByProps({ 'data-action': 'toggle-board-card-collapse-subtasks' })).toHaveLength(0);

    await choose('boardCardGroupBy', 'stateAndOriginThread');
    const toggle = () => action('toggle-board-card-collapse-subtasks');
    expect(toggle().props.checked).toBe(false);
    await act(async () => toggle().props.onChange({ currentTarget: { checked: true } }));
    expect(toggle().props.checked).toBe(true);
    await save();
    expect(puts.at(-1)!.body).toEqual({
      steward: { enabled: true, taskBoardCard: true, boardCard: { groupBy: 'stateAndOriginThread', collapseSubtasks: true } },
    });
    expect(h.saved().boardCard).toEqual({ groupBy: 'stateAndOriginThread', collapseSubtasks: true });
    expect(renderer!.root.findByProps({ 'data-steward-card-summary': true }).props.children)
      .toContain(tr('botDefaults.boardCardSummaryCollapseSubtasks'));

    // Turning off omits redundant false field on save.
    await act(async () => toggle().props.onChange({ currentTarget: { checked: false } }));
    await save();
    expect(puts.at(-1)!.body).toEqual({
      steward: { enabled: true, taskBoardCard: true, boardCard: { groupBy: 'stateAndOriginThread' } },
    });
    expect(renderer!.root.findByProps({ 'data-steward-card-summary': true }).props.children)
      .not.toContain(tr('botDefaults.boardCardSummaryCollapseSubtasks'));

    // English copy check.
    const trEn = createDashboardTranslator('en');
    expect(trEn('botDefaults.boardCardCollapseSubtasks')).toBe('Collapse subtasks by default');
    expect(trEn('botDefaults.boardCardSummaryCollapseSubtasks')).toBe('collapsed subtasks');
  });

  it.each([undefined, null, {}])('omits empty card settings (%j) from forms and unrelated requests', boardCard => {
    const form = stewardFormFrom({ enabled: true, boardCard } as StewardConfig);
    expect(form.boardCard).toBeUndefined();
    expect(stewardPayload({ ...form, taskHints: true })).toEqual({ enabled: true, taskHints: true });
    expect(stewardPayload({ ...form, boardCard } as typeof form)).toEqual({ enabled: true });
  });

  it('opens from the compact saved summary and returns without saving a draft', async () => {
    await mount({ enabled: true, taskBoardCard: true });
    expect(renderer!.root.findAllByProps({ 'data-steward-card-settings': true })).toHaveLength(0);
    expect(renderer!.root.findByProps({ 'data-steward-card-summary': true }).props.children).toBe(createDashboardTranslator('zh')('botDefaults.boardCardDefault'));
    await open();
    await choose('boardCardLayout', 'table');
    await type('boardCard-headerTip', 'discard me');
    await click('back-board-card');
    expect(puts).toHaveLength(0);
    await open();
    expect(dropdown('boardCardLayout').props.value).toBe('compact');
    expect(input('boardCard-headerTip').props.value).toBe('');
    expect(saveButton().props.disabled).toBe(true);
  });

  it('uses layout defaults without persisting them and shows table-only controls in table layout', async () => {
    await mount({ enabled: true, taskBoardCard: true });
    await open();
    expect(dropdown('boardCardLayout').props.value).toBe('compact');
    expect(dropdown('boardCardThreadJumpMode').props.value).toBe('top');
    expect(action('toggle-board-card-stats').props.checked).toBe(false);
    expect(renderer!.root.findAll(node => node.props['data-board-card-column'])).toHaveLength(0);
    expect(saveButton().props.disabled).toBe(true);

    await choose('boardCardLayout', 'table');
    expect(dropdown('boardCardThreadJumpMode').props.value).toBe('latest');
    expect(action('toggle-board-card-stats').props.checked).toBe(true);
    expect(column('task').props.checked).toBe(true);
    expect(collapse('active').props.checked).toBe(true);
    await save();
    expect(puts).toEqual([{ url: '/api/bots/cli_settings/steward', body: { steward: { enabled: true, taskBoardCard: true, boardCard: { layout: 'table' } } } }]);
    expect(saveButton().props.disabled).toBe(true);
    await choose('boardCardLayout', 'compact');
    expect(dropdown('boardCardThreadJumpMode').props.value).toBe('top');
    expect(action('toggle-board-card-stats').props.checked).toBe(false);
    expect(renderer!.root.findAll(node => node.props['data-board-card-column'])).toHaveLength(0);
  });

  it('closes the secondary view when the parent category becomes inactive', async () => {
    const h = await mount({ enabled: true, taskBoardCard: true }, true);
    await open();
    await act(async () => h.setActive(false));
    expect(renderer!.root.findAllByProps({ 'data-steward-card-settings': true })).toHaveLength(0);
    await act(async () => h.setActive(true));
    expect(renderer!.root.findAllByProps({ 'data-steward-card-settings': true })).toHaveLength(0);
  });

  it('saves all card controls through the steward API, keeps one column and permits no collapsed groups', async () => {
    const initial: StewardConfig = { enabled: true, taskBoardCard: true, chatId: 'oc_owner', guideText: 'saved guide', vars: { team: 'oc_team' },
      boardCard: { layout: 'table', columns: ['task', 'status'] } };
    const h = await mount(initial);
    await open();
    await check(column('status'), false);
    expect(column('task').props.disabled).toBe(true);
    await check(column('threads'), true);
    expect(column('task').props.disabled).toBe(false);
    await check(collapse('active'), false);
    await check(collapse('waiting'), false);
    await choose('boardCardSort', 'createdAsc');
    await choose('boardCardThreadJumpMode', 'top');
    await check(action('toggle-board-card-stats'), false);
    await check(action('toggle-board-card-all'), false);
    await type('boardCard-headerTip', '<keep literal>');
    await type('boardCard-footerTip', 'footer\nnext');
    await act(async () => renderer!.root.findByProps({ 'aria-label': createDashboardTranslator('zh')('botDefaults.stewardGuide') }).props.onChange({ currentTarget: { value: 'unsaved guide' } }));
    await save();
    const expected = { ...initial, boardCard: { layout: 'table', columns: ['task', 'threads'], collapsedStates: [], sort: 'createdAsc', threadJumpMode: 'top',
      showStats: false, showAll: false, headerTip: '<keep literal>', footerTip: 'footer\nnext' } };
    expect(puts.at(-1)!.body).toEqual({ steward: expected });
    expect(h.saved()).toEqual(expected);
    expect(h.patchBot).toHaveBeenLastCalledWith('cli_settings', { steward: expected });
    expect(input('boardCard-headerTip').props.value).toBe('<keep literal>');
  });

  it('keeps saved card settings on unrelated saves and preserves an unsaved card draft', async () => {
    const initial: StewardConfig = { enabled: true, taskBoardCard: true, boardCard: { layout: 'table', headerTip: 'saved' } };
    await mount(initial);
    await open();
    await type('boardCard-headerTip', 'draft');
    await check(action('toggle-steward-decision-cards'), false);
    expect(puts.at(-1)!.body.steward).toEqual({ ...initial, decisionCards: false });
    expect(input('boardCard-headerTip').props.value).toBe('draft');
    await save();
    expect(puts.at(-1)!.body.steward).toEqual({ ...initial, decisionCards: false, boardCard: { layout: 'table', headerTip: 'draft' } });
  });

  it.each([undefined, { headerTip: 'saved' }])('synchronizes the draft with a normalized response even when saved settings stay the same (%j)', async boardCard => {
    const initial: StewardConfig = { enabled: true, taskBoardCard: true, ...(boardCard ? { boardCard } : {}) };
    const h = await mount(initial);
    await open();
    await type('boardCard-headerTip', boardCard ? ' saved \n' : ' \n ');
    await type('boardCard-footerTip', '\t ');
    expect(saveButton().props.disabled).toBe(false);
    await save();
    expect(h.saved()).toEqual(initial);
    expect(input('boardCard-headerTip').props.value).toBe(boardCard?.headerTip ?? '');
    expect(input('boardCard-footerTip').props.value).toBe('');
    expect(saveButton().props.disabled).toBe(true);
  });

  it('combines same-batch checkbox changes in canonical order without duplicates', async () => {
    const h = await mount({ enabled: true, taskBoardCard: true, boardCard: { layout: 'table', columns: ['done'], collapsedStates: [] } });
    await open();
    await act(async () => {
      for (const key of ['threads', 'task', 'status', 'threads']) column(key).props.onChange({ currentTarget: { checked: true } });
      for (const key of ['waiting', 'accept', 'decide', 'active', 'waiting']) collapse(key).props.onChange({ currentTarget: { checked: true } });
    });
    await save();
    expect(h.saved().boardCard?.columns).toEqual(BOARD_CARD_COLUMNS.filter(value => value !== 'time'));
    expect(h.saved().boardCard?.collapsedStates).toEqual(TASK_BOARD_STATES);
  });

  it('retains the last remaining column after same-batch removals', async () => {
    const h = await mount({ enabled: true, taskBoardCard: true, boardCard: { layout: 'table', columns: ['task', 'status'] } });
    await open();
    await act(async () => {
      column('task').props.onChange({ currentTarget: { checked: false } });
      column('status').props.onChange({ currentTarget: { checked: false } });
    });
    expect(column('status').props.checked).toBe(true);
    expect(column('status').props.disabled).toBe(true);
    await check(column('status'), false);
    await save();
    expect(h.saved().boardCard?.columns).toEqual(['status']);
  });

  it('retains the draft and saved state when the server rejects a card save', async () => {
    const initial: StewardConfig = { enabled: true, taskBoardCard: true, boardCard: { headerTip: 'saved' } };
    const h = await mount(initial);
    await open();
    await type('boardCard-headerTip', 'draft');
    failSave = true;
    await save();
    expect(h.patchBot).not.toHaveBeenCalled();
    expect(h.saved()).toEqual(initial);
    expect(input('boardCard-headerTip').props.value).toBe('draft');
    expect(saveButton().props.disabled).toBe(false);
    expect(renderer!.root.findByProps({ 'data-steward-card-status': '' }).props.children).toBeTruthy();
    failSave = false;
    await save();
    expect(h.saved().boardCard?.headerTip).toBe('draft');
  });

  it('restores defaults immediately, omits boardCard and keeps unrelated saved settings', async () => {
    const initial: StewardConfig = { enabled: true, taskBoardCard: true, guideText: 'saved guide', vars: { team: 'oc_team' },
      boardCard: { layout: 'table', headerTip: 'saved', showAll: false } };
    const h = await mount(initial);
    await open();
    await type('boardCard-headerTip', 'draft');
    await click('reset-board-card');
    const { boardCard: _removed, ...expected } = initial;
    expect(puts.at(-1)!.body).toEqual({ steward: expected });
    expect(h.saved()).toEqual(expected);
    expect(dropdown('boardCardLayout').props.value).toBe('compact');
    expect(input('boardCard-headerTip').props.value).toBe('');
    expect(saveButton().props.disabled).toBe(true);
    await click('back-board-card');
    await open();
    expect(dropdown('boardCardLayout').props.value).toBe('compact');
  });

  it('retains saved configuration and draft if the reset fails', async () => {
    const initial: StewardConfig = { enabled: true, taskBoardCard: true, boardCard: { layout: 'table', headerTip: 'saved' } };
    const h = await mount(initial);
    await open();
    await type('boardCard-headerTip', 'draft');
    failSave = true;
    await click('reset-board-card');
    expect(h.saved()).toEqual(initial);
    expect(h.patchBot).not.toHaveBeenCalled();
    expect(dropdown('boardCardLayout').props.value).toBe('table');
    expect(input('boardCard-headerTip').props.value).toBe('draft');
  });

  it('shows boardSyncHook toggle cleanly for supported CLIs and renders an unsupported note for unsupported CLIs', async () => {
    for (const cliId of ['antigravity', 'claude-code', 'seed', 'relay', 'codex', 'codex-app', 'cursor', 'grok']) {
      await mount({ enabled: true }, false, cliId);
      expect(action('toggle-steward-board-sync-hook').props.disabled).toBe(false);
      expect(renderer!.root.findAllByProps({ 'data-board-sync-unsupported': true })).toHaveLength(0);
      await act(async () => renderer!.unmount());
      renderer = undefined;
    }

    await mount({ enabled: true }, false, 'opencode');
    expect(action('toggle-steward-board-sync-hook').props.disabled).toBe(false);
    const notes = renderer!.root.findAllByProps({ 'data-board-sync-unsupported': true });
    expect(notes).toHaveLength(1);
    expect(String(notes[0]!.props.children)).toContain('OpenCode');
  });
});
