import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));

import { getBot, registerBot } from '../src/bot-registry.js';
import { getLatestThreadPosition, getThreadRootMessageId, replyMessage, sendMessage, sendUserMessageReceipt } from '../src/im/lark/client.js';
import { threadPositionCache } from '../src/im/lark/thread-position-cache.js';

afterEach(() => vi.restoreAllMocks());

function setup(app: string, response: unknown) {
  registerBot({ larkAppId: app, larkAppSecret: 's', cliId: 'claude-code' });
  const request = vi.fn(async () => response);
  const create = vi.fn(async () => ({ code: 0, data: { message_id: 'om_sent', thread_id: 'omt_tracked' } }));
  getBot(app).client = { request, im: { v1: { message: { create, reply: create } } } } as any;
  return { request, create };
}

describe('latest native topic position lookup', () => {
  it('makes one no-body descending thread GET and forwards the transport deadline', async () => {
    const { request } = setup('position_http', { code: 0, data: { items: [{ thread_message_position: '73' }] } });
    const controller = new AbortController();
    expect(await getLatestThreadPosition('position_http', 'omt_native', { timeoutMs: 1_200, signal: controller.signal })).toBe(73);
    expect(request).toHaveBeenCalledExactlyOnceWith({
      method: 'GET', url: '/open-apis/im/v1/messages',
      params: { container_id_type: 'thread', container_id: 'omt_native', sort_type: 'ByCreateTimeDesc', page_size: 1 },
      timeout: 1_200, signal: controller.signal,
    });
    expect(request.mock.calls[0]![0]).not.toHaveProperty('data');
  });
  it.each([
    { code: 0, data: { items: [{ thread_message_position: 0 }] }, expected: 0 },
    { code: 0, data: { items: [{ thread_message_position: '9007199254740992' }] } },
    { code: 0, data: { items: [{ thread_message_position: '1.2' }] } },
    { code: 0, data: { items: [] } },
  ])('falls back for unavailable or invalid native data %j', async ({ expected, ...response }) => {
    setup('position_fallback', response);
    expect(await getLatestThreadPosition('position_fallback', 'omt_native')).toBe(expected);
  });
  it.each([230002, 232011, 99991672, undefined])('preserves nonzero or missing API codes (%s) for cache retry policy', async code => {
    setup('position_code', { code });
    await expect(getLatestThreadPosition('position_code', 'omt_native')).rejects.toMatchObject({ code });
  });
  it('propagates transport and SDK errors and refuses non-native thread IDs without a request', async () => {
    const { request } = setup('position_error', undefined);
    const errors = [new Error('timeout'), { response: { data: { code: 99991672 } } }];
    for (const error of errors) {
      request.mockRejectedValueOnce(error);
      await expect(getLatestThreadPosition('position_error', 'omt_native')).rejects.toBe(error);
    }
    expect(await getLatestThreadPosition('position_error', 'om_root')).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(errors.length);
  });
  it('remembers the latest lookup message for recall only after its native topic is tracked', async () => {
    const app = 'position_lookup_recall';
    const { request } = setup(app, { code: 0, data: { items: [{ message_id: 'om_lookup_latest', thread_message_position: 73 }] } });
    const load = () => getLatestThreadPosition(app, 'omt_native');
    await load();
    expect(threadPositionCache.get(app, 'omt_native')).toBeUndefined();
    await threadPositionCache.refresh(app, ['omt_native'], async () => 73)?.wait;
    threadPositionCache.markMessageRecalled(app, 'om_lookup_latest');
    await threadPositionCache.refresh(app, ['omt_native'], load)?.wait;
    expect(request).toHaveBeenCalledOnce();
    threadPositionCache.markDirty(app, 'omt_native');
    await threadPositionCache.refresh(app, ['omt_native'], load)?.wait;
    threadPositionCache.markMessageRecalled(app, 'om_lookup_latest');
    expect(request).toHaveBeenCalledTimes(2);
    request.mockResolvedValueOnce({ code: 0, data: { items: [{ message_id: 'om_previous', thread_message_position: 72 }] } });
    await threadPositionCache.refresh(app, ['omt_native'], load)?.wait;
    expect(threadPositionCache.get(app, 'omt_native')).toBe(72);
    expect(request).toHaveBeenCalledTimes(3);
  });
  it.each(['send', 'reply', 'user'] as const)('marks tracked topics dirty after a successful %s receipt with no extra read', async kind => {
    const app = `position_${kind}`;
    const { request, create } = setup(app, undefined);
    const load = vi.fn(async () => 12);
    await threadPositionCache.refresh(app, ['omt_tracked'], load)?.wait;
    if (kind === 'send') await sendMessage(app, 'oc_chat', 'hello');
    else if (kind === 'reply') await replyMessage(app, 'om_parent', 'hello');
    else await sendUserMessageReceipt(app, 'ou_owner', 'hello');
    expect(create).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledOnce();
    await threadPositionCache.refresh(app, ['omt_tracked'], load)?.wait;
    expect(load).toHaveBeenCalledTimes(2);
    threadPositionCache.markMessageRecalled(app, 'om_sent');
    expect(load).toHaveBeenCalledTimes(2);
    await threadPositionCache.refresh(app, ['omt_tracked'], load)?.wait;
    expect(load).toHaveBeenCalledTimes(3);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('native topic root lookup', () => {
  it('uses only the first ascending thread message and forwards the transport deadline', async () => {
    const { request } = setup('root_http', { code: 0, data: { items: [{ message_id: 'om_root', thread_id: 'omt_native', root_id: null }] } });
    const controller = new AbortController();
    await expect(getThreadRootMessageId('root_http', 'omt_native', { timeoutMs: 1_200, signal: controller.signal })).resolves.toBe('om_root');
    expect(request).toHaveBeenCalledExactlyOnceWith({
      method: 'GET', url: '/open-apis/im/v1/messages',
      params: { container_id_type: 'thread', container_id: 'omt_native', sort_type: 'ByCreateTimeAsc', page_size: 1 },
      timeout: 1_200, signal: controller.signal,
    });
    expect(request.mock.calls[0]![0]).not.toHaveProperty('data');
  });
  it.each([
    { code: 0, data: { items: [] } },
    { code: 0, data: { items: [{ message_id: 'om_reply', thread_id: 'omt_native', root_id: 'om_root' }] } },
    { code: 0, data: { items: [{ message_id: 'om_root', thread_id: 'omt_other' }] } },
    { code: 0, data: { items: [{ message_id: 'not_a_message', thread_id: 'omt_native' }] } },
  ])('does not invent a root from an incomplete or contradictory response %j', async response => {
    setup('root_incomplete', response);
    await expect(getThreadRootMessageId('root_incomplete', 'omt_native')).resolves.toBeUndefined();
  });
  it('preserves API failures and refuses malformed thread ids without a request', async () => {
    const { request } = setup('root_error', { code: 99991672, msg: 'denied' });
    await expect(getThreadRootMessageId('root_error', 'omt_native')).rejects.toMatchObject({ code: 99991672 });
    await expect(getThreadRootMessageId('root_error', 'om_root')).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
  });
});
