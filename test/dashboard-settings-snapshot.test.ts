import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchCardBrandLabelEnabled } from '../src/dashboard/web/bot-defaults.js';
import { acceptDashboardSettingsSnapshot, cachedCardBrandLabelEnabled } from '../src/dashboard/web/settings-snapshot.js';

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
});
