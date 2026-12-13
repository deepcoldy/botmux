import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  latestDisableCliBypassForRespawn,
  latestQoderLaunchPatchForRespawn,
  latestQoderPermissionModeForRespawn,
} from '../src/core/worker-pool.js';
import * as botRegistry from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';

// Daemon-side carriers for `/restart` and parked-worker recovery. A Qoder mode
// edited after fork must ride the respawn patch; a session pinned to Qoder must
// keep its frozen safe mode even after the Bot default CLI moves away.
describe('qoder respawn carriers', () => {
  afterEach(() => vi.restoreAllMocks());

  const makeSession = (overrides: Record<string, unknown> = {}, sessionOverrides: Record<string, unknown> = {}): DaemonSession => ({
    larkAppId: 'cli_qoder_carrier',
    session: { sessionId: 's1', cliId: 'qodercli', ...sessionOverrides },
    ...overrides,
  } as unknown as DaemonSession);

  const mockBot = (config: Record<string, unknown>) => {
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_qoder_carrier', ...config },
    } as any);
  };

  it('carries the live mode for a qoder bot and null when unset (clear stale snapshot)', () => {
    mockBot({ cliId: 'qodercli', qoderPermissionMode: 'acceptEdits', disableCliBypass: false });
    expect(latestQoderPermissionModeForRespawn(makeSession())).toBe('acceptEdits');
    expect(latestDisableCliBypassForRespawn(makeSession())).toBe(false);

    mockBot({ cliId: 'qodercli', disableCliBypass: true });
    expect(latestQoderPermissionModeForRespawn(makeSession())).toBeNull();
    expect(latestDisableCliBypassForRespawn(makeSession())).toBe(true);
  });

  it('returns no patch for a non-qoder session so the IPC shape stays unchanged', () => {
    mockBot({ cliId: 'claude-code', qoderPermissionMode: 'dontAsk' });
    const ds = makeSession({ session: { sessionId: 's1', cliId: 'claude-code' } });
    expect(latestQoderPermissionModeForRespawn(ds)).toBeUndefined();
    expect(latestDisableCliBypassForRespawn(ds)).toBeUndefined();
    expect(latestQoderLaunchPatchForRespawn(ds)).toEqual({});
  });

  it('preserves the frozen qoder mode for a pinned qoder session after the Bot default CLI switches away', () => {
    // Bot default is now claude-code and the bot-level qoder mode was dropped,
    // but this session is still pinned to qoder and its fork snapshot kept the mode.
    mockBot({ cliId: 'claude-code', disableCliBypass: false });
    const ds = makeSession({
      session: { sessionId: 's1', cliId: 'qodercli' },
      initConfig: { cliId: 'qodercli', qoderPermissionMode: 'acceptEdits', disableCliBypass: false },
    });
    expect(latestQoderPermissionModeForRespawn(ds)).toBe('acceptEdits');
    const patch = latestQoderLaunchPatchForRespawn(ds);
    expect(patch.qoderPermissionMode).toBe('acceptEdits');
    expect(patch.disableCliBypass).toBe(false);
  });

  it('does not fall back to the snapshot when the qoder bot still defaults to qoder and mode is unset', () => {
    mockBot({ cliId: 'qodercli', disableCliBypass: false });
    const ds = makeSession({
      initConfig: { qoderPermissionMode: 'yolo' },
    });
    expect(latestQoderPermissionModeForRespawn(ds)).toBeNull();
  });

  it('uses the persisted session startup mode after a daemon restart loses initConfig', () => {
    // Bot default moved off qoder; in-memory initConfig is gone after restart,
    // but the session record persisted the adopted acceptEdits mode.
    mockBot({ cliId: 'claude-code', disableCliBypass: false });
    const ds = makeSession({}, { qoderStartupMode: 'acceptEdits' });
    expect((ds as any).initConfig).toBeUndefined();
    expect(latestQoderPermissionModeForRespawn(ds)).toBe('acceptEdits');
    expect(latestQoderLaunchPatchForRespawn(ds).qoderPermissionMode).toBe('acceptEdits');
  });

  it('keeps the worker snapshot (undefined) when a pinned session has no surviving mode authority', () => {
    mockBot({ cliId: 'claude-code', disableCliBypass: false });
    const ds = makeSession(); // no initConfig, no persisted qoderStartupMode
    expect(latestQoderPermissionModeForRespawn(ds)).toBeUndefined();
    expect(latestQoderLaunchPatchForRespawn(ds)).toEqual({});
  });

  it('returns undefined when the bot lookup throws (worker keeps its snapshot)', () => {
    vi.spyOn(botRegistry, 'getBot').mockImplementation(() => { throw new Error('bot_not_found'); });
    expect(latestQoderPermissionModeForRespawn(makeSession())).toBeUndefined();
    expect(latestDisableCliBypassForRespawn(makeSession())).toBeUndefined();
  });
});
