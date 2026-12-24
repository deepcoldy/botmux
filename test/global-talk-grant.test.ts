import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyGlobalTalkGrantRequest,
  listGlobalTalkGrants,
  MAX_GLOBAL_TALK_GRANT_SUBJECTS,
  type GlobalTalkGrantDeps,
  type GlobalTalkGrantItem,
} from '../src/services/global-talk-grant.js';
import { MemberAccessSection } from '../src/dashboard/web/member-access-section.js';
import { GlobalGrantsEditor } from '../src/dashboard/web/global-grants-editor.js';
import { toast } from '../src/dashboard/web/toast.js';
import type { GroupChat, GroupMemberBot } from '../src/dashboard/web/groups-api.js';
import type { GroupMemberDisplay } from '../src/dashboard/web/roles.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

const tr = (key: string, values?: Record<string, string | number>) => {
  let out = key;
  for (const [k, v] of Object.entries(values ?? {})) out = out.replace(`{${k}}`, String(v));
  return out;
};

function makeGrantFixture() {
  const store = new Map<string, GlobalTalkGrantItem>();
  let now = 1_700_000_000_000;
  const deps: GlobalTalkGrantDeps = {
    now: () => now,
    getOwnerOpenId: () => 'ou_owner',
    getReceiverBotOpenId: () => 'ou_self_bot',
    addGlobalGrant: async (_appId, openId, quota, expiresAt) => {
      const created = !store.has(openId);
      store.set(openId, {
        openId,
        ...(quota !== undefined ? { quota: { limit: quota, used: 0 } } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
      return { ok: true, created };
    },
    removeGlobalGrant: async (_appId, openId) => ({
      ok: true,
      removed: store.delete(openId),
    }),
    listActiveGlobalGrants: (_appId, currentNow) => [...store.values()].filter(
      item => item.expiresAt === undefined || item.expiresAt > currentNow,
    ),
  };
  return {
    deps,
    store,
    advance: (ms: number) => { now += ms; },
  };
}

function jsonResponse(status: number, body: any): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function textOf(node: any): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || !Array.isArray(node.children)) return '';
  return node.children.map((child: any) => textOf(child)).join('');
}

async function settle(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => { await Promise.resolve(); });
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(toast).mockClear();
});

describe('global-talk-grant service', () => {
  it('grants, lists, filters expired entries, reads back, and revokes talk-only global grants', async () => {
    const f = makeGrantFixture();

    const granted = await applyGlobalTalkGrantRequest({
      operation: 'grant',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: ['ou_alice', 'ou_bob', 'ou_alice'],
      quota: 10,
      durationMs: 3_600_000,
    }, f.deps);
    expect(granted).toMatchObject({
      ok: true,
      operation: 'grant',
      permissionSource: 'globalGrant',
      talkOnly: true,
      grantsTalk: true,
      grantsOperate: false,
    });
    if (granted.ok) {
      expect(granted.subjects).toHaveLength(2);
      expect(granted.subjects[0]).toMatchObject({
        subjectOpenId: 'ou_alice',
        globalGrantActive: true,
        changed: true,
        grantsTalk: true,
        grantsOperate: false,
        quota: { limit: 10, used: 0 },
        expiresAt: 1_700_003_600_000,
      });
    }

    const listed = listGlobalTalkGrants('cli_a', f.deps);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.items.map(i => i.openId)).toEqual(['ou_alice', 'ou_bob']);
    }

    // Permanent grant survives expiry of timed grants.
    await applyGlobalTalkGrantRequest({
      operation: 'grant',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: ['ou_carol'],
    }, f.deps);
    f.advance(3_600_001);

    const readback = await applyGlobalTalkGrantRequest({
      operation: 'readback',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: ['ou_alice', 'ou_carol'],
    }, f.deps);
    expect(readback).toMatchObject({ ok: true, grantsTalk: false });
    if (readback.ok) {
      expect(readback.subjects).toEqual([
        { subjectOpenId: 'ou_alice', globalGrantActive: false, changed: false, grantsTalk: false, grantsOperate: false },
        { subjectOpenId: 'ou_carol', globalGrantActive: true, changed: false, grantsTalk: true, grantsOperate: false },
      ]);
    }

    const revoked = await applyGlobalTalkGrantRequest({
      operation: 'revoke',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: ['ou_carol'],
    }, f.deps);
    expect(revoked).toMatchObject({ ok: true, operation: 'revoke', grantsTalk: false, grantsOperate: false });
    const afterRevoke = listGlobalTalkGrants('cli_a', f.deps);
    expect(afterRevoke.ok && afterRevoke.items).toEqual([]);
  });

  it('rejects self grants, invalid open_ids, oversized batches, and unsupported limits', async () => {
    const f = makeGrantFixture();

    const selfRes = await applyGlobalTalkGrantRequest({
      operation: 'grant',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: ['ou_self_bot'],
    }, f.deps);
    expect(selfRes).toMatchObject({
      ok: false,
      status: 400,
      error: 'receiver_cannot_be_subject',
      invalidSubjectOpenIds: ['ou_self_bot'],
    });

    const badId = await applyGlobalTalkGrantRequest({
      operation: 'grant',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: ['not-an-open-id'],
    }, f.deps);
    expect(badId).toMatchObject({ ok: false, status: 400, error: 'invalid_subject_open_ids' });

    const tooMany = await applyGlobalTalkGrantRequest({
      operation: 'grant',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: Array.from({ length: MAX_GLOBAL_TALK_GRANT_SUBJECTS + 1 }, (_, i) => `ou_u${i}`),
    }, f.deps);
    expect(tooMany).toMatchObject({ ok: false, status: 400, error: 'too_many_subjects' });

    const badDuration = await applyGlobalTalkGrantRequest({
      operation: 'grant',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: ['ou_alice'],
      durationMs: 999,
    }, f.deps);
    expect(badDuration).toMatchObject({ ok: false, status: 400, error: 'invalid_duration' });
  });

  it('rejects quota outside [1, MAX_GRANT_QUOTA] and non-integers before writing', async () => {
    const f = makeGrantFixture();
    for (const quota of [0, -1, 1001, 1.5, Number.NaN, '10']) {
      const res = await applyGlobalTalkGrantRequest({
        operation: 'grant',
        receiverLarkAppId: 'cli_a',
        subjectOpenIds: ['ou_alice'],
        quota: quota as unknown as number,
      }, f.deps);
      expect(res.ok, String(quota)).toBe(false);
      if (!res.ok) expect(res.error, String(quota)).toBe('invalid_quota');
    }
    // Every invalid attempt must have short-circuited before the store.
    expect(f.store.size).toBe(0);

    const boundary = await applyGlobalTalkGrantRequest({
      operation: 'grant',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: ['ou_alice'],
      quota: 1000,
    }, f.deps);
    expect(boundary.ok).toBe(true);
    expect(f.store.has('ou_alice')).toBe(true);
  });

  it('requires a resolved owner before creating a new global restriction anchor', async () => {
    const f = makeGrantFixture();
    const res = await applyGlobalTalkGrantRequest({
      operation: 'grant', receiverLarkAppId: 'cli_a', subjectOpenIds: ['ou_alice'],
    }, { ...f.deps, getOwnerOpenId: () => undefined });
    expect(res).toMatchObject({ ok: false, status: 422, error: 'receiver_owner_missing' });
    expect(f.store.size).toBe(0);
  });

  it('returns committed subjects in partial when a later write fails', async () => {
    const f = makeGrantFixture();
    const add = f.deps.addGlobalGrant;
    const res = await applyGlobalTalkGrantRequest({
      operation: 'grant', receiverLarkAppId: 'cli_a', subjectOpenIds: ['ou_alice', 'ou_fail', 'ou_unwritten'], quota: 3,
    }, {
      ...f.deps,
      addGlobalGrant: async (app, id, quota, expiresAt) => id === 'ou_fail'
        ? { ok: false, reason: 'injected_write_failure' }
        : add(app, id, quota, expiresAt),
    });
    expect(res).toMatchObject({
      ok: false,
      error: 'injected_write_failure',
      partial: [{ subjectOpenId: 'ou_alice', globalGrantActive: true, quota: { limit: 3, used: 0 } }],
    });
    expect([...f.store.keys()]).toEqual(['ou_alice']);
  });

  it('converts a thrown later write into a structured partial failure', async () => {
    const f = makeGrantFixture();
    const add = f.deps.addGlobalGrant;
    const res = await applyGlobalTalkGrantRequest({
      operation: 'grant', receiverLarkAppId: 'cli_a', subjectOpenIds: ['ou_alice', 'ou_fail', 'ou_unwritten'], quota: 3,
    }, {
      ...f.deps,
      addGlobalGrant: async (app, id, quota, expiresAt) => {
        if (id === 'ou_fail') throw new Error('EISDIR injected by test');
        return add(app, id, quota, expiresAt);
      },
    });
    expect(res).toMatchObject({
      ok: false,
      status: 500,
      error: 'grant_write_failed',
      partial: [{ subjectOpenId: 'ou_alice', globalGrantActive: true }],
    });
    expect([...f.store.keys()]).toEqual(['ou_alice']);
  });
});

describe('MemberAccessSection global talk grant workflow', () => {
  const MEMBERS: GroupMemberDisplay[] = [
    { openId: 'ou_u1', name: 'Alice', memberType: 'user' },
    { openId: 'ou_u2', name: 'Bob', memberType: 'user' },
  ];
  const IN_CHAT: GroupMemberBot[] = [
    { larkAppId: 'cli_a', botName: 'Bot A', inChat: true },
  ];
  const CHAT: GroupChat = { chatId: 'oc_test', memberBots: IN_CHAT };

  it('loads global grants, grants selected members globally across all chats, and supports one-click global revoke', async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    const activeGlobal = new Set<string>(['ou_u1']);

    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url: target, method, body });

      if (target.endsWith('/members-display')) return jsonResponse(200, { members: MEMBERS });
      if (target.endsWith('/blocked-users')) return jsonResponse(200, { ok: true, raw: [], resolved: [] });
      if (target.endsWith('/grants/chat')) {
        return jsonResponse(200, {
          ok: true,
          subjects: body.subjectOpenIds.map((id: string) => ({
            subjectOpenId: id,
            chatGrantActive: false,
            changed: false,
            grantsTalk: false,
            grantsOperate: false,
          })),
        });
      }
      if (target.endsWith('/grants/global') && method === 'GET') {
        return jsonResponse(200, {
          ok: true,
          items: [...activeGlobal].map(openId => ({ openId })),
        });
      }
      if (target.endsWith('/grants/global') && method === 'POST') {
        if (body.operation === 'grant') {
          for (const id of body.subjectOpenIds) activeGlobal.add(id);
          return jsonResponse(200, {
            ok: true,
            operation: 'grant',
            subjects: body.subjectOpenIds.map((subjectOpenId: string) => ({
              subjectOpenId,
              globalGrantActive: true,
              changed: true,
              grantsTalk: true,
              grantsOperate: false,
            })),
          });
        }
        if (body.operation === 'revoke') {
          for (const id of body.subjectOpenIds) activeGlobal.delete(id);
          return jsonResponse(200, {
            ok: true,
            operation: 'revoke',
            subjects: body.subjectOpenIds.map((subjectOpenId: string) => ({
              subjectOpenId,
              globalGrantActive: false,
              changed: true,
              grantsTalk: false,
              grantsOperate: false,
            })),
          });
        }
      }
      return jsonResponse(404, { ok: false, error: 'unexpected' });
    }) as any;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(MemberAccessSection, {
        chat: CHAT,
        members: IN_CHAT,
        tr,
      }));
    });
    await settle();

    // Alice already has a global grant badge and revoke button.
    const aliceRow = renderer.root.findByProps({ 'data-member-row': 'ou_u1' });
    expect(textOf(aliceRow)).toContain('grantAdmin.globalGrantedTag');
    expect(aliceRow.findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(1);

    // Switch scope to global and grant Bob.
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'scope-select' })
        .props.onChange({ currentTarget: { value: 'global' } });
    });
    await act(async () => {
      renderer.root.findAllByProps({ 'data-action': 'member-select' })
        .find((c: any) => c.props.value === 'ou_u2')!
        .props.onChange({ currentTarget: { checked: true } });
    });
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.onClick();
    });
    await settle();

    const globalGrantCall = calls.find(c => c.url.endsWith('/grants/global') && c.body?.operation === 'grant');
    expect(globalGrantCall?.body).toMatchObject({
      operation: 'grant',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: ['ou_u2'],
      quota: '3',
      durationMs: '3600000',
    });
    expect(toast).toHaveBeenCalledWith('grantAdmin.grantGlobalOk', expect.objectContaining({ kind: 'success' }));

    // Bob now shows global granted badge and can be revoked inline.
    const bobRow = renderer.root.findByProps({ 'data-member-row': 'ou_u2' });
    expect(textOf(bobRow)).toContain('grantAdmin.globalGrantedTag');
    await act(async () => {
      bobRow.findByProps({ 'data-action': 'row-revoke-global' }).props.onClick();
    });
    await settle();

    const globalRevokeCall = calls.find(c => c.url.endsWith('/grants/global') && c.body?.operation === 'revoke');
    expect(globalRevokeCall?.body).toEqual({
      operation: 'revoke',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: ['ou_u2'],
    });
    expect(toast).toHaveBeenCalledWith('grantAdmin.revokeGlobalOk', expect.objectContaining({ kind: 'success' }));
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u2' }).findAllByProps({ 'data-action': 'row-revoke-global' }))
      .toHaveLength(0);
  });

  it('P2-4 member drawer shows a retryable global-load error instead of hiding grants as empty', async () => {
    let globalGets = 0;
    globalThis.fetch = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.endsWith('/members-display')) return jsonResponse(200, { members: MEMBERS });
      if (target.endsWith('/blocked-users')) return jsonResponse(200, { ok: true, raw: [], resolved: [] });
      if (target.endsWith('/grants/chat')) return jsonResponse(200, { ok: true, subjects: [] });
      if (target.endsWith('/grants/global')) {
        globalGets += 1;
        if (globalGets === 1) return jsonResponse(500, { ok: false, error: 'storage_down' });
        return jsonResponse(200, { ok: true, items: [{ openId: 'ou_u1' }] });
      }
      return jsonResponse(404, { ok: false });
    }) as any;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(MemberAccessSection, { chat: CHAT, members: IN_CHAT, tr }));
    });
    await settle();

    expect(renderer.root.findAllByProps({ 'data-global-read-error': 'error' })).toHaveLength(1);
    // 故障时不把已有/未知全局授权伪装成空：重试入口存在。
    expect(renderer.root.findAllByProps({ 'data-global-read-error': 'error' })).toHaveLength(1);

    await act(async () => {
      renderer.root.findByProps({ 'data-global-read-error': 'error' }).findByType('button').props.onClick();
    });
    await settle();
    expect(renderer.root.findAllByProps({ 'data-global-read-error': 'error' })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u1' }).findAllByProps({ 'data-action': 'row-revoke-global' }))
      .toHaveLength(1);
  });

  it('P2-3 member drawer applies partial successes and keeps failed subjects selected', async () => {
    const globalItems: GlobalTalkGrantItem[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (target.endsWith('/members-display')) return jsonResponse(200, { members: MEMBERS });
      if (target.endsWith('/blocked-users')) return jsonResponse(200, { ok: true, raw: [], resolved: [] });
      if (target.endsWith('/grants/chat')) return jsonResponse(200, { ok: true, subjects: [] });
      if (target.endsWith('/grants/global') && method === 'GET') return jsonResponse(200, { ok: true, items: globalItems });
      if (target.endsWith('/grants/global') && method === 'POST' && body.operation === 'grant') {
        globalItems.push({ openId: 'ou_u1' });
        return jsonResponse(500, { ok: false, error: 'partial', partial: [{ subjectOpenId: 'ou_u1', globalGrantActive: true, grantsTalk: true }] });
      }
      return jsonResponse(404, { ok: false });
    }) as any;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(MemberAccessSection, { chat: CHAT, members: IN_CHAT, tr }));
    });
    await settle();

    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'scope-select' }).props.onChange({ currentTarget: { value: 'global' } });
    });
    for (const id of ['ou_u1', 'ou_u2']) {
      await act(async () => {
        renderer.root.findAllByProps({ 'data-action': 'member-select' })
          .find((c: any) => c.props.value === id)!
          .props.onChange({ currentTarget: { checked: true } });
      });
    }
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.onClick();
    });
    await settle();

    expect(toast).toHaveBeenCalledWith('grantAdmin.grantGlobalPartial', expect.objectContaining({ kind: 'warning' }));
    // 成功的 ou_u1 出现全局撤销按钮；失败的 ou_u2 仍保持勾选。
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u1' }).findAllByProps({ 'data-action': 'row-revoke-global' }))
      .toHaveLength(1);
    const bobCheckbox = renderer.root.findAllByProps({ 'data-action': 'member-select' })
      .find((c: any) => c.props.value === 'ou_u2');
    expect(bobCheckbox.props.checked).toBe(true);
  });

  it('P2 slow global retry from Bot A cannot write back after switching to Bot B', async () => {
    let resolveA: (value: unknown) => void = () => {};
    const aPending = new Promise<unknown>(resolve => { resolveA = resolve; });
    let aGlobalCalls = 0;

    globalThis.fetch = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes('/members-display')) return jsonResponse(200, { members: MEMBERS });
      if (target.includes('/blocked-users')) return jsonResponse(200, { ok: true, raw: [], resolved: [] });
      if (target.includes('/grants/chat')) return jsonResponse(200, { ok: true, subjects: [] });
      if (target.includes('/grants/global')) {
        if (target.includes('/cli_b/')) return jsonResponse(200, { ok: true, items: [] });
        aGlobalCalls += 1;
        if (aGlobalCalls === 1) return jsonResponse(500, { ok: false, error: 'down' });
        // 重试响应保持 pending，直到测试切换 Bot 后才放行。
        await aPending;
        return jsonResponse(200, { ok: true, items: [{ openId: 'ou_u1' }] });
      }
      return jsonResponse(404, { ok: false });
    }) as any;

    const chatA: GroupChat = { chatId: 'oc_a', memberBots: [{ larkAppId: 'cli_a', botName: 'A', inChat: true }] };
    const botsA: GroupMemberBot[] = [{ larkAppId: 'cli_a', botName: 'A', inChat: true }];
    const chatB: GroupChat = { chatId: 'oc_b', memberBots: [{ larkAppId: 'cli_b', botName: 'B', inChat: true }] };
    const botsB: GroupMemberBot[] = [{ larkAppId: 'cli_b', botName: 'B', inChat: true }];

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(MemberAccessSection, { chat: chatA, members: botsA, tr }));
    });
    await settle();
    expect(renderer.root.findAllByProps({ 'data-global-read-error': 'error' })).toHaveLength(1);

    // 发起 A 的慢重试。
    await act(async () => {
      renderer.root.findByProps({ 'data-global-read-error': 'error' }).findByType('button').props.onClick();
    });
    await settle(3);

    // 切换到 Bot B 并等其加载完成。
    act(() => {
      renderer.update(React.createElement(MemberAccessSection, { chat: chatB, members: botsB, tr }));
    });
    await settle(8);
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u1' })
      .findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(0);

    // A 的慢响应此时才返回；必须被代际防护丢弃，不能把 A 的 open_id 写到 B。
    await act(async () => { resolveA(null); });
    await settle(10);
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u1' })
      .findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(0);
  });

  it('旧的初始 global GET 不得覆盖 grant 成功写入的徽章', async () => {
    let resolveInitialGet: (v: unknown) => void = () => {};
    const initialGet = new Promise<unknown>(resolve => { resolveInitialGet = resolve; });

    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (target.endsWith('/members-display')) return jsonResponse(200, { members: MEMBERS });
      if (target.endsWith('/blocked-users')) return jsonResponse(200, { ok: true, raw: [], resolved: [] });
      if (target.endsWith('/grants/chat')) return jsonResponse(200, { ok: true, subjects: [] });
      if (target.endsWith('/grants/global') && method === 'GET') {
        // 初始读保持 pending，稍后才返回授权前空快照。
        await initialGet;
        return jsonResponse(200, { ok: true, items: [] });
      }
      if (target.endsWith('/grants/global') && method === 'POST' && body.operation === 'grant') {
        return jsonResponse(200, { ok: true, subjects: [{ subjectOpenId: 'ou_u1', globalGrantActive: true, grantsTalk: true }] });
      }
      return jsonResponse(404, { ok: false });
    }) as any;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(MemberAccessSection, { chat: CHAT, members: IN_CHAT, tr }));
    });
    await settle(8);

    // 成员已可操作（global 初始读仍 pending）。切全局范围并授权 ou_u1。
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'scope-select' }).props.onChange({ currentTarget: { value: 'global' } });
    });
    await act(async () => {
      renderer.root.findAllByProps({ 'data-action': 'member-select' })
        .find((c: any) => c.props.value === 'ou_u1')!
        .props.onChange({ currentTarget: { checked: true } });
    });
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.onClick();
    });
    await settle(6);
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u1' })
      .findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(1);

    // 旧的空快照 GET 现在才返回：不得覆盖已成功的写入。
    await act(async () => { resolveInitialGet(null); });
    await settle(10);
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u1' })
      .findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(1);
  });

  it('A 的 grant POST pending 时切到 B，partial 响应不得落地或触发 A 刷新', async () => {
    let resolveAPost: (v: unknown) => void = () => {};
    const aPost = new Promise<unknown>(resolve => { resolveAPost = resolve; });
    const cliAGlobalGets: string[] = [];

    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (target.endsWith('/members-display')) return jsonResponse(200, { members: MEMBERS });
      if (target.endsWith('/blocked-users')) return jsonResponse(200, { ok: true, raw: [], resolved: [] });
      if (target.endsWith('/grants/chat')) return jsonResponse(200, { ok: true, subjects: [] });
      if (target.includes('/grants/global')) {
        if (method === 'GET') {
          if (target.includes('/cli_a/')) cliAGlobalGets.push(target);
          return jsonResponse(200, { ok: true, items: [] });
        }
        if (method === 'POST' && target.includes('/cli_a/') && body.operation === 'grant') {
          await aPost;
          // partial：第一主体已落库，但响应在切 Bot 后才放行。
          return jsonResponse(500, { ok: false, partial: [{ subjectOpenId: 'ou_u1', globalGrantActive: true, grantsTalk: true }] });
        }
        return jsonResponse(200, { ok: true, items: [] });
      }
      return jsonResponse(404, { ok: false });
    }) as any;

    const chatA: GroupChat = { chatId: 'oc_a', memberBots: [{ larkAppId: 'cli_a', botName: 'A', inChat: true }] };
    const botsA: GroupMemberBot[] = [{ larkAppId: 'cli_a', botName: 'A', inChat: true }];
    const chatB: GroupChat = { chatId: 'oc_b', memberBots: [{ larkAppId: 'cli_b', botName: 'B', inChat: true }] };
    const botsB: GroupMemberBot[] = [{ larkAppId: 'cli_b', botName: 'B', inChat: true }];

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(MemberAccessSection, { chat: chatA, members: botsA, tr }));
    });
    await settle(8);
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'scope-select' }).props.onChange({ currentTarget: { value: 'global' } });
    });
    await act(async () => {
      renderer.root.findAllByProps({ 'data-action': 'member-select' })
        .find((c: any) => c.props.value === 'ou_u1')!
        .props.onChange({ currentTarget: { checked: true } });
    });
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.onClick();
    });
    await settle(3);
    const getsBeforeSwitch = cliAGlobalGets.length;

    // 父级切到 B。
    act(() => {
      renderer.update(React.createElement(MemberAccessSection, { chat: chatB, members: botsB, tr }));
    });
    await settle(8);

    // 放行 A 的 partial 写响应。
    await act(async () => { resolveAPost(null); });
    await settle(10);

    // B 不得出现 A 的 ou_u1 徽章；partial 不得在 cleanup 后启动新的 A GET。
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u1' })
      .findAllByProps({ 'data-action': 'row-revoke-global' })).toHaveLength(0);
    expect(cliAGlobalGets.length).toBe(getsBeforeSwitch);
  });
});

describe('GlobalGrantsEditor (Bot Defaults Security tab)', () => {
  it('lazy-loads on expand, validates ou_ input, adds global grants, and revokes entries', async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    let items: GlobalTalkGrantItem[] = [{ openId: 'ou_existing', quota: { limit: 10, used: 2 } }];

    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url: target, method, body });

      if (target.endsWith('/grants/global') && method === 'GET') {
        return jsonResponse(200, { ok: true, items });
      }
      if (target.endsWith('/grants/global') && method === 'POST') {
        if (body.operation === 'grant') {
          for (const openId of body.subjectOpenIds) {
            if (!items.some(i => i.openId === openId)) items = [...items, { openId }];
          }
          return jsonResponse(200, { ok: true, operation: 'grant', subjects: [] });
        }
        if (body.operation === 'revoke') {
          items = items.filter(i => !body.subjectOpenIds.includes(i.openId));
          return jsonResponse(200, { ok: true, operation: 'revoke', subjects: [] });
        }
      }
      return jsonResponse(404, { ok: false, error: 'unexpected' });
    }) as any;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(GlobalGrantsEditor, {
        larkAppId: 'cli_a',
        tr,
      }));
    });
    // No network request while collapsed.
    expect(calls).toHaveLength(0);

    // Expand details to trigger GET /grants/global.
    await act(async () => {
      renderer.root.findByProps({ 'data-global-grants-toggle': true })
        .props.onToggle({ currentTarget: { open: true } });
    });
    await settle();

    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_existing' })).toHaveLength(1);

    // Rejects invalid open_id without calling backend.
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'global-grant-input' })
        .props.onChange({ currentTarget: { value: 'invalid_id' } });
    });
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'grant-global-submit' }).props.onClick();
    });
    expect(toast).toHaveBeenCalledWith('globalGrants.invalidOpenIds', expect.objectContaining({ kind: 'warning' }));
    expect(calls.filter(c => c.method === 'POST')).toHaveLength(0);

    // Adds valid global grant with default unlimited + permanent.
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'global-grant-input' })
        .props.onChange({ currentTarget: { value: 'ou_new_user' } });
    });
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'grant-global-submit' }).props.onClick();
    });
    await settle();

    const postGrant = calls.find(c => c.method === 'POST' && c.body?.operation === 'grant');
    expect(postGrant?.body).toEqual({
      operation: 'grant',
      receiverLarkAppId: 'cli_a',
      subjectOpenIds: ['ou_new_user'],
      quota: 'unlimited',
      durationMs: 'permanent',
    });
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_new_user' })).toHaveLength(1);

    // Revokes entry.
    const row = renderer.root.findByProps({ 'data-global-grant-entry': 'ou_new_user' });
    await act(async () => {
      row.findByProps({ 'data-action': 'revoke-global-entry' }).props.onClick();
    });
    await settle();

    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_new_user' })).toHaveLength(0);
    expect(toast).toHaveBeenCalledWith('grantAdmin.revokeGlobalOk', expect.objectContaining({ kind: 'success' }));
  });

  it('P2-4 shows a retryable error state when GET fails instead of pretending the list is empty', async () => {
    let getCalls = 0;
    globalThis.fetch = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.endsWith('/grants/global') ) {
        getCalls += 1;
        if (getCalls === 1) return jsonResponse(500, { ok: false, error: 'storage_down' });
        return jsonResponse(200, { ok: true, items: [{ openId: 'ou_recovered' }] });
      }
      return jsonResponse(404, { ok: false });
    }) as any;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(GlobalGrantsEditor, { larkAppId: 'cli_a', tr })); });
    await act(async () => {
      renderer.root.findByProps({ 'data-global-grants-toggle': true })
        .props.onToggle({ currentTarget: { open: true } });
    });
    await settle();

    // 首次 500：展示错误+重试，而不是「暂无授权」空名单。
    expect(renderer.root.findAllByProps({ 'data-global-grants-error': true })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ className: 'empty' })).toHaveLength(0);

    await act(async () => {
      renderer.root.findByProps({ 'data-global-grants-error': true }).findByType('button').props.onClick();
    });
    await settle();
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_recovered' })).toHaveLength(1);
  });

  it('P2-3 surfaces partial success and refreshes authoritative entries', async () => {
    let items: GlobalTalkGrantItem[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (target.endsWith('/grants/global') && method === 'GET') {
        return jsonResponse(200, { ok: true, items });
      }
      if (target.endsWith('/grants/global') && method === 'POST' && body.operation === 'grant') {
        // 第一主体已落库，第二主体失败：服务返回 partial。
        items = [{ openId: 'ou_ok' }];
        return jsonResponse(500, { ok: false, error: 'partial', partial: [{ subjectOpenId: 'ou_ok', globalGrantActive: true, grantsTalk: true }] });
      }
      return jsonResponse(404, { ok: false });
    }) as any;

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(GlobalGrantsEditor, { larkAppId: 'cli_a', tr })); });
    await act(async () => {
      renderer.root.findByProps({ 'data-global-grants-toggle': true })
        .props.onToggle({ currentTarget: { open: true } });
    });
    await settle();
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'global-grant-input' })
        .props.onChange({ currentTarget: { value: 'ou_ok, ou_bad' } });
    });
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'grant-global-submit' }).props.onClick();
    });
    await settle();

    expect(toast).toHaveBeenCalledWith('grantAdmin.grantGlobalPartial', expect.objectContaining({ kind: 'warning' }));
    expect(renderer.root.findAllByProps({ 'data-global-grant-entry': 'ou_ok' })).toHaveLength(1);
  });
});
