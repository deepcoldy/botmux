export const PROTECTED_STATUS_PROJECTION_CAPABILITY = 'protected_status_projection_v1';

export type ProtectedProjectionScalarType = 'string' | 'integer' | 'boolean';
export type ProtectedProjectionScalarValue = string | number | boolean;

export interface ProtectedProjectionScalarField {
  type: ProtectedProjectionScalarType;
  /** Full-match JavaScript RegExp source. Only valid for string fields. */
  pattern?: string;
}

export interface ProtectedProjectionStringArrayField {
  type: 'string[]';
  /** Full-match JavaScript RegExp source applied independently to every item. */
  pattern: string;
  maxItems: number;
  /** Only tokens from this actual forwarded request string can authorize an item. */
  boundToRequestArgument: string;
  /** If present, every projected issue code must be in this closed set. */
  issueCodes?: readonly string[];
  /** Optional exact-value condition on another scalar diagnostic field. */
  when?: {
    field: string;
    values: readonly ProtectedProjectionScalarValue[];
  };
}

export type ProtectedProjectionField = ProtectedProjectionScalarField | ProtectedProjectionStringArrayField;

export interface ProtectedStatusProjection {
  schemaVersion: 1;
  /** Upstream status values. Output uses these same host-declared constants. */
  successStatus?: string;
  failureStatus?: string;
  /** Successful replies expose only these declared scalar fields. */
  successFields?: Readonly<Record<string, ProtectedProjectionScalarField>>;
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
const MAX_BOUND_REQUEST_STRING = 64_000;
const MAX_ARRAY_ITEMS = 32;
const DEFAULT_SUCCESS_STATUS = 'success';
const DEFAULT_FAILURE_STATUS = 'validation_error';
const DEFAULT_MULTIPLE_SUMMARY = 'Request failed with multiple issue classes';
const SCALAR_TYPES = ['string', 'integer', 'boolean'] as const;

function isScalarType(value: unknown): value is ProtectedProjectionScalarType {
  return typeof value === 'string' && (SCALAR_TYPES as readonly string[]).includes(value);
}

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

function fullMatch(pattern: string, value: string): boolean {
  return new RegExp(`^(?:${pattern})$`).test(value);
}

const QUANTIFIER_SOURCE = /[*+?]|\{\d+(?:,\d*)?\}/y;

/**
 * Reject regex sources that can catastrophically backtrack on a value supplied
 * by an untrusted plugin. JavaScript regex execution is synchronous and has no
 * timeout, and capping the matched string length does not bound exponential
 * repetition (the `(a+)+` family stalls on a few dozen chars). This is a
 * conservative linear-safe subset gate: a quantified group whose subtree
 * contains another repetition quantifier is refused, as is an unbounded
 * quantified group containing an alternation (`(a|a)*`). Bounded disjoint
 * alternation such as `(foo|bar){2}` stays allowed. Built-in/declared patterns
 * use only fixed char-class quantifiers and pass; richer patterns must stay
 * linear-time or use a linear engine (RE2).
 */
function assertLinearSafePattern(source: string): void {
  const n = source.length;
  let i = 0;
  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  const readQuantifier = (at: number): string | null => {
    QUANTIFIER_SOURCE.lastIndex = at;
    const m = QUANTIFIER_SOURCE.exec(source);
    return m && m.index === at ? m[0] : null;
  };
  while (i < n) {
    const ch = source[i]!;
    if (ch === '\\') { i += 2; continue; }
    if (ch === '[') {
      i++;
      while (i < n) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === ']') { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === '|') {
      const top = stack[stack.length - 1];
      if (top) top.hasAlternation = true;
      i++;
      continue;
    }
    if (ch === '(') {
      // Every group gets a frame (incl. non-capturing); skip only the modifier
      // header so the '?' in (?: / (?= / (?<= / (?<name> is not a quantifier.
      stack.push({ hasQuantifier: false, hasAlternation: false });
      if (source[i + 1] === '?') {
        let j = i + 2;
        if (source[j] === '<' && (source[j + 1] === '=' || source[j + 1] === '!')) j += 2;
        else if (source[j] === '<') {
          const gt = source.indexOf('>', j + 1);
          j = gt < 0 ? n : gt + 1;
        } else if (source[j] === ':' || source[j] === '=' || source[j] === '!') j += 1;
        i = j;
      } else {
        i++;
      }
      continue;
    }
    if (ch === ')') {
      const frame = stack.pop();
      const quant = readQuantifier(i + 1);
      const quantified = quant !== null;
      const outerUnbounded = quant === '*' || quant === '+' || /^\{\d+,\}$/.test(quant ?? '');
      if (frame && quantified) {
        // Exponential nesting needs an unbounded outer repetition multiplying a
        // variable-length inner match (`(a+)+`). A bounded outer (`?`, `{2}`,
        // finite `{n,m}`) keeps work polynomial on the length-capped value, so
        // allow safe identifiers such as `name(?:\.[A-Za-z0-9_]{0,127})?`.
        if (outerUnbounded && frame.hasQuantifier) invalid();
        if (outerUnbounded && frame.hasAlternation) invalid();
      }
      if (frame) {
        const parent = stack[stack.length - 1];
        if (parent) {
          parent.hasQuantifier = parent.hasQuantifier || frame.hasQuantifier || quantified;
          parent.hasAlternation = parent.hasAlternation || frame.hasAlternation;
        }
      }
      i += quantified ? quant!.length + 1 : 1;
      continue;
    }
    const quant = readQuantifier(i);
    if (quant) {
      const top = stack[stack.length - 1];
      if (top) top.hasQuantifier = true;
      i += quant.length;
      continue;
    }
    i++;
  }
}

function assertPattern(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 256) invalid();
  try {
    new RegExp(`^(?:${value})$`);
    assertLinearSafePattern(value);
  } catch { invalid(); }
}

function snapshotArrayField(value: Record<string, unknown>): ProtectedProjectionStringArrayField {
  if (!exactKeys(value, ['type', 'pattern', 'maxItems', 'boundToRequestArgument', 'issueCodes', 'when'])) invalid();
  assertPattern(value.pattern);
  if (!Number.isInteger(value.maxItems) || (value.maxItems as number) < 1
    || (value.maxItems as number) > MAX_ARRAY_ITEMS
    || typeof value.boundToRequestArgument !== 'string' || !FIELD_NAME.test(value.boundToRequestArgument)) invalid();
  if (value.issueCodes !== undefined && (!Array.isArray(value.issueCodes) || !value.issueCodes.length
    || value.issueCodes.length > MAX_ARRAY_ITEMS
    || value.issueCodes.some(code => typeof code !== 'string' || !ISSUE_CODE.test(code)))) invalid();
  if (value.when !== undefined && (!isRecord(value.when) || !exactKeys(value.when, ['field', 'values'])
    || typeof value.when.field !== 'string' || !FIELD_NAME.test(value.when.field)
    || !Array.isArray(value.when.values) || !value.when.values.length || value.when.values.length > MAX_ARRAY_ITEMS
    || value.when.values.some(item => typeof item === 'string'
      ? !/^[\x20-\x7e]{1,128}$/.test(item)
      : typeof item === 'number' ? !Number.isSafeInteger(item) : typeof item !== 'boolean'))) invalid();
  return Object.freeze({
    type: 'string[]' as const,
    pattern: value.pattern,
    maxItems: value.maxItems as number,
    boundToRequestArgument: value.boundToRequestArgument,
    ...(value.issueCodes !== undefined ? { issueCodes: Object.freeze([...value.issueCodes as string[]]) } : {}),
    ...(value.when !== undefined ? { when: Object.freeze({
      field: value.when.field as string,
      values: Object.freeze([...value.when.values as ProtectedProjectionScalarValue[]]),
    }) } : {}),
  });
}

function snapshotField(value: unknown, allowArray: boolean): ProtectedProjectionField {
  if (!isRecord(value)) invalid();
  if (value.type === 'string[]') {
    if (!allowArray) invalid();
    return snapshotArrayField(value);
  }
  if (!exactKeys(value, ['type', 'pattern'])
    || !isScalarType(value.type)
    || (value.pattern !== undefined && (value.type !== 'string'
      || typeof value.pattern !== 'string' || value.pattern.length > 256))) invalid();
  if (value.type === 'string') {
    assertPattern(value.pattern);
  }
  return Object.freeze({ type: value.type,
    ...(value.pattern !== undefined ? { pattern: value.pattern as string } : {}) });
}

function snapshotFields(value: unknown, allowArray: boolean): Readonly<Record<string, ProtectedProjectionField>> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).some(key => !FIELD_NAME.test(key) || RESERVED_OUTPUT_FIELDS.has(key))) invalid();
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, field]) => [key, snapshotField(field, allowArray)])));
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
  const successFields = snapshotFields(value.successFields, false);
  const diagnosticFields = snapshotFields(value.diagnosticFields, true);
  for (const [name, field] of Object.entries(diagnosticFields ?? {})) {
    if (field.type !== 'string[]') continue;
    if (field.issueCodes?.some(code => !Object.hasOwn(value.issueSummaries as Record<string, unknown>, code))) invalid();
    if (field.when) {
      const condition = diagnosticFields?.[field.when.field];
      if (!condition || condition.type === 'string[]' || field.when.field === name) invalid();
    }
  }
  if (value.requestArguments !== undefined && (!isRecord(value.requestArguments)
    || Object.entries(value.requestArguments).some(([name, type]) => !FIELD_NAME.test(name)
      || !isScalarType(type)))) invalid();
  return Object.freeze({
    schemaVersion: 1 as const,
    ...(value.successStatus !== undefined ? { successStatus: value.successStatus as string } : {}),
    ...(value.failureStatus !== undefined ? { failureStatus: value.failureStatus as string } : {}),
    ...(successFields ? { successFields: successFields as Readonly<Record<string, ProtectedProjectionScalarField>> } : {}),
    issueSummaries: Object.freeze({ ...value.issueSummaries as Record<string, string> }),
    ...(value.multipleIssuesSummary !== undefined ? { multipleIssuesSummary: value.multipleIssuesSummary as string } : {}),
    ...(diagnosticFields ? { diagnosticFields } : {}),
    ...(value.requestArguments !== undefined ? { requestArguments: Object.freeze({
      ...value.requestArguments as Record<string, ProtectedProjectionScalarType>,
    }) } : {}),
  });
}

function projectScalar(value: unknown, field: ProtectedProjectionScalarField, request = false): ProtectedProjectionScalarValue {
  if (field.type === 'string') {
    const limit = request ? MAX_REQUEST_STRING : MAX_DIAGNOSTIC_STRING;
    if (typeof value !== 'string' || value.length > limit
      || (!request && !/^[\x20-\x7e]*$/.test(value))
      || (field.pattern !== undefined && !fullMatch(field.pattern, value))) invalid();
    return value;
  }
  if (field.type === 'integer') {
    if (!Number.isSafeInteger(value)) invalid();
    return value as number;
  }
  if (typeof value !== 'boolean') invalid();
  return value;
}

function projectedFields(value: Record<string, unknown>, fields: Readonly<Record<string, ProtectedProjectionScalarField>> | undefined,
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

function projectStringArray(
  value: unknown,
  field: ProtectedProjectionStringArrayField,
  requestArguments: Record<string, unknown> | undefined,
  issueCodes: readonly string[],
  diagnostics: Record<string, unknown>,
): string[] | undefined {
  if (!Array.isArray(value)
    || (field.issueCodes && !issueCodes.every(code => field.issueCodes!.includes(code)))
    || (field.when && (!Object.hasOwn(diagnostics, field.when.field)
      || !field.when.values.some(item => Object.is(item, diagnostics[field.when!.field]))))) return undefined;
  const source = requestArguments?.[field.boundToRequestArgument];
  if (typeof source !== 'string' || source.length > MAX_BOUND_REQUEST_STRING) return undefined;
  // Deliberately no query-language comments, strings or identifier semantics.
  // These are only generic tokens written by the model in the actual request.
  const tokens = new Set(source.match(/[A-Za-z0-9_]+/g) ?? []);
  const kept: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item || item.length > MAX_DIAGNOSTIC_STRING
      || !/^[\x20-\x7e]+$/.test(item) || !fullMatch(field.pattern, item)
      || !item.split('.').every(part => tokens.has(part)) || kept.includes(item)) continue;
    kept.push(item);
    if (kept.length >= field.maxItems) break;
  }
  return kept.length ? kept : undefined;
}

function projectedDiagnosticFields(
  value: Record<string, unknown>,
  fields: Readonly<Record<string, ProtectedProjectionField>>,
  requestArguments: Record<string, unknown> | undefined,
  issueCodes: readonly string[],
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))) {
    if (!Object.hasOwn(value, name)) continue;
    if (field.type === 'string[]') {
      const items = projectStringArray(value[name], field, requestArguments, issueCodes, value);
      if (items) output[name] = items;
    } else {
      output[name] = projectScalar(value[name], field);
    }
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
    ...projectedDiagnosticFields(value, diagnosticFields, requestArguments, codes),
    retryable: value.retryable,
    ...(request ? { request_arguments: request } : {}),
    masked_message: summary,
  }) }] };
}
