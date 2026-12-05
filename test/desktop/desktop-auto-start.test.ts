import { describe, expect, it } from 'vitest';
import {
  shouldAutoStartCliRuntime,
  shouldAutoStartEmptyOnboardingRuntime,
} from '../../src/desktop/host/auto-start.js';
import type { DesktopRuntimeState } from '../../src/desktop/host/types.js';

function runtimeState(overrides: Partial<DesktopRuntimeState>): DesktopRuntimeState {
  return {
    status: 'stopped',
    appVersion: '3.60.0',
    runtimeVersion: '3.60.0',
    runtimeSource: 'bundled',
    runtimeManaged: true,
    runtimePath: '/Users/me/.botmux/app-runtime/botmux',
    botCount: 1,
    onlineDaemonCount: 0,
    attentionCount: 0,
    dashboardUrl: null,
    ...overrides,
  };
}

describe('native desktop launch predicates', () => {
  it('starts a stopped, managed runtime but skips running, unmanaged, or unbound states', () => {
    expect(shouldAutoStartCliRuntime(runtimeState({}))).toBe(true);
    expect(shouldAutoStartCliRuntime(runtimeState({ status: 'running' }))).toBe(false);
    expect(shouldAutoStartCliRuntime(runtimeState({ status: 'not_configured' }))).toBe(false);
    expect(shouldAutoStartCliRuntime(runtimeState({ status: 'degraded' }))).toBe(false);
    expect(shouldAutoStartCliRuntime(runtimeState({ runtimeManaged: false }))).toBe(false);
    expect(shouldAutoStartCliRuntime(runtimeState({ runtimeSource: 'none' }))).toBe(false);
  });

  it('allows first-launch onboarding only for an empty, managed app runtime', () => {
    expect(shouldAutoStartEmptyOnboardingRuntime(runtimeState({
      status: 'not_configured',
      botCount: 0,
    }))).toBe(true);
    expect(shouldAutoStartEmptyOnboardingRuntime(runtimeState({
      status: 'not_configured',
      runtimeSource: 'global-cli',
      botCount: 0,
    }))).toBe(false);
    expect(shouldAutoStartEmptyOnboardingRuntime(runtimeState({
      status: 'not_configured',
      runtimeManaged: false,
      botCount: 0,
    }))).toBe(false);
    expect(shouldAutoStartEmptyOnboardingRuntime(runtimeState({
      status: 'not_configured',
      botCount: 1,
    }))).toBe(false);
  });
});
