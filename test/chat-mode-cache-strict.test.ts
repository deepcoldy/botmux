import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const mockLarkGet = vi.fn();
vi.mock('../src/im/lark/lark-get.js', () => ({
  larkGet: (...args: any[]) => mockLarkGet(...args),
  larkRequestDeadline: () => undefined,
}));

vi.mock('../src/bot-registry.js', () => ({
  getBotClient: vi.fn(() => ({})),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  getCachedChatMode,
  getCachedChatModeStrict,
  getChatMode,
  getChatModeStrict,
  getLastKnownChatMode,
} from '../src/im/lark/client.js';

const APP = 'app_mode_cache';
const OTHER_APP = 'app_mode_cache_other';
const CHAT = 'oc_mode_cache';

describe('chat mode cache provenance', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-05T00:00:00Z'));
    mockLarkGet.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('marks a successful strict query as strict', async () => {
    mockLarkGet.mockResolvedValue({ code: 0, data: { chat_mode: 'group' } });
    await expect(getChatModeStrict(APP, CHAT)).resolves.toBe('group');
    expect(getCachedChatMode(APP, CHAT)).toBe('group');
    expect(getCachedChatModeStrict(APP, CHAT)).toBe('group');
  });

  it('never treats the lenient unknown→group fallback as strict', async () => {
    mockLarkGet.mockResolvedValue({ code: 500, msg: 'boom' });
    const lenientChat = 'oc_mode_cache_lenient';
    await expect(getChatMode(APP, lenientChat)).resolves.toBe('group');
    expect(getCachedChatMode(APP, lenientChat)).toBeUndefined();
    expect(getCachedChatModeStrict(APP, lenientChat)).toBeUndefined();
  });

  it('does not cache the lenient fallback so the next event retries chat.get', async () => {
    const lenientChat = 'oc_mode_cache_retry';
    mockLarkGet.mockRejectedValue(new Error('timeout of 15000ms exceeded'));

    await expect(getChatMode(APP, lenientChat)).resolves.toBe('group');
    await expect(getChatMode(APP, lenientChat)).resolves.toBe('group');

    expect(mockLarkGet).toHaveBeenCalledTimes(2);
    expect(getCachedChatMode(APP, lenientChat)).toBeUndefined();
  });

  it('reuses an expired strict topic mode only for a transport failure', async () => {
    const staleTopicChat = 'oc_mode_cache_stale_topic';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await expect(getChatModeStrict(APP, staleTopicChat)).resolves.toBe('topic');

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);

    mockLarkGet.mockRejectedValueOnce(Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' }));
    await expect(getChatMode(APP, staleTopicChat)).resolves.toBe('topic');
  });

  it('recognizes a transport error from its message alone (no error code) and reuses strict topic', async () => {
    // Production log shape from #5021: the code is embedded in the message text
    // and the thrown value carries no enumerable `.code`.
    const staleTopicChat = 'oc_mode_cache_message_only';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, staleTopicChat);

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    mockLarkGet.mockRejectedValueOnce(new Error('ETIMEDOUT: connection timed out, read'));

    await expect(getChatMode(APP, staleTopicChat)).resolves.toBe('topic');
  });

  it('recognizes a bare system code in the message with no .code and reuses strict topic', async () => {
    // Review P2: a wrapped layer can drop `.code` and keep only `read ECONNRESET`.
    const staleTopicChat = 'oc_mode_cache_message_code_token';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, staleTopicChat);

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    mockLarkGet.mockRejectedValueOnce(new Error('read ECONNRESET'));

    await expect(getChatMode(APP, staleTopicChat)).resolves.toBe('topic');
  });

  it('matches the structured .code branch even when the message carries no network wording', async () => {
    // Independently pins the code path (the combined code+message cases do not).
    const staleTopicChat = 'oc_mode_cache_code_only';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, staleTopicChat);

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    mockLarkGet.mockRejectedValueOnce(Object.assign(new Error('read failed'), { code: 'ECONNRESET' }));

    await expect(getChatMode(APP, staleTopicChat)).resolves.toBe('topic');
  });

  it('matches a wrapped cause.code and the timeout error name', async () => {
    const causeChat = 'oc_mode_cache_cause_code';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, causeChat);
    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    mockLarkGet.mockRejectedValueOnce(Object.assign(new Error('wrapped'), { cause: { code: 'ETIMEDOUT' } }));
    await expect(getChatMode(APP, causeChat)).resolves.toBe('topic');

    const nameChat = 'oc_mode_cache_timeout_name';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, nameChat);
    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    mockLarkGet.mockRejectedValueOnce(Object.assign(new Error('deadline'), { name: 'LarkCallTimeoutError' }));
    await expect(getChatMode(APP, nameChat)).resolves.toBe('topic');
  });

  it('does not let a non-transport outer code mask a transient cause.code', async () => {
    const chat = 'oc_mode_cache_outer_masks_cause';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, chat);
    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    mockLarkGet.mockRejectedValueOnce(
      Object.assign(new Error('wrapped'), { code: 'ERR_BAD_REQUEST', cause: { code: 'ECONNRESET' } }),
    );
    await expect(getChatMode(APP, chat)).resolves.toBe('topic');
  });

  it('recognizes a structured Undici code in cause.code without relying on the message', async () => {
    const chat = 'oc_mode_cache_undici_structured';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, chat);
    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    mockLarkGet.mockRejectedValueOnce(Object.assign(new Error('wrapped'), { cause: { code: 'UND_ERR_SOCKET' } }));
    await expect(getChatMode(APP, chat)).resolves.toBe('topic');
  });

  it('coalesces concurrent call sites for one event into a single chat.get, then retries next event', async () => {
    // Review P2: warmer + ordering refresh + routing share one in-flight lookup.
    const chat = 'oc_mode_cache_single_flight';
    mockLarkGet.mockRejectedValue(new Error('timeout of 15000ms exceeded'));

    async function oneEvent() {
      await Promise.all([
        getChatModeStrict(APP, chat).catch(() => 'unknown' as const),
        getChatMode(APP, chat).catch(() => 'group' as const),
        getChatMode(APP, chat),
      ]);
    }

    await oneEvent();
    expect(mockLarkGet).toHaveBeenCalledTimes(1);
    await oneEvent();
    // The failure is not cached: the next event re-confirms.
    expect(mockLarkGet).toHaveBeenCalledTimes(2);
  });

  it('re-confirms a converted topology on recovery instead of keeping the stale mode', async () => {
    const staleTopicChat = 'oc_mode_cache_recovery';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, staleTopicChat);

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    mockLarkGet.mockRejectedValueOnce(new Error('timeout of 15000ms exceeded'));
    await expect(getChatMode(APP, staleTopicChat)).resolves.toBe('topic');

    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'group' } });
    await expect(getChatMode(APP, staleTopicChat)).resolves.toBe('group');
    expect(getCachedChatModeStrict(APP, staleTopicChat)).toBe('group');
  });

  it('does not reuse an expired strict mode for a non-transport API failure', async () => {
    const staleTopicChat = 'oc_mode_cache_api_failure';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, staleTopicChat);

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    mockLarkGet.mockResolvedValueOnce({ code: 500, msg: 'boom' });

    await expect(getChatMode(APP, staleTopicChat)).resolves.toBe('group');
    expect(getCachedChatModeStrict(APP, staleTopicChat)).toBeUndefined();
  });

  it('does not reuse an expired strict mode for an unrecognized chat mode', async () => {
    const staleTopicChat = 'oc_mode_cache_unrecognized';
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, staleTopicChat);

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'future-mode' } });

    await expect(getChatMode(APP, staleTopicChat)).resolves.toBe('group');
  });

  it('keeps the group default for a transport failure when there is no strict history', async () => {
    const coldChat = 'oc_mode_cache_cold_transport';
    mockLarkGet.mockRejectedValueOnce(Object.assign(new Error('ETIMEDOUT: connection timed out, read'), { code: 'ETIMEDOUT' }));

    await expect(getChatMode(APP, coldChat)).resolves.toBe('group');
  });

  it('keeps strict provenance isolated per app for the same chat', async () => {
    mockLarkGet.mockResolvedValue({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, CHAT);
    expect(getCachedChatModeStrict(APP, CHAT)).toBe('topic');
    expect(getCachedChatModeStrict(OTHER_APP, CHAT)).toBeUndefined();
  });

  it('expires strict entries after the TTL', async () => {
    mockLarkGet.mockResolvedValue({ code: 0, data: { chat_mode: 'group' } });
    await getChatModeStrict(APP, CHAT);
    expect(getCachedChatModeStrict(APP, CHAT)).toBe('group');
    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    expect(getCachedChatModeStrict(APP, CHAT)).toBeUndefined();
    expect(getLastKnownChatMode(APP, CHAT)).toEqual({ mode: 'group', fresh: false });
  });

  it('a failed strict query returns unknown even when an older strict cache exists', async () => {
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'group' } });
    await expect(getChatModeStrict(APP, CHAT)).resolves.toBe('group');
    mockLarkGet.mockResolvedValueOnce({ code: 500, msg: 'boom' });
    await expect(getChatModeStrict(APP, CHAT)).resolves.toBe('unknown');
  });
});
