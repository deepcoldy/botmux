import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GlobalGrantsEditor } from '../src/dashboard/web/global-grants-editor.js';
import { MemberAccessSection } from '../src/dashboard/web/member-access-section.js';
import { toast } from '../src/dashboard/web/toast.js';
import type { GroupChat, GroupMemberBot } from '../src/dashboard/web/groups-api.js';
import type { GroupMemberDisplay } from '../src/dashboard/web/roles.js';

vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const tr = (key: string, values?: Record<string, string | number>) => {
  let out = key;
  for (const [k, v] of Object.entries(values ?? {})) out = out.replace(`{${k}}`, String(v));
  return out;
};
function response(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); });
}
function textOf(node: any): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return Array.isArray(node?.children) ? node.children.map((child: any) => textOf(child)).join('') : '';
}
afterEach(() => { vi.restoreAllMocks(); vi.mocked(toast).mockClear(); });

const partialBody = {
  ok: false,
  error: 'injected_write_failure',
  partial: [{
    subjectOpenId: 'ou_first', globalGrantActive: true, changed: true, grantsTalk: true, grantsOperate: false,
    quota: { limit: 3, used: 0 }, expiresAt: 1_700_003_600_000,
  }],
};

describe('GlobalGrantsEditor failure recovery', () => {
  it('reconciles partial success, refreshes, and retries only the unwritten subject', async () => {
    const persisted = new Set<string>();
    const posts: string[][] = [];
    let gets = 0;
    globalThis.fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        gets++;
        return response(200, { ok: true, items: [...persisted].map(openId => ({ openId })) });
      }
      const body = JSON.parse(String(init?.body));
      posts.push(body.subjectOpenIds);
      if (posts.length === 1) {
        persisted.add('ou_first');
        return response(500, partialBody);
      }
      for (const id of body.subjectOpenIds) persisted.add(id);
      return response(200, { ok: true, subjects: body.subjectOpenIds.map((subjectOpenId: string) => ({
        subjectOpenId, globalGrantActive: true, changed: true, grantsTalk: true, grantsOperate: false,
      })) });
    }) as any;
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(GlobalGrantsEditor, { larkAppId: 'cli_a', tr })); });
    await act(async () => {
      renderer.root.findByProps({ 'data-global-grants-toggle': true }).props.onToggle({ currentTarget: { open: true } });
    });
    await settle();
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'global-grant-input' }).props.onChange({ currentTarget: { value: 'ou_first ou_fail' } });
    });
    await act(async () => { renderer.root.findByProps({ 'data-action': 'grant-global-submit' }).props.onClick(); });
    await settle();

    expect(gets).toBe(2);
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_first' })).toHaveLength(1);
    expect(renderer.root.findByProps({ 'data-action': 'global-grant-input' }).props.value).toBe('ou_fail');
    expect(toast).toHaveBeenCalledWith('grantAdmin.grantGlobalPartial', { kind: 'warning' });

    await act(async () => { renderer.root.findByProps({ 'data-action': 'grant-global-submit' }).props.onClick(); });
    await settle();
    expect(posts).toEqual([['ou_first', 'ou_fail'], ['ou_fail']]);
  });

  it('shows persistent retryable errors and preserves last known rows across reopen', async () => {
    let mode: 'fail' | 'ok' | 'malformed' = 'fail';
    globalThis.fetch = vi.fn(async () => mode === 'ok'
      ? response(200, { ok: true, items: [{ openId: 'ou_existing' }] })
      : mode === 'malformed'
        ? response(200, { ok: true, items: [null] })
        : response(500, { ok: false, error: 'temporary_failure' })) as any;
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(GlobalGrantsEditor, { larkAppId: 'cli_a', tr })); });
    const toggle = async (open: boolean) => {
      await act(async () => {
        renderer.root.findByProps({ 'data-global-grants-toggle': true }).props.onToggle({ currentTarget: { open } });
      });
      await settle();
    };
    await toggle(true);
    expect(renderer.root.findAllByProps({ 'data-global-grants-error': true })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-action': 'global-grant-input' })).toHaveLength(0);
    expect(textOf(renderer.root)).not.toContain('globalGrants.empty');

    mode = 'ok';
    await act(async () => {
      renderer.root.findByProps({ 'data-global-grants-error': true }).findByType('button').props.onClick();
    });
    await settle();
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_existing' })).toHaveLength(1);

    await toggle(false);
    mode = 'malformed';
    await toggle(true);
    expect(renderer.root.findAllByProps({ 'data-global-grants-error': true })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_existing' })).toHaveLength(1);
  });

  it.each(['grant', 'revoke'] as const)('drops a stale Bot A %s completion after switching to Bot B', async operation => {
    let releasePost!: (value: Response) => void;
    const pendingPost = new Promise<Response>(resolve => { releasePost = resolve; });
    let aGets = 0;
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const isA = target.includes('/cli_a/');
      if ((init?.method ?? 'GET') === 'GET') {
        if (isA) aGets++;
        return response(200, { ok: true, items: [{ openId: isA ? 'ou_a_old' : 'ou_b_only' }] });
      }
      if (isA) {
        await pendingPost;
        return response(200, { ok: true, subjects: [] });
      }
      return response(404, { error: 'not_found' });
    }) as any;
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(GlobalGrantsEditor, { larkAppId: 'cli_a', tr })); });
    await act(async () => {
      renderer.root.findByProps({ 'data-global-grants-toggle': true }).props.onToggle({ currentTarget: { open: true } });
    });
    await settle();
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_a_old' })).toHaveLength(1);
    if (operation === 'grant') {
      await act(async () => {
        renderer.root.findByProps({ 'data-action': 'global-grant-input' }).props.onChange({ currentTarget: { value: 'ou_from_a' } });
      });
      await act(async () => { renderer.root.findByProps({ 'data-action': 'grant-global-submit' }).props.onClick(); });
    } else {
      await act(async () => {
        renderer.root.findByProps({ 'data-global-grant-entry': 'ou_a_old' })
          .findByProps({ 'data-action': 'revoke-global-entry' }).props.onClick();
      });
    }
    await settle();

    act(() => { renderer.update(React.createElement(GlobalGrantsEditor, { larkAppId: 'cli_b', tr })); });
    await settle();
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_b_only' })).toHaveLength(1);
    vi.mocked(toast).mockClear();
    await act(async () => { releasePost(response(200, { ok: true })); });
    await settle();

    expect(aGets).toBe(1);
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_b_only' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_from_a' })).toHaveLength(0);
    expect(toast).not.toHaveBeenCalledWith(
      operation === 'grant' ? 'grantAdmin.grantGlobalOk' : 'grantAdmin.revokeGlobalOk',
      expect.anything(),
    );
    await act(async () => { renderer.unmount(); });
  });

  it('does not block feedback on post-write GET and preserves a committed new row when refresh fails', async () => {
    let postDone = false;
    let releaseRead!: (value: Response) => void;
    const pendingRead = new Promise<Response>(resolve => { releaseRead = resolve; });
    globalThis.fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        if (postDone) return pendingRead;
        return response(200, { ok: true, items: [{ openId: 'ou_old' }] });
      }
      postDone = true;
      return response(200, {
        ok: true,
        subjects: [{ subjectOpenId: 'ou_new', globalGrantActive: true, changed: true, grantsTalk: true, grantsOperate: false }],
      });
    }) as any;
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(GlobalGrantsEditor, { larkAppId: 'cli_a', tr })); });
    await act(async () => {
      renderer.root.findByProps({ 'data-global-grants-toggle': true }).props.onToggle({ currentTarget: { open: true } });
    });
    await settle();
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'global-grant-input' }).props.onChange({ currentTarget: { value: 'ou_new' } });
    });
    await act(async () => { renderer.root.findByProps({ 'data-action': 'grant-global-submit' }).props.onClick(); });
    await settle();

    expect(toast).toHaveBeenCalledWith('grantAdmin.grantGlobalOk', { kind: 'success' });
    expect(renderer.root.findByProps({ 'data-action': 'grant-global-submit' }).props.disabled).toBe(true); // draft cleared
    expect(renderer.root.findByProps({ 'data-action': 'global-grant-input' }).props.disabled).toBe(false);
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_new' })).toHaveLength(1);

    releaseRead(response(500, { ok: false, error: 'read_failed' }));
    await settle();
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_new' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-global-grants-error': true })).toHaveLength(1);
  });
});

describe('MemberAccessSection global failure recovery', () => {
  const members: GroupMemberDisplay[] = [
    { openId: 'ou_first', name: 'First', memberType: 'user' },
    { openId: 'ou_fail', name: 'Fail', memberType: 'user' },
  ];
  const bots: GroupMemberBot[] = [{ larkAppId: 'cli_a', botName: 'Bot', inChat: true }];
  const chat: GroupChat = { chatId: 'oc_test', memberBots: bots };

  function installFetch(options: {
    persisted: Set<string>;
    posts: string[][];
    failPost: boolean;
    globalRead: () => 'ok' | 'error' | 'unsupported' | 'malformed';
  }) {
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (target.endsWith('/members-display')) return response(200, { members });
      if (target.endsWith('/blocked-users')) return response(200, { ok: true, raw: [], resolved: [] });
      if (target.endsWith('/grants/chat')) return response(200, {
        ok: true,
        subjects: body.subjectOpenIds.map((subjectOpenId: string) => ({ subjectOpenId, chatGrantActive: false })),
      });
      if (target.endsWith('/grants/global') && method === 'GET') {
        const read = options.globalRead();
        if (read === 'error') return response(500, { ok: false, error: 'temporary_failure' });
        if (read === 'unsupported') return response(404, { error: 'not_found', path: '/api/grants/global' });
        if (read === 'malformed') return response(200, { ok: true, items: [null] });
        return response(200, { ok: true, items: [...options.persisted].map(openId => ({ openId })) });
      }
      if (target.endsWith('/grants/global')) {
        options.posts.push(body.subjectOpenIds);
        if (options.failPost && options.posts.length === 1) {
          options.persisted.add('ou_first');
          return response(500, partialBody);
        }
        for (const id of body.subjectOpenIds) options.persisted.add(id);
        return response(200, { ok: true, subjects: body.subjectOpenIds.map((subjectOpenId: string) => ({
        subjectOpenId, globalGrantActive: true, changed: true, grantsTalk: true, grantsOperate: false,
      })) });
      }
      return response(404, { error: 'not_found' });
    }) as any;
  }

  async function selectBothAndGrant(renderer: TestRenderer.ReactTestRenderer): Promise<void> {
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'scope-select' }).props.onChange({ currentTarget: { value: 'global' } });
    });
    for (const id of ['ou_first', 'ou_fail']) {
      await act(async () => {
        renderer.root.findAllByProps({ 'data-action': 'member-select' }).find((n: any) => n.props.value === id)!
          .props.onChange({ currentTarget: { checked: true } });
      });
    }
    await act(async () => { renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.onClick(); });
    await settle();
  }

  it('merges partial success, survives refresh failure, and retries only the remaining member', async () => {
    const persisted = new Set<string>();
    const posts: string[][] = [];
    let readMode: 'ok' | 'error' | 'malformed' = 'ok';
    installFetch({ persisted, posts, failPost: true, globalRead: () => readMode });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(MemberAccessSection, { chat, members: bots, tr })); });
    await settle();
    readMode = 'malformed'; // malformed authoritative refresh after the partial write must not clear known rows
    await selectBothAndGrant(renderer);

    expect(posts).toEqual([['ou_first', 'ou_fail']]);
    expect(renderer.root.findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(1);
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_first' }).findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-global-read-error': 'error' })).toHaveLength(1);
    let selected = renderer.root.findAllByProps({ 'data-action': 'member-select' }).filter((n: any) => n.props.checked).map((n: any) => n.props.value);
    expect(selected).toEqual(['ou_fail']);
    expect(toast).toHaveBeenCalledWith('grantAdmin.grantGlobalPartial', { kind: 'warning' });

    readMode = 'ok';
    await act(async () => {
      renderer.root.findByProps({ 'data-global-read-error': 'error' }).findByType('button').props.onClick();
    });
    await settle();
    expect(renderer.root.findAllByProps({ 'data-global-read-error': 'error' })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_first' }).findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(1);

    await act(async () => { renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.onClick(); });
    await settle();
    expect(posts).toEqual([['ou_first', 'ou_fail'], ['ou_fail']]);
    selected = renderer.root.findAllByProps({ 'data-action': 'member-select' }).filter((n: any) => n.props.checked).map((n: any) => n.props.value);
    expect(selected).toEqual([]);
  });

  it('releases busy and reports partial success while the post-write read is still pending', async () => {
    let postDone = false;
    let releaseRead!: (value: Response) => void;
    const pendingRead = new Promise<Response>(resolve => { releaseRead = resolve; });
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (target.endsWith('/members-display')) return response(200, { members });
      if (target.endsWith('/blocked-users')) return response(200, { ok: true, raw: [], resolved: [] });
      if (target.endsWith('/grants/chat')) return response(200, {
        ok: true,
        subjects: body.subjectOpenIds.map((subjectOpenId: string) => ({ subjectOpenId, chatGrantActive: false })),
      });
      if (target.endsWith('/grants/global') && method === 'GET') {
        return postDone ? pendingRead : response(200, { ok: true, items: [] });
      }
      if (target.endsWith('/grants/global')) {
        postDone = true;
        return response(500, partialBody);
      }
      return response(404, { error: 'not_found' });
    }) as any;
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(MemberAccessSection, { chat, members: bots, tr })); });
    await settle();
    await selectBothAndGrant(renderer);

    expect(toast).toHaveBeenCalledWith('grantAdmin.grantGlobalPartial', { kind: 'warning' });
    expect(renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.disabled).toBe(false);
    expect(renderer.root.findByProps({ 'data-action': 'bot-switch' }).props.disabled).toBe(false);
    const selected = renderer.root.findAllByProps({ 'data-action': 'member-select' }).filter((n: any) => n.props.checked).map((n: any) => n.props.value);
    expect(selected).toEqual(['ou_fail']);
    releaseRead(response(200, { ok: true, items: [{ openId: 'ou_first' }] }));
    await settle();
  });

  it('drops Bot A write completion after the roster switches the component to Bot B', async () => {
    let releasePost!: (value: Response) => void;
    const pendingPost = new Promise<Response>(resolve => { releasePost = resolve; });
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (target.endsWith('/members-display')) return response(200, { members });
      if (target.endsWith('/blocked-users')) return response(200, { ok: true, raw: [], resolved: [] });
      if (target.endsWith('/grants/chat')) return response(200, {
        ok: true,
        subjects: body.subjectOpenIds.map((subjectOpenId: string) => ({ subjectOpenId, chatGrantActive: false })),
      });
      if (target.includes('/cli_a/') && target.endsWith('/grants/global') && method === 'POST') {
        await pendingPost;
        return response(200, {
          ok: true,
          subjects: body.subjectOpenIds.map((subjectOpenId: string) => ({ subjectOpenId, globalGrantActive: true, grantsTalk: true })),
        });
      }
      if (target.endsWith('/grants/global')) return response(200, { ok: true, items: [] });
      return response(404, { error: 'not_found' });
    }) as any;
    const botsB: GroupMemberBot[] = [{ larkAppId: 'cli_b', botName: 'Bot B', inChat: true }];
    const chatB: GroupChat = { chatId: 'oc_b', memberBots: botsB };
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(MemberAccessSection, { chat, members: bots, tr })); });
    await settle();
    await selectBothAndGrant(renderer);

    act(() => { renderer.update(React.createElement(MemberAccessSection, { chat: chatB, members: botsB, tr })); });
    await settle();
    expect(renderer.root.findByProps({ 'data-action': 'bot-switch' }).props.value).toBe('cli_b');
    expect(renderer.root.findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(0);

    vi.mocked(toast).mockClear();
    await act(async () => {
      releasePost(response(200, {}));
    });
    await settle();
    expect(renderer.root.findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(0);
    expect(toast).not.toHaveBeenCalledWith('grantAdmin.grantGlobalOk', expect.anything());
    await act(async () => { renderer.unmount(); });
  });

  it('distinguishes transient read errors from an old daemon and retries both explicitly', async () => {
    for (const mode of ['error', 'unsupported'] as const) {
      vi.mocked(toast).mockClear();
      installFetch({ persisted: new Set(), posts: [], failPost: false, globalRead: () => mode });
      let renderer!: TestRenderer.ReactTestRenderer;
      act(() => { renderer = TestRenderer.create(React.createElement(MemberAccessSection, { chat, members: bots, tr })); });
      await settle();
      const alert = renderer.root.findByProps({ 'data-global-read-error': mode });
      expect(textOf(alert)).toContain(mode === 'unsupported' ? 'grantAdmin.globalDaemonTooOld' : 'grantAdmin.globalLoadFailed');
      expect(renderer.root.findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ 'data-action': 'grant-selected' })).toHaveLength(1);
      await act(async () => { renderer.unmount(); });
      await settle();
    }
  });
});
