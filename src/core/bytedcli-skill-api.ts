import { BYTEDCLI_EXEC_LIMITS, decodeBytedcliBase64, type BytedcliExecInputs } from '../cli/bytedcli-exec-protocol.js';
import apiSeed from './bytedcli-api-command-seed.json' with { type: 'json' };
import type { BytedcliConfiguredApiCommand, BytedcliConfiguredApiInvocation } from './bytedcli-config-types.js';
import { assertBytedcliConfigExpression, assertBytedcliConfigValueSchema, evaluateBytedcliConfigExpression, validateBytedcliConfigValue } from './bytedcli-config-expression.js';
import { currentBytedcliRegistry } from './bytedcli-registry-context.js';

export type SkillCredentialRealm = 'bytecloud' | 'gdpr';
export interface SkillApiDescriptor {
  readonly id: string; readonly effect: 'read' | 'write'; readonly realm: SkillCredentialRealm;
  readonly url: string; readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
  readonly headers: Readonly<Record<string, string>>; readonly body?: unknown;
  readonly responseMode?: 'json' | 'sse';
  readonly dutyPlan?: { readonly name: string; readonly format: 'results' | 'native' };
}
export class SkillApiValidationError extends Error {
  readonly code = 'unsupported_operation';
  constructor(readonly diagnostic?: { operationId: string; missingFlags: readonly string[]; invalidFlags: readonly string[];
    missingFields: readonly string[]; invalidFields: readonly string[] }) { super('Unsupported managed Skill operation'); }
}
export function rejectSkillApi(): never { throw new SkillApiValidationError(); }
export function closedRecord(value: unknown, keys: readonly string[], optional: readonly string[] = []): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) rejectSkillApi();
  const record = value as Record<string, any>;
  if (Object.keys(record).some(key => !keys.includes(key) && !optional.includes(key)) || keys.some(key => !Object.hasOwn(record, key))) rejectSkillApi();
  return record;
}
export function boundedText(value: unknown, max = 4096): value is string { return typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0'); }
export const positiveId = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,24}$/.test(value);
export const integer = (value: unknown, min: number, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;

/** Used only for initial materialization and compatibility without a host snapshot. */
export const BYTEDCLI_API_COMMAND_SEED = apiSeed as unknown as readonly BytedcliConfiguredApiCommand[];
export const SKILL_API_OPERATIONS = Object.freeze(BYTEDCLI_API_COMMAND_SEED.map(({ id, effect }) => ({ id, effect })));
const definitionsNow = (): readonly BytedcliConfiguredApiCommand[] => currentBytedcliRegistry()?.apis ?? BYTEDCLI_API_COMMAND_SEED;
const credentialHeader = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-jwt-token|x-action-user)$/i;
const commonToggles = new Set(['--json', '-j', '--no-auto-upgrade']);
const requestKeys = ['effect', 'realm', 'url', 'method', 'headers', 'body', 'dutyPlan', 'responseMode'];

function safeRequestUrl(value: unknown): value is string {
  if (!boundedText(value, 8192)) return false;
  try { const url = new URL(value); return ['https:', 'mcp:'].includes(url.protocol) && !!url.hostname && !url.username && !url.password; }
  catch { return false; }
}
function assertInvocation(value: BytedcliConfiguredApiInvocation): void {
  const invocation = closedRecord(value, ['path', 'flags', 'required', 'input', 'argv'], ['aliases', 'match', 'jsonSource', 'passthroughFlags']);
  const pathValid = (path: unknown): path is string[] => Array.isArray(path) && path.length > 0 && path.length <= 16
    && path.every(word => typeof word === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(word));
  if (!pathValid(invocation.path) || invocation.aliases !== undefined && (!Array.isArray(invocation.aliases) || !invocation.aliases.every(pathValid))) rejectSkillApi();
  if (!invocation.flags || typeof invocation.flags !== 'object' || Array.isArray(invocation.flags)) rejectSkillApi();
  for (const [flag, schema] of Object.entries(invocation.flags as BytedcliConfiguredApiInvocation['flags'])) {
    if (!/^--?[A-Za-z][A-Za-z0-9-]*$/.test(flag) || commonToggles.has(flag) || flag === '--site') rejectSkillApi();
    if (schema !== true) assertBytedcliConfigValueSchema(schema);
  }
  if (!Array.isArray(invocation.required) || !invocation.required.every((flag: unknown) => typeof flag === 'string' && Object.hasOwn(invocation.flags, flag))
    || new Set(invocation.required).size !== invocation.required.length) rejectSkillApi();
  if (invocation.jsonSource !== undefined) {
    const source = closedRecord(invocation.jsonSource, ['flag'], ['fileFlag']);
    if (typeof source.flag !== 'string' || !Object.hasOwn(invocation.flags, source.flag) || invocation.flags[source.flag] === true
      || source.fileFlag !== undefined && (typeof source.fileFlag !== 'string' || source.fileFlag === source.flag || !Object.hasOwn(invocation.flags, source.fileFlag) || invocation.flags[source.fileFlag] === true)) rejectSkillApi();
  }
  if (invocation.passthroughFlags !== undefined && (!Array.isArray(invocation.passthroughFlags)
    || !invocation.passthroughFlags.every((flag: unknown) => typeof flag === 'string' && /^--?[A-Za-z][A-Za-z0-9-]*$/.test(flag)))) rejectSkillApi();
  assertBytedcliConfigExpression(invocation.input); assertBytedcliConfigExpression(invocation.argv);
  if (invocation.match !== undefined) assertBytedcliConfigExpression(invocation.match);
}

/** Compile-time structural checks complement the input-dependent request checks. */
export function assertConfiguredSkillApiDefinitions(definitions: readonly BytedcliConfiguredApiCommand[]): void {
  if (!Array.isArray(definitions)) rejectSkillApi();
  const ids = new Set<string>();
  for (const value of definitions) {
    const definition = closedRecord(value, ['id', 'effect', 'realm', 'input', 'request', 'invocations'], ['validate']);
    if (typeof definition.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(definition.id) || ids.has(definition.id)
      || !['read', 'write'].includes(definition.effect) || !['bytecloud', 'gdpr'].includes(definition.realm)) rejectSkillApi();
    ids.add(definition.id); assertBytedcliConfigValueSchema(definition.input);
    if (definition.validate !== undefined) assertBytedcliConfigExpression(definition.validate);
    const request = closedRecord(definition.request, ['effect', 'realm', 'url', 'method', 'headers'], ['body', 'dutyPlan', 'responseMode']);
    if (typeof request.url === 'string' && !safeRequestUrl(request.url)) rejectSkillApi();
    if (request.effect !== definition.effect || request.realm !== definition.realm) rejectSkillApi();
    if (typeof request.method === 'string' && !['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(request.method)
      || typeof request.responseMode === 'string' && !['json', 'sse'].includes(request.responseMode)) rejectSkillApi();
    if (request.headers && typeof request.headers === 'object' && !Array.isArray(request.headers)
      && Object.entries(request.headers).some(([key, value]) => credentialHeader.test(key)
        || !key.startsWith('$') && !/^[A-Za-z0-9-]{1,128}$/.test(key)
        || typeof value === 'string' && (value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)))) rejectSkillApi();
    assertBytedcliConfigExpression(request);
    if (!Array.isArray(definition.invocations) || definition.invocations.length === 0) rejectSkillApi();
    definition.invocations.forEach(assertInvocation);
  }
}

function configuredInput(definition: BytedcliConfiguredApiCommand, value: unknown): void {
  if (!validateBytedcliConfigValue(definition.input, value)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && definition.input.type === 'object') {
      const input = value as Record<string, unknown>;
      const properties = definition.input.properties as Record<string, any> | undefined;
      const fields = Object.keys(properties ?? {}).filter(key => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key)).slice(0,64);
      const required = Array.isArray(definition.input.required) ? definition.input.required : [];
      const missingFields = fields.filter(key => required.includes(key) && !Object.hasOwn(input,key)).sort();
      const invalidFields = fields.filter(key => Object.hasOwn(input,key) && !validateBytedcliConfigValue(properties![key],input[key])).sort();
      throw new SkillApiValidationError({operationId:definition.id,missingFlags:[],invalidFlags:[],missingFields,invalidFields});
    }
    rejectSkillApi();
  }
  if (definition.validate !== undefined && evaluateBytedcliConfigExpression(definition.validate, { input: value }) !== true) rejectSkillApi();
}
export function describeConfiguredSkillApi(id: string, value: unknown, definitions: readonly BytedcliConfiguredApiCommand[]): SkillApiDescriptor {
  try {
    const definition = definitions.find(entry => entry.id === id); if (!definition) rejectSkillApi();
    configuredInput(definition, value);
    const request = closedRecord(evaluateBytedcliConfigExpression(definition.request, { input: value, definition }), ['effect', 'realm', 'url', 'method', 'headers'], requestKeys.filter(key => !['effect', 'realm', 'url', 'method', 'headers'].includes(key)));
    if (request.effect !== definition.effect || request.realm !== definition.realm || !safeRequestUrl(request.url)
      || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(request.method)) rejectSkillApi();
    if (!request.headers || typeof request.headers !== 'object' || Array.isArray(request.headers)
      || Object.entries(request.headers).some(([key, value]) => !/^[A-Za-z0-9-]{1,128}$/.test(key) || credentialHeader.test(key)
        || typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value))) rejectSkillApi();
    if (request.responseMode !== undefined && !['json', 'sse'].includes(request.responseMode)) rejectSkillApi();
    if (request.dutyPlan !== undefined) {
      const plan = closedRecord(request.dutyPlan, ['name', 'format']);
      if (!boundedText(plan.name, 128) || !['native', 'results'].includes(plan.format)) rejectSkillApi();
    }
    return { id, ...request } as SkillApiDescriptor;
  } catch (error) { if (error instanceof SkillApiValidationError) throw error; rejectSkillApi(); }
}
export function describeSkillApi(id: string, value: unknown): SkillApiDescriptor { return describeConfiguredSkillApi(id, value, definitionsNow()); }
export function validatePickoDistribution(value: unknown): unknown { describeSkillApi('es.search.picko-tag-distribution', value); return value; }

/** Sorted JSON preserves a stable, input-bound contract when it is reparsed. */
function canonicalJson(value: unknown): string {
  const sort = (entry: any): any => Array.isArray(entry) ? entry.map(sort) : entry && typeof entry === 'object'
    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, sort(entry[key])])) : entry;
  return JSON.stringify(sort(value));
}
type StagedRequest = { id: string; dataBase64: string };
export interface SkillApiMatch { descriptor: SkillApiDescriptor; argv: string[]; stagedRequest?: StagedRequest }

/** Applicability reads command words and selector flags without admitting input.
 * A selected declaration then owns every parse/validation error. */
function looseInvocation(argv: readonly string[], invocation: BytedcliConfiguredApiInvocation): { words: string[]; flags: Record<string, string | true> } {
  const words: string[] = []; const flags: Record<string, string | true> = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (commonToggles.has(arg) || arg === '--help' || arg === '-h') continue;
    if (!arg.startsWith('-')) words.push(arg);
    else if (invocation.flags[arg] === true) { if (!Object.hasOwn(flags, arg)) flags[arg] = true; }
    else { if (!Object.hasOwn(flags, arg)) flags[arg] = argv[i + 1] ?? ''; i++; }
  }
  return { words, flags };
}
function parseInvocation(argv: readonly string[], invocation: BytedcliConfiguredApiInvocation): { words: string[]; flags: Record<string, string | true> } {
  const words: string[] = []; const flags: Record<string, string | true> = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (commonToggles.has(arg)) continue;
    if (!arg.startsWith('-')) { words.push(arg); continue; }
    if (Object.hasOwn(flags, arg)) rejectSkillApi();
    if (arg === '--site') {
      if (argv[++i] !== 'cn') rejectSkillApi(); flags[arg] = 'cn'; continue;
    }
    if (!Object.hasOwn(invocation.flags, arg)) rejectSkillApi();
    const schema = invocation.flags[arg]!;
    if (schema === true) flags[arg] = true;
    else {
      const value = argv[++i]; if (!value || !validateBytedcliConfigValue(schema, value)) rejectSkillApi(); flags[arg] = value;
    }
  }
  delete flags['--site'];
  if (invocation.required.some(flag => !Object.hasOwn(flags, flag))) rejectSkillApi();
  return { words, flags };
}
function decodeInvocationInput(invocation: BytedcliConfiguredApiInvocation, flags: Record<string, string | true>, inputs: BytedcliExecInputs): { value?: unknown; stagedRequest?: StagedRequest } {
  const source = invocation.jsonSource;
  if (!source) { if (Object.keys(inputs).length) rejectSkillApi(); return {}; }
  const inline = flags[source.flag]; const file = source.fileFlag ? flags[source.fileFlag] : undefined;
  if (Number(inline !== undefined) + Number(file !== undefined) !== 1) rejectSkillApi();
  let raw: string; let stagedRequest: StagedRequest | undefined;
  if (file !== undefined) {
    if (typeof file !== 'string') rejectSkillApi();
    const dataBase64 = file === '-' ? inputs.stdinBase64 : inputs.files?.find(entry => entry.id === file)?.dataBase64;
    if (dataBase64 === undefined || inputs.files?.some(entry => entry.id !== file) || file !== '-' && inputs.stdinBase64 !== undefined) rejectSkillApi();
    raw = decodeBytedcliBase64(dataBase64, BYTEDCLI_EXEC_LIMITS.inputBytes).toString('utf8'); stagedRequest = { id: file, dataBase64 };
  } else {
    if (typeof inline !== 'string' || Object.keys(inputs).length) rejectSkillApi(); raw = inline;
  }
  return { value: JSON.parse(raw), ...(stagedRequest ? { stagedRequest } : {}) };
}

export function matchSkillApi(rawArgv: readonly string[], inputs: BytedcliExecInputs = {}, definitions: readonly BytedcliConfiguredApiCommand[] = definitionsNow()): SkillApiMatch | undefined {
  const argv = rawArgv.flatMap(arg => arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg]);
  // Evaluate every matching invocation/path pair. A shorter path or an alternate
  // signature that cannot fully parse is not a successful candidate, but it also
  // must not hide a later candidate that can parse. Only a unique complete match
  // is executable; zero or multiple complete matches remain fail-closed.
  const candidates=definitions.flatMap(definition=>definition.invocations.flatMap(invocation=>{
    const loose=looseInvocation(argv,invocation);
    const applicable=invocation.match===undefined||evaluateBytedcliConfigExpression(invocation.match,loose)===true;
    const paths=[invocation.path,...invocation.aliases??[]];
    // Repeating the same alias on ONE invocation is redundant, not an ambiguity
    // between independent candidates. Separate invocations stay distinct below.
    const uniquePaths=[...new Map(paths.map(path=>[path.join(' '),path])).values()];
    return uniquePaths.filter(path=>path.every((word,i)=>word===loose.words[i]))
      .map(path=>({definition,invocation,path,loose,applicable}));
  }));
  // Preserve the original cross-definition fail-closed boundary: overlapping
  // applicable IDs are ambiguous even if only one of them can fully parse.
  const applicableIds=new Set(candidates.filter(candidate=>candidate.applicable).map(candidate=>candidate.definition.id));
  if(applicableIds.size>1)rejectSkillApi();
  const matches: SkillApiMatch[] = [];
  const failures: SkillApiValidationError[] = [];
  for (const { definition, invocation, path, applicable } of candidates) {
    if (invocation.passthroughFlags?.some(flag => argv.includes(flag))) return undefined;
    if (!applicable) continue;
    try {
      const parsed = parseInvocation(argv, invocation);
      if (parsed.words.length !== path.length || !path.every((word, i) => parsed.words[i] === word)) continue;
      const decoded = decodeInvocationInput(invocation, parsed.flags, inputs);
      const value = evaluateBytedcliConfigExpression(invocation.input, { flags: parsed.flags, value: decoded.value });
      const descriptor = describeConfiguredSkillApi(definition.id, value, definitions);
      const canonical = evaluateBytedcliConfigExpression(invocation.argv, { input: value, flags: parsed.flags,
        canonicalJson: canonicalJson(value), stagedRequest: decoded.stagedRequest, definition });
      if (!Array.isArray(canonical) || !canonical.every(arg => typeof arg === 'string' && !arg.includes('\0'))) continue;
      matches.push({ descriptor, argv: canonical as string[], ...(decoded.stagedRequest ? { stagedRequest: decoded.stagedRequest } : {}) });
    } catch (error) {
      // A failed signature never hides another complete match. Hints contain
      // only declared field names, never caller values or undeclared keys.
      if (error instanceof SkillApiValidationError && error.diagnostic) failures.push(error);
    }
  }
  if (applicableIds.size === 0) return undefined;
  if (matches.length === 1) return matches[0];
  if (matches.length === 0 && failures.length) throw failures.sort((a,b) =>
    a.diagnostic!.missingFields.length+a.diagnostic!.invalidFields.length-b.diagnostic!.missingFields.length-b.diagnostic!.invalidFields.length)[0];
  return rejectSkillApi();
}
