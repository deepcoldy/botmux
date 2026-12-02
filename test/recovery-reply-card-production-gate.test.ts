import { describe, expect, it, vi } from 'vitest';

// Only the stored-answer lookup is replaced. The production ownership,
// terminal and dispatch-attempt gates, and worker request are all real.
vi.mock('../src/core/turn-outcome.js', () => ({
  isTurnOutcomeExcluded: () => false,
  turnFinalText: () => '恢复轮的最终回答',
}));

import { nextStepIo } from '../src/core/next-step-io.js';
import { editableSuggestionIsCurrentForSession } from '../src/core/next-step-suggestion.js';
import { noteReplyCardTurnStarted, recoveryReplyCardHandoff } from '../src/core/reply-card-turn-start.js';
import { currentReplyCardTurnId } from '../src/core/reply-card-turn-ownership.js';

describe('recovery reply-card production suggestion gates', () => {
  it('uses reply-card ownership rather than the stale IM cursor for both gates', () => {
    const previousTurnId = 'om_previous';
    const recoveryTurnId = 'bmx-recovery-production-gate';
    const worker = { connected: true, send: vi.fn(() => true) };
    const ds: any = {
      session: { sessionId: 'recovery-production-gate', status: 'active' },
      initConfig: { cliId: 'codex' },
      worker,
      currentTurnId: previousTurnId,
      activeInteractiveTurn: { turnId: recoveryTurnId },
      lastTurnTerminalTurnId: recoveryTurnId,
      lastTurnTerminalStatus: 'completed',
      lastTurnTerminalDispatchAttempt: 3,
      lastCliInputTurnId: recoveryTurnId,
      lastUserPrompt: '恢复原始任务',
    };
    noteReplyCardTurnStarted(ds, previousTurnId);
    recoveryReplyCardHandoff(ds, recoveryTurnId).accepted();

    expect(ds.currentTurnId).toBe(previousTurnId);
    expect(currentReplyCardTurnId(ds)).toBe(recoveryTurnId);
    expect(editableSuggestionIsCurrentForSession(ds, {
      turnId: recoveryTurnId, dispatchAttempt: 3,
    })).toBe(true);
    expect(nextStepIo.requestSuggestion(ds, recoveryTurnId, 3)).toBe(true);
    expect(worker.send).toHaveBeenCalledExactlyOnceWith({
      type: 'request_next_step',
      turnId: recoveryTurnId,
      dispatchAttempt: 3,
      answer: '恢复轮的最终回答',
      userPrompt: '恢复原始任务',
    }, expect.any(Function));
  });
});
