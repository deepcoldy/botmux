import { describe, expect, it } from 'vitest';
import { finishFirstTurn, pause, startScenario, tmuxAvailable } from './helpers/worker-doubao-scenario.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao native turn and trajectory section arrive late', () => {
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
});
