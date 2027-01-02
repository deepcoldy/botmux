import { validateTriggerRequest } from '../src/services/trigger-types.js';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXPLICIT_ASK_DEFAULT_APPLIED_NOTE, createExplicitAskContinuation, explicitAskRecoveryRequest, explicitAskOriginIsLive, explicitAskRetirementBound, explicitReceiptVersionForInput, readExplicitAskReceipt, waitForExplicitAskResult, type ExplicitAskReceipt } from '../src/core/explicit-ask-continuation.js';
import { createManagedAskControl, managedAskOriginKey } from '../src/core/managed-ask-control.js';
import { registerHostAsk, setCardDispatcher, setAskPersistStore, setCanTalkChecker,
  restorePersistedAsks, tryResolveAsk, getAskSnapshot, releaseExplicitAskHandoff, invalidateExplicitAsk,
  setExplicitAskSessionChecker, submitAskFromDesktop, submitCustomReply, askCardClickFor, retireExplicitAsk, explicitAskSnapshot, _resetForTest } from '../src/core/ask-broker.js';
import { createAskPersistStore } from '../src/core/ask-persist-store.js';
import type { AskResult, CreateAskInput, PendingAsk } from '../src/core/ask-types.js';
import { replyCardAskTarget } from '../src/core/turn-reply-ask.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { config } from '../src/config.js';
import * as botRegistry from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';
const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); _resetForTest(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const input = { larkAppId: 'app', chatId: 'chat', rootMessageId: null, sessionId: 'session',
  requestId: 'request', originKind: 'host_explicit', timeoutMs: 3600000,
  questions: [{ prompt: '确认方案 revision 4？', options: [{ key: 'yes', label: '确认' }, { key: 'no', label: '拒绝' }], multiSelect: false }] } satisfies CreateAskInput & { requestId: string };
const answer: AskResult = { kind: 'answered', answers: [['yes']], by: 'human', comment: null, timedOut: false };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'explicit-ask-')); dirs.push(dir);
  let clock = 10000;
  let resumable = true;
  const register = vi.fn(async () => answer);
  const dispatch = vi.fn(async () => true);
  const onError = vi.fn();
  const deps = { dir, appId: 'app', register, dispatch, onError, now: () => clock, canResume: () => resumable, canRetire: () => true };
  return { deps, manager: createExplicitAskContinuation(deps), register, dispatch, onError,
    tick: () => { clock += 6000; }, advance: (ms: number) => { clock += ms; },
    setResumable: (value: boolean) => { resumable = value; } };
}
/** Real broker + durable store; `restart` drops broker memory and restores from disk. */
function brokerFixture(dir: string) {
  const store = createAskPersistStore(join(dir, 'broker'));
  let failStrict = false;
  let card: PendingAsk | undefined;
  const wire = () => {
    setAskPersistStore({ ...store, put: (value, options) => {
      if (failStrict && options?.strict) throw new Error('retirement write failed');
      store.put(value, options);
    } });
    setCanTalkChecker(() => true);
    setCardDispatcher({ send: async ask => { card = ask; return { messageId: 'card' }; } });
  };
  wire();
  return { store, card: () => card!, failStrict: (value: boolean) => { failStrict = value; },
    restart: () => { _resetForTest(); wire(); restorePersistedAsks(Date.now(), 'app'); } };
}
describe('explicit Ask durable continuation', () => {
  it('versions diff receipts at 2 so an older sweep cannot re-register the patch-less ask', async () => {
    const fixture = setup();
    const diffInput = {
      ...input, requestId: 'diff-receipt',
      questions: [{ ...input.questions[0]!, diff: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' }],
    };
    const manager = createExplicitAskContinuation(fixture.deps);
    await manager.wait(diffInput);
    await manager.wait(input);
    const receipts = readdirSync(fixture.deps.dir)
      .filter(name => /^[a-f0-9]{64}\.json$/.test(name))
      .map(name => JSON.parse(readFileSync(join(fixture.deps.dir, name), 'utf8')) as ExplicitAskReceipt);
    const diffReceipt = receipts.find(r => r.input.requestId === 'diff-receipt');
    const plainReceipt = receipts.find(r => r.input.requestId === 'request');
    expect(diffReceipt?.version).toBe(2);
    expect(plainReceipt?.version).toBe(1);
    // The pre-diff sweep gate skips anything except version === 1: a v2 receipt
    // never reaches wait()/re-register on a downgraded daemon.
    expect(diffReceipt?.version !== 1).toBe(true);
    // This build still reads both versions through the strict identity reader.
    expect(readExplicitAskReceipt(fixture.deps.dir, diffInput)?.version).toBe(2);
    expect(readExplicitAskReceipt(fixture.deps.dir, input)?.version).toBe(1);
  });

  it('versions shell receipts at 3 so an older sweep cannot re-register them without the body and default', async () => {
    const fixture = setup();
    const shellInput = { ...input, requestId: 'shell-receipt', bodyMarkdown: '正文', timeoutDefaultKey: 'yes' };
    const diffShellInput = { ...shellInput, requestId: 'diff-shell-receipt',
      questions: [{ ...input.questions[0]!, diff: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' }] };
    const manager = createExplicitAskContinuation(fixture.deps);
    await manager.wait(shellInput);
    await manager.wait(diffShellInput);
    await manager.wait(input);
    const receipts = readdirSync(fixture.deps.dir)
      .filter(name => /^[a-f0-9]{64}\.json$/.test(name))
      .map(name => JSON.parse(readFileSync(join(fixture.deps.dir, name), 'utf8')) as ExplicitAskReceipt);
    expect(receipts.find(r => r.input.requestId === 'shell-receipt')?.version).toBe(3);
    expect(receipts.find(r => r.input.requestId === 'diff-shell-receipt')?.version).toBe(3);
    expect(receipts.find(r => r.input.requestId === 'request')?.version).toBe(1);
    // The sweep and reader of the build before this change accept exactly versions 1 and 2.
    const olderBuildReads = (version: number) => version === 1 || version === 2;
    expect(receipts.filter(r => r.input.requestId !== 'request').some(r => olderBuildReads(r.version))).toBe(false);
    // This build reads all of them back through the strict identity reader.
    expect(readExplicitAskReceipt(fixture.deps.dir, shellInput)).toMatchObject({ version: 3, input: { bodyMarkdown: '正文', timeoutDefaultKey: 'yes' } });
    expect(readExplicitAskReceipt(fixture.deps.dir, input)?.version).toBe(1);
  });

  it('versions --into receipts at 5 so an older sweep cannot move the card back to its turn topic', async () => {
    const fixture = setup();
    const intoInput = { ...input, requestId: 'into-receipt', cardRootMessageId: 'om_explicit_topic' };
    const intoShellInput = { ...intoInput, requestId: 'into-shell-receipt', bodyMarkdown: '正文', timeoutDefaultKey: 'yes' };
    const intoDropdownInput = { ...intoInput, requestId: 'into-dropdown-receipt', layout: 'dropdown' as const };
    const manager = createExplicitAskContinuation(fixture.deps);
    await manager.wait(intoInput);
    await manager.wait(intoShellInput);
    await manager.wait(intoDropdownInput);
    await manager.wait(input);
    const receipts = readdirSync(fixture.deps.dir)
      .filter(name => /^[a-f0-9]{64}\.json$/.test(name))
      .map(name => JSON.parse(readFileSync(join(fixture.deps.dir, name), 'utf8')) as ExplicitAskReceipt);
    const intoReceipts = receipts.filter(r => r.input.requestId.startsWith('into-'));
    expect(intoReceipts.map(r => r.version)).toEqual([5, 5, 5]);
    expect(receipts.find(r => r.input.requestId === 'request')?.version).toBe(1);
    // The build before --into accepts exactly versions 1..4. Its sweep derives a
    // turn root and its wait() lets that presentation overwrite input.cardRootMessageId.
    const olderBuildReads = (version: number) => version >= 1 && version <= 4;
    expect(intoReceipts.some(r => olderBuildReads(r.version))).toBe(false);
    expect(readExplicitAskReceipt(fixture.deps.dir, intoShellInput)).toMatchObject({
      version: 5, input: { cardRootMessageId: 'om_explicit_topic', bodyMarkdown: '正文', timeoutDefaultKey: 'yes' },
    });
  });

  it('a receipt version this build does not know is refused by the reader', async () => {
    const fixture = setup();
    const manager = createExplicitAskContinuation(fixture.deps);
    await manager.wait(input);
    const file = readdirSync(fixture.deps.dir).find(name => /^[a-f0-9]{64}\.json$/.test(name))!;
    const receipt = JSON.parse(readFileSync(join(fixture.deps.dir, file), 'utf8'));
    const unknownVersion = explicitReceiptVersionForInput({ ...input, cardRootMessageId: 'om_into_topic' }) + 1;
    writeFileSync(join(fixture.deps.dir, file), JSON.stringify({ ...receipt, version: unknownVersion }));
    expect(() => readExplicitAskReceipt(fixture.deps.dir, input)).toThrow('Invalid explicit Ask receipt identity');
  });

  it('recovers the first answer after strict retirement failure and a lost original caller', async () => {
    const fixture = setup();
    const store = createAskPersistStore(join(fixture.deps.dir, 'broker'));
    let card: PendingAsk | undefined;
    let failWrite = false;
    const wire = () => {
      setAskPersistStore({ ...store, put: (value, options) => {
        if (failWrite && options?.strict) throw new Error('retirement write failed');
        store.put(value, options);
      } });
      setCanTalkChecker(() => true);
      setCardDispatcher({ send: async ask => { card = ask; return { messageId: 'card' }; } });
    };
    wire();
    const waitingInput = { ...input, timeoutMs: 0 };
    const origin = { turnId: 'turn', workerGeneration: 3 };
    const manager = createExplicitAskContinuation({ ...fixture.deps, snapshot: explicitAskSnapshot,
      retire: retireExplicitAsk, register: async value => { await registerHostAsk(value); throw new Error('caller lost'); } });
    const waiting = manager.wait(waitingInput, origin);
    await vi.waitFor(() => expect(card).toBeDefined());
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'operation', reason: 'ended' };
    failWrite = true;
    expect(() => manager.retire(request)).toThrow('retirement write failed');
    failWrite = false;
    expect(tryResolveAsk({ askId: card!.askId, nonce: card!.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
    await expect(waiting).rejects.toThrow('caller lost');
    _resetForTest(); wire(); restorePersistedAsks(Date.now(), 'app');
    const restored = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      retire: retireExplicitAsk, snapshot: explicitAskSnapshot });
    await restored.sweep();
    await restored.wait(waitingInput);
    fixture.advance(6000);
    await restored.sweep();
    expect(fixture.dispatch).toHaveBeenCalledTimes(1);
    expect(restored.inspect(request).result).toEqual(answer);
  });

  it('falls back to ordinary no-deadline invalidation when an interrupted retirement is no longer bound', async () => {
    const fixture = setup();
    const waitingInput = { ...input, timeoutMs: 0 };
    const origin = { turnId: 'turn', workerGeneration: 3, dispatchAttempt: 1 };
    const first = createExplicitAskContinuation({ ...fixture.deps, register: () => new Promise(() => {}),
      retire: () => { throw new Error('interrupted'); } });
    void first.wait(waitingInput, origin);
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'operation', reason: 'ended' };
    expect(() => first.retire(request)).toThrow('interrupted');
    const closed: AskResult = { kind: 'invalidated', reason: 'explicit Ask session closed or binding changed',
      by: null, selected: null, comment: null, timedOut: false };
    const invalidate = vi.fn();
    const restored = createExplicitAskContinuation({ ...fixture.deps, canRetire: () => false, canResume: () => false,
      shouldInvalidate: () => true, invalidate, register: async () => closed,
      retire: () => { throw new Error('an unbound retirement must not settle through retire'); } });
    expect(() => restored.retire(request)).toThrow('authority');
    await restored.sweep();
    expect(invalidate).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(restored.inspect(request).result).toEqual(closed));
    expect(restored.inspect(request).retirement?.operationId).toBe('operation');
    fixture.advance(10_000);
    await restored.sweep();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it('finishes an interrupted retirement after a restart replaced the worker generation, releasing the broker handoff', async () => {
    const fixture = setup();
    const broker = brokerFixture(fixture.deps.dir);
    const waitingInput = { ...input, timeoutMs: 0 };
    const origin = { turnId: 'turn', workerGeneration: 3 };
    let session: Parameters<typeof explicitAskRetirementBound>[1] & Record<string, unknown> = {
      larkAppId: 'app', chatId: 'chat', session: { scope: 'chat', rootMessageId: 'oc_chat' },
      workerGeneration: 3, worker: {}, managedTurnOrigin: { turnId: 'turn' }, replyExecutionTerminals: new Map() };
    const canRetire = (receipt: ExplicitAskReceipt) => explicitAskRetirementBound(receipt, session);
    const continuation = () => createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk, canRetire,
      retire: retireExplicitAsk, snapshot: explicitAskSnapshot, releaseHandoff: releaseExplicitAskHandoff });
    void continuation().wait(waitingInput, origin);
    await vi.waitFor(() => expect(broker.card()).toBeDefined());
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'MR closed' };
    broker.failStrict(true);
    expect(() => continuation().retire(request)).toThrow('retirement write failed');
    broker.failStrict(false);
    broker.restart();
    // Restore builds a fresh session: the worker is re-forked under the next
    // generation, with no managed turn origin and an empty terminal table; a
    // Dashboard lock does not matter for retiring the decision either.
    session = { larkAppId: 'app', chatId: 'chat', session: { scope: 'chat', rootMessageId: 'oc_chat', locked: true },
      workerGeneration: 4, worker: {} };
    const restored = continuation();
    await restored.sweep();
    expect(restored.inspect(request)).toMatchObject({ retirement: { operationId: 'retire' },
      result: { kind: 'invalidated', reason: 'MR closed' } });
    expect(tryResolveAsk({ askId: broker.card().askId, nonce: broker.card().nonce, selected: 'yes', by: 'human' })).toBe('already_settled');
    expect(broker.store.list()).toHaveLength(0);
    broker.restart();
    expect(restored.inspect(request).card).toMatchObject({ askId: broker.card().askId, cardMessageId: 'card' });
    fixture.advance(10_000);
    await restored.sweep();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it('retiring a restored Ask before any claimant re-attached also releases its broker handoff', async () => {
    const fixture = setup();
    const broker = brokerFixture(fixture.deps.dir);
    const waitingInput = { ...input, timeoutMs: 0 };
    const origin = { turnId: 'turn', workerGeneration: 3 };
    const continuation = () => createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk, canResume: () => false,
      retire: retireExplicitAsk, snapshot: explicitAskSnapshot, releaseHandoff: releaseExplicitAskHandoff });
    void continuation().wait(waitingInput, origin);
    await vi.waitFor(() => expect(broker.card()).toBeDefined());
    broker.restart();
    const restored = continuation();
    await restored.sweep();
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'MR closed' };
    expect(restored.retire(request)).toMatchObject({ retirement: { operationId: 'retire' }, result: { kind: 'invalidated' } });
    expect(broker.store.list()).toHaveLength(0);
    expect(tryResolveAsk({ askId: broker.card().askId, nonce: broker.card().nonce, selected: 'yes', by: 'human' })).toBe('already_settled');
    broker.restart();
    expect(restored.inspect(request).card).toMatchObject({ askId: broker.card().askId, cardMessageId: 'card' });
  });

  it('keeps the delivered card identity inspectable after the retirement released the broker handoff', async () => {
    const fixture = setup();
    const broker = brokerFixture(fixture.deps.dir);
    const origin = { turnId: 'turn', workerGeneration: 3 };
    const continuation = () => createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      retire: retireExplicitAsk, snapshot: explicitAskSnapshot, releaseHandoff: releaseExplicitAskHandoff });
    const manager = continuation();
    const waiting = manager.wait({ ...input, timeoutMs: 0 }, origin);
    await vi.waitFor(() => expect(explicitAskSnapshot({ ...input, timeoutMs: 0 })?.cardDeliveredAt).toBeTypeOf('number'));
    const deliveredAt = explicitAskSnapshot({ ...input, timeoutMs: 0 })!.cardDeliveredAt;
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'MR closed' };
    manager.retire(request);
    await waiting;
    broker.restart();
    expect(broker.store.list()).toHaveLength(0);
    expect(continuation().inspect(request).card).toEqual({ askId: broker.card().askId, nonce: broker.card().nonce,
      cardMessageId: 'card', cardDeliveredAt: deliveredAt });
  });

  it('hands the clicker to the recovery turn only for a card click this process saw settle', async () => {
    const answerWith = async (act: (card: PendingAsk) => string, restartBeforeDispatch = false) => {
      _resetForTest();
      const fixture = setup();
      const broker = brokerFixture(fixture.deps.dir);
      const continuation = () => createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
        snapshot: explicitAskSnapshot, releaseHandoff: releaseExplicitAskHandoff, cardClickFor: askCardClickFor });
      const manager = continuation();
      const waiting = manager.wait(input);
      await vi.waitFor(() => expect(explicitAskSnapshot(input)?.cardMessageId).toBe('card'));
      expect(act(broker.card())).toBe('accepted');
      await waiting;
      fixture.tick();
      await (restartBeforeDispatch ? continuation() : manager).sweep();
      expect(fixture.dispatch).toHaveBeenCalledTimes(1);
      return (fixture.dispatch.mock.calls[0] as unknown[])[2];
    };
    const click = (card: PendingAsk) => tryResolveAsk({ askId: card.askId, nonce: card.nonce, selected: 'yes', by: 'ou_clicker' });
    expect(await answerWith(click)).toEqual({ openId: 'ou_clicker', rootMessageId: undefined });
    // A restart between the click and the recovery turn drops the click.
    expect(await answerWith(click, true)).toBeUndefined();
    expect(await answerWith(card => submitCustomReply({ askId: card.askId, by: 'ou_peer_bot', text: 'yes',
      actor: { senderType: 'bot', botSender: true } }))).toBeUndefined();
    expect(await answerWith(card => submitCustomReply({ askId: card.askId, by: 'ou_person', text: 'yes' }))).toBeUndefined();
    expect(await answerWith(card => submitAskFromDesktop({ askId: card.askId, selections: [['yes']], by: 'ou_desktop' }))).toBeUndefined();
  });

  it('still knows the clicker when the daemon restarted while the card was waiting', async () => {
    const fixture = setup();
    const broker = brokerFixture(fixture.deps.dir);
    const continuation = () => createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      snapshot: explicitAskSnapshot, releaseHandoff: releaseExplicitAskHandoff, cardClickFor: askCardClickFor });
    void continuation().wait(input);
    await vi.waitFor(() => expect(explicitAskSnapshot(input)?.cardMessageId).toBe('card'));
    broker.restart();
    const restored = continuation();
    await restored.sweep(); // re-attaches the surviving card
    expect(tryResolveAsk({ askId: broker.card().askId, nonce: broker.card().nonce, selected: 'yes', by: 'ou_clicker' })).toBe('accepted');
    await vi.waitFor(() => expect(restored.recordedResult(input)).toBeDefined());
    fixture.tick();
    await restored.sweep();
    expect((fixture.dispatch.mock.calls[0] as unknown[])[2]).toEqual({ openId: 'ou_clicker', rootMessageId: undefined });
  });

  it('does not count a click on a stored group card whose topic was never recorded', async () => {
    const fixture = setup();
    const broker = brokerFixture(fixture.deps.dir);
    void registerHostAsk({ ...input, chatType: 'group' });
    await vi.waitFor(() => expect(broker.store.list()[0]?.cardMessageId).toBe('card'));
    const { topicIsolated: _dropped, ...stored } = broker.store.list()[0]!;
    broker.store.put(stored);
    broker.restart();
    const waiting = registerHostAsk({ ...input, chatType: 'group' });
    expect(tryResolveAsk({ askId: broker.card().askId, nonce: broker.card().nonce, selected: 'yes', by: 'ou_clicker' })).toBe('accepted');
    const result = await waiting;
    expect(result).toMatchObject({ kind: 'answered', by: 'ou_clicker' });
    expect(askCardClickFor(result)).toBeUndefined();
  });

  it.each<[string, Partial<CreateAskInput>, string | undefined]>([
    ['the frozen topic of a chat-scope ask', { cardRootMessageId: 'om_topicA' }, 'om_topicA'],
    ['the session topic of a thread-scope ask', { rootMessageId: 'om_thread' }, 'om_thread'],
    ['no topic for a chat-id root', { rootMessageId: 'chat' }, undefined],
  ])('reports %s as the place of the clicked card', async (_name, place, root) => {
    const fixture = setup();
    const broker = brokerFixture(fixture.deps.dir);
    const waiting = registerHostAsk({ ...input, ...place });
    await vi.waitFor(() => expect(broker.card()).toBeDefined());
    tryResolveAsk({ askId: broker.card().askId, nonce: broker.card().nonce, selected: 'yes', by: 'ou_clicker' });
    expect(askCardClickFor(await waiting)).toEqual({ openId: 'ou_clicker', rootMessageId: root });
  });

  it('restarts receipt retention when a retirement is recorded on a long-settled decision', async () => {
    const fixture = setup();
    fixture.setResumable(false);
    const closed: AskResult = { kind: 'invalidated', reason: 'card delivery failed', selected: null, by: null, comment: null, timedOut: false };
    const manager = createExplicitAskContinuation({ ...fixture.deps, register: async () => closed,
      retire: () => { throw new Error('a settled decision must not be settled again'); } });
    const origin = { turnId: 'turn', workerGeneration: 3 };
    await manager.wait({ ...input, timeoutMs: 0 }, origin);
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'MR closed' };
    fixture.advance(8 * 24 * 60 * 60 * 1000);
    expect(manager.retire(request)).toMatchObject({ retirement: { operationId: 'retire' }, result: closed });
    await manager.sweep();
    expect(manager.inspect(request).retirement?.operationId).toBe('retire');
    fixture.advance(7 * 24 * 60 * 60 * 1000);
    await manager.sweep();
    expect(() => manager.inspect(request)).toThrow('not found');
  });

  it('refuses to record a retirement while that settled decision\'s recovery turn is being dispatched', async () => {
    const fixture = setup();
    const closed: AskResult = { kind: 'invalidated', reason: 'binding changed', selected: null, by: null, comment: null, timedOut: false };
    let finishDispatch: (value: boolean) => void = () => {};
    const dispatch = vi.fn(() => new Promise<boolean>(resolve => { finishDispatch = resolve; }));
    const manager = createExplicitAskContinuation({ ...fixture.deps, dispatch, register: async () => closed,
      retire: () => { throw new Error('a settled decision must not be settled again'); } });
    const origin = { turnId: 'turn', workerGeneration: 3 };
    await manager.wait({ ...input, timeoutMs: 0 }, origin);
    fixture.tick();
    const sweeping = manager.sweep();
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'MR closed' };
    expect(() => manager.retire(request)).toThrow('recovery dispatch in flight');
    expect(manager.inspect(request).retirement).toBeUndefined();
    finishDispatch(true);
    await sweeping;
    expect(manager.retire(request)).toMatchObject({ retirement: { operationId: 'retire' }, delivered: true });
    fixture.tick();
    await manager.sweep();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('settles a pending retirement as handoff-missing when the broker no longer knows the Ask', async () => {
    const fixture = setup();
    const origin = { turnId: 'turn', workerGeneration: 3 };
    const first = createExplicitAskContinuation({ ...fixture.deps, register: () => new Promise(() => {}),
      retire: () => { throw new Error('interrupted'); } });
    void first.wait({ ...input, timeoutMs: 0 }, origin);
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'MR closed' };
    expect(() => first.retire(request)).toThrow('interrupted');
    const restored = createExplicitAskContinuation({ ...fixture.deps, retire: () => undefined, hasHandoff: () => false });
    await restored.sweep();
    expect(restored.inspect(request)).toMatchObject({ retirement: { operationId: 'retire' },
      result: { kind: 'invalidated', reason: expect.stringContaining('handoff missing') } });
    expect(fixture.onError).not.toHaveBeenCalled();
    fixture.advance(10_000);
    await restored.sweep();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it('finishes a broker handoff release that was interrupted after the receipt write', async () => {
    const fixture = setup();
    const broker = brokerFixture(fixture.deps.dir);
    const origin = { turnId: 'turn', workerGeneration: 3 };
    // The first daemon dies between the receipt write and the handoff release.
    const first = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      retire: retireExplicitAsk, snapshot: explicitAskSnapshot });
    const waiting = first.wait({ ...input, timeoutMs: 0 }, origin);
    await vi.waitFor(() => expect(broker.card()).toBeDefined());
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'MR closed' };
    first.retire(request);
    await waiting;
    expect(broker.store.list()).toHaveLength(1);
    broker.restart();
    const restored = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      retire: retireExplicitAsk, snapshot: explicitAskSnapshot, releaseHandoff: releaseExplicitAskHandoff });
    await restored.sweep();
    expect(broker.store.list()).toHaveLength(0);
  });

  it('reports retiring, not retired, after a failed strict retirement, and a later answer still wins', async () => {
    const fixture = setup();
    const broker = brokerFixture(fixture.deps.dir);
    const origin = { turnId: 'turn', workerGeneration: 3 };
    const manager = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      retire: retireExplicitAsk, snapshot: explicitAskSnapshot, releaseHandoff: releaseExplicitAskHandoff });
    const control = createManagedAskControl({ appId: 'app', inspect: manager.inspect, describe: manager.describe,
      retire: manager.retire, snapshot: receipt => explicitAskSnapshot(receipt.input),
      session: () => ({ larkAppId: 'app', chatId: 'chat', rootMessageId: null, workerGeneration: 3, workerAlive: true,
        turnId: 'turn', safeToSuspend: false, resourceOwned: true }),
      suspend: async () => false });
    const waiting = manager.wait({ ...input, timeoutMs: 0 }, origin);
    await vi.waitFor(() => expect(broker.card()).toBeDefined());
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'MR closed' };
    broker.failStrict(true);
    await expect(control.retire(request)).rejects.toThrow('retirement write failed');
    broker.failStrict(false);
    expect(control.inspect(request)).toMatchObject({ status: 'retiring', operationId: 'retire' });
    expect(control.describe(request)).toMatchObject({ status: 'retiring' });
    expect(tryResolveAsk({ askId: broker.card().askId, nonce: broker.card().nonce, selected: 'yes', by: 'human' })).toBe('accepted');
    await expect(waiting).resolves.toEqual(answer);
    expect(control.inspect(request)).toMatchObject({ status: 'answered', result: answer });
    await expect(control.retire(request)).resolves.toMatchObject({ status: 'answered' });
  });

  it('records a retirement on a decision another path already invalidated so the same operation can release', async () => {
    const fixture = setup();
    const broker = brokerFixture(fixture.deps.dir);
    const origin = { turnId: 'turn', workerGeneration: 3 };
    const manager = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      retire: retireExplicitAsk, snapshot: explicitAskSnapshot, releaseHandoff: releaseExplicitAskHandoff });
    let alive = true;
    let suspends = 0;
    const control = createManagedAskControl({ appId: 'app', inspect: manager.inspect, describe: manager.describe,
      retire: manager.retire, snapshot: receipt => explicitAskSnapshot(receipt.input),
      session: () => ({ larkAppId: 'app', chatId: 'chat', rootMessageId: null, workerGeneration: 3, workerAlive: alive,
        safeToSuspend: true, resourceOwned: true, suspensionConfirmed: !alive,
        terminalExecutionKeys: [managedAskOriginKey(origin)] }),
      suspend: async () => { suspends++; alive = false; return true; } });
    const waitingInput = { ...input, timeoutMs: 0 };
    const waiting = manager.wait(waitingInput, origin);
    await vi.waitFor(() => expect(broker.card()).toBeDefined());
    invalidateExplicitAsk(waitingInput, 'binding changed');
    await expect(waiting).resolves.toMatchObject({ kind: 'invalidated', reason: 'binding changed' });
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'MR closed' };
    await expect(control.retire(request)).resolves.toMatchObject({ status: 'draining', operationId: 'retire',
      result: { kind: 'invalidated', reason: 'binding changed' } });
    await expect(control.retire(request)).resolves.toMatchObject({ status: 'draining', operationId: 'retire' });
    await expect(control.retire({ ...request, operationId: 'another' })).rejects.toThrow('conflict');
    await expect(control.release(request)).resolves.toMatchObject({ status: 'suspended' });
    await expect(control.release(request)).resolves.toMatchObject({ status: 'suspended' });
    expect(suspends).toBe(1);
  });

  it('durably takes over an answer that beat an interrupted retirement even while retirement authority is unavailable', async () => {
    const fixture = setup();
    const broker = brokerFixture(fixture.deps.dir);
    const waitingInput = { ...input, timeoutMs: 0 };
    const origin = { turnId: 'turn', workerGeneration: 3 };
    const manager = createExplicitAskContinuation({ ...fixture.deps, snapshot: explicitAskSnapshot, retire: retireExplicitAsk,
      releaseHandoff: releaseExplicitAskHandoff,
      register: async value => { await registerHostAsk(value); throw new Error('caller lost'); } });
    const waiting = manager.wait(waitingInput, origin);
    await vi.waitFor(() => expect(broker.card()).toBeDefined());
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'MR closed' };
    broker.failStrict(true);
    expect(() => manager.retire(request)).toThrow('retirement write failed');
    broker.failStrict(false);
    expect(tryResolveAsk({ askId: broker.card().askId, nonce: broker.card().nonce, selected: 'yes', by: 'human' })).toBe('accepted');
    await expect(waiting).rejects.toThrow('caller lost');
    broker.restart();
    // Sessions are not restored yet: neither retirement nor ordinary recovery may act.
    const restored = createExplicitAskContinuation({ ...fixture.deps, canRetire: () => false, canResume: () => false,
      register: registerHostAsk, retire: retireExplicitAsk, snapshot: explicitAskSnapshot, releaseHandoff: releaseExplicitAskHandoff });
    await restored.sweep();
    expect(broker.store.list()).toHaveLength(0);
    broker.restart();
    expect(restored.inspect(request).result).toEqual(answer);
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
  it('describes a registered invocation for host discovery without granting mutation authority', async () => {
    const fixture = setup();
    const origin = { turnId: 'turn', workerGeneration: 3 };
    await fixture.manager.wait({ ...input, timeoutMs: 0 }, origin);
    const binding = { larkAppId: 'app', sessionId: 'session', requestId: 'request', chatId: 'chat', rootMessageId: null };
    expect(fixture.manager.describe(binding)).toMatchObject({ origin, result: answer });
    expect(() => fixture.manager.describe({ ...binding, chatId: 'foreign' })).toThrow('binding');
  });
  it('replays an interrupted retirement without recovering a model turn or replacing the card', async () => {
    const fixture = setup();
    const store = createAskPersistStore(join(fixture.deps.dir, 'broker'));
    let card: PendingAsk | undefined;
    const wire = () => {
      setAskPersistStore(store);
      setCanTalkChecker(() => true);
      setCardDispatcher({ send: async ask => { card = ask; return { messageId: 'card' }; } });
    };
    wire();
    const origin = { turnId: 'turn', workerGeneration: 3 };
    const waitingInput = { ...input, timeoutMs: 0 };
    const manager = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      snapshot: explicitAskSnapshot, retire: () => { throw new Error('interrupted'); } });
    void manager.wait(waitingInput, origin);
    await vi.waitFor(() => expect(explicitAskSnapshot(waitingInput)?.cardDeliveredAt).toBeTypeOf('number'));
    const deliveredAt = explicitAskSnapshot(waitingInput)!.cardDeliveredAt;
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'ended' };
    expect(() => manager.retire(request)).toThrow('interrupted');
    const original = card!;
    _resetForTest(); wire(); restorePersistedAsks(Date.now(), 'app');
    const restored = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      snapshot: explicitAskSnapshot, retire: retireExplicitAsk });
    await restored.sweep();
    expect(restored.inspect(request)).toMatchObject({ retirement: { operationId: 'retire' },
      result: { kind: 'invalidated' }, card: { cardMessageId: 'card', cardDeliveredAt: deliveredAt } });
    expect(tryResolveAsk({ askId: original.askId, nonce: original.nonce, selected: 'yes', by: 'human' })).toBe('already_settled');
    fixture.advance(10000); await restored.sweep();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it('a valid broker answer wins an interrupted retirement before continuation fsync', async () => {
    const fixture = setup();
    let card: PendingAsk | undefined;
    setAskPersistStore(createAskPersistStore(join(fixture.deps.dir, 'broker')));
    setCanTalkChecker(() => true);
    setCardDispatcher({ send: async ask => { card = ask; return { messageId: 'card' }; } });
    const waitingInput = { ...input, timeoutMs: 0 };
    const origin = { turnId: 'turn', workerGeneration: 3 };
    const manager = createExplicitAskContinuation({ ...fixture.deps, register: async value => {
      await registerHostAsk(value); throw new Error('receipt interrupted');
    }, retire: retireExplicitAsk, snapshot: explicitAskSnapshot });
    const waiting = manager.wait(waitingInput, origin);
    await vi.waitFor(() => expect(card).toBeDefined());
    expect(tryResolveAsk({ askId: card!.askId, nonce: card!.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
    expect(manager.retire({ larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'ended' })).toMatchObject({ result: answer });
    await expect(waiting).rejects.toThrow('receipt interrupted');
  });
  it('retires only the exact no-deadline receipt and preserves first answers across replay', async () => {
    const fixture = setup();
    const origin = { turnId: 'turn-1', workerGeneration: 3 };
    const waitingInput = { ...input, timeoutMs: 0 };
    let complete: (result: AskResult) => void = () => {};
    const invalidated: AskResult = { kind: 'invalidated', reason: 'business ended', selected: null, by: null, comment: null, timedOut: false };
    const manager = createExplicitAskContinuation({
      ...fixture.deps,
      register: () => new Promise<AskResult>(resolve => { complete = resolve; }),
      retire: () => { complete(invalidated); return invalidated; },
    });
    const pendingResult = manager.wait(waitingInput, origin);
    expect(() => manager.retire({ larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'other', rootMessageId: null, origin, operationId: 'operation', reason: 'business ended' })).toThrow('binding');
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'operation', reason: 'business ended' };
    expect(manager.retire(request)).toMatchObject({ result: invalidated, retirement: { operationId: 'operation' } });
    await expect(pendingResult).resolves.toEqual(invalidated);
    expect(createExplicitAskContinuation(fixture.deps).inspect(request)).toMatchObject({ result: invalidated, retirement: { operationId: 'operation' } });
    expect(manager.retire(request)).toMatchObject({ result: invalidated });
    expect(() => manager.retire({ ...request, operationId: 'another' })).toThrow('conflict');
    const answeredManager = createExplicitAskContinuation(fixture.deps);
    await answeredManager.wait({ ...waitingInput, requestId: 'answered' }, origin);
    expect(answeredManager.retire({ ...request, requestId: 'answered' })).toMatchObject({ result: answer });
  });

  it('managed retirement commits the terminal broker handoff before resolving and rejects late clicks', async () => {
    const fixture = setup();
    let card: PendingAsk | undefined;
    setAskPersistStore(createAskPersistStore(join(fixture.deps.dir, 'broker')));
    setCanTalkChecker(() => true);
    setCardDispatcher({ send: async ask => { card = ask; return { messageId: 'card' }; } });
    const manager = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      retire: retireExplicitAsk, releaseHandoff: releaseExplicitAskHandoff });
    const origin = { turnId: 'turn-1', workerGeneration: 3 };
    const waitingInput = { ...input, timeoutMs: 0 };
    const waiting = manager.wait(waitingInput, origin);
    await new Promise(resolve => setTimeout(resolve, 0));
    const request = { larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire-1', reason: 'MR ended' };
    expect(manager.retire(request)).toMatchObject({ result: { kind: 'invalidated' }, retirement: { operationId: 'retire-1' } });
    await expect(waiting).resolves.toMatchObject({ kind: 'invalidated', reason: 'MR ended' });
    expect(tryResolveAsk({ askId: card!.askId, nonce: card!.nonce, selected: 'yes', by: 'human' })).toBe('already_settled');
  });

  it('retirement persistence failure leaves the original Ask answerable', async () => {
    const fixture = setup();
    let card: PendingAsk | undefined;
    const durable = createAskPersistStore(join(fixture.deps.dir, 'broker'));
    let rejectWrite = false;
    setAskPersistStore({ ...durable, put: (value, options) => {
      if (rejectWrite && options?.strict) throw new Error('storage unavailable');
      durable.put(value, options);
    } });
    setCanTalkChecker(() => true);
    setCardDispatcher({ send: async ask => { card = ask; return { messageId: 'card' }; } });
    const manager = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      retire: retireExplicitAsk, releaseHandoff: releaseExplicitAskHandoff });
    const origin = { turnId: 'turn', workerGeneration: 3 };
    const waiting = manager.wait({ ...input, timeoutMs: 0 }, origin);
    await new Promise(resolve => setTimeout(resolve, 0));
    rejectWrite = true;
    expect(() => manager.retire({ larkAppId: 'app', sessionId: 'session', requestId: 'request',
      chatId: 'chat', rootMessageId: null, origin, operationId: 'retire', reason: 'ended' })).toThrow('storage unavailable');
    rejectWrite = false;
    expect(tryResolveAsk({ askId: card!.askId, nonce: card!.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
    await expect(waiting).resolves.toEqual(answer);
  });

  it.each([false, true])('trusted desktop obeys zero-only close cancellation without the talk gate (restored: %s)', async restored => {
    vi.useFakeTimers();
    const fixture = setup();
    const store = createAskPersistStore(join(fixture.deps.dir, 'broker'));
    const cards: PendingAsk[] = [];
    let live = true;
    const wire = () => {
      setAskPersistStore(store);
      setCanTalkChecker(() => false);
      setExplicitAskSessionChecker(() => live);
      setCardDispatcher({ send: async ask => { cards.push(ask); return { messageId: ask.askId }; } });
    };
    wire();
    const deps = { ...fixture.deps, register: registerHostAsk, releaseHandoff: releaseExplicitAskHandoff };
    let manager = createExplicitAskContinuation(deps);
    const closedInput = { ...input, timeoutMs: 0 };
    const liveInput = { ...closedInput, requestId: 'live' };
    const finiteInput = { ...input, requestId: 'finite', timeoutMs: 10_000 };
    void manager.wait(closedInput); void manager.wait(liveInput); void manager.wait(finiteInput);
    await vi.advanceTimersByTimeAsync(0);
    if (restored) {
      _resetForTest(); wire();
      expect(restorePersistedAsks(Date.now(), 'app')).toBe(3);
      manager = createExplicitAskContinuation(deps);
    }
    expect(submitAskFromDesktop({ askId: cards[1]!.askId, selections: [['yes']] })).toBe('accepted');
    live = false;
    expect(submitAskFromDesktop({ askId: cards[0]!.askId, selections: [['yes']] })).toBe('already_settled');
    expect(submitAskFromDesktop({ askId: cards[2]!.askId, selections: [['yes']] })).toBe('accepted');
    await expect(manager.wait(closedInput)).resolves.toMatchObject({ kind: 'invalidated', timedOut: false });
    await expect(manager.wait(liveInput)).resolves.toMatchObject({ kind: 'answered', by: 'desktop' });
    await expect(manager.wait(finiteInput)).resolves.toMatchObject({ kind: 'answered', by: 'desktop' });
  });

  it('reconnect and acknowledgement preserve the original production-derived inline target and backend facts', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    const previousDir = config.session.dataDir;
    config.session.dataDir = fixture.deps.dir;
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: {
      larkAppId: 'app', cliId: 'claude-code', sandbox: false,
    } } as ReturnType<typeof botRegistry.getBot>);
    try {
      const key = { larkAppId: 'app', sessionId: 'session', turnId: 'om_original' };
      new TurnReplyCardStore(fixture.deps.dir).prepareSync(key, { mode: 'unified', chatId: 'chat', rootId: 'om_root' });
      const session = { larkAppId: 'app', chatId: 'chat', replyCardRunningTurnId: key.turnId,
        session: { sessionId: 'session', rootMessageId: 'om_root', scope: 'thread',
          cliId: 'claude-code', sandbox: false, workerGeneration: 1 } } as DaemonSession;
      // One-click (no own-answer box): only draftless asks are embedded in the reply card.
      const semanticInput = { ...input, rootMessageId: 'om_root', timeoutMs: 0,
        questions: [{ ...input.questions[0], allowCustom: false }] };
      const originalTarget = replyCardAskTarget(session, semanticInput, { originTurnId: key.turnId });
      expect(originalTarget).toMatchObject({ turnId: key.turnId });
      const persistedTarget = JSON.parse(JSON.stringify(originalTarget));
      const originalInput = { ...semanticInput, replyCardTarget: originalTarget, backendSurvivesRestart: false };
      const store = createAskPersistStore(join(fixture.deps.dir, 'broker'));
      const cards: PendingAsk[] = [];
      const wire = () => {
        setAskPersistStore(store); setCanTalkChecker(() => true);
        setCardDispatcher({ send: async ask => { cards.push(ask); return { messageId: 'card' }; } });
      };
      wire();
      void createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk }).wait(originalInput);
      await vi.advanceTimersByTimeAsync(0);
      _resetForTest(); wire();
      expect(restorePersistedAsks(Date.now(), 'app')).toBe(1);
      session.replyCardRunningTurnId = undefined;
      const reconnectTarget = replyCardAskTarget(session, semanticInput, { originTurnId: key.turnId });
      expect(reconnectTarget).toBeUndefined();
      const reconnectInput = { ...semanticInput, replyCardTarget: reconnectTarget, backendSurvivesRestart: true };
      const registrations: CreateAskInput[] = [];
      const recovered = createExplicitAskContinuation({ ...fixture.deps, register: ask => {
        registrations.push(ask); return registerHostAsk(ask);
      }, releaseHandoff: releaseExplicitAskHandoff });
      const waiting = recovered.wait(reconnectInput);
      void waiting.catch(() => {});
      expect(registrations[0]).toMatchObject({ replyCardTarget: persistedTarget, backendSurvivesRestart: false });
      expect(tryResolveAsk({ askId: cards[0]!.askId, nonce: cards[0]!.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
      await expect(waiting).resolves.toEqual(answer);
      expect(recovered.acknowledge(reconnectInput)).toEqual(answer);
      const receipt = readdirSync(fixture.deps.dir).filter(name => name.endsWith('.json'))
        .map(name => JSON.parse(readFileSync(join(fixture.deps.dir, name), 'utf8')))[0];
      expect(receipt).toMatchObject({ acknowledged: true,
        input: { replyCardTarget: persistedTarget, backendSurvivesRestart: false } });
      expect(cards).toHaveLength(1);
    } finally { config.session.dataDir = previousDir; }
  });

  it('semantic receipt identity ignores object key order but retains question, responder, scope and waiting policy', async () => {
    const fixture = setup();
    const original = { ...input, answererOpenId: 'ou_author', questions: [{ ...input.questions[0],
      defaultSelectedKeys: ['yes'], allowCustom: false }] };
    await fixture.manager.wait(original);
    const reordered = { ...original, questions: [{ allowCustom: false, defaultSelectedKeys: ['yes'],
      multiSelect: false, options: [{ label: '确认', key: 'yes' }, { label: '拒绝', key: 'no' }],
      prompt: original.questions[0]!.prompt, input: undefined }] };
    await expect(fixture.manager.wait(reordered)).resolves.toEqual(answer);
    expect(fixture.manager.acknowledge(reordered)).toEqual(answer);
    for (const changed of [
      { timeoutMs: 0 }, { answererOpenId: 'ou_other' }, { chatId: 'other' }, { rootMessageId: 'om_other' },
      { originKind: 'hook' }, { questions: [{ ...original.questions[0], prompt: 'revision 5' }] },
      { questions: [{ ...original.questions[0], defaultSelectedKeys: ['no'] }] },
      { questions: [{ ...original.questions[0], allowCustom: true }] },
      { questions: [{ ...original.questions[0], options: [...original.questions[0]!.options].reverse() }] },
      { deliveryTarget: { kind: 'document-author' as const, openId: 'ou_author',
        turnId: 'comment-turn', fileToken: 'doc', commentId: 'comment' } },
    ]) {
      await expect(fixture.manager.wait({ ...original, ...changed })).rejects.toThrow('identity conflict');
      expect(fixture.manager.acknowledge({ ...original, ...changed })).toBeUndefined();
    }
  });

  it('no-deadline restore before delivery re-sends the same card and never starts a timeout', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    const store = createAskPersistStore(join(fixture.deps.dir, 'broker'));
    const cards: PendingAsk[] = [];
    setAskPersistStore(store);
    setCanTalkChecker(() => true);
    setCardDispatcher({ send: async ask => { cards.push(ask); return new Promise(() => {}); } });
    const noDeadline = { ...input, timeoutMs: 0 };
    void createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk }).wait(noDeadline);
    await vi.advanceTimersByTimeAsync(30 * 24 * 3600_000);
    expect(store.list()[0]).toMatchObject({ deadlineAt: 0, timeoutMs: 0 });
    expect(store.list()[0]?.cardMessageId).toBeUndefined();
    _resetForTest();
    setAskPersistStore(store);
    setCanTalkChecker(() => true);
    setCardDispatcher({ send: async ask => { cards.push(ask); return { messageId: 'card' }; } });
    expect(restorePersistedAsks(Date.now(), 'app')).toBe(1);
    const recovered = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      releaseHandoff: releaseExplicitAskHandoff });
    const waiting = recovered.wait(noDeadline);
    await vi.advanceTimersByTimeAsync(30 * 24 * 3600_000);
    expect(cards).toHaveLength(2);
    expect(cards[1]).toMatchObject({ askId: cards[0]!.askId, nonce: cards[0]!.nonce,
      dispatchUuid: cards[0]!.dispatchUuid, deadlineAt: 0 });
    expect(vi.getTimerCount()).toBe(0);
    expect(tryResolveAsk({ askId: cards[0]!.askId, nonce: cards[0]!.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
    await expect(waiting).resolves.toEqual(answer);
  });

  it('a closed or rebound no-deadline session invalidates its own restored card and retains a non-approval receipt', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    const store = createAskPersistStore(join(fixture.deps.dir, 'broker'));
    const cards: PendingAsk[] = [];
    const wire = () => {
      setAskPersistStore(store);
      setCanTalkChecker(() => true);
      setCardDispatcher({ send: async ask => { cards.push(ask); return { messageId: ask.askId }; } });
    };
    wire();
    const noDeadline = { ...input, timeoutMs: 0 };
    void createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk }).wait(noDeadline);
    const otherSession = { ...noDeadline, sessionId: 'other-session' };
    const unrelated = registerHostAsk(otherSession);
    await Promise.resolve();
    const original = cards[0]!;
    _resetForTest(); wire();
    expect(restorePersistedAsks(Date.now(), 'app')).toBe(2);
    const recovered = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      shouldInvalidate: () => true, invalidate: invalidateExplicitAsk, releaseHandoff: releaseExplicitAskHandoff });
    await recovered.sweep();
    expect(getAskSnapshot(original.askId)?.result).toMatchObject({ kind: 'invalidated' });
    // The closed session never reconnects: the sweep itself must commit the
    // non-approval receipt and release the broker handoff.
    await vi.advanceTimersByTimeAsync(0);
    const receipts = readdirSync(fixture.deps.dir).filter(file => /^[a-f0-9]{64}\.json$/.test(file))
      .map(file => JSON.parse(readFileSync(join(fixture.deps.dir, file), 'utf8')));
    expect(receipts).toEqual([expect.objectContaining({ result: expect.objectContaining({ kind: 'invalidated', timedOut: false }) })]);
    expect(store.list()).toHaveLength(1);
    await expect(recovered.wait(noDeadline)).resolves.toMatchObject({ kind: 'invalidated', timedOut: false });
    expect(tryResolveAsk({ askId: original.askId, nonce: original.nonce, selected: 'yes', by: 'human' })).toBe('already_settled');
    expect(store.list()).toHaveLength(1);
    const otherCard = cards[1]!;
    expect(tryResolveAsk({ askId: otherCard.askId, nonce: otherCard.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
    expect(fixture.dispatch).not.toHaveBeenCalled();
    void unrelated;
  });

  it.each([0, 10_000])('explicit reconnect honors no deadline or the original finite budget (%s)', async timeoutMs => {
    let clock = 0;
    const requests: Record<string, unknown>[] = [];
    const body = { timeoutMs, originKind: 'explicit', requestId: 'stable' };
    const retryable = Object.assign(new Error('daemon restarting'), { retryable: true });
    const post = async (request: Record<string, unknown>) => {
      requests.push(request);
      if (requests.length <= 2) throw retryable;
      return answer;
    };
    const waiting = waitForExplicitAskResult(body, post, {
      now: () => clock, sleep: async () => { clock += 90_000; },
    });
    if (timeoutMs === 0) {
      await expect(waiting).resolves.toEqual(answer);
      expect(requests).toEqual([body, body, body]);
    } else {
      await expect(waiting).rejects.toThrow('daemon restarting');
      expect(requests).toEqual([body, body]);
    }
  });

  it('no-deadline persistence rejects zero markers on hooks and inconsistent explicit records', () => {
    const fixture = setup();
    const store = createAskPersistStore(join(fixture.deps.dir, 'broker'));
    const record = {
      v: 2 as const, askKey: 'no-deadline', requestId: 'stable', askId: 'ask', nonce: 'nonce',
      larkAppId: 'app', sessionId: 'session', chatId: 'chat', rootMessageId: null,
      questions: input.questions, selections: [[]], createdAt: 1000,
      originKind: 'host_explicit', timeoutMs: 0, deadlineAt: 0,
    };
    store.put(record);
    expect(store.list(30 * 24 * 3600_000)).toHaveLength(1);
    for (const changed of [{ originKind: 'hook' }, { deadlineAt: 1000 }, { timeoutMs: undefined }]) {
      store.put({ ...record, ...changed });
      expect(store.list()).toHaveLength(0);
    }
  });

  it.each([false, true])('no-deadline Ask restores and reconnects to one card, with a late single-consumption answer (answer before reconnect: %s)', async answerBeforeReconnect => {
    vi.useFakeTimers();
    const fixture = setup();
    const noDeadline = { ...input, timeoutMs: 0 };
    const store = createAskPersistStore(join(fixture.deps.dir, 'broker'));
    const cards: PendingAsk[] = [];
    const wire = () => {
      setAskPersistStore(store);
      setCanTalkChecker(() => true);
      setCardDispatcher({ send: async ask => { cards.push(ask); return { messageId: 'card' }; } });
    };
    wire();
    const first = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk });
    void first.wait(noDeadline);
    await Promise.resolve();
    const original = cards[0]!;
    await vi.advanceTimersByTimeAsync(30 * 24 * 3600_000);
    expect(store.list()[0]).toMatchObject({ timeoutMs: 0, deadlineAt: 0 });
    expect(store.list()[0]?.answeredResult).toBeUndefined();
    _resetForTest(); wire();
    expect(restorePersistedAsks(Date.now(), 'app')).toBe(1);
    await vi.advanceTimersByTimeAsync(30 * 24 * 3600_000);
    if (answerBeforeReconnect) {
      expect(tryResolveAsk({ askId: original.askId, nonce: original.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
      await vi.advanceTimersByTimeAsync(30 * 24 * 3600_000);
      _resetForTest(); wire();
      expect(restorePersistedAsks(Date.now(), 'app')).toBe(1);
    }
    const restored = createExplicitAskContinuation({ ...fixture.deps, register: registerHostAsk,
      releaseHandoff: releaseExplicitAskHandoff });
    const waiting = restored.wait(noDeadline);
    if (!answerBeforeReconnect) {
      await vi.advanceTimersByTimeAsync(30 * 24 * 3600_000);
      expect(tryResolveAsk({ askId: original.askId, nonce: original.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
    }
    await expect(waiting).resolves.toEqual(answer);
    expect(await restored.wait(noDeadline)).toEqual(answer);
    expect(cards).toHaveLength(1);
    expect(store.list()).toHaveLength(0);
    fixture.tick();
    await restored.sweep(); await restored.sweep();
    expect(fixture.dispatch).toHaveBeenCalledTimes(1);
  });

  it.each(['group', 'p2p'] as const)('production recovery builder respects %s transport permission', chatType => {
    const request = explicitAskRecoveryRequest({ version: 1, input, result: answer }, 'ask-stable-key', chatType);
    expect(validateTriggerRequest(request).ok).toBe(true);
    expect(request.target).toEqual({ kind: 'turn', sessionId: 'session' });
    expect(request.options!.allowChatMessages).toBe(chatType === 'group');
    expect(request.options!.steer).toBeUndefined();
    expect(request.instruction).toContain('solution revision');
    expect(request.instruction).toContain('timeout or invalidation is not human approval');
  });

  it('normal acknowledged result never dispatches; duplicate request returns same result', async () => {
    const t = setup();
    expect(await t.manager.wait(input)).toEqual(answer);
    expect(t.manager.acknowledge(input)).toEqual(answer);
    t.tick(); await t.manager.sweep();
    const rebooted = createExplicitAskContinuation(t.deps);
    expect(await rebooted.wait(input)).toEqual(answer);
    await rebooted.sweep();
    expect(t.register).toHaveBeenCalledTimes(1); expect(t.dispatch).not.toHaveBeenCalled();
  });
  it.each(['acknowledged', 'delivered'] as const)('keeps a %s receipt for late reconnects, then deletes it', async state => {
    const t = setup(); const day = 24 * 3600000;
    await t.manager.wait(input);
    if (state === 'acknowledged') t.manager.acknowledge(input);
    else { t.tick(); await t.manager.sweep(); expect(t.dispatch).toHaveBeenCalledTimes(1); }
    t.advance(day); await t.manager.sweep();
    expect(readdirSync(t.deps.dir)).toHaveLength(1);
    expect(await createExplicitAskContinuation(t.deps).wait(input)).toEqual(answer);
    t.advance(30 * day); await t.manager.sweep();
    expect(readdirSync(t.deps.dir)).toEqual([]);
    expect(t.register).toHaveBeenCalledTimes(1); expect(t.dispatch).toHaveBeenCalledTimes(state === 'delivered' ? 1 : 0);
  });
  it('never deletes an answer that was neither acknowledged nor delivered', async () => {
    const t = setup(); await t.manager.wait(input); t.setResumable(false);
    t.advance(30 * 24 * 3600000); await t.manager.sweep();
    expect(readdirSync(t.deps.dir)).toHaveLength(1);
    t.setResumable(true); await t.manager.sweep();
    expect(t.dispatch).toHaveBeenCalledTimes(1);
  });
  it('matches origin, attempt and worker generation against live daemon authority', () => {
    const receipt = { version: 1 as const, input, result: answer,
      origin: { turnId: 'turn-1', dispatchAttempt: 2, workerGeneration: 3 } };
    const live = { workerAlive: true, turnId: 'turn-1', dispatchAttempt: 2, workerGeneration: 3 };
    expect(explicitAskOriginIsLive(receipt, live)).toBe(true);
    expect(explicitAskOriginIsLive(receipt, { ...live, terminal: true })).toBe(false);
    expect(explicitAskOriginIsLive(receipt, { ...live, turnId: 'turn-2' })).toBe(false);
    expect(explicitAskOriginIsLive(receipt, { ...live, dispatchAttempt: 3 })).toBe(false);
    expect(explicitAskOriginIsLive(receipt, { ...live, workerGeneration: 4 })).toBe(false);
    expect(explicitAskOriginIsLive(receipt, { ...live, workerAlive: false })).toBe(false);
    expect(explicitAskOriginIsLive(receipt, undefined)).toBe(false);
    expect(explicitAskOriginIsLive({ version: 1, input, result: answer }, undefined)).toBe(true);
  });
  it('does not accept stdout acknowledgement after the originating turn ended', async () => {
    const t = setup();
    const origin = { turnId: 'turn-1', workerGeneration: 3 };
    await t.manager.wait(input, origin);
    expect(t.manager.acknowledge(input, receipt => {
      expect(receipt.origin).toEqual(origin);
      return false;
    })).toEqual(answer);
    t.tick();
    const rebooted = createExplicitAskContinuation(t.deps);
    await rebooted.sweep(); await rebooted.sweep();
    expect(t.dispatch).toHaveBeenCalledTimes(1);
    expect(t.dispatch.mock.calls[0]![0].origin).toEqual(origin);
  });
  it('accepts acknowledgement while the originating turn is live', async () => {
    const t = setup();
    await t.manager.wait(input, { turnId: 'turn-1', workerGeneration: 3 });
    expect(t.manager.acknowledge(input, () => true)).toEqual(answer);
    t.tick(); await t.manager.sweep();
    expect(t.dispatch).not.toHaveBeenCalled();
  });
  it('lost result/CLI death resumes the original session once across restart', async () => {
    const t = setup(); await t.manager.wait(input); t.tick();
    const rebooted = createExplicitAskContinuation(t.deps);
    await rebooted.sweep(); await rebooted.sweep();
    expect(t.dispatch).toHaveBeenCalledTimes(1);
    expect(t.dispatch.mock.calls[0]![0].input.sessionId).toBe('session');
  });
  it('retains a document answer for reconnect without dispatching an unbound recovery turn', async () => {
    const t = setup();
    const documentInput = { ...input, chatId: 'doc:fixture:comment', answererOpenId: 'ou_author',
      deliveryTarget: { kind: 'document-author' as const, openId: 'ou_author',
        turnId: 'comment-turn', fileToken: 'fixture', commentId: 'comment' } };
    await t.manager.wait(documentInput);
    t.tick();
    const rebooted = createExplicitAskContinuation(t.deps);
    await rebooted.sweep();
    expect(t.dispatch).not.toHaveBeenCalled();
    expect(await rebooted.wait(documentInput)).toEqual(answer);
    expect(rebooted.acknowledge(documentInput)).toEqual(answer);
    expect(t.register).toHaveBeenCalledTimes(1);
    expect(() => explicitAskRecoveryRequest({ version: 1, input: documentInput, result: answer }, 'key', 'group'))
      .toThrow(/document.*recovery/i);
  });
  it('failed/ambiguous dispatch retries with identical key; concurrent sweeps serialize', async () => {
    const t = setup(); t.dispatch.mockResolvedValueOnce(false);
    await t.manager.wait(input); t.tick();
    await Promise.all([t.manager.sweep(), t.manager.sweep()]);
    await t.manager.sweep();
    expect(t.dispatch).toHaveBeenCalledTimes(2);
    expect(t.dispatch.mock.calls[0]![1]).toBe(t.dispatch.mock.calls[1]![1]);
  });
  it('busy, closed or rebound session retains evidence without dispatch', async () => {
    const t = setup(); await t.manager.wait(input); t.tick(); t.setResumable(false);
    await t.manager.sweep(); expect(t.dispatch).not.toHaveBeenCalled();
    t.setResumable(true); await t.manager.sweep(); expect(t.dispatch).toHaveBeenCalledTimes(1);
  });
  it('a mention is presentation: it reaches the card but not the receipt, so a reconnect whose lookup flipped still joins', async () => {
    const t = setup();
    t.register.mockImplementationOnce(() => new Promise<AskResult>(() => {}));
    void t.manager.wait(input, undefined, { mentionedOpenId: 'ou_human' });
    expect(t.register).toHaveBeenCalledWith(expect.objectContaining({ mentionedOpenId: 'ou_human' }));
    const rebooted = createExplicitAskContinuation(t.deps);
    expect(await rebooted.wait(input)).toEqual(answer);
    expect(JSON.stringify(readdirSync(t.deps.dir).map(f => readFileSync(join(t.deps.dir, f), 'utf8')))).not.toContain('ou_human');
  });
  it('old revision/scope cannot reuse or acknowledge an existing invocation', async () => {
    const t = setup(); await t.manager.wait(input);
    const changed = { ...input, questions: [{ ...input.questions[0], prompt: 'revision 5' }] };
    await expect(t.manager.wait(changed)).rejects.toThrow('identity conflict');
    expect(t.manager.acknowledge(changed)).toBeUndefined();
  });
  it('timeout stays a timeout in the recovered receipt; no synthesized approval', async () => {
    const t = setup(); const timeout: AskResult = { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true };
    t.register.mockResolvedValue(timeout as typeof answer);
    expect(await t.manager.wait(input)).toEqual(timeout); t.tick(); await t.manager.sweep();
    expect(t.dispatch.mock.calls[0]![0].result).toEqual(timeout);
  });
  it('a restart past the original deadline times out without re-sending or resetting the card', async () => {
    const t = setup(); let card: PendingAsk | undefined; let sends = 0;
    const store = createAskPersistStore(join(t.deps.dir, 'broker'));
    const wire = () => {
      setCanTalkChecker(() => true);
      setCardDispatcher({ send: async ask => { sends++; card = ask; return { messageId: 'card' }; } });
      setAskPersistStore(store);
    };
    wire(); const manager = createExplicitAskContinuation({ ...t.deps, register: registerHostAsk });
    void manager.wait({ ...input, timeoutMs: 1000 });
    await vi.waitFor(() => expect(card).toBeDefined());
    const deadline = store.list()[0]!.deadlineAt;
    _resetForTest(); wire();
    vi.spyOn(Date, 'now').mockReturnValue(deadline + 1000);
    expect(store.list()).toHaveLength(1);
    restorePersistedAsks(Date.now(), 'app');
    const restored = createExplicitAskContinuation({ ...t.deps, register: registerHostAsk });
    expect(await restored.wait({ ...input, timeoutMs: 1000 })).toMatchObject({ kind: 'timedOut', timedOut: true });
    expect(sends).toBe(1);
  });

  it('missing durable handoff fails closed instead of issuing another confirmation', async () => {
    const t = setup();
    const pending = new Promise<AskResult>(() => {});
    const first = createExplicitAskContinuation({ ...t.deps, register: () => pending });
    void first.wait(input);
    const restored = createExplicitAskContinuation({ ...t.deps, hasHandoff: () => false });
    expect(await restored.wait(input)).toMatchObject({ kind: 'invalidated' });
    expect(t.register).not.toHaveBeenCalled();
  });

  it.each([1, 2])('retains the answer across %s crashes between broker settlement and receipt fsync', async crashes => {
    const t = setup(); let card: PendingAsk | undefined;
    const store = createAskPersistStore(join(t.deps.dir, 'broker'));
    const wire = () => {
      setCanTalkChecker(() => true);
      setCardDispatcher({ send: async ask => { card = ask; return { messageId: 'card' }; } });
      setAskPersistStore(store);
    };
    wire();
    const crash = async (ask: CreateAskInput) => { await registerHostAsk(ask); throw new Error('crash before receipt commit'); };
    const first = createExplicitAskContinuation({ ...t.deps, register: crash });
    const waiting = first.wait(input);
    await vi.waitFor(() => expect(card).toBeDefined());
    expect(tryResolveAsk({ askId: card!.askId, nonce: card!.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
    await expect(waiting).rejects.toThrow('crash');
    expect(store.list(Date.now() + 25 * 3600000)[0]!.answeredResult).toEqual(answer);
    if (crashes === 2) {
      _resetForTest(); wire(); restorePersistedAsks(Date.now(), 'app');
      const second = createExplicitAskContinuation({ ...t.deps, register: crash });
      await expect(second.wait(input)).rejects.toThrow('crash');
      expect(store.list()[0]!.answeredResult).toEqual(answer);
    }
    _resetForTest(); wire(); restorePersistedAsks(Date.now(), 'app');
    const recovered = createExplicitAskContinuation({ ...t.deps, register: registerHostAsk, releaseHandoff: releaseExplicitAskHandoff });
    expect(await recovered.wait(input)).toEqual(answer);
    expect(store.list()).toHaveLength(0);
    t.tick(); await recovered.sweep(); expect(t.dispatch).toHaveBeenCalledTimes(1);
  });
  it('real broker restores the same card identity and receives the click after daemon restart', async () => {
    const t = setup(); let card: PendingAsk | undefined;
    setCanTalkChecker(() => true);
    setCardDispatcher({ send: async ask => { card = ask; return { messageId: 'card' }; }, onSettle: async () => {} });
    setAskPersistStore(createAskPersistStore(join(t.deps.dir, 'broker')));
    const manager = createExplicitAskContinuation({ ...t.deps, register: registerHostAsk });
    void manager.wait(input);
    await vi.waitFor(() => expect(card).toBeDefined());
    const original = card!;
    _resetForTest();
    setCanTalkChecker(() => true);
    setCardDispatcher({ send: async ask => { card = ask; return { messageId: 'card' }; }, onSettle: async () => {} });
    setAskPersistStore(createAskPersistStore(join(t.deps.dir, 'broker')));
    restorePersistedAsks(Date.now(), 'app');
    const restored = createExplicitAskContinuation({ ...t.deps, register: registerHostAsk });
    await restored.sweep();
    expect(tryResolveAsk({ askId: original.askId, nonce: original.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
    expect(await restored.wait(input)).toEqual(answer);
    t.tick(); await restored.sweep(); expect(t.dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('explicit Ask no-wait registration', () => {
  function noWaitSetup() {
    const t = setup();
    let snapshot: { askId: string; cardMessageId?: string; result?: AskResult } | undefined;
    const manager = createExplicitAskContinuation({
      ...t.deps,
      snapshot: () => snapshot,
      sleep: async () => {},
      cardAckPollMs: 1,
      cardAckDeadlineMs: 1000,
    });
    return { ...t, manager, setSnapshot: (value: typeof snapshot) => { snapshot = value; } };
  }

  it('returns pending only after the card is delivered, with the receipt already on disk', async () => {
    const t = noWaitSetup();
    t.register.mockImplementation(() => new Promise<AskResult>(() => {}));
    let polls = 0;
    const manager = createExplicitAskContinuation({
      ...t.deps,
      snapshot: () => {
        polls += 1;
        return polls < 3 ? { askId: 'ask-1' } : { askId: 'ask-1', cardMessageId: 'om_card' };
      },
      sleep: async () => {},
      cardAckPollMs: 1,
      cardAckDeadlineMs: 1000,
    });
    const pending = await manager.registerPending(input);
    expect(pending).toEqual({ status: 'pending', requestId: 'request', askId: 'ask-1', cardMessageId: 'om_card' });
    expect(t.register).toHaveBeenCalledTimes(1);
    const receipts = readdirSync(t.deps.dir).filter(file => /^[a-f0-9]{64}\.json$/.test(file));
    expect(receipts).toHaveLength(1);
    const receipt = JSON.parse(readFileSync(join(t.deps.dir, receipts[0]!), 'utf8')) as ExplicitAskReceipt;
    expect(receipt.input.requestId).toBe('request');
    expect(receipt.result).toBeUndefined();
  });

  it('does not wait for the human answer', async () => {
    const t = noWaitSetup();
    t.setSnapshot({ askId: 'ask-1', cardMessageId: 'om_card' });
    const pending = t.manager.registerPending(input);
    await expect(pending).resolves.toMatchObject({ status: 'pending' });
    expect(t.register).toHaveBeenCalledTimes(1);
  });

  it('reports a settled ask instead of pending when the result is already recorded', async () => {
    const t = noWaitSetup();
    t.setSnapshot({ askId: 'ask-1', cardMessageId: 'om_card', result: answer });
    await expect(t.manager.registerPending(input)).resolves.toEqual({
      status: 'settled', requestId: 'request', askId: 'ask-1', result: answer,
    });
  });

  it('rejects when registration itself fails', async () => {
    const t = noWaitSetup();
    t.register.mockRejectedValue(new Error('broker down'));
    await expect(t.manager.registerPending(input)).rejects.toThrow('broker down');
  });

  it('rejects when the card is never acknowledged within the deadline', async () => {
    const t = noWaitSetup();
    t.register.mockImplementation(() => new Promise<AskResult>(() => {}));
    let clock = 0;
    const manager = createExplicitAskContinuation({
      ...t.deps,
      now: () => clock,
      snapshot: () => ({ askId: 'ask-1' }),
      sleep: async (ms: number) => { clock += ms; },
      cardAckPollMs: 100,
      cardAckDeadlineMs: 300,
    });
    await expect(manager.registerPending(input)).rejects.toThrow(/card delivery/);
  });

  it('tears down a timed-out no-wait registration so a late answer never wakes the session', async () => {
    const t = noWaitSetup();
    let resolveRegister: (r: AskResult) => void = () => {};
    t.register.mockImplementation(() => new Promise<AskResult>(resolve => { resolveRegister = resolve; }));
    const invalidate = vi.fn();
    let clock = 0;
    const manager = createExplicitAskContinuation({
      ...t.deps,
      invalidate,
      now: () => clock,
      snapshot: () => ({ askId: 'ask-1' }),
      sleep: async (ms: number) => { clock += ms; },
      cardAckPollMs: 100,
      cardAckDeadlineMs: 300,
    });
    await expect(manager.registerPending(input)).rejects.toThrow(/card delivery/);
    expect(invalidate).toHaveBeenCalledTimes(1);
    // The card delivery lands late and the human answers after the caller
    // already received the failure.
    resolveRegister(answer);
    await new Promise(resolve => setTimeout(resolve, 10));
    clock += 10_000;
    await manager.sweep();
    expect(t.dispatch).not.toHaveBeenCalled();
  });

  it('fails open to recovery when deadline invalidation cannot be confirmed', async () => {
    const t = noWaitSetup();
    let resolveRegister: (r: AskResult) => void = () => {};
    t.register.mockImplementation(() => new Promise<AskResult>(resolve => { resolveRegister = resolve; }));
    const invalidate = vi.fn(() => { throw new Error('injected settlement write failure'); });
    let clock = 0;
    const manager = createExplicitAskContinuation({
      ...t.deps,
      invalidate,
      now: () => clock,
      snapshot: () => ({ askId: 'ask-1' }),
      sleep: async (ms: number) => { clock += ms; },
      cardAckPollMs: 100,
      cardAckDeadlineMs: 300,
    });
    await expect(manager.registerPending(input)).rejects.toThrow(/card delivery/);
    // Invalidation did not durably settle the broker ask; a late answer must
    // still be delivered by the sweep rather than silently swallowed.
    resolveRegister(answer);
    await new Promise(resolve => setTimeout(resolve, 10));
    clock += 10_000;
    await manager.sweep();
    expect(t.dispatch).toHaveBeenCalledTimes(1);
    expect(t.dispatch.mock.calls[0]![0].result).toEqual(answer);
  });

  it('a no-wait ask still wakes the session through the normal sweep after an answer', async () => {
    const t = noWaitSetup();
    t.setSnapshot({ askId: 'ask-1', cardMessageId: 'om_card' });
    await t.manager.registerPending(input);
    t.tick();
    const rebooted = createExplicitAskContinuation(t.deps);
    await rebooted.sweep();
    expect(t.dispatch).toHaveBeenCalledTimes(1);
    expect(t.dispatch.mock.calls[0]![0].result).toEqual(answer);
  });

  describe('--timeout-default', () => {
    const shellInput = { ...input, requestId: 'default-1', timeoutMs: 60, timeoutDefaultKey: 'yes', layout: 'row' as const,
      title: '[待确认] revision 4', questions: [{ ...input.questions[0]!, allowCustom: false }] };
    const defaulted: AskResult = { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true, defaultApplied: true, answers: [['yes']] };

    /** Real broker behind the continuation: the card is delivered, then nobody answers. */
    function brokerNoWait() {
      const t = setup();
      setCanTalkChecker(() => true);
      setCardDispatcher({ send: async () => ({ messageId: 'om_card' }) });
      const manager = createExplicitAskContinuation({ ...t.deps, register: registerHostAsk, snapshot: explicitAskSnapshot,
        releaseHandoff: releaseExplicitAskHandoff, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), cardAckPollMs: 1 });
      return { ...t, manager };
    }

    it('a no-wait Ask that defaults on timeout wakes the session once, with defaultApplied and the not-chosen note', async () => {
      const t = brokerNoWait();
      expect(await t.manager.registerPending(shellInput)).toMatchObject({ status: 'pending', cardMessageId: 'om_card' });
      await vi.waitFor(() => expect(readExplicitAskReceipt(t.deps.dir, shellInput)?.result).toEqual(defaulted));
      t.tick();
      await t.manager.sweep();
      expect(t.dispatch).toHaveBeenCalledTimes(1);
      const [receipt, key] = t.dispatch.mock.calls[0]! as unknown as [ExplicitAskReceipt, string];
      const request = explicitAskRecoveryRequest(receipt, key, 'group');
      expect((request.envelope.payload as { result: AskResult }).result).toEqual(defaulted);
      expect(request.instruction).toContain(EXPLICIT_ASK_DEFAULT_APPLIED_NOTE);
      expect(request.instruction).toContain('not chosen by the person');
      t.tick();
      await t.manager.sweep();
      expect(t.dispatch).toHaveBeenCalledTimes(1);
    });

    it('a plain timeout keeps the old recovery instruction', () => {
      const timeout: AskResult = { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true };
      expect(explicitAskRecoveryRequest({ version: 1, input, result: timeout }, 'k', 'group').instruction)
        .not.toContain(EXPLICIT_ASK_DEFAULT_APPLIED_NOTE);
    });

    it('a reconnect with the same arguments gets the recorded default and acknowledging stops the sweep; changed arguments conflict', async () => {
      const t = setup();
      t.register.mockResolvedValue(defaulted as typeof answer);
      await t.manager.wait(shellInput);
      expect(await t.manager.wait(shellInput)).toEqual(defaulted);
      expect(t.register).toHaveBeenCalledTimes(1);
      expect(t.manager.acknowledge(shellInput)).toEqual(defaulted);
      t.tick();
      await t.manager.sweep();
      expect(t.dispatch).not.toHaveBeenCalled();
      for (const changed of [{ title: '[待确认] revision 5' }, { timeoutDefaultKey: 'no' }, { layout: undefined }, { bodyMarkdown: '正文' }]) {
        await expect(t.manager.wait({ ...shellInput, ...changed })).rejects.toThrow('identity conflict');
      }
    });
  });

  describe('explicit --into cardRootMessageId identity, pending conflict and restart recovery', () => {
    it('treats explicit cardRootMessageId as part of invocation identity across wait, registerPending and acknowledge', async () => {
      const fixture = setup();
      const store = createAskPersistStore(join(fixture.deps.dir, 'broker'));
      let deliveredCard: PendingAsk | undefined;
      setAskPersistStore(store);
      setCanTalkChecker(() => true);
      setCardDispatcher({ send: async ask => { deliveredCard = ask; return { messageId: 'om_card_into' }; } });

      const intoInput = { ...input, requestId: 'req-into-explicit', cardRootMessageId: 'om_topic_a' };
      const manager = createExplicitAskContinuation({
        ...fixture.deps,
        register: registerHostAsk,
        snapshot: explicitAskSnapshot,
        releaseHandoff: releaseExplicitAskHandoff,
        cardAckPollMs: 5,
      });

      const pending = await manager.registerPending(intoInput);
      expect(pending).toMatchObject({ status: 'pending', requestId: 'req-into-explicit', cardMessageId: 'om_card_into' });
      expect(deliveredCard?.cardRootMessageId).toBe('om_topic_a');

      // 尚在 pending 态：同 --into 幂等重连返回同一 pending，改 --into 或去掉 --into 必须立刻抛 identity conflict
      await expect(manager.registerPending(intoInput)).resolves.toMatchObject({ status: 'pending', cardMessageId: 'om_card_into' });
      await expect(manager.registerPending({ ...intoInput, cardRootMessageId: 'om_topic_b' })).rejects.toThrow('identity conflict');
      await expect(manager.registerPending({ ...input, requestId: 'req-into-explicit' })).rejects.toThrow('identity conflict');
      await expect(manager.wait({ ...intoInput, cardRootMessageId: 'om_topic_b' })).rejects.toThrow('identity conflict');

      // 并发重连时即便携带不同的 presentation.cardRootMessageId，也绝不覆写已冻结的显式话题根
      const joined = manager.wait(intoInput, undefined, { cardRootMessageId: 'om_turn_other' });
      expect(getAskSnapshot(deliveredCard!.askId)?.cardRootMessageId).toBe('om_topic_a');

      expect(tryResolveAsk({ askId: deliveredCard!.askId, nonce: deliveredCard!.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
      await expect(joined).resolves.toEqual(answer);

      // 终态后：同 --into 可复用并确认；变更 --into 在 wait/registerPending/acknowledge 均拒绝
      await expect(manager.wait(intoInput)).resolves.toEqual(answer);
      await expect(manager.registerPending({ ...intoInput, cardRootMessageId: 'om_topic_b' })).rejects.toThrow('identity conflict');
      expect(manager.acknowledge({ ...intoInput, cardRootMessageId: 'om_topic_b' })).toBeUndefined();
      expect(manager.acknowledge(intoInput)).toEqual(answer);
    });

    it('preserves explicit cardRootMessageId across restart before card delivery and ignores conflicting resolveCardRoot', async () => {
      const fixture = setup();
      const store = createAskPersistStore(join(fixture.deps.dir, 'broker'));
      const sentCards: PendingAsk[] = [];
      let allowDeliver = false;
      const wire = () => {
        setAskPersistStore(store);
        setCanTalkChecker(() => true);
        setCardDispatcher({
          send: async ask => {
            sentCards.push(ask);
            if (!allowDeliver) return new Promise(() => {});
            return { messageId: 'om_card_after_restart' };
          },
        });
      };
      wire();

      const intoInput = { ...input, requestId: 'req-into-restart', cardRootMessageId: 'om_topic_explicit' };
      const beforeRestart = createExplicitAskContinuation({
        ...fixture.deps,
        register: registerHostAsk,
        snapshot: explicitAskSnapshot,
        releaseHandoff: releaseExplicitAskHandoff,
      });
      void beforeRestart.wait(intoInput);
      await vi.waitFor(() => expect(sentCards).toHaveLength(1));
      expect(sentCards[0]!.cardRootMessageId).toBe('om_topic_explicit');
      expect(store.list()[0]?.cardMessageId).toBeUndefined();

      // 模拟发卡尚未确认就崩溃重启，且重启后动态 resolveCardRoot 指向别的话题
      _resetForTest();
      allowDeliver = true;
      wire();
      restorePersistedAsks(Date.now(), 'app');

      const afterRestart = createExplicitAskContinuation({
        ...fixture.deps,
        register: registerHostAsk,
        snapshot: explicitAskSnapshot,
        releaseHandoff: releaseExplicitAskHandoff,
        resolveCardRoot: () => 'om_wrong_turn_topic',
      });
      await afterRestart.sweep();
      await vi.waitFor(() => expect(sentCards).toHaveLength(2));
      expect(sentCards[1]!.cardRootMessageId).toBe('om_topic_explicit');

      const restoredCard = sentCards[1]!;
      expect(tryResolveAsk({ askId: restoredCard.askId, nonce: restoredCard.nonce, selected: 'yes', by: 'human' })).toBe('accepted');
      await vi.waitFor(() => expect(readExplicitAskReceipt(fixture.deps.dir, intoInput)?.result).toEqual(answer));
      fixture.tick();
      await afterRestart.sweep();
      expect(fixture.dispatch).toHaveBeenCalledTimes(1);
    });

    it('never lets presentation.cardRootMessageId override an explicit cardRootMessageId on first wait or reconnect', async () => {
      const fixture = setup();
      const receivedCardRoots: Array<string | undefined> = [];
      let failFirst = true;
      const manager = createExplicitAskContinuation({
        ...fixture.deps,
        register: async (regInput) => {
          receivedCardRoots.push(regInput.cardRootMessageId);
          if (failFirst) {
            failFirst = false;
            throw new Error('transient disconnect');
          }
          return answer;
        },
      });
      const intoInput = { ...input, requestId: 'req-into-pres', cardRootMessageId: 'om_topic_explicit' };
      await expect(manager.wait(intoInput, undefined, { cardRootMessageId: 'om_wrong_first' })).rejects.toThrow('transient disconnect');
      await expect(manager.wait(intoInput, undefined, { cardRootMessageId: 'om_wrong_reconnect' })).resolves.toEqual(answer);
      expect(receivedCardRoots).toEqual(['om_topic_explicit', 'om_topic_explicit']);
    });
  });
});
