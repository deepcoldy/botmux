/**
 * Wire contract of the WeCom gateway's loopback control server
 * (src/im/wecom/gateway/gateway-control.ts): the routes it serves and the
 * request / response shapes its callers send and read. The server, the
 * Dashboard client (src/dashboard/wecom/gateway-control-client.ts) and the
 * other callers share these declarations; nothing here sends a request.
 *
 * Authentication is the server's business, not the contract's: every route
 * requires a literal loopback peer, a daemon-internal HMAC signature
 * (dashboard/daemon-internal-auth.ts) and the gateway's current instance id.
 *
 * The routes the Dashboard serves for the gateway are in ./dashboard-routes.ts.
 */
import { createHash } from 'node:crypto';
import type { ScheduledTask } from '../../../types.js';
import type { ScheduleRunLogEntry } from '../../../services/schedule-run-log-store.js';
import type { NativeTerminalRequest } from './dashboard-routes.js';

/**
 * Routes of the gateway control server. Every route is POST. Typed as plain
 * strings (not `as const`) so the server can test `req.url` against a list.
 */
export const WECOM_GATEWAY_CONTROL_PATHS: Readonly<Record<'sessionControl' | 'peer' | 'terminalAuthorize' | 'onboardingTips' | 'schedules', string>> = {
  /** Dashboard: one session control operation (WecomSessionControlRequest). */
  sessionControl: '/__wecom/session-control',
  /** Another gateway: a native peer request. Not bound to a core identity. */
  peer: '/__wecom/peer',
  /** Dashboard: authorize one native terminal browser. Not bound to a core identity. */
  terminalAuthorize: '/__wecom/terminal-authorize',
  /** Dashboard: one fixed private greeting after a new connection is ready. */
  onboardingTips: '/__wecom/onboarding-tips',
  /** Dashboard: manage only this gateway's own native schedules. */
  schedules: '/__wecom/schedules',
};

/** The config id alone identifies a file. Replacing its bot or managed core
 * must invalidate an editor already open in the Dashboard. */
export function wecomScheduleConnectionId(configId: string, botId: string, coreIdentity: string): string {
  return createHash('sha256').update(JSON.stringify([configId, botId, coreIdentity])).digest('hex');
}

export type WecomScheduleTask = Pick<ScheduledTask,
  'id' | 'name' | 'prompt' | 'schedule' | 'parsed' | 'enabled' | 'chatId' | 'createdAt'
  | 'nextRunAt' | 'lastStatus' | 'lastRunId' | 'lastRunAt' | 'lastError' | 'disabledReason' | 'runStats'> & {
    revision: string;
    onceFinished?: boolean;
  };

export interface WecomScheduleBot {
  connectionId: string;
  name: string;
  groups: { chatId: string; name: string }[];
  tasks: WecomScheduleTask[];
  timeZone: string;
}

export interface WecomScheduleRequest {
  action: 'list' | 'create' | 'update' | 'pause' | 'resume' | 'delete' | 'logs' | 'run';
  id?: string;
  name?: string;
  schedule?: string;
  prompt?: string;
  chatId?: string;
  /** Stable for one new draft, including retries after a lost response. */
  createRequestId?: string;
  /** Definition seen when opening the editor or requesting a manual run. */
  expectedRevision?: string;
  /** Only sent after the operator confirms a possibly delivered run. */
  confirmRunId?: string;
  limit?: number;
  offset?: number;
}

/** No host paths, run-as identities or transport settings cross this boundary. */
export function isWecomScheduleRequest(value: unknown): value is WecomScheduleRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { action, id } = value as Record<string, unknown>;
  if (typeof action !== 'string' || !['list', 'create', 'update', 'pause', 'resume', 'delete', 'logs', 'run'].includes(action)) {
    return false;
  }
  if (action !== 'list' && action !== 'create' && (typeof id !== 'string' || !id)) return false;
  if (action === 'create' && !Object.hasOwn(value, 'createRequestId')) return false;
  const needsRevision = action === 'update' || action === 'run';
  if (needsRevision && !Object.hasOwn(value, 'expectedRevision')) return false;
  return Object.entries(value).every(([key, field]) => {
    if (key === 'action') return true;
    if (key === 'id') return action !== 'list' && action !== 'create' && typeof field === 'string';
    if (key === 'createRequestId') return action === 'create' && typeof field === 'string' && /^[a-f0-9]{32}$/.test(field);
    if (key === 'expectedRevision') return needsRevision && typeof field === 'string' && /^[a-f0-9]{64}$/.test(field);
    if (key === 'confirmRunId') return action === 'run' && typeof field === 'string' && field.length > 0 && field.length <= 128;
    if (key === 'limit' || key === 'offset') return action === 'logs' && Number.isSafeInteger(field) && field >= 0;
    return (action === 'create' || action === 'update')
      && ['name', 'schedule', 'prompt', 'chatId'].includes(key) && typeof field === 'string';
  });
}

export type WecomScheduleResult =
  | ({ ok: true; task?: WecomScheduleTask; logs?: ScheduleRunLogEntry[]; total?: number; hasMore?: boolean }
      & Partial<Pick<WecomScheduleBot, 'tasks' | 'groups' | 'timeZone'>>)
  | { ok: false; error: string };

export interface WecomScheduleControlRequest {
  instanceId: string;
  coreIdentity: string;
  expectedCoreBootId: string;
  connectionId: string;
  request: WecomScheduleRequest;
}

/** The ready instance and managed core proven by the onboarding health check. */
export interface WecomGatewayTarget {
  port: number;
  instanceId: string;
  coreIdentity: string;
}

/** No free-form message or destination. The gateway checks its sole owner against the pairing proof. */
export interface WecomOnboardingTipsRequest {
  instanceId: string;
  coreIdentity: string;
  ownerHash: string;
}

/** Session control operations the gateway accepts on `sessionControl`. */
export type WecomSessionOperation = 'interrupt' | 'close' | 'archive' | 'delete' | 'restart' | 'resume' | 'suspend';

/**
 * `sessionControl` response body: HTTP 200 when `ok`, 409 otherwise.
 *
 * `rejected` is a definite refusal: the core answered that the session is no
 * longer active (`error: 'session_not_active'`), so nothing happened and the
 * gateway holds no lock on it. `uncertain` means the outcome is not known.
 */
export interface WecomControlResult {
  ok: boolean;
  status: 'completed' | 'uncertain' | 'pending' | 'rejected';
  error?: string;
}

/** `sessionControl` request body. */
export interface WecomSessionControlRequest {
  instanceId: string;
  coreIdentity: string;
  sessionId: string;
  operation: WecomSessionOperation;
  requestId: string;
  expectedGeneration?: string;
  expectedCoreBootId?: string;
}

/** `terminalAuthorize` request body: one native terminal request, addressed to the gateway instance. */
export interface WecomTerminalAuthorizeRequest extends NativeTerminalRequest {
  instanceId: string;
  /** The Dashboard sends it; this route does not check it (see the paths above). */
  coreIdentity?: string;
}

/**
 * `terminalAuthorize` response body (HTTP 200): whether the gateway allows the
 * request right now, and the epoch of the state that decision was made under —
 * a later answer with another epoch means the decision may have changed.
 */
export interface WecomTerminalAuthorization {
  allowed: boolean;
  epoch: string;
}
