import { beforeEach, describe, expect, it, vi } from 'vitest';

const larkGetMock = vi.fn();
const listChatBotMembersMock = vi.fn();

vi.mock('../src/bot-registry.js', () => ({
  getBotClient: () => ({ request: vi.fn() }),
}));

vi.mock('../src/im/lark/client.js', () => ({
  larkGet: (...args: unknown[]) => larkGetMock(...args),
  listChatBotMembers: (...args: unknown[]) => listChatBotMembersMock(...args),
}));

import { listChatMemberDisplays } from '../src/services/groups-store.js';

describe('listChatMemberDisplays larkAppId enrichment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('applies the configured read deadline to every page and never returns a partial roster on timeout', async () => {
    const expired = new Error('request timed out');
    larkGetMock.mockResolvedValueOnce({ code: 0, data: {
      has_more: true, page_token: 'next', items: [{ member_id: 'ou_first', member_type: 'user' }],
    } }).mockRejectedValueOnce(expired);
    await expect(listChatMemberDisplays('cli_view', 'oc_large', 750)).rejects.toThrow('request timed out');
    expect(larkGetMock.mock.calls.map(([, , params, options]) => [params.page_token, options?.timeoutMs]))
      .toEqual([[undefined, 750], ['next', 750]]);
    expect(listChatBotMembersMock).not.toHaveBeenCalled();
  });

  it.each([undefined, 'same'])('rejects incomplete read-only pagination rather than showing the first page (cursor %s)', async next => {
    larkGetMock.mockResolvedValueOnce({ code: 0, data: {
      items: [{ member_id: 'ou_first' }], has_more: true, page_token: 'same',
    } }).mockResolvedValueOnce({ code: 0, data: { items: [], has_more: true, page_token: next } });
    await expect(listChatMemberDisplays('cli_view', 'oc_incomplete', 750)).rejects.toThrow('Invalid chat members cursor');
    expect(larkGetMock).toHaveBeenCalledTimes(2);
    expect(listChatBotMembersMock).not.toHaveBeenCalled();
  });

  it('bounds SDK token acquisition even when no HTTP response exists yet', async () => {
    larkGetMock.mockImplementationOnce(() => new Promise(() => {}));
    await expect(listChatMemberDisplays('cli_view', 'oc_hanging', 20)).rejects.toThrow('timed out');
    expect(larkGetMock.mock.calls[0]![3].signal.aborted).toBe(true);
    expect(listChatBotMembersMock).not.toHaveBeenCalled();
  });

  it('still shows the live member list if optional bot enrichment never returns', async () => {
    larkGetMock.mockResolvedValueOnce({ code: 0, data: { items: [{ member_id: 'ou_local', member_type: 'user' }] } });
    listChatBotMembersMock.mockImplementationOnce(() => new Promise(() => {}));
    await expect(listChatMemberDisplays('cli_view', 'oc_hanging_peer', 20))
      .resolves.toEqual([{ openId: 'ou_local', name: 'ou_local', memberType: 'user' }]);
  });

  it('distinguishes an invalid read-only page from a successful empty member list', async () => {
    larkGetMock.mockResolvedValueOnce({ code: 0, data: {} })
      .mockResolvedValueOnce({ code: 0, data: { items: [] } });
    listChatBotMembersMock.mockResolvedValue([]);
    await expect(listChatMemberDisplays('cli_view', 'oc_invalid', 750)).rejects.toThrow('Invalid chat members page');
    await expect(listChatMemberDisplays('cli_view', 'oc_empty', 750)).resolves.toEqual([]);
  });

  it('includes larkAppId on configured bot entries and omits it for humans and external bots', async () => {
    larkGetMock.mockResolvedValue({
      code: 0,
      data: {
        has_more: false,
        items: [
          { member_id: 'ou_human_1', name: 'Operator A', member_type: 'user' },
          { member_id: 'ou_unknown_1', name: 'Operator B' },
        ],
      },
    });
    listChatBotMembersMock.mockResolvedValue([
      {
        larkAppId: 'cli_bot_self',
        openId: 'ou_bot_self',
        name: 'Bot Self',
        displayName: 'Bot Self Display',
        source: 'configured',
        hasTeamRole: false,
        mentionable: true,
        mentionSource: 'self',
      },
      {
        larkAppId: '  cli_bot_peer  ',
        openId: 'ou_bot_peer',
        name: 'Bot Peer',
        displayName: 'Bot Peer Display',
        source: 'configured',
        hasTeamRole: false,
        mentionable: true,
        mentionSource: 'cross-ref',
      },
      {
        larkAppId: '',
        openId: 'ou_bot_external',
        name: 'External Bot',
        displayName: 'External Bot',
        source: 'introduce',
        hasTeamRole: false,
        mentionable: true,
        mentionSource: 'observed',
      },
    ]);

    const rows = await listChatMemberDisplays('cli_bot_self', 'oc_chat_1');

    expect(rows).toEqual([
      { openId: 'ou_human_1', name: 'Operator A', memberType: 'user' },
      { openId: 'ou_unknown_1', name: 'Operator B', memberType: 'unknown' },
      { openId: 'ou_bot_self', name: 'Bot Self Display', memberType: 'bot', larkAppId: 'cli_bot_self' },
      { openId: 'ou_bot_peer', name: 'Bot Peer Display', memberType: 'bot', larkAppId: 'cli_bot_peer' },
      { openId: 'ou_bot_external', name: 'External Bot', memberType: 'bot' },
    ]);
    expect('larkAppId' in rows[0]!).toBe(false);
    expect('larkAppId' in rows[1]!).toBe(false);
    expect('larkAppId' in rows[4]!).toBe(false);
  });

  it('merges bot rows over existing openIds without wiping a previously known larkAppId', async () => {
    larkGetMock.mockResolvedValue({
      code: 0,
      data: {
        has_more: false,
        items: [
          { member_id: 'ou_bot_a', name: 'Bot A Raw', member_type: 'app' },
        ],
      },
    });
    listChatBotMembersMock.mockResolvedValue([
      {
        larkAppId: 'cli_bot_a',
        openId: 'ou_bot_a',
        name: 'Bot A',
        displayName: 'Bot A',
        source: 'configured',
        hasTeamRole: false,
        mentionable: true,
        mentionSource: 'cross-ref',
      },
      {
        larkAppId: '',
        openId: 'ou_bot_a',
        name: 'Bot A Dup',
        displayName: 'Bot A Dup',
        source: 'introduce',
        hasTeamRole: false,
        mentionable: true,
        mentionSource: 'observed',
      },
    ]);

    const rows = await listChatMemberDisplays('cli_bot_self', 'oc_chat_2');
    expect(rows).toEqual([
      { openId: 'ou_bot_a', name: 'Bot A Dup', memberType: 'bot', larkAppId: 'cli_bot_a' },
    ]);
  });

  it('omits larkAppId when different configured bots claim one openId, and keeps the conflict ambiguous', async () => {
    larkGetMock.mockResolvedValue({
      code: 0,
      data: {
        has_more: false,
        items: [{ member_id: 'ou_shared', name: 'Twin', member_type: 'app' }],
      },
    });
    const botRow = (larkAppId: string, source: 'configured' | 'introduce') => ({
      larkAppId,
      openId: 'ou_shared',
      name: 'Twin',
      displayName: 'Twin',
      source,
      hasTeamRole: false,
      mentionable: true,
      mentionSource: source === 'configured' ? 'cross-ref' : 'observed',
    });
    listChatBotMembersMock.mockResolvedValue([
      botRow('cli_self', 'configured'),
      botRow('cli_peer', 'configured'),
      // An external duplicate must neither restore nor select either claimant.
      botRow('', 'introduce'),
      botRow('cli_self', 'configured'),
    ]);

    const rows = await listChatMemberDisplays('cli_self', 'oc_chat_ambiguous');
    expect(rows).toEqual([
      { openId: 'ou_shared', name: 'Twin', memberType: 'bot' },
    ]);
    expect(rows[0]).not.toHaveProperty('larkAppId');
  });

  it('degrades gracefully when listChatBotMembers fails', async () => {
    larkGetMock.mockResolvedValue({
      code: 0,
      data: {
        has_more: false,
        items: [{ member_id: 'ou_human_only', name: 'Human', member_type: 'user' }],
      },
    });
    listChatBotMembersMock.mockRejectedValue(new Error('network timeout'));

    const rows = await listChatMemberDisplays('cli_bot_self', 'oc_chat_3');
    expect(rows).toEqual([{ openId: 'ou_human_only', name: 'Human', memberType: 'user' }]);
  });

  it('deduplicates /members across pages and preserves non-openId names when displayName is blank', async () => {
    larkGetMock
      .mockResolvedValueOnce({
        code: 0,
        data: {
          has_more: true,
          page_token: 'p2',
          items: [
            { member_id: 'ou_bot_drift', name: 'Bot Drift', member_type: 'app' },
            { member_id: 'ou_u1', name: 'User One', member_type: 'user' },
          ],
        },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: {
          has_more: false,
          items: [
            { member_id: 'ou_bot_drift', name: '   ', member_type: '' },
            { member_id: 'ou_u1', name: 'User One', member_type: 'user' },
          ],
        },
      });
    listChatBotMembersMock.mockResolvedValue([
      {
        larkAppId: 'cli_bot_drift',
        openId: 'ou_bot_drift',
        name: 'Fallback Name',
        displayName: '   ',
        source: 'configured',
        hasTeamRole: false,
        mentionable: true,
        mentionSource: 'cross-ref',
      },
      {
        larkAppId: '',
        openId: 'ou_bot_drift',
        name: '',
        displayName: '',
        source: 'introduce',
        hasTeamRole: false,
        mentionable: true,
        mentionSource: 'observed',
      },
    ]);

    const rows = await listChatMemberDisplays('cli_bot_self', 'oc_chat_4');
    expect(rows).toEqual([
      { openId: 'ou_bot_drift', name: 'Fallback Name', memberType: 'bot', larkAppId: 'cli_bot_drift' },
      { openId: 'ou_u1', name: 'User One', memberType: 'user' },
    ]);
  });
});
