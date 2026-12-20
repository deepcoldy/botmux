import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement, Fragment } from 'react';
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DingtalkConfigViewDto, DingtalkConnectionDto } from '../src/im/dingtalk/contract/dashboard-dto.js';
import type { DingtalkApi } from '../src/dashboard/web/dingtalk-api.js';
import { createDingtalkStore } from '../src/dashboard/web/dingtalk-store.js';
import { DingtalkBotDefaultsCard } from '../src/dashboard/web/dingtalk-bot-defaults-card.js';
import { CustomizationPage } from '../src/dashboard/web/customization-page.js';
import { RolesPage } from '../src/dashboard/web/roles-page.js';
import { WorkflowDraftPage } from '../src/dashboard/web/workflow-draft-page.js';
import { ConfirmModalRoot } from '../src/dashboard/web/confirm-modal.js';
import { pendingLeavePrompt } from '../src/dashboard/web/leave-guard.js';
import { t as dashboardT } from '../src/dashboard/web/ui.js';
import { config } from '../src/config.js';
import * as registry from '../src/bot-registry.js';
import * as dispatcher from '../src/im/lark/event-dispatcher.js';
import * as store from '../src/services/session-store.js';
import * as insightReport from '../src/services/insight/report.js';
import { handleCommand } from '../src/core/command-handler.js';
import { sessionKey } from '../src/core/types.js';
import { t as coreT } from '../src/i18n/index.js';

function createFakeWindow(hash = '#/') {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  return {
    location: { hash, pathname: '/', search: '' },
    history: { replaceState: vi.fn() },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    requestAnimationFrame: vi.fn(() => 0),
    cancelAnimationFrame: vi.fn(),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener: vi.fn((type: string, fn: EventListenerOrEventListenerObject) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListenerOrEventListenerObject) => {
      listeners.get(type)?.delete(fn);
    }),
    dispatchBeforeUnload() {
      let prevented = false;
      const event: Record<string, unknown> = {
        type: 'beforeunload',
        defaultPrevented: false,
        returnValue: undefined,
        preventDefault() {
          prevented = true;
          this.defaultPrevented = true;
        },
      };
      for (const fn of [...(listeners.get('beforeunload') ?? [])]) {
        if (typeof fn === 'function') fn(event as unknown as Event);
        else fn.handleEvent(event as unknown as Event);
      }
      return {
        prevented,
        returnValue: event.returnValue,
        listenerCount: listeners.get('beforeunload')?.size ?? 0,
      };
    },
    beforeUnloadCount: () => listeners.get('beforeunload')?.size ?? 0,
  };
}

function collectText(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (typeof node === 'object' && 'children' in (node as Record<string, unknown>)) {
    return ((node as { children?: unknown[] }).children ?? []).map(collectText).join(' ');
  }
  return '';
}

function dialogOf(root: ReactTestInstance) {
  return root.findByType(ConfirmModalRoot).findByType('dialog');
}

function clickDialogCancel(root: ReactTestInstance) {
  const btn = dialogOf(root).findAllByProps({ className: 'btn-cancel' })[0];
  if (!btn) throw new Error('Expected confirm dialog cancel button');
  btn.props.onClick();
}

function clickDialogConfirm(root: ReactTestInstance) {
  const btn = dialogOf(root).findAllByType('button').find(
    node => node.props.className !== 'btn-cancel',
  );
  if (!btn) throw new Error('Expected confirm dialog confirm button');
  btn.props.onClick();
}

function expectGuarded(win: ReturnType<typeof createFakeWindow>) {
  const prompt = pendingLeavePrompt();
  expect(prompt).not.toBeNull();
  expect(prompt?.title).toBe(dashboardT('workspaceAgents.discardTitle'));
  expect(prompt?.message).toBe(dashboardT('workspaceAgents.discard'));
  expect(prompt?.confirmLabel).toBe(dashboardT('workspaceAgents.discardConfirm'));

  const unload = win.dispatchBeforeUnload();
  expect(unload.listenerCount).toBeGreaterThan(0);
  expect(unload.prevented).toBe(true);
  expect(unload.returnValue).toBe('');
}

function expectClean(win: ReturnType<typeof createFakeWindow>) {
  expect(pendingLeavePrompt()).toBeNull();
  const unload = win.dispatchBeforeUnload();
  expect(unload.listenerCount).toBe(0);
  expect(unload.prevented).toBe(false);
}

let renderer: ReactTestRenderer | undefined;
let tempDirs: string[] = [];

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

afterEach(async () => {
  if (renderer) {
    await act(async () => {
      const modals = renderer!.root.findAllByType(ConfirmModalRoot);
      if (modals.length > 0) {
        modals[0]!.findAllByProps({ className: 'btn-cancel' })[0]?.props.onClick();
      }
    });
    await act(async () => {
      renderer!.unmount();
    });
    renderer = undefined;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe('Dashboard unsaved-edit leave & beforeunload guards', () => {
  it('WorkflowDraftPage SpecPanel guards dirty edits, blocks revise when canceled, and clears on discard or save', async () => {
    const win = createFakeWindow('#/workflows/drafts/wf_draft_1');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', win);
    vi.stubGlobal('location', win.location);
    vi.stubGlobal('history', win.history);
    vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, addEventListener() {}, removeEventListener() {} });

    const serverMarkdown = '# Spec Title\nInitial spec body';
    const editedMarkdown = '# Spec Title\nUnsaved edited spec body';
    let currentMarkdown = serverMarkdown;
    const postedActions: Array<Record<string, unknown>> = [];

    const makeDraft = () => ({
      runId: 'wf_draft_1',
      title: 'Draft One',
      phase: 'spec_ready',
      version: 3,
      orchestratorAppId: 'cli_orch',
      initiator: { source: 'dashboard', openId: 'ou_owner', unionId: 'on_owner' },
      updatedAt: '2026-12-13T08:00:00Z',
      clarify: { turns: [], pending: false },
      spec: { markdown: currentMarkdown, json: null },
    });

    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/v3/orchestration/bots') {
        return Response.json({ ok: true, bots: [{ larkAppId: 'cli_orch', name: 'Orchestrator' }] });
      }
      if (input === '/api/v3/orchestration/initiator') {
        return Response.json({ ok: true, initiator: { source: 'dashboard', openId: 'ou_owner', unionId: 'on_owner' } });
      }
      if (input === '/api/v3/orchestration/drafts/wf_draft_1') {
        return Response.json({ ok: true, draft: makeDraft() });
      }
      if (input.startsWith('/api/v3/orchestration/drafts/wf_draft_1/')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        postedActions.push({ path: input, body });
        if (input.endsWith('/spec') && typeof body.specMarkdown === 'string') {
          currentMarkdown = body.specMarkdown;
        }
        return Response.json({ ok: true, draft: makeDraft() });
      }
      throw new Error(`Unexpected fetch: ${input}`);
    }));

    await act(async () => {
      renderer = TestRenderer.create(createElement(
        Fragment,
        null,
        createElement(WorkflowDraftPage, { runId: 'wf_draft_1' }),
        createElement(ConfirmModalRoot),
      ));
    });
    await flushMicrotasks();

    const root = renderer!.root;
    const specTextarea = () => root.findByProps({ id: 'wfd-spec-text' });
    expect(specTextarea().props.value).toBe(serverMarkdown);
    expectClean(win);

    // Edit spec text -> registers leave guard and beforeunload listener.
    await act(async () => {
      specTextarea().props.onChange({ target: { value: editedMarkdown } });
    });
    expect(specTextarea().props.value).toBe(editedMarkdown);
    expectGuarded(win);

    // Attempt back-to-chat (revise) while dirty -> confirm modal opens; cancel preserves draft.
    const backBtn = root.findAllByType('button').find(
      b => collectText(b).includes(dashboardT('workflow.draft.backToChat')),
    )!;
    await act(async () => {
      backBtn.props.onClick();
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeDefined();
    expect(postedActions).toHaveLength(0);

    await act(async () => {
      clickDialogCancel(root);
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeUndefined();
    expect(postedActions).toHaveLength(0);
    expect(specTextarea().props.value).toBe(editedMarkdown);
    expectGuarded(win);

    // Discard edit clears both leave guard and beforeunload immediately.
    const discardBtn = root.findAllByType('button').find(
      b => collectText(b).includes(dashboardT('workflow.draft.discardEdit')),
    )!;
    await act(async () => {
      discardBtn.props.onClick();
    });
    expect(specTextarea().props.value).toBe(serverMarkdown);
    expectClean(win);

    // Re-edit then revalidate (save) -> clears both guards immediately.
    await act(async () => {
      specTextarea().props.onChange({ target: { value: editedMarkdown } });
    });
    expectGuarded(win);

    const revalidateBtn = root.findAllByType('button').find(
      b => collectText(b).includes(dashboardT('workflow.draft.revalidate')),
    )!;
    await act(async () => {
      revalidateBtn.props.onClick();
    });
    await flushMicrotasks();
    expect(postedActions.some(a => String(a.path).endsWith('/spec'))).toBe(true);
    expectClean(win);
  });

  it('RolesPage guards group role edits across leave, reload, bot switch, and refresh, and clears on save', async () => {
    const APP = 'cli_one';
    const A = 'oc_alpha';
    const B = 'oc_beta';
    const win = createFakeWindow(`#/roles?chatId=${A}&botId=${APP}`);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', win);
    vi.stubGlobal('location', win.location);
    vi.stubGlobal('history', win.history);
    vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, addEventListener() {}, removeEventListener() {} });

    const roles: Record<string, { content: string; compositionMode: string; injectMode: string; dispatchCompletionEnabled: boolean }> = {
      [A]: { content: 'alpha role', compositionMode: 'replace', injectMode: 'every', dispatchCompletionEnabled: false },
      [B]: { content: 'beta role', compositionMode: 'replace', injectMode: 'every', dispatchCompletionEnabled: false },
    };
    const memberBots = [{ larkAppId: APP, botName: 'Bot One', hasRole: true, inChat: true }];
    const roleGets: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') {
        return Response.json({
          chats: [{ chatId: A, name: 'Group A', memberBots }, { chatId: B, name: 'Group B', memberBots }],
          bots: [{ larkAppId: APP, botName: 'Bot One' }],
        });
      }
      if (url === `/api/roles/${APP}/${A}` || url === `/api/roles/${APP}/${B}`) {
        const chatId = url.endsWith(A) ? A : B;
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body));
          Object.assign(roles[chatId]!, body);
          return Response.json({ ok: true, changed: true });
        }
        roleGets.push(chatId);
        return Response.json({ chatId, hasRole: true, ...roles[chatId] });
      }
      return Response.json({ roles: [], profiles: [] });
    }));

    await act(async () => {
      renderer = TestRenderer.create(createElement(
        Fragment,
        null,
        createElement(RolesPage, { tab: 'groups' }),
        createElement(ConfirmModalRoot),
      ));
    });
    await flushMicrotasks();

    const root = renderer!.root;
    const editor = () => root.findByProps({ id: 'roles-editor-textarea' });
    expect(editor().props.value).toBe('alpha role');
    expectClean(win);
    roleGets.length = 0;

    // Edit role markdown -> registers leave guard and beforeunload.
    await act(async () => {
      editor().props.onChange({ target: { value: 'alpha unsaved draft' } });
    });
    expectGuarded(win);

    // Attempting to switch to Group B opens confirm modal; canceling preserves draft and does not fetch B.
    const betaBotRow = root.find(
      node => node.props?.['data-group-id'] === B && String(node.props?.className).includes('roles-bot-row'),
    );
    await act(async () => {
      betaBotRow.props.onClick({ stopPropagation() {} });
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeDefined();
    expect(roleGets).toEqual([]);

    await act(async () => {
      clickDialogCancel(root);
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeUndefined();
    expect(roleGets).toEqual([]);
    expect(editor().props.value).toBe('alpha unsaved draft');
    expectGuarded(win);

    // Attempting manual refresh while dirty also asks before discarding.
    await act(async () => {
      root.findByProps({ id: 'roles-refresh' }).props.onClick();
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeDefined();
    await act(async () => {
      clickDialogCancel(root);
    });
    expect(editor().props.value).toBe('alpha unsaved draft');
    expectGuarded(win);

    // Saving clears both leave guard and beforeunload immediately.
    await act(async () => {
      root.findByProps({ id: 'roles-save' }).props.onClick();
    });
    await flushMicrotasks();
    expect(editor().props.value).toBe('alpha unsaved draft');
    expectClean(win);
  });

  it('RolesPage profiles tab guards profile entry edits across bot switch and clears on save', async () => {
    const BOT1 = 'cli_bot_1';
    const BOT2 = 'cli_bot_2';
    const PROFILE = 'team-default';
    const win = createFakeWindow('#/roles/profile');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', win);
    vi.stubGlobal('location', win.location);
    vi.stubGlobal('history', win.history);
    vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, addEventListener() {}, removeEventListener() {} });

    const entryContent: Record<string, string> = {
      [BOT1]: 'profile bot1 saved',
      [BOT2]: 'profile bot2 saved',
    };
    const entryGets: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') {
        return Response.json({
          chats: [],
          bots: [
            { larkAppId: BOT1, botName: 'Bot 1' },
            { larkAppId: BOT2, botName: 'Bot 2' },
          ],
        });
      }
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) {
        return Response.json({ profiles: [{ profileId: PROFILE, botCount: 2, updatedAt: '2026-12-13T08:00:00Z' }] });
      }
      if (url === `/api/role-profiles/${PROFILE}`) {
        return Response.json({
          entries: [
            { profileId: PROFILE, larkAppId: BOT1, content: entryContent[BOT1], updatedAt: '2026-12-13T08:00:00Z' },
            { profileId: PROFILE, larkAppId: BOT2, content: entryContent[BOT2], updatedAt: '2026-12-13T08:00:00Z' },
          ],
        });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT1}` || url === `/api/role-profiles/${PROFILE}/${BOT2}`) {
        const botId = url.endsWith(BOT1) ? BOT1 : BOT2;
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body));
          entryContent[botId] = body.content;
          return Response.json({ ok: true });
        }
        entryGets.push(botId);
        return Response.json({ profileId: PROFILE, larkAppId: botId, content: entryContent[botId] });
      }
      return Response.json({ roles: [], profiles: [] });
    }));

    await act(async () => {
      renderer = TestRenderer.create(createElement(
        Fragment,
        null,
        createElement(RolesPage, { tab: 'profiles' }),
        createElement(ConfirmModalRoot),
      ));
    });
    await flushMicrotasks();

    const root = renderer!.root;
    // Select profile, then select BOT1.
    const profileRow = root.find(node => node.props?.['data-profile-id'] === PROFILE);
    await act(async () => {
      profileRow.props.onClick();
    });
    await flushMicrotasks();
    const bot1Row = root.find(node => node.props?.['data-profile-bot-id'] === BOT1);
    await act(async () => {
      bot1Row.props.onClick();
    });
    await flushMicrotasks();

    const profileTextarea = () => root.findByProps({ id: 'roles-profile-textarea' });
    expect(profileTextarea().props.value).toBe('profile bot1 saved');
    expectClean(win);
    entryGets.length = 0;

    // Edit profile entry -> activates leave guard & beforeunload.
    await act(async () => {
      profileTextarea().props.onChange({ target: { value: 'profile bot1 unsaved draft' } });
    });
    expectGuarded(win);

    // Switching to BOT2 opens confirm; canceling preserves draft and skips loading BOT2.
    const bot2Row = root.find(node => node.props?.['data-profile-bot-id'] === BOT2);
    await act(async () => {
      bot2Row.props.onClick();
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeDefined();
    expect(entryGets).toEqual([]);
    await act(async () => {
      clickDialogCancel(root);
    });
    expect(profileTextarea().props.value).toBe('profile bot1 unsaved draft');
    expectGuarded(win);

    // Saving profile entry clears both guards immediately.
    await act(async () => {
      root.findByProps({ id: 'roles-profile-save' }).props.onClick();
    });
    await flushMicrotasks();
    expectClean(win);
  });

  it('RolesPage profile save: a late response for the previous bot must not overwrite the current bot baseline', async () => {
    const BOT1 = 'cli_bot_1';
    const BOT2 = 'cli_bot_2';
    const PROFILE = 'team-default';
    const win = createFakeWindow('#/roles/profile');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', win);
    vi.stubGlobal('location', win.location);
    vi.stubGlobal('history', win.history);
    vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, addEventListener() {}, removeEventListener() {} });

    const entryContent: Record<string, string> = {
      [BOT1]: 'profile bot1 saved',
      [BOT2]: 'profile bot2 saved',
    };
    let resolveBot1Put: ((r: Response) => void) | undefined;
    const bot1Put = new Promise<Response>(resolve => { resolveBot1Put = resolve; });

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') {
        return Response.json({ chats: [], bots: [{ larkAppId: BOT1, botName: 'Bot 1' }, { larkAppId: BOT2, botName: 'Bot 2' }] });
      }
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) {
        return Response.json({ profiles: [{ profileId: PROFILE, botCount: 2, updatedAt: '2026-12-13T08:00:00Z' }] });
      }
      if (url === `/api/role-profiles/${PROFILE}`) {
        return Response.json({
          entries: [
            { profileId: PROFILE, larkAppId: BOT1, content: entryContent[BOT1], updatedAt: '2026-12-13T08:00:00Z' },
            { profileId: PROFILE, larkAppId: BOT2, content: entryContent[BOT2], updatedAt: '2026-12-13T08:00:00Z' },
          ],
        });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT1}`) {
        if (init?.method === 'PUT') return bot1Put;
        return Response.json({ profileId: PROFILE, larkAppId: BOT1, content: entryContent[BOT1] });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT2}`) {
        return Response.json({ profileId: PROFILE, larkAppId: BOT2, content: entryContent[BOT2] });
      }
      return Response.json({ roles: [], profiles: [] });
    }));

    await act(async () => {
      renderer = TestRenderer.create(createElement(
        Fragment,
        null,
        createElement(RolesPage, { tab: 'profiles' }),
        createElement(ConfirmModalRoot),
      ));
    });
    await flushMicrotasks();

    const root = renderer!.root;
    await act(async () => { root.find(node => node.props?.['data-profile-id'] === PROFILE).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(node => node.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await flushMicrotasks();

    const profileTextarea = () => root.findByProps({ id: 'roles-profile-textarea' });
    expect(profileTextarea().props.value).toBe('profile bot1 saved');

    // Edit Bot A and start a save whose PUT stays pending.
    await act(async () => {
      profileTextarea().props.onChange({ target: { value: 'shared draft' } });
    });
    expectGuarded(win);
    await act(async () => {
      root.findByProps({ id: 'roles-profile-save' }).props.onClick();
    });
    await flushMicrotasks();
    expect(typeof resolveBot1Put).toBe('function');

    // Switch to Bot B through the discard confirm while A's save is in flight.
    await act(async () => {
      root.find(node => node.props?.['data-profile-bot-id'] === BOT2).props.onClick();
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeDefined();
    await act(async () => { clickDialogConfirm(root); });
    await flushMicrotasks();
    expect(profileTextarea().props.value).toBe('profile bot2 saved');

    // Edit B to the same text A saved; B must stay dirty relative to its own baseline.
    await act(async () => {
      profileTextarea().props.onChange({ target: { value: 'shared draft' } });
    });
    expectGuarded(win);

    // A's late save response lands after the selection moved.
    await act(async () => {
      resolveBot1Put!(Response.json({ ok: true }));
    });
    await flushMicrotasks(8);

    // The stale A response must not rewrite B's baseline and clear B's guard.
    expect(profileTextarea().props.value).toBe('shared draft');
    expectGuarded(win);
  });

  it('RolesPage profile save: A→B→A after a pending save reconciles to the saved content, never stale OLD clean', async () => {
    const BOT1 = 'cli_bot_1';
    const BOT2 = 'cli_bot_2';
    const PROFILE = 'team-default';
    const OLD = 'aba old content';
    const NEW = 'aba new saved content';
    const win = createFakeWindow('#/roles/profile');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', win);
    vi.stubGlobal('location', win.location);
    vi.stubGlobal('history', win.history);
    vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, addEventListener() {}, removeEventListener() {} });

    const entryContent: Record<string, string> = { [BOT1]: OLD, [BOT2]: 'bot2 content' };
    let resolveBot1Put: ((r: Response) => void) | undefined;
    const bot1Put = new Promise<Response>(resolve => { resolveBot1Put = resolve; });

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') {
        return Response.json({ chats: [], bots: [{ larkAppId: BOT1, botName: 'Bot 1' }, { larkAppId: BOT2, botName: 'Bot 2' }] });
      }
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) {
        return Response.json({ profiles: [{ profileId: PROFILE, botCount: 2, updatedAt: '2026-12-13T08:00:00Z' }] });
      }
      if (url === `/api/role-profiles/${PROFILE}`) {
        return Response.json({ entries: [
          { profileId: PROFILE, larkAppId: BOT1, content: entryContent[BOT1], updatedAt: 't' },
          { profileId: PROFILE, larkAppId: BOT2, content: entryContent[BOT2], updatedAt: 't' },
        ] });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT1}`) {
        if (init?.method === 'PUT') return bot1Put;
        return Response.json({ profileId: PROFILE, larkAppId: BOT1, content: entryContent[BOT1] });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT2}`) {
        return Response.json({ profileId: PROFILE, larkAppId: BOT2, content: entryContent[BOT2] });
      }
      return Response.json({ roles: [], profiles: [] });
    }));

    await act(async () => {
      renderer = TestRenderer.create(createElement(
        Fragment, null, createElement(RolesPage, { tab: 'profiles' }), createElement(ConfirmModalRoot),
      ));
    });
    await flushMicrotasks();

    const root = renderer!.root;
    const textarea = () => root.findByProps({ id: 'roles-profile-textarea' });
    await act(async () => { root.find(node => node.props?.['data-profile-id'] === PROFILE).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(node => node.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await flushMicrotasks();
    expect(textarea().props.value).toBe(OLD);

    // Edit A and start a save whose PUT stays pending.
    await act(async () => { textarea().props.onChange({ target: { value: NEW } }); });
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await flushMicrotasks();

    // A -> B (confirm the dirty discard), then B -> A before the PUT resolves.
    await act(async () => { root.find(node => node.props?.['data-profile-bot-id'] === BOT2).props.onClick(); });
    await act(async () => { clickDialogConfirm(root); });
    await flushMicrotasks();
    expect(textarea().props.value).toBe('bot2 content');
    await act(async () => { root.find(node => node.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await flushMicrotasks();
    // The re-select GET raced the pending PUT and read the stale OLD value.
    expect(textarea().props.value).toBe(OLD);
    expectClean(win);

    // The PUT now commits NEW on the server and its late response arrives.
    await act(async () => {
      entryContent[BOT1] = NEW;
      resolveBot1Put!(Response.json({ ok: true }));
    });
    await flushMicrotasks(10);

    // The editor must reconcile to the saved NEW and be clean — never OLD clean.
    expect(textarea().props.value).toBe(NEW);
    expectClean(win);
  });

  it('RolesPage profile save: an ABA re-select GET that resolves after the save is invalidated', async () => {
    const BOT1 = 'cli_bot_1';
    const BOT2 = 'cli_bot_2';
    const PROFILE = 'team-default';
    const OLD = 'aba old';
    const NEW = 'aba new';
    const win = createFakeWindow('#/roles/profile');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', win);
    vi.stubGlobal('location', win.location);
    vi.stubGlobal('history', win.history);
    vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, addEventListener() {}, removeEventListener() {} });

    const entryContent: Record<string, string> = { [BOT1]: OLD, [BOT2]: 'bot2' };
    let resolvePut: ((r: Response) => void) | undefined;
    const putP = new Promise<Response>(res => { resolvePut = res; });
    let resolveStaleGet: ((r: Response) => void) | undefined;
    const staleGetP = new Promise<Response>(res => { resolveStaleGet = res; });
    let bot1Gets = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') {
        return Response.json({ chats: [], bots: [{ larkAppId: BOT1, botName: 'B1' }, { larkAppId: BOT2, botName: 'B2' }] });
      }
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) {
        return Response.json({ profiles: [{ profileId: PROFILE, botCount: 2, updatedAt: 't' }] });
      }
      if (url === `/api/role-profiles/${PROFILE}`) {
        return Response.json({ entries: [
          { profileId: PROFILE, larkAppId: BOT1, content: entryContent[BOT1], updatedAt: 't' },
          { profileId: PROFILE, larkAppId: BOT2, content: entryContent[BOT2], updatedAt: 't' },
        ] });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT1}`) {
        if (init?.method === 'PUT') return putP;
        bot1Gets += 1;
        // The second GET (the B->A return) is held until the test releases it.
        if (bot1Gets >= 2) return staleGetP;
        return Response.json({ profileId: PROFILE, larkAppId: BOT1, content: OLD });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT2}`) {
        return Response.json({ profileId: PROFILE, larkAppId: BOT2, content: entryContent[BOT2] });
      }
      return Response.json({ roles: [], profiles: [] });
    }));

    await act(async () => {
      renderer = TestRenderer.create(createElement(
        Fragment, null, createElement(RolesPage, { tab: 'profiles' }), createElement(ConfirmModalRoot),
      ));
    });
    await flushMicrotasks();
    const root = renderer!.root;
    const textarea = () => root.findByProps({ id: 'roles-profile-textarea' });
    await act(async () => { root.find(node => node.props?.['data-profile-id'] === PROFILE).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(node => node.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await flushMicrotasks();

    await act(async () => { textarea().props.onChange({ target: { value: NEW } }); });
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await flushMicrotasks();

    // A -> B confirmed, then B -> A: its GET is held pending.
    await act(async () => { root.find(node => node.props?.['data-profile-bot-id'] === BOT2).props.onClick(); });
    await act(async () => { clickDialogConfirm(root); });
    await flushMicrotasks();
    await act(async () => { root.find(node => node.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await flushMicrotasks();

    // PUT resolves first and reconciles NEW; then the stale OLD GET lands.
    await act(async () => {
      entryContent[BOT1] = NEW;
      resolvePut!(Response.json({ ok: true }));
    });
    await flushMicrotasks(10);
    await act(async () => { resolveStaleGet!(Response.json({ profileId: PROFILE, larkAppId: BOT1, content: OLD })); });
    await flushMicrotasks(10);

    expect(textarea().props.value).toBe(NEW);
    expectClean(win);
  });

  it('RolesPage profile save: a newer edit made after A→B→A is preserved and stays guarded when the save lands', async () => {
    const BOT1 = 'cli_bot_1';
    const BOT2 = 'cli_bot_2';
    const PROFILE = 'team-default';
    const OLD = 'aba old content';
    const SAVED = 'aba saved content';
    const NEW_DRAFT = 'user re-edited after returning';
    const win = createFakeWindow('#/roles/profile');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', win);
    vi.stubGlobal('location', win.location);
    vi.stubGlobal('history', win.history);
    vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, addEventListener() {}, removeEventListener() {} });

    const entryContent: Record<string, string> = { [BOT1]: OLD, [BOT2]: 'bot2 content' };
    let resolveBot1Put: ((r: Response) => void) | undefined;
    const bot1Put = new Promise<Response>(resolve => { resolveBot1Put = resolve; });

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') {
        return Response.json({ chats: [], bots: [{ larkAppId: BOT1, botName: 'Bot 1' }, { larkAppId: BOT2, botName: 'Bot 2' }] });
      }
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) {
        return Response.json({ profiles: [{ profileId: PROFILE, botCount: 2, updatedAt: 't' }] });
      }
      if (url === `/api/role-profiles/${PROFILE}`) {
        return Response.json({ entries: [
          { profileId: PROFILE, larkAppId: BOT1, content: entryContent[BOT1], updatedAt: 't' },
          { profileId: PROFILE, larkAppId: BOT2, content: entryContent[BOT2], updatedAt: 't' },
        ] });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT1}`) {
        if (init?.method === 'PUT') return bot1Put;
        return Response.json({ profileId: PROFILE, larkAppId: BOT1, content: entryContent[BOT1] });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT2}`) {
        return Response.json({ profileId: PROFILE, larkAppId: BOT2, content: entryContent[BOT2] });
      }
      return Response.json({ roles: [], profiles: [] });
    }));

    await act(async () => {
      renderer = TestRenderer.create(createElement(
        Fragment, null, createElement(RolesPage, { tab: 'profiles' }), createElement(ConfirmModalRoot),
      ));
    });
    await flushMicrotasks();
    const root = renderer!.root;
    const textarea = () => root.findByProps({ id: 'roles-profile-textarea' });
    await act(async () => { root.find(node => node.props?.['data-profile-id'] === PROFILE).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(node => node.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await flushMicrotasks();

    await act(async () => { textarea().props.onChange({ target: { value: SAVED } }); });
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await flushMicrotasks();

    await act(async () => { root.find(node => node.props?.['data-profile-bot-id'] === BOT2).props.onClick(); });
    await act(async () => { clickDialogConfirm(root); });
    await flushMicrotasks();
    await act(async () => { root.find(node => node.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await flushMicrotasks();
    expect(textarea().props.value).toBe(OLD);

    // The user keeps editing after returning to A; this draft must survive.
    await act(async () => { textarea().props.onChange({ target: { value: NEW_DRAFT } }); });
    expectGuarded(win);

    await act(async () => {
      entryContent[BOT1] = SAVED;
      resolveBot1Put!(Response.json({ ok: true }));
    });
    await flushMicrotasks(10);

    expect(textarea().props.value).toBe(NEW_DRAFT);
    expectGuarded(win);
  });

  // ── R3 adversarial overlaps (review round 3) ──────────────────────────────

  function profileRaceWindow() {
    const BOT1 = 'cli_bot_1';
    const BOT2 = 'cli_bot_2';
    const PROFILE = 'team-default';
    const win = createFakeWindow('#/roles/profile');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', win);
    vi.stubGlobal('location', win.location);
    vi.stubGlobal('history', win.history);
    vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, addEventListener() {}, removeEventListener() {} });
    return { BOT1, BOT2, PROFILE, win };
  }

  async function mountProfiles(win: ReturnType<typeof createFakeWindow>, fetchImpl: typeof fetch) {
    vi.stubGlobal('fetch', vi.fn(fetchImpl));
    await act(async () => {
      renderer = TestRenderer.create(createElement(
        Fragment, null, createElement(RolesPage, { tab: 'profiles' }), createElement(ConfirmModalRoot),
      ));
    });
    await flushMicrotasks();
    return renderer!.root;
  }

  it('R3-1 cross-row transitional: a save for the row now selected adopts its content, not the previous row draft', async () => {
    const { BOT1, BOT2, PROFILE, win } = profileRaceWindow();
    const server: Record<string, string> = { [BOT1]: 'A-OLD', [BOT2]: 'B-OLD' };
    let resolvePutA: ((r: Response) => void) | undefined;
    const putA = new Promise<Response>(res => { resolvePutA = res; });
    let resolveGetA2: ((r: Response) => void) | undefined;
    const getA2 = new Promise<Response>(res => { resolveGetA2 = res; });
    let getA = 0;

    const root = await mountProfiles(win, async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') return Response.json({ chats: [], bots: [{ larkAppId: BOT1 }, { larkAppId: BOT2 }] });
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) return Response.json({ profiles: [{ profileId: PROFILE, botCount: 2 }] });
      if (url === `/api/role-profiles/${PROFILE}`) {
        return Response.json({ entries: [
          { profileId: PROFILE, larkAppId: BOT1, content: server[BOT1] },
          { profileId: PROFILE, larkAppId: BOT2, content: server[BOT2] },
        ] });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT1}`) {
        if (init?.method === 'PUT') return putA;
        getA += 1;
        if (getA >= 2) return getA2; // B->A return load held until after PUT resolves
        return Response.json({ profileId: PROFILE, larkAppId: BOT1, content: server[BOT1] });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT2}`) return Response.json({ profileId: PROFILE, larkAppId: BOT2, content: server[BOT2] });
      return Response.json({ roles: [], profiles: [] });
    });

    const ta = () => root.findByProps({ id: 'roles-profile-textarea' });
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === PROFILE).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { ta().props.onChange({ target: { value: 'A-NEW' } }); });
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await flushMicrotasks();

    // A -> B (confirm A discard), edit B draft, then B -> A (confirm B discard); A GET held.
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === BOT2).props.onClick(); });
    await act(async () => { clickDialogConfirm(root); });
    await flushMicrotasks();
    await act(async () => { ta().props.onChange({ target: { value: 'B-DRAFT' } }); });
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await act(async () => { clickDialogConfirm(root); });
    await flushMicrotasks();

    // PUT A returns while A's GET is still pending and textarea still shows B.
    await act(async () => { server[BOT1] = 'A-NEW'; resolvePutA!(Response.json({ ok: true })); });
    await flushMicrotasks(10);
    expect(ta().props.value).toBe('A-NEW');

    // The held stale GET (OLD) must not revert it.
    await act(async () => { resolveGetA2!(Response.json({ profileId: PROFILE, larkAppId: BOT1, content: 'A-OLD' })); });
    await flushMicrotasks(10);
    expect(ta().props.value).toBe('A-NEW');
    expectClean(win);
  });

  it('R3-2 save then explicit revert to baseline is preserved and stays guarded', async () => {
    const { BOT1, PROFILE, win } = profileRaceWindow();
    let resolvePut: ((r: Response) => void) | undefined;
    const putP = new Promise<Response>(res => { resolvePut = res; });
    const root = await mountProfiles(win, async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') return Response.json({ chats: [], bots: [{ larkAppId: BOT1 }] });
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) return Response.json({ profiles: [{ profileId: PROFILE, botCount: 1 }] });
      if (url === `/api/role-profiles/${PROFILE}`) return Response.json({ entries: [{ profileId: PROFILE, larkAppId: BOT1, content: 'OLD' }] });
      if (url === `/api/role-profiles/${PROFILE}/${BOT1}`) {
        if (init?.method === 'PUT') return putP;
        return Response.json({ profileId: PROFILE, larkAppId: BOT1, content: 'OLD' });
      }
      return Response.json({ roles: [], profiles: [] });
    });
    const ta = () => root.findByProps({ id: 'roles-profile-textarea' });
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === PROFILE).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { ta().props.onChange({ target: { value: 'NEW' } }); });
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await flushMicrotasks();
    // Explicitly revert to the old baseline before the save response lands.
    await act(async () => { ta().props.onChange({ target: { value: 'OLD' } }); });
    await act(async () => { resolvePut!(Response.json({ ok: true })); });
    await flushMicrotasks(10);
    expect(ta().props.value).toBe('OLD');
    expectGuarded(win);
  });

  it('R3-3 delete invalidates a late save so the entry is not resurrected clean', async () => {
    const { BOT1, PROFILE, win } = profileRaceWindow();
    let resolvePut: ((r: Response) => void) | undefined;
    const putP = new Promise<Response>(res => { resolvePut = res; });
    const root = await mountProfiles(win, async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') return Response.json({ chats: [], bots: [{ larkAppId: BOT1 }] });
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) return Response.json({ profiles: [{ profileId: PROFILE, botCount: 1 }] });
      if (url === `/api/role-profiles/${PROFILE}`) return Response.json({ entries: [{ profileId: PROFILE, larkAppId: BOT1, content: 'OLD' }] });
      if (url === `/api/role-profiles/${PROFILE}/${BOT1}`) {
        if (init?.method === 'PUT') return putP;
        if (init?.method === 'DELETE') return Response.json({ ok: true });
        return Response.json({ profileId: PROFILE, larkAppId: BOT1, content: 'OLD' });
      }
      return Response.json({ roles: [], profiles: [] });
    });
    const ta = () => root.findByProps({ id: 'roles-profile-textarea' });
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === PROFILE).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { ta().props.onChange({ target: { value: 'NEW' } }); });
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await flushMicrotasks();

    // Delete while PUT is pending.
    await act(async () => { root.findByProps({ id: 'roles-profile-delete' }).props.onClick(); });
    await act(async () => { clickDialogConfirm(root); });
    await flushMicrotasks(10);
    expect(ta().props.value).toBe('');

    // Late save response must not resurrect NEW.
    await act(async () => { resolvePut!(Response.json({ ok: true })); });
    await flushMicrotasks(10);
    expect(ta().props.value).toBe('');
    expectClean(win);
  });

  it('R3-4 stale save entries response cannot restore a deleted bot badge', async () => {
    const { BOT1, PROFILE, win } = profileRaceWindow();
    let resolvePut: ((r: Response) => void) | undefined;
    const putP = new Promise<Response>(res => { resolvePut = res; });
    let resolveSaveEntries: ((r: Response) => void) | undefined;
    const saveEntriesP = new Promise<Response>(res => { resolveSaveEntries = res; });
    let armSaveEntries = false;
    let saveEntriesTaken = false;
    const root = await mountProfiles(win, async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') return Response.json({ chats: [], bots: [{ larkAppId: BOT1 }] });
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) return Response.json({ profiles: [{ profileId: PROFILE, botCount: 1 }] });
      if (url === `/api/role-profiles/${PROFILE}`) {
        // First entries call after arming is the save's (held stale); the delete's
        // later call returns the emptied list immediately.
        if (armSaveEntries && !saveEntriesTaken) { saveEntriesTaken = true; return saveEntriesP; }
        if (armSaveEntries) return Response.json({ entries: [] });
        return Response.json({ entries: [{ profileId: PROFILE, larkAppId: BOT1, content: 'OLD' }] });
      }
      if (url === `/api/role-profiles/${PROFILE}/${BOT1}`) {
        if (init?.method === 'PUT') return putP;
        if (init?.method === 'DELETE') return Response.json({ ok: true });
        return Response.json({ profileId: PROFILE, larkAppId: BOT1, content: 'OLD' });
      }
      return Response.json({ roles: [], profiles: [] });
    });
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === PROFILE).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === BOT1).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.findByProps({ id: 'roles-profile-textarea' }).props.onChange({ target: { value: 'NEW' } }); });
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await flushMicrotasks();

    // PUT resolves -> save issues an entries GET which we hold.
    armSaveEntries = true;
    await act(async () => { resolvePut!(Response.json({ ok: true })); });
    await flushMicrotasks(10);
    expect(saveEntriesTaken).toBe(true);

    // Delete -> its entries GET returns empty and commits first.
    await act(async () => { root.findByProps({ id: 'roles-profile-delete' }).props.onClick(); });
    await act(async () => { clickDialogConfirm(root); });
    await flushMicrotasks(10);
    const badgeText = () => collectText(root.find(n => n.props?.['data-profile-bot-id'] === BOT1));
    expect(badgeText()).toContain(dashboardT('roles.unconfigured'));

    // The held stale save entries response (still containing BOT1) lands late.
    await act(async () => { resolveSaveEntries!(Response.json({ entries: [{ profileId: PROFILE, larkAppId: BOT1, content: 'NEW' }] })); });
    await flushMicrotasks(10);
    expect(badgeText()).toContain(dashboardT('roles.unconfigured'));
    expect(badgeText()).not.toContain(dashboardT('roles.configured'));
  });

  it('R4-1 a stale save entries response from another profile cannot clobber the active profile entries', async () => {
    const P1 = 'prof-one';
    const P2 = 'prof-two';
    const B1 = 'cli_bot_1';
    const B2 = 'cli_bot_2';
    const { win } = profileRaceWindow();
    let resolveP1Entries: ((r: Response) => void) | undefined;
    const p1EntriesP = new Promise<Response>(res => { resolveP1Entries = res; });
    let armP1 = false;

    const root = await mountProfiles(win, async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') return Response.json({ chats: [], bots: [{ larkAppId: B1 }, { larkAppId: B2 }] });
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) return Response.json({ profiles: [{ profileId: P1, botCount: 1 }, { profileId: P2, botCount: 1 }] });
      if (url === `/api/role-profiles/${P1}`) {
        if (armP1) return p1EntriesP; // save-triggered P1 entries held
        return Response.json({ entries: [{ profileId: P1, larkAppId: B1, content: 'P1' }] });
      }
      if (url === `/api/role-profiles/${P2}`) return Response.json({ entries: [{ profileId: P2, larkAppId: B2, content: 'P2' }] });
      if (url === `/api/role-profiles/${P1}/${B1}`) {
        if (init?.method === 'PUT') return Response.json({ ok: true });
        return Response.json({ profileId: P1, larkAppId: B1, content: 'P1' });
      }
      if (url === `/api/role-profiles/${P2}/${B2}`) return Response.json({ profileId: P2, larkAppId: B2, content: 'P2' });
      return Response.json({ roles: [], profiles: [] });
    });
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === P1).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === B1).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.findByProps({ id: 'roles-profile-textarea' }).props.onChange({ target: { value: 'P1-new' } }); });
    armP1 = true;
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await flushMicrotasks(10);

    // Switch to P2 while P1's save entries response is held.
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === P2).props.onClick(); });
    await flushMicrotasks(10);
    const configuredLabel = dashboardT('roles.configured');
    const badgeFor = (bot: string) => collectText(root.findAll(n => n.props?.['data-profile-bot-id'] === bot).at(-1) ?? null);
    expect(badgeFor(B2)).toContain(configuredLabel);

    // Late P1 entries land; P2 must remain the active profile's entries.
    await act(async () => { resolveP1Entries!(Response.json({ entries: [{ profileId: P1, larkAppId: B1, content: 'P1-new' }] })); });
    await flushMicrotasks(10);
    expect(badgeFor(B2)).toContain(configuredLabel);
  });

  it('R4-2 text typed for the selected row while its return GET is pending is preserved', async () => {
    const P = 'profile-p';
    const A = 'cli_bot_a';
    const B = 'cli_bot_b';
    const { win } = profileRaceWindow();
    let resolvePut: ((r: Response) => void) | undefined;
    const putP = new Promise<Response>(res => { resolvePut = res; });
    let resolveReturnGet: ((r: Response) => void) | undefined;
    const returnGetP = new Promise<Response>(res => { resolveReturnGet = res; });
    let aGets = 0;

    const root = await mountProfiles(win, async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') return Response.json({ chats: [], bots: [{ larkAppId: A }, { larkAppId: B }] });
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) return Response.json({ profiles: [{ profileId: P }] });
      if (url === `/api/role-profiles/${P}`) {
        return Response.json({ entries: [
          { profileId: P, larkAppId: A, content: 'A-OLD' },
          { profileId: P, larkAppId: B, content: 'B-OLD' },
        ] });
      }
      if (url === `/api/role-profiles/${P}/${A}`) {
        if (init?.method === 'PUT') return putP;
        aGets += 1;
        if (aGets >= 2) return returnGetP; // B->A return load held
        return Response.json({ profileId: P, larkAppId: A, content: 'A-OLD' });
      }
      if (url === `/api/role-profiles/${P}/${B}`) return Response.json({ profileId: P, larkAppId: B, content: 'B-OLD' });
      return Response.json({ roles: [], profiles: [] });
    });
    const ta = () => root.findByProps({ id: 'roles-profile-textarea' });
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === P).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === A).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { ta().props.onChange({ target: { value: 'A-NEW' } }); });
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await flushMicrotasks();

    // A -> B (confirm), then B -> A; A's return GET stays pending.
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === B).props.onClick(); });
    await act(async () => {
      root.findByType('dialog').findAllByType('button').find(n => n.props.className !== 'btn-cancel')!.props.onClick();
    });
    await flushMicrotasks();
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === A).props.onClick(); });
    await flushMicrotasks();

    // User types a fresh A draft in the loading window; it must survive the save.
    await act(async () => { ta().props.onChange({ target: { value: 'A-LOADING-DRAFT' } }); });
    await act(async () => { resolvePut!(Response.json({ ok: true })); });
    await flushMicrotasks(10);
    await act(async () => { resolveReturnGet!(Response.json({ profileId: P, larkAppId: A, content: 'A-OLD' })); });
    await flushMicrotasks(10);

    expect(ta().props.value).toBe('A-LOADING-DRAFT');
    expect(pendingLeavePrompt()).not.toBeNull();
  });

  it('R5-1 a same-row reselect GET cannot land after the save reconciliation and overwrite NEW', async () => {
    const P = 'profile-p';
    const A = 'cli_bot_a';
    const { win } = profileRaceWindow();
    let resolvePut: ((r: Response) => void) | undefined;
    const putP = new Promise<Response>(res => { resolvePut = res; });
    let resolveReGet: ((r: Response) => void) | undefined;
    const reGetP = new Promise<Response>(res => { resolveReGet = res; });
    let aGets = 0;

    const root = await mountProfiles(win, async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') return Response.json({ chats: [], bots: [{ larkAppId: A }] });
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) return Response.json({ profiles: [{ profileId: P }] });
      if (url === `/api/role-profiles/${P}`) return Response.json({ entries: [{ profileId: P, larkAppId: A, content: 'A-OLD' }] });
      if (url === `/api/role-profiles/${P}/${A}`) {
        if (init?.method === 'PUT') return putP;
        aGets += 1;
        if (aGets >= 2) return reGetP; // reselect A's GET held
        return Response.json({ profileId: P, larkAppId: A, content: 'A-OLD' });
      }
      return Response.json({ roles: [], profiles: [] });
    });
    const ta = () => root.findByProps({ id: 'roles-profile-textarea' });
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === P).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === A).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { ta().props.onChange({ target: { value: 'A-NEW' } }); });
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await flushMicrotasks();

    // Reselect the same row; the dirty guard asks, confirm; its GET stays held.
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === A).props.onClick(); });
    await act(async () => { clickDialogConfirm(root); });
    await flushMicrotasks();

    // PUT reconciles NEW first.
    await act(async () => { resolvePut!(Response.json({ ok: true })); });
    await flushMicrotasks(10);
    expect(ta().props.value).toBe('A-NEW');

    // The stale OLD reselect GET lands afterwards; it must be invalidated.
    await act(async () => { resolveReGet!(Response.json({ profileId: P, larkAppId: A, content: 'A-OLD' })); });
    await flushMicrotasks(10);
    expect(ta().props.value).toBe('A-NEW');
    expectClean(win);
  });

  it('R5-2 a failed DELETE keeps the draft and does not blank-clean when the pending save lands', async () => {
    const P = 'profile-p';
    const A = 'cli_bot_a';
    const { win } = profileRaceWindow();
    let resolvePut: ((r: Response) => void) | undefined;
    const putP = new Promise<Response>(res => { resolvePut = res; });

    const root = await mountProfiles(win, async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') return Response.json({ chats: [], bots: [{ larkAppId: A }] });
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) return Response.json({ profiles: [{ profileId: P }] });
      if (url === `/api/role-profiles/${P}`) return Response.json({ entries: [{ profileId: P, larkAppId: A, content: 'A-OLD' }] });
      if (url === `/api/role-profiles/${P}/${A}`) {
        if (init?.method === 'PUT') return putP;
        if (init?.method === 'DELETE') return new Response(null, { status: 500 });
        return Response.json({ profileId: P, larkAppId: A, content: 'A-OLD' });
      }
      return Response.json({ roles: [], profiles: [] });
    });
    const ta = () => root.findByProps({ id: 'roles-profile-textarea' });
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === P).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === A).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { ta().props.onChange({ target: { value: 'A-NEW' } }); });
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await flushMicrotasks();

    // DELETE fails (500) while the save is pending.
    await act(async () => { root.findByProps({ id: 'roles-profile-delete' }).props.onClick(); });
    await act(async () => { clickDialogConfirm(root); });
    await flushMicrotasks(10);
    expect(ta().props.value).toBe('A-NEW');
    expectGuarded(win);

    // The pending save then succeeds and reconciles; the row still exists.
    await act(async () => { resolvePut!(Response.json({ ok: true })); });
    await flushMicrotasks(10);
    expect(ta().props.value).toBe('A-NEW');
    expectClean(win);
  });

  it('R5-3 a same-profile reselect entries load supersedes the older save entries response', async () => {
    const P = 'profile-p';
    const A = 'cli_bot_a';
    const { win } = profileRaceWindow();
    let resolvePut: ((r: Response) => void) | undefined;
    const putP = new Promise<Response>(res => { resolvePut = res; });
    let resolveSaveEntries: ((r: Response) => void) | undefined;
    const saveEntriesP = new Promise<Response>(res => { resolveSaveEntries = res; });
    // init -> configured; the save's entries call is held; later reselect -> empty.
    let entriesPhase: 'init' | 'hold-save' | 'after' = 'init';

    const root = await mountProfiles(win, async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') return Response.json({ chats: [], bots: [{ larkAppId: A }] });
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) return Response.json({ profiles: [{ profileId: P }] });
      if (url === `/api/role-profiles/${P}`) {
        if (entriesPhase === 'hold-save') { entriesPhase = 'after'; return saveEntriesP; }
        if (entriesPhase === 'after') return Response.json({ entries: [] });
        return Response.json({ entries: [{ profileId: P, larkAppId: A, content: 'A-OLD' }] });
      }
      if (url === `/api/role-profiles/${P}/${A}`) {
        if (init?.method === 'PUT') return putP;
        return Response.json({ profileId: P, larkAppId: A, content: 'A-OLD' });
      }
      return Response.json({ roles: [], profiles: [] });
    });
    const badgeText = () => collectText(root.find(n => n.props?.['data-profile-bot-id'] === A));
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === P).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === A).props.onClick(); });
    await flushMicrotasks();
    const ta = () => root.findByProps({ id: 'roles-profile-textarea' });
    await act(async () => { ta().props.onChange({ target: { value: 'A-NEW' } }); });

    entriesPhase = 'hold-save';
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await act(async () => { resolvePut!(Response.json({ ok: true })); });
    await flushMicrotasks(10);

    // Reselect the same profile; its entries load (empty) is the newest generation.
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === P).props.onClick(); });
    await flushMicrotasks(10);
    expect(badgeText()).toContain(dashboardT('roles.unconfigured'));

    // The held older save entries (configured) lands late; must not restore badge.
    await act(async () => { resolveSaveEntries!(Response.json({ entries: [{ profileId: P, larkAppId: A, content: 'A-NEW' }] })); });
    await flushMicrotasks(10);
    expect(badgeText()).toContain(dashboardT('roles.unconfigured'));
    expect(badgeText()).not.toContain(dashboardT('roles.configured'));
  });

  it('R6-1 a late stale-profile entries call must not invalidate the active profile in-flight entries', async () => {
    const P = 'profile-p';
    const Q = 'profile-q';
    const A = 'cli_bot_a';
    const B2 = 'cli_bot_b2'; // only configured in Q, so it distinguishes Q's commit from stale P entries
    const { win } = profileRaceWindow();
    let resolvePut: ((r: Response) => void) | undefined;
    const putP = new Promise<Response>(res => { resolvePut = res; });
    let resolveListAfterSave: ((r: Response) => void) | undefined;
    const listP = new Promise<Response>(res => { resolveListAfterSave = res; });
    let holdList = false;
    let releaseQ: (() => void) | undefined;
    const qGate = new Promise<void>(res => { releaseQ = res; });

    const root = await mountProfiles(win, async (url: string, init?: RequestInit) => {
      if (url === '/api/groups') return Response.json({ chats: [], bots: [{ larkAppId: A }, { larkAppId: B2 }] });
      if (url === '/api/role-profiles' || url.startsWith('/api/role-profiles?')) {
        // The save's post-PUT profile-list refresh is held until the switch is done.
        if (holdList) { holdList = false; return listP; }
        return Response.json({ profiles: [{ profileId: P }, { profileId: Q }] });
      }
      if (url === `/api/role-profiles/${P}`) return Response.json({ entries: [{ profileId: P, larkAppId: A, content: 'P' }] });
      if (url === `/api/role-profiles/${Q}`) {
        // Hold Q's load; build a fresh Response per fetch after release so a
        // shared body stream cannot be consumed twice.
        await qGate;
        return Response.json({ entries: [{ profileId: Q, larkAppId: B2, content: 'Q' }] });
      }
      if (url === `/api/role-profiles/${P}/${A}`) {
        if (init?.method === 'PUT') return putP;
        return Response.json({ profileId: P, larkAppId: A, content: 'P' });
      }
      return Response.json({ roles: [], profiles: [] });
    });
    const ta = () => root.findByProps({ id: 'roles-profile-textarea' });
    const badgeB2 = () => collectText(root.findAll(n => n.props?.['data-profile-bot-id'] === B2).at(-1) ?? null);
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === P).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { root.find(n => n.props?.['data-profile-bot-id'] === A).props.onClick(); });
    await flushMicrotasks();
    await act(async () => { ta().props.onChange({ target: { value: 'P-NEW' } }); });

    // Save P; hold its post-success profile-list refresh.
    holdList = true;
    await act(async () => { root.findByProps({ id: 'roles-profile-save' }).props.onClick(); });
    await act(async () => { resolvePut!(Response.json({ ok: true })); });
    await flushMicrotasks(10);

    // Switch to Q; Q's entries request is in flight (held). B2 is absent from P.
    await act(async () => { root.find(n => n.props?.['data-profile-id'] === Q).props.onClick(); });
    await flushMicrotasks(10);
    expect(badgeB2()).toContain(dashboardT('roles.unconfigured'));

    // Release P's list refresh; P's late entries helper runs and (on the buggy
    // code) bumps the global generation, invalidating Q's held request.
    await act(async () => { resolveListAfterSave!(Response.json({ profiles: [{ profileId: P }, { profileId: Q }] })); });
    await flushMicrotasks(10);

    // Q's valid entries (B2 configured) must still be allowed to commit.
    await act(async () => { releaseQ!(); });
    await flushMicrotasks(10);
    expect(badgeB2()).toContain(dashboardT('roles.configured'));
    expect(badgeB2()).not.toContain(dashboardT('roles.unconfigured'));
  });

  it('CustomizationPage guards prompt fragment and built-in skill drafts across stage/locale switches and clears on cancel/save', async () => {
    const win = createFakeWindow('#/customization');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', win);
    vi.stubGlobal('location', win.location);
    vi.stubGlobal('history', win.history);
    vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, addEventListener() {}, removeEventListener() {} });

    let skillOverride: string | null = null;
    const makeSnapshot = () => ({
      enabled: true,
      stages: [
        { id: 'new', label: '会话开始', blurb: 'BLURB-NEW' },
        { id: 'followup', label: '每条新消息', blurb: 'BLURB-FOLLOWUP' },
      ],
      blocks: [{ id: 'intro', label: 'Intro Block' }],
      fragments: [
        {
          key: 'ai.routing.intro',
          block: 'intro',
          stage: 'new',
          label: '开场说明',
          kind: 'editable',
          locales: {
            zh: { factory: 'FACTORY-ZH', override: null },
            en: { factory: 'FACTORY-EN', override: null },
          },
        },
        {
          key: 'ai.followup.note',
          block: 'intro',
          stage: 'followup',
          label: '续轮说明',
          kind: 'editable',
          locales: {
            zh: { factory: 'FOLLOWUP-ZH', override: null },
            en: { factory: 'FOLLOWUP-EN', override: null },
          },
        },
      ],
      skills: [
        { name: 'botmux-send', description: 'send skill', factory: 'SKILL-FACTORY', override: skillOverride, disabled: false },
      ],
      history: [],
    });

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/customization') {
        return Response.json(makeSnapshot());
      }
      if (url === '/api/customization/skill' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        skillOverride = body.body ?? null;
        return Response.json({ ok: true, snapshot: makeSnapshot() });
      }
      return Response.json({ ok: true, snapshot: makeSnapshot() });
    }));

    await act(async () => {
      renderer = TestRenderer.create(createElement(
        Fragment,
        null,
        createElement(CustomizationPage),
        createElement(ConfirmModalRoot),
      ));
    });
    await flushMicrotasks();

    const root = renderer!.root;
    const findButton = (label: string) => root.findAllByType('button').find(b => collectText(b).includes(label))!;
    expectClean(win);

    // Open fragment editor and modify draft.
    await act(async () => {
      root.findByProps({ className: 'cz-frag-text' }).props.onClick();
    });
    await act(async () => {
      root.findByType('textarea').props.onChange({ target: { value: 'EDITED-FRAGMENT-ZH' } });
    });
    expectGuarded(win);

    // Stage switch while dirty -> opens confirm modal; canceling stays on current stage and keeps draft.
    await act(async () => {
      findButton('每条新消息').props.onClick();
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeDefined();
    await act(async () => {
      clickDialogCancel(root);
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeUndefined();
    expect(root.findByType('textarea').props.value).toBe('EDITED-FRAGMENT-ZH');
    expectGuarded(win);

    // Locale switch while dirty -> opens confirm modal; canceling stays on ZH and keeps draft.
    await act(async () => {
      findButton('EN').props.onClick();
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeDefined();
    await act(async () => {
      clickDialogCancel(root);
    });
    expect(root.findByType('textarea').props.value).toBe('EDITED-FRAGMENT-ZH');
    expectGuarded(win);

    // Canceling fragment edit clears both leave guard and beforeunload immediately.
    await act(async () => {
      findButton('取消').props.onClick();
    });
    expectClean(win);

    // Switch cleanly to Built-in Skill tab, edit skill textarea, guard activates, blocks tab switch on cancel, clears on save.
    await act(async () => {
      findButton('内置 Skill').props.onClick();
    });
    await act(async () => {
      root.findByProps({ className: 'cz-skill-head' }).props.onClick();
    });
    await act(async () => {
      root.findByType('textarea').props.onChange({ target: { value: 'SKILL-EDITED-BODY' } });
    });
    expectGuarded(win);

    await act(async () => {
      findButton('会话开始').props.onClick();
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeDefined();
    await act(async () => {
      clickDialogCancel(root);
    });
    expect(root.findByType('textarea').props.value).toBe('SKILL-EDITED-BODY');
    expectGuarded(win);

    await act(async () => {
      findButton('保存正文覆盖').props.onClick();
    });
    await flushMicrotasks();
    expectClean(win);
  });

  it('DingtalkBotDefaultsCard guards config & allowedUsers edits, blocks reload on cancel, and clears on save/confirmed reload', async () => {
    const win = createFakeWindow('#/bot-defaults');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', win);
    vi.stubGlobal('location', win.location);
    vi.stubGlobal('history', win.history);
    vi.stubGlobal('document', { hidden: false, documentElement: { lang: '' }, addEventListener() {}, removeEventListener() {} });

    const row: DingtalkConnectionDto = {
      id: 'd'.repeat(64),
      label: 'DingTalk Bot',
      clientIdHint: '…1234',
      allowedUserCount: 2,
      adminCount: 1,
      configuration: 'ready',
      gateway: 'running',
      connection: 'connected',
      ownership: 'fleet',
      canStart: false,
      canStop: true,
      canRestart: true,
      restartState: 'unknown',
    };
    let serverConfig: DingtalkConfigViewDto = {
      id: row.id,
      revision: '1'.repeat(64),
      displayName: row.label,
      cli: 'codex',
      backend: 'pty',
      model: 'gpt-5',
      workingDirectory: '/work/repo',
      groupSessionMode: 'per_user',
      hideLocalAddresses: true,
      allowedUsers: ['admin', 'staff'],
      admins: ['admin'],
      clientIdHint: row.clientIdHint,
      corpIdHint: '…corp',
      robotCodeHint: '…robot',
      managedCorePort: 9000,
      credentialSource: 'env',
      secretEnvName: 'DINGTALK_CLIENT_SECRET',
      availableClis: ['codex', 'claude-code'],
      availableBackends: ['pty', 'tmux'],
      requiresRestartFields: ['cli', 'backend', 'model', 'workingDirectory'],
    };

    const api: DingtalkApi = {
      list: vi.fn(async () => ({ connections: [row] })),
      config: vi.fn(async () => ({ ...serverConfig, allowedUsers: [...serverConfig.allowedUsers] })),
      patch: vi.fn(async (_id, patch) => {
        serverConfig = {
          ...serverConfig,
          ...patch,
          allowedUsers: patch.allowedUsers ?? serverConfig.allowedUsers,
          revision: '2'.repeat(64),
        };
        return { ...serverConfig, restartFieldsChanged: false, restartState: 'unknown' as const };
      }),
      action: vi.fn(async () => ({ connection: row })),
      logs: vi.fn(async () => ({
        id: row.id,
        source: 'gateway' as const,
        lines: 100,
        sandboxHint: false,
        streams: {
          out: { status: 'ok' as const, text: '', truncated: false },
          err: { status: 'ok' as const, text: '', truncated: false },
        },
      })),
    };

    const client = createDingtalkStore(api, () => true);
    client.setAccess(true, 1);
    await client.refresh();

    await act(async () => {
      renderer = TestRenderer.create(createElement(
        Fragment,
        null,
        createElement(DingtalkBotDefaultsCard, { connection: row, client }),
        createElement(ConfirmModalRoot),
      ));
    });
    await flushMicrotasks();

    const root = renderer!.root;
    const usersInput = () => root.findByProps({ name: 'allowedUsers' });
    const reloadButton = () => root.findAllByType('button').find(
      b => collectText(b).includes(dashboardT('dingtalk.reloadConfig')),
    )!;
    expect(usersInput().props.value).toBe('admin\nstaff');
    expectClean(win);
    expect(api.config).toHaveBeenCalledTimes(1);

    // Edit allowedUsers textarea -> registers leave guard and beforeunload.
    await act(async () => {
      usersInput().props.onChange({ currentTarget: { value: 'admin\nstaff\nnew_member' } });
    });
    expectGuarded(win);

    // Reload button asks before discarding; canceling preserves draft and does not refetch config.
    await act(async () => {
      reloadButton().props.onClick();
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeDefined();
    expect(api.config).toHaveBeenCalledTimes(1);

    await act(async () => {
      clickDialogCancel(root);
    });
    expect(dialogOf(root).props['aria-labelledby']).toBeUndefined();
    expect(api.config).toHaveBeenCalledTimes(1);
    expect(usersInput().props.value).toBe('admin\nstaff\nnew_member');
    expectGuarded(win);

    // Save clears both leave guard and beforeunload immediately.
    await act(async () => {
      root.findByType('form').props.onSubmit({ preventDefault() {} });
    });
    await flushMicrotasks();
    expect(api.patch).toHaveBeenCalledTimes(1);
    expectClean(win);

    // Edit again and confirm reload -> refetches config, discards draft, and clears guards.
    await act(async () => {
      usersInput().props.onChange({ currentTarget: { value: 'admin\ntemp_edit' } });
    });
    expectGuarded(win);
    await act(async () => {
      reloadButton().props.onClick();
    });
    await act(async () => {
      clickDialogConfirm(root);
    });
    await flushMicrotasks();
    expect(api.config).toHaveBeenCalledTimes(2);
    expect(usersInput().props.value).toBe('admin\nstaff\nnew_member');
    expectClean(win);
  });
});

describe('/help CLI parity & /insight active-CLI resolution', () => {
  const APP_ID = 'cli_help_insight_test';
  let prevDataDir = config.session.dataDir;

  function setupCommandSession(opts: {
    botCliId: string;
    sessionCliId?: string;
    snapshotCliId?: string;
  }) {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-help-insight-'));
    tempDirs.push(dataDir);
    prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    store.init(APP_ID);

    const botCfg = { cliId: opts.botCliId, allowedUsers: ['ou_owner'] };
    vi.spyOn(registry, 'getBot').mockImplementation(() => ({
      config: botCfg,
      allowedUsers: ['ou_owner'],
    }) as any);
    vi.spyOn(dispatcher, 'canOperate').mockReturnValue(true);

    const rootId = `om_${crypto.randomUUID()}`;
    const s = store.createSession('oc_chat_test', rootId, 'topic');
    Object.assign(s, {
      larkAppId: APP_ID,
      cliId: opts.sessionCliId,
      ...(opts.snapshotCliId
        ? { cliLaunchSnapshot: { state: 'selected', cliId: opts.snapshotCliId } }
        : {}),
      backendType: 'pty',
      workingDir: dataDir,
    });
    const worker: any = Object.assign(new EventEmitter(), {
      killed: false,
      send: vi.fn(),
      kill: vi.fn(),
    });
    const ds: any = {
      session: s,
      worker,
      workerReady: true,
      cliReady: true,
      workerGeneration: 1,
      initConfig: { cliId: opts.snapshotCliId ?? opts.sessionCliId ?? opts.botCliId, backendType: 'pty' },
      larkAppId: APP_ID,
      chatId: 'oc_chat_test',
      lastScreenStatus: 'idle',
      hasHistory: false,
    };
    const replies: string[] = [];
    const deps: any = {
      activeSessions: new Map([[sessionKey(rootId, APP_ID), ds]]),
      sessionReply: async (_rootId: string, text: string) => { replies.push(text); },
    };
    return { ds, rootId, replies, deps };
  }

  afterEach(() => {
    config.session.dataDir = prevDataDir;
    store.init(APP_ID);
  });

  it('renders /mode for qodercli and excludes /btw', async () => {
    const { rootId, replies, deps } = setupCommandSession({ botCliId: 'qodercli', sessionCliId: 'qodercli' });
    await handleCommand('/help', rootId, {
      messageId: 'help-qoder',
      senderId: 'ou_owner',
      content: '/help',
      msgType: 'text',
    } as any, deps, APP_ID);

    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain(coreT('cmd.mode.qoder_usage'));
    expect(replies[0]).toContain(coreT('cmd.effort.qoder_usage'));
    expect(replies[0]).not.toContain(coreT('help.codex_app_btw'));
    expect(replies[0]).not.toMatch(/^\/btw\b/m);
  });

  it('renders /btw for codex-app and excludes /mode', async () => {
    const { rootId, replies, deps } = setupCommandSession({ botCliId: 'codex-app', sessionCliId: 'codex-app' });
    await handleCommand('/help', rootId, {
      messageId: 'help-codex-app',
      senderId: 'ou_owner',
      content: '/help',
      msgType: 'text',
    } as any, deps, APP_ID);

    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain(coreT('help.codex_app_btw'));
    expect(replies[0]).toContain(coreT('cmd.effort.usage'));
    expect(replies[0]).not.toContain(coreT('cmd.mode.qoder_usage'));
    expect(replies[0]).not.toMatch(/^\/mode\b/m);
  });

  it('does not leak /mode or /btw on claude-code', async () => {
    const { rootId, replies, deps } = setupCommandSession({ botCliId: 'claude-code', sessionCliId: 'claude-code' });
    await handleCommand('/help', rootId, {
      messageId: 'help-claude',
      senderId: 'ou_owner',
      content: '/help',
      msgType: 'text',
    } as any, deps, APP_ID);

    expect(replies).toHaveLength(1);
    expect(replies[0]).not.toContain(coreT('cmd.mode.qoder_usage'));
    expect(replies[0]).not.toContain(coreT('help.codex_app_btw'));
    expect(replies[0]).not.toMatch(/^\/mode\b/m);
    expect(replies[0]).not.toMatch(/^\/btw\b/m);
  });

  it('/insight resolves active CLI from cliLaunchSnapshot before stale undefined ds.session.cliId', async () => {
    const { rootId, replies, deps } = setupCommandSession({
      botCliId: 'qodercli',
      sessionCliId: undefined,
      snapshotCliId: 'claude-code',
    });
    const spy = vi.spyOn(insightReport, 'buildSafeInsightReport');

    await handleCommand('/insight', rootId, {
      messageId: 'insight-snapshot-cli',
      senderId: 'ou_owner',
      content: '/insight',
      msgType: 'text',
    } as any, deps, APP_ID);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]?.cliId).toBe('claude-code');
    expect(replies).toHaveLength(1);
    // claude-code is supported by Insights (transcript missing in temp dir), NOT unsupported_cli ('unknown' / 'qodercli').
    expect(replies[0]).toBe(coreT('cmd.insight.no_transcript'));
    expect(replies[0]).not.toBe(coreT('cmd.insight.unsupported'));
  });

  it('/insight falls back to botCfg.cliId when both cliLaunchSnapshot and ds.session.cliId are unset', async () => {
    const { rootId, replies, deps } = setupCommandSession({
      botCliId: 'claude-code',
      sessionCliId: undefined,
      snapshotCliId: undefined,
    });
    const spy = vi.spyOn(insightReport, 'buildSafeInsightReport');

    await handleCommand('/insight', rootId, {
      messageId: 'insight-bot-fallback-cli',
      senderId: 'ou_owner',
      content: '/insight',
      msgType: 'text',
    } as any, deps, APP_ID);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]?.cliId).toBe('claude-code');
    expect(replies).toHaveLength(1);
    expect(replies[0]).toBe(coreT('cmd.insight.no_transcript'));
  });
});
