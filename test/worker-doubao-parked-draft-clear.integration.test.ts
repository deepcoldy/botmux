import { describe, expect, it } from 'vitest';
import { finishFirstTurn, pause, startScenario, tmuxAvailable } from './helpers/worker-doubao-scenario.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao parked draft cleared by hand', () => {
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
});
