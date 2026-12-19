import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import type { CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { drainCodexRollout } from '../src/services/codex-transcript.js';
import { checkpointCodexAdoptTurns } from '../src/services/codex-adopt-recovery.js';
import { readBridgeTurnJournal } from '../src/services/bridge-turn-journal.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import { isValidMarkerIdentityTurnId } from '../src/core/turn-id-shape.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { gatewayMergedTurnsEnabled, NATIVE_GATEWAY_MERGED_TURNS_ENV } from '../src/core/runtime-mode.js';
import { advanceAncestorSessionTurn, readProcessStartIdentity, resolveSessionContext } from '../src/core/session-marker.js';
import { recordBridgeReplyMarker } from '../src/services/bridge-reply-marker.js';
import { bridgeGateInputForTurn, bridgePostText, hasDeliveredFinalBridgeMarker, shouldSuppressStructuredFallback, structuredFallbackKind } from '../src/services/bridge-fallback-gate.js';

function harness() {
  const scope: Record<string, any> = {
    currentBotmuxTurnId: 'extra', currentBotmuxDispatchAttempt: undefined,
    currentBotmuxCallerOpenId: 'caller', currentBotmuxLinkRefMode: 'observe',
    currentVcMeetingImTurnOrigin: {}, currentTurnSteerPromoted: true,
    queuedTypeAheadTurns: [{ turnId: 'first' }, { turnId: 'extra' }, { turnId: 'next' }],
    retiredTurnIds: new Set<string>(),
    turnExecutionClock: { forget: vi.fn() }, releaseActiveTurnAuthority: vi.fn(),
    codexBridgeQueue: { peek: () => [] }, pendingStructuredCaptureRetirement: undefined,
  };
  scope.markTurnRetired = (turnId: string) => scope.retiredTurnIds.add(turnId);
  scope.setCaptureIdentity = (turnId?: string, dispatchAttempt?: number, caller?: string) => {
    scope.currentBotmuxTurnId = turnId; scope.currentBotmuxDispatchAttempt = dispatchAttempt;
    scope.currentBotmuxCallerOpenId = caller;
  };
  scope.writeCliPidMarker = vi.fn(() => {
    // A stale disk entry must already be tombstoned at the synchronization boundary.
    expect(scope.retiredTurnIds.has('first')).toBe(true);
    expect(scope.queuedTypeAheadTurns.some((t: any) => t.turnId === 'first')).toBe(false);
  });
  scope.retireStructuredTurnAttribution = loadWorkerFunction('retireStructuredTurnAttribution', scope);
  return scope;
}

describe('structured turn send attribution retirement', () => {
  it('retires folded PID markers before subsequent CLI sends, including an unsteered third execution', () => {
    const dir = mkdtempSync(join(tmpdir(), 'merged-send-attribution-'));
    try {
      const h = harness();
      const queue = new CodexBridgeQueue(() => 10_000);
      const marker = join(dir, '.botmux-cli-pids', String(process.pid));
      mkdirSync(join(dir, '.botmux-cli-pids'));
      Object.assign(h, {
        sessionId: 'sid', cliPidMarker: marker, rpcEnginePidMarker: undefined,
        codexBridgeQueue: queue, queuedTypeAheadTurns: [], currentBotmuxTurnId: undefined,
        existsSync, readFileSync, basename, atomicWriteFileSync, readProcessStartIdentity,
        activeTurnAuthority: new ActiveTurnAuthority(), sandboxRelayCapability: null,
        captureIdentityAnnounced: false, captureRevision: 0, send: vi.fn(),
        publishActiveTurn: vi.fn(), log: vi.fn(),
        withPidMarkerLock: (_path: string, fn: () => void) => fn(),
        markerIdentityTurnId: loadWorkerFunction('markerIdentityTurnId', { isValidMarkerIdentityTurnId }),
        emittedTurnTerminals: new TurnTerminalDeduper(),
      });
      for (const name of ['setCaptureIdentity', 'adoptInitialActiveTurn', 'writeCliPidMarker', 'activeAuthorityMatchesMarker',
        'turnTerminalEmitted', 'dropQueuedTurnRecord', 'retireTerminatedMarkerTurn', 'markerQueuedTurnStillLive']) {
        h[name] = loadWorkerFunction(name, h);
      }
      for (const [execution, count] of [4, 3, 1].entries()) {
        const base = (execution + 1) * 1_000;
        const first = `execution-${execution}-input-0`;
        h.adoptInitialActiveTurn({ turnId: first });
        for (let i = 0; i < count; i++) {
          const id = `execution-${execution}-input-${i}`;
          queue.mark(id, id, base + i * 10);
          if (i > 0) h.queuedTypeAheadTurns.push({ turnId: id });
          h.writeCliPidMarker();
          queue.ingest([{ uuid: `${id}-user`, kind: 'user', text: id,
            timestampMs: base + i * 10 + 1, sourceSessionId: 'provider',
            sourceTurnId: `native-${execution}`, sourceMessageId: id }]);
        }
        // Resolve and record the send using the actual CLI process-tree path,
        // rather than supplying the expected turn identity to the receipt.
        const context = resolveSessionContext(dir, 'sid', process.pid)!;
        expect(context.turnId).toBe(first);
        recordBridgeReplyMarker({ dataDir: dir, ...context, sentAtMs: base + 90,
          content: 'Delivered answer', responseKind: 'final', deliveryKind: 'current_session_send' });
        // A successful final advances the disk marker before the native
        // completion arrives, exactly where stale type-ahead used to survive.
        advanceAncestorSessionTurn(dir, process.pid, context.turnId);
        queue.ingest([{ uuid: `final-${execution}`, kind: 'assistant_final', text: '',
          timestampMs: base + 100, sourceSessionId: 'provider', sourceTurnId: `native-${execution}` }]);
        const [ready] = queue.drainEmittable();
        const receipts = readFileSync(join(dir, 'turn-sends', 'sid.jsonl'), 'utf8')
          .trim().split('\n').map(line => JSON.parse(line));
        const input = bridgeGateInputForTurn('sid', ready, {
          markTimeMs: ready.markTimeMs, isLocal: ready.isLocal,
          finalText: ready.finalText, terminalStatus: ready.terminalStatus,
        });
        expect(structuredFallbackKind(input, undefined, receipts, false, true)).toBe('none');
        h.retireStructuredTurnAttribution([...(ready.supersededTurns ?? []), ready]);
        expect(h.currentBotmuxTurnId).toBeUndefined();
        expect(h.queuedTypeAheadTurns).toEqual([]);
        expect(h.pendingStructuredCaptureRetirement).toBeUndefined();
        expect(resolveSessionContext(dir, 'sid', process.pid)?.turnId).toBeUndefined();
        expect(queue.size()).toBe(0);
        for (let i = 0; i < count; i++) {
          expect(h.retiredTurnIds.has(`execution-${execution}-input-${i}`)).toBe(true);
        }
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps type-ahead context until an already-started native successor ends', () => {
    const h = harness();
    h.currentBotmuxTurnId = 'first';
    h.codexBridgeQueue.peek = () => [{ turnId: 'extra', started: true }];
    h.retireStructuredTurnAttribution([{ turnId: 'first' }]);
    expect(h.currentBotmuxTurnId).toBe('first');
    expect(h.pendingStructuredCaptureRetirement).toEqual({ turnId: 'first', dispatchAttempt: undefined });
    h.codexBridgeQueue.peek = () => [];
    h.retireStructuredTurnAttribution([{ turnId: 'extra' }]);
    expect(h.currentBotmuxTurnId).toBeUndefined();
    expect(h.pendingStructuredCaptureRetirement).toBeUndefined();
    expect(h.queuedTypeAheadTurns).toEqual([{ turnId: 'next' }]);
  });

  it('does not clear a fresh turn when an older deferred retirement completes', () => {
    const h = harness();
    h.currentBotmuxTurnId = 'first';
    h.currentBotmuxDispatchAttempt = 2;
    h.pendingStructuredCaptureRetirement = { turnId: 'first', dispatchAttempt: 1 };
    h.writeCliPidMarker = vi.fn();
    h.retireStructuredTurnAttribution([{ turnId: 'extra' }]);
    expect(h.currentBotmuxTurnId).toBe('first');
    expect(h.currentBotmuxDispatchAttempt).toBe(2);
    expect(h.pendingStructuredCaptureRetirement).toBeUndefined();
  });

  it('removes stale on-disk queue entries before they can be adopted again', () => {
    const dir = mkdtempSync(join(tmpdir(), 'retired-marker-'));
    try {
      const h = harness();
      const marker = join(dir, 'marker');
      writeFileSync(marker, JSON.stringify({ sessionId: 'sid', turnId: 'first',
        queuedTurns: [{ turnId: 'extra' }, { turnId: 'next' }] }));
      Object.assign(h, {
        sessionId: 'sid', cliPidMarker: marker, rpcEnginePidMarker: undefined,
        existsSync, readFileSync, basename, atomicWriteFileSync,
        readProcessStartIdentity: () => undefined, publishActiveTurn: vi.fn(),
        markerIdentityTurnId: loadWorkerFunction('markerIdentityTurnId', { isValidMarkerIdentityTurnId }),
        activeTurnAuthority: { snapshot: () => undefined }, sandboxRelayCapability: null,
        withPidMarkerLock: (_path: string, fn: () => void) => fn(), log: vi.fn(),
        adoptInitialActiveTurn: vi.fn(), adoptDisplacedActiveTurn: vi.fn(),
        emittedTurnTerminals: new TurnTerminalDeduper(),
      });
      for (const name of ['turnTerminalEmitted', 'dropQueuedTurnRecord', 'retireTerminatedMarkerTurn', 'markerQueuedTurnStillLive']) {
        h[name] = loadWorkerFunction(name, h);
      }
      h.activeAuthorityMatchesMarker = loadWorkerFunction('activeAuthorityMatchesMarker', h);
      h.writeCliPidMarker = loadWorkerFunction('writeCliPidMarker', h);
      h.retireStructuredTurnAttribution([{ turnId: 'first' }, { turnId: 'extra' }]);
      const saved = JSON.parse(readFileSync(marker, 'utf8'));
      expect(saved.turnId).toBeNull();
      expect(saved.queuedTurns).toEqual([{ turnId: 'next' }]);
      expect(h.adoptInitialActiveTurn).not.toHaveBeenCalled();
      expect(h.adoptDisplacedActiveTurn).not.toHaveBeenCalled();
      expect(h.log).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('clears a completed host and its merged inputs while preserving a later queued input', () => {
    const h = harness();
    h.retireStructuredTurnAttribution([{ turnId: 'first' }, { turnId: 'extra' }]);
    expect(h.currentBotmuxTurnId).toBeUndefined();
    expect(h.currentBotmuxCallerOpenId).toBeUndefined();
    expect(h.queuedTypeAheadTurns).toEqual([{ turnId: 'next' }]);
    expect([...h.retiredTurnIds]).toEqual(['first', 'extra']);
    expect(h.writeCliPidMarker).toHaveBeenCalledOnce();
    expect(h.turnExecutionClock.forget.mock.calls).toEqual([
      ['first', undefined], ['extra', undefined],
    ]);
    expect(h.releaseActiveTurnAuthority.mock.calls).toEqual([
      ['structured_turn_retired', { turnId: 'first' }],
      ['structured_turn_retired', { turnId: 'extra' }],
    ]);
  });

  it('does not retire a newer execution attempt or its caller', () => {
    const h = harness();
    h.currentBotmuxTurnId = 'first'; h.currentBotmuxDispatchAttempt = 2;
    h.queuedTypeAheadTurns = [{ turnId: 'first', dispatchAttempt: 1 }, { turnId: 'extra' }];
    h.writeCliPidMarker = vi.fn();
    h.retireStructuredTurnAttribution([{ turnId: 'first', dispatchAttempt: 1 }]);
    expect(h.currentBotmuxTurnId).toBe('first');
    expect(h.currentBotmuxDispatchAttempt).toBe(2);
    expect(h.currentBotmuxCallerOpenId).toBe('caller');
    expect(h.retiredTurnIds.has('first')).toBe(false);
    expect(h.queuedTypeAheadTurns).toEqual([{ turnId: 'extra' }]);
  });

  it('retires superseded send attribution after the single native terminal', () => {
    const h = harness();
    const extra: CodexPendingTurn = { turnId: 'extra', started: true, finalText: 'answer',
      supersededTurns: [{ turnId: 'first' }], markTimeMs: 200 };
    Object.assign(h, {
      sessionId: 'sid', bridgeGateInputForTurn: (_sid: unknown, _turn: unknown, gate: unknown) => gate,
      codexBridgeQueue: { drainEmittable: () => [extra], peek: () => [] },
      checkpointCodexAdoptRecovery: vi.fn(), checkpointStructuredBridgeRecovery: vi.fn(),
      // Ordinary structured terminals are not owned by quota recovery.
      recoverTraexQuotaTurn: () => false,
      armPostTerminalInputFence: vi.fn(), lastInitConfig: { adoptMode: false },
      isExistingAppServerSharedBridge: () => false, readSendMarkers: () => [],
      zeroPromptTerminalSync: () => false,
      structuredBridgeIs: () => false, structuredFallbackKind: () => 'none',
      replyDeliveryMode: () => 'explicit', bridgeTurnOutcome: () => 'completed',
      notifyExplicitRepliesObserved: vi.fn(), attributableExplicitReplyMarkersForTurnWindow: () => [],
      usageLimitTracker: { noteTurnCompleted: vi.fn() },
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(), emitTurnTerminal: vi.fn(),
    });
    loadWorkerFunction('emitReadyCodexTurns', h)();
    expect(h.notifyExplicitRepliesObserved).toHaveBeenCalledTimes(1);
    expect(h.emitTurnTerminal.mock.calls.map((args: any[]) => args[0])).toEqual(['extra']);
    expect(h.queuedTypeAheadTurns).toEqual([{ turnId: 'next' }]);
    expect(h.currentBotmuxTurnId).toBeUndefined();
  });
});

describe('structured bridge terminal delivery', () => {
  const gateway = { BOTMUX_CORE_ONLY: '1', BOTMUX_NATIVE_GATEWAY_CORE: '1' };
  const optedIn = () => gatewayMergedTurnsEnabled({ ...gateway, [NATIVE_GATEWAY_MERGED_TURNS_ENV]: '1' });

  function emitOne(turn: CodexPendingTurn | CodexBridgeQueue, overrides: Record<string, unknown> = {}) {
    const scope: Record<string, any> = {
      sessionId: 'sid', universalOutputHandoff: false,
      bridgeGateInputForTurn: (_sid: unknown, _turn: unknown, gate: unknown) => gate,
      codexBridgeQueue: turn instanceof CodexBridgeQueue ? turn
        : { drainEmittable: () => [turn], peek: () => [], restoreDrained: vi.fn() },
      checkpointCodexAdoptRecovery: vi.fn(), checkpointStructuredBridgeRecovery: vi.fn(),
      recoverTraexQuotaTurn: () => false,
      armPostTerminalInputFence: vi.fn(), lastInitConfig: { adoptMode: false },
      isExistingAppServerSharedBridge: () => false, readSendMarkers: () => [],
      zeroPromptTerminalSync: () => false,
      structuredBridgeIs: () => false, structuredFallbackKind: () => 'none',
      replyDeliveryMode: () => 'explicit', bridgeTurnOutcome: () => 'completed',
      notifyExplicitRepliesObserved: vi.fn(), attributableExplicitReplyMarkersForTurnWindow: () => [],
      attributableBridgeReplyMarkers: () => [],
      usageLimitTracker: { noteTurnCompleted: vi.fn() },
      releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(),
      retireRpcLifecycleFromStructuredTerminal: vi.fn(), emitTurnTerminal: vi.fn(),
      retireStructuredTurnAttribution: vi.fn(), send: vi.fn(), log: vi.fn(),
      ...overrides,
    };
    loadWorkerFunction('emitReadyCodexTurns', scope)();
    return scope.emitTurnTerminal.mock.calls as unknown[][];
  }

  function mergedGatewayTurn(finalText: string, overrides: Record<string, unknown> = {}) {
    const queue = new CodexBridgeQueue(() => 5_000);
    const dir = mkdtempSync(join(tmpdir(), 'codex-gateway-steer-'));
    try {
      const path = join(dir, 'rollout.jsonl');
      const rows = ['trg_1', 'trg_2', 'trg_3', 'trg_4'].map((id, index) => {
        const time = 1_000 + index * 10;
        queue.mark(id, id, time);
        return { timestamp: new Date(time + 1), type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: id }] } };
      });
      writeFileSync(path, [
        { timestamp: new Date(1_000), type: 'event_msg', payload: { type: 'task_started', turn_id: 'execution' } },
        ...rows,
        { timestamp: new Date(2_000), type: 'event_msg',
          payload: { type: 'task_complete', turn_id: 'execution', last_agent_message: finalText } },
      ].map(row => JSON.stringify(row)).join('\n') + '\n');
      queue.ingest(drainCodexRollout(path, 0).events);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const send = vi.fn();
    const terminals = emitOne(queue, {
      lastInitConfig: { cliId: 'codex', apiOnly: true, chatId: 'http_async_fixture' },
      gatewayMergedTurnsEnabled: optedIn, codexRpcEngine: undefined, send,
      bridgeGateInputForTurn, bridgePostText, hasDeliveredFinalBridgeMarker,
      shouldSuppressStructuredFallback, structuredFallbackKind, deliveredFinalFailureNoticeSuppressed: () => false,
      ...overrides,
    });
    return { terminals, send };
  }

  it.each(['one answer', 'BOTMUX_NOTHING_TO_SEND', ''])('closes each folded Codex gateway trigger once for %j', final => {
    const { terminals, send } = mergedGatewayTurn(final, {
      readSendMarkers: () => final ? [] : [{
        sessionId: 'sid', turnId: 'trg_1', responseKind: 'final', deliveryKind: 'current_session_send',
        messageId: 'posted', sentAtMs: 1_900, attachmentsExpected: 0,
      }],
    });
    if (final === 'one answer') {
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        type: 'final_output', turnId: 'trg_4', content: final,
        gatewayMergedTurnIds: ['trg_1', 'trg_2', 'trg_3'],
      }));
    } else {
      expect(send).not.toHaveBeenCalled();
      expect(terminals[0][4]).toBe(final ? 'nothing_to_send' : 'explicit_final_delivered');
    }
    expect(terminals[0][0]).toBe('trg_4');
    expect(terminals[0][11]).toMatchObject({ absorbedTurnIds: ['trg_1', 'trg_2', 'trg_3'] });
    expect(terminals.slice(1).map(args => [args[0], args[1], args[11]])).toEqual(
      ['trg_1', 'trg_2', 'trg_3'].map(id => [id, 'completed', {
        absorbedIntoTurnId: 'trg_4', absorbedCoverage: 'host_execution',
      }]));
  });

  it('keeps the single terminal for a gateway without opt-in and for a standalone core', () => {
    for (const env of [gateway, { BOTMUX_CORE_ONLY: '1', [NATIVE_GATEWAY_MERGED_TURNS_ENV]: '1' }]) {
      const { terminals, send } = mergedGatewayTurn('one answer', {
        gatewayMergedTurnsEnabled: () => gatewayMergedTurnsEnabled(env),
      });
      expect(terminals.map(args => args[0])).toEqual(['trg_4']);
      const messages = send.mock.calls.map(([msg]) => msg);
      const finals = messages.filter(msg => msg.type === 'final_output');
      expect(finals).toEqual([expect.objectContaining({ turnId: 'trg_4', content: 'one answer' })]);
      expect(finals[0].gatewayMergedTurnIds).toBeUndefined();
      expect(messages.filter(msg => msg.type === 'turn_input_superseded')).toEqual(
        ['trg_1', 'trg_2', 'trg_3'].map(turnId => ({
          type: 'turn_input_superseded',
          turnId,
          reason: 'bridge_head_of_line_dropped',
        })),
      );
    }
  });

  it('propagates an unsuccessful native execution to all folded gateway triggers', () => {
    const send = vi.fn();
    const terminals = emitOne({
      turnId: 'trg_failed', steeredMidTurn: true, sourceTurnId: 'execution', started: true,
      supersededTurns: [{ turnId: 'trg_old' }, { turnId: 'trg_retry', dispatchAttempt: 2 }, { turnId: 'local-other' }],
      terminalStatus: 'failed', terminalErrorSummary: 'provider failed', terminalErrorCode: 'provider_error',
      finalText: '', markTimeMs: 200,
    }, {
      lastInitConfig: { cliId: 'codex', apiOnly: true, chatId: 'http_async_fixture' },
      gatewayMergedTurnsEnabled: optedIn, codexRpcEngine: undefined, hasDeliveredFinalBridgeMarker,
      send, structuredFallbackKind: () => 'failed', shouldSuppressStructuredFallback: () => false,
      failedBridgeFailureText: () => 'failure', composeFailedBridgeFallbackContent: () => 'failure',
      deliveredFinalFailureNoticeSuppressed: () => false, bridgePostText,
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      turnId: 'trg_failed', turnFailed: true, gatewayMergedTurnIds: ['trg_old'],
    }));
    expect(terminals[0][11]).toMatchObject({ absorbedTurnIds: ['trg_old'] });
    expect(terminals.map(args => [args[0], args[1], args[2], args[7]])).toEqual([
      ['trg_failed', 'failed', 'provider_error', 'provider failed'],
      ['trg_old', 'failed', 'provider_error', 'provider failed'],
    ]);
  });

  it('keeps the structured mark through a failed v2 handoff and clears it only after retry succeeds', () => {
    const dir = mkdtempSync(join(tmpdir(), 'structured-handoff-'));
    try {
      const path = join(dir, 'sid.json.structured');
      const queue = new CodexBridgeQueue(() => 1_000);
      const checkpoint = () => checkpointCodexAdoptTurns(path, join(dir, 'transcript.jsonl'), queue);
      const persistedIds = () => readBridgeTurnJournal(path).map(entry => entry.turnId);
      queue.mark('om_final', 'question', 1_000);
      checkpoint();
      queue.ingest([
        { uuid: 'u', kind: 'user', text: 'question', timestampMs: 1_001 },
        { uuid: 'a', kind: 'assistant_final', text: 'answer', timestampMs: 1_002 },
      ]);
      const send = vi.fn((message: unknown) => {
        expect(message).toMatchObject({ type: 'final_output', turnId: 'om_final', content: 'answer' });
        expect(persistedIds()).toEqual(['om_final']);
        if (send.mock.calls.length === 1) throw new Error('handoff failed');
      });
      const emit = () => emitOne(queue, {
        lastInitConfig: { finalOutputHandoff: { version: 2 } }, universalOutputHandoff: {},
        checkpointStructuredBridgeRecovery: checkpoint,
        send, structuredFallbackKind: () => 'final', shouldSuppressStructuredFallback: () => false,
        bridgePostText: (text: string) => text, deliveredFinalFailureNoticeSuppressed: () => false,
      });
      expect(emit).toThrow('handoff failed');
      expect(queue.peek()).toMatchObject([{ turnId: 'om_final', finalText: 'answer' }]);
      expect(persistedIds()).toEqual(['om_final']);
      emit();
      expect(send).toHaveBeenCalledTimes(2);
      expect(queue.peek()).toEqual([]);
      expect(persistedIds()).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('hands an admitted native answer to the durable path even when the legacy marker gate would suppress it', () => {
    const send = vi.fn();
    const body = '检查已完成。\n\n1. 仓库身份一致。\n2. 本地和云端均为 v3。';
    emitOne({ turnId: 'om_final', started: true, finalText: body, markTimeMs: 200 }, {
      send, frozenImReplyTurn: () => true, structuredFallbackKind: () => 'final',
      shouldSuppressStructuredFallback: () => true, bridgePostText: (text: string) => text,
      deliveredFinalFailureNoticeSuppressed: () => false,
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'final_output', content: body, turnId: 'om_final' }));
  });

  it('failed with a summary: the summary is the terminal\'s error text (its 8th argument)', () => {
    const calls = emitOne({ turnId: 'om_failed', started: true, finalText: '', markTimeMs: 200,
      terminalStatus: 'failed', terminalErrorCode: 'provider_server_error', terminalErrorSummary: 'upstream 502 from the gateway' });
    expect(calls).toEqual([['om_failed', 'failed', 'provider_server_error', undefined, undefined, undefined, undefined, 'upstream 502 from the gateway']]);
  });

  it.each([
    ['completed', { terminalStatus: 'completed' as const, terminalErrorSummary: 'not an error' }],
    ['failed without a summary', { terminalStatus: 'failed' as const, terminalErrorCode: 'provider_server_error' }],
  ])('%s: the terminal is emitted as before, with no error text', (_name, fields) => {
    const calls = emitOne({ turnId: 'om_x', started: true, finalText: 'answer', markTimeMs: 200, ...fields });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.length).toBeLessThanOrEqual(5);
    expect(calls[0]![7]).toBeUndefined();
  });
});
