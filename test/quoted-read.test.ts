import { describe, it, expect, vi } from 'vitest';
import { readQuotedMessages } from '../src/cli/quoted-read.js';

function deps() {
  return {
    getMessageDetail: vi.fn(async (_app: string, id: string) => ({ items: [{ message_id: id, msg_type: 'image', create_time: '1700000000000', chat_id: 'oc_current', sender: { id: 'ou_sender', sender_type: 'user' }, body: { content: '{"image_key":"image_key"}' } }] })),
    expandMergeForward: vi.fn(async () => ({ extraResources: [] })),
    resolveMergedCard: vi.fn(async () => null),
    downloadResources: vi.fn(async () => ({ attachments: [{ type: 'image' as const, path: '/attachments/img.jpg', name: 'img.jpg' }], needLogin: true })),
    decorate: vi.fn(async message => message),
  };
}

describe('quoted read execution', () => {
  it('retains normal single-message attachment downloads and raw body', async () => {
    const d = deps();
    const result = await readQuotedMessages('app', { messageIds: ['om_img'], batch: false, raw: true, download: true }, d);
    expect(result.messages[0]).toMatchObject({ messageId: 'om_img', attachments: [{ path: '/attachments/img.jpg' }], needLogin: true, rawContent: '{"image_key":"image_key"}' });
    expect(d.downloadResources).toHaveBeenCalledTimes(1);
  });
  it('passes parsed sender identity to resource download dependencies', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValueOnce({
      items: [{
        message_id: 'om_bot_img',
        msg_type: 'image',
        create_time: '1700000000000',
        chat_id: 'oc_current',
        sender: {
          id: 'ou_bot',
          id_type: 'open_id',
          sender_type: 'app',
          app_id: 'cli_bot',
        },
        body: { content: '{"image_key":"image_key"}' },
      }],
    });

    await readQuotedMessages('app', { messageIds: ['om_bot_img'], batch: false, raw: false, download: true }, d);

    expect(d.downloadResources).toHaveBeenCalledWith(
      'app',
      'om_bot_img',
      [{ type: 'image', key: 'image_key', name: 'image_key.jpg' }],
      { senderType: 'app', senderId: 'ou_bot', senderAppId: 'cli_bot' },
    );
  });
  it('keeps the raw sender_type undefined when history rows omit it instead of the unknown sentinel', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValueOnce({
      items: [{
        message_id: 'om_missing_type_human',
        msg_type: 'image',
        create_time: '1700000000000',
        chat_id: 'oc_current',
        sender: { id: 'ou_human', id_type: 'open_id' },
        body: { content: '{"image_key":"image_key"}' },
      }],
    });

    await readQuotedMessages('app', { messageIds: ['om_missing_type_human'], batch: false, raw: false, download: true }, d);

    const sender = d.downloadResources.mock.calls[0]?.[3];
    expect(sender?.senderType).toBeUndefined();
    expect(sender?.senderId).toBe('ou_human');
    expect(sender?.senderAppId).toBeUndefined();
  });

  it('still extracts app id for a missing-type app-domain sender', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValueOnce({
      items: [{
        message_id: 'om_missing_type_app',
        msg_type: 'image',
        create_time: '1700000000000',
        chat_id: 'oc_current',
        sender: { id: 'cli_app', id_type: 'app_id' },
        body: { content: '{"image_key":"image_key"}' },
      }],
    });

    await readQuotedMessages('app', { messageIds: ['om_missing_type_app'], batch: false, raw: false, download: true }, d);

    const sender = d.downloadResources.mock.calls[0]?.[3];
    expect(sender?.senderType).toBeUndefined();
    expect(sender?.senderAppId).toBe('cli_app');
  });

  it('treats an app-domain sender id as bot identity despite contradictory user type', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValueOnce({
      items: [{
        message_id: 'om_app_sender',
        msg_type: 'image',
        create_time: '1700000000000',
        chat_id: 'oc_current',
        sender: { id: 'cli_app', id_type: 'app_id', sender_type: 'user' },
        body: { content: '{"image_key":"image_key"}' },
      }],
    });

    await readQuotedMessages('app', { messageIds: ['om_app_sender'], batch: false, raw: false, download: true }, d);

    expect(d.downloadResources).toHaveBeenCalledWith(
      'app',
      'om_app_sender',
      [{ type: 'image', key: 'image_key', name: 'image_key.jpg' }],
      expect.objectContaining({ senderType: 'user', senderAppId: 'cli_app' }),
    );
  });
  it('reads resources without downloading any bytes when requested', async () => {
    const d = deps();
    const result = await readQuotedMessages('app', { messageIds: ['om_img'], batch: false, raw: false, download: false }, d);
    expect(result.messages[0]).toMatchObject({ resources: [{ key: 'image_key' }], attachmentDownloadSkipped: true });
    expect(result.messages[0]).not.toHaveProperty('attachments');
    expect(d.downloadResources).not.toHaveBeenCalled();
  });
  it('keeps successful batch messages and returns failures by requested id', async () => {
    const d = deps();
    d.getMessageDetail.mockImplementation(async (_app, id) => {
      if (id === 'om_missing') return { items: [] };
      if (id === 'om_denied') throw new Error('permission denied');
      return { items: [{ message_id: id, msg_type: 'text', create_time: '1700000000000', chat_id: 'oc_current', sender: { id: 'ou_sender', sender_type: 'user' }, body: { content: '{"text":"ok"}' } }] };
    });
    const result = await readQuotedMessages('app', { messageIds: ['om_ok', 'om_denied', 'om_missing'], batch: true, raw: false, download: false }, d);
    expect(result.messages).toHaveLength(1);
    expect(result.errors.map(error => error.messageId)).toEqual(['om_denied', 'om_missing']);
  });
  it('propagates single-message failures without converting them to empty success', async () => {
    const d = deps();
    d.getMessageDetail.mockRejectedValue(new Error('permission denied'));
    await expect(readQuotedMessages('app', { messageIds: ['om_denied'], batch: false, raw: false, download: false }, d)).rejects.toThrow('permission denied');
  });
  it('checks remote chat boundaries before rendering, downloading or decorating', async () => {
    const d = deps();
    await expect(readQuotedMessages('app', { messageIds: ['om_other'], batch: false, raw: true, download: true, currentChatId: 'oc_other' }, d)).rejects.toMatchObject({ exitCode: 2 });
    expect(d.downloadResources).not.toHaveBeenCalled();
    expect(d.decorate).not.toHaveBeenCalled();
  });
  it('enforces the progress policy on the message real chat, not the selected session', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValue({ items: [{ message_id: 'om_progress', msg_type: 'text', create_time: '1700000000000', chat_id: 'oc_progress', sender: { id: 'ou_sender', sender_type: 'user' }, body: { content: '{"text":"PRIVATE_PROGRESS"}' } }] });
    const isChatBlocked = vi.fn(async (chatId?: string) => chatId === 'oc_progress');
    // The caller selected a non-blocked sibling session; the message still lives
    // in the progress group and must be refused before render/download.
    await expect(readQuotedMessages('app', { messageIds: ['om_progress'], batch: false, raw: true, download: true }, { ...d, isChatBlocked })).rejects.toMatchObject({ exitCode: 1 });
    expect(isChatBlocked).toHaveBeenCalledWith('oc_progress');
    expect(d.downloadResources).not.toHaveBeenCalled();
    expect(d.decorate).not.toHaveBeenCalled();
  });
  it('records a blocked real-chat message as a batch error without returning content', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValue({ items: [{ message_id: 'om_progress', msg_type: 'text', create_time: '1700000000000', chat_id: 'oc_progress', sender: { id: 'ou_sender', sender_type: 'user' }, body: { content: '{"text":"PRIVATE_PROGRESS"}' } }] });
    const result = await readQuotedMessages('app', { messageIds: ['om_progress'], batch: true, raw: true, download: false }, { ...d, isChatBlocked: () => true });
    expect(result.messages).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
  });
  it('blocks merge-forward descendants that live in a progress group before rendering', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValue({ items: [
      { message_id: 'om_parent', msg_type: 'merge_forward', create_time: '1700000000000', chat_id: 'oc_open', body: { content: '{}' } },
      { message_id: 'om_child', msg_type: 'text', create_time: '1700000000001', chat_id: 'oc_progress', body: { content: '{"text":"MERGE_FORWARD_PRIVATE"}' } },
    ] });
    const isChatBlocked = vi.fn(async (chatId?: string) => chatId === 'oc_progress');
    await expect(readQuotedMessages('app', { messageIds: ['om_parent'], batch: false, raw: true, download: false }, { ...d, isChatBlocked }))
      .rejects.toMatchObject({ exitCode: 1 });
    expect(isChatBlocked).toHaveBeenCalledWith('oc_progress');
    expect(d.expandMergeForward).not.toHaveBeenCalled();
    expect(d.decorate).not.toHaveBeenCalled();
  });
  it('blocks a merge-forward descendant keyed only by upper_message_id without message_id', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValue({ items: [
      { message_id: 'om_parent', msg_type: 'merge_forward', create_time: '1700000000000', chat_id: 'oc_open', body: { content: '{}' } },
      { upper_message_id: 'om_parent', msg_type: 'text', create_time: '1700000000001', chat_id: 'oc_progress', body: { content: '{"text":"NO_MESSAGE_ID_PRIVATE"}' } },
    ] });
    const isChatBlocked = vi.fn(async (chatId?: string) => chatId === 'oc_progress');
    await expect(readQuotedMessages('app', { messageIds: ['om_parent'], batch: false, raw: true, download: false }, { ...d, isChatBlocked }))
      .rejects.toMatchObject({ exitCode: 1 });
    expect(isChatBlocked).toHaveBeenCalledWith('oc_progress');
    expect(d.expandMergeForward).not.toHaveBeenCalled();
    expect(d.decorate).not.toHaveBeenCalled();
  });
  it('fails closed when policy is installed but the detail lacks a real chat id', async () => {
    const d = deps();
    d.getMessageDetail.mockResolvedValue({ items: [{ message_id: 'om_missing_chat', msg_type: 'text', create_time: '1700000000000', body: { content: '{"text":"MISSING_CHAT_PRIVATE"}' } }] });
    await expect(readQuotedMessages('app', { messageIds: ['om_missing_chat'], batch: false, raw: true, download: false }, { ...d, isChatBlocked: async () => false }))
      .rejects.toMatchObject({ exitCode: 1 });
    expect(d.decorate).not.toHaveBeenCalled();
  });
  it.each(['oc_other', undefined])('locks merge-forward descendants to the current chat, including missing chat ids: %s', async descendantChat => {
    const d = deps();
    d.getMessageDetail.mockResolvedValue({ items: [
      { message_id: 'om_parent', msg_type: 'merge_forward', create_time: '1700000000000', chat_id: 'oc_current', body: { content: '{}' } },
      { message_id: 'om_child', msg_type: 'text', create_time: '1700000000001', ...(descendantChat ? { chat_id: descendantChat } : {}), body: { content: '{"text":"DESCENDANT_PRIVATE"}' } },
    ] });
    await expect(readQuotedMessages('app', { messageIds: ['om_parent'], batch: false, raw: true, download: true, currentChatId: 'oc_current' }, d))
      .rejects.toMatchObject({ exitCode: 1 });
    expect(d.expandMergeForward).not.toHaveBeenCalled();
    expect(d.downloadResources).not.toHaveBeenCalled();
    expect(d.decorate).not.toHaveBeenCalled();
  });
});
