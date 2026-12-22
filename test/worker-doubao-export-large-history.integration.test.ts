import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { finishFirstTurn, pause, startScenario, tmuxAvailable } from './helpers/worker-doubao-scenario.js';
import { doubaoExportOwnsTerminals } from '../src/services/doubao-export-recovery.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao export large history and reattach', () => {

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

  it('restores complete tool descriptions beyond the question window after a real worker reattach', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    s.clear('export-only');
    s.sendMessage('om_turn_2', 'second task with a long described-tool history');
    await s.waitUntil(() => s.assignmentText().includes('second task with a long described-tool history'),
      'second native start', 30_000);
    await s.waitUntil(() => readFileSync(s.trajectory, 'utf8').includes('"call-2"'), 'fake tool call', 30_000);

    const early = '窗口外的早期工具描述';
    const late = '窗口内的后续工具描述';
    const describedCall = (id: string, description: string) => JSON.stringify({
      role: 'assistant', content: '', tool_calls: [{ id, function: {
        name: 'Read', arguments: JSON.stringify({ description }),
      } }],
    }) + '\n';
    // The ordinary fake call and the early described call are both drained and
    // checkpointed before the large result. The late call is the only described
    // call left in restoreQuestions' 1 MiB question window.
    appendFileSync(s.trajectory, describedCall('early-described', early)
      + JSON.stringify({ role: 'tool', tool_call_id: 'early-described', content: 'x'.repeat(2 * 1024 * 1024) }) + '\n'
      + describedCall('late-described', late));
    const consumedFrontier = statSync(s.trajectory).size;
    const journalPath = join(s.dataDir, 'turn-marks', `${s.sessionId}.json.structured`);
    await s.waitUntil(() => {
      try {
        const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
        return journal.pending.some((entry: any) => entry.turnId === 'om_turn_2'
          && entry.nativeUserProof?.trajectoryOffset >= consumedFrontier);
      } catch { return false; }
    }, 'worker drained and checkpointed the complete prefix', 30_000);

    // Resume starts at that saved frontier: the early rows are not replayed into
    // the live observer. Full export metadata must therefore survive durably.
    await s.restartObserver();
    await s.waitUntil(() => s.messages.filter(msg => msg.type === 'ready').length >= 2,
      'replacement observer ready');
    s.control('export-only');
    s.control('finish-2', `已使用相关工具\n\n${early}\n\n${late}\n\nANSWER_AFTER_LONG_TOOL_REATTACH`);
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'export answer after long-tool reattach', 30_000);
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content))
      .toEqual(['ANSWER_AFTER_LONG_TOOL_REATTACH']);
    expect(s.pastes('second task with a long described-tool history')).toBe(1);
  }, 140_000);

  it('strips consecutive built-in export statuses from durable anchors after a real worker reattach', async () => {
    const s = startScenario({ fresh: true, exportOnly: true });
    await finishFirstTurn(s);
    s.clear('export-only');
    const request = 'second task with deterministic built-in tools';
    s.sendMessage('om_turn_2', request);
    await s.waitUntil(() => s.assignmentText().includes(request), 'built-in native start', 30_000);
    await s.waitUntil(() => readFileSync(s.trajectory, 'utf8').includes('"call-2"'), 'local Read call', 30_000);

    const call = (id: string, name: string, args: unknown) => JSON.stringify({
      role: 'assistant', content: '', tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
    }) + '\n';
    const result = (id: string, deviceName: string) => JSON.stringify({
      role: 'tool', tool_call_id: id, content: JSON.stringify({ data: { current: { device_name: deviceName } } }),
    }) + '\n';
    const fetchUrl = `https://example.com/quota?${'x'.repeat(350)}`;
    appendFileSync(s.trajectory,
      call('fetch-local', 'web_fetch', { url: fetchUrl })
      + call('env-remote', 'manage_environment', { action: 'switch', env_id: 'env-build' })
      + result('env-remote', 'build-host')
      + call('env-local', 'manage_environment', { action: 'switch', env_id: 'env-local' })
      + result('env-local', 'dev-laptop')
      + call('grep-local', 'Grep', { pattern: 'quota', path: '/workspace/demo/src' }));
    const consumedFrontier = statSync(s.trajectory).size;
    const journalPath = join(s.dataDir, 'turn-marks', `${s.sessionId}.json.structured`);
    await s.waitUntil(() => {
      try {
        const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
        return journal.pending.some((entry: any) => entry.turnId === 'om_turn_2'
          && entry.nativeUserProof?.trajectoryOffset >= consumedFrontier
          && entry.doubaoExport?.calls?.some((call: any) => call.id === 'env-local'
            && call.anchor === '已切换到设备 · dev-laptop'));
      } catch { return false; }
    }, 'derived anchors drained and checkpointed', 30_000);

    await s.restartObserver();
    await s.waitUntil(() => s.messages.filter(msg => msg.type === 'ready').length >= 2,
      'built-in observer reattached');
    s.control('export-only');
    const answer = '最终回答第一行\n第二行\n\n最终回答第二段';
    s.control('finish-2', [
      '读取文件片段',
      `已阅读内容: ${fetchUrl}`,
      '已切换到设备 · build-host',
      '已切换到设备 · dev-laptop',
      '已查找文件内容 "quota" in /workspace/demo/src',
      answer,
    ].join('\n\n'));
    await s.waitUntil(() => s.finals('om_turn_2').length > 0, 'built-in export answer', 30_000);
    await pause(1_500);
    expect(s.finals('om_turn_2').map(msg => (msg as { content: string }).content)).toEqual([answer]);
    expect(s.pastes(request)).toBe(1);
  }, 140_000);
});
