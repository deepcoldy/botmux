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
