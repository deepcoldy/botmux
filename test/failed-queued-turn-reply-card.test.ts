import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';
import { config } from '../src/config.js';
import { getBot } from '../src/bot-registry.js';
import { updateMessage } from '../src/im/lark/client.js';
import {
  absorbedHostForTurn,
  absorbedMembersOfHost,
  clearTurnAbsorption,
  recordTurnAbsorption,
  resolveAbsorbedTurnCoverage,
  sameChatReplyDestination,
  sameMergedTurnGroup,
  samePrivateReplySender,
  shouldFoldAbsorbedTurnReplyCard,
} from '../src/core/turn-absorption.js';
import {
  cardTerminalForRequiredReply,
  replyCardKey,
  replyCardModeFor,
  retireReplyCardDisplay,
  settleTurnReplyCardTerminal,
  updateTurnReplyCard,
  __testOnlyDrainTurnReplyTools,
} from '../src/core/turn-reply-card.js';
import { TurnReplyCardStore, type TurnReplyCardRecord } from '../src/services/turn-reply-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { buildRecoveryFailedCard, type RecoveryFailedCardOpts } from '../src/im/lark/card-builder.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { BridgeTurnQueue, makeFingerprint } from '../src/services/bridge-turn-queue.js';
import {
  drainTranscript,
  joinAssistantText,
  normaliseForFingerprint,
  trailingAssistantText,
} from '../src/services/claude-transcript.js';
import {
  bridgeGateInputForTurn,
  bridgePostText,
  isBridgeNothingToSendFinal,
  isFinalBridgeSendMarker,
  shouldSuppressBridgeEmit,
} from '../src/services/bridge-fallback-gate.js';
import {
  attachOrdinaryTurnRecovery,
  beginOrdinaryTurnRecovery,
  disposeOrdinaryTurnRecovery,
  handleOrdinaryTurnRecoveryTerminal,
  ordinaryTurnRecoveryHandlesTerminal,
  OrdinaryTurnRecoveryCoordinator,
  type OrdinaryTurnRecoveryState,
} from '../src/services/ordinary-turn-recovery.js';
import {
  createOrdinaryRecoveryNotice,
  recoveryCauseI18nKey,
  recoveryOutcomeI18nKey,
} from '../src/services/ordinary-recovery-notice.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { noteFinalReplyText, noteTurnStarted, recordTurnOutcome } from '../src/core/turn-outcome.js';
import { noteNextStepCard, noteNextStepTurnStarted, type NextStepIo } from '../src/core/next-step-suggestion.js';
import { noteRecapCard, noteRecapTurnStarted, type RecapIo } from '../src/core/turn-recap-state.js';
import { t } from '../src/i18n/index.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { ClaudeStopFailureTranscriptEvidence, handleClaudeStopFailureReport } from '../src/services/claude-stop-failure.js';
import {
  HostedTurnProvenanceStore,
  rememberHostedTurnSource,
} from '../src/core/hosted-turn-provenance.js';
import { hostedTurnGolden, issueHostedTurnProofForTest } from './helpers/hosted-turn-proof.js';

vi.mock('../src/config.js', () => ({
  config: {
    session: { dataDir: '' },
    web: { externalHost: 'localhost' },
    dashboard: { externalHost: 'localhost', port: 7891 },
  },
}));
vi.mock('../src/bot-registry.js', () => ({ normalizeCostDisplay: () => 'off', resolveCostDisplay: () => 'off', DEFAULT_COST_DISPLAY: 'off',
  getBot: vi.fn(),
  registerBot: vi.fn(),
  normalizeUsageDisplay: () => 'off',
}));
vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })),
}));
vi.mock('../src/im/lark/card-handler.js', () => ({
  resolveCardOperatorUnionId: vi.fn(),
}));
vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(async () => {}),
  uploadFile: vi.fn(),
  replyMessage: vi.fn(),
  sendMessage: vi.fn(),
  MessageWithdrawnError: class extends Error {},
}));
vi.mock('../src/services/session-store.js', () => ({
  getSession: vi.fn((sessionId: string) => ({ sessionId, status: 'active' } as any)),
  updateSession: vi.fn(),
}));
vi.mock('../src/im/lark/cot-message.js', () => ({
  cotMessageCarriesTurn: vi.fn(() => false),
  cotThinkingEnabled: vi.fn(() => true),
  handleCotThinkingUpdate: vi.fn(),
  finalizeCotMessage: vi.fn(),
  hasCotMessageForTurn: vi.fn(() => false),
  prepareCotMessageBeforeReply: vi.fn(async () => false),
}));
vi.mock('../src/im/lark/oncall-group.js', () => ({
  attachOncallGroupButton: (card: string) => card,
  prepareNativeOncallCard: vi.fn(async () => undefined),
  recordOncallGroupDelivery: vi.fn(),
}));
vi.mock('../src/services/group-context-publication.js', () => ({
  observeAcknowledgedGroupPublication: vi.fn(async () => {}),
  patchPublishedGroupCard: vi.fn(async (_appId: string, _chatId: string, messageId: string, body: string) => {
    await (updateMessage as any)(_appId, messageId, body);
  }),
  readGroupContextAuthorOrigin: vi.fn(() => undefined),
}));
vi.mock('../src/core/ask-broker.js', () => ({
  getAskSnapshot: vi.fn(() => undefined),
  invalidateReplyCardAsks: vi.fn(),
}));
vi.mock('../src/core/session-controller.js', () => ({
  controllerForSession: vi.fn(() => undefined),
}));
vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));
vi.mock('../src/core/session-task-events.js', () => ({
  emitSessionTaskEvent: vi.fn(),
}));
vi.mock('../src/core/final-output-delivery-drain.js', () => ({
  waitForTurnFinalOutputDeliveryDrain: vi.fn(async () => {}),
}));

const settle = async (ticks = 12): Promise<void> => {
  for (let i = 0; i < ticks; i++) await new Promise(resolve => setTimeout(resolve, 10));
};

describe('Issue #3925: pure absorption, card rendering, store, and recovery rules for failed queued turns', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-3925-pure-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('folds unshown failed absorbed turns while refusing to fold one that already posted its own visible card', () => {
    const base = {
      turnId: 'om_m2',
      absorbedIntoTurnId: 'om_m1',
      absorbedCoverage: 'host_execution' as const,
      scope: 'thread' as const,
      privateReply: false,
      memberHasCrossChatOrigin: false,
      hasOwnFinal: false,
      requiresReplyUnanswered: false,
      sameDestination: true,
    };
    expect(shouldFoldAbsorbedTurnReplyCard({ ...base, status: 'failed', memberHasVisibleCard: false })).toBe(true);
    expect(shouldFoldAbsorbedTurnReplyCard({ ...base, status: 'ambiguous', memberHasVisibleCard: false })).toBe(true);
    expect(shouldFoldAbsorbedTurnReplyCard({ ...base, status: 'failed', memberHasVisibleCard: true })).toBe(false);
    expect(shouldFoldAbsorbedTurnReplyCard({ ...base, status: 'ambiguous', memberHasVisibleCard: true })).toBe(false);
    expect(shouldFoldAbsorbedTurnReplyCard({ ...base, status: 'cancelled', memberHasVisibleCard: true })).toBe(false);
    // Normal completed absorption (#3959) keeps folding even if a card was visible.
    expect(shouldFoldAbsorbedTurnReplyCard({ ...base, status: 'completed', memberHasVisibleCard: true })).toBe(true);
  });

  it('classifies failed host + failed absorbed member as host_execution even after an earlier explicit final, while preserving XPI and local-host guards', () => {
    const t0 = 1_700_000_000_000;
    // Earlier explicit final on host followed by mid-turn absorption and host failure.
    expect(resolveAbsorbedTurnCoverage({
      turnId: 'om_m2',
      turnMarkTimeMs: t0 + 10_000,
      hostTurnId: 'om_m1',
      hasOwnFinal: false,
      hostHasExplicitFinal: true,
      settledByHostFinal: false,
      ledgerKind: 'ledger',
      hostFinalSentAtMs: t0 + 5_000,
      hostAndMemberFailed: true,
    })).toBe('host_execution');

    // Durable proof that the earlier final already answered this member is
    // stronger than the host's later failure.
    expect(resolveAbsorbedTurnCoverage({
      turnId: 'om_m2',
      turnMarkTimeMs: t0 + 10_000,
      hostTurnId: 'om_m1',
      hasOwnFinal: false,
      hostHasExplicitFinal: true,
      settledByHostFinal: true,
      ledgerKind: 'ledger',
      hostFinalSentAtMs: t0 + 5_000,
      hostAndMemberFailed: true,
    })).toBe('settled');

    expect(resolveAbsorbedTurnCoverage({
      turnId: 'om_m2', hostTurnId: 'om_m1', hasOwnFinal: true, ownFinalDelivered: true,
      hostHasExplicitFinal: false, settledByHostFinal: false,
    })).toBe('settled');
    expect(resolveAbsorbedTurnCoverage({
      turnId: 'om_m2', hostTurnId: 'om_m1', hasOwnFinal: true,
      hostHasExplicitFinal: false, settledByHostFinal: false,
    })).toBeUndefined();
    expect(resolveAbsorbedTurnCoverage({
      turnId: 'om_m2', hostTurnId: 'om_m1', hasOwnFinal: true, ownFinalDelivered: true,
      hostHasExplicitFinal: false, settledByHostFinal: false, crossPrincipalMismatch: true,
    })).toBeUndefined();

    // Completed host still fails closed on TOCTOU (#3959).
    expect(resolveAbsorbedTurnCoverage({
      turnId: 'om_m2',
      turnMarkTimeMs: t0 + 10_000,
      hostTurnId: 'om_m1',
      hasOwnFinal: false,
      hostHasExplicitFinal: true,
      settledByHostFinal: false,
      ledgerKind: 'ledger',
      hostFinalSentAtMs: t0 + 5_000,
      hostAndMemberFailed: false,
    })).toBeUndefined();

    // XPI mismatch and local host still fail closed even when both failed.
    expect(resolveAbsorbedTurnCoverage({
      turnId: 'om_m2',
      hostTurnId: 'om_m1',
      hasOwnFinal: false,
      hostHasExplicitFinal: false,
      settledByHostFinal: false,
      crossPrincipalMismatch: true,
      hostAndMemberFailed: true,
    })).toBeUndefined();
    expect(resolveAbsorbedTurnCoverage({
      turnId: 'om_m2',
      hostTurnId: 'local-1',
      hostIsLocal: true,
      hasOwnFinal: false,
      hostHasExplicitFinal: false,
      settledByHostFinal: false,
      hostAndMemberFailed: true,
    })).toBeUndefined();
  });

  it('renders queued-unprocessed notice on failed/ambiguous unified reply cards (zh/en) and omits it on single-turn or completed cards', () => {
    const baseRecord = (over: Partial<TurnReplyCardRecord>): TurnReplyCardRecord => ({
      version: 1,
      larkAppId: 'app_1',
      sessionId: 'sid_1',
      turnId: 'om_m1',
      mode: 'unified',
      chatId: 'oc_1',
      rootId: 'om_m1',
      phase: 'failed',
      createdAtMs: 1_000,
      durationMs: 659_200,
      progress: [],
      tools: [],
      ...over,
    });
    const pres = { showProcess: true, showToolResults: false, canStop: false };

    const zhFour = JSON.parse(buildTurnReplyCard(baseRecord({ unprocessedQueuedCount: 4 }), { ...pres, locale: 'zh' }));
    const zhNotice = zhFour.body.elements.find((e: any) => e.element_id === 'botmux_turn_queued_failed_notice');
    expect(zhNotice?.content).toContain('4');
    expect(zhNotice?.content).toContain('未处理');

    const enOne = JSON.parse(buildTurnReplyCard(baseRecord({ unprocessedQueuedCount: 1 }), { ...pres, locale: 'en' }));
    const enOneNotice = enOne.body.elements.find((e: any) => e.element_id === 'botmux_turn_queued_failed_notice');
    expect(enOneNotice?.content).toContain('1 queued follow-up message was');

    const enFour = JSON.parse(buildTurnReplyCard(baseRecord({ unprocessedQueuedCount: 4 }), { ...pres, locale: 'en' }));
    const enFourNotice = enFour.body.elements.find((e: any) => e.element_id === 'botmux_turn_queued_failed_notice');
    expect(enFourNotice?.content).toContain('4 queued follow-up messages were');

    // Single-turn failure (no queued turns) has no queued-failed notice.
    const singleFailed = JSON.parse(buildTurnReplyCard(baseRecord({}), { ...pres, locale: 'zh' }));
    expect(singleFailed.body.elements.some((e: any) => e.element_id === 'botmux_turn_queued_failed_notice')).toBe(false);

    // Completed turn never renders queued-failed notice.
    const completed = JSON.parse(buildTurnReplyCard(baseRecord({ phase: 'completed', unprocessedQueuedCount: 4 }), { ...pres, locale: 'zh' }));
    expect(completed.body.elements.some((e: any) => e.element_id === 'botmux_turn_queued_failed_notice')).toBe(false);
  });

  it('TurnReplyCardStore silently retires unshown failed cards without POSTing, and settles already-visible cards to failed under lock', async () => {
    const store = new TurnReplyCardStore(dir);
    const send = vi.fn(async () => 'om_card_created');
    const patch = vi.fn(async () => {});
    const io = {
      render: (r: TurnReplyCardRecord) => buildTurnReplyCard(r, { showProcess: true, showToolResults: false, canStop: false, locale: 'zh' }),
      send,
      patch,
      beforeEffect: () => {},
      isWithdrawn: () => false,
    };

    // 1. Unshown queued turn retires silently with phase='failed' and ZERO network calls.
    const unshownKey = { larkAppId: 'app_1', sessionId: 'sid_1', turnId: 'om_m2' };
    await store.prepare(unshownKey, { mode: 'unified', chatId: 'oc_1', rootId: 'om_m1' });
    const res1 = await store.update(unshownKey, {
      kind: 'display_retired', silent: true, phase: 'failed', durationMs: 659_200, completedAtMs: 2_000,
    }, io);
    expect(res1.delivered).toBe(false);
    expect(res1.messageId).toBeUndefined();
    expect(res1.record).toMatchObject({ phase: 'failed', displayRetired: true, durationMs: 659_200, completedAtMs: 2_000 });
    expect(send).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();

    // Replay is idempotent and still posts nothing.
    const res1Replay = await store.update(unshownKey, {
      kind: 'display_retired', silent: true, phase: 'failed', durationMs: 659_200, completedAtMs: 2_000,
    }, io);
    expect(res1Replay.delivered).toBe(false);
    expect(send).not.toHaveBeenCalled();

    // 2. Concurrent race: turn ALREADY posted a card before silent failed display_retired acquires the lock.
    // Must PATCH that visible card to phase='failed' (NOT green completed, NOT blank displayRetired body).
    const visibleKey = { larkAppId: 'app_1', sessionId: 'sid_1', turnId: 'om_m3' };
    await store.prepare(visibleKey, { mode: 'unified', chatId: 'oc_1', rootId: 'om_m1' });
    await store.update(visibleKey, { kind: 'start' }, io);
    expect(send).toHaveBeenCalledTimes(1);
    patch.mockClear();

    const res2 = await store.update(visibleKey, {
      kind: 'display_retired', silent: true, phase: 'failed', durationMs: 12_300, completedAtMs: 3_000,
    }, io);
    expect(res2.delivered).toBe(true);
    expect(res2.messageId).toBe('om_card_created');
    expect(res2.record.phase).toBe('failed');
    expect(res2.record.displayRetired).toBeUndefined();
    expect(patch).toHaveBeenCalledTimes(1);
    const patchedBody = patch.mock.calls[0][1] as string;
    expect(patchedBody).toContain('执行失败');
    expect(patchedBody).not.toContain('已完成');
    expect(patchedBody).toContain(t('worker.turn_terminal_receipt.missing_final_no_output', undefined, 'zh'));
  });

  it('keeps phase-changing silent retirement replays at zero POST while allowing only ambiguity resolution', async () => {
    const store = new TurnReplyCardStore(dir);
    const send = vi.fn(async () => 'om_should_not_exist');
    const patch = vi.fn(async () => {});
    const io = {
      render: (r: TurnReplyCardRecord) => buildTurnReplyCard(r, { showProcess: true, showToolResults: false, canStop: false, locale: 'zh' }),
      send,
      patch,
      beforeEffect: () => {},
      isWithdrawn: () => false,
    };
    const cases = [
      { first: 'ambiguous', second: 'failed', expected: 'failed' },
      { first: 'ambiguous', second: 'completed', expected: 'completed' },
      { first: 'failed', second: 'ambiguous', expected: 'failed' },
      { first: 'failed', second: 'completed', expected: 'failed' },
    ] as const;
    for (const [index, testCase] of cases.entries()) {
      const key = { larkAppId: 'app_1', sessionId: 'sid_1', turnId: `om_phase_${index}` };
      await store.prepare(key, { mode: 'unified', chatId: 'oc_1', rootId: 'om_m1' });
      await store.update(key, { kind: 'display_retired', silent: true, phase: testCase.first }, io);
      await store.update(key, {
        kind: 'display_retired', silent: true, phase: testCase.second, durationMs: 100 + index, completedAtMs: 2_000 + index,
      }, io);
      expect(store.read(key)).toMatchObject({ phase: testCase.expected, displayRetired: true });
      expect(store.read(key)?.messageId).toBeUndefined();
    }
    expect(send).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it('buildRecoveryFailedCard renders affected queued count only when > 0', () => {
    const baseOpts: RecoveryFailedCardOpts = {
      rootId: 'om_m1',
      sessionId: 'sid_1',
      cliId: 'claude-code',
      cliName: 'Claude',
      logicalTurnId: 'om_m1',
      mentionOpenId: 'ou_asker',
      causeKey: recoveryCauseI18nKey('provider_server_error'),
      outcomeKey: recoveryOutcomeI18nKey({ errorCode: 'recovery_off', recoveryStatus: 'attention_required', continuations: 0 }),
      continuations: 0,
      continuationOff: {},
      errorCodes: ['provider_server_error', 'recovery_off'],
      task: 'M1 prompt',
      failedAt: new Date('2026-11-29T08:57:21.000Z'),
      retry: { kind: 'available' },
      locale: 'zh',
    };
    const withoutQueued = buildRecoveryFailedCard(baseOpts);
    expect(withoutQueued).not.toContain('后续排队的');

    const withQueuedZh = buildRecoveryFailedCard({ ...baseOpts, unprocessedQueuedCount: 4 });
    expect(withQueuedZh).toContain(t('card.recovery_failed.field_queued_unprocessed', { count: '4' }, 'zh'));

    const withQueuedEn = buildRecoveryFailedCard({ ...baseOpts, locale: 'en', unprocessedQueuedCount: 4 });
    expect(withQueuedEn).toContain(t('card.recovery_failed.field_queued_unprocessed', { count: '4' }, 'en'));
  });

  it('OrdinaryTurnRecovery prunes absorbed failed members silently without RECOVERY_QUEUED_UNRECOVERED, while preserving independent queued failure notices', () => {
    const warned: OrdinaryTurnRecoveryState[] = [];
    const session: { sessionId: string; ordinaryTurnRecovery?: OrdinaryTurnRecoveryState } = { sessionId: 'sid_rec_1' };
    attachOrdinaryTurnRecovery(session, {
      continuationsEnabled: () => false,
      ownsQueuedFailure: terminal => terminal.status === 'failed' || terminal.status === 'ambiguous',
      schedule: () => 0 as any,
      cancel: () => {},
      persist: () => {},
      mintContinuationTurnId: id => `bmx-recovery-${id}`,
      enqueue: () => true,
      warn: state => { warned.push(structuredClone(state)); },
      now: () => 1_700_000_000_000,
    });
    try {
      beginOrdinaryTurnRecovery(session, 'om_m1');
      beginOrdinaryTurnRecovery(session, 'om_m2');
      beginOrdinaryTurnRecovery(session, 'om_m3');
      beginOrdinaryTurnRecovery(session, 'om_m4');
      beginOrdinaryTurnRecovery(session, 'om_m5');
      beginOrdinaryTurnRecovery(session, 'om_m6_independent');
      expect(session.ordinaryTurnRecovery?.queuedLogicalTurnIds).toEqual([
        'om_m2', 'om_m3', 'om_m4', 'om_m5', 'om_m6_independent',
      ]);

      // Host M1 fails with 4 absorbed members -> 1 notice carrying unprocessedQueuedCount=4.
      handleOrdinaryTurnRecoveryTerminal(session, {
        turnId: 'om_m1', status: 'failed', errorCode: 'provider_server_error', retryable: true, unprocessedQueuedCount: 4,
      });
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatchObject({ logicalTurnId: 'om_m1', unprocessedQueuedCount: 4 });
      const notice = createOrdinaryRecoveryNotice(warned[0]!, { now: 1_700_000_000_000, retrySupported: true });
      expect(notice.unprocessedQueuedCount).toBe(4);

      // Absorbed M2..M5 arrive: handled by recovery, pruned silently, ZERO extra warnings!
      for (const id of ['om_m2', 'om_m3', 'om_m4', 'om_m5']) {
        const term = {
          turnId: id, status: 'failed' as const, errorCode: 'provider_server_error', retryable: true,
          absorbedIntoHostTurnId: 'om_m1',
        };
        expect(ordinaryTurnRecoveryHandlesTerminal(session, term)).toBe(true);
        handleOrdinaryTurnRecoveryTerminal(session, term);
      }
      expect(warned).toHaveLength(1);
      expect(session.ordinaryTurnRecovery?.queuedLogicalTurnIds).toEqual(['om_m6_independent']);

      // Independent non-absorbed M6 fails separately -> STILL raises its own RECOVERY_QUEUED_UNRECOVERED card!
      const independentTerm = {
        turnId: 'om_m6_independent', status: 'failed' as const, errorCode: 'provider_server_error', retryable: true,
      };
      expect(ordinaryTurnRecoveryHandlesTerminal(session, independentTerm)).toBe(true);
      handleOrdinaryTurnRecoveryTerminal(session, independentTerm);
      expect(warned).toHaveLength(2);
      expect(warned[1]).toMatchObject({ logicalTurnId: 'om_m6_independent', lastErrorCode: 'recovery_queued_unrecovered' });
      expect(session.ordinaryTurnRecovery?.queuedLogicalTurnIds).toBeUndefined();
    } finally {
      disposeOrdinaryTurnRecovery(session);
    }
  });

  it('OrdinaryTurnRecovery does not clobber running host M1 when an absorbed member terminal arrives out of order', () => {
    const warned: OrdinaryTurnRecoveryState[] = [];
    const session: { sessionId: string; ordinaryTurnRecovery?: OrdinaryTurnRecoveryState } = { sessionId: 'sid_rec_ooo' };
    attachOrdinaryTurnRecovery(session, {
      continuationsEnabled: () => false,
      ownsQueuedFailure: terminal => terminal.status === 'failed',
      schedule: () => 0 as any,
      cancel: () => {},
      persist: () => {},
      mintContinuationTurnId: id => `bmx-recovery-${id}`,
      enqueue: () => true,
      warn: state => { warned.push(structuredClone(state)); },
      now: () => 1_700_000_000_000,
    });
    try {
      beginOrdinaryTurnRecovery(session, 'om_m1');
      beginOrdinaryTurnRecovery(session, 'om_m2');
      // Absorbed M2 arrives BEFORE M1 finishes -> must prune M2 without adopting M2 as owner!
      handleOrdinaryTurnRecoveryTerminal(session, {
        turnId: 'om_m2', status: 'failed', errorCode: 'provider_server_error', retryable: true,
        absorbedIntoHostTurnId: 'om_m1',
      });
      expect(session.ordinaryTurnRecovery).toMatchObject({
        logicalTurnId: 'om_m1', currentTurnId: 'om_m1', status: 'running',
      });
      expect(session.ordinaryTurnRecovery?.queuedLogicalTurnIds).toBeUndefined();
      expect(warned).toHaveLength(0);

      // Now M1 fails -> M1 still owns the slot and raises the single failure notice.
      handleOrdinaryTurnRecoveryTerminal(session, {
        turnId: 'om_m1', status: 'failed', errorCode: 'provider_server_error', retryable: true, unprocessedQueuedCount: 1,
      });
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatchObject({ logicalTurnId: 'om_m1', unprocessedQueuedCount: 1 });
    } finally {
      disposeOrdinaryTurnRecovery(session);
    }
  });
  it('preserves the running host when an independently visible absorbed member fails first', () => {
    const warned: OrdinaryTurnRecoveryState[] = [];
    const session: { sessionId: string; ordinaryTurnRecovery?: OrdinaryTurnRecoveryState } = { sessionId: 'sid_rec_visible_first' };
    attachOrdinaryTurnRecovery(session, {
      continuationsEnabled: () => false,
      ownsQueuedFailure: terminal => terminal.status === 'failed',
      schedule: () => 0 as any,
      cancel: () => {},
      persist: () => {},
      mintContinuationTurnId: id => `bmx-recovery-${id}`,
      enqueue: () => true,
      warn: state => { warned.push(structuredClone(state)); },
    });
    try {
      beginOrdinaryTurnRecovery(session, 'om_m1', { input: { cliInput: 'M1' } });
      beginOrdinaryTurnRecovery(session, 'om_m2', { input: { cliInput: 'M2' } });
      const terminal = {
        turnId: 'om_m2', status: 'failed' as const, errorCode: 'provider_server_error', retryable: true,
        absorbedIntoHostTurnId: 'om_m1', absorbedRecoveryIndependent: true,
      };
      expect(ordinaryTurnRecoveryHandlesTerminal(session, terminal)).toBe(true);
      handleOrdinaryTurnRecoveryTerminal(session, terminal);
      expect(session.ordinaryTurnRecovery).toMatchObject({
        logicalTurnId: 'om_m1', currentTurnId: 'om_m1', status: 'running',
      });
      expect(session.ordinaryTurnRecovery?.queuedLogicalTurnIds).toBeUndefined();
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatchObject({
        logicalTurnId: 'om_m2', lastErrorCode: 'recovery_queued_unrecovered',
        retryInputs: { om_m2: { cliInput: 'M2' } },
      });

      handleOrdinaryTurnRecoveryTerminal(session, {
        turnId: 'om_m1', status: 'failed', errorCode: 'provider_server_error', retryable: true,
      });
      expect(warned).toHaveLength(2);
      expect(warned[1]).toMatchObject({ logicalTurnId: 'om_m1', retryInputs: { om_m1: { cliInput: 'M1' } } });
    } finally {
      disposeOrdinaryTurnRecovery(session);
    }
  });

  it('keeps late folded terminals closed after continuation completion and restore without blocking independent successors', () => {
    let now = 1_000;
    let id = 0;
    let persisted: OrdinaryTurnRecoveryState | undefined;
    const scheduled: Array<{ at: number; run: () => void }> = [];
    const enqueued: Array<{ logicalTurnId: string; turnId: string }> = [];
    const warned: OrdinaryTurnRecoveryState[] = [];
    const makeCoordinator = () => new OrdinaryTurnRecoveryCoordinator<() => void>({
      schedule: (delayMs, run) => { scheduled.push({ at: now + delayMs, run }); return run; },
      cancel: () => {},
      persist: state => { persisted = structuredClone(state); },
      enqueue: dispatch => { enqueued.push({ logicalTurnId: dispatch.logicalTurnId, turnId: dispatch.turnId }); return true; },
      warn: state => { warned.push(structuredClone(state)); },
      now: () => now,
      randomId: () => `r${++id}`,
      backoffMs: [1_000, 1_000],
    });
    const coordinator = makeCoordinator();
    coordinator.begin('om_m1');
    coordinator.begin('om_m2');
    coordinator.begin('om_m3');
    coordinator.onTerminal(persisted!, {
      turnId: 'om_m1', status: 'failed', errorCode: 'provider_server_error', retryable: true,
      unprocessedQueuedCount: 1, foldedAbsorbedTurnIds: ['om_m2'],
    });
    expect(persisted).toMatchObject({
      status: 'backoff', foldedAbsorbedTurnHosts: { om_m2: 'om_m1' },
      queuedLogicalTurnIds: ['om_m2', 'om_m3'],
    });

    now = scheduled[0]!.at;
    scheduled[0]!.run();
    expect(enqueued).toEqual([{ logicalTurnId: 'om_m1', turnId: 'bmx-recovery-r1' }]);
    expect(persisted).toMatchObject({ currentTurnId: 'bmx-recovery-r1', status: 'running' });

    // A restart after the continuation was delivered must retain the folded
    // provenance just like the live coordinator.
    const restored = makeCoordinator();
    restored.restore(persisted!);
    restored.onTerminal(persisted!, { turnId: 'bmx-recovery-r1', status: 'completed' });
    expect(persisted).toMatchObject({ logicalTurnId: 'om_m2', currentTurnId: 'om_m2', status: 'running' });

    restored.onTerminal(persisted!, {
      turnId: 'om_m2', status: 'failed', errorCode: 'provider_server_error', retryable: true,
      absorbedIntoHostTurnId: 'om_m1',
    });
    expect(enqueued).toHaveLength(1);
    expect(scheduled).toHaveLength(1);
    expect(warned).toHaveLength(0);
    expect(persisted).toMatchObject({ logicalTurnId: 'om_m3', currentTurnId: 'om_m3', status: 'running' });
    expect(persisted?.foldedAbsorbedTurnHosts).toBeUndefined();

    // The independent successor was not swallowed by the folded member's close.
    restored.onTerminal(persisted!, {
      turnId: 'om_m3', status: 'failed', errorCode: 'provider_server_error', retryable: true,
    });
    expect(scheduled).toHaveLength(2);
    now = scheduled[1]!.at;
    scheduled[1]!.run();
    expect(enqueued[1]).toMatchObject({ logicalTurnId: 'om_m3', turnId: 'bmx-recovery-r2' });
  });
});

describe('Issue #3925: worker emitReadyTurns & handleClaudeStopFailure propagation for failed absorbed turns', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-3925-worker-'));
    vi.stubEnv('SESSION_DATA_DIR', dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('emitReadyTurns tags host M1 with absorbedTurnIds and absorbed M2..M5 with host_execution on API server_error failure', () => {
    const t0 = Date.UTC(2026, 10, 28, 8, 46, 11);
    const jsonlPath = join(dir, 'claude-3925.jsonl');
    const events: Record<string, unknown>[] = [
      { type: 'user', uuid: 'u_m1', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: '第一个任务 M1' } },
      { type: 'attachment', uuid: 'q_m2', parentUuid: 'u_m1', timestamp: new Date(t0 + 2_000).toISOString(), renderedRole: 'system', attachment: { type: 'queued_command', prompt: '追发消息 M2' } },
      { type: 'attachment', uuid: 'q_m3', parentUuid: 'q_m2', timestamp: new Date(t0 + 4_000).toISOString(), renderedRole: 'system', attachment: { type: 'queued_command', prompt: '追发消息 M3' } },
      { type: 'attachment', uuid: 'q_m4', parentUuid: 'q_m3', timestamp: new Date(t0 + 11_000).toISOString(), renderedRole: 'system', attachment: { type: 'queued_command', prompt: '追发消息 M4' } },
      { type: 'attachment', uuid: 'q_m5', parentUuid: 'q_m4', timestamp: new Date(t0 + 478_000).toISOString(), renderedRole: 'system', attachment: { type: 'queued_command', prompt: '追发消息 M5' } },
      {
        type: 'assistant', uuid: 'a_err', parentUuid: 'q_m5',
        timestamp: new Date(t0 + 670_000).toISOString(),
        isApiErrorMessage: true, error: 'server_error',
        message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 500 server_error' }] },
      },
      { type: 'system', subtype: 'turn_duration', uuid: 'd_m1', parentUuid: 'a_err', timestamp: new Date(t0 + 670_010).toISOString(), durationMs: 670_000 },
    ];
    writeFileSync(jsonlPath, events.map(e => JSON.stringify(e)).join('\n') + '\n');

    const queue = new BridgeTurnQueue();
    queue.mark('om_m1', makeFingerprint('第一个任务 M1'), t0, normaliseForFingerprint('第一个任务 M1'));
    queue.mark('om_m2', makeFingerprint('追发消息 M2'), t0 + 2_000, normaliseForFingerprint('追发消息 M2'));
    queue.mark('om_m3', makeFingerprint('追发消息 M3'), t0 + 4_000, normaliseForFingerprint('追发消息 M3'));
    queue.mark('om_m4', makeFingerprint('追发消息 M4'), t0 + 11_000, normaliseForFingerprint('追发消息 M4'));
    queue.mark('om_m5', makeFingerprint('追发消息 M5'), t0 + 478_000, normaliseForFingerprint('追发消息 M5'));
    queue.ingest(drainTranscript(jsonlPath, 0).events, jsonlPath);

    const emittedTerminals: Array<Record<string, unknown>> = [];
    const scope: Record<string, unknown> = {
      sessionId: 'sid_3925',
      lastInitConfig: { larkAppId: 'app_3925', chatId: 'oc_3925', rootMessageId: 'om_m1', adoptMode: false },
      bridgeQueue: queue,
      bridgeJsonlPath: jsonlPath,
      readSendMarkers: () => [],
      replyDeliveryMode: () => 'send',
      zeroPromptTerminalSync: () => false,
      foldBackgroundUpdatesEnabled: () => false,
      foldReplyEnabled: () => false,
      isSuppressedNonTerminalMonitorWake: () => false,
      isClaudeMemoryToolUse: () => false,
      hasTrailingBridgeSentinelLine: () => false,
      rememberTurnLinkRefMode: () => {},
      clearSubmittedClaudeTurnIf: () => {},
      journalBridgeTurnClear: () => {},
      universalOutputHandoff: false,
      finalHandoffAdmissionEnabled: false,
      workerFinalOutputHandoff: undefined,
      handoffTurnIds: new Set<string>(),
      bridgeFingerprintScanLastMs: new Map<string, number>(),
      noteHostFinalCarried: () => {},
      drainTranscript,
      joinAssistantText,
      trailingAssistantText,
      bridgeGateInputForTurn,
      bridgePostText,
      isBridgeNothingToSendFinal,
      isFinalBridgeSendMarker,
      shouldSuppressBridgeEmit,
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      notifyExplicitRepliesObserved: () => {},
      send: () => {},
      log: () => {},
      usageLimitTracker: { noteTurnCompleted: () => {} },
      activeTurnAuthority: new ActiveTurnAuthority(),
      crossPrincipalIsolationOn: () => false,
      queuedTypeAheadTurns: [],
      settledAbsorbedTurnsByKey: new Map(),
      settledAbsorbedKey: (turnId: string, attempt?: number) => `${turnId}\0${attempt ?? ''}`,
      absorbedMarkerWrittenAtMsByKey: new Map(),
      emitTurnTerminal: (
        turnId: string, status: string, errorCode?: string, dispatchAttempt?: number,
        _outputDisposition?: string, retryable?: boolean, _completedAtMs?: number, _errorDetail?: string,
        _continuationFailure?: unknown, _providerTiming?: unknown, _composerRefusal?: unknown,
        mergedTurnMeta?: Record<string, unknown>,
      ) => {
        emittedTerminals.push({ turnId, status, errorCode, retryable, ...(mergedTurnMeta ?? {}) });
      },
    };
    const emitReadyTurns = loadWorkerFunction('emitReadyTurns', scope);
    emitReadyTurns({ explicitTerminalOnly: true });

    expect(emittedTerminals).toHaveLength(5);
    expect(emittedTerminals[0]).toMatchObject({
      turnId: 'om_m1',
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
      absorbedTurnIds: ['om_m2', 'om_m3', 'om_m4', 'om_m5'],
    });
    for (const [idx, memberId] of ['om_m2', 'om_m3', 'om_m4', 'om_m5'].entries()) {
      expect(emittedTerminals[idx + 1]).toMatchObject({
        turnId: memberId,
        status: 'failed',
        errorCode: 'provider_server_error',
        absorbedIntoTurnId: 'om_m1',
        absorbedCoverage: 'host_execution',
      });
    }
  });

  it('handleClaudeStopFailure fallback propagates absorbedTurnIds to host and host_execution failed terminals to absorbed members (and respects XPI)', () => {
    const t0 = Date.UTC(2026, 10, 28, 8, 46, 11);
    const queue = new BridgeTurnQueue();
    queue.mark('om_m1', makeFingerprint('M1'), t0, normaliseForFingerprint('M1'));
    queue.mark('om_m2', makeFingerprint('M2'), t0 + 1_000, normaliseForFingerprint('M2'));
    queue.mark('om_m3', makeFingerprint('M3'), t0 + 2_000, normaliseForFingerprint('M3'));
    queue.ingest([
      { type: 'user', uuid: 'u_m1', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'M1' } },
      { type: 'attachment', uuid: 'q_m2', parentUuid: 'u_m1', timestamp: new Date(t0 + 1_000).toISOString(), renderedRole: 'system', attachment: { type: 'queued_command', prompt: 'M2' } },
      { type: 'attachment', uuid: 'q_m3', parentUuid: 'q_m2', timestamp: new Date(t0 + 2_000).toISOString(), renderedRole: 'system', attachment: { type: 'queued_command', prompt: 'M3' } },
    ], '/tmp/old-transcript.jsonl');

    const alice = { requestUserOpenId: 'ou_alice', requestLarkAppId: 'app_3925', senderType: 'user' as const };
    const bob = { requestUserOpenId: 'ou_bob', requestLarkAppId: 'app_3925', senderType: 'user' as const };
    const authority = new ActiveTurnAuthority();
    authority.reserve({ turnId: 'om_m1', caller: alice });

    const scheduled: Array<() => void> = [];
    const emitted: Array<Record<string, unknown>> = [];
    const statuses = new Map<string, string>();
    const scope: Record<string, unknown> = {
      sessionId: 'sid_3925_sf',
      cliAdapter: { claudeDataDir: '/tmp/claude' },
      cliName: () => 'Claude',
      lastInitConfig: { adoptMode: false, cliSessionId: 'cli-sid-1' },
      lastSpawnEffectiveCliSessionId: 'cli-sid-1',
      bridgeKnownSessionIds: new Set(['cli-sid-1']),
      bridgeCliPid: 4242,
      bridgeJsonlPath: '/tmp/old-transcript.jsonl',
      bridgeIngest: () => {},
      bridgeQueue: queue,
      currentBotmuxTurnId: 'om_m1',
      currentBotmuxDispatchAttempt: undefined,
      isPromptReady: true,
      retiredTurnIds: new Set<string>(),
      queuedTypeAheadTurns: [
        { turnId: 'om_m2', inputConsumed: true, absorbedIntoTurnId: 'om_m1', trustedCaller: alice },
        { turnId: 'om_m3', inputConsumed: true, absorbedIntoTurnId: 'om_m1', trustedCaller: bob },
      ],
      activeTurnAuthority: authority,
      crossPrincipalIsolationOn: () => true,
      lastTurnFailureSurfacedAtMs: undefined,
      claudeStopFailureEvidence: new ClaudeStopFailureTranscriptEvidence(),
      claudeStopFailureNoticedTurns: new Set<string>(),
      CLAUDE_STOP_FAILURE_NOTICED_TURNS_MAX: 64,
      emittedTurnTerminals: { statusOf: (_sid: string, tid: string) => statuses.get(tid) },
      handleClaudeStopFailureReport,
      setTimeout: (fn: () => void) => { scheduled.push(fn); return { unref() {} }; },
      send: () => {},
      log: () => {},
      t: (k: string) => k,
      emitTurnTerminal: (
        turnId: string, status: string, errorCode?: string, _dispatchAttempt?: number,
        _outputDisposition?: string, retryable?: boolean, _completedAtMs?: number, _errorDetail?: string,
        _continuationFailure?: unknown, _providerTiming?: unknown, _composerRefusal?: unknown,
        mergedTurnMeta?: Record<string, unknown>,
      ) => {
        statuses.set(turnId, status);
        emitted.push({ turnId, status, errorCode, retryable, ...(mergedTurnMeta ?? {}) });
      },
    };
    const handleClaudeStopFailure = loadWorkerFunction('handleClaudeStopFailure', scope);
    // Different transcript path (bridge lost session) so fallback emits immediately after grace.
    handleClaudeStopFailure({
      type: 'claude_stop_failure',
      turnId: 'om_m1',
      report: {
        error: 'server_error',
        claudePid: 4242,
        cliSessionId: 'cli-sid-1',
        transcriptPath: '/tmp/rotated-transcript.jsonl',
      },
    });
    expect(scheduled).toHaveLength(1);
    scheduled[0]!();

    // Only same-principal om_m2 folds under XPI; foreign-principal om_m3 stays excluded.
    expect(emitted).toHaveLength(2);
    expect(emitted[0]).toMatchObject({
      turnId: 'om_m1',
      status: 'failed',
      errorCode: 'provider_server_error',
      absorbedTurnIds: ['om_m2'],
    });
    expect(emitted[1]).toMatchObject({
      turnId: 'om_m2',
      status: 'failed',
      errorCode: 'provider_server_error',
      absorbedIntoTurnId: 'om_m1',
      absorbedCoverage: 'host_execution',
    });

    // Bridge queue host was stamped failed so a subsequent idle drain does not treat om_m2/om_m3 as completed.
    const drained = queue.drainEmittable({ terminalBoundary: true });
    expect(drained.every(turn => turn.terminalOutcome?.status === 'failed')).toBe(true);
  });
  it('keeps durable host-final settlement above a later host failure during emitReadyTurns', async () => {
    const t0 = Date.UTC(2026, 10, 28, 8, 46, 11);
    const jsonlPath = join(dir, 'claude-3925-settled.jsonl');
    const events: Record<string, unknown>[] = [
      { type: 'user', uuid: 'u_m1', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'M1' } },
      { type: 'attachment', uuid: 'q_m2', parentUuid: 'u_m1', timestamp: new Date(t0 + 2_000).toISOString(), renderedRole: 'system', attachment: { type: 'queued_command', prompt: 'M2' } },
      { type: 'attachment', uuid: 'q_m3', parentUuid: 'q_m2', timestamp: new Date(t0 + 3_000).toISOString(), renderedRole: 'system', attachment: { type: 'queued_command', prompt: 'M3' } },
      { type: 'attachment', uuid: 'q_m4', parentUuid: 'q_m3', timestamp: new Date(t0 + 4_000).toISOString(), renderedRole: 'system', attachment: { type: 'queued_command', prompt: 'M4' } },
      { type: 'assistant', uuid: 'a_err', parentUuid: 'q_m4', timestamp: new Date(t0 + 10_000).toISOString(), isApiErrorMessage: true, error: 'server_error', message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 500 server_error' }] } },
      { type: 'system', subtype: 'turn_duration', uuid: 'd_m1', parentUuid: 'a_err', timestamp: new Date(t0 + 10_010).toISOString(), durationMs: 10_000 },
    ];
    writeFileSync(jsonlPath, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    const queue = new BridgeTurnQueue();
    queue.mark('om_m1', makeFingerprint('M1'), t0, normaliseForFingerprint('M1'));
    queue.mark('om_m2', makeFingerprint('M2'), t0 + 2_000, normaliseForFingerprint('M2'));
    queue.mark('om_m3', makeFingerprint('M3'), t0 + 3_000, normaliseForFingerprint('M3'));
    queue.mark('om_m4', makeFingerprint('M4'), t0 + 4_000, normaliseForFingerprint('M4'));
    queue.ingest(drainTranscript(jsonlPath, 0).events, jsonlPath);
    await new TurnSendLedger(dir).execute(
      { larkAppId: 'app_3925', sessionId: 'sid_3925', turnId: 'om_m1' },
      'final', 'host final', async () => 'om_final_m1',
      { sentAtMs: t0 + 5_000, resolveSettledAbsorbedTurnIds: () => ['om_m2'] },
    );
    await new TurnSendLedger(dir).execute(
      { larkAppId: 'app_3925', sessionId: 'sid_3925', turnId: 'om_m4' },
      'final', 'member final', async () => 'om_final_m4',
    );

    const emitted: Array<Record<string, unknown>> = [];
    const scope: Record<string, unknown> = {
      sessionId: 'sid_3925',
      lastInitConfig: { larkAppId: 'app_3925', chatId: 'oc_3925', rootMessageId: 'om_m1', adoptMode: false },
      bridgeQueue: queue, bridgeJsonlPath: jsonlPath,
      readSendMarkers: () => [], replyDeliveryMode: () => 'send', zeroPromptTerminalSync: () => false,
      foldBackgroundUpdatesEnabled: () => false, foldReplyEnabled: () => false,
      isSuppressedNonTerminalMonitorWake: () => false, isClaudeMemoryToolUse: () => false,
      hasTrailingBridgeSentinelLine: () => false, rememberTurnLinkRefMode: () => {},
      clearSubmittedClaudeTurnIf: () => {}, journalBridgeTurnClear: () => {},
      universalOutputHandoff: false, finalHandoffAdmissionEnabled: false, workerFinalOutputHandoff: undefined,
      handoffTurnIds: new Set<string>(), bridgeFingerprintScanLastMs: new Map(), noteHostFinalCarried: () => {},
      drainTranscript, joinAssistantText, trailingAssistantText, bridgeGateInputForTurn, bridgePostText,
      isBridgeNothingToSendFinal, isFinalBridgeSendMarker, shouldSuppressBridgeEmit,
      attributableExplicitReplyMarkersForTurnWindow: () => [], notifyExplicitRepliesObserved: () => {},
      send: () => {}, log: () => {}, usageLimitTracker: { noteTurnCompleted: () => {} },
      activeTurnAuthority: new ActiveTurnAuthority(), crossPrincipalIsolationOn: () => false,
      queuedTypeAheadTurns: [], settledAbsorbedTurnsByKey: new Map(),
      settledAbsorbedKey: (turnId: string, attempt?: number) => `${turnId}\0${attempt ?? ''}`,
      absorbedMarkerWrittenAtMsByKey: new Map(),
      emitTurnTerminal: (
        turnId: string, status: string, errorCode?: string, _dispatchAttempt?: number,
        outputDisposition?: string, retryable?: boolean, _completedAtMs?: number, _errorDetail?: string,
        _continuationFailure?: unknown, _providerTiming?: unknown, _composerRefusal?: unknown,
        mergedTurnMeta?: Record<string, unknown>,
      ) => {
        emitted.push({ turnId, status, errorCode, outputDisposition, retryable, ...(mergedTurnMeta ?? {}) });
      },
    };
    loadWorkerFunction('emitReadyTurns', scope)({ explicitTerminalOnly: true });

    expect(emitted).toHaveLength(4);
    expect(emitted[0]).toMatchObject({ turnId: 'om_m1', status: 'failed', absorbedTurnIds: ['om_m3'] });
    expect(emitted.find(e => e.turnId === 'om_m2')).toMatchObject({
      status: 'completed', outputDisposition: 'explicit_final_delivered', absorbedCoverage: 'settled',
    });
    expect(emitted.find(e => e.turnId === 'om_m2')?.errorCode).toBeUndefined();
    expect(emitted.find(e => e.turnId === 'om_m3')).toMatchObject({
      status: 'failed', errorCode: 'provider_server_error', absorbedCoverage: 'host_execution',
    });
    expect(emitted.find(e => e.turnId === 'om_m4')).toMatchObject({
      status: 'completed', outputDisposition: 'explicit_final_delivered', absorbedCoverage: 'settled',
      supersededFinalDelivered: true,
    });
    expect(emitted.find(e => e.turnId === 'om_m4')?.errorCode).toBeUndefined();
  });

  it('StopFailure respects pending handoff, host-settled and own-final evidence before failing absorbed members', async () => {
    const t0 = Date.UTC(2026, 10, 28, 8, 46, 11);
    const queue = new BridgeTurnQueue();
    const prompts = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'];
    for (const [index, prompt] of prompts.entries()) {
      queue.mark(`om_m${index + 1}`, makeFingerprint(prompt), t0 + index * 1_000, normaliseForFingerprint(prompt));
    }
    queue.ingest([
      { type: 'user', uuid: 'u_m1', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'M1' } },
      ...prompts.slice(1).map((prompt, index) => ({
        type: 'attachment', uuid: `q_m${index + 2}`, parentUuid: index === 0 ? 'u_m1' : `q_m${index + 1}`,
        timestamp: new Date(t0 + (index + 1) * 1_000).toISOString(), renderedRole: 'system',
        attachment: { type: 'queued_command', prompt },
      })),
    ], '/tmp/old-transcript.jsonl');
    const absorbedReply = queue.peek()[0]?.absorbedTurns?.find(turn => turn.turnId === 'om_m6');
    if (!absorbedReply) throw new Error('missing M6 absorption fixture');
    absorbedReply.absorbedReplySent = true;
    await new TurnSendLedger(dir).execute(
      { larkAppId: 'app_3925', sessionId: 'sid_3925', turnId: 'om_m1' },
      'final', 'host final', async () => 'om_final_m1',
      { sentAtMs: t0 + 8_000, resolveSettledAbsorbedTurnIds: () => ['om_m3'] },
    );
    await new TurnSendLedger(dir).execute(
      { larkAppId: 'app_3925', sessionId: 'sid_3925', turnId: 'om_m5' },
      'final', 'member final', async () => 'om_final_m5',
    );

    const authority = new ActiveTurnAuthority();
    authority.reserve({ turnId: 'om_m1' });
    const scheduled: Array<() => void> = [];
    const emitted: Array<Record<string, unknown>> = [];
    const statuses = new Map<string, string>();
    const scope: Record<string, unknown> = {
      sessionId: 'sid_3925', cliAdapter: { claudeDataDir: '/tmp/claude' }, cliName: () => 'Claude',
      lastInitConfig: { adoptMode: false, cliSessionId: 'cli-sid-1', larkAppId: 'app_3925' },
      lastSpawnEffectiveCliSessionId: 'cli-sid-1', bridgeKnownSessionIds: new Set(['cli-sid-1']),
      bridgeCliPid: 4242, bridgeJsonlPath: '/tmp/old-transcript.jsonl', bridgeIngest: () => {}, bridgeQueue: queue,
      currentBotmuxTurnId: 'om_m1', currentBotmuxDispatchAttempt: undefined, isPromptReady: true,
      retiredTurnIds: new Set(),
      queuedTypeAheadTurns: prompts.slice(1).map((_, index) => ({
        turnId: `om_m${index + 2}`, inputConsumed: true, absorbedIntoTurnId: 'om_m1',
      })),
      activeTurnAuthority: authority, crossPrincipalIsolationOn: () => false,
      workerFinalOutputHandoff: { hasTurn: (turnId: string) => turnId === 'om_m2' },
      lastTurnFailureSurfacedAtMs: undefined,
      claudeStopFailureEvidence: new ClaudeStopFailureTranscriptEvidence(),
      claudeStopFailureNoticedTurns: new Set(), CLAUDE_STOP_FAILURE_NOTICED_TURNS_MAX: 64,
      emittedTurnTerminals: { statusOf: (_sid: string, tid: string) => statuses.get(tid) },
      handleClaudeStopFailureReport,
      setTimeout: (fn: () => void) => { scheduled.push(fn); return { unref() {} }; },
      send: () => {}, log: () => {}, t: (key: string) => key,
      emitTurnTerminal: (
        turnId: string, status: string, errorCode?: string, _dispatchAttempt?: number,
        outputDisposition?: string, retryable?: boolean, _completedAtMs?: number, _errorDetail?: string,
        _continuationFailure?: unknown, _providerTiming?: unknown, _composerRefusal?: unknown,
        mergedTurnMeta?: Record<string, unknown>,
      ) => {
        statuses.set(turnId, status);
        emitted.push({ turnId, status, errorCode, outputDisposition, retryable, ...(mergedTurnMeta ?? {}) });
      },
    };
    loadWorkerFunction('handleClaudeStopFailure', scope)({
      type: 'claude_stop_failure', turnId: 'om_m1',
      report: { error: 'server_error', claudePid: 4242, cliSessionId: 'cli-sid-1', transcriptPath: '/tmp/rotated-transcript.jsonl' },
    });
    expect(scheduled).toHaveLength(1);
    scheduled[0]!();

    expect(emitted.find(e => e.turnId === 'om_m2')).toBeUndefined();
    expect(emitted[0]).toMatchObject({ turnId: 'om_m1', status: 'failed', absorbedTurnIds: ['om_m4'] });
    expect(emitted.find(e => e.turnId === 'om_m3')).toMatchObject({
      status: 'completed', outputDisposition: 'explicit_final_delivered', absorbedCoverage: 'settled',
    });
    expect(emitted.find(e => e.turnId === 'om_m4')).toMatchObject({
      status: 'failed', errorCode: 'provider_server_error', absorbedCoverage: 'host_execution',
    });
    expect(emitted.find(e => e.turnId === 'om_m5')).toMatchObject({
      status: 'completed', outputDisposition: 'explicit_final_delivered',
      absorbedCoverage: 'settled', absorbedIntoTurnId: 'om_m1', supersededFinalDelivered: true,
    });
    expect(emitted.find(e => e.turnId === 'om_m6')).toBeUndefined();

    const drained = queue.drainEmittable({ terminalBoundary: true });
    expect(drained.find(turn => turn.turnId === 'om_m3')?.terminalOutcome?.status).toBe('completed');
    expect(drained.find(turn => turn.turnId === 'om_m4')?.terminalOutcome?.status).toBe('failed');
    expect(drained.find(turn => turn.turnId === 'om_m5')?.terminalOutcome?.status).toBe('completed');
    expect(drained.find(turn => turn.turnId === 'om_m6')?.terminalOutcome?.status).toBe('completed');
  });
});

describe('Issue #3925: daemon unified reply-card & recovery end-to-end settlement', () => {
  let dir: string;
  let patchedByMessageId: Array<{ messageId: string; body: string }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-3925-daemon-'));
    (config.session as any).dataDir = dir;
    patchedByMessageId = [];
    vi.mocked(getBot).mockReturnValue({
      config: {
        cliId: 'claude-code',
        replyCardMode: 'unified',
        cotEnabled: true,
        replyCardShowTools: true,
        thinkingCardToolResult: false,
        replyCardNativeCot: false,
        apiOnly: false,
      },
    } as any);
    vi.mocked(updateMessage).mockImplementation(async (_appId: string, messageId: string, body: string) => {
      patchedByMessageId.push({ messageId, body });
    });
  });

  afterEach(async () => {
    await __testOnlyDrainTurnReplyTools();
    vi.clearAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function makeSession(overrides: Partial<DaemonSession> = {}): DaemonSession {
    return {
      larkAppId: 'app_3925',
      chatId: 'oc_3925',
      chatType: 'p2p',
      scope: 'thread',
      rootMessageId: 'om_m1',
      currentTurnId: 'om_m1',
      worker: {} as any,
      workerGeneration: 1,
      session: {
        sessionId: `sid_3925_${Math.random().toString(36).slice(2, 8)}`,
        status: 'active',
        cliId: 'claude-code',
        workingDir: dir,
        workerGeneration: 1,
        turnReplyContexts: {},
        replyTargets: {},
      } as any,
      ...overrides,
    } as DaemonSession;
  }

  function captureHostedCard(store: HostedTurnProvenanceStore, turnId: string, sequence: number, nowMs: number): string {
    const claims = JSON.parse(hostedTurnGolden.payloadJson) as Record<string, unknown>;
    const eventId = `evt-hosted-terminal-${sequence}`;
    const turnGrantId = `grant-hosted-terminal-${sequence}`;
    return store.capture({
      appId: 'app_3925', eventId, eventType: 'card.action.trigger', messageId: turnId,
      bodySha256: claims.bodySha256 as string, generation: 42, incarnation: 7, turnGrantId,
      turnProof: issueHostedTurnProofForTest({
        appId: 'app_3925', eventId, eventType: 'card.action.trigger', messageId: turnId,
        hostedGeneration: 42, hostedIncarnation: 7, turnGrantId,
        iat: Math.floor(nowMs / 1000), exp: Math.floor(nowMs / 1000) + 60,
      }),
    });
  }

  function makeNextStepIo(): NextStepIo {
    return {
      enabled: () => false,
      eligible: () => false,
      publishLegacy: async () => {},
      log: () => {},
    };
  }

  function makeRecapIo(): RecapIo {
    return {
      enabled: () => false,
      requestFromCli: () => {},
      publishLegacy: async () => {},
      log: () => {},
    };
  }

  function buildDaemonHarness(ds: DaemonSession, opts: {
    legacyMode?: boolean;
    withRecovery?: boolean;
    recoveryEnabled?: boolean;
    answerRequired?: boolean;
    hostedStore?: HostedTurnProvenanceStore;
  } = {}) {
    if (opts.legacyMode) {
      vi.mocked(getBot).mockReturnValue({
        config: {
          cliId: 'claude-code',
          replyCardMode: 'legacy',
          cotEnabled: true,
          apiOnly: false,
        },
      } as any);
    }
    const postedByTurn: Array<{ turnId: string; body: string }> = [];
    const legacyFailureCards: string[] = [];
    const recoveryWarnings: OrdinaryTurnRecoveryState[] = [];
    const deferredUnified = new Set<string>();
    let replySeq = 0;

    if (opts.withRecovery) {
      attachOrdinaryTurnRecovery(ds.session as any, {
        continuationsEnabled: () => opts.recoveryEnabled === true,
        ownsQueuedFailure: terminal => terminal.status === 'failed' || terminal.status === 'ambiguous',
        schedule: () => 0 as any,
        cancel: () => {},
        persist: () => {},
        mintContinuationTurnId: id => `bmx-recovery-${id}`,
        enqueue: () => true,
        warn: state => { recoveryWarnings.push(structuredClone(state)); },
        now: () => 1_700_000_000_000,
      });
    }

    const scope: Record<string, unknown> = {
      ds,
      worker: ds.worker,
      workerGeneration: ds.workerGeneration,
      t: ds.session.sessionId.slice(0, 8),
      effectiveCliId: 'claude-code',
      botCfg: getBot(ds.larkAppId).config,
      loc: 'zh',
      config,
      getBot,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      TurnSendLedger,
      TurnReplyCardStore,
      privateReplyEnabled: () => false,
      sameChatReplyDestination,
      samePrivateReplySender,
      recordTurnAbsorption,
      absorbedMembersOfHost,
      clearTurnAbsorption,
      absorbedHostForTurn,
      sameMergedTurnGroup,
      shouldFoldAbsorbedTurnReplyCard,
      replyCardModeFor,
      replyCardKey,
      retireReplyCardDisplay,
      settleTurnReplyCardTerminal,
      updateTurnReplyCard,
      cardTerminalForRequiredReply,
      isFinalTurnTerminalCarrier: (carrier: any) => !!carrier && carrier.responseKind === 'final',
      managedAuxUiSuppressed: () => false,
      ownsLifecycleMutation: () => true,
      unifiedReplyTurnNotCapturing: (_d: DaemonSession, turnId: string) => turnId !== 'om_m1',
      rememberDeferredUnifiedReply: (_d: DaemonSession, turnId: string) => { deferredUnified.add(turnId); },
      forgetDeferredUnifiedReply: (_d: DaemonSession, turnId: string) => { deferredUnified.delete(turnId); },
      recordDispatchInputCommit: () => false,
      recordWorkerCommittedTurn: vi.fn(),
      noteAcceptedInputTurn: vi.fn(),
      completeOrdinaryImDelivery: vi.fn(),
      observeTurnResultTerminal: vi.fn(),
      holdLastTurnThroughExcludedTerminal: vi.fn(),
      rememberHttpTerminal: vi.fn(),
      turnFailureDiagnostics: () => ({}),
      silentTurnReceiptUuid: () => 'silent-uuid',
      beginFinalOutputDelivery: () => () => {},
      commitTriggerStreamingCard: () => {},
      noteNativeAcceptedInputTurn: () => {},
      reconcileFoldedOrSteeredStartingCard: () => {},
      parseScheduledTurnId: () => null,
      scheduledSessionRun: () => undefined,
      settleAutoCompactSafeComposerRefusal: () => false,
      parseUnattendedInputRefusal: () => undefined,
      isCodexFamilyCliId: () => false,
      codexCapacityRecoveryCli: () => false,
      isCodexRecoverableErrorCode: () => false,
      virtualDeliverySinkForChatId: () => undefined,
      sessionCliId: () => 'claude-code',
      SILENT_RECEIPT_DEDUPE_MAX: 256,
      shouldNotifyTurnFailure: (inp: { status: string }) => inp.status === 'failed' || inp.status === 'ambiguous',
      takeTurnExplicitMention: () => false,
      releaseActiveIdentityTurn: vi.fn(),
      collectSessionTurnGarbage: vi.fn(),
      markMessageListenerRunPreviewFailed: vi.fn(),
      awaitFinalForReplyCardRows: vi.fn(),
      ownsWorkerSession: () => true,
      runPendingSuspendIfSettled: vi.fn(),
      emitSessionLifecycleHook: vi.fn(),
      workersWithLiveWorkingStatus: new WeakMap(),
      postTerminalDirectSubmitSessions: new WeakSet(),
      settleScheduledRunBinding: vi.fn(),
      schedulePostTerminalStatusSettle: vi.fn(),
      currentCaptureIdentity: () => ({ turnId: 'om_m1' }),
      recordCompletedTerminalTurn: vi.fn(),
      turnDispatchAttemptHighWaterTransition: () => 0,
      closePostTerminalLiveWorkEpisode: vi.fn(),
      workerCliId: () => 'claude-code',
      turnTerminalReportingCliIds: new Set<string>(),
      requestLiveSessionCapAfterTurnSettled: vi.fn(),
      getLinkRefRuntime: () => undefined,
      cliNotices: { finish: vi.fn(), reply: vi.fn() },
      forgetScheduledTurnCaller: vi.fn(),
      trimOldest: vi.fn(),
      TERMINAL_RECEIPT_DEDUPE_MAX: 256,
      noteTurnDispatchAttempt: vi.fn(),
      markFailedTurnIdle: vi.fn(),
      unboundInputCommitLogLevel: () => 'debug',
      frozenReplyContextForTurn: () => undefined,
      sessionStore: { updateSession: vi.fn() },
      journal: opts.answerRequired
        ? { sink: () => ({ kind: 'im', answerRequired: true }) }
        : undefined,
      settleAcceptedInputTurn: vi.fn(),
      closeStartingCardHealth: vi.fn(),
      settleTurnTerminalHealth: vi.fn(),
      settleIdleTerminal: vi.fn(),
      noteIdleAutoCompactTurnEnded: () => false,
      isAutoCompactTerminalRefusal: () => undefined,
      noteIdleAutoCompactRefusal: () => undefined,
      persistStreamCardState: vi.fn(),
      scheduleActiveRuntimePatch: () => false,
      finalizeOrHoldCotMessage: vi.fn(),
      readonlyTaskContinuationHandlesTerminal: () => false,
      ordinaryTurnRecoveryEligible: () => opts.withRecovery === true,
      disposeIneligibleOrdinaryTurnRecovery: vi.fn(),
      ordinaryTurnRecoveryHandlesTerminal: opts.withRecovery ? ordinaryTurnRecoveryHandlesTerminal : () => false,
      handleOrdinaryTurnRecoveryTerminal: opts.withRecovery ? handleOrdinaryTurnRecoveryTerminal : vi.fn(),
      handleReadonlyTaskContinuationTerminal: vi.fn(),
      publishTurnFinished: vi.fn(),
      publishAttentionPatch: vi.fn(),
      isTurnOutcomeExcluded: () => false,
      recordTurnOutcome,
      usesOutcomeBasedTurnReactions: () => false,
      finishTurnReactions: async () => {},
      waitForTurnFinalOutputDeliveryDrain: async () => {},
      noteNextStepCard,
      noteRecapCard,
      nextStepIo: makeNextStepIo(),
      turnRecapIo: makeRecapIo(),
      tr: (key: string) => key,
      localeForBot: () => 'zh',
      streamingCardDisabled: () => false,
      effectiveReplyDelivery: () => 'send',
      sessionPromptInjection: () => 'full',
      cb: {},
      callbacks: {},
      ...(opts.hostedStore ? { hostedTurnProvenance: opts.hostedStore } : {}),
      currentGatewayCallerOpenId: () => undefined,
      currentTurnProcessIdentities: () => undefined,
      sameTrustedPrincipal: () => false,
      ensureAutomaticTaskContinuationLease: () => {},
      sessionController: undefined,
      terminateProgressDelivery: vi.fn(),
      cancelOrdinaryRecoveryForUserInput: vi.fn(),
      isTerminalTypedTurnId: () => false,
      cancelOrdinaryRecoveryWaitForTerminalTurn: vi.fn(),
      TRAEX_QUOTA_ERROR_CODE: 'traex_quota',
      CODEX_CAPACITY_ERROR_CODE: 'codex_capacity',
      IDLE_AUTO_COMPACT_TURN_PREFIX: 'auto-compact:',
      isSilentMessageListenerSession: () => false,
      markMessageListenerRunPreviewCompleted: vi.fn(),
      markMessageListenerRunPreviewRunning: vi.fn(),
      failCloseSessionAfterAsyncPersistFailure: vi.fn(),
      TURN_ENDED_UNOBSERVED: 'turn_ended_unobserved',
      asyncTriggerStore: { recordCompleted: vi.fn() },
      retireReplyExecutionStarts: vi.fn(),
      noteTurnTerminalObserved: vi.fn(),
      noteFinalTurnTerminalObserved: vi.fn(),
      upcomingProviderRetryAt: () => undefined,
      fallbackTurnId: (_d: DaemonSession, id: string) => id,
      buildSessionTurnFailedCard: () => '{"legacyFailed":true}',
      sendTurnNotice: async (_d: DaemonSession, n: { turnId: string }) => { legacyFailureCards.push(n.turnId); return 'om_legacy_fail'; },
      deliverTurnFailureCard: async (_d: DaemonSession, tid: string, build: any, post: any) => post(build(undefined)),
      scopedReply: async (body: string, _type: string, turnId?: string) => {
        const tid = turnId ?? 'unknown';
        postedByTurn.push({ turnId: tid, body });
        return `om_card_${tid}_${++replySeq}`;
      },
    };
    const handle = loadWorkerPoolMessageHandlers(
      ['turn_input_committed', 'native_input_consumed', 'turn_terminal', 'managed_turn_origin'],
      scope,
      true,
    );
    return {
      handle,
      postedByTurn,
      deferredUnified,
      recoveryWarnings,
      legacyFailureCards,
      cleanup: () => { if (opts.withRecovery) disposeOrdinaryTurnRecovery(ds.session as any); },
    };
  }

  for (const queuedCount of [1, 4]) {
    it(`reproduces #3925 (${queuedCount} unshown queued type-ahead turns): only 1 failure card with queued count notice, zero blank duplicate cards, clean state`, async () => {
      const ds = makeSession({ currentTurnId: 'om_m1' });
      const store = new TurnReplyCardStore(dir);
      const h = buildDaemonHarness(ds, { withRecovery: true, recoveryEnabled: false });
      try {
        const queuedIds = Array.from({ length: queuedCount }, (_, i) => `om_m${i + 2}`);

        // M1 starts and posts its unified status card.
        beginOrdinaryTurnRecovery(ds.session as any, 'om_m1');
        expect(replyCardModeFor(ds, 'om_m1')).toBe('unified');
        await handleCommit(h.handle, 'om_m1');
        await settle();
        expect(ds.replyCardRunningTurnId).toBe('om_m1');
        expect(h.postedByTurn.filter(p => p.turnId === 'om_m1')).toHaveLength(1);
        const m1CardId = store.read(replyCardKey(ds, 'om_m1'))?.messageId;
        expect(m1CardId).toBeTruthy();

        // Queued type-ahead turns arrive while M1 runs (no cards posted; deferred).
        for (const qid of queuedIds) {
          ds.currentTurnId = qid;
          beginOrdinaryTurnRecovery(ds.session as any, qid);
          expect(replyCardModeFor(ds, qid)).toBe('unified');
          await handleCommit(h.handle, qid);
          await h.handle({ type: 'native_input_consumed', turnId: qid, proofKind: 'claude_transcript_user_record', absorbedIntoTurnId: 'om_m1' });
        }
        expect(h.postedByTurn.filter(p => queuedIds.includes(p.turnId))).toEqual([]);
        expect(h.deferredUnified.size).toBe(queuedCount);

        h.postedByTurn.length = 0;
        patchedByMessageId.length = 0;

        // M1 fails (StopFailure / provider_server_error), followed within 30ms by queued turns.
        const now = Date.now();
        await h.handle({
          type: 'turn_terminal',
          sessionId: ds.session.sessionId,
          turnId: 'om_m1',
          status: 'failed',
          errorCode: 'provider_server_error',
          retryable: true,
          durationMs: 670_000,
          completedAtMs: now,
          absorbedTurnIds: queuedIds,
        });
        for (const [idx, qid] of queuedIds.entries()) {
          await h.handle({
            type: 'turn_terminal',
            sessionId: ds.session.sessionId,
            turnId: qid,
            status: 'failed',
            errorCode: 'provider_server_error',
            retryable: true,
            durationMs: 659_200 - idx * 1_000,
            completedAtMs: now + 5 * (idx + 1),
            absorbedIntoTurnId: 'om_m1',
            absorbedCoverage: 'host_execution',
          });
        }
        await settle();

        // ZERO new unified cards created for M1 or M2..M5!
        expect(h.postedByTurn).toEqual([]);

        // Host M1 card updated IN PLACE to failed with queued-unprocessed summary notice.
        const m1Patches = patchedByMessageId.filter(p => p.messageId === m1CardId);
        expect(m1Patches.length).toBeGreaterThanOrEqual(1);
        const latestM1Card = JSON.parse(m1Patches.at(-1)!.body);
        const statusEl = latestM1Card.body.elements.find((e: any) => e.element_id === 'botmux_turn_status');
        const noticeEl = latestM1Card.body.elements.find((e: any) => e.element_id === 'botmux_turn_queued_failed_notice');
        expect(statusEl?.content).toContain('❌');
        expect(statusEl?.content).toContain('执行失败');
        expect(noticeEl?.content).toContain(String(queuedCount));
        expect(noticeEl?.content).toContain('未处理');
        expect(store.read(replyCardKey(ds, 'om_m1'))).toMatchObject({
          phase: 'failed',
          messageId: m1CardId,
          unprocessedQueuedCount: queuedCount,
        });

        // Every queued turn settled cleanly as retired failed with NO messageId and NO deferred/active leftovers.
        for (const qid of queuedIds) {
          const rec = store.read(replyCardKey(ds, qid));
          expect(rec).toMatchObject({ phase: 'failed', displayRetired: true });
          expect(rec?.messageId).toBeUndefined();
          expect(h.deferredUnified.has(qid)).toBe(false);
        }
        expect(ds.replyCardRunningTurnId).toBeUndefined();

        // Ordinary recovery emitted ONLY 1 notice (for M1 with queued count) and ZERO RECOVERY_QUEUED_UNRECOVERED spam!
        expect(h.recoveryWarnings).toHaveLength(1);
        expect(h.recoveryWarnings[0]).toMatchObject({
          logicalTurnId: 'om_m1',
          unprocessedQueuedCount: queuedCount,
        });
        expect((ds.session as any).ordinaryTurnRecovery?.queuedLogicalTurnIds).toBeUndefined();
      } finally {
        h.cleanup();
      }
    });
  }

  it('settles own ledger finals through the external-final display protocol without blank completed cards', async () => {
    const ds = makeSession({ currentTurnId: 'om_m2' });
    const store = new TurnReplyCardStore(dir);
    const ledger = new TurnSendLedger(dir);
    const h = buildDaemonHarness(ds, { answerRequired: true });
    for (const turnId of ['om_m2', 'om_m3']) {
      replyCardModeFor(ds, turnId);
      await ledger.execute(
        { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId },
        'final', `final ${turnId}`, async () => `om_final_${turnId}`,
      );
    }
    await updateTurnReplyCard(ds, 'om_m3', { kind: 'start' }, async () => 'om_card_m3_existing');
    patchedByMessageId.length = 0;
    h.postedByTurn.length = 0;

    for (const turnId of ['om_m2', 'om_m3']) {
      await h.handle({
        type: 'turn_terminal', sessionId: ds.session.sessionId, turnId,
        status: 'completed', outputDisposition: 'explicit_final_delivered',
        absorbedIntoTurnId: 'om_m1', absorbedCoverage: 'settled', supersededFinalDelivered: true,
      });
    }
    await settle();

    expect(h.postedByTurn).toEqual([]);
    expect(store.read(replyCardKey(ds, 'om_m2'))).toMatchObject({
      phase: 'completed', displayRetired: true,
    });
    expect(store.read(replyCardKey(ds, 'om_m2'))?.messageId).toBeUndefined();
    expect(store.read(replyCardKey(ds, 'om_m3'))).toMatchObject({
      phase: 'completed', externalFinal: true, messageId: 'om_card_m3_existing',
    });
    expect(patchedByMessageId.some(p => p.messageId === 'om_card_m3_existing')).toBe(true);
  });

  it('does not persist unreadable member cards as folded provenance and keeps independent recovery', async () => {
    const ds = makeSession({ currentTurnId: 'om_m1' });
    const store = new TurnReplyCardStore(dir);
    const h = buildDaemonHarness(ds, { withRecovery: true, recoveryEnabled: false });
    try {
      beginOrdinaryTurnRecovery(ds.session as any, 'om_m1', { input: { cliInput: 'M1' } });
      replyCardModeFor(ds, 'om_m1');
      await handleCommit(h.handle, 'om_m1');
      await settle();
      for (const turnId of ['om_m2', 'om_m3']) {
        beginOrdinaryTurnRecovery(ds.session as any, turnId, { input: { cliInput: turnId } });
        replyCardModeFor(ds, turnId);
      }
      const m2Key = replyCardKey(ds, 'om_m2');
      writeFileSync(join(dir, 'turn-reply-cards', `${store.id(m2Key)}.json`), '{broken');

      await h.handle({
        type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_m1',
        status: 'failed', errorCode: 'provider_server_error', retryable: true,
        absorbedTurnIds: ['om_m2', 'om_m3'],
      });
      expect((ds.session as any).ordinaryTurnRecovery).toMatchObject({
        logicalTurnId: 'om_m1', queuedLogicalTurnIds: ['om_m2', 'om_m3'],
        foldedAbsorbedTurnHosts: { om_m3: 'om_m1' },
      });

      for (const turnId of ['om_m2', 'om_m3']) {
        await h.handle({
          type: 'turn_terminal', sessionId: ds.session.sessionId, turnId,
          status: 'failed', errorCode: 'provider_server_error', retryable: true,
          absorbedIntoTurnId: 'om_m1', absorbedCoverage: 'host_execution',
        });
      }
      await settle();
      expect(h.recoveryWarnings).toHaveLength(2);
      expect(h.recoveryWarnings.find(w => w.logicalTurnId === 'om_m1')).toMatchObject({ unprocessedQueuedCount: 2 });
      expect(h.recoveryWarnings.find(w => w.logicalTurnId === 'om_m2')).toMatchObject({
        lastErrorCode: 'recovery_queued_unrecovered',
        retryInputs: { om_m2: { cliInput: 'om_m2' } },
      });
      expect(h.recoveryWarnings.some(w => w.logicalTurnId === 'om_m3')).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('updates an already-posted independent card for a queued turn in place to failed (no zombie working / no false green) and does not double-count it on host M1', async () => {
    const ds = makeSession({ currentTurnId: 'om_m1' });
    const store = new TurnReplyCardStore(dir);
    const h = buildDaemonHarness(ds, { withRecovery: true, recoveryEnabled: false });
    try {
      beginOrdinaryTurnRecovery(ds.session as any, 'om_m1', { input: { cliInput: 'M1' } });
      replyCardModeFor(ds, 'om_m1');
      await handleCommit(h.handle, 'om_m1');
      await settle();
      const m1CardId = store.read(replyCardKey(ds, 'om_m1'))!.messageId!;

      // M2 somehow already created its own visible card (working); M3 & M4 have no card.
      for (const qid of ['om_m2', 'om_m3', 'om_m4']) {
        beginOrdinaryTurnRecovery(ds.session as any, qid, { input: { cliInput: qid } });
        replyCardModeFor(ds, qid);
      }
      await updateTurnReplyCard(ds, 'om_m2', { kind: 'start' }, async () => 'om_card_m2_existing');
      expect(store.read(replyCardKey(ds, 'om_m2'))).toMatchObject({ phase: 'working', messageId: 'om_card_m2_existing' });

      h.postedByTurn.length = 0;
      patchedByMessageId.length = 0;

      // The independently visible M2 terminates BEFORE the host. It must keep
      // its own recovery notice without adopting or clobbering M1's live slot.
      await h.handle({
        type: 'turn_terminal',
        sessionId: ds.session.sessionId,
        turnId: 'om_m2',
        status: 'failed',
        errorCode: 'provider_server_error',
        retryable: true,
        absorbedIntoTurnId: 'om_m1',
        absorbedCoverage: 'host_execution',
      });
      expect((ds.session as any).ordinaryTurnRecovery).toMatchObject({
        logicalTurnId: 'om_m1', currentTurnId: 'om_m1', status: 'running',
        queuedLogicalTurnIds: ['om_m3', 'om_m4'],
      });
      expect(h.recoveryWarnings).toHaveLength(1);
      expect(h.recoveryWarnings[0]).toMatchObject({ logicalTurnId: 'om_m2' });

      // Host M1 then fails with all three absorbed members. Its durable folded
      // provenance excludes independently visible M2 and retains only M3/M4.
      await h.handle({
        type: 'turn_terminal',
        sessionId: ds.session.sessionId,
        turnId: 'om_m1',
        status: 'failed',
        errorCode: 'provider_server_error',
        retryable: true,
        absorbedTurnIds: ['om_m2', 'om_m3', 'om_m4'],
      });
      expect((ds.session as any).ordinaryTurnRecovery).toMatchObject({
        logicalTurnId: 'om_m1',
        queuedLogicalTurnIds: ['om_m3', 'om_m4'],
        foldedAbsorbedTurnHosts: { om_m3: 'om_m1', om_m4: 'om_m1' },
      });
      for (const qid of ['om_m3', 'om_m4']) {
        await h.handle({
          type: 'turn_terminal',
          sessionId: ds.session.sessionId,
          turnId: qid,
          status: 'failed',
          errorCode: 'provider_server_error',
          retryable: true,
          absorbedIntoTurnId: 'om_m1',
          absorbedCoverage: 'host_execution',
        });
      }
      await settle();

      // Zero new cards posted!
      expect(h.postedByTurn).toEqual([]);

      // M1 counts ONLY the 2 unshown queued turns (M3, M4), excluding M2 which already has its own visible card.
      expect(store.read(replyCardKey(ds, 'om_m1'))?.unprocessedQueuedCount).toBe(2);
      const m1Card = JSON.parse(patchedByMessageId.filter(p => p.messageId === m1CardId).at(-1)!.body);
      expect(m1Card.body.elements.find((e: any) => e.element_id === 'botmux_turn_queued_failed_notice')?.content).toContain('2');

      // M2's existing visible card updated IN PLACE to ❌ 执行失败 (not stuck working, not green completed!).
      const m2Rec = store.read(replyCardKey(ds, 'om_m2'));
      expect(m2Rec).toMatchObject({ phase: 'failed', messageId: 'om_card_m2_existing' });
      const m2Patches = patchedByMessageId.filter(p => p.messageId === 'om_card_m2_existing');
      expect(m2Patches.length).toBeGreaterThanOrEqual(1);
      const m2Card = JSON.parse(m2Patches.at(-1)!.body);
      const m2Status = m2Card.body.elements.find((e: any) => e.element_id === 'botmux_turn_status')?.content;
      expect(m2Status).toContain('❌');
      expect(m2Status).toContain('执行失败');
      expect(m2Status).not.toContain('已完成');

      // M3 and M4 silently retired without posting any cards.
      for (const qid of ['om_m3', 'om_m4']) {
        expect(store.read(replyCardKey(ds, qid))).toMatchObject({ phase: 'failed', displayRetired: true });
        expect(store.read(replyCardKey(ds, qid))?.messageId).toBeUndefined();
      }
      expect(h.recoveryWarnings).toHaveLength(2);
      expect(h.recoveryWarnings.find(w => w.logicalTurnId === 'om_m1')).toMatchObject({ unprocessedQueuedCount: 2 });
      expect(h.recoveryWarnings.find(w => w.logicalTurnId === 'om_m2')).toMatchObject({
        lastErrorCode: 'recovery_queued_unrecovered',
        retryInputs: { om_m2: { cliInput: 'om_m2' } },
      });
      expect(h.recoveryWarnings.some(w => w.logicalTurnId === 'om_m3' || w.logicalTurnId === 'om_m4')).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('preserves zero breakchange for single-turn failure (no queued turns), #3959 normal completed absorption, and legacy mode', async () => {
    // 1. Single-turn unified failure (no queued turns) -> identical to before, no queued notice.
    const dsSingle = makeSession({ currentTurnId: 'om_m1' });
    const store = new TurnReplyCardStore(dir);
    const hSingle = buildDaemonHarness(dsSingle, { withRecovery: true, recoveryEnabled: false });
    try {
      beginOrdinaryTurnRecovery(dsSingle.session as any, 'om_m1');
      replyCardModeFor(dsSingle, 'om_m1');
      await handleCommit(hSingle.handle, 'om_m1');
      await settle();
      const cardId = store.read(replyCardKey(dsSingle, 'om_m1'))!.messageId!;
      patchedByMessageId.length = 0;

      await hSingle.handle({
        type: 'turn_terminal',
        sessionId: dsSingle.session.sessionId,
        turnId: 'om_m1',
        status: 'failed',
        errorCode: 'provider_server_error',
        retryable: true,
      });
      await settle();
      expect(store.read(replyCardKey(dsSingle, 'om_m1'))?.unprocessedQueuedCount).toBeUndefined();
      const singleCard = JSON.parse(patchedByMessageId.filter(p => p.messageId === cardId).at(-1)!.body);
      expect(singleCard.body.elements.some((e: any) => e.element_id === 'botmux_turn_queued_failed_notice')).toBe(false);
      expect(hSingle.recoveryWarnings).toHaveLength(1);
      expect(hSingle.recoveryWarnings[0]?.unprocessedQueuedCount).toBeUndefined();
    } finally {
      hSingle.cleanup();
    }

    // 2. Normal completed absorption (#3959) -> zero regression.
    const dsOk = makeSession({ currentTurnId: 'om_m1' });
    const hOk = buildDaemonHarness(dsOk);
    const ledger = new TurnSendLedger(dir);
    replyCardModeFor(dsOk, 'om_m1');
    replyCardModeFor(dsOk, 'om_m2');
    await handleCommit(hOk.handle, 'om_m1');
    await settle();
    const finalCardJson = JSON.stringify({
      schema: '2.0', config: { update_multi: true },
      body: { elements: [{ tag: 'markdown', content: '已完成合并回复' }] },
    });
    await updateTurnReplyCard(dsOk, 'om_m1', { kind: 'final', text: '已完成合并回复', card: finalCardJson, source: 'explicit' },
      async () => store.read(replyCardKey(dsOk, 'om_m1'))!.messageId!);
    await ledger.execute(
      { larkAppId: dsOk.larkAppId, sessionId: dsOk.session.sessionId, turnId: 'om_m1' },
      'final', 'fp-ok', async () => store.read(replyCardKey(dsOk, 'om_m1'))!.messageId!,
      { sentAtMs: Date.now(), resolveSettledAbsorbedTurnIds: () => ['om_m2'] },
    );
    noteFinalReplyText(dsOk, 'om_m1', '已完成合并回复');
    hOk.postedByTurn.length = 0;
    await hOk.handle({
      type: 'turn_terminal', sessionId: dsOk.session.sessionId, turnId: 'om_m1', status: 'completed', absorbedTurnIds: ['om_m2'],
    });
    await hOk.handle({
      type: 'turn_terminal', sessionId: dsOk.session.sessionId, turnId: 'om_m2', status: 'completed', absorbedIntoTurnId: 'om_m1', absorbedCoverage: 'settled',
    });
    await settle();
    expect(hOk.postedByTurn).toEqual([]);
    expect(store.read(replyCardKey(dsOk, 'om_m1'))).toMatchObject({ phase: 'completed', finalDelivered: true });
    expect(store.read(replyCardKey(dsOk, 'om_m1'))?.unprocessedQueuedCount).toBeUndefined();
    expect(store.read(replyCardKey(dsOk, 'om_m2'))).toMatchObject({ phase: 'completed', displayRetired: true });
    expect(store.read(replyCardKey(dsOk, 'om_m2'))?.messageId).toBeUndefined();

    // 3. Legacy mode with ordinaryTurnRecovery: M1 gets 1 recovery card with queued count, M2..M3 produce 0 duplicate cards.
    const dsLegacy = makeSession({ currentTurnId: 'om_m1' });
    const hLegacy = buildDaemonHarness(dsLegacy, { legacyMode: true, withRecovery: true, recoveryEnabled: false });
    try {
      beginOrdinaryTurnRecovery(dsLegacy.session as any, 'om_m1');
      beginOrdinaryTurnRecovery(dsLegacy.session as any, 'om_m2');
      beginOrdinaryTurnRecovery(dsLegacy.session as any, 'om_m3');
      await hLegacy.handle({
        type: 'turn_terminal', sessionId: dsLegacy.session.sessionId, turnId: 'om_m1',
        status: 'failed', errorCode: 'provider_server_error', retryable: true, absorbedTurnIds: ['om_m2', 'om_m3'],
      });
      for (const qid of ['om_m2', 'om_m3']) {
        await hLegacy.handle({
          type: 'turn_terminal', sessionId: dsLegacy.session.sessionId, turnId: qid,
          status: 'failed', errorCode: 'provider_server_error', retryable: true,
          absorbedIntoTurnId: 'om_m1', absorbedCoverage: 'host_execution',
        });
      }
      await settle();
      expect(store.read(replyCardKey(dsLegacy, 'om_m1'))).toBeUndefined();
      expect(hLegacy.postedByTurn).toEqual([]);
      expect(hLegacy.legacyFailureCards).toEqual([]);
      expect(hLegacy.recoveryWarnings).toHaveLength(1);
      expect(hLegacy.recoveryWarnings[0]).toMatchObject({ logicalTurnId: 'om_m1', unprocessedQueuedCount: 2 });
    } finally {
      hLegacy.cleanup();
    }
  });

  it('replaces a half-admitted hosted card source through real origin and terminal handlers', async () => {
    const now = { value: hostedTurnGolden.iat * 1000 + 1000 };
    let refSequence = 0;
    const provenance = new HostedTurnProvenanceStore({
      now: () => now.value,
      newSourceRef: () => `hosted_terminal_ref_${String(++refSequence).padStart(8, '0')}`,
    });
    const turnId = 'om_card_half_admitted';
    const ds = makeSession({ currentTurnId: turnId });
    const h = buildDaemonHarness(ds, { hostedStore: provenance });
    const first = captureHostedCard(provenance, turnId, 1, now.value);
    rememberHostedTurnSource(ds, turnId, first);

    // The worker dies before its first origin publication. No binding exists,
    // so terminal cleanup must also drop the unbound carrier residue.
    await h.handle({
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId,
      dispatchAttempt: 1, status: 'completed',
    });
    await settle();
    expect(ds.hostedTurnSourceRefs?.has(turnId) ?? false).toBe(false);

    const second = captureHostedCard(provenance, turnId, 2, now.value);
    rememberHostedTurnSource(ds, turnId, second);
    await h.handle({
      type: 'managed_turn_origin', sessionId: ds.session.sessionId, turnId,
      dispatchAttempt: 2, capability: 'second-origin-capability',
    });
    expect(provenance.resolveTurn(ds.larkAppId, ds.session.sessionId, turnId)?.turnGrantId)
      .toBe('grant-hosted-terminal-2');
    expect(ds.hostedTurnSourceRefs?.get(turnId)).toBe(second);

    // An established source yields only to a strictly newer authenticated
    // attempt carrying a fresh interaction.
    const third = captureHostedCard(provenance, turnId, 3, now.value);
    rememberHostedTurnSource(ds, turnId, third);
    await h.handle({
      type: 'managed_turn_origin', sessionId: ds.session.sessionId, turnId,
      dispatchAttempt: 3, capability: 'third-origin-capability',
    });
    expect(provenance.resolveTurn(ds.larkAppId, ds.session.sessionId, turnId)?.turnGrantId)
      .toBe('grant-hosted-terminal-3');
    expect(ds.hostedTurnSourceRefs?.get(turnId)).toBe(third);

    // A delayed old terminal can neither release nor forget the newer attempt.
    await h.handle({
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId,
      dispatchAttempt: 1, status: 'completed',
    });
    expect(provenance.resolveTurn(ds.larkAppId, ds.session.sessionId, turnId)?.turnGrantId)
      .toBe('grant-hosted-terminal-3');
    expect(ds.hostedTurnSourceRefs?.get(turnId)).toBe(third);

    await h.handle({
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId,
      dispatchAttempt: 3, status: 'completed',
    });
    expect(provenance.resolveTurn(ds.larkAppId, ds.session.sessionId, turnId)).toBeNull();
    expect(ds.hostedTurnSourceRefs?.has(turnId) ?? false).toBe(false);
  });
});

async function handleCommit(handle: (msg: any) => Promise<void>, turnId: string): Promise<void> {
  await handle({ type: 'turn_input_committed', turnId });
}
