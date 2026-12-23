import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { evaluateBytedcliCommandDeclarations } from '../src/core/bytedcli-command-declaration.js';

const path = ['new-service', 'inspect'];
const option = (long: string, extra = {}) => ({long, flags: `${long} <value>`, required: false,
  value_required: true, value_optional: false, variadic: false, negate: false, conflicts_with: [], ...extra});
const help = (extra = {}) => ({status: 'success', data: {help: {name: 'inspect', path: 'bytedcli new-service inspect',
  description: 'Inspect a resource', options: [], arguments: [], subcommands: [], global_options: [], ...extra}}});
async function moduleUnderTest() {
  const mod = await import('../src/core/bytedcli-command-discovery.js').catch(() => null);
  expect(mod, 'native command discovery must be available').not.toBeNull();
  return mod!;
}
afterEach(() => vi.restoreAllMocks());

it('imports native flags, positional requirements, published choices and numeric bounds into executable validation', async () => {
  const {parseBytedcliCommandHelp} = await moduleUnderTest();
  const result = parseBytedcliCommandHelp(path, help({options: [
    option('--id', {required: true, value_schema: {type: 'number', integer: true, minimum: 1, maximum: 100}}),
    option('--mode', {choices: ['fast', 'safe']}),
    option('--check-only', {value_required: false}),
  ], arguments: [{name: 'resource', required: true, variadic: false}]}), '0.199.0');
  expect(result.path).toEqual(path);
  expect(result.parameters).toEqual({flags: [
    {name: '--id', type: 'integer', required: true, min: 1, max: 100},
    {name: '--mode', type: 'string', choices: ['fast', 'safe']},
    {name: '--check-only', type: 'boolean'},
  ], positionals: [{name: 'resource', type: 'string', required: true}]});
  const declaration = {path, rule: 'actor' as const, parameters: result.parameters};
  expect(() => evaluateBytedcliCommandDeclarations(['--site', 'cn', ...path, '--id', '3', 'item'], [declaration])).not.toThrow();
  expect(() => evaluateBytedcliCommandDeclarations(['--site', 'cn', ...path, '--id', '101', 'item'], [declaration])).toThrow();
  expect(() => evaluateBytedcliCommandDeclarations(['--site', 'cn', ...path, '--id', '3', '--mode', 'invalid', 'item'], [declaration])).toThrow();
});

it.each(['bytedcli', 'bytedcli new-service', 'bytedcli new-service inspect extra'])('rejects successful help for a different command (%s)', async wrongPath => {
  const {parseBytedcliCommandHelp} = await moduleUnderTest();
  expect(() => parseBytedcliCommandHelp(path, help({path: wrongPath}), '0.199.0')).toThrow('command_not_found');
});
it('rejects a group rather than treating its child commands as unrestricted parameters', async () => {
  const {parseBytedcliCommandHelp} = await moduleUnderTest();
  expect(() => parseBytedcliCommandHelp(path, help({subcommands: [{name: 'delete'}]}), '0.199.0')).toThrow('command_group');
});
it.each([null, {}, {status: 'error', data: {help: {path: 'bytedcli new-service inspect'}}}, help({options: {}})])('rejects missing or malformed native metadata', async raw => {
  const {parseBytedcliCommandHelp} = await moduleUnderTest();
  expect(() => parseBytedcliCommandHelp(path, raw, '0.199.0')).toThrow('invalid_help');
});
it('excludes host-controlled parameters and reports unsupported argument semantics without inventing constraints', async () => {
  const {parseBytedcliCommandHelp} = await moduleUnderTest();
  const result = parseBytedcliCommandHelp(path, help({options: [
    option('--mode', {short: '-m', choices: ['fast', 'safe'], conflicts_with: ['other']}),
    option('--optional', {value_required: false, value_optional: true}),
    option('--ids', {variadic: true}),
    option('--json-body', {value_schema: {type: 'object'}, limits: {maxLength: 100}}),
    option('--as'), option('--password'),
  ], global_options: [option('--site'), option('--json', {value_required: false})]}), '0.199.0');
  expect(result.parameters.flags.map(row => row.name)).toEqual(['--mode', '--optional', '--ids', '--json-body']);
  expect(result.warnings).toEqual(expect.arrayContaining([
    {code: 'short_alias', parameter: '--mode'}, {code: 'conflicts', parameter: '--mode'},
    {code: 'optional_value', parameter: '--optional'}, {code: 'variadic', parameter: '--ids'},
    {code: 'complex_schema', parameter: '--json-body'}, {code: 'limits', parameter: '--json-body'},
    {code: 'excluded_parameter', parameter: '--password'},
  ]));
  expect(result.parameters.flags.find(row => row.name === '--json-body')).toEqual({name: '--json-body', type: 'string'});
});
it('preserves required options even when a native default exists, and imports decimal bounds', async () => {
  const {parseBytedcliCommandHelp} = await moduleUnderTest();
  const result = parseBytedcliCommandHelp(path, help({options: [option('--ratio', {required: true, default: 0.75,
    value_schema: {type: 'number', minimum: 0.5, maximum: 1.5}})]}), '0.199.0');
  expect(result.parameters.flags).toEqual([{name: '--ratio', type: 'number', required: true, min: 0.5, max: 1.5}]);
  expect(result.warnings).toContainEqual({code: 'default', parameter: '--ratio'});
});
it('imports inherited business options without duplicating local flags or exposing credential overrides', async () => {
  const {parseBytedcliCommandHelp} = await moduleUnderTest();
  const result = parseBytedcliCommandHelp(path, help({options: [option('--repo', {required: true})],
    global_options: [option('--repo'), option('--psm'), option('--as'), option('--http-proxy')]}), '0.199.0');
  expect(result.parameters.flags).toEqual([{name: '--repo', type: 'string', required: true}, {name: '--psm', type: 'string'}]);
});
it('normalizes positional display labels and resolves collisions without changing order or required arguments', async () => {
  const {parseBytedcliCommandHelp} = await moduleUnderTest();
  const result = parseBytedcliCommandHelp(path, help({arguments:[
    {name:'instanceId', required:true, variadic:false}, {name:'id_or_name', required:false, variadic:false},
    {name:'idOrName', required:false, variadic:false},
  ]}), '0.199.0');
  expect(result.parameters.positionals).toEqual([{name:'instance-id', type:'string', required:true},
    {name:'id-or-name', type:'string'}, {name:'id-or-name-3', type:'string'}]);
});
it('rejects invalid command paths before invoking a trusted CLI', async () => {
  const {discoverBytedcliCommand} = await moduleUnderTest();
  let accessed = false;
  await expect(discoverBytedcliCommand(['new-service', '--help'], {trustedCli: async () => {accessed = true; throw Error('unused');}, privateRoot: '/unused'})).rejects.toThrow('invalid_custom_command');
  expect(accessed).toBe(false);
});
it('reads only help through the frozen native executable with an isolated HOME and no inherited credentials', async () => {
  const {discoverBytedcliCommand} = await moduleUnderTest();
  const root = mkdtempSync(join(tmpdir(), 'command-discovery-'));
  const cli = {executable: '/trusted/node', prefixArgs: ['/trusted/bytedcli.js'], path: '/usr/bin:/bin', version: '0.199.0', stillCurrent: () => true};
  try {
    const result = await discoverBytedcliCommand(path, {privateRoot: root, trustedCli: async () => cli,
      run: async invocation => {
        expect(invocation.executable).toBe('/trusted/node');
        expect(invocation.argv).toEqual(['/trusted/bytedcli.js', '--no-auto-upgrade', '--json', '--site', 'cn', ...path, '--help']);
        expect(invocation.env.HOME).not.toBe(process.env.HOME);
        expect(invocation.env.BYTEDCLI_NO_AUTO_UPGRADE).toBe('1');
        expect(invocation.env.BOTMUX_OWNER_OPEN_ID).toBeUndefined();
        expect(invocation.env.NODE_OPTIONS).toBeUndefined();
        return {stdout: Buffer.from(JSON.stringify(help())), stderr: Buffer.alloc(0), exitCode: 0};
      }});
    expect(result.path).toEqual(path);
    expect(readdirSync(root)).toEqual([]);
  } finally {rmSync(root, {recursive: true, force: true});}
});
it('rejects changed trusted code after a delayed help response and always cleans the temporary HOME', async () => {
  const {discoverBytedcliCommand} = await moduleUnderTest();
  const root = mkdtempSync(join(tmpdir(), 'command-discovery-'));
  let current = true;
  try {
    await expect(discoverBytedcliCommand(path, {privateRoot: root,
      trustedCli: async () => ({executable: '/trusted/node', path: '/usr/bin', version: '0.199.0', stillCurrent: () => current}),
      run: async () => {current = false; return {stdout: Buffer.from(JSON.stringify(help())), stderr: Buffer.alloc(0), exitCode: 0};},
    })).rejects.toThrow('discovery_unavailable');
    expect(readdirSync(root)).toEqual([]);
  } finally {rmSync(root, {recursive: true, force: true});}
});
