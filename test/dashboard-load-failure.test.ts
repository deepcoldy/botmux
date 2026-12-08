import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import {
  LoadFailureNotice,
  loadFailureText,
  loadJson,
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
