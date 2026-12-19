import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { renderRolesPage } from '../src/dashboard/web/roles-page.js';
import { t } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mount = { node: null as React.ReactNode };
vi.mock('../src/dashboard/web/react-mount.js', () => ({
  mountReactPage: (_root: HTMLElement, node: React.ReactNode) => { mount.node = node; return () => {}; },
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const APP = 'cli_one';
const A = 'oc_alpha';
const B = 'oc_beta';

function mockApi(initialMode = 'replace', injectMode = 'every') {
  const makeRole = (content: string) => ({
    content, compositionMode: initialMode, injectMode, dispatchCompletionEnabled: false,
  });
  const roles = { [A]: makeRole('alpha'), [B]: makeRole('beta') };
  const memberBots = [{ larkAppId: APP, botName: 'Bot', hasRole: true, inChat: true }];
  const groups = { chats: [{ chatId: A, memberBots }, { chatId: B, memberBots }], bots: [] };
  const puts: Array<{ chatId: string; body: unknown }> = [];
  let detail: Promise<void> | undefined;
  let listing: Promise<void> | undefined;
  let failReadback = false;
  let omitSettings = false;
  let partialFailure: 'mode' | 'text' | null = null;
  let rejectInject: Promise<void> | undefined;

  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('location', { hash: '#/roles?chatId=' + A + '&botId=' + APP });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/groups') {
      await listing;
      return Response.json(groups);
    }
    if (url === '/api/roles/' + APP + '/' + A || url === '/api/roles/' + APP + '/' + B) {
      const chatId = url.endsWith(A) ? A : B;
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        puts.push({ chatId, body });
        if (rejectInject && body.injectMode && body.content === undefined) {
          await rejectInject;
          return Response.json({ ok: false }, { status: 500 });
        }
        if (partialFailure) {
          if (partialFailure === 'mode') roles[chatId].compositionMode = body.compositionMode;
          else roles[chatId].content = body.content;
          partialFailure = null;
          return Response.json({ ok: false }, { status: 500 });
        }
        Object.assign(roles[chatId], body);
        return Response.json({ ok: true, changed: body.content !== undefined });
      }
      if (chatId === A) {
        await detail;
        if (failReadback) return Response.json({ ok: false }, { status: 500 });
      }
      const { content, compositionMode, injectMode, dispatchCompletionEnabled } = roles[chatId];
      return Response.json({
        chatId, hasRole: true, content, compositionMode,
        ...(!omitSettings && { injectMode, dispatchCompletionEnabled }),
      });
    }
    return Response.json({ roles: [], profiles: [] });
  }));
  return {
    puts,
    holdDetails: (promise: Promise<void>) => { detail = promise; },
    holdListing: (promise: Promise<void>) => { listing = promise; },
    failReadback: () => { failReadback = true; },
    dropSettingsOnReadback: () => { omitSettings = true; },
    failAfterModeWrite: () => { partialFailure = 'mode'; },
    failAfterTextWrite: () => { partialFailure = 'text'; },
    rejectInjectAfter: (promise: Promise<void>) => { rejectInject = promise; },
  };
}

let renderer: TestRenderer.ReactTestRenderer;
async function loadPage() {
  renderRolesPage({} as HTMLElement);
  await act(async () => { renderer = TestRenderer.create(mount.node); });
}

const button = (id: string) => renderer.root.find(node => node.type === 'button' && node.props.id === id);
const editor = () => renderer.root.findByType('textarea');
const save = async () => { await act(async () => { button('roles-save').props.onClick(); }); };
const mode = () => renderer.root.findAllByType(DropdownMenu).find(node => node.props.id === 'roles-editor-composition-mode')!;

afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals();
});

describe('role editor', () => {
  it('edits a group role in compact mode without resetting its frequency', async () => {
    const api = mockApi('append', 'compact');
    await loadPage();
    const frequency = () => renderer.root.findAllByType(DropdownMenu).find(node => node.props.id === 'roles-editor-inject-mode')!;
    expect(frequency().props.value).toBe('compact');
    expect(frequency().props.options.map((option: any) => option.value)).toContain('compact');
    await act(async () => { editor().props.onChange({ target: { value: 'revised' } }); });
    await save();
    expect(api.puts[0]?.body).toMatchObject({ content: 'revised', injectMode: 'compact' });
    await act(async () => { frequency().props.onChange('once'); });
    await act(async () => { frequency().props.onChange('compact'); });
    expect(api.puts.at(-1)).toEqual({ chatId: A, body: { injectMode: 'compact' } });
  });

  it('confirms a pure mode change and keeps the edited draft when detail readback fails', async () => {
    const api = mockApi();
    await loadPage();
    await act(async () => { mode().props.onChange('append'); });
    await save();
    expect(api.puts).toEqual([{ chatId: A, body: { compositionMode: 'append' } }]);
    expect(editor().props.value).toBe('alpha');
    expect(mode().props.value).toBe('append');

    api.failReadback();
    await act(async () => { editor().props.onChange({ target: { value: 'new alpha' } }); });
    await save();
    expect(editor().props.value).toBe('new alpha');
    expect(button('roles-save').props.disabled).toBe(false);
    expect(renderer.root.findAll(node => String(node.props.className).includes('roles-save-error'))).toHaveLength(1);
  });

  it('does not confirm a full save when the readback omits settings with their default values', async () => {
    const api = mockApi();
    await loadPage();
    api.dropSettingsOnReadback();
    await act(async () => { editor().props.onChange({ target: { value: 'alpha draft' } }); });
    await save();
    expect(api.puts).toEqual([{ chatId: A, body: {
      content: 'alpha draft', injectMode: 'every', dispatchCompletionEnabled: false,
    } }]);
    expect(renderer.root.findAll(node => String(node.props.className).includes('roles-save-error'))).toHaveLength(1);
    expect(editor().props.value).toBe('alpha draft');
  });

  it('keeps the draft and reports what landed after the role mode was saved but the text failed', async () => {
    const api = mockApi();
    await loadPage();
    api.failAfterModeWrite();
    await act(async () => {
      mode().props.onChange('append');
      editor().props.onChange({ target: { value: 'new alpha' } });
    });
    await save();
    expect(api.puts).toHaveLength(1);
    expect(editor().props.value).toBe('new alpha');
    const feedback = renderer.root.findByProps({ className: 'roles-saved-flash roles-save-error' }).children.join('');
    expect(feedback).toContain(t('roles.saveReadbackState', {
      mode: t('roles.compositionAppend'),
      bytes: Buffer.byteLength('alpha'),
      text: t('roles.readbackDifferentText'),
    }));
  });

  it('retries the complete save after the text landed but the mode and queued settings did not', async () => {
    const api = mockApi('append');
    await loadPage();
    const setting = deferred();
    api.rejectInjectAfter(setting.promise);
    const injectMode = () => renderer.root.findAllByType(DropdownMenu).find(node => node.props.id === 'roles-editor-inject-mode')!;
    await act(async () => { injectMode().props.onChange('once'); });
    await act(async () => {
      mode().props.onChange('replace');
      editor().props.onChange({ target: { value: 'replacement' } });
    });
    api.failAfterTextWrite();
    await save();
    await act(async () => { setting.resolve(); });
    expect(injectMode().props.value).toBe('once');
    expect(editor().props.value).toBe('replacement');
    const complete = {
      chatId: A,
      body: { content: 'replacement', compositionMode: 'replace', injectMode: 'once', dispatchCompletionEnabled: false },
    };
    expect(api.puts).toEqual([{ chatId: A, body: { injectMode: 'once' } }, complete]);

    await save();
    expect(api.puts[2]).toEqual(complete);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(renderer.root.findByProps({ className: 'roles-saved-flash ' }).children.join('')).toContain(t('roles.saved'));
    });
  });

  it('blocks a second save through detail readback without freezing the newly selected group', async () => {
    const api = mockApi();
    await loadPage();
    const detail = deferred();
    api.holdDetails(detail.promise);
    await save();
    expect(api.puts).toHaveLength(1);

    const findRow = (name: string) => renderer.root.find(node => node.props['data-group-id'] === B && node.props.className?.startsWith(name));
    if (!renderer.root.findAll(node => node.props['data-bot-id'] === APP && node.props['data-group-id'] === B).length) {
      await act(async () => { findRow('roles-group-row').props.onClick(); });
    }
    await act(async () => { findRow('roles-bot-row').props.onClick({ stopPropagation() {} }); });
    expect(editor().props.disabled).toBe(false);
    await act(async () => { editor().props.onChange({ target: { value: 'beta draft' } }); });
    expect(button('roles-save').props.disabled).toBe(true);
    await save();
    expect(api.puts).toHaveLength(1);
    await act(async () => { detail.resolve(); });
    expect(editor().props.value).toBe('beta draft');
    expect(button('roles-save').props.disabled).toBe(false);
  });

  it('invalidates the loaded detail before awaiting a manual list refresh', async () => {
    const api = mockApi();
    await loadPage();
    const listing = deferred();
    const detail = deferred();
    api.holdListing(listing.promise);
    api.holdDetails(detail.promise);
    const staleSave = button('roles-save').props.onClick;
    await act(async () => { button('roles-refresh').props.onClick(); staleSave(); });
    expect(api.puts).toHaveLength(0);
    expect(renderer.root.findAllByType('textarea')).toHaveLength(0);
    await act(async () => { detail.resolve(); });
    await act(async () => { editor().props.onChange({ target: { value: 'edited after refresh' } }); });
    await act(async () => { listing.resolve(); });
    expect(editor().props.value).toBe('edited after refresh');
  });
});
