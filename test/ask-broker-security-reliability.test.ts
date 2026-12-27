/**
 * Pure behavioral security & reliability tests for ask-broker:
 * - Permission Origin Fence closure across submitAsk / submitAskChoices /
 *   submitAskFromDesktop / reattachByRequest / sameIdentity
 * - Multi-select duplicate option key rejection
 * - Single-flight card dispatch guard under disconnect/reconnect storms
 * - Expired reconnect / replay liveness adjudication without dead cards
 * - Unified routing & listing liveness adjudication
 * - Idempotent restorePersistedAsks dedup without timer leaks
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _getPending,
  _pendingCount,
  _resetForTest,
  _setHandoffRetentionForTest,
  findPendingAskByAnchor,
  findPendingLegacyAskByCard,
  getAskSnapshot,
  isPermissionAskOriginCurrent,
  listPendingAsks,
  listPendingAsksByAnchor,
  registerAsk,
  registerHostAsk,
  restorePersistedAsks,
  setAskPersistStore,
  setCanTalkChecker,
  setCardDispatcher,
  setExplicitAskSessionChecker,
  submitAsk,
  submitAskChoices,
  submitAskFromDesktop,
  submitDocumentAskReply,
} from '../src/core/ask-broker.js';
import {
  askKeyFor,
  createAskPersistStore,
  type PersistedAsk,
} from '../src/core/ask-persist-store.js';
import type {
  AskCardDispatcher,
  AskOption,
  AskResult,
  CreateAskInput,
  PendingAsk,
} from '../src/core/ask-types.js';

const APP = 'cli_sec_app';
const CHAT = 'oc_sec_chat';
const ROOT = 'om_sec_root';
const SESSION = 'sess-sec-1';

const PERMISSION_AUTO_OPTIONS: AskOption[] = [
  { key: 'allow', label: '允许执行' },
  { key: 'allow_always', label: '允许，以后本 Bot 自动允许' },
  { key: 'deny', label: '拒绝' },
];

const MULTI_OPTIONS: AskOption[] = [
  { key: 'a', label: 'A' },
  { key: 'b', label: 'B' },
  { key: 'c', label: 'C' },
];

const tempDirs: string[] = [];

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-ask-sec-'));
  tempDirs.push(dir);
  return createAskPersistStore(dir);
}

function makePermissionInput(over: Partial<CreateAskInput> = {}): CreateAskInput {
  return {
    larkAppId: APP,
    chatId: CHAT,
    rootMessageId: ROOT,
    sessionId: SESSION,
    originKind: 'hook',
    requestId: 'perm-req-1',
    backendSurvivesRestart: true,
    timeoutMs: 60_000,
    questions: [{
      prompt: 'Tool: Bash\nCommand: echo ok',
      multiSelect: false,
      allowCustom: false,
      options: PERMISSION_AUTO_OPTIONS,
    }],
    ...over,
  };
}

function makeMultiInput(over: Partial<CreateAskInput> = {}): CreateAskInput {
  return {
    larkAppId: APP,
    chatId: CHAT,
    rootMessageId: ROOT,
    sessionId: SESSION,
    originKind: 'explicit',
    timeoutMs: 10_000,
    questions: [{
      prompt: 'Select multiple items',
      multiSelect: true,
      options: MULTI_OPTIONS,
    }],
    ...over,
  };
}

function makeDispatcher(
  customSend?: AskCardDispatcher['send'],
): AskCardDispatcher & {
  sendCalls: PendingAsk[];
  settleCalls: Array<{ ask: PendingAsk; result: AskResult }>;
} {
  const sendCalls: PendingAsk[] = [];
  const settleCalls: Array<{ ask: PendingAsk; result: AskResult }> = [];
  return {
    async send(ask, isActive) {
      sendCalls.push(ask);
      if (customSend) return customSend(ask, isActive);
      return { messageId: `om_card_${sendCalls.length}` };
    },
    onSettle(ask, result) {
      settleCalls.push({ ask, result });
    },
    sendCalls,
    settleCalls,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  _resetForTest();
  setCanTalkChecker(() => true);
});

afterEach(() => {
  vi.useRealTimers();
  _resetForTest();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Permission Origin Fence closure & snapshot stripping', () => {
  it('strips internal fence and single-flight fields from snapshots', async () => {
    const store = makeTempStore();
    setAskPersistStore(store);
    const d1 = makeDispatcher();
    setCardDispatcher(d1);

    const ac = new AbortController();
    const p = registerAsk(makePermissionInput({ permissionOriginIsCurrent: () => true }), ac.signal);
    await flushMicrotasks();
    const liveSnap = getAskSnapshot(d1.sendCalls[0]!.askId)! as unknown as Record<string, unknown>;
    expect('restoredWithoutPermissionFence' in liveSnap).toBe(false);
    expect('cardDispatchInFlight' in liveSnap).toBe(false);

    ac.abort();
    await p;

    _resetForTest();
    setCanTalkChecker(() => true);
    setAskPersistStore(store);
    setCardDispatcher(makeDispatcher());
    expect(restorePersistedAsks(Date.now(), APP)).toBe(1);

    const restoredSnap = listPendingAsks()[0]! as unknown as Record<string, unknown>;
    expect('restoredWithoutPermissionFence' in restoredSnap).toBe(false);
    expect('cardDispatchInFlight' in restoredSnap).toBe(false);
  });

  it('keeps restored hook permission ask fenced against allow_always after fenceless reattach', async () => {
    const store = makeTempStore();
    setAskPersistStore(store);
    const d1 = makeDispatcher();
    setCardDispatcher(d1);

    const ac = new AbortController();
    const first = registerAsk(makePermissionInput({ permissionOriginIsCurrent: () => true }), ac.signal);
    await flushMicrotasks();
    ac.abort();
    await first;

    // Simulate daemon restart: restore without any live permissionOriginIsCurrent fence
    _resetForTest();
    setCanTalkChecker(() => true);
    setAskPersistStore(store);
    const d2 = makeDispatcher();
    setCardDispatcher(d2);
    expect(restorePersistedAsks(Date.now(), APP)).toBe(1);
    const restored = listPendingAsks()[0]!;
    expect(isPermissionAskOriginCurrent(restored.askId)).toBe(false);

    // Reattach WITHOUT providing a new permissionOriginIsCurrent (sets dormant = false)
    const reattached = registerAsk(makePermissionInput());
    await flushMicrotasks();
    expect(d2.sendCalls).toHaveLength(0);
    // Must STILL be fenced — dormant=false must not unlock allow_always
    expect(isPermissionAskOriginCurrent(restored.askId)).toBe(false);

    expect(
      submitAsk({
        askId: restored.askId,
        nonce: restored.nonce,
        by: 'ou_owner',
        selections: [['allow_always']],
      }),
    ).toBe('already_settled');

    const result = await reattached;
    expect(result).toMatchObject({
      kind: 'invalidated',
      failureCode: 'permission_origin_changed',
    });
  });

  it('rejects allow_always via submitAskChoices on a restored permission ask (dormant and reattached)', async () => {
    const store = makeTempStore();
    setAskPersistStore(store);
    const d1 = makeDispatcher();
    setCardDispatcher(d1);

    const ac = new AbortController();
    const first = registerAsk(makePermissionInput({ permissionOriginIsCurrent: () => true }), ac.signal);
    await flushMicrotasks();
    ac.abort();
    await first;

    // Restart and keep dormant -> submitAskChoices with allow_always must fail closed
    _resetForTest();
    setCanTalkChecker(() => true);
    setAskPersistStore(store);
    setCardDispatcher(makeDispatcher());
    expect(restorePersistedAsks(Date.now(), APP)).toBe(1);
    const restored = listPendingAsks()[0]!;

    const outcome = submitAskChoices({
      askId: restored.askId,
      nonce: restored.nonce,
      by: 'ou_owner',
      selections: [['allow_always']],
      fields: {},
    });
    expect(outcome).toBe('already_settled');
    expect(getAskSnapshot(restored.askId)?.result).toMatchObject({
      kind: 'invalidated',
      failureCode: 'permission_origin_changed',
    });
  });

  it('reconciles liveness in submitAskChoices if origin changes during canRenderDraft', async () => {
    const d = makeDispatcher();
    setCardDispatcher(d);
    let current = true;
    const waiting = registerAsk(makePermissionInput({ permissionOriginIsCurrent: () => current }));
    await flushMicrotasks();
    const card = d.sendCalls[0]!;

    const outcome = submitAskChoices({
      askId: card.askId,
      nonce: card.nonce,
      by: 'ou_owner',
      selections: [['allow']],
      fields: {},
      canRenderDraft: () => {
        current = false;
        return true;
      },
    });
    expect(outcome).toBe('already_settled');
    await expect(waiting).resolves.toMatchObject({
      kind: 'invalidated',
      failureCode: 'permission_origin_changed',
    });
  });

  it('blocks submitAskFromDesktop when permission origin changed or restored card selects allow_always', async () => {
    const store = makeTempStore();
    setAskPersistStore(store);
    const d1 = makeDispatcher();
    setCardDispatcher(d1);

    // Case 1: live permission ask whose origin flipped to false
    let originOk = true;
    const pLive = registerAsk(makePermissionInput({
      requestId: 'perm-desktop-live',
      permissionOriginIsCurrent: () => originOk,
    }));
    await flushMicrotasks();
    const liveCard = d1.sendCalls[0]!;
    originOk = false;

    expect(
      submitAskFromDesktop({
        askId: liveCard.askId,
        selections: [['allow']],
      }),
    ).toBe('already_settled');
    await expect(pLive).resolves.toMatchObject({
      kind: 'invalidated',
      failureCode: 'permission_origin_changed',
    });

    // Case 2: restored permission ask reattached without fence -> Desktop allow_always rejected
    const ac = new AbortController();
    const pRestored = registerAsk(makePermissionInput({
      requestId: 'perm-desktop-restored',
      permissionOriginIsCurrent: () => true,
    }), ac.signal);
    await flushMicrotasks();
    ac.abort();
    await pRestored;

    _resetForTest();
    setCanTalkChecker(() => true);
    setAskPersistStore(store);
    setCardDispatcher(makeDispatcher());
    expect(restorePersistedAsks(Date.now(), APP)).toBe(1);
    const restored = listPendingAsks()[0]!;
    const reattached = registerAsk(makePermissionInput({ requestId: 'perm-desktop-restored' }));
    await flushMicrotasks();

    expect(
      submitAskFromDesktop({
        askId: restored.askId,
        selections: [['allow_always']],
      }),
    ).toBe('already_settled');
    await expect(reattached).resolves.toMatchObject({
      kind: 'invalidated',
      failureCode: 'permission_origin_changed',
    });
  });

  it('binds new permissionOriginIsCurrent on reattach and immediately settles if already stale', async () => {
    const store = makeTempStore();
    setAskPersistStore(store);
    const d1 = makeDispatcher();
    setCardDispatcher(d1);

    const ac = new AbortController();
    const first = registerAsk(makePermissionInput({ permissionOriginIsCurrent: () => true }), ac.signal);
    await flushMicrotasks();
    ac.abort();
    await first;

    // Subcase A: reattach supplies a stale fence -> settles immediately without sending a card
    _resetForTest();
    setCanTalkChecker(() => true);
    setAskPersistStore(store);
    const d2 = makeDispatcher();
    setCardDispatcher(d2);
    expect(restorePersistedAsks(Date.now(), APP)).toBe(1);

    const staleReattach = await registerAsk(makePermissionInput({
      permissionOriginIsCurrent: () => false,
    }));
    expect(staleReattach).toMatchObject({
      kind: 'invalidated',
      failureCode: 'permission_origin_changed',
    });
    expect(d2.sendCalls).toHaveLength(0);
    expect(_pendingCount()).toBe(0);
  });

  it('binds fresh current permissionOriginIsCurrent on reattach, unlocking allow_always while current', async () => {
    const store = makeTempStore();
    setAskPersistStore(store);
    const d1 = makeDispatcher();
    setCardDispatcher(d1);

    const ac = new AbortController();
    const first = registerAsk(makePermissionInput({ permissionOriginIsCurrent: () => true }), ac.signal);
    await flushMicrotasks();
    ac.abort();
    await first;

    _resetForTest();
    setCanTalkChecker(() => true);
    setAskPersistStore(store);
    setCardDispatcher(makeDispatcher());
    expect(restorePersistedAsks(Date.now(), APP)).toBe(1);
    const restored = listPendingAsks()[0]!;

    const freshFence = () => true;
    const reattached = registerAsk(makePermissionInput({ permissionOriginIsCurrent: freshFence }));
    await flushMicrotasks();
    expect(isPermissionAskOriginCurrent(restored.askId)).toBe(true);

    expect(
      submitAsk({
        askId: restored.askId,
        nonce: restored.nonce,
        by: 'ou_owner',
        selections: [['allow_always']],
      }),
    ).toBe('accepted');
    await expect(reattached).resolves.toMatchObject({
      kind: 'answered',
      answers: [['allow_always']],
    });
  });

  it('normalizes omitted originKind to hook in sameIdentity so permission replays join cleanly', async () => {
    const d = makeDispatcher();
    setCardDispatcher(d);

    const base = makePermissionInput({ permissionOriginIsCurrent: () => true });
    const p1 = registerAsk(base);
    await flushMicrotasks();
    expect(d.sendCalls).toHaveLength(1);

    // Replay omitting originKind (defaults to 'hook') must match the same identity
    const { originKind: _omitted, ...withoutOriginKind } = base;
    const p2 = registerAsk(withoutOriginKind);
    await flushMicrotasks();
    expect(d.sendCalls).toHaveLength(1);

    const card = d.sendCalls[0]!;
    expect(submitAsk({ askId: card.askId, nonce: card.nonce, by: 'ou_owner', selections: [['allow']] })).toBe('accepted');
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ kind: 'answered', answers: [['allow']] });
    expect(r2).toEqual(r1);
  });
});

describe('Multi-select duplicate key validation', () => {
  it('rejects duplicate option keys in submitAsk and submitAskFromDesktop', async () => {
    const d = makeDispatcher();
    setCardDispatcher(d);

    const p = registerAsk(makeMultiInput());
    await flushMicrotasks();
    const card = d.sendCalls[0]!;

    expect(
      submitAsk({
        askId: card.askId,
        nonce: card.nonce,
        by: 'ou_owner',
        selections: [['a', 'a']],
      }),
    ).toBe('stale');

    expect(
      submitAskFromDesktop({
        askId: card.askId,
        selections: [['b', 'b']],
      }),
    ).toBe('stale');

    // Ask remains pending and accepts a valid deduplicated selection
    expect(_pendingCount()).toBe(1);
    expect(
      submitAskFromDesktop({
        askId: card.askId,
        selections: [['a', 'b']],
      }),
    ).toBe('accepted');

    await expect(p).resolves.toMatchObject({
      kind: 'answered',
      answers: [['a', 'b']],
    });
  });
});

describe('Single-flight card dispatch & expired reconnect protection', () => {
  it('prevents concurrent duplicate card dispatches across disconnect/reconnect storms', async () => {
    let resolveSend!: (value: { messageId: string }) => void;
    const d = makeDispatcher(
      () => new Promise<{ messageId: string }>((resolve) => {
        resolveSend = resolve;
      }),
    );
    setCardDispatcher(d);

    const input = makePermissionInput({ requestId: 'storm-req', permissionOriginIsCurrent: () => true });
    const ac1 = new AbortController();
    const p1 = registerAsk(input, ac1.signal);
    await flushMicrotasks();
    expect(d.sendCalls).toHaveLength(1);

    // Caller 1 disconnects while send is still in flight -> ask turns dormant with no cardMessageId
    ac1.abort();
    await expect(p1).resolves.toMatchObject({ kind: 'invalidated', reason: 'ask caller disconnected' });

    // Caller 2 reconnects -> reattachByRequest sees !cardMessageId, calls sendCardForAsk, must be single-flighted
    const ac2 = new AbortController();
    const p2 = registerAsk(input, ac2.signal);
    await flushMicrotasks();
    expect(d.sendCalls).toHaveLength(1);

    // Second disconnect + reconnect cycle while send is STILL in flight
    ac2.abort();
    await expect(p2).resolves.toMatchObject({ kind: 'invalidated', reason: 'ask caller disconnected' });
    const p3 = registerAsk(input);
    await flushMicrotasks();
    expect(d.sendCalls).toHaveLength(1);

    // Original in-flight send completes -> records cardMessageId and allows normal answer
    resolveSend({ messageId: 'om_single_flight_card' });
    await flushMicrotasks();
    const snap = _getPending(d.sendCalls[0]!.askId)!;
    expect(snap.cardMessageId).toBe('om_single_flight_card');

    expect(
      submitAsk({ askId: snap.askId, nonce: snap.nonce, by: 'ou_owner', selections: [['allow']] }),
    ).toBe('accepted');
    await expect(p3).resolves.toMatchObject({ kind: 'answered', answers: [['allow']] });
    expect(d.sendCalls).toHaveLength(1);
  });

  it('settles expired active or restored ask synchronously on replay/reattach without sending a dead card', async () => {
    vi.useFakeTimers();
    const store = makeTempStore();
    setAskPersistStore(store);

    // Persist an undelivered hook ask whose deadline will have passed before reattach
    const now = Date.now();
    const input = makePermissionInput({ requestId: 'expired-reattach', timeoutMs: 5_000 });
    const persisted: PersistedAsk = {
      v: 2,
      askKey: askKeyFor(APP, SESSION, 'hook', 'expired-reattach'),
      requestId: 'expired-reattach',
      originKind: 'hook',
      askId: 'ask-expired-hook',
      nonce: 'nonce123',
      larkAppId: APP,
      chatId: CHAT,
      rootMessageId: ROOT,
      topicIsolated: true,
      sessionId: SESSION,
      questions: input.questions,
      createdAt: now,
      deadlineAt: now + 5_000,
      timeoutMs: 5_000,
      timeoutStartsAfterDelivery: false,
      selections: [[]],
    };
    store.put(persisted);

    const d = makeDispatcher();
    setCardDispatcher(d);
    expect(restorePersistedAsks(now, APP)).toBe(1);

    // Jump wall clock directly past deadline without firing timers
    vi.setSystemTime(now + 10_000);

    const res = await registerAsk(input);
    expect(res).toMatchObject({ kind: 'timedOut', timedOut: true });
    expect(d.sendCalls).toHaveLength(0);
    expect(_pendingCount()).toBe(0);
  });

  it('settles expired restored host ask without timeoutStartedAt synchronously inside reattachByRequest', async () => {
    vi.useFakeTimers();
    const store = makeTempStore();
    setAskPersistStore(store);

    const now = Date.now();
    const hostInput: CreateAskInput = {
      larkAppId: APP,
      chatId: CHAT,
      rootMessageId: ROOT,
      sessionId: SESSION,
      originKind: 'host_explicit',
      requestId: 'legacy-host-expired',
      timeoutMs: 5_000,
      questions: [{ prompt: 'Proceed?', multiSelect: false, options: [{ key: 'y', label: 'Yes' }, { key: 'n', label: 'No' }] }],
    };
    const persisted: PersistedAsk = {
      v: 2,
      askKey: askKeyFor(APP, SESSION, 'host_explicit', 'legacy-host-expired'),
      requestId: 'legacy-host-expired',
      originKind: 'host_explicit',
      askId: 'ask-legacy-host-expired',
      nonce: 'nonce456',
      larkAppId: APP,
      chatId: CHAT,
      rootMessageId: ROOT,
      topicIsolated: true,
      sessionId: SESSION,
      questions: hostInput.questions,
      createdAt: now,
      deadlineAt: now + 5_000,
      timeoutMs: 5_000,
      timeoutStartsAfterDelivery: true,
      cardMessageId: 'om_already_sent',
      // Legacy record without timeoutStartedAt: expireAskAtDeadline skips it, so reattachByRequest catches it
      selections: [[]],
    };
    store.put(persisted);

    const d = makeDispatcher();
    setCardDispatcher(d);
    expect(restorePersistedAsks(now, APP)).toBe(1);

    vi.setSystemTime(now + 6_000);
    const res = await registerHostAsk(hostInput);
    expect(res).toMatchObject({ kind: 'timedOut', timedOut: true });
    expect(d.sendCalls).toHaveLength(0);
    expect(_pendingCount()).toBe(0);
  });

  it('settles active ask with changed permission origin immediately on same-key replay', async () => {
    const d = makeDispatcher();
    setCardDispatcher(d);

    let originOk = true;
    const input = makePermissionInput({
      requestId: 'replay-origin-changed',
      permissionOriginIsCurrent: () => originOk,
    });
    const p1 = registerAsk(input);
    await flushMicrotasks();

    originOk = false;
    const r2 = await registerAsk(input);
    expect(r2).toMatchObject({ kind: 'invalidated', failureCode: 'permission_origin_changed' });
    await expect(p1).resolves.toEqual(r2);
    expect(d.sendCalls).toHaveLength(1);
  });
});

describe('Unified routing & listing liveness adjudication', () => {
  it('reconciles expired and closed asks in findPendingAskByAnchor, listPendingAsksByAnchor, and listPendingAsks', async () => {
    vi.useFakeTimers();
    const d = makeDispatcher();
    setCardDispatcher(d);

    const pExpired = registerAsk({
      larkAppId: APP,
      chatId: CHAT,
      rootMessageId: ROOT,
      sessionId: SESSION,
      originKind: 'explicit',
      timeoutMs: 2_000,
      questions: [{ prompt: 'Expiring?', multiSelect: false, options: [{ key: 'y', label: 'Y' }, { key: 'n', label: 'N' }] }],
    });
    await flushMicrotasks();
    const expCard = d.sendCalls[0]!;

    vi.setSystemTime(expCard.deadlineAt + 1);
    expect(findPendingAskByAnchor({ larkAppId: APP, chatId: CHAT, anchor: ROOT, messageRootId: ROOT })).toBeUndefined();
    await expect(pExpired).resolves.toMatchObject({ kind: 'timedOut', timedOut: true });

    // Closed no-deadline explicit ask reconciled by listPendingAsksByAnchor
    let sessionLive = true;
    setExplicitAskSessionChecker(() => sessionLive);
    const pExplicit = registerHostAsk({
      larkAppId: APP,
      chatId: CHAT,
      rootMessageId: ROOT,
      sessionId: SESSION,
      originKind: 'host_explicit',
      requestId: 'closed-route-check',
      timeoutMs: 0,
      questions: [{ prompt: 'Open?', multiSelect: false, options: [{ key: 'y', label: 'Y' }, { key: 'n', label: 'N' }] }],
    });
    await flushMicrotasks();
    sessionLive = false;

    expect(listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: ROOT, messageRootId: ROOT })).toEqual([]);
    await expect(pExplicit).resolves.toMatchObject({ kind: 'invalidated' });

    // Stale permission ask reconciled by listPendingAsks
    let permCurrent = true;
    const pPerm = registerAsk(makePermissionInput({
      requestId: 'list-reconcile-perm',
      permissionOriginIsCurrent: () => permCurrent,
    }));
    await flushMicrotasks();
    permCurrent = false;

    expect(listPendingAsks()).toEqual([]);
    await expect(pPerm).resolves.toMatchObject({
      kind: 'invalidated',
      failureCode: 'permission_origin_changed',
    });
  });

  it('reconciles expired legacy card ask in findPendingLegacyAskByCard', async () => {
    vi.useFakeTimers();
    const store = makeTempStore();
    setAskPersistStore(store);
    const now = Date.now();

    const persisted: PersistedAsk = {
      v: 2,
      askKey: askKeyFor(APP, SESSION, 'host_cross_principal_wait', 'legacy-card-1'),
      requestId: 'legacy-card-1',
      originKind: 'host_cross_principal_wait',
      askId: 'ask-legacy-card-1',
      nonce: 'n-legacy',
      larkAppId: APP,
      chatId: CHAT,
      rootMessageId: null,
      chatType: 'group',
      sessionId: SESSION,
      questions: [{ prompt: 'Wait?', multiSelect: false, options: [{ key: 'y', label: 'Y' }, { key: 'n', label: 'N' }] }],
      createdAt: now,
      deadlineAt: now + 3_000,
      timeoutMs: 3_000,
      timeoutStartsAfterDelivery: false,
      cardMessageId: 'om_legacy_card_1',
      selections: [[]],
    };
    store.put(persisted);
    setCardDispatcher(makeDispatcher());
    expect(restorePersistedAsks(now, APP)).toBe(1);

    vi.setSystemTime(now + 4_000);
    expect(
      findPendingLegacyAskByCard({
        larkAppId: APP,
        chatId: CHAT,
        anchor: CHAT,
        cardMessageId: 'om_legacy_card_1',
      }),
    ).toBeUndefined();
    expect(_pendingCount()).toBe(0);
  });

  it('reconciles expired document ask in submitDocumentAskReply before settling', async () => {
    vi.useFakeTimers();
    const d = makeDispatcher(async () => ({ messageId: 'om_doc_card_1' }));
    setCardDispatcher(d);

    const pDoc = registerAsk({
      larkAppId: APP,
      chatId: CHAT,
      rootMessageId: ROOT,
      sessionId: SESSION,
      originKind: 'explicit',
      timeoutMs: 2_000,
      deliveryTarget: {
        kind: 'dm',
        openId: 'ou_doc_user',
        chatId: 'oc_dm_chat',
        docUrl: 'https://example.com/doc/1',
        docToken: 'doc_1',
      } as CreateAskInput['deliveryTarget'],
      questions: [{ prompt: 'Doc question?', multiSelect: false, options: [{ key: 'y', label: 'Y' }, { key: 'n', label: 'N' }] }],
    });
    await flushMicrotasks();
    const card = d.sendCalls[0]!;

    vi.setSystemTime(card.deadlineAt + 1);
    const consumed = submitDocumentAskReply({
      larkAppId: APP,
      chatType: 'p2p',
      parentMessageId: 'om_doc_card_1',
      by: 'ou_doc_user',
      text: 'late reply',
    });
    expect(consumed).toBe(false);
    await expect(pDoc).resolves.toMatchObject({ kind: 'timedOut', timedOut: true });
  });
});

describe('Idempotent restorePersistedAsks dedup & timer leak prevention', () => {
  it('skips already-restored stashed handoff entries on repeated restorePersistedAsks without leaking timers', async () => {
    vi.useFakeTimers();
    _setHandoffRetentionForTest(30_000);
    const store = makeTempStore();
    setAskPersistStore(store);
    const d = makeDispatcher();
    setCardDispatcher(d);

    const ac = new AbortController();
    const p = registerAsk(makePermissionInput({ requestId: 'stash-dedup-req' }), ac.signal);
    await flushMicrotasks();
    const card = d.sendCalls[0]!;
    ac.abort();
    await p;

    // Answer while dormant so it becomes a stashed handoff (settled: true, dormant: true)
    expect(
      submitAsk({ askId: card.askId, nonce: card.nonce, by: 'ou_owner', selections: [['allow']] }),
    ).toBe('accepted');

    // Simulate daemon restart
    _resetForTest();
    _setHandoffRetentionForTest(30_000);
    setCanTalkChecker(() => true);
    setAskPersistStore(store);
    setCardDispatcher(makeDispatcher());

    expect(restorePersistedAsks(Date.now(), APP)).toBe(1);
    const timersAfterFirstRestore = vi.getTimerCount();
    expect(timersAfterFirstRestore).toBeGreaterThan(0);

    // Repeating restorePersistedAsks must skip the stashed entry and add zero timers
    expect(restorePersistedAsks(Date.now(), APP)).toBe(0);
    expect(vi.getTimerCount()).toBe(timersAfterFirstRestore);

    // Hook re-attaches and claims the stashed answer cleanly, clearing its timer
    const claimed = await registerAsk(makePermissionInput({ requestId: 'stash-dedup-req' }));
    expect(claimed).toMatchObject({ kind: 'answered', answers: [['allow']] });
    expect(vi.getTimerCount()).toBe(0);
  });
});
