import { appendFileSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { WorkerToDaemon } from '../src/types.js';
import { finishFirstTurn, pause, startScenario, tmuxAvailable } from './helpers/worker-doubao-scenario.js';
import { WebSocket } from './helpers/node-ws.js';
import { commitDoubaoExportMode, doubaoExportOwnsTerminals } from '../src/services/doubao-export-recovery.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao export legacy input recovery', () => {
  it.each(['tmux', 'pty'] as const)('recovers one verbatim legacy answer on %s without reopening the raw log', async backend => {
    const s = startScenario({ backend });
    commitDoubaoExportMode(s.dataDir, s.trajectory);
    s.control('export-unsupported', 'invalid_arguments: 未知命令或选项，请运行 `doubao --help` 查看用法\n');
    await s.waitUntil(() => s.assignmentText().includes('first task'), 'current assignment', 30_000);
    s.control('finish-1', '已使用相关工具\n\nNATIVE_ANSWER');
    await s.waitUntil(() => s.finals('om_turn_1').length > 0, 'legacy answer', 24_000);
    await pause(1_500);
    expect(s.finals('om_turn_1')).toMatchObject([{ content: '已使用相关工具\n\nNATIVE_ANSWER' }]);
    expect(s.uncollected('om_turn_1')).toEqual([]);
    expect(s.pastes('first task')).toBe(1);
    expect(doubaoExportOwnsTerminals(s.dataDir, s.trajectory)).toBe(true);
    expect(s.messages.filter(m => m.type === 'turn_terminal' && m.turnId === 'om_turn_1'))
      .toEqual([expect.objectContaining({ status: 'completed' })]);
  }, 65_000);

  it.each([['tmux', false], ['pty', false], ['tmux', true]] as const)(
    'keeps the original turn when interaction.ask exposes a quiet composer on %s (export-only=%s)', async (backend, exportOnly) => {
    const s = startScenario({ fresh: true, backend, exportOnly });
    await s.waitUntil(() => s.assignmentText().includes('first task'), 'first native start');
    if (exportOnly) commitDoubaoExportMode(s.dataDir, s.trajectory);
    appendFileSync(s.trajectory, JSON.stringify({ role: 'assistant', tool_calls: [
      { id: 'ask-1', function: { name: 'interaction.ask', arguments: '{}' } },
    ] }) + '\n' + JSON.stringify({ role: 'user', content: 'Continue with the plan.' }) + '\n');
    await s.waitUntil(() => s.messages.some(m => m.type === 'thinking_update'
      && m.entries.some(e => e.kind === 'tool_call' && e.id === 'ask-1')), 'question attributed');
    if (exportOnly) {
      // A late final from an earlier turn must stay ignored through reattach.
      appendFileSync(s.trajectory, JSON.stringify({ role: 'assistant', content: 'STALE_FINAL' }) + '\n');
    }
    const before = s.messages.length;
    s.control('question-1');
    if (backend === 'tmux') await s.waitUntil(() => s.pane().includes('Pick a target'), 'question page');
    await pause(5_000);
    expect(s.messages.slice(before).some(m => m.type === 'prompt_ready')).toBe(false);
    expect(s.uncollected('om_turn_1')).toEqual([]);
    if (backend === 'tmux') {
      // Only the observer restarts. The CLI still owns the same dialog.
      await s.restartObserver();
      await s.waitUntil(() => s.messages.filter(m => m.type === 'ready').length >= 2, 'reattached');
      await pause(5_000);
      expect(s.messages.slice(before).some(m => m.type === 'prompt_ready')).toBe(false);
      expect(s.pastes('first task')).toBe(1);
    }
    appendFileSync(s.trajectory, JSON.stringify({ role: 'tool', tool_call_id: 'ask-1', content: 'selected' }) + '\n');
    s.control('finish-1', 'ANSWER_AFTER_QUESTION');
    await s.waitUntil(() => s.finals('om_turn_1').length > 0, 'original answer');
    await s.waitUntil(() => s.messages.slice(before).some(m => m.type === 'prompt_ready'), 'composer released');
    expect(s.finals('om_turn_1')).toMatchObject([{ content: 'ANSWER_AFTER_QUESTION' }]);
    expect(doubaoExportOwnsTerminals(s.dataDir, s.trajectory)).toBe(exportOnly);
  }, 100_000);

  it.each(['tmux', 'pty'] as const)('recovers repeated Web-terminal input after export-only recovery on %s', async backend => {
    const s = startScenario({ fresh: true, exportOnly: true, backend, localSync: true });
    await finishFirstTurn(s);
    const ready = s.messages.find(msg => msg.type === 'ready') as Extract<WorkerToDaemon, { type: 'ready' }>;
    const web = new WebSocket(`ws://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`);
    try {
      await new Promise<void>((resolve, reject) => { web.once('open', resolve); web.once('error', reject); });
      const localIds: string[] = [];
      for (const [n, answer] of [[2, 'LOCAL_FIRST'], [3, 'LOCAL_REPEAT']] as const) {
        web.send(JSON.stringify({ type: 'input', data: 'typed in native terminal\x13' }));
        await s.waitUntil(() => s.messages.filter(msg => msg.type === 'terminal_turn_started').length === n - 1, 'local input attributed');
        const local = s.messages.filter(msg => msg.type === 'terminal_turn_started').at(-1) as Extract<WorkerToDaemon, { type: 'terminal_turn_started' }>;
        localIds.push(local.turnId);
        if (n === 3) {
          appendFileSync(s.trajectory, JSON.stringify({ role: 'assistant', content: 'LOCAL_FIRST' }) + '\n');
          await pause(1_500);
          expect(s.finals(local.turnId)).toEqual([]);
        } else expect(readFileSync(s.trajectory, 'utf8')).toBe('');
        s.control(`finish-${n}`, answer);
        await s.waitUntil(() => s.finals(local.turnId).length > 0, 'local export response', 30_000);
        expect(s.finals(local.turnId).map(msg => (msg as { content: string }).content)).toEqual([answer]);
      }
      await pause(1_500);
      expect(new Set(localIds).size).toBe(localIds.length);
      expect(s.finals(localIds[0]!)).toHaveLength(1);
      expect(s.finals(localIds[1]!)).toHaveLength(1);
    } finally { web.close(); }
  }, 100_000);
});
