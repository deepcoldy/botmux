import { describe, afterEach, expect, it, vi } from 'vitest';
import { logger } from '../src/utils/logger.js';
import { CodexAppServerRequestError } from '../src/services/codex-app-threads.js';
import type { BotState } from '../src/bot-registry.js';
import { classifyListenerMessage, closeListenerPreflightPools } from '../src/services/message-listener-preflight.js';

const mocks = vi.hoisted(() => ({
  startHost: vi.fn(),
  closeHost: vi.fn(),
  run: vi.fn(),
}));

vi.mock('../src/services/codex-app-threads.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/codex-app-threads.js')>(),
  isolatedCodexTitleEnv: () => ({ env: {} }),
  TITLE_DISABLED_FEATURES: {},
  CodexAppServerProbe: class CodexAppServerProbe {
    static nextThreadId = 0;
    isClosed = false;
    constructor() { mocks.startHost(); }
    async initialize() {}
    async request() { return { thread: { id: String(++CodexAppServerProbe.nextThreadId), ephemeral: true } }; }
    generateStructuredTurn(threadId: string, input: unknown) { return mocks.run(threadId, input); }
    async cleanupStructuredThread() {}
    close() { this.isClosed = true; mocks.closeHost(); }
  },
}));

const bot = { config: { larkAppId: 'cli_intake', cliId: 'codex' } } as BotState;
const request = (messageId: string, chatId = 'oc_intake', signal?: AbortSignal) => classifyListenerMessage(bot, chatId, {
  messageId,
  messageType: 'text',
  rawContent: JSON.stringify({ text: 'The search panel fails to load' }),
  config: { enabled: true, prompt: 'Accept an actionable bug' },
}, { signal });

afterEach(() => {
  closeListenerPreflightPools();
  vi.resetAllMocks();
});

describe('listener preflight pool', () => {
  it('shares a verdict across duplicate deliveries without sharing caller cancellation', async () => {
    let complete!: (value: string) => void;
    mocks.run.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const controller = new AbortController();
    const polled = request('om_same', 'oc_intake', controller.signal);
    const live = request('om_same');
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledOnce());
    controller.abort();
    expect((await polled).decision).toBe('unavailable');
    complete('{"decision":"allow"}');
    expect((await live).decision).toBe('allow');
    expect((await request('om_same')).decision).toBe('allow');
    expect(mocks.startHost).toHaveBeenCalledOnce();
    expect(mocks.run).toHaveBeenCalledOnce();
  });

  it('reuses the group host, isolates its threads and retries malformed output', async () => {
    mocks.run.mockResolvedValueOnce('{"decision":"allow","extra":true}');
    mocks.run.mockResolvedValue('{"decision":"deny"}');
    expect((await request('om_same')).decision).toBe('unavailable');
    expect((await request('om_same')).decision).toBe('deny');
    expect((await request('om_other')).decision).toBe('deny');
    expect(mocks.startHost).toHaveBeenCalledOnce();
    expect(new Set(mocks.run.mock.calls.map(([thread]) => thread)).size).toBe(3);
    expect((await request('om_same', 'oc_another')).decision).toBe('deny');
    expect(mocks.startHost).toHaveBeenCalledTimes(2);
  });

  it('reclaims the least recently used idle pool and processes the newcomer', async () => {
    mocks.run.mockResolvedValue('{"decision":"allow"}');
    await request('om_recent', 'oc_recent');
    await request('om_oldest', 'oc_oldest');
    await request('om_recent', 'oc_recent');

    // Feed groups until the first eviction, without pinning the process limit.
    for (let index = 0; index < 128 && !mocks.closeHost.mock.calls.length; index++) {
      expect((await request('om_candidate', `oc_new_${index}`)).decision).toBe('allow');
    }
    expect(mocks.closeHost).toHaveBeenCalledOnce();
    const count = mocks.startHost.mock.calls.length;
    expect((await request('om_recent', 'oc_recent')).decision).toBe('allow');
    expect(mocks.startHost).toHaveBeenCalledTimes(count);
    expect((await request('om_oldest', 'oc_oldest')).decision).toBe('allow');
    expect(mocks.startHost).toHaveBeenCalledTimes(count + 1);
  });

  it('reports saturation without evicting an active host and allows a later retry', async () => {
    let release!: (value: string) => void;
    mocks.run.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const chats = Array.from({ length: 64 }, (_, index) => `oc_busy_${index}`);
    const requests = chats.map(chatId => request('om_request', chatId));
    try {
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('reason=pool_capacity')));
      expect(mocks.closeHost).not.toHaveBeenCalled();
      release('{"decision":"allow"}');
      const decisions = await Promise.all(requests);
      const rejected = decisions.findIndex(verdict => verdict.decision === 'unavailable');
      expect(rejected).toBeGreaterThanOrEqual(0);
      expect(decisions.some(verdict => verdict.decision === 'allow')).toBe(true);
      expect((await request('om_request', chats[rejected])).decision).toBe('allow');
    } finally {
      release('{"decision":"allow"}');
      await Promise.all(requests);
      warn.mockRestore();
    }
  });

  it('reports the RPC code without logging provider details', async () => {
    const details = 'private provider response with /tmp/private-path';
    mocks.run.mockRejectedValue(new CodexAppServerRequestError('turn/start', -32001, details, { details }));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect((await request('om_rpc_error')).decision).toBe('unavailable');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('rpcCode=-32001'));
      expect(JSON.stringify(warn.mock.calls)).not.toContain(details);
    } finally {
      warn.mockRestore();
    }
  });
});
