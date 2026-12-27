import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/adapters/backend/hc/cli-ops.js', () => ({
  hcTerminalName: (sessionId: string) => `bmx-${sessionId.slice(0, 8)}`,
  probeHcTerminal: vi.fn(() => 'missing'),
}));

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NativeStatusRelayWitness } from '../src/types.js';
import { probeHcTerminal, type HcTarget } from '../src/adapters/backend/hc/cli-ops.js';
import { HerdrBackend } from '../src/adapters/backend/herdr-backend.js';
import { RiffBackend } from '../src/adapters/backend/riff-backend.js';
import { TmuxPipeBackend } from '../src/adapters/backend/tmux-pipe-backend.js';
import { ZmxBackend } from '../src/adapters/backend/zmx-backend.js';
import * as zmxSetup from '../src/setup/ensure-zmx.js';
import {
  managedHerdrAgentName,
  resolveHcBackendGate,
  resolveTmuxBackendGate,
  resolveTmuxWithHcFallback,
  retireSupersededRecordedHerdrTarget,
  selectSessionBackend,
  type HcGateResolution,
  type TmuxGateResolution,
} from '../src/adapters/backend/session-backend-selector.js';

const SID = '9cfa0024-197d-4781-845b-c541dceb8980';
const TMUX_SESSION = 'bmx-9cfa0024';

function makeWitness(overrides?: {
  sessionId?: string;
  route?: Partial<NativeStatusRelayWitness['route']>;
}): NativeStatusRelayWitness {
  return {
    version: 1,
    larkAppId: 'cli_test_app',
    sessionId: overrides?.sessionId ?? SID,
    bootId: '11111111-1111-4111-8111-111111111111',
    route: {
      socketPath: '/tmp/bmx-root/tmux-501/botmux',
      sessionName: TMUX_SESSION,
      sessionId: '$1',
      paneId: '%1',
      serverPid: 4321,
      serverStartTicks: '100',
      ...overrides?.route,
    },
    relay: {
      pid: 5432,
      startTicks: '200',
      device: '1',
      inode: '2',
      sha256: 'a'.repeat(64),
      launchPlanDigest: 'b'.repeat(64),
      launchNonceDigest: 'c'.repeat(64),
    },
  };
}

describe('tmux nativeStatusRelayWitness scope and path-boundary enforcement', () => {
  it('allows a properly scoped named-socket relay reattachment (including equivalent trailing-slash root)', () => {
    const target = {
      backendType: 'tmux' as const,
      sessionName: TMUX_SESSION,
      socketName: 'botmux',
      socketRoot: '/tmp/bmx-root',
    };
    const witness = makeWitness({ route: { socketPath: '/tmp/bmx-root/tmux-501/botmux' } });

    const selected = selectSessionBackend({
      sessionId: SID,
      backendType: 'tmux',
      hasExistingSession: true,
      tmuxSocketName: 'botmux',
      tmuxSocketRoot: '/tmp/bmx-root/',
      persistentBackendTarget: target,
      nativeStatusRelayWitness: witness,
    });

    expect(selected.backend).toBeInstanceOf(TmuxPipeBackend);
    expect(selected.isTmuxMode).toBe(true);
    expect(selected.isPipeMode).toBe(true);
    expect(selected.isReattach).toBe(true);
    expect(selected.persistentBackendTarget).toBe(target);
  });

  it('allows a properly scoped default-server relay reattachment when basename is "default"', () => {
    const target = {
      backendType: 'tmux' as const,
      sessionName: TMUX_SESSION,
      socketRoot: '/tmp/bmx-root',
    };
    const witness = makeWitness({ route: { socketPath: '/tmp/bmx-root/tmux-501/default' } });

    const selected = selectSessionBackend({
      sessionId: SID,
      backendType: 'tmux',
      hasExistingSession: true,
      persistentBackendTarget: target,
      nativeStatusRelayWitness: witness,
    });

    expect(selected.backend).toBeInstanceOf(TmuxPipeBackend);
    expect(selected.isReattach).toBe(true);
    expect(selected.persistentBackendTarget).toBe(target);
  });

  it.each([
    {
      label: 'blank whitespace socketRoot',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'botmux', socketRoot: '   ' },
      tmuxSocketName: 'botmux',
      socketPath: '/tmp/bmx-root/tmux-501/botmux',
    },
    {
      label: 'untrimmed socketRoot',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'botmux', socketRoot: ' /tmp/bmx-root ' },
      tmuxSocketName: 'botmux',
      socketPath: '/tmp/bmx-root/tmux-501/botmux',
    },
    {
      label: 'relative socketRoot',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'botmux', socketRoot: 'tmp/bmx-root' },
      tmuxSocketName: 'botmux',
      socketPath: '/tmp/bmx-root/tmux-501/botmux',
    },
    {
      label: 'drifted caller tmuxSocketRoot',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'botmux', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: 'botmux',
      tmuxSocketRoot: '/tmp/other-root',
      socketPath: '/tmp/bmx-root/tmux-501/botmux',
    },
    {
      label: 'relative caller tmuxSocketRoot',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'botmux', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: 'botmux',
      tmuxSocketRoot: 'relative/root',
      socketPath: '/tmp/bmx-root/tmux-501/botmux',
    },
    {
      label: 'drifted tmuxSocketName (named vs different named)',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'botmux', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: 'other-sock',
      socketPath: '/tmp/bmx-root/tmux-501/botmux',
    },
    {
      label: 'drifted tmuxSocketName (named target vs default caller)',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'botmux', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: undefined,
      socketPath: '/tmp/bmx-root/tmux-501/botmux',
    },
    {
      label: 'drifted tmuxSocketName (default target vs named caller)',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: 'botmux',
      socketPath: '/tmp/bmx-root/tmux-501/default',
    },
    {
      label: 'unsafe socketName containing path traversal',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: '../evil', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: '../evil',
      socketPath: '/tmp/bmx-root/tmux-501/evil',
    },
    {
      label: 'unsafe socketName containing separator',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'a/b', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: 'a/b',
      socketPath: '/tmp/bmx-root/tmux-501/b',
    },
    {
      label: 'empty string socketName',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: '', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: '',
      socketPath: '/tmp/bmx-root/tmux-501/default',
    },
    {
      label: 'directory prefix collision (/tmp/bmx-root vs /tmp/bmx-root-evil)',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'botmux', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: 'botmux',
      socketPath: '/tmp/bmx-root-evil/tmux-501/botmux',
    },
    {
      label: 'path traversal via .. escaping socketRoot',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'botmux', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: 'botmux',
      socketPath: '/tmp/bmx-root/../other/tmux-501/botmux',
    },
    {
      label: 'socketPath equal to socketRoot itself',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'bmx-root', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: 'bmx-root',
      socketPath: '/tmp/bmx-root',
    },
    {
      label: 'relative witness socketPath',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'botmux', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: 'botmux',
      socketPath: 'tmux-501/botmux',
    },
    {
      label: 'basename mismatch for named socket',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketName: 'botmux', socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: 'botmux',
      socketPath: '/tmp/bmx-root/tmux-501/default',
    },
    {
      label: 'basename mismatch for default server',
      target: { backendType: 'tmux' as const, sessionName: TMUX_SESSION, socketRoot: '/tmp/bmx-root' },
      tmuxSocketName: undefined,
      socketPath: '/tmp/bmx-root/tmux-501/botmux',
    },
  ])('refuses unscoped witness reattachment on $label', ({ target, tmuxSocketName, tmuxSocketRoot, socketPath }) => {
    expect(() => selectSessionBackend({
      sessionId: SID,
      backendType: 'tmux',
      hasExistingSession: true,
      tmuxSocketName,
      tmuxSocketRoot,
      persistentBackendTarget: target,
      nativeStatusRelayWitness: makeWitness({ route: { socketPath } }),
    })).toThrow('Refusing unscoped native tmux relay reattachment');
  });
});

describe('tmux/hc fallback gate and unfrozen hc selection fail-closed semantics', () => {
  let runtimeDir: string;

  beforeEach(() => {
    vi.mocked(probeHcTerminal).mockReset().mockReturnValue('missing');
    runtimeDir = mkdtempSync(join(tmpdir(), 'bm-h-'));
    vi.stubEnv('XDG_RUNTIME_DIR', runtimeDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(runtimeDir, { recursive: true, force: true });
  });

  it('keeps resolveTmuxBackendGate closed without hc fallback when coldWithoutClient throws', () => {
    const probeFunctional = vi.fn(() => ({ ok: true as const }));
    const resolution = resolveTmuxBackendGate({
      probeSession: () => 'unknown',
      binaryOnPath: () => false,
      coldWithoutClient: () => { throw new Error('ps census failed'); },
      probeFunctional,
    });

    expect(resolution).toMatchObject({
      probe: 'unknown',
      available: false,
      hasExistingSession: false,
      existingSessionUnknown: false,
      hcFallbackAllowed: false,
    });
    expect(probeFunctional).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'exists'] as const)(
    'blocks hc fallback in resolveTmuxWithHcFallback whenever tmux.probe is %s even if hcFallbackAllowed is omitted',
    async (probe) => {
      const prepareHc = vi.fn(async () => ({ ok: true as const }));
      const hcCompatibility = vi.fn(() => undefined);
      const hc = vi.fn((): HcGateResolution => ({
        probe: 'missing',
        available: true,
        reason: '',
        hasExistingSession: false,
        existingSessionUnknown: false,
        target: { backendType: 'hc', sessionName: TMUX_SESSION, hcSession: 'botmux', socket: '/tmp/hc.sock' },
      }));

      const result = await resolveTmuxWithHcFallback({
        tmux: (): TmuxGateResolution => ({
          probe,
          available: false,
          reason: 'tmux status indeterminate',
          hasExistingSession: false,
          existingSessionUnknown: false,
        }),
        hcCompatibility,
        prepareHc,
        hc,
      });

      expect(result.action).toBe('unavailable');
      expect(result.action === 'unavailable' && result.reason).toContain('tmux：tmux status indeterminate');
      expect(result.action === 'unavailable' && result.reason).toContain('旧会话');
      expect(hcCompatibility).not.toHaveBeenCalled();
      expect(prepareHc).not.toHaveBeenCalled();
      expect(hc).not.toHaveBeenCalled();
    },
  );

  it('catches hcCompatibility, prepareHc, and hc() exceptions in resolveTmuxWithHcFallback while preserving tmux diagnosis', async () => {
    const tmuxMissing = (): TmuxGateResolution => ({
      probe: 'missing',
      available: false,
      reason: 'tmux ENOENT',
      hasExistingSession: false,
      existingSessionUnknown: false,
    });

    const compatThrown = await resolveTmuxWithHcFallback({
      tmux: tmuxMissing,
      hcCompatibility: () => { throw new Error('compat boom'); },
      prepareHc: async () => ({ ok: true as const }),
      hc: () => { throw new Error('should not reach hc'); },
    });
    expect(compatThrown).toEqual({
      action: 'unavailable',
      reason: 'tmux：tmux ENOENT；hc：compat boom',
    });

    const prepareRejected = await resolveTmuxWithHcFallback({
      tmux: tmuxMissing,
      prepareHc: async () => { throw new Error('download timed out'); },
      hc: () => { throw new Error('should not reach hc'); },
    });
    expect(prepareRejected).toEqual({
      action: 'unavailable',
      reason: 'tmux：tmux ENOENT；hc 自动准备：download timed out',
    });

    const hcThrown = await resolveTmuxWithHcFallback({
      tmux: tmuxMissing,
      prepareHc: async () => ({ ok: true as const }),
      hc: () => { throw new Error('hc probe crashed'); },
    });
    expect(hcThrown).toEqual({
      action: 'unavailable',
      reason: 'tmux：tmux ENOENT；hc：hc probe crashed',
    });
  });

  it('fails closed instead of cold-starting when unfrozen hc selection gets an unknown probe', () => {
    vi.mocked(probeHcTerminal).mockReturnValue('unknown');
    expect(() => selectSessionBackend({
      sessionId: SID,
      backendType: 'hc',
    })).toThrow(/hc terminal .* probe inconclusive/);
  });

  it('still cold-starts unfrozen hc selection on authoritative missing and honours frozen hasExistingSession', () => {
    vi.mocked(probeHcTerminal).mockReturnValue('missing');
    const cold = selectSessionBackend({ sessionId: SID, backendType: 'hc' });
    expect(cold.isReattach).toBe(false);

    vi.mocked(probeHcTerminal).mockReturnValue('unknown');
    const frozenCold = selectSessionBackend({
      sessionId: SID,
      backendType: 'hc',
      hasExistingSession: false,
    });
    expect(frozenCold.isReattach).toBe(false);
  });
});

describe('persistent target and required backend configuration validation', () => {
  let runtimeDir: string;

  beforeEach(() => {
    vi.mocked(probeHcTerminal).mockReset().mockReturnValue('missing');
    runtimeDir = mkdtempSync(join(tmpdir(), 'bm-c-'));
    vi.stubEnv('XDG_RUNTIME_DIR', runtimeDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(runtimeDir, { recursive: true, force: true });
  });

  it.each([
    { label: 'relative socket filename', target: { backendType: 'hc' as const, sessionName: TMUX_SESSION, hcSession: 'botmux', socket: 'botmux.sock' } },
    { label: 'relative dot-slash socket', target: { backendType: 'hc' as const, sessionName: TMUX_SESSION, hcSession: 'botmux', socket: './hc/botmux.sock' } },
    { label: 'whitespace-only socket', target: { backendType: 'hc' as const, sessionName: TMUX_SESSION, hcSession: 'botmux', socket: '   ' } },
    { label: 'NUL-containing socket', target: { backendType: 'hc' as const, sessionName: TMUX_SESSION, hcSession: 'botmux', socket: '/tmp/hc\0.sock' } },
    { label: 'whitespace-only sessionName', target: { backendType: 'hc' as const, sessionName: '   ', hcSession: 'botmux', socket: '/tmp/hc.sock' } },
    { label: 'whitespace-only hcSession', target: { backendType: 'hc' as const, sessionName: TMUX_SESSION, hcSession: '   ', socket: '/tmp/hc.sock' } },
  ])('rejects invalid recorded hc target ($label) before resolveHcBackendGate touches hcCoreAbsent', ({ target }) => {
    const freshCore = { hcSession: 'botmux', socket: join(runtimeDir, 'herdr-core', 'botmux.sock') };
    const coreUnreachable = vi.fn(() => null);
    const probe = vi.fn(() => 'missing' as const);

    const resolution = resolveHcBackendGate({
      sessionId: SID,
      recorded: target,
      availability: () => ({ ok: true }),
      defaultCore: () => freshCore,
      coreUnreachable,
      probe,
    });

    expect(resolution.available).toBe(true);
    expect(resolution.target).toEqual({
      backendType: 'hc',
      sessionName: TMUX_SESSION,
      ...freshCore,
    });
    // Only the validated default core was checked — the malformed recorded socket never entered coreUnreachable/hcCoreAbsent.
    expect(coreUnreachable).toHaveBeenCalledTimes(1);
    expect(coreUnreachable).toHaveBeenCalledWith(freshCore);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(resolution.target);
  });

  it('trims valid padded recorded hc target fields instead of discarding them', () => {
    const recorded: HcTarget = {
      backendType: 'hc',
      sessionName: ` ${TMUX_SESSION} `,
      hcSession: ' botmux ',
      socket: ' /run/recorded/herdr-core/botmux.sock ',
    };

    const selected = selectSessionBackend({
      sessionId: SID,
      backendType: 'hc',
      persistentBackendTarget: recorded,
      hasExistingSession: true,
    });

    expect(selected.persistentBackendTarget).toEqual({
      backendType: 'hc',
      sessionName: TMUX_SESSION,
      hcSession: 'botmux',
      socket: '/run/recorded/herdr-core/botmux.sock',
    });
  });

  it('skips blank or whitespace-only recorded Herdr coordinates in retire and select without probing empty names', () => {
    const probeAgent = vi.spyOn(HerdrBackend, 'probeAgent').mockReturnValue('exists');
    const killAgent = vi.spyOn(HerdrBackend, 'killAgent').mockImplementation(() => {});
    const probeSession = vi.spyOn(HerdrBackend, 'probeSession').mockReturnValue('missing');
    const hasSession = vi.spyOn(HerdrBackend, 'hasSession').mockReturnValue(false);
    const hasAgent = vi.spyOn(HerdrBackend, 'hasAgent').mockReturnValue(false);

    const badTargets = [
      { backendType: 'herdr' as const, sessionName: '   ', agentName: managedHerdrAgentName(SID) },
      { backendType: 'herdr' as const, sessionName: '', agentName: managedHerdrAgentName(SID) },
      { backendType: 'herdr' as const, sessionName: 'old-host', agentName: '   ' },
    ];

    for (const persistentBackendTarget of badTargets) {
      expect(() => retireSupersededRecordedHerdrTarget({
        sessionId: SID,
        reuseRecordedHerdrTarget: false,
        persistentBackendTarget,
      })).not.toThrow();
    }
    expect(probeAgent).not.toHaveBeenCalled();
    expect(killAgent).not.toHaveBeenCalled();

    for (const persistentBackendTarget of badTargets) {
      const selected = selectSessionBackend({
        sessionId: SID,
        backendType: 'herdr',
        persistentBackendTarget,
      });
      expect(selected.persistentSessionName).toBe('botmux');
    }
    // probeSession was only called for the owned bmx-<sid8> check, never with empty/blank session names.
    expect(probeSession.mock.calls.every(([name]) => name.trim().length > 0)).toBe(true);
    expect(probeAgent).not.toHaveBeenCalled();
    expect(hasSession).toHaveBeenCalled();
    expect(hasAgent).not.toHaveBeenCalled();
  });

  it('falls back to default sessionName and socketDir when recorded ZMX coordinates are empty or whitespace', () => {
    const fallbackSocketDir = '/tmp/fallback-zmx-dir';
    const resolveSocketDir = vi.spyOn(zmxSetup, 'resolveZmxSocketDir').mockReturnValue(fallbackSocketDir);
    vi.spyOn(ZmxBackend, 'hasSession').mockReturnValue(false);

    const selected = selectSessionBackend({
      sessionId: SID,
      backendType: 'zmx',
      hasExistingSession: false,
      persistentBackendTarget: {
        backendType: 'zmx',
        sessionName: '   ',
        socketDir: '   ',
      },
    });

    expect(resolveSocketDir).toHaveBeenCalledTimes(1);
    expect(selected.persistentSessionName).toBe(TMUX_SESSION);
    expect(selected.persistentBackendTarget).toEqual({
      backendType: 'zmx',
      sessionName: TMUX_SESSION,
      socketDir: fallbackSocketDir,
    });
  });

  it('rejects riff selection when backendConfig is missing or lacks a non-empty baseUrl', () => {
    for (const backendConfig of [
      undefined,
      {} as never,
      { baseUrl: '' } as never,
      { baseUrl: '   ' } as never,
      { baseUrl: 123 } as never,
    ]) {
      expect(() => selectSessionBackend({
        sessionId: SID,
        backendType: 'riff',
        backendConfig,
      })).toThrow(/riff backend requires backendConfig/);
    }

    const valid = selectSessionBackend({
      sessionId: SID,
      backendType: 'riff',
      backendConfig: { baseUrl: 'https://riff.example' },
    });
    expect(valid.backend).toBeInstanceOf(RiffBackend);
    expect(valid.isTmuxMode).toBe(false);
    expect(valid.isPipeMode).toBe(false);
    expect(valid.isZellijMode).toBe(false);
  });
});
