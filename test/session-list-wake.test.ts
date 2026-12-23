import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canWakeDormantBackendForAttach,
  wakeDormantBackendForAttach,
} from '../src/cli/session-list-wake.js';
import { isRealManagedSession } from '../src/cli/session-list-liveness.js';
import type { Session } from '../src/types.js';

const target = { backendType: 'tmux' as const, sessionName: 'bmx-deadbeef' };

afterEach(() => vi.useRealTimers());

describe('botmux list dormant backend wake', () => {
  it('offers recovery for missing backends and an inconclusive tmux control plane', () => {
    expect(canWakeDormantBackendForAttach({
      isAdopt: false,
      probe: 'missing',
      realManagedSession: true,
      attachBackend: 'tmux',
      target,
    })).toBe(true);
    expect(canWakeDormantBackendForAttach({
      isAdopt: false,
      probe: 'unknown',
      realManagedSession: true,
      attachBackend: 'tmux',
      target,
    })).toBe(true);
    expect(canWakeDormantBackendForAttach({
      isAdopt: false,
      probe: 'unknown',
      realManagedSession: true,
      attachBackend: 'zmx',
      target: { backendType: 'zmx', sessionName: 'bmx-deadbeef' },
    })).toBe(false);
    expect(canWakeDormantBackendForAttach({
      isAdopt: true,
      probe: 'missing',
      realManagedSession: true,
      attachBackend: 'tmux',
      target,
    })).toBe(false);
  });

  it('does not treat a pending /cli snapshot row as wakeable even when legacy target synthesis supplies tmux fields', () => {
    // Mirrors the cli.ts buildRows wiring: realManagedSession is the NARROW
    // transcript-backed predicate. A pending cliLaunchSnapshot with no
    // top-level cliId/pid/backendType makes sessionBackingInfo synthesize the
    // legacy tmux target (probe missing + attachBackend tmux), but the row
    // has no transcript/backend to wake — offering Enter would cold-start the
    // wrong backend and wait for a pane that never appears (R3 P2).
    const pendingSnapshotRow = {
      sessionId: '48000000-1111-2222-3333-444444444444',
      status: 'active',
      createdAt: '2026-09-06T00:00:00.000Z',
      title: 'pending-cli-selection',
      cliLaunchSnapshot: { state: 'pending', cliId: 'codex' },
    } as Session;
    expect(isRealManagedSession(pendingSnapshotRow)).toBe(false);
    expect(canWakeDormantBackendForAttach({
      isAdopt: false,
      probe: 'missing',
      realManagedSession: isRealManagedSession(pendingSnapshotRow),
      attachBackend: 'tmux',
      target: { backendType: 'tmux', sessionName: 'bmx-48000000' },
    })).toBe(false);

    // Legacy tmux positive control: a transcript-backed dormant row with the
    // same synthesized target still gets the wake offer.
    const dormantTmuxRow = {
      ...pendingSnapshotRow,
      cliLaunchSnapshot: undefined,
      cliId: 'codex',
      lastCliInput: 'resume this conversation',
    } as Session;
    expect(isRealManagedSession(dormantTmuxRow)).toBe(true);
    expect(canWakeDormantBackendForAttach({
      isAdopt: false,
      probe: 'missing',
      realManagedSession: isRealManagedSession(dormantTmuxRow),
      attachBackend: 'tmux',
      target: { backendType: 'tmux', sessionName: 'bmx-48000000' },
    })).toBe(true);
  });

  it('wakes a missing hc terminal but keeps an inconclusive hc probe fail-closed', () => {
    const hcTarget = { backendType: 'hc' as const, sessionName: 'bmx-deadbeef', hcSession: 'botmux', socket: '/tmp/hc/herdr-core/botmux.sock' };
    const base = { isAdopt: false, realManagedSession: true, attachBackend: 'hc' as const, target: hcTarget };
    expect(canWakeDormantBackendForAttach({ ...base, probe: 'missing' })).toBe(true);
    expect(canWakeDormantBackendForAttach({ ...base, probe: 'unknown' })).toBe(false);
    expect(canWakeDormantBackendForAttach({ ...base, probe: 'exists' })).toBe(false);
  });

  it('wakes once and waits through missing/unknown probes until attachable', async () => {
    let now = 1_000;
    const wake = vi.fn(async ({ signal, deadlineMs }: { signal: AbortSignal; deadlineMs: number }) => {
      expect(signal.aborted).toBe(false);
      expect(deadlineMs).toBe(1_030);
      return { ok: true as const };
    });
    const probe = vi.fn()
      .mockReturnValueOnce('missing')
      .mockReturnValueOnce('unknown')
      .mockReturnValueOnce('exists');
    const sleep = vi.fn(async (ms: number) => { now += ms; });

    await expect(wakeDormantBackendForAttach({
      target,
      wake,
      probe,
      sleep,
      timeoutMs: 30,
      pollIntervalMs: 10,
      now: () => now,
    })).resolves.toEqual({ ok: true });
    expect(wake).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('does not probe when the owning daemon refuses the wake', async () => {
    const probe = vi.fn(() => 'exists' as const);
    const result = await wakeDormantBackendForAttach({
      target,
      wake: async () => ({ ok: false, error: 'session_transferring' }),
      probe,
    });

    expect(result).toEqual({ ok: false, error: 'session_transferring' });
    expect(probe).not.toHaveBeenCalled();
  });

  it('reports a bounded timeout without treating an unknown probe as missing', async () => {
    let now = 1_000;
    const result = await wakeDormantBackendForAttach({
      target,
      wake: async () => ({ ok: true }),
      probe: () => 'unknown',
      sleep: async ms => { now += ms; },
      timeoutMs: 20,
      pollIntervalMs: 10,
      now: () => now,
    });

    expect(result).toMatchObject({
      ok: false,
      lastProbe: 'unknown',
      error: expect.stringContaining('无法确认'),
    });
  });

  it('aborts a never-resolving wake when the shared deadline expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000);
    let wakeSignal: AbortSignal | undefined;
    const wake = vi.fn(({ signal }: { signal: AbortSignal }) => {
      wakeSignal = signal;
      return new Promise<{ ok: true }>(() => {});
    });

    const pending = wakeDormantBackendForAttach({
      target,
      wake,
      probe: () => 'missing',
      timeoutMs: 20,
    });
    await vi.advanceTimersByTimeAsync(20);

    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('超时'),
    });
    expect(wake).toHaveBeenCalledOnce();
    expect(wakeSignal?.aborted).toBe(true);
  });
});
