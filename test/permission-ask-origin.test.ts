/**
 * A hook permission card approves one tool call of one live execution. Runs
 * daemon.ts's real handleAskRequest (as test/ask-chat-scope-turn-target.test.ts
 * does) with the real broker and routing-generation checks; only IPC plumbing,
 * the card sender and Lark lookups are replaced. A card registered for an
 * earlier worker / turn / dispatch attempt is refused, and an answer that comes
 * back after any of them changed is not handed to the hook.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetForTest, listPendingAsks, setCanTalkChecker, setCardDispatcher, submitAsk } from '../src/core/ask-broker.js';
import { askResponseBody, parseAskBody, registerAskForResponse, verifiedAskMention } from '../src/core/ask-api.js';
import { isHookPermissionAsk } from '../src/core/ask-hook/types.js';
import { NATIVE_STANDALONE_ASK_ORIGIN, type PendingAsk } from '../src/core/ask-types.js';
import { authorizeSessionScopedIpc, bindSessionScopedIpcIdentity } from '../src/core/daemon-ipc-session-auth.js';
import { isSilentMessageListenerSession } from '../src/core/message-listener-silence.js';
import { resolveAskDeliveryRoute } from '../src/core/native-gateway-ask-dispatch.js';
import { activeSessionKey } from '../src/core/types.js';
import { codexAsyncAnswerNeedsRawInput, codexAsyncAskOriginEligible } from '../src/services/codex-async-user-input.js';
import { productionConst, productionFunction } from './helpers/codex-async-answer-function-harness.js';

const APP = 'cli_permission_origin';
const CHAT = 'oc_permission_origin';
const ROOT = 'om_permission_root';
const SESSION = 'sess-permission-origin';

const PERMISSION_OPTIONS = [{ key: 'allow', label: '允许执行' }, { key: 'deny', label: '拒绝' }];

function liveSession(origin: Record<string, unknown> | undefined = { capability: 'cap', turnId: 'om_turn', dispatchAttempt: 2 }) {
  return {
    larkAppId: APP, chatId: CHAT, chatType: 'group' as const, scope: 'thread' as const,
    session: { sessionId: SESSION, scope: 'thread', status: 'active', rootMessageId: ROOT, ownerOpenId: 'ou_owner', cliId: 'claude-code' } as any,
    worker: { killed: false } as { killed: boolean } | null,
    workerGeneration: 2,
    managedTurnOrigin: origin,
  };
}
type Ds = ReturnType<typeof liveSession>;

function permissionBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: SESSION, chatId: CHAT, larkAppId: APP, rootMessageId: ROOT, timeoutMs: 600_000,
    requestId: 'hook-req', originKind: 'hook', originTurnId: 'om_turn', originDispatchAttempt: 2,
    questions: [{ prompt: '工具：Bash\n命令：rm -rf /srv/data', multiSelect: false, allowCustom: false, options: PERMISSION_OPTIONS }],
    ...extra,
  };
}

let cards: PendingAsk[];
beforeEach(() => {
  _resetForTest();
  cards = [];
  setCanTalkChecker(() => true);
  setCardDispatcher({ send: async ask => { cards.push(ask); return { messageId: `om_card_${cards.length}` }; } });
});
afterEach(() => { _resetForTest(); });

function world(ds: Ds, dependencies: Record<string, unknown> = {}) {
  const activeSessions = new Map<string, Ds>([[activeSessionKey(ds as any), ds]]);
  const scope: Record<string, any> = {
    readJsonBody: async (req: { body: unknown }) => req.body,
    jsonRes: (res: { status: number; payload: unknown }, status: number, payload: unknown) => { res.status = status; res.payload = payload; },
    parseAskBody, NATIVE_STANDALONE_ASK_ORIGIN,
    findActiveBySessionId: (id: string) => [...activeSessions.values()].find(s => s.session.sessionId === id),
    shouldReturnAskStartupNotReady: () => false,
    isTrustedHostIpcRequest: () => true,
    authorizeSessionScopedIpc, bindSessionScopedIpcIdentity,
    larkTransportEnabled: () => true, resolveAskDeliveryRoute, isNativeGatewayCoreProcess: () => false,
    isSilentMessageListenerSession,
    getBot: () => ({ config: { apiOnly: false, cliId: 'claude-code' } }),
    codexAsyncAnswerNeedsRawInput, codexAsyncAskOriginEligible,
    resolveDocumentAskDelivery: async () => undefined,
    isHookPermissionAsk,
    replyCardAskTarget: () => undefined,
    getSessionPersistentBackendType: () => undefined,
    verifiedAskMention, isKnownPeerBot: () => false, isHumanOpenId: async () => true,
    registerAskForResponse, askResponseBody, localeForBot: () => 'zh',
    activeSessions, activeSessionKey,
    logger: { info: () => {}, warn: () => {}, debug: () => {} },
    ...dependencies,
  };
  scope.captureRoutingGeneration = productionFunction('src/daemon.ts', 'captureRoutingGeneration', scope);
  scope.isCurrentRoutingGeneration = productionFunction('src/daemon.ts', 'isCurrentRoutingGeneration', scope);
  const handle = productionConst('src/daemon.ts', 'handleAskRequest', scope);
  const request = (body: Record<string, unknown>) => {
    const res = Object.assign(new EventEmitter(), { destroyed: false, status: 0, payload: undefined as any });
    return { res, done: handle({ body }, res) as Promise<void> };
  };
  return { activeSessions, request };
}

async function cardDelivered(count = 1): Promise<PendingAsk> {
  await vi.waitFor(() => expect(cards).toHaveLength(count));
  await vi.waitFor(() => expect(listPendingAsks().at(-1)?.cardMessageId).toBeTruthy());
  return listPendingAsks().at(-1)!;
}

function allow(ask: PendingAsk) {
  return submitAsk({ askId: ask.askId, nonce: ask.nonce, by: 'ou_owner', selections: [['allow']] });
}

const originChanged = { kind: 'invalidated', failureCode: 'permission_origin_changed', selected: null, by: null };

describe('hook permission ask: origin is checked at registration', () => {
  it('a current ask gets its card and the human answer', async () => {
    const { request } = world(liveSession());
    const pending = request(permissionBody());
    expect(allow(await cardDelivered())).toBe('accepted');
    await pending.done;
    expect(pending.res).toMatchObject({ status: 200, payload: { kind: 'answered', answers: [['allow']], by: 'ou_owner' } });
  });

  it.each([
    ['an earlier turn', { originTurnId: 'om_previous' }],
    ['an earlier dispatch attempt', { originDispatchAttempt: 1 }],
  ])('a hook captured in %s is refused before any card exists', async (_name, claim) => {
    const { request } = world(liveSession());
    const pending = request(permissionBody(claim));
    await pending.done;
    expect(pending.res).toMatchObject({ status: 409, payload: { ok: false, error: 'permission_origin_changed' } });
    expect(cards).toHaveLength(0);
    expect(listPendingAsks()).toHaveLength(0);
  });

  it('the worker being replaced while the card target is resolved refuses the ask', async () => {
    const ds = liveSession();
    const { request } = world(ds, {
      resolveDocumentAskDelivery: async () => { ds.worker = { killed: false }; return undefined; },
    });
    const pending = request(permissionBody());
    await pending.done;
    expect(pending.res).toMatchObject({ status: 409, payload: { error: 'permission_origin_changed' } });
    expect(cards).toHaveLength(0);
  });

  it.each([undefined, { capability: 'cap', turnId: 'om_previous' }])(
    'a trusted terminal hook that names no turn still asks a human (live origin %j)', async origin => {
      const { request } = world(liveSession(origin));
      const pending = request(permissionBody({ originTurnId: undefined, originDispatchAttempt: undefined }));
      expect(allow(await cardDelivered())).toBe('accepted');
      await pending.done;
      expect(pending.res).toMatchObject({ status: 200, payload: { kind: 'answered', answers: [['allow']] } });
    });

  it('an AskUserQuestion-style hook ask is not a permission card and keeps the existing behaviour', async () => {
    const { request } = world(liveSession());
    const pending = request(permissionBody({
      originTurnId: 'om_previous',
      questions: [{ prompt: '用哪个方案？', multiSelect: false, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] }],
    }));
    const ask = await cardDelivered();
    expect(submitAsk({ askId: ask.askId, nonce: ask.nonce, by: 'ou_owner', selections: [['a']] })).toBe('accepted');
    await pending.done;
    expect(pending.res).toMatchObject({ status: 200, payload: { kind: 'answered', answers: [['a']] } });
  });
});

describe('hook permission ask: origin is checked again before the answer reaches the hook', () => {
  const changes: Array<[string, (ds: Ds, activeSessions: Map<string, Ds>) => void]> = [
    ['the worker is replaced', ds => { ds.worker = { killed: false }; }],
    ['the worker is killed', ds => { ds.worker!.killed = true; }],
    ['the worker generation moves on', ds => { ds.workerGeneration += 1; }],
    ['a new turn starts', ds => { ds.managedTurnOrigin = { capability: 'cap-2', turnId: 'om_next', dispatchAttempt: 1 }; }],
    ['the turn is re-dispatched', ds => { ds.managedTurnOrigin = { ...ds.managedTurnOrigin, dispatchAttempt: 3 }; }],
    ['the turn origin is revoked', ds => { ds.managedTurnOrigin = undefined; }],
    ['the session owner changes', ds => { ds.session.ownerOpenId = 'ou_new_owner'; }],
    ['the session is closed', ds => { ds.session.status = 'closed'; }],
    ['the session is replaced in routing', (ds, activeSessions) => {
      activeSessions.set(activeSessionKey(ds as any), { ...ds, session: { ...ds.session } });
    }],
  ];

  it.each(changes)('%s while the card waits → the answer is invalidated, not applied', async (_name, change) => {
    const ds = liveSession();
    const { activeSessions, request } = world(ds);
    const pending = request(permissionBody());
    const ask = await cardDelivered();
    change(ds, activeSessions);
    expect(allow(ask)).toBe('accepted');
    await pending.done;
    expect(pending.res).toMatchObject({ status: 200, payload: originChanged });
  });

  it('a card that ends without an answer keeps its own outcome', async () => {
    const ds = liveSession();
    const { request } = world(ds);
    const pending = request(permissionBody({ timeoutMs: 1_000 }));
    await cardDelivered();
    ds.worker = { killed: false };
    await pending.done;
    expect(pending.res).toMatchObject({ status: 200, payload: { kind: 'timedOut' } });
  });

  it('a terminal-typed request is invalidated when a managed turn starts while it waits', async () => {
    const ds = liveSession(undefined);
    const { request } = world(ds);
    const pending = request(permissionBody({ originTurnId: undefined, originDispatchAttempt: undefined }));
    const ask = await cardDelivered();
    ds.managedTurnOrigin = { capability: 'cap', turnId: 'om_new', dispatchAttempt: 1 };
    expect(allow(ask)).toBe('accepted');
    await pending.done;
    expect(pending.res).toMatchObject({ status: 200, payload: originChanged });
  });

  it('a hook reconnecting after a dispatch retry cannot reuse the earlier card', async () => {
    const ds = liveSession({ capability: 'cap', turnId: 'om_turn', dispatchAttempt: 1 });
    const { request } = world(ds);
    const first = request(permissionBody({ originDispatchAttempt: 1 }));
    const ask = await cardDelivered();
    ds.workerGeneration += 1;
    ds.worker = { killed: false };
    ds.managedTurnOrigin = { capability: 'cap-2', turnId: 'om_turn', dispatchAttempt: 2 };
    const reconnect = request(permissionBody({ originDispatchAttempt: 1 }));
    await reconnect.done;
    expect(reconnect.res).toMatchObject({ status: 409, payload: { error: 'permission_origin_changed' } });
    expect(allow(ask)).toBe('accepted');
    await first.done;
    expect(first.res).toMatchObject({ status: 200, payload: originChanged });
    expect(cards).toHaveLength(1);
  });
});
