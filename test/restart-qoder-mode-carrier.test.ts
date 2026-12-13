import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  adoptParkedQoderLaunchPatch,
  commitAdoptedQoderStartupMode,
  latestDisableCliBypassForRespawn,
  latestQoderLaunchPatchForRespawn,
  latestQoderPermissionModeForRespawn,
  qoderForkInitFields,
  resolveQoderModeForFork,
} from '../src/core/worker-pool.js';
import * as sessionStoreMod from '../src/services/session-store.js';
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

describe('qoder cold-fork mode resolution', () => {
  afterEach(() => vi.restoreAllMocks());
  const dsWith = (extra: Record<string, unknown> = {}): DaemonSession => ({
    larkAppId: 'cli_qoder_carrier',
    session: { sessionId: 's1', cliId: 'qodercli' },
    ...extra,
  } as unknown as DaemonSession);

  it('prefers live bot config for a qoder fork', () => {
    const ds = dsWith();
    expect(resolveQoderModeForFork(ds, { cliId: 'qodercli', qoderPermissionMode: 'auto' } as any, 'qodercli')).toBe('auto');
  });

  it('falls back to the persisted session mode after the bot default moves off qoder', () => {
    const ds = dsWith({ session: { sessionId: 's1', cliId: 'qodercli', qoderStartupMode: 'acceptEdits' } });
    expect(resolveQoderModeForFork(ds, { cliId: 'claude-code' } as any, 'qodercli')).toBe('acceptEdits');
    const fields = qoderForkInitFields(ds, { cliId: 'claude-code' } as any, 'qodercli', false);
    expect(fields.qoderPermissionMode).toBe('acceptEdits');
  });

  it('falls back to frozen initConfig when no persisted session field exists', () => {
    const ds = dsWith({ initConfig: { qoderPermissionMode: 'dontAsk' } });
    expect(resolveQoderModeForFork(ds, { cliId: 'claude-code' } as any, 'qodercli')).toBe('dontAsk');
  });

  it('returns undefined for non-qoder forks or a qoder bot with no configured mode', () => {
    const ds = dsWith();
    expect(resolveQoderModeForFork(ds, { cliId: 'qodercli' } as any, 'claude-code')).toBeUndefined();
    expect(resolveQoderModeForFork(ds, { cliId: 'qodercli' } as any, 'qodercli')).toBeUndefined();
    expect(qoderForkInitFields(ds, { cliId: 'qodercli' } as any, 'qodercli', false)).toEqual({});
  });
});

describe('commitAdoptedQoderStartupMode', () => {
  afterEach(() => vi.restoreAllMocks());
  const ds = () => ({
    larkAppId: 'cli_qoder_carrier',
    session: { sessionId: 's1', cliId: 'qodercli' },
  } as unknown as DaemonSession);

  it('advances the durable stamp on successful adoption and clears on null', () => {
    const update = vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds();
    commitAdoptedQoderStartupMode(d, 'acceptEdits');
    expect(d.session.qoderStartupMode).toBe('acceptEdits');
    expect(update).toHaveBeenCalledTimes(1);
    commitAdoptedQoderStartupMode(d, null);
    expect(d.session.qoderStartupMode).toBeUndefined();
  });

  it('rolls the in-memory stamp back and does not throw when the session write fails', () => {
    vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => { throw new Error('sqlite busy'); });
    const d = ds();
    d.session.qoderStartupMode = 'yolo';
    // The commit runs after an IPC delivery was already accepted: a durability
    // write failure must not surface as a delivery failure (which would kill a
    // healthy worker or trigger a duplicate dispatch). Memory rolls back to the
    // last durable value so it agrees with disk.
    expect(() => commitAdoptedQoderStartupMode(d, 'acceptEdits')).not.toThrow();
    expect(d.session.qoderStartupMode).toBe('yolo');
  });

  it('is a no-op when the mode is unchanged', () => {
    const update = vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds();
    d.session.qoderStartupMode = 'auto';
    commitAdoptedQoderStartupMode(d, 'auto');
    expect(update).not.toHaveBeenCalled();
  });
});

describe('adoptParkedQoderLaunchPatch commit point', () => {
  afterEach(() => vi.restoreAllMocks());
  const parkedDs = (sessionOverrides: Record<string, unknown> = {}, initConfig: Record<string, unknown> = {}) => ({
    larkAppId: 'cli_qoder_carrier',
    session: { sessionId: 's1', cliId: 'qodercli', ...sessionOverrides },
    initConfig: { cliId: 'qodercli', qoderPermissionMode: 'yolo', ...initConfig },
  } as unknown as DaemonSession);

  it('mirrors the live mode into initConfig and advances the durable stamp', () => {
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_qoder_carrier', cliId: 'qodercli', qoderPermissionMode: 'acceptEdits', disableCliBypass: false },
    } as any);
    const update = vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = parkedDs({ qoderStartupMode: 'yolo' });

    adoptParkedQoderLaunchPatch(d);

    expect(d.initConfig.qoderPermissionMode).toBe('acceptEdits');
    expect(d.session.qoderStartupMode).toBe('acceptEdits');
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('commits an explicit null clear', () => {
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_qoder_carrier', cliId: 'qodercli', disableCliBypass: false },
    } as any);
    const update = vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = parkedDs({ qoderStartupMode: 'yolo' });

    adoptParkedQoderLaunchPatch(d);

    // null is the explicit clear: the snapshot field becomes undefined.
    expect(d.initConfig.qoderPermissionMode).toBeUndefined();
    expect(d.session.qoderStartupMode).toBeUndefined();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('leaves the prior stamp and initConfig untouched when the patch has no qoder key (non-qoder)', () => {
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_qoder_carrier', cliId: 'claude-code' },
    } as any);
    const update = vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = parkedDs({ cliId: 'claude-code', qoderStartupMode: 'yolo' }, { cliId: 'claude-code', qoderPermissionMode: 'yolo' });

    adoptParkedQoderLaunchPatch(d);

    expect(d.initConfig.qoderPermissionMode).toBe('yolo');
    expect(d.session.qoderStartupMode).toBe('yolo');
    expect(update).not.toHaveBeenCalled();
  });
});
