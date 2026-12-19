import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseBytedcliCustomCommandPath } from './bytedcli-custom-commands.js';
import { isBytedcliForbiddenParameterFlag, isBytedcliCommandLocalValueFlag } from './bytedcli-command-path.js';
import { parseBytedcliCommandDeclaration, type BytedcliCommandParameter } from './bytedcli-command-declaration.js';
import { ensureBytedcliPrivateDirectory } from './bytedcli-broker-audit.js';
import { bytedcliMinimalEnv, runBoundedBytedcliChild, type BytedcliChildRunner, type BytedcliTrustedCli } from './bytedcli-broker-process.js';
import { BYTEDCLI_COMMAND_DISCOVERY_SCHEMA, type BytedcliCommandDiscovery, type BytedcliDiscoveryWarningCode } from './bytedcli-command-discovery-protocol.js';
import { selectBytedcliOfficialPackRuntime, type BytedcliTrustedOfficialPackRuntime } from './bytedcli-official-pack.js';

export class BytedcliCommandDiscoveryError extends Error {
  constructor(readonly code: 'invalid_help' | 'command_not_found' | 'command_group' | 'discovery_unavailable' | 'busy' | 'cancelled' | 'timeout' | 'output_limit') {
    super(code); this.name = 'BytedcliCommandDiscoveryError';
  }
}
function fail(code: ConstructorParameters<typeof BytedcliCommandDiscoveryError>[0]): never {throw new BytedcliCommandDiscoveryError(code);}
function object(raw: unknown): Record<string, any> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) fail('invalid_help');
  return raw as Record<string, any>;
}
function list(raw: unknown, limit = 256): readonly unknown[] {
  if (!Array.isArray(raw) || raw.length > limit) fail('invalid_help');
  return raw;
}

/** Native help may return an ancestor with exit 0 for a nonexistent command. */
export function parseBytedcliCommandHelp(rawPath: unknown, raw: unknown, cliVersion: string): BytedcliCommandDiscovery {
  const path = parseBytedcliCustomCommandPath(rawPath), envelope = object(raw);
  if (envelope.status !== 'success') fail('invalid_help');
  const help = object(object(envelope.data).help);
  if (help.path !== `bytedcli ${path.join(' ')}`) fail('command_not_found');
  if (list(help.subcommands).length) fail('command_group');
  const warnings: {code: BytedcliDiscoveryWarningCode; parameter?: string}[] = [];
  const warn = (code: BytedcliDiscoveryWarningCode, parameter?: string) => warnings.push({code, ...(parameter ? {parameter} : {})});
  const positionalNames = new Set<string>();
  const parameter = (raw: unknown, flag: boolean, index = 0, local = false): BytedcliCommandParameter | undefined => {
    const row = object(raw);
    let name = flag ? row.long : row.name;
    if (!flag && typeof name === 'string') {
      const normalized = name.replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/_/g, '-').toLowerCase();
      name = normalized;
      let suffix = index + 1;
      while (positionalNames.has(name)) name = `${normalized.slice(0, 58)}-${suffix++}`;
      positionalNames.add(name);
    }
    if (flag && (typeof name !== 'string' || isBytedcliForbiddenParameterFlag(name)
      && !(local && isBytedcliCommandLocalValueFlag(path, name) && row.value_required === true && row.value_optional === false)
      || ['--site', '--json', '--no-auto-upgrade'].includes(name))) {
      if (typeof name === 'string' && /^--[a-z][a-z0-9-]{0,63}$/.test(name)) warn('excluded_parameter', name);
      else warn('short_alias');
      return undefined;
    }
    if (typeof name !== 'string' || !(flag ? /^--[a-z][a-z0-9-]{0,63}$/ : /^[a-z][a-z0-9-]{0,63}$/).test(name)) fail('invalid_help');
    if (typeof row.required !== 'boolean' || typeof row.variadic !== 'boolean'
      || flag && (typeof row.value_required !== 'boolean' || typeof row.value_optional !== 'boolean')) fail('invalid_help');
    const schema = row.value_schema === undefined ? undefined : object(row.value_schema);
    let type: BytedcliCommandParameter['type'] = flag && !row.value_required && !row.value_optional ? 'boolean' : 'string';
    if (type !== 'boolean' && schema) {
      if (schema.type === 'number' || schema.type === 'integer') type = schema.integer === true || schema.type === 'integer' ? 'integer' : 'number';
      else if (schema.type !== 'string') warn('complex_schema', name);
      if (Object.keys(schema).some(key => !['type', 'integer', 'minimum', 'maximum'].includes(key))) warn('complex_schema', name);
    }
    if (row.short) warn('short_alias', name);
    if (row.value_optional) warn('optional_value', name);
    if (row.variadic || row.repeatable) warn('variadic', name);
    if (row.conflicts_with !== undefined && list(row.conflicts_with).length) warn('conflicts', name);
    if (row.implied !== undefined && Object.keys(object(row.implied)).length) warn('implied', name);
    if (row.limits !== undefined) warn('limits', name);
    if (row.default !== undefined) warn('default', name);
    return {name, type, ...(row.required ? {required: true} : {}),
      ...(row.choices !== undefined ? {choices: list(row.choices, 64) as readonly string[]} : {}),
      ...(['number', 'integer'].includes(type) && schema?.minimum !== undefined ? {min: schema.minimum} : {}),
      ...(['number', 'integer'].includes(type) && schema?.maximum !== undefined ? {max: schema.maximum} : {})};
  };
  const options = [...list(help.options)];
  const localOptionCount = options.length;
  const names = new Set(options.map(row => object(row).long));
  for (const inherited of list(help.global_options ?? [])) {
    const row = object(inherited);
    if (typeof row.long !== 'string' || names.has(row.long) || isBytedcliForbiddenParameterFlag(row.long)
      || ['--site', '--json', '--no-auto-upgrade'].includes(row.long)) continue;
    names.add(row.long); options.push(row);
  }
  const flags = options.map((row, index) => parameter(row, true, index, index < localOptionCount)).filter((row): row is BytedcliCommandParameter => !!row);
  const positionals = list(help.arguments, 16).map((row, index) => parameter(row, false, index)!);
  // Inherited business options are imported; identity/network options remain host-owned.
  if (help.requirements !== undefined && list(help.requirements).length) warn('requirements');
  let parameters: BytedcliCommandDiscovery['parameters'];
  try {parameters = parseBytedcliCommandDeclaration({path, rule: 'actor', parameters: {flags, positionals}}).parameters!;}
  catch {fail('invalid_help');}
  return {schema: BYTEDCLI_COMMAND_DISCOVERY_SCHEMA, cliVersion, path,
    description: typeof help.description === 'string' ? help.description.slice(0, 2000) : '', parameters,
    warnings: warnings.filter((row, index) => warnings.findIndex(other => other.code === row.code && other.parameter === row.parameter) === index)};
}

/** Empty HOME/cwd, frozen code, bounded pipes, and an unconditional --help. No business execution or credential lease. */
export async function discoverBytedcliCommand(rawPath: unknown, deps: {
  readonly privateRoot: string;
  readonly trustedCli: (signal: AbortSignal) => Promise<BytedcliTrustedCli>;
  readonly networkEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly officialPackRuntime?: BytedcliTrustedOfficialPackRuntime;
  readonly run?: BytedcliChildRunner;
}, signal: AbortSignal = new AbortController().signal): Promise<BytedcliCommandDiscovery> {
  const path = parseBytedcliCustomCommandPath(rawPath);
  if (signal.aborted) fail('cancelled');
  ensureBytedcliPrivateDirectory(deps.privateRoot);
  const root = mkdtempSync(join(deps.privateRoot, 'command-help-')), home = join(root, 'home'), cwd = join(root, 'cwd');
  try {
    mkdirSync(home, {mode: 0o700}); mkdirSync(cwd, {mode: 0o700});
    const cli = await deps.trustedCli(signal);
    const officialPackRuntime = selectBytedcliOfficialPackRuntime(['--site', 'cn', ...path], deps.officialPackRuntime);
    if (!cli.stillCurrent()) fail('discovery_unavailable');
    const result = await (deps.run ?? runBoundedBytedcliChild)({executable: cli.executable,
      argv: [...cli.prefixArgs ?? [], '--no-auto-upgrade', '--json', '--site', 'cn', ...path, '--help'],
      cwd, env: { ...bytedcliMinimalEnv(home, cwd, cli.path, deps.networkEnv),
        ...(officialPackRuntime ? { BYTECLOUD_OFFICIAL_PACK_PATH: officialPackRuntime.executable } : {}) }, signal, timeoutMs: 15_000, outputLimitBytes: 256 * 1024});
    if (signal.aborted) fail('cancelled');
    if (!cli.stillCurrent()) fail('discovery_unavailable');
    if (officialPackRuntime && !officialPackRuntime.stillCurrent()) fail('discovery_unavailable');
    if (result.exitCode !== 0) fail('invalid_help');
    let raw: unknown;
    try {raw = JSON.parse(result.stdout.toString('utf8'));} catch {fail('invalid_help');}
    return parseBytedcliCommandHelp(path, raw, cli.version);
  } catch (error) {
    if (error instanceof BytedcliCommandDiscoveryError) throw error;
    const code = (error as {code?: string})?.code;
    if (code === 'timeout' || code === 'output_limit' || code === 'cancelled') fail(code);
    fail('discovery_unavailable');
  } finally {rmSync(root, {recursive: true, force: true});}
}
