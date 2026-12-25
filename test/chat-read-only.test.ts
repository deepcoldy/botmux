import { describe, expect, it, vi } from 'vitest';
import { readCurrentChatReadOnlyInfo } from '../src/core/chat-read-only.js';

const metadata = { name: 'Current group', description: 'Current only', chatMode: 'group' as const, external: true, userCount: 2, botCount: 1 };

describe('current chat read-only DTO', () => {
  it('reads metadata and one bounded member page for only the host-selected chat', async () => {
    const getMetadata = vi.fn(async () => metadata);
    const listMembers = vi.fn(async () => ({ members: [{ openId: 'ou_one', name: 'One' }], nextPageToken: 'provider-next' }));
    const result = await readCurrentChatReadOnlyInfo('cli_current', 'oc_current', { memberLimit: 500 }, { getMetadata, listMembers });
    expect(getMetadata).toHaveBeenCalledWith('cli_current', 'oc_current');
    expect(listMembers).toHaveBeenCalledWith('cli_current', 'oc_current', { limit: 100 });
    expect(result).toMatchObject({ chatId: 'oc_current', external: true, members: [{ openId: 'ou_one', name: 'One' }] });
    expect(result.nextPageToken).toMatch(/^bm1\./);
  });

  it('round-trips a same-chat cursor and rejects replay into another app or chat', async () => {
    const first = await readCurrentChatReadOnlyInfo('cli_current', 'oc_current', {}, {
      getMetadata: async () => metadata,
      listMembers: async () => ({ members: [], nextPageToken: 'provider-next' }),
    });
    const listMembers = vi.fn(async () => ({ members: [{ openId: 'ou_two' }] }));
    await readCurrentChatReadOnlyInfo('cli_current', 'oc_current', { pageToken: first.nextPageToken }, {
      getMetadata: async () => metadata,
      listMembers,
    });
    expect(listMembers).toHaveBeenCalledWith('cli_current', 'oc_current', { limit: 50, pageToken: 'provider-next' });
    await expect(readCurrentChatReadOnlyInfo('cli_current', 'oc_other', { pageToken: first.nextPageToken }, {
      getMetadata: async () => metadata,
      listMembers: async () => { throw new Error('must not list another chat'); },
    })).rejects.toThrow('member_page_token_chat_mismatch');
    await expect(readCurrentChatReadOnlyInfo('cli_other', 'oc_current', { pageToken: first.nextPageToken }, {
      getMetadata: async () => metadata,
      listMembers: async () => { throw new Error('must not list another app'); },
    })).rejects.toThrow('member_page_token_chat_mismatch');
  });

  it('rejects malformed cursors and limits before provider reads', async () => {
    const getMetadata = vi.fn(async () => metadata);
    const listMembers = vi.fn(async () => ({ members: [] }));
    await expect(readCurrentChatReadOnlyInfo('cli_current', 'oc_current', { pageToken: 'forged' }, { getMetadata, listMembers })).rejects.toThrow('invalid_member_page_token');
    await expect(readCurrentChatReadOnlyInfo('cli_current', 'oc_current', { memberLimit: 0 }, { getMetadata, listMembers })).rejects.toThrow('invalid_member_limit');
    expect(getMetadata).not.toHaveBeenCalled();
    expect(listMembers).not.toHaveBeenCalled();
  });
});
