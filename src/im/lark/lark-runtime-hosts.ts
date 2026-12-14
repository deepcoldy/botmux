/** Node-only OpenAPI origin resolution. Browser-safe host constants and AppLinks
 *  remain in lark-hosts.ts; this module must never enter the dashboard bundle. */
import { readGlobalOpenApiBaseUrls } from '../../global-config.js';
import { readPlatformBinding } from '../../platform/binding.js';
import { readPlatformClientDefaults } from '../../platform/client-defaults.js';
import {
  assertClientAssertionCustomBaseSupported,
  normalizeOpenApiBaseUrl,
  openApiBaseUrlEnvVar,
  resolveOpenApiBaseUrl,
} from './open-api-base-url.js';
import { larkHosts as officialLarkHosts, type Brand, type LarkHosts } from './lark-hosts.js';

export { appCenterAppLink, chatAppLink, normalizeBrand, threadAppLink } from './lark-hosts.js';
export type { Brand, LarkHosts } from './lark-hosts.js';

const warnedInvalidValues = new Set<string>();

function forgivingOverride(raw: unknown, source: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  try { return normalizeOpenApiBaseUrl(raw); }
  catch {
    const key = `${source}:${typeof raw}:${String(raw)}`;
    if (!warnedInvalidValues.has(key)) {
      warnedInvalidValues.add(key);
      console.warn(`[lark] 忽略非法的 ${source}；继续使用下一优先级或官方默认基址`);
    }
    return undefined;
  }
}

export function __testOnly_resetRuntimeOpenApiBaseUrlWarnings(): void {
  warnedInvalidValues.clear();
}

/** Bot > brand env > user config > bound-platform default > official endpoint. */
export function larkHosts(brand: Brand = 'feishu', openApiBaseUrl?: string): LarkHosts {
  const base = officialLarkHosts(brand);
  const bot = forgivingOverride(openApiBaseUrl, `${brand} Bot openApiBaseUrl`);
  const envName = openApiBaseUrlEnvVar(brand);
  const env = forgivingOverride(process.env[envName], envName);
  const user = readGlobalOpenApiBaseUrls()[brand];
  // 平台缓存只在其 owning platform/machine 与当前绑定一致时生效：重绑的两步
  // 写入若在极端中断下留下「B 绑定 + A 缓存」，身份不匹配会在这里 fail-closed
  // 回退，而不是让旧平台网关在新绑定下继续生效。
  const binding = readPlatformBinding();
  const cachedDefaults = readPlatformClientDefaults();
  const platform = binding && cachedDefaults.owner
    && cachedDefaults.owner.platformUrl === binding.platformUrl
    && cachedDefaults.owner.machineId === binding.machineId
    ? cachedDefaults.larkOpenApiBaseUrls?.[brand]
    : undefined;
  return { ...base, openApi: resolveOpenApiBaseUrl(brand, { bot, env, user, platform }) };
}

export function sdkDomain(brand: Brand = 'feishu', openApiBaseUrl?: string): string {
  return larkHosts(brand, openApiBaseUrl).openApi;
}

/**
 * Resolve the FIVE-LAYER effective OpenAPI origin for a bot (bot field > brand
 * env > user config > bound-platform default > official) and enforce the
 * clientAssertion combo boundary against that EFFECTIVE origin — not merely the
 * raw per-bot field, since env/user/platform layers can also point a keyless
 * assertion bot at a private gateway. Throws the actionable unsupported-combo
 * error; otherwise returns the effective domain for SDK/WS construction.
 */
export function assertEffectiveClientAssertionCombo(
  brand: Brand = 'feishu',
  botOpenApiBaseUrl: string | undefined,
  clientAssertionActive: boolean,
  hasOauthBaseUrl = false,
): string {
  const effective = larkHosts(brand, botOpenApiBaseUrl).openApi;
  assertClientAssertionCustomBaseSupported({
    clientAssertionActive,
    openApiBaseUrl: effective,
    hasOauthBaseUrl,
  });
  return effective;
}
