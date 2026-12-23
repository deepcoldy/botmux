import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectGroupModeSection } from '../src/dashboard/web/groups-page.js';
import type { GroupChat, GroupsSnapshot } from '../src/dashboard/web/groups-api.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const tr = (key: string, values?: Record<string, unknown>) => {
  let result = key;
  for (const [name, value] of Object.entries(values ?? {})) result = result.replace(`{${name}}`, String(value));
  return result;
};

const members: GroupChat['memberBots'] = [
  { larkAppId: 'cli_coordinator', botName: 'Coordinator', inChat: true },
  { larkAppId: 'cli_worker', botName: 'Worker', inChat: true },
];

const chat: GroupChat = {
  chatId: 'oc_project',
  chatMode: 'group',
  collaborationMode: 'standard',
  memberBots: members,
};

afterEach(() => {
  vi.restoreAllMocks();
});

async function settle(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

describe('Dashboard project group mode section', () => {
  it('configures group nature without collecting goal or progress fields', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => init?.method === 'PUT'
        ? {
            ok: true,
            config: {
              chatId: 'oc_project', mode: 'project', coordinatorAppId: 'cli_coordinator', workerAppIds: ['cli_worker'],
              autoEnrollWorkers: true,
              progressCard: {
                schemaVersion: 1, templateId: 'compact-list',
                sections: ['goal', 'blockers', 'workstreams', 'milestones'], milestonesExpanded: false,
              },
            },
            project: null,
          }
        : { ok: true, config: { chatId: 'oc_project', mode: 'standard' }, project: null },
    })) as any;
    globalThis.fetch = fetchMock;
    const onSaved = vi.fn(async () => ({ chats: [], bots: [] }));
    let renderer!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ProjectGroupModeSection, { chat, members, tr, onSaved }));
    });
    await settle();

    act(() => renderer.root.findByProps({ value: 'project' }).props.onChange());
    act(() => renderer.root.findByProps({ value: 'compact-list' }).props.onChange());
    const save = renderer.root.findAllByType('button').find(button => button.children.join('') === 'groups.projectModeSave');
    expect(save).toBeTruthy();
    await act(async () => { save!.props.onClick(); });

    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(put?.[0]).toBe('/api/groups/oc_project/collaboration-mode');
    const requestBody = JSON.parse(String(put?.[1]?.body));
    expect(requestBody).toEqual({
      mode: 'project', coordinatorAppId: 'cli_coordinator', workerAppIds: ['cli_worker'],
      autoEnrollWorkers: true,
      // Import notifications are opt-in: a fresh project group saves them off.
      importedSessionPolicy: 'ignore',
      progressCard: {
        schemaVersion: 1, templateId: 'compact-list',
        sections: ['goal', 'blockers', 'workstreams', 'milestones'], milestonesExpanded: false,
      },
    });
    expect(requestBody).not.toHaveProperty('goal');
    expect(requestBody).not.toHaveProperty('progress');
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(renderer.root.findAllByType('textarea')).toHaveLength(0);
    const roleLink = renderer.root.findAllByType('a').find(link => String(link.props.href).includes('botId=cli_coordinator'));
    expect(roleLink?.props.href).toContain('#/roles?chatId=oc_project');
  });

  it('exposes the per-group import notification switch, reflecting and saving importedSessionPolicy', async () => {
    const progressCard = {
      schemaVersion: 1 as const, templateId: 'status-dashboard' as const,
      sections: ['goal', 'blockers', 'workstreams', 'milestones'] as const, milestonesExpanded: false,
    };
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        config: {
          chatId: 'oc_project', mode: 'project', coordinatorAppId: 'cli_coordinator', workerAppIds: ['cli_worker'],
          autoEnrollWorkers: false, importedSessionPolicy: JSON.parse(String(init?.body)).importedSessionPolicy, progressCard,
        },
        project: null,
      }),
    })) as any;
    globalThis.fetch = fetchMock;
    const projectChat: GroupChat = {
      ...chat, collaborationMode: 'project', projectCoordinatorAppId: 'cli_coordinator',
      projectWorkerAppIds: ['cli_worker'], projectAutoEnrollWorkers: false, projectImportNotify: false,
      projectProgressCard: { ...progressCard, sections: [...progressCard.sections] },
    };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ProjectGroupModeSection, {
        chat: projectChat, members, tr, onSaved: vi.fn(async () => ({ chats: [], bots: [] })),
      }));
    });
    const toggle = () => renderer.root.findByProps({ 'data-project-import-notify': 'oc_project' });
    const save = () => renderer.root.findAllByType('button').find(button => button.children.join('') === 'groups.projectModeSave')!;
    expect(toggle().props.checked).toBe(false);
    expect(save().props.disabled).toBe(true);

    act(() => toggle().props.onChange({ currentTarget: { checked: true } }));
    expect(toggle().props.checked).toBe(true);
    expect(save().props.disabled).toBe(false);
    await act(async () => { save().props.onClick(); });
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(put?.[1]?.body))).toMatchObject({ mode: 'project', importedSessionPolicy: 'notify' });
    expect(toggle().props.checked).toBe(true);
    expect(save().props.disabled).toBe(true);

    // An already opted-in group renders the switch on.
    await act(async () => {
      renderer.update(React.createElement(ProjectGroupModeSection, {
        key: 'opted-in', chat: { ...projectChat, projectImportNotify: true }, members, tr,
        onSaved: vi.fn(async () => ({ chats: [], bots: [] })),
      }));
    });
    expect(toggle().props.checked).toBe(true);
  });

  it('shows current project as a read-only runtime summary', async () => {
    globalThis.fetch = vi.fn() as any;
    const projectChat: GroupChat = {
      ...chat,
      collaborationMode: 'project',
      projectCoordinatorAppId: 'cli_coordinator',
      projectWorkerAppIds: ['cli_worker'],
      projectAutoEnrollWorkers: false,
      projectProgressCard: {
        schemaVersion: 1, templateId: 'compact-list', sections: ['workstreams', 'milestones'], milestonesExpanded: true,
      },
      projectRuntime: {
        status: 'active', phase: '联调', focus: '验证回报', progress: 60, remaining: '2 个子任务',
        workstreamCount: 2, completedWorkstreamCount: 1, blockerCount: 0, cardPinned: true,
        updatedAt: '2026-09-07T00:00:00.000Z',
      },
    };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ProjectGroupModeSection, {
        chat: projectChat, members, tr, onSaved: async () => ({ chats: [], bots: [] }),
      }));
    });
    await settle();

    expect(renderer.root.findByProps({ 'data-project-runtime': 'active' })).toBeTruthy();
    expect(renderer.root.findByProps({ value: 'compact-list' }).props.checked).toBe(true);
    expect(renderer.root.findByProps({ 'data-project-auto-enroll-workers': 'oc_project' }).props.checked).toBe(false);
    expect(renderer.root.findByProps({ 'data-project-completed-display': 'oc_project' }).props.value).toBe('all');
    expect(renderer.root.findAllByType('input').every(input => input.props.type === 'radio' || input.props.type === 'checkbox')).toBe(true);
  });

  it('saves completedDisplay selection and supports resetting back to all', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          config: {
            chatId: 'oc_project',
            mode: 'project',
            coordinatorAppId: 'cli_coordinator',
            workerAppIds: ['cli_worker'],
            autoEnrollWorkers: false,
            progressCard: body.progressCard,
          },
          project: null,
        }),
      };
    }) as any;
    globalThis.fetch = fetchMock;
    const projectChat: GroupChat = {
      ...chat,
      collaborationMode: 'project',
      projectCoordinatorAppId: 'cli_coordinator',
      projectWorkerAppIds: ['cli_worker'],
      projectAutoEnrollWorkers: false,
      projectProgressCard: {
        schemaVersion: 1,
        templateId: 'compact-list',
        sections: ['goal', 'workstreams'],
        milestonesExpanded: false,
      },
    };
    const onSaved = vi.fn(async () => ({ chats: [], bots: [] }));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ProjectGroupModeSection, {
        chat: projectChat, members, tr, onSaved,
      }));
    });
    await settle();

    const select = renderer.root.findByProps({ 'data-project-completed-display': 'oc_project' });
    act(() => select.props.onChange({ currentTarget: { value: 'collapsed' } }));
    const save = renderer.root.findAllByType('button').find(button => button.children.join('') === 'groups.projectModeSave');
    await act(async () => { save!.props.onClick(); });

    const firstPut = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(firstPut.progressCard).toEqual({
      schemaVersion: 1,
      templateId: 'compact-list',
      sections: ['goal', 'workstreams'],
      milestonesExpanded: false,
      completedDisplay: 'collapsed',
    });

    const selectAfterSave = renderer.root.findByProps({ 'data-project-completed-display': 'oc_project' });
    expect(selectAfterSave.props.value).toBe('collapsed');
    act(() => selectAfterSave.props.onChange({ currentTarget: { value: 'all' } }));
    await act(async () => { save!.props.onClick(); });

    const secondPut = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(secondPut.progressCard).toEqual({
      schemaVersion: 1,
      templateId: 'compact-list',
      sections: ['goal', 'workstreams'],
      milestonesExpanded: false,
    });
  });
});

it('updates confirmed project progress from the groups snapshot while keeping the open configuration draft', async () => {
  const runtime = { status: 'active' as const, phase: 'Review', focus: '', progress: 0, remaining: '', cardPinned: false, workstreamCount: 4, completedWorkstreamCount: 0,
    blockerCount: 2, updatedAt: '2026-12-01T08:00:00Z' };
  const group = { ...chat, collaborationMode: 'project' as const, projectRuntime: runtime };
  const tr = (key: string, values?: Record<string, unknown>) =>
    key === 'groups.projectRuntimeSummary' ? values?.completed + '/' + values?.total : key;
  const onSaved = vi.fn(async () => ({ chats: [], bots: [] }));
  const render = (row: GroupChat) => React.createElement(ProjectGroupModeSection, { chat: row, members, tr, onSaved });
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(render(group)); });
  try {
    act(() => renderer.root.findByProps({ value: 'compact-list' }).props.onChange());
    const next = { ...group, projectRuntime: { ...runtime, phase: 'Released', completedWorkstreamCount: 4, blockerCount: 0, updatedAt: '2026-12-01T09:00:00Z' } };
    await act(async () => renderer.update(render(next)));
    const panel = renderer.root.findByProps({ 'data-project-runtime': 'active' });
    expect(panel.findByType('small').children.join('')).toBe('4/4');
    expect(panel.findByType('span').children.join('')).toBe('Released');
    expect(renderer.root.findByProps({ value: 'compact-list' }).props.checked).toBe(true);
    expect(onSaved).not.toHaveBeenCalled();
  } finally { await act(async () => renderer.unmount()); }
});

async function flushRefresh(): Promise<void> {
  // 让 onSaved 的 Promise 链与 refreshRuntime 的收尾状态更新全部落盘。
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  await settle();
}

function findRefreshButton(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance {
  const button = renderer.root.findAllByType('button')
    .find(candidate => candidate.children.join('') === 'groups.refreshProjectProgress');
  if (!button) throw new Error('refresh button not rendered');
  return button;
}

it('flags a refresh whose snapshot omits the open chat and clears the alert on a successful retry', async () => {
  const group = { ...chat, collaborationMode: 'project' as const };
  const onSaved = vi.fn(async (): Promise<GroupsSnapshot> => ({ chats: [], bots: [] }));
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(React.createElement(ProjectGroupModeSection, { chat: group, members, tr, onSaved })); });
  try {
    await act(async () => { findRefreshButton(renderer).props.onClick(); });
    await flushRefresh();
    expect(onSaved).toHaveBeenCalledTimes(1);
    let alerts = renderer.root.findAllByProps({ role: 'alert' });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].children.join('')).toBe('groups.projectProgressReadFailed');
    expect(findRefreshButton(renderer).props.disabled).toBe(false);

    onSaved.mockResolvedValueOnce({ chats: [{ ...chat, collaborationMode: 'project' }], bots: [] });
    await act(async () => { findRefreshButton(renderer).props.onClick(); });
    await flushRefresh();
    expect(onSaved).toHaveBeenCalledTimes(2);
    alerts = renderer.root.findAllByProps({ role: 'alert' });
    expect(alerts).toHaveLength(0);
    expect(findRefreshButton(renderer).props.disabled).toBe(false);
  } finally {
    await act(async () => renderer.unmount());
  }
});

it('flags a rejected refresh while keeping the edited card draft and save action usable', async () => {
  const group = { ...chat, collaborationMode: 'project' as const };
  const onSaved = vi.fn(async (): Promise<GroupsSnapshot> => { throw new Error('network down'); });
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(React.createElement(ProjectGroupModeSection, { chat: group, members, tr, onSaved })); });
  try {
    act(() => renderer.root.findByProps({ value: 'compact-list' }).props.onChange());
    await act(async () => { findRefreshButton(renderer).props.onClick(); });
    await flushRefresh();
    const alerts = renderer.root.findAllByProps({ role: 'alert' });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].children.join('')).toBe('groups.projectProgressReadFailed');
    expect(renderer.root.findByProps({ value: 'compact-list' }).props.checked).toBe(true);
    const saveButton = renderer.root.findAllByType('button')
      .find(candidate => candidate.children.join('') === 'groups.projectModeSave');
    expect(saveButton?.props.disabled).toBe(false);
    expect(findRefreshButton(renderer).props.disabled).toBe(false);
  } finally {
    await act(async () => renderer.unmount());
  }
});

// Kimi R2（review 6144145174）第 2 项：真实接线里群从快照消失时 ManageDialog 传
// disabled=true，但只读刷新的重试入口不能被这个写操作门禁用掉。
it('keeps the read-only refresh button enabled while the dialog disables write controls', async () => {
  const group = { ...chat, collaborationMode: 'project' as const };
  const onSaved = vi.fn(async (): Promise<GroupsSnapshot> => ({ chats: [], bots: [] }));
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(ProjectGroupModeSection, { chat: group, members, tr, onSaved, disabled: true }));
  });
  try {
    expect(findRefreshButton(renderer).props.disabled).toBe(false);
    await act(async () => { findRefreshButton(renderer).props.onClick(); });
    await flushRefresh();
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
    // 失败提示出现后按钮仍可再次点击重试。
    expect(findRefreshButton(renderer).props.disabled).toBe(false);
    expect(onSaved).toHaveBeenCalledTimes(1);
    // 写操作仍受 unavailable 门控（保存按钮禁用）。
    const saveButton = renderer.root.findAllByType('button')
      .find(candidate => candidate.children.join('') === 'groups.projectModeSave');
    expect(saveButton?.props.disabled).toBe(true);
  } finally {
    await act(async () => renderer.unmount());
  }
});

// Kimi R2 第 3 项：标准群切到项目模式并保存成功（PUT 返回 project:null）后，
// 跟随快照读取失败时，父级 props 仍是 standard、runtime 为 null，刷新入口必须按
// 「最后成功保存的 mode」保留，而不是消失。
it('keeps the refresh entry after a project-mode save whose follow-up snapshot read fails', async () => {
  const group = { ...chat, collaborationMode: 'standard' as const };
  const savedConfig = {
    chatId: 'oc_project', mode: 'project' as const, coordinatorAppId: 'cli_coordinator',
    workerAppIds: ['cli_worker'], autoEnrollWorkers: true, importedSessionPolicy: 'ignore' as const,
    progressCard: {
      schemaVersion: 1 as const, templateId: 'compact-list' as const,
      sections: ['goal', 'blockers', 'workstreams', 'milestones'] as const, milestonesExpanded: false,
    },
  };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') return { ok: true, status: 200, json: async () => ({ ok: true, config: savedConfig, project: null }) };
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  const onSaved = vi.fn(async (): Promise<GroupsSnapshot> => { throw new Error('snapshot 503'); });
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(ProjectGroupModeSection, { chat: group, members, tr, onSaved }));
  });
  try {
    expect(renderer.root.findAllByType('button').some(b => b.children.join('') === 'groups.refreshProjectProgress')).toBe(false);
    act(() => renderer.root.findByProps({ value: 'project' }).props.onChange());
    act(() => renderer.root.findByProps({ value: 'compact-list' }).props.onChange());
    const saveButton = renderer.root.findAllByType('button')
      .find(candidate => candidate.children.join('') === 'groups.projectModeSave')!;
    expect(saveButton.props.disabled).toBe(false);
    await act(async () => { saveButton.props.onClick(); });
    await flushRefresh();
    expect(onSaved).toHaveBeenCalledTimes(1); // 保存后的跟随刷新
    const refresh = renderer.root.findAllByType('button')
      .find(candidate => candidate.children.join('') === 'groups.refreshProjectProgress');
    expect(refresh).toBeTruthy();
    expect(refresh!.props.disabled).toBe(false);
    await act(async () => { refresh!.props.onClick(); });
    await flushRefresh();
    expect(onSaved).toHaveBeenCalledTimes(2); // 入口重试
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
    await act(async () => renderer.unmount());
  }
});

const progressTr = (key: string, values?: Record<string, unknown>) =>
  key === 'groups.projectRuntimeSummary' ? `${values?.completed}/${values?.total}` : key;

const runtimeAt = (updatedAt: string, phase: string, completed: number) => ({
  status: 'active' as const, phase, focus: '', progress: 0, remaining: '', cardPinned: false,
  workstreamCount: 4, completedWorkstreamCount: completed, blockerCount: completed === 4 ? 0 : 2, updatedAt,
});

// Kimi R2 第 1 项（组件侧第二道防护）：交错到达的旧快照（updatedAt 更早）
// 不能覆盖保存接口刚返回的新进度。
it('keeps a newer applied runtime when an older snapshot prop arrives', async () => {
  const newer = runtimeAt('2026-12-01T09:00:00Z', 'Released', 4);
  const older = runtimeAt('2026-12-01T08:00:00Z', 'Review', 0);
  const group = { ...chat, collaborationMode: 'project' as const, projectRuntime: newer };
  const onSaved = vi.fn(async (): Promise<GroupsSnapshot> => ({ chats: [], bots: [] }));
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(ProjectGroupModeSection, { chat: group, members, tr: progressTr, onSaved }));
  });
  try {
    await act(async () => {
      renderer.update(React.createElement(ProjectGroupModeSection, {
        chat: { ...group, projectRuntime: older }, members, tr: progressTr, onSaved,
      }));
    });
    const panel = renderer.root.findByProps({ 'data-project-runtime': 'active' });
    expect(panel.findByType('small').children.join('')).toBe('4/4');
    expect(panel.findByType('span').children.join('')).toBe('Released');
  } finally {
    await act(async () => renderer.unmount());
  }
});

// Kimi R2 非阻断清理第 5 项：手动刷新失败留下的 alert，在父级随后提交含新进度的
// 快照后必须清除，不能让成功数据与失败提示并存。
it('clears the read-failure alert once a newer snapshot runtime is applied', async () => {
  const oldRuntime = runtimeAt('2026-12-01T08:00:00Z', 'Review', 0);
  const group = { ...chat, collaborationMode: 'project' as const, projectRuntime: oldRuntime };
  const onSaved = vi.fn(async (): Promise<GroupsSnapshot> => { throw new Error('503'); });
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(ProjectGroupModeSection, { chat: group, members, tr: progressTr, onSaved }));
  });
  try {
    await act(async () => { findRefreshButton(renderer).props.onClick(); });
    await flushRefresh();
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
    const nextRuntime = runtimeAt('2026-12-01T09:00:00Z', 'Released', 4);
    await act(async () => {
      renderer.update(React.createElement(ProjectGroupModeSection, {
        chat: { ...group, projectRuntime: nextRuntime }, members, tr: progressTr, onSaved,
      }));
    });
    const panel = renderer.root.findByProps({ 'data-project-runtime': 'active' });
    expect(panel.findByType('small').children.join('')).toBe('4/4');
    expect(panel.findByType('span').children.join('')).toBe('Released');
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
  } finally {
    await act(async () => renderer.unmount());
  }
});

// Kimi R3（review 6204455271）剩余项：第二次刷新返回空 chats 后，DialogHost 回退到
// 打开抽屉时的 captured chat 并以 disabled=true 传入；这次 prop 变化会重跑同步 effect，
// 但它代表「群已不在快照」的 unavailable 回退，不是成功同步——失败 alert 必须保留。
it('keeps the failure alert when the effect reruns on the unavailable captured-chat fallback', async () => {
  const openRuntime = runtimeAt('2026-12-01T08:00:00Z', 'Review', 0);
  const freshRuntime = runtimeAt('2026-12-01T10:00:00Z', 'Released', 4);
  const group = { ...chat, collaborationMode: 'project' as const, projectRuntime: freshRuntime };
  const onSaved = vi.fn(async (): Promise<GroupsSnapshot> => { throw new Error('empty snapshot'); });
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(ProjectGroupModeSection, {
      chat: group, members, tr: progressTr, onSaved, disabled: false,
    }));
  });
  try {
    await act(async () => { findRefreshButton(renderer).props.onClick(); });
    await flushRefresh();
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
    // 父级提交空快照后 DialogHost 回退 captured 行（打开时的旧 runtime）并置 disabled。
    await act(async () => {
      renderer.update(React.createElement(ProjectGroupModeSection, {
        chat: { ...group, projectRuntime: openRuntime }, members, tr: progressTr, onSaved, disabled: true,
      }));
    });
    // 时间防护保住已应用的新进度。
    const panel = renderer.root.findByProps({ 'data-project-runtime': 'active' });
    expect(panel.findByType('small').children.join('')).toBe('4/4');
    expect(panel.findByType('span').children.join('')).toBe('Released');
    // R4 修复点：unavailable 回退触发的 effect 不得清掉缺行失败 alert。
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(1);
  } finally {
    await act(async () => renderer.unmount());
  }
});
