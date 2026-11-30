/**
 * Machine-level `feishuOpenApiOrigin`: server-side Feishu OpenAPI calls can be
 * routed through an enterprise intranet gateway instead of open.feishu.cn.
 *
 * Run:  bun run test test/open-api-origin.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  globalConfigPath,
  invalidateGlobalConfigCache,
  mergeGlobalConfig,
  readGlobalConfig,
} from '../src/global-config.js';
import { larkOpenApiOrigin, sdkDomain } from '../src/im/lark/open-api-origin.js';
import { createFeishuH5CodeExchanger } from '../src/dashboard/h5-auth.js';

const GATEWAY = 'https://openapi-gateway.example.com';

function writeConfig(value: Record<string, unknown>): void {
  writeFileSync(globalConfigPath(), JSON.stringify(value));
  invalidateGlobalConfigCache();
}

describe('feishuOpenApiOrigin', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-open-api-origin-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(home, 'config.json'));
    invalidateGlobalConfigCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  it('keeps the public hosts when nothing is configured', () => {
    expect(larkOpenApiOrigin('feishu')).toBe('https://open.feishu.cn');
    expect(sdkDomain('feishu')).toBe('https://open.feishu.cn');
    expect(sdkDomain('lark')).toBe('https://open.larksuite.com');
  });

  it('routes feishu API calls and SDK clients through the configured gateway', () => {
    writeConfig({ feishuOpenApiOrigin: `${GATEWAY}/` });
    expect(readGlobalConfig().feishuOpenApiOrigin).toBe(GATEWAY);
    expect(larkOpenApiOrigin('feishu')).toBe(GATEWAY);
    expect(sdkDomain('feishu')).toBe(GATEWAY);
  });

  it('leaves Lark-brand bots on the international host', () => {
    writeConfig({ feishuOpenApiOrigin: GATEWAY });
    expect(larkOpenApiOrigin('lark')).toBe('https://open.larksuite.com');
    expect(sdkDomain('lark')).toBe('https://open.larksuite.com');
  });

  it('ignores an unsafe value instead of sending credentials there', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeConfig({ feishuOpenApiOrigin: 'http://openapi-gateway.example.com' });
    expect(readGlobalConfig().feishuOpenApiOrigin).toBeUndefined();
    expect(larkOpenApiOrigin('feishu')).toBe('https://open.feishu.cn');
  });

  it('survives unrelated settings writes (Dashboard saves merge into the raw file)', () => {
    writeConfig({ feishuOpenApiOrigin: GATEWAY });
    mergeGlobalConfig({ groupNamePrefix: 'proj-' });
    expect(readGlobalConfig({ fresh: true }).feishuOpenApiOrigin).toBe(GATEWAY);
    expect(larkOpenApiOrigin('feishu')).toBe(GATEWAY);
  });

  describe('a real API caller (Dashboard H5 code exchange)', () => {
    function recordingFetch(urls: string[]): typeof fetch {
      const bodies = [
        { code: 0, app_access_token: 'app-token' },
        { code: 0, data: { open_id: 'ou_gateway_test' } },
      ];
      return (async (input: string | URL | Request) => {
        urls.push(String(input));
        return new Response(JSON.stringify(bodies.shift()), { status: 200 });
      }) as typeof fetch;
    }

    it('sends every request to the configured gateway', async () => {
      writeConfig({ feishuOpenApiOrigin: GATEWAY });
      const urls: string[] = [];
      const exchanger = createFeishuH5CodeExchanger(
        { brand: 'feishu', appId: 'cli_test', appSecret: 'secret' },
        { fetchImpl: recordingFetch(urls) },
      );
      await expect(exchanger.exchange('code')).resolves.toEqual({ openId: 'ou_gateway_test' });
      expect(urls.length).toBe(2);
      for (const url of urls) expect(new URL(url).origin).toBe(GATEWAY);
    });

    it('still uses open.feishu.cn without the setting', async () => {
      const urls: string[] = [];
      const exchanger = createFeishuH5CodeExchanger(
        { brand: 'feishu', appId: 'cli_test', appSecret: 'secret' },
        { fetchImpl: recordingFetch(urls) },
      );
      await exchanger.exchange('code');
      for (const url of urls) expect(new URL(url).origin).toBe('https://open.feishu.cn');
    });
  });
});
