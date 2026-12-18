/** Data-backed business signatures. Pure and browser-compatible; this module
 * performs no host I/O and executes no code supplied by the registry. */
import seed from './bytedcli-business-command-seed.json' with { type: 'json' };
import type { BytedcliConfiguredBusinessCommand, BytedcliConfigValueSchema } from './bytedcli-config-types.js';
import { assertBytedcliConfigExpression, assertBytedcliConfigValueSchema, evaluateBytedcliConfigExpression, validateBytedcliConfigValue } from './bytedcli-config-expression.js';
import { currentBytedcliRegistry } from './bytedcli-registry-context.js';

type Check = (value: string) => boolean;
type Fields = Readonly<Record<string, Check | true>>;
export interface BytedcliBusinessTokens { readonly words: readonly string[]; readonly values: ReadonlyMap<string, string> }
type Tokens = BytedcliBusinessTokens;
export interface BytedcliBusinessCommandDiagnostic {
  readonly operationId: string;
  readonly missingFlags: readonly string[];
  readonly invalidFlags: readonly string[];
}
export class BytedcliBusinessCommandValidationError extends Error {
  constructor(readonly diagnostic: BytedcliBusinessCommandDiagnostic) {
    super('unsupported_operation');
    this.name = 'BytedcliBusinessCommandValidationError';
  }
}
export interface BytedcliBusinessCommand {
  readonly id: string; readonly path: readonly string[]; readonly aliases: readonly (readonly string[])[];
  readonly effect: 'read' | 'write'; readonly execution: 'isolated-native' | 'host-api';
  readonly flags: Fields; readonly required: readonly string[]; readonly positional: readonly Check[];
  readonly flagAliases?: Readonly<Record<string, string>>;
  readonly matches?: (tokens: Tokens) => boolean; readonly validate?: (tokens: Tokens) => boolean;
  readonly condition: string; readonly inputFlags: readonly string[];
  readonly readRequiresCatalogProof?: boolean;
  readonly requiredRuntime?: 'db-cli' | 'python3';
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
export const BYTEDCLI_BUSINESS_COMMAND_SEED: readonly BytedcliConfiguredBusinessCommand[] = freeze(seed as unknown as BytedcliConfiguredBusinessCommand[]);
const context = (tokens: Tokens, positionals: readonly string[] = []): Record<string, unknown> => ({
  words: tokens.words, values: Object.fromEntries(tokens.values), positionals,
});
function condition(expression: unknown, tokens: Tokens, positionals: readonly string[] = []): boolean {
  try { return evaluateBytedcliConfigExpression(expression, context(tokens, positionals)) === true; }
  catch { return false; }
}
function assertDeclaration(declaration: BytedcliConfiguredBusinessCommand): void {
  if (declaration.flagAliases !== undefined) {
    const aliases = declaration.flagAliases;
    if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(aliases))) throw new Error('invalid_business_flag_alias');
    for (const alias of Reflect.ownKeys(aliases)) {
      const descriptor = Object.getOwnPropertyDescriptor(aliases, alias)!;
      if (typeof alias !== 'string' || !/^(?:--[a-z][a-z0-9.-]*|-[A-Za-z])$/.test(alias)
        || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string'
        || !Object.hasOwn(declaration.flags, descriptor.value)
        || Object.hasOwn(declaration.flags, alias) && alias !== descriptor.value) throw new Error('invalid_business_flag_alias');
    }
  }
  for (const schema of Object.values(declaration.flags)) if (schema !== true) assertBytedcliConfigValueSchema(schema);
  declaration.positional.forEach(assertBytedcliConfigValueSchema);
  if (declaration.match !== undefined) assertBytedcliConfigExpression(declaration.match);
  if (declaration.validate !== undefined) assertBytedcliConfigExpression(declaration.validate);
  if (declaration.normalize !== undefined) {
    if (Object.keys(declaration.normalize).some(key => !['values', 'positionals', 'outputValues'].includes(key))) throw new Error('invalid_business_normalizer');
    for (const key of ['values', 'outputValues']) {
      const fields = declaration.normalize[key];
      if (fields === undefined) continue;
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('invalid_business_normalizer');
      for (const [flag, expression] of Object.entries(fields)) {
        if (!Object.hasOwn(declaration.flags, flag) || declaration.flags[flag] === true) throw new Error('invalid_business_normalizer');
        assertBytedcliConfigExpression(expression);
      }
    }
    if (declaration.normalize.positionals !== undefined) assertBytedcliConfigExpression(declaration.normalize.positionals);
  }
}
/** Compatibility views compile closures from the same validated data used by
 * execution. Operation IDs never choose parsing or normalization behavior. */
export function compileBytedcliBusinessCatalog(data: readonly BytedcliConfiguredBusinessCommand[]): readonly BytedcliBusinessCommand[] {
  return freeze(data.map(declaration => {
    assertDeclaration(declaration);
    return {
      ...declaration,
      ...(declaration.effect === 'read' && declaration.readRequiresCatalogProof === true ? { readRequiresCatalogProof: true as const } : {}),
      flags: Object.fromEntries(Object.entries(declaration.flags).map(([flag, schema]) => [flag,
        schema === true ? true : (value: string) => validateBytedcliConfigValue(schema, value)])) as Fields,
      positional: declaration.positional.map(schema => (value: string) => validateBytedcliConfigValue(schema, value)),
      matches: declaration.match === undefined ? undefined : (tokens: Tokens) => condition(declaration.match, tokens),
      validate: declaration.validate === undefined ? undefined : (tokens: Tokens) => condition(declaration.validate, tokens),
    };
  }));
}
export const BYTEDCLI_BUSINESS_COMMAND_CATALOG = compileBytedcliBusinessCatalog(BYTEDCLI_BUSINESS_COMMAND_SEED);
const compiled = new WeakMap<readonly BytedcliConfiguredBusinessCommand[], readonly BytedcliBusinessCommand[]>();
compiled.set(BYTEDCLI_BUSINESS_COMMAND_SEED, BYTEDCLI_BUSINESS_COMMAND_CATALOG);
function catalog(data: readonly BytedcliConfiguredBusinessCommand[]): readonly BytedcliBusinessCommand[] {
  if (!Object.isFrozen(data) || !data.every(Object.isFrozen)) return compileBytedcliBusinessCatalog(data);
  let result = compiled.get(data); if (!result) { result = compileBytedcliBusinessCatalog(data); compiled.set(data, result); } return result;
}
const aliases: Readonly<Record<string, string>> = { '-j': '--json', '-r': '--region', '-d': '--dir', '-k': '--keyword', '-R': '--repo' };
interface ParsedTokens { readonly tokens: Tokens; readonly invalid: boolean }
/** Parse each signature with its own arity before choosing its command path.
 * Errors stay with that candidate so a boolean on another path cannot reject
 * a valid value flag, including when flags precede/interleave command words. */
function tokenize(argv: readonly string[], declaration?: BytedcliConfiguredBusinessCommand): ParsedTokens {
  const booleans = new Set(['--json', '--no-auto-upgrade', '--help']);
  const words: string[] = []; const values = new Map<string, string>();
  let invalid = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (!token.startsWith('-')) { words.push(token); continue; }
    const equal = token.indexOf('='); const rawName = equal < 0 ? token : token.slice(0, equal);
    const key = declaration?.flagAliases?.[rawName] ?? aliases[rawName] ?? rawName;
    if (!/^(?:--[a-z][a-z0-9.-]*|-[A-Za-z])$/.test(key) || values.has(key)) invalid = true;
    let value: string;
    const boolean = declaration && Object.hasOwn(declaration.flags, key) ? declaration.flags[key] === true : booleans.has(key);
    if (boolean) { if (equal >= 0) invalid = true; value = 'true'; }
    else if (equal >= 0) value = token.slice(equal + 1);
    else {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('-') && next !== '-') value = '';
      else { value = next; index++; }
    }
    if (!values.has(key)) values.set(key, value);
  }
  return { tokens: { words, values }, invalid };
}
function pathCandidates(argv: readonly string[], data: readonly BytedcliConfiguredBusinessCommand[]) {
  return data.flatMap((declaration, index) => {
    const parsed = tokenize(argv, declaration);
    return [declaration.path, ...declaration.aliases].filter(path => path.every((word, i) => parsed.tokens.words[i] === word))
      .map(path => ({ declaration, index, path, ...parsed }));
  });
}
function tokenizeConfigured(argv: readonly string[], data: readonly BytedcliConfiguredBusinessCommand[]): Tokens {
  const candidates = pathCandidates(argv, data);
  const selected = candidates.find(({ declaration, tokens }) => declaration.match === undefined || condition(declaration.match, tokens)) ?? candidates[0];
  const parsed = selected ?? tokenize(argv);
  if (parsed.invalid) throw new Error('unsupported_operation');
  return parsed.tokens;
}
export function tokenizeBytedcliBusiness(argv: readonly string[]): Tokens {
  return tokenizeConfigured(argv, currentBytedcliRegistry()?.business ?? BYTEDCLI_BUSINESS_COMMAND_SEED);
}
function normalizeFields(expression: unknown, tokens: Tokens, positionals: readonly string[]): ReadonlyMap<string, string> {
  if (expression === undefined) return tokens.values;
  const result = evaluateBytedcliConfigExpression(expression, context(tokens, positionals));
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('unsupported_operation');
  const values = new Map(tokens.values);
  for (const [key, value] of Object.entries(result)) {
    if (typeof value !== 'string' || !values.has(key)) throw new Error('unsupported_operation');
    values.set(key, value);
  }
  return values;
}
export function matchBytedcliConfiguredBusinessCommand(argv: readonly string[], data: readonly BytedcliConfiguredBusinessCommand[]): { readonly entry: BytedcliBusinessCommand; readonly argv: string[] } | undefined {
  const entries = catalog(data);
  const candidates = pathCandidates(argv, data);
  const matched=candidates.filter(({ declaration, tokens }) => declaration.match === undefined || condition(declaration.match,tokens));
  if(new Set(matched.map(item=>item.declaration.id)).size>1)throw new Error('ambiguous_command_declaration');
  // A same-declaration path/alias pair can both match by prefix. Prefer the
  // longest candidate so an exact longer alias is validated instead of the
  // shorter path capturing (and then rejecting) its remaining words.
  const selected = [...matched].sort((left, right) => right.path.length - left.path.length)[0];
  if (!selected) {
    if (candidates.some(candidate => candidate.invalid) || tokenize(argv).invalid) throw new Error('unsupported_operation');
    return undefined;
  }
  const { declaration, path } = selected;
  const entry = entries[selected.index]!;
  let tokens = selected.tokens;
  const fail = (): never => {
    const missingFlags = entry.required.filter(flag => !tokens.values.has(flag)).sort();
    const invalidFlags = Object.entries(entry.flags).filter(([flag, check]) =>
      tokens.values.has(flag) && check !== true && !check(tokens.values.get(flag) ?? '')).map(([flag]) => flag).sort();
    throw new BytedcliBusinessCommandValidationError({ operationId: entry.id, missingFlags, invalidFlags });
  };
  if (selected.invalid) fail();
  let positionals = tokens.words.slice(path.length);
  if ([...tokens.values.keys()].some(key => !Object.hasOwn(declaration.flags, key) && !['--json', '--site', '--no-auto-upgrade'].includes(key))
    || tokens.values.has('--site') && tokens.values.get('--site') !== 'cn') fail();
  try {
    tokens = { words: tokens.words, values: normalizeFields(declaration.normalize?.values, tokens, positionals) };
    if (declaration.normalize?.positionals !== undefined) {
      const result = evaluateBytedcliConfigExpression(declaration.normalize.positionals, context(tokens, positionals));
      if (!Array.isArray(result) || result.some(value => typeof value !== 'string')) fail();
      positionals = result as string[];
    }
    if (positionals.length !== declaration.positional.length || positionals.some((value, i) => !validateBytedcliConfigValue(declaration.positional[i]!, value))
      || declaration.required.some(flag => !tokens.values.has(flag))
      || declaration.validate !== undefined && !condition(declaration.validate, tokens, positionals)) fail();
    for (const [flag, schema] of Object.entries(declaration.flags)) {
      if (schema !== true && tokens.values.has(flag) && !validateBytedcliConfigValue(schema, tokens.values.get(flag))) fail();
    }
    const outputValues = normalizeFields(declaration.normalize?.outputValues, tokens, positionals);
    const result = [...(tokens.values.has('--json') ? ['--json'] : []), '--site', 'cn', ...declaration.path, ...positionals];
    for (const [flag, schema] of Object.entries(declaration.flags)) {
      if (!outputValues.has(flag)) continue;
      if (schema === true) result.push(flag);
      else {
        const value = outputValues.get(flag)!;
        result.push(value.startsWith('-') && value !== '-' ? `${flag}=${value}` : flag);
        if (!value.startsWith('-') || value === '-') result.push(value);
      }
    }
    return { entry, argv: result };
  } catch { return fail(); }
}
export function matchBytedcliBusinessCommand(argv: readonly string[]): { readonly entry: BytedcliBusinessCommand; readonly argv: string[] } | undefined {
  return matchBytedcliConfiguredBusinessCommand(argv, currentBytedcliRegistry()?.business ?? BYTEDCLI_BUSINESS_COMMAND_SEED);
}
export function matchBytedcliBusinessHelp(argv: readonly string[], data: readonly BytedcliConfiguredBusinessCommand[] = currentBytedcliRegistry()?.business ?? BYTEDCLI_BUSINESS_COMMAND_SEED): readonly string[] | undefined {
  const tokens = tokenizeConfigured(argv, data);
  if (!tokens.values.has('--help') || [...tokens.values.keys()].some(key => !['--help', '--site', '--json'].includes(key))
    || tokens.values.has('--site') && tokens.values.get('--site') !== 'cn') return undefined;
  return data.some(entry => tokens.words.length > 0 && tokens.words.length <= entry.path.length && tokens.words.every((word, i) => word === entry.path[i])) ? tokens.words : undefined;
}
/** Compatibility helper delegates to the seed's generic SQL value schema. */
export function isBytedcliReadOnlySql(sql: string): boolean {
  const schema = BYTEDCLI_BUSINESS_COMMAND_SEED.find(entry => entry.requiredRuntime === 'db-cli')?.positional[1];
  return !!schema && validateBytedcliConfigValue(schema as BytedcliConfigValueSchema, sql);
}
