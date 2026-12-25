import React, { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildGroupLabelMap,
  buildNameAwareLabelResolver,
  compactChatId,
  formatDisambiguatedGroupLabel,
  resolveGroupLabelParts,
} from '../src/dashboard/web/group-disambiguation.js';
import { renderGroupLabelList } from '../src/dashboard/web/group-label.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { ConnectorsPage } from '../src/dashboard/web/connectors-page.js';
import { fetchGroupsSnapshot, __testOnly_resetGroupsSnapshotCache } from '../src/dashboard/web/groups-api.js';
import { renderGroupsPage } from '../src/dashboard/web/groups-page.js';
import { createDashboardTranslator, registerDashboardDictionary } from '../src/dashboard/web/i18n.js';
import { en } from '../src/dashboard/web/i18n-en.js';
import { zh } from '../src/dashboard/web/i18n-zh.js';
import { MessageListenersPage } from '../src/dashboard/web/message-listeners-page.js';
import { renderRolesPage } from '../src/dashboard/web/roles-page.js';
import { ScheduleFormModal, scheduleChatPresentation } from '../src/dashboard/web/schedules-page.js';
import { SearchableGroupPicker } from '../src/dashboard/web/searchable-group-picker.js';
import { __testOnly_resetNameMaps, buildScheduleLabelResolver, loadNameMaps } from '../src/dashboard/web/ui.js';
import { confirm } from '../src/dashboard/web/confirm-modal.js';

const mountedPage = { node: null as React.ReactNode };
vi.mock('../src/dashboard/web/react-mount.js', () => ({
  mountReactPage: (_root: HTMLElement, node: React.ReactNode) => {
    mountedPage.node = node;
    return () => {};
  },
}));
vi.mock('../src/dashboard/web/confirm-modal.js', () => ({
  confirm: vi.fn(async () => false),
}));
vi.mock('../src/dashboard/web/toast.js', () => ({
  toast: vi.fn(),
}));

registerDashboardDictionary('zh', zh);
registerDashboardDictionary('en', en);

const APP_ID = 'cli_disambig_bot';
const DUP_A = 'oc_aaaaaaaaaaaaaaaaaaaaaaaaaa111111';
const DUP_B = 'oc_aaaaaaaaaaaaaaaaaaaaaaaaaa222222';
const UNIQUE_C = 'oc_bbbbbbbbbbbbbbbbbbbbbbbbbb333333';

const BOTS = [{ larkAppId: APP_ID, botName: 'Release Bot' }];
const CHATS = [
  { chatId: DUP_A, name: '发布值班群', memberBots: [{ larkAppId: APP_ID, botName: 'Release Bot', inChat: true }] },
  { chatId: DUP_B, name: '发布值班群 ', memberBots: [{ larkAppId: APP_ID, botName: 'Release Bot', inChat: true }] },
  { chatId: UNIQUE_C, name: '运维告警群', memberBots: [{ larkAppId: APP_ID, botName: 'Release Bot', inChat: true }] },
];

type Instance = TestRenderer.ReactTestInstance;

function textOf(node: Instance): string {
  return node.children.map(child => (typeof child === 'string' ? child : textOf(child))).join('');
}

function jsonRes(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

describe('group-disambiguation helpers', () => {
  it('appends compact Chat IDs only to groups whose trimmed name collides', () => {
    const map = buildGroupLabelMap([
      { chatId: DUP_A, name: '发布值班群' },
      { chatId: DUP_B, name: '  发布值班群  ' },
      { chatId: UNIQUE_C, name: '运维告警群' },
      { chatId: 'oc_unnamed_only', name: '   ' },
    ]);

    expect(formatDisambiguatedGroupLabel(map, DUP_A)).toBe('发布值班群 (oc_…111111)');
    expect(formatDisambiguatedGroupLabel(map, DUP_B)).toBe('发布值班群 (oc_…222222)');
    expect(formatDisambiguatedGroupLabel(map, UNIQUE_C)).toBe('运维告警群');
    expect(formatDisambiguatedGroupLabel(map, 'oc_unnamed_only')).toBe('oc_unnamed_only');
    expect(resolveGroupLabelParts(map, DUP_A).disambiguator).toBe('oc_…111111');
    expect(resolveGroupLabelParts(map, UNIQUE_C).disambiguator).toBeUndefined();
  });

  it('does not collide a chatId with itself, keeps short IDs whole, and falls back to full IDs on compact collision', () => {
    const dupSameId = buildGroupLabelMap([
      { chatId: DUP_A, name: '发布值班群' },
      { chatId: DUP_A, name: '发布值班群' },
    ]);
    expect(formatDisambiguatedGroupLabel(dupSameId, DUP_A)).toBe('发布值班群');

    const shortIds = buildGroupLabelMap([
      { chatId: 'oc_1', name: 'Launch' },
      { chatId: 'oc_2', name: 'Launch' },
    ]);
    expect(compactChatId('oc_1')).toBe('oc_1');
    expect(formatDisambiguatedGroupLabel(shortIds, 'oc_1')).toBe('Launch (oc_1)');
    expect(formatDisambiguatedGroupLabel(shortIds, 'oc_2')).toBe('Launch (oc_2)');

    const sameSuffixA = 'oc_111111111111111111111111abcdef';
    const sameSuffixB = 'oc_222222222222222222222222abcdef';
    const suffixCollision = buildGroupLabelMap([
      { chatId: sameSuffixA, name: 'Launch' },
      { chatId: sameSuffixB, name: 'Launch' },
    ]);
    expect(formatDisambiguatedGroupLabel(suffixCollision, sameSuffixA)).toBe('Launch (oc_…1abcdef)');
    expect(formatDisambiguatedGroupLabel(suffixCollision, sameSuffixB)).toBe('Launch (oc_…2abcdef)');

    // Same prefix and same last-6 suffix, differing only in the middle: the
    // expanded tail keeps the first differing character near the visible edge.
    const midA = 'oc_aaaaaaaaaaaaaaaaaaaaaaaa0abcdef';
    const midB = 'oc_aaaaaaaaaaaaaaaaaaaaaaaa1abcdef';
    const midCollision = buildGroupLabelMap([
      { chatId: midA, name: 'Launch' },
      { chatId: midB, name: 'Launch' },
    ]);
    expect(formatDisambiguatedGroupLabel(midCollision, midA)).toBe('Launch (oc_…0abcdef)');
    expect(formatDisambiguatedGroupLabel(midCollision, midB)).toBe('Launch (oc_…1abcdef)');

    // Three groups: A/B collide at the fixed suffix and need a long tail, while
    // C already differs from A only in its final character and must keep the
    // short suffix instead of being lengthened with the group.
    const threeA = 'oc_aaaaaaaaaaaaaaaaaaaaaaaa0abcdef';
    const threeB = 'oc_baaaaaaaaaaaaaaaaaaaaaaa0abcdef';
    const threeC = 'oc_aaaaaaaaaaaaaaaaaaaaaaaa0abcdeg';
    const threeMap = buildGroupLabelMap([
      { chatId: threeA, name: 'Launch' },
      { chatId: threeB, name: 'Launch' },
      { chatId: threeC, name: 'Launch' },
    ]);
    const partsA = resolveGroupLabelParts(threeMap, threeA);
    const partsB = resolveGroupLabelParts(threeMap, threeB);
    const partsC = resolveGroupLabelParts(threeMap, threeC);
    expect(partsC.disambiguator).toBe('oc_…abcdeg');
    expect(partsA.disambiguator!.length).toBeGreaterThan(partsC.disambiguator!.length);
    expect(partsA.disambiguator).not.toBe(partsB.disambiguator);
    // The long token's first suffix character is the A/B difference and stays
    // near the visible start even when the tail is clipped.
    expect(partsA.disambiguator!.slice(4, 5)).toBe('a');
    expect(partsB.disambiguator!.slice(4, 5)).toBe('b');
  });

  it('excludes synthetic sentinel options from duplicate-name collisions', () => {
    const map = buildGroupLabelMap([
      { chatId: '__steward_default__', name: '默认任务群' },
      { chatId: DUP_A, name: '默认任务群' },
    ]);
    expect(formatDisambiguatedGroupLabel(map, '__steward_default__')).toBe('默认任务群');
    expect(formatDisambiguatedGroupLabel(map, DUP_A)).toBe('默认任务群');
  });

  it('does not duplicate the id in the tooltip when a group name equals its chatId', () => {
    const id = 'oc_aaaaaaaaaaaaaaaaaaaaaaaaaa111111';
    const map = buildGroupLabelMap([{ chatId: id, name: id }]);
    expect(resolveGroupLabelParts(map, id).tooltip).toBe(id);
    expect(resolveGroupLabelParts(map, id, id).tooltip).toBe(id);
  });

  it('keeps an explicit caller name ahead of the roster-cache name while retaining the disambiguator', () => {
    const map = buildGroupLabelMap([
      { chatId: DUP_A, name: '旧群名' },
      { chatId: DUP_B, name: '旧群名' },
    ]);
    const parts = resolveGroupLabelParts(map, DUP_A, '新群名');
    expect(parts.name).toBe('新群名');
    expect(parts.text).toBe(`新群名 (${parts.disambiguator})`);
    expect(parts.tooltip).toBe(`新群名 · ${DUP_A}`);
  });
});

describe('Dashboard Feishu group pickers & confirmed target displays', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    __testOnly_resetGroupsSnapshotCache();
    __testOnly_resetNameMaps();
    mountedPage.node = null;
  });

  afterEach(async () => {
    if (renderer) {
      await act(async () => renderer!.unmount());
      renderer = undefined;
    }
    __testOnly_resetGroupsSnapshotCache();
    __testOnly_resetNameMaps();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('distinguishes duplicate-name groups in ScheduleFormModal before selection, during ID search, after selection, and in saved schedule cards', async () => {
    const listeners = new Map<string, Set<EventListener>>();
    vi.stubGlobal('document', {
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      }),
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/groups?view=names')) {
        return jsonRes({ bots: BOTS, chats: CHATS.map(({ chatId, name }) => ({ chatId, name })) });
      }
      if (url.startsWith('/api/groups')) return jsonRes({ bots: BOTS, chats: CHATS });
      return jsonRes({ ok: true });
    }));

    const tr = createDashboardTranslator('zh');
    const onSubmit = vi.fn();
    const dialogNode = { open: false, showModal: vi.fn(), close: vi.fn(), querySelector: vi.fn(() => null) };

    await act(async () => {
      renderer = TestRenderer.create(createElement(ScheduleFormModal, {
        open: true,
        editing: {
          id: 'sched_dup',
          name: '每日发布确认',
          schedule: '0 9 * * *',
          prompt: '确认发布状态',
          larkAppId: APP_ID,
          chatIds: [DUP_A],
        },
        error: null,
        bots: BOTS,
        scheduleTimeZone: 'Asia/Shanghai',
        tr,
        onClose: vi.fn(),
        onSubmit,
      }), {
        createNodeMock(el) {
          if (el.props.className === 'schedule-form-dialog') return dialogNode;
          if (el.props.className === 'schedule-chat-search') return { focus: vi.fn() };
          if (el.props.className === 'schedule-chat-picker-trigger') return { focus: vi.fn() };
          return null;
        },
      });
    });

    const root = renderer!.root;
    const trigger = () => root.findByProps({ className: 'schedule-chat-picker-trigger' });
    const summary = () => textOf(root.findByProps({ className: 'schedule-chat-picker-summary' }));

    // Initial confirmed trigger distinguishes DUP_A even before opening.
    expect(summary()).toBe('发布值班群 (oc_…111111)');
    expect(trigger().props.title).toContain(DUP_A);

    // Open picker: before selection, both duplicate rows have distinct labels while unique control stays plain.
    act(() => trigger().props.onClick());
    const optionTitles = () => root.findAllByProps({ className: 'schedule-chat-option' })
      .map(label => textOf(label.findByType('strong')));
    expect(optionTitles()).toEqual([
      '发布值班群 (oc_…111111)',
      '发布值班群 (oc_…222222)',
      '运维告警群',
    ]);

    // Search matching only the second duplicate by ID still keeps its disambiguated label.
    const search = root.findByProps({ className: 'schedule-chat-search' });
    act(() => search.props.onChange({ currentTarget: { value: '222222' } }));
    expect(optionTitles()).toEqual(['发布值班群 (oc_…222222)']);

    // Switch selection to DUP_B (uncheck DUP_A after clearing search, check DUP_B) and submit.
    act(() => root.findAllByProps({ className: 'schedule-chat-option' })[0]!.findByType('input').props.onChange({ currentTarget: { checked: true } }));
    act(() => search.props.onChange({ currentTarget: { value: '' } }));
    const firstCheckbox = root.findAllByProps({ className: 'schedule-chat-option' })[0]!.findByType('input');
    act(() => firstCheckbox.props.onChange({ currentTarget: { checked: false } }));
    act(() => trigger().props.onClick());

    expect(summary()).toBe('发布值班群 (oc_…222222)');
    expect(trigger().props.title).toBe(`发布值班群 · ${DUP_B}`);

    // Submitting still writes the raw chatId unchanged (no identifier leakage or boundary drift).
    act(() => root.findByType('form').props.onSubmit({ preventDefault() {} }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ chatIds: [DUP_B] }));

    // Saved schedule list cards distinguish duplicate-name targets while keeping unique names plain.
    await loadNameMaps({ force: true });
    const presA = scheduleChatPresentation({ id: 'a', chatId: DUP_A, chatIds: [DUP_A] }, tr);
    const presB = scheduleChatPresentation({ id: 'b', chatId: DUP_B, chatIds: [DUP_B] }, tr);
    const presC = scheduleChatPresentation({ id: 'c', chatId: UNIQUE_C, chatIds: [UNIQUE_C] }, tr);
    expect(presA?.summary).toBe('发布值班群 (oc_…111111)');
    expect(presB?.summary).toBe('发布值班群 (oc_…222222)');
    expect(presC?.summary).toBe('运维告警群');
  });

  it('keeps a schedule row stored display name when the roster cache holds an older name', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/groups')) {
        return jsonRes({
          bots: BOTS,
          chats: [
            { chatId: DUP_A, name: '旧群名' },
            { chatId: DUP_B, name: '旧群名' },
          ],
        });
      }
      return jsonRes({ ok: true });
    }));
    await loadNameMaps({ force: true });
    const tr = createDashboardTranslator('zh');
    const presentation = scheduleChatPresentation(
      { id: 'renamed', chatId: DUP_A, chatIds: [DUP_A], chatDisplayName: '新群名' } as never,
      tr,
    );
    // Effective name 新群名 no longer collides with the roster-only 旧群名 B.
    expect(presentation?.summary).toBe('新群名');
    expect(presentation?.title).toBe(`新群名 · ${DUP_A}`);
  });

  it('recomputes collisions from schedule row effective names that collide with a roster name', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/groups')) {
        return jsonRes({
          bots: BOTS,
          chats: [
            { chatId: DUP_A, name: '旧群名' },
            { chatId: DUP_B, name: '发布群' },
          ],
        });
      }
      return jsonRes({ ok: true });
    }));
    await loadNameMaps({ force: true });
    const tr = createDashboardTranslator('zh');
    // Mirrors SchedulesPage: one shared resolver built from every row's inline name.
    const resolveLabel = buildScheduleLabelResolver([
      { chatId: DUP_A, name: '发布群' },
    ]);
    const rowA = { id: 'a', chatId: DUP_A, chatIds: [DUP_A], chatDisplayName: '发布群' };
    const rowB = { id: 'b', chatId: DUP_B, chatIds: [DUP_B] };
    const presA = scheduleChatPresentation(rowA as never, tr, resolveLabel);
    const presB = scheduleChatPresentation(rowB as never, tr, resolveLabel);
    expect(presA?.summary).toBe('发布群 (oc_…111111)');
    expect(presB?.summary).toBe('发布群 (oc_…222222)');
    expect(presA?.summary).not.toBe(presB?.summary);
  });

  it('keeps historical aliases for one chat across rows and is order-independent', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/groups')) {
        return jsonRes({
          bots: BOTS,
          chats: [
            { chatId: DUP_A, name: '旧群名' },
            { chatId: DUP_B, name: '发布群' },
          ],
        });
      }
      return jsonRes({ ok: true });
    }));
    await loadNameMaps({ force: true });
    const tr = createDashboardTranslator('zh');
    const rowOld = { id: 'a-old', chatId: DUP_A, chatIds: [DUP_A], chatDisplayName: '发布群' };
    const rowNew = { id: 'a-new', chatId: DUP_A, chatIds: [DUP_A], chatDisplayName: '其它群' };
    const rowB = { id: 'b', chatId: DUP_B, chatIds: [DUP_B] };

    const summarize = (extras: Array<{ chatId: string; name: string }>) => {
      const resolveLabel = buildScheduleLabelResolver(extras);
      return [
        scheduleChatPresentation(rowOld as never, tr, resolveLabel)?.summary,
        scheduleChatPresentation(rowNew as never, tr, resolveLabel)?.summary,
        scheduleChatPresentation(rowB as never, tr, resolveLabel)?.summary,
      ];
    };
    const order1 = summarize([
      { chatId: DUP_A, name: '发布群' },
      { chatId: DUP_A, name: '其它群' },
    ]);
    const order2 = summarize([
      { chatId: DUP_A, name: '其它群' },
      { chatId: DUP_A, name: '发布群' },
    ]);
    expect(order1).toEqual([
      '发布群 (oc_…111111)',
      '其它群',
      '发布群 (oc_…222222)',
    ]);
    expect(order2).toEqual(order1);
  });

  it('falls back to a known alias for a secondary target without a row name', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/groups')) {
        return jsonRes({ bots: BOTS, chats: [{ chatId: DUP_B, name: '主目标群' }] });
      }
      return jsonRes({ ok: true });
    }));
    await loadNameMaps({ force: true });
    const tr = createDashboardTranslator('zh');
    const resolveLabel = buildScheduleLabelResolver([
      { chatId: DUP_A, name: '发布群' },
    ]);
    const row = {
      id: 'multi',
      chatId: DUP_B,
      chatIds: [DUP_B, DUP_A],
      chatDisplayName: '主目标群',
    };
    const presentation = scheduleChatPresentation(row as never, tr, resolveLabel);
    expect(presentation?.parts?.map(p => p.text)).toEqual(['主目标群', '发布群']);
    expect(presentation?.summary).toBe('主目标群、发布群');
  });

  it('ignores whitespace preferred names, prefers roster over stale aliases, stays order-independent across aliases, and keeps short IDs whole', async () => {
    // Whitespace preferred name must not block alias fallback to raw chatId.
    const resolveWhitespace = buildNameAwareLabelResolver(
      [{ chatId: DUP_A, name: '发布群' }],
      new Map([[DUP_A, '   ']]),
    );
    expect(resolveWhitespace(DUP_A, null).text).toBe('发布群');

    // Roster-absent secondary target colliding with another chat gets disambiguated,
    // and multiple historical aliases pick deterministically regardless of row order.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/groups')) {
        return jsonRes({
          bots: BOTS,
          chats: [
            { chatId: DUP_B, name: '主目标群' },
            { chatId: UNIQUE_C, name: '发布群' },
          ],
        });
      }
      return jsonRes({ ok: true });
    }));
    await loadNameMaps({ force: true });
    const tr = createDashboardTranslator('zh');
    const resolveCollision = buildScheduleLabelResolver([
      { chatId: DUP_A, name: '发布群' },
      { chatId: DUP_B, name: '主目标群' },
    ]);
    const multiDup = scheduleChatPresentation(
      { id: 'multi-dup', chatId: DUP_B, chatIds: [DUP_B, DUP_A], chatDisplayName: '主目标群' } as never,
      tr,
      resolveCollision,
    );
    expect(multiDup?.summary).toBe('主目标群、发布群 (oc_…111111)');

    const evalOrder = (extras: Array<{ chatId: string; name: string }>) => {
      const r = buildScheduleLabelResolver(extras);
      return [
        scheduleChatPresentation({ id: 'old', chatId: DUP_A, chatIds: [DUP_A], chatDisplayName: '发布群' } as never, tr, r)?.summary,
        scheduleChatPresentation({ id: 'new', chatId: DUP_A, chatIds: [DUP_A], chatDisplayName: '其它群' } as never, tr, r)?.summary,
        scheduleChatPresentation({ id: 'multi', chatId: DUP_B, chatIds: [DUP_B, DUP_A], chatDisplayName: '主目标群' } as never, tr, r)?.summary,
      ];
    };
    const orderA = evalOrder([
      { chatId: DUP_A, name: '发布群' },
      { chatId: DUP_A, name: '其它群' },
      { chatId: DUP_A, name: DUP_A },
    ]);
    const orderB = evalOrder([
      { chatId: DUP_A, name: DUP_A },
      { chatId: DUP_A, name: '其它群' },
      { chatId: DUP_A, name: '发布群' },
    ]);
    expect(orderA[0]).toBe('发布群 (oc_…111111)');
    expect(orderA[1]).toBe('其它群');
    expect(orderA[2]).not.toContain(DUP_A);
    expect(orderB).toEqual(orderA);

    // Non-empty roster name beats stale row alias for secondary lookup, and short IDs stay verbatim.
    const resolvePreferred = buildNameAwareLabelResolver(
      [
        { chatId: DUP_A, name: '旧历史别名' },
        { chatId: 'oc_1', name: 'Launch' },
        { chatId: 'oc_2', name: 'Launch' },
      ],
      new Map([[DUP_A, '当前名册群']]),
    );
    expect(resolvePreferred(DUP_A, null).text).toBe('当前名册群');
    expect(resolvePreferred(DUP_A, '旧历史别名').text).toBe('旧历史别名');
    expect(resolvePreferred('oc_1', 'Launch').text).toBe('Launch (oc_1)');
    expect(resolvePreferred('oc_2', 'Launch').text).toBe('Launch (oc_2)');
  });

  it('wraps unique items in renderGroupLabelList for mixed-list truncation and keeps accessible locale separators', async () => {
    const map = buildGroupLabelMap([
      { chatId: DUP_A, name: '发布值班群' },
      { chatId: DUP_B, name: '发布值班群' },
      { chatId: UNIQUE_C, name: '运维告警群' },
    ]);
    const mixed = [map.get(UNIQUE_C)!, map.get(DUP_A)!];
    await act(async () => {
      renderer = TestRenderer.create(createElement('div', null, renderGroupLabelList(mixed, ', ')));
    });
    const items = renderer!.root.findAllByProps({ className: 'group-label-item' });
    expect(items).toHaveLength(2);
    // Unique item C must also be wrapped in .group-label-name so it shrinks in mixed flex lists.
    expect(textOf(items[0]!.findByProps({ className: 'group-label-name' }))).toBe('运维告警群');
    // Separator is preserved without aria-hidden so screen readers keep item boundaries.
    const sep = items[0]!.findByProps({ className: 'group-label-sep' });
    expect(textOf(sep)).toBe(', ');
    expect(sep.props['aria-hidden']).toBeUndefined();
    expect(textOf(renderer!.root)).toBe('运维告警群, 发布值班群 (oc_…111111)');
  });

  it('distinguishes duplicate-name fixed targets in ConnectorsPage picker and saved list', async () => {
    vi.stubGlobal('location', { origin: 'https://dashboard.example' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/bots') return jsonRes({ bots: BOTS });
      if (url === '/api/groups') return jsonRes({ bots: BOTS, chats: CHATS });
      if (url === '/api/connectors') {
        return jsonRes({
          connectors: [
            {
              id: 'conn_a',
              name: 'Hook A',
              enabled: true,
              verify: { type: 'token' },
              target: { mode: 'fixed', kind: 'turn', botId: APP_ID, chatId: DUP_A },
              promptEnvelope: { sourceName: 'a' },
            },
            {
              id: 'conn_b',
              name: 'Hook B',
              enabled: true,
              verify: { type: 'token' },
              target: { mode: 'fixed', kind: 'turn', botId: APP_ID, chatId: DUP_B },
              promptEnvelope: { sourceName: 'b' },
            },
            {
              id: 'conn_c',
              name: 'Hook C',
              enabled: true,
              verify: { type: 'token' },
              target: { mode: 'fixed', kind: 'turn', botId: APP_ID, chatId: UNIQUE_C },
              promptEnvelope: { sourceName: 'c' },
            },
          ],
        });
      }
      if (url === '/api/agents') return jsonRes({ agents: [] });
      return jsonRes({ options: [] });
    }));

    await act(async () => {
      renderer = TestRenderer.create(createElement(ConnectorsPage, { tab: 'webhooks' }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    const metas = renderer!.root.findAllByProps({ className: 'connector-item-meta' }).map(textOf);
    expect(metas[0]).toContain('发布值班群 (oc_…111111)');
    expect(metas[1]).toContain('发布值班群 (oc_…222222)');
    expect(metas[2]).toContain('运维告警群');
    expect(metas[2]).not.toContain('333333');
  });

  it('distinguishes duplicate-name groups in GroupsPage list even when search matches only one, and in ManageDialog disband confirm', async () => {
    vi.stubGlobal('window', {
      setTimeout,
      clearTimeout,
      location: { hash: '#/groups' },
    });
    vi.stubGlobal('location', { hash: '#/groups' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/groups')) return jsonRes({ bots: BOTS, chats: CHATS });
      return jsonRes({ ok: true });
    }));

    renderGroupsPage({} as HTMLElement);
    await act(async () => {
      renderer = TestRenderer.create(mountedPage.node);
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    const titles = () => renderer!.root.findAllByProps({ className: 'groups-row-title' }).map(textOf);
    expect(titles()).toEqual([
      '发布值班群 (oc_…111111)',
      '发布值班群 (oc_…222222)',
      '运维告警群',
    ]);

    // Filter down to only DUP_B by ID -> still disambiguated against the full roster!
    const searchInput = renderer!.root.findByProps({ name: 'q' });
    act(() => searchInput.props.onChange({ currentTarget: { value: '222222' } }));
    expect(titles()).toEqual(['发布值班群 (oc_…222222)']);

    // Open ManageDialog for DUP_B and trigger disband confirmation -> confirm dialog names DUP_B distinctly.
    const manageButton = renderer!.root.findByProps({ className: 'manage-chat' });
    act(() => manageButton.props.onClick());
    const disbandButton = renderer!.root.findByProps({ id: 'g-disband-btn' });
    await act(async () => { await disbandButton.props.onClick(); });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('发布值班群 (oc_…222222)'),
    }));
  });

  it('distinguishes duplicate-name groups in RolesPage tree and profile apply target selector', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('location', { hash: '#/roles/profile' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/groups') return jsonRes({ bots: BOTS, chats: CHATS });
      if (url === '/api/role-profiles') {
        return jsonRes({ profiles: [{ profileId: 'ops', botCount: 1 }] });
      }
      if (url === '/api/role-profiles/ops') {
        return jsonRes({ entries: [{ larkAppId: APP_ID, content: 'Role prompt' }] });
      }
      return jsonRes({ roles: [], profiles: [] });
    }));

    renderRolesPage({} as HTMLElement);
    await act(async () => {
      renderer = TestRenderer.create(mountedPage.node);
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    const treeNames = renderer!.root.findAllByProps({ className: 'roles-group-name' }).map(textOf);
    expect(treeNames).toEqual([
      '发布值班群 (oc_…111111)',
      '发布值班群 (oc_…222222)',
      '运维告警群',
    ]);

    // Open profile tab -> select profile -> inspect apply-to-group dropdown options & selected label.
    const profileRow = renderer!.root.findByProps({ className: 'roles-profile-row ' });
    await act(async () => { await profileRow.props.onClick(); });

    const applyDropdown = renderer!.root.findAllByType(DropdownMenu)
      .find(node => node.props.id === 'roles-profile-apply-group')!;
    const labelText = (node: unknown): string => {
      if (node == null || typeof node === 'boolean') return '';
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) return node.map(labelText).join('');
      const children = (node as React.ReactElement).props?.children;
      return labelText(children);
    };
    expect(labelText(applyDropdown.props.label)).toBe('发布值班群 (oc_…111111)');
    expect(labelText(applyDropdown.props.label)).toContain('oc_…111111');
    expect(applyDropdown.props.options).toEqual([
      { value: DUP_A, label: '发布值班群 (oc_…111111)' },
      { value: DUP_B, label: '发布值班群 (oc_…222222)' },
      { value: UNIQUE_C, label: '运维告警群' },
    ]);
  });

  it('distinguishes duplicate-name groups in MessageListenersPage list, search, header, and real-send confirmation', async () => {
    vi.stubGlobal('window', {
      setTimeout,
      clearTimeout,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/groups') return jsonRes({ bots: BOTS, chats: CHATS });
      if (url === `/api/message-listener/${APP_ID}`) {
        return jsonRes({ listener: { enabled: true, prompt: 'Check messages' } });
      }
      if (url === `/api/group-message-listeners/${APP_ID}`) {
        return jsonRes({
          groups: CHATS.map(chat => ({
            chatId: chat.chatId,
            name: chat.name,
            mode: chat.chatId === DUP_B ? 'custom' : 'inherit',
            listener: chat.chatId === DUP_B ? { enabled: true, prompt: 'Handle release alerts' } : null,
          })),
        });
      }
      if (url.includes('/members-display')) return jsonRes({ members: [] });
      return jsonRes({ ok: true });
    }));

    await act(async () => {
      renderer = TestRenderer.create(createElement(MessageListenersPage));
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    const groupButtons = () => renderer!.root.findAll(
      node => node.type === 'button' && String(node.props.className ?? '').includes('message-listener-group-item'),
    );
    const itemNames = () => groupButtons().map(btn => textOf(btn.findByType('strong')));
    // Custom-rule group (DUP_B) sorts first, followed by inherit groups.
    expect(itemNames()).toEqual([
      '发布值班群 (oc_…222222)',
      '发布值班群 (oc_…111111)',
      '运维告警群',
    ]);

    // Filter down to only DUP_B by ID -> still disambiguated, and detail header shows DUP_B when selected.
    const search = renderer!.root.findByProps({ className: 'message-listener-group-search' });
    act(() => search.props.onChange({ currentTarget: { value: '222222' } }));
    expect(itemNames()).toEqual(['发布值班群 (oc_…222222)']);
    await act(async () => {
      await groupButtons()[0]!.props.onClick();
    });
    expect(textOf(renderer!.root.findByProps({ className: 'message-listener-detail-head' }).findByType('h3')))
      .toBe('发布值班群 (oc_…222222)');

    // Clicking the real-send test run button asks to confirm against the disambiguated group name.
    const tr = createDashboardTranslator('zh');
    const runBtn = renderer!.root.findAllByType('button')
      .find(btn => textOf(btn) === tr('roles.listenerRunPreviewButton'))!;
    await act(async () => { await runBtn.props.onClick(); });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('发布值班群 (oc_…222222)'),
    }));
  });

  it('shows disambiguated label in SearchableGroupPicker confirmed trigger and preserves unique names', async () => {
    const onChange = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(createElement(SearchableGroupPicker, {
        id: 'sgp-test',
        label: '目标群',
        groups: CHATS,
        value: DUP_B,
        placeholder: '选择群',
        searchPlaceholder: '搜索',
        emptyLabel: '无匹配',
        selectedCountLabel: n => `${n}`,
        onChange,
      }));
    });
    const trigger = renderer!.root.findByType('button');
    expect(trigger.props.id).toBe('sgp-test');
    expect(textOf(trigger)).toBe('发布值班群 (oc_…222222)');
    expect(trigger.props.title).toBe(`发布值班群 · ${DUP_B}`);

    await act(async () => {
      renderer!.update(createElement(SearchableGroupPicker, {
        id: 'sgp-test',
        label: '目标群',
        groups: CHATS,
        value: UNIQUE_C,
        placeholder: '选择群',
        searchPlaceholder: '搜索',
        emptyLabel: '无匹配',
        selectedCountLabel: n => `${n}`,
        onChange,
      }));
    });
    const uniqueTrigger = renderer!.root.findByType('button');
    expect(textOf(uniqueTrigger)).toBe('运维告警群');
    expect(uniqueTrigger.props.title).toBeUndefined();
  });
});
