import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRuntimeStateMonitor,
  locateDashboard,
  runRuntimeAction,
  selectDesktopDashboardUrl,
  selectDesktopDashboardUrls,
} from '../../src/desktop/host/runtime-actions.js';

const compatManifest = {
  schemaVersion: 1,
  product: 'botmux',
  runtimeVersion: '3.60.0',
  dashboardProtocolVersion: 2,
  desktopShell: { supported: true },
  features: ['desktop-shell'],
  routes: ['#/'],
};

describe('native desktop runtime monitor', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it('pushes state on start and every monitor tick', async () => {
    vi.useFakeTimers();
    const states = [
      { status: 'stopped', appVersion: '3.60.0' },
      { status: 'running', appVersion: '3.60.0' },
    ];
    const runtime = {
      getState: vi.fn()
        .mockResolvedValueOnce(states[0])
        .mockResolvedValueOnce(states[1]),
    };
    const send = vi.fn();

    const monitor = createRuntimeStateMonitor({
      runtime: runtime as any,
      sendState: send,
      intervalMs: 5000,
    });
    monitor.start();
    await Promise.resolve();
    await Promise.resolve();

    expect(send).toHaveBeenCalledWith(states[0]);

    await vi.advanceTimersByTimeAsync(5000);

    expect(send).toHaveBeenCalledWith(states[1]);
    expect(runtime.getState).toHaveBeenCalledTimes(2);

    monitor.stop();
  });

  it('refreshes state after a runtime action completes', async () => {
    const monitor = { refresh: vi.fn().mockResolvedValue(undefined) };
    const start = vi.fn().mockResolvedValue({ code: 0, stdout: 'started', stderr: '' });

    const result = await runRuntimeAction(start, monitor);

    expect(result).toMatchObject({ code: 0 });
    expect(monitor.refresh).toHaveBeenCalledTimes(1);
  });
});

describe('desktop dashboard URL selection', () => {
  it('orders candidates loopback > private/CGNAT > platform URL', () => {
    const output = [
      'https://platform.example.test/?t=platform-token',
      'http://100.64.10.20:7891/?t=tailscale',
      'http://10.92.89.226:7891/?t=lan',
      'http://127.0.0.1:7891/?t=loopback',
      'http://localhost:7891/?t=localhost',
      'http://[::1]:7891/?t=ipv6-loopback',
    ].join('\n');

    expect(selectDesktopDashboardUrls(output)).toEqual([
      'http://127.0.0.1:7891/?t=loopback',
      'http://localhost:7891/?t=localhost',
      'http://[::1]:7891/?t=ipv6-loopback',
      'http://100.64.10.20:7891/?t=tailscale',
      'http://10.92.89.226:7891/?t=lan',
      'https://platform.example.test/?t=platform-token',
    ]);
  });

  it('treats RFC6598 CGNAT 100.64.0.0/10 boundaries as local direct addresses', () => {
    for (const host of ['100.64.0.0', '100.127.255.255']) {
      const selected = selectDesktopDashboardUrl([
        'https://platform.example.test/',
        `http://${host}:7891/?t=local`,
      ].join('\n'));
      expect(selected).toBe(`http://${host}:7891/?t=local`);
    }
  });

  it.each([
    ['100.63.255.255'],
    ['100.128.0.0'],
  ])('does not classify %s (outside 100.64.0.0/10) as local', (host) => {
    const selected = selectDesktopDashboardUrl([
      'https://platform.example.test/',
      `http://${host}:7891/?t=not-local`,
    ].join('\n'));
    expect(selected).toBe('https://platform.example.test/');
  });

  it('recognizes RFC3927 link-local addresses as local', () => {
    const selected = selectDesktopDashboardUrl([
      'https://platform.example.test/',
      'http://169.254.10.20:7891/?t=local',
    ].join('\n'));
    expect(selected).toBe('http://169.254.10.20:7891/?t=local');
  });

  it('recognizes IPv4-mapped and unique-local IPv6 literals as local', () => {
    const selected = selectDesktopDashboardUrl([
      'https://platform.example.test/',
      'http://[::ffff:100.64.0.1]:7891/?t=mapped',
      'http://[fd7a:115c:a1e0::1]:7891/?t=ula',
    ].join('\n'));
    // Both are local tier; output order breaks the tie, so the mapped literal wins.
    expect(selected).toBe('http://[::ffff:100.64.0.1]:7891/?t=mapped');

    expect(selectDesktopDashboardUrls([
      'https://platform.example.test/',
      'http://[fe80::1]:7891/?t=link',
    ].join('\n'))).toEqual(['http://[fe80::1]:7891/?t=link', 'https://platform.example.test/']);
  });

  it.each([
    'http://[::ffff:127.0.0.1]:7891/?t=mapped-loopback',
    'http://[::ffff:7f00:1]:7891/?t=mapped-hex-loopback',
    'http://[::ffff:127.1.2.3]:7891/?t=mapped-loopback-other',
  ])('ranks %s in the loopback tier ahead of private/CGNAT and platform URLs', (url) => {
    const ordered = selectDesktopDashboardUrls([
      'https://platform.example.test/',
      'http://100.64.10.20:7891/?t=tailscale',
      'http://10.92.89.226:7891/?t=lan',
      'http://169.254.10.20:7891/?t=link-local',
      url,
    ].join('\n'));

    expect(ordered).toEqual([
      url,
      'http://100.64.10.20:7891/?t=tailscale',
      'http://10.92.89.226:7891/?t=lan',
      'http://169.254.10.20:7891/?t=link-local',
      'https://platform.example.test/',
    ]);
  });

  it('keeps output order between IPv4-mapped loopback and native loopback addresses', () => {
    const ordered = selectDesktopDashboardUrls([
      'http://100.64.10.20:7891/?t=tailscale',
      'http://[::ffff:127.0.0.1]:7891/?t=mapped-loopback',
      'http://127.0.0.1:7891/?t=native-ipv4',
      'http://[::1]:7891/?t=native-ipv6',
    ].join('\n'));

    expect(ordered).toEqual([
      'http://[::ffff:127.0.0.1]:7891/?t=mapped-loopback',
      'http://127.0.0.1:7891/?t=native-ipv4',
      'http://[::1]:7891/?t=native-ipv6',
      'http://100.64.10.20:7891/?t=tailscale',
    ]);
  });

  it('does not promote public IPv4-mapped IPv6 literals to loopback or local tier', () => {
    const ordered = selectDesktopDashboardUrls([
      'https://platform.example.test/',
      'http://[::ffff:8.8.8.8]:7891/?t=mapped-public',
      'http://100.64.10.20:7891/?t=tailscale',
    ].join('\n'));

    expect(ordered).toEqual([
      'http://100.64.10.20:7891/?t=tailscale',
      'https://platform.example.test/',
      'http://[::ffff:8.8.8.8]:7891/?t=mapped-public',
    ]);
  });

  it('keeps output order within one tier and deduplicates identical URLs', () => {
    const output = [
      'http://10.0.0.1:7891/?t=a',
      'http://192.168.1.2:7891/?t=b',
      'http://10.0.0.1:7891/?t=a',
    ].join('\n');

    expect(selectDesktopDashboardUrls(output)).toEqual([
      'http://10.0.0.1:7891/?t=a',
      'http://192.168.1.2:7891/?t=b',
    ]);
  });
});

describe('native desktop dashboard discovery', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the current dashboard URL without rotating it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue(compatManifest),
    }));
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard: vi.fn().mockResolvedValue({ code: 0, stdout: 'http://127.0.0.1:7891/?t=current\n', stderr: '' }),
      dashboard: vi.fn(),
    };

    await expect(locateDashboard(runtime as any)).resolves.toEqual({
      ok: true,
      url: 'http://127.0.0.1:7891/?t=current',
      source: 'current',
    });
    expect(runtime.dashboard).not.toHaveBeenCalled();
  });

  it('prefers the local direct dashboard URL from multi-line CLI output', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue(compatManifest),
    });
    vi.stubGlobal('fetch', fetch);
    const output = [
      'https://m-test.botmux.example.test/?t=platform-token',
      '本地直连(平台异常时可用): http://10.92.89.226:7891/?t=local-token',
    ].join('\n');
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard: vi.fn().mockResolvedValue({ code: 0, stdout: `${output}\n`, stderr: '' }),
      dashboard: vi.fn(),
    };

    await expect(locateDashboard(runtime as any)).resolves.toEqual({
      ok: true,
      url: 'http://10.92.89.226:7891/?t=local-token',
      source: 'current',
    });
    expect(fetch).toHaveBeenCalledWith('http://10.92.89.226:7891/__desktop/compat?t=local-token', expect.any(Object));
  });

  it('prefers a Tailscale/CGNAT direct URL over the platform link and probes it', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue(compatManifest),
    });
    vi.stubGlobal('fetch', fetch);
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard: vi.fn().mockResolvedValue({
        code: 0,
        stdout: [
          'https://platform.example.test/?t=platform-token',
          '本地直连(平台异常时可用): http://100.64.10.20:7891/?t=local-token',
        ].join('\n'),
        stderr: '',
      }),
      dashboard: vi.fn(),
    };

    await expect(locateDashboard(runtime as any)).resolves.toEqual({
      ok: true,
      url: 'http://100.64.10.20:7891/?t=local-token',
      source: 'current',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      'http://100.64.10.20:7891/__desktop/compat?t=local-token',
      expect.any(Object),
    );
  });

  it('uses structured dashboardUrls before parsing stdout when available', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue(compatManifest),
    });
    vi.stubGlobal('fetch', fetch);
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard: vi.fn().mockResolvedValue({
        code: 0,
        stdout: '',
        stderr: '',
        dashboardUrls: {
          url: 'https://platform.example.test/?t=platform-token',
          localUrl: 'http://100.64.0.5:7891/?t=structured-local',
        },
      }),
      dashboard: vi.fn(),
    };

    await expect(locateDashboard(runtime as any)).resolves.toEqual({
      ok: true,
      url: 'http://100.64.0.5:7891/?t=structured-local',
      source: 'current',
    });
    expect(fetch).toHaveBeenCalledWith(
      'http://100.64.0.5:7891/__desktop/compat?t=structured-local',
      expect.any(Object),
    );
  });

  it('falls back to the next local candidate when the first returns 401', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: vi.fn() })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue(compatManifest),
      });
    vi.stubGlobal('fetch', fetch);
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard: vi.fn().mockResolvedValue({
        code: 0,
        stdout: [
          'http://100.64.1.10:7891/?t=stale-token',
          'http://192.168.1.20:7891/?t=good-token',
        ].join('\n'),
        stderr: '',
      }),
      dashboard: vi.fn(),
    };

    await expect(locateDashboard(runtime as any)).resolves.toEqual({
      ok: true,
      url: 'http://192.168.1.20:7891/?t=good-token',
      source: 'current',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]?.[0]).toContain('100.64.1.10');
    expect(fetch.mock.calls[1]?.[0]).toContain('192.168.1.20');
  });

  it('falls back to the next candidate when the first is unreachable', async () => {
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue(compatManifest),
      });
    vi.stubGlobal('fetch', fetch);
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard: vi.fn().mockResolvedValue({
        code: 0,
        stdout: [
          'http://127.0.0.1:7891/?t=dead-loopback',
          'http://100.64.1.10:7891/?t=tailscale',
        ].join('\n'),
        stderr: '',
      }),
      dashboard: vi.fn(),
    };

    await expect(locateDashboard(runtime as any)).resolves.toMatchObject({
      ok: true,
      url: 'http://100.64.1.10:7891/?t=tailscale',
      source: 'current',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403] as const)(
    'reports %s from a platform-only candidate as unauthorized, not incompatible',
    async (status) => {
      const fetch = vi.fn().mockResolvedValue({
        ok: false,
        status,
        json: vi.fn(),
      });
      vi.stubGlobal('fetch', fetch);
      const runtime = {
        getState: vi.fn().mockResolvedValue({ status: 'running' }),
        currentDashboard: vi.fn().mockResolvedValue({
          code: 0,
          stdout: 'https://platform.example.test/?t=platform-token\n',
          stderr: '',
        }),
        dashboard: vi.fn(),
      };

      const result = await locateDashboard(runtime as any);

      expect(result).toMatchObject({ ok: false, reason: 'unauthorized' });
      if (result.ok) throw new Error('expected failure');
      expect(result.message).toContain(String(status));
      expect(result.message).toContain('不共享外部浏览器的登录态');
      expect(result.message).toContain('仅适用于在浏览器中打开控制台');
      expect(result.message).not.toContain('或在浏览器完成该平台的登录');
      expect(result.message).not.toContain('未提供 Desktop 兼容协议');
      expect(result.message).not.toContain('请升级或切换全局 botmux CLI');
      expect(runtime.dashboard).not.toHaveBeenCalled();
    },
  );

  it('keeps reporting 404 as incompatible so old CLIs stay diagnosable', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: vi.fn(),
    });
    vi.stubGlobal('fetch', fetch);
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard: vi.fn().mockResolvedValue({
        code: 0,
        stdout: 'http://100.64.1.10:7891/?t=local\n',
        stderr: '',
      }),
      dashboard: vi.fn(),
    };

    const result = await locateDashboard(runtime as any);

    expect(result).toMatchObject({ ok: false, reason: 'incompatible' });
    if (result.ok) throw new Error('expected failure');
    expect(result.message).toContain('/__desktop/compat');
  });

  it('stops probing further candidates after a definitive protocol failure (404)', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 404, json: vi.fn() })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue(compatManifest),
      });
    vi.stubGlobal('fetch', fetch);
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard: vi.fn().mockResolvedValue({
        code: 0,
        stdout: [
          'http://100.64.1.10:7891/?t=old',
          'http://192.168.1.20:7891/?t=good',
        ].join('\n'),
        stderr: '',
      }),
      dashboard: vi.fn(),
    };

    const result = await locateDashboard(runtime as any);

    expect(result).toMatchObject({ ok: false, reason: 'incompatible' });
    if (result.ok) throw new Error('expected failure');
    expect(result.message).toContain('/__desktop/compat');
    // Every candidate fronts the same runtime: a 404 on the first (local) one is
    // definitive, so the second candidate must not be probed. The second mock is
    // a positive control — without the short-circuit the chain would succeed.
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toContain('100.64.1.10');
    expect(runtime.dashboard).not.toHaveBeenCalled();
  });

  it('creates a dashboard URL only when no active dashboard token exists', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue(compatManifest),
    }));
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard: vi.fn().mockResolvedValue({ code: 1, stdout: '', stderr: 'no-active-token' }),
      dashboard: vi.fn().mockResolvedValue({ code: 0, stdout: 'http://127.0.0.1:7891/?t=x\n', stderr: '' }),
    };

    await expect(locateDashboard(runtime as any)).resolves.toEqual({
      ok: true,
      url: 'http://127.0.0.1:7891/?t=x',
      source: 'ensured',
    });
    expect(runtime.dashboard).toHaveBeenCalledTimes(1);
  });

  it('re-reads structured local URLs after ensure when stdout hides the token link', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue(compatManifest),
    });
    vi.stubGlobal('fetch', fetch);
    const currentDashboard = vi.fn()
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'no-active-token' })
      .mockResolvedValueOnce({
        code: 0,
        stdout: '',
        stderr: '',
        dashboardUrls: {
          url: 'https://platform.example.test/?t=platform-token',
          localUrl: 'http://100.64.9.9:7891/?t=local-token',
        },
      });
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard,
      // Human output hides the token-bearing local link by default.
      dashboard: vi.fn().mockResolvedValue({
        code: 0,
        stdout: 'https://platform.example.test/?t=platform-token\n',
        stderr: '',
      }),
    };

    await expect(locateDashboard(runtime as any)).resolves.toEqual({
      ok: true,
      url: 'http://100.64.9.9:7891/?t=local-token',
      source: 'ensured',
    });
    expect(currentDashboard).toHaveBeenCalledTimes(2);
    expect(runtime.dashboard).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns incompatible when the dashboard compat manifest is missing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: vi.fn(),
    }));
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard: vi.fn().mockResolvedValue({ code: 0, stdout: 'http://127.0.0.1:7891/?t=x\n', stderr: '' }),
      dashboard: vi.fn(),
    };

    await expect(locateDashboard(runtime as any)).resolves.toMatchObject({
      ok: false,
      reason: 'incompatible',
      message: expect.stringContaining('/__desktop/compat'),
    });
  });

  it('returns incompatible when degraded state already reports a CLI/App protocol mismatch', async () => {
    const runtime = {
      getState: vi.fn().mockResolvedValue({
        status: 'degraded',
        message: '请升级或切换全局 botmux CLI，当前 CLI 与 Desktop 兼容协议不匹配。',
      }),
      currentDashboard: vi.fn(),
      dashboard: vi.fn(),
    };

    await expect(locateDashboard(runtime as any)).resolves.toEqual({
      ok: false,
      reason: 'incompatible',
      message: '请升级或切换全局 botmux CLI，当前 CLI 与 Desktop 兼容协议不匹配。',
    });
    expect(runtime.dashboard).not.toHaveBeenCalled();
  });

  it.each([
    ['no_secret', 'no-secret: missing .dashboard-secret'],
    ['wrong_service', 'wrong-service: port belongs to another service'],
    ['unreachable', 'ECONNREFUSED while opening dashboard'],
    ['unknown', 'unexpected dashboard lookup failure'],
  ] as const)('maps dashboard lookup failures to %s', async (reason, stderr) => {
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'running' }),
      currentDashboard: vi.fn().mockResolvedValue({ code: 1, stdout: '', stderr }),
      dashboard: vi.fn(),
    };

    await expect(locateDashboard(runtime as any)).resolves.toEqual({
      ok: false,
      reason,
      message: stderr,
    });
    expect(runtime.dashboard).not.toHaveBeenCalled();
  });

  it('returns structured failure when the runtime is not running', async () => {
    const runtime = {
      getState: vi.fn().mockResolvedValue({ status: 'stopped', message: 'Start the runtime first' }),
      currentDashboard: vi.fn(),
      dashboard: vi.fn(),
    };

    await expect(locateDashboard(runtime as any)).resolves.toEqual({
      ok: false,
      reason: 'not_running',
      message: 'Start the runtime first',
    });
    expect(runtime.dashboard).not.toHaveBeenCalled();
  });
});
