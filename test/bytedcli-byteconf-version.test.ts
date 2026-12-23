import { describe, expect, it } from 'vitest';
import { parseBytedcliCommandHelp } from '../src/core/bytedcli-command-discovery.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION } from '../src/core/bytedcli-operation-catalog.js';
import { BYTEDCLI_OPERATION_POLICY_SCHEMA, parseBytedcliOperationPolicy, resolveBytedcliOperationRule } from '../src/core/bytedcli-operation-policy-config.js';

const path = ['byteconf', 'conf', 'get'];
const row = { path, rule: 'machine', effect: 'read', parameters: { flags: [
  { name: '--id', type: 'string', required: true }, { name: '--version', type: 'string' },
], positionals: [] } };
const policy = (customCommands: unknown[]) => parseBytedcliOperationPolicy({ schema: BYTEDCLI_OPERATION_POLICY_SCHEMA,
  cliVersion: BYTEDCLI_AUDITED_RELEASE, catalogVersion: BYTEDCLI_OPERATION_CATALOG_VERSION, rules: {}, customCommands })!;
const option = (long: string, extra = {}) => ({ long, required: false, value_required: true, value_optional: false,
  variadic: false, ...extra });
const help = (options: unknown[], global_options: unknown[] = [], commandPath = path) => ({ status: 'success', data: { help: {
  path: `bytedcli ${commandPath.join(' ')}`, options, global_options, arguments: [], subcommands: [],
} } });

describe('ByteConf command-local version', () => {
  it.each([['--version', '7'], ['--version=7']])('preserves %j through preflight and applies only the registered machine read rule', (...version) => {
    const argv = ['--json', ...path, '--id', '123', ...version];
    const preflight = parseBytedcliOperation(argv);
    expect(preflight).toMatchObject({ effect: 'unknown', execution: 'isolated-native',
      argv: ['--json', '--site', 'cn', ...path, '--id', '123', ...version] });
    expect(resolveBytedcliOperationRule(preflight.id, undefined, undefined, preflight.argv).identity).toBe('actor');
    const bot = policy([row]);
    const declared = parseBytedcliOperation(argv, undefined, bot.customCommands);
    expect(declared.id).toBe(preflight.id);
    expect(declared.effect).toBe('read');
    expect(parseBytedcliOperation(declared.argv, undefined, bot.customCommands)).toEqual(declared);
    expect(resolveBytedcliOperationRule(declared.id, undefined, bot, declared.argv)).toMatchObject({ enabled: true, identity: 'machine' });
    const global = policy([{ path, rule: 'actor' }]);
    expect(resolveBytedcliOperationRule(declared.id, global, bot, declared.argv).identity).toBe('actor');
    expect(resolveBytedcliOperationRule(declared.id, policy([{ path, rule: 'deny' }]), bot, declared.argv).enabled).toBe(false);
  });

  it('imports the local value option while keeping the inherited root version excluded', () => {
    const rootVersion = option('--version', { value_required: false });
    const discovered = parseBytedcliCommandHelp(path, help([option('--id', { required: true }),
      option('--version', { default: '1' })], [rootVersion]), BYTEDCLI_AUDITED_RELEASE);
    expect(discovered.parameters.flags).toEqual([{ name: '--id', type: 'string', required: true }, { name: '--version', type: 'string' }]);
    expect(discovered.warnings).not.toContainEqual({ code: 'excluded_parameter', parameter: '--version' });
    expect(parseBytedcliCommandHelp(path, help([], [rootVersion]), BYTEDCLI_AUDITED_RELEASE).parameters.flags).toEqual([]);
    expect(parseBytedcliCommandHelp(path, help([rootVersion]), BYTEDCLI_AUDITED_RELEASE).parameters.flags).toEqual([]);
    const other = ['byteconf', 'conf', 'list'];
    expect(parseBytedcliCommandHelp(other, help([option('--version')], [], other), BYTEDCLI_AUDITED_RELEASE).parameters.flags).toEqual([]);
  });

  it('retains the no-version registration and leaves conf list on the actor default', () => {
    const bot = policy([row]);
    const get = parseBytedcliOperation([...path, '--id', '123'], undefined, bot.customCommands);
    expect(get.effect).toBe('read');
    expect(resolveBytedcliOperationRule(get.id, undefined, bot, get.argv).identity).toBe('machine');
    const list = parseBytedcliOperation(['byteconf', 'conf', 'list']);
    expect(resolveBytedcliOperationRule(list.id, undefined, bot, list.argv).identity).toBe('actor');
    const old = policy([{ ...row, parameters: { flags: [row.parameters.flags[0]], positionals: [] } }]);
    expect(() => parseBytedcliOperation([...path, '--id', '123', '--version', '7'], undefined, old.customCommands)).toThrow();
    expect(parseBytedcliOperation(['--version'])).toMatchObject({ id: 'help.version', effect: 'help', execution: 'host-api', argv: ['--version'] });
  });

  it.each([
    ['byteconf', 'conf'], ['byteconf', 'conf', 'list'], ['byteconf', 'conf', 'get', 'extra'], ['other-service', 'get'],
  ])('refuses a version declaration outside the exact path: %j', (...otherPath) => {
    expect(() => policy([{ ...row, path: otherPath }])).toThrow();
  });
  it('refuses to declare the local version as a boolean switch', () => {
    expect(() => policy([{ ...row, parameters: { flags: [{ name: '--version', type: 'boolean' }], positionals: [] } }])).toThrow();
  });

  it.each([
    [...path, '--id', '123', '--version'], [...path, '--version='], [...path, '--version', ''],
    [...path, '--version', ' 7'], [...path, '--version', '--help'], [...path, '--version=7', '--version', '8'],
    [...path, '--version', '--json', '7'], [...path, '--version', '--site', 'cn', '7'],
    [...path, '--version', '--no-auto-upgrade', '7'],
    ['--version', '7', ...path], ['byteconf', '--version', '7', 'conf', 'get'],
    ['byteconf', 'conf', '--version=7', 'get'], [...path, '--', '--version', '7'],
    ['byteconf', 'conf', 'list', '--version', '7'], ['other-service', '--name=byteconf', 'conf', 'get', '--version', '7'],
    [...path, '-V'], [...path, '--version', '7', '--as=app'], [...path, '--version', '7', '--profile', 'other'],
    [...path, '--version', '7', '--token=secret'], [...path, '--version', '7', '--vregion', 'other'],
  ])('rejects malformed, root-scoped or credential arguments before any declaration: %j', (...argv) => {
    expect(() => parseBytedcliOperation(argv)).toThrow();
  });
});
