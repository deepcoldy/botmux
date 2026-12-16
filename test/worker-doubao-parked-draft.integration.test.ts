import { describe, expect, it } from 'vitest';
import { finishFirstTurn, pause, startScenario, tmuxAvailable } from './helpers/worker-doubao-scenario.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao parked draft recovery', () => {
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
});
