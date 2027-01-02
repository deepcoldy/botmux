import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isHeldBotInput, mergeQueuedCliInput, type PendingCliInput } from '../src/utils/pending-input-queue.js';
import type { TaskContinuationSourceRegistry } from '../src/core/task-continuation-caller.js';
import {
  UNSENT_INPUT_MAX_AGE_MS,
  appendUnsentInputs,
  discardUnsentInputs,
  isUnsentInputReplayable,
  saveUnsentInputs,
  settleTakenUnsentInputs,
  takeUnsentInputs,
  removeTakenUnsentInputs,
} from '../src/services/unsent-input-journal.js';

const dir = mkdtempSync(join(tmpdir(), 'unsent-input-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('unsent input journal', () => {
  it('saves only plain inputs and hands them back once', () => {
    const path = join(dir, 'turn-marks', 'a.unsent.json');
    const plain = { content: 'review PR 1931', turnId: 'om_1', turnCallerOpenId: 'ou_a', trustedCaller: { requestUserOpenId: 'ou_a' } as any };
    const saved = saveUnsentInputs(path, [
      plain,
      { content: 'durable', turnId: 'om_2', dispatchAttempt: 1 },
      { content: 'keyed', turnId: 'om_3', noReplay: true },
      { content: 'app', turnId: 'om_4', codexAppDispatchId: 'd' },
      { content: 'activation', turnId: 'om_5', queuedActivationToken: 'q' },
    ], 1_000);
    expect(saved).toBe(1);
    expect(takeUnsentInputs(path, { nowMs: 2_000 })).toEqual({ inputs: [plain], expired: [], unconfirmed: [] });
    expect(existsSync(path)).toBe(false);
    // Delivered: settled, so a later worker of the session finds nothing.
    settleTakenUnsentInputs(path);
    expect(takeUnsentInputs(path, { nowMs: 3_000 })).toEqual({ inputs: [], expired: [], unconfirmed: [] });
  });

  it('a taker that died before writing them leaves them unconfirmed for the next one — never typed in twice, never dropped silently', () => {
    const path = join(dir, 'e.unsent.json');
    const input = { content: 'check the deploy', turnId: 'om_1' };
    saveUnsentInputs(path, [input], 1_000);
    expect(takeUnsentInputs(path, { nowMs: 2_000 }).inputs).toHaveLength(1);
    // (process killed here — no save, no settle)
    expect(takeUnsentInputs(path, { nowMs: 3_000 })).toEqual({
      inputs: [], expired: [], unconfirmed: [input],
    });
    expect(takeUnsentInputs(path, { nowMs: 4_000 })).toEqual({ inputs: [], expired: [], unconfirmed: [] });
  });

  it('reports instead of delivering inputs saved too long ago', () => {
    const path = join(dir, 'b.unsent.json');
    const input = { content: 'old', turnId: 'om_old' };
    saveUnsentInputs(path, [input], 0);
    expect(takeUnsentInputs(path, { nowMs: UNSENT_INPUT_MAX_AGE_MS + 1 })).toEqual({
      inputs: [], expired: [input], unconfirmed: [],
    });
  });

  it('appending keeps what an earlier worker saved, first', () => {
    const path = join(dir, 'f.unsent.json');
    const first = { content: 'first', turnId: 'om_1' };
    const second = { content: 'second', turnId: 'om_2' };
    expect(appendUnsentInputs(path, [{ content: 'durable', dispatchAttempt: 1 }], 0)).toBe(0);
    expect(existsSync(path)).toBe(false);
    saveUnsentInputs(path, [first], 1_000);
    expect(appendUnsentInputs(path, [], 2_000)).toBe(0);
    expect(appendUnsentInputs(path, [second], 3_000)).toBe(1);
    expect(takeUnsentInputs(path, { nowMs: 4_000 })).toEqual({
      inputs: [first, second], expired: [], unconfirmed: [],
    });
  });

  it('each input ages from its own save: one appended behind a day-old input is still delivered, and only it is held as taken', () => {
    const path = join(dir, 'g.unsent.json');
    const old = { content: 'old', turnId: 'om_old' };
    const recent = { content: 'recent', turnId: 'om_recent' };
    saveUnsentInputs(path, [old], 0);
    appendUnsentInputs(path, [recent], UNSENT_INPUT_MAX_AGE_MS + 1_000);
    expect(takeUnsentInputs(path, { nowMs: UNSENT_INPUT_MAX_AGE_MS + 2_000 })).toEqual({
      inputs: [recent], expired: [old], unconfirmed: [],
    });
    // (taker died before writing it)
    expect(takeUnsentInputs(path, { nowMs: UNSENT_INPUT_MAX_AGE_MS + 3_000 })).toEqual({
      inputs: [], expired: [], unconfirmed: [recent],
    });
  });

  it('discarding gives up both what is saved and what an earlier taker never settled', () => {
    const path = join(dir, 'h.unsent.json');
    saveUnsentInputs(path, [{ content: 'taken', turnId: 'om_taken' }], 1_000);
    takeUnsentInputs(path, { nowMs: 2_000 });
    saveUnsentInputs(path, [{ content: 'saved', turnId: 'om_saved' }, { content: 'unnamed' }], 3_000);
    expect(discardUnsentInputs(path)).toEqual(['om_taken', 'om_saved']);
    expect(takeUnsentInputs(path, { nowMs: 4_000 })).toEqual({ inputs: [], expired: [], unconfirmed: [] });
    expect(discardUnsentInputs(path)).toEqual([]);
  });

  it('nothing to save removes an older file; a damaged file yields nothing', () => {
    const path = join(dir, 'c.unsent.json');
    saveUnsentInputs(path, [{ content: 'x' }], 0);
    saveUnsentInputs(path, [{ content: 'durable', dispatchAttempt: 2 }], 0);
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, '{"version":1,');
    expect(takeUnsentInputs(path)).toEqual({ inputs: [], expired: [], unconfirmed: [] });
    expect(existsSync(path)).toBe(false);
  });

  it('hands a held bot→bot input to the next worker still marked as one', () => {
    const path = join(dir, 'turn-marks', 'held-bot.unsent.json');
    const bot = { requestUserOpenId: 'ou_peer_bot', requestLarkAppId: 'app', senderType: 'bot' as const };
    expect(saveUnsentInputs(path, [
      { content: 'review result', turnId: 'om_bot', queueAfterActiveTurn: true, foreignBotInput: true, trustedCaller: bot },
      { content: 'group fifo', turnId: 'om_serial', queueAfterActiveTurn: true, trustedCaller: bot },
      { content: 'stop now', turnId: 'om_steer', steeredBotInput: true, trustedCaller: bot },
    ], 1_000)).toBe(3);
    const { inputs } = takeUnsentInputs(path, { nowMs: 2_000 });
    expect(inputs.map(isHeldBotInput)).toEqual([true, false, false]);
    expect(inputs.map((input) => input.steeredBotInput === true)).toEqual([false, false, true]);
    settleTakenUnsentInputs(path);
  });

  it('writes the message text owner-only (it is chat content)', () => {
    const path = join(dir, 'd.unsent.json');
    saveUnsentInputs(path, [{ content: 'x' }], 0);
    expect(JSON.parse(readFileSync(path, 'utf8')).inputs).toEqual([{ content: 'x' }]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(isUnsentInputReplayable({ content: '' })).toBe(false);
  });
});

it('refreshes an existing legacy scheduledRun with host trigger and recovery evidence on restore', () => {
  const path = join(dir, 'legacy-provenance.unsent.json');
  const taskId = 'a1b2c3d4';
  const turnId = 'schedule:a1b2c3d4:12345678-1234-1234-1234-123456789abc';
  const originalTurn = 'schedule:a1b2c3d4:aaaaaaaa-1234-1234-1234-123456789abc';
  saveUnsentInputs(path, [{ turnId, content: 'recovery envelope', queueAfterActiveTurn: true,
    scheduledRun: { taskId, runId: 'run-1', turnId, trigger: 'scheduler' } }]);
  const scope = { sessionId: 's', restoredUnsentInputs: new Set(),
    unsentInputJournalPath: () => path, takeUnsentInputs, removeTakenUnsentInputs,
    settleTakenUnsentInputs, log: () => {}, send: () => {}, t: (x: string) => x };
  const restored = loadWorkerFunction<any>('takeUnsentInputsFromPredecessor', scope)({
    cliId: 'codex', scheduledRuns: { [turnId]: { taskId, runId: 'run-1', turnId,
      trigger: 'dashboard', recoveryOfTurnId: originalTurn } },
  });
  expect(restored).toHaveLength(1);
  expect(restored[0].scheduledRun).toMatchObject({ trigger: 'dashboard', recoveryOfTurnId: originalTurn });
});

it('leaves predecessor input bytes unclaimed during capacity observation and available to an ordinary owner', () => {
  const path = join(dir, 'capacity-observer.unsent.json');
  const inputs = [{ turnId: 'om_unknown', content: 'original uncertain input' }];
  saveUnsentInputs(path, inputs);
  const before = readFileSync(path);
  const sent: unknown[] = [];
  const scope = { sessionId: 's', restoredUnsentInputs: new Set(),
    unsentInputJournalPath: () => path, takeUnsentInputs, removeTakenUnsentInputs,
    settleTakenUnsentInputs, log: () => {}, send: (message: unknown) => sent.push(message), t: (x: string) => x };
  const restore = loadWorkerFunction<any>('takeUnsentInputsFromPredecessor', scope);
  expect(restore({ cliId: 'claude-code', executionCapacityObservation: { identity: {} } })).toEqual([]);
  expect(readFileSync(path)).toEqual(before);
  expect(scope.restoredUnsentInputs.size).toBe(0);
  expect(sent).toEqual([]);
  expect(restore({ cliId: 'claude-code' })).toEqual(inputs);
});

it('compacts 341 legacy scheduled inputs at worker restore and never resurrects discarded inputs after another restart', () => {
  const path = join(dir, 'restore341.unsent.json');
  const taskId = 'a1b2c3d4';
  const inputs = Array.from({ length: 341 }, (_, n) => ({
    turnId: `schedule:${taskId}:${n.toString(16).padStart(8, '0')}-1234-1234-1234-123456789abc`,
    content: `complete input envelope ${n}`, queueAfterActiveTurn: true as const,
  }));
  saveUnsentInputs(path, inputs);
  const sent: any[] = [];
  const pendingMessages: any[] = [];
  const scope = { sessionId: 's', pendingMessages, restoredUnsentInputs: new Set(),
    unsentInputJournalPath: () => path, takeUnsentInputs, removeTakenUnsentInputs,
    settleTakenUnsentInputs, log: () => {}, send: (msg: any) => sent.push(msg), t: (x: string) => x,
  };
  const restored = loadWorkerFunction<any>('takeUnsentInputsFromPredecessor', scope)({ cliId: 'codex' });
  expect(restored).toEqual([inputs[340]]);
  expect(scope.restoredUnsentInputs.size).toBe(1);
  expect(sent.filter(x => x.type === 'turn_input_rejected')).toHaveLength(340);
  const afterCrash = takeUnsentInputs(path);
  expect(afterCrash).toEqual({ inputs: [], expired: [], unconfirmed: [inputs[340]] });
  expect(takeUnsentInputs(path)).toEqual({ inputs: [], expired: [], unconfirmed: [] });
});

it.each(['too old', 'possibly delivered already'])('names the turns it does not take back from its predecessor: %s', why => {
  const path = join(dir, `abandoned-${why.length}.unsent.json`);
  saveUnsentInputs(path, [{ turnId: 'om_lost', content: 'question' }], 0);
  if (why !== 'too old') takeUnsentInputs(path, { nowMs: 1 });
  const abandoned: unknown[] = [];
  const scope = { sessionId: 's', restoredUnsentInputs: new Set(), unsentInputJournalPath: () => path,
    takeUnsentInputs: (from: string) => takeUnsentInputs(from, { nowMs: why === 'too old' ? 30 * 86_400_000 : 2 }),
    removeTakenUnsentInputs, settleTakenUnsentInputs, log: () => {}, send: () => {}, t: (x: string) => x,
    reportAbandonedTurns: (turnIds: unknown[]) => abandoned.push(...turnIds) };
  expect(loadWorkerFunction<any>('takeUnsentInputsFromPredecessor', scope)({ cliId: 'claude-code' })).toEqual([]);
  expect(abandoned).toEqual(['om_lost']);
});

it('does not replay a predecessor turn its owner was already told was abandoned', () => {
  const path = join(dir, 'told-turn-replay-fence.unsent.json');
  const toldInput = { turnId: 'om_told', content: 'must not run again' };
  const liveInput = { turnId: 'om_live', content: 'still needs recovery' };
  saveUnsentInputs(path, [toldInput, liveInput]);
  const makeScope = (abandoned: unknown[]) => ({
    sessionId: 's', restoredUnsentInputs: new Set(), unsentInputJournalPath: () => path,
    takeUnsentInputs, removeTakenUnsentInputs, settleTakenUnsentInputs,
    log: () => {}, send: () => {}, t: (x: string) => x,
    reportAbandonedTurns: (turnIds: unknown[]) => abandoned.push(...turnIds),
  });
  const firstAbandoned: unknown[] = [];
  const first = makeScope(firstAbandoned);
  expect(loadWorkerFunction<any>('takeUnsentInputsFromPredecessor', first)({
    cliId: 'claude-code', substituteToldTurnIds: ['om_told'],
  }).map((input: any) => input.turnId)).toEqual(['om_live']);
  expect(firstAbandoned).toEqual([]);

  // Even when the residual taken file is read again, the told turn is neither
  // restored nor re-reported; only the unrelated unconfirmed turn remains.
  const secondAbandoned: unknown[] = [];
  const second = makeScope(secondAbandoned);
  expect(loadWorkerFunction<any>('takeUnsentInputsFromPredecessor', second)({
    cliId: 'claude-code', substituteToldTurnIds: ['om_told'],
  })).toEqual([]);
  expect(secondAbandoned).toEqual(['om_live']);
  settleTakenUnsentInputs(path);
});

it('returns journal IDs read before a physical deletion failure and reports the error explicitly', () => {
  const path = join(dir, 'delete-failure.unsent.json');
  saveUnsentInputs(path, [{ content: 'saved', turnId: 'om_saved' }]);
  mkdirSync(`${path}.taken`, { recursive: true });
  const errors: unknown[] = [];
  expect(discardUnsentInputs(path, error => errors.push(error))).toEqual(['om_saved']);
  expect(errors).toHaveLength(1);
  expect(String(errors[0])).toMatch(/EISDIR|directory/i);
  // Each file settles independently: the failed .taken cleanup does not stop
  // the main file from being fenced and removed.
  expect(existsSync(path)).toBe(false);
  expect(() => discardUnsentInputs(path)).toThrow();
  rmSync(path, { force: true });
  rmSync(`${path}.taken`, { recursive: true, force: true });
});

it('filters journal-local abandonment tombstones independently of the notification dedup list', () => {
  const path = join(dir, 'journal-local-tombstone.unsent.json');
  saveUnsentInputs(path, [{ turnId: 'om_told', content: 'abandoned' }, { turnId: 'om_live', content: 'live' }]);
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  parsed.abandonedTurnIds = ['om_told'];
  writeFileSync(path, JSON.stringify(parsed));
  // No substituteToldTurnIds is needed here: the journal itself is the fence.
  expect(takeUnsentInputs(path).inputs.map(input => input.turnId)).toEqual(['om_live']);
  expect(takeUnsentInputs(path).unconfirmed.map(input => input.turnId)).toEqual(['om_live']);
  settleTakenUnsentInputs(path);
});

describe('trustedCaller.taskContinuation unsent journal recovery (#5261)', () => {
  const sourceTurnId = 'om_source_turn';
  const sourceSessionId = 'sess_source';
  const appId = 'cli_source';
  const sourceHuman = 'ou_source_human';

  function continuationItem(): PendingCliInput {
    return {
      content: 'cross-chat follow-up report',
      turnId: 'om_report',
      foreignBotInput: true,
      queueAfterActiveTurn: true,
      trustedCaller: {
        requestUserOpenId: 'ou_peer_bot',
        requestLarkAppId: appId,
        senderType: 'bot',
        taskContinuation: {
          appId,
          openId: sourceHuman,
          sourceSessionId,
          sourceTurnId,
        },
      },
    };
  }

  function sourceRegistry(): TaskContinuationSourceRegistry {
    return {
      status: 'active',
      replyTargets: {
        [sourceTurnId]: {
          updatedAt: '2026-12-15T00:00:00.000Z',
          senderOpenId: sourceHuman,
          participants: [{ openId: sourceHuman, isBot: false }],
        },
      },
    };
  }

  function restore(path: string, registry?: TaskContinuationSourceRegistry): {
    inputs: PendingCliInput[];
    scope: Record<string, any>;
  } {
    const scope: Record<string, any> = {
      sessionId: sourceSessionId,
      restoredUnsentInputs: new Set(),
      unsentInputJournalPath: () => path,
      takeUnsentInputs: (journalPath: string) => takeUnsentInputs(journalPath, { nowMs: 2_000 }),
      removeTakenUnsentInputs,
      settleTakenUnsentInputs,
      log: () => {},
      send: () => {},
      t: (key: string) => key,
    };
    const inputs = loadWorkerFunction<(cfg: any) => PendingCliInput[]>('takeUnsentInputsFromPredecessor', scope)({
      cliId: 'claude-code', sessionId: sourceSessionId, larkAppId: appId,
      taskContinuationSourceRegistry: registry,
    });
    return { inputs, scope };
  }

  function prepareCancelScope(scope: Record<string, any>, inputs: PendingCliInput[], alreadyWritten = false): any[] {
    const sent: any[] = [];
    Object.assign(scope, {
      pendingMessages: [...inputs],
      pendingRawInputs: [],
      noteCancelledQueuedTurn: () => {},
      turnInputCommitDeferredForMaterialization: new WeakSet(),
      queuedActivationReceipts: { cancel: () => {} },
      lastInitConfig: { cliId: 'claude-code' },
      currentBotmuxTurnId: undefined,
      initPromptMaterialized: false,
      effectiveBackendType: 'pty',
      inflightInputs: { hasLiveTurn: () => alreadyWritten, retireTurn: () => {} },
      backend: undefined,
      remoteRunnerRecoveredTurnIdentity: undefined,
      rpcTurnMayHaveBeenSubmitted: () => false,
      send: (message: any) => sent.push(message),
      isPromptReady: false,
      flushPending: () => {},
    });
    return sent;
  }

  it('saves and takes back the report together with a later human input', () => {
    const path = join(dir, 'continuation-save-take.unsent.json');
    const report = continuationItem();
    const human: PendingCliInput = { content: 'plain human follow-up', turnId: 'om_human' };
    expect(isUnsentInputReplayable(report)).toBe(true);
    expect(saveUnsentInputs(path, [report, human], 1_000)).toBe(2);
    expect(takeUnsentInputs(path, { nowMs: 2_000 })).toEqual({
      inputs: [report, human], expired: [], unconfirmed: [],
    });
  });

  it('keeps legacy continuation records in expired and unconfirmed recovery evidence', () => {
    const expiredPath = join(dir, 'continuation-expired.unsent.json');
    const expiredReport = continuationItem();
    saveUnsentInputs(expiredPath, [expiredReport], 0);
    expect(takeUnsentInputs(expiredPath, { nowMs: UNSENT_INPUT_MAX_AGE_MS + 1 })).toEqual({
      inputs: [], expired: [expiredReport], unconfirmed: [],
    });

    const takenPath = join(dir, 'continuation-unconfirmed.unsent.json');
    const unconfirmedReport = continuationItem();
    saveUnsentInputs(takenPath, [unconfirmedReport], 1_000);
    expect(takeUnsentInputs(takenPath, { nowMs: 2_000 }).inputs).toEqual([unconfirmedReport]);
    // The first taker died before settling: the next worker must still see the evidence.
    expect(takeUnsentInputs(takenPath, { nowMs: 3_000 })).toEqual({
      inputs: [], expired: [], unconfirmed: [unconfirmedReport],
    });
  });

  it('revalidates a live continuation at the worker restore boundary', () => {
    const path = join(dir, 'continuation-valid-restore.unsent.json');
    const report = continuationItem();
    delete report.queueAfterActiveTurn;
    saveUnsentInputs(path, [report], 1_000);

    const { inputs, scope } = restore(path, sourceRegistry());

    expect(inputs).toEqual([{ ...report, queueAfterActiveTurn: true }]);
    expect(scope.restoredUnsentInputs).toEqual(new Set(inputs));
  });

  it('downgrades a stale continuation without dropping its body or serial constraint', () => {
    const path = join(dir, 'continuation-stale-restore.unsent.json');
    const report = continuationItem();
    saveUnsentInputs(path, [report], 1_000);
    const registry = sourceRegistry();
    registry.status = 'closed';

    const { inputs } = restore(path, registry);

    expect(inputs).toEqual([{
      ...report,
      trustedCaller: {
        requestUserOpenId: 'ou_peer_bot',
        requestLarkAppId: appId,
        senderType: 'bot',
      },
    }]);
    expect(inputs[0]?.content).toBe(report.content);
    expect(inputs[0]?.queueAfterActiveTurn).toBe(true);
    expect(isHeldBotInput(inputs[0]!)).toBe(true);
  });

  it('fails closed when an older worker supplied no registry evidence', () => {
    const path = join(dir, 'continuation-no-registry.unsent.json');
    const report = continuationItem();
    saveUnsentInputs(path, [report], 1_000);

    const { inputs } = restore(path);

    expect(inputs[0]?.trustedCaller?.taskContinuation).toBeUndefined();
    expect(inputs[0]?.trustedCaller?.requestUserOpenId).toBe('ou_peer_bot');
    expect(inputs[0]?.queueAfterActiveTurn).toBe(true);
  });

  it('cancelling a restored input retires its taken evidence before a crash', () => {
    const path = join(dir, 'continuation-cancel-after-restore.unsent.json');
    saveUnsentInputs(path, [continuationItem()], 1_000);
    const { inputs, scope } = restore(path, sourceRegistry());
    const sent = prepareCancelScope(scope, inputs);

    loadWorkerFunction<(requestId: string, turnId: string) => void>('handleQueuedTurnCancel', scope)('cancel-1', 'om_report');

    expect(sent).toEqual([{ type: 'queued_turn_cancel_result', requestId: 'cancel-1', turnId: 'om_report', status: 'queued_removed' }]);
    expect(scope.pendingMessages).toEqual([]);
    expect(scope.restoredUnsentInputs.size).toBe(0);
    // No graceful handoff after the cancellation: the predecessor crashes here.
    expect(takeUnsentInputs(path, { nowMs: 3_000 })).toEqual({ inputs: [], expired: [], unconfirmed: [] });
  });

  it('keeps restored evidence when cancellation finds the turn may already be written', () => {
    const path = join(dir, 'continuation-cancel-restart-required.unsent.json');
    const original = continuationItem();
    saveUnsentInputs(path, [original], 1_000);
    const { inputs, scope } = restore(path, sourceRegistry());
    const sent = prepareCancelScope(scope, inputs, true);

    loadWorkerFunction<(requestId: string, turnId: string) => void>('handleQueuedTurnCancel', scope)('cancel-2', 'om_report');

    expect(sent).toEqual([{ type: 'queued_turn_cancel_result', requestId: 'cancel-2', turnId: 'om_report', status: 'restart_required' }]);
    expect(scope.restoredUnsentInputs).toEqual(new Set(inputs));
    expect(takeUnsentInputs(path, { nowMs: 3_000 })).toEqual({
      inputs: [], expired: [], unconfirmed: [original],
    });
  });

  it('retains restart_required evidence through the worker retirement handoff', () => {
    const path = join(dir, 'continuation-restart-required-handoff.unsent.json');
    const original = continuationItem();
    saveUnsentInputs(path, [original], 1_000);
    const { inputs, scope } = restore(path, sourceRegistry());
    prepareCancelScope(scope, inputs, true);
    loadWorkerFunction<(requestId: string, turnId: string) => void>('handleQueuedTurnCancel', scope)('cancel-3', 'om_report');
    const unrelated = { content: 'unrelated pending input', turnId: 'om_next' };
    scope.pendingMessages.push(unrelated);
    scope.handOverFailedTurnRewind = () => {};
    scope.saveUnsentInputs = saveUnsentInputs;

    loadWorkerFunction<(reason: string) => void>('saveUnsentInputsForSuccessor', scope)('cancel retirement');

    expect(scope.restoredUnsentInputs).toEqual(new Set(inputs));
    expect(takeUnsentInputs(path, { nowMs: 3_000 })).toEqual({
      inputs: [unrelated], expired: [], unconfirmed: [original],
    });
  });

  it('a saved successor supersedes its old taken evidence even after continuation downgrade', () => {
    const path = join(dir, 'continuation-save-before-settle.unsent.json');
    saveUnsentInputs(path, [continuationItem()], 1_000);
    const first = restore(path);
    expect(first.inputs[0]?.trustedCaller?.taskContinuation).toBeUndefined();

    // saveUnsentInputsForSuccessor commits the new main file, then crashes before
    // settleTakenUnsentInputs removes the predecessor's .taken file.
    saveUnsentInputs(path, first.inputs, 3_000);
    const next = takeUnsentInputs(path, { nowMs: 4_000 });

    expect(next.inputs).toEqual(first.inputs);
    expect(next.expired).toEqual([]);
    expect(next.unconfirmed).toEqual([]);
  });

  it('does not supersede a different journal record merely because its turnId matches', () => {
    const path = join(dir, 'continuation-distinct-same-turn.unsent.json');
    const old = continuationItem();
    saveUnsentInputs(path, [old], 1_000);
    expect(takeUnsentInputs(path, { nowMs: 2_000 }).inputs).toEqual([old]);
    const distinct = { ...continuationItem(), content: 'a distinct accepted input' };

    saveUnsentInputs(path, [distinct], 3_000);
    const next = takeUnsentInputs(path, { nowMs: 4_000 });

    expect(next.inputs).toEqual([distinct]);
    expect(next.unconfirmed).toEqual([old]);
  });

  it('keeps the other record unconfirmed when corrupt taken entries share a recovery id', () => {
    const path = join(dir, 'continuation-duplicate-id.unsent.json');
    const first = { content: 'first old record', turnId: 'om_old_a' };
    const second = { content: 'second old record', turnId: 'om_old_b' };
    writeFileSync(`${path}.taken`, `${JSON.stringify({
      version: 1, savedAtMs: 1_000, inputs: [first, second], inputIds: [['shared-id'], ['shared-id']],
    })}\n`);
    writeFileSync(path, `${JSON.stringify({
      version: 1, savedAtMs: 1_000, inputs: [first], inputIds: [['shared-id']],
    })}\n`);

    const next = takeUnsentInputs(path, { nowMs: 2_000 });

    expect(next.inputs.map(input => input.content)).toEqual(['first old record']);
    expect(next.expired).toEqual([]);
    expect(next.unconfirmed.map(input => input.content)).toEqual(['second old record']);
  });

  it('keeps a partially handed-on merged record unconfirmed', () => {
    const path = join(dir, 'continuation-partial-id-overlap.unsent.json');
    const oldMerged = { content: 'old merged record', turnId: 'om_old_merged' };
    const newSingle = { content: 'new single record', turnId: 'om_new_single' };
    writeFileSync(`${path}.taken`, `${JSON.stringify({
      version: 1, savedAtMs: 1_000, inputs: [oldMerged], inputIds: [['id-a', 'id-b']],
    })}\n`);
    writeFileSync(path, `${JSON.stringify({
      version: 1, savedAtMs: 1_000, inputs: [newSingle], inputIds: [['id-a']],
    })}\n`);

    const next = takeUnsentInputs(path, { nowMs: 2_000 });

    expect(next.inputs.map(input => input.content)).toEqual(['new single record']);
    expect(next.unconfirmed.map(input => input.content)).toEqual(['old merged record']);
  });

  it('resolves merged restore lineages across a confirmed write and a second handoff', () => {
    const path = join(dir, 'merged-restore-two-handoffs.unsent.json');
    const trustedCaller = {
      requestUserOpenId: 'ou_same', requestLarkAppId: appId, senderType: 'user' as const,
    };
    saveUnsentInputs(path, [
      { content: 'first restored input', turnId: 'om_first', trustedCaller },
      { content: 'second restored input', turnId: 'om_second', trustedCaller },
    ], 1_000);
    const taken = takeUnsentInputs(path, { nowMs: 2_000 });
    const restored = new Set(taken.inputs);
    const pending = [...taken.inputs];
    const absorbed = pending.pop()!;
    expect(mergeQueuedCliInput(pending, absorbed)).toBe(true);
    const merged = pending[0]!;
    const scope: Record<string, any> = {
      sessionId: sourceSessionId,
      restoredUnsentInputs: restored,
      pendingMessages: pending,
      unsentInputJournalPath: () => path,
      saveUnsentInputs,
      settleTakenUnsentInputs,
      takeUnsentInputs,
      removeTakenUnsentInputs,
      predecessorUnsentInputsTaken: true,
      lastInitConfig: { cliId: 'claude-code' },
      handOverFailedTurnRewind: () => {},
      writtenInputs: { noteWritten: () => {} },
      log: () => {},
      send: () => {},
      t: (key: string) => key,
    };
    const handoff = loadWorkerFunction<(reason: string) => void>('saveUnsentInputsForSuccessor', scope);

    handoff('merged restored input handoff');
    expect(restored.size).toBe(0);
    pending.splice(0);
    loadWorkerFunction<(item: PendingCliInput) => void>('noteCliInputWritten', scope)(merged);
    handoff('after merged input was written');

    expect(takeUnsentInputs(path, { nowMs: 5_000 })).toEqual({ inputs: [], expired: [], unconfirmed: [] });
  });

  it('preserves first-save age across repeated restore and graceful handoff', () => {
    const path = join(dir, 'continuation-age-across-handoffs.unsent.json');
    const report = continuationItem();
    saveUnsentInputs(path, [report], 1_000);
    const first = takeUnsentInputs(path, { nowMs: 2_000 });
    expect(first.inputs).toEqual([report]);

    saveUnsentInputs(path, first.inputs, 12 * 60 * 60 * 1000);
    const second = takeUnsentInputs(path, { nowMs: 13 * 60 * 60 * 1000 });
    expect(second.inputs).toEqual([report]);
    expect(second.unconfirmed).toEqual([]);
    saveUnsentInputs(path, second.inputs, 23 * 60 * 60 * 1000);

    expect(takeUnsentInputs(path, { nowMs: 1_000 + UNSENT_INPUT_MAX_AGE_MS + 1 })).toEqual({
      inputs: [], expired: [report], unconfirmed: [],
    });
  });
});
