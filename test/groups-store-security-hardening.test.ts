/**
 * Security and reliability hardening behavior tests for groups-store.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  larkGet: vi.fn(),
  listChatBotMembers: vi.fn(),
  knownBotAppIds: vi.fn(),
  listOnlineDaemons: vi.fn(),
  fetchDaemonIpc: vi.fn(),
  chatCreate: vi.fn(),
  chatUpdate: vi.fn(),
  chatDelete: vi.fn(),
  chatLink: vi.fn(),
  chatMembersCreate: vi.fn(),
  chatMembersDelete: vi.fn(),
  chatManagersAdd: vi.fn(),
  clientRequest: vi.fn(),
  getBot: vi.fn(),
  getOwnerOpenId: vi.fn(),
}));

vi.mock('../src/config.js', () => ({
  config: { session: { dataDir: '/virtual-test-data' } },
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: (...args: unknown[]) => mocks.getBot(...args),
  getOwnerOpenId: (...args: unknown[]) => mocks.getOwnerOpenId(...args),
  getBotClient: () => ({
    request: (...args: unknown[]) => mocks.clientRequest(...args),
    im: {
      v1: {
        chat: {
          create: (...args: unknown[]) => mocks.chatCreate(...args),
          update: (...args: unknown[]) => mocks.chatUpdate(...args),
          delete: (...args: unknown[]) => mocks.chatDelete(...args),
          link: (...args: unknown[]) => mocks.chatLink(...args),
        },
        chatMembers: {
          create: (...args: unknown[]) => mocks.chatMembersCreate(...args),
          delete: (...args: unknown[]) => mocks.chatMembersDelete(...args),
        },
        chatManagers: {
          addManagers: (...args: unknown[]) => mocks.chatManagersAdd(...args),
        },
      },
    },
  }),
}));

vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return {
    ...actual,
    larkGet: (...args: unknown[]) => mocks.larkGet(...args),
    listChatBotMembers: (...args: unknown[]) => mocks.listChatBotMembers(...args),
  };
});

vi.mock('../src/services/known-bot-app-ids.js', () => ({
  knownBotAppIds: (...args: unknown[]) => mocks.knownBotAppIds(...args),
}));

vi.mock('../src/utils/daemon-discovery.js', () => ({
  listOnlineDaemons: (...args: unknown[]) => mocks.listOnlineDaemons(...args),
}));

vi.mock('../src/core/daemon-ipc-auth.js', () => ({
  fetchDaemonIpc: (...args: unknown[]) => mocks.fetchDaemonIpc(...args),
}));

import {
  addBotToChat,
  addChatManagers,
  addUsersToChatByOpenId,
  addUsersToChatByUnionId,
  autoInviteOwnerOnGroupJoin,
  botInChat,
  botProvablyOwnsChat,
  createChat,
  createChatWithUuid,
  deleteChat,
  disbandChat,
  getChatBotCount,
  getChatName,
  getChatOwner,
  getChatShareLink,
  isInChat,
  isPermanentChatManagerErrorCode,
  leaveChat,
  listChatMemberDisplays,
  listChats,
  probeChatGone,
  probeChatRetained,
  proveLocalBotOnlyChat,
  renameChat,
  transferChatOwner,
} from '../src/services/groups-store.js';

const APP = 'cli_current';
const CHAT = 'oc_valid_1';

function ipcInChat(inChat: boolean) {
  return { ok: true, json: async () => ({ inChat }) };
}

function axiosError(status: number, code: number, msg = 'denied'): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    code: 'ERR_BAD_REQUEST',
    response: { status, data: { code, msg } },
  });
}

function expectNoOutboundCalls() {
  expect(mocks.larkGet).not.toHaveBeenCalled();
  expect(mocks.listChatBotMembers).not.toHaveBeenCalled();
  expect(mocks.fetchDaemonIpc).not.toHaveBeenCalled();
  expect(mocks.chatCreate).not.toHaveBeenCalled();
  expect(mocks.chatUpdate).not.toHaveBeenCalled();
  expect(mocks.chatDelete).not.toHaveBeenCalled();
  expect(mocks.chatLink).not.toHaveBeenCalled();
  expect(mocks.chatMembersCreate).not.toHaveBeenCalled();
  expect(mocks.chatMembersDelete).not.toHaveBeenCalled();
  expect(mocks.chatManagersAdd).not.toHaveBeenCalled();
  expect(mocks.clientRequest).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getBot.mockReturnValue({ config: {} });
  mocks.getOwnerOpenId.mockReturnValue('ou_owner_1');
  mocks.listChatBotMembers.mockResolvedValue([]);
});

describe('proveLocalBotOnlyChat: IPC port collision and validation gate', () => {
  const threeBotChat = {
    chat_mode: 'group',
    chat_status: 'normal',
    bot_count: '3',
    agent_count: '0',
  };

  function setupMultiBotChat(botCount = '3') {
    mocks.larkGet.mockImplementation(async (_client: unknown, path: string) => {
      if (path.endsWith('/members/is_in_chat')) {
        return { code: 0, data: { is_in_chat: true } };
      }
      return { code: 0, data: { ...threeBotChat, bot_count: botCount } };
    });
    mocks.knownBotAppIds.mockReturnValue(new Set([APP, 'cli_peer_a', 'cli_peer_b']));
    mocks.fetchDaemonIpc.mockResolvedValue(ipcInChat(true));
  }

  it('rejects peer-to-peer shared ipcPort collision before making any peer IPC call', async () => {
    setupMultiBotChat('3');
    mocks.listOnlineDaemons.mockReturnValue([
      { larkAppId: 'cli_peer_a', ipcPort: 4101 },
      { larkAppId: 'cli_peer_b', ipcPort: 4101 },
    ]);

    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toEqual({
      ok: false,
      reason: 'multi_bot_unverified',
    });
    expect(mocks.fetchDaemonIpc).not.toHaveBeenCalled();
  });

  it('rejects peer-to-self shared ipcPort collision before making any peer IPC call', async () => {
    setupMultiBotChat('2');
    mocks.listOnlineDaemons.mockReturnValue([
      { larkAppId: APP, ipcPort: 4100 },
      { larkAppId: 'cli_peer_a', ipcPort: 4100 },
    ]);

    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toEqual({
      ok: false,
      reason: 'multi_bot_unverified',
    });
    expect(mocks.fetchDaemonIpc).not.toHaveBeenCalled();
  });

  it('rejects an unknown daemon claiming the same ipcPort as a known peer', async () => {
    setupMultiBotChat('2');
    mocks.listOnlineDaemons.mockReturnValue([
      { larkAppId: 'cli_peer_a', ipcPort: 4101 },
      { larkAppId: 'cli_untrusted_other', ipcPort: 4101 },
    ]);

    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toEqual({
      ok: false,
      reason: 'multi_bot_unverified',
    });
    expect(mocks.fetchDaemonIpc).not.toHaveBeenCalled();
  });

  it.each([
    ['port 0', 0],
    ['negative port', -1],
    ['port above 65535', 65_536],
    ['large out-of-range port', 70_000],
    ['non-integer port', 4101.5],
    ['NaN port', Number.NaN],
    ['Infinity port', Number.POSITIVE_INFINITY],
  ])('rejects invalid peer ipcPort (%s) without calling peer IPC', async (_label, badPort) => {
    setupMultiBotChat('2');
    mocks.listOnlineDaemons.mockReturnValue([
      { larkAppId: 'cli_peer_a', ipcPort: badPort },
    ]);

    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toEqual({
      ok: false,
      reason: 'multi_bot_unverified',
    });
    expect(mocks.fetchDaemonIpc).not.toHaveBeenCalled();
  });

  it('accepts distinct valid loopback ports when all peers verify membership', async () => {
    setupMultiBotChat('3');
    mocks.listOnlineDaemons.mockReturnValue([
      { larkAppId: APP, ipcPort: 4100 },
      { larkAppId: 'cli_peer_a', ipcPort: 4101 },
      { larkAppId: 'cli_peer_b', ipcPort: 4102 },
    ]);

    const proof = await proveLocalBotOnlyChat(APP, CHAT);
    expect(proof).toEqual({
      ok: true,
      multiBot: true,
      onlinePeers: [
        { larkAppId: 'cli_peer_a', ipcPort: 4101 },
        { larkAppId: 'cli_peer_b', ipcPort: 4102 },
      ],
    });
    expect(mocks.fetchDaemonIpc).toHaveBeenCalledTimes(2);
  });
});

describe('chatId path traversal and endpoint injection protection', () => {
  const maliciousChatIds = [
    '',
    '   ',
    '.',
    '..',
    '../messages/om_123',
    'oc_1/members?member_id_type=app_id#',
    'oc_1?foo=bar',
    'oc_1#frag',
    'oc_1%2f..',
    'oc_1\\members',
    'oc_1\n',
    'oc_1\x00',
    ' oc_1 ',
  ];

  it.each(maliciousChatIds)('blocks malicious chatId %j across all read/probe and mutating wrappers with zero network calls', async (badId) => {
    vi.clearAllMocks();

    expect(await isInChat(APP, badId)).toBe(false);
    expect(await botInChat(APP, badId)).toBeUndefined();
    expect(await probeChatGone(APP, badId)).toBeUndefined();
    expect(await probeChatRetained(APP, badId)).toBeUndefined();
    expect(await getChatBotCount(APP, badId)).toBeUndefined();
    expect(await getChatName(APP, badId)).toBeUndefined();
    expect(await getChatOwner(APP, badId)).toBeUndefined();
    expect(await botProvablyOwnsChat(APP, badId)).toBe(false);
    expect(await proveLocalBotOnlyChat(APP, badId)).toEqual({ ok: false, reason: 'not_bot_owned' });
    await expect(listChatMemberDisplays(APP, badId)).rejects.toThrow('Invalid chatId');

    expect(await renameChat(APP, badId, 'Safe Name')).toEqual({
      ok: false,
      error: 'lark_api_error',
      detail: 'Invalid chatId',
      newName: 'Safe Name',
    });
    expect(await transferChatOwner(APP, badId, 'ou_new_owner')).toEqual({ ok: false, error: 'invalid chatId' });
    expect(await addChatManagers(APP, badId, ['ou_mgr_1'])).toEqual({ ok: false, error: 'invalid chatId' });
    expect(await deleteChat(APP, badId)).toEqual({ ok: false, error: 'invalid chatId' });
    expect(await getChatShareLink(APP, badId)).toEqual({ ok: false, error: 'invalid chatId' });
    expect(await disbandChat(APP, badId)).toEqual({ ok: false, error: 'invalid chatId' });
    expect(await leaveChat(APP, badId)).toEqual({ ok: false, error: 'invalid chatId' });
    expect(await addBotToChat(APP, badId, ['cli_peer_a'])).toEqual([
      { id: 'cli_peer_a', ok: false, error: 'invalid chatId', outcome: 'rejected' },
    ]);
    expect(await addUsersToChatByUnionId(APP, badId, ['on_user_1'])).toEqual({ invalidUserIds: ['on_user_1'] });
    expect(await addUsersToChatByOpenId(APP, badId, ['ou_user_1'])).toEqual({ invalidUserIds: ['ou_user_1'] });
    expect(await autoInviteOwnerOnGroupJoin(APP, badId, 'ou_other')).toBe('failed');

    expectNoOutboundCalls();
  });

  it('allows normal valid chatIds through to the Lark API', async () => {
    mocks.larkGet.mockResolvedValueOnce({ code: 0, data: { name: 'Team Room' } });
    await expect(getChatName(APP, CHAT)).resolves.toBe('Team Room');
    expect(mocks.larkGet).toHaveBeenCalledTimes(1);
  });
});

describe('pagination DoS and OOM protection', () => {
  it('listChats fails closed on self-loop cursor without looping infinitely', async () => {
    mocks.larkGet
      .mockResolvedValueOnce({
        code: 0,
        data: { items: [{ chat_id: 'oc_1', chat_status: 'normal' }], has_more: true, page_token: 'tok_loop' },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: { items: [{ chat_id: 'oc_1', chat_status: 'normal' }], has_more: true, page_token: 'tok_loop' },
      });

    await expect(listChats(APP)).rejects.toThrow('Invalid chats pagination cursor');
    expect(mocks.larkGet).toHaveBeenCalledTimes(2);
  });

  it('listChats fails closed on A-B-A cyclic cursor', async () => {
    mocks.larkGet
      .mockResolvedValueOnce({
        code: 0,
        data: { items: [{ chat_id: 'oc_1', chat_status: 'normal' }], has_more: true, page_token: 'tok_a' },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: { items: [{ chat_id: 'oc_2', chat_status: 'normal' }], has_more: true, page_token: 'tok_b' },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: { items: [{ chat_id: 'oc_3', chat_status: 'normal' }], has_more: true, page_token: 'tok_a' },
      });

    await expect(listChats(APP)).rejects.toThrow('Invalid chats pagination cursor');
    expect(mocks.larkGet).toHaveBeenCalledTimes(3);
  });

  it.each([undefined, '', '   ', 123])('listChats fails closed when has_more is true with invalid cursor %j', async (badCursor) => {
    mocks.larkGet.mockResolvedValueOnce({
      code: 0,
      data: { items: [{ chat_id: 'oc_1', chat_status: 'normal' }], has_more: true, page_token: badCursor },
    });

    await expect(listChats(APP)).rejects.toThrow('Invalid chats pagination cursor');
    expect(mocks.larkGet).toHaveBeenCalledTimes(1);
  });

  it('listChats bounds pagination at 100 pages even with distinct endless cursors', async () => {
    let page = 0;
    mocks.larkGet.mockImplementation(async () => {
      page += 1;
      return {
        code: 0,
        data: {
          items: [{ chat_id: `oc_page_${page}`, chat_status: 'normal' }],
          has_more: true,
          page_token: `cursor_${page}`,
        },
      };
    });

    const chats = await listChats(APP);
    expect(mocks.larkGet).toHaveBeenCalledTimes(100);
    expect(chats).toHaveLength(100);
  });

  it('listChats deduplicates repeated chat_ids across pages and skips invalid chat_id items', async () => {
    mocks.larkGet
      .mockResolvedValueOnce({
        code: 0,
        data: {
          items: [
            { chat_id: 'oc_dup', name: 'First', chat_status: 'normal' },
            { chat_id: '../evil', name: 'Traversal', chat_status: 'normal' },
            { chat_id: '', name: 'Empty', chat_status: 'normal' },
            null,
          ],
          has_more: true,
          page_token: 'p2',
        },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: {
          items: [
            { chat_id: 'oc_dup', name: 'Second Copy', chat_status: 'normal' },
            { chat_id: 'oc_second', name: 'Second', chat_status: 'normal' },
          ],
          has_more: false,
        },
      });

    const chats = await listChats(APP);
    expect(chats.map(c => c.chatId)).toEqual(['oc_dup', 'oc_second']);
    expect(chats[0]?.name).toBe('First');
  });

  it.each([undefined, null, {}])('listChats fails closed on missing code response %j', async (badRes) => {
    mocks.larkGet.mockResolvedValueOnce(badRes);
    await expect(listChats(APP)).rejects.toThrow(/Failed to list chats/);
  });

  it('listChatMemberDisplays without pageTimeoutMs breaks immediately on cyclic cursor instead of firing 20 requests', async () => {
    mocks.larkGet
      .mockResolvedValueOnce({
        code: 0,
        data: { items: [{ member_id: 'ou_1', name: 'User 1', member_type: 'user' }], has_more: true, page_token: 'cur_a' },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: { items: [{ member_id: 'ou_2', name: 'User 2', member_type: 'user' }], has_more: true, page_token: 'cur_b' },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: { items: [{ member_id: 'ou_2', name: 'User 2', member_type: 'user' }], has_more: true, page_token: 'cur_a' },
      });

    const members = await listChatMemberDisplays(APP, CHAT);
    expect(mocks.larkGet).toHaveBeenCalledTimes(3);
    expect(members.map(m => m.openId)).toEqual(['ou_1', 'ou_2']);
  });

  it('listChatMemberDisplays without pageTimeoutMs breaks on blank cursor and rejects missing-code responses', async () => {
    mocks.larkGet.mockResolvedValueOnce({
      code: 0,
      data: { items: [{ member_id: 'ou_1', name: 'User 1', member_type: 'user' }], has_more: true, page_token: '   ' },
    });
    const members = await listChatMemberDisplays(APP, CHAT);
    expect(mocks.larkGet).toHaveBeenCalledTimes(1);
    expect(members).toHaveLength(1);

    mocks.larkGet.mockResolvedValueOnce({});
    await expect(listChatMemberDisplays(APP, CHAT)).rejects.toThrow(/Failed to list chat members/);
  });
});

describe('renameChat state machine and error classification', () => {
  it('returns lark_api_error (not terminal bot_not_in_chat) when membership probe fails transiently', async () => {
    mocks.larkGet.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    const timeoutRes = await renameChat(APP, CHAT, 'New Title');
    expect(timeoutRes).toMatchObject({ ok: false, error: 'lark_api_error', newName: 'New Title' });
    expect(mocks.chatUpdate).not.toHaveBeenCalled();

    mocks.larkGet.mockResolvedValueOnce({ code: 99991400, msg: 'rate limited' });
    const rateLimitRes = await renameChat(APP, CHAT, 'New Title');
    expect(rateLimitRes).toMatchObject({ ok: false, error: 'lark_api_error', newName: 'New Title' });
    expect(mocks.chatUpdate).not.toHaveBeenCalled();
  });

  it('still returns bot_not_in_chat when membership probe explicitly reports not in chat', async () => {
    mocks.larkGet.mockResolvedValueOnce({ code: 0, data: { is_in_chat: false } });
    await expect(renameChat(APP, CHAT, 'New Title')).resolves.toEqual({
      ok: false,
      error: 'bot_not_in_chat',
    });
    expect(mocks.chatUpdate).not.toHaveBeenCalled();
  });

  it.each([99991672, 99991663, 232001, 232025, 230001])(
    'extracts Axios response.data.code %d as permission_denied with larkCode',
    async (code) => {
      mocks.larkGet
        .mockResolvedValueOnce({ code: 0, data: { is_in_chat: true } })
        .mockResolvedValueOnce({ code: 0, data: { name: 'Old Title' } });
      mocks.chatUpdate.mockRejectedValueOnce(axiosError(403, code, 'permission error'));

      const res = await renameChat(APP, CHAT, 'New Title');
      expect(res).toMatchObject({
        ok: false,
        error: 'permission_denied',
        oldName: 'Old Title',
        newName: 'New Title',
        larkCode: code,
      });
    },
  );

  it('does not coerce empty-string or null thrown error.code into larkCode=0', async () => {
    for (const badCode of ['', null, 'ERR_SOCKET_CLOSED']) {
      mocks.larkGet
        .mockResolvedValueOnce({ code: 0, data: { is_in_chat: true } })
        .mockResolvedValueOnce({ code: 0, data: { name: 'Old Title' } });
      mocks.chatUpdate.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: badCode }));

      const res = await renameChat(APP, CHAT, 'New Title');
      expect(res).toMatchObject({
        ok: false,
        error: 'lark_api_error',
        oldName: 'Old Title',
        newName: 'New Title',
      });
      if (!res.ok) {
        expect(res.larkCode).toBeUndefined();
      }
    }
  });

  it('preserves larkCode on chat info read failure and treats trimmed same-name as unchanged', async () => {
    mocks.larkGet
      .mockResolvedValueOnce({ code: 0, data: { is_in_chat: true } })
      .mockResolvedValueOnce({ code: 232001, msg: 'no permission' });
    await expect(renameChat(APP, CHAT, 'New Title')).resolves.toMatchObject({
      ok: false,
      error: 'permission_denied',
      larkCode: 232001,
    });

    mocks.larkGet
      .mockResolvedValueOnce({ code: 0, data: { is_in_chat: true } })
      .mockResolvedValueOnce({ code: 0, data: { name: 'Same Title' } });
    await expect(renameChat(APP, CHAT, '  Same Title  ')).resolves.toEqual({
      ok: true,
      oldName: 'Same Title',
      newName: '  Same Title  ',
      changed: false,
    });
    expect(mocks.chatUpdate).not.toHaveBeenCalled();
  });
});

describe('write APIs fail-closed confirmation and retry bounds', () => {
  it.each([undefined, null, {}])('write wrappers fail closed when response is %j', async (malformed) => {
    mocks.chatCreate.mockResolvedValueOnce(malformed);
    await expect(createChat(APP, { botIds: [APP] })).rejects.toThrow(/Failed to create chat/);

    mocks.chatCreate.mockResolvedValueOnce(malformed);
    await expect(createChatWithUuid(APP, { botIds: [APP], uuid: 'u-1' })).rejects.toThrow(/Failed to create chat/);

    mocks.chatUpdate.mockResolvedValueOnce(malformed);
    expect((await transferChatOwner(APP, CHAT, 'ou_owner_2')).ok).toBe(false);

    mocks.chatManagersAdd.mockResolvedValue(malformed);
    expect((await addChatManagers(APP, CHAT, ['ou_mgr_1'], 'open_id', { maxRetries: 0, retryDelayMs: 0 })).ok).toBe(false);

    mocks.chatDelete.mockResolvedValueOnce(malformed);
    expect((await deleteChat(APP, CHAT)).ok).toBe(false);

    mocks.chatLink.mockResolvedValueOnce(malformed);
    expect((await getChatShareLink(APP, CHAT)).ok).toBe(false);

    mocks.chatMembersDelete.mockResolvedValueOnce(malformed);
    expect((await leaveChat(APP, CHAT)).ok).toBe(false);

    mocks.chatMembersCreate.mockResolvedValueOnce(malformed);
    const botAdd = await addBotToChat(APP, CHAT, ['cli_peer_a']);
    expect(botAdd).toEqual([
      expect.objectContaining({ id: 'cli_peer_a', ok: false, outcome: 'unknown' }),
    ]);

    mocks.chatMembersCreate.mockResolvedValueOnce(malformed);
    expect(await addUsersToChatByUnionId(APP, CHAT, ['on_user_1'])).toEqual({ invalidUserIds: ['on_user_1'] });

    mocks.larkGet.mockResolvedValueOnce({ code: 0, data: { items: [] } });
    mocks.chatMembersCreate.mockResolvedValueOnce(malformed);
    expect(await autoInviteOwnerOnGroupJoin(APP, CHAT, 'ou_other')).toBe('failed');

    mocks.larkGet
      .mockResolvedValueOnce({ code: 0, data: { is_in_chat: true } })
      .mockResolvedValueOnce({ code: 0, data: { name: 'Old' } });
    mocks.chatUpdate.mockResolvedValueOnce(malformed);
    expect((await renameChat(APP, CHAT, 'New')).ok).toBe(false);
  });

  it.each([undefined, '', '../bad_chat'])('createChat rejects missing or invalid chat_id (%j) even with code=0', async (badChatId) => {
    mocks.chatCreate.mockResolvedValueOnce({ code: 0, data: { chat_id: badChatId } });
    await expect(createChat(APP, { botIds: [APP] })).rejects.toThrow(/missing or invalid chat_id/);
  });

  it('transferChatOwner and deleteChat preserve business codes from thrown HTTP non-2xx errors', async () => {
    mocks.chatUpdate.mockRejectedValueOnce(axiosError(400, 232009, 'dissolved'));
    expect(await transferChatOwner(APP, CHAT, 'ou_owner_2')).toEqual({
      ok: false,
      error: expect.stringContaining('(code: 232009)'),
    });

    mocks.chatDelete.mockRejectedValueOnce(axiosError(400, 232009, 'dissolved'));
    expect(await deleteChat(APP, CHAT)).toEqual({
      ok: false,
      error: expect.stringContaining('(code: 232009)'),
    });
  });

  it('addChatManagers clamps maxRetries (Infinity, negative, NaN) and fails fast on 230002', async () => {
    expect(isPermanentChatManagerErrorCode(230002)).toBe(true);
    expect(isPermanentChatManagerErrorCode('230002')).toBe(true);

    mocks.chatManagersAdd.mockResolvedValue({ code: 232011, msg: 'lag' });
    const infRes = await addChatManagers(APP, CHAT, ['ou_mgr'], 'open_id', {
      maxRetries: Number.POSITIVE_INFINITY,
      retryDelayMs: 0,
    });
    expect(infRes.ok).toBe(false);
    expect(mocks.chatManagersAdd).toHaveBeenCalledTimes(11);

    mocks.chatManagersAdd.mockClear();
    const negRes = await addChatManagers(APP, CHAT, ['ou_mgr'], 'open_id', {
      maxRetries: -5,
      retryDelayMs: 0,
    });
    expect(negRes.ok).toBe(false);
    expect(mocks.chatManagersAdd).toHaveBeenCalledTimes(1);

    mocks.chatManagersAdd.mockClear();
    const nanRes = await addChatManagers(APP, CHAT, ['ou_mgr'], 'open_id', {
      maxRetries: Number.NaN,
      retryDelayMs: 0,
    });
    expect(nanRes.ok).toBe(false);
    expect(mocks.chatManagersAdd).toHaveBeenCalledTimes(3);

    mocks.chatManagersAdd.mockReset();
    mocks.chatManagersAdd.mockResolvedValue({ code: 230002, msg: 'bot not in chat' });
    const permRes = await addChatManagers(APP, CHAT, ['ou_mgr'], 'open_id', { maxRetries: 5, retryDelayMs: 0 });
    expect(permRes.ok).toBe(false);
    expect(mocks.chatManagersAdd).toHaveBeenCalledTimes(1);

    mocks.chatManagersAdd.mockReset();
    mocks.chatManagersAdd.mockRejectedValue(axiosError(400, 230002, 'bot not in chat'));
    const permThrown = await addChatManagers(APP, CHAT, ['ou_mgr'], 'open_id', { maxRetries: 5, retryDelayMs: 0 });
    expect(permThrown.ok).toBe(false);
    expect(mocks.chatManagersAdd).toHaveBeenCalledTimes(1);
  });

  it('getChatBotCount does not coerce empty/null/boolean bot_count into 0', async () => {
    for (const badCount of ['', null, false, 'abc']) {
      mocks.larkGet.mockResolvedValueOnce({ code: 0, data: { bot_count: badCount } });
      expect(await getChatBotCount(APP, CHAT)).toBeUndefined();
    }
    mocks.larkGet.mockResolvedValueOnce({ code: 0, data: { bot_count: '2' } });
    expect(await getChatBotCount(APP, CHAT)).toBe(2);
  });
});
