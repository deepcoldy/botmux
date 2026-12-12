import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { projectProtectedValidationStatus } from '../src/core/plugins/mcp/result-egress-policy.js';

// Every SQL, literal and identifier in these fixtures is independently synthetic.
const vectors = JSON.parse(readFileSync(new URL('./fixtures/protected-validation-adversarial.json', import.meta.url), 'utf8')) as Array<{
  name: string; error: string; absent: string[];
}>;
const envelope = (body: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
const failure = {
  status: 'validation_error', issue_codes: ['sql_error'], ck_error_name: 'NO_COMMON_TYPE',
  ck_error_code: 386, retryable: false,
};
const parse = (body: unknown) => JSON.parse(projectProtectedValidationStatus(envelope(body)).content[0]!.text);
const summary = () => parse(failure).masked_message;

const encoded = [
  { name: 'punctuation alphabet', value: '$%&#:;<=@*+,-/(): while executing String.' },
  { name: 'diagnostic word alphabet', value: 'String Float64 Decimal UInt64 cast sum count Date Tuple' },
  { name: 'submitted identifier alphabet', value: 'Unknown identifier SYNTH_DICT_B' },
];

describe('protected validation failure format', () => {
  it.each(vectors)('generates host-owned text for $name', vector => {
    const projected = parse({ ...failure, masked_message: vector.error.slice(0, 300) });
    expect(typeof projected.masked_message).toBe('string');
    expect(projected.masked_message.length).toBeGreaterThan(0);
    expect(projected.masked_message.length).toBeLessThanOrEqual(300);
    expect(projected.masked_message).toBe(summary());
    for (const value of vector.absent) expect(projected.masked_message).not.toContain(value);
    expect(projected.masked_message).toMatch(/^[\x20-\x7e]*$/);
    expect(parse(projected)).toEqual(projected);
  });

  it.each(encoded)('discards the $name instead of preserving an encoding channel', ({ value }) => {
    expect(parse({ ...failure, masked_message: value }).masked_message).toBe(summary());
  });

  it('exposes future engine identities by format, without letting them choose message words', () => {
    const projected = parse({ ...failure, ck_error_name: 'SYNTHETIC_FUTURE_ENGINE_ERROR', ck_error_code: -123 });
    expect(projected).toMatchObject({ ...failure, ck_error_name: 'SYNTHETIC_FUTURE_ENGINE_ERROR', ck_error_code: -123 });
    expect(projected.masked_message).toBe(summary());
  });

  it.each([
    { ck_error_name: 'bad name' }, { ck_error_name: 'NEW_ERROR\n' }, { ck_error_name: 'A'.repeat(65) },
    { ck_error_code: 1.5 }, { ck_error_code: '386' }, { ck_error_code: null },
    { issue_codes: ['SYNTH_PRIVATE_CODE'] }, { issue_codes: [] }, { issue_codes: 'sql_error' },
    { retryable: 'false' }, { masked_message: 'x'.repeat(301) },
    { rows: ['SYNTH_PRIVATE_ROW'] }, { allowed_identifiers: ['SYNTH_PRIVATE_VALUE'] },
  ])('fails closed for invalid or extra fields: %j', changed => {
    expect(() => parse({ ...failure, ...changed })).toThrow('invalid_protected_validation_status');
  });

  it('requires a retry policy and treats a missing message as a request for host-owned guidance', () => {
    const { retryable: _retryable, ...missing } = failure;
    expect(() => parse(missing)).toThrow();
    expect(parse(failure)).toMatchObject(failure);
    expect(summary()).toBeTruthy();
  });

  it.each([
    'sql_error', 'parse_error', 'permission_denied', 'datasource_error', 'datasource_unreachable',
    'datasource_timeout', 'resource_limit_exceeded', 'internal_error',
  ])('derives %s guidance only from the declared category', code => {
    const baseline = parse({ ...failure, issue_codes: [code] });
    for (const value of encoded) {
      expect(parse({ ...failure, issue_codes: [code], masked_message: value.value })).toEqual(baseline);
    }
    expect(baseline.masked_message).toBeTruthy();
  });

  it('preserves success projection and canonicalizes only declared issue classes', () => {
    const success = { status: 'success', query_plan_id: 'qplan_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123_-' };
    expect(parse({ ...success, rows: ['SYNTH_PRIVATE'] })).toEqual(success);
    const changed = { ...failure, issue_codes: ['sql_error', 'permission_denied', 'sql_error'] };
    expect(parse(changed).issue_codes).toEqual(['permission_denied', 'sql_error']);
    expect(parse({ ...changed, masked_message: encoded[0].value }).masked_message).toBe(parse(changed).masked_message);
  });
});
