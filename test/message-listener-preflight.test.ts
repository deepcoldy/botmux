import { describe, afterEach, expect, it, vi } from 'vitest';
import type { BotState } from '../src/bot-registry.js';
import { classifyListenerMessage, closeListenerPreflightPools } from '../src/services/message-listener-preflight.js';

const mocks = vi.hoisted(() => ({
  startHost: vi.fn(),
  run: vi.fn(),
}));

vi.mock('../src/services/codex-app-threads.js', () => ({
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
    close() { this.isClosed = true; }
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
});
