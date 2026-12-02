import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import {
  decideFirstPromptTimeoutProgramStatus,
} from '../src/core/program-status-gate.js';
import {
  classifyStartupCommandComposer,
  claudeComposerHoldsExactCommand,
  decideStartupCommandHoldAction,
  verifyClaudeStartupComposerClean,
} from '../src/core/startup-command-recovery.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import type { ScreenRow } from '../src/utils/terminal-cells.js';
import type { CliAdapter } from '../src/adapters/cli/types.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const RULE = '─'.repeat(48);
const CLAUDE_READY = /❯/;
const CLAUDE_BUSY = /^\s*(?:⏵⏵|⏸).*·\s*esc to interrupt/m;

function rowsFromLines(lines: readonly string[], opts?: { dimRow?: number; dimFromCol?: number }): ScreenRow[] {
  return lines.map((line, rowIdx) =>
    Array.from(line).map((ch, colIdx) => ({
      ch,
      dim: opts?.dimRow === rowIdx && colIdx >= (opts.dimFromCol ?? 0),
      inverse: false,
    })),
  );
}

function makeClaudeAdapter(overrides: Partial<CliAdapter> = {}): CliAdapter {
  return {
    id: 'claude-code',
    resolvedBin: '/usr/bin/claude',
    buildArgs: () => [],
    writeInput: async () => {},
    readyPattern: CLAUDE_READY,
    busyPattern: CLAUDE_BUSY,
    supportsProgramStatus: true,
    systemHints: [],
    altScreen: false,
    ...overrides,
  };
}

describe('decideFirstPromptTimeoutProgramStatus', () => {
  const base = {
    programStatusActive: true,
    programStatusBlock: {} as { kind?: 'permission' | 'question' | 'auth'; msg?: string } | null,
    programStatusHeldWorking: false,
    elapsedMs: 15_000,
    hardTimeoutMs: 90_000,
    recheckMs: 5_000,
    programStatusQuietMs: 13_000,
    ptyQuietMs: 12_000,
    staleQuietMs: 45_000,
    ptyQuietThresholdMs: 2_000,
    composerVerifiedReady: true,
  };

  it('proceeds unchanged when program-status authority is inactive or idle', () => {
    expect(decideFirstPromptTimeoutProgramStatus({ ...base, programStatusActive: false })).toEqual({ action: 'proceed' });
    expect(decideFirstPromptTimeoutProgramStatus({ ...base, programStatusBlock: null, programStatusHeldWorking: false })).toEqual({ action: 'proceed' });
  });

  it('defers below hardTimeoutMs while program-status reports blocked or working', () => {
    expect(decideFirstPromptTimeoutProgramStatus(base)).toEqual({
      action: 'defer',
      state: 'blocked',
      waitMs: 5_000,
    });
    expect(decideFirstPromptTimeoutProgramStatus({
      ...base,
      elapsedMs: 88_000,
    })).toEqual({
      action: 'defer',
      state: 'blocked',
      waitMs: 2_000,
    });
    expect(decideFirstPromptTimeoutProgramStatus({
      ...base,
      programStatusBlock: null,
      programStatusHeldWorking: true,
    })).toEqual({
      action: 'defer',
      state: 'working',
      waitMs: 5_000,
    });
  });

  it('never overrides explicit permission/auth blocks at hardTimeoutMs', () => {
    for (const kind of ['permission', 'auth'] as const) {
      expect(decideFirstPromptTimeoutProgramStatus({
        ...base,
        programStatusBlock: { kind },
        elapsedMs: 90_000,
        programStatusQuietMs: 60_000,
        ptyQuietMs: 10_000,
        composerVerifiedReady: true,
      })).toEqual({
        action: 'hold-hard-timeout',
        state: 'blocked',
        reason: 'human-block',
      });
    }
  });

  it('holds at hardTimeoutMs when OSC/PTY is still active or composer is unverified', () => {
    expect(decideFirstPromptTimeoutProgramStatus({
      ...base,
      elapsedMs: 90_000,
      programStatusQuietMs: 10_000,
      ptyQuietMs: 10_000,
      composerVerifiedReady: true,
    })).toEqual({
      action: 'hold-hard-timeout',
      state: 'blocked',
      reason: 'still-active',
    });

    expect(decideFirstPromptTimeoutProgramStatus({
      ...base,
      elapsedMs: 90_000,
      programStatusQuietMs: 50_000,
      ptyQuietMs: 500,
      composerVerifiedReady: true,
    })).toEqual({
      action: 'hold-hard-timeout',
      state: 'blocked',
      reason: 'still-active',
    });

    expect(decideFirstPromptTimeoutProgramStatus({
      ...base,
      elapsedMs: 90_000,
      programStatusQuietMs: 50_000,
      ptyQuietMs: 10_000,
      composerVerifiedReady: false,
    })).toEqual({
      action: 'hold-hard-timeout',
      state: 'blocked',
      reason: 'composer-unverified',
    });
  });

  it('falls back to ready at hardTimeoutMs only when OSC+PTY are silent and composer is verified clean', () => {
    expect(decideFirstPromptTimeoutProgramStatus({
      ...base,
      elapsedMs: 90_000,
      programStatusQuietMs: 50_000,
      ptyQuietMs: 10_000,
      composerVerifiedReady: true,
    })).toEqual({
      action: 'fallback-ready',
      state: 'blocked',
    });
  });
});

describe('IdleDetector.releaseStaleStartupProgramStatus', () => {
  it('releases a pre-first-idle blocked/working hold cleanly, refuses while startupPending, and never releases a post-startup blocked gate', () => {
    const pendingDetector = new IdleDetector(makeClaudeAdapter({
      startupPendingPattern: /model:\s+loading/i,
      startupReadyPattern: /model:\s+claude/i,
    }));
    pendingDetector.feed('model: loading');
    pendingDetector.observeProgramStatus({ state: 'blocked' });
    expect(pendingDetector.isStartupPending()).toBe(true);
    expect(pendingDetector.releaseStaleStartupProgramStatus()).toBe(false);
    expect(pendingDetector.programStatusActive()).toBe(true);
    pendingDetector.dispose();

    const detector = new IdleDetector(makeClaudeAdapter());
    detector.observeProgramStatus({ state: 'blocked' });
    expect(detector.programStatusActive()).toBe(true);
    expect(detector.programStatusHeldBusy()).toBe(true);
    expect(detector.releaseStaleStartupProgramStatus()).toBe(true);
    expect(detector.programStatusActive()).toBe(false);
    expect(detector.programStatusHeldBusy()).toBe(false);
    expect(detector.programStatusBlock()).toBeNull();

    // Subsequent OSC report re-engages authority normally and publishes first idle.
    let idleCount = 0;
    detector.onIdle(() => { idleCount += 1; });
    detector.observeProgramStatus({ state: 'idle' });
    expect(idleCount).toBe(1);

    // After first idle, a blocked permission gate MUST NOT be released by the startup fallback.
    detector.observeProgramStatus({ state: 'blocked', kind: 'permission' });
    expect(detector.programStatusHeldBusy()).toBe(true);
    expect(detector.releaseStaleStartupProgramStatus()).toBe(false);
    expect(detector.programStatusActive()).toBe(true);
    expect(detector.programStatusBlock()).toEqual({ kind: 'permission' });
    detector.dispose();
  });
});

describe('claudeComposerHoldsExactCommand & classifyStartupCommandComposer', () => {
  it('matches exact startup command on plain rules, titled top rules, and paste-burst trailing newlines', () => {
    const plain = `Claude\n${RULE}\n❯ /effort xhigh\n${RULE}\n  ⏵⏵ bypass permissions on`;
    expect(claudeComposerHoldsExactCommand(plain, '/effort xhigh')).toEqual({ matched: true, singleLine: true });

    const titled = `Claude\n────────── my-session ──────────\n❯ /effort xhigh\n${RULE}\n  ⏵⏵ bypass permissions on`;
    expect(claudeComposerHoldsExactCommand(titled, '/effort xhigh')).toEqual({ matched: true, singleLine: true });

    const multiLine = `Claude\n${RULE}\n❯ /effort xhigh\n  \n${RULE}\n  ⏵⏵ bypass permissions on`;
    expect(claudeComposerHoldsExactCommand(multiLine, '/effort xhigh')).toEqual({ matched: true, singleLine: false });

    const edited = `Claude\n${RULE}\n❯ /effort xhigh please\n${RULE}\n  ⏵⏵ bypass permissions on`;
    expect(claudeComposerHoldsExactCommand(edited, '/effort xhigh')).toEqual({ matched: false, singleLine: false });
  });

  it('distinguishes empty/ghost composer, parked command, user draft, busy footer, selector footers, and dialogs', () => {
    const emptyLines = ['Claude', RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on'];
    expect(classifyStartupCommandComposer({
      cmd: '/effort xhigh',
      isClaudeFamily: true,
      readyPattern: CLAUDE_READY,
      busyPattern: CLAUDE_BUSY,
      cliId: 'claude-code',
      programStatusHeldBusy: false,
      confirmationOnScreen: null,
      screenCells: rowsFromLines(emptyLines),
    })).toEqual({ state: 'composer-empty', singleLine: false });

    // Raw text fallback path (empty vs non-empty).
    expect(verifyClaudeStartupComposerClean({
      rawScreenText: emptyLines.join('\n'),
      readyPattern: CLAUDE_READY,
      busyPattern: CLAUDE_BUSY,
      cliId: 'claude-code',
    })).toBe(true);
    expect(verifyClaudeStartupComposerClean({
      rawScreenText: `Claude\n${RULE}\n❯ /effort xhigh\n${RULE}\n  ⏵⏵ bypass permissions on`,
      readyPattern: CLAUDE_READY,
      busyPattern: CLAUDE_BUSY,
      cliId: 'claude-code',
    })).toBe(false);

    // Dim ghost suggestion counts as empty; plain typed draft counts as other-draft.
    const ghostLines = ['Claude', RULE, '❯ Try "fix tests"', RULE, '  ⏵⏵ bypass permissions on'];
    expect(verifyClaudeStartupComposerClean({
      screenCells: rowsFromLines(ghostLines, { dimRow: 2, dimFromCol: 2 }),
      readyPattern: CLAUDE_READY,
      busyPattern: CLAUDE_BUSY,
      cliId: 'claude-code',
    })).toBe(true);
    expect(classifyStartupCommandComposer({
      cmd: '/effort xhigh',
      isClaudeFamily: true,
      readyPattern: CLAUDE_READY,
      busyPattern: CLAUDE_BUSY,
      cliId: 'claude-code',
      programStatusHeldBusy: false,
      confirmationOnScreen: null,
      screenCells: rowsFromLines(ghostLines),
    })).toEqual({ state: 'other-draft', singleLine: false });

    // Confirmation dialog always yields dialog-blocking.
    expect(classifyStartupCommandComposer({
      cmd: '/effort xhigh',
      isClaudeFamily: true,
      readyPattern: CLAUDE_READY,
      busyPattern: CLAUDE_BUSY,
      cliId: 'claude-code',
      programStatusHeldBusy: false,
      confirmationOnScreen: 'leave',
      screenCells: rowsFromLines(emptyLines),
    })).toEqual({ state: 'dialog-blocking', singleLine: false });

    // Busy OSC status or busy footer yields busy.
    expect(classifyStartupCommandComposer({
      cmd: '/effort xhigh',
      isClaudeFamily: true,
      readyPattern: CLAUDE_READY,
      busyPattern: CLAUDE_BUSY,
      cliId: 'claude-code',
      programStatusHeldBusy: true,
      confirmationOnScreen: null,
      screenCells: rowsFromLines(['Claude', RULE, '❯ /effort xhigh', RULE, '  ⏵⏵ bypass permissions on']),
    })).toEqual({ state: 'busy', singleLine: false });
    expect(classifyStartupCommandComposer({
      cmd: '/effort xhigh',
      isClaudeFamily: true,
      readyPattern: CLAUDE_READY,
      busyPattern: CLAUDE_BUSY,
      cliId: 'claude-code',
      programStatusHeldBusy: false,
      confirmationOnScreen: null,
      screenCells: rowsFromLines(['Claude', RULE, '❯ /effort xhigh', RULE, '  ⏵⏵ bypass permissions on · esc to interrupt']),
    })).toEqual({ state: 'busy', singleLine: false });

    // Selector footer outranks framed command text (e.g. Ctrl+R history search).
    expect(classifyStartupCommandComposer({
      cmd: '/effort xhigh',
      isClaudeFamily: true,
      readyPattern: CLAUDE_READY,
      busyPattern: CLAUDE_BUSY,
      cliId: 'claude-code',
      programStatusHeldBusy: false,
      confirmationOnScreen: null,
      screenCells: rowsFromLines(['History', RULE, '❯ /effort xhigh', RULE, '  Enter to select · Esc to cancel']),
    })).toEqual({ state: 'dialog-blocking', singleLine: false });

    // Non-Claude adapters honor composerEmptyOverride without misparsing Claude rules.
    expect(classifyStartupCommandComposer({
      cmd: '/model opus',
      isClaudeFamily: false,
      readyPattern: undefined,
      busyPattern: undefined,
      cliId: 'codex',
      programStatusHeldBusy: false,
      confirmationOnScreen: null,
      rawScreenText: '› ',
      composerEmptyOverride: true,
    })).toEqual({ state: 'composer-empty', singleLine: false });
    expect(classifyStartupCommandComposer({
      cmd: '/model opus',
      isClaudeFamily: false,
      readyPattern: undefined,
      busyPattern: undefined,
      cliId: 'codex',
      programStatusHeldBusy: false,
      confirmationOnScreen: null,
      rawScreenText: 'transcript overlay',
      composerEmptyOverride: false,
    })).toEqual({ state: 'unknown', singleLine: false });
  });

  it('preserves token boundaries in exact-command matching: whitespace collapses but is never deleted', () => {
    // R3 P2-1 counterexample: deleting every whitespace/backslash made
    // `/effort xhigh` and the different draft `/effortx high` normalize equal,
    // so a human-edited draft could be auto-submitted.
    const collisionText = `Claude\n${RULE}\n❯ /effortx high\n${RULE}\n  ⏵⏵ bypass permissions on`;
    // On a non-match the helper returns singleLine:false by contract (same as
    // the edited-draft case); the classifier below reports the real row shape.
    expect(claudeComposerHoldsExactCommand(collisionText, '/effort xhigh')).toEqual({ matched: false, singleLine: false });

    const collisionCells = rowsFromLines(['Claude', RULE, '❯ /effortx high', RULE, '  ⏵⏵ bypass permissions on']);
    const collisionClassification = classifyStartupCommandComposer({
      cmd: '/effort xhigh',
      isClaudeFamily: true,
      readyPattern: CLAUDE_READY,
      busyPattern: CLAUDE_BUSY,
      cliId: 'claude-code',
      programStatusHeldBusy: false,
      confirmationOnScreen: null,
      screenCells: collisionCells,
    });
    expect(collisionClassification).toEqual({ state: 'other-draft', singleLine: false });
    // The classifier verdict feeds the decision table: an other-draft with an
    // observed idle edge must still wait (never auto-submit the edited draft).
    expect(decideStartupCommandHoldAction({
      nowMs: 25_000,
      heldSinceMs: 20_000,
      composerState: collisionClassification.state,
      commandSingleLine: collisionClassification.singleLine,
      sawCommandInComposer: true,
      programStatusActive: true,
      programStatusIdleObserved: true,
      webInputChanged: true,
      webSubmitChanged: false,
      webInputChangedSinceLastAction: true,
      webSubmitChangedSinceLastAction: false,
      sawCommandParkedAfterLastAction: false,
      webInputAfterLastParkedObservation: false,
      sinceLastWebInputMs: 4_000,
      emptyComposerSinceMs: 0,
      resubmitAttempts: 0,
      lastResubmitAtMs: 0,
      clearAttempted: false,
      clearAttemptedAtMs: 0,
      stuckNoticeSent: false,
      isClaudeFamily: true,
    })).toEqual({ action: 'wait' });

    // Positive controls: rendering whitespace gaps (double space / tab) and a
    // blank continuation row must still match the true command.
    const spacedText = `Claude\n${RULE}\n❯ /effort  xhigh\n${RULE}\n  ⏵⏵ bypass permissions on`;
    expect(claudeComposerHoldsExactCommand(spacedText, '/effort xhigh')).toEqual({ matched: true, singleLine: true });
    const tabbedText = `Claude\n${RULE}\n❯ /effort\txhigh\n${RULE}\n  ⏵⏵ bypass permissions on`;
    expect(claudeComposerHoldsExactCommand(tabbedText, '/effort xhigh')).toEqual({ matched: true, singleLine: true });
    const blankWrapText = ['Claude', RULE, '❯ /effort xhigh', '  ', RULE, '  ⏵⏵ bypass permissions on'].join('\n');
    expect(claudeComposerHoldsExactCommand(blankWrapText, '/effort xhigh')).toEqual({ matched: true, singleLine: false });
  });
});

describe('decideStartupCommandHoldAction', () => {
  const base = {
    nowMs: 30_000,
    heldSinceMs: 20_000,
    composerState: 'command-parked' as const,
    commandSingleLine: true,
    sawCommandInComposer: true,
    programStatusActive: true,
    programStatusIdleObserved: false,
    webInputChanged: false,
    webSubmitChanged: false,
    webInputChangedSinceLastAction: false,
    webSubmitChangedSinceLastAction: false,
    sinceLastWebInputMs: Number.POSITIVE_INFINITY,
    emptyComposerSinceMs: 0,
    resubmitAttempts: 0,
    lastResubmitAtMs: 0,
    sawCommandParkedAfterLastAction: false,
    webInputAfterLastParkedObservation: true,
    clearAttempted: false,
    clearAttemptedAtMs: 0,
    stuckNoticeSent: false,
    isClaudeFamily: true,
  };

  it('never acts on dialog-blocking, busy, other-draft, or unknown states', () => {
    for (const composerState of ['dialog-blocking', 'busy', 'other-draft', 'unknown'] as const) {
      expect(decideStartupCommandHoldAction({
        ...base,
        composerState,
        programStatusIdleObserved: true,
        nowMs: 200_000,
      })).toEqual({ action: 'wait' });
    }
  });

  it('resubmits parked command immediately (bounded with cooldown) on late program-status idle', () => {
    expect(decideStartupCommandHoldAction({
      ...base,
      nowMs: 21_000,
      programStatusIdleObserved: true,
    })).toEqual({
      action: 'resubmit',
      reason: 'program-status-idle-parked',
      attempt: 1,
      maxAttempts: 2,
    });

    expect(decideStartupCommandHoldAction({
      ...base,
      nowMs: 22_500,
      programStatusIdleObserved: true,
      resubmitAttempts: 1,
      lastResubmitAtMs: 21_000,
    })).toEqual({ action: 'wait' });

    expect(decideStartupCommandHoldAction({
      ...base,
      nowMs: 24_000,
      programStatusIdleObserved: true,
      resubmitAttempts: 1,
      lastResubmitAtMs: 21_000,
    })).toEqual({
      action: 'resubmit',
      reason: 'program-status-idle-parked',
      attempt: 2,
      maxAttempts: 2,
    });
  });

  it('preserves initial human hold window on non-OSC CLIs before screen-idle resubmit', () => {
    expect(decideStartupCommandHoldAction({
      ...base,
      programStatusActive: false,
      nowMs: 21_500,
    })).toEqual({ action: 'wait' });

    expect(decideStartupCommandHoldAction({
      ...base,
      programStatusActive: false,
      nowMs: 30_000,
    })).toEqual({
      action: 'resubmit',
      reason: 'screen-idle-parked',
      attempt: 1,
      maxAttempts: 2,
    });
  });

  it('clears untouched single-line command once after resubmits exhaust, skips only when Ctrl-U actually emptied it, and warns on multi-line drafts', () => {
    expect(decideStartupCommandHoldAction({
      ...base,
      nowMs: 30_000,
      programStatusIdleObserved: true,
      resubmitAttempts: 2,
      lastResubmitAtMs: 25_000,
    })).toEqual({
      action: 'clear-parked',
      reason: 'resubmits-exhausted',
    });

    // Promptly emptied after Ctrl-U -> cleared-by-recovery.
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      nowMs: 34_000,
      resubmitAttempts: 2,
      lastResubmitAtMs: 25_000,
      clearAttempted: true,
      clearAttemptedAtMs: 30_000,
      emptyComposerSinceMs: 31_000,
    })).toEqual({
      action: 'skip',
      reason: 'cleared-by-recovery',
    });

    // If Ctrl-U failed to empty it and a human later pressed Enter (webSubmitChangedSinceLastAction),
    // wait out postResubmitGraceMs so a slow confirmation dialog is never raced.
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      nowMs: 41_000,
      resubmitAttempts: 2,
      lastResubmitAtMs: 25_000,
      clearAttempted: true,
      clearAttemptedAtMs: 30_000,
      emptyComposerSinceMs: 37_000,
      webInputChanged: true,
      webSubmitChanged: true,
      webInputChangedSinceLastAction: true,
      webSubmitChangedSinceLastAction: true,
      sinceLastWebInputMs: 4_000,
    })).toEqual({ action: 'wait' });

    // Multi-line parked draft after resubmits exhaust warns once instead of blindly overwriting.
    expect(decideStartupCommandHoldAction({
      ...base,
      commandSingleLine: false,
      nowMs: 30_000,
      programStatusIdleObserved: true,
      resubmitAttempts: 2,
      lastResubmitAtMs: 25_000,
    })).toEqual({
      action: 'warn-stuck',
      reason: 'resubmits-exhausted',
    });
  });

  it('withholds the one-shot Ctrl-U clear after any Web terminal input since the write and warns instead', () => {
    // A browser/Web-terminal keystroke after the command write means a human
    // may be editing this composer. Even when the exact command text still
    // matches and input has settled past the 3s quiet window, recovery must
    // not send Ctrl-U; it warns once and keeps the queue safely held.
    expect(decideStartupCommandHoldAction({
      ...base,
      nowMs: 40_000,
      programStatusIdleObserved: true,
      resubmitAttempts: 2,
      lastResubmitAtMs: 25_000,
      webInputChanged: true,
      sinceLastWebInputMs: 10_000,
    })).toEqual({
      action: 'warn-stuck',
      reason: 'resubmits-exhausted',
    });
    // The same exhausted state with no Web terminal input still takes the
    // single safe Ctrl-U clear (positive control for the guard above).
    expect(decideStartupCommandHoldAction({
      ...base,
      nowMs: 40_000,
      programStatusIdleObserved: true,
      resubmitAttempts: 2,
      lastResubmitAtMs: 25_000,
      webInputChanged: false,
      sinceLastWebInputMs: Number.POSITIVE_INFINITY,
    })).toEqual({
      action: 'clear-parked',
      reason: 'resubmits-exhausted',
    });
  });

  it('distinguishes non-submit Web clear (fast 3s skip) from Web Enter / tmux clear (full 20s dialog-safe grace)', () => {
    // Non-submit Web terminal clear (Backspace / Ctrl-U, NO Enter) -> skips after 3s empty settle.
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      nowMs: 24_000,
      emptyComposerSinceMs: 22_000,
      webInputChanged: true,
      webSubmitChanged: false,
      sinceLastWebInputMs: 3_000,
    })).toEqual({ action: 'wait' });
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      nowMs: 25_000,
      emptyComposerSinceMs: 22_000,
      webInputChanged: true,
      webSubmitChanged: false,
      sinceLastWebInputMs: 3_000,
    })).toEqual({
      action: 'skip',
      reason: 'cleared-from-composer',
    });

    // Human pressed Enter in Web terminal -> composer empties while Claude prepares a slow 4s+
    // PreModelSwitch/warm-cache dialog. Must NOT skip at 3s–19s!
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      nowMs: 26_000,
      emptyComposerSinceMs: 22_000,
      webInputChanged: true,
      webSubmitChanged: true,
      sinceLastWebInputMs: 4_000,
    })).toEqual({ action: 'wait' });
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      nowMs: 42_000,
      emptyComposerSinceMs: 22_000,
      webInputChanged: true,
      webSubmitChanged: true,
      sinceLastWebInputMs: 20_000,
    })).toEqual({
      action: 'skip',
      reason: 'cleared-from-composer',
    });

    // Direct tmux attach (no Web input): cannot distinguish Enter from Backspace,
    // so wait full postResubmitGraceMs (20s) before skipping.
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      nowMs: 26_000,
      emptyComposerSinceMs: 22_000,
    })).toEqual({ action: 'wait' });
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      nowMs: 42_000,
      emptyComposerSinceMs: 22_000,
    })).toEqual({
      action: 'skip',
      reason: 'cleared-from-composer',
    });

    // After our OWN resubmit emptied composer: non-submit Web clear skips immediately,
    // but only when the exact command was re-observed parked after that action
    // (the complete parked -> human-cleared sequence).
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      nowMs: 29_000,
      resubmitAttempts: 1,
      lastResubmitAtMs: 22_000,
      emptyComposerSinceMs: 25_500,
      webInputChanged: true,
      webInputChangedSinceLastAction: true,
      webSubmitChangedSinceLastAction: false,
      sawCommandParkedAfterLastAction: true,
      sinceLastWebInputMs: 3_500,
    })).toEqual({
      action: 'skip',
      reason: 'cleared-from-composer',
    });
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      nowMs: 29_000,
      resubmitAttempts: 1,
      lastResubmitAtMs: 22_000,
      emptyComposerSinceMs: 25_500,
      webInputChanged: true,
      webSubmitChanged: true,
      webInputChangedSinceLastAction: true,
      webSubmitChangedSinceLastAction: true,
      sinceLastWebInputMs: 3_500,
    })).toEqual({ action: 'wait' });
  });

  it('does not let non-Enter Web keys after an already-empty auto-resubmit bypass the confirmation grace', () => {
    // R3 P2-2 counterexample: our resubmit at 20s was accepted and the
    // composer is already empty; the user then presses Escape/arrows (non
    // submit Web input). With no post-action parked re-observation, the 3s
    // human-clear fast path must not fire and the full 20s grace applies.
    const afterAutoSubmit = {
      ...base,
      composerState: 'composer-empty' as const,
      sawCommandInComposer: false,
      resubmitAttempts: 1,
      lastResubmitAtMs: 20_000,
      webInputChanged: true,
      webInputChangedSinceLastAction: true,
      webSubmitChangedSinceLastAction: false,
      sawCommandParkedAfterLastAction: false,
    };
    // 5s after the auto submit, last Web input quiet 4s, empty settled:
    // still inside the post-resubmit grace -> wait (not cleared-from-composer).
    expect(decideStartupCommandHoldAction({
      ...afterAutoSubmit,
      nowMs: 25_000,
      emptyComposerSinceMs: 21_000,
      sinceLastWebInputMs: 4_000,
    })).toEqual({ action: 'wait' });
    // Past the full grace with the composer still empty and unconfirmed ->
    // the ordinary retry-exhausted release, not the human-clear fast reason.
    expect(decideStartupCommandHoldAction({
      ...afterAutoSubmit,
      nowMs: 42_000,
      emptyComposerSinceMs: 21_000,
      sinceLastWebInputMs: 20_000,
    })).toEqual({ action: 'skip', reason: 'unconfirmed-after-retry' });

    // Positive control: the auto action left the exact command parked (it was
    // re-observed after the action), then a non-Enter Web edit cleared it ->
    // the complete parked -> cleared sequence legitimately takes the 3s path.
    expect(decideStartupCommandHoldAction({
      ...afterAutoSubmit,
      sawCommandParkedAfterLastAction: true,
      nowMs: 29_000,
      emptyComposerSinceMs: 25_500,
      sinceLastWebInputMs: 3_500,
    })).toEqual({ action: 'skip', reason: 'cleared-from-composer' });

    // A Web Enter after the auto action always waits the full grace even if
    // the parked flag is set (Enter may approve a slow confirmation dialog).
    expect(decideStartupCommandHoldAction({
      ...afterAutoSubmit,
      sawCommandParkedAfterLastAction: true,
      webSubmitChanged: true,
      webSubmitChangedSinceLastAction: true,
      nowMs: 29_000,
      emptyComposerSinceMs: 25_500,
      sinceLastWebInputMs: 3_500,
    })).toEqual({ action: 'wait' });
  });

  it('requires a post-write parked observation ordered before the Web clear for the initial-write fast path', () => {
    // R4 P2 counterexample: the initial command was accepted and emptied the
    // composer immediately (never observed parked) while its execution record
    // is unreadable; the user sends a non-Enter key (Escape) on the empty
    // composer and a slow confirmation page paints seconds later. The 3s
    // human-clear fast path must not fire on the initial-write branch.
    const initialAmbiguous = {
      ...base,
      composerState: 'composer-empty' as const,
      sawCommandInComposer: false,
      programStatusIdleObserved: true,
      webInputChanged: true,
      webSubmitChanged: false,
      webInputChangedSinceLastAction: false,
      webSubmitChangedSinceLastAction: false,
      sawCommandParkedAfterLastAction: false,
      webInputAfterLastParkedObservation: false,
    };
    // 5s into the hold, empty settled and Web input quiet 4s -> wait.
    expect(decideStartupCommandHoldAction({
      ...initialAmbiguous,
      nowMs: 25_000,
      heldSinceMs: 20_000,
      emptyComposerSinceMs: 21_000,
      sinceLastWebInputMs: 4_000,
    })).toEqual({ action: 'wait' });
    // At the bounded empty cap the queue is released with the cap reason,
    // never attributed to a human clear.
    expect(decideStartupCommandHoldAction({
      ...initialAmbiguous,
      nowMs: 80_000,
      heldSinceMs: 20_000,
      emptyComposerSinceMs: 21_000,
      sinceLastWebInputMs: 60_000,
    })).toEqual({ action: 'skip', reason: 'empty-hold-cap' });

    // Positive control: the initial command was observed parked after the
    // write AND a non-Enter Web input happened after that parked observation
    // before the composer emptied -> the 3s fast clear stays valid.
    expect(decideStartupCommandHoldAction({
      ...initialAmbiguous,
      sawCommandInComposer: true,
      webInputAfterLastParkedObservation: true,
      nowMs: 25_000,
      heldSinceMs: 20_000,
      emptyComposerSinceMs: 22_000,
      sinceLastWebInputMs: 3_000,
    })).toEqual({ action: 'skip', reason: 'cleared-from-composer' });

    // A parked observation without a subsequent Web input (box emptied by
    // the CLI itself) must not take the human-clear fast path either.
    expect(decideStartupCommandHoldAction({
      ...initialAmbiguous,
      sawCommandInComposer: true,
      webInputAfterLastParkedObservation: false,
      nowMs: 25_000,
      heldSinceMs: 20_000,
      emptyComposerSinceMs: 22_000,
      sinceLastWebInputMs: Number.POSITIVE_INFINITY,
    })).toEqual({ action: 'wait' });
  });

  it('never replays a full command on an ambiguous empty composer; releases via the bounded empty-hold cap', () => {
    // Empty composer with no observed park, no Web submit and no prior action
    // of ours. A late OSC busy->idle edge here is equally consistent with the
    // command's own accepted turn completing while its execution record is
    // missing/unreadable; re-typing would double-execute non-idempotent
    // startup commands. The state machine must wait, then skip at the cap.
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      sawCommandInComposer: false,
      programStatusIdleObserved: true,
      nowMs: 25_000,
      emptyComposerSinceMs: 21_000,
    })).toEqual({ action: 'wait' });

    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      sawCommandInComposer: false,
      programStatusIdleObserved: true,
      nowMs: 80_000,
      emptyComposerSinceMs: 20_000,
    })).toEqual({
      action: 'skip',
      reason: 'empty-hold-cap',
    });

    // Non-OSC empty composer at 4s into hold keeps waiting for late confirmation dialogs; releases at 60s cap.
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      sawCommandInComposer: false,
      programStatusActive: false,
      nowMs: 24_000,
      emptyComposerSinceMs: 20_000,
    })).toEqual({ action: 'wait' });
    expect(decideStartupCommandHoldAction({
      ...base,
      composerState: 'composer-empty',
      sawCommandInComposer: false,
      programStatusActive: false,
      nowMs: 80_000,
      emptyComposerSinceMs: 20_000,
    })).toEqual({
      action: 'skip',
      reason: 'empty-hold-cap',
    });
  });
});

describe('worker startup program-status and hold seams', () => {
  it('probeBusyPatternIdle refuses when OSC reports blocked, but does not trip when programStatusBlock is null or omitted on a stub', () => {
    const markPromptReadyFromBusyProbe = vi.fn();
    const baseScope = (idleDetector: Record<string, unknown>) => ({
      traexQuestionHoldsIdle: () => false,
      idleDetector,
      cliSpawnGeneration: 1,
      currentBotmuxTurnId: 'om_1',
      currentBotmuxDispatchAttempt: undefined,
      backend: {},
      lastSpawnEffectiveCliSessionId: undefined,
      lastInitConfig: { cliId: 'claude-code' },
      cliAdapter: { id: 'claude-code', busyPattern: CLAUDE_BUSY, readyPattern: CLAUDE_READY },
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      captureBackendScreen: () => `${RULE}\n❯ \n${RULE}\n  ⏵⏵ bypass permissions on`,
      busyProbeRegion: (s: string) => s,
      stripAnsiScreenText: (s: string) => s,
      reattachedTurnStillOpen: () => false,
      openClaudeLifecycleTurn: () => undefined,
      markPromptReadyFromBusyProbe,
      isPromptReady: false,
      busyReadyDeferral: { active: false },
      scheduleBusyPatternIdleProbe: vi.fn(),
      log: vi.fn(),
    });

    const blockedScope = baseScope({
      programStatusActive: () => true,
      programStatusBlock: () => ({}),
    });
    const probeBlocked = loadWorkerFunction<(source: string, be: any, opts?: any) => boolean>('probeBusyPatternIdle', blockedScope);
    expect(probeBlocked('Claude first-prompt-timeout', blockedScope.backend, { requireReadyPattern: true })).toBe(false);
    expect(markPromptReadyFromBusyProbe).not.toHaveBeenCalled();

    // Stub omitting programStatusBlock (undefined) must NOT be treated as blocked.
    const omittedScope = baseScope({
      programStatusActive: () => true,
    });
    const probeOmitted = loadWorkerFunction<(source: string, be: any, opts?: any) => boolean>('probeBusyPatternIdle', omittedScope);
    expect(probeOmitted('Claude first-prompt-timeout', omittedScope.backend, { requireReadyPattern: true })).toBe(true);
    expect(markPromptReadyFromBusyProbe).toHaveBeenCalledOnce();
  });

  it('startupProgramStatusBlocksDelivery holds fresh startup blocked/working, holds reattach/argv blocked, and preserves Pi argv / reattach working turns', () => {
    const make = (opts: { active: boolean; busy: boolean; block: unknown; argvSeed?: boolean; argvBusy?: boolean }) =>
      loadWorkerFunction<(isReattach: boolean) => boolean>('startupProgramStatusBlocksDelivery', {
        idleDetector: {
          programStatusActive: () => opts.active,
          programStatusHeldBusy: () => opts.busy,
          programStatusBlock: () => opts.block,
        },
        spawnArgvNeedsWorkingSeed: opts.argvSeed ?? false,
        spawnArgvInitialPromptBusy: opts.argvBusy ?? false,
      });

    expect(make({ active: true, busy: true, block: {} })(false)).toBe(true);
    expect(make({ active: true, busy: true, block: {} })(true)).toBe(true);
    expect(make({ active: true, busy: true, block: {}, argvSeed: true })(false)).toBe(true);
    expect(make({ active: true, busy: true, block: null })(false)).toBe(true);
    // Reattach or argv opening turn emitting state=working stays on its established path.
    expect(make({ active: true, busy: true, block: null })(true)).toBe(false);
    expect(make({ active: true, busy: true, block: null, argvSeed: true })(false)).toBe(false);
    expect(make({ active: true, busy: true, block: null, argvBusy: true })(false)).toBe(false);
  });

  it('completeConfirmedStartupCommandHold clears hold even with an empty queue and does not force isPromptReady while busy', () => {
    const clearTimer = vi.fn();
    const restore = vi.fn();
    const flush = vi.fn();
    const hold: any = { cmd: '/effort xhigh', backend: {}, timer: null };
    const scope: Record<string, any> = {
      startupCommandAckHold: hold,
      startupCommandCursor: 0,
      hasRunStartupCommands: false,
      lastInitConfig: { startupCommands: ['/effort xhigh'] },
      hasPendingInputForFlush: () => false,
      canSafelyRestoreReadinessAfterStartupHold: () => false,
      restoreSessionRenameReadiness: restore,
      flushPending: flush,
      clearStartupCommandAckHold: () => { clearTimer(); scope.startupCommandAckHold = null; },
      log: vi.fn(),
    };
    const complete = loadWorkerFunction<(h: any) => void>('completeConfirmedStartupCommandHold', scope);
    complete(hold);
    expect(scope.startupCommandAckHold).toBeNull();
    expect(scope.startupCommandCursor).toBe(1);
    expect(scope.hasRunStartupCommands).toBe(true);
    expect(restore).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
  });
});

describe('SessionController.ingest & sessionEventMetadata admission for queued startup user_notify', () => {
  it('admits bound launcher callback after in-process rebind (including pending rebind and multi-attempt durable turns) while rejecting unbound, replaced, and forged notices', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-sc-gateway-'));
    const appId = 'cli_a1b2c3d4e5f60001';
    const store = new SessionContractStore(dir, appId);
    try {
      const ref = { appId, sessionId: 'sess-test-1' };
      const ds = {
        larkAppId: appId,
        chatId: 'oc_test',
        session: { sessionId: ref.sessionId, larkAppId: appId, status: 'active' },
        cliReadyGeneration: 0,
      } as DaemonSession;
      const controller = new SessionController(ds, store);
      const worker = controller.bindWorker(1).worker;
      const attempt1 = controller.admitInput('om_durable_1', 1);
      const attempt2 = controller.admitInput('om_durable_1', 2);

      const scope = new WorkerSessionEventScope(ref, worker);
      scope.noteAdmission({ ref: attempt1, phase: 'queued' });
      scope.noteAdmission({ ref: attempt2, phase: 'queued' });
      const launcher = scope.beginRuntime(undefined, 'physical-cli-1');
      const launcherRuntime = controller.reserveBinding(launcher.bindingId, worker);
      controller.bindRuntime(launcher.bindingId, worker, {
        backend: 'tmux', physicalId: '100:start1', nativeSessionId: 'native-1', proof: 'process_start',
      });
      scope.assign(launcher.bindingId, launcherRuntime);

      // Pending (unassigned) in-process rebind: notice from launcher binding falls back to assigned predecessor.
      const pendingRebind = scope.beginRuntime(undefined, launcher.physicalId);
      const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', {
        workerSessionEventScope: scope,
        isStructuredNoticeProtocolMessage: () => false,
      });
      const duringPending = scope.run(launcher, () => metadata({
        type: 'user_notify',
        kind: 'input_not_submitted',
        turnId: attempt2.turnId,
        dispatchAttempt: 2,
        message: 'startup command held during pending rebind',
      }));
      expect(duringPending.sessionContract.scope.runtime).toEqual(launcherRuntime);
      expect(duringPending.sessionContract.scope.execution).toEqual(attempt2);
      expect(controller.ingest(duringPending, worker)).toMatchObject({ kind: 'current' });

      // Complete in-process relay rebind (with continuesBindingId).
      const realRuntime = controller.reserveBinding(pendingRebind.bindingId, worker);
      controller.bindRuntime(pendingRebind.bindingId, worker, {
        backend: 'tmux', physicalId: '200:start2', nativeSessionId: 'native-1', proof: 'process_start',
      }, undefined, launcher.bindingId);
      scope.assign(pendingRebind.bindingId, realRuntime);

      // Bound launcher callback after rebind resolves live same-process binding & exact attempt 2 (no phantom execution).
      const afterRebind = scope.run(launcher, () => metadata({
        type: 'user_notify',
        kind: 'input_not_submitted',
        turnId: attempt2.turnId,
        dispatchAttempt: 2,
        message: 'startup command held after rebind',
      }));
      expect(afterRebind.sessionContract.scope.runtime).toEqual(realRuntime);
      expect(afterRebind.sessionContract.scope.execution).toEqual(attempt2);
      expect(controller.ingest(afterRebind, worker)).toMatchObject({ kind: 'current' });
      // Zero phantom un-attempted execution minted; only the two real attempts exist.
      expect(store.executions(ref, attempt2.turnId)).toHaveLength(0);
      expect(store.executions(ref).filter(e => e.ref.turnId === attempt2.turnId)).toHaveLength(2);

      // Unbound callback (outside scope.run) MUST NOT borrow current runtime — fail closed.
      const unboundWire = metadata({
        type: 'user_notify',
        kind: 'input_not_submitted',
        turnId: attempt2.turnId,
        dispatchAttempt: 2,
        message: 'unbound notice',
      });
      expect(unboundWire.sessionContract.scope.runtime).toBeUndefined();
      expect(controller.ingest(unboundWire, worker)).toMatchObject({
        kind: 'reject',
        reason: 'runtime_scope_missing',
      });

      // Forged executionId is still rejected.
      const forged = structuredClone(afterRebind);
      forged.sessionContract.scope.execution.executionId = 'forged-exec';
      expect(controller.ingest(forged, worker)).toMatchObject({
        kind: 'reject',
        reason: 'execution_scope_unproven',
      });

      // Replaced physical process callback is STILL rejected.
      const replaced = scope.beginRuntime(undefined, 'physical-cli-2');
      const replacedRuntime = controller.reserveBinding(replaced.bindingId, worker);
      controller.bindRuntime(replaced.bindingId, worker, {
        backend: 'tmux', physicalId: '300:start3', nativeSessionId: 'native-2', proof: 'process_start',
      });
      scope.assign(replaced.bindingId, replacedRuntime);
      const staleTurnWire = scope.run(launcher, () => metadata({
        type: 'user_notify',
        kind: 'input_not_submitted',
        turnId: attempt2.turnId,
        dispatchAttempt: 2,
        message: 'stale notice',
      }));
      expect(staleTurnWire.sessionContract.scope.runtime).toEqual(launcherRuntime);
      expect(controller.ingest(staleTurnWire, worker)).toMatchObject({
        kind: 'reject',
        reason: 'execution_scope_unproven',
      });
      const staleTurnlessWire = scope.run(launcher, () => metadata({
        type: 'user_notify',
        kind: 'input_not_submitted',
        message: 'stale turnless notice',
      }));
      expect(controller.ingest(staleTurnlessWire, worker)).toMatchObject({
        kind: 'reject',
        reason: 'stale_runtime_scope',
      });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
