import { describe, expect, it } from 'vitest';
import {
  boundLiveActivitySnapshot,
  boundThoughtHeading,
  boundToolActivityDetail,
  classifyLiveToolActivity,
  classifyToolActivity,
  foldToolProgressUpdates,
  isToolActivity,
  thoughtActivityHeading,
  TOOL_PROGRESS_UPDATES_MAX,
  toolActivityDetail,
  toolDisplayDetail,
  toolResultHint,
  type ToolActivity,
} from '../src/services/task-progress-activity.js';
import { cotToolResultFailed } from '../src/services/codex-app-progress.js';

function shell(command: string, extra: Record<string, unknown> = {}) {
  return { kind: 'tool_call' as const, id: 'call', name: 'Bash', args: '{}', subject: command, ...extra };
}

function classified(command: string): [ToolActivity | undefined, string | undefined] {
  const call = shell(command);
  const activity = classifyToolActivity(call);
  return [activity, activity ? toolActivityDetail(call, activity) : undefined];
}

describe('classifyToolActivity', () => {
  it.each([
    ['PATH=/tmp/bin:$PATH bun run build 2>&1 | tail -20', 'build', undefined],
    ['PATH=/tmp/bin:$PATH bun run typecheck 2>&1 | tail -20', 'typecheck', undefined],
    ['bunx vitest run --pool forks test/recall-rewind.test.ts 2>&1 | tail -40', 'test', 'recall-rewind.test.ts'],
    ['./node_modules/.bin/vitest run --project unit test/a.test.ts test/b.test.ts', 'test', 'a.test.ts +1'],
    ['bun test test/foo.test.ts', 'test', 'foo.test.ts'],
    ['node --test test/a.test.ts', 'test', 'a.test.ts'],
    ['npx tsc --noEmit', 'typecheck', undefined],
    ['cd /tmp && bun run lint', 'lint', undefined],
    ["sed -n '125,150p' src/core/command-handler.ts; sed -n '1,5p' src/daemon.ts", 'read', 'command-handler.ts'],
    ['rg -n "recall" src test | head -40', 'read', undefined],
    ['rg -n "classifyToolActivity" src/services/task-progress-activity.ts', 'read', 'task-progress-activity.ts'],
    ["cat > /tmp/pr7116-bun-files.txt <<'EOF'\nbody\nEOF", 'edit', 'pr7116-bun-files.txt'],
    ['git -C /Users/dev/repo status --short; git log --oneline -3', 'changes', undefined],
    ['git push origin feat/x', 'command', 'git'],
    ['gh pr view 7116 --repo owner/repo', 'pr', '#7116'],
    ['gh pr checks 7116', 'ci', '#7116'],
    ['sleep 30; echo waited', 'wait', '30s'],
    ["python3 - <<'PY'\nprint(1)\nPY", 'command', 'python3'],
    ['set -e\nrg -n "foo" src', 'read', undefined],
  ])('%s', (command, activity, detail) => {
    expect(classified(command)).toEqual([activity, detail]);
  });

  it('classifies long commands from the pre-truncation subject even when args JSON is cut', () => {
    const call = shell('bunx vitest run --pool forks test/really-long-name.test.ts', { args: '{"command":"bunx vitest run --trun' });
    expect(classifyToolActivity(call)).toBe('test');
    expect(toolActivityDetail(call, 'test')).toBe('really-long-name.test.ts');
  });

  it.each([
    ['/bin/bash -c "bun test"', 'test'],
    ['sh -c "gh pr checks 123"', 'ci'],
    ['/bin/zsh -c "git status"', 'changes'],
    ['bash -lc "bun run build"', 'build'],
  ])('classifies shell wrapper commands like the baseline extractor: %s', (command, activity) => {
    expect(classifyToolActivity(shell(command))).toBe(activity);
  });

  it('normalizes wrapper commands from JSON args and pre-extracted subjects alike', () => {
    const argsOnly = { kind: 'tool_call' as const, id: 'c', name: 'Bash', args: JSON.stringify({ command: '/bin/bash -c "bun test"' }) };
    expect(classifyToolActivity(argsOnly)).toBe('test');
    expect(toolActivityDetail(argsOnly, 'test')).toBeUndefined();
    const subjectOnly = shell('sh -c "gh pr checks 123"', { args: '{}' });
    expect(classifyToolActivity(subjectOnly)).toBe('ci');
    expect(toolActivityDetail(subjectOnly, 'ci')).toBe('#123');
    expect(toolDisplayDetail(subjectOnly, 'ci')).toBe('#123');
  });

  it('extracts bounded file/query/description descriptors for non-shell tools', () => {
    const edit = { kind: 'tool_call' as const, id: 'e', name: 'Edit', args: '{"file_path":"/repo/src/core/session-rewind.ts"',
      subject: '/repo/src/core/session-rewind.ts' };
    expect(classifyToolActivity(edit)).toBe('edit');
    expect(toolActivityDetail(edit, 'edit')).toBe('session-rewind.ts');

    const read = { kind: 'tool_call' as const, id: 'r', name: 'Read', args: '{}', subject: '/repo/src/core/worker-pool.ts' };
    expect(classifyToolActivity(read)).toBe('read');
    expect(toolActivityDetail(read, 'read')).toBe('worker-pool.ts');

    const patch = { kind: 'tool_call' as const, id: 'p', name: 'apply_patch', args: '*** Begin Patch\n*** Update File: src/a/b.ts\n@@',
      subject: '' };
    expect(classifyToolActivity(patch)).toBe('edit');
    expect(toolActivityDetail(patch, 'edit')).toBe('b.ts');

    const grepWithPath = { kind: 'tool_call' as const, id: 'g', name: 'Grep',
      args: JSON.stringify({ pattern: 'foo', path: 'src/im/lark' }), subject: 'foo' };
    expect(classifyToolActivity(grepWithPath)).toBe('read');
    expect(toolActivityDetail(grepWithPath, 'read')).toBe('lark');

    const grepOnly = { kind: 'tool_call' as const, id: 'g2', name: 'Grep', args: JSON.stringify({ pattern: 'foo' }), subject: 'foo' };
    expect(classifyToolActivity(grepOnly)).toBe('read');
    expect(toolActivityDetail(grepOnly, 'read')).toBeUndefined();

    const agent = { kind: 'tool_call' as const, id: 'a', name: 'Agent',
      args: JSON.stringify({ description: 'Review progress display', prompt: 'x' }), subject: 'Review progress display' };
    expect(classifyToolActivity(agent)).toBe('subtask');
    expect(toolActivityDetail(agent, 'subtask')).toBeUndefined();

    const search = { kind: 'tool_call' as const, id: 's', name: 'WebSearch',
      args: JSON.stringify({ query: 'vitest pool options' }), subject: 'vitest pool options' };
    expect(classifyToolActivity(search)).toBe('search');
    expect(toolActivityDetail(search, 'search')).toBeUndefined();

    const plan = { kind: 'tool_call' as const, id: 't', name: 'TodoWrite',
      args: JSON.stringify({ todos: [{ content: 'a', status: 'pending' }] }), subject: '' };
    expect(classifyToolActivity(plan)).toBe('plan');
    expect(toolActivityDetail(plan, 'plan')).toBeUndefined();

    const unknown = { kind: 'tool_call' as const, id: 'u', name: 'private-tool', args: '{}', subject: '' };
    // Structured signal keeps the upstream guardrail; live display gets the generic bucket.
    expect(classifyToolActivity(unknown)).toBeUndefined();
    expect(classifyLiveToolActivity(unknown)).toBe('tool');
    expect(toolActivityDetail(unknown, 'tool')).toBeUndefined();
  });

  it('bounds descriptors and rejects non-activities', () => {
    const long = boundToolActivityDetail(`  a\n${'x'.repeat(200)}  `)!;
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith('…')).toBe(true);
    expect(long).not.toContain('\n');
    expect(boundToolActivityDetail(42)).toBeUndefined();
    expect(isToolActivity('read')).toBe(true);
    expect(isToolActivity('private-tool')).toBe(false);
  });
});

describe('toolDisplayDetail', () => {
  function detailOf(name: string, args: unknown, subject = '', activity?: ToolActivity) {
    const call = { kind: 'tool_call' as const, id: 'id', name, args: typeof args === 'string' ? args : JSON.stringify(args), subject };
    const resolved = activity ?? classifyToolActivity(call) ?? classifyLiveToolActivity(call);
    return resolved ? toolDisplayDetail(call, resolved) : undefined;
  }

  it.each([
    ['Bash', 'git status --short; git branch --show-current; git log --oneline -3', 'git status +2'],
    ['Bash', 'git rev-parse --short master origin/master HEAD 2>&1; git log --oneline -1 master', 'git rev-parse +1'],
    ['Bash', 'git -C /repo status --short', 'git status'],
    ['Bash', 'git diff --stat', 'git diff'],
    ['Bash', 'git diff src/core/worker-pool.ts', 'worker-pool.ts'],
    ['Bash', "sed -n '125,150p' src/core/command-handler.ts; sed -n '1,5p' src/daemon.ts", 'command-handler.ts:125-150 +1'],
    ['Bash', 'rg -n "pendingFollowUpTurnIds|pendingFollowUps" src/daemon.ts src/core/worker-pool.ts | head -40', '"pendingFollowUpTurnIds" · worker-pool.ts'],
    ['Bash', './node_modules/.bin/vitest run --project unit test/a.test.ts test/b.test.ts 2>&1 | tail -40', 'a.test.ts +1'],
    ['Bash', 'PATH=/tmp/bin:$PATH bun run typecheck 2>&1 | tail -20', 'bun run typecheck'],
    ['Bash', 'bunx tsc --noEmit', 'tsc --noEmit'],
    ['Bash', 'gh pr checks 7116 --repo owner/repo', '#7116'],
    ['Bash', 'sleep 30; echo waited', '30s'],
    ['Bash', "cat > /tmp/pr7116-bun-files.txt <<'EOF'\nbody\nEOF", 'pr7116-bun-files.txt'],
    ['Bash', "python3 - <<'PY'\nprint(1)\nPY", 'python3'],
    ['Bash', "botmux send --response-kind final --mention-back <<'EOF'\nhello\nEOF", 'botmux send --response-kind final --mention-back'],
    ['Bash', 'ls -la node_modules 2>/dev/null | head -3', 'ls -la node_modules'],
    ['Bash', 'gh api repos/owner/repo/pulls/7116', 'gh api repos/owner/repo/pulls/7116'],
  ])('shell %s', (name, command, expected) => {
    expect(detailOf(name, { command }, command)).toBe(expected);
  });

  it('uses pre-truncation subjects for long commands', () => {
    const call = shell('bunx vitest run --pool forks test/really-long-name.test.ts', { args: '{"command":"bunx vitest run --trun' });
    expect(toolDisplayDetail(call, 'test')).toBe('really-long-name.test.ts');
  });

  it('describes structured tools with bounded, human-readable subjects', () => {
    expect(detailOf('Read', { file_path: '/repo/src/core/worker-pool.ts' }, '/repo/src/core/worker-pool.ts')).toBe('worker-pool.ts');
    expect(detailOf('Edit', { file_path: '/repo/src/core/session-rewind.ts' }, '/repo/src/core/session-rewind.ts')).toBe('session-rewind.ts');
    expect(detailOf('apply_patch', '*** Begin Patch\n*** Update File: src/a/b.ts\n@@', '')).toBe('b.ts');
    expect(detailOf('Grep', { pattern: 'pendingTurnId', path: 'src/daemon.ts' }, 'pendingTurnId')).toBe('"pendingTurnId" · daemon.ts');
    expect(detailOf('Glob', { pattern: '**/*progress*.ts' }, '**/*progress*.ts')).toBe('"**/*progress*.ts"');
    expect(detailOf('WebSearch', { query: 'vitest pool options' }, 'vitest pool options')).toBe('"vitest pool options"');
    expect(detailOf('WebFetch', { url: 'https://github.com/openai/codex/blob/main/x.rs' }, 'https://github.com/openai/codex/blob/main/x.rs'))
      .toBe('github.com/openai/codex/blob/main/x.rs');
    expect(detailOf('Agent', { description: 'Review the progress card changes', prompt: 'x' }, 'Review the progress card changes'))
      .toBe('Review the progress card changes');
    expect(detailOf('ListAgents', {}, '')).toBe('ListAgents');
    expect(detailOf('mcp__github__create_issue', { title: 'x' }, 'fix progress')).toBe('github/create_issue · fix progress');
    expect(detailOf('SendMessage', {}, '汇报进度')).toBe('SendMessage · 汇报进度');
  });

  it('keeps upstream MCP PR/CI classification and the unknown-tool guardrail', () => {
    const call = (name: string, args = '{}', subject = '') => ({ kind: 'tool_call' as const, id: 'id', name, args, subject });
    expect(classifyToolActivity(call('mcp__github__list_prs'))).toBe('pr');
    expect(classifyToolActivity(call('mcp__github__pr_checks'))).toBe('ci');
    expect(classifyToolActivity(call('mcp__github__create_issue'))).toBeUndefined();
    expect(classifyLiveToolActivity(call('mcp__github__create_issue'))).toBe('tool');
    expect(toolActivityDetail(call('mcp__github__create_issue'), 'tool')).toBeUndefined();
    expect(toolDisplayDetail(call('mcp__github__create_issue'), 'tool')).toBe('github/create_issue');
    expect(classifyToolActivity(call('TodoWrite'))).toBe('plan');
    expect(classifyToolActivity(call('TaskList'))).toBeUndefined();
    expect(classifyLiveToolActivity(call('TaskList'))).toBe('tool');
    expect(classifyToolActivity(call('Agent'))).toBe('subtask');
    expect(classifyToolActivity(call('WebFetch'))).toBe('search');
    // Noise-only or unparseable shell calls are not classified as work.
    expect(classifyToolActivity(call('Bash', JSON.stringify({ command: 'echo bun test' })))).toBeUndefined();
    expect(classifyToolActivity(call('Bash', '{broken'))).toBeUndefined();
    expect(classifyLiveToolActivity(call('Bash', '{broken'))).toBeUndefined();
    expect(classifyToolActivity(call('Bash', JSON.stringify({ command: 'python3 - <<\'PY\'\nprint(1)\nPY' })))).toBe('command');
  });

  it('bounds every descriptor to the row budget', () => {
    const long = detailOf('Bash', { command: `gh api repos/owner/${'x'.repeat(200)}` }, `gh api repos/owner/${'x'.repeat(200)}`)!;
    expect(Array.from(long).length).toBeLessThanOrEqual(60);
    expect(long.endsWith('…')).toBe(true);
    expect(long).not.toContain('\n');
  });
});

describe('toolResultHint', () => {
  it('extracts the test summary line for test runs', () => {
    const result = '\u001b[32m RUN \u001b[0m v4.1.11\n Test Files  1 failed | 3 passed (4)\n      Tests  1 failed | 21 passed (22)\n';
    expect(toolResultHint(result, 'test', true)).toBe('1 failed | 21 passed (22)');
    expect(toolResultHint('      Tests  22 passed (22)', 'test', false)).toBe('22 passed (22)');
    // A piped test run may exit 0 while still reporting failures; the caller
    // inspects the summary to decide the row icon.
    expect(toolResultHint('Tests  2 failed | 3 passed (5)', 'test', false)).toBe('2 failed | 3 passed (5)');
  });

  it('uses the first meaningful error line for failed calls', () => {
    expect(toolResultHint('Exit code 128\nfatal: Unable to create index.lock', 'command', true))
      .toBe('fatal: Unable to create index.lock');
    expect(toolResultHint('<tool_use_error>String to replace not found in file.</tool_use_error>', 'edit', true))
      .toBe('String to replace not found in file.');
    expect(toolResultHint('Exit code 2', 'command', true)).toBe('Exit code 2');
    expect(toolResultHint('Exit code 1\n' + 'x'.repeat(200), 'command', true)!.endsWith('…')).toBe(true);
  });

  it('returns no hint for successful non-test calls or empty output', () => {
    expect(toolResultHint('ok', 'command', false)).toBeUndefined();
    expect(toolResultHint('', 'test', true)).toBeUndefined();
    expect(toolResultHint(42, 'test', true)).toBeUndefined();
  });

  it('skips Codex App status lines instead of treating them as the error body', () => {
    expect(toolResultHint('✗ 1.2s\nError: private failure', 'build', true)).toBe('private failure');
    expect(toolResultHint('✗\nENOENT: no such file', 'read', true)).toBe('ENOENT: no such file');
    expect(toolResultHint('✗ 8s', 'command', true)).toBeUndefined();
    expect(toolResultHint('✓ 2s\nTests  3 passed (3)', 'test', false)).toBe('3 passed (3)');
  });
});

describe('cotToolResultFailed', () => {
  const result = (value: string, failed?: true) => ({ kind: 'tool_result' as const, id: 'call', result: value, ...(failed ? { failed } : {}) });

  it('normalizes failure facts per CLI dialect', () => {
    expect(cotToolResultFailed(result('✗ 1.2s\nError: broken'), 'codex-app')).toBe(true);
    expect(cotToolResultFailed(result('✓ 2s\nok'), 'codex-app')).toBe(false);
    // Codex/TraeX CLI trust the exit-code map, not stdout text or a missing flag.
    expect(cotToolResultFailed(result('✗ misleading'), 'codex', { call: 1 })).toBe(true);
    expect(cotToolResultFailed(result('Error: misleading'), 'traex', { call: 0 })).toBe(false);
    expect(cotToolResultFailed(result('Error: misleading'), 'codex')).toBe(false);
    // Claude family carries structured is_error; other CLIs fall back to `failed`.
    expect(cotToolResultFailed(result('nope', true), 'claude-code')).toBe(true);
    expect(cotToolResultFailed(result('✗ nope'), 'claude-code')).toBe(false);
    expect(cotToolResultFailed(result('nope', true), 'doubao')).toBe(true);
  });
});

describe('foldToolProgressUpdates', () => {
  it('keeps outstanding settlements when a large lagged batch is trimmed', () => {
    const orphans = Array.from({ length: 24 }, (_, i) => ({ id: `orphan-${i}`, state: 'returned' as const }));
    const folded = foldToolProgressUpdates([{ id: 'x', state: 'returned' }, ...orphans], new Set(['x', 'y']));
    expect(folded).toContainEqual({ id: 'x', state: 'returned' });
    expect(folded.length).toBeLessThanOrEqual(TOOL_PROGRESS_UPDATES_MAX);
    expect(folded).not.toContainEqual({ id: 'orphan-0', state: 'returned' });
  });

  it('keeps calls still running at batch end and dedupes repeated ids', () => {
    const folded = foldToolProgressUpdates([
      { id: 'a', state: 'started', activity: 'read', detail: 'a.ts' },
      { id: 'a', state: 'started', activity: 'read', detail: 'a.ts' },
      { id: 'a', state: 'returned' },
      { id: 'a', state: 'started', activity: 'read', detail: 'replay.ts' },
      { id: 'b', state: 'started', activity: 'test', detail: 'b.test.ts' },
    ]);
    expect(folded).toEqual([
      { id: 'a', state: 'started', activity: 'read', detail: 'a.ts' },
      { id: 'a', state: 'returned' },
      { id: 'b', state: 'started', activity: 'test', detail: 'b.test.ts' },
    ]);
  });

  it('trims the oldest self-contained pairs while preserving the newest in order', () => {
    const updates = Array.from({ length: 20 }, (_, i) => [
      { id: `p${i}`, state: 'started' as const, activity: 'read' as const },
      { id: `p${i}`, state: 'returned' as const },
    ]).flat();
    const folded = foldToolProgressUpdates(updates);
    expect(folded.length).toBeLessThanOrEqual(TOOL_PROGRESS_UPDATES_MAX);
    expect(folded[0]).toEqual({ id: 'p8', state: 'started', activity: 'read' });
    expect(folded.at(-1)).toEqual({ id: 'p19', state: 'returned' });
    expect(folded.some(update => update.id === 'p0')).toBe(false);
  });
});

describe('boundLiveActivitySnapshot', () => {
  it('normalizes worker snapshots at the trust boundary', () => {
    const snapshot = boundLiveActivitySnapshot({
      current: { id: 't2', activity: 'command', detail: `gh pr view 7116\n${'x'.repeat(200)}`, state: 'running', hint: 'ignored' },
      recent: Array.from({ length: 8 }, (_, i) => ({
        id: `t${i}`, activity: i % 2 ? 'edit' : 'test', detail: `f${i}.ts`, state: i === 0 ? 'failed' : 'done',
        ...(i === 0 ? { hint: '1 failed | 2 passed (3)' } : {}),
      })).concat([{ activity: 'nope', state: 'done' }, { activity: 'read', state: 'running' }]),
      counts: { command: 2.9, read: -1, bogus: 4, edit: '3' },
      thoughts: 4.8,
    });
    expect(snapshot).toEqual({
      current: { id: 't2', activity: 'command', detail: boundToolActivityDetail(`gh pr view 7116\n${'x'.repeat(200)}`), state: 'running' },
      recent: [
        { id: 't4', activity: 'test', detail: 'f4.ts', state: 'done' },
        { id: 't5', activity: 'edit', detail: 'f5.ts', state: 'done' },
        { id: 't6', activity: 'test', detail: 'f6.ts', state: 'done' },
        { id: 't7', activity: 'edit', detail: 'f7.ts', state: 'done' },
      ],
      counts: { command: 2 },
      thoughts: 4,
    });
    // Only four recent facts survive, with bounded detail.
    expect(snapshot!.recent).toHaveLength(4);
    expect(Array.from(snapshot!.current!.detail!).length).toBeLessThanOrEqual(60);
  });

  it('rejects empty or malformed snapshots', () => {
    expect(boundLiveActivitySnapshot(undefined)).toBeUndefined();
    expect(boundLiveActivitySnapshot({ recent: [], counts: {}, thoughts: 0 })).toBeUndefined();
    expect(boundLiveActivitySnapshot({ current: { activity: 'nope', state: 'running' } })).toBeUndefined();
    expect(boundLiveActivitySnapshot({ recent: [{ activity: 'read', state: 'running' }] })).toBeUndefined();
    expect(boundLiveActivitySnapshot({ counts: { read: 3 } })).toEqual({ recent: [], counts: { read: 3 }, thoughts: 0 });
  });
});

describe('thoughtActivityHeading', () => {
  it('uses the last usable reasoning line with Codex-style markdown cleanup', () => {
    expect(thoughtActivityHeading('first line\n\nRunning tests now')).toBe('Running tests now');
    expect(thoughtActivityHeading('## Checking files')).toBe('Checking files');
    expect(thoughtActivityHeading('**Checking tests**: running suite')).toBe('Checking tests: running suite');
    expect(thoughtActivityHeading('**Researching backend freshness**')).toBe('Researching backend freshness');
    expect(thoughtActivityHeading('Working\n<!-- comment -->')).toBeUndefined();
    expect(thoughtActivityHeading('Working\n**partial bold')).toBeUndefined();
    expect(thoughtActivityHeading('Working\n```')).toBeUndefined();
    expect(thoughtActivityHeading('Working\n}')).toBeUndefined();
    expect(thoughtActivityHeading('Working\n**')).toBeUndefined();
    expect(thoughtActivityHeading('Working\n- There may be another cause')).toBe('There may be another cause');
    expect(thoughtActivityHeading('Working\n2. Check the test output')).toBe('Check the test output');
    expect(thoughtActivityHeading(42)).toBeUndefined();
  });

  it('bounds the heading and flattens control characters', () => {
    const heading = thoughtActivityHeading(`line\n${'a'.repeat(200)}`)!;
    expect(heading.length).toBeLessThanOrEqual(80);
    expect(heading.endsWith('…')).toBe(true);
    expect(boundThoughtHeading('a\nb\tc')).toBe('a b c');
    expect(boundThoughtHeading(42)).toBeUndefined();
  });
});
