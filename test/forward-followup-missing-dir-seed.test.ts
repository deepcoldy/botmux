/**
 * Regression: a persisted forward-followup seed whose dispatch terminally fails
 * with MissingWorkingDirError must be retired immediately.
 *
 * The fork boundary publishes the working-dir recovery card/notice BEFORE
 * throwing MissingWorkingDirError. Keeping the seed meant every daemon restart
 * replayed the same historical message and posted another recovery card into
 * the topic (production saw five repeats). Transient failures must keep the seed
 * so the next restart retries.
 *
 * This file drives the REAL createLarkEventDispatcherRuntime restore path with
 * the REAL forward-followup store on the fenced data dir — no fs/module mocks —
 * so it runs on both Vitest and `bun test`.
 *
 * Run:
 *   bun run vitest run --project unit test/forward-followup-missing-dir-seed.test.ts
 *   PATH=/root/.bun/bin:$PATH bun test test/forward-followup-missing-dir-seed.test.ts
 */
// Must stay first: this file touches the real store, so refuse outside the fence.
import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  listForwardFollowups,
  putForwardFollowup,
  removeForwardFollowup,
} from '../src/im/lark/forward-followup-store.js';
import {
  createLarkEventDispatcherRuntime,
  markForwardFollowupsSessionsReady,
  type EventHandlers,
} from '../src/im/lark/event-dispatcher.js';
import { MissingWorkingDirError } from '../src/core/working-dir-recovery.js';

const APP_ID = 'app-ff-missing-dir-seed';

interface SpyCall {
  data: unknown;
  ctx: unknown;
}

function makeHandlers(impl: (data: unknown, ctx: unknown) => unknown): {
  handlers: EventHandlers;
  calls: SpyCall[];
} {
  const calls: SpyCall[] = [];
  const handleNewTopic = (data: unknown, ctx: unknown) => {
    calls.push({ data, ctx });
    return impl(data, ctx);
  };
  const handlers = {
    handleNewTopic,
    handleThreadReply: handleNewTopic,
  } as unknown as EventHandlers;
  return { handlers, calls };
}

function makeSeedPayload(messageId: string) {
  return {
    data: {
      message_id: messageId,
      chat_id: 'chat-ff-seed',
      sender: { sender_id: { open_id: 'ou_ff_sender' } },
      message: { message_type: 'text', content: '{"text":"@BotA restored seed"}' },
    },
    ctx: {
      chatId: 'chat-ff-seed',
      messageId,
      chatType: 'group',
      scope: 'thread',
      anchor: messageId,
      larkAppId: APP_ID,
    },
    ownsSession: false,
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (!predicate()) throw new Error('timed out waiting for condition');
}

function startRuntime(handlers: EventHandlers) {
  const runtime = createLarkEventDispatcherRuntime(APP_ID, 'secret', handlers);
  markForwardFollowupsSessionsReady(APP_ID);
  return runtime;
}

afterEach(() => {
  // Keep the shared fenced data dir clean between cases (same app id).
  for (const record of listForwardFollowups(APP_ID)) {
    removeForwardFollowup(APP_ID, record.messageId);
  }
});

describe('persisted forward-followup seed vs terminal missing-working-dir', () => {
  it('removes the seed after MissingWorkingDirError and never replays it on a second startup', async () => {
    const seedId = 'msg-ff-terminal-seed';
    putForwardFollowup(APP_ID, {
      messageId: seedId,
      dueAt: Date.now() - 1,
      payload: makeSeedPayload(seedId),
    });

    const first = makeHandlers(() => {
      // The fork boundary has already fired onMissingWorkingDir -> recovery card.
      throw new MissingWorkingDirError('/data00/wt/deleted-worktree');
    });
    const runtime1 = startRuntime(first.handlers);

    // The terminal refusal retires the durable seed.
    await waitUntil(() => listForwardFollowups(APP_ID).length === 0);
    expect(first.calls).toHaveLength(1);
    expect(first.calls[0]?.ctx).toMatchObject({ anchor: seedId });
    runtime1.close();

    // Simulate a daemon restart: a fresh runtime reloads the store. With the
    // seed gone there is nothing to dispatch and no second card can be produced.
    const second = makeHandlers(() => {
      throw new Error('must not be called');
    });
    const runtime2 = createLarkEventDispatcherRuntime(APP_ID, 'secret', second.handlers);
    markForwardFollowupsSessionsReady(APP_ID);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(listForwardFollowups(APP_ID)).toEqual([]);
    expect(second.calls).toHaveLength(0);
    runtime2.close();
  });

  it('keeps the seed for a transient failure so the next startup retries it', async () => {
    const seedId = 'msg-ff-transient-seed';
    putForwardFollowup(APP_ID, {
      messageId: seedId,
      dueAt: Date.now() - 1,
      payload: makeSeedPayload(seedId),
    });

    const first = makeHandlers(() => {
      throw new Error('network temporarily unavailable');
    });
    const runtime1 = startRuntime(first.handlers);

    // The first dispatch ran and failed transiently...
    await waitUntil(() => first.calls.length === 1);
    await new Promise(resolve => setTimeout(resolve, 60));
    // ...but the seed survives for the next restart.
    const retained = listForwardFollowups(APP_ID);
    expect(retained).toHaveLength(1);
    expect(retained[0]?.messageId).toBe(seedId);
    runtime1.close();

    // The next startup retries the same seed; a successful dispatch retires it.
    const second = makeHandlers(() => undefined);
    const runtime2 = startRuntime(second.handlers);
    await waitUntil(() => listForwardFollowups(APP_ID).length === 0);
    expect(second.calls).toHaveLength(1);
    runtime2.close();
  });

  it('classifies wrapped MissingWorkingDirError through a cause chain', async () => {
    const { isTerminalMissingWorkingDirError } = await import('../src/core/working-dir-recovery.js');
    const wrapped = new Error('dispatch failed') as Error & { cause?: unknown };
    wrapped.cause = new MissingWorkingDirError('/gone');
    expect(isTerminalMissingWorkingDirError(wrapped)).toBe(true);
    expect(isTerminalMissingWorkingDirError(new Error('ECONNRESET'))).toBe(false);
    expect(isTerminalMissingWorkingDirError(undefined)).toBe(false);
  });
});
