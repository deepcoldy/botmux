import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRuntimeStateMonitor,
  locateDashboard,
  runRuntimeAction,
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
