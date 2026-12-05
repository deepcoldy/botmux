/**
 * Platform-provided client defaults live apart from the user's config.json.
 * The cache is authoritative only while platform.json says the host is bound;
 * lark-hosts.ts applies that binding gate when resolving an OpenAPI origin.
 */
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeOpenApiBaseUrl,
  type LarkOpenApiBaseUrls,
  type OpenApiBaseUrlBrand,
} from '../im/lark/open-api-base-url.js';
import {
  readSecureHostFileSync,
  unlinkSecureHostFileSync,
  writeSecureHostFileSync,
} from './secure-host-file.js';

export interface PlatformClientDefaultsOwner {
  /** 下发这份默认值的绑定平台地址（PlatformBinding.platformUrl）。 */
  platformUrl: string;
  /** 下发这份默认值的机器身份（PlatformBinding.machineId）。 */
  machineId: string;
}

export interface PlatformClientDefaults {
  larkOpenApiBaseUrls?: LarkOpenApiBaseUrls;
  /** 这份缓存所属的绑定身份；重绑到别的平台/机器后，旧缓存即使残留也不得生效。 */
  owner?: PlatformClientDefaultsOwner;
}

function isOwnerIdentity(raw: unknown): raw is PlatformClientDefaultsOwner {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw)
    && typeof (raw as PlatformClientDefaultsOwner).platformUrl === 'string'
    && typeof (raw as PlatformClientDefaultsOwner).machineId === 'string';
}

const BRANDS: readonly OpenApiBaseUrlBrand[] = ['feishu', 'lark'];
const warnedValues = new Set<string>();
const listeners = new Set<() => void>();
let readCache: { path: string; identity: string; value: PlatformClientDefaults } | null = null;

export function platformClientDefaultsPath(): string {
  return join(homedir(), '.botmux', 'data', 'platform-client-defaults.json');
}

function warnOnce(key: string, message: string): void {
  if (warnedValues.has(key)) return;
  warnedValues.add(key);
  console.warn(`[platform-defaults] ${message}`);
}

/** Test cleanup and explicit reload hook; does not write or delete user state. */
export function invalidatePlatformClientDefaultsCache(): void {
  readCache = null;
}

/** Test cleanup for warning de-duplication. */
export function __testOnly_resetPlatformClientDefaultsWarnings(): void {
  warnedValues.clear();
}

export function onPlatformClientDefaultsChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publishChange(): void {
  readCache = null;
  for (const listener of listeners) {
    try { listener(); } catch { /* one observer must not block the others */ }
  }
}

/** Read and normalize the cache. Corrupt/unreadable values degrade to no defaults. */
export function readPlatformClientDefaults(): PlatformClientDefaults {
  const path = platformClientDefaultsPath();
  let identity = 'missing';
  try {
    const stat = statSync(path);
    identity = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch { /* absent is the normal unbound/default state */ }
  if (readCache?.path === path && readCache.identity === identity) return readCache.value;
  let value: PlatformClientDefaults = {};
  try {
    const text = readSecureHostFileSync(path);
    if (text !== null) {
      const raw: unknown = JSON.parse(text);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
      const urls = (raw as Record<string, unknown>).larkOpenApiBaseUrls;
      if (urls !== undefined && (!urls || typeof urls !== 'object' || Array.isArray(urls))) {
        throw new Error('invalid larkOpenApiBaseUrls');
      }
      const normalized: LarkOpenApiBaseUrls = {};
      for (const brand of BRANDS) {
        const candidate = (urls as Record<string, unknown> | undefined)?.[brand];
        if (candidate === undefined) continue;
        try { normalized[brand] = normalizeOpenApiBaseUrl(candidate); }
        catch { warnOnce(`read:${brand}:${String(candidate)}`, `忽略非法的 ${brand} OpenAPI 基址缓存`); }
      }
      const owner = isOwnerIdentity((raw as Record<string, unknown>).owner)
        ? (raw as { owner: PlatformClientDefaultsOwner }).owner
        : undefined;
      if (Object.keys(normalized).length > 0) value = { larkOpenApiBaseUrls: normalized, ...(owner ? { owner } : {}) };
    }
  } catch (error) {
    warnOnce(`parse:${path}:${String(error)}`, '读取平台默认基址缓存失败，本次按未下发处理');
  }
  readCache = { path, identity, value };
  return value;
}

/**
 * Apply the optional `registered.clientDefaults` control-frame field.
 * Undefined is left to the caller (field absent = no protocol update). Null or
 * an empty object clears the cache. Invalid individual URLs are ignored, so a
 * bad new value cannot destroy the last known-good default for that brand.
 * `owner` stamps the active binding identity so a stale cache from a previous
 * platform/machine cannot take effect after a rebind.
 */
export function applyPlatformClientDefaults(raw: unknown, owner?: PlatformClientDefaultsOwner): void {
  if (raw === null) {
    clearPlatformClientDefaults();
    return;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnOnce(`shape:${String(raw)}`, '忽略非法的 clientDefaults 控制帧字段');
    return;
  }
  const cached = readPlatformClientDefaults();
  // 只有缓存 owner 与本次帧的绑定身份完全一致时才允许增量继承旧 URL；
  // owner 变化（重绑、旧残留、不同平台下发）必须从空品牌层开始 merge，
  // 否则新 owner 的部分帧会把旧 owner 的另一品牌配置继承并「洗」成新 owner。
  const sameOwner = !!owner && !!cached.owner
    && cached.owner.platformUrl === owner.platformUrl
    && cached.owner.machineId === owner.machineId;
  const current: LarkOpenApiBaseUrls = sameOwner ? (cached.larkOpenApiBaseUrls ?? {}) : {};
  const next: LarkOpenApiBaseUrls = { ...current };
  const input = (raw as Record<string, unknown>).larkOpenApiBaseUrls;
  if (input === undefined || input === null) {
    for (const brand of BRANDS) delete next[brand];
  } else if (typeof input !== 'object' || Array.isArray(input)) {
    warnOnce(`urls-shape:${String(input)}`, '忽略非法的 clientDefaults.larkOpenApiBaseUrls');
    return;
  } else {
    for (const brand of BRANDS) {
      const record = input as Record<string, unknown>;
      if (!Object.hasOwn(record, brand)) continue;
      const candidate = record[brand];
      if (candidate === null || candidate === '') {
        delete next[brand];
        continue;
      }
      try { next[brand] = normalizeOpenApiBaseUrl(candidate); }
      catch { warnOnce(`frame:${brand}:${String(candidate)}`, `忽略平台下发的非法 ${brand} OpenAPI 基址`); }
    }
  }
  const urlsChanged = BRANDS.some(brand => current[brand] !== next[brand]);
  // owner 变化本身也要落盘：即使 URL 完全相同，也必须把缓存的 owner 重盖为
  // 本次身份，否则运行时身份校验会拒绝新平台明确下发的同值网关。
  const ownerChanged = owner !== undefined
    && (!cached.owner
      || cached.owner.platformUrl !== owner.platformUrl
      || cached.owner.machineId !== owner.machineId);
  const changed = urlsChanged || ownerChanged;
  if (Object.keys(next).length === 0) {
    clearPlatformClientDefaults();
    return;
  }
  if (!changed) return;
  try {
    writeSecureHostFileSync(
      platformClientDefaultsPath(),
      `${JSON.stringify({ larkOpenApiBaseUrls: next, ...(owner ? { owner } : {}) }, null, 2)}\n`,
    );
    publishChange();
  } catch (error) {
    warnOnce(`write:${String(error)}`, '平台默认基址缓存落盘失败，保留原配置');
  }
}

/**
 * Rebind path: remove the previous platform's defaults cache BEFORE the new
 * binding is committed. Unlike {@link clearPlatformClientDefaults} (unbind is
 * best-effort and swallows unlink errors), a failure here must propagate so
 * `writePlatformBinding` aborts instead of persisting the dangerous combination
 * "new binding B + old platform A gateway cache".
 */
export function clearPlatformClientDefaultsForRebind(): void {
  const hadValues = Object.keys(readPlatformClientDefaults().larkOpenApiBaseUrls ?? {}).length > 0;
  let removed = false;
  try {
    removed = unlinkSecureHostFileSync(platformClientDefaultsPath());
  } catch (error) {
    readCache = null;
    throw new Error(
      `切换平台绑定前清理旧平台默认基址缓存失败，已中止绑定写入: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  readCache = null;
  if (removed || hadValues) publishChange();
}

/** Clear only platform-owned state; never touches the user's config.json. */
export function clearPlatformClientDefaults(): void {
  const hadValues = Object.keys(readPlatformClientDefaults().larkOpenApiBaseUrls ?? {}).length > 0;
  let removed = false;
  try { removed = unlinkSecureHostFileSync(platformClientDefaultsPath()); }
  catch { /* missing or already-unreadable cache is equivalent to cleared */ }
  readCache = null;
  if (removed || hadValues) publishChange();
}
