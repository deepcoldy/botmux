import type { IncomingMessage, ServerResponse } from 'node:http';

import { compressBufferedPayload, mergeVary } from '../utils/http-compression.js';

/** Write a JSON HTTP response without coupling callers to a feature module. */
export function jsonRes(res: ServerResponse, status: number, body: unknown, req?: IncomingMessage): void {
  const payload = JSON.stringify(body);
  // 真实 node:http / Bun 的 ServerResponse 都带 res.req；显式入参仅用于测试。
  const request = req ?? (res as ServerResponse & { req?: IncomingMessage }).req;
  const compressed = compressBufferedPayload(request, payload, { profile: 'api' });
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  // 生产路径（拿得到请求）统一声明 Vary，保证压缩/未压缩变体缓存选择正确；
  // 纯 mock res 的单测没有 req 或 getHeader，保持历史头集合不变。
  if (request && typeof res.getHeader === 'function') {
    headers.vary = mergeVary(res.getHeader('vary') as string | string[] | undefined);
  }
  if (compressed) {
    headers['content-encoding'] = compressed.encoding;
    headers['content-length'] = String(compressed.body.length);
  }
  res.writeHead(status, headers);
  res.end(compressed ? compressed.body : payload);
}
