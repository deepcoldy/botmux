import { isInternalTaskAuthorityContext } from '../services/internal-task-authority.js';
import { isWebhookCredentialTurn } from '../core/workflow-event-turn.js';
import { loopbackFetchImpl } from '../core/loopback-fetch.js';
import { isBytedcliIdentityRegion, type BytedcliIdentityRegion } from '../platform/bytedcli-grant-regions.js';
import { GRANT_ROUTE_CLIENT_TIMEOUT_MS } from '../platform/credential-grant-budget.js';
import { findOnlineDaemon, parseDaemonIpcPort } from '../utils/daemon-discovery.js';
import { IDENTITY_ROUTE_TOOLS } from '../services/trigger-user-auth.js';
import { isCliExecutionInfo, type CliExecutionInfo } from '../core/cli-execution-mode.js';
import { sessionAccessKeyHeader } from '../core/lark-tool-binding.js';

export const CURRENT_EXECUTION_SCHEMA = 'botmux.current-execution.v1' as const;
export const CURRENT_EXECUTION_ROUTE = '/api/current-execution';

/** How the executing turn came to exist (see core/turn-origin.ts). Kept as a
 *  literal list here so the CLI bundle does not import daemon modules. */
export const CURRENT_EXECUTION_ORIGINS = ['im', 'dispatch', 'schedule', 'trigger', 'recovery', 'unknown'] as const;
export type CurrentExecutionOrigin = typeof CURRENT_EXECUTION_ORIGINS[number];
export const CURRENT_EXECUTION_TRIGGER_SOURCES = ['webhook', 'ui', 'workflow', 'schedule', 'vc_meeting', 'headless'] as const;

/** Request opt-in for the origin fields. A daemon that predates them ignores
 *  the key and answers without them; a CLI that predates them never asks, and
 *  so keeps receiving exactly the fields its strict key check accepts. */
export const CURRENT_EXECUTION_ORIGIN_FIELD = 'origin' as const;
export const CURRENT_EXECUTION_CLI_FIELD = 'cli' as const;
export const CURRENT_EXECUTION_GIT_WEBHOOK_FIELD = 'git-webhook' as const;

export interface CurrentExecutionDocument {
  schema: typeof CURRENT_EXECUTION_SCHEMA;
  status: 'verified';
  larkAppId: string;
  sessionId: string;
  chatId: string;
  turnId: string;
  workerGeneration: number;
  dispatchAttempt?: number;
  identityTurnId?: string;
  /** Present when the caller asked for it and the daemon supports it. */
  origin?: CurrentExecutionOrigin;
  /** Only with origin `schedule`. */
  scheduleTaskId?: string;
  /** Only with origin `trigger`. */
  triggerSource?: typeof CURRENT_EXECUTION_TRIGGER_SOURCES[number];
  /** 仅在请求 cli 字段时返回；来自实际 worker 启动报告。 */
  cliExecution?: CliExecutionInfo;
}

const identifier = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= 256 && !/[\u0000-\u0020\u007f]/.test(value);
const positive = (value: unknown): value is number => typeof value === 'number'
  && Number.isSafeInteger(value) && value > 0;

export function isCurrentExecutionDocument(value: unknown): value is CurrentExecutionDocument {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const d = value as Record<string, unknown>;
  return d.schema === CURRENT_EXECUTION_SCHEMA && d.status === 'verified'
    && ['larkAppId', 'sessionId', 'chatId', 'turnId'].every(key => identifier(d[key]))
    && positive(d.workerGeneration)
    && (d.dispatchAttempt === undefined || positive(d.dispatchAttempt))
    && (d.identityTurnId === undefined || identifier(d.identityTurnId))
    && (d.origin === undefined
      || (CURRENT_EXECUTION_ORIGINS as readonly unknown[]).includes(d.origin))
    // The detail fields only ever accompany their own origin.
    && (d.scheduleTaskId === undefined || (d.origin === 'schedule' && identifier(d.scheduleTaskId)))
    && (d.origin !== 'schedule' || identifier(d.scheduleTaskId))
    && (d.triggerSource === undefined
      || (d.origin === 'trigger'
        && (CURRENT_EXECUTION_TRIGGER_SOURCES as readonly unknown[]).includes(d.triggerSource)))
    && (d.origin !== 'trigger' || d.triggerSource !== undefined)
    && (d.cliExecution === undefined || isCliExecutionInfo(d.cliExecution))
    && Object.keys(d).every(key => ['schema', 'status', 'larkAppId', 'sessionId', 'chatId',
      'turnId', 'workerGeneration', 'dispatchAttempt', 'identityTurnId',
      'origin', 'scheduleTaskId', 'triggerSource', 'cliExecution'].includes(key));
}

export function parseCurrentExecutionArgs(args: string[]): boolean {
  return (args.length === 2 || args.length === 3 && args[2] === '--cli')
    && args[0] === 'current' && args[1] === '--json';
}

/** Routing comes from the existing ancestor resolver. The daemon derives the
 * execution from its live socket peer; no spawn-time turn or capability is sent. */
export async function resolveCurrentExecution(options: {
  ipcPort: number;
  sessionId: string;
  larkAppId: string;
  fetchImpl?: typeof fetch;
  includeCli?: boolean;
}): Promise<CurrentExecutionDocument> {
  if (!Number.isSafeInteger(options.ipcPort) || options.ipcPort <= 0 || options.ipcPort > 65535
    || !identifier(options.sessionId) || !identifier(options.larkAppId)) {
    throw new Error('current_execution_route_unavailable');
  }
  const response = await (options.fetchImpl ?? loopbackFetchImpl)(
    `http://127.0.0.1:${options.ipcPort}${CURRENT_EXECUTION_ROUTE}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: options.sessionId, fields: [CURRENT_EXECUTION_ORIGIN_FIELD,
        ...(options.includeCli ? [CURRENT_EXECUTION_CLI_FIELD] : [])] }),
      redirect: 'error', signal: AbortSignal.timeout(5000),
    },
  );
  const body: unknown = await response.json();
  if (!response.ok || !isCurrentExecutionDocument(body)
    || body.sessionId !== options.sessionId || body.larkAppId !== options.larkAppId) {
    throw new Error('current_execution_unverified');
  }
  return body;
}

/** Ask only which execution the Git caller belongs to. No credential is returned. */
export async function resolveGitWebhookTurn(options: {
  ipcPort: number; sessionId: string; larkAppId: string;
}): Promise<string> {
  const ipcPort = parseDaemonIpcPort(findOnlineDaemon(options.larkAppId)?.ipcPort) ?? options.ipcPort;
  if (!Number.isSafeInteger(ipcPort) || ipcPort <= 0 || ipcPort > 65535
    || !identifier(options.sessionId) || !identifier(options.larkAppId)) throw new Error('git_execution_unverified');
  const response = await loopbackFetchImpl(`http://127.0.0.1:${ipcPort}${CURRENT_EXECUTION_ROUTE}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: options.sessionId, fields: [CURRENT_EXECUTION_GIT_WEBHOOK_FIELD] }),
    redirect: 'error', signal: AbortSignal.timeout(2000),
  });
  const body = await response.json() as { sessionId?: unknown; larkAppId?: unknown; gitTurn?: unknown } | null;
  if (!response.ok || body?.sessionId !== options.sessionId || body.larkAppId !== options.larkAppId
    || !identifier(body.gitTurn) || (body.gitTurn !== 'legacy' && !isWebhookCredentialTurn(body.gitTurn))) {
    throw new Error('git_execution_unverified');
  }
  return body.gitTurn;
}

export const CURRENT_EXECUTION_IDENTITY_SCHEMA = 'botmux.current-execution-identity.v1' as const;
export const CURRENT_EXECUTION_IDENTITY_ROUTE = '/api/current-execution-identity';

const IDENTITY_TOOLS = IDENTITY_ROUTE_TOOLS;
type IdentityToolName = typeof IDENTITY_TOOLS[number];
const identityTool = (value: unknown): value is IdentityToolName =>
  typeof value === 'string' && (IDENTITY_TOOLS as readonly string[]).includes(value);

export interface CurrentExecutionIdentityDocument {
  schema: typeof CURRENT_EXECUTION_IDENTITY_SCHEMA;
  status: 'verified';
  larkAppId: string;
  sessionId: string;
  tool: typeof IDENTITY_TOOLS[number];
  /** Turn whose identity is being served; always present in a verified reply. */
  identityTurnId: string;
  /** Rendered env assignment body the wrapper evals. Bounded: an identity is a
   *  couple of quoted values plus (for a denial) its human-readable message. */
  env: string;
}

export function isCurrentExecutionIdentityDocument(value: unknown): value is CurrentExecutionIdentityDocument {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const d = value as Record<string, unknown>;
  return d.schema === CURRENT_EXECUTION_IDENTITY_SCHEMA && d.status === 'verified'
    && identifier(d.larkAppId) && identifier(d.sessionId) && identityTool(d.tool)
    && identifier(d.identityTurnId)
    && typeof d.env === 'string' && d.env.length > 0 && d.env.length <= 16_384
    && Object.keys(d).every(key => ['schema', 'status', 'larkAppId', 'sessionId', 'tool',
      'identityTurnId', 'env'].includes(key));
}

/** Which step of the identity fetch refused. Daemon-sent values first (wire
 *  protocol of `/api/current-execution-identity`), then the ones this client
 *  determines itself. Anything else a newer daemon sends maps to `unspecified`. */
export const IDENTITY_REFUSAL_REASONS = [
  // daemon: before the caller's lineage is proven
  'invalid_request', 'peer_unresolved', 'peer_scan_timeout', 'lineage_unproven',
  // daemon: caller proven, the session's identity model is not `proven`
  'identity_decision_missing', 'identity_decision_conflict', 'identity_model_single',
  // daemon: caller proven, no identity material for the turn (HTTP 404)
  'identity_material_unavailable',
  'bytecloud_grant_unavailable', 'bytecloud_grant_denied', 'bytecloud_region_authorization_required',
  'codebase_grant_authorization_required',
  'lark_grant_unavailable', 'lark_grant_denied',
  // daemon: caller proven, BOTMUX_AS names nobody who spoke in this turn / cannot name anyone here
  'as_not_speaker', 'as_unavailable',
  // client side
  'invalid_invocation', 'daemon_unreachable', 'daemon_timeout', 'response_mismatch', 'unspecified',
] as const;
export type IdentityRefusalReason = typeof IDENTITY_REFUSAL_REASONS[number];

/** A refused identity fetch. `message` stays the stable error code
 *  (`current_execution_unverified`, `identity_material_unavailable`,
 *  `current_execution_route_unavailable`); `reason` names the failing step. */
export class CurrentExecutionIdentityError extends Error {
  readonly authorizeUrl?: string;
  constructor(
    readonly code: string,
    readonly reason: IdentityRefusalReason,
    options?: { cause?: unknown; authorizeUrl?: string },
  ) {
    super(code, options);
    this.name = 'CurrentExecutionIdentityError';
    if (options?.authorizeUrl) this.authorizeUrl = options.authorizeUrl;
  }
}

function refusalReason(body: unknown): IdentityRefusalReason {
  const reason = body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>).reason : undefined;
  return typeof reason === 'string' && (IDENTITY_REFUSAL_REASONS as readonly string[]).includes(reason)
    ? reason as IdentityRefusalReason : 'unspecified';
}

const AUTHORIZE_URL_REASONS = new Set<IdentityRefusalReason>([
  'bytecloud_region_authorization_required',
  'codebase_grant_authorization_required',
]);

/** Accept only a generic, token-free http(s) credentials page URL on the two
 *  platform re-authorization refusal reasons. */
function refusalAuthorizeUrl(body: unknown, reason: IdentityRefusalReason): string | undefined {
  if (!AUTHORIZE_URL_REASONS.has(reason)) return undefined;
  const raw = body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>).authorizeUrl : undefined;
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    const parsed = new URL(raw);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

/** Fetch the identity env BODY for the tool, proven by loopback process
 *  lineage. Distinct failures (CurrentExecutionIdentityError):
 *  - current_execution_route_unavailable: bad local arguments
 *  - current_execution_unverified: refused (403) or unreachable; `reason` says
 *    whether the caller's lineage, the session's identity model, the daemon
 *    connection or the response failed
 *  - identity_material_unavailable: lineage proven, but no identity is
 *    published for this turn/tool (GC, daemon restart, not prepared)
 */
export async function resolveCurrentExecutionIdentity(options: {
  ipcPort: number;
  sessionId: string;
  larkAppId: string;
  tool: string;
  /** `BOTMUX_AS`: the speaker of the current turn this call runs as. */
  as?: string;
  region?: BytedcliIdentityRegion;
  /** A bytedcli Codebase subcommand uses the Codebase JWT instead of ByteCloud. */
  codebase?: true;
  /** The Git helper or Bits Codebase command needs an exchanged Webhook token. */
  needsCodebase?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<CurrentExecutionIdentityDocument> {
  if (!Number.isSafeInteger(options.ipcPort) || options.ipcPort <= 0 || options.ipcPort > 65535
    || !identifier(options.sessionId) || !identifier(options.larkAppId)
    || !identityTool(options.tool)
    || (options.needsCodebase !== undefined && (options.needsCodebase !== true || (options.tool !== 'bytedcli' && options.tool !== 'bitscli')))
    || (options.region !== undefined && (options.tool !== 'bytedcli' || !isBytedcliIdentityRegion(options.region)))
    || (options.codebase !== undefined && (options.tool !== 'bytedcli' || options.codebase !== true || options.region !== undefined))) {
    throw new CurrentExecutionIdentityError('current_execution_route_unavailable', 'invalid_invocation');
  }
  let response: Response;
  try {
    // Discovery updates routing after daemon restart. It never supplies turn
    // authority: the destination still attests the actual socket process.
    const ipcPort = options.fetchImpl ? options.ipcPort
      : parseDaemonIpcPort(findOnlineDaemon(options.larkAppId)?.ipcPort) ?? options.ipcPort;
    // The route may wait on a platform grant still in flight (or re-ask for
    // one) before answering; giving up sooner would refuse the tool call while
    // the credentials are on their way.
    response = await (options.fetchImpl ?? loopbackFetchImpl)(
      `http://127.0.0.1:${ipcPort}${CURRENT_EXECUTION_IDENTITY_ROUTE}`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...sessionAccessKeyHeader(options.sessionId) },
        body: JSON.stringify({
          sessionId: options.sessionId, tool: options.tool,
          ...(options.as ? { as: options.as } : {}),
          ...(options.region ? { region: options.region } : {}),
          ...(options.codebase ? { codebase: true } : {}),
          ...(options.needsCodebase ? { needsCodebase: true } : {}),
        }),
        redirect: 'error', signal: AbortSignal.timeout(GRANT_ROUTE_CLIENT_TIMEOUT_MS),
      },
    );
  } catch (error) {
    // Network reachability failures are indistinguishable here from a refused
    // connection; fail closed. A loopback-isolated sandbox is rendered into
    // the single model upstream and never reaches this code.
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new CurrentExecutionIdentityError('current_execution_unverified',
      timedOut ? 'daemon_timeout' : 'daemon_unreachable', { cause: error });
  }
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 404) {
    throw new CurrentExecutionIdentityError('identity_material_unavailable', 'identity_material_unavailable');
  }
  if (!response.ok) {
    const reason = refusalReason(body);
    const authorizeUrl = refusalAuthorizeUrl(body, reason);
    throw new CurrentExecutionIdentityError('current_execution_unverified', reason,
      authorizeUrl ? { authorizeUrl } : undefined);
  }
  if (!isCurrentExecutionIdentityDocument(body)
    || body.sessionId !== options.sessionId || body.larkAppId !== options.larkAppId
    || body.tool !== options.tool) {
    throw new CurrentExecutionIdentityError('current_execution_unverified', 'response_mismatch');
  }
  return body;
}

/** Separate opt-in endpoint: old execution-document parsers reject unknown fields.
 * The daemon resolves the socket peer's current worker, never an actor in body. */
export const CURRENT_INTERNAL_TASK_AUTHORITY_SCHEMA = 'botmux.current-internal-task-authority.v1' as const;
export const CURRENT_INTERNAL_TASK_AUTHORITY_ROUTE = '/api/current-internal-task-authority';
export type CurrentInternalTaskAuthorityDocument = {
  schema: typeof CURRENT_INTERNAL_TASK_AUTHORITY_SCHEMA;
  larkAppId: string; sessionId: string; turnId: string; workerGeneration: number;
} & ({ status: 'ordinary' } | { status: 'internal'; authority: import('../services/internal-task-authority.js').InternalTaskAuthorityContext });
export function isCurrentInternalTaskAuthorityDocument(value: unknown): value is CurrentInternalTaskAuthorityDocument {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const d = value as Record<string, unknown>;
  if (d.schema !== CURRENT_INTERNAL_TASK_AUTHORITY_SCHEMA || !identifier(d.larkAppId) || !identifier(d.sessionId)
    || !identifier(d.turnId) || !positive(d.workerGeneration)) return false;
  if (d.status === 'ordinary') return Object.keys(d).every(key => ['schema', 'status', 'larkAppId', 'sessionId', 'turnId', 'workerGeneration'].includes(key));
  if (d.status !== 'internal' || !isInternalTaskAuthorityContext(d.authority)
    || !Object.keys(d).every(key => ['schema', 'status', 'larkAppId', 'sessionId', 'turnId', 'workerGeneration', 'authority'].includes(key))) return false;
  return d.authority.status === 'blocked' || (d.authority.executor.appId === d.larkAppId
    && d.authority.executor.sessionId === d.sessionId && d.authority.executor.turnId === d.turnId
    && d.authority.executor.workerGeneration === d.workerGeneration);
}
export async function resolveCurrentInternalTaskAuthority(options: {
  ipcPort: number; sessionId: string; larkAppId: string; fetchImpl?: typeof fetch;
}): Promise<CurrentInternalTaskAuthorityDocument> {
  if (!Number.isSafeInteger(options.ipcPort) || options.ipcPort <= 0 || options.ipcPort > 65535
    || !identifier(options.sessionId) || !identifier(options.larkAppId)) throw new Error('internal_task_execution_unverified');
  const response = await (options.fetchImpl ?? loopbackFetchImpl)(`http://127.0.0.1:${options.ipcPort}${CURRENT_INTERNAL_TASK_AUTHORITY_ROUTE}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: options.sessionId }),
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  const body: unknown = await response.json();
  if (!response.ok || !isCurrentInternalTaskAuthorityDocument(body) || body.sessionId !== options.sessionId || body.larkAppId !== options.larkAppId) {
    throw new Error('internal_task_execution_unverified');
  }
  // Blocked is intentionally preserved, not collapsed into ordinary or a retry
  // against another identity provider. Only the trusted host may say ordinary.
  return body;
}

/** Separate opt-in CLI contract consumed by identity adapters. Failed proofs are
 * machine-readable denials, never a request to try a different default actor. */
export async function cmdCurrentInternalExecution(args: string[], context: () => { ipcPort: number; sessionId: string; larkAppId: string },
  options: { fetchImpl?: typeof fetch; write?: (text: string) => void } = {}): Promise<number> {
  const write = options.write ?? (text => { process.stdout.write(text); });
  try {
    if (args.length !== 2 || args[0] !== 'internal' || args[1] !== '--json') throw new Error('invalid_internal_execution_args');
    const document = await resolveCurrentInternalTaskAuthority({ ...context(), fetchImpl: options.fetchImpl });
    write(`${JSON.stringify(document)}\n`);
    return document.status === 'internal' && document.authority.status === 'blocked' ? 2 : 0;
  } catch {
    write(`${JSON.stringify({ schema: CURRENT_INTERNAL_TASK_AUTHORITY_SCHEMA, status: 'blocked', error: 'internal_task_execution_unverified' })}\n`);
    return 2;
  }
}
