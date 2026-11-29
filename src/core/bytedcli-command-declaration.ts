import { bytedcliClassifyCommandPath, bytedcliContentOffset, type BytedcliFlagArity,
  bytedcliPolicyArray, parseBytedcliCommandPath,
  isBytedcliForbiddenParameterFlag, isBytedcliControlWord } from './bytedcli-command-path.js';

export interface BytedcliCommandParameter {
  readonly name: string;
  readonly type: 'string' | 'integer' | 'number' | 'boolean';
  readonly required?: boolean;
  readonly choices?: readonly string[];
  readonly min?: number;
  readonly max?: number;
}
export type BytedcliDeclaredEffect = 'unknown' | 'read' | 'write' | {
  readonly default: 'read' | 'write';
  readonly rules: readonly {readonly flag: string; readonly equals: string; readonly effect: 'read' | 'write'}[];
};
export interface BytedcliCustomCommandRule {
  readonly path: readonly string[];
  readonly rule: 'machine' | 'actor' | 'deny';
  readonly parameters?: {readonly flags: readonly BytedcliCommandParameter[]; readonly positionals: readonly BytedcliCommandParameter[]};
  readonly effect?: BytedcliDeclaredEffect;
}
function invalid(): never { throw new Error('invalid_command_declaration'); }
function record(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) invalid();
  for (const key of Reflect.ownKeys(raw)) {
    const desc = Object.getOwnPropertyDescriptor(raw, key)!;
    if (typeof key !== 'string' || !allowed.includes(key) || !desc.enumerable || !Object.hasOwn(desc, 'value')) invalid();
  }
  return raw as Record<string, unknown>;
}
const bounded = (raw: unknown): raw is string => typeof raw === 'string' && raw.length > 0 && raw.length <= 4096
  && raw.trim() === raw && !/[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(raw);
export function bytedcliParameterAccepts(spec: BytedcliCommandParameter, value: string): boolean {
  if (!bounded(value) || spec.choices && !spec.choices.includes(value)) return false;
  if (spec.type === 'boolean') return value === 'true' || value === 'false';
  if (spec.type === 'string') return true;
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return false;
  const number = Number(value);
  return Number.isFinite(number) && (spec.type !== 'integer' || /^-?(?:0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(number))
    && (spec.min === undefined || number >= spec.min) && (spec.max === undefined || number <= spec.max);
}
function parameter(raw: unknown, flag: boolean): BytedcliCommandParameter {
  const row = record(raw, ['name', 'type', 'required', 'choices', 'min', 'max']);
  if (typeof row.name !== 'string' || !(flag ? /^--[a-z][a-z0-9-]{0,63}$/ : /^[a-z][a-z0-9-]{0,63}$/).test(row.name)
    || flag && (isBytedcliForbiddenParameterFlag(row.name) || ['--site', '--json', '--no-auto-upgrade'].includes(row.name))
    || !['string', 'integer', 'number', ...(flag ? ['boolean'] : [])].includes(row.type as string)
    || Object.hasOwn(row, 'required') && typeof row.required !== 'boolean') invalid();
  if ((Object.hasOwn(row, 'min') || Object.hasOwn(row, 'max')) && !['integer','number'].includes(row.type as string)) invalid();
  for (const key of ['min','max']) if (Object.hasOwn(row,key) && (typeof row[key] !== 'number' || !Number.isFinite(row[key])
    || row.type === 'integer' && !Number.isSafeInteger(row[key]))) invalid();
  if (typeof row.min === 'number' && typeof row.max === 'number' && row.min > row.max) invalid();
  const spec = {...row} as unknown as BytedcliCommandParameter;
  if (Object.hasOwn(row, 'choices')) {
    const choices = bytedcliPolicyArray(row.choices, 64);
    // A choice is an argv VALUE, never a command word, but the closed fallback
    // parser still rejects control words as bare tokens. Refusing them at save
    // time prevents a declaration that can never execute (e.g. choices with
    // "login"); '+' prefixes share the same fallback rejection.
    if (!choices.length || new Set(choices).size !== choices.length || choices.some(value => !bounded(value)
      || isBytedcliControlWord(value) || value.startsWith('+')
      || !bytedcliParameterAccepts({...spec, choices: undefined}, value))) invalid();
    return Object.freeze({...spec, choices: Object.freeze([...choices]) as readonly string[]});
  }
  return Object.freeze(spec);
}
export function parseBytedcliCommandDeclaration(raw: unknown): BytedcliCustomCommandRule {
  const row = record(raw, ['path', 'rule', 'parameters', 'effect']);
  if (!['machine', 'actor', 'deny'].includes(row.rule as string)) invalid();
  const path = parseBytedcliCommandPath(row.path);
  let parameters: BytedcliCustomCommandRule['parameters'];
  if (Object.hasOwn(row, 'parameters')) {
    const rec = record(row.parameters, ['flags', 'positionals']);
    const flags = bytedcliPolicyArray(rec.flags, 64).map(raw => parameter(raw, true));
    const positionals = bytedcliPolicyArray(rec.positionals, 16).map(raw => parameter(raw, false));
    if (new Set([...flags,...positionals].map(p => p.name)).size !== flags.length + positionals.length
      || positionals.some((p,i) => p.required && positionals.slice(0,i).some(prior => !prior.required))) invalid();
    parameters = Object.freeze({flags:Object.freeze(flags), positionals:Object.freeze(positionals)});
  }
  let effect: BytedcliDeclaredEffect | undefined;
  if (Object.hasOwn(row,'effect')) {
    if (['unknown','read','write'].includes(row.effect as string)) effect = row.effect as BytedcliDeclaredEffect;
    else {
      const rec = record(row.effect, ['default','rules']);
      if (!parameters || !['read','write'].includes(rec.default as string)) invalid();
      const seen = new Set<string>();
      const rules = bytedcliPolicyArray(rec.rules, 32).map(raw => {
        const condition = record(raw, ['flag','equals','effect']);
        const spec = parameters!.flags.find(p => p.name === condition.flag), key = JSON.stringify([condition.flag,condition.equals]);
        if (!spec || typeof condition.equals !== 'string' || !bytedcliParameterAccepts(spec, condition.equals)
          || !['read','write'].includes(condition.effect as string) || seen.has(key)) invalid();
        seen.add(key);
        return Object.freeze({flag:spec.name, equals:condition.equals, effect:condition.effect as 'read'|'write'});
      });
      if (!rules.length) invalid();
      effect = Object.freeze({default:rec.default as 'read'|'write', rules:Object.freeze(rules)});
    }
    // A read declaration must never accept arbitrary, potentially mutating options/subcommands.
    if (effect !== 'unknown' && !parameters) invalid();
  }
  return Object.freeze({path, rule:row.rule as BytedcliCustomCommandRule['rule'],
    ...(parameters ? {parameters} : {}), ...(effect !== undefined ? {effect} : {})});
}
/** Flag arity declared by a closed schema, shared with the path tokenizer so
 * matching and argument parsing resolve interleaved options identically. */
function flagArity(command: BytedcliCustomCommandRule): BytedcliFlagArity {
  const valueFlags = new Set<string>(); const switchFlags = new Set<string>();
  for (const spec of command.parameters?.flags ?? []) {
    (spec.type === 'boolean' ? switchFlags : valueFlags).add(spec.name);
  }
  return { valueFlags, switchFlags };
}
/** Pooled arity across every command a caller may match against, so downstream
 * filters (broker/executor) resolve interleaved options with the same flag
 * knowledge the authority used instead of re-guessing with an empty schema. */
export function collectBytedcliFlagArity(commands: readonly BytedcliCustomCommandRule[]): BytedcliFlagArity {
  const valueFlags = new Set<string>(); const switchFlags = new Set<string>();
  for (const command of commands) for (const spec of command.parameters?.flags ?? []) {
    (spec.type === 'boolean' ? switchFlags : valueFlags).add(spec.name);
  }
  return { valueFlags, switchFlags };
}
function argumentsOf(command: BytedcliCustomCommandRule, argv: readonly string[]): Map<string,string> {
  const values = new Map<string,string>();
  if (!command.parameters) return values;
  // Arity-aware walk: positional words (command path + positional parameters)
  // are collected regardless of where options interleave, so a flag between
  // path words can no longer shift the fixed slice and misclassify the effect.
  const positionalWords: string[] = [];
  for (let i = bytedcliContentOffset(argv); i < argv.length; i++) {
    const token = argv[i]!;
    // A leading-dash numeric literal is a positional value, never a flag here.
    if (!token.startsWith('-') || /^-\d/.test(token)) { positionalWords.push(token); continue; }
    const equal = token.indexOf('='); const name = equal < 0 ? token : token.slice(0, equal);
    const spec = command.parameters.flags.find(p => p.name === name);
    if (!spec || values.has(name)) invalid();
    const value = equal >= 0 ? token.slice(equal + 1) : spec.type === 'boolean' ? 'true' : argv[++i];
    if (equal < 0 && value?.startsWith('-') && value !== '-' && !(['integer','number'].includes(spec.type) && /^-\d/.test(value))) invalid();
    if (value === undefined || !bytedcliParameterAccepts(spec, value)) invalid();
    values.set(name, value);
  }
  // The leading positional words are the command path; only the remainder are
  // declared positional parameters. The matcher already verified the prefix.
  if (positionalWords.length < command.path.length) invalid();
  const positionals = positionalWords.slice(command.path.length);
  if (positionals.length > command.parameters.positionals.length) invalid();
  for (const spec of command.parameters.flags) if (spec.required && !values.has(spec.name)) invalid();
  command.parameters.positionals.forEach((spec, i) => {
    const value = positionals[i];
    // Preserve the closed grammar: a leading-dash numeric literal is only a
    // positional value when that slot is numeric; elsewhere it must stay a flag.
    if (value !== undefined && /^-\d/.test(value) && !['integer','number'].includes(spec.type)) invalid();
    if (value === undefined ? spec.required : !bytedcliParameterAccepts(spec, value)) invalid();
    if (value !== undefined) values.set(spec.name, value);
  });
  return values;
}
/** Canonical lossless form of a decimal literal accepted by
 * bytedcliParameterAccepts (optional sign, no leading zeros, optional
 * fractional digits). Strips trailing fractional zeros and normalizes -0, so
 * equivalent spellings (3 / 3.0, 1.10 / 1.1) compare equal while distinct
 * literals that would collapse to one IEEE-754 double never do. Comparison is
 * string-only on purpose: Number() cannot distinguish 2^53+1 from 2^53, nor
 * high-precision decimals such as 1.00000000000000001 / ...02. */
function canonicalDecimal(literal: string): string {
  const negative = literal.startsWith('-');
  const unsigned = negative ? literal.slice(1) : literal;
  const dot = unsigned.indexOf('.');
  const intPart = dot < 0 ? unsigned : unsigned.slice(0, dot);
  const fracPart = (dot < 0 ? '' : unsigned.slice(dot + 1)).replace(/0+$/, '');
  const body = fracPart ? `${intPart}.${fracPart}` : intPart;
  return intPart === '0' && !fracPart ? '0' : negative ? `-${body}` : body;
}
/** Numeric condition match without any double-precision folding. Both operands
 * are already-validated decimal literals, so canonical string equality is exact
 * for arbitrary magnitude and precision. */
export function bytedcliNumericConditionMatches(spec: BytedcliCommandParameter, value: string, equals: string): boolean {
  if (spec.type !== 'integer' && spec.type !== 'number') return value === equals;
  return canonicalDecimal(value) === canonicalDecimal(equals);
}
/** All matching schemas constrain the invocation. Identity-only legacy rows are
 * neutral for classification; an explicit unknown/write declaration is a floor. */
export function evaluateBytedcliCommandDeclarations(argv: readonly string[], commands: readonly BytedcliCustomCommandRule[]): 'read'|'write'|'unknown' {
  const effects: ('read'|'write'|'unknown')[] = [];
  const arities=new Map<string,string>();
  for (const command of commands) {
    const arity = flagArity(command);
    const classification = bytedcliClassifyCommandPath(command.path, argv, arity);
    if (classification === 'none') continue;
    // A closed-schema command that still cannot resolve a token is an illegal
    // invocation, not a miss: fail closed rather than weakening the floor.
    if (classification === 'ambiguous') invalid();
    for(const spec of command.parameters?.flags??[]) {
      const arityName=spec.type==='boolean'?'switch':'value';
      if(arities.has(spec.name)&&arities.get(spec.name)!==arityName)invalid();
      arities.set(spec.name,arityName);
    }
    const values = argumentsOf(command,argv), effect = command.effect;
    if (effect === undefined) continue;
    if (typeof effect === 'string') effects.push(effect);
    else {
      const matches = effect.rules.filter(rule => {
        const spec=command.parameters!.flags.find(p=>p.name===rule.flag)!;
        const value=values.get(rule.flag)??(spec.type==='boolean'?'false':undefined);
        return value!==undefined && bytedcliNumericConditionMatches(spec,value,rule.equals);
      });
      effects.push(matches.length ? matches.some(rule => rule.effect === 'write') ? 'write' : 'read' : effect.default);
    }
  }
  return effects.includes('unknown') || !effects.length ? 'unknown' : effects.includes('write') ? 'write' : 'read';
}

/** Boolean declarations describe switch presence. Commander switches do not
 * consume a following boolean or accept =false; translate after staging bytes. */
export function normalizeBytedcliDeclaredBooleanFlags(argv: readonly string[], commands: readonly BytedcliCustomCommandRule[]): string[] {
  const switches=new Set();
  for (const c of commands) {
    const classification = bytedcliClassifyCommandPath(c.path, argv, flagArity(c));
    if (classification === 'ambiguous') invalid();
    if (classification !== 'match') continue;
    for (const p of c.parameters?.flags ?? []) if (p.type === 'boolean') switches.add(p.name);
  }
  return argv.flatMap(arg=>{
    const equal=arg.indexOf('='),name=equal<0?arg:arg.slice(0,equal);
    if(!switches.has(name)||equal<0)return [arg];
    return arg.slice(equal+1)==='true'?[name]:[];
  });
}

/** Display a range for conditional declarations instead of guessing without argv. */
export function bytedcliDeclaredEffectSummary(commands: readonly BytedcliCustomCommandRule[]): 'read'|'write'|'unknown'|'conditional' {
  const effects = commands.map(c=>c.effect).filter(e=>e !== undefined);
  if (!effects.length || effects.includes('unknown')) return 'unknown';
  if (effects.includes('write')) return 'write';
  return effects.some(e=>typeof e === 'object') ? 'conditional' : 'read';
}
