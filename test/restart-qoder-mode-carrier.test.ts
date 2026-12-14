import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  adoptParkedQoderLaunchPatch,
  confirmAdoptedQoderStartupMode,
  discardQoderStartupModeIntent,
  latestDisableCliBypassForRespawn,
  latestQoderLaunchPatchForRespawn,
  latestQoderPermissionModeForRespawn,
  qoderForkInitFields,
  resolveQoderModeForFork,
  sessionQoderStartupAuthority,
  stageQoderStartupModeIntent,
} from '../src/core/worker-pool.js';
import { mergeQoderStartupAuthority } from '../src/services/qoder-permission-mode.js';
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

describe('Qoder confirmation durability', () => {
  afterEach(() => vi.restoreAllMocks());
  const ds = () => ({
    larkAppId: 'cli_qoder_carrier',
    session: { sessionId: 's1', cliId: 'qodercli' },
  } as unknown as DaemonSession);

  it('advances the confirmed stamp by token and clears on an explicit null', () => {
    const update = vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds();
    const id = stageQoderStartupModeIntent(d, 'acceptEdits');
    confirmAdoptedQoderStartupMode(d, 'acceptEdits', id);
    expect(d.session.qoderStartupMode).toBe('acceptEdits');
    const clearId = stageQoderStartupModeIntent(d, null);
    confirmAdoptedQoderStartupMode(d, null, clearId);
    expect(d.session.qoderStartupMode).toBeUndefined();
    expect(update).toHaveBeenCalledTimes(4);
  });

  it('does not throw and never rolls a safer accepted baseline back to yolo on confirm write failure', () => {
    // Stage write succeeds (durable intent), the confirm write then fails.
    const update = vi.spyOn(sessionStoreMod, 'updateSession');
    update.mockImplementation(() => undefined as any);
    const d = ds();
    d.session.qoderStartupMode = 'yolo';
    const seq = stageQoderStartupModeIntent(d, 'acceptEdits');
    update.mockImplementation(() => { throw new Error('sqlite busy'); });
    expect(() => confirmAdoptedQoderStartupMode(d, 'acceptEdits', seq)).not.toThrow();
    // Optimistic baseline stays the safer mode...
    expect(d.session.qoderStartupMode).toBe('acceptEdits');
    // ...and the staged intent remains as the durable fail-closed authority.
    expect(d.session.qoderStartupModeIntents?.some(i => i.id === seq && i.mode === 'acceptEdits')).toBe(true);
    expect(sessionQoderStartupAuthority(d)).toBe('acceptEdits');
  });
});

describe('Qoder startup pending/confirmed safety state machine', () => {
  afterEach(() => vi.restoreAllMocks());
  const ds = (session: Record<string, unknown> = {}) => ({
    larkAppId: 'cli_qoder_carrier',
    session: { sessionId: 's1', cliId: 'qodercli', ...session },
  } as unknown as DaemonSession);

  it('merges a safer outstanding intent over an old yolo confirmed authority', () => {
    expect(mergeQoderStartupAuthority('yolo', 'acceptEdits')).toBe('acceptEdits');
    const d = ds({
      qoderStartupMode: 'yolo',
      qoderStartupModeIntents: [{ id: 1, mode: 'acceptEdits' }],
    });
    expect(sessionQoderStartupAuthority(d)).toBe('acceptEdits');
  });

  it('refuses to promote an unconfirmed yolo intent over a safe confirmed mode', () => {
    expect(mergeQoderStartupAuthority('acceptEdits', 'yolo')).toBe('acceptEdits');
    const d = ds({
      qoderStartupMode: 'acceptEdits',
      qoderStartupModeIntents: [{ id: 1, mode: 'yolo' }],
    });
    expect(sessionQoderStartupAuthority(d)).toBe('acceptEdits');
  });

  it('resolves to the stricter of two conflicting non-yolo intents', () => {
    expect(mergeQoderStartupAuthority('auto', 'default')).toBe('default');
    expect(mergeQoderStartupAuthority('default', 'auto')).toBe('default');
  });

  it('uses the confirmed authority verbatim once the pending intent is cleared', () => {
    expect(mergeQoderStartupAuthority('dontAsk', undefined)).toBe('dontAsk');
  });

  it('stages a durable intent and confirms it by token at the receipt boundary', () => {
    const update = vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds({ qoderStartupMode: 'yolo' });
    const id = stageQoderStartupModeIntent(d, 'acceptEdits');
    expect(d.session.qoderStartupModeIntents).toEqual([{ id, mode: 'acceptEdits' }]);
    // Even before confirm, the recovery authority is the safer intent.
    expect(sessionQoderStartupAuthority(d)).toBe('acceptEdits');
    confirmAdoptedQoderStartupMode(d, 'acceptEdits', id);
    expect(d.session.qoderStartupMode).toBe('acceptEdits');
    expect(d.session.qoderStartupConfirmedSeq).toBe(id);
    expect(d.session.qoderStartupModeIntents).toEqual([]);
    expect(sessionQoderStartupAuthority(d)).toBe('acceptEdits');
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('discarding an unknown token is a no-op and never touches other intents', () => {
    vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds({ qoderStartupMode: 'acceptEdits' });
    const id = stageQoderStartupModeIntent(d, 'yolo');
    discardQoderStartupModeIntent(d, 9999);
    expect(d.session.qoderStartupModeIntents).toEqual([{ id, mode: 'yolo' }]);
  });

  it('multi-intent: overlapping safe + permissive intents merge to the strictest', () => {
    vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds({ qoderStartupMode: 'yolo' });
    const safeId = stageQoderStartupModeIntent(d, 'acceptEdits');
    const looseId = stageQoderStartupModeIntent(d, 'yolo');
    expect(sessionQoderStartupAuthority(d)).toBe('acceptEdits');
    // The newer permissive operation is provably never sent: discard only it.
    discardQoderStartupModeIntent(d, looseId);
    expect(d.session.qoderStartupModeIntents).toEqual([{ id: safeId, mode: 'acceptEdits' }]);
    expect(sessionQoderStartupAuthority(d)).toBe('acceptEdits');
    // The older safe operation's late receipt still settles by its own token.
    confirmAdoptedQoderStartupMode(d, 'acceptEdits', safeId);
    expect(d.session.qoderStartupMode).toBe('acceptEdits');
    expect(d.session.qoderStartupModeIntents).toEqual([]);
  });

  it('multi-intent: a newer permissive stage cannot overwrite an older safe intent', () => {
    vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds({ qoderStartupMode: 'yolo' });
    stageQoderStartupModeIntent(d, 'acceptEdits');
    stageQoderStartupModeIntent(d, 'yolo');
    expect(sessionQoderStartupAuthority(d)).toBe('acceptEdits');
  });

  it('lifecycle: a newer confirmed adoption reaps older outstanding intents', () => {
    vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds({ qoderStartupMode: 'yolo' });
    // Old acceptEdits init is still unresolved.
    stageQoderStartupModeIntent(d, 'acceptEdits');
    // Two later explicit yolo adoptions are confirmed at real boundaries.
    const yolo2 = stageQoderStartupModeIntent(d, 'yolo');
    confirmAdoptedQoderStartupMode(d, 'yolo', yolo2);
    expect(d.session.qoderStartupMode).toBe('yolo');
    expect(d.session.qoderStartupModeIntents?.some(i => i.mode === 'acceptEdits')).toBe(false);
    const yolo3 = stageQoderStartupModeIntent(d, 'yolo');
    confirmAdoptedQoderStartupMode(d, 'yolo', yolo3);
    // The explicit newer choice now takes effect; the stale safe pin is retired.
    expect(d.session.qoderStartupMode).toBe('yolo');
    expect(d.session.qoderStartupConfirmedSeq).toBe(yolo3);
    expect(sessionQoderStartupAuthority(d)).toBe('yolo');
  });

  it('CAS: a late same-generation init receipt cannot overwrite a newer safer restart', () => {
    vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds({ qoderStartupMode: 'acceptEdits' });
    // Old tracked init (yolo) stages identity 1 and its receipt is delayed.
    const oldInitSeq = stageQoderStartupModeIntent(d, 'yolo');
    // A same-worker in-place /restart (worker generation unchanged) adopts
    // acceptEdits with a newer identity and confirms it.
    const restartSeq = stageQoderStartupModeIntent(d, 'acceptEdits');
    expect(restartSeq).toBeGreaterThan(oldInitSeq);
    confirmAdoptedQoderStartupMode(d, 'acceptEdits', restartSeq);
    expect(d.session.qoderStartupMode).toBe('acceptEdits');
    // The old init's late receipt now arrives carrying yolo.
    confirmAdoptedQoderStartupMode(d, 'yolo', oldInitSeq);
    expect(d.session.qoderStartupMode).toBe('acceptEdits');
    expect(sessionQoderStartupAuthority(d)).toBe('acceptEdits');
  });

  it('token-scoped discard removes only that intent and preserves overlapping ones', () => {
    vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds({ qoderStartupMode: 'acceptEdits' });
    const oldSeq = stageQoderStartupModeIntent(d, 'yolo');
    const newSeq = stageQoderStartupModeIntent(d, 'acceptEdits');
    discardQoderStartupModeIntent(d, oldSeq);
    expect(d.session.qoderStartupModeIntents).toEqual([{ id: newSeq, mode: 'acceptEdits' }]);
    discardQoderStartupModeIntent(d, newSeq);
    expect(d.session.qoderStartupModeIntents).toEqual([]);
  });

  it('mandatory stage: a durable write failure throws and rolls the intent/counter back', () => {
    vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => { throw new Error('sqlite busy'); });
    const d = ds({ qoderStartupMode: 'yolo' });
    expect(() => stageQoderStartupModeIntent(d, 'acceptEdits')).toThrow('sqlite busy');
    // No intent left behind; the counter rolls back to its pre-stage value (0).
    expect(d.session.qoderStartupModeIntents ?? []).toEqual([]);
    expect(d.session.qoderStartupIntentSeq ?? 0).toBe(0);
    expect(d.session.qoderStartupMode).toBe('yolo');
  });

  it('keeps an older safe intent after a newer intent is staged then discarded', () => {
    vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds({ qoderStartupMode: 'yolo' });
    const safeId = stageQoderStartupModeIntent(d, 'acceptEdits');
    const looseId = stageQoderStartupModeIntent(d, 'yolo');
    // Newer operation is definitively aborted (e.g. pre-send rejection).
    discardQoderStartupModeIntent(d, looseId);
    expect(sessionQoderStartupAuthority(d)).toBe('acceptEdits');
    // Older safe receipt still settles by its token even though it is not latest.
    confirmAdoptedQoderStartupMode(d, 'acceptEdits', safeId);
    expect(d.session.qoderStartupMode).toBe('acceptEdits');
    expect(sessionQoderStartupAuthority(d)).toBe('acceptEdits');
  });

  it('allocates monotonic identities across repeated stages', () => {
    vi.spyOn(sessionStoreMod, 'updateSession').mockImplementation(() => undefined as any);
    const d = ds();
    const a = stageQoderStartupModeIntent(d, 'default');
    const b = stageQoderStartupModeIntent(d, 'auto');
    const c = stageQoderStartupModeIntent(d, 'acceptEdits');
    expect(a).toBe(1);
    expect(b).toBe(2);
    expect(c).toBe(3);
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
