import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { child, finishFirstTurn, pause, root, sessionName, startScenario, tmuxAvailable, tmuxEnv } from './helpers/worker-doubao-scenario.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao input accepted while the CLI is busy', () => {
  it('holds a follow-up in botmux while Doubao is still running, then delivers it and its reply', async () => {
    const s = startScenario({ submitDelayMs: 3_000 });
    await s.waitUntil(() => s.messages.some(msg => msg.type === 'ready'), 'worker ready');
    await s.waitUntil(() => s.pastes('first task') === 1, 'turn 1 pasted', 30_000);
    // Arrives while turn 1's write still waits for its receipt.
    s.sendMessage('om_turn_2', 'second task: summarize the failures');
    await s.waitUntil(() => s.assignmentText().includes('first task'), 'turn 1 native start', 30_000);
    await pause(1_000);
    // Doubao writes a content-only assistant record mid-turn and keeps
    // running tools; its busy footer stays on screen.
    s.control('midfinal-1', 'Interim note.');
    // Well past the 20s pre-start lease that used to expire the follow-up.
    await pause(26_000);
    // Nothing is typed into Doubao while it visibly works.
    expect(s.pastes('second task: summarize the failures')).toBe(0);
    expect(s.uncollected('om_turn_2')).toEqual([]);

    s.control('finish-1', 'FIRST_ANSWER');
    await s.waitUntil(() => s.assignmentText().includes('second task'), 'turn 2 native start', 30_000);
    s.control('finish-2', 'SECOND_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'turn 2 reply forwarded');
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['SECOND_ANSWER']);
    expect(s.uncollected('om_turn_2')).toEqual([]);
    expect(s.pastes('second task: summarize the failures')).toBe(1);
  }, 120_000);

  it('keeps an input that Doubao queued behind its own work attributable until Doubao sends it', async () => {
    const s = startScenario();
    await finishFirstTurn(s);
    // Doubao looks idle, but the Enter finds it busy with work that is not a
    // botmux turn: the input waits in Doubao's own send queue.
    s.control('background-busy');
    s.sendMessage('om_turn_2', 'second task: summarize the failures');
    await s.waitUntil(() => s.pastes('second task: summarize the failures') === 1, 'turn 2 pasted');
    await pause(30_000);
    expect(s.assignmentText()).not.toContain('second task');
    expect(s.uncollected('om_turn_2')).toEqual([]);

    s.clear('background-busy');
    await s.waitUntil(() => s.assignmentText().includes('second task'), 'turn 2 native start', 15_000);
    s.control('finish-2', 'SECOND_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'turn 2 reply forwarded');
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['SECOND_ANSWER']);
    expect(s.notices('om_turn_2')).toEqual([]);
    expect(s.pastes('second task: summarize the failures')).toBe(1);
  }, 120_000);

  it('stops holding once the queued input is removed in Doubao, reports it once and keeps the session usable', async () => {
    const s = startScenario();
    await finishFirstTurn(s);
    s.control('background-busy');
    s.sendMessage('om_turn_2', 'second task: summarize the failures');
    await s.waitUntil(() => s.pastes('second task: summarize the failures') === 1, 'turn 2 pasted');
    await pause(5_000);
    // The user removes it from Doubao's queue; Doubao then goes idle without sending it.
    s.control('drop-queue');
    s.clear('background-busy');
    await s.waitUntil(() => s.uncollected('om_turn_2').length > 0, 'uncollected notice once the hold ends', 40_000);
    expect(s.assignmentText()).not.toContain('second task');

    s.clear('drop-queue');
    s.sendMessage('om_turn_3', 'third task: list the owners');
    await s.waitUntil(() => s.assignmentText().includes('third task'), 'next input delivered', 20_000);
    s.control('finish-2', 'THIRD_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_3').length > 0, 'next reply forwarded');
    await pause(1_500);
    expect(s.uncollected('om_turn_2')).toHaveLength(1);
    expect(s.finals('om_turn_2')).toEqual([]);
    expect(s.finals('om_turn_3').map(msg => (msg as { content: string }).content)).toEqual(['THIRD_ANSWER']);
    expect(s.pastes('second task: summarize the failures')).toBe(1);
  }, 120_000);

  it('keeps a draft Doubao did not submit for a manual Enter, holding later input instead of re-pasting', async () => {
    const s = startScenario();
    await finishFirstTurn(s);
    // Doubao's composer refuses the Enter (canSubmit=false): the draft stays.
    s.control('drop-enter');
    s.sendMessage('om_turn_2', 'second task: summarize the failures');
    await s.waitUntil(() => s.logs.some(line => line.includes('Quarantined input delivery')), 'unconfirmed submit quarantined', 30_000);
    // A follow-up must not be pasted onto the parked draft.
    s.sendMessage('om_turn_3', 'third task: list the owners');
    // The user is told once that the submit was not confirmed.
    // Two 20s receipt rechecks precede the single warning.
    await s.waitUntil(() => s.notices('om_turn_2').length > 0, 'unconfirmed-submit notice', 75_000);
    await pause(5_000);
    expect(s.pastes('third task: list the owners')).toBe(0);
    expect(s.uncollected('om_turn_2')).toEqual([]);

    // Well after every lease, the user submits the parked draft by hand.
    s.clear('drop-enter');
    s.pressEnterInTerminal();
    await s.waitUntil(() => s.assignmentText().includes('second task'), 'manual submit reaches Doubao', 10_000);
    s.control('finish-2', 'SECOND_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'late reply forwarded');
    // The held follow-up goes out only after that turn, as its own input.
    await s.waitUntil(() => s.assignmentText().includes('third task'), 'held follow-up delivered', 20_000);
    s.control('finish-3', 'THIRD_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_3').length > 0, 'follow-up reply forwarded');
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['SECOND_ANSWER']);
    expect(s.finals('om_turn_3').map(msg => (msg as { content: string }).content)).toEqual(['THIRD_ANSWER']);
    expect(s.pastes('second task: summarize the failures')).toBe(1);
    expect(s.pastes('third task: list the owners')).toBe(1);
    expect(s.assignmentText().split('third task').length - 1).toBe(1);
  }, 180_000);

  it.each([
    ['an ordinary turn', undefined],
    ['a durable delivery attempt', 1],
  ] as const)('stops holding later input once the parked draft of %s is cleared by hand', async (_kind, dispatchAttempt) => {
    const s = startScenario();
    await finishFirstTurn(s);
    s.control('drop-enter');
    s.sendMessage('om_turn_2', 'second task: summarize the failures', dispatchAttempt);
    await s.waitUntil(() => s.logs.some(line => line.includes('Quarantined input delivery')), 'unconfirmed submit quarantined', 30_000);
    // The user deletes the draft in the Web terminal instead of submitting it.
    s.clear('drop-enter');
    for (let i = 0; i < 20 && !s.pane().includes('Ask Doubao to do anything'); i++) {
      s.pressInTerminal(...Array(120).fill('BSpace'));
      await pause(300);
    }
    s.sendMessage('om_turn_3', 'third task: list the owners');
    await s.waitUntil(() => s.assignmentText().includes('third task'), 'held follow-up delivered after the draft is gone', 90_000);
    s.control('finish-2', 'THIRD_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_3').length > 0, 'follow-up reply forwarded');
    await pause(1_500);
    expect(s.finals('om_turn_3').map(msg => (msg as { content: string }).content)).toEqual(['THIRD_ANSWER']);
    expect(s.finals('om_turn_2')).toEqual([]);
    // An ordinary turn is told once that it was not submitted (a durable
    // attempt settles through its receiver instead); never re-pasted.
    expect(s.notices('om_turn_2')).toHaveLength(dispatchAttempt === undefined ? 1 : 0);
    expect(s.pastes('second task: summarize the failures')).toBe(1);
    expect(s.pastes('third task: list the owners')).toBe(1);
  }, 180_000);

  it('does not let a removed queued input park the next turn behind it', async () => {
    const s = startScenario();
    await finishFirstTurn(s);
    s.control('background-busy');
    s.sendMessage('om_turn_2', 'second task: summarize the failures');
    await s.waitUntil(() => s.pastes('second task: summarize the failures') === 1, 'turn 2 pasted');
    await pause(3_000);
    // Removed from Doubao's queue by hand; the other work then ends.
    s.control('drop-queue');
    await pause(600);
    s.clear('background-busy');
    await pause(1_000);
    s.clear('drop-queue');
    await pause(1_000);
    // Within 20s of Doubao going idle the next message comes. Its receipt
    // proves the removed input will never be sent, so its own start and
    // answer are not parked behind that dead head's lease.
    s.sendMessage('om_turn_3', 'third task: list the owners');
    await s.waitUntil(() => s.assignmentText().includes('third task'), 'turn 3 native start', 30_000);
    await pause(3_000);
    s.control('finish-2', 'THIRD_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_3').length > 0, 'turn 3 reply forwarded promptly', 8_000);
    await pause(1_500);
    expect(s.finals('om_turn_3').map(msg => (msg as { content: string }).content)).toEqual(['THIRD_ANSWER']);
    expect(s.uncollected('om_turn_2')).toHaveLength(1);
    expect(s.uncollected('om_turn_3')).toEqual([]);
  }, 150_000);

  it('keeps a queued input attributable when a panel briefly covers Doubao\'s screen', async () => {
    const s = startScenario();
    await finishFirstTurn(s);
    s.control('background-busy');
    s.sendMessage('om_turn_2', 'second task: summarize the failures');
    await s.waitUntil(() => s.pastes('second task: summarize the failures') === 1, 'turn 2 pasted');
    await pause(3_000);
    // The user glances at Doubao's queue manager: footer, composer and queue
    // line are all covered for a moment, nothing is changed.
    s.control('panel');
    await pause(3_000);
    s.clear('panel');
    await pause(30_000);
    expect(s.uncollected('om_turn_2')).toEqual([]);
    s.clear('background-busy');
    await s.waitUntil(() => s.assignmentText().includes('second task'), 'turn 2 native start', 15_000);
    s.control('finish-2', 'SECOND_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'turn 2 reply forwarded');
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['SECOND_ANSWER']);
    expect(s.uncollected('om_turn_2')).toEqual([]);
  }, 150_000);

  it('collects a reply whose request row reaches trajectory.jsonl long before its assignment section', async () => {
    const s = startScenario();
    await finishFirstTurn(s);
    s.control('row-first', '15000');
    s.sendMessage('om_turn_2', 'second task: summarize the failures');
    await s.waitUntil(() => s.pastes('second task: summarize the failures') === 1, 'turn 2 pasted');
    // The answer is written while the section is still missing.
    await pause(4_000);
    s.control('finish-2', 'SECOND_ANSWER');
    await s.waitUntil(() => s.assignmentText().includes('second task'), 'turn 2 section', 30_000);
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'turn 2 reply forwarded');
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['SECOND_ANSWER']);
    expect(s.uncollected('om_turn_2')).toEqual([]);
  }, 120_000);

  it('keeps a reply whose request row came first while Doubao went idle long before the section', async () => {
    const s = startScenario();
    await finishFirstTurn(s);
    s.control('row-first', '45000');
    s.sendMessage('om_turn_2', 'second task: summarize the failures');
    await s.waitUntil(() => s.pastes('second task: summarize the failures') === 1, 'turn 2 pasted');
    // Doubao answers within seconds and is idle well past the 20s lease.
    await pause(2_000);
    s.control('finish-2', 'SECOND_ANSWER');
    await s.waitUntil(() => s.assignmentText().includes('second task'), 'turn 2 section', 60_000);
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'turn 2 reply forwarded');
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['SECOND_ANSWER']);
    expect(s.uncollected('om_turn_2')).toEqual([]);
  }, 150_000);

  it('keeps earlier work\'s answer away when the request row of the queued input lands a poll later', async () => {
    const s = startScenario();
    await finishFirstTurn(s);
    s.control('submit-delay', '1');
    s.control('row-after', '400');
    s.control('background-final', 'LOCAL_ANSWER_NOT_FOR_TURN_2');
    s.control('background-busy');
    s.sendMessage('om_turn_2', 'second task: summarize the failures');
    await s.waitUntil(() => s.pastes('second task: summarize the failures') === 1, 'turn 2 pasted');
    await pause(5_000);
    s.clear('background-busy');
    await s.waitUntil(() => s.assignmentText().includes('second task'), 'turn 2 native start', 15_000);
    await pause(1_500);
    s.control('finish-2', 'SECOND_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'turn 2 reply forwarded');
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['SECOND_ANSWER']);
  }, 120_000);

  it('keeps the answer of earlier work away from a queued input Doubao sends right after it', async () => {
    const s = startScenario();
    await finishFirstTurn(s);
    s.control('submit-delay', '1');
    s.control('background-final', 'LOCAL_ANSWER_NOT_FOR_TURN_2');
    s.control('background-busy');
    s.sendMessage('om_turn_2', 'second task: summarize the failures');
    await s.waitUntil(() => s.pastes('second task: summarize the failures') === 1, 'turn 2 pasted');
    await pause(5_000);
    s.clear('background-busy');
    await s.waitUntil(() => s.assignmentText().includes('second task'), 'turn 2 native start', 15_000);
    await pause(1_500);
    s.control('finish-2', 'SECOND_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'turn 2 reply forwarded');
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['SECOND_ANSWER']);
  }, 120_000);
});
