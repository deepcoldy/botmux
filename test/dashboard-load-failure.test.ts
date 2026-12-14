import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import {
  dashboardAuthDenialText,
  LoadFailureNotice,
  loadFailureText,
  loadJson,
  readJsonBody,
  type LoadFailure,
} from '../src/dashboard/web/load-failure.js';
import { fetchPickerBots } from '../src/dashboard/web/sessions.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Dashboard 读取失败的分类：网络失败、Dashboard 自身登录失效（鉴权层回 401 HTML 页）、
 * 接口业务失败要分开，空列表只代表「真的没有」。「新建会话」机器人选择器曾把任何失败
 * 折叠成空列表，画成「没有在线的机器人可选」并禁用提交。
 */

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

/** Dashboard 鉴权层未登录 / 登录过期时的真实形状：401 + text/html「Token expired」页。 */
function htmlResponse(status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => { throw new SyntaxError('Unexpected token < in JSON'); },
  } as unknown as Response;
}

let respond: (url: string) => Response | Promise<Response>;
let urls: string[];

beforeEach(() => {
  urls = [];
  respond = () => jsonResponse({ ok: true });
  vi.stubGlobal('fetch', vi.fn(async (input: any) => {
    urls.push(String(input));
    return respond(String(input));
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loadJson — 失败分类', () => {
  it('2xx JSON 原样返回 body', async () => {
    respond = () => jsonResponse({ ok: true, bots: [] });
    await expect(loadJson('/api/x')).resolves.toEqual({ ok: true, body: { ok: true, bots: [] } });
  });

  it('fetch 本身失败（断网 / 地址变化）→ network', async () => {
    respond = () => { throw new TypeError('Failed to fetch'); };
    await expect(loadJson('/api/x')).resolves.toEqual({ ok: false, failure: { kind: 'network' } });
  });

  it('401 且响应不是 JSON（鉴权层 HTML 页）→ dashboard-auth', async () => {
    respond = () => htmlResponse(401);
    await expect(loadJson('/api/x')).resolves.toEqual({ ok: false, failure: { kind: 'dashboard-auth' } });
  });

  it('401 带鉴权层错误码（unauthorized / authentication_required）→ dashboard-auth', async () => {
    for (const error of ['unauthorized', 'authentication_required']) {
      respond = () => jsonResponse({ ok: false, error }, 401);
      await expect(loadJson('/api/x')).resolves.toEqual({ ok: false, failure: { kind: 'dashboard-auth' } });
    }
  });

  it('401 带业务错误码（飞书 user_login_required）→ http，保留 code 与 message', async () => {
    respond = () => jsonResponse({ ok: false, error: 'user_login_required', message: '缺授权' }, 401);
    await expect(loadJson('/api/x')).resolves.toEqual({
      ok: false,
      failure: { kind: 'http', status: 401, code: 'user_login_required', message: '缺授权' },
    });
  });

  it('user_login_required 401 携带 loginAppId 时透传到 failure.authAppId', async () => {
    respond = () => jsonResponse(
      { ok: false, error: 'user_login_required', message: '缺授权', loginAppId: 'cli_other' },
      401,
    );
    await expect(loadJson('/api/feed-groups')).resolves.toEqual({
      ok: false,
      failure: {
        kind: 'http',
        status: 401,
        code: 'user_login_required',
        message: '缺授权',
        authAppId: 'cli_other',
      },
    });
  });

  it('5xx / 2xx 但 ok:false / 2xx 但不是 JSON → http', async () => {
    respond = () => htmlResponse(502);
    await expect(loadJson('/api/x')).resolves.toEqual({ ok: false, failure: { kind: 'http', status: 502 } });

    respond = () => jsonResponse({ ok: false, error: 'bot_config_unavailable' }, 200);
    await expect(loadJson('/api/x')).resolves.toEqual({
      ok: false, failure: { kind: 'http', status: 200, code: 'bot_config_unavailable' },
    });

    respond = () => htmlResponse(200);
    await expect(loadJson('/api/x')).resolves.toEqual({
      ok: false, failure: { kind: 'http', status: 200, code: 'invalid_response' },
    });
  });

  it('2xx 响应体下载中途断流（真实 ReadableStream error）→ network，不是 invalid_response', async () => {
    // R2 P2 回归：连接在 body 传输途中断开时 response.json() 以 TypeError 拒绝，
    // 旧实现 .catch(() => undefined) 把它和 JSON 语法错误合并，误报 invalid_response。
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":true,"bots":['));
        controller.error(new TypeError('terminated'));
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    await expect(loadJson('/api/x')).resolves.toEqual({ ok: false, failure: { kind: 'network' } });
  });

  it('2xx 完整响应但内容不是 JSON（真实 Response，SyntaxError 路径）→ http/invalid_response', async () => {
    // 正对照：同样是 response.json() 拒绝，完整 HTML 体的 JSON 解析失败必须仍归
    // invalid_response，证明上面的 network 判定针对的是流中断而非所有解析失败。
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<h1>Token expired</h1>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })));
    await expect(loadJson('/api/x')).resolves.toEqual({
      ok: false, failure: { kind: 'http', status: 200, code: 'invalid_response' },
    });
  });

  it('401 HTML 页（真实 Response）仍归 dashboard-auth', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<h1>Token expired</h1>', {
      status: 401,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })));
    await expect(loadJson('/api/x')).resolves.toEqual({
      ok: false, failure: { kind: 'dashboard-auth' },
    });
  });
});

describe('fetchPickerBots — 失败不能折叠成空列表', () => {
  it('成功：返回机器人；缺 botName 时用 larkAppId', async () => {
    respond = () => jsonResponse({ bots: [{ larkAppId: 'cli_a', botName: 'A' }, { larkAppId: 'cli_b' }, { botName: 'no id' }] });
    await expect(fetchPickerBots()).resolves.toEqual({
      ok: true,
      bots: [{ larkAppId: 'cli_a', botName: 'A' }, { larkAppId: 'cli_b', botName: 'cli_b' }],
    });
    expect(urls).toEqual(['/api/groups']);
  });

  it('成功但确实没有机器人：ok + 空列表（这才是「没有在线的机器人」）', async () => {
    respond = () => jsonResponse({ bots: [] });
    await expect(fetchPickerBots()).resolves.toEqual({ ok: true, bots: [] });
  });

  it('网络失败 / Dashboard 登录失效 / 接口报错：ok:false 并带上分类', async () => {
    respond = () => { throw new TypeError('Failed to fetch'); };
    await expect(fetchPickerBots()).resolves.toEqual({ ok: false, failure: { kind: 'network' } });

    respond = () => htmlResponse(401);
    await expect(fetchPickerBots()).resolves.toEqual({ ok: false, failure: { kind: 'dashboard-auth' } });

    respond = () => jsonResponse({ ok: false, error: 'boom' }, 500);
    await expect(fetchPickerBots()).resolves.toEqual({ ok: false, failure: { kind: 'http', status: 500, code: 'boom' } });
  });
});

describe('LoadFailureNotice', () => {
  function render(failure: LoadFailure, onRetry = vi.fn()) {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(LoadFailureNotice, { failure, className: 'cs-warn', onRetry }));
    });
    return { renderer, onRetry };
  }

  it('按分类给出不同的原因说明，并提供重试', () => {
    const kinds: LoadFailure[] = [
      { kind: 'network' },
      { kind: 'dashboard-auth' },
      { kind: 'http', status: 500, message: 'upstream down' },
    ];
    const texts = kinds.map(failure => {
      const { renderer, onRetry } = render(failure);
      const root = renderer.root.findByProps({ role: 'alert' });
      expect(root.props.className).toBe('cs-warn');
      expect(root.findByType('small').props.children).toBe(loadFailureText(failure));
      act(() => root.findByType('button').props.onClick());
      expect(onRetry).toHaveBeenCalledTimes(1);
      return loadFailureText(failure);
    });
    expect(new Set(texts).size).toBe(kinds.length);
    expect(texts[2]).toContain('upstream down');
  });

  it('http 失败没有 message 时退到错误码，再退到 HTTP 状态', () => {
    expect(loadFailureText({ kind: 'http', status: 503, code: 'feed_group_api_unavailable' })).toContain('feed_group_api_unavailable');
    expect(loadFailureText({ kind: 'http', status: 503 })).toContain('HTTP 503');
  });
});

describe('dashboardAuthDenialText — write / OAuth 401s', () => {
  // 写操作与授权接口被 Dashboard 自身登录层拒绝时，调用方只拿到「HTTP 401」；
  // 这里把它翻译成可操作的重新登录指引，飞书业务 401 仍交给调用方原样处理。
  const res = (status: number, headers: Record<string, string> = {}) => ({ status, headers: new Headers(headers) });

  it('maps the Dashboard login layer 401 (HTML page or unauthorized code) to the re-login hint', () => {
    const expected = loadFailureText({ kind: 'dashboard-auth' });
    expect(dashboardAuthDenialText(res(401), undefined)).toBe(expected);
    expect(dashboardAuthDenialText(res(401), {})).toBe(expected);
    expect(dashboardAuthDenialText(res(401), { ok: false, error: 'unauthorized' })).toBe(expected);
  });

  it('tells a Workbench-only identity apart from an expired login', () => {
    const text = dashboardAuthDenialText(res(401, { 'x-botmux-auth-scope': 'workbench' }), undefined);
    expect(text).toBeTruthy();
    expect(text).not.toBe(loadFailureText({ kind: 'dashboard-auth' }));
    expect(text).toContain('botmux dashboard');
  });

  it('leaves Feishu label OAuth 401s and non-401 failures to the caller', () => {
    expect(dashboardAuthDenialText(
      res(401, { 'x-botmux-auth-scope': 'feishu-user' }),
      { ok: false, error: 'user_login_required' },
    )).toBeUndefined();
    expect(dashboardAuthDenialText(res(403), undefined)).toBeUndefined();
    expect(dashboardAuthDenialText(res(500), { ok: false, error: 'boom' })).toBeUndefined();
  });
});

describe('readJsonBody — 区分完整非 JSON 与 body 断流', () => {
  it('完整但非 JSON（鉴权层 HTML 页）给 body=undefined，不算断流', async () => {
    const response = new Response('<h1>Token expired</h1>', {
      status: 401,
      headers: { 'content-type': 'text/html' },
    });
    await expect(readJsonBody(response)).resolves.toEqual({ body: undefined });
  });

  it('body 下载中途报错归为 streamFailure，而不是 SyntaxError', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":false'));
        controller.error(new TypeError('terminated'));
      },
    });
    const response = new Response(stream, { status: 401, headers: { 'content-type': 'application/json' } });
    await expect(readJsonBody(response)).resolves.toEqual({ streamFailure: true });
  });
});
