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
import type { ModelRemovalInterruptReceipt } from '../src/core/model-removal-interrupt.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

// Drives the REAL emitReadyCodexTurns (extracted via the worker-function
// harness) with a matching model-removal receipt. Pins the contract that the
// receipt only swaps the fallback NOTICE code/text: the emitted final_output
// carries codex_model_unavailable guidance while the ordered turn_terminal
// keeps the native ambiguous codex_turn_aborted outcome.
describe('model removal abort emit notice', () => {
  it('overrides the failure notice code but leaves the native ambiguous terminal untouched and consumes the receipt', () => {
    const queue = new CodexBridgeQueue(() => 0);
    const turnId = 'om_model_removal_turn';
    const receipt: ModelRemovalInterruptReceipt = { turnId, dispatchAttempt: 0, generation: 1 };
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
      modelRemovalReceipts: new Map<string, ModelRemovalInterruptReceipt>([[turnId, receipt]]),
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
    // The per-turn receipt is consumed after the terminal is emitted.
    expect((scope.modelRemovalReceipts as Map<string, unknown>).has(turnId)).toBe(false);
  });
});
