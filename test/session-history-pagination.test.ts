import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = { request: vi.fn() };
vi.mock('../src/bot-registry.js', () => ({
  getBotClient: () => ({ request: (...a: any[]) => mocks.request(...a) }),
  getBotUploadClient: vi.fn(),
  getAllBots: () => [],
  loadBotConfigs: () => [],
  getBot: () => ({ config: { larkAppId: 'cli_test', larkAppSecret: 'test-only', brand: 'feishu' } }),
  formatLarkError: String,
  LarkTransportDisabledError: class extends Error {},
  LARK_REQUEST_TIMEOUT_MS: 10_000,
}));

import {
  InvalidSessionHistoryCursorError,
  listSessionMessagesPage,
} from '../src/im/lark/client.js';

import { clearSessionHistoryThreadIdCache } from '../src/im/lark/session-history-thread-cache.js';

const MESSAGE_LIST_URL = '/open-apis/im/v1/messages';

function textMessage(messageId: string, rootId?: string) {
  return {
    message_id: messageId,
    chat_id: 'oc_chat_a',
    ...(rootId ? { root_id: rootId } : {}),
    msg_type: 'text',
    create_time: messageId === 'om_new' ? '200' : '100',
    body: { content: '{"text":"history"}' },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearSessionHistoryThreadIdCache();
});

describe('session history cursor binding', () => {
  it('reuses chat fallback selection when a later root lookup would recover the thread', async () => {
    let rootLookups = 0;
    const listParams: any[] = [];
    mocks.request.mockImplementation(async ({ url, params }: any) => {
      if (url === `${MESSAGE_LIST_URL}/om_root`) {
        rootLookups++;
        throw new Error('temporary root lookup failure');
      }
      if (url === MESSAGE_LIST_URL) {
        listParams.push(params);
        const older = Boolean(params.page_token);
        return {
          code: 0,
          data: {
            items: [
              textMessage(older ? 'om_old' : 'om_new', 'om_root'),
              textMessage('om_foreign', 'om_other'),
            ],
            has_more: !older,
            page_token: older ? undefined : 'upstream-chat-cursor',
          },
        };
      }
      throw new Error(`unexpected request ${url}`);
    });

    const options = { scope: 'thread' as const, chatId: 'oc_chat_a', rootMessageId: 'om_root', limit: 1 };
    const first = await listSessionMessagesPage('cli_test', options);
    expect(first.pageToken).toBeDefined();
    expect(first.pageToken).not.toBe('upstream-chat-cursor');
    expect(rootLookups).toBe(1);

    const second = await listSessionMessagesPage('cli_test', { ...options, pageToken: first.pageToken });
    // The old implementation performed a second lookup and could select omt_*
    // while still presenting upstream-chat-cursor to that different container.
    expect(rootLookups).toBe(1);
    expect(second.messages.map(m => m.message_id)).toEqual(['om_old']);
    expect(listParams.map(p => [p.container_id_type, p.container_id, p.page_token])).toEqual([
      ['chat', 'oc_chat_a', undefined],
      ['chat', 'oc_chat_a', 'upstream-chat-cursor'],
    ]);
  });

  it('reuses a native thread container without re-resolving the root', async () => {
    let rootLookups = 0;
    const listParams: any[] = [];
    mocks.request.mockImplementation(async ({ url, params }: any) => {
      if (url === `${MESSAGE_LIST_URL}/om_root`) {
        rootLookups++;
        return { code: 0, data: { items: [{ thread_id: 'omt_topic_a' }] } };
      }
      if (url === MESSAGE_LIST_URL) {
        listParams.push(params);
        const older = Boolean(params.page_token);
        return {
          code: 0,
          data: {
            items: [textMessage(older ? 'om_old' : 'om_new')],
            has_more: !older,
            page_token: older ? undefined : 'upstream-thread-cursor',
          },
        };
      }
      throw new Error(`unexpected request ${url}`);
    });

    const options = { scope: 'thread' as const, chatId: 'oc_chat_a', rootMessageId: 'om_root', limit: 1 };
    const first = await listSessionMessagesPage('cli_test', options);
    const second = await listSessionMessagesPage('cli_test', { ...options, pageToken: first.pageToken });
    expect(rootLookups).toBe(1);
    expect(first.threadId).toBe('omt_topic_a');
    expect(second.threadId).toBe('omt_topic_a');
    expect(listParams.map(p => [p.container_id_type, p.container_id, p.page_token])).toEqual([
      ['thread', 'omt_topic_a', undefined],
      ['thread', 'omt_topic_a', 'upstream-thread-cursor'],
    ]);
  });

  it('returns a binding for the latest upstream cursor after multiple provider pages', async () => {
    let rootLookups = 0;
    const listParams: any[] = [];
    mocks.request.mockImplementation(async ({ url, params }: any) => {
      if (url === `${MESSAGE_LIST_URL}/om_root`) {
        rootLookups++;
        return { code: 0, data: { items: [{ thread_id: 'omt_topic_a' }] } };
      }
      if (url !== MESSAGE_LIST_URL) throw new Error(`unexpected request ${url}`);
      listParams.push(params);
      if (!params.page_token) {
        return {
          code: 0,
          data: { items: Array.from({ length: 50 }, () => textMessage('om_new')), has_more: true, page_token: 'upstream-2' },
        };
      }
      if (params.page_token === 'upstream-2') {
        return {
          code: 0,
          data: { items: Array.from({ length: 50 }, () => textMessage('om_old')), has_more: true, page_token: 'upstream-3' },
        };
      }
      return {
        code: 0,
        data: { items: [textMessage('om_oldest')], has_more: false },
      };
    });
    const options = { scope: 'thread' as const, chatId: 'oc_chat_a', rootMessageId: 'om_root', limit: 100 };
    const first = await listSessionMessagesPage('cli_test', options);
    expect(first.messages).toHaveLength(100);
    const second = await listSessionMessagesPage('cli_test', { ...options, pageToken: first.pageToken });
    expect(second.messages.map(m => m.message_id)).toEqual(['om_oldest']);
    expect(rootLookups).toBe(1);
    expect(listParams.map(p => p.page_token)).toEqual([undefined, 'upstream-2', 'upstream-3']);
  });

  it('rejects tampering and cross-app/chat/root replay before any network request', async () => {
    mocks.request.mockImplementation(async ({ url }: any) => {
      if (url === `${MESSAGE_LIST_URL}/om_root`) {
        return { code: 0, data: { items: [{ thread_id: 'omt_topic_a' }] } };
      }
      if (url === MESSAGE_LIST_URL) {
        return {
          code: 0,
          data: { items: [textMessage('om_new')], has_more: true, page_token: 'upstream-cursor' },
        };
      }
      throw new Error(`unexpected request ${url}`);
    });
    const options = { scope: 'thread' as const, chatId: 'oc_chat_a', rootMessageId: 'om_root', limit: 1 };
    const first = await listSessionMessagesPage('cli_test', options);
    const token = first.pageToken!;
    const forged = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    const callsBeforeAttacks = mocks.request.mock.calls.length;

    await expect(listSessionMessagesPage('cli_test', { ...options, pageToken: forged }))
      .rejects.toBeInstanceOf(InvalidSessionHistoryCursorError);
    await expect(listSessionMessagesPage('cli_other', { ...options, pageToken: token }))
      .rejects.toBeInstanceOf(InvalidSessionHistoryCursorError);
    await expect(listSessionMessagesPage('cli_test', { ...options, chatId: 'oc_chat_b', pageToken: token }))
      .rejects.toBeInstanceOf(InvalidSessionHistoryCursorError);
    await expect(listSessionMessagesPage('cli_test', { ...options, rootMessageId: 'om_other', pageToken: token }))
      .rejects.toBeInstanceOf(InvalidSessionHistoryCursorError);
    expect(mocks.request.mock.calls.length).toBe(callsBeforeAttacks);
  });

  it('keeps chat-scope cursors usable when a legacy session record retains a root id', async () => {
    const listParams: any[] = [];
    mocks.request.mockImplementation(async ({ url, params }: any) => {
      if (url !== MESSAGE_LIST_URL) throw new Error(`unexpected request ${url}`);
      listParams.push(params);
      const older = Boolean(params.page_token);
      return {
        code: 0,
        data: {
          items: [textMessage(older ? 'om_old' : 'om_new')],
          has_more: !older,
          page_token: older ? undefined : 'upstream-chat-cursor',
        },
      };
    });
    const options = {
      scope: 'chat' as const,
      chatId: 'oc_chat_a',
      rootMessageId: 'om_legacy_root_that_chat_scope_ignores',
      limit: 1,
    };
    const first = await listSessionMessagesPage('cli_test', options);
    const second = await listSessionMessagesPage('cli_test', { ...options, pageToken: first.pageToken });
    expect(second.messages.map(m => m.message_id)).toEqual(['om_old']);
    expect(listParams.map(p => p.container_id_type)).toEqual(['chat', 'chat']);
  });

  it('uses one provider page for limit=25 and reuses the successful root mapping on another first-page open', async () => {
    let rootLookups = 0;
    const listParams: any[] = [];
    mocks.request.mockImplementation(async ({ url, params }: any) => {
      if (url === `${MESSAGE_LIST_URL}/om_root`) {
        rootLookups += 1;
        return { code: 0, data: { items: [{ thread_id: 'omt_topic_a' }] } };
      }
      if (url !== MESSAGE_LIST_URL) throw new Error(`unexpected request ${url}`);
      listParams.push(params);
      return {
        code: 0,
        data: { items: [textMessage('om_new')], has_more: false },
      };
    });
    const options = { scope: 'thread' as const, chatId: 'oc_chat_a', rootMessageId: 'om_root', limit: 25 };
    await listSessionMessagesPage('cli_test', options);
    await listSessionMessagesPage('cli_test', options);
    expect(rootLookups).toBe(1);
    expect(listParams).toHaveLength(2);
    expect(listParams.every(params => params.page_size === 25 && params.container_id === 'omt_topic_a')).toBe(true);
  });

  it('retries a failed root lookup instead of caching the chat fallback', async () => {
    let rootLookups = 0;
    const containers: string[] = [];
    mocks.request.mockImplementation(async ({ url, params }: any) => {
      if (url === `${MESSAGE_LIST_URL}/om_root`) {
        rootLookups += 1;
        if (rootLookups === 1) throw new Error('temporary');
        return { code: 0, data: { items: [{ thread_id: 'omt_recovered' }] } };
      }
      if (url !== MESSAGE_LIST_URL) throw new Error(`unexpected request ${url}`);
      containers.push(params.container_id_type);
      return {
        code: 0,
        data: { items: [textMessage('om_new', 'om_root')], has_more: false },
      };
    });
    const options = { scope: 'thread' as const, chatId: 'oc_chat_a', rootMessageId: 'om_root', limit: 25 };
    await listSessionMessagesPage('cli_test', options);
    await listSessionMessagesPage('cli_test', options);
    expect(rootLookups).toBe(2);
    expect(containers).toEqual(['chat', 'thread']);
  });
});
