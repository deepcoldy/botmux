import { describe, expect, it } from 'vitest';
import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { decideHardTimeoutAction, shouldWriteNow } from '../src/utils/input-gate.js';
import { pendingInputAllowsTypeAhead, shouldStopPendingBatch } from '../src/utils/pending-input-queue.js';
import {
  inspectPostTerminalComposer,
  isTypeAheadBlockedByAntigravitySharedServer,
  isTypeAheadBlockedByBypass,
  resolvePtyInputPolicy,
} from '../src/utils/pty-input-policy.js';

describe('resolvePtyInputPolicy', () => {
  it.each([
    { backend: 'pty', authoritative: true, typeAhead: true },
    { backend: 'tmux', authoritative: true, typeAhead: true },
    { backend: 'zmx', authoritative: false, typeAhead: false },
  ])('keeps TraeX input and batching consistent on $backend', ({ authoritative, typeAhead }) => {
    const policy = resolvePtyInputPolicy(createTraexAdapter('/bin/traex'), authoritative);
    const next = { content: 'correction' };
    const busyInput = pendingInputAllowsTypeAhead(policy.supportsTypeAhead, false, next);
    expect(busyInput).toBe(typeAhead);
    expect(shouldWriteNow({
      isPromptReady: false, isFlushing: false, supportsTypeAhead: busyInput, awaitingFirstPrompt: false,
    })).toBe(typeAhead);
    expect(shouldStopPendingBatch({ content: 'first' }, next, policy.allowBackToBackWrites)).toBe(!typeAhead);
    // A missing startup-ready event must not strand a serial backend forever.
    expect(decideHardTimeoutAction(policy.supportsTypeAhead)).toBe(typeAhead ? 'flush' : 'mark-ready');
    // Serial backends still deliver at the next normal ready boundary.
    expect(shouldWriteNow({
      isPromptReady: true, isFlushing: false, supportsTypeAhead: busyInput, awaitingFirstPrompt: false,
    })).toBe(true);
  });

  it.each([true, false])('preserves other adapters on non-authoritative screens with typeAhead=%s', supportsTypeAhead => {
    expect(resolvePtyInputPolicy({ supportsTypeAhead }, false)).toEqual({
      supportsTypeAhead, allowBackToBackWrites: true,
    });
  });

  it('keeps explicit serial fence adapters serial even with authoritative screens', () => {
    expect(resolvePtyInputPolicy({ supportsTypeAhead: false, postTerminalPromptFence: true }, true)).toEqual({
      supportsTypeAhead: false, allowBackToBackWrites: false,
    });
  });

  it('preserves runtime type-ahead activation without bypassing a required viewport fence', () => {
    expect(resolvePtyInputPolicy({}, false, true).supportsTypeAhead).toBe(true);
    expect(resolvePtyInputPolicy({ postTerminalPromptFence: true }, true, true).supportsTypeAhead).toBe(true);
    expect(resolvePtyInputPolicy({ postTerminalPromptFence: true }, false, true)).toEqual({
      supportsTypeAhead: false, allowBackToBackWrites: false,
    });
  });

  it('keeps antigravity type-ahead only while the approval bypass is on', () => {
    const adapter = createAntigravityAdapter('/bin/agy');
    expect(isTypeAheadBlockedByBypass(adapter, undefined)).toBe(false);
    expect(isTypeAheadBlockedByBypass(adapter, false)).toBe(false);
    expect(isTypeAheadBlockedByBypass(adapter, true)).toBe(true);

    const bypassed = resolvePtyInputPolicy(adapter, true, false, isTypeAheadBlockedByBypass(adapter, false));
    const restricted = resolvePtyInputPolicy(adapter, true, false, isTypeAheadBlockedByBypass(adapter, true));
    expect(bypassed).toEqual({ supportsTypeAhead: true, allowBackToBackWrites: true });
    expect(restricted).toEqual({ supportsTypeAhead: false, allowBackToBackWrites: true });
    expect(pendingInputAllowsTypeAhead(bypassed.supportsTypeAhead, false, { content: 'follow-up' })).toBe(true);
    expect(pendingInputAllowsTypeAhead(restricted.supportsTypeAhead, false, { content: 'follow-up' })).toBe(false);
    expect(shouldWriteNow({
      isPromptReady: false, isFlushing: false,
      supportsTypeAhead: bypassed.supportsTypeAhead, awaitingFirstPrompt: false,
    })).toBe(true);
    expect(shouldWriteNow({
      isPromptReady: false, isFlushing: false,
      supportsTypeAhead: restricted.supportsTypeAhead, awaitingFirstPrompt: false,
    })).toBe(false);
    expect(shouldWriteNow({
      isPromptReady: true, isFlushing: false,
      supportsTypeAhead: restricted.supportsTypeAhead, awaitingFirstPrompt: false,
    })).toBe(true);
    // Restricted antigravity bot falls back to mark-ready on first-prompt hard timeout.
    expect(decideHardTimeoutAction(bypassed.supportsTypeAhead)).toBe('flush');
    expect(decideHardTimeoutAction(restricted.supportsTypeAhead)).toBe('mark-ready');
  });

  it('disables type-ahead and back-to-back writes for Antigravity shared Server (agy-connect) without affecting standalone or other CLIs', () => {
    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const claudeAdapter = createClaudeCodeAdapter('/bin/claude');
    expect(isTypeAheadBlockedByAntigravitySharedServer(agyAdapter, undefined)).toBe(false);
    expect(isTypeAheadBlockedByAntigravitySharedServer(agyAdapter, 'agy-connect')).toBe(true);
    expect(isTypeAheadBlockedByAntigravitySharedServer(claudeAdapter, 'agy-connect')).toBe(false);

    const standalone = resolvePtyInputPolicy(agyAdapter, true, false, {
      disableCliBypass: false,
      sharedServerTransport: undefined,
    });
    const shared = resolvePtyInputPolicy(agyAdapter, true, false, {
      disableCliBypass: false,
      sharedServerTransport: 'agy-connect',
    });
    const otherCli = resolvePtyInputPolicy(claudeAdapter, true, false, {
      disableCliBypass: false,
      sharedServerTransport: 'agy-connect',
    });
    expect(standalone).toEqual({ supportsTypeAhead: true, allowBackToBackWrites: true });
    expect(shared).toEqual({ supportsTypeAhead: false, allowBackToBackWrites: false });
    expect(otherCli).toEqual({ supportsTypeAhead: true, allowBackToBackWrites: true });

    // While busy: shared Server holds queued messages instead of type-ahead flushing.
    expect(pendingInputAllowsTypeAhead(shared.supportsTypeAhead, false, { content: 'follow-up' })).toBe(false);
    expect(shouldWriteNow({
      isPromptReady: false, isFlushing: false,
      supportsTypeAhead: shared.supportsTypeAhead, awaitingFirstPrompt: false,
    })).toBe(false);
    // Once idle: flushes turn 2, then stops the batch so turn 3 waits for turn 2's idle.
    expect(shouldWriteNow({
      isPromptReady: true, isFlushing: false,
      supportsTypeAhead: shared.supportsTypeAhead, awaitingFirstPrompt: false,
    })).toBe(true);
    expect(shouldStopPendingBatch({ content: 'turn 2' }, { content: 'turn 3' }, shared.allowBackToBackWrites)).toBe(true);
    expect(shouldStopPendingBatch({ content: 'turn 2' }, { content: 'turn 3' }, standalone.allowBackToBackWrites)).toBe(false);
    expect(decideHardTimeoutAction(shared.supportsTypeAhead)).toBe('mark-ready');
  });

  it('does not take type-ahead away from other adapters when disableCliBypass is on', () => {
    const traexAdapter = createTraexAdapter('/bin/traex');
    const claudeAdapter = createClaudeCodeAdapter('/bin/claude');
    expect(isTypeAheadBlockedByBypass(traexAdapter, true)).toBe(false);
    expect(isTypeAheadBlockedByBypass(claudeAdapter, true)).toBe(false);
    const traex = resolvePtyInputPolicy(
      traexAdapter, true, false, isTypeAheadBlockedByBypass(traexAdapter, true),
    );
    const claude = resolvePtyInputPolicy(
      claudeAdapter, true, false, isTypeAheadBlockedByBypass(claudeAdapter, true),
    );
    expect(traex.supportsTypeAhead).toBe(true);
    expect(claude.supportsTypeAhead).toBe(true);
  });

  it('retains durable input barriers on a healthy type-ahead backend', () => {
    const policy = resolvePtyInputPolicy(createTraexAdapter('/bin/traex'), true);
    expect(pendingInputAllowsTypeAhead(policy.supportsTypeAhead, true, { content: 'correction' })).toBe(false);
    expect(pendingInputAllowsTypeAhead(policy.supportsTypeAhead, false, { content: 'delivery', dispatchAttempt: 1 })).toBe(false);
    expect(shouldStopPendingBatch({ content: 'first' }, { content: 'delivery', dispatchAttempt: 1 }, policy.allowBackToBackWrites)).toBe(true);
  });
});

describe('inspectPostTerminalComposer', () => {
  const adapter = createTraexAdapter('/bin/traex');
  const inspect = (screen: string) => inspectPostTerminalComposer(
    screen, adapter.busyPattern, adapter.staticBusyClearPattern!,
  );

  it('releases a fresh composer above tmux viewport padding', () => {
    const captured = '\x1b[32m❯ Ask TraeCode CLI to do anything\x1b[0m\nContext 65% left\n' + '\n'.repeat(48);
    expect(inspect(captured).ready).toBe(true);
  });

  it('holds when a queue marker follows an older composer', () => {
    expect(inspect('❯ Ask TraeCode CLI to do anything\nQueued for next turn\n' + '\n'.repeat(48)).ready).toBe(false);
  });

  it('releases when a new composer follows an old busy marker', () => {
    expect(inspect('Queued for next turn\n❯ Ask TraeCode CLI to do anything\n').ready).toBe(true);
  });

  it('does not accept a historical composer outside the visible content tail', () => {
    expect(inspect('❯ old prompt\n' + 'working output\n'.repeat(50)).ready).toBe(false);
  });

  it('holds an empty screen', () => {
    expect(inspect('\n'.repeat(50))).toEqual({ ready: false, busyAt: -1, composerAt: -1 });
  });
});
