import { appendFileSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { pause, startScenario, tmuxAvailable } from './helpers/worker-doubao-scenario.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao export consecutive answers', () => {

  it.each(['tmux', 'pty'] as const)('bypasses asynchronous clipboard work and automatically collects consecutive answers on %s', async backend => {
    const s = startScenario({ fresh: true, exportOnly: true, backend, pasteDelayMs: 1600 });
    await s.waitUntil(() => s.assignmentText().includes('first task'), 'delayed paste first submit', 30_000);
    s.control('finish-1', 'FIRST_DELAYED_PASTE');
    await s.waitUntil(() => s.finals('om_turn_1').length > 0, 'first automatic final', 30_000);
    s.control('paste-delay', '2100');
    const second = 'second task\n────────\nAsk Doubao to do anything\nline four\nline five\\';
    s.sendMessage('om_turn_2', second);
    await s.waitUntil(() => s.assignmentText().includes(second), 'second automatic submit', 30_000);
    s.control('finish-2', 'SECOND_DELAYED_PASTE');
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'second automatic final', 30_000);
    await pause(1500);
    expect(s.finals('om_turn_1').map(msg => (msg as { content: string }).content)).toEqual(['FIRST_DELAYED_PASTE']);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['SECOND_DELAYED_PASTE']);
    expect(s.pastes('first task')).toBe(1);
    expect(s.pastes('line five')).toBe(1);
    expect(s.assignmentText().split(second)).toHaveLength(2);
    expect(s.notices('om_turn_2')).toEqual([]);
    expect(readFileSync(s.trajectory, 'utf8')).toBe('');
    // The tmux transport must not put large literal input in a single argv.
    const large = `third task ${'x'.repeat(140_000)}\nlarge input ends here`;
    s.sendMessage('om_turn_3', large);
    await s.waitUntil(() => s.assignmentText().includes(large), 'large input delivered intact', 30_000);
    s.control('finish-3', 'LARGE_INPUT_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_3').length > 0, 'large input answer', 30_000);
    expect(s.finals('om_turn_3').map(msg => (msg as { content: string }).content)).toEqual(['LARGE_INPUT_ANSWER']);
    expect(s.pastes('large input ends here')).toBe(1);
  }, 90_000);

  it.each(['tmux', 'pty'] as const)('export recovery collects a fresh tool-less first answer once on %s, including consecutive turns and late logs', async backend => {
    const s = startScenario({ fresh: true, exportOnly: true, backend });
    await s.waitUntil(() => s.assignmentText().includes('first task'), 'first assignment proof', 30_000);
    expect(readFileSync(s.trajectory, 'utf8')).toBe('');
    s.control('finish-1', 'EXPORTED_FIRST');
    await s.waitUntil(() => s.finals('om_turn_1').length > 0, 'exported first answer', 30_000);
    s.sendMessage('om_turn_2', 'second tool-less task');
    await s.waitUntil(() => s.assignmentText().includes('second tool-less'), 'second assignment proof', 30_000);
    // A late id-less final from the recovered first turn must never close N+1.
    appendFileSync(s.trajectory, JSON.stringify({ role: 'assistant', content: 'EXPORTED_FIRST' }) + '\n');
    await pause(2_000);
    expect(s.finals('om_turn_2')).toEqual([]);
    s.control('finish-2', 'EXPORTED_SECOND');
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'exported successor', 30_000);
    await pause(2_000);
    expect(s.finals('om_turn_1').map(msg => (msg as { content: string }).content)).toEqual(['EXPORTED_FIRST']);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['EXPORTED_SECOND']);
    expect(s.messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_turn_1')).toHaveLength(1);
    expect(s.messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_turn_2')).toHaveLength(1);
  }, 100_000);
});
