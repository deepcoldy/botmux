import { describe, expect, it } from 'vitest';
import { externalEnvInheritance, externalParentEnv } from '../src/core/external-member-env.js';

describe('external service parent environment', () => {
  const parent = { HOME: '/synthetic/home', PATH: '/synthetic/bin', https_proxy: 'http://proxy.invalid',
    SSL_CERT_FILE: '/synthetic/ca', LC_CTYPE: 'UTF-8', USERPROFILE: 'C:\\synthetic',
    SYNTH_PRIVATE_TOKEN: 'synthetic', SYNTH_EMPTY_PASSWORD: '', NODE_OPTIONS: '--require synthetic', BUN_OPTIONS: '--env-file=synthetic' };
  it('keeps legacy inheritance as a separate copy', () => {
    const inherited = externalParentEnv(parent, undefined);
    expect(inherited).toEqual(parent);
    delete inherited.SYNTH_PRIVATE_TOKEN;
    expect(parent.SYNTH_PRIVATE_TOKEN).toBe('synthetic');
    expect(externalParentEnv(parent, 'all')).toEqual(parent);
  });
  it('system mode retains OS/network discovery and omits ambient application and loader keys', () => {
    const selected = externalParentEnv(parent, 'system');
    for (const key of ['HOME', 'PATH', 'https_proxy', 'SSL_CERT_FILE', 'LC_CTYPE', 'USERPROFILE']) {
      expect(selected[key]).toBe(parent[key as keyof typeof parent]);
    }
    for (const key of ['SYNTH_PRIVATE_TOKEN', 'SYNTH_EMPTY_PASSWORD', 'NODE_OPTIONS', 'BUN_OPTIONS']) {
      expect(Object.hasOwn(selected, key)).toBe(false);
    }
  });
  it('rejects unsupported policies rather than reverting to inheritance', () => {
    expect(() => externalEnvInheritance('system-typo')).toThrow('plugin_service_env_inheritance_invalid');
  });
  it('preserves private test fences only in a fenced run', () => {
    const fence = { BOTMUX_FENCED_RUN: '1', BOTMUX_TMUX_FENCE_ROOTS: '/synthetic/fences',
      BOTMUX_HC_BIN: '/synthetic/hc', BOTMUX_DAEMON_IPC_BASE_PORT: '12345', BOTMUX_OTHER_TOKEN: 'synthetic' };
    const selected = externalParentEnv(fence, 'system');
    expect(selected.BOTMUX_TMUX_FENCE_ROOTS).toBe(fence.BOTMUX_TMUX_FENCE_ROOTS);
    expect(selected.BOTMUX_HC_BIN).toBe(fence.BOTMUX_HC_BIN);
    expect(selected.BOTMUX_DAEMON_IPC_BASE_PORT).toBe(fence.BOTMUX_DAEMON_IPC_BASE_PORT);
    expect(selected.BOTMUX_OTHER_TOKEN).toBeUndefined();
    expect(externalParentEnv({ ...fence, BOTMUX_FENCED_RUN: '0' }, 'system').BOTMUX_HC_BIN).toBeUndefined();
  });
});
