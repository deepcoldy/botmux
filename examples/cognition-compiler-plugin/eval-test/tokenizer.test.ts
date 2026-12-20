import { describe, expect, it } from 'vitest';
import {
  bm25Score,
  createBm25Index,
  estimateTokens,
  extractOpsIdentifiers,
  matchTerm,
  stemEnglish,
  tokenize,
} from '../eval/index.js';

describe('tokenizer & BM25', () => {
  it('preserves ops identifiers alongside split English sub-tokens', () => {
    const tokens = tokenize('order-api POST /v1/orders returned HTTP 504 after cfg-419 updated pool.max_idle');
    expect(tokens).toContain('order-api');
    expect(tokens).toContain('order');
    expect(tokens).toContain('api');
    expect(tokens).toContain('post /v1/orders');
    expect(tokens).toContain('/v1/orders');
    expect(tokens).toContain('http 504');
    expect(tokens).toContain('cfg-419');
    expect(tokens).toContain('419');
    expect(tokens).toContain('pool.max_idle');
    expect(tokens).toContain('max_idle');
    expect(tokens).toContain('update');
  });

  it('produces filtered Chinese 2-grams without breaking technical compounds', () => {
    const tokens = tokenize('因为订单服务在主从延迟和内存过载时出现了超时的问题');
    expect(tokens).toContain('订单');
    expect(tokens).toContain('主从');
    expect(tokens).toContain('延迟');
    expect(tokens).toContain('内存');
    expect(tokens).toContain('过载');
    expect(tokens).toContain('超时');
    expect(tokens).not.toContain('因为');
    expect(tokens).not.toContain('出现');
    expect(tokens).not.toContain('问题');
    expect(tokens).not.toContain('的问');
  });

  it('stems English inflections while keeping protected infra terms intact', () => {
    expect(stemEnglish('timeouts')).toBe('timeout');
    expect(stemEnglish('retrying')).toBe('retry');
    expect(stemEnglish('retried')).toBe('retry');
    expect(stemEnglish('deployed')).toBe('deploy');
    expect(stemEnglish('redis')).toBe('redis');
    expect(stemEnglish('https')).toBe('https');
    expect(stemEnglish('status')).toBe('status');
    expect(stemEnglish('postgres')).toBe('postgres');
    expect(stemEnglish('ingress')).toBe('ingress');
  });

  it('extracts canonical ops identifiers without placeholders or dates', () => {
    const ids = extractOpsIdentifiers(
      '2026-12-19 POST /v1/orders HTTP/1.1 504 order-api cfg-419 ratio 0.95 OOMKilled <redacted> <host_path>',
    );
    expect(ids).toContain('POST /v1/orders');
    expect(ids).toContain('HTTP 504');
    expect(ids).toContain('order-api');
    expect(ids).toContain('cfg-419');
    expect(ids).toContain('OOMKilled');
    expect(ids.some((id) => id.includes('2026-12-19'))).toBe(false);
    expect(ids.some((id) => id.includes('redacted'))).toBe(false);
    expect(ids).not.toContain('0.95');
  });

  it('estimates tokens for Chinese, English, mixed, and empty strings', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('   \n\t ')).toBe(0);
    expect(estimateTokens('订单服务超时')).toBe(4); // 6 CJK chars / 1.5
    expect(estimateTokens('hello world!')).toBe(3); // 12 ASCII chars / 4
    expect(estimateTokens('order-api 出现超时')).toBeGreaterThan(estimateTokens('order-api'));
  });

  it('ranks the most relevant document first with BM25 and stays positive for N=1', () => {
    const index = createBm25Index([
      { id: 'kafka.md', text: 'kafka consumer lag rebalance partition offset', item: 'kafka' },
      { id: 'order-504.md', text: 'order-api POST /v1/orders HTTP 504 超时，由 cfg-419 配置变更触发，回滚恢复', item: 'order' },
      { id: 'gateway.md', text: '网关 HTTP 504 超时通用排查指南，检查上游服务', item: 'gateway' },
    ]);

    const hits = index.search('order-api cfg-419 HTTP 504 超时', 3);
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits[0]?.id).toBe('order-504.md');
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(hits.some((h) => h.id === 'kafka.md')).toBe(false);

    const single = createBm25Index([{ id: 'only.md', text: 'order-api timeout', item: 'only' }]);
    const singleHits = single.search('order-api', 1);
    expect(singleHits).toHaveLength(1);
    expect(singleHits[0]!.score).toBeGreaterThan(0);

    const directScore = bm25Score(['cfg-419'], ['cfg-419', 'rollback'], {
      docCount: 1,
      avgDocLength: 2,
      docFreq: new Map([['cfg-419', 1]]),
    });
    expect(directScore).toBeGreaterThan(0);
  });

  it('breaks BM25 score ties deterministically by document id', () => {
    const index = createBm25Index([
      { id: 'b.md', text: 'order-api timeout rollback', item: 'b' },
      { id: 'a.md', text: 'order-api timeout rollback', item: 'a' },
    ]);
    const hits = index.search('order-api timeout', 2);
    expect(hits.map((h) => h.id)).toEqual(['a.md', 'b.md']);
  });

  it('distinguishes case-insensitive words from strict ops identifier boundaries', () => {
    expect(matchTerm('回滚 CFG-419。', 'cfg-419')).toBe(true);
    expect(matchTerm('回滚 cfg-4190。', 'cfg-419')).toBe(false);
    expect(matchTerm('Updated order-api.', 'ORDER-API')).toBe(true);
    expect(matchTerm('Updated order-api-v2.', 'order-api')).toBe(false);
    expect(matchTerm('POST  /v1/orders returned 504', 'post /v1/orders')).toBe(true);
    expect(matchTerm('GET /v1/orders returned 200', 'POST /v1/orders')).toBe(false);
    expect(matchTerm('status=504', '504')).toBe(true);
    expect(matchTerm('status=1504', '504')).toBe(false);
    expect(matchTerm('v1.2.3', 'v1.2')).toBe(false);
    expect(matchTerm('multiple timeouts observed', 'timeout')).toBe(true);
    expect(matchTerm('multiple timeouts observed', 'out')).toBe(false);
  });
});
