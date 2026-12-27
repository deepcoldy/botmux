import { describe, expect, it, vi } from 'vitest';

describe('desktop dashboard compat validation', () => {
  it('accepts the current runtime compat manifest', async () => {
    const { buildCompatManifest } = await import('../../src/dashboard/compat.js');
    const { validateDashboardCompat } = await import('../../src/desktop/host/dashboard-compat.js');
    const fetch = vi.fn().mockResolvedValue(response(200, buildCompatManifest({
      runtimeVersion: '3.6.0',
      machineId: null,
    })));

    await expect(validateDashboardCompat('http://127.0.0.1:7891/', { fetch }))
      .resolves.toEqual({ ok: true });
  });

  it('accepts the supported desktop compat manifest', async () => {
    const { validateDashboardCompat } = await import('../../src/desktop/host/dashboard-compat.js');
    const fetch = vi.fn().mockResolvedValue(response(200, {
      schemaVersion: 1,
      product: 'botmux',
      runtimeVersion: '2.95.0',
      dashboardProtocolVersion: 1,
      desktopShell: { supported: true },
      features: ['desktop-shell'],
      routes: ['#/'],
    }));

    await expect(validateDashboardCompat('http://127.0.0.1:7891/?token=x', { fetch })).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:7891/__desktop/compat?token=x', expect.any(Object));
  });

  it('preserves platform dashboard auth query params when probing compat', async () => {
    const { validateDashboardCompat } = await import('../../src/desktop/host/dashboard-compat.js');
    const fetch = vi.fn().mockResolvedValue(response(200, {
      schemaVersion: 1,
      product: 'botmux',
      runtimeVersion: '2.95.0',
      dashboardProtocolVersion: 1,
      desktopShell: { supported: true },
      features: ['desktop-shell'],
      routes: ['#/'],
    }));

    await expect(validateDashboardCompat('https://m-test.botmux.example.test/?t=secret-token#/sessions', { fetch }))
      .resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledWith(
      'https://m-test.botmux.example.test/__desktop/compat?t=secret-token',
      expect.any(Object),
    );
  });

  it('degrades safely when an old CLI does not expose the compat manifest', async () => {
    const { validateDashboardCompat } = await import('../../src/desktop/host/dashboard-compat.js');
    const fetch = vi.fn().mockResolvedValue(response(404, { error: 'not found' }));

    const result = await validateDashboardCompat('http://127.0.0.1:7891/?token=x', { fetch });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('incompatible');
    expect(result.message).toContain('/__desktop/compat');
    expect(result.message).toContain('升级或切换全局 botmux CLI');
  });

  it.each([401, 403] as const)(
    'classifies HTTP %s auth gates as unauthorized instead of CLI incompatibility',
    async (status) => {
      const { validateDashboardCompat } = await import('../../src/desktop/host/dashboard-compat.js');
      const fetch = vi.fn().mockResolvedValue(response(status, { error: 'unauthorized' }));

      const result = await validateDashboardCompat('https://platform.example.test/?t=token', { fetch });

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.reason).toBe('unauthorized');
      expect(result.message).toContain(`HTTP ${status}`);
      expect(result.message).toContain('登录');
      expect(result.message).toContain('不共享外部浏览器的登录态');
      expect(result.message).toContain('仅适用于在浏览器中打开控制台');
      expect(result.message).toContain('本机直连地址');
      expect(result.message).toContain('Dashboard 自身的鉴权入口');
      expect(result.message).not.toContain('或在浏览器完成该平台的登录');
      expect(result.message).not.toContain('当前 CLI 未提供 Desktop 兼容协议');
      expect(result.message).not.toContain('请升级或切换全局 botmux CLI');
      expect(fetch).toHaveBeenCalledWith(
        'https://platform.example.test/__desktop/compat?t=token',
        expect.any(Object),
      );
    },
  );

  it('degrades safely when the compat manifest is malformed', async () => {
    const { validateDashboardCompat } = await import('../../src/desktop/host/dashboard-compat.js');
    const fetch = vi.fn().mockResolvedValue(response(200, {
      schemaVersion: 1,
      product: 'botmux',
      dashboardProtocolVersion: 1,
    }));

    const result = await validateDashboardCompat('http://127.0.0.1:7891/', { fetch });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('incompatible');
    expect(result.message).toContain('兼容信息格式不正确');
  });

  it('treats invalid compat JSON as an incompatible manifest, not as a network outage', async () => {
    const { validateDashboardCompat } = await import('../../src/desktop/host/dashboard-compat.js');
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockRejectedValue(new SyntaxError('bad json')),
    });

    const result = await validateDashboardCompat('http://127.0.0.1:7891/', { fetch });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('incompatible');
    expect(result.message).toContain('兼容信息格式不正确');
  });

  it('blocks embedding when the dashboard protocol is newer than this app supports', async () => {
    const { validateDashboardCompat } = await import('../../src/desktop/host/dashboard-compat.js');
    const fetch = vi.fn().mockResolvedValue(response(200, {
      schemaVersion: 1,
      product: 'botmux',
      runtimeVersion: '3.0.0',
      dashboardProtocolVersion: 3,
      desktopShell: { supported: true },
      features: ['desktop-shell'],
      routes: ['#/'],
    }));

    const result = await validateDashboardCompat('http://127.0.0.1:7891/', { fetch });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('incompatible');
    expect(result.message).toContain('高于 Desktop 支持');
  });
});

function response(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body),
  };
}
