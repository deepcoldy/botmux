import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import {
  handleSessionMembersGet,
  type SessionMembersRouteDeps,
  type SessionMembersSessionRecord,
} from '../src/dashboard/session-members.js';
import type { ChatBotMember } from '../src/im/lark/client.js';

function makeMockRes() {
  let statusCode = 0;
  let headers: Record<string, string> = {};
  let body = Buffer.alloc(0);
  const res = {
    writeHead(status: number, hdrs?: Record<string, string>) {
      statusCode = status;
      headers = Object.fromEntries(Object.entries(hdrs ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    get status() { return statusCode; },
    get headers() { return headers; },
    json() { return JSON.parse(body.toString('utf8')); },
  };
}

function makeMockReq(url: string): IncomingMessage {
  return { url, method: 'GET', headers: {} } as IncomingMessage;
}

const groupSession: SessionMembersSessionRecord = {
  sessionId: 'sess-members',
  chatId: 'oc_members',
  rootMessageId: 'om_root_members',
  scope: 'chat',
  chatType: 'group',
  ownerOpenId: 'ou_owner',
  larkAppId: 'cli_self',
};

function bot(overrides: Partial<ChatBotMember> & Pick<ChatBotMember, 'openId' | 'larkAppId'>): ChatBotMember {
  return {
    name: overrides.displayName ?? overrides.larkAppId,
    displayName: overrides.displayName ?? overrides.larkAppId,
    source: 'configured',
    hasTeamRole: false,
    mentionable: true,
    mentionSource: 'cross-ref',
    ...overrides,
  };
}

function makeDeps(overrides: Partial<SessionMembersRouteDeps> = {}): SessionMembersRouteDeps {
  return {
    findSessionRecord: () => groupSession,
    resolveAppId: () => 'cli_self',
    isTransportEnabled: () => true,
    getSelfIdentity: () => ({
      botOpenId: 'ou_self', botName: 'Self Bot', botAvatarUrl: 'https://cdn.example.test/self.png',
    }),
    listChatUserMembers: vi.fn(async () => []),
    listChatBotMembers: vi.fn(async () => []),
    getUserProfile: vi.fn(async () => null),
    ...overrides,
  };
}

async function getMembers(path: string, deps: SessionMembersRouteDeps) {
  const res = makeMockRes();
  await handleSessionMembersGet(makeMockReq(path), res.res, groupSession.sessionId, deps);
  return res;
}

describe('GET /api/sessions/:sessionId/members', () => {
  it('returns real users and mentionable bots through a secret-free projection and filters by name or id', async () => {
    const deps = makeDeps({
      listChatUserMembers: vi.fn(async () => [
        { openId: 'ou_owner', name: 'Owner' },
        { openId: 'ou_alice', name: 'Alice' },
        { openId: 'not a valid id', name: 'Malformed' },
      ]),
      listChatBotMembers: vi.fn(async () => [
        bot({ openId: 'ou_peer', larkAppId: 'cli_peer', displayName: 'Peer Bot',
          ...({ larkAppSecret: 'SECRET_PEER', tenantToken: 'SECRET_TOKEN' } as object) }),
        bot({ openId: 'ou_self', larkAppId: 'cli_self', displayName: 'Self Bot' }),
        bot({ openId: 'ou_unreliable', larkAppId: 'cli_unreliable', mentionable: false }),
      ]),
    });
    const res = await getMembers('/api/sessions/sess-members/members', deps);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json();
    expect(body.total).toBe(4);
    expect(body.degraded).toBeUndefined();
    expect(deps.listChatBotMembers).toHaveBeenCalledWith('cli_self', 'oc_members', { cache: true });
    expect(body.members).toEqual(expect.arrayContaining([
      { kind: 'user', name: 'Alice', openId: 'ou_alice' },
      { kind: 'user', name: 'Owner', openId: 'ou_owner' },
      { kind: 'bot', name: 'Peer Bot', openId: 'ou_peer', botAppId: 'cli_peer' },
      { kind: 'bot', name: 'Self Bot', openId: 'ou_self', botAppId: 'cli_self', avatarUrl: 'https://cdn.example.test/self.png' },
    ]));
    expect(body.members.find((member: { openId?: string }) => member.openId === 'ou_unreliable')).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('SECRET_');

    const byName = await getMembers('/api/sessions/sess-members/members?q=peer', deps);
    expect(byName.json().members).toEqual([
      { kind: 'bot', name: 'Peer Bot', openId: 'ou_peer', botAppId: 'cli_peer' },
    ]);
    const byId = await getMembers('/api/sessions/sess-members/members?q=OU_ALICE', deps);
    expect(byId.json().members.map((member: { openId: string }) => member.openId)).toEqual(['ou_alice']);
  });

  it('prefers the runtime self open_id over an app-id fallback from the bot roster', async () => {
    const deps = makeDeps({
      listChatBotMembers: vi.fn(async () => [
        bot({
          openId: 'cli_self',
          larkAppId: 'cli_self',
          displayName: 'Self Bot',
          mentionSource: 'self',
        }),
      ]),
    });
    const res = await getMembers('/api/sessions/sess-members/members', deps);
    const self = res.json().members.find((member: { botAppId?: string }) => member.botAppId === 'cli_self');
    expect(self).toMatchObject({
      kind: 'bot',
      name: 'Self Bot',
      openId: 'ou_self',
      botAppId: 'cli_self',
    });
  });

  it('paginates the combined roster with opaque cursors and rejects invalid inputs before remote reads', async () => {
    const listUsers = vi.fn(async () => [
      { openId: 'ou_a', name: 'A' }, { openId: 'ou_b', name: 'B' }, { openId: 'ou_c', name: 'C' },
    ]);
    const deps = makeDeps({
      listChatUserMembers: listUsers,
      listChatBotMembers: vi.fn(async () => [bot({ openId: 'ou_peer', larkAppId: 'cli_peer', displayName: 'Peer' })]),
    });
    const first = await getMembers('/api/sessions/sess-members/members?limit=2', deps);
    expect(first.json()).toMatchObject({ ok: true, total: 6, hasMore: true });
    expect(first.json().members).toHaveLength(2);
    expect(first.json().nextPageToken).toEqual(expect.any(String));
    const second = await getMembers(
      `/api/sessions/sess-members/members?limit=2&pageToken=${encodeURIComponent(first.json().nextPageToken)}`,
      deps,
    );
    expect(second.json().hasMore).toBe(true);
    const third = await getMembers(
      `/api/sessions/sess-members/members?limit=2&pageToken=${encodeURIComponent(second.json().nextPageToken)}`,
      deps,
    );
    expect(third.json().hasMore).toBe(false);
    expect(third.json().nextPageToken).toBeUndefined();
    const ids = [...first.json().members, ...second.json().members, ...third.json().members]
      .map((member: { openId?: string }) => member.openId);
    expect(new Set(ids).size).toBe(6);

    for (const query of ['limit=0', 'limit=101', 'limit=abc', 'pageToken=not-a-cursor', `q=${'x'.repeat(201)}`]) {
      listUsers.mockClear();
      const rejected = await getMembers(`/api/sessions/sess-members/members?${query}`, deps);
      expect(rejected.status, query).toBe(400);
      expect(rejected.json().ok).toBe(false);
      expect(listUsers, query).not.toHaveBeenCalled();
    }
  });

  it('returns the DM participants without calling group roster APIs', async () => {
    const listUsers = vi.fn(async () => { throw new Error('must not scan a DM'); });
    const listBots = vi.fn(async () => { throw new Error('must not scan a DM'); });
    const deps = makeDeps({
      findSessionRecord: () => ({
        ...groupSession, chatType: 'p2p', ownerOpenId: undefined, creatorOpenId: 'ou_partner', chatDisplayName: 'Partner',
      }),
      listChatUserMembers: listUsers,
      listChatBotMembers: listBots,
      getUserProfile: vi.fn(async () => ({ name: 'Partner Profile', avatarUrl: 'https://cdn.example.test/partner.png' })),
    });
    const res = await getMembers('/api/sessions/sess-members/members', deps);
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, total: 2, hasMore: false });
    expect(res.json().degraded).toBeUndefined();
    expect(res.json().members).toEqual(expect.arrayContaining([
      { kind: 'user', name: 'Partner Profile', openId: 'ou_partner', avatarUrl: 'https://cdn.example.test/partner.png' },
      { kind: 'bot', name: 'Self Bot', openId: 'ou_self', botAppId: 'cli_self', avatarUrl: 'https://cdn.example.test/self.png' },
    ]));
    expect(listUsers).not.toHaveBeenCalled();
    expect(listBots).not.toHaveBeenCalled();
  });

  it('marks private schedule sessions local before fetching roster or profile data', async () => {
    const listUsers = vi.fn(async () => { throw new Error('must not scan a private schedule session'); });
    const listBots = vi.fn(async () => { throw new Error('must not scan a private schedule session'); });
    const getUserProfile = vi.fn(async () => { throw new Error('must not fetch a private owner profile'); });
    const deps = makeDeps({
      findSessionRecord: () => ({ ...groupSession, chatId: 'schedule-private:local' }),
      listChatUserMembers: listUsers,
      listChatBotMembers: listBots,
      getUserProfile,
    });
    const res = await getMembers('/api/sessions/sess-members/members', deps);
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, source: 'local', members: [], total: 0, hasMore: false });
    expect(listUsers).not.toHaveBeenCalled();
    expect(listBots).not.toHaveBeenCalled();
    expect(getUserProfile).not.toHaveBeenCalled();
  });

  it('degrades to healthy rows plus the current bot and owner when live roster reads fail', async () => {
    const deps = makeDeps({
      listChatUserMembers: vi.fn(async () => { throw new Error('SECRET_USER_ENDPOINT'); }),
      listChatBotMembers: vi.fn(async () => { throw new Error('SECRET_BOT_ENDPOINT'); }),
      getUserProfile: vi.fn(async () => ({ name: 'Owner Fallback' })),
    });
    const res = await getMembers('/api/sessions/sess-members/members', deps);
    expect(res.status).toBe(200);
    expect(res.json().degraded).toBe(true);
    expect(res.json().members).toEqual(expect.arrayContaining([
      { kind: 'user', name: 'Owner Fallback', openId: 'ou_owner' },
      expect.objectContaining({ kind: 'bot', openId: 'ou_self', botAppId: 'cli_self' }),
    ]));
    expect(JSON.stringify(res.json())).not.toContain('SECRET_');
  });

  it('keeps unknown sessions and missing app bindings explicit, and handles disabled transport without remote reads', async () => {
    const missing = await getMembers('/api/sessions/sess-members/members', makeDeps({ findSessionRecord: () => undefined }));
    expect(missing.status).toBe(404);
    expect(missing.json()).toEqual({ ok: false, error: 'session_not_found' });

    const noApp = await getMembers('/api/sessions/sess-members/members', makeDeps({ resolveAppId: () => undefined }));
    expect(noApp.status).toBe(422);
    expect(noApp.json()).toEqual({ ok: false, error: 'no_lark_app' });

    const listUsers = vi.fn(async () => []);
    const disabled = await getMembers('/api/sessions/sess-members/members', makeDeps({
      isTransportEnabled: () => false,
      listChatUserMembers: listUsers,
    }));
    expect(disabled.status).toBe(200);
    expect(disabled.json().hint).toBe('no_feishu_transport');
    expect(disabled.json().members).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'bot', botAppId: 'cli_self' }),
      expect.objectContaining({ kind: 'user', openId: 'ou_owner' }),
    ]));
    expect(listUsers).not.toHaveBeenCalled();
  });
});
