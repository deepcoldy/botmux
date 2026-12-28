import { beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetP2pDeniedReplies, replyP2pDeniedOnce } from '../src/services/p2p-denied-reply.js';

const HOUR = 60 * 60_000;

describe('replyP2pDeniedOnce', () => {
  beforeEach(() => _resetP2pDeniedReplies());

  it('allows one reply per bot and person every 24 hours', async () => {
    const send = vi.fn(async () => 'om_x');
    const reply = (app: string, person: string, at: number) => replyP2pDeniedOnce(app, person, send, () => at);
    expect(await reply('app_a', 'ou_1', 0)).toBe(true);
    expect(await reply('app_a', 'ou_1', 24 * HOUR - 1)).toBe(false);
    expect(await reply('app_a', 'ou_2', HOUR)).toBe(true);
    expect(await reply('app_b', 'ou_1', HOUR)).toBe(true);
    expect(await reply('app_a', 'ou_1', 24 * HOUR)).toBe(true);
    expect(await reply('app_a', 'ou_2', 24 * HOUR)).toBe(false);
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('sends once for concurrent messages and gives the slot back when sending fails', async () => {
    let fail!: (err: Error) => void;
    const first = replyP2pDeniedOnce('app_a', 'ou_1', () => new Promise((_, reject) => { fail = reject; }));
    const send = vi.fn(async () => 'om_x');
    expect(await replyP2pDeniedOnce('app_a', 'ou_1', send)).toBe(false);
    fail(new Error('send failed'));
    await expect(first).rejects.toThrow('send failed');
    expect(await replyP2pDeniedOnce('app_a', 'ou_1', send)).toBe(true);
  });
});
