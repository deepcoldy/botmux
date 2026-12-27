import { controlCsrfHeaders } from './control-csrf.js';

export const PLUGIN_MODULE_SAME_ORIGIN_ERROR = 'plugin_module_same_origin_required';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

export class PluginModuleOriginError extends Error {
  readonly code = PLUGIN_MODULE_SAME_ORIGIN_ERROR;

  constructor(message = PLUGIN_MODULE_SAME_ORIGIN_ERROR) {
    super(message);
    this.name = 'PluginModuleOriginError';
  }
}

export interface ResolveSameOriginPluginModuleOptions {
  searchParams?: Record<string, string | undefined>;
}

/**
 * 校验并规范化插件前端动态模块 URL：
 * - 仅允许 http: / https: 协议，且必须与宿主 baseHref 严格同源（拒绝跨源、协议降级与 opaque 'null' origin）；
 * - 显式拒绝空字符串、首尾空白、控制字符、协议相对 URL（//...）、反斜杠路径及内嵌认证信息；
 * - 显式拒绝 data: / blob: / javascript: / file: 等非 HTTP(S) 协议（包括同源 blob:https://...）。
 */
export function resolveSameOriginPluginModuleUrl(
  rawUrl: string,
  baseHref: string = globalThis.location?.href ?? '',
  options?: ResolveSameOriginPluginModuleOptions,
): string {
  if (typeof rawUrl !== 'string' || typeof baseHref !== 'string') {
    throw new PluginModuleOriginError();
  }
  if (
    rawUrl.length === 0
    || rawUrl !== rawUrl.trim()
    || CONTROL_CHAR_RE.test(rawUrl)
    || rawUrl.startsWith('//')
    || rawUrl.startsWith('\\')
    || rawUrl.startsWith('/\\')
    || rawUrl.includes('\\')
  ) {
    throw new PluginModuleOriginError();
  }

  let base: URL;
  try {
    base = new URL(baseHref);
  } catch {
    throw new PluginModuleOriginError();
  }
  if (!ALLOWED_PROTOCOLS.has(base.protocol) || base.origin === 'null') {
    throw new PluginModuleOriginError();
  }

  let resolved: URL;
  try {
    resolved = new URL(rawUrl, base);
  } catch {
    throw new PluginModuleOriginError();
  }

  if (
    !ALLOWED_PROTOCOLS.has(resolved.protocol)
    || resolved.protocol !== base.protocol
    || resolved.origin === 'null'
    || resolved.origin !== base.origin
    || resolved.username !== ''
    || resolved.password !== ''
  ) {
    throw new PluginModuleOriginError();
  }

  if (options?.searchParams) {
    for (const [key, value] of Object.entries(options.searchParams)) {
      if (value !== undefined) {
        resolved.searchParams.set(key, value);
      }
    }
  }

  return resolved.href;
}

/**
 * 统一构造插件写请求头：合并额外头并注入 `x-botmux-csrf`。
 * 若调用方传入了任意大小写形式的 `x-botmux-csrf`，会先剥离再以当前页面真实票据为准。
 */
export function pluginWriteHeaders(
  extra?: Record<string, string | undefined>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) continue;
      if (key.toLowerCase() === 'x-botmux-csrf') continue;
      headers[key] = value;
    }
  }
  return {
    ...headers,
    ...controlCsrfHeaders(),
  };
}

export interface ReadPluginApiJsonOptions {
  /** 当 HTTP 2xx 且响应体显式返回 `{ ok: false }` 时也抛出错误（适用于 market 写接口）。 */
  checkOkField?: boolean;
}

function extractApiErrorMessage(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { error?: unknown; message?: unknown };
  if (typeof record.error === 'string' && record.error.trim().length > 0) {
    return record.error;
  }
  if (typeof record.message === 'string' && record.message.trim().length > 0) {
    return record.message;
  }
  return undefined;
}

/**
 * 安全读取并解析插件 API 响应：
 * 先读文本再 JSON.parse，确保 502 HTML、空响应或畸形响应体安全降级为 `HTTP ${res.status}`，
 * 避免向外抛出裸 `SyntaxError`。
 */
export async function readPluginApiJson<T = any>(
  res: Response,
  options?: ReadPluginApiJsonOptions,
): Promise<T> {
  const fallback = `HTTP ${res.status}`;
  let rawText: string;
  try {
    rawText = await res.text();
  } catch {
    throw new Error(fallback);
  }

  let parsed: unknown;
  let hasJson = false;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
      hasJson = true;
    } catch {
      hasJson = false;
    }
  }

  if (!res.ok) {
    const message = hasJson ? extractApiErrorMessage(parsed) : undefined;
    throw new Error(message ?? fallback);
  }

  if (!hasJson) {
    throw new Error(fallback);
  }

  if (
    options?.checkOkField
    && parsed
    && typeof parsed === 'object'
    && (parsed as { ok?: unknown }).ok === false
  ) {
    const message = extractApiErrorMessage(parsed);
    throw new Error(message ?? fallback);
  }

  return parsed as T;
}

export interface RequestEpochGuard {
  /** 开启新一代请求，返回该请求对应的代次号，此前代次自动失效。 */
  begin(): number;
  /** 主动使当前及之前所有代次失效（如切换路由、关闭弹窗或组件卸载）。 */
  invalidate(): number;
  /** 检查指定代次是否仍是当前有效代次。 */
  isCurrent(epoch: number): boolean;
  /** 返回当前最新代次号。 */
  current(): number;
}

export function createRequestEpochGuard(): RequestEpochGuard {
  let epoch = 0;
  return {
    begin() {
      epoch += 1;
      return epoch;
    },
    invalidate() {
      epoch += 1;
      return epoch;
    },
    isCurrent(candidate: number) {
      return candidate > 0 && candidate === epoch;
    },
    current() {
      return epoch;
    },
  };
}
