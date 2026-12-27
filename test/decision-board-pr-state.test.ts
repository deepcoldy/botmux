import { describe, expect, it } from 'vitest';
import {
  createPrStateLookup,
  OPEN_RECHECK_MS,
  parseRetryAfterMs,
} from '../src/core/decision-board/github-pr-state.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('parseRetryAfterMs', () => {
  const baseNow = Date.parse('Wed, 21 Oct 2026 07:27:00 GMT');

  it('解析 RFC 9110 非负秒数（含 0 与前后空白）', () => {
    expect(parseRetryAfterMs('0', baseNow)).toBe(0);
    expect(parseRetryAfterMs('60', baseNow)).toBe(60_000);
    expect(parseRetryAfterMs('  120  ', baseNow)).toBe(120_000);
  });

  it('解析 RFC 9110 HTTP-date（IMF-fixdate / RFC 850 / asctime）', () => {
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:00 GMT', baseNow)).toBe(60_000);
    expect(parseRetryAfterMs('Wednesday, 21-Oct-26 07:29:00 GMT', baseNow)).toBe(120_000);
    // asctime 无时区后缀时按 RFC 9110 强制以 GMT 解析，不受本机时区影响
    expect(parseRetryAfterMs('Wed Oct 21 07:28:30 2026', baseNow)).toBe(90_000);
  });

  it('忽略过去时间与已到期的 HTTP-date', () => {
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:26:59 GMT', baseNow)).toBeUndefined();
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:27:00 GMT', baseNow)).toBeUndefined();
  });

  it('忽略负数、小数、非法格式、空值与溢出值', () => {
    expect(parseRetryAfterMs('-5', baseNow)).toBeUndefined();
    expect(parseRetryAfterMs('1.5', baseNow)).toBeUndefined();
    expect(parseRetryAfterMs('+60', baseNow)).toBeUndefined();
    expect(parseRetryAfterMs('60s', baseNow)).toBeUndefined();
    expect(parseRetryAfterMs('not-a-date', baseNow)).toBeUndefined();
    expect(parseRetryAfterMs('Sun, 32 Nov 2026 08:49:37 GMT', baseNow)).toBeUndefined();
    expect(parseRetryAfterMs('2026-10-21T07:28:00Z', baseNow)).toBeUndefined();
    expect(parseRetryAfterMs('99999999999999999999', baseNow)).toBeUndefined();
    expect(parseRetryAfterMs('', baseNow)).toBeUndefined();
    expect(parseRetryAfterMs('   ', baseNow)).toBeUndefined();
    expect(parseRetryAfterMs(null, baseNow)).toBeUndefined();
    expect(parseRetryAfterMs(undefined, baseNow)).toBeUndefined();
    expect(parseRetryAfterMs('60', Number.NaN)).toBeUndefined();
  });
});

describe('createPrStateLookup 并发单飞去重', () => {
  it('并发 5 路首次查询不同 PR 时仅调用 1 次 ghToken，且全部携带同一 token', async () => {
    let ghTokenCalls = 0;
    const tokenGate = deferred<string | null>();
    const seenHeaders: Array<Record<string, string>> = [];

    const fetchImpl = (async (_url: string, init?: { headers?: Record<string, string> }) => {
      seenHeaders.push(init?.headers ?? {});
      return new Response(JSON.stringify({ state: 'open', merged: false }), { status: 200 });
    }) as unknown as typeof fetch;

    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => 1_000_000,
      authHeaders: () => ({}),
      ghToken: () => {
        ghTokenCalls += 1;
        return tokenGate.promise;
      },
    });

    const pending = Promise.all([
      lookup('o/r#1'),
      lookup('o/r#2'),
      lookup('o/r#3'),
      lookup('o/r#4'),
      lookup('o/r#5'),
    ]);

    expect(ghTokenCalls).toBe(1);
    tokenGate.resolve('gh-shared-token');
    expect(await pending).toEqual(['open', 'open', 'open', 'open', 'open']);
    expect(ghTokenCalls).toBe(1);
    expect(seenHeaders).toHaveLength(5);
    expect(seenHeaders.every(h => h.Authorization === 'Bearer gh-shared-token')).toBe(true);
  });

  it('ghToken 抛错时单飞安全降级并在 TTL 过期后可再次获取', async () => {
    let now = 1_000_000;
    let ghTokenCalls = 0;
    const seenAuth: Array<string | undefined> = [];

    const fetchImpl = (async (_url: string, init?: { headers?: Record<string, string> }) => {
      seenAuth.push(init?.headers?.Authorization);
      return new Response(JSON.stringify({ state: 'open' }), { status: 200 });
    }) as unknown as typeof fetch;

    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => now,
      authHeaders: () => ({}),
      ghToken: async () => {
        ghTokenCalls += 1;
        if (ghTokenCalls === 1) throw new Error('gh not logged in');
        return 'gh-recovered';
      },
    });

    const first = await Promise.all([lookup('o/r#1'), lookup('o/r#2')]);
    expect(first).toEqual(['open', 'open']);
    expect(ghTokenCalls).toBe(1);
    expect(seenAuth).toEqual([undefined, undefined]);

    // 超过 1 小时 TTL 后重新触发 ghToken 单飞
    now += 61 * 60_000;
    const second = await Promise.all([lookup('o/r#3'), lookup('o/r#4')]);
    expect(second).toEqual(['open', 'open']);
    expect(ghTokenCalls).toBe(2);
    expect(seenAuth.slice(2)).toEqual(['Bearer gh-recovered', 'Bearer gh-recovered']);
  });

  it('同一 PR 并发查询合并为 1 次 HTTP 请求，完成后清理 inFlight', async () => {
    let now = 10_000;
    let fetchCalls = 0;
    const gate = deferred<Response>();
    const started = deferred<void>();

    const fetchImpl = (async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        started.resolve();
        return gate.promise;
      }
      return new Response(JSON.stringify({ state: 'closed', merged: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => now,
      authHeaders: () => ({ Authorization: 'Bearer t' }),
    });

    const batch = Promise.all([
      lookup('o/r#42'),
      lookup('o/r#42'),
      lookup('o/r#42'),
      lookup('o/r#42'),
    ]);

    await started.promise;
    expect(fetchCalls).toBe(1);
    gate.resolve(new Response(JSON.stringify({ state: 'open', merged: false }), { status: 200 }));
    expect(await batch).toEqual(['open', 'open', 'open', 'open']);
    expect(fetchCalls).toBe(1);

    // inFlight 已在 finally 清理，过重查窗口后能发起新请求
    now += OPEN_RECHECK_MS;
    expect(await lookup('o/r#42')).toBe('merged');
    expect(fetchCalls).toBe(2);
  });

  it('同一 PR 并发查询遇网络失败后清理 inFlight，下一次调用可正常重试恢复', async () => {
    let fetchCalls = 0;
    const gate = deferred<Response>();
    const started = deferred<void>();

    const fetchImpl = (async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        started.resolve();
        return gate.promise;
      }
      return new Response(JSON.stringify({ state: 'open' }), { status: 200 });
    }) as unknown as typeof fetch;

    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => 5_000,
      authHeaders: () => ({ Authorization: 'Bearer t' }),
    });

    const first = Promise.all([lookup('o/r#7'), lookup('o/r#7')]);
    await started.promise;
    expect(fetchCalls).toBe(1);
    gate.reject(new Error('network reset'));
    expect(await first).toEqual([undefined, undefined]);

    // 失败后 inFlight 必须被清理且不记 miss，立即重试可成功
    expect(await lookup('o/r#7')).toBe('open');
    expect(fetchCalls).toBe(2);
  });
});

describe('createPrStateLookup Retry-After 与单调退避窗口', () => {
  it('支持 HTTP-date 形式的 Retry-After 并在过期时间后恢复请求', async () => {
    let now = Date.parse('Wed, 21 Oct 2026 07:00:00 GMT');
    let fetchCalls = 0;

    const fetchImpl = (async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return new Response(null, {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '4000',
            'retry-after': 'Wed, 21 Oct 2026 07:02:00 GMT',
          },
        });
      }
      return new Response(JSON.stringify({ state: 'open' }), { status: 200 });
    }) as unknown as typeof fetch;

    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => now,
      authHeaders: () => ({ Authorization: 'Bearer t' }),
    });

    expect(await lookup('o/r#1')).toBeUndefined();
    expect(fetchCalls).toBe(1);

    // 退避窗口内不再请求其他 PR
    now += 119_000;
    expect(await lookup('o/r#2')).toBeUndefined();
    expect(fetchCalls).toBe(1);

    // 到达 HTTP-date 后恢复请求
    now += 1_000;
    expect(await lookup('o/r#2')).toBe('open');
    expect(fetchCalls).toBe(2);
  });

  it('单调退避不倒退：并发响应先返回较长 Retry-After 后返回较短值时不缩短退避窗口', async () => {
    let now = 1_000_000;
    let fetchCalls = 0;
    const firstGate = deferred<Response>();
    const secondGate = deferred<Response>();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();

    const fetchImpl = (async (url: string) => {
      fetchCalls += 1;
      if (url.endsWith('/pulls/1')) {
        firstStarted.resolve();
        return firstGate.promise;
      }
      if (url.endsWith('/pulls/2')) {
        secondStarted.resolve();
        return secondGate.promise;
      }
      return new Response(JSON.stringify({ state: 'open' }), { status: 200 });
    }) as unknown as typeof fetch;

    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => now,
      authHeaders: () => ({ Authorization: 'Bearer t' }),
    });

    const p1 = lookup('o/r#1');
    const p2 = lookup('o/r#2');
    await Promise.all([firstStarted.promise, secondStarted.promise]);
    expect(fetchCalls).toBe(2);

    // 先回来一个 300s 的较长退避，再回来一个 10s 的较短退避
    firstGate.resolve(new Response(null, { status: 429, headers: { 'retry-after': '300' } }));
    await p1;
    secondGate.resolve(new Response(null, { status: 429, headers: { 'retry-after': '10' } }));
    await p2;

    // 经过 20s 仍处于 300s 退避窗口内，不能提前放行
    now += 20_000;
    expect(await lookup('o/r#3')).toBeUndefined();
    expect(fetchCalls).toBe(2);

    // 经过 299s 仍被阻止
    now += 279_000;
    expect(await lookup('o/r#3')).toBeUndefined();
    expect(fetchCalls).toBe(2);

    // 满 300s 后恢复放行
    now += 1_000;
    expect(await lookup('o/r#3')).toBe('open');
    expect(fetchCalls).toBe(3);
  });

  it('单调退避可单向延长：并发响应先 10s 后 300s 时扩展到 300s', async () => {
    let now = 2_000_000;
    let fetchCalls = 0;
    const firstGate = deferred<Response>();
    const secondGate = deferred<Response>();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();

    const fetchImpl = (async (url: string) => {
      fetchCalls += 1;
      if (url.endsWith('/pulls/1')) {
        firstStarted.resolve();
        return firstGate.promise;
      }
      if (url.endsWith('/pulls/2')) {
        secondStarted.resolve();
        return secondGate.promise;
      }
      return new Response(JSON.stringify({ state: 'closed', merged: false }), { status: 200 });
    }) as unknown as typeof fetch;

    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => now,
      authHeaders: () => ({ Authorization: 'Bearer t' }),
    });

    const p1 = lookup('o/r#1');
    const p2 = lookup('o/r#2');
    await Promise.all([firstStarted.promise, secondStarted.promise]);

    firstGate.resolve(new Response(null, { status: 429, headers: { 'retry-after': '10' } }));
    await p1;
    secondGate.resolve(new Response(null, { status: 429, headers: { 'retry-after': '300' } }));
    await p2;

    now += 15_000;
    expect(await lookup('o/r#3')).toBeUndefined();
    expect(fetchCalls).toBe(2);

    now += 285_000;
    expect(await lookup('o/r#3')).toBe('closed');
    expect(fetchCalls).toBe(3);
  });
});

describe('createPrStateLookup 超时计时与有界 LRU 缓存', () => {
  it('在 headers()/ghToken 完成后才启动 HTTP 超时计时，不被 gh auth token 耗时挤占', async () => {
    let seenAbortedAtFetchStart: boolean | undefined;
    const fetchImpl = (async (_url: string, init?: { signal?: AbortSignal }) => {
      seenAbortedAtFetchStart = init?.signal?.aborted;
      await new Promise(resolve => setTimeout(resolve, 10));
      if (init?.signal?.aborted) throw new Error('aborted');
      return new Response(JSON.stringify({ state: 'open' }), { status: 200 });
    }) as unknown as typeof fetch;

    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => 10_000,
      authHeaders: () => ({}),
      ghToken: async () => {
        await new Promise(resolve => setTimeout(resolve, 60));
        return 'slow-gh-token';
      },
      requestTimeoutMs: 35,
    });

    expect(await lookup('o/r#9')).toBe('open');
    expect(seenAbortedAtFetchStart).toBe(false);
  });

  it('HTTP 自身超过 requestTimeoutMs 时触发中止并安全回退，且不污染 misses', async () => {
    let fetchCalls = 0;
    const fetchImpl = (async (_url: string, init?: { signal?: AbortSignal }) => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
        });
      }
      return new Response(JSON.stringify({ state: 'merged', merged: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => 10_000,
      authHeaders: () => ({ Authorization: 'Bearer t' }),
      requestTimeoutMs: 25,
    });

    expect(await lookup('o/r#10')).toBeUndefined();
    expect(fetchCalls).toBe(1);
    // 超时不记 miss，下一次调用可直接重试并成功
    expect(await lookup('o/r#10')).toBe('merged');
    expect(fetchCalls).toBe(2);
  });

  it('结果缓存按 LRU 上限淘汰最早未访问项', async () => {
    const requestedUrls: string[] = [];
    const fetchImpl = (async (url: string) => {
      requestedUrls.push(url);
      return new Response(JSON.stringify({ state: 'open', merged: false }), { status: 200 });
    }) as unknown as typeof fetch;

    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => 10_000,
      authHeaders: () => ({ Authorization: 'Bearer t' }),
      maxCacheEntries: 2,
    });

    expect(await lookup('o/r#1')).toBe('open');
    expect(await lookup('o/r#2')).toBe('open');
    // 访问 #1 使其变为最近使用，#2 成为最久未访问
    expect(await lookup('o/r#1')).toBe('open');
    expect(requestedUrls).toHaveLength(2);

    // 插入 #3，容量为 2 时应淘汰 #2，保留 #1 与 #3
    expect(await lookup('o/r#3')).toBe('open');
    expect(requestedUrls).toHaveLength(3);

    // #1 仍命中缓存，不发新请求
    expect(await lookup('o/r#1')).toBe('open');
    expect(requestedUrls).toHaveLength(3);

    // #2 已被淘汰，需要重新发起请求
    expect(await lookup('o/r#2')).toBe('open');
    expect(requestedUrls).toHaveLength(4);
    expect(requestedUrls[3]).toBe('https://api.github.com/repos/o/r/pulls/2');
  });

  it('misses 缓存同样受 LRU 上限约束，不会无限增长', async () => {
    const requestedUrls: string[] = [];
    const fetchImpl = (async (url: string) => {
      requestedUrls.push(url);
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => 10_000,
      authHeaders: () => ({ Authorization: 'Bearer t' }),
      maxCacheEntries: 2,
    });

    expect(await lookup('o/r#101')).toBeUndefined();
    expect(await lookup('o/r#102')).toBeUndefined();
    expect(await lookup('o/r#101')).toBeUndefined(); // 刷新 #101
    expect(requestedUrls).toHaveLength(2);

    expect(await lookup('o/r#103')).toBeUndefined(); // 淘汰 #102
    expect(requestedUrls).toHaveLength(3);

    // #101 仍在 misses 中，不重查
    expect(await lookup('o/r#101')).toBeUndefined();
    expect(requestedUrls).toHaveLength(3);

    // #102 已被淘汰，再次查询会触发请求
    expect(await lookup('o/r#102')).toBeUndefined();
    expect(requestedUrls).toHaveLength(4);
  });
});

describe('createPrStateLookup 畸形响应容错', () => {
  it.each([
    ['HTML 文本', '<html>502 Bad Gateway</html>'],
    ['空响应体', ''],
    ['截断 JSON', '{"state":"op'],
    ['JSON null', 'null'],
    ['JSON 数组', '[]'],
    ['JSON 数字', '123'],
    ['缺少有效字段的 JSON 对象', '{"foo":"bar"}'],
  ])('200 返回 %s 时安全返回 undefined 且不抛异常', async (_label, bodyText) => {
    const fetchImpl = (async () => new Response(bodyText, { status: 200 })) as unknown as typeof fetch;
    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => 10_000,
      authHeaders: () => ({ Authorization: 'Bearer t' }),
    });

    expect(await lookup('o/r#99')).toBeUndefined();
  });

  it('已有缓存时遇畸形 200 响应不崩溃且保留旧缓存状态，空白 merged_at 不误判为 merged', async () => {
    let now = 10_000;
    const responses = [
      new Response(JSON.stringify({ state: 'open', merged: false, merged_at: '   ' }), { status: 200 }),
      new Response('not-json', { status: 200 }),
      new Response('null', { status: 200 }),
    ];
    const fetchImpl = (async () => responses.shift()!) as unknown as typeof fetch;
    const lookup = createPrStateLookup({
      fetchImpl,
      now: () => now,
      authHeaders: () => ({ Authorization: 'Bearer t' }),
    });

    expect(await lookup('o/r#88')).toBe('open');
    now += OPEN_RECHECK_MS;
    expect(await lookup('o/r#88')).toBe('open');
    now += OPEN_RECHECK_MS;
    expect(await lookup('o/r#88')).toBe('open');
  });
});
