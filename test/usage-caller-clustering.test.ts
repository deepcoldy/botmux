import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleUsageAnalyticsApi } from '../src/dashboard/usage-analytics-api.js';
import { queryUsageLedger, validateUsageQuery } from '../src/services/usage-analytics.js';
import { createLocalUsageCallerResolver } from '../src/services/usage-caller-resolver.js';

let root: string;
let ledgerDir: string;
let dataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-usage-caller-'));
  ledgerDir = join(root, 'usage');
  dataDir = join(root, 'data');
  mkdirSync(ledgerDir, { recursive: true });
  mkdirSync(join(dataDir, 'person-directory'), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const query = { from: '2026-11-09T16:00:00.000Z', to: '2026-11-11T16:00:00.000Z', timeZone: 'Asia/Shanghai' };

function writeLedger(day: string, records: unknown[]): void {
  writeFileSync(join(ledgerDir, `usage-${day}.jsonl`), records.map(r => JSON.stringify(r)).join('\n') + '\n');
}

function record(overrides: Record<string, unknown> = {}) {
  return {
    v: 2,
    inputTokenSemantics: 'uncached',
    recordId: 'r1',
    ts: '2026-11-10T10:00:00Z',
    larkAppId: 'cli_bot_a',
    model: 'gemini-4-neon',
    sessionId: 'sess-1',
    title: 'Session 1',
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 30,
    cacheCreateTokens: 40,
    totalInputTokens: 10,
    totalOutputTokens: 20,
    ...overrides,
  };
}

describe('usage caller resolver and cross-bot clustering', () => {
  it('clusters cross-bot open_ids into one union_id person, resolves freshest display name, and refreshes on mtime change', () => {
    writeFileSync(join(dataDir, 'person-directory', 'ou_alice_a.json'), JSON.stringify({ unionId: 'on_alice', appId: 'cli_bot_a' }));
    writeFileSync(join(dataDir, 'person-directory', 'ou_alice_b.json'), JSON.stringify({ unionId: 'on_alice', appId: 'cli_bot_b' }));
    const idFileA = join(dataDir, 'identities-cli_bot_a.json');
    writeFileSync(idFileA, JSON.stringify([
      { openId: 'ou_alice_a', name: 'Alice Old', email: 'alice@secret.test', updatedAt: 100 },
      { openId: 'ou_bob_a', name: 'Bob', updatedAt: 100 },
    ]));
    writeFileSync(join(dataDir, 'identities-cli_bot_b.json'), JSON.stringify([
      { openId: 'ou_alice_b', name: 'Alice Latest', updatedAt: 200 },
    ]));

    const resolve = createLocalUsageCallerResolver({ dataDir });
    expect(resolve('cli_bot_a', 'ou_alice_a')).toEqual({ id: 'on_alice', name: 'Alice Latest', openId: 'ou_alice_a' });
    expect(resolve('cli_bot_b', 'ou_alice_b')).toEqual({ id: 'on_alice', name: 'Alice Latest', openId: 'ou_alice_b' });
    expect(resolve('cli_bot_a', 'ou_bob_a')).toEqual({ id: 'ou_bob_a', name: 'Bob', openId: 'ou_bob_a' });
    expect(resolve('cli_bot_a', '../etc/passwd')).toEqual({ id: '../etc/passwd', name: '', openId: '../etc/passwd' });

    // Updating identities file with a newer mtime refreshes display names without recreating the resolver.
    writeFileSync(idFileA, JSON.stringify([
      { openId: 'ou_bob_a', name: 'Bob Renamed', updatedAt: 300 },
    ]));
    const future = new Date(Date.now() + 5000);
    utimesSync(idFileA, future, future);
    expect(resolve('cli_bot_a', 'ou_bob_a')).toEqual({ id: 'ou_bob_a', name: 'Bob Renamed', openId: 'ou_bob_a' });
  });

  it('merges cross-bot person usage, attributes group-session primary caller by highest tokens, and filters by unionId or raw openId', async () => {
    writeFileSync(join(dataDir, 'person-directory', 'ou_alice_a.json'), JSON.stringify({ unionId: 'on_alice', appId: 'cli_bot_a' }));
    writeFileSync(join(dataDir, 'person-directory', 'ou_alice_b.json'), JSON.stringify({ unionId: 'on_alice', appId: 'cli_bot_b' }));
    writeFileSync(join(dataDir, 'identities-cli_bot_a.json'), JSON.stringify([
      { openId: 'ou_alice_a', name: 'Alice', updatedAt: 100 },
      { openId: 'ou_bob_a', name: 'Bob', updatedAt: 100 },
    ]));
    writeFileSync(join(dataDir, 'identities-cli_bot_b.json'), JSON.stringify([
      { openId: 'ou_alice_b', name: 'Alice', updatedAt: 100 },
    ]));

    writeLedger('2026-11-10', [
      // Multi-participant group session: Bob starts with 100 tokens, Alice spends 500 tokens later -> Alice is primary caller.
      record({ recordId: 'g1', sessionId: 'sess-group', title: 'Group Chat', larkAppId: 'cli_bot_a', callerOpenId: 'ou_bob_a', inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
      record({ recordId: 'g2', sessionId: 'sess-group', title: 'Group Chat', larkAppId: 'cli_bot_a', callerOpenId: 'ou_alice_a', inputTokens: 500, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, ts: '2026-11-10T10:05:00Z' }),
      // Same person Alice on another bot (different app-scoped open_id + stray whitespace) -> clustered into on_alice.
      record({ recordId: 'b1', sessionId: 'sess-b', title: 'Bot B Chat', larkAppId: ' cli_bot_b ', model: ' gemini-4-neon ', callerOpenId: ' ou_alice_b ', inputTokens: 300, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, ts: '2026-11-10T11:00:00Z' }),
      // Unattributed legacy record.
      record({ recordId: 'u1', sessionId: 'sess-legacy', title: 'Legacy', larkAppId: 'cli_bot_a', inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }),
    ]);

    const resolveCaller = createLocalUsageCallerResolver({ dataDir });
    const all = await queryUsageLedger(query, { ledgerDir, resolveCaller });

    // Model whitespace was normalized into a single cluster.
    expect(all.models.map(m => [m.id, m.totalTokens])).toEqual([['gemini-4-neon', 950]]);

    // Alice's two cross-bot open_ids merged into one natural person cluster.
    expect(all.callers?.map(c => ({
      id: c.id, name: c.name, openIds: c.openIds, totalTokens: c.totalTokens, sessionCount: c.sessionCount, botCount: c.botCount,
    }))).toEqual([
      { id: 'on_alice', name: 'Alice', openIds: ['ou_alice_a', 'ou_alice_b'], totalTokens: 800, sessionCount: 2, botCount: 2 },
      { id: 'ou_bob_a', name: 'Bob', openIds: ['ou_bob_a'], totalTokens: 100, sessionCount: 1, botCount: 1 },
      { id: '', name: '', openIds: [], totalTokens: 50, sessionCount: 1, botCount: 1 },
    ]);

    // Group session primary caller is Alice (500 > 100) with callerCount = 2.
    const groupSession = all.sessions.find(s => s.id === 'sess-group')!;
    expect(groupSession.primaryCallerId).toBe('on_alice');
    expect(groupSession.primaryCallerName).toBe('Alice');
    expect(groupSession.callerCount).toBe(2);
    expect(groupSession.lastActiveAt).toBe('2026-11-10T10:05:00.000Z');

    // Filtering by clustered unionId returns both of Alice's cross-bot sessions while keeping options.callers complete.
    const byUnion = await queryUsageLedger({ ...query, caller: 'on_alice' }, { ledgerDir, resolveCaller });
    expect(byUnion.summary.totalTokens).toBe(800);
    expect(byUnion.sessions).toHaveLength(2);
    expect(byUnion.options.callers).toEqual([
      { id: 'on_alice', name: 'Alice' },
      { id: 'ou_bob_a', name: 'Bob' },
    ]);

    // Filtering by a raw app-scoped openId still matches that specific openId.
    const byRawOpenId = await queryUsageLedger({ ...query, caller: 'ou_alice_b' }, { ledgerDir, resolveCaller });
    expect(byRawOpenId.summary.totalTokens).toBe(300);
  });

  it('rejects control characters in caller filter and forwards caller query param in API handler', async () => {
    expect(() => validateUsageQuery({ ...query, caller: 'ou_bad\nline' })).toThrow('usage_invalid_filter');
    const url = new URL('http://localhost/api/usage/summary?from=2026-11-10T00:00:00Z&to=2026-11-11T00:00:00Z&timeZone=Asia/Shanghai&caller=on_alice');
    const mockQuery = vi.fn().mockResolvedValue({ summary: { totalTokens: 42 } });
    const res = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() } as any;
    await handleUsageAnalyticsApi({ method: 'GET' } as any, res, url, { canManageHost: true, query: mockQuery });
    expect(mockQuery).toHaveBeenCalledWith({
      from: '2026-11-10T00:00:00Z',
      to: '2026-11-11T00:00:00Z',
      timeZone: 'Asia/Shanghai',
      caller: 'on_alice',
    });
  });
});
