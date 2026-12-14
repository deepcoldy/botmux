import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import {
  FeedGroupAuthOverlay,
  FeedGroupAuthPrompt,
  useFeedGroups,
  type FeedGroupsState,
  type UseFeedGroupsOptions,
} from '../src/dashboard/web/feed-groups.js';
import { dashboardAuthDenialText, loadFailureText, type LoadFailure } from '../src/dashboard/web/load-failure.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * groups 页「新建群聊」与 sessions 页「新建会话」共用的飞书标签读取 + 授权状态机。
 * 两处原先各手写一份逐行相同的实现（1s 轮询 /api/feed-groups、auth-url、callback），
 * 这里钉住抽出后的行为：首次读取、读取失败、授权弹层的轮询自动关闭、粘贴回调、
 * 失败回调给各页自己展示、reset、以及 enabled / reloadKey 控制的重读。
 */

type Call = { url: string; method: string; body?: any };

function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 500): Response {
  return { ok, status, json: async () => body } as unknown as Response;
}

/** 服务端缺飞书标签用户授权时的真实响应（`/api/feed-groups` 的 401 JSON）。 */
function loginRequiredResponse(message = '尚未获得飞书标签权限'): Response {
  return jsonResponse({ ok: false, error: 'user_login_required', message }, false, 401);
}

/** Dashboard 自身未登录 / 登录过期：鉴权层回 401 + HTML 页，没有 JSON 错误码。 */
function dashboardAuthResponse(): Response {
  return { ok: false, status: 401, json: async () => { throw new SyntaxError('Unexpected token <'); } } as unknown as Response;
}

/**
 * 401 响应头已返回，但 JSON body 下载中途断流：真实 ReadableStream 在吐出半截
 * JSON 后以 TypeError 报错。`response.json()` 因此以非 SyntaxError 拒绝，必须按
 * 网络失败处理，不能折叠成空 body 后误判成 Dashboard 登录失效。
 */
function truncatedStream401(headers: Record<string, string> = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"ok":false,"error":"unauthor'));
      controller.error(new TypeError('terminated'));
    },
  });
  return new Response(stream, {
    status: 401,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

let calls: Call[];
let handler: (call: Call) => Response | Promise<Response>;

function listBody(groups: Array<{ groupId: string; name: string }>, larkAppId = 'cli_a') {
  return { ok: true, groups, larkAppId };
}

function mountHook(initial: UseFeedGroupsOptions) {
  const latest: { current: FeedGroupsState | null } = { current: null };
  let options = initial;
  function Harness() {
    latest.current = useFeedGroups(options);
    return null;
  }
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => { renderer = TestRenderer.create(React.createElement(Harness)); });
  return {
    get feed() { return latest.current!; },
    rerender(next: UseFeedGroupsOptions) {
      options = next;
      act(() => { renderer.update(React.createElement(Harness)); });
    },
    unmount() { act(() => renderer.unmount()); },
  };
}

/** 让挂载 effect 里发起的 fetch 与其后续 setState 都落地。 */
async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}

beforeEach(() => {
  calls = [];
  handler = () => jsonResponse(listBody([]));
  (globalThis as any).window = globalThis;
  vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return handler(call);
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (globalThis as any).window;
});

describe('useFeedGroups — 读取', () => {
  it('挂载即读取一次：loading 先为 true，成功后带出标签与 larkAppId、清空 error', async () => {
    handler = () => jsonResponse(listBody([{ groupId: 'g1', name: '研发' }], 'cli_x'));
    const h = mountHook({ onAuthError: vi.fn() });
    expect(h.feed.loading).toBe(true);
    await flush();
    expect(h.feed.loading).toBe(false);
    expect(h.feed.groups).toEqual([{ groupId: 'g1', name: '研发' }]);
    expect(h.feed.appId).toBe('cli_x');
    expect(h.feed.error).toBe('');
    expect(calls.map(c => c.url)).toEqual(['/api/feed-groups']);
    h.unmount();
  });

  it('缺飞书标签授权（user_login_required）：needsFeishuAuth，error 用服务端说明；loading 收起', async () => {
    handler = () => loginRequiredResponse('尚未授权');
    const h = mountHook({ onAuthError: vi.fn() });
    await flush();
    expect(h.feed.needsFeishuAuth).toBe(true);
    expect(h.feed.error).toBe('尚未授权');
    expect(h.feed.loading).toBe(false);
    expect(h.feed.groups).toEqual([]);
    h.unmount();
  });

  it('其它失败不是飞书授权问题：Dashboard 登录失效 / 网络失败 / 接口报错各自分类', async () => {
    const cases: Array<[() => Response | Promise<Response>, LoadFailure]> = [
      [dashboardAuthResponse, { kind: 'dashboard-auth' }],
      [() => { throw new TypeError('Failed to fetch'); }, { kind: 'network' }],
      [() => jsonResponse({}, false, 502), { kind: 'http', status: 502 }],
    ];
    for (const [respond, failure] of cases) {
      handler = respond;
      const h = mountHook({ onAuthError: vi.fn() });
      await flush();
      expect(h.feed.failure).toEqual(failure);
      expect(h.feed.needsFeishuAuth).toBe(false);
      expect(h.feed.error).toBe(loadFailureText(failure));
      expect(h.feed.loading).toBe(false);
      h.unmount();
    }
  });

  it('reload 重新读取：恢复后清掉失败并带出列表', async () => {
    let up = false;
    handler = () => up ? jsonResponse(listBody([{ groupId: 'g9', name: '恢复' }])) : dashboardAuthResponse();
    const h = mountHook({ onAuthError: vi.fn() });
    await flush();
    expect(h.feed.failure).toEqual({ kind: 'dashboard-auth' });

    up = true;
    act(() => h.feed.reload());
    await flush();
    expect(calls).toHaveLength(2);
    expect(h.feed.failure).toBeNull();
    expect(h.feed.error).toBe('');
    expect(h.feed.groups).toEqual([{ groupId: 'g9', name: '恢复' }]);
    h.unmount();
  });

  it('enabled=false 不发请求；变为 true 才读取；reloadKey 变化重读', async () => {
    const h = mountHook({ enabled: false, reloadKey: 1, onAuthError: vi.fn() });
    await flush();
    expect(calls).toHaveLength(0);
    expect(h.feed.loading).toBe(false);

    h.rerender({ enabled: true, reloadKey: 1, onAuthError: vi.fn() });
    await flush();
    expect(calls).toHaveLength(1);

    h.rerender({ enabled: true, reloadKey: 1, onAuthError: vi.fn() });
    await flush();
    expect(calls).toHaveLength(1);

    h.rerender({ enabled: true, reloadKey: 2, onAuthError: vi.fn() });
    await flush();
    expect(calls).toHaveLength(2);
    h.unmount();
  });

  it('select 同时写 selectedId 与 newName；reset 清掉选择、error 与授权弹层但保留已读到的列表', async () => {
    handler = () => jsonResponse(listBody([{ groupId: 'g1', name: '研发' }]));
    const h = mountHook({ onAuthError: vi.fn() });
    await flush();
    act(() => h.feed.select('g1', ''));
    expect(h.feed.selectedId).toBe('g1');
    act(() => h.feed.select('', '新标签'));
    expect(h.feed.selectedId).toBe('');
    expect(h.feed.newName).toBe('新标签');

    act(() => h.feed.reset());
    expect(h.feed.selectedId).toBe('');
    expect(h.feed.newName).toBe('');
    expect(h.feed.error).toBe('');
    expect(h.feed.authUrl).toBe('');
    expect(h.feed.groups).toHaveLength(1);
    h.unmount();
  });
});

describe('useFeedGroups — 授权', () => {
  it('openLogin 带上当前 larkAppId 取授权链接；失败时把 body.error 交给 onAuthError("open")', async () => {
    const onAuthError = vi.fn();
    handler = call => {
      if (call.url.startsWith('/api/feed-groups/auth-url')) return jsonResponse({ error: '没有可用的应用' }, false, 400);
      return jsonResponse(listBody([], 'cli_a b'));
    };
    const h = mountHook({ onAuthError });
    await flush();
    await act(async () => { await h.feed.openLogin(); });
    expect(calls.at(-1)!.url).toBe('/api/feed-groups/auth-url?larkAppId=cli_a%20b');
    expect(onAuthError).toHaveBeenCalledWith('open', '没有可用的应用');
    expect(h.feed.authUrl).toBe('');
    h.unmount();
  });

  it('授权链接 / 回调被 Dashboard 登录层拒绝（401 HTML）时给重新登录指引，而不是 HTTP 401', async () => {
    const onAuthError = vi.fn();
    handler = call => {
      if (call.url.startsWith('/api/feed-groups/auth-url')) return dashboardAuthResponse();
      if (call.url === '/api/feed-groups/oauth-callback') return dashboardAuthResponse();
      return jsonResponse(listBody([]));
    };
    const h = mountHook({ onAuthError });
    await flush();
    await act(async () => { await h.feed.openLogin(); });
    await act(async () => { await h.feed.completeLogin('https://open.feishu.cn/callback?code=x'); });
    expect(onAuthError).toHaveBeenNthCalledWith(1, 'open', expect.stringContaining('botmux dashboard'));
    expect(onAuthError).toHaveBeenNthCalledWith(2, 'complete', expect.stringContaining('botmux dashboard'));
    expect(onAuthError.mock.calls.flat().join(' ')).not.toContain('HTTP 401');
    h.unmount();
  });

  it('401 响应体中途断流按网络失败处理，两个授权接线点都不误报登录失效', async () => {
    const onAuthError = vi.fn();
    handler = call => {
      if (call.url.startsWith('/api/feed-groups/auth-url')) return truncatedStream401();
      if (call.url === '/api/feed-groups/oauth-callback') return truncatedStream401();
      return jsonResponse(listBody([]));
    };
    const h = mountHook({ onAuthError });
    await flush();
    await act(async () => { await h.feed.openLogin(); });
    await act(async () => { await h.feed.completeLogin('https://open.feishu.cn/callback?code=x'); });
    const networkText = loadFailureText({ kind: 'network' });
    expect(onAuthError).toHaveBeenNthCalledWith(1, 'open', networkText);
    expect(onAuthError).toHaveBeenNthCalledWith(2, 'complete', networkText);
    expect(onAuthError.mock.calls.flat().join(' ')).not.toContain('botmux dashboard');
    h.unmount();
  });

  it('401 断流但带 workbench scope 头时保留工作台权限指引，不退化成网络错误', async () => {
    const onAuthError = vi.fn();
    handler = call => {
      if (call.url.startsWith('/api/feed-groups/auth-url')) return truncatedStream401({ 'x-botmux-auth-scope': 'workbench' });
      if (call.url === '/api/feed-groups/oauth-callback') return truncatedStream401({ 'x-botmux-auth-scope': 'workbench' });
      return jsonResponse(listBody([]));
    };
    const h = mountHook({ onAuthError });
    await flush();
    await act(async () => { await h.feed.openLogin(); });
    await act(async () => { await h.feed.completeLogin('https://open.feishu.cn/callback?code=x'); });
    // workbench 分类由响应头决定，body 断流不应覆盖它；期望值取自同一个分类器。
    const workbenchText = dashboardAuthDenialText(
      { status: 401, headers: new Headers({ 'x-botmux-auth-scope': 'workbench' }) },
      undefined,
    );
    expect(workbenchText).toBeTruthy();
    expect(onAuthError).toHaveBeenNthCalledWith(1, 'open', workbenchText);
    expect(onAuthError).toHaveBeenNthCalledWith(2, 'complete', workbenchText);
    expect(onAuthError.mock.calls.flat().join(' ')).not.toContain(loadFailureText({ kind: 'network' }));
    h.unmount();
  });

  it('多 bot 混合失败的 user_login_required 携带 loginAppId 时，openLogin 定向到该 bot', async () => {
    // R4 P2-2：聚合 401 只给笼统 user_login_required 时，auth-url 默认选配置
    // 第一的 bot（可能正是应用 scope 错误的那个）；服务端回传真正需 OAuth 的
    // bot loginAppId，前端必须用它拼 auth-url。
    const onAuthError = vi.fn();
    handler = call => {
      if (call.url.startsWith('/api/feed-groups/auth-url')) return jsonResponse({ authUrl: 'https://feishu.test/auth' });
      return jsonResponse(
        { ok: false, error: 'user_login_required', message: '请授权', loginAppId: 'cli_other' },
        false,
        401,
      );
    };
    const h = mountHook({ onAuthError });
    await flush();
    expect(h.feed.needsFeishuAuth).toBe(true);
    expect(h.feed.appId).toBe('');
    await act(async () => { await h.feed.openLogin(); });
    expect(calls.at(-1)!.url).toBe('/api/feed-groups/auth-url?larkAppId=cli_other');
    expect(h.feed.authUrl).toBe('https://feishu.test/auth');
    expect(onAuthError).not.toHaveBeenCalled();
    h.unmount();
  });

  it('先成功留下旧 appId、reload 后混合失败带新 loginAppId 时，openLogin 以当前失败目标为准', async () => {
    // R5 P2（review 6241781976）：appId 只在成功加载时更新、失败不清空；
    // 旧成功 appId 不得覆盖本次失败响应的 loginAppId，否则 OAuth 会发给旧 bot。
    const onAuthError = vi.fn();
    let phase: 'ok' | 'fail' = 'ok';
    handler = call => {
      if (call.url.startsWith('/api/feed-groups/auth-url')) return jsonResponse({ authUrl: 'https://feishu.test/auth' });
      if (phase === 'ok') return jsonResponse(listBody([{ groupId: 'g1', name: '旧标签' }], 'cli_previous'));
      return jsonResponse(
        { ok: false, error: 'user_login_required', message: '请授权', loginAppId: 'cli_current' },
        false,
        401,
      );
    };
    const h = mountHook({ onAuthError });
    await flush();
    expect(h.feed.appId).toBe('cli_previous');
    expect(h.feed.groups).toHaveLength(1);

    phase = 'fail';
    act(() => h.feed.reload());
    await flush();
    expect(h.feed.appId).toBe('cli_previous'); // 旧成功值在失败后保留
    expect(h.feed.needsFeishuAuth).toBe(true);
    expect(h.feed.failure?.kind === 'http' && h.feed.failure.authAppId).toBe('cli_current');

    await act(async () => { await h.feed.openLogin(); });
    expect(calls.at(-1)!.url).toBe('/api/feed-groups/auth-url?larkAppId=cli_current');
    expect(h.feed.authUrl).toBe('https://feishu.test/auth');
    expect(onAuthError).not.toHaveBeenCalled();
    h.unmount();
  });

  it('授权链接出现后每秒轮询，一旦读取成功就关闭弹层并刷新列表；轮询失败则弹层保留', async () => {
    vi.useFakeTimers();
    let listOk = false;
    handler = call => {
      if (call.url.startsWith('/api/feed-groups/auth-url')) return jsonResponse({ authUrl: 'https://feishu.test/auth' });
      return listOk ? jsonResponse(listBody([{ groupId: 'g2', name: '产品' }], 'cli_b')) : loginRequiredResponse('缺授权');
    };
    const h = mountHook({ onAuthError: vi.fn() });
    await flush();
    expect(h.feed.error).toBe('缺授权');

    await act(async () => { await h.feed.openLogin(); });
    expect(h.feed.authUrl).toBe('https://feishu.test/auth');
    expect(h.feed.callbackUrl).toBe('');

    // 授权未完成：轮询读取失败，弹层与 error 都保持。
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(h.feed.authUrl).toBe('https://feishu.test/auth');
    expect(h.feed.error).toBe('缺授权');

    // 飞书回调被 daemon 接住后读取成功：弹层自动关闭、error 清空、列表刷新。
    listOk = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(h.feed.authUrl).toBe('');
    expect(h.feed.error).toBe('');
    expect(h.feed.groups).toEqual([{ groupId: 'g2', name: '产品' }]);
    expect(h.feed.appId).toBe('cli_b');

    // 弹层已关，不再轮询。
    const before = calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(calls.length).toBe(before);
    h.unmount();
  });

  it('completeLogin：POST 回调（trim 后）→ 重读列表 → 关闭弹层；submitting 全程收尾', async () => {
    let authorized = false;
    handler = call => {
      if (call.url.startsWith('/api/feed-groups/auth-url')) return jsonResponse({ authUrl: 'https://feishu.test/auth' });
      if (call.url === '/api/feed-groups/oauth-callback') { authorized = true; return jsonResponse({ ok: true }); }
      return authorized ? jsonResponse(listBody([{ groupId: 'g3', name: '运营' }])) : loginRequiredResponse();
    };
    const h = mountHook({ onAuthError: vi.fn() });
    await flush();
    await act(async () => { await h.feed.openLogin(); });
    act(() => h.feed.setCallbackUrl('  http://127.0.0.1:9768/callback?code=1  '));
    await act(async () => { await h.feed.completeLogin(h.feed.callbackUrl); });
    const post = calls.find(c => c.url === '/api/feed-groups/oauth-callback')!;
    expect(post.method).toBe('POST');
    expect(post.body).toEqual({ callbackUrl: 'http://127.0.0.1:9768/callback?code=1' });
    expect(h.feed.authUrl).toBe('');
    expect(h.feed.callbackUrl).toBe('');
    expect(h.feed.groups).toEqual([{ groupId: 'g3', name: '运营' }]);
    expect(h.feed.authSubmitting).toBe(false);
    h.unmount();
  });

  it('completeLogin 失败：把错误文案交给 onAuthError("complete")，弹层保留，submitting 收尾', async () => {
    const onAuthError = vi.fn();
    handler = call => {
      if (call.url.startsWith('/api/feed-groups/auth-url')) return jsonResponse({ authUrl: 'https://feishu.test/auth' });
      if (call.url === '/api/feed-groups/oauth-callback') return jsonResponse({ ok: false, message: 'state 不匹配' }, false, 400);
      return loginRequiredResponse();
    };
    const h = mountHook({ onAuthError });
    await flush();
    await act(async () => { await h.feed.openLogin(); });
    await act(async () => { await h.feed.completeLogin('http://bad'); });
    expect(onAuthError).toHaveBeenCalledWith('complete', 'state 不匹配');
    expect(h.feed.authUrl).toBe('https://feishu.test/auth');
    expect(h.feed.authSubmitting).toBe(false);
    h.unmount();
  });

  it('cancelAuth 关闭弹层并清空粘贴框', async () => {
    handler = call => call.url.startsWith('/api/feed-groups/auth-url')
      ? jsonResponse({ authUrl: 'https://feishu.test/auth' })
      : loginRequiredResponse();
    const h = mountHook({ onAuthError: vi.fn() });
    await flush();
    await act(async () => { await h.feed.openLogin(); });
    act(() => h.feed.setCallbackUrl('x'));
    act(() => h.feed.cancelAuth());
    expect(h.feed.authUrl).toBe('');
    expect(h.feed.callbackUrl).toBe('');
    h.unmount();
  });
});

describe('FeedGroupAuthPrompt / FeedGroupAuthOverlay', () => {
  function render(element: React.ReactElement): TestRenderer.ReactTestRenderer {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(element); });
    return renderer;
  }
  function stateOf(over: Partial<FeedGroupsState>): FeedGroupsState {
    return {
      groups: [], appId: '', loading: false, error: '', failure: null, needsFeishuAuth: false, reload: () => {},
      selectedId: '', newName: '',
      select: () => {}, authUrl: '', callbackUrl: '', authSubmitting: false,
      setCallbackUrl: () => {}, cancelAuth: () => {}, openLogin: async () => {}, completeLogin: async () => {},
      reset: () => {}, ...over,
    } as FeedGroupsState;
  }

  it('无 error / 无 authUrl 时两者都不渲染', () => {
    const prompt = render(React.createElement(FeedGroupAuthPrompt, { feed: stateOf({}), className: 'x' }));
    const overlay = render(React.createElement(FeedGroupAuthOverlay, { feed: stateOf({}), titleId: 't' }));
    expect(prompt.toJSON()).toBeNull();
    expect(overlay.toJSON()).toBeNull();
  });

  const loginRequired: LoadFailure = { kind: 'http', status: 401, code: 'user_login_required', message: '尚未授权' };

  it('缺飞书授权时 Prompt 提供「立即授权」，点击发起授权', () => {
    const openLogin = vi.fn(async () => {});
    const reload = vi.fn();
    const r = render(React.createElement(FeedGroupAuthPrompt, {
      feed: stateOf({ error: '尚未授权', failure: loginRequired, needsFeishuAuth: true, openLogin, reload }), className: 'cs-warn',
    }));
    act(() => r.root.findByType('button').props.onClick());
    expect(openLogin).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(r.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
  });

  it('Dashboard 登录失效 / 网络失败 / 应用 scope 错误时 Prompt 不给飞书授权，只给原因 + 重试', () => {
    const cases: LoadFailure[] = [
      { kind: 'dashboard-auth' },
      { kind: 'network' },
      // 99991672 是应用未申请 API scope（应用配置），重复用户 OAuth 修不好：
      // 前端只应如实展示原始原因 + 重试，不能出现「立即授权」。
      { kind: 'http', status: 503, code: 'feishu_99991672', message: 'Access denied: app scope im:feed_group_v1:read not granted' },
      { kind: 'http', status: 503, code: 'feishu_20027', message: 'scope not enabled on the authorization page' },
    ];
    for (const failure of cases) {
      const openLogin = vi.fn(async () => {});
      const reload = vi.fn();
      const r = render(React.createElement(FeedGroupAuthPrompt, {
        feed: stateOf({ error: loadFailureText(failure), failure, needsFeishuAuth: false, openLogin, reload }), className: 'hint-warn-inline',
      }));
      const root = r.root.findByProps({ role: 'alert' });
      expect(root.props.className).toBe('hint-warn-inline');
      expect(root.findByType('small').props.children).toBe(loadFailureText(failure));
      const buttons = r.root.findAllByType('button');
      expect(buttons).toHaveLength(1);
      act(() => buttons[0].props.onClick());
      expect(reload).toHaveBeenCalledTimes(1);
      expect(openLogin).not.toHaveBeenCalled();
    }
  });

  it('Prompt 使用调用方传入的 class；授权中按钮置灰并改文案', () => {
    const r = render(React.createElement(FeedGroupAuthPrompt, {
      feed: stateOf({ error: '尚未授权', failure: loginRequired, needsFeishuAuth: true, authSubmitting: true }), className: 'cs-warn',
    }));
    const root = r.root.findByProps({ className: 'cs-warn' });
    const button = root.findByType('button');
    expect(button.props.disabled).toBe(true);
    expect(JSON.stringify(r.toJSON())).toContain('正在完成授权…');
  });

  it('Overlay 的 aria-labelledby 与标题 id 一致；回调为空时「完成授权」置灰', () => {
    const r = render(React.createElement(FeedGroupAuthOverlay, {
      feed: stateOf({ authUrl: 'https://feishu.test/auth', callbackUrl: '   ' }), titleId: 'session-feed-group-auth-title',
    }));
    const section = r.root.findByProps({ role: 'dialog' });
    expect(section.props['aria-labelledby']).toBe('session-feed-group-auth-title');
    expect(r.root.findByType('h3').props.id).toBe('session-feed-group-auth-title');
    const complete = r.root.findAllByType('button').find(b => b.props.className === 'primary');
    expect(complete!.props.disabled).toBe(true);
  });
});
