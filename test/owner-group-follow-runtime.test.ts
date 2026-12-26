import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OwnerGroupFollowConfig } from '../src/services/owner-group-follow-policy.js';
const mocks = vi.hoisted(() => ({ config: { larkAppId: 'cli_runtime_probe', larkAppSecret: 'secret', brand: 'feishu', defaultOncall: { enabled: false }, triggerUserAuth: { enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }, ownerGroupFollow: { enabled: true } as OwnerGroupFollowConfig }, owner: 'ou_owner', token: vi.fn(async (_app: string, _secret: string, _brand: string, _owner: string, _signal?: AbortSignal) => 'owner-token'), bound: vi.fn(), ask: vi.fn(async (_args: unknown): Promise<any> => ({ kind: 'sent', deduped: false })), botList: vi.fn(), notify: vi.fn(async (..._args: any[]) => {}), track: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({ getBot: () => ({ config: mocks.config }), getOwnerOpenId: () => mocks.owner, getBotClient: () => ({}), effectiveBotDisplayName: () => 'Runtime probe' }));
vi.mock('../src/utils/user-token.js', () => ({
  resolveUserToken: mocks.token,
  generateAuthUrl: vi.fn(() => ({ authUrl: 'https://local-bot.example.test/authorize', state: 'local-state' })),
  trackAuthorizationCodeRequest: mocks.track,
}));
vi.mock('../src/core/lark-tool-platform-credential.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/core/lark-tool-platform-credential.js')>()),
  resolveBoundLarkUserCredential: mocks.bound,
}));
vi.mock('../src/core/platform-authorization-request.js', () => ({ askPlatformToAuthorize: mocks.ask }));
vi.mock('../src/core/platform-credential-source.js', () => ({ platformAuthorizeUrl: () => 'https://platform.example/credentials' }));
vi.mock('../src/im/lark/lark-get.js', () => ({ larkGet: mocks.botList }));
vi.mock('../src/im/lark/client.js', () => ({
  sendUserMessage: mocks.notify,
  updateMessage: vi.fn(async () => undefined),
  sendEphemeralCard: vi.fn(async () => 'om_ephemeral'),
  deleteEphemeralCard: vi.fn(async () => true),
}));
import { startOwnerGroupFollow, callOwnerFollowApi } from '../src/services/owner-group-follow-runtime.js';
import { __testOnly_resetUserAuthorizationCards } from '../src/core/user-authorization-card.js';
import { OwnerGroupFollowStore } from '../src/services/owner-group-follow-store.js';
import { notifyOwnerGroupFollowChanged } from '../src/services/owner-group-follow-policy.js';
import { logger } from '../src/utils/logger.js';
let dir: string, stop: (() => void) | undefined, owners: (string | { chat_id: string; name?: string; description?: string })[], inviteBody: any;
const chatDetails = new Map<string, () => Response>();
const chatDetail = (count: unknown) => Response.json({ code: 0, data: { user_count: count, bot_count: '100' } });
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z')); dir = mkdtempSync(join(tmpdir(), 'follow-runtime-test-'));
  mocks.config.ownerGroupFollow = { enabled: true };
  mocks.config.triggerUserAuth.credentialSource = 'platform';
  mocks.config.defaultOncall.enabled = false;
  chatDetails.clear();
  mocks.owner = 'ou_owner';
  owners = ['oc_old']; inviteBody = { code: 0, data: {} }; mocks.bound.mockReset(); mocks.ask.mockReset().mockResolvedValue({ kind: 'sent', deduped: false }); mocks.notify.mockClear(); mocks.token.mockClear();
  mocks.track.mockReset().mockImplementation((input: any) => ({
    authUrl: input.authUrl, state: input.state, expiresIn: 300, scopes: [...(input.scopes ?? [])],
    flow: 'authorization_code', poll: vi.fn(async () => ({ status: 'pending' as const })),
  }));
  mocks.bound.mockImplementation(async input => ({ ok: true, credential: await input.botAppToken(input.openId), appId: input.bot.larkAppId }));
  mocks.botList.mockReset();
  mocks.botList.mockImplementation(async () => ({ code: 0, data: { items: [], has_more: false } }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    expect(init.headers).toMatchObject({ Authorization: 'Bearer owner-token' });
    if (init.method === 'POST') { expect(JSON.parse(init.body as string)).toEqual({ id_list: ['cli_runtime_probe'] }); return new Response(JSON.stringify(inviteBody)); }
    const path = new URL(url).pathname;
    if (path !== '/open-apis/im/v1/chats') {
      const detail = chatDetails.get(path.replace('/open-apis/im/v1/chats/', ''));
      return detail ? detail() : new Response(null, { status: 404 });
    }
    return new Response(JSON.stringify({ code: 0, data: { items: owners.map(item => typeof item === 'string' ? { chat_id: item } : item), has_more: false } }));
  }));
});
afterEach(() => { stop?.(); stop = undefined; __testOnly_resetUserAuthorizationCards(); vi.unstubAllGlobals(); vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
// Long pagination chains need more microtask drains than the fixed settle().
const flushUntil = async (predicate: () => boolean, rounds = 20_000): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('flushUntil condition was not reached');
};
const start = async () => { const f = startOwnerGroupFollow(mocks.config.larkAppId, dir); stop = f.stop; await settle(); };
const scan = async () => { await vi.advanceTimersByTimeAsync(65000); await settle(); };
const store = () => new OwnerGroupFollowStore(dir, mocks.config.larkAppId);
const chatApiCalls = () => vi.mocked(fetch).mock.calls
  .map(([url, init]) => `${init?.method} ${new URL(String(url)).pathname}`)
  .filter(call => call !== 'GET /open-apis/im/v1/chats');
describe('owner follow runtime API boundaries', () => {
  it('makes no credential or group requests while the setting is off', async () => {
    mocks.config.ownerGroupFollow = { enabled: false };
    await start(); await scan();
    expect(mocks.bound).not.toHaveBeenCalled(); expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.botList).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it('points a platform-issued token permission failure back to the platform', async () => {
    mocks.bound.mockResolvedValue({ ok: true, credential: 'owner-token', appId: 'cli_platform', issuer: 'platform' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 99991672 }))));
    await start();
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.ask).toHaveBeenCalledWith(expect.objectContaining({ openId: 'ou_owner', scopes: ['im:chat:read', 'im:chat.members:write_only', 'offline_access'] }));
    expect(mocks.notify.mock.calls[0]?.[2]).not.toContain('https://platform.example/credentials');
    expect(mocks.token).not.toHaveBeenCalled();
  });
  it('uses exactly the current owner with the managed resolver and fresh local user token', async () => {
    mocks.config.ownerGroupFollow.maxOncallChatMembers = 1;
    await start(); owners.push('oc_new'); await scan();
    expect(mocks.bound.mock.calls.every(([input]) => input.openId === 'ou_owner' && input.delegated === false && input.sessionId === 'owner-group-follow:cli_runtime_probe')).toBe(true);
    expect(mocks.token.mock.calls.every(call => call[3] === 'ou_owner' && call[0] === 'cli_runtime_probe')).toBe(true);
    expect(store().read()?.entries.oc_new.status).toBe('joined');
    expect(chatApiCalls()).toEqual(['POST /open-apis/im/v1/chats/oc_new/members']);
  });
  it('checks only new Oncall candidates and invites at the inclusive default limit', async () => {
    mocks.config.defaultOncall.enabled = true;
    mocks.config.ownerGroupFollow.excludeChatIds = ['oc_excluded'];
    mocks.botList.mockResolvedValue({ code: 0, data: { items: [{ chat_id: 'oc_bot_present' }], has_more: false } });
    chatDetails.set('oc_over', () => chatDetail('51'));
    chatDetails.set('oc_equal', () => chatDetail('50'));
    chatDetails.set('oc_small', () => chatDetail(12));
    await start();
    expect(chatApiCalls()).toEqual([]);
    owners.push('oc_bot_present', 'oc_excluded', 'oc_over', 'oc_equal', 'oc_small');
    await scan();
    expect(chatApiCalls()).toEqual([
      'GET /open-apis/im/v1/chats/oc_over',
      'GET /open-apis/im/v1/chats/oc_equal', 'POST /open-apis/im/v1/chats/oc_equal/members',
      'GET /open-apis/im/v1/chats/oc_small', 'POST /open-apis/im/v1/chats/oc_small/members',
    ]);
    mocks.config.ownerGroupFollow.maxOncallChatMembers = 100;
    notifyOwnerGroupFollowChanged(mocks.config.larkAppId);
    await scan();
    expect(chatApiCalls()).toHaveLength(5);
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it('isolates bad detail responses, then retries a transient failure without spending an invitation attempt', async () => {
    mocks.config.defaultOncall.enabled = true;
    mocks.config.ownerGroupFollow.maxOncallChatMembers = 5;
    const malformedCounts = [undefined, null, '', ' ', '5.0', '0x5', '-1', 2.5, true, [], {}, '9007199254740993'];
    const malformedChats = malformedCounts.map((count, index) => {
      const chatId = `oc_bad_${index}`;
      chatDetails.set(chatId, () => chatDetail(count));
      return chatId;
    });
    chatDetails.set('oc_forbidden', () => new Response(null, { status: 403 }));
    chatDetails.set('oc_bad_envelope', () => Response.json({ code: 232001, data: { user_count: '1' } }));
    chatDetails.set('oc_flaky', () => new Response(null, { status: 503 }));
    chatDetails.set('oc_equal', () => chatDetail('5'));
    chatDetails.set('oc_over', () => chatDetail('6'));
    await start();
    owners.push(...malformedChats, 'oc_forbidden', 'oc_bad_envelope', 'oc_flaky', 'oc_over', 'oc_equal');
    await scan();
    expect(chatApiCalls().filter(call => call.startsWith('POST'))).toEqual(['POST /open-apis/im/v1/chats/oc_equal/members']);
    expect(store().read()?.entries.oc_flaky).toEqual({ status: 'pending', attempts: 0 });
    expect(mocks.notify).not.toHaveBeenCalled();
    chatDetails.set('oc_flaky', () => chatDetail('4'));
    await scan();
    expect(chatApiCalls().filter(call => call.startsWith('POST'))).toEqual([
      'POST /open-apis/im/v1/chats/oc_equal/members', 'POST /open-apis/im/v1/chats/oc_flaky/members',
    ]);
    expect(store().read()?.entries.oc_flaky).toEqual({ status: 'joined', attempts: 1 });
  });
  it.each(['bot', 'platform'] as const)
  ('keeps inviting after a %s detail permission error and dedupes the authorization notice', async source => {
    mocks.config.defaultOncall.enabled = true;
    mocks.config.triggerUserAuth.credentialSource = source === 'bot' ? 'local' : 'platform';
    if (source === 'platform') {
      mocks.bound.mockResolvedValue({ ok: true, credential: 'owner-token', appId: 'cli_platform', issuer: 'platform' });
    }
    for (const chatId of ['oc_permission_a', 'oc_permission_b']) {
      chatDetails.set(chatId, () => Response.json({ code: 99991672 }, { status: 403 }));
    }
    chatDetails.set('oc_eligible', () => chatDetail('10'));
    const eligibleAtNotice: Array<string | undefined> = [];
    mocks.notify.mockImplementationOnce(async () => {
      eligibleAtNotice.push(store().read()?.entries.oc_eligible?.status);
    });
    await start();
    owners.push('oc_permission_a', 'oc_permission_b', 'oc_eligible');
    await scan();
    expect(eligibleAtNotice).toEqual(['joined']);
    expect(chatApiCalls().filter(call => call.startsWith('POST'))).toEqual(['POST /open-apis/im/v1/chats/oc_eligible/members']);
    expect(store().read()?.entries.oc_permission_a).toEqual({ status: 'pending', attempts: 0 });
    await scan();
    expect(chatApiCalls().filter(call => call === 'GET /open-apis/im/v1/chats/oc_permission_a')).toHaveLength(2);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    if (source === 'platform') {
      expect(mocks.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        openId: 'ou_owner', scopes: ['im:chat:read', 'im:chat.members:write_only', 'offline_access'],
      }));
    } else {
      expect(mocks.ask).not.toHaveBeenCalled();
    }
  });
  it('does not invite when a successful chat listing transiently omits an existing group', async () => {
    owners = ['oc_old', 'oc_stable']; await start();
    owners = ['oc_stable']; await scan();
    owners = ['oc_old', 'oc_stable']; await scan();
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    expect(store().read()?.entries.oc_old).toBeUndefined();
  });
  it('invites by name or description from the existing list request and filters closed or unrelated alarms', async () => {
    mocks.config.ownerGroupFollow = {
      enabled: true,
      includeRules: [
        { field: 'name', op: 'endsWith', pattern: '[缺陷同步群]' },
        { field: 'description', op: 'regex', pattern: '报警处理群|告警处理|值班处理|alarm group|incident triage' },
      ],
      excludeRules: [{ field: 'name', op: 'contains', pattern: '[已关单]' }],
    };
    await start();
    owners.push(
      { chat_id: 'oc_bug', name: '登录重试[缺陷同步群]' },
      { chat_id: 'oc_desc_alert', name: '临时讨论', description: '自动创建的报警处理群' },
      { chat_id: 'oc_desc_alert_en', name: 'Temporary chat', description: 'Auto-created alarm group for latency triage' },
      { chat_id: 'oc_regular', name: '常驻告警群', description: '团队日常值班' },
      { chat_id: 'oc_closed', name: '[已关单]处理群', description: '自动创建的报警处理群' },
    );
    await scan();
    const calls = vi.mocked(fetch).mock.calls;
    expect(calls.filter(([, init]) => init?.method === 'GET').map(([url]) => new URL(String(url)).pathname))
      .toEqual(['/open-apis/im/v1/chats', '/open-apis/im/v1/chats']);
    expect(calls.filter(([, init]) => init?.method === 'POST').map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/open-apis/im/v1/chats/oc_bug/members', '/open-apis/im/v1/chats/oc_desc_alert/members', '/open-apis/im/v1/chats/oc_desc_alert_en/members',
    ]);
    expect(mocks.botList).toHaveBeenCalledTimes(2);
    expect(store().read()?.knownChatIds).toEqual(['oc_old', 'oc_bug', 'oc_desc_alert', 'oc_desc_alert_en', 'oc_regular', 'oc_closed']);
  });
  it.each(['envelope', 'sdk-exception'] as const)('does not request user authorization to repair a bot application permission failure (%s)', async shape => {
    mocks.bound.mockResolvedValue({ ok: true, credential: 'owner-token', appId: 'cli_platform', issuer: 'platform' });
    if (shape === 'envelope') mocks.botList.mockResolvedValue({ code: 99991672 });
    else mocks.botList.mockRejectedValue(Object.assign(new Error('HTTP 403'), { response: { status: 403, data: { code: 99991672 } } }));
    await start();
    expect(mocks.ask).not.toHaveBeenCalled(); expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(store().read()?.initialized).toBe(false);
  });
  it('successful HTTP envelope with nonexistent app IDs must stop and notify as permanent failure', async () => {
    inviteBody = { code: 0, data: { not_existed_id_list: ['cli_runtime_probe'] } };
    await start(); owners.push('oc_new'); await scan();
    expect(store().read()?.entries.oc_new.status).toBe('failed'); expect(mocks.notify).toHaveBeenCalledTimes(1);
  });
  it('pending approval is not actual membership or a removal on the next scan', async () => {
    inviteBody = { code: 0, data: { pending_approval_id_list: ['cli_runtime_probe'] } };
    await start(); owners.push('oc_new'); await scan(); await scan();
    expect(store().read()?.entries.oc_new.status).toBe('approval');
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.notify.mock.calls[0]?.[2]).toContain('https://');
    expect(mocks.notify.mock.calls[0]?.[2]).not.toContain('](');
    const posts = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    mocks.botList.mockResolvedValue({ code: 0, data: { items: [{ chat_id: 'oc_new' }], has_more: false } });
    await scan(); expect(store().read()?.entries.oc_new.status).toBe('joined');
  });
  it('platform-only refusal requests a private platform authorization card', async () => {
    mocks.bound.mockResolvedValue({ ok: false, reason: 'platform', error: 'This user has not authorized lark-cli on the botmux platform. Do not ask them to authorize the bot application. [reason=platform_not_authorized]', authorizeUrl: 'https://platform.example/credentials' });
    await start(); await scan(); expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.ask).toHaveBeenCalledTimes(1);
    expect(mocks.notify.mock.calls[0]?.[2]).not.toContain('https://platform.example/credentials');
  });
  it('revalidates the owner through beforeWrite after a queued notification wait', async () => {
    mocks.config.triggerUserAuth.credentialSource = 'local';
    mocks.bound.mockResolvedValue({ ok: false, reason: 'bot_app_missing' });
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const delivered = vi.fn();
    mocks.notify.mockImplementationOnce(async (...args: any[]) => {
      started(); await gate;
      await args[6]?.beforeWrite?.();
      delivered(args[1]);
    });
    await start(); await entered;
    mocks.owner = 'ou_new_owner';
    notifyOwnerGroupFollowChanged(mocks.config.larkAppId);
    release(); await settle();
    expect(delivered).not.toHaveBeenCalled();
  });
  it.each([{ name: 'null', body: null }, { name: 'object without code', body: {} }])('keeps a malformed 2xx $name invitation response in the unknown-outcome claim window', async ({ body }) => {
    inviteBody = body;
    await start(); owners.push('oc_new'); await scan();
    expect(store().read()?.entries.oc_new).toMatchObject({ status: 'inviting', attempts: 1 });
    expect(mocks.notify).not.toHaveBeenCalled();
    await scan();
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    await scan();
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
    expect(store().read()?.entries.oc_new).toMatchObject({ status: 'inviting', attempts: 2 });
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it('documented same-chat concurrency error remains retryable', async () => {
    inviteBody = { code: 232019, data: {} };
    await expect(callOwnerFollowApi('https://open.feishu.cn', 'owner-token', '/open-apis/im/v1/chats/oc_new/members', new AbortController().signal, { id_list: ['cli_runtime_probe'] })).rejects.toMatchObject({ retryable: true });
  });
  it('establishes the baseline across 105 pages full of dissolved history instead of the old 100-page cap', async () => {
    const totalPages = 105;
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname !== '/open-apis/im/v1/chats') return new Response(null, { status: 404 });
      const token = u.searchParams.get('page_token');
      const pageIndex = token === null ? 0 : Number(token.replace('tok_', ''));
      const items: any[] = [];
      for (let i = 0; i < 90; i += 1) {
        if (i % 3 === 0) items.push({ chat_id: `oc_dissolved_${pageIndex}_${i}`, chat_status: 'dissolved' });
        else if (i % 3 === 1) items.push({ chat_id: `oc_dissolved_save_${pageIndex}_${i}`, chat_status: 'dissolved_save' });
        else items.push({ chat_id: `oc_p2p_${pageIndex}_${i}`, chat_type: 'p2p' });
      }
      for (let i = 0; i < 10; i += 1) items.push({ chat_id: `oc_big_p${pageIndex}_g${i}`, name: `big ${pageIndex}-${i}` });
      const body = pageIndex + 1 < totalPages
        ? { code: 0, data: { items, has_more: true, page_token: `tok_${pageIndex + 1}` } }
        : { code: 0, data: { items, has_more: false } };
      return new Response(JSON.stringify(body));
    });
    vi.stubGlobal('fetch', fetchMock);
    await start();
    await flushUntil(() => store().read()?.initialized === true);
    const state = store().read()!;
    expect(state.initialized).toBe(true);
    expect(state.knownChatIds).toHaveLength(totalPages * 10);
    expect(state.knownChatIds).toContain('oc_big_p0_g0');
    expect(state.knownChatIds).toContain(`oc_big_p${totalPages - 1}_g9`);
    const chatListCalls = fetchMock.mock.calls.filter(([url]) => new URL(String(url)).pathname === '/open-apis/im/v1/chats');
    expect(chatListCalls).toHaveLength(totalPages);
    expect(new URL(String(chatListCalls[0]![0])).searchParams.get('page_size')).toBe('100');
    expect(new URL(String(chatListCalls[0]![0])).searchParams.get('sort_type')).toBe('ByCreateTimeAsc');
    expect(new URL(String(chatListCalls[1]![0])).searchParams.get('page_token')).toBe('tok_1');
    // The bot-token snapshot path must use the same stable create-time order.
    expect(mocks.botList.mock.calls[0]?.[2]).toMatchObject({ page_size: 100, sort_type: 'ByCreateTimeAsc' });
    // The first scan only baselines; no invitation may be fired from old groups.
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });
  it('logs the explicit repeated-cursor diagnostic through the runtime logger and leaves the baseline uninitialized', async () => {
    const warnSpy = vi.spyOn(logger, 'warn');
    const repeatFetch = vi.fn(async () => new Response(JSON.stringify({
      code: 0,
      data: { items: [{ chat_id: 'oc_loop' }], has_more: true, page_token: 'stuck' },
    })));
    vi.stubGlobal('fetch', repeatFetch);
    await start();
    await flushUntil(() => warnSpy.mock.calls.some(call => String(call[0]).includes('pagination integrity failure')));
    expect(repeatFetch).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls.some(call => String(call[0]).includes('[owner-group-follow:cli_runtime_probe]')
      && String(call[0]).includes('pagination integrity failure'))).toBe(true);
    expect(store().read()?.initialized).toBeFalsy();
    warnSpy.mockRestore();
  });
});
