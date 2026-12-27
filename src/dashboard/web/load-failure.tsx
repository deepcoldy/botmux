import type React from 'react';
import { t } from './ui.js';

/**
 * Dashboard 前端「读取接口失败」的统一分类，让对话框把失败如实画成失败，而不是
 * 画成「空列表」或交给与原因无关的补救按钮：
 *
 * - `network`：请求根本没发出去 / 没回来，或响应体下载途中断流（断网、Dashboard
 *   地址变了、服务停了、连接中途断开）。
 * - `dashboard-auth`：Dashboard 自己的登录层拒绝了请求。未登录 / 登录过期时鉴权层回的是
 *   HTML「Token expired」页（没有 JSON 错误码），部分处理器回 `unauthorized` /
 *   `authentication_required`。补救是重新登录 Dashboard，不是业务授权。
 * - `http`：接口自己给出的失败（带业务错误码，如飞书标签的 `user_login_required`）。
 */
export type LoadFailure =
  | { kind: 'network' }
  | { kind: 'dashboard-auth' }
  | {
      kind: 'http';
      status: number;
      code?: string;
      message?: string;
      /**
       * 服务端归一「飞书用户授权缺失」401 时携带的、真正需要重新授权的 bot
       * appId（多 bot 混合失败时用于把 auth-url 指向正确的 bot）。
       */
      authAppId?: string;
    };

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
  const authAppId = nonEmptyString(record.loginAppId);
  if (status === 401 && (!code || DASHBOARD_AUTH_ERROR_CODES.has(code))) return { kind: 'dashboard-auth' };
  return {
    kind: 'http',
    status,
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
    ...(authAppId ? { authAppId } : {}),
  };
}

/**
 * 读取 JSON 响应体，区分两种 `response.json()` 拒绝：
 * - `SyntaxError`：响应体完整但不是 JSON（如鉴权层的 HTML 页）→ 返回
 *   `{ body: undefined }`，交给调用方按 HTTP 状态或 `invalid_response` 分类；
 * - 其它异常（典型是 body 流在下载途中断开，如 undici 的 `TypeError: terminated`）：
 *   连接在响应体传输中死掉，属于网络失败 → 返回 `{ streamFailure: true }`。
 * 不能用一个 `.catch(() => undefined)` 把两者合并，否则流中断会被误报成
 * 「服务返回非法响应」或「Dashboard 登录失效」，引导用户去做错误的补救。
 */
export async function readJsonBody(response: Response): Promise<{ body: unknown } | { streamFailure: true }> {
  try {
    return { body: await response.json() };
  } catch (error) {
    if (error instanceof SyntaxError) return { body: undefined };
    return { streamFailure: true };
  }
}

/**
 * 供「写操作回执」类调用点使用：把响应体下载断流单独分类为网络失败。
 * 调用方不能用 `response.json().catch(() => ({}))` 把断流吞成空 body——
 * 那会让 HTTP 200 + 断流的响应走到通用错误分支，提示「请求失败（HTTP 200）」，
 * 把网络问题误报成服务端通用错误。完整但非 JSON（如鉴权 HTML）仍返回
 * `{ kind: 'json', body: undefined }`，由调用方按 HTTP 状态分类。
 */
export async function readActionJson(
  response: Response,
): Promise<{ kind: 'json'; body: unknown } | { kind: 'network' }> {
  const read = await readJsonBody(response);
  if ('streamFailure' in read) return { kind: 'network' };
  return { kind: 'json', body: read.body };
}

/**
 * GET 一个 JSON 接口，**不抛错**：网络失败、非 2xx、`ok:false`、2xx 却不是 JSON
 * 都以 `{ ok: false, failure }` 返回，由调用方决定怎么展示。
 */
export async function loadJson<T = any>(url: string): Promise<LoadResult<T>> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    return { ok: false, failure: { kind: 'network' } };
  }
  const read = await readJsonBody(response);
  if ('streamFailure' in read) return { ok: false, failure: { kind: 'network' } };
  const body: unknown = read.body;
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

/**
 * Workbench 窄身份由 `x-botmux-auth-scope: workbench` 响应头明确标识，判定只依赖
 * 状态码与响应头、不依赖响应体；因此即使 body 下载中途断流，这个分类仍然可信。
 * 全局 fetch 守卫对该 scope 返回 ignore，调用方的提示是唯一的管理登录指引来源。
 */
export function workbenchScopeDenialText(
  response: { status: number; headers?: Pick<Headers, 'get'> },
): string | undefined {
  if (response.status === 401 && response.headers?.get('x-botmux-auth-scope') === 'workbench') {
    return t('loadFailure.workbenchOnly');
  }
  return undefined;
}

/**
 * 写操作 / 飞书授权接口回 401 时，判断是不是 Dashboard 自身登录层的拒绝，是则给出
 * 可操作的重新登录指引，否则返回 undefined 交给调用方展示接口自己的错误：
 *
 * - `x-botmux-auth-scope: workbench`：当前身份只有工作台权限，换一个管理登录才行
 *   （只看响应头，body 断流也成立，见 {@link workbenchScopeDenialText}）；
 * - 鉴权层的 HTML「Token expired」页或 `unauthorized` 类错误码：登录缺失或已过期；
 * - 飞书标签的 `user_login_required` 等业务 401 不在此列，由调用方按原路径处理。
 *
 * 否则这些失败只会显示「HTTP 401」，用户不知道该重新登录 Dashboard。
 */
export function dashboardAuthDenialText(
  response: { status: number; headers?: Pick<Headers, 'get'> },
  body: unknown,
): string | undefined {
  if (response.status !== 401) return undefined;
  const workbench = workbenchScopeDenialText(response);
  if (workbench) return workbench;
  const failure = classifyHttpFailure(response.status, body);
  return failure.kind === 'dashboard-auth' ? loadFailureText(failure) : undefined;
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
