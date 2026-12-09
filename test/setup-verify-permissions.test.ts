/**
 * 单测 src/setup/verify-permissions.ts.
 *
 * Run: pnpm vitest run test/setup-verify-permissions.test.ts
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// 占位 mock — 单测里不真实调 Lark.Client. checkRequiredScopes / applyScopesUnverified
// 单测都需要 mock 这个.
vi.mock('@larksuiteoapi/node-sdk', () => {
  const scopeListMock = vi.fn();
  const scopeApplyMock = vi.fn();
  const clientCtor = vi.fn();
  // bun's vi.mock replaces the module but does not surface extra named
  // exports like `__scopeListMock` (measured: scopeListMock is undefined and
  // every `beforeEach` throws). Stash the spies on globalThis so the test
  // body can reset them under both runners.
  (globalThis as { __botmuxSetupVerifySdkMocks?: { scopeListMock: ReturnType<typeof vi.fn>; scopeApplyMock: ReturnType<typeof vi.fn>; clientCtor: ReturnType<typeof vi.fn> } }).__botmuxSetupVerifySdkMocks = {
    scopeListMock,
    scopeApplyMock,
    clientCtor,
  };
  class FakeClient {
    application = { scope: { list: scopeListMock, apply: scopeApplyMock } };
    // checkRequiredScopes now reads scopes via client.request() (GET empty-body
    // 411 guard) instead of the generated scope.list; delegate to the same
    // scopeListMock so existing mockResolved/mockRejected setups still apply.
    request = (...args: unknown[]) => scopeListMock(...args);
    constructor(options: unknown) { clientCtor(options); }
  }
  return {
    Client: FakeClient,
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { error: 0, fatal: 0 },
  };
});

import {
  validateCredentials,
  readCriticalScopesFromApplicationInfo,
  checkRequiredScopes,
  applyScopesUnverified,
  buildScopeDeepLink,
  buildEventSubDeepLink,
  buildRemainingSteps,
  registerBotmuxRedirectUrlCollector,
  BOTMUX_REQUIRED_SCOPES,
  DOC_FEATURE_SCOPES,
  DOC_WATCH_SCOPES,
  VC_MEETING_BOT_EVENTS,
  VC_MEETING_FEATURE_SCOPES,
  VC_MEETING_REALTIME_VOICE_SCOPES,
  checkVcMeetingPreflightScopes,
  APP_SLASH_COMMAND_FEATURE_SCOPES,
  requiredScopesForBotConfig,
} from '../src/setup/verify-permissions.js';
import { LARK_UNSUPPORTED_IMPORT_SCOPES } from '../src/utils/lark-scope-catalog.js';
import { DOC_COMMENT_OAUTH_SCOPES } from '../src/utils/user-token.js';

const { scopeListMock, scopeApplyMock, clientCtor } = (globalThis as {
  __botmuxSetupVerifySdkMocks: {
    scopeListMock: ReturnType<typeof vi.fn>;
    scopeApplyMock: ReturnType<typeof vi.fn>;
    clientCtor: ReturnType<typeof vi.fn>;
  };
}).__botmuxSetupVerifySdkMocks;

// fetch 在 verify-permissions.ts 里只在 validateCredentials 用. mock 掉.
const fetchMock = vi.fn();
beforeEach(() => {
  scopeListMock.mockReset();
  scopeApplyMock.mockReset();
  clientCtor.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

describe('validateCredentials', () => {
  it('ok=true when tenant_access_token returned (code=0)', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, tenant_access_token: 't-xxx', expire: 7200 }),
    });
    const r = await validateCredentials('cli_x', 'sec', 'feishu');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.tenantAccessToken).toBe('t-xxx');
      expect(r.tokenExpiresIn).toBe(7200);
    }
  });

  it('classifies 10003 / 10012 / 99991663 as invalid_credentials', async () => {
    for (const code of [10003, 10012, 99991663]) {
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ code, msg: 'invalid' }),
      });
      const r = await validateCredentials('cli_x', 'sec', 'feishu');
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toBe('invalid_credentials');
    }
  });

  it('does not leak secret into error message on credential failure', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401, json: async () => ({ code: 10003, msg: 'invalid' }) });
    const r = await validateCredentials('cli_x', 'super-secret-value-do-not-leak', 'feishu');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).not.toContain('super-secret-value-do-not-leak');
  });

  it('returns network error on fetch throw', async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    const r = await validateCredentials('cli_x', 'sec', 'feishu');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('network');
  });

  it('honors budgetMs and classifies timeout as network', async () => {
    // fetch 永远不 resolve — 自带的 AbortController 应该在 budgetMs 后中止
    fetchMock.mockImplementation(
      (_url: string, init: any) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted') as any;
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const r = await validateCredentials('cli_x', 'sec', 'feishu', { budgetMs: 30 });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe('network');
      expect(r.message).toContain('超时');
    }
  });

  it('respects external AbortSignal', async () => {
    fetchMock.mockImplementation(
      (_url: string, init: any) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted') as any;
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const ctrl = new AbortController();
    const p = validateCredentials('cli_x', 'sec', 'feishu', { budgetMs: 10_000, signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 10);
    const r = await p;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('network');
  });

  it('uses larksuite.com host when brand=lark', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 'x' }) });
    await validateCredentials('cli_x', 'sec', 'lark');
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('open.larksuite.com');
  });

  it('uses a custom OpenAPI origin without changing console deep links', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 'x' }) });
    await validateCredentials('cli_x', 'sec', 'feishu', { openApiBaseUrl: 'https://open-api.example.com/' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://open-api.example.com/open-apis/auth/v3/tenant_access_token/internal');
    expect(buildScopeDeepLink('cli_x', 'im:message', 'feishu')).toBe(
      'https://open.feishu.cn/app/cli_x/auth?q=im%3Amessage&op_from=openapi&token_type=tenant',
    );
    expect(buildEventSubDeepLink('cli_x', 'lark')).toBe('https://open.larksuite.com/app/cli_x/dev-config/event-sub');
  });
});

describe('readCriticalScopesFromApplicationInfo', () => {
  it('uses the effective application-info scopes and reports missing critical names', async () => {
    fetchMock
      .mockResolvedValueOnce({ json: async () => ({ code: 0, tenant_access_token: 'tenant-token' }) })
      .mockResolvedValueOnce({
        json: async () => ({ code: 0, data: { app: { scopes: [{ scope: 'im:message' }] } } }),
      });
    const result = await readCriticalScopesFromApplicationInfo('cli_x', 'secret');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.granted).toEqual(['im:message']);
      expect(result.missingCritical.map(scope => scope.name)).toContain('contact:user.base:readonly');
      expect(result.missingCritical.map(scope => scope.name)).not.toContain('im:message');
    }
    expect(fetchMock.mock.calls[1][0]).toContain('/open-apis/application/v6/applications/cli_x');
  });

  it('fails closed when application self-inspection is unavailable', async () => {
    fetchMock
      .mockResolvedValueOnce({ json: async () => ({ code: 0, tenant_access_token: 'tenant-token' }) })
      .mockResolvedValueOnce({ json: async () => ({ code: 99991672, msg: 'forbidden' }) });
    expect(await readCriticalScopesFromApplicationInfo('cli_x', 'secret')).toEqual({
      ok: false,
      error: 'need_self_manage',
      message: 'missing application:application:self_manage',
    });
  });
});

describe('checkRequiredScopes (helper, not in main path)', () => {
  it('lists granted scopes and computes missing critical/optional (grant_status 1 OR 2 both granted)', async () => {
    scopeListMock.mockResolvedValue({
      code: 0,
      data: {
        scopes: [
          { scope_name: 'im:message', grant_status: 2 },
          { scope_name: 'im:resource', grant_status: 1 }, // spike: 已开通 scope 返回 1, 算 granted
          { scope_name: 'unrelated:scope', grant_status: 1 },
        ],
      },
    });
    const r = await checkRequiredScopes('cli_x', 'sec', 'feishu');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.granted).toContain('im:message');
      expect(r.granted).toContain('im:resource');
      // im:message / im:resource 已 granted, 不应该在 missingCritical 里
      expect(r.missingCritical.some(s => s.name === 'im:resource')).toBe(false);
      expect(r.missingCritical.some(s => s.name === 'im:message')).toBe(false);
      // 未出现在 scope.list 里的 critical 项（如 im:chat.members:read）仍算 missing
      expect(r.missingCritical.some(s => s.name === 'im:chat.members:read')).toBe(true);
    }
  });

  it('treats grant_status===1 as granted — Lark 国际版真机实证 status=1 的 scope API 直调可用', async () => {
    // 自建应用已开通的 scope 在 scope.list 返回 grant_status=1（tenant token 直调
    // im/v1/messages 与 im/v1/chats/{id}/members 均 code 0）。全量 critical scope
    // 以 status=1 返回时, missingCritical 必须为空, 不能持续误报缺权限。
    scopeListMock.mockResolvedValue({
      code: 0,
      data: {
        scopes: BOTMUX_REQUIRED_SCOPES
          .filter(s => s.critical)
          .map(s => ({ scope_name: s.name, grant_status: 1 })),
      },
    });
    const r = await checkRequiredScopes('cli_x', 'sec', 'feishu');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.missingCritical).toEqual([]);
  });

  it('treats im:chat.members:write_only as CRITICAL (拉群刚需) so its absence is surfaced', async () => {
    scopeListMock.mockResolvedValue({
      code: 0,
      data: { scopes: [{ scope_name: 'im:message', grant_status: 2 }] }, // write_only NOT granted
    });
    const r = await checkRequiredScopes('cli_x', 'sec', 'feishu');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.missingCritical.some(s => s.name === 'im:chat.members:write_only')).toBe(true);
      expect(r.missingOptional.some(s => s.name === 'im:chat.members:write_only')).toBe(false);
    }
  });

  it('returns need_self_manage when scope.list returns 99991672', async () => {
    scopeListMock.mockResolvedValue({ code: 99991672, msg: 'no permission' });
    const r = await checkRequiredScopes('cli_x', 'sec', 'feishu');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('need_self_manage');
  });

  it('passes a custom origin to the SDK domain', async () => {
    scopeListMock.mockResolvedValue({ code: 0, data: { scopes: [] } });
    await checkRequiredScopes('cli_x', 'sec', 'lark', 'https://open-api.example.com/');
    expect(clientCtor).toHaveBeenCalledWith(expect.objectContaining({ domain: 'https://open-api.example.com' }));
  });

  it('classifies SDK throw as network', async () => {
    scopeListMock.mockRejectedValue(new Error('network'));
    const r = await checkRequiredScopes('cli_x', 'sec', 'feishu');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('network');
  });
});

describe('applyScopesUnverified (helper, not in main path)', () => {
  it('maps Lark error codes to structured status', async () => {
    const cases: Array<[number, string]> = [
      [0, 'submitted'],
      [212001, 'super_scope_only'],
      [212002, 'nothing_to_apply'],
      [212003, 'over_limit'],
      [212004, 'already_applied'],
      [99999, 'error'],
    ];
    for (const [code, status] of cases) {
      scopeApplyMock.mockResolvedValueOnce({ code, msg: 'msg' });
      const r = await applyScopesUnverified('cli_x', 'sec', { brand: 'feishu', budgetMs: 5000 });
      expect(r.status).toBe(status);
    }
  });

  it('honors budgetMs and returns timeout when call exceeds deadline', async () => {
    // 让 scope.apply 永远 pending
    scopeApplyMock.mockReturnValue(new Promise(() => {}));
    const r = await applyScopesUnverified('cli_x', 'sec', { brand: 'feishu', budgetMs: 50 });
    expect(r.status).toBe('timeout');
  });

  it('honors AbortSignal mid-flight', async () => {
    scopeApplyMock.mockReturnValue(new Promise(() => {}));
    const ctrl = new AbortController();
    const p = applyScopesUnverified('cli_x', 'sec', { brand: 'feishu', signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 10);
    const r = await p;
    expect(r.status).toBe('timeout');
  });
});

describe('deep-link builders', () => {
  it('buildScopeDeepLink encodes scope name', () => {
    const u = buildScopeDeepLink('cli_x', 'im:message.group_at_msg', 'feishu');
    expect(u).toContain('cli_x');
    expect(u).toContain(encodeURIComponent('im:message.group_at_msg'));
    expect(u).toContain('open.feishu.cn');
  });

  it('buildEventSubDeepLink + buildRemainingSteps point to correct host for lark brand', () => {
    expect(buildEventSubDeepLink('cli_x', 'lark')).toContain('open.larksuite.com');
    const steps = buildRemainingSteps('cli_x', 'lark');
    // 主线收敛到 2 步: 权限申请 + 重定向 URL (PersonalAgent 默认配好事件/bot 不再列)
    expect(steps.length).toBe(2);
    for (const s of steps) expect(s.url).toContain('open.larksuite.com');
    // 手动导入提示里的文件必须与 writeScopesJsonToConfigDir 按品牌写出的路径一致，
    // 否则混合品牌顺序 setup 后提示会指向被另一品牌覆盖的清单。
    expect(steps[0].title).toContain('~/.botmux/lark-scopes.lark.json');
    expect(steps[0].title).not.toContain('~/.botmux/lark-scopes.json');
    const feishuSteps = buildRemainingSteps('cli_x', 'feishu');
    expect(feishuSteps[0].title).toContain('~/.botmux/lark-scopes.json');
    expect(feishuSteps[0].title).not.toContain('lark-scopes.lark.json');
  });

  describe('重定向 URL 提示按实际配置生成', () => {
    // collector 是模块级单例，用完必须还原成「与未注册时等价」的行为（本文件不 import
    // open-platform-automation，所以未注册状态就等于只有 loopback 那一条），
    // 否则会泄漏到同文件后续用例。
    let restore: (() => void) | undefined;
    afterEach(() => { restore?.(); restore = undefined; });

    it('列出 collectBotmuxRedirectUrls 给的每一条，而不是写死 127.0.0.1', () => {
      registerBotmuxRedirectUrlCollector(() => [
        'http://127.0.0.1:9768/callback',
        'https://m-abc.example.com/oauth/callback',
      ]);
      restore = () => registerBotmuxRedirectUrlCollector(() => ['http://127.0.0.1:9768/callback']);

      const redirectStep = buildRemainingSteps('cli_x')[1];
      // 配了 oauthRedirectBase / 平台绑定 / 反代的机器，真正发起授权用的是
      // <base>/oauth/callback；只提示 loopback 那条，用户照做完照样 20029。
      expect(redirectStep.title).toContain('http://127.0.0.1:9768/callback');
      expect(redirectStep.title).toContain('https://m-abc.example.com/oauth/callback');
    });

    it('collector 抛错 / 给空数组时回落到 loopback 单条，绝不炸', () => {
      // buildRemainingSteps 会在「读不到 global-config」的上下文里被调到
      //（onboarding 落终态），提示生成失败不能反过来把整条链路带崩。
      registerBotmuxRedirectUrlCollector(() => { throw new Error('config unavailable'); });
      restore = () => registerBotmuxRedirectUrlCollector(() => ['http://127.0.0.1:9768/callback']);

      expect(() => buildRemainingSteps('cli_x')).not.toThrow();
      expect(buildRemainingSteps('cli_x')[1].title).toContain('http://127.0.0.1:9768/callback');

      registerBotmuxRedirectUrlCollector(() => []);
      expect(buildRemainingSteps('cli_x')[1].title).toContain('http://127.0.0.1:9768/callback');
    });
  });
});

describe('requiredScopesForBotConfig', () => {
  // batch_get_id（邮箱/手机号 → open_id）需要的飞书 tenant 权限名，外部协议值。
  const USER_ID_LOOKUP = 'contact:user.id:readonly';
  const names = (cfg: Parameters<typeof requiredScopesForBotConfig>[0]) =>
    requiredScopesForBotConfig(cfg).map(scope => scope.name);

  it('keeps the default required list for ou_/on_-only or empty identity configs', () => {
    for (const cfg of [
      {},
      { allowedUsers: [] },
      { allowedUsers: ['ou_owner', 'on_teammate'] },
      { allowedUsers: ['on_owner'], blockedUsers: ['ou_blocked', 'on_blocked'] },
    ]) {
      expect(names(cfg)).toEqual(BOTMUX_REQUIRED_SCOPES.map(scope => scope.name));
      expect(names(cfg)).not.toContain(USER_ID_LOOKUP);
    }
  });

  it.each([
    ['email owner', { allowedUsers: ['owner@example.com'] }],
    ['mainland mobile owner', { allowedUsers: ['13011112222'] }],
    ['E.164 mobile owner with separators', { allowedUsers: ['+86 130-1111-2222'] }],
    ['email mixed with on_', { allowedUsers: ['on_owner', 'teammate@example.com'] }],
    ['email only in blockedUsers', { allowedUsers: ['on_owner'], blockedUsers: ['blocked@example.com'] }],
  ])('requires the user-id lookup scope as critical for %s', (_label, cfg) => {
    const scope = requiredScopesForBotConfig(cfg).find(s => s.name === USER_ID_LOOKUP);
    expect(scope?.critical).toBe(true);
    // 默认清单里的每一项仍然保留，条件项只是追加。
    expect(names(cfg)).toEqual(expect.arrayContaining(BOTMUX_REQUIRED_SCOPES.map(s => s.name)));
  });

  it('the conditional scope can be imported by startup self-heal on both brands', async () => {
    // 启动自愈只能导入默认 manifest 里的 tenant 权限；Lark 国际版另有不支持导入的清单。
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    const manifest = JSON.parse(readFileSync(join(here, '..', 'src', 'setup', 'lark-scopes.json'), 'utf-8'));
    expect(manifest.scopes.tenant).toContain(USER_ID_LOOKUP);
    expect(LARK_UNSUPPORTED_IMPORT_SCOPES.tenant).not.toContain(USER_ID_LOOKUP);
  });
});

describe('BOTMUX_REQUIRED_SCOPES', () => {
  it('contains the critical scopes botmux needs to receive messages', () => {
    const names = BOTMUX_REQUIRED_SCOPES.filter(s => s.critical).map(s => s.name);
    expect(names).toContain('im:message');
    expect(names).toContain('im:message.group_at_msg:readonly');
    expect(names).toContain('im:resource');
    expect(names).toContain('im:chat:read');
    expect(names).toContain('contact:user.base:readonly');
  });

  it('requires im:message.group_msg so the bot can fetch group history (botmux history)', () => {
    // 没有这个 scope 时 listChatMessages 拿不到群里非 @bot 的历史消息，
    // botmux history 失效。标 critical 是为了让启动自检在它缺失时也会 DM
    // 管理员——非 critical 的缺失只在同时缺 critical 时才会被提示。
    const entry = BOTMUX_REQUIRED_SCOPES.find(s => s.name === 'im:message.group_msg');
    expect(entry, 'im:message.group_msg should be in BOTMUX_REQUIRED_SCOPES').toBeDefined();
    expect(entry?.critical).toBe(true);
  });

  it('checks the optional chat-tab scopes at startup', () => {
    const scopes = new Map(BOTMUX_REQUIRED_SCOPES.map(scope => [scope.name, scope]));
    expect(scopes.get('im:chat.tabs:read')?.critical).toBe(false);
    expect(scopes.get('im:chat.tabs:write_only')?.critical).toBe(false);
  });

  it('declares all Buzz channels as optional auto-top-up scopes', () => {
    for (const name of [
      'im:message.urgent',
      'im:message.urgent:sms',
      'im:message.urgent:phone',
    ]) {
      expect(BOTMUX_REQUIRED_SCOPES.find(scope => scope.name === name)).toMatchObject({
        name,
        critical: false,
      });
    }
  });

  it('every required scope exists in lark-scopes.json manifest (no bare names that Lark API would never return)', async () => {
    // Regression: BOTMUX_REQUIRED_SCOPES used bare names `im:chat` /
    // `im:message.group_at_msg` that don't exist in Lark's scope catalog —
    // every scope in the API response carries an access-mode suffix
    // (`:read`, `:readonly`, `:update`, ...). The bare names could never
    // match the API output, so every correctly-authorized user got false
    // "missing scope" warnings. Lock that down: each required scope must
    // exist in the canonical manifest the user imports.
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    const manifestPath = join(here, '..', 'src', 'setup', 'lark-scopes.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    const declared = new Set<string>([
      ...(manifest.scopes?.tenant ?? []),
      ...(manifest.scopes?.user ?? []),
    ]);

    const missing = BOTMUX_REQUIRED_SCOPES.filter(s => !declared.has(s.name));
    expect(
      missing,
      `BOTMUX_REQUIRED_SCOPES entries not in lark-scopes.json: ${missing.map(s => s.name).join(', ')}`,
    ).toEqual([]);
  });

  it('DOC_FEATURE_SCOPES are valid manifest scopes and match DOC_COMMENT_OAUTH_SCOPES (no drift)', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    const manifest = JSON.parse(readFileSync(join(here, '..', 'src', 'setup', 'lark-scopes.json'), 'utf-8'));
    const declared = new Set<string>([...(manifest.scopes?.tenant ?? []), ...(manifest.scopes?.user ?? [])]);

    const missing = DOC_FEATURE_SCOPES.filter(s => !declared.has(s.name));
    expect(missing, `DOC_FEATURE_SCOPES not in lark-scopes.json: ${missing.map(s => s.name).join(', ')}`).toEqual([]);

    // The startup-check list and the OAuth-request list must stay name-aligned.
    expect(DOC_FEATURE_SCOPES.map(s => s.name).sort()).toEqual([...DOC_COMMENT_OAUTH_SCOPES].sort());
    // Doc-feature scopes are opt-in → must never be critical (would nag every bot).
    expect(DOC_FEATURE_SCOPES.every(s => !s.critical)).toBe(true);
    expect(DOC_WATCH_SCOPES.map(s => s.name).sort()).toEqual([
      'docs:document.comment:create',
      'docs:document.comment:read',
      'wiki:wiki:readonly',
    ]);
    expect(DOC_WATCH_SCOPES.every(s => !s.critical)).toBe(true);
  });

  it('VC meeting feature scopes are valid manifest scopes and opt-in only', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    const manifest = JSON.parse(readFileSync(join(here, '..', 'src', 'setup', 'lark-scopes.json'), 'utf-8'));
    const declared = new Set<string>([...(manifest.scopes?.tenant ?? []), ...(manifest.scopes?.user ?? [])]);

    const missing = VC_MEETING_FEATURE_SCOPES.filter(s => !declared.has(s.name));
    expect(missing, `VC_MEETING_FEATURE_SCOPES not in lark-scopes.json: ${missing.map(s => s.name).join(', ')}`).toEqual([]);
    expect(VC_MEETING_FEATURE_SCOPES.map(s => s.name).sort()).toEqual([
      'vc:meeting.bot.join:write',
      'vc:meeting.meetingevent:read',
      'vc:meeting.message:write',
    ]);
    expect(VC_MEETING_FEATURE_SCOPES.every(s => !s.critical)).toBe(true);
  });

  it('native slash-command scopes are optional feature scopes: never required, never auto-imported', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    const manifest = JSON.parse(readFileSync(join(here, '..', 'src', 'setup', 'lark-scopes.json'), 'utf-8'));
    const declared = new Set<string>([...(manifest.scopes?.tenant ?? []), ...(manifest.scopes?.user ?? [])]);
    const names = APP_SLASH_COMMAND_FEATURE_SCOPES.map(s => s.name).sort();

    expect(names).toEqual([
      'application:app_slash_command:read',
      'application:app_slash_command:write',
    ]);
    expect(APP_SLASH_COMMAND_FEATURE_SCOPES.every(s => !s.critical)).toBe(true);
    // Not in BOTMUX_REQUIRED_SCOPES: the startup self-check would otherwise
    // silently top them up and publish a new app version for a gated,
    // Dashboard-only feature.
    expect(BOTMUX_REQUIRED_SCOPES.filter(s => names.includes(s.name))).toEqual([]);
    // Not in the default manifest: tenants outside Lark's gated rollout may not
    // even have these scopes in their catalog.
    expect(names.filter(name => declared.has(name))).toEqual([]);
  });

  it('manifest excludes the scopes the tenant auto-rejects (nothing in botmux calls them)', async () => {
    // 2026-09: 飞书把这几项加进了《不开放权限（自动驳回）汇总》，新建应用只要
    // 申请到其中任意一项，「企业自建应用发布申请」就被规则引擎**整批自动拒绝**，
    // 且驳回通知不点名是哪一项（只给一份政策文档链接）——线上实际踩到过。
    //
    // 它们从 375418fd9「权限对齐内部 wiki 完整 JSON」整份粘进来那天起就没有
    // 调用方：全仓（含 dist / docs / 脚本）搜这几个名字，唯一命中就是 manifest
    // 自己。删掉零功能损失。
    //
    // ⚠️ 这条测试防的是**再次整份粘贴** wiki 全量权限包把它们带回来：那样
    // 每个新用户建 bot 都会被自动驳回，而且症状（无具体原因的驳回）极难归因。
    // 特别提示 `im:app_feed_card:write`（应用消息流卡片）**不是**会话标签/消息
    // 分组用的那个——后者是 `im:feed_group_v1:read/write`，走 user 身份的
    // /open-apis/im/v1/groups，仍在清单里，别混淆后把它加回来。
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    const manifest = JSON.parse(readFileSync(join(here, '..', 'src', 'setup', 'lark-scopes.json'), 'utf-8'));
    const declared = new Set<string>([...(manifest.scopes?.tenant ?? []), ...(manifest.scopes?.user ?? [])]);

    const autoRejected = [
      'drive:file:favorite',
      'drive:file:favorite:readonly',
      'im:app_feed_card:write',
      'im:special_focus',
      'im:url_preview.update',
    ];
    const reintroduced = autoRejected.filter(name => declared.has(name));
    expect(
      reintroduced,
      `lark-scopes.json 含被飞书自动驳回的权限，会让新建应用发版申请被整批拒绝: ${reintroduced.join(', ')}`,
    ).toEqual([]);

    // 阴性对照：别让上面那条因为 manifest 读空/路径写错而恒真地"通过"。
    expect(declared.has('im:message')).toBe(true);
    expect(declared.has('im:feed_group_v1:write')).toBe(true);
  });

  it('manifest prunes only redundant user scopes and retains tenant document capabilities', async () => {
    // 2026-11 验收边界：tenant 权限会被 agent 经 lark-cli 用于文档读写和评论操作，
    // 不能用「botmux src 零调用」判定无用；审批收窄只落在有冗余/按需路径的 user 项。
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const here = dirname(fileURLToPath(import.meta.url));
    const manifest = JSON.parse(readFileSync(join(here, '..', 'src', 'setup', 'lark-scopes.json'), 'utf-8'));
    const tenant = new Set<string>(manifest.scopes?.tenant ?? []);
    const user = new Set<string>(manifest.scopes?.user ?? []);

    // lark-cli 的更新回复与 fileComment.patch（解决/恢复评论）同时接受 comment:update 和
    // comment:write_only，而后者仍在 user 桶；块转换没有内置 user 工作流，未来确需时走
    // extra-scopes / 按需授权。
    const removedUser = [
      'docs:document.comment:update',
      'docx:document.block:convert',
    ];
    expect(removedUser.filter(name => user.has(name))).toEqual([]);

    // tenant 文档能力默认保留，包括只有 tenant 桶的 comment:delete。阴性对照同时防止
    // 读空清单或误删 comment:create / Docx 写入等实际功能也让上面的断言通过。
    for (const retained of [
      'contact:contact.base:readonly',
      'docs:document.comment:create',
      'docs:document.comment:delete',
      'docs:document.comment:update',
      'docs:document.comment:write_only',
      'docx:document.block:convert',
      'docx:document:write_only',
      'im:message',
    ]) {
      expect(tenant.has(retained), `应保留 tenant 文档/核心权限 ${retained}`).toBe(true);
    }
    for (const retained of [
      'contact:contact.base:readonly',
      'docs:document.comment:create',
      'docs:document.comment:write_only',
      'docx:document:write_only',
    ]) {
      expect(user.has(retained), `应保留实际仍在使用的 user 权限 ${retained}`).toBe(true);
    }
  });

  it('VC meeting bot event checklist uses the confirmed Open Platform keys', () => {
    expect([...VC_MEETING_BOT_EVENTS]).toEqual([
      'vc.bot.meeting_invited_v1',
      'vc.bot.meeting_activity_v1',
      'vc.bot.meeting_ended_v1',
      'vc.meeting.participant_meeting_joined_v1',
    ]);
  });
});

describe('checkVcMeetingPreflightScopes', () => {
  const feature = VC_MEETING_FEATURE_SCOPES.map(s => s.name);
  const realtime = VC_MEETING_REALTIME_VOICE_SCOPES.map(s => s.name);

  it('keeps the Feishu results: realtime voice scope checked only when explicitly enabled', () => {
    const grantedFeature = new Set(feature);
    expect(checkVcMeetingPreflightScopes('feishu', true, grantedFeature))
      .toEqual({ ok: false, error: `缺少权限: ${realtime.join(', ')}` });
    expect(checkVcMeetingPreflightScopes('feishu', true, new Set([...feature, ...realtime]))).toEqual({ ok: true });
    expect(checkVcMeetingPreflightScopes('feishu', undefined, grantedFeature)).toEqual({ ok: true });
    expect(checkVcMeetingPreflightScopes('feishu', false, grantedFeature)).toEqual({ ok: true });
    expect(checkVcMeetingPreflightScopes('feishu', undefined, new Set()))
      .toEqual({ ok: false, error: `缺少权限: ${feature.join(', ')}` });
  });

  it.each([true, undefined])('reports a Lark platform limit, not ready, when realtime voice is on (enabled=%s)', enabled => {
    const result = checkVcMeetingPreflightScopes('lark', enabled, new Set(feature));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.larkUnavailable).toBe(true);
    expect(result.error).toContain('vc:meeting.bot.realtime:write');
    expect(result.error).not.toContain('缺少权限');
    // 锁定恢复路径（关掉实时语音），不钉具体按钮文案。
    expect(result.error).toContain('取消勾选');
    expect(LARK_UNSUPPORTED_IMPORT_SCOPES.tenant).toContain('vc:meeting.bot.realtime:write');
  });

  it('reports grantable Lark scopes as missing first, without the Lark-absent one', () => {
    expect(checkVcMeetingPreflightScopes('lark', true, new Set(feature.slice(1))))
      .toEqual({ ok: false, error: `缺少权限: ${feature[0]}` });
  });

  it('does not report the platform limit if Lark ever grants the scope', () => {
    expect(checkVcMeetingPreflightScopes('lark', true, new Set([...feature, ...realtime]))).toEqual({ ok: true });
  });

  it('is ready on Lark when realtime voice is explicitly disabled', () => {
    expect(checkVcMeetingPreflightScopes('lark', false, new Set(feature))).toEqual({ ok: true });
  });

  it('skips the realtime scope when the VC agent master switch is explicitly off (R2 P2 regression)', () => {
    const grantedFeature = new Set(feature);
    // P2 夹具：Lark bot，vcMeetingAgent.enabled=false，realtimeVoice 未配置，三项基础权限已授予。
    // 修复前误报 larkUnavailable；修复后与改动前一致返回就绪。
    expect(checkVcMeetingPreflightScopes('lark', undefined, grantedFeature, false)).toEqual({ ok: true });
    // 父级总开关关闭优先于 realtimeVoice.enabled 的显式 true。
    expect(checkVcMeetingPreflightScopes('lark', true, grantedFeature, false)).toEqual({ ok: true });
    // 总开关关闭时三项基础会议权限仍按预检职责核对（按钮是独立的前置配置动作）。
    expect(checkVcMeetingPreflightScopes('lark', undefined, new Set(feature.slice(1)), false))
      .toEqual({ ok: false, error: `缺少权限: ${feature[0]}` });
    // 父级显式开启/未配置时，Lark 未配置实时语音仍走默认开启的平台限制判定。
    const active = checkVcMeetingPreflightScopes('lark', undefined, grantedFeature, true);
    expect(active.ok).toBe(false);
    if (!active.ok) expect(active.larkUnavailable).toBe(true);
    // 飞书在父开关关闭时同样跳过实时语音核对，即使 realtimeVoice.enabled 显式 true。
    expect(checkVcMeetingPreflightScopes('feishu', true, grantedFeature, false)).toEqual({ ok: true });
  });
});
