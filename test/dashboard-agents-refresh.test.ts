import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement, Fragment } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { AgentEditor, AgentsPage } from '../src/dashboard/web/agents-page.js';
import { ConfirmModalRoot } from '../src/dashboard/web/confirm-modal.js';
import { ToastStack } from '../src/dashboard/web/toast.js';
import { store } from '../src/dashboard/web/store.js';
import { fallbackCliOptionsState, type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { t, ui } from '../src/dashboard/web/ui.js';
import { normalizeAgentInput, type AgentProfile } from '../src/dashboard/agent-profiles-model.js';

const saved = 'Saved description';
const draft = 'Unsaved description';
const refreshed = 'Updated description from server';
const refreshPaths = ['/api/agents', '/api/bots', '/api/cli-options?probe=none'];
let renderer: ReactTestRenderer | undefined;
const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

function stubWindowWithTimers() {
  return {
    requestAnimationFrame: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setTimeout: (fn: (...args: unknown[]) => void, ms?: number) => {
      const id = globalThis.setTimeout(() => {
        pendingTimers.delete(id);
        fn();
      }, ms);
      pendingTimers.add(id);
      return id;
    },
    clearTimeout: (id: ReturnType<typeof setTimeout>) => {
      pendingTimers.delete(id);
      globalThis.clearTimeout(id);
    },
  };
}

function button(root: TestRenderer.ReactTestInstance, props: Record<string, unknown>) {
  return root.findAllByProps(props).find(node => node.type === 'button')!;
}

function description(root: TestRenderer.ReactTestInstance) {
  return root.findAllByType('input').find(input => input.props['aria-label'] === t('agents.description'))!;
}

function nameInput(root: TestRenderer.ReactTestInstance) {
  return root.findAllByType('input').find(input => input.props['aria-label'] === t('agents.name'))!;
}

function dialog(root: TestRenderer.ReactTestInstance) {
  return root.findByType(ConfirmModalRoot).findByType('dialog');
}

function acceptRefresh(root: TestRenderer.ReactTestInstance) {
  dialog(root).findAllByType('button').find(node => node.children.includes(t('agents.refresh')))!.props.onClick();
}

function renderPage(showAgents: boolean) {
  return createElement(
    Fragment,
    null,
    showAgents ? createElement(AgentsPage) : null,
    createElement(ConfirmModalRoot),
    createElement(ToastStack),
  );
}

afterEach(async () => {
  if (renderer) {
    const confirmRoots = renderer.root.findAllByType(ConfirmModalRoot);
    if (confirmRoots.length > 0) {
      await act(async () => {
        // Settle any prompt left by a failed assertion before unmounting the shared modal root.
        dialog(renderer!.root).findAllByProps({ className: 'btn-cancel' })[0]?.props.onClick();
      });
    }
    await act(async () => renderer!.unmount());
    renderer = undefined;
  }
  for (const timer of pendingTimers) globalThis.clearTimeout(timer);
  pendingTimers.clear();
  ui.authed = true;
  ui.locale = 'zh';
  vi.unstubAllGlobals();
});

async function mount(options?: {
  descriptions?: string[];
  hash?: string;
}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('location', { hash: options?.hash ?? '#/agents?agent=example' });
  vi.stubGlobal('window', stubWindowWithTimers());
  let reads = 0;
  const sequence = options?.descriptions ?? [saved, refreshed];
  const fetchMock = vi.fn(async (path: string) => {
    if (path === '/api/agents') {
      const desc = sequence[Math.min(reads++, sequence.length - 1)]!;
      return Response.json({
        agents: [{ id: 'example', name: 'Example', description: desc }],
        links: {},
      });
    }
    if (path === '/api/bots') return Response.json({ bots: [] });
    if (path === '/api/cli-options?probe=none') return Response.json({ options: [] });
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => {
    renderer = TestRenderer.create(renderPage(true));
  });
  const root = renderer!.root;
  expect(description(root).props.value).toBe(sequence[0]);
  fetchMock.mockClear();
  return {
    root,
    fetchMock,
    requests: () => fetchMock.mock.calls.map(([path]) => path).sort(),
    refresh: () => act(async () => button(root, { 'aria-label': t('agents.refresh') }).props.onClick()),
    leavePage: () => renderer!.update(renderPage(false)),
    edit: async (value = draft) => {
      await act(async () => description(root).props.onChange({ currentTarget: { value } }));
      expect(description(root).props.value).toBe(value);
    },
  };
}

describe('Agent page manual refresh', () => {
  it('asks before discarding a draft and does not refetch if canceled', async () => {
    const { root, fetchMock, refresh, edit } = await mount();
    await edit();
    await refresh();
    expect(dialog(root).props['aria-labelledby']).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => button(dialog(root), { className: 'btn-cancel' }).props.onClick());
    expect(dialog(root).props['aria-labelledby']).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(description(root).props.value).toBe(draft);
  });

  it('refetches and replaces the draft with server values after confirmation', async () => {
    const { root, fetchMock, requests, refresh, edit } = await mount();
    await edit();
    await refresh();
    expect(dialog(root).props['aria-labelledby']).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => acceptRefresh(root));
    expect(dialog(root).props['aria-labelledby']).toBeUndefined();
    expect(requests()).toEqual(refreshPaths);
    expect(description(root).props.value).toBe(refreshed);
  });

  it('withdraws the pending dialog without refetching when the page unmounts', async () => {
    const { root, fetchMock, edit, leavePage } = await mount();
    await edit();
    await act(async () => {
      const refreshButton = button(root, { 'aria-label': t('agents.refresh') });
      refreshButton.props.onClick();
      refreshButton.props.onClick();
    });
    expect(dialog(root).props['aria-labelledby']).toBeDefined();
    await act(async () => leavePage());
    expect(dialog(root).props['aria-labelledby']).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not refetch if the page unmounts before the accepted refresh resumes', async () => {
    const { root, fetchMock, refresh, edit, leavePage } = await mount();
    await edit();
    await refresh();
    act(() => {
      acceptRefresh(root);
      leavePage();
    });
    await act(async () => {});
    expect(dialog(root).props['aria-labelledby']).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refetches without a dialog when the editor is clean', async () => {
    const { root, requests, refresh } = await mount();
    await refresh();
    expect(dialog(root).props['aria-labelledby']).toBeUndefined();
    expect(requests()).toEqual(refreshPaths);
    expect(description(root).props.value).toBe(refreshed);
  });

  it('refetches without a dialog after leaving the dirty editor for the graph', async () => {
    const { root, requests, refresh, edit } = await mount();
    await edit();
    await act(async () => button(root, { role: 'tab', 'aria-selected': false }).props.onClick());
    expect(root.findAllByType('input')).toHaveLength(0);
    await refresh();
    expect(dialog(root).props['aria-labelledby']).toBeUndefined();
    expect(requests()).toEqual(refreshPaths);
  });

  it('resets a dirty draft after confirmed manual refresh even when server values are unchanged', async () => {
    const { root, requests, refresh, edit } = await mount({ descriptions: [saved, saved] });
    await edit();
    await refresh();
    expect(dialog(root).props['aria-labelledby']).toBeDefined();
    await act(async () => acceptRefresh(root));
    expect(requests()).toEqual(refreshPaths);
    expect(description(root).props.value).toBe(saved);
  });
});

describe('Agent page background SSE refresh', () => {
  it('preserves dirty draft and validation error when background bots.changed returns unchanged agent data', async () => {
    const { root, requests, edit } = await mount({ descriptions: [saved, saved] });
    await edit();
    await act(async () => nameInput(root).props.onChange({ currentTarget: { value: '   ' } }));
    const saveButton = root.findAllByProps({ className: 'primary' }).find(node => node.type === 'button')!;
    await act(async () => saveButton.props.onClick());
    expect(root.findAllByProps({ className: 'ag-error' }).length).toBe(1);

    await act(async () => {
      store.applySse('bots.changed', { digest: 'same-agent' });
    });

    expect(requests()).toEqual(refreshPaths);
    expect(description(root).props.value).toBe(draft);
    expect(nameInput(root).props.value).toBe('   ');
    expect(root.findAllByProps({ className: 'ag-error' }).length).toBe(1);
    expect(root.findAllByProps({ className: 'ag-warn' }).length).toBe(0);
  });

  it('auto-updates editor fields when background refresh brings remote changes to a clean editor', async () => {
    const { root, requests } = await mount({ descriptions: [saved, refreshed] });

    await act(async () => {
      store.applySse('bots.changed', { digest: 'remote-update-clean' });
    });

    expect(requests()).toEqual(refreshPaths);
    expect(description(root).props.value).toBe(refreshed);
    expect(root.findAllByProps({ className: 'ag-savebar' })).toHaveLength(0);
  });

  it.each(['zh', 'en'] as const)('keeps dirty draft on real remote update, shows bilingual notice (%s), and allows discarding to load latest', async locale => {
    ui.locale = locale;
    const { root, requests, edit } = await mount({ descriptions: [saved, refreshed] });
    await edit();

    await act(async () => {
      store.applySse('bots.changed', { digest: `remote-update-dirty-${locale}` });
    });

    expect(requests()).toEqual(refreshPaths);
    expect(description(root).props.value).toBe(draft);

    const warnNodes = root.findAllByProps({ className: 'ag-warn' });
    expect(warnNodes).toHaveLength(1);
    const warnText = warnNodes[0]!.children.join('');
    if (locale === 'en') expect(warnText).toContain('updated in the background');
    else expect(warnText).toContain('后台已有更新');

    const savebar = root.findByProps({ className: 'ag-savebar' });
    const discardBtn = savebar.findAllByType('button').find(btn => btn.props.className !== 'primary')!;
    await act(async () => discardBtn.props.onClick());

    expect(description(root).props.value).toBe(refreshed);
    expect(root.findAllByProps({ className: 'ag-warn' })).toHaveLength(0);
    expect(root.findAllByProps({ className: 'ag-savebar' })).toHaveLength(0);
  });
});

describe('AgentEditor save and sync resilience', () => {
  it('syncs against the latest linkedBots after awaiting CLI-switch confirmation', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('location', { hash: '#/agents?agent=example' });
    vi.stubGlobal('window', stubWindowWithTimers());

    let links: Record<string, string> = { bot_a: 'example' };
    let botsPayload: BotDefaultsRow[] = [
      { larkAppId: 'bot_a', botName: 'Bot A', online: true, cliId: 'claude-code' },
      { larkAppId: 'bot_b', botName: 'Bot B', online: true, cliId: 'claude-code' },
    ];
    let agentPayload: AgentProfile = {
      id: 'example',
      name: 'Example',
      description: '',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      exec: { cliId: 'claude-code', model: '', reasoningEffort: '', configDir: '' },
    };

    const syncedBots: string[] = [];
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (path === '/api/agents' && method === 'GET') {
        return Response.json({ agents: [agentPayload], links });
      }
      if (path === '/api/bots' && method === 'GET') {
        return Response.json({ bots: botsPayload });
      }
      if (path === '/api/cli-options?probe=none') {
        return Response.json({
          options: [
            { id: 'claude-code', label: 'Claude Code' },
            { id: 'codex', label: 'Codex' },
          ],
        });
      }
      if (path.startsWith('/api/cli-models')) {
        return Response.json({ models: [], source: 'static' });
      }
      if (path === '/api/agents/example' && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        agentPayload = { ...agentPayload, ...body.agent };
        return Response.json({ agent: agentPayload, agents: [agentPayload], links });
      }
      const match = /^\/api\/bots\/([^/]+)\/agent$/.exec(path);
      if (match && method === 'PUT') {
        syncedBots.push(decodeURIComponent(match[1]!));
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      renderer = TestRenderer.create(renderPage(true));
    });
    const root = renderer!.root;

    // Switch CLI from claude-code -> codex so save() opens the CLI switch confirmation modal.
    const cliDropdown = root.findByProps({ dataInput: 'agentExecCli' });
    await act(async () => cliDropdown.props.onChange('codex'));

    const saveButton = root.findByProps({ className: 'ag-savebar' }).findByProps({ className: 'primary' });
    await act(async () => saveButton.props.onClick());
    expect(dialog(root).props['aria-labelledby']).toBeDefined();

    // While confirm modal is pending, SSE reports that bot_a was unlinked and bot_b was linked instead.
    links = { bot_b: 'example' };
    botsPayload = [
      { larkAppId: 'bot_a', botName: 'Bot A', online: true, cliId: 'claude-code' },
      { larkAppId: 'bot_b', botName: 'Bot B', online: true, cliId: 'claude-code' },
    ];
    await act(async () => {
      store.applySse('bots.changed', { digest: 'relinked-during-confirm' });
    });

    // Confirm save; sync must target the latest linked bot (bot_b), not stale bot_a.
    const confirmBtn = dialog(root).findByProps({ className: 'btn-primary' });
    await act(async () => confirmBtn.props.onClick());

    expect(syncedBots).toEqual(['bot_b']);
  });

  it('resets the draft to server-normalized values after save without a false background-update notice', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('location', { hash: '#/agents?agent=example' });
    vi.stubGlobal('window', stubWindowWithTimers());

    // configDir is normalized server-side (trailing slash stripped), so the PUT
    // response differs from the raw draft key even after a successful save.
    let agentPayload: AgentProfile = {
      id: 'example',
      name: 'Example',
      description: '',
      exec: { cliId: 'claude-code', model: '', reasoningEffort: '', configDir: '/old-dir' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (path === '/api/agents' && method === 'GET') {
        return Response.json({ agents: [agentPayload], links: {} });
      }
      if (path === '/api/bots' && method === 'GET') return Response.json({ bots: [] });
      if (path === '/api/cli-options?probe=none') return Response.json({ options: [] });
      if (path.startsWith('/api/cli-models')) return Response.json({ models: [], source: 'static' });
      if (path === '/api/agents/example' && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const normalized = normalizeAgentInput(body.agent);
        if (!normalized.ok) throw new Error(normalized.error);
        agentPayload = {
          ...agentPayload,
          ...normalized.value,
          updatedAt: '2026-02-02T00:00:00.000Z',
        } as AgentProfile;
        return Response.json({ ok: true, agent: agentPayload, agents: [agentPayload], links: {} });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      renderer = TestRenderer.create(renderPage(true));
    });
    const root = renderer!.root;

    const configDir = () => root.findAllByType('input')
      .find(input => input.props.placeholder === t('botDefaults.cliConfigDirPlaceholder'))!;
    await act(async () => configDir().props.onChange({ currentTarget: { value: '/new-dir/' } }));

    const saveButton = root.findByProps({ className: 'ag-savebar' }).findByProps({ className: 'primary' });
    await act(async () => saveButton.props.onClick());

    expect(configDir().props.value).toBe('/new-dir');
    expect(root.findAllByProps({ className: 'ag-warn' })).toHaveLength(0);
    expect(root.findAllByProps({ className: 'ag-savebar' })).toHaveLength(0);
  });

  it('catches syncOne failures and displays an error toast without unhandled rejection', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', stubWindowWithTimers());

    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/bots/bot_drift/startup-commands' && (init?.method ?? 'GET').toUpperCase() === 'PUT') {
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const agent: AgentProfile = {
      id: 'agent_sync_err',
      name: 'Sync Err',
      description: '',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      startup: { commands: ['/new'] },
    };
    const driftedBot: BotDefaultsRow = {
      larkAppId: 'bot_drift',
      botName: 'Drifted Bot',
      online: true,
      startupCommands: '',
    };
    const editorDirtyRef = { current: false };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    try {
      await act(async () => {
        renderer = TestRenderer.create(createElement(
          Fragment,
          null,
          createElement(AgentEditor, {
            agent,
            snapshot: { agents: [agent], links: { bot_drift: agent.id } },
            bots: [driftedBot],
            statuses: new Map(),
            cliState: fallbackCliOptionsState,
            canEdit: true,
            editorDirtyRef,
            manualRefreshEpoch: 0,
            onOpenLink: vi.fn(),
            onSaved: vi.fn(async () => undefined),
            onDeleted: vi.fn(),
            onSynced: async () => { throw new Error('sync refresh exploded'); },
            onLinked: vi.fn(async () => undefined),
          }),
          createElement(ToastStack),
        ));
      });
      const root = renderer!.root;
      const syncBtn = root.findAllByType('button').find(btn => btn.children.includes(t('agents.sync')))!;
      await act(async () => {
        syncBtn.props.onClick();
        await Promise.resolve();
      });

      expect(unhandled).toEqual([]);
      const errorToasts = root.findAllByProps({ className: 'toast-item toast-item-error' });
      expect(errorToasts.length).toBeGreaterThanOrEqual(1);
      expect(errorToasts.some(node => node.findByProps({ className: 'toast-message' }).children.join('').includes('sync refresh exploded'))).toBe(true);
      const syncBtnAfter = root.findAllByType('button').find(btn => btn.children.includes(t('agents.sync')))!;
      expect(syncBtnAfter.props.disabled).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('AgentGraphView multi-pointer drag isolation', () => {
  async function mountGraph() {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('location', { hash: '#/agents' });
    vi.stubGlobal('window', stubWindowWithTimers());
    vi.stubGlobal('document', {
      elementFromPoint: (clientX: number) => (
        clientX >= 80
          ? { closest: (selector: string) => (selector === '[data-ag-bot]' ? { dataset: { agBot: 'bot_1' } } : null) }
          : null
      ),
    });

    const fetchMock = vi.fn(async (path: string) => {
      if (path === '/api/agents') {
        return Response.json({
          agents: [{
            id: 'agent_1',
            name: 'Agent One',
            description: '',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          }],
          links: {},
        });
      }
      if (path === '/api/bots') {
        return Response.json({
          bots: [{ larkAppId: 'bot_1', botName: 'Bot One', online: true, cliId: 'claude-code' }],
        });
      }
      if (path === '/api/cli-options?probe=none') return Response.json({ options: [] });
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      renderer = TestRenderer.create(renderPage(true), {
        createNodeMock: element => (
          element.type === 'svg'
            ? { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 200 }) }
            : null
        ),
      });
    });
    return { root: renderer!.root };
  }

  function pointerEvent(pointerId: number, clientX: number, clientY: number) {
    const captured = new Set<number>();
    return {
      button: 0,
      pointerId,
      clientX,
      clientY,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      currentTarget: {
        setPointerCapture: vi.fn((id: number) => captured.add(id)),
        hasPointerCapture: vi.fn((id: number) => captured.has(id)),
        releasePointerCapture: vi.fn((id: number) => captured.delete(id)),
      },
    };
  }

  it('ignores foreign pointer move, up, cancel, and down events until the active pointer finishes', async () => {
    const { root } = await mountGraph();
    const port = () => root.findByProps({ className: 'ag-port' });
    const botNode = () => root.findByProps({ 'data-ag-bot': 'bot_1' });
    const draftEdges = () => root.findAllByProps({ className: 'ag-edge ag-edge-draft' });

    const p1Down = pointerEvent(1, 0, 20);
    await act(async () => port().props.onPointerDown(p1Down));
    expect(draftEdges()).toHaveLength(1);
    const initialPath = draftEdges()[0]!.props.d;

    // A second pointer touching down, moving over bot_1, releasing, or canceling must not interfere.
    await act(async () => port().props.onPointerDown(pointerEvent(2, 0, 20)));
    await act(async () => port().props.onPointerMove(pointerEvent(2, 90, 20)));
    expect(draftEdges()).toHaveLength(1);
    expect(draftEdges()[0]!.props.d).toBe(initialPath);
    expect(String(botNode().props.className)).not.toContain('is-drop');

    await act(async () => port().props.onPointerUp(pointerEvent(2, 90, 20)));
    expect(draftEdges()).toHaveLength(1);
    expect(root.findAllByProps({ id: 'ag-link-title' })).toHaveLength(0);

    await act(async () => port().props.onPointerCancel(pointerEvent(2, 90, 20)));
    expect(draftEdges()).toHaveLength(1);

    // Active pointer 1 moves over bot_1 and releases -> opens link dialog for bot_1.
    await act(async () => port().props.onPointerMove(pointerEvent(1, 90, 20)));
    expect(String(botNode().props.className)).toContain('is-drop');

    await act(async () => port().props.onPointerUp(pointerEvent(1, 90, 20)));
    expect(draftEdges()).toHaveLength(0);
    expect(root.findAllByProps({ id: 'ag-link-title' })).toHaveLength(1);
  });

  it('clears drag state when the matching active pointer cancels', async () => {
    const { root } = await mountGraph();
    const port = () => root.findByProps({ className: 'ag-port' });
    const draftEdges = () => root.findAllByProps({ className: 'ag-edge ag-edge-draft' });

    await act(async () => port().props.onPointerDown(pointerEvent(7, 0, 20)));
    expect(draftEdges()).toHaveLength(1);

    await act(async () => port().props.onPointerCancel(pointerEvent(7, 10, 20)));
    expect(draftEdges()).toHaveLength(0);
  });
});
