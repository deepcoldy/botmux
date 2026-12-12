import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement, Fragment } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { AgentsPage } from '../src/dashboard/web/agents-page.js';
import { ConfirmModalRoot } from '../src/dashboard/web/confirm-modal.js';
import { t } from '../src/dashboard/web/ui.js';

const saved = 'Saved description';
const draft = 'Unsaved description';
const refreshed = 'Updated description from server';
const refreshPaths = ['/api/agents', '/api/bots', '/api/cli-options?probe=none'];
let renderer: ReactTestRenderer | undefined;

function button(root: TestRenderer.ReactTestInstance, props: Record<string, unknown>) {
  return root.findAllByProps(props).find(node => node.type === 'button')!;
}

function description(root: TestRenderer.ReactTestInstance) {
  return root.findAllByType('input').find(input => input.props['aria-label'] === t('agents.description'))!;
}

function dialog(root: TestRenderer.ReactTestInstance) {
  return root.findByType(ConfirmModalRoot).findByType('dialog');
}

function acceptRefresh(root: TestRenderer.ReactTestInstance) {
  dialog(root).findAllByType('button').find(node => node.children.includes(t('agents.refresh')))!.props.onClick();
}

function renderPage(showAgents: boolean) {
  return createElement(Fragment, null, showAgents ? createElement(AgentsPage) : null, createElement(ConfirmModalRoot));
}

afterEach(async () => {
  if (renderer) {
    await act(async () => {
      // Settle any prompt left by a failed assertion before unmounting the shared modal root.
      dialog(renderer!.root).findAllByProps({ className: 'btn-cancel' })[0]?.props.onClick();
    });
    await act(async () => renderer!.unmount());
    renderer = undefined;
  }
  vi.unstubAllGlobals();
});

async function mount() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('location', { hash: '#/agents?agent=example' });
  vi.stubGlobal('window', { requestAnimationFrame: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() });
  let reads = 0;
  const fetchMock = vi.fn(async (path: string) => {
    if (path === '/api/agents') return Response.json({ agents: [{
      id: 'example', name: 'Example', description: ++reads === 1 ? saved : refreshed,
    }], links: {} });
    if (path === '/api/bots') return Response.json({ bots: [] });
    if (path === '/api/cli-options?probe=none') return Response.json({ options: [] });
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => {
    renderer = TestRenderer.create(renderPage(true));
  });
  const root = renderer!.root;
  expect(description(root).props.value).toBe(saved);
  fetchMock.mockClear();
  return {
    root,
    fetchMock,
    requests: () => fetchMock.mock.calls.map(([path]) => path).sort(),
    refresh: () => act(async () => button(root, { 'aria-label': t('agents.refresh') }).props.onClick()),
    leavePage: () => renderer!.update(renderPage(false)),
    edit: async () => {
      await act(async () => description(root).props.onChange({ currentTarget: { value: draft } }));
      expect(description(root).props.value).toBe(draft);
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
});
