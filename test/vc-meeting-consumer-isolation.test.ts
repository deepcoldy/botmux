import { describe, expect, it } from 'vitest';
import { evaluateVcMeetingConsumerIsolation } from '../src/services/vc-meeting-consumer-isolation.js';

describe('VC meeting consumer managed side-effect isolation (plan B: operator owns sandbox)', () => {
  it.each(['tmux', 'hc'] as const)(
    'reports a real boundary for a Linux sandbox on the %s backend',
    (backendType) => {
      expect(evaluateVcMeetingConsumerIsolation({
        sandbox: true,
        platform: 'linux',
        backendType,
      })).toEqual({ ok: true, isolated: true });
    },
  );

  it.each(['pty', 'tmux', 'riff', 'herdr', 'zellij'] as const)(
    'allows an unsandboxed receiver on the %s backend but marks it not-isolated',
    (backendType) => {
      // Plan B: no sandbox requested → eligible, credential exposed (isolated:false).
      expect(evaluateVcMeetingConsumerIsolation({
        sandbox: false,
        platform: 'linux',
        backendType,
      })).toEqual({ ok: true, isolated: false });
    },
  );

  it('treats sandbox:undefined the same as off (eligible, not isolated)', () => {
    expect(evaluateVcMeetingConsumerIsolation({
      sandbox: undefined,
      platform: 'linux',
      backendType: 'tmux',
    })).toEqual({ ok: true, isolated: false });
  });

  it.each(['riff', 'herdr', 'zellij'] as const)(
    'FAILS CLOSED when sandbox is requested but the %s backend cannot deliver it',
    (backendType) => {
      // An explicit isolation request must never be silently downgraded.
      const res = evaluateVcMeetingConsumerIsolation({
        sandbox: true,
        platform: 'linux',
        backendType,
      });
      expect(res).toMatchObject({ ok: false, reason: 'backend_unsupported' });
      if (!res.ok) {
        expect(res.error).toContain('tmux/hc');
        expect(res.error).not.toContain('pty');
      }
    },
  );

  it('FAILS CLOSED when sandbox is requested on macOS (Seatbelt exposes the credential, no host relay)', () => {
    const res = evaluateVcMeetingConsumerIsolation({
      sandbox: true,
      platform: 'darwin',
      backendType: 'tmux',
    });
    expect(res).toMatchObject({ ok: false, reason: 'platform_unsupported' });
    if (!res.ok) {
      expect(res.error).toContain('tmux/hc');
      expect(res.error).not.toContain('pty');
    }
  });

  it('allows an unsandboxed receiver on macOS (no isolation requested → no downgrade to refuse)', () => {
    expect(evaluateVcMeetingConsumerIsolation({
      sandbox: false,
      platform: 'darwin',
      backendType: 'tmux',
    })).toEqual({ ok: true, isolated: false });
  });

  it('treats scratch as NOT credential-isolated (write-COW is not a secret boundary)', () => {
    // scratch reads the real fs / own CLI credential stores; it must not be
    // reported as isolated to an untrusted multi-party VC consumer.
    expect(evaluateVcMeetingConsumerIsolation({
      sandbox: 'scratch',
      platform: 'linux',
      backendType: 'tmux',
    })).toEqual({ ok: true, isolated: false });
    expect(evaluateVcMeetingConsumerIsolation({
      sandbox: 'oncall',
      platform: 'linux',
      backendType: 'tmux',
    })).toEqual(expect.objectContaining({ ok: true, isolated: true }));
  });
});
