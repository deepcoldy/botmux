import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { acquireLease, holdLeaseForPage } from './e2e-browser/chat-lease.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => vi.useRealTimers());

describe('Feishu E2E chat leases', () => {
  it('lets shared holders overlap and gives an exclusive holder the key alone', async () => {
    const order: string[] = [];
    const a = await acquireLease('dm:test-1', 'shared');
    const b = await acquireLease('dm:test-1', 'shared');
    const writer = acquireLease('dm:test-1', 'exclusive').then((release) => {
      order.push('writer');
      return release;
    });
    // Writer-preferring: a shared request behind the waiting writer waits too.
    const late = acquireLease('dm:test-1', 'shared').then((release) => {
      order.push('late');
      return release;
    });
    await tick();
    expect(order).toEqual([]);
    a();
    await tick();
    expect(order).toEqual([]);
    b();
    const releaseWriter = await writer;
    await tick();
    expect(order).toEqual(['writer']);
    releaseWriter();
    (await late)();
    expect(order).toEqual(['writer', 'late']);
  });

  it('keeps keys independent and times out a leaked holder', async () => {
    const held = await acquireLease('chat:test-2', 'exclusive');
    const other = await acquireLease('chat:test-3', 'exclusive');
    other();
    await expect(acquireLease('chat:test-2', 'shared', 20)).rejects.toThrow(/Timed out/);
    held();
    (await acquireLease('chat:test-2', 'shared', 20))();
  });

  it('removes the page close listener when a page-bound wait times out with the page open', async () => {
    vi.useFakeTimers();
    const page = new EventEmitter() as unknown as import('playwright').Page;
    (page as { isClosed: () => boolean }).isClosed = () => false;
    const holder = await acquireLease('chat:listener-timeout', 'exclusive', 1000);
    const waiting = holdLeaseForPage(page, 'chat:listener-timeout', 'exclusive');
    // Attach a rejection handler before advancing the clock so the timer
    // rejection is never observed as unhandled (works on both Vitest and Bun).
    const failure = waiting.then(() => null, error => error);
    await vi.advanceTimersByTimeAsync(25 * 60_000 + 1);
    const error = await failure;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Timed out/);
    expect(page.listenerCount('close')).toBe(0);
    holder();
  });
});
