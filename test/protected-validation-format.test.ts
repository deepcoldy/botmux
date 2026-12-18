import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { projectLegacyDataMcpValidationStatus as projectProtectedValidationStatus } from '../src/core/plugins/mcp/compat/data-mcp-validation.js';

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

describe('protected validation analysis-time identifiers', () => {
  // Synthetic SQL only. Identifiers are returned solely when the engine rejected
  // the text before reading rows and the model itself wrote the name.
  const sql = "SELECT synth_col, synthFn(x) FROM synth_db.synth_tbl WHERE note = 'synth_secret_literal' -- synth_comment_word\n /* synth_block_word */ AND `synth_quoted` = 1";
  const project = (body: unknown, submitted: string | null = sql) =>
    JSON.parse(projectProtectedValidationStatus(envelope(body), submitted ?? undefined).content[0]!.text);
  const unknown = { ...failure, ck_error_name: 'UNKNOWN_IDENTIFIER', ck_error_code: 47 };

  it('returns names the submitted SQL contains, for analysis-time errors', () => {
    expect(project({ ...unknown, sql_identifiers: ['synth_col'] }).sql_identifiers).toEqual(['synth_col']);
    expect(project({ ...unknown, sql_identifiers: ['synth_db.synth_tbl'] }).sql_identifiers).toEqual(['synth_db.synth_tbl']);
    expect(project({ ...unknown, sql_identifiers: ['synth_quoted'] }).sql_identifiers).toEqual(['synth_quoted']);
    expect(project({ ...unknown, ck_error_name: 'UNKNOWN_FUNCTION', sql_identifiers: ['synthFn'] }).sql_identifiers).toEqual(['synthFn']);
  });

  it.each(['synth_secret_literal', 'synth_comment_word', 'synth_block_word', 'synth_absent', 'synth_co', 'synth_db.synth_absent'])(
    'drops %s because the model did not write it as a name', name => {
      expect(project({ ...unknown, sql_identifiers: [name] })).not.toHaveProperty('sql_identifiers');
    });

  it.each(['CANNOT_PARSE_TEXT', 'FUNCTION_THROW_IF_VALUE_IS_NON_ZERO', 'NO_COMMON_TYPE', 'SYNTHETIC_FUTURE_ENGINE_ERROR'])(
    'never names identifiers for %s, which may depend on rows', name => {
      expect(project({ ...unknown, ck_error_name: name, sql_identifiers: ['synth_col'] })).not.toHaveProperty('sql_identifiers');
    });

  it('drops identifiers without a host-known submitted SQL, invalid shapes, and keeps at most three', () => {
    expect(project({ ...unknown, sql_identifiers: ['synth_col'] }, null)).not.toHaveProperty('sql_identifiers');
    expect(project({ ...unknown, sql_identifiers: 'synth_col' })).not.toHaveProperty('sql_identifiers');
    expect(project({ ...unknown, sql_identifiers: ['synth col', 'a.b.c', 7] })).not.toHaveProperty('sql_identifiers');
    expect(project({ ...unknown, sql_identifiers: ['a1.a2.a3'] }, 'SELECT a1, a2, a3 FROM t')).not.toHaveProperty('sql_identifiers');
    const many = 'SELECT a1, a2, a3, a4 FROM t';
    expect(project({ ...unknown, sql_identifiers: ['a1', 'a2', 'a3', 'a4'] }, many).sql_identifiers).toEqual(['a1', 'a2', 'a3']);
  });

  it('never lets identifiers change host-owned message text', () => {
    const projected = project({ ...unknown, sql_identifiers: ['synth_col'], masked_message: 'synth_col synth_secret_literal' });
    expect(projected.masked_message).toBe(summary());
  });
});
