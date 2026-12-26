import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID,
  antigravityScheduledFrontierFromState,
  antigravityScheduledRecoveryEntries,
  antigravityStateFromScheduledFrontier,
  clearAntigravityScheduledRecovery,
  readAntigravityScheduledRecovery,
  reapplyAntigravityScheduledFireRouting,
  writeAntigravityScheduledRecovery,
  type AntigravityScheduledFireEntry,
  type AntigravityScheduledFrontierEntry,
} from '../src/services/antigravity-scheduled-recovery.js';
import { readBridgeTurnJournal } from '../src/services/bridge-turn-journal.js';
import {
  drainAntigravityTranscript,
  hasAntigravityPendingTasks,
  isSameAntigravityConversation,
  reconcileAntigravityDaemonHistory,
  type AntigravityTranscriptState,
} from '../src/services/antigravity-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { CodexBridgeQueue, codexBridgeEventRolloutOffset } from '../src/services/codex-bridge-queue.js';
import type { CodexBridgeEvent } from '../src/services/codex-transcript.js';
import {
  deleteScheduledTaskAnchor,
  readScheduledTaskAnchors,
  upsertScheduledTaskAnchor,
} from '../src/services/bridge-scheduled-anchors.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-scheduled-recovery-'));
  dirs.push(dir);
  const path = join(dir, 'turn-marks', 'session.cron-recovery.json');
  const rolloutPath = join(dir, 'brain', 'cid', 'logs', 'transcript.jsonl');
  const frontier: AntigravityScheduledFrontierEntry = {
    turnId: ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID,
    scheduledFrontier: {
      activeDaemonTaskIds: ['cid/task-1', 'cid/task-timer'],
      scheduleDaemonTaskIds: ['cid/task-1', 'cid/task-timer'],
      oneShotScheduleTaskIds: ['cid/task-timer'],
      oneShotScheduleTimers: [{ taskId: 'cid/task-timer', runningStep: 2, timerCondition: { kind: 'any' } }],
    },
    markTimeMs: 1_000,
    jsonlPath: rolloutPath,
    offsetAtMark: 120,
    antigravityCursor: {
      transcriptPath: rolloutPath,
      transcriptFileIdentity: '1:2',
      transcriptCursorComplete: true,
      transcriptTail: { start: 0, endOffset: 120, sha256: 'a'.repeat(64) },
    },
  };
  const fire: AntigravityScheduledFireEntry = {
    turnId: 'scheduled-cid/task-1@step-4',
    scheduledFire: {
      fireId: 'cid/task-1@step-4', taskId: 'cid/task-1',
      replyAnchorTurnId: 'om_origin', replyContextTurnId: 'om_context',
    },
    markTimeMs: 1_100,
    jsonlPath: rolloutPath,
    offsetAtMark: 140,
    antigravityCursor: frontier.antigravityCursor,
  };
  return { path, rolloutPath, frontier, fire };
}

function checkpointQuietFrontier(
  path: string, rolloutPath: string, queue: CodexBridgeQueue, replay: ReturnType<typeof drainAntigravityTranscript>,
) {
  loadWorkerFunction<() => void>('checkpointAntigravityScheduledRecovery', {
    lastInitConfig: { cliId: 'antigravity' },
    universalOutputHandoff: {},
    antigravityScheduledRecoveryFilePath: () => path,
    codexBridgeRolloutPath: rolloutPath, codexBridgeBaselineDone: true, codexBridgeQueue: queue,
    structuredBridgeDriverState: replay.state, codexBridgeOffset: replay.newOffset,
    structuredBridgeIs: (id: string) => id === 'antigravity',
    readAntigravityScheduledRecovery, writeAntigravityScheduledRecovery, clearAntigravityScheduledRecovery,
    antigravityScheduledFrontierFromState, ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID,
    hasAntigravityPendingTasks, isSameAntigravityConversation, scheduledRecoveryMissingFrontierLogged: false,
    Date: { now: () => 111_000 }, log: () => {},
  })();
}

function reconcileQuietBaseline(rolloutPath: string, baseline: number) {
  const queue = new CodexBridgeQueue();
  const scope = {
    structuredBridgeIs: (id: string) => id === 'antigravity', lastInitConfig: { adoptMode: false },
    codexBridgeQueue: queue, codexBridgeOffset: baseline,
    structuredBridgeDriverState: undefined as AntigravityTranscriptState | undefined,
    reconcileAntigravityDaemonHistory, codexBridgeEventRolloutOffset, log: () => {},
  };
  loadWorkerFunction('reconcileAntigravityDaemonStateAfterAttach', scope)(rolloutPath);
  return { state: scope.structuredBridgeDriverState, queue };
}

describe('Antigravity scheduled recovery sidecar', () => {
  it.each(['folded', 'stopped'] as const)('keeps a new anonymous wait after quiet EOF attach with a %s command', disposition => {
    const { rolloutPath } = fixture();
    const oldId = 'work/task-build';
    const run = (step: number, id?: string) => ({
      step_index: step, type: 'GENERIC', status: 'RUNNING',
      content: 'Tool is running as a background task' + (id ? ` with task id: ${id}\nTask Description: Build` : ''),
    });
    const prefix = [
      { step_index: 0, type: 'USER_INPUT', content: 'Build' }, run(1, oldId),
      { step_index: 2, type: 'USER_INPUT', content: 'Follow up' },
      ...(disposition === 'stopped' ? [{ step_index: 4, type: 'SYSTEM_MESSAGE',
        content: '[Message] sender=system content=[Notice] All your subagents and background tasks have been stopped due to server restart.' }] : []),
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Follow-up answer' },
    ];
    mkdirSync(dirname(rolloutPath), { recursive: true });
    writeFileSync(rolloutPath, prefix.map(record => JSON.stringify(record)).join('\n') + '\n');
    const quiet = drainAntigravityTranscript(rolloutPath, 0, {}, { flushTrailingFinal: true });
    expect(quiet.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual(['Follow-up answer']);

    // These rows can land between the worker's EOF baseline and its history scan.
    const tail = [
      { step_index: 6, type: 'USER_INPUT', content: 'Run another command' }, run(7),
      { step_index: 8, type: 'SYSTEM_MESSAGE', content: `[Message] sender=${oldId} content=Command finished` },
      ...(disposition === 'stopped' ? [run(3, 'work/task-late')] : []),
      { step_index: 9, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting for the new command' },
    ];
    appendFileSync(rolloutPath, tail.map(record => JSON.stringify(record)).join('\n') + '\n');
    const { state: restored, queue } = reconcileQuietBaseline(rolloutPath, quiet.newOffset);
    expect(queue.peek()).toHaveLength(0);
    expect(queue.scheduledTaskIds().size).toBe(0);
    expect(restored?.provisionalFinal).toBeUndefined();
    for (const state of [quiet.state, restored]) {
      const next = drainAntigravityTranscript(rolloutPath, quiet.newOffset, state, { flushTrailingFinal: true });
      expect(next.state.hasPendingAnonymousTask).toBe(true);
      expect(next.state.pendingTaskIds).toBeUndefined();
      expect(next.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
    }
  });

  it('recognizes a replacement between quiet EOF attach and the first live drain', () => {
    const { rolloutPath } = fixture();
    const prefix = [
      { step_index: 50, type: 'USER_INPUT', content: 'Previous request' },
      { step_index: 51, type: 'SYSTEM_MESSAGE',
        content: '[Message] sender=system content=[Notice] All your subagents and background tasks have been stopped due to server restart.' },
      { step_index: 52, type: 'PLANNER_RESPONSE', content: 'Previous answer' },
      { step_index: 53, type: 'CHECKPOINT', content: 'previous state'.repeat(30) },
    ].map(record => JSON.stringify(record)).join('\n') + '\n';
    mkdirSync(dirname(rolloutPath), { recursive: true });
    writeFileSync(rolloutPath, prefix);
    const baseline = Buffer.byteLength(prefix);
    const restored = reconcileQuietBaseline(rolloutPath, baseline);
    const replacement = rolloutPath + '.replacement';
    writeFileSync(replacement, [
      { step_index: 52, type: 'PLANNER_RESPONSE', content: 'Previous answer' },
      { step_index: 0, type: 'USER_INPUT', content: 'New request' },
      { step_index: 1, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task' },
      { step_index: 2, type: 'PLANNER_RESPONSE', content: 'Waiting for the new command' },
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    renameSync(replacement, rolloutPath);
    const next = drainAntigravityTranscript(rolloutPath, baseline, restored.state, { flushTrailingFinal: true });
    expect(next.reanchored).toBe(true);
    expect(next.state.hasPendingAnonymousTask).toBe(true);
    expect(next.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('restores the restart cursor from a quiet scheduled frontier before a late stop arrives', () => {
    const { path, rolloutPath } = fixture();
    const cron = 'work/task-cron';
    const command = 'work/task-build';
    const stop = (step: number) => ({ step_index: step, type: 'SYSTEM_MESSAGE', status: 'DONE', source: 'SYSTEM',
      content: '[Message] sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.' });
    const running = (step: number, taskId: string, description: string) => ({
      step_index: step, type: 'GENERIC', status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${taskId}\nTask Description: ${description}`,
    });
    const records = [
      stop(1), running(2, command, 'Build'),
      { step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Schedule checks' },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE',
        tool_calls: [{ name: 'schedule', args: { IsDaemon: true, CronExpression: '0 10 * * *', Prompt: 'Check' } }] },
      running(7, cron, 'Cron: 0 10 * * *, Prompt: Check'),
      { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Scheduled' },
    ];
    mkdirSync(dirname(rolloutPath), { recursive: true });
    writeFileSync(rolloutPath, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    const live = drainAntigravityTranscript(rolloutPath, 0, {}, { flushTrailingFinal: true });
    const queue = new CodexBridgeQueue();
    queue.absorb(live.events);
    checkpointQuietFrontier(path, rolloutPath, queue, live);
    const frontier = readAntigravityScheduledRecovery(path).frontier!;
    expect(frontier.antigravityCursor.lastServerRestartStep).toBe(1);
    appendFileSync(rolloutPath, JSON.stringify(stop(5)) + '\n');
    const restarted = drainAntigravityTranscript(rolloutPath, frontier.offsetAtMark, {
      ...frontier.antigravityCursor, ...antigravityStateFromScheduledFrontier(frontier.scheduledFrontier),
    });
    expect(restarted.state.activeDaemonTaskIds).toEqual([cron]);
    expect(restarted.events.filter(e => e.kind === 'scheduled_task_retired')).toEqual([]);
    expect(restarted.state.releasedOrphanTaskIds).toContain(command);
  });

  it('round-trips a quiet frontier and stable open-fire identity without marking output delivered', () => {
    const { path, rolloutPath, frontier, fire } = fixture();
    writeAntigravityScheduledRecovery(path, { frontier, openFires: [fire] });
    expect(readAntigravityScheduledRecovery(path)).toEqual({ frontier, openFires: [fire] });
    expect(antigravityScheduledRecoveryEntries(readAntigravityScheduledRecovery(path), rolloutPath)
      .map(entry => entry.turnId)).toEqual([ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID, fire.turnId]);
    expect(readBridgeTurnJournal(path).every(entry => entry.pendingFinal === undefined)).toBe(true);
  });

  it('preserves one-shot TimerCondition metadata through a quiet frontier and retires on a post-restore wake', () => {
    const { path, rolloutPath, frontier } = fixture();
    const timerId = 'cid/task-timer';
    const commandId = 'cid/task-command';
    mkdirSync(dirname(rolloutPath), { recursive: true });
    const launchRecords = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nWait for CI\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 60, Prompt: 'Check CI', TimerCondition: 'any' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${timerId}\nTask Description: Timer: 60s, Prompt: Check CI` },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting.' },
    ];
    writeFileSync(rolloutPath, launchRecords.map(record => JSON.stringify(record)).join('\n') + '\n');
    const launch = drainAntigravityTranscript(rolloutPath, 0, {}, { flushTrailingFinal: true });
    const quietFrontier: AntigravityScheduledFrontierEntry = {
      ...frontier,
      scheduledFrontier: antigravityScheduledFrontierFromState(launch.state),
      offsetAtMark: launch.newOffset,
    };
    writeAntigravityScheduledRecovery(path, { frontier: quietFrontier, openFires: [] });

    const restoredFrontier = readAntigravityScheduledRecovery(path).frontier!;
    const restoredState = antigravityStateFromScheduledFrontier(restoredFrontier.scheduledFrontier);
    expect(restoredState.oneShotScheduleTimers).toEqual([
      { taskId: timerId, runningStep: 2, timerCondition: { kind: 'any' } },
    ]);
    const wakeAt = new Date().toISOString();
    appendFileSync(rolloutPath, JSON.stringify({
      step_index: 10,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: wakeAt,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${wakeAt} sender=${commandId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${commandId}" finished with result: code 0\n</SYSTEM_MESSAGE>`,
    }) + '\n');
    const replay = drainAntigravityTranscript(rolloutPath, launch.newOffset, restoredState, { flushTrailingFinal: true });
    expect(replay.events.some(event => event.kind === 'scheduled_task_retired' && event.scheduledTaskId === timerId)).toBe(true);
    expect(replay.state.oneShotScheduleTaskIds).toBeUndefined();
    expect(replay.state.activeDaemonTaskIds).toBeUndefined();
  });

  it('reapplies an open fire’s create-time reply routing after one-shot retirement removed its task anchor', () => {
    const { fire } = fixture();
    const queue = new CodexBridgeQueue(() => 5_000);
    // Natural one-shot retirement deletes this task from the durable anchor map
    // before the reply final is staged. The open fire is the surviving proof.
    queue.restoreScheduledTaskAnchors(new Map());
    const wake: CodexBridgeEvent = {
      kind: 'scheduled_turn_start', timestampMs: 1_100, text: '', uuid: 'wake-one-shot',
      scheduledTaskId: fire.scheduledFire.taskId, scheduledFireId: fire.scheduledFire.fireId,
    };
    const retired: CodexBridgeEvent = {
      kind: 'scheduled_task_retired', timestampMs: 1_101, text: '', uuid: 'retire-one-shot',
      scheduledTaskId: fire.scheduledFire.taskId,
    };
    const final: CodexBridgeEvent = {
      kind: 'assistant_final', timestampMs: 1_102, text: 'recovered one-shot reply', uuid: 'final-one-shot',
    };
    queue.ingest([wake, retired, final]);
    expect(queue.peek().find(turn => turn.turnId === fire.turnId)?.replyAnchorTurnId).toBeUndefined();

    reapplyAntigravityScheduledFireRouting(queue.peek(), [fire]);
    expect(queue.peek().find(turn => turn.turnId === fire.turnId)).toMatchObject({
      replyAnchorTurnId: 'om_origin', replyContextTurnId: 'om_context',
    });
    expect(queue.drainEmittable()).toMatchObject([{
      turnId: fire.turnId, replyAnchorTurnId: 'om_origin', finalText: 'recovered one-shot reply',
    }]);
  });

  it('keeps the durable anchor through a crash between one-shot retirement and the open-fire checkpoint', () => {
    const { path, rolloutPath, frontier } = fixture();
    const anchorPath = join(dirname(path), 'session.cron-anchors.json');
    const taskId = 'cid/task-timer';
    const fireId = `${taskId}@step-10`;
    writeAntigravityScheduledRecovery(path, { frontier, openFires: [] });
    upsertScheduledTaskAnchor(anchorPath, taskId, 'om_origin', 1_000);
    const wake: CodexBridgeEvent = {
      kind: 'scheduled_turn_start', timestampMs: 1_100, text: '', uuid: 'wake-crash-window',
      scheduledTaskId: taskId, scheduledFireId: fireId,
    };
    const retired: CodexBridgeEvent = {
      kind: 'scheduled_task_retired', timestampMs: 1_101, text: '', uuid: 'retire-crash-window', scheduledTaskId: taskId,
    };
    const final: CodexBridgeEvent = {
      kind: 'assistant_final', timestampMs: 1_102, text: 'reply before the crash', uuid: 'final-crash-window',
    };
    const live = new CodexBridgeQueue(() => 1_200);
    live.restoreScheduledTaskAnchors(readScheduledTaskAnchors(anchorPath));
    live.setScheduledTaskAnchorObserver(
      (id, anchor) => upsertScheduledTaskAnchor(anchorPath, id, anchor, 1_100),
      id => deleteScheduledTaskAnchor(anchorPath, id),
    );
    live.ingest([wake, retired, final]);
    expect(live.peek().find(turn => turn.isScheduled)?.replyAnchorTurnId).toBe('om_origin');
    expect(readScheduledTaskAnchors(anchorPath).get(taskId)).toBe('om_origin');
    // Crash here: retirement was observed, but no open-fire checkpoint was written.
    expect(readAntigravityScheduledRecovery(path).openFires).toEqual([]);

    const recovered = new CodexBridgeQueue(() => 1_300);
    recovered.restoreScheduledTaskAnchors(readScheduledTaskAnchors(anchorPath));
    recovered.ingest([wake, retired, final]);
    reapplyAntigravityScheduledFireRouting(
      recovered.peek(),
      antigravityScheduledRecoveryEntries(readAntigravityScheduledRecovery(path), rolloutPath),
    );
    expect(recovered.drainEmittable()).toMatchObject([{
      turnId: `scheduled-${fireId}`, replyAnchorTurnId: 'om_origin', finalText: 'reply before the crash',
    }]);

    // Once the open fire itself is durable, the deferred deletion may commit.
    const liveTurn = live.peek().find(turn => turn.isScheduled)!;
    writeAntigravityScheduledRecovery(path, {
      frontier,
      openFires: [{
        turnId: liveTurn.turnId,
        scheduledFire: {
          fireId, taskId,
          ...(liveTurn.replyAnchorTurnId ? { replyAnchorTurnId: liveTurn.replyAnchorTurnId } : {}),
          ...(liveTurn.replyContextTurnId ? { replyContextTurnId: liveTurn.replyContextTurnId } : {}),
        },
        markTimeMs: liveTurn.markTimeMs ?? frontier.markTimeMs,
        jsonlPath: rolloutPath,
        offsetAtMark: 140,
        antigravityCursor: frontier.antigravityCursor,
      }],
    });
    live.commitScheduledTaskAnchorRetirements([taskId]);
    expect(readScheduledTaskAnchors(anchorPath).get(taskId)).toBeUndefined();
  });

  it('commits deferred anchor deletion at a quiet frontier while another cron survives', () => {
    const { path, rolloutPath } = fixture();
    const anchorPath = join(dirname(path), 'session.cron-anchors.json');
    const cronId = 'cid/task-cron';
    const timerId = 'cid/task-timer';
    const launchRecords = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nCreate cron\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { CronExpression: '0 10 * * *', IsDaemon: true, Prompt: 'Cron report' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${cronId}\nTask Description: Cron: 0 10 * * *, Prompt: Cron report` },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Cron set.' },
      { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nCreate timer\n</USER_REQUEST>' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 60, Prompt: 'Timer report' } }] },
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${timerId}\nTask Description: Timer: 60s, Prompt: Timer report` },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Timer set.' },
    ];
    mkdirSync(dirname(rolloutPath), { recursive: true });
    writeFileSync(rolloutPath, launchRecords.map(record => JSON.stringify(record)).join('\n') + '\n');
    const launch = drainAntigravityTranscript(rolloutPath, 0, {}, { flushTrailingFinal: true });
    const frontier: AntigravityScheduledFrontierEntry = {
      turnId: ANTIGRAVITY_SCHEDULED_FRONTIER_TURN_ID,
      scheduledFrontier: antigravityScheduledFrontierFromState(launch.state),
      markTimeMs: 50_000,
      jsonlPath: rolloutPath,
      offsetAtMark: launch.newOffset,
      antigravityCursor: {
        transcriptPath: launch.state.transcriptPath!,
        transcriptFileIdentity: launch.state.transcriptFileIdentity!,
        ...(launch.state.transcriptMaxStepIndex !== undefined ? { transcriptMaxStepIndex: launch.state.transcriptMaxStepIndex } : {}),
        ...(launch.state.transcriptConsumedSteps ? { transcriptConsumedSteps: launch.state.transcriptConsumedSteps } : {}),
        ...(launch.state.transcriptConsumedRecordIds ? { transcriptConsumedRecordIds: launch.state.transcriptConsumedRecordIds } : {}),
        transcriptTail: launch.state.transcriptTail!,
        transcriptCursorComplete: true,
        ...(launch.state.transcriptGeneration !== undefined ? { transcriptGeneration: launch.state.transcriptGeneration } : {}),
      },
    };
    writeAntigravityScheduledRecovery(path, { frontier, openFires: [] });
    upsertScheduledTaskAnchor(anchorPath, cronId, 'om_cron', 50_000);
    upsertScheduledTaskAnchor(anchorPath, timerId, 'om_timer', 50_000);

    const wakeAt = new Date(110_000).toISOString();
    appendFileSync(rolloutPath, [
      { step_index: 10, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: wakeAt,
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${wakeAt} sender=${timerId} priority=MESSAGE_PRIORITY_HIGH content=Timer report\n</SYSTEM_MESSAGE>` },
      { step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: wakeAt, content: 'Timer reply.' },
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    const replay = drainAntigravityTranscript(rolloutPath, frontier.offsetAtMark, {
      ...frontier.antigravityCursor,
      ...antigravityStateFromScheduledFrontier(frontier.scheduledFrontier),
    } as AntigravityTranscriptState, { flushTrailingFinal: true });
    const queue = new CodexBridgeQueue(() => 110_000);
    queue.restoreScheduledTaskAnchors(readScheduledTaskAnchors(anchorPath));
    queue.setScheduledTaskAnchorObserver(
      (id, anchor) => upsertScheduledTaskAnchor(anchorPath, id, anchor, 110_000),
      id => deleteScheduledTaskAnchor(anchorPath, id),
    );
    queue.ingest(replay.events);
    expect(queue.drainEmittable()).toHaveLength(1);
    expect(readScheduledTaskAnchors(anchorPath).get(timerId)).toBe('om_timer');
    expect([...queue.scheduledTaskIds()]).toEqual([cronId]);

    checkpointQuietFrontier(path, rolloutPath, queue, replay);

    const advanced = readAntigravityScheduledRecovery(path);
    expect(advanced.frontier?.offsetAtMark).toBe(replay.newOffset);
    expect(advanced.openFires).toEqual([]);
    expect(readScheduledTaskAnchors(anchorPath).get(timerId)).toBeUndefined();
    expect(readScheduledTaskAnchors(anchorPath).get(cronId)).toBe('om_cron');

    const restarted = new CodexBridgeQueue(() => 112_000);
    restarted.restoreScheduledTaskAnchors(readScheduledTaskAnchors(anchorPath));
    const restartedFrontier = advanced.frontier!;
    const restartReplay = drainAntigravityTranscript(rolloutPath, restartedFrontier.offsetAtMark, {
      ...restartedFrontier.antigravityCursor,
      ...antigravityStateFromScheduledFrontier(restartedFrontier.scheduledFrontier),
    } as AntigravityTranscriptState, { flushTrailingFinal: true });
    restarted.ingest(restartReplay.events);
    expect(restartReplay.events).toEqual([]);
    expect([...restarted.scheduledTaskIds()]).toEqual([cronId]);
    expect(restartReplay.state.activeDaemonTaskIds).toEqual([cronId]);
  });

  it('fails closed for an incomplete cursor, another conversation, or fires without a frontier', () => {
    const { path, rolloutPath, frontier, fire } = fixture();
    writeAntigravityScheduledRecovery(path, { frontier, openFires: [fire] });
    expect(antigravityScheduledRecoveryEntries(readAntigravityScheduledRecovery(path), join(rolloutPath, '..', '..', 'other', 'logs', 'transcript.jsonl'))).toEqual([]);
    writeAntigravityScheduledRecovery(path, {
      frontier: { ...frontier, antigravityCursor: { ...frontier.antigravityCursor, transcriptCursorComplete: false } },
      openFires: [],
    });
    expect(antigravityScheduledRecoveryEntries(readAntigravityScheduledRecovery(path), rolloutPath)).toEqual([]);
    expect(() => writeAntigravityScheduledRecovery(path, { openFires: [fire] })).toThrow();
  });

  it('clears the sidecar after every scheduled task is retired', () => {
    const { path, frontier } = fixture();
    writeAntigravityScheduledRecovery(path, { frontier, openFires: [] });
    expect(readAntigravityScheduledRecovery(path).frontier).toBeDefined();
    clearAntigravityScheduledRecovery(path);
    expect(readAntigravityScheduledRecovery(path)).toEqual({ openFires: [] });
  });

  it('reconciles a multi-megabyte history through the chunked JSONL reader', () => {
    const { path, rolloutPath } = fixture();
    const cronId = 'cid/task-large-history';
    const records = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\ncreate\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: 'report' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${cronId}\nTask Description: Cron: */5 * * * *, Prompt: report\n` },
    ];
    for (let i = 0; i < 2_000; i++) {
      records.push({ step_index: i + 3, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', content: 'x'.repeat(1024) });
    }
    mkdirSync(dirname(rolloutPath), { recursive: true });
    writeFileSync(rolloutPath, records.map(record => JSON.stringify(record)).join('\n') + '\n');
    const reconciled = reconcileAntigravityDaemonHistory(rolloutPath, new Set([cronId]));
    expect(reconciled.state.activeDaemonTaskIds).toEqual([cronId]);
    expect(reconciled.events.filter(event => event.kind === 'scheduled_task_created')).toHaveLength(1);
  });
});
