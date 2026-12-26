/**
 * native_input_consumed covers shared group background, so it may only be sent
 * where the CLI itself evidenced this exact input. Executes the worker's real
 * Claude transcript boundary (helpers/worker-function-harness.ts). Ordinary IM
 * receipt / queue-head ordering during init is executed against a real worker
 * in worker-ordinary-im-init-concurrency.integration.test.ts.
 */
import { basename, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { createQueuedActivationReceiptObserver } from '../src/services/queued-activation-receipts.js';
import { isAuthoritativeStructuredTranscriptTurn } from '../src/services/submit-confirmation.js';
import { BridgeTurnQueue, type BridgePendingTurn, type BridgeTurnStartEvidence } from '../src/services/bridge-turn-queue.js';
import type { TranscriptEvent } from '../src/services/claude-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { beginDelivery, deliveryRows, observeDelivery } from '../src/core/message-delivery.js';
import type { DaemonSession } from '../src/core/types.js';
import type { WorkerToDaemon } from '../src/types.js';
import {
  readSessionTurns,
  recordSessionTurnInput,
  stageSessionTurnInbound,
  updateSessionTurnNativeAnchor,
} from '../src/services/session-turns.js';

type Notify = (
  turn: { turnId: string; userUuid?: string; isLocal?: boolean; isScheduled?: boolean },
  evidence: { fullContentMatch: boolean; sourceJsonlPath?: string },
) => void;

it('records the exact pending Codex successor even if the previous terminal shares its drain', () => {
  const queue = new CodexBridgeQueue(() => 1000);
  const receipt = vi.fn();
  const scope = {
    startupNativeInputSeen:false, sessionId:'session', cliSpawnGeneration:1,
    currentBotmuxTurnId:'A', currentBotmuxDispatchAttempt:1,
    lastInitConfig:{cliId:'codex',internalParentWaitEnabled:true}, codexRpcEngine:undefined,
    inputDeliveryObservedCliSessionId:'native', codexBridgeRolloutPath:'rollout', codexBridgeQueue:queue,
    nativeSessionForkPending:()=>false, turnTerminalEmitted:()=>false,
    inflightInputs:{onTurnStarted:vi.fn()}, queuedActivationReceipts:{},
    isAuthoritativeStructuredTranscriptTurn, inputDeliveryEvidence:{observeAuthoritativeReceipt:vi.fn()},
    acknowledgeNativeInputConsumed:receipt,
  };
  const observe = loadWorkerFunction<(turn:any, evidence:any)=>void>('observeAuthoritativeStructuredTurnStart',scope);
  queue.setTurnStartObserver(observe);
  queue.mark('A','first input',0,1);
  queue.mark('B','second input',1,2);
  const a = {sourceSessionId:'native',sourceTurnId:'native-a'};
  const b = {sourceSessionId:'native',sourceTurnId:'native-b'};
  queue.ingest([{...a,uuid:'ua',timestampMs:10,kind:'user',text:'first input'}]);
  queue.ingest([
    {...a,uuid:'fa',timestampMs:20,kind:'assistant_final',text:'first result'},
    {...b,uuid:'sb',timestampMs:30,kind:'turn_started',text:''},
    {...b,uuid:'ub',timestampMs:40,kind:'user',text:'second input'},
  ]);
  expect(queue.drainEmittable().map(t=>t.turnId)).toEqual(['A']);
  expect(receipt.mock.calls).toEqual([
    ['A','codex_history_match','native','native-a',1],
    ['B','codex_history_match','native','native-b',2],
  ]);
  const successor = queue.peek()[0]!;
  observe({...successor},{exactUserInputMatch:true});
  scope.currentBotmuxTurnId='B';
  observe(successor,{exactUserInputMatch:true}); // attempt 1 cannot claim attempt 2
  scope.currentBotmuxDispatchAttempt=2;
  scope.turnTerminalEmitted=()=>true;
  observe(successor,{exactUserInputMatch:true});
  expect(receipt).toHaveBeenCalledTimes(2);
});

describe('Antigravity transcript turn consumption receipt', () => {
  function harness(overrides: Record<string, unknown> = {}) {
    const scope: Record<string, any> = {
      startupNativeInputSeen: false, sessionId: 'session', cliSpawnGeneration: 1,
      lastInitConfig: { cliId: 'antigravity', adoptMode: false },
      inputDeliveryObservedCliSessionId: 'native-current',
      codexBridgeRolloutPath: 'transcript',
      antigravityBridgeReceiptBindingIsAuthoritative: () => true,
      inflightInputs: { onTurnStarted: vi.fn() }, queuedActivationReceipts: {},
      isAuthoritativeStructuredTranscriptTurn,
      inputDeliveryEvidence: { observeAuthoritativeReceipt: vi.fn() },
      acknowledgeNativeInputConsumed: vi.fn(), ...overrides,
    };
    return { scope, observe: loadWorkerFunction<(turn: any, evidence: any) => void>('observeAuthoritativeStructuredTurnStart', scope) };
  }

  it('acknowledges a fully matched live native user record even while the previous turn owns capture', () => {
    const h = harness();
    h.observe({ turnId: 'om_next', dispatchAttempt: 2, userUuid: 'transcript:100', started: true,
      exactUserInputMatch: true }, { exactUserInputMatch: true });
    expect(h.scope.acknowledgeNativeInputConsumed).toHaveBeenCalledExactlyOnceWith(
      'om_next', 'antigravity_transcript_user_input', 'native-current', 'transcript:100', 2,
    );
  });

  it('acknowledges a generation-qualified record after transcript re-anchoring', () => {
    const h = harness();
    const userUuid = 'transcript#antigravity-generation-2:100';
    h.observe({ turnId: 'om_reanchored', dispatchAttempt: 2, userUuid, started: true,
      exactUserInputMatch: true }, { exactUserInputMatch: true });
    expect(h.scope.acknowledgeNativeInputConsumed).toHaveBeenCalledExactlyOnceWith(
      'om_reanchored', 'antigravity_transcript_user_input', 'native-current', userUuid, 2,
    );
  });

  it('withholds consumption while the attached path lacks authoritative identity', () => {
    const h = harness({ antigravityBridgeReceiptBindingIsAuthoritative: () => false });
    h.observe({ turnId: 'om_next', dispatchAttempt: 2, userUuid: 'transcript:100', started: true,
      exactUserInputMatch: true }, { exactUserInputMatch: true });
    expect(h.scope.acknowledgeNativeInputConsumed).not.toHaveBeenCalled();
  });

  it.each([
    [{ started: true, exactUserInputMatch: false }, {}],
    [{ started: true, exactUserInputMatch: true, sourceSessionId: 'foreign' }, {}],
    [{ started: true, exactUserInputMatch: true, isLocal: true }, {}],
    [{ started: true, exactUserInputMatch: true, restoredFromJournal: true }, {}],
    [{ started: true, exactUserInputMatch: true, userUuid: 'retired:100' }, {}],
    [{ started: true, exactUserInputMatch: true }, { lastInitConfig: { cliId: 'antigravity', adoptMode: true } }],
    [{ started: true, exactUserInputMatch: true }, { lastInitConfig: { cliId: 'codex' } }],
  ])('does not acknowledge unowned, historical or other-CLI evidence (%j)', (turn, overrides) => {
    const h = harness(overrides);
    h.observe({ turnId: 'om_next', ...turn }, { exactUserInputMatch: turn.exactUserInputMatch });
    expect(h.scope.acknowledgeNativeInputConsumed).not.toHaveBeenCalled();
  });
});

function claudeTranscriptHarness(overrides: Record<string, unknown> = {}) {
  const acknowledgeNativeInputConsumed = vi.fn();
  const scope: Record<string, unknown> = {
    cliAdapter: { claudeDataDir: '/home/u/.claude' },
    lastInitConfig: { cliSessionId: 'configured-session', adoptMode: false },
    basename,
    acknowledgeNativeInputConsumed,
    ...overrides,
  };
  const notify = loadWorkerFunction<Notify>('notifyNativeTranscriptConsumedLarkTurn', scope);
  return { notify, acknowledgeNativeInputConsumed };
}

const transcript = '/home/u/.claude/projects/p/0f3c1d2e-aaaa-bbbb-cccc-1234567890ab.jsonl';

describe('Claude transcript native input consumption receipt', () => {
  it('acknowledges a full transcript match with the transcript-derived native session id', () => {
    const h = claudeTranscriptHarness();
    h.notify({ turnId: 'om_turn' }, { fullContentMatch: true, sourceJsonlPath: transcript });
    expect(h.acknowledgeNativeInputConsumed).toHaveBeenCalledExactlyOnceWith(
      'om_turn', 'claude_transcript_user_record', '0f3c1d2e-aaaa-bbbb-cccc-1234567890ab',
    );
  });

  it('forwards userUuid as the native turn anchor when present', () => {
    const h = claudeTranscriptHarness();
    h.notify({ turnId: 'om_turn', userUuid: 'user-uuid-1' }, { fullContentMatch: true, sourceJsonlPath: transcript });
    expect(h.acknowledgeNativeInputConsumed).toHaveBeenCalledExactlyOnceWith(
      'om_turn', 'claude_transcript_user_record', '0f3c1d2e-aaaa-bbbb-cccc-1234567890ab', 'user-uuid-1',
    );
  });

  it('forwards nativeTurnId as the native turn anchor for regular Claude Lark turns', () => {
    const h = claudeTranscriptHarness();
    h.notify({ turnId: 'om_turn', nativeTurnId: 'claude-u-123', dispatchAttempt: 1 }, { fullContentMatch: true, sourceJsonlPath: transcript });
    expect(h.acknowledgeNativeInputConsumed).toHaveBeenCalledExactlyOnceWith(
      'om_turn', 'claude_transcript_user_record', '0f3c1d2e-aaaa-bbbb-cccc-1234567890ab', 'claude-u-123', 1,
    );
  });

  it('never acknowledges partial matches, local or scheduled turns, adopted or non-Claude sessions', () => {
    const cases: Array<[Parameters<Notify>, Record<string, unknown>]> = [
      [[{ turnId: 'om_partial' }, { fullContentMatch: false, sourceJsonlPath: transcript }], {}],
      [[{ turnId: 'om_local', isLocal: true }, { fullContentMatch: true, sourceJsonlPath: transcript }], {}],
      [[{ turnId: 'om_scheduled', isScheduled: true }, { fullContentMatch: true, sourceJsonlPath: transcript }], {}],
      [[{ turnId: 'om_adopted' }, { fullContentMatch: true, sourceJsonlPath: transcript }],
        { lastInitConfig: { cliSessionId: 'adopted', adoptMode: true } }],
      [[{ turnId: 'om_codex' }, { fullContentMatch: true, sourceJsonlPath: transcript }], { cliAdapter: {} }],
    ];
    for (const [args, overrides] of cases) {
      const h = claudeTranscriptHarness(overrides);
      h.notify(...args);
      expect(h.acknowledgeNativeInputConsumed, args[0].turnId).not.toHaveBeenCalled();
    }
  });
});

it('projects a human fold into a running Monitor wake as accepted without changing reply absorption', () => {
  const ds = {
    session: { cliId: 'claude-code', sessionId: 's', workerGeneration: 1 },
    chatId: 'oc_chat', chatType: 'p2p', lastScreenStatus: 'working', workerGeneration: 1,
    streamCardReplyTargetKey: 'plain:oc_chat',
    captureIdentity: { workerGeneration: 1, revision: 1, turnId: 'om_t1' },
  } as DaemonSession;
  const receipts: Array<Extract<WorkerToDaemon, { type: 'native_input_consumed' }>> = [];
  const scope: Record<string, unknown> = {
    cliAdapter: { claudeDataDir: '/home/u/.claude' },
    lastInitConfig: { cliSessionId: 'configured-session', adoptMode: false },
    basename,
    queuedTypeAheadTurns: [], writeCliPidMarker: vi.fn(), scheduleConsumedQueuedTurnAdvance: vi.fn(),
    markReplyInputConsumed: vi.fn(), inflightInputs: { onTurnStarted: vi.fn() }, lastWrittenCliInput: undefined,
    send: (message: WorkerToDaemon) => {
      if (message.type !== 'native_input_consumed') return;
      receipts.push(message);
      observeDelivery(ds, message);
    },
  };
  scope.acknowledgeNativeInputConsumed = loadWorkerFunction<(id: string, proof: string) => void>(
    'acknowledgeNativeInputConsumed', scope,
  );
  const notify = loadWorkerFunction<(turn: BridgePendingTurn, evidence: BridgeTurnStartEvidence) => void>(
    'notifyNativeTranscriptConsumedLarkTurn', scope,
  );
  const queue = new BridgeTurnQueue(undefined, undefined, notify);
  const sourceJsonlPath = '/home/u/.claude/projects/p/0f3c1d2e-aaaa-bbbb-cccc-1234567890ab.jsonl';
  const base = 1_700_000_000_000;
  const timestamp = (offset: number) => new Date(base + offset).toISOString();
  const user = (uuid: string, offset: number, content: string): TranscriptEvent => ({
    type: 'user', uuid, timestamp: timestamp(offset), isSidechain: false, promptSource: 'user',
    message: { role: 'user', content },
  } as TranscriptEvent);
  const text = (uuid: string, offset: number, value: string, stopReason = 'end_turn'): TranscriptEvent => ({
    type: 'assistant', uuid, timestamp: timestamp(offset), isSidechain: false,
    message: { role: 'assistant', stop_reason: stopReason, content: [{ type: 'text', text: value }] },
  } as TranscriptEvent);
  const duration = (uuid: string, offset: number): TranscriptEvent => ({
    type: 'system', subtype: 'turn_duration', uuid, timestamp: timestamp(offset),
  } as TranscriptEvent);

  queue.mark('om_t1', '盯 CI', base, '盯 CI', 1);
  queue.ingest([
    user('u1', 100, '盯 CI'),
    {
      type: 'user', uuid: 'ack-m1', timestamp: timestamp(200), isSidechain: false,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-m1', content: 'Monitor started' }] },
      toolUseResult: { taskId: 'm1', timeoutMs: 1_800_000, persistent: false },
    } as TranscriptEvent,
    text('a1', 300, '开始盯'), duration('d1', 400),
  ], sourceJsonlPath);
  queue.drainEmittable({ explicitTerminalOnly: true });

  beginDelivery(ds, {
    type: 'message', turnId: 'om_t2', content: '帮我看下 package.json', dispatchAttempt: 1,
  }, 'plain:oc_chat', '帮我看下 package.json');
  queue.mark('om_t2', '帮我看下 package.json', base + 5_050, '帮我看下 package.json', 1);
  queue.ingest([
    {
      type: 'user', uuid: 'n1', timestamp: timestamp(5_000), isSidechain: false,
      promptSource: 'system', turnOrigin: 'task_notification',
      message: { role: 'user', content: '<task-notification>\n<task-id>m1</task-id>\n<result>tick</result>\n</task-notification>' },
    } as TranscriptEvent,
    text('a-w1', 5_100, '检查中', 'tool_use'),
    {
      type: 'attachment', uuid: 'att-t2', timestamp: timestamp(5_200), renderedRole: 'system',
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '帮我看下 package.json' },
    } as unknown as TranscriptEvent,
    text('a-t2', 5_300, 'package.json 名称是 botmux'), duration('d-end', 5_400),
  ], sourceJsonlPath);

  const humanTurn = queue.peek().find(turn => turn.turnId === 'om_t2');
  const receipt = receipts.find(item => item.turnId === 'om_t2');
  expect(humanTurn?.started).toBe(true);
  expect(humanTurn?.absorbedIntoTurnId).toBeUndefined();
  expect(receipt?.proofKind).toBe('claude_transcript_user_record');
  expect(receipt?.absorbedIntoTurnId).toBeUndefined();
  expect(deliveryRows(ds)?.[0]?.state).toBe('acceptedInTurn');
});

describe('consumed input updates addressing without advancing execution', () => {
  it('publishes only a consumed queued input and preserves every final obligation', () => {
    const queue = [{ turnId: 'om_b' }, { turnId: 'om_c' }];
    const snapshots: unknown[] = [];
    const scope: Record<string, unknown> = {
      queuedTypeAheadTurns: queue,
      writeCliPidMarker: () => snapshots.push(structuredClone(queue)),
      scheduleConsumedQueuedTurnAdvance: vi.fn(),
      inflightInputs: { onTurnStarted: vi.fn() },
      lastWrittenCliInput: undefined,
      send: vi.fn(),
    };
    scope.markReplyInputConsumed = loadWorkerFunction('markReplyInputConsumed', scope);
    const acknowledge = loadWorkerFunction<(id: string, proof: string) => void>('acknowledgeNativeInputConsumed', scope);
    acknowledge('om_b', 'claude_transcript_user_record');
    expect(snapshots).toEqual([[{ turnId: 'om_b', inputConsumed: true }, { turnId: 'om_c' }]]);
    acknowledge('om_b', 'claude_transcript_user_record');
    acknowledge('om_missing', 'codex_history_match');
    expect(snapshots).toHaveLength(1);
    acknowledge('om_c', 'codex_history_match');
    expect(snapshots).toHaveLength(2);
    expect(queue.map(t => t.turnId)).toEqual(['om_b', 'om_c']);
  });
});

describe('queued activation structured turn receipt', () => {
  async function expectDeferredReceipt(
    result: { submitted: boolean; cliSessionId?: string; unprovenCliSessionId?: string },
    expectedSessionId: string | undefined,
    allowFallback: boolean,
  ) {
    vi.useFakeTimers();
    const receipts = createQueuedActivationReceiptObserver(20);
    const recordStructuredInput = vi.fn();
    const acknowledgeQueuedActivation = vi.fn();
    const scope: Record<string, unknown> = {
      backend: {}, cliSpawnGeneration: 1, cliRestartInProgress: false,
      queuedActivationReceipts: receipts,
      recordStructuredInput,
      persistCliSessionId: vi.fn(),
      codexBridgeFallbackActive: () => false,
      syncFreshCodexNativeSessionTitle: vi.fn(),
      queuePostSubmitNativeSessionTitle: vi.fn(),
      acknowledgeQueuedActivation,
    };
    const observe = loadWorkerFunction<(
      item: { turnId: string; queuedActivationToken: string; structuredSourceTurnIds: string[] },
      recheck: () => typeof result,
      submittedText: string,
    ) => void>('observeQueuedActivationReceipt', scope);
    try {
      observe({
        turnId: 'om_new', queuedActivationToken: 'activation-token',
        structuredSourceTurnIds: ['om_old', 'om_new'],
      }, () => result, 'prepared\r\ninput');
      await vi.advanceTimersByTimeAsync(20);
      expect(recordStructuredInput).toHaveBeenCalledExactlyOnceWith(
        'om_new', 'prepared\r\ninput', ['om_old', 'om_new'], expectedSessionId, allowFallback,
      );
      expect(acknowledgeQueuedActivation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        turnId: 'om_new', queuedActivationToken: 'activation-token',
      }));
    } finally {
      receipts.clear();
      vi.useRealTimers();
    }
  }

  it('records the exact prepared input when the independent receipt watcher confirms', async () => {
    await expectDeferredReceipt({ submitted: true, cliSessionId: 'native-thread' }, 'native-thread', true);
  });

  it('does not inherit an old native session for an unproven deferred candidate', async () => {
    await expectDeferredReceipt({ submitted: true, unprovenCliSessionId: 'candidate-new-thread' }, undefined, false);
  });
});

describe('structured input native session fallback', () => {
  it('keeps an unproven deferred input unbound until owned proof arrives', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-deferred-native-anchor-'));
    const previousDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dataDir;
    const sessionId = 'fixture-session';
    try {
      for (const turnId of ['om_default', 'om_unproven']) {
        stageSessionTurnInbound(dataDir, sessionId, turnId, {
          via: 'lark', messageId: turnId, text: turnId, placement: { kind: 'chat' },
        });
      }
      const scope: Record<string, unknown> = {
        sessionId,
        lastInitConfig: { cliId: 'codex', cliSessionId: 'old-native-thread' },
        lastSpawnEffectiveCliSessionId: undefined,
        closeRequested: false,
        recordSessionTurnInput,
        log: vi.fn(),
      };
      const record = loadWorkerFunction<(
        turnId: string | undefined,
        input: string,
        sourceTurnIds?: string[],
        cliSessionId?: string,
        allowCliSessionIdFallback?: boolean,
      ) => void>('recordStructuredInput', scope);
      record('om_default', 'default input');
      record('om_unproven', 'unproven input', undefined, undefined, false);

      const beforeProof = readSessionTurns(dataDir, sessionId, 0, 50).turns;
      expect(beforeProof.find(turn => turn.turnId === 'om_default')?.anchor?.cliSessionId)
        .toBe('old-native-thread');
      expect(beforeProof.find(turn => turn.turnId === 'om_unproven')?.anchor?.cliSessionId)
        .toBeUndefined();

      updateSessionTurnNativeAnchor(dataDir, sessionId, 'om_unproven', 'candidate-new-thread');
      expect(readSessionTurns(dataDir, sessionId, 0, 50).turns
        .find(turn => turn.turnId === 'om_unproven')?.anchor?.cliSessionId)
        .toBe('candidate-new-thread');
    } finally {
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
