import { describe, expect, it } from 'vitest';
import type { DaemonToWorker } from '../src/types.js';
import { child, finishFirstTurn, pause, startScenario, tmuxAvailable } from './helpers/worker-doubao-scenario.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao export outage and cancellation recovery', () => {

  it('keeps the full 60s recovery window when a transient export outage crosses the legacy 20s watchdog', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await s.waitUntil(() => s.assignmentText().includes('first task'), 'first native start', 30_000);
    const readyBefore = s.messages.filter(msg => msg.type === 'prompt_ready').length;
    s.control('export-error');
    s.control('finish-1', 'RECOVERED_AFTER_LEGACY_WATCHDOG');
    await s.waitUntil(() => s.messages.filter(msg => msg.type === 'prompt_ready').length > readyBefore,
      'idle with export temporarily unavailable', 30_000);
    await pause(24_000);
    expect(s.finals('om_turn_1')).toEqual([]);
    expect(s.messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_turn_1')).toEqual([]);
    s.clear('export-error');
    await s.waitUntil(() => s.finals('om_turn_1').length > 0, 'answer after export recovery', 20_000);
    await pause(1_500);
    expect(s.finals('om_turn_1').map(msg => (msg as { content: string }).content))
      .toEqual(['RECOVERED_AFTER_LEGACY_WATCHDOG']);
    expect(s.messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_turn_1'))
      .toEqual([expect.objectContaining({ status: 'completed' })]);
  }, 80_000);

  it('never submits a delayed paste after the user stops it, and holds the successor off that draft', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    s.control('paste-hold');
    s.sendMessage('om_turn_2', 'stopped while waiting\u0001for clipboard');
    await s.waitUntil(() => s.pastes('stopped while waiting') === 1, 'pending paste bytes delivered');
    child!.send({ type: 'interrupt_turn', requestId: 'stop-paste', turnId: 'om_turn_2' } satisfies DaemonToWorker);
    await s.waitUntil(() => s.messages.some(msg => msg.type === 'turn_interrupt_result' && msg.requestId === 'stop-paste'), 'stop handled');
    s.sendMessage('om_turn_3', 'successor must wait for cleared composer');
    s.clear('paste-hold');
    await s.waitUntil(() => s.pane().includes('stopped while waiting'), 'cancelled paste remains a draft');
    await pause(2000);
    expect(s.assignmentText()).not.toContain('stopped while waiting');
    expect(s.pastes('successor must wait')).toBe(0);
    expect(s.finals('om_turn_2')).toEqual([]);
    s.pressInTerminal('C-u');
    await s.waitUntil(() => s.assignmentText().includes('successor must wait'), 'successor submitted after clearing', 90_000);
    s.control('finish-2', 'SUCCESSOR_ONLY');
    await s.waitUntil(() => s.finals('om_turn_3').length > 0, 'successor final', 30_000);
    expect(s.finals('om_turn_3').map(msg => (msg as { content: string }).content)).toEqual(['SUCCESSOR_ONLY']);
  }, 150_000);
});
