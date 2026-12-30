/**
 * 群组管理页重构后的新行为：
 *  - 列表按「某 bot 在群」筛选、行内只列在群 bot，点 bot 直达它在本群的设置；
 *  - 「复制为新群」取代「保存 Profile」：预填源群 bot / 目录，建群后复制群级角色；
 *  - 管理抽屉的概览矩阵把各 bot 的设置压成一格，点一行切到该 bot 的设置页。
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateDialog, GroupListRow, ManageDialog, renderGroupsPage } from '../src/dashboard/web/groups-page.js';
import { __testOnly_resetGroupsSnapshotCache } from '../src/dashboard/web/groups-api.js';
import {
  copyChatRoles,
  filterGroupChats,
  groupCloneTemplate,
  type GroupBot,
  type GroupChat,
} from '../src/dashboard/web/groups.js';
import { toast } from '../src/dashboard/web/toast.js';
import { confirm } from '../src/dashboard/web/confirm-modal.js';
import { dashboardAuthDenialText, loadFailureText } from '../src/dashboard/web/load-failure.js';
import { summarizeBotSettings } from '../src/dashboard/web/group-settings-summary.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const pageMount = { node: null as unknown };
vi.mock('../src/dashboard/web/react-mount.js', () => ({
  mountReactPage: (_root: HTMLElement, node: unknown) => { pageMount.node = node; return () => undefined; },
}));
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));
vi.mock('../src/dashboard/web/confirm-modal.js', () => ({ confirm: vi.fn(async () => false) }));

const tr = createDashboardTranslator('zh');
type Member = GroupChat['memberBots'][number];

const BOTS: GroupBot[] = [
  { larkAppId: 'cli_a', botName: 'Alpha' },
  { larkAppId: 'cli_b', botName: 'Beta' },
  { larkAppId: 'cli_c', botName: 'Gamma' },
];

function member(larkAppId: string, overrides: Partial<Member> = {}): Member {
  return { larkAppId, botName: BOTS.find(b => b.larkAppId === larkAppId)?.botName, inChat: true, ...overrides };
}

function chat(memberBots: Member[], overrides: Partial<GroupChat> = {}): GroupChat {
  return { chatId: 'oc_src', name: 'Src Room', ownerId: 'cli_a', memberBots, ...overrides };
}

function json(body: unknown, status = 200): any {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

async function flush(): Promise<void> {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// 源码结构护栏(K4)：独立 Dashboard 的 buildGroupsMatrix 与 daemon IPC 是两个投影入口；
// 三态配置必须经同一 helper 原样透传，避免其中一处回退成布尔比较而静默丢掉 "others"。
it('wires tri-state serial input through the standalone groups matrix', () => {
  const source = readFileSync(new URL('../src/dashboard.ts', import.meta.url), 'utf8');
  expect(source).toContain('serialInput: groupSerialInputOrOff(serialInput)');
  expect(source).not.toContain('serialInput: serialInput === true');
});

describe('filterGroupChats — bot filter', () => {
  const chats = [
    chat([member('cli_a'), member('cli_b', { inChat: false })], { chatId: 'oc_1', name: 'One' }),
    chat([member('cli_b')], { chatId: 'oc_2', name: 'Two' }),
  ];

  it('keeps only chats where the chosen bot is actually in the chat', () => {
    expect(filterGroupChats(chats, { q: '', botId: 'cli_b' }).map(c => c.chatId)).toEqual(['oc_2']);
    expect(filterGroupChats(chats, { q: '', botId: 'cli_a' }).map(c => c.chatId)).toEqual(['oc_1']);
  });

  it('does not filter when no bot is chosen, and composes with the text query', () => {
    expect(filterGroupChats(chats, { q: '', botId: '' })).toHaveLength(2);
    expect(filterGroupChats(chats, { q: 'two', botId: '' }).map(c => c.chatId)).toEqual(['oc_2']);
    expect(filterGroupChats(chats, { q: 'one', botId: 'cli_b' })).toEqual([]);
  });
});

describe('groupCloneTemplate — prefill for "duplicate as new chat"', () => {
  it('takes in-chat roster bots, role bots and the most common oncall dir', () => {
    const source = chat([
      member('cli_a', { hasRole: true, oncallChat: { workingDir: '/srv/x' } }),
      member('cli_b', { oncallChat: { workingDir: '/srv/y' } }),
      member('cli_c', { hasRole: true, oncallChat: { workingDir: '/srv/x' } }),
      member('cli_gone', { hasRole: true }), // 已不在 roster：建群接口不认，不能预选
      member('cli_out', { inChat: false, hasRole: true }),
    ]);
    expect(groupCloneTemplate(source, BOTS)).toEqual({
      sourceChatId: 'oc_src',
      sourceName: 'Src Room',
      botIds: ['cli_a', 'cli_b', 'cli_c'],
      roleBotIds: ['cli_a', 'cli_c'],
      workingDir: '/srv/x',
    });
  });

  it('leaves the directory empty when nobody has an oncall binding', () => {
    expect(groupCloneTemplate(chat([member('cli_a')]), BOTS).workingDir).toBe('');
  });
});

describe('copyChatRoles — chat-level roles only', () => {
  it.each(['once', 'compact'])('copies explicit %s chat roles with settings, skips team defaults, reports failures', async injectMode => {
    const puts: Array<{ url: string; body: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (!init?.method) {
        if (url === '/api/roles/cli_a/oc_src') {
          return json({ hasRole: true, content: 'role A', injectMode, replyPrivately: true, effectiveSource: 'chat' });
        }
        // 只有团队默认角色：hasRole=false，不应复制成群级角色
        if (url === '/api/roles/cli_b/oc_src') {
          return json({ hasRole: false, content: null, hasEffectiveRole: true, effectiveContent: 'team', effectiveSource: 'team' });
        }
        if (url === '/api/roles/cli_c/oc_src') return json({ hasRole: true, content: 'role C' });
      }
      if (init?.method === 'PUT') {
        puts.push({ url, body: JSON.parse(String(init.body)) });
        if (url === '/api/roles/cli_c/oc_new') return json({ ok: false, error: 'bot_offline' }, 502);
        return json({ ok: true, changed: true });
      }
      throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
    }));

    const result = await copyChatRoles('oc_src', 'oc_new', ['cli_a', 'cli_b', 'cli_c']);

    expect(result.copied).toEqual(['cli_a']);
    expect(result.skipped).toEqual(['cli_b']);
    expect(result.failed).toEqual([{ larkAppId: 'cli_c', error: 'bot_offline' }]);
    expect(puts.find(p => p.url === '/api/roles/cli_a/oc_new')?.body)
      .toEqual({ content: 'role A', injectMode, replyPrivately: true });
    expect(puts.some(p => p.url.startsWith('/api/roles/cli_b/'))).toBe(false);
  });

  it('copies a known composition mode and refuses an unconfirmed one before writing', async () => {
    const put = vi.fn(() => json({ ok: true, changed: true }));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return put();
      return json({ hasRole: true, content: 'extension', compositionMode: url.includes('cli_a') ? 'append' : null });
    }));
    const outcome = await copyChatRoles('oc_src', 'oc_new', ['cli_a', 'cli_b']);
    expect(outcome.copied).toEqual(['cli_a']);
    expect(outcome.failed).toEqual([{ larkAppId: 'cli_b', error: 'source_role_unconfirmed' }]);
    const calls = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ content: 'extension', compositionMode: 'append' });
  });

  it('fails closed when hasRole is not true even if the GET carries content', async () => {
    // hasRole 是独立于 content.trim() 的门：异常/畸形回包（hasRole 非 true 却带正文）
    // 不允许 PUT 成群级角色——真实 daemon 下两者同源（hasRole = content !== null），
    // 这例钉的是门本身，防止重构时把双重防御误删成只看 trim()。
    const puts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        puts.push(String(_url));
        return json({ ok: true, changed: true });
      }
      return json({ hasRole: false, content: 'unexpected nonempty content' });
    }));

    const result = await copyChatRoles('oc_src', 'oc_new', ['cli_a']);

    expect(result.skipped).toEqual(['cli_a']);
    expect(result.copied).toEqual([]);
    expect(puts).toEqual([]);
  });
});

describe('summarizeBotSettings — overview matrix cells', () => {
  it('marks per-chat overrides as "on" and inherited/default values as "off"', () => {
    const cells = summarizeBotSettings(member('cli_a', {
      hasRole: true,
      replyMode: { override: 'chat', default: 'chat-topic', effective: 'chat', inherited: false },
      groupChatPolicy: {
        chatId: 'oc_src',
        override: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 10 } },
        botDefault: null,
        resolved: {
          humans: { effective: 'open', source: 'chat', override: 'open', botDefault: 'restricted' },
          bots: { effective: 'open', source: 'chat', override: 'open', botDefault: 'restricted' },
          botRounds: {
            effective: { mode: 'confirm', maxRounds: 10 },
            source: 'chat',
            override: { mode: 'confirm', maxRounds: 10 },
            botDefault: { mode: 'unlimited', maxRounds: 10 },
          },
        },
        isSessionGroup: false,
        legacyWholeChatGranted: false,
        isOncallChat: false,
        botLoopBreaker: { enabled: true, limit: 100 },
      },
      oncallChat: { workingDir: '/srv/repo' },
      agentCliId: 'codex',
      defaultModels: { codex: { model: 'gpt-x', reasoningEffort: 'high' } },
      serialInput: true,
      idleClose: { enabled: true, duration: 3, unit: 'days' },
      streamingCardChatEnabled: true,
      streamingCardMasterEnabled: true,
      pinStreamingCardEffectiveEnabled: true,
    }), tr);
    for (const cell of Object.values(cells)) expect(cell.tone).toBe('on');
    expect(cells.oncall.text).toBe('/srv/repo');
    expect(cells.model.text).toBe('gpt-x · high');
  });

  it('flags a chat-level switch that the bot-level master blocks', () => {
    const cells = summarizeBotSettings(member('cli_a', {
      streamingCardChatEnabled: true,
      streamingCardMasterEnabled: false,
      pinStreamingCardChatEnabled: true,
      pinStreamingCardMasterEnabled: false,
      pinStreamingCardEffectiveEnabled: false,
    }), tr);
    expect(cells.cardMode.tone).toBe('warn');
    expect(cells.pin.tone).toBe('warn');
  });

  it('treats a missing / inherited configuration as off', () => {
    const cells = summarizeBotSettings(member('cli_a', {
      replyMode: { override: null, default: 'chat-topic', effective: 'chat-topic', inherited: true },
      agentCliId: 'opencode',
    }), tr);
    expect(cells.role.tone).toBe('off');
    expect(cells.replyMode.tone).toBe('off');
    expect(cells.oncall.tone).toBe('off');
    expect(cells.model.tone).toBe('off');
    expect(cells.cardMode.tone).toBe('on'); // 默认继承 Bot 级开启
    expect(cells.pin.tone).toBe('off');
  });
});

describe('GroupListRow — in-chat bot chips', () => {
  function renderRow(memberBots: Member[], onManage = vi.fn()) {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(GroupListRow, {
        chat: chat(memberBots),
        bots: BOTS,
        tr,
        onAddBots: vi.fn(),
        onClone: vi.fn(),
        onManage,
      }));
    });
    return renderer;
  }

  it('lists only bots that are in the chat, and a chip opens that bot\'s settings', () => {
    const onManage = vi.fn();
    const renderer = renderRow([member('cli_a'), member('cli_b', { inChat: false }), member('cli_c')], onManage);
    const chips = renderer.root.findAll(node => node.type === 'button' && node.props.className === 'groups-bot-chip');
    expect(chips.map(chip => chip.props['data-bot'])).toEqual(['cli_a', 'cli_c']);

    act(() => { chips[1].props.onClick(); });
    expect(onManage).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'oc_src' }), 'cli_c');
  });

  it('clicking the row background opens the manage drawer but inner buttons do not double-fire', () => {
    const onManage = vi.fn();
    const renderer = renderRow([member('cli_a')], onManage);
    const row = renderer.root.findByProps({ 'data-chat': 'oc_src' });

    act(() => { row.props.onClick({ target: { closest: () => null } }); });
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(onManage).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: 'oc_src' }));

    act(() => { row.props.onClick({ target: { closest: () => ({}) } }); });
    expect(onManage).toHaveBeenCalledTimes(1);
  });
});

describe('ManageDialog — overview matrix drives the per-bot pane', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (/\/chat-mode\//.test(url)) return json({ ok: true, chatMode: 'group' });
      if (/\/members$/.test(url) || /\/grants/.test(url) || /\/blocked/.test(url)) return json({ ok: true, members: [], grants: [], blocked: [] });
      return json({ ok: true });
    }));
  });

  function renderManage(initialBotId?: string) {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ManageDialog, {
        chat: chat([member('cli_a'), member('cli_b'), member('cli_c', { inChat: false })]),
        initialBotId,
        tr,
        onClose: vi.fn(),
        onReloadGroups: async () => ({ chats: [], bots: [] }),
      }));
    });
    return renderer;
  }

  const panel = (renderer: TestRenderer.ReactTestRenderer, id: string) =>
    renderer.root.findByProps({ id: `g-manage-panel-${id}` });
  const visiblePane = (renderer: TestRenderer.ReactTestRenderer) =>
    panel(renderer, 'bots').findByProps({ className: 'g-bot-settings-host' }).children
      .filter((wrapper): wrapper is TestRenderer.ReactTestInstance => typeof wrapper !== 'string' && wrapper.props.hidden === false)
      .map(wrapper => wrapper.findByProps({ className: 'g-bot-settings' }).props['data-bot']);

  it('opens on the overview with one matrix row per in-chat bot', () => {
    const renderer = renderManage();
    expect(panel(renderer, 'overview').props.hidden).toBe(false);
    expect(panel(renderer, 'bots').props.hidden).toBe(true);
    const rows = panel(renderer, 'overview').findAll(node => node.type === 'tr' && node.props['data-bot']);
    expect(rows.map(row => row.props['data-bot'])).toEqual(['cli_a', 'cli_b']);
  });

  it('clicking a matrix row switches to that bot\'s settings', () => {
    const renderer = renderManage();
    const row = panel(renderer, 'overview').find(node => node.type === 'tr' && node.props['data-bot'] === 'cli_b');
    act(() => { row.props.onClick(); });
    expect(panel(renderer, 'bots').props.hidden).toBe(false);
    expect(visiblePane(renderer)).toEqual(['cli_b']);
  });

  it('opens straight on a bot when the row chip asked for one', async () => {
    const renderer = renderManage('cli_b');
    await flush();
    expect(panel(renderer, 'bots').props.hidden).toBe(false);
    expect(visiblePane(renderer)).toEqual(['cli_b']);
  });
});

describe('ManageDialog — leave receipts', () => {
  it.each([
    ['all refused', [{ larkAppId: 'cli_a', ok: false, error: 'not_in_chat' }, { larkAppId: 'cli_b', ok: false, error: 'daemon_offline' }], 'error', false],
    ['partly completed', [{ larkAppId: 'cli_a', ok: true }, { larkAppId: 'cli_b', ok: false, error: 'daemon_offline' }], 'warning', false],
    ['unconfirmed empty receipt', [], 'error', false],
    ['a missing item', [{ larkAppId: 'cli_a', ok: true }], 'warning', false],
    ['conflicting replies for one bot', [{ larkAppId:'cli_a', ok:true }, { larkAppId:'cli_a', ok:false },
        {larkAppId:'cli_b', ok:true}], 'warning', false],
    ['confirmed exit with a malformed cleanup envelope', [
      { larkAppId: 'cli_a', ok: true, closedSessions: {} }, { larkAppId: 'cli_b', ok: true },
    ], 'warning', true],
    ['confirmed exit with a malformed cleanup row', [
      { larkAppId: 'cli_a', ok: true, closedSessions: [null] }, { larkAppId: 'cli_b', ok: true },
    ], 'warning', true],
    ['confirmed with incomplete session cleanup', [
      { larkAppId: 'cli_a', ok: true, closedSessions: [{ ok: false }] }, { larkAppId: 'cli_b', ok: true },
    ], 'warning', true],
    ['all confirmed', [{ larkAppId: 'cli_a', ok: true }, { larkAppId: 'cli_b', ok: true }], 'success', true],
  ] as const)('%s', async (_name, result, kind, close) => {
    const writes: string[] = [];
    vi.mocked(confirm).mockResolvedValueOnce(true);
    vi.mocked(toast).mockClear();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') { writes.push(url); return json({ result }); }
      return json({});
    }));
    let view!: TestRenderer.ReactTestRenderer;
    const onClose = vi.fn();
    const room = chat([member('cli_a'), member('cli_b')]);
    await act(async () => {
      view = TestRenderer.create(React.createElement(ManageDialog, { chat: room, tr, onClose,
        onReloadGroups: async () => ({ chats: [room], bots: BOTS }) }));
    });
    try {
      for (const input of view.root.findAllByProps({ name: 'leave-bot' })) {
        await act(async () => input.props.onChange({ currentTarget: { checked: true }, target: { checked: true } }));
      }
      await act(async () => view.root.findByProps({ id: 'g-leave-btn' }).props.onClick());
      await flush();
      expect(writes).toEqual(['/api/groups/oc_src/leave']);
      expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('cli_b'), { kind });
      expect(onClose).toHaveBeenCalledTimes(close ? 1 : 0);
      if (!close) {
        const boxes = view.root.findAllByProps({ name: 'leave-bot' });
        expect(boxes.filter(box => box.props.checked).map(box => box.props.value))
          .toEqual(['cli_a','cli_b'].filter(id => {
            const replies = result.filter(item => item.larkAppId === id);
            return replies.length !== 1 || !replies[0]?.ok;
          }));
      }
    } finally { await act(async () => view.unmount()); }
  });
  it('requests a single confirmation, permits retry after cancel, and submits once across duplicate clicks', async () => {
    const room = chat([member('cli_a')]);
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json({});
      writes.push(JSON.parse(init.body as string));
      return json({ result: [{ larkAppId: 'cli_a', ok: true }] });
    }));
    const ask = vi.mocked(confirm);
    ask.mockClear();
    let resolve!: (answer: boolean) => void;
    ask.mockImplementation(() => new Promise<boolean>(done => { resolve = done; }));
    const onClose = vi.fn();
    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      view = TestRenderer.create(React.createElement(ManageDialog, { chat: room, tr, onClose,
        onReloadGroups: async () => ({ chats: [room], bots: BOTS }) }));
    });
    try {
      await act(async () => view.root.findByProps({ name: 'leave-bot' }).props.onChange({ currentTarget: { checked: true } }));
      for (const [attempt, answer] of [false, true].entries()) {
        const button = view.root.findByProps({ id: 'g-leave-btn' });
        await act(async () => { button.props.onClick(); button.props.onClick(); });
        expect(ask).toHaveBeenCalledTimes(attempt + 1);
        expect(writes).toEqual([]);
        await act(async () => resolve(answer));
      }
      expect(writes).toEqual([{ larkAppIds: ['cli_a'] }]);
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      ask.mockResolvedValue(false);
      await act(async () => view.unmount());
    }
  });

  it('reports an HTTP error envelope, keeps the selection, and retries after the guard resets', async () => {
    const room = chat([member('cli_a'), member('cli_b')]);
    let posts = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json({});
      posts += 1;
      if (posts === 1) return json({ error: 'upstream_boom' }, 500);
      return json({ result: [{ larkAppId: 'cli_a', ok: true }, { larkAppId: 'cli_b', ok: true }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(confirm).mockResolvedValue(true);
    vi.mocked(toast).mockClear();
    const onClose = vi.fn();
    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      view = TestRenderer.create(React.createElement(ManageDialog, { chat: room, tr, onClose,
        onReloadGroups: async () => ({ chats: [room], bots: BOTS }) }));
    });
    try {
      for (const input of view.root.findAllByProps({ name: 'leave-bot' })) {
        await act(async () => input.props.onChange({ currentTarget: { checked: true }, target: { checked: true } }));
      }
      await act(async () => view.root.findByProps({ id: 'g-leave-btn' }).props.onClick());
      await flush();
      expect(posts).toBe(1);
      expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('upstream_boom'), { kind: 'error' });
      expect(onClose).not.toHaveBeenCalled();
      expect(view.root.findAllByProps({ name: 'leave-bot' }).map(box => box.props.checked)).toEqual([true, true]);

      // The finally block released the duplicate-click guard, so a retry issues one POST and closes.
      await act(async () => view.root.findByProps({ id: 'g-leave-btn' }).props.onClick());
      await flush();
      expect(posts).toBe(2);
      expect(onClose).toHaveBeenCalledOnce();
      expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('cli_a'), { kind: 'success' });
    } finally {
      vi.mocked(confirm).mockResolvedValue(false);
      await act(async () => view.unmount());
    }
  });

  it('reports a network rejection, keeps the selection, and can retry successfully', async () => {
    const room = chat([member('cli_a')]);
    let posts = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json({});
      posts += 1;
      if (posts === 1) throw new Error('socket hang up');
      return json({ result: [{ larkAppId: 'cli_a', ok: true }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(confirm).mockResolvedValue(true);
    vi.mocked(toast).mockClear();
    const onClose = vi.fn();
    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      view = TestRenderer.create(React.createElement(ManageDialog, { chat: room, tr, onClose,
        onReloadGroups: async () => ({ chats: [room], bots: BOTS }) }));
    });
    try {
      await act(async () => view.root.findByProps({ name: 'leave-bot' }).props.onChange({ currentTarget: { checked: true } }));
      await act(async () => view.root.findByProps({ id: 'g-leave-btn' }).props.onClick());
      await flush();
      expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('socket hang up'), { kind: 'error' });
      expect(onClose).not.toHaveBeenCalled();
      expect(view.root.findByProps({ name: 'leave-bot' }).props.checked).toBe(true);

      await act(async () => view.root.findByProps({ id: 'g-leave-btn' }).props.onClick());
      await flush();
      expect(posts).toBe(2);
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      vi.mocked(confirm).mockResolvedValue(false);
      await act(async () => view.unmount());
    }
  });

  it('warns when the group list reload fails after all leaves confirmed but still closes', async () => {
    const room = chat([member('cli_a'), member('cli_b')]);
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json({});
      return json({ result: [{ larkAppId: 'cli_a', ok: true }, { larkAppId: 'cli_b', ok: true }] });
    }));
    vi.mocked(confirm).mockResolvedValue(true);
    vi.mocked(toast).mockClear();
    const onClose = vi.fn();
    const onReloadGroups = vi.fn(async () => { throw new Error('reload boom'); });
    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      view = TestRenderer.create(React.createElement(ManageDialog, { chat: room, tr, onClose, onReloadGroups }));
    });
    try {
      for (const input of view.root.findAllByProps({ name: 'leave-bot' })) {
        await act(async () => input.props.onChange({ currentTarget: { checked: true }, target: { checked: true } }));
      }
      await act(async () => view.root.findByProps({ id: 'g-leave-btn' }).props.onClick());
      await flush();
      await flush();
      expect(onReloadGroups).toHaveBeenCalledOnce();
      // 不钉提示文案：断言最后一条提示是字符串且级别为 warning，
      // 且成功回执（success）先于刷新失败警告出现；刷新 reject 不阻断关闭。
      const toastCalls = vi.mocked(toast).mock.calls;
      const lastToast = toastCalls[toastCalls.length - 1];
      expect(typeof lastToast[0]).toBe('string');
      expect(lastToast[1]).toEqual({ kind: 'warning' });
      expect(toastCalls.some(call => call[1]?.kind === 'success')).toBe(true);
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      vi.mocked(confirm).mockResolvedValue(false);
      await act(async () => view.unmount());
    }
  });

  it('prefers the HTTP status over a success-shaped result body on a non-2xx response', async () => {
    const room = chat([member('cli_a'), member('cli_b')]);
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json({});
      // HTTP 500 但携带外观成功的逐机器人回执：状态守卫必须先于回执解析生效。
      return { ok: false, status: 500, json: async () => ({
        result: [{ larkAppId: 'cli_a', ok: true }, { larkAppId: 'cli_b', ok: true }],
      }) };
    }));
    vi.mocked(confirm).mockResolvedValue(true);
    vi.mocked(toast).mockClear();
    const onClose = vi.fn();
    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      view = TestRenderer.create(React.createElement(ManageDialog, { chat: room, tr, onClose,
        onReloadGroups: async () => ({ chats: [room], bots: BOTS }) }));
    });
    try {
      for (const input of view.root.findAllByProps({ name: 'leave-bot' })) {
        await act(async () => input.props.onChange({ currentTarget: { checked: true }, target: { checked: true } }));
      }
      await act(async () => view.root.findByProps({ id: 'g-leave-btn' }).props.onClick());
      await flush();
      const toastCalls = vi.mocked(toast).mock.calls;
      const lastToast = toastCalls[toastCalls.length - 1];
      expect(lastToast[1]).toEqual({ kind: 'error' });
      expect(String(lastToast[0])).toContain('HTTP 500');
      expect(toastCalls.some(call => call[1]?.kind === 'success')).toBe(false);
      expect(onClose).not.toHaveBeenCalled();
      expect(view.root.findAllByProps({ name: 'leave-bot' }).map(box => box.props.checked)).toEqual([true, true]);
    } finally {
      vi.mocked(confirm).mockResolvedValue(false);
      await act(async () => view.unmount());
    }
  });

  it('reports a 2xx response whose body lacks a result array as unconfirmed', async () => {
    const room = chat([member('cli_a')]);
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json({});
      return json({ unexpected: true }); // 200，但没有 result 数组
    }));
    vi.mocked(confirm).mockResolvedValue(true);
    vi.mocked(toast).mockClear();
    const onClose = vi.fn();
    let view!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      view = TestRenderer.create(React.createElement(ManageDialog, { chat: room, tr, onClose,
        onReloadGroups: async () => ({ chats: [room], bots: BOTS }) }));
    });
    try {
      await act(async () => view.root.findByProps({ name: 'leave-bot' }).props.onChange({ currentTarget: { checked: true } }));
      await act(async () => view.root.findByProps({ id: 'g-leave-btn' }).props.onClick());
      await flush();
      const toastCalls = vi.mocked(toast).mock.calls;
      const lastToast = toastCalls[toastCalls.length - 1];
      expect(lastToast[1]).toEqual({ kind: 'error' });
      expect(String(lastToast[0])).toContain('HTTP 200');
      expect(onClose).not.toHaveBeenCalled();
      expect(view.root.findByProps({ name: 'leave-bot' }).props.checked).toBe(true);
    } finally {
      vi.mocked(confirm).mockResolvedValue(false);
      await act(async () => view.unmount());
    }
  });

  it('refreshes the roster after stale not_in_chat receipts so retries do not loop on the stale id', async () => {
    const room = chat([member('cli_a')]);
    let posts = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json({});
      posts += 1;
      return json({ result: [{ larkAppId: 'cli_a', ok: false, error: 'not_in_chat' }] });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(confirm).mockResolvedValue(true);
    vi.mocked(toast).mockClear();
    const onClose = vi.fn();
    // 模拟父组件强制刷新后拿到的新快照：陈旧成员已不在群。
    const onReloadGroups = vi.fn(async () => {
      room.memberBots = [];
      return { chats: [room], bots: BOTS };
    });
    let view!: TestRenderer.ReactTestRenderer;
    const renderDialog = () => React.createElement(ManageDialog, { chat: room, tr, onClose, onReloadGroups });
    await act(async () => { view = TestRenderer.create(renderDialog()); });
    try {
      await act(async () => view.root.findByProps({ name: 'leave-bot' }).props.onChange({ currentTarget: { checked: true } }));
      await act(async () => view.root.findByProps({ id: 'g-leave-btn' }).props.onClick());
      await flush();
      expect(posts).toBe(1);
      expect(onReloadGroups).toHaveBeenCalledOnce();
      expect(vi.mocked(toast).mock.calls[vi.mocked(toast).mock.calls.length - 1][1]).toEqual({ kind: 'error' });
      expect(onClose).not.toHaveBeenCalled();

      // 父组件以刷新后的名册重渲染：陈旧复选框消失，选择裁剪 effect 收敛状态。
      await act(async () => { view.update(renderDialog()); });
      await flush();
      expect(view.root.findAllByProps({ name: 'leave-bot' })).toHaveLength(0);

      // 再次触发：陈旧 id 已不在在群集合，不会再发出第二个 POST。
      const button = view.root.findByProps({ id: 'g-leave-btn' });
      await act(async () => { button.props.onClick(); });
      await flush();
      expect(posts).toBe(1);
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      vi.mocked(confirm).mockResolvedValue(false);
      await act(async () => view.unmount());
    }
  });

});

describe('ManageDialog — body stream failures are network errors, not HTTP 200', () => {
  // Simulate undici failing to deliver the JSON body after headers: the
  // response itself is HTTP 200 but response.json() rejects with TypeError.
  function streamFailureResponse(status = 200): any {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => { throw new TypeError('terminated'); },
    };
  }
  const networkText = loadFailureText({ kind: 'network' });

  function renderDialog() {
    let renderer!: TestRenderer.ReactTestRenderer;
    const room = chat([member('cli_a'), member('cli_b')]);
    act(() => {
      renderer = TestRenderer.create(React.createElement(ManageDialog, {
        chat: room, tr, onClose: vi.fn(),
        onReloadGroups: async () => ({ chats: [room], bots: BOTS }),
      }));
    });
    return { renderer, room };
  }

  it('leave: reports the body stream break as a network failure', async () => {
    vi.mocked(confirm).mockResolvedValueOnce(true);
    vi.mocked(toast).mockClear();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/leave')) return streamFailureResponse(200);
      return json({ ok: true });
    }));
    const { renderer } = renderDialog();
    try {
      for (const input of renderer.root.findAllByProps({ name: 'leave-bot' })) {
        await act(async () => input.props.onChange({ currentTarget: { checked: true }, target: { checked: true } }));
      }
      await act(async () => renderer.root.findByProps({ id: 'g-leave-btn' }).props.onClick());
      await flush();
      expect(toast).toHaveBeenCalledTimes(1);
      const message = vi.mocked(toast).mock.calls[0][0] as string;
      expect(message).toContain(networkText);
      expect(message).not.toContain('HTTP 200');
    } finally {
      await act(async () => renderer.unmount());
      vi.mocked(confirm).mockResolvedValue(false);
    }
  });

  it('disband: complete non-JSON bodies (401 HTML, empty 204) do not crash on respBody.ok', async () => {
    vi.mocked(confirm).mockResolvedValueOnce(true);
    vi.mocked(toast).mockClear();
    const nonJson = (status: number): any => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => { throw new SyntaxError('Unexpected token <'); },
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/disband')) return nonJson(204);
      return json({ ok: true });
    }));
    const { renderer } = renderDialog();
    try {
      await act(async () => renderer.root.findByProps({ id: 'g-disband-btn' }).props.onClick());
      await flush();
      const message = vi.mocked(toast).mock.lastCall?.[0] as string | undefined;
      expect(message).toBeTruthy();
      expect(message).not.toContain('Cannot read properties');
      expect(message).toContain('HTTP 204');
    } finally {
      await act(async () => renderer.unmount());
      vi.mocked(confirm).mockResolvedValue(false);
    }
  });

  it('disband: a 401 HTML body is reported with the unauthorized copy, not a TypeError', async () => {
    vi.mocked(confirm).mockResolvedValueOnce(true);
    vi.mocked(toast).mockClear();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/disband')) {
        return { ok: false, status: 401, json: async () => { throw new SyntaxError('<html>'); } };
      }
      return json({ ok: true });
    }));
    const { renderer } = renderDialog();
    try {
      await act(async () => renderer.root.findByProps({ id: 'g-disband-btn' }).props.onClick());
      await flush();
      const message = vi.mocked(toast).mock.lastCall?.[0] as string | undefined;
      expect(message).toBeTruthy();
      expect(message).not.toContain('Cannot read properties');
      expect(message).toContain(tr('errors.unauthorized'));
    } finally {
      await act(async () => renderer.unmount());
      vi.mocked(confirm).mockResolvedValue(false);
    }
  });

  it('disband: every stream break is collected as a network error line', async () => {
    vi.mocked(confirm).mockResolvedValueOnce(true);
    vi.mocked(toast).mockClear();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/disband')) return streamFailureResponse(200);
      return json({ ok: true });
    }));
    const { renderer } = renderDialog();
    try {
      await act(async () => renderer.root.findByProps({ id: 'g-disband-btn' }).props.onClick());
      await flush();
      const message = vi.mocked(toast).mock.lastCall?.[0] as string | undefined;
      expect(message).toBeTruthy();
      expect(message).toContain(networkText);
      expect(message).not.toContain('HTTP 200');
    } finally {
      await act(async () => renderer.unmount());
      vi.mocked(confirm).mockResolvedValue(false);
    }
  });
});

describe('ManageDialog — tabs show their content directly', () => {
  function renderDialog(urls: string[]) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      if (/\/chat-mode\//.test(url)) return json({ ok: true, chatMode: 'group' });
      if (url.endsWith('/members-display')) return json({ members: [{ openId: 'ou_u1', name: '成员甲', memberType: 'user' }] });
      if (url.endsWith('/blocked-users')) return json({ ok: true, raw: [], resolved: [] });
      if (url.endsWith('/grants/chat')) return json({ ok: true, subjects: [] });
      return json({ ok: true });
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(ManageDialog, {
        chat: chat([member('cli_a'), member('cli_b')]),
        tr,
        onClose: vi.fn(),
        onReloadGroups: async () => ({ chats: [], bots: [] }),
      }));
    });
    return renderer;
  }
  const panel = (renderer: TestRenderer.ReactTestRenderer, id: string) =>
    renderer.root.findByProps({ id: `g-manage-panel-${id}` });
  const tabButton = (renderer: TestRenderer.ReactTestRenderer, id: string) =>
    renderer.root.findByProps({ id: `g-manage-tab-${id}` });

  it('member access: no collapsed block or repeated title, and it loads only once the tab is opened', async () => {
    const urls: string[] = [];
    const renderer = renderDialog(urls);
    await flush();
    // 打开抽屉不该为成员权限发请求
    expect(urls.some(url => url.endsWith('/members-display'))).toBe(false);

    act(() => { tabButton(renderer, 'access').props.onClick(); });
    await flush();
    const access = panel(renderer, 'access');
    expect(access.props.hidden).toBe(false);
    expect(access.findAllByType('details')).toHaveLength(0);
    expect(access.findAllByType('legend')).toHaveLength(0);
    expect(access.findAllByProps({ 'data-member-row': 'ou_u1' })).toHaveLength(1);
    expect(urls.filter(url => url.endsWith('/members-display'))).toHaveLength(1);

    // 切走再切回：常驻挂载，不重复加载
    act(() => { tabButton(renderer, 'overview').props.onClick(); });
    act(() => { tabButton(renderer, 'access').props.onClick(); });
    await flush();
    expect(urls.filter(url => url.endsWith('/members-display'))).toHaveLength(1);
  });

  it('collaboration: the tab label is the only title (no legend repeating it)', () => {
    const renderer = renderDialog([]);
    const collab = panel(renderer, 'collab');
    expect(collab.findAllByType('legend')).toHaveLength(0);
    expect(collab.findByProps({ className: 'g-collaboration-mode' }).props['aria-label']).toBe(tr('groups.collaborationMode'));
  });
});

describe('CreateDialog — duplicate as new chat', () => {
  it('prefills the source bots, creates the chat, then copies the selected bots\' chat roles', async () => {
    const calls: Array<{ method: string; url: string; body?: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === '/api/feed-groups') return json({ ok: true, groups: [], larkAppId: 'cli_a' });
      if (url === '/api/groups/create') return json({ ok: true, chatId: 'oc_new', creator: 'cli_a' });
      if (method === 'GET' && url.startsWith('/api/roles/')) return json({ hasRole: true, content: `role of ${url}` });
      if (method === 'PUT' && url.startsWith('/api/roles/')) return json({ ok: true, changed: true });
      throw new Error(`unexpected ${method} ${url}`);
    }));
    vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, getElementById() { return null; } });
    const nativeFormData = globalThis.FormData;
    (globalThis as any).FormData = class {
      get(name: string): string { return name === 'bindWorkingDir' ? '/srv/x' : ''; }
    };
    const onCreated = vi.fn();
    const template = groupCloneTemplate(chat([
      member('cli_a', { hasRole: true }),
      member('cli_b', { hasRole: true }),
    ]), BOTS);

    try {
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(CreateDialog, {
          bots: BOTS,
          template,
          tr,
          onClose: vi.fn(),
          onCreated,
          setTimer: () => 0,
        }));
      });
      const checked = renderer.root.findAll(node => node.type === 'input' && node.props.type === 'checkbox' && node.props.checked === true)
        .map(node => node.props.value);
      expect(checked).toEqual(expect.arrayContaining(['cli_a', 'cli_b']));

      // 取消 Beta：它的群角色也不该被复制
      act(() => {
        renderer.root.findByProps({ type: 'checkbox', value: 'cli_b' }).props.onChange({ currentTarget: { checked: false } });
      });
      await act(async () => {
        renderer.root.findByProps({ id: 'g-createform' }).props.onSubmit({ preventDefault() {}, currentTarget: {} });
      });
      await flush();

      const create = calls.find(call => call.url === '/api/groups/create');
      expect(create?.body).toMatchObject({ larkAppIds: ['cli_a'], bindWorkingDir: '/srv/x' });
      expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'oc_new' }), ['cli_a'], '');
      const rolePuts = calls.filter(call => call.method === 'PUT').map(call => call.url);
      expect(rolePuts).toEqual(['/api/roles/cli_a/oc_new']);
      expect(renderer.root.findAll(node => node.props.className === 'hint-ok'
        && String(node.children.join('')).includes('已复制 1 个群角色'))).toHaveLength(1);
    } finally {
      (globalThis as any).FormData = nativeFormData;
    }
  });

  it('skips role copies for bots the create response marks invalid', async () => {
    // 两个 bot 都勾选且都有群角色；建群接口报 cli_b 无效（没进群），
    // 角色复制必须把它剔除，不能给不在新群里的 bot 写角色。
    const calls: Array<{ method: string; url: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url });
      if (url === '/api/feed-groups') return json({ ok: true, groups: [], larkAppId: 'cli_a' });
      if (url === '/api/groups/create') {
        return json({ ok: true, chatId: 'oc_new', creator: 'cli_a', invalidBotIds: ['cli_b'] });
      }
      if (method === 'GET' && url.startsWith('/api/roles/')) return json({ hasRole: true, content: `role ${url}` });
      if (method === 'PUT' && url.startsWith('/api/roles/')) return json({ ok: true, changed: true });
      throw new Error(`unexpected ${method} ${url}`);
    }));
    vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, getElementById() { return null; } });
    const nativeFormData = globalThis.FormData;
    (globalThis as any).FormData = class {
      get(name: string): string { return name === 'bindWorkingDir' ? '/srv/x' : ''; }
    };
    const template = groupCloneTemplate(chat([
      member('cli_a', { hasRole: true }),
      member('cli_b', { hasRole: true }),
    ]), BOTS);

    try {
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(CreateDialog, {
          bots: BOTS,
          template,
          tr,
          onClose: vi.fn(),
          onCreated: vi.fn(),
          setTimer: () => 0,
        }));
      });
      await act(async () => {
        renderer.root.findByProps({ id: 'g-createform' }).props.onSubmit({ preventDefault() {}, currentTarget: {} });
      });
      await flush();

      const rolePuts = calls.filter(call => call.method === 'PUT').map(call => call.url);
      expect(rolePuts).toEqual(['/api/roles/cli_a/oc_new']);
    } finally {
      (globalThis as any).FormData = nativeFormData;
    }
  });
});

describe('CreateDialog — Dashboard login denial on submit', () => {
  async function submitWith(createResponse: any): Promise<string> {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/feed-groups') return json({ ok: true, groups: [], larkAppId: 'cli_a' });
      if (url === '/api/groups/create') return createResponse;
      if (url.startsWith('/api/roles/')) return json({ hasRole: false });
      throw new Error(`unexpected ${url}`);
    }));
    vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, getElementById() { return null; } });
    const nativeFormData = globalThis.FormData;
    (globalThis as any).FormData = class { get(): string { return ''; } };
    try {
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(CreateDialog, {
          bots: BOTS,
          template: groupCloneTemplate(chat([member('cli_a')]), BOTS),
          tr,
          onClose: vi.fn(),
          onCreated: vi.fn(),
          setTimer: () => 0,
        }));
      });
      await act(async () => {
        renderer.root.findByProps({ id: 'g-createform' }).props.onSubmit({ preventDefault() {}, currentTarget: {} });
      });
      await flush();
      return JSON.stringify(renderer.toJSON());
    } finally {
      (globalThis as any).FormData = nativeFormData;
    }
  }

  it('shows the re-login hint instead of a bare HTTP 401 when the Dashboard login expired', async () => {
    const html401 = {
      ok: false,
      status: 401,
      headers: new Headers(),
      json: async () => { throw new SyntaxError('Unexpected token <'); },
    };
    const rendered = await submitWith(html401);
    expect(rendered).toContain('botmux dashboard');
    expect(rendered).not.toContain('HTTP 401');
  });

  it('keeps the server error for ordinary create failures', async () => {
    const rendered = await submitWith({ ...json({ ok: false, error: 'chat_create_failed' }, 500), headers: new Headers() });
    expect(rendered).toContain('chat_create_failed');
  });

  it('reports a network failure, not re-login, when the 401 body stream truncates', async () => {
    // 真实 ReadableStream：响应头/状态是 401，但 body 吐半截 JSON 后以 TypeError 断流。
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":false,"error":"unauthor'));
        controller.error(new TypeError('terminated'));
      },
    });
    const truncated = new Response(stream, { status: 401, headers: { 'content-type': 'application/json' } });
    const rendered = await submitWith(truncated);
    expect(rendered).toContain(loadFailureText({ kind: 'network' }));
    expect(rendered).not.toContain(loadFailureText({ kind: 'dashboard-auth' }));
  });

  it('keeps the Workbench-only guidance when a workbench-scope 401 body truncates', async () => {
    // 响应头带 workbench scope：该分类由头决定，body 断流不能退化成网络错误。
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('<html>partial'));
        controller.error(new TypeError('terminated'));
      },
    });
    const truncated = new Response(stream, {
      status: 401,
      headers: { 'content-type': 'text/html', 'x-botmux-auth-scope': 'workbench' },
    });
    const rendered = await submitWith(truncated);
    const workbenchText = dashboardAuthDenialText(
      { status: 401, headers: new Headers({ 'x-botmux-auth-scope': 'workbench' }) },
      undefined,
    );
    expect(rendered).toContain(workbenchText);
    expect(rendered).not.toContain(loadFailureText({ kind: 'network' }));
  });
});

describe('GroupsPage — bot avatars', () => {
  it('shows the roster avatar for in-chat bots (memberBots carry no avatar URL)', async () => {
    __testOnly_resetGroupsSnapshotCache();
    vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, getElementById() { return null; } });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/groups') {
        return json({
          bots: [{ larkAppId: 'cli_a', botName: 'Alpha', botAvatarUrl: 'https://cdn.example/alpha.png' }, { larkAppId: 'cli_b', botName: 'Beta' }],
          // 与 /api/groups 真实形状一致：memberBots 只有名字和设置，没有 botAvatarUrl
          chats: [chat([member('cli_a'), member('cli_b')])],
        });
      }
      throw new Error(`unexpected ${url}`);
    }));
    renderGroupsPage({} as HTMLElement);
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(pageMount.node as React.ReactElement); });
    await vi.waitFor(async () => {
      await act(async () => undefined);
      expect(renderer.root.findAll(node => node.props.className === 'groups-bot-chip')).toHaveLength(2);
    });
    const avatarHtml = (botId: string) => renderer.root
      .find(node => node.props.className === 'groups-bot-chip' && node.props['data-bot'] === botId)
      .findAll(node => typeof node.props.dangerouslySetInnerHTML?.__html === 'string')[0]
      .props.dangerouslySetInnerHTML.__html as string;
    expect(avatarHtml('cli_a')).toContain('src="https://cdn.example/alpha.png"');
    expect(avatarHtml('cli_b')).not.toContain('<img');
    act(() => renderer.unmount());
  });
});

// Kimi R2（review 6144145174）第 4 项接线回归：协作面板的刷新/保存跟随重读走
// strictStaleFailure 选项，使交错中旧代际请求自己的失败也能上抛给 refreshRuntime；
// 其它面板仍用 reload 的默认代际归一策略（由 dashboard-streaming-card-pin-toggle 套件锁定）。
describe('ManageDialog — project progress refresh uses strict stale failure', () => {
  it('passes strictStaleFailure when the collab panel reloads', async () => {
    const projectChat = chat([member('cli_a'), member('cli_b')], {
      chatId: 'oc_project', name: 'Project Room', collaborationMode: 'project',
      projectRuntime: {
        status: 'active', phase: 'Review', focus: '', progress: 0, remaining: '', cardPinned: false,
        workstreamCount: 4, completedWorkstreamCount: 0, blockerCount: 2, updatedAt: '2026-12-01T08:00:00Z',
      },
    });
    const onReloadGroups = vi.fn(async () => ({ chats: [projectChat], bots: BOTS }));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ManageDialog, {
        chat: projectChat, tr, onClose: vi.fn(), onReloadGroups,
      }));
    });
    try {
      const refresh = renderer.root.findAllByType('button')
        .find(button => button.children.join('') === '刷新项目进度');
      expect(refresh).toBeTruthy();
      await act(async () => { refresh!.props.onClick(); });
      await flush();
      expect(onReloadGroups).toHaveBeenCalledWith({ force: true, strictStaleFailure: true });
    } finally {
      await act(async () => renderer.unmount());
    }
  });
});
