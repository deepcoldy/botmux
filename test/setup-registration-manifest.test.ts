import { randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tryRegisterApp } from '../src/setup/register-app.js';
import {
  classifyCreationGrants,
  compareScopeGrants,
  completeRegisteredApp,
  createRegistrationOptions,
  readRegistrationScopes,
} from '../src/setup/registration-manifest.js';
import {
  BOT_BASELINE_APP_EVENTS,
  BOT_BASELINE_CALLBACKS,
  BOT_CRITICAL_APP_EVENTS,
  BOT_OPTIONAL_APP_EVENTS,
  VC_MEETING_APP_EVENTS,
  VC_MEETING_USER_EVENTS,
  collectBotmuxRedirectUrls,
} from '../src/setup/open-platform-automation.js';
import { LARK_UNSUPPORTED_IMPORT_SCOPES } from '../src/utils/lark-scope-catalog.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('官方注册链接', () => {
  it('SDK 输出 gzip/base64url 编码的完整 addons，并保留名称和创建限制', async () => {
    const options = createRegistrationOptions('{user} 的机器人');
    const post = vi.spyOn(defaultHttpInstance, 'post')
      .mockResolvedValueOnce({
        verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=TEST',
        device_code: 'device-code',
      })
      .mockResolvedValueOnce({ client_id: 'cli_test', client_secret: randomUUID() });
    const onQRCodeReady = vi.fn();

    await expect(tryRegisterApp({ ...options, onQRCodeReady })).resolves.toMatchObject({ ok: true });
    expect(post).toHaveBeenCalledTimes(2);
    const url = new URL(onQRCodeReady.mock.calls[0][0].url);
    const encoded = url.searchParams.get('addons')!;
    expect(encoded).toBe(gzipSync(JSON.stringify(options.addons)).toString('base64url'));
    const decoded = JSON.parse(gunzipSync(Buffer.from(encoded, 'base64url')).toString());
    expect(decoded.scopes.tenant).toContain('application:application:self_manage');
    expect(decoded.scopes.user).toContain('im:message');
    expect(decoded.scopes.tenant).not.toContain('bitable:app');
    expect(decoded.scopes.user).not.toContain('bitable:app');
    expect(decoded.events.items.tenant).toEqual(expect.arrayContaining([...BOT_BASELINE_APP_EVENTS, ...BOT_OPTIONAL_APP_EVENTS]));
    expect(decoded.callbacks.items).toEqual([...BOT_BASELINE_CALLBACKS]);
    expect(url.searchParams.get('name')).toBe('{user} 的机器人');
    expect(url.searchParams.get('createOnly')).toBe('true');
    expect(url.searchParams.has('clientID')).toBe(false);
  });

  it('增量确认返回其他 App ID 时拒绝结果', async () => {
    vi.spyOn(defaultHttpInstance, 'post')
      .mockResolvedValueOnce({
        verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=TEST',
        device_code: 'device-code',
      })
      .mockResolvedValueOnce({ client_id: 'cli_other', client_secret: randomUUID() });
    await expect(tryRegisterApp({ appId: 'cli_expected', onQRCodeReady: vi.fn() }))
      .resolves.toMatchObject({ ok: false });
  });

  it('更新链接带 clientID，SDK 仍会切换到 Lark 轮询', async () => {
    const post = vi.spyOn(defaultHttpInstance, 'post')
      .mockResolvedValueOnce({
        verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=TEST',
        device_code: 'device-code',
      })
      .mockResolvedValueOnce({ user_info: { tenant_brand: 'lark' } })
      .mockResolvedValueOnce({ client_id: 'cli_test', client_secret: randomUUID() });
    const onQRCodeReady = vi.fn();
    const onStatusChange = vi.fn();
    const result = await tryRegisterApp({
      appId: 'cli_test',
      addons: { scopes: { tenant: ['im:message'] } },
      onQRCodeReady,
      onStatusChange,
    });
    const url = new URL(onQRCodeReady.mock.calls[0][0].url);
    expect(url.searchParams.get('clientID')).toBe('cli_test');
    expect(url.searchParams.has('createOnly')).toBe(false);
    expect(post.mock.calls[2][0]).toContain('accounts.larksuite.com');
    expect(onStatusChange).toHaveBeenCalledWith({ status: 'domain_switched' });
    expect(result).toMatchObject({ ok: true, brand: 'lark' });
  });
});

const wanted = {
  tenant: Array.from({ length: 12 }, (_, index) => `scope:${index}`),
  user: ['scope:0'],
};
const grantedRows = [
  ...wanted.tenant.map(scope_name => ({ scope_name, scope_type: 'tenant', grant_status: 1 })),
  { scope_name: 'scope:0', scope_type: 'user', grant_status: 1 },
];

describe('注册授予结果', () => {
  it('按授权状态和 token 类型比对同名项，并区分完整、部分与接近空清单', () => {
    const complete = compareScopeGrants(wanted, grantedRows);
    const partial = compareScopeGrants(wanted, [
      ...grantedRows.slice(0, -1),
      { scope_name: 'scope:0', scope_type: 'user', grant_status: 2 },
    ]);
    const ignored = compareScopeGrants(wanted, grantedRows.slice(0, 1));
    expect(complete.grantedCount).toBe(13);
    expect(partial.missing).toEqual({ tenant: [], user: ['scope:0'] });
    expect(classifyCreationGrants(wanted, complete)).toBe('complete');
    expect(classifyCreationGrants(wanted, partial)).toBe('partial');
    expect(classifyCreationGrants(wanted, ignored)).toBe('likely_ignored');
  });
});

function stubOpenApi(reads: unknown[], options: { redirectMissing?: boolean; redirectPatchDenied?: boolean; webhook?: boolean; unpublished?: boolean } = {}) {
  const redirects = collectBotmuxRedirectUrls();
  let redirectUrls = options.redirectMissing ? [] : redirects;
  let eventMode = options.webhook ? 'webhook' : 'websocket';
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/tenant_access_token/internal')) return Response.json({ code: 0, tenant_access_token: 'token' });
    if (url.endsWith('/v6/scopes')) {
      const result = reads.shift();
      if (result instanceof Error) throw result;
      return Response.json(result);
    }
    if (url.endsWith('/config') && init?.method === 'PATCH') {
      const patch = JSON.parse(String(init.body));
      if (patch.security?.add) {
        if (options.redirectPatchDenied) return Response.json({ code: 1 });
        redirectUrls = patch.security.add.redirect_urls;
      }
      if (patch.event) eventMode = patch.event.subscription_type;
      return Response.json({ code: 0 });
    }
    return Response.json({ code: 0, data: { app: {
      online_version_id: options.unpublished ? undefined : 'published',
      security: { redirect_urls: redirectUrls },
      event: { subscription_type: eventMode, subscribed_events: BOT_BASELINE_APP_EVENTS },
      callback_info: { callback_type: eventMode, subscribed_callbacks: BOT_BASELINE_CALLBACKS },
    } } });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

const scopeResponse = (scopes: typeof grantedRows) => ({ code: 0, data: { scopes } });
const identity = { appId: 'cli_target', appSecret: randomUUID(), brand: 'feishu' as const };
const addons = { scopes: wanted };

describe('注册后补配', () => {
  it('全部授予，官方接口补 redirect 和 WebSocket 后回读，复用已发布版本', async () => {
    const fetcher = stubOpenApi([scopeResponse(grantedRows)], { redirectMissing: true, webhook: true });
    const web = vi.fn();
    const result = await completeRegisteredApp(identity, addons, web);
    expect(result).toMatchObject({ ok: true, scopeCount: 13, redirectConfigured: true, eventModeReady: true, publishSkipped: true });
    expect(web).not.toHaveBeenCalled();
    const patches = fetcher.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init!.body)));
    expect(patches).toEqual([
      { security: { add: { redirect_urls: collectBotmuxRedirectUrls() } } },
      { event: { subscription_type: 'websocket' }, callback: { callback_type: 'websocket' } },
    ]);
  });

  it('部分授予保留缺失桶，线上配置齐全时不走网页权限导入', async () => {
    const fetcher = stubOpenApi([scopeResponse(grantedRows.slice(0, -1))]);
    const web = vi.fn();
    const result = await completeRegisteredApp(identity, addons, web);
    expect(result).toMatchObject({ ok: true, scopeCount: 12, scopeWarning: expect.stringContaining('user: scope:0') });
    expect(web).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('接近默认模板时在同一应用上仅补缺失桶，并再回读', async () => {
    stubOpenApi([scopeResponse(grantedRows.slice(0, 1)), scopeResponse(grantedRows.slice(0, 1)), scopeResponse(grantedRows)]);
    const web = vi.fn().mockResolvedValue({ ok: true, scopeCount: 0 });
    const status = vi.fn();
    const result = await completeRegisteredApp(identity, addons, web, { onStatus: status });
    expect(status).toHaveBeenCalledWith(expect.stringContaining('灰度'));
    expect(web).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      appId: identity.appId,
      scopeManifest: { scopes: { tenant: wanted.tenant.slice(1), user: wanted.user } },
      appJustCreated: false,
    }));
    expect(result).toMatchObject({ ok: true, scopeCount: 13, scopeWarning: undefined });
  });

  it('等待授权传播，第二次回读已齐全时不降级', async () => {
    stubOpenApi([scopeResponse(grantedRows.slice(0, 1)), scopeResponse(grantedRows)]);
    const web = vi.fn();
    const result = await completeRegisteredApp(identity, addons, web);
    expect(result).toMatchObject({ ok: true, scopeCount: 13 });
    expect(web).not.toHaveBeenCalled();
  });

  it('只有 redirect 未生效时，仅复用 Web 会话补白名单', async () => {
    stubOpenApi([scopeResponse(grantedRows)], { redirectMissing: true, redirectPatchDenied: true });
    const web = vi.fn().mockResolvedValue({ ok: true, redirectConfigured: true });
    const result = await completeRegisteredApp(identity, addons, web, { sessionFilePath: '/unused/onboarding-session.json' });
    expect(web).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      appId: identity.appId, redirectOnly: true, disableQrLogin: true, sessionFilePath: undefined,
    }));
    expect(result).toMatchObject({ ok: true, redirectConfigured: true, publishSkipped: true });
  });

  it('订阅字段齐全但无线上版本时走网页补配，并保留已确认的白名单', async () => {
    stubOpenApi([scopeResponse(grantedRows)], { unpublished: true });
    const web = vi.fn().mockResolvedValue({ ok: false, reason: 'invalid_session' });
    await completeRegisteredApp(identity, addons, web);
    expect(web).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      appId: identity.appId, appJustCreated: true, redirectAlreadyConfigured: true, allowBlindRedirectWrite: false,
      scopeManifest: { scopes: { tenant: [], user: [] } },
    }));
  });

  it('forwards an explicit approval-avoidance opt-out to unpublished-app Web fallback', async () => {
    stubOpenApi([scopeResponse(grantedRows)], { unpublished: true });
    const web = vi.fn().mockResolvedValue({ ok: false, reason: 'invalid_session' });
    await completeRegisteredApp(identity, addons, web, { autoAvoidApproval: false });
    expect(web).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      appJustCreated: true,
      autoAvoidApproval: false,
    }));
  });

  it('网页补事件失败时保留已确认的 redirect 状态', async () => {
    const fetcher = stubOpenApi([scopeResponse(grantedRows)]);
    const original = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((url, init) => url.includes('/v6/applications/')
      ? Promise.resolve(Response.json({ code: 0, data: { app: {
          online_version_id: 'published',
          redirect_urls: collectBotmuxRedirectUrls(),
        } } }))
      : original(url, init));
    const web = vi.fn().mockResolvedValue({ ok: false, reason: 'invalid_session', redirectConfigured: false });
    const result = await completeRegisteredApp(identity, addons, web);
    expect(result).toMatchObject({ ok: false, reason: 'invalid_session', redirectConfigured: true });
  });

  it('网络读失败时说明未核验，禁止把它当作灰度证据', async () => {
    stubOpenApi([new Error('network unavailable')]);
    const web = vi.fn();
    const result = await completeRegisteredApp(identity, addons, web);
    expect(result).toMatchObject({ ok: true, scopeCount: 0, scopeWarning: expect.stringContaining('无法回读') });
    expect(web).not.toHaveBeenCalled();
  });

  // Lark 后台没有这些权限，扫码注册时会被静默丢弃（与手动批量导入拒收的是同一份清单）。
  const larkAbsent = { tenant: 'vc:meeting.bot.realtime:write', user: 'docs:component' };
  const addonsWithLarkAbsent = { scopes: { tenant: [...wanted.tenant, larkAbsent.tenant], user: [...wanted.user, larkAbsent.user] } };

  it('Lark 回读不把后台不存在的权限算作缺失', async () => {
    stubOpenApi([scopeResponse(grantedRows)]);
    const web = vi.fn();
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addonsWithLarkAbsent, web);
    expect(result).toMatchObject({ ok: true, scopeCount: 13, scopeWarning: undefined });
    expect(web).not.toHaveBeenCalled();
  });

  it('Lark 仍报告后台存在但未授予的权限，且不夹带后台不存在的项', async () => {
    stubOpenApi([scopeResponse(grantedRows.slice(0, -1))]);
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addonsWithLarkAbsent, vi.fn());
    const warning = result.ok ? String(result.scopeWarning) : '';
    expect(result).toMatchObject({ ok: true, scopeCount: 12 });
    expect([warning.includes('user: scope:0'), warning.includes(larkAbsent.tenant), warning.includes(larkAbsent.user)]).toEqual([true, false, false]);
  });

  it('飞书照旧把这些权限算作缺失', async () => {
    stubOpenApi([scopeResponse(grantedRows)]);
    const result = await completeRegisteredApp(identity, addonsWithLarkAbsent, vi.fn());
    const warning = result.ok ? String(result.scopeWarning) : '';
    expect(result).toMatchObject({ ok: true, scopeCount: 13 });
    expect([warning.includes(larkAbsent.tenant), warning.includes(larkAbsent.user)]).toEqual([true, true]);
  });

  it('Lark 是否重读与补配仍按完整注册清单判断', async () => {
    // 20 个普通 + 10 个 Lark 后台不存在的 tenant 权限：完整清单门槛 3 项，只算普通权限会降到 2 项。
    const tenant = [...Array.from({ length: 20 }, (_, index) => `scope:${index}`), ...LARK_UNSUPPORTED_IMPORT_SCOPES.tenant.slice(0, 10)];
    const threeGranted = scopeResponse(tenant.slice(0, 3).map(scope_name => ({ scope_name, scope_type: 'tenant', grant_status: 1 })));
    const fetcher = stubOpenApi([threeGranted, threeGranted]);
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, { scopes: { tenant, user: [] } }, vi.fn());
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/v6/scopes'))).toHaveLength(2);
    expect(result).toMatchObject({ ok: false, reason: 'unsupported_brand' });
  });

  it('Lark 的清单疑似未授予时提示手动检查', async () => {
    stubOpenApi([scopeResponse([]), scopeResponse([])]);
    const web = vi.fn();
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addons, web);
    expect(result).toMatchObject({ ok: false, reason: 'unsupported_brand' });
    expect(web).not.toHaveBeenCalled();
  });

  // Lark 国际版的应用信息接口不返回 event 字段（只有 callback_info），2026-12-06 真机回读。
  function stubLarkAppInfo(app: Record<string, unknown>) {
    const fetcher = stubOpenApi([scopeResponse(grantedRows.slice(0, -1))]);
    const original = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((url, init) => url.includes('/v6/applications/') && init?.method !== 'PATCH'
      ? Promise.resolve(Response.json({ code: 0, data: { app } }))
      : original(url, init));
  }
  const larkLiveApp = {
    online_version_id: 'published',
    redirect_urls: collectBotmuxRedirectUrls(),
    callback_info: { callback_type: 'websocket', subscribed_callbacks: BOT_BASELINE_CALLBACKS },
  };

  // 控制 PATCH 前后两次应用回读的响应序列，并记录回读次数与 PATCH 次数。
  function stubLarkReadSequence(apps: [Record<string, unknown>, Record<string, unknown>], patchCode = 1) {
    const fetcher = stubOpenApi([scopeResponse(grantedRows)]);
    const original = fetcher.getMockImplementation()!;
    const appReads: number[] = [];
    const patches: Array<{ url: string; body?: string }> = [];
    fetcher.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/v6/applications/') && init?.method !== 'PATCH') {
        appReads.push(appReads.length + 1);
        return Promise.resolve(Response.json({ code: 0, data: { app: apps[appReads.length - 1] } }));
      }
      if (url.includes('/applications/') && init?.method === 'PATCH') {
        patches.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
        return Promise.resolve(Response.json({ code: patchCode, msg: 'patch rejected' }));
      }
      return original(url, init);
    });
    return { fetcher, appReads, patches };
  }

  it('Lark 回读没有 event 字段时不误报事件未就绪，也不列出全部事件缺失', async () => {
    stubLarkAppInfo(larkLiveApp);
    const web = vi.fn();
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addons, web);
    expect(result).toMatchObject({ ok: true, scopeWarning: expect.stringContaining('user: scope:0'), missingVcEvents: [] });
    expect(result.ok && result.eventWarning).toContain('无法回读');
    expect(result.ok && result.eventWarning).not.toContain('事件回读缺失');
    expect(web).not.toHaveBeenCalled();
  });

  it('飞书回读同样缺 event 字段时仍走网页补配（行为不变）', async () => {
    stubLarkAppInfo(larkLiveApp);
    const web = vi.fn().mockResolvedValue({ ok: false, reason: 'invalid_session', redirectConfigured: false });
    const result = await completeRegisteredApp(identity, addons, web);
    expect(web).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: false, reason: 'invalid_session' });
  });

  it('Lark 应用信息回读为 null 时仍提示手动检查而不抛错', async () => {
    stubLarkAppInfo(null as unknown as Record<string, unknown>);
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addons, vi.fn());
    expect(result).toMatchObject({ ok: false, reason: 'unsupported_brand' });
  });

  it('Lark 回读没有 event 字段但未发布时仍提示手动检查', async () => {
    stubLarkAppInfo({ ...larkLiveApp, online_version_id: undefined });
    const web = vi.fn();
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addons, web);
    expect(result).toMatchObject({ ok: false, reason: 'unsupported_brand' });
  });

  it('Lark 首次回读为 webhook 且 PATCH 失败、二次回读无 event 时仍判手动，负面证据不被覆盖', async () => {
    const firstApp = {
      online_version_id: 'published',
      redirect_urls: collectBotmuxRedirectUrls(),
      event: { subscription_type: 'webhook', subscribed_events: [...BOT_CRITICAL_APP_EVENTS] },
      callback_info: larkLiveApp.callback_info,
    };
    const secondApp = { ...larkLiveApp };
    const seq = stubLarkReadSequence([firstApp, secondApp], 1);
    const web = vi.fn();
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addons, web);
    expect(result).toMatchObject({ ok: false, reason: 'unsupported_brand' });
    expect(web).not.toHaveBeenCalled();
    expect(seq.appReads).toEqual([1, 2]);
    // 首次模式非长连接触发一次 socket-mode PATCH；mock 返回非 0，修复未生效。
    expect(seq.patches).toHaveLength(1);
    expect(JSON.parse(seq.patches[0].body ?? '{}')).toMatchObject({
      event: { subscription_type: 'websocket' },
      callback: { callback_type: 'websocket' },
    });
  });

  it('Lark 首次回读缺关键事件且借 redirect 补写触发二次回读、二次无 event 时仍判手动', async () => {
    const firstApp = {
      online_version_id: 'published',
      // 不带 redirect_urls：redirect 缺口触发 PATCH 与第二次回读。
      event: { subscription_type: 'websocket', subscribed_events: [] },
      callback_info: larkLiveApp.callback_info,
    };
    const secondApp = { ...larkLiveApp };
    const seq = stubLarkReadSequence([firstApp, secondApp], 0);
    const web = vi.fn();
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addons, web);
    expect(result).toMatchObject({ ok: false, reason: 'unsupported_brand' });
    expect(web).not.toHaveBeenCalled();
    expect(seq.appReads).toEqual([1, 2]);
  });

  it('Lark 无 event 回读但卡片回调缺少 card.action.trigger 时仍拒绝（保留硬门负例）', async () => {
    const app = {
      online_version_id: 'published',
      redirect_urls: collectBotmuxRedirectUrls(),
      callback_info: { callback_type: 'websocket', subscribed_callbacks: ['some.other.callback'] },
    };
    stubLarkAppInfo(app);
    const web = vi.fn();
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addons, web);
    expect(result).toMatchObject({ ok: false, reason: 'unsupported_brand' });
    expect(web).not.toHaveBeenCalled();
  });

  it('Lark 首读仅有关键事件、二读无 event 时保留首读快照的 VC/基线缺失清单，不抹成空', async () => {
    const firstApp = {
      online_version_id: 'published',
      // 不带 redirect_urls：redirect 缺口触发 PATCH 与第二次回读。
      event: { subscription_type: 'websocket', subscribed_events: [...BOT_CRITICAL_APP_EVENTS] },
      callback_info: larkLiveApp.callback_info,
    };
    const secondApp = { ...larkLiveApp };
    const seq = stubLarkReadSequence([firstApp, secondApp], 0);
    const web = vi.fn();
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addons, web);
    const r = result as unknown as { ok: true; missingVcEvents: string[]; eventWarning?: string };
    expect(r.ok).toBe(true);
    expect(web).not.toHaveBeenCalled();
    expect(seq.appReads).toEqual([1, 2]);
    // 首读已给出确定清单：4 个 VC 事件明确缺失，必须原样保留，不能因二读无 event 置空。
    expect(r.missingVcEvents).toEqual([...VC_MEETING_APP_EVENTS, ...VC_MEETING_USER_EVENTS]);
    const missingBaseline = BOT_BASELINE_APP_EVENTS.find(name => !BOT_CRITICAL_APP_EVENTS.includes(name));
    expect(r.eventWarning).toContain('事件回读缺失');
    expect(r.eventWarning).toContain(missingBaseline);
    expect(r.eventWarning).not.toContain('无法回读确认');
  });

  it('Lark 首读事件清单完整、二读无 event 时以首读快照为准：缺失列表为空且无缺失警告', async () => {
    const completeEvents = [
      ...BOT_BASELINE_APP_EVENTS,
      ...BOT_OPTIONAL_APP_EVENTS,
      ...VC_MEETING_APP_EVENTS,
      ...VC_MEETING_USER_EVENTS,
    ];
    const firstApp = {
      online_version_id: 'published',
      event: { subscription_type: 'websocket', subscribed_events: completeEvents },
      callback_info: larkLiveApp.callback_info,
    };
    const secondApp = { ...larkLiveApp };
    const seq = stubLarkReadSequence([firstApp, secondApp], 0);
    const web = vi.fn();
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addons, web);
    const r = result as unknown as { ok: true; missingVcEvents: string[]; eventWarning?: string };
    expect(r.ok).toBe(true);
    expect(r.missingVcEvents).toEqual([]);
    expect(r.eventWarning).toBeUndefined();
    expect(seq.appReads).toEqual([1, 2]);
    expect(web).not.toHaveBeenCalled();
  });

  it.each([
    ['首读只有关键事件、二读事件清单完整', 'partial', 'complete'],
    ['首读事件清单完整、二读只有关键事件', 'complete', 'partial'],
  ] as const)('Lark 两次回读都有事件清单但不同时以二读为准：%s', async (_label, first, second) => {
    const completeEvents = [
      ...BOT_BASELINE_APP_EVENTS,
      ...BOT_OPTIONAL_APP_EVENTS,
      ...VC_MEETING_APP_EVENTS,
      ...VC_MEETING_USER_EVENTS,
    ];
    const events = { partial: [...BOT_CRITICAL_APP_EVENTS], complete: completeEvents };
    const firstApp = {
      online_version_id: 'published',
      // 不带 redirect_urls：redirect 缺口触发 PATCH 与第二次回读。
      event: { subscription_type: 'websocket', subscribed_events: events[first] },
      callback_info: larkLiveApp.callback_info,
    };
    const secondApp = { ...larkLiveApp, event: { subscription_type: 'websocket', subscribed_events: events[second] } };
    const seq = stubLarkReadSequence([firstApp, secondApp], 0);
    const web = vi.fn();
    const result = await completeRegisteredApp({ ...identity, brand: 'lark' }, addons, web);
    const r = result as unknown as { ok: true; missingVcEvents: string[]; eventWarning?: string };
    expect(r.ok).toBe(true);
    expect(seq.appReads).toEqual([1, 2]);
    expect(web).not.toHaveBeenCalled();
    if (second === 'complete') {
      expect(r.missingVcEvents).toEqual([]);
      expect(r.eventWarning).toBeUndefined();
    } else {
      expect(r.missingVcEvents).toEqual([...VC_MEETING_APP_EVENTS, ...VC_MEETING_USER_EVENTS]);
      const missing = [...BOT_BASELINE_APP_EVENTS, ...BOT_OPTIONAL_APP_EVENTS].filter(name => !BOT_CRITICAL_APP_EVENTS.includes(name));
      expect(missing.length).toBeGreaterThan(0);
      for (const name of missing) expect(r.eventWarning).toContain(name);
    }
  });
});

describe('readRegistrationScopes clientAssertion paths', () => {
  const MARKER = 'MARKER_ASSERTION_4586_SECRET';

  it('token 交换失败时不把 client_assertion 写进控制台日志', async () => {
    const consoleSpies = (['log', 'warn', 'error', 'info', 'debug'] as const).map(level =>
      vi.spyOn(console as unknown as Record<string, unknown>, level).mockImplementation(() => {}),
    );
    const { inspect } = await import('node:util');
    // 走真实 detached client 与真实 SDK 交换：printf provider 输出 MARKER 作为
    // assertion，token 端点必然拒绝（假断言）；SDK 默认 logger 会把含请求体的
    // AxiosError 打到 console，而 detached client 的脱敏 logger 必须挡住 MARKER。
    const result = await readRegistrationScopes(
      {
        appId: 'cli_keyless',
        appSecret: 'stale-secret',
        brand: 'feishu',
        clientAssertion: { command: 'printf', args: [MARKER] },
      },
      { tenant: [], user: [] },
    );

    expect(result).toBeUndefined();
    const captured = consoleSpies.map(spy => inspect(spy.mock.calls, { depth: 12 })).join('\n');
    expect(captured).not.toContain(MARKER);
  }, 30_000);

  it('assertion token 获取受 8s 期限约束，停滞 provider 时回读返回 undefined', async () => {
    // 真实停滞 provider：sleep 30 不输出；provider 自身 timeoutMs=15000 会回收
    // 子进程，而调用方 raceDeadline 的 8s 先到（与复审探针同形，且不依赖
    // vi.mock/importOriginal，保持本文件在 Bun 腿运行）。
    const started = Date.now();
    const pending = readRegistrationScopes(
      {
        appId: 'cli_keyless_deadline',
        appSecret: '',
        brand: 'feishu',
        clientAssertion: { command: 'sleep', args: ['30'], timeoutMs: 15_000 },
      },
      { tenant: [], user: [] },
    );
    await expect(pending).resolves.toBeUndefined();
    // 8s deadline 竞速生效（留 4s 调度余量）；race 被摘掉时会等到 provider 的
    // 15s 自身超时，本断言随之变红。
    expect(Date.now() - started).toBeLessThan(12_000);
  }, 20_000);

  it('detached client factory rejects clientAssertion + custom base before SDK construction', async () => {
    // R13：oauthBaseUrl/aud 链路仅适配官方域名；组合在工厂边界 fail-closed，
    // 守卫先于 larkSdk()/new Client，因此无网络与 SDK 副作用。
    const { createDetachedLarkClient } = await import('../src/bot-registry.js');
    expect(() => createDetachedLarkClient({
      larkAppId: 'cli_combo',
      larkAppSecret: 'secret',
      brand: 'feishu',
      clientAssertion: { command: 'printf', args: ['x'] },
      openApiBaseUrl: 'https://open-api.example.com',
    })).toThrow(/clientAssertion.*自定义 OpenAPI 基址/);
  });
});
