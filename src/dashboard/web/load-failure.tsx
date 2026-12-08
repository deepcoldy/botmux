import type React from 'react';
import { t } from './ui.js';

/**
 * Dashboard 前端「读取接口失败」的统一分类，让对话框把失败如实画成失败，而不是
 * 画成「空列表」或交给与原因无关的补救按钮：
 *
 * - `network`：请求根本没发出去 / 没回来（断网、Dashboard 地址变了、服务停了）。
 * - `dashboard-auth`：Dashboard 自己的登录层拒绝了请求。未登录 / 登录过期时鉴权层回的是
 *   HTML「Token expired」页（没有 JSON 错误码），部分处理器回 `unauthorized` /
 *   `authentication_required`。补救是重新登录 Dashboard，不是业务授权。
 * - `http`：接口自己给出的失败（带业务错误码，如飞书标签的 `user_login_required`）。
 */
export type LoadFailure =
  | { kind: 'network' }
  | { kind: 'dashboard-auth' }
  | { kind: 'http'; status: number; code?: string; message?: string };

export type LoadResult<T> = { ok: true; body: T } | { ok: false; failure: LoadFailure };

/** Dashboard 鉴权层（而非业务接口）401 时可能带的错误码。 */
const DASHBOARD_AUTH_ERROR_CODES = new Set(['unauthorized', 'authentication_required']);

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** 按 HTTP 状态与（可能解析失败的）响应体给失败分类。`body` 为 undefined 表示响应不是 JSON。 */
export function classifyHttpFailure(status: number, body: unknown): LoadFailure {
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const code = nonEmptyString(record.error);
  const message = nonEmptyString(record.message);
  if (status === 401 && (!code || DASHBOARD_AUTH_ERROR_CODES.has(code))) return { kind: 'dashboard-auth' };
  return {
    kind: 'http',
    status,
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
  };
}

/**
 * GET 一个 JSON 接口，**不抛错**：网络失败、非 2xx、`ok:false`、2xx 却不是 JSON 都以
 * `{ ok: false, failure }` 返回，由调用方决定怎么展示。
 */
export async function loadJson<T = any>(url: string): Promise<LoadResult<T>> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    return { ok: false, failure: { kind: 'network' } };
  }
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) return { ok: false, failure: classifyHttpFailure(response.status, body) };
  if (!body || typeof body !== 'object') {
    return { ok: false, failure: { kind: 'http', status: response.status, code: 'invalid_response' } };
  }
  if ((body as Record<string, unknown>).ok === false) {
    return { ok: false, failure: classifyHttpFailure(response.status, body) };
  }
  return { ok: true, body: body as T };
}

export function loadFailureText(failure: LoadFailure): string {
  if (failure.kind === 'network') return t('loadFailure.network');
  if (failure.kind === 'dashboard-auth') return t('loadFailure.dashboardAuth');
  return t('loadFailure.http', { reason: failure.message ?? failure.code ?? `HTTP ${failure.status}` });
}

/** 读取失败的提示行 + 「重试」按钮。`className` 是各页自己的样式钩子。 */
export function LoadFailureNotice(props: {
  failure: LoadFailure;
  className: string;
  onRetry: () => void;
}): React.JSX.Element {
  return (
    <div className={props.className} role="alert" data-load-failure={props.failure.kind}>
      <small>{loadFailureText(props.failure)}</small>{' '}
      <button type="button" onClick={props.onRetry}>{t('loadFailure.retry')}</button>
    </div>
  );
}
