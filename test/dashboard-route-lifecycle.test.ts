import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginDashboardRoute,
  createDashboardRouteState,
  loadAndRenderDashboardRoute,
} from '../src/dashboard/web/route-lifecycle.js';
import { findDashboardRoute } from '../src/dashboard/web/dashboard-routes.js';
import type { DashboardRouteRenderer } from '../src/dashboard/web/dashboard-routes.js';

const pageMocks = vi.hoisted(() => ({
  overviewDispose: vi.fn(),
  whiteboardsDispose: vi.fn(),
  settingsDispose: vi.fn(),
  skillsDispose: vi.fn(),
  groupsDispose: vi.fn(),
  rolesDispose: vi.fn(),
  roleProfilesDispose: vi.fn(),
  v3Dispose: vi.fn(),
  insightsDispose: vi.fn(),
  pluginDispose: vi.fn(),
}));

vi.mock('../src/dashboard/web/overview-page.js', () => ({
  renderOverviewPage: vi.fn(() => pageMocks.overviewDispose),
}));
vi.mock('../src/dashboard/web/whiteboards-page.js', () => ({
  renderWhiteboardsPage: vi.fn(() => pageMocks.whiteboardsDispose),
}));
vi.mock('../src/dashboard/web/settings-page.js', () => ({
  renderSettingsPage: vi.fn(() => pageMocks.settingsDispose),
}));
vi.mock('../src/dashboard/web/skills-page.js', () => ({
  renderSkillsPage: vi.fn(() => pageMocks.skillsDispose),
}));
vi.mock('../src/dashboard/web/groups-page.js', () => ({
  renderGroupsPage: vi.fn(() => pageMocks.groupsDispose),
}));
vi.mock('../src/dashboard/web/roles-page.js', () => ({
  renderRolesPage: vi.fn(() => pageMocks.rolesDispose),
  renderRoleProfilesPage: vi.fn(() => pageMocks.roleProfilesDispose),
}));
vi.mock('../src/dashboard/web/v3-page.js', () => ({
  renderV3RunsPage: vi.fn(() => pageMocks.v3Dispose),
}));
vi.mock('../src/dashboard/web/insights-page.js', () => ({
  renderInsightsPage: vi.fn(() => pageMocks.insightsDispose),
}));
vi.mock('../src/dashboard/web/plugin-page.js', () => ({
  renderPluginPage: vi.fn(() => pageMocks.pluginDispose),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('dashboard route lifecycle', () => {
  it('registers feedback analytics as a lazy dashboard route', async () => {
    const route = findDashboardRoute('#/feedback');
    expect(route?.id).toBe('feedback');
    expect(await route?.load()).toEqual(expect.any(Function));
  });
  it('does not run a stale lazy route renderer after a newer route commits', async () => {
    const state = createDashboardRouteState();
    const root = { textContent: '' } as unknown as HTMLElement;
    const slow = deferred<DashboardRouteRenderer>();
    const staleRender = vi.fn((host: HTMLElement) => { host.textContent = 'stale'; });
    const latestRender = vi.fn((host: HTMLElement) => { host.textContent = 'latest'; });

    const seqA = beginDashboardRoute(state);
    const routeA = loadAndRenderDashboardRoute(state, seqA, root, () => slow.promise);

    const seqB = beginDashboardRoute(state);
    const routeB = loadAndRenderDashboardRoute(
      state,
      seqB,
      root,
      () => latestRender,
      { rerenderOnUiChange: false },
    );
    await expect(routeB).resolves.toBe(true);
    expect(latestRender).toHaveBeenCalledTimes(1);
    expect(root.textContent).toBe('latest');
    expect(state.rerenderOnUiChange).toBe(false);

    slow.resolve(staleRender);
    await expect(routeA).resolves.toBe(false);
    expect(staleRender).not.toHaveBeenCalled();
    expect(root.textContent).toBe('latest');
  });

  it('disposes the previously committed route before starting the next route', async () => {
    const state = createDashboardRouteState();
    const root = { textContent: '' } as unknown as HTMLElement;
    const dispose = vi.fn();

    const seqA = beginDashboardRoute(state);
    await expect(loadAndRenderDashboardRoute(
      state,
      seqA,
      root,
      () => host => { host.textContent = 'first'; return dispose; },
    )).resolves.toBe(true);
    expect(state.pageDispose).toBe(dispose);

    const seqB = beginDashboardRoute(state);
    expect(dispose).toHaveBeenCalledTimes(1);
    await expect(loadAndRenderDashboardRoute(
      state,
      seqB,
      root,
      () => host => { host.textContent = 'second'; },
    )).resolves.toBe(true);
    expect(root.textContent).toBe('second');
    expect(state.pageDispose).toBeNull();
  });

  it('retries a transient module load failure once and renders only the recovered module', async () => {
    const state = createDashboardRouteState();
    const root = { textContent: '' } as unknown as HTMLElement;
    const render = vi.fn((host: HTMLElement) => { host.textContent = 'recovered'; });
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('transient chunk failure'))
      .mockResolvedValueOnce(render);
    const seq = beginDashboardRoute(state);

    await expect(loadAndRenderDashboardRoute(state, seq, root, load)).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
    expect(render).toHaveBeenCalledTimes(1);
    expect(root.textContent).toBe('recovered');
  });

  it('stops after the second persistent load failure without invoking a renderer', async () => {
    const state = createDashboardRouteState();
    const root = {} as HTMLElement;
    const persistent = new Error('persistent chunk failure');
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('first failure'))
      .mockRejectedValueOnce(persistent);
    const seq = beginDashboardRoute(state);

    await expect(loadAndRenderDashboardRoute(state, seq, root, load)).rejects.toBe(persistent);
    expect(load).toHaveBeenCalledTimes(2);
    expect(state.pageDispose).toBeNull();
  });

  it('does not retry a load failure after a newer route owns the sequence', async () => {
    const state = createDashboardRouteState();
    const root = {} as HTMLElement;
    const pending = deferred<DashboardRouteRenderer>();
    const failure = new Error('stale failure');
    const load = vi.fn(() => pending.promise);
    const staleSeq = beginDashboardRoute(state);
    const staleRoute = loadAndRenderDashboardRoute(state, staleSeq, root, load);
    beginDashboardRoute(state);

    pending.reject(failure);
    await expect(staleRoute).rejects.toBe(failure);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('does not repeat either load or render when the renderer itself throws', async () => {
    const state = createDashboardRouteState();
    const root = {} as HTMLElement;
    const failure = new Error('renderer failure');
    const render = vi.fn(() => { throw failure; });
    const load = vi.fn(async () => render);
    const seq = beginDashboardRoute(state);

    await expect(loadAndRenderDashboardRoute(state, seq, root, load)).rejects.toBe(failure);
    expect(load).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('dashboard route registry preserves React page disposers', async () => {
    vi.resetModules();
    const {
      overviewDispose,
      whiteboardsDispose,
      settingsDispose,
      skillsDispose,
      groupsDispose,
      rolesDispose,
      roleProfilesDispose,
      v3Dispose,
      insightsDispose,
      pluginDispose,
    } = pageMocks;

    const routes = await import('../src/dashboard/web/dashboard-routes.js');
    const root = {} as HTMLElement;

    await expect(routes.preloadDashboardRoute('#/')).resolves.toBe(true);
    const overviewRender = await routes.loadOverviewPage();
    expect(overviewRender(root)).toBe(overviewDispose);

    const whiteboardsRender = await routes.findDashboardRoute('#/whiteboards')!.load();
    expect(whiteboardsRender(root)).toBe(whiteboardsDispose);

    await expect(routes.preloadDashboardRoute('#/settings')).resolves.toBe(true);
    const settingsRender = await routes.findDashboardRoute('#/settings')!.load();
    expect(settingsRender(root)).toBe(settingsDispose);

    const skillsRender = await routes.findDashboardRoute('#/skills')!.load();
    expect(skillsRender(root)).toBe(skillsDispose);

    const groupsRender = await routes.findDashboardRoute('#/groups')!.load();
    expect(groupsRender(root)).toBe(groupsDispose);

    const rolesRender = await routes.findDashboardRoute('#/roles')!.load();
    expect(rolesRender(root)).toBe(rolesDispose);

    const roleProfilesRender = await routes.findDashboardRoute('#/roles/profile')!.load();
    expect(roleProfilesRender(root)).toBe(roleProfilesDispose);

    const v3Render = await routes.findDashboardRoute('#/workflows')!.load();
    expect(v3Render(root)).toBe(v3Dispose);

    const insightsRender = await routes.findDashboardRoute('#/insights')!.load();
    expect(insightsRender(root)).toBe(insightsDispose);

    await expect(routes.preloadDashboardRoute('#/plugins')).resolves.toBe(true);
    const pluginRender = await routes.findDashboardRoute('#/plugins')!.load();
    expect(pluginRender(root)).toBe(pluginDispose);
    await expect(routes.preloadDashboardRoute('#/plugin-owned/route')).resolves.toBe(false);
  });
});
