import { createHash } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { jsonRes } from '../src/dashboard/http.js';
import {
  CompressedAssetCache,
  encodingEtag,
  MIN_COMPRESS_BYTES,
  ifNoneMatchMatches,
  installBufferedCompression,
  isCompressedBinaryPath,
  isCompressibleContentType,
  mergeVary,
  parseAcceptEncoding,
  selectContentEncoding,
  sendStaticAsset,
} from '../src/utils/http-compression.js';

/* ------------------------------------------------------------------ */
/* 纯函数：Accept-Encoding 协商                                         */
/* ------------------------------------------------------------------ */

describe('selectContentEncoding', () => {
  it('gzip, deflate, br（同 q=1）按 br 优先', () => {
    expect(selectContentEncoding('gzip, deflate, br')).toBe('br');
  });

  it('只有 gzip 时选 gzip', () => {
    expect(selectContentEncoding('gzip')).toBe('gzip');
  });

  it('br;q=0 被禁止时回退 gzip', () => {
    expect(selectContentEncoding('br;q=0, gzip')).toBe('gzip');
  });

  it('br 与 gzip 都 q=0 时返回 null（identity）', () => {
    expect(selectContentEncoding('br;q=0, gzip;q=0')).toBeNull();
  });

  it('无 Accept-Encoding 头时返回 null（按约定回退 identity）', () => {
    expect(selectContentEncoding(undefined)).toBeNull();
    expect(selectContentEncoding('')).toBeNull();
  });

  it('严格按 q 权重选择：gzip q=1 胜过 br q=0.5', () => {
    expect(selectContentEncoding('br;q=0.5, gzip;q=1')).toBe('gzip');
    expect(selectContentEncoding('br;q=1, gzip;q=0.5')).toBe('br');
  });

  it('同 q 时 br 优先于 gzip（与书写顺序无关）', () => {
    expect(selectContentEncoding('gzip;q=1, br;q=1')).toBe('br');
  });

  it('支持 * 通配与 x-gzip 别名', () => {
    expect(selectContentEncoding('*')).toBe('br');
    expect(selectContentEncoding('x-gzip')).toBe('gzip');
    expect(selectContentEncoding('br;q=0, *;q=0.1')).toBe('gzip');
  });

  it('接受合法的零位小数 q=0. / q=1.（RFC qvalue），q=0. 仍表示禁止', () => {
    expect(selectContentEncoding('br;q=0., gzip;q=0.')).toBeNull();
    expect(selectContentEncoding('br;q=0., gzip')).toBe('gzip');
    expect(parseAcceptEncoding('br;q=0.').get('br')).toBe(0);
    expect(parseAcceptEncoding('gzip;q=1.').get('gzip')).toBe(1);
  });

  it('数组形式头（Node 原始 headers 类型）可解析', () => {
    expect(selectContentEncoding(['gzip', 'br'])).toBe('br');
  });

  it('同 q 时显式声明的编码优先于 * 通配符', () => {
    expect(selectContentEncoding('gzip, *')).toBe('gzip');
    expect(selectContentEncoding('*;q=0.8, gzip;q=0.8')).toBe('gzip');
    expect(selectContentEncoding('*;q=0.9, gzip;q=0.5')).toBe('br');
  });

  it('非法 q 参数按 0 处理而不是回退为 1', () => {
    expect(selectContentEncoding('gzip;q=abc')).toBeNull();
    expect(selectContentEncoding('br;q=-0.5, gzip;q=0.5')).toBe('gzip');
    expect(selectContentEncoding('br;q=, gzip')).toBe('gzip');
  });
});

describe('parseAcceptEncoding', () => {
  it('解析 q 值并收敛非法区间', () => {
    const prefs = parseAcceptEncoding('br;q=0.8, gzip;q=0');
    expect(prefs.get('br')).toBeCloseTo(0.8);
    expect(prefs.get('gzip')).toBe(0);
    expect(parseAcceptEncoding('br;q=9').get('br')).toBe(1);
    expect(parseAcceptEncoding('gzip;q=abc').get('gzip')).toBe(0);
    expect(parseAcceptEncoding('gzip;q=-0.5').get('gzip')).toBe(0);
    expect(parseAcceptEncoding('gzip;q=').get('gzip')).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* 纯函数：MIME / 二进制 / Vary / ETag                                 */
/* ------------------------------------------------------------------ */

describe('isCompressibleContentType', () => {
  it.each([
    'text/html; charset=utf-8',
    'text/css',
    'text/plain',
    'application/javascript',
    'text/javascript; charset=utf-8',
    'application/json',
    'application/json; charset=utf-8',
    'image/svg+xml',
    'application/xml',
    'application/ld+json',
  ])('可压缩：%s', (ct) => {
    expect(isCompressibleContentType(ct)).toBe(true);
  });

  it.each([
    'text/event-stream',
    'image/png',
    'image/webp',
    'font/woff2',
    'application/wasm',
    'video/mp4',
    'application/octet-stream',
    undefined,
  ])('不可压缩：%s', (ct) => {
    expect(isCompressibleContentType(ct)).toBe(false);
  });
});

describe('isCompressedBinaryPath', () => {
  it.each(['/assets/logo.png', 'chunks/a.JPG', 'font.woff2', 'x.wasm', 'a.mp4', 'b.webp', 'c.gif'])
    ('识别为已压缩二进制：%s', (p) => {
      expect(isCompressedBinaryPath(p)).toBe(true);
    });
  it.each(['chunks/app.js', 'style.css', 'index.html', 'data.json', 'icon.svg'])
    ('文本资源不拦截：%s', (p) => {
      expect(isCompressedBinaryPath(p)).toBe(false);
    });
});

describe('mergeVary', () => {
  it('追加 Accept-Encoding 并保留既有值', () => {
    expect(mergeVary('Origin')).toBe('Origin, Accept-Encoding');
  });
  it('已存在时去重（Accept-Encoding 统一收敛到末尾）', () => {
    expect(mergeVary('Accept-Encoding, Origin')).toBe('Origin, Accept-Encoding');
  });
  it('Vary: * 保持 *', () => {
    expect(mergeVary('*')).toBe('*');
  });
});

describe('encodingEtag / ifNoneMatchMatches', () => {
  const base = 'W/"1a2b-3c4d"';
  it('按编码追加后缀', () => {
    expect(encodingEtag(base, 'br')).toBe('W/"1a2b-3c4d-br"');
    expect(encodingEtag(base, 'gzip')).toBe('W/"1a2b-3c4d-gzip"');
  });
  it('命中精确 ETag 与逗号列表，忽略 W/ 强弱前缀', () => {
    const br = encodingEtag(base, 'br');
    expect(ifNoneMatchMatches(br, br)).toBe(true);
    expect(ifNoneMatchMatches('W/"other", ' + br, br)).toBe(true);
    expect(ifNoneMatchMatches('"1a2b-3c4d-br"', br)).toBe(true);
    expect(ifNoneMatchMatches('*', br)).toBe(true);
  });
  it('不同编码后缀不串匹配', () => {
    const br = encodingEtag(base, 'br');
    const gz = encodingEtag(base, 'gzip');
    expect(ifNoneMatchMatches(gz, br)).toBe(false);
    expect(ifNoneMatchMatches(undefined, br)).toBe(false);
  });
});

describe('CompressedAssetCache', () => {
  it('按 (relPath, etag, encoding) 隔离并命中', () => {
    const cache = new CompressedAssetCache();
    const a = Buffer.from('a');
    const b = Buffer.from('b');
    cache.set('app.js', 'W/"1-2"', 'br', a);
    cache.set('app.js', 'W/"1-2"', 'gzip', b);
    expect(cache.get('app.js', 'W/"1-2"', 'br')).toBe(a);
    expect(cache.get('app.js', 'W/"1-2"', 'gzip')).toBe(b);
    expect(cache.get('app.js', 'W/"9-9"', 'br')).toBeUndefined();
  });

  it('LRU 有界：超过 maxEntries 淘汰最久未用', () => {
    const cache = new CompressedAssetCache(2);
    cache.set('a', 'e', 'br', Buffer.from('1'));
    cache.set('b', 'e', 'br', Buffer.from('2'));
    // 访问 a，使 b 成为最久未用
    expect(cache.get('a', 'e', 'br')).toBeDefined();
    cache.set('c', 'e', 'br', Buffer.from('3'));
    expect(cache.get('b', 'e', 'br')).toBeUndefined();
    expect(cache.get('a', 'e', 'br')).toBeDefined();
    expect(cache.get('c', 'e', 'br')).toBeDefined();
  });
});

/* ------------------------------------------------------------------ */
/* 真实 HTTP 端到端：静态 seam + jsonRes + 中央拦截器                   */
/* ------------------------------------------------------------------ */

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function rawRequest(
  origin: string,
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${origin}${path}`, options, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers as Record<string, string | string[] | undefined>,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

function makeCompressibleText(prefix: string, repeat: number): Buffer {
  return Buffer.from(`${prefix}\n${'const payload = "会话列表与历史消息的可压缩文本内容 '.repeat(repeat)}`);
}

const bigJs = makeCompressibleText('// dashboard chunk', 900); // ~40KB
// 刻意落在阈值之下、却高度可压缩（压缩后远小于原文）：用来钉住阈值本身，
// 而不是被「压缩后不得变大」的兜底分支掩盖。长度从 MIN_COMPRESS_BYTES 派生，
// 避免调整阈值时钉死字面量制造无意义红灯。
const smallJs = Buffer.from(`// sub-threshold asset\n${'x'.repeat(MIN_COMPRESS_BYTES - 64)}`);
const bigCss = makeCompressibleText('.dashboard-panel { color: #123456; }', 1200);
// 1.2KB 的 PNG 魔数开头二进制（其余填充不可压缩字节也无所谓，MIME 已拦截）。
const pngBytes = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(2048, 0x5a),
]);
// 确定性高熵、实际压缩不会变小的 JS（哈希链填充），用来钉「压缩不缩小时
// 200 与 304 必须都回 identity + 基础 ETag」的表示一致性。
const incompressibleJs = Buffer.concat(
  Array.from({ length: 128 }, (_, i) => createHash('sha256').update(`incompressible-${i}`).digest()),
); // 128 * 32 = 4096B

const bigJson = {
  ok: true,
  sessions: Array.from({ length: 240 }, (_, i) => ({
    sessionId: `sess-${i.toString(36)}-${'a'.repeat(12)}`,
    chatId: `oc_${i}`,
    title: `跨海会话标题示例 ${i} `.repeat(4),
    preview: '这是一段较长的会话预览文本，用于验证 JSON 压缩率。'.repeat(6),
    messages: Array.from({ length: 12 }, (_, j) => ({ id: `${i}-${j}`, text: '消息内容 '.repeat(8) })),
  })),
};
const bigJsonText = JSON.stringify(bigJson);
// 同样刻意压在 1024 阈值之下但高度可压缩。
// 同样压在阈值之下但高度可压缩；长度从 MIN_COMPRESS_BYTES 派生。
const smallJson = { ok: true, note: 'y'.repeat(MIN_COMPRESS_BYTES - 64) };

describe('压缩 HTTP 行为（真实 node:http 服务器）', () => {
  let server: Server;
  let origin: string;
  let cache: CompressedAssetCache;

  beforeAll(async () => {
    cache = new CompressedAssetCache();
    server = createServer((req, res) => {
      installBufferedCompression(req, res);
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;

      if (pathname === '/static/big-js') {
        return sendStaticAsset({
          req, res, relPath: 'chunks/big.js', baseEtag: 'W/"1000-abc001"',
          contentType: 'application/javascript', cacheControl: 'public, max-age=31536000, immutable',
          size: bigJs.length, loadRaw: () => bigJs, cache,
        });
      }
      if (pathname === '/static/big-css') {
        return sendStaticAsset({
          req, res, relPath: 'style.css', baseEtag: 'W/"2000-def002"',
          contentType: 'text/css; charset=utf-8', cacheControl: 'no-cache',
          size: bigCss.length, loadRaw: () => bigCss, cache,
        });
      }
      if (pathname === '/static/small-js') {
        return sendStaticAsset({
          req, res, relPath: 'app.js', baseEtag: 'W/"20-003"',
          contentType: 'application/javascript', cacheControl: 'no-cache',
          size: smallJs.length, loadRaw: () => smallJs, cache,
        });
      }
      if (pathname === '/static/png') {
        return sendStaticAsset({
          req, res, relPath: 'brand.png', baseEtag: 'W/"800-004"',
          contentType: 'image/png', cacheControl: 'public, max-age=31536000, immutable',
          size: pngBytes.length, loadRaw: () => pngBytes, cache,
        });
      }
      if (pathname === '/static/dynamic-index') {
        return sendStaticAsset({
          req, res, relPath: 'index.html', baseEtag: 'W/"9-005"',
          contentType: 'text/html; charset=utf-8', cacheControl: 'no-store',
          size: 9, dynamic: true,
          loadRaw: () => Buffer.from(`<html><body>CSRF-TOKEN-SHELL ${'x'.repeat(2000)}</body></html>`), cache,
        });
      }
      if (pathname === '/json/big') return jsonRes(res, 200, bigJson, req);
      if (pathname === '/json/small') return jsonRes(res, 200, smallJson, req);
      if (pathname === '/direct/big-json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(bigJsonText);
      }
      if (pathname === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(`event: bots.changed\ndata: ${JSON.stringify({ n: 1 })}\n\n`);
        return res.end();
      }
      if (pathname === '/preencoded') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
        });
        return res.end(gzipSync(Buffer.from(bigJsonText)));
      }
      if (pathname === '/flush-early') {
        // 显式 flushHeaders 已提交原始头（含原始 Content-Length、无 CE），
        // 之后的 buffered end 绝不能再压缩，否则头是 identity、体是压缩字节。
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(bigJsonText),
        });
        res.flushHeaders?.();
        return res.end(bigJsonText);
      }
      if (pathname === '/latin1') {
        // end(chunk, encoding) 的编码必须被尊重：latin1 字符串按单字节编码后压缩，
        // 不能被当成 UTF-8 重新编码（否则解压后字节数/内容都错）。
        const latin1 = 'äöü'.repeat(1000); // 3000 个 latin1 字节 / 6000 个 UTF-8 字节
        res.writeHead(200, { 'content-type': 'text/plain; charset=latin1' });
        return res.end(latin1, 'latin1');
      }
      if (pathname === '/raw-array') {
        // 原生 raw-array writeHead 重载必须逐字保留，不能被 Object.entries 改成数字头名。
        res.writeHead(200, ['Content-Type', 'application/json', 'X-Test', 'yes'] as unknown as Record<string, unknown>);
        return res.end(bigJsonText);
      }
      if (pathname === '/incompressible') {
        return sendStaticAsset({
          req, res, relPath: 'random.js', baseEtag: 'W/"4096-deadbeef"',
          contentType: 'application/javascript', cacheControl: 'no-cache',
          size: incompressibleJs.length, loadRaw: () => incompressibleJs, cache,
        });
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo | null;
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    // 兼容 Bun 1.4.0：closeAllConnections 后再 close 可能抛 ERR_SERVER_NOT_RUNNING。
    try { server.closeAllConnections(); } catch { /* noop */ }
    await new Promise<void>((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
  });

  it('br 协商：选 br、逐字节还原、显著变小、带 Vary', async () => {
    const r = await rawRequest(origin, '/static/big-js', { headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBe('br');
    expect(String(r.headers['vary'])).toContain('Accept-Encoding');
    expect(r.headers.etag).toBe('W/"1000-abc001-br"');
    const restored = brotliDecompressSync(r.body);
    expect(restored.equals(bigJs)).toBe(true);
    expect(r.body.length).toBeLessThan(bigJs.length / 2);
  });

  it('gzip 协商：选 gzip 且可还原', async () => {
    const r = await rawRequest(origin, '/static/big-css', { headers: { 'Accept-Encoding': 'gzip' } });
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(r.headers.etag).toBe('W/"2000-def002-gzip"');
    expect(gunzipSync(r.body).equals(bigCss)).toBe(true);
  });

  it('br;q=0, gzip → gzip；双 q=0 或无 AE → identity', async () => {
    const denied = await rawRequest(origin, '/static/big-js', { headers: { 'Accept-Encoding': 'br;q=0, gzip' } });
    expect(denied.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(denied.body).equals(bigJs)).toBe(true);

    const allDenied = await rawRequest(origin, '/static/big-js', { headers: { 'Accept-Encoding': 'br;q=0, gzip;q=0' } });
    expect(allDenied.headers['content-encoding']).toBeUndefined();
    expect(allDenied.body.equals(bigJs)).toBe(true);
    expect(allDenied.headers.etag).toBe('W/"1000-abc001"');

    const none = await rawRequest(origin, '/static/big-js');
    expect(none.headers['content-encoding']).toBeUndefined();
    expect(none.body.equals(bigJs)).toBe(true);
  });

  it('ETag 304：同编码命中，跨编码隔离不串缓存', async () => {
    const br = await rawRequest(origin, '/static/big-js', { headers: { 'Accept-Encoding': 'br' } });
    const brEtag = String(br.headers.etag);
    const gz = await rawRequest(origin, '/static/big-js', { headers: { 'Accept-Encoding': 'gzip' } });
    const gzEtag = String(gz.headers.etag);
    expect(brEtag).not.toBe(gzEtag);

    const hitBr = await rawRequest(origin, '/static/big-js', {
      headers: { 'Accept-Encoding': 'br', 'If-None-Match': brEtag },
    });
    expect(hitBr.status).toBe(304);
    expect(hitBr.body.length).toBe(0);
    expect(hitBr.headers.etag).toBe(brEtag);
    expect(hitBr.headers['content-encoding']).toBe('br');
    // RFC 7232：304 必须带回与 200 一致的缓存指令与类型，不能丢。
    expect(hitBr.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(String(hitBr.headers['content-type'])).toContain('javascript');
    expect(String(hitBr.headers.vary)).toContain('Accept-Encoding');

    // 持有 br 的 ETag 但本次只要 gzip：候选 ETag 不同 → 200 回 gzip 体。
    const cross = await rawRequest(origin, '/static/big-js', {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': brEtag },
    });
    expect(cross.status).toBe(200);
    expect(cross.headers['content-encoding']).toBe('gzip');
    expect(cross.headers.etag).toBe(gzEtag);
    expect(gunzipSync(cross.body).equals(bigJs)).toBe(true);

    // 同编码 gzip 304 正常命中。
    const hitGz = await rawRequest(origin, '/static/big-js', {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': gzEtag },
    });
    expect(hitGz.status).toBe(304);
  });

  it('HEAD 与 GET 的 Content-Encoding/Length/ETag/Vary 完全一致且无 body', async () => {
    const get = await rawRequest(origin, '/static/big-js', { headers: { 'Accept-Encoding': 'br' } });
    const head = await rawRequest(origin, '/static/big-js', { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } });
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    expect(head.headers['content-encoding']).toBe(get.headers['content-encoding']);
    expect(head.headers['content-length']).toBe(get.headers['content-length']);
    expect(head.headers.etag).toBe(get.headers.etag);
    expect(head.headers.vary).toBe(get.headers.vary);
    expect(Number(head.headers['content-length'])).toBe(get.body.length);
  });

  it('.png 等二进制即使 ≥1024B 也不压缩', async () => {
    const r = await rawRequest(origin, '/static/png', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.equals(pngBytes)).toBe(true);
    expect(r.headers.etag).toBe('W/"800-004"');
    expect(r.headers.vary).toBeUndefined();
  });

  it('<1024B 小文件不压缩且 ETag 无编码后缀', async () => {
    const r = await rawRequest(origin, '/static/small-js', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.equals(smallJs)).toBe(true);
    expect(r.headers.etag).toBe('W/"20-003"');
    // 可压缩类型仍声明 Vary。
    expect(String(r.headers.vary)).toContain('Accept-Encoding');
  });

  it('带 Range 时回退未压缩完整响应', async () => {
    const r = await rawRequest(origin, '/static/big-js', {
      headers: { 'Accept-Encoding': 'br', Range: 'bytes=0-99' },
    });
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.equals(bigJs)).toBe(true);
    expect(r.headers.etag).toBe('W/"1000-abc001"');
  });

  it('动态 index 按需压缩但不写入共享缓存', async () => {
    const before = cache.size;
    const r = await rawRequest(origin, '/static/dynamic-index', { headers: { 'Accept-Encoding': 'br' } });
    expect(r.headers['content-encoding']).toBe('br');
    expect(brotliDecompressSync(r.body).toString()).toContain('CSRF-TOKEN-SHELL');
    expect(cache.size).toBe(before);
    // 动态路径不做 304。
    const again = await rawRequest(origin, '/static/dynamic-index', {
      headers: { 'Accept-Encoding': 'br', 'If-None-Match': String(r.headers.etag) },
    });
    expect(again.status).toBe(200);
  });

  it('大 JSON（jsonRes）压缩并可解压还原', async () => {
    const r = await rawRequest(origin, '/json/big', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(r.headers['content-encoding']).toBe('br');
    expect(String(r.headers.vary)).toContain('Accept-Encoding');
    const restored = JSON.parse(brotliDecompressSync(r.body).toString('utf8')) as typeof bigJson;
    expect(restored).toEqual(bigJson);
    expect(r.body.length).toBeLessThan(Buffer.byteLength(bigJsonText) / 2);
  });

  it('小 JSON 绝不压缩', async () => {
    const r = await rawRequest(origin, '/json/small', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(r.body.toString('utf8'))).toEqual(smallJson);
  });

  it('直接 res.end(JSON) 的大响应由中央拦截器兜底压缩', async () => {
    const r = await rawRequest(origin, '/direct/big-json', { headers: { 'Accept-Encoding': 'gzip' } });
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(r.body).toString('utf8'))).toEqual(bigJson);
  });

  it('SSE（text/event-stream）绝不压缩、帧原样到达', async () => {
    const r = await rawRequest(origin, '/sse', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(r.headers['content-encoding']).toBeUndefined();
    const text = r.body.toString('utf8');
    expect(text).toContain('event: bots.changed');
    expect(text).toContain('"n":1');
  });

  it('上游已设置 Content-Encoding 的响应不二次压缩', async () => {
    const r = await rawRequest(origin, '/preencoded', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(r.body).toString('utf8')).toBe(bigJsonText);
  });

  it('flushHeaders 已提交头后再 buffered end：保持 identity 且 Content-Length 与原文一致', async () => {
    const r = await rawRequest(origin, '/flush-early', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.equals(Buffer.from(bigJsonText, 'utf8'))).toBe(true);
    expect(Number(r.headers['content-length'])).toBe(Buffer.byteLength(bigJsonText, 'utf8'));
  });

  it('end(string, "latin1") 的非 UTF-8 编码被尊重：压缩解压后等于 latin1 原字节', async () => {
    const latin1 = 'äöü'.repeat(1000);
    const r = await rawRequest(origin, '/latin1', { headers: { 'Accept-Encoding': 'gzip' } });
    expect(r.headers['content-encoding']).toBe('gzip');
    const restored = gunzipSync(r.body);
    expect(restored.equals(Buffer.from(latin1, 'latin1'))).toBe(true);
    expect(restored.length).toBe(3000); // latin1 单字节；UTF-8 会是 6000
  });

  it('raw-array writeHead 的头逐字保留，不被改写成数字头名', async () => {
    const r = await rawRequest(origin, '/raw-array', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(r.headers['content-type']).toBe('application/json');
    expect(r.headers['x-test']).toBe('yes');
    // raw-array 走原生立即发送，拦截器不再压缩改写。
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body.equals(Buffer.from(bigJsonText, 'utf8'))).toBe(true);
  });

  it('压缩后不缩小时：200 与 304 都回 identity + 基础 ETag，不宣告编码变体', async () => {
    const get = await rawRequest(origin, '/incompressible', { headers: { 'Accept-Encoding': 'br' } });
    expect(get.status).toBe(200);
    expect(get.headers['content-encoding']).toBeUndefined();
    expect(get.headers.etag).toBe('W/"4096-deadbeef"');
    expect(get.body.equals(incompressibleJs)).toBe(true);

    // If-None-Match: * 命中资源存在性：304 必须与实际 200 表示一致（identity/基础 ETag）。
    const notModified = await rawRequest(origin, '/incompressible', {
      headers: { 'Accept-Encoding': 'br', 'If-None-Match': '*' },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.etag).toBe('W/"4096-deadbeef"');
    expect(notModified.headers['content-encoding']).toBeUndefined();
    expect(notModified.body.length).toBe(0);
  });
});
