/**
 * Dashboard 响应压缩：Accept-Encoding 协商、可压缩 MIME 判定、br/gzip
 * 同步压缩、静态资源有界压缩缓存，以及 ETag / Vary 语义。
 *
 * 设计约束（见任务说明）：
 *  - 选择顺序为 br 优先、gzip 兜底，但严格遵守 q 权重：`q=0` 表示禁止；
 *    无 Accept-Encoding 时按约定回退 identity（不做 RFC 的 `*` 隐含放行）。
 *  - 只压缩文本/代码类 MIME 且体积达到阈值；已压缩的二进制/媒体绝不二次压缩。
 *  - 静态资源按 (relPath, baseEtag, encoding) 缓存压缩结果，LRU 有界；
 *    注入 CSRF 壳的动态 index.html 只按需压缩、不进共享缓存。
 *  - ETag 按编码区分后缀（`W/"<size>-<stamp>-br"`），避免不同编码串缓存。
 *
 * 本模块不含任何进程启动副作用，纯函数与可注入 req/res 的接缝可直接在
 * Node(vitest) 与 Bun(bun test) 双引擎下测试。
 */
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';

export type ContentEncoding = 'br' | 'gzip';

/** 低于该字节数的响应不压缩：小响应压缩收益为负，还白付 CPU。 */
export const MIN_COMPRESS_BYTES = 1024;

/** API 压缩档位：低延迟优先（br quality 5 / gzip level 6），避免拖慢 RTT。 */
export const API_BROTLI_QUALITY = 5;
export const API_GZIP_LEVEL = 6;

/** 静态资源只在首次请求压缩一次并缓存，可用更高压缩率换更小传输体积。 */
export const STATIC_BROTLI_QUALITY = 9;
export const STATIC_GZIP_LEVEL = 9;

/**
 * 已压缩/本就二进制的扩展名黑名单。即使 MIME 表或代理响应头异常地把它们
 * 标成文本类型，也绝不压缩（压缩这些字节既无收益又可能损坏资源）。
 */
const COMPRESSED_BINARY_EXTENSIONS = new Set([
  // 图片
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.avif', '.bmp', '.tiff', '.tif',
  // 字体（woff2 已压缩；其余字体为二进制，压缩收益低）
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  // 编译产物 / 音视频
  '.wasm', '.mp4', '.webm', '.mov', '.mkv', '.avi', '.mp3', '.ogg', '.m4a', '.aac', '.flac',
  // 压缩包 / 文档
  '.zip', '.gz', '.br', '.7z', '.rar', '.pdf',
]);

export type AcceptEncodingHeader = string | string[] | undefined | null;

/**
 * 解析 Accept-Encoding 为 coding → q 值（缺省 q=1）。
 * 重复 coding 取最大 q；非法 q 按 0 处理前先收敛到 [0,1]。
 */
export function parseAcceptEncoding(header: AcceptEncodingHeader): Map<string, number> {
  const prefs = new Map<string, number>();
  if (!header) return prefs;
  const value = Array.isArray(header) ? header.join(',') : header;
  for (const rawPart of value.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const [rawCoding, ...params] = part.split(';');
    const coding = rawCoding.trim().toLowerCase();
    if (!coding) continue;
    let q = 1;
    for (const param of params) {
      const qParam = /^\s*q\s*=\s*(.*)$/i.exec(param);
      if (!qParam) continue;
      const rawQ = qParam[1]!.trim();
      // 允许 RFC 7231 的零位小数形式 q=0. / q=1.；非法 q 按 0 处理，合法数值收敛到 [0,1]。
      if (/^[0-9]+(?:\.[0-9]*)?$/.test(rawQ)) {
        const parsed = Number(rawQ);
        q = Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 0;
      } else {
        q = 0;
      }
    }
    prefs.set(coding, Math.max(prefs.get(coding) ?? 0, q));
  }
  return prefs;
}

/**
 * 选择响应编码：q 高者胜，同 q 时 br 优先（候选顺序即优先级）。
 * `q=0` 明确禁止；`*` 通配生效但优先级低于显式 coding。
 * 无 Accept-Encoding 头时返回 null（按本任务约定回退 identity）。
 */
export function selectContentEncoding(header: AcceptEncodingHeader): ContentEncoding | null {
  const prefs = parseAcceptEncoding(header);
  if (prefs.size === 0) return null;
  // br 排在 gzip 前：相等 q 时保留 br。
  const candidates: ReadonlyArray<{ encoding: ContentEncoding; names: readonly string[] }> = [
    { encoding: 'br', names: ['br'] },
    // x-gzip 是历史别名，个别客户端/网关仍会发。
    { encoding: 'gzip', names: ['gzip', 'x-gzip'] },
  ];
  let best: { encoding: ContentEncoding; q: number; explicit: boolean } | null = null;
  for (const candidate of candidates) {
    let q: number | undefined;
    for (const name of candidate.names) {
      const explicit = prefs.get(name);
      if (explicit !== undefined) q = Math.max(q ?? -1, explicit);
    }
    const isExplicit = q !== undefined;
    if (!isExplicit && prefs.has('*')) q = prefs.get('*');
    if (q === undefined || q <= 0) continue;
    if (!best || q > best.q || (q === best.q && isExplicit && !best.explicit)) {
      best = { encoding: candidate.encoding, q, explicit: isExplicit };
    }
  }
  return best?.encoding ?? null;
}

/** 即使以 text/ 开头也绝不压缩的类型：流式协议，压缩会破坏分帧/实时性。 */
const NON_COMPRESSIBLE_MIME = new Set(['text/event-stream']);

/** 判断 Content-Type 是否为可压缩的文本/代码类（忽略 charset 等参数）。 */
export function isCompressibleContentType(contentType: string | string[] | null | undefined): boolean {
  if (!contentType) return false;
  const raw = Array.isArray(contentType) ? contentType.join(',') : contentType;
  // 多个值理论上不该出现；取第一个主类型即可。
  const mime = raw.split(';', 1)[0]!.trim().toLowerCase();
  if (!mime) return false;
  if (NON_COMPRESSIBLE_MIME.has(mime)) return false;
  if (mime.startsWith('text/')) return true;
  if (mime === 'application/json' || mime.endsWith('+json')) return true;
  if (
    mime === 'application/javascript'
    || mime === 'text/javascript'
    || mime === 'application/ecmascript'
    || mime.endsWith('+javascript')
  ) {
    return true;
  }
  if (mime === 'application/xml' || mime === 'text/xml' || mime.endsWith('+xml')) return true;
  return false;
}

/** 按路径扩展名判断是否属于严禁压缩的已压缩二进制/媒体。 */
export function isCompressedBinaryPath(relPath: string): boolean {
  const slash = Math.max(relPath.lastIndexOf('/'), relPath.lastIndexOf('\\'));
  const base = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  const dot = base.lastIndexOf('.');
  if (dot < 0) return false;
  return COMPRESSED_BINARY_EXTENSIONS.has(base.slice(dot).toLowerCase());
}

export type CompressionProfile = 'api' | 'static';

/** 同步压缩；Node 与 Bun 的 node:zlib 均提供 brotli/gzip。 */
export function compressBytes(
  input: Buffer | string,
  encoding: ContentEncoding,
  profile: CompressionProfile = 'api',
): Buffer {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (encoding === 'br') {
    const quality = profile === 'static' ? STATIC_BROTLI_QUALITY : API_BROTLI_QUALITY;
    return brotliCompressSync(buffer, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality },
    });
  }
  const level = profile === 'static' ? STATIC_GZIP_LEVEL : API_GZIP_LEVEL;
  return gzipSync(buffer, { level });
}

/**
 * 有界 LRU 压缩结果缓存。key 由 (relPath, baseEtag, encoding) 构成：
 * baseEtag 已含 size+mtime/stamp，文件一变 key 即变；LRU 保证旧版本条目被淘汰。
 */
export class CompressedAssetCache {
  private readonly entries = new Map<string, Buffer>();

  constructor(private readonly maxEntries = 400) {}

  private static key(relPath: string, etag: string, encoding: ContentEncoding): string {
    return `${encoding}\u0000${etag}\u0000${relPath}`;
  }

  get(relPath: string, etag: string, encoding: ContentEncoding): Buffer | undefined {
    const key = CompressedAssetCache.key(relPath, etag, encoding);
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    // 命中即移到最新端，实现 LRU。
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(relPath: string, etag: string, encoding: ContentEncoding, value: Buffer): void {
    const key = CompressedAssetCache.key(relPath, etag, encoding);
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** 进程级默认静态缓存：dashboard-web 是有限静态表，400 条（含两编码）足够。 */
const sharedAssetCache = new CompressedAssetCache();

export function sharedCompressedAssetCache(): CompressedAssetCache {
  return sharedAssetCache;
}

/**
 * 在基础弱 ETag（形如 `W/"<size>-<stamp>"`）上追加编码后缀，
 * 得到 `W/"<size>-<stamp>-br"` / `-gzip`；无后缀的 identity ETag 保持原样。
 */
export function encodingEtag(baseEtag: string, encoding: ContentEncoding): string {
  if (baseEtag.endsWith('"')) return `${baseEtag.slice(0, -1)}-${encoding}"`;
  return `${baseEtag}-${encoding}`;
}

/**
 * 判断 If-None-Match 是否命中给定 ETag。支持逗号列表与 `*`；
 * 按 RFC 7232 对 If-None-Match 使用弱比较（忽略 W/ 前缀）。
 */
export function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const rawHeader = Array.isArray(header) ? header.join(',') : header;
  if (rawHeader.length === 0) return false;
  const wanted = etag.replace(/^W\//, '');
  for (const rawTag of rawHeader.split(',')) {
    const tag = rawTag.trim();
    if (!tag) continue;
    if (tag === '*') return true;
    if (tag.replace(/^W\//, '') === wanted) return true;
  }
  return false;
}

/**
 * 合并 Vary 头并确保包含 Accept-Encoding，去重且保留既有值（如 Origin）。
 * 已有 `Vary: *` 时直接返回 `*`。
 */
export function mergeVary(existing: string | string[] | undefined | null): string {
  const raw = Array.isArray(existing) ? existing.join(',') : (existing ?? '');
  const preserved: string[] = [];
  for (const rawPart of raw.split(',')) {
    const value = rawPart.trim();
    if (!value) continue;
    if (value === '*') return '*';
    if (value.toLowerCase() === 'accept-encoding') continue;
    preserved.push(value);
  }
  preserved.push('Accept-Encoding');
  return preserved.join(', ');
}

export interface CompressedPayload {
  body: Buffer;
  encoding: ContentEncoding;
}

interface CompressPayloadOptions {
  minBytes?: number;
  profile?: CompressionProfile;
}

/**
 * 对一块完整缓冲响应体做协商压缩的纯决策。任何不满足条件的情况都返回 null：
 * 无请求/无 AE、HEAD、Range、体积不足、无可用编码、压缩后反而变大。
 */
export function compressBufferedPayload(
  request: Pick<IncomingMessage, 'headers' | 'method'> | undefined,
  body: Buffer | string,
  options: CompressPayloadOptions = {},
): CompressedPayload | null {
  if (!request) return null;
  if (request.method === 'HEAD') return null;
  if (request.headers.range) return null;
  const minBytes = options.minBytes ?? MIN_COMPRESS_BYTES;
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  if (buffer.length < minBytes) return null;
  const encoding = selectContentEncoding(request.headers['accept-encoding']);
  if (!encoding) return null;
  const compressed = compressBytes(buffer, encoding, options.profile ?? 'api');
  // 压缩后变大就不发编码变体，避免无谓传输。
  if (compressed.length >= buffer.length) return null;
  return { body: compressed, encoding };
}

/**
 * 静态资源完整响应状态机：304 / HEAD / GET，编码 ETag 隔离、缓存复用、
 * Range 回退 identity。dashboard.ts 的 serveStatic 只负责解析文件与 stat，
 * 响应语义全部收口到这里，便于用真实 node:http 双引擎测试。
 */
export interface StaticAssetResponseInput {
  req: IncomingMessage;
  res: ServerResponse;
  /** 请求相对路径（缓存 key 组件，如 chunks/app-abc.js）。 */
  relPath: string;
  /** 不含编码后缀的基础弱 ETag。 */
  baseEtag: string;
  contentType: string;
  cacheControl: string;
  /** stat 得到的原始字节数（用于阈值与 304 候选 ETag 规划）。 */
  size: number;
  /** 仅在确定要发 200 时调用；动态 index 在此完成 CSRF/dev-reload 注入。 */
  loadRaw: () => Buffer;
  /** 动态注入的 index.html：每次现生成，不写共享缓存、不做 304。 */
  dynamic?: boolean;
  cache?: CompressedAssetCache;
}

export function sendStaticAsset(input: StaticAssetResponseInput): void {
  const { req, res } = input;
  // 静态资源有自己的 ETag/编码后缀/缓存语义，中央缓冲拦截器不得再插手。
  markCompressionHandled(res);
  const cache = input.cache ?? sharedAssetCache;
  // Range 请求一律回退未压缩完整响应（当前静态服务本就不实现分段，
  // 这里的职责是保证压缩层不破坏 Range 语义）。
  const rangeRequested = Boolean(req.headers.range);
  const typeCompressible = isCompressibleContentType(input.contentType)
    && !isCompressedBinaryPath(input.relPath);
  const negotiated: ContentEncoding | null = typeCompressible && !rangeRequested
    ? selectContentEncoding(req.headers['accept-encoding'])
    : null;
  const vary = typeCompressible ? mergeVary(res.getHeader('vary') as string | undefined) : undefined;

  // 先确定真正会发送的表示：只有压缩后确实更小，才采用编码变体与带后缀 ETag。
  // 这必须在 304 判定之前完成——否则压缩不缩小时会出现「GET 200 回 identity +
  // 基础 ETag，而 If-None-Match 命中的 304 却宣告 br + 后缀 ETag/Content-Encoding」
  // 的同一资源两种表示不一致。
  const raw = input.loadRaw();
  let payload: Buffer = raw;
  let usedEncoding: ContentEncoding | null = null;
  let responseEtag = input.baseEtag;

  if (negotiated && raw.length >= MIN_COMPRESS_BYTES) {
    let compressed: Buffer | undefined;
    if (!input.dynamic) compressed = cache.get(input.relPath, input.baseEtag, negotiated);
    if (!compressed) {
      compressed = compressBytes(raw, negotiated, 'static');
      if (!input.dynamic) cache.set(input.relPath, input.baseEtag, negotiated, compressed);
    }
    if (compressed.length < raw.length) {
      payload = compressed;
      usedEncoding = negotiated;
      responseEtag = encodingEtag(input.baseEtag, negotiated);
    }
  }

  // 动态壳不做条件缓存：ETag 只反映磁盘文件，而票据每次请求不同。
  if (!input.dynamic && ifNoneMatchMatches(req.headers['if-none-match'], responseEtag)) {
    // RFC 7232：304 必须带回与对应 200 一致的 Cache-Control / Vary / ETag /
    // Content-Encoding / Content-Length，也保留 Content-Type（原 serveStatic 行为）。
    const headers: Record<string, string> = {
      'content-type': input.contentType,
      'cache-control': input.cacheControl,
      etag: responseEtag,
      'content-length': String(payload.length),
    };
    if (vary) headers.vary = vary;
    if (usedEncoding) headers['content-encoding'] = usedEncoding;
    res.writeHead(304, headers);
    res.end();
    return;
  }

  const headers: Record<string, string> = {
    'content-type': input.contentType,
    'cache-control': input.cacheControl,
    etag: responseEtag,
    'content-length': String(payload.length),
  };
  if (vary) headers.vary = vary;
  if (usedEncoding) headers['content-encoding'] = usedEncoding;
  res.writeHead(200, headers);
  // HEAD 与 GET 头完全一致，只是不发 body。
  if (req.method === 'HEAD') res.end();
  else res.end(payload);
}

/**
 * 标记某个响应已由专门的内容协商路径处理（静态资源 / xterm vendor），
 * 中央缓冲压缩拦截器不再插手，避免给它们的 ETag 语义制造不一致变体。
 */
const compressionHandledResponses = new WeakSet<ServerResponse>();

export function markCompressionHandled(res: ServerResponse): void {
  compressionHandledResponses.add(res);
}

const installedInterceptors = new WeakSet<ServerResponse>();

interface PendingHead {
  statusCode: number;
  statusMessage?: string;
  headers: Record<string, unknown>;
}

function headHeader(
  pending: PendingHead | null,
  res: ServerResponse,
  name: string,
): string | string[] | undefined {
  const lower = name.toLowerCase();
  if (pending) {
    for (const [key, value] of Object.entries(pending.headers)) {
      if (key.toLowerCase() === lower) return value as string | string[];
    }
  }
  return res.getHeader(name) as string | string[] | undefined;
}

/**
 * 在 Dashboard 请求入口安装的「完整缓冲响应」压缩兜底。
 *
 * 关键时序：Node/Bun 在 `res.writeHead()` 调用时就把 headersSent 置位，之后
 * 再 `setHeader` 会抛 ERR_HTTP_HEADERS_SENT。而压缩决策必须等到 `end(body)`
 * 才拿得到完整 body。因此这里**延迟 writeHead**：先记下状态码/头，等 end 时
 * 算出压缩结果，再把 Content-Encoding/Content-Length/Vary 合并进真正发出的头。
 *
 * 只压缩同时满足以下条件的响应，因此天然绕过所有不能安全压缩的形状：
 *  - writeHead 之后没有任何 res.write（SSE、pipe 代理、分块流）；
 *  - 状态为 2xx、方法非 HEAD、无 Range；
 *  - 未设置 Content-Encoding / Transfer-Encoding；
 *  - Content-Type 是可压缩文本/代码类、body 是完整 Buffer/string 且 ≥ 阈值；
 *  - 未被 markCompressionHandled 标记（静态资源/xterm 有自己的 ETag/缓存逻辑）。
 *
 * 注意：完整缓冲的代理 JSON 中继（如 /api/sessions/:id/history 先 await
 * upstream.text() 再 end）属于完整 JSON 响应，会被压缩；真正的流式透传
 * （upstream.pipe(res)、SSE res.write）因 write 先刷头而直接绕过。
 */
export function installBufferedCompression(req: IncomingMessage, res: ServerResponse): void {
  if (installedInterceptors.has(res)) return;
  installedInterceptors.add(res);

  const originalWriteHead = res.writeHead.bind(res);
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  const originalFlushHeaders = res.flushHeaders?.bind(res);

  let pendingHead: PendingHead | null = null;
  let headFlushed = false;
  let streamingStarted = false;
  // 显式 flushHeaders 已把原始头提交给运行时：此后无法再改写 Content-Encoding/
  // Content-Length，end 只能按 identity 发原 body（否则会出现头是 identity、体是压缩字节）。
  let headersCommitted = false;

  /** 把延迟的 writeHead 真正发出；extra 以小写键合并并覆盖同名头。 */
  const flushHead = (extra?: Record<string, string>): void => {
    if (headFlushed) return;
    headFlushed = true;
    if (pendingHead) {
      const merged: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(pendingHead.headers)) {
        if (value !== undefined && value !== null) merged[key.toLowerCase()] = value as string | string[];
      }
      for (const [key, value] of Object.entries(extra ?? {})) merged[key.toLowerCase()] = value;
      if (pendingHead.statusMessage !== undefined) {
        originalWriteHead(pendingHead.statusCode, pendingHead.statusMessage, merged);
      } else {
        originalWriteHead(pendingHead.statusCode, merged);
      }
      pendingHead = null;
    } else if (extra) {
      for (const [key, value] of Object.entries(extra)) res.setHeader(key, value);
    }
  };

  res.writeHead = ((...args: unknown[]) => {
    // 已由专门协商路径处理的响应保持原生时序，零介入。
    if (compressionHandledResponses.has(res) || headFlushed) {
      return (originalWriteHead as (...a: unknown[]) => ServerResponse)(...args);
    }
    const statusCode = typeof args[0] === 'number' ? args[0] : res.statusCode;
    let statusMessage: string | undefined;
    let headers: unknown;
    if (typeof args[1] === 'string') {
      statusMessage = args[1];
      headers = args[2];
    } else if (args[1] && typeof args[1] === 'object') {
      headers = args[1];
    }
    // 原生 raw-array 头重载（扁平交替数组或 [k,v] 对）无法安全并入延迟合并：
    // 逐字立即发出并视为头已提交，后续 end 只走 identity，避免 Object.entries
    // 把数组改写成数字头名、丢掉真实头。
    if (Array.isArray(headers)) {
      headFlushed = true;
      headersCommitted = true;
      return (originalWriteHead as (...a: unknown[]) => ServerResponse)(...args);
    }
    pendingHead = { statusCode, statusMessage, headers: (headers as Record<string, unknown> | undefined) ?? {} };
    return res;
  }) as typeof res.writeHead;

  if (originalFlushHeaders) {
    res.flushHeaders = (() => {
      if (!compressionHandledResponses.has(res)) {
        headersCommitted = true;
        flushHead();
      }
      return originalFlushHeaders();
    }) as typeof res.flushHeaders;
  }

  res.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (compressionHandledResponses.has(res)) {
      return (originalWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    }
    // 流式：先把延迟的头原样发出，之后不再做任何压缩改写。
    if (!headFlushed) flushHead();
    streamingStarted = true;
    return (originalWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof res.write;

  res.end = ((chunk?: unknown, encodingOrCallback?: unknown, maybeCallback?: unknown) => {
    if (compressionHandledResponses.has(res)) {
      return (originalEnd as (...a: unknown[]) => unknown)(chunk, encodingOrCallback, maybeCallback);
    }
    try {
      // end(chunk, encoding) 的 encoding 仅在第二参为字符串时存在；回调形式不传编码。
      const stringEncoding = typeof encodingOrCallback === 'string'
        ? encodingOrCallback as BufferEncoding
        : undefined;
      const evaluation = evaluateEndChunk(
        req, res, chunk, streamingStarted || headersCommitted, pendingHead, stringEncoding,
      );
      if (evaluation?.compressed) {
        const { compressed, vary } = evaluation;
        flushHead({
          'Content-Encoding': compressed.encoding,
          'Content-Length': String(compressed.body.length),
          ...(vary ? { Vary: vary } : {}),
        });
        const callback = typeof encodingOrCallback === 'function'
          ? encodingOrCallback
          : (typeof maybeCallback === 'function' ? maybeCallback : undefined);
        if (callback) return originalEnd(compressed.body, callback as () => void);
        return originalEnd(compressed.body);
      }
      // 达可压缩类型/体积但本次不编码（无 AE、q=0、压缩变大）：仍补齐 Vary。
      if (evaluation?.vary) flushHead({ Vary: evaluation.vary });
      else flushHead();
    } catch {
      // 压缩层永远不能把正常响应搞挂：任何意外都回退原始 end 流程。
      try { flushHead(); } catch { /* 头可能已发出 */ }
    }
    return (originalEnd as (...a: unknown[]) => unknown)(chunk, encodingOrCallback, maybeCallback);
  }) as typeof res.end;
}

interface EndEvaluation {
  compressed: CompressedPayload | null;
  vary: string | null;
}

function evaluateEndChunk(
  req: IncomingMessage,
  res: ServerResponse,
  chunk: unknown,
  streamingStarted: boolean,
  pendingHead: PendingHead | null,
  stringEncoding?: BufferEncoding,
): EndEvaluation | null {
  // 已开始写体或显式 flushHeaders：头已提交，不能再改编码/长度，只能 identity。
  if (streamingStarted || res.headersSent) return null;
  if (req.method === 'HEAD') return null;
  const statusCode = pendingHead?.statusCode ?? res.statusCode;
  if (statusCode < 200 || statusCode >= 300) return null;
  if (headHeader(pendingHead, res, 'content-encoding')) return null;
  if (headHeader(pendingHead, res, 'transfer-encoding')) return null;
  if (req.headers.range) return null;
  if (chunk === null || chunk === undefined) return null;

  const contentType = headHeader(pendingHead, res, 'content-type');
  if (!isCompressibleContentType(contentType)) return null;

  // 字符串 chunk 必须按 res.end(chunk, encoding) 指定的编码落字节，
  // 否则非 UTF-8（如 latin1）内容会被错误地按 UTF-8 重新编码后压缩。
  const body = typeof chunk === 'string'
    ? Buffer.from(chunk, stringEncoding)
    : Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk)
        : null;
  if (!body || body.length < MIN_COMPRESS_BYTES) return null;

  // 类型/体积已达标：无论最终是否压缩都声明 Vary，保证未压缩 fallback 与
  // 压缩变体的缓存选择正确（merge 已有 Vary，不覆盖 Origin 等值）。
  const vary = mergeVary(headHeader(pendingHead, res, 'vary'));
  const compressed = compressBufferedPayload(req, body, { profile: 'api' });
  return { compressed, vary };
}
