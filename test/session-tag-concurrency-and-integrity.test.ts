/**
 * session-tag 并发清空竞态、草稿/校验回滚、持久层原子性与通道结算行为测试。
 *
 * Run:
 *   bun test test/session-tag-concurrency-and-integrity.test.ts
 *   npx vitest run --project unit test/session-tag-concurrency-and-integrity.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const durableTags = new Map<string, SessionTagState | undefined>();

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ config: {} })),
}));

vi.mock('../src/services/session-store.js', () => ({
  getSession: vi.fn((sessionId: string) => (
    durableTags.has(sessionId)
      ? ({ sessionId, sessionTag: durableTags.get(sessionId) ? structuredClone(durableTags.get(sessionId)) : undefined } as Session)
      : undefined
  )),
  updateSessionTag: vi.fn((
    sessionId: string,
    mutate: (current: SessionTagState | undefined) => SessionTagState | undefined,
  ) => {
    const rawCurrent = durableTags.get(sessionId);
    const current = rawCurrent ? structuredClone(rawCurrent) : undefined;
    const next = mutate(current);
    if (current && next) {
      if (next.seq < current.seq || (next.submittedSeq ?? 0) < (current.submittedSeq ?? 0)) {
        throw new Error('session tag sequence regression refused');
      }
    }
    if (next && (next.submittedSeq ?? 0) > next.seq) {
      throw new Error('session tag submitted sequence exceeds current sequence');
    }
    if (next) durableTags.set(sessionId, structuredClone(next));
    else durableTags.delete(sessionId);
    return {
      sessionId,
      sessionTag: next ? structuredClone(next) : undefined,
    } as Session;
  }),
}));

import {
  SESSION_TAG_CHILD_ACTION,
  SESSION_TAG_PICK_ACTION,
  SESSION_TAG_TOGGLE_ACTION,
  sessionTagSyncStatus,
  type SessionTagState,
} from '../src/services/session-tag-config.js';
import {
  clearSessionTag,
  clearSessionTagViaSubmit,
  handleSessionTagCardAction,
  offerSessionTagOnSpawn,
  parseSessionTagOptions,
  resendSessionTagCard,
  resubmitPendingSessionTag,
  SESSION_TAG_SUBMIT_ATTEMPTS,
  type SessionTagSpawnTarget,
} from '../src/services/session-tag.js';
import type { Session } from '../src/types.js';

const PROVIDER = {
  title: '选择会话归属',
  note: '不选可留空',
  placeholder: '选一项',
  options: [
    { value: 'recB', text: '通用项目' },
    {
      value: 'recA',
      text: '核心服务性能优化',
      recommended: true,
      children: [{ value: 'recA1', text: '缓存路径' }],
    },
  ],
  toggles: [{ key: 'team', text: '团队', default: false }],
};

const CFG = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };

let seqCounter = 0;
function uniqueSessionId(prefix: string): string {
  seqCounter += 1;
  return `${prefix}-${seqCounter}`;
}

function baseSession(over: Partial<Session> = {}): Session {
  return {
    sessionId: uniqueSessionId('sess-ci'),
    chatId: 'oc_chat',
    rootMessageId: 'om_root',
    scope: 'thread',
    larkAppId: 'app_1',
    ownerOpenId: 'ou_owner',
    title: '新会话',
    workingDir: '/repo',
    ...over,
  } as Session;
}

function stateFor(over: Partial<SessionTagState> = {}): SessionTagState {
  return {
    nonce: 'n1',
    messageId: 'om_card',
    options: parseSessionTagOptions(JSON.stringify(PROVIDER))!,
    selection: { path: [], toggles: { team: false } },
    seq: 0,
    sentAt: '2026-10-28T00:00:00.000Z',
    ...over,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function currentLine(cardJson: string): string {
  const md = JSON.parse(cardJson).body.elements.filter((e: any) => e.tag === 'markdown');
  return String(md.at(-1)?.content ?? '');
}

describe('1. clearSessionTag & clearSessionTagViaSubmit concurrency, persist passthrough, and timer cleanup', () => {
  beforeEach(() => {
    durableTags.clear();
  });

  afterEach(async () => {
    await flush();
  });

  it('clearSessionTag enforces optional expected { seq, nonce } guard without deleting mismatched state', () => {
    const initial = stateFor({ seq: 3, nonce: 'n_curr', selection: { path: ['recA'], toggles: { team: false } } });
    const session = baseSession({ sessionTag: initial });
    const persist = vi.fn();

    expect(clearSessionTag(session, persist, { seq: 2, nonce: 'n_curr' })).toBe('busy');
    expect(session.sessionTag).toBe(initial);
    expect(persist).not.toHaveBeenCalled();

    expect(clearSessionTag(session, persist, { seq: 3, nonce: 'n_old' })).toBe('busy');
    expect(session.sessionTag).toBe(initial);
    expect(persist).not.toHaveBeenCalled();

    expect(clearSessionTag(session, persist, { seq: 3, nonce: 'n_curr' })).toBe('cleared');
    expect(session.sessionTag).toBeUndefined();
    expect(persist).toHaveBeenCalledOnce();
  });

  it('clearSessionTagViaSubmit does not blindly delete or falsely report cleared when a newer click advances seq during submit', async () => {
    const initial = stateFor({ seq: 1, submittedSeq: 1, selection: { path: ['recA'], toggles: { team: false } } });
    const session = baseSession({ sessionTag: initial });
    durableTags.set(session.sessionId, structuredClone(initial));

    const clearGate = deferred<{ ok: boolean }>();
    const clickGate = deferred<{ ok: boolean }>();
    const run = vi.fn((_cmd: string, payload: { seq?: number }) => (
      payload.seq === 2 ? clearGate.promise : clickGate.promise
    ));
    const patchCard = vi.fn(async () => {});
    const persist = vi.fn();

    const clearPromise = clearSessionTagViaSubmit(session, 'app_1', {
      getConfig: () => CFG,
      persist,
      submitEnv: { run, patchCard, sleep: async () => {} },
    });

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(session.sessionTag).toMatchObject({ seq: 2, selection: { path: [] } });

    // A user click lands while the clear submit is still running (seq -> 3).
    const clickRes = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_PICK_ACTION },
      option: 'recB',
      operatorOpenId: 'ou_owner',
      larkAppId: 'app_1',
      cardMessageId: 'om_card',
    }, {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => false,
      getConfig: () => CFG,
      persist,
      run,
      submitEnv: { patchCard, sleep: async () => {} },
    });
    expect(clickRes.card).toBeDefined();
    expect(session.sessionTag).toMatchObject({ seq: 3, selection: { path: ['recB'] } });

    // Both clear (seq=2) and click (seq=3) succeed; clear must NOT delete seq=3.
    clearGate.resolve({ ok: true });
    clickGate.resolve({ ok: true });

    const clearResult = await clearPromise;
    await flush();

    expect(clearResult).toBe('busy');
    expect(session.sessionTag).toMatchObject({
      seq: 3,
      submittedSeq: 3,
      selection: { path: ['recB'] },
    });
  });

  it('clearSessionTagViaSubmit refuses deletion and returns busy when nonce rotated before post-clear delete', async () => {
    const initial = stateFor({ seq: 1, nonce: 'n1', selection: { path: ['recA'], toggles: { team: false } } });
    const session = baseSession({ sessionTag: initial });
    const rotated = baseSession({
      sessionId: session.sessionId,
      sessionTag: stateFor({ seq: 2, nonce: 'n_rotated', selection: { path: [], toggles: { team: false } } }),
    });
    const persist = vi.fn();
    let resolveCalls = 0;

    const result = await clearSessionTagViaSubmit(session, 'app_1', {
      getConfig: () => CFG,
      persist,
      submitEnv: {
        run: vi.fn(async () => ({ ok: true })),
        patchCard: vi.fn(async () => {}),
        sleep: async () => {},
        resolve: () => {
          resolveCalls += 1;
          // settleSubmit sees session (seq=2, n1); post-clear lookup sees rotated session (n_rotated).
          return resolveCalls === 1 ? session : rotated;
        },
      },
    });

    expect(result).toBe('busy');
    expect(rotated.sessionTag).toMatchObject({ seq: 2, nonce: 'n_rotated' });
  });

  it('clearSessionTagViaSubmit forwards overrides.persist on both delete branches and rolls back memory on persist error', async () => {
    // Branch 1: no config (local-only delete)
    const tagA = stateFor({ seq: 1, selection: { path: ['recA'], toggles: { team: false } } });
    const sessionA = baseSession({ sessionTag: tagA });
    const failingLocalPersist = vi.fn(() => {
      throw new Error('local delete disk full');
    });

    const localResult = await clearSessionTagViaSubmit(sessionA, 'app_1', {
      getConfig: () => undefined,
      persist: failingLocalPersist,
    });
    expect(localResult).toBe('failed');
    expect(failingLocalPersist).toHaveBeenCalledOnce();
    expect(sessionA.sessionTag).toBe(tagA);

    // Branch 2: with config (post-submit delete fails after submit succeeded)
    const tagB = stateFor({ seq: 1, selection: { path: ['recA'], toggles: { team: false } } });
    const sessionB = baseSession({ sessionTag: tagB });
    let sawDeleteAttempt = false;
    const deleteFailurePersist = vi.fn((s: Session) => {
      if (s.sessionTag === undefined) {
        sawDeleteAttempt = true;
        throw new Error('post-submit delete disk full');
      }
    });

    const submitClearResult = await clearSessionTagViaSubmit(sessionB, 'app_1', {
      getConfig: () => CFG,
      persist: deleteFailurePersist,
      submitEnv: {
        run: vi.fn(async () => ({ ok: true })),
        patchCard: vi.fn(async () => {}),
        sleep: async () => {},
      },
    });

    expect(submitClearResult).toBe('failed');
    expect(sawDeleteAttempt).toBe(true);
    // Memory must be rolled back to the durably settled tombstone, not cleared.
    expect(sessionB.sessionTag).toMatchObject({
      seq: 2,
      submittedSeq: 2,
      selection: { path: [] },
    });
  });

  it('clearSessionTagViaSubmit always clears its 240s race timer in finally on both ok and failed paths', async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const createdRaceTimers: ReturnType<typeof setTimeout>[] = [];
    const origSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
      const handle = origSetTimeout(fn, ms, ...args);
      if (ms === 240_000) createdRaceTimers.push(handle);
      return handle;
    }) as typeof setTimeout);

    try {
      const sessionOk = baseSession({ sessionTag: stateFor({ seq: 1, selection: { path: ['recA'], toggles: { team: false } } }) });
      const okResult = await clearSessionTagViaSubmit(sessionOk, 'app_1', {
        getConfig: () => CFG,
        persist: vi.fn(),
        submitEnv: { run: async () => ({ ok: true }), patchCard: async () => {}, sleep: async () => {} },
      });
      expect(okResult).toBe('cleared');

      const sessionFail = baseSession({ sessionTag: stateFor({ seq: 1, selection: { path: ['recA'], toggles: { team: false } } }) });
      const failResult = await clearSessionTagViaSubmit(sessionFail, 'app_1', {
        getConfig: () => CFG,
        persist: vi.fn(),
        submitEnv: { run: async () => ({ ok: false, error: 'boom' }), patchCard: async () => {}, sleep: async () => {} },
      });
      expect(failResult).toBe('failed');

      expect(createdRaceTimers).toHaveLength(2);
      const clearedHandles = new Set(clearTimeoutSpy.mock.calls.map(c => c[0]));
      for (const handle of createdRaceTimers) {
        expect(clearedHandles.has(handle)).toBe(true);
      }
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });
});

describe('2. handleSessionTagCardAction validation-before-mutation and complete rollback', () => {
  beforeEach(() => {
    durableTags.clear();
  });

  afterEach(async () => {
    await flush();
  });

  it('does not pollute sessionTag.messageId when pick, toggle, or child validation rejects the action', () => {
    const original = stateFor({ messageId: '', seq: 1, selection: { path: ['recA'], toggles: { team: false } } });
    const session = baseSession({ sessionTag: original });
    const persist = vi.fn();
    const run = vi.fn(async () => ({ ok: true }));
    const deps = {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => false,
      getConfig: () => CFG,
      persist,
      run,
      submitEnv: { patchCard: async () => {}, sleep: async () => {} },
    };

    const badPick = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_PICK_ACTION },
      option: 'unknown_option',
      operatorOpenId: 'ou_owner',
      larkAppId: 'app_1',
      cardMessageId: 'om_leaked_1',
    }, deps);
    expect(badPick.toast?.type).toBe('warning');
    expect(session.sessionTag).toBe(original);
    expect(session.sessionTag!.messageId).toBe('');

    const badToggle = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_TOGGLE_ACTION, key: 'nonexistent', to: 'on' },
      option: undefined,
      operatorOpenId: 'ou_owner',
      larkAppId: 'app_1',
      cardMessageId: 'om_leaked_2',
    }, deps);
    expect(badToggle.toast?.type).toBe('warning');
    expect(session.sessionTag).toBe(original);
    expect(session.sessionTag!.messageId).toBe('');

    const badChild = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_CHILD_ACTION, parent: 'recB' },
      option: 'recA1',
      operatorOpenId: 'ou_owner',
      larkAppId: 'app_1',
      cardMessageId: 'om_leaked_3',
    }, deps);
    expect(badChild.toast?.type).toBe('warning');
    expect(session.sessionTag).toBe(original);
    expect(session.sessionTag!.messageId).toBe('');
    expect(persist).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('rolls back messageId to originalState when persist fails on the !next && recordedMessageId path', () => {
    const original = stateFor({ messageId: '', seq: 1, selection: { path: ['recA'], toggles: { team: false } } });
    const session = baseSession({ sessionTag: original });
    const persist = vi.fn(() => {
      throw new Error('persist messageId failed');
    });

    const res = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_PICK_ACTION },
      option: 'recA', // re-picking current value -> !next, with recordedMessageId=true
      operatorOpenId: 'ou_owner',
      larkAppId: 'app_1',
      cardMessageId: 'om_new_id',
    }, {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => false,
      getConfig: () => CFG,
      persist,
      run: vi.fn(async () => ({ ok: true })),
      submitEnv: { patchCard: async () => {}, sleep: async () => {} },
    });

    expect(persist).toHaveBeenCalledOnce();
    expect(session.sessionTag).toBe(original);
    expect(session.sessionTag!.messageId).toBe('');
    expect(res.card).toBeDefined();
  });

  it('rolls back both selection/seq and cardMessageId to originalState when persist fails on the next path', () => {
    const original = stateFor({ messageId: '', seq: 0, selection: { path: [], toggles: { team: false } } });
    const session = baseSession({ sessionTag: original });
    const run = vi.fn(async () => ({ ok: true }));
    const persist = vi.fn(() => {
      throw new Error('persist next failed');
    });

    const res = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_PICK_ACTION },
      option: 'recA',
      operatorOpenId: 'ou_owner',
      larkAppId: 'app_1',
      cardMessageId: 'om_should_rollback',
    }, {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => false,
      getConfig: () => CFG,
      persist,
      run,
      submitEnv: { patchCard: async () => {}, sleep: async () => {} },
    });

    expect(res.toast?.type).toBe('error');
    expect(run).not.toHaveBeenCalled();
    expect(session.sessionTag).toBe(original);
    expect(session.sessionTag!.messageId).toBe('');
    expect(session.sessionTag!.seq).toBe(0);
    expect(session.sessionTag!.selection.path).toEqual([]);
  });
});

describe('3. atomic persistence guards (persistSessionTagAtomically) and persist-failure rollbacks', () => {
  beforeEach(() => {
    durableTags.clear();
  });

  afterEach(async () => {
    await flush();
  });

  it('atomic conditional delete refuses to erase a durable row whose seq or nonce advanced', async () => {
    // Case A: clearSessionTag sees stale memory (seq=1) while durable row moved to seq=2
    const staleTag = stateFor({ seq: 1, nonce: 'n1', selection: { path: ['recA'], toggles: { team: false } } });
    const newerDurable = stateFor({ seq: 2, nonce: 'n1', selection: { path: ['recB'], toggles: { team: false } } });
    const session = baseSession({ sessionTag: staleTag });
    durableTags.set(session.sessionId, structuredClone(newerDurable));

    const result = clearSessionTag(session);
    expect(result).toBe('busy');
    expect(durableTags.get(session.sessionId)).toMatchObject({ seq: 2, selection: { path: ['recB'] } });
    expect(session.sessionTag).toMatchObject({ seq: 2, selection: { path: ['recB'] } });

    // Case B: offerSessionTagOnSpawn gets empty messageId and attempts to withdraw seq=0 draft,
    // but durable storage has already advanced to seq=1 (same nonce).
    const ds: SessionTagSpawnTarget = {
      session: baseSession(),
      scope: 'thread',
      chatId: 'oc_chat',
      larkAppId: 'app_1',
    };
    const reply = vi.fn(async () => {
      const storedDraft = durableTags.get(ds.session.sessionId)!;
      // Simulate concurrent durable advancement on another worker/hydrate copy.
      durableTags.set(ds.session.sessionId, {
        ...structuredClone(storedDraft),
        seq: 1,
        selection: { path: ['recA'], toggles: { team: false } },
      });
      return '';
    });

    await offerSessionTagOnSpawn(ds, {
      resume: false,
      workingDir: () => '/repo',
      sessionReply: reply,
    }, {
      getConfig: () => CFG,
      run: async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }),
    });

    expect(durableTags.get(ds.session.sessionId)).toMatchObject({ seq: 1, selection: { path: ['recA'] } });
    expect(ds.session.sessionTag).toMatchObject({ seq: 1, selection: { path: ['recA'] } });
  });

  it('atomic partial patch merges messageId on same nonce without clobbering newer durable seq/submittedSeq, and refuses overwrite on rotated nonce', async () => {
    // Same nonce: durable advances to seq=1, submittedSeq=1 while sessionReply is in flight
    const dsSame: SessionTagSpawnTarget = {
      session: baseSession(),
      scope: 'thread',
      chatId: 'oc_chat',
      larkAppId: 'app_1',
    };
    const patchCard = vi.fn(async () => {});
    await offerSessionTagOnSpawn(dsSame, {
      resume: false,
      workingDir: () => '/repo',
      sessionReply: async () => {
        const storedDraft = durableTags.get(dsSame.session.sessionId)!;
        durableTags.set(dsSame.session.sessionId, {
          ...structuredClone(storedDraft),
          seq: 1,
          submittedSeq: 1,
          selection: { path: ['recA'], toggles: { team: false } },
        });
        return 'om_merged_id';
      },
    }, {
      getConfig: () => CFG,
      run: async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }),
      submitEnv: { patchCard, sleep: async () => {} },
    });
    await flush();

    expect(durableTags.get(dsSame.session.sessionId)).toMatchObject({
      seq: 1,
      submittedSeq: 1,
      messageId: 'om_merged_id',
      selection: { path: ['recA'] },
    });
    expect(dsSame.session.sessionTag).toMatchObject({
      seq: 1,
      submittedSeq: 1,
      messageId: 'om_merged_id',
    });

    // Different nonce: durable rotated to another nonce while sessionReply was in flight
    const dsRotated: SessionTagSpawnTarget = {
      session: baseSession(),
      scope: 'thread',
      chatId: 'oc_chat',
      larkAppId: 'app_1',
    };
    await offerSessionTagOnSpawn(dsRotated, {
      resume: false,
      workingDir: () => '/repo',
      sessionReply: async () => {
        const storedDraft = durableTags.get(dsRotated.session.sessionId)!;
        durableTags.set(dsRotated.session.sessionId, {
          ...structuredClone(storedDraft),
          nonce: 'rotated_other_nonce',
          messageId: 'om_newer_card',
          seq: 2,
        });
        return 'om_old_card';
      },
    }, {
      getConfig: () => CFG,
      run: async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }),
      submitEnv: { patchCard: async () => {}, sleep: async () => {} },
    });

    expect(durableTags.get(dsRotated.session.sessionId)).toMatchObject({
      nonce: 'rotated_other_nonce',
      messageId: 'om_newer_card',
      seq: 2,
    });
    expect(dsRotated.session.sessionTag).toMatchObject({
      nonce: 'rotated_other_nonce',
      messageId: 'om_newer_card',
      seq: 2,
    });
  });

  it('offerSessionTagOnSpawn rolls back workingDir backfill, empty-draft withdraw, and messageId backfill on persist error', async () => {
    // 1) workingDir backfill persist failure
    const originalTag = stateFor({ seq: 1, submittedSeq: 1, workingDir: undefined });
    const dsBackfill: SessionTagSpawnTarget = {
      session: baseSession({ sessionTag: originalTag }),
      scope: 'thread',
      chatId: 'oc_chat',
      larkAppId: 'app_1',
    };
    await offerSessionTagOnSpawn(dsBackfill, {
      resume: true,
      workingDir: () => '/resolved/dir',
      sessionReply: vi.fn(async () => 'om_unused'),
    }, {
      getConfig: () => CFG,
      persist: () => { throw new Error('workingDir persist failed'); },
    });
    expect(dsBackfill.session.sessionTag).toBe(originalTag);
    expect(dsBackfill.session.sessionTag!.workingDir).toBeUndefined();

    // 2) empty-draft withdraw persist failure (!messageId)
    const dsWithdraw: SessionTagSpawnTarget = {
      session: baseSession(),
      scope: 'thread',
      chatId: 'oc_chat',
      larkAppId: 'app_1',
    };
    let withdrawCalls = 0;
    await offerSessionTagOnSpawn(dsWithdraw, {
      resume: false,
      workingDir: () => '/repo',
      sessionReply: async () => '',
    }, {
      getConfig: () => CFG,
      run: async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }),
      persist: () => {
        withdrawCalls += 1;
        if (withdrawCalls === 2) throw new Error('withdraw persist failed');
      },
    });
    expect(dsWithdraw.session.sessionTag).toMatchObject({ seq: 0, messageId: '' });

    // 3) messageId backfill persist failure after sessionReply
    const dsMsgId: SessionTagSpawnTarget = {
      session: baseSession(),
      scope: 'thread',
      chatId: 'oc_chat',
      larkAppId: 'app_1',
    };
    const patchCard = vi.fn(async () => {});
    let msgIdCalls = 0;
    await offerSessionTagOnSpawn(dsMsgId, {
      resume: false,
      workingDir: () => '/repo',
      sessionReply: async () => 'om_should_rollback',
    }, {
      getConfig: () => CFG,
      run: async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }),
      persist: () => {
        msgIdCalls += 1;
        if (msgIdCalls === 2) throw new Error('messageId persist failed');
      },
      submitEnv: { patchCard, sleep: async () => {} },
    });
    expect(dsMsgId.session.sessionTag).toMatchObject({ seq: 0, messageId: '' });
    expect(patchCard).not.toHaveBeenCalled();
  });

  it('resendSessionTagCard rolls back messageId on persist error and skips requestCardPatch', async () => {
    const session = baseSession({ sessionTag: stateFor({ seq: 2, submittedSeq: 2, cardExpired: true }) });
    const ds: SessionTagSpawnTarget = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' };
    const patchCard = vi.fn(async () => {});
    let calls = 0;

    const result = await resendSessionTagCard(ds, {
      sessionReply: async () => 'om_resent_fail',
    }, {
      persist: () => {
        calls += 1;
        if (calls === 2) throw new Error('resend messageId persist failed');
      },
      submitEnv: { patchCard, sleep: async () => {} },
    });

    expect(result).toEqual({ ok: false, reason: 'publish_failed' });
    expect(session.sessionTag!.messageId).toBe('');
    expect(patchCard).not.toHaveBeenCalled();
  });

  it('settleSubmit rolls back submittedSeq/failedSeq and does not call requestCardPatch when persist throws', async () => {
    // 1) ok outcome persist failure
    const sessionOk = baseSession({ sessionTag: stateFor({ seq: 1, submittedSeq: 0 }) });
    const patchOk = vi.fn(async () => {});
    resubmitPendingSessionTag(sessionOk, {
      getConfig: () => CFG,
      findLive: () => sessionOk,
      run: async () => ({ ok: true }),
      persist: () => { throw new Error('settle ok persist failed'); },
      patchCard: patchOk,
      sleep: async () => {},
    });
    await flush();
    expect(sessionOk.sessionTag).toMatchObject({ seq: 1, submittedSeq: 0 });
    expect(patchOk).not.toHaveBeenCalled();

    // 2) failed outcome persist failure
    const sessionFail = baseSession({ sessionTag: stateFor({ seq: 1, submittedSeq: 0 }) });
    const patchFail = vi.fn(async () => {});
    resubmitPendingSessionTag(sessionFail, {
      getConfig: () => CFG,
      findLive: () => sessionFail,
      run: async () => ({ ok: false, error: 'boom' }),
      persist: () => { throw new Error('settle fail persist failed'); },
      patchCard: patchFail,
      sleep: async () => {},
    });
    await flush();
    expect(sessionFail.sessionTag!.failedSeq).toBeUndefined();
    expect(patchFail).not.toHaveBeenCalled();
  });

  it('markCardExpired, markCardSyncPending, and clearCardSyncPending roll back memory when persist throws', async () => {
    // 1) markCardExpired rollback
    const sessionExp = baseSession({ sessionTag: stateFor({ seq: 1, submittedSeq: 0 }) });
    let expPersistCalls = 0;
    resubmitPendingSessionTag(sessionExp, {
      getConfig: () => CFG,
      findLive: () => sessionExp,
      run: async () => ({ ok: true }),
      patchCard: async () => { throw Object.assign(new Error('expired'), { code: 230031 }); },
      sleep: async () => {},
      persist: () => {
        expPersistCalls += 1;
        // 1st call: settleSubmit succeeds; 2nd call: markCardExpired throws
        if (expPersistCalls === 2) throw new Error('expire persist failed');
      },
    });
    await flush();
    expect(sessionExp.sessionTag!.submittedSeq).toBe(1);
    expect(sessionExp.sessionTag!.cardExpired).toBeUndefined();

    // 2) markCardSyncPending rollback
    const sessionMark = baseSession({ sessionTag: stateFor({ seq: 1, submittedSeq: 0 }) });
    let markPersistCalls = 0;
    resubmitPendingSessionTag(sessionMark, {
      getConfig: () => CFG,
      findLive: () => sessionMark,
      run: async () => ({ ok: true }),
      patchCard: async () => { throw Object.assign(new Error('temp 500'), { status: 500 }); },
      sleep: async () => {},
      persist: () => {
        markPersistCalls += 1;
        // 1st call: settleSubmit succeeds; 2nd call: markCardSyncPending throws
        if (markPersistCalls === 2) throw new Error('mark pending persist failed');
      },
    });
    await flush();
    expect(sessionMark.sessionTag!.submittedSeq).toBe(1);
    expect(sessionMark.sessionTag!.cardSyncPending).toBeUndefined();

    // 3) clearCardSyncPending rollback
    const sessionClear = baseSession({
      sessionTag: stateFor({ seq: 1, submittedSeq: 1, cardSyncPending: true }),
    });
    resubmitPendingSessionTag(sessionClear, {
      getConfig: () => CFG,
      findLive: () => sessionClear,
      run: vi.fn(async () => ({ ok: true })),
      patchCard: vi.fn(async () => {}),
      sleep: async () => {},
      persist: () => { throw new Error('clear pending persist failed'); },
    });
    await flush();
    expect(sessionClear.sessionTag!.cardSyncPending).toBe(true);
  });
});

describe('4. submit lane onSettled settlement and card patch lane stale/expired guards', () => {
  beforeEach(() => {
    durableTags.clear();
  });

  afterEach(async () => {
    await flush();
  });

  it('enqueueSubmit notifies displaced lane.pending job as superseded instead of hanging clearSessionTagViaSubmit', async () => {
    const session = baseSession({
      sessionTag: stateFor({ seq: 1, submittedSeq: 0, selection: { path: ['recA'], toggles: { team: false } } }),
    });
    const backlogGate = deferred<{ ok: boolean }>();
    const run = vi.fn((_cmd: string, payload: { seq?: number }) => (
      payload.seq === 1 ? backlogGate.promise : Promise.resolve({ ok: true })
    ));
    const patchCard = vi.fn(async () => {});
    const persist = vi.fn();

    let injectedBacklog = false;
    const clearPromise = clearSessionTagViaSubmit(session, 'app_1', {
      getConfig: () => CFG,
      persist: s => {
        persist(s);
        // Simulate a concurrent backlog submit taking lane.running (seq=1) right
        // before clearJob (seq=2) enters enqueueSubmit, placing clearJob in lane.pending.
        if (!injectedBacklog) {
          injectedBacklog = true;
          const backlogSnapshot: Session = {
            ...session,
            sessionTag: stateFor({ seq: 1, submittedSeq: 0, selection: { path: ['recA'], toggles: { team: false } } }),
          };
          resubmitPendingSessionTag(backlogSnapshot, {
            getConfig: () => CFG,
            findLive: () => session,
            persist,
            run,
            patchCard,
            sleep: async () => {},
          });
        }
      },
      submitEnv: { run, patchCard, sleep: async () => {} },
    });

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));

    // A newer card click (seq=3) overwrites lane.pending (clearJob seq=2).
    // enqueueSubmit must fire clearJob.onSettled('superseded') immediately.
    const clickRes = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_PICK_ACTION },
      option: 'recB',
      operatorOpenId: 'ou_owner',
      larkAppId: 'app_1',
      cardMessageId: 'om_card',
    }, {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => false,
      getConfig: () => CFG,
      persist,
      run,
      submitEnv: { patchCard, sleep: async () => {} },
    });
    expect(clickRes.card).toBeDefined();

    // Must settle promptly without waiting for the 240s timeout (and even before backlogGate resolves!).
    const clearResult = await clearPromise;
    expect(clearResult).toBe('failed');

    backlogGate.resolve({ ok: true });
    await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(3));
    expect(session.sessionTag).toMatchObject({ seq: 3, submittedSeq: 3, selection: { path: ['recB'] } });
  }, 5_000);

  it('drainSubmitLane catch/finally settles running and pending jobs as failed when waitGroupGone throws (no 240s hang)', async () => {
    const session = baseSession({ sessionTag: stateFor() });
    const seedGate = deferred<{ ok: boolean; timedOut?: boolean; processGroupStillAlive?: boolean; processGroupId?: number }>();
    const seedRun = vi.fn(() => seedGate.promise);
    const patchCard = vi.fn(async () => {});
    const persist = vi.fn();

    // Seed session quarantine via a submit whose process group survives SIGKILL.
    handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_PICK_ACTION },
      option: 'recA',
      operatorOpenId: 'ou_owner',
      larkAppId: 'app_1',
      cardMessageId: 'om_card',
    }, {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => false,
      getConfig: () => CFG,
      persist,
      run: seedRun,
      submitEnv: { patchCard, sleep: async () => {} },
    });
    await vi.waitFor(() => expect(seedRun).toHaveBeenCalledOnce());
    seedGate.resolve({ ok: false, timedOut: true, processGroupStillAlive: true, processGroupId: 919101 });
    await flush();
    expect(session.sessionTag).toMatchObject({ seq: 1, failedSeq: 1 });

    // Now /tag clear hits the quarantine gate whose waitGroupGone rejects unexpectedly.
    const waitGroupGone = vi.fn(async () => {
      throw new Error('process table unavailable');
    });
    const clearRun = vi.fn(async () => ({ ok: true }));

    const clearResult = await clearSessionTagViaSubmit(session, 'app_1', {
      getConfig: () => CFG,
      persist,
      submitEnv: { run: clearRun, patchCard, sleep: async () => {}, waitGroupGone },
    });

    expect(waitGroupGone).toHaveBeenCalledWith(919101);
    expect(clearRun).not.toHaveBeenCalled();
    expect(clearResult).toBe('failed');
    expect(session.sessionTag).toMatchObject({ seq: 2, failedSeq: 2 });
    expect(sessionTagSyncStatus(session.sessionTag!)).toBe('failed');
    // Lane must be torn down cleanly so subsequent operations are not stuck busy.
    expect(clearSessionTag(session, persist)).toBe('cleared');
  }, 5_000);

  it('drainCardPatchLane skips cards already marked cardExpired without calling patchCard', async () => {
    // 1) cardSyncPending repaint on an expired card
    const expiredPending = baseSession({
      sessionTag: stateFor({ seq: 1, submittedSeq: 1, cardExpired: true, cardSyncPending: true }),
    });
    const patchCard = vi.fn(async () => {});
    resubmitPendingSessionTag(expiredPending, {
      getConfig: () => CFG,
      findLive: () => expiredPending,
      run: vi.fn(async () => ({ ok: true })),
      patchCard,
      sleep: async () => {},
      persist: vi.fn(),
    });
    await flush();
    expect(patchCard).not.toHaveBeenCalled();

    // 2) submit settlement when card is already marked cardExpired
    const expiredSubmit = baseSession({
      sessionTag: stateFor({ seq: 2, submittedSeq: 1, cardExpired: true }),
    });
    const run = vi.fn(async () => ({ ok: true }));
    resubmitPendingSessionTag(expiredSubmit, {
      getConfig: () => CFG,
      findLive: () => expiredSubmit,
      run,
      patchCard,
      sleep: async () => {},
      persist: vi.fn(),
    });
    await vi.waitFor(() => expect(expiredSubmit.sessionTag!.submittedSeq).toBe(2));
    await flush();
    expect(run).toHaveBeenCalledOnce();
    expect(patchCard).not.toHaveBeenCalled();
  });

  it('patchCardWithRetry rechecks cardVersion before retrying and immediately aborts stale retries when state advances', async () => {
    const session = baseSession({
      sessionTag: stateFor({
        seq: 1,
        submittedSeq: 1,
        cardSyncPending: true,
        selection: { path: ['recA'], toggles: { team: false } },
      }),
    });
    const sleepGate = deferred<void>();
    const patchedLines: string[] = [];
    let staleAttemptCount = 0;
    const patchCard = vi.fn(async (_app: string, _msgId: string, cardJson: string) => {
      const line = currentLine(cardJson);
      patchedLines.push(line);
      if (line.includes('核心服务性能优化')) {
        staleAttemptCount += 1;
        throw Object.assign(new Error('transient 500'), { status: 500 });
      }
    });
    const sleep = vi.fn(async () => {
      await sleepGate.promise;
    });

    // Trigger seq=1 pending repaint; attempt 1 fails with 500 and pauses in backoff sleep.
    resubmitPendingSessionTag(session, {
      getConfig: () => CFG,
      findLive: () => session,
      run: vi.fn(async () => ({ ok: true })),
      patchCard,
      sleep,
      persist: vi.fn(),
    });
    await vi.waitFor(() => expect(sleep).toHaveBeenCalledOnce());
    expect(staleAttemptCount).toBe(1);

    // While seq=1 is in backoff, user clicks recB (seq=2) and submit succeeds.
    const submitRun = vi.fn(async () => ({ ok: true }));
    handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_PICK_ACTION },
      option: 'recB',
      operatorOpenId: 'ou_owner',
      larkAppId: 'app_1',
      cardMessageId: 'om_card',
    }, {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => false,
      getConfig: () => CFG,
      persist: vi.fn(),
      run: submitRun,
      submitEnv: { patchCard, sleep: async () => {} },
    });
    await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(2));

    // Release seq=1's backoff sleep. It must detect cardVersion changed, abort attempts 2 & 3
    // of stale seq=1 immediately, and repaint seq=2 instead.
    sleepGate.resolve();
    await vi.waitFor(() => expect(patchedLines.some(line => line.includes('通用项目') && line.includes('已同步'))).toBe(true));
    await flush();

    // Stale seq=1 was only attempted ONCE (never retried after state advanced).
    expect(staleAttemptCount).toBe(1);
    expect(session.sessionTag).toMatchObject({ seq: 2, submittedSeq: 2 });
    expect(session.sessionTag!.cardSyncPending).toBeUndefined();
    expect(patchedLines.at(-1)).toContain('通用项目');
    expect(patchedLines.at(-1)).toContain('已同步');
  });

  it('keeps SESSION_TAG_SUBMIT_ATTEMPTS intact for normal failure paths', async () => {
    const session = baseSession({
      sessionTag: stateFor({ seq: 1, selection: { path: ['recA'], toggles: { team: false } } }),
    });
    const run = vi.fn(async () => ({ ok: false, error: 'still down' }));
    const result = await clearSessionTagViaSubmit(session, 'app_1', {
      getConfig: () => CFG,
      persist: vi.fn(),
      submitEnv: { run, patchCard: async () => {}, sleep: async () => {} },
    });
    expect(result).toBe('failed');
    expect(run).toHaveBeenCalledTimes(SESSION_TAG_SUBMIT_ATTEMPTS);
  });
});
