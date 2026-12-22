import { describe, expect, it } from 'vitest';
import { finishFirstTurn, pause, startScenario, tmuxAvailable } from './helpers/worker-doubao-scenario.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao export draft guards', () => {

  it('never treats an opaque collapsed control-bearing paste as proof of the complete draft', async () => {
    // A >=4-line control-bearing paste folds to `[Pasted text #1 +3 lines]`.
    // Tab itself is expanded to spaces before routing on Doubao 2.41.1 (it is
    // swallowed raw and otherwise wedges the chip path), so this guard test
    // uses another control byte (SOH) that still forces a framed paste. The
    // chip is opaque: its line count and paste number do not prove ownership (a
    // settled same-line-count human replacement renders an equally stable
    // chip), so the adapter withholds the submit key and the draft is
    // quarantined for a manual submit. The stable same-size replacement race
    // is pinned deterministically in test/doubao-pty-submit.test.ts.
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    s.sendMessage('om_turn_2', 'opaque paste\u0001\nsecond line\nthird line\nfourth line');
    await s.waitUntil(() => s.pane().includes('[Pasted text'), 'opaque paste rendered');
    await s.waitUntil(() => s.logs.some(line => line.includes('Quarantined input delivery')), 'unproven draft quarantined', 30_000);
    expect(s.assignmentText()).not.toContain('opaque paste');
    expect(s.finals('om_turn_2')).toEqual([]);
    // A human may submit this draft; Botmux must never guess from its line count.
    s.pressInTerminal('C-u');
  }, 60_000);

  it('does not submit a partial or manually changed draft while a clipboard probe is pending', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    s.control('paste-hold');
    s.sendMessage('om_turn_2', 'second task with delayed\u0001clipboard');
    await s.waitUntil(() => s.pastes('second task with delayed') === 1, 'paste frame delivered');
    // A half-written draft is visible, but it is not the complete input. When
    // clipboard work finishes it must not make that mixed draft ours to submit.
    s.pressInTerminal('manual-fragment');
    await s.waitUntil(() => s.logs.some(line => line.includes('Quarantined input delivery')), 'changed draft held', 20_000);
    s.sendMessage('om_turn_3', 'successor after a changed draft');
    s.clear('paste-hold');
    await s.waitUntil(() => s.pane().includes('clipboard'), 'late paste rendered');
    await pause(1500);
    expect(s.assignmentText()).not.toContain('second task with delayed');
    expect(s.pastes('successor after a changed')).toBe(0);
    s.pressInTerminal('C-u');
    await s.waitUntil(() => s.assignmentText().includes('successor after a changed'), 'successor cleanly submitted', 90_000);
    s.control('finish-2', 'CLEAN_SUCCESSOR');
    await s.waitUntil(() => s.finals('om_turn_3').length > 0, 'clean successor final');
    expect(s.finals('om_turn_2')).toEqual([]);
    expect(s.finals('om_turn_3').map(msg => (msg as { content: string }).content)).toEqual(['CLEAN_SUCCESSOR']);
  }, 150_000);

  it('does not let paste readiness after the wait expires submit a held successor or revive the old turn', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    s.control('paste-hold');
    s.sendMessage('om_turn_2', 'late paste\u0001\nsecond line\nthird line\nfourth line');
    await s.waitUntil(() => s.pastes('late paste') === 1, 'clipboard started');
    await s.waitUntil(() => s.logs.some(line => line.includes('Quarantined input delivery')), 'bounded readiness wait ended', 30_000);
    s.sendMessage('om_turn_3', 'successor overlapping expired paste wait');
    s.clear('paste-hold');
    await s.waitUntil(() => s.pane().includes('[Pasted text'), 'paste completes after deadline');
    await pause(1500);
    expect(s.assignmentText()).not.toContain('late paste');
    expect(s.pastes('successor overlapping')).toBe(0);
    s.pressInTerminal('C-u');
    await s.waitUntil(() => s.assignmentText().includes('successor overlapping'), 'successor after clearing expired draft', 90_000);
    s.control('finish-2', 'AFTER_EXPIRED_PASTE');
    await s.waitUntil(() => s.finals('om_turn_3').length > 0, 'overlapping successor final');
    expect(s.finals('om_turn_2')).toEqual([]);
    expect(s.finals('om_turn_3').map(msg => (msg as { content: string }).content)).toEqual(['AFTER_EXPIRED_PASTE']);
  }, 150_000);
});
