/**
 * Whether a routed page's error boundary is currently showing its recovery
 * panel. The sidebar nav lives in the shell React root while each page owns a
 * separate React root via mountReactPage, so they share this small signal.
 *
 * The same-route sidebar click only forces a remount while the panel is up: on
 * a healthy page the browser's native same-hash no-op is the safe behavior,
 * and force-remounting would discard local drafts of pages that do not register
 * a global leave guard (#5223 review P2-1).
 *
 * There is at most one routed page root at a time (route lifecycle disposes the
 * previous one), so a boolean is sufficient; the boundary reconciles it on
 * catch / recovery / unmount.
 */
let pageErrorActive = false;

export function setPageErrorActive(active: boolean): void {
  pageErrorActive = active;
}

export function isPageErrorActive(): boolean {
  return pageErrorActive;
}

/** Test-only isolation: the boundary test mounts several renderers. */
export function resetPageErrorActiveForTests(): void {
  pageErrorActive = false;
}
