// 第一个 import：测试围栏（unit-setup / bun-test-fence）没生效时整个文件直接拒跑。
// 本文件用真实 global-config + 真实 platform.json（落在围栏 HOME）验证
// 「绑定中心化平台后默认开启，显式 false 才关闭」的新默认判据，以及它在
// Dashboard URL / token 摘除 / OAuth 回调派生上的全链路结果。
import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  invalidateGlobalConfigCache,
  isRemoteAccessEnabled,
  mergeGlobalConfig,
} from '../src/global-config.js';
import { clearPlatformBinding, upsertPlatformBinding } from '../src/platform/binding.js';
import {
  buildDashboardUrls,
  reportDashboardUrls,
} from '../src/core/dashboard-url.js';
import { resolveOAuthRedirectBase } from '../src/utils/oauth-redirect.js';

const PLATFORM_URL = 'https://platform.example.com';
const MACHINE_ID = 'machine-default-1';
const PLATFORM_BASE = `https://m-${MACHINE_ID}.platform.example.com`;
const LOCAL_URL = 'http://1.2.3.4:7891/?t=secret-token';

const ORIGINAL_PUBLIC_URL = process.env.BOTMUX_PUBLIC_URL;
const ORIGINAL_ARNOLD = process.env.ARNOLD_WORKSPACE_ID;

function seedBinding(): void {
  upsertPlatformBinding({
    platformUrl: PLATFORM_URL,
    machineId: MACHINE_ID,
    machineToken: 'machine-token',
    name: 'default-test-machine',
  });
}

function setRemoteAccess(value: boolean | undefined): void {
  // undefined / null 都让 mergeGlobalConfig 删除该键，模拟「从未设置」。
  mergeGlobalConfig({ remoteAccess: value as boolean | null | undefined });
}

beforeEach(() => {
  clearPlatformBinding();
  setRemoteAccess(undefined);
  invalidateGlobalConfigCache();
  delete process.env.BOTMUX_PUBLIC_URL;
  delete process.env.ARNOLD_WORKSPACE_ID;
});

afterEach(() => {
  clearPlatformBinding();
  setRemoteAccess(undefined);
  invalidateGlobalConfigCache();
  if (ORIGINAL_PUBLIC_URL === undefined) delete process.env.BOTMUX_PUBLIC_URL;
  else process.env.BOTMUX_PUBLIC_URL = ORIGINAL_PUBLIC_URL;
  if (ORIGINAL_ARNOLD === undefined) delete process.env.ARNOLD_WORKSPACE_ID;
  else process.env.ARNOLD_WORKSPACE_ID = ORIGINAL_ARNOLD;
});

describe('isRemoteAccessEnabled 默认判据（绑定 × remoteAccess 三态）', () => {
  it('组合 1：未绑定 + remoteAccess 缺失 → false', () => {
    setRemoteAccess(undefined);
    expect(isRemoteAccessEnabled()).toBe(false);
  });

  it('未绑定 + remoteAccess: true 仍为 false（平台子域不存在，行为不变）', () => {
    setRemoteAccess(true);
    expect(isRemoteAccessEnabled()).toBe(false);
  });

  it('组合 2：已绑定 + remoteAccess 缺失 → true（新默认）', () => {
    seedBinding();
    setRemoteAccess(undefined);
    expect(isRemoteAccessEnabled()).toBe(true);
  });

  it('组合 3：已绑定 + remoteAccess: true → true', () => {
    seedBinding();
    setRemoteAccess(true);
    expect(isRemoteAccessEnabled()).toBe(true);
  });

  it('组合 4：已绑定 + remoteAccess: false（显式关闭）→ false', () => {
    seedBinding();
    setRemoteAccess(false);
    expect(isRemoteAccessEnabled()).toBe(false);
  });
});

describe('buildDashboardUrls 全链路口径', () => {
  function build() {
    return buildDashboardUrls({ host: '1.2.3.4', port: 7891, token: 'secret-token' });
  }

  it('组合 1：未绑定 + 缺失 → 本地链接、platformHosted=false、保留 token', () => {
    setRemoteAccess(undefined);
    const urls = build();
    expect(urls.url).toBe(LOCAL_URL);
    expect(urls.platformHosted).toBe(false);
    expect(urls.localUrl).toBeUndefined();
    // 非平台链接绝不允许被摘 token。
    expect(reportDashboardUrls(urls).url).toContain('?t=secret-token');
  });

  it('组合 2：已绑定 + 缺失 → 平台链接、platformHosted=true，持久化载体摘 token', () => {
    seedBinding();
    setRemoteAccess(undefined);
    const urls = build();
    expect(urls.url).toBe(`${PLATFORM_BASE}/?t=secret-token`);
    expect(urls.platformHosted).toBe(true);
    expect(urls.localUrl).toBe(LOCAL_URL);
    // 平台托管是唯一允许摘 token 的形态。
    expect(reportDashboardUrls(urls).url).toBe(`${PLATFORM_BASE}/`);
  });

  it('组合 3：已绑定 + true → 平台链接、platformHosted=true', () => {
    seedBinding();
    setRemoteAccess(true);
    const urls = build();
    expect(urls.url).toBe(`${PLATFORM_BASE}/?t=secret-token`);
    expect(urls.platformHosted).toBe(true);
  });

  it('组合 4a：已绑定 + 显式 false → 本地链接、platformHosted=false、保留 token', () => {
    seedBinding();
    setRemoteAccess(false);
    const urls = build();
    expect(urls.url).toBe(LOCAL_URL);
    expect(urls.platformHosted).toBe(false);
    expect(urls.localUrl).toBeUndefined();
    expect(reportDashboardUrls(urls).url).toBe(LOCAL_URL);
  });

  it('组合 4b：已绑定 + 显式 false + 自建反代 → 反代链接、platformHosted=false、绝不摘 token', () => {
    seedBinding();
    setRemoteAccess(false);
    process.env.BOTMUX_PUBLIC_URL = 'https://proxy.example.com';
    const urls = build();
    expect(urls.url).toBe('https://proxy.example.com/?t=secret-token');
    expect(urls.platformHosted).toBe(false);
    // localUrl 仍给出本地兜底；但 platformHosted 为 false，report 必须原样保留 token。
    expect(urls.localUrl).toBe(LOCAL_URL);
    expect(reportDashboardUrls(urls).url).toBe('https://proxy.example.com/?t=secret-token');
  });
});

describe('OAuth 回调派生与同一判据同源', () => {
  it('已绑定 + 缺失：无 overrides 时自动派生平台回调基址', () => {
    seedBinding();
    setRemoteAccess(undefined);
    const resolution = resolveOAuthRedirectBase();
    expect(resolution).toMatchObject({ effective: PLATFORM_BASE, source: 'platform_auto' });
  });

  it('已绑定 + 显式 false：不派生平台回调，回退 loopback', () => {
    seedBinding();
    setRemoteAccess(false);
    const resolution = resolveOAuthRedirectBase();
    expect(resolution).toMatchObject({ effective: null, source: 'loopback' });
  });

  it('未绑定 + 缺失：loopback，不派生', () => {
    setRemoteAccess(undefined);
    const resolution = resolveOAuthRedirectBase();
    expect(resolution).toMatchObject({ effective: null, source: 'loopback' });
  });
});
