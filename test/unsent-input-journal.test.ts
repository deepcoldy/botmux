import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isHeldBotInput, type PendingCliInput } from '../src/utils/pending-input-queue.js';
import type { TaskContinuationSourceRegistry } from '../src/core/task-continuation-caller.js';
import {
  UNSENT_INPUT_MAX_AGE_MS,
  appendUnsentInputs,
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
    saveUnsentInputs(path, [{ content: 'check the deploy', turnId: 'om_1' }], 1_000);
    expect(takeUnsentInputs(path, { nowMs: 2_000 }).inputs).toHaveLength(1);
    // (process killed here — no save, no settle)
    expect(takeUnsentInputs(path, { nowMs: 3_000 })).toEqual({
      inputs: [], expired: [], unconfirmed: [{ content: 'check the deploy', turnId: 'om_1' }],
    });
    expect(takeUnsentInputs(path, { nowMs: 4_000 })).toEqual({ inputs: [], expired: [], unconfirmed: [] });
  });

  it('reports instead of delivering inputs saved too long ago', () => {
    const path = join(dir, 'b.unsent.json');
    saveUnsentInputs(path, [{ content: 'old', turnId: 'om_old' }], 0);
    expect(takeUnsentInputs(path, { nowMs: UNSENT_INPUT_MAX_AGE_MS + 1 })).toEqual({
      inputs: [], expired: [{ content: 'old', turnId: 'om_old' }], unconfirmed: [],
    });
  });

  it('appending keeps what an earlier worker saved, first', () => {
    const path = join(dir, 'f.unsent.json');
    expect(appendUnsentInputs(path, [{ content: 'durable', dispatchAttempt: 1 }], 0)).toBe(0);
    expect(existsSync(path)).toBe(false);
    saveUnsentInputs(path, [{ content: 'first', turnId: 'om_1' }], 1_000);
    expect(appendUnsentInputs(path, [], 2_000)).toBe(0);
    expect(appendUnsentInputs(path, [{ content: 'second', turnId: 'om_2' }], 3_000)).toBe(1);
    expect(takeUnsentInputs(path, { nowMs: 4_000 })).toEqual({
      inputs: [{ content: 'first', turnId: 'om_1' }, { content: 'second', turnId: 'om_2' }], expired: [], unconfirmed: [],
    });
  });

  it('each input ages from its own save: one appended behind a day-old input is still delivered, and only it is held as taken', () => {
    const path = join(dir, 'g.unsent.json');
    saveUnsentInputs(path, [{ content: 'old', turnId: 'om_old' }], 0);
    appendUnsentInputs(path, [{ content: 'recent', turnId: 'om_recent' }], UNSENT_INPUT_MAX_AGE_MS + 1_000);
    expect(takeUnsentInputs(path, { nowMs: UNSENT_INPUT_MAX_AGE_MS + 2_000 })).toEqual({
      inputs: [{ content: 'recent', turnId: 'om_recent' }], expired: [{ content: 'old', turnId: 'om_old' }], unconfirmed: [],
    });
    // (taker died before writing it)
    expect(takeUnsentInputs(path, { nowMs: UNSENT_INPUT_MAX_AGE_MS + 3_000 })).toEqual({
      inputs: [], expired: [], unconfirmed: [{ content: 'recent', turnId: 'om_recent' }],
    });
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
});
