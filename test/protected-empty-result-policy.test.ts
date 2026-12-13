import { describe, expect, it } from 'vitest';
import { isProtectedEmptyResult, protectedEmptyResultSubmission } from '../src/core/plugins/mcp/result-egress-policy.js';

const validNotice = { schemaVersion: 1, readPolicy: 'receipt-only', reason: 'empty_result' } as const;
const validResult = {
  content: [{ type: 'text', text: 'PRIVATE_SHOULD_NOT_LEAK' }],
  structuredContent: { private: 'PRIVATE_SHOULD_NOT_LEAK' },
  _meta: { private: 'PRIVATE_SHOULD_NOT_LEAK', botmuxHostNoDelivery: { ...validNotice } },
};

describe('isProtectedEmptyResult strict attestation', () => {
  it('accepts only the exact canonical notice', () => {
    expect(isProtectedEmptyResult(validResult)).toBe(true);
    expect(isProtectedEmptyResult({ _meta: { botmuxHostNoDelivery: { ...validNotice } } })).toBe(true);
    // Key order is irrelevant; the shape is not.
    expect(isProtectedEmptyResult({ _meta: { botmuxHostNoDelivery: {
      reason: 'empty_result', readPolicy: 'receipt-only', schemaVersion: 1 } } })).toBe(true);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['string', 'nope'],
    ['number', 0],
    ['boolean', true],
    ['no meta', {}],
    ['meta without notice', { _meta: {} }],
    ['notice null', { _meta: { botmuxHostNoDelivery: null } }],
    ['notice undefined', { _meta: { botmuxHostNoDelivery: undefined } }],
    ['notice string', { _meta: { botmuxHostNoDelivery: 'empty_result' } }],
    ['notice array', { _meta: { botmuxHostNoDelivery: [] } }],
    ['notice with two keys', { _meta: { botmuxHostNoDelivery: { schemaVersion: 1, readPolicy: 'receipt-only' } } }],
    ['notice with extra key', { _meta: { botmuxHostNoDelivery: { ...validNotice, private: 'x' } } }],
    ['wrong schema version 0', { _meta: { botmuxHostNoDelivery: { ...validNotice, schemaVersion: 0 } } }],
    ['wrong schema version 2', { _meta: { botmuxHostNoDelivery: { ...validNotice, schemaVersion: 2 } } }],
    ['string schema version', { _meta: { botmuxHostNoDelivery: { ...validNotice, schemaVersion: '1' } } }],
    ['wrong read policy', { _meta: { botmuxHostNoDelivery: { ...validNotice, readPolicy: 'raw' } } }],
    ['missing read policy', { _meta: { botmuxHostNoDelivery: { schemaVersion: 1, reason: 'empty_result' } } }],
    ['wrong reason', { _meta: { botmuxHostNoDelivery: { ...validNotice, reason: 'no_rows' } } }],
    ['empty reason', { _meta: { botmuxHostNoDelivery: { ...validNotice, reason: '' } } }],
    ['isError true', { ...validResult, isError: true }],
    ['isError 1', { ...validResult, isError: 1 }],
    ['isError string', { ...validResult, isError: 'true' }],
    ['simultaneous delivery envelope', {
      ...validResult,
      _meta: { ...validResult._meta, botmuxHostDelivery: { schemaVersion: 1, deliveryId: 'd_1234567' } },
    }],
  ])('rejects %s', (_label, result) => {
    expect(isProtectedEmptyResult(result)).toBe(false);
  });

  it('accepts an explicit isError false and an absent isError', () => {
    expect(isProtectedEmptyResult({ ...validResult, isError: false })).toBe(true);
  });

  it('rejects an own __proto__ extra key rather than following the prototype', () => {
    const result = JSON.parse('{"_meta":{"botmuxHostNoDelivery":{"schemaVersion":1,"readPolicy":"receipt-only","reason":"empty_result","__proto__":{"polluted":true}}}}');
    expect(isProtectedEmptyResult(result)).toBe(false);
  });
});

describe('protectedEmptyResultSubmission', () => {
  it('returns the fixed receipt with no plugin fields', () => {
    expect(protectedEmptyResultSubmission()).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ status: 'empty_result', delivered: false }) }],
    });
  });
});
