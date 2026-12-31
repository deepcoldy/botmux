import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listChatMessagesUntilMock = vi.fn();
const ensureBotOpenIdMock = vi.fn(async () => 'ou_self_bot');
const getBotMock = vi.fn();

vi.mock('../src/im/lark/client.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return {
    ...actual,
    listChatMessagesUntil: (...args: unknown[]) => listChatMessagesUntilMock(...args),
  };
});

vi.mock('../src/bot-registry.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/bot-registry.js')>();
  return {
    ...actual,
    getBot: (...args: unknown[]) => getBotMock(...args),
    ensureBotOpenId: (...args: unknown[]) => ensureBotOpenIdMock(...args),
  };
});

import {
  __pollMessageListenersOnceForTest,
  __setMessageListenerPollTransientRetryDelayMsForTest,
  isTransientListenerPollTransportError,
} from '../src/im/lark/event-dispatcher.js';
import { LarkCallTimeoutError } from '../src/im/lark/lark-get.js';

describe('message-listener poll transient transport retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __setMessageListenerPollTransientRetryDelayMsForTest(0);
    getBotMock.mockReturnValue({
      botOpenId: 'ou_self_bot',
      config: {
        larkAppId: 'cli_listener_retry',
        messageListeners: [
          {
            id: 'ml_1',
            chatId: 'oc_retry_chat_1',
            enabled: true,
            prompt: 'listen',
          },
        ],
      },
    });
  });

  afterEach(() => {
    __setMessageListenerPollTransientRetryDelayMsForTest();
  });

  it('classifies transient socket resets as retryable while failing closed on aborts, timeouts, 4xx, and Lark business codes', () => {
    const econnreset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    expect(isTransientListenerPollTransportError(econnreset)).toBe(true);

    const wrappedCause = new Error('request failed', {
      cause: Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
    });
    expect(isTransientListenerPollTransportError(wrappedCause)).toBe(true);

    expect(isTransientListenerPollTransportError(new Error('socket hang up'))).toBe(true);

    const ac = new AbortController();
    ac.abort();
    expect(isTransientListenerPollTransportError(econnreset, ac.signal)).toBe(false);

    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    expect(isTransientListenerPollTransportError(abortErr)).toBe(false);

    const timeoutErr = new LarkCallTimeoutError('poll chat', 15_000);
    expect(isTransientListenerPollTransportError(timeoutErr)).toBe(false);
    const timeoutWithTransportCode = Object.assign(
      new LarkCallTimeoutError('poll chat', 15_000),
      { code: 'ECONNRESET' },
    );
    expect(isTransientListenerPollTransportError(timeoutWithTransportCode)).toBe(false);

    const http403 = Object.assign(new Error('Request failed with status code 403'), {
      response: { status: 403, data: { code: 230002, msg: 'bot not in chat' } },
    });
    expect(isTransientListenerPollTransportError(http403)).toBe(false);
    const http403WithTransportCode = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
      response: { status: 403 },
    });
    expect(isTransientListenerPollTransportError(http403WithTransportCode)).toBe(false);

    const http429 = Object.assign(new Error('rate limited'), {
      response: { status: 429, data: { code: 99991400, msg: 'frequency limit' } },
    });
    expect(isTransientListenerPollTransportError(http429)).toBe(false);

    const businessCodeWithTransportMessage = Object.assign(
      new Error('read ECONNRESET (code: 230002)'),
      { code: 230002 },
    );
    expect(isTransientListenerPollTransportError(businessCodeWithTransportMessage)).toBe(false);

    const axiosTimeout = Object.assign(new Error('timeout of 15000ms exceeded'), {
      name: 'AxiosError',
      code: 'ECONNABORTED',
    });
    expect(isTransientListenerPollTransportError(axiosTimeout)).toBe(false);
    expect(isTransientListenerPollTransportError(new Error('read ETIMEDOUT'))).toBe(false);

    const textHttp403 = new Error('read ECONNRESET; Request failed with status code 403');
    expect(isTransientListenerPollTransportError(textHttp403)).toBe(false);

    const aggregatePermissionCause = new Error('read ECONNRESET', {
      cause: new AggregateError([
        Object.assign(new Error('Request failed'), { response: { status: 403 } }),
      ], 'batch failed'),
    });
    expect(isTransientListenerPollTransportError(aggregatePermissionCause)).toBe(false);

    const aggregateTransportCause = new Error('request failed', {
      cause: new AggregateError([
        Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      ], 'batch failed'),
    });
    expect(isTransientListenerPollTransportError(aggregateTransportCause)).toBe(true);

    let deepPermissionCause: unknown = Object.assign(
      new Error('Request failed with status code 403'),
      { response: { status: 403 } },
    );
    for (let i = 0; i < 9; i += 1) {
      deepPermissionCause = new Error('wrapped', { cause: deepPermissionCause });
    }
    expect(isTransientListenerPollTransportError(
      new Error('read ECONNRESET', { cause: deepPermissionCause }),
    )).toBe(false);

    let truncatedPermissionCause: unknown = Object.assign(
      new Error('Request failed with status code 403'),
      { response: { status: 403 } },
    );
    for (let i = 0; i < 70; i += 1) {
      truncatedPermissionCause = new Error('wrapped', { cause: truncatedPermissionCause });
    }
    expect(isTransientListenerPollTransportError(
      new Error('read ECONNRESET', { cause: truncatedPermissionCause }),
    )).toBe(false);

    const circularPermissionCauseA: any = new Error('read ECONNRESET');
    const circularPermissionCauseB: any = Object.assign(
      new Error('Request failed with status code 403'),
      { response: { status: 403 } },
    );
    circularPermissionCauseA.cause = circularPermissionCauseB;
    circularPermissionCauseB.cause = circularPermissionCauseA;
    expect(() => isTransientListenerPollTransportError(circularPermissionCauseA)).not.toThrow();
    expect(isTransientListenerPollTransportError(circularPermissionCauseA)).toBe(false);

    expect(isTransientListenerPollTransportError(
      new Error('request failed', { cause: 'socket hang up' }),
    )).toBe(true);

    expect(isTransientListenerPollTransportError(
      new Error('read ECONNRESET; connect ETIMEDOUT'),
    )).toBe(false);
    expect(isTransientListenerPollTransportError(
      new Error('read ECONNRESET', { cause: new Error('connect ETIMEDOUT') }),
    )).toBe(false);
    expect(isTransientListenerPollTransportError(
      new Error('read ECONNRESET; ECONNABORTED'),
    )).toBe(false);
    expect(isTransientListenerPollTransportError(
      new Error('request failed', { cause: 'socket hang up; timeout of 15000ms exceeded' }),
    )).toBe(false);

    expect(isTransientListenerPollTransportError(
      new Error('read ECONNRESET', { cause: 'Failed to list messages (code: 230002)' }),
    )).toBe(false);

    expect(isTransientListenerPollTransportError(
      new Error('read ECONNRESET; HTTP/1.1 403 Forbidden'),
    )).toBe(false);
    expect(isTransientListenerPollTransportError(
      new Error('read ECONNRESET; HTTP/2 429 Too Many Requests'),
    )).toBe(false);

    expect(() => isTransientListenerPollTransportError(
      new Error('read ECONNRESET', {
        cause: new AggregateError(Array.from({ length: 200_000 }, () => 'transport failure'), 'batch'),
      }),
    )).not.toThrow();
  });

  it('retries once on transient ECONNRESET and succeeds without tripping failure handling', async () => {
    listChatMessagesUntilMock
      .mockRejectedValueOnce(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
      .mockResolvedValueOnce([]);

    await __pollMessageListenersOnceForTest('cli_listener_retry', {} as any, Date.now());

    expect(listChatMessagesUntilMock).toHaveBeenCalledTimes(2);
  });

  it('retries only once when the second attempt also fails transiently', async () => {
    const transientErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    listChatMessagesUntilMock
      .mockRejectedValueOnce(transientErr)
      .mockRejectedValueOnce(transientErr);

    await __pollMessageListenersOnceForTest('cli_listener_retry', {} as any, Date.now());

    expect(listChatMessagesUntilMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry permanent permission / 4xx errors', async () => {
    const permErr = Object.assign(new Error('Request failed with status code 403'), {
      response: { status: 403, data: { code: 230002, msg: 'bot not in chat' } },
    });
    listChatMessagesUntilMock.mockRejectedValueOnce(permErr);

    await __pollMessageListenersOnceForTest('cli_listener_retry', {} as any, Date.now());

    expect(listChatMessagesUntilMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry Axios request timeouts', async () => {
    const timeoutErr = Object.assign(new Error('timeout of 15000ms exceeded'), {
      name: 'AxiosError',
      code: 'ECONNABORTED',
    });
    listChatMessagesUntilMock.mockRejectedValueOnce(timeoutErr);

    await __pollMessageListenersOnceForTest('cli_listener_retry', {} as any, Date.now());

    expect(listChatMessagesUntilMock).toHaveBeenCalledTimes(1);
  });

  it('aborts retry sleep immediately when poll signal is cancelled', async () => {
    vi.useFakeTimers();
    try {
      __setMessageListenerPollTransientRetryDelayMsForTest(10_000);
      const ac = new AbortController();
      listChatMessagesUntilMock.mockImplementationOnce(async () => {
        setTimeout(() => ac.abort(), 10);
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      });

      const poll = __pollMessageListenersOnceForTest('cli_listener_retry', {} as any, Date.now(), ac.signal);
      await vi.advanceTimersByTimeAsync(10);
      await poll;

      expect(listChatMessagesUntilMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
