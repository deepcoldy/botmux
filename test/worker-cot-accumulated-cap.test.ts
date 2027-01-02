/**
 * The accumulated CoT shipped per turn stays within THINKING_ACCUMULATED_CAP
 * entry by entry: one long entry or a large batch no longer carries the total
 * past it, and the timeline ends with the「…」node as soon as the cap is hit.
 */
import { describe, expect, it, vi } from 'vitest';
import { stripTrailingBridgeSentinelLine } from '../src/services/bridge-fallback-gate.js';
import { extractCotEntries, type TranscriptEvent } from '../src/services/claude-transcript.js';
import { CodexAppCotCollector } from '../src/services/codex-app-cot.js';
import { codexCotEntriesFromResponseItem } from '../src/services/codex-transcript.js';
import { buildTurnReplyCard, publicReplyCardTools } from '../src/im/lark/turn-reply-card.js';
import type { CotEntry } from '../src/types.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const CAP = 100;

function worker(realFlush = false) {
  const scope: Record<string, any> = {
    lastInitConfig: {},
    THINKING_ACCUMULATED_CAP: CAP,
    thinkingTurnKey: undefined,
    thinkingTurn: undefined,
    thinkingEntries: [],
    thinkingTotalChars: 0,
    thinkingCapNoted: false,
    thinkingEmitTimer: null,
    thinkingLastEmitMs: 0,
    sessionId: 'session-cot-cap',
    clearTimeout: vi.fn(),
    scheduleThinkingEmit: vi.fn(),
    flushThinkingUpdate: vi.fn(),
    send: vi.fn(),
    log: vi.fn(),
    stripTrailingBridgeSentinelLine,
  };
  for (const name of ['cotEntryChars', 'cotEntryWithoutSentinel', 'observeCotEntries']) scope[name] = loadWorkerFunction(name, scope);
  if (realFlush) {
    // A controllable one-shot timer token: the real flush clears it and sends
    // synchronously, while observeCotEntries keeps its production scheduling.
    scope.scheduleThinkingEmit = vi.fn(() => { scope.thinkingEmitTimer = {}; });
    scope.flushThinkingUpdate = loadWorkerFunction('flushThinkingUpdate', scope);
  }
  return scope;
}

const ellipsis: CotEntry = { kind: 'thinking', text: '…' };

it.each(['codex', 'codex-app', 'traex', 'antigravity'])('only exposes allowlisted tool activity for %s', cliId => {
  const w = worker();
  w.lastInitConfig = { cliId };
  const turn = { turnId: 'om_live', dispatchAttempt: 2 };
  const supported = cliId !== 'antigravity';
  for (const [name, args, label, detail] of [
    ['shell', JSON.stringify({ command: ['/bin/zsh', '-lc', 'gh pr checks 123 --secret'] }), 'ci', '#123'],
    ['exec_command', '{"cmd":"cd repo && bun run build"}', 'build', undefined],
    ['exec_command', '{"cmd":"bun test private"}', 'test', undefined],
    ['apply_patch', 'secret', 'edit', undefined],
    ['shell', '{"command":"echo bun test"}', undefined, undefined],
    ['shell', '{broken', undefined, undefined],
  ]) {
    w.observeCotEntries([{ kind: 'tool_call', id: 'id', name, args }], turn);
    expect(w.send).toHaveBeenLastCalledWith({
      ...turn, type: 'turn_progress', stage: 'tool_started',
      ...(supported && label ? {
        toolActivity: label,
        tools: [{ id: 'id', state: 'started', activity: label, ...(detail ? { detail } : {}) }],
      } : {}),
    });
  }
});

it.each(['claude-code', 'seed', 'relay', 'genius'])('reports allowlisted Claude tool activity for %s without leaking inputs', cliId => {
  const w = worker();
  w.lastInitConfig = { cliId };
  const turn = { turnId: 'om_live', dispatchAttempt: 2 };
  for (const [name, args, label, detail] of [
    ['Bash', JSON.stringify({ command: 'gh pr checks 123 --secret' }), 'ci', '#123'],
    ['Bash', '{"command":"cd repo && bun run build"}', 'build', undefined],
    ['Bash', '{"command":"bun test private"}', 'test', undefined],
    ['Bash', '{"command":"git diff -- private"}', 'changes', undefined],
    ['Read', '{"file_path":"/secret"}', 'read', undefined],
    ['Grep', '{"pattern":"secret"}', 'read', undefined],
    ['Glob', '{"pattern":"secret"}', 'read', undefined],
    ['Edit', '{"file_path":"/secret"}', 'edit', undefined],
    ['Write', '{"file_path":"/secret"}', 'edit', undefined],
    ['MultiEdit', '{"file_path":"/secret"}', 'edit', undefined],
    ['NotebookEdit', '{"notebook_path":"/secret"}', 'edit', undefined],
    ['WebSearch', '{"query":"secret"}', 'search', undefined],
    ['Bash', '{"command":"echo bun test"}', undefined, undefined],
    ['Bash', '{broken', undefined, undefined],
  ]) {
    w.observeCotEntries([{ kind: 'tool_call', id: 'id', name, args }], turn);
    expect(w.send).toHaveBeenLastCalledWith({
      ...turn, type: 'turn_progress', stage: 'tool_started',
      ...(label ? {
        toolActivity: label,
        tools: [{ id: 'id', state: 'started', activity: label, ...(detail ? { detail } : {}) }],
      } : {}),
    });
  }
  expect(JSON.stringify(w.send.mock.calls)).not.toMatch(/secret|private|repo|bun test|git diff/);
  w.observeCotEntries([{ kind: 'tool_result', id: 'id', result: 'secret output' }], turn);
  w.observeCotEntries([{ kind: 'thinking', text: 'secret reasoning' }], turn);
  expect(w.send.mock.calls.slice(-2)).toEqual([
    [{ ...turn, type: 'turn_progress', stage: 'tool_returned', tools: [{ id: 'id', state: 'returned' }] }],
    [{ ...turn, type: 'turn_progress', stage: 'model_output' }],
  ]);
});

it('ships the latest reasoning heading with thinking_update even after the CoT cap', () => {
  const w = worker(true);
  w.lastInitConfig = { cliId: 'claude-code', locale: 'zh' };
  w.THINKING_ACCUMULATED_CAP = 120;
  const turn = { turnId: 'om_heading', dispatchAttempt: 1 };
  const updates = () => w.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'thinking_update');

  w.observeCotEntries([{ kind: 'thinking', text: 'first\n**Inspecting card layout**' }], turn);
  w.flushThinkingUpdate();
  expect(updates().at(-1).heading).toBe('Inspecting card layout');

  // A reasoning line without a usable heading keeps the previous one.
  w.observeCotEntries([{ kind: 'thinking', text: '```' }], turn);
  w.flushThinkingUpdate();
  expect(updates().at(-1).heading).toBe('Inspecting card layout');

  // Fill past the cap; a later reasoning line still refreshes the heading.
  w.observeCotEntries([{ kind: 'text', text: 'x'.repeat(400) }], turn);
  w.flushThinkingUpdate();
  w.observeCotEntries([{ kind: 'thinking', text: 'Still working\nRunning regression tests now' }], turn);
  w.flushThinkingUpdate();
  expect(updates().at(-1).heading).toBe('Running regression tests now');
});

it('ships rich live activity on thinking_update and keeps updating it after the CoT cap', () => {
  const w = worker(true);
  // Detailed mode appends raw tool entries; compact mode buffers routine calls
  // until a thinking/milestone entry flushes the group.
  w.lastInitConfig = { cliId: 'claude-code', locale: 'zh', codexAppProgress: 'detailed' };
  w.THINKING_ACCUMULATED_CAP = 80;
  const turn = { turnId: 'om_live_activity', dispatchAttempt: 1 };
  const updates = () => w.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'thinking_update');
  const flush = () => { w.thinkingEmitTimer = {}; w.flushThinkingUpdate(); };

  w.observeCotEntries([{ kind: 'tool_call', id: 't1', name: 'Bash', args: '{}', subject: 'bun run typecheck' }], turn);
  flush();
  expect(updates().at(-1).liveActivity).toEqual({
    current: { id: 't1', activity: 'typecheck', detail: 'bun run typecheck', state: 'running' },
    recent: [],
    counts: {},
    thoughts: 0,
  });

  w.observeCotEntries([{ kind: 'tool_result', id: 't1', result: 'EXIT:0' }, { kind: 'thinking', text: 'running tests' }], turn);
  flush();
  expect(updates().at(-1).liveActivity).toEqual({
    recent: [{ id: 't1', activity: 'typecheck', detail: 'bun run typecheck', state: 'done' }],
    counts: { typecheck: 1 },
    thoughts: 1,
  });
  expect(updates().at(-1).liveActivity.current).toBeUndefined();

  // Push the CoT timeline past its cap: the entry list stops growing, but the
  // live card keeps receiving the readable activity snapshot.
  w.observeCotEntries([{ kind: 'text', text: 'x'.repeat(200) }], turn);
  flush();
  w.observeCotEntries([
    { kind: 'tool_call', id: 't2', name: 'Bash', args: '{}', subject: './node_modules/.bin/vitest run test/a.test.ts 2>&1 | tail -5' },
  ], turn);
  flush();
  expect(updates().at(-1).liveActivity.current).toEqual({
    id: 't2', activity: 'test', detail: 'a.test.ts', state: 'running',
  });

  // A piped test run exits 0 while reporting failures; the summary line still
  // marks the row failed with a readable hint.
  w.observeCotEntries([
    { kind: 'tool_result', id: 't2', result: ' Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)' },
  ], turn);
  flush();
  expect(updates().at(-1).liveActivity).toEqual({
    recent: [
      { id: 't1', activity: 'typecheck', detail: 'bun run typecheck', state: 'done' },
      { id: 't2', activity: 'test', detail: 'a.test.ts', state: 'failed', hint: '1 failed | 2 passed (3)' },
    ],
    counts: { typecheck: 1, test: 1 },
    thoughts: 1,
  });

  // A replayed call for an already-finished id neither reopens nor recounts it.
  w.observeCotEntries([
    { kind: 'tool_call', id: 't2', name: 'Bash', args: '{}', subject: 'vitest run test/a.test.ts' },
    { kind: 'tool_result', id: 't2', result: 'Tests  3 passed (3)' },
  ], turn);
  flush();
  expect(updates().at(-1).liveActivity.counts).toEqual({ typecheck: 1, test: 1 });
});

it('flushes live activity for compact-buffered routine tools once the turn has a visible timeline', () => {
  const w = worker(true);
  w.lastInitConfig = { cliId: 'claude-code', locale: 'zh' };
  w.THINKING_ACCUMULATED_CAP = 60_000;
  const turn = { turnId: 'om_compact', dispatchAttempt: 1 };
  const updates = () => w.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'thinking_update');

  w.observeCotEntries([{ kind: 'thinking', text: 'checking files' }], turn);
  w.thinkingEmitTimer = {};
  w.flushThinkingUpdate();
  expect(updates()).toHaveLength(1);
  expect(updates().at(-1).liveActivity).toMatchObject({ thoughts: 1 });

  // Compact projection buffers a routine read (no new timeline entry), but the
  // live card still receives the fresh current tool on top of the visible timeline.
  w.observeCotEntries([{ kind: 'tool_call', id: 'c1', name: 'Read', args: '{}', subject: '/repo/src/a.ts' }], turn);
  expect(w.scheduleThinkingEmit).toHaveBeenCalledTimes(2);
  w.thinkingEmitTimer = {};
  w.flushThinkingUpdate();
  expect(updates().at(-1).entries).toHaveLength(1);
  expect(updates().at(-1).liveActivity.current).toEqual({
    id: 'c1', activity: 'read', detail: 'a.ts', state: 'running',
  });
});

it('keeps only the newest finished facts in the live activity snapshot', () => {
  const w = worker(true);
  w.lastInitConfig = { cliId: 'claude-code', locale: 'zh', codexAppProgress: 'detailed' };
  w.THINKING_ACCUMULATED_CAP = 60_000;
  const turn = { turnId: 'om_recent', dispatchAttempt: 1 };
  const updates = () => w.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'thinking_update');
  for (let i = 0; i < 6; i++) {
    w.observeCotEntries([
      { kind: 'tool_call', id: `r${i}`, name: 'Read', args: '{}', subject: `/repo/src/f${i}.ts` },
      { kind: 'tool_result', id: `r${i}`, result: 'ok' },
    ], turn);
  }
  w.thinkingEmitTimer = {};
  w.flushThinkingUpdate();
  const live = updates().at(-1).liveActivity;
  expect(live.current).toBeUndefined();
  expect(live.recent.map((item: any) => item.detail)).toEqual(['f2.ts', 'f3.ts', 'f4.ts', 'f5.ts']);
  expect(live.counts).toEqual({ read: 6 });
});

it('records a Codex App failed command as failed in both tools and live activity', () => {
  const w = worker(true);
  w.lastInitConfig = { cliId: 'codex-app', locale: 'zh' };
  w.THINKING_ACCUMULATED_CAP = 60_000;
  const turn = { turnId: 'om_app_fail', dispatchAttempt: 1 };
  const collector = new CodexAppCotCollector();
  const item = { type: 'commandExecution', command: 'bun run build', id: 'app-fail' };
  w.observeCotEntries(collector.observe('item/started', { item }), turn);
  w.observeCotEntries(collector.observe('item/completed', {
    item: { ...item, exitCode: 1, durationMs: 1200, aggregatedOutput: 'Error: private failure' },
  }), turn);
  expect(w.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'turn_progress').at(-1))
    .toMatchObject({ stage: 'tool_returned', tools: [{ id: 'app-fail', state: 'returned', failed: true }] });
  w.thinkingEmitTimer = {};
  w.flushThinkingUpdate();
  const update = w.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'thinking_update').at(-1);
  expect(update.liveActivity).toMatchObject({
    recent: [{ id: 'app-fail', activity: 'build', detail: 'bun run build', state: 'failed', hint: 'private failure' }],
    counts: { build: 1 },
  });
  expect(update.liveActivity.recent[0].hint).not.toMatch(/✗|1\.2s/);
  expect(publicReplyCardTools(w.thinkingEntries, true).find(t => t.id === 'app-fail'))
    .toMatchObject({ compactStatus: 'failed' });
});

it('records a Codex CLI failed command from the exit-code map in tools and live activity', () => {
  const w = worker(true);
  w.lastInitConfig = { cliId: 'codex', codexAppProgress: 'detailed', locale: 'zh' };
  w.THINKING_ACCUMULATED_CAP = 60_000;
  const turn = { turnId: 'om_cli_fail', dispatchAttempt: 1 };
  w.observeCotEntries([
    { kind: 'tool_call', id: 'cli-fail', name: 'shell', args: JSON.stringify({ command: ['npm', 'run', 'build'] }) },
  ], turn);
  w.observeCotEntries([{ kind: 'tool_result', id: 'cli-fail', result: 'Error: broken' }], turn, { 'cli-fail': 1 });
  expect(w.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'turn_progress').at(-1))
    .toMatchObject({ stage: 'tool_returned', tools: [{ id: 'cli-fail', state: 'returned', failed: true }] });
  w.thinkingEmitTimer = {};
  w.flushThinkingUpdate();
  const update = w.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'thinking_update').at(-1);
  expect(update.liveActivity).toMatchObject({
    recent: [{ id: 'cli-fail', activity: 'build', detail: 'npm run build', state: 'failed', hint: 'broken' }],
    counts: { build: 1 },
  });
});

it('emits only classified calls for a mixed batch ending with an unclassified start', () => {
  const w = worker();
  w.lastInitConfig = { cliId: 'claude-code' };
  const turn = { turnId: 'om_mixed_batch', dispatchAttempt: 1 };
  w.observeCotEntries([
    { kind: 'tool_call', id: 't1', name: 'Read', args: '{"file_path":"/repo/worker-pool.ts"}', subject: '/repo/worker-pool.ts' },
    { kind: 'tool_result', id: 't1', result: 'ok' },
    { kind: 'tool_call', id: 't2', name: 'private-tool', args: '{}' },
  ], turn);
  expect(w.send).toHaveBeenLastCalledWith({
    ...turn, type: 'turn_progress', stage: 'tool_started',
    tools: [
      { id: 't1', state: 'started', activity: 'read', detail: 'worker-pool.ts' },
      { id: 't1', state: 'returned' },
    ],
  });
});

it('keeps the returned update for an already-running call in a large lagged batch', () => {
  const w = worker();
  w.lastInitConfig = { cliId: 'codex' };
  const turn = { turnId: 'om_lag_batch', dispatchAttempt: 1 };
  const progress = () => w.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'turn_progress');
  w.observeCotEntries([
    { kind: 'tool_call', id: 'x', name: 'shell', args: JSON.stringify({ command: 'cat src/x.ts' }) },
    { kind: 'tool_call', id: 'y', name: 'shell', args: JSON.stringify({ command: 'bun test' }) },
  ], turn);
  const lagged: CotEntry[] = [
    { kind: 'tool_result', id: 'x', result: 'ok' },
    ...Array.from({ length: 24 }, (_, i) => ({ kind: 'tool_result' as const, id: `orphan-${i}`, result: 'ok' })),
  ];
  w.observeCotEntries(lagged, turn);
  const settled = progress().at(-1);
  expect(settled.tools).toContainEqual({ id: 'x', state: 'returned' });
  expect(settled.tools.length).toBeLessThanOrEqual(24);
  expect(settled.tools.some((u: any) => u.id === 'orphan-0')).toBe(false);
  // The other running call still settles on its own later batch.
  w.observeCotEntries([{ kind: 'tool_result', id: 'y', result: 'ok' }], turn);
  expect(progress().at(-1).tools).toEqual([{ id: 'y', state: 'returned' }]);
});

it.each(['codex-app', 'antigravity'])('reports only redacted activity stages for %s', cliId => {
  const w = worker();
  w.lastInitConfig = { cliId };
  const turn = { turnId: 'om_live', dispatchAttempt: 2 };
  w.observeCotEntries([{ kind: 'tool_call', id: 'id', name: 'test', args: 'secret' }], turn);
  w.observeCotEntries([{ kind: 'tool_result', id: 'id', result: 'secret' }], turn);
  w.observeCotEntries([{ kind: 'thinking', text: 'secret' }], turn);
  expect(w.send.mock.calls).toEqual([
    [{ type: 'turn_progress', ...turn, stage: 'tool_started' }],
    [{ type: 'turn_progress', ...turn, stage: 'tool_returned',
      ...(cliId === 'codex-app' ? { tools: [{ id: 'id', state: 'returned' }] } : {}) }],
    [{ type: 'turn_progress', ...turn, stage: 'model_output' }],
  ]);
});

describe('Codex progress before the shared cap', () => {
  const turn = { turnId: 'om_task', dispatchAttempt: 1 };
  function app(mode?: string) {
    const w = worker(true);
    w.lastInitConfig = { cliId: 'codex-app', codexAppProgress: mode, locale: 'zh' };
    w.THINKING_ACCUMULATED_CAP = 60_000;
    return w;
  }
  const call = (id: string, command = 'rg private-query src'): CotEntry =>
    ({ kind: 'tool_call', id, name: 'shell', args: JSON.stringify({ command }) });
  const result = (id: string, value = '✓ 2s\nprivate-output'): CotEntry =>
    ({ kind: 'tool_result', id, result: value });

  it('keeps late public updates while grouping successful routine commands across batches', () => {
    const w = app();
    const collector = new CodexAppCotCollector();
    for (let i = 1; i <= 80; i++) {
      const item = { type: 'commandExecution', command: 'rg private-query src', id: 'tool-' + i };
      w.observeCotEntries(collector.observe('item/started', { item }), turn);
      w.observeCotEntries(collector.observe('item/completed', {
        item: { ...item, exitCode: 0, aggregatedOutput: 'private-output'.repeat(80) },
      }), turn);
      if (i % 10 === 0) w.observeCotEntries([{ kind: 'text', text: 'checkpoint ' + i }], turn);
    }
    w.flushThinkingUpdate(true);
    const tools = publicReplyCardTools(w.thinkingEntries, true);
    expect(tools.map(t => t.subject)).toEqual(Array(8).fill('× 10'));
    expect(tools.every(t => t.completed)).toBe(true);
    expect(JSON.stringify(w.thinkingEntries)).not.toMatch(/private-query|private-output/);
    expect(w.thinkingEntries.filter((e: CotEntry) => e.kind === 'text')).toHaveLength(8);
    expect(w.thinkingEntries.at(-1)).toEqual({ kind: 'text', text: 'checkpoint 80' });
    expect(w.send.mock.calls.filter(([m]: any[]) => m.type === 'turn_progress')).toHaveLength(168);
  });

  it('counts grouped records, distinguishes failures and respects both card visibility switches', () => {
    const w = app();
    w.observeCotEntries([call('a'), result('a'), call('b'), result('b'), call('c', 'bun run build'),
      result('c', '✗ 8s\ncompiling\nError: incomplete')], turn);
    const render = (showTools = true, showToolResults = true) => buildTurnReplyCard({
      version: 1, mode: 'unified', larkAppId: 'app_test', sessionId: 's', turnId: turn.turnId, chatId: 'oc_chat', rootId: 'om_root',
      phase: 'working', createdAtMs: 1, progress: [], tools: publicReplyCardTools(w.thinkingEntries, true),
    }, { showProcess: true, showTools, showToolResults, canStop: true });
    expect(render()).toContain('2 条工具记录');
    expect(render()).toContain('× 2');
    expect(render()).toContain('构建');
    expect(render()).toContain('Error: incomplete');
    expect(render()).not.toContain('✓');
    expect(render(true, false)).toContain('✗');
    expect(publicReplyCardTools(w.thinkingEntries, false).at(-1)).toMatchObject({ compactStatus: 'failed' });
    expect(render(true, false)).not.toMatch(/incomplete|8s/);
    expect(render(false)).not.toMatch(/× 2|构建|incomplete|工具记录/);
  });

  it('preserves an actionable failure after routine details stop and still bounds repeated errors', () => {
    const w = app();
    w.THINKING_ACCUMULATED_CAP = 800;
    w.observeCotEntries([{ kind: 'thinking', text: 'x'.repeat(600) }], turn);
    for (let i = 0; i < 20; i++) w.observeCotEntries([call(String(i)), result(String(i), '✗ 2s\nError: inaccessible')], turn);
    const progress = { kind: 'text', text: 'next steps'.repeat(10) };
    w.observeCotEntries([progress], turn);
    expect(publicReplyCardTools(w.thinkingEntries, true)[0].result).toContain('inaccessible');
    expect(w.thinkingEntries.at(-1)).toEqual(progress);
  });

  it('shows progress during an uninterrupted series of tools and drains the remainder once', () => {
    const w = app();
    for (let i = 0; i < 12; i++) w.observeCotEntries([call(String(i)), result(String(i))], turn);
    w.flushThinkingUpdate();
    expect(publicReplyCardTools(w.thinkingEntries, true).map(t => t.subject)).toEqual(['× 10']);
    w.flushThinkingUpdate(true);
    w.flushThinkingUpdate(true);
    expect(publicReplyCardTools(w.thinkingEntries, true).map(t => t.subject)).toEqual(['× 10', '× 2']);
  });

  it('keeps file edits, tests, and failures separate, without copying command lines or successful output', () => {
    const w = app('compact');
    w.observeCotEntries([call('test', 'bun run test -- private-query'),
      { kind: 'tool_call', id: 'edit', name: 'apply_patch', args: '{"path":"/private/path/view.ts"}' }], turn);
    expect(publicReplyCardTools(w.thinkingEntries, true).map(t => t.id)).toEqual(['test', 'edit']);
    w.observeCotEntries([result('edit'), result('test', '✗ 3s\nError: invalid format ' + 'x'.repeat(900)),
      call('read'), result('read', '✗ 20ms\nENOENT')], turn);
    w.flushThinkingUpdate(true);
    const tools = publicReplyCardTools(w.thinkingEntries, true);
    expect(tools.find(t => t.id === 'edit')).toMatchObject({ subject: 'view.ts', completed: true, result: '✓ 2s' });
    expect(tools.find(t => t.id === 'test')?.result).toContain('invalid format');
    expect(tools.find(t => t.id === 'read')?.result).toContain('ENOENT');
    expect(JSON.stringify(w.thinkingEntries)).not.toMatch(/private-|\/private\/|x{300}/);
    expect(JSON.stringify(publicReplyCardTools(w.thinkingEntries, false))).not.toContain('invalid format');
  });

  it('keeps narration between groups and never marks an unfinished build as successful', () => {
    const w = app();
    const progress = { kind: 'text', text: 'starting verification' };
    w.observeCotEntries([call('a'), result('a'), progress, call('b'), result('b'), call('c', 'npm run build')], turn);
    w.flushThinkingUpdate(true);
    expect(w.thinkingEntries[2]).toEqual(progress);
    expect(publicReplyCardTools(w.thinkingEntries, true)).toMatchObject([
      { subject: '× 1' }, { subject: '× 1' }, { id: 'c', completed: true, compactStatus: 'unknown' },
    ]);
  });

  it('reserves room for public text even after a long stream of tool details and summaries', () => {
    const w = app();
    w.THINKING_ACCUMULATED_CAP = 500;
    for (let i = 0; i < 50; i++) {
      w.observeCotEntries([{ kind: 'thinking', text: 'x'.repeat(80) }, call(String(i), 'bun run build'), result(String(i))], turn);
    }
    const progress = { kind: 'text', text: 'last checkpoint' };
    w.observeCotEntries([progress], turn);
    w.flushThinkingUpdate(true);
    expect(w.thinkingEntries).toContainEqual(progress);
    expect(w.thinkingTotalChars).toBeLessThanOrEqual(500);
    expect(publicReplyCardTools(w.thinkingEntries, true).every(t => t.completed)).toBe(true);
  });

  it('retains the file count when the runner truncates a long edit list', () => {
    const w = app();
    const item = { id: 'many', type: 'fileChange',
      changes: Array.from({ length: 20 }, (_, i) => ({ path: '/private/' + 'a'.repeat(60) + '/' + i + '.ts' })) };
    w.observeCotEntries(new CodexAppCotCollector().observe('item/started', { item }), turn);
    expect(publicReplyCardTools(w.thinkingEntries, true)[0].subject).toBe('20 个文件');
    expect(JSON.stringify(w.thinkingEntries)).not.toContain('/private/');
  });

  it('keeps append-only snapshots for search, multi-file edits and a capped unfinished build', () => {
    const w = app();
    w.THINKING_ACCUMULATED_CAP = 120;
    w.observeCotEntries([
      { kind: 'tool_call', id: 's', name: 'web_search', args: 'private-query' },
      { kind: 'tool_call', id: 'e', name: 'apply_patch', args: '{"path":"2 files: /a, /b"}' },
      result('e'), call('b', "/bin/zsh -lc 'bun run build'"),
    ], turn);
    w.flushThinkingUpdate();
    expect(publicReplyCardTools(w.thinkingEntries, true).map(t => t.subject)).toEqual(['× 1', '2 个文件', '构建']);
    w.observeCotEntries([{ kind: 'text', text: 'x'.repeat(120) }], turn);
    w.flushThinkingUpdate();
    w.flushThinkingUpdate(true);
    w.flushThinkingUpdate(true);
    const updates = w.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'thinking_update');
    expect(updates).toHaveLength(3);
    const [first, second, last] = updates.map((m: any) => m.entries);
    expect(second.slice(0, first.length)).toEqual(first);
    expect(last.slice(0, second.length)).toEqual(second);
    expect(last.slice(-2)).toEqual([{ ...result('b', ''), compactStatus: 'unknown' }, ellipsis]);
    expect(w.thinkingTotalChars).toBe(120);
  });

  it('flushes short groups before switching attempts, without repeating or carrying them over', () => {
    const w = app();
    w.observeCotEntries([call('first'), result('first')], turn);
    w.observeCotEntries([{ kind: 'text', text: 'retry' }], { ...turn, dispatchAttempt: 2 });
    w.flushThinkingUpdate(true);
    const updates = w.send.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.type === 'thinking_update');
    expect(updates.map((m: any) => m.dispatchAttempt)).toEqual([1, 2]);
    expect(publicReplyCardTools(updates[0].entries, true)).toHaveLength(1);
    expect(updates[1].entries).toEqual([{ kind: 'text', text: 'retry' }]);
  });

  it.each([false, true])('compacts CLI shell, exec_command and raw patch events (adopt=%s)', adoptMode => {
    const w = app();
    w.lastInitConfig = { cliId: 'codex', adoptMode };
    const observe = (item: unknown, exitCode?: number) =>
      w.observeCotEntries(codexCotEntriesFromResponseItem(item), turn, exitCode);
    for (let i = 0; i < 100; i++) {
      observe({ type: 'function_call', name: 'shell', call_id: String(i), arguments: '{"command":["rg","private"]}' });
      observe({ type: 'function_call_output', call_id: String(i), output: 'private'.repeat(150) }, 0);
    }
    observe({ type: 'local_shell_call', call_id: 'b', action: { command: ['bash', '-lc', 'bun run build --private'] } });
    observe({ type: 'function_call_output', call_id: 'b', output: '✗ private log' }, 0);
    observe({ type: 'function_call', call_id: 't', name: 'exec_command', arguments: '{"cmd":"npm test --private"}' });
    observe({ type: 'function_call_output', call_id: 't', output: '✓ misleading\nError: broken' }, 2);
    observe({ type: 'custom_tool_call', name: 'apply_patch', call_id: 'p', input: '*** Begin Patch\n*** Update File: repos/botmux/.worktrees/compact-progress/private/a.ts\n@@\n+secret' });
    observe({ type: 'custom_tool_call_output', call_id: 'p', output: '✓ untrusted' });
    w.observeCotEntries([{ kind: 'text', text: 'late progress' }], turn);
    w.flushThinkingUpdate(true);
    const tools = publicReplyCardTools(w.thinkingEntries, true);
    expect(tools.slice(0, 10).map(t => t.subject)).toEqual(Array(10).fill('× 10'));
    expect(tools.slice(10)).toMatchObject([
      { id: 'b', subject: expect.any(String), compactStatus: 'succeeded' },
      { id: 't', compactStatus: 'failed', result: expect.stringContaining('broken') },
      { id: 'p', subject: 'a.ts', compactStatus: 'unknown' },
    ]);
    expect(w.thinkingEntries.at(-1)).toEqual({ kind: 'text', text: 'late progress' });
    expect(JSON.stringify(w.thinkingEntries)).not.toMatch(/private|secret|untrusted/);
  });

  it('keeps CLI failures separate, using argv and trusted exit status rather than stdout', () => {
    const w = app();
    w.lastInitConfig = { cliId: 'codex', noProgressNotify: { cliEnabled: true } };
    w.observeCotEntries([{ kind: 'tool_call', id: 'a', name: 'shell', args: '{"command":["npm","test"]}' },
      result('a', 'private')], turn, 0);
    w.observeCotEntries([call('b'), result('b', 'ENOENT')], turn, 1);
    w.flushThinkingUpdate(true);
    expect(publicReplyCardTools(w.thinkingEntries, true)).toMatchObject([
      { id: 'a', compactStatus: 'succeeded' }, { id: 'b', compactStatus: 'failed', result: expect.stringContaining('ENOENT') },
    ]);
    expect(w.send.mock.calls.filter(([m]: any[]) => m.type === 'turn_progress')).toHaveLength(2);
  });

  it.each([[true, false], [false, false], [true, true], [false, true]])('preserves empty command failures in detailed cards (show=%s, capped=%s)', (show, capped) => {
    const w = app('detailed');
    w.lastInitConfig.cliId = 'codex';
    w.observeCotEntries([call('empty', 'false')], turn);
    if (capped) {
      w.flushThinkingUpdate();
      w.observeCotEntries([{ kind: 'text', text: 'x'.repeat(60_001) }], turn);
      expect(w.thinkingEntries.at(-1)).toEqual(ellipsis);
    }
    w.observeCotEntries([result('empty', '')], turn, 1);
    w.flushThinkingUpdate(true);
    if (capped) expect(w.thinkingEntries.slice(-2)).toEqual([{ ...result('empty', ''), failed: true }, ellipsis]);
    const card = buildTurnReplyCard({
      version: 1, mode: 'unified', larkAppId: 'app_test', sessionId: 's', turnId: turn.turnId, chatId: 'oc_chat', rootId: 'om_root',
      phase: 'working', createdAtMs: 1, progress: [], tools: publicReplyCardTools(w.thinkingEntries, show),
    }, { showProcess: true, showToolResults: show, canStop: true });
    expect(card).toContain('false');
    expect(card).toContain('✗');
    expect(card).not.toContain('✓');
  });

  it('compacts parallel TraeX calls without applying a sibling’s failure to a successful tool', () => {
    const w = app();
    w.lastInitConfig = { cliId: 'traex' };
    const calls = [
      ['check', 'Bash', { command: 'npm test --private' }],
      ['compile', 'exec', { command: ['bash', '-lc', 'bun run build'] }],
      ['file', 'Write', { file_path: '/private/main.ts', content: 'private' }],
      ['lookup', 'Read', { file_path: '/private/data' }],
    ].map(([id, name, args]) => ({ kind: 'tool_call', id, name, args: JSON.stringify(args) }));
    w.observeCotEntries(calls, turn);
    w.observeCotEntries([result('lookup'), result('compile', '✗ private'), result('check', 'Error: broken'),
      result('file', '✓ private')], turn, { compile: 0, check: 1, lookup: 0 });
    w.observeCotEntries([{ kind: 'text', text: 'next stage' }], turn);
    w.flushThinkingUpdate(true);
    expect(publicReplyCardTools(w.thinkingEntries, true)).toMatchObject([
      { id: 'check', compactStatus: 'failed', result: expect.stringContaining('broken') },
      { id: 'compile', compactStatus: 'succeeded' },
      { id: 'file', subject: 'main.ts', compactStatus: 'unknown' },
      { subject: '× 1' },
    ]);
    expect(w.thinkingEntries.at(-1).text).toBe('next stage');
    expect(JSON.stringify(w.thinkingEntries)).not.toContain('private');
  });

  it.each(['codex-app', 'codex', 'traex', 'claude-code'])('keeps %s raw on core-only and virtual transports', cliId => {
    for (const config of [{ apiOnly: true }, { chatId: 'http_wait_test' }]) {
      const w = app('compact');
      Object.assign(w.lastInitConfig, { cliId }, config);
      const entries = [call('a', 'bun run build --private'), result('a')];
      w.observeCotEntries(entries, turn, 0);
      w.flushThinkingUpdate(true);
      expect(w.thinkingEntries).toEqual(entries);
    }
  });

  it.each(['claude-code', 'seed', 'relay', 'genius'])('compacts %s Claude milestones and reads structured tool_result.is_error', cliId => {
    const w = app();
    w.lastInitConfig = { cliId, locale: 'zh' };
    const toolResult = (id: string, content: string, failed = false): TranscriptEvent => ({
      type: 'user', uuid: 'u-' + id,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(failed ? { is_error: true } : {}) } as any] },
    });
    const assistant = (content: unknown[]): TranscriptEvent => ({
      type: 'assistant', uuid: 'a-claude', message: { role: 'assistant', content: content as any },
    });
    w.observeCotEntries([
      ...extractCotEntries(assistant([
        { type: 'tool_use', id: 'build-ok', name: 'Bash', input: { command: 'bun run build -- private ' + 'x'.repeat(700) } },
        { type: 'tool_use', id: 'test-fail', name: 'Bash', input: { command: 'npm test -- private' } },
        { type: 'tool_use', id: 'edit-ok', name: 'Edit', input: { file_path: '/private/path/main.ts', old_string: 'private', new_string: 'private' + 'x'.repeat(800) } },
        { type: 'tool_use', id: 'read-ok', name: 'Read', input: { file_path: '/private/read.ts' } },
      ])),
      ...extractCotEntries(toolResult('build-ok', 'Error: misleading stdout text')),
      ...extractCotEntries(toolResult('test-fail', 'exit 1', true)),
      ...extractCotEntries(toolResult('edit-ok', 'ok')),
      ...extractCotEntries(toolResult('read-ok', 'private content')),
    ], turn);
    w.flushThinkingUpdate(true);
    const tools = publicReplyCardTools(w.thinkingEntries, true);
    expect(tools).toMatchObject([
      { id: 'build-ok', subject: '构建', compactStatus: 'succeeded', result: '✓' },
      { id: 'test-fail', subject: '测试', compactStatus: 'failed', result: expect.stringContaining('exit 1') },
      { id: 'edit-ok', subject: 'main.ts', compactStatus: 'succeeded', result: '✓' },
      { subject: '× 1' },
    ]);
    expect(JSON.stringify(w.thinkingEntries)).not.toMatch(/private|misleading stdout|read\.ts/);
  });

  it.each(['claude-code', 'seed', 'relay', 'genius'])('keeps Claude %s raw failed markers in detailed mode', cliId => {
    const w = app('detailed');
    w.lastInitConfig = { cliId, codexAppProgress: 'detailed', locale: 'zh' };
    const entries: CotEntry[] = [
      ...extractCotEntries({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'bun test' } } as any,
      ] } }),
      ...extractCotEntries({ type: 'user', uuid: 'u1', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'bash-1', content: 'exit 1', is_error: true } as any,
      ] } }),
    ];
    w.observeCotEntries(entries, turn);
    w.flushThinkingUpdate(true);
    expect(w.thinkingEntries).toEqual(entries);
    expect(publicReplyCardTools(w.thinkingEntries, true)).toMatchObject([{ id: 'bash-1', failed: true }]);
  });

  it.each(['codex', 'codex-app'])('does not use raw %s apply_patch text as the compact subject without a file header', cliId => {
    const w = app();
    w.lastInitConfig = { cliId, locale: 'zh' };
    const patch = '*** Begin Patch\n*** End Patch\nprivate draft text';
    const entries = codexCotEntriesFromResponseItem({
      type: 'custom_tool_call', name: 'apply_patch', call_id: 'patch-1', input: patch,
    });
    w.observeCotEntries(entries, turn);
    w.flushThinkingUpdate(true);
    expect(publicReplyCardTools(w.thinkingEntries, true)).toMatchObject([
      { id: 'patch-1', name: 'apply_patch', subject: '' },
    ]);
    expect(JSON.stringify(w.thinkingEntries)).not.toContain('private draft text');
  });

  it.each(['claude-code', 'seed', 'relay', 'genius'])('compacts %s NotebookEdit paths and structured failures', cliId => {
    const w = app();
    w.lastInitConfig = { cliId, locale: 'zh' };
    const entries = [
      ...extractCotEntries({ type: 'assistant', uuid: 'a-nb', message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'nb-ok', name: 'NotebookEdit', input: { notebook_path: '/work/analysis.ipynb', new_source: 'print(1)' } },
        { type: 'tool_use', id: 'nb-bad', name: 'NotebookEdit', input: { notebook_path: '/work/broken.ipynb', new_source: 'bad cell' } },
      ] } }),
      ...extractCotEntries({ type: 'user', uuid: 'u-nb', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'nb-ok', content: 'updated' },
        { type: 'tool_result', tool_use_id: 'nb-bad', content: 'cell failed', is_error: true },
      ] } }),
    ];
    w.observeCotEntries(entries, turn);
    w.flushThinkingUpdate(true);
    expect(publicReplyCardTools(w.thinkingEntries, true)).toMatchObject([
      { id: 'nb-ok', subject: 'analysis.ipynb', compactStatus: 'succeeded', result: '✓' },
      { id: 'nb-bad', subject: 'broken.ipynb', compactStatus: 'failed', result: expect.stringContaining('cell failed') },
    ]);
    expect(JSON.stringify(w.thinkingEntries)).not.toContain('/work/');
  });

  it('keeps compact filenames and short diagnostics well-formed at the cut', () => {
    const w = app();
    w.observeCotEntries([{ kind: 'tool_call', id: 'a', name: 'apply_patch', args: JSON.stringify({ path: 'x'.repeat(99) + '📦' }) },
      result('a', '✗\n' + 'x'.repeat(177) + '📦')], turn);
    expect(JSON.stringify(w.thinkingEntries)).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);
  });

  it.each([['codex-app', 'detailed'], ['codex', 'detailed'], ['traex', 'detailed'], ['claude-code', 'detailed'], ['grok', undefined]])('preserves raw entries in %s / %s', (cliId, mode) => {
    const w = app(mode);
    w.lastInitConfig.cliId = cliId;
    const entries = [call('debug'), result('debug')];
    w.observeCotEntries(entries, turn);
    expect(w.thinkingEntries).toEqual(entries);
  });
});

describe('worker CoT accumulated cap', () => {
  it('cuts one entry longer than the cap to what fits and ends with the ellipsis at once', () => {
    const w = worker();
    w.observeCotEntries([{ kind: 'thinking', text: 'x'.repeat(CAP + 1) }], { turnId: 'om_long' });
    expect(w.thinkingTotalChars).toBe(CAP);
    expect(w.thinkingEntries).toEqual([{ kind: 'thinking', text: 'x'.repeat(CAP) }, ellipsis]);
    expect(w.thinkingCapNoted).toBe(true);
    expect(w.scheduleThinkingEmit).toHaveBeenCalledTimes(1);
  });

  it('stops a batch at the cap instead of appending all of it', () => {
    const w = worker();
    const batch: CotEntry[] = [
      { kind: 'text', text: 'a'.repeat(60) },
      { kind: 'text', text: 'b'.repeat(60) },
      { kind: 'text', text: 'c'.repeat(60) },
    ];
    w.observeCotEntries(batch, { turnId: 'om_batch' });
    expect(w.thinkingTotalChars).toBe(CAP);
    expect(w.thinkingEntries).toEqual([batch[0], { kind: 'text', text: 'b'.repeat(40) }, ellipsis]);
  });

  it('leaves out a tool entry that does not fit rather than cutting its args', () => {
    const w = worker();
    const text: CotEntry = { kind: 'text', text: 't'.repeat(90) };
    const tool: CotEntry = { kind: 'tool_call', id: 'c1', name: 'Bash', args: JSON.stringify({ command: 'y'.repeat(40) }) };
    w.observeCotEntries([text, tool], { turnId: 'om_tool' });
    expect(w.thinkingEntries).toEqual([text, ellipsis]);
    expect(w.thinkingTotalChars).toBe(90);
  });

  it('adds the ellipsis once and nothing more after the cap', () => {
    const w = worker();
    w.observeCotEntries([{ kind: 'thinking', text: 'x'.repeat(CAP + 5) }], { turnId: 'om_after' });
    w.observeCotEntries([{ kind: 'text', text: 'more' }], { turnId: 'om_after' });
    expect(w.thinkingEntries.filter((e: CotEntry) => e.kind === 'thinking' && e.text === '…')).toHaveLength(1);
    expect(w.thinkingEntries.at(-1)).toEqual(ellipsis);
    expect(w.thinkingTotalChars).toBe(CAP);
  });

  it('does not split a surrogate pair at the cut', () => {
    const w = worker();
    w.observeCotEntries([{ kind: 'text', text: 'a'.repeat(CAP - 1) + '😀tail' }], { turnId: 'om_emoji' });
    expect(w.thinkingEntries[0]).toEqual({ kind: 'text', text: 'a'.repeat(CAP - 1) });
    expect(w.thinkingEntries[1]).toEqual(ellipsis);
  });

  it('keeps entries that fit exactly, and a turn under the cap is unchanged', () => {
    const w = worker();
    const exact: CotEntry[] = [{ kind: 'text', text: 'a'.repeat(50) }, { kind: 'text', text: 'b'.repeat(50) }];
    w.observeCotEntries(exact, { turnId: 'om_exact' });
    expect(w.thinkingEntries).toEqual(exact);
    expect(w.thinkingTotalChars).toBe(CAP);
    expect(w.thinkingCapNoted).toBe(false);
  });

  it('never reopens the timeline after a dropped tool entry left residual budget', () => {
    const w = worker();
    const text: CotEntry = { kind: 'text', text: 't'.repeat(90) };
    const tool: CotEntry = { kind: 'tool_call', id: 'c1', name: 'Bash', args: JSON.stringify({ command: 'y'.repeat(40) }) };
    w.observeCotEntries([text, tool], { turnId: 'om_tool_residual' });
    // A later batch in the same turn: small entries would fit in the residual
    // 10 chars, a large one would overshoot again. Neither may land after the
    // ellipsis, and no second ellipsis node may appear.
    w.observeCotEntries([
      { kind: 'text', text: 'a'.repeat(5) },
      { kind: 'text', text: 'z'.repeat(30) },
    ], { turnId: 'om_tool_residual' });
    expect(w.thinkingEntries).toEqual([text, ellipsis]);
    expect(w.thinkingEntries.filter((e: CotEntry) => e.kind === 'thinking' && e.text === '…')).toHaveLength(1);
    expect(w.thinkingEntries.at(-1)).toEqual(ellipsis);
    expect(w.thinkingTotalChars).toBe(90);
  });

  it('keeps the ellipsis terminal when a surrogate back-off left one char of budget', () => {
    const w = worker();
    w.observeCotEntries([{ kind: 'text', text: 'a'.repeat(CAP - 1) + '😀tail' }], { turnId: 'om_emoji_residual' });
    w.observeCotEntries([{ kind: 'text', text: 'q' }], { turnId: 'om_emoji_residual' });
    expect(w.thinkingEntries).toEqual([{ kind: 'text', text: 'a'.repeat(CAP - 1) }, ellipsis]);
    expect(w.thinkingEntries.at(-1)).toEqual(ellipsis);
    expect(w.thinkingTotalChars).toBe(CAP - 1);
  });

  it('pairs an already displayed tool when its oversized result crosses the cap', () => {
    const w = worker(true);
    const text: CotEntry = { kind: 'text', text: 't'.repeat(80) };
    const call = { kind: 'tool_call', id: 'c1', name: 'Bash', args: '1234567890' } satisfies CotEntry;
    const completion: CotEntry = { kind: 'tool_result', id: call.id, result: '' };
    w.observeCotEntries([text, call], { turnId: 'om_result_crosses_cap' });
    w.flushThinkingUpdate();
    expect(w.send.mock.lastCall![0].entries).toEqual([text, call]);

    w.observeCotEntries([{ kind: 'tool_result', id: call.id, result: 'r'.repeat(20) }], { turnId: 'om_result_crosses_cap' });
    expect(w.thinkingEntries).toEqual([text, call, completion, ellipsis]);
    expect(w.thinkingTotalChars).toBe(94);
    expect(w.thinkingCapNoted).toBe(true);

    w.flushThinkingUpdate();
    const update = w.send.mock.lastCall![0];
    expect(update.entries).toEqual([text, call, completion, ellipsis]);
    expect(publicReplyCardTools(update.entries, true)).toHaveLength(1);
    expect(publicReplyCardTools(update.entries, true)[0]).toMatchObject({ id: call.id, completed: true, result: '' });
  });

  it('keeps a capped ellipsis off the wire until a late result pairs its open tool', () => {
    const w = worker(true);
    const call = { kind: 'tool_call', id: 'c1', name: 'Bash', args: '1234567890' } satisfies CotEntry;
    const head: CotEntry = { kind: 'text', text: 'x'.repeat(CAP - call.name.length - call.args.length) };
    const completion: CotEntry = { kind: 'tool_result', id: call.id, result: '' };
    w.observeCotEntries([call], { turnId: 'om_result_after_cap' });
    w.flushThinkingUpdate();
    w.observeCotEntries([{ kind: 'text', text: 'x'.repeat(CAP + 20) }], { turnId: 'om_result_after_cap' });
    expect(w.thinkingEntries).toEqual([call, head, ellipsis]);

    // The tool is still running: neither a synthetic completion nor the
    // terminal ellipsis may cross the daemon's append-only boundary yet.
    w.flushThinkingUpdate();
    let update = w.send.mock.lastCall![0];
    expect(update.entries).toEqual([call, head]);
    expect(publicReplyCardTools(update.entries, true)[0].completed).toBeUndefined();

    w.observeCotEntries([{ kind: 'tool_result', id: call.id, result: 'late output' }], { turnId: 'om_result_after_cap' });
    w.flushThinkingUpdate();
    update = w.send.mock.lastCall![0];
    expect(update.entries).toEqual([call, head, completion, ellipsis]);
    expect(publicReplyCardTools(update.entries, true)[0]).toMatchObject({ id: call.id, completed: true, result: '' });
  });

  it('settles an unresolved capped tool only at the final flush', () => {
    const w = worker(true);
    const call = { kind: 'tool_call', id: 'c1', name: 'Bash', args: '1234567890' } satisfies CotEntry;
    const head: CotEntry = { kind: 'text', text: 'x'.repeat(CAP - call.name.length - call.args.length) };
    const completion: CotEntry = { kind: 'tool_result', id: call.id, result: '' };
    w.observeCotEntries([call, { kind: 'text', text: 'x'.repeat(CAP + 20) }], { turnId: 'om_no_result_terminal' });
    w.flushThinkingUpdate();
    expect(w.send.mock.lastCall![0].entries).toEqual([call, head]);

    w.flushThinkingUpdate(true);
    const update = w.send.mock.lastCall![0];
    expect(update.entries).toEqual([call, head, completion, ellipsis]);
    expect(publicReplyCardTools(update.entries, true)[0]).toMatchObject({ id: call.id, completed: true, result: '' });
  });

  it('omits invisible args from budget when subject is present on non-codemode tool_call', () => {
    const w = worker(true);
    const turn = { turnId: 'om_omit_args' };
    const call: CotEntry = {
      kind: 'tool_call',
      id: 'c1',
      name: 'run_command',
      subject: 'git status',
      args: JSON.stringify({ CommandLine: 'x'.repeat(500) }),
    };
    w.observeCotEntries([call], turn);
    expect(w.thinkingTotalChars).toBe('run_command'.length + 'git status'.length);
    expect(w.thinkingCapNoted).toBe(false);

    // Codemode tool calls still charge args because their script body is rendered.
    const codemodeCall: CotEntry = {
      kind: 'tool_call',
      id: 'c2',
      name: 'codemode_exec',
      subject: 'run',
      args: JSON.stringify({ code: 'a'.repeat(50) }),
    };
    w.observeCotEntries([codemodeCall], turn);
    expect(w.thinkingTotalChars).toBe('run_command'.length + 'git status'.length + 'codemode_exec'.length + codemodeCall.args.length + 'run'.length);
  });

  it('rolls over to new CoT segments up to cotMaxSegments and caps on the final segment', () => {
    const w = worker(true);
    w.thinkingSegment = 0;
    w.thinkingPendingRollover = false;
    w.thinkingRolloverQueue = [];
    w.lastInitConfig = { cliId: 'antigravity', cotMaxSegments: 3 };
    const turn = { turnId: 'om_rollover' };

    w.observeCotEntries([{ kind: 'text', text: 'a'.repeat(80) }], turn);
    expect(w.thinkingSegment).toBe(0);

    // Crossing CAP on segment 0 flushes segment 0 with rollover notice and starts segment 1.
    w.observeCotEntries([{ kind: 'text', text: 'b'.repeat(70) }], turn);
    expect(w.thinkingSegment).toBe(1);
    const seg0Send = w.send.mock.calls.find(([m]: any[]) => m.type === 'thinking_update' && m.cotSegment === undefined)?.[0];
    expect(seg0Send.entries).toEqual([
      { kind: 'text', text: 'a'.repeat(80) },
      { kind: 'text', text: '⤵ 过程较长，继续在下一条思考中展示…' },
    ]);
    w.flushThinkingUpdate();
    const seg1Send = w.send.mock.calls.filter(([m]: any[]) => m.type === 'thinking_update' && m.cotSegment === 1).at(-1)?.[0];
    expect(seg1Send.entries).toEqual([{ kind: 'text', text: 'b'.repeat(70) }]);

    // Crossing CAP on segment 1 rolls over to segment 2 (final segment).
    w.observeCotEntries([{ kind: 'text', text: 'c'.repeat(80) }], turn);
    expect(w.thinkingSegment).toBe(2);
    w.flushThinkingUpdate();
    const seg2Send = w.send.mock.calls.filter(([m]: any[]) => m.type === 'thinking_update' && m.cotSegment === 2).at(-1)?.[0];
    expect(seg2Send.entries).toEqual([{ kind: 'text', text: 'c'.repeat(80) }]);

    // Crossing CAP on the final segment (segment 2) stops cleanly with 「…」 instead of opening segment 3.
    w.observeCotEntries([{ kind: 'text', text: 'd'.repeat(80) }], turn);
    expect(w.thinkingSegment).toBe(2);
    expect(w.thinkingCapNoted).toBe(true);
    expect(w.thinkingEntries.at(-1)).toEqual({ kind: 'thinking', text: '…' });
  });

  it('waits for open tool calls to settle before rolling over to the next segment', () => {
    const w = worker(true);
    w.thinkingSegment = 0;
    w.thinkingPendingRollover = false;
    w.thinkingRolloverQueue = [];
    w.lastInitConfig = { cliId: 'antigravity', cotMaxSegments: 3 };
    const turn = { turnId: 'om_rollover_open_tool' };

    const call: CotEntry = { kind: 'tool_call', id: 'c1', name: 'run_command', subject: 'ls', args: '{}' };
    w.observeCotEntries([call, { kind: 'text', text: 'a'.repeat(70) }], turn);
    expect(w.thinkingSegment).toBe(0);

    // Overflow arrives while c1 is still open: hold rollover and buffer next-segment entry.
    w.observeCotEntries([{ kind: 'text', text: 'b'.repeat(50) }], turn);
    expect(w.thinkingSegment).toBe(0);
    expect(w.thinkingPendingRollover).toBe(true);

    // Once c1 returns, segment 0 pairs c1 before the rollover notice, flushes, and opens segment 1 with buffered text.
    w.observeCotEntries([{ kind: 'tool_result', id: 'c1', result: 'ok' }], turn);
    expect(w.thinkingSegment).toBe(1);
    expect(w.thinkingPendingRollover).toBe(false);
    const seg0Send = w.send.mock.calls.filter(([m]: any[]) => m.type === 'thinking_update' && m.cotSegment === undefined).at(-1)?.[0];
    expect(seg0Send.entries.slice(-2)).toEqual([
      { kind: 'tool_result', id: 'c1', result: '' },
      { kind: 'text', text: '⤵ 过程较长，继续在下一条思考中展示…' },
    ]);
    w.flushThinkingUpdate();
    const seg1Send = w.send.mock.calls.filter(([m]: any[]) => m.type === 'thinking_update' && m.cotSegment === 1).at(-1)?.[0];
    expect(seg1Send.entries).toEqual([{ kind: 'text', text: 'b'.repeat(50) }]);
  });

  it('does not charge hidden thinking entries against the cap when cotShowThinking is false', () => {
    const w = worker(true);
    w.lastInitConfig = { cliId: 'antigravity', cotShowThinking: false };
    const turn = { turnId: 'om_hidden_thinking' };
    // Hidden thinking exceeds the cap many times over, but must not consume display budget
    // while still reporting model_output activity.
    w.observeCotEntries([{ kind: 'thinking', text: 't'.repeat(CAP * 5) }], turn);
    expect(w.thinkingTotalChars).toBe(0);
    expect(w.thinkingCapNoted).toBe(false);
    expect(w.thinkingEntries).toEqual([]);
    expect(w.send).toHaveBeenCalledWith({ type: 'turn_progress', ...turn, stage: 'model_output' });

    const call: CotEntry = { kind: 'tool_call', id: 'c1', name: 'Bash', args: '12345' };
    const note: CotEntry = { kind: 'text', text: 'visible progress' };
    w.observeCotEntries([call, note], turn);
    expect(w.thinkingEntries).toEqual([call, note]);
    expect(w.thinkingCapNoted).toBe(false);

    // Once visible entries hit the cap, the terminal ellipsis is emitted as visible text
    // and late tool_result completion still pairs cleanly before the ellipsis.
    w.observeCotEntries([{ kind: 'text', text: 'v'.repeat(CAP + 20) }], turn);
    expect(w.thinkingCapNoted).toBe(true);
    expect(w.thinkingEntries.at(-1)).toEqual({ kind: 'text', text: '…' });

    w.observeCotEntries([{ kind: 'tool_result', id: 'c1', result: 'done' }], turn);
    w.flushThinkingUpdate();
    const update = w.send.mock.lastCall![0];
    expect(update.entries.slice(-2)).toEqual([
      { kind: 'tool_result', id: 'c1', result: '' },
      { kind: 'text', text: '…' },
    ]);
  });

  it('coexists cleanly when both cotShowThinking=false and cotMaxSegments>1 are configured', () => {
    const w = worker(true);
    w.thinkingSegment = 0;
    w.thinkingPendingRollover = false;
    w.thinkingRolloverQueue = [];
    w.lastInitConfig = { cliId: 'antigravity', cotShowThinking: false, cotMaxSegments: 2 };
    const turn = { turnId: 'om_hidden_thinking_rollover' };

    // Hidden thinking must neither consume budget nor trigger premature rollover.
    w.observeCotEntries([{ kind: 'thinking', text: 't'.repeat(CAP * 4) }], turn);
    expect(w.thinkingSegment).toBe(0);
    expect(w.thinkingTotalChars).toBe(0);

    // Visible entries crossing CAP on segment 0 roll over to segment 1 with visible rollover notice.
    w.observeCotEntries([{ kind: 'text', text: 'a'.repeat(80) }], turn);
    w.observeCotEntries([{ kind: 'text', text: 'b'.repeat(70) }], turn);
    expect(w.thinkingSegment).toBe(1);
    const seg0Send = w.send.mock.calls.find(([m]: any[]) => m.type === 'thinking_update' && m.cotSegment === undefined)?.[0];
    expect(seg0Send.entries.at(-1)).toEqual({ kind: 'text', text: '⤵ 过程较长，继续在下一条思考中展示…' });

    // On final segment 1, crossing CAP emits visible text ellipsis (not hidden thinking ellipsis).
    w.observeCotEntries([{ kind: 'text', text: 'c'.repeat(80) }], turn);
    expect(w.thinkingSegment).toBe(1);
    expect(w.thinkingCapNoted).toBe(true);
    expect(w.thinkingEntries.at(-1)).toEqual({ kind: 'text', text: '…' });
  });
});
