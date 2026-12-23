import { INTERNAL_TASK_BLOCK_ROUTE } from '../services/internal-task-blocked-runtime.js';
import { INTERNAL_TASK_REPORT_ROUTE } from '../services/internal-task-worker-runtime.js';
import type { IncomingMessage } from 'node:http';
import { isLoopbackPeer } from '../utils/loopback-peers.js';
import { BYTEDCLI_EXEC_ROUTE, BYTEDCLI_EXEC_LIMITS } from '../cli/bytedcli-exec-protocol.js';
import { CURRENT_EXECUTION_ROUTE, CURRENT_EXECUTION_IDENTITY_ROUTE, CURRENT_INTERNAL_TASK_AUTHORITY_ROUTE } from '../cli/current-execution.js';
import { CURRENT_ACTOR_ROUTE } from '../cli/current-actor.js';
import { INTERNAL_TASK_CONTROL_ROUTE } from './internal-task-control.js';
import { MANAGED_ORIGIN_ATTEST_ROUTE } from './managed-origin-attestation.js';
import { SCHEDULE_DELEGATED_ADD_ROUTE, SCHEDULE_MANAGED_MUTATE_ROUTE } from './dispatch-user-delegation.js';
import { GRANT_ROUTE_CLIENT_TIMEOUT_MS } from '../platform/credential-grant-budget.js';
import { resolveLoopbackPeerProcesses, type LoopbackPeerResolution } from './current-actor-attestation.js';
import { PROTECTED_LOOPBACK_ATTESTATION_HEADER, verifyProtectedLoopbackProxyAttestation } from './protected-loopback-attestation.js';
import type { ProtectedLoopbackService } from './protected-http-egress-host.js';
import type { DaemonSession } from './types.js';

const SESSION_MEMBERSHIP_SERVICES = new Set(['current-actor', 'current-execution-identity']);

export function bytedcliLoopbackServices(port: number): ProtectedLoopbackService[] {
  const routes: Array<[string, string, number]> = [
    ['bytedcli-exec', BYTEDCLI_EXEC_ROUTE, 180_000],
    ['current-execution', CURRENT_EXECUTION_ROUTE, 30_000],
    ['current-internal-task-authority', CURRENT_INTERNAL_TASK_AUTHORITY_ROUTE, 30_000],
    ['current-execution-identity', CURRENT_EXECUTION_IDENTITY_ROUTE, GRANT_ROUTE_CLIENT_TIMEOUT_MS],
    ['current-actor', CURRENT_ACTOR_ROUTE, GRANT_ROUTE_CLIENT_TIMEOUT_MS],
    ['internal-task-control', INTERNAL_TASK_CONTROL_ROUTE, 30_000],
    ['internal-task-report', INTERNAL_TASK_REPORT_ROUTE, 30_000],
    ['internal-task-block', INTERNAL_TASK_BLOCK_ROUTE, 30_000],
  ];
  return routes.map(([id, path, timeout]) => ({
    id, path, upstreamTimeoutMs: timeout,
    method: 'POST', listenPort: port, upstreamPort: port,
    forwardHeaders: ['content-type', ...(SESSION_MEMBERSHIP_SERVICES.has(id) ? ['x-botmux-lark-session'] : [])], attestProcessPeer: true,
    ...(id === 'bytedcli-exec' ? { responseLimitBytes: 4 * Math.ceil(BYTEDCLI_EXEC_LIMITS.outputBytes / 3) + 4096 } : {}),
  }));
}

/** Fixed capability-authenticated routes; the relay never supplies host authority. */
export function managedSessionLoopbackServices(port: number): ProtectedLoopbackService[] {
  const routes: Array<[string, string, number]> = [
    ['managed-origin-attest', MANAGED_ORIGIN_ATTEST_ROUTE, 30_000],
    ['schedule-delegated-add', SCHEDULE_DELEGATED_ADD_ROUTE, 180_000],
    ['schedule-managed-mutate', SCHEDULE_MANAGED_MUTATE_ROUTE, 180_000],
  ];
  return routes.map(([id, path, upstreamTimeoutMs]) => ({
    id, path, upstreamTimeoutMs,
    method: 'POST', listenPort: port, upstreamPort: port, forwardHeaders: ['content-type'],
  }));
}

/** An invalid/retired relay signature must never fall back to proxy lineage. */
export async function resolveProtectedExecutionPeer(
  req: IncomingMessage, rawBody: Buffer, sessionId: string, serviceId: string,
  findSession: (id: string) => DaemonSession | undefined,
  options?: { onRefusal?: (detail: string) => void },
): Promise<LoopbackPeerResolution & { current?: () => boolean }> {
  const token = req.headers[PROTECTED_LOOPBACK_ATTESTATION_HEADER];
  if (token === undefined) return resolveLoopbackPeerProcesses({
    remoteAddress: req.socket.remoteAddress, remotePort: req.socket.remotePort, localPort: req.socket.localPort,
    onRefusal: options?.onRefusal,
  });
  if (!isLoopbackPeer(req.socket.remoteAddress)) {
    options?.onRefusal?.('not_loopback');
    return { ok: false, reason: 'not_loopback' };
  }
  const ds = findSession(sessionId), key = ds?.protectedLoopbackProxyAttestation;
  const contentType = req.headers['content-type'];
  if (typeof token !== 'string' || typeof contentType !== 'string' || !key
    || !ds?.worker || ds.worker.killed || ds.workerGeneration !== key.workerGeneration) {
    options?.onRefusal?.('relay_attestation_unavailable');
    return { ok: false, reason: 'peer_unresolved' };
  }
  const worker = ds.worker;
  const turnId = ds.managedTurnOrigin?.turnId, dispatchAttempt = ds.managedTurnOrigin?.dispatchAttempt;
  const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  const sessionAccessKey = req.headers['x-botmux-lark-session'];
  // The relay signs every declared forwarded header. These two identity routes
  // may carry the session membership key added by the native client; bind it
  // into the proof so replacement/removal cannot authenticate the old request.
  if (SESSION_MEMBERSHIP_SERVICES.has(serviceId) && sessionAccessKey !== undefined && typeof sessionAccessKey !== 'string') {
    options?.onRefusal?.('invalid_session_access_header');
    return { ok: false, reason: 'peer_unresolved' };
  }
  const expected = {
    sessionId, serviceId, workerGeneration: key.workerGeneration,
    ...(turnId ? { turnId } : {}),
    ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    method: req.method ?? '', path, headers: { 'content-type': contentType,
      ...(SESSION_MEMBERSHIP_SERVICES.has(serviceId) && typeof sessionAccessKey === 'string'
        ? { 'x-botmux-lark-session': sessionAccessKey } : {}) }, body: rawBody,
  };
  const peer = verifyProtectedLoopbackProxyAttestation(key.secret, token, expected);
  const current = () => findSession(sessionId) === ds && ds.worker === worker && !worker.killed
    && ds.protectedLoopbackProxyAttestation === key && ds.workerGeneration === key.workerGeneration
    && ds.managedTurnOrigin?.turnId === turnId && ds.managedTurnOrigin?.dispatchAttempt === dispatchAttempt
    && verifyProtectedLoopbackProxyAttestation(key.secret, token, expected) !== null;
  if (!peer) {
    options?.onRefusal?.('relay_signature_invalid');
    return { ok: false, reason: 'peer_unresolved' };
  }
  return { ok: true, peer, current };
}
