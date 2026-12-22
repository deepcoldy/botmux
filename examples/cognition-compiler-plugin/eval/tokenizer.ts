/**
 * Lightweight Chinese + English mixed tokenizer, BM25 ranker, token estimator,
 * and boundary-aware term matcher with zero external dependencies.
 *
 * Preserves operational identifiers such as `HTTP 504`, `cfg-419`, `order-api`,
 * `POST /v1/orders`, `max_connections`, and `ERR_CONNECTION_REFUSED` alongside
 * stemmed English sub-tokens and filtered CJK 2-grams.
 */

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;
const CJK_CHAR_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const HAS_CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

/**
 * Unambiguous Chinese particles/pronouns safe to split on before building
 * 2-grams. Deliberately excludes characters that participate in technical
 * compounds (e.g. 在线, 过载, 主从, 队列, 内存, 上游, 下游, 发布, 缓存, 不可用).
 */
const CJK_SPLIT_CHARS_RE = /[的了呢吗吧啊哦嗯啦呀哇嘛呗咱您们被把这那哪很颇亦哉乎]/g;

const CJK_SINGLE_STOPWORDS = new Set([
  '我', '你', '他', '她', '它', '是', '在', '有', '和', '与', '及', '或',
  '也', '都', '就', '而', '着', '过', '给', '到', '说', '要', '去', '会',
  '对', '为', '以', '之', '其', '于', '且', '若', '并', '但', '请', '让',
  '从', '向', '用', '可', '个', '些', '中', '上', '下', '来', '得', '地',
]);

const CJK_BIGRAM_STOPWORDS = new Set([
  '我们', '你们', '他们', '她们', '它们', '自己', '一个', '一些', '一种',
  '这个', '那个', '这些', '那些', '没有', '已经', '可以', '需要', '进行',
  '以及', '因为', '所以', '如果', '但是', '然后', '通过', '目前', '当前',
  '可能', '应该', '为了', '或者', '不是', '还是', '什么', '怎么', '如何',
  '为什', '其中', '关于', '由于', '同时', '此外', '并且', '而且', '虽然',
  '不过', '之后', '之前', '时候', '情况', '一下', '这里', '那里', '这样',
  '那样', '非常', '比较', '基本', '主要', '相关', '部分', '所有', '其他',
  '其它', '使用', '出现', '存在', '发生', '导致', '造成', '引起', '显示',
  '发现', '查看', '确认', '排查', '需要', '仍然', '继续', '直接', '默认',
  '是否', '无法', '不能', '不会', '正在', '已经', '刚才', '今天', '昨天',
  '请问', '谢谢', '麻烦', '帮忙', '好的', '收到', '知道', '觉得', '认为',
  '以为', '表示', '说明', '提示', '内容', '信息', '地方', '方面', '方式',
  '时间', '原因', '问题',
]);

const EN_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'while',
  'for', 'to', 'of', 'in', 'on', 'at', 'by', 'from', 'with', 'without', 'as',
  'into', 'onto', 'upon', 'about', 'after', 'before', 'between', 'during',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had',
  'do', 'does', 'did', 'will', 'would', 'shall', 'should', 'can', 'could',
  'may', 'might', 'must', 'this', 'that', 'these', 'those', 'it', 'its', 'they',
  'them', 'their', 'we', 'us', 'our', 'you', 'your', 'i', 'me', 'my', 'he',
  'him', 'his', 'she', 'her', 'not', 'no', 'nor', 'so', 'too', 'very', 'just',
  'only', 'also', 'still', 'even', 'now', 'here', 'there', 'where', 'what',
  'which', 'who', 'whom', 'why', 'how', 'all', 'any', 'both', 'each', 'few',
  'more', 'most', 'other', 'some', 'such', 'than', 'up', 'down', 'out', 'off',
  'over', 'under', 'again', 'further', 'once', 'same', 'own', 'via', 'per',
  'etc', 'true', 'false', 'null', 'undefined', 'please', 'thanks',
]);

const PROTECTED_EN_WORDS = new Set([
  'redis', 'https', 'http', 'postgres', 'postgresql', 'kubernetes', 'status',
  'process', 'ingress', 'egress', 'access', 'class', 'address', 'success',
  'express', 'progress', 'bypass', 'less', 'loss', 'miss', 'pass', 'alias',
  'bias', 'bus', 'dns', 'tls', 'ssl', 'oss', 'ecs', 'rds', 'aws', 'gcp', 'css',
  'rss', 'ops', 'devops', 'series', 'analysis', 'analytics', 'basis', 'crisis',
  'os', 'ios', 'macos', 'linux', 'windows', 'fs', 'js', 'ts', 'mjs', 'cjs',
  'ws', 'wss', 'grpc', 'cors', 'csrf', 'xss', 'ddos', 'dos', 'qos', 'sla',
  'slo', 'sli', 'prometheus', 'nginx', 'envoy', 'istio', 'consul', 'jenkins',
  'travis', 'nexus', 'atlas', 'focus', 'canvas', 'corpus', 'params', 'args',
  'kwargs', 'props', 'stats', 'logs', 'metrics',
]);

const IRREGULAR_EN_STEMS: Record<string, string> = {
  logs: 'log',
  metrics: 'metric',
  retries: 'retry',
  retried: 'retry',
  retrying: 'retry',
  entries: 'entry',
  queries: 'query',
  queried: 'query',
  querying: 'query',
  proxies: 'proxy',
  policies: 'policy',
  dependencies: 'dependency',
  services: 'service',
  latencies: 'latency',
  recoveries: 'recovery',
  anomalies: 'anomaly',
  applied: 'apply',
  applying: 'apply',
  applies: 'apply',
  verified: 'verify',
  verifying: 'verify',
  verifies: 'verify',
  denied: 'deny',
  denying: 'deny',
  denies: 'deny',
  copied: 'copy',
  copying: 'copy',
  modified: 'modify',
  modifying: 'modify',
  notified: 'notify',
  notifying: 'notify',
  running: 'run',
  stopped: 'stop',
  stopping: 'stop',
  dropped: 'drop',
  dropping: 'drop',
  skipped: 'skip',
  skipping: 'skip',
  pinned: 'pin',
  pinning: 'pin',
  logged: 'log',
  logging: 'log',
  tagged: 'tag',
  tagging: 'tag',
  tripped: 'trip',
  tripping: 'trip',
  wrapped: 'wrap',
  wrapping: 'wrap',
  mapped: 'map',
  mapping: 'map',
  cached: 'cache',
  caching: 'cache',
  caches: 'cache',
  updated: 'update',
  updating: 'update',
  updates: 'update',
  created: 'create',
  creating: 'create',
  creates: 'create',
  deleted: 'delete',
  deleting: 'delete',
  deletes: 'delete',
  routed: 'route',
  routing: 'route',
  routes: 'route',
  scaled: 'scale',
  scaling: 'scale',
  scales: 'scale',
  closed: 'close',
  closing: 'close',
  closes: 'close',
  timed: 'time',
  timing: 'time',
  times: 'time',
  disabled: 'disable',
  disabling: 'disable',
  disables: 'disable',
  enabled: 'enable',
  enabling: 'enable',
  enables: 'enable',
  expired: 'expire',
  expiring: 'expire',
  expires: 'expire',
  refused: 'refuse',
  refusing: 'refuse',
  refuses: 'refuse',
  resolved: 'resolve',
  resolving: 'resolve',
  resolves: 'resolve',
  throttled: 'throttle',
  throttling: 'throttle',
  throttles: 'throttle',
  configured: 'configure',
  configuring: 'configure',
  configures: 'configure',
  migrated: 'migrate',
  migrating: 'migrate',
  migrates: 'migrate',
  rotated: 'rotate',
  rotating: 'rotate',
  rotates: 'rotate',
  degraded: 'degrade',
  degrading: 'degrade',
  degrades: 'degrade',
  upgraded: 'upgrade',
  upgrading: 'upgrade',
  upgrades: 'upgrade',
  downgraded: 'downgrade',
  downgrading: 'downgrade',
  downgrades: 'downgrade',
  changed: 'change',
  changing: 'change',
  changes: 'change',
  queued: 'queue',
  queuing: 'queue',
  queueing: 'queue',
  queues: 'queue',
  parsed: 'parse',
  parsing: 'parse',
  parses: 'parse',
  merged: 'merge',
  merging: 'merge',
  merges: 'merge',
  issued: 'issue',
  issuing: 'issue',
  issues: 'issue',
  spiked: 'spike',
  spiking: 'spike',
  spikes: 'spike',
  written: 'write',
  wrote: 'write',
  writing: 'write',
  broken: 'break',
  broke: 'break',
  breaking: 'break',
  sent: 'send',
  sending: 'send',
  built: 'build',
  building: 'build',
  found: 'find',
  finding: 'find',
  hung: 'hang',
  hanging: 'hang',
};

const HTTP_ROUTE_RE = /\b(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)[ \t]+(\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]{1,128})/gi;
const HTTP_STATUS_RE = /\bHTTP(?:\/[12](?:\.[01])?)?[ \t:-]+([1-5][0-9]{2}|[45]xx)\b/gi;
const API_PATH_RE = /(?<![A-Za-z0-9_.:/])\/[A-Za-z][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._:-]+)+/g;
const COMPOUND_IDENT_RE = /(?<![A-Za-z0-9_])[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)+(?![A-Za-z0-9_])/g;
const ASCII_WORD_RE = /[A-Za-z][A-Za-z0-9]*|[0-9]{2,6}/g;
const DATE_OR_ISO_RE = /^\d{4}-\d{2}-\d{2}(?:t\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?z?)?$/i;
const VERSION_OR_IP_SEGMENT_RE = /^\d+(?:\.\d+){1,3}$/;
const PLACEHOLDER_TOKENS = new Set([
  'redacted',
  'redacted_id',
  'redacted_user_id',
  'redacted_app_id',
  'redacted_chat_id',
  'redacted_union_id',
  'redacted_private_key',
  'host_path',
  'workspace',
]);

function trimTrailingPunctuation(raw: string): string {
  return raw.replace(/[.,;:!?)\]}'"`]+$/g, '');
}

/**
 * Conservative English stemmer tailored for operational & engineering text.
 * Avoids mangling short words, acronyms, or protected infrastructure nouns.
 */
export function stemEnglish(raw: string): string {
  const word = raw.toLowerCase();
  if (word.length <= 2) return word;
  const irregular = IRREGULAR_EN_STEMS[word];
  if (irregular !== undefined) return irregular;
  if (PROTECTED_EN_WORDS.has(word)) return word;
  if (/^[0-9]+$/.test(word) || /[-_./]/.test(word)) return word;

  if (word.length > 5 && word.endsWith('ing')) {
    const base = word.slice(0, -3);
    if (base.length >= 3) return base;
  }
  if (word.length > 5 && word.endsWith('ied')) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.length > 4 && word.endsWith('ed')) {
    const base = word.slice(0, -2);
    if (base.length >= 3 && !base.endsWith('e')) return base;
  }
  if (word.length > 5 && word.endsWith('ies')) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.length > 5 && /(?:ches|shes|xes|zes|ses)$/.test(word)) {
    const base = word.slice(0, -2);
    if (base.length >= 3) return base;
  }
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) {
    return word.slice(0, -1);
  }
  return word;
}

function splitCamelCase(token: string): string[] {
  return token
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/\s+/)
    .filter(Boolean);
}

export interface TokenizeOptions {
  /** Whether to filter English and Chinese stopwords (default: true). */
  removeStopwords?: boolean;
  /** Whether to apply conservative English stemming (default: true). */
  stem?: boolean;
  /** Whether to strip synthetic redaction placeholders like `<redacted>` (default: true). */
  stripPlaceholders?: boolean;
}

function isPlaceholderToken(lower: string): boolean {
  return PLACEHOLDER_TOKENS.has(lower);
}

function pushAsciiSubtokens(
  raw: string,
  out: string[],
  removeStopwords: boolean,
  stem: boolean,
  stripPlaceholders: boolean,
  skipExact?: string,
): void {
  const lowerWhole = raw.toLowerCase();
  if (stripPlaceholders && isPlaceholderToken(lowerWhole)) return;

  const camelParts = splitCamelCase(raw);
  if (camelParts.length > 1) {
    if (lowerWhole !== skipExact && (!removeStopwords || !EN_STOPWORDS.has(lowerWhole))) {
      out.push(lowerWhole);
    }
    for (const part of camelParts) {
      const pLower = part.toLowerCase();
      if (pLower.length < 2) continue;
      if (stripPlaceholders && isPlaceholderToken(pLower)) continue;
      if (removeStopwords && EN_STOPWORDS.has(pLower)) continue;
      const normalized = stem ? stemEnglish(pLower) : pLower;
      if (normalized.length >= 2 && normalized !== skipExact && (!removeStopwords || !EN_STOPWORDS.has(normalized))) {
        out.push(normalized);
      }
    }
    return;
  }

  if (lowerWhole.length < 2) return;
  if (removeStopwords && EN_STOPWORDS.has(lowerWhole)) return;
  const normalized = stem ? stemEnglish(lowerWhole) : lowerWhole;
  if (normalized.length < 2) return;
  if (removeStopwords && EN_STOPWORDS.has(normalized)) return;
  if (normalized !== skipExact) out.push(normalized);
}

/**
 * Tokenize mixed Chinese/English text into lowercase normalized tokens
 * preserving duplicates (required for BM25 term frequency).
 */
export function tokenize(text: string, opts: TokenizeOptions = {}): string[] {
  if (!text) return [];
  const removeStopwords = opts.removeStopwords ?? true;
  const stem = opts.stem ?? true;
  const stripPlaceholders = opts.stripPlaceholders ?? true;

  const cleaned = stripPlaceholders
    ? text.replace(/<(?:redacted(?:_[a-z_]+)?|host_path|workspace)>/gi, ' ')
    : text;

  const tokens: string[] = [];

  // 1. Preserve HTTP method + route phrases (e.g. `POST /v1/orders`).
  let m: RegExpExecArray | null;
  const routeRe = new RegExp(HTTP_ROUTE_RE.source, HTTP_ROUTE_RE.flags);
  while ((m = routeRe.exec(cleaned)) !== null) {
    const method = m[1]!.toLowerCase();
    const path = trimTrailingPunctuation(m[2]!).toLowerCase();
    if (path.length >= 2) {
      tokens.push(`${method} ${path}`);
    }
  }

  // 2. Preserve HTTP status phrases (e.g. `HTTP 504`, `HTTP/1.1 502`).
  const statusRe = new RegExp(HTTP_STATUS_RE.source, HTTP_STATUS_RE.flags);
  while ((m = statusRe.exec(cleaned)) !== null) {
    const code = m[1]!.toLowerCase();
    tokens.push(`http ${code}`);
  }

  // 3. Preserve multi-segment API paths (e.g. `/v1/orders`).
  const pathRe = new RegExp(API_PATH_RE.source, API_PATH_RE.flags);
  while ((m = pathRe.exec(cleaned)) !== null) {
    const path = trimTrailingPunctuation(m[0]!).toLowerCase();
    if (path.length >= 3) {
      tokens.push(path);
    }
  }

  // 4. Preserve compound identifiers (`order-api`, `cfg-419`, `max_connections`, `pool.max_idle`).
  const compoundSpans: Array<[number, number]> = [];
  const compoundRe = new RegExp(COMPOUND_IDENT_RE.source, COMPOUND_IDENT_RE.flags);
  while ((m = compoundRe.exec(cleaned)) !== null) {
    const raw = trimTrailingPunctuation(m[0]!);
    if (!raw || !/[-_.]/.test(raw)) continue;
    const lower = raw.toLowerCase();
    if (stripPlaceholders && isPlaceholderToken(lower)) {
      compoundSpans.push([m.index, m.index + raw.length]);
      continue;
    }
    compoundSpans.push([m.index, m.index + raw.length]);
    tokens.push(lower);
    if (!DATE_OR_ISO_RE.test(lower) && !VERSION_OR_IP_SEGMENT_RE.test(lower)) {
      if (raw.includes('.')) {
        for (const dotSeg of raw.split('.')) {
          const dotLower = dotSeg.toLowerCase();
          if (dotSeg.length >= 2 && /[-_]/.test(dotSeg) && dotLower !== lower) {
            if (!stripPlaceholders || !isPlaceholderToken(dotLower)) {
              tokens.push(dotLower);
            }
          }
        }
      }
      for (const seg of raw.split(/[-_.]+/)) {
        if (!seg) continue;
        pushAsciiSubtokens(seg, tokens, removeStopwords, stem, stripPlaceholders, lower);
      }
    }
  }

  // 5. Standalone ASCII words and numeric tokens outside compound spans.
  const wordRe = new RegExp(ASCII_WORD_RE.source, ASCII_WORD_RE.flags);
  let spanIdx = 0;
  while ((m = wordRe.exec(cleaned)) !== null) {
    const start = m.index;
    const end = start + m[0]!.length;
    while (spanIdx < compoundSpans.length && compoundSpans[spanIdx]![1] <= start) {
      spanIdx++;
    }
    if (
      spanIdx < compoundSpans.length &&
      start >= compoundSpans[spanIdx]![0] &&
      end <= compoundSpans[spanIdx]![1]
    ) {
      continue;
    }
    pushAsciiSubtokens(m[0]!, tokens, removeStopwords, stem, stripPlaceholders);
  }

  // 6. Chinese runs -> particle split -> 2-grams with stopword filtering.
  const cjkRe = new RegExp(CJK_RUN_RE.source, CJK_RUN_RE.flags);
  while ((m = cjkRe.exec(cleaned)) !== null) {
    const rawRun = m[0]!;
    const segments = removeStopwords ? rawRun.split(CJK_SPLIT_CHARS_RE) : [rawRun];
    for (const seg of segments) {
      if (!seg) continue;
      if (seg.length === 1) {
        if (!removeStopwords || !CJK_SINGLE_STOPWORDS.has(seg)) {
          tokens.push(seg);
        }
        continue;
      }
      for (let i = 0; i < seg.length - 1; i++) {
        const bg = seg.slice(i, i + 2);
        if (removeStopwords && CJK_BIGRAM_STOPWORDS.has(bg)) continue;
        tokens.push(bg);
      }
    }
  }

  return tokens;
}

export function uniqueTokens(text: string, opts?: TokenizeOptions): Set<string> {
  return new Set(tokenize(text, opts));
}

/**
 * Extract canonical operational identifiers (routes, HTTP statuses, service
 * names, config IDs, snake_case/dotted keys, uppercase error symbols) in order
 * of first appearance, deduplicated case-insensitively.
 */
export function extractOpsIdentifiers(text: string): string[] {
  if (!text) return [];
  const cleaned = text.replace(/<(?:redacted(?:_[a-z_]+)?|host_path|workspace)>/gi, ' ');
  const seen = new Set<string>();
  const results: string[] = [];

  const add = (candidate: string): void => {
    const trimmed = trimTrailingPunctuation(candidate.trim().replace(/\s+/g, ' '));
    if (trimmed.length < 2) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    if (isPlaceholderToken(key) || DATE_OR_ISO_RE.test(key)) return;
    seen.add(key);
    results.push(trimmed);
  };

  let m: RegExpExecArray | null;
  const routeRe = new RegExp(HTTP_ROUTE_RE.source, HTTP_ROUTE_RE.flags);
  while ((m = routeRe.exec(cleaned)) !== null) {
    const path = trimTrailingPunctuation(m[2]!);
    if (path.length >= 2) {
      add(`${m[1]!.toUpperCase()} ${path}`);
    }
  }

  const statusRe = new RegExp(HTTP_STATUS_RE.source, HTTP_STATUS_RE.flags);
  while ((m = statusRe.exec(cleaned)) !== null) {
    add(`HTTP ${m[1]!.toLowerCase()}`);
  }

  const pathRe = new RegExp(API_PATH_RE.source, API_PATH_RE.flags);
  while ((m = pathRe.exec(cleaned)) !== null) {
    add(m[0]!);
  }

  const compoundRe = new RegExp(COMPOUND_IDENT_RE.source, COMPOUND_IDENT_RE.flags);
  while ((m = compoundRe.exec(cleaned)) !== null) {
    const raw = trimTrailingPunctuation(m[0]!);
    if (!raw || !/[-_.]/.test(raw)) continue;
    // Skip pure decimal numbers like `0.95` or `12.5` while keeping semver `v1.2.3`.
    if (/^\d+\.\d+$/.test(raw)) continue;
    add(raw);
  }

  // Uppercase error symbols (e.g. ECONNREFUSED, ETIMEDOUT, OOMKilled, SIGKILL) and 4xx/5xx codes.
  const symbolRe = /\b(?:E[A-Z]{4,24}|SIG[A-Z]{3,8}|OOMKilled|5xx|4xx|[45][0-9]{2})\b/g;
  while ((m = symbolRe.exec(cleaned)) !== null) {
    add(m[0]!);
  }

  return results;
}

/**
 * Estimate LLM prompt token count for mixed Chinese/English text.
 * Uses ~1.5 chars/token for CJK characters and ~4 chars/token for non-CJK chars.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of trimmed) {
    if (CJK_CHAR_RE.test(ch)) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.max(1, Math.ceil(cjk / 1.5 + other / 4));
}

export interface Bm25Options {
  k1?: number;
  b?: number;
}

export interface Bm25CorpusStats {
  docCount: number;
  avgDocLength: number;
  docFreq: ReadonlyMap<string, number>;
}

/**
 * Compute BM25 similarity between a tokenized query and document using
 * Lucene-style `+1` smoothed IDF so single-document corpora stay positive.
 */
export function bm25Score(
  queryTokens: readonly string[],
  docTokens: readonly string[],
  stats: Bm25CorpusStats,
  opts: Bm25Options = {},
): number {
  if (queryTokens.length === 0 || docTokens.length === 0 || stats.docCount <= 0) {
    return 0;
  }
  const k1 = opts.k1 ?? 1.5;
  const b = opts.b ?? 0.75;
  const avgdl = stats.avgDocLength > 0 ? stats.avgDocLength : 1;
  const dl = docTokens.length;

  const tfMap = new Map<string, number>();
  for (const tok of docTokens) {
    tfMap.set(tok, (tfMap.get(tok) ?? 0) + 1);
  }

  const seenQuery = new Set<string>();
  let score = 0;
  for (const qt of queryTokens) {
    if (seenQuery.has(qt)) continue;
    seenQuery.add(qt);
    const tf = tfMap.get(qt) ?? 0;
    if (tf === 0) continue;
    const df = stats.docFreq.get(qt) ?? 1;
    const idf = Math.log((stats.docCount - df + 0.5) / (df + 0.5) + 1);
    score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / avgdl));
  }
  return score;
}

export interface Bm25Document<T> {
  id: string;
  text: string;
  item: T;
}

export interface Bm25Hit<T> {
  id: string;
  score: number;
  item: T;
  matchedTerms: string[];
}

export interface Bm25Index<T> {
  readonly size: number;
  search(query: string, topK?: number): Array<Bm25Hit<T>>;
}

interface IndexedDoc<T> {
  id: string;
  item: T;
  length: number;
  tf: Map<string, number>;
}

/** Build an in-memory BM25 search index over arbitrary documents. */
export function createBm25Index<T>(
  docs: ReadonlyArray<Bm25Document<T>>,
  opts: Bm25Options = {},
): Bm25Index<T> {
  const k1 = opts.k1 ?? 1.5;
  const b = opts.b ?? 0.75;
  const indexed: Array<IndexedDoc<T>> = [];
  const docFreq = new Map<string, number>();
  let totalLength = 0;

  for (const doc of docs) {
    const tokens = tokenize(doc.text);
    const tf = new Map<string, number>();
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }
    for (const tok of tf.keys()) {
      docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1);
    }
    totalLength += tokens.length;
    indexed.push({ id: doc.id, item: doc.item, length: tokens.length, tf });
  }

  const docCount = indexed.length;
  const avgdl = docCount > 0 ? totalLength / docCount || 1 : 1;

  return {
    size: docCount,
    search(query: string, topK = 3): Array<Bm25Hit<T>> {
      if (docCount === 0 || topK <= 0 || !query.trim()) return [];
      const queryTokens = Array.from(new Set(tokenize(query)));
      if (queryTokens.length === 0) return [];

      const hits: Array<Bm25Hit<T>> = [];
      for (const doc of indexed) {
        if (doc.length === 0) continue;
        let score = 0;
        const matchedTerms: string[] = [];
        for (const qt of queryTokens) {
          const tf = doc.tf.get(qt) ?? 0;
          if (tf === 0) continue;
          const df = docFreq.get(qt) ?? 1;
          const idf = Math.log((docCount - df + 0.5) / (df + 0.5) + 1);
          score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / avgdl));
          matchedTerms.push(qt);
        }
        if (score > 0) {
          hits.push({ id: doc.id, score, item: doc.item, matchedTerms });
        }
      }

      hits.sort((a, bHit) => {
        if (Math.abs(bHit.score - a.score) > 1e-12) return bHit.score - a.score;
        return a.id.localeCompare(bHit.id);
      });

      return hits.slice(0, topK);
    },
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isOpsIdentifierTerm(term: string): boolean {
  if (/[-_/:]/.test(term)) return true;
  if (/[A-Za-z0-9]\.[A-Za-z0-9]/.test(term)) return true;
  if (/^(?:HTTP\s+[1-5][0-9]{2}|[45]xx|[0-9]{2,6}|E[A-Z]{4,}|OOMKilled)$/i.test(term)) return true;
  return false;
}

/**
 * Check whether `text` contains `term`.
 *
 * - Case-insensitive on ASCII.
 * - Operational identifiers (`cfg-419`, `order-api`, `POST /v1/orders`,
 *   `HTTP 504`, `504`, `pool.max_idle`) enforce strict identifier boundaries so
 *   `cfg-419` does not falsely match `cfg-4190` and `order-api` does not match
 *   `order-api-v2`.
 * - Plain ASCII single words allow exact boundary match or conservative stem
 *   match (unless `exactOnly` is true).
 * - Chinese terms match as normalized substrings with ASCII boundaries at
 *   ASCII edges for mixed phrases.
 */
export function matchTerm(
  text: string,
  term: string,
  opts: { exactOnly?: boolean; stemmedTextTokens?: ReadonlySet<string> } = {},
): boolean {
  const cleanedTerm = term.trim().replace(/\s+/g, ' ');
  if (!cleanedTerm || !text) return false;

  const normalizedText = text.replace(/\s+/g, ' ');
  const isOps = isOpsIdentifierTerm(cleanedTerm);

  const firstChar = cleanedTerm[0]!;
  const lastChar = cleanedTerm[cleanedTerm.length - 1]!;
  const asciiIdent = /[A-Za-z0-9_]/;

  const leftBoundary = isOps
    ? asciiIdent.test(firstChar) || firstChar === '/'
      ? '(?<![A-Za-z0-9_-])'
      : ''
    : asciiIdent.test(firstChar)
      ? '(?<![A-Za-z0-9_])'
      : '';

  const rightBoundary = isOps
    ? asciiIdent.test(lastChar)
      ? '(?!(?:[A-Za-z0-9_-]|\\.[A-Za-z0-9]))'
      : ''
    : asciiIdent.test(lastChar)
      ? '(?![A-Za-z0-9_])'
      : '';

  // Allow optional whitespace between adjacent CJK and ASCII characters in mixed terms.
  const escapedParts = cleanedTerm.split(' ').map(escapeRegExp);
  const body = escapedParts.join('\\s+');
  const pattern = new RegExp(`${leftBoundary}${body}${rightBoundary}`, 'i');
  if (pattern.test(normalizedText)) return true;

  // For plain single ASCII words, allow conservative stem matching.
  if (!opts.exactOnly && !isOps && !HAS_CJK_RE.test(cleanedTerm) && /^[A-Za-z]{3,}$/.test(cleanedTerm)) {
    const stem = stemEnglish(cleanedTerm);
    if (stem.length >= 3) {
      if (opts.stemmedTextTokens) {
        return opts.stemmedTextTokens.has(stem);
      }
      const tokens = uniqueTokens(normalizedText, { removeStopwords: false, stem: true });
      return tokens.has(stem);
    }
  }

  return false;
}
