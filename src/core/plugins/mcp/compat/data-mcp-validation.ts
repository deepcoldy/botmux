// LEGACY COMPATIBILITY ONLY — remove after the data-mcp plugin migrates to the
// generic protected-status-v1 declaration. No generic gateway path imports this
// SQL/ClickHouse-aware projector directly; see docs/design/2026-12-18-protected-result-plugin-slots.md.
// A closed diagnostic category selects host-owned text. Upstream text, SQL,
// identifiers and engine names never contribute words to this message. The only
// names exposed are in the separate sql_identifiers field: analysis-time errors,
// and only names the host saw in the SQL it forwarded.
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
  'status', 'issue_codes', 'ck_error_name', 'ck_error_code', 'retryable', 'masked_message', 'sql_identifiers',
]);
// Engine errors decided while analysing the submitted text, before any row is
// read. Only for these may the model learn which of its own names failed.
const ANALYSIS_ERROR_NAMES = new Set([
  'UNKNOWN_IDENTIFIER', 'UNKNOWN_FUNCTION', 'UNKNOWN_AGGREGATE_FUNCTION', 'UNKNOWN_TABLE',
  'UNKNOWN_DATABASE', 'NO_SUCH_COLUMN_IN_TABLE', 'MISSING_COLUMNS', 'AMBIGUOUS_COLUMN_NAME',
]);
const MAX_SQL_IDENTIFIERS = 3;
const SQL_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}(?:\.[A-Za-z_][A-Za-z0-9_]{0,127})?$/;

/** Names written in the SQL itself: bare words and quoted identifiers, never
 * string literals or comments. The host derives this from the request it sent,
 * so a downstream reply cannot introduce a word the model did not write. */
export function submittedSqlNames(sql: string): Set<string> {
  const names = new Set<string>();
  let index = 0;
  while (index < sql.length) {
    const char = sql[index]!;
    if (sql.startsWith('--', index) || char === '#') {
      const end = sql.indexOf('\n', index + 1);
      index = end < 0 ? sql.length : end + 1;
    } else if (sql.startsWith('/*', index)) {
      let depth = 1; index += 2;
      while (index < sql.length && depth) {
        if (sql.startsWith('/*', index)) { depth += 1; index += 2; } else if (sql.startsWith('*/', index)) { depth -= 1; index += 2; } else index += 1;
      }
    } else if (char === "'" || char === '"' || char === '`') {
      let text = ''; index += 1;
      while (index < sql.length) {
        if (sql[index] === '\\') { index += 2; continue; }
        if (sql[index] === char) {
          if (sql[index + 1] === char) { text += char; index += 2; continue; }
          index += 1; break;
        }
        text += sql[index]; index += 1;
      }
      if (char !== "'" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) names.add(text);
    } else if (/[A-Za-z_]/.test(char)) {
      const start = index;
      while (index < sql.length && /[A-Za-z0-9_]/.test(sql[index]!)) index += 1;
      names.add(sql.slice(start, index));
    } else if (/[0-9]/.test(char)) {
      while (index < sql.length && /[A-Za-z0-9_.]/.test(sql[index]!)) index += 1;
    } else index += 1;
  }
  return names;
}

function projectSqlIdentifiers(value: Record<string, unknown>, sql: string | undefined): string[] | undefined {
  if (!Object.hasOwn(value, 'sql_identifiers') || typeof sql !== 'string'
    || typeof value.ck_error_name !== 'string' || !ANALYSIS_ERROR_NAMES.has(value.ck_error_name)
    || !Array.isArray(value.sql_identifiers)) return undefined;
  const names = submittedSqlNames(sql);
  const kept = [...new Set(value.sql_identifiers.filter((name): name is string => typeof name === 'string'
    && SQL_NAME.test(name) && name.split('.').every(part => names.has(part))))].slice(0, MAX_SQL_IDENTIFIERS);
  return kept.length ? kept : undefined;
}

export function projectProtectedValidationFailure(
  value: Record<string, unknown>,
  submittedSql?: string,
): Record<string, unknown> {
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
  const sqlIdentifiers = projectSqlIdentifiers(value, submittedSql);
  return {
    status: 'validation_error',
    issue_codes: codes,
    ...(Object.hasOwn(value, 'ck_error_name') ? { ck_error_name: value.ck_error_name } : {}),
    ...(Object.hasOwn(value, 'ck_error_code') ? { ck_error_code: value.ck_error_code } : {}),
    retryable: value.retryable,
    ...(sqlIdentifiers ? { sql_identifiers: sqlIdentifiers } : {}),
    masked_message: summary,
  };
}

/** Preserve the pre-slot wire format while existing deployments migrate. */
export function projectLegacyDataMcpValidationStatus(result: unknown, submittedSql?: string): {
  content: Array<{ type: 'text'; text: string }>;
} {
  const record = result as { isError?: unknown; content?: Array<{ type?: string; text?: string }> };
  if (record?.isError || !Array.isArray(record?.content) || record.content.length !== 1
    || record.content[0].type !== 'text' || typeof record.content[0].text !== 'string') {
    throw new Error('invalid_protected_validation_status');
  }
  const value = JSON.parse(record.content[0].text) as Record<string, unknown>;
  if (value && value.status === 'validation_error') {
    return { content: [{ type: 'text', text: JSON.stringify(projectProtectedValidationFailure(value, submittedSql)) }] };
  }
  if (!value || value.status !== 'success' || typeof value.query_plan_id !== 'string'
    || !/^qplan_[A-Za-z0-9_-]{32}$/.test(value.query_plan_id)) {
    throw new Error('invalid_protected_validation_status');
  }
  return { content: [{ type: 'text', text: JSON.stringify({ status: 'success', query_plan_id: value.query_plan_id }) }] };
}
