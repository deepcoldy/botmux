import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DaemonToWorker } from '../src/types.js';
import { child, finishFirstTurn, pause, startScenario, tmuxAvailable } from './helpers/worker-doubao-scenario.js';
import { WorkerOutputJournal } from '../src/services/worker-output-journal.js';
import { doubaoExportOwnsTerminals } from '../src/services/doubao-export-recovery.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao export terminal and journal recovery', () => {

  it('export recovery settles an idle turn with an uncollected failure when export remains unavailable', async () => {
    const s = startScenario({ fresh: true, exportOnly: true, exportDeadlineMs: 12_000 });
    s.control('export-error');
    await s.waitUntil(() => s.assignmentText().includes('first task'), 'first assignment proof', 30_000);
    s.control('finish-1', 'ONLY_IN_TERMINAL');
    await s.waitUntil(() => s.messages.some(msg => msg.type === 'turn_terminal'
      && msg.turnId === 'om_turn_1'), 'bounded terminal', 90_000);
    expect(s.finals('om_turn_1')).toEqual([]);
    const failureNotices = () => s.messages.filter(msg => (msg.type === 'turn_display_retired'
      || msg.type === 'user_notify' && msg.kind === 'structured_turn_not_collected') && msg.turnId === 'om_turn_1');
    expect(failureNotices()).toHaveLength(1);
    expect(s.messages.find(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_turn_1'))
      .toMatchObject({ status: 'ambiguous', errorCode: 'doubao_reply_not_collected' });
    await pause(2_000);
    expect(failureNotices()).toHaveLength(1);
  }, 130_000);

  it('export recovery never publishes a stopped turn and still recovers its successor', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await s.waitUntil(() => s.assignmentText().includes('first task'), 'first assignment proof', 30_000);
    child!.send({ type: 'interrupt_turn', requestId: 'stop-first', turnId: 'om_turn_1' } satisfies DaemonToWorker);
    await s.waitUntil(() => s.messages.some(msg => msg.type === 'turn_interrupt_result'
      && msg.requestId === 'stop-first'), 'stop receipt');
    expect(s.messages.find(msg => msg.type === 'turn_interrupt_result' && msg.requestId === 'stop-first'))
      .toMatchObject({ delivered: true });
    s.sendMessage('om_turn_2', 'successor after stop');
    await s.waitUntil(() => s.assignmentText().includes('successor after stop'), 'successor proof', 30_000);
    appendFileSync(s.trajectory, JSON.stringify({ role: 'user', content: 'successor after stop' }) + '\n'
      + JSON.stringify({ role: 'assistant', content: 'LATE_STOPPED_FINAL' }) + '\n');
    await pause(1500);
    expect(s.finals('om_turn_2')).toEqual([]);
    s.control('finish-2', 'AFTER_STOP');
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'successor reply', 30_000);
    expect(s.finals('om_turn_1')).toEqual([]);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['AFTER_STOP']);
  }, 90_000);

  it('forwards an export-recovered answer without the tool status lines Doubao prefixes per tool call', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    expect(doubaoExportOwnsTerminals(s.dataDir, s.trajectory)).toBe(true);
    // Turn 2 runs one tool (the fake writes a `tool_calls` row for it) and, like
    // Doubao 2.39/2.40, its export response opens with that call's status line.
    s.clear('export-only');
    s.sendMessage('om_turn_2', 'second task with one tool call');
    await s.waitUntil(() => readFileSync(s.trajectory, 'utf8').includes('"call-2"'), 'turn 2 tool call row', 30_000);
    s.control('finish-2', '已读取 build 技能\n\nANSWER_AFTER_TOOL');
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'turn 2 export answer', 30_000);
    // Turn 3 runs no tool: an answer that merely opens like a status line is kept whole.
    s.control('export-only');
    s.sendMessage('om_turn_3', 'third task without tools');
    await s.waitUntil(() => s.assignmentText().includes('third task without tools'), 'turn 3 native start', 30_000);
    s.control('finish-3', '已完成检查\n\nANSWER_WITHOUT_TOOL');
    await s.waitUntil(() => s.finals('om_turn_3').length > 0, 'turn 3 export answer', 30_000);
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual(['ANSWER_AFTER_TOOL']);
    expect(s.finals('om_turn_3').map(msg => (msg as { content: string }).content)).toEqual(['已完成检查\n\nANSWER_WITHOUT_TOOL']);
  }, 100_000);

  it('export recovery retries the real output journal after only the mode barrier committed', async () => {
    const s = startScenario({ fresh: true, exportOnly: true, backend: 'tmux', handoff: true });
    await s.waitUntil(() => s.assignmentText().includes('first task'), 'first assignment proof', 30_000);
    const journal = new WorkerOutputJournal(s.dataDir, 'app_doubao', s.sessionId);
    rmSync(journal.directory, { recursive: true });
    writeFileSync(journal.directory, 'block the publication write');
    s.control('finish-1', 'AFTER_DISK_REPAIR');
    await s.waitUntil(() => s.logs.some(line => line.includes('ENOTDIR')), 'real publication failure', 30_000);
    expect(s.finals('om_turn_1')).toEqual([]);
    expect(s.messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_turn_1')).toEqual([]);
    rmSync(journal.directory);
    mkdirSync(journal.directory);
    await s.waitUntil(() => s.finals('om_turn_1').length > 0, 'retry after disk repair', 30_000);
    await s.waitUntil(() => s.messages.some(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_turn_1'), 'ordered terminal');
    await s.waitUntil(() => journal.readPending().length === 0, 'handoff ACK');
    await pause(2_000);
    expect(s.finals('om_turn_1').map(msg => (msg as { content: string }).content)).toEqual(['AFTER_DISK_REPAIR']);
    expect(s.messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_turn_1')).toHaveLength(1);
  }, 100_000);
});
