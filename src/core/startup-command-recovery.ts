/**
 * Pure composer classification and bounded recovery state machine for a held
 * startup command (`startupCommandAckHold`).
 *
 * When a startup command (e.g. `/effort xhigh`) fails to record execution
 * evidence within `STARTUP_COMMAND_ACK_TIMEOUT_MS`, the worker holds queued
 * user prompts behind it so they cannot concatenate onto an unsubmitted
 * command. Historically that hold only polled `confirmed()` forever — if the
 * command sat unsubmitted in the composer until a later OSC 7501 `idle` edge,
 * or if a person manually cleared the composer in the Web terminal, queued
 * user messages deadlocked permanently.
 *
 * This module keeps the classification and recovery rules side-effect-free and
 * clock-injectable:
 *  - Never interferes with a confirmation dialog (`accept` / `leave`), action
 *    prompt, selector, stuck page, busy CLI, or unrelated human draft.
 *  - Automatically presses submit (bounded) when a late deterministic idle edge
 *    (or non-OSC grace timeout) finds our exact command still parked.
 *  - Attempts at most one `C-u` clear on our exact untouched single-line
 *    command after resubmits are exhausted, and only releases once a follow-up
 *    read verifies the composer is cleanly empty.
 *  - Detects manual user clearing (observed parked → empty, or Web terminal
 *    activity → empty, continuously settled so a fast confirmation dialog is
 *    never raced) and skips the non-blocking startup command so user messages
 *    never deadlock permanently.
 */
import { claudeActionPrompt, screenHasUnresolvedPermissionQuestion } from '../services/claude-action-prompt.js';
import { CLAUDE_STRIPPED_INVISIBLE_RE } from '../services/claude-transcript.js';
import { busyProbeRegion } from '../utils/busy-probe.js';
import { stripAnsiScreenText } from '../utils/idle-detector.js';
import { lastInputBox, screenShowsFramedPrompt } from '../utils/input-gate.js';
import { classifyStuckPage } from '../utils/stuck-detector.js';
import { screenRowText, type ScreenRow } from '../utils/terminal-cells.js';
import { composerContent, screenRowsText, screenShowsSelectorFooter } from './prompt-cache-keepalive-gate.js';
import { STARTUP_COMMAND_ACK_TIMEOUT_MS } from './startup-commands.js';

/** Maximum automatic submit-key retries for a parked startup command. */
export const STARTUP_CMD_MAX_RESUBMITS = 2;
/** Maximum full command re-sends when a late `program-status` idle finds the
 *  composer cleanly empty (proving the initial write was dropped). */
export const STARTUP_CMD_MAX_RESENDS = 1;
/** Minimum spacing between automatic submit/re-send attempts. */
export const STARTUP_CMD_RESUBMIT_COOLDOWN_MS = 3_000;
/** Continuous empty-composer + quiet-web-input settle required before treating
 *  a startup command as cleared/dropped (prevents racing a dialog draw). */
export const STARTUP_CMD_EMPTY_SETTLE_MS = 3_000;
/** How long a non-OSC CLI stays in hold before automatic resubmit of a parked
 *  command starts (preserves the initial human-inspection hold window). */
export const STARTUP_CMD_NON_OSC_RESUBMIT_DELAY_MS = 10_000;
/** Hard cap for an unconfirmed startup command on a continuously clean, empty
 *  composer with no dialog (e.g. a silent drop on a non-OSC CLI). Must exceed
 *  late cache-switch dialog delays (test scenario B: 4s past the 20s hold). */
export const STARTUP_CMD_EMPTY_HOLD_CAP_MS = 60_000;

export type StartupCommandComposerState =
  | 'command-parked'
  | 'composer-empty'
  | 'dialog-blocking'
  | 'other-draft'
  | 'busy'
  | 'unknown';

export interface StartupCommandComposerClassification {
  state: StartupCommandComposerState;
  /** True only when `state === 'command-parked'` and the input box has a
   *  single row between its rules (safe target for a single-line `C-u` clear). */
  singleLine: boolean;
}

function compactCommandText(text: string): string {
  return text.replace(CLAUDE_STRIPPED_INVISIBLE_RE, '').replace(/[\s\\]+/g, '');
}

function singleMatch(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
}

function lastPromptRowIndex(rows: readonly ScreenRow[], readyPattern: RegExp): number {
  const pattern = singleMatch(readyPattern);
  for (let y = rows.length - 1; y >= 0; y--) {
    if (pattern.test(screenRowText(rows[y]))) return y;
  }
  return -1;
}

/**
 * Whether Claude's bottom-most framed input box holds `cmd` and nothing else
 * (tolerating whitespace, invisible chars, and soft-newline `\` wrappers).
 * Uses `lastInputBox` so titled top rules (renamed sessions, effort tags) work
 * identically to plain horizontal rules.
 */
export function claudeComposerHoldsExactCommand(
  screenText: string,
  cmd: string,
): { matched: boolean; singleLine: boolean } {
  const target = compactCommandText(cmd);
  if (!target) return { matched: false, singleLine: false };
  const stripped = stripAnsiScreenText(screenText);
  const box = lastInputBox(stripped);
  if (!box) return { matched: false, singleLine: false };
  const lines = stripped.split('\n');
  const inner = lines.slice(box.top + 1, box.bottom);
  const firstNonBlank = inner.findIndex(line => line.trim() !== '');
  if (firstNonBlank < 0) return { matched: false, singleLine: false };
  const strippedLines = inner.map((line, idx) =>
    idx === firstNonBlank ? line.replace(/^\s*❯/, '') : line,
  );
  const body = compactCommandText(strippedLines.join('\n'));
  if (body !== target) return { matched: false, singleLine: false };
  return { matched: true, singleLine: inner.length === 1 };
}

/**
 * Positive check that a Claude-family live screen shows a clean, empty (or
 * dim-ghost-only), framed composer with no blocking dialog, action prompt,
 * selector footer, stuck page, or busy footer.
 *
 * Shared by both the first-prompt hard-cap program-status fallback and
 * startup-command hold classification so they cannot drift.
 */
export function verifyClaudeStartupComposerClean(input: {
  screenCells?: readonly ScreenRow[];
  rawScreenText?: string;
  readyPattern: RegExp | undefined;
  busyPattern: RegExp | undefined;
  cliId?: string;
}): boolean {
  if (!input.readyPattern) return false;
  const text = input.screenCells && input.screenCells.length > 0
    ? screenRowsText(input.screenCells)
    : stripAnsiScreenText(input.rawScreenText ?? '');
  if (!text.trim()) return false;
  if (classifyStuckPage(text) !== undefined) return false;
  if (claudeActionPrompt(text, { footerAnywhere: true })) return false;
  if (screenHasUnresolvedPermissionQuestion(text)) return false;
  if (screenShowsSelectorFooter(text)) return false;
  if (input.busyPattern && input.busyPattern.test(busyProbeRegion(text, input.cliId))) return false;
  if (!screenShowsFramedPrompt(text, input.readyPattern)) return false;
  if (input.screenCells && input.screenCells.length > 0) {
    const promptRow = lastPromptRowIndex(input.screenCells, input.readyPattern);
    if (promptRow < 0) return false;
    return composerContent(input.screenCells[promptRow], input.readyPattern) !== 'draft';
  }
  const lines = text.split('\n');
  const pattern = singleMatch(input.readyPattern);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = pattern.exec(lines[i]!);
    if (!m) continue;
    const remainder = `${lines[i]!.slice(0, m.index)}${lines[i]!.slice(m.index + m[0].length)}`.trim();
    return remainder.length === 0;
  }
  return false;
}

export interface ClassifyStartupCommandComposerInput {
  cmd: string;
  isClaudeFamily: boolean;
  readyPattern: RegExp | undefined;
  busyPattern: RegExp | undefined;
  cliId?: string;
  programStatusHeldBusy: boolean;
  confirmationOnScreen: 'accept' | 'leave' | null;
  screenCells?: readonly ScreenRow[];
  rawScreenText?: string;
  /** Positive non-Claude empty-composer verdict (must exclude overlays such as
   *  Codex's Ctrl+T transcript viewer). */
  composerEmptyOverride?: boolean;
}

/** Classify the live terminal state for a held startup command. Fail-closed:
 *  unreadable or unrecognized screens return `'unknown'`. */
export function classifyStartupCommandComposer(
  input: ClassifyStartupCommandComposerInput,
): StartupCommandComposerClassification {
  if (input.confirmationOnScreen !== null) {
    return { state: 'dialog-blocking', singleLine: false };
  }
  const text = input.screenCells && input.screenCells.length > 0
    ? screenRowsText(input.screenCells)
    : stripAnsiScreenText(input.rawScreenText ?? '');
  if (!text.trim()) {
    if (!input.isClaudeFamily && input.composerEmptyOverride === true && !input.programStatusHeldBusy) {
      return { state: 'composer-empty', singleLine: false };
    }
    return { state: 'unknown', singleLine: false };
  }
  if (classifyStuckPage(text) !== undefined) {
    return { state: 'dialog-blocking', singleLine: false };
  }
  if (input.isClaudeFamily) {
    if (claudeActionPrompt(text, { footerAnywhere: true })
      || screenHasUnresolvedPermissionQuestion(text)
      || screenShowsSelectorFooter(text)) {
      return { state: 'dialog-blocking', singleLine: false };
    }
  }
  if (input.programStatusHeldBusy) {
    return { state: 'busy', singleLine: false };
  }
  if (input.busyPattern && input.busyPattern.test(busyProbeRegion(text, input.cliId))) {
    return { state: 'busy', singleLine: false };
  }
  if (input.isClaudeFamily) {
    const exact = claudeComposerHoldsExactCommand(text, input.cmd);
    if (exact.matched) {
      return { state: 'command-parked', singleLine: exact.singleLine };
    }
    if (verifyClaudeStartupComposerClean({
      screenCells: input.screenCells,
      rawScreenText: text,
      readyPattern: input.readyPattern,
      busyPattern: input.busyPattern,
      cliId: input.cliId,
    })) {
      return { state: 'composer-empty', singleLine: false };
    }
    if (lastInputBox(text)) {
      return { state: 'other-draft', singleLine: false };
    }
    return { state: 'unknown', singleLine: false };
  }
  if (input.composerEmptyOverride === true) {
    return { state: 'composer-empty', singleLine: false };
  }
  return { state: 'unknown', singleLine: false };
}

export interface StartupCommandHoldDecisionInput {
  nowMs: number;
  heldSinceMs: number;
  composerState: StartupCommandComposerState;
  commandSingleLine: boolean;
  sawCommandInComposer: boolean;
  programStatusActive: boolean;
  /** True when an accepted OSC 7501 `idle`/`done` edge landed after the
   *  command write (used to re-drive a parked command immediately). */
  programStatusIdleObserved: boolean;
  /** True when OSC 7501 was `blocked`/`working` at or after the command write
   *  and later transitioned to an accepted `idle`/`done` (proves an empty
   *  composer is from a blocked startup drop, not a post-submit dialog wait). */
  programStatusIdleAfterBusy?: boolean;
  webInputChanged: boolean;
  /** True when a Web terminal SUBMIT key (Enter) arrived since the command write. */
  webSubmitChanged?: boolean;
  /** True when a Web terminal write happened AFTER our most recent automatic
   *  resubmit/resend (distinguishes human clearing from our own submit). */
  webInputChangedSinceLastAction: boolean;
  /** True when a Web terminal SUBMIT key (Enter) arrived AFTER our most recent
   *  automatic resubmit/resend/clear. */
  webSubmitChangedSinceLastAction?: boolean;
  /** Milliseconds since the latest Web terminal input (`Infinity` if none). */
  sinceLastWebInputMs: number;
  /** Epoch ms when the composer continuously entered `'composer-empty'` (`0` if not empty). */
  emptyComposerSinceMs: number;
  resubmitAttempts: number;
  lastResubmitAtMs: number;
  resendAttempts: number;
  lastResendAtMs: number;
  clearAttempted: boolean;
  clearAttemptedAtMs: number;
  stuckNoticeSent: boolean;
  isClaudeFamily: boolean;
  maxResubmits?: number;
  maxResends?: number;
  resubmitCooldownMs?: number;
  emptySettleMs?: number;
  nonOscResubmitDelayMs?: number;
  emptyHoldCapMs?: number;
  postResubmitGraceMs?: number;
}

export type StartupCommandHoldDecision =
  | { action: 'wait' }
  | { action: 'resubmit'; reason: 'program-status-idle-parked' | 'screen-idle-parked'; attempt: number; maxAttempts: number }
  | { action: 'resend'; reason: 'program-status-idle-empty'; attempt: number; maxAttempts: number }
  | { action: 'clear-parked'; reason: 'resubmits-exhausted' }
  | { action: 'skip'; reason: 'cleared-from-composer' | 'cleared-by-recovery' | 'unconfirmed-after-retry' | 'empty-hold-cap' }
  | { action: 'warn-stuck'; reason: 'resubmits-exhausted' };

/**
 * Decide the next deterministic recovery step for a held startup command.
 */
export function decideStartupCommandHoldAction(
  input: StartupCommandHoldDecisionInput,
): StartupCommandHoldDecision {
  const maxResubmits = input.maxResubmits ?? STARTUP_CMD_MAX_RESUBMITS;
  const maxResends = input.maxResends ?? STARTUP_CMD_MAX_RESENDS;
  const resubmitCooldownMs = input.resubmitCooldownMs ?? STARTUP_CMD_RESUBMIT_COOLDOWN_MS;
  const emptySettleMs = input.emptySettleMs ?? STARTUP_CMD_EMPTY_SETTLE_MS;
  const nonOscResubmitDelayMs = input.nonOscResubmitDelayMs ?? STARTUP_CMD_NON_OSC_RESUBMIT_DELAY_MS;
  const emptyHoldCapMs = input.emptyHoldCapMs ?? STARTUP_CMD_EMPTY_HOLD_CAP_MS;
  const postResubmitGraceMs = input.postResubmitGraceMs ?? STARTUP_COMMAND_ACK_TIMEOUT_MS;
  const webSubmitChanged = input.webSubmitChanged === true;
  const webSubmitChangedSinceLastAction = input.webSubmitChangedSinceLastAction === true;

  if (
    input.composerState === 'dialog-blocking'
    || input.composerState === 'busy'
    || input.composerState === 'other-draft'
    || input.composerState === 'unknown'
  ) {
    return { action: 'wait' };
  }

  if (input.composerState === 'command-parked') {
    if (input.sinceLastWebInputMs < emptySettleMs) return { action: 'wait' };
    if (input.resubmitAttempts < maxResubmits) {
      const eligible = input.programStatusIdleObserved
        || (!input.programStatusActive && input.nowMs - input.heldSinceMs >= nonOscResubmitDelayMs);
      if (!eligible) return { action: 'wait' };
      if (input.lastResubmitAtMs > 0 && input.nowMs - input.lastResubmitAtMs < resubmitCooldownMs) {
        return { action: 'wait' };
      }
      return {
        action: 'resubmit',
        reason: input.programStatusIdleObserved ? 'program-status-idle-parked' : 'screen-idle-parked',
        attempt: input.resubmitAttempts + 1,
        maxAttempts: maxResubmits,
      };
    }
    if (input.lastResubmitAtMs > 0 && input.nowMs - input.lastResubmitAtMs < resubmitCooldownMs) {
      return { action: 'wait' };
    }
    if (!input.clearAttempted) {
      if (input.isClaudeFamily && input.commandSingleLine && !input.webInputChanged) {
        return { action: 'clear-parked', reason: 'resubmits-exhausted' };
      }
      return input.stuckNoticeSent
        ? { action: 'wait' }
        : { action: 'warn-stuck', reason: 'resubmits-exhausted' };
    }
    if (input.clearAttemptedAtMs > 0 && input.nowMs - input.clearAttemptedAtMs < resubmitCooldownMs) {
      return { action: 'wait' };
    }
    return input.stuckNoticeSent
      ? { action: 'wait' }
      : { action: 'warn-stuck', reason: 'resubmits-exhausted' };
  }

  // input.composerState === 'composer-empty'
  if (input.emptyComposerSinceMs === 0 || input.nowMs - input.emptyComposerSinceMs < emptySettleMs) {
    return { action: 'wait' };
  }
  if (input.sinceLastWebInputMs < emptySettleMs) {
    return { action: 'wait' };
  }
  // Only attribute an empty composer to our own Ctrl-U clear when it actually
  // went empty promptly after Ctrl-U and no human pressed Enter afterwards.
  // If Ctrl-U failed to empty it and a human later pressed Enter, wait out the
  // full post-submit confirmation grace so slow dialogs are never raced.
  if (
    input.clearAttempted
    && !webSubmitChangedSinceLastAction
    && input.clearAttemptedAtMs > 0
    && input.emptyComposerSinceMs >= input.clearAttemptedAtMs
    && input.emptyComposerSinceMs - input.clearAttemptedAtMs <= Math.max(resubmitCooldownMs, 2_500)
  ) {
    return { action: 'skip', reason: 'cleared-by-recovery' };
  }
  const emptyForMs = input.nowMs - input.emptyComposerSinceMs;
  // If we ourselves pressed submit or re-sent the command, an empty composer
  // may mean the CLI just took the command and is writing its transcript record
  // or opening a slow confirmation dialog. Wait out the full post-resubmit
  // grace window unless a human explicitly cleared it in the Web terminal
  // WITHOUT pressing Enter afterwards.
  const lastActionAtMs = Math.max(input.lastResubmitAtMs, input.lastResendAtMs);
  if (lastActionAtMs > 0) {
    if (input.webInputChangedSinceLastAction && !webSubmitChangedSinceLastAction) {
      return { action: 'skip', reason: 'cleared-from-composer' };
    }
    if (input.nowMs - lastActionAtMs < postResubmitGraceMs || emptyForMs < postResubmitGraceMs) {
      return { action: 'wait' };
    }
    return { action: 'skip', reason: 'unconfirmed-after-retry' };
  }
  // Non-submit Web terminal editing (Backspace / Ctrl-U / Esc, NO Enter) that
  // leaves a continuously empty composer proves the user cleared the command.
  if (input.webInputChanged && !webSubmitChanged) {
    return { action: 'skip', reason: 'cleared-from-composer' };
  }
  // If the user pressed Enter in the Web terminal OR the parked command
  // vanished outside Web terminal (e.g. tmux attach: could be Enter OR clear),
  // wait out the full confirmation grace before skipping so a slow
  // PreModelSwitch / warm-cache confirmation dialog is never raced.
  if (input.sawCommandInComposer || webSubmitChanged) {
    if (emptyForMs < postResubmitGraceMs) return { action: 'wait' };
    return { action: 'skip', reason: 'cleared-from-composer' };
  }
  // Re-send once only when OSC 7501 actually transitioned busy/blocked -> idle
  // after the command write (proving a blocked startup drop rather than a
  // normal command waiting on a slow confirmation dialog).
  if (input.programStatusIdleAfterBusy) {
    if (input.resendAttempts < maxResends) {
      return {
        action: 'resend',
        reason: 'program-status-idle-empty',
        attempt: input.resendAttempts + 1,
        maxAttempts: maxResends,
      };
    }
    return { action: 'skip', reason: 'unconfirmed-after-retry' };
  }
  if (input.nowMs - input.heldSinceMs >= emptyHoldCapMs) {
    return { action: 'skip', reason: 'empty-hold-cap' };
  }
  return { action: 'wait' };
}
