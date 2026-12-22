/**
 * shouldHardFailStartupForMissingTmux — PR#289 Option A startup hard-gate.
 *
 * The daemon-start hard-fail must fire ONLY when tmux is genuinely absent (a
 * deterministic, no-surviving-sessions condition) and a bot actually wants the
 * tmux backend and no PTY opt-in. A present-but-broken tmux (functional probe
 * flaked) must NOT block startup — it degrades via the per-session worker gate,
 * so a transient flake can't refuse to reattach live sessions (PR#249).
 *
 * Run:  pnpm vitest run test/startup-tmux-gate.test.ts
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { ensureDependencies, resolveTmuxRequired, shouldHardFailStartupForMissingTmux } from '../src/setup/index.js';
import { ensureTmux } from '../src/setup/ensure-tmux.js';
import { ensureFonts } from '../src/setup/ensure-fonts.js';
import { ensureHc } from '../src/setup/ensure-hc.js';

vi.mock('../src/setup/ensure-hc.js', () => ({
  HC_MIN_VERSION: [0, 1, 19],
  ensureHc: vi.fn(async () => ({ ok: true as const, bin: '/mock/herdr-core', version: 'hc 0.1.23' })),
  hcBinaryCandidates: vi.fn(() => []),
  hcBotmuxRoot: vi.fn(() => '/mock/botmux'),
  probeHcAvailability: vi.fn(),
}));

vi.mock('../src/setup/ensure-tmux.js', () => ({ ensureTmux: vi.fn(async () => ({
  installed: false, freshInstall: false, binaryPresent: false, reason: 'tmux: command not found',
})) }));
vi.mock('../src/setup/ensure-fonts.js', () => ({
  ensureFonts: vi.fn(async () => ({ ready: [], failed: [] })), botmuxFontDir: vi.fn(),
}));
afterEach(() => { vi.restoreAllMocks(); vi.mocked(ensureTmux).mockClear(); vi.mocked(ensureFonts).mockClear(); vi.mocked(ensureHc).mockClear(); });

describe('backend-aware dependency bootstrap', () => {
  it('neither probes, installs nor reports tmux when no configured bot uses it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await ensureDependencies({ tmuxRequired: false });
    expect(ensureTmux).not.toHaveBeenCalled();
    expect(ensureFonts).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  it('checks tmux and prepares hc as its automatic fallback', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await ensureDependencies();
    expect(ensureTmux).toHaveBeenCalledTimes(1);
    expect(ensureHc).toHaveBeenCalledTimes(1);
    expect(shouldHardFailStartupForMissingTmux({ ...base, hcAvailable: true })).toBe(false);

    vi.mocked(ensureHc).mockResolvedValueOnce({ ok: false, reason: 'offline' });
    const report = await ensureDependencies({ tmuxRequired: true });
    expect(shouldHardFailStartupForMissingTmux({ ...base,
      tmuxInstalled: report.tmux.installed, tmuxBinaryPresent: report.tmux.binaryPresent === true })).toBe(true);
  });
});

describe('resolveTmuxRequired (current bot config + stamped active sessions)', () => {
  it('skips the tmux probe only when neither bots nor active sessions resolve to tmux', () => {
    expect(resolveTmuxRequired([], [])).toBe(false);
    expect(resolveTmuxRequired(['pty'], ['pty', 'hc', undefined])).toBe(false);
  });

  it('requires tmux when any configured bot resolves to tmux', () => {
    expect(resolveTmuxRequired(['tmux'], [])).toBe(true);
    expect(resolveTmuxRequired(['pty', 'tmux'], ['pty'])).toBe(true);
  });

  it('requires tmux for active sessions stamped tmux after the current bots moved to pty/hc', () => {
    // Restart recovery honors the spawn-time session.backendType stamp
    // (getSessionPersistentBackendType precedence), so the on-demand gate must
    // count those historical rows or their cold-resume loses the tmux binary.
    expect(resolveTmuxRequired(['pty', 'hc'], ['tmux'])).toBe(true);
    expect(resolveTmuxRequired(['pty'], ['pty', 'tmux', 'hc'])).toBe(true);
  });

  it('keeps the historical always-probe posture when the session store cannot be read', () => {
    expect(resolveTmuxRequired([], null)).toBe(true);
    expect(resolveTmuxRequired(['pty'], null)).toBe(true);
  });
});

const base = {
  tmuxInstalled: false,
  tmuxBinaryPresent: false,
  anyBotWantsTmux: true,
  hcAvailable: false,
};

describe('shouldHardFailStartupForMissingTmux', () => {
  it('HARD-FAILS when tmux is genuinely absent and a bot wants tmux (the ops case)', () => {
    expect(shouldHardFailStartupForMissingTmux(base)).toBe(true);
  });

  it('does NOT hard-fail when tmux is functional', () => {
    expect(shouldHardFailStartupForMissingTmux({ ...base, tmuxInstalled: true })).toBe(false);
  });

  it('does NOT hard-fail when the binary is present but the probe flaked (graceful per-session gate, PR#249)', () => {
    expect(shouldHardFailStartupForMissingTmux({ ...base, tmuxBinaryPresent: true })).toBe(false);
  });

  it('does NOT hard-fail when no bot wants tmux (all pty/herdr/zellij)', () => {
    expect(shouldHardFailStartupForMissingTmux({ ...base, anyBotWantsTmux: false })).toBe(false);
  });

  it('does NOT hard-fail when the integrated hc fallback is available', () => {
    expect(shouldHardFailStartupForMissingTmux({ ...base, hcAvailable: true })).toBe(false);
  });

  it('hc availability wins even with everything else pointing at hard-fail', () => {
    expect(
      shouldHardFailStartupForMissingTmux({
        tmuxInstalled: false,
        tmuxBinaryPresent: false,
        anyBotWantsTmux: true,
        hcAvailable: true,
      }),
    ).toBe(false);
  });
});
