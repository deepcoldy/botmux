import { currentBytedcliRegistry } from './bytedcli-registry-context.js';
import {
  BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION, getBytedcliOperationCatalog,
} from './bytedcli-operation-catalog.js';
import { bytedcliClassifyCommandPath, bytedcliPolicyArray, parseBytedcliCustomCommandPath, bytedcliCustomCommandMatches } from './bytedcli-custom-commands.js';
import { parseBytedcliCommandDeclaration, bytedcliCommandFlagArity, bytedcliDeclaredEffectSummary, type BytedcliCustomCommandRule } from './bytedcli-command-declaration.js';
export type { BytedcliCustomCommandRule } from './bytedcli-command-declaration.js';

export const BYTEDCLI_OPERATION_POLICY_SCHEMA = 'botmux.bytedcli-operation-policy.v2' as const;
export type BytedcliOperationRule = 'machine' | 'actor' | 'deny';
export interface BytedcliOperationPolicy {
  readonly schema: typeof BYTEDCLI_OPERATION_POLICY_SCHEMA;
  readonly cliVersion: string;
  readonly catalogVersion: string;
  readonly rules: Readonly<Record<string, BytedcliOperationRule>>;
  readonly customCommands?: readonly BytedcliCustomCommandRule[];
}
export class BytedcliOperationPolicyConfigError extends Error {
  constructor() {
    super('Invalid bytedcli operation policy: use audited versions, business IDs and permitted rules');
    this.name = 'BytedcliOperationPolicyConfigError';
  }
}
/** Thrown when argv cannot be mapped to a custom command path safely, so the
 * authority layer fails closed instead of applying a default identity. */
export class BytedcliAmbiguousCommandPathError extends BytedcliOperationPolicyConfigError {
  constructor() { super(); this.message = 'ambiguous_custom_command_path'; this.name = 'BytedcliAmbiguousCommandPathError'; }
}
function invalid(): never { throw new BytedcliOperationPolicyConfigError(); }
function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) invalid();
  if (Reflect.ownKeys(raw).some(key => {
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)!;
    return typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value');
  })) invalid();
  return raw as Record<string, unknown>;
}
const parsedPolicies = new WeakSet<object>();
/** Only parser-issued immutable policies prove explicit host-selected authority. */
export function isParsedBytedcliOperationPolicy(policy: unknown): policy is BytedcliOperationPolicy {
  return !!policy && typeof policy === 'object' && parsedPolicies.has(policy);
}
const businessOperations = () => new Map(getBytedcliOperationCatalog()
  .filter(entry => entry.effect === 'read' || entry.effect === 'write').map(entry => [entry.id, entry]));
// Historical migration authority must not grow when a future catalog appends
// entries. These are precisely the business IDs/effects reviewed in .26.1.
const legacyEffects: Readonly<Record<string, 'read' | 'write'>> = Object.freeze({
  'codebase.repo.get': 'read', 'codebase.repo.list': 'read', 'codebase.mr.get': 'read', 'codebase.mr.list': 'read',
  'codebase.mr.count': 'read', 'codebase.mr.diff': 'read', 'codebase.mr.files': 'read', 'codebase.mr.status': 'read',
  'codebase.mr.create': 'write', 'codebase.mr.update': 'write', 'codebase.mr.close': 'write', 'codebase.mr.reopen': 'write',
  'bits.develop.list': 'read', 'log.search-log-matchers': 'read',
});

const previousIds = new Set([...Object.keys(legacyEffects),
  'api-test.rpc-call.picko-troubleshoot',
  'api-test.rpc-call.picko-troubleshoot-ticket',
  'api-test.rpc-call.picko-size',
  'api-test.rpc-call.picko-size-ticket',
  'api-test.rpc-call.picko-is-online',
  'api-test.rpc-call.picko-is-online-ticket',
  'api-test.rpc-call.picko-export-pids',
  'api-test.rpc-call.picko-export-pids-ticket',
  'api-test.rpc-call.picko-user-email',
  'api-test.rpc-call.picko-user-email-ticket',
  'api-test.rpc-call.assign-info',
  'api-test.rpc-call.assign-info-ticket',
  'api-test.http-call.picko-tag-enum',
  'tcc.config.get.picko-rules',
  'rds.db.query',
  'cache.execute-command.picko-hget',
  'bam.method.get',
  'tce.service.get',
  'tce.service.search',
  'scm.repo.search',
  'log.get-logid-log',
  'log.search-psm-log',
  'iam.permission.apply.check-only',
  'iam.permission.apply.submit',
  'slardar.web.chat.check-auth',
  'slardar.web.chat.get',
  'slardar.web.chat.send',
  'libra.layer.get',
  'libra.experiment.list',
  'libra.experiment.get-batch',
  'tos.upload-object.c4-report',
  'bits.release.search',
  'bits.pipeline',
  'bits.develop.get',
  'bits.pipelines.vars',
  'bits.pipelines.run',
  'slardar.web.analyze-url',
  'slardar.web.data.list.mix-profile',
  'bits.anywhere.share.get',
  'codebase.repo.file']);

/** Optional Bot config may be absent/null. A present host file must additionally require an object. */
export function parseBytedcliOperationPolicy(raw: unknown): BytedcliOperationPolicy | undefined {
  if (raw === undefined || raw === null) return undefined;
  const rec = record(raw);
  const operations=businessOperations();
  const registry=currentBytedcliRegistry();
  const keys = ['schema', 'cliVersion', 'catalogVersion', 'rules'];
  if (Object.keys(rec).some(key => ![...keys, 'customCommands'].includes(key)) || keys.some(key => !Object.hasOwn(rec, key))
    || ![BYTEDCLI_OPERATION_POLICY_SCHEMA, 'botmux.bytedcli-operation-policy.v1'].includes(rec.schema as string)
    || (!registry && rec.cliVersion!==BYTEDCLI_AUDITED_RELEASE)
    || (!registry && ![BYTEDCLI_OPERATION_CATALOG_VERSION, '2026-11-27.1', '2026-11-26.1'].includes(rec.catalogVersion as string))
    || typeof rec.cliVersion!=='string'||typeof rec.catalogVersion!=='string') invalid();
  if (rec.schema === 'botmux.bytedcli-operation-policy.v1' && rec.catalogVersion !== '2026-11-26.1') invalid();
  let customCommands: readonly BytedcliCustomCommandRule[] | undefined;
  if (Object.hasOwn(rec, 'customCommands')) {
    if (rec.schema !== BYTEDCLI_OPERATION_POLICY_SCHEMA || !registry && rec.catalogVersion !== BYTEDCLI_OPERATION_CATALOG_VERSION) invalid();
    try {
      const seen = new Set<string>();
      customCommands = Object.freeze(bytedcliPolicyArray(rec.customCommands, 128).map(raw => {
        let row = parseBytedcliCommandDeclaration(raw);
        const path = parseBytedcliCustomCommandPath(row.path);
        if (path.join(' ') !== row.path.join(' ')) row = parseBytedcliCommandDeclaration({...row, path});
        // A known mutation keeps its write classification: the declaration may
        // tighten parameters or upgrade a read to write, but never downgrade a
        // catalog write (native or managed API) to read. Git keeps its own
        // adapter and is not a configurable path.
        const knownWrite = getBytedcliOperationCatalog().some(entry => entry.effect === 'write' && entry.execution !== 'host-git'
          && entry.path.length === path.length && entry.path.every((word,i) => word === path[i]));
        if (knownWrite && (row.effect === 'read' || typeof row.effect === 'object'
          && (row.effect.default === 'read' || row.effect.rules.some(rule => rule.effect === 'read')))) invalid();
        const key = row.path.join(' ');
        if (seen.has(key)) invalid();
        seen.add(key);
        return row;
      }).sort((a, b) => a.path.join(' ') < b.path.join(' ') ? -1 : 1));
    } catch { invalid(); }
  }
  const rawRules = record(rec.rules);
  const operationIds = Object.keys(rawRules).sort();
  if (operationIds.length > operations.size) invalid();
  const rules: Record<string, BytedcliOperationRule> = {};
  for (const operationId of operationIds) {
    const operation = operations.get(operationId);
    const rule = rawRules[operationId];
    if ((rec.catalogVersion === '2026-11-27.1' && !previousIds.has(operationId))
      || (rec.catalogVersion === '2026-11-26.1' && !Object.hasOwn(legacyEffects, operationId))
      || !operation || typeof rule !== 'string' || !['machine', 'actor', 'deny'].includes(rule)
      || (operation?.execution === 'host-git' && rule === 'machine')
      || (rec.schema === 'botmux.bytedcli-operation-policy.v1' && legacyEffects[operationId] === 'write' && rule === 'machine')) invalid();
    rules[operationId] = rule as BytedcliOperationRule;
  }
  const policy = Object.freeze({ schema: BYTEDCLI_OPERATION_POLICY_SCHEMA, cliVersion: registry?.cliVersion??BYTEDCLI_AUDITED_RELEASE,
    catalogVersion: registry?.catalogVersion??BYTEDCLI_OPERATION_CATALOG_VERSION, rules: Object.freeze(rules),
    ...(customCommands?.length ? {customCommands} : {}) });
  // Same UTF-8 budget as the private host reader. Two frozen layers fit the
  // response declaration proof budget, including non-ASCII enum values.
  let policyBytes=0;
  for(const character of JSON.stringify(policy)) {
    const code=character.codePointAt(0)!;
    policyBytes+=code>0xffff?4:code>0x7ff?3:code>0x7f?2:1;
    if(policyBytes>32*1024)invalid();
  }
  parsedPolicies.add(policy);
  return policy;
}

/** Identity-only rows inherit the catalog effect. Parameterized rows and an
 * explicit unknown remain write-like unless a declaration proves otherwise. */
export function projectBytedcliCustomCommandEffect(path: readonly string[], declarations: readonly BytedcliCustomCommandRule[]): ReturnType<typeof bytedcliDeclaredEffectSummary> {
  if (declarations.some(row => row.parameters || row.effect !== undefined)) return bytedcliDeclaredEffectSummary(declarations);
  const effects = new Set(getBytedcliOperationCatalog().filter(row => (row.effect === 'read' || row.effect === 'write')
    && [row.path, ...row.aliases].some(registered => registered.length === path.length
      && registered.every((word, index) => word === path[index]))).map(row => row.effect as 'read' | 'write'));
  return effects.size === 1 ? [...effects][0]! : effects.size ? 'conditional' : 'unknown';
}

/** Explicit deny > actor > machine. Audited defaults apply only without identity rules. */
export function resolveBytedcliCustomCommandRule(
  canonicalArgv: readonly string[], globalPolicy?: BytedcliOperationPolicy, botPolicy?: BytedcliOperationPolicy,
): { readonly effect: 'unknown'; readonly enabled: boolean; readonly identity: 'machine' | 'actor' } {
  const rows = [...globalPolicy?.customCommands ?? [], ...botPolicy?.customCommands ?? []];
  const rules: BytedcliOperationRule[] = [];
  for (const row of rows) {
    // Per-command arity: an unrelated command's value flag must not consume this
    // command's path word and silence its deny/identity rule.
    const classification = bytedcliClassifyCommandPath(row.path, canonicalArgv, bytedcliCommandFlagArity(row));
    if (classification === 'ambiguous') throw new BytedcliAmbiguousCommandPathError();
    if (classification === 'match') rules.push(row.rule);
  }
  // Replacing native parameter defaults cannot evade an existing host/Bot
  // identity restriction on that command or any of its catalog aliases.
  for (const entry of getBytedcliOperationCatalog()) {
    if (![entry.path, ...entry.aliases].some(path => path.length && rows.some(row =>
      row.path.length === path.length && row.path.every((word,i) => word === path[i])
      && bytedcliCustomCommandMatches(row.path, canonicalArgv, bytedcliCommandFlagArity(row))))) continue;
    const globalRule = globalPolicy?.rules[entry.id], botRule = botPolicy?.rules[entry.id];
    if (globalRule) rules.push(globalRule);
    if (botRule) rules.push(botRule);
  }
  return Object.freeze({ effect: 'unknown', enabled: !rules.includes('deny') && (rules.length > 0 || currentBytedcliRegistry()?.unmatched.identity !== 'deny'),
    identity: rules.includes('actor') || !rules.includes('machine') ? 'actor' : 'machine' });
}

export const SLARDAR_CHAT_FOLLOW_UP_RECEIPTS_ID = 'slardar.web.chat.get.follow-up-receipts';

export function resolveBytedcliOperationRule(
  operationId: string, globalPolicy?: BytedcliOperationPolicy, botPolicy?: BytedcliOperationPolicy,
  canonicalArgv?: readonly string[],
): { readonly operationId: string; readonly effect: 'read' | 'write' | 'unknown'; readonly enabled: boolean; readonly identity: 'machine' | 'actor' } {
  if (/^unknown\.[a-f0-9]{64}$/.test(operationId)) {
    return Object.freeze({ operationId, ...resolveBytedcliCustomCommandRule(canonicalArgv ?? [], globalPolicy, botPolicy) });
  }
  const operation = businessOperations().get(operationId);
  if (!operation || (operation.effect !== 'read' && operation.effect !== 'write')) invalid();
  const globalRule = globalPolicy?.rules[operationId];
  const botRule = botPolicy?.rules[operationId];
  const inheritedRules = operationId === SLARDAR_CHAT_FOLLOW_UP_RECEIPTS_ID
    ? [globalPolicy?.rules['slardar.web.chat.get'], botPolicy?.rules['slardar.web.chat.get']] : [];
  const manualRules = canonicalArgv ? [...globalPolicy?.customCommands ?? [], ...botPolicy?.customCommands ?? []]
    .filter(row => bytedcliCustomCommandMatches(row.path, canonicalArgv, bytedcliCommandFlagArity(row))).map(row => row.rule) : [];
  const rules = [...manualRules, ...inheritedRules, globalRule, botRule];
  return Object.freeze({ operationId, effect: operation.effect, enabled: !rules.includes('deny'),
    identity: rules.includes('actor') ? 'actor'
      : rules.includes('machine') ? 'machine'
      : operation.effect === 'read' ? 'machine' : 'actor' });
}

export const BYTEDCLI_OPERATION_POLICY_STATUS_SCHEMA = 'botmux.bytedcli-operation-policy-status.v2' as const;
export interface BytedcliOperationPolicyStatus {
  readonly schema: typeof BYTEDCLI_OPERATION_POLICY_STATUS_SCHEMA;
  readonly cliVersion: string;
  readonly catalogVersion: string;
  readonly active: boolean;
  readonly customCommandsSupported: true;
  readonly commandDeclarationsSupported: true;
  readonly builtinCommandDeclarationsSupported?: true;
  readonly global: {
    readonly state: 'default' | 'valid' | 'invalid';
    readonly revision: string;
    readonly rules?: Readonly<Record<string, BytedcliOperationRule>>;
    readonly customCommands?: readonly BytedcliCustomCommandRule[];
    readonly errorCode?: 'operation_policy_invalid';
  };
  readonly botRules: Readonly<Record<string, BytedcliOperationRule>>;
  readonly botCustomCommands: readonly BytedcliCustomCommandRule[];
  readonly effectiveEntries: readonly ReturnType<typeof resolveBytedcliOperationRule>[];
}
/** Credential-free projection. The host supplies its frozen reader; browser
 * consumers compose the same audited resolver with their current Bot edits. */
export function projectBytedcliOperationPolicyStatus(
  snapshot: { readonly revision: string; readonly policy?: BytedcliOperationPolicy; readonly errorCode?: 'operation_policy_invalid' },
  botPolicy: BytedcliOperationPolicy | undefined, active: boolean,
): BytedcliOperationPolicyStatus {
  const invalid = snapshot.errorCode === 'operation_policy_invalid';
  return Object.freeze({ schema: BYTEDCLI_OPERATION_POLICY_STATUS_SCHEMA, cliVersion: currentBytedcliRegistry()?.cliVersion??BYTEDCLI_AUDITED_RELEASE,
    catalogVersion: currentBytedcliRegistry()?.catalogVersion??BYTEDCLI_OPERATION_CATALOG_VERSION, active, customCommandsSupported: true, commandDeclarationsSupported: true, builtinCommandDeclarationsSupported: true,
    global: Object.freeze(invalid ? { state: 'invalid' as const, revision: snapshot.revision, errorCode: 'operation_policy_invalid' as const }
      : { state: snapshot.policy ? 'valid' as const : 'default' as const, revision: snapshot.revision, rules: snapshot.policy?.rules ?? Object.freeze({}),
        customCommands: snapshot.policy?.customCommands ?? Object.freeze([]) }),
    botRules: botPolicy?.rules ?? Object.freeze({}),
    botCustomCommands: botPolicy?.customCommands ?? Object.freeze([]),
    ...((snapshot as any).registry ? {registry:(snapshot as any).registry,registryRevision:(snapshot as any).registryRevision} : {}),
    effectiveEntries: Object.freeze(invalid ? [] : getBytedcliOperationCatalog()
      .filter(row => row.effect === 'read' || row.effect === 'write')
      .map(row => ({...row,source:'configured',...resolveBytedcliOperationRule(row.id, snapshot.policy, botPolicy)}))),
  });
}
