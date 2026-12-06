import { existsSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { withDingtalkInstanceLock } from '../src/im/dingtalk/config/instance-lock.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { deferred, dingtalkTemp } from './helpers/dingtalk.js';

describe('DingTalk shared single-instance lock (real temporary directories)', () => {
  it('serializes owners and uses exactly gateway.lock, interoperating with the existing file lock', async () => {
    const temp = dingtalkTemp();
    const root = join(temp.directory, 'bot');
    const entered = deferred<void>();
    const release = deferred<void>();
    const events: string[] = [];
    const first = withDingtalkInstanceLock(root, async () => {
      events.push('first');
      entered.resolve();
      await release.promise;
      events.push('first done');
    });
    try {
      await entered.promise;
      expect(existsSync(join(root, 'gateway.lock'))).toBe(true);
      expect(existsSync(join(root, 'gateway.lock.lock'))).toBe(false);
      const waiter = withDingtalkInstanceLock(root, async () => { events.push('second'); return 42; }, { timeoutMs: 1000 });
      await expect(withFileLock(join(root, 'gateway'), async () => 'bad', { maxWaitMs: 0 }))
        .rejects.toMatchObject({ code: 'FILE_LOCK_TIMEOUT' });
      expect(events).toEqual(['first']);
      release.resolve();
      await first;
      expect(await waiter).toBe(42);
      expect(events).toEqual(['first', 'first done', 'second']);
      expect(existsSync(join(root, 'gateway.lock'))).toBe(false);
    } finally { release.resolve(); await first; temp.cleanup(); }
  });

  it('refuses contention in bounded time without stealing an old but live owner', async () => {
    const temp = dingtalkTemp();
    try {
      await withDingtalkInstanceLock(temp.directory, async () => {
        const lock = join(temp.directory, 'gateway.lock');
        const payload = readFileSync(lock, 'utf8');
        const old = new Date(Date.now() - 60_000);
        utimesSync(lock, old, old);
        let ran = false;
        const before = performance.now();
        await expect(withDingtalkInstanceLock(temp.directory, async () => { ran = true; }, { timeoutMs: 10 }))
          .rejects.toMatchObject({ code: 'FILE_LOCK_TIMEOUT' });
        expect(performance.now() - before).toBeLessThan(2000);
        expect(ran).toBe(false);
        expect(readFileSync(lock, 'utf8')).toBe(payload);
      });
    } finally { temp.cleanup(); }
  });

  it('releases after callback failure, without treating callback EEXIST as contention', async () => {
    const temp = dingtalkTemp();
    try {
      const error = Object.assign(new Error('callback failed'), { code: 'EEXIST' });
      let calls = 0;
      await expect(withDingtalkInstanceLock(temp.directory, async () => { calls++; throw error; })).rejects.toBe(error);
      expect(calls).toBe(1);
      expect(existsSync(join(temp.directory, 'gateway.lock'))).toBe(false);
      expect(await withDingtalkInstanceLock(temp.directory, async () => 'reacquired')).toBe('reacquired');
    } finally { temp.cleanup(); }
  });

  it('validates bounded wait before creating directories and allows independent bot roots', async () => {
    const temp = dingtalkTemp();
    try {
      const root = join(temp.directory, 'new');
      for (const timeoutMs of [-1, 0.5, NaN, Infinity, 5001]) {
        await expect(withDingtalkInstanceLock(root, async () => {}, { timeoutMs })).rejects.toThrow('invalid_timeout');
      }
      expect(existsSync(root)).toBe(false);
      await withDingtalkInstanceLock(root, async () => {
        expect(await withDingtalkInstanceLock(join(temp.directory, 'other'), async () => 'independent')).toBe('independent');
      });
    } finally { temp.cleanup(); }
  });
});
