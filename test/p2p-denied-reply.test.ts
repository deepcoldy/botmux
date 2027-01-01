import os from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetP2pDeniedReplies, replyP2pDeniedOnce } from '../src/services/p2p-denied-reply-throttle.js';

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

  it.skipIf(process.platform !== 'linux')('expires after suspend even with only one active hour', async () => {
    const active = vi.spyOn(performance, 'now').mockReturnValue(0);
    const boot = vi.spyOn(os, 'uptime').mockReturnValue(100);
    try {
      const send = vi.fn(async () => 'om_x');
      const reply = () => replyP2pDeniedOnce('app_a', 'ou_1', send);
      expect(await reply()).toBe(true);
      active.mockReturnValue(HOUR);
      boot.mockReturnValue(100 + 26 * HOUR / 1000);
      expect(await reply()).toBe(true);
      expect(await reply()).toBe(false);
    } finally {
      boot.mockRestore();
      active.mockRestore();
    }
  });

  it.each([-1, 1])('uses elapsed time when the wall clock jumps by %i hour', async shift => {
    let elapsed = 0;
    const wall = vi.spyOn(Date, 'now').mockReturnValue(0);
    const boot = vi.spyOn(os, 'uptime').mockImplementation(() => Math.floor(elapsed / 1000));
    const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    try {
      const send = vi.fn(async () => 'om_x');
      const reply = () => replyP2pDeniedOnce('app_a', 'ou_1', send);
      expect(await reply()).toBe(true);
      elapsed = 24 * HOUR - 1;
      wall.mockReturnValue(elapsed + shift * HOUR);
      expect(await reply()).toBe(false);
      elapsed += 1;
      wall.mockReturnValue(elapsed + shift * HOUR);
      expect(await reply()).toBe(true);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      boot.mockRestore();
      monotonic.mockRestore();
      wall.mockRestore();
    }
  });

  it('does not release a newer slot when an expired send fails late', async () => {
    let rejectOld!: (err: Error) => void;
    const pending = new Promise<void>((_, reject) => { rejectOld = reject; });
    const first = replyP2pDeniedOnce('app_a', 'ou_1', () => pending, () => 0);
    const send = vi.fn(async () => 'om_x');
    expect(await replyP2pDeniedOnce('app_a', 'ou_1', send, () => 24 * HOUR)).toBe(true);
    rejectOld(new Error('old send failed'));
    await expect(first).rejects.toThrow('old send failed');
    expect(await replyP2pDeniedOnce('app_a', 'ou_1', send, () => 24 * HOUR + 1)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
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
