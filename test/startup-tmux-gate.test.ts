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
import { ensureDependencies, shouldHardFailStartupForMissingTmux } from '../src/setup/index.js';
import { ensureTmux } from '../src/setup/ensure-tmux.js';
import { ensureFonts } from '../src/setup/ensure-fonts.js';

vi.mock('../src/setup/ensure-tmux.js', () => ({ ensureTmux: vi.fn(async () => ({
  installed: false, freshInstall: false, binaryPresent: false, reason: 'tmux: command not found',
})) }));
vi.mock('../src/setup/ensure-fonts.js', () => ({
  ensureFonts: vi.fn(async () => ({ ready: [], failed: [] })), botmuxFontDir: vi.fn(),
}));
afterEach(() => { vi.restoreAllMocks(); vi.mocked(ensureTmux).mockClear(); vi.mocked(ensureFonts).mockClear(); });

describe('backend-aware dependency bootstrap', () => {
  it('neither probes, installs nor reports tmux when no configured bot uses it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await ensureDependencies({ tmuxRequired: false });
    expect(ensureTmux).not.toHaveBeenCalled();
    expect(ensureFonts).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  it('still checks tmux by default and when a bot needs it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await ensureDependencies();
    const report = await ensureDependencies({ tmuxRequired: true });
    expect(ensureTmux).toHaveBeenCalledTimes(2);
    expect(shouldHardFailStartupForMissingTmux({ ...base,
      tmuxInstalled: report.tmux.installed, tmuxBinaryPresent: report.tmux.binaryPresent === true })).toBe(true);
  });
});

const base = {
  tmuxInstalled: false,
  tmuxBinaryPresent: false,
  anyBotWantsTmux: true,
  ptyOptIn: false,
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

  it('does NOT hard-fail when the operator opted into the PTY escape hatch (BACKEND_TYPE=pty)', () => {
    expect(shouldHardFailStartupForMissingTmux({ ...base, ptyOptIn: true })).toBe(false);
  });

  it('PTY opt-in wins even with everything else pointing at hard-fail', () => {
    expect(
      shouldHardFailStartupForMissingTmux({
        tmuxInstalled: false,
        tmuxBinaryPresent: false,
        anyBotWantsTmux: true,
        ptyOptIn: true,
      }),
    ).toBe(false);
  });
});
