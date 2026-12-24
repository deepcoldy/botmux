import type { DashboardRouteLoadResult } from './dashboard-routes.js';
import type { PageDisposer } from './react-mount.js';

export interface DashboardRouteState {
  seq: number;
  pageDispose: PageDisposer | null;
  rerenderOnUiChange: boolean;
}

export function createDashboardRouteState(): DashboardRouteState {
  return { seq: 0, pageDispose: null, rerenderOnUiChange: true };
}

export function beginDashboardRoute(state: DashboardRouteState): number {
  const seq = ++state.seq;
  if (state.pageDispose) {
    state.pageDispose();
    state.pageDispose = null;
  }
  return seq;
}

export function isDashboardRouteCurrent(state: DashboardRouteState, seq: number): boolean {
  return seq === state.seq;
}

/** Retry only the module/load phase once. Renderers and stale route sequences
 * are never retried; the caller retains its existing stale-chunk/error policy. */
export async function loadDashboardRouteWithRetry<T>(
  load: () => T | Promise<T>,
  isCurrent: () => boolean = () => true,
): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (!isCurrent()) throw error;
    return load();
  }
}

export async function loadAndRenderDashboardRoute(
  state: DashboardRouteState,
  seq: number,
  root: HTMLElement,
  load: () => DashboardRouteLoadResult,
  options: { rerenderOnUiChange?: boolean } = {},
): Promise<boolean> {
  const render = await loadDashboardRouteWithRetry(
    load,
    () => isDashboardRouteCurrent(state, seq),
  );
  if (!isDashboardRouteCurrent(state, seq)) return false;
  const dispose = render(root);
  if (!isDashboardRouteCurrent(state, seq)) {
    if (typeof dispose === 'function') dispose();
    return false;
  }
  state.pageDispose = typeof dispose === 'function' ? dispose : null;
  state.rerenderOnUiChange = options.rerenderOnUiChange ?? true;
  return true;
}
