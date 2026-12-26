/** Unit coverage for the opt-in compact projection, filters and activity-ranked limit
 *  on GET /api/sessions. Default (no new params) behaviour is covered by the
 *  route integration test; these tests pin the pure selection logic and the
 *  privacy allow-list. */
import { describe, expect, it } from 'vitest';
import {
  COMPACT_SESSION_FIELDS,
  COMPACT_SESSION_LIMIT_MAX,
  MAX_BOT_APP_ID_FILTER_TOKENS,
  MAX_STATUS_FILTER_TOKENS,
  compactSessionRows,
  filterSessionRows,
  parseSessionListQuery,
  selectTopSessions,
  sessionActivityTime,
  sessionStatusTier,
} from '../src/dashboard/session-compact.js';
import {
  PRIVATE_SESSION_FIELDS,
  WORKBENCH_PRIVATE_SESSION_FIELDS,
  projectSessionsForAudience,
} from '../src/dashboard/public-redact.js';

function params(search: string): URLSearchParams {
  return new URLSearchParams(search);
}

describe('parseSessionListQuery', () => {
  it('leaves every opt-in feature off when no parameters are supplied', () => {
    expect(parseSessionListQuery(params(''))).toEqual({
      compact: false,
      limit: null,
      statuses: null,
      botAppIds: null,
    });
  });

  it('accepts compact=1 and compact=true (case-insensitive) but not other truthy-looking values', () => {
    expect(parseSessionListQuery(params('compact=1')).compact).toBe(true);
    expect(parseSessionListQuery(params('compact=true')).compact).toBe(true);
    expect(parseSessionListQuery(params('compact=TRUE')).compact).toBe(true);
    expect(parseSessionListQuery(params('compact=0')).compact).toBe(false);
    expect(parseSessionListQuery(params('compact=false')).compact).toBe(false);
    expect(parseSessionListQuery(params('compact=yes')).compact).toBe(false);
  });

  it('parses positive integer limits and clamps over-cap values', () => {
    expect(parseSessionListQuery(params('limit=1')).limit).toBe(1);
    expect(parseSessionListQuery(params('limit= 500 ')).limit).toBe(500);
    expect(parseSessionListQuery(params(`limit=${COMPACT_SESSION_LIMIT_MAX + 1}`)).limit)
      .toBe(COMPACT_SESSION_LIMIT_MAX);
    expect(parseSessionListQuery(params('limit=99999999999999999999999')).limit).toBeNull();
  });

  it('ignores invalid limits instead of throwing or producing an empty page', () => {
    for (const raw of ['0', '-1', 'abc', '1.5', 'true', '', '  ']) {
      expect(parseSessionListQuery(params(`limit=${encodeURIComponent(raw)}`)).limit, raw).toBeNull();
    }
  });

  it('accepts comma-separated and repeated status values, lower-cased and trimmed', () => {
    const query = parseSessionListQuery(params('status=working,closed&status= Idle '));
    expect(query.statuses).toEqual(new Set(['working', 'closed', 'idle']));
  });

  it('accepts comma-separated and repeated botAppId values without lower-casing ids', () => {
    const query = parseSessionListQuery(params('botAppId=cli_AAA,cli_BBB&botAppId=cli_CCC'));
    expect(query.botAppIds).toEqual(new Set(['cli_AAA', 'cli_BBB', 'cli_CCC']));
  });

  it('treats empty filter values as absent', () => {
    expect(parseSessionListQuery(params('status=,,,')).statuses).toBeNull();
    expect(parseSessionListQuery(params('botAppId=')).botAppIds).toBeNull();
  });

  it('rejects oversized filter lists and tokens', () => {
    const statuses = Array.from({ length: MAX_STATUS_FILTER_TOKENS + 1 }, (_, i) => `s${i}`).join(',');
    expect(() => parseSessionListQuery(params(`status=${statuses}`))).toThrow('invalid_session_filter');

    const appIds = Array.from({ length: MAX_BOT_APP_ID_FILTER_TOKENS + 1 }, (_, i) => `cli_${i}`).join(',');
    expect(() => parseSessionListQuery(params(`botAppId=${appIds}`))).toThrow('invalid_session_filter');

    expect(() => parseSessionListQuery(params(`status=${'a'.repeat(129)}`))).toThrow('invalid_session_filter');
  });
});

describe('filterSessionRows', () => {
  const rows = [
    { sessionId: 'w', status: 'working', larkAppId: 'cli_a' },
    { sessionId: 'i', status: 'idle', larkAppId: 'cli_a' },
    { sessionId: 'c', status: 'closed', larkAppId: 'cli_b' },
    { sessionId: 'd', status: 'dormant', larkAppId: 'cli_b' },
  ];

  it('returns the same array reference when no filter is present (legacy identity)', () => {
    const query = parseSessionListQuery(params(''));
    expect(filterSessionRows(rows, query)).toBe(rows);
  });

  it('filters by exact status and coarse aliases', () => {
    const closed = filterSessionRows(rows, parseSessionListQuery(params('status=closed')));
    expect(closed.map(r => r.sessionId)).toEqual(['c']);

    const sleeping = filterSessionRows(rows, parseSessionListQuery(params('status=sleeping')));
    expect(sleeping.map(r => r.sessionId)).toEqual(['d']);

    const workingFamily = filterSessionRows(
      [{ sessionId: 'a', status: 'active' }, { sessionId: 's', status: 'starting' }],
      parseSessionListQuery(params('status=working')),
    );
    expect(workingFamily.map(r => r.sessionId)).toEqual(['a', 's']);

    const errorFamily = filterSessionRows(
      [{ sessionId: 'x', status: 'interrupted' }, { sessionId: 'y', status: 'stalled' }],
      parseSessionListQuery(params('status=error')),
    );
    expect(errorFamily.map(r => r.sessionId)).toEqual(['x', 'y']);
  });

  it('treats waiting evidence as a waiting match even when status is busy', () => {
    const busyWaiting = [{ sessionId: 'w', status: 'working', waiting: { reason: 'tool', sinceMs: 1 } }];
    expect(filterSessionRows(busyWaiting, parseSessionListQuery(params('status=waiting'))).map(r => r.sessionId))
      .toEqual(['w']);
  });

  it('matches the queued pool marker as a status filter', () => {
    const rows = [
      { sessionId: 'q', status: 'idle', queued: true },
      { sessionId: 'i', status: 'idle' },
    ];
    expect(filterSessionRows(rows, parseSessionListQuery(params('status=queued'))).map(r => r.sessionId))
      .toEqual(['q']);
  });

  it('ORs statuses within one parameter and ANDs status with botAppId', () => {
    const query = parseSessionListQuery(params('status=closed,dormant&botAppId=cli_b'));
    expect(filterSessionRows(rows, query).map(r => r.sessionId)).toEqual(['c', 'd']);
    const onlyApp = parseSessionListQuery(params('botAppId=cli_a'));
    expect(filterSessionRows(rows, onlyApp).map(r => r.sessionId)).toEqual(['w', 'i']);
  });

  it('matches an unknown status token literally (no rows when absent)', () => {
    expect(filterSessionRows(rows, parseSessionListQuery(params('status=ghost')))).toEqual([]);
  });

  it('does not treat inherited object properties as status aliases', () => {
    for (const token of ['constructor', 'toString', '__proto__']) {
      const query = parseSessionListQuery(params(`status=${token}`));
      expect(() => filterSessionRows(rows, query)).not.toThrow();
      expect(filterSessionRows(rows, query)).toEqual([]);
    }
    expect(sessionStatusTier({ status: 'constructor' }))
      .toBeGreaterThan(sessionStatusTier({ status: 'idle' }));
    expect(sessionStatusTier({ status: 'constructor' }))
      .toBeLessThan(sessionStatusTier({ status: 'closed' }));
  });
});

describe('activity ordering', () => {
  it('ranks status tiers before recency and falls back through activity timestamps', () => {
    const rows = [
      { sessionId: 'closed-new', status: 'closed', lastActivityAt: 900, lastMessageAt: 900, spawnedAt: 1 },
      { sessionId: 'dormant-new', status: 'dormant', lastMessageAt: 800, spawnedAt: 1 },
      { sessionId: 'idle-old', status: 'idle', lastMessageAt: 300, spawnedAt: 1 },
      { sessionId: 'working-old', status: 'working', lastMessageAt: 100, spawnedAt: 1 },
      { sessionId: 'working-new', status: 'working', lastActivityAt: 1_000, lastMessageAt: 100, spawnedAt: 1 },
      { sessionId: 'error-row', status: 'interrupted', lastMessageAt: 500, spawnedAt: 1 },
      { sessionId: 'spawn-only', status: 'dormant', spawnedAt: 700 },
    ];
    const { sessions } = selectTopSessions(rows, 100);
    expect(sessions.map(r => r.sessionId)).toEqual([
      'working-new', // tier 0, lastActivityAt wins over lastMessageAt
      'working-old',
      'idle-old',     // tier 1
      'error-row',    // tier 2
      'dormant-new',  // tier 3, lastMessageAt 800
      'spawn-only',   // tier 3, spawnedAt fallback 700
      'closed-new',   // tier 4
    ]);
    expect(sessionActivityTime({ lastActivityAt: 1, lastMessageAt: 2 })).toBe(1);
    expect(sessionActivityTime({ lastMessageAt: 2, spawnedAt: 3 })).toBe(2);
    expect(sessionActivityTime({ spawnedAt: 3 })).toBe(3);
    expect(sessionActivityTime({})).toBe(0);
    expect(sessionStatusTier({ status: 'wecom-unknown' }))
      .toBeGreaterThan(sessionStatusTier({ status: 'idle' }));
    expect(sessionStatusTier({ status: 'wecom-unknown' }))
      .toBeLessThan(sessionStatusTier({ status: 'closed' }));
  });

  it('ranks working rows with waiting evidence in the waiting tier', () => {
    const rows = [
      { sessionId: 'busy-waiting', status: 'working', lastMessageAt: 200, waiting: { reason: 'tool' } },
      { sessionId: 'still-working', status: 'working', lastMessageAt: 100 },
    ];
    expect(sessionStatusTier(rows[0]))
      .toBeGreaterThan(sessionStatusTier(rows[1]));
    expect(selectTopSessions(rows, 10).sessions.map(r => r.sessionId))
      .toEqual(['still-working', 'busy-waiting']);
  });

  it('keeps starting sessions in the active tier even with cli_start waiting evidence', () => {
    const rows = [
      {
        sessionId: 'starting', status: 'starting', lastMessageAt: 100,
        waiting: { reason: 'cli_start' },
      },
      { sessionId: 'idle-newer', status: 'idle', lastMessageAt: 200 },
    ];
    expect(sessionStatusTier(rows[0]))
      .toBeLessThan(sessionStatusTier(rows[1]));
    expect(selectTopSessions(rows, 10).sessions.map(r => r.sessionId))
      .toEqual(['starting', 'idle-newer']);
  });

  it('uses sessionId as a deterministic tie-break for equal timestamps', () => {
    const rows = [
      { sessionId: 'b', status: 'idle', lastMessageAt: 10 },
      { sessionId: 'a', status: 'idle', lastMessageAt: 10 },
    ];
    expect(selectTopSessions(rows, 10).sessions.map(r => r.sessionId)).toEqual(['a', 'b']);
  });

  it('truncates after sorting and reports exact total/truncated', () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({
      sessionId: `s${i}`,
      status: 'closed',
      lastMessageAt: i,
    }));
    const page = selectTopSessions(rows, 3);
    expect(page.sessions.map(r => r.sessionId)).toEqual(['s6', 's5', 's4']);
    expect(page.total).toBe(7);
    expect(page.truncated).toBe(true);
    expect(rows).toHaveLength(7); // input untouched

    const full = selectTopSessions(rows, 7);
    expect(full.truncated).toBe(false);
    expect(full.total).toBe(7);
    expect(full.sessions).toHaveLength(7);
  });
});

describe('compactSessionRows', () => {
  const heavyRow = {
    sessionId: 's1',
    title: 'T',
    status: 'working',
    larkAppId: 'cli_a',
    botName: 'Bot',
    botAvatarUrl: 'https://example.test/a.png',
    chatId: 'oc_1',
    chatType: 'group',
    chatDisplayName: 'Group',
    threadId: 'omt_1',
    rootMessageId: 'om_1',
    scope: 'thread',
    cliId: 'codex',
    lastActivityAt: 1,
    lastMessageAt: 2,
    spawnedAt: 3,
    closedAt: 4,
    feishuChatLink: 'https://applink.example.test/chat',
    feishuThreadLink: 'https://applink.example.test/thread',
    previewTaskTitle: 'Task',
    previewBotState: 'replied',
    waiting: { reason: 'tool', sinceMs: 1, observedAtMs: 2, elapsedSeconds: 0 },
    queued: false,
    pendingRepo: false,
    snapshotStale: false,
    provider: 'lark',
    // Large / sensitive structures that must never survive compact:
    replyTargets: { om_1: { id: 'rt' } },
    turnReplyContexts: [{ id: 'ctx', content: 'secret routing context' }],
    codexAppDispatchLedger: [{ content: 'dispatch payload' }],
    previewUserText: 'short user',
    previewBotText: 'short bot',
    previewUserFullText: 'x'.repeat(4000),
    previewBotFullText: 'y'.repeat(4000),
    tokenUsage: { input: 1, output: 2, total: 3 },
    contextUsage: { promptTokens: 999 },
    openTodos: { total: 1, done: 0, remaining: 1, hasInProgress: true, items: [{ status: 'pending', text: 'secret todo text' }] },
    workspace: { rootPath: '/srv/repo', displayName: 'repo' },
    gitBranch: 'feature/secret',
    riffAccessUrl: 'https://riff.example.test/write-capability',
    lastTurn: { turnId: 't', outcome: 'delivered', at: 1, summary: 'final reply text' },
  };

  it('keeps only the whitelist fields and drops every large object/transcript field', () => {
    const [compact] = compactSessionRows([heavyRow], 'management');
    for (const key of Object.keys(compact)) {
      expect(COMPACT_SESSION_FIELDS).toContain(key);
    }
    for (const dropped of [
      'replyTargets', 'turnReplyContexts', 'codexAppDispatchLedger',
      'previewUserFullText', 'previewBotFullText', 'tokenUsage', 'contextUsage',
      'openTodos', 'workspace', 'gitBranch', 'riffAccessUrl', 'lastTurn',
      'previewUserText', 'previewBotText',
    ]) {
      expect(compact).not.toHaveProperty(dropped);
    }
    expect(compact).toMatchObject({ sessionId: 's1', status: 'working', waiting: heavyRow.waiting });
  });

  it('omits undefined values but keeps explicit nulls', () => {
    const [compact] = compactSessionRows([{
      sessionId: 's2', title: undefined, previewTaskTitle: null, queued: undefined,
    }], 'management');
    expect(compact).not.toHaveProperty('title');
    expect(compact).toHaveProperty('previewTaskTitle', null);
    expect(compact).not.toHaveProperty('queued');
  });

  it('never names a credential or large field in the whitelist itself', () => {
    for (const forbidden of [
      'riffAccessUrl', 'replyTargets', 'turnReplyContexts', 'codexAppDispatchLedger',
      'previewUserFullText', 'previewBotFullText', 'tokenUsage', 'contextUsage',
      'openTodos', 'workspace', 'gitBranch', 'lastTurn',
    ]) {
      expect(COMPACT_SESSION_FIELDS).not.toContain(forbidden);
    }
  });
});

describe('compact audience privacy boundary', () => {
  const sensitiveRow = {
    sessionId: 's1',
    status: 'idle',
    chatId: 'oc_1',
    ...Object.fromEntries([...PRIVATE_SESSION_FIELDS].map(key => [key, `private:${key}`])),
    ...Object.fromEntries([...WORKBENCH_PRIVATE_SESSION_FIELDS].map(key => [key, `workbench-private:${key}`])),
    previewTaskTitle: 'task title',
    previewUserText: 'user snippet',
    previewBotText: 'bot snippet',
  };

  it('strips every anonymous-private field even before upstream projection', () => {
    const [compact] = compactSessionRows([sensitiveRow], 'anonymous');
    for (const key of Object.keys(compact)) {
      expect(PRIVATE_SESSION_FIELDS.has(key)).toBe(false);
      expect(key.startsWith('preview')).toBe(false);
      expect(WORKBENCH_PRIVATE_SESSION_FIELDS.has(key)).toBe(false);
    }
    expect(compact).not.toHaveProperty('previewTaskTitle');
    expect(compact).not.toHaveProperty('previewBotState');
    expect(compact).not.toHaveProperty('riffAccessUrl');
    // Non-preview display fields still survive.
    expect(compact).toMatchObject({ sessionId: 's1', status: 'idle', chatId: 'oc_1' });
  });

  it('keeps authenticated Workbench display fields but never the riff write credential', () => {
    const [compact] = compactSessionRows([sensitiveRow], 'workbench');
    expect(compact).toHaveProperty('previewTaskTitle', 'task title');
    expect(compact).toHaveProperty('previewBotState'); // present via PRIVATE set value
    for (const key of Object.keys(compact)) {
      expect(WORKBENCH_PRIVATE_SESSION_FIELDS.has(key)).toBe(false);
    }
    expect(compact).not.toHaveProperty('riffAccessUrl');
  });

  it('leaves the full management allow-list intact', () => {
    const [compact] = compactSessionRows([sensitiveRow], 'management');
    expect(compact).toHaveProperty('previewTaskTitle', 'task title');
    expect(compact).toHaveProperty('previewBotState');
    expect(compact).not.toHaveProperty('riffAccessUrl'); // not whitelisted regardless of audience
  });

  it('composes with projectSessionsForAudience without reopening any field', () => {
    for (const audience of ['management', 'workbench', 'anonymous'] as const) {
      const projected = projectSessionsForAudience([sensitiveRow], audience)[0] as Record<string, unknown>;
      const [compact] = compactSessionRows([projected], audience);
      for (const key of Object.keys(compact)) {
        if (audience === 'anonymous') {
          expect(PRIVATE_SESSION_FIELDS.has(key), `anon ${key}`).toBe(false);
          expect(key.startsWith('preview'), `anon prefix ${key}`).toBe(false);
        }
        if (audience === 'workbench') {
          expect(WORKBENCH_PRIVATE_SESSION_FIELDS.has(key), `workbench ${key}`).toBe(false);
        }
      }
    }
  });
});
