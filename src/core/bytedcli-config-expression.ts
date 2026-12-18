import type { BytedcliConfigExpression, BytedcliConfigValueSchema } from './bytedcli-config-types.js';

/** Pure, credential-free JSON interpretation. Budgets apply to schemas, input,
 * templates, collection operations and generated output, including failed work. */
const MAX_DEPTH = 64;
const MAX_NODES = 1_000_000;
const MAX_STRING = 4_194_304;
const prohibitedKeys = new Set(['__proto__', 'prototype', 'constructor']);
type RecordValue = Record<string, unknown>;
type Path = readonly (string | number)[];
const record = (value: unknown): value is RecordValue => !!value && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
class Budget {
  private remaining = MAX_NODES;
  use(count = 1, depth = 0): void {
    if (depth > MAX_DEPTH || count < 0 || (this.remaining -= count) < 0) throw new Error('config_expression_budget');
  }
  string(value: string): string {
    if (value.length > MAX_STRING) throw new Error('config_expression_budget');
    this.use(Math.ceil(value.length / 64)); return value;
  }
}
function inspect(value: unknown, budget: Budget, depth = 0, seen = new Set<object>()): void {
  budget.use(1, depth);
  if (typeof value === 'string') { budget.string(value); return; }
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return;
  if (!Array.isArray(value) && !record(value) || seen.has(value as object)) throw new Error('config_expression_data');
  seen.add(value as object);
  for (const key of Reflect.ownKeys(value as object)) {
    if (Array.isArray(value) && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== 'string' || prohibitedKeys.has(key) || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('config_expression_data');
    inspect(descriptor.value, budget, depth + 1, seen);
  }
  seen.delete(value as object);
}
function getPath(value: unknown, path: readonly unknown[]): unknown {
  for (const key of path) {
    if (typeof key !== 'string' && typeof key !== 'number' || prohibitedKeys.has(String(key))
      || !value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as RecordValue)[key];
  }
  return value;
}
function equal(a: unknown, b: unknown, budget: Budget, depth = 0): boolean {
  budget.use(1, depth);
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, i) => equal(value, b[i], budget, depth + 1));
  if (record(a) && record(b)) return Object.keys(a).length === Object.keys(b).length
    && Object.keys(a).every(key => Object.hasOwn(b, key) && equal(a[key], b[key], budget, depth + 1));
  return false;
}
/** Reject constructs with unbounded backtracking. The supported regular
 * language includes bounded repetition, Unicode classes and ordinary groups. */
function regexp(pattern: unknown, flags: unknown = ''): RegExp {
  if (typeof pattern !== 'string' || pattern.length > 4096 || typeof flags !== 'string' || !/^[imu]*$/.test(flags)
    || /\\[1-9]|\(\?[=!<]/.test(pattern)) throw new Error('config_expression_regex');
  // Track nested groups rather than matching their source with another regex:
  // ((a+))+ must be rejected just like (a+)+. Fixed-width repeated groups,
  // such as base64 quartets, remain safe even with a large bounded count.
  const groups = [{ variable: false, alternative: false }];
  let atom: { variable: boolean; alternative: boolean } | undefined;
  for (let i = 0; i < pattern.length; i++) {
    const character = pattern[i]!;
    if (character === '\\') { i++; atom = undefined; continue; }
    if (character === '[') {
      while (++i < pattern.length) { if (pattern[i] === '\\') i++; else if (pattern[i] === ']') break; }
      atom = undefined; continue;
    }
    if (character === '(') {
      groups.push({ variable: false, alternative: false }); atom = undefined;
      if (pattern.slice(i + 1, i + 3) === '?:') i += 2;
      continue;
    }
    if (character === ')') {
      atom = groups.pop(); if (groups.length === 0 || !atom) throw new Error('config_expression_regex');
      groups[groups.length - 1]!.variable ||= atom.variable;
      groups[groups.length - 1]!.alternative ||= atom.alternative; continue;
    }
    if (character === '|') { groups[groups.length - 1]!.alternative = true; atom = undefined; continue; }
    let variable = false; let repeats = false;
    if (character === '*' || character === '+') { variable = true; repeats = true; }
    else if (character === '?') { variable = true; }
    else if (character === '{') {
      const quantifier = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
      if (quantifier) {
        const minimum = Number(quantifier[1]); const maximum = quantifier[2] === undefined ? minimum : quantifier[2] === '' ? Infinity : Number(quantifier[2]);
        variable = minimum !== maximum; repeats = maximum > 1; i += quantifier[0].length - 1;
      }
    } else { atom = undefined; continue; }
    if (repeats && atom && (atom.variable || atom.alternative)) throw new Error('config_expression_regex');
    groups[groups.length - 1]!.variable ||= variable; atom = undefined;
  }
  if (groups.length !== 1) throw new Error('config_expression_regex');
  return new RegExp(pattern, flags);
}
function paths(value: unknown): Path[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(path => Array.isArray(path) && path.every(key => typeof key === 'string' || typeof key === 'number'))) {
    throw new Error('config_expression_path');
  }
  return value as Path[];
}
function matchesPath(path: Path, templates: readonly Path[]): boolean {
  return templates.some(template => template.length === path.length && template.every((key, i) => key === '*' || String(key) === String(path[i])));
}
function parseJson(raw: unknown, options: unknown, budget: Budget): unknown {
  if (typeof raw !== 'string') throw new Error('config_expression_json');
  budget.string(raw);
  const opts = record(options) ? options : {};
  if (typeof opts.maxLength === 'number' && raw.length > opts.maxLength) throw new Error('config_expression_json');
  let source = raw;
  if (opts.lossless === true) {
    source = '';
    for (let i = 0; i < raw.length;) {
      budget.use();
      if (raw[i] === '"') {
        let end = i + 1;
        while (end < raw.length) { if (raw[end] === '\\') end += 2; else if (raw[end++] === '"') break; }
        source += raw.slice(i, end); i = end;
      } else if (raw[i] === '-' || /[0-9]/.test(raw[i]!)) {
        const token = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(raw.slice(i))?.[0];
        if (!token) throw new Error('config_expression_json');
        source += /[.eE]/.test(token) || /^-?[1-9]\d{15,}$/.test(token) ? JSON.stringify(token) : token;
        i += token.length;
      } else source += raw[i++];
    }
  }
  const parsed: unknown = JSON.parse(source); inspect(parsed, budget);
  const stringPaths = paths(opts.stringPaths);
  const convert = (value: unknown, path: (string | number)[], depth: number): unknown => {
    budget.use(1, depth);
    if (matchesPath(path, stringPaths) && typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
    if (Array.isArray(value)) return value.map((entry, i) => convert(entry, [...path, i], depth + 1));
    if (record(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, convert(entry, [...path, key], depth + 1)]));
    return value;
  };
  return stringPaths.length ? convert(parsed, [], 0) : parsed;
}
function stringifyJson(value: unknown, options: unknown, budget: Budget): string {
  const integerPaths = paths(record(options) ? options.integerPaths : undefined);
  const emit = (entry: unknown, path: (string | number)[], depth: number): string => {
    budget.use(1, depth);
    if (matchesPath(path, integerPaths)) {
      if (typeof entry !== 'string' || !/^-?(?:0|[1-9]\d*)$/.test(entry)) throw new Error('config_expression_integer');
      return entry;
    }
    if (Array.isArray(entry)) return '[' + entry.map((item, i) => emit(item, [...path, i], depth + 1)).join(',') + ']';
    if (record(entry)) return '{' + Object.entries(entry).filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${JSON.stringify(key)}:${emit(item, [...path, key], depth + 1)}`).join(',') + '}';
    const serialized = JSON.stringify(entry);
    if (serialized === undefined) throw new Error('config_expression_json');
    return serialized;
  };
  return budget.string(emit(value, [], 0));
}
/** SQL lexical normalization is a generic format; the asset supplies statement,
 * forbidden tokens, function allowlist and quoting/escape rules. */
function sqlNormalize(raw: string, options: RecordValue): string | undefined {
  const quotes = typeof options.quotes === 'string' ? options.quotes : "'\"";
  const escapeQuote = typeof options.escapeQuote === 'string' ? options.escapeQuote : "'";
  const escapeChar = typeof options.escapeChar === 'string' ? options.escapeChar : '"';
  let quote = ''; let result = '';
  for (let i = 0; i < raw.length; i++) {
    const character = raw[i]!;
    if (character === '\\') {
      if (quote !== escapeQuote || raw[i + 1] !== escapeChar) return undefined;
      result += escapeChar; i++; continue;
    }
    result += character;
    if (quote) {
      if (character === quote) { if (raw[i + 1] === quote) { result += quote; i++; } else quote = ''; }
    } else if (quotes.includes(character)) quote = character;
  }
  return quote ? undefined : result;
}
function validFormat(format: unknown, value: string, budget: Budget): boolean {
  const opts = typeof format === 'string' ? { kind: format } : record(format) ? format : {};
  switch (opts.kind) {
    case 'date-time': return Number.isFinite(Date.parse(value));
    case 'decimal': {
      if (!/^-?(?:0|[1-9]\d*)$/.test(value) || value.length > 4096) return false;
      const integer = BigInt(value);
      return (opts.minimum === undefined || integer >= BigInt(String(opts.minimum)))
        && (opts.maximum === undefined || integer <= BigInt(String(opts.maximum)));
    }
    case 'url': {
      let url: URL; try { url = new URL(value); } catch { return false; }
      if (opts.origin !== undefined && url.origin !== opts.origin || opts.credentials === false && (url.username || url.password)
        || opts.search === false && url.search || opts.hash === false && url.hash
        || opts.pathname !== undefined && url.pathname !== opts.pathname
        || opts.pathPattern !== undefined && !regexp(opts.pathPattern).test(url.pathname)) return false;
      if (record(opts.query)) {
        const keys = Object.keys(opts.query);
        if ([...url.searchParams.keys()].length !== keys.length) return false;
        for (const key of keys) {
          const values = url.searchParams.getAll(key);
          if (values.length !== 1 || !validate(opts.query[key], values[0], budget, 1)) return false;
        }
      }
      return true;
    }
    case 'sql': {
      const normalized = sqlNormalize(value, opts); if (normalized === undefined || /[`\\]/.test(normalized)) return false;
      let code = ''; let quote = '';
      for (let i = 0; i < normalized.length; i++) {
        const character = normalized[i]!;
        if (quote) {
          if (character === quote) { if (normalized[i + 1] === quote) i++; else { quote = ''; code += ' '; } }
        } else if (character === "'" || character === '"') { quote = character; code += '__LITERAL__'; }
        else code += character;
      }
      if (quote || /[^\x20-\x7e\t\r\n]/.test(code) || opts.statement && !regexp(`^\\s*${String(opts.statement)}\\b`, 'i').test(code)
        || /--|\/\*|\*\/|#|@|:=|\\/.test(code)) return false;
      code = code.trim().replace(/;$/, '');
      if (code.includes(';')) return false;
      const forbidden = Array.isArray(opts.forbiddenTokens) ? opts.forbiddenTokens : [];
      if (forbidden.some(token => regexp(`\\b${String(token)}\\b`, 'i').test(code))) return false;
      if (/\.\s*[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(code)) return false;
      const functions = Array.isArray(opts.allowedFunctions) ? opts.allowedFunctions : [];
      for (const match of code.matchAll(/([A-Za-z0-9_$]+)\s*\(/g)) if (!functions.includes(match[1]!.toUpperCase())) return false;
      return true;
    }
    default: throw new Error('config_expression_format');
  }
}
function validate(schema: unknown, value: unknown, budget: Budget, depth: number): boolean {
  budget.use(1, depth);
  if (schema === true) return true;
  if (schema === false) return false;
  if (!record(schema)) return false;
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some(branch => validate(branch, value, budget, depth + 1))) return false;
  const types = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [] : [schema.type];
  if (types.length && !types.some(type => {
    switch (type) {
      case 'null': return value === null;
      case 'array': return Array.isArray(value);
      case 'object': return record(value);
      case 'integer': return typeof value === 'number' && Number.isInteger(value);
      case 'number': return typeof value === 'number' && Number.isFinite(value);
      case 'string': case 'boolean': return typeof value === type;
      default: throw new Error('config_expression_schema');
    }
  })) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some(entry => equal(entry, value, budget))) return false;
  if (Object.hasOwn(schema, 'const') && !equal(schema.const, value, budget)) return false;
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength || typeof schema.maxLength === 'number' && value.length > schema.maxLength
      || schema.pattern !== undefined && !regexp(schema.pattern, schema.patternFlags).test(value)) return false;
    if (schema.notPattern !== undefined && regexp(schema.notPattern, schema.patternFlags).test(value)) return false;
    if (schema.format !== undefined && !validFormat(schema.format, value, budget)) return false;
    if (schema.contentSchema !== undefined) {
      try { if (!validate(schema.contentSchema, parseJson(value, schema.contentOptions, budget), budget, depth + 1)) return false; }
      catch { return false; }
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum || typeof schema.maximum === 'number' && value > schema.maximum) return false;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems || typeof schema.maxItems === 'number' && value.length > schema.maxItems) return false;
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) for (let j = 0; j < i; j++) if (equal(value[i], value[j], budget)) return false;
    }
    if (schema.items !== undefined && !value.every(entry => validate(schema.items, entry, budget, depth + 1))) return false;
  }
  if (record(value)) {
    const properties = record(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required) && schema.required.some(key => typeof key !== 'string' || !Object.hasOwn(value, key))) return false;
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        // Optional undefined is the same omitted JSON field produced by
        // stringify; declared required and unknown fields remain strict.
        if (entry === undefined && !(Array.isArray(schema.required) && schema.required.includes(key))) continue;
        if (!validate(properties[key], entry, budget, depth + 1)) return false;
      }
      else if (schema.additionalProperties === false || record(schema.additionalProperties) && !validate(schema.additionalProperties, entry, budget, depth + 1)) return false;
    }
  }
  return true;
}
export function validateBytedcliConfigValue(schema: BytedcliConfigValueSchema, value: unknown): boolean {
  try { const budget = new Budget(); inspect(schema, budget); inspect(value, budget); return validate(schema, value, budget, 0); }
  catch { return false; }
}
const operators = new Set(['and', 'or', 'not', 'eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'number', 'string', 'length',
  'isArray', 'type', 'has', 'includes', 'regex', 'all', 'any', 'json', 'stringify', 'objectKeys', 'unique', 'date',
  'sub', 'add', 'mul', 'div', 'concat', 'encodeURIComponent', 'omit', 'if', 'coalesce', 'at']);
const unary = new Set(['not', 'number', 'length', 'isArray', 'type', 'objectKeys', 'unique', 'date', 'encodeURIComponent']);
const binary = new Set(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'has', 'includes', 'sub', 'div', 'omit', 'at']);
function assertExpression(value: unknown, budget: Budget, depth: number): void {
  budget.use(1, depth);
  if (Array.isArray(value)) { value.forEach(entry => assertExpression(entry, budget, depth + 1)); return; }
  if (!record(value)) return;
  if (Object.hasOwn(value, '$literal')) { if (Object.keys(value).length !== 1) throw new Error('config_expression_shape'); return; }
  if (Object.hasOwn(value, '$get')) {
    if (Object.keys(value).length !== 1 || !Array.isArray(value.$get) || value.$get.some(key => typeof key !== 'string' && typeof key !== 'number' || prohibitedKeys.has(String(key)))) throw new Error('config_expression_shape');
    return;
  }
  if (Object.hasOwn(value, '$op')) {
    if (Object.keys(value).some(key => !['$op', 'args'].includes(key)) || typeof value.$op !== 'string'
      || !operators.has(value.$op) || !Array.isArray(value.args)) throw new Error('config_expression_operator');
    if (unary.has(value.$op) && value.args.length !== 1 || binary.has(value.$op) && value.args.length !== 2
      || value.$op === 'if' && value.args.length !== 3
      || ['string', 'json', 'stringify', 'all', 'any'].includes(value.$op) && (value.args.length < 1 || value.args.length > 2)
      || value.$op === 'regex' && (value.args.length < 2 || value.args.length > 3)) throw new Error('config_expression_arity');
    if (value.$op === 'regex') {
      if (typeof value.args[1] !== 'string' || value.args[2] !== undefined && typeof value.args[2] !== 'string') throw new Error('config_expression_regex');
      regexp(value.args[1], value.args[2]);
    }
    value.args.forEach(entry => assertExpression(entry, budget, depth + 1)); return;
  }
  if (Object.keys(value).some(key => key.startsWith('$'))) throw new Error('config_expression_operator');
  Object.values(value).forEach(entry => assertExpression(entry, budget, depth + 1));
}
export function assertBytedcliConfigExpression(expression: BytedcliConfigExpression): void {
  const budget = new Budget(); inspect(expression, budget); assertExpression(expression, budget, 0);
}
function assertSchema(value: unknown, budget: Budget, depth: number): void {
  budget.use(1, depth);
  if (typeof value === 'boolean') return;
  if (!record(value)) throw new Error('config_expression_schema');
  const keys = new Set(['type', 'enum', 'const', 'pattern', 'notPattern', 'patternFlags', 'minLength', 'maxLength', 'minimum', 'maximum',
    'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems', 'uniqueItems', 'anyOf', 'contentSchema', 'contentOptions', 'format']);
  if (Object.keys(value).some(key => !keys.has(key))) throw new Error('config_expression_schema');
  if (value.type !== undefined && !(Array.isArray(value.type) ? value.type : [value.type]).every(type => ['null', 'array', 'object', 'integer', 'number', 'string', 'boolean'].includes(String(type)))) throw new Error('config_expression_schema');
  if (value.enum !== undefined && (!Array.isArray(value.enum) || !value.enum.length)
    || value.required !== undefined && (!Array.isArray(value.required) || value.required.some(key => typeof key !== 'string' || prohibitedKeys.has(key)))
    || value.uniqueItems !== undefined && typeof value.uniqueItems !== 'boolean') throw new Error('config_expression_schema');
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems']) if (value[key] !== undefined && (typeof value[key] !== 'number' || !Number.isSafeInteger(value[key]) || (value[key] as number) < 0)) throw new Error('config_expression_schema');
  for (const key of ['minimum', 'maximum']) if (value[key] !== undefined && (typeof value[key] !== 'number' || !Number.isFinite(value[key]))) throw new Error('config_expression_schema');
  for (const key of ['pattern', 'notPattern']) if (value[key] !== undefined) regexp(value[key], value.patternFlags);
  if (value.patternFlags !== undefined) regexp('', value.patternFlags);
  if (value.properties !== undefined) {
    if (!record(value.properties)) throw new Error('config_expression_schema');
    Object.values(value.properties).forEach(entry => assertSchema(entry, budget, depth + 1));
  }
  for (const key of ['additionalProperties', 'items', 'contentSchema']) if (value[key] !== undefined) assertSchema(value[key], budget, depth + 1);
  if (value.anyOf !== undefined) {
    if (!Array.isArray(value.anyOf) || !value.anyOf.length) throw new Error('config_expression_schema');
    value.anyOf.forEach(entry => assertSchema(entry, budget, depth + 1));
  }
  if (value.format !== undefined) {
    const format = typeof value.format === 'string' ? { kind: value.format } : value.format;
    if (!record(format) || !['date-time', 'decimal', 'url', 'sql'].includes(String(format.kind))) throw new Error('config_expression_format');
    const allowed = format.kind === 'decimal' ? ['kind', 'minimum', 'maximum'] : format.kind === 'url'
      ? ['kind', 'origin', 'credentials', 'search', 'hash', 'pathname', 'pathPattern', 'query'] : format.kind === 'sql'
        ? ['kind', 'statement', 'quotes', 'escapeQuote', 'escapeChar', 'forbiddenTokens', 'allowedFunctions'] : ['kind'];
    if (Object.keys(format).some(key => !allowed.includes(key))) throw new Error('config_expression_format');
    for (const key of ['origin', 'pathname', 'quotes', 'escapeQuote', 'escapeChar']) if (format[key] !== undefined && typeof format[key] !== 'string') throw new Error('config_expression_format');
    for (const key of ['credentials', 'search', 'hash']) if (format[key] !== undefined && typeof format[key] !== 'boolean') throw new Error('config_expression_format');
    if (format.pathPattern !== undefined) regexp(format.pathPattern);
    if (format.query !== undefined) {
      if (!record(format.query)) throw new Error('config_expression_format');
      Object.values(format.query).forEach(entry => assertSchema(entry, budget, depth + 1));
    }
    if (format.kind === 'decimal') for (const key of ['minimum', 'maximum']) if (format[key] !== undefined && !/^-?(?:0|[1-9]\d*)$/.test(String(format[key]))) throw new Error('config_expression_format');
    if (format.kind === 'sql') {
      if (typeof format.statement !== 'string' || !/^[A-Za-z]+$/.test(format.statement)) throw new Error('config_expression_format');
      for (const key of ['forbiddenTokens', 'allowedFunctions']) if (!Array.isArray(format[key]) || !(format[key] as unknown[]).every(token => typeof token === 'string' && /^[A-Z_]+$/.test(token))) throw new Error('config_expression_format');
    }
  }
  if (value.contentOptions !== undefined) {
    if (!record(value.contentOptions) || Object.keys(value.contentOptions).some(key => !['lossless', 'stringPaths', 'maxLength'].includes(key))
      || value.contentOptions.lossless !== undefined && typeof value.contentOptions.lossless !== 'boolean'
      || value.contentOptions.maxLength !== undefined && (typeof value.contentOptions.maxLength !== 'number' || !Number.isSafeInteger(value.contentOptions.maxLength) || value.contentOptions.maxLength < 0)) throw new Error('config_expression_schema');
    paths(value.contentOptions.stringPaths);
  }
}
export function assertBytedcliConfigValueSchema(schema: BytedcliConfigValueSchema): void {
  const budget = new Budget(); inspect(schema, budget); assertSchema(schema, budget, 0);
}
function evaluate(expression: unknown, context: RecordValue, budget: Budget, depth: number): unknown {
  budget.use(1, depth);
  if (expression === null || typeof expression !== 'object') return expression;
  if (Array.isArray(expression)) return expression.map(entry => evaluate(entry, context, budget, depth + 1));
  if (!record(expression)) throw new Error('config_expression_data');
  if (Object.hasOwn(expression, '$literal')) {
    if (Object.keys(expression).length !== 1) throw new Error('config_expression_shape');
    return expression.$literal;
  }
  if (Object.hasOwn(expression, '$get')) {
    if (Object.keys(expression).length !== 1 || !Array.isArray(expression.$get)) throw new Error('config_expression_shape');
    return getPath(context, expression.$get);
  }
  if (Object.hasOwn(expression, '$op')) {
    if (Object.keys(expression).some(key => !['$op', 'args'].includes(key)) || typeof expression.$op !== 'string' || !Array.isArray(expression.args)) throw new Error('config_expression_shape');
    const raw = expression.args;
    const arg = (index: number): unknown => evaluate(raw[index], context, budget, depth + 1);
    // Lazy boolean/branch operators let constraints handle optional values.
    if (expression.$op === 'and') return raw.every((_, i) => !!arg(i));
    if (expression.$op === 'or') return raw.some((_, i) => !!arg(i));
    if (expression.$op === 'if') return arg(0) ? arg(1) : arg(2);
    if (expression.$op === 'coalesce') { for (let i = 0; i < raw.length; i++) { const value = arg(i); if (value !== undefined && value !== null) return value; } return undefined; }
    if (expression.$op === 'all' || expression.$op === 'any') {
      const collection = arg(0); if (!Array.isArray(collection)) return false;
      const predicate = (item: unknown, index: number): boolean => {
        budget.use(); return raw.length === 1 ? !!item : !!evaluate(raw[1], { ...context, item, index }, budget, depth + 1);
      };
      return expression.$op === 'all' ? collection.every(predicate) : collection.some(predicate);
    }
    const args = raw.map((_, i) => arg(i));
    const a = args[0]; const b = args[1];
    const num = (value: unknown): number => { const result = Number(value); if (!Number.isFinite(result)) throw new Error('config_expression_number'); return result; };
    switch (expression.$op) {
      case 'not': return !a;
      case 'eq': return equal(a, b, budget);
      case 'ne': return !equal(a, b, budget);
      case 'lt': return num(a) < num(b);
      case 'lte': return num(a) <= num(b);
      case 'gt': return num(a) > num(b);
      case 'gte': return num(a) >= num(b);
      case 'number': return num(a);
      case 'string': {
        const value = String(a);
        if (record(b) && b.format === 'sql') { const result = sqlNormalize(value, b); if (result === undefined) throw new Error('config_expression_format'); return budget.string(result); }
        return budget.string(value);
      }
      case 'length': return typeof a === 'string' || Array.isArray(a) ? a.length : record(a) ? Object.keys(a).length : 0;
      case 'isArray': return Array.isArray(a);
      case 'type': return a === null ? 'null' : Array.isArray(a) ? 'array' : typeof a;
      case 'has': return !!a && typeof a === 'object' && (typeof b === 'string' || typeof b === 'number') && !prohibitedKeys.has(String(b)) && Object.hasOwn(a, b);
      case 'includes': return typeof a === 'string' && typeof b === 'string' ? a.includes(b) : Array.isArray(a) && a.some(value => equal(value, b, budget));
      case 'regex': return typeof a === 'string' && regexp(b, args[2]).test(a);
      case 'json': {
        try { return parseJson(a, b, budget); }
        catch (error) { if (record(b) && Object.hasOwn(b, 'onError')) return b.onError; throw error; }
      }
      case 'stringify': return stringifyJson(a, b, budget);
      case 'objectKeys': return record(a) ? Object.keys(a) : [];
      case 'unique': {
        if (!Array.isArray(a)) throw new Error('config_expression_array');
        const result: unknown[] = []; for (const item of a) if (!result.some(entry => equal(item, entry, budget))) result.push(item); return result;
      }
      case 'date': { const result = Date.parse(String(a)); if (!Number.isFinite(result)) throw new Error('config_expression_date'); return result; }
      case 'sub': return num(a) - num(b);
      case 'add': return args.reduce<number>((sum, value) => sum + num(value), 0);
      case 'mul': return args.reduce<number>((product, value) => product * num(value), 1);
      case 'div': if (num(b) === 0) throw new Error('config_expression_number'); return num(a) / num(b);
      case 'concat': return budget.string(args.map(value => String(value)).join(''));
      case 'encodeURIComponent': return budget.string(encodeURIComponent(String(a)));
      case 'omit': {
        if (!record(a) || !Array.isArray(b)) throw new Error('config_expression_object');
        return Object.fromEntries(Object.entries(a).filter(([key]) => !b.includes(key)));
      }
      case 'at': return Array.isArray(b) ? getPath(a, b) : getPath(a, [b]);
      default: throw new Error('config_expression_operator');
    }
  }
  if (Object.keys(expression).some(key => key.startsWith('$'))) throw new Error('config_expression_operator');
  return Object.fromEntries(Object.entries(expression).map(([key, entry]) => [key, evaluate(entry, context, budget, depth + 1)]));
}
export function evaluateBytedcliConfigExpression(expression: BytedcliConfigExpression, context: Record<string, unknown>): unknown {
  const budget = new Budget(); inspect(expression, budget); assertExpression(expression, budget, 0); inspect(context, budget);
  const result = evaluate(expression, context, budget, 0); inspect(result, budget); return result;
}
