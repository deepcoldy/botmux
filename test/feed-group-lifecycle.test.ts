/**
 * Session-group feed-group & chat-tag lifecycle tests:
 *  - explicit-close personal feed-group migration
 *  - default tag name fallback & one-time auto-rename
 *  - deleted-group / deleted-tag self-heal & negative protection
 *
 * Uses real temp directories via SESSION_DATA_DIR — no config or fs mocks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = {
  botState: {
    config: {} as any,
    botName: undefined as string | undefined,
  },
  token: vi.fn(async (): Promise<string | null> => 'u-token'),
  tenantRequest: vi.fn(),
};

vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../src/utils/user-token.js', () => ({
  resolveOwnerUserToken: (...args: any[]) => state.token(...args),
  generateAuthUrl: vi.fn(() => ({ authUrl: 'https://auth.example/test', state: 's' })),
  FEED_GROUP_OAUTH_SCOPES: ['im:feed_group_v1'],
}));

vi.mock('../src/im/lark/client.js', () => ({
  sendUserMessage: vi.fn(async () => undefined),
}));

vi.mock('../src/i18n/index.js', () => ({
  t: (key: string) => key,
  localeForBot: vi.fn(() => 'zh' as const),
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => state.botState),
  getBotClient: vi.fn(() => ({ request: (...args: any[]) => state.tenantRequest(...args) })),
  effectiveBotDisplayName: (s: any) => s.config.displayName || s.botName || s.config.larkAppId,
}));

import { defaultSessionTagName, tagClosedSessionGroup, tagSessionGroup } from '../src/services/feed-group-tagger.js';
import { getSessionGroup, initSessionGroups, registerSessionGroup, setSessionGroupFeedGroup } from '../src/services/session-groups-store.js';
import { localeForBot } from '../src/i18n/index.js';
import { logger } from '../src/utils/logger.js';

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'botmux-feed-group-lifecycle-'));
  vi.stubEnv('SESSION_DATA_DIR', tempDir);
  state.tenantRequest.mockReset();
  state.token.mockReset().mockResolvedValue('u-token');
  vi.mocked(localeForBot).mockReturnValue('zh');
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

function json(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('tagClosedSessionGroup', () => {
  const APP = 'cli_close_test';
  const CHAT = 'oc_session_group';
  const OWNER = 'ou_birth_owner';
  const SESSION = 'session-test';
  let tagCfg: Record<string, unknown>;

  interface CloseCall { path: string; query: URLSearchParams; method: string; body: unknown; authorization: string | null }
  function mockApi(override?: (call: CloseCall) => Response | Promise<Response> | undefined): CloseCall[] {
    const calls: CloseCall[] = [];
    const groups = [{ name: 'Active', group_id: 'ofg_active' }];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const call: CloseCall = {
        path: new URL(String(input)).pathname,
        query: new URL(String(input)).searchParams,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined,
        authorization: new Headers(init?.headers).get('authorization'),
      };
      calls.push(call);
      const response = override?.(call);
      if (response) return response;
      if (call.method === 'GET') {
        if (!call.query.has('page_token')) {
          return Response.json({ code: 9499, msg: 'Missing required parameter: PageToken' }, { status: 400 });
        }
        return Response.json({ code: 0, data: { groups, has_more: false } });
      }
      if (call.path === '/open-apis/im/v1/groups') {
        groups.push({ name: 'Closed', group_id: 'ofg_closed' });
        return Response.json({ code: 0, data: { group_id: 'ofg_closed' } });
      }
      return Response.json({ code: 0, data: { failed_items: [] } });
    }));
    return calls;
  }

  beforeEach(() => {
    tagCfg = { mode: 'feed-group', name: 'Active', closedName: 'Closed' };
    state.botState.config = { larkAppId: APP, larkAppSecret: 'test-secret', sessionGroup: { tag: tagCfg } };
    state.botState.botName = 'Test bot';
    state.token.mockResolvedValue('owner-token');
    initSessionGroups(APP);
    registerSessionGroup(CHAT, { ownerOpenId: OWNER, lastSessionId: SESSION });
    setSessionGroupFeedGroup(CHAT, OWNER, 'ofg_active');
  });

  it.each([false, true])('sends an explicit empty first-page token for lookups (legacy=%s)', async legacy => {
    if (legacy) registerSessionGroup(CHAT, { ownerOpenId: OWNER, lastSessionId: SESSION });
    const calls = mockApi();
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('updated');
    const lookups = calls.filter(c => c.method === 'GET');
    expect(lookups).toHaveLength(legacy ? 2 : 1);
    for (const lookup of lookups) {
      expect(lookup.query.get('page_token')).toBe('');
      expect(lookup.query.get('page_size')).toBe('50');
    }
  });

  it('passes the returned continuation token and reuses the target on the next page', async () => {
    const calls = mockApi(call => {
      if (call.method !== 'GET') return undefined;
      return Response.json({ code: 0, data: call.query.get('page_token') === 'next+page/='
        ? { groups: [{ name: 'Closed', group_id: 'ofg_closed' }], has_more: false, page_token: '' }
        : { groups: [], has_more: true, page_token: 'next+page/=' } });
    });
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('updated');
    expect(calls.filter(c => c.method === 'GET').map(c => c.query.get('page_token'))).toEqual(['', 'next+page/=']);
    expect(calls.some(c => c.method === 'POST' && c.path === '/open-apis/im/v1/groups')).toBe(false);
  });

  it('logs the API error details and does not mutate groups after a failed lookup', async () => {
    const calls = mockApi(call => call.method === 'GET' ? Response.json({
      code: 9499,
      msg: 'Missing required parameter: PageToken',
      error: { log_id: 'test-request-id' },
    }, { status: 400 }) : undefined);
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('failed');
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    const warning = vi.mocked(logger.warn).mock.calls.flat().join(' ');
    expect(warning).toContain('status=400');
    expect(warning).toContain('code=9499');
    expect(warning).toContain('Missing required parameter: PageToken');
    expect(warning).toContain('log_id=test-request-id');
    expect(warning).not.toContain('owner-token');
    expect(warning).not.toContain('test-secret');
  });

  it('adds the chat to the configured target before removing only its original association', async () => {
    const calls = mockApi();
    expect(await tagClosedSessionGroup(APP, CHAT, SESSION)).toEqual({ status: 'updated', name: 'Closed' });
    expect(state.token).toHaveBeenCalledWith(APP, 'test-secret', 'feishu', OWNER, undefined);
    expect(calls.every(c => c.authorization === 'Bearer owner-token')).toBe(true);
    const mutations = calls.filter(c => c.method !== 'GET');
    expect(mutations.map(c => c.path)).toEqual([
      '/open-apis/im/v1/groups',
      '/open-apis/im/v1/groups/ofg_closed/batch_add_item',
      '/open-apis/im/v1/groups/ofg_active/batch_remove_item',
    ]);
    expect(mutations[0].body).toEqual({ feed_group_creator: { type: 'normal', name: 'Closed' } });
    expect(mutations.slice(1).every(c => JSON.stringify(c.body) === JSON.stringify({ items: [{ feed_id: CHAT, feed_type: 'chat' }] }))).toBe(true);
    expect(getSessionGroup(CHAT)?.feedGroupId).toBe('ofg_active');
  });

  it('reuses the same target on repeated close without creating or renaming groups', async () => {
    const calls = mockApi();
    await tagClosedSessionGroup(APP, CHAT, SESSION);
    await tagClosedSessionGroup(APP, CHAT, SESSION);
    expect(calls.filter(c => c.path === '/open-apis/im/v1/groups' && c.method === 'POST')).toHaveLength(1);
    expect(calls.some(c => c.method === 'PUT' || c.method === 'DELETE')).toBe(false);
  });

  it.each([
    { closedName: undefined }, { closedName: '   ' }, { mode: 'off' as const }, { mode: 'chat-tag' as const },
  ])('skips disabled/unsupported config %j', async patch => {
    Object.assign(tagCfg, patch);
    const calls = mockApi();
    expect(await tagClosedSessionGroup(APP, CHAT, SESSION)).toEqual({ status: 'skipped' });
    expect(calls).toHaveLength(0);
    expect(state.token).not.toHaveBeenCalled();
  });

  it('ignores ordinary groups and stale sessions', async () => {
    const calls = mockApi();
    expect(await tagClosedSessionGroup(APP, 'oc_ordinary', SESSION)).toEqual({ status: 'skipped' });
    expect(await tagClosedSessionGroup(APP, CHAT, 'stale-session')).toEqual({ status: 'skipped' });
    expect(calls).toHaveLength(0);
  });

  it('does not remove when active and closed target are the same group', async () => {
    tagCfg.closedName = 'Active';
    const calls = mockApi();
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('updated');
    expect(calls.some(c => c.path.includes('batch_remove_item'))).toBe(false);
  });

  it.each([
    { code: 99991672, msg: 'unauthorized' },
    { code: 0, data: { failed_items: [{ error_message: 'rejected' }] } },
  ])('preserves the active association when adding fails: %j', async result => {
    const calls = mockApi(call => call.path.endsWith('batch_add_item') ? Response.json(result) : undefined);
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('failed');
    expect(calls.some(c => c.path.includes('batch_remove_item'))).toBe(false);
  });

  it('does not treat a 200 response without an API success code as a successful add', async () => {
    const calls = mockApi(call => call.path.endsWith('batch_add_item') ? new Response('not-json') : undefined);
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('failed');
    expect(calls.some(c => c.path.includes('batch_remove_item'))).toBe(false);
  });

  it('reports removal failure separately from the already-completed close', async () => {
    mockApi(call => call.path.endsWith('batch_remove_item') ? Response.json({ code: 230001, msg: 'denied' }) : undefined);
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('failed');
    expect(getSessionGroup(CHAT)?.lastSessionId).toBe(SESSION);
  });

  it('a deleted active group is already removed', async () => {
    mockApi(call => call.path.endsWith('batch_remove_item') ? Response.json({ code: 230004 }) : undefined);
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('updated');
  });

  it('treats an exact-chat 230005 failed_item on remove as already removed (idempotent retry)', async () => {
    mockApi(call => call.path.endsWith('batch_remove_item')
      ? Response.json({ code: 0, data: { failed_items: [{ error_code: 230005, item: { feed_id: CHAT, feed_type: 'chat' } }] } })
      : undefined);
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('updated');
  });

  it('still fails removal when 230005 names a different item or feed type', async () => {
    mockApi(call => call.path.endsWith('batch_remove_item')
      ? Response.json({ code: 0, data: { failed_items: [{ error_code: 230005, item: { feed_id: 'oc_other', feed_type: 'chat' } }] } })
      : undefined);
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('failed');
  });

  it('missing owner authorization does not mutate any tag', async () => {
    state.token.mockResolvedValue(null);
    const calls = mockApi();
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('failed');
    expect(calls).toHaveLength(0);
  });

  it('legacy groups resolve their source by name under the birth owner token, not a foreign cached ID', async () => {
    registerSessionGroup(CHAT, { ownerOpenId: OWNER, lastSessionId: SESSION });
    writeFileSync(join(tempDir, `feed-group-cache-${APP}.json`), JSON.stringify({ name: 'Active', groupId: 'ofg_foreign' }));
    const calls = mockApi();
    await tagClosedSessionGroup(APP, CHAT, SESSION);
    expect(calls.some(c => c.path.includes('ofg_foreign'))).toBe(false);
    expect(calls.at(-1)?.path).toContain('/ofg_active/batch_remove_item');
  });

  it('lookup errors fail closed rather than creating a duplicate target', async () => {
    const calls = mockApi(call => call.method === 'GET' ? Response.json({ code: 99991672 }) : undefined);
    expect((await tagClosedSessionGroup(APP, CHAT, SESSION)).status).toBe('failed');
    expect(calls.every(c => c.method === 'GET')).toBe(true);
  });

  it('waits for birth tagging and records its actual source before migration', async () => {
    registerSessionGroup(CHAT, { ownerOpenId: OWNER, lastSessionId: SESSION });
    let release!: (response: Response) => void;
    const pendingAdd = new Promise<Response>(resolve => { release = resolve; });
    const calls = mockApi(call => call.path === '/open-apis/im/v1/groups/ofg_active/batch_add_item' ? pendingAdd : undefined);
    const birth = tagSessionGroup(APP, CHAT, OWNER);
    await vi.waitFor(() => expect(calls.some(c => c.path.endsWith('batch_add_item'))).toBe(true));
    const before = calls.length;
    const close = tagClosedSessionGroup(APP, CHAT, SESSION);
    await Promise.resolve();
    expect(calls).toHaveLength(before);
    release(Response.json({ code: 0, data: { failed_items: [] } }));
    await birth;
    expect(getSessionGroup(CHAT)?.feedGroupId).toBe('ofg_active');
    expect((await close).status).toBe('updated');
    expect(calls.at(-1)?.path).toContain('/ofg_active/batch_remove_item');
  });
});

interface TagCall { method: string; url: string; body: any }

function stubTaggerFetch(opts?: {
  listGroups?: Array<{ group_id: string; name: string }>;
  overrides?: (call: TagCall) => Response | undefined;
  reject?: (call: TagCall) => boolean;
}): TagCall[] {
  const calls: TagCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
    const call: TagCall = {
      method: init?.method ?? 'GET',
      url: String(url),
      body: init?.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    if (opts?.reject?.(call)) throw new Error('fetch failed: ECONNRESET');
    const custom = opts?.overrides?.(call);
    if (custom) return custom;
    if (call.method === 'GET') return json({ code: 0, data: { groups: opts?.listGroups ?? [], has_more: false } });
    if (call.url.includes('batch_add_item')) return json({ code: 0, data: { failed_items: [] } });
    if (call.method === 'POST') return json({ code: 0, data: { group_id: 'ofg_created' } });
    return json({ code: 0, data: {} });
  }));
  return calls;
}

const creates = (calls: TagCall[]): string[] => calls
  .filter(c => c.method === 'POST' && c.url.endsWith('/im/v1/groups'))
  .map(c => c.body.feed_group_creator.name);

const addTargets = (calls: TagCall[]): string[] => calls
  .filter(c => c.url.includes('batch_add_item'))
  .map(c => /\/groups\/([^/]+)\/batch_add_item/.exec(c.url)![1]);

const renames = (calls: TagCall[]): TagCall[] => calls.filter(c => c.method === 'PUT');

describe('feed-group tagger default name & auto-rename', () => {
  const APP = 'cli_tagger_test';
  const CHAT = 'oc_new_session_group';
  const OWNER = 'ou_owner';
  const cachePath = () => join(tempDir, `feed-group-cache-${APP}.json`);
  const readCache = () => (existsSync(cachePath()) ? JSON.parse(readFileSync(cachePath(), 'utf-8')) : {});
  const seedCache = (cache: Record<string, unknown>) => writeFileSync(cachePath(), JSON.stringify(cache), 'utf-8');

  beforeEach(() => {
    state.botState.config = { larkAppId: APP, larkAppSecret: 'sec', brand: 'feishu', cliId: 'codex', sessionGroup: {} };
    state.botState.botName = undefined;
  });

  it('用飞书探测名建群（bots.json 的 name 为空也能拿到名字）', async () => {
    state.botState.botName = 'CodeXonAst';
    const calls = stubTaggerFetch();
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual(['CodeXonAst会话']);
    expect(readCache()).toMatchObject({ groupId: 'ofg_created', name: 'CodeXonAst会话', configuredName: 'CodeXonAst会话' });
  });

  it('自定义 displayName 压过飞书探测名', async () => {
    state.botState.botName = 'CodeXonAst';
    state.botState.config.displayName = '小助手';
    const calls = stubTaggerFetch();
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual(['小助手会话']);
  });

  it('配了 sessionGroup.tag.name 就用配置名', async () => {
    state.botState.botName = 'CodeXonAst';
    state.botState.config.sessionGroup = { tag: { name: '  我的工作台 ' } };
    const calls = stubTaggerFetch();
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual(['我的工作台']);
  });

  it('连显示名都没有（探测未回 + 没配 displayName）才用旧默认名', async () => {
    const calls = stubTaggerFetch();
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual(['Botmux群会话']);
  });

  it('en locale 用 "<bot> chats"', async () => {
    state.botState.botName = 'CodeXonAst';
    vi.mocked(localeForBot).mockReturnValue('en');
    const calls = stubTaggerFetch();
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual(['CodeXonAst chats']);
  });

  it('defaultSessionTagName 给 Dashboard placeholder 用的是同一个名字', () => {
    state.botState.botName = 'CodeXonAst';
    expect(defaultSessionTagName(APP)).toBe('CodeXonAst会话');
    state.botState.botName = undefined;
    expect(defaultSessionTagName(APP)).toBe('Botmux群会话');
  });

  it('已有绑定沿用旧版 12 码点自动分组名，不因默认名放宽而 PUT 改名', async () => {
    state.botState.botName = '机'.repeat(20);
    const legacyName = `${'机'.repeat(12)}会话`;
    seedCache({ groupId: 'ofg_legacy', name: legacyName, configuredName: legacyName });
    const calls = stubTaggerFetch();

    await tagSessionGroup(APP, CHAT, OWNER);

    expect(renames(calls)).toHaveLength(0);
    expect(addTargets(calls)).toEqual(['ofg_legacy']);
    expect(readCache()).toMatchObject({ name: legacyName, configuredName: legacyName });
  });

  it('显示名暂缺（探测未回填）时已有旧分组沿用缓存目标名，不退化成通用名 PUT', async () => {
    // 升级后的极早期窗口：botName 尚未探测到、也没有 displayName。
    // 此时不能把健康的旧 12 码点绑定改名为通用名「Botmux群会话」。
    state.botState.botName = undefined;
    const legacyName = `${'机'.repeat(12)}会话`;
    seedCache({ groupId: 'ofg_legacy_noname', name: legacyName, configuredName: legacyName });
    const calls = stubTaggerFetch();

    await tagSessionGroup(APP, CHAT, OWNER);

    expect(renames(calls)).toHaveLength(0);
    expect(readCache()).toMatchObject({ name: legacyName, configuredName: legacyName });
  });

  it('旧版冲突退避分组保留实际名与 configuredName，不多发 rename', async () => {
    state.botState.botName = '机'.repeat(20);
    const legacyName = `${'机'.repeat(12)}会话`;
    const actualName = `${legacyName}·${APP.slice(-4)}`;
    seedCache({ groupId: 'ofg_legacy_fallback', name: actualName, configuredName: legacyName });
    const calls = stubTaggerFetch();

    await tagSessionGroup(APP, CHAT, OWNER);

    expect(renames(calls)).toHaveLength(0);
    expect(readCache()).toMatchObject({ name: actualName, configuredName: legacyName });
  });

  it('旧缓存实际名已是放宽后的默认名时只对齐 configuredName，不回改旧名', async () => {
    state.botState.botName = '机'.repeat(20);
    const legacyName = `${'机'.repeat(12)}会话`;
    const currentName = `${'机'.repeat(20)}会话`;
    expect(defaultSessionTagName(APP)).toBe(currentName);
    seedCache({ groupId: 'ofg_already_current', name: currentName, configuredName: legacyName });
    const calls = stubTaggerFetch();

    await tagSessionGroup(APP, CHAT, OWNER);

    expect(renames(calls)).toHaveLength(0);
    expect(readCache()).toMatchObject({ name: currentName, configuredName: currentName });
  });

  it('老缓存里的「Botmux群会话」在下次打标时被改名成「<bot 名>会话」且只改一次', async () => {
    state.botState.botName = 'CodeXonAst';
    seedCache({ groupId: 'ofg_old', name: 'Botmux群会话', configuredName: 'Botmux群会话' });
    const calls = stubTaggerFetch();
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(renames(calls)).toHaveLength(1);
    expect(renames(calls)[0].url).toContain('/im/v1/groups/ofg_old');
    expect(renames(calls)[0].body.feed_group_updater).toMatchObject({ name: 'CodeXonAst会话', update_fields: [1] });
    expect(readCache()).toMatchObject({ name: 'CodeXonAst会话', configuredName: 'CodeXonAst会话' });

    const second = stubTaggerFetch();
    await tagSessionGroup(APP, 'oc_another', OWNER);
    expect(renames(second)).toHaveLength(0);
  });

  it('分组实际名已等于新默认名时不发同名 rename，只对齐 configuredName', async () => {
    state.botState.botName = 'CodeXonAst';
    seedCache({ groupId: 'ofg_fb', name: 'CodeXonAst会话', configuredName: 'Botmux群会话' });
    const calls = stubTaggerFetch();
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(renames(calls)).toHaveLength(0);
    expect(readCache()).toMatchObject({ name: 'CodeXonAst会话', configuredName: 'CodeXonAst会话' });
    expect(calls.some(c => c.url.includes('/groups/ofg_fb/batch_add_item'))).toBe(true);
  });

  it('改名失败时保留旧 configuredName，下次还会重试', async () => {
    state.botState.botName = 'CodeXonAst';
    seedCache({ groupId: 'ofg_old', name: 'Botmux群会话', configuredName: 'Botmux群会话' });
    stubTaggerFetch({ overrides: call => call.method === 'PUT' ? json({ code: 230001, msg: 'param is invalid' }) : undefined });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(readCache()).toMatchObject({ name: 'Botmux群会话', configuredName: 'Botmux群会话' });
  });

  it('配置名被别的应用占用 → 退避到「<bot 名>会话」', async () => {
    state.botState.botName = 'CodeXonAst';
    state.botState.config.sessionGroup = { tag: { name: '共享名' } };
    const calls = stubTaggerFetch({
      overrides: call => call.method === 'POST' && call.body?.feed_group_creator?.name === '共享名'
        ? json({ code: 230001, msg: 'param is invalid', error: { message: 'name already exists' } })
        : undefined,
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual(['共享名', 'CodeXonAst会话']);
    expect(readCache()).toMatchObject({ name: 'CodeXonAst会话', configuredName: '共享名' });
  });

  it('默认名（已含 bot 名）也被占用 → 再退一档带 app 尾号，而不是放弃建群', async () => {
    state.botState.botName = 'CodeXonAst';
    const calls = stubTaggerFetch({
      overrides: call => call.method === 'POST' && call.body?.feed_group_creator?.name === 'CodeXonAst会话'
        ? json({ code: 230001, msg: 'param is invalid', error: { message: 'name already exists' } })
        : undefined,
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual(['CodeXonAst会话', `CodeXonAst会话·${APP.slice(-4)}`]);
    expect(readCache()).toMatchObject({ name: `CodeXonAst会话·${APP.slice(-4)}` });
  });

  it('长 bot 名的第二档冲突退避也为 app 尾号预留 60 码点预算', async () => {
    state.botState.botName = '🤖'.repeat(70);
    const defaultName = `${'🤖'.repeat(58)}会话`;
    const fallbackName = `${'🤖'.repeat(53)}会话·${APP.slice(-4)}`;
    const calls = stubTaggerFetch({
      overrides: call => call.method === 'POST' && call.body?.feed_group_creator?.name === defaultName
        ? json({ code: 230001, msg: 'param is invalid', error: { message: 'name already exists' } })
        : undefined,
    });

    await tagSessionGroup(APP, CHAT, OWNER);

    expect(creates(calls)).toEqual([defaultName, fallbackName]);
    expect(Array.from(fallbackName)).toHaveLength(60);
    expect(readCache()).toMatchObject({ name: fallbackName, configuredName: defaultName });
  });

  it('chat-tag 模式用「<bot 名>会话」建租户群标签', async () => {
    state.botState.botName = 'CodeXonAst';
    state.botState.config.sessionGroup = { tag: { mode: 'chat-tag' } };
    state.tenantRequest.mockImplementation(async (req: any) =>
      req.url === '/open-apis/im/v2/tags' ? { code: 0, data: { id: 'tag_1' } } : { code: 0, data: {} });
    await tagSessionGroup(APP, CHAT, OWNER);
    const create = state.tenantRequest.mock.calls.find(([req]: any[]) => req.url === '/open-apis/im/v2/tags')![0];
    expect(create.data.create_tag).toMatchObject({ tag_type: 'tenant', name: 'CodeXonAst会话' });
    expect(readCache()).toMatchObject({ chatTagId: 'tag_1', chatTagName: 'CodeXonAst会话' });
  });

  it('已有 chat-tag 沿用旧版 12 码点自动名，不因默认名放宽而 PATCH', async () => {
    state.botState.botName = '🤖'.repeat(20);
    const legacyName = `${'🤖'.repeat(12)}会话`;
    state.botState.config.sessionGroup = { tag: { mode: 'chat-tag' } };
    seedCache({ chatTagId: 'tag_legacy', chatTagName: legacyName });
    state.tenantRequest.mockResolvedValue({ code: 0, data: {} });

    await tagSessionGroup(APP, CHAT, OWNER);

    expect(state.tenantRequest.mock.calls.filter(([req]: any[]) => req.method === 'PATCH')).toHaveLength(0);
    expect(state.tenantRequest.mock.calls.filter(([req]: any[]) => req.url === '/open-apis/im/v2/tags')).toHaveLength(0);
    expect(state.tenantRequest.mock.calls.some(([req]: any[]) => req.url === '/open-apis/im/v2/biz_entity_tag_relation')).toBe(true);
    expect(readCache()).toMatchObject({ chatTagId: 'tag_legacy', chatTagName: legacyName });
  });

  it('chat-tag 显示名暂缺时已有旧标签沿用缓存名，不 PATCH 成通用名', async () => {
    state.botState.botName = undefined;
    state.botState.config.sessionGroup = { tag: { mode: 'chat-tag' } };
    const legacyName = `${'🤖'.repeat(12)}会话`;
    seedCache({ chatTagId: 'tag_legacy_noname', chatTagName: legacyName });
    state.tenantRequest.mockResolvedValue({ code: 0, data: {} });

    await tagSessionGroup(APP, CHAT, OWNER);

    expect(state.tenantRequest.mock.calls.filter(([req]: any[]) => req.method === 'PATCH')).toHaveLength(0);
    expect(readCache()).toMatchObject({ chatTagId: 'tag_legacy_noname', chatTagName: legacyName });
  });

  it('chat-tag 模式老标签名「Botmux群会话」在下次打标时被 PATCH 成新默认名，且只改一次', async () => {
    state.botState.botName = 'CodeXonAst';
    state.botState.config.sessionGroup = { tag: { mode: 'chat-tag' } };
    seedCache({ chatTagId: 'tag_old', chatTagName: 'Botmux群会话' });
    state.tenantRequest.mockResolvedValue({ code: 0, data: {} });
    await tagSessionGroup(APP, CHAT, OWNER);
    const patch = state.tenantRequest.mock.calls.find(([req]: any[]) => req.method === 'PATCH')![0];
    expect(patch.url).toContain('/im/v2/tags/tag_old');
    expect(patch.data.patch_tag).toMatchObject({ name: 'CodeXonAst会话' });
    expect(readCache()).toMatchObject({ chatTagName: 'CodeXonAst会话' });

    state.tenantRequest.mockClear();
    await tagSessionGroup(APP, 'oc_another', OWNER);
    expect(state.tenantRequest.mock.calls.filter(([req]: any[]) => req.method === 'PATCH')).toHaveLength(0);
  });
});

describe('feed-group & chat-tag self-heal', () => {
  const APP = 'cli_heal_test';
  const CHAT = 'oc_new_session_group';
  const OWNER = 'ou_owner';
  const DEAD = 'ofg_dead';
  const NAME = 'Zed会话';
  const GONE = { code: 230004, msg: 'group_id Not Exists' };
  const TAG_GONE = { code: 232010, msg: 'tag not exists' };

  const cachePath = () => join(tempDir, `feed-group-cache-${APP}.json`);
  const readCache = () => (existsSync(cachePath()) ? JSON.parse(readFileSync(cachePath(), 'utf-8')) : {});
  const seedCache = (cache: Record<string, unknown>) => writeFileSync(cachePath(), JSON.stringify(cache), 'utf-8');
  const infoLogs = (): string[] => vi.mocked(logger.info).mock.calls.map(([m]) => String(m));
  type TenantCall = { method: string; url: string; data: any };
  const tenantCalls = (): TenantCall[] => state.tenantRequest.mock.calls.map(([req]: any[]) => req);
  const tagCreates = (): TenantCall[] => tenantCalls().filter(r => r.url === '/open-apis/im/v2/tags' && r.method === 'POST');
  const tagPatches = (): TenantCall[] => tenantCalls().filter(r => r.method === 'PATCH');
  const binds = (): string[] => tenantCalls()
    .filter(r => r.url === '/open-apis/im/v2/biz_entity_tag_relation')
    .map(r => r.data.tag_ids[0]);
  const useChatTagMode = () => { state.botState.config.sessionGroup = { tag: { mode: 'chat-tag' } }; };

  beforeEach(() => {
    state.botState.config = { larkAppId: APP, larkAppSecret: 'sec', brand: 'feishu', cliId: 'codex', sessionGroup: {} };
    state.botState.botName = 'Zed';
  });

  it('① 230004 → 丢缓存 → 按名反查到旧同名分组 → 复用并重试打标成功', async () => {
    seedCache({ groupId: DEAD, name: NAME, configuredName: NAME });
    const calls = stubTaggerFetch({
      listGroups: [{ group_id: 'ofg_live', name: NAME }],
      overrides: call => call.url.includes(`/groups/${DEAD}/batch_add_item`) ? json(GONE) : undefined,
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(addTargets(calls)).toEqual([DEAD, 'ofg_live']);
    expect(creates(calls)).toEqual([]);
    expect(readCache()).toMatchObject({ groupId: 'ofg_live', name: NAME, configuredName: NAME });
    expect(infoLogs().some(m => m.includes('no longer exists') && m.includes(DEAD))).toBe(true);
    expect(infoLogs().some(m => m.includes('rebuilt/reused') && m.includes('ofg_live'))).toBe(true);
  });

  it('② 230004 → 反查无同名分组 → 新建 → 重试打标成功', async () => {
    seedCache({ groupId: DEAD, name: NAME, configuredName: NAME });
    const calls = stubTaggerFetch({
      overrides: call => call.url.includes(`/groups/${DEAD}/batch_add_item`) ? json(GONE) : undefined,
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual([NAME]);
    expect(addTargets(calls)).toEqual([DEAD, 'ofg_created']);
    expect(readCache()).toMatchObject({ groupId: 'ofg_created', name: NAME, configuredName: NAME });
  });

  it('自愈后缓存 configuredName 正确 → 下一次打标不再发多余 rename、也不再重建', async () => {
    seedCache({ groupId: DEAD, name: NAME, configuredName: NAME });
    stubTaggerFetch({
      listGroups: [{ group_id: 'ofg_live', name: NAME }],
      overrides: call => call.url.includes(`/groups/${DEAD}/batch_add_item`) ? json(GONE) : undefined,
    });
    await tagSessionGroup(APP, CHAT, OWNER);

    const second = stubTaggerFetch({ listGroups: [{ group_id: 'ofg_live', name: NAME }] });
    await tagSessionGroup(APP, 'oc_another', OWNER);
    expect(renames(second)).toHaveLength(0);
    expect(creates(second)).toEqual([]);
    expect(addTargets(second)).toEqual(['ofg_live']);
  });

  it('③ rename 230004 → 丢缓存重建 → 本次打标继续；之后不再发多余 rename', async () => {
    seedCache({ groupId: DEAD, name: 'Botmux群会话', configuredName: 'Botmux群会话' });
    const calls = stubTaggerFetch({ overrides: call => call.method === 'PUT' ? json(GONE) : undefined });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(renames(calls)).toHaveLength(1);
    expect(creates(calls)).toEqual([NAME]);
    expect(addTargets(calls)).toEqual(['ofg_created']);
    expect(readCache()).toMatchObject({ groupId: 'ofg_created', name: NAME, configuredName: NAME });

    const second = stubTaggerFetch();
    await tagSessionGroup(APP, 'oc_another', OWNER);
    expect(renames(second)).toHaveLength(0);
    expect(creates(second)).toEqual([]);
  });

  it('rename 是普通失败（230001 撞名）时不自愈：保留旧分组，下次还会重试改名', async () => {
    seedCache({ groupId: 'ofg_old', name: 'Botmux群会话', configuredName: 'Botmux群会话' });
    const calls = stubTaggerFetch({
      overrides: call => call.method === 'PUT'
        ? json({ code: 230001, msg: 'param is invalid', error: { message: 'name already exists' } })
        : undefined,
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual([]);
    expect(addTargets(calls)).toEqual(['ofg_old']);
    expect(readCache()).toMatchObject({ groupId: 'ofg_old', name: 'Botmux群会话', configuredName: 'Botmux群会话' });
  });

  async function expectNoHeal(failure: () => { response?: Response; reject?: boolean }): Promise<TagCall[]> {
    seedCache({ groupId: DEAD, name: NAME, configuredName: NAME });
    const isTarget = (call: TagCall) => call.url.includes(`/groups/${DEAD}/batch_add_item`);
    const calls = stubTaggerFetch({
      reject: call => isTarget(call) && failure().reject === true,
      overrides: call => isTarget(call) ? failure().response : undefined,
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(addTargets(calls)).toEqual([DEAD]);
    expect(calls.filter(c => c.method === 'GET')).toHaveLength(0);
    expect(creates(calls)).toEqual([]);
    expect(readCache()).toMatchObject({ groupId: DEAD, name: NAME, configuredName: NAME });
    return calls;
  }

  it('④a 网络错误（fetch reject，连 code 都没有）→ 不清缓存', async () => { await expectNoHeal(() => ({ reject: true })); });
  it('④b 限流 / 服务端错误码 → 不清缓存', async () => { await expectNoHeal(() => ({ response: json({ code: 11232, msg: 'rate limit exceeded' }) })); });
  it('④c 鉴权失败（缺 scope）→ 不清缓存', async () => {
    await expectNoHeal(() => ({ response: json({ code: 99991672, msg: 'Access denied', error: { message: 'no permission [im:feed_group_v1:write]' } }) }));
  });
  it('④d HTTP 404「Not Found」（路由/网关问题，不是分组没了）→ 不清缓存', async () => {
    await expectNoHeal(() => ({ response: new Response('not found', { status: 404, statusText: 'Not Found' }) }));
  });
  it('④e 230001 + "already exists"（撞名，不是不存在）→ 不清缓存', async () => {
    await expectNoHeal(() => ({ response: json({ code: 230001, msg: 'param is invalid', error: { message: 'name already exists' } }) }));
  });

  it('230001 且 error.message 明确说不存在时才算「已删」（文案兜底档确实生效）', async () => {
    seedCache({ groupId: DEAD, name: NAME, configuredName: NAME });
    const calls = stubTaggerFetch({
      overrides: call => call.url.includes(`/groups/${DEAD}/batch_add_item`)
        ? json({ code: 230001, msg: 'param is invalid', error: { message: 'group_id does not exist' } })
        : undefined,
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(addTargets(calls)).toEqual([DEAD, 'ofg_created']);
    expect(readCache()).toMatchObject({ groupId: 'ofg_created' });
  });

  it('⑤ 重建后仍 230004 → 只重试一次就失败，不无限循环', async () => {
    seedCache({ groupId: DEAD, name: NAME, configuredName: NAME });
    const calls = stubTaggerFetch({ overrides: call => call.url.includes('batch_add_item') ? json(GONE) : undefined });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(addTargets(calls)).toEqual([DEAD, 'ofg_created']);
    expect(creates(calls)).toEqual([NAME]);
    expect(vi.mocked(logger.warn).mock.calls.some(([m]) => String(m).includes('feed group add'))).toBe(true);
  });

  it('rename 已经用掉自愈额度后，打标再撞 230004 不再重试', async () => {
    seedCache({ groupId: DEAD, name: 'Botmux群会话', configuredName: 'Botmux群会话' });
    const calls = stubTaggerFetch({ overrides: call => (call.method === 'PUT' || call.url.includes('batch_add_item')) ? json(GONE) : undefined });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual([NAME]);
    expect(addTargets(calls)).toEqual(['ofg_created']);
  });

  it('创建报 230001 already exists 而分组确实在 → 复用它，不建退避名分组', async () => {
    let listed = 0;
    const calls = stubTaggerFetch({
      overrides: call => {
        if (call.method === 'GET') {
          listed += 1;
          return json({ code: 0, data: { groups: listed === 1 ? [] : [{ group_id: 'ofg_raced', name: NAME }], has_more: false } });
        }
        return call.method === 'POST' && call.body?.feed_group_creator?.name === NAME
          ? json({ code: 230001, msg: 'param is invalid', error: { message: 'name already exists' } })
          : undefined;
      },
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual([NAME]);
    expect(addTargets(calls)).toEqual(['ofg_raced']);
    expect(readCache()).toMatchObject({ groupId: 'ofg_raced', name: NAME, configuredName: NAME });
  });

  it('反查两次都看不到（真被别的应用占着）→ 照旧走退避候选名', async () => {
    const calls = stubTaggerFetch({
      overrides: call => call.method === 'POST' && call.body?.feed_group_creator?.name === NAME
        ? json({ code: 230001, msg: 'param is invalid', error: { message: 'name already exists' } })
        : undefined,
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(creates(calls)).toEqual([NAME, `${NAME}·${APP.slice(-4)}`]);
  });

  it('⑥ chat-tag bind 撞「标签不存在」→ 丢缓存 → 重建/复用同名标签 → 重试 bind 成功', async () => {
    useChatTagMode();
    seedCache({ chatTagId: 'tag_dead', chatTagName: NAME });
    state.tenantRequest.mockImplementation(async (req: any) => {
      if (req.url === '/open-apis/im/v2/tags') return { code: 0, data: { id: 'tag_new' } };
      if (req.data?.tag_ids?.[0] === 'tag_dead') return { code: TAG_GONE.code, msg: TAG_GONE.msg };
      return { code: 0, data: {} };
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(binds()).toEqual(['tag_dead', 'tag_new']);
    expect(tagCreates()).toHaveLength(1);
    expect(readCache()).toMatchObject({ chatTagId: 'tag_new', chatTagName: NAME });
    expect(infoLogs().some(m => m.includes('rebuilt/reused') && m.includes('tag_new'))).toBe(true);
  });

  it('⑥ chat-tag SDK 抛错（err.response.data 里带 230004）也能判出「标签不存在」', async () => {
    useChatTagMode();
    seedCache({ chatTagId: 'tag_dead', chatTagName: NAME });
    state.tenantRequest.mockImplementation(async (req: any) => {
      if (req.url === '/open-apis/im/v2/tags') return { code: 0, data: { id: 'tag_new' } };
      if (req.data?.tag_ids?.[0] === 'tag_dead') {
        throw Object.assign(new Error('req failed'), { response: { data: { code: 230004, msg: 'tag_id Not Exists' } } });
      }
      return { code: 0, data: {} };
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(binds()).toEqual(['tag_dead', 'tag_new']);
    expect(readCache()).toMatchObject({ chatTagId: 'tag_new' });
  });

  it('⑥ chat-tag 标签重建时同名标签还在 → 用飞书回的 duplicate_id 复用，不产生新标签', async () => {
    useChatTagMode();
    seedCache({ chatTagId: 'tag_dead', chatTagName: NAME });
    state.tenantRequest.mockImplementation(async (req: any) => {
      if (req.url === '/open-apis/im/v2/tags') return { code: 0, data: { create_tag_fail_reason: { duplicate_id: 'tag_existing' } } };
      if (req.data?.tag_ids?.[0] === 'tag_dead') return { code: TAG_GONE.code, msg: TAG_GONE.msg };
      return { code: 0, data: {} };
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(binds()).toEqual(['tag_dead', 'tag_existing']);
    expect(readCache()).toMatchObject({ chatTagId: 'tag_existing', chatTagName: NAME });
  });

  it('⑥ chat-tag PATCH 改名撞「标签不存在」→ 重建后继续打标，且之后不再发多余 PATCH', async () => {
    useChatTagMode();
    seedCache({ chatTagId: 'tag_dead', chatTagName: 'Botmux群会话' });
    state.tenantRequest.mockImplementation(async (req: any) => {
      if (req.method === 'PATCH') return { code: TAG_GONE.code, msg: TAG_GONE.msg };
      if (req.url === '/open-apis/im/v2/tags') return { code: 0, data: { id: 'tag_new' } };
      return { code: 0, data: {} };
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(tagPatches()).toHaveLength(1);
    expect(binds()).toEqual(['tag_new']);
    expect(readCache()).toMatchObject({ chatTagId: 'tag_new', chatTagName: NAME });

    state.tenantRequest.mockClear();
    await tagSessionGroup(APP, 'oc_another', OWNER);
    expect(tagPatches()).toHaveLength(0);
    expect(tagCreates()).toHaveLength(0);
  });

  it('⑥负向 缺 scope（99991672）→ 不清缓存不自愈', async () => {
    useChatTagMode();
    seedCache({ chatTagId: 'tag_dead', chatTagName: NAME });
    state.tenantRequest.mockImplementation(async (req: any) => {
      if (req.url === '/open-apis/im/v2/biz_entity_tag_relation') {
        throw Object.assign(new Error('req failed'), {
          response: { data: { code: 99991672, msg: 'Access denied', error: { message: 'no permission [im:tag:write]' } } },
        });
      }
      return { code: 0, data: {} };
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(binds()).toEqual(['tag_dead']);
    expect(tagCreates()).toHaveLength(0);
    expect(readCache()).toMatchObject({ chatTagId: 'tag_dead', chatTagName: NAME });
  });

  it('⑥负向 网络异常（没有 code）→ 不清缓存不自愈', async () => {
    useChatTagMode();
    seedCache({ chatTagId: 'tag_dead', chatTagName: NAME });
    state.tenantRequest.mockImplementation(async (req: any) => {
      if (req.url === '/open-apis/im/v2/biz_entity_tag_relation') throw new Error('socket hang up');
      return { code: 0, data: {} };
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(binds()).toEqual(['tag_dead']);
    expect(readCache()).toMatchObject({ chatTagId: 'tag_dead', chatTagName: NAME });
  });

  it('⑥负向 只说「参数非法」、没点名标签 → 不清缓存（判错必须精确）', async () => {
    useChatTagMode();
    seedCache({ chatTagId: 'tag_dead', chatTagName: NAME });
    state.tenantRequest.mockImplementation(async (req: any) => {
      if (req.url === '/open-apis/im/v2/biz_entity_tag_relation') return { code: 230001, msg: 'param is invalid' };
      return { code: 0, data: {} };
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(binds()).toEqual(['tag_dead']);
    expect(readCache()).toMatchObject({ chatTagId: 'tag_dead' });
  });

  it('⑤ chat-tag 自愈一次后仍报不存在 → 只重试一次即失败', async () => {
    useChatTagMode();
    seedCache({ chatTagId: 'tag_dead', chatTagName: NAME });
    state.tenantRequest.mockImplementation(async (req: any) => {
      if (req.url === '/open-apis/im/v2/tags') return { code: 0, data: { id: 'tag_new' } };
      if (req.url === '/open-apis/im/v2/biz_entity_tag_relation') return { code: TAG_GONE.code, msg: TAG_GONE.msg };
      return { code: 0, data: {} };
    });
    await tagSessionGroup(APP, CHAT, OWNER);
    expect(binds()).toEqual(['tag_dead', 'tag_new']);
    expect(tagCreates()).toHaveLength(1);
  });
});
