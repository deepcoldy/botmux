import { describe, expect, it } from 'vitest';
import { finishFirstTurn, pause, startScenario, tmuxAvailable } from './helpers/worker-doubao-scenario.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao queued input lifecycle', () => {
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
