// A closed diagnostic category selects host-owned text. Upstream text, SQL,
// identifiers and engine names never contribute words to this message.
const SUMMARIES: Readonly<Record<string, string>> = Object.freeze({
  sql_error: 'SQL expression is invalid',
  parse_error: 'SQL syntax is invalid',
  permission_denied: 'Query permission denied',
  datasource_error: 'Data source returned an error',
  datasource_unreachable: 'Data source connection failed',
  datasource_timeout: 'Data source request timed out',
  resource_limit_exceeded: 'Query resource limit exceeded',
  internal_error: 'Validation service internal error',
});
const FIELDS = new Set([
  'status', 'issue_codes', 'ck_error_name', 'ck_error_code', 'retryable', 'masked_message',
]);

export function projectProtectedValidationFailure(value: Record<string, unknown>): Record<string, unknown> {
  const invalid = () => { throw new Error('invalid_protected_validation_status'); };
  if (Object.keys(value).some(key => !FIELDS.has(key)) || value.status !== 'validation_error'
    || !Array.isArray(value.issue_codes) || !value.issue_codes.length || value.issue_codes.length > 32
    || value.issue_codes.some(code => typeof code !== 'string' || !Object.hasOwn(SUMMARIES, code))
    || typeof value.retryable !== 'boolean') invalid();
  if (Object.hasOwn(value, 'ck_error_name') && (typeof value.ck_error_name !== 'string'
    || !/^[A-Z][A-Z0-9_]{0,63}$/.test(value.ck_error_name))) invalid();
  if (Object.hasOwn(value, 'ck_error_code') && !Number.isSafeInteger(value.ck_error_code)) invalid();
  if (Object.hasOwn(value, 'masked_message') && (typeof value.masked_message !== 'string'
    || value.masked_message.length > 300)) invalid();
  const codes = [...new Set(value.issue_codes as string[])].sort();
  const summary = codes.length === 1 ? SUMMARIES[codes[0]] : 'Validation failed with multiple issue classes';
  return {
    status: 'validation_error',
    issue_codes: codes,
    ...(Object.hasOwn(value, 'ck_error_name') ? { ck_error_name: value.ck_error_name } : {}),
    ...(Object.hasOwn(value, 'ck_error_code') ? { ck_error_code: value.ck_error_code } : {}),
    retryable: value.retryable,
    masked_message: summary,
  };
}
