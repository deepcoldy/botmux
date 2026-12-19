import { currentBytedcliRegistry, withBytedcliRegistrySync } from './bytedcli-registry-context.js';
import { matchSkillApi } from './bytedcli-skill-api.js';
import { matchGitPushOperation, GIT_PUSH_OPERATION_ID } from './git-push-operation.js';
import {
  BYTEDCLI_EXEC_LIMITS, decodeBytedcliBase64, parseBytedcliExecInputs, validateBytedcliArgv,
  type BytedcliExecInputs,
} from '../cli/bytedcli-exec-protocol.js';
import { matchBytedcliBusinessCommand, matchBytedcliBusinessHelp, BytedcliBusinessCommandValidationError,
  type BytedcliBusinessCommandDiagnostic } from './bytedcli-business-command-catalog.js';
import { assertBytedcliNoIdentityOverrides, bytedcliFallbackOperationId, parseBytedcliFallbackArgv } from './bytedcli-fallback-operation.js';
import { evaluateBytedcliCommandDeclarations, bytedcliCommandFlagArity, type BytedcliCustomCommandRule } from './bytedcli-command-declaration.js';
import {bytedcliCustomCommandMatches, bytedcliClassifyCommandPath, tokenizeBytedcliContent} from './bytedcli-custom-commands.js';

import {
  BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION, getBytedcliOperationGrammar, getBytedcliOperationCatalog,
  type BytedcliFlagValidator, type BytedcliGrammarFlag, type BytedcliGrammarEntry,
  type BytedcliOperationEffect, type BytedcliOperationRegion, type BytedcliOperationExecution,
} from './bytedcli-operation-catalog.js';
export {
  BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION, BYTEDCLI_OPERATION_CATALOG,
  isBytedcliWriteLike,
  type BytedcliOperationCatalogEntry, type BytedcliOperationEffect, type BytedcliOperationRegion,
} from './bytedcli-operation-catalog.js';

export interface BytedcliStagedInput {
  readonly id: string;
  readonly flag: '--body-file' | '--file' | '--attachment';
  readonly argvIndex: number;
  readonly dataBase64: string;
  readonly encoding: 'utf8' | 'binary';
}
export interface BytedcliOperation {
  readonly id: string;
  readonly effect: BytedcliOperationEffect;
  readonly execution: BytedcliOperationExecution;
  readonly requiredRuntime?: 'db-cli' | 'python3';
  readonly argv: readonly string[];
  readonly region: BytedcliOperationRegion;
  readonly resources: Readonly<Record<string, string>>;
  readonly stagedInputs: readonly BytedcliStagedInput[];
  readonly cliVersion: string;
  readonly catalogVersion: string;
  readonly timeoutMs: number;
  readonly outputLimitBytes: number;
  readonly inputLimitBytes: number;
  readonly outputPolicy: 'credential-redaction';
}
export class BytedcliOperationPolicyError extends Error {
  readonly code: 'unsupported_operation' | 'unsupported_cli_version';
  constructor(code: 'unsupported_operation' | 'unsupported_cli_version' = 'unsupported_operation',
    readonly diagnostic?: BytedcliBusinessCommandDiagnostic) {
    super(code === 'unsupported_cli_version' ? 'Unaudited bytedcli release' : 'Operation or argument combination is not audited');
    this.name = 'BytedcliOperationPolicyError'; this.code = code;
  }
}
function deny(): never { throw new BytedcliOperationPolicyError(); }
export function assertBytedcliAuditedRelease(release: string): void {
  if (release !== (currentBytedcliRegistry()?.cliVersion ?? BYTEDCLI_AUDITED_RELEASE)) throw new BytedcliOperationPolicyError('unsupported_cli_version');
}
/** Reclassify only fallback descriptors, preserving their canonical ID and bytes. */
export function applyBytedcliOperationDeclarations(operation: BytedcliOperation,
  declarations: readonly BytedcliCustomCommandRule[] = []): BytedcliOperation {
  if (!/^unknown\.[a-f0-9]{64}$/.test(operation.id)) return operation;
  try { return Object.freeze({...operation,effect:evaluateBytedcliCommandDeclarations(operation.argv,declarations)}); }
  catch { deny(); }
}

type Validator = (value: string) => boolean;
interface Flag extends BytedcliGrammarFlag { readonly valid: Validator }
interface Entry extends Omit<BytedcliGrammarEntry, 'flags'> { readonly flags: readonly Flag[] }
function compileValidator(spec: BytedcliFlagValidator): Validator {
  const bounded = (max: number): Validator => value => value.length > 0 && value.trim() === value && Buffer.byteLength(value) <= max;
  switch (spec.kind) {
    case 'bounded': return bounded(spec.maxBytes);
    case 'integer': return value => /^(?:0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value))
      && Number(value) >= spec.min && Number(value) <= spec.max;
    case 'choice': return value => spec.values.includes(value);
    case 'pattern': { const pattern = new RegExp(spec.source); return value => pattern.test(value); }
    case 'branch': { const withinLimit = bounded(spec.maxBytes);
      return value => withinLimit(value) && /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(value)
        && !value.includes('..') && !value.includes('//') && !value.endsWith('/') && !value.endsWith('.lock'); }
    case 'relative-resource': { const withinLimit = bounded(spec.maxBytes);
      return value => withinLimit(value) && !value.startsWith('/') && !value.split('/').includes('..'); }
    case 'all': { const validators = spec.validators.map(compileValidator); return value => validators.every(valid => valid(value)); }
    case 'any': { const validators = spec.validators.map(compileValidator); return value => validators.some(valid => valid(value)); }
    case 'split': { const valid = compileValidator(spec.validator); return value => value.split(spec.separator).every(valid); }
  }
}
const compileFlag = (flag: BytedcliGrammarFlag): Flag => ({ ...flag, valid: compileValidator(getBytedcliOperationGrammar().validators[flag.validator]!) });
const entries = (): readonly Entry[] => getBytedcliOperationGrammar().entries.map(entry => ({ ...entry, flags: entry.flags.map(compileFlag) }));
const common = () => getBytedcliOperationGrammar().commonFlags.map(compileFlag);
const positionalValidators = () => ({
  repo: compileValidator(getBytedcliOperationGrammar().validators[getBytedcliOperationGrammar().positionalValidators.repo]!),
  mr: compileValidator(getBytedcliOperationGrammar().validators[getBytedcliOperationGrammar().positionalValidators.mr]!),
});
const boolean: Validator = value => value === 'true' || value === 'false';

interface Parsed { words: string[]; values: Map<string, string[]>; flags: readonly Flag[] }
function parseTokens(argv: readonly string[], entry: Entry): Parsed {
  // A command-local --version takes precedence over the root version flag.
  const flags = [...entry.flags, ...common().filter(global => !entry.flags.some(local => local.name === global.name))];
  const values = new Map<string, string[]>(); const words: string[] = [];
  let separator = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (!separator && token === '--') { separator = true; continue; }
    if (separator || !token.startsWith('-')) { words.push(token); continue; }
    const equal = token.indexOf('='); const name = equal < 0 ? token : token.slice(0, equal);
    const spec = flags.find(f => f.name === name || f.aliases?.includes(name));
    if (!spec) deny();
    if (values.has(spec.name) && !spec.repeat) deny();
    let raw: string;
    if (spec.arity === 'flag') {
      if (equal >= 0) deny(); raw = 'true';
    } else if (equal >= 0) raw = token.slice(equal + 1);
    else if (spec.arity === 'optional-boolean') {
      const next = argv[index + 1];
      if (next !== undefined && boolean(next)) { raw = next; index++; } else raw = 'true';
    } else {
      const next = argv[++index];
      if (next === undefined || (next.startsWith('-') && !(spec.name === '--body-file' && next === '-'))) deny();
      raw = next;
    }
    const list = spec.repeat ? raw.split(',').map(part => part.trim()) : [raw];
    if (list.some(item => !spec.valid(item))) deny();
    values.set(spec.name, [...(values.get(spec.name) ?? []), ...list]);
  }
  return { words, values, flags };
}
function paths(entry: Pick<Entry,'path'|'aliases'>): readonly (readonly string[])[] {
  return [entry.path, ...entry.aliases];
}
// Root option arities from audited CLI 0.199.0 (including hidden options and
// Commander help/version aliases). This is recognition only, not permission
// to pass these flags: parseTokens above still enforces each closed grammar.
const nativeGlobalArities = new Map<string, 'flag' | 'value'>([
  ...['--debug', '-d', '--json', '-j', '--nomask', '--yes', '--color', '--no-color', '--tls1.2', '--http-debug',
    '--no-auto-upgrade', '--all-help', '--help', '-h', '--version', '-V'].map(name => [name, 'flag'] as const),
  ...['--jq', '--site', '--network-profile', '--auth-site', '--as', '--ai-auth-subject', '--ai-auth-app-key',
    '--bytecloud-user-jwt-file', '--profile', '--vregion', '--vdc', '--socks5-proxy', '--http-proxy', '--http-header',
    '--http-print', '--http-trace-file', '--http-body-limit', '--http-timeout-ms', '--http-retry-count',
    '--http-retry-base-delay-ms', '--http-retry-max-delay-ms'].map(name => [name, 'value'] as const),
]);
function hasRegisteredLegacyCommand(argv: readonly string[], candidates: readonly Pick<Entry,'path'|'aliases'|'flags'>[] = entries()): boolean {
  return candidates.some(entry => paths(entry).filter(path=>path.length>0).some(path => {
    const flags = [...entry.flags, ...common()]; // command-local arity wins
    const memo = new Map<string, boolean>();
    const visit = (index: number, matched: number, separator = false): boolean => {
      if (matched === path.length) return true;
      if (index >= argv.length) return false;
      const key = `${index}:${matched}:${separator}`;
      if (memo.has(key)) return memo.get(key)!;
      const token = argv[index]!; let found: boolean;
      if (!separator && token === '--') found = visit(index + 1, matched, true);
      else if (separator || !token.startsWith('-')) found = token === path[matched] && visit(index + 1, matched + 1, separator);
      else if (token.includes('=')) found = visit(index + 1, matched);
      else {
        const arity = flags.find(flag => flag.name === token || flag.aliases?.includes(token))?.arity ?? nativeGlobalArities.get(token);
        if (arity === 'value' || arity === 'optional-boolean' && boolean(argv[index + 1] ?? '')) found = visit(index + 2, matched);
        else if (arity) found = visit(index + 1, matched);
        // Unknown arity cannot hide a registered path by consuming one of
        // its words. Explore both interpretations; memoization bounds work.
        else found = visit(index + 1, matched) || !!argv[index + 1] && !argv[index + 1]!.startsWith('-') && visit(index + 2, matched);
      }
      memo.set(key, found); return found;
    };
    return visit(0, 0);
  }));
}
/** The only legacy --file grammar is the audited-native remote diff selector.
 * Recognize its path even when a host declaration adds flags that make the
 * worker's default parser fail, so the client never snapshots a local path. */
export function hasBytedcliRemoteFileSelector(argv: readonly string[]): boolean {
  try {
    const args = validateBytedcliArgv(argv);
    return hasRegisteredLegacyCommand(args, entries().filter(entry => entry.flags.some(flag => flag.name === '--file')));
  } catch { return false; }
}
function result(id: string, effect: BytedcliOperationEffect, argv: string[], resources: Record<string, string>,
  stagedInputs: BytedcliStagedInput[] = [], execution: BytedcliOperationExecution = effect === 'auth' || effect === 'help' ? 'host-api' : 'audited-native', requiredRuntime?: 'db-cli' | 'python3'): BytedcliOperation {
  const wireId=effect==='help'&&id.length>128?'help.'+bytedcliFallbackOperationId(argv).slice('unknown.'.length):id;
  return Object.freeze({ id:wireId, effect, execution, ...(requiredRuntime ? { requiredRuntime } : {}), argv: Object.freeze(argv), region: 'cn', resources: Object.freeze(resources),
    stagedInputs: Object.freeze(stagedInputs.map(input => Object.freeze(input))), cliVersion: currentBytedcliRegistry()?.cliVersion ?? BYTEDCLI_AUDITED_RELEASE,
    catalogVersion: currentBytedcliRegistry()?.catalogVersion ?? BYTEDCLI_OPERATION_CATALOG_VERSION, timeoutMs: BYTEDCLI_EXEC_LIMITS.defaultTimeoutMs,
    outputLimitBytes: BYTEDCLI_EXEC_LIMITS.outputBytes, inputLimitBytes: BYTEDCLI_EXEC_LIMITS.inputBytes,
    outputPolicy: 'credential-redaction' });
}
type NativeCatalogEntry = ReturnType<typeof getBytedcliOperationCatalog>[number];
const isNativeCatalogEntry = (entry: NativeCatalogEntry) => entry.execution === 'audited-native' || entry.execution === 'isolated-native';
const sameCommandPath = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((word, index) => word === b[index]);
function combinedDeclarationArity(commands: readonly BytedcliCustomCommandRule[]) {
  const valueFlags = new Set<string>(), switchFlags = new Set<string>();
  for (const command of commands) for (const spec of command.parameters?.flags ?? []) {
    (spec.type === 'boolean' ? switchFlags : valueFlags).add(spec.name);
  }
  return { valueFlags, switchFlags };
}
/** Replace alias words at their arity-aware token positions, preserving every
 * interleaved flag/value. The returned canonical form is stable on reparse. */
function canonicalizeDeclaredNativeAlias(canonical: string[], declarations: readonly BytedcliCustomCommandRule[]): string[] {
  for (const entry of getBytedcliOperationCatalog()) {
    if (!isNativeCatalogEntry(entry)) continue;
    const arity = combinedDeclarationArity(declarations.filter(row => sameCommandPath(row.path, entry.path)));
    for (const alias of [entry.path, ...entry.aliases]) {
      if (!alias.length) continue;
      const { words, wordIndices, ambiguousAtWordCount } = tokenizeBytedcliContent(canonical, arity);
      if (!alias.every((word, index) => words[index] === word)
        || ambiguousAtWordCount !== null && ambiguousAtWordCount < alias.length) continue;
      const indices = wordIndices.slice(0, alias.length), first = indices[0]!;
      return canonical.flatMap((token, index) => index === first ? [...entry.path] : indices.includes(index) ? [] : [token]);
    }
  }
  return canonical;
}
function matchingNativeCatalogEntries(canonical: readonly string[], declarations: readonly BytedcliCustomCommandRule[]) {
  const paths = declarations.filter(row => bytedcliCustomCommandMatches(row.path, canonical, bytedcliCommandFlagArity(row))).map(row => row.path);
  return getBytedcliOperationCatalog().filter(entry => isNativeCatalogEntry(entry) && paths.some(path => sameCommandPath(path, entry.path)));
}
/** A declaration may widen syntax, but it cannot manufacture read evidence.
 * Shared paths keep the any-write floor; generic execution mechanisms must
 * additionally pass the original route/command/SQL semantic proof per call. */
function assertDeclaredNativeReadAllowed(canonical: readonly string[], declarations: readonly BytedcliCustomCommandRule[]): void {
  const candidates = matchingNativeCatalogEntries(canonical, declarations);
  if (!candidates.length || candidates.some(entry => entry.effect === 'write')) deny();
  if (!candidates.some(entry => entry.readRequiresCatalogProof)) return;
  let proved: ReturnType<typeof matchBytedcliBusinessCommand>;
  try { proved = matchBytedcliBusinessCommand(canonical); } catch { deny(); }
  if (!proved || proved.entry.effect !== 'read' || !candidates.some(entry => entry.id === proved.entry.id)) deny();
}
function declaredNativeOperation(args: readonly string[], snapshots: BytedcliExecInputs,
  declarations: readonly BytedcliCustomCommandRule[], preflight = false): BytedcliOperation | undefined {
  const nativePath = (path: readonly string[]) => getBytedcliOperationCatalog().some(entry => isNativeCatalogEntry(entry) && sameCommandPath(entry.path, path));
  if (!preflight && !declarations.some(row => row.parameters && nativePath(row.path))) return undefined;
  let canonical: string[];
  try { canonical = parseBytedcliFallbackArgv(args); } catch { return undefined; }
  canonical = canonicalizeDeclaredNativeAlias(canonical, declarations);
  const configured = declarations.filter(row => row.parameters && nativePath(row.path)
    && bytedcliCustomCommandMatches(row.path, canonical, bytedcliCommandFlagArity(row)));
  const native = getBytedcliOperationCatalog().find(row => isNativeCatalogEntry(row)
    && [row.path, ...row.aliases].some(path => path.length && (configured.length
      ? configured.some(command => sameCommandPath(path, command.path))
      : preflight ? bytedcliClassifyCommandPath(path, canonical) !== 'none' : bytedcliCustomCommandMatches(path, canonical))));
  if (!configured.length && (!preflight || !native)) return undefined;
  const staged: BytedcliStagedInput[] = [];
  for (let index = 0; index < canonical.length; index++) {
    const flag = canonical[index]!;
    if (flag !== '--file' && flag !== '--body-file' && flag !== '--attachment') continue;
    // Audited-native --file is a remote diff selector, not a host file. Only
    // snapshot-taking native commands turn file flags into immutable inputs.
    if (flag === '--file' && native?.execution === 'audited-native') continue;
    const id = canonical[++index];
    const dataBase64 = id === '-' ? snapshots.stdinBase64 : snapshots.files?.find(file => file.id === id)?.dataBase64;
    if (!id || dataBase64 === undefined) deny();
    decodeBytedcliBase64(dataBase64, BYTEDCLI_EXEC_LIMITS.inputBytes);
    staged.push({id: id === '-' ? 'stdin' : id, flag, argvIndex:index, dataBase64, encoding:'binary'});
  }
  if (snapshots.stdinBase64 !== undefined && !canonical.includes('-') || snapshots.files?.some(file => !staged.some(input => input.id === file.id))) deny();
  let effect: 'unknown' | 'read' | 'write' = 'unknown';
  if (!preflight) {
    try { effect = evaluateBytedcliCommandDeclarations(canonical, declarations); } catch { deny(); }
    if (effect === 'read') assertDeclaredNativeReadAllowed(canonical, declarations);
  }
  return result(bytedcliFallbackOperationId(canonical), effect,
    canonical, {}, staged, 'isolated-native', native?.requiredRuntime);
}
/** A worker has no policy snapshot. Defer a configurable native grammar refusal
 * to the host; only a returned, independently validated declaration can pass. */
export function parseBytedcliOperationForRequest(argv: readonly string[], inputs?: BytedcliExecInputs): BytedcliOperation {
  try {
    const operation = parseBytedcliOperation(argv, inputs);
    if (operation.execution === 'audited-native' || operation.execution === 'isolated-native') {
      // The host has not selected a schema yet. Preserve supplied parameters,
      // rather than injecting defaults from a catalog it may replace.
      try {
        const deferred = declaredNativeOperation(validateBytedcliArgv(argv), inputs === undefined ? {} : parseBytedcliExecInputs(inputs), [], true);
        if (deferred) return deferred;
      } catch { /* A legacy remote file selector still needs its native parser. */ }
    }
    return operation;
  }
  catch (error) {
    if (!(error instanceof BytedcliOperationPolicyError)) throw error;
    const deferred = declaredNativeOperation(validateBytedcliArgv(argv), inputs === undefined ? {} : parseBytedcliExecInputs(inputs), [], true);
    if (!deferred) throw error;
    return deferred;
  }
}
function buildOperation(entry: Entry, parsed: Parsed, rest: string[], inputs: BytedcliExecInputs): BytedcliOperation {
  const values = parsed.values;
  if (rest.length > (entry.positional ? 1 : 0)) deny();
  if (rest.length) {
    const key = entry.positional === 'repo' ? '--repo' : '--mr';
    const valid = positionalValidators()[entry.positional!];
    if (!valid(rest[0]!) || values.has(key)) deny(); values.set(key, [rest[0]!]);
  }
  const first = (key: string) => values.get(key)?.[0];
  if (entry.repo && getBytedcliOperationGrammar().resourceSelectors.repo.filter(key => values.has(key)).length !== 1) deny();
  if (entry.selector && getBytedcliOperationGrammar().resourceSelectors.mr.filter(key => values.has(key)).length !== 1) deny();
  if (entry.required?.some(key => !values.has(key))) deny();
  if (entry.changes && !entry.changes.some(key => values.has(key))) deny();
  if (getBytedcliOperationGrammar().exclusiveFlags.some(flags => flags.filter(key => values.has(key)).length > 1)) deny();
  const resources: Record<string, string> = {};
  for (const { flag, name } of getBytedcliOperationGrammar().resources) {
    const selected = first(flag); if (selected !== undefined) resources[name] = selected;
  }
  // Fresh argv from validated fields only; no original token is passed through.
  const argv = [...(values.has('--json') ? ['--json'] : []), '--site', 'cn', ...entry.path];
  if (entry.selector && first('--mr')) argv.push(first('--mr')!);
  for (const spec of entry.flags) {
    if (spec.name === '--mr' && entry.selector) continue;
    for (const item of values.get(spec.name) ?? []) {
      if (spec.arity === 'flag') argv.push(spec.name);
      else if (spec.arity === 'optional-boolean' || (item.startsWith('-') && spec.name !== '--body-file')) argv.push(`${spec.name}=${item}`);
      else argv.push(spec.name, item);
    }
  }
  for (const item of entry.defaults ?? []) if (!values.has(item.flag)) argv.push(item.flag, item.value);
  const stagedInputs: BytedcliStagedInput[] = [];
  const fileId = first('--body-file');
  if (fileId !== undefined) {
    const dataBase64 = fileId === '-' ? inputs.stdinBase64 : inputs.files?.find(file => file.id === fileId)?.dataBase64;
    if (dataBase64 === undefined) deny();
    const bytes = decodeBytedcliBase64(dataBase64, BYTEDCLI_EXEC_LIMITS.inputBytes);
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { deny(); }
    if (bytes.includes(0)) deny();
    // Stdin is staged as an ordinary immutable file too; never feed a credential
    // file and description through the same stdin stream.
    stagedInputs.push({ id: fileId === '-' ? 'stdin' : fileId, flag: '--body-file',
      argvIndex: argv.indexOf('--body-file') + 1, dataBase64, encoding: 'utf8' });
  }
  if (inputs.stdinBase64 !== undefined && fileId !== '-') deny();
  if (inputs.files?.some(file => file.id !== fileId)) deny();
  return result(entry.id, entry.effect, argv, resources, stagedInputs);
}

/** Closed schema for the reviewed release. Snapshots are base64 wire bytes,
 * never host paths. Auth/help descriptors must use their host adapters rather
 * than generic business CLI execution. */
function parseBytedcliDefaultOperation(argv: readonly string[], inputs?: BytedcliExecInputs,
  declarations: readonly BytedcliCustomCommandRule[] = []): BytedcliOperation {
  const registry=currentBytedcliRegistry();
  return registry?withBytedcliRegistrySync(registry,()=>parseConfiguredBytedcliOperation(argv,inputs,declarations)):parseConfiguredBytedcliOperation(argv,inputs,declarations);
}
function parseConfiguredBytedcliOperation(argv: readonly string[], inputs?: BytedcliExecInputs,
  declarations: readonly BytedcliCustomCommandRule[] = []): BytedcliOperation {
  const args = validateBytedcliArgv(argv);
  const snapshots = inputs === undefined ? {} : parseBytedcliExecInputs(inputs);
  try {
    const registry=currentBytedcliRegistry();
    const adapters=(registry?.grammar as any)?.adapters as any[]|undefined;
    const adapter=adapters?.find(e=>[e.path,...e.aliases??[]].some((path:string[])=>path.every((word,i)=>args[i]===word)));
    const matchedPath=adapter&&[adapter.path,...adapter.aliases??[]].find((path:string[])=>path.every((word,i)=>args[i]===word));
    const gitArgs=adapter?['botmux-git','push',...args.slice(matchedPath.length)]:args;
    const git = matchGitPushOperation(gitArgs, snapshots);
    if (git && registry && !adapter)deny();
    if (git && adapter && git.argv.slice(2).some((flag,index)=>index%2===0&&!adapter.allowedFlags.includes(flag)))deny();
    const canonicalGit=git&&(adapter?[...adapter.path,...git.argv.slice(2)]:[...git.argv]);
    if (git) return Object.freeze({ ...result(adapter?.id??GIT_PUSH_OPERATION_ID, 'write', canonicalGit!,
      { repo: git.repo, branch: git.branch, commit: git.commit }, git.bundle ? [{ id: git.bundle.id,
        flag: '--body-file', argvIndex: canonicalGit!.indexOf('--body-file')+1, dataBase64: git.bundle.dataBase64, encoding: 'binary' }] : [], 'host-git'), timeoutMs: BYTEDCLI_EXEC_LIMITS.maxTimeoutMs });
  } catch { deny(); }
  if(currentBytedcliRegistry()&&args.includes('--help')) {
    const words=args.filter(a=>!['--help','--json','-j','--no-auto-upgrade'].includes(a));
    if(words.length&&words.every(a=>!a.startsWith('-'))&&getBytedcliOperationCatalog().some(e=>words.length<=e.path.length&&words.every((w,i)=>w===e.path[i]))) {
      if(Object.keys(snapshots).length)deny();return result('help.'+words.join('.'),'help',[...words,'--help'],{});
    }
  }
  const skillApi = matchSkillApi(args, snapshots);
  if (skillApi) {
    const staged: BytedcliStagedInput[] = skillApi.stagedRequest ? [{...skillApi.stagedRequest, id:skillApi.stagedRequest.id === '-' ? 'stdin' : skillApi.stagedRequest.id, flag:'--body-file', argvIndex:skillApi.argv.indexOf('--body-file')+1, encoding:'utf8'}] : [];
    return result(skillApi.descriptor.id, skillApi.descriptor.effect, skillApi.argv, {}, staged, 'host-api');
  }
  const configured = declaredNativeOperation(args, snapshots, declarations);
  if (configured) return configured;
  for (const entry of entries()) {
    let parsed: Parsed;
    try { parsed = parseTokens(args, entry); } catch (error) {
      if (error instanceof BytedcliOperationPolicyError) continue; throw error;
    }
    const matched = paths(entry).find(path => path.every((word, index) => parsed.words[index] === word));
    if (!matched) continue;
    if (parsed.values.has('--version') && !entry.flags.some(f => f.name === '--version')) deny();
    if (parsed.values.has('--help')) {
      if (Object.keys(snapshots).length || parsed.words.length !== matched.length) deny();
      return result(`help.${entry.id}`, 'help', [...entry.path, '--help'], {});
    }
    return buildOperation(entry, parsed, parsed.words.slice(matched.length), snapshots);
  }
  // A malformed registered legacy operation must never enter actor fallback.
  if (hasRegisteredLegacyCommand(args)) deny();
  let help: Parsed | undefined;
  try { help = parseTokens(args, { id: 'help', path: [], aliases: [], effect: 'help', flags: [] }); } catch { /* business path */ }
  if (!help || !getBytedcliOperationGrammar().helpGroups.some(({ path }) => path.length === help.words.length && path.every((word, index) => help.words[index] === word))) {
    try {
      // Built-in tokenizers know their own boolean flags. A validated manual
      // path has no catalog overlap and uses its declaration's arities instead.
      let declaredCanonical: string[] | undefined;
      try { const canonical = parseBytedcliFallbackArgv(args);
        const catalogMatch = hasRegisteredLegacyCommand(args,getBytedcliOperationCatalog().map(entry=>({...entry,flags:[]})));
        if (!catalogMatch) declaredCanonical = canonical;
      } catch { /* registered parsers still decide */ }
      const businessHelp = declaredCanonical ? undefined : matchBytedcliBusinessHelp(args);
      if (businessHelp) {
        if (Object.keys(snapshots).length) deny();
        return result(`help.${businessHelp.join('.')}`, 'help', [...businessHelp, '--help'], {});
      }
      const business = declaredCanonical ? undefined : matchBytedcliBusinessCommand(args);
      if (business) {
        assertBytedcliNoIdentityOverrides(args, business.entry.requiredRuntime === 'python3' ? ['--http-timeout-ms'] : []);
        const staged: BytedcliStagedInput[] = [];
        for (const flag of business.entry.inputFlags) {
          if (!business.argv.includes(flag)) continue;
          const argvIndex = business.argv.indexOf(flag) + 1; const id = business.argv[argvIndex]!;
          const dataBase64 = id === '-' ? snapshots.stdinBase64 : snapshots.files?.find(file => file.id === id)?.dataBase64;
          if (!argvIndex || dataBase64 === undefined) deny();
          decodeBytedcliBase64(dataBase64, BYTEDCLI_EXEC_LIMITS.inputBytes);
          staged.push({ id: id === '-' ? 'stdin' : id, flag: flag as '--file' | '--attachment', argvIndex, dataBase64, encoding: 'binary' });
        }
        if (snapshots.stdinBase64 !== undefined && !business.argv.includes('-') || snapshots.files?.some(file => !staged.some(input => input.id === file.id))) deny();
        const executionArgv = business.entry.execution === 'host-api'
          ? matchSkillApi(business.argv, snapshots)?.argv ?? deny() : business.argv;
        return result(business.entry.id, business.entry.effect, executionArgv, {}, staged, business.entry.execution, business.entry.requiredRuntime);
      }
      const canonical = declaredCanonical ?? parseBytedcliFallbackArgv(args);
      const staged: BytedcliStagedInput[] = [];
      for (let index = 0; index < canonical.length; index++) {
        const flag = canonical[index]!;
        // --attachment uses the same immutable snapshot staging as the other
        // file inputs; the executor derives its extension from this wire id.
        if (flag !== '--file' && flag !== '--body-file' && flag !== '--attachment') continue;
        const id = canonical[++index];
        const dataBase64 = id === '-' ? snapshots.stdinBase64 : snapshots.files?.find(file => file.id === id)?.dataBase64;
        if (!id || dataBase64 === undefined) deny();
        decodeBytedcliBase64(dataBase64, BYTEDCLI_EXEC_LIMITS.inputBytes);
        staged.push({ id: id === '-' ? 'stdin' : id, flag: flag as BytedcliStagedInput['flag'], argvIndex: index, dataBase64, encoding: 'binary' });
      }
      if (snapshots.stdinBase64 !== undefined && !canonical.includes('-') || snapshots.files?.some(file => !staged.some(input => input.id === file.id))) deny();
      return result(bytedcliFallbackOperationId(canonical), evaluateBytedcliCommandDeclarations(canonical,declarations), canonical, {}, staged, 'isolated-native');
    } catch (error) {
      if (error instanceof BytedcliBusinessCommandValidationError) {
        throw new BytedcliOperationPolicyError('unsupported_operation', error.diagnostic);
      }
      deny();
    }
  }
  const parsed = help;
  const group = getBytedcliOperationGrammar().helpGroups.find(({ path }) => path.length === parsed.words.length && path.every((word, index) => parsed.words[index] === word));
  if (!group || Object.keys(snapshots).length || [...parsed.values.keys()].some(key => !['--help', '--version', '--json', '--site', '--no-auto-upgrade'].includes(key))) deny();
  if (parsed.values.has('--version') && group.path.length > 0) deny();
  const canonicalGroup = group.canonicalPath;
  return result(parsed.values.has('--version') ? 'help.version' : `help.${canonicalGroup.join('.') || 'root'}`,
    'help', parsed.values.has('--version') ? ['--version'] : [...canonicalGroup, '--help'], {});
}
export function parseBytedcliOperation(argv: readonly string[], inputs?: BytedcliExecInputs,
  declarations: readonly BytedcliCustomCommandRule[] = []): BytedcliOperation {
  const operation = parseBytedcliDefaultOperation(argv, inputs, declarations);
  if (operation.execution === 'host-api' && (operation.effect === 'read' || operation.effect === 'write')
    && declarations.some(row => (row.parameters || row.effect !== undefined)
    && bytedcliCustomCommandMatches(row.path, operation.argv, bytedcliCommandFlagArity(row)))) {
    let effect: 'read' | 'write' | 'unknown';
    try { effect = evaluateBytedcliCommandDeclarations(operation.argv, declarations); } catch { deny(); }
    if (operation.effect === 'write' && effect === 'read') deny();
    return Object.freeze({...operation, effect});
  }
  if (/^unknown\./.test(operation.id)
    || operation.execution !== 'audited-native' && operation.execution !== 'isolated-native') return operation;
  const matching = declarations.filter(row => (row.parameters || row.effect !== undefined)
    && bytedcliCustomCommandMatches(row.path, operation.argv, bytedcliCommandFlagArity(row)));
  if (!matching.length) return operation;
  if (matching.some(row => row.parameters)) {
    // Native parsing normalizes short flags and aliases. It must never be a
    // fallback that escapes a configured schema when generic preflight refused.
    const configured = declaredNativeOperation(operation.argv, inputs === undefined ? {} : parseBytedcliExecInputs(inputs), declarations);
    if (!configured) deny();
    return configured;
  }
  // Effect-only declarations retain the default grammar and execution adapter.
  // An omitted effect is identity-only; explicit unknown is write-like.
  let effect: 'read' | 'write' | 'unknown';
  try { effect = evaluateBytedcliCommandDeclarations(operation.argv, declarations); } catch { deny(); }
  if (effect === 'read') assertDeclaredNativeReadAllowed(operation.argv, declarations);
  return Object.freeze({ ...operation, effect });
}
export function reparseBytedcliOperation(operation: BytedcliOperation, declarations: readonly BytedcliCustomCommandRule[]): BytedcliOperation {
  const stdin = operation.stagedInputs.find(input => operation.argv[input.argvIndex] === '-');
  const files = operation.stagedInputs.filter(input => operation.argv[input.argvIndex] !== '-')
    .map(input => ({id:input.id,dataBase64:input.dataBase64}));
  return parseBytedcliOperation(operation.argv, operation.stagedInputs.length ? {
    ...(stdin ? {stdinBase64:stdin.dataBase64} : {}), ...(files.length ? {files} : {}),
  } : undefined, declarations);
}
