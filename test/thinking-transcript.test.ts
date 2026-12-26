/**
 * Thinking (CoT) transcript plumbing — unit tests.
 *
 * Covers the worker-side pieces feeding the native CoT message channel:
 *   1. BridgeTurnQueue.ingest observer — thinking events reach the observer
 *      with the attributed turn; history/unattributed events don't; observer
 *      errors never break attribution.
 */
import { describe, it, expect } from 'vitest';

import { ClaudeCotNarrationBuffer, extractCotEntries, type TranscriptEvent } from '../src/services/claude-transcript.js';
import { BridgeTurnQueue, type BridgePendingTurn } from '../src/services/bridge-turn-queue.js';

function user(uuid: string, content: string): TranscriptEvent {
  return { type: 'user', uuid, message: { role: 'user', content } };
}
function thinkingEvent(uuid: string, thinking: string): TranscriptEvent {
  return {
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: [{ type: 'thinking', thinking } as any] },
  };
}
function textEvent(uuid: string, text: string): TranscriptEvent {
  return {
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}

describe('extractCotEntries', () => {
  it('extracts thinking, text and tool_use blocks in content order', () => {
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: 'a1',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'need to list files' } as any,
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } } as any,
          { type: 'text', text: 'visible answer' },
        ],
      },
    };
    // The text block travels too: it is the model's narration, and with
    // extended thinking off it is the ONLY prose the bubble would ever get.
    expect(extractCotEntries(ev)).toEqual([
      { kind: 'thinking', text: 'need to list files' },
      { kind: 'tool_call', id: 'toolu_1', name: 'Bash', args: '{"command":"ls"}', subject: 'ls' },
      { kind: 'text', text: 'visible answer' },
    ]);
  });

  it('extracts tool_result blocks from user events, flattening text-block content', () => {
    const ev: TranscriptEvent = {
      type: 'user',
      uuid: 'u1',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'file-a' }, { type: 'text', text: 'file-b' }] } as any,
        ],
      },
    };
    expect(extractCotEntries(ev)).toEqual([
      { kind: 'tool_result', id: 'toolu_1', result: 'file-a\nfile-b' },
    ]);
  });

  it('carries Claude structured is_error as failed without parsing stdout', () => {
    const ev: TranscriptEvent = {
      type: 'user',
      uuid: 'u1',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'ok', content: 'Error: text that looks like failure' } as any,
          { type: 'tool_result', tool_use_id: 'bad', content: 'exit 1', is_error: true } as any,
        ],
      },
    };
    expect(extractCotEntries(ev)).toEqual([
      { kind: 'tool_result', id: 'ok', result: 'Error: text that looks like failure' },
      { kind: 'tool_result', id: 'bad', result: 'exit 1', failed: true },
    ]);
  });

  it('truncates oversized tool args and results', () => {
    const bigInput = { data: 'x'.repeat(2000) };
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: 'a1',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_1', name: 'Write', input: bigInput } as any,
          { type: 'tool_result', tool_use_id: 'toolu_0', content: 'y'.repeat(2000) } as any,
        ],
      },
    };
    const [call, result] = extractCotEntries(ev) as any[];
    expect(call.args.length).toBeLessThanOrEqual(601);
    expect(call.args.endsWith('…')).toBe(true);
    expect(result.result.length).toBeLessThanOrEqual(801);
    expect(result.result.endsWith('…')).toBe(true);
  });

  it('extracts plain text events as narration entries', () => {
    expect(extractCotEntries(textEvent('a1', 'hi'))).toEqual([{ kind: 'text', text: 'hi' }]);
  });

  it('skips blank text blocks — an empty node would be a gap in the bubble', () => {
    expect(extractCotEntries(textEvent('a1', '   \n  '))).toEqual([]);
  });

  /**
   * `subject` 在 args 截断**之前**从完整 input 上提取：气泡标题是唯一载体，
   * 截断后的 JSON 解析不出长命令 / 大 content 的 Write 路径。
   */
  describe('subject (title carrier) taken before the args cut', () => {
    const toolUse = (name: string, input: unknown): any => extractCotEntries({
      type: 'assistant', uuid: 'a1',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name, input } as any] },
    })[0];

    it('keeps the FULL command even though args are cut at 600 chars', () => {
      const command = `echo ${'x'.repeat(695)}`;
      expect(command.length).toBe(700);
      const call = toolUse('Bash', { command });
      expect(call.args.length).toBe(601); // 600 + '…'
      expect(call.subject).toBe(command);
    });

    it('Write: the path is the subject even when content dwarfs it', () => {
      const call = toolUse('Write', { file_path: '/a/b/module.ts', content: 'x'.repeat(2000) });
      expect(call.args.endsWith('…')).toBe(true);
      expect(call.subject).toBe('/a/b/module.ts');
    });

    it('omits the key entirely when no priority field is present', () => {
      const call = toolUse('TaskUpdate', { taskId: '1', status: 'done' });
      expect(call).toEqual({ kind: 'tool_call', id: 'toolu_1', name: 'TaskUpdate', args: '{"taskId":"1","status":"done"}' });
      expect('subject' in call).toBe(false);
    });

    it('bounds the subject at the transport cap (1000 + ellipsis)', () => {
      const call = toolUse('Bash', { command: 'y'.repeat(1500) });
      expect(call.subject.length).toBe(1001);
      expect(call.subject.endsWith('…')).toBe(true);
      expect(call.subject.startsWith('y'.repeat(1000))).toBe(true);
    });
  });
});

describe('BridgeTurnQueue ingest observer', () => {
  it('reports thinking events attributed to the started Lark turn', () => {
    const q = new BridgeTurnQueue();
    const seen: Array<{ uuid?: string; turnId: string; isLocal?: boolean }> = [];
    const observer = (ev: TranscriptEvent, turn: BridgePendingTurn) =>
      seen.push({ uuid: ev.uuid, turnId: turn.turnId, isLocal: turn.isLocal });
    q.mark('t1', 'hello cot');
    q.ingest([user('u1', 'hello cot world'), thinkingEvent('th1', 'pondering'), textEvent('a1', 'answer')], undefined, observer);
    expect(seen.map(s => s.uuid)).toEqual(['th1', 'a1']);
    expect(seen.every(s => s.turnId === 't1' && !s.isLocal)).toBe(true);
  });

  it('reports pure-tool_result user events to the observer without starting a turn', () => {
    const q = new BridgeTurnQueue();
    const seen: string[] = [];
    const toolResult: TranscriptEvent = {
      type: 'user',
      uuid: 'tr1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' } as any] },
    };
    q.mark('t1', 'hello');
    q.ingest([user('u1', 'hello'), thinkingEvent('th1', 'hmm'), toolResult, textEvent('a1', 'answer')], undefined, (ev) => seen.push(ev.uuid!));
    expect(seen).toEqual(['th1', 'tr1', 'a1']);
    // The tool_result did not start/steal a turn: t1 is still collecting and settles normally.
    q.ingest([{ type: 'system', subtype: 'turn_duration', uuid: 's1' } as any]);
    const ready = q.drainEmittable();
    expect(ready.length).toBe(1);
    expect(ready[0].turnId).toBe('t1');
    expect(ready[0].assistantUuids).toEqual(['a1']);
  });

  it('does not report tool_result events when no turn is collecting', () => {
    const q = new BridgeTurnQueue();
    const seen: string[] = [];
    const toolResult: TranscriptEvent = {
      type: 'user',
      uuid: 'tr1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' } as any] },
    };
    q.ingest([toolResult], undefined, (ev) => seen.push(ev.uuid!));
    expect(seen).toEqual([]);
  });

  it('does not report historical (absorbed) events and survives observer throws', () => {
    const q = new BridgeTurnQueue();
    q.absorb([thinkingEvent('old', 'stale')]);
    q.mark('t1', 'hello');
    const seen: string[] = [];
    q.ingest([thinkingEvent('old', 'stale'), user('u1', 'hello'), thinkingEvent('th1', 'live')], undefined, (ev) => {
      seen.push(ev.uuid!);
      throw new Error('observer boom');
    });
    expect(seen).toEqual(['th1']);
    // Attribution unharmed by the throwing observer: turn started and closes normally.
    q.ingest([textEvent('a1', 'answer'), { type: 'system', subtype: 'turn_duration', uuid: 's1' } as any]);
    const ready = q.drainEmittable();
    expect(ready.length).toBe(1);
    expect(ready[0].assistantUuids).toEqual(['a1']);
  });
});

describe('ClaudeCotNarrationBuffer', () => {
  it('holds trailing text until a subsequent non-text entry confirms it is mid-turn narration', () => {
    const buf = new ClaudeCotNarrationBuffer();
    // Plain Q&A: trailing text stays buffered so the closing answer does not duplicate into CoT.
    expect(buf.push('turn-1', [{ kind: 'text', text: '这是最终回复' }])).toEqual([]);

    // Switching turns drops the unconfirmed closing text from turn-1.
    expect(buf.push('turn-2', [{ kind: 'thinking', text: '先思考一下' }])).toEqual([
      { kind: 'thinking', text: '先思考一下' },
    ]);

    // Text emitted before a tool call is flushed in order the moment tool_call arrives.
    expect(buf.push('turn-2', [{ kind: 'text', text: '我先查看配置文件' }])).toEqual([]);
    expect(buf.push('turn-2', [{ kind: 'tool_call', id: 'tu_1', name: 'Read', args: '{}' }])).toEqual([
      { kind: 'text', text: '我先查看配置文件' },
      { kind: 'tool_call', id: 'tu_1', name: 'Read', args: '{}' },
    ]);

    // Text after the last tool call stays buffered and is dropped on clear().
    expect(buf.push('turn-2', [
      { kind: 'tool_result', id: 'tu_1', result: 'ok' },
      { kind: 'text', text: '全部完成了' },
    ])).toEqual([
      { kind: 'tool_result', id: 'tu_1', result: 'ok' },
    ]);
    buf.clear();
    expect(buf.push('turn-2', [{ kind: 'thinking', text: '下一轮' }])).toEqual([
      { kind: 'thinking', text: '下一轮' },
    ]);
  });

  it('flushes buffered narration immediately within a single mixed batch', () => {
    const buf = new ClaudeCotNarrationBuffer();
    const out = buf.push('turn-1', [
      { kind: 'thinking', text: '分析需求' },
      { kind: 'text', text: '开始检索代码' },
      { kind: 'tool_call', id: 'tu_1', name: 'Grep', args: '{"pattern":"cot"}' },
      { kind: 'text', text: '尾段待确认文本' },
    ]);
    expect(out).toEqual([
      { kind: 'thinking', text: '分析需求' },
      { kind: 'text', text: '开始检索代码' },
      { kind: 'tool_call', id: 'tu_1', name: 'Grep', args: '{"pattern":"cot"}' },
    ]);
  });
});
