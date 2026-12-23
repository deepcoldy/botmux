import { describe, expect, it } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import {
  listenerPreflightProblem,
  MAX_LISTENER_PREFLIGHT_PROMPT_BYTES,
  normalizeListenerPreflight,
  supportsListenerPreflight,
} from '../src/services/message-listener-preflight-config.js';

describe('listener screening settings', () => {
  it.each([[undefined], [null], [[]], ['enabled'], [1]])('ignores non-object settings %j', value => {
    expect(normalizeListenerPreflight(value)).toBeUndefined();
  });

  it.each([undefined, null, false, 'true', 1])('requires a boolean true to enable screening (%j)', enabled => {
    expect(normalizeListenerPreflight({ enabled, prompt: '  accept a report\n' }))
      .toEqual({ enabled: false, prompt: 'accept a report' });
  });

  it('keeps an off draft and rejects a blank enabled prompt', () => {
    expect(normalizeListenerPreflight({ enabled: true, prompt: 123 })).toEqual({ enabled: true, prompt: '' });
    expect(listenerPreflightProblem({ enabled: false, prompt: '' })).toBeUndefined();
    expect(listenerPreflightProblem({ enabled: true, prompt: ' \n\t' })).toBe('preflight_prompt_required');
  });

  it('limits the screening prompt in UTF-8 bytes', () => {
    const limit = MAX_LISTENER_PREFLIGHT_PROMPT_BYTES;
    const prompt = '图'.repeat(Math.floor(limit / 3)) + 'x'.repeat(limit % 3);
    expect(listenerPreflightProblem({ enabled: true, prompt })).toBeUndefined();
    expect(listenerPreflightProblem({ enabled: true, prompt: prompt + 'x' })).toBe('preflight_prompt_too_large');
    expect(listenerPreflightProblem({ enabled: false, prompt: prompt + 'x' })).toBe('preflight_prompt_too_large');
  });
});

describe('listener screening launch scope', () => {
  const supports = (launch: Record<string, unknown>) =>
    supportsListenerPreflight({ cliId: 'codex', ...launch } as BotConfig);

  it.each(['codex', 'codex-app'])('supports standard local %s', cliId => {
    expect(supports({ cliId })).toBe(true);
  });

  it.each([undefined, 'tmux', 'hc', 'herdr'])('supports the local backend %s', backendType => {
    expect(supports({ backendType })).toBe(true);
  });

  it.each([
    ['another CLI', { cliId: 'claude' }],
    ['API-only mode', { apiOnly: true }],
    ['wrapper', { wrapperCli: 'wrapper' }],
    ['launch mode', { cliLaunchMode: 'shell' }],
    ['pinned runtime', { cliRuntime: {} }],
    ['override path', { cliPathOverride: '/example/codex' }],
    ['override config dir', { cliConfigDir: '/example/config' }],
    ['profile on a different adapter', { cliId: 'codex-app', codexProfile: 'example' }],
    ['profile with wrapper', { wrapperCli: 'wrapper', codexProfile: 'example' }],
    ['existing app server', { existingAppServer: {} }],
    ['instance pool', { codexInstancePool: { enabled: true } }],
    ['isolated auth', { codexAuthSync: 'isolated' }],
    ['trigger user auth', { triggerUserAuth: { enabled: true } }],
    ['startup commands', { startupCommands: ['true'] }],
    ['remote runner', { backendType: 'remote-runner' }],
    ['remote backend', { backendType: 'riff' }],
  ] as const)('rejects %s', (_name, launch) => {
    expect(supports(launch)).toBe(false);
  });

  it('allows a native Codex bot to screen with its profile', () => {
    expect(supports({ backendType: 'tmux', codexProfile: 'example' })).toBe(true);
  });

  it('allows inactive overrides that leave the standard host in use', () => {
    expect(supports({ codexInstancePool: { enabled: false }, triggerUserAuth: { enabled: false }, startupCommands: [] })).toBe(true);
  });
});
