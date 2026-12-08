import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  OBSERVE_SCHEMA_VERSION,
  normalizeSessionRow,
  type RawSessionRow,
} from '../src/services/session-observe.js';
import type { ObserveSession } from '../src/services/session-observe.js';
import type { ObserveFetchQuery } from '../src/services/session-observe-fetch-implementation.js';

expectTypeOf<ObserveSession['backend']['adopted']>().toEqualTypeOf<boolean | 'unknown'>();
expectTypeOf<ObserveSession['parkedOrSuspended']>().toEqualTypeOf<boolean | 'unknown'>();
expectTypeOf<ObserveSession['closed']>().toEqualTypeOf<boolean | 'unknown'>();
expectTypeOf<keyof ObserveFetchQuery>().toEqualTypeOf<'larkAppId' | 'includeRaw' | 'includeTask' | 'activeWithinMs'>();

const OBSERVED_AT = 1_700_000_000_000;

function makeRow(overrides: Partial<RawSessionRow>): RawSessionRow {
  return {
    sessionId: 's_1',
    larkAppId: 'cli_app_1',
    chatId: 'oc_1',
    rootMessageId: 'om_1',
    scope: 'thread',
    botName: 'bot-x',
    cliId: 'codex',
    runtimeId: 'codex',
    runtimeDisplayName: 'Codex',
    cliVersion: '1.0.0',
    backendType: 'pty',
    workerPid: 1234,
    adopt: false,
    status: 'idle',
    queued: false,
    workingDir: '/tmp/repo',
    lastMessageAt: OBSERVED_AT - 5_000,
    feishuChatLink: 'https://feishu/oc_1',
    ...overrides,
  };
}

describe('session-observe normalizer', () => {
  it('keeps the live background task count independently of an idle main turn', () => {
    const row = makeRow({ status: 'idle', backgroundTaskCount: 2 });
    expect(normalizeSessionRow(row, { observedAt: OBSERVED_AT })).toMatchObject({ turn: 'idle', backgroundTaskCount: 2 });
    expect(normalizeSessionRow({ ...row, backgroundTaskCount: 0 }, { observedAt: OBSERVED_AT }).backgroundTaskCount).toBe(0);
    for (const count of [undefined, -1, 1.5, NaN, '2']) {
      expect(normalizeSessionRow({ ...row, backgroundTaskCount: count }, { observedAt: OBSERVED_AT }).backgroundTaskCount).toBeUndefined();
    }
    for (const status of ['dormant', 'closed']) {
      expect(normalizeSessionRow({ ...row, status }, { observedAt: OBSERVED_AT }).backgroundTaskCount).toBeUndefined();
    }
    expect(normalizeSessionRow(row, { observedAt: OBSERVED_AT,
      probe: { status: 'unreachable', source: 'daemon-ipc' } }).backgroundTaskCount).toBeUndefined();
  });

  it('maps a working active row to alive/working, queued=false', () => {
    const observe = normalizeSessionRow(
      makeRow({ status: 'working', queued: false, backendType: 'tmux', workerPid: 42 }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.schemaVersion).toBe(OBSERVE_SCHEMA_VERSION);
    expect(observe.observedAt).toBe(OBSERVED_AT);
    expect(observe.liveness).toBe('alive');
    expect(observe.turn).toBe('working');
    expect(observe.phase).toBe('unknown');
    expect(observe.queued).toBe(false);
    expect(observe.parkedOrSuspended).toBe(false);
    expect(observe.closed).toBe(false);
    expect(observe.backend.type).toBe('tmux');
    expect(observe.backend.workerPid).toBe(42);
    expect(observe.backend.adopted).toBe(false);
    expect(observe.probe).toEqual({ status: 'ok', source: 'daemon-ipc' });
    expect(observe.rawStatus).toBe('working');
    expect(observe.raw).toBeUndefined();
  });

  it.each([undefined, { kind: 'blocked', reason: 'CLI startup failed (exit code 1)', at: OBSERVED_AT }])(
    'does not call a dead CLI working while its diagnostic worker remains alive: %j', attention => {
      const observe = normalizeSessionRow(makeRow({ status: 'interrupted', agentAttention: attention }), {
        observedAt: OBSERVED_AT, includeTask: true,
      });
      expect(observe.schemaVersion).toBe(1);
      expect(observe.turn).toBe('interrupted');
      expect(observe.task).toMatchObject({ kind: 'needs_you', reason: 'interrupted' });
      if (attention) expect(observe.task?.detail).toBe(attention.reason);
    },
  );

  it('maps an idle row to alive/idle', () => {
    const observe = normalizeSessionRow(
      makeRow({ status: 'idle', queued: false }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.liveness).toBe('alive');
    expect(observe.turn).toBe('idle');
  });

  it('maps a starting row to alive/starting (worker up, no screen status yet)', () => {
    const observe = normalizeSessionRow(
      makeRow({ status: 'starting' }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.liveness).toBe('alive');
    expect(observe.turn).toBe('starting');
  });

  it('maps a dormant row (cap-suspend / park / unproven teardown) to not_running/unknown turn', () => {
    const observe = normalizeSessionRow(
      makeRow({ status: 'dormant', workerPid: undefined, backendType: 'tmux' }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.liveness).toBe('not_running');
    expect(observe.turn).toBe('unknown');
    expect(observe.phase).toBe('unknown');
    expect(observe.parkedOrSuspended).toBe(true);
    expect(observe.closed).toBe(false);
    expect(observe.rawStatus).toBe('dormant');
  });

  it('maps a closed row to closed/unknown-turn', () => {
    const observe = normalizeSessionRow(
      makeRow({ status: 'closed' }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.liveness).toBe('closed');
    expect(observe.turn).toBe('unknown');
    expect(observe.closed).toBe(true);
    expect(observe.parkedOrSuspended).toBe(false);
  });

  it('projects a queued (待办) row as not running and parked', () => {
    const observe = normalizeSessionRow(
      makeRow({ status: 'idle', queued: true, pendingRepo: true }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.liveness).toBe('not_running');
    expect(observe.turn).toBe('idle');
    expect(observe.queued).toBe(true);
    expect(observe.pendingRepo).toBe(true);
    expect(observe.parkedOrSuspended).toBe(true);
  });

  it('keeps runtime facts unknown for a future unrecognized status', () => {
    const observe = normalizeSessionRow(
      makeRow({ status: 'paused', queued: undefined, adopt: undefined }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.liveness).toBe('unknown');
    expect(observe.turn).toBe('unknown');
    expect(observe.queued).toBe('unknown');
    expect(observe.closed).toBe('unknown');
    expect(observe.parkedOrSuspended).toBe('unknown');
    expect(observe.backend.adopted).toBe('unknown');
  });

  it('uses positive queue evidence even when status is unrecognized', () => {
    const observe = normalizeSessionRow(
      makeRow({ status: 'paused', queued: true }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.queued).toBe(true);
    expect(observe.liveness).toBe('not_running');
    expect(observe.parkedOrSuspended).toBe(true);
    expect(observe.closed).toBe('unknown');
  });

  it('keeps boolean facts unknown when a successful row omits their evidence', () => {
    const observe = normalizeSessionRow(
      { sessionId: 's_partial' },
      { observedAt: OBSERVED_AT },
    );
    expect(observe.closed).toBe('unknown');
    expect(observe.parkedOrSuspended).toBe('unknown');
    expect(observe.backend.adopted).toBe('unknown');
  });

  it('carries agentAttention / tuiPromptActive / workingDir / lastActivityAt through', () => {
    const observe = normalizeSessionRow(
      makeRow({
        status: 'idle',
        tuiPromptActive: true,
        agentAttention: { kind: 'blocked', reason: 'ci failed', at: OBSERVED_AT - 1_000 },
      }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.tuiPromptActive).toBe(true);
    expect(observe.attention).toEqual({ kind: 'blocked', reason: 'ci failed', at: OBSERVED_AT - 1_000 });
    expect(observe.workingDirectory).toBe('/tmp/repo');
    expect(observe.lastActivityAt).toBe(OBSERVED_AT - 5_000);
  });

  it('carries adopt/adoptCliPid but does not synthesize workerPid when absent', () => {
    const observe = normalizeSessionRow(
      makeRow({ status: 'working', adopt: true, adoptCliPid: 999, workerPid: undefined }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.backend.adopted).toBe(true);
    expect(observe.backend.adoptCliPid).toBe(999);
    expect(observe.backend.workerPid).toBeUndefined();
  });

  it('never surfaces phase other than "unknown"', () => {
    for (const status of ['working', 'idle', 'starting', 'analyzing', 'dormant', 'closed', 'stalled']) {
      const observe = normalizeSessionRow(
        makeRow({ status }),
        { observedAt: OBSERVED_AT },
      );
      expect(observe.phase).toBe('unknown');
    }
  });

  it('honors caller-provided probe status (e.g. not_found for session-level miss)', () => {
    const observe = normalizeSessionRow(
      { sessionId: 's_missing', status: 'working', queued: false, adopt: true },
      {
        observedAt: OBSERVED_AT,
        probe: { status: 'not_found', source: 'daemon-ipc', larkAppId: 'cli_app_1' },
      },
    );
    expect(observe.liveness).toBe('unknown');
    expect(observe.turn).toBe('unknown');
    expect(observe.queued).toBe('unknown');
    expect(observe.backend.adopted).toBe('unknown');
    expect(observe.parkedOrSuspended).toBe('unknown');
    expect(observe.closed).toBe('unknown');
    expect(observe.probe).toEqual({ status: 'not_found', source: 'daemon-ipc', larkAppId: 'cli_app_1' });
    expect(observe.identity.sessionId).toBe('s_missing');
  });

  it('hides realtime state but retains durable identity when the probe is unauthorized', () => {
    const observe = normalizeSessionRow(
      makeRow({
        status: 'working',
        queued: true,
        workerPid: 123,
        adopt: true,
        adoptCliPid: 456,
        pendingRepo: true,
        tuiPromptActive: true,
        agentAttention: { kind: 'blocked', reason: 'stale', at: OBSERVED_AT - 1_000 },
        backendSessionName: 'bot-x-s_1',
        threadId: 'omt_thread_a',
      }),
      {
        observedAt: OBSERVED_AT,
        probe: { status: 'unauthorized', source: 'daemon-ipc' },
        includeRaw: true,
      },
    );
    expect(observe.identity.sessionId).toBe('s_1');
    expect(observe.identity.threadId).toBe('omt_thread_a');
    expect(observe.lastActivityAt).toBe(OBSERVED_AT - 5_000);
    // realtime facts must be unknown/absent
    expect(observe.liveness).toBe('unknown');
    expect(observe.turn).toBe('unknown');
    expect(observe.queued).toBe('unknown');
    expect(observe.closed).toBe('unknown');
    expect(observe.parkedOrSuspended).toBe('unknown');
    expect(observe.backend.adopted).toBe('unknown');
    expect(observe.backend.workerPid).toBeUndefined();
    expect(observe.backend.adoptCliPid).toBeUndefined();
    expect(observe.pendingRepo).toBeUndefined();
    expect(observe.tuiPromptActive).toBeUndefined();
    expect(observe.attention).toBeUndefined();
    expect(observe.rawStatus).toBeUndefined();
    expect(observe.raw).toBeUndefined();
    // durable identity/history must survive probe failure
    expect(observe.cli.id).toBe('codex');
    expect(observe.cli.runtimeId).toBe('codex');
    expect(observe.cli.runtimeDisplayName).toBe('Codex');
    expect(observe.cli.version).toBe('1.0.0');
    expect(observe.backend.type).toBe('pty');
    expect(observe.backend.sessionName).toBe('bot-x-s_1');
    expect(observe.workingDirectory).toBe('/tmp/repo');
  });

  it.each(['unauthorized', 'unreachable', 'not_found', 'daemon_offline'] as const)(
    'retains durable identity for probe=%s while realtime fields become unknown',
    status => {
      const observe = normalizeSessionRow(
        makeRow({
          status: 'working',
          workerPid: 1,
          adopt: true,
          adoptCliPid: 2,
          backendSessionName: 'bot-x-s_1',
        }),
        {
          observedAt: OBSERVED_AT,
          probe: { status, source: 'daemon-ipc' },
        },
      );
      // Realtime always erased under non-ok probe.
      expect(observe.liveness).toBe('unknown');
      expect(observe.turn).toBe('unknown');
      expect(observe.backend.adopted).toBe('unknown');
      expect(observe.backend.workerPid).toBeUndefined();
      expect(observe.backend.adoptCliPid).toBeUndefined();
      // Durable identity/history preserved regardless of the failure reason.
      expect(observe.cli.id).toBe('codex');
      expect(observe.cli.runtimeId).toBe('codex');
      expect(observe.backend.type).toBe('pty');
      expect(observe.backend.sessionName).toBe('bot-x-s_1');
      expect(observe.workingDirectory).toBe('/tmp/repo');
    },
  );

  it('does not treat cliId="unknown" as a real cli identity', () => {
    const observe = normalizeSessionRow(
      makeRow({ cliId: 'unknown' }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.cli.id).toBeUndefined();
    // runtimeId is still surfaced because it reflects the frozen distribution
    expect(observe.cli.runtimeId).toBe('codex');
  });

  it('embeds raw when includeRaw is set (diagnostic seam only)', () => {
    const row = makeRow({ status: 'idle' });
    const observe = normalizeSessionRow(row, { observedAt: OBSERVED_AT, includeRaw: true });
    expect(observe.raw).toBe(row);
  });
});

describe('session-observe context block', () => {
  const measurement = {
    usedTokens: 161_240,
    windowTokens: 1_000_000,
    compactions: 2,
    measuredAt: OBSERVED_AT - 3_000,
    source: 'claude-transcript',
  };

  it('projects the daemon-computed measurement verbatim', () => {
    const observe = normalizeSessionRow(makeRow({ contextUsage: measurement }), { observedAt: OBSERVED_AT });
    expect(observe.context).toEqual(measurement);
  });

  it('keeps an unknown window or compaction count as null, never 0', () => {
    const observe = normalizeSessionRow(
      makeRow({ contextUsage: { ...measurement, windowTokens: null, compactions: null } }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.context).toEqual({ ...measurement, windowTokens: null, compactions: null });
  });

  it('leaves context absent when the row carries no measurement', () => {
    const observe = normalizeSessionRow(makeRow({}), { observedAt: OBSERVED_AT });
    expect('context' in observe).toBe(false);
  });

  it.each([
    ['zero used tokens', { usedTokens: 0 }],
    ['non-finite used tokens', { usedTokens: Number.NaN }],
    ['missing used tokens', { usedTokens: undefined }],
    ['string used tokens', { usedTokens: '161240' }],
    ['missing measuredAt', { measuredAt: undefined }],
    ['empty source', { source: '' }],
  ])('drops the whole block instead of reporting a partial one: %s', (_name, patch) => {
    const observe = normalizeSessionRow(
      makeRow({ contextUsage: { ...measurement, ...patch } }),
      { observedAt: OBSERVED_AT },
    );
    expect('context' in observe).toBe(false);
  });

  it('degrades malformed optional parts to null without dropping the block', () => {
    const observe = normalizeSessionRow(
      makeRow({ contextUsage: { ...measurement, windowTokens: -5, compactions: 1.5 } }),
      { observedAt: OBSERVED_AT },
    );
    expect(observe.context).toEqual({ ...measurement, windowTokens: null, compactions: null });
  });

  it('preserves ratio-only context (usedTokens=0 with valid percentUsed) for Qoder hosted models', () => {
    const ratioOnly = {
      usedTokens: 0,
      windowTokens: null,
      percentUsed: 12,
      compactions: null,
      measuredAt: OBSERVED_AT - 2_000,
      source: 'qoder-jsonl',
    };
    expect(normalizeSessionRow(makeRow({ contextUsage: ratioOnly }), { observedAt: OBSERVED_AT }).context)
      .toEqual(ratioOnly);
    expect(normalizeSessionRow(makeRow({ contextUsage: { ...ratioOnly, percentUsed: 0 } }), { observedAt: OBSERVED_AT }).context)
      .toEqual({ ...ratioOnly, percentUsed: 0 });
    expect(normalizeSessionRow(makeRow({ contextUsage: { ...ratioOnly, percentUsed: 100 } }), { observedAt: OBSERVED_AT }).context)
      .toEqual({ ...ratioOnly, percentUsed: 100 });
  });

  it('strips percentUsed from positive-token observations at the IPC boundary', () => {
    // normalizeContext is the independent daemon-IPC validation boundary: it
    // must enforce the same ratio-only contract as buildContextUsage even when
    // a wire row carries both a positive token count and a valid percent.
    const tokenWithPercent = {
      usedTokens: 32_000,
      windowTokens: 200_000,
      percentUsed: 16,
      compactions: null,
      measuredAt: OBSERVED_AT - 2_000,
      source: 'qoder-jsonl',
    };
    expect(normalizeSessionRow(makeRow({ contextUsage: tokenWithPercent }), { observedAt: OBSERVED_AT }).context)
      .toEqual({
        usedTokens: 32_000,
        windowTokens: 200_000,
        compactions: null,
        measuredAt: OBSERVED_AT - 2_000,
        source: 'qoder-jsonl',
      });

    const claudeTokenWithPercent = { ...measurement, percentUsed: 16 };
    expect(normalizeSessionRow(makeRow({ contextUsage: claudeTokenWithPercent }), { observedAt: OBSERVED_AT }).context)
      .toEqual(measurement);
  });

  it.each([
    ['zero used tokens with negative percentUsed', { usedTokens: 0, percentUsed: -1, source: 'qoder-jsonl' }],
    ['zero used tokens with >100 percentUsed', { usedTokens: 0, percentUsed: 101, source: 'qoder-jsonl' }],
    ['zero used tokens with NaN percentUsed', { usedTokens: 0, percentUsed: Number.NaN, source: 'qoder-jsonl' }],
    ['zero used tokens with Infinity percentUsed', { usedTokens: 0, percentUsed: Number.POSITIVE_INFINITY, source: 'qoder-jsonl' }],
    ['zero used tokens with string percentUsed', { usedTokens: 0, percentUsed: '12', source: 'qoder-jsonl' }],
    ['negative used tokens with valid percentUsed', { usedTokens: -5, percentUsed: 12, source: 'qoder-jsonl' }],
  ])('drops invalid ratio-only context: %s', (_name, patch) => {
    const observe = normalizeSessionRow(
      makeRow({ contextUsage: { ...measurement, ...patch } }),
      { observedAt: OBSERVED_AT },
    );
    expect('context' in observe).toBe(false);
  });

  it('surfaces positive finite credits on ok probes and omits absent, zero, invalid, or failed-probe credits', () => {
    const withCredits = normalizeSessionRow(makeRow({ credits: 2.81 }), { observedAt: OBSERVED_AT });
    expect(withCredits.credits).toBe(2.81);

    for (const invalid of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '2.81']) {
      const observe = normalizeSessionRow(makeRow({ credits: invalid }), { observedAt: OBSERVED_AT });
      expect('credits' in observe).toBe(false);
    }

    const failedProbe = normalizeSessionRow(
      makeRow({ credits: 2.81 }),
      { observedAt: OBSERVED_AT, probe: { status: 'unreachable', source: 'daemon-ipc' } },
    );
    expect('credits' in failedProbe).toBe(false);
  });

  it('is a realtime fact: a failed probe never carries it', () => {
    const observe = normalizeSessionRow(
      makeRow({ contextUsage: measurement }),
      { observedAt: OBSERVED_AT, probe: { status: 'unreachable', source: 'daemon-ipc' } },
    );
    expect('context' in observe).toBe(false);
  });
});

describe('session-observe task block', () => {
  const task = (overrides: Partial<RawSessionRow>, opts: { includeTask?: boolean } = { includeTask: true }) =>
    normalizeSessionRow(makeRow(overrides), { observedAt: OBSERVED_AT, ...opts }).task;

  it('is absent unless requested, so the default output is unchanged', () => {
    const row = makeRow({
      lastTurn: { turnId: 't1', outcome: 'delivered', at: OBSERVED_AT - 1_000, summary: 'PR 已开' },
      lastMessageAt: OBSERVED_AT - 2_000,
    });
    expect('task' in normalizeSessionRow(row, { observedAt: OBSERVED_AT })).toBe(false);
    expect('task' in normalizeSessionRow(row, { observedAt: OBSERVED_AT, includeRaw: true })).toBe(false);
  });

  it('reports a delivered turn with its time and the first line of the final reply', () => {
    expect(task({
      status: 'idle',
      lastMessageAt: OBSERVED_AT - 60_000,
      lastTurn: { turnId: 't1', outcome: 'delivered', at: OBSERVED_AT - 30_000, summary: 'PR #12 已开，CI 全绿' },
    })).toEqual({ kind: 'delivered', at: OBSERVED_AT - 30_000, summary: 'PR #12 已开，CI 全绿' });
    expect(task({
      status: 'working',
      backgroundOnly: true,
      backgroundTaskCount: 2,
      lastMessageAt: OBSERVED_AT - 60_000,
      lastTurn: { turnId: 't1', outcome: 'delivered', at: OBSERVED_AT - 30_000, summary: 'PR #12 已开，CI 全绿' },
    })).toEqual({ kind: 'delivered', at: OBSERVED_AT - 30_000, summary: 'PR #12 已开，CI 全绿', background: 2 });
  });

  it('does not keep a delivered result once a newer message arrived', () => {
    expect(task({
      status: 'idle',
      lastMessageAt: OBSERVED_AT - 10_000,
      lastTurn: { turnId: 't1', outcome: 'delivered', at: OBSERVED_AT - 30_000, summary: '旧结果' },
    })).toEqual({ kind: 'idle' });
  });

  it('keeps delivered after a physical CLI exit, but reports interrupted for a new undelivered input', () => {
    const row: Partial<RawSessionRow> = { status: 'interrupted', lastMessageAt: OBSERVED_AT - 60_000,
      lastTurn: { turnId: 't1', outcome: 'delivered', at: OBSERVED_AT - 30_000 } };
    expect(task(row)).toEqual({ kind: 'delivered', at: OBSERVED_AT - 30_000 });
    expect(task({ ...row, lastMessageAt: OBSERVED_AT - 10_000 }))
      .toEqual({ kind: 'needs_you', reason: 'interrupted' });
    expect(task({ ...row, agentAttention: { kind: 'blocked', reason: 'delivery needs intervention', at: OBSERVED_AT } }))
      .toMatchObject({ kind: 'needs_you', reason: 'interrupted', detail: 'delivery needs intervention' });
  });

  it('never infers delivered for a session without a recorded turn', () => {
    expect(task({ status: 'idle' })).toEqual({ kind: 'idle' });
    expect(task({ status: 'dormant', workerPid: undefined })).toEqual({ kind: 'idle' });
  });

  it('reports a running turn with busySinceAt', () => {
    expect(task({ status: 'working', busySinceAt: OBSERVED_AT - 90_000 })).toEqual({
      kind: 'working', busySinceAt: OBSERVED_AT - 90_000,
    });
    expect(task({ status: 'starting' })).toEqual({ kind: 'working' });
  });

  it('reports needs_you with the reason, the raise text and time', () => {
    expect(task({
      status: 'idle',
      agentAttention: { kind: 'decision', reason: '要你定合不合', at: OBSERVED_AT - 5_000, source: 'agent' },
    })).toEqual({ kind: 'needs_you', reason: 'attention', detail: '要你定合不合', at: OBSERVED_AT - 5_000 });
    expect(task({ status: 'idle', tuiPromptActive: true })).toEqual({ kind: 'needs_you', reason: 'tui_prompt' });
    expect(task({ status: 'idle', pendingRepo: true })).toEqual({ kind: 'needs_you', reason: 'pending_repo' });
    expect(task({
      status: 'idle',
      lastMessageAt: OBSERVED_AT - 60_000,
      lastTurn: { turnId: 't2', outcome: 'interrupted', at: OBSERVED_AT - 20_000, errorCode: 'turn_timeout' },
    })).toEqual({ kind: 'needs_you', reason: 'interrupted', detail: 'turn_timeout', at: OBSERVED_AT - 20_000 });
  });

  it('reports unfinished TODOs and closed sessions', () => {
    expect(task({ status: 'idle', openTodos: { total: 3, done: 1, remaining: 2, hasInProgress: false, items: [] } }))
      .toEqual({ kind: 'unfinished', remaining: 2 });
    expect(task({ status: 'closed', closedAt: OBSERVED_AT - 1_000 })).toEqual({ kind: 'closed', at: OBSERVED_AT - 1_000 });
  });

  it('omits the block when the daemon status is unknown or the probe failed', () => {
    expect(task({ status: 'mystery' })).toBeUndefined();
    expect(normalizeSessionRow(makeRow({ status: 'idle' }), {
      observedAt: OBSERVED_AT,
      includeTask: true,
      probe: { status: 'unreachable', source: 'daemon-ipc' },
    }).task).toBeUndefined();
  });
});

describe('normalizeSessionRow queued activation visibility (#3748)', () => {
  it('surfaces queuedActivationPending and queuedActivationTailCount on live idle and dormant rows without changing queued semantics', () => {
    const idleBlocked = normalizeSessionRow(
      makeRow({
        status: 'idle',
        queued: false,
        queuedActivationPending: true,
        queuedActivationTailCount: 3,
      }),
      { observedAt: OBSERVED_AT },
    );
    expect(idleBlocked.liveness).toBe('alive');
    expect(idleBlocked.turn).toBe('idle');
    expect(idleBlocked.queued).toBe(false);
    expect(idleBlocked.queuedActivationPending).toBe(true);
    expect(idleBlocked.queuedActivationTailCount).toBe(3);

    const dormantBlocked = normalizeSessionRow(
      makeRow({
        status: 'dormant',
        queued: false,
        queuedActivationPending: true,
        queuedActivationTailCount: 2,
      }),
      { observedAt: OBSERVED_AT },
    );
    expect(dormantBlocked.liveness).toBe('not_running');
    expect(dormantBlocked.queuedActivationPending).toBe(true);
    expect(dormantBlocked.queuedActivationTailCount).toBe(2);
  });

  it('omits queuedActivationPending and queuedActivationTailCount when settled, zero, closed, or probe failed', () => {
    const settled = normalizeSessionRow(
      makeRow({
        status: 'idle',
        queued: false,
        queuedActivationPending: false,
        queuedActivationTailCount: 0,
      }),
      { observedAt: OBSERVED_AT },
    );
    expect('queuedActivationPending' in settled).toBe(false);
    expect('queuedActivationTailCount' in settled).toBe(false);

    const closed = normalizeSessionRow(
      makeRow({
        status: 'closed',
        queuedActivationPending: true,
        queuedActivationTailCount: 3,
      }),
      { observedAt: OBSERVED_AT },
    );
    expect('queuedActivationPending' in closed).toBe(false);
    expect('queuedActivationTailCount' in closed).toBe(false);

    const failedProbe = normalizeSessionRow(
      makeRow({
        status: 'idle',
        queuedActivationPending: true,
        queuedActivationTailCount: 3,
      }),
      {
        observedAt: OBSERVED_AT,
        probe: { status: 'unreachable', source: 'daemon-ipc' },
      },
    );
    expect('queuedActivationPending' in failedProbe).toBe(false);
    expect('queuedActivationTailCount' in failedProbe).toBe(false);
  });
});
