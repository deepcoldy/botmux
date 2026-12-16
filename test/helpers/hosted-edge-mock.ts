/**
 * Loopback contract stack for hosted-transport tests. All listeners use random
 * 127.0.0.1 ports; no real OpenAPI address is contacted.
 *
 * The upstream implements JSON, byte-exact multipart, Range 206 and injected
 * failures. The edge enforces hbt + hosted identity headers, strips machine
 * authority headers, streams both directions, and injects its own mock token.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';

export const HOSTED_APP_ID = 'cli_hosted_contract_0001';
export const HOSTED_BOT_ID = 'hb_contract_0001';
export const HOSTED_HBT = 'hbt_hosted_contract_' + 'a'.repeat(40);
export const HOSTED_GENERATION = 7;
export const HOSTED_INCARNATION = 3;

/** 机器侧绝不能出现的 secret canary（我们根本不向 SDK 传 appSecret）。 */
export const MACHINE_SECRET_CANARY = 'CANARY_MACHINE_APP_SECRET_' + randomBytes(8).toString('hex');
/** 仅平台 edge → mock 上游换票时使用的 secret canary。 */
export const PLATFORM_SECRET_CANARY = 'CANARY_PLATFORM_ONLY_SECRET_' + randomBytes(8).toString('hex');
export const PLATFORM_TAT = 'tAT_UPSTREAM_MOCK_' + randomBytes(12).toString('hex');

export const RANGE_PAYLOAD_TOTAL = 262_144; // 256 KiB

export function rangePayload(): Buffer {
  const buf = Buffer.alloc(RANGE_PAYLOAD_TOTAL);
  for (let i = 0; i < RANGE_PAYLOAD_TOTAL; i++) buf[i] = i & 0xff;
  return buf;
}

export interface RecordedRequest {
  id: number;
  role: 'machine->edge' | 'edge->upstream';
  method: string;
  url: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  bodyText?: string;
  bodySha256?: string;
  bodyBytes?: number;
  at: number;
}

export interface UploadRecord {
  id: number;
  kind: 'image' | 'file';
  fields: Record<string, string>;
  fileField: string;
  filename?: string;
  contentType?: string;
  size: number;
  sha256: string;
  at: number;
}

export interface TokenExchangeRecord {
  id: number;
  endpoint: string;
  body: Record<string, unknown>;
  at: number;
}

export interface HttpFault {
  match?: RegExp;
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

export interface UploadFault {
  status: number;
  body?: unknown;
}

export interface MockStackControls {
  nextBusinessError?: { code: number; msg: string };
  httpFaults: HttpFault[];
  uploadFaults: UploadFault[];
  /** Optional application-info scope payload for setup/daemon self-checks. */
  applicationScopes?: Array<string | { scope: string; token_types?: string[] }>;
  /** Script one OAuth response without involving the mock Feishu upstream. */
  oauthResponder?: (operation: string, body: Record<string, unknown>) => {
    status?: number;
    headers?: Record<string, string>;
    body: unknown;
  };
  /** Optional message read fixtures for real CLI history/quoted proxy tests. */
  messageItems?: Array<Record<string, unknown>>;
}

export interface MockStack {
  edgePort: number;
  upstreamPort: number;
  edgeBase: string;
  upstreamBase: string;
  requests: RecordedRequest[];
  uploads: UploadRecord[];
  tokenExchanges: TokenExchangeRecord[];
  forwardChunkStats: Array<{ path: string; chunks: number; bytes: number }>;
  controls: MockStackControls;
  stop: () => Promise<void>;
}

let requestSeq = 0;
let uploadSeq = 0;
let tokenSeq = 0;

function sha256(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function readBody(req: http.IncomingMessage, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer | string) => {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += b.length;
      if (total > maxBytes) {
        reject(new Error(`body too large: ${total}`));
        req.destroy();
        return;
      }
      chunks.push(b);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

/** 极简字节级 multipart 解析：保留无 filename 的二进制 part（SDK Buffer 编码）。 */
interface MultipartPart {
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
}

function parseMultipart(raw: Buffer, contentType: string | undefined): { fields: Record<string, string>; parts: MultipartPart[] } {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? '');
  if (!m) throw new Error('multipart content-type missing boundary');
  const boundary = (m[1] ?? m[2]).trim();
  const delim = Buffer.from(`--${boundary}`);
  const segments: Buffer[] = [];
  let pos = raw.indexOf(delim);
  if (pos < 0) throw new Error('multipart boundary not found in body');
  pos += delim.length;
  while (pos < raw.length) {
    if (raw[pos] === 0x2d && raw[pos + 1] === 0x2d) break; // 结束标记 --
    if (raw[pos] === 0x0d && raw[pos + 1] === 0x0a) pos += 2;
    const next = raw.indexOf(delim, pos);
    if (next < 0) break;
    let seg = raw.subarray(pos, next);
    if (seg.length >= 2 && seg[seg.length - 2] === 0x0d && seg[seg.length - 1] === 0x0a) {
      seg = seg.subarray(0, seg.length - 2);
    }
    segments.push(seg);
    pos = next + delim.length;
  }
  const fields: Record<string, string> = {};
  const parts: MultipartPart[] = [];
  for (const seg of segments) {
    const headerEnd = seg.indexOf(Buffer.from('\r\n\r\n'));
    if (headerEnd < 0) continue;
    const headerText = seg.subarray(0, headerEnd).toString('utf8');
    const data = seg.subarray(headerEnd + 4);
    const cd = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(headerText);
    if (!cd) continue;
    const nameM = /name="([^"]*)"/i.exec(cd[1]);
    const fileM = /filename="([^"]*)"/i.exec(cd[1]);
    const ctM = /content-type:\s*([^\r\n]+)/i.exec(headerText);
    const name = nameM?.[1] ?? '';
    const filename = fileM ? fileM[1] : undefined;
    const contentTypePart = ctM?.[1]?.trim();
    if (filename !== undefined || contentTypePart?.startsWith('application/') || name === 'image' || name === 'file') {
      parts.push({ name, filename: filename || undefined, contentType: contentTypePart, data });
    } else {
      fields[name] = data.toString('utf8');
    }
  }
  return { fields, parts };
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

/** 用 node:http 做一次 JSON POST（edge 启动时向 mock 上游换平台 TAT）。 */
function postJson(port: number, path: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; json: any }> {
  const text = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json: any;
          try { json = JSON.parse(raw); } catch { json = raw; }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('error', reject);
    req.end(text);
  });
}

export async function startMockStack(): Promise<MockStack> {
  const stack: MockStack = {
    edgePort: 0,
    upstreamPort: 0,
    edgeBase: '',
    upstreamBase: '',
    requests: [],
    uploads: [],
    tokenExchanges: [],
    forwardChunkStats: [],
    controls: { httpFaults: [], uploadFaults: [] },
    stop: async () => {
      await closeServer(edgeServer);
      await closeServer(upstreamServer);
    },
  };

  // ---------- mock Feishu upstream ----------
  const upstreamServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rec: RecordedRequest = {
      id: ++requestSeq,
      role: 'edge->upstream',
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      path: url.pathname,
      headers: req.headers,
      at: Date.now(),
    };
    stack.requests.push(rec);

    try {
      // 平台侧换票（edge 发起）。
      if (req.method === 'POST' && url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        const raw = await readBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>;
        stack.tokenExchanges.push({ id: ++tokenSeq, endpoint: url.pathname, body, at: Date.now() });
        rec.bodyText = raw.toString('utf8');
        sendJson(res, 200, { code: 0, msg: 'ok', tenant_access_token: PLATFORM_TAT, expire: 7200 });
        return;
      }
      // 机器侧 synthetic OAuth 必须在 adapter 内终结；到达上游即链路泄漏。
      if (req.method === 'POST' && url.pathname === '/oauth/v3/token') {
        const raw = await readBody(req);
        rec.bodyText = raw.toString('utf8');
        stack.tokenExchanges.push({ id: ++tokenSeq, endpoint: url.pathname, body: { raw: rec.bodyText }, at: Date.now() });
        sendJson(res, 500, { error: 'unexpected_oauth_token_call_to_upstream' });
        return;
      }

      // Deterministic cancellation/timeout target.
      if (req.method === 'GET' && url.pathname === '/open-apis/hosted-test/slow') {
        const delayMs = Math.min(5_000, Math.max(0, Number(url.searchParams.get('delayMs')) || 250));
        setTimeout(() => {
          if (!res.destroyed) sendJson(res, 200, { code: 0, data: { delayed: true } });
        }, delayMs);
        return;
      }

      // 通用一次性 HTTP 故障注入。
      const faultIdx = stack.controls.httpFaults.findIndex((f) => !f.match || f.match.test(url.pathname));
      if (faultIdx >= 0) {
        const [fault] = stack.controls.httpFaults.splice(faultIdx, 1);
        const bodyText = typeof fault.body === 'string' ? fault.body : JSON.stringify(fault.body);
        rec.bodyText = bodyText;
        res.writeHead(fault.status, { 'content-type': 'application/json; charset=utf-8', ...(fault.headers ?? {}) });
        res.end(bodyText);
        return;
      }

      // Optional message.read fixtures. Kept opt-in so existing unknown-route
      // probes retain their original 404 behaviour.
      if (stack.controls.messageItems && req.method === 'GET' && url.pathname === '/open-apis/im/v1/messages') {
        sendJson(res, 200, {
          code: 0, msg: 'success',
          data: { items: stack.controls.messageItems, has_more: false },
        });
        return;
      }
      const messageDetailMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname);
      if (stack.controls.messageItems && req.method === 'GET' && messageDetailMatch) {
        const messageId = decodeURIComponent(messageDetailMatch[1]!);
        const items = stack.controls.messageItems.filter(item => item.message_id === messageId);
        sendJson(res, 200, { code: 0, msg: 'success', data: { items, has_more: false } });
        return;
      }

      // 普通 JSON：im.message.create
      if (req.method === 'POST' && url.pathname === '/open-apis/im/v1/messages') {
        const raw = await readBody(req);
        const text = raw.toString('utf8');
        rec.bodyText = text;
        rec.bodySha256 = sha256(raw);
        rec.bodyBytes = raw.length;
        if (stack.controls.nextBusinessError) {
          const e = stack.controls.nextBusinessError;
          stack.controls.nextBusinessError = undefined;
          sendJson(res, 200, { code: e.code, msg: e.msg, data: {} });
          return;
        }
        let parsed: any = {};
        try { parsed = JSON.parse(text); } catch { /* ignore */ }
        sendJson(res, 200, {
          code: 0,
          msg: 'success',
          data: {
            message_id: `om_mock_${randomBytes(8).toString('hex')}`,
            create_time: String(Date.now()),
            chat_id: parsed?.receive_id ?? 'oc_mock_chat',
          },
        });
        return;
      }

      // 普通 JSON：im.chat.get
      const chatMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && chatMatch) {
        sendJson(res, 200, {
          code: 0,
          msg: 'success',
          data: {
            chat_id: decodeURIComponent(chatMatch[1]),
            name: 'mock-spike-chat',
            chat_mode: 'group',
            chat_type: 'group',
            query: Object.fromEntries(url.searchParams),
          },
        });
        return;
      }

      // query 回显。
      if (req.method === 'GET' && url.pathname === '/open-apis/spike/query-echo') {
        sendJson(res, 200, { rawSearch: url.search, query: Object.fromEntries(url.searchParams) });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/open-apis/bot/v3/info/') {
        sendJson(res, 200, { code: 0, msg: 'ok', bot: {
          open_id: 'ou_hosted_bot', app_name: 'Hosted Contract Bot', avatar_url: 'https://example.com/bot.png',
        } });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/open-apis/application/v6/scopes') {
        sendJson(res, 200, { code: 0, msg: 'ok', data: { scopes: [
          { scope_name: 'im:message', scope_type: 'tenant', grant_status: 1 },
          { scope_name: 'scope:0', scope_type: 'user', grant_status: 1 },
        ] } });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/open-apis/application/v6/scopes/apply') {
        sendJson(res, 200, { code: 0, msg: 'ok' });
        return;
      }

      const versionsMatch = /^\/open-apis\/application\/v6\/applications\/[^/]+\/app_versions$/.test(url.pathname);
      if (req.method === 'GET' && versionsMatch) {
        sendJson(res, 200, { code: 0, msg: 'ok', data: { items: [{
          version: '1.2.3', version_id: 'ov_hosted_pending', status: 3,
          scopes: [{ scope: 'im:resource', token_types: ['user'] }],
        }] } });
        return;
      }
      const appInfoMatch = /^\/open-apis\/application\/v6\/applications\/[^/]+$/.test(url.pathname);
      if (req.method === 'GET' && appInfoMatch) {
        sendJson(res, 200, { code: 0, msg: 'ok', data: { app: {
          online_version_id: 'ov_hosted_online',
          scopes: stack.controls.applicationScopes ?? [
            { scope: 'im:message', token_types: ['tenant', 'user'] },
            { scope: 'contact:user.base:readonly', token_types: ['tenant'] },
          ],
          security: { redirect_urls: [] },
          event: { subscription_type: 'websocket', subscribed_events: ['im.message.receive_v1'] },
          callback_info: { callback_type: 'websocket', subscribed_callbacks: ['card.action.trigger'] },
        } } });
        return;
      }
      const configMatch = /^\/open-apis\/application\/v7\/applications\/[^/]+\/config$/.test(url.pathname);
      if (req.method === 'PATCH' && configMatch) {
        sendJson(res, 200, { code: 0, msg: 'ok' });
        return;
      }

      const contactMatch = /^\/open-apis\/contact\/v3\/users\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && contactMatch) {
        const id = decodeURIComponent(contactMatch[1]!);
        sendJson(res, 200, { code: 0, msg: 'ok', data: { user: {
          open_id: id.startsWith('ou_') ? id : 'ou_hosted_owner',
          union_id: id.startsWith('on_') ? id : 'on_hosted_owner',
          user_id: id,
          email: 'owner@example.com',
        } } });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/open-apis/contact/v3/users/batch_get_id') {
        const raw = await readBody(req);
        rec.bodyText = raw.toString('utf8');
        rec.bodySha256 = sha256(raw);
        const body = JSON.parse(rec.bodyText || '{}') as { emails?: string[]; mobiles?: string[] };
        const values = [...(body.emails ?? []), ...(body.mobiles ?? [])];
        const union = url.searchParams.get('user_id_type') === 'union_id';
        sendJson(res, 200, { code: 0, msg: 'ok', data: { user_list: values.map(value => ({
          ...(value.includes('@') ? { email: value } : { mobile: value }),
          user_id: union ? 'on_hosted_owner' : 'ou_hosted_owner',
        })) } });
        return;
      }

      const memberProbe = /^\/open-apis\/im\/v1\/chats\/[^/]+\/members\/is_in_chat$/.test(url.pathname);
      if (req.method === 'GET' && memberProbe) {
        sendJson(res, 200, { code: 0, msg: 'ok', data: { is_in_chat: true } });
        return;
      }

      // multipart 上传：im.image.create / im.file.create
      const isImageUpload = req.method === 'POST' && url.pathname === '/open-apis/im/v1/images';
      const isFileUpload = req.method === 'POST' && url.pathname === '/open-apis/im/v1/files';
      if (isImageUpload || isFileUpload) {
        const raw = await readBody(req);
        if (stack.controls.uploadFaults.length > 0) {
          const fault = stack.controls.uploadFaults.shift()!;
          sendJson(res, fault.status, fault.body ?? { code: 50000, msg: 'mock upload fault' });
          return;
        }
        const { fields, parts } = parseMultipart(raw, req.headers['content-type'] as string | undefined);
        const filePart = parts.find((p) => p.name === 'image' || p.name === 'file') ?? parts[0];
        if (!filePart) {
          sendJson(res, 400, { code: 400, msg: 'no file part in multipart' });
          return;
        }
        const up: UploadRecord = {
          id: ++uploadSeq,
          kind: isImageUpload ? 'image' : 'file',
          fields,
          fileField: filePart.name,
          filename: filePart.filename,
          contentType: filePart.contentType,
          size: filePart.data.length,
          sha256: sha256(filePart.data),
          at: Date.now(),
        };
        stack.uploads.push(up);
        rec.bodySha256 = up.sha256;
        rec.bodyBytes = up.size;
        if (isImageUpload) {
          sendJson(res, 200, { code: 0, msg: 'success', data: { image_key: `img_mock_${randomBytes(8).toString('hex')}` } });
        } else {
          sendJson(res, 200, {
            code: 0,
            msg: 'success',
            data: { file_key: `file_mock_${randomBytes(8).toString('hex')}`, file_name: fields.file_name ?? filePart.filename ?? 'upload' },
          });
        }
        return;
      }

      // Range 资源下载。
      const resourceMatch =
        /^\/open-apis\/im\/v1\/messages\/[^/]+\/resources\/[^/]+$/.exec(url.pathname)
        || /^\/open-apis\/im\/v1\/images\/[^/]+$/.exec(url.pathname)
        || /^\/open-apis\/drive\/v1\/medias\/[^/]+\/download$/.exec(url.pathname);
      if (req.method === 'GET' && resourceMatch) {
        const payload = rangePayload();
        const range = req.headers.range;
        const m = range ? /^bytes=(\d+)-(\d+)$/.exec(range.trim()) : null;
        if (m) {
          const start = Number(m[1]);
          const end = Number(m[2]);
          if (start >= payload.length || end >= payload.length || start > end) {
            res.writeHead(416, { 'content-range': `bytes */${payload.length}` });
            res.end('invalid range');
            return;
          }
          const slice = payload.subarray(start, end + 1);
          res.writeHead(206, {
            'content-type': 'application/octet-stream',
            'content-range': `bytes ${start}-${end}/${payload.length}`,
            'accept-ranges': 'bytes',
            'content-length': String(slice.length),
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'accept-ranges': 'bytes',
          'content-length': String(payload.length),
        });
        res.end(payload);
        return;
      }

      sendJson(res, 404, { code: 404, msg: `mock upstream unknown route: ${url.pathname}` });
    } catch (e) {
      if (process.env.HOSTED_EDGE_DEBUG) console.error('[upstream] handler error', url.pathname, (e as Error)?.message);
      if (!res.headersSent) sendJson(res, 500, { code: 500, msg: `mock upstream error: ${(e as Error)?.message}` });
      else res.destroy();
    }
  });

  stack.upstreamPort = await listen(upstreamServer);
  stack.upstreamBase = `http://127.0.0.1:${stack.upstreamPort}`;

  // 平台 Token Broker 原型：启动即用平台专属 secret 换一次 mock TAT。
  const minted = await postJson(
    stack.upstreamPort,
    '/open-apis/auth/v3/tenant_access_token/internal',
    { app_id: HOSTED_APP_ID, app_secret: PLATFORM_SECRET_CANARY },
    { 'x-mock-role': 'platform-edge' },
  );
  if (minted.status !== 200 || !minted.json?.tenant_access_token) {
    throw new Error(`mock platform TAT mint failed: ${minted.status}`);
  }
  const platformTat = minted.json.tenant_access_token as string;
  // 这次换票已由 upstream handler 记入 stack.tokenExchanges（body 含平台专属 secret canary）。

  // ---------- mock Hosted Edge 平台代理 ----------
  const edgeServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const proxyMatch = /^\/v1\/machine\/hosted-bots\/([^/]+)\/lark-proxy(\/.*)?$/.exec(url.pathname);
    const oauthMatch = /^\/v1\/machine\/hosted-bots\/([^/]+)\/lark-oauth\/([^/]+)$/.exec(url.pathname);
    if (!proxyMatch && !oauthMatch) {
      stack.requests.push({
        id: ++requestSeq, role: 'machine->edge', method: req.method ?? 'GET', url: req.url ?? '/',
        path: url.pathname, headers: req.headers, at: Date.now(),
      });
      sendJson(res, 404, { error: 'unknown_edge_route' });
      return;
    }
    const appId = decodeURIComponent((proxyMatch ?? oauthMatch)![1]);
    const upstreamPath = proxyMatch?.[2] || '/';

    const machineRecord: RecordedRequest = {
      id: ++requestSeq, role: 'machine->edge', method: req.method ?? 'GET', url: req.url ?? '/',
      path: url.pathname, headers: req.headers, at: Date.now(),
    };
    // Record denied requests too; otherwise a wrong-hbt regression is invisible
    // to the very canary/header assertions intended to catch it.
    stack.requests.push(machineRecord);

    if (appId !== HOSTED_APP_ID) {
      sendJson(res, 403, { error: 'hosted_auth_failed', reason: 'wrong_app' });
      return;
    }
    if (req.headers.authorization !== `Bearer ${HOSTED_HBT}`) {
      sendJson(res, 401, { error: 'hosted_auth_failed', reason: 'bad_hbt' });
      return;
    }
    if (
      req.headers['x-botmux-hosted-bot-id'] !== HOSTED_BOT_ID
      || Number(req.headers['x-botmux-hosted-generation']) !== HOSTED_GENERATION
      || Number(req.headers['x-botmux-hosted-incarnation']) !== HOSTED_INCARNATION
      || typeof req.headers['x-botmux-request-id'] !== 'string'
    ) {
      sendJson(res, 400, { error: 'hosted_auth_failed', reason: 'bad_hosted_headers' });
      return;
    }

    if (oauthMatch) {
      const operation = oauthMatch[2];
      const raw = await readBody(req, 64 * 1024);
      machineRecord.bodyText = raw.toString('utf8');
      machineRecord.bodyBytes = raw.length;
      let body: Record<string, unknown>;
      try { body = JSON.parse(machineRecord.bodyText) as Record<string, unknown>; }
      catch {
        sendJson(res, 400, { error: 'invalid_request' });
        return;
      }
      if (req.method !== 'POST' || url.search || !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        sendJson(res, 400, { error: 'invalid_request' });
        return;
      }
      const scripted = stack.controls.oauthResponder?.(operation, body);
      if (scripted) {
        sendJson(res, scripted.status ?? 200, scripted.body, scripted.headers);
        return;
      }
      if (operation === 'device-begin') {
        sendJson(res, 200, {
          device_code: 'hosted-device-code', verification_uri_complete: 'https://accounts.example.test/device?code=hosted',
          expires_in: 300, interval: 1,
        });
      } else if (operation === 'h5-exchange') {
        sendJson(res, 200, { openId: 'ou_hosted_h5', unionId: 'on_hosted_h5' });
      } else if (operation === 'exchange' || operation === 'refresh' || operation === 'device-poll') {
        sendJson(res, 200, {
          access_token: `hosted-${operation}-access`, refresh_token: `hosted-${operation}-refresh`,
          token_type: 'Bearer', expires_in: 3600, refresh_token_expires_in: 7200,
          scope: 'im:message:readonly offline_access',
        });
      } else {
        sendJson(res, 404, { error: 'unknown_oauth_operation' });
      }
      return;
    }

    const upstreamUrlPath = `${upstreamPath}${url.search}`;
    const forwardHeaders: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (lk === 'authorization' || lk === 'cookie' || lk === 'host') continue;
      if (lk === 'connection' || lk === 'transfer-encoding' || lk === 'content-length') continue;
      if (lk.startsWith('x-botmux-')) continue;
      forwardHeaders[k] = v;
    }
    forwardHeaders.authorization = `Bearer ${platformTat}`;
    forwardHeaders['x-mock-role'] = 'platform-edge';

    const upReq = http.request(
      { hostname: '127.0.0.1', port: stack.upstreamPort, path: upstreamUrlPath, method: req.method, headers: forwardHeaders },
      (upRes) => {
        const respHeaders: Record<string, string | string[] | undefined> = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          const lk = k.toLowerCase();
          if (lk === 'connection' || lk === 'transfer-encoding') continue;
          respHeaders[k] = v;
        }
        res.writeHead(upRes.statusCode ?? 502, respHeaders);
        upRes.pipe(res);
      },
    );
    upReq.on('error', (e) => {
      if (process.env.HOSTED_EDGE_DEBUG) console.error('[edge] upstream request error', upstreamUrlPath, (e as Error)?.message);
      if (!res.headersSent) sendJson(res, 502, { error: 'edge_upstream_unavailable', detail: (e as Error)?.message });
      else res.destroy();
    });
    req.on('error', () => upReq.destroy());

    // 流式计数（不缓冲 body）。
    let chunks = 0;
    let bytes = 0;
    const recordedBody: Buffer[] = [];
    req.on('data', (c: Buffer | string) => {
      const buffer = Buffer.isBuffer(c) ? c : Buffer.from(c);
      chunks++;
      bytes += buffer.length;
      recordedBody.push(buffer);
    });
    req.on('end', () => {
      machineRecord.bodyBytes = bytes;
      machineRecord.bodyText = Buffer.concat(recordedBody).toString('utf8');
      if (chunks > 0 || bytes > 0) stack.forwardChunkStats.push({ path: upstreamPath, chunks, bytes });
    });

    req.pipe(upReq);
  });

  stack.edgePort = await listen(edgeServer);
  stack.edgeBase = `http://127.0.0.1:${stack.edgePort}`;

  return stack;
}

/** 汇总所有机器→edge 请求中出现过的字符串（用于 secret canary 扫描）。 */
export function machineTrafficText(stack: MockStack): string {
  return stack.requests
    .filter((r) => r.role === 'machine->edge')
    .map((r) => `${r.method} ${r.url}\n${JSON.stringify(r.headers)}\n${r.bodyText ?? ''}`)
    .join('\n---\n');
}

/** 汇总所有 edge→upstream 流量文本（用于断言平台 secret 只出现在换票记录）。 */
export function upstreamTrafficText(stack: MockStack): string {
  return stack.requests
    .filter((r) => r.role === 'edge->upstream')
    .map((r) => `${r.method} ${r.path}\n${JSON.stringify(r.headers)}\n${r.bodyText ?? ''}`)
    .join('\n---\n');
}
