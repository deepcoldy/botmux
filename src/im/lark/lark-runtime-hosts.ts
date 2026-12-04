/** Node-only OpenAPI origin resolution. Browser-safe host constants and AppLinks
 *  remain in lark-hosts.ts; this module must never enter the dashboard bundle. */
import { readGlobalOpenApiBaseUrls } from '../../global-config.js';
import { readPlatformBinding } from '../../platform/binding.js';
import { readPlatformClientDefaults } from '../../platform/client-defaults.js';
import {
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
  const platform = readPlatformBinding()
    ? readPlatformClientDefaults().larkOpenApiBaseUrls?.[brand]
    : undefined;
  return { ...base, openApi: resolveOpenApiBaseUrl(brand, { bot, env, user, platform }) };
}

export function sdkDomain(brand: Brand = 'feishu', openApiBaseUrl?: string): string {
  return larkHosts(brand, openApiBaseUrl).openApi;
}
