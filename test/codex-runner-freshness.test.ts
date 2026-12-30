import { describe, expect, it } from 'vitest';
import {
  CodexRunnerFreshnessInputQueue,
  type CodexRunnerFreshnessState,
  decideCodexRunnerFreshness,
  shouldHoldCodexRunnerInput,
  transitionOnCodexRunnerPrompt,
} from '../src/services/codex-runner-freshness.js';

describe('Codex App runner freshness', () => {
  const stale = {
    cliId: 'codex-app',
    adoptMode: false,
    persistentReattach: true,
    currentBuildId: 'new',
    persistedBuildId: 'old',
  };

  it('defers early idle until init owns the opening and releases each input once after replacement', () => {
    let generation: number | undefined = 7;
    let state = decideCodexRunnerFreshness(stale).state;
    const queue = new CodexRunnerFreshnessInputQueue<string, string>(
      () => state, next => { state = next; }, () => generation,
    );
    queue.enqueueNormal('follow-up');
    queue.enqueueRaw('raw');
    expect(queue.onPromptReady()).toBe('ignore');
    expect(queue.onPromptReady()).toBe('ignore');
    queue.normal.unshift('opening');
    expect(queue.takeNormal()).toBeUndefined();
    expect(queue.takeRaw()).toBeUndefined();
    generation = undefined;
    expect(queue.takeDeferredPrompt(7)).toBe(true);
    expect(queue.takeDeferredPrompt(7)).toBe(false);
    expect(queue.onPromptReady()).toBe('reload');
    expect(queue.takeNormal()).toBeUndefined();
    expect(queue.onPromptReady()).toBe('publish_ready');
    expect([queue.takeNormal(), queue.takeNormal(), queue.takeNormal()]).toEqual(['opening', 'follow-up', undefined]);
    expect([queue.takeRaw(), queue.takeRaw()]).toEqual(['raw', undefined]);
  });

  it('discards stale idle evidence after supersession or a change of runner state', () => {
    let state: CodexRunnerFreshnessState = 'stale_waiting_idle';
    const queue = new CodexRunnerFreshnessInputQueue(() => state, next => { state = next; }, () => 7);
    queue.onPromptReady();
    expect(queue.takeDeferredPrompt(8)).toBe(false);
    expect(queue.takeDeferredPrompt(7)).toBe(false);
    queue.onPromptReady();
    state = 'current';
    expect(queue.takeDeferredPrompt(7)).toBe(false);
    expect(queue.onPromptReady()).toBe('publish_ready');
  });

  it('holds a stale busy runner until old idle then fresh prompt-ready', () => {
    expect(decideCodexRunnerFreshness(stale).state).toBe('stale_waiting_idle');
    expect(shouldHoldCodexRunnerInput('stale_waiting_idle')).toBe(true);
    const oldIdle = transitionOnCodexRunnerPrompt('stale_waiting_idle');
    expect(oldIdle).toEqual({ state: 'restarting_fresh', action: 'reload' });
    expect(shouldHoldCodexRunnerInput(oldIdle.state)).toBe(true);
    expect(transitionOnCodexRunnerPrompt(oldIdle.state)).toEqual({
      state: 'current',
      action: 'publish_ready',
    });
  });

  it('fails safe for unknown identity and excludes adopt/non-app sessions', () => {
    expect(decideCodexRunnerFreshness({ ...stale, currentBuildId: undefined }).state).toBe('unknown');
    expect(decideCodexRunnerFreshness({ ...stale, adoptMode: true }).reason).toBe('adopt_session');
    expect(decideCodexRunnerFreshness({ ...stale, cliId: 'codex' }).reason).toBe('not_codex_app');
  });

  it('fails closed when a requested fresh replacement reattaches the old backend', () => {
    expect(decideCodexRunnerFreshness({
      ...stale,
      replacementExpectedFresh: true,
    })).toEqual({
      state: 'failed',
      reason: 'replacement_reattached',
      persistOnReady: false,
    });
    expect(shouldHoldCodexRunnerInput('failed')).toBe(true);
    expect(decideCodexRunnerFreshness({
      ...stale,
      currentBuildId: undefined,
      replacementExpectedFresh: true,
    }).reason).toBe('replacement_reattached');
  });
});
