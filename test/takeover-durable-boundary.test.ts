import { describe, expect, it } from 'vitest';
import { durableAdmissionReceivedAt, recordDurableAdmissionReceipt, tryDurableTakeover } from '../src/services/durable-primary-turn-admission.js';

describe('durable takeover admission boundary', () => {
  it('binds receipt time outside serialized routing and preserves the first receipt', () => {
    const ctx = { durablePrimaryDispatch: { attempt: 1 } };
    const before = JSON.stringify(ctx);
    recordDurableAdmissionReceipt(ctx, 1000);
    recordDurableAdmissionReceipt(ctx, 2000);
    expect(durableAdmissionReceivedAt(ctx)).toBe(1000);
    expect(durableAdmissionReceivedAt({})).toBeUndefined();
    expect(JSON.stringify(ctx)).toBe(before);
  });

  it.each([
    { enabled: false, known: false, committed: false, expected: '' },
    { enabled: false, known: true, committed: false, expected: 'repeat' },
    { enabled: true, known: false, committed: false, expected: 'admit' },
    { enabled: true, known: false, committed: true, expected: '' },
    { enabled: true, known: true, committed: false, expected: 'repeat' },
  ])('routes $enabled/$known/$committed without any ordinary-turn effect', async ({ expected, ...state }) => {
    let effect = '';
    const result = tryDurableTakeover(state,
      () => { effect = 'repeat'; return Promise.resolve(); },
      () => { effect = 'admit'; return Promise.resolve(); });
    expect(effect).toBe(expected);
    if (!expected) expect(result).toBeUndefined();
    await result;
  });
});
