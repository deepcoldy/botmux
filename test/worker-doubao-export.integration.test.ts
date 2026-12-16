import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { child, finishFirstTurn, pause, root, sessionName, startScenario, tmuxAvailable, tmuxEnv } from './helpers/worker-doubao-scenario.js';
import { WorkerOutputJournal } from '../src/services/worker-output-journal.js';
import { WebSocket } from './helpers/node-ws.js';
import { commitDoubaoExportMode, doubaoExportOwnsTerminals } from '../src/services/doubao-export-recovery.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao input accepted while the CLI is busy', () => {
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
  }, 60_000);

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

  it('never treats an opaque collapsed control-bearing paste as proof of the complete draft', async () => {
    // A >=4-line Tab paste folds to `[Pasted text #1 +3 lines]`. The chip is
    // opaque: its line count and paste number do not prove ownership (a
    // settled same-line-count human replacement renders an equally stable
    // chip), so the adapter withholds the submit key and the draft is
    // quarantined for a manual submit. The stable same-size replacement race
    // is pinned deterministically in test/doubao-pty-submit.test.ts.
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    s.sendMessage('om_turn_2', 'opaque paste\t\nsecond line\nthird line\nfourth line');
    await s.waitUntil(() => s.pane().includes('[Pasted text'), 'opaque paste rendered');
    await s.waitUntil(() => s.logs.some(line => line.includes('Quarantined input delivery')), 'unproven draft quarantined', 30_000);
    expect(s.assignmentText()).not.toContain('opaque paste');
    expect(s.finals('om_turn_2')).toEqual([]);
    // A human may submit this draft; Botmux must never guess from its line count.
    s.pressInTerminal('C-u');
  }, 60_000);

  it('never submits a delayed paste after the user stops it, and holds the successor off that draft', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    s.control('paste-hold');
    s.sendMessage('om_turn_2', 'stopped while waiting\tfor clipboard');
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

  it('does not submit a partial or manually changed draft while a clipboard probe is pending', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    s.control('paste-hold');
    s.sendMessage('om_turn_2', 'second task with delayed\tclipboard');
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
    s.sendMessage('om_turn_2', 'late paste\t\nsecond line\nthird line\nfourth line');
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

  it('uses exact export recovery beyond 4 MiB after the persistent source barrier, even with a healthy native final', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    expect(doubaoExportOwnsTerminals(s.dataDir, s.trajectory)).toBe(true);
    const exportFile = join(s.ctlDir, 'export.json');
    const exportLog = join(s.ctlDir, 'exports.log');
    const exportsBefore = readFileSync(exportLog, 'utf8').trim().split('\n').filter(Boolean).length;
    const assignment = join(dirname(s.trajectory), 'assignment.md');
    const historicalInput = 'historical large turn\n' + 'x'.repeat(4 * 1024 * 1024);
    appendFileSync(assignment, `## [2026-01-02T00:00:00Z] 需求\n${historicalInput}\n\n`);
    // The second turn has BOTH a healthy native final and a valid export. The
    // deliberately different export text proves which source was delivered.
    s.clear('export-only');
    s.sendMessage('om_turn_2', 'second task beyond aggregate history cap');
    await s.waitUntil(() => s.assignmentText().includes('second task beyond aggregate history cap'),
      'second native proof beyond 4 MiB', 30_000);
    s.control('finish-2', 'NATIVE_FINAL_MUST_NOT_BYPASS_BARRIER');
    await s.waitUntil(() => readFileSync(s.trajectory, 'utf8').includes('NATIVE_FINAL_MUST_NOT_BYPASS_BARRIER'),
      'healthy native final on disk', 10_000);
    await s.waitUntil(() => {
      try { return JSON.parse(readFileSync(exportFile, 'utf8'))[1]?.response === 'NATIVE_FINAL_MUST_NOT_BYPASS_BARRIER'; }
      catch { return false; }
    }, 'native export response', 10_000);
    const exported = JSON.parse(readFileSync(exportFile, 'utf8'));
    exported[1].response = 'SAFE_EXPORT_BEYOND_4_MIB';
    exported.splice(1, 0, { query: historicalInput, response: 'HISTORICAL_ANSWER' });
    writeFileSync(exportFile, JSON.stringify(exported));
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'safe answer beyond 4 MiB', 30_000);
    await pause(2_000);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content))
      .toEqual(['SAFE_EXPORT_BEYOND_4_MIB']);
    const exportsAfter = readFileSync(exportLog, 'utf8').trim().split('\n').filter(Boolean).length;
    expect(exportsAfter).toBeGreaterThan(exportsBefore);
    expect(s.messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_turn_2'))
      .toEqual([expect.objectContaining({ status: 'completed' })]);
  }, 90_000);

  it('export recovery survives an observer reattach without submitting the pending input again', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await s.waitUntil(() => s.assignmentText().includes('first task'), 'native input proof', 30_000);
    await s.waitUntil(() => {
      try {
        const journal = JSON.parse(readFileSync(join(s.dataDir, 'turn-marks', `${s.sessionId}.json.structured`), 'utf8'));
        return journal.pending.some((turn: { turnId: string; nativeUserProof?: unknown }) => turn.turnId === 'om_turn_1' && turn.nativeUserProof);
      } catch { return false; }
    }, 'native attribution proof persisted');
    await s.restartObserver();
    await s.waitUntil(() => s.messages.filter(msg => msg.type === 'ready').length >= 2, 'replacement observer ready');
    s.control('finish-1', 'ANSWER_AFTER_REATTACH');
    await s.waitUntil(() => s.finals('om_turn_1').length > 0, 'pending answer recovered without new submit', 30_000);
    await pause(2_000);
    expect(s.finals('om_turn_1').map(msg => (msg as { content: string }).content)).toEqual(['ANSWER_AFTER_REATTACH']);
    expect(s.pastes('first task')).toBe(1);
  }, 90_000);

  it('export recovery beyond 4 MiB survives an observer reattach with the exact pending owner', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    const historicalInput = 'historical large turn\n' + 'x'.repeat(4 * 1024 * 1024);
    appendFileSync(join(dirname(s.trajectory), 'assignment.md'),
      `## [2026-01-02T00:00:00Z] 需求\n${historicalInput}\n\n`);
    s.sendMessage('om_turn_2', 'pending second task after long history');
    await s.waitUntil(() => s.assignmentText().includes('pending second task after long history'), 'second native start', 30_000);
    await s.waitUntil(() => {
      try {
        const journal = JSON.parse(readFileSync(join(s.dataDir, 'turn-marks', `${s.sessionId}.json.structured`), 'utf8'));
        return journal.pending.some((turn: { turnId: string; nativeUserProof?: unknown }) =>
          turn.turnId === 'om_turn_2' && turn.nativeUserProof);
      } catch { return false; }
    }, 'second native proof persisted');
    await s.restartObserver();
    await s.waitUntil(() => s.messages.filter(msg => msg.type === 'ready').length >= 2, 'observer reattached');
    s.control('finish-2', 'ANSWER_AFTER_LONG_HISTORY_REATTACH');
    const exportFile = join(s.ctlDir, 'export.json');
    await s.waitUntil(() => {
      try { return JSON.parse(readFileSync(exportFile, 'utf8'))[1]?.response === 'ANSWER_AFTER_LONG_HISTORY_REATTACH'; }
      catch { return false; }
    }, 'export answer after reattach', 10_000);
    const exported = JSON.parse(readFileSync(exportFile, 'utf8'));
    exported.splice(1, 0, { query: historicalInput, response: 'HISTORICAL_ANSWER' });
    writeFileSync(exportFile, JSON.stringify(exported));
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'pending answer recovered after reattach', 30_000);
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content))
      .toEqual(['ANSWER_AFTER_LONG_HISTORY_REATTACH']);
    expect(s.messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_turn_2'))
      .toEqual([expect.objectContaining({ status: 'completed' })]);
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

  it('export recovery settles an idle turn with an uncollected failure when export remains unavailable', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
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
    const s = startScenario({ fresh: true, exportOnly: true, backend: 'pty', handoff: true });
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
