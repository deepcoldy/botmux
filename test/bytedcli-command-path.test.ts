import { describe, expect, it } from 'vitest';
import { bytedcliClassifyCommandPath } from '../src/core/bytedcli-command-path.js';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION } from '../src/core/bytedcli-operation-catalog.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { BYTEDCLI_OPERATION_POLICY_SCHEMA, parseBytedcliOperationPolicy,
  resolveBytedcliOperationRule } from '../src/core/bytedcli-operation-policy-config.js';

describe('bytedcli command path classification', () => {
  it.each([
    { path: ['slardar', 'web', 'chat', 'list'], argv: ['slardar', 'web', 'analyze-alarm-url', '--url', 'https://example.com/alarm'] },
    { path: ['slardar', 'web', 'data', 'columns'], argv: ['slardar', 'web', 'js-error-filter-get', '--filter-id', 'sample'] },
    { path: ['slardar', 'web', 'chat', 'list'], argv: ['slardar', 'web', 'alarm-history', '--bid', 'sample'] },
    { path: ['slardar', 'web', 'data', 'columns'], argv: ['slardar', 'web', 'js-error-list', '--bid', 'sample'] },
    { path: ['slardar', 'web', 'chat', 'list'], argv: ['slardar', 'mobile', '--unknown', 'chat', 'list'] },
  ])('ignores a different command prefix before an unknown option: $argv', ({ path, argv }) => {
    expect(bytedcliClassifyCommandPath(path, ['--site', 'cn', ...argv])).toBe('none');
    expect(bytedcliClassifyCommandPath(path, ['--json', '--site', 'cn', ...argv])).toBe('none');
  });

  it.each([
    { path: ['slardar', 'web', 'chat', 'list'], argv: ['slardar', 'web', '--unknown', 'chat', 'list'] },
    { path: ['slardar', 'web', 'data', 'columns'], argv: ['slardar', 'web', '--unknown', 'chat', 'list'] },
    { path: ['slardar', 'web', 'data', 'columns'], argv: ['slardar', '--unknown', 'mobile', 'data', 'columns'] },
  ])('preserves ambiguity when only words after an unknown option differ: $argv', ({ path, argv }) => {
    expect(bytedcliClassifyCommandPath(path, ['--site', 'cn', ...argv])).toBe('ambiguous');
  });

  it('uses command-local value arity for options between command words', () => {
    const arity = { valueFlags: new Set(['--bid']) };
    const argv = ['--site', 'cn', 'slardar', 'web', '--bid', 'sample', 'data', 'columns'];
    expect(bytedcliClassifyCommandPath(['slardar', 'web', 'data', 'columns'], argv, arity)).toBe('match');
    expect(bytedcliClassifyCommandPath(['slardar', 'web', 'chat', 'list'], argv, arity)).toBe('none');
  });

  it('keeps a completed path fixed when an unknown option follows it', () => {
    expect(bytedcliClassifyCommandPath(['slardar', 'web', 'chat', 'list'],
      ['--site', 'cn', 'slardar', 'web', 'chat', 'list', '--unknown', 'value'])).toBe('match');
  });
});

const readCommand = (path: string[], names: string[], required = false) => ({ path, rule: 'machine', effect: 'read',
  parameters: { flags: names.map(name => ({ name, type: 'string', required })), positionals: [] } });
const policy = parseBytedcliOperationPolicy({ schema: BYTEDCLI_OPERATION_POLICY_SCHEMA,
  cliVersion: BYTEDCLI_AUDITED_RELEASE, catalogVersion: BYTEDCLI_OPERATION_CATALOG_VERSION, rules: {}, customCommands: [
    readCommand(['slardar', 'web', 'analyze-alarm-url'], ['--url']),
    readCommand(['slardar', 'web', 'chat', 'list'], ['--thread-source']),
    readCommand(['slardar', 'web', 'data', 'columns'], ['--bid', '--env', '--ev-type'], true),
    readCommand(['slardar', 'web', 'js-error-filter-get'], ['--filter-id', '--bid'], true),
    readCommand(['slardar', 'web', 'alarm-history'], ['--bid', '--rule-id', '--start-time', '--end-time']),
    readCommand(['slardar', 'web', 'js-error-list'], ['--bid', '--env', '--start-time', '--end-time']),
    readCommand(['apm', 'argos', 'alarm', 'rule', 'get'], ['--id']),
  ] })!;

describe('coexisting bytedcli query declarations', () => {
  it.each([
    ['slardar', 'web', 'analyze-alarm-url', '--url', 'https://example.com/alarm'],
    ['slardar', 'web', 'chat', 'list', '--thread-source', 'bytedcli'],
    ['slardar', 'web', 'data', 'columns', '--bid', 'sample', '--env', 'production', '--ev-type', 'resource_error'],
    ['slardar', 'web', 'js-error-filter-get', '--filter-id', 'sample-filter', '--bid', 'sample'],
    ['slardar', 'web', 'alarm-history', '--bid', 'sample', '--rule-id', 'sample-rule', '--start-time', '0', '--end-time', '1'],
    ['slardar', 'web', 'js-error-list', '--bid', 'sample', '--env', 'production', '--start-time', '0', '--end-time', '1'],
    ['apm', 'argos', 'alarm', 'rule', 'get', '--id', 'sample-rule'],
  ].map(argv => ({ argv })))('retains machine read access with longer sibling paths: $argv', ({ argv }) => {
    const operation = parseBytedcliOperation(argv, undefined, policy.customCommands);
    expect(operation.effect).toBe('read');
    expect(resolveBytedcliOperationRule(operation.id, undefined, policy, operation.argv))
      .toMatchObject({ identity: 'machine', enabled: true });
  });

  it.each([
    ['slardar', 'web', 'analyze-alarm-url', '--url', 'https://example.com/alarm', '--delete'],
    ['slardar', 'web', 'analyze-alarm-url', '--url', 'https://example.com/alarm', '--as', 'user'],
    ['slardar', 'web', 'data', 'columns', '--bid', 'sample', '--ev-type', 'resource_error'],
    ['slardar', 'web', '--unknown', 'analyze-alarm-url', '--url', 'https://example.com/alarm'],
  ].map(argv => ({ argv })))('rejects invalid or ambiguous arguments after excluding siblings: $argv', ({ argv }) => {
    expect(() => parseBytedcliOperation(argv, undefined, policy.customCommands)).toThrow();
  });
});
