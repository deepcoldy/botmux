import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCotNarrationBuffer, extractCotEntries, type TranscriptEvent } from '../src/services/claude-transcript.js';
import { readSessionOpenTodos, todoKindForCli, __resetTodoStateCacheForTest } from '../src/services/todo-state.js';
import { __resetTranscriptResolverCacheForTest } from '../src/services/transcript-resolver.js';
import { codexPlanStart, replyCardPlanStart } from '../src/core/task-progress-display.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

function assistant(uuid: string, content: unknown[]): TranscriptEvent {
  return { type: 'assistant', uuid, message: { role: 'assistant', content } };
}

function harness(cliId: string, bridgeQueue?: unknown) {
  const sent: any[] = [];
  const observeCotEntries = vi.fn();
  const scope: Record<string, any> = {
    lastInitConfig: { cliId },
    claudeCotNarrationBuffer: new ClaudeCotNarrationBuffer(),
    extractCotEntries,
    observeCotEntries,
    bridgeQueue,
    send: (msg: any) => sent.push(msg),
  };
  const observeThinkingAttribution = loadWorkerFunction(
    'observeThinkingAttribution',
    scope,
  ) as (ev: TranscriptEvent, turn: any) => void;
  return { sent, observeCotEntries, observeThinkingAttribution, scope };
}

describe('Claude public progress narration', () => {
  it.each(['claude-code', 'seed', 'relay', 'genius'])(
    'emits mid-turn %s text as bounded public commentary and drops the trailing answer', cliId => {
      const h = harness(cliId);
      const turn = { turnId: 'om_turn', dispatchAttempt: 2, isLocal: false };
      h.observeThinkingAttribution(assistant('a1', [{ type: 'text', text: '先查看实现，再运行测试。' }]), turn);
      expect(h.sent).toEqual([]);
      expect(h.observeCotEntries).not.toHaveBeenCalled();

      h.observeThinkingAttribution(assistant('a2', [
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/repo/src/app.ts' } },
      ]), turn);
      expect(h.sent).toEqual([{
        type: 'codex_commentary', turnId: 'om_turn', dispatchAttempt: 2, text: '先查看实现，再运行测试。',
      }]);
      const observed = h.observeCotEntries.mock.calls.at(-1)![0] as any[];
      expect(observed[0]).toEqual({ kind: 'text', text: '先查看实现，再运行测试。' });
      expect(observed[1]).toMatchObject({
        kind: 'tool_call', id: 'tool-1', name: 'Read', args: '{"file_path":"/repo/src/app.ts"}',
      });
      expect(h.observeCotEntries).toHaveBeenLastCalledWith(observed, { turnId: 'om_turn', dispatchAttempt: 2, isLocal: false });

      // The closing answer stays pending; a following turn must not flush it to the card.
      h.observeThinkingAttribution(assistant('a3', [{ type: 'text', text: '最终答复只出现在回复正文。' }]), turn);
      h.observeThinkingAttribution(assistant('a4', [
        { type: 'tool_use', id: 'tool-2', name: 'Bash', input: { command: 'bun test' } },
      ]), { turnId: 'om_next', dispatchAttempt: 1, isLocal: false });
      expect(h.sent).toHaveLength(1);
      expect(JSON.stringify(h.sent)).not.toContain('最终答复');
      expect(h.observeCotEntries).toHaveBeenCalledTimes(2);
    });

  it('bounds long narration before crossing the progress channel', () => {
    const h = harness('claude-code');
    const turn = { turnId: 'om_turn', isLocal: false };
    h.observeThinkingAttribution(assistant('a1', [{ type: 'text', text: '长'.repeat(600) }]), turn);
    h.observeThinkingAttribution(assistant('a2', [
      { type: 'tool_use', id: 'tool-1', name: 'Read', input: {} },
    ]), turn);
    expect(h.sent).toHaveLength(1);
    const text = h.sent[0].text as string;
    const original = Array.from('长'.repeat(600));
    const characters = Array.from(text);
    expect(characters.length).toBeLessThan(original.length);
    expect(text.endsWith('…')).toBe(true);
    expect(characters.slice(0, -1)).toEqual(original.slice(0, characters.length - 1));
  });

  it('does not emit public commentary for a CLI outside the Claude family', () => {
    for (const cliId of ['codex', 'antigravity', 'opencode']) {
      const h = harness(cliId);
      const turn = { turnId: 'om_turn', isLocal: false };
      h.observeThinkingAttribution(assistant('a1', [{ type: 'text', text: '先查看实现' }]), turn);
      h.observeThinkingAttribution(assistant('a2', [
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: {} },
      ]), turn);
      expect(h.sent).toEqual([]);
      expect(h.observeCotEntries).toHaveBeenCalledTimes(1);
    }
  });

  it('anchors late-recovery narration to the originating Lark turn', () => {
    const h = harness('claude-code', { isLateUnobservedRecovery: () => true });
    const turn = {
      turnId: 'late-recovery-1', dispatchAttempt: 1, isLocal: false,
      replyAnchorTurnId: 'om_origin', replyAnchorDispatchAttempt: 3,
    };
    h.observeThinkingAttribution(assistant('a1', [{ type: 'text', text: '继续处理上一轮。' }]), turn);
    h.observeThinkingAttribution(assistant('a2', [
      { type: 'tool_use', id: 'tool-1', name: 'Read', input: {} },
    ]), turn);
    expect(h.sent).toEqual([{
      type: 'codex_commentary', turnId: 'om_origin', dispatchAttempt: 3, text: '继续处理上一轮。',
    }]);
  });

  it('does not expose the final answer released by post-answer memory writes', () => {
    const transcriptPath = join(homedir(), '.claude', 'projects', '-repo', 'session.jsonl');
    const memoryPath = join(homedir(), '.claude', 'projects', '-repo', 'memory', 'MEMORY.md');
    const h = harness('claude-code');
    const turn = { turnId: 'om_turn', dispatchAttempt: 1, isLocal: false, sourceJsonlPath: transcriptPath };
    const answer = '这是最终答复，不应进入任务进展。';

    h.observeThinkingAttribution(assistant('a1', [{ type: 'text', text: answer }]), turn);
    h.observeThinkingAttribution(assistant('a2', [{
      type: 'tool_use', id: 'mem-1', name: 'Write', input: { file_path: memoryPath },
    }]), turn);
    h.observeThinkingAttribution({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'mem-1', content: '' }] },
    }, turn);
    h.observeThinkingAttribution(assistant('a3', [{ type: 'text', text: '我也把结论保存到了 memory。' }]), turn);

    expect(h.sent).toEqual([]);
    expect(JSON.stringify(h.observeCotEntries.mock.calls)).toContain(answer);
  });

  it('reads a genius session plan through the shared Claude dialect', () => {
    const sid = 'genius-plan-' + Math.random().toString(36).slice(2);
    const projectDir = join(homedir(), '.genius', 'projects', '-repo');
    mkdirSync(projectDir, { recursive: true });
    const file = join(projectDir, `${sid}.jsonl`);
    writeFileSync(file, JSON.stringify({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: { content: [{
        type: 'tool_use', id: 't1', name: 'TodoWrite',
        input: { todos: [
          { content: 'first', status: 'completed' },
          { content: 'second', status: 'in_progress' },
          { content: 'third', status: 'pending' },
        ] },
      }] },
    }) + '\n');
    __resetTodoStateCacheForTest();
    __resetTranscriptResolverCacheForTest();
    try {
      expect(todoKindForCli('genius')).toBe('claude');
      expect(readSessionOpenTodos({ cliId: 'genius', sessionId: sid, cwd: '/repo' }))
        .toMatchObject({ total: 3, done: 1, remaining: 2, hasInProgress: true });
    } finally {
      rmSync(file, { force: true });
      __resetTodoStateCacheForTest();
      __resetTranscriptResolverCacheForTest();
    }
  });
});

describe('Claude task plan boundaries', () => {
  const execution = { workerGeneration: 1, startedAtMs: 3000, firstStartedAtMs: 2500 };
  function ds(overrides: Record<string, unknown> = {}) {
    return {
      workerGeneration: 1, currentTurnId: 'om_turn',
      session: { sessionId: 's', cliId: 'claude-code', rootMessageId: 'om_root' },
      replyExecutionStarts: new Map([[JSON.stringify(['om_turn', 2]), execution]]),
      turnDispatchAttemptHighWater: { turnId: 'om_turn', dispatchAttempt: 2 },
      ...overrides,
    } as any;
  }

  it('uses the earliest execution start and fences other turns or observed attempts', () => {
    expect(codexPlanStart(ds(), 'claude-code')).toBe(2500);
    expect(codexPlanStart(ds(), 'claude-code', { turnId: 'om_turn', dispatchAttempt: 2 })).toBe(2500);
    expect(codexPlanStart(ds(), 'claude-code', { turnId: 'om_turn', dispatchAttempt: 1 })).toBeNull();
    expect(codexPlanStart(ds(), 'claude-code', { turnId: 'om_other', dispatchAttempt: 2 })).toBeNull();
  });

  it('keeps the Claude fallback before any attempt is observed', () => {
    const unobserved = ds({
      replyExecutionStarts: undefined, turnDispatchAttemptHighWater: undefined,
      turnReceivedAtMs: new Map([['om_turn', 2000]]),
    });
    expect(codexPlanStart(unobserved, 'claude-code', { turnId: 'om_turn', dispatchAttempt: 1 })).toBe(2000);
    expect(codexPlanStart(unobserved, 'claude-code')).toBe(2000);
    const noBoundary = ds({ replyExecutionStarts: undefined, turnDispatchAttemptHighWater: undefined });
    expect(codexPlanStart(noBoundary, 'claude-code')).toBeUndefined();
  });

  it('keeps the persisted record start on authored cards for Claude', () => {
    expect(replyCardPlanStart('claude-code', { startedAtMs: 1500, createdAtMs: 1000 }, false)).toBe(1500);
    expect(replyCardPlanStart('claude-code', { createdAtMs: 1000 }, true)).toBe(1000);
    expect(replyCardPlanStart('codex', { createdAtMs: 1000 }, false)).toBeNull();
    expect(replyCardPlanStart('opencode', { createdAtMs: 1000 }, false)).toBeUndefined();
  });
});
