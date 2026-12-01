import { fetchDaemonIpc } from '../core/daemon-ipc-auth.js';
import { findOnlineDaemon } from '../utils/daemon-discovery.js';
import type { ProtectedToolConfirmationRequest } from './protected-tool-confirmation.js';

/** Loaded only by the versioned host-private helper, never by a model process.
 * Uses the existing authenticated host IPC and existing Ask broker. No OAuth
 * credential selection/storage or request routing fallback is introduced. */
export async function requestProtectedToolConfirmation(request: ProtectedToolConfirmationRequest, signal?: AbortSignal): Promise<boolean> {
  request = structuredClone(request);
  const daemon = findOnlineDaemon(request.caller.appId);
  if (!daemon || signal?.aborted || !Number.isSafeInteger(request.deadlineMs) || request.deadlineMs <= Date.now()
    || request.deadlineMs > Date.now() + 300_000) {
    throw new Error('protected_tool_confirmation_unavailable');
  }
  const deadline = AbortSignal.timeout(Math.max(1, Math.min(300_000, request.deadlineMs - Date.now())));
  let response: Response;
  try {
    response = await fetchDaemonIpc(daemon.ipcPort, '/api/protected-tool-confirmation', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!response.ok) throw new Error('unavailable');
    const value = await response.json() as Record<string, unknown>;
    if (signal?.aborted || request.deadlineMs <= Date.now() || !value || value.ok !== true || typeof value.allowed !== 'boolean'
      || request.action === 'confirm' && (value.operationId !== request.operationId || value.intentHash !== request.intentHash)) throw new Error('unavailable');
    return value.allowed;
  } catch { throw new Error('protected_tool_confirmation_unavailable'); }
}
