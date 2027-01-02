import { matchSkillApi } from './bytedcli-skill-api.js';
import { withBytedcliRegistry } from './bytedcli-registry-host-context.js';
import type { BytedcliHostApiRunner } from './bytedcli-skill-api-transport.js';
import type { BytedcliTrustedPythonRuntime } from './bytedcli-python-runtime.js';
import { selectBytedcliOfficialPackRuntime, type BytedcliTrustedOfficialPackRuntime } from './bytedcli-official-pack.js';
import type { GitPushHostRunner, GitPushHostResult } from './git-push-host.js';
import { constants, closeSync, mkdtempSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BYTEDCLI_EXEC_SCHEMA, BYTEDCLI_EXEC_LIMITS, BYTEDCLI_EXEC_ERROR_CODES, decodeBytedcliBase64, parseBytedcliUpstreamDiagnostics,
  type BytedcliExecResponse, type BytedcliExecErrorCode, type BytedcliEffectiveIdentity, type BytedcliUpstreamDiagnostics } from '../cli/bytedcli-exec-protocol.js';
import { parseBytedcliOperation, assertBytedcliAuditedRelease, isBytedcliWriteLike, type BytedcliOperation } from './bytedcli-operation-policy.js';
import { ensureBytedcliPrivateDirectory, type BytedcliAuditRecord, type BytedcliAuditSink } from './bytedcli-broker-audit.js';
import { bytedcliSafeFingerprint, type BytedcliAuthorityRecheck, type BytedcliVerifiedActor,
  type BytedcliCredentialLease, type BytedcliLeaseResolver } from './bytedcli-broker-credentials.js';
import { BytedcliBrokerError, bytedcliMinimalEnv, runBoundedBytedcliChild,
  type BytedcliChildRunner, type BytedcliTrustedCli, type BytedcliTrustedDbRuntime } from './bytedcli-broker-process.js';
import { maskCredentialShapes } from './stuck-page-catalog.js';
import { CREDENTIAL_TOKEN_PATTERNS, isJwtRun, redactJwtRuns, replaceDotRuns } from './credential-shapes.js';
import { logger } from '../utils/logger.js';
import { isolateBytedcliInvocation } from './bytedcli-isolated-process.js';
import { isParsedBytedcliOperationPolicy, resolveBytedcliOperationRule, SLARDAR_CHAT_FOLLOW_UP_RECEIPTS_ID } from './bytedcli-operation-policy-config.js';
import type { BytedcliFrozenOperationPolicy } from './bytedcli-host-operation-policy.js';
import {bytedcliCustomCommandMatches} from './bytedcli-custom-commands.js';
import { bytedcliAuditCommand } from './bytedcli-audit-command.js';
import {normalizeBytedcliDeclaredBooleanFlags,bytedcliCommandFlagArity,type BytedcliCustomCommandRule} from './bytedcli-command-declaration.js';

/** Constructed only by host peer/admission/turn/delegation resolution. */
export interface BytedcliFrozenAuthority {
  readonly gitHost?: string;
  readonly daemonBootId: string; readonly botAppId: string; readonly sessionId: string;
  readonly turnId: string; readonly identityTurnId?: string; readonly workerGeneration: number;
  readonly dispatchAttempt: number; readonly policyFingerprint: string;
  readonly executionIdentity?: 'machine' | 'actor';
  readonly operationPolicy?: BytedcliFrozenOperationPolicy;
  readonly actor?: BytedcliVerifiedActor; readonly recheck: BytedcliAuthorityRecheck;
  /** Host-verified attended human only; business delegation never grants login control. */
  readonly personalAuthOpenId?: string;
  /** Frozen host state check without starting delegated provider work. Used
   * only for refusals that expose no business data or execution authority. */
  readonly current?: () => BytedcliExecErrorCode | undefined;
}
export interface BytedcliExecutionRequest {
  readonly requestId: string; readonly operation: BytedcliOperation;
  readonly authority: BytedcliFrozenAuthority; readonly signal?: AbortSignal;
}
export interface BytedcliExecutorDependencies {
  readonly privateRoot: string; readonly trustedCli: (signal: AbortSignal) => Promise<BytedcliTrustedCli>;
  readonly leases: BytedcliLeaseResolver; readonly audit: BytedcliAuditSink;
  readonly networkEnv?: Readonly<NodeJS.ProcessEnv>; readonly run?: BytedcliChildRunner;
  readonly dbRuntime?: BytedcliTrustedDbRuntime;
  readonly pythonRuntime?: BytedcliTrustedPythonRuntime;
  readonly officialPackRuntime?: BytedcliTrustedOfficialPackRuntime;
  readonly hostApi?: BytedcliHostApiRunner;
  /** Crash barrier for the private root. Tests inject a no-op to keep the
   *  broker state-machine assertions free of filesystem durability cost. */
  readonly sync?: (fd: number) => void;
  readonly hostGit?: GitPushHostRunner;
}
export function bytedcliExecutionAuditBase(request: BytedcliExecutionRequest, lease?: BytedcliCredentialLease): Omit<BytedcliAuditRecord, 'phase'> {
  const authority = request.authority;
  return {
    daemonBootId: authority.daemonBootId, botAppId: authority.botAppId, sessionId: authority.sessionId,
    turnId: authority.turnId, identityTurnId: authority.identityTurnId ?? authority.turnId,
    workerGeneration: authority.workerGeneration, dispatchAttempt: authority.dispatchAttempt,
    policyFingerprint: bytedcliSafeFingerprint(authority.policyFingerprint), requestId: request.requestId,
    operationId: request.operation.id, catalogVersion: request.operation.catalogVersion, effect: request.operation.effect,
    ...(authority.operationPolicy?.registryRevision?{configRevision:authority.operationPolicy.registryRevision}:{}),
    accountFingerprint: lease?.accountFingerprint ?? bytedcliSafeFingerprint('unresolved-account'),
    source: lease?.source ?? (executionIdentityOf(request) === 'machine' ? 'machine' : 'local'),
    executionMode: 'mixed', executionIdentity: lease?.kind ?? 'none', command: bytedcliAuditCommand(request.operation.argv),
    ...(lease?.kind === 'actor' ? { actorOpenId: authority.actor?.credentialOpenId, actorUnionId: authority.actor?.unionId } : {}),
    accountUsername: lease?.accountUsername, accountEmail: lease?.accountEmail,
    resources: request.operation.resources, inputDigest: bytedcliSafeFingerprint([request.operation.argv,
      request.operation.stagedInputs.map(input => input.dataBase64)]), timestamp: new Date().toISOString(),
  };
}
const MULTI_SEGMENT_HEADER_PATTERN = /((?:"|\b)(?:(?:proxy[_-])?authorization|(?:set[_-])?cookie)(?:"[ \t]*:|[ \t]*[:=])[ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n}]+)/gi;
const KEY_VALUE_CREDENTIAL_PATTERN = /((?:"|\b)(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|jwt|authorization|cookie|client[_-]?secret|secret[_-]?access[_-]?key|device[_-]?code|authorize[_-]?url)(?:"\s*:|\s*[:=])\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi;

export function redactBytedcliOutput(buffer: Buffer, activeSecrets: readonly string[]): Buffer {
  let text = buffer.toString('utf8');
  for (const secret of activeSecrets) {
    if (!secret) continue;
    const variants = new Set([
      secret,
      encodeURIComponent(secret),
      Buffer.from(secret).toString('base64'),
      Buffer.from(secret).toString('base64url'),
    ]);
    for (const value of variants) {
      if (value) text = text.split(value).join('[REDACTED]');
    }
  }
  // Structural whole-run JWS/JWE redaction first so generic patterns below
  // cannot partially consume a five-segment JWE and leave ciphertext/tag.
  text = redactJwtRuns(text);
  // Redact multi-segment Authorization/Cookie headers and quoted credential
  // values BEFORE maskCredentialShapes so its `\S+` matcher cannot truncate
  // spaces/semicolons or tear open quoted values.
  text = text
    .replace(MULTI_SEGMENT_HEADER_PATTERN, '$1"[REDACTED]"')
    .replace(KEY_VALUE_CREDENTIAL_PATTERN, '$1"[REDACTED]"');
  text = maskCredentialShapes(text);
  // Boundary-safe token prefixes (ghp_/AKIA/…), linear over the output.
  for (const pattern of CREDENTIAL_TOKEN_PATTERNS) text = text.replace(pattern, '[REDACTED]');
  text = replaceDotRuns(text, run => {
      // Structural JWS/JWE recognition first: whole run (including a glued
      // prefix and all JWE segments) is redacted in one linear pass. This
      // also avoids matching `eyJ` inside ordinary identifiers such as
      // `surveyJson.schema.v1`, whose header does not decode.
      if (isJwtRun(run)) return '[REDACTED]';
      // Dotted Duty names, PSMs and account names are also base64url-shaped.
      // Scan every segment so a dotted prefix cannot hide a token. JWS uses
      // three segments; encrypted JWTs use five (possibly an empty key).
      const parts = run.split('.'), output: string[] = [];
      const object = (part: string | undefined): Record<string, unknown> | undefined => {
        try {
          const value = JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8'));
          return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
        } catch { return undefined; }
      };
      for (let i = 0; i < parts.length;) {
        const header = object(parts[i]);
        const size = header && typeof header.alg === 'string' ? (typeof header.enc === 'string' ? 5 : 3)
          : header && object(parts[i + 1]) ? 3 : 0;
        if (size && i + size <= parts.length) { output.push('[REDACTED]'); i += size; }
        else output.push(parts[i++]!);
      }
      return output.join('.');
    });
  text = text
    .replace(MULTI_SEGMENT_HEADER_PATTERN, '$1"[REDACTED]"')
    .replace(KEY_VALUE_CREDENTIAL_PATTERN, '$1"[REDACTED]"')
    .replace(/\bBearer\s+[^\s"',;}]+/gi, 'Bearer [REDACTED]');
  return Buffer.from(text, 'utf8');
}
function redactUpstreamValue(value: unknown, activeSecrets: readonly string[]): unknown {
  if (typeof value === 'string') {
    return redactBytedcliOutput(Buffer.from(value, 'utf8'), activeSecrets).toString('utf8');
  }
  if (Array.isArray(value)) {
    return value.map(item => redactUpstreamValue(item, activeSecrets));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = redactUpstreamValue(item, activeSecrets);
    }
    return out;
  }
  return value;
}
function redactUpstreamDiagnostics(
  raw: BytedcliUpstreamDiagnostics,
  activeSecrets: readonly string[],
): BytedcliUpstreamDiagnostics | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const redacted = redactUpstreamValue(raw, activeSecrets);
  try {
    return parseBytedcliUpstreamDiagnostics(redacted);
  } catch {
    // Redacting a credential-shaped string leaf introduces `[REDACTED]` or
    // quotes outside the strict wire token alphabet; omit only redacted string
    // leaves so clean closed metadata (e.g. httpStatus, logId) is preserved.
    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      const redactedValue = (redacted as Record<string, unknown>)[key];
      if (typeof value === 'string' && redactedValue !== value) continue;
      sanitized[key] = redactedValue;
    }
    if (Object.keys(sanitized).length === 0) return undefined;
    try { return parseBytedcliUpstreamDiagnostics(sanitized); }
    catch { return undefined; }
  }
}

function nativeFailureDiagnostics(stdout: Buffer, streaming: boolean): BytedcliUpstreamDiagnostics | undefined {
  const start = Math.max(0, stdout.length - BYTEDCLI_EXEC_LIMITS.responseMetadataBytes);
  if (start && !streaming) return undefined;
  const output = stdout.subarray(start).toString('utf8').trimEnd();
  // A streaming bytedcli handler can emit events before its final JSON error.
  const boundary = streaming ? output.lastIndexOf('\n') : -1;
  if (start && boundary < 0) return undefined;
  try {
    const envelope = JSON.parse(output.slice(boundary + 1));
    const error = envelope?.error;
    if (envelope?.status !== 'error' || envelope.data !== null || !error
      || typeof error !== 'object' || Array.isArray(error)) return undefined;

    const diagnostics: { httpStatus?: number; businessCode?: string; logId?: string } = {};
    if (Number.isInteger(error.status_code) && error.status_code >= 100 && error.status_code <= 599) {
      diagnostics.httpStatus = error.status_code;
    } else if (typeof error.message === 'string') {
      // Some bytedcli adapters wrap HttpError and retain only its text.
      const wrapped = /(?:^|: )HttpError: HTTP ([45]\d{2})$/u.exec(error.message);
      if (wrapped) diagnostics.httpStatus = Number(wrapped[1]);
    }
    if (typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(error.code)) {
      diagnostics.businessCode = error.code;
    }
    if (typeof error.request_id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(error.request_id)) {
      diagnostics.logId = error.request_id;
    }
    return Object.keys(diagnostics).length ? diagnostics : undefined;
  } catch {
    return undefined;
  }
}

function projectSlardarRunState(stdout: Buffer, query: { threadId: string; requestId?: string; runId?: string }): Buffer {
  try {
    const envelope = JSON.parse(stdout.toString('utf8'));
    const data = envelope?.data;
    if (envelope?.status === 'success' && data?.thread_id === query.threadId && Array.isArray(data.messages)) {
      // bytedcli swallows a state-fetch failure into messages: [] while the
      // parallel run list still reports a latest run. A run is created from a
      // human message, so an empty message list alongside a non-null run_id
      // means message state is unproven. Never project that as a successful
      // empty receipt: a caller that treats "no receipt" as "not sent" could
      // create a duplicate write.
      if (data.messages.length === 0 && typeof data.run_id === 'string' && data.run_id) {
        throw new BytedcliBrokerError('upstream_failed');
      }
      const runIds = new Set<string>();
      const suffix = query.requestId && `\nCAT_FOLLOW_UP_ID=${query.requestId}`;
      let latestHumanRun: unknown;
      for (const message of data.messages) {
        const role = message?.type ?? message?.role;
        if (role !== 'human' && role !== 'user') continue;
        const runId = message.response_metadata?.run_id;
        latestHumanRun = runId;
        if (suffix && typeof message.content === 'string' && message.content.endsWith(suffix)
          && typeof runId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(runId)) runIds.add(runId);
      }
      const selectedRun = query.runId;
      const status = data.status;
      const validStatus = (typeof status === 'string' && /^[A-Za-z_]{1,32}$/.test(status)) || Number.isInteger(status);
      // bytedcli fetches the run list and message state in parallel. Only the
      // same human run in both responses can attest the returned answer.
      const state = selectedRun && data.run_id === selectedRun ? {
        run_id: selectedRun,
        status: validStatus ? status : null,
        result: latestHumanRun === selectedRun && typeof data.result === 'string' ? data.result : null,
      } : {};
      return Buffer.from(JSON.stringify({
        status: 'success', data: { thread_id: query.threadId, ...state,
          ...(query.requestId ? { follow_up_receipts: [...runIds].map(runId => ({ request_id: query.requestId, run_id: runId })) } : {}),
        }, error: null,
      }));
    }
  } catch { /* A malformed reply cannot provide receipts. */ }
  throw new BytedcliBrokerError('upstream_failed');
}

const GLOBAL_OUTPUT_LIMIT = 128 * 1024 * 1024;
async function joinOwnedWork(work: readonly Promise<unknown>[]): Promise<void> {
  const settled = await Promise.allSettled(work);
  const failed = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed) throw failed.reason;
}
interface Waiter { request: BytedcliExecutionRequest; resolve: (release: () => void) => void; reject: (error: Error) => void; cleanup: () => void }
interface Entry { digest: string; tuple: string; execution: string; requestId: string; effect: 'read' | 'write' | 'unknown'; manual: boolean;
  commandDeclarations?: readonly BytedcliCustomCommandRule[]; sessionId: string; workerGeneration:number; promise: Promise<BytedcliExecResponse>; settled: boolean;
  outputBytes: number; revalidate?: BytedcliCredentialLease['stillCurrent']; controller?: AbortController;
  identity?: BytedcliEffectiveIdentity; dispatched?: boolean; overflow?: boolean }
/** Response cancellation and underlying resource settlement are separate.
 * Keep quota and lifecycle ownership until every started provider has ended. */
class OwnedBytedcliRequest {
  readonly cleanup: Promise<void>;
  private complete!: () => void;
  private readonly pending = new Set<Promise<unknown>>();
  constructor(readonly sessionId: string, readonly workerGeneration:number, readonly controller: AbortController, private readonly retired: () => void) {
    this.cleanup = new Promise(resolve => { this.complete = resolve; });
  }
  track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    void promise.then(() => this.pending.delete(promise), () => this.pending.delete(promise));
    return promise;
  }
  finish(release: () => void): void {
    void (async () => {
      try {
        while (this.pending.size) await Promise.allSettled([...this.pending]);
        release();
      } finally { this.retired(); this.complete(); }
    })();
  }
}
function errorCode(error: unknown): BytedcliExecErrorCode {
  const code = (error as { code?: unknown })?.code;
  return (BYTEDCLI_EXEC_ERROR_CODES as readonly unknown[]).includes(code) ? code as BytedcliExecErrorCode : 'internal_error';
}
function rejectResponse(request: BytedcliExecutionRequest, code: BytedcliExecErrorCode,
  identity: BytedcliEffectiveIdentity = { kind: 'none' }, unknownWrite = false, upstream?: BytedcliUpstreamDiagnostics): BytedcliExecResponse {
  return Object.freeze({ schema: BYTEDCLI_EXEC_SCHEMA, requestId: request.requestId, operationId: request.operation.id,
    operationEffect: request.operation.effect,
    effectiveIdentity: identity, outcome: unknownWrite ? 'write_outcome_unknown' : 'rejected',
    stdoutBase64: '', stderrBase64: '', exitCode: 77, errorCode: unknownWrite ? 'write_outcome_unknown' : code,
    ...(unknownWrite ? { failureCode: code } : {}), ...(upstream ? { upstream } : {}) });
}
function tupleOf(authority: BytedcliFrozenAuthority): string {
  return JSON.stringify([executionOf(authority), authority.policyFingerprint, authority.executionIdentity ?? null, authority.actor ?? null]);
}
function executionOf(authority: BytedcliFrozenAuthority): string {
  return JSON.stringify([authority.daemonBootId, authority.botAppId, authority.sessionId, authority.workerGeneration,
    authority.dispatchAttempt, authority.turnId, authority.identityTurnId ?? authority.turnId,
  ]);
}
function executionIdentityOf(request: BytedcliExecutionRequest): 'machine' | 'actor' {
  return request.authority.executionIdentity ?? (request.operation.effect === 'read' ? 'machine' : 'actor');
}
function provesExplicitMachineWrite(request: BytedcliExecutionRequest): boolean {
  const policy = request.authority.operationPolicy;
  if (!policy || !Object.isFrozen(policy) || typeof policy.globalRevision !== 'string' || !policy.globalRevision
    || (policy.globalPolicy !== undefined && !isParsedBytedcliOperationPolicy(policy.globalPolicy))
    || (policy.botPolicy !== undefined && !isParsedBytedcliOperationPolicy(policy.botPolicy))) return false;
  const selected = resolveBytedcliOperationRule(request.operation.id, policy.globalPolicy, policy.botPolicy, request.operation.argv);
  return selected.enabled && selected.identity === 'machine'
    && (/^unknown\.[a-f0-9]{64}$/.test(request.operation.id)
      || [...policy.globalPolicy?.customCommands ?? [], ...policy.botPolicy?.customCommands ?? []].some(row => row.rule === 'machine'
        && bytedcliCustomCommandMatches(row.path, request.operation.argv, bytedcliCommandFlagArity(row)))
      || policy.globalPolicy?.rules[request.operation.id] === 'machine' || policy.botPolicy?.rules[request.operation.id] === 'machine');
}
function snapshotOperation(operation: BytedcliOperation, policy?: BytedcliFrozenOperationPolicy): BytedcliOperation {
  // Reparse even host descriptors: input bytes and canonical argv must remain
  // bound to one audited schema. Only host-selected lower limits are retained.
  const stdin = operation.stagedInputs.find(input => operation.argv[input.argvIndex] === '-');
  const files = operation.stagedInputs.filter(input => operation.argv[input.argvIndex] !== '-')
    .map(input => ({ id: input.id, dataBase64: input.dataBase64 }));
  const inputs = operation.stagedInputs.length ? { ...(stdin ? { stdinBase64: stdin.dataBase64 } : {}), ...(files.length ? { files } : {}) } : undefined;
  if (policy && (!Object.isFrozen(policy) || !policy.globalRevision
    || policy.globalPolicy && !isParsedBytedcliOperationPolicy(policy.globalPolicy)
    || policy.botPolicy && !isParsedBytedcliOperationPolicy(policy.botPolicy))) throw new BytedcliBrokerError('operation_policy_invalid');
  const parsed = parseBytedcliOperation(operation.argv, inputs,[...policy?.globalPolicy?.customCommands??[],...policy?.botPolicy?.customCommands??[]]);
  if (parsed.id !== operation.id || parsed.effect !== operation.effect || parsed.execution !== operation.execution || parsed.requiredRuntime !== operation.requiredRuntime || parsed.region !== operation.region
    || parsed.cliVersion !== operation.cliVersion || parsed.catalogVersion !== operation.catalogVersion
    || JSON.stringify(parsed.argv) !== JSON.stringify(operation.argv)
    || JSON.stringify(parsed.stagedInputs) !== JSON.stringify(operation.stagedInputs)) throw new BytedcliBrokerError('unsupported_operation');
  if (!Number.isSafeInteger(operation.timeoutMs) || operation.timeoutMs < 1 || operation.timeoutMs > BYTEDCLI_EXEC_LIMITS.maxTimeoutMs
    || !Number.isSafeInteger(operation.outputLimitBytes) || operation.outputLimitBytes < 1 || operation.outputLimitBytes > parsed.outputLimitBytes
    || !Number.isSafeInteger(operation.inputLimitBytes) || operation.inputLimitBytes < 0 || operation.inputLimitBytes > parsed.inputLimitBytes) {
    throw new BytedcliBrokerError('invalid_request');
  }
  return Object.freeze({ ...parsed, timeoutMs: operation.timeoutMs, outputLimitBytes: operation.outputLimitBytes, inputLimitBytes: operation.inputLimitBytes });
}

/** One instance per daemon. Quotas include lease waits; cached responses count
 * toward the global output budget. Settled stale tuples are retired only after
 * a new host-authorized turn proves they cannot be replayed. */
export class BytedcliExecutor {
  private running = 0; private writes = 0; private outputBytes = 0;
  private admissions = 0; private duplicateWaiters = 0;
  private closed = false;
  private readonly owners = new Set<OwnedBytedcliRequest>();
  private readonly retiringGenerations = new Map<string,number>();
  private readonly sessions = new Map<string, { reads: number; writes: number }>();
  private readonly waiters: Waiter[] = []; private readonly entries = new Map<string, Entry>();
  constructor(private readonly deps: BytedcliExecutorDependencies) {}
  async execute(raw: BytedcliExecutionRequest): Promise<BytedcliExecResponse> {
    const registry=raw.authority.operationPolicy?.registry;
    return registry?withBytedcliRegistry(registry,()=>this.executeConfigured(raw)):this.executeConfigured(raw);
  }
  private async executeConfigured(raw: BytedcliExecutionRequest): Promise<BytedcliExecResponse> {
    if (this.closed) return rejectResponse(raw, 'executor_unavailable');
    if (this.generationRetiring(raw.authority.sessionId, raw.authority.workerGeneration)) return rejectResponse(raw, 'execution_stale');
    if (this.admissions >= 80) return rejectResponse(raw, 'busy');
    this.admissions++;
    let ownedAdmission = false;
    const started = Date.now();
    let request = raw;
    try {
      if (raw.operation.execution === 'host-git' && executionIdentityOf(raw) !== 'actor') throw new BytedcliBrokerError('actor_required');
      if (isBytedcliWriteLike(raw.operation.effect) && executionIdentityOf(raw) === 'machine' && !provesExplicitMachineWrite(raw)) {
        throw new BytedcliBrokerError('actor_required');
      }
      const operation = snapshotOperation(raw.operation,raw.authority.operationPolicy);
      const authority = Object.freeze({ ...raw.authority, ...(raw.authority.actor ? { actor: Object.freeze({ ...raw.authority.actor }) } : {}) });
      request = Object.freeze({ ...raw, operation, authority });
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(request.requestId)) throw new BytedcliBrokerError('invalid_request');
      if (operation.effect !== 'read' && !isBytedcliWriteLike(operation.effect)) throw new BytedcliBrokerError('unsupported_operation');
      const identity = executionIdentityOf(request);
      if (authority.operationPolicy) {
        const selected = resolveBytedcliOperationRule(operation.id,authority.operationPolicy.globalPolicy,authority.operationPolicy.botPolicy,operation.argv);
        if (!selected.enabled) throw new BytedcliBrokerError('operation_disabled');
        if (selected.identity !== identity) throw new BytedcliBrokerError('actor_required');
      }
      if (!['machine', 'actor'].includes(identity)) throw new BytedcliBrokerError('invalid_request');
      if ((isBytedcliWriteLike(operation.effect) && identity === 'machine' && !provesExplicitMachineWrite(request))
        || (identity === 'actor' && (!authority.actor || !authority.actor.verifiedEmail))) throw new BytedcliBrokerError('actor_required');
      const deadline = started + operation.timeoutMs;
      const tuple = tupleOf(authority); const key = JSON.stringify([tuple, request.requestId]);
      const digest = bytedcliSafeFingerprint([operation.argv, operation.stagedInputs.map(input => input.dataBase64),
        operation.timeoutMs, operation.outputLimitBytes, operation.inputLimitBytes]);
      const prior = this.entries.get(key);
      if (prior) {
        if (prior.digest !== digest) return rejectResponse(request, 'invalid_request');
        ownedAdmission = true;
        return await this.replay(request, prior, deadline);
      }
      const execution = executionOf(authority);
      // A policy/account change invalidates cached output, never the fact that
      // this execution already dispatched or has an in-flight write/manual
      // attempt. Keep that fence in the same bounded entry set rather than an
      // unbounded secondary history.
      const conflict = this.findExecutionConflict(execution, request.requestId);
      if (conflict) {
        if (conflict.dispatched) return this.conflictResponse(request, conflict);
        throw new BytedcliBrokerError('policy_changed');
      }
      const overflow = this.entries.size >= 4096;
      if (overflow && ![...this.entries.values()].some(old => this.retirable(old, authority, tuple))) {
        throw new BytedcliBrokerError('busy');
      }
      const allCustom=[...authority.operationPolicy?.globalPolicy?.customCommands??[],...authority.operationPolicy?.botPolicy?.customCommands??[]];
      // Reuse the pooled schema arity so an option interleaved before the path
      // words is resolved exactly as it was in authority, not re-guessed blind.
      const declarations=allCustom.filter(c=>bytedcliCustomCommandMatches(c.path,operation.argv,bytedcliCommandFlagArity(c)));
      const manual=/^unknown\.[a-f0-9]{64}$/.test(operation.id)||declarations.length>0;
      const entry: Entry = { digest, tuple, execution, requestId: request.requestId, effect: operation.effect, manual,
        ...(declarations.length?{commandDeclarations:Object.freeze(declarations)}:{}), sessionId: authority.sessionId, workerGeneration:authority.workerGeneration, promise: Promise.resolve(rejectResponse(request, 'internal_error')),
        settled: false, outputBytes: 0, overflow };
      this.entries.set(key, entry);
      ownedAdmission = true;
      entry.promise = this.executeOnce(request, digest, entry, deadline);
      return await entry.promise;
    } catch (error) {
      const response = rejectResponse(request, errorCode(error));
      try { await this.deps.audit.append({ ...bytedcliExecutionAuditBase(request), phase: 'result',
        outcome: response.outcome, errorCode: response.errorCode, exitCode: response.exitCode,
        success: false, dispatched: false, resultRevision: 1, durationMs: Date.now() - started }); } catch { /* no execution occurred */ }
      return response;
    }
    finally { if (!ownedAdmission) this.admissions--; }
  }
  private findExecutionConflict(execution: string, requestId: string, self?: Entry): Entry | undefined {
    let inflight: Entry | undefined;
    for (const old of this.entries.values()) {
      if (old === self) continue;
      if (old.execution !== execution || old.requestId !== requestId) continue;
      if (!old.manual && !isBytedcliWriteLike(old.effect)) continue;
      if (old.dispatched) return old;
      if (!old.settled && !inflight) inflight = old;
    }
    return inflight;
  }
  private conflictResponse(request: BytedcliExecutionRequest, conflict: Entry): BytedcliExecResponse {
    if (!conflict.dispatched || !isBytedcliWriteLike(conflict.effect)) {
      return rejectResponse(request, 'policy_changed');
    }
    // Historical dispatch, not today's declaration, decides whether the
    // prior outcome can still be uncertain. Carry the same proof to clients.
    return Object.freeze({
      ...rejectResponse(
        { ...request, operation: { ...request.operation, effect: conflict.effect } },
        'policy_changed',
        conflict.identity ?? { kind: 'actor' },
        true,
      ),
      ...(conflict.commandDeclarations ? { commandDeclarations: conflict.commandDeclarations } : {}),
    });
  }
  private retirable(entry: Entry, authority: BytedcliFrozenAuthority, tuple: string): boolean {
    return entry.settled && entry.sessionId === authority.sessionId && entry.tuple !== tuple
      && !((entry.manual || isBytedcliWriteLike(entry.effect)) && entry.dispatched && entry.execution === executionOf(authority));
  }
  private async check(request: BytedcliExecutionRequest): Promise<void> {
    if (this.closed) throw new BytedcliBrokerError('executor_unavailable');
    if (this.generationRetiring(request.authority.sessionId,request.authority.workerGeneration)) throw new BytedcliBrokerError('execution_stale');
    if (request.signal?.aborted) throw new BytedcliBrokerError('cancelled');
    const code = await request.authority.recheck(); if (code) throw new BytedcliBrokerError(code);
    if (this.closed) throw new BytedcliBrokerError('executor_unavailable');
    if (this.generationRetiring(request.authority.sessionId,request.authority.workerGeneration)) throw new BytedcliBrokerError('execution_stale');
    if (request.signal?.aborted) throw new BytedcliBrokerError('cancelled');
  }
  private generationKey(sessionId:string,generation:number):string{return JSON.stringify([sessionId,generation]);}
  private generationRetiring(sessionId:string,generation:number):boolean{return this.retiringGenerations.has(this.generationKey(sessionId,generation));}
  /** Retire the frozen generation only. No-generation callers snapshot all
   * currently owned generations; later admissions are never cancelled by ID. */
  async retireSession(sessionId: string, workerGeneration?:number): Promise<void> {
    const selected=(generation:number)=>workerGeneration===undefined||generation===workerGeneration;
    const retired = [...this.entries].filter(([, entry]) => entry.sessionId === sessionId&&selected(entry.workerGeneration));
    const owners = [...this.owners].filter(owner => owner.sessionId === sessionId&&selected(owner.workerGeneration));
    const generations=workerGeneration===undefined?[...new Set([...retired.map(([,entry])=>entry.workerGeneration),...owners.map(owner=>owner.workerGeneration)])]:[workerGeneration];
    const keys=generations.map(generation=>this.generationKey(sessionId,generation));
    for(const key of keys)this.retiringGenerations.set(key,(this.retiringGenerations.get(key)??0)+1);
    try {
      for (const owner of owners) owner.controller.abort();
      try { await joinOwnedWork([...owners.map(owner => owner.cleanup), ...retired.map(([, entry]) => entry.promise)]); }
      finally {
        for (const [key, entry] of retired) {
          if (this.entries.get(key) === entry) { this.outputBytes -= entry.outputBytes; this.entries.delete(key); }
        }
      }
    } finally {
      for(const key of keys){const remaining=(this.retiringGenerations.get(key)??1)-1;if(remaining)this.retiringGenerations.set(key,remaining);else this.retiringGenerations.delete(key);}
    }
  }
  /** Daemon-owned lifecycle: cancel/reap requests and discard retained output. */
  async close(): Promise<void> {
    this.closed = true;
    await joinOwnedWork([...new Set([...this.entries.values()].map(entry => entry.sessionId)
      .concat([...this.owners].map(owner => owner.sessionId)))].map(id => this.retireSession(id)));
  }
  private own(sessionId: string, workerGeneration:number, controller: AbortController): OwnedBytedcliRequest {
    const owner = new OwnedBytedcliRequest(sessionId, workerGeneration, controller, () => this.owners.delete(owner));
    this.owners.add(owner);
    if (this.closed || this.generationRetiring(sessionId,workerGeneration)) controller.abort();
    return owner;
  }
  private abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(new BytedcliBrokerError('cancelled'));
    return new Promise((resolveResult, reject) => {
      const abort = () => reject(new BytedcliBrokerError('cancelled'));
      signal.addEventListener('abort', abort, { once: true });
      promise.then(resolveResult, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }
  private async replay(request: BytedcliExecutionRequest, entry: Entry, deadline: number): Promise<BytedcliExecResponse> {
    if (this.waiters.length + this.duplicateWaiters >= 64) { this.admissions--; return rejectResponse(request, 'busy'); }
    this.duplicateWaiters++; let counted = true; let release: (() => void) | undefined; let timedOut = false;
    const controller = new AbortController(); const abort = () => controller.abort();
    const owner = this.own(request.authority.sessionId, request.authority.workerGeneration, controller);
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(0, deadline - Date.now()));
    request.signal?.addEventListener('abort', abort, { once: true }); if (request.signal?.aborted) abort();
    const active = { ...request, signal: controller.signal };
    let settled: BytedcliExecResponse | undefined;
    try {
      const result = await this.abortable(entry.promise, controller.signal);
      settled = result;
      this.duplicateWaiters--; counted = false;
      // Result source verification can itself touch the provider. Give it the
      // same quota/deadline as a fresh request, without re-dispatching business.
      release = await this.acquire(active); await this.abortable(owner.track(this.check(active)), controller.signal);
      if (entry.revalidate) {
        const current = await this.abortable(owner.track(entry.revalidate(controller.signal)), controller.signal);
        if (current) throw new BytedcliBrokerError(current);
      }
      await this.abortable(owner.track(this.check(active)), controller.signal);
      return result;
    } catch (error) {
      return rejectResponse(request, timedOut ? 'timeout' : errorCode(error), entry.identity ?? { kind: 'none' },
        !!entry.dispatched && isBytedcliWriteLike(request.operation.effect), settled?.upstream);
    } finally {
      if (counted) this.duplicateWaiters--; clearTimeout(timer);
      try { request.signal?.removeEventListener('abort', abort); }
      finally { owner.finish(() => { release?.(); this.admissions--; }); }
    }
  }
  private fits(request: BytedcliExecutionRequest): boolean {
    const session = this.sessions.get(request.authority.sessionId) ?? { reads: 0, writes: 0 };
    return this.running < 16 && (isBytedcliWriteLike(request.operation.effect)
      ? this.writes < 4 && session.writes < 1 : session.reads < 4);
  }
  private reserve(request: BytedcliExecutionRequest): () => void {
    const id = request.authority.sessionId; const session = this.sessions.get(id) ?? { reads: 0, writes: 0 };
    const write = isBytedcliWriteLike(request.operation.effect); this.running++; if (write) { this.writes++; session.writes++; } else session.reads++;
    this.sessions.set(id, session); let released = false;
    return () => {
      if (released) return; released = true; this.running--; if (write) { this.writes--; session.writes--; } else session.reads--;
      if (!session.reads && !session.writes) this.sessions.delete(id);
      for (let index = 0; index < this.waiters.length;) {
        const waiter = this.waiters[index]!;
        if (this.fits(waiter.request)) { this.waiters.splice(index, 1); waiter.cleanup(); waiter.resolve(this.reserve(waiter.request)); }
        else index++;
      }
    };
  }
  private async acquire(request: BytedcliExecutionRequest): Promise<() => void> {
    if (request.signal?.aborted) throw new BytedcliBrokerError('cancelled');
    if (this.fits(request)) return this.reserve(request);
    if (this.waiters.length >= 64) throw new BytedcliBrokerError('busy');
    return new Promise((resolveRelease, reject) => {
      const fail = (code: BytedcliExecErrorCode) => {
        const index = this.waiters.indexOf(waiter); if (index >= 0) this.waiters.splice(index, 1);
        waiter.cleanup(); reject(new BytedcliBrokerError(code));
      };
      const abort = () => fail('cancelled'); const timer = setTimeout(() => fail('busy'), 5000);
      const waiter: Waiter = { request, resolve: resolveRelease, reject, cleanup: () => { clearTimeout(timer); request.signal?.removeEventListener('abort', abort); } };
      this.waiters.push(waiter); request.signal?.addEventListener('abort', abort, { once: true });
      if (request.signal?.aborted) abort();
    });
  }
  private async executeOnce(request: BytedcliExecutionRequest, digest: string, entry: Entry, deadline: number): Promise<BytedcliExecResponse> {
    const controller = new AbortController(); let timeout = false; let dispatched = false;
    const owner = this.own(request.authority.sessionId, request.authority.workerGeneration, controller);
    void owner.cleanup.then(() => {
      entry.settled = true;
      if (entry.overflow) {
        const key = JSON.stringify([entry.tuple, request.requestId]);
        if (this.entries.get(key) === entry) this.entries.delete(key);
      }
    });
    entry.controller = controller;
    const abort = () => controller.abort(); request.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { timeout = true; controller.abort(); }, Math.max(0, deadline - Date.now()));
    const active = Object.freeze({ ...request, signal: controller.signal });
    let release: (() => void) | undefined; let root: string | undefined; let lease: BytedcliCredentialLease | undefined;
    let identity: BytedcliEffectiveIdentity = { kind: 'none' };
    let auditBase: Omit<BytedcliAuditRecord, 'phase'> = bytedcliExecutionAuditBase(request);
    let heldOutput = 0; let outputReleased = false; const started = Date.now();
    let stage = 'admission', stageStarted = started;
    const enterStage = (next: string) => { stage = next; stageStarted = Date.now(); };
    const bounded = <T>(promise: Promise<T>) => this.abortable(owner.track(promise), controller.signal);
    try {
      if (request.signal?.aborted) controller.abort();
      release = await this.acquire(active); await bounded(this.check(active));
      // A new tuple may retire cached old responses only after host authority
      // succeeds. Its initial asynchronous check is already owned and deduped.
      for (const [oldKey, old] of this.entries) {
        if (this.retirable(old, request.authority, entry.tuple)) {
          this.outputBytes -= old.outputBytes; this.entries.delete(oldKey);
        }
      }
      // At most the bounded admission set can provisionally exceed retained
      // cache capacity. Such entries remain deduped/owned during authorization,
      // never dispatch without room, and failed placeholders retire on cleanup.
      if (this.entries.size > 4096) throw new BytedcliBrokerError('busy');
      entry.overflow = false;
      const leaseRequest = { region: request.operation.region, actor: request.authority.actor, recheck: request.authority.recheck,
        signal: controller.signal, sessionId: request.authority.sessionId, botAppId: request.authority.botAppId,
        identityTurnId: request.authority.identityTurnId ?? request.authority.turnId };
      const dbRuntime = request.operation.requiredRuntime === 'db-cli' ? this.deps.dbRuntime : undefined;
      if (request.operation.requiredRuntime === 'db-cli' && (!dbRuntime || !dbRuntime.stillCurrent())) throw new BytedcliBrokerError('executor_unavailable');
      const pythonRuntime = request.operation.requiredRuntime === 'python3' ? this.deps.pythonRuntime : undefined;
      if (request.operation.requiredRuntime === 'python3' && (!pythonRuntime || !pythonRuntime.stillCurrent())) throw new BytedcliBrokerError('executor_unavailable');
      const officialPackRuntime = request.operation.execution === 'isolated-native' || request.operation.execution === 'audited-native'
        ? selectBytedcliOfficialPackRuntime(request.operation.argv, this.deps.officialPackRuntime) : undefined;
      const api = request.operation.execution === 'host-api' ? matchSkillApi(request.operation.argv, request.operation.stagedInputs.length ? {files:request.operation.stagedInputs.filter(i=>i.id!=='stdin').map(i=>({id:i.id,dataBase64:i.dataBase64})), ...(request.operation.stagedInputs.find(i=>i.id==='stdin') ? {stdinBase64:request.operation.stagedInputs.find(i=>i.id==='stdin')!.dataBase64} : {})} : undefined)?.descriptor : undefined;
      const git = request.operation.execution === 'host-git';
      if (git && !this.deps.hostGit) throw new BytedcliBrokerError('executor_unavailable');
      if (request.operation.execution === 'host-api' && (!api || !this.deps.hostApi)) throw new BytedcliBrokerError('executor_unavailable');
      const kind = executionIdentityOf(request);
      enterStage('credentials');
      if (api?.realm === 'gdpr') {
        if (!this.deps.leases.realm) throw new BytedcliBrokerError('region_auth_required');
        lease = await bounded(this.deps.leases.realm('gdpr', kind, leaseRequest));
        if (lease.realm !== 'gdpr') throw new BytedcliBrokerError('actor_identity_unverified');
      } else lease = await bounded(kind === 'machine' ? this.deps.leases.machine(leaseRequest) : this.deps.leases.actor(leaseRequest));
      entry.revalidate = lease.stillCurrent;
      if (lease.kind !== kind || !/^sha256:[A-Za-z0-9_-]+$/.test(lease.accountFingerprint)) throw new BytedcliBrokerError('actor_identity_unverified');
      identity = Object.freeze({ kind, accountFingerprint: lease.accountFingerprint });
      entry.identity = identity;
      auditBase = bytedcliExecutionAuditBase(request, lease);
      if (lease.region !== request.operation.region || !lease.jwt || lease.expiresAt <= Date.now()) throw new BytedcliBrokerError('region_auth_required');
      await bounded(this.check(active));
      enterStage('cli_discovery');
      const trustedCli = api ? undefined : await bounded(this.deps.trustedCli(controller.signal));
      if (trustedCli) assertBytedcliAuditedRelease(trustedCli.version);
      const cli = dbRuntime || pythonRuntime || officialPackRuntime ? Object.freeze({ ...trustedCli, dbRuntime, pythonRuntime, officialPackRuntime,
        stillCurrent: () => trustedCli!.stillCurrent() && (!dbRuntime || dbRuntime.stillCurrent()) && (!pythonRuntime || pythonRuntime.stillCurrent())
          && (!officialPackRuntime || officialPackRuntime.stillCurrent()) }) : trustedCli;
      enterStage('staging');
      ensureBytedcliPrivateDirectory(this.deps.privateRoot, this.deps.sync); root = mkdtempSync(join(this.deps.privateRoot, 'request-'));
      const home = join(root, 'home'); const cwd = join(root, 'cwd'); mkdirSync(home, { mode: 0o700 }); mkdirSync(cwd, { mode: 0o700 });
      const stage = (name: string, bytes: Buffer) => {
        const path = join(root!, name); const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { writeFileSync(fd, bytes); } finally { closeSync(fd); } return path;
      };
      let argv = [...request.operation.argv]; let inputBytes = 0;
      const isSlardarReceiptRead = request.operation.id === SLARDAR_CHAT_FOLLOW_UP_RECEIPTS_ID;
      let slardarQuery: { threadId: string; requestId?: string; runId?: string } | undefined;
      if (isSlardarReceiptRead) {
        const threadArg = argv.indexOf('--thread-id');
        const receiptArg = argv.indexOf('--follow-up-receipts');
        const runArg = argv.indexOf('--run-id');
        const threadId = threadArg >= 0 ? argv[threadArg + 1] : undefined;
        const requestId = receiptArg >= 0 ? argv[receiptArg + 1] : undefined;
        const runId = runArg >= 0 ? argv[runArg + 1] : undefined;
        if (!threadId || Boolean(requestId) === Boolean(runId) || api || git) {
          throw new BytedcliBrokerError('unsupported_operation');
        }
        slardarQuery = { threadId, requestId, runId };
        argv.splice(requestId ? receiptArg : runArg, 2, '--full');
      }
      for (let index = 0; index < request.operation.stagedInputs.length; index++) {
        const input = request.operation.stagedInputs[index]!;
        const bytes = decodeBytedcliBase64(input.dataBase64, request.operation.inputLimitBytes - inputBytes); inputBytes += bytes.length;
        // The extension is selected from the closed wire ID, never a host path.
        const extension = input.flag === '--attachment' ? '.' + input.id.slice(input.id.lastIndexOf('-') + 1) : '';
        argv[input.argvIndex] = stage(`input-${index}${extension}`, bytes);
      }
      if (entry.manual) argv=normalizeBytedcliDeclaredBooleanFlags(argv,entry.commandDeclarations??[]);
      auditBase = { ...auditBase, inputDigest: digest };
      enterStage('intent_audit');
      try { await bounded(this.deps.audit.append({ ...auditBase, phase: 'intent' })); }
      catch { throw new BytedcliBrokerError('audit_unavailable'); }
      enterStage('pre_dispatch_validation');
      await bounded(this.check(active)); const leaseCode = await bounded(lease.stillCurrent()); if (leaseCode) throw new BytedcliBrokerError(leaseCode);
      await bounded(this.check(active)); if (cli && !cli.stillCurrent()) throw new BytedcliBrokerError('executor_unavailable');
      const preDispatchConflict = this.findExecutionConflict(entry.execution, request.requestId, entry);
      if (preDispatchConflict) {
        if (preDispatchConflict.dispatched && isBytedcliWriteLike(preDispatchConflict.effect)) {
          const fenced = this.conflictResponse(request, preDispatchConflict);
          try { await bounded(this.deps.audit.append({ ...auditBase, phase: 'result', outcome: fenced.outcome,
            resultRevision: 2, success: false, dispatched: false, timestamp: new Date().toISOString(),
            errorCode: fenced.errorCode, ...(fenced.failureCode ? { failureCode: fenced.failureCode } : {}),
            durationMs: Date.now() - started, exitCode: 77 })); } catch { /* persisted intent remains authoritative */ }
          return fenced;
        }
        throw new BytedcliBrokerError('policy_changed');
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        timeout = true;
        controller.abort();
        throw new BytedcliBrokerError('timeout');
      }
      if (controller.signal.aborted) throw new BytedcliBrokerError('cancelled');
      const onDispatch = () => { dispatched = true; entry.dispatched = true; };
      const reserveOutput = (bytes: number) => {
        if (outputReleased || !Number.isSafeInteger(bytes) || bytes < 0) return false;
        if (this.outputBytes + bytes > GLOBAL_OUTPUT_LIMIT) return false;
        this.outputBytes += bytes; heldOutput += bytes; return true;
      };
      enterStage('execution');
      let jwtPath: string | undefined;
      let childWork;
      try {
        if (!api && !git) {
          jwtPath = stage('request.jwt', Buffer.from(lease.jwt));
          argv.unshift('--bytecloud-user-jwt-file', jwtPath);
        }
        if (git) {
          childWork = this.deps.hostGit!({ requestRoot: root, home, cwd, operation: request.operation, argv, cli: trustedCli!, lease, gitHost: request.authority.gitHost,
            signal: controller.signal, timeoutMs: remainingMs,
            outputLimitBytes: request.operation.outputLimitBytes, onDispatch, reserveOutput,
            recheck: async () => { await this.check(active); } });
        } else if (api) {
          childWork = this.deps.hostApi!({ requestRoot: root, home, cwd, descriptor: api, lease, signal: controller.signal,
            outputLimitBytes: request.operation.outputLimitBytes, onDispatch, reserveOutput });
        } else {
          const invocation = { executable: cli!.executable!, argv: [...(cli!.prefixArgs ?? []), ...argv], cwd,
            env: { ...bytedcliMinimalEnv(home, cwd, cli!.path!, this.deps.networkEnv), ...(dbRuntime ? { DB_CLI_BINARY: dbRuntime.executable } : {}),
              ...(officialPackRuntime ? { BYTECLOUD_OFFICIAL_PACK_PATH: officialPackRuntime.executable } : {}),
              ...(pythonRuntime ? { BYTEDCLI_MINDAI_PYTHON: pythonRuntime.executable, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' } : {}) }, signal: controller.signal,
            timeoutMs: remainingMs, outputLimitBytes: request.operation.outputLimitBytes,
            onDispatch, reserveOutput };
          const prepared = request.operation.execution === 'isolated-native' ? isolateBytedcliInvocation(invocation, cli! as BytedcliTrustedCli, root) : invocation;
          if (this.deps.run) onDispatch();
          childWork = (this.deps.run ?? runBoundedBytedcliChild)(prepared);
        }
      } catch (dispatchError) {
        if (jwtPath) { try { rmSync(jwtPath, { force: true }); } catch { /* private root cleanup follows */ } }
        throw dispatchError;
      }
      const trackedChild = jwtPath
        ? Promise.resolve(childWork).finally(() => { try { rmSync(jwtPath!, { force: true }); } catch { /* private root cleanup follows */ } })
        : childWork;
      const result = await bounded(trackedChild);
      outputReleased = true;
      enterStage('output_validation');
      const failureDiagnostics = result.exitCode !== 0 && !api && !git && argv.includes('--json')
        ? nativeFailureDiagnostics(result.stdout, argv.includes('--stream')) : undefined;
      if (result.exitCode !== 0 && (isSlardarReceiptRead
        || (isBytedcliWriteLike(request.operation.effect) && !(git && (result as GitPushHostResult).writeRejected)))) {
        throw new BytedcliBrokerError('upstream_failed', failureDiagnostics);
      }
      if (result.stdout.length + result.stderr.length > request.operation.outputLimitBytes) throw new BytedcliBrokerError('output_limit');
      if (heldOutput === 0) { // injected runners still obey the global budget
        heldOutput = result.stdout.length + result.stderr.length;
        if (this.outputBytes + heldOutput > GLOBAL_OUTPUT_LIMIT) { heldOutput = 0; throw new BytedcliBrokerError('output_limit'); }
        this.outputBytes += heldOutput;
      }
      await bounded(this.check(active)); const current = await bounded(lease.stillCurrent()); if (current) throw new BytedcliBrokerError(current);
      if (cli && !cli.stillCurrent()) throw new BytedcliBrokerError('executor_unavailable');
      const output = slardarQuery ? projectSlardarRunState(result.stdout, slardarQuery) : result.stdout;
      const stdout = redactBytedcliOutput(output, [lease.jwt]);
      const stderr = isSlardarReceiptRead ? Buffer.alloc(0) : redactBytedcliOutput(result.stderr, [lease.jwt]);
      if (stdout.length + stderr.length > request.operation.outputLimitBytes) throw new BytedcliBrokerError('output_limit');
      const upstream = failureDiagnostics && redactUpstreamDiagnostics(failureDiagnostics, [lease.jwt]);
      const response: BytedcliExecResponse = Object.freeze({ schema: BYTEDCLI_EXEC_SCHEMA, requestId: request.requestId,
        operationId: request.operation.id, effectiveIdentity: identity, outcome: result.exitCode === 0 ? 'completed' : 'failed',
        operationEffect: request.operation.effect,
        ...(entry.commandDeclarations ? {commandDeclarations:entry.commandDeclarations} : {}),
        stdoutBase64: stdout.toString('base64'), stderrBase64: stderr.toString('base64'), exitCode: Math.max(0, Math.min(255, result.exitCode)),
        ...(upstream ? { upstream } : {}),
        ...(result.exitCode !== 0 ? { errorCode: 'upstream_failed' as const } : {}) });
      enterStage('result_audit');
      try { await bounded(this.deps.audit.append({ ...auditBase, phase: 'result', outcome: response.outcome,
        resultRevision: 1, success: response.outcome === 'completed', dispatched, timestamp: new Date().toISOString(),
        durationMs: Date.now() - started, exitCode: response.exitCode, ...(response.errorCode ? { errorCode: response.errorCode } : {}),
        ...(upstream ? { upstream } : {}) })); }
      catch { throw new BytedcliBrokerError('audit_unavailable'); }
      enterStage('final_validation');
      await bounded(this.check(active)); const finalCode = await bounded(lease.stillCurrent()); if (finalCode) throw new BytedcliBrokerError(finalCode);
      const cachedBytes = Buffer.byteLength(response.stdoutBase64) + Buffer.byteLength(response.stderrBase64);
      if (this.outputBytes - heldOutput + cachedBytes > GLOBAL_OUTPUT_LIMIT) throw new BytedcliBrokerError('output_limit');
      this.outputBytes += cachedBytes - heldOutput; heldOutput = 0; entry.outputBytes = cachedBytes;
      return response;
    } catch (error) {
      const code = timeout ? 'timeout' : errorCode(error);
      if (code === 'timeout' || code === 'binding_changed') {
        // Closed metadata only: never argv, provider output or account fields.
        logger.warn('[bytedcli-executor] request failed', { requestFingerprint: bytedcliSafeFingerprint(request.requestId),
          operationId: request.operation.id, code, stage, durationMs: Date.now() - started,
          stageDurationMs: Date.now() - stageStarted, dispatched });
      }
      const unknown = dispatched && isBytedcliWriteLike(request.operation.effect);
      let upstream: BytedcliUpstreamDiagnostics | undefined;
      if (error instanceof BytedcliBrokerError && error.upstream) {
        upstream = redactUpstreamDiagnostics(error.upstream, [lease?.jwt ?? '']);
      }
      const response = rejectResponse(request, code, identity, unknown, upstream);
      if (auditBase) {
        try { await bounded(this.deps.audit.append({ ...auditBase, phase: 'result', outcome: response.outcome,
          resultRevision: 2, success: false, dispatched, timestamp: new Date().toISOString(),
          errorCode: response.errorCode, ...(response.failureCode ? { failureCode: response.failureCode } : {}),
          ...(response.upstream ? { upstream: response.upstream } : {}),
          durationMs: Date.now() - started, exitCode: 77 })); } catch { /* persisted intent remains authoritative */ }
      }
      return entry.commandDeclarations ? Object.freeze({...response,commandDeclarations:entry.commandDeclarations}) : response;
    } finally {
      try { controller.abort(); clearTimeout(timer); request.signal?.removeEventListener('abort', abort); }
      finally {
        owner.finish(() => {
          outputReleased = true;
          this.outputBytes -= heldOutput;
          heldOutput = 0;
          if (root) { try { rmSync(root, { recursive: true, force: true }); } catch { /* private root remains inaccessible to Agent */ } }
          release?.();
          this.admissions--;
        });
      }
    }
  }
}
