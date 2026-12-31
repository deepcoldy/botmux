import { describe, expect, it, vi } from 'vitest';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import {
  attributableBridgeReplyMarkers,
  bridgeGateInputForTurn,
  bridgePostText,
  composeFailedBridgeFallbackContent,
  structuredFallbackKind,
  shouldSuppressStructuredFallback,
} from '../src/services/bridge-fallback-gate.js';
import { modelRemovalReceiptKey, type ModelRemovalInterruptReceipt } from '../src/core/model-removal-interrupt.js';
import { t } from '../src/i18n/index.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

it.each(['zh', 'en'] as const)('guides a compliance-blocked user to switch models in %s without exposing the provider response', locale => {
  const render = loadWorkerFunction<(code: string, summary: string) => string>('failedBridgeFailureText', {
    t: (key: string) => t(key, undefined, locale),
  });
  const notice = render('codex_model_policy_rejected', 'private example-alpha');
  expect(notice).toContain('/models');
  expect(notice).toContain(locale === 'zh' ? '隐私合规' : 'Privacy');
  expect(notice).not.toContain('example-alpha');
});

// Drives the REAL emitReadyCodexTurns (extracted via the worker-function
// harness) with a matching model-removal receipt. Pins the contract that the
// receipt only swaps the fallback NOTICE code/text: the emitted final_output
// carries codex_model_unavailable guidance while the ordered turn_terminal
// keeps the native ambiguous codex_turn_aborted outcome.
describe('model removal abort emit notice', () => {
  it('overrides the failure notice code but leaves the native ambiguous terminal untouched and consumes the receipt', () => {
    const queue = new CodexBridgeQueue(() => 0);
    const turnId = 'om_model_removal_turn';
    const receiptKey = modelRemovalReceiptKey(turnId, 0, 1);
    const receipt: ModelRemovalInterruptReceipt = {
      turnId, dispatchAttempt: 0, generation: 1, writeConfirmed: true,
    };
    queue.restoreDrained([
      {
        turnId,
        markTimeMs: 1,
        started: true,
        finalText: '',
        dispatchAttempt: 0,
        terminalStatus: 'ambiguous',
        terminalErrorCode: 'codex_turn_aborted:user_interrupt',
      } as any,
    ]);

    const send = vi.fn();
    const emitTurnTerminal = vi.fn();
    const scope: Record<string, unknown> = {
      codexBridgeQueue: queue,
      workerSessionEventScope: undefined,
      recoverTraexQuotaTurn: () => false,
      universalOutputHandoff: undefined,
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      armPostTerminalInputFence: vi.fn(),
      lastInitConfig: { cliId: 'codex', adoptMode: false, chatId: 'oc_thread', rootMessageId: 'om_root' },
      sessionId: 'sid-model-removal',
      isExistingAppServerSharedBridge: () => false,
      structuredBridgeIs: (id: string) => id === 'codex',
      zeroPromptTerminalSync: () => false,
      replyDeliveryMode: () => 'send',
      deliveredFinalFailureNoticeSuppressed: () => false,
      readSendMarkers: () => [],
      bridgeGateInputForTurn,
      structuredFallbackKind,
      shouldSuppressStructuredFallback,
      composeFailedBridgeFallbackContent,
      bridgePostText,
      attributableBridgeReplyMarkers,
      bridgeTurnOutcome: () => 'failed',
      usageLimitTracker: { noteTurnCompleted: vi.fn() },
      notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      traexModelAccessSwitchNotice: undefined,
      send,
      emitTurnTerminal,
      retireStructuredTurnAttribution: vi.fn(),
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      log: vi.fn(),
      // Identity translator: the assertion pins the i18n KEY wiring; the zh/en
      // strings themselves are covered by the i18n parity suites.
      t: (key: string) => key,
      cliSpawnGeneration: 1,
      modelRemovalReceipts: new Map<string, ModelRemovalInterruptReceipt>([[receiptKey, receipt]]),
    };
    scope.failedBridgeFailureText = loadWorkerFunction<(code?: string, summary?: string) => string>(
      'failedBridgeFailureText', scope,
    );
    const emit = loadWorkerFunction<() => void>('emitReadyCodexTurns', scope);

    emit();

    expect(send).toHaveBeenCalledOnce();
    const message = send.mock.calls[0]![0] as Record<string, unknown>;
    expect(message).toMatchObject({
      type: 'final_output',
      turnId,
      turnFailed: true,
      turnFailureCode: 'codex_model_unavailable',
      turnFailureNotice: 'worker.empty_final_failed_model_unavailable',
    });
    expect(String(message.content)).toContain('worker.empty_final_failed_model_unavailable');
    // The native terminal settlement is NOT rewritten: ambiguity + abort code.
    // (The fifth outputDisposition argument is undefined for this turn.)
    expect(emitTurnTerminal.mock.calls[0]!.slice(0, 4)).toEqual([
      turnId,
      'ambiguous',
      'codex_turn_aborted:user_interrupt',
      0,
    ]);
    // The exact attempt's receipt is consumed after the terminal is emitted.
    expect((scope.modelRemovalReceipts as Map<string, unknown>).has(receiptKey)).toBe(false);
  });

  it('does not rewrite the notice when the removal keypress was never confirmed delivered', () => {
    // A failed write leaves writeConfirmed:false for retry bookkeeping; a
    // later native abort (e.g. the human pressed Stop) must not be attributed
    // to the undelivered automated removal.
    const queue = new CodexBridgeQueue(() => 0);
    const turnId = 'om_model_removal_failed';
    const receiptKey = modelRemovalReceiptKey(turnId, 0, 1);
    const receipt: ModelRemovalInterruptReceipt = {
      turnId, dispatchAttempt: 0, generation: 1, writeConfirmed: false,
    };
    queue.restoreDrained([
      {
        turnId, markTimeMs: 1, started: true, finalText: '', dispatchAttempt: 0,
        terminalStatus: 'ambiguous', terminalErrorCode: 'codex_turn_aborted:user_interrupt',
      } as any,
    ]);

    const send = vi.fn();
    const emitTurnTerminal = vi.fn();
    const scope: Record<string, unknown> = {
      codexBridgeQueue: queue,
      workerSessionEventScope: undefined,
      recoverTraexQuotaTurn: () => false,
      universalOutputHandoff: undefined,
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      armPostTerminalInputFence: vi.fn(),
      lastInitConfig: { cliId: 'codex', adoptMode: false, chatId: 'oc_thread', rootMessageId: 'om_root' },
      sessionId: 'sid-model-removal',
      isExistingAppServerSharedBridge: () => false,
      structuredBridgeIs: (id: string) => id === 'codex',
      zeroPromptTerminalSync: () => false,
      replyDeliveryMode: () => 'send',
      deliveredFinalFailureNoticeSuppressed: () => false,
      readSendMarkers: () => [],
      bridgeGateInputForTurn,
      structuredFallbackKind,
      shouldSuppressStructuredFallback,
      composeFailedBridgeFallbackContent,
      bridgePostText,
      attributableBridgeReplyMarkers,
      bridgeTurnOutcome: () => 'failed',
      usageLimitTracker: { noteTurnCompleted: vi.fn() },
      notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      traexModelAccessSwitchNotice: undefined,
      send,
      emitTurnTerminal,
      retireStructuredTurnAttribution: vi.fn(),
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      log: vi.fn(),
      t: (key: string) => key,
      cliSpawnGeneration: 1,
      modelRemovalReceipts: new Map<string, ModelRemovalInterruptReceipt>([[receiptKey, receipt]]),
    };
    scope.failedBridgeFailureText = loadWorkerFunction<(code?: string, summary?: string) => string>(
      'failedBridgeFailureText', scope,
    );
    const emit = loadWorkerFunction<() => void>('emitReadyCodexTurns', scope);

    emit();

    // No model-unavailable fallback may be emitted for an unconfirmed removal.
    expect(send).not.toHaveBeenCalled();
    // The native ambiguous abort is still reported unchanged.
    expect(emitTurnTerminal.mock.calls[0]!.slice(0, 4)).toEqual([
      turnId, 'ambiguous', 'codex_turn_aborted:user_interrupt', 0,
    ]);
  });

  it('an older attempt terminal deletes only its own receipt and keeps a newer attempt receipt', () => {
    // Receipts are keyed by full attempt identity; terminal cleanup must not
    // delete a newer attempt's entry when an older attempt's terminal is
    // emitted late.
    const queue = new CodexBridgeQueue(() => 0);
    const turnId = 'om_model_removal_reuse';
    const oldKey = modelRemovalReceiptKey(turnId, 0, 1);
    const newKey = modelRemovalReceiptKey(turnId, 1, 1);
    const receipts = new Map<string, ModelRemovalInterruptReceipt>([
      [oldKey, { turnId, dispatchAttempt: 0, generation: 1, writeConfirmed: true }],
      [newKey, { turnId, dispatchAttempt: 1, generation: 1, writeConfirmed: true }],
    ]);
    // Only the delayed attempt-0 terminal is ready now; attempt 1 is still
    // running and its terminal has not arrived.
    queue.restoreDrained([
      {
        turnId, markTimeMs: 1, started: true, finalText: '', dispatchAttempt: 0,
        terminalStatus: 'ambiguous', terminalErrorCode: 'codex_turn_aborted:user_interrupt',
      } as any,
    ]);

    const send = vi.fn();
    const emitTurnTerminal = vi.fn();
    const scope: Record<string, unknown> = {
      codexBridgeQueue: queue,
      workerSessionEventScope: undefined,
      recoverTraexQuotaTurn: () => false,
      universalOutputHandoff: undefined,
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      armPostTerminalInputFence: vi.fn(),
      lastInitConfig: { cliId: 'codex', adoptMode: false, chatId: 'oc_thread', rootMessageId: 'om_root' },
      sessionId: 'sid-model-removal',
      isExistingAppServerSharedBridge: () => false,
      structuredBridgeIs: (id: string) => id === 'codex',
      zeroPromptTerminalSync: () => false,
      replyDeliveryMode: () => 'send',
      deliveredFinalFailureNoticeSuppressed: () => false,
      readSendMarkers: () => [],
      bridgeGateInputForTurn,
      structuredFallbackKind,
      shouldSuppressStructuredFallback,
      composeFailedBridgeFallbackContent,
      bridgePostText,
      attributableBridgeReplyMarkers,
      bridgeTurnOutcome: () => 'failed',
      usageLimitTracker: { noteTurnCompleted: vi.fn() },
      notifyExplicitRepliesObserved: vi.fn(),
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      traexModelAccessSwitchNotice: undefined,
      send,
      emitTurnTerminal,
      retireStructuredTurnAttribution: vi.fn(),
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(),
      log: vi.fn(),
      t: (key: string) => key,
      cliSpawnGeneration: 1,
      modelRemovalReceipts: receipts,
    };
    scope.failedBridgeFailureText = loadWorkerFunction<(code?: string, summary?: string) => string>(
      'failedBridgeFailureText', scope,
    );
    const emit = loadWorkerFunction<() => void>('emitReadyCodexTurns', scope);

    emit();

    // The old attempt's confirmed receipt drove its notice...
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toMatchObject({
      turnId, turnFailed: true, turnFailureCode: 'codex_model_unavailable',
    });
    // ...and cleanup consumed only the old identity; the newer attempt's
    // receipt survives for its later terminal.
    expect(receipts.has(oldKey)).toBe(false);
    expect(receipts.has(newKey)).toBe(true);
  });
});
