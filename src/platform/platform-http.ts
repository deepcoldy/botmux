// 平台 HTTP 请求助手：支持强制 IP 协议族（family 4/6）的 JSON POST。
// 不用全局 fetch（undici）是因为它不透传 family、也不做 happy-eyeballs——
// IPv4 路由黑洞的机器上会直接 "fetch failed"；node:http(s) 的 family 选项
// 走 dns.lookup 单协议族解析，能确定性地把连接钉在 IPv4 或 IPv6 上。
import { request as httpsRequest } from 'node:https';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';

export interface PostJsonResult {
  status: number;
  json: unknown;
}

export interface PostJsonOptions {
  /** 强制 IP 协议族：4 / 6；缺省跟随系统默认解析（含 net 层 happy-eyeballs）。 */
  family?: 4 | 6;
  timeoutMs?: number;
  /** 附加请求头（如 `Authorization: Bearer <machineToken>`）。不能覆盖 content-* 两个。 */
  headers?: Record<string, string>;
  /**
   * 不复用连接池里的 keep-alive 连接：本次请求单独建连（`agent: false`）并带
   * `Connection: close`，用完即关。缺省（false）沿用全局 agent——Node ≥19 与 Bun
   * 的全局 agent 都默认 keep-alive，空闲约 5 秒内的下一次请求会复用上一条连接；
   * 那条连接若已在路径上静默失效（对端/中间设备丢了状态却没回 RST），请求会
   * 一直等到 {@link timeoutMs} 才失败。
   */
  freshConnection?: boolean;
  /** 中止即销毁底层请求与连接（调用方的总时长上限靠它真正落地）。 */
  signal?: AbortSignal;
  /** Optional response-byte ceiling for callers that accept remote documents. */
  maxResponseBytes?: number;
}

function bindAbort(
  req: Pick<ClientRequest, 'destroy' | 'once'>,
  signal: AbortSignal | undefined,
  onAbortError: (err: Error) => void,
): () => void {
  if (!signal) return () => {};
  let active = true;
  const cleanup = (): void => {
    if (!active) return;
    active = false;
    signal.removeEventListener('abort', abort);
  };
  const abort = (): void => {
    cleanup();
    const err = new Error('请求已中止');
    onAbortError(err);
    req.destroy(err);
  };
  signal.addEventListener('abort', abort, { once: true });
  req.once('close', cleanup);
  return cleanup;
}

function requestJson(
  method: 'POST' | 'GET' | 'DELETE',
  url: string,
  payload: Buffer | undefined,
  opts: PostJsonOptions,
): Promise<PostJsonResult> {
  const { family, timeoutMs = 10_000, headers, freshConnection, signal, maxResponseBytes } = opts;
  const u = new URL(url);
  if (signal?.aborted) {
    return Promise.reject(new Error('请求已中止'));
  }
  const doRequest = u.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeRes: IncomingMessage | undefined;
    let unbindAbort = (): void => {};

    const settleResolve = (result: PostJsonResult): void => {
      if (settled) return;
      settled = true;
      unbindAbort();
      resolve(result);
    };
    const settleReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      unbindAbort();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const req = doRequest(
      {
        host: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method,
        family,
        timeout: timeoutMs,
        ...(freshConnection ? { agent: false } : {}),
      },
      (res) => {
        activeRes = res;
        if (settled) {
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let overflow = false;
        res.on('data', (c: Buffer) => {
          if (overflow || settled) return;
          total += c.length;
          if (maxResponseBytes !== undefined && total > maxResponseBytes) {
            overflow = true;
            const error = new Error('response_too_large');
            // Node does not consistently emit a request error when the final
            // response chunk overflows. Settle explicitly; destroy only stops I/O.
            settleReject(error);
            res.destroy(error);
            req.destroy(error);
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          if (overflow || settled) return;
          let json: unknown = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            /* 非 JSON 响应按空对象处理，调用方看 status */
          }
          settleResolve({ status: res.statusCode || 0, json });
        });
        res.on('error', settleReject);
      },
    );
    req.on('timeout', () => {
      const err = new Error(`连接超时（${timeoutMs}ms）`);
      settleReject(err);
      req.destroy(err);
    });
    req.on('error', settleReject);
    unbindAbort = bindAbort(req, signal, (err) => {
      settleReject(err);
      if (activeRes && !activeRes.destroyed) activeRes.destroy(err);
    });
    // HTTP agent diagnostics can include constructor options on older Node
    // versions. Attach credentials and request headers after construction.
    try {
      for (const [name, value] of Object.entries(headers ?? {})) req.setHeader(name, value);
      if (freshConnection) req.setHeader('connection', 'close');
      if (payload !== undefined) {
        req.setHeader('content-type', 'application/json');
        req.setHeader('content-length', payload.length);
        req.end(payload);
      } else {
        req.setHeader('accept', 'application/json');
        req.end();
      }
    } catch (error) {
      settleReject(error);
      req.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export function postJson(url: string, body: unknown, opts: PostJsonOptions = {}): Promise<PostJsonResult> {
  if (opts.signal?.aborted) {
    new URL(url);
    return Promise.reject(new Error('请求已中止'));
  }
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  return requestJson('POST', url, payload, opts);
}

/** 同 {@link postJson} 的连接口径（含 family 钉死），只是不带请求体的 GET。 */
export function getJson(url: string, opts: PostJsonOptions = {}): Promise<PostJsonResult> {
  return requestJsonWithoutBody('GET', url, opts);
}

export function deleteJson(url: string, opts: PostJsonOptions = {}): Promise<PostJsonResult> {
  return requestJsonWithoutBody('DELETE', url, opts);
}

function requestJsonWithoutBody(method: 'GET' | 'DELETE', url: string, opts: PostJsonOptions): Promise<PostJsonResult> {
  return requestJson(method, url, undefined, opts);
}
