/**
 * Unit tests for the Doubao transcript bridge drainer.
 *
 * Layout under a session root:
 *   .sessions/<snowflakeSid>/agents/<agentId>/system/
 *       assignment.md      — append-only `## [ts] 需求` user turns
 *       trajectory.jsonl   — assistant/tool records
 *
 * Every lookup is handed the temp root explicitly so these tests never touch
 * the real logged-in account's session store.
 */
import { describe, it, expect, vi } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import {
  doubaoAssignmentHasInputSince,
  doubaoAssignmentPathForSession,
  doubaoLogSize,
  doubaoSystemDirForSession,
  drainDoubaoTranscript,
  doubaoLiveUser,
  DoubaoTurnTools,
  doubaoWorkspaceForSession,
  doubaoExportAnswer,
  doubaoExportFrontier,
  stripDoubaoExportToolStatus,
} from '../src/services/doubao-transcript.js';
import { commitDoubaoExportMode, doubaoExportOwnsTerminals, DoubaoExportRecovery, DoubaoExportUnsupportedError, exportDoubaoSession } from '../src/services/doubao-export-recovery.js';
import { legacyDoubaoReply, legacyReplySnapshot } from '../src/services/doubao-legacy-reply.js';
import { DoubaoQueryHistory, parseDoubaoExportFile } from '../src/services/doubao-export-json.js';
import { writeFakeDoubaoTui } from './helpers/fake-doubao-tui.js';
import { doubaoBridgeSpec, doubaoContentWithCaptureId } from '../src/adapters/cli/doubao.js';
import { CodexBridgeQueue, wholeInputHash, type CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
import { checkpointCodexAdoptTurns } from '../src/services/codex-adopt-recovery.js';
import { readBridgeTurnJournal, writeBridgeTurnJournal, type DoubaoExportJournalCall } from '../src/services/bridge-turn-journal.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const SID = '38459999999999999';
const AGENT = 'm_agent1';

describe('Doubao export recovery authority', () => {
  it('exports through a native-compatible stdin instead of a child-process socket', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-export-stdin-'));
    const { trajectory } = makeSession(root);
    const ctlDir = join(root, 'ctl');
    const fake = writeFakeDoubaoTui(root, { systemDir: dirname(trajectory), ctlDir, inputLog: join(root, 'inputs.jsonl') });
    const expected = [{ query: 'native input', response: 'NATIVE_STDIN_OK' }];
    writeFileSync(join(ctlDir, 'export.json'), JSON.stringify(expected));
    await expect(exportDoubaoSession(fake, SID, { cwd: root, targetIndex: 0, rowCount: 1 })).resolves.toMatchObject({
      kind: 'doubao-export-snapshot-v1', queryCount: 1, targetResponse: 'NATIVE_STDIN_OK',
      targetQueryHash: wholeInputHash('native input'),
    });
  });

  it('streams a snapshot beyond 4 MiB without truncation or whole-history retention', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-export-large-'));
    const { trajectory } = makeSession(root);
    const ctlDir = join(root, 'ctl');
    const fake = writeFakeDoubaoTui(root, { systemDir: dirname(trajectory), ctlDir, inputLog: join(root, 'inputs.jsonl') });
    // Keep the fast-exit pipe regression covered, but also cross the old 4 MiB
    // aggregate limit: only the selected row is retained by the streaming parser.
    const expected = [
      { query: 'first task', response: 'FIRST' },
      { query: 'x'.repeat(4 * 1024 * 1024 + 200_000), response: 'LARGE_INPUT_ANSWER' },
    ];
    writeFileSync(join(ctlDir, 'export.json'), JSON.stringify(expected));
    await expect(exportDoubaoSession(fake, SID, { cwd: root, targetIndex: 1, rowCount: 2 })).resolves.toMatchObject({
      kind: 'doubao-export-snapshot-v1', queryCount: 2, targetResponse: 'LARGE_INPUT_ANSWER',
      targetQueryHash: wholeInputHash(expected[1]!.query),
    });
  });

  it('stream-parses escaped and nested rows across chunk boundaries, and rejects malformed input', () => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-export-json-'));
    const path = join(root, 'export.json');
    const rows = [
      { query: 'first', response: 'FIRST', extra: { text: '} ] \\ "', pad: 'p'.repeat(70_000) } },
      { response: 'ESCAPED_SECOND', query: 'second "quoted" } ] \\ \n😀', extra: [1, true, null] },
    ];
    writeFileSync(path, JSON.stringify(rows, null, 2));
    const snapshot = parseDoubaoExportFile(path, 1);
    const history = new DoubaoQueryHistory();
    history.add(rows[0]!.query); history.add(rows[1]!.query);
    const frontier = {
      sessionId: SID, assignmentHash: 'unused', index: 1, queryCount: 2,
      queryHistoryHash: history.digest(), targetQueryHash: wholeInputHash(rows[1]!.query),
    };
    expect(doubaoExportAnswer(frontier, snapshot)).toBe('ESCAPED_SECOND');
    expect(doubaoExportAnswer(frontier, { ...snapshot, queryHistoryHash: '0'.repeat(64) })).toBeUndefined();
    expect(doubaoExportAnswer(frontier, { ...snapshot, queryCount: 3 })).toBeUndefined();
    expect(doubaoExportAnswer(frontier, { ...snapshot, targetQueryHash: wholeInputHash('other') })).toBeUndefined();
    expect(snapshot.queryCount).toBe(2);
    for (const malformed of [
      '', '[', '[{"query":"q","response":"r"}', '[{"query":"q","response":"r"},]',
      '[{"query":"q","response":null}]', '[{"query":"q","response":"r"}] trailing', '[null]',
    ]) {
      writeFileSync(path, malformed);
      expect(() => parseDoubaoExportFile(path, 0)).toThrow(/doubao_export_(?:invalid|unavailable)/);
    }
  });

  it('strips one leading export status paragraph per tool call of the turn, and nothing it cannot prove', () => {
    // Shape of a Doubao 2.39/2.40 export response after tool calls (#5225).
    const answer = '最终回答第一段\n\n最终回答第二段';
    const exported = `已读取 demo 技能\n\n已使用相关工具\n\n正在阅读内容: https://example.com/a\n\n${answer}`;
    expect(stripDoubaoExportToolStatus(exported, 3)).toBe(answer);
    // Fewer known calls than status lines: remove only that many.
    expect(stripDoubaoExportToolStatus(exported, 1)).toBe(`已使用相关工具\n\n正在阅读内容: https://example.com/a\n\n${answer}`);
    // No tool calls known (none ran, or the count was lost on restart): unchanged.
    expect(stripDoubaoExportToolStatus(exported, 0)).toBe(exported);
    expect(stripDoubaoExportToolStatus('已完成部署。\n\n详情见下文', 0)).toBe('已完成部署。\n\n详情见下文');
    // More calls than status lines: the answer would be eaten, so nothing is removed.
    expect(stripDoubaoExportToolStatus(exported, 4)).toBe(exported);
    expect(stripDoubaoExportToolStatus(exported, 5)).toBe(exported);
    // A CLI that stopped writing status lines: the answer's own first paragraph stays.
    expect(stripDoubaoExportToolStatus(answer, 1)).toBe(answer);
    // Answers that open with 已… are not status lines, even when the count is too high.
    expect(stripDoubaoExportToolStatus('已修复登录超时问题。\n\n改动：auth.ts 的超时从 5s 调到 30s。', 1))
      .toBe('已修复登录超时问题。\n\n改动：auth.ts 的超时从 5s 调到 30s。');
    expect(stripDoubaoExportToolStatus('已使用相关工具\n\n已完成部署。\n\n详情见下文', 2))
      .toBe('已使用相关工具\n\n已完成部署。\n\n详情见下文');
    expect(stripDoubaoExportToolStatus('已完成检查\n\n结论', 1)).toBe('已完成检查\n\n结论');
    // A shape-matching line that ends with sentence punctuation is a real
    // sentence, not a status line; the broad `in …` / `阅读内容: …` tails
    // otherwise accept the trailing punctuation.
    expect(stripDoubaoExportToolStatus('已查找文件 "a.ts" in src。\n\n真正的回答', 1))
      .toBe('已查找文件 "a.ts" in src。\n\n真正的回答');
    expect(stripDoubaoExportToolStatus('已阅读内容: https://example.com/a。\n\n真正的回答', 1))
      .toBe('已阅读内容: https://example.com/a。\n\n真正的回答');
    expect(stripDoubaoExportToolStatus('正在阅读内容: https://example.com/a？\n\n真正的回答', 1))
      .toBe('正在阅读内容: https://example.com/a？\n\n真正的回答');
    // An ASCII period is also a sentence terminator for the broad tails; a real
    // answer that happens to match the shape must survive (review P2).
    expect(stripDoubaoExportToolStatus('已阅读内容: https://example.com/a.\n\n真正的回答', 1))
      .toBe('已阅读内容: https://example.com/a.\n\n真正的回答');
    expect(stripDoubaoExportToolStatus('已查找文件 "a.ts" in src.\n\n真正的回答', 1))
      .toBe('已查找文件 "a.ts" in src.\n\n真正的回答');
    expect(stripDoubaoExportToolStatus('已查找文件 "a.ts" in foo.\n\n真正的回答', 1))
      .toBe('已查找文件 "a.ts" in foo.\n\n真正的回答');
    // Narrow exemption: a file-search status whose directory is `.`/`..` (or
    // ends in `/.`/`/..`) legitimately ends in a dot and is still stripped.
    expect(stripDoubaoExportToolStatus('已查找文件 "a.ts" in .\n\n答', 1)).toBe('答');
    expect(stripDoubaoExportToolStatus('已查找文件 "a.ts" in ..\n\n答', 1)).toBe('答');
    expect(stripDoubaoExportToolStatus('已查找文件 "a.ts" in /home/u/..\n\n答', 1)).toBe('答');
    // Every observed status shape is recognised.
    expect(stripDoubaoExportToolStatus('已获取精确时间\n\n已查找文件 "a.ts" in src\n\n已阅读内容: https://example.com/b\n\n答', 3)).toBe('答');
    // A multi-line first paragraph is never a status line.
    expect(stripDoubaoExportToolStatus('已完成以下改动\n- a\n\n结论', 1)).toBe('已完成以下改动\n- a\n\n结论');
    // Nothing left after the status lines: keep the original rather than send an empty reply.
    expect(stripDoubaoExportToolStatus('已使用相关工具\n\n   ', 1)).toBe('已使用相关工具\n\n   ');
  });

  it('recognises the description-less Doubao 2.41.1 built-in tool status lines', () => {
    const statuses = [
      '搜索 3 个关键词，参考 8 篇资料',
      '已切换到设备 · dev-laptop',
      '已查找文件内容 "quota" in /workspace/demo/src',
      '读取文件片段',
    ];
    const answer = '最终回答第一行\n最终回答第二行';
    expect(stripDoubaoExportToolStatus([...statuses, answer].join('\n\n'), statuses.length)).toBe(answer);

    // Grep content search has the same literal dot-directory exemption as Glob.
    for (const path of ['.', '..', '/workspace/demo/.', '/workspace/demo/..']) {
      for (const suffix of ['', '  ']) {
        const exported = `已查找文件内容 "quota" in ${path}${suffix}\n\n答`;
        expect(stripDoubaoExportToolStatus(exported, 1)).toBe('答');
      }
    }
    // Sentence punctuation still vetoes every newly broadened status shape,
    // including when trailing spaces try to hide it from the end-of-line check.
    for (const status of [
      '搜索 3 个关键词，参考 8 篇资料。',
      '已切换到设备 · dev-laptop.',
      '已切换到设备 · dev。',
      '已查找文件内容 "quota" in /workspace/demo/src。',
      '已查找文件内容 "quota" in /workspace/demo/src.',
      '已阅读内容: https://example.com/a。',
      '读取文件片段。',
    ]) {
      for (const suffix of ['', '  ']) {
        const exported = `${status}${suffix}\n\n真正的回答`;
        expect(stripDoubaoExportToolStatus(exported, 1)).toBe(exported);
        expect(stripDoubaoExportToolStatus(exported, 1, [], [{ id: 'status' }])).toBe(exported);
      }
    }
  });

  it('strips the whole-file Read status 读取文件内容 together with the following Glob', () => {
    // #828 follow-up: a whole-file Read (no offset/limit) exports the constant
    // 读取文件内容, which the 2.39-era regex omitted. The all-or-nothing aligner
    // then rejected the whole prefix and leaked every status paragraph.
    const answer = '1. 配置文件的 version 为 **0.0.0**。\n2. 目标文件存在，全程只读。';
    const globStatus = '已查找文件 "src/services/example.ts" in /workspace/demo';
    const exported = `读取文件内容\n\n${globStatus}\n\n${answer}`;
    const calls: DoubaoExportJournalCall[] = [
      { id: 'read-whole', anchor: '读取文件内容' },
      { id: 'glob', anchor: globStatus },
    ];
    // Newly derived anchors match exactly.
    expect(stripDoubaoExportToolStatus(exported, 2, [], calls)).toBe(answer);
    // A pre-fix checkpoint has no Read anchor: the strict fixed-shape regex
    // still proves that slot, so the restart fallback keeps stripping.
    expect(stripDoubaoExportToolStatus(exported, 2, [], [
      { id: 'read-whole' },
      { id: 'glob', anchor: globStatus },
    ])).toBe(answer);
    // Count-only legacy contract.
    expect(stripDoubaoExportToolStatus(exported, 2)).toBe(answer);
    // The two statuses are the whole leading prefix; a count that disagrees
    // still fails closed.
    expect(stripDoubaoExportToolStatus(exported, 3)).toBe(exported);
  });

  it('recognises every 2.41.1 observed built-in status constant and file-op template', () => {
    // Inventory taken from real 2.41.1 `--export` runs on 2026-12-23. Ranged
    // Read copy is rendered server-side and has shipped several whole-line
    // constants; list each observed one exactly rather than a broad prefix.
    const statuses = [
      '读取文件内容',
      '读取文件片段',
      '读取文件指定内容',
      '读取文件部分内容',
      '读取文件指定范围内容',
      '搜索相关工具',
      'Write file deep.txt',
      'Edit file deep.txt',
      'Replace file deep.txt',
    ];
    for (const status of statuses) {
      const exported = `${status}\n\n最终回答`;
      expect(stripDoubaoExportToolStatus(exported, 1)).toBe('最终回答');
      // Aligned path with an anchor-less call uses the same fixed shapes.
      expect(stripDoubaoExportToolStatus(exported, 1, [], [{ id: 'tool' }])).toBe('最终回答');
    }

    // Sentence punctuation vetoes every new bare/template shape, including an
    // ASCII period on the file-op tail (a filename without a trailing dot is
    // the only accepted ASCII-dot case).
    const sentenceLike = [
      '读取文件内容。',
      '读取文件指定内容！',
      '读取文件部分内容？',
      '读取文件指定范围内容。',
      '搜索相关工具。',
      'Write file deep.txt。',
      'Edit file deep.txt.',
      'Replace file deep.txt!',
    ];
    for (const status of sentenceLike) {
      const exported = `${status}\n\n真正的回答`;
      expect(stripDoubaoExportToolStatus(exported, 1)).toBe(exported);
      expect(stripDoubaoExportToolStatus(exported, 1, [], [{ id: 'tool' }])).toBe(exported);
    }
  });

  it('derives variable-shape anchors and leaves bare constants to the fixed-shape regex', () => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-export-anchors-'));
    const trajectory = join(root, 'trajectory.jsonl');
    const request = '盘点内置工具导出文案';
    const call = (id: string, name: string, args: unknown) => JSON.stringify({
      role: 'assistant', content: '',
      tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    });
    const rows = [
      JSON.stringify({ role: 'user', content: request }),
      call('read-whole', 'Read', { file_path: '/workspace/demo/a.txt' }),
      call('read-range', 'Read', { file_path: '/workspace/demo/big.txt', offset: 100, limit: 50 }),
      call('write', 'Write', { file_path: '/workspace/demo/sub/deep.txt', content: 'x' }),
      call('edit', 'Edit', { file_path: '/workspace/demo/sub/deep.txt', old_string: 'x', new_string: 'y' }),
      call('search-tools', 'tool_search', { query: 'NotebookEdit' }),
      call('task-create', 'TaskCreate', { subject: '盘点', description: '这是任务正文，不是导出状态' }),
      call('notebook', 'execute_defer_tool', { toolName: 'NotebookEdit', params: { notebook_path: '/workspace/demo/nb.ipynb' } }),
      '',
    ].join('\n');
    writeFileSync(trajectory, rows);
    const turn = { turnId: 't-anchors', started: true, nativeInputText: request } as unknown as CodexPendingTurn;
    const tools = new DoubaoTurnTools();
    tools.restoreQuestions(turn, trajectory, 0, Buffer.byteLength(rows));
    const calls = tools.exportCalls(turn);
    // Bare constants (Read wordings, 搜索相关工具, 已使用相关工具) carry no hard
    // anchor: the strict regex proves whichever server copy is present. Only
    // variable file names get exact anchors.
    expect(calls.map(c => c.description ?? c.anchor ?? null)).toEqual([
      null,
      null,
      'Write file deep.txt',
      'Edit file deep.txt',
      null,
      null,
      'Write file nb.ipynb',
    ]);
    // TaskCreate's schema `description` is the task body and must not become the
    // export description/anchor; the call stays slot-only for the regex.
    expect(calls.find(c => c.id === 'task-create')).toEqual({ id: 'task-create' });
    // Read calls (whole or ranged) stay anchor-less so any observed Read
    // constant variant is accepted instead of a single guessed anchor suppressing
    // the regex fallback.
    expect(calls.find(c => c.id === 'read-whole')).toEqual({ id: 'read-whole' });
    expect(calls.find(c => c.id === 'read-range')).toEqual({ id: 'read-range' });
    expect(calls.find(c => c.id === 'search-tools')).toEqual({ id: 'search-tools' });

    // End-to-end: the concrete current variants are stripped (constants via
    // regex, file names via exact anchors).
    const answer = '盘点完成。';
    const exported = [
      '读取文件内容',
      '读取文件指定范围内容',
      'Write file deep.txt',
      'Edit file deep.txt',
      '搜索相关工具',
      '已使用相关工具',
      'Write file nb.ipynb',
      answer,
    ].join('\n\n');
    expect(stripDoubaoExportToolStatus(exported, calls.length, [], calls)).toBe(answer);
  });

  it('keeps prose that merely starts with a file-op status shape fail-closed', () => {
    // Independent review P1: the file-op tail is a single basename token, never
    // prose continuation. These answer paragraphs must survive even when the
    // slot is anchor-less (old journal / missing path), with positive controls
    // proving the real bare statuses still strip. Re-review P2: the renderer
    // emits only the basename (`file_name || path.split(/[\\/]/).pop()`), so a
    // tail carrying either path separator is not a real status either.
    const prose = [
      'Write file deep.txt because I saved it',
      'Write file x.txt. 这是说明',
      'Write file x.txt；然后继续说明',
      'Write file x.txt，继续说明',
      'Replace file some long filename here with spaces',
      'Edit file notes.md and then run the build',
      // Path-shaped tails are never the renderer's basename output.
      'Write file src/a.ts',
      'Edit file /tmp/a.ts',
      'Replace file dir\\a.ts',
    ];
    for (const paragraph of prose) {
      const exported = `${paragraph}\n\n真正的回答`;
      expect(stripDoubaoExportToolStatus(exported, 1)).toBe(exported);
      expect(stripDoubaoExportToolStatus(exported, 1, [], [{ id: 'tool' }])).toBe(exported);
    }
    // Positive controls: bare statuses with a normal basename still strip.
    for (const status of ['Write file deep.txt', 'Edit file notes.md', 'Replace file a-b_c.txt']) {
      expect(stripDoubaoExportToolStatus(`${status}\n\n答`, 1)).toBe('答');
    }
  });

  it('does not anchor an argument-less Read, keeping the fixed-shape fallback for other statuses', () => {
    // The worker integration fake emits a Read with `{}` while its export line
    // is a skill status. An anchor derived without a real file_path would
    // suppress the regex fallback and fail closed on a stripable paragraph.
    const root = mkdtempSync(join(tmpdir(), 'doubao-empty-read-'));
    const trajectory = join(root, 'trajectory.jsonl');
    const request = '技能任务';
    const rows = [
      JSON.stringify({ role: 'user', content: request }),
      JSON.stringify({ role: 'assistant', content: '', tool_calls: [
        { id: 'read-empty', type: 'function', function: { name: 'Read', arguments: '{}' } },
      ] }),
      '',
    ].join('\n');
    writeFileSync(trajectory, rows);
    const turn = { turnId: 't-empty-read', started: true, nativeInputText: request } as unknown as CodexPendingTurn;
    const tools = new DoubaoTurnTools();
    tools.restoreQuestions(turn, trajectory, 0, Buffer.byteLength(rows));
    expect(tools.exportCalls(turn)).toEqual([{ id: 'read-empty' }]);
    const exported = '已读取 build 技能\n\nANSWER_AFTER_TOOL';
    expect(stripDoubaoExportToolStatus(exported, 1, [], tools.exportCalls(turn))).toBe('ANSWER_AFTER_TOOL');
  });

  it('strips Doubao 2.41.1 verbatim tool descriptions using observed anchors', () => {
    const d1 = '打印工作目录及相关环境变量名（只读）';
    const d2 = '查看 botmux skill、lark-cli 路径及身份绑定变量（只读）';
    const d3 = '读取 package.json 的 version 字段（只读）';
    const answer = '测试完成（全程只读）。\n\n结论：一切正常。';

    // Single tool call.
    const one = `${d1}\n\n${answer}`;
    expect(stripDoubaoExportToolStatus(one, 1, [d1])).toBe(answer);
    // Multi tool call in call order, exactly the 2.41.1 export shape.
    const many = `${d2}\n\n${d3}\n\n${answer}`;
    expect(stripDoubaoExportToolStatus(many, 2, [d2, d3])).toBe(answer);
    // Count and descriptions agree; the descriptions are trimmed before compare.
    expect(stripDoubaoExportToolStatus(`${d1}\n\n${answer}`, 1, [`  ${d1}  `])).toBe(answer);
    // Restored state: count is 0 but descriptions survive, so anchors alone bound it.
    expect(stripDoubaoExportToolStatus(many, 0, [d2, d3])).toBe(answer);
    // Duplicate descriptions from distinct call ids are both consumed.
    const dup = `${d1}\n\n${d1}\n\n${answer}`;
    expect(stripDoubaoExportToolStatus(dup, 2, [d1, d1])).toBe(answer);
    // Restart fallback (count 0) keeps per-call multiplicity: the value set is
    // de-duplicated for membership, but the strip bound must still consume both
    // identical paragraphs rather than leaking the second one.
    expect(stripDoubaoExportToolStatus(dup, 0, [d1, d1])).toBe(answer);
    expect(stripDoubaoExportToolStatus(`${d1}\n\n${d1}`, 0, [d1, d1])).toBe(`${d1}\n\n${d1}`);
  });

  it('strips restored-plus-live description paragraphs after a restart that keeps making calls', () => {
    // Regression: restoreQuestions keeps restored descriptions but leaves
    // liveCount at 0; a later distinct call raises the live count to 1. The
    // whole-turn export still leads with BOTH paragraphs, so the worker must
    // bound the strip by the unified total count (restored + live), not the
    // live-only count. Covers distinct and equal description text.
    const dRestored = '恢复前的只读检查';
    const dLive = '恢复后的只读检查';
    const answer = '最终回答';

    for (const liveDescription of [dLive, dRestored]) {
      const root = mkdtempSync(join(tmpdir(), 'doubao-restore-mix-'));
      const trajectory = join(root, 'trajectory.jsonl');
      const request = { role: 'user', content: '跑一个检查' };
      const restoredCall = {
        role: 'assistant', content: '',
        tool_calls: [{ id: 'c-old', type: 'function', function: { name: 'Bash', arguments: JSON.stringify({ command: 'echo old', description: dRestored }) } }],
      };
      const content = [JSON.stringify(request), JSON.stringify(restoredCall), ''].join('\n');
      writeFileSync(trajectory, content);
      const old = new Date('2026-12-01T12:00:00Z');
      utimesSync(trajectory, old, old);

      const turn = { turnId: 't-restore-mix', started: true, nativeInputText: '跑一个检查' } as unknown as CodexPendingTurn;
      const tools = new DoubaoTurnTools();
      tools.restoreQuestions(turn, trajectory, 0, Buffer.byteLength(content));
      expect(tools.count(turn)).toBe(0);
      expect(tools.totalCount(turn)).toBe(1);

      // A new, distinct call observed after reattach.
      tools.observe(turn, [
        { kind: 'tool_call', id: 'c-new', name: 'Bash', args: '{}', toolDescription: liveDescription },
      ]);
      expect(tools.count(turn)).toBe(1);
      expect(tools.totalCount(turn)).toBe(2);
      expect(tools.descriptions(turn)).toEqual([dRestored, liveDescription]);

      const exportResponse = `${dRestored}\n\n${liveDescription}\n\n${answer}`;
      // Worker settle wiring passes totalCount; the live-only count would leak.
      expect(stripDoubaoExportToolStatus(exportResponse, tools.totalCount(turn), tools.descriptions(turn))).toBe(answer);
      expect(stripDoubaoExportToolStatus(exportResponse, tools.count(turn), tools.descriptions(turn))).not.toBe(answer);
    }
  });

  it('isolates export counts to the current occurrence when the same request was finalized and repeated', () => {
    // Regression: a prior turn with the identical request text already reached
    // assistant_final, then the user submits the same request again and the
    // current turn has one call. The restore window can contain both; the export
    // strip bound must count only the current occurrence, otherwise the too-large
    // count trips the all-or-nothing guard and leaks the current status line.
    const root = mkdtempSync(join(tmpdir(), 'doubao-repeat-turn-'));
    const trajectory = join(root, 'trajectory.jsonl');
    const request = { role: 'user', content: '同一个请求' };
    const oldCall = {
      role: 'assistant', content: '',
      tool_calls: [{ id: 'c-old', type: 'function', function: { name: 'Bash', arguments: JSON.stringify({ description: '旧轮描述' }) } }],
    };
    const oldFinal = { role: 'assistant', content: '旧轮最终回答' };
    const currentCall = {
      role: 'assistant', content: '',
      tool_calls: [{ id: 'c-cur', type: 'function', function: { name: 'Bash', arguments: JSON.stringify({ description: '当前轮描述' }) } }],
    };
    const rows = [JSON.stringify(request), JSON.stringify(oldCall), JSON.stringify(oldFinal),
      JSON.stringify(request), JSON.stringify(currentCall), ''].join('\n');
    writeFileSync(trajectory, rows);
    const old = new Date('2026-12-01T12:00:00Z');
    utimesSync(trajectory, old, old);

    const turn = { turnId: 't-repeat', started: true, nativeInputText: '同一个请求' } as unknown as CodexPendingTurn;
    const tools = new DoubaoTurnTools();
    tools.restoreQuestions(turn, trajectory, 0, Buffer.byteLength(rows));

    expect(tools.totalCount(turn)).toBe(1);
    expect(tools.descriptions(turn)).toEqual(['当前轮描述']);
    const currentExport = '当前轮描述\n\n当前轮最终回答';
    expect(stripDoubaoExportToolStatus(currentExport, tools.totalCount(turn), tools.descriptions(turn))).toBe('当前轮最终回答');
  });

  it('restores full export metadata beyond the bounded question window without double counting', () => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-export-checkpoint-window-'));
    const trajectory = join(root, 'trajectory.jsonl');
    const request = '长回合检查';
    const early = { kind: 'tool_call', id: 'early', name: 'Read', args: '{}', toolDescription: '早期描述' } as const;
    const late = { kind: 'tool_call', id: 'late', name: 'Read', args: '{}', toolDescription: '后期描述' } as const;
    const nativeCall = (entry: typeof early | typeof late) => JSON.stringify({
      role: 'assistant', content: '', tool_calls: [{ id: entry.id, function: {
        name: entry.name, arguments: JSON.stringify({ description: entry.toolDescription }),
      } }],
    }) + '\n';
    const content = JSON.stringify({ role: 'user', content: request }) + '\n'
      + nativeCall(early)
      + JSON.stringify({ role: 'tool', tool_call_id: early.id, content: 'x'.repeat(2 * 1024 * 1024) }) + '\n'
      + nativeCall(late);
    writeFileSync(trajectory, content);
    const old = new Date('2026-12-01T12:00:00Z');
    utimesSync(trajectory, old, old);
    const turn = { turnId: 'long-turn', started: true, nativeInputText: request } as unknown as CodexPendingTurn;
    const frontier = Buffer.byteLength(content);

    const live = new DoubaoTurnTools();
    live.observe(turn, [early, late]);
    const checkpoint = live.exportCheckpoint(turn, frontier)!;
    expect(checkpoint.calls).toEqual([
      { id: early.id, description: early.toolDescription },
      { id: late.id, description: late.toolDescription },
    ]);

    const restored = new DoubaoTurnTools();
    restored.restoreQuestions(turn, trajectory, 0, frontier);
    expect(restored.totalCount(turn)).toBe(1);
    expect(restored.descriptions(turn)).toEqual([late.toolDescription]);
    restored.restoreExport(turn, checkpoint, frontier);
    expect(restored.totalCount(turn)).toBe(2);
    expect(restored.descriptions(turn)).toEqual([early.toolDescription, late.toolDescription]);
    const exported = `${early.toolDescription}\n\n${late.toolDescription}\n\n最终回答`;
    expect(stripDoubaoExportToolStatus(exported, restored.totalCount(turn), restored.descriptions(turn))).toBe('最终回答');

    // A replay after restore may pass the bounded `seen` map, but the durable
    // whole-turn id set still prevents export count/description duplication.
    restored.observe(turn, [early, late]);
    expect(restored.totalCount(turn)).toBe(2);
    expect(restored.descriptions(turn)).toEqual([early.toolDescription, late.toolDescription]);

    const legacy = new DoubaoTurnTools();
    legacy.restoreQuestions(turn, trajectory, 0, frontier);
    legacy.restoreExport(turn, { ...checkpoint, trajectoryOffset: frontier - 1 }, frontier);
    expect(legacy.totalCount(turn)).toBe(1);
    expect(legacy.descriptions(turn)).toEqual([late.toolDescription]);
  });

  it.each(['request echo', 'native final'] as const)('durable export state survives a bounded-scan %s reset', boundary => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-export-checkpoint-boundary-'));
    const trajectory = join(root, 'trajectory.jsonl');
    const request = '同一轮请求';
    const call = { kind: 'tool_call', id: 'call-1', name: 'Read', args: '{}', toolDescription: '当前轮描述' } as const;
    const content = JSON.stringify({ role: 'user', content: request }) + '\n'
      + JSON.stringify({ role: 'assistant', content: '', tool_calls: [{ id: call.id, function: {
        name: call.name, arguments: JSON.stringify({ description: call.toolDescription }),
      } }] }) + '\n'
      + (boundary === 'request echo'
        ? JSON.stringify({ role: 'user', content: request }) + '\n'
        : JSON.stringify({ role: 'assistant', content: 'native final awaiting export' }) + '\n');
    writeFileSync(trajectory, content);
    const old = new Date('2026-12-01T12:00:00Z');
    utimesSync(trajectory, old, old);
    const turn = { turnId: boundary, started: true, nativeInputText: request } as unknown as CodexPendingTurn;
    const frontier = Buffer.byteLength(content);
    const live = new DoubaoTurnTools();
    live.observe(turn, [call]);
    const checkpoint = live.exportCheckpoint(turn, frontier)!;

    const restored = new DoubaoTurnTools();
    restored.restoreQuestions(turn, trajectory, 0, frontier, undefined, true);
    expect(restored.totalCount(turn)).toBe(0);
    restored.restoreExport(turn, checkpoint, frontier);
    expect(restored.totalCount(turn)).toBe(1);
    expect(restored.descriptions(turn)).toEqual([call.toolDescription]);
    expect(stripDoubaoExportToolStatus(`${call.toolDescription}\n\n最终回答`,
      restored.totalCount(turn), restored.descriptions(turn))).toBe('最终回答');
  });

  it('mixes exact 2.41.1 descriptions with legacy 2.39/2.40 template paragraphs', () => {
    const d1 = '查看 botmux skill、lark-cli 路径及身份绑定变量（只读）';
    const mixed = `已使用相关工具\n\n${d1}\n\n正在阅读内容: https://example.com/a\n\n最终回答`;
    // One paragraph per call: three status paragraphs, each proven either by
    // the legacy regex or the exact observed description.
    expect(stripDoubaoExportToolStatus(mixed, 3, [d1])).toBe('最终回答');
    // Without the description anchor the free-form paragraph is not a legacy
    // shape, so the all-or-nothing guard returns the whole response unchanged.
    expect(stripDoubaoExportToolStatus(mixed, 3, [])).toBe(mixed);
  });

  it('never removes an answer paragraph that merely resembles an observed description', () => {
    const d1 = '读取 package.json 的 version 字段（只读）';
    // The first paragraph is unrelated to any observed description and is not a
    // legacy status shape: nothing is stripped.
    const unrelated = '这是模型的真实结论，与工具描述无关。\n\n第二段细节';
    expect(stripDoubaoExportToolStatus(unrelated, 1, [d1])).toBe(unrelated);
    // A prefix/substring match is not enough: the whole paragraph must equal.
    const prefixOnly = `${d1}，请继续\n\n真实回答`;
    expect(stripDoubaoExportToolStatus(prefixOnly, 1, [d1])).toBe(prefixOnly);
    // A real answer that happens to equal a description exactly is accepted as
    // an anchor only when it occupies a counted leading status position; the
    // non-empty remainder guard still protects the body. Here the description
    // paragraph is genuinely the export prefix.
    expect(stripDoubaoExportToolStatus(`${d1}\n\n${d1} 是版本号`, 1, [d1])).toBe(`${d1} 是版本号`);
  });

  it('falls back safely when only status paragraphs remain or anchors are invalid', () => {
    const d1 = '打印工作目录及相关环境变量名（只读）';
    // Only status lines, no answer after stripping: return the original.
    expect(stripDoubaoExportToolStatus(`${d1}\n\n${d1}`, 2, [d1, d1])).toBe(`${d1}\n\n${d1}`);
    expect(stripDoubaoExportToolStatus(`${d1}\n\n   `, 1, [d1])).toBe(`${d1}\n\n   `);
    // Empty / non-string / over-long anchors are ignored.
    expect(stripDoubaoExportToolStatus(`${d1}\n\n答`, 1, ['   ', '', 123 as unknown as string, 'x'.repeat(2001)])).toBe(`${d1}\n\n答`);
    // No count and no usable anchors: legacy no-op.
    expect(stripDoubaoExportToolStatus(`${d1}\n\n答`, 0, [])).toBe(`${d1}\n\n答`);
  });

  it('lets an exact description ending in sentence punctuation strip without the heuristic veto', () => {
    // The sentence-end guard applies only to heuristic regex matches; an
    // observed verbatim description is exact evidence even if it ends with 。.
    const d = '已完成只读检查。';
    expect(stripDoubaoExportToolStatus(`${d}\n\n真实回答`, 1, [d])).toBe('真实回答');
  });

  it('aligns all-local mixed built-in tools in order and preserves the exact answer suffix', () => {
    const calls: DoubaoExportJournalCall[] = [
      { id: 'bash', description: '查看构建配置（只读）' },
      { id: 'search' },
      { id: 'fetch', anchor: '已阅读内容: https://example.com/quota' },
      { id: 'grep', anchor: '已查找文件内容 "quota" in /workspace/demo/src' },
      { id: 'read' },
      { id: 'environment', anchor: '已切换到设备 · dev-laptop' },
    ];
    const statuses = [
      '查看构建配置（只读）',
      '搜索 2 个关键词，参考 6 篇资料',
      '已阅读内容: https://example.com/quota',
      '已查找文件内容 "quota" in /workspace/demo/src',
      '读取文件片段',
      '已切换到设备 · dev-laptop',
    ];
    const answer = '最终回答第一行\n第二行\n\n\n最终回答第二段\n  保留缩进';
    const exported = `${statuses.join('\n\n')}\n\n\n${answer}`;
    expect(stripDoubaoExportToolStatus(exported, calls.length, [], calls)).toBe(answer);
    // A restored checkpoint may have the full calls while the live count is 0.
    expect(stripDoubaoExportToolStatus(exported, 0, [], calls)).toBe(answer);
  });

  it('fails closed across unrecorded remote-device holes and intermediate narration', () => {
    const calls: DoubaoExportJournalCall[] = [
      { id: 'local-first', description: '检查本机构建状态' },
      { id: 'to-remote', anchor: '已切换到设备 · build-host' },
      { id: 'to-local', anchor: '已切换到设备 · dev-laptop' },
      { id: 'local-grep', anchor: '已查找文件内容 "quota" in /workspace/demo/src' },
      { id: 'local-read' },
    ];
    const answer = '本地与远端检查均完成。\n\n配额配置有效。';
    const exported = [
      '检查本机构建状态',
      '已切换到设备 · build-host',
      '远端自定义只读步骤',
      '搜索 4 个关键词，参考 9 篇资料',
      '我先检查另一台设备，再回到本机汇总。',
      '已切换到设备 · dev-laptop',
      '已查找文件内容 "quota" in /workspace/demo/src',
      '读取文件片段',
      answer,
    ].join('\n\n');
    // Without a reliable export-side boundary, unknown remote output and a
    // real answer are indistinguishable. Preserve the complete response.
    expect(stripDoubaoExportToolStatus(exported, calls.length, [], calls)).toBe(exported);
    const withoutSwitchAnchor = calls.map(call => call.id === 'to-local' ? { id: call.id } : call);
    expect(stripDoubaoExportToolStatus(exported, calls.length, [], withoutSwitchAnchor)).toBe(exported);
  });

  it('fails closed instead of spending an exact-anchor call slot on a remote fixed status', () => {
    const calls = [
      { id: 'local', description: '本地步骤' },
      { id: 'fetch', anchor: '已阅读内容: https://example.com/quota' },
    ];
    const answer = '最终回答';
    const exported = [
      '本地步骤',
      '搜索 2 个关键词，参考 3 篇资料',
      '已阅读内容: https://example.com/quota',
      answer,
    ].join('\n\n');
    expect(stripDoubaoExportToolStatus(exported, 2, [], calls)).toBe(exported);
  });

  it('fails closed for initial gaps, anchor-less holes, missing calls, and empty remainders', () => {
    const description = '检查本机构建状态';
    const answer = '真正的最终回答';
    const contiguous = [
      { id: 'first', description },
      { id: 'second', anchor: '已阅读内容: https://example.com/quota' },
    ];
    const valid = `${description}\n\n已阅读内容: https://example.com/quota\n\n${answer}`;
    expect(stripDoubaoExportToolStatus(valid, 3, [], contiguous)).toBe(valid);
    expect(stripDoubaoExportToolStatus(`中间旁白\n\n${description}\n\n${answer}`, 1, [], [
      { id: 'first', description },
    ])).toBe(`中间旁白\n\n${description}\n\n${answer}`);
    expect(stripDoubaoExportToolStatus(`${description}\n\n${answer}`, 2, [], contiguous)).toBe(`${description}\n\n${answer}`);
    expect(stripDoubaoExportToolStatus(`${description}\n\n   `, 1, [], [{ id: 'first', description }]))
      .toBe(`${description}\n\n   `);

    // A missing status plus a later answer quotation is indistinguishable from
    // an evidence-free remote hole. Keep the whole response, including for an
    // old checkpoint whose only exact anchors are `description` fields.
    const quotedAnchor = '已阅读内容: https://example.com/quota';
    const missingWithQuotation = [
      description,
      '真正结论：远端抓取失败，需要人工处理。',
      quotedAnchor,
      '补充：上一段只是正文引用，不是工具状态。',
    ].join('\n\n');
    expect(stripDoubaoExportToolStatus(missingWithQuotation, 2, [], [
      { id: 'first', description }, { id: 'second', description: quotedAnchor },
    ])).toBe(missingWithQuotation);
    const missingWithRemoteEvidence = [
      description,
      '搜索 2 个关键词，参考 3 篇资料',
      '真正结论：远端抓取失败，需要人工处理。',
      quotedAnchor,
      '补充：上一段只是正文引用，不是工具状态。',
    ].join('\n\n');
    expect(stripDoubaoExportToolStatus(missingWithRemoteEvidence, 2, [], [
      { id: 'first', description }, { id: 'second', description: quotedAnchor },
    ])).toBe(missingWithRemoteEvidence);
    const duplicateMissing = [
      description,
      '真正的回答第一段',
      description,
      '真正的回答第二段',
    ].join('\n\n');
    expect(stripDoubaoExportToolStatus(duplicateMissing, 2, [], [
      { id: 'first', description }, { id: 'second', description },
    ])).toBe(duplicateMissing);

    for (const calls of [
      [{ id: 'first', description }, { id: 'search' }],
      [{ id: 'first', description }, { id: 'read' }],
    ]) {
      const status = calls[1]!.id === 'search' ? '搜索 2 个关键词，参考 3 篇资料' : '读取文件片段';
      const withHole = `${description}\n\n无法证明的中间旁白\n\n${status}\n\n${answer}`;
      expect(stripDoubaoExportToolStatus(withHole, 2, [], calls)).toBe(withHole);
    }
    const ordinary = '普通回答第一段\n\n读取文件片段\n\n普通回答第二段';
    expect(stripDoubaoExportToolStatus(ordinary, 1, [], [{ id: 'read' }])).toBe(ordinary);
    const sentence = '搜索 3 个关键词，参考 8 篇资料。\n\n这是真实回答';
    expect(stripDoubaoExportToolStatus(sentence, 1, [], [{ id: 'search' }])).toBe(sentence);
    const extraRemoteStatus = '读取文件片段\n\n搜索 2 个关键词，参考 3 篇资料\n\n真正的回答';
    expect(stripDoubaoExportToolStatus(extraRemoteStatus, 1, [], [{ id: 'read' }])).toBe(extraRemoteStatus);
  });

  it('consumes duplicate anchors by call multiplicity without eating later answer quotations', () => {
    const description = '读取 /workspace/demo/package.json 的版本字段';
    const calls = [{ id: 'one', description }, { id: 'two', description }];
    const answer = `回答第一段\n\n${description}\n\n${description} 是刚才的步骤，不是本段结论\n\n回答第二段`;
    const exported = `${description}\n\n${description}\n\n${answer}`;
    expect(stripDoubaoExportToolStatus(exported, 2, [], calls)).toBe(answer);
    // A normal answer cannot skip its first paragraph to reach a later quote.
    expect(stripDoubaoExportToolStatus(answer, 1, [], [{ id: 'one', description }])).toBe(answer);
  });

  it('never jumps to an exact anchor across unknown paragraphs, even with fixed remote evidence', () => {
    const description = '检查本机构建状态';
    const anchor = '已阅读内容: https://example.com/quota';
    const calls = [{ id: 'first', description }, { id: 'fetch', anchor }];
    const answer = `回答第一段\n\n${anchor}\n\n回答第二段`;
    const exported = [
      description,
      '远端未记录步骤',
      '搜索 2 个关键词，参考 3 篇资料',
      anchor,
      answer,
    ].join('\n\n');
    expect(stripDoubaoExportToolStatus(exported, 2, [], calls)).toBe(exported);
  });

  it('records observed descriptions per turn in call order with call-id dedup', () => {
    const tools = new DoubaoTurnTools();
    const turn = { turnId: 't1', started: true } as unknown as CodexPendingTurn;
    tools.observe(turn, [
      { kind: 'tool_call', id: 'c1', name: 'Bash', args: '{}', toolDescription: '描述一' },
      { kind: 'tool_call', id: 'c2', name: 'Bash', args: '{}', toolDescription: '描述二' },
    ]);
    // Re-delivery of the same ids (replay) must not duplicate descriptions.
    tools.observe(turn, [
      { kind: 'tool_call', id: 'c1', name: 'Bash', args: '{}', toolDescription: '描述一' },
      { kind: 'tool_call', id: 'c3', name: 'Bash', args: '{}' },
      { kind: 'tool_call', id: 'c4', name: 'Bash', args: '{}', toolDescription: '   ' },
    ]);
    expect(tools.count(turn)).toBe(4);
    expect(tools.descriptions(turn)).toEqual(['描述一', '描述二']);
    expect(tools.descriptions({ turnId: 'other' } as unknown as CodexPendingTurn)).toEqual([]);
  });

  it.each(['export-hang', 'export-held-pipes'])('bounds export settlement despite %s', async mode => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-export-bounded-'));
    const { trajectory } = makeSession(root);
    const ctlDir = join(root, 'ctl');
    const fake = writeFakeDoubaoTui(root, { systemDir: dirname(trajectory), ctlDir, inputLog: join(root, 'inputs.jsonl') });
    writeFileSync(join(ctlDir, mode), '');
    const stopFakeProcesses = () => {
      for (const name of ['export-child.pid', 'export-process.pid']) {
        const file = join(ctlDir, name);
        if (existsSync(file)) { try { process.kill(Number(readFileSync(file, 'utf8')), 'SIGKILL'); } catch { } }
      }
    };
    let forcedCleanup = false;
    const watchdog = setTimeout(() => { forcedCleanup = true; stopFakeProcesses(); }, 15_000);
    try {
      await expect(exportDoubaoSession(fake, SID, { cwd: root, targetIndex: 0, rowCount: 1 })).rejects.toThrow('doubao_export_unavailable');
      expect(forcedCleanup).toBe(false);
    } finally {
      clearTimeout(watchdog); stopFakeProcesses();
    }
  }, 20_000);

  function rig() {
    const root = mkdtempSync(join(tmpdir(), 'doubao-export-'));
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, '');
    writeFileSync(trajectory, '');
    let now = 1_000_000;
    const q = new CodexBridgeQueue(() => now);
    let state: unknown;
    let offset = 0;
    let idle = true;
    let legacyTimeout = false;
    let quietKey = 'quiet-0';
    let syncLocalTurns = false;
    let generation = 'generation-1';
    const exported: Array<{ query: string; response: string }> = [];
    const emitted: Array<{ turnId: string; answer?: string; status?: string }> = [];
    const drain = () => {
      if (doubaoExportOwnsTerminals(root, trajectory)) state = { ...(state as object ?? {}), exportOnly: true };
      const r = drainDoubaoTranscript(trajectory, offset, {
        state,
        openTurns: q.peek().filter(turn => turn.started && turn.finalText === undefined).length
      });
      state = r.state; offset = r.newOffset;
      q.ingest(r.events);
    };
    const collect = () => {
      for (const turn of q.drainEmittable()) emitted.push({
        turnId: turn.turnId,
        answer: turn.finalText, status: turn.terminalStatus
      });
    };
    const request = (id: string, text: string, nativeText = text, { mark, submitted }: { mark?: number; submitted?: string } = {}) => {
      q.mark(id, text, now, undefined, mark === undefined ? undefined : { jsonlPath: trajectory, offsetAtMark: mark });
      if (submitted !== undefined) q.setSubmittedInputText(id, submitted);
      appendFileSync(assignment, `## [${new Date(now).toISOString()}] 需求\n${nativeText}\n\n`);
      exported.push({ query: nativeText, response: '' });
      drain();
      return q.peek().find(turn => turn.turnId === id)!;
    };
    const localRequest = (text: string) => {
      q.setLocalTurns(true, now);
      appendFileSync(assignment, `## [${new Date(now).toISOString()}] 需求\n${text}\n\n`);
      appendFileSync(trajectory, JSON.stringify({ role: 'user', content: text }) + '\n');
      exported.push({ query: text, response: '' });
      drain();
      return q.peek().find(turn => turn.isLocal)!;
    };
    const readExport = vi.fn(async () => structuredClone(exported) as unknown);
    const commitMode = vi.fn((path: string) => commitDoubaoExportMode(root, path));
    const settle = vi.fn((turn: (ReturnType<typeof q.peek>)[number], answer: string | undefined) => {
      turn.finalText = answer ?? '';
      if (answer === undefined) turn.terminalStatus = 'ambiguous';
      collect();
    });
    const view = vi.fn(() => ({ path: trajectory, sessionId: SID, generation, idle, quietKey, legacyTimeout, syncLocalTurns, turns: q.peek(),
      exportOnlyOffset: doubaoExportOwnsTerminals(root, trajectory) ? offset : undefined }));
    const expire = vi.fn(() => false);
    const recovery = new DoubaoExportRecovery({
      view,
      readExport, commitMode, settle, expire, now: () => now, graceMs: 10, deadlineMs: 100_000,
    });
    const eligible = async () => { await recovery.tick(); now += 20; };
    return {
      q, request, localRequest, exported, readExport, commitMode, settle, expire, recovery, eligible, emitted, drain, collect,
      assignment, trajectory, root, view, advance: (ms: number) => { now += ms; },
      setIdle: (value: boolean) => { idle = value; }, changeGeneration: () => { generation += '-next'; },
      setLegacyTimeout: (value: boolean) => { legacyTimeout = value; },
      changeQuietKey: () => { quietKey += '-output'; },
      setLocalSync: (value: boolean) => { syncLocalTurns = value; },
    };
  }

  const user = (content: string) => ({ role: 'user', content });
  const final = (content: string) => ({ role: 'assistant', content });
  const call = { role: 'assistant', content: 'not a final', tool_calls: [{ id: 'a', function: { name: 'Read' } }] };
  const result = { role: 'tool', tool_call_id: 'a', content: 'done' };
  function legacy(rows: unknown[], opts: { prior?: string; current?: string; before?: number; noMark?: boolean } = {}) {
    const r = rig();
    r.readExport.mockRejectedValue(new DoubaoExportUnsupportedError());
    commitDoubaoExportMode(r.root, r.trajectory);
    writeFileSync(r.assignment, '## [1970-01-01T00:01:00Z] 需求\n' + (opts.prior ?? 'old') + '\n\n');
    const lines = rows.map(row => JSON.stringify(row) + '\n');
    const before = opts.before ?? 1;
    const history = lines.slice(0, before).join('');
    writeFileSync(r.trajectory, history);
    const current = opts.current ?? 'now';
    r.request('current', current, current, { mark: opts.noMark ? undefined : Buffer.byteLength(history) });
    appendFileSync(r.trajectory, lines.slice(before).join(''));
    r.drain();
    return r;
  }

  it.each([true, false])('uses a closed legacy history exactly once (first request present=%s)', async first => {
    const r = legacy([...(first ? [user('old')] : []), final('OLD'), user('now'), call, result, final('NEW')],
      { before: first ? 2 : 1 });
    await r.eligible(); await r.recovery.tick(); r.advance(70_000); await r.recovery.tick();
    expect(r.emitted).toEqual([{ turnId: 'current', answer: 'NEW' }]);
    expect(r.settle).toHaveBeenCalledTimes(1);
    expect(doubaoExportOwnsTerminals(r.root, r.trajectory)).toBe(true);
  });

  it.each([
    ['解释 \uFFFD', 'NEW'],
    ['now', '原文 \uFFFD 📝'],
  ])('recovers literal U+FFFD in a legacy exchange verbatim: %s → %s', async (current, answer) => {
    const r = legacy([final('OLD'), user(current), final(answer)], { current });
    await r.eligible(); await r.recovery.tick(); await r.recovery.tick();
    expect(r.emitted).toEqual([{ turnId: 'current', answer }]);
    expect(r.settle).toHaveBeenCalledOnce();
  });

  it.each([
    ['high surrogate in request', '问\uD800', '答\uFFFD📝'],
    ['low surrogate in request', '问\uDEAD', '答\uFFFD📝'],
    ['unpaired surrogate in answer', '问\uFFFD', '答\uD800'],
  ])('rejects malformed legacy JSON escapes: %s', async (_, input, answer) => {
    const r = legacy([final('OLD'), user(input), final(answer)], { current: '问\uFFFD' });
    await r.eligible(); await r.recovery.tick();
    expect(r.readExport).toHaveBeenCalledOnce();
    expect(r.emitted).toEqual([]);
  });

  it.each(['OLD', 'NEW'])('declines invalid UTF-8 in a legacy %s answer even when JSON still parses', async text => {
    const r = legacy([final('OLD'), user('now'), final('NEW')]);
    const bytes = readFileSync(r.trajectory);
    const at = bytes.indexOf(text);
    expect(at).toBeGreaterThan(0);
    bytes[at] = 0xff;
    writeFileSync(r.trajectory, bytes);
    await r.eligible(); await r.recovery.tick();
    expect(r.readExport).toHaveBeenCalledOnce();
    expect(r.emitted).toEqual([]);
    r.advance(100_000); await r.recovery.tick();
    expect(r.emitted).toEqual([{ turnId: 'current', answer: '', status: 'ambiguous' }]);
  });

  it.each([
    ['old retry before submission', { before: 3 }],
    ['history arriving after submission', { before: 0 }],
    ['same input reused', { prior: 'now' }],
    ['missing submit cursor', { noMark: true }],
  ] as const)('requires a unique legacy request at the submit cursor: %s', async (_, opts) => {
    const r = legacy([final('OLD'), user('now'), final('POSSIBLY_STALE')], opts);
    await r.eligible(); await r.recovery.tick();
    expect(r.readExport).toHaveBeenCalledOnce();
    expect(r.emitted).toEqual([]);
  });

  it('refuses to recover a request that is not the last assignment section', async () => {
    const r = legacy([final('OLD'), user('now'), final('NEW'), user('next'), final('NEXT')]);
    appendFileSync(r.assignment, '## [1970-01-01T00:09:00Z] 需求\nnext\n\n');
    r.drain();
    await r.eligible(); await r.recovery.tick();
    expect(r.readExport).toHaveBeenCalledOnce();
    expect(r.emitted).toEqual([]);
  });

  it.each([
    ['local', (turn: { isLocal?: boolean }) => { turn.isLocal = true; }],
    ['passed successor', (turn: { passedBySuccessor?: boolean }) => { turn.passedBySuccessor = true; }],
    ['another transcript path', (turn: { recoveryJsonlPathAtMark?: string }, path: string) => {
      turn.recoveryJsonlPathAtMark = `${path}.other`;
    }],
  ])('never verifies a legacy reply for a %s turn', (_, mutate) => {
    const r = legacy([final('OLD'), user('now'), final('NEW')]);
    const turn = r.q.peek()[0] as any;
    mutate(turn, r.trajectory);
    const frontier = doubaoExportFrontier(r.trajectory, turn);
    expect(frontier).toBeDefined();
    const before = legacyReplySnapshot(r.trajectory, statSync(r.trajectory).size);
    expect(before).toBeDefined();
    expect(legacyDoubaoReply(r.trajectory, turn, frontier!, before!)).toBeUndefined();
  });

  it.each([
    ['late answer after a missing final', [user('old'), user('now'), final('LATE')]],
    ['missing user boundary', [final('OLD'), final('NEW')]],
    ['mismatched history', [user('other'), final('OLD'), user('now'), final('NEW')]],
    ['partial match', [final('OLD'), user('now please'), final('OTHER')]],
    ['extra terminal', [final('OLD'), user('now'), final('LATE'), final('NEW')]],
    ['replayed old terminal', [final('OLD'), user('now'), final('OLD')]],
    ['unanswered call', [final('OLD'), user('now'), call, final('EARLY')]],
    ['orphan result', [final('OLD'), user('now'), result, final('NEW')]],
    ['partial tool', [final('OLD'), user('now'), { ...call, tool_calls: [{}] }, final('EARLY')]],
    ['unknown row', [final('OLD'), user('now'), { role: 'unknown' }, final('NEW')]],
  ] as const)('refuses ambiguous legacy history: %s', async (_, rows) => {
    const r = legacy([...rows]);
    await r.eligible(); await r.recovery.tick();
    expect(r.readExport).toHaveBeenCalledOnce();
    expect(r.emitted).toEqual([]);
    r.advance(100_000); await r.recovery.tick(); await r.recovery.tick();
    expect(r.emitted).toEqual([{ turnId: 'current', answer: '', status: 'ambiguous' }]);
  });

  it.each(['stop', 'replace', 'append', 'new owner', 'generation', 'quiet key', 'new assignment'] as const)(
    'rechecks legacy evidence after a concurrent %s', async change => {
      const r = legacy([final('OLD'), user('now'), final('NEW')]);
      await r.eligible();
      const reading = r.recovery.tick();
      expect(r.readExport).toHaveBeenCalledOnce();
      if (change === 'stop') expect(r.q.dropPendingTurn('current', undefined, true)).not.toBeNull();
      if (change === 'replace') {
        renameSync(r.trajectory, r.trajectory + '.old');
        writeFileSync(r.trajectory, readFileSync(r.trajectory + '.old'));
      }
      if (change === 'append') appendFileSync(r.trajectory, '{"role":');
      if (change === 'new owner') r.q.mark('next', 'next', Date.now());
      if (change === 'generation') r.changeGeneration();
      if (change === 'quiet key') r.changeQuietKey();
      if (change === 'new assignment') appendFileSync(r.assignment, '## [1970-01-01T00:19:00Z] 需求\nnext\n');
      await reading;
      expect(r.settle).not.toHaveBeenCalled();
      expect(r.emitted).toEqual([]);
    });

  it('retries a torn legacy final only after the reader consumes the complete row', async () => {
    const r = legacy([final('OLD'), user('now')]);
    appendFileSync(r.trajectory, JSON.stringify(final('NEW')));
    r.drain();
    await r.eligible(); await r.recovery.tick();
    expect(r.settle).not.toHaveBeenCalled();
    appendFileSync(r.trajectory, '\n');
    r.advance(5_001); await r.recovery.tick();
    expect(r.settle).not.toHaveBeenCalled();
    r.drain();
    r.advance(5_001); await r.recovery.tick(); await r.recovery.tick();
    expect(r.emitted).toEqual([{ turnId: 'current', answer: 'NEW' }]);
  });

  it('rejects the old read across a busy tick even if the same quiet screen returns', async () => {
    const r = legacy([final('OLD'), user('now'), final('NEW')]);
    let finish!: () => void;
    r.readExport.mockImplementationOnce(() => new Promise((_, reject) => {
      finish = () => reject(new DoubaoExportUnsupportedError());
    }));
    await r.eligible();
    const reading = r.recovery.tick();
    r.setIdle(false); await r.recovery.tick();
    r.setIdle(true); await r.eligible();
    finish(); await reading;
    expect(r.settle).not.toHaveBeenCalled();
    await r.recovery.tick();
    expect(r.emitted).toEqual([{ turnId: 'current', answer: 'NEW' }]);
  });

  it('does not bypass a transient or successful export with a native candidate', async () => {
    const r = legacy([final('OLD'), user('now'), final('NATIVE')]);
    const ctlDir = join(r.root, 'ctl');
    const fake = writeFakeDoubaoTui(r.root, { systemDir: dirname(r.trajectory), ctlDir, inputLog: join(r.root, 'inputs') });
    writeFileSync(join(ctlDir, 'export-unsupported'), 'invalid_arguments: invalid session');
    r.readExport.mockImplementation(() => exportDoubaoSession(fake, SID, { cwd: r.root, targetIndex: 1, rowCount: 2 }));
    await r.eligible(); await r.recovery.tick();
    expect(r.emitted).toEqual([]);
    r.readExport.mockResolvedValue([{ query: 'old', response: 'OLD' }, { query: 'now', response: 'EXPORT' }]);
    r.advance(5_001); await r.recovery.tick();
    expect(r.emitted).toEqual([{ turnId: 'current', answer: 'EXPORT' }]);
  });

  it('uses the exact assignment occurrence, not a response to an old identical input', async () => {
    const r = rig();
    const first = r.request('om_first', 'repeat');
    r.exported[0]!.response = 'OLD';
    await r.eligible(); await r.recovery.tick();
    r.advance(1_000);
    const second = r.request('om_second', 'repeat');
    const frontier = doubaoExportFrontier(r.trajectory, second)!;
    expect(doubaoExportAnswer(frontier, [{ query: 'repeat', response: 'OLD' }])).toBeUndefined();
    expect(doubaoExportAnswer(frontier, [{ query: 'repeat', response: 'OLD' }, { query: 'repeat', response: 'NEW' }])).toBe('NEW');
    r.exported[1]!.response = 'NEW';
    await r.eligible(); await r.recovery.tick(); await r.recovery.tick();
    expect(r.emitted.map(t => [t.turnId, t.answer])).toEqual([['om_first', 'OLD'], ['om_second', 'NEW']]);
    expect(r.readExport).toHaveBeenCalledTimes(2);
    expect(doubaoExportFrontier(r.trajectory, { ...second, nativeUserProof: undefined })).toBeUndefined();
    expect(doubaoExportFrontier(r.trajectory, { ...second, nativeUserProof: { ...first.nativeUserProof!, hash: 'wrong' } })).toBeUndefined();
    expect(doubaoExportFrontier(r.trajectory, { ...second, wholeInputHash: 'wrong' })).toBeUndefined();
  });

  const logical = '<session_id>fixture-session</session_id>\n<user_message>hi</user_message>';
  const submitted = logical + '\n\n<botmux_skills_refresh>\n<botmux_skills />\n</botmux_skills_refresh>';

  it.each([false, true])('recovers only the submitted catalog refresh from export (capture=%s)', async capture => {
    const r = rig();
    commitDoubaoExportMode(r.root, r.trajectory);
    const native = capture ? doubaoContentWithCaptureId(submitted, 'a'.repeat(32)) : submitted;
    r.request('om_refresh', logical, native, { submitted });
    appendFileSync(r.trajectory, JSON.stringify(final('LATE')) + '\n');
    r.drain(); r.collect();
    r.readExport.mockResolvedValueOnce([{ query: logical, response: 'OLD' }]);
    await r.eligible(); await r.recovery.tick();
    expect(r.emitted).toEqual([]);
    r.exported[0]!.response = 'CURRENT';
    r.advance(5_001); await r.recovery.tick(); await r.recovery.tick();
    expect(r.emitted).toEqual([{ turnId: 'om_refresh', answer: 'CURRENT' }]);
    expect(r.readExport).toHaveBeenCalledTimes(2);
  });

  it.each([logical, submitted.replace('skills />', 'skills changed />'), submitted + '\nextra'])(
    'rejects an assignment missing or changing the submitted catalog %#', async native => {
      const r = rig();
      const turn = r.request('om_refresh', logical, native, { submitted });
      expect(turn.started).toBe(true);
      r.exported[0]!.response = 'WRONG';
      await r.eligible(); await r.recovery.tick();
      expect(r.readExport).not.toHaveBeenCalled();
      expect(r.emitted).toEqual([]);
    });

  it('collects a first-turn envelope prepared by the actual Doubao capture adapter', async () => {
    const r = rig();
    const input = '<session_id>fixture-session</session_id>\n<user_message>hello</user_message>';
    const native = doubaoContentWithCaptureId(input, 'a'.repeat(32));
    const turn = r.request('om_first', input, native);
    r.exported[0]!.response = 'HELLO';
    expect(doubaoExportFrontier(r.trajectory, turn)).toBeDefined();
    await r.eligible(); await r.recovery.tick();
    expect(r.emitted).toEqual([{ turnId: 'om_first', answer: 'HELLO', status: undefined }]);
    // Export must still equal the persisted native input, including its id.
    expect(doubaoExportAnswer(doubaoExportFrontier(r.trajectory, turn)!,
      [{ query: input, response: 'WRONG_QUERY' }])).toBeUndefined();
  });

  it('recovers a terminal-typed repeated input after a managed answer committed the source barrier', async () => {
    const r = rig();
    r.request('om_first', 'repeat');
    r.exported[0]!.response = 'MANAGED';
    await r.eligible(); await r.recovery.tick();
    r.advance(1_000);
    const local = r.localRequest('repeat');
    expect(local.isLocal).toBe(true);
    r.setLocalSync(true);
    r.exported[1]!.response = 'LOCAL';
    appendFileSync(r.trajectory, JSON.stringify({ role: 'assistant', content: 'MANAGED' }) + '\n');
    r.drain(); r.collect();
    expect(r.emitted.map(turn => turn.answer)).toEqual(['MANAGED']);
    expect(doubaoExportFrontier(r.trajectory, { ...local, transcriptStartTimeMs: local.transcriptStartTimeMs! - 1 })).toBeUndefined();
    expect(doubaoExportFrontier(r.trajectory, { ...local, userText: 'another local input' })).toBeUndefined();
    await r.eligible(); await r.recovery.tick(); await r.recovery.tick();
    expect(r.emitted.map(turn => [turn.turnId, turn.answer])).toEqual([['om_first', 'MANAGED'], [local.turnId, 'LOCAL']]);
    expect(r.q.peek()).toEqual([]);
  });

  it('does not export local turns without terminal sync and rechecks that permission after export IO', async () => {
    const r = rig();
    const local = r.localRequest('terminal input');
    r.exported[0]!.response = 'STALE';
    await r.eligible(); await r.recovery.tick();
    expect(r.readExport).not.toHaveBeenCalled();
    r.setLocalSync(true);
    let complete!: (value: unknown) => void;
    r.readExport.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    await r.eligible();
    const flight = r.recovery.tick();
    expect(r.readExport).toHaveBeenCalledOnce();
    r.setLocalSync(false);
    complete(structuredClone(r.exported));
    await flight;
    expect(r.emitted).toEqual([]);
    expect(r.q.peek()).toContain(local);
    r.setLocalSync(true);
    r.exported[0]!.response = 'CURRENT';
    r.advance(6_000);
    await r.recovery.tick();
    expect(r.emitted.map(turn => turn.answer)).toEqual(['CURRENT']);
  });

  it('bounds an unprovable local turn instead of guessing an exported response', async () => {
    const r = rig();
    const local = r.localRequest('terminal input');
    r.setLocalSync(true);
    local.userText = undefined;
    r.exported[0]!.response = 'UNPROVEN';
    await r.eligible(); await r.recovery.tick();
    expect(r.readExport).not.toHaveBeenCalled();
    r.advance(200_000);
    await r.recovery.tick();
    expect(r.emitted).toEqual([{ turnId: local.turnId, answer: '', status: 'ambiguous' }]);
    expect(r.q.peek()).toEqual([]);
  });

  it.each(['changed-request', 'malformed-id', 'trailing-text', 'capture-without-envelope'] as const)(
    'does not turn capture suffix normalization into prefix attribution: %s', shape => {
      const r = rig();
      const input = shape === 'capture-without-envelope' ? 'bare hello'
        : '<session_id>fixture-session</session_id>\n<user_message>hello</user_message>';
      let native = doubaoContentWithCaptureId(input, 'a'.repeat(32));
      if (shape === 'changed-request') native = native.replace('hello', 'different request');
      if (shape === 'malformed-id') native = native.replace('a'.repeat(32), 'a'.repeat(31));
      if (shape === 'trailing-text') native += '\nadditional payload';
      if (shape === 'capture-without-envelope') native += `\n\n<botmux_routing>\nbotmux_input_id: ${'a'.repeat(32)}\n</botmux_routing>`;
      const turn = r.request('om_first', input, native);
      expect(doubaoExportFrontier(r.trajectory, turn)).toBeUndefined();
    });

  it('preserves a user-authored capture example while removing only the adapter-appended block for mark matching', () => {
    const r = rig();
    const input = '<session_id>fixture-session</session_id>\n<user_message>capture example</user_message>'
      + `\n\n<botmux_routing>\nbotmux_input_id: ${'a'.repeat(32)}\n</botmux_routing>`;
    const native = doubaoContentWithCaptureId(input, 'b'.repeat(32));
    const turn = r.request('om_first', input, native);
    const frontier = doubaoExportFrontier(r.trajectory, turn)!;
    expect(frontier).toBeDefined();
    expect(frontier.targetQueryHash).toBe(wholeInputHash(native));
    expect(doubaoExportAnswer(frontier, [{ query: native, response: 'EXAMPLE_PRESERVED' }])).toBe('EXAMPLE_PRESERVED');
  });

  it('rejects truncated, reordered and prefix-only exported history and torn assignment input', async () => {
    const r = rig();
    const turn = r.request('om_first', 'shared prefix but exact suffix');
    const frontier = doubaoExportFrontier(r.trajectory, turn)!;
    for (const exported of [null, {}, [{ query: 'shared prefix', response: 'WRONG' }],
      [{ query: 'shared prefix but exact suffix', response: 123 }],
      [{ query: 'shared prefix but exact suffix', response: 'OLD' }, { query: 'extra', response: 'OTHER' }]]) {
      expect(doubaoExportAnswer(frontier, exported)).toBeUndefined();
    }
    appendFileSync(r.assignment, '## [2026-11-24T00:01:00Z] 需求\n');
    expect(doubaoExportFrontier(r.trajectory, turn)).toBeUndefined();
    await r.eligible(); await r.recovery.tick();
    expect(r.readExport).not.toHaveBeenCalled();
    expect(r.emitted).toEqual([]);
  });

  it.each(['stop', 'new-generation', 'new-output', 'rewritten-assignment', 'native-final'] as const)(
    'revalidates authority after export IO: %s', async action => {
      const r = rig();
      r.request('om_first', 'read once');
      r.exported[0]!.response = 'EXPORTED';
      let complete!: (value: unknown) => void;
      r.readExport.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
      await r.eligible();
      const flight = r.recovery.tick();
      r.advance(6_000);
      await r.recovery.tick();
      expect(r.readExport).toHaveBeenCalledTimes(1);
      if (action === 'stop') r.q.dropPendingTurn('om_first', undefined, true);
      if (action === 'new-generation') r.changeGeneration();
      if (action === 'new-output') r.changeQuietKey();
      if (action === 'rewritten-assignment') appendFileSync(r.assignment,
        '\n## [2026-11-24T00:01:00Z] 需求\nexternal successor\n\n');
      if (action === 'native-final') {
        appendFileSync(r.trajectory, JSON.stringify({ role: 'assistant', content: 'NATIVE' }) + '\n');
        r.drain(); r.collect();
      }
      complete(structuredClone(r.exported)); await flight;
      expect(r.commitMode).not.toHaveBeenCalled();
      expect(r.emitted).toEqual(action === 'native-final' ? [{ turnId: 'om_first', answer: 'NATIVE', status: undefined }] : []);
    });

  it('keeps late terminal rows from closing a successor, including a new reader after reattach', async () => {
    const r = rig();
    r.request('om_first', 'first'); r.exported[0]!.response = 'FIRST';
    await r.eligible(); await r.recovery.tick();
    r.advance(1_000);
    r.request('om_second', 'second');
    appendFileSync(r.trajectory, JSON.stringify({ role: 'assistant', content: 'FIRST' }) + '\n');
    r.drain(); r.collect();
    expect(r.emitted).toHaveLength(1);
    // The durable mode survives controller/reader replacement; no outcome or
    // prompt is recorded in the barrier, so publication can still retry.
    const reattached = drainDoubaoTranscript(r.trajectory, 0, {
      state: {
        assignmentOffset: 0, trajectoryOffset: 0,
        exportOnly: doubaoExportOwnsTerminals(r.root, r.trajectory) ? true : undefined
      },
    });
    expect(reattached.events.some(e => e.kind === 'assistant_final')).toBe(false);
    r.exported[1]!.response = 'SECOND';
    await r.eligible(); await r.recovery.tick();
    expect(r.emitted.map(t => t.answer)).toEqual(['FIRST', 'SECOND']);
  });

  it.each(['barrier', 'publication'] as const)('retries when only half of recovery commits: %s', async failure => {
    const r = rig();
    r.request('om_first', 'read'); r.exported[0]!.response = 'ANSWER';
    if (failure === 'barrier') r.commitMode.mockImplementationOnce(() => { throw new Error('disk full'); });
    else r.settle.mockImplementationOnce(() => { throw new Error('output journal unavailable'); });
    await r.eligible(); await r.recovery.tick();
    expect(r.emitted).toEqual([]);
    expect(r.q.hasPendingTurn('om_first')).toBe(true);
    r.advance(6_000); await r.recovery.tick(); await r.recovery.tick();
    expect(r.emitted.map(t => t.answer)).toEqual(['ANSWER']);
  });

  it('bounds native-idle waiting without expiring running work or letting a late export win the timeout', async () => {
    const r = rig();
    r.request('om_first', 'read');
    r.setIdle(false); await r.recovery.tick(); r.advance(200_000); await r.recovery.tick();
    expect(r.settle).not.toHaveBeenCalled();
    r.setIdle(true); await r.eligible();
    let complete!: (value: unknown) => void;
    r.readExport.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const flight = r.recovery.tick();
    r.advance(200_000); await r.recovery.tick();
    complete([{ query: 'read', response: 'TOO_LATE' }]); await flight;
    expect(r.emitted).toEqual([{ turnId: 'om_first', answer: '', status: 'ambiguous' }]);
    expect(r.settle).toHaveBeenCalledTimes(1);
  });

  it('restarts the recovery deadline when output/activity evidence changes', async () => {
    const r = rig();
    r.request('om_first', 'read');
    r.setLegacyTimeout(true);
    await r.eligible();
    r.advance(99_000);
    await r.recovery.tick();
    r.changeQuietKey();
    await r.recovery.tick();
    r.advance(99_000);
    await r.recovery.tick();
    expect(r.expire).not.toHaveBeenCalled();
    expect(r.q.hasPendingTurn('om_first')).toBe(true);
    r.advance(1_000);
    await r.recovery.tick();
    expect(r.expire).toHaveBeenCalledOnce();
  });

  it('routes an ordinary deadline through legacy settlement and retries a transient target mismatch', async () => {
    const r = rig();
    r.request('om_first', 'read');
    r.setLegacyTimeout(true);
    r.expire.mockImplementationOnce(() => false).mockImplementationOnce(turn => {
      turn.finalText = '';
      turn.terminalStatus = 'ambiguous';
      r.collect();
      return true;
    });
    await r.eligible();
    r.advance(200_000);
    await r.recovery.tick();
    expect(r.q.hasPendingTurn('om_first')).toBe(true);
    expect(r.commitMode).not.toHaveBeenCalled();
    await r.recovery.tick();
    expect(r.expire).toHaveBeenCalledTimes(2);
    expect(r.emitted).toEqual([{ turnId: 'om_first', answer: '', status: 'ambiguous' }]);
    expect(r.q.peek()).toEqual([]);
  });

  it('keeps a failed viewport capture non-authoritative without rejecting the background tick', async () => {
    const r = rig();
    r.request('om_first', 'read');
    await r.eligible();
    r.advance(200_000);
    r.view.mockImplementationOnce(() => { throw new Error('pane capture unavailable'); });
    await expect(r.recovery.tick()).resolves.toBeUndefined();
    expect(r.readExport).not.toHaveBeenCalled();
    expect(r.settle).not.toHaveBeenCalled();
    r.exported[0]!.response = 'AFTER_VIEW_RECOVERY';
    await r.eligible(); await r.recovery.tick();
    expect(r.emitted).toEqual([{ turnId: 'om_first', answer: 'AFTER_VIEW_RECOVERY', status: undefined }]);
  });
});

describe('Doubao live submission proof', () => {
  const question = { kind: 'tool_call', id: 'q', name: 'interaction.ask', args: '{}' } as const;
  const askRow = { role: 'assistant', tool_calls: [{ id: question.id, function: { name: question.name, arguments: '{}' } }] };
  const answerRow = { role: 'tool', tool_call_id: question.id, content: 'selected' };
  const request = { role: 'user', content: 'Inspect the workspace' };
  function reconnect(rows: readonly unknown[], age = 100_000, detachedReplay = false) {
    const root = mkdtempSync(join(tmpdir(), 'doubao-question-replay-'));
    const { trajectory } = makeSession(root);
    const journal = join(root, 'journal.json');
    const content = rows.map(row => JSON.stringify(row) + '\n').join('');
    writeFileSync(trajectory, content);
    writeFileSync(journal, '{}');
    const start = new Date('2026-12-01T12:00:00Z');
    utimesSync(trajectory, start, start);
    utimesSync(journal, start, start);
    if (detachedReplay) {
      appendFileSync(trajectory, JSON.stringify(askRow) + '\n');
      const later = new Date(start.getTime() + age);
      utimesSync(trajectory, later, later);
    }
    const turn = { turnId: 'reattach', started: true, nativeInputText: request.content };
    const tools = new DoubaoTurnTools();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start.getTime() + age);
    try {
      tools.restoreQuestions(turn, trajectory, 0, Buffer.byteLength(content), journal);
      return { tools, turn, clock, start: start.getTime() };
    } catch (error) { clock.mockRestore(); throw error; }
  }

  it('keeps an open question through a native continuation without renewing its deadline on replay', () => {
    const { tools, turn, clock, start } = reconnect([request, askRow, { role: 'user', content: 'Continue with the plan.' }]);
    try {
      expect(tools.waiting(turn)).toBe(true);
      tools.observe(turn, [question]);
      expect(tools.count(turn)).toBe(0);
      clock.mockReturnValue(start + 151_000);
      expect(tools.waiting(turn)).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it('drops calls before the matching request but not later native continuations', () => {
    const { tools, turn, clock } = reconnect([askRow, request]);
    try {
      expect(tools.waiting(turn)).toBe(false);
      tools.observe(turn, [question]);
      expect(tools.waiting(turn)).toBe(true);
      expect(tools.count(turn)).toBe(1);
    } finally { clock.mockRestore(); }
  });

  it('keeps a reused question in a legacy window even if a continuation quotes the request', () => {
    const { tools, turn, clock, start } = reconnect([
      request, askRow, answerRow, request, askRow, { role: 'user', content: request.content + ' again.' },
    ]);
    try {
      expect(tools.waiting(turn)).toBe(true);
      clock.mockReturnValue(start + 151_000);
      expect(tools.waiting(turn)).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it.each(['append', 'rewrite and grow', 'replace', 'truncate'] as const)(
    'uses only the unchanged checkpoint prefix during a concurrent %s', change => {
      const { trajectory } = makeSession(mkdtempSync(join(tmpdir(), 'doubao-changing-log-')));
      const line = JSON.stringify(askRow);
      const original = line + '\n';
      const frontier = Buffer.byteLength(original);
      const result = JSON.stringify(answerRow) + '\n';
      writeFileSync(trajectory, original);
      const written = new Date(Date.now() - 1_000);
      utimesSync(trajectory, written, written);
      const turn = { turnId: 'live', started: true };
      const tools = new DoubaoTurnTools();
      // Mutate the real file while its first row is being decoded. The
      // matching result belongs to the next live drain, never the checkpoint.
      let changed = false;
      const parse = JSON.parse;
      const decoding = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
        if (text === line && !changed) {
          changed = true;
          if (change === 'append') appendFileSync(trajectory, result);
          if (change === 'rewrite and grow') writeFileSync(trajectory, original.replace('"q"', '"z"') + result);
          if (change === 'replace') {
            renameSync(trajectory, trajectory + '.old');
            writeFileSync(trajectory, original + result);
          }
          if (change === 'truncate') writeFileSync(trajectory, '');
        }
        return parse(text, reviver);
      });
      try {
        tools.restoreQuestions(turn, trajectory, 0, frontier);
      } finally { decoding.mockRestore(); }
      expect(changed).toBe(true);
      expect(tools.waiting(turn)).toBe(change === 'append');
      expect(tools.count(turn)).toBe(0);
      if (change === 'append') {
        const next = drainDoubaoTranscript(trajectory, frontier, {
          openTurns: 1, state: { assignmentOffset: 0, trajectoryOffset: frontier },
        });
        for (const event of next.events) tools.observe(turn, event.cotEntries ?? []);
        expect(tools.waiting(turn)).toBe(false);
      }
    });

  it.each([true, false])('requires a row boundary at the start of the suffix (complete=%s)', complete => {
    const pad = { role: 'tool', tool_call_id: 'other', content: '' };
    const bytes = Buffer.byteLength(JSON.stringify(askRow) + '\n' + JSON.stringify(pad) + '\n');
    pad.content = 'x'.repeat(1024 * 1024 - bytes);
    const { trajectory } = makeSession(mkdtempSync(join(tmpdir(), 'doubao-question-edge-')));
    const prefix = complete ? JSON.stringify(request) + '\n' : 'incomplete row: ';
    const content = prefix + JSON.stringify(askRow) + '\n' + JSON.stringify(pad) + '\n';
    writeFileSync(trajectory, content);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);
    try {
      const tools = new DoubaoTurnTools();
      const turn = { turnId: 'edge', started: true };
      tools.restoreQuestions(turn, trajectory, 0, Buffer.byteLength(content));
      expect(tools.waiting(turn)).toBe(complete);
    } finally { clock.mockRestore(); }
  });

  it.each([
    ['before the checkpoint', [askRow, answerRow, askRow], 100_000, false],
    ['after the checkpoint', [askRow, answerRow], 100_000, false],
    ['after expiry', [askRow], 160_000, false],
    ['written during detachment after expiry', [askRow], 160_000, true],
    ['with only the answer in the scan window', [askRow, { role: 'tool', tool_call_id: 'large', content: 'x'.repeat(1024 * 1024) }, answerRow], 100_000, false],
    ['after a terminal answer', [askRow, { role: 'assistant', content: 'Done' }], 100_000, false],
  ] as const)('ignores a question replay %s while counting new calls', (_, rows, age, detached) => {
    const { tools, turn, clock } = reconnect(rows, age, detached);
    try {
      expect(tools.waiting(turn)).toBe(false);
      tools.observe(turn, [question]);
      expect(tools.waiting(turn)).toBe(false);
      expect(tools.count(turn)).toBe(0);
      tools.observe(turn, [{ ...question, id: 'new' }]);
      expect(tools.waiting(turn)).toBe(true);
      expect(tools.count(turn)).toBe(1);
      tools.observe(turn, [{ kind: 'tool_result', id: 'new', result: 'selected' }]);
      expect(tools.waiting(turn)).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it('recovers only open questions within the verified mark and never renews them on reattach', () => {
    const { trajectory } = makeSession(mkdtempSync(join(tmpdir(), 'doubao-live-question-')));
    const ask = (id: string) => JSON.stringify({ role: 'assistant', tool_calls: [
      { id, function: { name: 'interaction.ask', arguments: '{}' } },
    ] }) + '\n';
    const done = (id: string) => JSON.stringify({ role: 'tool', tool_call_id: id, content: 'selected' }) + '\n';
    const history = ask('old');
    const complete = history + ask('closed') + done('closed');
    const pending = complete + ask('live');
    writeFileSync(trajectory, pending + done('live'));
    const start = new Date('2026-12-01T12:00:00Z');
    utimesSync(trajectory, start, start);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start.getTime() + 110_000);
    const turn = { turnId: 'live', started: true };
    const restore = (prefix: string) => {
      const tools = new DoubaoTurnTools();
      tools.restoreQuestions(turn, trajectory, Buffer.byteLength(history), Buffer.byteLength(prefix));
      return tools;
    };
    try {
      expect(restore(complete).waiting(turn)).toBe(false);
      const tools = restore(pending);
      expect(tools.waiting(turn)).toBe(true);
      expect(tools.count(turn)).toBe(0);
      tools.observe(turn, [{ kind: 'tool_result', id: 'live', result: 'selected' }]);
      expect(tools.waiting(turn)).toBe(false);
      expect(restore(pending + done('live')).waiting(turn)).toBe(false);
      const reattached = restore(pending);
      clock.mockReturnValue(start.getTime() + 180_000);
      expect(reattached.waiting(turn)).toBe(false);
      expect(restore(pending).waiting(turn)).toBe(false);
    } finally { clock.mockRestore(); }
  });

  const stamp = Date.parse('2026-11-12T00:00:00Z');
  const proof = (text: string, path: string) => ({ uuid: `${path}:0`, hash: createHash('sha256').update(text).digest('hex'), timestampMs: stamp });
  it.each(['Inspect the docs', '<session_id>session-live</session_id>\n<message_location message_id="om_live" />\n<user_message>Read</user_message>'])('requires exact persisted native input: %s', text => {
    const { assignment, trajectory } = makeSession(join(tmpdir(), `doubao-live-proof-${process.pid}-${text.length}`));
    writeFileSync(assignment, `## [2026-11-12T00:00:00Z] 需求\n${text}\n`);
    expect(doubaoLiveUser(trajectory, proof(text, assignment))).toMatchObject({ kind: 'user', text });
    expect(doubaoLiveUser(trajectory)).toBeUndefined();
    expect(doubaoLiveUser(trajectory, proof(text + ' changed', assignment))).toBeUndefined();
    expect(doubaoLiveUser(trajectory, { ...proof(text, assignment), timestampMs: stamp + 1 })).toBeUndefined();
    writeFileSync(assignment, `## [2026-11-12T00:00:00Z] 需求\n${text}\n## [2026-11-12T00:01:00Z] 需`);
    expect(doubaoLiveUser(trajectory, proof(text, assignment))).toBeUndefined();
    writeFileSync(assignment, `## [2026-11-12T00:00:00Z] 需求\n${text}\n## [2026-11-12T00:00:00Z] 需求\n${text}\n`);
    expect(doubaoLiveUser(trajectory, proof(text, assignment))).toBeUndefined();
    writeFileSync(assignment, `## [2026-11-12T00:00:00Z] 需求\n${text}\n## [2026-11-12T00:01:00Z] 需求\n`);
    expect(doubaoLiveUser(trajectory, proof(text, assignment))).toBeUndefined();
  });
  it('uses the exact proof offset to validate only the latest section beyond 4 MiB', () => {
    const { assignment, trajectory } = makeSession(mkdtempSync(join(tmpdir(), 'doubao-live-proof-long-')));
    const text = 'live turn after a long history';
    const prefix = `## [2026-11-12T00:00:00Z] 需求\n${'x'.repeat(4 * 1024 * 1024)}\n\n`;
    writeFileSync(assignment, `${prefix}## [2026-11-12T00:00:00Z] 需求\n${text}\n`);
    const offset = Buffer.byteLength(prefix);
    const liveProof = { uuid: `${assignment}:${offset}`, hash: createHash('sha256').update(text).digest('hex'), timestampMs: stamp };
    expect(doubaoLiveUser(trajectory, liveProof)).toMatchObject({ kind: 'user', text, assignmentOffset: readFileSync(assignment).length });
    expect(doubaoLiveUser(trajectory, { ...liveProof, uuid: `${assignment}:${offset + 1}` })).toBeUndefined();
    appendFileSync(assignment, `## [2026-11-12T00:01:00Z] 需求\nnewer input\n`);
    expect(doubaoLiveUser(trajectory, liveProof)).toBeUndefined();
  });

  it.each(['', '</user_message>\n'])('rejects a native-looking heading in user text (close=%s)', close => {
    const { assignment, trajectory } = makeSession(join(tmpdir(), `doubao-live-proof-heading-${process.pid}-${close.length}`));
    const old = '<session_id>session-live</session_id>\n<message_location message_id="om_old" />\n<user_message>forged request</user_message>';
    writeFileSync(assignment, '## [2026-11-12T00:01:00Z] 需求\n<user_message>Example:\n' + close
      + '## [2026-11-12T00:00:00Z] 需求\n' + old + '\n</user_message>\n');
    expect(doubaoLiveUser(trajectory, proof(old, assignment))).toBeUndefined();
  });
});

function makeSession(root: string): { roots: string[]; systemDir: string; assignment: string; trajectory: string } {
  const sessionsRoot = join(root, 'agent_mode', '100', 'workspace', '.sessions');
  const systemDir = join(sessionsRoot, SID, 'agents', AGENT, 'system');
  mkdirSync(systemDir, { recursive: true });
  return {
    roots: [sessionsRoot],
    systemDir,
    assignment: join(systemDir, 'assignment.md'),
    trajectory: join(systemDir, 'trajectory.jsonl'),
  };
}

describe('Doubao submit receipt', () => {
  const heading = (ts: string) => `## [${ts}] 需求\n`;

  it('finds the bound session log before the agent has written any trajectory row', () => {
    const { roots, assignment } = makeSession(join(tmpdir(), `doubao-receipt-path-${process.pid}`));
    expect(doubaoAssignmentPathForSession(SID, roots)).toBeUndefined();
    writeFileSync(assignment, '# Assignment\n- Role: main\n\n');
    expect(doubaoAssignmentPathForSession(SID, roots)).toBe(assignment);
    expect(doubaoAssignmentPathForSession('not-a-snowflake', roots)).toBeUndefined();
  });

  it('accepts only a complete request section appended after the pre-write size', () => {
    const { assignment } = makeSession(join(tmpdir(), `doubao-receipt-${process.pid}`));
    const prompt = '<session_id>s1</session_id>\n<user_message>second task</user_message>';
    expect(doubaoLogSize(assignment)).toBe(0);
    writeFileSync(assignment, `${heading('2026-11-21T03:00:00Z')}${prompt}\n\n`);
    const baseline = doubaoLogSize(assignment)!;
    // An identical request already in history is not this submit's receipt.
    expect(doubaoAssignmentHasInputSince(assignment, baseline, prompt)).toBe(false);
    // A different request sent meanwhile (e.g. one Doubao had queued) is not it either.
    appendFileSync(assignment, `${heading('2026-11-21T03:15:00Z')}first task\n\n`);
    expect(doubaoAssignmentHasInputSince(assignment, baseline, prompt)).toBe(false);
    // Torn write: heading and a prefix of the body only.
    appendFileSync(assignment, `${heading('2026-11-21T03:17:28Z')}<session_id>s1</session_id>\n`);
    expect(doubaoAssignmentHasInputSince(assignment, baseline, prompt)).toBe(false);
    appendFileSync(assignment, '<user_message>second task</user_message>\n\n');
    expect(doubaoAssignmentHasInputSince(assignment, baseline, prompt)).toBe(true);
    // CRLF / re-wrapped whitespace still matches.
    expect(doubaoAssignmentHasInputSince(assignment, baseline, prompt.replaceAll('\n', '\r\n  '))).toBe(true);
  });

  it('fails closed when the log shrinks and only an old identical request remains', () => {
    const { assignment } = makeSession(join(tmpdir(), `doubao-receipt-shrink-${process.pid}`));
    writeFileSync(assignment, `${heading('2026-11-21T03:00:00Z')}repeat\n\n${heading('2026-11-21T03:01:00Z')}${'padding'.repeat(2_000)}\n\n`);
    const baseline = doubaoLogSize(assignment)!;
    writeFileSync(assignment, `${heading('2026-11-21T03:00:00Z')}repeat\n\n`);
    expect(doubaoLogSize(assignment)!).toBeLessThan(baseline);
    expect(doubaoAssignmentHasInputSince(assignment, baseline, 'repeat')).toBe(false);
  });
});

describe('Doubao request rows as turn boundaries', () => {
  /** Real drainer + real attribution queue, the way the worker wires them. */
  function rig() {
    const { assignment, trajectory } = makeSession(mkdtempSync(join(tmpdir(), 'doubao-boundary-')));
    writeFileSync(assignment, '');
    writeFileSync(trajectory, '');
    let now = 1_000_000;
    const q = new CodexBridgeQueue(() => now);
    let state: unknown;
    let offset = 0;
    const emitted: Array<[string, string | undefined]> = [];
    const drain = () => {
      const openTurns = q.peek().filter(turn => turn.started && turn.finalText === undefined).length;
      const r = drainDoubaoTranscript(trajectory, offset, {
        state, openTurns, nowMs: now,
        ownsNativeInput: text => q.ownsTurnForNativeInput(text, now, true),
        ownsNativeInputByFingerprint: text => q.ownsTurnForNativeInput(text, now),
        nativeInputOwner: (text, complete) => q.nativeInputOwner(text, now, complete),
      });
      state = r.state; offset = r.newOffset;
      q.ingest(r.events);
      for (const turn of q.drainEmittable()) emitted.push([turn.turnId, turn.finalText]);
      return r;
    };
    const section = (text: string) => appendFileSync(assignment, `## [${new Date(now).toISOString()}] 需求\n${text}\n\n`);
    const row = (obj: unknown) => appendFileSync(trajectory, JSON.stringify(obj) + '\n');
    const request = (text: string) => { section(text); row({ role: 'user', content: text }); };
    const tool = (id: string) => row({ role: 'assistant', content: '', tool_calls: [{ id, function: { name: 'Read', arguments: '{}' } }] });
    const mark = (turnId: string, text: string) => q.mark(turnId, text, now);
    const advance = (ms: number) => { now += ms; };
    return { q, drain, section, row, request, tool, mark, advance, emitted, state: () => state as Record<string, unknown>, assignment, trajectory };
  }

  const prompt = { role: 'user', content: 'Continue' };
  const wrapped = { role: 'user', content: '[env] Continue' };
  const continuation = { role: 'user', content: 'Continue with the plan.' };
  const ask = (id: string) => ({ role: 'assistant', tool_calls: [
    { id, function: { name: 'interaction.ask', arguments: '{}' } },
  ] });
  const answer = (id: string) => ({ role: 'tool', tool_call_id: id, content: 'selected' });
  const large = { role: 'tool', tool_call_id: 'large', content: 'x'.repeat(1024 * 1024) };
  it.each([
    ['exact echo in the next poll', [prompt, ask('q')], prompt],
    ['wrapped echo in the next poll', [wrapped, ask('q')], continuation],
    ['answered call before the actual request', [prompt, ask('q'), answer('q'), prompt, ask('q')], prompt],
    ['wrapped request reusing an answered ID', [prompt, ask('q'), answer('q'), wrapped, ask('q')], continuation],
    ['two matching rows after a cropped prefix', [large, prompt, ask('q'), answer('q'), prompt, ask('q')], prompt],
    ['stale progress before both matching rows', [answer('old'), prompt, ask('q'), answer('q'), prompt, ask('q')], prompt],
    ['stale result at the submit cursor', [answer('q'), prompt, ask('q')], prompt],
    ['stale tool at the submit cursor', [ask('q'), answer('q'), prompt, ask('q')], prompt],
  ] as const)('keeps a pending question across legacy checkpoints: %s', (_, rows, echo) => {
    const r = rig();
    const live = new DoubaoTurnTools();
    r.q.setCotObserver((entries, turn) => live.observe(turn, entries));
    r.mark('om_live', prompt.content);
    r.section(prompt.content);
    for (const row of rows) r.row(row);
    r.drain();
    r.row(echo);
    const next = r.drain();
    expect(next.events).toEqual([]);
    const owner = r.q.peek()[0]!;
    expect(live.waiting(owner)).toBe(true);
    const journal = join(dirname(r.trajectory), 'legacy.json');
    const frontier = next.state.trajectoryOffset;
    // The pre-upgrade writer retained the submit cursor before the user row.
    writeBridgeTurnJournal(journal, [{
      turnId: owner.turnId, markTimeMs: owner.markTimeMs!, jsonlPath: r.trajectory, offsetAtMark: 0,
      fingerprint: owner.contentFingerprint, nativeUserProof: { ...owner.nativeUserProof!, trajectoryOffset: frontier },
    }]);
    const now = Date.now() + 5_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      for (let pass = 0; pass < 2; pass++) {
        const entry = readBridgeTurnJournal(journal)[0]!;
        const user = doubaoLiveUser(r.trajectory, entry.nativeUserProof)!;
        const queue = new CodexBridgeQueue();
        queue.mark(entry.turnId, user.text, user.timestampMs, undefined,
          { jsonlPath: r.trajectory, offsetAtMark: frontier });
        queue.ingest([user]);
        const turn = queue.peek()[0]!;
        const restored = new DoubaoTurnTools();
        restored.restoreQuestions(turn, r.trajectory, entry.offsetAtMark, entry.nativeUserProof!.trajectoryOffset, journal);
        expect(restored.waiting(turn)).toBe(true);
        expect(restored.count(turn)).toBe(0);
        if (pass === 0) checkpointCodexAdoptTurns(journal, r.trajectory, queue, frontier, true);
        else {
          restored.observe(turn, [{ kind: 'tool_result', id: 'q', result: 'selected' }]);
          expect(restored.waiting(turn)).toBe(false);
          restored.observe(turn, [{ kind: 'tool_call', id: 'q', name: 'interaction.ask', args: '{}' }]);
          expect(restored.waiting(turn)).toBe(false);
          expect(restored.count(turn)).toBe(0);
        }
      }
    } finally { clock.mockRestore(); }
  });

  it.each([
    ['opening outside the scan window', [prompt, large, ask('q')], continuation, true],
    ['answered stale call reusing the live ID', [prompt, ask('q'), answer('q'), prompt, ask('q')], continuation, true],
    ['old pending call before a completed question', [prompt, ask('old'), prompt, ask('q'), answer('q')], continuation, false],
    ['wrapped opening after a stale exact row', [prompt, ask('q'), answer('q'), wrapped, ask('q')], continuation, true],
    ['wrapped opening before a matching continuation', [wrapped, ask('q')], continuation, true],
    ['same text echoed in a later poll', [prompt, ask('q')], prompt, true],
    ['both occurrences inside a truncated window', [large, prompt, ask('q'), answer('q'), prompt, ask('q')], continuation, true],
  ] as const)('restores the same question as the live queue: %s', (_, rows, later, waiting) => {
    const r = rig();
    const journal = join(dirname(r.trajectory), 'journal.json');
    const live = new DoubaoTurnTools();
    r.q.setCotObserver((entries, turn) => live.observe(turn, entries));
    r.mark('om_live', prompt.content);
    checkpointCodexAdoptTurns(journal, r.trajectory, r.q, 0, true);
    r.section(prompt.content);
    for (const row of rows) r.row(row);
    const first = r.drain();
    checkpointCodexAdoptTurns(journal, r.trajectory, r.q, first.state.trajectoryOffset, true);
    r.row(later);
    const next = r.drain();
    checkpointCodexAdoptTurns(journal, r.trajectory, r.q, next.state.trajectoryOffset, true);
    const entry = readBridgeTurnJournal(journal)[0]!;
    const proof = entry.nativeUserProof!;
    const user = doubaoLiveUser(r.trajectory, proof)!;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);
    try {
      expect(live.waiting(r.q.peek()[0]!)).toBe(waiting);
      const queue = new CodexBridgeQueue();
      queue.mark(entry.turnId, user.text, user.timestampMs, undefined,
        { jsonlPath: r.trajectory, offsetAtMark: proof.trajectoryOffset });
      queue.ingest([user]);
      const owner = queue.peek()[0]!;
      const restored = new DoubaoTurnTools();
      restored.restoreQuestions(owner, r.trajectory, entry.offsetAtMark, proof.trajectoryOffset, journal);
      expect(restored.waiting(owner)).toBe(waiting);
      expect(restored.count(owner)).toBe(0);
      // A new queue's first progress must not move the saved start on a
      // second reconnect. It still needs the original question.
      r.tool('later');
      const more = drainDoubaoTranscript(r.trajectory, next.newOffset, { state: next.state, openTurns: 1 });
      queue.ingest(more.events);
      checkpointCodexAdoptTurns(journal, r.trajectory, queue, more.state.trajectoryOffset, true);
      const saved = readBridgeTurnJournal(journal)[0]!;
      const again = new DoubaoTurnTools();
      again.restoreQuestions(owner, r.trajectory, saved.offsetAtMark, saved.nativeUserProof!.trajectoryOffset, journal);
      expect(again.waiting(owner)).toBe(waiting);
      restored.observe(owner, [{ kind: 'tool_result', id: 'q', result: 'selected' }]);
      expect(restored.waiting(owner)).toBe(false);
    } finally { clock.mockRestore(); }
  });

  /** Turn 1 of the session establishes that requests open with a user row. */
  function firstTurn(r: ReturnType<typeof rig>, text = 'first task: inspect the build') {
    r.mark('om_1', text);
    r.request(text);
    r.tool('c1');
    r.drain();
    r.row({ role: 'assistant', content: 'FIRST_ANSWER' });
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER']]);
  }

  it('does not hand a content-only row of earlier work to a request sent right after it', () => {
    const r = rig();
    firstTurn(r);
    r.mark('om_2', 'second task: summarize the failures');
    // Work that is not a botmux turn ends with its own answer row; Doubao then
    // sends the request it held in its queue — all inside one poll window.
    r.row({ role: 'assistant', content: 'LOCAL_ANSWER' });
    r.request('second task: summarize the failures');
    r.tool('c2');
    r.drain();
    r.row({ role: 'assistant', content: 'SECOND_ANSWER' });
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER'], ['om_2', 'SECOND_ANSWER']]);
  });

  it('keeps the real conclusion of a turn closed early by an interim row away from the next request', () => {
    const r = rig();
    firstTurn(r);
    r.mark('om_2', 'second task: summarize the failures');
    r.request('second task: summarize the failures');
    r.tool('c2');
    r.drain();
    r.row({ role: 'assistant', content: 'Interim note.' });
    r.drain();
    r.mark('om_3', 'third task: list the owners');
    r.row({ role: 'tool', tool_call_id: 'c2', content: 'ok' });
    // Doubao keeps going with a row of its own that is not a request.
    r.row({ role: 'user', content: 'Continue with the plan.' });
    r.row({ role: 'assistant', content: 'SECOND_CONCLUSION' });
    r.request('third task: list the owners');
    r.tool('c3');
    r.drain();
    r.row({ role: 'assistant', content: 'THIRD_ANSWER' });
    r.drain();
    expect(r.emitted.find(([id]) => id === 'om_3')).toEqual(['om_3', 'THIRD_ANSWER']);
  });

  it('waits at the request row of a pending input whose section has not been parsed yet', () => {
    const r = rig();
    firstTurn(r);
    r.mark('om_2', 'second task: summarize the failures');
    r.row({ role: 'user', content: [{ type: 'text', text: 'second task: summarize the failures' }] });
    r.tool('c2');
    r.row({ role: 'assistant', content: 'SECOND_ANSWER' });
    // A burst of drains (one per appended row) does not use the wait up.
    for (let i = 0; i < 15; i++) { r.advance(200); r.drain(); }
    expect(r.emitted).toHaveLength(1);
    expect(r.state().parkedUserRow).toMatchObject({ sinceMs: expect.any(Number) });
    r.section('second task: summarize the failures');
    r.drain();
    expect(r.emitted.at(-1)).toEqual(['om_2', 'SECOND_ANSWER']);
    expect(r.state().parkedUserRow).toBeUndefined();
  });

  it('does not wait at a user row botmux is not waiting for, and stops waiting after the bound', () => {
    const r = rig();
    firstTurn(r);
    // Typed in the terminal: not an input the queue holds, so not a reason to stall.
    r.row({ role: 'user', content: 'typed somewhere else' });
    r.row({ role: 'assistant', content: 'LOCAL_ANSWER' });
    r.drain();
    expect(r.state().parkedUserRow).toBeUndefined();
    // botmux's own request whose section never shows up holds the frontier
    // only for a bounded time.
    r.mark('om_2', 'second task: summarize the failures');
    r.row({ role: 'user', content: 'second task: summarize the failures' });
    r.drain();
    expect(r.state().parkedUserRow).toBeDefined();
    r.advance(121_000);
    r.drain();
    expect(r.state().parkedUserRow).toBeUndefined();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER']]);
  });

  it('holds a section that arrived without its request row briefly when earlier work\'s rows share the window', () => {
    const r = rig();
    firstTurn(r);
    r.mark('om_2', 'second task: summarize the failures');
    // Earlier work's answer and the queued request's section land together;
    // the request row only reaches trajectory.jsonl one poll later.
    r.row({ role: 'assistant', content: 'LOCAL_ANSWER' });
    r.section('second task: summarize the failures');
    r.drain();
    expect(r.q.peek()[0]).toMatchObject({ turnId: 'om_2', started: false });
    r.advance(400);
    r.row({ role: 'user', content: 'second task: summarize the failures' });
    r.tool('c2');
    r.row({ role: 'assistant', content: 'SECOND_ANSWER' });
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER'], ['om_2', 'SECOND_ANSWER']]);
  });

  it('pairs by open turns once the request row does not come within the short wait', () => {
    const r = rig();
    firstTurn(r);
    r.mark('om_2', 'second task: summarize the failures');
    r.section('second task: summarize the failures');
    r.tool('c2');
    r.drain();
    r.advance(3_500);
    r.row({ role: 'assistant', content: 'SECOND_ANSWER' });
    r.drain();
    expect(r.emitted.at(-1)).toEqual(['om_2', 'SECOND_ANSWER']);
  });

  it('does not take a repeat of an earlier request row for a new request', () => {
    const r = rig();
    // Production envelopes share their opening line within a session, so the
    // queue's prefix fingerprint alone cannot tell two requests apart.
    const envelope = (body: string) => `<session_id>bmx-session-1</session_id>\n<user_message>${body}</user_message>`;
    r.mark('om_1', envelope('first task: inspect the build'));
    r.request(envelope('first task: inspect the build'));
    r.row({ role: 'assistant', content: 'FIRST_ANSWER' });
    r.drain();
    r.mark('om_2', envelope('second task: summarize the failures'));
    // Turn 1's request row shows up again with no new section (a retry).
    r.row({ role: 'user', content: envelope('first task: inspect the build') });
    r.row({ role: 'assistant', content: 'RETRY_OF_TURN_1' });
    r.drain();
    expect(r.state().parkedUserRow).toBeUndefined();
    r.request(envelope('second task: summarize the failures'));
    r.row({ role: 'assistant', content: 'SECOND_ANSWER' });
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER'], ['om_2', 'SECOND_ANSWER']]);
  });

  it('opens a request at its own row, past a stale repeat of the same text earlier in the window', () => {
    const r = rig();
    firstTurn(r);
    r.mark('om_2', 'first task: inspect the build');
    // The user sends the same text again; an old copy of the row and its
    // retry answer come first in the window.
    r.row({ role: 'user', content: 'first task: inspect the build' });
    r.row({ role: 'assistant', content: 'RETRY_OF_TURN_1' });
    r.request('first task: inspect the build');
    r.row({ role: 'assistant', content: 'SECOND_ANSWER' });
    r.drain();
    expect(r.emitted.at(-1)).toEqual(['om_2', 'SECOND_ANSWER']);
  });

  it('pairs two identical requests in one window with their own rows and answers', () => {
    const r = rig();
    firstTurn(r);
    r.mark('om_2', 'run the tests');
    r.mark('om_3', 'run the tests');
    // Both were held in Doubao's own queue; the first is answered quickly.
    r.request('run the tests');
    r.row({ role: 'assistant', content: 'ANSWER_2' });
    r.request('run the tests');
    r.tool('c3');
    r.drain();
    r.row({ role: 'assistant', content: 'ANSWER_3' });
    r.drain();
    expect(r.emitted.slice(1)).toEqual([['om_2', 'ANSWER_2'], ['om_3', 'ANSWER_3']]);
  });

  it('pairs zero-injection requests whose texts contain one another by their exact rows', () => {
    const r = rig();
    firstTurn(r);
    r.mark('om_short', '继续');
    r.mark('om_long', '继续执行测试');
    r.request('继续');
    r.row({ role: 'assistant', content: 'SHORT_ANSWER' });
    r.request('继续执行测试');
    r.row({ role: 'assistant', content: 'LONG_ANSWER' });
    r.drain();
    expect(r.emitted.slice(1)).toEqual([['om_short', 'SHORT_ANSWER'], ['om_long', 'LONG_ANSWER']]);
  });

  it('holds a section that arrives in an empty trajectory window for its later request row', () => {
    const r = rig();
    firstTurn(r);
    r.mark('om_2', 'second task');
    r.section('second task');
    r.drain();
    expect(r.q.peek()[0]).toMatchObject({ turnId: 'om_2', started: false });
    expect(r.state().sectionRowWait).toBeDefined();

    r.row({ role: 'assistant', content: 'OLDER_WORK_ANSWER' });
    r.row({ role: 'user', content: 'second task' });
    r.row({ role: 'assistant', content: 'SECOND_ANSWER' });
    r.advance(400);
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER'], ['om_2', 'SECOND_ANSWER']]);
  });

  it('accepts a legitimate same-text second request whose row arrives first', () => {
    const r = rig();
    firstTurn(r, 'repeat');
    r.mark('om_2', 'repeat');
    r.row({ role: 'user', content: 'repeat' });
    r.row({ role: 'assistant', content: 'NEW_REPEAT_ANSWER' });
    r.drain();
    expect(r.state().parkedUserRow).toBeDefined();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER']]);

    r.section('repeat');
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER'], ['om_2', 'NEW_REPEAT_ANSWER']]);
  });

  it('parks a wrapped exact-input row until its exact assignment section arrives', () => {
    const r = rig();
    firstTurn(r);
    r.mark('om_2', '/run');
    r.row({ role: 'user', content: 'context\n/run' });
    r.row({ role: 'assistant', content: 'WRAPPED_EXACT_ANSWER' });
    r.drain();
    expect(r.state().parkedUserRow).toMatchObject({ turnId: 'om_2' });
    r.section('/run');
    r.drain();
    expect(r.emitted.at(-1)).toEqual(['om_2', 'WRAPPED_EXACT_ANSWER']);
  });

  it('does not pair a new section with the only old same-text retry row', () => {
    const r = rig();
    firstTurn(r, 'repeat');
    r.mark('om_2', 'repeat');
    r.row({ role: 'user', content: 'repeat' });
    r.row({ role: 'assistant', content: 'OLD_RETRY_ANSWER' });
    r.section('repeat');
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER']]);
    expect(r.state().sectionRowWait).toBeDefined();

    r.row({ role: 'user', content: 'repeat' });
    r.row({ role: 'assistant', content: 'NEW_REPEAT_ANSWER' });
    r.advance(400);
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER'], ['om_2', 'NEW_REPEAT_ANSWER']]);
  });

  it('keeps a parked request ahead of a later receipt until its own section arrives', () => {
    const r = rig();
    r.mark('om_A', 'A request');
    r.q.beginSubmitVerification('om_A');
    r.q.finishSubmitVerification('om_A');
    r.row({ role: 'user', content: 'A request' });
    r.row({ role: 'assistant', content: 'A_ANSWER' });
    r.drain();
    expect(r.state().parkedUserRow).toMatchObject({ turnId: 'om_A' });

    r.mark('om_B', 'B request');
    r.q.confirmPendingTurn('om_B');
    const parked = r.q.peek().find(turn => turn.turnId === 'om_A')!;
    expect(r.q.expireUnstartedBefore('om_B', undefined, turn => turn === parked)).toEqual([]);
    r.section('B request');
    r.row({ role: 'user', content: 'B request' });
    r.row({ role: 'assistant', content: 'B_ANSWER' });
    r.drain();
    expect(r.emitted).toEqual([]);
    expect(r.state().parkedUserRow).toBeDefined();

    // B's receipt made its assignment section visible first. Native row order,
    // not that cross-file append order, must still emit A before B.
    r.section('A request');
    r.drain();
    expect(r.emitted).toEqual([['om_A', 'A_ANSWER'], ['om_B', 'B_ANSWER']]);
  });

  it('pairs two legitimate resubmissions even when the previous turn had the same text', () => {
    const r = rig();
    firstTurn(r, 'run the tests');
    r.mark('om_2', 'run the tests');
    r.mark('om_3', 'run the tests');
    r.request('run the tests');
    r.row({ role: 'assistant', content: 'ANSWER_2' });
    r.request('run the tests');
    r.row({ role: 'assistant', content: 'ANSWER_3' });
    r.drain();
    expect(r.emitted.slice(1)).toEqual([['om_2', 'ANSWER_2'], ['om_3', 'ANSWER_3']]);
  });

  it('keeps row-first ownership for a journal-restored mark without retaining its full input', () => {
    const r = rig();
    firstTurn(r);
    r.q.restorePendingTurns([{ turnId: 'om_restored', fingerprint: 'restored task', markTimeMs: 1_000_000 }]);
    expect(r.q.peek().find(turn => turn.turnId === 'om_restored')?.nativeInputText).toBeUndefined();
    r.row({ role: 'user', content: 'restored task' });
    r.row({ role: 'assistant', content: 'RESTORED_ANSWER' });
    r.drain();
    expect(r.state().parkedUserRow).toBeDefined();

    r.section('restored task');
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER'], ['om_restored', 'RESTORED_ANSWER']]);
  });

  it('keeps same-text requests split across drains attached to their own rows and answers', () => {
    const r = rig();
    firstTurn(r, 'repeat');
    r.mark('om_A', 'repeat');
    r.request('repeat');
    r.row({ role: 'assistant', content: 'A_ANSWER' });
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER']]);

    r.advance(400);
    r.mark('om_B', 'repeat');
    r.request('repeat');
    r.row({ role: 'assistant', content: 'B_ANSWER' });
    r.drain();
    expect(r.emitted).toEqual([
      ['om_1', 'FIRST_ANSWER'], ['om_A', 'A_ANSWER'], ['om_B', 'B_ANSWER'],
    ]);
  });

  it('fails closed instead of delivering an ambiguous old retry after the wait expires', () => {
    const r = rig();
    firstTurn(r, 'repeat');
    r.mark('om_2', 'repeat');
    r.row({ role: 'user', content: 'repeat' });
    r.row({ role: 'assistant', content: 'OLD_RETRY_ANSWER' });
    r.section('repeat');
    r.drain();
    r.advance(3_500);
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER']]);
    expect(r.q.peek()[0]).toMatchObject({ turnId: 'om_2', started: false });
  });

  it('pairs a new request after both native logs shrink and reuse its row offset', () => {
    const r = rig();
    const line = (value: unknown) => `${JSON.stringify(value)}\n`;
    const oldFinal = { role: 'assistant', content: 'OLD_LOCAL_ANSWER' };
    const prefix = { role: 'assistant', content: '' };
    prefix.content = 'P'.repeat(Buffer.byteLength(line(oldFinal)) - Buffer.byteLength(line(prefix)));
    const first = 'first request '.padEnd(2_000, 'x');
    r.mark('om_1', first);
    r.row(prefix);
    r.request(first);
    r.row({ role: 'assistant', content: 'FIRST_ANSWER' });
    r.drain();
    expect(r.emitted).toEqual([['om_1', 'FIRST_ANSWER']]);
    const reusedOffset = Buffer.byteLength(line(prefix));

    r.mark('om_2', 'second request');
    writeFileSync(r.assignment, `# rewritten generation\n## [${new Date().toISOString()}] 需求\nsecond request\n\n`);
    writeFileSync(r.trajectory, line(oldFinal)
      + line({ role: 'user', content: 'second request' })
      + line({ role: 'assistant', content: 'SECOND_ANSWER' }));
    expect(Buffer.byteLength(line(oldFinal))).toBe(reusedOffset);
    r.drain();
    expect(r.emitted.at(-1)).toEqual(['om_2', 'SECOND_ANSWER']);
  });

  it('ignores a user row that is not a request while a turn runs', () => {
    const r = rig();
    firstTurn(r);
    r.mark('om_2', 'second task: summarize the failures');
    r.request('second task: summarize the failures');
    r.tool('c2');
    r.row({ role: 'user', content: 'Continue with the plan.' });
    r.tool('c3');
    r.row({ role: 'assistant', content: 'SECOND_ANSWER' });
    r.drain();
    expect(r.emitted.at(-1)).toEqual(['om_2', 'SECOND_ANSWER']);
  });
});

describe('doubao transcript bridge', () => {
  it('drops stopped-turn tools written before the successor submit frontier without losing its own progress or final', () => {
    const { assignment, trajectory } = makeSession(join(tmpdir(), `doubao-cancel-frontier-${process.pid}`));
    const now = Date.parse('2026-11-12T00:00:00Z');
    const queue = new CodexBridgeQueue(() => now);
    const updates: Array<{ turnId: string; id: string }> = [];
    queue.setCotObserver((entries, turn) => entries.forEach(entry => {
      if (entry.kind === 'tool_call' || entry.kind === 'tool_result') updates.push({ turnId: turn.turnId, id: entry.id });
    }));
    queue.mark('A', 'Canceled old task', now);
    writeFileSync(assignment, '## [2026-11-12T00:00:00Z] 需求\nCanceled old task\n');
    writeFileSync(trajectory, '');
    let drained = drainDoubaoTranscript(trajectory, 0);
    queue.ingest(drained.events);
    expect(queue.dropPendingTurn('A', undefined, true)).toBeDefined();
    const rows = (id: string) => JSON.stringify({ role: 'assistant', tool_calls: [{ id, function: {
      name: 'Read', arguments: '{"file_path":"中文.ts"}',
    } }] }) + '\n' + JSON.stringify({ role: 'tool', tool_call_id: id, content: 'Tool completed' }) + '\n';
    // The native CLI flushes old progress after handling the stop; the next
    // poll has not run when B captures its submit frontier and gets accepted.
    appendFileSync(trajectory, rows('old-task-a'));
    // Run the production mark path with the production recovery cursor: it
    // reads the last drain offset, not stat(trajectory).size. Polling has not
    // run since A stopped, so mark must drain before acquiring B's owner.
    const scope = {
      codexBridgeFallbackActive: () => true,
      structuredBridgeIs: (id: string) => id === 'doubao',
      codexBridgeIngest: () => {
        drained = drainDoubaoTranscript(trajectory, drained.newOffset, { state: drained.state, openTurns: 0 });
        queue.ingest(drained.events);
      },
      codexBridgeQueue: queue,
      structuredTurnsWithSubmitNotice: new Set(),
      structuredBridgeRecoveryCursorAtMark: () => ({ jsonlPath: trajectory, offsetAtMark: drained.newOffset }),
      checkpointCodexAdoptRecovery: () => {},
      checkpointStructuredBridgeRecovery: () => {},
    };
    const mark = loadWorkerFunction<(...args: any[]) => string>('codexBridgeMarkPendingTurn', scope);
    mark('New unrelated task', 'B', undefined, now);
    appendFileSync(assignment, '## [2026-11-12T00:00:01Z] 需求\nNew unrelated task\n');
    appendFileSync(trajectory, rows('new-task-b'));
    drained = drainDoubaoTranscript(trajectory, drained.newOffset, { state: drained.state, openTurns: 0 });
    queue.ingest(drained.events);
    expect(updates).toEqual([{ turnId: 'B', id: 'new-task-b' }, { turnId: 'B', id: 'new-task-b' }]);
    appendFileSync(trajectory, JSON.stringify({ role: 'assistant', content: 'B final' }) + '\n');
    drained = drainDoubaoTranscript(trajectory, drained.newOffset, { state: drained.state, openTurns: 1 });
    queue.ingest(drained.events);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'B', finalText: 'B final' }]);
  });
  it('selects the artifact workspace only for an unambiguous bound native session', () => {
    const root = join(tmpdir(), `doubao-artifact-root-${process.pid}`);
    const { roots } = makeSession(root);
    expect(doubaoWorkspaceForSession(SID, roots)).toBe(join(root, 'agent_mode', '100', 'workspace'));
    expect(doubaoWorkspaceForSession('38458888888888888', roots)).toBeUndefined();
    expect(doubaoWorkspaceForSession('../workspace', roots)).toBeUndefined();
    const other = makeSession(join(root, 'other'));
    expect(doubaoWorkspaceForSession(SID, [...roots, ...other.roots])).toBeUndefined();
  });
  it('resolves the main-agent trajectory path by snowflake session id', () => {
    const root = join(tmpdir(), `doubao-bridge-locate-${process.pid}`);
    const { roots, systemDir, trajectory } = makeSession(root);
    writeFileSync(trajectory, '');
    expect(doubaoSystemDirForSession(SID, roots)).toBe(systemDir);
    // Non-snowflake ids are rejected.
    expect(doubaoSystemDirForSession('abc', roots)).toBeUndefined();
  });

  it('drains public tool activity before the terminal assistant answer', () => {
    const root = join(tmpdir(), `doubao-bridge-drain-${process.pid}`);
    const { assignment, trajectory } = makeSession(root);
    const ts = '2026-11-02T05:40:07.661Z';
    writeFileSync(assignment, [
      '# Assignment',
      '- Agent ID: x',
      '- Role: main',
      '',
      `## [${ts}] 需求`,
      '请运行 date 并告诉我日期',
      '',
    ].join('\n'));
    writeFileSync(trajectory, [
      JSON.stringify({ role: 'assistant', content: '我先运行 date。', tool_calls: [{ id: 't1', type: 'function', function: { name: 'Bash', arguments: {} } }] }),
      JSON.stringify({ role: 'tool', content: '2026-11-02', tool_call_id: 't1' }),
      JSON.stringify({ role: 'assistant', content: '今天是 2026-11-02。' }),
    ].join('\n') + '\n');

    const r1 = doubaoBridgeSpec.drain(trajectory, 0, { adoptMode: false, state: undefined });
    expect(r1.events.map(e => e.kind)).toEqual(['user', 'cot', 'cot', 'assistant_final']);
    expect(r1.events[0]!.text).toBe('请运行 date 并告诉我日期');
    expect(r1.events[1]!.cotEntries).toEqual([{ kind: 'tool_call', id: 't1', name: 'Bash', args: '{}' }]);
    expect(r1.events[2]!.cotEntries).toEqual([{ kind: 'tool_result', id: 't1', result: '2026-11-02' }]);
    expect(r1.events[3]!.text).toBe('今天是 2026-11-02。');
    expect(new Set(r1.events.map(e => e.uuid)).size).toBe(4);
    expect(r1.state).toMatchObject({
      assignmentOffset: expect.any(Number),
      trajectoryOffset: expect.any(Number),
    });

    // Second drain with committed state yields nothing.
    const r2 = doubaoBridgeSpec.drain(trajectory, r1.newOffset, { adoptMode: false, state: r1.state });
    expect(r2.events).toEqual([]);
  });

  it('extracts the 2.41.1 tool description from full arguments before CoT truncation', () => {
    const root = join(tmpdir(), `doubao-bridge-desc-${process.pid}`);
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, '## [2026-12-18T05:40:07.661Z] 需求\n跑一个只读检查\n');
    // The long command pushes description past the 600-char CoT args cap; the
    // description must still be parsed from the untruncated JSON string.
    const longCommand = 'echo ' + 'x'.repeat(700);
    const argumentsJson = JSON.stringify({ command: longCommand, description: '打印工作目录及相关环境变量名（只读）' });
    writeFileSync(trajectory, JSON.stringify({
      role: 'assistant', content: '',
      tool_calls: [{ id: 'd1', type: 'function', function: { name: 'Bash', arguments: argumentsJson } }],
    }) + '\n');

    const r = drainDoubaoTranscript(trajectory, 0);
    const cot = r.events.find(e => e.kind === 'cot');
    const call = cot?.cotEntries?.find(e => e.kind === 'tool_call');
    expect(call).toMatchObject({ kind: 'tool_call', id: 'd1', name: 'Bash', toolDescription: '打印工作目录及相关环境变量名（只读）' });
    // The CoT args preview itself is truncated, but the description anchor is intact.
    expect(call && call.kind === 'tool_call' && call.args.endsWith('…')).toBe(true);

    // Invalid descriptions are omitted rather than stored.
    writeFileSync(trajectory, JSON.stringify({
      role: 'assistant', content: '',
      tool_calls: [
        { id: 'd2', function: { name: 'Bash', arguments: JSON.stringify({ description: '   ' }) } },
        { id: 'd3', function: { name: 'Bash', arguments: JSON.stringify({ description: 42 }) } },
      ],
    }) + '\n');
    const r2 = drainDoubaoTranscript(trajectory, 0);
    const calls = r2.events.flatMap(e => e.cotEntries ?? []).filter(e => e.kind === 'tool_call');
    expect(calls).toHaveLength(2);
    expect(calls.every(c => c.kind === 'tool_call' && c.toolDescription === undefined)).toBe(true);
  });

  it('extracts deterministic built-in anchors before truncation and restores their ordered checkpoint', () => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-built-in-anchors-'));
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, '## [2026-12-18T05:40:07.661Z] 需求\n检查合成演示环境\n');
    const longUrl = `https://example.com/quota?${'x'.repeat(700)}`;
    const deviceResult = JSON.stringify({
      data: { padding: 'x'.repeat(900), current: { device_name: 'dev-laptop' } },
    });
    writeFileSync(trajectory, [
      JSON.stringify({ role: 'assistant', content: '', tool_calls: [
        { id: 'fetch', function: { name: 'web_fetch', arguments: JSON.stringify({ url: longUrl }) } },
        { id: 'grep', function: { name: 'Grep', arguments: JSON.stringify({ pattern: 'quota', path: '/workspace/demo/src' }) } },
        { id: 'glob', function: { name: 'Glob', arguments: JSON.stringify({ pattern: '*.mjs', path: '/workspace/demo' }) } },
        { id: 'environment', function: { name: 'manage_environment', arguments: JSON.stringify({ action: 'switch', env_id: 'env-demo' }) } },
        { id: 'described', function: { name: 'Bash', arguments: JSON.stringify({ description: '人工描述优先', url: 'https://example.com/ignored' }) } },
        { id: 'unrelated', function: { name: 'Bash', arguments: '{}' } },
      ] }),
      JSON.stringify({ role: 'tool', tool_call_id: 'environment', content: deviceResult }),
      JSON.stringify({ role: 'tool', tool_call_id: 'unrelated', content: JSON.stringify({
        data: { current: { device_name: 'build-host' } },
      }) }),
    ].join('\n') + '\n');

    const drained = drainDoubaoTranscript(trajectory, 0);
    const tools = new DoubaoTurnTools();
    const turn = { turnId: 'built-ins', started: true } as unknown as CodexPendingTurn;
    let pendingCheckpoint: ReturnType<DoubaoTurnTools['exportCheckpoint']> = undefined;
    for (const event of drained.events) {
      if (!event.cotEntries) continue;
      tools.observe(turn, event.cotEntries);
      if (event.cotEntries.some(entry => entry.kind === 'tool_call' && entry.id === 'environment')) {
        pendingCheckpoint = tools.exportCheckpoint(turn, 0);
      }
    }
    const expectedCalls: DoubaoExportJournalCall[] = [
      { id: 'fetch', anchor: `已阅读内容: ${longUrl}` },
      { id: 'grep', anchor: '已查找文件内容 "quota" in /workspace/demo/src' },
      { id: 'glob', anchor: '已查找文件 "*.mjs" in /workspace/demo' },
      { id: 'environment', anchor: '已切换到设备 · dev-laptop' },
      { id: 'described', description: '人工描述优先' },
      { id: 'unrelated' },
    ];
    expect(tools.exportCalls(turn)).toEqual(expectedCalls);
    expect(tools.descriptions(turn)).toEqual(['人工描述优先']);
    expect(pendingCheckpoint?.calls.find(call => call.id === 'environment'))
      .toEqual({ id: 'environment', awaitingDeviceName: true });
    const cotEntries = drained.events.flatMap(event => event.cotEntries ?? []);
    const fetch = cotEntries.find(entry => entry.kind === 'tool_call' && entry.id === 'fetch');
    expect(fetch && fetch.kind === 'tool_call' && fetch.args.endsWith('…')).toBe(true);
    const environmentResult = cotEntries.find(entry => entry.kind === 'tool_result' && entry.id === 'environment');
    expect(environmentResult?.kind === 'tool_result' && environmentResult.result.endsWith('…')).toBe(true);

    // The call may be checkpointed before its result and reattached afterwards.
    const pendingRestored = new DoubaoTurnTools();
    pendingRestored.restoreExport(turn, pendingCheckpoint, 0);
    pendingRestored.observe(turn, [{ kind: 'tool_result', id: 'environment', result: 'truncated',
      toolExportAnchor: '已切换到设备 · dev-laptop' }]);
    expect(pendingRestored.exportCalls(turn).find(call => call.id === 'environment'))
      .toEqual({ id: 'environment', anchor: '已切换到设备 · dev-laptop' });

    // A JSON round trip models the durable checkpoint. The complete ordered
    // anchors still strip a consecutive all-local prefix after reattach.
    const checkpoint = JSON.parse(JSON.stringify(tools.exportCheckpoint(turn, drained.newOffset)));
    const restored = new DoubaoTurnTools();
    restored.restoreExport(turn, checkpoint, drained.newOffset);
    expect(restored.exportCalls(turn)).toEqual(expectedCalls);
    const answer = '最终回答\n\n保留第二段';
    const exported = [
      `已阅读内容: ${longUrl}`,
      '已查找文件内容 "quota" in /workspace/demo/src',
      '已查找文件 "*.mjs" in /workspace/demo',
      '已切换到设备 · dev-laptop',
      '人工描述优先',
      '已使用相关工具',
      answer,
    ].join('\n\n');
    expect(stripDoubaoExportToolStatus(exported, 0, restored.descriptions(turn), restored.exportCalls(turn)))
      .toBe(answer);
  });

  it('does not replace an explicitly present overlong description with a built-in anchor', () => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-long-description-'));
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, '## [2026-12-18T05:40:07.661Z] 需求\n检查长描述边界\n');
    const longDescription = '长'.repeat(2001);
    const url = 'https://example.com/quota';
    writeFileSync(trajectory, JSON.stringify({ role: 'assistant', content: '', tool_calls: [
      { id: 'first', function: { name: 'Bash', arguments: JSON.stringify({ description: '第一步' }) } },
      { id: 'fetch', function: { name: 'web_fetch', arguments: JSON.stringify({ url, description: longDescription }) } },
    ] }) + '\n');
    const drained = drainDoubaoTranscript(trajectory, 0);
    const tools = new DoubaoTurnTools();
    const turn = { turnId: 'long-description', started: true } as unknown as CodexPendingTurn;
    for (const event of drained.events) if (event.cotEntries) tools.observe(turn, event.cotEntries);
    expect(tools.exportCalls(turn)).toEqual([{ id: 'first', description: '第一步' }, { id: 'fetch' }]);

    // The raw long description must remain anchor-less rather than being
    // rewritten into a different built-in status by export metadata.
    const exported = [
      '第一步',
      longDescription,
      '真正的回答开头，必须保留。',
      `已阅读内容: ${url}`,
      '真正的回答结尾，必须保留。',
    ].join('\n\n');
    expect(stripDoubaoExportToolStatus(exported, tools.totalCount(turn),
      tools.descriptions(turn), tools.exportCalls(turn))).toBe(exported);
    expect(stripDoubaoExportToolStatus(exported, tools.totalCount(turn), tools.descriptions(turn)))
      .toBe(exported);
  });

  it('incrementally picks up an appended second turn', () => {
    const root = join(tmpdir(), `doubao-bridge-inc-${process.pid}`);
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, '## [2026-11-02T05:40:07.000Z] 需求\n第一问\n');
    writeFileSync(trajectory, JSON.stringify({ role: 'assistant', content: '第一答' }) + '\n');
    const r1 = drainDoubaoTranscript(trajectory, 0);
    expect(r1.events).toHaveLength(2);

    writeFileSync(assignment, '## [2026-11-02T05:42:00.000Z] 需求\n第二问\n', { flag: 'a' });
    writeFileSync(trajectory, JSON.stringify({ role: 'assistant', content: '第二答' }) + '\n', { flag: 'a' });
    const r2 = drainDoubaoTranscript(trajectory, r1.newOffset, { state: r1.state });
    expect(r2.events.map(e => e.kind)).toEqual(['user', 'assistant_final']);
    expect(r2.events[0]!.text).toBe('第二问');
    expect(r2.events[1]!.text).toBe('第二答');
  });

  it('ignores assistant rows with empty content or only tool_calls narration', () => {
    const root = join(tmpdir(), `doubao-bridge-skip-${process.pid}`);
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, '## [2026-11-02T05:40:07.000Z] 需求\n问题\n');
    writeFileSync(trajectory, [
      JSON.stringify({ role: 'assistant', content: '' }),
      JSON.stringify({ role: 'assistant', content: '中间旁白', tool_calls: [{ id: 't1' }] }),
    ].join('\n') + '\n');
    const r = drainDoubaoTranscript(trajectory, 0);
    expect(r.events.map(e => e.kind)).toEqual(['user']);
  });
});

/** Stateful cursor helper: replays what the worker's 1s ticker does. Drains
 *  through the adapter's registered spec (not the service function directly)
 *  so the ctx/openTurns forwarding in `doubaoBridgeSpec` is covered too. The
 *  open-turn count is measured from the REAL queue immediately before each
 *  drain, exactly like structuredBridgeIngestPath in the worker. */
function tickDrain(
  trajectory: string,
  cursor: { offset: number; state: unknown },
  queue?: CodexBridgeQueue,
) {
  const openTurns = queue
    ? queue.peek().filter(turn => turn.started && turn.finalText === undefined).length
    : undefined;
  const r = doubaoBridgeSpec.drain(trajectory, cursor.offset, {
    adoptMode: false,
    state: cursor.state,
    openTurns,
  });
  cursor.offset = r.newOffset;
  cursor.state = r.state;
  return r;
}

const heading = (ts: string, body: string) => `## [${ts}] 需求\n${body}\n`;
const finalRow = (text: string) => JSON.stringify({ role: 'assistant', content: text }) + '\n';
const toolRow = (id: string, name: string, args: unknown) => JSON.stringify({
  role: 'assistant', content: 'Tool preparation', reasoning_content: 'PRIVATE_REASONING',
  tool_calls: [{ id, type: 'function', function: { name, arguments: args } }],
}) + '\n';
const resultRow = (id: string, content: string) => JSON.stringify({ role: 'tool', tool_call_id: id, content }) + '\n';

describe('doubao execution timeline', () => {
  it('preserves progress written between split heading and body appends', () => {
    const { assignment, trajectory } = makeSession(join(tmpdir(), `doubao-progress-split-${process.pid}`));
    const ts = '2026-11-12T00:30:00.000Z';
    const queue = new CodexBridgeQueue(() => Date.parse(ts));
    const observed: unknown[] = [];
    queue.setCotObserver(entries => observed.push(...entries));
    queue.mark('split', 'inspect split input', Date.parse(ts));
    writeFileSync(assignment, `## [${ts}] 需求\n`);
    writeFileSync(trajectory, toolRow('read-split', 'Read', { file_path: 'src/main.ts' }));
    const cursor = { offset: 0, state: undefined as unknown };
    expect(tickDrain(trajectory, cursor, queue).events).toEqual([]);
    expect(tickDrain(trajectory, cursor, queue).events).toEqual([]);
    writeFileSync(assignment, 'inspect split input\n', { flag: 'a' });
    writeFileSync(trajectory, resultRow('read-split', 'read output') + finalRow('Done'), { flag: 'a' });
    queue.ingest(tickDrain(trajectory, cursor, queue).events);
    expect(observed).toMatchObject([
      { kind: 'tool_call', id: 'read-split', subject: 'src/main.ts' },
      { kind: 'tool_result', id: 'read-split' },
    ]);
    expect(queue.drainEmittable().map(turn => turn.finalText)).toEqual(['Done']);
    expect(tickDrain(trajectory, cursor, queue).events).toEqual([]);
  });

  it('streams tool calls and results across polls while keeping the turn open until its final', () => {
    const { assignment, trajectory } = makeSession(join(tmpdir(), `doubao-progress-${process.pid}`));
    const ts = '2026-11-12T01:00:00.000Z';
    const queue = new CodexBridgeQueue(() => Date.parse(ts));
    const observed: Array<{ turnId: string; entries: unknown }> = [];
    queue.setCotObserver((entries, turn) => observed.push({ turnId: turn.turnId, entries }));
    queue.mark('turn-1', 'inspect files', Date.parse(ts));
    writeFileSync(assignment, heading(ts, 'inspect files'));
    writeFileSync(trajectory, toolRow('read-1', 'Read', JSON.stringify({ file_path: 'src/app.ts' })));
    const cursor = { offset: 0, state: undefined as unknown };
    queue.ingest(tickDrain(trajectory, cursor, queue).events);
    expect(observed).toEqual([{ turnId: 'turn-1', entries: [{
      kind: 'tool_call', id: 'read-1', name: 'Read',
      args: JSON.stringify({ file_path: 'src/app.ts' }), subject: 'src/app.ts',
    }] }]);
    expect(queue.drainEmittable()).toEqual([]);
    expect(tickDrain(trajectory, cursor, queue).events).toEqual([]);

    writeFileSync(trajectory, resultRow('read-1', 'public tool output'), { flag: 'a' });
    queue.ingest(tickDrain(trajectory, cursor, queue).events);
    expect(observed[1]).toEqual({ turnId: 'turn-1', entries: [
      { kind: 'tool_result', id: 'read-1', result: 'public tool output' },
    ] });
    expect(queue.drainEmittable()).toEqual([]);
    writeFileSync(trajectory, finalRow('Finished'), { flag: 'a' });
    queue.ingest(tickDrain(trajectory, cursor, queue).events);
    expect(queue.drainEmittable().map(turn => [turn.turnId, turn.finalText])).toEqual([['turn-1', 'Finished']]);
    expect(observed).toHaveLength(2);
    expect(JSON.stringify(observed)).not.toContain('PRIVATE_REASONING');
    expect(JSON.stringify(observed)).not.toContain('Tool preparation');
  });

  it('keeps both execution timelines on their own turns when a new prompt and old final arrive together', () => {
    const { assignment, trajectory } = makeSession(join(tmpdir(), `doubao-progress-boundary-${process.pid}`));
    const ts = '2026-11-12T02:00:00.000Z';
    const nextTs = '2026-11-12T02:00:10.000Z';
    const queue = new CodexBridgeQueue(() => Date.parse(ts));
    const observed: Array<[string, string[]]> = [];
    queue.setCotObserver((entries, turn) => observed.push([turn.turnId, entries.map(entry => entry.kind)]));
    queue.mark('first', 'first request', Date.parse(ts));
    writeFileSync(assignment, heading(ts, 'first request'));
    writeFileSync(trajectory, '');
    const cursor = { offset: 0, state: undefined as unknown };
    queue.ingest(tickDrain(trajectory, cursor, queue).events);
    queue.mark('next', 'next request', Date.parse(nextTs));
    writeFileSync(assignment, heading(nextTs, 'next request'), { flag: 'a' });
    writeFileSync(trajectory, toolRow('a', 'Read', {}) + resultRow('a', 'first output') + finalRow('First answer')
      + toolRow('b', 'Bash', { command: 'echo done' }) + resultRow('b', 'done') + finalRow('Next answer'));
    queue.ingest(tickDrain(trajectory, cursor, queue).events);
    expect(observed).toEqual([
      ['first', ['tool_call']], ['first', ['tool_result']],
      ['next', ['tool_call']], ['next', ['tool_result']],
    ]);
    expect(queue.drainEmittable().map(turn => [turn.turnId, turn.finalText])).toEqual([
      ['first', 'First answer'], ['next', 'Next answer'],
    ]);
    expect(tickDrain(trajectory, cursor, queue).events).toEqual([]);
  });

  it('does not replay ownerless tool history into a later prompt', () => {
    const { assignment, trajectory } = makeSession(join(tmpdir(), `doubao-progress-orphan-${process.pid}`));
    writeFileSync(trajectory, toolRow('old', 'Read', {}) + resultRow('old', 'old result'));
    const cursor = { offset: 0, state: undefined as unknown };
    expect(tickDrain(trajectory, cursor).events).toEqual([]);
    const ts = '2026-11-12T03:00:00.000Z';
    const queue = new CodexBridgeQueue(() => Date.parse(ts));
    const observed: unknown[] = [];
    queue.setCotObserver(entries => observed.push(...entries));
    queue.mark('fresh', 'fresh request', Date.parse(ts));
    writeFileSync(assignment, heading(ts, 'fresh request'));
    writeFileSync(trajectory, toolRow('fresh', 'Grep', { pattern: 'RepositoryForm' }) + finalRow('Fresh answer'), { flag: 'a' });
    queue.ingest(tickDrain(trajectory, cursor, queue).events);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ id: 'fresh', name: 'Grep', subject: 'RepositoryForm' });
    expect(queue.drainEmittable().map(turn => turn.finalText)).toEqual(['Fresh answer']);
  });

  it('bounds tool payloads, extracts subjects before truncation, and ignores malformed/private records', () => {
    const { assignment, trajectory } = makeSession(join(tmpdir(), `doubao-progress-bounds-${process.pid}`));
    writeFileSync(assignment, heading('2026-11-12T04:00:00.000Z', 'bounded tools'));
    const args = JSON.stringify({ content: 'x'.repeat(10_000), file_path: 'src/long.ts' });
    const output = 'y'.repeat(10_000);
    writeFileSync(trajectory, [
      JSON.stringify({ role: 'assistant', content: '', reasoning_content: 'PRIVATE_REASONING' }) + '\n',
      JSON.stringify({ role: 'assistant', content: 'not a final', tool_calls: [null, { id: 'missing-function' }] }) + '\n',
      JSON.stringify({ role: 'tool', tool_call_id: null, content: 'unmatched' }) + '\n',
      ...[undefined, null, 42, { text: 'unsupported' }, ['unsupported']].map(content =>
        JSON.stringify({ role: 'tool', tool_call_id: 'invalid-result', content }) + '\n'),
      toolRow('write', 'Write', args), resultRow('write', output),
    ].join(''));
    const result = drainDoubaoTranscript(trajectory, 0);
    expect(result.events.map(event => event.kind)).toEqual(['user', 'cot', 'cot']);
    const call = result.events[1]!.cotEntries![0]!;
    const returned = result.events[2]!.cotEntries![0]!;
    expect(call).toMatchObject({ kind: 'tool_call', subject: 'src/long.ts' });
    if (call.kind === 'tool_call') expect(call.args.length).toBeLessThan(args.length);
    if (returned.kind === 'tool_result') expect(returned.result.length).toBeLessThan(output.length);
    expect(result.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
    expect(JSON.stringify(result.events)).not.toContain('PRIVATE_REASONING');
  });
});

describe('doubao two-file cross-window ordering', () => {
  it('delivers the previous final before starting the next prompt seen in the same drain window', () => {
    // Real failure shape: assignment appends at SUBMIT, trajectory appends at
    // COMPLETION, so one poll can see the next prompt and the previous final
    // together. Emitting the prompt first starts the new turn, the queue HOL-
    // drops the old one, and the old answer closes the NEW turn while the new
    // answer is later stranded.
    const root = join(tmpdir(), `doubao-cross-window-${process.pid}`);
    const { assignment, trajectory } = makeSession(root);
    const t1 = '2026-11-03T01:00:00.000Z';
    const t2 = '2026-11-03T01:00:10.000Z';
    const clock = Date.parse(t1);
    const queue = new CodexBridgeQueue(() => clock);
    queue.mark('turn-1', '问题一：只回复 ANSWER_ONE', clock);
    writeFileSync(assignment, heading(t1, '问题一：只回复 ANSWER_ONE'));
    const cursor = { offset: 0, state: undefined as unknown };

    // tick 1: turn-1's prompt starts its queue head.
    let r = tickDrain(trajectory, cursor, queue);
    queue.ingest(r.events);
    expect(r.events.map(e => e.kind)).toEqual(['user']);

    queue.mark('turn-2', '问题二：只回复 ANSWER_TWO', clock + 10_000);
    writeFileSync(assignment, heading(t2, '问题二：只回复 ANSWER_TWO'), { flag: 'a' });
    writeFileSync(trajectory, finalRow('ANSWER_ONE'));

    // tick 2: the queue holds turn-1 open, so the final closes it FIRST and
    // turn-2's prompt starts afterwards in the same window — no hold needed.
    r = tickDrain(trajectory, cursor, queue);
    expect(r.events.map(e => e.kind)).toEqual(['assistant_final', 'user']);
    expect(r.events[0]!.text).toBe('ANSWER_ONE');
    queue.ingest(r.events);
    let ready = queue.drainEmittable();
    expect(ready.map(t => [t.turnId, t.finalText])).toEqual([['turn-1', 'ANSWER_ONE']]);

    // tick 3: turn-2's own final lands and closes it.
    writeFileSync(trajectory, finalRow('ANSWER_TWO'), { flag: 'a' });
    r = tickDrain(trajectory, cursor, queue);
    expect(r.events.map(e => e.kind)).toEqual(['assistant_final']);
    queue.ingest(r.events);
    ready = queue.drainEmittable();
    expect(ready.map(t => [t.turnId, t.finalText])).toEqual([['turn-2', 'ANSWER_TWO']]);
  });

  it('pairs a prompt and its own final that both land in one window with no extra tick', () => {
    const root = join(tmpdir(), `doubao-fast-turn-${process.pid}`);
    const { assignment, trajectory } = makeSession(root);
    const ts = '2026-11-03T02:00:00.000Z';
    const queue = new CodexBridgeQueue(() => Date.parse(ts));
    queue.mark('turn-1', '快问快答：只回复 FAST_OK', Date.parse(ts));
    writeFileSync(assignment, heading(ts, '快问快答：只回复 FAST_OK'));
    writeFileSync(trajectory, finalRow('FAST_OK'));

    const r = drainDoubaoTranscript(trajectory, 0, { openTurns: 0 });
    expect(r.events.map(e => e.kind)).toEqual(['user', 'assistant_final']);
    queue.ingest(r.events);
    expect(queue.drainEmittable().map(t => [t.turnId, t.finalText]))
      .toEqual([['turn-1', 'FAST_OK']]);
  });

  it('still emits a prompt with no final in the window (preserves the existing start path)', () => {
    const root = join(tmpdir(), `doubao-prompt-only-${process.pid}`);
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, heading('2026-11-03T03:00:00.000Z', '只有问题还没有回答'));
    const r = drainDoubaoTranscript(trajectory, 0, { openTurns: 0 });
    expect(r.events.map(e => e.kind)).toEqual(['user']);
    // No balance is kept in driver state: the queue is the sole owner of which
    // turns are open (a file-derived counter could never see Esc retirement).
    // (It only remembers digests of requests it has started, never a count.)
    expect(r.state).toEqual({
      assignmentOffset: expect.any(Number),
      trajectoryOffset: 0,
      startedRequests: [expect.stringMatching(/^[0-9a-f]{32}$/)],
    });
  });

  it('does not let an Esc-interrupted turn with no transcript record steal later fast-turn answers', () => {
    // doubao writes nothing to trajectory.jsonl after Esc (`Stopped`, no
    // records). The worker retires that queue mark; the next two turns complete
    // fast (prompt + final in one window each). A file-derived balance would
    // keep counting the dead turn and shift every answer by one.
    const root = join(tmpdir(), `doubao-interrupted-${process.pid}`);
    const { assignment, trajectory } = makeSession(root);
    const queue = new CodexBridgeQueue(() => Date.now());
    const cursor = { offset: 0, state: undefined as unknown };
    const emitted: Array<[string, string?]> = [];
    const tick = () => {
      const r = tickDrain(trajectory, cursor, queue);
      queue.ingest(r.events);
      for (const t of queue.drainEmittable()) emitted.push([t.turnId, t.finalText]);
      return r;
    };

    queue.mark('turn-1', '问题一：只回复 A1');
    writeFileSync(assignment, heading(new Date().toISOString(), '问题一：只回复 A1'));
    tick();
    // Esc: doubao appends no record; the worker retires the mark exactly as
    // handleExactTurnInterrupt does.
    expect(queue.dropPendingTurn('turn-1', undefined, true)).not.toBeNull();

    for (const [id, q, a] of [
      ['turn-2', '问题二：只回复 A2', 'A2'],
      ['turn-3', '问题三：只回复 A3', 'A3'],
    ] as const) {
      queue.mark(id, q);
      writeFileSync(assignment, heading(new Date(Date.now() + 1_000).toISOString(), q), { flag: 'a' });
      writeFileSync(trajectory, finalRow(a), { flag: 'a' });
      tick();
    }
    expect(emitted).toEqual([['turn-2', 'A2'], ['turn-3', 'A3']]);
  });

  it('pairs the post-resume fast turn even when assignment.md already holds pre-restart history', () => {
    // Fresh-empty late attach over a resumed session: trajectory.jsonl does not
    // exist yet, but assignment.md still contains the pre-restart prompt. Its
    // user event matches no queue mark, so the queue reports zero open turns;
    // it must not steal the first post-resume final when that turn completes
    // in one window.
    const root = join(tmpdir(), `doubao-resume-history-${process.pid}`);
    const { assignment, trajectory } = makeSession(root);
    const tOld = '2026-11-03T06:00:00.000Z';
    const tNew = '2026-11-03T06:00:05.000Z';
    const queue = new CodexBridgeQueue(() => Date.parse(tNew));
    const cursor = { offset: 0, state: undefined as unknown };
    const tick = () => {
      const r = tickDrain(trajectory, cursor, queue);
      queue.ingest(r.events);
      const out = queue.drainEmittable().map(t => [t.turnId, t.finalText] as [string, string?]);
      return { r, out };
    };

    // Attach tick: trajectory absent; only the old prompt section is read.
    writeFileSync(assignment, heading(tOld, '重启前的问题：只回复 OLD_ANSWER'));
    expect(tick().out).toEqual([]);

    // First post-restart turn is fast and creates trajectory.jsonl.
    queue.mark('turn-new', '新问题：只回复 NEW_ANSWER', Date.parse(tNew));
    writeFileSync(assignment, heading(tNew, '新问题：只回复 NEW_ANSWER'), { flag: 'a' });
    writeFileSync(trajectory, finalRow('NEW_ANSWER'));
    expect(tick().out).toEqual([['turn-new', 'NEW_ANSWER']]);
  });

  it('does not strand the next turn when stop arrives before the first drain started the mark', () => {
    // flushPending builds the mark BEFORE writeInput; the first assignment.md
    // section is read only on the next 1s tick. A ctrlc stop landing inside
    // that window must retire the UNSTARTED mark: when its prompt section is
    // drained afterwards it must not start a dead open turn, or the next fast
    // turn's answer misattributes to it and shifts every later fast turn.
    const root = join(tmpdir(), `doubao-stop-before-start-${process.pid}`);
    const { assignment, trajectory } = makeSession(root);
    const queue = new CodexBridgeQueue(Date.now);
    const cursor = { offset: 0, state: undefined as unknown };
    const emitted: Array<[string, string?]> = [];
    const tick = () => {
      const r = tickDrain(trajectory, cursor, queue);
      queue.ingest(r.events);
      for (const t of queue.drainEmittable()) emitted.push([t.turnId, t.finalText]);
    };

    // Mark built (message submitted) but no drain has happened yet; the user
    // presses the explicit Stop control within the sub-second window.
    queue.mark('om_1', '问题一：只回复 A1');
    expect(queue.dropPendingTurn('om_1', undefined, true)).not.toBeNull();
    // Its prompt section is only observed NOW (next poll) — must match no mark.
    writeFileSync(assignment, heading(new Date().toISOString(), '问题一：只回复 A1'));
    tick();
    // The following fast turn must pair with its own answer normally.
    queue.mark('om_2', '问题二：只回复 A2');
    writeFileSync(assignment, heading(new Date(Date.now() + 1_000).toISOString(), '问题二：只回复 A2'), { flag: 'a' });
    writeFileSync(trajectory, finalRow('A2'));
    tick();
    expect(emitted).toEqual([['om_2', 'A2']]);
  });

  it('does not deliver a late terminal answer that lands after the turn was interrupted', () => {
    // Documented stop semantics (docs/doubao §3/§6): Esc settles the turn as
    // stopped and the mark is retired; a terminal answer the model writes at
    // almost the same moment has no owner (openTurns=0, no prompt in the
    // window) and must NOT be emitted as a Lark reply. The text stays visible
    // in the native terminal/logs; other structured bridges behave the same.
    const root = join(tmpdir(), `doubao-late-final-${process.pid}`);
    const { trajectory } = makeSession(root);
    // No assignment delta in this window (its prompt was drained earlier);
    // queue reports zero open turns because Esc retired the mark.
    writeFileSync(trajectory, finalRow('迟到的回答'));
    const r = drainDoubaoTranscript(trajectory, 0, { openTurns: 0 });
    expect(r.events).toEqual([]);
  });
});

describe('doubao assignment heading/body split write', () => {
  it('holds at the heading when the body lands in a later append, then parses the whole turn', () => {
    // doubao's buffered writer can flush heading and body separately. The old
    // parser committed the offset past the body-less heading, so the body was
    // skipped forever: that Lark turn never started and its final could never
    // be attributed.
    const root = join(tmpdir(), `doubao-torn-heading-${process.pid}`);
    const { assignment, trajectory } = makeSession(root);
    const ts = '2026-11-03T04:00:00.000Z';
    const queue = new CodexBridgeQueue(() => Date.parse(ts));
    queue.mark('turn-1', '撕裂写入的正文：只回复 SPLIT_OK', Date.parse(ts));
    const cursor = { offset: 0, state: undefined as unknown };
    const tick = () => {
      const r = tickDrain(trajectory, cursor, queue);
      queue.ingest(r.events);
      return { r, ready: queue.drainEmittable() };
    };

    writeFileSync(assignment, heading(ts, '').trimEnd() + '\n');
    let t = tick();
    expect(t.r.events).toEqual([]);
    expect((t.r.state as { assignmentOffset: number }).assignmentOffset).toBe(0);

    writeFileSync(assignment, '撕裂写入的正文：只回复 SPLIT_OK\n', { flag: 'a' });
    t = tick();
    expect(t.r.events.map(e => e.kind)).toEqual(['user']);
    expect(t.r.events[0]!.text).toBe('撕裂写入的正文：只回复 SPLIT_OK');

    writeFileSync(trajectory, finalRow('SPLIT_OK'));
    t = tick();
    expect(t.r.events.map(e => e.kind)).toEqual(['assistant_final']);
    expect(t.ready.map(x => [x.turnId, x.finalText])).toEqual([['turn-1', 'SPLIT_OK']]);
  });
});
