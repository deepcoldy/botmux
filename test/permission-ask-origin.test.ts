/**
 * A hook permission card approves one tool call of one live execution. Runs
 * daemon.ts's real handleAskRequest (as test/ask-chat-scope-turn-target.test.ts
 * does) with the real broker and routing-generation checks; only IPC plumbing,
 * the card sender and Lark lookups are replaced. A card registered for an
 * earlier worker / turn / dispatch attempt is refused, and an answer that comes
 * back after any of them changed is not handed to the hook.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetForTest, getAskSnapshot, listPendingAsks, restorePersistedAsks, setAskPersistStore, setCanTalkChecker, setCardDispatcher, submitAsk } from '../src/core/ask-broker.js';
import { createAskPersistStore } from '../src/core/ask-persist-store.js';
import { askResponseBody, parseAskBody, registerAskForResponse, verifiedAskMention } from '../src/core/ask-api.js';
import { isHookPermissionAsk } from '../src/core/ask-hook/types.js';
import { getHookAdapter } from '../src/core/ask-hook/registry.js';
import { ASK_SELECT_ACTION, handleAskCardAction, type AskCardActionDeps } from '../src/im/lark/ask-card.js';
import { NATIVE_STANDALONE_ASK_ORIGIN, pickAskCardShell, type PendingAsk } from '../src/core/ask-types.js';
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
const PERMISSION_AUTO_OPTIONS = [
  { key: 'allow', label: '允许执行' },
  { key: 'allow_always', label: '允许，以后本 Bot 自动允许' },
  { key: 'deny', label: '拒绝' },
];

function liveSession(origin: Record<string, unknown> | null = { capability: 'cap', turnId: 'om_turn', dispatchAttempt: 2 }) {
  return {
    larkAppId: APP, chatId: CHAT, chatType: 'group' as const, scope: 'thread' as const,
    session: { sessionId: SESSION, scope: 'thread', status: 'active', rootMessageId: ROOT, ownerOpenId: 'ou_owner', cliId: 'claude-code' } as any,
    worker: { killed: false } as { killed: boolean } | null,
    workerGeneration: 2,
    activeTerminalLocalTurn: undefined as { turnId: string; workerGeneration: number } | undefined,
    managedTurnOrigin: origin ?? undefined,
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

function autoPermissionBody(): Record<string, unknown> {
  return permissionBody({ questions: [{
    prompt: '工具：Bash\n命令：echo needs approval', multiSelect: false, allowCustom: false, options: PERMISSION_AUTO_OPTIONS,
  }] });
}

function clickAllowAlways(
  ask: PendingAsk,
  setAutoApprovePermissionRequests: NonNullable<AskCardActionDeps['setAutoApprovePermissionRequests']>,
) {
  return handleAskCardAction({
    operator: { open_id: 'ou_owner' },
    action: { value: { action: ASK_SELECT_ACTION, ask_id: ask.askId, nonce: ask.nonce, key: 'allow_always' } },
  }, { larkAppId: APP, isBotAdmin: () => true, setAutoApprovePermissionRequests });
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
    parseAskBody, NATIVE_STANDALONE_ASK_ORIGIN, pickAskCardShell,
    findActiveBySessionId: (id: string) => [...activeSessions.values()].find(s => s.session.sessionId === id),
    shouldReturnAskStartupNotReady: () => false,
    isTrustedHostIpcRequest: () => true,
    authorizeSessionScopedIpc, bindSessionScopedIpcIdentity,
    larkTransportEnabled: () => true, resolveAskDeliveryRoute, isNativeGatewayCoreProcess: () => false,
    isSilentMessageListenerSession,
    getBot: () => ({ config: { apiOnly: false, cliId: 'claude-code' } }),
    codexAsyncAnswerNeedsRawInput, codexAsyncAskOriginEligible,
    resolveDocumentAskDelivery: async () => undefined,
    isHookPermissionAsk, getHookAdapter,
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
  it('the caller cannot supply the daemon-derived permission identity marker', () => {
    expect(parseAskBody(permissionBody({ permissionRequest: false }))).toEqual({ error: 'unsupported_fields' });
  });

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

  it('a hook whose claimed turn was revoked is refused instead of being rebound to no live turn', async () => {
    const { request } = world(liveSession(null));
    const pending = request(permissionBody({ originTurnId: 'om_previous', originDispatchAttempt: undefined }));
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

  it.each([null, { capability: 'cap', turnId: 'om_previous' }])(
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

  it('an ordinary CoCo allow/deny-shaped question keeps its non-permission identity', async () => {
    const ds = liveSession();
    ds.session.cliId = 'coco';
    const { request } = world(ds);
    const pending = request(permissionBody());
    const ask = await cardDelivered();
    expect(ask.permissionRequest).toBe(false);
    expect(isHookPermissionAsk(ask)).toBe(false);
    expect(allow(ask)).toBe('accepted');
    await pending.done;
    expect(pending.res).toMatchObject({ status: 200, payload: { kind: 'answered', answers: [['allow']] } });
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

  it.each(changes)('%s after the click but before the response → the answer is invalidated, not applied', async (_name, change) => {
    const ds = liveSession();
    const { activeSessions, request } = world(ds);
    const pending = request(permissionBody());
    const ask = await cardDelivered();
    setCardDispatcher({
      send: async current => { cards.push(current); return { messageId: `om_card_${cards.length}` }; },
      onSettle: () => { change(ds, activeSessions); },
    });
    expect(allow(ask)).toBe('accepted');
    await pending.done;
    expect(pending.res).toMatchObject({ status: 200, payload: originChanged });
  });

  it('a turn change before the click is rejected by the broker itself', async () => {
    const ds = liveSession();
    const { request } = world(ds);
    const pending = request(permissionBody());
    const ask = await cardDelivered();
    ds.managedTurnOrigin = { capability: 'cap-next', turnId: 'om_next', dispatchAttempt: 1 };
    expect(allow(ask)).toBe('already_settled');
    await pending.done;
    expect(pending.res).toMatchObject({ status: 200, payload: originChanged });
    expect(getAskSnapshot(ask.askId)?.result).toMatchObject(originChanged);
  });

  it.each([
    ['advances to another terminal-local turn', { turnId: 'local-b', workerGeneration: 2 }],
    ['ends without a managed turn replacing it', undefined],
  ])('a terminal-local permission card is invalidated when its turn %s', async (_name, next) => {
    const ds = liveSession(null);
    ds.activeTerminalLocalTurn = { turnId: 'local-a', workerGeneration: 2 };
    const { request } = world(ds);
    const pending = request(permissionBody({ originTurnId: 'local-a', originDispatchAttempt: undefined }));
    const ask = await cardDelivered();
    ds.activeTerminalLocalTurn = next;
    expect(allow(ask)).toBe('already_settled');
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
    const ds = liveSession(null);
    const { request } = world(ds);
    const pending = request(permissionBody({ originTurnId: undefined, originDispatchAttempt: undefined }));
    const ask = await cardDelivered();
    ds.managedTurnOrigin = { capability: 'cap', turnId: 'om_new', dispatchAttempt: 1 };
    expect(allow(ask)).toBe('already_settled');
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
    expect(allow(ask)).toBe('already_settled');
    await first.done;
    expect(first.res).toMatchObject({ status: 200, payload: originChanged });
    expect(cards).toHaveLength(1);
  });

  it('a stale allow_always click is invalidated before persistent auto-approval is written', async () => {
    const ds = liveSession();
    const { request } = world(ds);
    const pending = request(autoPermissionBody());
    const ask = await cardDelivered();
    ds.managedTurnOrigin = { capability: 'cap-next', turnId: 'om_next', dispatchAttempt: 1 };
    const writes: boolean[] = [];

    await clickAllowAlways(ask, async (_appId, enabled) => {
      writes.push(enabled);
      return { ok: true, changed: true, epoch: 1 };
    });
    await pending.done;

    expect(pending.res).toMatchObject({ status: 200, payload: originChanged });
    expect(writes).toEqual([]);
    expect(getAskSnapshot(ask.askId)?.result).toMatchObject(originChanged);
  });

  it('a turn change during the allow_always write rejects the answer and rolls back that write', async () => {
    const ds = liveSession();
    const { request } = world(ds);
    const pending = request(autoPermissionBody());
    const ask = await cardDelivered();
    const writes: Array<{ enabled: boolean; expectedEpoch?: number }> = [];

    await clickAllowAlways(ask, async (_appId, enabled, options) => {
      writes.push({ enabled, expectedEpoch: options?.expectedEpoch });
      if (enabled) ds.managedTurnOrigin = { capability: 'cap-next', turnId: 'om_next', dispatchAttempt: 1 };
      return { ok: true, changed: enabled, epoch: enabled ? 11 : 12 };
    });
    await pending.done;

    expect(pending.res).toMatchObject({ status: 200, payload: originChanged });
    expect(writes).toEqual([
      { enabled: true, expectedEpoch: undefined },
      { enabled: false, expectedEpoch: 11 },
    ]);
    expect(getAskSnapshot(ask.askId)?.result).toMatchObject(originChanged);
  });

  it('a same-daemon disconnect with a still-current origin can stash a valid allow_always answer', async () => {
    const { request } = world(liveSession(), { getSessionPersistentBackendType: () => 'tmux' });
    const pending = request(autoPermissionBody());
    const ask = await cardDelivered();
    pending.res.emit('close');
    await pending.done;
    const writes: boolean[] = [];

    await clickAllowAlways(ask, async (_appId, enabled) => {
      writes.push(enabled);
      return { ok: true, changed: true, epoch: 1 };
    });

    expect(writes).toEqual([true]);
    expect(getAskSnapshot(ask.askId)?.result).toMatchObject({ kind: 'answered', answers: [['allow_always']] });
  });

  it('a restored dormant permission card cannot write auto-approval before its hook is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-permission-origin-restart-'));
    try {
      setAskPersistStore(createAskPersistStore(dir));
      const { request } = world(liveSession(), { getSessionPersistentBackendType: () => 'tmux' });
      void request(autoPermissionBody());
      const original = await cardDelivered();

      _resetForTest();
      cards = [];
      setCanTalkChecker(() => true);
      setCardDispatcher({ send: async ask => { cards.push(ask); return { messageId: ask.cardMessageId! }; } });
      setAskPersistStore(createAskPersistStore(dir));
      expect(restorePersistedAsks(Date.now(), APP)).toBe(1);
      const restored = listPendingAsks().find(ask => ask.askId === original.askId)!;
      const writes: boolean[] = [];

      await clickAllowAlways(restored, async (_appId, enabled) => {
        writes.push(enabled);
        return { ok: true, changed: true, epoch: 1 };
      });

      expect(writes).toEqual([]);
      expect(getAskSnapshot(restored.askId)?.result).toMatchObject(originChanged);
      expect(cards).toEqual([]);
    } finally {
      _resetForTest();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
