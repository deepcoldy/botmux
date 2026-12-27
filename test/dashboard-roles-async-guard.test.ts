import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import {
  createScopedApplyController,
  runProfileApplyBatch,
  shouldRollbackOptimisticToggle,
} from '../src/dashboard/web/roles-async-guard.js';
import { RolesPage } from '../src/dashboard/web/roles-page.js';
import { t } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function collectText(node: TestRenderer.ReactTestRendererJSON | TestRenderer.ReactTestRendererJSON[] | string | null): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(collectText).join('');
  return (node.children ?? []).map(child => collectText(child as any)).join('');
}

let activeRenderer: TestRenderer.ReactTestRenderer | null = null;

afterEach(async () => {
  if (activeRenderer) {
    const target = activeRenderer;
    activeRenderer = null;
    await act(async () => { target.unmount(); });
  }
  vi.unstubAllGlobals();
});

describe('roles-async-guard pure logic', () => {
  it('enforces single-flight lock per scope and releases cleanly after finish', () => {
    const controller = createScopedApplyController();
    controller.setScope({ profileId: 'p1', groupId: 'g1' });

    const first = controller.begin({ profileId: 'p1', groupId: 'g1' });
    expect(first).not.toBeNull();
    expect(controller.isInFlight()).toBe(true);
    expect(first!.isCurrent()).toBe(true);

    // Duplicate click on the same (profileId, groupId) is blocked while in flight.
    expect(controller.begin({ profileId: 'p1', groupId: 'g1' })).toBeNull();

    expect(first!.release()).toBe(true);
    expect(first!.release()).toBe(false);
    expect(controller.isInFlight()).toBe(false);

    // After release, a new batch can start on the same scope.
    const second = controller.begin({ profileId: 'p1', groupId: 'g1' });
    expect(second).not.toBeNull();
    expect(second!.generation).toBeGreaterThan(first!.generation);
    expect(first!.isCurrent()).toBe(false);
    expect(second!.isCurrent()).toBe(true);
  });

  it('invalidates in-flight leases when profileId or groupId changes, including A->B->A return', () => {
    const controller = createScopedApplyController();
    controller.setScope({ profileId: 'p1', groupId: 'g1' });

    const lease1 = controller.begin({ profileId: 'p1', groupId: 'g1' })!;
    expect(lease1.isCurrent()).toBe(true);

    // Switching profile invalidates the in-flight batch and frees the new scope.
    expect(controller.setScope({ profileId: 'p2', groupId: 'g1' })).toBe(true);
    expect(controller.setScope({ profileId: 'p2', groupId: 'g1' })).toBe(false);
    expect(lease1.isCurrent()).toBe(false);
    expect(controller.isInFlight()).toBe(false);

    const lease2 = controller.begin({ profileId: 'p2', groupId: 'g1' })!;
    expect(lease2.isCurrent()).toBe(true);
    // Late release from the stale lease1 must NOT clear lease2's active lock.
    expect(lease1.release()).toBe(false);
    expect(controller.isInFlight()).toBe(true);
    expect(controller.begin({ profileId: 'p2', groupId: 'g1' })).toBeNull();

    // Switching group invalidates lease2; returning to (p1, g1) keeps lease1 stale.
    expect(controller.setScope({ profileId: 'p2', groupId: 'g2' })).toBe(true);
    expect(lease2.isCurrent()).toBe(false);
    expect(controller.setScope({ profileId: 'p1', groupId: 'g1' })).toBe(true);
    expect(lease1.isCurrent()).toBe(false);

    // Explicit invalidate (unmount) cancels an active lease.
    const lease3 = controller.begin({ profileId: 'p1', groupId: 'g1' })!;
    expect(lease3.isCurrent()).toBe(true);
    controller.invalidate();
    expect(lease3.isCurrent()).toBe(false);
    expect(controller.isInFlight()).toBe(false);
    expect(lease3.release()).toBe(false);
  });

  it('normalizes per-bot network rejections and throws without rejecting the whole batch', async () => {
    const results = await runProfileApplyBatch(['cli_ok', 'cli_net', 'cli_sync', 'cli_empty'], larkAppId => {
      if (larkAppId === 'cli_ok') return Promise.resolve({ larkAppId, ok: true, status: 200 });
      if (larkAppId === 'cli_net') return Promise.reject(new TypeError('Failed to fetch'));
      if (larkAppId === 'cli_sync') throw new Error('sync_boom');
      return Promise.reject(new Error(''));
    });

    expect(results).toEqual([
      { larkAppId: 'cli_ok', ok: true, status: 200 },
      { larkAppId: 'cli_net', ok: false, status: 0, error: 'Failed to fetch' },
      { larkAppId: 'cli_sync', ok: false, status: 0, error: 'sync_boom' },
      { larkAppId: 'cli_empty', ok: false, status: 0, error: 'network_error' },
    ]);
    await expect(runProfileApplyBatch([], async larkAppId => ({ larkAppId, ok: true, status: 200 }))).resolves.toEqual([]);
  });

  it('rolls back optimistic toggles only on failure for the latest edit serial', () => {
    expect(shouldRollbackOptimisticToggle(true, 1, 1)).toBe(false);
    expect(shouldRollbackOptimisticToggle(true, 1, 2)).toBe(false);
    expect(shouldRollbackOptimisticToggle(false, 1, 1)).toBe(true);
    expect(shouldRollbackOptimisticToggle(false, 1, 2)).toBe(false);
    expect(shouldRollbackOptimisticToggle(false, 2, 1)).toBe(false);
  });
});

describe('RolesPage profile apply async guards', () => {
  const BOT_A = 'cli_alpha';
  const BOT_B = 'cli_beta';
  const GROUP_1 = 'oc_group_1';
  const GROUP_2 = 'oc_group_2';

  function setupProfilesApi(options?: {
    onApply?: (profileId: string, body: { chatId: string; larkAppId: string; force: boolean; preview: boolean }) => Promise<Response>;
    failGroupsRefreshAfterApply?: boolean;
  }) {
    const applyCalls: Array<{ profileId: string; chatId: string; larkAppId: string; preview: boolean }> = [];
    let groupsCalls = 0;

    const groupsPayload = {
      bots: [
        { larkAppId: BOT_A, botName: 'Alpha Bot' },
        { larkAppId: BOT_B, botName: 'Beta Bot' },
      ],
      chats: [
        {
          chatId: GROUP_1,
          name: 'Group One',
          memberBots: [
            { larkAppId: BOT_A, botName: 'Alpha Bot', inChat: true, hasRole: false },
            { larkAppId: BOT_B, botName: 'Beta Bot', inChat: true, hasRole: false },
          ],
        },
        {
          chatId: GROUP_2,
          name: 'Group Two',
          memberBots: [
            { larkAppId: BOT_A, botName: 'Alpha Bot', inChat: true, hasRole: false },
            { larkAppId: BOT_B, botName: 'Beta Bot', inChat: true, hasRole: false },
          ],
        },
      ],
    };

    const profilesPayload = {
      profiles: [
        { profileId: 'p1', entryCount: 2, updatedAt: 1, botEntries: [{ larkAppId: BOT_A, hasEntry: true }, { larkAppId: BOT_B, hasEntry: true }] },
        { profileId: 'p2', entryCount: 2, updatedAt: 1, botEntries: [{ larkAppId: BOT_A, hasEntry: true }, { larkAppId: BOT_B, hasEntry: true }] },
      ],
    };

    const entriesFor = (profileId: string) => ({
      entries: [
        { profileId, larkAppId: BOT_A, content: `${profileId}-a`, byteLength: 4, updatedAt: 1 },
        { profileId, larkAppId: BOT_B, content: `${profileId}-b`, byteLength: 4, updatedAt: 1 },
      ],
    });

    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('location', { hash: '#/roles/profile' });
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/groups') {
        groupsCalls += 1;
        if (options?.failGroupsRefreshAfterApply && groupsCalls > 1) {
          throw new TypeError('groups refresh offline');
        }
        return Response.json(groupsPayload);
      }
      if (url === '/api/role-profiles') {
        return Response.json(profilesPayload);
      }
      const applyMatch = url.match(/^\/api\/role-profiles\/([^/]+)\/apply$/);
      if (applyMatch && init?.method === 'POST') {
        const profileId = decodeURIComponent(applyMatch[1]);
        const body = JSON.parse(String(init.body));
        applyCalls.push({ profileId, chatId: body.chatId, larkAppId: body.larkAppId, preview: body.preview });
        if (options?.onApply) return options.onApply(profileId, body);
        return Response.json({ ok: true });
      }
      const entriesMatch = url.match(/^\/api\/role-profiles\/([^/]+)$/);
      if (entriesMatch) {
        return Response.json(entriesFor(decodeURIComponent(entriesMatch[1])));
      }
      return Response.json({ ok: true, roles: [], profiles: [] });
    }));

    return { applyCalls };
  }

  async function mountProfilesPage() {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(RolesPage, { tab: 'profiles' }));
    });
    activeRenderer = renderer;
    const selectProfile = async (profileId: string) => {
      const row = renderer.root.find(node => node.props['data-profile-id'] === profileId);
      await act(async () => { await row.props.onClick(); });
    };
    const applyButton = () => renderer.root.find(node => node.type === 'button' && node.props.id === 'roles-profile-apply');
    const previewButton = () => renderer.root.find(node => node.type === 'button' && node.props.id === 'roles-profile-preview-apply');
    const groupDropdown = () => renderer.root.findAllByType(DropdownMenu).find(node => node.props.id === 'roles-profile-apply-group')!;
    const statusText = () => {
      const statusNode = renderer.root.find(node => node.props.id === 'roles-profile-apply-status');
      return collectText(statusNode.children as any);
    };
    return { renderer, selectProfile, applyButton, previewButton, groupDropdown, statusText };
  }

  it('blocks duplicate double-clicks with a single-flight lock and disables apply/preview buttons until settled', async () => {
    const gate = deferred<Response>();
    const api = setupProfilesApi({
      onApply: async () => gate.promise,
    });
    const page = await mountProfilesPage();
    await page.selectProfile('p1');

    // Double-click apply AND click preview before React even re-renders.
    await act(async () => {
      const firstClick = page.applyButton().props.onClick();
      const duplicateClick = page.applyButton().props.onClick();
      const concurrentPreview = page.previewButton().props.onClick();
      void firstClick;
      void duplicateClick;
      void concurrentPreview;
    });

    // Only the first batch (2 selected bots) should have been dispatched.
    expect(api.applyCalls).toHaveLength(2);
    expect(page.applyButton().props.disabled).toBe(true);
    expect(page.previewButton().props.disabled).toBe(true);

    await act(async () => {
      gate.resolve(Response.json({ ok: true }));
    });

    expect(page.applyButton().props.disabled).toBe(false);
    expect(page.previewButton().props.disabled).toBe(false);
    expect(page.statusText()).toContain(`Alpha Bot: ${t('roles.applyOk')}`);
    expect(page.statusText()).toContain(`Beta Bot: ${t('roles.applyOk')}`);
  });

  it('discards stale batch results when switching profile or target group mid-flight', async () => {
    const p1Gate = deferred<Response>();
    const p2Gate = deferred<Response>();
    setupProfilesApi({
      onApply: async (profileId, body) => {
        if (profileId === 'p1' && body.chatId === GROUP_1) return p1Gate.promise;
        return p2Gate.promise;
      },
    });
    const page = await mountProfilesPage();
    await page.selectProfile('p1');

    // Start apply on (p1, GROUP_1).
    await act(async () => { page.applyButton().props.onClick(); });
    expect(page.applyButton().props.disabled).toBe(true);

    // Switch to profile p2 while p1 is still in flight.
    await page.selectProfile('p2');
    expect(page.applyButton().props.disabled).toBe(false);
    expect(page.statusText()).toBe('');

    // Stale p1 batch resolves after switching to p2 — must be discarded.
    await act(async () => { p1Gate.resolve(Response.json({ ok: true })); });
    expect(page.statusText()).toBe('');

    // Start preview on (p2, GROUP_1), then switch target group to GROUP_2 mid-flight.
    await act(async () => { page.previewButton().props.onClick(); });
    expect(page.previewButton().props.disabled).toBe(true);
    await act(async () => { page.groupDropdown().props.onChange(GROUP_2); });
    expect(page.previewButton().props.disabled).toBe(false);
    expect(page.statusText()).toBe('');

    // Stale (p2, GROUP_1) preview resolves — must NOT bleed into GROUP_2.
    await act(async () => { p2Gate.resolve(Response.json({ ok: true, wouldRefuse: true })); });
    expect(page.statusText()).toBe('');
  });

  it('normalizes per-bot network failure without sticking in loading state and tolerates refresh errors', async () => {
    setupProfilesApi({
      failGroupsRefreshAfterApply: true,
      onApply: async (_profileId, body) => {
        if (body.larkAppId === BOT_B) throw new TypeError('Failed to fetch');
        return Response.json({ ok: true });
      },
    });
    const page = await mountProfilesPage();
    await page.selectProfile('p1');

    await act(async () => { await page.applyButton().props.onClick(); });

    expect(page.applyButton().props.disabled).toBe(false);
    expect(page.previewButton().props.disabled).toBe(false);
    const status = page.statusText();
    expect(status).not.toBe('...');
    expect(status).toContain(`Alpha Bot: ${t('roles.applyOk')}`);
    expect(status).toContain(`Beta Bot: ${t('roles.applyFailed')}: Failed to fetch`);
  });

  it('ignores in-flight apply completion cleanly after unmount', async () => {
    const gate = deferred<Response>();
    setupProfilesApi({
      onApply: async () => gate.promise,
    });
    const page = await mountProfilesPage();
    await page.selectProfile('p1');

    await act(async () => { page.applyButton().props.onClick(); });
    await act(async () => { page.renderer.unmount(); });
    activeRenderer = null;

    await expect(act(async () => {
      gate.resolve(Response.json({ ok: true }));
      await Promise.resolve();
    })).resolves.toBeUndefined();
  });
});

describe('RolesPage optimistic toggle network rollback and ordering', () => {
  const APP = 'cli_one';
  const CHAT = 'oc_alpha';

  function setupRoleEditorApi(handlers: {
    onPut: (body: Record<string, unknown>) => Promise<Response>;
  }) {
    const roleState = {
      chatId: CHAT,
      hasRole: true,
      content: 'alpha role',
      compositionMode: 'replace',
      injectMode: 'every',
      dispatchCompletionEnabled: false,
    };

    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('location', { hash: `#/roles?chatId=${CHAT}&botId=${APP}` });
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/groups') {
        return Response.json({
          bots: [{ larkAppId: APP, botName: 'Bot One' }],
          chats: [{ chatId: CHAT, name: 'Alpha', memberBots: [{ larkAppId: APP, botName: 'Bot One', inChat: true, hasRole: true }] }],
        });
      }
      if (url === `/api/roles/${APP}/${CHAT}`) {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body));
          return handlers.onPut(body);
        }
        return Response.json(roleState);
      }
      return Response.json({ roles: [], profiles: [] });
    }));
  }

  async function mountGroupsPage() {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(RolesPage, { tab: 'groups' }));
    });
    activeRenderer = renderer;
    const injectDropdown = () => renderer.root.findAllByType(DropdownMenu).find(node => node.props.id === 'roles-editor-inject-mode')!;
    const dispatchCheckbox = () => renderer.root.find(node => node.type === 'input' && node.props.id === 'roles-editor-dispatch-completion-enabled');
    return { renderer, injectDropdown, dispatchCheckbox };
  }

  it('rolls back injectMode and dispatchCompletionEnabled on network rejection and shows error feedback', async () => {
    setupRoleEditorApi({
      onPut: async () => { throw new TypeError('network down'); },
    });
    const page = await mountGroupsPage();

    expect(page.injectDropdown().props.value).toBe('every');
    await act(async () => { await page.injectDropdown().props.onChange('once'); });
    expect(page.injectDropdown().props.value).toBe('every');
    expect(page.injectDropdown().props.disabled).toBe(false);

    expect(page.dispatchCheckbox().props.checked).toBe(false);
    await act(async () => { await page.dispatchCheckbox().props.onChange({ currentTarget: { checked: true } }); });
    expect(page.dispatchCheckbox().props.checked).toBe(false);
    expect(page.dispatchCheckbox().props.disabled).toBe(false);

    const errorFlashes = page.renderer.root.findAll(node => String(node.props.className).includes('roles-save-error'));
    expect(errorFlashes.length).toBeGreaterThanOrEqual(2);
    expect(collectText(errorFlashes[0].children as any)).toContain(t('roles.saveFailed'));
  });

  it('preserves a newer optimistic toggle when an earlier in-flight write fails', async () => {
    const firstPut = deferred<Response>();
    const secondPut = deferred<Response>();
    let callCount = 0;

    setupRoleEditorApi({
      onPut: async () => {
        callCount += 1;
        return callCount === 1 ? firstPut.promise : secondPut.promise;
      },
    });
    const page = await mountGroupsPage();

    // First toggle ('every' -> 'once') starts and hangs; a newer toggle ('compact') arrives before it fails.
    await act(async () => {
      void page.injectDropdown().props.onChange('once');
      void page.injectDropdown().props.onChange('compact');
    });
    expect(page.injectDropdown().props.value).toBe('compact');

    // First request fails with network error; UI must NOT roll back over the newer 'compact' edit.
    await act(async () => {
      firstPut.reject(new TypeError('first failed'));
      await Promise.resolve();
    });
    expect(page.injectDropdown().props.value).toBe('compact');
    expect(page.injectDropdown().props.disabled).toBe(true);

    // Second request succeeds; UI stays on 'compact' and unlocks.
    await act(async () => {
      secondPut.resolve(Response.json({ ok: true }));
    });
    expect(page.injectDropdown().props.value).toBe('compact');
    expect(page.injectDropdown().props.disabled).toBe(false);
  });
});
