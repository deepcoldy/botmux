import { describe, expect, it } from 'vitest';
import { isProtectedEmptyResultNotice, protectedEmptyResultNoticeSubmission } from '../src/core/plugins/mcp/result-egress-policy.js';

const validNotice = { schemaVersion: 1, reason: 'empty_result' } as const;
const delivery = { schemaVersion: 1, deliveryId: 'synthetic_delivery_001', markdown: 'SYNTHETIC_NOTICE', readPolicy: 'receipt-only' };
const validResult = {
  content: [{ type: 'text', text: 'PRIVATE_SHOULD_NOT_LEAK' }],
  structuredContent: { private: 'PRIVATE_SHOULD_NOT_LEAK' },
  _meta: { private: 'PRIVATE_SHOULD_NOT_LEAK', botmuxHostDelivery: delivery, botmuxEmptyResultNotice: { ...validNotice } },
};
const withNotice = (notice: unknown) => ({ _meta: { botmuxHostDelivery: delivery, botmuxEmptyResultNotice: notice } });

describe('isProtectedEmptyResultNotice strict marker', () => {
  it('accepts the exact marker beside an ordinary delivery envelope', () => {
    expect(isProtectedEmptyResultNotice(validResult)).toBe(true);
    expect(isProtectedEmptyResultNotice(withNotice({ ...validNotice }))).toBe(true);
    expect(isProtectedEmptyResultNotice(withNotice({ reason: 'empty_result', schemaVersion: 1 }))).toBe(true);
  });

  it.each([
    ['undefined', undefined], ['null', null], ['string', 'nope'], ['number', 0], ['boolean', true],
    ['no meta', {}], ['meta without notice', { _meta: { botmuxHostDelivery: delivery } }],
    ['notice null', withNotice(null)], ['notice undefined', withNotice(undefined)],
    ['notice string', withNotice('empty_result')], ['notice array', withNotice([])],
    ['notice missing reason', withNotice({ schemaVersion: 1 })],
    ['notice extra key', withNotice({ ...validNotice, private: 'x' })],
    ['version zero', withNotice({ ...validNotice, schemaVersion: 0 })],
    ['version two', withNotice({ ...validNotice, schemaVersion: 2 })],
    ['string version', withNotice({ ...validNotice, schemaVersion: '1' })],
    ['missing version', withNotice({ reason: 'empty_result' })],
    ['wrong reason', withNotice({ ...validNotice, reason: 'no_rows' })],
    ['blank reason', withNotice({ ...validNotice, reason: '' })],
    ['isError true', { ...validResult, isError: true }],
    ['isError number', { ...validResult, isError: 1 }],
    ['isError string', { ...validResult, isError: 'true' }],
    ['missing delivery envelope', { _meta: { botmuxEmptyResultNotice: { ...validNotice } } }],
  ])('does not classify %s as a confirmed notice', (_label, result) => {
    expect(isProtectedEmptyResultNotice(result)).toBe(false);
  });

  it('accepts an explicit isError false and absent isError', () => {
    expect(isProtectedEmptyResultNotice({ ...validResult, isError: false })).toBe(true);
  });

  it('rejects an own __proto__ extra key rather than following the prototype', () => {
    const result = JSON.parse('{"_meta":{"botmuxEmptyResultNotice":{"schemaVersion":1,"reason":"empty_result","__proto__":{"polluted":true}}}}');
    result._meta.botmuxHostDelivery = delivery;
    expect(isProtectedEmptyResultNotice(result)).toBe(false);
  });
});

describe('protectedEmptyResultNoticeSubmission', () => {
  it('returns only the fixed receipt after the gateway confirms delivery', () => {
    expect(protectedEmptyResultNoticeSubmission()).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ status: 'empty_result_notified' }) }],
    });
  });
});
