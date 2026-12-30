/**
 * Unit tests for the `retry_turn` failure-card action.
 *
 * The safety property under test is the ONE-SHOT INTERLOCK. The pre-existing
 * `retry_last_task` button gets that property for free: it requires
 * `ds.usageLimit`, which is consumed (`clearUsageLimitState`) on success, so a
 * second click finds no state and refuses. A failure card has no such
 * throwaway state, so `retry_turn` derives the same guarantee from
 * `lastFailedTurn.turnId`:
 *
 *   - the clicked card carries the turnId it was built for;
 *   - the handler resubmits only if that id still matches the session's
 *     current failed turn.
 *
 * Both directions matter and both are tested: a matching id must actually
 * resubmit (or the button is decorative), and a non-matching / absent id must
 * refuse (or a stale card can re-run a task whose side effects already landed).
 *
 * Mocked surface follows card-handler-stop-compact.test.ts.
 *
 * Run: npx vitest run test/card-handler-retry-turn.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

// ─── Mocks (before importing the module under test) ───────────────────────

vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(),
  deleteMessage: vi.fn(),
  replyMessage: vi.fn(),
  sendMessage: vi.fn(),
  sendUserMessage: vi.fn(),
  sendEphemeralCard: vi.fn(async () => 'om_eph'),
  getMessageDetail: vi.fn(),
  listThreadMessages: vi.fn(async () => []),
  listMessagesByThreadId: vi.fn(async () => [{ message_id: 'om_transcript', message_type: 'text',
    body: { content: JSON.stringify({ text: 'quoted fixture' }) }, sender: { id: 'ou_original', sender_type: 'user' } }]),
  isHumanOpenId: vi.fn(() => true),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {},
}));

vi.mock('../src/bot-registry.js', () => ({
  durableImRepliesEnabled: vi.fn(() => false),
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    botName: 'testbot',
    botOpenId: 'ou_bot',
  })),
  getAllBots: vi.fn(() => []),
  getOwnerOpenId: vi.fn(() => 'ou_owner'),
  getBotClient: vi.fn(),
}));

vi.mock('../src/services/bot-config-store.js', () => ({
  findConfigField: vi.fn(),
  applyConfigField: vi.fn(async () => ({ ok: true, newText: 'on' })),
  coerceConfigValue: vi.fn(),
  getConfigCardData: vi.fn(),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'pty', cliId: 'claude-code' },
  },
}));

const updateSessionMock = vi.fn();
vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: (...a: any[]) => updateSessionMock(...a),
  createSession: vi.fn(),
  getSession: vi.fn(),
}));

const sendWorkerInputMock = vi.fn(() => true);
const forkWorkerMock = vi.fn();
const isSessionTransferringMock = vi.fn(() => false);
const hasProtectedOwnershipMock = vi.fn(() => false);

vi.mock('../src/core/worker-pool.js', () => ({
  dshRuntimeForSession: vi.fn((): 'official' | 'tui' | undefined => undefined),
  forkWorker: (...a: any[]) => forkWorkerMock(...a),
  sendWorkerInput: (...a: any[]) => sendWorkerInputMock(...a),
  sendWorkerSessionInput: vi.fn(),
  killWorker: vi.fn(),
  closeSession: vi.fn(async () => ({ ok: true, outcome: 'closed', alreadyClosed: false })),
  teardownAuthoritativePersistentBackingBeforeClose: vi.fn(),
  scheduleCardPatch: vi.fn(),
  parkStreamCard: vi.fn(),
  clearUsageLimitState: vi.fn(),
  cardUsageLimit: vi.fn(() => undefined),
  writableTerminalLinkFor: vi.fn(() => undefined),
  workerHasInitialized: vi.fn(() => true),
  sessionSupportsWebTerminal: vi.fn(() => true),
  readableTerminalUrlFor: vi.fn(() => 'https://example.com/term'),
  liveReadableTerminalUrlFor: vi.fn(() => 'https://example.com/term'),
  resolvePrivateCardAudience: vi.fn(() => []),
  deliverWriteLinkCard: vi.fn(),
  deliverEphemeralOrReply: vi.fn(),
  CARD_POSTING_SENTINEL: '__posting__',
  requestSessionRestart: vi.fn(),
  isSessionTransferring: (...a: any[]) => isSessionTransferringMock(...a),
  getDaemonStreamingCardUsageSnapshot: vi.fn(() => undefined),
  withActiveSessionKeyLock: vi.fn(async (_m: any, _k: string, action: () => any) => action()),
  buildStreamingCardJson: vi.fn(),
  substituteCardControlFor: vi.fn(() => undefined),
  streamingCardPresentationImageKey: vi.fn(() => undefined),
  silentIdleCardFlag: vi.fn(() => false),
  idleCardLabel: vi.fn(() => undefined),
  streamCardLabel: vi.fn(() => undefined),
}));

const rememberLastCliInputMock = vi.fn();
vi.mock('../src/core/session-manager.js', () => ({
  xmlEscape: (text: string) => text,
  getSessionWorkingDir: vi.fn(() => '/tmp'),
  buildNewTopicCliInput: vi.fn(() => ({ content: 'mock-prompt' })),
  buildFollowUpCliInput: vi.fn((text: string) => ({ content: text })),
  getAvailableBots: vi.fn(async () => []),
  persistStreamCardState: vi.fn(),
  resumeSession: vi.fn(),
  rememberLastCliInput: (...a: any[]) => rememberLastCliInputMock(...a),
  ensureSessionWhiteboard: vi.fn(),
}));

vi.mock('../src/core/session-mutation-guard.js', () => ({
  hasProtectedSessionMutationOwnership: (...a: any[]) => hasProtectedOwnershipMock(...a),
}));

vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  canOperate: vi.fn(() => true),
  canTalk: vi.fn(() => true),
  canRunDaemonCommand: vi.fn(() => true),
}));

const hostedSourceRefMock = vi.fn<() => string | undefined>();
vi.mock('../src/im/lark/transport/hosted-connection.js', () => ({
  hostedIngressTurnSourceRef: () => hostedSourceRefMock(),
}));

vi.mock('../src/core/session-activity.js', () => ({
  publishAttentionPatch: vi.fn(),
  publishClosedSessionPatch: vi.fn(),
  announcePendingRepoSession: vi.fn(),
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));

vi.mock('../src/services/local-cli-opener.js', () => ({
  isLocalCliOpenCapable: vi.fn(() => false),
  isLocalCliOpenConfigured: vi.fn(() => false),
  isLocalCliOpenReady: vi.fn(() => false),
  isLocalCliOpenEnabled: vi.fn(() => false),
  localCliOpenMode: vi.fn(),
  openLocalCliInIterm: vi.fn(),
  preflightLocalCliOpen: vi.fn(() => ({ ok: false })),
}));

vi.mock('../src/global-config.js', () => ({
  readGlobalConfig: vi.fn(() => ({})),
}));

const recoveryRetryClickMock = vi.fn(async (..._a: any[]) => ({ toast: { type: 'success', content: 'ok' } }));
vi.mock('../src/core/ordinary-recovery-retry.js', () => ({
  handleOrdinaryRecoveryRetryClick: (...a: any[]) => recoveryRetryClickMock(...a),
}));

// The「下一步」row's card writes, recorded instead of sent.
const nextStepWrites: string[] = [];
vi.mock('../src/core/next-step-io.js', () => ({ nextStepIo: {
  enabled: () => true,
  locale: () => 'zh',
  issue: (_ds: unknown, prompt: string) => ({ payload: prompt, sig: 'sig' }),
  readCard: async () => JSON.stringify({ schema: '2.0', body: { elements: [
    { tag: 'markdown', content: 'answer' },
    { tag: 'markdown', element_id: 'botmux_reply_footer', content: 'signature' },
  ] } }),
  cardId: async (_ds: unknown, messageId: string) => `card_${messageId}`,
  insert: async (_ds: unknown, _cardId: string, messageId: string) => { nextStepWrites.push(`insert ${messageId}`); },
  replace: async (_ds: unknown, _cardId: string, messageId: string) => { nextStepWrites.push(`replace ${messageId}`); },
  remove: async (_ds: unknown, _cardId: string, messageId: string) => { nextStepWrites.push(`remove ${messageId}`); },
  now: () => Date.now(),
  warn: () => {},
} }));

// ─── Imports (after mocks) ────────────────────────────────────────────────

import { handleCardAction } from '../src/im/lark/card-handler.js';
import { nextStepIdle, noteNextStepCard, noteNextStepSuggestion, noteNextStepTurnStarted } from '../src/core/next-step-suggestion.js';
import { nextStepIo } from '../src/core/next-step-io.js';
import { noteCliRecap, noteRecapCard, noteRecapTurnStarted, recapIdle, type RecapIo } from '../src/core/turn-recap-state.js';
import { canOperate } from '../src/im/lark/event-dispatcher.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { personalSubstituteSessionRoutingAnchor } from '../src/core/personal-substitute-session-lane.js';
import type { Session, FailedTurnRecord } from '../src/types.js';
import { sensitiveCardActionMeta } from '../src/im/lark/card-action-routes.js';
import { takePurgeClickRollback } from '../src/services/image-purge-recovery.js';
import { hostedTurnProvenance } from '../src/core/hosted-turn-provenance.js';
import { hostedTurnGolden, issueHostedTurnProofForTest } from './helpers/hosted-turn-proof.js';
import { getBot } from '../src/bot-registry.js';

const LARK_APP_ID = 'cli_app_1';
const OWNER = 'ou_owner_user';
const ROOT = 'om_root_retry';
const SID = 'sess-retry-1';
const TURN = 'turn-aaaaaaaa-bbbb';
const hostedClaims = JSON.parse(hostedTurnGolden.payloadJson) as Record<string, unknown>;

function captureHostedCardGrant(eventId: string, turnGrantId: string): string {
  return hostedTurnProvenance.capture({
    appId: LARK_APP_ID,
    eventId,
    eventType: 'card.action.trigger',
    messageId: 'om_quote_click',
    bodySha256: hostedClaims.bodySha256 as string,
    generation: 42,
    incarnation: 7,
    turnGrantId,
    turnProof: issueHostedTurnProofForTest({
      appId: LARK_APP_ID, eventId, eventType: 'card.action.trigger', messageId: 'om_quote_click',
      hostedGeneration: 42, hostedIncarnation: 7, turnGrantId,
    }),
  });
}

function makeFailedTurn(over: Partial<FailedTurnRecord> = {}): FailedTurnRecord {
  return {
    turnId: TURN,
    userPrompt: 'do the thing',
    cliInput: 'wrapped: do the thing',
    failedAt: new Date().toISOString(),
    errorCode: 'cli_exit',
    status: 'ambiguous',
    retryCount: 0,
    ...over,
  };
}

function makeDs(over: Partial<DaemonSession> & { sessionOverrides?: Partial<Session> } = {}): DaemonSession {
  const { sessionOverrides, ...dsOver } = over;
  const session: Session = {
    sessionId: SID,
    chatId: 'oc_chat',
    rootMessageId: ROOT,
    title: 'retry task',
    status: 'active',
    createdAt: new Date().toISOString(),
    scope: 'thread',
    chatType: 'group',
    larkAppId: LARK_APP_ID,
    ownerOpenId: OWNER,
    workingDir: '/tmp/proj',
    cliId: 'claude-code',
    lastFailedTurn: makeFailedTurn(),
    ...sessionOverrides,
  } as Session;
  return {
    session,
    worker: { killed: false },
    workerPort: null,
    workerToken: null,
    larkAppId: LARK_APP_ID,
    chatId: session.chatId,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: true,
    workingDir: session.workingDir,
    streamCardId: 'om_stream_card',
    displayMode: 'hidden',
    ...dsOver,
  } as DaemonSession;
}

/** `turnId === null` omits turn_id entirely (an old card built before the pin). */
function actionData(
  turnId: string | null = TURN,
  mode: string | null = 'resend',
  action = 'retry_turn',
): any {
  return {
    operator: { open_id: OWNER },
    action: {
      value: {
        action,
        root_id: ROOT,
        session_id: SID,
        ...(turnId === null ? {} : { turn_id: turnId }),
        ...(mode === null ? {} : { mode }),
      },
    },
    context: { open_message_id: 'om_clicked' },
  };
}

function depsWith(ds: DaemonSession | undefined) {
  const activeSessions = new Map<string, DaemonSession>();
  if (ds) activeSessions.set(sessionKey(ROOT, LARK_APP_ID), ds);
  return {
    activeSessions,
    sessionReply: vi.fn(async () => 'om_reply'),
    lastRepoScan: new Map(),
  } as any;
}

beforeEach(() => {
  hostedSourceRefMock.mockReset();
  sendWorkerInputMock.mockReset();
  sendWorkerInputMock.mockReturnValue(true);
  forkWorkerMock.mockReset();
  forkWorkerMock.mockImplementation((_ds, _input, _resume, options) => { options?.onAdmission?.('accepted'); return true; });
  updateSessionMock.mockReset();
  rememberLastCliInputMock.mockReset();
  isSessionTransferringMock.mockReset();
  isSessionTransferringMock.mockReturnValue(false);
  hasProtectedOwnershipMock.mockReset();
  hasProtectedOwnershipMock.mockReturnValue(false);
  vi.mocked(canOperate).mockReset();
  vi.mocked(canOperate).mockReturnValue(true);
});

describe('retry_turn — happy path', () => {
  it('re-injects the recorded CLI input verbatim in resend mode', async () => {
    // resend is only offered when the input provably never reached the CLI, so
    // restating the request verbatim is the cleanest thing we can do.
    const ds = makeDs();
    const res = await handleCardAction(actionData(TURN, 'resend'), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    expect(sendWorkerInputMock.mock.calls[0][1]).toMatchObject({
      content: 'wrapped: do the thing',
    });
    // A cut of a turn that failed without output re-sends this card's turn.
    expect(sendWorkerInputMock.mock.calls[0][3]).toMatchObject({ failedTurnResendOf: TURN });
    expect(res?.toast?.type).toBe('success');
  });

  // The failed input is already being re-sent by an input whose CLI restart
  // (cutting the failed turn out first) is still running: a retry now would
  // run it twice.
  it('refuses while another input is already re-sending this failed turn', async () => {
    const ds = makeDs();
    ds.pendingFailedTurnRewinds = new Map([['trg_carrier', {
      failedTurnId: TURN, mode: 'merge', content: 'x', failedUserPrompt: 'x', worker: ds.worker,
    }]]);
    const res = await handleCardAction(actionData(TURN, 'resend'), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(res?.toast).toMatchObject({ type: 'warning' });
    expect(res?.toast?.content).toMatch(/正在重新发送/);
  });

  it('submits a short continue instruction in continue mode', async () => {
    // The turn may have half-executed. Replaying the original prompt verbatim
    // would risk repeating side effects, so the CLI is told to continue and
    // explicitly not redo finished work.
    const ds = makeDs();
    const res = await handleCardAction(actionData(TURN, 'continue'), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    const sent = sendWorkerInputMock.mock.calls[0][1].content as string;
    expect(sent).toContain('[BOTMUX_CONTINUE]');
    // The fork resumes the transcript, so the task text is already available to
    // the model. Re-sending it here would just burn tokens.
    expect(sent).not.toContain('do the thing');
    expect(sent).not.toContain('wrapped:');
    expect(res?.toast?.type).toBe('success');
  });

  it('keeps the original delivery envelope for a non-direct failure continue on a live worker', async () => {
    const envelope = '<botmux_reminder>deliver with botmux send</botmux_reminder>\n\n<sender name="Alice" />';
    const ds = makeDs({
      sessionOverrides: {
        lastFailedTurn: makeFailedTurn({ hookEnvelope: envelope, directFailure: undefined }),
      },
    });
    await handleCardAction(actionData(TURN, 'continue'), depsWith(ds), LARK_APP_ID);
    const sent = sendWorkerInputMock.mock.calls[0][1];
    expect(sent.content).toContain('[BOTMUX_CONTINUE]');
    expect(sent.content).toContain(envelope);
    expect(sent.hookEnvelope).toBeUndefined();
  });

  it('keeps the original delivery envelope for a direct-failure continue that reforks', async () => {
    const envelope = '<botmux_reminder>deliver with botmux send</botmux_reminder>';
    const ds = makeDs({
      worker: null,
      sessionOverrides: {
        lastFailedTurn: makeFailedTurn({ hookEnvelope: envelope, directFailure: true }),
      },
    });
    await handleCardAction(actionData(TURN, 'continue'), depsWith(ds), LARK_APP_ID);
    const sent = forkWorkerMock.mock.calls[0][1];
    expect(sent.content).toContain('[BOTMUX_CONTINUE]');
    expect(sent.content).toContain(envelope);
    expect(sent.hookEnvelope).toBeUndefined();
  });

  it('treats a card with no mode as continue (fail-safe for older cards)', async () => {
    // Defaulting to resend would blindly replay a possibly-executed turn.
    const ds = makeDs();
    await handleCardAction(actionData(TURN, null), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock.mock.calls[0][1].content).toContain('[BOTMUX_CONTINUE]');
  });

  it('forks a worker when the session has none alive', async () => {
    const ds = makeDs({ worker: undefined });
    await handleCardAction(actionData(), depsWith(ds), LARK_APP_ID);
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
  });

  it('preserves failed-turn provenance into a cold card retry', async () => {
    const ds = makeDs({
      worker: undefined,
      sessionOverrides: { lastFailedTurn: makeFailedTurn({ isFollowUp: true }) },
    });
    await handleCardAction(actionData(TURN, 'resend'), depsWith(ds), LARK_APP_ID);
    expect(forkWorkerMock.mock.calls[0][1]).toMatchObject({ isFollowUp: true });
  });

  it('preserves last-input provenance into a cold retry_last_task', async () => {
    const ds = makeDs({
      worker: null,
      streamCardId: undefined,
      lastCliInput: 'slim follow-up',
      lastCliInputIsFollowUp: true,
      lastUserPrompt: 'do the thing',
      usageLimit: { retryReady: true, retryAtMs: 0 },
    } as any);
    await handleCardAction(actionData(TURN, null, 'retry_last_task'), depsWith(ds), LARK_APP_ID);
    expect(forkWorkerMock.mock.calls[0][1]).toMatchObject({ isFollowUp: true });
  });

  it('retry_last_task rebuilds Qoder image metadata from persisted lastAttachments on replay', async () => {
    const image = { type: 'image' as const, path: '/tmp/retry-shot.png', name: 'retry-shot.png', resourceKey: 'img_retry' };
    const ds = makeDs({
      worker: null,
      streamCardId: undefined,
      lastCliInput: 'inspect this image',
      lastUserPrompt: 'inspect this image',
      lastCliInputTurnId: 'om_last',
      usageLimit: { retryReady: true, retryAtMs: 0 },
      sessionOverrides: { lastAttachments: [image] },
    } as any);
    await handleCardAction(actionData(TURN, null, 'retry_last_task'), depsWith(ds), LARK_APP_ID);
    // The shared retryInput is handed to forkManualTurn (cold) / sendWorkerInput (live);
    // attachments are the canonical source localImagesForSession falls back to.
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const payload = forkWorkerMock.mock.calls[0][1] as any;
    expect(payload.attachments).toEqual([image]);
  });

  it('retry_last_task preserves localImages-only follow-up paths when no attachments are stored', async () => {
    // Production bundled raw-input follow-ups call rememberLastCliInput with
    // only { content, localImages } and no attachments; the persisted
    // lastLocalImages must survive and be replayed (the R2 P2 regression).
    const ds = makeDs({
      worker: null,
      streamCardId: undefined,
      lastCliInput: 'follow-up with image',
      lastUserPrompt: 'follow-up with image',
      lastCliInputTurnId: 'om_last',
      usageLimit: { retryReady: true, retryAtMs: 0 },
      sessionOverrides: { lastLocalImages: ['/tmp/local-only.png'] },
    } as any);
    await handleCardAction(actionData(TURN, null, 'retry_last_task'), depsWith(ds), LARK_APP_ID);
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const payload = forkWorkerMock.mock.calls[0][1] as any;
    expect(payload.localImages).toEqual(['/tmp/local-only.png']);
    expect(payload.attachments).toBeUndefined();
  });

  it('strips clientUserMessageId so a resend cannot be deduped away', async () => {
    const ds = makeDs({
      sessionOverrides: {
        lastFailedTurn: makeFailedTurn({
          codexAppInput: { clientUserMessageId: 'prior-id', items: [] } as any,
        }),
      },
    });
    await handleCardAction(actionData(TURN, 'resend'), depsWith(ds), LARK_APP_ID);
    const sent = sendWorkerInputMock.mock.calls[0][1];
    expect(sent.codexAppInput).toBeDefined();
    expect(sent.codexAppInput.clientUserMessageId).toBeUndefined();
  });

  it('drops the codex-app sidecar in continue mode', async () => {
    // The sidecar describes "replay THIS structured input". A continue turn is
    // a different instruction, so carrying it would hand the CLI a structured
    // payload that contradicts the text.
    const ds = makeDs({
      sessionOverrides: {
        lastFailedTurn: makeFailedTurn({
          codexAppInput: { clientUserMessageId: 'prior-id', items: [] } as any,
        }),
      },
    });
    await handleCardAction(actionData(TURN, 'continue'), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock.mock.calls[0][1].codexAppInput).toBeUndefined();
  });

  it('stamps the retry attempt and persists it', async () => {
    const ds = makeDs();
    await handleCardAction(actionData(), depsWith(ds), LARK_APP_ID);
    expect(ds.session.lastFailedTurn?.retryCount).toBe(1);
    expect(ds.session.lastFailedTurn?.lastRetryAt).toBeTruthy();
    expect(updateSessionMock).toHaveBeenCalled();
  });
});

describe('retry_turn — the one-shot interlock', () => {
  it('refuses a click whose turnId no longer matches the session', async () => {
    // The session failed again after this card was posted; its record now
    // points at a different turn. Resubmitting the OLD prompt here would run
    // work the user has already moved past.
    const ds = makeDs({
      sessionOverrides: { lastFailedTurn: makeFailedTurn({ turnId: 'turn-newer-one' }) },
    });
    const res = await handleCardAction(actionData(TURN), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(res?.toast?.content).toMatch(/过期/);
  });

  it('refuses a click that carries no turnId at all', async () => {
    // Fail closed: an unpinned click cannot be proven to belong to this turn.
    const ds = makeDs();
    const res = await handleCardAction(actionData(null), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(res?.toast?.content).toMatch(/过期/);
  });

  it('blocks a second click on the same card via the cooldown', async () => {
    // This is the double-submit case the usageLimit state used to prevent for
    // retry_last_task. First click succeeds and stamps lastRetryAt; the second
    // must be refused rather than running the task twice.
    const ds = makeDs();
    const first = await handleCardAction(actionData(), depsWith(ds), LARK_APP_ID);
    expect(first?.toast?.type).toBe('success');
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);

    const second = await handleCardAction(actionData(), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1); // still 1 — not resent
    expect(second?.toast?.content).toMatch(/冷却/);
  });

  it('allows a retry again once the cooldown has elapsed', async () => {
    // The interlock must not become a permanent lockout: a genuinely stuck
    // session has to remain retryable.
    const ds = makeDs({
      sessionOverrides: {
        lastFailedTurn: makeFailedTurn({
          retryCount: 1,
          lastRetryAt: new Date(Date.now() - 60_000).toISOString(),
        }),
      },
    });
    const res = await handleCardAction(actionData(), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    expect(res?.toast?.type).toBe('success');
  });
});

describe('retry_turn — refusal branches', () => {
  it('refuses when the session has no failed-turn record', async () => {
    const ds = makeDs({ sessionOverrides: { lastFailedTurn: undefined } });
    const res = await handleCardAction(actionData(), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(res?.toast?.content).toMatch(/找不到/);
  });

  it('refuses while a session transfer is in flight', async () => {
    isSessionTransferringMock.mockReturnValue(true);
    const res = await handleCardAction(actionData(), depsWith(makeDs()), LARK_APP_ID);
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(res?.toast?.type).toBe('warning');
  });

  it('refuses to fork over a protected session backing', async () => {
    hasProtectedOwnershipMock.mockReturnValue(true);
    const ds = makeDs({ worker: undefined });
    const res = await handleCardAction(actionData(), depsWith(ds), LARK_APP_ID);
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(res?.toast?.content).toMatch(/提交失败/);
  });

  it('reports a rejected submission instead of claiming success', async () => {
    sendWorkerInputMock.mockReturnValue(false);
    const ds = makeDs();
    const res = await handleCardAction(actionData(), depsWith(ds), LARK_APP_ID);
    expect(res?.toast?.content).toMatch(/提交失败/);
    // A rejected click must NOT burn the one-shot — the user can try again.
    expect(ds.session.lastFailedTurn?.retryCount).toBe(0);
    expect(ds.session.lastFailedTurn?.lastRetryAt).toBeUndefined();
  });

  it('does not burn the one-shot when submission throws', async () => {
    sendWorkerInputMock.mockImplementation(() => { throw new Error('ipc dead'); });
    const ds = makeDs();
    const res = await handleCardAction(actionData(), depsWith(ds), LARK_APP_ID);
    expect(res?.toast?.content).toMatch(/提交失败/);
    expect(ds.session.lastFailedTurn?.retryCount).toBe(0);
  });
});

describe('purge_images_continue — behavioral dispatch', () => {
  it('submits a continuation carrying the purge flag under a fresh retry turn', async () => {
    const ds = makeDs();
    const res = await handleCardAction(
      actionData(TURN, null, 'purge_images_continue'),
      depsWith(ds),
      LARK_APP_ID,
    );
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    const [, input, retryTurnId, opts] = sendWorkerInputMock.mock.calls[0];
    expect(input.content).toContain('[BOTMUX_CONTINUE]');
    expect(retryTurnId).toMatch(/^retry-/);
    expect(opts).toMatchObject({ purgeUndersizedImages: true });
    expect(rememberLastCliInputMock).toHaveBeenCalledWith(ds, 'do the thing', input, retryTurnId);
    expect(ds.session.lastFailedTurn?.retryCount).toBe(1);
    expect(res?.toast?.type).toBe('success');
  });

  it('holds a rollback that refunds the cooldown and puts back the turn state the click replaced', async () => {
    rememberLastCliInputMock.mockImplementation((target: DaemonSession, prompt: string, input: { content: string }, turnId: string) => {
      target.suppressRecoveryCard = undefined;
      target.lastUserPrompt = target.session.lastUserPrompt = prompt;
      target.lastCliInput = target.session.lastCliInput = input.content;
      target.lastCliInputTurnId = target.session.lastCliInputTurnId = turnId;
    });
    const earlier = { lastUserPrompt: 'earlier', lastCliInput: 'earlier input', lastCliInputTurnId: 'om_earlier' };
    const ds = makeDs({
      ...earlier,
      lastScreenStatus: 'idle',
      streamCardPending: false,
      currentTurnTitle: 'earlier title',
      currentImageKey: 'img_earlier',
      suppressRecoveryCard: true,
      sessionOverrides: earlier,
    });
    await handleCardAction(actionData(TURN, null, 'purge_images_continue'), depsWith(ds), LARK_APP_ID);
    const retryTurnId = sendWorkerInputMock.mock.calls[0][2];
    expect(ds).toMatchObject({ lastScreenStatus: 'working', streamCardPending: true, lastCliInputTurnId: retryTurnId });
    const rollback = takePurgeClickRollback(ds, retryTurnId)!;
    expect(rollback.receipt).toMatchObject({
      turnId: TURN,
      previousRetryCount: 0,
      stampedAt: ds.session.lastFailedTurn?.lastRetryAt,
    });
    rollback.restoreTurnState();
    expect(ds).toMatchObject({
      ...earlier,
      lastScreenStatus: 'idle',
      streamCardPending: false,
      currentTurnTitle: 'earlier title',
      currentImageKey: 'img_earlier',
      suppressRecoveryCard: true,
    });
    expect(ds.session).toMatchObject(earlier);
  });

  it.each([
    ['cardless to card-producing', true, false],
    ['card-producing to cardless', false, true],
  ])('restores the pending card configuration after a rejected purge (%s)', async (_label, before, during) => {
    const mockedGetBot = vi.mocked(getBot);
    const previous = mockedGetBot.getMockImplementation();
    mockedGetBot.mockImplementation(() => ({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', disableStreamingCard: during },
      resolvedAllowedUsers: [], botName: 'testbot', botOpenId: 'ou_bot',
    }) as never);
    try {
      const ds = makeDs({
        lastScreenStatus: 'idle', streamCardPending: true, streamCardPendingTurnId: 'om_old',
        streamCardPendingConfigSuppressed: before,
      });
      await handleCardAction(actionData(TURN, null, 'purge_images_continue'), depsWith(ds), LARK_APP_ID);
      const retryTurnId = sendWorkerInputMock.mock.calls[0][2];
      expect(ds.streamCardPendingConfigSuppressed).toBe(during);
      takePurgeClickRollback(ds, retryTurnId)!.restoreTurnState();
      expect(ds.streamCardPendingTurnId).toBe('om_old');
      expect(ds.streamCardPendingConfigSuppressed).toBe(before);
    } finally {
      if (previous) mockedGetBot.mockImplementation(previous);
    }
  });

  it('keeps screen state a worker update replaced after the click', async () => {
    const ds = makeDs({ lastScreenStatus: 'limited', streamCardPending: true });
    await handleCardAction(actionData(TURN, null, 'purge_images_continue'), depsWith(ds), LARK_APP_ID);
    const retryTurnId = sendWorkerInputMock.mock.calls[0][2];
    ds.lastScreenStatus = 'idle';
    ds.streamCardPending = false;
    takePurgeClickRollback(ds, retryTurnId)!.restoreTurnState();
    expect(ds.lastScreenStatus).toBe('idle');
    expect(ds.streamCardPending).toBe(false);
  });

  it('fails closed without a live worker and does not consume the retry lease', async () => {
    const ds = makeDs({ worker: undefined });
    const res = await handleCardAction(
      actionData(TURN, null, 'purge_images_continue'),
      depsWith(ds),
      LARK_APP_ID,
    );
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(ds.session.lastFailedTurn?.retryCount).toBe(0);
    expect(res?.toast?.type).toBe('warning');
  });

  it('rejects stale cards without dispatching', async () => {
    const ds = makeDs({
      sessionOverrides: { lastFailedTurn: makeFailedTurn({ turnId: 'newer-turn' }) },
    });
    const res = await handleCardAction(
      actionData(TURN, null, 'purge_images_continue'),
      depsWith(ds),
      LARK_APP_ID,
    );
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(res?.toast?.content).toMatch(/过期/);
  });
});

describe('retry_turn — permission gate', () => {
  it('is registered as a sensitive action in the permission gate table', () => {
    // The sensitive-action allowlist has no type-level enforcement, so an action
    // dropped from it silently becomes clickable by anyone in the chat. Pin
    // membership here. (This used to grep the `const isSensitive` source line; the
    // list now lives in SENSITIVE_CARD_ACTIONS, so assert on the table itself —
    // the behavioural deny test right below covers the gate wiring.)
    expect(sensitiveCardActionMeta('retry_turn')).toBeDefined();
  });

  it('does not resubmit when canOperate denies the operator', async () => {
    vi.mocked(canOperate).mockReturnValue(false);
    const ds = makeDs();
    await handleCardAction(actionData(), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(forkWorkerMock).not.toHaveBeenCalled();
  });
});

describe('retry_recovery_turn — routing', () => {
  function recoveryClick(operator: string): any {
    return {
      operator: { open_id: operator, union_id: 'on_operator' },
      action: {
        value: { action: 'retry_recovery_turn', root_id: ROOT, session_id: SID, logical_turn_id: 'om_A' },
      },
      context: { open_message_id: 'om_card' },
    };
  }

  it('reaches its own sender-or-admin gate even when the generic operator gate would deny the clicker', async () => {
    // The original sender is usually a talk-only member of an oncall group:
    // the generic canOperate card gate must not swallow their click.
    recoveryRetryClickMock.mockClear();
    vi.mocked(canOperate).mockReturnValue(false);
    const ds = makeDs();
    const res = await handleCardAction(recoveryClick('ou_asker'), depsWith(ds), LARK_APP_ID);
    expect(recoveryRetryClickMock).toHaveBeenCalledTimes(1);
    expect(recoveryRetryClickMock).toHaveBeenCalledWith(ds, {
      logicalTurnId: 'om_A', operatorOpenId: 'ou_asker', operatorUnionId: 'on_operator',
    });
    expect(res?.toast?.type).toBe('success');
    // And it never takes the lastFailedTurn-based retry_turn path.
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
  });

  it('answers a click on a card whose session is gone without dispatching anything', async () => {
    recoveryRetryClickMock.mockClear();
    const res = await handleCardAction(recoveryClick('ou_asker'), depsWith(undefined), LARK_APP_ID);
    expect(res?.toast?.type).toBe('warning');
    expect(recoveryRetryClickMock).not.toHaveBeenCalled();
  });
});


describe('a retry takes over the last reply card', () => {
  /** A finished turn whose card waits for the CLI's recap; `readBack` lists
   * the legacy cards a panel write was attempted on. */
  function recapIoFor(readBack: string[], published: string[]) {
    const io: RecapIo = {
      enabled: () => true, awaySummaryWanted: () => false, requestAwaySummary: () => {}, locale: () => 'zh',
      readCard: async (_ds, messageId) => { readBack.push(messageId); return undefined; },
      cardId: async () => 'card', insert: async () => {}, replace: async () => {},
      now: () => Date.now(), warn: () => {},
    };
    return { io, unified: { kind: 'unified' as const, publish: async (markdown: string) => { published.push(markdown); } } };
  }

  it.each([
    ['retry_turn', 'resend'],
    ['purge_images_continue', null],
    ['retry_last_task', null],
  ] as const)('%s ends the previous turn\'s「本轮回顾」wait and gets its own panel', async (action, mode) => {
    const ds = makeDs({
      streamCardId: undefined,
      lastCliInput: 'wrapped: do the thing', lastUserPrompt: 'do the thing', lastCliInputTurnId: TURN,
      usageLimit: { limited: true, kind: 'usage', retryAtMs: 0, retryReady: true, retryLabel: '' } as any,
    });
    const readBack: string[] = [];
    const published: string[] = [];
    const { io, unified } = recapIoFor(readBack, published);
    noteRecapTurnStarted(ds, 'om_turn_done');
    noteRecapCard(ds, 'om_turn_done', { kind: 'legacy', messageId: 'om_card_done' }, io);
    await recapIdle(ds);
    await handleCardAction(actionData(TURN, mode, action), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    const retryTurnId = sendWorkerInputMock.mock.calls[0][2] as string;
    expect(retryTurnId).toMatch(/^retry-/);
    noteRecapCard(ds, retryTurnId, unified, io);
    noteCliRecap(ds, 'om_turn_done', '上一轮的回顾', io);
    noteCliRecap(ds, retryTurnId, '重试这一轮的回顾', io);
    await recapIdle(ds);
    // The previous turn's card is no longer the panel's: its late recap goes nowhere.
    expect(readBack).toEqual([]);
    expect(published.at(-1)).toContain('重试这一轮的回顾');
    expect(published.join('\n')).not.toContain('上一轮的回顾');
  });
});

describe('manual card retries rejected admission routing transaction', () => {
  it.each(['retry_turn', 'retry_last_task', 'purge_images_continue'] as const)('%s preserves full routing and retry eligibility', async action => {
    const { fillRetryRouting, routingSnapshot } = await import('./helpers/retry-routing.js');
    for (const mode of ['ipc', 'false', 'handled-rejected', 'partial-write-throw']) {
      const ds = makeDs({ worker: mode === 'ipc' ? { killed: false } as any : null,
        lastCliInput: 'wrapped original', lastUserPrompt: 'original', lastCliInputTurnId: TURN,
        usageLimit: { limited: true, kind: 'usage', retryAtMs: 0, retryReady: true, retryLabel: '' } });
      const before = fillRetryRouting(ds, TURN);
      let persisted: unknown;
      updateSessionMock.mockImplementation(row => { persisted = structuredClone(row); Object.assign(row, structuredClone(row)); });
      sendWorkerInputMock.mockReturnValue(false);
      forkWorkerMock.mockImplementation((target, _input, _resume, opts) => {
        updateSessionMock(target.session);
        if (mode === 'partial-write-throw') throw new Error('spawn failed');
        opts.onAdmission('rejected');
        return mode === 'handled-rejected';
      });
      for (let i = 0; i < 3; i++) {
        const event = actionData(); event.action.value.action = action;
        await handleCardAction(event, depsWith(ds), LARK_APP_ID);
        expect(routingSnapshot(ds)).toEqual(before);
        expect(persisted).toMatchObject(before);
        expect(ds.session.lastFailedTurn?.retryCount).toBe(0);
        expect(ds.session.lastFailedTurn?.lastRetryAt).toBeUndefined();
        expect(ds.usageLimit?.retryReady).toBe(true);
        expect(rememberLastCliInputMock).not.toHaveBeenCalled();
        expect(ds.streamCardPending).not.toBe(true);
      }
    }
  });
});


describe('/quote cold admission', () => {
  const event = () => ({ operator: { open_id: OWNER },
    context: { open_message_id: 'om_quote_click' }, action: { value: {
      action: 'quote_confirm', chat_id: 'oc_chat', root_id: ROOT,
      container_id: 'omt_quoted', container_kind: 'thread', title: 'quoted', invoker_open_id: OWNER,
    } } });
  it('uses the exact personal-lane session from the card instead of the unrestricted visible sibling', async () => {
    const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(ROOT, 'read-only');
    const lane = makeDs({ worker: null, sessionOverrides: {
      sessionId: 'sess-read-only-lane', personalSubstituteSessionLane: 'read-only',
      substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
    } });
    lane.runtimeRoutingAnchor = runtimeRoutingAnchor;
    const legacy = makeDs({ worker: null, sessionOverrides: { sessionId: 'sess-unrestricted-legacy' } });
    const deps = depsWith(legacy);
    deps.activeSessions.set(sessionKey(runtimeRoutingAnchor, LARK_APP_ID), lane);
    const click = event();
    click.action.value.session_id = lane.session.sessionId;

    await handleCardAction(click, deps, LARK_APP_ID);

    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    expect(forkWorkerMock.mock.calls[0][0]).toBe(lane);
    expect(forkWorkerMock.mock.calls[0][0]).not.toBe(legacy);
  });
  it('rejects a source session id that belongs to another visible root', async () => {
    const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor('om_other_quote_root', 'read-only');
    const lane = makeDs({ worker: null, sessionOverrides: {
      sessionId: 'sess-read-only-lane', rootMessageId: 'om_other_quote_root',
      personalSubstituteSessionLane: 'read-only',
    } });
    lane.runtimeRoutingAnchor = runtimeRoutingAnchor;
    const legacy = makeDs({ worker: null, sessionOverrides: { sessionId: 'sess-unrestricted-legacy' } });
    const deps = depsWith(legacy);
    deps.activeSessions.set(sessionKey(runtimeRoutingAnchor, LARK_APP_ID), lane);
    const click = event();
    click.action.value.session_id = lane.session.sessionId;

    const result = await handleCardAction(click, deps, LARK_APP_ID);

    expect(result?.toast?.type).toBe('error');
    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
  });
  it('fails closed for a legacy quote card when personal lanes share its visible root', async () => {
    const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(ROOT, 'read-only');
    const lane = makeDs({ worker: null, sessionOverrides: {
      sessionId: 'sess-read-only-lane', personalSubstituteSessionLane: 'read-only',
    } });
    lane.runtimeRoutingAnchor = runtimeRoutingAnchor;
    const legacy = makeDs({ worker: null, sessionOverrides: { sessionId: 'sess-unrestricted-legacy' } });
    const deps = depsWith(legacy);
    deps.activeSessions.set(sessionKey(runtimeRoutingAnchor, LARK_APP_ID), lane);

    const result = await handleCardAction(event(), deps, LARK_APP_ID);

    expect(forkWorkerMock).not.toHaveBeenCalled();
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(result?.toast?.type).toBe('error');
  });
  it('dispatches and remembers the exact same quote turn', async () => {
    const ds = makeDs({ worker: null });
    await handleCardAction(event(), depsWith(ds), LARK_APP_ID);
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [target, input, options] = forkWorkerMock.mock.calls[0];
    expect(target).toBe(ds);
    expect(options).toEqual({ resume: true, turnId: 'om_quote_click' });
    expect(rememberLastCliInputMock).toHaveBeenCalledWith(ds, expect.any(String), input, options.turnId);
    expect(ds.currentTurnId).toBe(options.turnId);
  });
  it('binds the confirmed interaction instead of an earlier same-card picker grant', async () => {
    const earlier = captureHostedCardGrant('evt_quote_select', 'grant-quote-select');
    const confirmed = captureHostedCardGrant('evt_quote_confirm', 'grant-quote-confirm');
    hostedSourceRefMock.mockReturnValue(confirmed);
    const ds = makeDs({ worker: null });
    try {
      await handleCardAction(event(), depsWith(ds), LARK_APP_ID);
      expect(forkWorkerMock).toHaveBeenCalledOnce();
      expect(ds.hostedTurnSourceRefs?.get('om_quote_click')).toBe(confirmed);
      hostedTurnProvenance.bind(confirmed, {
        appId: LARK_APP_ID, sessionId: SID, turnId: 'om_quote_click', dispatchAttempt: 1,
      });
      expect(hostedTurnProvenance.resolveTurn(LARK_APP_ID, SID, 'om_quote_click')?.turnGrantId)
        .toBe('grant-quote-confirm');
    } finally {
      hostedTurnProvenance.clearSession(SID);
      // The earlier picker interaction was never turn-bound; bind it only to a
      // separate cleanup scope so this real singleton leaves no test residue.
      hostedTurnProvenance.bind(earlier, {
        appId: LARK_APP_ID, sessionId: 'quote-picker-cleanup', turnId: 'om_quote_click', dispatchAttempt: 1,
      });
      hostedTurnProvenance.clearSession('quote-picker-cleanup');
    }
  });
  it.each([false, true])('does not commit a refused cold quote even if fork returns %s', async handled => {
    const ds = makeDs({ worker: null });
    forkWorkerMock.mockImplementation((_ds, _input, _resume, opts) => { opts.onAdmission('rejected'); return handled; });
    const result = await handleCardAction(event(), depsWith(ds), LARK_APP_ID);
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    expect(result?.toast?.type).toBe('error');
    expect(rememberLastCliInputMock).not.toHaveBeenCalled();
    expect(ds.currentTurnId).toBeUndefined();
    expect(ds.streamCardPending).not.toBe(true);
  });
  it('injects already-fetched recent replies with a partial receipt when a later quote page fails, and recovers on retry', async () => {
    const client = await import('../src/im/lark/client.js');
    const listMock = vi.mocked(client.listMessagesByThreadId);
    const originalImpl = listMock.getMockImplementation();
    try {
      listMock.mockImplementationOnce(async (_app, _tid, _limit, opts: any) => {
        opts?.partialRecovery?.recordGap({
          partial: true,
          failedPage: 2,
          pagesFetched: 1,
          retainedCount: 2,
          reason: 'Request failed with status code 503',
          httpStatus: 503,
          retryable: true,
        }, new Error('503'));
        return [
          { message_id: 'om_r1', msg_type: 'text', create_time: '100', body: { content: JSON.stringify({ text: 'recent one' }) }, sender: { id: 'ou_a', sender_type: 'user' } },
          { message_id: 'om_r2', msg_type: 'text', create_time: '200', body: { content: JSON.stringify({ text: 'recent two' }) }, sender: { id: 'ou_a', sender_type: 'user' } },
        ];
      });
      const ds = makeDs({ worker: null });
      const deps = depsWith(ds);
      const replySpy = vi.mocked(deps.sessionReply);
      await handleCardAction(event(), deps, LARK_APP_ID);

      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      const injectedPrompt = rememberLastCliInputMock.mock.calls[0]?.[1] as string;
      expect(injectedPrompt).toContain('truncated="partial"');
      expect(injectedPrompt).toContain('recent one');
      expect(injectedPrompt).toContain('recent two');
      expect(injectedPrompt).not.toContain('已全部包含');
      const receipt = replySpy.mock.calls[0]?.[1] as string;
      expect(receipt).toContain('2');
      expect(receipt).toContain('/quote');
    } finally {
      if (originalImpl) listMock.mockImplementation(originalImpl);
    }
  });
  it('returns a failure toast (not empty-topic) and preserves follow-up token when a partial quote has zero renderable text', async () => {
    const client = await import('../src/im/lark/client.js');
    const { stashQuoteFollowUp, takeQuoteFollowUp } = await import('../src/services/quote-topic-picker.js');
    const listMock = vi.mocked(client.listMessagesByThreadId);
    const originalImpl = listMock.getMockImplementation();
    const followUpToken = stashQuoteFollowUp('请总结刚才的结论');
    try {
      listMock.mockImplementationOnce(async (_app, _tid, _limit, opts: any) => {
        opts?.partialRecovery?.recordGap({
          partial: true,
          failedPage: 2,
          pagesFetched: 1,
          retainedCount: 1,
          reason: 'Request failed with status code 503',
          httpStatus: 503,
          retryable: true,
        }, new Error('503'));
        return [{ message_id: 'om_blank', msg_type: 'text', create_time: '100', body: { content: JSON.stringify({ text: '   ' }) }, sender: { id: 'ou_a', sender_type: 'user' } }];
      });
      const ds = makeDs({ worker: null });
      const click = event();
      (click.action.value as any).follow_up = followUpToken;
      const result = await handleCardAction(click, depsWith(ds), LARK_APP_ID);

      expect(result?.toast?.type).toBe('error');
      expect(result?.toast?.content).toContain('503');
      expect(forkWorkerMock).not.toHaveBeenCalled();
      expect(takeQuoteFollowUp(followUpToken)).toBe('请总结刚才的结论');
    } finally {
      if (originalImpl) listMock.mockImplementation(originalImpl);
    }
  });
  it('emits truncated-unknown receipt when 120 capped messages succeeded and only the 121st HAS-MORE probe failed', async () => {
    const client = await import('../src/im/lark/client.js');
    const { QUOTE_TRANSCRIPT_MAX_MESSAGES } = await import('../src/services/quote-transcript.js');
    const listMock = vi.mocked(client.listMessagesByThreadId);
    const originalImpl = listMock.getMockImplementation();
    try {
      listMock.mockImplementationOnce(async (_app, _tid, _limit, opts: any) => {
        opts?.partialRecovery?.recordGap({
          partial: true,
          failedPage: 4,
          pagesFetched: 3,
          retainedCount: QUOTE_TRANSCRIPT_MAX_MESSAGES,
          reason: 'Request failed with status code 503',
          httpStatus: 503,
          retryable: true,
        }, new Error('503'));
        return Array.from({ length: QUOTE_TRANSCRIPT_MAX_MESSAGES }, (_, i) => ({
          message_id: `om_cap_${i}`,
          msg_type: 'text',
          create_time: String(100 + i),
          body: { content: JSON.stringify({ text: `msg ${i}` }) },
          sender: { id: 'ou_a', sender_type: 'user' },
        }));
      });
      const ds = makeDs({ worker: null });
      const deps = depsWith(ds);
      const replySpy = vi.mocked(deps.sessionReply);
      await handleCardAction(event(), deps, LARK_APP_ID);

      expect(forkWorkerMock).toHaveBeenCalledTimes(1);
      const injectedPrompt = rememberLastCliInputMock.mock.calls[0]?.[1] as string;
      expect(injectedPrompt).toContain('truncated="tail"');
      expect(injectedPrompt).not.toContain('truncated="partial"');
      const receipt = replySpy.mock.calls[0]?.[1] as string;
      expect(receipt).toContain(String(QUOTE_TRANSCRIPT_MAX_MESSAGES));
      expect(receipt).not.toContain('/quote');
      expect(receipt).not.toContain(`共 ${QUOTE_TRANSCRIPT_MAX_MESSAGES} 条`);
    } finally {
      if (originalImpl) listMock.mockImplementation(originalImpl);
    }
  });
  it('preserves the parked follow-up token when worker injection is refused mid-operation (accepted === false)', async () => {
    const { stashQuoteFollowUp, takeQuoteFollowUp } = await import('../src/services/quote-topic-picker.js');
    const followUpToken = stashQuoteFollowUp('请帮我提炼行动项');
    const ds = makeDs({ worker: { killed: false } as any });
    ds.lastScreenStatus = 'idle';
    sendWorkerInputMock.mockReturnValueOnce(false);
    const click = event();
    (click.action.value as any).follow_up = followUpToken;

    const refused = await handleCardAction(click, depsWith(ds), LARK_APP_ID);
    expect(refused?.toast?.type).toBe('error');
    // Follow-up token must survive so retry still carries the user's question.
    expect(takeQuoteFollowUp(followUpToken)).toBe('请帮我提炼行动项');
  });
  it('commits a parked follow-up at most once across concurrent clicks on different cards and rejects post-commit replays without degrading', async () => {
    const client = await import('../src/im/lark/client.js');
    const { stashQuoteFollowUp } = await import('../src/services/quote-topic-picker.js');
    const listMock = vi.mocked(client.listMessagesByThreadId);
    const originalImpl = listMock.getMockImplementation();
    const ds = makeDs({ worker: { killed: false } as any });
    ds.lastScreenStatus = 'idle';
    const followUpToken = stashQuoteFollowUp('UNIQUE_CONCURRENT_FOLLOW_UP', {
      larkAppId: LARK_APP_ID,
      sessionId: ds.session.sessionId,
      invokerOpenId: OWNER,
    });

    let releaseRead!: () => void;
    const readGate = new Promise<void>(r => { releaseRead = r; });
    let readCalls = 0;
    try {
      listMock.mockImplementation(async () => {
        readCalls += 1;
        if (readCalls === 1) await readGate;
        return [{
          message_id: 'om_q_concurrent',
          msg_type: 'text',
          create_time: '100',
          body: { content: JSON.stringify({ text: 'quoted context line' }) },
          sender: { id: OWNER, sender_type: 'user' },
        }];
      });
      // Simulate worker returning accepted=true even if a competitor somehow reached admission.
      sendWorkerInputMock.mockReturnValue(true);

      const clickA = event();
      clickA.context.open_message_id = 'om_quote_card_A';
      (clickA.action.value as any).follow_up = followUpToken;
      const clickB = event();
      clickB.context.open_message_id = 'om_quote_card_B';
      (clickB.action.value as any).follow_up = followUpToken;

      const pA = handleCardAction(clickA, depsWith(ds), LARK_APP_ID);
      await vi.waitFor(() => expect(readCalls).toBe(1));
      const resB = await handleCardAction(clickB, depsWith(ds), LARK_APP_ID);
      expect(resB?.toast?.type).toBe('warning');
      expect(readCalls).toBe(1);

      releaseRead();
      await pA;
      expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
      expect(rememberLastCliInputMock.mock.calls[0]?.[1]).toContain('UNIQUE_CONCURRENT_FOLLOW_UP');

      // Even after session becomes idle again, replaying the consumed token on another card must NOT degrade to two-round mode.
      ds.lastScreenStatus = 'idle';
      const clickC = event();
      clickC.context.open_message_id = 'om_quote_card_C';
      (clickC.action.value as any).follow_up = followUpToken;
      const resC = await handleCardAction(clickC, depsWith(ds), LARK_APP_ID);
      expect(resC?.toast?.type).toBe('warning');
      expect(readCalls).toBe(1);
      expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
    } finally {
      if (originalImpl) listMock.mockImplementation(originalImpl);
    }
  });
  it('releases the follow-up reservation after read error or refusal so retry succeeds, while enforcing session/identity scope and expiry', async () => {
    const client = await import('../src/im/lark/client.js');
    const { stashQuoteFollowUp } = await import('../src/services/quote-topic-picker.js');
    const listMock = vi.mocked(client.listMessagesByThreadId);
    const originalImpl = listMock.getMockImplementation();
    const ds = makeDs({ worker: { killed: false } as any });
    ds.lastScreenStatus = 'idle';
    const otherDs = makeDs({ worker: { killed: false } as any, sessionOverrides: { sessionId: 'sess-other-quote' } });
    otherDs.lastScreenStatus = 'idle';
    const followUpToken = stashQuoteFollowUp('RETRYABLE_FOLLOW_UP_TASK', {
      larkAppId: LARK_APP_ID,
      sessionId: ds.session.sessionId,
      invokerOpenId: OWNER,
    });

    try {
      // 1. Forged card targeting another session cannot claim or consume the token.
      const wrongSessionClick = event();
      (wrongSessionClick.action.value as any).follow_up = followUpToken;
      const wrongSessionRes = await handleCardAction(wrongSessionClick, depsWith(otherDs), LARK_APP_ID);
      expect(wrongSessionRes?.toast?.type).toBe('error');
      expect(sendWorkerInputMock).not.toHaveBeenCalled();

      // 2. Transient read failure releases reservation -> retry still carries the original follow-up.
      listMock.mockRejectedValueOnce(new Error('temporary 503'));
      const retryClick = event();
      (retryClick.action.value as any).follow_up = followUpToken;
      const failedRead = await handleCardAction(retryClick, depsWith(ds), LARK_APP_ID);
      expect(failedRead?.toast?.type).toBe('error');
      expect(sendWorkerInputMock).not.toHaveBeenCalled();

      // 3. Subsequent retry succeeds with the exact follow-up instruction.
      await handleCardAction(retryClick, depsWith(ds), LARK_APP_ID);
      expect(sendWorkerInputMock).toHaveBeenCalledTimes(1);
      expect(rememberLastCliInputMock.mock.calls[0]?.[1]).toContain('RETRYABLE_FOLLOW_UP_TASK');

      // 4. Genuine expiry (> 30 min) degrades to two-round mode without stale instruction.
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-12-31T00:00:00Z'));
        const expiredToken = stashQuoteFollowUp('EXPIRED_TASK_SHOULD_NOT_RUN', {
          larkAppId: LARK_APP_ID,
          sessionId: ds.session.sessionId,
          invokerOpenId: OWNER,
        });
        vi.advanceTimersByTime(31 * 60 * 1000);
        ds.lastScreenStatus = 'idle';
        const expiredClick = event();
        (expiredClick.action.value as any).follow_up = expiredToken;
        await handleCardAction(expiredClick, depsWith(ds), LARK_APP_ID);
        expect(sendWorkerInputMock).toHaveBeenCalledTimes(2);
        const secondPrompt = rememberLastCliInputMock.mock.calls[1]?.[1] as string;
        expect(secondPrompt).toContain('<quoted_topic');
        expect(secondPrompt).not.toContain('EXPIRED_TASK_SHOULD_NOT_RUN');
      } finally {
        vi.useRealTimers();
      }
    } finally {
      if (originalImpl) listMock.mockImplementation(originalImpl);
    }
  });
  it.each([['live', { killed: false }], ['cold', null]] as const)(
    'moves the「下一步」row from the previous turn\'s card to the quote turn (%s worker)', async (_kind, worker) => {
      const ds = makeDs({ worker: worker as any });
      ds.lastScreenStatus = 'idle';
      nextStepWrites.length = 0;
      noteNextStepTurnStarted(ds, 'om_turn_before', nextStepIo);
      noteNextStepCard(ds, 'om_turn_before', { kind: 'legacy', messageId: 'om_card_before' }, nextStepIo);
      noteNextStepSuggestion(ds, 'om_turn_before', '继续', nextStepIo);
      await nextStepIdle(ds);
      expect(nextStepWrites).toEqual(['insert om_card_before']);
      await handleCardAction(event(), depsWith(ds), LARK_APP_ID);
      expect(ds.currentTurnId).toBe('om_quote_click');
      await nextStepIdle(ds);
      expect(nextStepWrites).toEqual(['insert om_card_before', 'remove om_card_before']);
      // The quote turn is the latest one: its own card gets its row.
      noteNextStepCard(ds, 'om_quote_click', { kind: 'legacy', messageId: 'om_card_quote' }, nextStepIo);
      noteNextStepSuggestion(ds, 'om_quote_click', '合码', nextStepIo);
      await nextStepIdle(ds);
      expect(nextStepWrites).toEqual(['insert om_card_before', 'remove om_card_before', 'insert om_card_quote']);
    });
  it('hands the「本轮回顾」over from the previous turn to the quote turn', async () => {
    const ds = makeDs({ worker: { killed: false } as any });
    ds.lastScreenStatus = 'idle';
    const readBack: string[] = [];
    const published: string[] = [];
    const io: RecapIo = {
      enabled: () => true, awaySummaryWanted: () => false, requestAwaySummary: () => {}, locale: () => 'zh',
      readCard: async (_ds, messageId) => { readBack.push(messageId); return undefined; },
      cardId: async () => 'card', insert: async () => {}, replace: async () => {},
      now: () => Date.now(), warn: () => {},
    };
    noteRecapTurnStarted(ds, 'om_turn_before');
    noteRecapCard(ds, 'om_turn_before', { kind: 'legacy', messageId: 'om_card_before' }, io);
    await recapIdle(ds);
    await handleCardAction(event(), depsWith(ds), LARK_APP_ID);
    expect(ds.currentTurnId).toBe('om_quote_click');
    noteRecapCard(ds, 'om_quote_click', { kind: 'unified', publish: async markdown => { published.push(markdown); } }, io);
    noteCliRecap(ds, 'om_turn_before', '上一轮的回顾', io);
    noteCliRecap(ds, 'om_quote_click', '引用这一轮的回顾', io);
    await recapIdle(ds);
    // The previous turn's card is no longer the panel's.
    expect(readBack).toEqual([]);
    expect(published.at(-1)).toContain('引用这一轮的回顾');
    expect(published.join('\n')).not.toContain('上一轮的回顾');
  });
});


describe('TRAE tool image repair — behavioral dispatch', () => {
  function data() {
    const input = actionData(TURN, null, 'purge_images_continue');
    input.action.value.image_kind = 'traex_tool_images';
    return input;
  }
  function ds(overrides: Partial<DaemonSession> = {}) {
    return makeDs({ ...overrides, sessionOverrides: { cliId: 'traex', lastFailedTurn: makeFailedTurn({ errorCode: 'traex_tool_image_upload_failed', status: 'failed' }) } });
  }
  it('continues from verified work under a new turn and keeps the conversation active', async () => {
    const session = ds();
    const result = await handleCardAction(data(), depsWith(session), LARK_APP_ID);
    expect(result?.toast?.type).toBe('success');
    expect(sendWorkerInputMock).toHaveBeenCalledWith(session, expect.objectContaining({ content: expect.stringContaining('[BOTMUX_CONTINUE]') }), expect.stringMatching(/^retry-/), { purgeToolImages: true });
    expect(session.session.status).toBe('active');
    expect(session.session.lastFailedTurn?.retryCount).toBe(1);
    expect(forkWorkerMock).not.toHaveBeenCalled();
  });
  it.each(['new input', 'stale card', 'unrelated failure', 'dead worker', 'wrong CLI', 'unauthorized'])('refuses %s without consuming the retry lease', async scenario => {
    const session = ds(); const input = data();
    if (scenario === 'new input') session.lastCliInputTurnId = 'om_new';
    if (scenario === 'stale card') input.action.value.turn_id = 'om_old';
    if (scenario === 'unrelated failure') session.session.lastFailedTurn!.errorCode = 'codex_connection_failed';
    if (scenario === 'dead worker') session.worker = undefined;
    if (scenario === 'wrong CLI') session.session.cliId = 'codex';
    if (scenario === 'unauthorized') vi.mocked(canOperate).mockReturnValue(false);
    await handleCardAction(input, depsWith(session), LARK_APP_ID);
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(session.session.lastFailedTurn?.retryCount).toBe(0);
    expect(session.session.status).toBe('active');
  });
});

describe('TRAE saved prompt recovery', () => {
  const checkpoint = { sessionId: '00000000-0000-7000-8000-000000000001', offset: 123, prefixHash: 'a'.repeat(64) };
  function trae(over: Partial<FailedTurnRecord> = {}) {
    return makeDs({ lastScreenStatus: 'idle', lastCliInputTurnId: TURN, sessionOverrides: { cliId: 'traex', lastFailedTurn: makeFailedTurn({
      userPrompt: 'Describe this image', cliInput: '<sender>original</sender><user_message>Describe this image</user_message>\n<attachments><image n="1" path="/fixture/photo.png" /></attachments>',
      status: 'failed', errorCode: 'traex_tool_image_upload_failed', retryable: false, directFailure: true,
      traexPromptCheckpoint: checkpoint, attachments: [{ type: 'image', path: '/fixture/photo.png', name: 'photo.png', resourceKey: 'img_original' }], ...over,
    }) } });
  }
  it.each(['retry_turn', 'retry_edited_prompt'])('forwards the frozen trusted caller for %s', async action => {
    const trustedCaller = { requestUserOpenId: 'ou_original', requestLarkAppId: LARK_APP_ID, senderType: 'user' as const };
    const ds = trae({ trustedCaller });
    const data = actionData(TURN, 'resend', action);
    if (action === 'retry_edited_prompt') data.action.form_value = { failed_prompt: 'edited prompt', failed_image: 'keep' };
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).toHaveBeenCalledOnce();
    const [, payload, , opts] = sendWorkerInputMock.mock.calls[0];
    expect(payload.trustedCaller).toEqual(trustedCaller);
    expect(opts).toMatchObject({ trustedCaller });
  });
  it('uses the edited input directly without replaying a hook sidecar', async () => {
    const trustedCaller = { requestUserOpenId: 'ou_original', requestLarkAppId: LARK_APP_ID, senderType: 'user' as const };
    const hookEnvelope = '<botmux_reminder>original delivery</botmux_reminder>';
    const ds = trae({ trustedCaller, hookEnvelope });
    const data = actionData(TURN, null, 'retry_edited_prompt');
    data.action.form_value = { failed_prompt: 'edited prompt', failed_image: 'keep' };
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    const [, payload, , opts] = sendWorkerInputMock.mock.calls[0];
    expect(payload.content).toContain('edited prompt');
    expect(payload.content).not.toContain(hookEnvelope);
    expect(payload.hookEnvelope).toBeUndefined();
    expect(payload.trustedCaller).toEqual(trustedCaller);
    expect(opts).toMatchObject({ trustedCaller, failedTurnEditedInput: true });
  });
  it('opens the editor on the same card without sending input or spending the retry cooldown', async () => {
    const { sendEphemeralCard } = await import('../src/im/lark/client.js'); vi.mocked(sendEphemeralCard).mockClear();
    const ds = trae();
    const result = await handleCardAction(actionData(TURN, null, 'edit_failed_prompt'), depsWith(ds), LARK_APP_ID);
    expect(result?.toast.type).toBe('success');
    expect(sendEphemeralCard).not.toHaveBeenCalled();
    const card = result.card.data;
    expect(JSON.stringify(card)).toContain('Describe this image');
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(ds.session.lastFailedTurn?.retryCount).toBe(0);
  });
  it('builds the editor card with the Feishu 1000-char input cap and a code-point-truncated default', async () => {
    // 999 ASCII + 边界 emoji + 100 ASCII = 1100 code points，UTF-16 长度 1101。
    const longPrompt = 'a'.repeat(999) + '😀' + 'b'.repeat(100);
    const ds = trae({ userPrompt: longPrompt });
    const result = await handleCardAction(actionData(TURN, null, 'edit_failed_prompt'), depsWith(ds), LARK_APP_ID);
    const card = result?.card?.data as any;
    const input = card.body.elements.find((e: any) => e.tag === 'form').elements
      .find((e: any) => e.name === 'failed_prompt');
    expect(input.max_length).toBeLessThanOrEqual(1000);
    expect(input.max_length).toBeGreaterThanOrEqual(1);
    expect(Array.from(input.default_value)).toHaveLength(1000);
    expect(input.default_value).toBe('a'.repeat(999) + '😀');
    expect(JSON.stringify(card)).toContain('1100');
  });
  it('keeps the persistence-layer edited-text cap above the card component cap', async () => {
    // 卡片组件最多填 1000，但回调校验的持久化上限仍是 8000：超长伪造/其它入口
    // 提交的 5000 字符文本不应被新的卡片上限误伤。
    const ds = trae();
    const data = actionData(TURN, null, 'retry_edited_prompt');
    data.action.form_value = { failed_prompt: 'x'.repeat(5000), failed_image: 'keep' };
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(result?.toast.type).toBe('success');
    expect(sendWorkerInputMock).toHaveBeenCalledOnce();
    const content = sendWorkerInputMock.mock.calls[0][1].content as string;
    expect(content).toContain('x'.repeat(5000));
  });
  it.each(['keep', 'remove'])('submits edited text once with image choice %s', async image => {
    const ds = trae(); const data = actionData(TURN, null, 'retry_edited_prompt');
    data.action.form_value = { failed_prompt: 'Describe the colors', failed_image: image };
    const result = await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(result?.toast.type).toBe('success');
    expect(sendWorkerInputMock).toHaveBeenCalledOnce();
    const [,, retryTurnId, opts] = sendWorkerInputMock.mock.calls[0];
    const input = sendWorkerInputMock.mock.calls[0][1];
    expect(input.content).toContain('Describe the colors');
    expect(input.content).toContain('<sender>original</sender>');
    expect(input.content.includes('/fixture/photo.png')).toBe(image === 'keep');
    expect(opts).toMatchObject({ failedTurnResendOf: TURN, failedTurnEditedInput: true });
    expect(rememberLastCliInputMock).toHaveBeenCalledWith(ds, 'Describe the colors', input, retryTurnId);
    expect(takePurgeClickRollback(ds, retryTurnId)?.receipt?.previousRetryCount).toBe(0);
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).toHaveBeenCalledOnce();
  });
  it('edits an input proven never to have reached the CLI without requiring transcript rollback', async () => {
    const ds = trae({ status: 'ambiguous', errorCode: 'write_input_threw', directFailure: undefined, retryable: undefined, traexPromptCheckpoint: undefined });
    const data = actionData(TURN, null, 'retry_edited_prompt'); data.action.form_value = { failed_prompt: 'new text', failed_image: 'remove' };
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).toHaveBeenCalledOnce(); expect(sendWorkerInputMock.mock.calls[0][1].content).toContain('new text');
  });
  it('rechecks missing proof rather than trusting a resend button', async () => {
    const ds = trae({ directFailure: undefined, traexPromptCheckpoint: undefined });
    await handleCardAction(actionData(TURN, 'resend'), depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).toHaveBeenCalledOnce();
    expect(sendWorkerInputMock.mock.calls[0][1].content).toContain('[BOTMUX_CONTINUE]');
    expect(sendWorkerInputMock.mock.calls[0][3]).not.toHaveProperty('failedTurnResendOf');
  });
  it.each(['new input', 'busy', 'no proof', 'bad image choice', 'blank', 'permission'])('refuses edit after %s', async why => {
    const ds = trae(why === 'no proof' ? { traexPromptCheckpoint: undefined } : {});
    if (why === 'new input') ds.lastCliInputTurnId = 'newer';
    if (why === 'busy') ds.lastScreenStatus = 'working';
    if (why === 'permission') vi.mocked(canOperate).mockReturnValue(false);
    const data = actionData(TURN, null, 'retry_edited_prompt');
    data.action.form_value = { failed_prompt: why === 'blank' ? ' ' : 'new prompt', failed_image: why === 'bad image choice' ? 'arbitrary' : 'keep' };
    await handleCardAction(data, depsWith(ds), LARK_APP_ID);
    expect(sendWorkerInputMock).not.toHaveBeenCalled();
    expect(ds.session.lastFailedTurn?.retryCount).toBe(0);
  });
});

// 🔊 语音总结 opens its turn through the same manual-turn admission as
// retry_last_task when the worker has exited.
describe('voice_summary cold admission', () => {
  const event = (cardId: string) => ({ operator: { open_id: OWNER },
    context: { open_message_id: cardId }, action: { value: {
      action: 'voice_summary', root_id: ROOT, session_id: SID, chat_id: 'oc_chat',
    } } });
  const coldDs = () => {
    const ds = makeDs({ worker: null, lastCliInputTurnId: TURN });
    ds.session.turnReplyContexts = { [TURN]: { target: { mode: 'thread', rootMessageId: ROOT } } };
    return ds;
  };

  it('starts the worker with the voice instruction under a turn of its own, destination saved first', async () => {
    const ds = coldDs();
    const saved: Session[] = [];
    updateSessionMock.mockImplementation(row => { saved.push(structuredClone(row)); });

    const res = await handleCardAction(event('om_voice_cold'), depsWith(ds), LARK_APP_ID);

    expect(res?.toast?.type).toBe('success');
    expect(forkWorkerMock).toHaveBeenCalledTimes(1);
    const [target, input, options] = forkWorkerMock.mock.calls[0];
    expect(target).toBe(ds);
    expect(input.content).toContain('botmux send --voice');
    expect(options).toEqual({ resume: true, turnId: expect.any(String) });
    expect(options.turnId).not.toBe(TURN);
    expect(saved[0]?.turnReplyContexts?.[options.turnId]?.target).toEqual({ mode: 'thread', rootMessageId: ROOT });
    expect(updateSessionMock.mock.invocationCallOrder[0]).toBeLessThan(forkWorkerMock.mock.invocationCallOrder[0]);
  });

  it.each([false, true])('keeps the button usable when the start is rejected (fork returns %s)', async handled => {
    const ds = coldDs();
    forkWorkerMock.mockImplementationOnce((_ds, _input, _resume, options) => {
      options?.onAdmission?.('rejected');
      return handled;
    });

    // A card of its own per case: the handler dedupes voice clicks by card id.
    const card = `om_voice_rejected_${handled}`;
    const rejected = await handleCardAction(event(card), depsWith(ds), LARK_APP_ID);

    expect(rejected?.toast?.type).toBe('warning');
    expect(Object.keys(ds.session.turnReplyContexts ?? {})).toEqual([TURN]);
    const again = await handleCardAction(event(card), depsWith(ds), LARK_APP_ID);
    expect(again?.toast?.type).toBe('success');
    expect(forkWorkerMock).toHaveBeenCalledTimes(2);
  });
});
