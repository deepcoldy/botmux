import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { claudeComposerHoldsInput, shouldWaitThroughBusyTurn } from '../src/services/submit-failure-diagnosis.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function harnessWithClaude(content: string) {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const h = workerSubmitHarness();
  const root = mkdtempSync(join(tmpdir(), 'restart-note-write-'));
  roots.push(root);
  const transcript = join(root, 'native.jsonl');
  writeFileSync(transcript, '');
  const pty: Record<string, any> = {
    write: vi.fn(),
    sendText: vi.fn(),
    sendSpecialKeys: vi.fn(() => true),
    claudeJsonlPath: transcript,
    getPaneSize: () => ({ cols: 80, rows: 24 }),
  };
  h.scope.backend = pty;
  h.scope.cliAdapter = createClaudeCodeAdapter(undefined, root);
  h.scope.lastInitConfig = { cliId: 'claude-code' };
  h.scope.structuredTurnsWithSubmitNotice = new Set();
  h.scope.pendingMessages[0].content = content;
  // Restart notes only ride on ordinary, non-durable inputs.
  delete h.scope.pendingMessages[0].dispatchAttempt;
  h.scope.RESTART_NOTE_CHECK_MS = 5_000;
  h.scope.settleRestartNote = loadWorkerFunction('settleRestartNote', h.scope);
  h.scope.awaitRestartNoteWrite = loadWorkerFunction('awaitRestartNoteWrite', h.scope);
  const notify = vi.fn();
  h.scope.awaitRestartNoteWrite('delivery', notify);
  return { h, pty, transcript, notify };
}

describe('restart interruption delivery at the real write edge', () => {
  it('does not settle for a control-only key or an untouched write retained for retry', async () => {
    vi.useFakeTimers();
    const h = workerSubmitHarness();
    delete h.scope.pendingMessages[0].dispatchAttempt;
    h.scope.pendingMessages[0].content = 'restart note\n\ncontinue interrupted work';
    const pty = { sendSpecialKeys: vi.fn(() => true), write: vi.fn(), getPaneSize: () => ({ cols: 80, rows: 24 }) };
    h.scope.backend = pty;
    h.scope.cliAdapter = {
      ...h.scope.cliAdapter,
      id: 'traex', writeInputDefersPreparation: true,
      writeInput: vi.fn(async (input: typeof pty) => {
        input.sendSpecialKeys('Escape');
        return { submitted: false, submissionDisposition: 'untouched', failureReason: 'picker remains' };
      }),
    };
    h.scope.lastInitConfig = { cliId: 'traex' };
    h.scope.RESTART_NOTE_CHECK_MS = 5_000;
    h.scope.settleRestartNote = loadWorkerFunction('settleRestartNote', h.scope);
    h.scope.awaitRestartNoteWrite = loadWorkerFunction('awaitRestartNoteWrite', h.scope);
    const notify = vi.fn();
    h.scope.awaitRestartNoteWrite('delivery', notify);

    await h.flush();
    expect(pty.sendSpecialKeys).toHaveBeenCalledWith('Escape');
    expect(h.scope.pendingMessages).toHaveLength(1);
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(notify).not.toHaveBeenCalled();

    h.scope.pendingMessages.length = 0;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(notify.mock.calls).toEqual([[false]]);
  });

  it('does not confirm a partial payload when the next chunk is refused', async () => {
    const content = `restart note prefix ${'x'.repeat(110)}\nsecond line with the interrupted task id`;
    const { h, pty, notify } = harnessWithClaude(content);
    delete pty.sendBracketedPaste;
    pty.sendText.mockImplementationOnce(() => true).mockImplementationOnce(() => false);
    try {
      const flushing = h.flush();
      await vi.advanceTimersByTimeAsync(281);
      await flushing;
      expect(pty.sendText).toHaveBeenCalledTimes(2);
      expect(pty.sendText.mock.calls[0][0].length).toBeLessThan(content.length);
      expect(pty.sendSpecialKeys).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(h.submitFailureChains.size()).toBe(1);
    } finally {
      h.submitFailureChains.clear();
    }
  });

  it('does not treat Claude soft-newline Enter as the final submit', async () => {
    const first = 'restart note first line';
    const second = 'remaining interrupted task details';
    const { h, pty, notify } = harnessWithClaude(`${first}\n${second}`);
    delete pty.sendBracketedPaste;
    pty.sendText
      .mockImplementationOnce(() => true)
      .mockImplementationOnce(() => true)
      .mockImplementationOnce(() => false);
    try {
      const flushing = h.flush();
      await vi.advanceTimersByTimeAsync(441);
      await flushing;
      expect(pty.sendText.mock.calls.map(call => call[0])).toEqual([first, '\\', second]);
      expect(pty.sendSpecialKeys.mock.calls).toEqual([['Enter']]);
      expect(notify).not.toHaveBeenCalled();
      expect(h.submitFailureChains.size()).toBe(1);
    } finally {
      h.submitFailureChains.clear();
    }
  });

  it('keeps the watcher through the missing-write fallback until a real recheck confirms delivery', async () => {
    const content = 'restart note\n\ncontinue the interrupted work';
    const { h, pty, transcript, notify } = harnessWithClaude(content);
    pty.sendBracketedPaste = vi.fn(() => false); // zero accepted bytes, ambiguous native result
    try {
      const flushing = h.flush();
      await vi.advanceTimersByTimeAsync(200);
      await flushing;
      expect(notify).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4_800);
      expect(notify).not.toHaveBeenCalled();
      appendFileSync(transcript, JSON.stringify({
        type: 'user', timestamp: new Date(Date.now()).toISOString(), message: { role: 'user', content },
      }) + '\n');
      await vi.advanceTimersByTimeAsync(15_200);
      expect(h.settlements.some(s => s.action.kind === 'suppress-confirmed')).toBe(true);
      expect(notify.mock.calls).toEqual([[true]]);
    } finally {
      h.submitFailureChains.clear();
    }
  });

  it('moves an existing watcher into the replacement generation before its recheck', async () => {
    const content = 'restart note\n\ncontinue the interrupted work';
    const { h, pty, transcript, notify } = harnessWithClaude(content);
    pty.sendBracketedPaste = vi.fn(() => false);
    h.scope.submitActivityEvidenceSince = () => undefined;
    h.scope.claudeComposerHoldsInput = claudeComposerHoldsInput;
    h.scope.shouldWaitThroughBusyTurn = shouldWaitThroughBusyTurn;
    h.scope.reopenRestartNote = loadWorkerFunction('reopenRestartNote', h.scope);
    h.scope.lastRestartNote = { turnId: 'delivery', work: { turnOpen: true, tasks: [] }, notify };
    try {
      expect(h.scope.cliSpawnGeneration).toBe(7);
      h.scope.cliSpawnGeneration = 8;
      h.scope.reopenRestartNote(h.scope.pendingMessages);
      expect(h.scope.unwrittenRestartNote.generation).toBe(8);
      const flushing = h.flush();
      await vi.advanceTimersByTimeAsync(200);
      await flushing;
      expect(h.submitFailureChains.has({ turnId: 'delivery', cliGeneration: 8 })).toBe(true);
      await vi.advanceTimersByTimeAsync(4_800);
      expect(notify).not.toHaveBeenCalled();
      appendFileSync(transcript, JSON.stringify({
        type: 'user', timestamp: new Date(Date.now()).toISOString(), message: { role: 'user', content },
      }) + '\n');
      await vi.advanceTimersByTimeAsync(15_200);
      expect(h.settlements.some(s => s.action.kind === 'suppress-confirmed')).toBe(true);
      expect(notify.mock.calls).toEqual([[true]]);
    } finally {
      h.submitFailureChains.clear();
    }
  });
});
