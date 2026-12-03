import { expect, it, vi } from 'vitest';
import { CodexAppSideQuestion } from '../src/services/codex-app-side-question.js';

// The state machine under test drives an async RPC chain (config/read ->
// thread/fork -> turn/start -> event wait) between timer phases. Vitest's
// advanceTimers*Async drains the whole microtask queue; the Bun test shim's
// async timer helpers only drain one tick. Pump explicit microtask layers so
// the chain reaches the timer/wait state on both runners.
async function flushMicrotasks(ticks = 32): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}

it.each(['answer timeout', 'start acknowledgement timeout', 'control disconnect'])('interrupts only the affected fork after a %s', async failure => {
  vi.useFakeTimers();
  try {
    const side = new CodexAppSideQuestion();
    const options = { parentId: 'parent', question: 'What is the label?', cwd: process.cwd() };
    let forks = 0;
    let finishCleanup!: () => void;
    const firstCleanup = new Promise<void>(resolve => { finishCleanup = resolve; });
    const request = vi.fn(async (method: string, params: Record<string, unknown>, timeoutMs: number) => {
      if (method === 'config/read') return { config: {} };
      if (method === 'thread/fork') {
        return { thread: { id: 'child-' + ++forks, ephemeral: true, forkedFromId: options.parentId },
          sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' };
      }
      if (method === 'turn/start') {
        const turnId = 'turn-' + params.threadId;
        if (params.threadId === 'child-1' && failure === 'start acknowledgement timeout') {
          side.observe('turn/started', { threadId: 'child-1', turn: { id: turnId } });
          await new Promise<never>((_, reject) => setTimeout(() => reject(new Error('RPC timeout')), timeoutMs));
        }
        return { turn: { id: turnId } };
      }
      if (method === 'thread/unsubscribe' && params.threadId === 'child-1') await firstCleanup;
      return {};
    });
    const client = { request: (method: string, params: unknown, { timeoutMs }: { timeoutMs: number }) =>
      request(method, params as Record<string, unknown>, timeoutMs),
      lifetime: new AbortController() };
    const owner = new AbortController();
    const first = side.ask(client, { ...options, signal: owner.signal });
    // Let the async RPC chain bind the child/turn and register its wait timer.
    await flushMicrotasks();
    if (failure === 'control disconnect') {
      owner.abort();
      await flushMicrotasks();
    } else {
      await vi.advanceTimersToNextTimerAsync();
      await flushMicrotasks();
    }
    expect(request).toHaveBeenCalledWith('turn/interrupt', { threadId: 'child-1', turnId: 'turn-child-1' }, expect.any(Number));
    expect(request).toHaveBeenCalledWith('thread/unsubscribe', { threadId: 'child-1' }, expect.any(Number));
    await expect(side.ask(client, options)).resolves.toEqual({ reason: 'busy' });
    finishCleanup();
    await expect(first).resolves.toEqual({ reason: 'unconfirmed' });

    const next = side.ask(client, options);
    await flushMicrotasks();
    const complete = (threadId: string, turnId: string, text: string) => {
      side.observe('item/completed', { threadId, turnId, item: { type: 'agentMessage', phase: null, text } });
      side.observe('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
    };
    complete('child-1', 'turn-child-1', 'Late result from the first request');
    complete('parent', 'turn-child-2', 'Parent answer with the same turn id');
    complete('child-2', 'turn-child-2', 'The second side answer');
    await expect(next).resolves.toEqual({ answer: 'The second side answer' });
    expect(request.mock.calls.filter(([method]) => method === 'turn/interrupt').map(([method, params]) => [method, params])).toEqual([
      ['turn/interrupt', { threadId: 'child-1', turnId: 'turn-child-1' }],
    ]);
    expect(request).toHaveBeenCalledWith('thread/unsubscribe', { threadId: 'child-2' }, expect.any(Number));
  } finally {
    vi.useRealTimers();
  }
});
