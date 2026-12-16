/** Per-invocation native CLI transport. Credentials stay in the daemon's hosted adapter. */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createNetServer, createConnection, type Socket } from 'node:net';
import type { Client } from '@larksuiteoapi/node-sdk';
import { canonicalHostedLarkOpenApiPathname } from '../im/lark/hosted/hosted-path.js';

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

export async function startLarkToolProxy(input: {
  brand: 'feishu' | 'lark'; forward: (request: LarkToolProxyRequest) => Promise<LarkToolProxyResponse>;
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
    await new Promise<void>((r, reject) => { tls!.once('error', reject); tls!.listen(0, '127.0.0.1', r); });
    const tlsPort = (tls.address() as { port: number }).port;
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
    await new Promise<void>((r, reject) => { proxy!.once('error', reject); proxy!.listen(0, '127.0.0.1', r); });
    const port = (proxy.address() as { port: number }).port;
    return { env: { LARKSUITE_CLI_PROXY_ENABLE: '1', LARKSUITE_CLI_PROXY_ADDRESS: `http://127.0.0.1:${port}`,
      LARKSUITE_CLI_CA_PATH: cert, LARKSUITE_CLI_TENANT_ACCESS_TOKEN: token, LARK_CLI_NO_PROXY_WARN: '1' }, close };
  } catch { await close(); throw new Error('lark_tool_hosted_proxy_unavailable'); }
}
