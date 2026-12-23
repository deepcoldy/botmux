import type { IncomingMessage } from 'node:http';
import {
  createDispatchLaunchIpcNonceStore, dispatchLaunchIpcHeaders, generateDispatchLaunchIpcNonce,
  signDispatchLaunchIpcResponse, verifyDispatchLaunchIpcRequest, verifyDispatchLaunchIpcResponseSignature,
  type DispatchLaunchIpcTarget,
} from '../core/dispatch-launch-ipc-auth.js';
import { fetchDaemonIpc } from '../core/daemon-ipc-auth.js';
import {
  internalTaskFingerprint, isInternalTaskEnvelope, type InternalTaskEnvelope,
} from './internal-task-protocol.js';

export const LOCAL_SIGNAL_ROUTE = '/api/internal-tasks/local-signal';
const method = 'POST', pathWithQuery = LOCAL_SIGNAL_ROUTE;
const maxBytes = 16_384;
export interface SignalPeer { appId: string; secret: string; revision?: string }
interface Options {
  appId: string;
  chatId: string;
  /** Only mutually configured peers in the same host inventory. */
  peer: (appId: string) => SignalPeer | undefined;
  hostKey: () => string;
}

export function isInternalSignal(e: InternalTaskEnvelope): boolean {
  return e.kind === 'PRESENCE' || e.kind === 'HEARTBEAT' || e.kind === 'RECEIPT';
}

/** The queue remains the source of truth. A lost response or an older peer
 * uses the same event on the fixed topic; receiver dedupe handles either order. */
export async function tryInternalSignal(e: InternalTaskEnvelope, opts: Options & {
  discover: (appId: string) => DispatchLaunchIpcTarget | undefined;
}): Promise<boolean> {
  if (!isInternalSignal(e) || e.sourceAppId !== opts.appId || e.targetAppId === opts.appId
    || e.executionChatId !== opts.chatId || !isInternalTaskEnvelope(e)) return false;
  try {
    if (opts.peer(e.targetAppId)?.appId !== e.targetAppId) return false;
    const source = opts.peer(opts.appId);
    const target = opts.discover(e.targetAppId);
    if (!source?.secret || source.appId !== opts.appId || target?.larkAppId !== e.targetAppId) return false;
    const bodyRaw = JSON.stringify(e);
    if (Buffer.byteLength(bodyRaw) > maxBytes) return false;
    const secret = opts.hostKey();
    const requestNonce = generateDispatchLaunchIpcNonce();
    const headers = dispatchLaunchIpcHeaders({
      secret, method, pathWithQuery, target, bodyRaw, nonce: requestNonce,
      sourceCredential: { larkAppId: source.appId, secret: source.secret },
    });
    const response = await fetchDaemonIpc(target.ipcPort, pathWithQuery, {
      method, body: bodyRaw, headers: { ...headers, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(1500),
    }, secret);
    if (response.status !== 200) { await response.body?.cancel(); return false; }
    const body = await response.text();
    return body === internalTaskFingerprint(e) && verifyDispatchLaunchIpcResponseSignature({
      secret, requestNonce, method, pathWithQuery, target, status: 200, body,
      signature: response.headers.get('x-botmux-signal-proof') ?? undefined,
    });
  } catch { return false; }
}

export function createInternalSignalReceiver(opts: Options & {
  bootInstanceId: string;
  persist: (event: InternalTaskEnvelope, fingerprint: string) => 'new' | 'duplicate' | 'conflict';
}) {
  const nonceStore = createDispatchLaunchIpcNonceStore();
  return async (req: IncomingMessage) => {
    const secret = opts.hostKey();
    let source: SignalPeer | undefined;
    const verified = await verifyDispatchLaunchIpcRequest(req, {
      secret, nonceStore, target: { larkAppId: opts.appId, bootInstanceId: opts.bootInstanceId },
      maxBodyBytes: maxBytes, bodyReadTimeoutMs: 1000,
      resolveSourceCredential: id => (source = opts.peer(id))?.secret,
    });
    if (!verified.ok || !verified.sourceLarkAppId || req.url !== pathWithQuery || req.method !== method) return;
    const event: unknown = JSON.parse(verified.bodyRaw);
    if (!isInternalTaskEnvelope(event) || !isInternalSignal(event) || event.targetAppId !== opts.appId
      || event.sourceAppId === opts.appId || event.sourceAppId !== verified.sourceLarkAppId
      || event.executionChatId !== opts.chatId || source?.appId !== event.sourceAppId || !source.secret) return;
    // Re-resolve both halves of the source identity after the request body has
    // been read. A hosted transport replacement can keep the same derived key,
    // so comparing only the secret would admit an in-flight revoked snapshot.
    const currentSource = opts.peer(event.sourceAppId);
    if (currentSource?.secret !== source.secret || currentSource.revision !== source.revision) return;
    const body = internalTaskFingerprint(event);
    const accepted = opts.persist(event, body);
    if (accepted !== 'new' && accepted !== 'duplicate') return;
    const signature = signDispatchLaunchIpcResponse({
      secret, method, pathWithQuery, target: verified.target, requestNonce: verified.nonce, status: 200, body,
    });
    return { body, signature };
  };
}
