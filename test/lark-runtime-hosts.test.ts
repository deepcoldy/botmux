import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  invalidateGlobalConfigCache,
  readGlobalOpenApiBaseUrls,
  writeGlobalLarkOpenApiBaseUrls,
} from '../src/global-config.js';
import {
  clearPlatformBinding,
  readPlatformBinding,
  writePlatformBinding,
  PLATFORM_BINDING_PATH,
} from '../src/platform/binding.js';
import {
  applyPlatformClientDefaults,
  invalidatePlatformClientDefaultsCache,
  onPlatformClientDefaultsChange,
  platformClientDefaultsPath,
  readPlatformClientDefaults,
  __testOnly_resetPlatformClientDefaultsWarnings,
} from '../src/platform/client-defaults.js';
import { assertEffectiveClientAssertionCombo, larkHosts } from '../src/im/lark/lark-runtime-hosts.js';
import { writeSecureHostFileSync } from '../src/platform/secure-host-file.js';

const FEISHU_CUSTOM = 'https://open-api.example.com';
const LARK_CUSTOM = 'https://open-api.example.com:8443';
const OWNER_PLATFORM = { platformUrl: 'https://platform.example.com', machineId: 'machine' } as const;
let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync('/tmp/botmux-openapi-runtime-');
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempDir, 'config.json'));
  vi.stubEnv('BOTMUX_FEISHU_OPEN_API_BASE_URL', '');
  vi.stubEnv('BOTMUX_LARK_OPEN_API_BASE_URL', '');
  clearPlatformBinding();
  invalidateGlobalConfigCache();
  invalidatePlatformClientDefaultsCache();
  __testOnly_resetPlatformClientDefaultsWarnings();
});

afterEach(() => {
  clearPlatformBinding();
  invalidateGlobalConfigCache();
  invalidatePlatformClientDefaultsCache();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('lark-runtime-hosts', () => {
  it('resolves all five layers independently per brand', () => {
    writeGlobalLarkOpenApiBaseUrls({ feishu: FEISHU_CUSTOM, lark: LARK_CUSTOM });
    expect(larkHosts('feishu').openApi).toBe(FEISHU_CUSTOM);
    expect(larkHosts('lark').openApi).toBe(LARK_CUSTOM);

    vi.stubEnv('BOTMUX_FEISHU_OPEN_API_BASE_URL', 'https://open-api.example.com:9443');
    expect(larkHosts('feishu').openApi).toBe('https://open-api.example.com:9443');
    expect(larkHosts('lark').openApi).toBe(LARK_CUSTOM);
    expect(larkHosts('feishu', 'https://open-api.example.com:10443').openApi).toBe('https://open-api.example.com:10443');
    expect(larkHosts('feishu').console).toBe('https://open.feishu.cn');
    expect(larkHosts('lark').console).toBe('https://open.larksuite.com');
  });

  it('still honors an explicit per-Bot official origin over user config', () => {
    // The official origin is only omitted from *hosted enrollment* writes so it
    // does not shadow lower layers; an explicit bot field remains the highest
    // precedence layer (users may deliberately pin official despite a global
    // gateway).
    writeGlobalLarkOpenApiBaseUrls({ feishu: FEISHU_CUSTOM });
    expect(larkHosts('feishu', 'https://open.feishu.cn').openApi).toBe('https://open.feishu.cn');
    expect(larkHosts('feishu').openApi).toBe(FEISHU_CUSTOM);
  });

  it('rejects clientAssertion paired with an env-only custom origin via the effective combo guard', () => {
    // 无 bot 级 base，仅品牌 env 注入私有网关域：守卫必须按五层有效域拒绝（R14 闭合要求 #1）。
    vi.stubEnv('BOTMUX_FEISHU_OPEN_API_BASE_URL', 'https://env-custom.example.com');
    expect(() => assertEffectiveClientAssertionCombo('feishu', undefined, true))
      .toThrow(/clientAssertion.*自定义 OpenAPI 基址/);
    // 无 assertion 时不拦截，返回有效域供 SDK/WS transport 使用。
    expect(assertEffectiveClientAssertionCombo('feishu', undefined, false))
      .toBe('https://env-custom.example.com');
    // 回到官方默认域 + assertion 放行。
    vi.stubEnv('BOTMUX_FEISHU_OPEN_API_BASE_URL', '');
    expect(assertEffectiveClientAssertionCombo('feishu', undefined, true)).toBe('https://open.feishu.cn');
  });

  it('uses platform defaults only while bound and clears them on unbind', () => {
    const changed = vi.fn();
    const stopObserving = onPlatformClientDefaultsChange(changed);
    writePlatformBinding({ platformUrl: 'https://platform.example.com', machineId: 'machine', machineToken: 'token' });
    applyPlatformClientDefaults({ larkOpenApiBaseUrls: { feishu: FEISHU_CUSTOM } }, OWNER_PLATFORM);
    expect(larkHosts('feishu').openApi).toBe(FEISHU_CUSTOM);
    expect(larkHosts('lark').openApi).toBe('https://open.larksuite.com');
    expect(existsSync(platformClientDefaultsPath())).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);

    applyPlatformClientDefaults({ larkOpenApiBaseUrls: { feishu: 'http://open-api.example.com' } }, OWNER_PLATFORM);
    expect(larkHosts('feishu').openApi).toBe(FEISHU_CUSTOM);
    clearPlatformBinding();
    expect(larkHosts('feishu').openApi).toBe('https://open.feishu.cn');
    expect(existsSync(platformClientDefaultsPath())).toBe(false);
    expect(readPlatformClientDefaults()).toEqual({});
    expect(changed).toHaveBeenCalledTimes(2);
    stopObserving();
  });

  it('ignores orphaned platform defaults when the binding record is absent', () => {
    // The binding gate is the fail-closed boundary for platform-provided origins:
    // every supported unbind path also deletes the defaults cache, but a binding
    // file removed out-of-band (or rejected as unsafe) must not leave the cached
    // platform origin in effect.
    writePlatformBinding({ platformUrl: 'https://platform.example.com', machineId: 'machine', machineToken: 'token' });
    applyPlatformClientDefaults({ larkOpenApiBaseUrls: { feishu: FEISHU_CUSTOM } }, OWNER_PLATFORM);
    expect(larkHosts('feishu').openApi).toBe(FEISHU_CUSTOM);

    unlinkSync(PLATFORM_BINDING_PATH);
    expect(readPlatformBinding()).toBeNull();
    expect(existsSync(platformClientDefaultsPath())).toBe(true);
    expect(larkHosts('feishu').openApi).toBe('https://open.feishu.cn');
  });

  it('clears the old platform defaults when rebinding to a different platform identity', () => {
    const ownerA = { platformUrl: 'https://platform-a.example.com', machineId: 'machine-a' };
    const ownerB = { platformUrl: 'https://platform-b.example.com', machineId: 'machine-b' };
    writePlatformBinding({ ...ownerA, machineToken: 'token-a' });
    applyPlatformClientDefaults({ larkOpenApiBaseUrls: { feishu: 'https://open-api-a.example.com' } }, ownerA);
    expect(larkHosts('feishu').openApi).toBe('https://open-api-a.example.com');

    // 平台 A → B 直接重绑（CLI `botmux bind` 复用/更换 machineId 都走
    // writePlatformBinding）；B 的 registered 帧尚未下发 clientDefaults。
    writePlatformBinding({ ...ownerB, machineToken: 'token-b' });
    expect(existsSync(platformClientDefaultsPath())).toBe(false);
    expect(larkHosts('feishu').openApi).toBe('https://open.feishu.cn');

    // 同身份重写（团队信息同步 setPlatformTeams）不得清掉 B 刚下发的默认值。
    writePlatformBinding({ ...ownerB, machineToken: 'token-b' });
    applyPlatformClientDefaults({ larkOpenApiBaseUrls: { feishu: 'https://open-api-b.example.com' } }, ownerB);
    writePlatformBinding({
      ...ownerB, machineToken: 'token-b',
      teams: [{ teamId: 'team-1', teamName: 'Team One' }],
    });
    expect(larkHosts('feishu').openApi).toBe('https://open-api-b.example.com');
  });

  it('never applies a stale cache whose owning identity differs from the current binding (crash-window rebind)', () => {
    // R3 阻断的中断窗口：旧顺序「先提交 B 绑定、后清 A 缓存」在两步之间退出，
    // 重启后形成 B 绑定 + A 缓存。owner 身份校验必须让 A 网关在 B 下不生效，
    // 即使缓存残留、且 B 是不下发 clientDefaults 的旧服务端。
    const ownerA = { platformUrl: 'https://platform-a.example.com', machineId: 'machine-a' };
    const ownerB = { platformUrl: 'https://platform-b.example.com', machineId: 'machine-b' };
    writePlatformBinding({ ...ownerA, machineToken: 'token-a' });
    applyPlatformClientDefaults({ larkOpenApiBaseUrls: { feishu: 'https://open-api-a.example.com' } }, ownerA);
    expect(larkHosts('feishu').openApi).toBe('https://open-api-a.example.com');

    // 直接落 B 绑定文件、保留 A 缓存，模拟半完成写入后的磁盘状态；
    // 清空内存缓存模拟进程重启（绑定读取本就每次读盘）。
    writeSecureHostFileSync(
      PLATFORM_BINDING_PATH,
      `${JSON.stringify({ ...ownerB, machineToken: 'token-b' }, null, 2)}\n`,
    );
    invalidatePlatformClientDefaultsCache();
    expect(readPlatformBinding()).toMatchObject(ownerB);
    expect(existsSync(platformClientDefaultsPath())).toBe(true);
    expect(larkHosts('feishu').openApi).toBe('https://open.feishu.cn');

    // B 的 registered 帧随后下发带 B owner 的默认值，网关恢复为 B。
    applyPlatformClientDefaults({ larkOpenApiBaseUrls: { feishu: 'https://open-api-b.example.com' } }, ownerB);
    expect(larkHosts('feishu').openApi).toBe('https://open-api-b.example.com');
  });

  it('re-stamps the cache owner when a new binding delivers the same URLs (owner transition is a change)', () => {
    // R4 阻断场景 1：A 缓存与 B 帧下发相同网关，但 owner 从 A 切到 B；
    // 只按 URL 判变会提前返回，缓存仍标 owner A，运行时身份校验拒绝 B 的值。
    const ownerA = { platformUrl: 'https://platform-a.example.com', machineId: 'machine-a' };
    const ownerB = { platformUrl: 'https://platform-b.example.com', machineId: 'machine-b' };
    const sameGateway = 'https://open-api-same.example.com';
    writePlatformBinding({ ...ownerA, machineToken: 'token-a' });
    applyPlatformClientDefaults({ larkOpenApiBaseUrls: { feishu: sameGateway } }, ownerA);
    expect(readPlatformClientDefaults().owner).toEqual(ownerA);

    // 绑定身份切到 B（直接落 B 绑定，保留缓存，模拟 owner 转换时缓存仍在）。
    writeSecureHostFileSync(
      PLATFORM_BINDING_PATH,
      `${JSON.stringify({ ...ownerB, machineToken: 'token-b' }, null, 2)}\n`,
    );
    invalidatePlatformClientDefaultsCache();
    // B 下发与 A 完全相同的 URL。
    applyPlatformClientDefaults({ larkOpenApiBaseUrls: { feishu: sameGateway } }, ownerB);
    invalidatePlatformClientDefaultsCache();

    expect(readPlatformClientDefaults().owner).toEqual(ownerB);
    expect(larkHosts('feishu').openApi).toBe(sameGateway);
  });

  it('does not inherit the previous owner other-brand URLs on a partial frame from a new owner', () => {
    // R4 阻断场景 2：A 缓存含 feishu/lark 两品牌，B 的部分帧只下发 lark；
    // owner 变化必须从空品牌层 merge，A 的 feishu 不得被继承并盖成 owner B。
    const ownerA = { platformUrl: 'https://platform-a.example.com', machineId: 'machine-a' };
    const ownerB = { platformUrl: 'https://platform-b.example.com', machineId: 'machine-b' };
    writePlatformBinding({ ...ownerA, machineToken: 'token-a' });
    applyPlatformClientDefaults(
      { larkOpenApiBaseUrls: { feishu: 'https://feishu-a.example.com', lark: 'https://lark-a.example.com' } },
      ownerA,
    );

    writeSecureHostFileSync(
      PLATFORM_BINDING_PATH,
      `${JSON.stringify({ ...ownerB, machineToken: 'token-b' }, null, 2)}\n`,
    );
    invalidatePlatformClientDefaultsCache();
    applyPlatformClientDefaults(
      { larkOpenApiBaseUrls: { lark: 'https://lark-b.example.com' } },
      ownerB,
    );
    invalidatePlatformClientDefaultsCache();

    const cached = readPlatformClientDefaults();
    expect(cached.owner).toEqual(ownerB);
    expect(cached.larkOpenApiBaseUrls).toEqual({ lark: 'https://lark-b.example.com' });
    expect(larkHosts('lark').openApi).toBe('https://lark-b.example.com');
    expect(larkHosts('feishu').openApi).toBe('https://open.feishu.cn');
  });

  it('falls back after empty platform defaults without touching user config', () => {
    writeGlobalLarkOpenApiBaseUrls({ feishu: FEISHU_CUSTOM });
    writePlatformBinding({ platformUrl: 'https://platform.example.com', machineId: 'machine', machineToken: 'token' });
    applyPlatformClientDefaults({ larkOpenApiBaseUrls: { lark: LARK_CUSTOM } }, OWNER_PLATFORM);
    expect(larkHosts('lark').openApi).toBe(LARK_CUSTOM);
    applyPlatformClientDefaults({});
    expect(larkHosts('lark').openApi).toBe('https://open.larksuite.com');
    expect(larkHosts('feishu').openApi).toBe(FEISHU_CUSTOM);
    expect(JSON.parse(readFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, 'utf8')).larkOpenApiBaseUrls.feishu).toBe(FEISHU_CUSTOM);
  });

  it('warns once for an invalid on-disk value and keeps running with defaults', () => {
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({ larkOpenApiBaseUrls: { feishu: 'http://open-api.example.com' } }));
    invalidateGlobalConfigCache();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(larkHosts('feishu').openApi).toBe('https://open.feishu.cn');
    expect(larkHosts('feishu').openApi).toBe('https://open.feishu.cn');
    expect(warn.mock.calls.filter(call => String(call[0]).includes('OpenAPI'))).toHaveLength(1);
  });
});

describe('writeGlobalLarkOpenApiBaseUrls', () => {
  it('normalizes, clears and preserves unknown fields under the shared lock', () => {
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({
      unknownTopLevel: { keep: true },
      larkOpenApiBaseUrls: { future: 'keep', lark: LARK_CUSTOM },
    }));
    invalidateGlobalConfigCache();
    writeGlobalLarkOpenApiBaseUrls({ feishu: `${FEISHU_CUSTOM}/` });
    expect(readGlobalOpenApiBaseUrls()).toEqual({ feishu: FEISHU_CUSTOM, lark: LARK_CUSTOM });
    writeGlobalLarkOpenApiBaseUrls({ lark: null });
    const raw = JSON.parse(readFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, 'utf8'));
    expect(raw.unknownTopLevel).toEqual({ keep: true });
    expect(raw.larkOpenApiBaseUrls).toEqual({ future: 'keep', feishu: FEISHU_CUSTOM });
    expect(() => writeGlobalLarkOpenApiBaseUrls({ feishu: 'https://open-api.example.com/path' })).toThrow('invalid_larkOpenApiBaseUrls_feishu');
    expect(readGlobalOpenApiBaseUrls().feishu).toBe(FEISHU_CUSTOM);
  });
});
