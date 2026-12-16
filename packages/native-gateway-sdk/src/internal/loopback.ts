import { Buffer } from 'node:buffer';
import { Agent, request, type IncomingHttpHeaders } from 'node:http';
import type { Socket } from 'node:net';

export interface DirectLoopbackResponse {
  status: number;
  body: Buffer;
  headers: IncomingHttpHeaders;
  /** The actual TCP connection, so the client can bind later operations to it. */
  socket: Socket;
}

export interface DirectLoopbackRequest {
  port: number;
  path: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs: number;
  maxResponseBytes: number;
  /** Keep-alive pool owned by one NativeGatewayCoreClient. */
  agent?: Agent;
  /** If set, no request body may be written on any other socket. */
  expectedSocket?: Socket;
}

/** The authenticated socket disappeared or an Agent selected a replacement. */
export class DirectLoopbackSocketIdentityError extends Error {
  override readonly name = 'DirectLoopbackSocketIdentityError';
  readonly code = 'native_gateway_core_proof_required';
  constructor() { super('native_gateway_core_proof_required'); }
}

/**
 * A deliberately small, proxy-independent HTTP transport. It dials a literal
 * IPv4 loopback address with node:http and never consults proxy environment
 * variables, global fetch, DNS, redirects or Dashboard credentials.
 *
 * When expectedSocket is supplied, request creation can race a socket close and
 * an Agent can transparently dial a replacement. Hold the body until the socket
 * event proves that the request still occupies the authenticated connection.
 * Headers alone are never treated as proof of the peer.
 */
export function directLoopbackRequest(options: DirectLoopbackRequest): Promise<DirectLoopbackResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    let assignedSocket: Socket | undefined;
    let started = false;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (onAbort && options.signal) options.signal.removeEventListener('abort', onAbort);
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const rejectSocketIdentity = (req: { destroy(): void }) => settle(() => {
      req.destroy();
      reject(new DirectLoopbackSocketIdentityError());
    });

    const req = request({
      host: '127.0.0.1',
      port: options.port,
      path: options.path,
      method: options.method,
      agent: options.agent ?? false,
      headers: { ...options.headers, connection: options.agent ? 'keep-alive' : 'close' },
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.byteLength;
        if (size > options.maxResponseBytes) {
          settle(() => {
            res.destroy();
            req.destroy();
            reject(new Error('native_gateway_core_response_too_large'));
          });
          return;
        }
        chunks.push(bytes);
      });
      res.on('end', () => settle(() => resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks),
        headers: res.headers,
        socket: assignedSocket ?? res.socket,
      })));
      res.on('error', error => settle(() => reject(error)));
    });
    const start = (socket: Socket) => {
      if (settled || started) return;
      assignedSocket = socket;
      if ((options.expectedSocket && socket !== options.expectedSocket) || socket.destroyed) {
        rejectSocketIdentity(req);
        return;
      }
      started = true;
      req.end(options.body);
    };
    req.once('socket', start);
    const abort = () => settle(() => {
      req.destroy();
      reject(new Error('native_gateway_core_request_aborted'));
    });
    onAbort = abort;
    req.on('error', error => settle(() => reject(error)));
    if (options.signal?.aborted) {
      abort();
      return;
    }
    options.signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, options.timeoutMs);
    // A non-pooled caller retains the old one-shot behavior. Pooled callers wait
    // for socket assignment so the expectedSocket check precedes req.end(body).
    if (!options.agent && !started) {
      started = true;
      req.end(options.body);
    }
  });
}
