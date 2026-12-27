import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchCardBrandLabelEnabled } from '../src/dashboard/web/bot-defaults.js';
import {
  acceptDashboardSettingsRead,
  acceptDashboardSettingsSnapshot,
  beginDashboardSettingsRead,
  cachedCardBrandLabelEnabled,
  getDashboardPersonalSubstituteTargetEpoch,
} from '../src/dashboard/web/settings-snapshot.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('dashboard settings first-screen snapshot', () => {
  it('reuses shell auth state without a second settings request', async () => {
    acceptDashboardSettingsSnapshot({ cardBrandLabel: false });
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    expect(await fetchCardBrandLabelEnabled()).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it('refreshes immediately on a settings write and eventually expires', () => {
    acceptDashboardSettingsSnapshot({ cardBrandLabel: false }, 1_000);
    expect(cachedCardBrandLabelEnabled(1_001)).toBe(false);
    acceptDashboardSettingsSnapshot({ cardBrandLabel: true }, 1_002);
    expect(cachedCardBrandLabelEnabled(1_003)).toBe(true);
    expect(cachedCardBrandLabelEnabled(Number.MAX_SAFE_INTEGER)).toBeUndefined();
  });

  it('commits only the newest settings read', () => {
    const older = beginDashboardSettingsRead();
    const newer = beginDashboardSettingsRead();
    expect(acceptDashboardSettingsRead({ cardBrandLabel: true }, older)).toBe(false);
    expect(acceptDashboardSettingsRead({ cardBrandLabel: false }, newer)).toBe(true);
    expect(cachedCardBrandLabelEnabled()).toBe(false);
  });

  it('returns the confirmed write instead of an older in-flight GET', async () => {
    acceptDashboardSettingsSnapshot({ cardBrandLabel: true }, Date.now() - 60_000);
    let resolveResponse!: (value: Response) => void;
    const request = vi.fn(() => new Promise<Response>(resolve => { resolveResponse = resolve; }));
    vi.stubGlobal('fetch', request);

    const reading = fetchCardBrandLabelEnabled();
    await Promise.resolve();
    acceptDashboardSettingsSnapshot({ cardBrandLabel: false });
    resolveResponse({
      ok: true,
      json: async () => ({ settings: { cardBrandLabel: true } }),
    } as Response);

    expect(await reading).toBe(false);
    expect(cachedCardBrandLabelEnabled()).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(['http503', 'network'] as const)('uses the confirmed snapshot when an older GET fails with %s', async kind => {
    acceptDashboardSettingsSnapshot({ cardBrandLabel: true }, Date.now() - 60_000);
    let settle!: () => void;
    const request = vi.fn(() => new Promise<Response>((resolve, reject) => {
      settle = () => {
        if (kind === 'network') reject(new TypeError('connection lost'));
        else resolve({ ok: false, status: 503, json: async () => ({}) } as Response);
      };
    }));
    vi.stubGlobal('fetch', request);

    const reading = fetchCardBrandLabelEnabled();
    await Promise.resolve();
    acceptDashboardSettingsSnapshot({ cardBrandLabel: false });
    settle();

    await expect(reading).resolves.toBe(false);
    expect(cachedCardBrandLabelEnabled()).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps the target epoch stable across same-target reads and writes', () => {
    acceptDashboardSettingsSnapshot({ personalSubstitute: { targetBotAppId: 'cli_a', revision: 'r1' } });
    const started = getDashboardPersonalSubstituteTargetEpoch();

    acceptDashboardSettingsSnapshot({ cardBrandLabel: true });
    expect(getDashboardPersonalSubstituteTargetEpoch()).toBe(started);
    acceptDashboardSettingsSnapshot({ personalSubstitute: { targetBotAppId: 'cli_a', revision: 'r2' } });
    expect(getDashboardPersonalSubstituteTargetEpoch()).toBe(started);
    const read = beginDashboardSettingsRead();
    expect(acceptDashboardSettingsRead({
      personalSubstitute: { targetBotAppId: 'cli_a', revision: 'r3' },
    }, read)).toBe(true);
    expect(getDashboardPersonalSubstituteTargetEpoch()).toBe(started);

    acceptDashboardSettingsSnapshot({ personalSubstitute: { targetBotAppId: 'cli_b', revision: 'r4' } });
    const switched = getDashboardPersonalSubstituteTargetEpoch();
    expect(switched).not.toBe(started);
    acceptDashboardSettingsSnapshot({ personalSubstitute: { targetBotAppId: 'cli_b', revision: 'r5' } });
    expect(getDashboardPersonalSubstituteTargetEpoch()).toBe(switched);
  });

  it('does not reuse the original target epoch after an A-B-A parent sequence', () => {
    acceptDashboardSettingsSnapshot({ personalSubstitute: { targetBotAppId: 'cli_a' } });
    const started = getDashboardPersonalSubstituteTargetEpoch();
    acceptDashboardSettingsSnapshot({ personalSubstitute: { targetBotAppId: 'cli_b' } });
    acceptDashboardSettingsSnapshot({ personalSubstitute: { targetBotAppId: 'cli_a' } });
    expect(getDashboardPersonalSubstituteTargetEpoch()).not.toBe(started);
  });
});
