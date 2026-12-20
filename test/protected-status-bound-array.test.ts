import { describe, expect, it } from 'vitest';
import {
  projectProtectedStatus, snapshotProtectedStatusProjection,
  type ProtectedProjectionStringArrayField,
  type ProtectedStatusProjection,
} from '../src/core/plugins/mcp/protected-validation-format.js';

const declaration = (): ProtectedStatusProjection => ({
  schemaVersion: 1,
  successFields: { report_token: { type: 'string', pattern: 'rpt_[A-Z0-9]{8}' } },
  issueSummaries: { invalid_definition: 'Report definition is invalid' },
  diagnosticFields: {
    provider_code: { type: 'string', pattern: '[A-Z_]{1,32}' },
    bound_names: {
      type: 'string[]', pattern: '[A-Za-z_][A-Za-z0-9_]*(?:[.][A-Za-z_][A-Za-z0-9_]*)?',
      maxItems: 3, maxItemLength: 24, boundToRequestArgument: 'definition', issueCodes: ['invalid_definition'],
      tokenRules: {
        quotedNames: ['"', '`'], literalQuotes: ["'"], lineComments: ['--', '#'],
        blockComments: [{ start: '/*', end: '*/', nested: true }],
      },
      when: { field: 'provider_code', values: ['FIELD_UNKNOWN', 'NAME_UNKNOWN'] },
    },
  },
});

const envelope = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const failure = (names: unknown, code = 'FIELD_UNKNOWN') => ({
  status: 'validation_error', issue_codes: ['invalid_definition'], provider_code: code,
  retryable: false, bound_names: names, masked_message: 'synthetic downstream wording',
});
const request = (definition: string) => ({ definition });
const project = (value: unknown, args?: Record<string, unknown>, forwarded = args) =>
  JSON.parse(projectProtectedStatus(envelope(value), snapshotProtectedStatusProjection(declaration()), args, forwarded).content[0]!.text);

describe('request-bound protected array diagnostics', () => {
  it('keeps distinct whole words, qualified names and quoted names, in order, with the declared limit', () => {
    const text = 'read first_field, secondary_name, group_a.item_b, "quoted_name", `other_name`';
    const output = project(failure(['missing', 'group_a.item_b', 'quoted_name', 'quoted_name', 'first_field', 'secondary_name']), request(text));
    expect(output).toEqual({
      status: 'validation_error', issue_codes: ['invalid_definition'], provider_code: 'FIELD_UNKNOWN',
      bound_names: ['group_a.item_b', 'quoted_name', 'first_field'], retryable: false,
      masked_message: 'Report definition is invalid',
    });
    expect(project(failure(['other_name']), request(text)).bound_names).toEqual(['other_name']);
  });

  it('rejects unknown names, substrings, quoted literals, numeric suffixes and all declared comment shapes', () => {
    const text = "read first_field, group_a.item_b, 9numeric_suffix, 'literal_name' -- line_name\n"
      + "# second_line\n /* outer_name /* inner_name */ after_inner */ 'escaped\\\'literal_end' "
      + '`safe_name` "escaped""name"';
    const names = ['first_fiel', 'group_a.absent', 'numeric_suffix', 'literal_name', 'line_name', 'second_line',
      'outer_name', 'inner_name', 'after_inner', 'literal_end', 'escapedname', 'absent', 'safe_name'];
    expect(project(failure(names), request(text)).bound_names).toEqual(['safe_name']);
    expect(project(failure(['unterminated']), request("read 'unterminated"))).not.toHaveProperty('bound_names');
    expect(project(failure(['unterminated']), request('read "unterminated'))).not.toHaveProperty('bound_names');
  });

  it('requires the name in both submitted and forwarded text even when middleware changes the parameter', () => {
    const output = project(failure(['same', 'removed', 'added']), request('same removed'), request('same added'));
    expect(output.bound_names).toEqual(['same']);
    expect(project(failure(['same']), request('same'), { other: 'same' })).not.toHaveProperty('bound_names');
    expect(project(failure(['same']), undefined, request('same'))).not.toHaveProperty('bound_names');
    expect(output).not.toHaveProperty('request_arguments');
  });

  it('omits arrays without an authorized scalar condition or the actual request argument', () => {
    expect(project(failure(['first_field'], 'ROW_DEPENDENT'), request('first_field'))).not.toHaveProperty('bound_names');
    const { provider_code: _, ...missing } = failure(['first_field']);
    expect(project(missing, request('first_field'))).not.toHaveProperty('bound_names');
    expect(project(failure(['first_field']))).not.toHaveProperty('bound_names');
    expect(project(failure(['first_field']), { fake: 'first_field' })).not.toHaveProperty('bound_names');
    expect(project(failure(['first_field']), { definition: ['first_field'] })).not.toHaveProperty('bound_names');
    expect(project(failure(['first_field']), Object.create({ definition: 'first_field' }))).not.toHaveProperty('bound_names');
  });

  it('enforces item length and pattern; omits invalid shapes and all-rejected arrays', () => {
    const long = 'a'.repeat(25);
    const allowed = 'b'.repeat(24);
    const text = `read ${long} ${allowed} first_field secondary_name third_field fourth_field`;
    expect(project(failure([long, allowed, 4, 'first_field.b.c', 'first_field\n', 'first_field', 'secondary_name', 'third_field', 'fourth_field']), request(text)).bound_names)
      .toEqual([allowed, 'first_field', 'secondary_name']);
    for (const names of ['first_field', null, [], [42], ['first_field.b.c'], ['first_field\n'], [long]]) {
      expect(project(failure(names), request(text))).not.toHaveProperty('bound_names');
    }
    expect(project(failure(['first_field']), request('first_field'))).toMatchObject({ bound_names: ['first_field'] });
  });

  it('supports long qualified names when the declaration explicitly permits their length', () => {
    const config = declaration();
    const field = config.diagnosticFields!.bound_names as ProtectedProjectionStringArrayField;
    const expanded = { ...config, diagnosticFields: { ...config.diagnosticFields,
      bound_names: { ...field, maxItemLength: 257 },
    } };
    const first = 'a'.repeat(128);
    const second = 'b'.repeat(128);
    const name = `${first}.${second}`;
    const projected = projectProtectedStatus(envelope(failure([name])),
      snapshotProtectedStatusProjection(expanded), request(name));
    expect(JSON.parse(projected.content[0]!.text).bound_names).toEqual([name]);
  });

  it('preserves the existing raw-token and 128-character defaults when no lexical options are declared', () => {
    const config = declaration();
    const { tokenRules: _rules, maxItemLength: _length, ...field } =
      config.diagnosticFields!.bound_names as ProtectedProjectionStringArrayField;
    const oldConfig = snapshotProtectedStatusProjection({ ...config, diagnosticFields: {
      ...config.diagnosticFields, bound_names: field,
    } });
    const name = 'a'.repeat(129);
    const output = projectProtectedStatus(envelope(failure([name, 'literal_name'])), oldConfig,
      request(`${name} 'literal_name'`));
    expect(JSON.parse(output.content[0]!.text).bound_names).toEqual(['literal_name']);
  });

  it('allows arrays only on the failure schema and rejects unknown failure fields', () => {
    const output = project({ status: 'success', report_token: 'rpt_ABC12345', bound_names: ['first_field'] }, request('first_field'));
    expect(output).toEqual({ status: 'success', report_token: 'rpt_ABC12345' });
    expect(() => project({ ...failure(['first_field']), request_arguments: request('first_field') }, request('first_field'))).toThrow();
    expect(() => project({ ...failure(['first_field']), issue_codes: ['unknown_class'] }, request('first_field'))).toThrow();
    expect(() => snapshotProtectedStatusProjection({ ...declaration(), successFields: {
      wrong: declaration().diagnosticFields!.bound_names,
    } })).toThrow();
  });

  it.each([
    { maxItems: 0 }, { maxItems: 33 }, { maxItemLength: 0 }, { maxItemLength: 513 },
    { pattern: '(' }, { boundToRequestArgument: 'bad name' },
    { tokenRules: { literalQuotes: ["'"], quotedNames: ["'"] } },
    { tokenRules: { lineComments: ['//'], blockComments: [{ start: '/', end: '*' }] } },
    { tokenRules: { blockComments: [{ start: '##', end: '#', nested: true }] } },
    { tokenRules: { literalQuotes: ['a'] } },
    { tokenRules: { lineComments: ['--\n'] } },
    { when: { field: 'missing', values: ['FIELD_UNKNOWN'] } },
    { when: { field: 'bound_names', values: ['FIELD_UNKNOWN'] } },
    { when: { field: 'provider_code', values: ['bad value'] } },
    { when: { field: 'provider_code', values: [] } },
    { unrestricted: true },
  ])('rejects ambiguous or invalid declaration %j', patch => {
    const config = declaration();
    expect(() => snapshotProtectedStatusProjection({ ...config, diagnosticFields: { ...config.diagnosticFields,
      bound_names: { ...config.diagnosticFields!.bound_names, ...patch },
    } })).toThrow('invalid_protected_status_projection');
  });

  it('freezes nested token and condition declarations against later changes', () => {
    const original = declaration();
    const live = original.diagnosticFields!.bound_names as ProtectedProjectionStringArrayField;
    const frozen = snapshotProtectedStatusProjection(original);
    (live.when!.values as string[]).push('ROW_DEPENDENT');
    (live.tokenRules!.literalQuotes as string[]).splice(0);
    const projected = projectProtectedStatus(envelope(failure(['literal_name'], 'ROW_DEPENDENT')), frozen, request("'literal_name'"));
    expect(JSON.parse(projected.content[0]!.text)).not.toHaveProperty('bound_names');
    const allowedPhase = projectProtectedStatus(envelope(failure(['literal_name'])), frozen, request("'literal_name'"));
    expect(JSON.parse(allowedPhase.content[0]!.text)).not.toHaveProperty('bound_names');
  });
});
