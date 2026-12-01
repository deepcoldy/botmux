import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectGroupModeSection } from '../src/dashboard/web/groups-page.js';
import type { GroupChat } from '../src/dashboard/web/groups-api.js';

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
