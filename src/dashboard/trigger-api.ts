import { type VerifiedWebhookUser } from '../platform/webhook-user.js';
import { requiresTemplateProtocol } from '../core/agent-template-selector.js';
import { webhookCredentialProofHeader, webhookChatScopeHeader } from '../platform/webhook-user.js';
import type { ConnectorAgent } from '../core/agent-template-selector.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { TriggerRequest, TriggerResponse, WebhookWorkingDirAuthority } from '../services/trigger-types.js';
import { hasTriggerHostOption, hasTriggerIdentityClaim, validateTriggerRequest, WEBHOOK_WORKING_DIR_HEADER } from '../services/trigger-types.js';
import {
  appendTriggerLog,
  type TriggerLogRequest,
  type TriggerLogTarget,
} from '../services/trigger-log-store.js';
import {
  PEER_FORWARD_EXECUTED_REPLICA_HEADER,
  PEER_FORWARD_FORWARDED_HEADER,
} from '../services/durable-peer-forward.js';
import type { TriggerPeerRouter } from './trigger-peer-routing.js';
import { jsonRes } from './http.js';
import { logger } from '../utils/logger.js';

const MAX_TRIGGER_BODY_BYTES = 512 * 1024;

export async function readJsonBodyWithLimit<T = unknown>(
  req: IncomingMessage,
  maxBytes: number = MAX_TRIGGER_BODY_BYTES,
): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const b = c as Buffer;
    total += b.length;
    if (total > maxBytes) throw new Error('body_too_large');
    chunks.push(b);
  }
  if (chunks.length === 0) return {} as T;
  return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
}

export function newTriggerId(): string {
  return `trg_${randomUUID()}`;
}

export type TriggerApiDeps = {
  proxyToDaemon: (larkAppId: string, daemonPath: string, init: RequestInit) => Promise<Response>;
  peerRouter?: TriggerPeerRouter;
};

export type TriggerDispatchLogContext = {
  createdAt?: string;
  startedAtMs?: number;
  requestId?: string;
  request?: TriggerLogRequest;
  target?: TriggerLogTarget;
};

export async function queryTriggerResult(
  botId: string,
  sessionId: string,
  deps: TriggerApiDeps,
  triggerId?: string,
): Promise<{ status: number; body: TriggerResponse }> {
  const suffix = triggerId ? `?triggerId=${encodeURIComponent(triggerId)}` : '';
  let upstream: Response;
  try {
    const remote = await deps.peerRouter?.queryTriggerResult({ sessionId, triggerId, expectedBotId: botId });
    upstream = remote ? new Response(remote.bodyText, { status: remote.status }) : await deps.proxyToDaemon(botId, `/api/sessions/${encodeURIComponent(sessionId)}/trigger-result${suffix}`, {
      method: 'GET',
    });
  } catch (error: any) {
    return {
      status: 502,
      body: {
        ok: false,
        triggerId: triggerId ?? newTriggerId(),
        errorCode: 'daemon_offline',
        error: error?.message ?? 'target daemon is unavailable',
      },
    };
  }
  const text = await upstream.text();
  let parsed: TriggerResponse;
  try {
    parsed = JSON.parse(text) as TriggerResponse;
  } catch {
    parsed = {
      ok: false,
      triggerId: newTriggerId(),
      error: `non-json upstream response (${upstream.status})`,
      errorCode: 'trigger_failed',
    };
  }
  // Legacy-consumer adapter: the daemon's four-state trigger-result returns
  // `ok:true` + HTTP 200 for terminal `failed`/`not_found` (task state lives in
  // `.state`). Existing webhook async pollers + audit logging predate `.state`
  // and branch on BOTH `ok` AND the HTTP status — the pre-four-state baseline was
  // `404 + ok:false` for a missing session. Leaving `200 + ok:true` here would
  // record a failed/lost task as `completed` AND break clients that switch on
  // status. So for THIS webhook path we restore the legacy shape: `ok:false` plus
  // a non-200 status (not_found→404, matching the old session_not_found; failed→
  // 404 too, since to a legacy poller "terminated with no output" is equally "no
  // result to fetch"). `.state` is preserved for consumers that have adopted it.
  // The new four-state contract (raw dashboard proxy → task-runner callers) does
  // NOT pass through queryTriggerResult and is therefore unaffected.
  let status = upstream.status;
  if (parsed.ok && (parsed.state === 'failed' || parsed.state === 'not_found')) {
    parsed = { ...parsed, ok: false };
    if (status === 200) status = 404;
  }
  return { status, body: parsed };
}

export async function dispatchTriggerRequest(
  body: TriggerRequest,
  deps: TriggerApiDeps,
  logContext?: TriggerDispatchLogContext,
  webhookUser?: VerifiedWebhookUser,
  connectorAgent?: ConnectorAgent,
  webhookWorkingDir: WebhookWorkingDirAuthority = false,
): Promise<{ status: number; body: TriggerResponse }> {
  // Both turn and workflow are proxied by botId to the owning daemon. Requests
  // carrying host-only fields use /api/trigger/host, and requests carrying
  // actorUnionId use /api/trigger/owner-union, so older daemons 404 rather than
  // silently dropping them; the daemon IPC handler dispatches turn vs workflow.
  const botId = body.target.botId;
  if (!botId) {
    return {
      status: 400,
      body: { ok: false, errorCode: 'target_required', error: `${body.target.kind} target requires target.botId` },
    };
  }

  const hasEnv = body.options?.env !== undefined;
  const hostFields = body.runAs !== undefined || body.options?.workingDir !== undefined || hasEnv;
  const ownerUnion = body.actorUnionId !== undefined;
  const webhookWorkingDirMarked = webhookWorkingDir === true || typeof webhookWorkingDir === 'object';
  const deferredWebhookWorkingDir = typeof webhookWorkingDir === 'object' ? webhookWorkingDir : undefined;
  // This route is deliberately new: an older daemon must 404 instead of
  // accepting a webhook directory through the pre-existing generic host route
  // and silently dropping the existing-session conflict check.
  const webhookWorkingDirRoute = !webhookUser && !ownerUnion && body.actor !== 'owner'
    && (deferredWebhookWorkingDir !== undefined || (webhookWorkingDirMarked && !connectorAgent));
  let daemonPath = '/api/trigger';
  if (webhookUser) daemonPath = '/api/trigger/webhook-user';
  else if (ownerUnion) daemonPath = '/api/trigger/owner-union';
  else if (webhookWorkingDirRoute) daemonPath = '/api/trigger/webhook-working-dir';
  else if (hostFields) daemonPath = '/api/trigger/host';
  else if (body.actor === 'owner') daemonPath = '/api/trigger/owner';
  if (connectorAgent && !webhookWorkingDirRoute) daemonPath = webhookUser ? '/api/trigger/webhook-user-agent' : '/api/trigger/webhook-agent';
  if (requiresTemplateProtocol(connectorAgent) && !webhookWorkingDirRoute) daemonPath = webhookUser ? '/api/trigger/webhook-user-template' : '/api/trigger/webhook-template';
  const trigger = webhookUser ? { ...body, runAs: webhookUser.email, payloadTrusted: undefined } : body;
  let upstream: Response;
  try {
    upstream = await deps.proxyToDaemon(botId, daemonPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(webhookUser?.chatScope !== undefined ? { [webhookChatScopeHeader]: JSON.stringify(webhookUser.chatScope) } : {}),
        ...(webhookUser?.credentialProof ? { [webhookCredentialProofHeader]: webhookUser.credentialProof } : {}),
        ...(webhookWorkingDirMarked ? { [WEBHOOK_WORKING_DIR_HEADER]: '1' } : {}),
      },
      // Connector configuration and deferred directory authority travel outside
      // the public request and its durable retry hash.
      body: JSON.stringify(connectorAgent
        ? { trigger, agent: connectorAgent, ...(deferredWebhookWorkingDir ? { webhookWorkingDir: deferredWebhookWorkingDir } : {}) }
        : webhookWorkingDirRoute
          ? { trigger, ...(deferredWebhookWorkingDir ? { webhookWorkingDir: deferredWebhookWorkingDir } : {}) }
          : trigger),
    });
  } catch (error: any) {
    upstream = new Response(JSON.stringify({
      ok: false,
      triggerId: newTriggerId(),
      errorCode: 'daemon_offline',
      error: hasEnv ? 'target daemon is unavailable' : error?.message ?? 'target daemon is unavailable',
    }), { status: 502, headers: { 'content-type': 'application/json' } });
  }
  const text = await upstream.text();
  let parsed: TriggerResponse;
  try {
    parsed = JSON.parse(text) as TriggerResponse;
  } catch {
    parsed = {
      ok: false,
      triggerId: newTriggerId(),
      error: `non-json upstream response (${upstream.status})`,
      errorCode: 'trigger_failed',
    };
  }

  if ((connectorAgent || webhookUser || hostFields || ownerUnion) && upstream.status === 404 && parsed.errorCode === undefined) {
    // An older daemon has no such route. Its router 404 carries no
    // errorCode; a current daemon's session_not_found DOES, so do not mask that
    // legitimate target failure as an upgrade problem.
    upstream = new Response(JSON.stringify({
      ok: false,
      errorCode: 'daemon_upgrade_required',
      error: connectorAgent ? 'target daemon does not support webhook agent selection; upgrade it before using this connector'
        : webhookUser
        ? 'target daemon does not support verified user webhooks; upgrade it before sending these requests'
        : 'target daemon does not support runAs/options.workingDir/actorUnionId; upgrade it before using these fields',
    }), { status: 503, headers: { 'content-type': 'application/json' } });
    parsed = await upstream.json() as TriggerResponse;
  }

  // Audit logging is BEST-EFFORT and must never reverse a delivery decision. By
  // this point the daemon has already accepted (or rejected) the turn, so a
  // throw here — disk full, EIO, EACCES — would turn a proven outcome into a 5xx
  // and, for an idempotent webhook, release the key so an at-least-once sender
  // re-runs a turn that really did queue. Same principle the retention prune
  // already states ("logging must never break webhook delivery").
  try {
    appendTriggerLog({
      triggerId: parsed.triggerId ?? newTriggerId(),
      connectorId: body.source.connectorId,
      ...(body.actor ? { actor: body.actor, sourceName: body.envelope.sourceName } : {}),
      requestId: logContext?.requestId ?? body.source.requestId,
      action: parsed.ok ? (parsed.action ?? 'delivered') : 'failed',
      status: parsed.ok ? 'ok' : 'error',
      error: parsed.error,
      errorCode: parsed.errorCode,
      ...(logContext?.request ? { request: logContext.request } : {}),
      ...(logContext?.target ? { target: logContext.target } : {}),
      ...(logContext?.startedAtMs !== undefined ? {
        response: {
          httpStatus: upstream.status,
          durationMs: Math.max(0, Date.now() - logContext.startedAtMs),
          ...(parsed.target?.sessionId ? { sessionId: parsed.target.sessionId } : {}),
          ...(parsed.target?.workflowRunId ? { workflowRunId: parsed.target.workflowRunId } : {}),
          ...(parsed.target?.chatId ? { chatId: parsed.target.chatId } : {}),
        },
      } : {}),
      ...(logContext?.createdAt ? { createdAt: logContext.createdAt } : {}),
    });
  } catch (err) {
    logger.warn(`[trigger] audit log write failed (delivery unaffected): ${(err as Error).message}`);
  }

  return { status: upstream.status, body: parsed };
}

export async function handleDashboardTriggerApi(
  req: IncomingMessage,
  res: ServerResponse,
  deps: TriggerApiDeps,
  allowOwnerActor = false,
): Promise<void> {
  let raw: unknown;
  try {
    raw = await readJsonBodyWithLimit(req);
  } catch (e: any) {
    const error = e?.message === 'body_too_large' ? 'request body too large' : 'invalid JSON body';
    return jsonRes(res, 400, { ok: false, errorCode: 'bad_json', error });
  }

  if (!allowOwnerActor && (hasTriggerIdentityClaim(raw) || hasTriggerHostOption(raw))) {
    return jsonRes(res, 403, { ok: false, errorCode: 'actor_not_allowed', error: 'actor, runAs, and options.workingDir require the local Dashboard administrator token or trigger:host scope' });
  }
  const valid = validateTriggerRequest(raw, false, allowOwnerActor);
  if (!valid.ok) return jsonRes(res, valid.status, valid.body);

  const body = valid.request;
  if (!deps.peerRouter) {
    const result = await dispatchTriggerRequest(body, deps);
    return jsonRes(res, result.status, result.body);
  }

  const abortController = new AbortController();
  const onAborted = (): void => {
    abortController.abort(new Error('client_aborted'));
  };
  const onResClose = (): void => {
    if (!res.writableEnded) abortController.abort(new Error('client_closed'));
  };
  req.on('aborted', onAborted);
  res.on('close', onResClose);
  try {
    const routed = await deps.peerRouter.dispatch({
      request: body,
      allowOwnerActor,
      signal: abortController.signal,
    });
    if (res.writableEnded || res.headersSent || res.destroyed) return;
    if (routed.forwarded) {
      res.setHeader(PEER_FORWARD_FORWARDED_HEADER, '1');
      if (routed.executedReplicaId) {
        res.setHeader(PEER_FORWARD_EXECUTED_REPLICA_HEADER, routed.executedReplicaId);
      }
    }
    return jsonRes(res, routed.status, routed.body);
  } finally {
    req.off('aborted', onAborted);
    res.off('close', onResClose);
  }
}

export async function rejectActorOnDeniedTrigger(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const raw = await readJsonBodyWithLimit(req).catch(() => undefined);
  if (!hasTriggerIdentityClaim(raw)) return false;
  jsonRes(res, 403, { ok: false, errorCode: 'actor_not_allowed', error: 'actor and runAs require the local Dashboard administrator token' });
  return true;
}
