import { describe, expect, it, vi } from 'vitest';
import { nativeGroupReadContext, syncNativeGroupThreadContext } from '../src/core/worker-pool.js';
import { executePersonalSubstituteNativeGroupRead } from '../src/core/personal-substitute-native-group-read.js';
import { HOST_HISTORY_TOOL, HOST_QUOTED_TOOL } from '../src/core/plugins/mcp/session-read-tools.js';
import type { DaemonSession } from '../src/core/types.js';

function turn(ownerOpenId: string, updatedAt: string) {
  return {
    updatedAt,
    substituteOwnerPolicy: {
      personalOwner: { openId: ownerOpenId },
      personalBridge: { source: { nativeGroup: true as const } },
    },
  };
}

describe('native group worker read context', () => {
  it('uses the latest accepted owner after an owner switch', () => {
    const ds = {
      session: {
        nativeGroupOwnerOpenId: 'ou_old_owner',
        larkThreadId: 'omt_current',
        replyTargets: {
          old: turn('ou_old_owner', '2026-01-01T00:00:00.000Z'),
          current: turn('ou_new_owner', '2026-02-01T00:00:00.000Z'),
        },
      },
    } as unknown as DaemonSession;
    expect(nativeGroupReadContext(ds)).toEqual({ ownerOpenId: 'ou_new_owner', threadId: 'omt_current' });
  });

  it('retains durable owner and thread identity after every native reply target is pruned', () => {
    const ds = {
      session: {
        nativeGroupSubstitute: true,
        nativeGroupOwnerOpenId: 'ou_current_owner',
        larkThreadId: 'omt_current',
        replyTargets: {},
      },
    } as unknown as DaemonSession;
    expect(nativeGroupReadContext(ds)).toEqual({ ownerOpenId: 'ou_current_owner', threadId: 'omt_current' });
  });

  it('fails closed instead of guessing an owner from a malformed native session', () => {
    const ds = { session: { nativeGroupSubstitute: true, replyTargets: {} } } as unknown as DaemonSession;
    expect(nativeGroupReadContext(ds).ownerOpenId).toBe('');
  });

  it('withholds a malformed native thread history before token or provider access', async () => {
    const ds = {
      scope: 'thread',
      session: {
        nativeGroupSubstitute: true,
        nativeGroupOwnerOpenId: 'ou_current_owner',
        replyTargets: {},
      },
    } as unknown as DaemonSession;
    const nativeGroup = nativeGroupReadContext(ds);
    expect(nativeGroup).toEqual({ ownerOpenId: 'ou_current_owner', threadId: '' });
    const get = vi.fn();
    const resolveToken = vi.fn();
    const result = await executePersonalSubstituteNativeGroupRead({
      tool: HOST_HISTORY_TOOL,
      arguments: {},
      context: {
        sessionId: 'session-native', chatId: 'oc_current', larkAppId: 'cli_native_group', dataDir: '/unused',
        nativeGroup,
      },
      assertCurrent: () => {},
    }, { get, resolveToken });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.text).error.code).toBe('invalid_native_group_context');
    expect(get).not.toHaveBeenCalled();
    expect(resolveToken).not.toHaveBeenCalled();
  });

  it('does not manufacture a thread barrier for an ordinary native group', () => {
    const ds = {
      scope: 'chat',
      session: { nativeGroupSubstitute: true, nativeGroupOwnerOpenId: 'ou_current_owner', replyTargets: {} },
    } as unknown as DaemonSession;
    expect(nativeGroupReadContext(ds)).toEqual({ ownerOpenId: 'ou_current_owner' });
  });

  it('syncs ds.session.larkThreadId and notifies the live worker after a new native-group thread receipt commits (A2)', async () => {
    const sent: unknown[] = [];
    const persist = vi.fn();
    const ds = {
      scope: 'thread',
      worker: { connected: true, send: (msg: unknown) => { sent.push(msg); return true; } },
      session: {
        scope: 'thread',
        nativeGroupSubstitute: true,
        nativeGroupOwnerOpenId: 'ou_current_owner',
        replyTargets: {},
      },
    } as unknown as DaemonSession;

    // Before Turn 1 reply receipt commits: fails closed with empty threadId.
    expect(nativeGroupReadContext(ds)).toEqual({ ownerOpenId: 'ou_current_owner', threadId: '' });

    // Once reconcileNativeThreadReceipt returns the Lark omt_* id, sync updates session, persists, and pushes IPC to live worker.
    expect(syncNativeGroupThreadContext(ds, 'omt_newly_created', persist)).toBe(true);
    expect(ds.session.larkThreadId).toBe('omt_newly_created');
    expect(persist).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([{
      type: 'native_group_context',
      nativeGroupSubstitute: { ownerOpenId: 'ou_current_owner', threadId: 'omt_newly_created' },
    }]);

    // Subsequent worker read immediately queries the frozen thread container & quoted message using only owner user_access_token.
    const nativeGroup = nativeGroupReadContext(ds);
    expect(nativeGroup).toEqual({ ownerOpenId: 'ou_current_owner', threadId: 'omt_newly_created' });
    const get = vi.fn(async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/om_quoted')) {
        return {
          status: 200,
          json: {
            code: 0,
            data: {
              items: [{
                message_id: 'om_quoted',
                chat_id: 'oc_current',
                thread_id: 'omt_newly_created',
                msg_type: 'text',
                create_time: '1787500000000',
                sender: { id: 'ou_colleague', id_type: 'open_id', sender_type: 'user', sender_name: 'Colleague' },
                body: { content: JSON.stringify({ text: 'quoted context in new topic' }) },
              }],
            },
          },
        };
      }
      return {
        status: 200,
        json: {
          code: 0,
          data: {
            items: [{
              message_id: 'om_root',
              chat_id: 'oc_current',
              thread_id: 'omt_newly_created',
              msg_type: 'text',
              create_time: '1787500000000',
              sender: { id: 'ou_colleague', id_type: 'open_id', sender_type: 'user', sender_name: 'Colleague' },
              body: { content: JSON.stringify({ text: 'first turn in topic' }) },
            }],
            has_more: false,
          },
        },
      };
    });
    const resolveToken = vi.fn(async () => ({
      accessToken: 'owner-user-token',
      scopes: ['im:message.group_msg:get_as_user'],
    }));
    const bot = () => ({
      larkAppId: 'cli_native_group',
      larkAppSecret: 'fixture-secret',
      brand: 'feishu' as const,
      openApiBaseUrl: 'https://open.feishu.cn',
    });
    const hist = await executePersonalSubstituteNativeGroupRead({
      tool: HOST_HISTORY_TOOL,
      arguments: {},
      context: {
        sessionId: 'session-native', chatId: 'oc_current', larkAppId: 'cli_native_group', dataDir: '/unused',
        nativeGroup,
      },
      assertCurrent: () => {},
    }, { bot, get, resolveToken });
    expect(hist.isError).not.toBe(true);
    expect(JSON.parse(hist.text)).toMatchObject({ scope: 'thread', threadId: 'omt_newly_created', total: 1 });

    const quotedRes = await executePersonalSubstituteNativeGroupRead({
      tool: HOST_QUOTED_TOOL,
      arguments: { messageIds: 'om_quoted' },
      context: {
        sessionId: 'session-native', chatId: 'oc_current', larkAppId: 'cli_native_group', dataDir: '/unused',
        nativeGroup,
      },
      assertCurrent: () => {},
    }, { bot, get, resolveToken });
    expect(quotedRes.isError).not.toBe(true);
    expect(JSON.parse(quotedRes.text)).toMatchObject({
      messageId: 'om_quoted',
      threadId: 'omt_newly_created',
      content: 'quoted context in new topic',
    });

    // Does not overwrite an already-bound larkThreadId, and rolls back if persist fails.
    expect(syncNativeGroupThreadContext(ds, 'omt_different', persist)).toBe(false);
    expect(ds.session.larkThreadId).toBe('omt_newly_created');
    expect(persist).toHaveBeenCalledTimes(1);

    const failingDs = {
      scope: 'thread',
      session: { scope: 'thread', nativeGroupSubstitute: true, nativeGroupOwnerOpenId: 'ou_current_owner', replyTargets: {} },
    } as unknown as DaemonSession;
    expect(() => syncNativeGroupThreadContext(failingDs, 'omt_retry', () => { throw new Error('sqlite_busy'); })).toThrow('sqlite_busy');
    expect(failingDs.session.larkThreadId).toBeUndefined();

    // Chat-scope native group sessions must never receive a threadId.
    const chatDs = {
      scope: 'chat',
      session: { scope: 'chat', nativeGroupSubstitute: true, nativeGroupOwnerOpenId: 'ou_current_owner', replyTargets: {} },
    } as unknown as DaemonSession;
    expect(syncNativeGroupThreadContext(chatDs, 'omt_ignored', persist)).toBe(false);
    expect(chatDs.session.larkThreadId).toBeUndefined();
  });
});
