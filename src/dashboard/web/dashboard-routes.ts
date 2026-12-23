import type { PageDisposer } from './react-mount.js';

export type DashboardRouteRenderer = (root: HTMLElement) => void | PageDisposer;
export type DashboardRouteLoadResult = DashboardRouteRenderer | Promise<DashboardRouteRenderer>;

export interface DashboardRoute {
  id: string;
  routePrefix: string;
  exact?: boolean;
  rerenderOnUiChange?: boolean;
  /**
   * 同一路由路径下仅 query（如 `?bot=` / `?tab=`）变化时，已挂载页面可以自行同步状态，
   * 壳层不再 dispose + 重挂整页（保留草稿 / 滚动 / 子组件状态，Back/Forward 即时生效）。
   * 页面通过自己的 hashchange 监听完成同步；未标记的路由保持「任何 hashchange 都重挂」。
   */
  syncQueryInPlace?: boolean;
  /** Begin the dynamic import without mounting or invoking its renderer. */
  preload?(): Promise<void>;
  load(): DashboardRouteLoadResult;
}

/** 当前 hash 路由上的查询参数（`#/page?key=value`）；无参数或非浏览器环境返回 null。 */
export function hashQueryParam(name: string, hash = typeof location === 'undefined' ? '' : location.hash): string | null {
  const queryIndex = hash.indexOf('?');
  if (queryIndex < 0) return null;
  return new URLSearchParams(hash.slice(queryIndex + 1)).get(name) || null;
}

/**
 * 去掉当前 hash 上的某个查询参数：一次性深链（打开抽屉 / 滚到区块）消费完就清掉，
 * 免得刷新页面又触发一次。走 replaceState，不产生 hashchange，也就不会重挂载页面。
 */
export function clearHashQueryParam(name: string): void {
  if (typeof location === 'undefined' || typeof history === 'undefined') return;
  const hash = location.hash;
  const queryIndex = hash.indexOf('?');
  if (queryIndex < 0) return;
  const params = new URLSearchParams(hash.slice(queryIndex + 1));
  if (!params.has(name)) return;
  params.delete(name);
  const query = params.toString();
  history.replaceState(history.state, '', `${location.pathname}${location.search}${hash.slice(0, queryIndex)}${query ? `?${query}` : ''}`);
}

/**
 * 设置 / 去掉（value 为 null）当前 hash 上的某个查询参数，用于把页面内的视图状态
 * 写进地址（刷新、分享都能还原）。同样走 replaceState，不会重挂载页面。
 */
export function setHashQueryParam(name: string, value: string | null): void {
  if (typeof location === 'undefined' || typeof history === 'undefined') return;
  const hash = location.hash;
  // 没有 hash 路由时无处可写（拼到地址上会变成 ?query 而不是 #/page?query）。
  if (!hash.startsWith('#')) return;
  const queryIndex = hash.indexOf('?');
  const params = new URLSearchParams(queryIndex < 0 ? '' : hash.slice(queryIndex + 1));
  if (value === null) params.delete(name);
  else params.set(name, value);
  const query = params.toString();
  const base = queryIndex < 0 ? hash : hash.slice(0, queryIndex);
  history.replaceState(history.state, '', `${location.pathname}${location.search}${base}${query ? `?${query}` : ''}`);
}

function pageRoute<T extends Record<K, DashboardRouteRenderer>, K extends keyof T & string>(
  id: string,
  routePrefix: string,
  importer: () => Promise<T>,
  renderName: K,
  rerenderOnUiChange = false,
  extra: Partial<Pick<DashboardRoute, 'syncQueryInPlace'>> = {},
): DashboardRoute {
  let modulePromise: Promise<T> | null = null;
  const loadModule = (): Promise<T> => {
    modulePromise ??= importer().catch(error => {
      // A later navigation (or the lifecycle's single retry) must be able to
      // recover from a transient preload/import failure.
      modulePromise = null;
      throw error;
    });
    return modulePromise;
  };
  return {
    id,
    routePrefix,
    rerenderOnUiChange,
    ...extra,
    preload: async () => { await loadModule(); },
    load: async () => {
      const mod = await loadModule();
      return mod[renderName];
    },
  };
}

export const dashboardRoutes: DashboardRoute[] = [
  pageRoute(
    'agent-workbench-dock',
    '#/agent-workbench-dock',
    () => import('./agent-workbench-dock-page.js'),
    'renderAgentWorkbenchDockPage',
  ),
  pageRoute(
    'agent-workbench',
    '#/agent-workbench',
    () => import('./agent-workbench-page.js'),
    'renderAgentWorkbenchPage',
  ),
  pageRoute('plugins', '#/plugins', () => import('./plugin-page.js'), 'renderPluginPage'),
  pageRoute('workflows', '#/workflows', () => import('./v3-page.js'), 'renderV3RunsPage'),
  pageRoute('groups', '#/groups', () => import('./groups-page.js'), 'renderGroupsPage'),
  pageRoute('federation', '#/federation', () => import('./federation-page.js'), 'renderFederationPage'),
  pageRoute('settings', '#/settings', () => import('./settings-page.js'), 'renderSettingsPage'),
  pageRoute('bot-defaults', '#/bot-defaults', () => import('./bot-defaults-page.js'), 'renderBotDefaultsPage', false, { syncQueryInPlace: true }),
  pageRoute('authorizations', '#/authorizations', () => import('./trigger-user-auth-page.js'), 'renderTriggerUserAuthPage'),
  pageRoute('bytedcli-audit', '#/bytedcli-audit', () => import('./bytedcli-audit-page.js'), 'renderBytedcliAuditPage'),
  pageRoute('bytedcli-config', '#/bytedcli-config', () => import('./bytedcli-config-page.js'), 'renderBytedcliConfigPage'),
  // `#/agents`（复数）：`#/agent` 会被 startsWith 匹配吞掉 `#/agent-workbench`。
  pageRoute('agents', '#/agents', () => import('./agents-page.js'), 'renderAgentsPage'),
  pageRoute('skills', '#/skills', () => import('./skills-page.js'), 'renderSkillsPage'),
  pageRoute('customization', '#/customization', () => import('./customization-page.js'), 'renderCustomizationPage'),
  pageRoute('message-listeners', '#/message-listeners', () => import('./message-listeners-page.js'), 'renderMessageListenersPage'),
  pageRoute('connectors-logs', '#/connectors/logs', () => import('./connectors-page.js'), 'renderConnectorsLogsPage'),
  pageRoute('webhook-logs', '#/webhook-logs', () => import('./connectors-page.js'), 'renderConnectorsLogsPage'),
  pageRoute('connectors', '#/connectors', () => import('./connectors-page.js'), 'renderConnectorsPage'),
  pageRoute('roles-profile', '#/roles/profile', () => import('./roles-page.js'), 'renderRoleProfilesPage'),
  pageRoute('roles', '#/roles', () => import('./roles-page.js'), 'renderRolesPage'),
  pageRoute('schedules', '#/schedules', () => import('./schedules-page.js'), 'renderSchedulesPage'),
  pageRoute('whiteboards', '#/whiteboards', () => import('./whiteboards-page.js'), 'renderWhiteboardsPage'),
  // 决策看板：`#/board`（汇总）、`#/board/<app>`、`#/board/<app>/<seq>`（详情）。没有别的路由以 `#/board` 开头。
  pageRoute('decision-board', '#/board', () => import('./decision-board-page.js'), 'renderDecisionBoardPage'),
  // 任务分配总览（实时状态、画像卡片、分配记录与兜底换人链路）。
  pageRoute('task-routing', '#/assign', () => import('./task-routing-page.js'), 'renderTaskRoutingPage'),
  pageRoute('superagent', '#/superagent', () => import('./superagent-page.js'), 'renderSuperAgentPage'),
  pageRoute('doc-watches', '#/doc-watches', () => import('./doc-watches-page.js'), 'renderDocWatchesPage'),
  pageRoute('monitoring', '#/monitoring', () => import('./monitoring-page.js'), 'renderMonitoringPage'),
  pageRoute('sessions', '#/sessions', () => import('./sessions-page.js'), 'renderSessionsPage'),
  pageRoute('monitor-room', '#/monitor-room', () => import('./monitor-room.js'), 'renderMonitorRoomPage', true),
  pageRoute('insights', '#/insights', () => import('./insights-page.js'), 'renderInsightsPage'),
  pageRoute('usage', '#/usage', () => import('./usage-page.js'), 'renderUsagePage'),
  pageRoute('feedback', '#/feedback', () => import('./feedback-page.js'), 'renderFeedbackPage'),
  pageRoute('terminal', '#/terminal', () => import('./terminal-page.js'), 'renderTerminalPage'),
];

export function findDashboardRoute(hash: string): DashboardRoute | undefined {
  return dashboardRoutes.find(route => route.exact ? hash === route.routePrefix : hash.startsWith(route.routePrefix));
}

let overviewModule: Promise<typeof import('./overview-page.js')> | null = null;

function importOverviewPage(): Promise<typeof import('./overview-page.js')> {
  overviewModule ??= import('./overview-page.js').catch(error => {
    overviewModule = null;
    throw error;
  });
  return overviewModule;
}

export async function loadOverviewPage(): Promise<DashboardRouteRenderer> {
  const mod = await importOverviewPage();
  return root => mod.renderOverviewPage(root);
}

/** Warm the matched route without mounting it. Unknown plugin-owned hashes are
 * ignored rather than accidentally prefetching Overview as a fallback. */
export async function preloadDashboardRoute(hash: string): Promise<boolean> {
  const route = findDashboardRoute(hash);
  try {
    if (route?.preload) await route.preload();
    else if (!route && (!hash || hash === '#/' || hash.startsWith('#/?'))) await importOverviewPage();
    else return false;
    return true;
  } catch {
    // The real navigation owns error reporting, stale-chunk recovery and retry.
    return false;
  }
}
