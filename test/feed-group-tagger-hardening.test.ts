/**
 * Behavioral hardening tests for feed-group-tagger:
 *  - multi-user per-owner feed-group cache and 24h OAuth nudge throttle isolation
 *  - malformed cache recovery, appId path-traversal rejection, and atomic no-lost-update writes
 *  - single-flight group creation/rename and bidirectional birth/close serialization
 *  - post-delivery OAuth nudge throttling and concurrent nudge deduplication
 *  - OAuth recovery queue head-of-line poison-pill protection
 *  - close-path auth-failure re-nudge/continuation and non-throwing tenantApi error parsing
 *  - API input trimming, base-host trailing-slash normalization, and duplicate page_token guard
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { partialOriginalModule } from './helpers/partial-original-module.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UserAuthorizationRequest } from '../src/utils/user-token.js';

const APP = 'cli_feed_hardening';
const OWNER_A = 'ou_owner_alpha';
const OWNER_B = 'ou_owner_beta';
const FEED_SCOPES = ['im:feed_group_v1:write', 'im:feed_group_v1:read'];

const state = {
  botState: {} as any,
  ownerToken: vi.fn(async (_appId: string, _secret: string, _brand: string, _openId: string): Promise<string | null> => 'tok_default'),
  userToken: vi.fn(async (_appId: string, _secret: string, _brand: string, _openId: string): Promise<string | null> => 'tok_user'),
  tenantRequest: vi.fn(),
  sync: vi.fn(),
  generate: vi.fn(),
  track: vi.fn(),
  authorizations: [] as UserAuthorizationRequest[],
  overrideOpenApiHost: undefined as string | undefined,
};

vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../src/utils/user-token.js', function () {
  type UserToken = typeof import('../src/utils/user-token.js');
  return partialOriginalModule(arguments[0], () => require('../src/utils/user-token.js') as UserToken, {
    resolveOwnerUserToken: (...args: any[]) => state.ownerToken(...args),
    resolveUserToken: (...args: any[]) => state.userToken(...args),
    generateAuthUrl: (...args: any[]) => state.generate(...args),
    trackAuthorizationCodeRequest: (input: any) => state.track(input),
    FEED_GROUP_OAUTH_SCOPES: ['im:feed_group_v1:write', 'im:feed_group_v1:read'],
  });
});

vi.mock('../src/im/lark/hosted/hosted-oauth-client.js', function () {
  type HostedOAuth = typeof import('../src/im/lark/hosted/hosted-oauth-client.js');
  return partialOriginalModule(arguments[0], () => require('../src/im/lark/hosted/hosted-oauth-client.js') as HostedOAuth, {
    syncHostedOAuthTransport: (...args: any[]) => state.sync(...args),
  });
});

vi.mock('../src/im/lark/client.js', function () {
  type LarkClient = typeof import('../src/im/lark/client.js');
  return partialOriginalModule(arguments[0], () => require('../src/im/lark/client.js') as LarkClient, {
    sendUserMessage: vi.fn(async () => 'om_hardening_card'),
    updateMessage: vi.fn(async () => undefined),
    sendEphemeralCard: vi.fn(async () => 'om_ephemeral'),
    deleteEphemeralCard: vi.fn(async () => true),
  });
});

vi.mock('../src/im/lark/lark-runtime-hosts.js', function () {
  type RuntimeHosts = typeof import('../src/im/lark/lark-runtime-hosts.js');
  return partialOriginalModule(arguments[0], () => require('../src/im/lark/lark-runtime-hosts.js') as RuntimeHosts, {
    larkHosts: (brand?: 'feishu' | 'lark', openApiBaseUrl?: string) => ({
      openApi: state.overrideOpenApiHost
        ?? (openApiBaseUrl || (brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn')),
      console: brand === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn',
      accounts: brand === 'lark' ? 'https://accounts.larksuite.com' : 'https://accounts.feishu.cn',
    }),
  });
});

vi.mock('../src/bot-registry.js', function () {
  type BotRegistry = typeof import('../src/bot-registry.js');
  return partialOriginalModule(arguments[0], () => require('../src/bot-registry.js') as BotRegistry, {
    getBot: vi.fn(() => state.botState),
    getBotClient: vi.fn(() => ({ request: (...args: any[]) => state.tenantRequest(...args) })),
    getOwnerOpenId: vi.fn(() => OWNER_A),
    effectiveBotDisplayName: (s: any) => s.config?.displayName || s.botName || s.config?.larkAppId || 'Bot',
  });
});

vi.mock('../src/i18n/index.js', function () {
  type I18n = typeof import('../src/i18n/index.js');
  return partialOriginalModule(arguments[0], () => require('../src/i18n/index.js') as I18n, {
    localeForBot: vi.fn(() => 'zh' as const),
    t: (key: string, params?: Record<string, string>) =>
      params?.url ? `${key} ${params.url}` : `${key}:${JSON.stringify(params ?? {})}`,
  });
});

import {
  addCreatedChatToFeedGroup,
  maybeNudgeScope,
  tagClosedSessionGroup,
  tagSessionGroup,
} from '../src/services/feed-group-tagger.js';
import '../src/im/lark/event-dispatcher.js';
import {
  initSessionGroups,
  registerSessionGroup,
  setSessionGroupFeedGroup,
} from '../src/services/session-groups-store.js';
import {
  listPendingFeedGroupContinuations,
  registerPendingFeedGroupContinuation,
} from '../src/services/feed-group-pending.js';
import {
  __testOnly_resetUserAuthorizationCards,
} from '../src/core/user-authorization-card.js';
import { sendUserMessage } from '../src/im/lark/client.js';

let tempDir: string;

function cacheFile(appId = APP): string {
  return join(tempDir, `feed-group-cache-${appId}.json`);
}

function readCacheJson(appId = APP): any {
  const fp = cacheFile(appId);
  return existsSync(fp) ? JSON.parse(readFileSync(fp, 'utf8')) : {};
}

function jsonResp(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flushMicrotasks(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'botmux-feed-tagger-hardening-'));
  vi.stubEnv('SESSION_DATA_DIR', tempDir);
  initSessionGroups(APP);
  vi.clearAllMocks();
  state.authorizations = [];
  state.overrideOpenApiHost = undefined;
  state.ownerToken.mockReset().mockImplementation(async (_app, _sec, _brand, openId) => `tok_${openId}`);
  state.userToken.mockReset().mockImplementation(async (_app, _sec, _brand, openId) => `tok_${openId}`);
  state.tenantRequest.mockReset();
  state.botState = {
    config: {
      larkAppId: APP,
      larkAppSecret: 'test-secret',
      brand: 'feishu',
      allowedUsers: [OWNER_A, OWNER_B],
      sessionGroup: { tag: { mode: 'feed-group', name: 'Workspace', closedName: 'Archived' } },
    },
    botName: 'HardeningBot',
    resolvedAllowedUsers: [OWNER_A, OWNER_B],
    resolvedBlockedUsers: [],
  };
  let gen = 0;
  state.generate.mockImplementation(() => {
    gen += 1;
    const oauthState = gen.toString(16).padStart(64, '0');
    return { authUrl: `https://accounts.example/authorize?state=${oauthState}`, state: oauthState };
  });
  state.track.mockImplementation((input: any) => {
    const existing = state.authorizations.find(a => a.state === input.state);
    if (existing) return existing;
    const auth: UserAuthorizationRequest = {
      authUrl: input.authUrl,
      state: input.state,
      expiresIn: 300,
      scopes: FEED_SCOPES,
      flow: 'authorization_code',
      poll: vi.fn(async () => ({ status: 'pending' as const })),
    };
    state.authorizations.push(auth);
    return auth;
  });
  vi.mocked(sendUserMessage).mockReset().mockResolvedValue('om_hardening_card');
});

afterEach(() => {
  __testOnly_resetUserAuthorizationCards();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('1. multi-user per-owner cache & throttle isolation', () => {
  it('isolates feed-group IDs between owners sharing one bot without 230004 thrashing', async () => {
    const calls: Array<{ auth: string | null; method: string; path: string }> = [];
    const groupsByToken: Record<string, Array<{ group_id: string; name: string }>> = {
      [`Bearer tok_${OWNER_A}`]: [],
      [`Bearer tok_${OWNER_B}`]: [],
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const auth = new Headers(init?.headers).get('authorization');
      calls.push({ auth, method, path: url.pathname });
      const userGroups = groupsByToken[auth ?? ''] ?? [];
      if (method === 'GET' && url.pathname === '/open-apis/im/v1/groups') {
        return jsonResp({ code: 0, data: { groups: userGroups, has_more: false } });
      }
      if (method === 'POST' && url.pathname === '/open-apis/im/v1/groups') {
        const gid = auth === `Bearer tok_${OWNER_A}` ? 'ofg_alpha' : 'ofg_beta';
        const body = JSON.parse(String(init?.body));
        userGroups.push({ group_id: gid, name: body.feed_group_creator.name });
        return jsonResp({ code: 0, data: { group_id: gid } });
      }
      if (url.pathname.endsWith('/batch_add_item')) {
        const gid = /\/groups\/([^/]+)\/batch_add_item/.exec(url.pathname)?.[1];
        if (!userGroups.some(g => g.group_id === gid)) {
          return jsonResp({ code: 230004, msg: 'group_id Not Exists' });
        }
        return jsonResp({ code: 0, data: { failed_items: [] } });
      }
      return jsonResp({ code: 0, data: {} });
    }));

    expect(await tagSessionGroup(APP, 'oc_a1', OWNER_A)).toBe(true);
    expect(await tagSessionGroup(APP, 'oc_b1', OWNER_B)).toBe(true);
    expect(await tagSessionGroup(APP, 'oc_a2', OWNER_A)).toBe(true);
    expect(await tagSessionGroup(APP, 'oc_b2', OWNER_B)).toBe(true);

    // Owner B must never attempt to add into owner A's group (and vice versa).
    const crossOwnerAdds = calls.filter(c =>
      (c.auth === `Bearer tok_${OWNER_B}` && c.path.includes('ofg_alpha'))
      || (c.auth === `Bearer tok_${OWNER_A}` && c.path.includes('ofg_beta')),
    );
    expect(crossOwnerAdds).toEqual([]);
    // Only one group creation per owner across four tag operations.
    expect(calls.filter(c => c.method === 'POST' && c.path === '/open-apis/im/v1/groups')).toHaveLength(2);
    const cache = readCacheJson();
    expect(cache.owners[OWNER_A].groupId).toBe('ofg_alpha');
    expect(cache.owners[OWNER_B].groupId).toBe('ofg_beta');
  });

  it('isolates 24h OAuth nudge throttling per owner so owner A does not DoS owner B', async () => {
    state.ownerToken.mockResolvedValue(null);

    expect(await tagSessionGroup(APP, 'oc_a_unauth', OWNER_A)).toBe(false);
    await flushMicrotasks();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendUserMessage).mock.calls[0]?.[1]).toBe(OWNER_A);

    // Second call for owner A is throttled.
    expect(await tagSessionGroup(APP, 'oc_a_unauth_2', OWNER_A)).toBe(false);
    await flushMicrotasks();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    // Owner B must still receive their own authorization card immediately.
    expect(await tagSessionGroup(APP, 'oc_b_unauth', OWNER_B)).toBe(false);
    await flushMicrotasks();
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sendUserMessage).mock.calls[1]?.[1]).toBe(OWNER_B);
  });

  it('does not leak owner A cached fallback activeName when owner B closes a legacy group', async () => {
    // Owner A has a conflict-fallback cached name in app cache.
    writeFileSync(cacheFile(), JSON.stringify({
      groupId: 'ofg_alpha_fb',
      name: 'AlphaFallbackName',
      configuredName: 'Workspace',
      groupOwnerOpenId: OWNER_A,
      owners: {
        [OWNER_A]: { groupId: 'ofg_alpha_fb', name: 'AlphaFallbackName', configuredName: 'Workspace' },
      },
    }), 'utf8');

    // Owner B closes a legacy chat (without feedGroupId snapshot).
    registerSessionGroup('oc_b_legacy', { ownerOpenId: OWNER_B, lastSessionId: 'sess_b' });
    const removedFrom: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        return jsonResp({
          code: 0,
          data: {
            groups: [
              { group_id: 'ofg_b_workspace', name: 'Workspace' },
              { group_id: 'ofg_b_archived', name: 'Archived' },
            ],
            has_more: false,
          },
        });
      }
      if (url.pathname.endsWith('/batch_remove_item')) {
        removedFrom.push(url.pathname);
      }
      return jsonResp({ code: 0, data: { failed_items: [] } });
    }));

    expect(await tagClosedSessionGroup(APP, 'oc_b_legacy', 'sess_b')).toEqual({ status: 'updated', name: 'Archived' });
    expect(removedFrom).toEqual(['/open-apis/im/v1/groups/ofg_b_workspace/batch_remove_item']);
  });
});

describe('2. malformed cache recovery, path traversal rejection & atomic no-lost-update writes', () => {
  it.each(['null', '"corrupt"', '[]', '123', '{"owners":null,"groupId":42}'])(
    'recovers cleanly from malformed cache payload %s without throwing',
    async payload => {
      writeFileSync(cacheFile(), payload, 'utf8');
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        if (method === 'GET') return jsonResp({ code: 0, data: { groups: [], has_more: false } });
        if (method === 'POST' && url.pathname === '/open-apis/im/v1/groups') {
          return jsonResp({ code: 0, data: { group_id: 'ofg_recovered' } });
        }
        return jsonResp({ code: 0, data: { failed_items: [] } });
      }));

      expect(await tagSessionGroup(APP, 'oc_recover', OWNER_A)).toBe(true);
      expect(readCacheJson()).toMatchObject({ groupId: 'ofg_recovered' });
      if (process.platform !== 'win32') {
        expect(statSync(cacheFile()).mode & 0o777).toBe(0o600);
      }
    },
  );

  it('rejects path-traversal appIds and never writes outside dataDir', async () => {
    const escapedTarget = join(tempDir, '..', 'feed-group-cache-escaped.json');
    rmSync(escapedTarget, { force: true });

    await expect(maybeNudgeScope('../escaped', OWNER_A, 'im:tag:write')).rejects.toThrow('invalid feed-group cache appId');
    expect(await tagSessionGroup('../escaped', 'oc_chat', OWNER_A)).toBe(false);
    expect(existsSync(escapedTarget)).toBe(false);
  });

  it('preserves concurrent cache fields across await boundaries without lost updates', async () => {
    let releaseCreate!: () => void;
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (method === 'GET') return jsonResp({ code: 0, data: { groups: [], has_more: false } });
      if (method === 'POST' && url.pathname === '/open-apis/im/v1/groups') {
        await createGate;
        return jsonResp({ code: 0, data: { group_id: 'ofg_alpha_slow' } });
      }
      return jsonResp({ code: 0, data: { failed_items: [] } });
    }));

    const alphaTag = tagSessionGroup(APP, 'oc_alpha_slow', OWNER_A);
    await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.some(c => (c[1]?.method ?? 'GET') === 'POST')).toBe(true));

    // While owner A is mid-await on POST /groups, write scope nudge throttle (separate field).
    await maybeNudgeScope(APP, OWNER_A, 'im:tag:write');
    expect(readCacheJson().lastScopeNudgeAt).toBeDefined();

    // Release owner A's create; mutateCache must merge without wiping lastScopeNudgeAt.
    releaseCreate();
    expect(await alphaTag).toBe(true);
    const merged = readCacheJson();
    expect(merged.owners[OWNER_A].groupId).toBe('ofg_alpha_slow');
    expect(merged.lastScopeNudgeAt).toBeDefined();
  });
});

describe('3. concurrency serialization: single-flight creation & bidirectional birth/close mutex', () => {
  it('single-flights concurrent group creations for the same owner across different chats', async () => {
    let createCalls = 0;
    const createdNames: string[] = [];
    const addedChats: Array<{ groupId: string; chatId: string }> = [];
    let releaseCreate!: () => void;
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (method === 'GET') return jsonResp({ code: 0, data: { groups: [], has_more: false } });
      if (method === 'POST' && url.pathname === '/open-apis/im/v1/groups') {
        createCalls += 1;
        const body = JSON.parse(String(init?.body));
        createdNames.push(body.feed_group_creator.name);
        if (createCalls === 1) {
          await createGate;
          return jsonResp({ code: 0, data: { group_id: 'ofg_single' } });
        }
        return jsonResp({ code: 230001, msg: 'param is invalid', error: { message: 'name already exists' } });
      }
      if (url.pathname.endsWith('/batch_add_item')) {
        const gid = /\/groups\/([^/]+)\/batch_add_item/.exec(url.pathname)![1];
        const body = JSON.parse(String(init?.body));
        addedChats.push({ groupId: gid, chatId: body.items[0].feed_id });
        return jsonResp({ code: 0, data: { failed_items: [] } });
      }
      return jsonResp({ code: 0, data: {} });
    }));

    const p1 = tagSessionGroup(APP, 'oc_sf_1', OWNER_A);
    const p2 = tagSessionGroup(APP, 'oc_sf_2', OWNER_A);
    await vi.waitFor(() => expect(createCalls).toBe(1));
    await flushMicrotasks(10);
    // Second chat must be queued behind first ensureFeedGroup, not issuing a competing POST.
    expect(createCalls).toBe(1);

    releaseCreate();
    expect(await Promise.all([p1, p2])).toEqual([true, true]);
    expect(createCalls).toBe(1);
    expect(createdNames).toEqual(['Workspace']);
    expect(addedChats).toEqual(expect.arrayContaining([
      { groupId: 'ofg_single', chatId: 'oc_sf_1' },
      { groupId: 'ofg_single', chatId: 'oc_sf_2' },
    ]));
  });

  it('serializes a late tagSessionGroup strictly behind an in-flight tagClosedSessionGroup', async () => {
    const chatId = 'oc_close_race';
    registerSessionGroup(chatId, { ownerOpenId: OWNER_A, lastSessionId: 'sess_race' });
    setSessionGroupFeedGroup(chatId, OWNER_A, 'ofg_active');
    writeFileSync(cacheFile(), JSON.stringify({
      groupId: 'ofg_active',
      name: 'Workspace',
      configuredName: 'Workspace',
      groupOwnerOpenId: OWNER_A,
      owners: {
        [OWNER_A]: { groupId: 'ofg_active', name: 'Workspace', configuredName: 'Workspace' },
      },
    }), 'utf8');

    const events: string[] = [];
    let releaseCloseAdd!: () => void;
    const closeAddGate = new Promise<void>(resolve => { releaseCloseAdd = resolve; });

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        return jsonResp({ code: 0, data: { groups: [{ group_id: 'ofg_archived', name: 'Archived' }], has_more: false } });
      }
      if (url.pathname === '/open-apis/im/v1/groups/ofg_archived/batch_add_item') {
        events.push('close_add_start');
        await closeAddGate;
        events.push('close_add_end');
        return jsonResp({ code: 0, data: { failed_items: [] } });
      }
      if (url.pathname === '/open-apis/im/v1/groups/ofg_active/batch_remove_item') {
        events.push('close_remove');
        return jsonResp({ code: 0, data: { failed_items: [] } });
      }
      if (url.pathname === '/open-apis/im/v1/groups/ofg_active/batch_add_item') {
        events.push('late_birth_add');
        return jsonResp({ code: 0, data: { failed_items: [] } });
      }
      return jsonResp({ code: 0, data: {} });
    }));

    const closePromise = tagClosedSessionGroup(APP, chatId, 'sess_race');
    await vi.waitFor(() => expect(events).toContain('close_add_start'));

    const lateBirthPromise = tagSessionGroup(APP, chatId, OWNER_A);
    await flushMicrotasks(15);
    // Late birth tag must not interleave before close finishes removing from active group.
    expect(events).toEqual(['close_add_start']);

    releaseCloseAdd();
    expect(await closePromise).toEqual({ status: 'updated', name: 'Archived' });
    expect(await lateBirthPromise).toBe(true);
    expect(events).toEqual(['close_add_start', 'close_add_end', 'close_remove', 'late_birth_add']);
  });
});

describe('4. post-delivery OAuth throttle & concurrent nudge deduplication', () => {
  it('does not consume the 24h throttle when card delivery fails, allowing immediate retry', async () => {
    state.ownerToken.mockResolvedValue(null);
    vi.mocked(sendUserMessage).mockRejectedValue(new Error('network down'));

    expect(await tagSessionGroup(APP, 'oc_nudge_fail', OWNER_A)).toBe(false);
    await flushMicrotasks();
    expect(readCacheJson().lastAuthNudgeAt).toBeUndefined();
    expect(readCacheJson().owners?.[OWNER_A]?.lastAuthNudgeAt).toBeUndefined();

    // Retry once DM delivery recovers — must succeed immediately without 24h lockout.
    vi.mocked(sendUserMessage).mockReset().mockResolvedValue('om_card_retry_ok');
    expect(await tagSessionGroup(APP, 'oc_nudge_retry', OWNER_A)).toBe(false);
    await flushMicrotasks();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(readCacheJson().owners?.[OWNER_A]?.lastAuthNudgeAt).toBeTypeOf('number');
  });

  it('deduplicates concurrent unauthorized triggers for the same owner into a single card', async () => {
    state.ownerToken.mockResolvedValue(null);
    let releaseSend!: (msgId: string) => void;
    vi.mocked(sendUserMessage).mockImplementation(() => new Promise<string>(resolve => { releaseSend = resolve; }));

    const p1 = tagSessionGroup(APP, 'oc_dup_1', OWNER_A);
    const p2 = tagSessionGroup(APP, 'oc_dup_2', OWNER_A);
    await Promise.all([p1, p2]);
    await flushMicrotasks(10);

    expect(state.generate).toHaveBeenCalledTimes(1);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    releaseSend('om_single_card');
    await flushMicrotasks(15);

    expect(state.generate).toHaveBeenCalledTimes(1);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(listPendingFeedGroupContinuations(APP, OWNER_A).map(c => c.chatId).sort())
      .toEqual(['oc_dup_1', 'oc_dup_2']);
  });
});

describe('5. OAuth recovery queue head-of-line poison-pill protection', () => {
  it('drops permanently revoked head continuation and drains healthy trailing chats', async () => {
    vi.useFakeTimers();
    const revokedChat = 'oc_revoked_head';
    const healthyChat = 'oc_healthy_tail';

    // Healthy chat is admitted via chatGrant on dm_ok; revoked chat via dm_revoked.
    // Non-empty allowedUsers disables open mode so chatGrants control per-chat admission.
    state.botState.config.allowedUsers = ['ou_other_operator'];
    state.botState.resolvedAllowedUsers = ['ou_other_operator'];
    state.botState.config.chatGrants = { oc_dm_revoked: [OWNER_A], oc_dm_ok: [OWNER_A] };
    registerSessionGroup(revokedChat, {
      ownerOpenId: OWNER_A, lastSessionId: 's_rev', originReason: 'chatGrant', originChatId: 'oc_dm_revoked',
    });
    registerSessionGroup(healthyChat, {
      ownerOpenId: OWNER_A, lastSessionId: 's_ok', originReason: 'chatGrant', originChatId: 'oc_dm_ok',
    });

    // Seed revokedChat first in pending, then trigger auth card via healthyChat (card binding owns healthyChat).
    registerPendingFeedGroupContinuation(APP, OWNER_A, { operation: 'tag', chatId: revokedChat });
    state.ownerToken.mockResolvedValueOnce(null);
    await tagSessionGroup(APP, healthyChat, OWNER_A);
    await flushMicrotasks();
    expect(state.authorizations).toHaveLength(1);

    // Revoke only oc_dm_revoked before authorization completes.
    state.botState.config.chatGrants = { oc_dm_ok: [OWNER_A] };
    state.ownerToken.mockResolvedValue(`tok_${OWNER_A}`);
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'ready', token: `tok_${OWNER_A}` });

    const attached: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResp({ code: 0, data: { groups: [{ group_id: 'ofg_ok', name: 'Workspace' }], has_more: false } });
      }
      if (url.pathname.endsWith('/batch_add_item')) {
        const body = JSON.parse(String(init?.body));
        attached.push(body.items[0].feed_id);
      }
      return jsonResp({ code: 0, data: { failed_items: [] } });
    }));

    await vi.advanceTimersByTimeAsync(1_000);
    for (let i = 0; i < 60 && listPendingFeedGroupContinuations(APP, OWNER_A).length > 0; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }

    expect(attached).toEqual([healthyChat]);
    expect(listPendingFeedGroupContinuations(APP, OWNER_A)).toEqual([]);
  });

  it('continues draining healthy trailing chats when the head chat fails with a per-chat error', async () => {
    vi.useFakeTimers();
    const failingChat = 'oc_failing_head';
    const healthyChat = 'oc_healthy_after_fail';

    registerPendingFeedGroupContinuation(APP, OWNER_A, { operation: 'tag', chatId: failingChat });
    state.ownerToken.mockResolvedValueOnce(null);
    await tagSessionGroup(APP, healthyChat, OWNER_A);
    await flushMicrotasks();

    state.ownerToken.mockResolvedValue(`tok_${OWNER_A}`);
    vi.mocked(state.authorizations[0]!.poll).mockResolvedValue({ status: 'ready', token: `tok_${OWNER_A}` });

    const attached: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResp({ code: 0, data: { groups: [{ group_id: 'ofg_ok', name: 'Workspace' }], has_more: false } });
      }
      if (url.pathname.endsWith('/batch_add_item')) {
        const body = JSON.parse(String(init?.body));
        const cid = body.items[0].feed_id;
        if (cid === failingChat) return jsonResp({ code: 500, msg: 'chat dissolved' }, 500);
        attached.push(cid);
      }
      return jsonResp({ code: 0, data: { failed_items: [] } });
    }));

    await vi.advanceTimersByTimeAsync(1_000);
    for (let i = 0; i < 60 && attached.length === 0; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }

    expect(attached).toEqual([healthyChat]);
    // Healthy chat is dequeued; failing chat remains for future retry without blocking others.
    expect(listPendingFeedGroupContinuations(APP, OWNER_A)).toEqual([{ operation: 'tag', chatId: failingChat }]);
  });
});

describe('6. close-path auth recovery & non-throwing tenantApi error parsing', () => {
  it.each([
    { stage: 'lookup', matcher: (m: string, p: string) => m === 'GET' && p === '/open-apis/im/v1/groups', resp: () => jsonResp({ code: 99991679, msg: 'unauthorized' }, 401) },
    { stage: 'create', matcher: (m: string, p: string) => m === 'POST' && p === '/open-apis/im/v1/groups', resp: () => jsonResp({ code: 99991679, msg: 'unauthorized' }, 401) },
    { stage: 'add', matcher: (_m: string, p: string) => p.endsWith('/batch_add_item'), resp: () => jsonResp({ code: 20027, msg: 'token expired' }, 401) },
    { stage: 'remove', matcher: (_m: string, p: string) => p.endsWith('/batch_remove_item'), resp: () => jsonResp({ code: 99991672, msg: 'forbidden' }, 403) },
  ])('registers close continuation and delivers auth card on $stage auth failure', async ({ stage, matcher, resp }) => {
    const chatId = `oc_close_auth_${stage}`;
    const sessionId = `sess_${stage}`;
    registerSessionGroup(chatId, { ownerOpenId: OWNER_A, lastSessionId: sessionId });
    setSessionGroupFeedGroup(chatId, OWNER_A, 'ofg_active');

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (matcher(method, url.pathname)) return resp();
      if (method === 'GET') {
        const groups = stage === 'create'
          ? [{ group_id: 'ofg_active', name: 'Workspace' }]
          : [{ group_id: 'ofg_active', name: 'Workspace' }, { group_id: 'ofg_archived', name: 'Archived' }];
        return jsonResp({ code: 0, data: { groups, has_more: false } });
      }
      if (method === 'POST' && url.pathname === '/open-apis/im/v1/groups') {
        return jsonResp({ code: 0, data: { group_id: 'ofg_archived' } });
      }
      return jsonResp({ code: 0, data: { failed_items: [] } });
    }));

    expect(await tagClosedSessionGroup(APP, chatId, sessionId)).toEqual({ status: 'failed' });
    await flushMicrotasks();

    expect(listPendingFeedGroupContinuations(APP, OWNER_A)).toEqual([
      { operation: 'close', chatId, sessionId },
    ]);
    expect(sendUserMessage).toHaveBeenCalledWith(APP, OWNER_A, expect.any(String), 'interactive');
  });

  it('extracts missingScope and error.message from non-throwing tenantApi responses', async () => {
    state.botState.config.sessionGroup = { tag: { mode: 'chat-tag', name: 'TenantTag' } };

    // Case A: SDK resolves with 99991672 + error.message carrying [im:tag:write] -> triggers scope nudge.
    state.tenantRequest.mockResolvedValueOnce({
      code: 99991672,
      msg: 'Access denied',
      error: { message: 'no permission [im:tag:write]' },
    });
    await tagSessionGroup(APP, 'oc_ct_scope', OWNER_A);
    await flushMicrotasks();
    expect(sendUserMessage).toHaveBeenCalledWith(
      APP,
      OWNER_A,
      expect.stringContaining('im%3Atag%3Awrite'),
      'text',
    );

    // Case B: SDK resolves with non-0 code and error.message indicating deleted tag -> self-heals.
    writeFileSync(cacheFile(), JSON.stringify({ chatTagId: 'tag_gone', chatTagName: 'TenantTag' }), 'utf8');
    state.tenantRequest.mockReset().mockImplementation(async (req: any) => {
      if (req.url === '/open-apis/im/v2/biz_entity_tag_relation' && req.data?.tag_ids?.[0] === 'tag_gone') {
        return { code: 230001, msg: 'param invalid', error: { message: 'tag not found' } };
      }
      if (req.url === '/open-apis/im/v2/tags') return { code: 0, data: { id: 'tag_rebuilt' } };
      return { code: 0, data: {} };
    });
    await tagSessionGroup(APP, 'oc_ct_heal', OWNER_A);
    expect(readCacheJson()).toMatchObject({ chatTagId: 'tag_rebuilt', chatTagName: 'TenantTag' });
  });
});

describe('7. API input normalization, base-host slash cleanup & duplicate page_token guard', () => {
  it('trims name/chatId/openId in addCreatedChatToFeedGroup and rejects blank chatId or openId', async () => {
    await expect(addCreatedChatToFeedGroup(APP, '   ', OWNER_A, 'Work')).rejects.toThrow('Invalid tag user or name');
    await expect(addCreatedChatToFeedGroup(APP, 'oc_chat', '   ', 'Work')).rejects.toThrow('Invalid tag user or name');

    const captured: Array<{ method: string; path: string; body: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      captured.push({ method, path: url.pathname, body });
      if (method === 'GET') return jsonResp({ code: 0, data: { groups: [], has_more: false } });
      if (method === 'POST' && url.pathname === '/open-apis/im/v1/groups') {
        return jsonResp({ code: 0, data: { group_id: 'ofg_trimmed' } });
      }
      if (url.pathname.endsWith('/batch_query_item')) {
        return jsonResp({ code: 0, data: { items: [{ feed_id: 'oc_trimmed', feed_type: 'chat' }] } });
      }
      return jsonResp({ code: 0, data: { failed_items: [] } });
    }));

    await addCreatedChatToFeedGroup(APP, '  oc_trimmed  ', `  ${OWNER_A}  `, '  TrimmedGroup  ');

    expect(state.userToken).toHaveBeenCalledWith(APP, 'test-secret', 'feishu', OWNER_A, expect.any(AbortSignal), undefined);
    const createReq = captured.find(c => c.method === 'POST' && c.path === '/open-apis/im/v1/groups');
    expect(createReq?.body).toEqual({ feed_group_creator: { type: 'normal', name: 'TrimmedGroup' } });
    const addReq = captured.find(c => c.path.endsWith('/batch_add_item'));
    expect(addReq?.body).toEqual({ items: [{ feed_id: 'oc_trimmed', feed_type: 'chat' }] });
  });

  it('strips trailing slashes from custom openApiBaseUrl and stops immediately on duplicate page_token', async () => {
    state.overrideOpenApiHost = 'https://gateway.example.com///';
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const rawUrl = String(input);
      urls.push(rawUrl);
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        // Server repeats the same page_token forever with has_more=true.
        return jsonResp({ code: 0, data: { groups: [], has_more: true, page_token: 'loop_cursor' } });
      }
      if (method === 'POST' && rawUrl.endsWith('/open-apis/im/v1/groups')) {
        return jsonResp({ code: 0, data: { group_id: 'ofg_gw' } });
      }
      if (rawUrl.endsWith('/batch_query_item')) {
        return jsonResp({ code: 0, data: { items: [{ feed_id: 'oc_gw', feed_type: 'chat' }] } });
      }
      return jsonResp({ code: 0, data: { failed_items: [] } });
    }));

    await addCreatedChatToFeedGroup(APP, 'oc_gw', OWNER_A, 'GatewayGroup');

    // Every URL must normalize away duplicate slashes before /open-apis/.
    expect(urls.every(u => u.startsWith('https://gateway.example.com/open-apis/'))).toBe(true);
    // Page 0 ('') -> returns 'loop_cursor' -> Page 1 ('loop_cursor') -> returns 'loop_cursor' again -> stops immediately (2 GETs, not 3 + error).
    const getUrls = urls.filter(u => u.includes('/open-apis/im/v1/groups?'));
    expect(getUrls).toHaveLength(2);
  });
});
