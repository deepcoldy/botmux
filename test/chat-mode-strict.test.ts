/**
 * Unit tests for getChatModeStrict (client.ts) — the fail-closed chat-mode
 * resolver behind the private /card gate.
 *
 * Locks two things in particular:
 *  - p2p is detected via chat_mode==='p2p' (NOT chat_type, which is the group's
 *    public/private visibility and is undefined for DMs). Regression guard for
 *    the bug where a DM was misclassified as 'group'.
 *  - on API error / non-zero code the result is 'unknown' (never a guessed
 *    'group'), so privacy-critical callers can fail closed.
 *
 * Run:  pnpm vitest run test/chat-mode-strict.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockRequest = vi.fn();

vi.mock('../src/bot-registry.js', () => ({
  getBotClient: vi.fn(() => ({ request: (...a: any[]) => mockRequest(...a) })),
  getAllBots: vi.fn(() => []),
  getBot: vi.fn(),
  loadBotConfigs: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

import { getChatContext, getChatModeStrict, getChatMode, getChatReadOnlyMetadata, listChatUserMembersPage } from '../src/im/lark/client.js';

const ok = (data: any) => ({ code: 0, msg: 'success', data });

beforeEach(() => {
  mockRequest.mockReset();
});

describe('getChatModeStrict', () => {
  it("classifies a DM as 'p2p' via chat_mode (chat_type is undefined for DMs)", async () => {
    mockRequest.mockResolvedValueOnce(ok({ chat_mode: 'p2p', chat_type: undefined, group_message_type: undefined }));
    expect(await getChatModeStrict('app', 'oc_dm')).toBe('p2p');
  });

  it("classifies a flat private group as 'group'", async () => {
    mockRequest.mockResolvedValueOnce(ok({ chat_mode: 'group', chat_type: 'private', group_message_type: 'chat' }));
    expect(await getChatModeStrict('app', 'oc_g')).toBe('group');
  });

  it("classifies a thread-toggled group (group_message_type='thread') as 'topic'", async () => {
    mockRequest.mockResolvedValueOnce(ok({ chat_mode: 'group', chat_type: 'private', group_message_type: 'thread' }));
    expect(await getChatModeStrict('app', 'oc_t')).toBe('topic');
  });

  it("classifies a legacy chat_mode='topic' group as 'topic'", async () => {
    mockRequest.mockResolvedValueOnce(ok({ chat_mode: 'topic', group_message_type: undefined }));
    expect(await getChatModeStrict('app', 'oc_legacy')).toBe('topic');
  });

  it("does NOT misclassify a DM as 'group' (regression: chat_type was wrongly checked for 'p2p')", async () => {
    mockRequest.mockResolvedValueOnce(ok({ chat_mode: 'p2p', chat_type: undefined }));
    expect(await getChatModeStrict('app', 'oc_dm2')).not.toBe('group');
  });

  it("returns 'unknown' for an empty response body (can't confirm → fail closed)", async () => {
    mockRequest.mockResolvedValueOnce(ok({}));
    expect(await getChatModeStrict('app', 'oc_empty')).toBe('unknown');
  });

  it("returns 'unknown' for an unrecognized chat_mode (future enum value)", async () => {
    mockRequest.mockResolvedValueOnce(ok({ chat_mode: 'super_secret_mode' }));
    expect(await getChatModeStrict('app', 'oc_future')).toBe('unknown');
  });

  it("returns 'unknown' on a non-zero API code (no 'group' fallback)", async () => {
    mockRequest.mockResolvedValueOnce({ code: 99991663, msg: 'rate limited', data: null });
    expect(await getChatModeStrict('app', 'oc_err')).toBe('unknown');
  });

  it("returns 'unknown' when the API call throws", async () => {
    mockRequest.mockRejectedValueOnce(new Error('network down'));
    expect(await getChatModeStrict('app', 'oc_throw')).toBe('unknown');
  });
});

describe('getChatMode (lenient) — routing unaffected by the strict change', () => {
  it("still maps an unconfirmable chat (empty body → strict 'unknown') to 'group'", async () => {
    mockRequest.mockResolvedValueOnce(ok({}));
    // fresh chatId to avoid the module-level cache
    expect(await getChatMode('app', 'oc_lenient_empty')).toBe('group');
  });
});

describe('getChatContext', () => {
  it('reads name, description and mode from one chat.get response', async () => {
    mockRequest.mockResolvedValueOnce(ok({
      name: '  【Pippit】【BUG】测试群  ',
      description: '  https://example.test/issue/detail/123  ',
      chat_mode: 'group',
      group_message_type: 'thread',
    }));

    await expect(getChatContext('app', 'oc_context')).resolves.toEqual({
      chatId: 'oc_context',
      name: '【Pippit】【BUG】测试群',
      description: 'https://example.test/issue/detail/123',
      mode: 'topic',
      fetchStatus: 'ok',
    });
    expect(mockRequest).toHaveBeenCalledOnce();
  });

  it('distinguishes empty metadata from an unavailable response', async () => {
    mockRequest.mockResolvedValueOnce(ok({ chat_mode: 'group', name: '', description: '' }));
    await expect(getChatContext('app', 'oc_empty_context')).resolves.toMatchObject({
      name: null,
      description: null,
      mode: 'group',
      fetchStatus: 'ok',
    });

    mockRequest.mockRejectedValueOnce(new Error('network down'));
    await expect(getChatContext('app', 'oc_unavailable_context')).resolves.toEqual({
      chatId: 'oc_unavailable_context',
      name: null,
      description: null,
      mode: 'unknown',
      fetchStatus: 'unavailable',
    });

    mockRequest.mockResolvedValueOnce(ok({ name: '只有部分字段' }));
    await expect(getChatContext('app', 'oc_incomplete_context')).resolves.toMatchObject({
      name: '只有部分字段',
      mode: 'unknown',
      fetchStatus: 'ok',
    });
  });
});

describe('host-owned current chat reads', () => {
  it('returns strict metadata from one GET and rejects unknown external/mode facts', async () => {
    mockRequest.mockResolvedValueOnce(ok({
      name: '  Current group  ', description: '  Current description  ', chat_mode: 'group', group_message_type: 'thread',
      external: true, user_count: 3, bot_count: 1,
    }));
    await expect(getChatReadOnlyMetadata('app', 'oc_current')).resolves.toEqual({
      name: 'Current group', description: 'Current description', chatMode: 'topic', external: true, userCount: 3, botCount: 1,
    });
    expect(mockRequest).toHaveBeenCalledWith({ method: 'GET', url: '/open-apis/im/v1/chats/oc_current', params: {} });

    mockRequest.mockResolvedValueOnce(ok({ chat_mode: 'group' }));
    await expect(getChatReadOnlyMetadata('app', 'oc_unknown')).rejects.toThrow('chat_read_only_metadata_unknown');
  });

  it('fetches exactly one bounded member page with strict pagination', async () => {
    mockRequest.mockResolvedValueOnce(ok({
      items: [{ member_id: 'ou_one', name: ' One ' }, { member_id: 'ou_two' }], has_more: true, page_token: 'next-token',
    }));
    await expect(listChatUserMembersPage('app', 'oc_current', { limit: 500, pageToken: 'current-token' })).resolves.toEqual({
      members: [{ openId: 'ou_one', name: 'One' }, { openId: 'ou_two' }], nextPageToken: 'next-token',
    });
    expect(mockRequest).toHaveBeenCalledWith({
      method: 'GET', url: '/open-apis/im/v1/chats/oc_current/members',
      params: { member_id_type: 'open_id', page_size: '100', page_token: 'current-token' },
    });

    mockRequest.mockResolvedValueOnce(ok({ items: [], has_more: true, page_token: 'current-token' }));
    await expect(listChatUserMembersPage('app', 'oc_current', { pageToken: 'current-token' })).rejects.toThrow('invalid next page token');
  });
});
