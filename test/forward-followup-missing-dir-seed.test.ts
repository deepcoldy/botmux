/**
 * Regression: a persisted forward-followup seed whose dispatch terminally fails
 * with MissingWorkingDirError is retired only after its recovery notice is
 * confirmed published. A pending, failed, absent, or timed-out publication keeps
 * the seed retryable so the message and its only recovery hint cannot both vanish.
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
import {
  MissingWorkingDirError,
  publishWorkingDirRecovery,
  publishWorkingDirRecoveryConfirmation,
  waitForMissingWorkingDirRecoveryPublication,
} from '../src/core/working-dir-recovery.js';
import { registerBot } from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';

const APP_ID = 'app-ff-missing-dir-seed';
const GONE = `${process.env.SESSION_DATA_DIR}/deleted-worktree/botmux`;
let publisherBotRegistered = false;

function makeRecoverySession(rootMessageId: string): DaemonSession {
  if (!publisherBotRegistered) {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: ['ou_ff_sender'],
      defaultWorkingDir: GONE,
    });
    publisherBotRegistered = true;
  }
  return {
    session: {
      sessionId: `sid-${rootMessageId}`,
      rootMessageId,
      chatId: 'chat-ff-seed',
      chatType: 'group',
      status: 'active',
      workingDir: GONE,
    },
    larkAppId: APP_ID,
    chatId: 'chat-ff-seed',
    chatType: 'group',
    scope: 'thread',
    worker: null,
    workingDir: GONE,
  } as unknown as DaemonSession;
}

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

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
  it('waits for recovery publication before removing the seed and never replays it afterward', async () => {
    const seedId = 'msg-ff-terminal-seed';
    putForwardFollowup(APP_ID, {
      messageId: seedId,
      dueAt: Date.now() - 1,
      payload: makeSeedPayload(seedId),
    });
    const publication = makeDeferred<boolean>();

    const first = makeHandlers(() => {
      const error = new MissingWorkingDirError('/data00/wt/deleted-worktree');
      error.recoveryPublication = publication.promise;
      throw error;
    });
    const runtime1 = startRuntime(first.handlers);

    // The fork refusal has happened, but neither card nor fallback text has
    // settled. The durable seed must still survive a crash in this window.
    await waitUntil(() => first.calls.length === 1);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(listForwardFollowups(APP_ID).map(record => record.messageId)).toEqual([seedId]);

    publication.resolve(true);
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

  it('retains the seed when recovery publication reports failure and retries it on restart', async () => {
    const seedId = 'msg-ff-publication-failed-seed';
    putForwardFollowup(APP_ID, {
      messageId: seedId,
      dueAt: Date.now() - 1,
      payload: makeSeedPayload(seedId),
    });
    const publication = makeDeferred<boolean>();

    const first = makeHandlers(() => {
      const error = new MissingWorkingDirError('/data00/wt/deleted-worktree');
      error.recoveryPublication = publication.promise;
      throw error;
    });
    const runtime1 = startRuntime(first.handlers);
    await waitUntil(() => first.calls.length === 1);
    publication.resolve(false);

    // Both card and fallback text failed: deleting now would silently lose the
    // historical message and its only recovery notice.
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(listForwardFollowups(APP_ID).map(record => record.messageId)).toEqual([seedId]);
    runtime1.close();

    const second = makeHandlers(() => undefined);
    const runtime2 = startRuntime(second.handlers);
    await waitUntil(() => listForwardFollowups(APP_ID).length === 0);
    expect(second.calls).toHaveLength(1);
    runtime2.close();
  });

  it('retains the seed when a forced /repo publication supersedes the pending one before delivery', async () => {
    const seedId = 'msg-ff-superseded-publication-seed';
    putForwardFollowup(APP_ID, {
      messageId: seedId,
      dueAt: Date.now() - 1,
      payload: makeSeedPayload(seedId),
    });
    const ds = makeRecoverySession(seedId);
    const replyAttempts: Array<string | undefined> = [];
    const deps = {
      lastRepoScan: new Map(),
      sessionReply: async (_root: string, _content: string, msgType?: string): Promise<string> => {
        replyAttempts.push(msgType);
        throw new Error('card and fallback text both failed');
      },
    };

    // Both calls replace ds.workingDirRecovery synchronously before their first
    // await. The forced bare-/repo call therefore deterministically supersedes
    // the original before either git lookup or network send can settle.
    const original = publishWorkingDirRecoveryConfirmation(ds, GONE, deps, { turnId: seedId });
    let originalSettled = false;
    const observedOriginal = original.then(
      delivered => { originalSettled = true; return delivered; },
      () => { originalSettled = true; return false; },
    );
    const forced = publishWorkingDirRecovery(ds, GONE, deps, { force: true });
    const forcedFailed = forced.then(() => false, () => true);

    const first = makeHandlers(() => {
      const error = new MissingWorkingDirError(GONE);
      error.recoveryPublication = observedOriginal;
      throw error;
    });
    const runtime1 = startRuntime(first.handlers);
    await waitUntil(() => first.calls.length === 1 && originalSettled);
    expect(await forcedFailed).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 60));

    // Only the forced card + fallback were attempted, and neither delivered.
    // The superseded original was a no-op, not evidence of a successful notice.
    expect(replyAttempts).toEqual(['interactive', 'text']);
    expect(listForwardFollowups(APP_ID).map(record => record.messageId)).toEqual([seedId]);
    runtime1.close();
  });

  it('retains the seed when a queued-opening retry dedupes behind an original publish that later fails', async () => {
    const seedId = 'msg-ff-deduped-publication-seed';
    const ds = makeRecoverySession(seedId);
    const originalCard = makeDeferred<string>();
    let replyAttempts = 0;
    const deps = {
      lastRepoScan: new Map(),
      sessionReply: async (_root: string, _content: string, _msgType?: string): Promise<string> => {
        replyAttempts += 1;
        if (replyAttempts === 1) return originalCard.promise;
        throw new Error('fallback text failed');
      },
    };
    const original = publishWorkingDirRecoveryConfirmation(ds, GONE, deps, { turnId: 'om_original' });
    let originalSettled = false;
    const observedOriginal = original.then(
      () => { originalSettled = true; },
      () => { originalSettled = true; },
    );
    await waitUntil(() => replyAttempts === 1);

    // This turn shape is used by durable queued-opening reforks. The real
    // publisher dedupes it behind the pending card and sends nothing.
    const dedupedRetry = publishWorkingDirRecoveryConfirmation(
      ds, GONE, deps, { turnId: `queued-opening:${ds.session.sessionId}` },
    );
    putForwardFollowup(APP_ID, {
      messageId: seedId,
      dueAt: Date.now() - 1,
      payload: makeSeedPayload(seedId),
    });
    const first = makeHandlers(() => {
      const error = new MissingWorkingDirError(GONE);
      error.recoveryPublication = dedupedRetry;
      throw error;
    });
    const runtime1 = startRuntime(first.handlers);
    await waitUntil(() => first.calls.length === 1);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(replyAttempts).toBe(1);
    expect(listForwardFollowups(APP_ID).map(record => record.messageId)).toEqual([seedId]);

    // The original card and its fallback now fail. The earlier dedup no-op must
    // not have deleted the only durable copy while this publish was pending.
    originalCard.reject(new Error('original card failed'));
    await observedOriginal;
    await waitUntil(() => originalSettled && replyAttempts === 2);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(listForwardFollowups(APP_ID).map(record => record.messageId)).toEqual([seedId]);
    runtime1.close();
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

  it('does not treat a missing-directory error without publication evidence as delivered', async () => {
    expect(await waitForMissingWorkingDirRecoveryPublication(new MissingWorkingDirError('/gone'))).toBe(false);
  });

  it('requires literal true rather than treating a void publication as delivery', async () => {
    const error = new MissingWorkingDirError('/gone');
    error.recoveryPublication = Promise.resolve();
    expect(await waitForMissingWorkingDirRecoveryPublication(error)).toBe(false);
  });

  it('does not treat a rejected recovery publication as delivered', async () => {
    const error = new MissingWorkingDirError('/gone');
    error.recoveryPublication = Promise.reject(new Error('card and fallback text both failed'));
    expect(await waitForMissingWorkingDirRecoveryPublication(error)).toBe(false);
  });

  it('bounds the wait for a wrapped publication that never settles', async () => {
    const error = new MissingWorkingDirError('/gone');
    error.recoveryPublication = new Promise(() => undefined);
    const wrapped = new Error('dispatch failed', { cause: error });
    expect(await waitForMissingWorkingDirRecoveryPublication(wrapped, 20)).toBe(false);
  });
});
