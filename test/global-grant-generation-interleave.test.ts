import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemberAccessSection } from '../src/dashboard/web/member-access-section.js';
import { toast } from '../src/dashboard/web/toast.js';
import type { GroupChat, GroupMemberBot } from '../src/dashboard/web/groups-api.js';
import type { GroupMemberDisplay } from '../src/dashboard/web/roles.js';

vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const tr = (key: string) => key;
function response(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}
async function settle(times = 14): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}
function textOf(node: any): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return Array.isArray(node?.children) ? node.children.map(textOf).join('') : '';
}
async function clickRetry(renderer: TestRenderer.ReactTestRenderer) {
  await act(async () => {
    renderer.root.findAllByType('button').find((b: any) => textOf(b) === 'grantAdmin.retryLoad')!.props.onClick();
  });
  await settle(2);
}
afterEach(() => { vi.restoreAllMocks(); vi.mocked(toast).mockClear(); });

const members: GroupMemberDisplay[] = [{ openId: 'ou_first', name: 'First', memberType: 'user' }];
const bots: GroupMemberBot[] = [{ larkAppId: 'cli_a', botName: 'Bot', inChat: true }];
const chat: GroupChat = { chatId: 'oc_test', memberBots: bots };

describe('MemberAccessSection stale-write generation (Kimi P2 6496302731)', () => {
  it('P2-2 a global grant inside the retry members window survives the stale retry read', async () => {
    let memberCalls = 0;
    let globalGets = 0;
    let releaseRetryMembers!: (v: Response) => void;
    const retryMembers = new Promise<Response>(resolve => { releaseRetryMembers = resolve; });

    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (target.endsWith('/members-display')) {
        memberCalls++;
        if (memberCalls === 2) return await retryMembers;
        return response(200, { members });
      }
      if (target.endsWith('/blocked-users')) return response(200, { ok: true, raw: [], resolved: [] });
      if (target.endsWith('/grants/chat')) return response(200, { ok: true, subjects: [] });
      if (target.endsWith('/grants/global') && method === 'GET') {
        globalGets++;
        if (globalGets === 1) return response(500, { ok: false, error: 'down' });
        return response(200, { ok: true, items: [] }); // stale pre-grant snapshot
      }
      if (target.endsWith('/grants/global') && method === 'POST') {
        return response(200, { ok: true, subjects: body.subjectOpenIds.map((id: string) => ({
          subjectOpenId: id, globalGrantActive: true, grantsTalk: true,
        })) });
      }
      return response(404, { error: 'not_found' });
    }) as any;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(MemberAccessSection, { chat, members: bots, tr })); });
    await settle();
    expect(renderer.root.findAllByProps({ 'data-global-read-error': 'error' })).toHaveLength(1);

    await clickRetry(renderer);

    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'scope-select' }).props.onChange({ currentTarget: { value: 'global' } });
    });
    await act(async () => {
      renderer.root.findAllByProps({ 'data-action': 'member-select' })
        .find((n: any) => n.props.value === 'ou_first')!.props.onChange({ currentTarget: { checked: true } });
    });
    await act(async () => { renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.onClick(); });
    await settle(6);
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_first' })
      .findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(1);

    await act(async () => { releaseRetryMembers(response(200, { members })); });
    await settle(14);

    expect(renderer.root.findByProps({ 'data-member-row': 'ou_first' })
      .findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(1);
    await act(async () => { renderer.unmount(); });
  });

  it('P2-3 a chat grant during retry is not overwritten by the stale readback', async () => {
    let memberCalls = 0;
    let globalGets = 0;
    let releaseRetryMembers!: (v: Response) => void;
    const retryMembers = new Promise<Response>(resolve => { releaseRetryMembers = resolve; });

    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (target.endsWith('/members-display')) {
        memberCalls++;
        if (memberCalls === 2) return await retryMembers;
        return response(200, { members });
      }
      if (target.endsWith('/blocked-users')) return response(200, { ok: true, raw: [], resolved: [] });
      if (target.endsWith('/grants/global') && method === 'GET') {
        globalGets++;
        if (globalGets === 1) return response(500, { ok: false, error: 'down' });
        return response(200, { ok: true, items: [] });
      }
      if (target.endsWith('/grants/chat') && method === 'POST' && body?.operation === 'grant') {
        return response(200, { ok: true, subjects: body.subjectOpenIds.map((id: string) => ({ subjectOpenId: id, chatGrantActive: true })) });
      }
      // Retry readback (operation=readback) is a stale pre-grant snapshot.
      if (target.endsWith('/grants/chat')) return response(200, { ok: true, subjects: [] });
      return response(404, { error: 'not_found' });
    }) as any;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(MemberAccessSection, { chat, members: bots, tr })); });
    await settle();
    expect(renderer.root.findAllByProps({ 'data-global-read-error': 'error' })).toHaveLength(1);

    await clickRetry(renderer);

    // Default scope is chat. Grant ou_first while the retry load is parked.
    await act(async () => {
      renderer.root.findAllByProps({ 'data-action': 'member-select' })
        .find((n: any) => n.props.value === 'ou_first')!.props.onChange({ currentTarget: { checked: true } });
    });
    await act(async () => { renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.onClick(); });
    await settle(6);
    expect(textOf(renderer.root.findByProps({ 'data-member-row': 'ou_first' }))).toContain('grantAdmin.grantedTag');

    await act(async () => { releaseRetryMembers(response(200, { members })); });
    await settle(14);

    expect(textOf(renderer.root.findByProps({ 'data-member-row': 'ou_first' }))).toContain('grantAdmin.grantedTag');
    await act(async () => { renderer.unmount(); });
  });
});
