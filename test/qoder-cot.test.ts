import { describe, expect, it } from 'vitest';
import { RunnerControlDecoder, RunnerControlWriter } from '../src/adapters/cli/runner-control-channel.js';
import { COT_SUBJECT_MAX_CHARS } from '../src/services/cot-subject.js';
import {
  QODER_COT_LIMITS,
  QoderCotCollector,
  batchQoderCotEntries,
  isQoderCliId,
  messageIdentityKey,
  normalizeQoderCotMarker,
  resolveQoderToolName,
  summarizeQoderDiffBlock,
} from '../src/services/qoder-cot.js';

describe('resolveQoderToolName', () => {
  it('prefers _meta.qoder.toolName, falls back to non-generic kind, then title, then tool', () => {
    expect(resolveQoderToolName({
      title: 'echo hello',
      kind: 'execute',
      _meta: { qoder: { toolName: 'Bash' } },
    })).toBe('Bash');

    expect(resolveQoderToolName({
      title: 'Read src/app.ts',
      kind: 'read',
      _meta: { qoder: { toolName: '  Read  ' } },
    })).toBe('Read');

    // Absent or blank _meta.qoder.toolName falls back to ACP kind (except 'other').
    expect(resolveQoderToolName({
      title: 'echo hello',
      kind: 'execute',
      _meta: { qoder: { toolName: '   ' } },
    })).toBe('execute');
    expect(resolveQoderToolName({ title: 'Search files', kind: 'search' })).toBe('search');
    expect(resolveQoderToolName({ title: 'Edit app.ts', kind: 'edit' })).toBe('edit');

    // Generic 'other' kind falls back to title; missing title falls back to 'tool'.
    expect(resolveQoderToolName({ title: 'custom_mcp_tool', kind: 'other' })).toBe('custom_mcp_tool');
    expect(resolveQoderToolName({ title: 'custom_tool' })).toBe('custom_tool');
    expect(resolveQoderToolName({ kind: 'other' })).toBe('tool');
    expect(resolveQoderToolName({ _meta: { qoder: null }, title: '   ' })).toBe('tool');
  });

  it('truncates oversized tool names without splitting surrogate pairs', () => {
    const longName = `${'T'.repeat(QODER_COT_LIMITS.toolNameChars - 1)}😀tail`;
    const resolved = resolveQoderToolName({ _meta: { qoder: { toolName: longName } } });
    expect(resolved.endsWith('…')).toBe(true);
    expect(resolved.length).toBeLessThanOrEqual(QODER_COT_LIMITS.toolNameChars + 1);
    const beforeEllipsis = resolved.charCodeAt(resolved.length - 2);
    expect(beforeEllipsis < 0xd800 || beforeEllipsis > 0xdbff).toBe(true);
  });
});

describe('summarizeQoderDiffBlock', () => {
  it('summarizes add, edit, and delete diffs cleanly with compact line stats', () => {
    expect(summarizeQoderDiffBlock({
      type: 'diff',
      path: 'src/new.ts',
      oldText: null,
      newText: 'export const a = 1;\nexport const b = 2;\n',
    })).toBe('add src/new.ts (+2)');

    expect(summarizeQoderDiffBlock({
      type: 'diff',
      path: 'src/old.ts',
      oldText: 'line1\nline2\nline3\n',
      newText: '',
    })).toBe('delete src/old.ts (-3)');

    expect(summarizeQoderDiffBlock({
      type: 'diff',
      path: 'src/app.ts',
      oldText: 'a\nb\nc\nd\n',
      newText: 'a\nB1\nB2\nc\nd\n',
    })).toBe('edit src/app.ts (+2/-1)');

    expect(summarizeQoderDiffBlock({
      type: 'diff',
      path: 'src/app.ts',
      oldText: 'a\nc\n',
      newText: 'a\nb\nc\n',
    })).toBe('edit src/app.ts (+1)');

    expect(summarizeQoderDiffBlock({
      type: 'diff',
      path: 'src/app.ts',
      oldText: 'same\n',
      newText: 'same\n',
    })).toBe('edit src/app.ts');

    // Empty malformed diff block returns undefined.
    expect(summarizeQoderDiffBlock({ type: 'diff' })).toBeUndefined();
  });

  it('bounds massive file diffs in O(1) without scanning equal-length multi-MB strings or dumping raw contents', () => {
    const hugeBase = 'const sameLine = 1;\n'.repeat(200_000); // ~4 MB
    const hugeOld = `${hugeBase}old`;
    const hugeNew = `${hugeBase}new`;
    const startMs = performance.now();
    const summary = summarizeQoderDiffBlock({
      type: 'diff',
      path: 'src/generated/huge.ts',
      oldText: hugeOld,
      newText: hugeNew,
    });
    const elapsedMs = performance.now() - startMs;
    expect(summary).toBe('edit src/generated/huge.ts');
    expect(summary!.length).toBeLessThan(80);
    expect(elapsedMs).toBeLessThan(50);
  });
});

describe('QoderCotCollector', () => {
  it('handles full empirically verified qodercli ACP turn with thinking, narration, _meta toolName, diff summary, and no final reply leak', () => {
    const collector = new QoderCotCollector();
    const emitted = [
      ...collector.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先检查' } }),
      ...collector.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '目标文件。' } }),
      ...collector.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '我先执行命令' } }),
      ...collector.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '查看目录。' } }),
      ...collector.observe({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_bash_1',
        status: 'pending',
        title: 'echo hello',
        kind: 'execute',
        rawInput: { command: 'echo hello' },
        _meta: { qoder: { toolName: 'Bash' } },
      }),
      // Non-terminal in_progress update must not settle the tool call prematurely.
      ...collector.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_bash_1',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'partial' } }],
      }),
      ...collector.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_bash_1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'hello\n' } }],
      }),
      // Duplicate terminal update for an already-settled toolCallId is ignored.
      ...collector.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_bash_1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'duplicate' } }],
      }),
      // Edit tool with diff content block and locations.
      ...collector.observe({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_edit_2',
        status: 'pending',
        title: 'Edit src/app.ts',
        kind: 'edit',
        locations: [{ path: 'src/app.ts', line: 42 }],
        _meta: { qoder: { toolName: 'Edit' } },
      }),
      ...collector.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_edit_2',
        status: 'completed',
        content: [
          {
            type: 'diff',
            path: 'src/app.ts',
            oldText: 'const x = 1;\n',
            newText: 'const x = 2;\nconst y = 3;\n',
          },
        ],
      }),
      ...collector.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '修改已完成' } }),
      ...collector.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '最终回复，不应进入 CoT' } }),
      ...collector.flush(),
    ];

    expect(emitted).toEqual([
      { kind: 'thinking', text: '先检查目标文件。' },
      { kind: 'text', text: '我先执行命令查看目录。' },
      { kind: 'tool_call', id: 'call_bash_1', name: 'Bash', args: '{"command":"echo hello"}', subject: 'echo hello' },
      { kind: 'tool_result', id: 'call_bash_1', result: 'hello\n' },
      { kind: 'tool_call', id: 'call_edit_2', name: 'Edit', args: '', subject: 'src/app.ts' },
      { kind: 'tool_result', id: 'call_edit_2', result: 'edit src/app.ts (+2/-1)' },
      { kind: 'thinking', text: '修改已完成' },
    ]);
  });

  it('extracts tool subject from rawInput, locations, diff path, or title without duplicating toolName', () => {
    const collector = new QoderCotCollector();

    // 1. From title when rawInput/locations/diff are absent and title !== name.
    const fromTitle = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'c_title',
      status: 'pending',
      title: 'echo from title',
      kind: 'execute',
      _meta: { qoder: { toolName: 'Bash' } },
    });
    expect(fromTitle).toEqual([
      { kind: 'tool_call', id: 'c_title', name: 'Bash', args: '', subject: 'echo from title' },
    ]);

    // 2. From locations[0].path when rawInput is absent.
    const fromLocation = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'c_loc',
      status: 'pending',
      title: 'Read file',
      kind: 'read',
      locations: [{ path: '/repo/src/index.ts', line: 10 }],
      _meta: { qoder: { toolName: 'Read' } },
    });
    expect(fromLocation).toEqual([
      { kind: 'tool_call', id: 'c_loc', name: 'Read', args: '', subject: '/repo/src/index.ts' },
    ]);

    // 3. From diff content path when rawInput and locations are absent; cached diff also serves terminal result.
    const fromDiff = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'c_diff',
      status: 'pending',
      title: 'Write file',
      kind: 'edit',
      content: [{ type: 'diff', path: 'src/created.ts', oldText: null, newText: 'export const ok = true;\n' }],
      _meta: { qoder: { toolName: 'Write' } },
    });
    expect(fromDiff).toEqual([
      { kind: 'tool_call', id: 'c_diff', name: 'Write', args: '', subject: 'src/created.ts' },
    ]);
    expect(collector.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c_diff',
      status: 'completed',
    })).toEqual([
      { kind: 'tool_result', id: 'c_diff', result: 'add src/created.ts (+1)' },
    ]);

    // 4. Omits redundant subject when kind is 'other' and title became the tool name itself (short or truncated).
    const noDup = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'c_nodup',
      status: 'pending',
      title: 'my_custom_tool',
      kind: 'other',
    });
    expect(noDup).toEqual([
      { kind: 'tool_call', id: 'c_nodup', name: 'my_custom_tool', args: '' },
    ]);

    const longTitle = 'custom_tool_'.repeat(20);
    const noDupLong = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'c_nodup_long',
      status: 'pending',
      title: longTitle,
      kind: 'other',
    });
    expect(noDupLong).toEqual([
      { kind: 'tool_call', id: 'c_nodup_long', name: `${longTitle.slice(0, QODER_COT_LIMITS.toolNameChars)}…`, args: '' },
    ]);
  });

  it('handles out-of-order and resumed tool_call_update before tool_call without orphan tool_result or final-reply leak', () => {
    // 1. Out-of-order non-terminal update arrives before tool_call: output is preserved, real tool_call metadata wins.
    const outOfOrder = new QoderCotCollector();
    outOfOrder.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '暂存旁白' } });
    expect(outOfOrder.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'ooo_1',
      status: 'in_progress',
      content: [{ type: 'content', content: { type: 'text', text: 'pre-arrived output' } }],
    })).toEqual([]);
    expect(outOfOrder.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'ooo_1',
      status: 'pending',
      kind: 'execute',
      rawInput: { command: 'ls -la' },
      _meta: { qoder: { toolName: 'Bash' } },
    })).toEqual([
      { kind: 'text', text: '暂存旁白' },
      { kind: 'tool_call', id: 'ooo_1', name: 'Bash', args: '{"command":"ls -la"}', subject: 'ls -la' },
    ]);
    expect(outOfOrder.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'ooo_1',
      status: 'completed',
    })).toEqual([
      { kind: 'tool_result', id: 'ooo_1', result: 'pre-arrived output' },
    ]);

    // 2. Resumed mid-tool (tool_call missed entirely): synthesizes paired tool_call + tool_result,
    //    preserves metadata/output from in_progress update, deduplicates repeated completed, and NEVER leaks final text.
    const resumed = new QoderCotCollector();
    resumed.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'final', content: { type: 'text', text: '最终答复绝不能泄漏' } });
    resumed.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 'th1', content: { type: 'text', text: '检查中' } });
    expect(resumed.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'resumed_1',
      status: 'in_progress',
      kind: 'edit',
      locations: [{ path: 'src/resumed.ts' }],
      _meta: { qoder: { toolName: 'Edit' } },
      content: [{ type: 'diff', path: 'src/resumed.ts', oldText: 'a\n', newText: 'b\n' }],
    })).toEqual([]);
    expect(resumed.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'resumed_1',
      status: 'completed',
    })).toEqual([
      { kind: 'thinking', text: '检查中' },
      { kind: 'tool_call', id: 'resumed_1', name: 'Edit', args: '', subject: 'src/resumed.ts' },
      { kind: 'tool_result', id: 'resumed_1', result: 'edit src/resumed.ts (+1/-1)' },
    ]);
    // Duplicate terminal update is ignored.
    expect(resumed.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'resumed_1',
      status: 'completed',
      content: [{ type: 'text', text: 'dup' }],
    })).toEqual([]);
    // Final reply text is still discarded on flush().
    expect(resumed.flush()).toEqual([]);

    // 3. Direct terminal tool_call_update with no prior frames synthesizes paired tool_call + tool_result.
    const direct = new QoderCotCollector();
    expect(direct.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'direct_1',
      status: 'failed',
      kind: 'execute',
      rawInput: { command: 'false' },
      _meta: { qoder: { toolName: 'Bash' } },
    })).toEqual([
      { kind: 'tool_call', id: 'direct_1', name: 'Bash', args: '{"command":"false"}', subject: 'false' },
      { kind: 'tool_result', id: 'direct_1', result: 'failed' },
    ]);
  });

  it('prevents grafting deltas past a surrogate-pair truncation boundary and keeps live thoughtMessageId across id-less deltas', () => {
    const collector = new QoderCotCollector();
    collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'a'.repeat(15_999) } });
    // Surrogate pair '😀' does not fit in the remaining 1 UTF-16 code unit -> segment is marked truncated.
    collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '😀' } });
    // A subsequent 1-char delta MUST NOT be grafted onto the truncated prefix in place of the dropped emoji.
    collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'X' } });
    const drained = collector.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_surr', kind: 'execute', status: 'pending' });
    expect(drained[0]).toEqual({ kind: 'text', text: `${'a'.repeat(15_999)}…` });

    // Live agent_thought_chunk preserves thoughtMessageId across an id-less continuation chunk.
    const thoughtCollector = new QoderCotCollector();
    expect(thoughtCollector.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: '第一条' } })).toEqual([]);
    expect(thoughtCollector.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '续写' } })).toEqual([]);
    expect(thoughtCollector.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't2', content: { type: 'text', text: '第二条。' } })).toEqual([
      { kind: 'thinking', text: '第一条续写' },
      { kind: 'thinking', text: '第二条。' },
    ]);

    // A space right at index 16_000 splits strictly <= 16_000 without overflowing MAX_TEXT_CHARS.
    const spaceBoundary = new QoderCotCollector();
    const spaceAtLimit = `${'a'.repeat(16_000)} tail`;
    const emitted = [
      ...spaceBoundary.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: spaceAtLimit } }),
      ...spaceBoundary.flush(),
    ];
    expect(emitted).toEqual([
      { kind: 'thinking', text: 'a'.repeat(16_000) },
      { kind: 'thinking', text: 'tail' },
    ]);
  });

  it('summarizes mixed diff + text content blocks and never dumps massive diff bodies into CoT', () => {
    const collector = new QoderCotCollector();
    const hugeBody = `${'export const line = "data";\n'.repeat(15_000)}`;
    collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'c_huge_diff',
      status: 'pending',
      kind: 'edit',
      _meta: { qoder: { toolName: 'Write' } },
      rawInput: { file_path: 'src/big.ts', content: hugeBody },
    });

    const res = collector.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c_huge_diff',
      status: 'completed',
      content: [
        { type: 'diff', path: 'src/big.ts', oldText: null, newText: hugeBody },
        { type: 'content', content: { type: 'text', text: 'Wrote file successfully' } },
      ],
      rawOutput: hugeBody,
    });
    expect(res).toEqual([
      { kind: 'tool_result', id: 'c_huge_diff', result: 'add src/big.ts\nWrote file successfully' },
    ]);
  });

  it('extracts surrogate-safe tool subject before truncating long arguments and falls back to rawOutput or failed label', () => {
    const collector = new QoderCotCollector();
    const bigContent = 'x'.repeat(1_000);
    const callEntries = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_write',
      title: 'Write file',
      kind: 'edit',
      status: 'pending',
      rawInput: { content: bigContent, file_path: '/workspace/demo.ts' },
      _meta: { qoder: { toolName: 'Write' } },
    });
    expect(callEntries).toHaveLength(1);
    expect(callEntries[0]).toMatchObject({
      kind: 'tool_call',
      id: 'call_write',
      name: 'Write',
      subject: '/workspace/demo.ts',
    });
    if (callEntries[0]?.kind === 'tool_call') {
      expect(callEntries[0].args.endsWith('…')).toBe(true);
      expect(callEntries[0].args.length).toBeLessThanOrEqual(601);
    }

    // Empty failed result falls back to 'failed'.
    expect(collector.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_write',
      status: 'failed',
      content: [],
    })).toEqual([{ kind: 'tool_result', id: 'call_write', result: 'failed' }]);

    // Surrogate pair at the 1000-char subject boundary is never split into a lone high surrogate.
    const emojiCall = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_emoji',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: `${'a'.repeat(COT_SUBJECT_MAX_CHARS - 1)}😀` },
      _meta: { qoder: { toolName: 'Bash' } },
    });
    expect(emojiCall).toHaveLength(1);
    if (emojiCall[0]?.kind === 'tool_call' && emojiCall[0].subject) {
      const beforeEllipsis = emojiCall[0].subject.charCodeAt(emojiCall[0].subject.length - 2);
      expect(beforeEllipsis < 0xd800 || beforeEllipsis > 0xdbff).toBe(true);
    }

    // rawOutput fallback when content is absent.
    expect(collector.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_emoji',
      status: 'completed',
      rawOutput: 'from-raw-output',
    })).toEqual([{ kind: 'tool_result', id: 'call_emoji', result: 'from-raw-output' }]);
  });

  it('handles duplicate/reused toolCallIds, single-shot terminal tool_calls, open calls on flush, and rejects malformed tool_call without leaking text', () => {
    const collector = new QoderCotCollector();
    expect(collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'final candidate' } })).toEqual([]);
    expect(collector.observe({ sessionUpdate: 'tool_call', toolCallId: '   ', kind: 'execute' })).toEqual([]);

    const first = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'dup_id',
      kind: 'execute',
      status: 'pending',
      rawInput: { command: 'one' },
      _meta: { qoder: { toolName: 'Bash' } },
    });
    expect(first.map(e => e.kind)).toEqual(['text', 'tool_call']);
    expect(collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'dup_id',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'one' },
      _meta: { qoder: { toolName: 'Bash' } },
    })).toEqual([]);
    expect(collector.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'dup_id',
      status: 'completed',
      content: [{ type: 'text', text: 'r1' }],
    })).toEqual([{ kind: 'tool_result', id: 'dup_id', result: 'r1' }]);

    const reused = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'dup_id',
      kind: 'execute',
      status: 'pending',
      rawInput: { command: 'two' },
      _meta: { qoder: { toolName: 'Bash' } },
    });
    expect(reused).toEqual([{ kind: 'tool_call', id: 'dup_id', name: 'Bash', args: '{"command":"two"}', subject: 'two' }]);
    expect(collector.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'dup_id',
      status: 'completed',
      content: [{ type: 'text', text: 'r2' }],
    })).toEqual([{ kind: 'tool_result', id: 'dup_id', result: 'r2' }]);

    // Single-shot terminal tool_call emits both start and result immediately.
    const singleShot = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'instant_1',
      kind: 'read',
      status: 'completed',
      rawInput: { file_path: 'a.ts' },
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
      _meta: { qoder: { toolName: 'Read' } },
    });
    expect(singleShot).toEqual([
      { kind: 'tool_call', id: 'instant_1', name: 'Read', args: '{"file_path":"a.ts"}', subject: 'a.ts' },
      { kind: 'tool_result', id: 'instant_1', result: 'ok' },
    ]);

    // Unclosed tool_call is settled on flush() so it never spins forever.
    collector.observe({ sessionUpdate: 'tool_call', toolCallId: 'unclosed_1', kind: 'execute', status: 'pending' });
    expect(collector.flush()).toEqual([{ kind: 'tool_result', id: 'unclosed_1', result: '' }]);
  });

  it('uses the latest cached tool output only for omitted terminal fields, including terminal tool_call frames', () => {
    const collector = new QoderCotCollector();
    const start = (id: string) => collector.observe({
      sessionUpdate: 'tool_call', toolCallId: id, kind: 'execute', status: 'pending', _meta: { qoder: { toolName: 'Bash' } },
    });
    const update = (id: string, value: Record<string, unknown>) => collector.observe({
      sessionUpdate: 'tool_call_update', toolCallId: id, ...value,
    });

    start('cached_content');
    update('cached_content', { status: 'in_progress', content: [{ type: 'text', text: 'stale' }] });
    update('cached_content', { status: 'in_progress', content: [{ type: 'text', text: 'latest-output' }] });
    expect(update('cached_content', { status: 'completed' })).toEqual([
      { kind: 'tool_result', id: 'cached_content', result: 'latest-output' },
    ]);

    // Terminal frame's own content wins over cache.
    start('cached_content');
    update('cached_content', { status: 'in_progress', content: [{ type: 'text', text: 'stale-again' }] });
    expect(update('cached_content', {
      status: 'completed', content: [{ type: 'text', text: 'terminal-output' }],
    })).toEqual([
      { kind: 'tool_result', id: 'cached_content', result: 'terminal-output' },
    ]);

    // Explicit empty replacement clears cached content.
    start('cached_content');
    update('cached_content', { status: 'in_progress', content: [{ type: 'text', text: 'must-be-cleared' }] });
    expect(update('cached_content', { status: 'completed', content: [] })).toEqual([
      { kind: 'tool_result', id: 'cached_content', result: '' },
    ]);

    // rawOutput fallback when active call settles via terminal tool_call.
    start('cached_raw_output');
    update('cached_raw_output', { status: 'in_progress', rawOutput: { stdout: 'cached-raw-output' } });
    expect(collector.observe({
      sessionUpdate: 'tool_call', toolCallId: 'cached_raw_output', kind: 'execute', status: 'completed',
    })).toEqual([
      { kind: 'tool_result', id: 'cached_raw_output', result: '{"stdout":"cached-raw-output"}' },
    ]);
  });

  it('ignores duplicate tool frames before draining final-reply or thought buffers', () => {
    const duplicateStart = new QoderCotCollector();
    duplicateStart.observe({ sessionUpdate: 'tool_call', toolCallId: 'dup_start', kind: 'execute', status: 'pending' });
    duplicateStart.observe({
      sessionUpdate: 'agent_message_chunk', messageId: 'final-start',
      content: { type: 'text', text: '最终答复不得进入 CoT' },
    });
    duplicateStart.observe({
      sessionUpdate: 'agent_thought_chunk', messageId: 'thought-start',
      content: { type: 'text', text: '保留中的思考' },
    });
    expect(duplicateStart.observe({
      sessionUpdate: 'tool_call', toolCallId: 'dup_start', kind: 'execute', status: 'in_progress',
    })).toEqual([]);
    expect(duplicateStart.flush()).toEqual([
      { kind: 'thinking', text: '保留中的思考' },
      { kind: 'tool_result', id: 'dup_start', result: '' },
    ]);

    const duplicateTerminal = new QoderCotCollector();
    duplicateTerminal.observe({ sessionUpdate: 'tool_call', toolCallId: 'dup_terminal', kind: 'execute', status: 'pending' });
    duplicateTerminal.observe({
      sessionUpdate: 'tool_call_update', toolCallId: 'dup_terminal', status: 'completed',
      content: [{ type: 'text', text: 'done' }],
    });
    duplicateTerminal.observe({
      sessionUpdate: 'agent_message_chunk', messageId: 'final-terminal',
      content: { type: 'text', text: '最终答复不得进入 CoT' },
    });
    duplicateTerminal.observe({
      sessionUpdate: 'agent_thought_chunk', messageId: 'thought-terminal',
      content: { type: 'text', text: '终态后的思考' },
    });
    expect(duplicateTerminal.observe({
      sessionUpdate: 'tool_call', toolCallId: 'dup_terminal', kind: 'execute', status: 'completed',
    })).toEqual([]);
    expect(duplicateTerminal.observe({
      sessionUpdate: 'tool_call_update', toolCallId: 'dup_terminal', status: 'completed',
    })).toEqual([]);
    expect(duplicateTerminal.flush()).toEqual([
      { kind: 'thinking', text: '终态后的思考' },
    ]);
  });

  it('enforces turn generation fence across session/cancel abort and subsequent turns without leaking stale chunks', () => {
    const collector = new QoderCotCollector();
    expect(collector.generation).toBe(0);
    expect(collector.isAborted).toBe(false);

    // Turn 1 starts.
    const gen1 = collector.beginTurn();
    expect(gen1).toBe(1);
    expect(collector.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Turn 1 buffered thought' },
    }, gen1)).toEqual([]);
    // agent_message_chunk drains buffered thought immediately and holds narration text pending.
    expect(collector.observe({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Turn 1 interim narration' },
    }, gen1)).toEqual([
      { kind: 'thinking', text: 'Turn 1 buffered thought' },
    ]);
    expect(collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'turn1_tool',
      status: 'pending',
      kind: 'execute',
      _meta: { qoder: { toolName: 'Bash' } },
    }, gen1)).toEqual([
      { kind: 'text', text: 'Turn 1 interim narration' },
      { kind: 'tool_call', id: 'turn1_tool', name: 'Bash', args: '' },
    ]);
    // Buffer another thought + message while turn1_tool is still active to verify abort() wipes all state.
    expect(collector.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Unfinished thought before cancel' },
    }, gen1)).toEqual([]);

    // User cancels Turn 1 -> session/cancel -> collector.abort(gen1).
    expect(collector.abort(gen1)).toBe(true);
    expect(collector.isAborted).toBe(true);
    expect(collector.generation).toBeGreaterThan(gen1);

    // Late chunks and flushes after abort are dropped cleanly (both with and without gen token).
    expect(collector.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Stale thought after cancel。' },
    }, gen1)).toEqual([]);
    expect(collector.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Untagged stale thought after cancel。' },
    })).toEqual([]);
    expect(collector.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'turn1_tool',
      status: 'completed',
      content: [{ type: 'text', text: 'stale output' }],
    }, gen1)).toEqual([]);
    expect(collector.flush(gen1)).toEqual([]);
    expect(collector.flush()).toEqual([]);

    // Turn 2 starts on the same persistent collector.
    const gen2 = collector.beginTurn();
    expect(gen2).toBeGreaterThan(gen1);
    expect(collector.isAborted).toBe(false);

    // Delayed callbacks from Turn 1 carrying gen1 cannot leak into, abort, or flush Turn 2.
    expect(collector.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Late Turn 1 thought。' },
    }, gen1)).toEqual([]);
    expect(collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'turn1_late_tool',
      status: 'pending',
      kind: 'read',
    }, gen1)).toEqual([]);
    expect(collector.abort(gen1)).toBe(false);
    expect(collector.isAborted).toBe(false);
    expect(collector.flush(gen1)).toEqual([]);

    // Invalid generation tokens are rejected fail-closed.
    expect(collector.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Invalid gen。' },
    }, Number.NaN)).toEqual([]);
    expect(collector.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Negative gen。' },
    }, -1)).toEqual([]);

    // Turn 2's own updates stream and flush cleanly.
    expect(collector.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Turn 2 fresh thinking。' },
    }, gen2)).toEqual([
      { kind: 'thinking', text: 'Turn 2 fresh thinking。' },
    ]);
    collector.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Turn 2 trailing' },
    }, gen2);
    expect(collector.flush(gen2)).toEqual([
      { kind: 'thinking', text: 'Turn 2 trailing' },
    ]);

    // After normal flush(gen2), gen2 is retired so stray Turn 2 callbacks are also fenced out.
    expect(collector.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Post-flush stray chunk。' },
    }, gen2)).toEqual([]);
    expect(collector.flush(gen2)).toEqual([]);
  });

  it('preserves multi-messageId interim narration, wire order across thought/plan, empty/whitespace deltas, and >16k pending thoughts', () => {
    const multiMsg = new QoderCotCollector();
    expect(multiMsg.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '先检查配置' } })).toEqual([]);
    expect(multiMsg.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '再运行测试' } })).toEqual([]);
    expect(multiMsg.observe({
      sessionUpdate: 'tool_call', toolCallId: 'tc_order_1', kind: 'execute', status: 'pending', _meta: { qoder: { toolName: 'Bash' } },
    })).toEqual([
      { kind: 'text', text: '先检查配置' },
      { kind: 'text', text: '再运行测试' },
      { kind: 'tool_call', id: 'tc_order_1', name: 'Bash', args: '' },
    ]);

    const noTool = new QoderCotCollector();
    noTool.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '不该泄漏1' } });
    noTool.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '不该泄漏2' } });
    expect(noTool.flush()).toEqual([]);

    const msgBeforeThoughtAndPlan = new QoderCotCollector();
    expect(msgBeforeThoughtAndPlan.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '旁白先行' } })).toEqual([]);
    expect(msgBeforeThoughtAndPlan.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: '随后思考。' } })).toEqual([]);
    expect(msgBeforeThoughtAndPlan.observe({
      sessionUpdate: 'plan',
      entries: [{ content: '核对顺序', priority: 'low', status: 'in_progress' }],
    })).toEqual([]);
    expect(msgBeforeThoughtAndPlan.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: '计划后补充' } })).toEqual([]);
    expect(msgBeforeThoughtAndPlan.observe({
      sessionUpdate: 'tool_call', toolCallId: 'tc_order_2', kind: 'execute', status: 'pending', _meta: { qoder: { toolName: 'Bash' } },
    })).toEqual([
      { kind: 'text', text: '旁白先行' },
      { kind: 'thinking', text: '随后思考。' },
      { kind: 'thinking', text: '计划进度：\n- [~] 核对顺序' },
      { kind: 'thinking', text: '计划后补充' },
      { kind: 'tool_call', id: 'tc_order_2', name: 'Bash', args: '' },
    ]);

    const flushOrder = new QoderCotCollector();
    flushOrder.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '最终答复' } });
    flushOrder.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: '先思考' } });
    flushOrder.observe({ sessionUpdate: 'plan', entries: [{ content: '后计划', priority: 'high', status: 'completed' }] });
    expect(flushOrder.flush()).toEqual([
      { kind: 'thinking', text: '先思考' },
      { kind: 'thinking', text: '计划进度：\n- [x] 后计划' },
    ]);

    // Whitespace-only deltas neither defer live thoughts nor break same-message text joining.
    const whitespace = new QoderCotCollector();
    expect(whitespace.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm0', content: { type: 'text', text: ' \n\t' } })).toEqual([]);
    expect(whitespace.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't0', content: { type: 'text', text: '实时思考。' } })).toEqual([
      { kind: 'thinking', text: '实时思考。' },
    ]);
    whitespace.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '前半句' } });
    whitespace.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: ' ' } });
    whitespace.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '后半句' } });
    expect(whitespace.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_ws', kind: 'execute', status: 'pending' })).toEqual([
      { kind: 'text', text: '前半句 后半句' },
      { kind: 'tool_call', id: 'tc_ws', name: 'execute', args: '' },
    ]);

    // >16k pending thoughts split into bounded segments without evicting interim text.
    const pendingLarge = new QoderCotCollector();
    pendingLarge.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'm'.repeat(16_005) } });
    pendingLarge.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: 'T1_A' } });
    pendingLarge.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'T1_B' } });
    pendingLarge.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't2', content: { type: 'text', text: 'a'.repeat(32_000) } });
    const drainedLarge = pendingLarge.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_big_pending', kind: 'execute', status: 'pending' });
    expect(drainedLarge.map(e => e.kind)).toEqual(['text', 'thinking', 'thinking', 'thinking', 'tool_call']);
    expect(drainedLarge[0]).toEqual({ kind: 'text', text: `${'m'.repeat(16_000)}…` });
    expect(drainedLarge[1]).toEqual({ kind: 'thinking', text: 'T1_AT1_B' });
    expect(drainedLarge[2]).toEqual({ kind: 'thinking', text: 'a'.repeat(16_000) });
    expect(drainedLarge[3]).toEqual({ kind: 'thinking', text: 'a'.repeat(16_000) });
  });

  it('bounds retained messageId keys while preserving identity and disjoint namespaces', () => {
    expect(messageIdentityKey(undefined)).toBeUndefined();
    expect(messageIdentityKey(42)).toBeUndefined();
    expect(messageIdentityKey('')).toBeUndefined();

    const shortA = messageIdentityKey('m-1');
    const shortB = messageIdentityKey('m-2');
    expect(shortA).toBeDefined();
    expect(shortA).toBe(messageIdentityKey('m-1'));
    expect(shortA).not.toBe(shortB);

    const hugeA = `${'m'.repeat(100_000)}A`;
    const hugeB = `${'m'.repeat(100_000)}B`;
    const keyA = messageIdentityKey(hugeA);
    const keyB = messageIdentityKey(hugeB);
    expect(keyA).toBeDefined();
    expect(keyA!.length).toBeLessThan(hugeA.length);
    expect(keyB!.length).toBe(keyA!.length);
    expect(keyA).not.toBe(keyB);
    expect(keyA).toBe(messageIdentityKey(hugeA));
    expect(messageIdentityKey(keyA!)).not.toBe(keyA);
  });

  it('splits large thinking chunks on natural boundaries in O(N) without packetization drift or broken surrogates', () => {
    const partA = `${'a'.repeat(15_999)}\n`;
    const partB = 'b'.repeat(1_000);

    const singleFrame = new QoderCotCollector();
    const fromOne = [
      ...singleFrame.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: partA + partB } }),
      ...singleFrame.flush(),
    ];

    const twoFrames = new QoderCotCollector();
    const fromTwo = [
      ...twoFrames.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: partA } }),
      ...twoFrames.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: partB } }),
      ...twoFrames.flush(),
    ];

    expect(fromOne).toEqual(fromTwo);
    expect(fromOne[0]).toEqual({ kind: 'thinking', text: 'a'.repeat(15_999) });
    expect(fromOne.slice(1).map(e => (e.kind === 'thinking' ? e.text : '')).join('')).toBe(partB);
    for (const batch of batchQoderCotEntries(fromOne)) {
      expect(normalizeQoderCotMarker('qodercli', { entries: batch })?.entries).toEqual(batch);
    }

    const unpunctuated = new QoderCotCollector();
    const raw = `${'z'.repeat(15_999)}😀${'w'.repeat(1_000)}`;
    const emittedBig = [
      ...unpunctuated.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: raw } }),
      ...unpunctuated.flush(),
    ];
    expect(emittedBig[0]).toEqual({ kind: 'thinking', text: 'z'.repeat(15_999) });
    expect(emittedBig.slice(1).map(e => (e.kind === 'thinking' ? e.text : '')).join('')).toBe(`😀${'w'.repeat(1_000)}`);
    expect(emittedBig.length).toBeLessThanOrEqual(8);
  });

  it('deduplicates and disambiguates oversized SHA-256 toolCallIds while keeping exact 512-char IDs verbatim', () => {
    const collector = new QoderCotCollector();
    const exact512 = 'E'.repeat(512);
    const exactCall = collector.observe({ sessionUpdate: 'tool_call', toolCallId: exact512, kind: 'execute', status: 'pending' });
    expect(exactCall[0]?.kind).toBe('tool_call');
    expect((exactCall[0] as Extract<typeof exactCall[number], { kind: 'tool_call' }>).id).toBe(exact512);

    const idA = `${'A'.repeat(512)}X`;
    const idB = `${'A'.repeat(512)}Y`;
    const callA = collector.observe({ sessionUpdate: 'tool_call', toolCallId: idA, kind: 'execute', status: 'pending' });
    const callB = collector.observe({ sessionUpdate: 'tool_call', toolCallId: idB, kind: 'read', status: 'pending' });
    const resB = collector.observe({ sessionUpdate: 'tool_call_update', toolCallId: idB, status: 'completed', content: [{ type: 'text', text: 'result-B' }] });
    const resA = collector.observe({ sessionUpdate: 'tool_call_update', toolCallId: idA, status: 'completed', content: [{ type: 'text', text: 'result-A' }] });

    const aCall = callA[0] as Extract<typeof callA[number], { kind: 'tool_call' }>;
    const bCall = callB[0] as Extract<typeof callB[number], { kind: 'tool_call' }>;
    const aRes = resA[0] as Extract<typeof resA[number], { kind: 'tool_result' }>;
    const bRes = resB[0] as Extract<typeof resB[number], { kind: 'tool_result' }>;
    expect(aCall.id.length).toBeLessThanOrEqual(512);
    expect(bCall.id.length).toBeLessThanOrEqual(512);
    expect(aCall.id).not.toBe(bCall.id);
    expect(aRes.id).toBe(aCall.id);
    expect(bRes.id).toBe(bCall.id);

    // Surrogate pair straddling the 495-char hashed-prefix boundary is never split.
    const emojiId = `${'a'.repeat(494)}😀${'b'.repeat(30)}`;
    const emojiCall = collector.observe({ sessionUpdate: 'tool_call', toolCallId: emojiId, kind: 'execute', status: 'pending' });
    const emojiNormId = (emojiCall[0] as Extract<typeof emojiCall[number], { kind: 'tool_call' }>).id;
    expect(emojiNormId.length).toBeLessThanOrEqual(512);
    const tildeIdx = emojiNormId.lastIndexOf('~');
    expect(tildeIdx).toBe(494);
    const beforeTilde = emojiNormId.charCodeAt(tildeIdx - 1);
    expect(beforeTilde < 0xd800 || beforeTilde > 0xdbff).toBe(true);

    // Collision disambiguation when another raw ID equals the normalized form of a long ID.
    const longId = `${'A'.repeat(512)}X`;
    const normalizedId = aCall.id;
    for (const [rawA, rawB] of [[longId, normalizedId], [normalizedId, longId]]) {
      const c = new QoderCotCollector();
      const cA = c.observe({ sessionUpdate: 'tool_call', toolCallId: rawA, kind: 'execute', status: 'pending' });
      const cB = c.observe({ sessionUpdate: 'tool_call', toolCallId: rawB, kind: 'read', status: 'pending' });
      expect(cA[0]?.kind).toBe('tool_call');
      expect(cB[0]?.kind).toBe('tool_call');
      if (cA[0]?.kind !== 'tool_call' || cB[0]?.kind !== 'tool_call') continue;
      expect(cA[0].id).not.toBe(cB[0].id);

      const rB = c.observe({ sessionUpdate: 'tool_call_update', toolCallId: rawB, status: 'completed', content: [{ type: 'text', text: 'result-B' }] });
      const rA = c.observe({ sessionUpdate: 'tool_call_update', toolCallId: rawA, status: 'completed', content: [{ type: 'text', text: 'result-A' }] });
      expect(rB).toEqual([{ kind: 'tool_result', id: cB[0].id, result: 'result-B' }]);
      expect(rA).toEqual([{ kind: 'tool_result', id: cA[0].id, result: 'result-A' }]);
      const entries = [...cA, ...cB, ...rB, ...rA];
      expect(normalizeQoderCotMarker('qodercli', { entries })?.entries).toEqual(entries);
    }
  });

  it('emits pending thinking and plan before terminal results while retaining text for a new tool or flush', () => {
    for (const sessionUpdate of ['tool_call', 'tool_call_update'] as const) {
      const collector = new QoderCotCollector();
      collector.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', status: 'pending' });
      collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '候选答复' } });
      collector.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 'thought1', content: { type: 'text', text: '检查工具输出' } });
      collector.observe({ sessionUpdate: 'plan', entries: [{ content: '核对结果', status: 'in_progress' }] });
      expect(collector.observe({
        sessionUpdate, toolCallId: 't1', kind: 'execute', status: 'completed', content: [{ type: 'text', text: 'done' }],
      })).toEqual([
        { kind: 'thinking', text: '检查工具输出' },
        { kind: 'thinking', text: '计划进度：\n- [~] 核对结果' },
        { kind: 'tool_result', id: 't1', result: 'done' },
      ]);
      expect(collector.flush()).toEqual([]);
    }

    const collector = new QoderCotCollector();
    collector.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', status: 'pending' });
    collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '继续检查另一项' } });
    collector.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 'thought1', content: { type: 'text', text: '第一个工具已结束' } });
    collector.observe({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
    expect(collector.observe({
      sessionUpdate: 'tool_call', toolCallId: 't2', kind: 'read', status: 'pending', _meta: { qoder: { toolName: 'Read' } },
    })).toEqual([
      { kind: 'text', text: '继续检查另一项' },
      { kind: 'tool_call', id: 't2', name: 'Read', args: '' },
    ]);
  });

  it('bounds pre-tool buffering and formats deduplicated capped plan checklists while ignoring unknown updates', () => {
    const collector = new QoderCotCollector();
    const total = 70;
    for (let i = 0; i < total; i++) {
      collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: `m${i}`, content: { type: 'text', text: `旁白${i}` } });
    }
    const drained = collector.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', status: 'pending' });
    const texts = drained.filter(entry => entry.kind === 'text');
    expect(texts.length).toBe(QODER_COT_LIMITS.maxPendingBeforeTool);
    expect(texts.map(entry => entry.text)).toEqual(
      Array.from({ length: texts.length }, (_, index) => `旁白${total - texts.length + index}`),
    );

    const planCollector = new QoderCotCollector();
    const planUpdate = {
      sessionUpdate: 'plan',
      entries: Array.from({ length: 25 }, (_, i) => ({
        content: `任务 ${i + 1}`,
        priority: i === 0 ? 'high' : 'low',
        status: i === 0 ? 'completed' : i === 1 ? 'in_progress' : 'pending',
      })),
    };
    const emittedPlan = planCollector.observe(planUpdate);
    expect(emittedPlan).toHaveLength(1);
    expect(emittedPlan[0]?.kind).toBe('thinking');
    if (emittedPlan[0]?.kind === 'thinking') {
      const lines = emittedPlan[0].text.split('\n');
      expect(lines[0]).toBe('计划进度：');
      expect(lines[1]).toBe('- [x] 任务 1');
      expect(lines[2]).toBe('- [~] 任务 2');
      expect(lines[3]).toBe('- [ ] 任务 3');
      // Header + capped at 20 plan items.
      expect(lines).toHaveLength(1 + QODER_COT_LIMITS.maxPlanItems);
    }
    // Identical consecutive plan update is deduplicated.
    expect(planCollector.observe(planUpdate)).toEqual([]);
    // Unrelated updates are ignored safely.
    expect(planCollector.observe(null)).toEqual([]);
    expect(planCollector.observe({ sessionUpdate: 'usage_update', used: 100, size: 1000 })).toEqual([]);
    expect(planCollector.observe({ sessionUpdate: 'current_mode_update', currentModeId: 'code' })).toEqual([]);
    expect(planCollector.observe({ sessionUpdate: 'available_commands_update', availableCommands: [] })).toEqual([]);
  });
});

describe('batchQoderCotEntries & OSC 777 round-trip', () => {
  it('batches entries by count (32) and 256 KiB UTF-8 byte budget so every batch passes normalizeQoderCotMarker', () => {
    const smallEntries = Array.from({ length: 40 }, (_, i) => ({
      kind: 'thinking' as const,
      text: `步骤 ${i + 1}`,
    }));
    const countBatches = batchQoderCotEntries(smallEntries);
    expect(countBatches).toHaveLength(2);
    expect(countBatches[0]).toHaveLength(32);
    expect(countBatches[1]).toHaveLength(8);

    // UTF-8 byte-based split: each 16k CJK entry is ~48 KB UTF-8; 6 entries exceed 256 KB.
    const bigEntry = { kind: 'thinking' as const, text: '想'.repeat(16_000) };
    const longTurnId = '轮'.repeat(256);
    const byteBatches = batchQoderCotEntries(Array.from({ length: 7 }, () => bigEntry));
    expect(byteBatches.length).toBeGreaterThanOrEqual(2);
    for (const batch of byteBatches) {
      const payload = { entries: batch, turnId: longTurnId, dispatchAttempt: 3 };
      expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThanOrEqual(QODER_COT_LIMITS.payloadBytes);
      expect(normalizeQoderCotMarker('qodercli', payload)?.entries).toEqual(batch);
    }

    // Explicit envelope accounting works seamlessly and skips single unencodable entries.
    const oversizedSingle = { kind: 'thinking' as const, text: '想'.repeat(100_000) };
    const withOversized = batchQoderCotEntries(
      [oversizedSingle, { kind: 'thinking', text: '正常条目' }],
      { turnId: 'om_turn_9', dispatchAttempt: 1 },
    );
    expect(withOversized).toEqual([[{ kind: 'thinking', text: '正常条目' }]]);
  });

  it('round-trips batched CoT markers over OSC 777 RunnerControlWriter / RunnerControlDecoder across split PTY chunks', () => {
    const collector = new QoderCotCollector();
    const entries = [
      ...collector.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '准备修改代码。' } }),
      ...collector.observe({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_osc_1',
        status: 'pending',
        kind: 'edit',
        _meta: { qoder: { toolName: 'Edit' } },
        locations: [{ path: 'src/demo.ts' }],
      }),
      ...collector.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_osc_1',
        status: 'completed',
        content: [{ type: 'diff', path: 'src/demo.ts', oldText: 'a\n', newText: 'b\n' }],
      }),
      ...collector.flush(),
    ];

    let wire = '';
    const writer = new RunnerControlWriter(chunk => { wire += chunk; });
    for (const batch of batchQoderCotEntries(entries, { turnId: 'om_turn_osc', dispatchAttempt: 2 })) {
      writer.marker('cot', { entries: batch, turnId: 'om_turn_osc', dispatchAttempt: 2 });
    }

    const decoded: unknown[] = [];
    const decoder = new RunnerControlDecoder();
    // Feed in small chunks to simulate arbitrary PTY framing boundaries.
    for (let i = 0; i < wire.length; i += 17) {
      decoder.push(wire.slice(i, i + 17), true, body => {
        const sep = body.indexOf(':');
        const kind = body.slice(0, sep);
        const payload = JSON.parse(Buffer.from(body.slice(sep + 1), 'base64').toString('utf8'));
        if (kind === 'cot') {
          const normalized = normalizeQoderCotMarker('qodercli', payload);
          if (normalized) decoded.push(normalized);
        }
      });
    }

    expect(decoded).toEqual([{
      entries,
      turnId: 'om_turn_osc',
      dispatchAttempt: 2,
    }]);
  });
});

describe('normalizeQoderCotMarker', () => {
  const thinking = { kind: 'thinking', text: '检查测试结果' };
  const call = { kind: 'tool_call', id: 'tc1', name: 'Bash', args: '{"command":"ls"}', subject: 'ls' };
  const result = { kind: 'tool_result', id: 'tc1', result: 'ok' };

  it('accepts strictly canonical qodercli frames with optional turnId/dispatchAttempt, clones deeply, and rejects aliases and other CLIs', () => {
    expect(isQoderCliId('qodercli')).toBe(true);
    expect(isQoderCliId('qoder')).toBe(false);
    expect(isQoderCliId('qoder-tui')).toBe(false);
    expect(isQoderCliId('atomcode')).toBe(false);
    expect(isQoderCliId(undefined)).toBe(false);

    const entries = [thinking, call, result];
    const normalized = normalizeQoderCotMarker('qodercli', { entries, turnId: 'om_1', dispatchAttempt: 2 });
    expect(normalized).toEqual({ entries, turnId: 'om_1', dispatchAttempt: 2 });
    expect(normalized!.entries).not.toBe(entries);
    expect(normalized!.entries[0]).not.toBe(thinking);

    // Null-prototype plain objects are accepted and cloned cleanly.
    const nullProtoPayload = Object.assign(Object.create(null), { entries: [thinking], turnId: 'om_2' });
    expect(normalizeQoderCotMarker('qodercli', nullProtoPayload)).toEqual({ entries: [thinking], turnId: 'om_2' });

    for (const other of [undefined, '', 'qoder', 'qoder-tui', 'atomcode', 'dsh', 'codex-app', 'minimax', 'claude-code']) {
      expect(normalizeQoderCotMarker(other, { entries: [thinking] })).toBeUndefined();
    }
  });

  it('rejects malformed envelopes, prototype-pollution keys, toJSON byte-cap bypasses, oversized UTF-8 payloads, extra keys, and out-of-bounds fields fail-closed', () => {
    const bigEntry = { kind: 'thinking', text: '想'.repeat(16_000) };
    const over256k = Array.from({ length: 6 }, () => bigEntry);
    const over32 = Array.from({ length: 33 }, (_, i) => ({ kind: 'thinking', text: `e${i}` }));
    const spoofedToJson = { entries: over256k };
    Object.defineProperty(spoofedToJson, 'toJSON', { value: () => '{}', enumerable: false });
    const protoPollutedEnvelope = JSON.parse('{"entries":[{"kind":"thinking","text":"ok"}],"__proto__":{"polluted":true}}');
    const protoPollutedEntry = JSON.parse('{"entries":[{"kind":"thinking","text":"ok","__proto__":{"polluted":true}}]}');
    const constructorPolluted = JSON.parse('{"entries":[{"kind":"thinking","text":"ok"}],"constructor":{"prototype":{"polluted":true}}}');
    let toctouReads = 0;
    const toctouGetterPayload = {
      entries: [thinking],
      get turnId() {
        toctouReads += 1;
        return toctouReads === 1 ? 'ok' : 'x'.repeat(1_000);
      },
    };
    const invalidPayloads = [
      null,
      undefined,
      'string',
      [],
      {},
      { entries: [] },
      { entries: over32 },
      { entries: [thinking], extraKey: true },
      { entries: [thinking], turnId: '' },
      { entries: [thinking], turnId: '   ' },
      { entries: [thinking], turnId: 't'.repeat(257) },
      { entries: [thinking], turnId: undefined },
      { entries: [thinking], dispatchAttempt: -1 },
      { entries: [thinking], dispatchAttempt: 1.5 },
      { entries: [thinking], dispatchAttempt: Number.NaN },
      { entries: [thinking], dispatchAttempt: Number.POSITIVE_INFINITY },
      { entries: [thinking], dispatchAttempt: Number.MAX_SAFE_INTEGER + 1 },
      Object.create({ entries: [thinking] }),
      { entries: [Object.create(thinking)] },
      protoPollutedEnvelope,
      protoPollutedEntry,
      constructorPolluted,
      spoofedToJson,
      { entries: [{ kind: 'thinking', text: '   ' }] },
      { entries: [{ kind: 'thinking', text: 'x'.repeat(16_002) }] },
      { entries: [{ kind: 'thinking', text: 'ok', extra: 1 }] },
      { entries: [{ ...call, id: '' }] },
      { entries: [{ ...call, id: 'x'.repeat(513) }] },
      { entries: [{ ...call, name: '   ' }] },
      { entries: [{ ...call, name: 'n'.repeat(122) }] },
      { entries: [{ ...call, args: 'a'.repeat(602) }] },
      { entries: [{ ...call, args: 123 }] },
      { entries: [{ ...call, extra: true }] },
      { entries: [{ ...call, subject: 'x'.repeat(COT_SUBJECT_MAX_CHARS + 2) }] },
      { entries: [{ ...call, subject: 123 }] },
      { entries: [{ ...result, id: 'x'.repeat(513) }] },
      { entries: [{ ...result, result: 'r'.repeat(802) }] },
      { entries: [{ ...result, result: 123 }] },
      { entries: [{ ...result, extra: true }] },
      { entries: [{ kind: 'unknown', text: 'x' }] },
      { entries: over256k },
    ];
    for (const payload of invalidPayloads) {
      expect(normalizeQoderCotMarker('qodercli', payload)).toBeUndefined();
    }
    // Single-read getter protection: even if a getter mutates on a second read, the validated value is what is returned.
    const toctouNormalized = normalizeQoderCotMarker('qodercli', toctouGetterPayload);
    expect(toctouNormalized).toEqual({ entries: [thinking], turnId: 'ok' });
    expect(toctouReads).toBe(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
