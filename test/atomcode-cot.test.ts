import { describe, expect, it, vi } from 'vitest';
import { isCodexAppCliId } from '../src/adapters/cli/types.js';
import { resolveCodexAppFinalTurnIdentity } from '../src/adapters/cli/codex-app-turn.js';
import { normalizeFinalUsage } from '../src/services/codex-app-runner-protocol.js';
import { bridgePostText } from '../src/services/bridge-fallback-gate.js';
import { runnerFinalOutcome, appRunnerSilenceDisposition } from '../src/services/runner-final-outcome.js';
import { isNativeGatewayCoreProcess } from '../src/core/runtime-mode.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { MinimaxFinalReceiver, writeMinimaxFinal } from '../src/services/minimax-final-control.js';
import { RunnerControlDecoder, RunnerControlWriter } from '../src/adapters/cli/runner-control-channel.js';
import { normalizeDshCotMarker } from '../src/services/dsh-cot.js';
import {
  AtomcodeCotCollector,
  batchAtomcodeCotEntries,
  messageIdentityKey,
  normalizeAtomcodeCotMarker,
} from '../src/services/atomcode-cot.js';
import { COT_SUBJECT_MAX_CHARS } from '../src/services/cot-subject.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

describe('AtomcodeCotCollector', () => {
  it('coalesces streaming thinking, preserves interim narration before tool calls, and never leaks final reply text', () => {
    const collector = new AtomcodeCotCollector();
    const emitted = [
      ...collector.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: '先确认' } }),
      ...collector.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: '目标文件。' } }),
      ...collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '我先读取' } }),
      ...collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '配置。' } }),
      ...collector.observe({
        sessionUpdate: 'tool_call',
        toolCallId: 'call_1',
        title: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { file_path: 'src/app.ts' },
      }),
      // Non-terminal update must not settle the tool call prematurely.
      ...collector.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_1',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'partial' } }],
      }),
      ...collector.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'line1\nline2' } }],
      }),
      // Duplicate terminal update for an already-settled toolCallId is ignored.
      ...collector.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'duplicate' } }],
      }),
      ...collector.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 'm2', content: { type: 'text', text: '结论清晰' } }),
      ...collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '这是最终回复，不应进入 CoT' } }),
      ...collector.flush(),
    ];

    expect(emitted).toEqual([
      { kind: 'thinking', text: '先确认目标文件。' },
      { kind: 'text', text: '我先读取配置。' },
      { kind: 'tool_call', id: 'call_1', name: 'read_file', args: '{"file_path":"src/app.ts"}', subject: 'src/app.ts' },
      { kind: 'tool_result', id: 'call_1', result: 'line1\nline2' },
      { kind: 'thinking', text: '结论清晰' },
    ]);
  });

  it('extracts surrogate-safe tool subject before truncating long arguments and falls back to rawOutput or failed label', () => {
    const collector = new AtomcodeCotCollector();
    const bigContent = 'x'.repeat(1_000);
    const callEntries = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_write',
      title: 'write_file',
      status: 'in_progress',
      rawInput: { content: bigContent, file_path: '/workspace/demo.ts' },
    });
    expect(callEntries).toHaveLength(1);
    expect(callEntries[0]).toMatchObject({
      kind: 'tool_call',
      id: 'call_write',
      name: 'write_file',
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
      title: 'bash',
      status: 'in_progress',
      rawInput: { command: `${'a'.repeat(COT_SUBJECT_MAX_CHARS - 1)}😀` },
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
    const collector = new AtomcodeCotCollector();
    // Malformed tool_call must NOT drain buffered assistant text into CoT.
    expect(collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'final candidate' } })).toEqual([]);
    expect(collector.observe({ sessionUpdate: 'tool_call', toolCallId: '   ', title: 'bash' })).toEqual([]);

    // Duplicate in-flight tool_call is deduped; sequential reuse after completion works cleanly.
    const first = collector.observe({ sessionUpdate: 'tool_call', toolCallId: 'dup_id', title: 'bash', status: 'in_progress', rawInput: { command: 'one' } });
    expect(first.map(e => e.kind)).toEqual(['text', 'tool_call']);
    expect(collector.observe({ sessionUpdate: 'tool_call', toolCallId: 'dup_id', title: 'bash', status: 'in_progress', rawInput: { command: 'one' } })).toEqual([]);
    expect(collector.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'dup_id', status: 'completed', content: [{ type: 'text', text: 'r1' }] }))
      .toEqual([{ kind: 'tool_result', id: 'dup_id', result: 'r1' }]);

    const reused = collector.observe({ sessionUpdate: 'tool_call', toolCallId: 'dup_id', title: 'bash', status: 'in_progress', rawInput: { command: 'two' } });
    expect(reused).toEqual([{ kind: 'tool_call', id: 'dup_id', name: 'bash', args: '{"command":"two"}', subject: 'two' }]);
    expect(collector.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'dup_id', status: 'completed', content: [{ type: 'text', text: 'r2' }] }))
      .toEqual([{ kind: 'tool_result', id: 'dup_id', result: 'r2' }]);

    // Single-shot terminal tool_call emits both start and result immediately.
    const singleShot = collector.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'instant_1',
      title: 'read_file',
      status: 'completed',
      rawInput: { file_path: 'a.ts' },
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
    });
    expect(singleShot).toEqual([
      { kind: 'tool_call', id: 'instant_1', name: 'read_file', args: '{"file_path":"a.ts"}', subject: 'a.ts' },
      { kind: 'tool_result', id: 'instant_1', result: 'ok' },
    ]);

    // Unclosed tool_call is settled on flush() so it never spins forever.
    collector.observe({ sessionUpdate: 'tool_call', toolCallId: 'unclosed_1', title: 'bash', status: 'in_progress' });
    expect(collector.flush()).toEqual([{ kind: 'tool_result', id: 'unclosed_1', result: '' }]);
  });

  it('uses the latest cached tool output only for omitted terminal fields, including terminal tool_call frames', () => {
    const collector = new AtomcodeCotCollector();
    const start = (id: string) => collector.observe({
      sessionUpdate: 'tool_call', toolCallId: id, title: 'bash', status: 'in_progress',
    });
    const update = (id: string, value: Record<string, unknown>) => collector.observe({
      sessionUpdate: 'tool_call_update', toolCallId: id, ...value,
    });

    start('cached_content');
    // ACP content is replacement state, not a sequence of deltas to concatenate.
    update('cached_content', {
      status: 'in_progress', content: [{ type: 'text', text: 'stale' }],
    });
    update('cached_content', {
      status: 'in_progress', content: [{ type: 'text', text: 'latest-output' }],
    });
    expect(update('cached_content', { status: 'completed' })).toEqual([
      { kind: 'tool_result', id: 'cached_content', result: 'latest-output' },
    ]);

    // Sequential reuse remains valid; a terminal frame's own content wins over cache.
    start('cached_content');
    update('cached_content', {
      status: 'in_progress', content: [{ type: 'text', text: 'stale-again' }],
    });
    expect(update('cached_content', {
      status: 'completed', content: [{ type: 'text', text: 'terminal-output' }],
    })).toEqual([
      { kind: 'tool_result', id: 'cached_content', result: 'terminal-output' },
    ]);

    // An explicit empty replacement must not resurrect cached content.
    start('cached_content');
    update('cached_content', {
      status: 'in_progress', content: [{ type: 'text', text: 'must-be-cleared' }],
    });
    expect(update('cached_content', { status: 'completed', content: [] })).toEqual([
      { kind: 'tool_result', id: 'cached_content', result: '' },
    ]);

    // rawOutput uses the same fallback, and an active call may settle via tool_call.
    start('cached_raw_output');
    update('cached_raw_output', {
      status: 'in_progress', rawOutput: { stdout: 'cached-raw-output' },
    });
    expect(collector.observe({
      sessionUpdate: 'tool_call', toolCallId: 'cached_raw_output', title: 'bash', status: 'completed',
    })).toEqual([
      { kind: 'tool_result', id: 'cached_raw_output', result: '{"stdout":"cached-raw-output"}' },
    ]);
  });

  it('ignores duplicate tool frames before draining final-reply or thought buffers', () => {
    const duplicateStart = new AtomcodeCotCollector();
    duplicateStart.observe({
      sessionUpdate: 'tool_call', toolCallId: 'dup_start', title: 'bash', status: 'in_progress',
    });
    duplicateStart.observe({
      sessionUpdate: 'agent_message_chunk', messageId: 'final-start',
      content: { type: 'text', text: '最终答复不得进入 CoT' },
    });
    duplicateStart.observe({
      sessionUpdate: 'agent_thought_chunk', messageId: 'thought-start',
      content: { type: 'text', text: '保留中的思考' },
    });
    expect(duplicateStart.observe({
      sessionUpdate: 'tool_call', toolCallId: 'dup_start', title: 'bash', status: 'in_progress',
    })).toEqual([]);
    // The duplicate emitted nothing and preserved the thought for the normal flush;
    // the final assistant message is still discarded rather than released into CoT.
    expect(duplicateStart.flush()).toEqual([
      { kind: 'thinking', text: '保留中的思考' },
      { kind: 'tool_result', id: 'dup_start', result: '' },
    ]);

    const duplicateTerminal = new AtomcodeCotCollector();
    duplicateTerminal.observe({
      sessionUpdate: 'tool_call', toolCallId: 'dup_terminal', title: 'bash', status: 'in_progress',
    });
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
      sessionUpdate: 'tool_call', toolCallId: 'dup_terminal', title: 'bash', status: 'completed',
    })).toEqual([]);
    expect(duplicateTerminal.observe({
      sessionUpdate: 'tool_call_update', toolCallId: 'dup_terminal', status: 'completed',
    })).toEqual([]);
    expect(duplicateTerminal.flush()).toEqual([
      { kind: 'thinking', text: '终态后的思考' },
    ]);
  });

  it('bounds oversized toolCallIds consistently and drains large thinking chunks in a loop', () => {
    const collector = new AtomcodeCotCollector();
    const hugeId = 'id-'.repeat(300);
    const call = collector.observe({ sessionUpdate: 'tool_call', toolCallId: hugeId, title: 'bash', status: 'in_progress' });
    const res = collector.observe({ sessionUpdate: 'tool_call_update', toolCallId: hugeId, status: 'completed', content: [{ type: 'text', text: 'ok' }] });
    expect(call).toHaveLength(1);
    expect(res).toHaveLength(1);
    if (call[0]?.kind === 'tool_call' && res[0]?.kind === 'tool_result') {
      expect(call[0].id.length).toBeLessThanOrEqual(512);
      expect(res[0].id).toBe(call[0].id);
    }
    expect(normalizeAtomcodeCotMarker('atomcode', { entries: [...call, ...res] })?.entries).toEqual([...call, ...res]);

    // A single large thinking chunk with multiple paragraphs drains all complete segments immediately.
    const multiPara = collector.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: '第一段。\n第二段。\n第三段。\n' },
    });
    expect(multiPara).toEqual([{ kind: 'thinking', text: '第一段。\n第二段。\n第三段。' }]);
  });

  it('preserves multi-messageId interim narration, wire order across thought/plan, empty deltas, and >16k pending thoughts', () => {
    // Boundary 1a: m1 followed by m2 before tool_call must preserve BOTH segments in order.
    const multiMsg = new AtomcodeCotCollector();
    expect(multiMsg.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '先检查配置' } })).toEqual([]);
    expect(multiMsg.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '再运行测试' } })).toEqual([]);
    const afterCall = multiMsg.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_order_1', title: 'bash', status: 'in_progress' });
    expect(afterCall).toEqual([
      { kind: 'text', text: '先检查配置' },
      { kind: 'text', text: '再运行测试' },
      { kind: 'tool_call', id: 'tc_order_1', name: 'bash', args: '' },
    ]);

    // Without a subsequent tool_call, flush() still discards all buffered assistant messages.
    const noTool = new AtomcodeCotCollector();
    noTool.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '不该泄漏1' } });
    noTool.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '不该泄漏2' } });
    expect(noTool.flush()).toEqual([]);

    // Boundary 1b: message -> thought (with punctuation) -> plan -> tool_call keeps exact wire order.
    const msgBeforeThoughtAndPlan = new AtomcodeCotCollector();
    expect(msgBeforeThoughtAndPlan.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '旁白先行' } })).toEqual([]);
    expect(msgBeforeThoughtAndPlan.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: '随后思考。' } })).toEqual([]);
    expect(msgBeforeThoughtAndPlan.observe({
      sessionUpdate: 'plan',
      entries: [{ content: '核对顺序', priority: 'low', status: 'in_progress' }],
    })).toEqual([]);
    expect(msgBeforeThoughtAndPlan.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: '计划后补充' } })).toEqual([]);
    expect(msgBeforeThoughtAndPlan.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_order_2', title: 'bash', status: 'in_progress' })).toEqual([
      { kind: 'text', text: '旁白先行' },
      { kind: 'thinking', text: '随后思考。' },
      { kind: 'thinking', text: '计划进度：\n- [~] 核对顺序' },
      { kind: 'thinking', text: '计划后补充' },
      { kind: 'tool_call', id: 'tc_order_2', name: 'bash', args: '' },
    ]);

    // Same message -> thought -> plan sequence WITHOUT tool_call drops text and preserves thought -> plan order on flush().
    const flushOrder = new AtomcodeCotCollector();
    flushOrder.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '最终答复' } });
    flushOrder.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: '先思考' } });
    flushOrder.observe({ sessionUpdate: 'plan', entries: [{ content: '后计划', priority: 'low', status: 'completed' }] });
    expect(flushOrder.flush()).toEqual([
      { kind: 'thinking', text: '先思考' },
      { kind: 'thinking', text: '计划进度：\n- [x] 后计划' },
    ]);

    // Empty deltas neither freeze live thought streaming nor split same-messageId narration.
    const emptyDeltas = new AtomcodeCotCollector();
    expect(emptyDeltas.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm0', content: { type: 'text', text: '' } })).toEqual([]);
    expect(emptyDeltas.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't0', content: { type: 'text', text: '实时思考。' } })).toEqual([
      { kind: 'thinking', text: '实时思考。' },
    ]);
    emptyDeltas.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '前半句' } });
    emptyDeltas.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: '' } });
    emptyDeltas.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '后半句' } });
    expect(emptyDeltas.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_empty', title: 'bash', status: 'in_progress' })).toEqual([
      { kind: 'text', text: '前半句后半句' },
      { kind: 'tool_call', id: 'tc_empty', name: 'bash', args: '' },
    ]);

    // Whitespace-only messages do not defer live thoughts, but meaningful whitespace
    // still joins an existing same-message text segment.
    const whitespace = new AtomcodeCotCollector();
    expect(whitespace.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm0', content: { type: 'text', text: ' \n\t' } })).toEqual([]);
    expect(whitespace.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't0', content: { type: 'text', text: '实时思考。' } })).toEqual([
      { kind: 'thinking', text: '实时思考。' },
    ]);
    whitespace.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '前半句' } });
    whitespace.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: ' ' } });
    whitespace.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '后半句' } });
    expect(whitespace.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_whitespace', title: 'bash', status: 'in_progress' })).toEqual([
      { kind: 'text', text: '前半句 后半句' },
      { kind: 'tool_call', id: 'tc_whitespace', name: 'bash', args: '' },
    ]);

    // ID-less thought delta retains tail messageId so a later different messageId stays separate;
    // a 32 KB unpunctuated pending thought splits into <=2 segments without evicting interim text.
    const pendingLarge = new AtomcodeCotCollector();
    pendingLarge.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: `${'m'.repeat(16_005)}` } });
    pendingLarge.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: 'T1_A' } });
    pendingLarge.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'T1_B' } });
    pendingLarge.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 't2', content: { type: 'text', text: 'a'.repeat(32_000) } });
    const drainedLarge = pendingLarge.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_big_pending', title: 'bash', status: 'in_progress' });
    expect(drainedLarge.map(e => e.kind)).toEqual(['text', 'thinking', 'thinking', 'thinking', 'tool_call']);
    expect(drainedLarge[0]).toEqual({ kind: 'text', text: `${'m'.repeat(16_000)}…` });
    expect(drainedLarge[1]).toEqual({ kind: 'thinking', text: 'T1_AT1_B' });
    expect(drainedLarge[2]).toEqual({ kind: 'thinking', text: 'a'.repeat(16_000) });
    expect(drainedLarge[3]).toEqual({ kind: 'thinking', text: 'a'.repeat(16_000) });
  });

  it('keeps long messageId identity stable without merging distinct same-prefix IDs', () => {
    const collector = new AtomcodeCotCollector();
    const prefix = 'm'.repeat(20_000);
    const idA = `${prefix}A`;
    const idB = `${prefix}B`;
    collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: idA, content: { type: 'text', text: '第一段' } });
    collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: idA, content: { type: 'text', text: '续写' } });
    collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: idB, content: { type: 'text', text: '第二段' } });
    expect(collector.observe({ sessionUpdate: 'tool_call', toolCallId: 'long_message_ids', title: 'bash', status: 'in_progress' })).toEqual([
      { kind: 'text', text: '第一段续写' },
      { kind: 'text', text: '第二段' },
      { kind: 'tool_call', id: 'long_message_ids', name: 'bash', args: '' },
    ]);
  });

  it('bounds retained messageId keys regardless of input length while preserving identity semantics', () => {
    expect(messageIdentityKey(undefined)).toBeUndefined();
    expect(messageIdentityKey(42)).toBeUndefined();
    expect(messageIdentityKey('')).toBeUndefined();

    // Short ids keep a stable, distinct identity (concrete internal encoding not asserted).
    const shortA = messageIdentityKey('m-1');
    const shortB = messageIdentityKey('m-2');
    expect(shortA).toBeDefined();
    expect(shortA).toBe(messageIdentityKey('m-1'));
    expect(shortA).not.toBe(shortB);

    // Oversized ids collapse to a bounded key strictly shorter than the raw input,
    // whose length is fixed rather than growing with input size.
    const hugeA = `${'m'.repeat(100_000)}A`;
    const hugeB = `${'m'.repeat(100_000)}B`;
    const hugeC = `${'m'.repeat(200_000)}A`;
    const keyA = messageIdentityKey(hugeA);
    const keyB = messageIdentityKey(hugeB);
    const keyC = messageIdentityKey(hugeC);
    expect(keyA).toBeDefined();
    expect(keyA!.length).toBeLessThan(hugeA.length);
    expect(keyB!.length).toBe(keyA!.length);
    expect(keyC!.length).toBe(keyA!.length);
    // Different inputs never share a key; the same input always maps back to the same key.
    expect(keyA).not.toBe(keyB);
    expect(keyA).toBe(messageIdentityKey(hugeA));
    // Namespace alias safety: feeding a produced key back in must not return itself,
    // so a collapsed identity can never alias a raw messageId.
    expect(messageIdentityKey(keyA!)).not.toBe(keyA);
  });

  it('splits large thinking chunks on natural boundaries before capping in O(N) without packetization drift', () => {
    const partA = `${'a'.repeat(15_999)}\n`;
    const partB = 'b'.repeat(1_000);

    const singleFrame = new AtomcodeCotCollector();
    const fromOne = [
      ...singleFrame.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: partA + partB } }),
      ...singleFrame.flush(),
    ];

    const twoFrames = new AtomcodeCotCollector();
    const fromTwo = [
      ...twoFrames.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: partA } }),
      ...twoFrames.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: partB } }),
      ...twoFrames.flush(),
    ];

    expect(fromOne).toEqual(fromTwo);
    expect(fromOne[0]).toEqual({ kind: 'thinking', text: 'a'.repeat(15_999) });
    const joinedB = fromOne.slice(1).map(e => (e.kind === 'thinking' ? e.text : '')).join('');
    expect(joinedB).toBe(partB);
    for (const batch of batchAtomcodeCotEntries(fromOne)) {
      expect(normalizeAtomcodeCotMarker('atomcode', { entries: batch })?.entries).toEqual(batch);
    }

    // Two 10k paragraphs in a single 20k frame must emit both intact without truncating the second.
    const twoParas = new AtomcodeCotCollector();
    const emittedParas = twoParas.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: `${'x'.repeat(10_000)}\n${'y'.repeat(10_000)}\n` },
    });
    expect(emittedParas).toEqual([
      { kind: 'thinking', text: 'x'.repeat(10_000) },
      { kind: 'thinking', text: 'y'.repeat(10_000) },
    ]);

    // Large unpunctuated chunk with a surrogate pair straddling the 16k limit splits near 16k (not 240 chars) without splitting the surrogate.
    const unpunctuated = new AtomcodeCotCollector();
    const raw = `${'z'.repeat(15_999)}😀${'w'.repeat(1_000)}`;
    const emittedBig = [
      ...unpunctuated.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: raw } }),
      ...unpunctuated.flush(),
    ];
    expect(emittedBig[0]).toEqual({ kind: 'thinking', text: 'z'.repeat(15_999) });
    const joinedRest = emittedBig.slice(1).map(e => (e.kind === 'thinking' ? e.text : '')).join('');
    expect(joinedRest).toBe(`😀${'w'.repeat(1_000)}`);
    expect(emittedBig.length).toBeLessThanOrEqual(8);
  });

  it('injects a deterministic hash suffix for oversized toolCallIds while keeping exact 512-char IDs verbatim', () => {
    const collector = new AtomcodeCotCollector();
    const exact512 = 'E'.repeat(512);
    const exactCall = collector.observe({ sessionUpdate: 'tool_call', toolCallId: exact512, title: 'bash', status: 'in_progress' });
    expect(exactCall[0]?.kind).toBe('tool_call');
    expect((exactCall[0] as Extract<typeof exactCall[number], { kind: 'tool_call' }>).id).toBe(exact512);

    const idA = `${'A'.repeat(512)}X`;
    const idB = `${'A'.repeat(512)}Y`;
    const callA = collector.observe({ sessionUpdate: 'tool_call', toolCallId: idA, title: 'bash', status: 'in_progress' });
    const callB = collector.observe({ sessionUpdate: 'tool_call', toolCallId: idB, title: 'read_file', status: 'in_progress' });
    const resB = collector.observe({ sessionUpdate: 'tool_call_update', toolCallId: idB, status: 'completed', content: [{ type: 'text', text: 'result-B' }] });
    const resA = collector.observe({ sessionUpdate: 'tool_call_update', toolCallId: idA, status: 'completed', content: [{ type: 'text', text: 'result-A' }] });

    expect(callA).toHaveLength(1);
    expect(callB).toHaveLength(1);
    expect(resB).toHaveLength(1);
    expect(resA).toHaveLength(1);
    expect(callA[0]?.kind).toBe('tool_call');
    expect(callB[0]?.kind).toBe('tool_call');
    expect(resA[0]?.kind).toBe('tool_result');
    expect(resB[0]?.kind).toBe('tool_result');
    const aCall = callA[0] as Extract<typeof callA[number], { kind: 'tool_call' }>;
    const bCall = callB[0] as Extract<typeof callB[number], { kind: 'tool_call' }>;
    const aRes = resA[0] as Extract<typeof resA[number], { kind: 'tool_result' }>;
    const bRes = resB[0] as Extract<typeof resB[number], { kind: 'tool_result' }>;
    expect(aCall.id.length).toBeLessThanOrEqual(512);
    expect(bCall.id.length).toBeLessThanOrEqual(512);
    expect(aCall.id).not.toBe(bCall.id);
    expect(aRes.id).toBe(aCall.id);
    expect(bRes.id).toBe(bCall.id);
    expect(aRes.result).toBe('result-A');
    expect(bRes.result).toBe('result-B');

    // Surrogate pair straddling the 495-char hashed-prefix boundary must never produce a lone high surrogate.
    const emojiId = `${'a'.repeat(494)}😀${'b'.repeat(30)}`;
    const emojiCall = collector.observe({ sessionUpdate: 'tool_call', toolCallId: emojiId, title: 'bash', status: 'in_progress' });
    expect(emojiCall[0]?.kind).toBe('tool_call');
    const emojiNormId = (emojiCall[0] as Extract<typeof emojiCall[number], { kind: 'tool_call' }>).id;
    expect(emojiNormId.length).toBeLessThanOrEqual(512);
    const tildeIdx = emojiNormId.lastIndexOf('~');
    expect(tildeIdx).toBe(494);
    const beforeTilde = emojiNormId.charCodeAt(tildeIdx - 1);
    expect(beforeTilde < 0xd800 || beforeTilde > 0xdbff).toBe(true);

    const all = [...exactCall, ...callA, ...callB, ...resB, ...resA, ...emojiCall];
    expect(normalizeAtomcodeCotMarker('atomcode', { entries: all })?.entries).toEqual(all);
  });

  it('disambiguates different raw tool IDs when either occupies the other normalized ID', () => {
    const longId = `${'A'.repeat(512)}X`;
    const normalizedId = new AtomcodeCotCollector().observe({
      sessionUpdate: 'tool_call', toolCallId: longId, title: 'bash', status: 'in_progress',
    })[0];
    expect(normalizedId?.kind).toBe('tool_call');
    if (normalizedId?.kind !== 'tool_call') return;

    for (const [rawA, rawB] of [[longId, normalizedId.id], [normalizedId.id, longId]]) {
      const collector = new AtomcodeCotCollector();
      const callA = collector.observe({ sessionUpdate: 'tool_call', toolCallId: rawA, title: 'bash', status: 'in_progress' });
      const callB = collector.observe({ sessionUpdate: 'tool_call', toolCallId: rawB, title: 'read_file', status: 'in_progress' });
      expect(callA[0]?.kind).toBe('tool_call');
      expect(callB[0]?.kind).toBe('tool_call');
      if (callA[0]?.kind !== 'tool_call' || callB[0]?.kind !== 'tool_call') continue;
      expect(callA[0].id).not.toBe(callB[0].id);

      const resultB = collector.observe({
        sessionUpdate: 'tool_call_update', toolCallId: rawB, status: 'completed', content: [{ type: 'text', text: 'result-B' }],
      });
      const resultA = collector.observe({
        sessionUpdate: 'tool_call_update', toolCallId: rawA, status: 'completed', content: [{ type: 'text', text: 'result-A' }],
      });
      expect(resultB).toEqual([{ kind: 'tool_result', id: callB[0].id, result: 'result-B' }]);
      expect(resultA).toEqual([{ kind: 'tool_result', id: callA[0].id, result: 'result-A' }]);
      const entries = [...callA, ...callB, ...resultB, ...resultA];
      expect(normalizeAtomcodeCotMarker('atomcode', { entries })?.entries).toEqual(entries);
    }
  });

  it('never releases buffered assistant text on a duplicate start or terminal frame of an already-active tool', () => {
    // A tool starts, then an assistant message arrives while the tool is active.
    // Neither a repeated in_progress frame nor a terminal tool_call frame for that
    // same active id proves the message is interim narration — only a genuinely new
    // tool id does. Buffered text must survive both and be dropped only by flush().
    const collector = new AtomcodeCotCollector();
    expect(collector.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', status: 'in_progress' })).toEqual([
      { kind: 'tool_call', id: 't1', name: 'bash', args: '' },
    ]);
    collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '工具期间到达的最终答复' } });

    // Duplicate in_progress start of the active id is ignored and releases nothing.
    expect(collector.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', status: 'in_progress' })).toEqual([]);

    // A terminal tool_call frame settles the tool but still must not drain buffered text.
    expect(collector.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', status: 'completed' })).toEqual([
      { kind: 'tool_result', id: 't1', result: '' },
    ]);

    // flush() discards the buffered assistant message: no kind:text entry ever leaks into CoT.
    expect(collector.flush()).toEqual([]);
  });

  it('emits pending thinking and plan before terminal results while retaining text for a new tool or flush', () => {
    for (const sessionUpdate of ['tool_call', 'tool_call_update'] as const) {
      const collector = new AtomcodeCotCollector();
      collector.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', status: 'in_progress' });
      collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '候选答复' } });
      collector.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 'thought1', content: { type: 'text', text: '检查工具输出' } });
      collector.observe({ sessionUpdate: 'plan', entries: [{ content: '核对结果', status: 'in_progress' }] });
      expect(collector.observe({
        sessionUpdate, toolCallId: 't1', title: 'bash', status: 'completed', content: [{ type: 'text', text: 'done' }],
      })).toEqual([
        { kind: 'thinking', text: '检查工具输出' },
        { kind: 'thinking', text: '计划进度：\n- [~] 核对结果' },
        { kind: 'tool_result', id: 't1', result: 'done' },
      ]);
      expect(collector.flush()).toEqual([]);
    }

    const collector = new AtomcodeCotCollector();
    collector.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', status: 'in_progress' });
    collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '继续检查另一项' } });
    collector.observe({ sessionUpdate: 'agent_thought_chunk', messageId: 'thought1', content: { type: 'text', text: '第一个工具已结束' } });
    collector.observe({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
    expect(collector.observe({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'read_file', status: 'in_progress' })).toEqual([
      { kind: 'text', text: '继续检查另一项' },
      { kind: 'tool_call', id: 't2', name: 'read_file', args: '' },
    ]);
  });

  it('bounds pre-tool buffering by evicting the oldest segments and preserving a contiguous latest suffix', () => {
    const collector = new AtomcodeCotCollector();
    const total = 70;
    for (let i = 0; i < total; i++) {
      collector.observe({ sessionUpdate: 'agent_message_chunk', messageId: `m${i}`, content: { type: 'text', text: `旁白${i}` } });
    }
    const drained = collector.observe({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', status: 'in_progress' });
    const texts = drained.filter(entry => entry.kind === 'text');
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.length).toBeLessThan(total);
    expect(texts.map(entry => entry.text)).toEqual(
      Array.from({ length: texts.length }, (_, index) => `旁白${total - texts.length + index}`),
    );
    expect(drained.at(-1)).toEqual({ kind: 'tool_call', id: 't1', name: 'bash', args: '' });
  });

  it('formats plan updates as deduplicated checklist thinking entries and ignores unrelated updates', () => {
    const collector = new AtomcodeCotCollector();
    const planUpdate = {
      sessionUpdate: 'plan',
      entries: [
        { content: '读取源码', priority: 'low', status: 'completed' },
        { content: '补充单测', priority: 'low', status: 'in_progress' },
        { content: '真机回归', priority: 'low', status: 'pending' },
      ],
    };
    expect(collector.observe(planUpdate)).toEqual([
      { kind: 'thinking', text: '计划进度：\n- [x] 读取源码\n- [~] 补充单测\n- [ ] 真机回归' },
    ]);
    expect(collector.observe(planUpdate)).toEqual([]);
    expect(collector.observe(null)).toEqual([]);
    expect(collector.observe({ sessionUpdate: 'usage_update', used: 100, size: 1000 })).toEqual([]);
  });

  it('batches entries by both count and 256 KB UTF-8 byte cap so every batch passes normalizeAtomcodeCotMarker', () => {
    // Count-based split (40 -> 32 + 8).
    const smallEntries = Array.from({ length: 40 }, (_, i) => ({
      kind: 'thinking' as const,
      text: `步骤 ${i + 1}`,
    }));
    const countBatches = batchAtomcodeCotEntries(smallEntries);
    expect(countBatches).toHaveLength(2);
    expect(countBatches[0]).toHaveLength(32);
    expect(countBatches[1]).toHaveLength(8);

    // UTF-8 byte-based split (each 16k CJK entry is ~48 KB UTF-8, so 6 entries exceed 256 KB).
    const bigEntry = { kind: 'thinking' as const, text: '想'.repeat(16_000) };
    const byteBatches = batchAtomcodeCotEntries(Array.from({ length: 7 }, () => bigEntry));
    expect(byteBatches.length).toBeGreaterThanOrEqual(2);
    for (const batch of byteBatches) {
      const payload = { entries: batch, turnId: 'om_turn_1', dispatchAttempt: 1 };
      expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBeLessThanOrEqual(256 * 1024);
      expect(normalizeAtomcodeCotMarker('atomcode', payload)?.entries).toEqual(batch);
    }
  });
});

describe('normalizeAtomcodeCotMarker', () => {
  const thinking = { kind: 'thinking', text: '检查测试结果' };
  const call = { kind: 'tool_call', id: 'tc1', name: 'bash', args: '{"command":"ls"}', subject: 'ls' };
  const result = { kind: 'tool_result', id: 'tc1', result: 'ok' };

  it('accepts valid atomcode frames with optional turnId/dispatchAttempt and rejects other CLIs', () => {
    const entries = [thinking, call, result];
    const normalized = normalizeAtomcodeCotMarker('atomcode', { entries, turnId: 'om_1', dispatchAttempt: 2 });
    expect(normalized).toEqual({ entries, turnId: 'om_1', dispatchAttempt: 2 });
    expect(normalized!.entries).not.toBe(entries);
    expect(normalized!.entries[0]).not.toBe(thinking);

    for (const other of [undefined, 'dsh', 'codex-app', 'minimax', 'claude-code']) {
      expect(normalizeAtomcodeCotMarker(other, { entries: [thinking] })).toBeUndefined();
    }
  });

  it('rejects malformed envelopes, oversized UTF-8 payloads, extra keys, and out-of-bounds fields fail-closed', () => {
    const bigEntry = { kind: 'thinking', text: '想'.repeat(16_000) };
    const over256k = Array.from({ length: 6 }, () => bigEntry);
    const invalidPayloads = [
      null,
      {},
      { entries: [] },
      { entries: [thinking], extraKey: true },
      { entries: [thinking], turnId: '' },
      { entries: [thinking], turnId: 't'.repeat(257) },
      { entries: [thinking], dispatchAttempt: -1 },
      { entries: [thinking], dispatchAttempt: 1.5 },
      Object.create({ entries: [thinking] }),
      { entries: [{ kind: 'thinking', text: '   ' }] },
      { entries: [{ ...call, id: 'x'.repeat(513) }] },
      { entries: [{ ...call, extra: true }] },
      { entries: [{ ...call, subject: 'x'.repeat(COT_SUBJECT_MAX_CHARS + 2) }] },
      { entries: [{ ...result, id: 'x'.repeat(513) }] },
      { entries: [{ ...result, result: 123 }] },
      { entries: [{ kind: 'unknown', text: 'x' }] },
      { entries: over256k },
    ];
    for (const payload of invalidPayloads) {
      expect(normalizeAtomcodeCotMarker('atomcode', payload)).toBeUndefined();
    }
  });
});

describe('worker atomcode cot attribution, OSC dispatch, and pre-final flush', () => {
  const entries = [{ kind: 'thinking', text: '先确认命令' }];

  function makeWorker(cliId = 'atomcode') {
    const order: string[] = [];
    const send = vi.fn((msg: { type: string }) => { order.push(`send:${msg.type}`); });
    const flushThinkingUpdate = vi.fn(() => { order.push('flushThinkingUpdate'); });
    const emittedTurnTerminals = new TurnTerminalDeduper();
    const scope = {
      sessionId: 'sess-1',
      lastInitConfig: { cliId },
      normalizeDshCotMarker,
      normalizeAtomcodeCotMarker,
      isCodexAppCliId,
      normalizeFinalUsage,
      resolveCodexAppFinalTurnIdentity,
      bridgePostText,
      runnerFinalOutcome,
      appRunnerSilenceDisposition,
      isNativeGatewayCoreProcess,
      inflightInputs: new InflightInputTracker(),
      emittedTurnTerminals,
      currentBotmuxTurnId: 'om_turn_1' as string | null,
      currentBotmuxDispatchAttempt: 1,
      thinkingTurn: { turnId: 'om_turn_1', dispatchAttempt: 1 },
      flushThinkingUpdate,
      observeCotEntries: vi.fn(),
      rejectCodexAppControlMarker: vi.fn(),
      send,
      emitTurnTerminal: vi.fn(() => { order.push('emitTurnTerminal'); }),
      log: vi.fn(),
      cliName: () => cliId,
    };
    return {
      scope,
      order,
      emittedTurnTerminals,
      marker: loadWorkerFunction<(kind: string, payload: Record<string, unknown>) => Promise<boolean>>(
        'handleTrustedCodexAppMarker',
        scope,
      ),
    };
  }

  it('attributes matching atomcode cot frames and drops mismatched turnId/attempt or already-terminated turns', async () => {
    const worker = makeWorker('atomcode');
    expect(await worker.marker('cot', { entries, turnId: 'om_turn_1', dispatchAttempt: 1 })).toBe(true);
    expect(worker.scope.observeCotEntries).toHaveBeenCalledWith(entries, { turnId: 'om_turn_1', dispatchAttempt: 1 });

    // Stale turnId or dispatchAttempt is dropped cleanly without leaking into the active turn.
    worker.scope.observeCotEntries.mockClear();
    expect(await worker.marker('cot', { entries, turnId: 'om_old_turn', dispatchAttempt: 1 })).toBe(true);
    expect(await worker.marker('cot', { entries, turnId: 'om_turn_1', dispatchAttempt: 0 })).toBe(true);
    expect(worker.scope.observeCotEntries).not.toHaveBeenCalled();

    // Already-terminated turn (e.g. preemption cancel grace) drops late CoT frames.
    worker.emittedTurnTerminals.claim('sess-1', 'om_turn_1', 1, 'cancelled');
    expect(await worker.marker('cot', { entries, turnId: 'om_turn_1', dispatchAttempt: 1 })).toBe(true);
    expect(worker.scope.observeCotEntries).not.toHaveBeenCalled();

    // Malformed frame is consumed and logged without rejecting a Codex App record.
    expect(await worker.marker('cot', { entries: [] })).toBe(true);
    expect(worker.scope.log).toHaveBeenCalled();
    expect(worker.scope.rejectCodexAppControlMarker).not.toHaveBeenCalled();
  });

  it('flushes AtomCode thinking_update before sending final_output and leaves other CLIs untouched', async () => {
    const ac = makeWorker('atomcode');
    expect(await ac.marker('final', { content: '完成', turnId: 'om_turn_1', dispatchAttempt: 1 })).toBe(true);
    expect(ac.scope.flushThinkingUpdate).toHaveBeenCalledWith(true);
    expect(ac.order).toEqual(['flushThinkingUpdate', 'send:final_output', 'emitTurnTerminal']);

    // Cancelled AtomCode turn does not flush before final_output (no final_output sent).
    const cancelled = makeWorker('atomcode');
    expect(await cancelled.marker('final', { content: '已中断', errorCode: 'cancelled', turnId: 'om_turn_1', dispatchAttempt: 1 })).toBe(true);
    expect(cancelled.scope.flushThinkingUpdate).not.toHaveBeenCalled();

    // Non-AtomCode CLIs (minimax, dsh) keep their original final ordering unchanged.
    for (const otherCli of ['minimax', 'dsh']) {
      const other = makeWorker(otherCli);
      expect(await other.marker('final', { content: '完成', turnId: 'om_turn_1', dispatchAttempt: 1 })).toBe(true);
      expect(other.scope.flushThinkingUpdate).not.toHaveBeenCalled();
      expect(other.order).toEqual(['send:final_output', 'emitTurnTerminal']);
    }
  });

  it('routes cot frames cleanly alongside MinimaxFinalReceiver for both inline and chunked finals over OSC', async () => {
    const observedCot: unknown[] = [];
    const deliveredFinals: Array<Record<string, unknown>> = [];
    const receiver = new MinimaxFinalReceiver(payload => { deliveredFinals.push(payload); });
    const decoder = new RunnerControlDecoder();
    let stream = '';
    const writer = new RunnerControlWriter(chunk => { stream += chunk; });

    // Emit a CoT marker followed by a large (>3 MB) chunked final over the same OSC stream.
    writer.marker('cot', { entries, turnId: 'om_turn_1', dispatchAttempt: 1 });
    writeMinimaxFinal(writer, { content: 'A'.repeat(3_500_000), turnId: 'om_turn_1', dispatchAttempt: 1 });

    decoder.push(stream, true, body => {
      const sep = body.indexOf(':');
      const kind = body.slice(0, sep);
      const payload = JSON.parse(Buffer.from(body.slice(sep + 1), 'base64').toString('utf8'));
      if (receiver.accept(kind, payload, { turnId: 'om_turn_1', dispatchAttempt: 1 })) return;
      if (kind === 'cot') {
        const normalized = normalizeAtomcodeCotMarker('atomcode', payload);
        if (normalized) observedCot.push(normalized);
      }
    });

    expect(observedCot).toEqual([{ entries, turnId: 'om_turn_1', dispatchAttempt: 1 }]);
    expect(deliveredFinals).toHaveLength(1);
    expect((deliveredFinals[0].content as string).length).toBe(3_500_000);
  });

  it('keeps codex-app rejection behavior unchanged for unexpected cot markers', async () => {
    const worker = makeWorker('codex-app');
    expect(await worker.marker('cot', { entries })).toBe(false);
    expect(worker.scope.rejectCodexAppControlMarker).toHaveBeenCalled();
  });
});
