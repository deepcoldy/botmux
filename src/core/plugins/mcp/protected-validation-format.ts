export type ProtectedProjectionScalarType = 'string' | 'integer' | 'boolean';

export interface ProtectedProjectionField {
  type: ProtectedProjectionScalarType;
  /** Full-match JavaScript RegExp source. Only valid for string fields. */
  pattern?: string;
}

export interface ProtectedStatusProjection {
  schemaVersion: 1;
  /** Upstream status values. Output uses these same host-declared constants. */
  successStatus?: string;
  failureStatus?: string;
  /** Successful replies expose only these declared scalar fields. */
  successFields?: Readonly<Record<string, ProtectedProjectionField>>;
  /** Closed diagnostic classes select host-owned text, never upstream wording. */
  issueSummaries: Readonly<Record<string, string>>;
  multipleIssuesSummary?: string;
  /** Optional bounded diagnostics exposed on failures. */
  diagnosticFields?: Readonly<Record<string, ProtectedProjectionField>>;
  /** Model-supplied request values that the host may echo back verbatim. */
  requestArguments?: Readonly<Record<string, ProtectedProjectionScalarType>>;
}

export interface ProtectedStatusContent {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
}

/** Host-code-only escape hatch used by the explicitly scoped legacy adapter.
 * JSON configuration can declare ProtectedStatusProjection, never a callback. */
export type ProtectedStatusProjector = (
  result: unknown,
  requestArguments: Record<string, unknown> | undefined,
) => ProtectedStatusContent;

const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const RESERVED_OUTPUT_FIELDS = new Set(['status', 'issue_codes', 'retryable', 'masked_message', 'request_arguments']);
const ISSUE_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const STATUS = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_DIAGNOSTIC_STRING = 128;
const MAX_REQUEST_STRING = 4096;
const DEFAULT_SUCCESS_STATUS = 'success';
const DEFAULT_FAILURE_STATUS = 'validation_error';
const DEFAULT_MULTIPLE_SUMMARY = 'Request failed with multiple issue classes';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalid(): never {
  throw new Error('invalid_protected_status_projection');
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

function safeSummary(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 300
    && /^[\x20-\x7e]+$/.test(value);
}

const SCALAR_TYPES = ['string', 'integer', 'boolean'] as const;
function isScalarType(value: unknown): value is ProtectedProjectionScalarType {
  return typeof value === 'string' && (SCALAR_TYPES as readonly string[]).includes(value);
}

function snapshotField(value: unknown): ProtectedProjectionField {
  if (!isRecord(value) || !exactKeys(value, ['type', 'pattern'])
    || !isScalarType(value.type)
    || (value.pattern !== undefined && (value.type !== 'string'
      || typeof value.pattern !== 'string' || value.pattern.length > 256))) invalid();
  if (value.type === 'string') {
    if (typeof value.pattern !== 'string') invalid();
    try { new RegExp(`^(?:${value.pattern})$`); } catch { invalid(); }
  }
  return Object.freeze({ type: value.type,
    ...(value.pattern !== undefined ? { pattern: value.pattern as string } : {}) });
}

function snapshotFields(value: unknown): Readonly<Record<string, ProtectedProjectionField>> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).some(key => !FIELD_NAME.test(key) || RESERVED_OUTPUT_FIELDS.has(key))) invalid();
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, field]) => [key, snapshotField(field)])));
}

/** Validate and detach a host-owned projection before freezing it into a
 * session launch snapshot. Unknown keys are rejected so a typo cannot silently
 * turn a would-be allowlist into a different security contract. */
export function snapshotProtectedStatusProjection(value: unknown): ProtectedStatusProjection {
  if (!isRecord(value) || value.schemaVersion !== 1
    || !exactKeys(value, ['schemaVersion', 'successStatus', 'failureStatus', 'successFields',
      'issueSummaries', 'multipleIssuesSummary', 'diagnosticFields', 'requestArguments'])
    || (value.successStatus !== undefined && (typeof value.successStatus !== 'string' || !STATUS.test(value.successStatus)))
    || (value.failureStatus !== undefined && (typeof value.failureStatus !== 'string' || !STATUS.test(value.failureStatus)))
    || (value.successStatus ?? DEFAULT_SUCCESS_STATUS) === (value.failureStatus ?? DEFAULT_FAILURE_STATUS)
    || !isRecord(value.issueSummaries) || !Object.keys(value.issueSummaries).length
    || Object.entries(value.issueSummaries).some(([code, summary]) => !ISSUE_CODE.test(code) || !safeSummary(summary))
    || (value.multipleIssuesSummary !== undefined && !safeSummary(value.multipleIssuesSummary))) invalid();
  const successFields = snapshotFields(value.successFields);
  const diagnosticFields = snapshotFields(value.diagnosticFields);
  if (value.requestArguments !== undefined && (!isRecord(value.requestArguments)
    || Object.entries(value.requestArguments).some(([name, type]) => !FIELD_NAME.test(name)
      || !isScalarType(type)))) invalid();
  return Object.freeze({
    schemaVersion: 1 as const,
    ...(value.successStatus !== undefined ? { successStatus: value.successStatus as string } : {}),
    ...(value.failureStatus !== undefined ? { failureStatus: value.failureStatus as string } : {}),
    ...(successFields ? { successFields } : {}),
    issueSummaries: Object.freeze({ ...value.issueSummaries as Record<string, string> }),
    ...(value.multipleIssuesSummary !== undefined ? { multipleIssuesSummary: value.multipleIssuesSummary as string } : {}),
    ...(diagnosticFields ? { diagnosticFields } : {}),
    ...(value.requestArguments !== undefined ? { requestArguments: Object.freeze({
      ...value.requestArguments as Record<string, ProtectedProjectionScalarType>,
    }) } : {}),
  });
}

function projectScalar(value: unknown, field: ProtectedProjectionField, request = false): string | number | boolean {
  if (field.type === 'string') {
    const limit = request ? MAX_REQUEST_STRING : MAX_DIAGNOSTIC_STRING;
    if (typeof value !== 'string' || value.length > limit
      || (!request && !/^[\x20-\x7e]*$/.test(value))
      || (field.pattern !== undefined && !new RegExp(`^(?:${field.pattern})$`).test(value))) invalid();
    return value;
  }
  if (field.type === 'integer') {
    if (!Number.isSafeInteger(value)) invalid();
    return value as number;
  }
  if (typeof value !== 'boolean') invalid();
  return value;
}

function projectedFields(value: Record<string, unknown>, fields: Readonly<Record<string, ProtectedProjectionField>> | undefined,
  requireAll: boolean): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(fields ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (!Object.hasOwn(value, name)) {
      if (requireAll) invalid();
      continue;
    }
    output[name] = projectScalar(value[name], field);
  }
  return output;
}

function projectedRequestArguments(value: Record<string, unknown> | undefined,
  declaration: ProtectedStatusProjection): Record<string, unknown> | undefined {
  if (!declaration.requestArguments) return undefined;
  const output: Record<string, unknown> = {};
  for (const [name, type] of Object.entries(declaration.requestArguments)) {
    if (!Object.hasOwn(value ?? {}, name)) continue;
    output[name] = projectScalar(value![name], { type }, true);
  }
  return Object.keys(output).length ? output : undefined;
}

/** Versioned host-safe status projection for any protected plugin. Upstream
 * success rows and failure prose are never copied. Failure replies reject
 * undeclared fields; success replies ignore them and emit only the allowlist. */
export function projectProtectedStatus(
  result: unknown,
  declaration: ProtectedStatusProjection,
  requestArguments?: Record<string, unknown>,
): ProtectedStatusContent {
  const record = result as { isError?: unknown; content?: Array<{ type?: string; text?: string }> };
  if (record?.isError || !Array.isArray(record?.content) || record.content.length !== 1
    || record.content[0]?.type !== 'text' || typeof record.content[0].text !== 'string') invalid();
  let value: Record<string, unknown>;
  try {
    const parsed = JSON.parse(record.content[0].text) as unknown;
    if (!isRecord(parsed)) invalid();
    value = parsed;
  } catch (error) {
    if (error instanceof Error && error.message === 'invalid_protected_status_projection') throw error;
    invalid();
  }
  const successStatus = declaration.successStatus ?? DEFAULT_SUCCESS_STATUS;
  const failureStatus = declaration.failureStatus ?? DEFAULT_FAILURE_STATUS;
  const request = projectedRequestArguments(requestArguments, declaration);
  if (value.status === successStatus) {
    return { content: [{ type: 'text', text: JSON.stringify({
      status: successStatus,
      ...projectedFields(value, declaration.successFields, true),
      ...(request ? { request_arguments: request } : {}),
    }) }] };
  }
  if (value.status !== failureStatus) invalid();
  const diagnosticFields = declaration.diagnosticFields ?? {};
  const allowed = ['status', 'issue_codes', 'retryable', 'masked_message', ...Object.keys(diagnosticFields)];
  if (!exactKeys(value, allowed) || !Array.isArray(value.issue_codes)
    || !value.issue_codes.length || value.issue_codes.length > 32
    || value.issue_codes.some(code => typeof code !== 'string' || !Object.hasOwn(declaration.issueSummaries, code))
    || typeof value.retryable !== 'boolean'
    || (Object.hasOwn(value, 'masked_message') && (typeof value.masked_message !== 'string'
      || value.masked_message.length > 300))) invalid();
  const codes = [...new Set(value.issue_codes as string[])].sort();
  const summary = codes.length === 1
    ? declaration.issueSummaries[codes[0]!]!
    : declaration.multipleIssuesSummary ?? DEFAULT_MULTIPLE_SUMMARY;
  return { content: [{ type: 'text', text: JSON.stringify({
    status: failureStatus,
    issue_codes: codes,
    ...projectedFields(value, diagnosticFields, false),
    retryable: value.retryable,
    ...(request ? { request_arguments: request } : {}),
    masked_message: summary,
  }) }] };
}
