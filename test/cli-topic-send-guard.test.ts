import { afterEach, describe, it, expect, vi } from 'vitest';
import { assertSendTopicsAvailable, createTopicMessageLookupCache } from '../src/cli/topic-send-guard.js';
import { clearVisibleThreadMessages, rememberVisibleThreadMessage } from '../src/im/lark/visible-thread-fallback.js';

afterEach(() => {
  clearVisibleThreadMessages();
});
describe('topic send guard', () => {
  it.each([undefined, 'legacy'] as const)('preserves legacy behavior without extra queries for %s', async policy => {
    const get = vi.fn(async () => { throw new Error('network'); });
    await assertSendTopicsAvailable('app', ['root'], get, policy);
    expect(get).not.toHaveBeenCalled();
  });
  it('allows a live topic and deduplicates source/target', async () => {
    const get = vi.fn(async () => ({items: [{message_id: 'root', deleted: false}]}));
    await assertSendTopicsAvailable('app', ['root', 'root'], get, 'stop');
    expect(get).toHaveBeenCalledTimes(1);
  });
  it.each([
    {items: [{message_id: 'root', deleted: true}]},
    {items: []},
    {items: [{message_id: 'different', deleted: false}]},
    {items: [{message_id: 'root'}]},
  ])('blocks unavailable roots before any send', async detail => {
    const send = vi.fn();
    await expect((async () => {
      await assertSendTopicsAvailable('app', ['root'], async () => detail, 'stop');
      send();
    })()).rejects.toThrow(detail.items[0]?.deleted === true ? 'TOPIC_SEND_BLOCKED' : 'TOPIC_SEND_CHECK_FAILED');
    expect(send).not.toHaveBeenCalled();
  });
  it('fails closed on API errors', async () => {
    await expect(assertSendTopicsAvailable('app', ['root'], async () => {
      throw new Error('Bot not registered: app');
    }, 'stop')).rejects.toMatchObject({
      message: expect.stringContaining('TOPIC_SEND_CHECK_FAILED'),
      cause: expect.objectContaining({ message: 'Bot not registered: app' }),
    });
  });
  it('checks the root of an available quote before allowing destination overrides', async () => {
    const get = vi.fn(async (_app: string, id: string) => ({ items: [{
      message_id: id, deleted: id === 'root', ...(id === 'quote' ? { root_id: 'root' } : {}),
    }] }));
    await expect(assertSendTopicsAvailable('app', ['quote', 'other'], get, 'stop'))
      .rejects.toMatchObject({ code: 'TOPIC_SEND_BLOCKED' });
    expect(get.mock.calls.map(([, id]) => id)).toEqual(['quote', 'root']);
  });
  it.each([{ code: 230011 }, { response: { data: { code: 230011 } } }, { name: 'MessageWithdrawnError' }])(
    'classifies provider withdrawal as permanent: %j', async error => {
      await expect(assertSendTopicsAvailable('app', ['root'], async () => { throw error; }, 'stop'))
        .rejects.toMatchObject({ name: 'TopicSendError', code: 'TOPIC_SEND_BLOCKED' });
    });
  it.each([
    ...[230110, 230019].flatMap(code => [
      { label: `top-level code ${code}`, error: { code } },
      { label: `SDK response.data.code ${code}`, error: { response: { data: { code } } } },
      { label: `message (code: ${code})`, error: new Error(`Failed to get message: gone. (code: ${code})`) },
    ]),
  ])('classifies definitive gone code as blocked: $label', async ({ error }) => {
    await expect(assertSendTopicsAvailable('app', ['root'], async () => { throw error; }, 'stop'))
      .rejects.toMatchObject({ name: 'TopicSendError', code: 'TOPIC_SEND_BLOCKED' });
  });
  it.each([230050, 500, undefined])('keeps non-definitive code %s ambiguous (CHECK_FAILED)', async code => {
    const error = code === undefined ? new Error('network down') : { code };
    await expect(assertSendTopicsAvailable('app', ['root'], async () => { throw error; }, 'stop'))
      .rejects.toMatchObject({ name: 'TopicSendError', code: 'TOPIC_SEND_CHECK_FAILED' });
  });
  it('shares successful checks only within one delivery, with expiry and an explicit fence refresh', async () => {
    const get = vi.fn(async (_app: string, id: string) => ({ items: [{ message_id: id, deleted: false }] }));
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const cache = createTopicMessageLookupCache(get);
      await cache.lookup('app', 'root'); await cache.lookup('app', 'root');
      expect(get).toHaveBeenCalledTimes(1);
      cache.clear(); await cache.lookup('app', 'root');
      expect(get).toHaveBeenCalledTimes(2);
      now.mockReturnValue(2001); await cache.lookup('app', 'root');
      await cache.lookup('other-app', 'root');
      await createTopicMessageLookupCache(get).lookup('app', 'root');
      expect(get).toHaveBeenCalledTimes(5);
    } finally { now.mockRestore(); }
  });
  it('leaves unthreaded broadcasts alone', async () => {
    const get = vi.fn();
    await assertSendTopicsAvailable('app', [undefined, null], get, 'stop');
    expect(get).not.toHaveBeenCalled();
  });
  it('allows replying to a live thread message whose pre-join root returns 230050 (invisible)', async () => {
    const get = vi.fn(async (_app: string, id: string) => {
      if (id === 'om_root_old') throw { response: { data: { code: 230050 } } };
      return { items: [{ message_id: id, deleted: false, root_id: 'om_root_old' }] };
    });
    await expect(assertSendTopicsAvailable('app', ['om_reply_live'], get, 'stop')).resolves.toBeUndefined();
    expect(get.mock.calls.map(([, id]) => id)).toEqual(['om_reply_live', 'om_root_old']);
  });
  it('allows an invisible pre-join root (230050) when a remembered visible message in the same thread is live', async () => {
    rememberVisibleThreadMessage('app', 'om_root_old', 'om_reply_live');
    const get = vi.fn(async (_app: string, id: string) => {
      if (id === 'om_root_old') throw { code: 230050 };
      return { items: [{ message_id: id, deleted: false, root_id: 'om_root_old' }] };
    });
    await expect(assertSendTopicsAvailable('app', ['om_root_old'], get, 'stop')).resolves.toBeUndefined();
    expect(get.mock.calls.map(([, id]) => id)).toEqual(['om_root_old', 'om_reply_live']);
  });
  it('rejects an invisible root (230050) when no fallback exists, fallback is withdrawn, or fallback belongs to a different root', async () => {
    const get = vi.fn(async (_app: string, id: string) => {
      if (id === 'om_root_old') throw new Error('Failed to get message: The message is invisible to the operator. (code: 230050)');
      if (id === 'om_withdrawn_reply') return { items: [{ message_id: id, deleted: true, root_id: 'om_root_old' }] };
      return { items: [{ message_id: id, deleted: false, root_id: 'om_other_root' }] };
    });
    await expect(assertSendTopicsAvailable('app', ['om_root_old'], get, 'stop'))
      .rejects.toMatchObject({ code: 'TOPIC_SEND_CHECK_FAILED' });

    rememberVisibleThreadMessage('app', 'om_root_old', 'om_wrong_thread');
    await expect(assertSendTopicsAvailable('app', ['om_root_old'], get, 'stop'))
      .rejects.toMatchObject({ code: 'TOPIC_SEND_CHECK_FAILED' });

    rememberVisibleThreadMessage('app', 'om_root_old', 'om_withdrawn_reply');
    await expect(assertSendTopicsAvailable('app', ['om_root_old'], get, 'stop'))
      .rejects.toMatchObject({ code: 'TOPIC_SEND_BLOCKED' });
  });
});
