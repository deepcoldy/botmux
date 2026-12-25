/** Per-invocation native CLI transport. Credentials stay in the daemon's hosted adapter. */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createNetServer, createConnection, type AddressInfo, type Server, type Socket } from 'node:net';
import type { Client } from '@larksuiteoapi/node-sdk';
import { canonicalHostedLarkOpenApiPathname } from '../im/lark/hosted/hosted-path.js';
import { larkHosts, type Brand } from '../im/lark/lark-hosts.js';

const LIMIT = 8 * 1024 * 1024;
const REQUEST_HEADERS = new Set(['content-type', 'accept', 'range', 'if-match', 'if-none-match', 'user-agent']);
const RESPONSE_HEADERS = new Set(['content-type', 'content-disposition', 'etag', 'retry-after', 'x-tt-logid', 'x-request-id']);
export interface LarkToolProxyRequest { method: string; path: string; headers: Record<string, string>; body: string }
export interface LarkToolProxyResponse { status: number; headers: Record<string, string>; body: string }

function safePath(path: string): boolean {
  if (!path.startsWith('/open-apis/') || /[\\\x00-\x20#]/.test(path) || /%2f|%5c/i.test(path)) return false;
  try {
    const parsed = new URL(path, 'https://open.feishu.cn');
    return canonicalHostedLarkOpenApiPathname(parsed.pathname) !== undefined;
  } catch { return false; }
}
export function validateLarkToolProxyRequest(value: unknown): asserts value is LarkToolProxyRequest {
  const v = value as LarkToolProxyRequest;
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !['method', 'path', 'headers', 'body'].includes(k))
    || !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(v.method)
    || typeof v.path !== 'string' || v.path.length > 16_384 || !safePath(v.path)
    || typeof v.body !== 'string' || v.body.length > Math.ceil(LIMIT / 3) * 4
    || Buffer.from(v.body, 'base64').toString('base64') !== v.body
    || !v.headers || typeof v.headers !== 'object' || Array.isArray(v.headers)
    || Object.entries(v.headers).some(([k, s]) => !REQUEST_HEADERS.has(k) || typeof s !== 'string' || s.length > 8192 || /[\r\n]/.test(s))) {
    throw new Error('invalid_lark_tool_proxy_request');
  }
}

/** Uses the already app-bound adapter, including its live hosted credential/generation fences. */
export async function executeHostedLarkToolRequest(client: Client, request: LarkToolProxyRequest, signal?: AbortSignal): Promise<LarkToolProxyResponse> {
  validateLarkToolProxyRequest(request);
  const url = new URL(request.path, (client as any).domain ?? 'https://open.feishu.cn').toString();
  const response = await (client as any).httpInstance.request({ method: request.method, url,
    headers: request.headers, data: request.body ? Buffer.from(request.body, 'base64') : undefined,
    responseType: 'arraybuffer', transformResponse: [], maxContentLength: LIMIT, maxBodyLength: LIMIT,
    timeout: 120_000, signal, validateStatus: () => true, $return_headers: true, $return_status: true });
  const body = Buffer.from(response.data);
  if (body.length > LIMIT) throw new Error('lark_tool_proxy_response_limit');
  const headers = Object.fromEntries(Object.entries(response.headers ?? {})
    .filter(([k, v]) => RESPONSE_HEADERS.has(k.toLowerCase()) && typeof v === 'string').map(([k, v]) => [k.toLowerCase(), v as string]));
  return { status: response.status, headers, body: body.toString('base64') };
}

/** Execute one Owner-delegated API request with a host-held user access token.
 *  The token never enters the response or any worker-visible artifact. */
export async function executeOwnerReadLarkToolRequest(input: {
  brand: Brand;
  openApiBaseUrl?: string;
  token: string;
  request: LarkToolProxyRequest;
  signal?: AbortSignal;
  /** Runs immediately before fetch. Writers must treat every later failure as
   *  outcome-unknown: a timeout, disconnect or response error can follow a
   *  committed non-idempotent upstream edit. */
  onUpstreamDispatch?: () => void;
}): Promise<LarkToolProxyResponse> {
  validateLarkToolProxyRequest(input.request);
  if (!input.token) throw new Error('owner_read_token_unavailable');
  const url = new URL(input.request.path, larkHosts(input.brand, input.openApiBaseUrl).openApi).toString();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('owner_read_timeout')), 120_000);
  const abortFromCaller = () => controller.abort(input.signal?.reason);
  if (input.signal?.aborted) abortFromCaller();
  else input.signal?.addEventListener('abort', abortFromCaller, { once: true });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    controller.signal.throwIfAborted();
    input.onUpstreamDispatch?.();
    const response = await fetch(url, {
      method: input.request.method,
      headers: { ...input.request.headers, authorization: `Bearer ${input.token}` },
      ...(input.request.body ? { body: Buffer.from(input.request.body, 'base64') } : {}),
      redirect: 'manual',
      signal: controller.signal,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    if (response.body) {
      reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > LIMIT) throw new Error('owner_read_response_limit');
        chunks.push(Buffer.from(value));
      }
    }
    const body = Buffer.concat(chunks, size);
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (RESPONSE_HEADERS.has(lower)) headers[lower] = value;
    });
    return { status: response.status, headers, body: body.toString('base64') };
  } catch (error) {
    // Abort the fetch itself as well as cancelling its reader. This bounds both
    // memory and upstream work on overflow, timeout and caller disconnect.
    controller.abort(error);
    if (reader) await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener('abort', abortFromCaller);
  }
}

/** Explicit named_curve keeps macOS LibreSSL EC certs accepted by Bun/BoringSSL. */
export function buildLarkToolProxyOpenSslArgs(cfgPath: string, keyPath: string, certPath: string): string[] {
  return [
    'req', '-x509', '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-pkeyopt', 'ec_param_enc:named_curve',
    '-nodes', '-days', '1',
    '-config', cfgPath, '-keyout', keyPath, '-out', certPath,
  ];
}

/**
 * Opt-in loopback port range for both proxy listeners, for sandboxes that can
 * only allow localhost per port. Each call holds two ports, so a range is
 * required; concurrent calls take the next free ports in it.
 */
export const LARK_TOOL_PROXY_PORTS_ENV = 'BOTMUX_LARK_TOOL_PROXY_PORTS';
const MAX_PROXY_PORT_RANGE = 1024;

export function parseLarkToolProxyPorts(value: string | undefined): number[] | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const match = /^\s*(\d{1,5})\s*-\s*(\d{1,5})\s*$/.exec(value);
  const first = Number(match?.[1]), last = Number(match?.[2]);
  if (!match || first < 1 || last > 65535 || last <= first || last - first >= MAX_PROXY_PORT_RANGE) {
    throw new Error(`${LARK_TOOL_PROXY_PORTS_ENV} must be a loopback port range such as 49200-49209 (at least two ports; each call uses two)`);
  }
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

/** Binds 127.0.0.1 on a random port, or on the first free port of `ports`. */
async function listenLoopback(server: Server, ports: readonly number[] | undefined): Promise<number> {
  for (const port of ports ?? [0]) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onListening = () => resolve();
        server.once('error', error => { server.off('listening', onListening); reject(error); });
        server.once('listening', onListening);
        server.listen(port, '127.0.0.1');
      });
      return (server.address() as AddressInfo).port;
    } catch (error) {
      if (!ports || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('lark_tool_hosted_proxy_ports_exhausted');
}

export async function startLarkToolProxy(input: {
  brand: 'feishu' | 'lark'; forward: (request: LarkToolProxyRequest) => Promise<LarkToolProxyResponse>;
  /** Restrict both listeners to these loopback ports; random ports when absent. */
  ports?: readonly number[];
  /** Which token env carries the local random proxy token. Default `tenant` keeps
   *  the hosted bot transport unchanged; `user` serves a delegated user read. */
  tokenEnv?: 'tenant' | 'user';
}): Promise<{ env: NodeJS.ProcessEnv; close(): Promise<void> }> {
  const host = input.brand === 'lark' ? 'open.larksuite.com' : 'open.feishu.cn';
  const directory = mkdtempSync(join(tmpdir(), 'botmux-lark-proxy-'));
  const cert = join(directory, 'cert.pem'), key = join(directory, 'key.pem'), cfg = join(directory, 'openssl.cnf');
  const token = `botmux-local-proxy-${randomBytes(32).toString('hex')}`;
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); };
  let proxy: ReturnType<typeof createNetServer> | undefined, tls: ReturnType<typeof createHttpsServer> | undefined;
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    if (proxy?.listening) await new Promise<void>(r => proxy!.close(() => r()));
    if (tls?.listening) { tls.closeAllConnections(); await new Promise<void>(r => tls!.close(() => r())); }
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    writeFileSync(cfg, `[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=${host}\n[ext]\nsubjectAltName=DNS:${host}\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyCertSign\n`, { mode: 0o600 });
    execFileSync('openssl', buildLarkToolProxyOpenSslArgs(cfg, key, cert), { timeout: 10_000, stdio: 'ignore' });
    // lark-cli rejects a group-writable CA file (e.g. OpenSSL under umask 0002).
    if (process.platform !== 'win32') chmodSync(cert, 0o600);
    const handle = async (req: IncomingMessage, res: import('node:http').ServerResponse) => {
      try {
        if (req.headers.host !== host || req.headers.authorization !== `Bearer ${token}` || !safePath(req.url ?? '')) {
          res.writeHead(403).end(); return;
        }
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > LIMIT) throw new Error('body_limit'); chunks.push(Buffer.from(chunk)); }
        const request: LarkToolProxyRequest = { method: req.method ?? '', path: req.url!,
          headers: Object.fromEntries(Object.entries(req.headers).filter(([k, v]) => REQUEST_HEADERS.has(k) && typeof v === 'string')) as Record<string, string>,
          body: Buffer.concat(chunks).toString('base64') };
        validateLarkToolProxyRequest(request);
        const response = await input.forward(request);
        if (!Number.isInteger(response.status) || response.status < 200 || response.status > 599
          || typeof response.body !== 'string' || response.body.length > Math.ceil(LIMIT / 3) * 4) throw new Error('invalid_response');
        const headers = Object.fromEntries(Object.entries(response.headers ?? {}).filter(([k, v]) => RESPONSE_HEADERS.has(k) && typeof v === 'string'));
        res.writeHead(response.status, headers).end(Buffer.from(response.body, 'base64'));
      } catch { if (!res.headersSent) res.writeHead(502); res.end('{"code":-1,"msg":"hosted_lark_tool_request_failed"}'); }
    };
    tls = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => { void handle(req, res); });
    tls.on('connection', track); tls.on('tlsClientError', () => {});
    const tlsPort = await listenLoopback(tls, input.ports);
    // A real TLS listener works in both Bun and Node. Feeding an accepted
    // CONNECT socket back through HTTPServer.emit('connection') is Node-only:
    // Bun's native HTTP parser otherwise answers the TLS handshake as HTTP.
    proxy = createNetServer(socket => {
      track(socket); socket.on('error', () => {});
      socket.setTimeout(10_000, () => socket.destroy());
      let pending = Buffer.alloc(0);
      const accept = (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) { if (pending.length > 16_384) socket.destroy(); return; }
        socket.removeListener('data', accept); socket.pause();
        if (end > 16_384 || pending.subarray(0, pending.indexOf('\r\n')).toString() !== `CONNECT ${host}:443 HTTP/1.1`) {
          socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return;
        }
        const upstream = createConnection({ host: '127.0.0.1', port: tlsPort });
        track(upstream); upstream.on('error', () => socket.destroy());
        socket.once('close', () => upstream.destroy()); upstream.once('close', () => socket.destroy());
        upstream.once('connect', () => {
          socket.setTimeout(0);
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          const head = pending.subarray(end + 4); if (head.length) upstream.write(head);
          socket.pipe(upstream); upstream.pipe(socket); socket.resume();
        });
      };
      socket.on('data', accept);
    });
    const port = await listenLoopback(proxy, input.ports);
    const tokenKey = input.tokenEnv === 'user' ? 'LARKSUITE_CLI_USER_ACCESS_TOKEN' : 'LARKSUITE_CLI_TENANT_ACCESS_TOKEN';
    return { env: { LARKSUITE_CLI_PROXY_ENABLE: '1', LARKSUITE_CLI_PROXY_ADDRESS: `http://127.0.0.1:${port}`,
      LARKSUITE_CLI_CA_PATH: cert, [tokenKey]: token, LARK_CLI_NO_PROXY_WARN: '1' }, close };
  } catch (error) {
    await close();
    throw new Error(error instanceof Error && error.message === 'lark_tool_hosted_proxy_ports_exhausted'
      ? error.message : 'lark_tool_hosted_proxy_unavailable');
  }
}
