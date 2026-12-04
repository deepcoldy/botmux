import { fetchDaemonIpc, loadDaemonIpcSecret } from '../core/daemon-ipc-auth.js';
import { readBoundedNativeSubagentRuntimeResponse } from '../core/native-subagent-runtime-ipc-auth.js';
import { protectedToolChallenge, validProtectedToolChallenge, verifyProtectedToolResponse,
  PROTECTED_TOOL_CHALLENGE_HEADER, PROTECTED_TOOL_RESPONSE_HEADER, PROTECTED_TOOL_CONFIRMATION_ROUTE } from './protected-tool-confirmation-auth.js';
import { findOnlineDaemon } from '../utils/daemon-discovery.js';
import type { ProtectedToolConfirmationRequest } from './protected-tool-confirmation.js';
import type { ProtectedToolObjectsRequest } from './protected-tool-objects.js';

/** Loaded only by the versioned host-private helper, never by a model process.
 * Uses the existing authenticated host IPC and existing Ask broker. No OAuth
 * credential selection/storage or request routing fallback is introduced. */
export async function requestProtectedToolConfirmation(request: ProtectedToolConfirmationRequest | ProtectedToolObjectsRequest, signal?: AbortSignal): Promise<boolean> {
  request = structuredClone(request);
  const daemon = findOnlineDaemon(request.caller.appId);
  if (!daemon || daemon.larkAppId !== request.caller.appId || !validProtectedToolChallenge(daemon.bootInstanceId) || signal?.aborted || !Number.isSafeInteger(request.deadlineMs) || request.deadlineMs <= Date.now()
    || request.deadlineMs > Date.now() + 300_000) {
    throw new Error('protected_tool_confirmation_unavailable');
  }
  const deadline = AbortSignal.timeout(Math.max(1, Math.min(300_000, request.deadlineMs - Date.now())));
  let response: Response;
  try {
    const secret = loadDaemonIpcSecret(), challenge = protectedToolChallenge(), requestBody = JSON.stringify(request);
    response = await fetchDaemonIpc(daemon.ipcPort, PROTECTED_TOOL_CONFIRMATION_ROUTE, {
      method: 'POST', headers: { 'content-type': 'application/json', [PROTECTED_TOOL_CHALLENGE_HEADER]: challenge }, body: requestBody,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    }, secret);
    if (!response.ok) throw new Error('unavailable');
    const responseBody = await readBoundedNativeSubagentRuntimeResponse(response, { maxBytes: 4096, signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    if (!verifyProtectedToolResponse({ secret, challenge, requestBody, responseBody, status: response.status,
      target: { larkAppId: daemon.larkAppId, ipcPort: daemon.ipcPort, bootInstanceId: daemon.bootInstanceId! },
      signature: response.headers.get(PROTECTED_TOOL_RESPONSE_HEADER) })) throw new Error('unavailable');
    const value = JSON.parse(responseBody) as Record<string, unknown>;
    if (signal?.aborted || request.deadlineMs <= Date.now() || !value || value.ok !== true || typeof value.allowed !== 'boolean'
      || request.action !== 'check' && (value.operationId !== request.operationId || value.intentHash !== request.intentHash)) throw new Error('unavailable');
    return value.allowed;
  } catch { throw new Error('protected_tool_confirmation_unavailable'); }
}
