import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/im/lark/client.js', () => ({
  sendUserMessage: vi.fn(),
  sendEphemeralCard: vi.fn(),
  updateMessage: vi.fn(async () => undefined),
  deleteEphemeralCard: vi.fn(async () => true),
}));

import { AuthLinkWriteCancelledError } from '../src/core/auth-link-delivery.js';
import {
  __resetUnattendedNoticesForTest,
  deliverUnattendedLapse,
  privateCardSender,
  privateNoticeSender,
} from '../src/core/capability-authorization.js';
import { sendEphemeralCard, sendUserMessage } from '../src/im/lark/client.js';
import { LarkApiError } from '../src/im/lark/lark-errors.js';

const direct = vi.mocked(sendUserMessage);
const ephemeral = vi.mocked(sendEphemeralCard);
const botConfig = { larkAppId: 'cli_auth_state' } as any;
const entry = { provider: 'bytedcli' as const, url: 'https://platform.example.test/credentials', platformLegacy: true as const };

function lapse(
  sendDirect: (openId: string, text: string) => Promise<unknown>,
  sendCard: (openId: string, card: string) => Promise<unknown>,
  isCurrent: () => boolean = () => true,
) {
  return () => deliverUnattendedLapse({
    appId: 'cli_auth_state', taskId: 'task_auth_state', taskName: 'nightly', openId: 'ou_auth_state', locale: 'zh',
    botConfig, entries: [entry], sendDirect, sendCard, chatId: 'oc_auth_state', isCurrent,
  });
}

beforeEach(() => {
  __resetUnattendedNoticesForTest();
  direct.mockReset();
  ephemeral.mockReset();
});
afterEach(() => {
  __resetUnattendedNoticesForTest();
  vi.restoreAllMocks();
});

describe('authorization delivery state', () => {
  it('retains DM uncertainty when the ephemeral fallback is cancelled', async () => {
    let current = true;
    direct.mockRejectedValueOnce(new Error('DM accepted; response lost'));
    ephemeral.mockImplementationOnce(async () => {
      current = false;
      throw new AuthLinkWriteCancelledError();
    });
    const sendDirect = vi.fn(async () => 'om_text');
    const sendCard = privateCardSender('cli_auth_state', { chatId: 'oc_auth_state', chatType: 'group' }, () => current);
    const request = lapse(sendDirect, sendCard, () => current);

    expect(await request()).toBe('undelivered');
    current = true;
    expect(await request()).toBe('undelivered');
    expect(direct).toHaveBeenCalledTimes(1);
    expect(sendDirect).not.toHaveBeenCalled();
  });

  it('retains text-DM uncertainty when the fence cancels before ephemeral', async () => {
    let current = true;
    direct.mockImplementationOnce(async () => {
      current = false;
      throw new Error('DM accepted; response lost');
    });
    const sendDirect = privateNoticeSender(
      'cli_auth_state', { chatId: 'oc_auth_state', chatType: 'group' }, () => current,
    );
    const request = () => deliverUnattendedLapse({
      appId: 'cli_auth_state', taskId: 'task_text_uncertain', taskName: 'nightly', openId: 'ou_auth_state',
      locale: 'zh', botConfig, entries: [entry], sendDirect, chatId: 'oc_auth_state', isCurrent: () => true,
    });

    expect(await request()).toBe('undelivered');
    expect(direct).toHaveBeenCalledTimes(1);
    expect(ephemeral).not.toHaveBeenCalled();
    // The retained unknown claim suppresses a duplicate DM on the next refusal.
    current = true;
    expect(await request()).toBe('undelivered');
    expect(direct).toHaveBeenCalledTimes(1);
  });

  it('keeps unknown claims when the post-delivery Meego fence invalidates the notice', async () => {
    let meegoCurrent = true;
    direct.mockImplementationOnce(async () => {
      meegoCurrent = false;
      throw new Error('DM accepted; response lost');
    });
    const sendDirect = privateNoticeSender(
      'cli_auth_state', { chatId: 'oc_auth_state', chatType: 'group' }, () => true,
    );
    const request = () => deliverUnattendedLapse({
      appId: 'cli_auth_state', taskId: 'task_meego_fence', taskName: 'nightly', openId: 'ou_auth_state',
      locale: 'zh', botConfig, entries: [entry], sendDirect, chatId: 'oc_auth_state',
      isCurrent: () => true, meegoLinkCurrent: () => meegoCurrent,
    });

    expect(await request()).toBe('undelivered');
    expect(direct).toHaveBeenCalledTimes(1);
    // The invalidated fence must not roll back the uncertain write's claim.
    meegoCurrent = true;
    expect(await request()).toBe('undelivered');
    expect(direct).toHaveBeenCalledTimes(1);
  });

  it('releases a definite availability refusal after the fallback is cancelled', async () => {
    let current = true;
    direct.mockRejectedValueOnce(new LarkApiError('out of availability', 230013));
    ephemeral.mockImplementationOnce(async () => {
      current = false;
      throw new AuthLinkWriteCancelledError();
    });
    const sendDirect = vi.fn(async () => 'om_text');
    const sendCard = privateCardSender('cli_auth_state', { chatId: 'oc_auth_state', chatType: 'group' }, () => current);
    const request = lapse(sendDirect, sendCard, () => current);

    expect(await request()).toBe('undelivered');
    direct.mockResolvedValueOnce('om_retry');
    current = true;
    expect(await request()).toBe('delivered');
    expect(direct).toHaveBeenCalledTimes(2);
    expect(sendDirect).not.toHaveBeenCalled();
  });

  it.each([
    ['internal 2200', () => new LarkApiError('internal', 2200)],
    ['in-flight 230049', () => new LarkApiError('being sent', 230049)],
    ['HTTP 500', () => Object.assign(new Error('server error'), { response: { status: 500, data: { code: 2200 } } })],
    ['response loss', () => new Error('socket hang up')],
  ])('retains an uncertain card claim after %s instead of retrying immediately', async (_name, failure) => {
    const sendCard = vi.fn()
      .mockRejectedValueOnce(failure())
      .mockResolvedValueOnce('om_duplicate_candidate');
    const sendDirect = vi.fn().mockRejectedValueOnce(new LarkApiError('out of availability', 230013));
    const request = lapse(sendDirect, sendCard);

    expect(await request()).toBe('undelivered');
    expect(await request()).toBe('undelivered');
    expect(sendCard).toHaveBeenCalledTimes(1);
    expect(sendDirect).toHaveBeenCalledTimes(1);
  });

  it('still retries immediately after deterministic card and availability refusals', async () => {
    const sendCard = vi.fn()
      .mockRejectedValueOnce(new LarkApiError('card rejected', 230099))
      .mockResolvedValueOnce('om_retry');
    const sendDirect = vi.fn().mockRejectedValueOnce(new LarkApiError('out of availability', 230013));
    const request = lapse(sendDirect, sendCard);

    expect(await request()).toBe('undelivered');
    expect(await request()).toBe('delivered');
    expect(sendCard).toHaveBeenCalledTimes(2);
  });

  it('combines static capabilities into one card and one text fallback', async () => {
    const entries = [
      { provider: 'bytedcli' as const, url: 'https://cloud.example.test/auth' },
      { provider: 'meego' as const, url: 'https://meego.example.test/device' },
    ];
    const sendCard = vi.fn(async () => 'om_compound');
    const sendDirect = vi.fn(async () => 'om_text');
    const request = () => deliverUnattendedLapse({
      appId: 'cli_auth_state', taskId: 'task_compound', taskName: 'nightly', openId: 'ou_auth_state', locale: 'zh',
      botConfig, entries, sendDirect, sendCard, chatId: 'oc_auth_state', isCurrent: () => true,
    });
    expect(await request()).toBe('delivered');
    expect(sendCard).toHaveBeenCalledTimes(1);
    expect(sendCard.mock.calls[0]?.[1]).toContain(entries[0].url);
    expect(sendCard.mock.calls[0]?.[1]).toContain(entries[1].url);
    expect(sendDirect).not.toHaveBeenCalled();

    __resetUnattendedNoticesForTest();
    sendCard.mockRejectedValueOnce(new LarkApiError('card rejected', 230099));
    expect(await request()).toBe('delivered');
    expect(sendDirect).toHaveBeenCalledTimes(1);
    expect(sendDirect.mock.calls[0]?.[1]).toContain(entries[0].url);
    expect(sendDirect.mock.calls[0]?.[1]).toContain(entries[1].url);
  });

  it('holds an unknown stable claim within one notice cadence, then retries', async () => {
    const now = vi.spyOn(Date, 'now');
    const startedAt = 1_800_000_000_000;
    now.mockReturnValue(startedAt);
    const sendCard = vi.fn(async () => { throw new Error('card response lost'); });
    const sendDirect = vi.fn(async () => { throw new Error('text response lost'); });
    const request = lapse(sendDirect, sendCard);

    expect(await request()).toBe('undelivered');
    now.mockReturnValue(startedAt + 59 * 60_000);
    expect(await request()).toBe('undelivered');
    expect(sendCard).toHaveBeenCalledTimes(1);
    expect(sendDirect).toHaveBeenCalledTimes(1);

    sendCard.mockResolvedValueOnce('om_retry_after_window');
    now.mockReturnValue(startedAt + 61 * 60_000);
    expect(await request()).toBe('delivered');
    expect(sendCard).toHaveBeenCalledTimes(2);
    expect(sendDirect).toHaveBeenCalledTimes(1);

    expect(await request()).toBe('delivered');
    expect(sendCard).toHaveBeenCalledTimes(2);
  });

  it('starts the unknown retry window when a long delivery settles', async () => {
    const now = vi.spyOn(Date, 'now');
    const startedAt = 1_800_000_000_000;
    let clock = startedAt;
    now.mockImplementation(() => clock);
    let rejectFirst!: (error: unknown) => void;
    const firstCard = new Promise<string>((_resolve, reject) => { rejectFirst = reject; });
    const sendCard = vi.fn().mockReturnValueOnce(firstCard);
    const sendDirect = vi.fn(async () => { throw new Error('text response lost'); });
    const request = lapse(sendDirect, sendCard);

    const first = request();
    await vi.waitFor(() => expect(sendCard).toHaveBeenCalledTimes(1));
    clock += 61 * 60_000;
    rejectFirst(new Error('card response lost'));
    expect(await first).toBe('undelivered');

    expect(await request()).toBe('undelivered');
    expect(sendCard).toHaveBeenCalledTimes(1);
    expect(sendDirect).toHaveBeenCalledTimes(1);

    sendCard.mockResolvedValueOnce('om_retry_after_settlement_window');
    clock += 61 * 60_000;
    expect(await request()).toBe('delivered');
    expect(sendCard).toHaveBeenCalledTimes(2);
  });
});
