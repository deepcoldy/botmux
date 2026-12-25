// test/platform-bind-ip-family.test.ts
// botmux bind 的协议族兜底链：默认路径不通 → 依次 IPv6 / IPv4 重试，
// 但不再把 ipFamily 写进绑定文件（隧道始终用 happy-eyeballs 自动选路）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const postJson = vi.fn();
const getJson = vi.fn();
vi.mock('../src/platform/platform-http.js', () => ({
  postJson: (...a: unknown[]) => postJson(...a),
  getJson: (...a: unknown[]) => getJson(...a),
}));

const readPlatformBindingByUrl = vi.fn();
const readPlatformBindingSnapshot = vi.fn();
const upsertPlatformBinding = vi.fn();
const resolvePendingPlatformMachineId = vi.fn();
const unbindPlatformAtomic = vi.fn();
vi.mock('../src/platform/binding.js', () => ({
  normalizePlatformUrl: (value: string) => new URL(value).origin,
  readPlatformBindingByUrl: (...a: unknown[]) => readPlatformBindingByUrl(...a),
  readPlatformBindingSnapshot: (...a: unknown[]) => readPlatformBindingSnapshot(...a),
  withCurrentPrimaryPlatformBinding: (action: (primary: null) => unknown) => action(null),
  upsertPlatformBinding: (...a: unknown[]) => upsertPlatformBinding(...a),
  resolvePendingPlatformMachineId: (...a: unknown[]) => resolvePendingPlatformMachineId(...a),
  unbindPlatformAtomic: (...a: unknown[]) => unbindPlatformAtomic(...a),
}));

vi.mock('../src/cli/dashboard-endpoint.js', () => ({ callDashboard: vi.fn(async () => ({ ok: false })) }));
vi.mock('../src/global-config.js', () => ({
  readGlobalConfig: vi.fn(() => ({ remoteAccess: true })),
  mergeGlobalConfig: vi.fn(),
  updateGlobalConfig: vi.fn(),
}));

import { cmdBind } from '../src/platform/bind.js';

const blob = Buffer.from(JSON.stringify({ u: 'https://platform.example.com', t: 'code-1' })).toString('base64url');
const okRes = { status: 200, json: { machineId: 'm-1', machineToken: 'tok-1' } };
const netErr = () => Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' });
const hostOnly = {
  isAgentContext: () => false,
  repairOpenPlatformRedirects: async () => ({ ok: true as const, results: [], wanted: [] }),
};

describe('cmdBind 协议族兜底（不落盘 ipFamily）', () => {
  beforeEach(() => {
    postJson.mockReset();
    getJson.mockReset().mockResolvedValue({ status: 200, json: {} });
    readPlatformBindingByUrl.mockReset().mockReturnValue(null);
    readPlatformBindingSnapshot.mockReset().mockReturnValue({ revision: 0, primary: null, bindings: [] });
    resolvePendingPlatformMachineId.mockReset().mockReturnValue('m-pending');
    unbindPlatformAtomic.mockReset();
    upsertPlatformBinding.mockReset().mockImplementation((binding: { platformUrl: string }) => ({
      primary: binding.platformUrl,
      bindings: [binding],
    }));
    process.exitCode = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(console.log).mockClear();
    vi.mocked(console.error).mockClear();
  });

  afterEach(() => {
    // bun test 把进程的 exitCode 当成文件退出码：最后一条用例把 exitCode 设成 2
    // 之后，即使 5 个 it 全绿，文件仍会被 runner 标 FAIL。清成 0，不是 undefined。
    process.exitCode = 0;
    vi.mocked(console.log).mockRestore();
    vi.mocked(console.error).mockRestore();
  });

  it('默认路径成功：不写 ipFamily', async () => {
    postJson.mockResolvedValueOnce(okRes);
    await cmdBind([blob], hostOnly);
    expect(postJson).toHaveBeenCalledTimes(1);
    expect((postJson.mock.calls[0][2] as { family?: number }).family).toBeUndefined();
    expect(upsertPlatformBinding).toHaveBeenCalledTimes(1);
    expect(upsertPlatformBinding.mock.calls[0][0]).not.toHaveProperty('ipFamily');
  });

  it('默认不通、IPv6 兜底成功：不写 ipFamily', async () => {
    postJson.mockRejectedValueOnce(netErr()).mockResolvedValueOnce(okRes);
    await cmdBind([blob], hostOnly);
    expect(postJson).toHaveBeenCalledTimes(2);
    expect((postJson.mock.calls[1][2] as { family?: number }).family).toBe(6);
    expect(upsertPlatformBinding.mock.calls[0][0]).not.toHaveProperty('ipFamily');
    expect(upsertPlatformBinding.mock.calls[0][0]).toMatchObject({ machineToken: 'tok-1' });
  });

  it('默认与 IPv6 都不通、IPv4 兜底成功：不写 ipFamily', async () => {
    postJson.mockRejectedValueOnce(netErr()).mockRejectedValueOnce(netErr()).mockResolvedValueOnce(okRes);
    await cmdBind([blob], hostOnly);
    expect(postJson).toHaveBeenCalledTimes(3);
    expect((postJson.mock.calls[2][2] as { family?: number }).family).toBe(4);
    expect(upsertPlatformBinding.mock.calls[0][0]).not.toHaveProperty('ipFamily');
  });

  it('三路全不通：报错退出、不写绑定', async () => {
    postJson.mockRejectedValue(netErr());
    await cmdBind([blob], hostOnly);
    expect(process.exitCode).toBe(1);
    expect(postJson).toHaveBeenCalledTimes(3);
    expect(upsertPlatformBinding).not.toHaveBeenCalled();
  });

  it('managed agent context is rejected before consuming the blob or touching network/storage', async () => {
    await cmdBind([blob], { isAgentContext: () => true });

    expect(process.exitCode).toBe(2);
    expect(postJson).not.toHaveBeenCalled();
    expect(readPlatformBindingSnapshot).not.toHaveBeenCalled();
    expect(resolvePendingPlatformMachineId).not.toHaveBeenCalled();
    expect(upsertPlatformBinding).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
    expect(vi.mocked(console.error).mock.calls.some(c => String(c[0]).includes('宿主终端'))).toBe(true);
  });
});
