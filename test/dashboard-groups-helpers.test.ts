import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  allExpectedInChat,
  availableBotsForPicker,
  botNameById,
  chatHasAddableBots,
  createAddBotsReconciler,
  createReconciledChatCommitter,
  injectOptimisticChat,
  markBotsInChat,
  mergeReconciledChat,
  paginateGroupRows,
  planAddBotsFollowup,
  stewardJoinNotes,
  summarizeAddBotsResult,
} from '../src/dashboard/web/groups.js';
import { hasExplicitChatRole, summarizeGroupProfileMatches } from '../src/dashboard/web/role-profile-match.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('allExpectedInChat — refreshUntilSeen commit predicate', () => {
  it('empty expected set → true (degenerate case, nothing to wait for)', () => {
    expect(allExpectedInChat({ memberBots: [] }, new Set())).toBe(true);
  });

  it('all expected bots show inChat:true → true (commit canonical snapshot)', () => {
    const row = {
      memberBots: [
        { larkAppId: 'botA', inChat: true },
        { larkAppId: 'botB', inChat: true },
        { larkAppId: 'botC', inChat: false },
      ],
    };
    expect(allExpectedInChat(row, new Set(['botA', 'botB']))).toBe(true);
  });

  it('partial: one expected bot still inChat:false → false (keep optimistic, retry)', () => {
    const row = {
      memberBots: [
        { larkAppId: 'botA', inChat: true },
        { larkAppId: 'botB', inChat: false },
      ],
    };
    expect(allExpectedInChat(row, new Set(['botA', 'botB']))).toBe(false);
  });

  it('expected bot missing from memberBots entirely → false', () => {
    const row = {
      memberBots: [{ larkAppId: 'botA', inChat: true }],
    };
    expect(allExpectedInChat(row, new Set(['botA', 'botB']))).toBe(false);
  });

  it('null/undefined row → false unless expected is empty', () => {
    expect(allExpectedInChat(undefined, new Set(['botA']))).toBe(false);
    expect(allExpectedInChat(null, new Set(['botA']))).toBe(false);
    expect(allExpectedInChat(undefined, new Set())).toBe(true);
  });
});

describe('availableBotsForPicker — shared bot picker ordering', () => {
  it('keeps the provided dashboard bot order and filters excluded ids', () => {
    const bots = availableBotsForPicker(
      [
        { larkAppId: 'cli_b', botName: 'Beta' },
        { larkAppId: 'cli_a', botName: 'Alpha' },
        { larkAppId: 'cli_c', botName: 'Gamma' },
      ],
      new Set(['cli_a']),
    );

    expect(bots.map(bot => bot.larkAppId)).toEqual(['cli_b', 'cli_c']);
  });
});

describe('chatHasAddableBots — add-bots button enablement', () => {
  const bots = [
    { larkAppId: 'cli_a', botName: 'Alpha' },
    { larkAppId: 'cli_b', botName: 'Beta' },
  ];

  it('true when at least one roster bot is not yet in the chat', () => {
    const chat = { chatId: 'oc_x', memberBots: [{ larkAppId: 'cli_a', inChat: true }] } as any;
    expect(chatHasAddableBots(chat, bots)).toBe(true);
  });

  it('false when every roster bot is already in the chat', () => {
    const chat = {
      chatId: 'oc_x',
      memberBots: [
        { larkAppId: 'cli_a', inChat: true },
        { larkAppId: 'cli_b', inChat: true },
      ],
    } as any;
    expect(chatHasAddableBots(chat, bots)).toBe(false);
  });

  it('a member present but not inChat still counts as addable (button stays enabled)', () => {
    const chat = {
      chatId: 'oc_x',
      memberBots: [
        { larkAppId: 'cli_a', inChat: true },
        { larkAppId: 'cli_b', inChat: false },
      ],
    } as any;
    expect(chatHasAddableBots(chat, bots)).toBe(true);
  });

  it('empty roster → nothing to add', () => {
    const chat = { chatId: 'oc_x', memberBots: [] } as any;
    expect(chatHasAddableBots(chat, [])).toBe(false);
  });

  it('recovers to enabled once the roster grows beyond current membership', () => {
    const chat = { chatId: 'oc_x', memberBots: [{ larkAppId: 'cli_a', inChat: true }] } as any;
    // Fully covered by the two-bot roster…
    expect(chatHasAddableBots(chat, [
      { larkAppId: 'cli_a', botName: 'Alpha' },
    ])).toBe(false);
    // …but a newly-registered bot makes the button addable again.
    expect(chatHasAddableBots(chat, [
      { larkAppId: 'cli_a', botName: 'Alpha' },
      { larkAppId: 'cli_c', botName: 'Gamma' },
    ])).toBe(true);
  });
});

describe('botNameById — add-bots result label', () => {
  const bots = [
    { larkAppId: 'cli_a', botName: 'Alpha(Claude)' },
    { larkAppId: 'cli_b' },
  ];

  it('returns the roster botName when known', () => {
    expect(botNameById('cli_a', bots)).toBe('Alpha(Claude)');
  });

  it('falls back to the raw id when the roster has no name', () => {
    expect(botNameById('cli_b', bots)).toBe('cli_b');
  });

  it('falls back to the raw id for an unknown bot', () => {
    expect(botNameById('cli_zzz', bots)).toBe('cli_zzz');
  });
});

describe('paginateGroupRows — bounded dashboard DOM', () => {
  const rows = Array.from({ length: 65 }, (_, index) => `group-${index + 1}`);

  it('renders at most the default 30 heavy group rows per page', () => {
    const window = paginateGroupRows(rows, 1);
    expect(window.rows).toHaveLength(30);
    expect(window.rows[0]).toBe('group-1');
    expect(window.rows[29]).toBe('group-30');
    expect(window).toMatchObject({ page: 1, totalPages: 3, from: 1, to: 30, total: 65 });
  });

  it('clamps stale pages after filtering and reports the final partial range', () => {
    const window = paginateGroupRows(rows, 99);
    expect(window.rows).toEqual(['group-61', 'group-62', 'group-63', 'group-64', 'group-65']);
    expect(window).toMatchObject({ page: 3, totalPages: 3, from: 61, to: 65, total: 65 });
  });

  it('returns a stable empty window', () => {
    expect(paginateGroupRows([], 4)).toEqual({
      rows: [], page: 1, totalPages: 1, from: 0, to: 0, total: 0,
    });
  });
});

describe('stewardJoinNotes — create-group steward feedback', () => {
  it('one line per steward: joined is ok, a failed join says the group still exists and why', () => {
    const bots = [{ larkAppId: 'cli_steward', botName: '管家' }] as any;
    expect(stewardJoinNotes([
      { larkAppId: 'cli_steward', ok: true },
      { larkAppId: 'cli_unknown', ok: false, error: 'invalid_id' },
    ], bots)).toEqual([
      { larkAppId: 'cli_steward', kind: 'ok', text: expect.stringContaining('管家') },
      // 不在 Bot 列表里的按 app_id 显示；失败原因原样带出。
      { larkAppId: 'cli_unknown', kind: 'warn', text: expect.stringMatching(/cli_unknown.*invalid_id/) },
    ]);
  });

  it('no stewards in the result (no steward on this machine) → nothing to show', () => {
    expect(stewardJoinNotes(undefined, [])).toEqual([]);
    expect(stewardJoinNotes([{ ok: true }], [])).toEqual([]);
  });
});

describe('summarizeAddBotsResult — add-bots inline feedback', () => {
  it('summarizes a clean add-bots result as success', () => {
    const summary = summarizeAddBotsResult([
      { id: 'cli_a', ok: true },
      { id: 'cli_b', ok: true },
    ]);

    expect(summary.okCount).toBe(2);
    expect(summary.failed).toBe(0);
    expect(summary.rows.map(row => row.id)).toEqual(['cli_a', 'cli_b']);
  });

  it('summarizes partial failures and keeps row details', () => {
    const summary = summarizeAddBotsResult([
      { id: 'cli_ok', ok: true },
      { id: '<bad>', ok: false, error: '<script>alert(1)</script>' },
    ]);

    expect(summary.okCount).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.rows[1]).toMatchObject({
      id: '<bad>',
      ok: false,
      error: '<script>alert(1)</script>',
    });
  });
});

describe('planAddBotsFollowup — post-add close/candidate decision (local optimistic state)', () => {
  const bots = [
    { larkAppId: 'cli_a', botName: 'Alpha' },
    { larkAppId: 'cli_b', botName: 'Beta' },
    { larkAppId: 'cli_c', botName: 'Gamma' },
  ];

  it('collects deduped non-empty ok ids and closes when the roster is exhausted', () => {
    const summary = summarizeAddBotsResult([
      { id: 'cli_a', ok: true },
      { id: 'cli_a', ok: true }, // duplicate row from a retry — must collapse
      { id: 'cli_b', ok: true },
      { id: 'cli_c', ok: true },
    ]);

    const followup = planAddBotsFollowup(summary, bots, new Set());

    expect(followup.okIds).toEqual(['cli_a', 'cli_b', 'cli_c']);
    expect(followup.remaining).toBe(0);
    expect(followup.shouldClose).toBe(true);
  });

  it('keeps the dialog open when candidates remain after this round', () => {
    const summary = summarizeAddBotsResult([{ id: 'cli_a', ok: true }]);

    const followup = planAddBotsFollowup(summary, bots, new Set());

    expect(followup.okIds).toEqual(['cli_a']);
    expect(followup.remaining).toBe(2); // cli_b, cli_c still selectable
    expect(followup.shouldClose).toBe(false);
  });

  it('excludes bots already in chat / added in prior rounds before deciding to close', () => {
    const summary = summarizeAddBotsResult([{ id: 'cli_c', ok: true }]);

    const followup = planAddBotsFollowup(summary, bots, new Set(['cli_a', 'cli_b']));

    expect(followup.okIds).toEqual(['cli_c']);
    expect(followup.remaining).toBe(0);
    expect(followup.shouldClose).toBe(true);
  });

  it('never closes while anything failed, even if no candidates remain', () => {
    const summary = summarizeAddBotsResult([
      { id: 'cli_a', ok: true },
      { id: 'cli_b', ok: true },
      { id: 'cli_c', ok: false, error: 'boom' },
    ]);

    const followup = planAddBotsFollowup(summary, bots, new Set());

    expect(followup.okIds).toEqual(['cli_a', 'cli_b']);
    expect(followup.remaining).toBe(1); // cli_c stays selectable (not an ok id)
    expect(followup.shouldClose).toBe(false); // failed > 0 blocks the auto-close
  });

  it('drops missing / non-string ids instead of stringifying them to "undefined"', () => {
    const summary = summarizeAddBotsResult([
      { ok: true }, // no id
      { id: '', ok: true }, // empty id
      { id: 'cli_b', ok: true },
    ]);

    const followup = planAddBotsFollowup(summary, bots, new Set());

    expect(followup.okIds).toEqual(['cli_b']);
    expect(followup.okIds).not.toContain('undefined');
    expect(followup.okIds).not.toContain('');
  });
});

describe('markBotsInChat — optimistic inChat flip (immutable, like injectOptimisticChat)', () => {
  const snapshot = {
    bots: [
      { larkAppId: 'cli_a', botName: 'Alpha' },
      { larkAppId: 'cli_b', botName: 'Beta' },
      { larkAppId: 'cli_c', botName: 'Gamma' },
    ],
    chats: [
      {
        chatId: 'oc_x',
        name: 'Room',
        memberBots: [
          { larkAppId: 'cli_a', botName: 'Alpha', inChat: false, hasRole: true },
          { larkAppId: 'cli_b', botName: 'Beta', inChat: true },
        ],
      },
      {
        chatId: 'oc_other',
        name: 'Other',
        memberBots: [{ larkAppId: 'cli_a', botName: 'Alpha', inChat: false }],
      },
    ],
  };

  it('flips matched members to inChat:true while preserving their other fields', () => {
    const next = markBotsInChat(snapshot as any, 'oc_x', ['cli_a']);
    const room = next.chats.find(c => c.chatId === 'oc_x')!;
    const alpha = room.memberBots.find(m => m.larkAppId === 'cli_a')!;

    expect(alpha.inChat).toBe(true);
    expect(alpha.hasRole).toBe(true); // untouched
    expect(alpha.botName).toBe('Alpha');
  });

  it('appends okIds missing from memberBots once, reusing snapshot.bots metadata', () => {
    const next = markBotsInChat(snapshot as any, 'oc_x', ['cli_c', 'cli_c']);
    const room = next.chats.find(c => c.chatId === 'oc_x')!;
    const gammaRows = room.memberBots.filter(m => m.larkAppId === 'cli_c');

    expect(gammaRows).toHaveLength(1); // deduped, not appended twice
    expect(gammaRows[0]).toMatchObject({ larkAppId: 'cli_c', botName: 'Gamma', inChat: true });
  });

  it('does not mutate the input snapshot or other chats', () => {
    const before = JSON.parse(JSON.stringify(snapshot));
    const next = markBotsInChat(snapshot as any, 'oc_x', ['cli_a', 'cli_c']);

    expect(snapshot).toEqual(before); // input untouched
    expect(next).not.toBe(snapshot);
    expect(next.chats.find(c => c.chatId === 'oc_other'))
      .toBe(snapshot.chats.find(c => c.chatId === 'oc_other')); // untouched chat kept by reference
  });

  it('returns the same snapshot reference when there is nothing valid to add', () => {
    expect(markBotsInChat(snapshot as any, 'oc_x', [])).toBe(snapshot);
    expect(markBotsInChat(snapshot as any, 'oc_x', ['', undefined as any])).toBe(snapshot);
  });
});

describe('createAddBotsReconciler — overlapping-batch snapshot reconciliation', () => {
  // Build a groups snapshot exposing exactly which okIds the server currently reports
  // as inChat for oc_x. Membership rows for anything not listed are inChat:false.
  function serverSnapshot(inChatIds: string[]) {
    const ids = new Set(inChatIds);
    return {
      bots: [
        { larkAppId: 'cli_a' }, { larkAppId: 'cli_b' }, { larkAppId: 'cli_c' },
      ],
      chats: [{
        chatId: 'oc_x',
        name: 'Room',
        memberBots: ['cli_a', 'cli_b', 'cli_c'].map(id => ({ larkAppId: id, inChat: ids.has(id) })),
      }],
    };
  }

  // A manually-clocked delay: each `delay()` returns a promise the test resolves by
  // calling the matching `tick()`, so batch interleaving is fully deterministic.
  function manualClock() {
    const waiters: Array<() => void> = [];
    return {
      delay: () => new Promise<void>(resolve => { waiters.push(resolve); }),
      async tick() {
        const pending = waiters.splice(0, waiters.length);
        for (const resolve of pending) resolve();
        await Promise.resolve();
        await Promise.resolve();
      },
    };
  }

  it('does NOT let batch A\'s older poll roll back batch B once B is optimistic (the reported race)', async () => {
    const clock = manualClock();
    const commits: string[][] = [];
    // Server is slow: it only ever shows A this whole test (B has not propagated yet).
    const fetchSnapshot = vi.fn(async () => serverSnapshot(['cli_a']));

    const reconciler = createAddBotsReconciler({
      fetchSnapshot,
      delay: clock.delay,
      isMounted: () => true,
      commit: (_chatId, next) => {
        const row = next.chats.find(c => c.chatId === 'oc_x')!;
        commits.push(row.memberBots.filter(m => m.inChat).map(m => m.larkAppId));
      },
      delays: [1, 1, 1],
    });

    // Batch A, then batch B (B arrives while A is still polling → shared chat, overlap).
    void reconciler.reconcile('oc_x', ['cli_a']);
    void reconciler.reconcile('oc_x', ['cli_b']);

    // Drive several poll cycles. A's poll would see {cli_a} satisfied for its own id,
    // but it has been superseded by B, so it must NOT commit; B needs {cli_a,cli_b}
    // which the server never shows, so nothing commits at all.
    await clock.tick();
    await clock.tick();
    await clock.tick();
    await clock.tick();

    expect(commits).toEqual([]); // B was never rolled back to missing
  });

  it('commits once the server has caught up to the union of all pending batches', async () => {
    const clock = manualClock();
    const commits: string[][] = [];
    // Server converges to A+B only on the 2nd fetch.
    const fetchSnapshot = vi.fn()
      .mockResolvedValueOnce(serverSnapshot(['cli_a']))
      .mockResolvedValue(serverSnapshot(['cli_a', 'cli_b']));

    const reconciler = createAddBotsReconciler({
      fetchSnapshot,
      delay: clock.delay,
      isMounted: () => true,
      commit: (_chatId, next) => {
        const row = next.chats.find(c => c.chatId === 'oc_x')!;
        commits.push(row.memberBots.filter(m => m.inChat).map(m => m.larkAppId));
      },
      delays: [1, 1, 1, 1],
    });

    void reconciler.reconcile('oc_x', ['cli_a']);
    void reconciler.reconcile('oc_x', ['cli_b']);

    await clock.tick(); // fetch #1 → only A → union {a,b} unsatisfied, no commit
    await clock.tick(); // fetch #2 → {a,b} → commit
    await clock.tick();

    expect(commits).toEqual([['cli_a', 'cli_b']]);
  });

  it('committing chat-X against the live snapshot does NOT roll back chat-Y\'s optimistic membership', () => {
    // The reconciler's guards are per-chat, but a server snapshot fetched while
    // reconciling X still carries Y's not-yet-propagated (missing) membership. The
    // caller must merge only X's row (mergeReconciledChat) instead of committing the
    // whole snapshot, or Y gets rolled back. This asserts that merge behavior directly.
    const live = {
      bots: [{ larkAppId: 'cli_a' }, { larkAppId: 'cli_b' }],
      chats: [
        // X: optimistically has A; Y: optimistically has B.
        { chatId: 'oc_x', name: 'X', memberBots: [{ larkAppId: 'cli_a', inChat: true }] },
        { chatId: 'oc_y', name: 'Y', memberBots: [{ larkAppId: 'cli_b', inChat: true }] },
      ],
    };
    // Fresh server snapshot: X converged (A inChat), but Y has NOT propagated B yet.
    const serverX = {
      bots: [{ larkAppId: 'cli_a' }, { larkAppId: 'cli_b' }],
      chats: [
        { chatId: 'oc_x', name: 'X', memberBots: [{ larkAppId: 'cli_a', inChat: true }] },
        { chatId: 'oc_y', name: 'Y', memberBots: [{ larkAppId: 'cli_b', inChat: false }] },
      ],
    };

    const merged = mergeReconciledChat(live, 'oc_x', serverX);

    const yRow = merged.chats.find(c => c.chatId === 'oc_y')!;
    expect(yRow.memberBots.find(m => m.larkAppId === 'cli_b')!.inChat).toBe(true); // Y kept optimistic
    // X's row is the canonical server row (reference-swapped, not the live one).
    expect(merged.chats.find(c => c.chatId === 'oc_x')).toBe(serverX.chats[0]);
    // Whole-snapshot commit (the bug) WOULD have rolled Y back:
    expect(serverX.chats.find(c => c.chatId === 'oc_y')!.memberBots[0].inChat).toBe(false);
  });

  it('mergeReconciledChat returns base unchanged when the source lacks the chat row', () => {
    const base = {
      bots: [{ larkAppId: 'cli_a' }],
      chats: [{ chatId: 'oc_x', name: 'X', memberBots: [{ larkAppId: 'cli_a', inChat: true }] }],
    };
    const source = { bots: [{ larkAppId: 'cli_a' }], chats: [] };
    expect(mergeReconciledChat(base, 'oc_x', source)).toBe(base);
  });

  it('mixed React batch: a stale queued snapshot update cannot clobber committer ref/state', () => {
    // Faithful model of the page's snapshot plumbing. React defers state: writes enqueue and
    // only apply on flush. The production fix makes the SHARED setSnapshot the single entry
    // point — it updates the synchronous `ref` FIRST, then enqueues an ABSOLUTE value (never an
    // updater that writes ref inside the deferred flush). This test enqueues a stale update
    // BEFORE the two chat commits in the same batch, then flushes, and asserts both `state` and
    // `ref` end with X and Y canonical — the exact regression Round 4 review reported.
    let ref: any = {
      bots: [{ larkAppId: 'cli_a' }, { larkAppId: 'cli_b' }],
      chats: [
        { chatId: 'oc_x', name: 'X', memberBots: [{ larkAppId: 'cli_a', inChat: false }] }, // pre-optimistic
        { chatId: 'oc_y', name: 'Y', memberBots: [{ larkAppId: 'cli_b', inChat: false }] },
      ],
    };
    let state: any = ref;
    const queue: any[] = []; // deferred React state values, flushed in enqueue order

    // Production setSnapshot: sync ref-first, absolute state enqueue, functional next resolves
    // against the live ref.
    const setSnapshot = (next: any) => {
      const resolved = typeof next === 'function' ? next(ref) : next;
      ref = resolved;
      queue.push(resolved);
      return resolved;
    };
    const flush = () => { for (const v of queue.splice(0, queue.length)) state = v; };

    const committed: any[] = [];
    const commit = createReconciledChatCommitter({
      getSnapshot: () => ref,
      applySnapshot: merged => { setSnapshot(merged); committed.push(merged); }, // reuse the ONE entry point
    });

    const canonical = (inX: boolean, inY: boolean) => ({
      bots: [{ larkAppId: 'cli_a' }, { larkAppId: 'cli_b' }],
      chats: [
        { chatId: 'oc_x', name: 'X', memberBots: [{ larkAppId: 'cli_a', inChat: inX }] },
        { chatId: 'oc_y', name: 'Y', memberBots: [{ larkAppId: 'cli_b', inChat: inY }] },
      ],
    });

    // 1) An unrelated optimistic snapshot update is queued earlier in the same batch (e.g. the
    //    add-bots dialog flipping X optimistic). With the OLD ref-inside-updater shape this would
    //    re-write ref during flush and undo the committers.
    setSnapshot(canonical(true, false));
    // 2) Same batch: X converges (server still lacks Y), then Y converges (server still lacks X).
    commit('oc_x', canonical(true, false));
    commit('oc_y', canonical(false, true));
    // 3) React flushes the whole batch.
    flush();

    const rowIn = (snap: any, id: string) => snap.chats.find((c: any) => c.chatId === id)!.memberBots[0].inChat;
    expect(rowIn(state, 'oc_x')).toBe(true);  // state: X canonical
    expect(rowIn(state, 'oc_y')).toBe(true);  // state: Y canonical
    expect(rowIn(ref, 'oc_x')).toBe(true);    // ref: X canonical (not clobbered by the stale flush)
    expect(rowIn(ref, 'oc_y')).toBe(true);    // ref: Y canonical
    // A subsequent reconcile reads ref — it must see both canonical, not a stale snapshot.
    const last = committed[committed.length - 1];
    expect(rowIn(last, 'oc_x')).toBe(true);
    expect(rowIn(last, 'oc_y')).toBe(true);
  });

  it('stops polling and never commits after the page unmounts', async () => {
    const clock = manualClock();
    const commit = vi.fn();
    let mounted = true;
    const fetchSnapshot = vi.fn(async () => serverSnapshot(['cli_a']));

    const reconciler = createAddBotsReconciler({
      fetchSnapshot,
      delay: clock.delay,
      isMounted: () => mounted,
      commit,
      delays: [1, 1, 1],
    });

    void reconciler.reconcile('oc_x', ['cli_a']);
    mounted = false;
    await clock.tick();
    await clock.tick();

    expect(commit).not.toHaveBeenCalled();
  });

  it('ignores empty/invalid okIds without starting a poll', async () => {
    const clock = manualClock();
    const fetchSnapshot = vi.fn(async () => serverSnapshot([]));
    const reconciler = createAddBotsReconciler({
      fetchSnapshot,
      delay: clock.delay,
      isMounted: () => true,
      commit: () => {},
      delays: [1],
    });

    await reconciler.reconcile('oc_x', []);
    await reconciler.reconcile('oc_x', ['', undefined as any]);
    await clock.tick();

    expect(fetchSnapshot).not.toHaveBeenCalled();
  });

  it('a batch that exhausts its poll budget clears its pending state, so a later converged batch on the same chat still commits', async () => {
    // Regression for the pending-set leak: the maps were only cleared on the success
    // path, so a batch whose okId never appeared server-side (removed after add, daemon
    // offline) poisoned the chat — every later batch polled for a union containing the
    // residual id and could never commit, until the page remounted.
    const clock = manualClock();
    const commits: string[][] = [];
    // cli_a was reported ok but never actually lands; cli_b is a separate later add.
    let inChat: string[] = [];
    const fetchSnapshot = vi.fn(async () => serverSnapshot(inChat));

    const reconciler = createAddBotsReconciler({
      fetchSnapshot,
      delay: clock.delay,
      isMounted: () => true,
      commit: (_chatId, next) => {
        const row = next.chats.find(c => c.chatId === 'oc_x')!;
        commits.push(row.memberBots.filter(m => m.inChat).map(m => m.larkAppId));
      },
      delays: [1, 1, 1],
    });

    // Batch A: cli_a never propagates → budget exhausted, no commit.
    void reconciler.reconcile('oc_x', ['cli_a']);
    for (let i = 0; i < 4; i++) await clock.tick();
    expect(commits).toEqual([]);

    // Batch B: a fresh add that HAS converged. cli_a is STILL missing server-side,
    // so B can only commit if A's residual id was cleared when A gave up.
    inChat = ['cli_b'];
    void reconciler.reconcile('oc_x', ['cli_b']);
    for (let i = 0; i < 3; i++) await clock.tick();

    expect(commits).toEqual([['cli_b']]);
  });
});

describe('summarizeGroupProfileMatches — group role/profile status', () => {
  const profiles = [
    { profileId: 'main' },
    { profileId: 'partial' },
    { profileId: 'unused' },
  ];
  const entries = new Map([
    ['main', [
      { profileId: 'main', larkAppId: 'botA', content: 'role A' },
      { profileId: 'main', larkAppId: 'botB', content: 'role B' },
      { profileId: 'main', larkAppId: 'botD', content: '' },
    ]],
    ['partial', [
      { profileId: 'partial', larkAppId: 'botA', content: 'role A' },
      { profileId: 'partial', larkAppId: 'botB', content: 'different B' },
    ]],
    ['unused', [
      { profileId: 'unused', larkAppId: 'botC', content: 'role C' },
    ]],
  ]);

  it('reports matches from explicit group roles only', () => {
    const matches = summarizeGroupProfileMatches(
      [
        { larkAppId: 'botA', inChat: true },
        { larkAppId: 'botB', inChat: true },
        { larkAppId: 'botC', inChat: false },
        { larkAppId: 'botD', inChat: true },
      ],
      profiles,
      entries,
      new Map([
        ['botA', { content: 'role A', source: 'chat' }],
        ['botB', { content: 'role B', source: 'team' }],
      ]),
    );

    expect(matches).toEqual([
      {
        profileId: 'main',
        matched: 1,
        total: 2,
        chatMatched: 1,
        kind: 'partial',
      },
      {
        profileId: 'partial',
        matched: 1,
        total: 2,
        chatMatched: 1,
        kind: 'partial',
      },
    ]);
    expect(matches.map(m => m.profileId)).not.toContain('unused');
  });

  it('does not treat fallback/default role content as a displayed profile match', () => {
    const roles = new Map([
      ['botA', { content: 'role A', source: 'team' }],
      ['botB', { content: 'role B', source: 'team' }],
    ]);

    expect(hasExplicitChatRole(roles)).toBe(false);
    expect(summarizeGroupProfileMatches(
      [
        { larkAppId: 'botA', inChat: true },
        { larkAppId: 'botB', inChat: true },
      ],
      profiles,
      entries,
      roles,
    )).toEqual([]);
  });

  it('does not match even identical effective text from an appended group role', () => {
    const roles = new Map([['botA', { content: 'role A', source: 'chat', compositionMode: 'append' as const }]]);
    expect(hasExplicitChatRole(roles)).toBe(true);
    expect(summarizeGroupProfileMatches([{ larkAppId: 'botA', inChat: true }], profiles, entries, roles)).toEqual([]);
  });

  it('returns no match when no profile entry content equals current group roles', () => {
    const matches = summarizeGroupProfileMatches(
      [{ larkAppId: 'botA', inChat: true }],
      profiles,
      entries,
      new Map([['botA', 'other']]),
    );

    expect(matches).toEqual([]);
  });
});

describe('unavailableBotIds coverage metadata — survives snapshot transforms', () => {
  // The partial-roster warning is global coverage state carried on the snapshot.
  // Optimistic add-bots/create transforms preserve it synchronously; the per-chat
  // reconciler merge must keep the LIVE base coverage (it never adopts a possibly
  // stale async source), because coverage is owned by the generation-guarded full
  // refresh path.
  function snapshotWithCoverage() {
    return {
      bots: [
        { larkAppId: 'cli_alpha', botName: 'Alpha' },
        { larkAppId: 'cli_beta', botName: 'Beta' },
      ],
      chats: [
        {
          chatId: 'oc_one',
          name: 'One',
          memberBots: [{ larkAppId: 'cli_alpha', botName: 'Alpha', inChat: true }],
        },
      ],
      unavailableBotIds: ['cli_beta'],
    };
  }

  it('markBotsInChat preserves the current partial-read coverage', () => {
    const next = markBotsInChat(snapshotWithCoverage() as any, 'oc_one', ['cli_beta']);
    expect(next.unavailableBotIds).toEqual(['cli_beta']);
  });

  it('markBotsInChat keeps the field absent when the snapshot had no coverage failure', () => {
    const snapshot = snapshotWithCoverage();
    delete (snapshot as any).unavailableBotIds;
    const next = markBotsInChat(snapshot as any, 'oc_one', ['cli_beta']);
    expect(next.unavailableBotIds).toBeUndefined();
  });

  it('injectOptimisticChat preserves the current partial-read coverage', () => {
    const next = injectOptimisticChat(
      snapshotWithCoverage() as any,
      'oc_new',
      'New room',
      ['cli_alpha'],
      undefined,
    );
    expect(next.chats[0]?.chatId).toBe('oc_new');
    expect(next.unavailableBotIds).toEqual(['cli_beta']);
  });

  it('injectOptimisticChat keeps the field absent when the snapshot had no coverage failure', () => {
    const snapshot = snapshotWithCoverage();
    delete (snapshot as any).unavailableBotIds;
    const next = injectOptimisticChat(snapshot as any, 'oc_new', 'New room', ['cli_alpha'], undefined);
    expect(next.unavailableBotIds).toBeUndefined();
  });

  it('mergeReconciledChat keeps base coverage when a stale source carries an old failure', () => {
    // Live base is the newer full refresh (already recovered); the late reconciler
    // source still records Beta as unreadable. Coverage is global state owned by the
    // ordered full-refresh path, so the per-chat merge must not revive the warning.
    const live = snapshotWithCoverage();
    delete (live as any).unavailableBotIds; // newer full snapshot: recovered
    const staleSource = {
      bots: live.bots,
      chats: [{
        chatId: 'oc_one',
        name: 'One',
        memberBots: [{ larkAppId: 'cli_alpha', botName: 'Alpha', inChat: true }],
      }],
      unavailableBotIds: ['cli_beta'], // older reconciler poll: still failing
    };
    const merged = mergeReconciledChat(live as any, 'oc_one', staleSource as any);
    expect(merged.unavailableBotIds).toBeUndefined();
    expect(merged.chats.find(c => c.chatId === 'oc_one')).toBe(staleSource.chats[0]);
  });

  it('mergeReconciledChat keeps base coverage when a stale source reports recovery', () => {
    // Live base is the newer full refresh (Beta still failing); the late reconciler
    // source is an older healthy-window response without coverage. It must not clear
    // the newer failure warning.
    const live = snapshotWithCoverage(); // newer full snapshot: Beta failing
    const staleRecovered = {
      bots: live.bots,
      chats: [{
        chatId: 'oc_one',
        name: 'One',
        memberBots: [{ larkAppId: 'cli_alpha', botName: 'Alpha', inChat: true }],
      }],
    };
    const merged = mergeReconciledChat(live as any, 'oc_one', staleRecovered as any);
    expect(merged.unavailableBotIds).toEqual(['cli_beta']);
  });

  // Out-of-order commit regression through the REAL reconciler + committer wiring.
  // The pure merge function alone cannot express request ordering: a reconciler poll
  // whose fetch is still pending when a newer full refresh commits must not roll
  // coverage back when its stale response finally reaches the committer.
  async function runStaleReconcilerCommit(opts: {
    newerCoverage: string[] | undefined;
    olderCoverage: string[] | undefined;
  }): Promise<unknown> {
    const bots = [
      { larkAppId: 'cli_alpha', botName: 'Alpha' },
      { larkAppId: 'cli_beta', botName: 'Beta' },
    ];
    const targetRow = () => ({
      chatId: 'oc_one',
      name: 'One',
      memberBots: [{ larkAppId: 'cli_alpha', botName: 'Alpha', inChat: true }],
    });
    const fullRefresh: any = {
      bots,
      chats: [targetRow()],
      ...(opts.newerCoverage ? { unavailableBotIds: opts.newerCoverage } : {}),
    };
    // The live snapshot starts at the newer full refresh — the page's shared
    // setSnapshot entry updates the synchronous ref first, exactly like this.
    let live: any = fullRefresh;
    const commit = createReconciledChatCommitter({
      getSnapshot: () => live,
      applySnapshot: (merged: any) => { live = merged; },
    });
    // Manual clock for the reconciler delay; a deferred fetch holds the stale poll.
    const waiters: Array<() => void> = [];
    const clock = {
      delay: () => new Promise<void>(resolve => { waiters.push(resolve); }),
      async tick() {
        const pending = waiters.splice(0, waiters.length);
        for (const resolve of pending) resolve();
        await Promise.resolve();
        await Promise.resolve();
      },
    };
    let resolveOldFetch!: (s: unknown) => void;
    const oldFetch = new Promise(resolve => { resolveOldFetch = resolve; });
    const reconciler = createAddBotsReconciler({
      fetchSnapshot: () => oldFetch as any,
      delay: clock.delay,
      isMounted: () => true,
      commit,
      delays: [1],
    });
    void reconciler.reconcile('oc_one', ['cli_alpha']);
    await clock.tick(); // pass the delay; the reconciler now awaits the deferred fetch
    expect(live).toBe(fullRefresh); // nothing committed before the stale fetch resolves
    const staleSource: any = {
      bots,
      chats: [targetRow()],
      ...(opts.olderCoverage ? { unavailableBotIds: opts.olderCoverage } : {}),
    };
    resolveOldFetch(staleSource);
    await new Promise(resolve => setTimeout(resolve, 20)); // flush continuation + commit
    return live.unavailableBotIds;
  }

  it('late reconciler failure response must not revive coverage cleared by a newer full refresh', async () => {
    const coverage = await runStaleReconcilerCommit({
      newerCoverage: undefined,
      olderCoverage: ['cli_beta'],
    });
    expect(coverage).toBeUndefined();
  });

  it('late reconciler recovery response must not clear coverage from a newer full refresh', async () => {
    const coverage = await runStaleReconcilerCommit({
      newerCoverage: ['cli_beta'],
      olderCoverage: undefined,
    });
    expect(coverage).toEqual(['cli_beta']);
  });

  it('mergeReconciledChat keeps the live bots roster when a stale source roster differs', () => {
    // The top-level bots roster is global state like coverage: a late reconciler
    // source may predate a bot's re-registration and omit a bot the newer live
    // roster contains. The per-chat merge must keep base.bots by reference.
    const live = snapshotWithCoverage(); // bots = [Alpha, Beta], coverage=['cli_beta']
    const staleSource = {
      bots: [live.bots[0]], // stale roster: Beta missing (offline at the old poll)
      chats: [{
        chatId: 'oc_one',
        name: 'One',
        memberBots: [{ larkAppId: 'cli_alpha', botName: 'Alpha', inChat: true }],
      }],
      unavailableBotIds: ['cli_beta'],
    };
    const merged = mergeReconciledChat(live as any, 'oc_one', staleSource as any);
    expect(merged.bots).toBe(live.bots);
    // The page derives the banner as bots ∩ unavailableBotIds (groups-page.tsx).
    const warningBots = (merged.bots as any[]).filter((bot: any) =>
      merged.unavailableBotIds?.includes(bot.larkAppId));
    expect(warningBots.map((bot: any) => bot.larkAppId)).toEqual(['cli_beta']);
  });

  it('late reconciler response with a stale roster must not hide the coverage warning', async () => {
    // Sequence from the R4 review: the stale reconciler poll was fetched while Beta
    // was offline (source.bots lacks Beta); the newer full refresh committed
    // live bots=[Alpha,Beta] + coverage=['cli_beta'] (Beta back but /api/groups 503);
    // the stale response commits last. The page's exact warning derivation must
    // still yield Beta instead of an empty intersection.
    const fullBots = [
      { larkAppId: 'cli_alpha', botName: 'Alpha' },
      { larkAppId: 'cli_beta', botName: 'Beta' },
    ];
    const targetRow = () => ({
      chatId: 'oc_one',
      name: 'One',
      memberBots: [{ larkAppId: 'cli_alpha', botName: 'Alpha', inChat: true }],
    });
    const fullRefresh: any = {
      bots: fullBots,
      chats: [targetRow()],
      unavailableBotIds: ['cli_beta'],
    };
    let live: any = fullRefresh;
    const commit = createReconciledChatCommitter({
      getSnapshot: () => live,
      applySnapshot: (merged: any) => { live = merged; },
    });
    const waiters: Array<() => void> = [];
    const clock = {
      delay: () => new Promise<void>(resolve => { waiters.push(resolve); }),
      async tick() {
        const pending = waiters.splice(0, waiters.length);
        for (const resolve of pending) resolve();
        await Promise.resolve();
        await Promise.resolve();
      },
    };
    let resolveOldFetch!: (s: unknown) => void;
    const oldFetch = new Promise(resolve => { resolveOldFetch = resolve; });
    const reconciler = createAddBotsReconciler({
      fetchSnapshot: () => oldFetch as any,
      delay: clock.delay,
      isMounted: () => true,
      commit,
      delays: [1],
    });
    void reconciler.reconcile('oc_one', ['cli_alpha']);
    await clock.tick(); // pass the delay; the reconciler awaits the deferred fetch
    expect(live).toBe(fullRefresh);
    const staleSource: any = {
      bots: [fullBots[0]], // old roster without Beta
      chats: [targetRow()],
      unavailableBotIds: ['cli_beta'],
    };
    resolveOldFetch(staleSource);
    await new Promise(resolve => setTimeout(resolve, 20)); // flush continuation + commit
    // Exact expression used by GroupsPage to compute the partial-roster banner.
    const warningBots = live.bots.filter((bot: any) =>
      live.unavailableBotIds?.includes(bot.larkAppId));
    expect(warningBots.map((bot: any) => bot.larkAppId)).toEqual(['cli_beta']);
    expect(live.bots).toBe(fullBots); // newer live roster survives the stale merge
  });
});
