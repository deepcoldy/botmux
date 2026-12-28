import { BYTEDCLI_EXEC_SCHEMA, type BytedcliExecResponse } from '../cli/bytedcli-exec-protocol.js';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION } from './bytedcli-operation-policy.js';
import { getBytedcliOperationCatalog } from './bytedcli-operation-catalog.js';
import { withBytedcliRegistrySync } from './bytedcli-registry-context.js';
import { BytedcliBrokerError } from './bytedcli-broker-process.js';
import type { BytedcliLeaseResolver, BytedcliCredentialLease } from './bytedcli-broker-credentials.js';
import type { BytedcliExecutionRequest } from './bytedcli-executor.js';
import type { BytedcliFrozenOperationPolicy } from './bytedcli-host-operation-policy.js';
import { resolveBytedcliCustomCommandRule, resolveBytedcliOperationRule, projectBytedcliCustomCommandEffect } from './bytedcli-operation-policy-config.js';
import {bytedcliCustomCommandMatches} from './bytedcli-custom-commands.js';

/** Separate from audited catalog: custom paths never claim an audited effect. */
export function projectBytedcliCustomCommands(policy?: BytedcliFrozenOperationPolicy) {
  const paths = new Map([...policy?.globalPolicy?.customCommands ?? [], ...policy?.botPolicy?.customCommands ?? []]
    .map(row => [row.path.join(' '), row.path]));
  return Object.freeze([...paths.values()].map(path => {
    const selected = resolveBytedcliCustomCommandRule(['--site', 'cn', ...path], policy?.globalPolicy, policy?.botPolicy);
    const declarations=[...policy?.globalPolicy?.customCommands??[],...policy?.botPolicy?.customCommands??[]]
      .filter(c=>bytedcliCustomCommandMatches(c.path,['--site','cn',...path]));
    return Object.freeze({path, effect: projectBytedcliCustomCommandEffect(path, declarations), enabled: selected.enabled, executionIdentity: selected.identity,
      ...(declarations.some(c=>c.parameters||c.effect!==undefined)?{declarations:Object.freeze(declarations)}:{})});
  }));
}

/** Credential-free effective catalog; trusted status callers can reuse it. */
export function projectBytedcliSafeCatalog(policy?: BytedcliFrozenOperationPolicy) {
  const manualPaths = [...policy?.globalPolicy?.customCommands ?? [], ...policy?.botPolicy?.customCommands ?? []].map(row => row.path);
  return withBytedcliRegistrySync(policy?.registry, () => Object.freeze(getBytedcliOperationCatalog().filter(entry => !manualPaths.some(path => [entry.path, ...entry.aliases]
    .some(registered => registered.length === path.length && registered.every((word,i) => word === path[i])))).map(entry => {
    if (entry.effect !== 'read' && entry.effect !== 'write') return entry;
    const rule = resolveBytedcliOperationRule(entry.id, policy?.globalPolicy, policy?.botPolicy, ['--site','cn',...entry.path]);
    return Object.freeze({ ...entry, enabled: rule.enabled, executionIdentity: rule.identity });
  })));
}

/** Host projection only. Never execute SDK help/device flows or serialize a
 * provider envelope. Personal control stays with the existing private flow. */
export async function runBytedcliSafeCommand(
  request: BytedcliExecutionRequest,
  personalLeases?: () => Promise<BytedcliLeaseResolver>,
  observeLease?: (lease: BytedcliCredentialLease) => void,
): Promise<BytedcliExecResponse> {
  const { operation, authority } = request;
  const signal = request.signal ?? new AbortController().signal;
  const check = async () => {
    if (signal.aborted) throw new BytedcliBrokerError('cancelled');
    const error = await authority.recheck();
    if (error) throw new BytedcliBrokerError(error);
    if (signal.aborted) throw new BytedcliBrokerError('cancelled');
  };
  const response = (data: unknown, controlRequired = false): BytedcliExecResponse => ({
    schema: BYTEDCLI_EXEC_SCHEMA, requestId: request.requestId, operationId: operation.id,
    operationEffect: operation.effect,
    effectiveIdentity: { kind: operation.effect === 'auth' ? 'actor' : 'none' },
    outcome: controlRequired ? 'rejected' : 'completed', exitCode: controlRequired ? 77 : 0,
    stdoutBase64: Buffer.from(JSON.stringify(data) + '\n').toString('base64'), stderrBase64: '',
    ...(controlRequired ? { errorCode: 'personal_auth_control_required' as const } : {}),
  });
  await check();
  if (operation.effect === 'help') {
    const prefix = operation.id.slice('help.'.length);
    const projected = projectBytedcliSafeCatalog(authority.operationPolicy);
    const requested=operation.argv.filter(a=>a!=='--help');
    const catalog = prefix === 'root' ? projected
      : projected.filter(entry => entry.id === prefix || entry.id.startsWith(prefix + '.')
        ||requested.length>0&&requested.length<=entry.path.length&&requested.every((word,i)=>word===entry.path[i]));
    // Registry default before command-specific rules, for root and scoped help alike.
    const unmatchedIdentity = authority.operationPolicy?.registry?.unmatched.identity ?? 'actor';
    // Execution matches a custom rule path as a prefix of the invoked argv, so
    // scoped help must list both descendant rules and ancestor rules that
    // still govern commands under this scope. Use the canonical requested
    // words rather than the help id, which may be hashed for long paths.
    const customCommands = projectBytedcliCustomCommands(authority.operationPolicy).filter(row => {
      if (requested.length === 0) return true;
      const rowPath = row.path;
      return (requested.length <= rowPath.length && requested.every((word, i) => word === rowPath[i]))
        || (rowPath.length <= requested.length && rowPath.every((word, i) => requested[i] === word));
    });
    return response({ auditedCliVersion: authority.operationPolicy?.registry?.cliVersion??BYTEDCLI_AUDITED_RELEASE,
      catalogVersion: authority.operationPolicy?.registry?.catalogVersion??BYTEDCLI_OPERATION_CATALOG_VERSION,
      versionScope: 'audited-contract-not-installed-version',
      ...(prefix === 'version' ? {} : { catalog, catalogScope: 'registered-operations-not-exhaustive-allowlist',
        unmatched: { effect: 'unknown', enabled: unmatchedIdentity === 'actor',
          executionIdentity: unmatchedIdentity === 'actor' ? 'actor' : 'none', execution: 'isolated-native' },
        executionGuidance: 'For business commands absent from catalog, apply matching customCommands or unmatched defaults. Execute the requested operation to obtain the actual host decision. If actor_auth_required is returned, complete the private authorization card or /login bytedcli before retrying. Service permission failures require an actual upstream response.',
        customCommands,
        restrictions: ['cn-only', 'noninteractive', 'explicit-repository',
          'unknown-business-explicit-policy-or-unmatched-default-isolated-write-like', 'invalid-registered-arguments-refused', 'personal-auth-control-required', 'fresh-linux-isolation-required'] }) });
  }
  if (operation.effect !== 'auth') throw new BytedcliBrokerError('unsupported_operation');
  const actor = authority.actor;
  if (!actor) throw new BytedcliBrokerError('actor_required');
  const action = operation.id.slice('auth.'.length);
  if (action === 'login' || action === 'logout') {
    // /logout ignores its suffix and revokes Lark, ByteCloud and Meego together.
    // It must never be advertised as a scoped ByteCloud logout operation.
    return response({ state: 'personal-control-required', identity: 'actor', action, performed: false,
      ...(action === 'login' ? { personalCommand: '/login bytedcli' } : { reason: 'scoped-logout-unavailable' }) }, true);
  }
  if (!['status', 'userinfo'].includes(action) || !personalLeases) throw new BytedcliBrokerError('unsupported_operation');
  try {
    const leases = await personalLeases();
    await check();
    // Reuse the exact official account match, source selection, local queue and
    // epoch fences from actor business execution. No machine lease is possible.
    const lease = await leases.actor({ region: 'cn', actor, recheck: authority.recheck, signal,
      botAppId: authority.botAppId, sessionId: authority.sessionId, identityTurnId: authority.identityTurnId ?? authority.turnId });
    await check();
    const stale = await lease.stillCurrent(signal);
    if (stale) throw new BytedcliBrokerError(stale);
    await check();
    if (lease.kind !== 'actor' || !['local', 'platform'].includes(lease.source)) throw new BytedcliBrokerError('actor_identity_unverified');
    observeLease?.(lease);
    return response({ state: 'authorized', identity: 'actor', source: lease.source,
      ...(action === 'userinfo' ? { email: actor.verifiedEmail } : {}) });
  } catch (error) {
    await check();
    if (error instanceof BytedcliBrokerError && error.code === 'actor_auth_required') {
      return response({ state: 'needs-login', identity: 'actor', source: actor.source, personalCommand: '/login bytedcli' });
    }
    throw error;
  }
}
