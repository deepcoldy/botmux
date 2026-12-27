import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemberAccessSection } from '../src/dashboard/web/member-access-section.js';
import { toast } from '../src/dashboard/web/toast.js';
import type { GroupChat, GroupMemberBot } from '../src/dashboard/web/groups-api.js';
import type { GroupMemberDisplay } from '../src/dashboard/web/roles.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

const trCalls: Array<{ key: string; values?: Record<string, unknown> }> = [];
const tr = (key: string, values?: Record<string, unknown>) => {
  trCalls.push({ key, values });
  let result = key;
  for (const [name, value] of Object.entries(values ?? {})) result = result.replace(`{${name}}`, String(value));
  return result;
};

type FetchCall = { url: string; method: string; body: any };

type RouterState = {
  membersByApp: Record<string, GroupMemberDisplay[]>;
  blockedByApp: Record<string, { raw: string[]; resolved: string[] }>;
  grantResult: { status: number; body: any };
  calls: FetchCall[];
};

function jsonResponse(status: number, body: any): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function installFetch(state: RouterState): void {
  globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? 'GET';
    let parsedBody: any = null;
    if (init?.body) parsedBody = JSON.parse(String(init.body));
    state.calls.push({ url: target, method, body: parsedBody });

    const appMatch = target.match(/\/api\/(?:groups|bots)\/([^/]+)\//);
    const appId = appMatch?.[1] ?? 'cli_a';

    if (target.endsWith('/members-display') && method === 'GET') {
      return jsonResponse(200, { members: state.membersByApp[appId] ?? [] });
    }
    if (target.endsWith('/blocked-users') && method === 'GET') {
      const blocked = state.blockedByApp[appId] ?? { raw: [], resolved: [] };
      return jsonResponse(200, { ok: true, ...blocked });
    }
    if (target.endsWith('/blocked-users') && method === 'PUT') {
      if (parsedBody.removeOpenIds) {
        // 模拟后端定向解除：按 open_id 从 raw/resolved 中剔除（含别名形态）。
        const removed = new Set<string>(parsedBody.removeOpenIds);
        const current = state.blockedByApp[appId] ?? { raw: [], resolved: [] };
        const next = {
          raw: current.raw.filter((e: string) => !removed.has(e)),
          resolved: (current.resolved ?? []).filter((o: string) => !removed.has(o)),
        };
        state.blockedByApp[appId] = next;
        return jsonResponse(200, { ok: true, ...next });
      }
      state.blockedByApp[appId] = { raw: parsedBody.entries, resolved: parsedBody.entries };
      return jsonResponse(200, { ok: true, raw: parsedBody.entries, resolved: parsedBody.entries });
    }
    if (target.endsWith('/grants/chat') && method === 'POST') {
      if (parsedBody.operation === 'readback') {
        return jsonResponse(200, {
          ok: true,
          subjects: parsedBody.subjectOpenIds.map((openId: string) => ({
            subjectOpenId: openId,
            chatGrantActive: openId === 'ou_u1',
            changed: false,
            grantsTalk: openId === 'ou_u1',
            grantsOperate: false,
          })),
        });
      }
      return jsonResponse(state.grantResult.status, state.grantResult.body);
    }
    if (target.endsWith('/chat-group-grant') && method === 'PUT') {
      return jsonResponse(200, { ok: true, created: true });
    }
    return jsonResponse(404, { ok: false, error: 'unexpected_route' });
  }) as any;
}

const MEMBERS: GroupMemberDisplay[] = [
  { openId: 'ou_u1', name: 'Alice', memberType: 'user' },
  { openId: 'ou_u2', name: 'Bob', memberType: 'user' },
  { openId: 'ou_b1', name: 'Bot X', memberType: 'bot' },
];

const IN_CHAT: GroupMemberBot[] = [
  { larkAppId: 'cli_a', botName: 'Bot A', inChat: true },
  { larkAppId: 'cli_b', botName: 'Bot B', inChat: true },
];

const CHAT: GroupChat = { chatId: 'oc_test', memberBots: IN_CHAT };

async function settle(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

function renderSection(members: GroupMemberBot[] = IN_CHAT): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(React.createElement(MemberAccessSection, {
      chat: CHAT,
      members,
      tr,
    }));
  });
  return renderer;
}

// 内容直接展示、挂载即加载（不再有折叠开关）；等首轮请求落地。
async function open(_renderer: TestRenderer.ReactTestRenderer): Promise<void> {
  await settle();
}

function makeState(overrides?: Partial<RouterState>): RouterState {
  return {
    membersByApp: { cli_a: MEMBERS, cli_b: [{ openId: 'ou_b_ns', name: 'Beta-ns', memberType: 'user' }] },
    blockedByApp: { cli_a: { raw: [], resolved: [] } },
    grantResult: {
      status: 200,
      body: {
        ok: true,
        subjects: [{
          subjectOpenId: 'ou_u2', chatGrantActive: true, changed: true,
          grantsTalk: true, grantsOperate: false,
        }],
      },
    },
    calls: [],
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(toast).mockClear();
  trCalls.length = 0;
});

function selectMember(renderer: TestRenderer.ReactTestRenderer, openId: string): Promise<void> {
  return act(async () => {
    renderer.root.findAllByProps({ 'data-action': 'member-select' })
      .find((c: any) => c.props.value === openId)!
      .props.onChange({ currentTarget: { checked: true } });
  });
}

function selectedIds(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root.findAllByProps({ 'data-action': 'member-select' })
    .filter((c: any) => c.props.checked)
    .map((c: any) => String(c.props.value));
}

async function clickGrant(renderer: TestRenderer.ReactTestRenderer): Promise<void> {
  await act(async () => {
    renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.onClick();
  });
  await settle();
}

describe('MemberAccessSection', () => {
  it('shows the empty state when no bot is in chat and performs no requests', () => {
    const state = makeState();
    installFetch(state);
    const renderer = renderSection([]);
    expect(JSON.stringify(renderer.toJSON())).toContain('grantAdmin.noBot');
    expect(state.calls).toHaveLength(0);
  });

  it('shows the member controls right away — no collapsed block, no repeated section title', async () => {
    const state = makeState();
    installFetch(state);
    const renderer = renderSection();
    await settle();
    expect(renderer.root.findAllByType('details')).toHaveLength(0);
    expect(renderer.root.findAllByType('summary')).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('grantAdmin.sectionTitle');
    expect(renderer.root.findAllByProps({ 'data-member-row': 'ou_u1' })).toHaveLength(1);
    expect(state.calls.some(call => call.url.endsWith('/members-display'))).toBe(true);
  });

  it('defaults to the first in-chat bot, batches readback, and groups users vs bots', async () => {
    const state = makeState();
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    expect(renderer.root.findByProps({ 'data-action': 'bot-switch' }).props.value).toBe('cli_a');
    expect(renderer.root.findAllByProps({ 'data-member-group': 'users' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-member-group': 'bots' })).toHaveLength(1);
    const rows = renderer.root.findAllByProps({ 'data-action': 'member-select' });
    expect(rows.map((r: any) => r.props.value)).toEqual(['ou_u1', 'ou_u2', 'ou_b1']);

    const displayCalls = state.calls.filter(c => c.url.endsWith('/members-display'));
    expect(displayCalls[0]?.url).toContain('/api/groups/cli_a/oc_test/members-display');
    // Readback for 3 members is one <=50 batch.
    const readbacks = state.calls.filter(c => c.body?.operation === 'readback');
    expect(readbacks).toHaveLength(1);
    expect(readbacks[0]?.body.subjectOpenIds).toHaveLength(3);
    // Alice is granted per the readback fixture → granted tag rendered.
    expect(JSON.stringify(renderer.toJSON())).toContain('grantAdmin.grantedTag');
  });

  it('searches across names only within the selected bot namespace', async () => {
    const state = makeState();
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'member-search' })
        .props.onChange({ currentTarget: { value: 'ali' } });
    });
    const rows = renderer.root.findAllByProps({ 'data-action': 'member-select' });
    expect(rows.map((r: any) => r.props.value)).toEqual(['ou_u1']);
  });

  it('grants selected members with quota/duration wire options', async () => {
    const state = makeState();
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    const grantButton = renderer.root.findByProps({ 'data-action': 'grant-selected' });
    expect(grantButton.props.disabled).toBe(true);

    const checkboxes = renderer.root.findAllByProps({ 'data-action': 'member-select' });
    await act(async () => {
      checkboxes.find((c: any) => c.props.value === 'ou_u2')!
        .props.onChange({ currentTarget: { checked: true } });
    });
    expect(renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.disabled).toBe(false);

    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.onClick();
    });
    await settle();

    const grants = state.calls.filter(c => c.body?.operation === 'grant');
    expect(grants).toHaveLength(1);
    expect(grants[0]?.url).toBe('/api/bots/cli_a/grants/chat');
    expect(grants[0]?.method).toBe('POST');
    expect(grants[0]?.body).toMatchObject({
      operation: 'grant',
      receiverLarkAppId: 'cli_a',
      chatId: 'oc_test',
      subjectOpenIds: ['ou_u2'],
      quota: '3',
      durationMs: '3600000',
    });
    expect(toast).toHaveBeenCalledWith('grantAdmin.grantOk', expect.objectContaining({ kind: 'success' }));
  });

  it('intercepts batches over 50 subjects without sending a grant', async () => {
    const many: GroupMemberDisplay[] = Array.from({ length: 51 }, (_, i) => ({
      openId: `ou_p${i}`,
      name: `P${i}`,
      memberType: 'user',
    }));
    const state = makeState({
      membersByApp: { cli_a: many, cli_b: [] },
      grantResult: { status: 500, body: { ok: false, error: 'should_not_reach' } },
    });
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);
    await settle(8);

    for (const checkbox of renderer.root.findAllByProps({ 'data-action': 'member-select' })) {
      await act(async () => {
        (checkbox as any).props.onChange({ currentTarget: { checked: true } });
      });
    }
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.onClick();
    });
    await settle();

    expect(state.calls.filter(c => c.body?.operation === 'grant')).toHaveLength(0);
    expect(toast).toHaveBeenCalledWith('grantAdmin.tooMany', expect.objectContaining({ kind: 'warning' }));
  });

  it('makes each member pill the label of its checkbox, so a click anywhere on the pill selects it', async () => {
    // 群管理抽屉的样式把 .checkbox-row 里的原生复选框隐藏且 pointer-events:none，
    // 只有当整行是该复选框的 <label> 时鼠标点击才能勾选（真实浏览器的点击验证见
    // test/dashboard-member-access-select.e2e.ts）。
    const state = makeState();
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    for (const openId of ['ou_u1', 'ou_u2', 'ou_b1']) {
      const pill = renderer.root.findByProps({ 'data-member-row': openId });
      expect(pill.type).toBe('label');
      const controls = pill.findAll(node => node.type === 'input');
      expect(controls.map(node => node.props['data-action'])).toEqual(['member-select']);
    }
  });

  it('does not offer the viewpoint bot itself as a grant subject', async () => {
    const state = makeState({
      membersByApp: {
        cli_a: [...MEMBERS, { openId: 'ou_self', name: 'Bot A', memberType: 'bot', self: true }],
        cli_b: [],
      },
    });
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    const selfBox = renderer.root.findAllByProps({ 'data-action': 'member-select' })
      .find((c: any) => c.props.value === 'ou_self')!;
    expect(selfBox.props.disabled).toBe(true);
    const rowTags = (openId: string) => renderer.root.findByProps({ 'data-member-row': openId })
      .findAllByType('small').map(node => [node.props.children].flat().join('')).join(' ');
    expect(rowTags('ou_self')).toContain('grantAdmin.selfTag');
    expect(rowTags('ou_b1')).not.toContain('grantAdmin.selfTag');
    // Other bots in the chat stay selectable.
    expect(renderer.root.findAllByProps({ 'data-action': 'member-select' })
      .find((c: any) => c.props.value === 'ou_b1')!.props.disabled).toBe(false);

    // Even a forced change event cannot select it.
    await selectMember(renderer, 'ou_self');
    expect(selectedIds(renderer)).toEqual([]);
    expect(renderer.root.findByProps({ 'data-action': 'grant-selected' }).props.disabled).toBe(true);
  });

  it('names the members that left, sends nothing else, and unselects only them', async () => {
    const state = makeState({
      grantResult: {
        status: 409,
        body: { ok: false, error: 'subject_not_current_chat_member', invalidSubjectOpenIds: ['ou_u2'] },
      },
    });
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    await selectMember(renderer, 'ou_u1');
    await selectMember(renderer, 'ou_u2');
    await clickGrant(renderer);

    expect(state.calls.filter(c => c.body?.operation === 'grant')).toHaveLength(1);
    expect(trCalls).toContainEqual({ key: 'grantAdmin.notInChat', values: { count: 1, names: 'Bob' } });
    expect(toast).toHaveBeenCalledWith('grantAdmin.notInChat', expect.objectContaining({ kind: 'warning' }));
    expect(selectedIds(renderer)).toEqual(['ou_u1']);
  });

  it('explains a receiver_cannot_be_subject rejection instead of a raw error code', async () => {
    // Older daemons do not flag the self row, so the backend is the last line.
    const state = makeState({
      grantResult: {
        status: 400,
        body: { ok: false, error: 'receiver_cannot_be_subject', invalidSubjectOpenIds: ['ou_b1'] },
      },
    });
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    await selectMember(renderer, 'ou_u2');
    await selectMember(renderer, 'ou_b1');
    await clickGrant(renderer);

    expect(toast).toHaveBeenCalledWith('grantAdmin.selfNotGrantable', expect.objectContaining({ kind: 'warning' }));
    expect(toast).not.toHaveBeenCalledWith('grantAdmin.notInChat', expect.anything());
    expect(selectedIds(renderer)).toEqual(['ou_u2']);
  });

  it('reports an unavailable membership lookup as such, not as "not in chat"', async () => {
    const state = makeState({
      grantResult: {
        status: 502,
        body: { ok: false, error: 'live_membership_unavailable', message: 'members/bots down' },
      },
    });
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    await selectMember(renderer, 'ou_u2');
    await clickGrant(renderer);

    expect(toast).toHaveBeenCalledWith('grantAdmin.membershipUnavailable', expect.objectContaining({ kind: 'error' }));
    expect(toast).not.toHaveBeenCalledWith('grantAdmin.notInChat', expect.anything());
    expect(selectedIds(renderer)).toEqual(['ou_u2']);
  });

  it('treats the old daemon code as "left" only for bots; for a person it says the daemon is too old', async () => {
    // 旧 daemon 只查机器人名单：真人必然被判「不在群」，那不是真的离群。
    const legacy = (invalid: string[]) => makeState({
      grantResult: { status: 409, body: { ok: false, error: 'subject_not_current_chat_bot', invalidSubjectOpenIds: invalid } },
    });

    let state = legacy(['ou_b1']);
    installFetch(state);
    let renderer = renderSection();
    await open(renderer);
    await selectMember(renderer, 'ou_b1');
    await clickGrant(renderer);
    expect(toast).toHaveBeenCalledWith('grantAdmin.notInChat', expect.objectContaining({ kind: 'warning' }));
    expect(trCalls).toContainEqual({ key: 'grantAdmin.notInChat', values: { count: 1, names: 'Bot X' } });
    expect(selectedIds(renderer)).toEqual([]);

    // 线上 /members 的真人行没有类型字段，members-display 给的是 'unknown'；
    // 只要被拒的人里有一个不是机器人，就不能说「已离群」。
    vi.mocked(toast).mockClear();
    state = legacy(['ou_u3', 'ou_b1']);
    state.membersByApp.cli_a = [...MEMBERS, { openId: 'ou_u3', name: 'Carol', memberType: 'unknown' }];
    installFetch(state);
    renderer = renderSection();
    await open(renderer);
    await selectMember(renderer, 'ou_u3');
    await selectMember(renderer, 'ou_b1');
    await clickGrant(renderer);
    expect(toast).toHaveBeenCalledWith('grantAdmin.daemonTooOld', expect.objectContaining({ kind: 'warning' }));
    expect(toast).not.toHaveBeenCalledWith('grantAdmin.notInChat', expect.anything());
    expect(selectedIds(renderer)).toEqual(['ou_u3', 'ou_b1']);
  });

  it('reports a chat too large to confirm members as such', async () => {
    const state = makeState({
      grantResult: { status: 422, body: { ok: false, error: 'live_membership_too_large', message: 'too many' } },
    });
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    await selectMember(renderer, 'ou_u2');
    await clickGrant(renderer);

    expect(toast).toHaveBeenCalledWith('grantAdmin.membershipTooLarge', expect.objectContaining({ kind: 'error' }));
    expect(toast).not.toHaveBeenCalledWith('grantAdmin.membershipUnavailable', expect.anything());
  });

  it('blocks and unblocks a row via fresh GET + full PUT of raw entries', async () => {
    const state = makeState();
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    const block = renderer.root.findByProps({ 'data-member-row': 'ou_u2' })
      .findAllByType('button')
      .find(b => b.props['data-action'] === 'row-block');
    await act(async () => { block!.props.onClick(); });
    await settle();

    const blockPuts = state.calls.filter(c => c.url.endsWith('/blocked-users') && c.method === 'PUT');
    expect(blockPuts.at(-1)?.body).toEqual({ entries: ['ou_u2'] });
    expect(toast).toHaveBeenCalledWith('blocked.rowBlockOk', expect.any(Object));
  });

  it('unblocks via the identity-based removeOpenIds route', async () => {
    const state = makeState({
      blockedByApp: { cli_a: { raw: ['ou_u2', 'keep@example.com'], resolved: ['ou_u2'] } },
    });
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    const unblock = renderer.root.findByProps({ 'data-member-row': 'ou_u2' })
      .findAllByType('button')
      .find(b => b.props['data-action'] === 'row-unblock');
    expect(unblock).toBeTruthy();
    await act(async () => { unblock!.props.onClick(); });
    await settle();

    const put = state.calls.filter(c => c.url.endsWith('/blocked-users') && c.method === 'PUT').at(-1);
    // 不再由前端按 ou_ 直值过滤 raw：整条解除交给后端按身份反查。
    expect(put?.body).toEqual({ removeOpenIds: ['ou_u2'] });
    expect(toast).toHaveBeenCalledWith('blocked.rowUnblockOk', expect.any(Object));
  });

  it('unblocks a row whose raw entry was written as an email alias (no ou_ literal exists)', async () => {
    const state = makeState({
      blockedByApp: { cli_a: { raw: ['bob@example.com'], resolved: ['ou_u2'] } },
    });
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    const unblock = renderer.root.findByProps({ 'data-member-row': 'ou_u2' })
      .findAllByType('button')
      .find(b => b.props['data-action'] === 'row-unblock');
    await act(async () => { unblock!.props.onClick(); });
    await settle();

    const put = state.calls.filter(c => c.url.endsWith('/blocked-users') && c.method === 'PUT').at(-1);
    // 旧实现会发 {entries:['bob@example.com']}（过滤不掉，假成功）；现在只发
    // 身份解除请求，由后端反查 email→ou_ 并剔除别名 raw 条目。
    expect(put?.body).toEqual({ removeOpenIds: ['ou_u2'] });
    expect(toast).toHaveBeenCalledWith('blocked.rowUnblockOk', expect.any(Object));
  });

  it('toggles whole-chat grant with no state echo available', async () => {
    const state = makeState();
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'whole-grant' }).props.onClick();
    });
    await settle();
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'whole-revoke' }).props.onClick();
    });
    await settle();

    const calls = state.calls.filter(c => c.url.endsWith('/chat-group-grant'));
    expect(calls.map(c => c.body)).toEqual([
      { chatId: 'oc_test', granted: true },
      { chatId: 'oc_test', granted: false },
    ]);
    expect(toast).toHaveBeenCalledWith('grantAdmin.wholeGrantOk', expect.any(Object));
    expect(toast).toHaveBeenCalledWith('grantAdmin.wholeRevokeOk', expect.any(Object));
  });

  it('reloads every namespace when switching bot viewpoint (never reuses ou_ across apps)', async () => {
    const state = makeState();
    installFetch(state);
    const renderer = renderSection();
    await open(renderer);

    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'bot-switch' })
        .props.onChange({ currentTarget: { value: 'cli_b' } });
    });
    await settle(8);

    const displayCalls = state.calls.filter(c => c.url.endsWith('/members-display'));
    expect(displayCalls.at(-1)?.url).toContain('/api/groups/cli_b/oc_test/members-display');
    const rows = renderer.root.findAllByProps({ 'data-action': 'member-select' });
    expect(rows.map((r: any) => r.props.value)).toEqual(['ou_b_ns']);
  });

  it('displays remaining quota and expiry countdown badges with warning/danger tones and switches locale', async () => {
    const now = Date.now();
    const readbackByMember: Record<string, any> = {
      ou_u1: {
        subjectOpenId: 'ou_u1',
        chatGrantActive: true,
        changed: false,
        grantsTalk: true,
        grantsOperate: false,
        quota: { limit: 10, used: 8 },
        expiresAt: now + 10 * 60_000,
      },
      ou_u2: {
        subjectOpenId: 'ou_u2',
        chatGrantActive: true,
        changed: false,
        grantsTalk: true,
        grantsOperate: false,
        quota: { limit: 3, used: 3 },
        expiresAt: now - 5_000,
      },
      ou_b1: {
        subjectOpenId: 'ou_b1',
        chatGrantActive: false,
        changed: false,
        grantsTalk: false,
        grantsOperate: false,
      },
    };
    const installMetaFetch = () => {
      globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (target.endsWith('/members-display')) return jsonResponse(200, { members: MEMBERS });
        if (target.endsWith('/blocked-users')) return jsonResponse(200, { ok: true, raw: [], resolved: [] });
        if (target.endsWith('/grants/global')) return jsonResponse(200, { ok: true, items: [] });
        if (target.endsWith('/grants/chat') && body?.operation === 'readback') {
          return jsonResponse(200, {
            ok: true,
            subjects: body.subjectOpenIds.map((id: string) => readbackByMember[id]),
          });
        }
        return jsonResponse(404, { ok: false, error: 'unexpected_route' });
      }) as any;
    };

    installMetaFetch();
    const zhTr = (key: string) => (key === 'grantAdmin.grantedTag' ? '已授权' : key);
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(MemberAccessSection, {
        chat: CHAT,
        members: IN_CHAT,
        tr: zhTr,
      }));
    });
    await settle();

    const row1 = renderer.root.findByProps({ 'data-member-row': 'ou_u1' });
    const row1Quota = row1.findByProps({ 'data-grant-quota': true });
    const row1Expiry = row1.findByProps({ 'data-grant-expiry': true });
    expect(row1Quota.props['data-grant-quota-tone']).toBe('warning');
    expect(row1Quota.props.style.color).toBe('var(--warning)');
    expect(row1Quota.props.children).toBe('余 2/10');
    expect(row1Expiry.props['data-grant-expiry-tone']).toBe('warning');
    expect(row1Expiry.props.style.color).toBe('var(--warning)');
    expect(String(row1Expiry.props.children)).toContain('剩 ');
    expect(row1.findByProps({ 'data-action': 'row-revoke-chat' }).props.children).toBe('撤销');

    const row2 = renderer.root.findByProps({ 'data-member-row': 'ou_u2' });
    const row2Quota = row2.findByProps({ 'data-grant-quota': true });
    const row2Expiry = row2.findByProps({ 'data-grant-expiry': true });
    expect(row2Quota.props['data-grant-quota-tone']).toBe('danger');
    expect(row2Quota.props.style.color).toBe('var(--danger)');
    expect(row2Quota.props.children).toBe('额度已尽 (0/3)');
    expect(row2Expiry.props['data-grant-expiry-tone']).toBe('danger');
    expect(row2Expiry.props.style.color).toBe('var(--danger)');
    expect(row2Expiry.props.children).toBe('已过期');

    // Ungranted row shows neither metadata badges nor chat-revoke button.
    const rowBot = renderer.root.findByProps({ 'data-member-row': 'ou_b1' });
    expect(rowBot.findAllByProps({ 'data-grant-quota': true })).toHaveLength(0);
    expect(rowBot.findAllByProps({ 'data-grant-expiry': true })).toHaveLength(0);
    expect(rowBot.findAllByProps({ 'data-action': 'row-revoke-chat' })).toHaveLength(0);

    // Switching translator to English switches badge labels & revoke button copy.
    const enTr = (key: string) => (key === 'grantAdmin.grantedTag' ? 'Granted' : key);
    act(() => {
      renderer.update(React.createElement(MemberAccessSection, {
        chat: CHAT,
        members: IN_CHAT,
        tr: enTr,
      }));
    });
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u1' }).findByProps({ 'data-grant-quota': true }).props.children).toBe('2/10 left');
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u1' }).findByProps({ 'data-action': 'row-revoke-chat' }).props.children).toBe('Revoke');
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u2' }).findByProps({ 'data-grant-quota': true }).props.children).toBe('Quota exhausted (0/3)');
    expect(renderer.root.findByProps({ 'data-member-row': 'ou_u2' }).findByProps({ 'data-grant-expiry': true }).props.children).toBe('Expired');
    await act(async () => { renderer.unmount(); });
  });

  it('revokes a single row chat grant with loading state, clears badges on success, and keeps state on failure', async () => {
    const calls: FetchCall[] = [];
    let releaseRevoke!: (res: Response) => void;
    let revokeAttempt = 0;
    const active = new Set(['ou_u1']);
    const expiresAt = Date.now() + 2 * 3_600_000;

    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url: target, method, body });
      if (target.endsWith('/members-display')) return jsonResponse(200, { members: MEMBERS });
      if (target.endsWith('/blocked-users')) return jsonResponse(200, { ok: true, raw: [], resolved: [] });
      if (target.endsWith('/grants/global')) return jsonResponse(200, { ok: true, items: [] });
      if (target.endsWith('/grants/chat') && body?.operation === 'readback') {
        return jsonResponse(200, {
          ok: true,
          subjects: body.subjectOpenIds.map((openId: string) => ({
            subjectOpenId: openId,
            chatGrantActive: active.has(openId),
            changed: false,
            grantsTalk: active.has(openId),
            grantsOperate: false,
            ...(active.has(openId) ? { quota: { limit: 5, used: 1 }, expiresAt } : {}),
          })),
        });
      }
      if (target.endsWith('/grants/chat') && body?.operation === 'revoke') {
        revokeAttempt += 1;
        return await new Promise<Response>(resolve => { releaseRevoke = resolve; });
      }
      return jsonResponse(404, { ok: false, error: 'unexpected_route' });
    }) as any;

    const renderer = renderSection();
    await open(renderer);

    const row = () => renderer.root.findByProps({ 'data-member-row': 'ou_u1' });
    expect(row().findByProps({ 'data-grant-quota': true }).props.children).toBe('余 4/5');
    const revokeBtn = () => row().findByProps({ 'data-action': 'row-revoke-chat' });
    expect(revokeBtn().props.children).toBe('撤销');

    // Attempt 1: API error keeps the grant active and shows an error toast.
    await act(async () => { revokeBtn().props.onClick(); });
    expect(revokeBtn().props.disabled).toBe(true);
    expect(revokeBtn().props['aria-busy']).toBe(true);
    expect(revokeBtn().props.children).toBe('撤销中…');

    await act(async () => {
      releaseRevoke(jsonResponse(500, { ok: false, error: 'grant_write_failed', message: 'disk busy' }));
    });
    await settle();

    expect(revokeAttempt).toBe(1);
    expect(toast).toHaveBeenCalledWith('撤销本群授权失败: disk busy', expect.objectContaining({ kind: 'error' }));
    expect(row().findAllByProps({ 'data-action': 'row-revoke-chat' })).toHaveLength(1);
    expect(revokeBtn().props.disabled).toBe(false);
    expect(revokeBtn().props.children).toBe('撤销');

    // Attempt 2: success removes the chat grant badges and revoke button.
    vi.mocked(toast).mockClear();
    await act(async () => { revokeBtn().props.onClick(); });
    expect(revokeBtn().props.children).toBe('撤销中…');

    active.delete('ou_u1');
    await act(async () => {
      releaseRevoke(jsonResponse(200, {
        ok: true,
        operation: 'revoke',
        subjects: [{ subjectOpenId: 'ou_u1', chatGrantActive: false, changed: true, grantsTalk: false, grantsOperate: false }],
      }));
    });
    await settle();

    const revokeCalls = calls.filter(c => c.body?.operation === 'revoke');
    expect(revokeCalls).toHaveLength(2);
    expect(revokeCalls[1]).toMatchObject({
      url: '/api/bots/cli_a/grants/chat',
      method: 'POST',
      body: {
        operation: 'revoke',
        receiverLarkAppId: 'cli_a',
        chatId: 'oc_test',
        subjectOpenIds: ['ou_u1'],
      },
    });
    expect(toast).toHaveBeenCalledWith('✓ 已撤销本群对话授权', expect.objectContaining({ kind: 'success' }));
    expect(row().findAllByProps({ 'data-action': 'row-revoke-chat' })).toHaveLength(0);
    expect(row().findAllByProps({ 'data-grant-quota': true })).toHaveLength(0);
    expect(row().findAllByProps({ 'data-grant-expiry': true })).toHaveLength(0);
    await act(async () => { renderer.unmount(); });
  });
});
