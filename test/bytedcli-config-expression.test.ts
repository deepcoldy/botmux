import { describe, expect, it } from 'vitest';
import { assertBytedcliConfigExpression as assertExpression, assertBytedcliConfigValueSchema as assertSchema,
  evaluateBytedcliConfigExpression as evaluate, validateBytedcliConfigValue as validate } from '../src/core/bytedcli-config-expression.js';

const op = ($op: string, ...args: unknown[]) => ({ $op, args });
const get = (...path: (string | number)[]) => ({ $get: path });
describe('credential-free config expression interpreter', () => {
  it('renders nested templates and keeps explicitly quoted expression-shaped data literal', () => {
    expect(evaluate({ url: op('concat', 'https://example.test/', op('encodeURIComponent', get('input', 'id'))),
      body: op('stringify', op('omit', get('input'), ['id'])), literal: { $literal: { $op: 'not', args: [true] } } },
    { input: { id: 'hello/世界', count: 2 } })).toEqual({ url: 'https://example.test/hello%2F%E4%B8%96%E7%95%8C',
      body: '{"count":2}', literal: { $op: 'not', args: [true] } });
  });
  it.each([
    ['and', [true, true], true], ['or', [false, true], true], ['not', [false], true],
    ['eq', [{ a: [1, 2] }, { a: [1, 2] }], true], ['ne', [[1], [2]], true],
    ['lt', ['1', 2], true], ['lte', [2, 2], true], ['gt', [3, 2], true], ['gte', [2, 2], true],
    ['number', ['42'], 42], ['string', [42], '42'], ['length', [[1, 2]], 2], ['isArray', [[1]], true],
    ['type', [null], 'null'], ['has', [{ a: null }, 'a'], true], ['includes', [[{ a: 1 }], { a: 1 }], true],
    ['regex', ['A123', '^A[0-9]+$'], true], ['json', ['{"x":1}'], { x: 1 }], ['stringify', [{ x: 1 }], '{"x":1}'],
    ['objectKeys', [{ a: 1, b: 2 }], ['a', 'b']], ['unique', [[{ a: 1 }, { a: 1 }, 2]], [{ a: 1 }, 2]],
    ['date', ['2026-12-17T00:00:00Z'], Date.parse('2026-12-17T00:00:00Z')],
    ['sub', [5, 2], 3], ['add', [1, 2, 3], 6], ['mul', [2, 3, 4], 24], ['div', [10, 2], 5],
    ['concat', ['a', 2], 'a2'], ['encodeURIComponent', ['a b'], 'a%20b'], ['omit', [{ a: 1, b: 2 }, ['a']], { b: 2 }],
    ['at', [{ x: [{ n: 3 }] }, ['x', 0, 'n']], 3],
  ])('%s operates on data', (name, args, result) => {
    expect(evaluate(op(name as string, ...(args as unknown[])), {})).toEqual(result);
  });
  it('short-circuits absent values and evaluates collection predicates in their item context', () => {
    expect(evaluate(op('if', false, op('date', 'invalid'), op('coalesce', get('missing'), null, 'fallback')), {})).toBe('fallback');
    expect(evaluate(op('and', false, op('date', 'invalid')), {})).toBe(false);
    expect(evaluate(op('or', true, op('date', 'invalid')), {})).toBe(true);
    expect(evaluate(op('all', [2, 4], op('eq', op('div', get('item'), 2), op('add', get('index'), 1))), {})).toBe(true);
    expect(evaluate(op('any', [1, 3], op('gt', get('item'), 2)), {})).toBe(true);
  });
  it('preserves configured JSON integer paths without changing ordinary fields or allowing fractional ID tokens', () => {
    const options = { lossless: true, stringPaths: [['ids', '*']], maxLength: 1000 };
    const raw = '{"ids":[9007199254740993,123],"size":2,"name":"9007199254740993"}';
    const body = evaluate(op('json', raw, options), {});
    expect(body).toEqual({ ids: ['9007199254740993', '123'], size: 2, name: '9007199254740993' });
    expect(evaluate(op('stringify', body, { integerPaths: [['ids', '*']] }), {})).toBe(raw);
    // Negative integers beyond the safe range must be quoted too, otherwise
    // JSON.parse silently rounds them (e.g. -9007199254740993 -> -9007199254740992).
    const negative = evaluate(op('json', '{"ids":[-9007199254740993,-123]}', options), {});
    expect(negative).toEqual({ ids: ['-9007199254740993', '-123'] });
    expect(evaluate(op('stringify', negative, { integerPaths: [['ids', '*']] }), {})).toBe('{"ids":[-9007199254740993,-123]}');
    for (const token of ['1e0', '1.0000000000000001', '9007199254740990.5']) {
      expect(evaluate(op('json', `{"ids":[${token}]}`, options), {})).toEqual({ ids: [token] });
    }
    expect(() => evaluate(op('json', raw, { ...options, maxLength: 10 }), {})).toThrow();
  });
  it('rejects executable-looking operators, malformed shapes, unsafe regexes and prototype traversal before use', () => {
    for (const expression of [op('eval', '1+1'), { $get: 'input' }, { $op: 'eq', args: [1] },
      { $literal: 1, another: 2 }, { $get: ['input', '__proto__'] }, { $import: 'fs' },
      op('regex', 'a', '(a+)+$'), op('regex', 'a', '((a+))+$'), op('regex', 'a', '(a|aa){1,1000}$'),
      op('regex', 'a', '(?=a)'), op('regex', 'a', '(a)\\1')]) expect(() => assertExpression(expression)).toThrow();
    expect(() => assertExpression(JSON.parse('{"__proto__":{"polluted":true}}'))).toThrow();
    let getterCalled = false;
    const accessor = { get field() { getterCalled = true; return 'executable callback'; } };
    expect(() => evaluate(get('input', 'field'), { input: accessor })).toThrow();
    expect(getterCalled).toBe(false);
    expect(evaluate(get('input', 'toString'), { input: {} })).toBeUndefined();
    expect(() => evaluate(op('div', 1, 0), {})).toThrow();
    expect(() => evaluate(op('date', 'invalid'), {})).toThrow();
  });
  it('accepts fixed-width bounded base64 groups and supports the existing image snapshot limit', () => {
    const pattern = '^(?:[A-Za-z0-9+/]{4}){0,524032}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$';
    const data = 'AAAA'.repeat(500_000);
    const schema = { type: 'string', maxLength: 2 * 1024 * 1024 - 1024, pattern };
    expect(() => assertSchema(schema)).not.toThrow();
    expect(validate(schema, data)).toBe(true);
    expect(evaluate(op('concat', 'data:image/png;base64,', get('input', 'data')), { input: { data } })).toHaveLength(data.length + 22);
  });
  it('bounds deep, cyclic and excessive computations while allowing shared plain records', () => {
    let expression: unknown = true;
    for (let i = 0; i < 70; i++) expression = op('not', expression);
    expect(() => evaluate(expression, {})).toThrow();
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    expect(() => evaluate(get('input'), { input: cyclic })).toThrow();
    expect(() => evaluate(op('unique', Array.from({ length: 2500 }, (_, i) => i)), {})).toThrow();
    const shared = { a: 1 }; expect(evaluate([get('a'), get('b')], { a: shared, b: shared })).toEqual([shared, shared]);
  });
});

describe('config value schema validator', () => {
  const schema = { type: 'string', maxLength: 1000, contentSchema: { type: 'object', properties: {
    id: { type: 'string', pattern: '^[1-9][0-9]{0,19}$', format: { kind: 'decimal', maximum: '9223372036854775807' } },
    tags: { type: 'array', minItems: 1, maxItems: 2, uniqueItems: true, items: { enum: ['a', 'b'] } },
    page: { anyOf: [{ type: 'integer', minimum: 1, maximum: 10 }, { enum: ['all'] }] },
  }, required: ['id', 'tags', 'page'], additionalProperties: false } };
  it('validates closed parsed JSON, precise decimal limits, arrays and alternative values', () => {
    expect(() => assertSchema(schema)).not.toThrow();
    const valid = { id: '9223372036854775807', tags: ['a', 'b'], page: 'all' };
    expect(validate(schema, JSON.stringify(valid))).toBe(true);
    for (const bad of [[], null, { ...valid, id: '9223372036854775808' }, { ...valid, tags: [] },
      { ...valid, tags: ['a', 'a'] }, { ...valid, tags: ['x'] }, { ...valid, page: 11 }, { ...valid, page: 1.2 },
      { ...valid, unknown: true }, { id: valid.id, tags: ['a'] }]) expect(validate(schema, JSON.stringify(bad))).toBe(false);
    expect(validate(schema, '{broken')).toBe(false);
  });
  it('checks data-driven URL restrictions, query multiplicity and finite date values', () => {
    const url = { type: 'string', format: { kind: 'url', origin: 'https://example.test', credentials: false,
      hash: false, pathname: '/share', query: { id: { pattern: '^[0-9]+$' } } } };
    expect(validate(url, 'https://example.test/share?id=123')).toBe(true);
    for (const value of ['https://other.test/share?id=123', 'https://user@example.test/share?id=123',
      'https://example.test/share?id=1&id=2', 'https://example.test/share?id=1&extra=2', 'https://example.test/share?id=1#hash']) expect(validate(url, value)).toBe(false);
    expect(validate({ type: 'string', format: 'date-time' }, 'invalid')).toBe(false);
  });
  it('treats a declared optional undefined field as omitted JSON while keeping required and unknown fields strict', () => {
    const object = { type: 'object', properties: { required: { type: 'string' }, optional: { type: 'string' } },
      required: ['required'], additionalProperties: false };
    expect(validate(object, { required: 'x', optional: undefined })).toBe(true);
    expect(validate(object, { required: undefined })).toBe(false);
    expect(validate(object, { required: 'x', unknown: undefined })).toBe(false);
  });
  it('rejects unsupported schema keywords and malformed bounds or regular expressions before activation', () => {
    for (const invalid of [{ type: 'function' }, { minLength: -1 }, { properties: [] }, { required: [1] },
      { anyOf: [] }, { pattern: '[' }, { pattern: '(a+)+$' }, { format: 'javascript' }, { magicValidator: 'code' }]) expect(() => assertSchema(invalid)).toThrow();
  });
});
