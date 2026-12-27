/**
 * 决策看板后台巡检查 PR 合没合：GitHub REST `GET /repos/{owner}/{repo}/pulls/{n}`。
 *
 *   - 只有合入是终态：查到就一直缓存，不再请求（关掉的 PR 还能重开，按开着的一样隔一阵再查）；
 *   - 开着 / 关着的：同一个 PR 至少隔 {@link OPEN_RECHECK_MS} 才再查，并带 ETag（304 不占已认证的频率配额）；
 *   - 查不到的（404 / 403 没权限）同样隔 {@link OPEN_RECHECK_MS} 再试，不每轮白白占配额；
 *   - 认证：GITHUB_TOKEN / GH_TOKEN / ~/.botmux/.env，没有时再试 `gh auth token`（异步、5 秒超时，结果缓存
 *     一小时，不阻塞 daemon 事件循环）；都没有就匿名（每小时 60 次，整机共用，所以上面的缓存是必须的）；
 *   - 查不到（404 = 不是 GitHub 上的仓库或没权限、频控、网络错误）返回 undefined，巡检这轮不下结论；
 *     频控（含 403 + retry-after 的二级频控）时到重置时间之前不再请求。
 *
 * 不发项目代码或用户数据：请求里只有 PR 引用本身（owner/repo#n），与 Dashboard 关联链接指向的是同一个地址。
 */
import { execFile } from 'node:child_process';
import { githubAuthHeaders } from '../github-auth.js';
import type { PrMergeState } from './hints.js';

/** 还开着的 PR 隔多久再查一次。巡检 5 分钟一轮，合入之后最晚十来分钟出提示，够用；也压住匿名配额。 */
export const OPEN_RECHECK_MS = 10 * 60_000;
/** 结果缓存与查不到缓存的默认条数上限（LRU 淘汰最早未访问项），防止长运行进程无限增长。 */
export const MAX_CACHE_ENTRIES = 1_000;
const GH_TOKEN_TTL_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_DATE_MS = 8.64e15;

// RFC 9110 §5.6.7 HTTP-date: IMF-fixdate / RFC 850 (obs-date) / asctime (obs-date)
const IMF_FIXDATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC)$/i;
const RFC850_DATE_RE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+\d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC)$/i;
const ASCTIME_DATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}$/i;

export interface PrStateLookupDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** 环境变量 / .env 里的 token 头；测试注入。 */
  authHeaders?: () => Record<string, string>;
  /** `gh auth token`；测试注入。返回 null = 没有。 */
  ghToken?: () => Promise<string | null>;
  log?: (message: string) => void;
  /** 缓存最大条数上限；默认 {@link MAX_CACHE_ENTRIES}。 */
  maxCacheEntries?: number;
  /** 单次 GitHub HTTP 请求超时毫秒数；默认 10 秒。 */
  requestTimeoutMs?: number;
}

interface CacheEntry { state: PrMergeState; checkedAt: number; etag?: string }

/**
 * 按 RFC 9110 §10.2.3 解析 `Retry-After` 响应头，返回距 `nowMs` 的等待毫秒数。
 * 支持非负整数秒数与 HTTP-date（IMF-fixdate / RFC 850 / asctime）；
 * 过期时间或非法字符串返回 undefined。
 */
export function parseRetryAfterMs(header: string | null | undefined, nowMs: number = Date.now()): number | undefined {
  if (typeof header !== 'string' || !Number.isFinite(nowMs)) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    const ms = seconds * 1000;
    if (!Number.isSafeInteger(ms) || !Number.isFinite(nowMs + ms) || Math.abs(nowMs + ms) > MAX_DATE_MS) {
      return undefined;
    }
    return ms;
  }

  let parsedMs = Number.NaN;
  if (IMF_FIXDATE_RE.test(trimmed) || RFC850_DATE_RE.test(trimmed)) {
    parsedMs = Date.parse(trimmed);
  } else if (ASCTIME_DATE_RE.test(trimmed)) {
    parsedMs = Date.parse(`${trimmed} GMT`);
  } else {
    return undefined;
  }

  if (!Number.isFinite(parsedMs)) return undefined;
  const delayMs = parsedMs - nowMs;
  return delayMs > 0 ? delayMs : undefined;
}

function getLru<V>(map: Map<string, V>, key: string): V | undefined {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
}

function setLru<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function defaultGhToken(): Promise<string | null> {
  return new Promise(resolve => {
    try {
      execFile('gh', ['auth', 'token', '--hostname', 'github.com'], { timeout: 5_000, encoding: 'utf8' }, (error, stdout) => {
        resolve(error ? null : String(stdout).trim() || null);
      });
    } catch {
      resolve(null);
    }
  });
}

export function createPrStateLookup(deps: PrStateLookupDeps = {}): (ref: string) => Promise<PrMergeState | undefined> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const authHeaders = deps.authHeaders ?? (() => githubAuthHeaders());
  const ghToken = deps.ghToken ?? defaultGhToken;
  const maxCacheEntries =
    deps.maxCacheEntries !== undefined && Number.isSafeInteger(deps.maxCacheEntries) && deps.maxCacheEntries > 0
      ? deps.maxCacheEntries
      : MAX_CACHE_ENTRIES;
  const requestTimeoutMs =
    deps.requestTimeoutMs !== undefined && Number.isFinite(deps.requestTimeoutMs) && deps.requestTimeoutMs > 0
      ? deps.requestTimeoutMs
      : REQUEST_TIMEOUT_MS;

  const cache = new Map<string, CacheEntry>();
  /** 查不到的 PR → 上次失败的时间（隔一阵再试）。 */
  const misses = new Map<string, number>();
  /** 同一 PR 并发单飞去重表。 */
  const inFlight = new Map<string, Promise<PrMergeState | undefined>>();
  let gh: { token: string | null; at: number } | undefined;
  let ghTokenInFlight: Promise<string | null> | undefined;
  let rateLimitedUntil = 0;

  const resolveGhToken = (): Promise<string | null> => {
    if (gh && now() - gh.at <= GH_TOKEN_TTL_MS) return Promise.resolve(gh.token);
    if (!ghTokenInFlight) {
      let raw: Promise<string | null>;
      try {
        raw = Promise.resolve(ghToken()).catch(() => null);
      } catch {
        raw = Promise.resolve(null);
      }
      const pending = raw
        .then(token => {
          const normalized = typeof token === 'string' && token.trim() ? token.trim() : null;
          gh = { token: normalized, at: now() };
          return normalized;
        })
        .finally(() => {
          if (ghTokenInFlight === pending) ghTokenInFlight = undefined;
        });
      ghTokenInFlight = pending;
    }
    return ghTokenInFlight;
  };

  const headers = async (): Promise<Record<string, string>> => {
    const fromEnv = authHeaders();
    if (fromEnv.Authorization) return fromEnv;
    const token = await resolveGhToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  };

  const fetchPrState = async (
    ref: string,
    owner: string,
    repo: string,
    pullNumber: string,
    cached: CacheEntry | undefined,
  ): Promise<PrMergeState | undefined> => {
    const auth = await headers().catch(() => ({}));
    if (now() < rateLimitedUntil) return cached?.state;

    const miss = (): PrMergeState | undefined => {
      if (cached) setLru(cache, ref, { ...cached, checkedAt: now() }, maxCacheEntries);
      else setLru(misses, ref, now(), maxCacheEntries);
      return cached?.state;
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'botmux-decision-board',
          ...auth,
          ...(cached?.etag ? { 'If-None-Match': cached.etag } : {}),
        },
        signal: controller.signal,
      });
      if (res.status === 304 && cached) {
        setLru(cache, ref, { ...cached, checkedAt: now() }, maxCacheEntries);
        return cached.state;
      }
      if (res.status === 403 || res.status === 429) {
        const currentNow = now();
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'), currentNow);
        const remaining = res.headers.get('x-ratelimit-remaining');
        const resetHeader = res.headers.get('x-ratelimit-reset');
        const reset = resetHeader !== null && resetHeader.trim() !== '' ? Number(resetHeader) : Number.NaN;
        let nextUntil: number | undefined;
        if (retryAfterMs !== undefined && retryAfterMs > 0) {
          nextUntil = currentNow + retryAfterMs;
        } else if (res.status === 429 || remaining === '0') {
          const resetMs = Number.isFinite(reset) && reset > 0 ? reset * 1000 : Number.NaN;
          nextUntil = Number.isFinite(resetMs) && resetMs > currentNow && resetMs <= MAX_DATE_MS
            ? resetMs
            : currentNow + OPEN_RECHECK_MS;
        }
        if (nextUntil !== undefined) {
          rateLimitedUntil = Math.max(rateLimitedUntil, nextUntil);
        }
        if (rateLimitedUntil > currentNow) {
          deps.log?.(`[decision-board] GitHub rate limited; PR checks paused until ${new Date(rateLimitedUntil).toISOString()}`);
          return cached?.state;
        }
        return miss();
      }
      if (!res.ok) return miss();

      let rawBody: unknown;
      try {
        rawBody = await res.json();
      } catch {
        return controller.signal.aborted ? cached?.state : miss();
      }
      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        return miss();
      }
      const body = rawBody as { state?: unknown; merged?: unknown; merged_at?: unknown };
      const state: PrMergeState | undefined =
        body.merged === true || (typeof body.merged_at === 'string' && body.merged_at.trim().length > 0)
          ? 'merged'
          : body.state === 'closed' ? 'closed' : body.state === 'open' ? 'open' : undefined;
      if (!state) return miss();
      const etag = res.headers.get('etag')?.trim() || undefined;
      misses.delete(ref);
      setLru(cache, ref, { state, checkedAt: now(), ...(etag ? { etag } : {}) }, maxCacheEntries);
      return state;
    } catch {
      // 网络错误 / 超时：不记失败时间，下一轮照常再试（可能只是一时不通）。
      return cached?.state;
    } finally {
      clearTimeout(timer);
    }
  };

  return (ref: string): Promise<PrMergeState | undefined> => {
    const m = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(ref);
    if (!m) return Promise.resolve(undefined);

    const existing = inFlight.get(ref);
    if (existing) return existing;

    const cached = getLru(cache, ref);
    if (cached?.state === 'merged') return Promise.resolve(cached.state);
    if (cached && now() - cached.checkedAt < OPEN_RECHECK_MS) return Promise.resolve(cached.state);

    const missedAt = getLru(misses, ref);
    if (!cached && missedAt !== undefined && now() - missedAt < OPEN_RECHECK_MS) return Promise.resolve(undefined);
    if (now() < rateLimitedUntil) return Promise.resolve(cached?.state);

    const pending = fetchPrState(ref, m[1]!, m[2]!, m[3]!, cached).finally(() => {
      if (inFlight.get(ref) === pending) inFlight.delete(ref);
    });
    inFlight.set(ref, pending);
    return pending;
  };
}
