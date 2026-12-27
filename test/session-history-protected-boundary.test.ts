import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import {
  deleteCardSnapshot,
  getCardSnapshotEntry,
  recordCardSnapshot,
} from '../src/dashboard/session-history-card-cache.js';
import {
  SessionHistoryAccessRegistry,
  handleSessionHistoryCardsGet,
  handleSessionHistoryGet,
  handleSessionHistoryMediaGet,
  handleSessionHistoryMergeForwardGet,
  resetSessionHistoryMediaCache,
  type SessionHistoryRouteDeps,
  type SessionHistorySessionRecord,
} from '../src/dashboard/session-history-structured.js';
import {
  PROTECTED_RESULT_PLACEHOLDER,
  ProtectedResultStore,
  type ProtectedResultContext,
} from '../src/services/protected-result-store.js';

function makeMockRes() {
  let statusCode = 0;
  let headers: Record<string, string> = {};
  let body: Buffer = Buffer.alloc(0);
  const res = {
    writeHead(status: number, hdrs?: Record<string, string | number | string[]>) {
      statusCode = status;
      headers = {};
      for (const [k, v] of Object.entries(hdrs ?? {})) {
        headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
      }
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      }
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    get status() { return statusCode; },
    get headers() { return headers; },
    get body() { return body; },
    json() { return JSON.parse(body.toString('utf8')); },
  };
}

function makeMockReq(url: string): IncomingMessage {
  return { url, method: 'GET', headers: {} } as unknown as IncomingMessage;
}

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function makeProtectionContext(overrides: Partial<ProtectedResultContext> = {}): ProtectedResultContext {
  return {
    appId: 'cli_pb',
    pluginId: 'test-plugin',
    sessionId: 'sess-pb',
    turnId: 'om_turn_pb',
    ownerUnionId: 'on_owner_pb',
    chatId: 'oc_pb_chat',
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionHistorySessionRecord> = {}): SessionHistorySessionRecord {
  return {
    sessionId: 'sess-pb',
    chatId: 'oc_pb_chat',
    rootMessageId: 'om_root_pb',
    scope: 'chat',
    larkAppId: 'cli_pb',
    ...overrides,
  };
}

function makeBaseDeps(
  session: SessionHistorySessionRecord,
  overrides: Partial<SessionHistoryRouteDeps> = {},
): SessionHistoryRouteDeps {
  return {
    findSessionRecord: id => (id === session.sessionId ? session : undefined),
    resolveAppId: s => s.larkAppId,
    isTransportEnabled: () => true,
    readBotInfosRaw: () => [],
    getSelfIdentity: () => undefined,
    errorText: e => String(e),
    getUserProfile: vi.fn(async () => null) as any,
    listChatBotMembers: vi.fn(async () => []) as any,
    ...overrides,
  };
}

let prevDataDir: string;
let tempDataDir: string;
const snapshotsToClean: string[] = [];

beforeEach(() => {
  prevDataDir = config.session.dataDir;
  tempDataDir = mkdtempSync(join(tmpdir(), 'botmux-pb-boundary-'));
  config.session.dataDir = tempDataDir;
  resetSessionHistoryMediaCache();
});

afterEach(() => {
  resetSessionHistoryMediaCache();
  for (const id of snapshotsToClean.splice(0)) {
    deleteCardSnapshot(id);
  }
  config.session.dataDir = prevDataDir;
  rmSync(tempDataDir, { recursive: true, force: true });
});

describe('session history protected-result boundary: merge-forward route', () => {
  it('blocks expanding a protected outer merge_forward using default ProtectedResultStore without calling fetchMergeForwardItems', async () => {
    const session = makeSession();
    const store = new ProtectedResultStore(tempDataDir);
    const ctx = makeProtectionContext({ chatId: session.chatId, appId: session.larkAppId! });
    store.begin(ctx, 'dlv_outer_mf', 'a'.repeat(64));
    store.update(ctx, 'dlv_outer_mf', { message: { messageId: 'om_mf_outer_secret', kind: 'primary' } });
    store.update(ctx, 'dlv_outer_mf', { status: 'delivered' });

    const registry = new SessionHistoryAccessRegistry();
    const fetchItemsSpy = vi.fn(async () => [
      { message_id: 'om_mf_outer_secret', msg_type: 'merge_forward', body: { content: '{}' } },
      {
        message_id: 'om_mf_child_leak',
        upper_message_id: 'om_mf_outer_secret',
        msg_type: 'image',
        body: { content: JSON.stringify({ image_key: 'img_v3_outer_secret_leak' }) },
      },
    ]);

    const res = makeMockRes();
    await handleSessionHistoryMergeForwardGet(
      makeMockReq('/api/sessions/sess-pb/history/om_mf_outer_secret/merge-forward'),
      res.res,
      session.sessionId,
      'om_mf_outer_secret',
      makeBaseDeps(session, {
        accessRegistry: registry,
        getMessageDetail: vi.fn(async () => ({
          items: [{ message_id: 'om_mf_outer_secret', chat_id: session.chatId, msg_type: 'merge_forward', body: { content: '{}' } }],
        })) as any,
        fetchMergeForwardItems: fetchItemsSpy as any,
      }),
    );

    expect(res.status).toBe(403);
    expect(res.json()).toEqual({ ok: false, error: 'protected_result_read_denied' });
    expect(fetchItemsSpy).not.toHaveBeenCalled();
    expect(registry.getResource(session.sessionId, session.chatId, 'om_mf_child_leak', 'img_v3_outer_secret_leak')).toBeUndefined();
  });

  it('blocks outer merge_forward during an active pending chat fence and when redactor throws', async () => {
    const session = makeSession();
    const store = new ProtectedResultStore(tempDataDir);
    const ctx = makeProtectionContext({ chatId: session.chatId, appId: session.larkAppId! });
    store.begin(ctx, 'dlv_pending_fence', 'b'.repeat(64));

    const fetchItemsSpy = vi.fn(async () => []);
    const resFence = makeMockRes();
    await handleSessionHistoryMergeForwardGet(
      makeMockReq('/api/sessions/sess-pb/history/om_mf_fenced/merge-forward'),
      resFence.res,
      session.sessionId,
      'om_mf_fenced',
      makeBaseDeps(session, {
        accessRegistry: new SessionHistoryAccessRegistry(),
        getMessageDetail: vi.fn(async () => ({
          items: [{ message_id: 'om_mf_fenced', chat_id: session.chatId, msg_type: 'merge_forward', body: { content: '{}' } }],
        })) as any,
        fetchMergeForwardItems: fetchItemsSpy as any,
      }),
    );
    expect(resFence.status).toBe(403);
    expect(fetchItemsSpy).not.toHaveBeenCalled();

    // Fail closed when an injected redactor throws.
    const resThrow = makeMockRes();
    await handleSessionHistoryMergeForwardGet(
      makeMockReq('/api/sessions/sess-pb/history/om_mf_throw/merge-forward'),
      resThrow.res,
      session.sessionId,
      'om_mf_throw',
      makeBaseDeps(session, {
        accessRegistry: new SessionHistoryAccessRegistry(),
        getMessageDetail: vi.fn(async () => ({
          items: [{ message_id: 'om_mf_throw', chat_id: session.chatId, msg_type: 'merge_forward', body: { content: '{}' } }],
        })) as any,
        fetchMergeForwardItems: fetchItemsSpy as any,
        redactMessage: () => { throw new Error('store unavailable'); },
      }),
    );
    expect(resThrow.status).toBe(403);
    expect(fetchItemsSpy).not.toHaveBeenCalled();
  });

  it('redacts protected merge_forward children, suppresses card snapshots & nested expansion, and never whitelists protected resource keys', async () => {
    const session = makeSession();
    const store = new ProtectedResultStore(tempDataDir);
    const ctx = makeProtectionContext({ chatId: session.chatId, appId: session.larkAppId! });
    store.begin(ctx, 'dlv_children', 'c'.repeat(64));
    store.update(ctx, 'dlv_children', { message: { messageId: 'om_mf_secret_card', kind: 'primary' } });
    store.update(ctx, 'dlv_children', { message: { messageId: 'om_mf_secret_img', kind: 'attachment' } });
    store.update(ctx, 'dlv_children', { message: { messageId: 'om_mf_secret_nested', kind: 'attachment' } });
    store.update(ctx, 'dlv_children', { resource: 'img_v3_snap_secret_key' });
    store.update(ctx, 'dlv_children', { status: 'delivered' });

    // Pre-populate card snapshots for both a directly protected card and a card
    // whose raw body is only a placeholder while its cached snapshot holds a protected resource.
    snapshotsToClean.push('om_mf_secret_card', 'om_mf_snap_carrier', 'om_mf_open_card');
    recordCardSnapshot('om_mf_secret_card', JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: 'TOP_SECRET_CARD_TITLE' } },
      body: {
        elements: [
          { tag: 'markdown', content: 'TOP_SECRET_CARD_BODY' },
          { tag: 'img', img_key: 'img_v3_secret_card_img' },
        ],
      },
    }));
    recordCardSnapshot('om_mf_snap_carrier', JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'markdown', content: 'CARRIER_SNAPSHOT_SECRET' },
          { tag: 'img', img_key: 'img_v3_snap_secret_key' },
        ],
      },
    }));
    recordCardSnapshot('om_mf_open_card', JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: 'PUBLIC_CARD_TITLE' } },
      body: { elements: [{ tag: 'markdown', content: 'PUBLIC_CARD_BODY' }] },
    }));

    const registry = new SessionHistoryAccessRegistry();
    const res = makeMockRes();
    await handleSessionHistoryMergeForwardGet(
      makeMockReq('/api/sessions/sess-pb/history/om_mf_mixed_outer/merge-forward'),
      res.res,
      session.sessionId,
      'om_mf_mixed_outer',
      makeBaseDeps(session, {
        accessRegistry: registry,
        getMessageDetail: vi.fn(async () => ({
          items: [{ message_id: 'om_mf_mixed_outer', chat_id: session.chatId, msg_type: 'merge_forward', body: { content: '{}' } }],
        })) as any,
        fetchMergeForwardItems: vi.fn(async () => [
          { message_id: 'om_mf_mixed_outer', msg_type: 'merge_forward', body: { content: '{}' } },
          {
            message_id: 'om_mf_secret_card',
            upper_message_id: 'om_mf_mixed_outer',
            msg_type: 'interactive',
            create_time: '1732950010000',
            sender: { id: 'cli_pb', sender_type: 'app' },
            body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: 'RAW_SECRET_FALLBACK' }]] }) },
          },
          {
            message_id: 'om_mf_snap_carrier',
            upper_message_id: 'om_mf_mixed_outer',
            msg_type: 'interactive',
            create_time: '1732950015000',
            sender: { id: 'cli_pb', sender_type: 'app' },
            body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: '请升级至最新版本客户端' }]] }) },
          },
          {
            message_id: 'om_mf_secret_img',
            upper_message_id: 'om_mf_mixed_outer',
            msg_type: 'image',
            create_time: '1732950020000',
            sender: { id: 'ou_user', sender_type: 'user' },
            body: { content: JSON.stringify({ image_key: 'img_v3_secret_child_img' }) },
          },
          {
            message_id: 'om_mf_secret_nested',
            upper_message_id: 'om_mf_mixed_outer',
            msg_type: 'merge_forward',
            create_time: '1732950030000',
            sender: { id: 'ou_user', sender_type: 'user' },
            body: { content: '{}' },
          },
          {
            message_id: 'om_mf_nested_deep_secret',
            upper_message_id: 'om_mf_secret_nested',
            msg_type: 'image',
            create_time: '1732950031000',
            sender: { id: 'ou_user', sender_type: 'user' },
            body: { content: JSON.stringify({ image_key: 'img_v3_deep_nested_secret' }) },
          },
          {
            message_id: 'om_mf_open_img',
            upper_message_id: 'om_mf_mixed_outer',
            msg_type: 'image',
            create_time: '1732950040000',
            sender: { id: 'ou_user', sender_type: 'user', sender_name: 'Alice' },
            body: { content: JSON.stringify({ image_key: 'img_v3_public_child' }) },
          },
          {
            message_id: 'om_mf_open_card',
            upper_message_id: 'om_mf_mixed_outer',
            msg_type: 'interactive',
            create_time: '1732950050000',
            sender: { id: 'cli_pb', sender_type: 'app' },
            body: { content: JSON.stringify({ elements: [[{ tag: 'text', text: '请升级至最新版本客户端' }]] }) },
          },
        ]) as any,
      }),
    );

    expect(res.status).toBe(200);
    const body = res.json();
    const rawJson = JSON.stringify(body);
    expect(rawJson).not.toContain('TOP_SECRET_CARD_TITLE');
    expect(rawJson).not.toContain('TOP_SECRET_CARD_BODY');
    expect(rawJson).not.toContain('RAW_SECRET_FALLBACK');
    expect(rawJson).not.toContain('CARRIER_SNAPSHOT_SECRET');
    expect(rawJson).not.toContain('img_v3_secret_card_img');
    expect(rawJson).not.toContain('img_v3_snap_secret_key');
    expect(rawJson).not.toContain('img_v3_secret_child_img');
    expect(rawJson).not.toContain('img_v3_deep_nested_secret');

    const byId = new Map<string, any>(body.messages.map((m: any) => [m.messageId, m]));
    for (const secretId of ['om_mf_secret_card', 'om_mf_snap_carrier', 'om_mf_secret_img', 'om_mf_secret_nested']) {
      const row = byId.get(secretId);
      expect(row).toMatchObject({
        messageId: secretId,
        msgType: 'text',
        content: PROTECTED_RESULT_PLACEHOLDER,
        protectedRedacted: true,
      });
      expect(row.card).toBeUndefined();
      expect(row.children).toBeUndefined();
    }

    // Protected child resource keys must NEVER be registered in the access whitelist.
    expect(registry.getResource(session.sessionId, session.chatId, 'om_mf_secret_card', 'img_v3_secret_card_img')).toBeUndefined();
    expect(registry.getResource(session.sessionId, session.chatId, 'om_mf_snap_carrier', 'img_v3_snap_secret_key')).toBeUndefined();
    expect(registry.getResource(session.sessionId, session.chatId, 'om_mf_secret_img', 'img_v3_secret_child_img')).toBeUndefined();
    expect(registry.getResource(session.sessionId, session.chatId, 'om_mf_nested_deep_secret', 'img_v3_deep_nested_secret')).toBeUndefined();

    // Positive controls: non-protected children remain intact and their resources are whitelisted.
    expect(byId.get('om_mf_open_img')).toMatchObject({
      messageId: 'om_mf_open_img',
      senderName: 'Alice',
      parts: [{ type: 'image', imageKey: 'img_v3_public_child' }],
    });
    expect(byId.get('om_mf_open_card')?.card?.header?.title).toBe('PUBLIC_CARD_TITLE');
    expect(registry.getResource(session.sessionId, session.chatId, 'om_mf_open_img', 'img_v3_public_child')).toEqual({
      primaryMessageId: 'om_mf_mixed_outer',
      fallbackMessageIds: ['om_mf_open_img'],
    });
  });

  it('re-checks outer and child protection at send time if protection activates during async enrichment', async () => {
    const session = makeSession();
    const store = new ProtectedResultStore(tempDataDir);
    const ctx = makeProtectionContext({ chatId: session.chatId, appId: session.larkAppId! });
    const registry = new SessionHistoryAccessRegistry();

    const getUserProfile = vi.fn(async () => {
      // Protection becomes active while enrichment is awaiting user profile.
      store.begin(ctx, 'dlv_mid_enrich', 'd'.repeat(64));
      store.update(ctx, 'dlv_mid_enrich', { message: { messageId: 'om_mf_mid_child', kind: 'primary' } });
      store.update(ctx, 'dlv_mid_enrich', { status: 'delivered' });
      return { name: 'Bob' };
    });

    const res = makeMockRes();
    await handleSessionHistoryMergeForwardGet(
      makeMockReq('/api/sessions/sess-pb/history/om_mf_mid_outer/merge-forward'),
      res.res,
      session.sessionId,
      'om_mf_mid_outer',
      makeBaseDeps(session, {
        accessRegistry: registry,
        getUserProfile: getUserProfile as any,
        getMessageDetail: vi.fn(async () => ({
          items: [{ message_id: 'om_mf_mid_outer', chat_id: session.chatId, msg_type: 'merge_forward', body: { content: '{}' } }],
        })) as any,
        fetchMergeForwardItems: vi.fn(async () => [
          { message_id: 'om_mf_mid_outer', msg_type: 'merge_forward', body: { content: '{}' } },
          {
            message_id: 'om_mf_mid_child',
            upper_message_id: 'om_mf_mid_outer',
            msg_type: 'image',
            create_time: '1732950010000',
            sender: { id: 'ou_bob', sender_type: 'user' },
            body: { content: JSON.stringify({ image_key: 'img_v3_mid_secret' }) },
          },
        ]) as any,
      }),
    );

    expect(res.status).toBe(200);
    const body = res.json();
    expect(JSON.stringify(body)).not.toContain('img_v3_mid_secret');
    expect(body.messages[0]).toMatchObject({
      messageId: 'om_mf_mid_child',
      content: PROTECTED_RESULT_PLACEHOLDER,
      protectedRedacted: true,
    });
    expect(registry.getResource(session.sessionId, session.chatId, 'om_mf_mid_child', 'img_v3_mid_secret')).toBeUndefined();
  });
});

describe('session history protected-result boundary: history list whitelist & card hydration', () => {
  it('registers access whitelist only after send-time classification and skips protected/fenced messages', async () => {
    const session = makeSession();
    const store = new ProtectedResultStore(tempDataDir);
    const ctx = makeProtectionContext({ chatId: session.chatId, appId: session.larkAppId! });
    store.begin(ctx, 'dlv_list_wl', 'e'.repeat(64));
    store.update(ctx, 'dlv_list_wl', { message: { messageId: 'om_list_protected_img', kind: 'primary' } });
    store.update(ctx, 'dlv_list_wl', { status: 'delivered' });

    const registry = new SessionHistoryAccessRegistry();
    const res = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-pb/history?limit=25'),
      res.res,
      session.sessionId,
      makeBaseDeps(session, {
        accessRegistry: registry,
        listSessionMessagesPage: vi.fn(async () => ({
          messages: [
            {
              message_id: 'om_list_protected_img',
              chat_id: session.chatId,
              msg_type: 'image',
              create_time: '1732950000000',
              sender: { id: 'cli_pb', sender_type: 'app' },
              body: { content: JSON.stringify({ image_key: 'img_v3_list_secret' }) },
            },
            {
              message_id: 'om_list_fenced_img',
              chat_id: session.chatId,
              msg_type: 'text',
              create_time: '1732950005000',
              sender: { id: 'ou_u', sender_type: 'user' },
              body: { content: JSON.stringify({ text: PROTECTED_RESULT_PLACEHOLDER }) },
              __protectionFence: true,
            },
            {
              message_id: 'om_list_open_img',
              chat_id: session.chatId,
              msg_type: 'image',
              create_time: '1732950010000',
              sender: { id: 'ou_u', sender_type: 'user' },
              body: { content: JSON.stringify({ image_key: 'img_v3_list_public' }) },
            },
          ],
          hasMore: false,
        })) as any,
      }),
    );

    expect(res.status).toBe(200);
    // Protected & fenced rows must not be added to message or resource whitelists.
    expect(registry.hasMessage(session.sessionId, session.chatId, 'om_list_protected_img')).toBe(false);
    expect(registry.getResource(session.sessionId, session.chatId, 'om_list_protected_img', 'img_v3_list_secret')).toBeUndefined();
    expect(registry.hasMessage(session.sessionId, session.chatId, 'om_list_fenced_img')).toBe(false);

    // Ordinary row is whitelisted as expected.
    expect(registry.hasMessage(session.sessionId, session.chatId, 'om_list_open_img')).toBe(true);
    expect(registry.getResource(session.sessionId, session.chatId, 'om_list_open_img', 'img_v3_list_public')).toEqual({
      fallbackMessageIds: [],
    });
  });

  it('does not whitelist protected or fenced messages when serving from the history cache', async () => {
    const session = makeSession();
    const registry = new SessionHistoryAccessRegistry();
    const res = makeMockRes();
    await handleSessionHistoryGet(
      makeMockReq('/api/sessions/sess-pb/history?cache=prefer'),
      res.res,
      session.sessionId,
      makeBaseDeps(session, {
        accessRegistry: registry,
        historyCache: {
          read: vi.fn(async () => ({
            ok: true,
            scope: 'chat',
            cacheHit: true,
            hasMore: false,
            messages: [
              {
                messageId: 'om_cache_protected',
                msgType: 'text',
                content: PROTECTED_RESULT_PLACEHOLDER,
                protectedRedacted: true,
                parts: [{ type: 'image', imageKey: 'img_v3_cache_secret' }],
              },
              {
                messageId: 'om_cache_fenced',
                msgType: 'text',
                content: PROTECTED_RESULT_PLACEHOLDER,
                protectionFence: true,
                parts: [{ type: 'text', text: PROTECTED_RESULT_PLACEHOLDER }],
              },
              {
                messageId: 'om_cache_open',
                msgType: 'image',
                content: '[image]',
                parts: [{ type: 'image', imageKey: 'img_v3_cache_public' }],
              },
            ],
          })),
        } as any,
      }),
    );

    expect(res.status).toBe(200);
    expect(registry.hasMessage(session.sessionId, session.chatId, 'om_cache_protected')).toBe(false);
    expect(registry.getResource(session.sessionId, session.chatId, 'om_cache_protected', 'img_v3_cache_secret')).toBeUndefined();
    expect(registry.hasMessage(session.sessionId, session.chatId, 'om_cache_fenced')).toBe(false);
    expect(registry.hasMessage(session.sessionId, session.chatId, 'om_cache_open')).toBe(true);
    expect(registry.getResource(session.sessionId, session.chatId, 'om_cache_open', 'img_v3_cache_public')).toEqual({
      fallbackMessageIds: [],
    });
  });

  it('falls back to default ProtectedResultStore in /history/cards and probes both structuredContent and resolved.text', async () => {
    const session = makeSession();
    const store = new ProtectedResultStore(tempDataDir);
    const ctx = makeProtectionContext({ chatId: session.chatId, appId: session.larkAppId! });
    store.begin(ctx, 'dlv_cards_default', 'f'.repeat(64));
    store.update(ctx, 'dlv_cards_default', { message: { messageId: 'om_card_default_secret', kind: 'primary' } });
    store.update(ctx, 'dlv_cards_default', { resource: 'img_v3_aside_secret_key' });
    store.update(ctx, 'dlv_cards_default', { status: 'delivered' });

    const registry = new SessionHistoryAccessRegistry();
    registry.recordMessages(session.sessionId, session.chatId, [
      'om_card_default_secret',
      'om_card_aside_carrier',
      'om_card_public_ok',
    ]);
    snapshotsToClean.push('om_card_default_secret', 'om_card_aside_carrier', 'om_card_public_ok');

    const resolveSpy = vi.fn(async (_appId: string, mid: string) => {
      if (mid === 'om_card_default_secret') {
        return {
          text: 'secret summary',
          structuredContent: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'DEFAULT_STORE_SECRET_CARD' }] } }),
        };
      }
      if (mid === 'om_card_aside_carrier') {
        // B-side structuredContent looks innocuous, but A-side resolved.text carries a protected resource key.
        return {
          text: 'Attachment ref img_v3_aside_secret_key inside A-side summary',
          structuredContent: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'INNOCUOUS_B_SIDE' }] } }),
        };
      }
      return {
        text: 'public summary',
        structuredContent: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'PUBLIC_HYDRATED_CARD' }] } }),
      };
    });

    // Deliberately omit both redactCardMessage and redactMessage to verify default fallback.
    const res = makeMockRes();
    await handleSessionHistoryCardsGet(
      makeMockReq('/api/sessions/sess-pb/history/cards?messageIds=om_card_default_secret,om_card_aside_carrier,om_card_public_ok'),
      res.res,
      session.sessionId,
      makeBaseDeps(session, {
        accessRegistry: registry,
        resolveMergedCardContent: resolveSpy as any,
      }),
    );

    expect(res.status).toBe(200);
    const map = res.json().cardsByMessageId;
    expect(map.om_card_default_secret).toBeUndefined();
    expect(map.om_card_aside_carrier).toBeUndefined();
    expect(map.om_card_public_ok?.card?.schema).toBe('2.0');
    expect(JSON.stringify(map)).not.toContain('DEFAULT_STORE_SECRET_CARD');
    expect(JSON.stringify(map)).not.toContain('img_v3_aside_secret_key');
    expect(JSON.stringify(map)).not.toContain('INNOCUOUS_B_SIDE');
    expect(getCardSnapshotEntry('om_card_default_secret')).toBeUndefined();
    expect(getCardSnapshotEntry('om_card_aside_carrier')).toBeUndefined();
    expect(getCardSnapshotEntry('om_card_public_ok')).toBeDefined();
  });

  it('falls back to deps.redactMessage when deps.redactCardMessage is omitted and fails closed if A-side probe throws', async () => {
    const session = makeSession();
    const registry = new SessionHistoryAccessRegistry();
    registry.recordMessages(session.sessionId, session.chatId, ['om_card_fb_redact', 'om_card_aside_throw']);
    snapshotsToClean.push('om_card_fb_redact', 'om_card_aside_throw');

    const redactMessage = vi.fn((raw: { message_id: string; msg_type: string; body: { content: string } }) => {
      if (raw.message_id === 'om_card_fb_redact' && raw.msg_type === 'text' && raw.body.content.includes('A_SIDE_SECRET')) {
        return { msg_type: 'text', body: { content: JSON.stringify({ text: PROTECTED_RESULT_PLACEHOLDER }) } };
      }
      if (raw.message_id === 'om_card_aside_throw' && raw.msg_type === 'text') {
        throw new Error('redactor boom on A-side');
      }
      return raw;
    });

    const res = makeMockRes();
    await handleSessionHistoryCardsGet(
      makeMockReq('/api/sessions/sess-pb/history/cards?messageIds=om_card_fb_redact,om_card_aside_throw'),
      res.res,
      session.sessionId,
      makeBaseDeps(session, {
        accessRegistry: registry,
        redactMessage: redactMessage as any,
        resolveMergedCardContent: vi.fn(async (_appId: string, mid: string) => ({
          text: mid === 'om_card_fb_redact' ? 'A_SIDE_SECRET' : 'triggers A-side throw',
          structuredContent: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'safe B' }] } }),
        })) as any,
      }),
    );

    expect(res.status).toBe(200);
    expect(res.json().cardsByMessageId).toEqual({});
    expect(getCardSnapshotEntry('om_card_fb_redact')).toBeUndefined();
    expect(getCardSnapshotEntry('om_card_aside_throw')).toBeUndefined();
  });
});

describe('session history protected-result boundary: media proxy route', () => {
  it('blocks pre-whitelisted protected media via default ProtectedResultStore without invoking downloader', async () => {
    const session = makeSession();
    const store = new ProtectedResultStore(tempDataDir);
    const ctx = makeProtectionContext({ chatId: session.chatId, appId: session.larkAppId! });
    store.begin(ctx, 'dlv_media_block', '1'.repeat(64));
    store.update(ctx, 'dlv_media_block', { message: { messageId: 'om_media_secret', kind: 'primary' } });
    store.update(ctx, 'dlv_media_block', { resource: 'img_v3_media_secret_res' });
    store.update(ctx, 'dlv_media_block', { status: 'delivered' });

    const registry = new SessionHistoryAccessRegistry();
    // Simulate keys already recorded in the registry before protection enforcement.
    registry.recordResource(session.sessionId, session.chatId, 'om_media_secret', 'img_v3_any_key', []);
    registry.recordResource(session.sessionId, session.chatId, 'om_media_other_msg', 'img_v3_media_secret_res', []);
    registry.recordResource(session.sessionId, session.chatId, 'om_media_public', 'img_v3_media_public', []);

    const downloadSpy = vi.fn(async (_appId, _mid, _key, _type, savePath) => {
      writeFileSync(savePath, VALID_PNG);
    });
    const deps = makeBaseDeps(session, {
      accessRegistry: registry,
      downloadMessageResource: downloadSpy as any,
    });

    // Protected by messageId -> 403
    const byMsgRes = makeMockRes();
    await handleSessionHistoryMediaGet(
      makeMockReq('/api/sessions/sess-pb/media/om_media_secret/img_v3_any_key?type=image'),
      byMsgRes.res,
      session.sessionId,
      'om_media_secret',
      'img_v3_any_key',
      deps,
    );
    expect(byMsgRes.status).toBe(403);
    expect(byMsgRes.json()).toEqual({ ok: false, error: 'protected_result_resource_read_denied' });

    // Protected by resourceKey -> 403
    const byKeyRes = makeMockRes();
    await handleSessionHistoryMediaGet(
      makeMockReq('/api/sessions/sess-pb/media/om_media_other_msg/img_v3_media_secret_res?type=image'),
      byKeyRes.res,
      session.sessionId,
      'om_media_other_msg',
      'img_v3_media_secret_res',
      deps,
    );
    expect(byKeyRes.status).toBe(403);
    expect(byKeyRes.json()).toEqual({ ok: false, error: 'protected_result_resource_read_denied' });
    expect(downloadSpy).not.toHaveBeenCalled();

    // Positive control: unprotected media still downloads and serves 200 inline.
    const okRes = makeMockRes();
    await handleSessionHistoryMediaGet(
      makeMockReq('/api/sessions/sess-pb/media/om_media_public/img_v3_media_public?type=image'),
      okRes.res,
      session.sessionId,
      'om_media_public',
      'img_v3_media_public',
      deps,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.body.equals(VALID_PNG)).toBe(true);
    expect(downloadSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks cached media when protection activates later and blocks child media whose outer primaryMessageId is protected', async () => {
    const session = makeSession();
    const store = new ProtectedResultStore(tempDataDir);
    const ctx = makeProtectionContext({ chatId: session.chatId, appId: session.larkAppId! });
    const registry = new SessionHistoryAccessRegistry();
    registry.recordResource(
      session.sessionId,
      session.chatId,
      'om_mf_child_cached',
      'img_v3_cached_then_protected',
      ['om_mf_child_cached'],
      'om_mf_outer_primary',
    );

    const downloadSpy = vi.fn(async (_appId, _mid, _key, _type, savePath) => {
      writeFileSync(savePath, VALID_PNG);
    });
    const deps = makeBaseDeps(session, {
      accessRegistry: registry,
      downloadMessageResource: downloadSpy as any,
    });

    // Warm the media proxy cache before protection is registered.
    const warmRes = makeMockRes();
    await handleSessionHistoryMediaGet(
      makeMockReq('/api/sessions/sess-pb/media/om_mf_child_cached/img_v3_cached_then_protected?type=image'),
      warmRes.res,
      session.sessionId,
      'om_mf_child_cached',
      'img_v3_cached_then_protected',
      deps,
    );
    expect(warmRes.status).toBe(200);
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    // Protect the outer primaryMessageId: subsequent request MUST be denied even though cache is warm.
    store.begin(ctx, 'dlv_outer_now_protected', '2'.repeat(64));
    store.update(ctx, 'dlv_outer_now_protected', { message: { messageId: 'om_mf_outer_primary', kind: 'primary' } });
    store.update(ctx, 'dlv_outer_now_protected', { status: 'delivered' });

    const deniedRes = makeMockRes();
    await handleSessionHistoryMediaGet(
      makeMockReq('/api/sessions/sess-pb/media/om_mf_child_cached/img_v3_cached_then_protected?type=image'),
      deniedRes.res,
      session.sessionId,
      'om_mf_child_cached',
      'img_v3_cached_then_protected',
      deps,
    );
    expect(deniedRes.status).toBe(403);
    expect(deniedRes.json()).toEqual({ ok: false, error: 'protected_result_resource_read_denied' });
    expect(downloadSpy).toHaveBeenCalledTimes(1);
  });

  it('fails closed on assertResourceReadable errors, corrupted store, or protection activated mid-download', async () => {
    const session = makeSession();
    const registry = new SessionHistoryAccessRegistry();
    registry.recordResource(session.sessionId, session.chatId, 'om_media_err', 'img_v3_err', []);

    // 1. Injected assertResourceReadable rejects -> 403 fail-closed
    const rejectRes = makeMockRes();
    await handleSessionHistoryMediaGet(
      makeMockReq('/api/sessions/sess-pb/media/om_media_err/img_v3_err?type=image'),
      rejectRes.res,
      session.sessionId,
      'om_media_err',
      'img_v3_err',
      makeBaseDeps(session, {
        accessRegistry: registry,
        assertResourceReadable: async () => { throw new Error('boom'); },
        downloadMessageResource: vi.fn() as any,
      }),
    );
    expect(rejectRes.status).toBe(403);
    expect(rejectRes.json()).toEqual({ ok: false, error: 'protected_result_resource_read_denied' });

    // 2. Mid-download protection transition -> blocked before response & not cached
    let protectedNow = false;
    const midRes = makeMockRes();
    await handleSessionHistoryMediaGet(
      makeMockReq('/api/sessions/sess-pb/media/om_media_err/img_v3_err?type=image'),
      midRes.res,
      session.sessionId,
      'om_media_err',
      'img_v3_err',
      makeBaseDeps(session, {
        accessRegistry: registry,
        assertResourceReadable: () => {
          if (protectedNow) throw new Error('protected_result_resource_read_denied');
        },
        downloadMessageResource: vi.fn(async (_appId, _mid, _key, _type, savePath) => {
          writeFileSync(savePath, VALID_PNG);
          protectedNow = true;
        }) as any,
      }),
    );
    expect(midRes.status).toBe(403);

    // 3. Untrusted/corrupted default ProtectedResultStore directory -> fail-closed 403
    const store = new ProtectedResultStore(tempDataDir);
    const ctx = makeProtectionContext({ chatId: session.chatId, appId: session.larkAppId! });
    store.begin(ctx, 'dlv_corrupt', '3'.repeat(64));
    const storeDir = join(tempDataDir, 'protected-results-v1');
    chmodSync(storeDir, 0o777);
    try {
      const corruptRes = makeMockRes();
      await handleSessionHistoryMediaGet(
        makeMockReq('/api/sessions/sess-pb/media/om_media_err/img_v3_err?type=image'),
        corruptRes.res,
        session.sessionId,
        'om_media_err',
        'img_v3_err',
        makeBaseDeps(session, {
          accessRegistry: registry,
          downloadMessageResource: vi.fn() as any,
        }),
      );
      expect(corruptRes.status).toBe(403);
    } finally {
      chmodSync(storeDir, 0o700);
    }
  });
});
