import type { DesktopRuntimeState } from './types.js';

export function shouldAutoStartCliRuntime(state: DesktopRuntimeState): boolean {
  return state.status === 'stopped' && state.runtimeManaged && state.runtimeSource !== 'none';
}

export function shouldAutoStartEmptyOnboardingRuntime(state: DesktopRuntimeState): boolean {
  return state.status === 'not_configured'
    && state.runtimeManaged
    && state.runtimeSource === 'bundled'
    && state.botCount === 0;
}
