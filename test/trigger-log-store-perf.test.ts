import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    chmodSync: vi.fn(actual.chmodSync),
    mkdirSync: vi.fn(actual.mkdirSync),
    openSync: vi.fn(actual.openSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

import {
  appendTriggerLog,
  listTriggerLogs,
  pruneTriggerLogs,
  pruneTriggerLogsByConnectorRetention,
  queryTriggerLogs,
  summarizeTriggerLogOverview,
  summarizeTriggerLogs,
  type TriggerLogEntry,
} from '../src/services/trigger-log-store.js';

const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = actualFs.mkdtempSync(join(tmpdir(), 'botmux-trigger-log-perf-'));
  tempDirs.push(dir);
  return dir;
}

function makeEntry(overrides: Partial<TriggerLogEntry> & { triggerId: string }): TriggerLogEntry {
  return {
    connectorId: 'conn_a',
    action: 'delivered',
    status: 'ok',
    createdAt: '2026-05-24T00:00:00.000Z',
    request: { method: 'POST', path: '/webhook/conn_a/[REDACTED]', query: {} },
    response: { httpStatus: 200, durationMs: 25 },
    ...overrides,
  };
}

function bumpMtime(fp: string, deltaMs = 5_000): void {
  const st = actualFs.statSync(fp);
  const next = new Date(st.mtimeMs + deltaMs);
  actualFs.utimesSync(fp, next, next);
}

beforeEach(() => {
  vi.mocked(fs.chmodSync).mockReset().mockImplementation(actualFs.chmodSync);
  vi.mocked(fs.mkdirSync).mockReset().mockImplementation(actualFs.mkdirSync);
  vi.mocked(fs.openSync).mockReset().mockImplementation(actualFs.openSync);
  vi.mocked(fs.readFileSync).mockReset().mockImplementation(actualFs.readFileSync);
});

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      actualFs.rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore cleanup error */ }
  }
});

describe('trigger-log-store incremental cache and I/O optimizations', () => {
  it('shares cached parsed entries across consecutive list, query, overview, and stats calls without reparsing', () => {
    const dir = makeTempDir();
    const fp = join(dir, 'trigger-logs.jsonl');
    const lines = Array.from({ length: 40 }, (_, i) => JSON.stringify(makeEntry({
      triggerId: `trg_${i}`,
      connectorId: i % 2 === 0 ? 'conn_a' : 'conn_b',
      status: i % 5 === 0 ? 'error' : 'ok',
      action: i % 5 === 0 ? 'failed' : 'delivered',
      errorCode: i % 5 === 0 ? 'rate_limited' : undefined,
      createdAt: new Date(Date.parse('2026-05-24T00:00:00.000Z') + i * 1000).toISOString(),
      response: { httpStatus: i % 5 === 0 ? 429 : 200, durationMs: 10 + i },
    })));
    actualFs.writeFileSync(fp, lines.join('\n') + '\n', { mode: 0o600 });

    const parseSpy = vi.spyOn(JSON, 'parse');
    vi.mocked(fs.openSync).mockClear();
    vi.mocked(fs.readFileSync).mockClear();

    const firstPage = queryTriggerLogs({ limit: 10, offset: 0 }, dir);
    expect(firstPage.total).toBe(40);
    expect(firstPage.logs).toHaveLength(10);
    expect(firstPage.logs[0].triggerId).toBe('trg_39');
    expect(parseSpy).toHaveBeenCalledTimes(40);
    expect(fs.readFileSync).not.toHaveBeenCalled();

    parseSpy.mockClear();
    vi.mocked(fs.openSync).mockClear();
    vi.mocked(fs.readFileSync).mockClear();

    const overview = summarizeTriggerLogOverview({ connectorId: 'conn_a' }, dir);
    const stats = summarizeTriggerLogs({}, dir);
    const secondPage = queryTriggerLogs({ connectorId: 'conn_b', limit: 5, offset: 2 }, dir);
    const listed = listTriggerLogs({ status: 'error' }, dir);

    expect(overview.total).toBe(20);
    expect(stats).toHaveLength(2);
    expect(secondPage.total).toBe(20);
    expect(secondPage.logs).toHaveLength(5);
    expect(listed).toHaveLength(8);

    expect(parseSpy).not.toHaveBeenCalled();
    expect(fs.openSync).not.toHaveBeenCalled();
    expect(fs.readFileSync).not.toHaveBeenCalled();
  });

  it('incrementally parses only newly appended tail lines from external writers (including multi-byte UTF-8 and partial tails)', () => {
    const dir = makeTempDir();
    const fp = join(dir, 'trigger-logs.jsonl');
    const initial = [
      makeEntry({ triggerId: 'trg_1', sourceName: '古茗告警🔔', createdAt: '2026-05-24T00:00:00.000Z' }),
      makeEntry({ triggerId: 'trg_2', sourceName: '订单同步🚀', createdAt: '2026-05-24T00:01:00.000Z' }),
    ];
    actualFs.writeFileSync(fp, initial.map(e => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });

    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['trg_2', 'trg_1']);

    const parseSpy = vi.spyOn(JSON, 'parse');
    // External writer appends two complete lines with non-ASCII payloads
    const extra = [
      makeEntry({ triggerId: 'trg_3', sourceName: '增量事件✨', createdAt: '2026-05-24T00:02:00.000Z' }),
      makeEntry({ triggerId: 'trg_4', sourceName: '尾部追加🎯', createdAt: '2026-05-24T00:03:00.000Z' }),
    ];
    actualFs.appendFileSync(fp, extra.map(e => JSON.stringify(e)).join('\n') + '\n');

    const afterAppend = listTriggerLogs({ limit: 10 }, dir);
    expect(afterAppend.map(e => e.triggerId)).toEqual(['trg_4', 'trg_3', 'trg_2', 'trg_1']);
    expect(afterAppend[0].sourceName).toBe('尾部追加🎯');
    expect(parseSpy).toHaveBeenCalledTimes(2);

    // Partial line without newline is still handled gracefully when completed later
    parseSpy.mockClear();
    const partialEntry = JSON.stringify(makeEntry({ triggerId: 'trg_5', createdAt: '2026-05-24T00:04:00.000Z' }));
    const splitAt = Math.floor(partialEntry.length / 2);
    actualFs.appendFileSync(fp, partialEntry.slice(0, splitAt));
    expect(listTriggerLogs({ limit: 10 }, dir).map(e => e.triggerId)).toEqual(['trg_4', 'trg_3', 'trg_2', 'trg_1']);

    actualFs.appendFileSync(fp, partialEntry.slice(splitAt) + '\n');
    expect(listTriggerLogs({ limit: 10 }, dir).map(e => e.triggerId)).toEqual(['trg_5', 'trg_4', 'trg_3', 'trg_2', 'trg_1']);
  });

  it('automatically rebuilds cache on file truncation, deletion, inode replacement, same-size overwrite, and prefix overwrite', () => {
    const dir = makeTempDir();
    const fp = join(dir, 'trigger-logs.jsonl');
    const e1 = makeEntry({ triggerId: 'trg_111', createdAt: '2026-05-24T00:00:00.000Z' });
    const e2 = makeEntry({ triggerId: 'trg_222', createdAt: '2026-05-24T00:01:00.000Z' });
    actualFs.writeFileSync(fp, `${JSON.stringify(e1)}\n${JSON.stringify(e2)}\n`, { mode: 0o600 });
    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['trg_222', 'trg_111']);

    // 1. Same-size in-place overwrite (same inode, same size, different mtime & content)
    const e1Alt = makeEntry({ triggerId: 'trg_999', createdAt: '2026-05-24T00:00:00.000Z' });
    const sameSizeContent = `${JSON.stringify(e1Alt)}\n${JSON.stringify(e2)}\n`;
    expect(Buffer.byteLength(sameSizeContent)).toBe(actualFs.statSync(fp).size);
    actualFs.writeFileSync(fp, sameSizeContent, { mode: 0o600 });
    bumpMtime(fp, 5_000);
    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['trg_222', 'trg_999']);

    // 2. Prefix overwrite + growth on the same inode with advancing mtime (boundary check triggers rebuild)
    const e1PrefixChanged = makeEntry({ triggerId: 'trg_777', createdAt: '2026-05-24T00:00:00.000Z' });
    const e3 = makeEntry({ triggerId: 'trg_333', createdAt: '2026-05-24T00:02:00.000Z' });
    actualFs.writeFileSync(fp, `${JSON.stringify(e1PrefixChanged)}\n${JSON.stringify(e2)}\n${JSON.stringify(e3)}\n`, { mode: 0o600 });
    bumpMtime(fp, 10_000);
    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['trg_333', 'trg_222', 'trg_777']);

    // 3. Truncation (size < previous size)
    actualFs.writeFileSync(fp, `${JSON.stringify(e1)}\n`, { mode: 0o600 });
    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['trg_111']);

    // 4. Inode replacement via atomic rename
    const tmpReplacement = join(dir, 'trigger-logs.jsonl.replacement');
    const eReplaced = makeEntry({ triggerId: 'trg_new_ino', createdAt: '2026-05-24T00:05:00.000Z' });
    actualFs.writeFileSync(tmpReplacement, `${JSON.stringify(eReplaced)}\n`, { mode: 0o600 });
    actualFs.renameSync(tmpReplacement, fp);
    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['trg_new_ino']);

    // 5. File deletion
    actualFs.unlinkSync(fp);
    expect(listTriggerLogs({}, dir)).toEqual([]);
    expect(summarizeTriggerLogOverview({}, dir)).toMatchObject({ total: 0, ok: 0, error: 0, successRate: 0 });
  });

  it('matches keyword query with 100% equivalence to JSON.stringify without stringify amplification on canonical lines', () => {
    const dir = makeTempDir();
    const fp = join(dir, 'trigger-logs.jsonl');

    const canonicalEntries: TriggerLogEntry[] = [
      makeEntry({
        triggerId: 'trg_alpha',
        connectorId: 'conn_alpha',
        sourceName: 'GitHub Push',
        request: {
          method: 'POST',
          path: '/webhook/conn_alpha/[REDACTED]',
          query: { chatId: 'oc_AlphaRoom', tag: ['urgent', 'P0'] },
          payload: { nested: { message: 'Deploy Ready', count: 42, ok: true } },
          payloadStored: true,
        },
        response: { httpStatus: 200, durationMs: 35, sessionId: 'sess_ABC' },
        createdAt: '2026-05-24T00:00:00.000Z',
      }),
      makeEntry({
        triggerId: 'trg_beta',
        connectorId: 'conn_beta',
        status: 'error',
        action: 'failed',
        error: 'Rate Limit Exceeded',
        errorCode: 'rate_limited',
        request: {
          method: 'GET',
          path: '/webhook/conn_beta',
          query: { keyword: '古茗SKU' },
        },
        response: { httpStatus: 429, durationMs: 120 },
        createdAt: '2026-05-24T00:01:00.000Z',
      }),
    ];

    // Write canonical lines first and confirm zero JSON.stringify calls during search
    actualFs.writeFileSync(fp, canonicalEntries.map(e => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
    expect(listTriggerLogs({}, dir)).toHaveLength(2);

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const queries = [
      'oc_alpharoom',
      'DEPLOY READY',
      '"count":42',
      'rate_limited',
      '古茗sku',
      'sess_abc',
      'nonexistent_token',
      '   ',
    ];
    for (const q of queries) {
      const actualIds = queryTriggerLogs({ query: q }, dir).logs.map(e => e.triggerId);
      const qNorm = q.trim().toLowerCase();
      const expectedIds = canonicalEntries
        .filter(e => !qNorm || JSON.stringify(e).toLowerCase().includes(qNorm))
        .reverse()
        .map(e => e.triggerId);
      expect(actualIds).toEqual(expectedIds);
    }
    // Only the test's own expectedIds computation above called JSON.stringify; isolate queryTriggerLogs directly:
    stringifySpy.mockClear();
    expect(queryTriggerLogs({ query: 'deploy ready' }, dir).logs.map(e => e.triggerId)).toEqual(['trg_alpha']);
    expect(queryTriggerLogs({ query: 'rate limit' }, dir).logs.map(e => e.triggerId)).toEqual(['trg_beta']);
    expect(stringifySpy).not.toHaveBeenCalled();

    // Non-canonical external JSONL lines (whitespace, unicode escapes, non-canonical numbers, numeric keys)
    const dirNonCanonical = makeTempDir();
    const fpNonCanonical = join(dirNonCanonical, 'trigger-logs.jsonl');
    const nonCanonicalRawLines = [
      '{ "triggerId": "trg_spaced", "connectorId": "conn_x", "action": "queued", "status": "ok", "createdAt": "2026-05-24T00:00:00.000Z", "response": { "httpStatus": 200, "durationMs": 1.0 } }',
      '{"triggerId":"trg_escaped","connectorId":"conn_x","action":"queued","status":"ok","error":"\\u0041\\u0042\\u0043","createdAt":"2026-05-24T00:01:00.000Z"}',
      '{"triggerId":"trg_numkey","connectorId":"conn_x","action":"queued","status":"ok","request":{"method":"POST","path":"/w","query":{"b":"2","0":"1"}},"createdAt":"2026-05-24T00:02:00.000Z"}',
    ];
    actualFs.writeFileSync(fpNonCanonical, nonCanonicalRawLines.join('\n') + '\n', { mode: 0o600 });
    const parsedReference = nonCanonicalRawLines.map(line => JSON.parse(line) as TriggerLogEntry);

    for (const q of ['"status":"ok"', '"durationms":1', 'abc', '\\u0041', '"0":"1","b":"2"', '"status": "ok"']) {
      const actualIds = queryTriggerLogs({ query: q }, dirNonCanonical).logs.map(e => e.triggerId);
      const qNorm = q.trim().toLowerCase();
      const expectedIds = parsedReference
        .filter(e => JSON.stringify(e).toLowerCase().includes(qNorm))
        .reverse()
        .map(e => e.triggerId);
      expect(actualIds).toEqual(expectedIds);
    }
  });

  it('sets 0600 permissions on first write and avoids redundant mkdirSync/chmodSync on subsequent appends, while keeping cache hot', () => {
    const dir = makeTempDir();
    const fp = join(dir, 'trigger-logs.jsonl');

    // First write creates file with 0600
    appendTriggerLog(makeEntry({ triggerId: 'trg_first', createdAt: '2026-05-24T00:00:00.000Z' }), dir);
    expect(actualFs.statSync(fp).mode & 0o777).toBe(0o600);
    expect(fs.mkdirSync).toHaveBeenCalledTimes(1);
    expect(fs.chmodSync).toHaveBeenCalledTimes(1);

    // Warm the read cache
    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['trg_first']);

    vi.mocked(fs.mkdirSync).mockClear();
    vi.mocked(fs.chmodSync).mockClear();
    const parseSpy = vi.spyOn(JSON, 'parse');

    // Subsequent appends skip mkdirSync & chmodSync and synchronously advance hot cache
    const mutableEntry = makeEntry({ triggerId: 'trg_second', error: 'original', createdAt: '2026-05-24T00:01:00.000Z' });
    appendTriggerLog(mutableEntry, dir);
    mutableEntry.error = 'mutated-by-caller';
    for (let i = 3; i <= 10; i++) {
      appendTriggerLog(makeEntry({
        triggerId: `trg_${i}`,
        createdAt: new Date(Date.parse('2026-05-24T00:00:00.000Z') + i * 1000).toISOString(),
      }), dir);
    }

    expect(fs.mkdirSync).not.toHaveBeenCalled();
    expect(fs.chmodSync).not.toHaveBeenCalled();
    expect(actualFs.statSync(fp).mode & 0o777).toBe(0o600);

    // Cache stayed synchronized without re-opening or reparsing
    vi.mocked(fs.openSync).mockClear();
    const logs = listTriggerLogs({ limit: 20 }, dir);
    expect(logs).toHaveLength(10);
    expect(logs[0].triggerId).toBe('trg_10');
    expect(logs.find(e => e.triggerId === 'trg_second')?.error).toBe('original');
    expect(parseSpy).not.toHaveBeenCalled();
    expect(fs.openSync).not.toHaveBeenCalled();

    // If file is deleted externally, next append transparently recreates with 0600
    actualFs.unlinkSync(fp);
    vi.mocked(fs.mkdirSync).mockClear();
    vi.mocked(fs.chmodSync).mockClear();

    appendTriggerLog(makeEntry({ triggerId: 'trg_recreated', createdAt: '2026-05-24T00:10:00.000Z' }), dir);
    expect(actualFs.statSync(fp).mode & 0o777).toBe(0o600);
    expect(fs.chmodSync).toHaveBeenCalledTimes(1);
    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['trg_recreated']);

    // If file is replaced externally with permissive mode (0644), next append tightens back to 0600
    if (process.platform !== 'win32') {
      actualFs.chmodSync(fp, 0o644);
      vi.mocked(fs.chmodSync).mockClear();
      appendTriggerLog(makeEntry({ triggerId: 'trg_tightened', createdAt: '2026-05-24T00:11:00.000Z' }), dir);
      expect(actualFs.statSync(fp).mode & 0o777).toBe(0o600);
      expect(fs.chmodSync).toHaveBeenCalledTimes(1);
    }
  });

  it('prunes by connector retention using cached canonical lines without re-stringifying and refreshes cache atomically', () => {
    const dir = makeTempDir();
    const fp = join(dir, 'trigger-logs.jsonl');
    const records: TriggerLogEntry[] = [
      makeEntry({ triggerId: 'a_old', connectorId: 'conn_a', createdAt: '2026-05-01T00:00:00.000Z' }),
      makeEntry({ triggerId: 'b_keep', connectorId: 'conn_b', createdAt: '2026-05-01T00:00:00.000Z' }),
      makeEntry({ triggerId: 'a_keep', connectorId: 'conn_a', createdAt: '2026-05-29T00:00:00.000Z' }),
    ];
    for (const r of records) appendTriggerLog(r, dir);

    // Warm cache
    expect(listTriggerLogs({}, dir)).toHaveLength(3);

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const parseSpy = vi.spyOn(JSON, 'parse');

    const res = pruneTriggerLogsByConnectorRetention(
      { conn_a: 14, conn_b: 60 },
      { now: '2026-05-30T00:00:00.000Z' },
      dir,
    );
    expect(res).toEqual({ before: 3, after: 2, deleted: 1 });
    expect(stringifySpy).not.toHaveBeenCalled();
    expect(parseSpy).not.toHaveBeenCalled();
    expect(actualFs.statSync(fp).mode & 0o777).toBe(0o600);

    // Subsequent read hits refreshed cache immediately without re-opening or reparsing
    vi.mocked(fs.openSync).mockClear();
    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['a_keep', 'b_keep']);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(fs.openSync).not.toHaveBeenCalled();

    // Subsequent append after atomic prune does not redundantly chmodSync
    vi.mocked(fs.chmodSync).mockClear();
    appendTriggerLog(makeEntry({ triggerId: 'a_after_prune', createdAt: '2026-05-30T00:01:00.000Z' }), dir);
    expect(fs.chmodSync).not.toHaveBeenCalled();
    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['a_after_prune', 'a_keep', 'b_keep']);

    // Manual pruneTriggerLogs also refreshes cache cleanly
    const manualPrune = pruneTriggerLogs({ maxEntries: 1 }, dir);
    expect(manualPrune).toEqual({ before: 3, after: 1, deleted: 2 });
    vi.mocked(fs.openSync).mockClear();
    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['a_after_prune']);
    expect(fs.openSync).not.toHaveBeenCalled();
  });

  it('guards pruneTriggerLogsByConnectorRetention against re-entrant execution on the same file', () => {
    const dir = makeTempDir();
    appendTriggerLog(makeEntry({ triggerId: 'old', connectorId: 'conn_a', createdAt: '2026-05-01T00:00:00.000Z' }), dir);
    appendTriggerLog(makeEntry({ triggerId: 'new', connectorId: 'conn_a', createdAt: '2026-05-29T00:00:00.000Z' }), dir);

    let nestedResult: ReturnType<typeof pruneTriggerLogsByConnectorRetention> | undefined;
    let triggered = false;
    vi.mocked(fs.mkdirSync).mockImplementation((...args) => {
      if (!triggered) {
        triggered = true;
        nestedResult = pruneTriggerLogsByConnectorRetention(
          { conn_a: 14 },
          { now: '2026-05-30T00:00:00.000Z' },
          dir,
        );
      }
      return actualFs.mkdirSync(...args);
    });

    const outer = pruneTriggerLogsByConnectorRetention(
      { conn_a: 14 },
      { now: '2026-05-30T00:00:00.000Z' },
      dir,
    );
    expect(triggered).toBe(true);
    expect(nestedResult).toEqual({ before: 0, after: 0, deleted: 0 });
    expect(outer).toEqual({ before: 2, after: 1, deleted: 1 });
    expect(listTriggerLogs({}, dir).map(e => e.triggerId)).toEqual(['new']);
  });
});
