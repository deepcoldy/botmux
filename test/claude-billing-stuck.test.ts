import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyStuckPage, shouldHoldInputForStuckPage, StuckDetector } from '../src/utils/stuck-detector.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { isAllowedStuckKeySequence } from '../src/core/stuck-page-catalog.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const screen = readFileSync(join(__dirname, 'fixtures/stuck-pages/claude-auto-mode-billing.snap'), 'utf8');

describe('Claude classifier billing blocking notice', () => {
  it('declares the Claude page family and holds input on the real notice', () => {
    const family = createClaudeCodeAdapter().stuckPageFamily;
    expect(family).toBe('claude');
    expect(classifyStuckPage(screen, family)).toBe('claude auto mode billing');
    expect(shouldHoldInputForStuckPage(screen, family)).toBe(true);
  });

  it('never classifies this notice for another CLI family', () => {
    for (const family of ['codex-family', 'kimi', 'antigravity'] as const) {
      expect(classifyStuckPage(screen, family)).toBeUndefined();
    }
  });

  it('requires the active footer, heading and billing semantics together', () => {
    for (const bad of [
      screen + '\nModel is working',
      screen.replace("We're changing auto mode", 'Quoted old notice'),
      screen.replace('its classifier requests are billed as before', 'ordinary requests'),
      screen.replace('Enter to continue · Esc to cancel', 'Continue? [Y/n]'),
    ]) {
      expect(classifyStuckPage(bad, 'claude')).toBeUndefined();
    }
    expect(classifyStuckPage(screen + '\n'.repeat(70), 'claude')).toBe('claude auto mode billing');
  });

  it('offers no approval keys, including Enter or trust', () => {
    for (const key of ['Enter', 'Escape', 't', 'y']) {
      expect(isAllowedStuckKeySequence('claude auto mode billing', [key])).toBe(false);
    }
  });

  it('restored worker arms once when the real page first appears', () => {
    const arm = vi.fn();
    const scope = {
      hookReviewInputHold: false, hookReviewInputHoldRevision: 0,
      cliAdapter: { stuckPageFamily: 'claude' },
      hookReviewHoldBlocks: (snapshot: string) => classifyStuckPage(snapshot, 'claude') !== undefined,
      traexQuestionBridgeActive: () => false, log: () => {},
      stuckDetector: { arm },
    };
    const refresh = loadWorkerFunction<(snapshot: string) => void>('refreshHookReviewInputHold', scope);
    refresh(screen);
    refresh(screen);
    expect(scope.hookReviewInputHold).toBe(true);
    expect(arm).toHaveBeenCalledTimes(1);
  });

  it('raises a stalled notice once and re-arms only for the next window', () => {
    vi.useFakeTimers();
    const onStuck = vi.fn();
    const detector = new StuckDetector(1000, {
      isActuallyStuck: () => true,
      onStuck,
      getSnapshot: () => screen,
      matchSnapshot: snapshot => classifyStuckPage(snapshot, 'claude'),
    });
    try {
      detector.arm();
      vi.advanceTimersByTime(5000);
      expect(onStuck).toHaveBeenCalledTimes(1);
      expect(onStuck.mock.calls[0][1]).toBe('claude auto mode billing');
      detector.arm();
      vi.advanceTimersByTime(1000);
      expect(onStuck).toHaveBeenCalledTimes(2);
    } finally {
      detector.dispose();
      vi.useRealTimers();
    }
  });
});
