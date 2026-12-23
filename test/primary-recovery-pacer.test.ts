import { describe, expect, it } from 'vitest';
import {
  PrimaryRecoveryPacer,
  frequencyLimitBackoffMs,
  isLarkFrequencyLimited,
} from '../src/im/lark/primary-recovery-pacer.js';
import { LarkApiError } from '../src/im/lark/lark-errors.js';

function clockedPacer(rps: number, burst: number) {
  let now = 0;
  const waits: number[] = [];
  const pacer = new PrimaryRecoveryPacer({
    rps,
    burst,
    now: () => now,
    sleep: async ms => { waits.push(ms); now += ms; },
  });
  return { pacer, waits, at: () => now };
}

describe('PrimaryRecoveryPacer', () => {
  it('lets a small burst through immediately, then paces sustained reads to rps', async () => {
    const { pacer, at } = clockedPacer(5, 10);
    const signal = new AbortController().signal;
    for (let i = 0; i < 10; i += 1) await pacer.acquire(signal);
    expect(at()).toBe(0);
    for (let i = 0; i < 10; i += 1) await pacer.acquire(signal);
    expect(at()).toBeGreaterThanOrEqual(1_900);
    expect(at()).toBeLessThanOrEqual(2_100);
  });

  it('holds every caller during a pause and refills gradually afterward', async () => {
    const { pacer, at } = clockedPacer(5, 10);
    const signal = new AbortController().signal;
    pacer.pause(4_000);
    await pacer.acquire(signal);
    expect(at()).toBeGreaterThanOrEqual(4_000);
    const resumedAt = at();
    for (let i = 0; i < 5; i += 1) await pacer.acquire(signal);
    expect(at() - resumedAt).toBeGreaterThanOrEqual(800);
  });

  it('aborts promptly when the recovery signal fires', async () => {
    const pacer = new PrimaryRecoveryPacer({ rps: 1, burst: 1 });
    const controller = new AbortController();
    const signal = controller.signal;
    await pacer.acquire(signal);
    const waiting = pacer.acquire(signal);
    controller.abort(new Error('leadership lost'));
    await expect(waiting).rejects.toThrow('leadership lost');
  });
});

describe('Feishu frequency control helpers', () => {
  it.each([
    ['legacy HTTP 400 with code 99991400', Object.assign(new Error('Request failed with status code 400'), {
      isAxiosError: true, response: { status: 400, data: { code: 99991400, msg: 'request trigger frequency limit' } },
    })],
    ['HTTP 429', Object.assign(new Error('Request failed with status code 429'), { isAxiosError: true, response: { status: 429 } })],
    ['business error body', new LarkApiError('Failed to list chat messages: request trigger frequency limit (code: 99991400)', 99991400)],
  ])('recognizes %s', (_label, error) => {
    expect(isLarkFrequencyLimited(error)).toBe(true);
  });

  it.each([
    ['other HTTP 400', Object.assign(new Error('Request failed with status code 400'), { isAxiosError: true, response: { status: 400, data: { code: 230002 } } })],
    ['network error', new Error('socket hang up')],
  ])('does not treat %s as frequency control', (_label, error) => {
    expect(isLarkFrequencyLimited(error)).toBe(false);
  });

  it('backs off exponentially, honors retry-after/reset hints, and stays bounded', () => {
    const plain = new Error('limited');
    expect(frequencyLimitBackoffMs(1, plain)).toBe(2 * frequencyLimitBackoffMs(0, plain));
    const hinted = Object.assign(new Error('limited'), { response: { status: 429, headers: { 'x-ogw-ratelimit-reset': '7' } } });
    expect(frequencyLimitBackoffMs(0, hinted)).toBeGreaterThanOrEqual(7_000);
    expect(frequencyLimitBackoffMs(20, plain)).toBe(frequencyLimitBackoffMs(40, plain));
  });
});
