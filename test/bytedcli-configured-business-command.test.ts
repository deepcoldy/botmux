import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { parseBytedcliCommandRegistry } from '../src/core/bytedcli-command-registry.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { describe, expect, it } from 'vitest';
import { BYTEDCLI_BUSINESS_COMMAND_SEED, compileBytedcliBusinessCatalog, matchBytedcliBusinessCommand,
  matchBytedcliBusinessHelp, matchBytedcliConfiguredBusinessCommand as match, tokenizeBytedcliBusiness } from '../src/core/bytedcli-business-command-catalog.js';
import type { BytedcliCommandRegistry, BytedcliConfiguredBusinessCommand } from '../src/core/bytedcli-config-types.js';
import { withBytedcliRegistrySync } from '../src/core/bytedcli-registry-context.js';

const op = ($op: string, ...args: unknown[]) => ({ $op, args });
const get = (...path: (string | number)[]) => ({ $get: path });
const declaration = (changes: Partial<BytedcliConfiguredBusinessCommand> = {}): BytedcliConfiguredBusinessCommand => ({
  id: 'custom.future.lookup', path: ['future', 'lookup'], aliases: [['future', 'find']], effect: 'read', execution: 'isolated-native',
  flags: { '--kind': { type: 'string', enum: ['new-event-kind'] }, '--limit': { type: 'string', pattern: '^[1-9][0-9]*$', format: { kind: 'decimal', maximum: '25' } }, '--verbose': true },
  required: ['--kind'], positional: [{ type: 'string', minLength: 1, maxLength: 50 }], condition: 'administrator-configured future signature', inputFlags: [], ...changes,
});
const registry = (business: readonly BytedcliConfiguredBusinessCommand[]): BytedcliCommandRegistry => ({
  schema: 'botmux.bytedcli-command-registry.v3', cliVersion: 'future', catalogVersion: 'custom', grammar: {}, business, apis: [], unmatched: { effect: 'unknown', identity: 'actor' },
});
describe('configured business command execution', () => {
  it('configures the semantic read proof for future command declarations', () => {
    const argv = ['future', 'lookup', '--kind', 'second'];
    const overlay = [{ path: ['future', 'lookup'], rule: 'machine' as const,
      parameters: { flags: [{ name: '--kind', type: 'string' as const, required: true }], positionals: [] }, effect: 'read' as const }];
    for (const proof of [undefined, true, false]) {
      const row = declaration({ flags: { '--kind': { type: 'string', enum: ['first'] } }, required: ['--kind'], positional: [],
        validate: op('eq', get('values', '--kind'), 'first'), ...(proof !== undefined ? { readRequiresCatalogProof: proof } : {}) });
      const data = parseBytedcliCommandRegistry({ ...createBytedcliRegistrySeed(), business: [row], custom: [] });
      withBytedcliRegistrySync(data, () => {
        if (proof === false) expect(parseBytedcliOperation(argv, undefined, overlay)).toMatchObject({ effect: 'read', execution: 'isolated-native' });
        else expect(() => parseBytedcliOperation(argv, undefined, overlay)).toThrow();
      });
    }
    expect(() => parseBytedcliCommandRegistry({ ...createBytedcliRegistrySeed(),
      business: [declaration({ readRequiresCatalogProof: 'false' as any })] })).toThrow('invalid_command_registry');
  });

  it('adds future paths, values, aliases, boolean flags and effects without changing code', () => {
    const data = [declaration({ effect: 'write' })];
    expect(compileBytedcliBusinessCatalog(data)[0]).toMatchObject({ id: 'custom.future.lookup', effect: 'write' });
    const result = match(['--json', 'future', 'find', 'item', '--kind=new-event-kind', '--limit', '25', '--verbose'], data)!;
    expect(result.entry.id).toBe('custom.future.lookup');
    expect(result.argv).toEqual(['--json', '--site', 'cn', 'future', 'lookup', 'item', '--kind', 'new-event-kind', '--limit', '25', '--verbose']);
    expect(match(result.argv, data)?.argv).toEqual(result.argv);
    expect(match(['future', 'unregistered'], data)).toBeUndefined();
  });
  it('rejects invalid recognized arguments without returning unmatched', () => {
    const data = [declaration()];
    for (const argv of [
      ['future', 'lookup', 'item'], ['future', 'lookup', 'item', '--kind', 'old-kind'],
      ['future', 'lookup', 'item', '--kind', 'new-event-kind', '--limit', '26'],
      ['future', 'lookup', 'item', '--kind', 'new-event-kind', '--unknown', 'x'],
      ['future', 'lookup', 'item', '--kind', 'new-event-kind', '--kind', 'new-event-kind'],
      ['future', 'lookup', 'item', '--kind', 'new-event-kind', '--verbose=true'],
      ['future', 'lookup', 'item', '--kind', 'new-event-kind', '--site', 'us'],
    ]) expect(() => match(argv, data)).toThrow('unsupported_operation');
  });
  it('canonicalizes configured short and long flag aliases, including interleaved values and booleans', () => {
    const row = declaration({ flagAliases: { '-K': '--kind', '--event-kind': '--kind', '-v': '--verbose', '-n': '--limit' } });
    const data = [row];
    const result = match(['-K=new-event-kind', 'future', '-v', 'find', 'item', '-n', '25'], data)!;
    expect(result.argv).toEqual(['--site', 'cn', 'future', 'lookup', 'item', '--kind', 'new-event-kind', '--limit', '25', '--verbose']);
    expect(match(['future', 'lookup', 'item', '--event-kind', 'new-event-kind'], data)?.argv)
      .toEqual(['--site', 'cn', 'future', 'lookup', 'item', '--kind', 'new-event-kind']);
    expect(match(result.argv, data)?.argv).toEqual(result.argv);
    withBytedcliRegistrySync(registry(data), () => {
      const tokens = tokenizeBytedcliBusiness(['future', 'lookup', 'item', '--event-kind', 'new-event-kind', '-v']);
      expect(Object.fromEntries(tokens.values)).toEqual({ '--kind': 'new-event-kind', '--verbose': 'true' });
    });
    for (const argv of [
      ['future', 'lookup', 'item', '-K', 'new-event-kind', '--kind', 'new-event-kind'],
      ['future', 'lookup', 'item', '-K', 'new-event-kind', '--event-kind', 'new-event-kind'],
      ['future', 'lookup', 'item', '-K', 'new-event-kind', '-v=true'],
      ['future', 'lookup', 'item', '-K'],
    ]) expect(() => match(argv, data)).toThrow('unsupported_operation');
  });
  it('rejects flag aliases with invalid syntax, undeclared targets or canonical flag conflicts before compilation', () => {
    for (const flagAliases of [{ x: '--kind' }, { '-K': '--missing' }, { '--kind': '--limit' }, { '--BAD': '--kind' }]) {
      expect(() => compileBytedcliBusinessCatalog([declaration({ flagAliases })])).toThrow('invalid_business_flag_alias');
    }
    let called = false;
    const flagAliases = { get '-K'() { called = true; return '--kind'; } };
    expect(() => compileBytedcliBusinessCatalog([declaration({ flagAliases })])).toThrow('invalid_business_flag_alias');
    expect(called).toBe(false);
  });
  it.each([false, true])('parses a shared flag with each command own boolean or value arity (reversed=%s)', reversed => {
    const value = declaration({ id: 'future.value', path: ['future', 'value'], aliases: [['future', 'text']],
      flags: { '--mode': { type: 'string', enum: ['compact'] } }, flagAliases: { '-m': '--mode' }, required: ['--mode'] });
    const boolean = declaration({ id: 'future.boolean', path: ['future', 'boolean'], aliases: [],
      flags: { '--mode': true }, flagAliases: { '-m': '--mode' }, required: ['--mode'] });
    const data = reversed ? [boolean, value] : [value, boolean];
    for (const argv of [
      ['future', 'value', 'item', '--mode', 'compact'], ['--mode=compact', 'future', 'text', 'item'],
      ['future', '--mode', 'compact', 'value', 'item'], ['future', '-m', 'compact', 'text', 'item'],
    ]) expect(match(argv, data)).toMatchObject({ entry: { id: 'future.value' },
      argv: ['--site', 'cn', 'future', 'value', 'item', '--mode', 'compact'] });
    for (const argv of [
      ['future', 'boolean', '--mode', 'item'], ['--mode', 'future', 'boolean', 'item'],
      ['future', '-m', 'boolean', 'item'], ['future', 'boolean', 'item', '-m'],
    ]) expect(match(argv, data)).toMatchObject({ entry: { id: 'future.boolean' },
      argv: ['--site', 'cn', 'future', 'boolean', 'item', '--mode'] });
    withBytedcliRegistrySync(registry(data), () => {
      expect(tokenizeBytedcliBusiness(['future', '--mode', 'compact', 'value', 'item']).values.get('--mode')).toBe('compact');
      expect(tokenizeBytedcliBusiness(['future', '-m', 'boolean', 'item']).values.get('--mode')).toBe('true');
    });
    for (const argv of [
      ['future', 'value', 'item', '--mode'], ['future', 'value', 'item', '--mode', 'other'],
      ['future', 'boolean', 'item', '--mode=true'], ['future', '-m=true', 'boolean', 'item'],
      ['future', 'boolean', 'item', '--mode', 'extra'],
    ]) expect(() => match(argv, data)).toThrow('unsupported_operation');
  });
  it('rejects multiple matched command IDs while allowing repeated paths for one declaration', () => {
    const one = declaration({ aliases: [['future', 'lookup']] });
    const argv = ['future', 'lookup', 'item', '--kind', 'new-event-kind'];
    expect(match(argv, [one])?.entry.id).toBe(one.id);
    expect(() => match(argv, [one, { ...one, id: 'other.lookup' }])).toThrow('ambiguous_command_declaration');
  });
  it('uses the current snapshot for compatibility matching, tokenization and help', () => {
    const configured = registry([declaration()]);
    withBytedcliRegistrySync(configured, () => {
      expect(matchBytedcliBusinessCommand(['future', 'lookup', 'item', '--kind', 'new-event-kind'])?.entry.id).toBe('custom.future.lookup');
      expect(matchBytedcliBusinessCommand(['slardar', 'web', 'chat', 'check-auth'])).toBeUndefined();
      expect(matchBytedcliBusinessHelp(['future', '--help'])).toEqual(['future']);
      expect(matchBytedcliBusinessHelp(['slardar', '--help'])).toBeUndefined();
      expect(tokenizeBytedcliBusiness(['future', 'lookup', 'item', '--verbose']).values.get('--verbose')).toBe('true');
    });
    expect(matchBytedcliBusinessCommand(['slardar', 'web', 'chat', 'check-auth'])?.entry.id).toBe('slardar.web.chat.check-auth');
  });
  it('normalizes exact JSON integer paths for an arbitrary new ID and field shape', () => {
    const integerPaths = [['records', '*', 'id']];
    const configured = declaration({ flags: { '--body': { type: 'string', contentSchema: { type: 'object', properties: {
      records: { type: 'array', minItems: 1, maxItems: 1, items: { type: 'object', properties: { id: { type: 'string', pattern: '^[1-9][0-9]*$',
        format: { kind: 'decimal', maximum: '9223372036854775807' } } }, required: ['id'], additionalProperties: false } },
    }, required: ['records'], additionalProperties: false } } }, required: ['--body'], positional: [], normalize: {
      values: { '--body': op('stringify', op('json', get('values', '--body'), { lossless: true, stringPaths: integerPaths, maxLength: 1000 })) },
      outputValues: { '--body': op('stringify', op('json', get('values', '--body')), { integerPaths }) },
    } });
    for (const raw of ['{"records":[{"id":"9007199254740993"}]}', '{"records":[{"id":9007199254740993}]}']) {
      const result = match(['future', 'lookup', '--body', raw], [configured])!;
      expect(result.argv.at(-1)).toBe('{"records":[{"id":9007199254740993}]}');
      expect(match(result.argv, [configured])?.argv).toEqual(result.argv);
    }
    for (const raw of ['{"records":[{"id":1e0}]}', '{"records":[{"id":"9223372036854775808"}]}']) expect(() => match(['future', 'lookup', '--body', raw], [configured])).toThrow();
  });
  it('keeps SQL normalization independent of the command ID', () => {
    const sql = BYTEDCLI_BUSINESS_COMMAND_SEED.find(row => row.id === 'rds.db.query')!;
    const changed = { ...sql, id: 'custom.database.select', path: ['database', 'select'], aliases: [], match: undefined };
    const query = String.raw`SELECT COUNT(*) FROM records WHERE payload LIKE '%\"id\"%'`;
    const result = match(['database', 'select', 'ecom_market_pick', query, '--region', 'cn'], [changed])!;
    expect(result.entry.id).toBe('custom.database.select');
    expect(result.argv).toContain(query.replaceAll('\\"', '"'));
    expect(() => match(['database', 'select', 'ecom_market_pick', 'SELECT app.COUNT()', '--region', 'cn'], [changed])).toThrow();
  });
  it('enforces configured constraints and rejects invalid normalizer declarations at compile time', () => {
    const configured = declaration({ validate: op('lte', op('number', get('values', '--limit')), 10) });
    expect(match(['future', 'lookup', 'item', '--kind', 'new-event-kind', '--limit', '10'], [configured])?.entry.id).toBe(configured.id);
    expect(() => match(['future', 'lookup', 'item', '--kind', 'new-event-kind', '--limit', '11'], [configured])).toThrow();
    expect(() => compileBytedcliBusinessCatalog([declaration({ validate: op('eval', 'code') })])).toThrow();
    expect(() => compileBytedcliBusinessCatalog([declaration({ normalize: { values: { '--undeclared': 'x' } } })])).toThrow();
    expect(() => compileBytedcliBusinessCatalog([declaration({ normalize: { execute: 'command' } })])).toThrow();
  });
  it('keeps raw JSON size limits before lossless normalization', () => {
    const data = BYTEDCLI_BUSINESS_COMMAND_SEED;
    const argv = ['api-test', 'rpc-call', 'ecom.market.udc_picko_service', 'GetPicko', '--idl-source', 'bam', '--idl-version', '1.0',
      '--idc', 'lf', '--env', 'prod', '--cluster', 'default', '--zone', 'CN', '--body', '{"pick_ids":["123"],"page_size":1,"page_num":1,"no_need_entity_num":true,"need_draft":false,"biz_code":1000}'];
    expect(match(argv, data)?.entry.id).toBe('api-test.rpc-call.picko-package-info');
    expect(() => match([...argv.slice(0, -1), ' '.repeat(65536) + argv.at(-1)!], data)).toThrow();
  });
});
